// r398 M1: 纯 O(n) 线性无回溯数学公式探测与 KaTeX 按需单飞加载器。
// 1. 零嵌套量词正则，完整跳过围栏代码块、行内反引号代码与反斜杠转义（\$、\\）；
// 2. 精确识别成对 $$...$$、\(...\)、\[...\] 与遵循 Pandoc/remark-math 规则的 $...$，
//    零误触发 $HOME / $PATH / ${foo} / $20 and $30 / $20-$30 / foo$bar$baz 等高频纯文本；
// 3. 仅在命中数学公式时单飞动态加载 remark-math + rehype-katex + katex/dist/katex.min.css，
//    加载后永久缓存并通知订阅渲染器原地升级。

function isWhitespaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isAsciiDigitCode(code) {
  return code >= 48 && code <= 57;
}

function isAsciiAlphaNumCode(code) {
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122);
}

/** 扫描当前行首是否开启 CommonMark 围栏代码块（≤3 空格后接 ≥3 个 ` 或 ~）。 */
function matchFenceOpen(text, lineStart) {
  const len = text.length;
  let i = lineStart;
  let spaces = 0;
  while (i < len && text.charCodeAt(i) === 32 && spaces < 3) {
    spaces += 1;
    i += 1;
  }
  if (i >= len) return null;
  const ch = text.charCodeAt(i);
  if (ch !== 96 && ch !== 126) return null; // ` or ~
  let count = 0;
  while (i < len && text.charCodeAt(i) === ch) {
    count += 1;
    i += 1;
  }
  if (count < 3) return null;
  // CommonMark §4.5: 反引号围栏的 info string 不得包含反引号
  if (ch === 96) {
    let j = i;
    while (j < len && text.charCodeAt(j) !== 10 && text.charCodeAt(j) !== 13) {
      if (text.charCodeAt(j) === 96) return null;
      j += 1;
    }
  }
  return { ch, count };
}

/** 扫描当前行首是否关闭已开启的围栏代码块。 */
function matchFenceClose(text, lineStart, fenceCh, fenceCount) {
  const len = text.length;
  let i = lineStart;
  let spaces = 0;
  while (i < len && text.charCodeAt(i) === 32 && spaces < 3) {
    spaces += 1;
    i += 1;
  }
  let count = 0;
  while (i < len && text.charCodeAt(i) === fenceCh) {
    count += 1;
    i += 1;
  }
  if (count < fenceCount) return false;
  while (i < len && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9 || text.charCodeAt(i) === 13)) {
    i += 1;
  }
  return i >= len || text.charCodeAt(i) === 10;
}

function advanceToLineEnd(text, pos) {
  const nl = text.indexOf('\n', pos);
  return nl === -1 ? text.length : nl + 1;
}

/**
 * 线性跳过行内反引号代码段（从开反引号位置 start 扫描至配对等长反引号之后）；
 * 若未闭合返回 -1（调用方跳过这串开反引号作为普通文本）。
 */
function skipInlineCode(text, start) {
  const len = text.length;
  let ticks = 0;
  let i = start;
  while (i < len && text.charCodeAt(i) === 96) {
    ticks += 1;
    i += 1;
  }
  while (i < len) {
    if (text.charCodeAt(i) === 96) {
      let closeTicks = 0;
      while (i < len && text.charCodeAt(i) === 96) {
        closeTicks += 1;
        i += 1;
      }
      if (closeTicks === ticks) return i;
    } else {
      i += 1;
    }
  }
  return -1;
}

/** 在指定位置检查是否紧跟空白行（即 \n[ \t]*\n）。 */
function isBlankLineAt(text, nlPos) {
  const len = text.length;
  let k = nlPos + 1;
  while (k < len && (text.charCodeAt(k) === 32 || text.charCodeAt(k) === 9 || text.charCodeAt(k) === 13)) {
    k += 1;
  }
  return k < len && text.charCodeAt(k) === 10;
}

/**
 * 校验成对行内 `$...$` 是否构成合法数学公式：
 * - 开 `$` 前不能紧邻 ASCII 字母或数字（排 foo$bar$baz）；
 * - 开 `$` 后不能紧邻空白、`$` 或 `{`（排 ${foo}、空段）；
 * - 闭 `$` 前不能紧邻空白或反斜杠转义（排 `$20 and $30`、`price is $100, tax $5`、`echo $HOME and $PATH`）；
 * - 闭 `$` 后不能紧邻 ASCII 字母或数字（排 `$20-$30`、`$100/$200`、`$HOME/$PATH`、`foo$bar$baz`）；
 * - 内部不得跨空行且须含至少 1 个非空白字符。
 * 命中返回闭合 `$` 的下标，否则返回 -1。
 */
function findInlineDollarClose(text, openPos) {
  const len = text.length;
  if (openPos > 0 && isAsciiAlphaNumCode(text.charCodeAt(openPos - 1))) return -1;
  const afterOpen = openPos + 1;
  if (afterOpen >= len) return -1;
  const firstCode = text.charCodeAt(afterOpen);
  if (isWhitespaceCode(firstCode) || firstCode === 36 || firstCode === 123) return -1; // whitespace / $ / {

  let hasNonSpace = false;
  for (let i = afterOpen; i < len; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 92) { // backslash escape
      hasNonSpace = true;
      i += 1;
      continue;
    }
    if (c === 10 && isBlankLineAt(text, i)) {
      return -1;
    }
    if (c === 36) { // candidate closing $
      if (!hasNonSpace) return -1;
      const prevCode = text.charCodeAt(i - 1);
      if (isWhitespaceCode(prevCode)) {
        // 闭合 $ 前是空白（例如 "$20 and $30"），说明此处不闭合，放弃本次开 $
        return -1;
      }
      if (i + 1 < len) {
        const nextCode = text.charCodeAt(i + 1);
        if (nextCode === 36 || isAsciiAlphaNumCode(nextCode) || isAsciiDigitCode(nextCode)) {
          // 闭合 $ 后紧跟 $ 或数字/字母（例如 "$20-$30"、"$100/$200"），不构成合法行内公式
          return -1;
        }
      }
      return i;
    }
    if (!isWhitespaceCode(c)) hasNonSpace = true;
  }
  return -1;
}

/** 扫描成对 `$$...$$`，返回 `{ closeEnd, scannedTo }`（未闭合或纯空时 `closeEnd = -1`）。 */
function findDisplayDollarClose(text, openPos) {
  const len = text.length;
  let hasNonSpace = false;
  for (let i = openPos + 2; i < len; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 92) {
      hasNonSpace = true;
      i += 1;
      continue;
    }
    if (c === 36 && i + 1 < len && text.charCodeAt(i + 1) === 36) {
      return hasNonSpace ? { closeEnd: i + 1, scannedTo: i + 1 } : { closeEnd: -1, scannedTo: i };
    }
    if (!isWhitespaceCode(c)) hasNonSpace = true;
  }
  return { closeEnd: -1, scannedTo: len };
}

/**
 * 扫描成对 `\(...\)` 或 `\[...\]`，返回 `{ closeEnd, scannedTo }`：
 * - 命中时 `closeEnd` 为闭合反斜杠后的终止符下标；
 * - 未命中（空内容、遇空行阻断或扫到文末）时 `closeEnd = -1`，`scannedTo` 为高水位停止位置，
 *   调用方跳过 `i < failUntil` 的同类型开定界符，保证严格 O(n) 线性复杂度。
 */
function findSlashDelimClose(text, openPos, closeCharCode, disallowBlankLine) {
  const len = text.length;
  let hasNonSpace = false;
  for (let i = openPos + 2; i < len; i += 1) {
    const c = text.charCodeAt(i);
    if (disallowBlankLine && c === 10 && isBlankLineAt(text, i)) {
      return { closeEnd: -1, scannedTo: i };
    }
    if (c === 92 && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next === closeCharCode) {
        return hasNonSpace ? { closeEnd: i + 1, scannedTo: i + 1 } : { closeEnd: -1, scannedTo: i };
      }
      hasNonSpace = true;
      i += 1;
      continue;
    }
    if (!isWhitespaceCode(c)) hasNonSpace = true;
  }
  return { closeEnd: -1, scannedTo: len };
}

/**
 * 纯 O(n) 单趟线性状态机：判断 Markdown 文本是否包含合法成对数学公式语法。
 */
export function containsMathSyntax(text) {
  if (typeof text !== 'string' || text.length < 3) return false;
  // 快速短路：不含 '$' 且不含 '\' 绝对无数学公式
  if (!text.includes('$') && !text.includes('\\')) return false;

  const len = text.length;
  let i = 0;
  let atLineStart = true;
  let fenceCh = 0;
  let fenceCount = 0;
  const unclosedTicks = new Set();
  const lastCloseParen = text.lastIndexOf('\\)');
  const lastCloseBracket = text.lastIndexOf('\\]');
  const lastDollar = text.lastIndexOf('$');
  let parenFailUntil = -1;
  let bracketFailUntil = -1;
  let displayDollarFailUntil = -1;

  while (i < len) {
    if (atLineStart) {
      if (fenceCount > 0) {
        if (matchFenceClose(text, i, fenceCh, fenceCount)) {
          fenceCh = 0;
          fenceCount = 0;
        }
        i = advanceToLineEnd(text, i);
        continue;
      }
      const opened = matchFenceOpen(text, i);
      if (opened) {
        fenceCh = opened.ch;
        fenceCount = opened.count;
        i = advanceToLineEnd(text, i);
        continue;
      }
      atLineStart = false;
    }

    const c = text.charCodeAt(i);
    if (c === 10) {
      atLineStart = true;
      i += 1;
      continue;
    }

    // 行内反引号代码：完整跳过（记录已确认未闭合的长度防重复扫尾）
    if (c === 96) {
      let ticks = 0;
      let j = i;
      while (j < len && text.charCodeAt(j) === 96) {
        ticks += 1;
        j += 1;
      }
      if (!unclosedTicks.has(ticks)) {
        const end = skipInlineCode(text, i);
        if (end !== -1) {
          i = end;
          continue;
        }
        unclosedTicks.add(ticks);
      }
      i = j;
      continue;
    }

    // 反斜杠：识别 \(...\) / \[...\] 或跳过转义字符（如 \$、\\）
    if (c === 92 && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next === 40 && i < lastCloseParen && i >= parenFailUntil) { // \(
        const res = findSlashDelimClose(text, i, 41, true); // \)
        if (res.closeEnd !== -1) return true;
        if (res.scannedTo > parenFailUntil) parenFailUntil = res.scannedTo;
      } else if (next === 91 && i < lastCloseBracket && i >= bracketFailUntil) { // \[
        const res = findSlashDelimClose(text, i, 93, false); // \]
        if (res.closeEnd !== -1) return true;
        if (res.scannedTo > bracketFailUntil) bracketFailUntil = res.scannedTo;
      }
      i += 2;
      continue;
    }

    // 美元符号：识别 $$...$$ 或严格 Pandoc 规则的 $...$
    if (c === 36) {
      if (i >= lastDollar) {
        i += 1;
        continue;
      }
      if (i + 1 < len && text.charCodeAt(i + 1) === 36) {
        if (i >= displayDollarFailUntil) {
          const res = findDisplayDollarClose(text, i);
          if (res.closeEnd !== -1) return true;
          if (res.scannedTo > displayDollarFailUntil) displayDollarFailUntil = res.scannedTo;
        }
        i += 2;
        continue;
      }
      const closePos = findInlineDollarClose(text, i);
      if (closePos !== -1) return true;
      i += 1;
      continue;
    }

    i += 1;
  }

  return false;
}

/**
 * 线性 O(n) 预处理：仅在代码块外部将成对 `\(...\)` 与 `\[...\]` 转为 remark-math 可识别的
 * `$...$` 与 `$$...$$`；无 `\(` / `\[` 时零拷贝直接返回原串。
 */
export function normalizeLatexDelimiters(text) {
  if (typeof text !== 'string' || (!text.includes('\\(') && !text.includes('\\['))) {
    return text;
  }

  const len = text.length;
  let out = '';
  let lastCopy = 0;
  let i = 0;
  let atLineStart = true;
  let fenceCh = 0;
  let fenceCount = 0;
  const unclosedTicks = new Set();
  const lastCloseParen = text.lastIndexOf('\\)');
  const lastCloseBracket = text.lastIndexOf('\\]');
  let parenFailUntil = -1;
  let bracketFailUntil = -1;

  while (i < len) {
    if (atLineStart) {
      if (fenceCount > 0) {
        if (matchFenceClose(text, i, fenceCh, fenceCount)) {
          fenceCh = 0;
          fenceCount = 0;
        }
        i = advanceToLineEnd(text, i);
        continue;
      }
      const opened = matchFenceOpen(text, i);
      if (opened) {
        fenceCh = opened.ch;
        fenceCount = opened.count;
        i = advanceToLineEnd(text, i);
        continue;
      }
      atLineStart = false;
    }

    const c = text.charCodeAt(i);
    if (c === 10) {
      atLineStart = true;
      i += 1;
      continue;
    }

    if (c === 96) {
      let ticks = 0;
      let j = i;
      while (j < len && text.charCodeAt(j) === 96) {
        ticks += 1;
        j += 1;
      }
      if (!unclosedTicks.has(ticks)) {
        const end = skipInlineCode(text, i);
        if (end !== -1) {
          i = end;
          continue;
        }
        unclosedTicks.add(ticks);
      }
      i = j;
      continue;
    }

    if (c === 92 && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next === 40 && i < lastCloseParen && i >= parenFailUntil) { // \(
        const res = findSlashDelimClose(text, i, 41, true);
        if (res.closeEnd !== -1) {
          const inner = text.slice(i + 2, res.closeEnd - 1).trim();
          out += `${text.slice(lastCopy, i)}$${inner}$`;
          i = res.closeEnd + 1;
          lastCopy = i;
          continue;
        }
        if (res.scannedTo > parenFailUntil) parenFailUntil = res.scannedTo;
      } else if (next === 91 && i < lastCloseBracket && i >= bracketFailUntil) { // \[
        const res = findSlashDelimClose(text, i, 93, false);
        if (res.closeEnd !== -1) {
          const inner = text.slice(i + 2, res.closeEnd - 1).trim();
          out += `${text.slice(lastCopy, i)}$$\n${inner}\n$$`;
          i = res.closeEnd + 1;
          lastCopy = i;
          continue;
        }
        if (res.scannedTo > bracketFailUntil) bracketFailUntil = res.scannedTo;
      }
      i += 2;
      continue;
    }

    i += 1;
  }

  if (lastCopy === 0) return text;
  return out + text.slice(lastCopy);
}

// ── 单飞动态加载器（remark-math + rehype-katex + katex CSS） ──
let loadedMathModules = null;
let inflightMathPromise = null;
const mathListeners = new Set();

export function getLoadedMarkdownMath() {
  return loadedMathModules;
}

export function subscribeMarkdownMath(listener) {
  if (typeof listener !== 'function') return () => {};
  mathListeners.add(listener);
  return () => { mathListeners.delete(listener); };
}

export function loadMarkdownMath() {
  if (loadedMathModules) return Promise.resolve(loadedMathModules);
  if (inflightMathPromise) return inflightMathPromise;

  inflightMathPromise = Promise.all([
    import('remark-math'),
    import('rehype-katex'),
    import('katex/dist/katex.min.css'),
  ])
    .then(([remarkMathMod, rehypeKatexMod]) => {
      loadedMathModules = Object.freeze({
        remarkMath: remarkMathMod.default || remarkMathMod,
        rehypeKatex: rehypeKatexMod.default || rehypeKatexMod,
      });
      inflightMathPromise = null;
      for (const fn of mathListeners) {
        try { fn(loadedMathModules); } catch {}
      }
      return loadedMathModules;
    })
    .catch((err) => {
      inflightMathPromise = null;
      throw err;
    });

  return inflightMathPromise;
}
