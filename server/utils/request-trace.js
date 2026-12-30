// r333: 纯内存有界脱敏模型 API 请求诊断追踪环（零 IO、绝不落盘、仅单向依赖 node:* 与 ./upstream-errors.js）。
import {
  stripAnsi,
  redactSecrets,
  finalizeMessage,
  truncateCodePoints,
  isPlainObject,
  MESSAGE_MAX_CODEPOINTS,
} from './upstream-errors.js';

export const MAX_TRACE_ENTRIES = 100;
export const MAX_TRACE_ENTRY_BYTES = 16 * 1024;
export const MAX_ROLE_ORDER = 32;
export const MAX_TRIED_SLOTS = 20;

const SCAN_WINDOW_UNITS = 65536;
const MAX_PROVIDER_NAME_CHARS = 128;
const MAX_MODEL_CHARS = 128;
const MAX_URL_CHARS = 256;
const MAX_STOP_REASON_CHARS = 64;
const MAX_ERROR_CODE_CHARS = 64;

export const VALID_PROTOCOLS = new Set(['openai', 'anthropic', 'gemini']);
export const VALID_TRANSPORTS = new Set(['openai_chat', 'ollama_native', 'anthropic_messages', 'gemini_native']);
export const VALID_STATUSES = new Set(['ok', 'error', 'aborted']);
const VALID_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const VALID_TOOL_CHOICE_TYPES = new Set(['auto', 'any', 'none', 'tool', 'other']);
const STOP_REASON_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ERROR_CODE_RE = /^[a-z0-9_.-]{1,64}$/;

// 剥除剩余 ASCII C0/DEL/C1 控制符、零宽符与 Unicode 双向控制符（换行/制表已在 Step 2 归一为空格）
const REMAINING_CONTROL_BIDI_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

const COOKIE_KEY_PATTERN = '(?:set-)?cookie';
const AUTH_KEY_PATTERN = '(?:proxy-)?authorization';
const EXT_SECRET_KEY_PATTERN = [
  'x-api-key',
  'x-goog-api-key',
  'x-auth-token',
  'api[_-]?key',
  'auth[_-]?token',
  'access[_-]?token',
  'api[_-]?secret',
  'client[_-]?secret',
  'refresh[_-]?token',
  'session[_-]?token',
  'secret[_-]?key',
  'private[_-]?key',
  'signature',
].join('|');

// 嵌套转义 JSON 值体（单字符原子无内部量词，固定 4k 反斜杠 / 3反斜杠+引号 / 1~3反斜杠+非引号非反斜杠，严格线性 O(N) 防 ReDoS）
const ESC_QUOTED_BODY = '(?:[^"\\\\\\r\\n]|\\\\\\\\\\\\\\\\|\\\\\\\\\\\\"|\\\\{1,3}[^"\\\\\\r\\n])+';
// 尾部优先匹配标准闭合 \"，再兼容偶反斜杠+裸引号、跨行 \r/\n 零宽止步与外层 JSON 裸引号截断（零裸引号增殖、跨行零泄露）
const ESC_QUOTED_END = '(?:\\\\"|\\\\\\\\(?=")|\\\\{1,3}(?=\\r|\\n|$)|(?="|\\r|\\n)|$)';

// 三形态引号凭据匹配构造器：双引号 / 单引号 / 嵌套转义 JSON 引号（无 4096 长度截断盲区，线性 O(N) 防 ReDoS，尾部兜底截断残片）
function buildQuotedMatchers(keyPattern) {
  return {
    dq: new RegExp(`("?(?:${keyPattern})"?\\s*[:=]\\s*)"(?:[^"\\\\\\r\\n]|\\\\.)+(?:"|$)`, 'gi'),
    sq: new RegExp(`('?(?:${keyPattern})'?\\s*[:=]\\s*)'(?:[^'\\\\\\r\\n]|\\\\.)+(?:'|$)`, 'gi'),
    esc: new RegExp(`(\\\\"(?:${keyPattern})\\\\"\\s*[:=]\\s*)\\\\"${ESC_QUOTED_BODY}${ESC_QUOTED_END}`, 'gi'),
  };
}

// 仅匹配带引号键名的 JSON/对象字段（避免裸 HTTP 头 `Set-Cookie: "sid=s1"; sessionid=...` 被首段引号截停）
function buildQuotedKeyMatchers(keyPattern) {
  return {
    dq: new RegExp(`("(?:${keyPattern})"\\s*[:=]\\s*)"(?:[^"\\\\\\r\\n]|\\\\.)+(?:"|$)`, 'gi'),
    sq: new RegExp(`('(?:${keyPattern})'\\s*[:=]\\s*)'(?:[^'\\\\\\r\\n]|\\\\.)+(?:'|$)`, 'gi'),
    esc: new RegExp(`(\\\\"(?:${keyPattern})\\\\"\\s*[:=]\\s*)\\\\"${ESC_QUOTED_BODY}${ESC_QUOTED_END}`, 'gi'),
  };
}

const COOKIE_QUOTED_KEY = buildQuotedKeyMatchers(COOKIE_KEY_PATTERN);
// 裸键且整个引号值后紧跟闭合界符（非 `;` 后跟后续 Cookie 键值对）
const COOKIE_QUOTED_SINGLE_DQ = /(\b(?:set-)?cookie\s*[:=]\s*)"(?:[^"\\\r\n]|\\.)+(?:"(?=\s*(?:[,}\]\r\n]|$))|$)/gi;
const COOKIE_QUOTED_SINGLE_SQ = /(\b(?:set-)?cookie\s*[:=]\s*)'(?:[^'\\\r\n]|\\.)+(?:'(?=\s*(?:[,}\]\r\n]|$))|$)/gi;
const AUTH_QUOTED = buildQuotedMatchers(AUTH_KEY_PATTERN);
const EXT_SECRET_QUOTED = buildQuotedMatchers(EXT_SECRET_KEY_PATTERN);
const ALL_SECRET_HEADER_PATTERN = `${AUTH_KEY_PATTERN}|${EXT_SECRET_KEY_PATTERN}`;
const QUOTED_OR_PLAIN_PARAM_VAL = '(?:"(?:[^"\\\\\\r\\n]|\\\\.)*(?:"|$)|\'(?:[^\'\\\\\\r\\n]|\\\\.)*(?:\'|$)|[^\\s,;\\\'"}\\]]+)';

// 行级 Cookie 与多参数认证头（AWS4 / Digest / OAuth 等，在换行转空格前整行清洗，不因首段引号截停、不误吞下一行）
const COOKIE_LINE_PLAIN_RE = /((?:^|[\r\n\s{,;])(?:set-)?cookie\s*[:=]\s*)(?!\[REDACTED\])[^\r\n}\]]+/gi;
const AUTH_MULTI_PARAM_LINE_RE = /((?:^|[\r\n\s{,;])(?:proxy-)?authorization\s*[:=]\s*)(?!\[REDACTED\])(?:AWS4-[A-Za-z0-9_-]+|Digest|OAuth|HOBA|Mutual|SCRAM-[A-Za-z0-9_-]+|NTLM|Negotiate)\s+[^\r\n}\]]+/gi;

// Step 4 通用凭据正则集合（全部严格线性 O(N)，零 ReDoS）
const URL_EMBEDDED_CREDS_RE = /(https?:\/\/)[^/\s"'@:]+:[^/\s"'@]+@/gi;
const URL_ENCODED_EMBEDDED_CREDS_RE = /(https?%3A%2F%2F)(?:[^%\s"'@:]|%(?!2[Ff]|3[Aa]|40))+(?:%3A|:)(?:[^%\s"'@]|%(?!2[Ff]|40))+(?:%40|@)/gi;
const URL_QUERY_SECRET_RE = /([?&](?:key|api[_-]?key|token|access[_-]?token|auth|secret|password|sig|signature)=)[^&\s#"']+/gi;
// 放开编码引号 %22/%27 包裹值，停在真实查询/行分隔符（&/#/%26/%23/%20/%0A/%0D）
const URL_ENCODED_QUERY_SECRET_RE = /((?:%3F|%26|[?&])(?:key|api[_-]?key|token|access[_-]?token|auth|secret|password|sig|signature)(?:%3D|=))(?:[^%\s&#"']|%(?!(?:26|23|20|0[aAdD])))+/gi;
// 显式边界前缀（行首、非词字符或百分号编码分隔符 %09/%0A/%0D/%20/%22/%26/%27/%2C/%3A/%3B/%3D/%3F/%5B/%7B），避免紧贴编码分隔符时 \b 失效且不误伤词内子串
const URL_ENC_PREFIX = '(^|[^A-Za-z0-9_-]|%(?:0[9aAdD]|20|22|26|27|2[Cc]|3[AaBbDdFf]|5[Bb]|7[Bb]))';
const URL_ENCODED_COOKIE_RE = new RegExp(
  `${URL_ENC_PREFIX}((?:set-)?cookie%3A)(?:[^%\\s&#"']|%(?!(?:26|23|0[aAdD])))+`,
  'gi',
);
const URL_ENCODED_HEADER_SECRET_RE = new RegExp(
  `${URL_ENC_PREFIX}((?:${ALL_SECRET_HEADER_PATTERN})%3A(?:%20|\\+)*)(?:[A-Za-z][A-Za-z0-9._-]{0,31}(?:%20|\\+)+)?(?:[^%\\s&#"']|%(?!(?:26|23|0[aAdD]|20[A-Za-z][A-Za-z0-9_.-]{0,31}%3[Aa])))+`,
  'gi',
);
const URL_ENCODED_SCHEME_RE = new RegExp(
  `${URL_ENC_PREFIX}(?:Bearer|Basic)(?:%20|\\+)+(?:%(?!(?:26|23|20|0[aAdD]))[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=-]){6,}`,
  'gi',
);
const COOKIE_FALLBACK_PLAIN_RE = /(\b(?:set-)?cookie\s*[:=]\s*)(?!\[REDACTED\])[^}\]]+/gi;
const AUTH_MULTI_PARAM_FALLBACK_RE = new RegExp(
  `(\\b(?:proxy-)?authorization\\s*[:=]\\s*)(?!\\[REDACTED\\])(?:AWS4-[A-Za-z0-9_-]+|Digest|OAuth|HOBA|Mutual|SCRAM-[A-Za-z0-9_-]+)\\s+[A-Za-z0-9_.-]+=${QUOTED_OR_PLAIN_PARAM_VAL}(?:(?:\\s*[,;]\\s*|\\s+)[A-Za-z0-9_.-]+=${QUOTED_OR_PLAIN_PARAM_VAL})*`,
  'gi',
);
// 方案名后接引号凭据（如 Authorization: Bearer "QUOTED_TOKEN"、x-api-key: Token "QUOTED_KEY"）
const HEADER_SCHEME_QUOTED_RE = new RegExp(
  `(\\b(?:${ALL_SECRET_HEADER_PATTERN})\\s*[:=]\\s*)(?!\\[REDACTED\\])[A-Za-z][A-Za-z0-9._-]{0,31}\\s+(?:"(?:[^"\\\\\\r\\n]|\\\\.)*(?:"|$)|'(?:[^'\\\\\\r\\n]|\\\\.)*(?:'|$)|\\\\"${ESC_QUOTED_BODY}${ESC_QUOTED_END})`,
  'gi',
);
// 方案名后接 k=v 参数（逗号 / 分号 / 空格分隔多参数头全覆盖，严格线性 O(N)）
const HEADER_SCHEME_KV_RE = new RegExp(
  `(\\b(?:${ALL_SECRET_HEADER_PATTERN})\\s*[:=]\\s*)(?!\\[REDACTED\\])[A-Za-z][A-Za-z0-9._-]{0,31}\\s+[A-Za-z0-9_.-]+=${QUOTED_OR_PLAIN_PARAM_VAL}(?:(?:\\s*[,;]\\s*|\\s+)[A-Za-z0-9_.-]+=${QUOTED_OR_PLAIN_PARAM_VAL})*`,
  'gi',
);
// 明文 Authorization / 敏感键值：仅排除下一词是独立头名 `NextHeader: `（冒号后须接空白/行尾）或容器起始符，彻底支持 `user:pass`/`ak:sk` 冒号凭据
const AUTH_PLAIN_RE = /(\b(?:proxy-)?authorization\s*[:=]\s*)(?!\[REDACTED\]|["']|\\")(?:[A-Za-z][A-Za-z0-9._-]{0,31}\s+(?![{"'\[]|[A-Za-z][A-Za-z0-9_.-]{0,31}:(?:\s|$)))?[^\s,;'"}\]]+/gi;
const EXT_SECRET_PLAIN_RE = new RegExp(
  `(\\b(?:${EXT_SECRET_KEY_PATTERN})\\s*[:=]\\s*)(?!\\[REDACTED\\]|["']|\\\\")(?:[A-Za-z][A-Za-z0-9._-]{0,31}\\s+(?![{"'\\[]|[A-Za-z][A-Za-z0-9_.-]{0,31}:(?:\\s|$)))?[^\\s,;'"}\\]]+`,
  'gi',
);
const STANDALONE_SCHEME_RE = /\b(?:Bearer|Basic)\s+(?:"(?:[^"\\\r\n]|\\.)+(?:"|$)|'(?:[^'\\\r\n]|\\.)+(?:'|$)|[A-Za-z0-9_.-]+=[^\s,;'"}\]]+|[A-Za-z0-9._~+/=-]+(?::[A-Za-z0-9._~+/=-]+)+|[A-Za-z0-9._~+/=-]{6,})/gi;
const KNOWN_KEY_PREFIX_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|tp-[A-Za-z0-9_-]{8,}|pk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16})\b/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

// 双出口仅复检自由/外部文本字段，绝不误伤固定白名单枚举
const FREE_TEXT_FIELDS = [
  'providerName',
  'upstreamUrl',
  'requestedModel',
  'effectiveModel',
  'stopReason',
  'errorCategory',
  'errorSubKind',
  'errorSummary',
];

function boundedScanWindow(str) {
  if (str.length <= SCAN_WINDOW_UNITS) return str;
  const last = str.charCodeAt(SCAN_WINDOW_UNITS - 1);
  return str.slice(0, last >= 0xd800 && last <= 0xdbff ? SCAN_WINDOW_UNITS - 1 : SCAN_WINDOW_UNITS);
}

function applyQuotedRedaction(s, matchers) {
  return s
    .replace(matchers.dq, '$1"[REDACTED]"')
    .replace(matchers.sq, "$1'[REDACTED]'")
    .replace(matchers.esc, '$1\\"[REDACTED]\\"');
}

// r376: 隔离转发路径令牌脱敏正则（保守策略：覆盖 /、\/、%2F、%252F 及大小写 P/p，排除 ] 与 } 防吞掉 JSON 闭合符）
const PROXY_PATH_TOKEN_REDACT_RE = /(?:\/|\\\/|%2[Ff]|%252[Ff])[Pp](?:\/|\\\/|%2[Ff]|%252[Ff])[^/?#\s"'<>),;\]\}]+/g;

export function redactGenericCredentials(input) {
  let s = String(input ?? '');
  if (!s) return s;
  s = s.replace(PROXY_PATH_TOKEN_REDACT_RE, '/p/[REDACTED]');
  s = s.replace(URL_EMBEDDED_CREDS_RE, '$1[REDACTED]@');
  s = s.replace(URL_ENCODED_EMBEDDED_CREDS_RE, '$1[REDACTED]@');
  s = s.replace(URL_QUERY_SECRET_RE, '$1[REDACTED]');
  s = s.replace(URL_ENCODED_QUERY_SECRET_RE, '$1[REDACTED]');
  s = s.replace(URL_ENCODED_COOKIE_RE, '$1$2[REDACTED]');
  s = s.replace(URL_ENCODED_HEADER_SECRET_RE, '$1$2[REDACTED]');
  s = s.replace(URL_ENCODED_SCHEME_RE, '$1[REDACTED]');
  s = applyQuotedRedaction(s, COOKIE_QUOTED_KEY);
  s = s.replace(COOKIE_QUOTED_SINGLE_DQ, '$1"[REDACTED]"');
  s = s.replace(COOKIE_QUOTED_SINGLE_SQ, "$1'[REDACTED]'");
  s = s.replace(COOKIE_FALLBACK_PLAIN_RE, '$1[REDACTED]');
  s = applyQuotedRedaction(s, AUTH_QUOTED);
  s = applyQuotedRedaction(s, EXT_SECRET_QUOTED);
  s = s.replace(AUTH_MULTI_PARAM_FALLBACK_RE, '$1[REDACTED]');
  s = s.replace(HEADER_SCHEME_QUOTED_RE, '$1[REDACTED]');
  s = s.replace(HEADER_SCHEME_KV_RE, '$1[REDACTED]');
  s = s.replace(AUTH_PLAIN_RE, '$1[REDACTED]');
  s = s.replace(EXT_SECRET_PLAIN_RE, '$1[REDACTED]');
  s = s.replace(STANDALONE_SCHEME_RE, '[REDACTED]');
  s = s.replace(KNOWN_KEY_PREFIX_RE, '[REDACTED]');
  s = s.replace(JWT_RE, '[REDACTED]');
  return s;
}

/**
 * 固定 4 步净化流水线：
 * 1. 剥完整 ANSI 转义序列；
 * 2. 行级 Cookie/Set-Cookie 与多参数认证头（AWS4/Digest/OAuth 等）先脱敏，再将换行/制表规范化为单个空格（保留词边界 \b）；
 * 3. 剥其余控制符与 Unicode 双向控制符；
 * 4. 全池密钥脱敏（r255 4 阶段）+ 完整通用凭据正则二轮扫描。
 */
export function sanitizeSensitiveText(raw, secrets = []) {
  if (raw === null || raw === undefined) return '';
  let s = boundedScanWindow(String(raw));
  if (!s) return '';

  // Step 1: 剥 ANSI
  s = stripAnsi(s);

  // Step 2: 原始换行边界上先行脱敏 JSON 引号键 Cookie、裸行 Cookie/Set-Cookie 与多参数认证头，随后换行/制表归一为空格
  s = applyQuotedRedaction(s, COOKIE_QUOTED_KEY);
  s = s.replace(COOKIE_LINE_PLAIN_RE, '$1[REDACTED]');
  s = s.replace(AUTH_MULTI_PARAM_LINE_RE, '$1[REDACTED]');
  s = s.replace(/\r\n|\r|\n|\t/g, ' ');

  // Step 3: 剥其余控制符与 bidi
  s = s.replace(REMAINING_CONTROL_BIDI_RE, '');

  // Step 4: 全池密钥脱敏 + 扩展通用凭据正则二轮扫描
  if (secrets && (Array.isArray(secrets) ? secrets.length > 0 : true)) {
    s = redactSecrets(s, secrets);
  }
  s = redactGenericCredentials(s);
  return s;
}

export function sanitizeUrlField(rawUrl, secrets = []) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '[invalid-url]';
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return '[invalid-url]';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '[invalid-url]';
  }
  const clean = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  const sanitized = sanitizeSensitiveText(clean, secrets).trim();
  if (!sanitized) return '[invalid-url]';
  return truncateCodePoints(sanitized, MAX_URL_CHARS);
}

function sanitizeShortText(raw, secrets, maxChars, { nullIfEmpty = true } = {}) {
  if (raw === null || raw === undefined) return nullIfEmpty ? null : '';
  const cleaned = sanitizeSensitiveText(String(raw), secrets).trim();
  if (!cleaned) return nullIfEmpty ? null : '';
  return truncateCodePoints(cleaned, maxChars);
}

function sanitizeStopReason(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = stripAnsi(raw)
    .replace(/\r\n|\r|\n|\t/g, '')
    .replace(REMAINING_CONTROL_BIDI_RE, '')
    .replace(/[^A-Za-z0-9_.:-]/g, '');
  if (!cleaned) return null;
  const bounded = cleaned.slice(0, MAX_STOP_REASON_CHARS);
  return STOP_REASON_RE.test(bounded) ? bounded : null;
}

function sanitizeErrorCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  return ERROR_CODE_RE.test(cleaned) ? cleaned.slice(0, MAX_ERROR_CODE_CHARS) : null;
}

export function sanitizeErrorSummary(rawMessage, secrets = []) {
  if (rawMessage === null || rawMessage === undefined) return null;
  const text = String(rawMessage);
  if (!text.trim()) return null;
  // 严格先脱敏后截断再复检，防止截断切碎闭合引号/JWT 导致漏脱敏
  const step1 = sanitizeSensitiveText(text, secrets);
  const step2 = finalizeMessage(step1, secrets);
  const step3 = sanitizeSensitiveText(step2, secrets).trim();
  if (!step3) return null;
  return truncateCodePoints(step3, MESSAGE_MAX_CODEPOINTS);
}

function toNonNegIntOrNull(v) {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function whitelistEffort(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return VALID_EFFORTS.has(v) ? v : null;
}

export function emptySafeSkeleton(bodyBytes = 0) {
  return {
    stream: false,
    messageCount: 0,
    roleCounts: { user: 0, assistant: 0, other: 0 },
    roleOrder: [],
    roleOrderTruncated: false,
    hasSystem: false,
    systemCharCount: 0,
    toolCount: 0,
    hasToolChoice: false,
    toolChoiceType: null,
    maxTokens: null,
    thinking: {
      enabled: false,
      mode: 'unset',
      budgetTokens: null,
      effort: null,
    },
    hasImages: false,
    imageCount: 0,
    hasDocuments: false,
    documentCount: 0,
    bodyBytes: toNonNegIntOrNull(bodyBytes) ?? 0,
  };
}

function countMediaInBlocks(blocks, counters) {
  if (!Array.isArray(blocks)) return;
  for (const blk of blocks) {
    if (!isPlainObject(blk)) continue;
    if (blk.type === 'image' || blk.type === 'image_url') {
      counters.imageCount += 1;
    } else if (blk.type === 'document') {
      counters.documentCount += 1;
    } else if (blk.type === 'tool_result' && Array.isArray(blk.content)) {
      countMediaInBlocks(blk.content, counters);
    }
  }
}

/**
 * 同步提取请求体结构骨架（绝不保存任何正文、系统提示词、工具描述/入参或 base64 数据）。
 * 调用后立即丢弃对原始 requestBody 的全部引用。
 */
export function extractRequestSkeleton(body, bodyBytes = 0) {
  const skel = emptySafeSkeleton(bodyBytes);
  if (!isPlainObject(body)) return skel;

  skel.stream = body.stream === true;

  // messages 角色统计与嵌套媒体计数
  if (Array.isArray(body.messages)) {
    const msgs = body.messages;
    skel.messageCount = msgs.length;
    const roleSeq = [];
    const mediaCounters = { imageCount: 0, documentCount: 0 };
    for (const m of msgs) {
      const r = typeof m?.role === 'string' ? m.role.trim().toLowerCase() : '';
      if (r === 'user') {
        skel.roleCounts.user += 1;
        roleSeq.push('user');
      } else if (r === 'assistant') {
        skel.roleCounts.assistant += 1;
        roleSeq.push('assistant');
      } else if (r === 'system') {
        skel.roleCounts.other += 1;
        roleSeq.push('system');
      } else if (r === 'tool') {
        skel.roleCounts.other += 1;
        roleSeq.push('tool');
      } else {
        skel.roleCounts.other += 1;
        roleSeq.push('other');
      }
      if (Array.isArray(m?.content)) {
        countMediaInBlocks(m.content, mediaCounters);
      }
    }
    if (roleSeq.length > MAX_ROLE_ORDER) {
      skel.roleOrder = roleSeq.slice(roleSeq.length - MAX_ROLE_ORDER);
      skel.roleOrderTruncated = true;
    } else {
      skel.roleOrder = roleSeq;
      skel.roleOrderTruncated = false;
    }
    skel.imageCount = mediaCounters.imageCount;
    skel.hasImages = mediaCounters.imageCount > 0;
    skel.documentCount = mediaCounters.documentCount;
    skel.hasDocuments = mediaCounters.documentCount > 0;
  }

  // system 长度统计（兼容字符串与文本块数组，零正文留存）
  if (typeof body.system === 'string') {
    if (body.system.length > 0) {
      skel.hasSystem = true;
      skel.systemCharCount = body.system.length;
    }
  } else if (Array.isArray(body.system)) {
    let chars = 0;
    for (const blk of body.system) {
      if (typeof blk === 'string') chars += blk.length;
      else if (isPlainObject(blk) && typeof blk.text === 'string') chars += blk.text.length;
    }
    if (chars > 0 || body.system.length > 0) {
      skel.hasSystem = body.system.length > 0;
      skel.systemCharCount = chars;
    }
  }

  // tools 与 tool_choice
  if (Array.isArray(body.tools)) {
    skel.toolCount = body.tools.length;
  }
  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    skel.hasToolChoice = true;
    let rawChoice = null;
    if (typeof body.tool_choice === 'string') rawChoice = body.tool_choice.trim().toLowerCase();
    else if (isPlainObject(body.tool_choice) && typeof body.tool_choice.type === 'string') {
      rawChoice = body.tool_choice.type.trim().toLowerCase();
    }
    if (rawChoice && VALID_TOOL_CHOICE_TYPES.has(rawChoice)) {
      skel.toolChoiceType = rawChoice;
    } else {
      skel.toolChoiceType = 'other';
    }
  }

  skel.maxTokens = toNonNegIntOrNull(body.max_tokens ?? body.max_completion_tokens);

  // thinking.enabled 精确真值表
  const rawThinking = isPlainObject(body.thinking) ? body.thinking : null;
  const rawThinkingType = typeof rawThinking?.type === 'string' ? rawThinking.type.trim().toLowerCase() : null;
  const effort = whitelistEffort(
    body.effort ?? body.reasoning_effort ?? rawThinking?.effort ?? body.output_config?.effort ?? null,
  );
  const budgetTokens = toNonNegIntOrNull(rawThinking?.budget_tokens);

  let mode = 'unset';
  let enabled = false;
  if (rawThinkingType === 'disabled' || effort === 'none') {
    mode = 'disabled';
    enabled = false;
  } else if (rawThinkingType === 'enabled') {
    mode = 'enabled';
    enabled = true;
  } else if (rawThinkingType === 'adaptive') {
    mode = 'adaptive';
    enabled = true;
  } else if (effort !== null) {
    mode = 'unset';
    enabled = true;
  } else {
    mode = 'unset';
    enabled = false;
  }

  skel.thinking = {
    enabled,
    mode,
    budgetTokens,
    effort,
  };

  return skel;
}

export function normalizeTraceUsage(rawUsage) {
  if (!isPlainObject(rawUsage)) return null;
  const inputTokens = toNonNegIntOrNull(rawUsage.inputTokens);
  const outputTokens = toNonNegIntOrNull(rawUsage.outputTokens);
  const cacheReadTokens = toNonNegIntOrNull(rawUsage.cacheReadTokens);
  const cacheCreationTokens = toNonNegIntOrNull(rawUsage.cacheCreationTokens);
  if (
    inputTokens === null
    && outputTokens === null
    && cacheReadTokens === null
    && cacheCreationTokens === null
  ) {
    return null;
  }
  let cacheHitRatio = null;
  if (cacheReadTokens !== null) {
    const totalInput = (inputTokens ?? 0) + cacheReadTokens + (cacheCreationTokens ?? 0);
    if (totalInput > 0) {
      cacheHitRatio = Number((cacheReadTokens / totalInput).toFixed(4));
    }
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheHitRatio,
  };
}

function buildMinimalSafeSkeleton(record) {
  const safeProtocol = VALID_PROTOCOLS.has(record.protocol) ? record.protocol : 'openai';
  const safeTransport = VALID_TRANSPORTS.has(record.transport) ? record.transport : 'openai_chat';
  const safeStatus = VALID_STATUSES.has(record.status) ? record.status : 'error';
  return {
    id: record.id,
    seq: record.seq,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    protocol: safeProtocol,
    transport: safeTransport,
    providerName: '',
    upstreamUrl: '[truncated]',
    requestedModel: null,
    effectiveModel: null,
    status: safeStatus,
    httpStatus: Number.isInteger(record.httpStatus) ? record.httpStatus : null,
    headersMs: toNonNegIntOrNull(record.headersMs),
    ttfbMs: toNonNegIntOrNull(record.ttfbMs),
    durationMs: toNonNegIntOrNull(record.durationMs) ?? 0,
    stopReason: null,
    usage: null,
    keyFailover: {
      attempts: toNonNegIntOrNull(record.keyFailover?.attempts) ?? 0,
      switchedCount: toNonNegIntOrNull(record.keyFailover?.switchedCount) ?? 0,
      finalSlot: typeof record.keyFailover?.finalSlot === 'string' ? record.keyFailover.finalSlot : null,
      triedSlots: [],
    },
    errorCategory: safeStatus === 'error' ? sanitizeErrorCode(record.errorCategory) : null,
    errorSubKind: null,
    errorSummary: safeStatus === 'error' ? '[truncated]' : null,
    requestSkeleton: emptySafeSkeleton(record.requestSkeleton?.bodyBytes ?? 0),
    truncated: true,
  };
}

function jsonUtf8Bytes(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

/**
 * 单条追踪记录 UTF-8 硬字节上限守卫（默认 16,384 字节）。
 * 4 级确定性裁剪 + 末尾硬字节断言回落最小安全骨架。
 */
export function enforceEntryByteLimit(record, maxBytes = MAX_TRACE_ENTRY_BYTES) {
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_TRACE_ENTRY_BYTES;
  if (jsonUtf8Bytes(record) <= limit) return record;

  const out = structuredClone(record);
  out.truncated = true;

  // 级别 1：裁剪 errorSummary 至 200 码点
  if (typeof out.errorSummary === 'string' && out.errorSummary.length > 0) {
    out.errorSummary = truncateCodePoints(out.errorSummary, 200);
    if (jsonUtf8Bytes(out) <= limit) return out;
  }

  // 级别 2：清空 roleOrder 并标截断
  if (out.requestSkeleton && Array.isArray(out.requestSkeleton.roleOrder) && out.requestSkeleton.roleOrder.length > 0) {
    out.requestSkeleton.roleOrder = [];
    out.requestSkeleton.roleOrderTruncated = true;
    if (jsonUtf8Bytes(out) <= limit) return out;
  }

  // 级别 3：裁剪 URL / providerName / 模型名
  if (typeof out.upstreamUrl === 'string') out.upstreamUrl = truncateCodePoints(out.upstreamUrl, 96);
  if (typeof out.providerName === 'string') out.providerName = truncateCodePoints(out.providerName, 48);
  if (typeof out.requestedModel === 'string') out.requestedModel = truncateCodePoints(out.requestedModel, 64);
  if (typeof out.effectiveModel === 'string') out.effectiveModel = truncateCodePoints(out.effectiveModel, 64);
  if (jsonUtf8Bytes(out) <= limit) return out;

  // 级别 4：压缩 errorSummary 与 triedSlots
  if (out.status === 'error' && out.errorSummary !== null) {
    out.errorSummary = '[truncated]';
  }
  if (out.keyFailover && Array.isArray(out.keyFailover.triedSlots)) {
    out.keyFailover.triedSlots = out.keyFailover.triedSlots.slice(0, 4);
  }
  if (jsonUtf8Bytes(out) <= limit) return out;

  // 末尾硬断言：仍超限时回落最小安全骨架
  const minimal = buildMinimalSafeSkeleton(out);
  return minimal;
}

/**
 * 双出口复检：仅对 8 个自由/外部文本字段做全池密钥 + 通用凭据复检（绝不误伤固定白名单枚举），
 * 并在替换后再次过 enforceEntryByteLimit 确保绝不突破 maxEntryBytes。
 * enumSecrets 可选：当提供时，对 stopReason / errorCategory / errorSubKind 仅用真实密钥（排除短 slot.label 备注），
 * 防止如 `turn`/`rate`/`main` 等用户备注误伤标准枚举值 `end_turn` / `rate_limited`，同时自由文本仍全量脱敏备注。
 */
export function sanitizeRecordForOutput(
  record,
  activeSecrets = [],
  maxEntryBytes = MAX_TRACE_ENTRY_BYTES,
  { enumSecrets = activeSecrets } = {},
) {
  const out = structuredClone(record);
  for (const field of FREE_TEXT_FIELDS) {
    const val = out[field];
    if (typeof val !== 'string' || val.length === 0) continue;
    if (field === 'stopReason') {
      const checked = sanitizeSensitiveText(val, enumSecrets);
      out.stopReason = checked !== val ? null : sanitizeStopReason(checked);
    } else if (field === 'errorCategory' || field === 'errorSubKind') {
      const checked = sanitizeSensitiveText(val, enumSecrets);
      out[field] = checked !== val ? null : sanitizeErrorCode(checked);
    } else if (field === 'errorSummary') {
      out.errorSummary = sanitizeErrorSummary(val, activeSecrets);
    } else if (field === 'upstreamUrl') {
      out.upstreamUrl = val === '[invalid-url]' || val === '[truncated]'
        ? val
        : truncateCodePoints(sanitizeSensitiveText(val, activeSecrets), MAX_URL_CHARS);
    } else {
      const maxLen = field === 'providerName' ? MAX_PROVIDER_NAME_CHARS : MAX_MODEL_CHARS;
      out[field] = truncateCodePoints(sanitizeSensitiveText(val, activeSecrets), maxLen);
    }
  }
  return enforceEntryByteLimit(out, maxEntryBytes);
}

export function createRequestTraceStore({
  capacity = MAX_TRACE_ENTRIES,
  maxEntryBytes = MAX_TRACE_ENTRY_BYTES,
} = {}) {
  const cap = Number.isInteger(capacity) && capacity > 0 ? capacity : MAX_TRACE_ENTRIES;
  const maxBytes = Number.isInteger(maxEntryBytes) && maxEntryBytes > 0 ? maxEntryBytes : MAX_TRACE_ENTRY_BYTES;
  const entries = [];
  let seqCounter = 0;
  const secretProviders = new Map();

  function registerSecretProvider(scope, getterFn, { kind = 'secret' } = {}) {
    if (typeof scope !== 'string' || !scope) return;
    if (typeof getterFn !== 'function') {
      secretProviders.delete(scope);
      return;
    }
    secretProviders.set(scope, { getter: getterFn, kind: kind === 'label' ? 'label' : 'secret' });
  }

  function getActiveSecrets(extraSecrets = [], { includeLabels = true } = {}) {
    const set = new Set();
    const add = (val) => {
      if (typeof val === 'string' && val.length >= 4) set.add(val);
    };
    if (Array.isArray(extraSecrets)) {
      for (const s of extraSecrets) add(s);
    } else {
      add(extraSecrets);
    }
    for (const provider of secretProviders.values()) {
      if (!includeLabels && provider.kind === 'label') continue;
      try {
        const list = provider.getter();
        if (Array.isArray(list)) {
          for (const s of list) add(s);
        }
      } catch { /* 忽略单个回调异常，不阻断脱敏 */ }
    }
    return Array.from(set);
  }

  function pushRecord(record) {
    const bounded = enforceEntryByteLimit(record, maxBytes);
    entries.push(bounded);
    while (entries.length > cap) {
      entries.shift();
    }
    return bounded;
  }

  /**
   * 发起单次模型请求追踪句柄。
   * 入口同步提取 requestSkeleton 后立即丢弃对原始 requestBody 的一切引用，杜绝大对象滞留内存。
   */
  function beginRequestTrace({
    protocol,
    transport,
    providerName = '',
    upstreamUrl = '',
    requestedModel = null,
    effectiveModel = null,
    requestBody = null,
    bodyBytes = 0,
    startedAt = Date.now(),
    secrets = [],
  } = {}) {
    const safeProtocol = VALID_PROTOCOLS.has(protocol) ? protocol : 'openai';
    let currentTransport = VALID_TRANSPORTS.has(transport) ? transport : 'openai_chat';
    // 同步提取骨架后立刻不再引用 requestBody
    const skeleton = extractRequestSkeleton(requestBody, bodyBytes);
    const localSecretSet = new Set();
    const addLocalSecrets = (list) => {
      if (!list) return;
      if (Array.isArray(list)) {
        for (const s of list) if (typeof s === 'string' && s.length >= 4) localSecretSet.add(s);
      } else if (typeof list === 'string' && list.length >= 4) {
        localSecretSet.add(list);
      }
    };
    addLocalSecrets(secrets);

    let currentProviderName = providerName;
    let currentUpstreamUrl = upstreamUrl;
    let currentRequestedModel = requestedModel;
    let currentEffectiveModel = effectiveModel;
    let headersMs = null;
    let ttfbMs = null;
    let attempts = 0;
    let switchedCount = 0;
    let lastValidSlot = null;
    let finalSlot = null;
    const triedSlots = [];
    const triedSlotSet = new Set();
    let committed = false;

    const elapsedMs = (nowMs = Date.now()) => Math.max(0, Math.floor(nowMs - startedAt));

    return {
      addSecrets(more) {
        addLocalSecrets(more);
      },
      setMeta({ transport: nextT, providerName: nextP, upstreamUrl: nextU, requestedModel: nextReqM, effectiveModel: nextEffM } = {}) {
        if (nextT && VALID_TRANSPORTS.has(nextT)) currentTransport = nextT;
        if (nextP !== undefined) currentProviderName = nextP;
        if (nextU !== undefined) currentUpstreamUrl = nextU;
        if (nextReqM !== undefined) currentRequestedModel = nextReqM;
        if (nextEffM !== undefined) currentEffectiveModel = nextEffM;
      },
      setSkeletonFromBody(parsedBody, rawBytes) {
        const nextSkel = extractRequestSkeleton(parsedBody, rawBytes ?? skeleton.bodyBytes);
        Object.assign(skeleton, nextSkel);
      },
      recordAttempt({ slotIndex = null, hasKey = false, upstreamUrl: attemptUrl, transport: attemptTransport } = {}) {
        attempts += 1;
        if (attemptUrl !== undefined) currentUpstreamUrl = attemptUrl;
        if (attemptTransport && VALID_TRANSPORTS.has(attemptTransport)) currentTransport = attemptTransport;
        if (hasKey && Number.isInteger(slotIndex) && slotIndex >= 0) {
          const slotTag = `slot#${slotIndex + 1}`;
          if (lastValidSlot !== null && lastValidSlot !== slotTag) {
            switchedCount += 1;
          }
          lastValidSlot = slotTag;
          finalSlot = slotTag;
          if (!triedSlotSet.has(slotTag) && triedSlots.length < MAX_TRIED_SLOTS) {
            triedSlotSet.add(slotTag);
            triedSlots.push(slotTag);
          }
        }
      },
      markHeaders(nowMs = Date.now()) {
        headersMs = elapsedMs(nowMs);
      },
      markFirstContent(nowMs = Date.now()) {
        if (ttfbMs === null) {
          ttfbMs = elapsedMs(nowMs);
          if (headersMs === null) headersMs = ttfbMs;
        }
      },
      isCommitted() {
        return committed;
      },
      finish({
        status = 'ok',
        httpStatus = null,
        stopReason = null,
        usage = null,
        errorCategory = null,
        errorSubKind = null,
        errorSummary = null,
        finishedAt = Date.now(),
        secrets: finishSecrets = [],
      } = {}) {
        if (committed) return null;
        committed = true;
        addLocalSecrets(finishSecrets);
        const allSecrets = getActiveSecrets(Array.from(localSecretSet));
        const safeStatus = VALID_STATUSES.has(status) ? status : 'error';
        const seq = ++seqCounter;
        const durationMs = elapsedMs(finishedAt);

        // 非流式或未记录内容分片但已收响应头：ttfbMs 回落 headersMs
        let finalTtfb = ttfbMs;
        if (finalTtfb === null && headersMs !== null) {
          finalTtfb = headersMs;
        }

        const isError = safeStatus === 'error';
        const record = {
          id: `tr_${seq}`,
          seq,
          startedAt,
          finishedAt,
          protocol: safeProtocol,
          transport: currentTransport,
          providerName: sanitizeShortText(currentProviderName, allSecrets, MAX_PROVIDER_NAME_CHARS, { nullIfEmpty: false }),
          upstreamUrl: currentUpstreamUrl ? sanitizeUrlField(currentUpstreamUrl, allSecrets) : '[invalid-url]',
          requestedModel: sanitizeShortText(currentRequestedModel, allSecrets, MAX_MODEL_CHARS, { nullIfEmpty: true }),
          effectiveModel: sanitizeShortText(currentEffectiveModel, allSecrets, MAX_MODEL_CHARS, { nullIfEmpty: true }),
          status: safeStatus,
          httpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
          headersMs,
          ttfbMs: finalTtfb,
          durationMs,
          stopReason: sanitizeStopReason(stopReason),
          usage: normalizeTraceUsage(usage),
          keyFailover: {
            attempts,
            switchedCount,
            finalSlot,
            triedSlots: [...triedSlots],
          },
          errorCategory: isError ? sanitizeErrorCode(errorCategory) : null,
          errorSubKind: isError ? sanitizeErrorCode(errorSubKind) : null,
          errorSummary: isError ? sanitizeErrorSummary(errorSummary, allSecrets) : null,
          requestSkeleton: structuredClone(skeleton),
          truncated: false,
        };
        return pushRecord(record);
      },
    };
  }

  function query({ protocol = null, status = null, limit = cap } = {}) {
    const activeSecrets = getActiveSecrets();
    const enumSecrets = getActiveSecrets([], { includeLabels: false });
    const totalStored = entries.length;
    const filtered = [];
    // 按 seq 降序（最新在前）
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i];
      if (protocol && e.protocol !== protocol) continue;
      if (status && e.status !== status) continue;
      filtered.push(e);
    }
    const filteredCount = filtered.length;
    const lim = Number.isInteger(limit) && limit >= 1 ? Math.min(limit, cap) : cap;
    const sliced = filtered.slice(0, lim).map((rec) => sanitizeRecordForOutput(rec, activeSecrets, maxBytes, { enumSecrets }));
    return {
      capacity: cap,
      totalStored,
      filteredCount,
      traces: sliced,
    };
  }

  function clear() {
    const cleared = entries.length;
    entries.length = 0;
    return cleared;
  }

  return {
    capacity: cap,
    maxEntryBytes: maxBytes,
    registerSecretProvider,
    getActiveSecrets,
    beginRequestTrace,
    query,
    clear,
  };
}

export const requestTraceStore = createRequestTraceStore();
