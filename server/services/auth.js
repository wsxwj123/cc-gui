// Password auth for LAN/Tailscale exposure & r335 managed public tunnel sessions.
//
// Design: only EXTERNAL clients need a password — requests originating from
// 127.0.0.1 (the host itself, without CF markers and with loopback Host) always
// bypass auth so local use is friction-free.
//
// No third-party deps: scrypt for the password hash, HMAC-signed cookie tokens,
// all from Node's built-in `crypto`.
import { scryptSync, randomBytes, timingSafeEqual, createHmac } from 'crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';
import {
  maskIp,
  normalizeRequestPath,
  pathHasDotDotSegment,
  summarizeUa,
  validateStrongPassword,
} from '../utils/tunnel-ssh-guard.js';

// 动态求值网络配置文件路径：绝不在模块顶层静态固化 homedir()，确保动态切换 HOME/USERPROFILE 后绝不污染宿主机真实配置。
export function getNetworkConfigPath() {
  return join(homedir(), '.claude-gui', 'network.json');
}

// 进程内串行互斥锁：防止 POST /api/tunnel/start 与 POST /api/network/password / POST /api/tunnel/password
// 并发交错导致降密 TOCTOU 竞态。
let networkConfigQueue = Promise.resolve();
export function withNetworkConfigLock(fn) {
  const run = networkConfigQueue.then(fn, fn);
  networkConfigQueue = run.catch(() => {});
  return run;
}

// ── config (shared file with host/port) ──────────────────────────
export function loadConfig() {
  try {
    const cfgPath = getNetworkConfigPath();
    if (existsSync(cfgPath)) return JSON.parse(readFileSync(cfgPath, 'utf-8'));
  } catch {}
  return {};
}
function saveConfig(obj) {
  const cfgPath = getNetworkConfigPath();
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify(obj, null, 2));
}
// Merge a partial update WITHOUT clobbering sibling fields (host/port vs
// passwordHash vs tokenSecret all live in this one file).
export function updateConfig(partial) {
  const next = { ...loadConfig(), ...partial };
  saveConfig(next);
  return next;
}

// ── password ─────────────────────────────────────────────────────
export function hasPassword() {
  return !!loadConfig().passwordHash;
}
export function isDefaultPasswordActive() {
  return loadConfig().defaultPassword === true;
}
// Fail-Closed：未设口令、仍为默认临时口令、存量缺失 passwordStrong 标记或标记非 true 均判未达标。
export function hasStrongTunnelPassword() {
  const cfg = loadConfig();
  return Boolean(cfg.passwordHash && cfg.defaultPassword !== true && cfg.passwordStrong === true);
}
export function setPassword(plain) {
  const str = String(plain);
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(str, salt, 64).toString('hex');
  const passwordStrong = validateStrongPassword(str).ok;
  // 用户显式设的密码 → 清掉"默认密码"标记与明文，并实时同步强口令达标状态。
  updateConfig({
    passwordHash: { salt, hash },
    defaultPassword: false,
    defaultPasswordPlain: null,
    passwordStrong,
  });
  return { passwordStrong };
}
// 公开版首启:生成【每台随机】的默认局域网密码(非全网统一硬编码),存明文供本机 UI 显示一次
// (手机连时要输;显示随机串成本为零,消灭"全网统一已知凭证"这个灾难面)。返回明文。
export function setDefaultRandomPassword() {
  const plain = randomBytes(4).toString('hex'); // 8 位十六进制,32bit 熵,配合限速在线爆破不可行
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(plain, salt, 64).toString('hex');
  updateConfig({
    passwordHash: { salt, hash },
    defaultPassword: true,
    defaultPasswordPlain: plain,
    passwordStrong: false,
  });
  return plain;
}
export function clearPassword() {
  const c = loadConfig();
  delete c.passwordHash;
  delete c.passwordStrong;
  saveConfig(c);
}
export function verifyPassword(plain) {
  if (typeof plain !== 'string' || !plain) return false;
  const rec = loadConfig().passwordHash;
  if (!rec || !rec.salt || !rec.hash) return false;
  const candidate = scryptSync(plain, rec.salt, 64);
  const stored = Buffer.from(rec.hash, 'hex');
  return candidate.length === stored.length && timingSafeEqual(candidate, stored);
}

// ── token (HMAC-signed cookie) ───────────────────────────────────
function getSecret() {
  const c = loadConfig();
  if (c.tokenSecret) return c.tokenSecret;
  const secret = randomBytes(32).toString('hex');
  updateConfig({ tokenSecret: secret });
  return secret;
}
function signPayload(payload) {
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', getSecret()).update(p).digest('base64url');
  return `${p}.${sig}`;
}
export function verifyTokenPayload(token, { allowExpired = false } = {}) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || token.indexOf('.', dot + 1) !== -1) return null;
  const p = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!p || !sig) return null;
  const expected = createHmac('sha256', getSecret()).update(p).digest('base64url');
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (!allowExpired && payload.exp && payload.exp <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}
export function issueToken(days = 30) {
  return signPayload({ exp: Date.now() + days * 24 * 3600 * 1000 });
}

// ── r335: 动态托管隧道纯内存状态、短期会话表与内存审计环 ──────────────
export const MAX_TUNNEL_SESSIONS = 64;
export const MAX_TUNNEL_COOKIE_SEC = 24 * 3600; // 24h 硬上限（无限时长亦绝不延长）
export const TUNNEL_AUDIT_LIMIT = 200;

let activeManagedTunnel = null; // { hostname, mode, accessProfile, startedAt, expiresAt, durationMinutes, epoch }
const tunnelSessions = new Map(); // sid -> { sid, scope, epoch, maskedIp, uaSummary, issuedAt, lastSeenAt, expiresAt }
const sessionWsSet = new Set(); // { ws, sid, isTunnel, isManagedTunnel }

const auditEvents = [];
let auditSeq = 0;
let authSuccessCount = 0;
let authFailureCount = 0;
let blockedLocalOnlyCount = 0;

export function setActiveManagedTunnel(info) {
  if (!info || typeof info.hostname !== 'string' || !info.hostname) {
    activeManagedTunnel = null;
    return;
  }
  activeManagedTunnel = {
    hostname: info.hostname.toLowerCase(),
    mode: info.mode || 'quick',
    accessProfile: info.accessProfile || 'lan-parity',
    startedAt: info.startedAt || Date.now(),
    expiresAt: typeof info.expiresAt === 'number' ? info.expiresAt : null,
    durationMinutes: info.durationMinutes === null ? null : Number(info.durationMinutes || 240),
    epoch: info.epoch || randomBytes(12).toString('base64url'),
  };
}
export function clearActiveManagedTunnel() {
  activeManagedTunnel = null;
}
export function getActiveManagedTunnel() {
  return activeManagedTunnel ? { ...activeManagedTunnel } : null;
}
export function getManagedTunnelHostname() {
  return activeManagedTunnel ? activeManagedTunnel.hostname : '';
}

function purgeExpiredTunnelSessions(now = Date.now()) {
  for (const [sid, sess] of tunnelSessions) {
    if (sess.expiresAt <= now) {
      tunnelSessions.delete(sid);
      closeWsMatching((rec) => rec.sid === sid);
    }
  }
}

function closeWsMatching(predicate, code = 4001, reason = 'session_revoked') {
  let closed = 0;
  for (const rec of [...sessionWsSet]) {
    if (!predicate(rec)) continue;
    sessionWsSet.delete(rec);
    try {
      if (rec.ws && (rec.ws.readyState === 0 || rec.ws.readyState === 1)) {
        rec.ws.close(code, reason);
        closed += 1;
      }
    } catch {}
  }
  return closed;
}

export function registerSessionWs(ws, { sid = null, isTunnel = false, isManagedTunnel = false } = {}) {
  const rec = { ws, sid, isTunnel: Boolean(isTunnel), isManagedTunnel: Boolean(isManagedTunnel) };
  sessionWsSet.add(rec);
  return rec;
}
export function unregisterSessionWs(ws) {
  for (const rec of [...sessionWsSet]) {
    if (rec.ws === ws) sessionWsSet.delete(rec);
  }
}

function extractClientIpForAudit(req) {
  if (!req) return null;
  const socketIp = req.socket?.remoteAddress || req.ip || '';
  if (isAnyTunnelReq(req) && LOCAL_SOCKET_ADDRS.has(socketIp) && req.headers?.['cf-ray'] !== undefined) {
    const cfIp = req.headers?.['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  }
  return socketIp || null;
}

export function recordAuditEvent({
  event,
  source = 'system',
  req = null,
  maskedIp = undefined,
  uaSummary = undefined,
  detail = '',
} = {}) {
  if (!event) return null;
  const src = source === 'tunnel' || source === 'lan' || source === 'system' ? source : 'system';
  const resolvedMaskedIp = maskedIp !== undefined
    ? maskedIp
    : (req ? maskIp(extractClientIpForAudit(req)) : null);
  const resolvedUa = uaSummary !== undefined
    ? uaSummary
    : (req ? summarizeUa(req.headers?.['user-agent']) : null);
  auditSeq += 1;
  const entry = {
    id: `ev-${Date.now().toString(36)}-${auditSeq.toString(36)}`,
    ts: Date.now(),
    event: String(event),
    source: src,
    maskedIp: resolvedMaskedIp,
    uaSummary: resolvedUa,
    detail: String(detail || '').slice(0, 200),
  };
  auditEvents.unshift(entry);
  if (auditEvents.length > TUNNEL_AUDIT_LIMIT) {
    auditEvents.length = TUNNEL_AUDIT_LIMIT;
  }
  if (event === 'login_ok') authSuccessCount += 1;
  else if (event === 'login_fail' || event === 'login_rate_limited') authFailureCount += 1;
  else if (event === 'local_only_blocked' || event === 'scope_restricted') blockedLocalOnlyCount += 1;
  return entry;
}

export function getTunnelStats() {
  purgeExpiredTunnelSessions();
  return {
    activeSessions: tunnelSessions.size,
    authSuccessCount,
    authFailureCount,
    blockedLocalOnlyCount,
  };
}

export function getTunnelAuditSnapshot() {
  return {
    ok: true,
    limit: TUNNEL_AUDIT_LIMIT,
    stats: getTunnelStats(),
    events: auditEvents.map((e) => ({ ...e })),
  };
}

export function clearTunnelAudit() {
  auditEvents.length = 0;
  authSuccessCount = 0;
  authFailureCount = 0;
  blockedLocalOnlyCount = 0;
  return getTunnelStats();
}

export function listActiveTunnelSessions() {
  purgeExpiredTunnelSessions();
  const list = [];
  for (const s of tunnelSessions.values()) {
    list.push({
      sid: s.sid,
      scope: s.scope,
      maskedIp: s.maskedIp,
      uaSummary: s.uaSummary,
      issuedAt: s.issuedAt,
      lastSeenAt: s.lastSeenAt,
      expiresAt: s.expiresAt,
    });
  }
  list.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  return list;
}

export function issueManagedTunnelSession({ req, expiresAt = null, accessProfile = null } = {}) {
  const mt = activeManagedTunnel;
  if (!mt) throw new Error('activeManagedTunnel is not running');

  const now = Date.now();
  // 重复登录：若本次请求已携带有效旧托管隧道会话 Cookie，先撤销旧 sid 再签新 sid
  const oldTok = parseCookies(req).cgui_token;
  if (oldTok) {
    const oldPayload = verifyTokenPayload(oldTok, { allowExpired: true });
    if (oldPayload?.sid && tunnelSessions.has(oldPayload.sid)) {
      tunnelSessions.delete(oldPayload.sid);
      closeWsMatching((rec) => rec.sid === oldPayload.sid);
    }
  }

  purgeExpiredTunnelSessions(now);
  while (tunnelSessions.size >= MAX_TUNNEL_SESSIONS) {
    let oldestSid = null;
    let oldestAt = Infinity;
    for (const [sid, s] of tunnelSessions) {
      if (s.lastSeenAt < oldestAt) {
        oldestAt = s.lastSeenAt;
        oldestSid = sid;
      }
    }
    if (!oldestSid) break;
    tunnelSessions.delete(oldestSid);
    closeWsMatching((rec) => rec.sid === oldestSid);
  }

  const maxExp = now + MAX_TUNNEL_COOKIE_SEC * 1000;
  const tunnelExp = typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : mt.expiresAt;
  const sessionExpiresAt = typeof tunnelExp === 'number' && Number.isFinite(tunnelExp)
    ? Math.max(now + 1000, Math.min(tunnelExp, maxExp))
    : maxExp;
  const maxAgeSec = Math.max(1, Math.min(MAX_TUNNEL_COOKIE_SEC, Math.floor((sessionExpiresAt - now) / 1000)));

  const sid = randomBytes(16).toString('base64url');
  const scope = accessProfile || mt.accessProfile || 'lan-parity';
  const sess = {
    sid,
    scope,
    epoch: mt.epoch,
    maskedIp: maskIp(extractClientIpForAudit(req)),
    uaSummary: summarizeUa(req?.headers?.['user-agent']),
    issuedAt: now,
    lastSeenAt: now,
    expiresAt: sessionExpiresAt,
  };
  tunnelSessions.set(sid, sess);

  const token = signPayload({
    exp: sessionExpiresAt,
    sid,
    ep: mt.epoch,
    sc: 'managed-tunnel',
  });
  return { token, sid, maxAgeSec, expiresAt: sessionExpiresAt, scope };
}

export function verifyManagedTunnelToken(token, { touch = true } = {}) {
  const mt = activeManagedTunnel;
  if (!mt) return null;
  const payload = verifyTokenPayload(token);
  if (!payload || payload.sc !== 'managed-tunnel' || typeof payload.sid !== 'string' || payload.ep !== mt.epoch) {
    return null;
  }
  const sess = tunnelSessions.get(payload.sid);
  if (!sess || sess.epoch !== mt.epoch) return null;
  const now = Date.now();
  if (sess.expiresAt <= now) {
    tunnelSessions.delete(payload.sid);
    closeWsMatching((rec) => rec.sid === payload.sid);
    return null;
  }
  if (touch) sess.lastSeenAt = now;
  return sess;
}

export function revokeTunnelSession(sid, { recordAudit = true, detail = '单会话踢下线' } = {}) {
  if (typeof sid !== 'string' || !tunnelSessions.has(sid)) {
    return { found: false, disconnectedWs: 0 };
  }
  const sess = tunnelSessions.get(sid);
  tunnelSessions.delete(sid);
  const disconnectedWs = closeWsMatching((rec) => rec.sid === sid);
  if (recordAudit) {
    recordAuditEvent({
      event: 'session_revoked',
      source: 'tunnel',
      maskedIp: sess?.maskedIp ?? null,
      uaSummary: sess?.uaSummary ?? null,
      detail,
    });
  }
  return { found: true, disconnectedWs };
}

export function revokeAllTunnelSessions({ recordAudit = false, detail = '吊销全部隧道会话' } = {}) {
  purgeExpiredTunnelSessions();
  const revokedCount = tunnelSessions.size;
  tunnelSessions.clear();
  const disconnectedWs = closeWsMatching((rec) => rec.isManagedTunnel || rec.sid !== null);
  if (recordAudit && revokedCount > 0) {
    recordAuditEvent({
      event: 'session_revoked',
      source: 'system',
      maskedIp: null,
      uaSummary: null,
      detail: `${detail}（${revokedCount} 个会话）`,
    });
  }
  return { revokedCount, disconnectedWs };
}

export function revokeCurrentRequestSession(req) {
  const tok = parseCookies(req).cgui_token;
  if (!tok) return { revoked: false, disconnectedWs: 0 };
  const payload = verifyTokenPayload(tok, { allowExpired: true });
  if (payload?.sid && tunnelSessions.has(payload.sid)) {
    const sess = tunnelSessions.get(payload.sid);
    tunnelSessions.delete(payload.sid);
    const disconnectedWs = closeWsMatching((rec) => rec.sid === payload.sid);
    recordAuditEvent({
      event: 'logout',
      source: isAnyTunnelReq(req) ? 'tunnel' : 'lan',
      maskedIp: sess?.maskedIp ?? maskIp(extractClientIpForAudit(req)),
      uaSummary: sess?.uaSummary ?? summarizeUa(req?.headers?.['user-agent']),
      detail: '客户端主动退出登录',
    });
    return { revoked: true, disconnectedWs };
  }
  if (!isLocalReq(req)) {
    recordAuditEvent({
      event: 'logout',
      source: isAnyTunnelReq(req) ? 'tunnel' : 'lan',
      req,
      detail: '客户端幂等退出登录',
    });
  }
  return { revoked: false, disconnectedWs: 0 };
}

export function verifyToken(token) {
  const payload = verifyTokenPayload(token);
  if (!payload) return false;
  // 动态托管隧道签发的 token 绝不可降级绕过会话表校验
  if (payload.sc === 'managed-tunnel') {
    return Boolean(verifyManagedTunnelToken(token, { touch: true }));
  }
  return true;
}

// ── request helpers ──────────────────────────────────────────────
const HOST_HEADER_RE = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/;
const DEFAULT_PORTS = { 'http:': '80', 'https:': '443' };

/** 严格解析 IPv4 地址为 32-bit 无符号整数，非法返回 null。 */
export function parseIpv4ToInt(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(s)) return null;
  const parts = s.split('.');
  let out = 0;
  for (let i = 0; i < 4; i += 1) {
    const seg = parts[i];
    if (seg.length > 1 && seg.startsWith('0')) return null;
    const n = Number(seg);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

/** 严格解析 IPv6 地址（含压缩 ::、前导零与尾段 IPv4 映射）为 128-bit BigInt，非法返回 null。 */
export function parseIpv6ToBigInt(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zoneIdx = s.indexOf('%');
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  if (!s || !s.includes(':')) return null;

  // 若尾段含点分 IPv4（如 ::ffff:127.0.0.1），转换为两个 16-bit 十六进制组
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4ToInt(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = s.split('::');
  if (dblParts.length > 2) return null;
  const left = dblParts[0] ? dblParts[0].split(':') : [];
  const right = dblParts.length === 2 && dblParts[1] ? dblParts[1].split(':') : [];
  if (dblParts.length === 1 && left.length !== 8) return null;
  if (dblParts.length === 2 && left.length + right.length >= 8) return null;

  const missing = dblParts.length === 2 ? 8 - (left.length + right.length) : 0;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    value = (value << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return value;
}

/** 128-bit 归一化回环 IP 判定：覆盖全部 127.0.0.0/8、::1 及 ::ffff:127.0.0.0/104 任意压缩/展开变体。 */
export function isLoopbackIp(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const v4 = parseIpv4ToInt(s);
  if (v4 !== null) return (v4 >>> 24) === 127;
  const v6 = parseIpv6ToBigInt(s);
  if (v6 === null) return false;
  if (v6 === 1n) return true; // ::1
  // ::ffff:127.0.0.0/104 (0000:0000:0000:0000:0000:ffff:7fxx:xxxx)
  return (v6 >> 32n) === 0xffffn && ((v6 >> 24n) & 0xffn) === 127n;
}

/** 标准 URL 规范化主机名（剥方括号、小写、去单个尾点）；非法格式返空串。 */
export function normalizeHostname(rawHost) {
  if (typeof rawHost !== 'string') return '';
  const trimmed = rawHost.trim();
  if (!trimmed) return '';
  if (!HOST_HEADER_RE.test(trimmed)) return '';
  try {
    const u = new URL(`http://${trimmed}`);
    let h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h.endsWith('.') && h.length > 1) h = h.slice(0, -1);
    return h;
  } catch {
    return '';
  }
}

/** 标准回环主机判定：localhost、*.localhost 或 128-bit 归一化回环 IP。 */
export function isLoopbackHost(hostname) {
  if (typeof hostname !== 'string' || !hostname.trim()) return false;
  const raw = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!raw) return false;
  if (raw === 'localhost') return true;
  if (raw.endsWith('.localhost') && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.localhost$/.test(raw)) {
    return true;
  }
  return isLoopbackIp(raw);
}

/** Tauri 桌面协议精确三源白名单（绝不下发 ACAC）。 */
export const TAURI_DESKTOP_ORIGINS = Object.freeze(new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]));

export function isTauriDesktopOrigin(origin) {
  return typeof origin === 'string' && TAURI_DESKTOP_ORIGINS.has(origin);
}

export function requestHostname(req) {
  const host = req?.headers?.host || '';
  if (!host || typeof host !== 'string') return '';
  const norm = normalizeHostname(host);
  if (norm) return norm;
  try { return new URL('http://' + host).hostname.toLowerCase().replace(/^\[|\]$/g, ''); }
  catch { return ''; }
}

// 历史静态外置隧道域名(network.json.tunnelHostname)，每请求现读。
export function getTunnelHostname() {
  const v = loadConfig().tunnelHostname;
  if (typeof v !== 'string') return '';
  const h = v.toLowerCase();
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(h) ? h : '';
}

const LOCAL_SOCKET_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1']);
const CF_MARKER_HEADERS = ['cf-ray', 'cf-connecting-ip', 'cf-visitor', 'cf-ipcountry'];
const PROXY_FORWARD_HEADERS = [
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'x-forwarded-host',
  'x-forwarded-proto',
  'true-client-ip',
];

export function isLoopbackSocket(req) {
  const addr = req?.socket?.remoteAddress || '';
  return LOCAL_SOCKET_ADDRS.has(addr) || isLoopbackIp(addr);
}

export function hasCfMarkerHeaders(req) {
  const headers = req?.headers || {};
  for (const h of CF_MARKER_HEADERS) {
    if (headers[h] !== undefined) return true;
  }
  return false;
}

export function hasProxyForwardHeaders(req) {
  const headers = req?.headers || {};
  for (const h of PROXY_FORWARD_HEADERS) {
    if (headers[h] !== undefined) return true;
  }
  return false;
}

export function isLocalReq(req) {
  if (!isLoopbackSocket(req)) return false;
  if (hasCfMarkerHeaders(req)) return false;
  const rawHost = req?.headers?.host;
  if (rawHost !== undefined && rawHost !== '') {
    const host = normalizeHostname(rawHost);
    if (!host || !isLoopbackHost(host)) return false;
  }
  return true;
}

/** 严格本机直连判定：除满足 isLocalReq 外，亦拒绝任何反向代理转发头（存在即判非直连）。 */
export function isDirectLocalReq(req) {
  return isLocalReq(req) && !hasProxyForwardHeaders(req);
}

/** 统一前置 Host 白名单判定（HTTP 与非 Tauri WS 共用，彻底封堵 DNS Rebinding 与非本机 LAN 接口）。 */
export function isAllowedHostnameWithCtx(hostname, { lanMode = false, getLanIps = () => [] } = {}) {
  if (typeof hostname !== 'string' || !hostname) return false;
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return false;
  if (isLoopbackHost(h)) return true;
  if (lanMode) {
    const ips = typeof getLanIps === 'function' ? getLanIps() : [];
    if (Array.isArray(ips) && ips.some((ip) => String(ip || '').toLowerCase() === h)) return true;
  }
  const mt = getManagedTunnelHostname();
  if (mt && h === mt) return true;
  const t = getTunnelHostname();
  if (t && h === t) return true;
  return false;
}

export function isAllowedHostWithCtx(req, { lanMode = false, getLanIps = () => [] } = {}) {
  const rawHost = req?.headers?.host;
  if (rawHost === undefined || rawHost === '') {
    return isLoopbackSocket(req) && !hasCfMarkerHeaders(req);
  }
  const h = normalizeHostname(rawHost);
  if (!h) return false;
  // 回环源（非隧道）或非 LAN 监听下不允许非回环主机（活跃隧道域名除外）
  if (!lanMode) {
    if (isLoopbackHost(h)) return true;
    const mt = getManagedTunnelHostname();
    if (mt && h === mt) return true;
    const t = getTunnelHostname();
    if (t && h === t) return true;
    return false;
  }
  return isAllowedHostnameWithCtx(h, { lanMode, getLanIps });
}

/** 判定请求是否属回环或 HTTPS 源（四项任一命中即归此类，绝不降级至明文 LAN 宽松分支）。 */
export function isLoopbackOrHttpsOriginReq(req) {
  if (!req) return true;
  if (isLoopbackSocket(req)) return true;
  const h = normalizeHostname(req?.headers?.host || '');
  if (h && isLoopbackHost(h)) return true;
  if (req?.socket?.encrypted === true) return true;
  if (isAnyTunnelReq(req)) {
    const cfv = req?.headers?.['cf-visitor'];
    if (typeof cfv === 'string') {
      try {
        if (JSON.parse(cfv)?.scheme === 'https') return true;
      } catch {}
    }
    const xfp = req?.headers?.['x-forwarded-proto'];
    if (typeof xfp === 'string' && xfp.split(',')[0].trim().toLowerCase() === 'https') return true;
  }
  for (const hdr of [req?.headers?.origin, req?.headers?.referer]) {
    if (typeof hdr === 'string' && hdr.trim()) {
      try {
        if (new URL(hdr.trim()).protocol === 'https:') return true;
      } catch {}
    }
  }
  return false;
}

/**
 * 统一三域鉴权判定原语（供 /api/subsession-proposals 路由与单测共用）：
 * 1. 前置 Host 白名单；
 * 2. 公网受限只读域（已过 authMiddleware 与 local-only-gate）：仅允许 GET；
 * 3. Tauri 桌面壳域（isTauri === true）：须有效原生 X-CGUI-Grant-Token + 精确三源 Origin 或合法同源（免 Sec-Fetch-Site）；
 * 4. 本机/LAN 非受限浏览器域：回环/HTTPS 必带 Sec-Fetch-Site: same-origin + 令牌（写必带合法同源 Origin，读带则校）；
 *    非回环明文 HTTP LAN 若带 Sec-Fetch-Site 须为 same-origin，缺失时写必带同源 Origin（读带则校）+ 令牌。
 */
export function evaluateSubsessionProposalAccess(req, {
  isWrite = false,
  isTauri = false,
  isAllowedHost = () => true,
  checkOrigin = () => ({ ok: true }),
  isTunnelRestricted = () => false,
  grantTokenOk = () => false,
} = {}) {
  const denyOrigin = (reason) => ({
    ok: false,
    status: 403,
    code: 'PROPOSAL_ORIGIN_DENIED',
    error: '拒绝非受信任来源或凭证无效的请求',
    reason,
  });

  if (!isAllowedHost(req)) return denyOrigin('host-not-allowed');

  if (isTunnelRestricted(req)) {
    if (isWrite || String(req?.method || '').toUpperCase() !== 'GET') {
      return {
        ok: false,
        status: 403,
        code: 'LOCAL_ONLY',
        error: '该功能仅限电脑本机操作，公网受限访问已拦截',
        reason: 'tunnel-restricted-non-get',
      };
    }
    return { ok: true, domain: 'tunnel-restricted', restricted: true };
  }

  const origin = req?.headers?.origin;
  const hasOrigin = typeof origin === 'string' && origin.length > 0;
  const tokenHeader = req?.headers?.['x-cgui-grant-token'];
  const tokenValid = typeof tokenHeader === 'string' && tokenHeader.length > 0 && grantTokenOk(tokenHeader);
  const sfsTokens = secFetchSiteTokens(req);

  if (isTauri) {
    if (!tokenValid) return denyOrigin('tauri-missing-or-bad-token');
    if (hasOrigin) {
      if (isTauriDesktopOrigin(origin)) {
        return { ok: true, domain: 'tauri', restricted: false };
      }
      const ov = checkOrigin(origin, req);
      if (!ov?.ok) return denyOrigin(`tauri-bad-origin:${ov?.rule || 'denied'}`);
      return { ok: true, domain: 'tauri-same-origin', restricted: false };
    }
    return { ok: true, domain: 'tauri-no-origin', restricted: false };
  }

  // 非 Tauri 浏览器域：先拦截伪造桌面协议源或其他非同源
  if (hasOrigin) {
    if (isTauriDesktopOrigin(origin)) return denyOrigin('non-tauri-desktop-origin');
    const ov = checkOrigin(origin, req);
    if (!ov?.ok) return denyOrigin(`bad-origin:${ov?.rule || 'denied'}`);
  }

  const loopbackOrHttps = isLoopbackOrHttpsOriginReq(req);
  if (loopbackOrHttps) {
    const sfsSameOrigin = sfsTokens.length === 1 && sfsTokens[0] === 'same-origin';
    if (!sfsSameOrigin) return denyOrigin('loopback-https-missing-or-bad-sfs');
    if (isWrite && !hasOrigin) return denyOrigin('loopback-https-write-missing-origin');
    if (!tokenValid) return denyOrigin('missing-or-bad-grant-token');
    return { ok: true, domain: 'browser-loopback-https', restricted: false };
  }

  // 非回环明文 HTTP LAN
  if (sfsTokens.length > 0 && !(sfsTokens.length === 1 && sfsTokens[0] === 'same-origin')) {
    return denyOrigin('lan-bad-sfs');
  }
  if (isWrite && !hasOrigin) return denyOrigin('lan-write-missing-origin');
  if (!tokenValid) return denyOrigin('lan-missing-or-bad-grant-token');
  return { ok: true, domain: 'browser-lan-http', restricted: false };
}

// 共存优先序：托管隧道运行且 Host 命中活跃托管域名时，严格优先执行动态托管规则。
export function isManagedTunnelReq(req) {
  const mt = activeManagedTunnel;
  if (!mt) return false;
  const host = requestHostname(req);
  return Boolean(host && host.toLowerCase() === mt.hostname);
}

export function isStaticTunnelReq(req) {
  if (isManagedTunnelReq(req)) return false;
  const t = getTunnelHostname();
  if (!t) return false;
  const host = requestHostname(req);
  return Boolean(host && host.toLowerCase() === t);
}

export function isAnyTunnelReq(req) {
  return isManagedTunnelReq(req) || isStaticTunnelReq(req);
}

// ── 浏览器来源(Origin)校验(r155)─────────────────────────────────────────────

function parseOriginSite(origin) {
  if (typeof origin !== 'string') return null;
  let u;
  try { u = new URL(origin); } catch { return null; }
  if (!DEFAULT_PORTS[u.protocol]) return null;
  if (u.origin !== origin) return null;
  return {
    scheme: u.protocol,
    hostname: u.hostname.toLowerCase().replace(/^\[|\]$/g, ''),
    port: u.port || DEFAULT_PORTS[u.protocol],
  };
}

function parseHostSite(hostHeader, scheme) {
  if (typeof hostHeader !== 'string' || !HOST_HEADER_RE.test(hostHeader)) return null;
  let u;
  try { u = new URL(`${scheme}//${hostHeader}`); } catch { return null; }
  return {
    hostname: u.hostname.toLowerCase().replace(/^\[|\]$/g, ''),
    port: u.port || DEFAULT_PORTS[scheme],
  };
}

function secFetchSiteTokens(req) {
  const raw = req?.headers?.['sec-fetch-site'];
  if (raw === undefined || raw === null) return [];
  return [].concat(raw).join(',').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export function checkBrowserOrigin(origin, req, ctx) {
  const { isAllowedHostname, getLanHostnames } = ctx || {};
  if (typeof isAllowedHostname !== 'function' || typeof getLanHostnames !== 'function') {
    throw new TypeError('checkBrowserOrigin: ctx.isAllowedHostname and ctx.getLanHostnames must be functions');
  }
  if (origin === undefined || origin === '') return { ok: true, rule: 'no-origin' };
  const site = parseOriginSite(origin);
  if (!site) return { ok: false, rule: 'bad-origin' };
  const sfs = secFetchSiteTokens(req);
  if (sfs.includes('same-site') || sfs.includes('cross-site')) return { ok: false, rule: 'sfs-veto' };
  const hostSite = parseHostSite(req?.headers?.host, site.scheme);
  if (!hostSite) return { ok: false, rule: 'no-host' };
  if (hostSite.hostname === site.hostname && hostSite.port === site.port) {
    return isAllowedHostname(site.hostname)
      ? { ok: true, rule: 'same-site' }
      : { ok: false, rule: 'hostname-not-allowed' };
  }
  if (req?.headers?.['sec-fetch-site'] === 'same-origin' && isLocalReq(req)) {
    if (LOCAL_HOSTNAMES.has(site.hostname) || isLoopbackHost(site.hostname) || getLanHostnames().includes(site.hostname)) {
      return { ok: true, rule: 'proxied-same-origin' };
    }
  }
  return { ok: false, rule: 'site-mismatch' };
}

/** 动态托管隧道 WS 强源门禁：Origin 必须存在且精确等于 https://<activeHostname>（拒缺失与 http://）。 */
export function checkManagedTunnelWsOrigin(origin, req) {
  const mt = activeManagedTunnel;
  if (!mt) return { ok: false, rule: 'tunnel-not-active' };
  if (typeof origin !== 'string' || !origin) return { ok: false, rule: 'managed-ws-missing-origin' };
  const expected = `https://${mt.hostname}`;
  if (origin !== expected) return { ok: false, rule: 'managed-ws-origin-mismatch' };
  const sfs = secFetchSiteTokens(req);
  if (sfs.includes('same-site') || sfs.includes('cross-site')) return { ok: false, rule: 'sfs-veto' };
  return { ok: true, rule: 'managed-ws-same-origin' };
}

export function checkNoOriginFetchSite(req) {
  const origin = req?.headers?.origin;
  if (origin !== undefined && origin !== '') return { ok: true, rule: 'has-origin' };
  const sfs = secFetchSiteTokens(req);
  if (sfs.includes('same-site') || sfs.includes('cross-site')) return { ok: false, rule: 'no-origin-sfs-veto' };
  return { ok: true, rule: 'no-origin' };
}

export function parseCookies(req) {
  const raw = req?.headers?.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const value = part.slice(i + 1).trim();
    let decoded = value;
    try { decoded = decodeURIComponent(value); } catch { /* 保留原文 */ }
    out[part.slice(0, i).trim()] = decoded;
  }
  return out;
}

export function getRequestAuthDetails(req, { touch = true } = {}) {
  const local = isLocalReq(req);
  const managed = isManagedTunnelReq(req);
  const viaTunnel = managed || isStaticTunnelReq(req);
  if (local) {
    return {
      isLocal: true,
      viaTunnel: false,
      isManagedTunnel: false,
      required: false,
      authed: true,
      accessProfile: null,
      sessionExpiresAt: null,
      sid: null,
    };
  }
  const hasPwd = hasPassword();
  const tok = parseCookies(req).cgui_token;
  if (managed) {
    const sess = hasPwd ? verifyManagedTunnelToken(tok, { touch }) : null;
    return {
      isLocal: false,
      viaTunnel: true,
      isManagedTunnel: true,
      required: true,
      authed: Boolean(sess),
      accessProfile: sess ? (activeManagedTunnel?.accessProfile || sess.scope || 'lan-parity') : null,
      sessionExpiresAt: sess ? sess.expiresAt : null,
      sid: sess ? sess.sid : null,
    };
  }
  if (!hasPwd) {
    return {
      isLocal: false,
      viaTunnel,
      isManagedTunnel: false,
      required: false,
      authed: true,
      accessProfile: null,
      sessionExpiresAt: null,
      sid: null,
    };
  }
  const payload = verifyTokenPayload(tok);
  const valid = Boolean(payload && (payload.sc !== 'managed-tunnel' || verifyManagedTunnelToken(tok, { touch })));
  return {
    isLocal: false,
    viaTunnel,
    isManagedTunnel: false,
    required: true,
    authed: valid,
    accessProfile: null,
    sessionExpiresAt: valid && typeof payload?.exp === 'number' ? payload.exp : null,
    sid: valid && typeof payload?.sid === 'string' ? payload.sid : null,
  };
}

// True when this request is allowed through (local, no-password on LAN/static, or valid token).
export function isAuthorized(req) {
  return getRequestAuthDetails(req, { touch: true }).authed;
}

const AUTH_EXEMPT_SUBPATHS = new Set(['/login', '/auth-status', '/health', '/logout', '/bootstrap']);

function extractApiSubPath(p) {
  if (typeof p !== 'string' || !p) return null;
  const lower = p.toLowerCase();
  if (lower === '/api') return '/';
  if (lower.startsWith('/api/')) return lower.slice(4) || '/';
  return lower;
}

// Express middleware mounted at /api (or top-level normalized /api/*).
// 免登录豁免采用双轨 AND（normalizedPath 与 literalPath 同时命中且均不含 '..' 段），
// 彻底封堵 POST /api/mcp/%2e%2e/login 等折叠后撞上 /api/login 的匿名穿透。
export function authMiddleware(req, res, next) {
  let norm = typeof req.normalizedPath === 'string' && req.normalizedPath ? req.normalizedPath : null;
  let lit = typeof req.literalPath === 'string' && req.literalPath ? req.literalPath : null;
  if (!norm || !lit) {
    const raw = typeof req.originalUrl === 'string' && req.originalUrl ? req.originalUrl : (req.path || req.url || '');
    const parsed = normalizeRequestPath(raw);
    if (parsed.ok) {
      if (!norm) norm = parsed.normPath;
      if (!lit) lit = parsed.literalPath;
    }
  }
  const hasDotDot = req.hasDotDotSegment === true || pathHasDotDotSegment(norm) || pathHasDotDotSegment(lit);
  const normSub = extractApiSubPath(norm);
  const litSub = extractApiSubPath(lit);
  if (
    !hasDotDot
    && normSub && litSub
    && normSub === litSub
    && AUTH_EXEMPT_SUBPATHS.has(normSub)
    && AUTH_EXEMPT_SUBPATHS.has(litSub)
  ) {
    return next();
  }
  if (isAuthorized(req)) return next();
  res.setHeader?.('Cache-Control', 'no-store');
  return res.status(401).json({ error: 'unauthorized', authRequired: true });
}
