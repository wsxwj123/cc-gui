// React 19 / JSX 离线安全沙箱内核（PKG-2）
// 提供：sucrase 懒加载转译（32 条 LRU + 256 KiB 上限）、25 行 VLQ sourceMap 行号还原、
// JS 词法感知安全转义（含 String.raw / RegExp / while (i --> 0) 保护）、
// 词法感知静态预检、严格 CSP 两段 <script> 一次性 __cguiBoot 沙箱拼装、
// 以及父页四重 postMessage 安全校验工具。

import { normalizePreviewErr } from './previewErrors.js';

export const JSX_SANDBOX_FLAGS = 'allow-scripts allow-forms';
export const JSX_MAX_SOURCE_BYTES = 256 * 1024;
export const JSX_COMPILE_CACHE_LIMIT = 32;
export const JSX_WATCHDOG_TIMEOUT_MS = 3000;
export const JSX_MAX_MESSAGES_PER_FRAME = 50;
export const JSX_MAX_MESSAGE_FIELD_LEN = 2048;
export const JSX_MSG_CHANNEL = '__cguiJsxSandbox';
export const JSX_SUPPORTED_LANGS = Object.freeze(['jsx', 'tsx', 'react']);

export const JSX_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

// 禁止未转义出现在内联 <script> 中的 HTML 脚本逃逸 / 注释边界序列
export const RAW_SCRIPT_BREAKOUT_RE = /(?:<\/script|<!--|-->)/i;
const RAW_SCRIPT_BREAKOUT_G_RE = /(<\/script|<!--|-->)/gi;
const RAW_STYLE_BREAKOUT_RE = /<\/style/i;

const ALLOWED_MSG_KINDS = new Set(['ready', 'loaded', 'error', 'console', 'csp', 'import', 'reject']);
const PRECHECK_FORBIDDEN_ROOTS = new Set(['window', 'globalThis', 'self', 'document']);

// 判断 `/` 开启 RegExp 字面量还是除法运算符的关键字表
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void',
  'delete', 'new', 'else', 'do', 'yield', 'await', 'of',
]);

const textEncoder = new TextEncoder();

export function isJsxLang(lang) {
  const norm = String(lang || '').trim().split(/\s+/)[0].toLowerCase();
  return norm === 'jsx' || norm === 'tsx' || norm === 'react';
}

export function utf8ByteLength(str) {
  return textEncoder.encode(String(str || '')).length;
}

export function createSandboxToken() {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    const buf = new Uint8Array(16);
    globalThis.crypto.getRandomValues(buf);
    let hex = '';
    for (let i = 0; i < buf.length; i++) {
      hex += buf[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
  return `${Date.now().toString(16)}_${Math.random().toString(16).slice(2)}_${Math.random().toString(16).slice(2)}`;
}

// ── 25 行标准 Base64-VLQ v3 SourceMap 解码表 ─────────────────────────────
const VLQ_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_MAP = Object.create(null);
for (let i = 0; i < VLQ_B64.length; i++) VLQ_MAP[VLQ_B64[i]] = i;

// 将 sucrase 生成的 v3 mappings 解码为 1-based 编译后行号 -> 1-based 原始行号查找数组
export function decodeVlqLineMap(mappings) {
  const lineMap = [0]; // index 0 占位；lineMap[compiledLine1Based] = origLine1Based
  if (typeof mappings !== 'string' || !mappings) return lineMap;
  const rows = mappings.split(';');
  let origLine = 0;
  for (let r = 0; r < rows.length; r++) {
    const segs = rows[r] ? rows[r].split(',') : [];
    let mappedLine = 0;
    for (let s = 0; s < segs.length; s++) {
      const seg = segs[s];
      let idx = 0;
      const fields = [];
      while (idx < seg.length) {
        let shift = 0;
        let result = 0;
        let digit = 0;
        do {
          digit = VLQ_MAP[seg[idx++]];
          if (digit == null) break;
          result += (digit & 31) << shift;
          shift += 5;
        } while (digit & 32);
        fields.push(result & 1 ? -(result >> 1) : result >> 1);
      }
      if (fields.length >= 4) {
        origLine += fields[2];
        if (!mappedLine) mappedLine = origLine + 1;
      }
    }
    lineMap.push(mappedLine);
  }
  return lineMap;
}

export function mapSandboxLineToSource(compiledLine, lineMap) {
  if (!Number.isInteger(compiledLine) || compiledLine < 1) return null;
  if (!Array.isArray(lineMap) || lineMap.length <= 1) return compiledLine;
  const maxIdx = lineMap.length - 1;
  const clamped = Math.min(compiledLine, maxIdx);
  if (lineMap[clamped] > 0) return lineMap[clamped];
  for (let d = 1; d <= maxIdx; d++) {
    if (clamped - d >= 1 && lineMap[clamped - d] > 0) return lineMap[clamped - d];
    if (clamped + d <= maxIdx && lineMap[clamped + d] > 0) return lineMap[clamped + d];
  }
  return compiledLine;
}

// ── JS 词法感知工具：安全转义 + 静态预检 ────────────────────────────────

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
}

function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36 ||
    c > 127
  );
}

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prevToken.value);
  if (prevToken.type === 'punct') {
    const v = prevToken.value;
    if (v === ')' || v === ']' || v === '++' || v === '--') return false;
    return true;
  }
  return false;
}

function countPrecedingBackslashes(str, idx) {
  let n = 0;
  for (let p = idx - 1; p >= 0 && str.charCodeAt(p) === 92; p--) n++;
  return n;
}

// 循环转义字面量（字符串/模板/RegExp）内的危险边界序列：
// - 循环执行以彻底消除重叠序列（如 `<!-->` 先消 `<!--` 再消 `-->`）；
// - 检查 `<` 前紧邻的反斜杠数量：若为奇数个（如 `\<!--`、`\</script`），保留原 `\<`
//   并将后续字符转义为 `\x21`/`\x2f`，绝不拼成 `\\x3c` 破坏原字面量求值语义。
function escapeLiteralAngles(text) {
  let out = text;
  let guard = 0;
  while (RAW_SCRIPT_BREAKOUT_RE.test(out) && guard < 16) {
    guard++;
    const next = out.replace(RAW_SCRIPT_BREAKOUT_G_RE, (m, _g1, offset, str) => {
      if (m[0] === '<') {
        const bs = countPrecedingBackslashes(str, offset);
        if (bs % 2 === 1) {
          return '<' + (m[1] === '!' ? '\\x21' : '\\x2f') + m.slice(2);
        }
        return '\\x3c' + m.slice(1);
      }
      return m.slice(0, -1) + '\\x3e';
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

function neutralizeCommentBreakouts(text) {
  let out = text;
  let guard = 0;
  while (RAW_SCRIPT_BREAKOUT_RE.test(out) && guard < 16) {
    guard++;
    const next = out
      .replace(/<\/script/gi, '< /script')
      .replace(/<!--/g, '< !--')
      .replace(/-->/g, '-- >');
    if (next === out) break;
    out = next;
  }
  return out;
}

function countNewlines(str) {
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) === 10) n++;
  }
  return n;
}

// 扫描一段模板字面量（从起始反引号 ` 的索引 start 开始），返回各 raw 文本段与插值表达式范围
function scanTemplateLiteral(code, start) {
  const len = code.length;
  const quasis = [];
  const exprs = [];
  let i = start + 1;
  let segStart = i;

  while (i < len) {
    const ch = code[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      quasis.push({ start: segStart, end: i, raw: code.slice(segStart, i) });
      return { end: i + 1, quasis, exprs, closed: true };
    }
    if (ch === '$' && code[i + 1] === '{') {
      quasis.push({ start: segStart, end: i, raw: code.slice(segStart, i) });
      i += 2;
      const exprStart = i;
      const exprEnd = scanBalancedBraceExpr(code, i);
      exprs.push({ start: exprStart, end: exprEnd, code: code.slice(exprStart, exprEnd) });
      i = exprEnd + 1; // 跳过匹配闭合的 `}`
      segStart = i;
      continue;
    }
    i++;
  }
  quasis.push({ start: segStart, end: len, raw: code.slice(segStart, len) });
  return { end: len, quasis, exprs, closed: false };
}

// 扫描 `${ ... }` 内部表达式，返回对应闭合 `}` 的索引（正确跳过注释/字符串/正则/嵌套模板）
function scanBalancedBraceExpr(code, start) {
  const len = code.length;
  let i = start;
  let depth = 1;
  let prev = null;

  while (i < len) {
    const ch = code[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i = Math.min(len, i + 2);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < len) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === q) { i++; break; }
        i++;
      }
      prev = { type: 'string', value: '' };
      continue;
    }
    if (ch === '`') {
      const tpl = scanTemplateLiteral(code, i);
      i = tpl.end;
      prev = { type: 'template', value: '' };
      continue;
    }
    if (ch === '/' && canStartRegex(prev)) {
      i++;
      let inClass = false;
      while (i < len) {
        const c = code[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { i++; break; }
        else if (c === '\n') break;
        i++;
      }
      while (i < len && isIdentPart(code[i])) i++;
      prev = { type: 'regex', value: '' };
      continue;
    }
    if (ch === '{') {
      depth++;
      prev = { type: 'punct', value: '{' };
      i++;
      continue;
    }
    if (ch === '}') {
      depth--;
      if (depth === 0) return i;
      prev = { type: 'punct', value: '}' };
      i++;
      continue;
    }
    if (isIdentStart(ch)) {
      const s = i;
      i++;
      while (i < len && isIdentPart(code[i])) i++;
      prev = { type: 'ident', value: code.slice(s, i) };
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      while (i < len && (isIdentPart(code[i]) || code[i] === '.')) i++;
      prev = { type: 'number', value: '' };
      continue;
    }
    const two = code.slice(i, i + 2);
    if (two === '++' || two === '--' || two === '=>' || two === '&&' || two === '||' || two === '??' || two === '?.') {
      prev = { type: 'punct', value: two };
      i += 2;
      continue;
    }
    prev = { type: 'punct', value: ch };
    i++;
  }
  return len;
}

// 按 JS 词法语境转义所有可能破坏内联 <script> 的序列（</script、<!--、-->）：
// - 字符串 / 普通模板 / RegExp 字面量：将危险序列内 < / > 转为 \x3c / \x3e
// - String.raw 模板若含危险序列：转为语义 100% 等价且保留行数与原始反斜杠的 String.raw({raw:[...]}, ...)
// - 单行 / 多行注释：拆分危险序列为无害注释文本（保留换行）
// - 代码运算符语境：拆分 `-->` 为 `-- >`（保留 `while (i --> 0)` 语义）、`<!--` 为 `< !--`
// 全程严格保持物理换行数不变，保证源码行号 0 偏差。
export function escapeJsForInlineScript(code) {
  if (typeof code !== 'string' || !code) return '';
  if (!RAW_SCRIPT_BREAKOUT_RE.test(code)) return code;

  const len = code.length;
  let out = '';
  let i = 0;
  // 记录最近 3 个有效 token，用于识别 `String.raw` 标签模板与正则/除法消歧
  const recent = [];
  const pushToken = (tok) => {
    recent.push(tok);
    if (recent.length > 3) recent.shift();
  };
  const lastToken = () => (recent.length ? recent[recent.length - 1] : null);
  const isStringRawTag = () =>
    recent.length === 3 &&
    recent[0].type === 'ident' && recent[0].value === 'String' &&
    recent[1].type === 'punct' && recent[1].value === '.' &&
    recent[2].type === 'ident' && recent[2].value === 'raw';

  while (i < len) {
    const ch = code[i];

    // 空白
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      out += ch;
      i++;
      continue;
    }

    // 单行注释
    if (ch === '/' && code[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < len && code[i] !== '\n') i++;
      out += neutralizeCommentBreakouts(code.slice(start, i));
      continue;
    }

    // 多行注释
    if (ch === '/' && code[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i = Math.min(len, i + 2);
      out += neutralizeCommentBreakouts(code.slice(start, i));
      continue;
    }

    // 单/双引号字符串字面量
    if (ch === '"' || ch === "'") {
      const start = i;
      const q = ch;
      i++;
      while (i < len) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === q) { i++; break; }
        i++;
      }
      out += escapeLiteralAngles(code.slice(start, i));
      pushToken({ type: 'string', value: '' });
      continue;
    }

    // 模板字面量（含 String.raw 语义保护）
    if (ch === '`') {
      const tpl = scanTemplateLiteral(code, i);
      const rawTag = isStringRawTag();
      const hasRawBreakout = tpl.quasis.some((q) => RAW_SCRIPT_BREAKOUT_RE.test(q.raw));

      if (rawTag && hasRawBreakout && tpl.closed) {
        // String.raw`...` -> String.raw({raw:[...]}, ...exprs)
        // 严格保持物理换行数不变（用原模板总换行减去已保留的表达式换行，补齐在参数列表处）
        const origNewlines = countNewlines(code.slice(i, tpl.end));
        const rawArr = tpl.quasis.map((q) =>
          escapeLiteralAngles(JSON.stringify(q.raw.replace(/\r\n?/g, '\n'))),
        );
        const escapedExprs = tpl.exprs.map((ex) => escapeJsForInlineScript(ex.code));
        let exprNewlines = 0;
        for (let k = 0; k < escapedExprs.length; k++) exprNewlines += countNewlines(escapedExprs[k]);
        const padNewlines = '\n'.repeat(Math.max(0, origNewlines - exprNewlines));
        const args = [`{raw:[${rawArr.join(',')}]}`].concat(escapedExprs);
        out += `(${args.join(',')}${padNewlines})`;
      } else {
        let rebuilt = '`';
        for (let k = 0; k < tpl.quasis.length; k++) {
          rebuilt += escapeLiteralAngles(tpl.quasis[k].raw);
          if (k < tpl.exprs.length) {
            rebuilt += '${' + escapeJsForInlineScript(tpl.exprs[k].code) + '}';
          }
        }
        if (tpl.closed) rebuilt += '`';
        out += rebuilt;
      }
      i = tpl.end;
      pushToken({ type: 'template', value: '' });
      continue;
    }

    // RegExp 字面量
    if (ch === '/' && canStartRegex(lastToken())) {
      const start = i;
      i++;
      let inClass = false;
      while (i < len) {
        const c = code[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { i++; break; }
        else if (c === '\n') break;
        i++;
      }
      while (i < len && isIdentPart(code[i])) i++;
      out += escapeLiteralAngles(code.slice(start, i));
      pushToken({ type: 'regex', value: '' });
      continue;
    }

    // 标识符
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(code[i])) i++;
      const word = code.slice(start, i);
      out += word;
      pushToken({ type: 'ident', value: word });
      continue;
    }

    // 数字
    if (ch >= '0' && ch <= '9') {
      const start = i;
      while (i < len && (isIdentPart(code[i]) || code[i] === '.')) i++;
      const num = code.slice(start, i);
      out += num;
      pushToken({ type: 'number', value: num });
      continue;
    }

    // 代码运算符语境：`-->` 拆为 `-- >`（保留 `while (i --> 0)` 合法语义）
    if (ch === '-' && code[i + 1] === '-' && code[i + 2] === '>') {
      out += '-- >';
      pushToken({ type: 'punct', value: '--' });
      pushToken({ type: 'punct', value: '>' });
      i += 3;
      continue;
    }

    // 代码运算符语境：`<!--` 拆为 `< !--`（若紧随 `>`，下一字符也会与 `--` 隔开避免残留 `-->`）
    if (ch === '<' && code[i + 1] === '!' && code[i + 2] === '-' && code[i + 3] === '-') {
      out += '< !--';
      pushToken({ type: 'punct', value: '<' });
      pushToken({ type: 'punct', value: '!' });
      pushToken({ type: 'punct', value: '--' });
      i += 4;
      continue;
    }

    // 防止代码语境前序 `--`（如刚拆开的 `< !--`）与紧随 `>` 拼出 `-->`
    if (ch === '>' && out.endsWith('--')) {
      out += ' >';
      pushToken({ type: 'punct', value: '>' });
      i++;
      continue;
    }

    // 代码语境极端 `</script` 序列拆分
    if (ch === '<' && code.slice(i, i + 8).toLowerCase() === '</script') {
      out += '< /script';
      pushToken({ type: 'punct', value: '<' });
      pushToken({ type: 'punct', value: '/' });
      pushToken({ type: 'ident', value: 'script' });
      i += 8;
      continue;
    }

    // 双字符标点
    const two = code.slice(i, i + 2);
    if (two === '++' || two === '--' || two === '=>' || two === '&&' || two === '||' || two === '??' || two === '?.') {
      out += two;
      pushToken({ type: 'punct', value: two });
      i += 2;
      continue;
    }

    out += ch;
    pushToken({ type: 'punct', value: ch });
    i++;
  }

  return out;
}

export function assertNoRawScriptBreakout(code, label = 'script') {
  if (typeof code !== 'string') return;
  const hit = RAW_SCRIPT_BREAKOUT_RE.exec(code);
  if (hit) {
    throw new Error(`[jsx-sandbox] ${label} 包含未转义危险序列: ${hit[0]}`);
  }
}

// 词法感知静态预检：跳过注释、字符串、正则与模板静态文本（但深入 `${...}` 表达式），
// 拦截显式 `window.location` / `globalThis.location` / `self.location` / `document.location`
// 及其静态可选链/下标形式（如 `window?.location`、`window['location']`）。
export function staticSecurityPrecheck(jsCode) {
  if (typeof jsCode !== 'string' || !jsCode) return { ok: true };

  // 将源码扫为扁平 token 流（包含嵌套 `${...}` 内部 token），每个 token 带 1-based 行列号
  const tokens = [];
  const scanRange = (src, startOffset, baseLine, baseCol) => {
    const len = src.length;
    let i = startOffset;
    let line = baseLine;
    let col = baseCol;
    let prev = null;

    const advance = (count) => {
      for (let k = 0; k < count && i < len; k++) {
        if (src.charCodeAt(i) === 10) {
          line++;
          col = 1;
        } else {
          col++;
        }
        i++;
      }
    };

    while (i < len) {
      const ch = src[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
        advance(1);
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') {
        advance(2);
        while (i < len && src[i] !== '\n') advance(1);
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        advance(2);
        while (i < len && !(src[i] === '*' && src[i + 1] === '/')) advance(1);
        advance(2);
        continue;
      }
      if (ch === '"' || ch === "'") {
        const tokLine = line;
        const tokCol = col;
        const q = ch;
        let val = '';
        advance(1);
        while (i < len) {
          if (src[i] === '\\') {
            if (i + 1 < len) val += src[i + 1];
            advance(2);
            continue;
          }
          if (src[i] === q) { advance(1); break; }
          val += src[i];
          advance(1);
        }
        prev = { type: 'string', value: val, line: tokLine, col: tokCol };
        tokens.push(prev);
        continue;
      }
      if (ch === '`') {
        const tokLine = line;
        const tokCol = col;
        const tpl = scanTemplateLiteral(src, i);
        // 无插值纯模板字符串保留值（支持识别 window[`location`]）
        if (tpl.exprs.length === 0) {
          prev = { type: 'string', value: tpl.quasis[0]?.raw || '', line: tokLine, col: tokCol };
          tokens.push(prev);
          advance(tpl.end - i);
        } else {
          // 含插值模板：递归扫描每个 `${...}` 内部表达式（起始游标严格对齐起始反引号 `i`，维护 i === cur 不变量）
          let cur = i;
          for (let e = 0; e < tpl.exprs.length; e++) {
            const expr = tpl.exprs[e];
            advance(expr.start - cur);
            const exprLine = line;
            const exprCol = col;
            // 插入虚拟分隔 token，避免跨插值误拼接相邻标识符
            tokens.push({ type: 'punct', value: ';', line: exprLine, col: exprCol });
            scanRange(expr.code, 0, exprLine, exprCol);
            tokens.push({ type: 'punct', value: ';', line: exprLine, col: exprCol });
            advance(expr.end - expr.start);
            cur = expr.end;
          }
          advance(tpl.end - cur);
          prev = { type: 'template', value: '', line: tokLine, col: tokCol };
          tokens.push(prev);
        }
        continue;
      }
      if (ch === '/' && canStartRegex(prev)) {
        const tokLine = line;
        const tokCol = col;
        advance(1);
        let inClass = false;
        while (i < len) {
          const c = src[i];
          if (c === '\\') { advance(2); continue; }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) { advance(1); break; }
          else if (c === '\n') break;
          advance(1);
        }
        while (i < len && isIdentPart(src[i])) advance(1);
        prev = { type: 'regex', value: '', line: tokLine, col: tokCol };
        tokens.push(prev);
        continue;
      }
      if (isIdentStart(ch)) {
        const tokLine = line;
        const tokCol = col;
        const start = i;
        advance(1);
        while (i < len && isIdentPart(src[i])) advance(1);
        prev = { type: 'ident', value: src.slice(start, i), line: tokLine, col: tokCol };
        tokens.push(prev);
        continue;
      }
      if (ch >= '0' && ch <= '9') {
        const tokLine = line;
        const tokCol = col;
        const start = i;
        while (i < len && (isIdentPart(src[i]) || src[i] === '.')) advance(1);
        prev = { type: 'number', value: src.slice(start, i), line: tokLine, col: tokCol };
        tokens.push(prev);
        continue;
      }
      const tokLine = line;
      const tokCol = col;
      const two = src.slice(i, i + 2);
      if (two === '?.' || two === '++' || two === '--' || two === '=>' || two === '&&' || two === '||' || two === '??') {
        advance(2);
        prev = { type: 'punct', value: two, line: tokLine, col: tokCol };
        tokens.push(prev);
        continue;
      }
      advance(1);
      prev = { type: 'punct', value: ch, line: tokLine, col: tokCol };
      tokens.push(prev);
    }
  };

  scanRange(jsCode, 0, 1, 1);

  for (let idx = 0; idx < tokens.length; idx++) {
    const t = tokens[idx];
    if (t.type !== 'ident' || !PRECHECK_FORBIDDEN_ROOTS.has(t.value)) continue;
    // 若紧接在 `.` 或 `?.` 之后，属于其他对象的属性（如 `obj.window.location`），跳过
    const before = idx > 0 ? tokens[idx - 1] : null;
    if (before && before.type === 'punct' && (before.value === '.' || before.value === '?.')) continue;

    const next = tokens[idx + 1];
    if (!next || next.type !== 'punct') continue;

    // 形式 1: window.location / window?.location
    if (next.value === '.' || next.value === '?.') {
      const prop = tokens[idx + 2];
      if (prop && prop.type === 'ident' && prop.value === 'location') {
        return {
          ok: false,
          code: 'LOCATION_ACCESS_BLOCKED',
          expr: `${t.value}${next.value}location`,
          msg: `离线沙箱禁止访问 ${t.value}.location 导航接口`,
          line: t.line,
          col: t.col,
        };
      }
    }

    // 形式 2: window['location'] / window?.['location']
    let bracketIdx = -1;
    if (next.value === '[') bracketIdx = idx + 1;
    else if (next.value === '?.' && tokens[idx + 2]?.type === 'punct' && tokens[idx + 2].value === '[') {
      bracketIdx = idx + 2;
    }
    if (bracketIdx !== -1) {
      const keyTok = tokens[bracketIdx + 1];
      const closeTok = tokens[bracketIdx + 2];
      if (
        keyTok && keyTok.type === 'string' && keyTok.value === 'location' &&
        closeTok && closeTok.type === 'punct' && closeTok.value === ']'
      ) {
        return {
          ok: false,
          code: 'LOCATION_ACCESS_BLOCKED',
          expr: `${t.value}['location']`,
          msg: `离线沙箱禁止访问 ${t.value}.location 导航接口`,
          line: t.line,
          col: t.col,
        };
      }
    }
  }

  return { ok: true };
}

// ── sucrase 懒加载 + 32 条 LRU 编译缓存 ─────────────────────────────────
let sucrasePromise = null;
async function loadSucrase() {
  if (!sucrasePromise) {
    // PKG-0 避坑点 1：必须按包名导入 'sucrase'（Node 自动走 CJS，Vite 自动走 ESM）
    sucrasePromise = import('sucrase').then((mod) => mod.default || mod);
  }
  return sucrasePromise;
}

const compileCache = new Map();

export function clearJsxCompileCache() {
  compileCache.clear();
}

export function getJsxCompileCacheSize() {
  return compileCache.size;
}

function lruGet(key) {
  if (!compileCache.has(key)) return undefined;
  const val = compileCache.get(key);
  compileCache.delete(key);
  compileCache.set(key, val);
  return val;
}

function lruSet(key, val) {
  if (compileCache.has(key)) {
    compileCache.delete(key);
  } else if (compileCache.size >= JSX_COMPILE_CACHE_LIMIT) {
    const oldestKey = compileCache.keys().next().value;
    compileCache.delete(oldestKey);
  }
  compileCache.set(key, val);
}

// 统一行终止符，避免 Unicode LS/PS 或 CRLF 导致前后端行计数漂移
function normalizeSourceNewlines(source) {
  return String(source || '').replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n');
}

export async function compileJsxSource(rawSource, options = {}) {
  const source = normalizeSourceNewlines(rawSource);
  const sourceBytes = utf8ByteLength(source);
  if (sourceBytes > JSX_MAX_SOURCE_BYTES) {
    return {
      ok: false,
      error: {
        type: 'size',
        code: 'SOURCE_TOO_LARGE',
        msg: `源码体积 ${(sourceBytes / 1024).toFixed(1)} KiB 超过离线沙箱 256 KiB 上限，已切换为源码查看`,
        line: null,
        col: null,
      },
    };
  }

  const lang = String(options.lang || 'tsx').toLowerCase();
  const filePath = options.filePath || (lang === 'jsx' ? 'Artifact.jsx' : 'Artifact.tsx');
  const cacheKey = `${filePath}\0${source}`;
  const cached = lruGet(cacheKey);
  if (cached) {
    return { ...cached, cached: true };
  }

  const sucrase = await loadSucrase();
  let transformed;
  try {
    transformed = sucrase.transform(source, {
      transforms: ['jsx', 'typescript', 'imports'],
      jsxRuntime: 'automatic',
      production: true,
      disableESTransforms: true,
      filePath,
      sourceMapOptions: { compiledFilename: 'sandbox-user.js' },
    });
  } catch (err) {
    const loc = err && err.loc ? err.loc : null;
    const rawMsg = String((err && err.message) || 'JSX 语法编译失败');
    let line = loc && Number.isFinite(loc.line) ? loc.line : null;
    let col = loc && Number.isFinite(loc.column) ? loc.column : null;
    if (line == null) {
      const m = /\((\d+):(\d+)\)/.exec(rawMsg);
      if (m) {
        line = parseInt(m[1], 10);
        col = parseInt(m[2], 10);
      }
    }
    return {
      ok: false,
      error: {
        type: 'compile',
        code: 'COMPILE_ERROR',
        msg: rawMsg.replace(/^Error transforming [^:]+:\s*/i, ''),
        line,
        col,
      },
    };
  }

  const lineMap = decodeVlqLineMap(transformed.sourceMap && transformed.sourceMap.mappings);

  // 对转译后的标准 JS 执行词法感知静态预检（避免误伤 JSX 文本与注释）
  const precheck = staticSecurityPrecheck(transformed.code);
  if (!precheck.ok) {
    const mappedLine = mapSandboxLineToSource(precheck.line, lineMap);
    return {
      ok: false,
      error: {
        type: 'csp',
        code: precheck.code,
        msg: precheck.msg,
        line: mappedLine,
        col: precheck.col,
      },
    };
  }

  const escapedCode = escapeJsForInlineScript(transformed.code);
  try {
    assertNoRawScriptBreakout(escapedCode, 'compiled user code');
  } catch (err) {
    return {
      ok: false,
      error: {
        type: 'csp',
        code: 'SCRIPT_BREAKOUT_BLOCKED',
        msg: err.message || '检测到不安全的脚本闭合序列，已拒绝挂载预览',
        line: null,
        col: null,
      },
    };
  }

  const result = {
    ok: true,
    code: escapedCode,
    lineMap,
    sourceBytes,
    cached: false,
  };
  lruSet(cacheKey, result);
  return result;
}

// ── 懒加载离线 Runtime（Vite 虚拟模块，首屏 0 KB 增量） ───────────────────
let runtimePromise = null;
export async function loadSandboxRuntime() {
  if (!runtimePromise) {
    runtimePromise = import('virtual:cgui-jsx-sandbox-runtime');
  }
  return runtimePromise;
}

// ── 沙箱引导层脚本生成（严格两段 <script> 的第 1 段） ──────────────────────
// 关键顺序（PKG-0 全部避坑点落位）：
// 1. 私有闭包缓存全部原生引用 + FRAME_TOKEN（绝不挂 window）+ Object.create(null) 无原型载荷；
// 2. 在 Runtime IIFE 评估之前先钩住 window.reportError，并包装 setTimeout/setInterval/rAF
//    与 EventTarget.prototype.addEventListener（捕获原始 err.stack，根治 WebKit "Script error."）；
// 3. 在私有闭包内执行 Runtime IIFE（var __cguiRt 局限于闭包内，零全局污染）；
// 4. 安装全部同步安全封堵（网络/弹窗/document.write/媒体属性与 setAttribute/DOM 插入与 innerHTML/导航）；
// 5. 挂载一次性 window.__cguiBoot(outerFactory, probeStack)：调用瞬间 delete window.__cguiBoot，
//    随后再启动 MutationObserver（绝不早于第二段 <script> 解析），以双层作用域执行用户模块并挂载 React 19。
function buildBootstrapScript({ runtimeJs, token, compiledLineCount }) {
  const tokenLit = JSON.stringify(String(token));
  const channelLit = JSON.stringify(JSX_MSG_CHANNEL);
  const maxMsgs = JSX_MAX_MESSAGES_PER_FRAME;
  const maxField = JSX_MAX_MESSAGE_FIELD_LEN;
  const lineCountLit = Math.max(1, Number(compiledLineCount) || 1);

  return `(function(){
  'use strict';
  var FRAME_TOKEN=${tokenLit};
  var MSG_CHANNEL=${channelLit};
  var MAX_MSGS=${maxMsgs};
  var MAX_FIELD=${maxField};
  var USER_LINE_COUNT=${lineCountLit};

  var objCreate=Object.create;
  var objDefine=Object.defineProperty;
  var objGetDesc=Object.getOwnPropertyDescriptor;
  var objHasOwn=Object.prototype.hasOwnProperty;
  var strSlice=String.prototype.slice;
  var strSplit=String.prototype.split;
  var arrSlice=Array.prototype.slice;
  var postMsg=window.parent&&window.parent.postMessage?window.parent.postMessage.bind(window.parent):function(){};
  var addWinListener=window.addEventListener.bind(window);
  var origSetTimeout=window.setTimeout.bind(window);
  var origClearTimeout=window.clearTimeout.bind(window);
  var origSetInterval=window.setInterval.bind(window);
  var origClearInterval=window.clearInterval.bind(window);
  var origRAF=window.requestAnimationFrame?window.requestAnimationFrame.bind(window):function(cb){return origSetTimeout(cb,16);};
  var origCancelRAF=window.cancelAnimationFrame?window.cancelAnimationFrame.bind(window):origClearTimeout;
  var origQueueMicrotask=typeof window.queueMicrotask==='function'?window.queueMicrotask.bind(window):null;
  var origConsoleError=typeof console!=='undefined'&&console.error?console.error.bind(console):function(){};
  var origConsoleInfo=typeof console!=='undefined'&&console.info?console.info.bind(console):function(){};

  var sentCount=0;
  var userStartLine=0;
  var userEndLine=0;
  var reportedErrs=typeof WeakSet==='function'?new WeakSet():null;

  // 首载令牌握手：用户代码执行前通过顶层原生 addWinListener 绑定 load，
  // 强制校验 ev.isTrusted === true + 单次发送标志，杜绝 window.dispatchEvent(new Event('load')) 伪造握手；
  // 若首载前发生动态混淆导航逃逸，新文档缺失该监听与私有 FRAME_TOKEN，宿主超时即熔断卸载
  var loadedSent=false;
  addWinListener('load',function(ev){
    if(loadedSent||!ev||ev.isTrusted!==true)return;
    loadedSent=true;
    sendMsg('loaded',{});
  });

  function clampStr(v){
    var s='';
    try{s=v==null?'':String(v);}catch(_){s='[unserializable]';}
    return s.length>MAX_FIELD?strSlice.call(s,0,MAX_FIELD):s;
  }

  // 无原型载荷免疫 Object.prototype setter 窃取 FRAME_TOKEN
  function sendMsg(kind,data){
    if(kind!=='ready'&&kind!=='loaded'){
      if(sentCount>=MAX_MSGS)return;
      sentCount++;
    }
    var envelope=objCreate(null);
    var payload=objCreate(null);
    payload.token=FRAME_TOKEN;
    payload.kind=kind;
    if(data){
      if(data.msg!=null)payload.msg=clampStr(data.msg);
      if(data.compiledLine!=null&&Number.isFinite(data.compiledLine)&&data.compiledLine>=1){
        payload.compiledLine=Math.trunc(data.compiledLine);
      }
      if(data.col!=null&&Number.isFinite(data.col)&&data.col>=0){
        payload.col=Math.trunc(data.col);
      }
      if(data.pkg!=null)payload.pkg=clampStr(data.pkg);
      if(data.code!=null)payload.code=clampStr(data.code);
    }
    envelope[MSG_CHANNEL]=payload;
    try{postMsg(envelope,'*');}catch(_){}
  }

  function parseStackLineCols(stack){
    var out=[];
    if(typeof stack!=='string'||!stack)return out;
    var lines=strSplit.call(stack,'\\n');
    for(var i=0;i<lines.length;i++){
      var row=lines[i];
      var m=/(?:about:srcdoc|srcdoc|@[^\\n]*|at\\s+[^\\n]*?):(\\d+):(\\d+)\\)?/.exec(row);
      if(!m)m=/:(\\d+):(\\d+)\\)?\\s*$/.exec(row);
      if(m){
        var ln=parseInt(m[1],10);
        var cl=parseInt(m[2],10);
        if(ln>0)out.push({line:ln,col:cl});
      }
    }
    return out;
  }

  function resolveUserLocFromStack(stack){
    if(!userStartLine)return null;
    var frames=parseStackLineCols(stack);
    for(var i=0;i<frames.length;i++){
      var f=frames[i];
      if(f.line>=userStartLine&&f.line<=userEndLine){
        return {compiledLine:f.line-userStartLine+1,col:f.col};
      }
    }
    return null;
  }

  function isPromiseLike(v){
    return !!(v&&(typeof v==='object'||typeof v==='function')&&typeof v.then==='function');
  }

  function reportRawError(kind,err,fallbackLine,fallbackCol){
    if(err&&typeof err==='object'&&reportedErrs){
      if(reportedErrs.has(err))return;
      try{reportedErrs.add(err);}catch(_){}
    }
    var msg='脚本运行时错误';
    var loc=null;
    var extraCode=null;
    var extraPkg=null;
    var finalKind=kind||'error';
    if(err&&typeof err==='object'){
      if(err.__cguiKind)finalKind=err.__cguiKind;
      if(err.__cguiCode)extraCode=err.__cguiCode;
      if(err.__cguiPkg)extraPkg=err.__cguiPkg;
      msg=err.message?(err.name&&err.name!=='Error'&&err.message.indexOf(err.name)!==0?err.name+': '+err.message:String(err.message)):String(err);
      loc=resolveUserLocFromStack(err.stack);
    }else if(err!=null){
      msg=String(err);
    }
    if(!loc&&userStartLine&&Number.isFinite(fallbackLine)&&fallbackLine>=userStartLine&&fallbackLine<=userEndLine){
      loc={compiledLine:fallbackLine-userStartLine+1,col:Number.isFinite(fallbackCol)?fallbackCol:null};
    }
    sendMsg(finalKind,{
      msg:msg,
      compiledLine:loc?loc.compiledLine:null,
      col:loc?loc.col:null,
      code:extraCode,
      pkg:extraPkg
    });
  }

  function reportCsp(msg,code){
    var loc=null;
    try{throw new Error('csp');}catch(e){loc=resolveUserLocFromStack(e&&e.stack);}
    sendMsg('csp',{msg:msg,code:code||'CSP_BLOCKED',compiledLine:loc?loc.compiledLine:null,col:loc?loc.col:null});
  }

  // ── 1. 在 React 19 Runtime 评估之前钩住 window.reportError ──────────
  var hookedReportError=function(err){
    try{reportRawError('error',err);}catch(_){}
  };
  try{objDefine(window,'reportError',{value:hookedReportError,writable:false,configurable:false});}
  catch(_){try{window.reportError=hookedReportError;}catch(__){}}

  // ── 2. 包装 timer（>=16ms / 活跃 <=100）与 EventTarget.addEventListener ─
  var MAX_ACTIVE_TIMERS=100;
  var activeTimeoutIds=new Set();
  var activeIntervalIds=new Set();
  var activeRafIds=new Set();
  function totalTimers(){return activeTimeoutIds.size+activeIntervalIds.size+activeRafIds.size;}

  function wrapUserCb(fn,onFinish){
    return function(){
      if(onFinish)onFinish();
      try{return fn.apply(this,arguments);}
      catch(err){
        if(isPromiseLike(err))throw err;
        reportRawError('error',err);
        return undefined;
      }
    };
  }

  var safeSetTimeout=function(fn,delay){
    if(typeof fn!=='function'){reportCsp('沙箱禁止 setTimeout 字符串求值','TIMER_EVAL_BLOCKED');return 0;}
    if(totalTimers()>=MAX_ACTIVE_TIMERS){reportCsp('活跃定时器数量超出 100 上限','TIMER_LIMIT');return 0;}
    var args=arrSlice.call(arguments,2);
    var id=0;
    id=origSetTimeout(wrapUserCb(function(){return fn.apply(undefined,args);},function(){activeTimeoutIds.delete(id);}),Number(delay)||0);
    activeTimeoutIds.add(id);
    return id;
  };
  var safeClearTimeout=function(id){activeTimeoutIds.delete(id);return origClearTimeout(id);};

  var safeSetInterval=function(fn,delay){
    if(typeof fn!=='function'){reportCsp('沙箱禁止 setInterval 字符串求值','TIMER_EVAL_BLOCKED');return 0;}
    if(totalTimers()>=MAX_ACTIVE_TIMERS){reportCsp('活跃定时器数量超出 100 上限','TIMER_LIMIT');return 0;}
    var args=arrSlice.call(arguments,2);
    var clamped=Math.max(16,Number(delay)||0);
    var id=origSetInterval(wrapUserCb(function(){return fn.apply(undefined,args);}),clamped);
    activeIntervalIds.add(id);
    return id;
  };
  var safeClearInterval=function(id){activeIntervalIds.delete(id);return origClearInterval(id);};

  var safeRAF=function(fn){
    if(typeof fn!=='function')return 0;
    if(totalTimers()>=MAX_ACTIVE_TIMERS){reportCsp('活跃动画帧定时器超出 100 上限','TIMER_LIMIT');return 0;}
    var id=0;
    id=origRAF(wrapUserCb(fn,function(){activeRafIds.delete(id);}));
    activeRafIds.add(id);
    return id;
  };
  var safeCancelRAF=function(id){activeRafIds.delete(id);return origCancelRAF(id);};
  var safeQueueMicrotask=function(fn){
    if(typeof fn!=='function'||!origQueueMicrotask)return;
    origQueueMicrotask(wrapUserCb(fn));
  };

  try{
    objDefine(window,'setTimeout',{value:safeSetTimeout,writable:false,configurable:false});
    objDefine(window,'clearTimeout',{value:safeClearTimeout,writable:false,configurable:false});
    objDefine(window,'setInterval',{value:safeSetInterval,writable:false,configurable:false});
    objDefine(window,'clearInterval',{value:safeClearInterval,writable:false,configurable:false});
    objDefine(window,'requestAnimationFrame',{value:safeRAF,writable:false,configurable:false});
    objDefine(window,'cancelAnimationFrame',{value:safeCancelRAF,writable:false,configurable:false});
    if(origQueueMicrotask){
      objDefine(window,'queueMicrotask',{value:safeQueueMicrotask,writable:false,configurable:false});
    }
  }catch(_){}

  // 包装 EventTarget.prototype.addEventListener，根治 WebKit 回调脱敏为 "Script error."
  var origAddEL=EventTarget.prototype.addEventListener;
  var origRemoveEL=EventTarget.prototype.removeEventListener;
  var listenerMap=typeof WeakMap==='function'?new WeakMap():null;
  var getWrappedListener=function(listener){
    if(!listener)return listener;
    if(typeof listener!=='function'&&typeof listener.handleEvent!=='function')return listener;
    if(listenerMap&&listenerMap.has(listener))return listenerMap.get(listener);
    var wrapped=function(){
      try{
        if(typeof listener==='function')return listener.apply(this,arguments);
        return listener.handleEvent.apply(listener,arguments);
      }catch(err){
        if(isPromiseLike(err))throw err;
        reportRawError('error',err);
        return undefined;
      }
    };
    if(listenerMap)listenerMap.set(listener,wrapped);
    return wrapped;
  };
  try{
    objDefine(EventTarget.prototype,'addEventListener',{
      value:function(type,listener,options){return origAddEL.call(this,type,getWrappedListener(listener),options);},
      writable:false,configurable:false
    });
    objDefine(EventTarget.prototype,'removeEventListener',{
      value:function(type,listener,options){
        var w=listenerMap&&listener&&listenerMap.has(listener)?listenerMap.get(listener):listener;
        return origRemoveEL.call(this,type,w,options);
      },
      writable:false,configurable:false
    });
  }catch(_){}

  // 内存 Storage 垫片（无 allow-same-origin 时防止访问 localStorage/sessionStorage 崩溃）
  function makeMemStorage(){
    var store=objCreate(null);
    return {
      getItem:function(k){return objHasOwn.call(store,k)?store[k]:null;},
      setItem:function(k,v){store[k]=String(v);},
      removeItem:function(k){delete store[k];},
      clear:function(){store=objCreate(null);},
      key:function(i){return Object.keys(store)[i]||null;},
      get length(){return Object.keys(store).length;}
    };
  }
  ['localStorage','sessionStorage'].forEach(function(name){
    var ok=false;
    try{var s=window[name];s.setItem('__cgui','1');s.removeItem('__cgui');ok=true;}catch(_){}
    if(!ok){try{objDefine(window,name,{value:makeMemStorage(),configurable:true});}catch(_){}}
  });

  // ── 3. 在私有闭包内执行离线 React 19 + Lucide Runtime IIFE ─────────
  var __cguiRt;
  ${runtimeJs}
  var RUNTIME_MODULES=__cguiRt&&__cguiRt.SANDBOX_MODULES?__cguiRt.SANDBOX_MODULES:objCreate(null);
  __cguiRt=null;
  var ReactMod=RUNTIME_MODULES['react'];
  var ReactDOMClientMod=RUNTIME_MODULES['react-dom/client'];

  // ── 4. 网络 / 弹窗 / 文档写 / 导航 / 同步 DOM 与媒体外联封堵 ───────
  addWinListener('error',function(ev){
    try{
      if(ev&&ev.error){reportRawError('error',ev.error,ev.lineno,ev.colno);return;}
      var msg=(ev&&ev.message)||'脚本运行时错误';
      var ln=ev&&ev.lineno;
      var cl=ev&&ev.colno;
      var loc=(userStartLine&&ln>=userStartLine&&ln<=userEndLine)?{compiledLine:ln-userStartLine+1,col:cl}:null;
      sendMsg('error',{msg:msg,compiledLine:loc?loc.compiledLine:null,col:loc?loc.col:null});
    }catch(_){}
  });
  addWinListener('unhandledrejection',function(ev){
    try{
      var reason=ev&&ev.reason;
      if(reason&&typeof reason==='object'&&reason instanceof Error){
        reportRawError('reject',reason);
      }else{
        sendMsg('reject',{msg:reason!=null?String(reason):'未处理的 Promise 拒绝'});
      }
    }catch(_){}
  });
  try{
    console.error=function(){
      try{
        var parts=[];
        for(var i=0;i<arguments.length;i++){
          var a=arguments[i];
          parts.push(a&&a.message?a.message:String(a));
        }
        sendMsg('console',{msg:parts.join(' ')});
      }catch(_){}
      return origConsoleError.apply(console,arguments);
    };
  }catch(_){}

  // 封堵原生阻塞弹窗与打印
  var noopAlert=function(m){try{origConsoleInfo('[sandbox alert]',m);}catch(_){}};
  var noopConfirm=function(){return false;};
  var noopPrompt=function(){return null;};
  var noopOpen=function(){reportCsp('离线沙箱禁止打开新窗口 (window.open)','POPUP_BLOCKED');return null;};
  var noopPrint=function(){};
  [['alert',noopAlert],['confirm',noopConfirm],['prompt',noopPrompt],['open',noopOpen],['print',noopPrint]].forEach(function(pair){
    try{objDefine(window,pair[0],{value:pair[1],writable:false,configurable:false});}
    catch(_){try{window[pair[0]]=pair[1];}catch(__){}}
  });

  // 封堵网络 API
  var blockedFetch=function(input){
    var u=typeof input==='string'?input:(input&&input.url?String(input.url):'');
    reportCsp('离线沙箱禁止 fetch 网络请求'+(u?': '+u:''),'NET_BLOCKED');
    return Promise.reject(new TypeError('离线沙箱禁止网络请求'));
  };
  var BlockedXHR=function(){reportCsp('离线沙箱禁止 XMLHttpRequest 网络请求','NET_BLOCKED');};
  BlockedXHR.prototype.open=function(){reportCsp('离线沙箱禁止 XMLHttpRequest 网络请求','NET_BLOCKED');throw new TypeError('离线沙箱禁止网络请求');};
  BlockedXHR.prototype.send=function(){throw new TypeError('离线沙箱禁止网络请求');};
  var BlockedWS=function(){reportCsp('离线沙箱禁止 WebSocket 连接','NET_BLOCKED');throw new TypeError('离线沙箱禁止 WebSocket');};
  var BlockedES=function(){reportCsp('离线沙箱禁止 EventSource 连接','NET_BLOCKED');throw new TypeError('离线沙箱禁止 EventSource');};
  [['fetch',blockedFetch],['XMLHttpRequest',BlockedXHR],['WebSocket',BlockedWS],['EventSource',BlockedES]].forEach(function(pair){
    try{objDefine(window,pair[0],{value:pair[1],writable:false,configurable:false});}
    catch(_){try{window[pair[0]]=pair[1];}catch(__){}}
  });
  try{
    if(typeof navigator!=='undefined'){
      objDefine(navigator,'sendBeacon',{value:function(){reportCsp('离线沙箱禁止 navigator.sendBeacon','NET_BLOCKED');return false;},writable:false,configurable:false});
    }
  }catch(_){}

  // 封堵 document.write / writeln / open
  ['write','writeln','open'].forEach(function(m){
    try{
      objDefine(Document.prototype,m,{value:function(){reportCsp('离线沙箱禁止 document.'+m,'DOC_WRITE_BLOCKED');},writable:false,configurable:false});
      objDefine(document,m,{value:function(){reportCsp('离线沙箱禁止 document.'+m,'DOC_WRITE_BLOCKED');},writable:false,configurable:false});
    }catch(_){}
  });

  // URL 与 DOM 同步净化拦截器（杜绝 Chromium page.on('request') 提前发包）
  var FORBIDDEN_TAGS={META:1,BASE:1,LINK:1,SCRIPT:1,IFRAME:1,OBJECT:1,EMBED:1};
  var MEDIA_SRC_TAGS={IMG:1,AUDIO:1,VIDEO:1,SOURCE:1,TRACK:1,INPUT:1};
  var SVG_DATA_HREF_TAGS={IMAGE:1,FEIMAGE:1};
  var SVG_FRAGMENT_HREF_TAGS={USE:1};
  var BLOCKED_URL_TAGS={SCRIPT:1,LINK:1,IFRAME:1,OBJECT:1,EMBED:1};
  var XLINK_NS='http://www.w3.org/1999/xlink';

  function isSafeInlineDataUrl(val){
    if(val==null)return true;
    var s=String(val).trim();
    if(!s)return true;
    return /^(?:data:|blob:)/i.test(s);
  }
  function isSafeHashRef(val){
    if(val==null)return true;
    var s=String(val).trim();
    if(!s)return true;
    return s[0]==='#';
  }
  function isSafeSrcset(val){
    if(val==null)return true;
    var s=String(val).trim();
    if(!s)return true;
    var items=s.split(',');
    for(var i=0;i<items.length;i++){
      var part=items[i].trim().split(/\\s+/)[0];
      if(part&&!/^(?:data:|blob:)/i.test(part))return false;
    }
    return true;
  }
  // 严格线性 O(N) CSS Syntax Level 3 词法扫描与同步净化器（零指数/二次回溯正则，不提前破坏引号与括号边界）
  function isCssWs(c){return c===' '||c==='\\t'||c==='\\n'||c==='\\r'||c==='\\f';}
  function isCssHex(c){return (c>='0'&&c<='9')||(c>='a'&&c<='f')||(c>='A'&&c<='F');}
  function isCssIdentChar(c){
    return (c>='a'&&c<='z')||(c>='A'&&c<='Z')||(c>='0'&&c<='9')||c==='-'||c==='_'||c.charCodeAt(0)>=128;
  }
  function readCssEscape(s,pos,limit){
    var end=limit==null?s.length:limit;
    if(pos+1>=end)return {next:end,ch:'\\ufffd',isNewline:false};
    var c1=s[pos+1];
    if(c1==='\\n'||c1==='\\f')return {next:pos+2,ch:'',isNewline:true};
    if(c1==='\\r')return {next:(pos+2<end&&s[pos+2]==='\\n')?pos+3:pos+2,ch:'',isNewline:true};
    if(isCssHex(c1)){
      var j=pos+1;
      var maxJ=Math.min(end,pos+7);
      while(j<maxJ&&isCssHex(s[j]))j++;
      var cp=parseInt(s.slice(pos+1,j),16);
      if(j<end){
        if(s[j]==='\\r'&&j+1<end&&s[j+1]==='\\n')j+=2;
        else if(isCssWs(s[j]))j+=1;
      }
      var ch='\\ufffd';
      if(Number.isFinite(cp)&&cp>0&&cp<=0x10ffff){
        try{ch=String.fromCodePoint(cp);}catch(_){ch='';}
      }
      return {next:j,ch:ch,isNewline:false};
    }
    return {next:pos+2,ch:c1,isNewline:false};
  }
  function stripCssCommentsLinear(cssText){
    var len=cssText.length;
    var out='';
    var segStart=0;
    var quote='';
    var i=0;
    while(i<len){
      var c=cssText[i];
      if(quote){
        if(c==='\\\\'){i=readCssEscape(cssText,i,len).next;continue;}
        if(c===quote||c==='\\n'||c==='\\r'||c==='\\f'){quote='';}
        i++;
        continue;
      }
      if(c==='\\\\'){i=readCssEscape(cssText,i,len).next;continue;}
      if(c==='"'||c==="'"){quote=c;i++;continue;}
      if(c==='/'&&i+1<len&&cssText[i+1]==='*'){
        out+=cssText.slice(segStart,i)+' ';
        var close=cssText.indexOf('*/',i+2);
        i=close===-1?len:close+2;
        segStart=i;
        continue;
      }
      i++;
    }
    if(segStart<len)out+=cssText.slice(segStart);
    return out;
  }
  function readCssString(s,quotePos,limit){
    var q=s[quotePos];
    var i=quotePos+1;
    var decoded='';
    var closed=false;
    while(i<limit){
      var c=s[i];
      if(c==='\\\\'){
        var esc=readCssEscape(s,i,limit);
        decoded+=esc.ch;
        i=esc.next;
        continue;
      }
      if(c===q){closed=true;i++;break;}
      if(c==='\\n'||c==='\\r'||c==='\\f')break;
      decoded+=c;
      i++;
    }
    return {end:i,closed:closed,decoded:decoded};
  }
  function readCssIdent(s,pos,limit){
    var i=pos;
    var decoded='';
    while(i<limit){
      var c=s[i];
      if(c==='\\\\'){
        if(i+1<limit&&s[i+1]!=='\\n'&&s[i+1]!=='\\r'&&s[i+1]!=='\\f'){
          var esc=readCssEscape(s,i,limit);
          decoded+=esc.ch;
          i=esc.next;
          continue;
        }
        break;
      }
      if(isCssIdentChar(c)){decoded+=c;i++;continue;}
      break;
    }
    return {end:i,decoded:decoded};
  }
  function findMatchingParen(s,openPos,limit){
    var depth=1;
    var i=openPos+1;
    while(i<limit&&depth>0){
      var c=s[i];
      if(c==='"'||c==="'"){i=readCssString(s,i,limit).end;continue;}
      if(c==='\\\\'){i=readCssEscape(s,i,limit).next;continue;}
      if(c==='('){depth++;i++;continue;}
      if(c===')'){depth--;i++;continue;}
      i++;
    }
    return {end:i,closed:depth===0};
  }
  function isAllowedCssUrlValue(u){
    var t=String(u||'').trim();
    return !t||/^(?:data:|blob:|#)/i.test(t);
  }
  function inspectUrlArgs(s,innerStart,innerEnd,closed){
    if(!closed)return true;
    var i=innerStart;
    while(i<innerEnd&&isCssWs(s[i]))i++;
    if(i>=innerEnd)return false;
    if(s[i]==='"'||s[i]==="'"){
      var st=readCssString(s,i,innerEnd);
      if(!st.closed||!isAllowedCssUrlValue(st.decoded))return true;
      var k=st.end;
      while(k<innerEnd){
        var ck=s[k];
        if(isCssWs(ck)){k++;continue;}
        if(ck==='"'||ck==="'"){
          var extraSt=readCssString(s,k,innerEnd);
          if(!extraSt.closed||!isAllowedCssUrlValue(extraSt.decoded))return true;
          k=extraSt.end;
          continue;
        }
        if(ck==='\\\\'){k=readCssEscape(s,k,innerEnd).next;continue;}
        k++;
      }
      return false;
    }
    var decoded='';
    while(i<innerEnd&&!isCssWs(s[i])){
      var c=s[i];
      if(c==='\\\\'){
        var esc=readCssEscape(s,i,innerEnd);
        if(esc.isNewline)return true;
        decoded+=esc.ch;
        i=esc.next;
        continue;
      }
      if(c==='"'||c==="'"||c==='(')return true;
      decoded+=c;
      i++;
    }
    if(!isAllowedCssUrlValue(decoded))return true;
    while(i<innerEnd&&isCssWs(s[i]))i++;
    if(i<innerEnd)return true;
    return false;
  }
  function inspectImageSetArgs(s,innerStart,innerEnd,closed,depthGuard){
    if(!closed||depthGuard>16)return true;
    var i=innerStart;
    while(i<innerEnd){
      var c=s[i];
      if(isCssWs(c)||c===','){i++;continue;}
      if(c==='"'||c==="'"){
        var st=readCssString(s,i,innerEnd);
        if(!st.closed||!isAllowedCssUrlValue(st.decoded))return true;
        i=st.end;
        continue;
      }
      if(c==='\\\\'||isCssIdentChar(c)){
        var id=readCssIdent(s,i,innerEnd);
        var name=id.decoded.toLowerCase();
        var j=id.end;
        while(j<innerEnd&&isCssWs(s[j]))j++;
        if(j<innerEnd&&s[j]==='('){
          var p=findMatchingParen(s,j,innerEnd);
          var argStart=j+1;
          var argEnd=p.closed?p.end-1:p.end;
          if(name==='url'||name==='src'){
            if(inspectUrlArgs(s,argStart,argEnd,p.closed))return true;
          }else if(name==='image-set'||name==='-webkit-image-set'){
            if(inspectImageSetArgs(s,argStart,argEnd,p.closed,depthGuard+1))return true;
          }else if(name==='type'){
            if(!p.closed)return true;
            var ti=argStart;
            while(ti<argEnd&&isCssWs(s[ti]))ti++;
            if(ti<argEnd&&(s[ti]==='"'||s[ti]==="'")){
              var ts=readCssString(s,ti,argEnd);
              if(!ts.closed)return true;
            }
          }else if(name==='linear-gradient'||name==='radial-gradient'||name==='conic-gradient'||name==='repeating-linear-gradient'||name==='repeating-radial-gradient'||name==='repeating-conic-gradient'){
            if(!p.closed)return true;
            if(scanCssRange(s,argStart,argEnd,false,depthGuard+1).disallowed)return true;
          }else{
            // 非白名单动态求值函数（如 var()/env()/attr() 等）一律 fail-closed 拦截
            return true;
          }
          i=p.end;
          continue;
        }
        i=id.end>i?id.end:i+1;
        continue;
      }
      i++;
    }
    return false;
  }
  function skipAtImportStmt(s,startPos,limit){
    var i=startPos;
    var depth=0;
    while(i<limit){
      var c=s[i];
      if(c==='"'||c==="'"){i=readCssString(s,i,limit).end;continue;}
      if(c==='\\\\'){i=readCssEscape(s,i,limit).next;continue;}
      if(c==='('||c==='['||c==='{'){depth++;i++;continue;}
      if(c===')'||c===']'||c==='}'){if(depth>0)depth--;i++;continue;}
      if(depth===0&&(c===';'||c==='\\n')){return i+1;}
      i++;
    }
    return limit;
  }
  function scanCssRange(s,start,limit,doStrip,depthGuard){
    if(depthGuard>16)return {disallowed:true,text:doStrip?'none':''};
    var disallowed=false;
    var out='';
    var segStart=start;
    var i=start;
    while(i<limit){
      var c=s[i];
      if(c==='"'||c==="'"){
        i=readCssString(s,i,limit).end;
        continue;
      }
      if(c==='@'){
        var atId=readCssIdent(s,i+1,limit);
        if(atId.decoded.toLowerCase()==='import'){
          disallowed=true;
          if(!doStrip)return {disallowed:true,text:''};
          out+=s.slice(segStart,i)+' ';
          i=skipAtImportStmt(s,atId.end,limit);
          segStart=i;
          continue;
        }
        i=atId.end>i+1?atId.end:i+1;
        continue;
      }
      if(c==='\\\\'||isCssIdentChar(c)){
        var id=readCssIdent(s,i,limit);
        var name=id.decoded.toLowerCase();
        if(name==='url'||name==='src'||name==='image-set'||name==='-webkit-image-set'){
          var j=id.end;
          while(j<limit&&isCssWs(s[j]))j++;
          if(j<limit&&s[j]==='('){
            var p=findMatchingParen(s,j,limit);
            var argStart=j+1;
            var argEnd=p.closed?p.end-1:p.end;
            var bad=(name==='url'||name==='src')
              ?inspectUrlArgs(s,argStart,argEnd,p.closed)
              :inspectImageSetArgs(s,argStart,argEnd,p.closed,depthGuard+1);
            if(bad){
              disallowed=true;
              if(!doStrip)return {disallowed:true,text:''};
              out+=s.slice(segStart,i)+'none';
              i=p.end;
              segStart=i;
              continue;
            }
            i=p.end;
            continue;
          }
        }
        i=id.end>i?id.end:i+1;
        continue;
      }
      i++;
    }
    if(doStrip&&segStart<limit)out+=s.slice(segStart,limit);
    return {disallowed:disallowed,text:out};
  }
  function hasDisallowedCssUrl(cssText){
    if(!cssText||typeof cssText!=='string')return false;
    var clean=stripCssCommentsLinear(cssText);
    return scanCssRange(clean,0,clean.length,false,0).disallowed;
  }
  function stripDisallowedCssUrl(cssText){
    if(!cssText||typeof cssText!=='string')return cssText;
    var cur=cssText;
    for(var pass=0;pass<8;pass++){
      var clean=stripCssCommentsLinear(cur);
      var res=scanCssRange(clean,0,clean.length,true,0);
      cur=res.text;
      if(!hasDisallowedCssUrl(cur))return cur;
    }
    return '';
  }

  function guardUrlProp(proto,prop,mode){
    if(!proto)return;
    var desc=objGetDesc(proto,prop);
    if(!desc||!desc.set)return;
    try{
      objDefine(proto,prop,{
        get:desc.get,
        set:function(v){
          if(mode==='deny'){reportCsp('离线沙箱禁止外链资源属性 '+prop,'MEDIA_BLOCKED');return;}
          var sv=v==null?'':String(v);
          if(mode==='srcset'){
            if(!isSafeSrcset(sv)){reportCsp('离线沙箱禁止非 data:/blob: 外链 srcset','MEDIA_BLOCKED');return;}
          }else{
            if(!isSafeInlineDataUrl(sv)){reportCsp('离线沙箱禁止非 data:/blob: 外链 '+prop,'MEDIA_BLOCKED');return;}
          }
          return desc.set.call(this,sv);
        },
        configurable:false,
        enumerable:desc.enumerable
      });
    }catch(_){}
  }

  guardUrlProp(typeof HTMLImageElement!=='undefined'&&HTMLImageElement.prototype,'src','data');
  guardUrlProp(typeof HTMLImageElement!=='undefined'&&HTMLImageElement.prototype,'srcset','srcset');
  guardUrlProp(typeof HTMLInputElement!=='undefined'&&HTMLInputElement.prototype,'src','data');
  guardUrlProp(typeof HTMLMediaElement!=='undefined'&&HTMLMediaElement.prototype,'src','data');
  guardUrlProp(typeof HTMLVideoElement!=='undefined'&&HTMLVideoElement.prototype,'poster','data');
  guardUrlProp(typeof HTMLSourceElement!=='undefined'&&HTMLSourceElement.prototype,'src','data');
  guardUrlProp(typeof HTMLSourceElement!=='undefined'&&HTMLSourceElement.prototype,'srcset','srcset');
  guardUrlProp(typeof HTMLScriptElement!=='undefined'&&HTMLScriptElement.prototype,'src','deny');
  guardUrlProp(typeof HTMLLinkElement!=='undefined'&&HTMLLinkElement.prototype,'href','deny');
  guardUrlProp(typeof HTMLIFrameElement!=='undefined'&&HTMLIFrameElement.prototype,'src','deny');
  guardUrlProp(typeof HTMLIFrameElement!=='undefined'&&HTMLIFrameElement.prototype,'srcdoc','deny');
  guardUrlProp(typeof HTMLObjectElement!=='undefined'&&HTMLObjectElement.prototype,'data','deny');
  guardUrlProp(typeof HTMLEmbedElement!=='undefined'&&HTMLEmbedElement.prototype,'src','deny');
  guardUrlProp(typeof HTMLAnchorElement!=='undefined'&&HTMLAnchorElement.prototype,'ping','deny');
  guardUrlProp(typeof HTMLAreaElement!=='undefined'&&HTMLAreaElement.prototype,'ping','deny');

  // 同步拦截 new Audio(url) 与 new FontFace(family, source) 外链构造器（先固化字符串防 toString TOCTOU）
  try{
    if(typeof window.Audio==='function'){
      var OrigAudio=window.Audio;
      var SafeAudio=function Audio(src){
        if(src!==undefined){
          var srcStr=src==null?'':String(src);
          if(!isSafeInlineDataUrl(srcStr)){
            reportCsp('离线沙箱禁止 new Audio 加载外链音频','MEDIA_BLOCKED');
            return new OrigAudio();
          }
          return new OrigAudio(srcStr);
        }
        return new OrigAudio();
      };
      SafeAudio.prototype=OrigAudio.prototype;
      objDefine(window,'Audio',{value:SafeAudio,writable:false,configurable:false});
    }
  }catch(_){}
  try{
    if(typeof window.FontFace==='function'){
      var OrigFontFace=window.FontFace;
      var SafeFontFace=function FontFace(family,source,descriptors){
        var famStr=String(family);
        var isBinary=(typeof ArrayBuffer!=='undefined'&&source instanceof ArrayBuffer)||(typeof ArrayBuffer!=='undefined'&&ArrayBuffer.isView&&ArrayBuffer.isView(source));
        var finalSource=source;
        if(!isBinary){
          var srcStr=source==null?'':String(source);
          if(hasDisallowedCssUrl(srcStr)){
            reportCsp('离线沙箱禁止 FontFace 加载外链字体','MEDIA_BLOCKED');
            throw new TypeError('离线沙箱禁止 FontFace 加载外链字体');
          }
          finalSource=srcStr;
        }
        return descriptors!==undefined?new OrigFontFace(famStr,finalSource,descriptors):new OrigFontFace(famStr,finalSource);
      };
      SafeFontFace.prototype=OrigFontFace.prototype;
      objDefine(window,'FontFace',{value:SafeFontFace,writable:false,configurable:false});
    }
  }catch(_){}

  // 同步拦截 SVG <image>/<feImage>/<use> 的 href.baseVal（SVGAnimatedString）
  function guardSvgHrefProp(proto,mode){
    if(!proto)return;
    var desc=objGetDesc(proto,'href');
    if(!desc||!desc.get)return;
    var cache=typeof WeakMap==='function'?new WeakMap():null;
    try{
      objDefine(proto,'href',{
        get:function(){
          var anim=desc.get.call(this);
          if(!anim||typeof anim!=='object')return anim;
          if(cache&&cache.has(anim))return cache.get(anim);
          var proxy=objCreate(null);
          objDefine(proxy,'baseVal',{
            get:function(){return anim.baseVal;},
            set:function(v){
              var sv=v==null?'':String(v);
              var ok=mode==='hash'?isSafeHashRef(sv):isSafeInlineDataUrl(sv);
              if(!ok){
                reportCsp('离线沙箱禁止 SVG 外链 href.baseVal','MEDIA_BLOCKED');
                return;
              }
              anim.baseVal=sv;
            },
            enumerable:true,configurable:false
          });
          objDefine(proxy,'animVal',{get:function(){return anim.animVal;},enumerable:true,configurable:false});
          if(cache)cache.set(anim,proxy);
          return proxy;
        },
        configurable:false,
        enumerable:desc.enumerable
      });
    }catch(_){}
  }
  guardSvgHrefProp(typeof SVGImageElement!=='undefined'&&SVGImageElement.prototype,'data');
  guardSvgHrefProp(typeof SVGFEImageElement!=='undefined'&&SVGFEImageElement.prototype,'data');
  guardSvgHrefProp(typeof SVGUseElement!=='undefined'&&SVGUseElement.prototype,'hash');

  // 同步拦截 Element.prototype.setAttribute / setAttributeNS
  var origSetAttr=Element.prototype.setAttribute;
  var origSetAttrNS=Element.prototype.setAttributeNS;
  var origRemoveAttr=Element.prototype.removeAttribute;
  var origRemoveAttrNS=Element.prototype.removeAttributeNS;
  function getUpperTag(el){
    if(!el)return '';
    return String(el.localName||el.tagName||'').toUpperCase();
  }
  function checkAndFilterAttr(el,rawName,val){
    var tag=getUpperTag(el);
    var attr=String(rawName||'').toLowerCase();
    var sVal=val==null?'':String(val);
    var isHrefAttr=attr==='href'||attr==='xlink:href'||(attr.length>5&&attr.slice(-5)===':href');
    if(BLOCKED_URL_TAGS[tag]&&(attr==='src'||isHrefAttr||attr==='srcset'||attr==='data'||attr==='srcdoc')){
      reportCsp('离线沙箱禁止 <'+tag.toLowerCase()+'> 设置 '+attr,'MEDIA_BLOCKED');
      return {block:true};
    }
    if(MEDIA_SRC_TAGS[tag]){
      if((attr==='src'||attr==='poster')&&!isSafeInlineDataUrl(sVal)){
        reportCsp('离线沙箱禁止 <'+tag.toLowerCase()+'> 外链 '+attr,'MEDIA_BLOCKED');
        return {block:true};
      }
      if(attr==='srcset'&&!isSafeSrcset(sVal)){
        reportCsp('离线沙箱禁止 <'+tag.toLowerCase()+'> 外链 srcset','MEDIA_BLOCKED');
        return {block:true};
      }
    }
    if(SVG_DATA_HREF_TAGS[tag]&&isHrefAttr&&!isSafeInlineDataUrl(sVal)){
      reportCsp('离线沙箱禁止 SVG <'+tag.toLowerCase()+'> 非 data:/blob: 外链 '+attr,'MEDIA_BLOCKED');
      return {block:true};
    }
    if(SVG_FRAGMENT_HREF_TAGS[tag]&&isHrefAttr&&!isSafeHashRef(sVal)){
      reportCsp('离线沙箱禁止 SVG <use> 非内部 # 片段外链 '+attr,'MEDIA_BLOCKED');
      return {block:true};
    }
    if((tag==='A'||tag==='AREA')&&attr==='ping'){
      reportCsp('离线沙箱禁止链接 ping 属性','MEDIA_BLOCKED');
      return {block:true};
    }
    if(attr==='background'&&!isSafeInlineDataUrl(sVal)){
      reportCsp('离线沙箱禁止非 data:/blob: background 外链属性','MEDIA_BLOCKED');
      return {block:true};
    }
    if(attr==='style'&&hasDisallowedCssUrl(sVal)){
      reportCsp('离线沙箱禁止 style 外链 url()','MEDIA_BLOCKED');
      return {block:false,value:stripDisallowedCssUrl(sVal)};
    }
    if((attr==='fill'||attr==='stroke'||attr==='filter'||attr==='mask'||attr==='clip-path'||attr==='cursor'||attr==='marker'||attr==='marker-start'||attr==='marker-mid'||attr==='marker-end')&&hasDisallowedCssUrl(sVal)){
      reportCsp('离线沙箱禁止 SVG 样式属性外链 url()','MEDIA_BLOCKED');
      return {block:true};
    }
    return {block:false,value:sVal};
  }
  var origAttrValueDesc=typeof Attr!=='undefined'&&Attr.prototype?objGetDesc(Attr.prototype,'value'):null;
  var origElAttrsDesc=objGetDesc(Element.prototype,'attributes');
  var attrMapOwner=typeof WeakMap==='function'?new WeakMap():null;
  if(origElAttrsDesc&&origElAttrsDesc.get&&attrMapOwner){
    try{
      objDefine(Element.prototype,'attributes',{
        get:function(){
          var map=origElAttrsDesc.get.call(this);
          if(map)attrMapOwner.set(map,this);
          return map;
        },
        configurable:false,enumerable:origElAttrsDesc.enumerable
      });
    }catch(_){}
  }
  function checkAttrNodeForOwner(ownerEl,attrNode){
    if(!attrNode||attrNode.nodeType!==2)return {block:false,node:attrNode};
    var name=attrNode.name;
    var val=origAttrValueDesc&&origAttrValueDesc.get?origAttrValueDesc.get.call(attrNode):attrNode.value;
    if(ownerEl){
      var r=checkAndFilterAttr(ownerEl,name,val);
      if(r.block)return {block:true};
      if(r.value!==val&&origAttrValueDesc&&origAttrValueDesc.set){
        origAttrValueDesc.set.call(attrNode,r.value);
      }
      return {block:false,node:attrNode};
    }
    // 兜底：若无法反查宿主元素，保守过滤高危 URL/样式属性
    var lc=String(name||'').toLowerCase();
    if((lc==='src'||lc==='poster'||lc==='background'||lc==='data'||lc==='href'||lc==='xlink:href'||(lc.length>5&&lc.slice(-5)===':href'))&&!isSafeInlineDataUrl(val)&&!isSafeHashRef(val)){
      reportCsp('离线沙箱禁止外链属性节点 '+lc,'MEDIA_BLOCKED');
      return {block:true};
    }
    if(lc==='srcset'&&!isSafeSrcset(val)){
      reportCsp('离线沙箱禁止外链 srcset 属性节点','MEDIA_BLOCKED');
      return {block:true};
    }
    if(lc==='ping'){
      reportCsp('离线沙箱禁止外链 ping 属性节点','MEDIA_BLOCKED');
      return {block:true};
    }
    if((lc==='fill'||lc==='stroke'||lc==='filter'||lc==='mask'||lc==='clip-path'||lc==='cursor'||lc==='marker'||lc==='marker-start'||lc==='marker-mid'||lc==='marker-end')&&hasDisallowedCssUrl(String(val||''))){
      reportCsp('离线沙箱禁止 SVG 样式属性节点外链 url()','MEDIA_BLOCKED');
      return {block:true};
    }
    if(lc==='style'&&hasDisallowedCssUrl(String(val||''))){
      reportCsp('离线沙箱禁止 style 属性节点外链 url()','MEDIA_BLOCKED');
      if(origAttrValueDesc&&origAttrValueDesc.set)origAttrValueDesc.set.call(attrNode,stripDisallowedCssUrl(String(val||'')));
    }
    return {block:false,node:attrNode};
  }
  try{
    objDefine(Element.prototype,'setAttribute',{
      value:function(name,val){
        var sName=String(name);
        var sVal=String(val);
        var r=checkAndFilterAttr(this,sName,sVal);
        if(r.block)return;
        return origSetAttr.call(this,sName,r.value);
      },
      writable:false,configurable:false
    });
    objDefine(Element.prototype,'setAttributeNS',{
      value:function(ns,name,val){
        var sNs=ns==null?null:String(ns);
        var sName=String(name);
        var sVal=String(val);
        var r=checkAndFilterAttr(this,sName,sVal);
        if(r.block)return;
        return origSetAttrNS.call(this,sNs,sName,r.value);
      },
      writable:false,configurable:false
    });
    if(typeof Element.prototype.setAttributeNode==='function'){
      var origSetAttrNode=Element.prototype.setAttributeNode;
      objDefine(Element.prototype,'setAttributeNode',{
        value:function(attrNode){
          var r=checkAttrNodeForOwner(this,attrNode);
          if(r.block)return null;
          return origSetAttrNode.call(this,r.node);
        },
        writable:false,configurable:false
      });
    }
    if(typeof Element.prototype.setAttributeNodeNS==='function'){
      var origSetAttrNodeNS=Element.prototype.setAttributeNodeNS;
      objDefine(Element.prototype,'setAttributeNodeNS',{
        value:function(attrNode){
          var r=checkAttrNodeForOwner(this,attrNode);
          if(r.block)return null;
          return origSetAttrNodeNS.call(this,r.node);
        },
        writable:false,configurable:false
      });
    }
  }catch(_){}
  if(typeof NamedNodeMap!=='undefined'&&NamedNodeMap.prototype){
    if(typeof NamedNodeMap.prototype.setNamedItem==='function'){
      var origSetNamedItem=NamedNodeMap.prototype.setNamedItem;
      try{
        objDefine(NamedNodeMap.prototype,'setNamedItem',{
          value:function(attrNode){
            var owner=attrMapOwner?attrMapOwner.get(this):null;
            var r=checkAttrNodeForOwner(owner,attrNode);
            if(r.block)return null;
            return origSetNamedItem.call(this,r.node);
          },
          writable:false,configurable:false
        });
      }catch(_){}
    }
    if(typeof NamedNodeMap.prototype.setNamedItemNS==='function'){
      var origSetNamedItemNS=NamedNodeMap.prototype.setNamedItemNS;
      try{
        objDefine(NamedNodeMap.prototype,'setNamedItemNS',{
          value:function(attrNode){
            var owner=attrMapOwner?attrMapOwner.get(this):null;
            var r=checkAttrNodeForOwner(owner,attrNode);
            if(r.block)return null;
            return origSetNamedItemNS.call(this,r.node);
          },
          writable:false,configurable:false
        });
      }catch(_){}
    }
  }
  if(origAttrValueDesc&&origAttrValueDesc.set){
    try{
      objDefine(Attr.prototype,'value',{
        get:origAttrValueDesc.get,
        set:function(v){
          var sv=String(v);
          if(this.ownerElement){
            var r=checkAndFilterAttr(this.ownerElement,this.name,sv);
            if(r.block)return;
            sv=r.value;
          }
          return origAttrValueDesc.set.call(this,sv);
        },
        configurable:false,enumerable:origAttrValueDesc.enumerable
      });
    }catch(_){}
  }

  // 同步拦截 style.setProperty 与 style.background / backgroundImage / maskImage / borderImageSource / listStyle / filter / cssText 外链 url()
  // 现代 Chromium 将具体 CSS 属性 accessor 置于 CSSStyleProperties.prototype（Firefox 为 CSS2Properties.prototype），
  // 沿真实 div.style 原型链收集全部样式原型，确保 Chromium / WebKit / Firefox 全引擎精准命中。
  try{
    var cssProtos=[];
    if(typeof CSSStyleDeclaration!=='undefined'&&CSSStyleDeclaration.prototype)cssProtos.push(CSSStyleDeclaration.prototype);
    if(typeof CSSStyleProperties!=='undefined'&&CSSStyleProperties.prototype&&cssProtos.indexOf(CSSStyleProperties.prototype)<0)cssProtos.push(CSSStyleProperties.prototype);
    try{
      var sampleProto=Object.getPrototypeOf(document.createElement('div').style);
      while(sampleProto&&sampleProto!==Object.prototype){
        if(cssProtos.indexOf(sampleProto)<0)cssProtos.push(sampleProto);
        sampleProto=Object.getPrototypeOf(sampleProto);
      }
    }catch(_){}

    var origCssSetProp=CSSStyleDeclaration.prototype.setProperty;
    objDefine(CSSStyleDeclaration.prototype,'setProperty',{
      value:function(prop,val,prio){
        var sProp=String(prop);
        var sVal=val==null?'':String(val);
        var sPrio=prio==null?undefined:String(prio);
        if(hasDisallowedCssUrl(sVal)){
          reportCsp('离线沙箱禁止 CSS 外链 url()','MEDIA_BLOCKED');
          return origCssSetProp.call(this,sProp,stripDisallowedCssUrl(sVal),sPrio);
        }
        return origCssSetProp.call(this,sProp,sVal,sPrio);
      },
      writable:false,configurable:false
    });
    var guardedCssProps=['cssText','src','background','backgroundImage','listStyle','listStyleImage','content','cursor','mask','maskImage','webkitMask','webkitMaskImage','webkitMaskBoxImage','webkitMaskBoxImageSource','borderImage','borderImageSource','webkitBorderImage','filter','webkitFilter','clipPath','webkitClipPath','fill','stroke','shapeOutside','webkitShapeOutside','offsetPath','marker','markerStart','markerMid','markerEnd'];
    cssProtos.forEach(function(proto){
      guardedCssProps.forEach(function(cp){
        var d=objGetDesc(proto,cp);
        if(d&&d.set){
          try{
            objDefine(proto,cp,{
              get:d.get,
              set:function(v){
                var sv=v==null?'':String(v);
                if(hasDisallowedCssUrl(sv)){
                  reportCsp('离线沙箱禁止 CSS 外链 url()','MEDIA_BLOCKED');
                  sv=stripDisallowedCssUrl(sv);
                }
                return d.set.call(this,sv);
              },
              configurable:false,enumerable:d.enumerable
            });
          }catch(_){}
        }
      });
    });
    // Chromium 将 CSS 具体属性置于 CSSStyleDeclaration 实例 named-property 拦截器而非原型 accessor；
    // 全引擎统一对 ownerProto.style setter 固化并净化，Chromium 元素与全引擎 CSSRule（含 FontFace/Keyframe/Page）的 style getter 套 WeakMap 缓存 Proxy。
    var hasProtoCssAccessors=cssProtos.some(function(p){
      var d=objGetDesc(p,'backgroundImage');
      return !!(d&&d.set);
    });
    var styleProxyMap=(typeof Proxy==='function'&&typeof WeakMap==='function')?new WeakMap():null;
    var wrapStyleObj=typeof Proxy==='function'?function(rawStyle){
      if(!rawStyle||typeof rawStyle!=='object')return rawStyle;
      if(styleProxyMap&&styleProxyMap.has(rawStyle))return styleProxyMap.get(rawStyle);
      var px=new Proxy(rawStyle,{
        get:function(target,prop){
          var v=target[prop];
          return typeof v==='function'?v.bind(target):v;
        },
        set:function(target,prop,val){
          if(typeof prop==='string'){
            var sv=val==null?'':String(val);
            if(hasDisallowedCssUrl(sv)){
              reportCsp('离线沙箱禁止 CSS 外链 url()','MEDIA_BLOCKED');
              sv=stripDisallowedCssUrl(sv);
            }
            target[prop]=sv;
            return true;
          }
          target[prop]=val;
          return true;
        }
      });
      if(styleProxyMap)styleProxyMap.set(rawStyle,px);
      return px;
    }:null;
    var elementStyleProtos=[
      typeof HTMLElement!=='undefined'&&HTMLElement.prototype,
      typeof SVGElement!=='undefined'&&SVGElement.prototype,
      typeof MathMLElement!=='undefined'&&MathMLElement.prototype
    ];
    var cssRuleStyleProtos=[
      typeof CSSStyleRule!=='undefined'&&CSSStyleRule.prototype,
      typeof CSSFontFaceRule!=='undefined'&&CSSFontFaceRule.prototype,
      typeof CSSKeyframeRule!=='undefined'&&CSSKeyframeRule.prototype,
      typeof CSSPageRule!=='undefined'&&CSSPageRule.prototype
    ];
    var guardOwnerStyleProto=function(ownerProto,forceProxy){
      if(!ownerProto)return;
      var sd=objGetDesc(ownerProto,'style');
      if(!sd||(!sd.get&&!sd.set))return;
      var useProxy=!!(wrapStyleObj&&(forceProxy||!hasProtoCssAccessors));
      if(!useProxy&&!sd.set)return;
      try{
        var def={
          get:useProxy&&sd.get?function(){return wrapStyleObj(sd.get.call(this));}:sd.get,
          configurable:false,
          enumerable:sd.enumerable
        };
        if(sd.set){
          def.set=function(v){
            var sv=v==null?'':String(v);
            if(hasDisallowedCssUrl(sv)){
              reportCsp('离线沙箱禁止 CSS 外链 url()','MEDIA_BLOCKED');
              sv=stripDisallowedCssUrl(sv);
            }
            return sd.set.call(this,sv);
          };
        }
        objDefine(ownerProto,'style',def);
      }catch(_){}
    };
    elementStyleProtos.forEach(function(p){guardOwnerStyleProto(p,false);});
    cssRuleStyleProtos.forEach(function(p){guardOwnerStyleProto(p,true);});
  }catch(_){}

  // 同步拦截 DOM 插入原型族 + 递归检查 DocumentFragment 与子树
  var origAppendChild=Node.prototype.appendChild;
  var origInsertBefore=Node.prototype.insertBefore;
  var origReplaceChild=Node.prototype.replaceChild;
  var origInnerHTMLDesc=objGetDesc(Element.prototype,'innerHTML');
  var origOuterHTMLDesc=objGetDesc(Element.prototype,'outerHTML');
  var origInsertAdjEl=Element.prototype.insertAdjacentElement;
  var origInsertAdjHTML=Element.prototype.insertAdjacentHTML;

  function sanitizeNodeSubtree(node){
    if(!node)return true;
    if(node.nodeType===1){
      var tag=getUpperTag(node);
      if(FORBIDDEN_TAGS[tag]){
        reportCsp('离线沙箱禁止插入 <'+tag.toLowerCase()+'> 元素','DOM_BLOCKED');
        return false;
      }
      if(MEDIA_SRC_TAGS[tag]){
        ['src','poster'].forEach(function(a){
          var av=node.getAttribute&&node.getAttribute(a);
          if(av&&!isSafeInlineDataUrl(av)){origRemoveAttr.call(node,a);reportCsp('离线沙箱已拦截 <'+tag.toLowerCase()+'> 外链 '+a,'MEDIA_BLOCKED');}
        });
        var sv=node.getAttribute&&node.getAttribute('srcset');
        if(sv&&!isSafeSrcset(sv)){origRemoveAttr.call(node,'srcset');reportCsp('离线沙箱已拦截 <'+tag.toLowerCase()+'> 外链 srcset','MEDIA_BLOCKED');}
      }
      if(SVG_DATA_HREF_TAGS[tag]||SVG_FRAGMENT_HREF_TAGS[tag]){
        var isHashOnly=!!SVG_FRAGMENT_HREF_TAGS[tag];
        var checkFn=isHashOnly?isSafeHashRef:isSafeInlineDataUrl;
        ['href','xlink:href'].forEach(function(a){
          var av=node.getAttribute&&node.getAttribute(a);
          if(av&&!checkFn(av)){
            origRemoveAttr.call(node,a);
            reportCsp('离线沙箱已拦截 SVG <'+tag.toLowerCase()+'> 外链 '+a,'MEDIA_BLOCKED');
          }
        });
        if(node.getAttributeNS){
          var xav=node.getAttributeNS(XLINK_NS,'href');
          if(xav&&!checkFn(xav)){
            if(origRemoveAttrNS)origRemoveAttrNS.call(node,XLINK_NS,'href');
            reportCsp('离线沙箱已拦截 SVG <'+tag.toLowerCase()+'> 外链 xlink:href','MEDIA_BLOCKED');
          }
        }
        // 遍历全部命名空间属性（覆盖 image/svg+xml 下任意前缀 *:href）
        if(node.attributes&&node.attributes.length){
          var attrs=arrSlice.call(node.attributes);
          for(var ai=0;ai<attrs.length;ai++){
            var at=attrs[ai];
            var an=String(at.name||'').toLowerCase();
            var al=String(at.localName||'').toLowerCase();
            if((al==='href'||an==='href'||(an.length>5&&an.slice(-5)===':href'))&&at.value&&!checkFn(at.value)){
              try{node.removeAttributeNode(at);}catch(_){}
              reportCsp('离线沙箱已拦截 SVG <'+tag.toLowerCase()+'> 外链 '+an,'MEDIA_BLOCKED');
            }
          }
        }
      }
      if(tag==='STYLE'&&hasDisallowedCssUrl(node.textContent||'')){
        node.textContent=stripDisallowedCssUrl(node.textContent||'');
        reportCsp('离线沙箱已清除 <style> 中的外链规则','MEDIA_BLOCKED');
      }
      var stAttr=node.getAttribute&&node.getAttribute('style');
      if(stAttr&&hasDisallowedCssUrl(stAttr)){
        origSetAttr.call(node,'style',stripDisallowedCssUrl(stAttr));
        reportCsp('离线沙箱已拦截 style 外链 url()','MEDIA_BLOCKED');
      }
      var bgAttr=node.getAttribute&&node.getAttribute('background');
      if(bgAttr&&!isSafeInlineDataUrl(bgAttr)){
        origRemoveAttr.call(node,'background');
        reportCsp('离线沙箱已拦截 background 外链属性','MEDIA_BLOCKED');
      }
      if((tag==='A'||tag==='AREA')&&node.getAttribute&&node.getAttribute('ping')!==null){
        origRemoveAttr.call(node,'ping');
        reportCsp('离线沙箱已拦截 <'+tag.toLowerCase()+'> 外链 ping','MEDIA_BLOCKED');
      }
      ['fill','stroke','filter','mask','clip-path','cursor','marker','marker-start','marker-mid','marker-end'].forEach(function(pa){
        var pav=node.getAttribute&&node.getAttribute(pa);
        if(pav&&hasDisallowedCssUrl(pav)){
          origSetAttr.call(node,pa,stripDisallowedCssUrl(pav));
          reportCsp('离线沙箱已拦截 '+pa+' 外链 url()','MEDIA_BLOCKED');
        }
      });
      // 递归净化嵌套 <template>（含声明式 Shadow DOM）与已挂载 shadowRoot
      if(tag==='TEMPLATE'&&node.content){
        sanitizeNodeSubtree(node.content);
      }
      if(node.shadowRoot){
        sanitizeNodeSubtree(node.shadowRoot);
      }
    }
    if(node.childNodes&&node.childNodes.length){
      var children=arrSlice.call(node.childNodes);
      for(var i=0;i<children.length;i++){
        var c=children[i];
        if(!sanitizeNodeSubtree(c)){
          try{if(c.parentNode)c.parentNode.removeChild(c);}catch(_){}
        }
      }
    }
    return true;
  }

  var SUSPECT_HTML_RE=/(?:<\\s*(?:meta|base|link|script|iframe|object|embed|style|template|image|feimage|use)\\b|(?:src|srcset|href|poster|ping|data|style|background|fill|stroke|filter|mask|clip-path|cursor|marker|marker-start|marker-mid|marker-end)\\s*=|url\\s*\\(|@import)/i;
  function sanitizeHtmlString(html,inSvgContext){
    var s=String(html==null?'':html);
    if(!s||!SUSPECT_HTML_RE.test(s))return s;
    var tpl=document.createElement('template');
    if(inSvgContext&&!/<\\s*svg\\b/i.test(s)){
      origInnerHTMLDesc.set.call(tpl,'<svg>'+s+'</svg>');
      sanitizeNodeSubtree(tpl.content);
      var svgWrap=tpl.content.firstChild;
      return svgWrap?origInnerHTMLDesc.get.call(svgWrap):'';
    }
    origInnerHTMLDesc.set.call(tpl,s);
    sanitizeNodeSubtree(tpl.content);
    return origInnerHTMLDesc.get.call(tpl);
  }

  // 同步拦截向 <style> 动态写入文本节点 / textContent / CharacterData 分片写 / CSSStyleSheet 规则
  var origTextContentDesc=objGetDesc(Node.prototype,'textContent');
  var origNodeValueDesc=objGetDesc(Node.prototype,'nodeValue');
  var origCharDataDesc=typeof CharacterData!=='undefined'&&CharacterData.prototype?objGetDesc(CharacterData.prototype,'data'):null;
  function isDomNodeObj(x){
    if(!x||typeof x!=='object')return false;
    if(typeof Node==='function')return x instanceof Node;
    return typeof x.nodeType==='number';
  }
  function sanitizeStyleElementContent(styleEl){
    if(!styleEl||getUpperTag(styleEl)!=='STYLE')return;
    var merged=origTextContentDesc&&origTextContentDesc.get?origTextContentDesc.get.call(styleEl):styleEl.textContent;
    var sMerged=merged==null?'':String(merged);
    if(hasDisallowedCssUrl(sMerged)){
      reportCsp('离线沙箱已拦截 <style> 拼接外链规则','MEDIA_BLOCKED');
      if(origTextContentDesc&&origTextContentDesc.set){
        origTextContentDesc.set.call(styleEl,stripDisallowedCssUrl(sMerged));
      }
    }
  }
  function sanitizeStyleTextIfNeeded(parentEl,child){
    if(isDomNodeObj(child)){
      if(getUpperTag(parentEl)==='STYLE'&&child.nodeType===3){
        var cur=origCharDataDesc&&origCharDataDesc.get?origCharDataDesc.get.call(child):child.data;
        var sCur=cur==null?'':String(cur);
        if(hasDisallowedCssUrl(sCur)){
          reportCsp('离线沙箱已拦截 <style> 文本节点外链规则','MEDIA_BLOCKED');
          if(origCharDataDesc&&origCharDataDesc.set)origCharDataDesc.set.call(child,stripDisallowedCssUrl(sCur));
        }
      }
      return child;
    }
    // 非 Node 参数（含普通对象 { toString() }）一律先固化为原始字符串，再在目标为 <style> 时执行同步净化
    var strArg=String(child);
    if(getUpperTag(parentEl)==='STYLE'&&hasDisallowedCssUrl(strArg)){
      reportCsp('离线沙箱已拦截 <style> 外链规则','MEDIA_BLOCKED');
      return stripDisallowedCssUrl(strArg);
    }
    return strArg;
  }
  if(origTextContentDesc&&origTextContentDesc.set){
    try{
      objDefine(Node.prototype,'textContent',{
        get:origTextContentDesc.get,
        set:function(v){
          var sv=v==null?'':String(v);
          if(this.nodeType===2&&this.ownerElement){
            var r=checkAndFilterAttr(this.ownerElement,this.name,sv);
            if(r.block)return;
            sv=r.value;
          }else if((this.nodeType===1&&getUpperTag(this)==='STYLE')||(this.parentElement&&getUpperTag(this.parentElement)==='STYLE')){
            if(hasDisallowedCssUrl(sv)){
              reportCsp('离线沙箱已拦截 <style>.textContent 外链规则','MEDIA_BLOCKED');
              sv=stripDisallowedCssUrl(sv);
            }
          }
          var out=origTextContentDesc.set.call(this,sv);
          if(this.parentElement&&getUpperTag(this.parentElement)==='STYLE'){
            sanitizeStyleElementContent(this.parentElement);
          }
          return out;
        },
        configurable:false,enumerable:origTextContentDesc.enumerable
      });
    }catch(_){}
  }
  if(origNodeValueDesc&&origNodeValueDesc.set){
    try{
      objDefine(Node.prototype,'nodeValue',{
        get:origNodeValueDesc.get,
        set:function(v){
          var sv=v==null?'':String(v);
          if(this.nodeType===2&&this.ownerElement){
            var r=checkAndFilterAttr(this.ownerElement,this.name,sv);
            if(r.block)return;
            sv=r.value;
          }else if(this.parentElement&&getUpperTag(this.parentElement)==='STYLE'){
            if(hasDisallowedCssUrl(sv)){
              reportCsp('离线沙箱已拦截 <style> nodeValue 外链规则','MEDIA_BLOCKED');
              sv=stripDisallowedCssUrl(sv);
            }
          }
          var out=origNodeValueDesc.set.call(this,sv);
          if(this.parentElement&&getUpperTag(this.parentElement)==='STYLE'){
            sanitizeStyleElementContent(this.parentElement);
          }
          return out;
        },
        configurable:false,enumerable:origNodeValueDesc.enumerable
      });
    }catch(_){}
  }
  if(origCharDataDesc&&origCharDataDesc.set){
    try{
      objDefine(CharacterData.prototype,'data',{
        get:origCharDataDesc.get,
        set:function(v){
          var sv=v==null?'':String(v);
          if(this.parentElement&&getUpperTag(this.parentElement)==='STYLE'){
            if(hasDisallowedCssUrl(sv)){
              reportCsp('离线沙箱已拦截 <style> 文本数据外链规则','MEDIA_BLOCKED');
              sv=stripDisallowedCssUrl(sv);
            }
          }
          var out=origCharDataDesc.set.call(this,sv);
          if(this.parentElement&&getUpperTag(this.parentElement)==='STYLE'){
            sanitizeStyleElementContent(this.parentElement);
          }
          return out;
        },
        configurable:false,enumerable:origCharDataDesc.enumerable
      });
    }catch(_){}
  }
  if(typeof CharacterData!=='undefined'&&CharacterData.prototype){
    var sanitizeCharDataAfterMutate=function(node){
      if(!node||!node.parentElement||getUpperTag(node.parentElement)!=='STYLE')return;
      var cur=origCharDataDesc&&origCharDataDesc.get?origCharDataDesc.get.call(node):node.data;
      var sCur=cur==null?'':String(cur);
      if(hasDisallowedCssUrl(sCur)){
        reportCsp('离线沙箱已拦截 <style> 分片拼接外链规则','MEDIA_BLOCKED');
        if(origCharDataDesc&&origCharDataDesc.set)origCharDataDesc.set.call(node,stripDisallowedCssUrl(sCur));
      }
      sanitizeStyleElementContent(node.parentElement);
    };
    if(typeof CharacterData.prototype.appendData==='function'){
      var origAppendData=CharacterData.prototype.appendData;
      try{
        objDefine(CharacterData.prototype,'appendData',{
          value:function(data){
            var sData=String(data);
            var out=origAppendData.call(this,sData);
            sanitizeCharDataAfterMutate(this);
            return out;
          },writable:false,configurable:false
        });
      }catch(_){}
    }
    if(typeof CharacterData.prototype.insertData==='function'){
      var origInsertData=CharacterData.prototype.insertData;
      try{
        objDefine(CharacterData.prototype,'insertData',{
          value:function(offset,data){
            var sData=String(data);
            var out=origInsertData.call(this,Number(offset),sData);
            sanitizeCharDataAfterMutate(this);
            return out;
          },writable:false,configurable:false
        });
      }catch(_){}
    }
    if(typeof CharacterData.prototype.replaceData==='function'){
      var origReplaceData=CharacterData.prototype.replaceData;
      try{
        objDefine(CharacterData.prototype,'replaceData',{
          value:function(offset,count,data){
            var sData=String(data);
            var out=origReplaceData.call(this,Number(offset),Number(count),sData);
            sanitizeCharDataAfterMutate(this);
            return out;
          },writable:false,configurable:false
        });
      }catch(_){}
    }
    if(typeof CharacterData.prototype.deleteData==='function'){
      var origDeleteData=CharacterData.prototype.deleteData;
      try{
        objDefine(CharacterData.prototype,'deleteData',{
          value:function(offset,count){
            var out=origDeleteData.call(this,Number(offset),Number(count));
            sanitizeCharDataAfterMutate(this);
            return out;
          },writable:false,configurable:false
        });
      }catch(_){}
    }
  }
  if(typeof CSSStyleSheet!=='undefined'&&CSSStyleSheet.prototype){
    if(typeof CSSStyleSheet.prototype.insertRule==='function'){
      var origInsertRule=CSSStyleSheet.prototype.insertRule;
      try{
        objDefine(CSSStyleSheet.prototype,'insertRule',{
          value:function(rule,index){
            var sRule=rule==null?'':String(rule);
            if(hasDisallowedCssUrl(sRule)){
              reportCsp('离线沙箱禁止 CSSStyleSheet.insertRule 外链规则','MEDIA_BLOCKED');
              return 0;
            }
            return index===undefined?origInsertRule.call(this,sRule):origInsertRule.call(this,sRule,Number(index));
          },writable:false,configurable:false
        });
      }catch(_){}
    }
    if(typeof CSSStyleSheet.prototype.addRule==='function'){
      var origAddRule=CSSStyleSheet.prototype.addRule;
      try{
        objDefine(CSSStyleSheet.prototype,'addRule',{
          value:function(sel,style,index){
            var sSel=sel==null?'':String(sel);
            var sStyle=style==null?'':String(style);
            if(hasDisallowedCssUrl(sSel+' '+sStyle)){
              reportCsp('离线沙箱禁止 CSSStyleSheet.addRule 外链规则','MEDIA_BLOCKED');
              return -1;
            }
            return index===undefined?origAddRule.call(this,sSel,sStyle):origAddRule.call(this,sSel,sStyle,Number(index));
          },writable:false,configurable:false
        });
      }catch(_){}
    }
    if(typeof CSSStyleSheet.prototype.replaceSync==='function'){
      var origReplaceSync=CSSStyleSheet.prototype.replaceSync;
      try{
        objDefine(CSSStyleSheet.prototype,'replaceSync',{
          value:function(text){
            var sText=text==null?'':String(text);
            if(hasDisallowedCssUrl(sText)){
              reportCsp('离线沙箱已拦截 CSSStyleSheet.replaceSync 外链规则','MEDIA_BLOCKED');
              sText=stripDisallowedCssUrl(sText);
            }
            return origReplaceSync.call(this,sText);
          },writable:false,configurable:false
        });
      }catch(_){}
    }
    if(typeof CSSStyleSheet.prototype.replace==='function'){
      var origReplaceAsync=CSSStyleSheet.prototype.replace;
      try{
        objDefine(CSSStyleSheet.prototype,'replace',{
          value:function(text){
            var sText=text==null?'':String(text);
            if(hasDisallowedCssUrl(sText)){
              reportCsp('离线沙箱已拦截 CSSStyleSheet.replace 外链规则','MEDIA_BLOCKED');
              sText=stripDisallowedCssUrl(sText);
            }
            return origReplaceAsync.call(this,sText);
          },writable:false,configurable:false
        });
      }catch(_){}
    }
  }

  try{
    objDefine(Node.prototype,'appendChild',{
      value:function(child){
        if(!sanitizeNodeSubtree(child))return child;
        sanitizeStyleTextIfNeeded(this,child);
        var out=origAppendChild.call(this,child);
        sanitizeStyleElementContent(this);
        return out;
      },writable:false,configurable:false
    });
    objDefine(Node.prototype,'insertBefore',{
      value:function(child,ref){
        if(!sanitizeNodeSubtree(child))return child;
        sanitizeStyleTextIfNeeded(this,child);
        var out=origInsertBefore.call(this,child,ref);
        sanitizeStyleElementContent(this);
        return out;
      },writable:false,configurable:false
    });
    objDefine(Node.prototype,'replaceChild',{
      value:function(next,old){
        if(!sanitizeNodeSubtree(next))return old;
        sanitizeStyleTextIfNeeded(this,next);
        var out=origReplaceChild.call(this,next,old);
        sanitizeStyleElementContent(this);
        return out;
      },writable:false,configurable:false
    });
  }catch(_){}

  function guardContainerMethods(proto,methods){
    if(!proto)return;
    methods.forEach(function(m){
      var orig=proto[m];
      if(typeof orig!=='function')return;
      var isSiblingOp=(m==='before'||m==='after'||m==='replaceWith');
      try{
        objDefine(proto,m,{
          value:function(){
            var targetParent=isSiblingOp?(this&&this.parentElement):this;
            var safe=[];
            for(var i=0;i<arguments.length;i++){
              var arg=arguments[i];
              if(isDomNodeObj(arg)){
                if(sanitizeNodeSubtree(arg)){
                  sanitizeStyleTextIfNeeded(targetParent,arg);
                  safe.push(arg);
                }
              }else{
                safe.push(sanitizeStyleTextIfNeeded(targetParent,arg));
              }
            }
            if(!safe.length&&m!=='replaceWith'&&m!=='replaceChildren')return;
            var out=orig.apply(this,safe);
            sanitizeStyleElementContent(targetParent);
            return out;
          },writable:false,configurable:false
        });
      }catch(_){}
    });
  }
  guardContainerMethods(Element.prototype,['append','prepend','before','after','replaceWith','replaceChildren']);
  guardContainerMethods(typeof CharacterData!=='undefined'&&CharacterData.prototype,['before','after','replaceWith']);
  guardContainerMethods(typeof DocumentFragment!=='undefined'&&DocumentFragment.prototype,['append','prepend','replaceChildren']);
  guardContainerMethods(typeof Document!=='undefined'&&Document.prototype,['append','prepend','replaceChildren']);

  if(typeof origInsertAdjEl==='function'){
    try{
      objDefine(Element.prototype,'insertAdjacentElement',{
        value:function(pos,el){
          var sPos=String(pos);
          if(!sanitizeNodeSubtree(el))return null;
          return origInsertAdjEl.call(this,sPos,el);
        },writable:false,configurable:false
      });
    }catch(_){}
  }
  var SVG_NS='http://www.w3.org/2000/svg';
  var resolveAdjacentStyleHost=function(el,posLc){
    if(posLc==='afterbegin'||posLc==='beforeend')return getUpperTag(el)==='STYLE'?el:null;
    if((posLc==='beforebegin'||posLc==='afterend')&&el&&el.parentElement&&getUpperTag(el.parentElement)==='STYLE'){
      return el.parentElement;
    }
    return null;
  };
  if(typeof origInsertAdjHTML==='function'){
    try{
      objDefine(Element.prototype,'insertAdjacentHTML',{
        value:function(pos,html){
          var sPos=String(pos);
          var posLc=sPos.toLowerCase();
          var sHtml=html==null?'':String(html);
          var hostStyle=resolveAdjacentStyleHost(this,posLc);
          if(hostStyle){
            if(hasDisallowedCssUrl(sHtml)){
              reportCsp('离线沙箱已拦截 <style>.insertAdjacentHTML 外链规则','MEDIA_BLOCKED');
              sHtml=stripDisallowedCssUrl(sHtml);
            }
            var outStyle=origInsertAdjHTML.call(this,sPos,sHtml);
            sanitizeStyleElementContent(hostStyle);
            return outStyle;
          }
          var inSvg=!!(this&&this.namespaceURI===SVG_NS);
          return origInsertAdjHTML.call(this,sPos,sanitizeHtmlString(sHtml,inSvg));
        },writable:false,configurable:false
      });
    }catch(_){}
  }
  if(typeof Element.prototype.insertAdjacentText==='function'){
    var origInsertAdjText=Element.prototype.insertAdjacentText;
    try{
      objDefine(Element.prototype,'insertAdjacentText',{
        value:function(pos,data){
          var sPos=String(pos);
          var posLc=sPos.toLowerCase();
          var sData=data==null?'':String(data);
          var hostStyle=resolveAdjacentStyleHost(this,posLc);
          if(hostStyle&&hasDisallowedCssUrl(sData)){
            reportCsp('离线沙箱已拦截 <style>.insertAdjacentText 外链规则','MEDIA_BLOCKED');
            sData=stripDisallowedCssUrl(sData);
          }
          var out=origInsertAdjText.call(this,sPos,sData);
          if(hostStyle)sanitizeStyleElementContent(hostStyle);
          return out;
        },writable:false,configurable:false
      });
    }catch(_){}
  }
  var origInnerTextDesc=typeof HTMLElement!=='undefined'&&HTMLElement.prototype?objGetDesc(HTMLElement.prototype,'innerText'):null;
  if(origInnerTextDesc&&origInnerTextDesc.set){
    try{
      objDefine(HTMLElement.prototype,'innerText',{
        get:origInnerTextDesc.get,
        set:function(v){
          var sv=v==null?'':String(v);
          var isStyle=getUpperTag(this)==='STYLE';
          if(isStyle&&hasDisallowedCssUrl(sv)){
            reportCsp('离线沙箱已拦截 <style>.innerText 外链规则','MEDIA_BLOCKED');
            sv=stripDisallowedCssUrl(sv);
          }
          var out=origInnerTextDesc.set.call(this,sv);
          if(isStyle)sanitizeStyleElementContent(this);
          return out;
        },
        configurable:false,enumerable:origInnerTextDesc.enumerable
      });
    }catch(_){}
  }
  if(origInnerHTMLDesc&&origInnerHTMLDesc.set){
    try{
      objDefine(Element.prototype,'innerHTML',{
        get:origInnerHTMLDesc.get,
        set:function(v){
          if(getUpperTag(this)==='STYLE'){
            var sv=v==null?'':String(v);
            if(hasDisallowedCssUrl(sv)){
              reportCsp('离线沙箱已拦截 <style>.innerHTML 外链规则','MEDIA_BLOCKED');
              sv=stripDisallowedCssUrl(sv);
            }
            var outStyle=origInnerHTMLDesc.set.call(this,sv);
            sanitizeStyleElementContent(this);
            return outStyle;
          }
          var inSvg=!!(this&&this.namespaceURI===SVG_NS);
          return origInnerHTMLDesc.set.call(this,sanitizeHtmlString(v,inSvg));
        },
        configurable:false,enumerable:origInnerHTMLDesc.enumerable
      });
    }catch(_){}
  }
  if(origOuterHTMLDesc&&origOuterHTMLDesc.set){
    try{
      objDefine(Element.prototype,'outerHTML',{
        get:origOuterHTMLDesc.get,
        set:function(v){
          var inSvg=!!(this&&this.namespaceURI===SVG_NS);
          return origOuterHTMLDesc.set.call(this,sanitizeHtmlString(v,inSvg));
        },
        configurable:false,enumerable:origOuterHTMLDesc.enumerable
      });
    }catch(_){}
  }

  // 同步拦截现代 DOM 解析与注入入口：setHTMLUnsafe / ShadowRoot / Document.parseHTMLUnsafe /
  // Range.createContextualFragment / DOMParser.parseFromString / Document.importNode & adoptNode
  if(typeof Element.prototype.setHTMLUnsafe==='function'){
    var origElSetHTMLUnsafe=Element.prototype.setHTMLUnsafe;
    try{
      objDefine(Element.prototype,'setHTMLUnsafe',{
        value:function(html){
          if(getUpperTag(this)==='STYLE'){
            var sv=html==null?'':String(html);
            if(hasDisallowedCssUrl(sv)){
              reportCsp('离线沙箱已拦截 <style>.setHTMLUnsafe 外链规则','MEDIA_BLOCKED');
              sv=stripDisallowedCssUrl(sv);
            }
            var outStyle=origElSetHTMLUnsafe.call(this,sv);
            sanitizeStyleElementContent(this);
            return outStyle;
          }
          var inSvg=!!(this&&this.namespaceURI===SVG_NS);
          return origElSetHTMLUnsafe.call(this,sanitizeHtmlString(html,inSvg));
        },writable:false,configurable:false
      });
    }catch(_){}
  }
  if(typeof ShadowRoot!=='undefined'&&ShadowRoot.prototype){
    var origSrInnerDesc=objGetDesc(ShadowRoot.prototype,'innerHTML');
    if(origSrInnerDesc&&origSrInnerDesc.set){
      try{
        objDefine(ShadowRoot.prototype,'innerHTML',{
          get:origSrInnerDesc.get,
          set:function(v){return origSrInnerDesc.set.call(this,sanitizeHtmlString(v,false));},
          configurable:false,enumerable:origSrInnerDesc.enumerable
        });
      }catch(_){}
    }
    if(typeof ShadowRoot.prototype.setHTMLUnsafe==='function'){
      var origSrSetHTMLUnsafe=ShadowRoot.prototype.setHTMLUnsafe;
      try{
        objDefine(ShadowRoot.prototype,'setHTMLUnsafe',{
          value:function(html){return origSrSetHTMLUnsafe.call(this,sanitizeHtmlString(html,false));},
          writable:false,configurable:false
        });
      }catch(_){}
    }
  }
  if(typeof Document!=='undefined'&&typeof Document.parseHTMLUnsafe==='function'){
    var origParseHTMLUnsafe=Document.parseHTMLUnsafe;
    try{
      objDefine(Document,'parseHTMLUnsafe',{
        value:function(html){
          var doc=origParseHTMLUnsafe.call(this,sanitizeHtmlString(html,false));
          if(doc&&doc.documentElement)sanitizeNodeSubtree(doc.documentElement);
          return doc;
        },writable:false,configurable:false
      });
    }catch(_){}
  }
  if(typeof Range!=='undefined'&&Range.prototype){
    if(typeof Range.prototype.createContextualFragment==='function'){
      var origCreateCtxFrag=Range.prototype.createContextualFragment;
      try{
        objDefine(Range.prototype,'createContextualFragment',{
          value:function(html){
            var anc=this&&this.commonAncestorContainer;
            var inSvg=!!(anc&&(anc.namespaceURI===SVG_NS||(anc.parentElement&&anc.parentElement.namespaceURI===SVG_NS)));
            var frag=origCreateCtxFrag.call(this,sanitizeHtmlString(html,inSvg));
            sanitizeNodeSubtree(frag);
            return frag;
          },writable:false,configurable:false
        });
      }catch(_){}
    }
    if(typeof Range.prototype.insertNode==='function'){
      var origRangeInsertNode=Range.prototype.insertNode;
      try{
        objDefine(Range.prototype,'insertNode',{
          value:function(node){
            if(!sanitizeNodeSubtree(node))return;
            var anc=this&&this.commonAncestorContainer;
            var ancHost=anc?(anc.nodeType===1?anc:anc.parentElement):null;
            if(ancHost)sanitizeStyleTextIfNeeded(ancHost,node);
            var out=origRangeInsertNode.call(this,node);
            if(node&&node.parentElement&&getUpperTag(node.parentElement)==='STYLE'){
              sanitizeStyleElementContent(node.parentElement);
            }else if(ancHost&&getUpperTag(ancHost)==='STYLE'){
              sanitizeStyleElementContent(ancHost);
            }
            return out;
          },writable:false,configurable:false
        });
      }catch(_){}
    }
    if(typeof Range.prototype.surroundContents==='function'){
      var origRangeSurround=Range.prototype.surroundContents;
      try{
        objDefine(Range.prototype,'surroundContents',{
          value:function(newParent){
            if(!sanitizeNodeSubtree(newParent))return;
            var anc=this&&this.commonAncestorContainer;
            var ancHost=anc?(anc.nodeType===1?anc:anc.parentElement):null;
            var out=origRangeSurround.call(this,newParent);
            if(newParent&&getUpperTag(newParent)==='STYLE'){
              sanitizeStyleElementContent(newParent);
            }else if(newParent&&newParent.parentElement&&getUpperTag(newParent.parentElement)==='STYLE'){
              sanitizeStyleElementContent(newParent.parentElement);
            }else if(ancHost&&getUpperTag(ancHost)==='STYLE'){
              sanitizeStyleElementContent(ancHost);
            }
            return out;
          },writable:false,configurable:false
        });
      }catch(_){}
    }
  }
  var domObserverInstance=null;
  var pendingShadowRoots=[];
  var OBS_OPTS={childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['src','srcset','href','xlink:href','poster','style','background','ping','fill','stroke','filter','mask','clip-path','cursor','marker','marker-start','marker-mid','marker-end']};
  if(typeof Element.prototype.attachShadow==='function'){
    var origAttachShadow=Element.prototype.attachShadow;
    try{
      objDefine(Element.prototype,'attachShadow',{
        value:function(init){
          var sr=origAttachShadow.call(this,init);
          if(sr){
            if(domObserverInstance){
              try{domObserverInstance.observe(sr,OBS_OPTS);}catch(_){}
            }else{
              pendingShadowRoots.push(sr);
            }
          }
          return sr;
        },writable:false,configurable:false
      });
    }catch(_){}
  }
  if(typeof DOMParser!=='undefined'&&DOMParser.prototype&&typeof DOMParser.prototype.parseFromString==='function'){
    var origParseFromString=DOMParser.prototype.parseFromString;
    try{
      objDefine(DOMParser.prototype,'parseFromString',{
        value:function(str,type){
          var sStr=String(str==null?'':str);
          var sType=String(type==null?'':type);
          var mime=sType.toLowerCase();
          var input=mime==='text/html'?sanitizeHtmlString(sStr,false):sStr;
          var doc=origParseFromString.call(this,input,sType);
          if(doc&&doc.documentElement)sanitizeNodeSubtree(doc.documentElement);
          return doc;
        },writable:false,configurable:false
      });
    }catch(_){}
  }
  if(typeof Document!=='undefined'&&Document.prototype){
    if(typeof Document.prototype.importNode==='function'){
      var origImportNode=Document.prototype.importNode;
      try{
        objDefine(Document.prototype,'importNode',{
          value:function(node,deep){
            if(!sanitizeNodeSubtree(node))return document.createDocumentFragment();
            var imported=origImportNode.call(this,node,deep);
            if(!sanitizeNodeSubtree(imported))return document.createDocumentFragment();
            return imported;
          },writable:false,configurable:false
        });
      }catch(_){}
    }
    if(typeof Document.prototype.adoptNode==='function'){
      var origAdoptNode=Document.prototype.adoptNode;
      try{
        objDefine(Document.prototype,'adoptNode',{
          value:function(node){
            if(!sanitizeNodeSubtree(node))return document.createDocumentFragment();
            var adopted=origAdoptNode.call(this,node);
            if(!sanitizeNodeSubtree(adopted))return document.createDocumentFragment();
            return adopted;
          },writable:false,configurable:false
        });
      }catch(_){}
    }
  }

  // 同步拦截链接跳转与表单提交（捕获阶段 + 原型方法）
  function isDisallowedAnchorHref(el){
    if(!el||!el.getAttribute)return false;
    var href=el.getAttribute('href')||el.getAttribute('xlink:href')||(el.getAttributeNS?el.getAttributeNS(XLINK_NS,'href'):'');
    if(!href)return false;
    var trimmed=String(href).trim();
    if(!trimmed||trimmed[0]==='#')return false;
    return true;
  }
  try{
    var origAnchorClick=HTMLAnchorElement.prototype.click;
    objDefine(HTMLAnchorElement.prototype,'click',{
      value:function(){
        if(isDisallowedAnchorHref(this)){reportCsp('离线沙箱禁止链接跳转 (a.click)','NAV_BLOCKED');return;}
        return origAnchorClick.call(this);
      },writable:false,configurable:false
    });
  }catch(_){}
  try{
    objDefine(HTMLFormElement.prototype,'submit',{
      value:function(){reportCsp('离线沙箱禁止原生表单提交 (form.submit)','NAV_BLOCKED');},
      writable:false,configurable:false
    });
    if(HTMLFormElement.prototype.requestSubmit){
      objDefine(HTMLFormElement.prototype,'requestSubmit',{
        value:function(){reportCsp('离线沙箱禁止原生表单提交 (form.requestSubmit)','NAV_BLOCKED');},
        writable:false,configurable:false
      });
    }
  }catch(_){}
  origAddEL.call(document,'click',function(ev){
    try{
      var t=ev.target;
      while(t&&t.nodeType===1){
        var tag=String(t.tagName||'').toUpperCase();
        if((tag==='A'||tag==='AREA')&&isDisallowedAnchorHref(t)){
          ev.preventDefault();
          ev.stopImmediatePropagation();
          reportCsp('离线沙箱禁止外部链接导航','NAV_BLOCKED');
          return;
        }
        t=t.parentElement;
      }
    }catch(_){}
  },true);
  origAddEL.call(document,'submit',function(ev){
    try{
      ev.preventDefault();
      ev.stopImmediatePropagation();
      reportCsp('离线沙箱禁止表单导航提交','NAV_BLOCKED');
    }catch(_){}
  },true);

  // 二道防线：MutationObserver（严格在 __cguiBoot 内部删除自身之后才启动，绝不在第一段解析时启动）
  function startDomObserver(){
    if(typeof MutationObserver!=='function')return;
    try{
      var obs=new MutationObserver(function(mutations){
        for(var i=0;i<mutations.length;i++){
          var m=mutations[i];
          if(m.type==='childList'){
            for(var j=0;j<m.addedNodes.length;j++){
              var n=m.addedNodes[j];
              if(!sanitizeNodeSubtree(n)){
                try{if(n.parentNode)n.parentNode.removeChild(n);}catch(_){}
              }
            }
            if(m.target&&getUpperTag(m.target)==='STYLE'){
              sanitizeStyleElementContent(m.target);
            }
          }else if(m.type==='characterData'&&m.target){
            if(m.target.parentElement&&getUpperTag(m.target.parentElement)==='STYLE'){
              sanitizeStyleElementContent(m.target.parentElement);
            }
          }else if(m.type==='attributes'&&m.target){
            sanitizeNodeSubtree(m.target);
          }
        }
      });
      domObserverInstance=obs;
      obs.observe(document.documentElement,OBS_OPTS);
      for(var si=0;si<pendingShadowRoots.length;si++){
        try{obs.observe(pendingShadowRoots[si],OBS_OPTS);}catch(_){}
      }
      pendingShadowRoots.length=0;
    }catch(_){}
  }

  // 受控 require() 白名单
  function sandboxRequire(specifier){
    var name=String(specifier||'');
    if(objHasOwn.call(RUNTIME_MODULES,name)){
      return RUNTIME_MODULES[name];
    }
    var err=new Error('离线沙箱不支持导入模块 "'+name+'"（仅内置 react / react-dom / lucide-react）');
    err.name='UnsupportedImportError';
    err.__cguiKind='import';
    err.__cguiCode='UNSUPPORTED_IMPORT';
    err.__cguiPkg=name;
    throw err;
  }

  // 只读遮蔽 location 对象（拦截用户顶层 location.href = ... 与 assign/replace/reload）
  function makeReadonlyLocation(){
    var loc=objCreate(null);
    var blockNav=function(op){reportCsp('离线沙箱禁止通过 location.'+op+' 导航','NAV_BLOCKED');};
    ['href','pathname','search','hash','protocol','host','hostname','port'].forEach(function(prop){
      var val=prop==='href'?'about:srcdoc':prop==='protocol'?'about:':prop==='pathname'?'srcdoc':'';
      objDefine(loc,prop,{
        get:function(){return val;},
        set:function(){blockNav(prop);},
        enumerable:true,configurable:false
      });
    });
    objDefine(loc,'origin',{get:function(){return 'null';},enumerable:true,configurable:false});
    ['assign','replace','reload'].forEach(function(fnName){
      objDefine(loc,fnName,{value:function(){blockNav(fnName);},enumerable:true,configurable:false});
    });
    loc.toString=function(){return 'about:srcdoc';};
    return loc;
  }

  function renderFallbackCard(rootEl,title,detail){
    try{
      rootEl.textContent='';
      var card=document.createElement('div');
      card.className='cgui-sandbox-error-card';
      card.setAttribute('data-cgui-sandbox-error','true');
      var h=document.createElement('div');
      h.className='cgui-sandbox-error-title';
      h.textContent=title;
      var p=document.createElement('div');
      p.textContent=detail;
      card.appendChild(h);
      card.appendChild(p);
      rootEl.appendChild(card);
    }catch(_){}
  }

  function isReactComponentLike(val){
    if(!val)return false;
    if(typeof val==='function')return true;
    if(typeof val==='object'&&val.$$typeof)return true;
    return false;
  }

  function resolveUserEntry(moduleExports){
    if(!moduleExports)return null;
    // PKG-0 避坑点 2：执行后读取 module.exports.default，不靠正则匹配源码
    if(typeof moduleExports==='object'&&objHasOwn.call(moduleExports,'default')&&moduleExports.default!=null){
      var d=moduleExports.default;
      if(ReactMod.isValidElement(d))return d;
      if(isReactComponentLike(d))return ReactMod.createElement(d);
    }
    if(ReactMod.isValidElement(moduleExports))return moduleExports;
    if(isReactComponentLike(moduleExports))return ReactMod.createElement(moduleExports);
    if(typeof moduleExports==='object'){
      var preferred=['App','Default','Component'];
      for(var i=0;i<preferred.length;i++){
        var cand=moduleExports[preferred[i]];
        if(ReactMod.isValidElement(cand))return cand;
        if(isReactComponentLike(cand))return ReactMod.createElement(cand);
      }
      var keys=Object.keys(moduleExports);
      for(var k=0;k<keys.length;k++){
        var name=keys[k];
        if(/^[A-Z]/.test(name)){
          var v=moduleExports[name];
          if(ReactMod.isValidElement(v))return v;
          if(isReactComponentLike(v))return ReactMod.createElement(v);
        }
      }
    }
    return null;
  }

  // React ErrorBoundary：组件渲染抛错时不白屏，并上报原始 err.stack
  function SandboxErrorBoundary(props){
    ReactMod.Component.call(this,props);
    this.state={error:null};
  }
  SandboxErrorBoundary.prototype=Object.create(ReactMod.Component.prototype);
  SandboxErrorBoundary.prototype.constructor=SandboxErrorBoundary;
  SandboxErrorBoundary.getDerivedStateFromError=function(err){return {error:err||new Error('组件渲染异常')};};
  SandboxErrorBoundary.prototype.componentDidCatch=function(err){
    reportRawError('error',err);
  };
  SandboxErrorBoundary.prototype.render=function(){
    if(this.state.error){
      var e=this.state.error;
      return ReactMod.createElement(
        'div',
        {className:'cgui-sandbox-error-card','data-cgui-sandbox-error':'true'},
        ReactMod.createElement('div',{className:'cgui-sandbox-error-title'},'组件渲染异常'),
        ReactMod.createElement('div',null,String((e&&e.message)||e))
      );
    }
    return this.props.children;
  };

  // ── 5. 挂载一次性 window.__cguiBoot(outerFactory, probeStack) ────────
  var booted=false;
  var bootFn=function(outerFactory,probeStack){
    if(booted)return;
    booted=true;
    try{delete window.__cguiBoot;}catch(_){}

    // 解析行号探针：probe 位于用户编译代码第 1 行的紧上一行，行差严格为 1
    var probeFrames=parseStackLineCols(probeStack);
    if(probeFrames.length>0){
      userStartLine=probeFrames[0].line+1;
      userEndLine=userStartLine+USER_LINE_COUNT-1;
    }

    // 此时第二段用户脚本已完成解析且 __cguiBoot 已删除，再启动 MutationObserver
    startDomObserver();

    var rootEl=document.getElementById('root');
    if(!rootEl){
      sendMsg('error',{msg:'沙箱挂载节点 #root 缺失'});
      return;
    }

    var exportsObj={};
    var moduleObj={exports:exportsObj};
    try{
      var userModuleFn=outerFactory(
        makeReadonlyLocation(),
        noopOpen,
        noopAlert,
        noopConfirm,
        noopPrompt,
        undefined,
        undefined,
        undefined
      );
      userModuleFn(sandboxRequire,exportsObj,moduleObj);
    }catch(err){
      reportRawError('error',err);
      renderFallbackCard(
        rootEl,
        err&&err.__cguiKind==='import'?'不支持的外部导入':'沙箱执行错误',
        String((err&&err.message)||err)
      );
      sendMsg('ready',{});
      return;
    }

    var element=resolveUserEntry(moduleObj.exports);
    if(element){
      try{
        var root=ReactDOMClientMod.createRoot(rootEl,{
          onCaughtError:function(){},
          onUncaughtError:function(err){reportRawError('error',err);},
          onRecoverableError:function(err){reportRawError('error',err);}
        });
        root.render(ReactMod.createElement(SandboxErrorBoundary,null,element));
      }catch(err){
        reportRawError('error',err);
        renderFallbackCard(rootEl,'组件挂载失败',String((err&&err.message)||err));
      }
      sendMsg('ready',{});
      return;
    }

    // 若用户自行通过 react-dom/client 挂载到 #root，视为有效
    if(rootEl.childNodes&&rootEl.childNodes.length>0){
      sendMsg('ready',{});
      return;
    }

    var noEntryMsg='未找到可渲染的 React 组件导出，请使用 export default 导出组件或 JSX 元素';
    sendMsg('error',{msg:noEntryMsg,code:'NO_COMPONENT_EXPORT'});
    renderFallbackCard(rootEl,'无法渲染组件',noEntryMsg);
    sendMsg('ready',{});
  };

  objDefine(window,'__cguiBoot',{
    value:bootFn,
    writable:false,
    configurable:true,
    enumerable:false
  });
})();`;
}

// 同步拼装完整严格 CSP 双 <script> srcDoc
export function buildJsxSrcDoc({ compiledCode, token, runtimeJs, baseCss = '' }) {
  if (typeof compiledCode !== 'string') {
    throw new Error('[jsx-sandbox] compiledCode 必须为字符串');
  }
  if (typeof runtimeJs !== 'string' || !runtimeJs) {
    throw new Error('[jsx-sandbox] runtimeJs 缺失');
  }
  if (!token || typeof token !== 'string') {
    throw new Error('[jsx-sandbox] token 缺失');
  }

  // 双端同源安全断言：构建期已检验 runtimeJs，拼装 srcDoc 前对三份内联文本再次兜底断言
  assertNoRawScriptBreakout(runtimeJs, 'SANDBOX_RUNTIME_JS');
  assertNoRawScriptBreakout(compiledCode, 'compiledCode');
  if (RAW_STYLE_BREAKOUT_RE.test(baseCss)) {
    throw new Error('[jsx-sandbox] SANDBOX_BASE_CSS 包含非法 </style 序列');
  }

  const normalizedCompiled = normalizeSourceNewlines(compiledCode);
  const compiledLineCount = normalizedCompiled.split('\n').length;
  const bootstrapJs = buildBootstrapScript({
    runtimeJs,
    token,
    compiledLineCount,
  });

  // 确保引导层自身也绝不含未转义 </script / <!-- / -->
  assertNoRawScriptBreakout(bootstrapJs, 'bootstrapJs');

  // 第 2 段 <script>：零顶层变量；探针 throw 紧邻 compiledCode 第 1 行之上（物理行差严格 === 1）
  const userBootScript =
    '(function(){var _p=(function(){try{throw new Error();}catch(e){return e&&e.stack||\'\';}})();window.__cguiBoot(function(location,open,alert,confirm,prompt,top,parent,frames){return function(require,exports,module){\n' +
    normalizedCompiled +
    '\n};},_p);})();';

  return (
    '<!DOCTYPE html>\n' +
    '<html lang="zh-CN">\n' +
    '<head>\n' +
    `<meta http-equiv="Content-Security-Policy" content="${JSX_SANDBOX_CSP}">\n` +
    '<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<style>\n' +
    baseCss +
    '\n</style>\n' +
    '</head>\n' +
    '<body>\n' +
    '<div id="root"></div>\n' +
    '<script>\n' +
    bootstrapJs +
    '\n</script>\n' +
    '<script>\n' +
    userBootScript +
    '\n</script>\n' +
    '</body>\n' +
    '</html>'
  );
}

// 一站式异步准备入口（供 ArtifactPreview / ArtifactsPanel 调用）
export async function prepareJsxSandbox(source, options = {}) {
  const compileResult = await compileJsxSource(source, options);
  if (!compileResult.ok) {
    return {
      ok: false,
      error: compileResult.error,
      normalizedError: normalizePreviewErr(compileResult.error),
    };
  }

  let runtimeJs = options.runtimeJs;
  let baseCss = options.baseCss;
  if (!runtimeJs) {
    const rt = await loadSandboxRuntime();
    runtimeJs = rt.SANDBOX_RUNTIME_JS;
    baseCss = baseCss != null ? baseCss : rt.SANDBOX_BASE_CSS;
  }

  const token = options.token || createSandboxToken();
  const srcDoc = buildJsxSrcDoc({
    compiledCode: compileResult.code,
    token,
    runtimeJs,
    baseCss: baseCss || '',
  });

  return {
    ok: true,
    srcDoc,
    token,
    lineMap: compileResult.lineMap,
    sourceBytes: compileResult.sourceBytes,
    cached: compileResult.cached,
  };
}

// ── 父页四重 postMessage 校验工具（供 PKG-4 ArtifactPreview 直接调用） ──
// 1. e.source === expectedWindow
// 2. e.origin === 'null'（opaque origin，可按实测覆写 allowedOrigin）
// 3. 无原型安全读取 token === expectedToken
// 4. kind 白名单 + 字符串字段 <= 2048 截断 + 单帧消息数 <= 50 上限 + VLQ 行号还原
export function validateSandboxMessage(event, options = {}) {
  if (!event || typeof event !== 'object') return null;
  const {
    expectedWindow,
    expectedToken,
    allowedOrigin = 'null',
    lineMap = null,
    messageCounter = null,
    maxMessages = JSX_MAX_MESSAGES_PER_FRAME,
  } = options;

  // 1. 来源窗口严格恒等
  if (!expectedWindow || event.source !== expectedWindow) return null;

  // 2. opaque origin 校验
  if (allowedOrigin !== '*' && event.origin !== allowedOrigin) return null;

  // 3. 载荷结构与令牌恒等校验
  const data = event.data;
  if (!data || typeof data !== 'object') return null;
  if (!Object.prototype.hasOwnProperty.call(data, JSX_MSG_CHANNEL)) return null;
  const payload = data[JSX_MSG_CHANNEL];
  if (!payload || typeof payload !== 'object') return null;
  if (!expectedToken || typeof expectedToken !== 'string') return null;
  if (!Object.prototype.hasOwnProperty.call(payload, 'token') || payload.token !== expectedToken) {
    return null;
  }

  // 4. 字段白名单 + 严格字符串类型校验（防不可字符串化对象抛 TypeError）+ 截断 + 单帧上限 + 行号还原
  const rawKind = Object.prototype.hasOwnProperty.call(payload, 'kind') ? payload.kind : null;
  if (typeof rawKind !== 'string' || !ALLOWED_MSG_KINDS.has(rawKind)) return null;
  const kind = rawKind;

  if (kind === 'ready' || kind === 'loaded') {
    return { kind };
  }

  if (messageCounter && typeof messageCounter === 'object') {
    const cur =
      typeof messageCounter.count === 'number' && Number.isFinite(messageCounter.count)
        ? messageCounter.count
        : 0;
    if (cur >= maxMessages) return null;
    messageCounter.count = cur + 1;
  }

  const clampField = (val) => {
    if (typeof val !== 'string') return undefined;
    return val.length > JSX_MAX_MESSAGE_FIELD_LEN ? val.slice(0, JSX_MAX_MESSAGE_FIELD_LEN) : val;
  };

  const compiledLine =
    Object.prototype.hasOwnProperty.call(payload, 'compiledLine') &&
    Number.isInteger(payload.compiledLine) &&
    payload.compiledLine >= 1
      ? payload.compiledLine
      : null;

  const col =
    Object.prototype.hasOwnProperty.call(payload, 'col') &&
    Number.isInteger(payload.col) &&
    payload.col >= 0
      ? payload.col
      : undefined;

  const line = compiledLine != null ? mapSandboxLineToSource(compiledLine, lineMap) : undefined;
  const msg = clampField(Object.prototype.hasOwnProperty.call(payload, 'msg') ? payload.msg : undefined);
  const code = clampField(Object.prototype.hasOwnProperty.call(payload, 'code') ? payload.code : undefined);
  const pkg = clampField(Object.prototype.hasOwnProperty.call(payload, 'pkg') ? payload.pkg : undefined);

  const record = {
    type: kind,
    msg: msg || '沙箱运行时错误',
    ...(line != null ? { line } : {}),
    ...(col != null ? { col } : {}),
    ...(code ? { code } : {}),
    ...(pkg ? { pkg } : {}),
  };

  return {
    kind,
    compiledLine,
    line: line ?? null,
    col: col ?? null,
    record,
    normalized: normalizePreviewErr(record),
  };
}
