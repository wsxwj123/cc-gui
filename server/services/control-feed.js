// r377: 总控下发推送与更新分级提醒服务。
// 单向静态 HTTPS JSON 只读拉取（零遥测、零长连接、零设备上报）、自定义 lookup 钉公网 IP 防 DNS 重绑定、
// 零跟随 3xx、5s 全链路总超时、流式解压 64 KiB 硬限、Ed25519 验签与同锁 gen 原子防回放、双定时器分离与优雅停服。
import dns from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { homedir } from 'node:os';
import { Transform } from 'node:stream';
import zlib from 'node:zlib';
import { broadcast } from '../broadcast.js';
import {
  loadPrefs,
  readControlFeedBundleSync,
  updatePrefs,
} from '../routes/prefs.js';
import { isBlockedIp } from '../utils/plugin-git-url.js';
import {
  deletePublicDiskCache,
  readPublicDiskCache,
  writePublicDiskCache,
} from '../utils/public-disk-cache.js';
import {
  DEFAULT_CONTROL_FEED_URL,
  MAX_COMPRESSED_TRANSFER_BYTES,
  MAX_FEED_BYTES,
  applyDismissKey,
  extractAppSemver,
  formatLocalDateKey,
  normalizeControlFeedPrefs,
  normalizeControlFeedState,
  parseAndVerifyControlFeed,
  parseDismissKey,
  selectActiveAnnouncement,
  selectActiveMotd,
  selectActiveRelease,
  sha256Hex32,
  validateFeedUrl,
  validateTrustedPublicKey,
} from '../utils/control-feed-schema.js';

export const FETCH_TIMEOUT_MS = 5000;
export const SUCCESS_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const BACKOFF_STEPS_MS = Object.freeze([
  5 * 60 * 1000,
  10 * 60 * 1000,
  20 * 60 * 1000,
  30 * 60 * 1000,
]);
export const REFRESH_COOLDOWN_MS = 15_000;

const CACHE_NAMESPACE = 'control-feed';
const CACHE_KEY = 'current';
const NEUTRAL_USER_AGENT = 'desktop-feed-reader';

const PKG_VERSION = (() => {
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    return JSON.parse(raw)?.version || null;
  } catch {
    return null;
  }
})();

export class ControlFeedRouteError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ControlFeedRouteError';
    this.status = status;
    this.code = code;
  }
}

// ── 网络层：公网校验 + 自定义 lookup 钉 IP + 零 3xx + 5s 总超时 + 流式解压 64 KiB ──

function parseDeclaredContentLength(headerVal) {
  if (headerVal === undefined || headerVal === null) return null;
  const parts = Array.isArray(headerVal) ? headerVal : [headerVal];
  let maxLen = null;
  for (const raw of parts) {
    const s = String(raw).trim();
    if (!/^\d+$/.test(s)) return NaN;
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < 0) return NaN;
    if (maxLen === null || n > maxLen) maxLen = n;
  }
  return maxLen;
}

function parseContentEncodings(headerVal) {
  if (headerVal === undefined || headerVal === null) return [];
  const raw = Array.isArray(headerVal) ? headerVal.join(',') : String(headerVal);
  const tokens = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '' && s !== 'identity');
  return tokens;
}

function createDecompressStream(encoding) {
  const opts = { maxOutputLength: MAX_FEED_BYTES + 1 };
  if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.createGunzip(opts);
  if (encoding === 'deflate') return zlib.createInflate(opts);
  if (encoding === 'br') return zlib.createBrotliDecompress(opts);
  return null;
}

function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' }));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * 纯只读静态 HTTPS JSON 拉取函数（零遥测请求头、自定义 lookup 钉公网 IP、禁 3xx、5s 总超时、压缩炸弹流式 64 KiB 硬限）。
 * 依赖参数 lookupFn / requestFn / timeoutMs 仅用于白盒单测依赖注入。
 */
export async function fetchFeedOverHttps(rawUrl, {
  signal = null,
  timeoutMs = FETCH_TIMEOUT_MS,
  lookupFn = null,
  requestFn = null,
  allowClashFakeIp = true,
} = {}) {
  const checked = validateFeedUrl(rawUrl, { allowClashFakeIp });
  if (!checked.ok) {
    return {
      ok: false,
      code: checked.code === 'FEED_BLOCKED_ADDRESS' ? 'FEED_BLOCKED_ADDRESS' : 'FEED_NETWORK_ERROR',
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => {
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) {
      return { ok: false, code: 'FEED_NETWORK_ERROR', aborted: true };
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, timeoutMs));

  try {
    const { url, bareHost, isIp, ipFamily } = checked;
    let pinnedIp;
    let pinnedFamily;

    if (isIp) {
      if (isBlockedIp(bareHost, { allowClashFakeIp: ipFamily === 4 ? allowClashFakeIp : false })) {
        return { ok: false, code: 'FEED_BLOCKED_ADDRESS' };
      }
      pinnedIp = bareHost;
      pinnedFamily = ipFamily;
    } else {
      const resolver = typeof lookupFn === 'function'
        ? lookupFn
        : (host, opts) => dns.lookup(host, opts);
      let records;
      try {
        records = await raceWithAbort(
          Promise.resolve(resolver(bareHost, { all: true, verbatim: true })),
          controller.signal,
        );
      } catch (err) {
        if (timedOut) return { ok: false, code: 'FEED_TIMEOUT' };
        if (controller.signal.aborted || err?.code === 'ABORT_ERR') {
          return { ok: false, code: 'FEED_NETWORK_ERROR', aborted: true };
        }
        return { ok: false, code: 'FEED_NETWORK_ERROR' };
      }

      if (!Array.isArray(records) || records.length === 0) {
        return { ok: false, code: 'FEED_NETWORK_ERROR' };
      }

      for (const rec of records) {
        const addr = typeof rec === 'string' ? rec : rec?.address;
        if (!addr || isBlockedIp(addr, { allowClashFakeIp })) {
          return { ok: false, code: 'FEED_BLOCKED_ADDRESS' };
        }
      }

      const first = records[0];
      pinnedIp = typeof first === 'string' ? first : first.address;
      pinnedFamily = (typeof first === 'object' && (first.family === 4 || first.family === 6))
        ? first.family
        : net.isIP(pinnedIp);
      if (pinnedFamily !== 4 && pinnedFamily !== 6) {
        return { ok: false, code: 'FEED_BLOCKED_ADDRESS' };
      }
    }

    const pinnedLookup = (_hostname, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (typeof callback !== 'function') return;
      if (typeof opts === 'object' && opts && opts.all) {
        callback(null, [{ address: pinnedIp, family: pinnedFamily }]);
        return;
      }
      callback(null, pinnedIp, pinnedFamily);
    };

    const reqImpl = typeof requestFn === 'function' ? requestFn : https.request;

    const reqOptions = {
      protocol: 'https:',
      method: 'GET',
      hostname: bareHost,
      port: 443,
      path: url.pathname || '/',
      agent: false,
      rejectUnauthorized: true,
      lookup: pinnedLookup,
      headers: {
        'User-Agent': NEUTRAL_USER_AGENT,
        Accept: 'application/json',
        'Accept-Encoding': 'gzip, br, deflate',
      },
    };
    // RFC 6066：仅域名设置 TLS SNI servername，公网 IP 字面量直连绝不设 servername
    if (net.isIP(bareHost) === 0) {
      reqOptions.servername = bareHost;
    }

    return await new Promise((resolve) => {
      let settled = false;
      let req = null;
      let resRef = null;
      const activeStreams = [];

      const destroyAll = () => {
        for (const s of activeStreams) {
          try { s.destroy(); } catch {}
        }
        activeStreams.length = 0;
        if (resRef) {
          try { resRef.destroy(); } catch {}
          resRef = null;
        }
        if (req) {
          try { req.destroy(); } catch {}
        }
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener('abort', onReqAbort);
        if (!result.ok) destroyAll();
        resolve(result);
      };

      const onReqAbort = () => {
        finish(timedOut ? { ok: false, code: 'FEED_TIMEOUT' } : { ok: false, code: 'FEED_NETWORK_ERROR', aborted: true });
      };
      if (controller.signal.aborted) {
        onReqAbort();
        return;
      }
      controller.signal.addEventListener('abort', onReqAbort, { once: true });

      try {
        req = reqImpl(reqOptions, (res) => {
          if (settled) {
            try { res.resume(); res.destroy(); } catch {}
            return;
          }
          resRef = res;
          const status = Number(res.statusCode || 0);
          if (status >= 300 && status < 400) {
            finish({ ok: false, code: 'FEED_REDIRECT_BLOCKED' });
            return;
          }
          if (status !== 200) {
            finish({ ok: false, code: 'FEED_HTTP_ERROR' });
            return;
          }

          const encodings = parseContentEncodings(res.headers?.['content-encoding']);
          const isCompressed = encodings.length > 0;
          // 静态 JSON 源仅允许单层压缩编码，拒绝双层/多层堆叠编码防中间流解压放大
          if (encodings.length > 1) {
            finish({ ok: false, code: 'FEED_HTTP_ERROR' });
            return;
          }

          const declaredLen = parseDeclaredContentLength(res.headers?.['content-length']);
          if (Number.isNaN(declaredLen)) {
            finish({ ok: false, code: 'FEED_HTTP_ERROR' });
            return;
          }
          if (!isCompressed && declaredLen !== null && declaredLen > MAX_FEED_BYTES) {
            finish({ ok: false, code: 'FEED_TOO_LARGE' });
            return;
          }
          if (isCompressed && declaredLen !== null && declaredLen > MAX_COMPRESSED_TRANSFER_BYTES) {
            finish({ ok: false, code: 'FEED_TOO_LARGE' });
            return;
          }

          const transferLimit = isCompressed ? MAX_COMPRESSED_TRANSFER_BYTES : MAX_FEED_BYTES;
          let transferBytes = 0;
          let resEnded = false;

          res.on('end', () => {
            resEnded = true;
          });
          res.on('error', () => {
            if (settled) return;
            finish(timedOut ? { ok: false, code: 'FEED_TIMEOUT' } : { ok: false, code: 'FEED_NETWORK_ERROR' });
          });
          // 上游响应流提前异常断开时立即收口，无需等待 5s 总超时
          res.on('close', () => {
            if (settled) return;
            if (res.complete === false || (!resEnded && res.complete !== true)) {
              finish(timedOut ? { ok: false, code: 'FEED_TIMEOUT' } : { ok: false, code: 'FEED_NETWORK_ERROR' });
            }
          });

          // 使用单一 Transform 流统计传输字节并保持背压，消除 res.on('data') 与 .pipe() 混用
          const transferCounter = new Transform({
            transform(chunk, _enc, cb) {
              if (settled) {
                cb();
                return;
              }
              transferBytes += chunk.length;
              if (transferBytes > transferLimit) {
                finish({ ok: false, code: 'FEED_TOO_LARGE' });
                cb();
                return;
              }
              cb(null, chunk);
            },
          });
          activeStreams.push(transferCounter);
          transferCounter.on('error', () => {
            if (settled) return;
            finish(timedOut ? { ok: false, code: 'FEED_TIMEOUT' } : { ok: false, code: 'FEED_NETWORK_ERROR' });
          });

          let outputStream = res.pipe(transferCounter);
          if (isCompressed) {
            const dec = createDecompressStream(encodings[0]);
            if (!dec) {
              finish({ ok: false, code: 'FEED_HTTP_ERROR' });
              return;
            }
            activeStreams.push(dec);
            dec.on('error', (err) => {
              if (settled) return;
              if (err?.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
                finish({ ok: false, code: 'FEED_TOO_LARGE' });
                return;
              }
              finish({ ok: false, code: 'FEED_INVALID_JSON' });
            });
            outputStream = outputStream.pipe(dec);
          }

          const outChunks = [];
          let decompressedBytes = 0;
          outputStream.on('data', (chunk) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            decompressedBytes += buf.length;
            if (decompressedBytes > MAX_FEED_BYTES) {
              finish({ ok: false, code: 'FEED_TOO_LARGE' });
              return;
            }
            outChunks.push(buf);
          });
          outputStream.on('end', () => {
            if (settled) return;
            const fullBuf = Buffer.concat(outChunks);
            if (fullBuf.length > MAX_FEED_BYTES) {
              finish({ ok: false, code: 'FEED_TOO_LARGE' });
              return;
            }
            let text;
            try {
              text = new TextDecoder('utf-8', { fatal: true }).decode(fullBuf);
            } catch {
              finish({ ok: false, code: 'FEED_INVALID_JSON' });
              return;
            }
            if (Buffer.byteLength(text, 'utf8') > MAX_FEED_BYTES) {
              finish({ ok: false, code: 'FEED_TOO_LARGE' });
              return;
            }
            finish({ ok: true, rawText: text });
          });
        });

        req.on('error', () => {
          if (settled) return;
          finish(timedOut ? { ok: false, code: 'FEED_TIMEOUT' } : { ok: false, code: 'FEED_NETWORK_ERROR' });
        });
        req.end();
      } catch {
        finish({ ok: false, code: 'FEED_NETWORK_ERROR' });
      }
    });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

// ── 服务状态机、防回放持久化与双定时器调度 ──────────────────────────────────

let gen = 0;
let prefsWriteSeq = 0;
let latestCommittedWriteSeq = 0;
let stopped = false;
let bootedHomeDir = null;
let prefsCache = null; // { enabled, customUrl, trustedPublicKey, dismissed }
let replayStateCache = null; // { sourceUrlHash, pubKeyHash, lastAcceptedSeq, lastAcceptedPayloadHash }
let snapshot = null; // { sourceUrlHash, pubKeyHash, rawText, payload, payloadHash, fetchedAt }
let lastErrorCode = null;
let hasAttemptedFetch = false;
let lastFetchStartedAt = 0;
let backoffIndex = 0;
let inFlight = null; // { gen, controller, promise }
let fetchTimer = null;
let midnightTimer = null;
let customFetchImpl = null; // 仅由白盒单测通过 setControlFeedFetchImplForTests 注入

function resolveSourceMeta(prefs) {
  const p = prefs || normalizeControlFeedPrefs({});
  if (p.customUrl) {
    const pk = validateTrustedPublicKey(p.trustedPublicKey);
    const trustedPublicKey = pk.ok ? pk.normalized : '';
    return {
      sourceKind: 'custom',
      configured: true,
      url: p.customUrl,
      sourceUrlHash: sha256Hex32(p.customUrl),
      trustedPublicKey,
      pubKeyHash: pk.ok ? pk.pubKeyHash : '',
    };
  }
  if (DEFAULT_CONTROL_FEED_URL) {
    const pk = validateTrustedPublicKey(p.trustedPublicKey);
    const trustedPublicKey = pk.ok ? pk.normalized : '';
    return {
      sourceKind: 'default',
      configured: true,
      url: DEFAULT_CONTROL_FEED_URL,
      sourceUrlHash: sha256Hex32(DEFAULT_CONTROL_FEED_URL),
      trustedPublicKey,
      pubKeyHash: pk.ok ? pk.pubKeyHash : '',
    };
  }
  return {
    sourceKind: 'none',
    configured: false,
    url: '',
    sourceUrlHash: '',
    trustedPublicKey: '',
    pubKeyHash: '',
  };
}

function ensurePrefsLoadedSync() {
  const curHome = homedir();
  if (prefsCache === null || bootedHomeDir !== curHome) {
    const bundle = readControlFeedBundleSync();
    prefsCache = bundle.prefs;
    replayStateCache = bundle.state;
    if (bootedHomeDir !== null && bootedHomeDir !== curHome) {
      snapshot = null;
      lastErrorCode = null;
      hasAttemptedFetch = false;
      lastFetchStartedAt = 0;
      backoffIndex = 0;
    }
    bootedHomeDir = curHome;
  }
  return prefsCache;
}

function clearFetchTimer() {
  if (fetchTimer) {
    clearTimeout(fetchTimer);
    fetchTimer = null;
  }
}

function clearMidnightTimer() {
  if (midnightTimer) {
    clearTimeout(midnightTimer);
    midnightTimer = null;
  }
}

function clearAllTimers() {
  clearFetchTimer();
  clearMidnightTimer();
}

function abortInFlight() {
  if (inFlight) {
    try { inFlight.controller.abort(); } catch {}
    inFlight = null;
  }
}

function emitFeedUpdated(nowMs = Date.now()) {
  try {
    const summary = getControlFeedSummary({ redacted: true, nowMs });
    broadcast({
      type: 'control-feed:updated',
      status: summary.status,
      lastFetchedAt: summary.lastFetchedAt,
    });
  } catch {}
}

export function computeMsUntilNextLocalMidnight(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 1, 0);
  return Math.max(1000, next.getTime() - nowMs);
}

function scheduleFetchTimer(delayMs, expectedGen) {
  clearFetchTimer();
  if (stopped || expectedGen !== gen) return;
  const prefs = ensurePrefsLoadedSync();
  const meta = resolveSourceMeta(prefs);
  if (!prefs.enabled || !meta.configured) return;

  const safeDelay = Math.max(1000, Math.floor(delayMs));
  fetchTimer = setTimeout(() => {
    fetchTimer = null;
    if (stopped || expectedGen !== gen) return;
    void performFetch({ manual: false });
  }, safeDelay);
  fetchTimer.unref?.();
}

function scheduleMidnightTimer(expectedGen) {
  clearMidnightTimer();
  if (stopped || expectedGen !== gen) return;
  const prefs = ensurePrefsLoadedSync();
  const meta = resolveSourceMeta(prefs);
  if (!prefs.enabled || !meta.configured) return;

  const delayMs = computeMsUntilNextLocalMidnight(Date.now());
  midnightTimer = setTimeout(() => {
    midnightTimer = null;
    if (stopped || expectedGen !== gen) return;
    // 跨零点零网络请求：仅触发前端重算今日金句并重新排程次日
    emitFeedUpdated(Date.now());
    scheduleMidnightTimer(expectedGen);
  }, delayMs);
  midnightTimer.unref?.();
}

function isSnapshotValidFor(snap, meta, nowMs) {
  if (!snap || !meta.configured) return false;
  if (snap.sourceUrlHash !== meta.sourceUrlHash || snap.pubKeyHash !== meta.pubKeyHash) return false;
  if (snap.payload?.expiresAtMs && snap.payload.expiresAtMs <= nowMs) return false;
  return true;
}

function getReplayCheckFor(meta, state) {
  if (!meta.trustedPublicKey) return null;
  if (!state) return null;
  if (state.sourceUrlHash !== meta.sourceUrlHash || state.pubKeyHash !== meta.pubKeyHash) return null;
  return {
    lastAcceptedSeq: state.lastAcceptedSeq,
    lastAcceptedPayloadHash: state.lastAcceptedPayloadHash,
  };
}

function applyFailureResult(code, expectedGen, nowMs) {
  if (stopped || expectedGen !== gen) return;
  const prefs = ensurePrefsLoadedSync();
  const meta = resolveSourceMeta(prefs);
  hasAttemptedFetch = true;
  lastErrorCode = code;

  // 失败转移表：现有快照若已过期或源不匹配则清空，未过期则保留快照转为 stale
  if (snapshot && !isSnapshotValidFor(snapshot, meta, nowMs)) {
    snapshot = null;
  }

  const delay = BACKOFF_STEPS_MS[Math.min(backoffIndex, BACKOFF_STEPS_MS.length - 1)];
  backoffIndex = Math.min(backoffIndex + 1, BACKOFF_STEPS_MS.length - 1);
  scheduleFetchTimer(delay, expectedGen);
}

async function performFetch({ manual = false, nowMs = null } = {}) {
  if (stopped) return;
  const prefs = ensurePrefsLoadedSync();
  const meta = resolveSourceMeta(prefs);
  if (!prefs.enabled || !meta.configured) {
    clearAllTimers();
    return;
  }

  const currentGen = gen;
  if (inFlight && inFlight.gen === currentGen) {
    await inFlight.promise;
    return;
  }

  const nowStart = nowMs ?? Date.now();
  if (manual && lastFetchStartedAt > 0 && (nowStart - lastFetchStartedAt) < REFRESH_COOLDOWN_MS) {
    return;
  }

  lastFetchStartedAt = nowStart;
  const controller = new AbortController();
  const run = (async () => {
    try {
      const fetcher = typeof customFetchImpl === 'function' ? customFetchImpl : fetchFeedOverHttps;
      const fetched = await fetcher(meta.url, { signal: controller.signal });
      if (stopped || currentGen !== gen) return;
      if (!fetched || !fetched.ok) {
        if (fetched?.aborted && (stopped || currentGen !== gen)) return;
        applyFailureResult(fetched?.code || 'FEED_NETWORK_ERROR', currentGen, Date.now());
        return;
      }

      const verifyNow = Date.now();
      const verified = parseAndVerifyControlFeed(fetched.rawText, {
        trustedPublicKey: meta.trustedPublicKey,
        nowMs: verifyNow,
        checkExpiry: true,
        replayCheck: getReplayCheckFor(meta, replayStateCache),
      });
      if (stopped || currentGen !== gen) return;
      if (!verified.ok) {
        applyFailureResult(verified.code || 'FEED_INVALID_SCHEMA', currentGen, verifyNow);
        return;
      }

      let replayRejected = false;
      let nextReplayState = replayStateCache;

      // 签名模式：在 updatePrefs 同锁内原子复核 gen 与防回放序号并落盘
      if (meta.trustedPublicKey) {
        try {
          await updatePrefs((diskPrefs) => {
            if (stopped || currentGen !== gen) return;
            const diskState = normalizeControlFeedState(diskPrefs.controlFeedState);
            const sameSource = diskState.sourceUrlHash === meta.sourceUrlHash
              && diskState.pubKeyHash === meta.pubKeyHash;
            if (sameSource && diskState.lastAcceptedSeq > 0) {
              const allowed = verified.payload.seq > diskState.lastAcceptedSeq
                || (
                  verified.payload.seq === diskState.lastAcceptedSeq
                  && diskState.lastAcceptedPayloadHash !== ''
                  && verified.payloadHash === diskState.lastAcceptedPayloadHash
                );
              if (!allowed) {
                replayRejected = true;
                return;
              }
            }
            if (!sameSource || verified.payload.seq > diskState.lastAcceptedSeq) {
              nextReplayState = {
                sourceUrlHash: meta.sourceUrlHash,
                pubKeyHash: meta.pubKeyHash,
                lastAcceptedSeq: verified.payload.seq,
                lastAcceptedPayloadHash: verified.payloadHash,
              };
              diskPrefs.controlFeedState = nextReplayState;
            } else {
              nextReplayState = diskState;
            }
          });
        } catch {
          if (stopped || currentGen !== gen) return;
          applyFailureResult('FEED_NETWORK_ERROR', currentGen, Date.now());
          return;
        }
      }

      if (stopped || currentGen !== gen) return;
      if (replayRejected) {
        applyFailureResult('FEED_REPLAY_DETECTED', currentGen, Date.now());
        return;
      }

      const savedAt = Date.now();
      replayStateCache = nextReplayState;
      snapshot = {
        sourceUrlHash: meta.sourceUrlHash,
        pubKeyHash: meta.pubKeyHash,
        rawText: fetched.rawText,
        payload: verified.payload,
        payloadHash: verified.payloadHash,
        fetchedAt: savedAt,
      };
      hasAttemptedFetch = true;
      lastErrorCode = null;
      backoffIndex = 0;

      if (stopped || currentGen !== gen) return;
      await writePublicDiskCache(CACHE_NAMESPACE, CACHE_KEY, {
        sourceUrlHash: meta.sourceUrlHash,
        pubKeyHash: meta.pubKeyHash,
        savedAt,
        rawText: fetched.rawText,
      }).catch(() => false);

      // 若写盘期间源/配置代次已变更，核查磁盘避免旧源缓存残留，同时绝不误删新源已落盘缓存
      if (currentGen !== gen) {
        const curMeta = resolveSourceMeta(prefsCache);
        const sameTarget = curMeta.sourceUrlHash === meta.sourceUrlHash && curMeta.pubKeyHash === meta.pubKeyHash;
        if (!sameTarget) {
          const checkDisk = await readPublicDiskCache(CACHE_NAMESPACE, CACHE_KEY).catch(() => null);
          if (
            checkDisk?.data?.sourceUrlHash === meta.sourceUrlHash
            && checkDisk?.data?.pubKeyHash === meta.pubKeyHash
          ) {
            await deletePublicDiskCache(CACHE_NAMESPACE, CACHE_KEY).catch(() => false);
          }
        }
        return;
      }
      if (stopped) return;
      scheduleFetchTimer(SUCCESS_INTERVAL_MS, currentGen);
      scheduleMidnightTimer(currentGen);
      emitFeedUpdated(savedAt);
    } catch {
      if (stopped || currentGen !== gen) return;
      applyFailureResult('FEED_NETWORK_ERROR', currentGen, Date.now());
    } finally {
      if (inFlight && inFlight.promise === run) {
        inFlight = null;
      }
    }
  })();

  inFlight = { gen: currentGen, controller, promise: run };
  await run;
}

/** 启动恢复（异步，不阻塞服务启动）：未配置或关闭时零网络请求、零定时器；否则读盘复验并排程。 */
export async function bootControlFeed() {
  if (stopped) return;
  const currentGen = gen;
  const diskPrefs = await loadPrefs();
  if (stopped || currentGen !== gen) return;

  bootedHomeDir = homedir();
  prefsCache = normalizeControlFeedPrefs(diskPrefs?.controlFeed);
  replayStateCache = normalizeControlFeedState(diskPrefs?.controlFeedState);
  const meta = resolveSourceMeta(prefsCache);

  if (!prefsCache.enabled || !meta.configured) {
    snapshot = null;
    lastErrorCode = null;
    hasAttemptedFetch = false;
    clearAllTimers();
    return;
  }

  // 尝试从磁盘缓存恢复并执行全量安全复验
  const cached = await readPublicDiskCache(CACHE_NAMESPACE, CACHE_KEY);
  if (stopped || currentGen !== gen) return;

  const nowMs = Date.now();
  let restored = false;
  if (cached && cached.data && typeof cached.data === 'object') {
    const { sourceUrlHash, pubKeyHash, savedAt, rawText } = cached.data;
    if (
      typeof rawText === 'string'
      && Buffer.byteLength(rawText, 'utf8') <= MAX_FEED_BYTES
      && sourceUrlHash === meta.sourceUrlHash
      && pubKeyHash === meta.pubKeyHash
    ) {
      const verified = parseAndVerifyControlFeed(rawText, {
        trustedPublicKey: meta.trustedPublicKey,
        nowMs,
        checkExpiry: true,
        replayCheck: getReplayCheckFor(meta, replayStateCache),
      });
      if (verified.ok) {
        const rawSavedAt = typeof savedAt === 'number' && Number.isFinite(savedAt) && savedAt > 0
          ? savedAt
          : cached.savedAt;
        snapshot = {
          sourceUrlHash,
          pubKeyHash,
          rawText,
          payload: verified.payload,
          payloadHash: verified.payloadHash,
          fetchedAt: Math.min(rawSavedAt, nowMs),
        };
        hasAttemptedFetch = true;
        lastErrorCode = null;
        restored = true;
      }
    }
  }

  scheduleMidnightTimer(currentGen);
  if (restored) {
    const ageMs = Math.max(0, nowMs - snapshot.fetchedAt);
    if (ageMs >= SUCCESS_INTERVAL_MS) {
      void performFetch({ manual: false });
    } else {
      scheduleFetchTimer(SUCCESS_INTERVAL_MS - ageMs, currentGen);
    }
  } else {
    void performFetch({ manual: false });
  }
}

/** 停服清理：置 stopped、清双定时器并中止在途请求，确保零幽灵定时器。 */
export function stopControlFeed() {
  stopped = true;
  gen += 1;
  clearAllTimers();
  abortInFlight();
}

/** 纯内存读摘要（零磁盘 I/O、零网络请求、零重复验签）。 */
export function getControlFeedSummary({
  redacted = false,
  nowMs = Date.now(),
  currentVersion = PKG_VERSION,
} = {}) {
  const prefs = ensurePrefsLoadedSync();
  const meta = resolveSourceMeta(prefs);
  const dismissed = {
    motd: [...prefs.dismissed.motd],
    announcement: [...prefs.dismissed.announcement],
    release: [...prefs.dismissed.release],
  };

  if (!prefs.enabled) {
    return {
      ok: true,
      enabled: false,
      configured: meta.configured,
      sourceKind: meta.sourceKind,
      status: 'disabled',
      lastFetchedAt: null,
      errorCode: null,
      motd: null,
      announcement: null,
      release: null,
      dismissed,
    };
  }

  if (!meta.configured) {
    return {
      ok: true,
      enabled: true,
      configured: false,
      sourceKind: 'none',
      status: 'unconfigured',
      lastFetchedAt: null,
      errorCode: null,
      motd: null,
      announcement: null,
      release: null,
      dismissed,
    };
  }

  // 检查内存快照是否顶层过期（若过期则按失败转移表丢弃）
  let validSnap = snapshot;
  let effectiveError = lastErrorCode;
  if (validSnap) {
    if (validSnap.sourceUrlHash !== meta.sourceUrlHash || validSnap.pubKeyHash !== meta.pubKeyHash) {
      snapshot = null;
      validSnap = null;
    } else if (validSnap.payload?.expiresAtMs && validSnap.payload.expiresAtMs <= nowMs) {
      snapshot = null;
      validSnap = null;
      if (!effectiveError) {
        effectiveError = 'FEED_EXPIRED';
        lastErrorCode = 'FEED_EXPIRED';
      }
      hasAttemptedFetch = true;
    }
  }

  let status;
  let lastFetchedAt = null;
  let errorCode = null;
  let motd = null;
  let announcement = null;
  let release = null;

  if (validSnap) {
    lastFetchedAt = validSnap.fetchedAt;
    if (effectiveError) {
      status = 'stale';
      errorCode = effectiveError;
    } else {
      status = 'ok';
      errorCode = null;
    }
    const localDateKey = formatLocalDateKey(nowMs);
    const appVer = extractAppSemver(currentVersion);
    motd = selectActiveMotd(validSnap.payload.motds, dismissed.motd, localDateKey);
    announcement = selectActiveAnnouncement(
      validSnap.payload.announcements,
      dismissed.announcement,
      appVer,
      nowMs,
      { redactUrl: redacted },
    );
    release = selectActiveRelease(validSnap.payload.release, appVer, { redactUrl: redacted });
  } else if (!hasAttemptedFetch) {
    status = 'stale';
    lastFetchedAt = null;
    errorCode = 'FEED_PENDING';
  } else {
    status = 'error';
    lastFetchedAt = null;
    errorCode = effectiveError || 'FEED_NETWORK_ERROR';
  }

  return {
    ok: true,
    enabled: true,
    configured: true,
    sourceKind: meta.sourceKind,
    status,
    lastFetchedAt,
    errorCode,
    motd,
    announcement,
    release,
    dismissed,
  };
}

/** 读取偏好摘要（支持公网受限脱敏）。 */
export function getControlFeedPrefsView({ redacted = false } = {}) {
  const prefs = ensurePrefsLoadedSync();
  const hasCustom = Boolean(prefs.customUrl);
  return {
    ok: true,
    enabled: prefs.enabled,
    customUrl: redacted ? '' : prefs.customUrl,
    hasTrustedPublicKey: Boolean(prefs.trustedPublicKey),
    customUrlMasked: Boolean(redacted && hasCustom),
  };
}

/** 更新偏好（校验 + 同锁原子复位防回放 + 递增 gen 中止旧请求 + 启用已配置时触发异步拉取）。 */
export async function updateControlFeedPrefs(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ControlFeedRouteError(400, 'INVALID_INPUT', '请求体必须为合法 JSON 对象');
  }
  const allowedKeys = new Set(['enabled', 'customUrl', 'trustedPublicKey']);
  for (const k of Object.keys(body)) {
    if (!allowedKeys.has(k)) {
      throw new ControlFeedRouteError(400, 'INVALID_INPUT', '请求体包含不支持的字段');
    }
  }
  if (typeof body.enabled !== 'boolean') {
    throw new ControlFeedRouteError(400, 'INVALID_INPUT', 'enabled 必须为布尔值');
  }
  if (typeof body.customUrl !== 'string') {
    throw new ControlFeedRouteError(400, 'INVALID_INPUT', 'customUrl 必须为字符串');
  }
  if (Object.hasOwn(body, 'trustedPublicKey') && typeof body.trustedPublicKey !== 'string') {
    throw new ControlFeedRouteError(400, 'INVALID_INPUT', 'trustedPublicKey 必须为字符串');
  }

  // URL 强校验（静态脱敏文案，绝不回显原始 URL 或内网地址）
  let nextCustomUrl = '';
  if (body.customUrl !== '') {
    const uv = validateFeedUrl(body.customUrl);
    if (!uv.ok) {
      throw new ControlFeedRouteError(
        400,
        'INVALID_FEED_URL',
        '数据源地址无效，仅支持公网 HTTPS 地址（不含查询参数、片段、凭据或非 443 端口）',
      );
    }
    nextCustomUrl = body.customUrl;
  }

  // 公钥强校验（省略保留原值，空串清空）
  const hasPubKeyField = Object.hasOwn(body, 'trustedPublicKey');
  let nextPubKeyNormalized = undefined;
  if (hasPubKeyField) {
    const pk = validateTrustedPublicKey(body.trustedPublicKey);
    if (!pk.ok) {
      throw new ControlFeedRouteError(
        400,
        'INVALID_PUBLIC_KEY',
        '受信任公钥无效，须为 Base64 编码的 Ed25519 SPKI 公钥（不含 PEM 头尾，不超过 128 字符）',
      );
    }
    nextPubKeyNormalized = pk.normalized;
  }

  // 先记录既有定时器状态，递增代数并中止旧在飞请求，防止旧拉取在等锁期间回写
  const prevPrefsSnapshot = ensurePrefsLoadedSync();
  const prevMetaSnapshot = resolveSourceMeta(prevPrefsSnapshot);
  const hadScheduledTimers = Boolean(fetchTimer || midnightTimer);

  gen += 1;
  const expectedGen = gen;
  clearAllTimers();
  abortInFlight();

  let savedPrefs = null;
  let savedReplayState = null;
  let sourceOrKeyChanged = false;
  let commitSeq = 0;

  try {
    await updatePrefs((diskPrefs) => {
      if (stopped) {
        throw new ControlFeedRouteError(500, 'STORAGE_WRITE_FAILED', '服务正在关闭，无法保存配置');
      }
      const cur = normalizeControlFeedPrefs(diskPrefs.controlFeed);
      const finalPubKey = hasPubKeyField ? nextPubKeyNormalized : cur.trustedPublicKey;
      sourceOrKeyChanged = (nextCustomUrl !== cur.customUrl) || (finalPubKey !== cur.trustedPublicKey);

      const nextPrefs = {
        enabled: body.enabled,
        customUrl: nextCustomUrl,
        trustedPublicKey: finalPubKey,
        dismissed: cur.dismissed,
      };
      diskPrefs.controlFeed = nextPrefs;
      savedPrefs = nextPrefs;

      const nextMeta = resolveSourceMeta(nextPrefs);
      if (sourceOrKeyChanged) {
        savedReplayState = {
          sourceUrlHash: nextMeta.sourceUrlHash,
          pubKeyHash: nextMeta.pubKeyHash,
          lastAcceptedSeq: 0,
          lastAcceptedPayloadHash: '',
        };
        diskPrefs.controlFeedState = savedReplayState;
      } else {
        savedReplayState = normalizeControlFeedState(diskPrefs.controlFeedState);
      }

      commitSeq = ++prefsWriteSeq;
      latestCommittedWriteSeq = commitSeq;
    });
  } catch {
    // 写盘失败且本请求仍为最新代次时，恢复既有合法配置的定时器，避免失败写盘永久杀死轮询
    if (!stopped && expectedGen === gen && prevPrefsSnapshot.enabled && prevMetaSnapshot.configured && hadScheduledTimers) {
      scheduleMidnightTimer(expectedGen);
      const recoveryDelay = snapshot
        ? Math.max(1000, SUCCESS_INTERVAL_MS - Math.max(0, Date.now() - snapshot.fetchedAt))
        : BACKOFF_STEPS_MS[Math.min(backoffIndex, BACKOFF_STEPS_MS.length - 1)];
      scheduleFetchTimer(recoveryDelay, expectedGen);
    }
    throw new ControlFeedRouteError(500, 'STORAGE_WRITE_FAILED', '保存配置失败，请重试');
  }

  // 并发 PUT 守卫：若等锁期间已被更新的 PUT 替代或服务停服，旧代次直接早退，
  // 绝不覆写内存缓存、绝不删新源磁盘缓存、绝不清空新定时器
  if (stopped || expectedGen !== gen) {
    return {
      ok: true,
      enabled: savedPrefs.enabled,
      customUrl: savedPrefs.customUrl,
      hasTrustedPublicKey: Boolean(savedPrefs.trustedPublicKey),
      customUrlMasked: false,
    };
  }

  bootedHomeDir = homedir();
  if (commitSeq === latestCommittedWriteSeq) {
    prefsCache = savedPrefs;
  }
  replayStateCache = savedReplayState;
  lastFetchStartedAt = 0;
  backoffIndex = 0;

  const meta = resolveSourceMeta(savedPrefs);
  if (sourceOrKeyChanged || !savedPrefs.enabled || !meta.configured) {
    snapshot = null;
    lastErrorCode = null;
    hasAttemptedFetch = false;
  }
  if (sourceOrKeyChanged) {
    await deletePublicDiskCache(CACHE_NAMESPACE, CACHE_KEY).catch(() => false);
    if (stopped || expectedGen !== gen) {
      return {
        ok: true,
        enabled: savedPrefs.enabled,
        customUrl: savedPrefs.customUrl,
        hasTrustedPublicKey: Boolean(savedPrefs.trustedPublicKey),
        customUrlMasked: false,
      };
    }
  }

  if (savedPrefs.enabled && meta.configured) {
    scheduleMidnightTimer(expectedGen);
    // 异步后台触发一次拉取，不阻塞 PUT 响应
    void performFetch({ manual: false });
  } else {
    // 仅在确认仍为最新代次且已关闭或未配置时清理定时器
    clearAllTimers();
  }

  emitFeedUpdated(Date.now());
  return {
    ok: true,
    enabled: savedPrefs.enabled,
    customUrl: savedPrefs.customUrl,
    hasTrustedPublicKey: Boolean(savedPrefs.trustedPublicKey),
    customUrlMasked: false,
  };
}

/** 手动触发单飞刷新（15s 冷却内直接返回当前缓存摘要）。 */
export async function refreshControlFeed() {
  const prefs = ensurePrefsLoadedSync();
  const meta = resolveSourceMeta(prefs);
  if (prefs.enabled && meta.configured && !stopped) {
    await performFetch({ manual: true });
  }
  return getControlFeedSummary({ redacted: false });
}

/** 写入已读/隐藏键（三类独立 FIFO 上限，重复移至队尾，不在当前快照内亦照常记录）。 */
export async function dismissControlFeedItem(rawId) {
  const parsed = parseDismissKey(rawId);
  if (!parsed) {
    throw new ControlFeedRouteError(
      400,
      'INVALID_INPUT',
      '已读标识格式无效，须为 motd:<id>、ann:<id> 或 release:<x.y.z>',
    );
  }

  let nextDismissed = null;
  let nextPrefs = null;
  let commitSeq = 0;
  try {
    await updatePrefs((diskPrefs) => {
      if (stopped) {
        throw new ControlFeedRouteError(500, 'STORAGE_WRITE_FAILED', '服务正在关闭，无法保存已读状态');
      }
      const cur = normalizeControlFeedPrefs(diskPrefs.controlFeed);
      nextDismissed = applyDismissKey(cur.dismissed, parsed.key);
      nextPrefs = { ...cur, dismissed: nextDismissed };
      diskPrefs.controlFeed = nextPrefs;
      commitSeq = ++prefsWriteSeq;
      latestCommittedWriteSeq = commitSeq;
    });
  } catch {
    throw new ControlFeedRouteError(500, 'STORAGE_WRITE_FAILED', '保存已读状态失败，请重试');
  }

  // 仅当本次落盘仍是最新提交序号时才同步内存 prefsCache，防止并发 PUT 期间旧 dismiss 倒退配置
  if (!stopped && commitSeq === latestCommittedWriteSeq) {
    bootedHomeDir = homedir();
    prefsCache = nextPrefs;
  }
  emitFeedUpdated(Date.now());
  return {
    ok: true,
    dismissed: {
      motd: [...nextDismissed.motd],
      announcement: [...nextDismissed.announcement],
      release: [...nextDismissed.release],
    },
  };
}

// ── 单测辅助（不改变生产逻辑，仅用于隔离单元测试状态复位与依赖注入） ───────

export function getControlFeedTimerStateForTests() {
  return {
    stopped,
    gen,
    hasFetchTimer: Boolean(fetchTimer),
    hasMidnightTimer: Boolean(midnightTimer),
    hasInFlight: Boolean(inFlight),
    backoffIndex,
    lastFetchStartedAt,
  };
}

export function setControlFeedFetchImplForTests(fn = null) {
  customFetchImpl = typeof fn === 'function' ? fn : null;
}

export function resetControlFeedForTests() {
  gen += 1;
  prefsWriteSeq = 0;
  latestCommittedWriteSeq = 0;
  stopped = false;
  bootedHomeDir = null;
  prefsCache = null;
  replayStateCache = null;
  snapshot = null;
  lastErrorCode = null;
  hasAttemptedFetch = false;
  lastFetchStartedAt = 0;
  backoffIndex = 0;
  customFetchImpl = null;
  clearAllTimers();
  abortInFlight();
}
