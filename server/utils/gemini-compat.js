// r328b: 原生 Gemini 对话协议的零项目内部依赖纯函数与状态容器集合。
// 约束：仅允许依赖 node:crypto，严禁引入任何项目内相对模块、零 IO、零模块级可变状态。
import { createHash, randomBytes } from 'node:crypto';

export const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
export const MAX_INLINE_DATA_CHARS = 16 * 1024 * 1024;
export const MAX_TOTAL_INLINE_DATA_CHARS = 24 * 1024 * 1024;
export const MAX_SIG_STORE_DISK_BYTES = 4 * 1024 * 1024;
export const MAX_SIG_STORE_WRITE_BYTES = 2 * 1024 * 1024;
export const MAX_SIG_VALUE_BYTES = 32 * 1024;
export const DEFAULT_SIG_STORE_MAX_ENTRIES = 2048;
export const DEFAULT_SIG_STORE_TTL_MS = 72 * 3600 * 1000;
export const MAX_STOP_SEQUENCES = 5;
export const MAX_TOOL_ARGS_UNITS_FALLBACK = 256 * 1024;

export const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'skip_thought_signature_validator';

export const ALLOWED_GEMINI_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
]);

export const GEMINI_SAFETY_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'LANGUAGE',
  'IMAGE_SAFETY',
]);

export const GEMINI_TOOL_ERROR_FINISH_REASONS = new Set([
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
  'TOO_MANY_TOOL_CALLS',
]);

const API_KEY_INVALID_REASONS = new Set(['API_KEY_INVALID', 'API_KEY_EXPIRED']);
const API_KEY_FORBIDDEN_REASONS = new Set([
  'API_KEY_SERVICE_BLOCKED',
  'API_KEY_IP_ADDRESS_BLOCKED',
  'API_KEY_HTTP_REFERRER_BLOCKED',
  'API_KEY_ANDROID_APP_BLOCKED',
  'API_KEY_IOS_APP_BLOCKED',
]);

export const GEMINI_VERSION_SEG_RE = /\/v\d+(?:alpha\d*|beta\d*)?(?=\/|$)/i;
export const GEMINI_BARE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_JSON_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);

const MAX_SCHEMA_DEPTH = 12;
const MAX_SCHEMA_NODES = 1024;
const MAX_TOOLS = 256;
const MAX_ALL_TOOLS_NODES = 16384;
const MAX_REF_LENGTH = 256;
const MAX_PROPERTIES = 200;
const MAX_REQUIRED = 200;
const MAX_ENUM = 100;
const MAX_ANY_OF = 16;

const ALLOWED_SCHEMA_KEYS = new Set([
  'type', 'format', 'description', 'nullable', 'enum', 'items', 'properties', 'required', 'anyOf',
  'minItems', 'maxItems', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern',
  'minProperties', 'maxProperties',
]);

const ALLOWED_FORMATS_BY_TYPE = {
  STRING: new Set(['date-time', 'enum']),
  INTEGER: new Set(['int32', 'int64']),
  NUMBER: new Set(['float', 'double']),
};

const SIG_KEY_PREFIX_RE = /^(?:fc|th|tx|turn):/;
const RETRY_DELAY_RE = /^(\d+(?:\.\d+)?)s$/i;
const DAILY_QUOTA_RE = /PerDay|Daily/i;
const OPENAI_SUFFIX_RE = /\/openai\/?(?:[?#].*)?$/i;

function isPlainObject(v) {
  return v !== null && !Array.isArray(v) && Object.prototype.toString.call(v) === '[object Object]';
}

export function sha256Hex(value, len = 64) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, len);
}

// ── URL、官方域、模型名与请求头 ─────────────────────────────────────────────

export function hasQueryOrHashInBaseURL(raw) {
  if (typeof raw !== 'string') return false;
  if (/[?#]/.test(raw)) return true;
  try {
    const u = new URL(raw.trim());
    return Boolean(u.search || u.hash);
  } catch {
    return false;
  }
}

export function isOpenAIEndingBaseURL(raw) {
  if (typeof raw !== 'string') return false;
  return OPENAI_SUFFIX_RE.test(raw.trim());
}

function normalizeHostname(hostname) {
  return String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

export function isOfficialGeminiHost(baseURL) {
  if (typeof baseURL !== 'string' || !baseURL.trim()) return false;
  try {
    const u = new URL(baseURL.trim());
    const host = normalizeHostname(u.hostname);
    return host === 'googleapis.com' || host.endsWith('.googleapis.com');
  } catch {
    return false;
  }
}

export function normalizeGeminiBaseURL(baseURL) {
  const raw = String(baseURL || '').trim().replace(/\/+$/, '');
  const u = new URL(raw);
  u.search = '';
  u.hash = '';
  const cleanPath = u.pathname.replace(/\/+$/, '');
  const basePath = GEMINI_VERSION_SEG_RE.test(cleanPath) ? cleanPath : `${cleanPath}/v1beta`;
  return `${u.protocol}//${u.host}${basePath}`;
}

export function getGeminiAuthCacheKey(baseURL) {
  try {
    const norm = normalizeGeminiBaseURL(baseURL);
    const u = new URL(norm);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(baseURL || '').trim().replace(/\/+$/, '');
  }
}

export function getGeminiOrigin(baseURL) {
  try {
    const u = new URL(String(baseURL || '').trim());
    const host = normalizeHostname(u.hostname);
    const defaultPort = u.protocol === 'https:' ? '443' : (u.protocol === 'http:' ? '80' : '');
    const port = u.port && u.port !== defaultPort ? `:${u.port}` : '';
    const displayHost = host.includes(':') ? `[${host}]` : host;
    return `${u.protocol}//${displayHost}${port}`;
  } catch {
    return String(baseURL || '').trim().toLowerCase();
  }
}

export function computeOriginHash(baseURL) {
  return sha256Hex(getGeminiOrigin(baseURL), 16);
}

export function validateGeminiBareModel(rawModel) {
  if (typeof rawModel !== 'string') {
    return { ok: false, error: '模型名必须是字符串' };
  }
  if (!rawModel) {
    return { ok: false, error: '模型名不能为空' };
  }
  let stripped = rawModel.replace(/\[1m\]$/i, '');
  if (stripped.startsWith('models/')) {
    stripped = stripped.slice('models/'.length);
  }
  if (!stripped || stripped.length > 128) {
    return { ok: false, error: '模型名长度必须在 1–128 字符之间' };
  }
  if (stripped.includes('..')) {
    return { ok: false, error: '模型名不得包含 ..' };
  }
  if (!GEMINI_BARE_MODEL_RE.test(stripped)) {
    return { ok: false, error: '模型名包含非法字符（仅允许字母、数字及 . _ : @ -，且须以字母或数字开头）' };
  }
  return { ok: true, bareModel: stripped };
}

export function buildGeminiEndpointURL(baseURL, bareModel, action) {
  const base = normalizeGeminiBaseURL(baseURL);
  const encoded = encodeURIComponent(bareModel);
  if (action === 'streamGenerateContent') {
    return `${base}/models/${encoded}:streamGenerateContent?alt=sse`;
  }
  return `${base}/models/${encoded}:${action}`;
}

export function buildGeminiRequestHeaders({
  stream = false,
  authMode = 'x-goog-api-key',
  apiKey = '',
  disableCompression = false,
} = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    'User-Agent': 'claude-gui',
  };
  if (apiKey) {
    if (authMode === 'bearer') {
      headers.Authorization = `Bearer ${apiKey}`;
    } else {
      headers['x-goog-api-key'] = apiKey;
    }
  }
  if (disableCompression) {
    headers['Accept-Encoding'] = 'identity';
  }
  return headers;
}

export function generateGeminiToolUseId() {
  return `toolu_g_${randomBytes(8).toString('hex')}`;
}

// ── 稳定序列化与 prevUserDigest ──────────────────────────────────────────────

function stableSerialize(value, depth = 0) {
  if (depth > 32) return 'null';
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item, depth + 1)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => !DANGEROUS_KEYS.has(k) && value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(value[k], depth + 1)}`).join(',')}}`;
  }
  return 'null';
}

export function computePrevUserDigest(canonicalUserTurn) {
  if (!canonicalUserTurn || !Array.isArray(canonicalUserTurn.parts) || canonicalUserTurn.parts.length === 0) {
    return '';
  }
  const items = [];
  for (const part of canonicalUserTurn.parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.functionResponse && typeof part.functionResponse === 'object') {
      items.push([
        'fr',
        String(part.functionResponse.name || ''),
        stableSerialize(part.functionResponse.response ?? {}),
      ]);
    } else if (part.inlineData && typeof part.inlineData === 'object') {
      const data = String(part.inlineData.data || '');
      items.push([
        'id',
        String(part.inlineData.mimeType || ''),
        data.length,
        sha256Hex(data, 64),
      ]);
    } else if (typeof part.text === 'string') {
      items.push(['t', part.text]);
    } else {
      items.push(['o', stableSerialize(part)]);
    }
  }
  if (items.length === 0) return '';
  return sha256Hex(JSON.stringify(items), 64);
}

// ── ThoughtSignatureStore（纯类，零 IO，无模块级单例）──────────────────────

export function makeFcSigKey(originHash, toolUseId) {
  return `fc:${originHash}:${toolUseId}`;
}

export function makeThoughtSigKey(originHash, prevUserDigest, finalThinkingText) {
  return `th:${originHash}:${sha256Hex(`${prevUserDigest}\0${finalThinkingText}`, 64)}`;
}

export function makeTextSigKey(originHash, prevUserDigest, finalText) {
  return `tx:${originHash}:${sha256Hex(`${prevUserDigest}\0${finalText}`, 64)}`;
}

export function makeTurnTailSigKey(originHash, prevUserDigest, orderedToolIds = []) {
  return `turn:${originHash}:${sha256Hex(`${prevUserDigest}\0${orderedToolIds.join(',')}`, 64)}`;
}

export class ThoughtSignatureStore {
  constructor({
    maxEntries = DEFAULT_SIG_STORE_MAX_ENTRIES,
    ttlMs = DEFAULT_SIG_STORE_TTL_MS,
    maxValueBytes = MAX_SIG_VALUE_BYTES,
  } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.maxValueBytes = maxValueBytes;
    this.map = new Map();
    this.dirty = false;
  }

  get size() {
    return this.map.size;
  }

  _isValidKey(key) {
    return typeof key === 'string' && key.length > 0 && key.length <= 512 && SIG_KEY_PREFIX_RE.test(key);
  }

  _isValidSig(sig) {
    return typeof sig === 'string' && sig.length > 0 && Buffer.byteLength(sig, 'utf8') <= this.maxValueBytes;
  }

  _pruneExpired(now = Date.now()) {
    for (const [k, entry] of this.map) {
      if (!entry || now - entry.ts > this.ttlMs) {
        this.map.delete(k);
        this.dirty = true;
      }
    }
  }

  get(key, now = Date.now()) {
    if (!this._isValidKey(key)) return null;
    const entry = this.map.get(key);
    if (!entry) return null;
    if (now - entry.ts > this.ttlMs) {
      this.map.delete(key);
      this.dirty = true;
      return null;
    }
    // LRU：命中移至队尾（保留原写入时间戳，确保 72h TTL 语义准确）
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.sig;
  }

  set(key, sig, now = Date.now()) {
    if (!this._isValidKey(key) || !this._isValidSig(sig)) return false;
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { sig, ts: now });
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
    this.dirty = true;
    return true;
  }

  setIfAbsent(key, sig, now = Date.now()) {
    if (!this._isValidKey(key) || !this._isValidSig(sig)) return false;
    const existing = this.map.get(key);
    if (existing && now - existing.ts <= this.ttlMs) return false;
    return this.set(key, sig, now);
  }

  clear() {
    this.map.clear();
    this.dirty = false;
  }

  serialize(maxBytes = MAX_SIG_STORE_WRITE_BYTES, now = Date.now()) {
    this._pruneExpired(now);
    const rows = [];
    const rowBytes = [];
    const baseBytes = Buffer.byteLength('{"version":1,"entries":[]}', 'utf8');
    let totalBytes = baseBytes;
    for (const [k, entry] of this.map) {
      const row = [k, entry.sig, entry.ts];
      const b = Buffer.byteLength(JSON.stringify(row), 'utf8');
      if (rows.length > 0) totalBytes += 1;
      rows.push(row);
      rowBytes.push(b);
      totalBytes += b;
    }
    let dropCount = 0;
    while (totalBytes > maxBytes && dropCount < rows.length) {
      totalBytes -= rowBytes[dropCount];
      if (dropCount < rows.length - 1) totalBytes -= 1;
      dropCount += 1;
    }
    if (dropCount > 0) {
      for (let i = 0; i < dropCount; i += 1) {
        this.map.delete(rows[i][0]);
      }
      return JSON.stringify({ version: 1, entries: rows.slice(dropCount) });
    }
    return JSON.stringify({ version: 1, entries: rows });
  }

  loadFromObject(obj, now = Date.now()) {
    this.map.clear();
    this.dirty = false;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Array.isArray(obj.entries)) {
      return false;
    }
    for (const row of obj.entries) {
      if (!Array.isArray(row) || row.length !== 3) continue;
      const [key, sig, ts] = row;
      if (!this._isValidKey(key) || !this._isValidSig(sig)) continue;
      if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) continue;
      if (ts > now + 60_000 || now - ts > this.ttlMs) continue;
      if (this.map.has(key)) this.map.delete(key);
      this.map.set(key, { sig, ts });
    }
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
    return true;
  }
}

export function applyModelTurnSignatures(turnMeta, sigStore, originHash, now = Date.now()) {
  if (!sigStore || !originHash || !turnMeta) return 0;
  const prevUserDigest = String(turnMeta.prevUserDigest || '');
  const toolCalls = Array.isArray(turnMeta.toolCalls) ? turnMeta.toolCalls : [];
  const textBlocks = Array.isArray(turnMeta.textBlocks) ? turnMeta.textBlocks : [];
  const thinkingBlocks = Array.isArray(turnMeta.thinkingBlocks) ? turnMeta.thinkingBlocks : [];
  const trailingSigs = Array.isArray(turnMeta.trailingSigs) ? turnMeta.trailingSigs : [];
  let written = 0;

  const toolHasSig = toolCalls.map((tc) => Boolean(tc.sig));
  const textHasSig = textBlocks.map((tb) => Boolean(tb.sig));
  const thinkHasSig = thinkingBlocks.map((th) => Boolean(th.sig));

  for (const tc of toolCalls) {
    if (tc.id && tc.sig && sigStore.set(makeFcSigKey(originHash, tc.id), tc.sig, now)) {
      written += 1;
    }
  }
  for (const tb of textBlocks) {
    if (tb.text && tb.sig && sigStore.set(makeTextSigKey(originHash, prevUserDigest, tb.text), tb.sig, now)) {
      written += 1;
    }
  }
  for (const th of thinkingBlocks) {
    if (th.text && th.sig && sigStore.set(makeThoughtSigKey(originHash, prevUserDigest, th.text), th.sig, now)) {
      written += 1;
    }
  }

  // 空文本尾 part { text: "", thoughtSignature } 四级不覆写挂靠顺序：
  // ① 首个无签名 fc: ② 最后无签名非空 tx: ③ 无 fc 时最后无签名非空 th: ④ turn: 尾签名
  const orderedToolIds = toolCalls.map((tc) => tc.id).filter(Boolean);
  for (const rawSig of trailingSigs) {
    if (typeof rawSig !== 'string' || !rawSig) continue;
    if (toolCalls.length > 0 && !toolHasSig[0] && toolCalls[0].id) {
      if (sigStore.setIfAbsent(makeFcSigKey(originHash, toolCalls[0].id), rawSig, now)) {
        written += 1;
      }
      toolHasSig[0] = true;
      continue;
    }
    const lastTextIdx = textBlocks.length - 1;
    if (lastTextIdx >= 0 && !textHasSig[lastTextIdx] && textBlocks[lastTextIdx].text) {
      if (sigStore.setIfAbsent(makeTextSigKey(originHash, prevUserDigest, textBlocks[lastTextIdx].text), rawSig, now)) {
        written += 1;
      }
      textHasSig[lastTextIdx] = true;
      continue;
    }
    const lastThinkIdx = thinkingBlocks.length - 1;
    if (toolCalls.length === 0 && lastThinkIdx >= 0 && !thinkHasSig[lastThinkIdx] && thinkingBlocks[lastThinkIdx].text) {
      if (sigStore.setIfAbsent(makeThoughtSigKey(originHash, prevUserDigest, thinkingBlocks[lastThinkIdx].text), rawSig, now)) {
        written += 1;
      }
      thinkHasSig[lastThinkIdx] = true;
      continue;
    }
    if (sigStore.setIfAbsent(makeTurnTailSigKey(originHash, prevUserDigest, orderedToolIds), rawSig, now)) {
      written += 1;
    }
  }
  return written;
}

// ── 工具 Schema 18 字段严格白名单投影（含本地 $ref / allOf / oneOf / nullable 下沉）──

function decodeJsonPointerSegment(seg) {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveLocalRef(ref, root) {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > MAX_REF_LENGTH) return null;
  if (!ref.startsWith('#/$defs/') && !ref.startsWith('#/definitions/')) return null;
  if (!isPlainObject(root)) return null;
  const parts = ref.slice(2).split('/');
  let cur = root;
  for (const rawSeg of parts) {
    const seg = decodeJsonPointerSegment(rawSeg);
    if (DANGEROUS_KEYS.has(seg)) return null;
    if (!isPlainObject(cur) || !Object.hasOwn(cur, seg)) return null;
    cur = cur[seg];
  }
  return isPlainObject(cur) ? cur : null;
}

function isPureNullNode(node) {
  if (!isPlainObject(node)) return false;
  if (typeof node.type === 'string' && node.type.toLowerCase() === 'null') return true;
  if (Array.isArray(node.type)) {
    const valid = node.type.filter((t) => typeof t === 'string' && VALID_JSON_TYPES.has(t.toLowerCase()));
    if (valid.length > 0 && valid.every((t) => t.toLowerCase() === 'null')) return true;
  }
  if (Object.hasOwn(node, 'const') && node.const === null) return true;
  if (Array.isArray(node.enum) && node.enum.length > 0 && node.enum.every((v) => v === null)) return true;
  return false;
}

function withDesc(obj, desc) {
  if (typeof desc === 'string' && desc.length > 0 && typeof obj.description !== 'string') {
    return { ...obj, description: desc };
  }
  return obj;
}

function appendEnumSummary(desc, enumValues) {
  const sample = enumValues.slice(0, 10).map((v) => {
    try { return JSON.stringify(v); } catch { return String(v); }
  }).join(', ');
  if (!sample) return desc;
  const note = `允许值: ${sample}`;
  if (typeof desc === 'string' && desc.length > 0) {
    if (desc.includes(note)) return desc;
    return `${desc} (${note})`;
  }
  return note;
}

function sinkNullableIntoSchema(node) {
  if (!isPlainObject(node)) return { type: 'OBJECT', nullable: true };
  if (Array.isArray(node.anyOf)) {
    const out = {
      anyOf: node.anyOf.map((branch) => sinkNullableIntoSchema(branch)),
    };
    if (typeof node.description === 'string' && node.description.length > 0) {
      out.description = node.description;
    }
    return out;
  }
  return { ...node, nullable: true };
}

function copyNumericConstraint(dst, src, key, { nonNegativeInt = false } = {}) {
  if (!Object.hasOwn(src, key)) return;
  const v = src[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) return;
  if (nonNegativeInt) {
    if (Number.isInteger(v) && v >= 0) dst[key] = v;
  } else {
    dst[key] = v;
  }
}

function pickTypeKeywords(src, upperType) {
  const branch = { type: upperType.toLowerCase() };
  if (upperType === 'ARRAY') {
    if (Object.hasOwn(src, 'items')) branch.items = src.items;
    if (Object.hasOwn(src, 'minItems')) branch.minItems = src.minItems;
    if (Object.hasOwn(src, 'maxItems')) branch.maxItems = src.maxItems;
  } else if (upperType === 'OBJECT') {
    if (Object.hasOwn(src, 'properties')) branch.properties = src.properties;
    if (Object.hasOwn(src, 'required')) branch.required = src.required;
    if (Object.hasOwn(src, 'minProperties')) branch.minProperties = src.minProperties;
    if (Object.hasOwn(src, 'maxProperties')) branch.maxProperties = src.maxProperties;
  } else if (upperType === 'STRING') {
    if (Object.hasOwn(src, 'minLength')) branch.minLength = src.minLength;
    if (Object.hasOwn(src, 'maxLength')) branch.maxLength = src.maxLength;
    if (Object.hasOwn(src, 'pattern')) branch.pattern = src.pattern;
    if (Object.hasOwn(src, 'format')) branch.format = src.format;
    if (Object.hasOwn(src, 'enum')) branch.enum = src.enum;
  } else if (upperType === 'NUMBER' || upperType === 'INTEGER') {
    if (Object.hasOwn(src, 'minimum')) branch.minimum = src.minimum;
    if (Object.hasOwn(src, 'maximum')) branch.maximum = src.maximum;
    if (Object.hasOwn(src, 'format')) branch.format = src.format;
  }
  return branch;
}

function inferTypeFromConst(val) {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  if (isPlainObject(val)) return 'object';
  const t = typeof val;
  if (t === 'string' || t === 'boolean') return t;
  if (t === 'number' && Number.isFinite(val)) return 'number';
  return null;
}

function projectGeminiNode(node, root, depth, state, ancestors) {
  const rawDesc = (isPlainObject(node) && typeof node.description === 'string' && node.description.length > 0)
    ? node.description
    : undefined;
  if (!isPlainObject(node)) return { type: 'OBJECT' };
  if (depth > MAX_SCHEMA_DEPTH || state.nodes >= state.maxNodes || (state.totalState && state.totalState.nodes >= state.totalState.maxNodes)) {
    return withDesc({ type: 'OBJECT' }, rawDesc);
  }
  if (ancestors.has(node)) {
    return withDesc({ type: 'OBJECT' }, rawDesc);
  }

  state.nodes += 1;
  if (state.totalState) state.totalState.nodes += 1;
  ancestors.add(node);
  try {
    // 1. 本地 $ref 展开（严禁外部 URL 与原型键）
    if (Object.hasOwn(node, '$ref')) {
      const target = resolveLocalRef(node.$ref, root);
      if (!target || ancestors.has(target)) {
        return withDesc({ type: 'OBJECT' }, rawDesc);
      }
      let resolved = projectGeminiNode(target, root, depth + 1, state, ancestors);
      if (node.nullable === true) resolved = sinkNullableIntoSchema(resolved);
      return withDesc(resolved, rawDesc);
    }

    // 2. allOf 合并对象分支
    let mergedProps = null;
    let mergedReq = [];
    let mergedDesc = rawDesc;
    let mergedNullable = node.nullable === true;
    let hasAllOfObj = false;
    if (Array.isArray(node.allOf)) {
      const objBranches = [];
      const nonObjBranches = [];
      for (const b of node.allOf) {
        if (!isPlainObject(b)) continue;
        const proj = projectGeminiNode(b, root, depth + 1, state, ancestors);
        if (proj.type === 'OBJECT' || isPlainObject(proj.properties)) objBranches.push(proj);
        else nonObjBranches.push(proj);
      }
      if (objBranches.length > 0) {
        hasAllOfObj = true;
        mergedProps = {};
        for (const b of objBranches) {
          if (!mergedDesc && typeof b.description === 'string') mergedDesc = b.description;
          if (b.nullable === true) mergedNullable = true;
          if (isPlainObject(b.properties)) {
            for (const [k, v] of Object.entries(b.properties)) {
              if (DANGEROUS_KEYS.has(k)) continue;
              if (Object.keys(mergedProps).length >= MAX_PROPERTIES && !Object.hasOwn(mergedProps, k)) break;
              mergedProps[k] = v;
            }
          }
          if (Array.isArray(b.required)) {
            for (const r of b.required) if (typeof r === 'string') mergedReq.push(r);
          }
        }
      } else if (
        nonObjBranches.length === 1
        && !isPlainObject(node.properties)
        && !node.type
        && !node.anyOf
        && !node.oneOf
      ) {
        let single = nonObjBranches[0];
        if (mergedNullable) single = sinkNullableIntoSchema(single);
        return withDesc(single, mergedDesc);
      }
    }

    // 3. 数组型 type 拆解（先小写化、过滤合法 JSON 类型并去重）
    if (Array.isArray(node.type) && !hasAllOfObj && !Array.isArray(node.anyOf) && !Array.isArray(node.oneOf)) {
      const seen = new Set();
      let hasNull = mergedNullable;
      const nonNullTypes = [];
      for (const rawT of node.type) {
        if (typeof rawT !== 'string') continue;
        const low = rawT.toLowerCase();
        if (!VALID_JSON_TYPES.has(low) || seen.has(low)) continue;
        seen.add(low);
        if (low === 'null') hasNull = true;
        else nonNullTypes.push(low);
      }
      if (nonNullTypes.length === 0) {
        return withDesc({ type: 'STRING', nullable: true }, mergedDesc);
      }
      if (nonNullTypes.length === 1) {
        const singleRaw = { ...node, type: nonNullTypes[0] };
        if (hasNull) singleRaw.nullable = true;
        else delete singleRaw.nullable;
        // 避免在同一对象上触发 ancestors 误判环
        return projectGeminiNode(singleRaw, root, depth, state, ancestors);
      }
      // ≥2 种非 null 类型：拆为 anyOf，精确分发类型专属关键字，再逐支递归投影
      const branches = [];
      for (const t of nonNullTypes) {
        const upper = t.toUpperCase();
        const rawBranch = pickTypeKeywords(node, upper);
        let proj = projectGeminiNode(rawBranch, root, depth + 1, state, ancestors);
        if (hasNull) proj = sinkNullableIntoSchema(proj);
        branches.push(proj);
      }
      if (branches.length > MAX_ANY_OF) {
        return withDesc({ type: 'OBJECT' }, mergedDesc);
      }
      const container = { anyOf: branches };
      if (mergedDesc) container.description = mergedDesc;
      return container;
    }

    // 4. anyOf / oneOf 规整为 anyOf（含 nullable 递归下沉至叶子）
    const rawUnion = Array.isArray(node.anyOf)
      ? node.anyOf
      : (Array.isArray(node.oneOf) ? node.oneOf : null);
    if (rawUnion !== null && !isPlainObject(node.properties) && !hasAllOfObj) {
      let sawNull = mergedNullable;
      const projected = [];
      for (const rawB of rawUnion) {
        if (!isPlainObject(rawB)) continue;
        if (isPureNullNode(rawB)) {
          sawNull = true;
          continue;
        }
        const projB = projectGeminiNode(rawB, root, depth + 1, state, ancestors);
        if (isPureNullNode(projB)) {
          sawNull = true;
          continue;
        }
        projected.push(projB);
      }
      if (projected.length === 0) {
        return withDesc({ type: sawNull ? 'STRING' : 'OBJECT', ...(sawNull ? { nullable: true } : {}) }, mergedDesc);
      }
      if (projected.length === 1) {
        let unwrapped = projected[0];
        if (sawNull) unwrapped = sinkNullableIntoSchema(unwrapped);
        return withDesc(unwrapped, mergedDesc);
      }
      if (projected.length > MAX_ANY_OF) {
        return withDesc({ type: 'OBJECT' }, mergedDesc);
      }
      const finalBranches = sawNull ? projected.map((b) => sinkNullableIntoSchema(b)) : projected;
      const container = { anyOf: finalBranches };
      if (mergedDesc) container.description = mergedDesc;
      return container;
    }

    // 5. const: null
    if (Object.hasOwn(node, 'const') && node.const === null) {
      return withDesc({ type: 'STRING', nullable: true }, mergedDesc);
    }

    // 6. 单一 type 解析与缺省 type 确定性推断
    let lowerType = null;
    if (typeof node.type === 'string') {
      const candidate = node.type.toLowerCase();
      if (VALID_JSON_TYPES.has(candidate)) lowerType = candidate;
    }
    if (lowerType === 'null') {
      return withDesc({ type: 'STRING', nullable: true }, mergedDesc);
    }
    if (!lowerType) {
      if (Object.hasOwn(node, 'const') && node.const !== undefined) {
        const inferred = inferTypeFromConst(node.const);
        if (inferred === 'null') return withDesc({ type: 'STRING', nullable: true }, mergedDesc);
        if (inferred) lowerType = inferred;
      }
      if (!lowerType) {
        if (hasAllOfObj || isPlainObject(node.properties)) lowerType = 'object';
        else if (isPlainObject(node.items) || Array.isArray(node.items)) lowerType = 'array';
        else if (Array.isArray(node.enum) && node.enum.length > 0 && node.enum.every((v) => typeof v === 'string')) lowerType = 'string';
        else return withDesc({ type: 'OBJECT', ...(mergedNullable ? { nullable: true } : {}) }, mergedDesc);
      }
    }

    const upperType = lowerType.toUpperCase();
    const out = { type: upperType };
    let desc = mergedDesc;
    if (mergedNullable) out.nullable = true;

    // 7. format 严格子集
    if (typeof node.format === 'string') {
      const allowedSet = ALLOWED_FORMATS_BY_TYPE[upperType];
      if (allowedSet && allowedSet.has(node.format)) {
        out.format = node.format;
      }
    }

    // 8. const（非 null）与 enum 强类型约束
    if (Object.hasOwn(node, 'const') && node.const !== undefined && typeof node.const !== 'function') {
      if (upperType === 'STRING' && typeof node.const === 'string') {
        out.enum = [node.const];
      } else {
        desc = appendEnumSummary(desc, [node.const]);
      }
    } else if (Array.isArray(node.enum) && node.enum.length > 0) {
      if (upperType === 'STRING') {
        const strEnum = node.enum.filter((v) => typeof v === 'string').slice(0, MAX_ENUM);
        if (strEnum.length > 0) out.enum = strEnum;
      } else {
        desc = appendEnumSummary(desc, node.enum);
      }
    }

    // 9. 类型专属白名单约束
    if (upperType === 'STRING') {
      copyNumericConstraint(out, node, 'minLength', { nonNegativeInt: true });
      copyNumericConstraint(out, node, 'maxLength', { nonNegativeInt: true });
      if (typeof node.pattern === 'string') out.pattern = node.pattern;
    } else if (upperType === 'NUMBER' || upperType === 'INTEGER') {
      copyNumericConstraint(out, node, 'minimum');
      copyNumericConstraint(out, node, 'maximum');
    } else if (upperType === 'ARRAY') {
      copyNumericConstraint(out, node, 'minItems', { nonNegativeInt: true });
      copyNumericConstraint(out, node, 'maxItems', { nonNegativeInt: true });
      if (isPlainObject(node.items)) {
        out.items = projectGeminiNode(node.items, root, depth + 1, state, ancestors);
      } else if (Array.isArray(node.items)) {
        const tupleBranches = node.items
          .filter((x) => isPlainObject(x))
          .map((x) => projectGeminiNode(x, root, depth + 1, state, ancestors));
        if (tupleBranches.length === 1) out.items = tupleBranches[0];
        else if (tupleBranches.length >= 2 && tupleBranches.length <= MAX_ANY_OF) out.items = { anyOf: tupleBranches };
        else out.items = { type: 'STRING' };
      } else {
        out.items = { type: 'STRING' };
      }
    } else if (upperType === 'OBJECT') {
      copyNumericConstraint(out, node, 'minProperties', { nonNegativeInt: true });
      copyNumericConstraint(out, node, 'maxProperties', { nonNegativeInt: true });
      const props = mergedProps ? { ...mergedProps } : {};
      if (isPlainObject(node.properties)) {
        for (const [k, v] of Object.entries(node.properties)) {
          if (DANGEROUS_KEYS.has(k)) continue;
          if (Object.keys(props).length >= MAX_PROPERTIES && !Object.hasOwn(props, k)) break;
          props[k] = projectGeminiNode(v, root, depth + 1, state, ancestors);
        }
      }
      if (Object.keys(props).length > 0) {
        out.properties = props;
        const reqSet = new Set();
        const rawReq = [];
        for (const r of mergedReq) rawReq.push(r);
        if (Array.isArray(node.required)) for (const r of node.required) rawReq.push(r);
        for (const r of rawReq) {
          if (typeof r !== 'string' || DANGEROUS_KEYS.has(r)) continue;
          if (!Object.hasOwn(props, r)) continue;
          if (reqSet.size >= MAX_REQUIRED) break;
          reqSet.add(r);
        }
        if (reqSet.size > 0) out.required = [...reqSet];
      }
    }

    if (typeof desc === 'string' && desc.length > 0) out.description = desc;

    // 最终 18 字段白名单防线（保证绝无非白名单字段泄漏）
    const cleanOut = {};
    for (const key of Object.keys(out)) {
      if (ALLOWED_SCHEMA_KEYS.has(key)) cleanOut[key] = out[key];
    }
    return cleanOut;
  } finally {
    ancestors.delete(node);
  }
}

export function sanitizeGeminiToolSchema(schema, opts = {}) {
  if (!isPlainObject(schema)) return { type: 'OBJECT' };
  const state = {
    nodes: 0,
    maxNodes: MAX_SCHEMA_NODES,
    totalState: opts?.totalState || null,
  };
  const ancestors = new Set();
  return projectGeminiNode(schema, schema, 0, state, ancestors);
}

export function buildGeminiTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const declarations = [];
  const totalState = { nodes: 0, maxNodes: MAX_ALL_TOOLS_NODES };
  for (const t of tools) {
    if (declarations.length >= MAX_TOOLS) break;
    if (!t || typeof t !== 'object' || typeof t.name !== 'string' || !t.name.trim()) continue;
    const decl = { name: t.name };
    if (typeof t.description === 'string' && t.description.length > 0) {
      decl.description = t.description;
    }
    if (isPlainObject(t.input_schema)) {
      const params = sanitizeGeminiToolSchema(t.input_schema, { totalState });
      if (
        params.type === 'OBJECT'
        && isPlainObject(params.properties)
        && Object.keys(params.properties).length > 0
      ) {
        decl.parameters = params;
      }
    }
    declarations.push(decl);
  }
  return declarations.length > 0 ? [{ functionDeclarations: declarations }] : undefined;
}

// ── thinkingConfig 分代映射与 5 能力位降级判定 ──────────────────────────────

export function buildGeminiThinkingConfig(body, bareModel, maxOutputTokens, thinkingCaps = {}) {
  const sent = {
    sentThinkingConfig: false,
    sentZeroThinkingBudget: false,
    sentMinimalThinkingLevel: false,
  };
  if (thinkingCaps?.noThinkingConfig) {
    return { config: undefined, ...sent };
  }

  const thinkingType = body?.thinking?.type;
  const explicitEffortRaw = body?.effort ?? body?.reasoning_effort ?? body?.thinking?.effort ?? body?.output_config?.effort;
  const rawEffort = typeof explicitEffortRaw === 'string' ? explicitEffortRaw.trim().toLowerCase() : '';
  const explicitDisabled = thinkingType === 'disabled' || body?.effort === 'none' || rawEffort === 'none';
  const explicitEnabled = thinkingType === 'enabled';
  const rawBudget = (explicitEnabled && body?.thinking?.budget_tokens !== undefined && Number.isFinite(Number(body.thinking.budget_tokens)))
    ? Math.floor(Number(body.thinking.budget_tokens))
    : null;
  const maxOut = (maxOutputTokens !== null && maxOutputTokens !== undefined && Number.isFinite(Number(maxOutputTokens)) && Number(maxOutputTokens) > 0)
    ? Math.floor(Number(maxOutputTokens))
    : null;

  const model = String(bareModel || '');
  const isGen3Plus = /^gemini-(?:[3-9]|helium)/i.test(model);
  const isGen25 = /^gemini-2\.5/i.test(model);

  if (isGen3Plus) {
    if (explicitDisabled) {
      if (thinkingCaps?.noMinimalThinkingLevel) return { config: undefined, ...sent };
      return {
        config: { thinkingLevel: 'minimal' },
        sentThinkingConfig: true,
        sentZeroThinkingBudget: false,
        sentMinimalThinkingLevel: true,
      };
    }
    if (rawEffort === 'minimal') {
      if (thinkingCaps?.noMinimalThinkingLevel) return { config: undefined, ...sent };
      return {
        config: { thinkingLevel: 'minimal', includeThoughts: true },
        sentThinkingConfig: true,
        sentZeroThinkingBudget: false,
        sentMinimalThinkingLevel: true,
      };
    }
    if (rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' || rawEffort === 'xhigh' || rawEffort === 'max') {
      const level = (rawEffort === 'xhigh' || rawEffort === 'max') ? 'high' : rawEffort;
      return {
        config: { thinkingLevel: level, includeThoughts: true },
        sentThinkingConfig: true,
        sentZeroThinkingBudget: false,
        sentMinimalThinkingLevel: false,
      };
    }
    if (rawBudget !== null) {
      const level = rawBudget < 2048 ? 'low' : (rawBudget <= 8192 ? 'medium' : 'high');
      return {
        config: { thinkingLevel: level, includeThoughts: true },
        sentThinkingConfig: true,
        sentZeroThinkingBudget: false,
        sentMinimalThinkingLevel: false,
      };
    }
    return {
      config: { includeThoughts: true },
      sentThinkingConfig: true,
      sentZeroThinkingBudget: false,
      sentMinimalThinkingLevel: false,
    };
  }

  if (isGen25) {
    if (explicitDisabled) {
      if (thinkingCaps?.noZeroThinkingBudget) return { config: undefined, ...sent };
      return {
        config: { thinkingBudget: 0 },
        sentThinkingConfig: true,
        sentZeroThinkingBudget: true,
        sentMinimalThinkingLevel: false,
      };
    }
    let budget = null;
    if (rawEffort === 'low') budget = 2048;
    else if (rawEffort === 'medium') budget = 8192;
    else if (rawEffort === 'high') budget = 16384;
    else if (rawEffort === 'xhigh' || rawEffort === 'max') budget = 24576;
    else if (rawBudget !== null) budget = Math.min(32768, Math.max(128, rawBudget));

    if (budget !== null) {
      if (maxOut !== null) {
        if (maxOut <= 128) {
          return {
            config: { includeThoughts: true },
            sentThinkingConfig: true,
            sentZeroThinkingBudget: false,
            sentMinimalThinkingLevel: false,
          };
        }
        budget = Math.min(budget, maxOut - 1);
      }
      return {
        config: { thinkingBudget: budget, includeThoughts: true },
        sentThinkingConfig: true,
        sentZeroThinkingBudget: false,
        sentMinimalThinkingLevel: false,
      };
    }
    return {
      config: { includeThoughts: true },
      sentThinkingConfig: true,
      sentZeroThinkingBudget: false,
      sentMinimalThinkingLevel: false,
    };
  }

  // 其他型号：仅显式开启思考时尝试下发
  if (!explicitDisabled && (explicitEnabled || rawBudget !== null || (rawEffort && rawEffort !== 'none'))) {
    const cfg = { includeThoughts: true };
    if (rawBudget !== null) {
      let b = Math.min(32768, Math.max(128, rawBudget));
      if (maxOut !== null) {
        if (maxOut > 128) cfg.thinkingBudget = Math.min(b, maxOut - 1);
      } else {
        cfg.thinkingBudget = b;
      }
    }
    return {
      config: cfg,
      sentThinkingConfig: true,
      sentZeroThinkingBudget: false,
      sentMinimalThinkingLevel: false,
    };
  }
  return { config: undefined, ...sent };
}

export function classifyGemini400Degrade(errText, sentFeatures = {}, activeCaps = {}) {
  const s = String(errText || '');
  if (!s) return null;
  if (
    sentFeatures.sentZeroThinkingBudget
    && !activeCaps.noZeroThinkingBudget
    && /thinking[_ ]?budget|budget|thinking/i.test(s)
  ) {
    return 'noZeroThinkingBudget';
  }
  if (
    sentFeatures.sentMinimalThinkingLevel
    && !activeCaps.noMinimalThinkingLevel
    && /thinking[_ ]?level|minimal/i.test(s)
  ) {
    return 'noMinimalThinkingLevel';
  }
  if (
    sentFeatures.sentFunctionCallId
    && !activeCaps.stripFunctionCallId
    && /unknown name\s*["']?id["']?|cannot find field\s*["']?id["']?|(?:function[_ ]?call|function[_ ]?response)[^.\n]{0,40}\bid\b|\bid\b[^.\n]{0,40}(?:function[_ ]?call|function[_ ]?response)/i.test(s)
  ) {
    return 'stripFunctionCallId';
  }
  if (
    sentFeatures.sentThoughtSignature
    && !activeCaps.stripThoughtSignature
    && /thought[_ ]?signature/i.test(s)
  ) {
    return 'stripThoughtSignature';
  }
  if (
    sentFeatures.sentThinkingConfig
    && !activeCaps.noThinkingConfig
    && /thinking[_ ]?config|thinking[_ ]?level|thinking[_ ]?budget|include[_ ]?thoughts|thinking is not supported|does not support thinking/i.test(s)
  ) {
    return 'noThinkingConfig';
  }
  return null;
}

// ── 入站 Anthropic → Gemini 请求转换 ────────────────────────────────────────

function normalizeImageMime(rawMime) {
  const base = String(rawMime || '').split(';')[0].trim().toLowerCase();
  return base;
}

export function measureAndCheckInlineData(messages) {
  let total = 0;
  const checkBlock = (b, insideToolResult = false) => {
    if (!b || typeof b !== 'object') return null;
    if ((b.type === 'image' || b.type === 'document') && b.source?.type === 'base64' && typeof b.source.data === 'string') {
      const charLen = b.source.data.length;
      const byteLen = Buffer.byteLength(b.source.data, 'utf8');
      const size = Math.max(charLen, byteLen);
      if (size > MAX_INLINE_DATA_CHARS) {
        return { error: 'INLINE_DATA_TOO_LARGE', message: '单个内联图片或文档超过 16 MiB 上限' };
      }
      total += size;
      if (total > MAX_TOTAL_INLINE_DATA_CHARS) {
        return { error: 'INLINE_DATA_TOO_LARGE', message: '单次请求内联图片或文档总大小超过 24 MiB 上限' };
      }
    }
    // 仅允许展开 1 层 tool_result.content，严禁嵌套 tool_result 递归放大
    if (!insideToolResult && b.type === 'tool_result' && Array.isArray(b.content)) {
      for (const inner of b.content) {
        const hit = checkBlock(inner, true);
        if (hit) return hit;
      }
    }
    return null;
  };
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      const hit = checkBlock(b, false);
      if (hit) return hit;
    }
  }
  return null;
}

function systemToInstruction(system) {
  if (typeof system === 'string') {
    return system.trim() ? { parts: [{ text: system }] } : undefined;
  }
  if (Array.isArray(system)) {
    const parts = [];
    for (const b of system) {
      const s = typeof b === 'string' ? b : (b?.type === 'text' || b?.text ? String(b.text || '') : '');
      if (s.trim().length > 0) parts.push({ text: s });
    }
    return parts.length > 0 ? { parts } : undefined;
  }
  return undefined;
}

function imageBlockToGeminiPart(block) {
  const src = block?.source;
  if (!src || typeof src !== 'object') {
    return { text: '[图片已忽略：无效图片来源]' };
  }
  if (src.type === 'url') {
    return { text: '[图片链接已忽略：原生 Gemini 代理仅支持内联 base64 图片]' };
  }
  if (src.type !== 'base64' || typeof src.data !== 'string' || !src.data) {
    return { text: '[图片已忽略：不支持的图片格式]' };
  }
  const mime = normalizeImageMime(src.media_type);
  if (!ALLOWED_GEMINI_IMAGE_MIMES.has(mime)) {
    return { text: `[图片已忽略：不支持的图片格式 (${src.media_type || 'unknown'})]` };
  }
  return { inlineData: { mimeType: mime, data: src.data } };
}

function documentBlockToGeminiPart(block) {
  const src = block?.source;
  const title = block?.title || src?.file_name || 'document';
  const rawMedia = src?.media_type || 'unknown';
  const mime = normalizeImageMime(rawMedia);
  if (src?.type === 'base64' && mime === 'application/pdf' && typeof src.data === 'string' && src.data) {
    return { inlineData: { mimeType: 'application/pdf', data: src.data } };
  }
  return { text: `[document attachment: ${title} (${rawMedia}) — content omitted]` };
}

function extractToolResultContent(content) {
  const textParts = [];
  const extraParts = [];
  if (typeof content === 'string') {
    textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (typeof item === 'string') {
        textParts.push(item);
      } else if (item && typeof item === 'object') {
        if (item.type === 'text' && typeof item.text === 'string') {
          textParts.push(item.text);
        } else if (item.type === 'image') {
          const part = imageBlockToGeminiPart(item);
          if (part.inlineData) extraParts.push(part);
          else textParts.push(part.text);
        } else if (item.type === 'document') {
          const part = documentBlockToGeminiPart(item);
          if (part.inlineData) extraParts.push(part);
          else textParts.push(part.text);
        } else {
          try { textParts.push(JSON.stringify(item)); } catch {}
        }
      }
    }
  } else if (content !== null && content !== undefined) {
    try { textParts.push(JSON.stringify(content)); } catch { textParts.push(String(content)); }
  }
  return { text: textParts.join('\n'), extraParts };
}

function normalizeIncomingBlocks(msg) {
  const role = msg?.role === 'assistant' ? 'model' : 'user';
  const raw = msg?.content;
  const blocks = [];
  if (typeof raw === 'string') {
    if (raw.trim() !== '') blocks.push({ type: 'text', text: raw });
  } else if (Array.isArray(raw)) {
    for (const b of raw) {
      if (typeof b === 'string') {
        if (b.trim() !== '') blocks.push({ type: 'text', text: b });
        continue;
      }
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') {
        if (typeof b.text === 'string' && b.text.trim() !== '') blocks.push(b);
      } else if (b.type === 'thinking') {
        if (role === 'model' && typeof b.thinking === 'string' && b.thinking.trim() !== '') blocks.push(b);
      } else if (b.type === 'tool_use' || b.type === 'tool_result' || b.type === 'image' || b.type === 'document') {
        blocks.push(b);
      }
    }
  }
  return { role, blocks };
}

function reorderSandwichedTextUserTurns(msgs) {
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i];
    if (m.role !== 'model') continue;
    const toolIds = m.blocks.filter((b) => b.type === 'tool_use' && b.id).map((b) => b.id);
    if (toolIds.length === 0) continue;
    const next = msgs[i + 1];
    if (!next || next.role !== 'user') continue;
    if (next.blocks.some((b) => b.type === 'tool_result' || b.type === 'tool_use')) continue;
    const textTurns = [];
    let j = i + 1;
    while (j < msgs.length) {
      const cand = msgs[j];
      if (cand.role !== 'user') break;
      if (cand.blocks.some((b) => b.type === 'tool_result')) {
        if (textTurns.length > 0 && cand.blocks.some((b) => b.type === 'tool_result' && toolIds.includes(b.tool_use_id))) {
          msgs.splice(i + 1, textTurns.length);
          msgs.splice(i + 2, 0, ...textTurns);
        }
        break;
      }
      const pureText = cand.blocks.length > 0 && cand.blocks.every((b) => b.type === 'text');
      if (!pureText) break;
      textTurns.push(cand);
      j += 1;
    }
  }
}

function mapToolChoice(toolChoice) {
  if (!toolChoice || typeof toolChoice !== 'object') return undefined;
  if (toolChoice.type === 'auto') return { functionCallingConfig: { mode: 'AUTO' } };
  if (toolChoice.type === 'any') return { functionCallingConfig: { mode: 'ANY' } };
  if (toolChoice.type === 'none') return { functionCallingConfig: { mode: 'NONE' } };
  if (toolChoice.type === 'tool' && typeof toolChoice.name === 'string' && toolChoice.name.trim()) {
    return {
      functionCallingConfig: {
        mode: 'ANY',
        allowedFunctionNames: [toolChoice.name],
      },
    };
  }
  return undefined;
}

export function anthropicToGeminiRequest(body, {
  bareModel = '',
  originHash = '',
  sigStore = null,
  stripFunctionCallId = false,
  stripThoughtSignature = false,
  thinkingCaps = {},
  includeGenerationConfig = true,
} = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const inlineErr = measureAndCheckInlineData(messages);
  if (inlineErr) return inlineErr;

  // 阶段 A：过滤空块、保守夹文本重排、合并相邻同角色
  const normalized = [];
  for (const rawMsg of messages) {
    const item = normalizeIncomingBlocks(rawMsg);
    if (item.blocks.length === 0) continue;
    normalized.push(item);
  }
  reorderSandwichedTextUserTurns(normalized);

  const merged = [];
  for (const item of normalized) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === item.role) {
      prev.blocks.push(...item.blocks);
    } else {
      merged.push({ role: item.role, blocks: [...item.blocks] });
    }
  }

  // 阶段 B：逐轮转换为 Gemini contents（紧邻工具精确配对 + prevUserDigest 签名回填）
  const contents = [];
  let lastUserDigest = '';
  let prevModelToolUses = null; // Array<{ id, name }> | null
  let sentFunctionCallId = false;
  let sentThoughtSignature = false;

  const pushUserTurn = (parts) => {
    if (!parts.length) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === 'user') {
      prev.parts.push(...parts);
      lastUserDigest = computePrevUserDigest(prev);
    } else {
      const turn = { role: 'user', parts };
      contents.push(turn);
      lastUserDigest = computePrevUserDigest(turn);
    }
  };

  const makeStubResponses = (toolUses) => toolUses.map((tu) => {
    if (!stripFunctionCallId && tu.id) sentFunctionCallId = true;
    return {
      functionResponse: {
        ...(!stripFunctionCallId && tu.id ? { id: tu.id } : {}),
        name: tu.name,
        response: { output: '(tool result fed via system context)' },
      },
    };
  });

  for (let i = 0; i < merged.length; i += 1) {
    const cur = merged[i];
    if (cur.role === 'user') {
      const expectedMap = new Map();
      if (prevModelToolUses && prevModelToolUses.length > 0) {
        prevModelToolUses.forEach((tu, index) => {
          if (tu.id && !expectedMap.has(tu.id)) {
            expectedMap.set(tu.id, { name: tu.name, index });
          }
        });
      }
      const consumedIds = new Set();
      const matchedMap = new Map();
      const otherParts = [];

      for (const b of cur.blocks) {
        if (b.type === 'tool_result') {
          const tid = typeof b.tool_use_id === 'string' ? b.tool_use_id : '';
          const { text, extraParts } = extractToolResultContent(b.content);
          if (tid && expectedMap.has(tid) && !consumedIds.has(tid)) {
            consumedIds.add(tid);
            const expected = expectedMap.get(tid);
            if (!stripFunctionCallId) sentFunctionCallId = true;
            const response = b.is_error === true
              ? { error: text, is_error: true }
              : { output: text };
            matchedMap.set(tid, {
              functionResponse: {
                ...(!stripFunctionCallId ? { id: tid } : {}),
                name: expected.name,
                response,
              },
            });
            otherParts.push(...extraParts);
          } else {
            // 重复 ID / 错轮迟到 / 全局孤立 tool_result 一律降级为普通文本 part
            const labelId = tid || 'unknown';
            otherParts.push({ text: `[tool_result (${labelId}): ${text}]` });
            otherParts.push(...extraParts);
          }
        } else if (b.type === 'text') {
          if (typeof b.text === 'string' && b.text.trim() !== '') {
            otherParts.push({ text: b.text });
          }
        } else if (b.type === 'image') {
          otherParts.push(imageBlockToGeminiPart(b));
        } else if (b.type === 'document') {
          otherParts.push(documentBlockToGeminiPart(b));
        }
      }

      const finalParts = [];
      if (prevModelToolUses && prevModelToolUses.length > 0) {
        for (const tu of prevModelToolUses) {
          if (tu.id && matchedMap.has(tu.id)) {
            finalParts.push(matchedMap.get(tu.id));
          } else {
            if (!stripFunctionCallId && tu.id) sentFunctionCallId = true;
            finalParts.push({
              functionResponse: {
                ...(!stripFunctionCallId && tu.id ? { id: tu.id } : {}),
                name: tu.name,
                response: { output: '(tool result fed via system context)' },
              },
            });
          }
        }
      }
      finalParts.push(...otherParts);
      prevModelToolUses = null;
      pushUserTurn(finalParts);
    } else {
      // cur.role === 'model'
      if (prevModelToolUses && prevModelToolUses.length > 0) {
        pushUserTurn(makeStubResponses(prevModelToolUses));
        prevModelToolUses = null;
      }

      const parts = [];
      const orderedToolUses = [];
      let anyFcHit = false;
      let firstFcPartIdx = -1;

      for (const b of cur.blocks) {
        if (b.type === 'thinking') {
          if (!stripThoughtSignature && sigStore && originHash) {
            const sig = sigStore.get(makeThoughtSigKey(originHash, lastUserDigest, b.thinking));
            if (sig) {
              sentThoughtSignature = true;
              parts.push({ text: b.thinking, thought: true, thoughtSignature: sig });
            }
          }
          // 无本 Origin 有效签名的历史 thinking 块直接省略不发，绝不发裸 { text, thought: true }
        } else if (b.type === 'text') {
          if (typeof b.text === 'string' && b.text.trim() !== '') {
            const part = { text: b.text };
            if (!stripThoughtSignature && sigStore && originHash) {
              const sig = sigStore.get(makeTextSigKey(originHash, lastUserDigest, b.text));
              if (sig) {
                part.thoughtSignature = sig;
                sentThoughtSignature = true;
              }
            }
            parts.push(part);
          }
        } else if (b.type === 'tool_use') {
          const name = typeof b.name === 'string' ? b.name : '';
          if (!name) continue;
          const id = typeof b.id === 'string' ? b.id : '';
          const args = isPlainObject(b.input) ? b.input : {};
          if (!stripFunctionCallId && id) sentFunctionCallId = true;
          const fcPart = {
            functionCall: {
              ...(!stripFunctionCallId && id ? { id } : {}),
              name,
              args,
            },
          };
          if (!stripThoughtSignature && sigStore && originHash && id) {
            const sig = sigStore.get(makeFcSigKey(originHash, id));
            if (sig) {
              fcPart.thoughtSignature = sig;
              sentThoughtSignature = true;
              anyFcHit = true;
            }
          }
          if (firstFcPartIdx === -1) firstFcPartIdx = parts.length;
          parts.push(fcPart);
          orderedToolUses.push({ id, name });
        }
      }

      if (!stripThoughtSignature && parts.length > 0) {
        const turnSig = (sigStore && originHash)
          ? sigStore.get(makeTurnTailSigKey(originHash, lastUserDigest, orderedToolUses.map((t) => t.id).filter(Boolean)))
          : null;
        if (turnSig) {
          parts.push({ text: '', thoughtSignature: turnSig });
          sentThoughtSignature = true;
        } else if (orderedToolUses.length > 0 && !anyFcHit && firstFcPartIdx >= 0) {
          parts[firstFcPartIdx].thoughtSignature = SKIP_THOUGHT_SIGNATURE_VALIDATOR;
          sentThoughtSignature = true;
        }
      }

      if (parts.length === 0) continue;

      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'model') {
        prev.parts.push(...parts);
      } else {
        contents.push({ role: 'model', parts });
      }
      prevModelToolUses = orderedToolUses.length > 0 ? orderedToolUses : null;
    }
  }

  if (prevModelToolUses && prevModelToolUses.length > 0) {
    pushUserTurn(makeStubResponses(prevModelToolUses));
    prevModelToolUses = null;
  }

  if (contents.length === 0) {
    return { error: 'EMPTY_CONTENTS', message: '请求消息为空或仅包含空白内容' };
  }

  if (contents[0].role === 'model') {
    contents.unshift({ role: 'user', parts: [{ text: '(conversation continued)' }] });
  }

  const req = { contents };
  const sysInst = systemToInstruction(body?.system);
  if (sysInst) req.systemInstruction = sysInst;

  const tools = buildGeminiTools(body?.tools);
  if (tools) req.tools = tools;

  const toolConfig = mapToolChoice(body?.tool_choice);
  if (toolConfig && tools) req.toolConfig = toolConfig;

  let sentThinkingConfig = false;
  let sentZeroThinkingBudget = false;
  let sentMinimalThinkingLevel = false;

  if (includeGenerationConfig) {
    const genCfg = {};
    const maxTok = Number(body?.max_tokens);
    const hasMaxTok = Number.isFinite(maxTok) && maxTok > 0;
    if (hasMaxTok) genCfg.maxOutputTokens = Math.floor(maxTok);
    if (typeof body?.temperature === 'number' && Number.isFinite(body.temperature)) {
      genCfg.temperature = body.temperature;
    }
    if (typeof body?.top_p === 'number' && Number.isFinite(body.top_p)) {
      genCfg.topP = body.top_p;
    }
    if (typeof body?.top_k === 'number' && Number.isFinite(body.top_k) && Number.isInteger(body.top_k)) {
      genCfg.topK = body.top_k;
    }
    if (Array.isArray(body?.stop_sequences)) {
      const stops = body.stop_sequences
        .filter((s) => typeof s === 'string' && s.length > 0)
        .slice(0, MAX_STOP_SEQUENCES);
      if (stops.length > 0) genCfg.stopSequences = stops;
    }
    const thinkingRes = buildGeminiThinkingConfig(body, bareModel, hasMaxTok ? Math.floor(maxTok) : null, thinkingCaps);
    if (thinkingRes.config) {
      genCfg.thinkingConfig = thinkingRes.config;
      sentThinkingConfig = thinkingRes.sentThinkingConfig;
      sentZeroThinkingBudget = thinkingRes.sentZeroThinkingBudget;
      sentMinimalThinkingLevel = thinkingRes.sentMinimalThinkingLevel;
    }
    if (Object.keys(genCfg).length > 0) req.generationConfig = genCfg;
  }

  return {
    request: req,
    sentFeatures: {
      sentThinkingConfig,
      sentZeroThinkingBudget,
      sentMinimalThinkingLevel,
      sentFunctionCallId,
      sentThoughtSignature,
    },
  };
}

// ── 响应 usageMetadata 累计覆盖与错误前置归一 ───────────────────────────────

export function createGeminiUsageAccumulator() {
  return {
    promptTokenCount: undefined,
    cachedContentTokenCount: undefined,
    candidatesTokenCount: undefined,
    thoughtsTokenCount: undefined,
    issues: [],
  };
}

export function updateGeminiUsageAccumulator(acc, meta) {
  if (!acc || !meta || typeof meta !== 'object') return;
  for (const field of ['promptTokenCount', 'cachedContentTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount']) {
    if (!Object.hasOwn(meta, field) || meta[field] === undefined) continue;
    const v = meta[field];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      acc[field] = Math.floor(v);
    } else if (v !== null && !acc.issues.includes(`invalid_${field}`)) {
      acc.issues.push(`invalid_${field}`);
    }
  }
}

export function finalizeGeminiAnthropicUsage(acc, { outputZero = false } = {}) {
  const cached = acc?.cachedContentTokenCount ?? 0;
  const prompt = acc?.promptTokenCount ?? 0;
  const candidates = acc?.candidatesTokenCount ?? 0;
  const thoughts = acc?.thoughtsTokenCount ?? 0;
  const out = {
    input_tokens: Math.max(0, prompt - cached),
    output_tokens: outputZero ? 0 : (candidates + thoughts),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
  if (acc?.issues?.length) {
    out.ccgui_usage = { codes: [...acc.issues], raw: { prompt, cached, candidates, thoughts } };
  }
  return out;
}

export function mapGeminiFinishReason(finishReason, hasToolUse) {
  if (hasToolUse) return 'tool_use';
  if (finishReason === 'MAX_TOKENS') return 'max_tokens';
  return 'end_turn';
}

export function extractGeminiUpstreamError(rawTextOrObj, httpStatus = 500) {
  let parsed = null;
  let rawStr = '';
  if (typeof rawTextOrObj === 'string') {
    rawStr = rawTextOrObj;
    const trimmed = rawTextOrObj.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { parsed = JSON.parse(trimmed); } catch {}
    }
  } else if (rawTextOrObj && typeof rawTextOrObj === 'object') {
    parsed = rawTextOrObj;
    try { rawStr = JSON.stringify(rawTextOrObj); } catch { rawStr = ''; }
  }

  let errObj = null;
  if (Array.isArray(parsed) && parsed.length > 0 && isPlainObject(parsed[0]) && isPlainObject(parsed[0].error)) {
    errObj = parsed[0].error;
  } else if (isPlainObject(parsed) && isPlainObject(parsed.error)) {
    errObj = parsed.error;
  }

  let embeddedCode = null;
  if (Number.isInteger(errObj?.code) && errObj.code >= 400 && errObj.code <= 599) {
    embeddedCode = errObj.code;
  } else if (typeof errObj?.code === 'string' && /^\s*\d+\s*$/.test(errObj.code)) {
    const n = Number(errObj.code);
    if (Number.isInteger(n) && n >= 400 && n <= 599) embeddedCode = n;
  }
  const baseStatus = (httpStatus === undefined || httpStatus === null)
    ? (embeddedCode ?? 502)
    : (Number.isInteger(httpStatus) ? httpStatus : (embeddedCode ?? 500));
  let effectiveStatus = baseStatus;
  let retryAfterSec = null;
  let isDailyQuota = false;
  const codes = [];
  if (typeof errObj?.code === 'string' && errObj.code.trim() !== '' && !/^\s*\d+\s*$/.test(errObj.code)) {
    codes.push(errObj.code.trim());
  }
  if (typeof errObj?.type === 'string' && errObj.type.trim() !== '') {
    const t = errObj.type.trim();
    if (!codes.includes(t)) codes.push(t);
  }

  const grpcStatus = typeof errObj?.status === 'string' ? errObj.status.trim().toUpperCase() : '';
  const message = (typeof errObj?.message === 'string' && errObj.message.trim())
    ? errObj.message
    : rawStr.slice(0, 1024);

  if (errObj && Array.isArray(errObj.details)) {
    for (const d of errObj.details) {
      if (!isPlainObject(d)) continue;
      const typeStr = typeof d['@type'] === 'string' ? d['@type'] : '';

      // google.rpc.ErrorInfo（仅外层 400+INVALID_ARGUMENT 或 401/403）
      if (
        (typeStr === 'type.googleapis.com/google.rpc.ErrorInfo' || typeStr.endsWith('/google.rpc.ErrorInfo'))
        && ((baseStatus === 400 && grpcStatus === 'INVALID_ARGUMENT') || baseStatus === 401 || baseStatus === 403)
      ) {
        const reason = typeof d.reason === 'string' ? d.reason.trim().toUpperCase() : '';
        if (API_KEY_INVALID_REASONS.has(reason)) {
          effectiveStatus = 401;
          if (!codes.includes('invalid_api_key')) codes.push('invalid_api_key');
        } else if (API_KEY_FORBIDDEN_REASONS.has(reason)) {
          effectiveStatus = 403;
        }
      }

      // google.rpc.RetryInfo
      if (
        (typeStr === 'type.googleapis.com/google.rpc.RetryInfo' || typeStr.endsWith('/google.rpc.RetryInfo'))
        && typeof d.retryDelay === 'string'
      ) {
        const m = RETRY_DELAY_RE.exec(d.retryDelay.trim());
        if (m) {
          const sec = Number(m[1]);
          if (Number.isFinite(sec) && sec > 0) {
            retryAfterSec = Math.min(600, Math.max(1, Math.ceil(sec)));
          }
        }
      }

      // google.rpc.QuotaFailure（仅 429 / RESOURCE_EXHAUSTED，严禁扫自然语言 description/message）
      if (
        (typeStr === 'type.googleapis.com/google.rpc.QuotaFailure' || typeStr.endsWith('/google.rpc.QuotaFailure'))
        && (baseStatus === 429 || grpcStatus === 'RESOURCE_EXHAUSTED')
        && Array.isArray(d.violations)
      ) {
        for (const v of d.violations) {
          if (!isPlainObject(v)) continue;
          const qid = typeof v.quotaId === 'string' ? v.quotaId : '';
          const qm = typeof v.quotaMetric === 'string' ? v.quotaMetric : '';
          if (DAILY_QUOTA_RE.test(qid) || DAILY_QUOTA_RE.test(qm)) {
            isDailyQuota = true;
            if (!codes.includes('quota_exceeded')) codes.push('quota_exceeded');
          }
        }
      }
    }
  }

  if (effectiveStatus === 400 && grpcStatus === 'RESOURCE_EXHAUSTED') {
    effectiveStatus = 429;
  }

  const hasStructuredError = Boolean(
    errObj && (
      (typeof errObj.message === 'string' && errObj.message.trim() !== '')
      || embeddedCode !== null
      || (typeof errObj.status === 'string' && errObj.status.trim() !== '')
      || codes.length > 0
    ),
  );

  return {
    hasStructuredError,
    embeddedCode,
    httpStatus: baseStatus,
    effectiveStatus,
    grpcStatus,
    message,
    codes,
    retryAfterSec,
    isDailyQuota,
  };
}
