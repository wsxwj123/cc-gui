// r377: 总控推送更新与每日金句共享纯校验模块（零副作用，仅依赖 Node 内置模块与同层 plugin-git-url.js）。
// 同时供服务端拉取/路由与作者侧签发校验脚本 scripts/control-feed-tool.mjs 复用。
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import net from 'node:net';
import { isBlockedIp } from './plugin-git-url.js';

export const DEFAULT_CONTROL_FEED_URL = '';
export const ENVELOPE_FORMAT = 'control-feed-envelope/1';

export const MAX_FEED_BYTES = 65_536;
export const MAX_COMPRESSED_TRANSFER_BYTES = 1024 * 1024;
export const MAX_CLI_INPUT_BYTES = 131_072;
export const MAX_URL_LENGTH = 2048;
export const MAX_PUBLIC_KEY_B64_LENGTH = 128;
export const FUTURE_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

export const MAX_MOTDS = 31;
export const MAX_ANNOUNCEMENTS = 5;
export const MAX_HIGHLIGHTS = 5;

export const DISMISS_LIMITS = Object.freeze({
  motd: 32,
  announcement: 32,
  release: 16,
});

export const FEED_ERROR_CODES = Object.freeze([
  'FEED_PENDING',
  'FEED_TIMEOUT',
  'FEED_NETWORK_ERROR',
  'FEED_REDIRECT_BLOCKED',
  'FEED_HTTP_ERROR',
  'FEED_TOO_LARGE',
  'FEED_INVALID_JSON',
  'FEED_MODE_MISMATCH',
  'FEED_BAD_SIGNATURE',
  'FEED_REPLAY_DETECTED',
  'FEED_EXPIRED',
  'FEED_INVALID_SCHEMA',
  'FEED_BLOCKED_ADDRESS',
]);

export const ANNOUNCEMENT_LEVELS = Object.freeze(['info', 'warn', 'critical']);
export const RELEASE_LEVELS = Object.freeze(['minor', 'major', 'security']);

const ANNOUNCEMENT_PRIORITY = Object.freeze({
  critical: 3,
  warn: 2,
  info: 1,
});

export const ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
export const SEMVER_STRICT_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const APP_SEMVER_EXTRACT_RE = /^v?(\d+)\.(\d+)\.(\d+)/;
const BASE64_STD_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DATE_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

export const CTRL_BIDI_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const SINGLE_LINE_STRIP_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const MULTI_LINE_STRIP_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const URL_FORBIDDEN_CHAR_RE = /[\s\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const NON_ASCII_HOST_RE = /[^\x20-\x7e]/;
const FQDN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_OR_HEX_LABEL_RE = /^(?:\d+|0x[0-9a-f]+)$/i;

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.goog',
  'instance-data',
]);
const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
];
const PROTO_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function hasPrototypePollutionKey(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 12) return false;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (hasPrototypePollutionKey(item, depth + 1)) return true;
    }
    return false;
  }
  for (const k of Object.keys(obj)) {
    if (PROTO_POLLUTION_KEYS.has(k)) return true;
    if (hasPrototypePollutionKey(obj[k], depth + 1)) return true;
  }
  return false;
}

export function sha256Hex32(input) {
  return createHash('sha256').update(input).digest('hex').slice(0, 32);
}

export function codePointLength(str) {
  if (typeof str !== 'string') return 0;
  return [...str].length;
}

export function sanitizeSingleLine(raw) {
  if (typeof raw !== 'string') return null;
  return raw.replace(SINGLE_LINE_STRIP_RE, '').trim();
}

export function sanitizeMultiLine(raw) {
  if (typeof raw !== 'string') return null;
  return raw.replace(MULTI_LINE_STRIP_RE, '').trim();
}

export function isValidCalendarDate(raw) {
  if (typeof raw !== 'string') return false;
  const m = DATE_YMD_RE.exec(raw);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y
    && dt.getUTCMonth() === mo - 1
    && dt.getUTCDate() === d
  );
}

export function parseIsoTimestampMs(raw) {
  if (typeof raw !== 'string') return null;
  const m = ISO_TS_RE.exec(raw);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  if (!isValidCalendarDate(`${m[1]}-${m[2]}-${m[3]}`)) return null;
  if (hh > 23 || mm > 59 || ss > 59) return null;
  if (m[8] !== 'Z') {
    const offH = Number(m[8].slice(1, 3));
    const offM = Number(m[8].slice(4, 6));
    if (offH > 23 || offM > 59) return null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function parseStrictSemver(raw) {
  if (typeof raw !== 'string' || !SEMVER_STRICT_RE.test(raw)) return null;
  const parts = raw.split('.').map((n) => Number(n));
  if (parts.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  return parts;
}

export function extractAppSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const m = APP_SEMVER_EXTRACT_RE.exec(trimmed);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(c)) {
    return null;
  }
  return `${a}.${b}.${c}`;
}

export function compareSemver(a, b) {
  const pa = parseStrictSemver(a);
  const pb = parseStrictSemver(b);
  if (!pa || !pb) return NaN;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

export function semverGt(a, b) {
  return compareSemver(a, b) > 0;
}

export function semverLte(a, b) {
  return compareSemver(a, b) <= 0;
}

function isBlockedHostname(hostLower) {
  if (!hostLower) return true;
  if (BLOCKED_EXACT_HOSTS.has(hostLower)) return true;
  return BLOCKED_HOST_SUFFIXES.some((sfx) => hostLower.endsWith(sfx));
}

function extractRawAuthorityAndPort(rawUrl) {
  // 已经确认 rawUrl 以 https:// 开头且无空白/控制符/反斜杠
  const afterScheme = rawUrl.slice('https://'.length);
  if (!afterScheme) return null;
  let end = afterScheme.length;
  for (let i = 0; i < afterScheme.length; i += 1) {
    const ch = afterScheme[i];
    if (ch === '/' || ch === '?' || ch === '#') {
      end = i;
      break;
    }
  }
  const authority = afterScheme.slice(0, end);
  if (!authority) return null;
  if (authority.includes('@')) return { hasUserinfo: true };

  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx <= 1) return null;
    const hostToken = authority.slice(0, closeIdx + 1);
    const rest = authority.slice(closeIdx + 1);
    if (!rest) return { hostToken, portToken: '', hasExplicitPort: false, isBracketIpv6: true };
    if (!rest.startsWith(':')) return null;
    const portToken = rest.slice(1);
    return { hostToken, portToken, hasExplicitPort: true, isBracketIpv6: true };
  }

  const colonIdx = authority.indexOf(':');
  if (colonIdx === -1) {
    return { hostToken: authority, portToken: '', hasExplicitPort: false, isBracketIpv6: false };
  }
  // 多个冒号（非方括号 IPv6）直接非法
  if (authority.indexOf(':', colonIdx + 1) !== -1) return null;
  return {
    hostToken: authority.slice(0, colonIdx),
    portToken: authority.slice(colonIdx + 1),
    hasExplicitPort: true,
    isBracketIpv6: false,
  };
}

function validateHttpsHostAndPort(rawUrl, { allowQueryAndHash = false, allowClashFakeIp = true } = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.length < 1 || rawUrl.length > MAX_URL_LENGTH) {
    return { ok: false, code: 'INVALID_URL', reason: 'length' };
  }
  if (codePointLength(rawUrl) > MAX_URL_LENGTH) {
    return { ok: false, code: 'INVALID_URL', reason: 'length' };
  }
  if (URL_FORBIDDEN_CHAR_RE.test(rawUrl)) {
    return { ok: false, code: 'INVALID_URL', reason: 'forbidden_char' };
  }
  if (rawUrl.includes('\\')) {
    return { ok: false, code: 'INVALID_URL', reason: 'backslash' };
  }
  if (!allowQueryAndHash && (rawUrl.includes('?') || rawUrl.includes('#'))) {
    return { ok: false, code: 'INVALID_URL', reason: 'query_or_hash' };
  }
  if (!/^https:\/\//i.test(rawUrl)) {
    return { ok: false, code: 'INVALID_URL', reason: 'scheme' };
  }

  const auth = extractRawAuthorityAndPort(rawUrl);
  if (!auth || auth.hasUserinfo) {
    return { ok: false, code: 'INVALID_URL', reason: 'authority' };
  }
  if (auth.hasExplicitPort && auth.portToken !== '443') {
    return { ok: false, code: 'INVALID_URL', reason: 'port' };
  }
  if (!auth.hostToken || NON_ASCII_HOST_RE.test(auth.hostToken)) {
    return { ok: false, code: 'INVALID_URL', reason: 'host_ascii' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, code: 'INVALID_URL', reason: 'parse' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'INVALID_URL', reason: 'scheme' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, code: 'INVALID_URL', reason: 'userinfo' };
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    return { ok: false, code: 'INVALID_URL', reason: 'port' };
  }
  if (!allowQueryAndHash && (parsed.search !== '' || parsed.hash !== '')) {
    return { ok: false, code: 'INVALID_URL', reason: 'query_or_hash' };
  }

  if (auth.isBracketIpv6) {
    const rawInner = auth.hostToken.slice(1, -1);
    if (!parsed.hostname.startsWith('[') || !parsed.hostname.endsWith(']')) {
      return { ok: false, code: 'INVALID_URL', reason: 'ipv6_format' };
    }
    const normInner = parsed.hostname.slice(1, -1);
    if (net.isIP(rawInner) !== 6 || net.isIP(normInner) !== 6) {
      return { ok: false, code: 'INVALID_URL', reason: 'ipv6_format' };
    }
    if (isBlockedIp(normInner, { allowClashFakeIp: false })) {
      return { ok: false, code: 'FEED_BLOCKED_ADDRESS', reason: 'blocked_ipv6' };
    }
    return {
      ok: true,
      url: parsed,
      normalizedHref: parsed.href,
      bareHost: normInner,
      isIp: true,
      ipFamily: 6,
    };
  }

  const rawHostLower = auth.hostToken.toLowerCase();
  const parsedHostLower = parsed.hostname.toLowerCase();

  // 严格拒绝 FQDN 尾点（.）、前导点与空标签
  if (
    rawHostLower.endsWith('.')
    || rawHostLower.startsWith('.')
    || rawHostLower.includes('..')
    || parsedHostLower.endsWith('.')
    || parsedHostLower.startsWith('.')
  ) {
    return { ok: false, code: 'INVALID_URL', reason: 'fqdn_dot' };
  }

  if (isBlockedHostname(rawHostLower) || isBlockedHostname(parsedHostLower)) {
    return { ok: false, code: 'FEED_BLOCKED_ADDRESS', reason: 'blocked_hostname' };
  }

  // 检测 IPv4 及所有 WHATWG IPv4 数值变形（十六进制/八进制/整型/简写）
  if (net.isIP(parsedHostLower) === 4) {
    // 原始主机必须严格等于标准点分十进制 IPv4，防止 0x7f000001 / 2130706433 / 0177.0.0.1 / 127.1 等变形
    if (rawHostLower !== parsedHostLower) {
      return { ok: false, code: 'FEED_BLOCKED_ADDRESS', reason: 'ipv4_variant' };
    }
    if (isBlockedIp(parsedHostLower, { allowClashFakeIp })) {
      return { ok: false, code: 'FEED_BLOCKED_ADDRESS', reason: 'blocked_ipv4' };
    }
    return {
      ok: true,
      url: parsed,
      normalizedHref: parsed.href,
      bareHost: parsedHostLower,
      isIp: true,
      ipFamily: 4,
    };
  }

  // 非 IP 域名必须为合法公网多标签 ASCII FQDN，且末段不得是纯数字或 0x 十六进制（防 IP 变形绕过）
  if (rawHostLower !== parsedHostLower) {
    return { ok: false, code: 'INVALID_URL', reason: 'host_mismatch' };
  }
  const labels = rawHostLower.split('.');
  if (labels.length < 2) {
    return { ok: false, code: 'FEED_BLOCKED_ADDRESS', reason: 'single_label_host' };
  }
  for (const label of labels) {
    if (!FQDN_LABEL_RE.test(label)) {
      return { ok: false, code: 'INVALID_URL', reason: 'host_label' };
    }
  }
  if (NUMERIC_OR_HEX_LABEL_RE.test(labels[labels.length - 1])) {
    return { ok: false, code: 'FEED_BLOCKED_ADDRESS', reason: 'numeric_tld' };
  }

  return {
    ok: true,
    url: parsed,
    normalizedHref: parsed.href,
    bareHost: parsedHostLower,
    isIp: false,
    ipFamily: 0,
  };
}

/** 严格校验推送源静态 HTTPS URL（禁 ? / # / @ / 空白 / 控制符 / 非 443 端口 / FQDN 尾点 / 私网与 IP 变形）。 */
export function validateFeedUrl(rawUrl, { allowClashFakeIp = true } = {}) {
  return validateHttpsHostAndPort(rawUrl, { allowQueryAndHash: false, allowClashFakeIp });
}

/** 严格校验公告与发布外链 HTTPS URL（清洗前禁空白/控制/Bidi 字符、无凭据、端口空或 443、≤2048 字符，允许正常 query/hash）。 */
export function validateExternalHttpsUrl(rawUrl, { allowClashFakeIp = true } = {}) {
  return validateHttpsHostAndPort(rawUrl, { allowQueryAndHash: true, allowClashFakeIp });
}

/** 校验 Base64 编码的 Ed25519 SPKI DER 公钥（≤128 字符、不含 PEM 头尾）。传入空串表示无公钥。 */
export function validateTrustedPublicKey(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'INVALID_PUBLIC_KEY' };
  }
  if (raw === '') {
    return { ok: true, normalized: '', keyObject: null, pubKeyHash: '' };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PUBLIC_KEY_B64_LENGTH) {
    return { ok: false, code: 'INVALID_PUBLIC_KEY' };
  }
  if (/BEGIN|END|\r|\n|\s/.test(trimmed)) {
    return { ok: false, code: 'INVALID_PUBLIC_KEY' };
  }
  if (trimmed.length % 4 !== 0 || !BASE64_STD_RE.test(trimmed)) {
    return { ok: false, code: 'INVALID_PUBLIC_KEY' };
  }
  let der;
  try {
    der = Buffer.from(trimmed, 'base64');
  } catch {
    return { ok: false, code: 'INVALID_PUBLIC_KEY' };
  }
  if (der.length === 0 || der.toString('base64') !== trimmed) {
    return { ok: false, code: 'INVALID_PUBLIC_KEY' };
  }
  let keyObject;
  try {
    keyObject = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    return { ok: false, code: 'INVALID_PUBLIC_KEY' };
  }
  if (keyObject.asymmetricKeyType !== 'ed25519') {
    return { ok: false, code: 'INVALID_PUBLIC_KEY' };
  }
  return {
    ok: true,
    normalized: trimmed,
    keyObject,
    pubKeyHash: sha256Hex32(trimmed),
  };
}

function decodeStrictEd25519Signature(rawSig) {
  if (typeof rawSig !== 'string' || !rawSig) return null;
  if (rawSig.length % 4 !== 0 || !BASE64_STD_RE.test(rawSig)) return null;
  let buf;
  try {
    buf = Buffer.from(rawSig, 'base64');
  } catch {
    return null;
  }
  if (buf.length !== 64 || buf.toString('base64') !== rawSig) return null;
  return buf;
}

/** 严格校验正文 JSON 对象（schemaVersion === 1），返回归一化后的纯文本安全对象或错误码。 */
export function validateFeedPayload(obj, { nowMs = Date.now(), checkExpiry = true } = {}) {
  if (!isPlainObject(obj) || hasPrototypePollutionKey(obj)) {
    return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'not_plain_object' };
  }

  if (obj.schemaVersion !== 1) {
    return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'schema_version' };
  }

  if (typeof obj.seq !== 'number' || !Number.isSafeInteger(obj.seq) || obj.seq < 1) {
    return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'seq' };
  }

  const generatedAtMs = parseIsoTimestampMs(obj.generatedAt);
  if (generatedAtMs === null) {
    return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'generatedAt' };
  }
  if (generatedAtMs > nowMs + FUTURE_CLOCK_SKEW_MS) {
    return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'generatedAt_future' };
  }

  let expiresAt = undefined;
  let expiresAtMs = null;
  if (obj.expiresAt !== undefined) {
    expiresAtMs = parseIsoTimestampMs(obj.expiresAt);
    if (expiresAtMs === null || expiresAtMs < generatedAtMs) {
      return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'expiresAt' };
    }
    expiresAt = obj.expiresAt;
  }

  // motds（可选，存在时须 1–31 条，全量校验）
  let motds = [];
  if (obj.motds !== undefined) {
    if (!Array.isArray(obj.motds) || obj.motds.length < 1 || obj.motds.length > MAX_MOTDS) {
      return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'motds_count' };
    }
    const cleanMotds = [];
    for (const item of obj.motds) {
      if (!isPlainObject(item) || hasPrototypePollutionKey(item)) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'motd_item' };
      }
      if (item.url !== undefined) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'motd_url_forbidden' };
      }
      if (typeof item.id !== 'string' || !ID_RE.test(item.id)) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'motd_id' };
      }
      let date;
      if (item.date !== undefined) {
        if (!isValidCalendarDate(item.date)) {
          return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'motd_date' };
        }
        date = item.date;
      }
      const text = sanitizeSingleLine(item.text);
      if (!text || codePointLength(text) > 140) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'motd_text' };
      }
      let source;
      if (item.source !== undefined) {
        const cleanedSource = sanitizeSingleLine(item.source);
        if (cleanedSource === null) {
          return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'motd_source' };
        }
        if (cleanedSource.length > 0) {
          if (codePointLength(cleanedSource) > 60) {
            return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'motd_source_len' };
          }
          source = cleanedSource;
        }
      }
      const normalizedItem = { id: item.id, text };
      if (date !== undefined) normalizedItem.date = date;
      if (source !== undefined) normalizedItem.source = source;
      cleanMotds.push(normalizedItem);
    }
    motds = cleanMotds;
  }

  // announcements（可选，存在时 ≤ 5 条，全量校验）
  let announcements = [];
  if (obj.announcements !== undefined) {
    if (!Array.isArray(obj.announcements) || obj.announcements.length > MAX_ANNOUNCEMENTS) {
      return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcements_count' };
    }
    const cleanAnns = [];
    for (const item of obj.announcements) {
      if (!isPlainObject(item) || hasPrototypePollutionKey(item)) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_item' };
      }
      if (typeof item.id !== 'string' || !ID_RE.test(item.id)) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_id' };
      }
      if (typeof item.level !== 'string' || !ANNOUNCEMENT_LEVELS.includes(item.level)) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_level' };
      }
      const title = sanitizeSingleLine(item.title);
      if (!title || codePointLength(title) > 60) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_title' };
      }
      const body = sanitizeMultiLine(item.body);
      if (!body || codePointLength(body) > 280) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_body' };
      }
      let url;
      if (item.url !== undefined) {
        const uv = validateExternalHttpsUrl(item.url);
        if (!uv.ok) {
          return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_url' };
        }
        url = item.url;
      }
      let publishedAt;
      let publishedAtMs = null;
      if (item.publishedAt !== undefined) {
        publishedAtMs = parseIsoTimestampMs(item.publishedAt);
        if (publishedAtMs === null) {
          return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_publishedAt' };
        }
        publishedAt = item.publishedAt;
      }
      let annExpiresAt;
      let annExpiresAtMs = null;
      if (item.expiresAt !== undefined) {
        annExpiresAtMs = parseIsoTimestampMs(item.expiresAt);
        if (annExpiresAtMs === null) {
          return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_expiresAt' };
        }
        if (publishedAtMs !== null && annExpiresAtMs < publishedAtMs) {
          return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_expires_before_published' };
        }
        annExpiresAt = item.expiresAt;
      }
      let minVersion;
      if (item.minVersion !== undefined) {
        if (!parseStrictSemver(item.minVersion)) {
          return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_minVersion' };
        }
        minVersion = item.minVersion;
      }
      let maxVersion;
      if (item.maxVersion !== undefined) {
        if (!parseStrictSemver(item.maxVersion)) {
          return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_maxVersion' };
        }
        maxVersion = item.maxVersion;
      }
      if (minVersion && maxVersion && compareSemver(minVersion, maxVersion) > 0) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'announcement_version_range' };
      }
      const normalizedAnn = {
        id: item.id,
        level: item.level,
        title,
        body,
      };
      if (url !== undefined) normalizedAnn.url = url;
      if (publishedAt !== undefined) normalizedAnn.publishedAt = publishedAt;
      if (annExpiresAt !== undefined) normalizedAnn.expiresAt = annExpiresAt;
      if (minVersion !== undefined) normalizedAnn.minVersion = minVersion;
      if (maxVersion !== undefined) normalizedAnn.maxVersion = maxVersion;
      cleanAnns.push(normalizedAnn);
    }
    announcements = cleanAnns;
  }

  // release（可选）
  let release = null;
  if (obj.release !== undefined) {
    const r = obj.release;
    if (!isPlainObject(r) || hasPrototypePollutionKey(r)) {
      return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_object' };
    }
    if (!parseStrictSemver(r.version)) {
      return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_version' };
    }
    if (typeof r.level !== 'string' || !RELEASE_LEVELS.includes(r.level)) {
      return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_level' };
    }
    let title;
    if (r.title !== undefined) {
      const cleanedTitle = sanitizeSingleLine(r.title);
      if (cleanedTitle === null) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_title' };
      }
      if (cleanedTitle.length > 0) {
        if (codePointLength(cleanedTitle) > 60) {
          return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_title_len' };
        }
        title = cleanedTitle;
      }
    }
    const summary = sanitizeMultiLine(r.summary);
    if (!summary || codePointLength(summary) > 300) {
      return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_summary' };
    }
    let highlights = [];
    if (r.highlights !== undefined) {
      if (!Array.isArray(r.highlights) || r.highlights.length > MAX_HIGHLIGHTS) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_highlights_count' };
      }
      const cleanHighlights = [];
      for (const h of r.highlights) {
        const cleaned = sanitizeMultiLine(h);
        if (!cleaned || codePointLength(cleaned) > 100) {
          return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_highlight_item' };
        }
        cleanHighlights.push(cleaned);
      }
      highlights = cleanHighlights;
    }
    let url;
    if (r.url !== undefined) {
      const uv = validateExternalHttpsUrl(r.url);
      if (!uv.ok) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_url' };
      }
      url = r.url;
    }
    let publishedAt;
    if (r.publishedAt !== undefined) {
      if (parseIsoTimestampMs(r.publishedAt) === null) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_publishedAt' };
      }
      publishedAt = r.publishedAt;
    }
    let minSafeVersion;
    if (r.minSafeVersion !== undefined) {
      if (r.level !== 'security') {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_minSafeVersion_non_security' };
      }
      if (!parseStrictSemver(r.minSafeVersion)) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_minSafeVersion' };
      }
      if (compareSemver(r.minSafeVersion, r.version) > 0) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'release_minSafeVersion_gt_version' };
      }
      minSafeVersion = r.minSafeVersion;
    }
    release = {
      version: r.version,
      level: r.level,
      summary,
      highlights,
    };
    if (title !== undefined) release.title = title;
    if (url !== undefined) release.url = url;
    if (publishedAt !== undefined) release.publishedAt = publishedAt;
    if (minSafeVersion !== undefined) release.minSafeVersion = minSafeVersion;
  }

  // 顶层过期校验置于结构合法性之后，保证非法结构先报 FEED_INVALID_SCHEMA
  if (checkExpiry && expiresAtMs !== null && expiresAtMs <= nowMs) {
    return { ok: false, code: 'FEED_EXPIRED', reason: 'expired' };
  }

  return {
    ok: true,
    payload: {
      schemaVersion: 1,
      seq: obj.seq,
      generatedAt: obj.generatedAt,
      generatedAtMs,
      expiresAt,
      expiresAtMs,
      motds,
      announcements,
      release,
    },
  };
}

function looksLikeEnvelope(obj) {
  return (
    Object.hasOwn(obj, 'format')
    || Object.hasOwn(obj, 'signature')
    || Object.hasOwn(obj, 'payload')
  );
}

/**
 * 解析并校验原始推送文本（支持明文正文与 Ed25519 签名信封模式互斥校验，含可选防回放校验）。
 */
export function parseAndVerifyControlFeed(rawText, {
  trustedPublicKey = '',
  nowMs = Date.now(),
  checkExpiry = true,
  replayCheck = null, // { lastAcceptedSeq: number, lastAcceptedPayloadHash: string } | null
} = {}) {
  if (typeof rawText !== 'string') {
    return { ok: false, code: 'FEED_INVALID_JSON', reason: 'not_string' };
  }
  const utf8Bytes = Buffer.byteLength(rawText, 'utf8');
  if (utf8Bytes > MAX_FEED_BYTES) {
    return { ok: false, code: 'FEED_TOO_LARGE', reason: 'utf8_limit' };
  }

  const pkRes = validateTrustedPublicKey(trustedPublicKey || '');
  if (!pkRes.ok) {
    return { ok: false, code: 'FEED_BAD_SIGNATURE', reason: 'invalid_public_key' };
  }
  const signedMode = Boolean(pkRes.keyObject);

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, code: 'FEED_INVALID_JSON', reason: 'json_parse' };
  }
  if (!isPlainObject(parsed) || hasPrototypePollutionKey(parsed)) {
    return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'top_level_not_object' };
  }

  let payloadObj;
  let payloadHash;
  let keyId;

  if (signedMode) {
    // 签名模式：必须为合法信封；收到明文正文（有 schemaVersion 且无信封格式）报 FEED_MODE_MISMATCH
    if (!looksLikeEnvelope(parsed)) {
      if (Object.hasOwn(parsed, 'schemaVersion')) {
        return { ok: false, code: 'FEED_MODE_MISMATCH', reason: 'plaintext_in_signed_mode' };
      }
      return { ok: false, code: 'FEED_MODE_MISMATCH', reason: 'not_envelope_in_signed_mode' };
    }
    if (parsed.format !== ENVELOPE_FORMAT) {
      return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'envelope_format' };
    }
    if (parsed.keyId !== undefined) {
      if (typeof parsed.keyId !== 'string' || !ID_RE.test(parsed.keyId)) {
        return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'envelope_keyId' };
      }
      keyId = parsed.keyId;
    }
    if (typeof parsed.payload !== 'string' || parsed.payload.length === 0) {
      return { ok: false, code: 'FEED_INVALID_SCHEMA', reason: 'envelope_payload' };
    }
    const sigBuf = decodeStrictEd25519Signature(parsed.signature);
    if (!sigBuf) {
      return { ok: false, code: 'FEED_BAD_SIGNATURE', reason: 'signature_format' };
    }
    const payloadBytes = Buffer.from(parsed.payload, 'utf8');
    let verified = false;
    try {
      verified = cryptoVerify(null, payloadBytes, pkRes.keyObject, sigBuf);
    } catch {
      verified = false;
    }
    if (!verified) {
      return { ok: false, code: 'FEED_BAD_SIGNATURE', reason: 'signature_mismatch' };
    }
    payloadHash = sha256Hex32(payloadBytes);
    try {
      payloadObj = JSON.parse(parsed.payload);
    } catch {
      return { ok: false, code: 'FEED_INVALID_JSON', reason: 'payload_json_parse' };
    }
  } else {
    // 明文模式：收到签名信封一律拒收 FEED_MODE_MISMATCH
    if (looksLikeEnvelope(parsed)) {
      return { ok: false, code: 'FEED_MODE_MISMATCH', reason: 'envelope_in_plaintext_mode' };
    }
    payloadObj = parsed;
    payloadHash = sha256Hex32(Buffer.from(rawText, 'utf8'));
  }

  const validated = validateFeedPayload(payloadObj, { nowMs, checkExpiry });
  if (!validated.ok) return validated;

  if (signedMode && replayCheck && typeof replayCheck.lastAcceptedSeq === 'number' && replayCheck.lastAcceptedSeq > 0) {
    const { seq } = validated.payload;
    const prevSeq = replayCheck.lastAcceptedSeq;
    const prevHash = typeof replayCheck.lastAcceptedPayloadHash === 'string' ? replayCheck.lastAcceptedPayloadHash : '';
    const allowed = seq > prevSeq || (seq === prevSeq && prevHash !== '' && payloadHash === prevHash);
    if (!allowed) {
      return { ok: false, code: 'FEED_REPLAY_DETECTED', reason: 'replay' };
    }
  }

  return {
    ok: true,
    signed: signedMode,
    keyId,
    payloadHash,
    payload: validated.payload,
  };
}

// ── 已读/隐藏键解析与三类独立 FIFO 管理 ─────────────────────────────────────

export function parseDismissKey(rawId) {
  if (typeof rawId !== 'string' || !rawId) return null;
  if (rawId.startsWith('motd:')) {
    const rest = rawId.slice('motd:'.length);
    return ID_RE.test(rest) ? { category: 'motd', key: rawId } : null;
  }
  if (rawId.startsWith('ann:')) {
    const rest = rawId.slice('ann:'.length);
    return ID_RE.test(rest) ? { category: 'announcement', key: rawId } : null;
  }
  if (rawId.startsWith('release:')) {
    const rest = rawId.slice('release:'.length);
    return parseStrictSemver(rest) ? { category: 'release', key: rawId } : null;
  }
  return null;
}

export function normalizeDismissed(raw) {
  const out = { motd: [], announcement: [], release: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const cat of ['motd', 'announcement', 'release']) {
    const src = Array.isArray(raw[cat]) ? raw[cat] : [];
    const seen = new Set();
    const list = [];
    for (const item of src) {
      const parsed = parseDismissKey(item);
      if (!parsed || parsed.category !== cat) continue;
      if (seen.has(parsed.key)) {
        const idx = list.indexOf(parsed.key);
        if (idx >= 0) list.splice(idx, 1);
      }
      seen.add(parsed.key);
      list.push(parsed.key);
    }
    const limit = DISMISS_LIMITS[cat];
    out[cat] = list.length > limit ? list.slice(list.length - limit) : list;
  }
  return out;
}

export function applyDismissKey(currentDismissed, rawId) {
  const parsed = parseDismissKey(rawId);
  if (!parsed) return null;
  const next = normalizeDismissed(currentDismissed);
  const arr = next[parsed.category].filter((k) => k !== parsed.key);
  arr.push(parsed.key);
  const limit = DISMISS_LIMITS[parsed.category];
  next[parsed.category] = arr.length > limit ? arr.slice(arr.length - limit) : arr;
  return next;
}

export function normalizeControlFeedPrefs(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : true;
  const customUrl = typeof src.customUrl === 'string' && validateFeedUrl(src.customUrl).ok
    ? src.customUrl
    : '';
  const pk = typeof src.trustedPublicKey === 'string' ? validateTrustedPublicKey(src.trustedPublicKey) : null;
  const trustedPublicKey = pk && pk.ok ? pk.normalized : '';
  return {
    enabled,
    customUrl,
    trustedPublicKey,
    dismissed: normalizeDismissed(src.dismissed),
  };
}

export function normalizeControlFeedState(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const sourceUrlHash = typeof src.sourceUrlHash === 'string' ? src.sourceUrlHash : '';
  const pubKeyHash = typeof src.pubKeyHash === 'string' ? src.pubKeyHash : '';
  const lastAcceptedSeq = typeof src.lastAcceptedSeq === 'number' && Number.isSafeInteger(src.lastAcceptedSeq) && src.lastAcceptedSeq >= 0
    ? src.lastAcceptedSeq
    : 0;
  const lastAcceptedPayloadHash = typeof src.lastAcceptedPayloadHash === 'string' ? src.lastAcceptedPayloadHash : '';
  return {
    sourceUrlHash,
    pubKeyHash,
    lastAcceptedSeq,
    lastAcceptedPayloadHash,
  };
}

// ── 本地时区日期与摘要投影过滤纯函数 ────────────────────────────────────────

export function formatLocalDateKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function deterministicDayIndex(dateKey, length) {
  if (length <= 0) return -1;
  let h = 2166136261;
  for (let i = 0; i < dateKey.length; i += 1) {
    h ^= dateKey.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % length;
}

export function selectActiveMotd(motds, dismissedMotdKeys = [], localDateKey = formatLocalDateKey()) {
  if (!Array.isArray(motds) || motds.length === 0) return null;
  const dismissed = new Set(Array.isArray(dismissedMotdKeys) ? dismissedMotdKeys : []);

  // 1. 优先按声明顺序匹配今日精确 date 且未隐藏条目
  for (const item of motds) {
    if (!item || item.date !== localDateKey) continue;
    if (dismissed.has(`motd:${item.id}`)) continue;
    const out = { id: item.id, date: item.date, text: item.text };
    if (item.source !== undefined) out.source = item.source;
    return out;
  }

  // 2. 无精确日期匹配时，按自然日确定性规则从无 date 兜底条目中选 1 条未隐藏条目
  const fallbackPool = [];
  for (const item of motds) {
    if (!item || item.date !== undefined) continue;
    if (dismissed.has(`motd:${item.id}`)) continue;
    fallbackPool.push(item);
  }
  if (fallbackPool.length === 0) return null;
  const picked = fallbackPool[deterministicDayIndex(localDateKey, fallbackPool.length)];
  const out = { id: picked.id, text: picked.text };
  if (picked.source !== undefined) out.source = picked.source;
  return out;
}

export function selectActiveAnnouncement(announcements, dismissedAnnKeys = [], currentVersion = null, nowMs = Date.now(), { redactUrl = false } = {}) {
  if (!Array.isArray(announcements) || announcements.length === 0) return null;
  const dismissed = new Set(Array.isArray(dismissedAnnKeys) ? dismissedAnnKeys : []);
  const curVer = extractAppSemver(currentVersion);

  const eligible = [];
  announcements.forEach((item, index) => {
    if (!item) return;
    if (item.expiresAt !== undefined) {
      const expMs = parseIsoTimestampMs(item.expiresAt);
      if (expMs !== null && expMs <= nowMs) return;
    }
    if (item.minVersion !== undefined || item.maxVersion !== undefined) {
      if (!curVer) return;
      if (item.minVersion !== undefined && compareSemver(curVer, item.minVersion) < 0) return;
      if (item.maxVersion !== undefined && compareSemver(curVer, item.maxVersion) > 0) return;
    }
    if (dismissed.has(`ann:${item.id}`)) return;
    const pubMs = item.publishedAt !== undefined ? (parseIsoTimestampMs(item.publishedAt) ?? 0) : 0;
    eligible.push({ item, index, pubMs, prio: ANNOUNCEMENT_PRIORITY[item.level] || 0 });
  });

  if (eligible.length === 0) return null;
  eligible.sort((a, b) => {
    if (b.prio !== a.prio) return b.prio - a.prio;
    if (b.pubMs !== a.pubMs) return b.pubMs - a.pubMs;
    return a.index - b.index;
  });

  const best = eligible[0].item;
  const out = {
    id: best.id,
    level: best.level,
    title: best.title,
    body: best.body,
  };
  if (!redactUrl && best.url !== undefined) out.url = best.url;
  if (best.publishedAt !== undefined) out.publishedAt = best.publishedAt;
  return out;
}

export function selectActiveRelease(release, currentVersion = null, { redactUrl = false } = {}) {
  if (!release || typeof release !== 'object') return null;
  const curVer = extractAppSemver(currentVersion);
  if (!curVer) return null;
  if (!semverGt(release.version, curVer)) return null;

  const urgent = release.level === 'security'
    && typeof release.minSafeVersion === 'string'
    && semverGt(release.minSafeVersion, curVer);

  const out = {
    version: release.version,
    level: release.level,
    urgent,
    summary: release.summary,
    highlights: Array.isArray(release.highlights) ? [...release.highlights] : [],
  };
  if (release.title !== undefined) out.title = release.title;
  if (!redactUrl && release.url !== undefined) out.url = release.url;
  if (release.publishedAt !== undefined) out.publishedAt = release.publishedAt;
  if (release.minSafeVersion !== undefined) out.minSafeVersion = release.minSafeVersion;
  return out;
}
