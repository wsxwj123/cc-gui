// 跨平台系统媒体桥接 — 同步歌词（LRC）解析与 lrclib.net 安全查询服务。
// 安全边界：
//   1. 唯一硬编码上游 https://lrclib.net（/api/get 与 /api/search）；
//   2. 联网歌词开关关闭时硬短路零外发请求；
//   3. 内存 LRU（100 首，30m 有效 / 5m 负缓存）永不落盘；
//   4. 仅对未命中缓存且非同键单飞的上游外网请求实施并发 <=2 与双滑窗限流（6/10s 且 20/60s）；
//   5. 端到端共享 4000ms deadline（含 DNS 预检、最多 1 跳严格同 origin 空凭证重定向、256 KiB 解压后字节流式封顶）。
import { readFileSync } from 'node:fs';
import { assertPublicBaseURL } from '../../routes/settings.js';
import { readMediaLyricsEnabledSync } from '../../routes/prefs.js';

export const LRCLIB_ORIGIN = 'https://lrclib.net';
export const MAX_LYRICS_BYTES = 256 * 1024;
export const LYRICS_DEADLINE_MS = 4000;
export const LYRICS_GET_SUBTIMEOUT_MS = 2000;
export const LYRICS_CACHE_CAPACITY = 100;
export const LYRICS_HIT_TTL_MS = 30 * 60 * 1000;
export const LYRICS_MISS_TTL_MS = 5 * 60 * 1000;
export const MAX_INFLIGHT_LYRICS = 2;
export const WINDOW_10S_LIMIT = 6;
export const WINDOW_60S_LIMIT = 20;
export const MAX_LRC_LINES = 2000;
export const MAX_LRC_LINE_LEN = 500;
export const MAX_LRC_TIMESTAMPS_PER_LINE = 20;
export const MAX_PLAIN_LYRICS_LEN = 100_000;
const OFFSET_CLAMP_MS = 60_000;

function readPkgVersion() {
  try {
    const raw = readFileSync(new URL('../../../package.json', import.meta.url), 'utf8');
    const v = JSON.parse(raw)?.version;
    return typeof v === 'string' && v ? v : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const DEFAULT_VERSION = readPkgVersion();

export const DISABLED_LYRICS_RESPONSE = Object.freeze({
  ok: true,
  disabled: true,
  cached: false,
  synced: false,
  instrumental: false,
  lines: Object.freeze([]),
  plainLyrics: null,
  source: null,
});

export function makeUnavailableLyricsResponse() {
  return {
    ok: true,
    disabled: false,
    cached: false,
    synced: false,
    instrumental: false,
    lines: [],
    plainLyrics: null,
    source: null,
    code: 'LYRICS_UNAVAILABLE',
    error: '歌词服务暂时不可用',
  };
}

export function truncatePlainLyrics(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_PLAIN_LYRICS_LEN);
}

/**
 * 标准 LRC 解析纯函数：
 * - [offset:±N] 夹持在 ±60000ms，正值使每句时间戳前移（提前显示）：timeMs = Math.max(0, rawMs - offset)
 * - 支持 [mm:ss]、[mm:ss.x]（×100）、[mm:ss.xx]（×10）、[mm:ss.xxx]（×1）、[mm:ss:xx]（×10）
 * - 过滤 sec >= 60，单行最多展开 20 个时间戳，单行文本 <= 500 字符，总行数 <= 2000 行
 */
export function parseLrc(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const rawLines = raw.split(/\r?\n/);

  let offset = 0;
  for (const line of rawLines) {
    const m = /\[offset:\s*([+-]?\d+)\s*\]/i.exec(line);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) {
        offset = Math.max(-OFFSET_CLAMP_MS, Math.min(OFFSET_CLAMP_MS, Math.trunc(n)));
      }
      break;
    }
  }

  const timeTagRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  const out = [];

  for (const line of rawLines) {
    if (!line || !line.includes('[')) continue;
    timeTagRe.lastIndex = 0;
    const timestamps = [];
    let match;
    while ((match = timeTagRe.exec(line)) !== null) {
      const min = Number(match[1]);
      const sec = Number(match[2]);
      if (sec >= 60) continue;
      let ms = 0;
      const frac = match[3];
      if (frac !== undefined) {
        if (frac.length === 1) ms = Number(frac) * 100;
        else if (frac.length === 2) ms = Number(frac) * 10;
        else ms = Number(frac);
      }
      if (timestamps.length < MAX_LRC_TIMESTAMPS_PER_LINE) {
        const rawMs = min * 60_000 + sec * 1000 + ms;
        timestamps.push(Math.max(0, rawMs - offset));
      }
    }
    if (timestamps.length === 0) continue;

    // 剥离全部时间标签（即便单行超过 20 个，多余标签也不能残留进歌词文本）
    const text = line.replace(timeTagRe, '').trim().slice(0, MAX_LRC_LINE_LEN);
    if (!text) continue;

    for (const timeMs of timestamps) {
      out.push({ timeMs, text });
    }
  }

  out.sort((a, b) => a.timeMs - b.timeMs);
  return out.length > MAX_LRC_LINES ? out.slice(0, MAX_LRC_LINES) : out;
}

export function cleanTitleForSearch(title) {
  const orig = String(title || '').trim();
  if (!orig) return '';
  let cur = orig;
  for (let i = 0; i < 4; i++) {
    const next = cur
      .replace(/\s*(?:\([^)]*\)|（[^）]*）|\[[^\]]*\])\s*$/u, '')
      .replace(/\s*-\s*(?:live|remastered(?:\s+\d{4})?|acoustic|remix|instrumental|radio edit|version|版)\s*$/i, '')
      .trim();
    if (next === cur) break;
    cur = next;
  }
  return cur || orig;
}

export function cleanArtistForSearch(artist) {
  const orig = String(artist || '').trim();
  if (!orig) return '';
  const parts = orig.split(/\s*(?:\/|、|,|&|\bfeat\.?\b|\bft\.?\b)\s*/i).map((s) => s.trim()).filter(Boolean);
  return parts[0] || orig;
}

function buildEntryFromLrclibRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const lines = parseLrc(rec.syncedLyrics);
  const plainLyrics = truncatePlainLyrics(rec.plainLyrics);
  const instrumental = rec.instrumental === true;
  if (lines.length > 0) {
    return {
      ok: true,
      disabled: false,
      cached: false,
      synced: true,
      instrumental: false,
      lines,
      plainLyrics,
      source: 'lrclib',
    };
  }
  if (plainLyrics !== null) {
    return {
      ok: true,
      disabled: false,
      cached: false,
      synced: false,
      instrumental: false,
      lines: [],
      plainLyrics,
      source: 'lrclib',
    };
  }
  if (instrumental) {
    return {
      ok: true,
      disabled: false,
      cached: false,
      synced: false,
      instrumental: true,
      lines: [],
      plainLyrics: null,
      source: 'lrclib',
    };
  }
  return null;
}

function pickBestSearchCandidate(list, durationSec) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const scored = [];
  for (let i = 0; i < list.length; i++) {
    const rec = list[i];
    const entry = buildEntryFromLrclibRecord(rec);
    if (!entry) continue;
    const tier = entry.synced ? 3 : (entry.plainLyrics ? 2 : 1);
    let diffMs = Infinity;
    if (durationSec > 0) {
      const recDur = Number(rec?.duration);
      if (Number.isFinite(recDur) && recDur > 0) {
        diffMs = Math.abs(recDur * 1000 - durationSec * 1000);
      }
    }
    const within5s = durationSec > 0 && diffMs <= 5000 ? 1 : 0;
    scored.push({ entry, tier, within5s, diffMs, idx: i });
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier;
    if (b.within5s !== a.within5s) return b.within5s - a.within5s;
    if (a.diffMs !== b.diffMs) return a.diffMs - b.diffMs;
    return a.idx - b.idx;
  });
  return scored[0].entry;
}

async function readResponseTextCapped(resp, maxBytes, isEnabled) {
  // 无压缩编码且 content-length 已声明超限时提前拦截
  const encoding = resp.headers?.get?.('content-encoding');
  const cl = Number(resp.headers?.get?.('content-length'));
  if (!encoding && Number.isFinite(cl) && cl > maxBytes) {
    try { await Promise.resolve(resp.body?.cancel?.()).catch(() => {}); } catch {}
    throw Object.assign(new Error('BODY_TOO_LARGE'), { code: 'BODY_TOO_LARGE', fatal: true });
  }

  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const parts = [];
    let total = 0;
    let shouldCancel = false;
    try {
      for (;;) {
        if (typeof isEnabled === 'function' && !isEnabled()) {
          shouldCancel = true;
          throw Object.assign(new Error('LYRICS_DISABLED'), { code: 'DISABLED', disabled: true });
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (typeof isEnabled === 'function' && !isEnabled()) {
          shouldCancel = true;
          throw Object.assign(new Error('LYRICS_DISABLED'), { code: 'DISABLED', disabled: true });
        }
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          shouldCancel = true;
          throw Object.assign(new Error('BODY_TOO_LARGE'), { code: 'BODY_TOO_LARGE', fatal: true });
        }
        parts.push(buf);
      }
      return Buffer.concat(parts).toString('utf8');
    } finally {
      if (shouldCancel) {
        try { await Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
      }
      try { reader.releaseLock(); } catch {}
    }
  }

  if (resp.body && typeof resp.body[Symbol.asyncIterator] === 'function') {
    const parts = [];
    let total = 0;
    let shouldCancel = false;
    try {
      for await (const chunk of resp.body) {
        if (typeof isEnabled === 'function' && !isEnabled()) {
          shouldCancel = true;
          throw Object.assign(new Error('LYRICS_DISABLED'), { code: 'DISABLED', disabled: true });
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          shouldCancel = true;
          throw Object.assign(new Error('BODY_TOO_LARGE'), { code: 'BODY_TOO_LARGE', fatal: true });
        }
        parts.push(buf);
      }
      return Buffer.concat(parts).toString('utf8');
    } finally {
      if (shouldCancel) {
        try { await Promise.resolve(resp.body?.cancel?.()).catch(() => {}); } catch {}
      }
    }
  }

  if (typeof resp.text === 'function') {
    const text = await resp.text();
    if (typeof isEnabled === 'function' && !isEnabled()) {
      throw Object.assign(new Error('LYRICS_DISABLED'), { code: 'DISABLED', disabled: true });
    }
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw Object.assign(new Error('BODY_TOO_LARGE'), { code: 'BODY_TOO_LARGE', fatal: true });
    }
    return text;
  }

  return '';
}

function makeNotFoundEntry() {
  return {
    ok: true,
    disabled: false,
    cached: false,
    synced: false,
    instrumental: false,
    lines: [],
    plainLyrics: null,
    source: null,
  };
}

function cloneResult(res, cachedFlag) {
  return {
    ...res,
    cached: cachedFlag,
    lines: Array.isArray(res.lines) ? res.lines.map((l) => ({ timeMs: l.timeMs, text: l.text })) : [],
  };
}

export function createLyricsService(deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const assertPublicUrl = deps.assertPublicUrl || assertPublicBaseURL;
  const isEnabled = deps.isEnabled || readMediaLyricsEnabledSync;
  const now = deps.now || Date.now;
  const version = deps.version || DEFAULT_VERSION;
  const deadlineBudgetMs = typeof deps.deadlineMs === 'number' ? deps.deadlineMs : LYRICS_DEADLINE_MS;
  const getSubtimeoutMs = typeof deps.getSubtimeoutMs === 'number' ? deps.getSubtimeoutMs : LYRICS_GET_SUBTIMEOUT_MS;

  // 纯内存 LRU 缓存（容量 100，永不落盘）与活跃外网请求 AbortController 集合
  const cache = new Map(); // key -> { data, expiresAt }
  const inFlightByKey = new Map(); // key -> Promise
  const activeAbortControllers = new Set();
  let inFlightUpstream = 0;
  const requestTimestamps = [];

  function onDisabled() {
    cache.clear();
    inFlightByKey.clear();
    for (const ac of [...activeAbortControllers]) {
      try {
        ac.abort(Object.assign(new Error('LYRICS_DISABLED'), { code: 'DISABLED', disabled: true }));
      } catch {}
    }
    activeAbortControllers.clear();
  }

  function getCached(key) {
    if (!isEnabled()) return null;
    const entry = cache.get(key);
    if (!entry) return null;
    if (now() >= entry.expiresAt) {
      cache.delete(key);
      return null;
    }
    // 刷新 LRU 位置
    cache.delete(key);
    cache.set(key, entry);
    return cloneResult(entry.data, true);
  }

  function setCached(key, data, ttlMs) {
    if (!isEnabled()) return;
    cache.delete(key);
    if (cache.size >= LYRICS_CACHE_CAPACITY) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { data: cloneResult(data, false), expiresAt: now() + ttlMs });
  }

  function checkAndAcquireRateLimit() {
    if (inFlightUpstream >= MAX_INFLIGHT_LYRICS) {
      return { rateLimited: true, retryAfterMs: 1000 };
    }
    const t = now();
    while (requestTimestamps.length > 0 && t - requestTimestamps[0] >= 60_000) {
      requestTimestamps.shift();
    }
    const window10s = requestTimestamps.filter((ts) => t - ts < 10_000);
    if (window10s.length >= WINDOW_10S_LIMIT) {
      const retryAfterMs = Math.max(100, Math.ceil(10_000 - (t - window10s[0])));
      return { rateLimited: true, retryAfterMs };
    }
    if (requestTimestamps.length >= WINDOW_60S_LIMIT) {
      const retryAfterMs = Math.max(100, Math.ceil(60_000 - (t - requestTimestamps[0])));
      return { rateLimited: true, retryAfterMs };
    }
    requestTimestamps.push(t);
    inFlightUpstream += 1;
    return { rateLimited: false };
  }

  async function assertPublicWithinBudget(href, budgetMs) {
    if (budgetMs <= 0) {
      throw Object.assign(new Error('DEADLINE_EXCEEDED'), { code: 'TIMEOUT' });
    }
    const dnsPromise = Promise.resolve().then(() => assertPublicUrl(href, { allowLoopback: false }));
    // 防止竞速超时后迟到的 DNS rejection 成为未捕获事件
    dnsPromise.catch(() => {});
    let timer;
    try {
      await Promise.race([
        dnsPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('DNS_TIMEOUT'), { code: 'TIMEOUT' })), budgetMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchLrclibJson(initialUrl, hopCapMs, deadline) {
    let currentUrl = new URL(initialUrl.href);
    for (let hop = 0; hop <= 1; hop++) {
      if (!isEnabled()) {
        throw Object.assign(new Error('LYRICS_DISABLED'), { code: 'DISABLED', disabled: true });
      }
      const remainingBeforeDns = Math.min(hopCapMs, deadline - now());
      if (remainingBeforeDns <= 0) {
        throw Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' });
      }
      await assertPublicWithinBudget(currentUrl.href, remainingBeforeDns);

      if (!isEnabled()) {
        throw Object.assign(new Error('LYRICS_DISABLED'), { code: 'DISABLED', disabled: true });
      }
      const remaining = Math.min(hopCapMs, deadline - now());
      if (remaining <= 0) {
        throw Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' });
      }

      const ac = new AbortController();
      activeAbortControllers.add(ac);
      const timer = setTimeout(() => ac.abort(Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' })), remaining);
      let resp;
      try {
        resp = await fetchImpl(currentUrl.href, {
          method: 'GET',
          redirect: 'manual',
          signal: ac.signal,
          headers: {
            Accept: 'application/json',
            'User-Agent': `CC-GUI/${version}`,
          },
        });
      } catch (err) {
        clearTimeout(timer);
        activeAbortControllers.delete(ac);
        if (!isEnabled() || ac.signal.reason?.disabled || err?.disabled) {
          throw Object.assign(new Error('LYRICS_DISABLED'), { code: 'DISABLED', disabled: true });
        }
        if (ac.signal.aborted || err?.name === 'AbortError' || err?.code === 'TIMEOUT') {
          throw Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' });
        }
        throw err;
      }

      try {
        if (!isEnabled()) {
          try { await Promise.resolve(resp.body?.cancel?.()).catch(() => {}); } catch {}
          throw Object.assign(new Error('LYRICS_DISABLED'), { code: 'DISABLED', disabled: true });
        }
        if (resp.status === 301 || resp.status === 302 || resp.status === 307 || resp.status === 308) {
          try { await Promise.resolve(resp.body?.cancel?.()).catch(() => {}); } catch {}
          if (hop >= 1) {
            throw Object.assign(new Error('TOO_MANY_REDIRECTS'), { code: 'BAD_REDIRECT', fatal: true });
          }
          const loc = resp.headers?.get?.('location');
          if (!loc) {
            throw Object.assign(new Error('MISSING_REDIRECT_LOCATION'), { code: 'BAD_REDIRECT', fatal: true });
          }
          let target;
          try {
            target = new URL(loc, currentUrl);
          } catch {
            throw Object.assign(new Error('INVALID_REDIRECT'), { code: 'BAD_REDIRECT', fatal: true });
          }
          // 严格锁死 origin（https + lrclib.net + 默认 443 端口）且空凭证
          if (target.origin !== LRCLIB_ORIGIN || target.username !== '' || target.password !== '') {
            throw Object.assign(new Error('CROSS_ORIGIN_REDIRECT'), { code: 'BAD_REDIRECT', fatal: true });
          }
          currentUrl = target;
          continue;
        }

        if (resp.status === 404) {
          try { await Promise.resolve(resp.body?.cancel?.()).catch(() => {}); } catch {}
          return { notFound: true, data: null };
        }
        if (resp.status !== 200) {
          try { await Promise.resolve(resp.body?.cancel?.()).catch(() => {}); } catch {}
          throw Object.assign(new Error(`UPSTREAM_${resp.status}`), { code: 'UPSTREAM_ERROR' });
        }

        const text = await readResponseTextCapped(resp, MAX_LYRICS_BYTES, isEnabled);
        if (!isEnabled()) {
          throw Object.assign(new Error('LYRICS_DISABLED'), { code: 'DISABLED', disabled: true });
        }
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw Object.assign(new Error('INVALID_JSON'), { code: 'INVALID_JSON' });
        }
        return { notFound: false, data: json };
      } finally {
        clearTimeout(timer);
        activeAbortControllers.delete(ac);
      }
    }
    throw Object.assign(new Error('TOO_MANY_REDIRECTS'), { code: 'BAD_REDIRECT', fatal: true });
  }

  return {
    onDisabled,
    _getCacheSize() { return cache.size; },

    async getLyrics({ title = '', artist = '', album = '', durationMs = 0 } = {}) {
      if (!isEnabled()) {
        return cloneResult(DISABLED_LYRICS_RESPONSE, false);
      }

      const normTitle = String(title || '').trim();
      const normArtist = String(artist || '').trim();
      const normAlbum = String(album || '').trim();
      const durationSec = Number(durationMs) > 0 ? Math.round(Number(durationMs) / 1000) : 0;

      // JSON.stringify 键结构消除歌名/歌手含 '|' 时的理论碰撞
      const cacheKey = JSON.stringify([
        normTitle.toLowerCase(),
        normArtist.toLowerCase(),
        normAlbum.toLowerCase(),
        durationSec > 0 ? Math.round(durationSec / 2) : null,
      ]);

      const cached = getCached(cacheKey);
      if (cached) return cached;

      if (inFlightByKey.has(cacheKey)) {
        const shared = await inFlightByKey.get(cacheKey);
        if (!isEnabled()) return cloneResult(DISABLED_LYRICS_RESPONSE, false);
        return cloneResult(shared, false);
      }

      const gate = checkAndAcquireRateLimit();
      if (gate.rateLimited) {
        return { rateLimited: true, retryAfterMs: gate.retryAfterMs };
      }

      const workPromise = (async () => {
        const deadline = now() + deadlineBudgetMs;
        let lastError = null;
        let fatalSecurityError = false;

        try {
          // 第一跳：精确查询 /api/get（仅当 artist 非空）
          if (normArtist) {
            if (!isEnabled()) return cloneResult(DISABLED_LYRICS_RESPONSE, false);
            const getUrl = new URL('/api/get', LRCLIB_ORIGIN);
            getUrl.searchParams.set('track_name', normTitle);
            getUrl.searchParams.set('artist_name', normArtist);
            if (normAlbum) getUrl.searchParams.set('album_name', normAlbum);
            if (durationSec > 0) getUrl.searchParams.set('duration', String(durationSec));

            try {
              const subCap = Math.min(getSubtimeoutMs, Math.max(1, deadline - now()));
              const r1 = await fetchLrclibJson(getUrl, subCap, deadline);
              if (!isEnabled()) return cloneResult(DISABLED_LYRICS_RESPONSE, false);
              if (!r1.notFound && r1.data) {
                const entry = buildEntryFromLrclibRecord(r1.data);
                if (entry) {
                  if (!isEnabled()) return cloneResult(DISABLED_LYRICS_RESPONSE, false);
                  setCached(cacheKey, entry, LYRICS_HIT_TTL_MS);
                  return entry;
                }
              }
            } catch (err) {
              if (err?.disabled || !isEnabled()) {
                return cloneResult(DISABLED_LYRICS_RESPONSE, false);
              }
              lastError = err;
              if (err?.fatal || err?.status === 400) {
                fatalSecurityError = true;
              }
            }
          }

          if (!isEnabled()) {
            return cloneResult(DISABLED_LYRICS_RESPONSE, false);
          }

          if (fatalSecurityError) {
            return makeUnavailableLyricsResponse();
          }

          // 第二跳：清洗后回退 /api/search（要求开关仍开启且至少剩 500ms 预算）
          const remainingForSearch = deadline - now();
          if (remainingForSearch < 500) {
            if (lastError) return makeUnavailableLyricsResponse();
            return makeNotFoundEntry();
          }

          const cleanTitle = cleanTitleForSearch(normTitle);
          const cleanArtist = cleanArtistForSearch(normArtist);
          const searchUrl = new URL('/api/search', LRCLIB_ORIGIN);
          if (cleanArtist) {
            searchUrl.searchParams.set('track_name', cleanTitle);
            searchUrl.searchParams.set('artist_name', cleanArtist);
          } else {
            searchUrl.searchParams.set('q', cleanTitle);
          }

          const r2 = await fetchLrclibJson(searchUrl, remainingForSearch, deadline);
          if (!isEnabled()) return cloneResult(DISABLED_LYRICS_RESPONSE, false);
          if (!r2.notFound && Array.isArray(r2.data)) {
            const picked = pickBestSearchCandidate(r2.data, durationSec);
            if (picked) {
              if (!isEnabled()) return cloneResult(DISABLED_LYRICS_RESPONSE, false);
              setCached(cacheKey, picked, LYRICS_HIT_TTL_MS);
              return picked;
            }
          }
          if (!isEnabled()) return cloneResult(DISABLED_LYRICS_RESPONSE, false);
          const miss = makeNotFoundEntry();
          setCached(cacheKey, miss, LYRICS_MISS_TTL_MS);
          return miss;
        } catch (err) {
          if (err?.disabled || !isEnabled()) {
            return cloneResult(DISABLED_LYRICS_RESPONSE, false);
          }
          return makeUnavailableLyricsResponse();
        }
      })();

      inFlightByKey.set(cacheKey, workPromise);
      try {
        const res = await workPromise;
        if (!isEnabled()) return cloneResult(DISABLED_LYRICS_RESPONSE, false);
        return cloneResult(res, false);
      } finally {
        inFlightUpstream = Math.max(0, inFlightUpstream - 1);
        if (inFlightByKey.get(cacheKey) === workPromise) {
          inFlightByKey.delete(cacheKey);
        }
      }
    },
  };
}
