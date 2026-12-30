// r376: 三路本地代理共享隔离路由层（无状态 /p/<32位capToken> 前缀 + reqSecret 双因子校验、
// SSRF 纵深防御与引用计数 undici.Agent、全 3xx 拦截、双池墓碑脱敏、统一启停与关停顺序）。
// 严格零新增第三方依赖（复用 package.json 已声明的 undici），且不静态导入 chat.js / settings.js / session-providers.js，杜绝 ESM 循环依赖。
import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { isBlockedIp } from '../utils/plugin-git-url.js';
import { resolveUpstreamHeadersTimeoutMs } from '../utils/upstream-errors.js';
import { requestTraceStore } from '../utils/request-trace.js';

export const MAX_SESSION_ROUTES = 512;
export const MAX_ONESHOT_ROUTES = 512;
export const ORPHAN_ROUTE_TTL_MS = 30 * 60_000;
export const MAX_RAW_URL_BYTES = 2048;
export const REAL_KEY_TOMBSTONE_CAP = 1024;
export const EPHEMERAL_TOKEN_TOMBSTONE_CAP = 2048;
export const MIN_FULLTEXT_REDACT_LEN = 6;

export const DEFAULT_PROXY_PORTS = Object.freeze([8788, 8789, 8790]);

// 保守路径令牌脱敏正则：覆盖 /, \/, %2F, %252F 及大小写 P/p，终止字符排除了 ] 与 } 防止吞掉 JSON 闭合符
export const PATH_TOKEN_REDACT_RE = /(?:\/|\\\/|%2[Ff]|%252[Ff])[Pp](?:\/|\\\/|%2[Ff]|%252[Ff])[^/?#\s"'<>),;\]\}]+/g;

export const ROUTE_REVOKED_ERROR_MESSAGE = '当前会话服务商配置已变更或被删除，回合已中止';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const BRANCH_A_PREFIX_RE = /^\/p(?:\/|$)/i;
const STRICT_ISOLATED_PATH_RE = /^\/p\/([A-Za-z0-9_-]{32})(\/.*)$/;
const BEARER_SINGLE_SPACE_RE = /^Bearer (\S+)$/i;
const ALLOWED_ISOLATED_PATHS = new Set(['/v1/messages', '/v1/messages/count_tokens']);

// ── 状态表（纯内存） ──────────────────────────────────────────────────────────

let mainServerRef = null;
let extraBlockedPorts = new Set();
let shuttingDown = false;

// protocol ('anthropic'|'openai'|'gemini') -> { start, stop, getPort }
const proxyLifecycles = new Map();
// routeId -> routeEntry
const routesById = new Map();
// capToken -> routeEntry
const routesByCap = new Map();
// providerId -> monotonic revision (number)
const providerRevisions = new Map();
// dispatcherKey -> { dispatcher, refCount, key }
const dispatcherPool = new Map();

// 双池墓碑：Map<secret, expiresAtMs>（按单条去重计数，同值刷新先 delete 再 set 保证 FIFO 淘汰最老条目）
const realKeyTombstones = new Map();
const ephemeralTokenTombstones = new Map();

// 依赖反转回调集合
const routeRevokeListeners = new Set();
const routeInUseCheckers = new Set();

let orphanSweepTimer = null;

// ── 脱敏工具 ──────────────────────────────────────────────────────────────────

export function redactProxyPathTokens(text) {
  if (typeof text !== 'string' || !text) return text === null || text === undefined ? '' : String(text);
  PATH_TOKEN_REDACT_RE.lastIndex = 0;
  return text.replace(PATH_TOKEN_REDACT_RE, '/p/[REDACTED]');
}

export function computeTombstoneTtlMs() {
  const upstreamTimeout = resolveUpstreamHeadersTimeoutMs();
  return Math.max(360_000, upstreamTimeout + 60_000);
}

function pruneTombstonePool(pool, now = Date.now()) {
  for (const [secret, exp] of pool) {
    if (exp <= now) pool.delete(secret);
  }
}

function addTombstone(pool, cap, secret, now = Date.now()) {
  if (typeof secret !== 'string' || secret.length < MIN_FULLTEXT_REDACT_LEN) return;
  pruneTombstonePool(pool, now);
  const exp = now + computeTombstoneTtlMs();
  // 同值刷新：先 delete 再 set，确保 Map 插入序严格对应最近写入顺序（FIFO 淘汰真正最老）
  if (pool.has(secret)) pool.delete(secret);
  pool.set(secret, exp);
  while (pool.size > cap) {
    const oldest = pool.keys().next().value;
    if (oldest === undefined) break;
    pool.delete(oldest);
  }
}

function collectEntryRealSecrets(entry) {
  const out = [];
  const up = entry?.upstream;
  if (!up || typeof up !== 'object') return out;
  if (typeof up.apiKey === 'string' && up.apiKey) out.push(up.apiKey);
  if (typeof up.authToken === 'string' && up.authToken) out.push(up.authToken);
  if (up.pool && typeof up.pool.getAllSecrets === 'function') {
    try {
      for (const s of up.pool.getAllSecrets()) {
        if (typeof s === 'string' && s) out.push(s);
      }
    } catch {}
  } else if (Array.isArray(up.apiKeys)) {
    for (const slot of up.apiKeys) {
      if (slot && typeof slot.key === 'string' && slot.key) out.push(slot.key);
    }
  }
  return out;
}

function tombstoneRouteEntrySync(entry, now = Date.now()) {
  if (!entry) return;
  // 先写墓碑、后删活跃表（零 await）
  addTombstone(ephemeralTokenTombstones, EPHEMERAL_TOKEN_TOMBSTONE_CAP, entry.capToken, now);
  addTombstone(ephemeralTokenTombstones, EPHEMERAL_TOKEN_TOMBSTONE_CAP, entry.reqSecret, now);
  for (const s of collectEntryRealSecrets(entry)) {
    addTombstone(realKeyTombstones, REAL_KEY_TOMBSTONE_CAP, s, now);
  }
}

export function getProxyRouteRedactSecrets(now = Date.now()) {
  pruneTombstonePool(realKeyTombstones, now);
  pruneTombstonePool(ephemeralTokenTombstones, now);
  const out = new Set();
  for (const entry of routesById.values()) {
    if (typeof entry.capToken === 'string' && entry.capToken.length >= MIN_FULLTEXT_REDACT_LEN) out.add(entry.capToken);
    if (typeof entry.reqSecret === 'string' && entry.reqSecret.length >= MIN_FULLTEXT_REDACT_LEN) out.add(entry.reqSecret);
    for (const s of collectEntryRealSecrets(entry)) {
      if (s.length >= MIN_FULLTEXT_REDACT_LEN) out.add(s);
    }
  }
  for (const s of realKeyTombstones.keys()) out.add(s);
  for (const s of ephemeralTokenTombstones.keys()) out.add(s);
  return Array.from(out);
}

// 注册至全局 requestTraceStore 脱敏池（活跃路由 + 双池墓碑）
requestTraceStore.registerSecretProvider('session-provider-routes', () => getProxyRouteRedactSecrets());

// ── SSRF 与 URL 归一化 / 运行时端口黑名单 / 合规 lookup / 引用计数 Dispatcher ────

export function resolveAllowClashFakeIp(env = process.env) {
  const raw = env?.CGUI_ALLOW_FAKE_IP;
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === '0' || v === 'false') return false;
    if (v === '1' || v === 'true') return true;
  }
  return true;
}

export function setMainServerRef(httpServer) {
  mainServerRef = httpServer || null;
}

export function addBlockedLoopbackPort(port) {
  if (Number.isInteger(port) && port > 0 && port <= 65535) {
    extraBlockedPorts.add(port);
  }
}

export function removeBlockedLoopbackPort(port) {
  extraBlockedPorts.delete(port);
}

export function getRuntimeBlockedPorts(extra = null) {
  const blocked = new Set(DEFAULT_PROXY_PORTS);
  if (mainServerRef && typeof mainServerRef.address === 'function') {
    try {
      const addr = mainServerRef.address();
      if (addr && typeof addr === 'object' && Number.isInteger(addr.port) && addr.port > 0) {
        blocked.add(addr.port);
      }
    } catch {}
  }
  for (const lifecycle of proxyLifecycles.values()) {
    try {
      const p = lifecycle.getPort?.();
      if (Number.isInteger(p) && p > 0) blocked.add(p);
    } catch {}
  }
  for (const p of extraBlockedPorts) blocked.add(p);
  if (extra) {
    for (const p of extra) {
      if (Number.isInteger(p) && p > 0) blocked.add(p);
    }
  }
  return blocked;
}

function isLoopbackIpForDns(ip) {
  if (typeof ip !== 'string' || !ip) return false;
  const clean = ip.split('%')[0].toLowerCase();
  if (net.isIP(clean) === 4) {
    return /^127\./.test(clean);
  }
  if (net.isIP(clean) === 6) {
    if (clean === '::1') return true;
    // 展开判定 ::1 的完整写法（如 0:0:0:0:0:0:0:1）
    const parts = clean.split('::');
    if (parts.length === 1) {
      const g = clean.split(':');
      return g.length === 8 && g.slice(0, 7).every((x) => parseInt(x, 16) === 0) && parseInt(g[7], 16) === 1;
    }
    if (parts.length === 2) {
      const left = parts[0] ? parts[0].split(':') : [];
      const right = parts[1] ? parts[1].split(':') : [];
      if (left.every((x) => parseInt(x, 16) === 0) && right.length >= 1) {
        const last = right[right.length - 1];
        const rest = right.slice(0, -1);
        return rest.every((x) => parseInt(x, 16) === 0) && parseInt(last, 16) === 1;
      }
    }
  }
  return false;
}

function extractRawHostFromUrl(rawUrl) {
  const m = String(rawUrl || '').trim().match(/^https?:\/\/([^/?#]+)/i);
  if (!m) return '';
  let authority = m[1];
  const atIdx = authority.lastIndexOf('@');
  if (atIdx >= 0) authority = authority.slice(atIdx + 1);
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    return end > 0 ? authority.slice(1, end) : authority;
  }
  const colonIdx = authority.indexOf(':');
  return colonIdx >= 0 ? authority.slice(0, colonIdx) : authority;
}

/**
 * 校验并归一化上游 baseURL（同时用于绑定准入、路由注册与转发前断言）。
 * 返回 { ok: true, normalizedBaseURL, originAndPath, hostname, port, protocol, isExplicitLoopback, isIpLiteral }
 * 或 { ok: false, reason, error }。
 */
export function validateAndNormalizeUpstreamURL(rawUrl, { blockedPorts = null, allowMainServerMissing = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, reason: 'empty_url', error: '服务商地址为空' };
  }
  const trimmed = rawUrl.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, reason: 'control_char', error: '服务商地址包含非法控制字符' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid_url', error: '服务商地址格式不合法' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'invalid_protocol', error: '服务商地址仅支持 http 或 https 协议' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'userinfo_forbidden', error: '服务商地址不得包含凭据信息' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: 'query_or_hash_forbidden', error: '服务商地址不得包含查询参数或锚点' };
  }

  const rawHostToken = extractRawHostFromUrl(trimmed).replace(/\.+$/, '').toLowerCase();
  const unbracketedHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!unbracketedHost) {
    return { ok: false, reason: 'empty_host', error: '服务商地址缺少主机名' };
  }
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: 'invalid_port', error: '服务商地址端口不合法' };
  }

  const runtimeBlocked = getRuntimeBlockedPorts(blockedPorts);
  const ipVer = net.isIP(unbracketedHost);

  if (ipVer !== 0) {
    // 拦截八进制/整数/十六进制/缩写变形（例如 0177.0.0.1、2130706433、127.1、0x7f000001）
    if (ipVer === 4 && rawHostToken !== unbracketedHost) {
      return { ok: false, reason: 'non_canonical_ip', error: '服务商地址不允许非标准 IP 变形' };
    }
    const isExplicitLoopbackIp = unbracketedHost === '127.0.0.1' || unbracketedHost === '::1';
    if (isExplicitLoopbackIp) {
      // 主服务若已挂载且尚未拿到监听端口（address() 为 null），保守拒绝本机直连
      if (mainServerRef && !allowMainServerMissing) {
        let addr = null;
        try { addr = mainServerRef.address?.(); } catch {}
        if (!addr || typeof addr !== 'object' || !Number.isInteger(addr.port) || addr.port <= 0) {
          return { ok: false, reason: 'main_port_unready', error: '本机服务端口尚未就绪，拒绝本机回环直连' };
        }
      }
      if (runtimeBlocked.has(port)) {
        return { ok: false, reason: 'blocked_loopback_port', error: '服务商地址命中本机受保护端口，已拒绝' };
      }
    } else {
      // 其余全部 IP 字面量（含 127.0.0.2、0.0.0.0/8、::、::/96、::ffff:7f00:1、fe81::1、169.254.x.x、198.18.x.x）
      // 一律传 allowClashFakeIp: false 拒绝
      if (isBlockedIp(unbracketedHost, { allowClashFakeIp: false })) {
        return { ok: false, reason: 'blocked_ip_literal', error: '服务商地址指向受限或保留 IP，已拒绝' };
      }
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const hostFmt = ipVer === 6 ? `[${unbracketedHost}]` : unbracketedHost;
    const isDefaultPort = (parsed.protocol === 'https:' && port === 443) || (parsed.protocol === 'http:' && port === 80);
    const origin = `${parsed.protocol}//${hostFmt}${isDefaultPort ? '' : `:${port}`}`;
    return {
      ok: true,
      normalizedBaseURL: `${origin}${cleanPath}`,
      originAndPath: `${parsed.protocol}//${hostFmt}:${port}${cleanPath}`,
      hostname: unbracketedHost,
      port,
      protocol: parsed.protocol,
      isExplicitLoopback: isExplicitLoopbackIp,
      isIpLiteral: true,
    };
  }

  // 主机名分支：先处理 localhost（去尾点归一化后）
  if (unbracketedHost === 'localhost') {
    if (mainServerRef && !allowMainServerMissing) {
      let addr = null;
      try { addr = mainServerRef.address?.(); } catch {}
      if (!addr || typeof addr !== 'object' || !Number.isInteger(addr.port) || addr.port <= 0) {
        return { ok: false, reason: 'main_port_unready', error: '本机服务端口尚未就绪，拒绝本机回环直连' };
      }
    }
    if (runtimeBlocked.has(port)) {
      return { ok: false, reason: 'blocked_loopback_port', error: '服务商地址命中本机受保护端口，已拒绝' };
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const isDefaultPort = (parsed.protocol === 'https:' && port === 443) || (parsed.protocol === 'http:' && port === 80);
    const origin = `${parsed.protocol}//localhost${isDefaultPort ? '' : `:${port}`}`;
    return {
      ok: true,
      normalizedBaseURL: `${origin}${cleanPath}`,
      originAndPath: `${parsed.protocol}//localhost:${port}${cleanPath}`,
      hostname: 'localhost',
      port,
      protocol: parsed.protocol,
      isExplicitLoopback: true,
      isIpLiteral: false,
    };
  }

  // 非回环域名：拒绝常见元数据/本机保留后缀
  if (
    unbracketedHost === 'metadata.google.internal'
    || unbracketedHost === 'metadata.goog'
    || unbracketedHost.endsWith('.localhost')
  ) {
    return { ok: false, reason: 'blocked_hostname', error: '服务商地址指向受限域名，已拒绝' };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const isDefaultPort = (parsed.protocol === 'https:' && port === 443) || (parsed.protocol === 'http:' && port === 80);
  const origin = `${parsed.protocol}//${unbracketedHost}${isDefaultPort ? '' : `:${port}`}`;
  return {
    ok: true,
    normalizedBaseURL: `${origin}${cleanPath}`,
    originAndPath: `${parsed.protocol}//${unbracketedHost}:${port}${cleanPath}`,
    hostname: unbracketedHost,
    port,
    protocol: parsed.protocol,
    isExplicitLoopback: false,
    isIpLiteral: false,
  };
}

function makeSsrfBlockedError(message = '目标地址未通过 SSRF 安全校验') {
  const err = new Error(message);
  err.code = 'ERR_SSRF_BLOCKED';
  return err;
}

/**
 * 构造符合 Node dns.lookup 全部调用签名的 SSRF 防护 lookup（兼容 2 参 / 数字 / null / 对象及 opts.all）。
 */
export function createSafeLookup({
  isExplicitLoopback = false,
  allowClashFakeIp = resolveAllowClashFakeIp(),
  dnsLookupImpl = dns.lookup,
} = {}) {
  return function safeLookup(hostname, options, callback) {
    let opts;
    let cb;
    if (typeof options === 'function') {
      cb = options;
      opts = {};
    } else if (typeof options === 'number') {
      cb = callback;
      opts = { family: options };
    } else {
      cb = callback;
      opts = options && typeof options === 'object' ? options : {};
    }
    if (typeof cb !== 'function') {
      throw new TypeError('callback must be a function');
    }

    const cleanHost = String(hostname || '').replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
    const isIpLiteral = net.isIP(cleanHost) !== 0;

    const lookupOpts = { ...opts, all: true };
    dnsLookupImpl(hostname, lookupOpts, (err, addrs) => {
      if (err) return cb(err);
      if (!Array.isArray(addrs) || addrs.length === 0) {
        const emptyErr = new Error(`DNS 解析未返回任何地址: ${cleanHost || 'unknown'}`);
        emptyErr.code = 'ENOTFOUND';
        return cb(emptyErr);
      }

      if (isExplicitLoopback) {
        // 显式本机直连（含 localhost）：二次校验全部解析结果均属于 127.0.0.0/8 或 ::1，否则整组拒绝
        for (const item of addrs) {
          if (!item || !isLoopbackIpForDns(item.address)) {
            return cb(makeSsrfBlockedError('本机回环地址解析出非回环 IP，已拒绝'));
          }
        }
      } else {
        // 非回环域名 / IP 字面量：IP 字面量硬禁 Clash fake-IP，非回环域名按 allowClashFakeIp 判定；
        // 且所有解析结果均不得命中 isBlockedIp（含全部回环 IP、私网、链路本地、::/96 等）
        const effectiveFakeIp = isIpLiteral ? false : Boolean(allowClashFakeIp);
        for (const item of addrs) {
          const ip = item?.address;
          if (!ip || isLoopbackIpForDns(ip) || isBlockedIp(ip, { allowClashFakeIp: effectiveFakeIp })) {
            return cb(makeSsrfBlockedError('目标域名解析出受限地址，已拒绝'));
          }
        }
      }

      if (opts.all) {
        return cb(null, addrs);
      }
      return cb(null, addrs[0].address, addrs[0].family);
    });
  };
}

/**
 * 在绑定准入或建连前异步复核域名 DNS（用于配置准入阶段拦云元数据/内网域名；https 解析失败按断网场景仍由连接时 lookup 兜底）。
 */
export async function verifyUpstreamDnsForBinding(urlInfo, { allowClashFakeIp = resolveAllowClashFakeIp(), dnsLookupImpl = dns.lookup } = {}) {
  if (!urlInfo || !urlInfo.ok) return urlInfo;
  if (urlInfo.isIpLiteral) return { ok: true };
  const safeLookup = createSafeLookup({
    isExplicitLoopback: urlInfo.isExplicitLoopback,
    allowClashFakeIp,
    dnsLookupImpl,
  });
  return new Promise((resolve) => {
    safeLookup(urlInfo.hostname, { all: true }, (err) => {
      if (!err) return resolve({ ok: true });
      if (err.code === 'ERR_SSRF_BLOCKED') {
        return resolve({ ok: false, reason: 'ssrf_dns_blocked', error: '服务商地址解析到受限内网或回环地址，已拒绝' });
      }
      // 显式 localhost 若无法解析，直接拒绝；https 外部域名离线解析失败放行准入，实际发请求时连接阶段 lookup 仍硬拦
      if (urlInfo.isExplicitLoopback || urlInfo.protocol === 'http:') {
        return resolve({ ok: false, reason: 'dns_unresolvable', error: '服务商地址无法解析，已拒绝' });
      }
      return resolve({ ok: true });
    });
  });
}

// ── 引用计数 Dispatcher 池 ───────────────────────────────────────────────────

function dispatcherKeyOf(providerFp, allowClashFakeIp, isExplicitLoopback) {
  return `${String(providerFp || '')}|${allowClashFakeIp ? '1' : '0'}|${isExplicitLoopback ? '1' : '0'}`;
}

function acquireDispatcher({ providerFp, allowClashFakeIp, isExplicitLoopback, dnsLookupImpl = dns.lookup }) {
  const key = dispatcherKeyOf(providerFp, allowClashFakeIp, isExplicitLoopback);
  const existing = dispatcherPool.get(key);
  if (existing) {
    existing.refCount += 1;
    return existing;
  }
  const lookup = createSafeLookup({ isExplicitLoopback, allowClashFakeIp, dnsLookupImpl });
  const dispatcher = new Agent({
    connect: { lookup },
    headersTimeout: resolveUpstreamHeadersTimeoutMs(),
    bodyTimeout: 0,
  });
  const rec = { key, dispatcher, refCount: 1 };
  dispatcherPool.set(key, rec);
  return rec;
}

function releaseDispatcher(rec) {
  if (!rec) return;
  const cur = dispatcherPool.get(rec.key);
  if (!cur || cur !== rec) return;
  cur.refCount -= 1;
  if (cur.refCount <= 0) {
    dispatcherPool.delete(rec.key);
    try {
      const p = cur.dispatcher.close?.();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {}
  }
}

export function getDispatcherPoolSnapshotForTest() {
  const out = {};
  for (const [k, rec] of dispatcherPool) {
    out[k] = { refCount: rec.refCount };
  }
  return out;
}

// ── 上游 URL 拼装净化 & 公共安全 fetch（全 3xx 拦截 + inFlightControllers） ──

/**
 * 将规范化后的 baseURL 与剥离前缀后的 strippedUrl（strippedPathname + rawQuery）安全拼接，
 * 避免 /v1/v1 重复叠加，并二次校验 baseURL 不含 query/hash/userinfo。
 */
export function buildSafeUpstreamUrl(baseURL, strippedPathname, rawQuery = '') {
  const normBase = String(baseURL || '').trim().replace(/\/+$/, '');
  const u = new URL(normBase);
  if (u.search || u.hash || u.username || u.password) {
    throw new Error('upstream baseURL must not contain userinfo, query or hash');
  }
  let p = String(strippedPathname || '/');
  if (!p.startsWith('/')) p = `/${p}`;
  if (/\/v1$/i.test(normBase) && /^\/v1(\/|$)/i.test(p)) {
    p = p.slice(3) || '/';
  }
  const q = typeof rawQuery === 'string' && rawQuery.startsWith('?') ? rawQuery : '';
  return `${normBase}${p}${q}`;
}

export async function cancelRedirectResponseBody(resp) {
  if (!resp) return;
  try {
    if (resp.body && typeof resp.body.cancel === 'function') {
      await resp.body.cancel().catch(() => {});
    } else if (resp.body && typeof resp.body.destroy === 'function') {
      resp.body.destroy();
    }
  } catch {}
}

/**
 * 三路本地代理统一上游请求出口：
 * - 强制使用 undici.fetch + redirect: 'manual'（禁止跟随任何 3xx）；
 * - 若传入 routeEntry，使用该路由绑定且引用计数的 SSRF 防护 Dispatcher，并把 AbortController 挂入 routeEntry.inFlightControllers；
 * - 若遇任意 300..399 状态码，立即取消响应体且绝不读取/回显 Location 头，返回 { redirectBlocked: true, status, response: null }。
 */
export async function safeUpstreamFetch(url, init = {}, {
  routeEntry = null,
  externalSignal = null,
  timeoutMs = 0,
  fetchImpl = undiciFetch,
} = {}) {
  if (routeEntry && routeEntry.revoked) {
    const err = new Error(ROUTE_REVOKED_ERROR_MESSAGE);
    err.code = 'ERR_ROUTE_REVOKED';
    throw err;
  }

  const ac = new AbortController();
  let timedOut = false;
  let extListener = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      ac.abort();
    } else {
      extListener = () => ac.abort();
      externalSignal.addEventListener('abort', extListener, { once: true });
    }
  }
  if (init.signal && init.signal !== externalSignal) {
    if (init.signal.aborted) {
      ac.abort();
    } else {
      const s = init.signal;
      const onInitAbort = () => ac.abort();
      s.addEventListener('abort', onInitAbort, { once: true });
      ac.signal.addEventListener('abort', () => s.removeEventListener('abort', onInitAbort), { once: true });
    }
  }

  if (routeEntry) {
    routeEntry.inFlightControllers.add(ac);
    // 注册后立刻复核一次，防并发吊销窗口漏 abort
    if (routeEntry.revoked) {
      ac.abort();
    }
  }

  const timer = timeoutMs > 0
    ? setTimeout(() => {
      if (!ac.signal.aborted) {
        timedOut = true;
        ac.abort();
      }
    }, timeoutMs)
    : null;

  const finalInit = {
    ...init,
    signal: ac.signal,
    redirect: 'manual',
    ...(routeEntry?.dispatcherRec?.dispatcher ? { dispatcher: routeEntry.dispatcherRec.dispatcher } : {}),
  };

  try {
    const resp = await fetchImpl(url, finalInit);
    if (resp && resp.status >= 300 && resp.status < 400) {
      await cancelRedirectResponseBody(resp);
      return {
        redirectBlocked: true,
        status: resp.status,
        response: null,
        timedOut: false,
      };
    }
    return {
      redirectBlocked: false,
      status: resp?.status ?? 0,
      response: resp,
      timedOut: false,
    };
  } catch (err) {
    if (timedOut) {
      const te = new Error(`upstream headers timeout (${timeoutMs}ms)`, { cause: err });
      te.name = 'TimeoutError';
      te.upstreamHeadersTimeoutMs = timeoutMs;
      throw te;
    }
    throw err;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (extListener && externalSignal) externalSignal.removeEventListener('abort', extListener);
    if (routeEntry) routeEntry.inFlightControllers.delete(ac);
  }
}

// ── 两类分支前置安全校验（分支 A /p/<cap> 严格隔离 + 分支 B 维持全局） ─────────

function getRawHeaderValues(rawHeaders, lowerName) {
  const vals = [];
  if (!Array.isArray(rawHeaders)) return vals;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i] || '').toLowerCase() === lowerName) {
      vals.push(String(rawHeaders[i + 1] ?? ''));
    }
  }
  return vals;
}

function isAllowedLoopbackHostHeader(hostVal, boundPort) {
  if (typeof hostVal !== 'string' || !hostVal || !Number.isInteger(boundPort) || boundPort <= 0) return false;
  if (CONTROL_CHAR_RE.test(hostVal) || /\s/.test(hostVal)) return false;
  const lower = hostVal.toLowerCase();
  return (
    lower === `127.0.0.1:${boundPort}`
    || lower === `localhost:${boundPort}`
    || lower === `[::1]:${boundPort}`
  );
}

function timingSafeEqualUtf8(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * 统一前置请求审查器（三路本地代理 handle 入口首位调用）。
 * 返回：
 *  - { action: 'reject', status: 403 | 404, code, message }
 *  - { action: 'isolated', entry, strippedPathname, rawQuery, strippedUrl }
 *  - { action: 'global', rawPathname, rawQuery }
 */
export function inspectProxyRequest(req, { protocol, boundPort }) {
  // 1. 唯一 Host 头回环校验（防 Host 缺失、重复、非回环、带尾点 localhost.、错误端口）
  const hostVals = getRawHeaderValues(req.rawHeaders, 'host');
  if (hostVals.length !== 1 || !isAllowedLoopbackHostHeader(hostVals[0], boundPort)) {
    return { action: 'reject', status: 403, code: 'forbidden_host', message: 'Forbidden host' };
  }

  // 2. raw URL 校验（先长度、首字符 /、无控制符；按原始首个 ? 拆分，禁 new URL()；仅 rawPathname 检 .. // \ %）
  const rawUrl = typeof req.url === 'string' ? req.url : '';
  if (!rawUrl || Buffer.byteLength(rawUrl, 'utf8') > MAX_RAW_URL_BYTES) {
    return { action: 'reject', status: 403, code: 'forbidden_url', message: 'Forbidden request path' };
  }
  if (!rawUrl.startsWith('/') || CONTROL_CHAR_RE.test(rawUrl)) {
    return { action: 'reject', status: 403, code: 'forbidden_url', message: 'Forbidden request path' };
  }
  const qIdx = rawUrl.indexOf('?');
  const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const rawQuery = qIdx >= 0 ? rawUrl.slice(qIdx) : '';

  if (
    rawPathname.includes('\\')
    || rawPathname.includes('//')
    || rawPathname.includes('%')
    || /(?:^|\/)\.\.(?:\/|$)/.test(rawPathname)
  ) {
    return { action: 'reject', status: 403, code: 'forbidden_path', message: 'Forbidden request path' };
  }

  // 3. 分支判断：命中 /^\/p(?:\/|$)/i 一律归分支 A（严禁回落全局）
  if (BRANCH_A_PREFIX_RE.test(rawPathname)) {
    const m = STRICT_ISOLATED_PATH_RE.exec(rawPathname);
    if (!m) {
      return { action: 'reject', status: 403, code: 'invalid_route_prefix', message: 'Forbidden session route' };
    }
    const capToken = m[1];
    const strippedPathname = m[2];

    const entry = routesByCap.get(capToken);
    if (!entry || entry.revoked || entry.protocol !== protocol || entry.boundPort !== boundPort) {
      return { action: 'reject', status: 403, code: 'route_not_found', message: 'Forbidden session route' };
    }

    // 4. 端点白名单（仅放行 POST /v1/messages 与 POST /v1/messages/count_tokens）
    //    注意：Spike 3 实证 CLI 会无鉴权预检 GET /p/<cap>/api/hello，按白名单自然拦截返 404/403 不阻断主流程。
    //    先验白名单还是先验鉴权？按方案 §4.2 顺序：第 3 步验 capToken/协议/端口 → 第 4 步验鉴权 → 第 5 步白名单。
    //    Spike 3 实测对 /api/hello 返回 403 或 404 均不阻断主流程；此处按方案严格执行第 4 步鉴权再第 5 步白名单，
    //    对缺鉴权头的 /api/hello 直接回 403（无凭据回显），带合法鉴权的非白名单路径回 404。
    const authVals = getRawHeaderValues(req.rawHeaders, 'authorization');
    const apiKeyVals = getRawHeaderValues(req.rawHeaders, 'x-api-key');
    if (authVals.length > 1 || apiKeyVals.length > 1) {
      return { action: 'reject', status: 403, code: 'duplicate_auth_header', message: 'Forbidden credentials' };
    }

    let bearerToken = null;
    if (authVals.length === 1) {
      const bm = BEARER_SINGLE_SPACE_RE.exec(authVals[0]);
      if (!bm) {
        return { action: 'reject', status: 403, code: 'malformed_authorization', message: 'Forbidden credentials' };
      }
      bearerToken = bm[1];
    }

    // Spike 3 实证：CLI 2.1.358 在 ANTHROPIC_API_KEY="" 时完全不发 x-api-key 头，因此空 x-api-key 直接拒 403
    let apiKeyToken = null;
    if (apiKeyVals.length === 1) {
      if (apiKeyVals[0] === '') {
        return { action: 'reject', status: 403, code: 'empty_api_key', message: 'Forbidden credentials' };
      }
      apiKeyToken = apiKeyVals[0];
    }

    if (bearerToken === null && apiKeyToken === null) {
      return { action: 'reject', status: 403, code: 'missing_credentials', message: 'Forbidden credentials' };
    }
    if (bearerToken !== null && apiKeyToken !== null && !timingSafeEqualUtf8(bearerToken, apiKeyToken)) {
      return { action: 'reject', status: 403, code: 'mismatched_credentials', message: 'Forbidden credentials' };
    }

    const presentedSecret = bearerToken !== null ? bearerToken : apiKeyToken;
    if (!timingSafeEqualUtf8(presentedSecret, entry.reqSecret)) {
      return { action: 'reject', status: 403, code: 'invalid_credentials', message: 'Forbidden credentials' };
    }

    if (req.method !== 'POST' || !ALLOWED_ISOLATED_PATHS.has(strippedPathname)) {
      return { action: 'reject', status: 404, code: 'endpoint_not_allowed', message: 'Not found' };
    }

    entry.lastUsedAt = Date.now();
    return {
      action: 'isolated',
      entry,
      strippedPathname,
      rawQuery,
      strippedUrl: `${strippedPathname}${rawQuery}`,
    };
  }

  // 分支 B：非 /p 路径，回落原有全局上游处理
  return {
    action: 'global',
    rawPathname,
    rawQuery,
  };
}

export function writeProxyRejection(clientRes, verdict) {
  if (!clientRes || clientRes.writableEnded || clientRes.destroyed) return;
  const status = verdict?.status === 404 ? 404 : 403;
  const msg = verdict?.message || (status === 404 ? 'Not found' : 'Forbidden');
  clientRes.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  clientRes.end(JSON.stringify({ type: 'error', error: { type: status === 404 ? 'not_found_error' : 'authentication_error', message: msg } }));
}

// ── 路由注册、配额回收、revision 管理与原子吊销 ───────────────────────────────

export function getProviderRevision(providerId) {
  if (typeof providerId !== 'string' || !providerId) return 0;
  return providerRevisions.get(providerId) || 0;
}

export function bumpProviderRevision(providerId) {
  if (typeof providerId !== 'string' || !providerId) return 0;
  const next = (providerRevisions.get(providerId) || 0) + 1;
  providerRevisions.set(providerId, next);
  return next;
}

export function registerRouteRevokeListener(fn) {
  if (typeof fn !== 'function') return () => {};
  routeRevokeListeners.add(fn);
  return () => { routeRevokeListeners.delete(fn); };
}

export function registerRouteInUseChecker(fn) {
  if (typeof fn !== 'function') return () => {};
  routeInUseCheckers.add(fn);
  return () => { routeInUseCheckers.delete(fn); };
}

function isRouteReferencedByLiveSlot(routeId) {
  for (const checker of routeInUseCheckers) {
    try {
      if (checker(routeId) === true) return true;
    } catch {}
  }
  return false;
}

function generateCapToken32() {
  // 24 字节 base64url 恒定 32 字符，严格匹配 /^[A-Za-z0-9_-]{32}$/
  return crypto.randomBytes(24).toString('base64url');
}

function generateReqSecret() {
  return `r376_${crypto.randomBytes(24).toString('base64url')}`;
}

function deleteRouteEntryInternal(entry, { abortInFlight = true, now = Date.now() } = {}) {
  if (!entry || entry.revoked) return;
  entry.revoked = true;
  // 1. 先写墓碑、后删活跃表（零 await）
  tombstoneRouteEntrySync(entry, now);
  routesById.delete(entry.routeId);
  routesByCap.delete(entry.capToken);
  // 2. 触发每条在途上游请求 abort()
  if (abortInFlight && entry.inFlightControllers.size > 0) {
    for (const ac of [...entry.inFlightControllers]) {
      try { ac.abort(); } catch {}
    }
    entry.inFlightControllers.clear();
  }
  // 3. 递减 Dispatcher 引用计数（归零立即 close()）
  if (entry.dispatcherRec) {
    releaseDispatcher(entry.dispatcherRec);
    entry.dispatcherRec = null;
  }
}

export function sweepOrphanRoutes(now = Date.now()) {
  let swept = 0;
  for (const entry of [...routesById.values()]) {
    if (now - entry.lastUsedAt < ORPHAN_ROUTE_TTL_MS) continue;
    if (isRouteReferencedByLiveSlot(entry.routeId)) continue;
    deleteRouteEntryInternal(entry, { abortInFlight: false, now });
    swept += 1;
  }
  return swept;
}

function ensureOrphanSweepTimer() {
  if (orphanSweepTimer) return;
  orphanSweepTimer = setInterval(() => {
    try { sweepOrphanRoutes(Date.now()); } catch {}
  }, 5 * 60_000);
  orphanSweepTimer.unref?.();
}

function evictOldestOrphanByKind(kind, now = Date.now()) {
  let victim = null;
  for (const entry of routesById.values()) {
    if (entry.kind !== kind) continue;
    if (isRouteReferencedByLiveSlot(entry.routeId)) continue;
    if (!victim || entry.lastUsedAt < victim.lastUsedAt) {
      victim = entry;
    }
  }
  if (!victim) return false;
  deleteRouteEntryInternal(victim, { abortInFlight: false, now });
  return true;
}

function countRoutesByKind(kind) {
  let count = 0;
  for (const entry of routesById.values()) {
    if (entry.kind === kind) count += 1;
  }
  return count;
}

/**
 * 注册一条隔离路由（支持主会话 'session' 与一次性旁路 'oneshot' 双配额）。
 * 返回 { ok: true, routeId, capToken, reqSecret, proxyBaseUrl, entry }
 * 或 { ok: false, status, code, error }。
 */
export function registerIsolatedRoute({
  protocol,
  boundPort,
  providerId,
  providerFp,
  upstream,
  customHeaders = null,
  kind = 'session',
  sessionId = null,
  allowClashFakeIp = resolveAllowClashFakeIp(),
  dnsLookupImpl = dns.lookup,
  blockedPorts = null,
} = {}) {
  if (shuttingDown) {
    return { ok: false, status: 503, code: 'PROXY_START_FAILED', error: '服务正在关闭，无法建立隔离转发路由' };
  }
  if (protocol !== 'anthropic' && protocol !== 'openai' && protocol !== 'gemini') {
    return { ok: false, status: 400, code: 'INVALID_PROVIDER_BINDING', error: '不支持的服务商协议' };
  }
  if (!Number.isInteger(boundPort) || boundPort <= 0) {
    return { ok: false, status: 503, code: 'PROXY_START_FAILED', error: '本地转发代理端口未就绪' };
  }
  const urlCheck = validateAndNormalizeUpstreamURL(upstream?.baseURL, { blockedPorts });
  if (!urlCheck.ok) {
    return { ok: false, status: 409, code: 'SESSION_PROVIDER_UNAVAILABLE', error: urlCheck.error };
  }

  const routeKind = kind === 'oneshot' ? 'oneshot' : 'session';
  const quota = routeKind === 'oneshot' ? MAX_ONESHOT_ROUTES : MAX_SESSION_ROUTES;
  const now = Date.now();
  if (countRoutesByKind(routeKind) >= quota) {
    // 满额先按最旧回收无引用孤儿，仍满返回 503 PROXY_ROUTE_CAPACITY_FULL
    sweepOrphanRoutes(now);
    while (countRoutesByKind(routeKind) >= quota) {
      if (!evictOldestOrphanByKind(routeKind, now)) {
        return {
          ok: false,
          status: 503,
          code: 'PROXY_ROUTE_CAPACITY_FULL',
          error: '本地隔离转发路由配额已满，请关闭闲置会话后重试',
        };
      }
    }
  }

  let capToken = generateCapToken32();
  while (routesByCap.has(capToken)) capToken = generateCapToken32();
  const reqSecret = generateReqSecret();
  const routeId = `rt_${crypto.randomBytes(12).toString('hex')}`;

  const dispatcherRec = acquireDispatcher({
    providerFp: providerFp || providerId || routeId,
    allowClashFakeIp,
    isExplicitLoopback: urlCheck.isExplicitLoopback,
    dnsLookupImpl,
  });

  // 深拷贝不可变快照（与模块级 upstream 彻底解耦）
  const frozenUpstream = {
    ...upstream,
    baseURL: urlCheck.normalizedBaseURL,
    models: Array.isArray(upstream.models) ? [...upstream.models] : [],
    apiKeys: Array.isArray(upstream.apiKeys) ? upstream.apiKeys.map((k) => (k && typeof k === 'object' ? { ...k } : k)) : [],
    modelWindows: (upstream.modelWindows && typeof upstream.modelWindows === 'object') ? { ...upstream.modelWindows } : null,
  };
  const FORBIDDEN_CUSTOM_HEADERS = new Set([
    'host',
    'authorization',
    'proxy-authorization',
    'x-api-key',
    'x-goog-api-key',
    'content-length',
    'content-type',
    'transfer-encoding',
    'connection',
    'te',
    'upgrade',
    'keep-alive',
  ]);
  // r376 (R3-建议B): 拦截全部 C0 控制字符与 DEL（保留合法 HTAB 0x09）
  // eslint-disable-next-line no-control-regex
  const HEADER_CTRL_RE = /[\x00-\x08\x0a-\x1f\x7f]/;
  const HEADER_NAME_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
  const normCustomHeaders = {};
  if (customHeaders && typeof customHeaders === 'object' && !Array.isArray(customHeaders)) {
    for (const [k, v] of Object.entries(customHeaders)) {
      if (typeof k !== 'string' || typeof v !== 'string') continue;
      if (HEADER_CTRL_RE.test(k) || HEADER_CTRL_RE.test(v)) continue;
      const kl = k.trim().toLowerCase();
      if (!kl || !HEADER_NAME_TOKEN_RE.test(kl) || FORBIDDEN_CUSTOM_HEADERS.has(kl)) continue;
      normCustomHeaders[kl] = v;
    }
  }

  const entry = {
    routeId,
    capToken,
    reqSecret,
    protocol,
    boundPort,
    providerId: String(providerId || ''),
    providerFp: String(providerFp || ''),
    kind: routeKind,
    sessionId: sessionId ? String(sessionId) : null,
    upstream: frozenUpstream,
    customHeaders: Object.keys(normCustomHeaders).length ? Object.freeze(normCustomHeaders) : null,
    urlInfo: urlCheck,
    dispatcherRec,
    inFlightControllers: new Set(),
    createdAt: now,
    lastUsedAt: now,
    revoked: false,
  };

  routesById.set(routeId, entry);
  routesByCap.set(capToken, entry);
  ensureOrphanSweepTimer();

  return {
    ok: true,
    routeId,
    capToken,
    reqSecret,
    proxyBaseUrl: `http://127.0.0.1:${boundPort}/p/${capToken}`,
    entry,
  };
}

export function revokeRouteById(routeId, { abortInFlight = true } = {}) {
  const entry = routesById.get(routeId);
  if (!entry) return false;
  deleteRouteEntryInternal(entry, { abortInFlight, now: Date.now() });
  return true;
}

/**
 * 同步原子吊销某 providerId 关联的全部隔离路由：
 * ① providerRevision 自增；
 * ② 凭据先入双池墓碑、后从活跃表删、递减 Dispatcher 引用计数（归零 close()）；
 * ③ 触发每条路由 inFlightControllers 全部 abort() 断连旧上游；
 * ④ 同步通知已注册监听器中止关联主槽位与不可中断旁路子进程。
 */
export function revokeRoutesByProvider(providerId) {
  if (typeof providerId !== 'string' || !providerId) return { revision: 0, revokedRouteIds: [] };
  const revision = bumpProviderRevision(providerId);
  const now = Date.now();
  const revokedRouteIds = [];
  for (const entry of [...routesById.values()]) {
    if (entry.providerId !== providerId) continue;
    revokedRouteIds.push(entry.routeId);
    deleteRouteEntryInternal(entry, { abortInFlight: true, now });
  }
  if (revokedRouteIds.length > 0 || routeRevokeListeners.size > 0) {
    const idSet = new Set(revokedRouteIds);
    for (const listener of [...routeRevokeListeners]) {
      try {
        listener({ providerId, revision, revokedRouteIds, revokedRouteIdSet: idSet });
      } catch {}
    }
  }
  return { revision, revokedRouteIds };
}

/**
 * r376 (S3): 按 sessionId（大小写无关）兜底吊销关联的全部隔离路由（用于永久删除会话后立即清理残留孤儿路由，不依赖 30min TTL）。
 */
export function revokeRoutesBySession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return [];
  const target = sessionId.trim().toLowerCase();
  const now = Date.now();
  const revokedRouteIds = [];
  for (const entry of [...routesById.values()]) {
    if (typeof entry.sessionId !== 'string' || entry.sessionId.trim().toLowerCase() !== target) continue;
    revokedRouteIds.push(entry.routeId);
    deleteRouteEntryInternal(entry, { abortInFlight: true, now });
  }
  if (revokedRouteIds.length > 0 && routeRevokeListeners.size > 0) {
    const idSet = new Set(revokedRouteIds);
    for (const listener of [...routeRevokeListeners]) {
      try {
        listener({ providerId: null, sessionId: target, revision: 0, revokedRouteIds, revokedRouteIdSet: idSet });
      } catch {}
    }
  }
  return revokedRouteIds;
}

export function revokeAllRoutes({ clearTombstones = false } = {}) {
  const now = Date.now();
  const revokedRouteIds = [];
  for (const entry of [...routesById.values()]) {
    revokedRouteIds.push(entry.routeId);
    deleteRouteEntryInternal(entry, { abortInFlight: true, now });
  }
  if (clearTombstones) {
    realKeyTombstones.clear();
    ephemeralTokenTombstones.clear();
  }
  if (revokedRouteIds.length > 0) {
    const idSet = new Set(revokedRouteIds);
    for (const listener of [...routeRevokeListeners]) {
      try {
        listener({ providerId: '*', revision: 0, revokedRouteIds, revokedRouteIdSet: idSet });
      } catch {}
    }
  }
  return revokedRouteIds;
}

export function getRouteById(routeId) {
  return routesById.get(routeId) || null;
}

export function getRouteStatsForTest() {
  return {
    total: routesById.size,
    sessionCount: countRoutesByKind('session'),
    oneshotCount: countRoutesByKind('oneshot'),
    realKeyTombstones: realKeyTombstones.size,
    ephemeralTokenTombstones: ephemeralTokenTombstones.size,
    dispatchers: dispatcherPool.size,
    shuttingDown,
  };
}

// ── 统一三路本地代理启停与关停顺序 ────────────────────────────────────────────

export function registerProxyLifecycle(protocol, { start, stop, getPort }) {
  if (!protocol || typeof start !== 'function' || typeof stop !== 'function' || typeof getPort !== 'function') return;
  proxyLifecycles.set(protocol, { start, stop, getPort });
}

export function isProxyRegistryShuttingDown() {
  return shuttingDown;
}

export function setProxyRegistryShuttingDownForTest(val) {
  shuttingDown = Boolean(val);
}

/**
 * 按需拉起指定协议的本地代理；shuttingDown 为真直接拒，启动失败返回 { ok: false, status: 503, code: 'PROXY_START_FAILED', error }。
 */
export async function ensureProxyStarted(protocol) {
  if (shuttingDown) {
    return { ok: false, status: 503, code: 'PROXY_START_FAILED', error: '服务正在关闭，无法启动本地转发代理' };
  }
  const lc = proxyLifecycles.get(protocol);
  if (!lc) {
    return { ok: false, status: 503, code: 'PROXY_START_FAILED', error: `未注册 ${protocol} 转发代理` };
  }
  try {
    const existing = lc.getPort();
    if (Number.isInteger(existing) && existing > 0) {
      return { ok: true, port: existing };
    }
    const port = await lc.start();
    if (shuttingDown || !Number.isInteger(port) || port <= 0) {
      return { ok: false, status: 503, code: 'PROXY_START_FAILED', error: '本地转发代理启动失败' };
    }
    return { ok: true, port };
  } catch {
    return { ok: false, status: 503, code: 'PROXY_START_FAILED', error: '本地转发代理启动失败' };
  }
}

/**
 * 统一关停任务（严格按方案 §4.2 顺序）：
 * ① 置 shuttingDown = true；
 * ② 中止全部活跃/空闲槽位子进程与旁路子进程；
 * ③ 清路由表、中止全部在途上游连接并清空墓碑；
 * ④ 停三路代理；
 * ⑤ close() 全部剩余 Dispatcher。
 */
export async function shutdownAllProxiesAndRoutes({ abortAllSlots = null } = {}) {
  shuttingDown = true;
  if (orphanSweepTimer) {
    clearInterval(orphanSweepTimer);
    orphanSweepTimer = null;
  }

  // ② 中止全部槽位子进程与旁路任务
  if (typeof abortAllSlots === 'function') {
    try { await abortAllSlots(); } catch {}
  }

  // ③ 清路由表、中止全部在途上游并清空墓碑
  revokeAllRoutes({ clearTombstones: true });

  // ④ 停三路代理
  const stops = [];
  for (const lc of proxyLifecycles.values()) {
    try {
      const p = lc.stop();
      if (p && typeof p.then === 'function') stops.push(p.catch(() => {}));
    } catch {}
  }
  if (stops.length > 0) {
    await Promise.allSettled(stops);
  }

  // ⑤ 关闭全部剩余 Dispatcher
  const closes = [];
  for (const rec of [...dispatcherPool.values()]) {
    dispatcherPool.delete(rec.key);
    try {
      const p = rec.dispatcher.close?.();
      if (p && typeof p.then === 'function') closes.push(p.catch(() => {}));
    } catch {}
  }
  if (closes.length > 0) {
    await Promise.allSettled(closes);
  }
}

export function resetProxyRouteRegistryForTest() {
  shuttingDown = false;
  if (orphanSweepTimer) {
    clearInterval(orphanSweepTimer);
    orphanSweepTimer = null;
  }
  for (const entry of [...routesById.values()]) {
    deleteRouteEntryInternal(entry, { abortInFlight: true });
  }
  routesById.clear();
  routesByCap.clear();
  providerRevisions.clear();
  realKeyTombstones.clear();
  ephemeralTokenTombstones.clear();
  extraBlockedPorts.clear();
  for (const rec of [...dispatcherPool.values()]) {
    dispatcherPool.delete(rec.key);
    try { rec.dispatcher.close?.()?.catch?.(() => {}); } catch {}
  }
}
