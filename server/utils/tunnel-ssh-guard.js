// r335: 公网加密隧道与远程 SSH 主机管理的纯校验、路径规范化与安全参数构造底座（零外部依赖）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  resolveBundledRuntimeInfo,
  resolveSystemToolFromPath,
  verifyPathChainFromAnchor,
} from './bundled-tools.js';
import { isWindowsNetworkPath, stripWin32LongPrefix } from './safe-path.js';
import { winSystemRoot } from './win-cmd.js';

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DEVICE_NS_RE = /^[\\/]{2}[.?][\\/]/;
const WIN_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export const MAX_IDENTITY_FILE_BYTES = 64 * 1024; // 64 KiB
export const MAX_SSH_KEYS_LIST = 64;
export const MAX_REMOTE_HOSTS = 32;

// ── 1. 统一请求路径规范化 ────────────────────────────────────────────────────

/** 判定给定路径（已解码或原始）是否包含字面 '..' 路径段。 */
export function pathHasDotDotSegment(p) {
  if (typeof p !== 'string' || !p) return false;
  const qIdx = p.indexOf('?');
  const pathOnly = qIdx >= 0 ? p.slice(0, qIdx) : p;
  for (const seg of pathOnly.split('/')) {
    if (seg === '..') return true;
  }
  return false;
}

/**
 * 在执行 LOCAL_ONLY 与公网分级策略匹配前对原始 request-target 执行单次逐段解码并同步生成双轨路径：
 * 1. 必须以 `/` 开头且不含 `#`（拒 HTTP/1.1 absolute-form、`*` 与 `#` 截断绕过）；
 * 2. 剥离 `?` 查询串后按字面 `/` 逐段切分并折叠空段，对每段执行一次 `decodeURIComponent`（失败/含控制符/含 `\` 一律 400 INVALID_REQUEST_PATH）；
 * 3. `normPath`（折叠轨）：整段解码后为 `.` / `..` 时执行相对段折叠，单段内编码出的 `/` 重编码为 `%2f` 保留段边界；
 * 4. `literalPath`（字面轨）：保留逐段解码后的 `.` / `..` 原始段位不折叠，供黑名单双轨 OR 拦截与白名单/免登录双轨 AND 放行彻底封堵 `%2e%2e` 折叠绕过；
 * 5. 统一小写、非根去尾斜杠。
 */
export function normalizeRequestPath(rawTarget) {
  if (typeof rawTarget !== 'string' || !rawTarget.startsWith('/') || rawTarget.includes('#')) {
    return { ok: false, status: 400, code: 'INVALID_REQUEST_PATH', error: '请求路径格式非法' };
  }
  const qIdx = rawTarget.indexOf('?');
  const rawPath = qIdx >= 0 ? rawTarget.slice(0, qIdx) : rawTarget;
  const rawSegs = rawPath.split('/');
  const stack = [];
  const literalSegs = [];
  let hasDotDotSegment = false;
  for (const seg of rawSegs) {
    if (!seg) continue; // 折叠连续多斜杠与首尾空段
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return { ok: false, status: 400, code: 'INVALID_REQUEST_PATH', error: '请求路径编码非法' };
    }
    if (CTRL_CHAR_RE.test(decoded) || decoded.includes('\\')) {
      return { ok: false, status: 400, code: 'INVALID_REQUEST_PATH', error: '请求路径包含非法字符' };
    }
    // 单段内解码出的 '/' / '?' / '#' 在 Express 中不构成跨段分隔符或查询/片段截断，统一重编码保留在段内
    const safeSeg = decoded
      .replace(/\//g, '%2f')
      .replace(/\?/g, '%3f')
      .replace(/#/g, '%23')
      .toLowerCase();
    literalSegs.push(safeSeg);
    if (decoded === '.') continue;
    if (decoded === '..') {
      hasDotDotSegment = true;
      stack.pop();
      continue;
    }
    stack.push(safeSeg);
  }
  const norm = stack.length ? `/${stack.join('/')}` : '/';
  const literalPath = literalSegs.length ? `/${literalSegs.join('/')}` : '/';
  return { ok: true, normPath: norm, literalPath, hasDotDotSegment, rawPath };
}

// ── 2. 公网隧道强口令确定性校验与随机生成 ─────────────────────────────────────

const WEAK_PASSWORD_BLACKLIST = new Set([
  '0000000000', '1111111111', '6666666666', '8888888888', '9999999999',
  '0123456789', '1234567890', '12345678901', '123456789012', '9876543210',
  'password12', 'password123', 'password1234', 'password12345', 'password123456',
  'passw0rd12', 'passw0rd123', 'p@ssw0rd12', 'p@ssw0rd123', 'p@ssword12', 'p@ssword123',
  'qwerty1234', 'qwerty12345', 'qwertyuiop', 'qwertyuiop1', 'qwertyuiop12', 'qwertyuiop123',
  'admin12345', 'admin123456', 'administrator', 'welcome123', 'welcome1234',
  'letmein123', 'letmein1234', 'changeme12', 'changeme123', 'iloveyou12', 'iloveyou123',
  'abc1234567', 'abcd123456', 'abcdef1234', 'abcdefg123', '123456abcd', '12345678ab',
  '123456789a', 'aa12345678', 'a1b2c3d4e5', '1q2w3e4r5t', '1qaz2wsx3edc', 'zaq12wsx3edc',
  'claude1234', 'claudegui1', 'claudecode', 'test123456', 'guest12345',
]);

function isSmallCycleRepeat(chars) {
  for (const period of [1, 2]) {
    let match = true;
    for (let i = period; i < chars.length; i += 1) {
      if (chars[i] !== chars[i % period]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

function isMonotonicAsciiStep1(str) {
  if (str.length < 2) return false;
  const lower = str.toLowerCase();
  const c0 = lower.charCodeAt(0);
  const c1 = lower.charCodeAt(1);
  if (c0 > 0x7f || c1 > 0x7f) return false;
  const diff = c1 - c0;
  if (diff !== 1 && diff !== -1) return false;
  for (let i = 2; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i);
    if (code > 0x7f) return false;
    if (code - lower.charCodeAt(i - 1) !== diff) return false;
  }
  return true;
}

/**
 * 强口令确定性规则（契约 §2.2）：
 * - 长度 10..128 字符，无 ASCII 控制字符；
 * - 4 类字符（小写/大写/数字/标点空格或任意非 ASCII 可打印字符）至少命中 2 类；
 * - 拒绝全相同、≤2 字符循环重复、整串 ASCII 单调 ±1（忽略大小写）与常见弱口令黑名单。
 */
export function validateStrongPassword(pwd) {
  if (typeof pwd !== 'string') {
    return { ok: false, code: 'TUNNEL_WEAK_PASSWORD', error: '口令必须是字符串' };
  }
  if (pwd.length < 10 || pwd.length > 128) {
    return { ok: false, code: 'TUNNEL_WEAK_PASSWORD', error: '公网强口令长度需在 10 至 128 位之间' };
  }
  if (CTRL_CHAR_RE.test(pwd)) {
    return { ok: false, code: 'TUNNEL_WEAK_PASSWORD', error: '口令不得包含控制字符' };
  }
  let hasLower = false;
  let hasUpper = false;
  let hasDigit = false;
  let hasSymbolOrNonAscii = false;
  const chars = [...pwd];
  for (const ch of chars) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x61 && cp <= 0x7a) hasLower = true;
    else if (cp >= 0x41 && cp <= 0x5a) hasUpper = true;
    else if (cp >= 0x30 && cp <= 0x39) hasDigit = true;
    else if (cp >= 0x20) hasSymbolOrNonAscii = true;
  }
  const classes = Number(hasLower) + Number(hasUpper) + Number(hasDigit) + Number(hasSymbolOrNonAscii);
  if (classes < 2) {
    return {
      ok: false,
      code: 'TUNNEL_WEAK_PASSWORD',
      error: '公网强口令需至少包含大写字母、小写字母、数字或符号中的 2 类字符',
    };
  }
  if (isSmallCycleRepeat(chars)) {
    return { ok: false, code: 'TUNNEL_WEAK_PASSWORD', error: '口令过于简单（不得为单一或双字符循环重复）' };
  }
  if (isMonotonicAsciiStep1(pwd)) {
    return { ok: false, code: 'TUNNEL_WEAK_PASSWORD', error: '口令过于简单（不得为连续递增或递减字符序列）' };
  }
  if (WEAK_PASSWORD_BLACKLIST.has(pwd.toLowerCase())) {
    return { ok: false, code: 'TUNNEL_WEAK_PASSWORD', error: '该口令在常见弱口令黑名单中，请更换更复杂的口令' };
  }
  return { ok: true };
}

const RAND_LOWER = 'abcdefghjkmnpqrstuvwxyz';
const RAND_UPPER = 'ABCDEFGHJKMNPQRSTUVWXYZ';
const RAND_DIGIT = '23456789';
const RAND_ALL = RAND_LOWER + RAND_UPPER + RAND_DIGIT;

/** 生成 12 位去歧义高熵随机强口令（固定同时覆盖大小写与数字 3 类字符）。 */
export function generateStrongPassword(length = 12) {
  const len = Math.max(12, Math.min(32, Math.trunc(length)));
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const out = [
      RAND_LOWER[crypto.randomInt(RAND_LOWER.length)],
      RAND_UPPER[crypto.randomInt(RAND_UPPER.length)],
      RAND_DIGIT[crypto.randomInt(RAND_DIGIT.length)],
    ];
    while (out.length < len) {
      out.push(RAND_ALL[crypto.randomInt(RAND_ALL.length)]);
    }
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = crypto.randomInt(i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    const candidate = out.join('');
    if (validateStrongPassword(candidate).ok) return candidate;
  }
  throw new Error('生成随机强口令失败');
}

// ── 3. Quick / Named 隧道域名、令牌与脱敏 ────────────────────────────────────

export const QUICK_TUNNEL_URL_RE = /https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)(?=$|[\s|/"'])/;
export const NAMED_TUNNEL_TOKEN_RE = /^[A-Za-z0-9+/=_-]{20,2048}$/;

export function extractQuickTunnelHostname(text) {
  if (typeof text !== 'string' || !text) return null;
  const m = QUICK_TUNNEL_URL_RE.exec(text);
  return m ? m[1].toLowerCase() : null;
}

/** 校验 Named Tunnel 自定义域名（多段小写 RFC 1123 公网 FQDN）。 */
export function validateNamedTunnelHostname(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '域名必须是字符串' };
  }
  if (!raw || raw.length > 253) {
    return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '域名长度无效' };
  }
  if (CTRL_CHAR_RE.test(raw) || /\s/.test(raw)) {
    return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '域名不得包含空白或控制字符' };
  }
  if (/[/:?*@#\\[\]]/.test(raw)) {
    return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '请填写纯域名，不得包含协议、端口、路径或通配符' };
  }
  if (raw.startsWith('.') || raw.endsWith('.') || raw.includes('..')) {
    return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '域名格式非法' };
  }
  const host = raw.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1') {
    return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '域名不得为本机回环地址' };
  }
  if (net.isIP(host) !== 0 || /^\d+(?:\.\d+)*$/.test(host)) {
    return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '命名隧道需填写合法公网域名，不得为纯 IP 地址' };
  }
  const labels = host.split('.');
  if (labels.length < 2) {
    return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '域名需为包含顶级域的多段完整域名' };
  }
  for (const label of labels) {
    if (label.length < 1 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '域名标签格式非法' };
    }
  }
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) {
    return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '域名顶级域格式非法' };
  }
  return { ok: true, hostname: host };
}

export function validateNamedTunnelToken(token) {
  if (typeof token !== 'string' || !NAMED_TUNNEL_TOKEN_RE.test(token)) {
    return { ok: false, code: 'TUNNEL_INVALID_INPUT', error: '隧道令牌格式非法（需为 20–2048 位安全字符）' };
  }
  return { ok: true, token };
}

export function redactTunnelSecrets(text, extraSecrets = []) {
  let out = String(text ?? '');
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/(--token(?:=|\s+))[^\s'"]+/gi, '$1[REDACTED]');
  out = out.replace(/(TUNNEL_TOKEN=)[^\s'"]+/gi, '$1[REDACTED]');
  out = out.replace(/\beyJ[A-Za-z0-9+/=_-]{16,}\b/g, '[REDACTED_TOKEN]');
  return out;
}

export function maskIp(rawIp) {
  if (typeof rawIp !== 'string' || !rawIp.trim()) return null;
  let ip = rawIp.trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (net.isIP(ip) === 4) {
    const parts = ip.split('.');
    return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (net.isIP(ip) === 6) {
    const parts = ip.split(':').filter(Boolean);
    return `${parts.slice(0, 2).join(':') || '::'}:*:*:*`;
  }
  return '***';
}

export function summarizeUa(ua) {
  if (typeof ua !== 'string' || !ua.trim()) return 'Unknown Client';
  const s = ua.slice(0, 256);
  let osLabel = '';
  if (/iPhone|iPad|iPod/i.test(s)) osLabel = 'iOS';
  else if (/Android/i.test(s)) osLabel = 'Android';
  else if (/Mac OS X|Macintosh/i.test(s)) osLabel = 'macOS';
  else if (/Windows/i.test(s)) osLabel = 'Windows';
  else if (/Linux/i.test(s)) osLabel = 'Linux';

  let browser = '';
  if (/Edg\//i.test(s)) browser = 'Edge';
  else if (/CriOS|Chrome\//i.test(s)) browser = 'Chrome';
  else if (/FxiOS|Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s)) browser = 'Safari';
  else if (/curl\//i.test(s)) browser = 'curl';
  else if (/node|undici/i.test(s)) browser = 'Node';

  if (osLabel && browser) return `${osLabel} ${browser}`;
  return browser || osLabel || 'HTTP Client';
}

// ── 4. 远程 SSH 主机输入校验、私钥路径严格白名单与参数构造 ─────────────────

export const FORBIDDEN_SSH_CRED_KEYS = Object.freeze(new Set([
  'password',
  'passphrase',
  'privatekey',
  'privatekeycontent',
  'secret',
]));

export const ALLOWED_SSH_HOST_KEYS = Object.freeze(new Set([
  'alias',
  'host',
  'port',
  'username',
  'authMode',
  'identityFile',
  'remoteWorkdir',
  'hostKeyPolicy',
]));

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SSH_USERNAME_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const SSH_WORKDIR_SAFE_RE = /^(?:~\/|\/)[A-Za-z0-9._/@+\- ]*$/;

const EXCLUDED_SSH_EXTS = ['.pub', '.bak', '.old', '.tmp', '.log'];
const EXCLUDED_SSH_EXACT = new Set(['environment', 'rc', 'allowed_signers', '.ds_store', 'thumbs.db']);
const EXCLUDED_SSH_PREFIXES = ['known_hosts', 'authorized_keys', 'config'];

export function isExcludedSshKeyName(fileName) {
  if (typeof fileName !== 'string' || !fileName) return true;
  const lower = fileName.toLowerCase();
  if (EXCLUDED_SSH_EXACT.has(lower)) return true;
  for (const ext of EXCLUDED_SSH_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  for (const pref of EXCLUDED_SSH_PREFIXES) {
    if (lower === pref || lower.startsWith(pref)) return true;
  }
  return false;
}

export function validateSshHost(rawHost) {
  if (typeof rawHost !== 'string') {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '主机地址必须是字符串' };
  }
  const host = rawHost.trim();
  if (!host || host.length > 253) {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '主机地址长度需为 1–253 字符' };
  }
  if (host !== rawHost || /\s/.test(host) || CTRL_CHAR_RE.test(host)) {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '主机地址不得包含空白或控制字符' };
  }
  if (host.startsWith('-')) {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '主机地址不得以连字符开头' };
  }
  if (/[\[\]%'"`;|&><$()\\/?*!]/.test(host)) {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '主机地址包含非法字符（不支持方括号、IPv6 区域后缀 %zone 或特殊符号）' };
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4 || ipVer === 6) {
    return { ok: true, host };
  }
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '主机名格式非法' };
  }
  const labels = host.split('.');
  for (const label of labels) {
    if (label.length < 1 || label.length > 63 || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) {
      return { ok: false, code: 'SSH_INVALID_INPUT', error: '主机名格式非法' };
    }
  }
  return { ok: true, host };
}

export function validateSshUsername(rawUser) {
  if (typeof rawUser !== 'string' || !SSH_USERNAME_RE.test(rawUser)) {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '用户名需为 1–64 位字母、数字、点、下划线或连字符，且不能以连字符开头' };
  }
  return { ok: true, username: rawUser };
}

export function validateRemoteWorkdir(rawDir) {
  if (rawDir === undefined || rawDir === null) return { ok: true, workdir: null };
  if (typeof rawDir !== 'string') {
    return { ok: false, code: 'SSH_UNSAFE_WORKDIR', error: '远端工作目录必须是字符串' };
  }
  if (CTRL_CHAR_RE.test(rawDir)) {
    return { ok: false, code: 'SSH_UNSAFE_WORKDIR', error: '远端工作目录不得包含控制字符或换行' };
  }
  const trimmed = rawDir.trim();
  if (!trimmed) return { ok: true, workdir: null };
  if (trimmed.length > 512) {
    return { ok: false, code: 'SSH_UNSAFE_WORKDIR', error: '远端工作目录超过 512 字符上限' };
  }
  if (trimmed === '~') return { ok: true, workdir: '~' };
  if (!SSH_WORKDIR_SAFE_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'SSH_UNSAFE_WORKDIR',
      error: '远端工作目录仅允许以 ~/ 或 / 开头，且不得包含特殊字符或 ~user 写法',
    };
  }
  const body = trimmed.startsWith('~/') ? trimmed.slice(2) : trimmed.slice(1);
  const segs = body.split('/').filter((s) => s.length > 0);
  if (segs.some((s) => s === '.' || s === '..')) {
    return { ok: false, code: 'SSH_UNSAFE_WORKDIR', error: '远端工作目录不得包含 . 或 .. 相对路径段' };
  }
  // 规范化去掉多余连续斜杠与非根尾部斜杠
  let norm = trimmed.replace(/\/{2,}/g, '/');
  if (norm.length > 1 && norm !== '~/' && norm.endsWith('/')) norm = norm.replace(/\/+$/, '');
  if (norm === '~/') norm = '~';
  return { ok: true, workdir: norm };
}

function pathModFor(platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function realpathNativeSync(p, realpathFn = fs.realpathSync) {
  if (typeof realpathFn?.native === 'function') return realpathFn.native(p);
  return realpathFn(p);
}

function hasUnsafeWinNameSegment(seg, platform) {
  if (!seg || seg === '.' || seg === '..') return true;
  if (CTRL_CHAR_RE.test(seg)) return true;
  if (seg.includes(':')) return true; // ADS 或驱动器冒号混入文件名
  if (/[ .]$/.test(seg)) return true; // Windows 尾随点/空格绕过
  if (WIN_RESERVED_NAME_RE.test(seg)) return true;
  void platform;
  return false;
}

function sameNormalizedPath(a, b, platform) {
  const clean = (v) => stripWin32LongPrefix(String(v ?? ''));
  if (platform === 'win32') return clean(a).replace(/\//g, '\\').toLowerCase() === clean(b).replace(/\//g, '\\').toLowerCase();
  return clean(a) === clean(b);
}

/**
 * 严格校验 SSH 私钥路径（契约 §3.2、§3.3、S15）：
 * 仅允许用户真实 `~/.ssh/` 第一层已存在的普通文件，逐级 `lstat` 拒绝符号链接/目录/FIFO/设备/空文件/>64KiB；
 * Windows 经 `realpath.native` 展开 8.3 短名、剥 `\\?\`、拒 UNC/设备/ADS/保留名/尾点空格并复核统一黑名单。
 */
export function validateIdentityFile(rawPath, {
  home = os.homedir(),
  platform = process.platform,
  lstatSync = fs.lstatSync,
  realpathSync = fs.realpathSync,
} = {}) {
  const fail = (error) => ({ ok: false, code: 'SSH_UNSAFE_IDENTITY_PATH', error });
  if (typeof rawPath !== 'string') return fail('私钥路径必须是字符串');
  const raw = rawPath;
  if (!raw || raw.length > 512) return fail('私钥路径为空或过长');
  if (/^\s/.test(raw) || /[ .]$/.test(raw)) return fail('私钥路径不得包含前导空白或尾随点/空格');
  if (CTRL_CHAR_RE.test(raw)) return fail('私钥路径不得包含控制字符');
  if (DEVICE_NS_RE.test(raw) || isWindowsNetworkPath(raw, platform)) {
    return fail('私钥路径不得为网络共享或设备路径');
  }
  if (raw.startsWith('//') || raw.startsWith('\\\\')) {
    return fail('私钥路径不得为网络共享路径');
  }

  const pMod = pathModFor(platform);
  const cleanHome = stripWin32LongPrefix(home);
  let homeReal;
  try {
    homeReal = stripWin32LongPrefix(realpathNativeSync(cleanHome, realpathSync));
  } catch {
    return fail('无法解析用户主目录');
  }
  const sshDirLex = pMod.join(cleanHome, '.ssh');
  const sshDirUnderHomeReal = pMod.join(homeReal, '.ssh');

  // 解析用户输入的单层文件名：只允许 ~/.ssh/<name> 或 <home|homeReal>/.ssh/<name>
  let requestedName = null;
  const slashNormalized = raw.replace(/\\/g, '/');
  if (slashNormalized.startsWith('~/.ssh/')) {
    const rest = slashNormalized.slice('~/.ssh/'.length);
    if (!rest || rest.includes('/')) return fail('私钥必须直接位于 ~/.ssh/ 第一层目录中');
    requestedName = rest;
  } else {
    // 非 ~/.ssh/ 前缀：检查 ADS（除 Windows 盘符首 2 字符外不允许冒号）
    const colonCheck = platform === 'win32' && /^[A-Za-z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
    if (colonCheck.includes(':')) return fail('私钥路径包含非法冒号或数据流语法');
    const rawSegs = raw.split(/[\\/]+/).filter(Boolean);
    if (rawSegs.some((s) => s === '.' || s === '..')) {
      return fail('私钥路径不得包含相对路径段');
    }
    const parentRaw = pMod.dirname(raw);
    const baseRaw = pMod.basename(raw);
    if (!baseRaw || (!sameNormalizedPath(parentRaw, sshDirLex, platform) && !sameNormalizedPath(parentRaw, sshDirUnderHomeReal, platform))) {
      return fail('私钥路径必须严格位于本机 ~/.ssh/ 第一层目录内');
    }
    requestedName = baseRaw;
  }

  if (hasUnsafeWinNameSegment(requestedName, platform)) {
    return fail('私钥文件名包含非法字符、保留名或尾随点空格');
  }
  if (isExcludedSshKeyName(requestedName)) {
    return fail('所选文件属于公钥、配置文件或已知主机记录，不可作为私钥使用');
  }

  // 第一级 lstat：检查 ~/.ssh 本身非符号链且为目录
  let sshDirSt;
  try {
    sshDirSt = lstatSync(sshDirLex);
  } catch {
    return fail('本机 ~/.ssh 目录不存在或无法访问');
  }
  if (sshDirSt.isSymbolicLink() || !sshDirSt.isDirectory()) {
    return fail('~/.ssh 目录不得为符号链接或非目录');
  }
  let sshDirReal;
  try {
    sshDirReal = stripWin32LongPrefix(realpathNativeSync(sshDirLex, realpathSync));
  } catch {
    return fail('无法解析 ~/.ssh 真实路径');
  }
  if (!sameNormalizedPath(pMod.dirname(sshDirReal), homeReal, platform)) {
    return fail('~/.ssh 真实路径超出当前用户主目录');
  }

  // 第二级 lstat：检查目标文件本身非符号链、必须为普通文件、大小在 (0, 64KiB]
  const candidateAbs = pMod.join(sshDirReal, requestedName);
  let fileSt;
  try {
    fileSt = lstatSync(candidateAbs);
  } catch {
    return fail('指定的私钥文件不存在或无法访问');
  }
  if (fileSt.isSymbolicLink()) {
    return fail('私钥文件不得为符号链接或重解析点');
  }
  if (!fileSt.isFile()) {
    return fail('私钥目标必须是普通文件（拒绝目录、管道或设备文件）');
  }
  if (fileSt.size <= 0 || fileSt.size > MAX_IDENTITY_FILE_BYTES) {
    return fail('私钥文件为空或超过 64 KiB 大小上限');
  }

  // 展开真实路径（Windows 展开 8.3 短名），复核单层归属与真实文件名黑名单
  let fileReal;
  try {
    fileReal = stripWin32LongPrefix(realpathNativeSync(candidateAbs, realpathSync));
  } catch {
    return fail('无法解析私钥文件真实路径');
  }
  if (DEVICE_NS_RE.test(fileReal) || isWindowsNetworkPath(fileReal, platform)) {
    return fail('私钥真实路径非法');
  }
  if (!sameNormalizedPath(pMod.dirname(fileReal), sshDirReal, platform)) {
    return fail('私钥真实路径超出 ~/.ssh 第一层目录');
  }
  const realName = pMod.basename(fileReal);
  if (hasUnsafeWinNameSegment(realName, platform) || isExcludedSshKeyName(realName)) {
    return fail('所选文件经路径解析后命中排除规则，不可作为私钥使用');
  }

  const permWarning = platform !== 'win32' && ((fileSt.mode & 0o077) !== 0);
  return {
    ok: true,
    name: realName,
    identityFile: `~/.ssh/${realName}`,
    resolvedPath: fileReal,
    permWarning,
  };
}

/** 安全列出本机 ~/.ssh/ 第一层可选私钥（不读取任何文件内容，最多 64 项）。 */
export function listSafeSshKeys({
  home = os.homedir(),
  platform = process.platform,
  readdirSync = fs.readdirSync,
  lstatSync = fs.lstatSync,
  realpathSync = fs.realpathSync,
} = {}) {
  const pMod = pathModFor(platform);
  const sshDir = pMod.join(stripWin32LongPrefix(home), '.ssh');
  let dirSt;
  try {
    dirSt = lstatSync(sshDir);
  } catch {
    return [];
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return [];

  let names;
  try {
    names = readdirSync(sshDir);
  } catch {
    return [];
  }
  names.sort((a, b) => a.localeCompare(b));
  const out = [];
  const seen = new Set();
  for (const name of names) {
    if (out.length >= MAX_SSH_KEYS_LIST) break;
    const v = validateIdentityFile(`~/.ssh/${name}`, { home, platform, lstatSync, realpathSync });
    if (!v.ok) continue;
    const dedupKey = platform === 'win32' ? v.name.toLowerCase() : v.name;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({
      name: v.name,
      path: v.identityFile,
      permWarning: v.permWarning,
    });
  }
  return out;
}

/** 校验新增或编辑远程主机请求体（严格字段白名单 + 零明文凭据）。 */
export function validateRemoteHostPayload(body, {
  isUpdate = false,
  existing = null,
  home = os.homedir(),
  platform = process.platform,
  lstatSync = fs.lstatSync,
  realpathSync = fs.realpathSync,
} = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '请求体必须是 JSON 对象' };
  }
  const keys = Object.keys(body);
  for (const k of keys) {
    if (FORBIDDEN_JSON_KEYS.has(k)) {
      return { ok: false, code: 'SSH_INVALID_INPUT', error: '请求体包含非法字段' };
    }
    if (FORBIDDEN_SSH_CRED_KEYS.has(k.toLowerCase())) {
      return {
        ok: false,
        code: 'SSH_PASSWORD_NOT_ALLOWED',
        error: '出于安全原因，禁止保存或提交明文 SSH 密码、口令或私钥正文；请使用系统 ssh-agent 或本机 ~/.ssh 私钥路径',
      };
    }
    if (!ALLOWED_SSH_HOST_KEYS.has(k)) {
      return { ok: false, code: 'SSH_INVALID_INPUT', error: `不允许的字段：${k}` };
    }
  }

  // alias（必填）
  if (typeof body.alias !== 'string') {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '请填写主机别名' };
  }
  const alias = body.alias.trim();
  if (!alias || alias.length > 40 || CTRL_CHAR_RE.test(alias)) {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '主机别名需为 1–40 位非控制字符' };
  }

  // host（必填）
  const hostCheck = validateSshHost(body.host);
  if (!hostCheck.ok) return hostCheck;

  // port（POST 缺省 22；PUT 缺省保留原值）
  let port;
  if (body.port === undefined) {
    port = isUpdate && existing ? existing.port : 22;
  } else {
    if (typeof body.port !== 'number' || !Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
      return { ok: false, code: 'SSH_INVALID_INPUT', error: '端口需为 1–65535 的整数' };
    }
    port = body.port;
  }

  // username（必填）
  const userCheck = validateSshUsername(body.username);
  if (!userCheck.ok) return userCheck;

  // authMode（必填）
  if (body.authMode !== 'agent' && body.authMode !== 'key') {
    return { ok: false, code: 'SSH_INVALID_INPUT', error: '认证方式仅支持 agent 或 key' };
  }
  const authMode = body.authMode;

  // identityFile
  let identityFile = null;
  if (authMode === 'agent') {
    if (body.identityFile !== undefined && body.identityFile !== null && body.identityFile !== '') {
      return { ok: false, code: 'SSH_INVALID_INPUT', error: '使用 ssh-agent 认证时不得填写私钥路径' };
    }
  } else {
    if (typeof body.identityFile !== 'string' || !body.identityFile.trim()) {
      return { ok: false, code: 'SSH_UNSAFE_IDENTITY_PATH', error: '使用私钥认证时必须指定 ~/.ssh/ 下的有效私钥文件' };
    }
    const idCheck = validateIdentityFile(body.identityFile, { home, platform, lstatSync, realpathSync });
    if (!idCheck.ok) return idCheck;
    identityFile = idCheck.identityFile;
  }

  // remoteWorkdir（POST 缺省 null；PUT 缺省保留原值，显式 null/"" 清空）
  let remoteWorkdir;
  if (body.remoteWorkdir === undefined) {
    remoteWorkdir = isUpdate && existing ? existing.remoteWorkdir : null;
  } else {
    const dirCheck = validateRemoteWorkdir(body.remoteWorkdir);
    if (!dirCheck.ok) return dirCheck;
    remoteWorkdir = dirCheck.workdir;
  }

  // hostKeyPolicy（POST 缺省 'accept-new'；PUT 缺省保留原值）
  let hostKeyPolicy;
  if (body.hostKeyPolicy === undefined) {
    hostKeyPolicy = isUpdate && existing ? existing.hostKeyPolicy : 'accept-new';
  } else {
    if (body.hostKeyPolicy !== 'strict' && body.hostKeyPolicy !== 'accept-new') {
      return { ok: false, code: 'SSH_INVALID_INPUT', error: '主机指纹策略仅支持 strict 或 accept-new' };
    }
    hostKeyPolicy = body.hostKeyPolicy;
  }

  return {
    ok: true,
    value: {
      alias,
      host: hostCheck.host,
      port,
      username: userCheck.username,
      authMode,
      identityFile,
      remoteWorkdir,
      hostKeyPolicy,
    },
  };
}

// ── 5. SSH 参数数组、正向白名单环境与探测解析 ────────────────────────────────

/** 对 POSIX shell 单个位置参数执行防御性单引号转义。 */
function posixSingleQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

/** 将已通过正向白名单的 remoteWorkdir 构造为安全的 POSIX shell 路径表达式。 */
export function buildPosixWorkdirExpr(workdir) {
  if (!workdir) return null;
  const checked = validateRemoteWorkdir(workdir);
  if (!checked.ok || !checked.workdir) {
    throw new Error(checked.error || '非法的远端工作目录');
  }
  const norm = checked.workdir;
  if (norm === '~') return '"$HOME"';
  if (norm.startsWith('~/')) {
    const rest = norm.slice(2);
    return rest ? `"$HOME/"${posixSingleQuote(rest)}` : '"$HOME"';
  }
  return posixSingleQuote(norm);
}

function assertValidSshHostConfigForExec(hostCfg, { resolvedIdentityFile = null } = {}) {
  if (!hostCfg || typeof hostCfg !== 'object') {
    throw new Error('无效的 SSH 主机配置');
  }
  const hChk = validateSshHost(hostCfg.host);
  if (!hChk.ok) throw new Error(hChk.error);
  const uChk = validateSshUsername(hostCfg.username);
  if (!uChk.ok) throw new Error(uChk.error);
  const port = hostCfg.port ?? 22;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SSH 端口非法');
  }
  if (hostCfg.authMode !== 'agent' && hostCfg.authMode !== 'key') {
    throw new Error('SSH 认证模式非法');
  }
  if (hostCfg.authMode === 'key') {
    if (typeof resolvedIdentityFile !== 'string' || !resolvedIdentityFile || CTRL_CHAR_RE.test(resolvedIdentityFile)) {
      throw new Error('缺少合法的已解析私钥路径');
    }
  }
  if (hostCfg.remoteWorkdir !== undefined && hostCfg.remoteWorkdir !== null && hostCfg.remoteWorkdir !== '') {
    const wdChk = validateRemoteWorkdir(hostCfg.remoteWorkdir);
    if (!wdChk.ok) throw new Error(wdChk.error);
  }
  return {
    host: hChk.host,
    username: uChk.username,
    port,
    remoteWorkdir: hostCfg.remoteWorkdir ? validateRemoteWorkdir(hostCfg.remoteWorkdir).workdir : null,
  };
}

/** 构造正向白名单 SSH 子进程环境变量（绝不盲拷 process.env）。 */
export function buildCleanSshEnv(baseEnv = process.env, {
  authMode = 'key',
  platform = process.platform,
  isTerminal = false,
} = {}) {
  const src = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
  const out = {};
  if (platform === 'win32') {
    const allowLower = new Set([
      'systemroot', 'windir', 'comspec', 'userprofile', 'homedrive', 'homepath',
      'appdata', 'localappdata', 'temp', 'tmp', 'path', 'lang', 'term',
    ]);
    for (const k of Object.keys(src)) {
      if (allowLower.has(k.toLowerCase()) && typeof src[k] === 'string') {
        out[k] = src[k];
      }
    }
    if (isTerminal && !out.TERM) out.TERM = 'xterm-256color';
    return out;
  }
  const allowExact = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TERM', 'TMPDIR']);
  for (const k of Object.keys(src)) {
    if (typeof src[k] !== 'string') continue;
    if (allowExact.has(k) || k.startsWith('LC_')) {
      out[k] = src[k];
    }
  }
  if (authMode === 'agent' && typeof src.SSH_AUTH_SOCK === 'string' && src.SSH_AUTH_SOCK) {
    out.SSH_AUTH_SOCK = src.SSH_AUTH_SOCK;
  }
  if (isTerminal) {
    if (!out.LANG) out.LANG = 'en_US.UTF-8';
    if (!out.LC_CTYPE) out.LC_CTYPE = 'en_US.UTF-8';
    if (!out.TERM) out.TERM = 'xterm-256color';
  }
  return out;
}

// 固定只读探测脚本常量（绝不将任何路径直接插值进单引号代码块，目录经位置参数 $1 安全传入）
const SSH_PROBE_SH_BODY = [
  'echo "__CGUI_OS__$(uname -s 2>/dev/null || echo unknown)";',
  'if command -v claude >/dev/null 2>&1; then',
  '  echo __CGUI_CLAUDE_OK__;',
  '  ver=$(claude --version 2>/dev/null | head -n 1);',
  '  echo "__CGUI_CLAUDE_VER__${ver}";',
  'else',
  '  echo __CGUI_CLAUDE_MISSING__;',
  'fi;',
  'wd="$1";',
  'if [ -z "$wd" ]; then',
  '  echo __CGUI_DIR_NONE__;',
  'else',
  '  case "$wd" in "~") wd="$HOME" ;; "~/"*) wd="$HOME/${wd#"~/"}" ;; esac;',
  '  if [ -d "$wd" ]; then echo __CGUI_DIR_OK__; else echo __CGUI_DIR_MISSING__; fi;',
  'fi',
].join(' ');

const SSH_TERM_ENTER_WORKDIR_SH_BODY = [
  'wd="$1";',
  'case "$wd" in "~") wd="$HOME" ;; "~/"*) wd="$HOME/${wd#"~/"}" ;; esac;',
  'if [ -d "$wd" ]; then cd -- "$wd"; else printf "[CC-GUI] 远端工作目录不存在，已回退默认目录\\n" >&2; fi;',
  'exec "${SHELL:-/bin/sh}" -l',
].join(' ');

/** 生成固定只读探测远端脚本（双平台锚点 + POSIX PATH 补齐 + 位置参数零嵌套引号目录检查）。 */
export function buildSshProbeCommand(remoteWorkdir = null) {
  let normWorkdir = '';
  if (remoteWorkdir !== null && remoteWorkdir !== undefined && remoteWorkdir !== '') {
    const wdChk = validateRemoteWorkdir(remoteWorkdir);
    if (!wdChk.ok) throw new Error(wdChk.error || '非法的远端工作目录');
    normWorkdir = wdChk.workdir || '';
  }
  // 首位输出跨平台锚点；若在 POSIX shell 中继续检查 uname/claude/workdir（Windows cmd 不会执行 POSIX 语义，降级返回 unknown）
  return [
    'echo __CGUI_SSH_OK__',
    '&& PATH="$HOME/.claude/local/bin:$HOME/.local/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    `sh -c '${SSH_PROBE_SH_BODY}' _ ${posixSingleQuote(normWorkdir)}`,
  ].join(' ');
}

/** 构造 SSH 探测参数数组（-F none + first-match-wins + -T + -l user -- host，入口强校验防御二阶注入）。 */
export function buildSshProbeArgs(hostCfg, { resolvedIdentityFile = null } = {}) {
  const safe = assertValidSshHostConfigForExec(hostCfg, { resolvedIdentityFile });
  const args = [
    '-F', 'none',
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'PasswordAuthentication=no',
    '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'NumberOfPasswordPrompts=0',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'ProxyCommand=none',
    '-o', 'ProxyJump=none',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'ConnectTimeout=8',
    '-o', `StrictHostKeyChecking=${hostCfg.hostKeyPolicy === 'strict' ? 'yes' : 'accept-new'}`,
  ];
  if (hostCfg.authMode === 'key') {
    args.push('-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-i', resolvedIdentityFile);
  }
  args.push(
    '-p', String(safe.port),
    '-l', safe.username,
    '--',
    safe.host,
    buildSshProbeCommand(safe.remoteWorkdir),
  );
  return args;
}

/** 构造托管 SSH 交互终端参数数组（-F none + first-match-wins + 可选 -t 位置参数安全切目录保壳）。 */
export function buildSshTerminalArgs(hostCfg, {
  resolvedIdentityFile = null,
  enterWorkdir = false,
  remoteIsNonPosix = false,
} = {}) {
  const safe = assertValidSshHostConfigForExec(hostCfg, { resolvedIdentityFile });
  const args = [
    '-F', 'none',
    '-o', 'PasswordAuthentication=no',
    '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'NumberOfPasswordPrompts=0',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'ProxyCommand=none',
    '-o', 'ProxyJump=none',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', `StrictHostKeyChecking=${hostCfg.hostKeyPolicy === 'strict' ? 'yes' : 'accept-new'}`,
  ];
  if (hostCfg.authMode === 'key') {
    args.push('-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-i', resolvedIdentityFile);
  }
  const wantEnterDir = Boolean(enterWorkdir && safe.remoteWorkdir && !remoteIsNonPosix);
  if (wantEnterDir) {
    args.push('-t');
  }
  args.push(
    '-p', String(safe.port),
    '-l', safe.username,
    '--',
    safe.host,
  );
  if (wantEnterDir) {
    args.push(`sh -c '${SSH_TERM_ENTER_WORKDIR_SH_BODY}' _ ${posixSingleQuote(safe.remoteWorkdir)}`);
  }
  return args;
}

/** 解析本机 OpenSSH 二进制：Windows 严格系统原生 OpenSSH 优先于 bundled-git。 */
export function resolveSshBinary({
  platform = process.platform,
  env = process.env,
  resourcesDir = undefined,
  repoRoot = undefined,
  statSync = fs.statSync,
  lstatSync = fs.lstatSync,
  realpathSync = fs.realpathSync,
  readFileSync = fs.readFileSync,
  readdirSync = fs.readdirSync,
} = {}) {
  if (platform === 'win32') {
    const sysOpenSsh = path.win32.join(winSystemRoot(env), 'System32', 'OpenSSH', 'ssh.exe');
    try {
      const st = statSync(sysOpenSsh);
      if (st?.isFile()) {
        return { available: true, path: sysOpenSsh, source: 'system', agentSupported: true };
      }
    } catch {}

    const sysFromPath = resolveSystemToolFromPath('ssh', {
      env,
      platform,
      statFn: statSync,
      lstatFn: lstatSync,
      realpathFn: realpathSync,
    });
    if (sysFromPath?.path) {
      const lower = sysFromPath.path.toLowerCase();
      const looksGit = lower.includes('\\git\\usr\\bin\\ssh.exe') || lower.includes('\\git\\bin\\ssh.exe');
      if (!looksGit) {
        return { available: true, path: sysFromPath.path, source: 'system', agentSupported: true };
      }
    }

    // 检查内置 bundled-git 里的 ssh.exe
    const rtInfo = resolveBundledRuntimeInfo({
      resourcesDir,
      repoRoot,
      platform,
      lstatFn: lstatSync,
      realpathFn: realpathSync,
      readFileFn: readFileSync,
      readdirFn: readdirSync,
    });
    if (rtInfo.valid && !rtInfo.partial && rtInfo.runtimeRelSegs) {
      for (const rel of [['git', 'usr', 'bin', 'ssh.exe'], ['git', 'bin', 'ssh.exe']]) {
        const chk = verifyPathChainFromAnchor(rtInfo.anchorDir, [...rtInfo.runtimeRelSegs, ...rel], {
          platform,
          lstatFn: lstatSync,
          realpathFn: realpathSync,
        });
        if (chk.ok) {
          return { available: true, path: chk.realPath, source: 'bundled-git', agentSupported: false };
        }
      }
    }
    if (sysFromPath?.path) {
      return { available: true, path: sysFromPath.path, source: 'bundled-git', agentSupported: false };
    }
    return { available: false, path: null, source: null, agentSupported: false };
  }

  const fromPath = resolveSystemToolFromPath('ssh', {
    env,
    platform,
    statFn: statSync,
    lstatFn: lstatSync,
    realpathFn: realpathSync,
  });
  if (fromPath?.path) {
    return { available: true, path: fromPath.path, source: 'system', agentSupported: true };
  }
  for (const fallback of ['/usr/bin/ssh', '/usr/local/bin/ssh']) {
    try {
      const st = statSync(fallback);
      if (st?.isFile() && (st.mode & 0o111) !== 0) {
        return { available: true, path: fallback, source: 'system', agentSupported: true };
      }
    } catch {}
  }
  return { available: false, path: null, source: null, agentSupported: false };
}

/** 将 SSH 探测的 stderr/退出状态精确归类至契约闭集错误码。 */
export function classifySshProbeError(stderrText, { timedOut = false, hostKeyPolicy = 'accept-new' } = {}) {
  if (timedOut) {
    return { errorCode: 'SSH_TIMEOUT', error: '连接或探测超时（12 秒）' };
  }
  const s = String(stderrText || '');
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed.*Offending|WARNING:\s*POSSIBLE DNS SPOOFING/i.test(s)
    || (/Offending\s+.+\s+key\s+in/i.test(s) && /Host key verification failed/i.test(s))) {
    return {
      errorCode: 'SSH_HOST_KEY_CHANGED',
      error: '远端主机指纹与本机 known_hosts 记录不一致（可能发生主机重装或中间人攻击），已拒绝连接',
    };
  }
  if (/Bad\s+.*argument.*accept-new|Unsupported\s+StrictHostKeyChecking|command-line.*accept-new|StrictHostKeyChecking.*accept-new/i.test(s)
    || (hostKeyPolicy === 'accept-new' && /command-line line \d+: unsupported option|Bad configuration option.*accept-new|invalid argument.*accept-new/i.test(s))) {
    return {
      errorCode: 'SSH_UNSUPPORTED_HOST_KEY_POLICY',
      error: '本机 OpenSSH 版本过旧（< 7.6），不支持 accept-new；请升级 OpenSSH 或改为 strict 并先在本机终端信任主机指纹',
    };
  }
  if (/Host key verification failed|No .* host key is known for/i.test(s)) {
    return {
      errorCode: 'SSH_HOST_KEY_UNTRUSTED',
      error: '目标主机指纹尚未在本机 known_hosts 中登记（当前策略为 strict）',
    };
  }
  if (/UNPROTECTED PRIVATE KEY FILE|bad permissions|Permissions .* are too open/i.test(s)) {
    return {
      errorCode: 'SSH_KEY_PERMISSIONS',
      error: '私钥文件权限过宽被 OpenSSH 拒绝，请将私钥权限收紧至 0600（chmod 600）',
    };
  }
  if (/Permission denied|Authentication failed|No more authentication methods|Too many authentication failures|sign_and_send_pubkey/i.test(s)) {
    return {
      errorCode: 'SSH_AUTH_FAILED',
      error: 'SSH 身份认证失败（请检查用户名、ssh-agent 已加载密钥或私钥是否匹配，且私钥无须交互密码）',
    };
  }
  if (/Connection timed out|Operation timed out|timed out/i.test(s)) {
    return {
      errorCode: 'SSH_TIMEOUT',
      error: 'SSH 连接超时',
    };
  }
  if (/Connection refused|No route to host|Could not resolve hostname|Name or service not known|Network is unreachable|Connection reset|Connection closed by/i.test(s)) {
    return {
      errorCode: 'SSH_UNREACHABLE',
      error: '无法连接目标主机（主机不可达、端口关闭或域名无法解析）',
    };
  }
  return {
    errorCode: 'SSH_PROBE_FAILED',
    error: 'SSH 探测失败，请检查主机配置与网络状态',
  };
}

/** 解析探测标准输出（兼容 POSIX 与 Windows/非 POSIX 远端降级）。 */
export function parseSshProbeStdout(stdoutText, { configuredWorkdir = null } = {}) {
  const s = String(stdoutText || '');
  if (!s.includes('__CGUI_SSH_OK__')) {
    return { anchored: false };
  }
  const osMatch = s.match(/__CGUI_OS__([^\r\n]+)/);
  const osName = osMatch ? osMatch[1].trim() : null;
  const isPosixKnown = Boolean(osName && osName !== 'unknown');

  let claudeInstalled = null;
  let claudeVersion = null;
  if (s.includes('__CGUI_CLAUDE_OK__')) {
    claudeInstalled = true;
    const vm = s.match(/__CGUI_CLAUDE_VER__([^\r\n]*)/);
    const rawVer = vm ? vm[1].trim() : '';
    const numMatch = rawVer.match(/(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.]+)?)/);
    claudeVersion = numMatch ? numMatch[1] : (rawVer ? rawVer.slice(0, 64) : null);
  } else if (s.includes('__CGUI_CLAUDE_MISSING__')) {
    claudeInstalled = false;
    claudeVersion = null;
  }

  let workdirStatus = configuredWorkdir ? 'unknown' : 'not_configured';
  if (configuredWorkdir) {
    if (s.includes('__CGUI_DIR_OK__')) workdirStatus = 'ok';
    else if (s.includes('__CGUI_DIR_MISSING__')) workdirStatus = 'missing';
    else workdirStatus = 'unknown';
  }

  return {
    anchored: true,
    os: isPosixKnown ? osName : (osName || null),
    isNonPosix: !isPosixKnown,
    claude: { installed: claudeInstalled, version: claudeVersion },
    workdir: { configured: configuredWorkdir || null, status: workdirStatus },
  };
}
