// r240:两个本机代理(openai-proxy.js / anthropic-proxy.js)共用的上游报错处理。
// 放:报错提取(格式表)、错误归类(含额度类与 10 秒时限)、控制字符清理、Key 打码、按码点截断、
// 第 3 类摘要(r178b,从 openai-proxy.js 迁来)、唯一的错误写出口。
// 只用 Node 内置能力、不 import 项目里的其它文件:常驻代理的固化副本按相对 import 收依赖闭包,
// 这个文件不再往闭包里带别的文件。
// 报错文字的固定顺序:提取 → 归类 → 清理 → 打码 → 截断(所有截断都在打码之后)。

export const UNRECOGNIZED_PREFIX = '上游返回了无法识别的响应(HTTP 200):';
export const SUMMARY_EMPTY = '响应体为空';
export const SUMMARY_NO_TEXT = '响应体没有可读文字';
export const SUMMARY_NO_DATA_LINES = '流里没有任何数据行';
// 报错对象无法转成文字、或报错出口中途出错时的固定文案(安全复审 R240-5)
export const MESSAGE_UNPROCESSABLE = '上游的报错内容无法处理';
export const MESSAGE_MAX_CODEPOINTS = 500;
export const SLOW_ERROR_MS = 10000; // 从代理收到请求到决定回错误超过这么久,一律加 x-should-retry:false
export const ERROR_BODY_MAX_BYTES = 256 * 1024; // 读服务商非 2xx 响应体的上限
export const UNREC_MAX_UNITS = 65536; // 逐行解析服务商正文时,不认识的内容最多累计这么多 UTF-16 码元
// 逐行解析的失败上限(安全复审重要 1):解析失败到这么多次、或不认识的内容累计到 UNREC_MAX_UNITS,就不再往下解析,
// 当正文在这里结束。正常的流碰不到;不设上限时,16MB 的构造正文(首行 data: x,其后全是 a)会让一次同步处理卡住整个后端十几秒。
export const PARSE_FAIL_MAX = 1024;
const SUMMARY_MAX_CODEPOINTS = 300;
// 安全审计重要 2:清理、打码之前先截的有界窗口(UTF-16 码元)。清理与打码对整段同步扫描,服务商回超大正文时会卡住
// 事件循环;报错文字最终最多 500 码点,64K 码元足够。窗口切口处凭证的残段不少于 8 字时照样被遮,不足 8 字则不构成连续 8 字。
const SCAN_WINDOW_UNITS = 65536;
function scanWindow(s) {
  if (s.length <= SCAN_WINDOW_UNITS) return s;
  const last = s.charCodeAt(SCAN_WINDOW_UNITS - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? SCAN_WINDOW_UNITS - 1 : SCAN_WINDOW_UNITS); // 不留半个代理对
}
const SUMMARY_MSG_FIELDS = ['error', 'msg', 'message', 'detail', 'error_msg']; // r178b 摘要的取值顺序,保持不变

export function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
const nonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

// ── 清理与截断 ───────────────────────────────────────────────────────────────
// 报错文字的清理:保留 \n \t;删掉其余 C0(含 ESC、\r)、DEL、C1、零宽 U+200B-200F 与 U+FEFF、
// 双向控制符 U+202A-202E 与 U+2066-2069(防止终端转义与界面里的文字方向被篡改)。
const MESSAGE_STRIP_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
export function cleanMessageText(s) {
  return String(s ?? '').replace(MESSAGE_STRIP_RE, '');
}

// 按 Unicode 码点截断(按 UTF-16 码元截会把代理对切成半个字符)。for...of 逐码点走,到上限即停。
export function truncateCodePoints(s, max) {
  const t = String(s ?? '');
  if (t.length <= max) return t; // 码元数不超过上限时码点数必然也不超过
  let units = 0;
  let count = 0;
  for (const ch of t) {
    if (count === max) return t.slice(0, units);
    units += ch.length;
    count++;
  }
  return t;
}

// ── Key 打码(方案第 5 节)──────────────────────────────────────────────────────
// secrets:单个字符串或字符串数组(本次请求实际发出的凭证 + 配置里的 Key)。去重、去掉少于 4 字的。
function normalizeSecrets(secrets) {
  const list = Array.isArray(secrets) ? secrets : [secrets];
  const out = [];
  for (const s of list) if (typeof s === 'string' && s.length >= 4 && !out.includes(s)) out.push(s);
  return out;
}

// 长度 ≥ 8 的凭证:任意连续 8 字片段的每一处出现都标记;4-7 字的短凭证整串匹配;少于 4 字不处理
// (误伤面过大)。区分大小写。每段连续被标记的文字换成 ***。编码后的 Key 只要还剩连续 8 字原文就被遮住。
export function redactSecrets(text, secrets) {
  const t = typeof text === 'string' ? text : String(text ?? '');
  const list = normalizeSecrets(secrets);
  if (!t || list.length === 0) return t;
  const marks = new Uint8Array(t.length);
  let any = false;
  const seen = new Set();
  const markAll = (frag) => {
    if (seen.has(frag)) return;
    seen.add(frag);
    for (let p = t.indexOf(frag); p !== -1; p = t.indexOf(frag, p + 1)) {
      marks.fill(1, p, p + frag.length);
      any = true;
    }
  };
  for (const s of list) {
    if (s.length < 8) { markAll(s); continue; }
    for (let i = 0; i + 8 <= s.length; i++) markAll(s.slice(i, i + 8));
  }
  if (!any) return t;
  let out = '';
  for (let i = 0; i < t.length;) {
    const start = i;
    if (marks[i]) {
      while (i < t.length && marks[i]) i++;
      out += '***';
    } else {
      while (i < t.length && !marks[i]) i++;
      out += t.slice(start, i);
    }
  }
  return out;
}

// JSON 体:解析时逐个字符串值打码(键名不动)。JSON 转义(\/、+ 等)在解析时已还原,所以不单列。
// 返回 { value, changed };不是合法 JSON(或嵌套过深解析失败)返回 null,由调用方按非 JSON 处理。
export function parseJsonRedacted(text, secrets) {
  let changed = false;
  try {
    const value = JSON.parse(text, (_k, v) => {
      if (typeof v !== 'string') return v;
      const r = redactSecrets(v, secrets);
      if (r !== v) changed = true;
      return r;
    });
    return { value, changed };
  } catch {
    return null;
  }
}

// ── 第 3 类摘要(r178b 迁来;顺序为 取原因 → 截 64K 窗口 → 清理 → 打码 → 截断)────────────────
const HTML_TAG_RE = /<\/?[a-z!][^<>]*>/gi; // 排除 `<`:每次尝试最多扫到下一个 `<` 或 `>`,整体线性
const HTML_TAG_TEST_RE = /<\/?[a-z!][^<>]*>/i;
const HTML_BLOCKS = [['<script', '</script'], ['<style', '</style'], ['<!--', '-->']];

// 只把 A-Z 变小写:与原文逐码元对齐(toLowerCase 对个别字符会改变长度,下标就对不上了)。
function asciiLower(s) {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}
// script / style / 注释整段删掉(用 indexOf 找开始与结束,线性);找不到结束就删到末尾。
function removeHtmlBlocks(s) {
  const lower = asciiLower(s);
  const next = HTML_BLOCKS.map(([open]) => lower.indexOf(open));
  let out = '';
  let i = 0;
  for (;;) {
    let k = -1;
    for (let b = 0; b < HTML_BLOCKS.length; b++) {
      if (next[b] !== -1 && next[b] < i) next[b] = lower.indexOf(HTML_BLOCKS[b][0], i);
      if (next[b] !== -1 && (k === -1 || next[b] < next[k])) k = b;
    }
    if (k === -1) { out += s.slice(i); break; }
    const start = next[k];
    out += s.slice(i, start) + ' ';
    const [open, close] = HTML_BLOCKS[k];
    const end = lower.indexOf(close, start + open.length);
    if (end === -1) break;
    const gt = close === '-->' ? end + close.length - 1 : lower.indexOf('>', end + close.length);
    if (gt === -1) break;
    i = gt + 1;
  }
  return out;
}
export function stripHtml(s) {
  return removeHtmlBlocks(s).replace(HTML_TAG_RE, ' ').replace(/&nbsp;/gi, ' ').replace(/[<>]/g, ' ');
}
export function looksLikeHtml(s) {
  if (HTML_TAG_TEST_RE.test(s)) return true;
  const lower = asciiLower(s);
  return HTML_BLOCKS.some(([open]) => lower.includes(open));
}
// 摘要用的清理:常见空白控制符当空白;其余控制字符、零宽与双向控制符删掉;压空白、去首尾。
function cleanSummaryText(s) {
  return s.replace(/[\t\n\v\f\r]/g, ' ').replace(MESSAGE_STRIP_RE, '').replace(/\s+/g, ' ').trim();
}
export function pickUpstreamMsg(obj) {
  for (const f of SUMMARY_MSG_FIELDS) {
    const v = obj[f];
    if (nonEmptyString(v)) return v;
  }
  return null;
}

// 上游原文 → 摘要(不带前缀,最多 300 码点,超出加省略号)。调用方已解析出 JSON 时直接传对象。
export function summarizeUpstreamBody(textOrParsed, secrets) {
  let text;
  if (textOrParsed !== null && typeof textOrParsed === 'object') {
    const picked = isPlainObject(textOrParsed) ? pickUpstreamMsg(textOrParsed) : null;
    if (picked !== null) text = picked;
    else { try { text = JSON.stringify(textOrParsed); } catch { text = ''; } }
  } else {
    text = typeof textOrParsed === 'string' ? textOrParsed : String(textOrParsed ?? '');
    const trimmed = text.trim();
    if (!trimmed) return SUMMARY_EMPTY;
    if (trimmed[0] === '{') {
      try {
        const j = JSON.parse(trimmed);
        const picked = isPlainObject(j) ? pickUpstreamMsg(j) : null;
        if (picked !== null) text = picked;
      } catch {}
    }
  }
  text = scanWindow(String(text ?? ''));
  if (looksLikeHtml(text)) text = stripHtml(text);
  text = cleanSummaryText(text);
  if (!text) return SUMMARY_NO_TEXT;
  text = redactSecrets(text, secrets);
  const cut = truncateCodePoints(text, SUMMARY_MAX_CODEPOINTS);
  return cut === text ? text : cut + '…';
}

// ── 报错提取(方案 2.1 格式表,自上而下取第一行命中)──────────────────────────────
// 体里带的数字码:400-599 的整数或整数字符串,否则 null。
export function httpCodeOf(v) {
  let n = null;
  if (typeof v === 'number' && Number.isInteger(v)) n = v;
  else if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) n = Number(v);
  return n !== null && n >= 400 && n <= 599 ? n : null;
}
const errorObjectMessage = (e) => {
  if (nonEmptyString(e.message)) return e.message;
  // 安全复审 R240-5:旧版 Node 序列化嵌套极深的对象可能抛 RangeError;失败给固定文案,不让异常打断报错出口
  try { return JSON.stringify(e); } catch { return MESSAGE_UNPROCESSABLE; }
};

// 从已解析的 JSON 对象取 { format, codeStatus, message, codes };没有一行命中返回 null。
// codeStatus 是体里带的 400-599 数字码(没有为 null),只在服务商回 200 时由调用方采用;
// codes 是用来判额度类的错误码字符串(非数字的 code、error.type)。
export function extractUpstreamError(obj) {
  if (!isPlainObject(obj)) return null;
  const e = obj.error;
  if (obj.type === 'error' && isPlainObject(e)) {
    return { format: 'anthropic', codeStatus: null, message: errorObjectMessage(e), codes: [e.type].filter(nonEmptyString) };
  }
  if (isPlainObject(e)) {
    const codeStatus = httpCodeOf(e.code) ?? httpCodeOf(e.status);
    const codes = [httpCodeOf(e.code) === null ? e.code : null, e.type].filter(nonEmptyString);
    return { format: 'openai', codeStatus, message: errorObjectMessage(e), codes };
  }
  if (nonEmptyString(e)) return { format: 'string', codeStatus: null, message: e, codes: [] };
  const relayMsg = ['msg', 'message', 'error_msg'].map((f) => obj[f]).find(nonEmptyString);
  if (relayMsg !== undefined) {
    const codeStatus = httpCodeOf(obj.code) ?? httpCodeOf(obj.status);
    return { format: 'relay', codeStatus, message: relayMsg, codes: [httpCodeOf(obj.code) === null ? obj.code : null].filter(nonEmptyString) };
  }
  if (typeof obj.detail === 'string') {
    return { format: 'detail', codeStatus: httpCodeOf(obj.status_code) ?? httpCodeOf(obj.status), message: obj.detail, codes: [] };
  }
  return null;
}

// 任意响应体文字的原因:JSON 按格式表取;HTML 与纯文本用摘要(去标签、压空白、最多 300 码点)。
export function reasonFromBodyText(text, secrets) {
  const trimmed = String(text ?? '').trim();
  if (trimmed[0] === '{') {
    try {
      const hit = extractUpstreamError(JSON.parse(trimmed));
      if (hit) return hit;
    } catch {}
  }
  return { format: 'text', codeStatus: null, message: summarizeUpstreamBody(text, secrets), codes: [] };
}

// ── 错误归类(方案 2.3,两个代理同一张表)────────────────────────────────────────
const QUOTA_CODES = new Set(['insufficient_quota', 'insufficient_balance', 'quota_exceeded', 'billing_hard_limit_reached', 'payment_required']);
const QUOTA_TEXT_RE = /余额不足|欠费|insufficient balance|credit balance/i;

// status:服务商的 HTTP 状态;200 带 error 时是体里的数字码,没有数字码时传 502 并置 notReply。
// notReply:「200 但内容是错误」或「200 不是回复」:上游已给出结果,重试无用。
// 返回 { status, noRetry }:noRetry 为 true 时代理回 x-should-retry:false。
export function classifyUpstreamError({ status, message = '', codes = [], notReply = false, startedAt, now = Date.now() }) {
  if (status === 401 || status === 403) return { status, noRetry: true };
  const quota = status === 402
    || codes.some((c) => QUOTA_CODES.has(String(c).toLowerCase()))
    || QUOTA_TEXT_RE.test(String(message ?? ''));
  if (quota) return { status: 429, noRetry: true };
  if (notReply) return { status: 502, noRetry: true };
  // 其余 429、其余 4xx、408/409/5xx/529:原状态,不加;等了 10 秒以上才回的改为加(网关超时类重试只会把等待乘上次数)
  return { status, noRetry: Number.isFinite(startedAt) && now - startedAt > SLOW_ERROR_MS };
}

const TYPE_BY_STATUS = { 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large', 422: 'invalid_request_error', 429: 'rate_limit_error', 529: 'overloaded_error' };
const STATUS_BY_TYPE = { overloaded_error: 529, rate_limit_error: 429, invalid_request_error: 400, authentication_error: 401, permission_error: 403, not_found_error: 404, request_too_large: 413 };
export function errorTypeForStatus(status) {
  return TYPE_BY_STATUS[status] || 'api_error';
}
// 流里标准 error 事件的 error.type → 状态码(非流式调用方收到时用);认不出的按 500。
export function statusForErrorType(type) {
  return STATUS_BY_TYPE[type] || 500;
}

// ── 连不上服务商(fetch 抛错)的种类 ────────────────────────────────────────────
// dns:域名查不到;cert:证书错误;connect:连接被拒 / 连接超时 / 不可达 / 解析临时失败;
// closed:请求已完整发出,服务商关了连接(undici「other side closed」);reset:收发途中连接被重置等其余错误;
// abort:自己的超时或调用方断开。dns / cert / closed / reset 重试无用(后两种还可能重复扣费)。
// ETIMEDOUT 只在 syscall 为 connect 时算连接超时;读写途中的 ETIMEDOUT 属于请求发出后断开。
const CONNECT_CODES = new Set(['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']);
const CERT_CODE_RE = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|^ERR_TLS_|^ERR_SSL_/;
function errorCodes(err) {
  const codes = [];
  for (let e = err, depth = 0; e && depth < 4; e = e.cause, depth++) {
    if (e.code === 'ETIMEDOUT' && e.syscall === 'connect') codes.push('CONNECT_ETIMEDOUT');
    else if (typeof e.code === 'string') codes.push(e.code);
    if (Array.isArray(e.errors)) for (const x of e.errors) if (typeof x?.code === 'string') codes.push(x.code); // 双栈连接失败
  }
  return codes;
}
export function fetchFailureKind(err) {
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError') return 'abort';
  const codes = errorCodes(err);
  if (codes.includes('ENOTFOUND')) return 'dns';
  if (codes.some((c) => CERT_CODE_RE.test(c))) return 'cert';
  if (codes.some((c) => CONNECT_CODES.has(c) || c === 'CONNECT_ETIMEDOUT')) return 'connect';
  if (codes.includes('UND_ERR_SOCKET')) return 'closed';
  return 'reset';
}
export function fetchFailureNoRetry(kind) {
  return kind === 'dns' || kind === 'cert' || kind === 'closed' || kind === 'reset';
}

// ── 读服务商的错误响应体(有上限;超出停读并取消其余,不把未打码的剩余部分发给调用方)──────
export async function readCapped(body, maxBytes = ERROR_BODY_MAX_BYTES) {
  const chunks = [];
  let total = 0;
  let overflow = false;
  let failed = false;
  if (body) {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
        total += value.byteLength;
        if (total > maxBytes) { overflow = true; break; }
      }
    } catch { failed = true; }
    if (overflow) await reader.cancel().catch(() => {});
  }
  const buf = Buffer.concat(chunks);
  return { buf: overflow ? buf.subarray(0, maxBytes) : buf, overflow, failed };
}

// ── 唯一的错误写出口 ──────────────────────────────────────────────────────────
// 报错文字定稿:截 64K 窗口 → 清理 → 打码 → (可选)改写 → 按码点截到 500。rewrite 给 400/413 的上下文超限改写用。
export function finalizeMessage(message, secrets, rewrite) {
  let s = redactSecrets(cleanMessageText(scanWindow(String(message ?? ''))), secrets);
  if (typeof rewrite === 'function') s = rewrite(s);
  return truncateCodePoints(s, MESSAGE_MAX_CODEPOINTS);
}

// 响应头还没发:status + application/json + 需要时 x-should-retry:false + 标准错误体;
// 已发(流已开始):写一个 SSE error 事件后结束。调用方已断开时静默。
export function sendUpstreamError(res, { status, message, type, noRetry = false, secrets, rewrite, headers = {} }) {
  const payload = { type: 'error', error: { type: type || errorTypeForStatus(status), message: finalizeMessage(message, secrets, rewrite) } };
  try {
    if (!res.headersSent) {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers, ...(noRetry ? { 'x-should-retry': 'false' } : {}) });
      res.end(JSON.stringify(payload));
    } else {
      res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
      res.end();
    }
  } catch { /* 调用方已断开 */ }
}

// ── 两种「服务商回 200 但出错」的写出口(两个代理共用)。ctx:{ secrets, startedAt } ─────────────────
// 「200 但不是回复」(第 3 类):502(命中额度类回 429)+ 别重试;message = 固定前缀 + 摘要。
// raw:上游原文或已解析的对象;summaryOverride 给「流里只有注释」这类没有原文可摘的情形。
export function sendNotReplyError(res, raw, ctx, summaryOverride) {
  let obj = isPlainObject(raw) ? raw : null;
  if (!obj && typeof raw === 'string' && raw.trim()[0] === '{') {
    try { const j = JSON.parse(raw); if (isPlainObject(j)) obj = j; } catch {}
  }
  const summary = summaryOverride || summarizeUpstreamBody(raw, ctx.secrets);
  const cls = classifyUpstreamError({ status: 502, message: summary, codes: extractUpstreamError(obj)?.codes ?? [], notReply: true, startedAt: ctx.startedAt });
  sendUpstreamError(res, { status: cls.status, message: UNRECOGNIZED_PREFIX + summary, noRetry: cls.noRetry, secrets: ctx.secrets });
}

// 「200 但内容是错误」:obj 顶层带真值 error(整段 JSON、流里的数据行、聚合出的错误)。按格式表取原因与数字码:
// 带 400-599 数字码的按该码归类,没有的回 502(额度类 429)+ 别重试。rewrite(上下文超限改写)只在最终状态不是 429 时用:
// 某些中转把限流写成 too many tokens,改写会让命令行误触发压缩而非退避。
export function sendOkBodyError(res, obj, ctx, rewrite) {
  const hit = extractUpstreamError(obj) || { codeStatus: null, message: summarizeUpstreamBody(obj, ctx.secrets), codes: [] };
  const cls = classifyUpstreamError({ status: hit.codeStatus ?? 502, message: hit.message, codes: hit.codes, notReply: hit.codeStatus === null, startedAt: ctx.startedAt });
  sendUpstreamError(res, { status: cls.status, message: hit.message, noRetry: cls.noRetry, secrets: ctx.secrets, rewrite: cls.status === 429 ? undefined : rewrite });
}
