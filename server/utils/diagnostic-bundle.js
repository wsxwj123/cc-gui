// r349 M2: 诊断包 .json 双层脱敏、6 级结构化合法 JSON 裁剪与公网受限跨端点脱敏共用工具。
// 纯函数设计，无网络/写盘副作用，可独立白盒单测。
import { homedir } from 'node:os';
import {
  sanitizeDoctorText,
  maskHomePath,
  maskHomeInMessage,
  truncateUtf8Bytes,
} from '../services/diagnostics.js';

export const MAX_BUNDLE_BYTES = 256 * 1024;
export const MAX_BUNDLE_TRACES = 30;
export const MAX_DOCTOR_TEXT_BYTES = 16 * 1024;

// 结构化递归键名脱敏正则：覆盖 apiKey/token/secret/password/auth/cookie/credential 等敏感键
export const SENSITIVE_KEY_RE = /key|token|secret|passw|auth|cookie|credential/i;

// 显式豁免的非敏感统计与已脱敏元数据键（绝不误抹合法 Token 统计或已脱敏摘要；严禁豁免泛化键 tokens）
export const SENSITIVE_KEY_EXEMPT = Object.freeze(new Set([
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
  'totalTokens',
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'total_tokens',
  'keyPoolCount',
  'maskedKeys',
  'envKeyNames',
  'maxTokens',
  'contextTokens',
  'tokenCount',
  'hasKey',
  'hasQuotaKey',
  'keyPoolStrategy',
]));

// 禁止遍历的原型污染键
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 源头短密钥脱敏：<= 12 字符一律掩为 '***'（零明文前后缀流出），> 12 字符仅留末 4 位。
 */
export function maskShortSecret(raw) {
  if (typeof raw !== 'string') return '***';
  const s = raw.trim();
  if (!s || s.length <= 12) return '***';
  return `***${s.slice(-4)}`;
}

// 文本级敏感 KV 键名模式（覆盖 JSON 带引号键、Header、env/ini 等形态，不误伤 inputTokens 等统计键）
const TEXT_KV_KEY_PATTERN = [
  'api[_-]?key',
  'x-api-key',
  'x-auth-token',
  'access[_-]?token',
  'refresh[_-]?token',
  'session[_-]?token',
  'id[_-]?token',
  'auth[_-]?token',
  'oauth[_-]?token',
  'client[_-]?secret',
  'app[_-]?secret',
  'private[_-]?key',
  'secret[_-]?key',
  'signing[_-]?secret',
  'webhook[_-]?secret',
  'password',
  'passwd',
  'passphrase',
  'credential',
  'secret',
  'authorization',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
].join('|');

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const COOKIE_LINE_RE = /\b((?:set-)?cookie[ \t]*:[ \t]*)([^\r\n]+)/gi;
const COOKIE_QUOTED_KV_RE = /(["'](?:set-)?cookie["'][ \t]*[:=][ \t]*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi;
const COOKIE_SINGLE_QUOTED_KV_RE = /(["'](?:set-)?cookie["'][ \t]*[:=][ \t]*')([^'\\]*(?:\\.[^'\\]*)*)(')/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Token|OAuth)[ \t]+[A-Za-z0-9._~+/=-]{4,}/gi;
const QUOTED_DOUBLE_KV_RE = new RegExp(
  `((?:["'](?:${TEXT_KV_KEY_PATTERN})["']|\\b(?:${TEXT_KV_KEY_PATTERN}))[ \\t]*[:=][ \\t]*")([^"\\\\]*(?:\\\\.[^"\\\\]*)*)(")`,
  'gi',
);
const QUOTED_SINGLE_KV_RE = new RegExp(
  `((?:["'](?:${TEXT_KV_KEY_PATTERN})["']|\\b(?:${TEXT_KV_KEY_PATTERN}))[ \\t]*[:=][ \\t]*')([^'\\\\]*(?:\\\\.[^'\\\\]*)*)(')`,
  'gi',
);
const BARE_KV_RE = new RegExp(
  `((?:["'](?:${TEXT_KV_KEY_PATTERN})["']|\\b(?:${TEXT_KV_KEY_PATTERN}))[ \\t]*[:=][ \\t]*)(?!["'])([^\\s"',;}\\]\\r\\n]+)`,
  'gi',
);

// 已知前缀密钥：短密钥（如 sk-abc123 长度 <=12）同样整段掩为 '***'
const KNOWN_PREFIX_RE = /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{3,}|gh[pousr]_[A-Za-z0-9]{4,}|github_pat_[A-Za-z0-9_]{4,}|AIza[A-Za-z0-9_-]{6,}|(?:AKIA|ASIA)[0-9A-Z]{8,}|xox[baprs]-[A-Za-z0-9-]{6,}|glpat-[A-Za-z0-9_-]{6,})\b/g;
const URL_CRED_RE = /([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s:/?#@]+:[^\s/?#@]+@/gi;
const URL_QUERY_SECRET_RE = /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|key|token|secret|password|passwd|auth)=)[^&\s"'<>]+/gi;

/**
 * 第二层共享文本脱敏：
 * 覆盖多行 PEM 私钥块、整行/多值 Cookie & Set-Cookie、带引号 JSON/Header/KV 密钥、
 * JWT、Bearer/Basic/Token/OAuth、已知前缀 Key（含 <=12 短密钥）、URL 账密与家目录掩码。
 */
export function sanitizeDiagnosticText(input, { home = homedir(), platform = process.platform } = {}) {
  if (typeof input !== 'string' || !input) return '';
  let s = sanitizeDoctorText(input);
  // 1. 多行 PEM 私钥块
  s = s.replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]');
  // 2. Cookie / Set-Cookie（JSON 引号形态与整行/带日志前缀的 HTTP Header 形态）
  s = s.replace(COOKIE_QUOTED_KV_RE, '$1[REDACTED]$3');
  s = s.replace(COOKIE_SINGLE_QUOTED_KV_RE, '$1[REDACTED]$3');
  s = s.replace(COOKIE_LINE_RE, '$1[REDACTED]');
  // 3. 独立 JWT
  s = s.replace(JWT_RE, '[REDACTED_JWT]');
  // 4. URL 内嵌账密与查询参数凭证
  s = s.replace(URL_CRED_RE, '$1***@');
  s = s.replace(URL_QUERY_SECRET_RE, '$1***');
  // 5. 带引号的 JSON / KV 敏感键值对（保护已脱敏占位符）
  s = s.replace(QUOTED_DOUBLE_KV_RE, (_m, p1, val, p3) => {
    const trimmed = String(val || '').trim();
    if (!trimmed || trimmed === '[REDACTED]' || trimmed === '***') return `${p1}${trimmed || '***'}${p3}`;
    return `${p1}[REDACTED]${p3}`;
  });
  s = s.replace(QUOTED_SINGLE_KV_RE, (_m, p1, val, p3) => {
    const trimmed = String(val || '').trim();
    if (!trimmed || trimmed === '[REDACTED]' || trimmed === '***') return `${p1}${trimmed || '***'}${p3}`;
    return `${p1}[REDACTED]${p3}`;
  });
  // 6. Bearer / Basic / Token / OAuth 令牌
  s = s.replace(AUTH_SCHEME_RE, '$1 ***');
  // 7. 裸 KV 形态（如 api_key=short123 / client_secret: mypass）
  s = s.replace(BARE_KV_RE, (_m, p1, val) => {
    const trimmed = String(val || '').trim();
    if (!trimmed || trimmed === '[REDACTED]' || trimmed === '***') return `${p1}${trimmed || '***'}`;
    if (/^(?:Bearer|Basic|Token|OAuth)$/i.test(trimmed)) return `${p1}${trimmed}`;
    return `${p1}${trimmed.length <= 12 ? '***' : '[REDACTED]'}`;
  });
  // 8. 已知前缀密钥（含 <=12 短密钥）
  s = s.replace(KNOWN_PREFIX_RE, '***');
  // 9. 家目录路径掩码
  if (home) {
    s = maskHomeInMessage(s, home, platform);
  }
  return s;
}

/**
 * 第一层结构化对象递归键名脱敏：
 * - 命中 SENSITIVE_KEY_RE 且不在 SENSITIVE_KEY_EXEMPT 内的键，整值直接替换为 "[REDACTED]"；
 * - 豁免键（inputTokens/outputTokens/cacheReadTokens/cacheCreationTokens/totalTokens/keyPoolCount/maskedKeys/envKeyNames 等）保留原结构；
 * - maskedKeys 数组内所有字符串二次过 maskShortSecret 防源头漏网；
 * - 所有普通字符串叶节点同步过 sanitizeDiagnosticText + maskHomePath。
 */
export function redactStructuredSecrets(value, { home = homedir(), platform = process.platform, seen = new WeakSet(), parentKey = '' } = {}) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'number' || t === 'boolean') return value;
  if (t === 'string') {
    if (parentKey === 'maskedKeys') {
      // 已掩码形态（*** 或 ***xxxx）保持原样，未掩码字符串按源头短密钥规则掩码
      if (/^\*{3}[A-Za-z0-9_-]{0,4}$/.test(value)) return value;
      return maskShortSecret(value);
    }
    return sanitizeDiagnosticText(value, { home, platform });
  }
  if (t !== 'object') return undefined;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactStructuredSecrets(item, { home, platform, seen, parentKey }));
  }

  const out = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const v = value[key];
    if (!SENSITIVE_KEY_EXEMPT.has(key) && SENSITIVE_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    out[key] = redactStructuredSecrets(v, { home, platform, seen, parentKey: key });
  }
  return out;
}

/**
 * 公网受限态专用：脱敏 settings.json 快照（保留 env 键名、全值置 "[REDACTED]"，其余递归敏感键脱敏，并标记 redactedForTunnel: true）。
 */
export function redactSettingsForTunnel(rawSettings, { home = homedir(), platform = process.platform } = {}) {
  const src = rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings) ? rawSettings : {};
  const out = {};
  for (const key of Object.keys(src)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (key === 'env') {
      const envObj = src.env;
      if (envObj && typeof envObj === 'object' && !Array.isArray(envObj)) {
        const maskedEnv = {};
        for (const ek of Object.keys(envObj)) {
          if (FORBIDDEN_KEYS.has(ek)) continue;
          maskedEnv[ek] = '[REDACTED]';
        }
        out.env = maskedEnv;
      } else {
        out.env = {};
      }
      continue;
    }
    if (!SENSITIVE_KEY_EXEMPT.has(key) && SENSITIVE_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    out[key] = redactStructuredSecrets(src[key], { home, platform });
  }
  out.redactedForTunnel = true;
  return out;
}

/**
 * 公网受限态专用：脱敏对象中的 env 与 headers 映射（保留键名、值全置 "[REDACTED]"）。
 */
export function redactEnvAndHeadersMap(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return map;
  const out = {};
  for (const k of Object.keys(map)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = '[REDACTED]';
  }
  return out;
}

/**
 * 公网受限态专用：深度脱敏 MCP 配置返回体中的全部 env 与 headers 值（保留键名、值置 "[REDACTED]"），
 * 数组形式的 env 键名列表原样保留。
 */
export function redactMcpPayloadForTunnel(payload, { home = homedir(), platform = process.platform } = {}) {
  if (payload === null || payload === undefined) return payload;
  if (typeof payload === 'string') return sanitizeDiagnosticText(payload, { home, platform });
  if (typeof payload !== 'object') return payload;
  if (Array.isArray(payload)) {
    return payload.map((item) => redactMcpPayloadForTunnel(item, { home, platform }));
  }
  const out = {};
  for (const k of Object.keys(payload)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    const v = payload[k];
    if ((k === 'env' || k === 'headers') && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = redactEnvAndHeadersMap(v);
      continue;
    }
    if ((k === 'installPath' || k === 'path' || k === 'cwd' || k === 'target') && typeof v === 'string') {
      out[k] = maskHomePath(v, home, platform);
      continue;
    }
    if (!SENSITIVE_KEY_EXEMPT.has(k) && SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
      continue;
    }
    out[k] = redactMcpPayloadForTunnel(v, { home, platform });
  }
  return out;
}

/**
 * 公网受限态专用：对工作区列表或路径字段执行家目录掩码（~ 相对路径，防泄宿主机用户名）。
 */
export function maskProjectsForTunnel(projects, { home = homedir(), platform = process.platform } = {}) {
  if (!Array.isArray(projects)) return [];
  return projects.map((p) => {
    if (!p || typeof p !== 'object') return p;
    const next = { ...p };
    for (const field of ['path', 'displayPath', 'realPath', 'worktreeParentPath', 'mainRepoPath', 'gitRoot']) {
      if (typeof next[field] === 'string' && next[field]) {
        next[field] = maskHomePath(next[field], home, platform);
      }
    }
    return next;
  });
}

/**
 * 脱敏诊断包唯一序列化入口：enforceBundleSizeCap 与路由响应发送统一使用此函数，
 * 确保 2 空格美化缩进后的实际下发 UTF-8 字节数严格 <= 256 KiB。
 */
export function serializeDiagnosticBundle(payload) {
  return JSON.stringify(payload, null, 2);
}

function byteLen(obj) {
  return Buffer.byteLength(serializeDiagnosticBundle(obj), 'utf8');
}

function trimDoctorObject(docObj, maxTextBytes = MAX_DOCTOR_TEXT_BYTES) {
  if (!docObj || typeof docObj !== 'object' || Array.isArray(docObj)) return docObj;
  const next = { ...docObj };
  if (typeof next.rawOutput === 'string') {
    const cap = truncateUtf8Bytes(next.rawOutput, maxTextBytes);
    next.rawOutput = cap.text;
    if (cap.truncated) next.truncated = true;
  }
  if (typeof next.stderrSummary === 'string') {
    const cap = truncateUtf8Bytes(next.stderrSummary, 2048);
    next.stderrSummary = cap.text;
  }
  for (const arrKey of ['invalidSettings', 'ruleWarnings', 'warnings', 'remoteControl', 'machine']) {
    if (Array.isArray(next[arrKey]) && next[arrKey].length > 20) {
      next[arrKey] = next[arrKey].slice(0, 20);
    }
  }
  if (next.connectivity && typeof next.connectivity === 'object' && Array.isArray(next.connectivity.lines) && next.connectivity.lines.length > 10) {
    next.connectivity = { ...next.connectivity, lines: next.connectivity.lines.slice(0, 10) };
  }
  return next;
}

/**
 * 6 级结构化合法 JSON 裁剪循环（绝不对 JSON 字符串硬截字节）：
 * 保证任意极端输入（如 >512 KiB）均输出严格可解析合法 JSON，且 UTF-8 字节数 <= maxBytes，
 * 保持所有数组字段类型不变，并在发生裁剪时设置 truncated: true 与非空 truncationSummary。
 */
export function enforceBundleSizeCap(inputPayload, maxBytes = MAX_BUNDLE_BYTES) {
  const payload = {
    schemaVersion: 1,
    exportedAt: inputPayload?.exportedAt || new Date().toISOString(),
    redacted: true,
    truncated: Boolean(inputPayload?.truncated),
    truncationSummary: inputPayload?.truncationSummary ? { ...inputPayload.truncationSummary } : null,
    versions: inputPayload?.versions && typeof inputPayload.versions === 'object' ? { ...inputPayload.versions } : {},
    paths: inputPayload?.paths && typeof inputPayload.paths === 'object' ? { ...inputPayload.paths } : {},
    toolchain: inputPayload?.toolchain ?? null,
    providerSummary: Array.isArray(inputPayload?.providerSummary) ? [...inputPayload.providerSummary] : [],
    envKeyNames: Array.isArray(inputPayload?.envKeyNames) ? [...inputPayload.envKeyNames] : [],
    proxyHealth: inputPayload?.proxyHealth && typeof inputPayload.proxyHealth === 'object' ? { ...inputPayload.proxyHealth } : {},
    recentTraces: Array.isArray(inputPayload?.recentTraces) ? [...inputPayload.recentTraces] : [],
    lastDoctor: inputPayload?.lastDoctor ?? null,
  };

  if (byteLen(payload) <= maxBytes) {
    return payload;
  }

  const summary = payload.truncationSummary || {};
  const markTruncated = (key, info) => {
    payload.truncated = true;
    summary[key] = info;
    payload.truncationSummary = summary;
  };

  // Level 1: 裁剪 lastDoctor（字符串截短至 <=16 KiB 再超置 "[TRUNCATED]"；对象先裁内部文本，再超整字段置 "[TRUNCATED]"）
  if (payload.lastDoctor !== null && payload.lastDoctor !== undefined) {
    if (typeof payload.lastDoctor === 'string') {
      const origBytes = Buffer.byteLength(payload.lastDoctor, 'utf8');
      const cap = truncateUtf8Bytes(payload.lastDoctor, MAX_DOCTOR_TEXT_BYTES);
      if (cap.truncated) {
        payload.lastDoctor = cap.text;
        markTruncated('lastDoctor', { stage: 1, action: 'trimmed', originalBytes: origBytes });
      }
      if (byteLen(payload) > maxBytes) {
        payload.lastDoctor = '[TRUNCATED]';
        markTruncated('lastDoctor', { stage: 1, action: 'replaced', originalBytes: origBytes });
      }
    } else if (typeof payload.lastDoctor === 'object') {
      const origBytes = byteLen(payload.lastDoctor);
      payload.lastDoctor = trimDoctorObject(payload.lastDoctor, MAX_DOCTOR_TEXT_BYTES);
      if (byteLen(payload.lastDoctor) < origBytes) {
        markTruncated('lastDoctor', { stage: 1, action: 'trimmed', originalBytes: origBytes });
      }
      if (byteLen(payload) > maxBytes) {
        payload.lastDoctor = '[TRUNCATED]';
        markTruncated('lastDoctor', { stage: 1, action: 'replaced', originalBytes: origBytes });
      }
    }
  }
  if (byteLen(payload) <= maxBytes) return payload;

  // Level 2: 从最旧起逐条弹出 recentTraces（保持数组类型）
  if (Array.isArray(payload.recentTraces) && payload.recentTraces.length > 0) {
    const origCount = payload.recentTraces.length;
    // 判断时间序：若队首比队尾新（降序）则从末尾弹最旧；否则从队首弹最旧
    const tsOf = (x) => Number(x?.ts || x?.timestamp || x?.startedAt || 0);
    const newestFirst = origCount >= 2 && tsOf(payload.recentTraces[0]) >= tsOf(payload.recentTraces[origCount - 1]);
    while (payload.recentTraces.length > 0 && byteLen(payload) > maxBytes) {
      if (newestFirst) payload.recentTraces.pop();
      else payload.recentTraces.shift();
    }
    if (payload.recentTraces.length < origCount) {
      markTruncated('recentTraces', {
        stage: 2,
        originalCount: origCount,
        retainedCount: payload.recentTraces.length,
        droppedCount: origCount - payload.recentTraces.length,
      });
    }
  }
  if (byteLen(payload) <= maxBytes) return payload;

  // Level 3: 裁剪 toolchain 详细子项仅保留摘要状态
  if (payload.toolchain && typeof payload.toolchain === 'object') {
    const tc = payload.toolchain;
    const compactTc = {};
    for (const k of Object.keys(tc)) {
      const v = tc[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        compactTc[k] = {
          available: Boolean(v.available ?? v.installed ?? v.ok),
          version: typeof v.version === 'string' ? v.version.slice(0, 64) : undefined,
          source: typeof v.source === 'string' ? v.source.slice(0, 32) : undefined,
        };
      } else if (typeof v === 'string') {
        compactTc[k] = v.slice(0, 128);
      } else if (typeof v === 'boolean' || typeof v === 'number') {
        compactTc[k] = v;
      }
    }
    payload.toolchain = compactTc;
    markTruncated('toolchain', { stage: 3, action: 'summarized' });
  }
  if (byteLen(payload) <= maxBytes) return payload;

  // Level 4: 截短 envKeyNames 数组（保持数组类型）
  if (Array.isArray(payload.envKeyNames) && payload.envKeyNames.length > 0) {
    const origCount = payload.envKeyNames.length;
    while (payload.envKeyNames.length > 0 && byteLen(payload) > maxBytes) {
      const drop = Math.max(1, Math.ceil(payload.envKeyNames.length / 2));
      payload.envKeyNames.splice(payload.envKeyNames.length - drop, drop);
    }
    if (payload.envKeyNames.length < origCount) {
      markTruncated('envKeyNames', {
        stage: 4,
        originalCount: origCount,
        retainedCount: payload.envKeyNames.length,
      });
    }
  }
  if (byteLen(payload) <= maxBytes) return payload;

  // Level 5: 截短 providerSummary 数组（保持数组类型）
  if (Array.isArray(payload.providerSummary) && payload.providerSummary.length > 0) {
    const origCount = payload.providerSummary.length;
    while (payload.providerSummary.length > 0 && byteLen(payload) > maxBytes) {
      const drop = Math.max(1, Math.ceil(payload.providerSummary.length / 2));
      payload.providerSummary.splice(payload.providerSummary.length - drop, drop);
    }
    if (payload.providerSummary.length < origCount) {
      markTruncated('providerSummary', {
        stage: 5,
        originalCount: origCount,
        retainedCount: payload.providerSummary.length,
      });
    }
  }
  if (byteLen(payload) <= maxBytes) return payload;

  // Level 6: 硬底线——直接输出最小合法骨架
  const minimalSummary = {
    ...summary,
    fallbackSkeleton: true,
    stage: 6,
  };
  const safeVersions = {};
  for (const [k, v] of Object.entries(payload.versions || {})) {
    if (typeof v === 'string') safeVersions[k] = truncateUtf8Bytes(v, 128).text;
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) safeVersions[k] = v;
  }
  const safePaths = {};
  for (const [k, v] of Object.entries(payload.paths || {})) {
    if (typeof v === 'string') safePaths[k] = truncateUtf8Bytes(v, 256).text;
  }
  const skeleton = {
    schemaVersion: 1,
    exportedAt: payload.exportedAt,
    redacted: true,
    truncated: true,
    versions: safeVersions,
    paths: safePaths,
    truncationSummary: minimalSummary,
  };
  return skeleton;
}

/**
 * 构建最终脱敏诊断包：源头白名单 + 源头短密钥脱敏 + 双层递归脱敏 + 6 级合法 JSON 大小上限。
 */
export function buildDiagnosticBundlePayload({
  exportedAt = new Date().toISOString(),
  versions = {},
  paths = {},
  toolchain = null,
  providerSummary = [],
  envKeyNames = [],
  proxyHealth = {},
  recentTraces = [],
  lastDoctor = null,
  home = homedir(),
  platform = process.platform,
  maxBytes = MAX_BUNDLE_BYTES,
} = {}) {
  // 1. 源头白名单整理与短密钥脱敏
  const maskedPaths = {};
  if (paths && typeof paths === 'object' && !Array.isArray(paths)) {
    for (const [k, v] of Object.entries(paths)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (typeof v === 'string') maskedPaths[k] = maskHomePath(v, home, platform);
    }
  }

  const safeProviders = Array.isArray(providerSummary)
    ? providerSummary.map((p) => {
      if (!p || typeof p !== 'object') return null;
      const rawKeys = Array.isArray(p.rawKeys)
        ? p.rawKeys
        : (Array.isArray(p.maskedKeys) ? p.maskedKeys : []);
      const maskedKeys = rawKeys.map((k) => (
        typeof k === 'string' && /^\*{3}[A-Za-z0-9_-]{0,4}$/.test(k) ? k : maskShortSecret(String(k ?? ''))
      ));
      return {
        id: typeof p.id === 'string' ? p.id : undefined,
        name: typeof p.name === 'string' ? p.name : 'unnamed',
        protocol: typeof p.protocol === 'string' ? p.protocol : (typeof p.type === 'string' ? p.type : 'anthropic'),
        proxyPort: Number.isInteger(p.proxyPort) ? p.proxyPort : null,
        headersTimeoutMs: Number.isFinite(p.headersTimeoutMs) ? p.headersTimeoutMs : null,
        keyPoolCount: Number.isFinite(p.keyPoolCount) ? p.keyPoolCount : maskedKeys.length,
        maskedKeys,
        isCurrent: Boolean(p.isCurrent),
      };
    }).filter(Boolean)
    : [];

  const safeEnvKeyNames = Array.isArray(envKeyNames)
    ? envKeyNames.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim())
    : [];

  const safeTraces = Array.isArray(recentTraces) ? recentTraces.slice(0, MAX_BUNDLE_TRACES) : [];

  const rawBundle = {
    schemaVersion: 1,
    exportedAt,
    redacted: true,
    truncated: false,
    truncationSummary: null,
    versions,
    paths: maskedPaths,
    toolchain,
    providerSummary: safeProviders,
    envKeyNames: safeEnvKeyNames,
    proxyHealth,
    recentTraces: safeTraces,
    lastDoctor,
  };

  // 2. 双层脱敏（结构化递归键名脱敏 + 文本正则脱敏 + 路径掩码）
  const sanitized = redactStructuredSecrets(rawBundle, { home, platform });

  // 3. 6 级结构化合法 JSON 裁剪循环
  return enforceBundleSizeCap(sanitized, maxBytes);
}
