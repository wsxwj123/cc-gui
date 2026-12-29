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

// 全 ECMA-48 / C1 ANSI 终端转义序列剥离(线性零回溯,全用 \uXXXX 转义):
// 覆盖 7-bit & 8-bit C1 CSI、OSC、DCS/SOS/PM/APC 及 2-3 字节 ESC 序列。
const ANSI_C1_TRIGGER_RE = /[\u001B\u0080-\u009F]/;

function matchAnsiAt(str, i, state, keepStringPayloads = false) {
  const len = str.length;
  const c = str.charCodeAt(i);
  if (c === 0x1b) {
    if (i + 1 >= len) return i + 1;
    const c1 = str.charCodeAt(i + 1);
    // 7-bit CSI: ESC [
    if (c1 === 0x5b) {
      let j = i + 2;
      while (j < len && str.charCodeAt(j) >= 0x30 && str.charCodeAt(j) <= 0x3f) j++;
      while (j < len && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x2f) j++;
      if (j < len && str.charCodeAt(j) >= 0x40 && str.charCodeAt(j) <= 0x7e) return j + 1;
      return j;
    }
    // 7-bit OSC: ESC ] ... (BEL | ST)
    if (c1 === 0x5d) {
      state.sawStringSeq = true;
      if (keepStringPayloads) return i + 2;
      if (state.noOscTerm) return i + 2;
      for (let j = i + 2; j < len; j++) {
        const cj = str.charCodeAt(j);
        if (cj === 0x07 || cj === 0x9c) return j + 1;
        if (cj === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2;
      }
      state.noOscTerm = true;
      return i + 2;
    }
    // 7-bit DCS (P) / SOS (X) / PM (^) / APC (_): ... ST
    if (c1 === 0x50 || c1 === 0x58 || c1 === 0x5e || c1 === 0x5f) {
      state.sawStringSeq = true;
      if (keepStringPayloads) return i + 2;
      if (state.noStTerm) return i + 2;
      for (let j = i + 2; j < len; j++) {
        const cj = str.charCodeAt(j);
        if (cj === 0x9c) return j + 1;
        if (cj === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2;
      }
      state.noStTerm = true;
      return i + 2;
    }
    // nF 3+ 字节 ESC 序列: ESC [0x20..0x2F]+ [0x30..0x7E]
    if (c1 >= 0x20 && c1 <= 0x2f) {
      let j = i + 2;
      while (j < len && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x2f) j++;
      if (j < len && str.charCodeAt(j) >= 0x30 && str.charCodeAt(j) <= 0x7e) return j + 1;
      return j;
    }
    // 2 字节 ESC 序列: ESC [0x30..0x7E]
    if (c1 >= 0x30 && c1 <= 0x7e) return i + 2;
    return i + 1;
  }
  if (c >= 0x80 && c <= 0x9f) {
    // 8-bit CSI: 0x9B
    if (c === 0x9b) {
      let j = i + 1;
      while (j < len && str.charCodeAt(j) >= 0x30 && str.charCodeAt(j) <= 0x3f) j++;
      while (j < len && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x2f) j++;
      if (j < len && str.charCodeAt(j) >= 0x40 && str.charCodeAt(j) <= 0x7e) return j + 1;
      return j;
    }
    // 8-bit OSC: 0x9D
    if (c === 0x9d) {
      state.sawStringSeq = true;
      if (keepStringPayloads) return i + 1;
      if (state.noOscTerm) return i + 1;
      for (let j = i + 1; j < len; j++) {
        const cj = str.charCodeAt(j);
        if (cj === 0x07 || cj === 0x9c) return j + 1;
        if (cj === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2;
      }
      state.noOscTerm = true;
      return i + 1;
    }
    // 8-bit DCS (0x90) / SOS (0x98) / PM (0x9E) / APC (0x9F)
    if (c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) {
      state.sawStringSeq = true;
      if (keepStringPayloads) return i + 1;
      if (state.noStTerm) return i + 1;
      for (let j = i + 1; j < len; j++) {
        const cj = str.charCodeAt(j);
        if (cj === 0x9c) return j + 1;
        if (cj === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2;
      }
      state.noStTerm = true;
      return i + 1;
    }
    return i + 1;
  }
  return -1;
}

export function stripAnsi(s) {
  const t = String(s ?? '');
  if (!ANSI_C1_TRIGGER_RE.test(t)) return t;
  const state = { noOscTerm: false, noStTerm: false };
  let out = '';
  let plainStart = 0;
  for (let i = 0; i < t.length;) {
    const c = t.charCodeAt(i);
    if (c === 0x1b || (c >= 0x80 && c <= 0x9f)) {
      if (i > plainStart) out += t.slice(plainStart, i);
      i = matchAnsiAt(t, i, state);
      plainStart = i;
    } else {
      i++;
    }
  }
  if (plainStart < t.length) out += t.slice(plainStart);
  return out;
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

// ── Key 打码与 4 阶段渐进累加位置映射流水线(r255)──────────────────────────────────
const SECRET_MATCHER_TAG = Symbol('secret-matcher');
const MAX_WINDOWS_PER_SECRET = 1024;
const EDGE_FULL_UNITS = 256;
const STAGE2_TRIGGER_RE = /[\u001B\u0080-\u009F\\%]/;
const STAGE3A_STRIP_RE = /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u00AD\u034F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;
const STAGE4_SPACE_RE = /\s/;

// secrets:单个字符串或字符串数组(本次请求实际发出的凭证 + 配置里的 Key)。去重、去掉少于 4 字的。
function normalizeSecrets(secrets) {
  const list = Array.isArray(secrets) ? secrets : [secrets];
  const out = [];
  for (const s of list) if (typeof s === 'string' && s.length >= 4 && !out.includes(s)) out.push(s);
  return out;
}

function collectWindows(str, winLen, outSet) {
  if (str.length < winLen) { outSet.add(str); return; }
  const total = str.length - winLen + 1;
  if (str.length <= MAX_WINDOWS_PER_SECRET) {
    for (let i = 0; i < total; i++) outSet.add(str.slice(i, i + winLen));
    return;
  }
  // 超长凭证(>1024 码元):保留首尾各 256 码元全量窗口,中段按步长均匀抽样,单凭证窗口数封顶 <=1024
  const headCount = EDGE_FULL_UNITS - winLen + 1;
  for (let i = 0; i < headCount; i++) outSet.add(str.slice(i, i + winLen));
  const tailStart = str.length - EDGE_FULL_UNITS;
  for (let i = tailStart; i < total; i++) outSet.add(str.slice(i, i + winLen));
  const tailCount = total - tailStart;
  const midBudget = MAX_WINDOWS_PER_SECRET - headCount - tailCount;
  const midStart = headCount;
  const midEnd = tailStart;
  const midSpan = midEnd - midStart;
  if (midBudget > 0 && midSpan > 0) {
    if (midSpan <= midBudget) {
      for (let i = midStart; i < midEnd; i++) outSet.add(str.slice(i, i + winLen));
    } else {
      for (let k = 0; k < midBudget; k++) {
        const idx = midStart + Math.floor((k * midSpan) / midBudget);
        outSet.add(str.slice(idx, idx + winLen));
      }
    }
  }
}

export function compileSecretMatcher(secrets) {
  if (secrets && typeof secrets === 'object' && secrets[SECRET_MATCHER_TAG]) return secrets;
  const list = normalizeSecrets(secrets);
  if (list.length === 0) return { [SECRET_MATCHER_TAG]: true, empty: true, frags8: [], frags12: [] };
  const f8 = new Set();
  const f12 = new Set();
  for (const s of list) {
    if (s.length < 8) f8.add(s);
    else collectWindows(s, 8, f8);
    const sc = s.replace(/\s+/g, '');
    if (sc.length >= 8) {
      if (sc.length < 12) f12.add(sc);
      else collectWindows(sc, 12, f12);
    }
  }
  return { [SECRET_MATCHER_TAG]: true, empty: false, frags8: [...f8], frags12: [...f12] };
}

function hexVal(c) {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}

function parseHex2(s, pos) {
  if (pos + 1 >= s.length) return -1;
  const h1 = hexVal(s.charCodeAt(pos));
  const h2 = hexVal(s.charCodeAt(pos + 1));
  return (h1 === -1 || h2 === -1) ? -1 : ((h1 << 4) | h2);
}

function parseHex4(s, pos) {
  if (pos + 3 >= s.length) return -1;
  const h1 = hexVal(s.charCodeAt(pos));
  const h2 = hexVal(s.charCodeAt(pos + 1));
  const h3 = hexVal(s.charCodeAt(pos + 2));
  const h4 = hexVal(s.charCodeAt(pos + 3));
  return (h1 === -1 || h2 === -1 || h3 === -1 || h4 === -1) ? -1 : ((h1 << 12) | (h2 << 8) | (h3 << 4) | h4);
}

function isAsciiLetter(c) {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

function isStage3aStripChar(c) {
  if (c <= 0x1f) return c !== 0x09;
  if (c >= 0x7f && c <= 0x9f) return true;
  if (c === 0x00ad || c === 0x034f || c === 0x061c || c === 0xfeff) return true;
  if (c >= 0x200b && c <= 0x200f) return true;
  if (c >= 0x202a && c <= 0x202e) return true;
  if (c >= 0x2060 && c <= 0x2064) return true;
  if (c >= 0x2066 && c <= 0x2069) return true;
  return false;
}

function isWhitespaceChar(c) {
  return c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0xa0 || c === 0x1680
    || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f
    || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

// 阶段 2:解码 JSON 转义 / 严格 RFC 3629 UTF-8 %XX + 双次保坐标 ANSI/C1 剥离
// keepStringPayloads=true 时仅剥离 OSC/DCS/SOS/PM/APC 引导符与终结符,保留内部载荷文本防吞噬内部凭证
function buildStage2View(t, keepStringPayloads = false) {
  const len = t.length;
  const starts = new Int32Array(len);
  const ends = new Int32Array(len);
  const codes = new Uint16Array(len);
  let outLen = 0;
  const ansiState = { noOscTerm: false, noStTerm: false, sawStringSeq: false };
  const push = (code, s, e) => {
    codes[outLen] = code;
    starts[outLen] = s;
    ends[outLen] = e;
    outLen++;
  };
  let hasAnsiOut = false;
  for (let i = 0; i < len;) {
    const c = t.charCodeAt(i);
    // ANSI / C1 剥离
    if (c === 0x1b || (c >= 0x80 && c <= 0x9f)) {
      i = matchAnsiAt(t, i, ansiState, keepStringPayloads);
      continue;
    }
    // JSON 转义解码
    if (c === 0x5c && i + 1 < len) {
      const n = t.charCodeAt(i + 1);
      if (n === 0x75) {
        const cp1 = parseHex4(t, i + 2);
        if (cp1 !== -1) {
          if (cp1 >= 0xd800 && cp1 <= 0xdbff && i + 11 < len
            && t.charCodeAt(i + 6) === 0x5c && t.charCodeAt(i + 7) === 0x75) {
            const cp2 = parseHex4(t, i + 8);
            if (cp2 >= 0xdc00 && cp2 <= 0xdfff) {
              push(cp1, i, i + 12);
              push(cp2, i, i + 12);
              i += 12;
              continue;
            }
          }
          if (cp1 === 0x1b || (cp1 >= 0x80 && cp1 <= 0x9f)) hasAnsiOut = true;
          push(cp1, i, i + 6);
          i += 6;
          continue;
        }
      } else if (n === 0x2f) { push(0x2f, i, i + 2); i += 2; continue; }
      else if (n === 0x22) { push(0x22, i, i + 2); i += 2; continue; }
      else if (n === 0x5c) { push(0x5c, i, i + 2); i += 2; continue; }
      else if (n === 0x6e) { push(0x0a, i, i + 2); i += 2; continue; }
      else if (n === 0x72) { push(0x0d, i, i + 2); i += 2; continue; }
      else if (n === 0x74) { push(0x09, i, i + 2); i += 2; continue; }
      else if (n === 0x62) { push(0x08, i, i + 2); i += 2; continue; }
      else if (n === 0x66) { push(0x0c, i, i + 2); i += 2; continue; }
    }
    // 严格 RFC 3629 UTF-8 %XX 解码
    if (c === 0x25 && i + 2 < len) {
      const b1 = parseHex2(t, i + 1);
      if (b1 !== -1) {
        if (b1 <= 0x7f) {
          if (b1 === 0x1b) hasAnsiOut = true;
          push(b1, i, i + 3);
          i += 3;
          continue;
        }
        if (b1 >= 0xc2 && b1 <= 0xdf && i + 5 < len && t.charCodeAt(i + 3) === 0x25) {
          const b2 = parseHex2(t, i + 4);
          if (b2 !== -1 && (b2 & 0xc0) === 0x80) {
            const cp = ((b1 & 0x1f) << 6) | (b2 & 0x3f);
            if (cp >= 0x80 && cp <= 0x9f) hasAnsiOut = true;
            push(cp, i, i + 6);
            i += 6;
            continue;
          }
        } else if (b1 >= 0xe0 && b1 <= 0xef && i + 8 < len
          && t.charCodeAt(i + 3) === 0x25 && t.charCodeAt(i + 6) === 0x25) {
          const b2 = parseHex2(t, i + 4);
          const b3 = parseHex2(t, i + 7);
          if (b2 !== -1 && b3 !== -1 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80
            && !(b1 === 0xe0 && b2 < 0xa0) && !(b1 === 0xed && b2 >= 0xa0)) {
            const cp = ((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
            push(cp, i, i + 9);
            i += 9;
            continue;
          }
        } else if (b1 >= 0xf0 && b1 <= 0xf4 && i + 11 < len
          && t.charCodeAt(i + 3) === 0x25 && t.charCodeAt(i + 6) === 0x25 && t.charCodeAt(i + 9) === 0x25) {
          const b2 = parseHex2(t, i + 4);
          const b3 = parseHex2(t, i + 7);
          const b4 = parseHex2(t, i + 10);
          if (b2 !== -1 && b3 !== -1 && b4 !== -1
            && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80 && (b4 & 0xc0) === 0x80
            && !(b1 === 0xf0 && b2 < 0x90) && !(b1 === 0xf4 && b2 > 0x8f)) {
            const cp = (((b1 & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f)) - 0x10000;
            push(0xd800 + (cp >> 10), i, i + 12);
            push(0xdc00 + (cp & 0x3ff), i, i + 12);
            i += 12;
            continue;
          }
        }
        // 非法序列单字节回退:仅按字面保留起始 %XX 三个字符,继续向后解码
        push(t.charCodeAt(i), i, i + 1);
        push(t.charCodeAt(i + 1), i + 1, i + 2);
        push(t.charCodeAt(i + 2), i + 2, i + 3);
        i += 3;
        continue;
      }
    }
    push(c, i, i + 1);
    i++;
  }
  const str2a = uint16ToString(codes, outLen);
  if (!hasAnsiOut) {
    return { str: str2a, starts: starts.subarray(0, outLen), ends: ends.subarray(0, outLen), sawStringSeq: ansiState.sawStringSeq };
  }
  // 步骤 2b:二次保坐标 ANSI/C1 剥离(处理由 \u001b 或 %1B 等解码而来的转义序列)
  const starts2b = new Int32Array(outLen);
  const ends2b = new Int32Array(outLen);
  const codes2b = new Uint16Array(outLen);
  let len2b = 0;
  const ansiState2 = { noOscTerm: false, noStTerm: false, sawStringSeq: false };
  for (let i = 0; i < outLen;) {
    const c = str2a.charCodeAt(i);
    if (c === 0x1b || (c >= 0x80 && c <= 0x9f)) {
      i = matchAnsiAt(str2a, i, ansiState2, keepStringPayloads);
      continue;
    }
    codes2b[len2b] = c;
    starts2b[len2b] = starts[i];
    ends2b[len2b] = ends[i];
    len2b++;
    i++;
  }
  return {
    str: uint16ToString(codes2b, len2b),
    starts: starts2b.subarray(0, len2b),
    ends: ends2b.subarray(0, len2b),
    sawStringSeq: ansiState.sawStringSeq || ansiState2.sawStringSeq,
  };
}

function uint16ToString(arr, len) {
  if (len === 0) return '';
  let out = '';
  const CHUNK = 8192;
  for (let i = 0; i < len; i += CHUNK) {
    const end = Math.min(len, i + CHUNK);
    out += String.fromCharCode.apply(null, arr.subarray(i, end));
  }
  return out;
}

// 阶段 3a:去换行/零宽/控制符(继承坐标)
function buildStage3aView(str, prevStarts, prevEnds) {
  const len = str.length;
  const starts = new Int32Array(len);
  const ends = new Int32Array(len);
  const codes = new Uint16Array(len);
  let outLen = 0;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (isStage3aStripChar(c)) continue;
    codes[outLen] = c;
    starts[outLen] = prevStarts ? prevStarts[i] : i;
    ends[outLen] = prevEnds ? prevEnds[i] : i + 1;
    outLen++;
  }
  return { str: uint16ToString(codes, outLen), starts: starts.subarray(0, outLen), ends: ends.subarray(0, outLen), changed: outLen !== len };
}

// 阶段 3b:保坐标线性 HTML 标签跳过(至多向前 256 码元,非注释不跨 <,零 ReDoS)
function matchHtmlTagEnd(str, i) {
  const len = str.length;
  if (i + 2 >= len) return -1;
  const c1 = str.charCodeAt(i + 1);
  const limit = Math.min(len, i + 256);
  // HTML 注释: <!-- ... -->
  if (c1 === 0x21 && i + 3 < len && str.charCodeAt(i + 2) === 0x2d && str.charCodeAt(i + 3) === 0x2d) {
    for (let j = i + 6; j < limit; j++) {
      if (str.charCodeAt(j) === 0x3e && str.charCodeAt(j - 1) === 0x2d && str.charCodeAt(j - 2) === 0x2d) return j + 1;
    }
    return -1;
  }
  let scanStart = -1;
  if (isAsciiLetter(c1)) scanStart = i + 2;
  else if (c1 === 0x2f && isAsciiLetter(str.charCodeAt(i + 2))) scanStart = i + 3;
  else if (c1 === 0x21) scanStart = i + 2;
  else return -1;
  for (let j = scanStart; j < limit; j++) {
    const cj = str.charCodeAt(j);
    if (cj === 0x3c) return -1; // 遇嵌套 < 放弃
    if (cj === 0x3e) return j + 1;
  }
  return -1;
}

// 判断 lt 处是否为 matchHtmlTagEnd 可能匹配的未闭合 HTML/注释前缀(严格同源)
function isPotentialHtmlStart(s, lt) {
  const len = s.length;
  if (lt + 1 >= len) return true; // 孤立尾 '<'
  const c1 = s.charCodeAt(lt + 1);
  if (isAsciiLetter(c1) || c1 === 0x21) return true; // <a... / <!... (含 <!- / <!-- / <!--> / <!--->)
  if (c1 === 0x2f) {
    if (lt + 2 >= len) return true; // 孤立尾 '</'
    return isAsciiLetter(s.charCodeAt(lt + 2));
  }
  return false;
}

// 与 matchHtmlTagEnd 100% 同源的正向线性扫描:
// 寻找末尾 255 码元内最早的未闭合 HTML 标签/注释起点; 找不到返回 -1。
// 内部按 nextCmtClose / nextGt 单调缓存位置, 对 64 KiB '<!--'.repeat(16384) / '<a'.repeat(32768) 严格 O(n)。
function findUnclosedHtmlTailStart(s) {
  const len = s.length;
  if (len === 0) return -1;
  const hMin = Math.max(0, len - 255);
  let nextCmtClose = -2;
  let nextGt = -2;
  for (let i = 0; i < len;) {
    const lt = s.indexOf('<', i);
    if (lt === -1) return -1;
    let end = -1;
    const isComment = lt + 3 < len && s.charCodeAt(lt + 1) === 0x21
      && s.charCodeAt(lt + 2) === 0x2d && s.charCodeAt(lt + 3) === 0x2d;
    if (isComment) {
      if (nextCmtClose !== -1) {
        if (nextCmtClose < lt + 4) nextCmtClose = s.indexOf('-->', lt + 4);
        if (nextCmtClose !== -1 && nextCmtClose + 2 < Math.min(len, lt + 256)) {
          end = nextCmtClose + 3;
        }
      }
    } else if (nextGt !== -1) {
      if (nextGt <= lt) nextGt = s.indexOf('>', lt + 1);
      if (nextGt !== -1 && nextGt < Math.min(len, lt + 256)) {
        end = matchHtmlTagEnd(s, lt);
      }
    }
    if (end !== -1) {
      i = end;
      continue;
    }
    if (lt >= hMin && isPotentialHtmlStart(s, lt)) {
      if (isComment || s.indexOf('<', lt + 1) === -1) return lt;
    }
    i = lt + 1;
  }
  return -1;
}

function buildStage3bView(str, prevStarts, prevEnds, keepCommentPayloads = false) {
  const len = str.length;
  const starts = new Int32Array(len);
  const ends = new Int32Array(len);
  const codes = new Uint16Array(len);
  let outLen = 0;
  let sawComment = false;
  for (let i = 0; i < len;) {
    const c = str.charCodeAt(i);
    if (c === 0x3c) {
      if (i + 3 < len && str.charCodeAt(i + 1) === 0x21 && str.charCodeAt(i + 2) === 0x2d && str.charCodeAt(i + 3) === 0x2d) {
        sawComment = true;
        if (keepCommentPayloads) { i += 4; continue; }
      }
      const tagEnd = matchHtmlTagEnd(str, i);
      if (tagEnd !== -1) { i = tagEnd; continue; }
    } else if (keepCommentPayloads && c === 0x2d && i + 2 < len
      && str.charCodeAt(i + 1) === 0x2d && str.charCodeAt(i + 2) === 0x3e) {
      i += 3;
      continue;
    }
    codes[outLen] = c;
    starts[outLen] = prevStarts ? prevStarts[i] : i;
    ends[outLen] = prevEnds ? prevEnds[i] : i + 1;
    outLen++;
    i++;
  }
  return {
    str: uint16ToString(codes, outLen),
    starts: starts.subarray(0, outLen),
    ends: ends.subarray(0, outLen),
    changed: outLen !== len,
    sawComment,
  };
}

// 阶段 4:去全部空白 \s(继承坐标)
function buildStage4View(str, prevStarts, prevEnds) {
  const len = str.length;
  const starts = new Int32Array(len);
  const ends = new Int32Array(len);
  const codes = new Uint16Array(len);
  let outLen = 0;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (isWhitespaceChar(c)) continue;
    codes[outLen] = c;
    starts[outLen] = prevStarts ? prevStarts[i] : i;
    ends[outLen] = prevEnds ? prevEnds[i] : i + 1;
    outLen++;
  }
  return { str: uint16ToString(codes, outLen), starts: starts.subarray(0, outLen), ends: ends.subarray(0, outLen), changed: outLen !== len };
}

function scanFrags(str, frags, starts, ends, onHit) {
  for (let fi = 0; fi < frags.length; fi++) {
    const frag = frags[fi];
    const flen = frag.length;
    for (let p = str.indexOf(frag); p !== -1; p = str.indexOf(frag, p + 1)) {
      const s = starts ? starts[p] : p;
      const e = ends ? ends[p + flen - 1] : p + flen;
      if (onHit(s, e)) return true;
    }
  }
  return false;
}

// 阶段 3 + 4 并行子流水线(致命 1 修法):
// 分支 A: 保留 HTML 标签/注释内容, 在 3a(去零宽/换行/控制符)后即扫 frags8 与基于 3a 的去空白 frags12;
// 分支 B: 并行跳过 HTML 标签/注释(3b), 在 3b 后扫 frags8 与基于 3b 的去空白 frags12。
function runStages3And4(baseStr, baseStarts, baseEnds, matcher, onHit) {
  let str3a = baseStr;
  let starts3a = baseStarts;
  let ends3a = baseEnds;
  if (STAGE3A_STRIP_RE.test(baseStr)) {
    const v3a = buildStage3aView(baseStr, baseStarts, baseEnds);
    if (v3a.changed) {
      str3a = v3a.str;
      starts3a = v3a.starts;
      ends3a = v3a.ends;
      if (scanFrags(str3a, matcher.frags8, starts3a, ends3a, onHit)) return true;
    }
  }
  // 分支 A 阶段 4: 基于 3a(未删标签/注释)去空白扫 frags12, 捕获注释/属性内空格拆分凭证
  if (matcher.frags12.length > 0 && STAGE4_SPACE_RE.test(str3a)) {
    const v4a = buildStage4View(str3a, starts3a, ends3a);
    if (v4a.changed && scanFrags(v4a.str, matcher.frags12, v4a.starts, v4a.ends, onHit)) return true;
  }
  // 分支 B: 跳过 HTML 标签/注释(3b) → frags8 + 基于 3b 的去空白 frags12
  if (str3a.indexOf('<') !== -1 && str3a.indexOf('>') !== -1) {
    const v3b = buildStage3bView(str3a, starts3a, ends3a, false);
    if (v3b.changed) {
      if (scanFrags(v3b.str, matcher.frags8, v3b.starts, v3b.ends, onHit)) return true;
      if (matcher.frags12.length > 0 && STAGE4_SPACE_RE.test(v3b.str)) {
        const v4b = buildStage4View(v3b.str, v3b.starts, v3b.ends);
        if (v4b.changed && scanFrags(v4b.str, matcher.frags12, v4b.starts, v4b.ends, onHit)) return true;
      }
    }
    // 致命 1 并行注释载荷视图: 仅剥离 <!-- / --> 标记, 保留注释正文并继续剥普通 HTML 标签 <tag>/<\/tag>
    if (v3b.sawComment) {
      const v3bKeep = buildStage3bView(str3a, starts3a, ends3a, true);
      if (v3bKeep.changed && v3bKeep.str !== v3b.str) {
        if (scanFrags(v3bKeep.str, matcher.frags8, v3bKeep.starts, v3bKeep.ends, onHit)) return true;
        if (matcher.frags12.length > 0 && STAGE4_SPACE_RE.test(v3bKeep.str)) {
          const v4bKeep = buildStage4View(v3bKeep.str, v3bKeep.starts, v3bKeep.ends);
          if (v4bKeep.changed && scanFrags(v4bKeep.str, matcher.frags12, v4bKeep.starts, v4bKeep.ends, onHit)) return true;
        }
      }
    }
  }
  return false;
}

function runSecretPipeline(t, matcher, onHit) {
  // 阶段 1:原文直扫(必跑)
  if (scanFrags(t, matcher.frags8, null, null, onHit)) return true;

  let curStr = t;
  let curStarts = null;
  let curEnds = null;
  let sawStringSeq = false;

  // 阶段 2(主视图):解码 JSON / %XX + 双次保坐标完整 ANSI/C1 剥离
  if (STAGE2_TRIGGER_RE.test(t)) {
    const v2 = buildStage2View(t, false);
    curStr = v2.str;
    curStarts = v2.starts;
    curEnds = v2.ends;
    sawStringSeq = v2.sawStringSeq;
    if (curStr !== t && scanFrags(curStr, matcher.frags8, curStarts, curEnds, onHit)) return true;
  }

  if (runStages3And4(curStr, curStarts, curEnds, matcher, onHit)) return true;

  // 阶段 2(致命 2 并行载荷视图):仅当出现 OSC/DCS/SOS/PM/APC 序列时,保留其内部载荷文本再扫阶段 2/3a/3b/4
  if (sawStringSeq) {
    const v2Keep = buildStage2View(t, true);
    if (v2Keep.str !== curStr) {
      if (v2Keep.str !== t && scanFrags(v2Keep.str, matcher.frags8, v2Keep.starts, v2Keep.ends, onHit)) return true;
      if (runStages3And4(v2Keep.str, v2Keep.starts, v2Keep.ends, matcher, onHit)) return true;
    }
  }

  return false;
}

// 零 Uint8Array 分配的凭证检测,命中即短路返回 true
export function hasSecretInText(text, secretsOrMatcher) {
  const t = typeof text === 'string' ? text : String(text ?? '');
  if (!t) return false;
  const matcher = compileSecretMatcher(secretsOrMatcher);
  if (matcher.empty) return false;
  return runSecretPipeline(t, matcher, () => true);
}

// 供流式滑窗复用完整的 Stage 2 / 3a / 3b / 4 归一化(JSON/%XX 解码 + 双次 ANSI 剥离 + 零宽控制符 + HTML 标签 + 去空白)
// keepPayloads=true 时保留 OSC/DCS/SOS/PM/APC 与 HTML 注释内部载荷文本;
// escState({ inEscString: 0|1|2|3|4|5, mode?: 'all'|'osc'|'dcs'|'none', htmlPending?: '' }):
//   1=OSC, 2=DCS/SOS/PM/APC, 3=CSI参数, 4=CSI中间, 5=nF ESC中间; mode==='none' 永不锁 1/2, 均严格 O(n) 且跨片不失真
function stripAnsiWithEscState(str, escState) {
  const len = str.length;
  const trackMode = escState.mode || 'all';
  let noOscTerm = false;
  let noStTerm = false;
  let out = '';
  let plainStart = 0;
  const flushPlain = (end) => { if (end > plainStart) out += str.slice(plainStart, end); };
  for (let i = 0; i < len;) {
    const st = escState.inEscString;
    if (st !== 0) {
      const c = str.charCodeAt(i);
      if (st === 1 || st === 2) {
        if ((st === 1 && c === 0x07) || c === 0x9c) {
          escState.inEscString = 0;
          i++;
          plainStart = i;
          continue;
        }
        if (c === 0x1b && i + 1 < len && str.charCodeAt(i + 1) === 0x5c) {
          escState.inEscString = 0;
          i += 2;
          plainStart = i;
          continue;
        }
        i++;
        plainStart = i;
        continue;
      }
      if (st === 3) {
        // CSI 参数阶段
        if (c >= 0x30 && c <= 0x3f) { i++; plainStart = i; continue; }
        if (c >= 0x20 && c <= 0x2f) { escState.inEscString = 4; i++; plainStart = i; continue; }
        escState.inEscString = 0;
        if (c >= 0x40 && c <= 0x7e) { i++; plainStart = i; continue; }
        plainStart = i;
        continue; // 非 CSI 字节: 立即退出且不消费, 交由主循环正常处理
      }
      if (st === 4) {
        // CSI 中间阶段
        if (c >= 0x20 && c <= 0x2f) { i++; plainStart = i; continue; }
        escState.inEscString = 0;
        if (c >= 0x40 && c <= 0x7e) { i++; plainStart = i; continue; }
        plainStart = i;
        continue;
      }
      if (st === 5) {
        // nF ESC 中间阶段
        if (c >= 0x20 && c <= 0x2f) { i++; plainStart = i; continue; }
        escState.inEscString = 0;
        if (c >= 0x30 && c <= 0x7e) { i++; plainStart = i; continue; }
        plainStart = i;
        continue;
      }
    }
    const c = str.charCodeAt(i);
    if (c === 0x1b || (c >= 0x80 && c <= 0x9f)) {
      flushPlain(i);
      // 7-bit / 8-bit CSI 跨片状态支持
      const is7Csi = c === 0x1b && i + 1 < len && str.charCodeAt(i + 1) === 0x5b;
      if (is7Csi || c === 0x9b) {
        let j = is7Csi ? i + 2 : i + 1;
        while (j < len && str.charCodeAt(j) >= 0x30 && str.charCodeAt(j) <= 0x3f) j++;
        if (j >= len) { escState.inEscString = 3; return out; }
        while (j < len && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x2f) j++;
        if (j >= len) { escState.inEscString = 4; return out; }
        if (str.charCodeAt(j) >= 0x40 && str.charCodeAt(j) <= 0x7e) j++;
        i = j;
        plainStart = i;
        continue;
      }
      // 7-bit nF ESC 跨片状态支持
      if (c === 0x1b && i + 1 < len && str.charCodeAt(i + 1) >= 0x20 && str.charCodeAt(i + 1) <= 0x2f) {
        let j = i + 2;
        while (j < len && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x2f) j++;
        if (j >= len) { escState.inEscString = 5; return out; }
        if (str.charCodeAt(j) >= 0x30 && str.charCodeAt(j) <= 0x7e) j++;
        i = j;
        plainStart = i;
        continue;
      }
      // 检查是否 7-bit / 8-bit OSC/DCS/SOS/PM/APC(带 noOscTerm / noStTerm 记忆化防 O(n^2) DoS)
      const is7Osc = c === 0x1b && i + 1 < len && str.charCodeAt(i + 1) === 0x5d;
      const is7Str = c === 0x1b && i + 1 < len
        && (str.charCodeAt(i + 1) === 0x50 || str.charCodeAt(i + 1) === 0x58
          || str.charCodeAt(i + 1) === 0x5e || str.charCodeAt(i + 1) === 0x5f);
      const is8Osc = c === 0x9d;
      const is8Str = c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f;
      if (is7Osc || is7Str || is8Osc || is8Str) {
        const mode = (is7Osc || is8Osc) ? 1 : 2;
        const bodyStart = c === 0x1b ? i + 2 : i + 1;
        let closedAt = -1;
        if (!((mode === 1 && noOscTerm) || (mode === 2 && noStTerm))) {
          for (let j = bodyStart; j < len; j++) {
            const cj = str.charCodeAt(j);
            if ((mode === 1 && cj === 0x07) || cj === 0x9c) { closedAt = j + 1; break; }
            if (cj === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) { closedAt = j + 2; break; }
          }
        }
        if (closedAt !== -1) {
          i = closedAt;
          plainStart = i;
          continue;
        }
        // 未闭合: 仅当前轨道关注的类别才置跨片锁状态, 防止未闭合 DCS 锁死 OSC 轨道(反之亦然)
        const shouldLock = trackMode === 'all'
          || (trackMode === 'osc' && mode === 1)
          || (trackMode === 'dcs' && mode === 2);
        if (shouldLock) {
          escState.inEscString = mode;
          return out;
        }
        if (mode === 1) noOscTerm = true;
        else noStTerm = true;
        i = bodyStart;
        plainStart = i;
        continue;
      }
      i = matchAnsiAt(str, i, { noOscTerm: false, noStTerm: false, sawStringSeq: false }, false);
      plainStart = i;
      continue;
    }
    i++;
  }
  if (escState.inEscString === 0 && plainStart < len) out += str.slice(plainStart);
  return out;
}

export function normalizeVisibleForScan(text, keepPayloads = false, escState = null, flush = false) {
  let s = typeof text === 'string' ? text : String(text ?? '');
  if (!s && !(flush && escState && !keepPayloads && escState.htmlPending)) return '';
  if (escState && !keepPayloads) {
    if (s) {
      if (s.indexOf('\\') !== -1 || s.indexOf('%') !== -1) {
        s = decodeJsonAndPercentOnly(s);
      }
      if (escState.inEscString !== 0 || ANSI_C1_TRIGGER_RE.test(s)) {
        s = stripAnsiWithEscState(s, escState);
      }
      if (s && STAGE3A_STRIP_RE.test(s)) s = buildStage3aView(s, null, null).str;
    }
    // 致命 4: 在 Stage 3a(膨胀零宽与已闭合 ANSI 已归零)之后、Stage 3b 之前维护严格有界(<256 归一化码元)跨片 htmlPending
    let s3a = (escState.htmlPending || '') + s;
    escState.htmlPending = '';
    if (!s3a) return '';
    if (!flush) {
      const holdAt = findUnclosedHtmlTailStart(s3a);
      if (holdAt !== -1) {
        escState.htmlPending = s3a.slice(holdAt);
        s3a = s3a.slice(0, holdAt);
      }
    }
    if (!s3a) return '';
    if (s3a.indexOf('<') !== -1 && s3a.indexOf('>') !== -1) s3a = buildStage3bView(s3a, null, null, false).str;
    if (STAGE4_SPACE_RE.test(s3a)) s3a = buildStage4View(s3a, null, null).str;
    return s3a;
  }
  if (STAGE2_TRIGGER_RE.test(s)) {
    s = buildStage2View(s, keepPayloads).str;
  }
  if (!s) return '';
  if (STAGE3A_STRIP_RE.test(s)) s = buildStage3aView(s, null, null).str;
  if (s.indexOf('<') !== -1 && s.indexOf('>') !== -1) s = buildStage3bView(s, null, null, keepPayloads).str;
  if (STAGE4_SPACE_RE.test(s)) s = buildStage4View(s, null, null).str;
  return s;
}

function decodeJsonAndPercentWithMap(t) {
  const len = t.length;
  const codes = new Uint16Array(len);
  const starts = new Int32Array(len);
  let outLen = 0;
  const push = (code, s) => { codes[outLen] = code; starts[outLen] = s; outLen++; };
  for (let i = 0; i < len;) {
    const c = t.charCodeAt(i);
    if (c === 0x5c && i + 1 < len) {
      const n = t.charCodeAt(i + 1);
      if (n === 0x75) {
        const cp1 = parseHex4(t, i + 2);
        if (cp1 !== -1) {
          if (cp1 >= 0xd800 && cp1 <= 0xdbff && i + 11 < len
            && t.charCodeAt(i + 6) === 0x5c && t.charCodeAt(i + 7) === 0x75) {
            const cp2 = parseHex4(t, i + 8);
            if (cp2 >= 0xdc00 && cp2 <= 0xdfff) {
              push(cp1, i);
              push(cp2, i);
              i += 12;
              continue;
            }
          }
          push(cp1, i);
          i += 6;
          continue;
        }
      } else if (n === 0x2f) { push(0x2f, i); i += 2; continue; }
      else if (n === 0x22) { push(0x22, i); i += 2; continue; }
      else if (n === 0x5c) { push(0x5c, i); i += 2; continue; }
      else if (n === 0x6e) { push(0x0a, i); i += 2; continue; }
      else if (n === 0x72) { push(0x0d, i); i += 2; continue; }
      else if (n === 0x74) { push(0x09, i); i += 2; continue; }
      else if (n === 0x62) { push(0x08, i); i += 2; continue; }
      else if (n === 0x66) { push(0x0c, i); i += 2; continue; }
    }
    if (c === 0x25 && i + 2 < len) {
      const b1 = parseHex2(t, i + 1);
      if (b1 !== -1) {
        if (b1 <= 0x7f) { push(b1, i); i += 3; continue; }
        if (b1 >= 0xc2 && b1 <= 0xdf && i + 5 < len && t.charCodeAt(i + 3) === 0x25) {
          const b2 = parseHex2(t, i + 4);
          if (b2 !== -1 && (b2 & 0xc0) === 0x80) {
            push(((b1 & 0x1f) << 6) | (b2 & 0x3f), i);
            i += 6;
            continue;
          }
        } else if (b1 >= 0xe0 && b1 <= 0xef && i + 8 < len
          && t.charCodeAt(i + 3) === 0x25 && t.charCodeAt(i + 6) === 0x25) {
          const b2 = parseHex2(t, i + 4);
          const b3 = parseHex2(t, i + 7);
          if (b2 !== -1 && b3 !== -1 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80
            && !(b1 === 0xe0 && b2 < 0xa0) && !(b1 === 0xed && b2 >= 0xa0)) {
            push(((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f), i);
            i += 9;
            continue;
          }
        } else if (b1 >= 0xf0 && b1 <= 0xf4 && i + 11 < len
          && t.charCodeAt(i + 3) === 0x25 && t.charCodeAt(i + 6) === 0x25 && t.charCodeAt(i + 9) === 0x25) {
          const b2 = parseHex2(t, i + 4);
          const b3 = parseHex2(t, i + 7);
          const b4 = parseHex2(t, i + 10);
          if (b2 !== -1 && b3 !== -1 && b4 !== -1
            && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80 && (b4 & 0xc0) === 0x80
            && !(b1 === 0xf0 && b2 < 0x90) && !(b1 === 0xf4 && b2 > 0x8f)) {
            const cp = (((b1 & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f)) - 0x10000;
            push(0xd800 + (cp >> 10), i);
            push(0xdc00 + (cp & 0x3ff), i);
            i += 12;
            continue;
          }
        }
        push(t.charCodeAt(i), i);
        push(t.charCodeAt(i + 1), i + 1);
        push(t.charCodeAt(i + 2), i + 2);
        i += 3;
        continue;
      }
    }
    push(c, i);
    i++;
  }
  return { str: uint16ToString(codes, outLen), starts: starts.subarray(0, outLen) };
}

function decodeJsonAndPercentOnly(t) {
  return decodeJsonAndPercentWithMap(t).str;
}

// 严格区分已闭合与未闭合 ANSI/C1 序列(与 matchAnsiAt 同源):
// 已闭合返回闭合后下标; 未闭合返回 -1
function matchClosedAnsiAt(str, i) {
  const len = str.length;
  const c = str.charCodeAt(i);
  if (c === 0x1b) {
    if (i + 1 >= len) return -1;
    const c1 = str.charCodeAt(i + 1);
    if (c1 === 0x5b) {
      let j = i + 2;
      while (j < len && str.charCodeAt(j) >= 0x30 && str.charCodeAt(j) <= 0x3f) j++;
      while (j < len && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x2f) j++;
      return (j < len && str.charCodeAt(j) >= 0x40 && str.charCodeAt(j) <= 0x7e) ? j + 1 : -1;
    }
    if (c1 === 0x5d) {
      for (let j = i + 2; j < len; j++) {
        const cj = str.charCodeAt(j);
        if (cj === 0x07 || cj === 0x9c) return j + 1;
        if (cj === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2;
      }
      return -1;
    }
    if (c1 === 0x50 || c1 === 0x58 || c1 === 0x5e || c1 === 0x5f) {
      for (let j = i + 2; j < len; j++) {
        const cj = str.charCodeAt(j);
        if (cj === 0x9c) return j + 1;
        if (cj === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2;
      }
      return -1;
    }
    if (c1 >= 0x20 && c1 <= 0x2f) {
      let j = i + 2;
      while (j < len && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x2f) j++;
      return (j < len && str.charCodeAt(j) >= 0x30 && str.charCodeAt(j) <= 0x7e) ? j + 1 : -1;
    }
    if (c1 >= 0x30 && c1 <= 0x7e) return i + 2;
    return i + 1;
  }
  if (c >= 0x80 && c <= 0x9f) {
    if (c === 0x9b) {
      let j = i + 1;
      while (j < len && str.charCodeAt(j) >= 0x30 && str.charCodeAt(j) <= 0x3f) j++;
      while (j < len && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x2f) j++;
      return (j < len && str.charCodeAt(j) >= 0x40 && str.charCodeAt(j) <= 0x7e) ? j + 1 : -1;
    }
    if (c === 0x9d) {
      for (let j = i + 1; j < len; j++) {
        const cj = str.charCodeAt(j);
        if (cj === 0x07 || cj === 0x9c) return j + 1;
        if (cj === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2;
      }
      return -1;
    }
    if (c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) {
      for (let j = i + 1; j < len; j++) {
        const cj = str.charCodeAt(j);
        if (cj === 0x9c) return j + 1;
        if (cj === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2;
      }
      return -1;
    }
    return i + 1;
  }
  return i + 1;
}

// 单一事实来源的同源保坐标流式尾部安全切点(五轮致命 2 + 建议 1):
// 取末尾 <=windowBytes 切片, 先处理原始转义断口, 再经与 Stage 2/3a 同源的保坐标解码与零宽剥离,
// 统一检测未闭合 <!-- / < / 7-bit ESC / 8-bit C1(含全部编码与零宽混排形态), 返回原始精确安全切点。
export function findNormalizedTailSplit(text, windowBytes = 256) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  const len = s.length;
  if (len === 0) return 0;
  const winStart = Math.max(0, len - windowBytes);
  const tail = winStart === 0 ? s : s.slice(winStart);
  const tLen = tail.length;
  let cut = len;

  // 1) 末尾残缺原始转义断口(\、\u、\uXXXX 代理对、半截 JSON ST \u001b\、%、%XX 多字节、半截 %1B%5)
  // 建议 2: 向前回看 rawMin-1 处连续反斜杠数量判初始奇偶, 避免被前一个 \ 转义的字符误当新转义起点
  const rawMin = Math.max(0, tLen - 16);
  let leadSlashes = 0;
  for (let k = winStart + rawMin - 1; k >= 0 && s.charCodeAt(k) === 0x5c; k--) leadSlashes++;
  const rawStart = (leadSlashes & 1) ? rawMin + 1 : rawMin;
  for (let i = rawStart; i < tLen; i++) {
    const ch = tail.charCodeAt(i);
    if (ch === 0x5c) {
      const rem = tLen - i;
      if (rem === 1) { cut = Math.min(cut, winStart + i); break; }
      const nextCh = tail.charCodeAt(i + 1);
      if (nextCh === 0x75) {
        if (rem < 6) { cut = Math.min(cut, winStart + i); break; }
        const cp = parseHex4(tail, i + 2);
        if (cp !== -1) {
          if (cp >= 0xd800 && cp <= 0xdbff && rem < 12) { cut = Math.min(cut, winStart + i); break; }
          if (cp === 0x1b && rem === 7 && tail.charCodeAt(i + 6) === 0x5c) { cut = Math.min(cut, winStart + i); break; }
          i += 5;
        }
      } else if (nextCh === 0x2f || nextCh === 0x22 || nextCh === 0x5c
        || nextCh === 0x6e || nextCh === 0x72 || nextCh === 0x74
        || nextCh === 0x62 || nextCh === 0x66) {
        i += 1;
      }
    } else if (ch === 0x25) {
      const rem = tLen - i;
      if (rem < 3) { cut = Math.min(cut, winStart + i); break; }
      const b1 = parseHex2(tail, i + 1);
      if (b1 === -1) continue;
      if (b1 === 0x1b && rem > 3 && rem < 6 && tail.charCodeAt(i + 3) === 0x25) {
        cut = Math.min(cut, winStart + i);
        break;
      }
      if (b1 >= 0xc2 && b1 <= 0xdf && rem < 6) { cut = Math.min(cut, winStart + i); break; }
      if (b1 >= 0xe0 && b1 <= 0xef && rem < 9) { cut = Math.min(cut, winStart + i); break; }
      if (b1 >= 0xf0 && b1 <= 0xf4 && rem < 12) { cut = Math.min(cut, winStart + i); break; }
    }
  }

  // 2) 致命 3: 截除步骤 1 识别出的残缺原始转义尾部后再解码检测, 使前导 \u001b 暴露为孤立 0x1B 一并回退
  const safeTailLen = cut - winStart;
  const cleanTail = safeTailLen < tLen ? tail.slice(0, safeTailLen) : tail;
  const dec = (cleanTail.indexOf('\\') !== -1 || cleanTail.indexOf('%') !== -1)
    ? decodeJsonAndPercentWithMap(cleanTail)
    : null;
  const decStr = dec ? dec.str : cleanTail;
  const decStarts = dec ? dec.starts : null;

  // 3) 剥除零宽/非 ANSI 不可见字符(保留 0x07 BEL、0x1B ESC、0x80..0x9F C1 供 ANSI/C1 扫描)
  const dLen = decStr.length;
  const ansiCodes = new Uint16Array(dLen);
  const ansiStarts = new Int32Array(dLen);
  let ansiLen = 0;
  for (let i = 0; i < dLen; i++) {
    const c = decStr.charCodeAt(i);
    if (c !== 0x07 && c !== 0x1b && !(c >= 0x80 && c <= 0x9f) && isStage3aStripChar(c)) continue;
    ansiCodes[ansiLen] = c;
    ansiStarts[ansiLen] = decStarts ? decStarts[i] : i;
    ansiLen++;
  }
  const normAnsi = uint16ToString(ansiCodes, ansiLen);

  // 4) 正向扫描 normAnsi 中 7-bit ESC 与 8-bit C1, 找最早未闭合起始; 同时剥离已闭合 ANSI 供 HTML 扫描
  const htmlCodes = new Uint16Array(ansiLen);
  const htmlStarts = new Int32Array(ansiLen);
  let htmlLen = 0;
  for (let i = 0; i < ansiLen;) {
    const c = normAnsi.charCodeAt(i);
    if (c === 0x1b || (c >= 0x80 && c <= 0x9f)) {
      const endPos = matchClosedAnsiAt(normAnsi, i);
      if (endPos === -1) {
        // 最早未闭合 ANSI/C1 起始(同步覆盖前 200B 未闭合 \u001bP + 末尾半截 ST 与全部转义 C1/CSI 变体)
        cut = Math.min(cut, winStart + ansiStarts[i]);
        break;
      }
      i = endPos;
      continue;
    }
    if (c === 0x07) { i++; continue; }
    htmlCodes[htmlLen] = c;
    htmlStarts[htmlLen] = ansiStarts[i];
    htmlLen++;
    i++;
  }
  const normHtml = uint16ToString(htmlCodes, htmlLen);

  // 5) 在同源归一化串 normHtml 上用与 matchHtmlTagEnd 同源的正向线性扫描定位最早未闭合 HTML/注释
  const unclosedHtml = findUnclosedHtmlTailStart(normHtml);
  if (unclosedHtml !== -1) {
    cut = Math.min(cut, winStart + htmlStarts[unclosedHtml]);
  }

  return cut;
}

// 长度 >= 8 的凭证:任意连续 8 字片段(及经 4 阶段渐进流水线还原后的拆分/编码片段)都标记;4-7 字的短凭证整串匹配;
// 少于 4 字不处理。区分大小写。每段连续被标记的文字换成 ***;替换边界保护 UTF-16 代理对不被劈裂。
export function redactSecrets(text, secretsOrMatcher) {
  const t = typeof text === 'string' ? text : String(text ?? '');
  if (!t) return t;
  const matcher = compileSecretMatcher(secretsOrMatcher);
  if (matcher.empty) return t;
  let marks = null;
  let any = false;
  runSecretPipeline(t, matcher, (s, e) => {
    if (s >= e) return false;
    if (!marks) marks = new Uint8Array(t.length);
    marks.fill(1, s, e);
    any = true;
    return false;
  });
  if (!any) return t;
  // 保护 UTF-16 代理对边界:任一合法高/低代理对只要一半被标记,另一半一同并入
  for (let k = 0; k < t.length - 1; k++) {
    const hi = t.charCodeAt(k);
    if (hi >= 0xd800 && hi <= 0xdbff) {
      const lo = t.charCodeAt(k + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        if (marks[k] || marks[k + 1]) {
          marks[k] = 1;
          marks[k + 1] = 1;
        }
        k++;
      }
    }
  }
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
export function parseJsonRedacted(text, secretsOrMatcher) {
  const matcher = compileSecretMatcher(secretsOrMatcher);
  let changed = false;
  try {
    const value = JSON.parse(text, (_k, v) => {
      if (typeof v !== 'string') return v;
      const r = redactSecrets(v, matcher);
      if (r !== v) { changed = true; return stripAnsi(r); }
      return v;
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
  text = stripAnsi(text);
  if (looksLikeHtml(text)) text = stripHtml(text);
  text = cleanMessageText(text);
  text = redactSecrets(text, secrets);
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return SUMMARY_NO_TEXT;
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

// r350: 过滤 {"error":{}}、{"detail":""}、{"detail":"   "}、{"error":{"message":"   "}} 等退化 JSON，
// 仅保留含非空错误文字、非空错误类型或合法错误码的有效结构化错误。
export function isMeaningfulStructuredError(reason, obj = null) {
  if (!reason || typeof reason !== 'object') return false;
  const format = reason.format;
  if (!format || format === 'text') return false;
  if (format === 'detail' || format === 'string' || format === 'relay') {
    return nonEmptyString(reason.message);
  }
  if (format === 'anthropic' || format === 'openai') {
    if (isPlainObject(obj) && isPlainObject(obj.error)) {
      const e = obj.error;
      const hasCode = nonEmptyString(e.code)
        || httpCodeOf(e.code) !== null
        || (format === 'openai' && httpCodeOf(e.status) !== null);
      return nonEmptyString(e.message) || nonEmptyString(e.type) || hasCode;
    }
    const msg = typeof reason.message === 'string' ? reason.message.trim() : '';
    return (msg !== '' && msg !== '{}') || (Array.isArray(reason.codes) && reason.codes.some(nonEmptyString));
  }
  return false;
}

// 任意响应体文字的原因:JSON 按格式表取(退化空错误降回 text);HTML 与纯文本用摘要(去标签、压空白、最多 300 码点)。
export function reasonFromBodyText(text, secrets) {
  const trimmed = String(text ?? '').trim();
  if (trimmed[0] === '{') {
    try {
      const parsed = JSON.parse(trimmed);
      const hit = extractUpstreamError(parsed);
      if (hit && isMeaningfulStructuredError(hit, parsed)) return hit;
    } catch {}
  }
  return { format: 'text', codeStatus: null, message: summarizeUpstreamBody(text, secrets), codes: [] };
}

// ── 错误归类(方案 2.3,两个代理同一张表)────────────────────────────────────────
const QUOTA_CODES = new Set([
  'insufficient_quota', 'insufficient_balance', 'quota_exceeded',
  'billing_hard_limit_reached', 'payment_required',
  'insufficient_funds', 'arrearage',
]);
const QUOTA_TEXT_RE = /余额不足|余额已耗尽|欠费|额度不足|额度已用尽|\binsufficient(?:\s+account)?[\s_]+balance\b|\bcredit\s+balance\b|\binsufficient[\s_]+funds\b/i;
const QUOTA_400_TEXT_RE = /\b(?:insufficient[\s_]+(?:account[\s_]+)?balance|insufficient[\s_]+(?:quota|funds)|credit[\s_]+balance[\s_]+(?:is[\s_]+)?too[\s_]+low|quota[\s_]+(?:exhausted|exceeded)|credits?[\s_]+(?:exhausted|depleted))\b|账户余额不足|账户欠费|已欠费|余额已耗尽|额度已用尽/i;

export const UPSTREAM_ERROR_CATEGORIES = Object.freeze([
  'headers_timeout',
  'invalid_tool_args',
  'auth_invalid',
  'quota_exhausted',
  'content_safety',
  'context_overflow',
  'tool_unsupported',
  'model_not_found_or_denied',
  'auth_forbidden',
  'rate_limited',
  'gateway_transient',
  'network_non_retryable',
  'bad_request',
  'unknown',
]);

const AUTH_INVALID_CODES = new Set(['invalid_api_key', 'incorrect_api_key', 'authentication_error', 'unauthorized']);
const CONTENT_SAFETY_CODES = new Set(['content_filter', 'content_policy_violation', 'data_inspection_failed', 'inappropriate_content', 'moderation_blocked', '1301']);
const CONTENT_SAFETY_TEXT_RE = /flagged by moderation|moderation policy|content moderation|内容安全|安全审核|敏感内容|违规内容/i;
const CTX_OVERFLOW_DIAG_RE = /prompt is too long|maximum context length|context_length_exceeded|too many tokens|exceeds\b.{0,40}\bcontext|input\b.{0,20}\btoo long|exceed context limit|exceeds the maximum number of tokens allowed|exceeded model token limit/i;
const TOOL_UNSUPPORTED_TEXT_RE = /tools?\s+(?:is|are)\s+not\s+supported|does\s+not\s+support\s+(?:tools?|function\s*calling)|unsupported\s+parameter[^.\n]{0,30}\btools?\b|function\s*calling\s+not\s+supported|不支持(?:工具|函数调用|function)/i;
const MODEL_NOT_FOUND_TEXT_RE = /\b(?:model|deployment|engine)\b[^.\n]{0,40}\bdoes not exist\b|\bno access to model\b|模型不存在|无权访问该模型|(?:该)?模型未开通|\bmodel\b[^.\n]{0,30}\bnot\s+(?:enabled|activated)\b/i;

function getHeaderCI(headers, name) {
  if (!headers) return null;
  const target = name.toLowerCase();
  if (typeof headers.get === 'function') {
    const v = headers.get(target);
    return typeof v === 'string' ? v : null;
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target && typeof v === 'string') return v;
    }
  }
  return null;
}

function isJsonMediaType(contentType) {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  return ct === 'application/json' || (ct.startsWith('application/') && ct.endsWith('+json'));
}

function isWafOrHtml403(contentType, headers, message) {
  if (!isJsonMediaType(contentType)) return true;
  const cfMit = getHeaderCI(headers, 'cf-mitigated');
  if (cfMit && cfMit.trim().toLowerCase() === 'challenge') return true;
  return /__cf_chl|<!doctype\s+html|<html\b/i.test(String(message || ''));
}

function detectRateLimitSubKind(message) {
  const s = String(message || '');
  if (/\brpm\b|requests?\s+per\s+min|per[-\s]?minute\s+request|每分钟.*请求/i.test(s)) return 'rpm';
  if (/\btpm\b|tokens?\s+per\s+min|too\s+many\s+tokens|每分钟.*token/i.test(s)) return 'tpm';
  if (/concurren|并发|too\s+many\s+active|in[-\s]?flight/i.test(s)) return 'concurrency';
  return 'generic';
}

export function parseRetryAfterMs(header, now = Date.now()) {
  if (typeof header !== 'string') return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (!Number.isSafeInteger(sec)) return null;
    return Math.min(600_000, Math.max(1_000, sec * 1_000));
  }
  // 拒绝带符号/小数/科学计数等非整数秒且非 HTTP 日期的串
  if (/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return null;
  const diff = ts - now;
  return Math.min(600_000, Math.max(1_000, Math.floor(diff)));
}

export function diagnoseUpstreamError({
  status,
  codeStatus = null,
  categoryOverride = null,
  message = '',
  codes = [],
  contentType = '',
  headers = null,
  fetchKind = null,
  headersTimeout = false,
  notReply = false,
  retryAfterHeader = null,
  startedAt,
  now = Date.now(),
} = {}) {
  const msg = String(message ?? '');
  const lowerCodes = (Array.isArray(codes) ? codes : []).map((c) => String(c ?? '').trim().toLowerCase()).filter(Boolean);
  const hasCode = (set) => lowerCodes.some((c) => set.has(c));
  const isSlow = Number.isFinite(startedAt) && now - startedAt > SLOW_ERROR_MS;
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader ?? getHeaderCI(headers, 'retry-after'), now);

  const is200Error = status === 200 && !notReply;
  const effStatus = is200Error ? (Number.isInteger(codeStatus) ? codeStatus : 502) : status;

  const finalize = ({ category, outStatus, subKind = null, baseNoRetry = false, baseFailoverable = false, keyStateHint = null, isAccountSuspended = false }) => {
    const noRetry = baseNoRetry || isSlow;
    const failoverable = baseFailoverable && !isSlow;
    return {
      category,
      status: outStatus,
      subKind,
      noRetry,
      retryable: !noRetry,
      failoverable,
      keyStateHint,
      isAccountSuspended,
      retryAfterMs,
    };
  };

  // #1 headers_timeout
  if (headersTimeout === true || fetchKind === 'abort') {
    return finalize({ category: 'headers_timeout', outStatus: 502, baseNoRetry: true, baseFailoverable: false, keyStateHint: null });
  }

  // #2 invalid_tool_args
  if (categoryOverride === 'invalid_tool_args') {
    return finalize({ category: 'invalid_tool_args', outStatus: 502, baseNoRetry: true, baseFailoverable: false, keyStateHint: null });
  }

  // #3 auth_invalid（仅 401 或 200+error 精准鉴权码/401）
  if (effStatus === 401 || (is200Error && hasCode(AUTH_INVALID_CODES))) {
    return finalize({ category: 'auth_invalid', outStatus: 401, baseNoRetry: true, baseFailoverable: true, keyStateHint: 'invalid' });
  }

  // #4 quota_exhausted（严格按状态码桶收紧 400 与 500 桶，避免普通 500 含裸词 credit balance 被误杀为额度耗尽并冷却切 Key）
  const quotaBy402 = effStatus === 402;
  const quotaByGeneralBucket = (effStatus === 403 || effStatus === 429 || (is200Error && effStatus !== 400 && effStatus !== 500))
    && (hasCode(QUOTA_CODES) || QUOTA_TEXT_RE.test(msg));
  const quotaByTightBucket = (effStatus === 400 || effStatus === 500)
    && (hasCode(QUOTA_CODES) || QUOTA_400_TEXT_RE.test(msg));
  if (quotaBy402 || quotaByGeneralBucket || quotaByTightBucket) {
    return finalize({ category: 'quota_exhausted', outStatus: 429, baseNoRetry: true, baseFailoverable: true, keyStateHint: 'cooling_long' });
  }

  // #5 content_safety
  if ((effStatus === 400 || effStatus === 403 || effStatus === 422 || effStatus === 451 || is200Error)
    && (hasCode(CONTENT_SAFETY_CODES) || CONTENT_SAFETY_TEXT_RE.test(msg))) {
    return finalize({ category: 'content_safety', outStatus: effStatus, baseNoRetry: true, baseFailoverable: false, keyStateHint: null });
  }

  // #6 context_overflow（绝不包含 429）
  if ((effStatus === 400 || effStatus === 413 || (is200Error && effStatus !== 429))
    && CTX_OVERFLOW_DIAG_RE.test(msg)) {
    return finalize({ category: 'context_overflow', outStatus: effStatus, baseNoRetry: false, baseFailoverable: false, keyStateHint: null });
  }

  // #7 tool_unsupported
  if ((effStatus === 400 || effStatus === 422 || is200Error) && TOOL_UNSUPPORTED_TEXT_RE.test(msg)) {
    return finalize({ category: 'tool_unsupported', outStatus: effStatus, baseNoRetry: true, baseFailoverable: false, keyStateHint: null });
  }

  // #8 model_not_found_or_denied
  const modelDeniedByText = (effStatus === 400 || effStatus === 403 || is200Error)
    && (lowerCodes.includes('model_not_found') || MODEL_NOT_FOUND_TEXT_RE.test(msg));
  if (effStatus === 404 || modelDeniedByText) {
    return finalize({ category: 'model_not_found_or_denied', outStatus: effStatus, baseNoRetry: false, baseFailoverable: false, keyStateHint: null });
  }

  // #9 auth_forbidden（account_suspended 不计熔断；非 JSON/HTML/WAF 403 归 #11）
  if ((effStatus === 403 || is200Error) && lowerCodes.includes('account_suspended')) {
    return finalize({
      category: 'auth_forbidden',
      outStatus: 403,
      baseNoRetry: true,
      baseFailoverable: true,
      keyStateHint: 'cooling_long',
      isAccountSuspended: true,
    });
  }
  if (effStatus === 403) {
    if (!is200Error && isWafOrHtml403(contentType, headers, msg)) {
      return finalize({ category: 'gateway_transient', outStatus: 403, baseNoRetry: false, baseFailoverable: false, keyStateHint: null });
    }
    return finalize({ category: 'auth_forbidden', outStatus: 403, baseNoRetry: true, baseFailoverable: true, keyStateHint: 'cooling' });
  }

  // #10 rate_limited
  if (effStatus === 429) {
    return finalize({
      category: 'rate_limited',
      outStatus: 429,
      subKind: detectRateLimitSubKind(msg),
      baseNoRetry: false,
      baseFailoverable: true,
      keyStateHint: 'cooling',
    });
  }

  // #12 network_non_retryable（先于 #11 的 effStatus === 502 检查，防止 fetchKind='reset'/'dns'/'cert'/'closed' 被 502 吞成 gateway_transient）
  if (fetchKind === 'dns' || fetchKind === 'cert' || fetchKind === 'closed' || fetchKind === 'reset') {
    return finalize({ category: 'network_non_retryable', outStatus: 502, baseNoRetry: true, baseFailoverable: false, keyStateHint: null });
  }

  // #11 gateway_transient（仅原始 HTTP 或 200+error 显式携带数字 codeStatus 时才归入；无数字 codeStatus 的 200+error 归 #14 unknown）
  const hasExplicitStatus = !is200Error || Number.isInteger(codeStatus);
  if (fetchKind === 'connect' || (hasExplicitStatus && (effStatus === 500 || effStatus === 502 || effStatus === 503 || effStatus === 504 || effStatus === 529 || effStatus === 408))) {
    if (notReply) {
      return finalize({ category: 'unknown', outStatus: 502, baseNoRetry: true, baseFailoverable: false, keyStateHint: null });
    }
    return finalize({ category: 'gateway_transient', outStatus: effStatus || 502, baseNoRetry: false, baseFailoverable: false, keyStateHint: null });
  }

  // #13 bad_request
  if (effStatus === 400 || effStatus === 422) {
    return finalize({ category: 'bad_request', outStatus: effStatus, baseNoRetry: false, baseFailoverable: false, keyStateHint: null });
  }

  // #14 unknown
  if (notReply || (is200Error && !Number.isInteger(codeStatus))) {
    return finalize({ category: 'unknown', outStatus: 502, baseNoRetry: true, baseFailoverable: false, keyStateHint: null });
  }
  return finalize({ category: 'unknown', outStatus: effStatus || 502, baseNoRetry: false, baseFailoverable: false, keyStateHint: null });
}

// status:服务商的 HTTP 状态;200 带 error 时是体里的数字码,没有数字码时传 502 并置 notReply。
// notReply:「200 但内容是错误」或「200 不是回复」:上游已给出结果,重试无用。
// 返回 { status, noRetry }:noRetry 为 true 时代理回 x-should-retry:false。
export function classifyUpstreamError({ status, message = '', codes = [], notReply = false, startedAt, now = Date.now() }) {
  if (status === 401 || status === 403) return { status, noRetry: true };
  const quotaRe = (status === 400 || status === 500) ? QUOTA_400_TEXT_RE : QUOTA_TEXT_RE;
  const quota = status === 402
    || codes.some((c) => QUOTA_CODES.has(String(c).toLowerCase()))
    || quotaRe.test(String(message ?? ''));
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
export function isUpstreamHeadersTimeoutError(err) {
  return errorCodes(err).includes('UND_ERR_HEADERS_TIMEOUT');
}
export function fetchFailureKind(err) {
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError') return 'abort';
  const codes = errorCodes(err);
  if (codes.includes('UND_ERR_HEADERS_TIMEOUT')) return 'abort';
  if (codes.includes('ENOTFOUND')) return 'dns';
  if (codes.some((c) => CERT_CODE_RE.test(c))) return 'cert';
  if (codes.some((c) => CONNECT_CODES.has(c) || c === 'CONNECT_ETIMEDOUT')) return 'connect';
  if (codes.includes('UND_ERR_SOCKET')) return 'closed';
  return 'reset';
}
export function fetchFailureNoRetry(kind) {
  return kind === 'dns' || kind === 'cert' || kind === 'closed' || kind === 'reset';
}

// ── 上游响应头超时(两路本地代理共用) ───────────────────────────────────────────
// 默认 300s 对齐 Node undici 全局 dispatcher 的 headersTimeout 上限;
// 合法覆盖范围 [100, 300_000] ms,既保证测试与调优可控,又防 32 位 setTimeout 溢出或超出底层能力。
export const DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS = 300_000;
const MIN_UPSTREAM_HEADERS_TIMEOUT_MS = 100;
const MAX_UPSTREAM_HEADERS_TIMEOUT_MS = DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS;

export function resolveUpstreamHeadersTimeoutMs(raw) {
  const value = arguments.length === 0 ? process.env.CGUI_UPSTREAM_HEADERS_TIMEOUT_MS : raw;
  let ms;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS;
    ms = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS;
    ms = Number(trimmed);
    if (!Number.isSafeInteger(ms)) return DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS;
  } else {
    return DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS;
  }
  if (ms < MIN_UPSTREAM_HEADERS_TIMEOUT_MS || ms > MAX_UPSTREAM_HEADERS_TIMEOUT_MS) {
    return DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS;
  }
  return ms;
}

export function formatUpstreamHeadersTimeoutMessage(ms) {
  const label = ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
  return `upstream fetch failed: upstream headers timeout (${label})`;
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
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (total + buf.length > maxBytes) {
          const room = maxBytes - total;
          if (room > 0) chunks.push(buf.subarray(0, room));
          overflow = true;
          break;
        }
        chunks.push(buf);
        total += buf.length;
      }
    } catch {
      failed = true;
    } finally {
      if (overflow || failed) {
        try { await Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
      }
      try { reader.releaseLock(); } catch {}
    }
  }
  return { buf: Buffer.concat(chunks), overflow, failed };
}

// ── 唯一的错误写出口 ──────────────────────────────────────────────────────────
// 报错文字定稿:截 64K 窗口 → 剥 ANSI → 清理 → 打码 → (可选)改写 → 按码点截到 500。rewrite 给 400/413 的上下文超限改写用。
export function finalizeMessage(message, secrets, rewrite) {
  let s = redactSecrets(cleanMessageText(stripAnsi(scanWindow(String(message ?? '')))), secrets);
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
export function buildDiagHeaders(diag, failoverTried = 0) {
  const out = {};
  if (diag?.category) out['x-cgui-error-category'] = diag.category;
  if (diag?.category === 'rate_limited' && diag.subKind) out['x-cgui-error-subkind'] = diag.subKind;
  if (Number.isInteger(failoverTried) && failoverTried > 0) out['x-cgui-key-failover-tried'] = String(failoverTried);
  return out;
}

export function sendNotReplyError(res, raw, ctx, summaryOverride, extraHeaders = {}) {
  let obj = isPlainObject(raw) ? raw : null;
  if (!obj && typeof raw === 'string' && raw.trim()[0] === '{') {
    try { const j = JSON.parse(raw); if (isPlainObject(j)) obj = j; } catch {}
  }
  const summary = summaryOverride || summarizeUpstreamBody(raw, ctx.secrets);
  const codes = extractUpstreamError(obj)?.codes ?? [];
  const cls = classifyUpstreamError({ status: 502, message: summary, codes, notReply: true, startedAt: ctx.startedAt });
  const diag = diagnoseUpstreamError({ status: 502, message: summary, codes, notReply: true, startedAt: ctx.startedAt });
  const headers = { ...buildDiagHeaders(diag, ctx?.failoverTried || 0), ...extraHeaders };
  sendUpstreamError(res, { status: cls.status, message: UNRECOGNIZED_PREFIX + summary, noRetry: cls.noRetry, secrets: ctx.secrets, headers });
}

// 「200 但内容是错误」:obj 顶层带真值 error(整段 JSON、流里的数据行、聚合出的错误)。按格式表取原因与数字码:
// 带 400-599 数字码的按该码归类,没有的回 502(额度类 429)+ 别重试。rewrite(上下文超限改写)只在最终状态不是 429 时用:
// 某些中转把限流写成 too many tokens,改写会让命令行误触发压缩而非退避。
export function sendOkBodyError(res, obj, ctx, rewrite, extraHeaders = {}) {
  const rawHit = extractUpstreamError(obj);
  const hit = (rawHit && isMeaningfulStructuredError(rawHit, obj))
    ? rawHit
    : { codeStatus: null, message: summarizeUpstreamBody(obj, ctx.secrets), codes: [] };
  const cls = classifyUpstreamError({ status: hit.codeStatus ?? 502, message: hit.message, codes: hit.codes, notReply: hit.codeStatus === null, startedAt: ctx.startedAt });
  const diag = diagnoseUpstreamError({ status: 200, codeStatus: hit.codeStatus, message: hit.message, codes: hit.codes, contentType: 'application/json', notReply: false, startedAt: ctx.startedAt });
  const headers = { ...buildDiagHeaders(diag, ctx?.failoverTried || 0), ...extraHeaders };
  sendUpstreamError(res, { status: cls.status, message: hit.message, noRetry: cls.noRetry, secrets: ctx.secrets, rewrite: cls.status === 429 ? undefined : rewrite, headers });
}
