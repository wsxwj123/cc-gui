// r347: 已登记工作区内本地 .html/.htm 只读隔离静态预览服务（有界 4 会话 LRU 池）
// 职责：
//   1. 最高前置 realpath 拦截文件系统根、Windows 盘符根与用户主目录本身（不可被兜底覆盖）
//   2. 仅放行已登记工作区（checkRegisteredWorkspaceRoot）内 .html/.htm，静态只读根自动收窄至目标 HTML 所在目录
//   3. 每会话独立 127.0.0.1:0 临时回环静态服 + 一次性 64-hex 随机令牌（timingSafeEqual 等长常量时间比对）
//   4. 同文件多次打开获彼此独立 sessionId；4 会话 LRU 淘汰 + 30min 空闲 / 4h 绝对双闸 + closeAllConnections() 零阻塞释放
//   5. 先词法与 24 项前端静态扩展名白名单校验（消除存在性侧信道），后 realpath + isFile() 触盘核实
//   6. 全响应统一强制严格 CSP（含 form-action 'self'）与 X-DNS-Prefetch-Control: off，HTTP 层并发超 32 返 429 + Connection: close
import crypto from 'node:crypto';
import fs from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  checkRegisteredWorkspaceRoot,
  isPathInsideWith,
  stripWin32LongPrefix,
} from '../utils/safe-path.js';
import { resolveFilesReadWithWithin } from '../routes/files.js';

export const MAX_LOCAL_FILE_SESSIONS = 4;
export const LOCAL_FILE_IDLE_TTL_MS = 30 * 60 * 1000;        // 30 分钟空闲滑动超时
export const LOCAL_FILE_MAX_LIFETIME_MS = 4 * 60 * 60 * 1000; // 4 小时绝对寿命
export const LOCAL_FILE_MAX_BYTES = 16 * 1024 * 1024;         // 单文件 16 MiB 上限
export const LOCAL_FILE_MAX_CONCURRENT_REQUESTS = 32;         // HTTP 请求层并发上限
export const LOCAL_FILE_SERVER_MAX_CONNECTIONS = 128;         // 底层 TCP 连接上限（高于 32 确保返回 429 而非 RST）
export const LOCAL_FILE_HEADERS_TIMEOUT_MS = 10_000;

export const LOCAL_PREVIEW_PATH_PREFIX = '/_cgui_local/';
const TOKEN_HEX_64_RE = /^[0-9a-f]{64}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENCODED_FORBIDDEN_RE = /%(?:2e|2f|5c|00|3a)/i;
const INVALID_PERCENT_RE = /%(?![0-9a-fA-F]{2})/;
const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]*$/;
const WIN_RESERVED_BASE_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

export const LOCAL_PREVIEW_STRICT_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'self' 'unsafe-inline' data: blob:",
  "connect-src 'self' data: blob:",
  "frame-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

// 精确 24 项前端静态资源扩展名白名单（大小写无关，先于触盘拦截非白名单后缀以消除存在性侧信道）
export const STATIC_ALLOWED_EXT_MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.map': 'application/json; charset=utf-8',
});

const SENSITIVE_HIDDEN_DIRS = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.claude',
  '.claude-gui',
]);

const HIGH_RISK_CRED_FILE_RE = /(?:^\.env(?:\.|$)|\.(?:pem|key|p12|pfx|jks|kdbx|ppk|crt|cer|der)$|^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys|known_hosts|netrc|_netrc|\.netrc|npmrc|\.npmrc|\.pypirc)$)/i;
const HIGH_RISK_JSON_RE = /(?:^|[._-])(?:credentials?|secrets?|tokens?|auth|keystore|service[-_]?account|api[-_]?keys?)(?:[._-]|$)/i;

// 活跃本地静态预览会话池：sessionId -> SessionRecord
const sessions = new Map();
// 活跃 origin 索引：origin ("http://127.0.0.1:<port>") -> sessionId
const sessionsByOrigin = new Map();

function normalizeWinAndCase(p, platform = process.platform) {
  if (typeof p !== 'string' || !p) return '';
  const stripped = platform === 'win32' ? stripWin32LongPrefix(p) : p;
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pMod.resolve(stripped).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return platform === 'linux' ? resolved : resolved.toLowerCase();
}

function expandDarwinAliases(normPath, platform = process.platform) {
  if (!normPath) return [];
  const out = [normPath];
  if (platform !== 'darwin') return out;
  if (normPath === '/private/var' || normPath.startsWith('/private/var/')) {
    out.push(normPath.slice('/private'.length));
  } else if (normPath === '/var' || normPath.startsWith('/var/')) {
    out.push(`/private${normPath}`);
  } else if (normPath === '/private/tmp' || normPath.startsWith('/private/tmp/')) {
    out.push(normPath.slice('/private'.length));
  } else if (normPath === '/tmp' || normPath.startsWith('/tmp/')) {
    out.push(`/private${normPath}`);
  }
  return out;
}

function isExplicitUncOrDevicePath(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (/^\\\\\.\\/i.test(s) || /^\/\/\.\//i.test(s)) return true;
  if (/^\\\\\?\\UNC\\/i.test(s) || /^\/\/\?\/UNC\//i.test(s)) return true;
  if (/^\\\\\?\\(?![A-Za-z]:[\\/])/i.test(s) || /^\/\/\?\/(?![A-Za-z]:[\\/])/i.test(s)) return true;
  if (/^\\\\[^\\?]/.test(s) || /^\/\/[^/?]/.test(s)) return true;
  return false;
}

function isFsRootLiteral(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s) return false;
  if (/^[/\\]+$/.test(s)) return true;
  if (WIN_DRIVE_ROOT_RE.test(s)) return true;
  const stripped = stripWin32LongPrefix(s);
  if (/^[/\\]+$/.test(stripped) || WIN_DRIVE_ROOT_RE.test(stripped)) return true;
  return false;
}

function isSameOrAncestorOf(descendantNorm, candidateNorm, platform = process.platform) {
  const descs = expandDarwinAliases(descendantNorm, platform);
  const cands = expandDarwinAliases(candidateNorm, platform);
  for (const d of descs) {
    for (const c of cands) {
      if (d === c || c === '/' || d.startsWith(`${c}/`)) return true;
    }
  }
  return false;
}

function hasWindowsReservedSegment(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const stripped = stripWin32LongPrefix(rawPath);
  const segs = stripped.split(/[\\/]+/);
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!seg) continue;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    const cleaned = seg.replace(/[. ]+$/g, '');
    if (!cleaned) continue;
    const base = cleaned.split('.')[0].replace(/[. ]+$/g, '');
    if (WIN_RESERVED_BASE_RE.test(base)) return true;
  }
  return false;
}

function hasForbiddenColonAds(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const stripped = stripWin32LongPrefix(rawPath);
  const rest = /^[A-Za-z]:/.test(stripped) ? stripped.slice(2) : stripped;
  return rest.includes(':');
}

function isHighRiskCredentialFileName(fileName) {
  if (typeof fileName !== 'string' || !fileName) return true;
  if (HIGH_RISK_CRED_FILE_RE.test(fileName)) return true;
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.json') {
    const stem = fileName.slice(0, -ext.length);
    if (HIGH_RISK_JSON_RE.test(stem) || HIGH_RISK_JSON_RE.test(fileName)) {
      return true;
    }
  }
  return false;
}

/** 常量时间校验 64 位小写 hex 预览令牌（先格式校验防 timingSafeEqual RangeError）。 */
function timingSafeEqualToken(rawToken, tokenBuf) {
  if (typeof rawToken !== 'string' || !TOKEN_HEX_64_RE.test(rawToken) || !Buffer.isBuffer(tokenBuf)) {
    return false;
  }
  const givenBuf = Buffer.from(rawToken, 'ascii');
  if (givenBuf.length !== tokenBuf.length) return false;
  return crypto.timingSafeEqual(givenBuf, tokenBuf);
}

/**
 * 统一的相对路径段与最终文件安全校验（逻辑路径与软链解引用真实路径复用同一标准）：
 * - 全段校验非法字符、SENSITIVE_HIDDEN_DIRS 与 Windows 保留设备名；
 * - checkFinalFile=true 时额外校验最终文件名高危凭据黑名单与 24 项 STATIC_ALLOWED_EXT_MIME 白名单。
 */
function validateRelativePathSegments(segs, { checkFinalFile = false } = {}) {
  if (!Array.isArray(segs) || segs.length === 0) {
    return { ok: false, error: '请求路径为空' };
  }
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (
      typeof seg !== 'string'
      || !seg
      || seg === '.'
      || seg === '..'
      || seg.includes('/')
      || seg.includes('\\')
      || seg.includes('\0')
      || seg.includes(':')
      || CTRL_CHAR_RE.test(seg)
    ) {
      return { ok: false, error: '请求路径包含非法路径段' };
    }
    const lowerSeg = seg.toLowerCase();
    if (SENSITIVE_HIDDEN_DIRS.has(lowerSeg)) {
      return { ok: false, error: '禁止访问敏感隐藏目录' };
    }
    const winTrimmed = seg.replace(/[. ]+$/g, '');
    if (SENSITIVE_HIDDEN_DIRS.has(winTrimmed.toLowerCase())) {
      return { ok: false, error: '禁止访问敏感隐藏目录' };
    }
    const winBase = winTrimmed.split('.')[0].replace(/[. ]+$/g, '');
    if (!winTrimmed || WIN_RESERVED_BASE_RE.test(winBase)) {
      return { ok: false, error: '禁止访问保留设备名' };
    }
  }
  if (!checkFinalFile) {
    return { ok: true };
  }
  const fileName = segs[segs.length - 1];
  if (isHighRiskCredentialFileName(fileName)) {
    return { ok: false, error: '禁止访问高危凭据或配置文件' };
  }
  const ext = path.extname(fileName).toLowerCase();
  if (!ext || !Object.prototype.hasOwnProperty.call(STATIC_ALLOWED_EXT_MIME, ext)) {
    return { ok: false, error: '该文件扩展名不在允许的静态预览白名单内' };
  }
  return { ok: true, contentType: STATIC_ALLOWED_EXT_MIME[ext] };
}

function isLoopbackRemoteAddress(addr) {
  if (typeof addr !== 'string' || !addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function setSecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Content-Security-Policy', LOCAL_PREVIEW_STRICT_CSP);
}

function sendStaticError(res, status, code, error, { closeConnection = false } = {}) {
  if (res.headersSent || res.writableEnded) return;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (closeConnection || status === 413 || status === 429) {
    res.setHeader('Connection', 'close');
  }
  const body = JSON.stringify({ ok: false, code, error });
  res.writeHead(status, { 'Content-Length': Buffer.byteLength(body, 'utf8') });
  res.end(body);
}

function resetSessionIdleTimer(rec) {
  if (rec.idleTimer) {
    clearTimeout(rec.idleTimer);
    rec.idleTimer = null;
  }
  rec.idleTimer = setTimeout(() => {
    void teardownSessionRecord(rec);
  }, LOCAL_FILE_IDLE_TTL_MS);
  rec.idleTimer.unref?.();
}

async function teardownSessionRecord(rec) {
  if (!rec || rec.closed) return false;
  rec.closed = true;
  if (rec.idleTimer) {
    clearTimeout(rec.idleTimer);
    rec.idleTimer = null;
  }
  if (rec.maxLifeTimer) {
    clearTimeout(rec.maxLifeTimer);
    rec.maxLifeTimer = null;
  }
  sessions.delete(rec.sessionId);
  if (sessionsByOrigin.get(rec.origin) === rec.sessionId) {
    sessionsByOrigin.delete(rec.origin);
  }
  const srv = rec.server;
  rec.server = null;
  if (srv) {
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      try { srv.close(fin); } catch { fin(); }
      try { srv.closeAllConnections?.(); } catch { /* ignore */ }
      const t = setTimeout(fin, 500);
      t.unref?.();
    });
  }
  return true;
}

async function evictLruIfFull(skipSessionId = null) {
  const maxAllowed = skipSessionId ? MAX_LOCAL_FILE_SESSIONS : (MAX_LOCAL_FILE_SESSIONS - 1);
  while (sessions.size > maxAllowed) {
    let oldest = null;
    for (const rec of sessions.values()) {
      if (skipSessionId && rec.sessionId === skipSessionId) continue;
      if (!oldest || rec.lastAccessAt < oldest.lastAccessAt) {
        oldest = rec;
      }
    }
    if (!oldest) break;
    await teardownSessionRecord(oldest);
  }
}

let createSessionQueue = Promise.resolve();
let createQueueDepth = 0;
const MAX_CREATE_QUEUE_DEPTH = 32;

async function handleStaticRequest(rec, req, res) {
  setSecurityHeaders(res);

  if (rec.closed) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '预览会话已关闭', { closeConnection: true });
  }

  // HTTP 请求层并发上限（超过 32 返回 429 + Connection: close，避免底层直接 RST）
  if (rec.activeRequests >= LOCAL_FILE_MAX_CONCURRENT_REQUESTS) {
    return sendStaticError(res, 429, 'TOO_MANY_REQUESTS', '静态预览并发请求数超过上限', { closeConnection: true });
  }

  rec.activeRequests += 1;
  let released = false;
  const releaseSlot = () => {
    if (released) return;
    released = true;
    rec.activeRequests = Math.max(0, rec.activeRequests - 1);
  };
  res.once('finish', releaseSlot);
  res.once('close', releaseSlot);

  // 刷新 LRU 访问时间与空闲超时
  rec.lastAccessAt = Date.now();
  resetSessionIdleTimer(rec);

  // 1) 回环源地址与严格 Host === 127.0.0.1:<port> 核验（防 DNS Rebinding）
  if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '仅限本机回环访问');
  }
  const expectedHost = `127.0.0.1:${rec.port}`;
  if (req.headers?.host !== expectedHost) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '请求 Host 不合法');
  }

  // 2) 仅放行 GET / HEAD
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return sendStaticError(res, 405, 'METHOD_NOT_ALLOWED', '本地静态预览仅支持 GET 或 HEAD 请求');
  }

  // 3) 剥离 ?query 仅对 rawPathname 执行校验
  const rawUrl = typeof req.url === 'string' ? req.url : '';
  const qIdx = rawUrl.indexOf('?');
  const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  if (!rawPathname.startsWith(LOCAL_PREVIEW_PATH_PREFIX)) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '缺少有效的本地预览路径前缀');
  }

  const afterPrefix = rawPathname.slice(LOCAL_PREVIEW_PATH_PREFIX.length);
  const slashIdx = afterPrefix.indexOf('/');
  if (slashIdx <= 0) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '预览令牌格式无效');
  }
  const rawToken = afterPrefix.slice(0, slashIdx);
  const rawRelEncoded = afterPrefix.slice(slashIdx + 1);

  // 4) 先严格校验 64 位小写 hex 长度与字符集，再以 crypto.timingSafeEqual 常量时间比对（防 RangeError）
  if (!timingSafeEqualToken(rawToken, rec.tokenBuf)) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '预览令牌校验失败');
  }

  // 5) 解码前词法拦截：%2e/%2f/%5c/%00/%3a（大小写无关）、非法 %、\、NUL、:、控制字符
  if (
    !rawRelEncoded
    || rawRelEncoded.endsWith('/')
    || ENCODED_FORBIDDEN_RE.test(rawRelEncoded)
    || INVALID_PERCENT_RE.test(rawRelEncoded)
    || rawRelEncoded.includes('\\')
    || rawRelEncoded.includes('\0')
    || rawRelEncoded.includes(':')
    || CTRL_CHAR_RE.test(rawRelEncoded)
  ) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '请求路径包含非法编码或字符');
  }

  // 6-7) 逐段解码 + 敏感隐藏目录/高危凭据/保留名 + 24 项前端静态扩展名白名单校验（不触盘，消除存在性侧信道）
  const rawSegs = rawRelEncoded.split('/');
  const decodedSegs = [];
  for (let i = 0; i < rawSegs.length; i += 1) {
    const rawSeg = rawSegs[i];
    if (!rawSeg) {
      return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '请求路径包含空段');
    }
    let seg;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '请求路径编码无效');
    }
    decodedSegs.push(seg);
  }
  const logicalCheck = validateRelativePathSegments(decodedSegs, { checkFinalFile: true });
  if (!logicalCheck.ok) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', logicalCheck.error);
  }

  // 8) 先逐级 lstat 中间目录段（遇软链立即 realpath 判界并复检真实相对段敏感目录/保留名），再核实目标文件并复检真实路径全套白名单
  const pMod = process.platform === 'win32' ? path.win32 : path.posix;
  let walkDir = rec.rootDirReal;
  for (let i = 0; i < decodedSegs.length - 1; i += 1) {
    walkDir = path.join(walkDir, decodedSegs[i]);
    let segLst;
    try {
      segLst = await lstat(walkDir);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return sendStaticError(res, 404, 'FILE_NOT_FOUND', '请求的静态资源不存在');
      }
      return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '无法访问目标资源');
    }
    if (segLst.isSymbolicLink()) {
      let segReal;
      try {
        segReal = await realpath(walkDir);
      } catch {
        return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '禁止通过符号链接访问目录外资源');
      }
      const cleanSegReal = process.platform === 'win32' ? stripWin32LongPrefix(segReal) : segReal;
      if (!isPathInsideWith(pMod, cleanSegReal, rec.rootDirReal)) {
        return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '禁止通过符号链接访问目录外资源');
      }
      const relSegPath = pMod.relative(rec.rootDirReal, cleanSegReal);
      if (relSegPath) {
        const realDirSegs = relSegPath.split(pMod.sep).filter(Boolean);
        const segCheck = validateRelativePathSegments(realDirSegs, { checkFinalFile: false });
        if (!segCheck.ok) {
          return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', segCheck.error);
        }
      }
    } else if (!segLst.isDirectory()) {
      return sendStaticError(res, 404, 'FILE_NOT_FOUND', '请求的静态资源不存在');
    }
  }

  const candidate = path.join(rec.rootDirReal, ...decodedSegs);
  let lst;
  try {
    lst = await lstat(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return sendStaticError(res, 404, 'FILE_NOT_FOUND', '请求的静态资源不存在');
    }
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '无法访问目标资源');
  }

  if (lst.isDirectory()) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '不允许直接读取目录');
  }

  let realTarget;
  try {
    realTarget = await realpath(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT' && !lst.isSymbolicLink()) {
      return sendStaticError(res, 404, 'FILE_NOT_FOUND', '请求的静态资源不存在');
    }
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '符号链接或目标资源不可安全解析');
  }

  const cleanRealTarget = process.platform === 'win32' ? stripWin32LongPrefix(realTarget) : realTarget;
  if (!isPathInsideWith(pMod, cleanRealTarget, rec.rootDirReal)) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '禁止通过符号链接访问目录外资源');
  }

  // 解引用后二次复检：真实目录段敏感隐藏目录/保留名、真实文件名高危凭据与 24 项静态白名单，并以真实扩展名确定 MIME
  const relRealTarget = pMod.relative(rec.rootDirReal, cleanRealTarget);
  if (!relRealTarget || relRealTarget === '.' || relRealTarget === '..') {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '符号链接解析目标无效');
  }
  const realTargetSegs = relRealTarget.split(pMod.sep).filter(Boolean);
  const realCheck = validateRelativePathSegments(realTargetSegs, { checkFinalFile: true });
  if (!realCheck.ok) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', realCheck.error);
  }
  const contentType = realCheck.contentType;

  let st;
  try {
    st = await stat(cleanRealTarget);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return sendStaticError(res, 404, 'FILE_NOT_FOUND', '请求的静态资源不存在');
    }
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '无法读取目标资源状态');
  }

  if (!st.isFile()) {
    return sendStaticError(res, 403, 'FILE_READ_FORBIDDEN', '目标不是常规静态文件');
  }

  if (st.size > LOCAL_FILE_MAX_BYTES) {
    return sendStaticError(res, 413, 'PAYLOAD_TOO_LARGE', '静态资源体积超过 16 MiB 上限', { closeConnection: true });
  }

  if (res.headersSent || res.writableEnded) return;
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(st.size),
  });
  if (method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(cleanRealTarget);
  stream.on('error', () => {
    try { stream.destroy(); } catch { /* ignore */ }
    if (!res.headersSent) {
      sendStaticError(res, 500, 'FILE_READ_FORBIDDEN', '读取静态资源失败', { closeConnection: true });
    } else if (!res.writableEnded) {
      try { res.destroy(); } catch { /* ignore */ }
    }
  });
  res.once('close', () => {
    if (!stream.destroyed) {
      try { stream.destroy(); } catch { /* ignore */ }
    }
  });
  stream.pipe(res);
}

/**
 * 启动已登记工作区内本地 .html/.htm 的只读隔离预览静态服务会话（串行化建连队列，严守 4 会话池硬上限与最大 32 排队深度）。
 */
export function createLocalFilePreviewSession(opts = {}) {
  if (createQueueDepth >= MAX_CREATE_QUEUE_DEPTH) {
    return Promise.resolve({
      ok: false,
      status: 429,
      code: 'TOO_MANY_REQUESTS',
      error: '本地预览建连排队请求过多，请稍后重试',
    });
  }
  createQueueDepth += 1;
  const task = createSessionQueue.then(
    () => createLocalFilePreviewSessionImpl(opts),
    () => createLocalFilePreviewSessionImpl(opts),
  ).finally(() => {
    createQueueDepth = Math.max(0, createQueueDepth - 1);
  });
  createSessionQueue = task.then(() => {}, () => {});
  return task;
}

async function createLocalFilePreviewSessionImpl({ filePath, workspaceRoot } = {}) {
  const plat = process.platform;
  const pMod = plat === 'win32' ? path.win32 : path.posix;

  if (
    typeof filePath !== 'string' || !filePath.trim() || CTRL_CHAR_RE.test(filePath)
    || typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || CTRL_CHAR_RE.test(workspaceRoot)
  ) {
    return { ok: false, status: 400, code: 'PREVIEW_INVALID_INPUT', error: 'filePath 与 workspaceRoot 必须为有效非空路径字符串' };
  }

  const rawFile = filePath.trim();
  const rawWs = workspaceRoot.trim();

  // ── 最高前置安全不变式（绝不可被后续逻辑或活跃状态覆盖）──
  // 1) 拦截 UNC / 设备路径、文件系统根、Windows 盘符根（跨平台统一拦截）、保留设备名与 ADS
  if (isExplicitUncOrDevicePath(rawWs) || isExplicitUncOrDevicePath(rawFile)) {
    return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '禁止预览网络共享或设备路径' };
  }
  if (isFsRootLiteral(rawWs) || isFsRootLiteral(rawFile)) {
    return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '禁止以文件系统根目录或盘符根作为工作区' };
  }
  if (hasWindowsReservedSegment(rawFile) || hasWindowsReservedSegment(rawWs) || hasForbiddenColonAds(rawFile) || hasForbiddenColonAds(rawWs)) {
    return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '路径包含禁止的设备保留名或数据流' };
  }

  // 2) 对 workspaceRoot 先 realpath 核实是否为文件系统根或用户主目录本身（含软链指向主目录）
  const home = os.homedir();
  const homeLexNorm = normalizeWinAndCase(home, plat);
  let homeReal = null;
  try { homeReal = await realpath(home); } catch { homeReal = null; }
  const homeRealNorm = homeReal ? normalizeWinAndCase(homeReal, plat) : null;

  if (pMod.isAbsolute(rawWs)) {
    const wsLexNorm = normalizeWinAndCase(rawWs, plat);
    if (isSameOrAncestorOf(homeLexNorm, wsLexNorm, plat) || (homeRealNorm && isSameOrAncestorOf(homeRealNorm, wsLexNorm, plat))) {
      return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '禁止将用户主目录或其上层目录作为本地预览工作区' };
    }
    try {
      const wsRealProbe = await realpath(rawWs);
      const wsRealClean = plat === 'win32' ? stripWin32LongPrefix(wsRealProbe) : wsRealProbe;
      if (isFsRootLiteral(wsRealClean)) {
        return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '工作区真实路径指向文件系统根目录，已拒绝' };
      }
      const wsRealNorm = normalizeWinAndCase(wsRealClean, plat);
      if (isSameOrAncestorOf(homeLexNorm, wsRealNorm, plat) || (homeRealNorm && isSameOrAncestorOf(homeRealNorm, wsRealNorm, plat))) {
        return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '工作区真实路径指向用户主目录或其上层目录，已拒绝' };
      }
    } catch { /* 若不存在交由 checkRegisteredWorkspaceRoot 统一判定未登记 → 403 */ }
  }

  if (!pMod.isAbsolute(rawWs) || !pMod.isAbsolute(rawFile)) {
    return { ok: false, status: 400, code: 'PREVIEW_INVALID_INPUT', error: 'filePath 与 workspaceRoot 必须为绝对路径' };
  }

  // 3) 仅放行已登记工作区（严禁走 $HOME 宽放行）
  const regGate = await checkRegisteredWorkspaceRoot(rawWs, { activeWorkspaces: [] });
  if (!regGate.ok) {
    if (regGate.status === 403) {
      return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: regGate.message || '工作区未登记或受安全策略限制' };
    }
    if (regGate.status === 504) {
      return { ok: false, status: 503, code: 'PREVIEW_ISOLATION_UNAVAILABLE', error: '解析工作区超时，请稍后重试' };
    }
    return { ok: false, status: 400, code: 'PREVIEW_INVALID_INPUT', error: regGate.message || '工作区目录无效' };
  }

  const wsReal = plat === 'win32' ? stripWin32LongPrefix(regGate.real) : regGate.real;

  // 3.5) 逻辑路径前置校验：拦截直接传入工作区内敏感隐藏目录（如 <ws>/.claude/preview.html、<ws>/.git/a.html）
  const rawWsResolved = pMod.resolve(rawWs);
  const rawFileResolved = pMod.resolve(rawFile);
  if (isPathInsideWith(pMod, rawFileResolved, rawWsResolved)) {
    const rawRel = pMod.relative(rawWsResolved, rawFileResolved);
    const rawRelSegs = String(rawRel || '').split(/[/\\]+/).filter(Boolean);
    if (rawRelSegs.length > 0) {
      const rawSegCheck = validateRelativePathSegments(rawRelSegs, { checkFinalFile: false });
      if (!rawSegCheck.ok) {
        return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: rawSegCheck.error };
      }
    }
  }

  // 4) 目标文件落界、软链防逃逸与敏感目录全量校验
  const fileGate = await resolveFilesReadWithWithin(rawFile, wsReal, {
    isLocal: true,
    checkWithinDirFn: async () => ({ ok: true, real: wsReal }),
  });

  if (!fileGate.ok) {
    if (fileGate.status === 403) {
      return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: fileGate.error || '目标文件越界或受安全策略保护' };
    }
    if (fileGate.status === 404) {
      const extHint = path.extname(rawFile).toLowerCase();
      if (extHint !== '.html' && extHint !== '.htm') {
        return { ok: false, status: 400, code: 'PREVIEW_INVALID_INPUT', error: '本地网页预览仅支持 .html 或 .htm 文件' };
      }
      return { ok: false, status: 404, code: 'FILE_NOT_FOUND', error: '目标 HTML 文件不存在' };
    }
    if (fileGate.status === 504) {
      return { ok: false, status: 503, code: 'PREVIEW_ISOLATION_UNAVAILABLE', error: '解析目标文件超时，请稍后重试' };
    }
    return { ok: false, status: 400, code: 'PREVIEW_INVALID_INPUT', error: fileGate.error || '目标文件路径无效' };
  }

  const fileReal = plat === 'win32' ? stripWin32LongPrefix(fileGate.real) : fileGate.real;
  const ext = path.extname(fileReal).toLowerCase();
  if (ext !== '.html' && ext !== '.htm') {
    return { ok: false, status: 400, code: 'PREVIEW_INVALID_INPUT', error: '本地网页预览仅支持 .html 或 .htm 文件' };
  }

  const rootDirReal = pMod.dirname(fileReal);
  if (!isPathInsideWith(pMod, rootDirReal, wsReal)) {
    return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: '目标文件目录超出已登记工作区边界' };
  }

  // 解引用后二次复检：禁止将静态预览根目录钉在工作区内的敏感隐藏目录（如 .claude / .git / .ssh 等）或保留名路径下
  const realRelFromWs = pMod.relative(wsReal, fileReal);
  const realRelSegs = String(realRelFromWs || '').split(/[/\\]+/).filter(Boolean);
  const realWsSegCheck = validateRelativePathSegments(realRelSegs, { checkFinalFile: false });
  if (!realWsSegCheck.ok) {
    return { ok: false, status: 403, code: 'FILE_READ_FORBIDDEN', error: realWsSegCheck.error };
  }

  // 5) 淘汰最久未用会话以维持 4 会话有界池
  await evictLruIfFull();

  const sessionId = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('hex');
  const tokenBuf = Buffer.from(token, 'ascii');
  const displayName = pMod.basename(fileReal);

  const rec = {
    sessionId,
    token,
    tokenBuf,
    fileReal,
    rootDirReal,
    workspaceReal: wsReal,
    displayName,
    port: 0,
    origin: '',
    previewUrl: '',
    server: null,
    activeRequests: 0,
    createdAt: Date.now(),
    lastAccessAt: Date.now(),
    idleTimer: null,
    maxLifeTimer: null,
    closed: false,
  };

  const srv = http.createServer((req, res) => {
    void handleStaticRequest(rec, req, res).catch(() => {
      try { sendStaticError(res, 500, 'FILE_READ_FORBIDDEN', '处理静态预览请求失败', { closeConnection: true }); } catch { /* ignore */ }
    });
  });
  srv.maxConnections = LOCAL_FILE_SERVER_MAX_CONNECTIONS;
  srv.headersTimeout = LOCAL_FILE_HEADERS_TIMEOUT_MS;
  srv.keepAliveTimeout = 15_000;

  try {
    await new Promise((resolve, reject) => {
      const onErr = (err) => {
        srv.removeListener('error', onErr);
        reject(err);
      };
      srv.once('error', onErr);
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', onErr);
        resolve();
      });
    });
  } catch {
    try { srv.close(); } catch { /* ignore */ }
    return { ok: false, status: 503, code: 'PREVIEW_ISOLATION_UNAVAILABLE', error: '无法绑定本地隔离预览回环端口' };
  }

  const addr = srv.address();
  if (!addr || typeof addr !== 'object' || !Number.isInteger(addr.port) || addr.port <= 0) {
    try { srv.close(); } catch { /* ignore */ }
    return { ok: false, status: 503, code: 'PREVIEW_ISOLATION_UNAVAILABLE', error: '无法获取本地隔离预览端口' };
  }

  rec.server = srv;
  rec.port = addr.port;
  rec.origin = `http://127.0.0.1:${addr.port}`;
  rec.previewUrl = `${rec.origin}${LOCAL_PREVIEW_PATH_PREFIX}${token}/${encodeURIComponent(displayName)}`;

  resetSessionIdleTimer(rec);
  rec.maxLifeTimer = setTimeout(() => {
    void teardownSessionRecord(rec);
  }, LOCAL_FILE_MAX_LIFETIME_MS);
  rec.maxLifeTimer.unref?.();

  sessions.set(sessionId, rec);
  sessionsByOrigin.set(rec.origin, sessionId);
  await evictLruIfFull(sessionId);

  return {
    ok: true,
    sessionId,
    previewUrl: rec.previewUrl,
    filePath: fileReal,
    displayName,
  };
}

/** 按 sessionId 精准关闭本地 HTML 预览会话并强制断开所有活跃连接。 */
export async function destroyLocalFilePreviewSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    return { ok: true, closed: false };
  }
  const rec = sessions.get(sessionId.trim());
  if (!rec) return { ok: true, closed: false };
  const closed = await teardownSessionRecord(rec);
  return { ok: true, closed };
}

/** 检查给定 Origin 是否为活跃本地 HTML 静态预览源（用于阻断嵌套访问主后端/代理/WS API）。 */
export function isActiveLocalFilePreviewOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) return false;
  try {
    const u = new URL(rawOrigin.trim());
    return sessionsByOrigin.has(u.origin);
  } catch {
    return false;
  }
}

/** 按目标 URL 匹配活跃本地 HTML 静态预览会话（供受控 Chrome 强制启用独立 BrowserContext 零外连牢笼）。 */
export function findLocalFilePreviewSessionByUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') return null;
  const sid = sessionsByOrigin.get(parsed.origin);
  if (!sid) return null;
  const rec = sessions.get(sid);
  if (!rec || rec.closed) return null;
  if (!parsed.pathname.startsWith(LOCAL_PREVIEW_PATH_PREFIX)) return null;
  const afterPrefix = parsed.pathname.slice(LOCAL_PREVIEW_PATH_PREFIX.length);
  const slashIdx = afterPrefix.indexOf('/');
  if (slashIdx <= 0) return null;
  const rawToken = afterPrefix.slice(0, slashIdx);
  if (!timingSafeEqualToken(rawToken, rec.tokenBuf)) return null;
  return {
    sessionId: rec.sessionId,
    origin: rec.origin,
    port: rec.port,
    previewUrl: rec.previewUrl,
    filePath: rec.fileReal,
    displayName: rec.displayName,
  };
}

/** 列出当前所有活跃本地静态预览端口（供 localhost 代理防套娃）。 */
export function getActiveLocalFilePreviewPorts() {
  const ports = [];
  for (const rec of sessions.values()) {
    if (!rec.closed && Number.isInteger(rec.port) && rec.port > 0) {
      ports.push(rec.port);
    }
  }
  return ports;
}

/** 应用停服时统一关闭全部本地静态预览服务。 */
export async function shutdownLocalFilePreviews() {
  const list = [...sessions.values()];
  await Promise.allSettled(list.map((rec) => teardownSessionRecord(rec)));
}
