// Markdown 目录大纲提取、稳定去重 slug、rehype 锚点插件、offsetParent 累加偏移与 O(log N) 二分 ScrollSpy。
// 纯 JS 工具集，零 React / 零强制 DOM 依赖，Node 单测与浏览器端共用。

const ASCII_PUNCT = new Set(Array.from('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'));
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const NON_SLUG_CHARS_RE = /[^\p{L}\p{N}_-]+/gu;

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  plusmn: '±',
  rarr: '→',
  larr: '←',
};

function decodeHtmlEntityAt(src, start) {
  const semi = src.indexOf(';', start + 1);
  if (semi < 0 || semi - start > 16) return null;
  const body = src.slice(start + 1, semi);
  if (!body) return null;

  if (body[0] === '#') {
    const isHex = body[1] === 'x' || body[1] === 'X';
    const numStr = isHex ? body.slice(2) : body.slice(1);
    if (!numStr || !(isHex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(numStr)) return null;
    const cp = Number.parseInt(numStr, isHex ? 16 : 10);
    if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return null;
    try {
      return { char: String.fromCodePoint(cp), end: semi + 1 };
    } catch {
      return null;
    }
  }

  const lower = body.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) {
    return { char: NAMED_ENTITIES[lower], end: semi + 1 };
  }
  return null;
}

// CommonMark 链接引用标签归一化：去首尾空白、折叠连续空白为单空格、小写化。
function normalizeRefLabel(label) {
  return String(label ?? '').trim().replace(/[ \t\r\n]+/g, ' ').toLowerCase();
}

// 从 openIdx 之后扫描恰好连续 ticks 个反引号的位置（前后字符均不为反引号）。
function findClosingCodeSpan(src, fromIdx, ticks) {
  const len = src.length;
  let i = fromIdx;
  while (i < len) {
    if (src[i] === '`') {
      let count = 0;
      while (i + count < len && src[i + count] === '`') count += 1;
      if (count === ticks) return i;
      i += count;
    } else {
      i += 1;
    }
  }
  return -1;
}

// 从方括号起始位置（openIdx 指向 '['）查找配对 ']'，跳过转义与行内代码。
function findMatchingBracket(src, openIdx) {
  const len = src.length;
  let depth = 1;
  let i = openIdx + 1;
  while (i < len) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < len && ASCII_PUNCT.has(src[i + 1])) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < len && src[i + ticks] === '`') ticks += 1;
      const closeCode = findClosingCodeSpan(src, i + ticks, ticks);
      i = closeCode >= 0 ? closeCode + ticks : i + ticks;
      continue;
    }
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

// 从 '(' 起查找链接目标闭括号 ')'，支持转义、<...> URL、引号 title 与平衡嵌套括号。
function findClosingLinkParen(src, openIdx) {
  const len = src.length;
  let depth = 1;
  let i = openIdx + 1;
  while (i < len) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < len && ASCII_PUNCT.has(src[i + 1])) {
      i += 2;
      continue;
    }
    if (ch === '<') {
      const gt = src.indexOf('>', i + 1);
      if (gt > i && !/[\r\n]/.test(src.slice(i + 1, gt))) {
        i = gt + 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (src[j] === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (src[j] === quote) {
          i = j + 1;
          break;
        }
        j += 1;
      }
      if (j < len && src[j] === quote) continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

// 查找成对行内数学闭合分隔符（$ 或 $$），跳过反斜杠转义与行内代码。
function findClosingMath(src, fromIdx, markerLen) {
  const len = src.length;
  let i = fromIdx;
  while (i < len) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < len && src[i + ticks] === '`') ticks += 1;
      const closeCode = findClosingCodeSpan(src, i + ticks, ticks);
      i = closeCode >= 0 ? closeCode + ticks : i + ticks;
      continue;
    }
    if (ch === '$') {
      let count = 0;
      while (i + count < len && src[i + count] === '$') count += 1;
      if (count === markerLen) return i;
      i += count;
      continue;
    }
    i += 1;
  }
  return -1;
}

// 查找强调/删除线闭合分隔符（跳过转义、行内代码与不合法空白/词中下划线）。
function findClosingEmphasis(src, fromIdx, ch, markerLen) {
  const len = src.length;
  let i = fromIdx;
  while (i < len) {
    const cur = src[i];
    if (cur === '\\' && i + 1 < len && ASCII_PUNCT.has(src[i + 1])) {
      i += 2;
      continue;
    }
    if (cur === '`') {
      let ticks = 0;
      while (i + ticks < len && src[i + ticks] === '`') ticks += 1;
      const closeCode = findClosingCodeSpan(src, i + ticks, ticks);
      i = closeCode >= 0 ? closeCode + ticks : i + ticks;
      continue;
    }
    if (cur === ch) {
      let run = 0;
      while (i + run < len && src[i + run] === ch) run += 1;
      // 闭分隔符右侧若仍有同字符且长度恰好足够，按尾部截出 markerLen，兼容 **a *b*** 嵌套收尾。
      if (run >= markerLen) {
        const closePos = i + run - markerLen;
        const before = closePos > 0 ? src[closePos - 1] : '';
        const after = i + run < len ? src[i + run] : '';
        const beforeIsSpace = !before || /\s/.test(before);
        const intrawordBlocked = ch === '_' && WORD_CHAR_RE.test(after);
        if (!beforeIsSpace && !intrawordBlocked && closePos > fromIdx) {
          return closePos;
        }
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * 剥离行内 Markdown 语法（加粗/斜体/删除线/行内代码/行内数学/链接/图片 alt/自动链接/反斜杠转义/HTML 实体），
 * 返回与 react-markdown (+ remark-gfm + remark-math + rehype-katex) 渲染文本一致的干净展示文本。
 * 引用式链接/图片仅当 refLabels 集合中存在对应归一化标签时才剥离，未定义的 [a][b] 原样保留。
 */
export function stripInlineMarkdown(raw, options = {}) {
  if (typeof raw !== 'string' || !raw) return '';
  const refLabels = options?.refLabels instanceof Set && options.refLabels.size > 0
    ? options.refLabels
    : null;

  let out = '';
  const len = raw.length;
  let i = 0;

  while (i < len) {
    const ch = raw[i];

    // 1. 反斜杠转义（仅 ASCII 标点，遵循 CommonMark）
    if (ch === '\\' && i + 1 < len && ASCII_PUNCT.has(raw[i + 1])) {
      out += raw[i + 1];
      i += 2;
      continue;
    }

    // 2. 行内代码 span（优先级最高：内部字符原样保留，不做 Markdown 剥离与实体解码）
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < len && raw[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingCodeSpan(raw, i + ticks, ticks);
      if (closeIdx >= 0) {
        let inner = raw.slice(i + ticks, closeIdx).replace(/\r?\n/g, ' ');
        if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner)) {
          inner = inner.slice(1, -1);
        }
        out += inner;
        i = closeIdx + ticks;
      } else {
        out += raw.slice(i, i + ticks);
        i += ticks;
      }
      continue;
    }

    // 3. 行内数学（对应 remark-math + rehype-katex 的原始 LaTeX 源码）
    if (ch === '$') {
      let markerLen = 0;
      while (i + markerLen < len && raw[i + markerLen] === '$') markerLen += 1;
      if (markerLen === 1 || markerLen === 2) {
        const closeIdx = findClosingMath(raw, i + markerLen, markerLen);
        if (closeIdx > i + markerLen) {
          out += raw.slice(i + markerLen, closeIdx);
          i = closeIdx + markerLen;
          continue;
        }
      }
      out += raw.slice(i, i + markerLen);
      i += markerLen;
      continue;
    }

    // 4. 图片 ![alt](url) / ![alt][ref] / ![alt][] / ![alt]（引用式须命中 refLabels）
    if (ch === '!' && raw[i + 1] === '[') {
      const closeBracket = findMatchingBracket(raw, i + 1);
      if (closeBracket >= 0) {
        const altRaw = raw.slice(i + 2, closeBracket);
        const nextChar = raw[closeBracket + 1];
        if (nextChar === '(') {
          const closeParen = findClosingLinkParen(raw, closeBracket + 1);
          if (closeParen >= 0) {
            out += stripInlineMarkdown(altRaw, options);
            i = closeParen + 1;
            continue;
          }
        } else if (nextChar === '[') {
          const closeRef = findMatchingBracket(raw, closeBracket + 1);
          if (closeRef >= 0 && refLabels) {
            const refRaw = raw.slice(closeBracket + 2, closeRef);
            const lookupKey = normalizeRefLabel(refRaw === '' ? altRaw : refRaw);
            if (lookupKey && refLabels.has(lookupKey)) {
              out += stripInlineMarkdown(altRaw, options);
              i = closeRef + 1;
              continue;
            }
          }
        } else if (refLabels) {
          const lookupKey = normalizeRefLabel(altRaw);
          if (lookupKey && refLabels.has(lookupKey)) {
            out += stripInlineMarkdown(altRaw, options);
            i = closeBracket + 1;
            continue;
          }
        }
      }
    }

    // 5. 链接 [label](url) / [label][ref] / [label][] / [label]（引用式须命中 refLabels）
    if (ch === '[') {
      const closeBracket = findMatchingBracket(raw, i);
      if (closeBracket >= 0) {
        const labelRaw = raw.slice(i + 1, closeBracket);
        const nextChar = raw[closeBracket + 1];
        if (nextChar === '(') {
          const closeParen = findClosingLinkParen(raw, closeBracket + 1);
          if (closeParen >= 0) {
            out += stripInlineMarkdown(labelRaw, options);
            i = closeParen + 1;
            continue;
          }
        } else if (nextChar === '[') {
          // CommonMark §6.5：若紧跟 '['，仅按 full/collapsed 匹配，未命中时不回退为 shortcut。
          const closeRef = findMatchingBracket(raw, closeBracket + 1);
          if (closeRef >= 0 && refLabels) {
            const refRaw = raw.slice(closeBracket + 2, closeRef);
            const lookupKey = normalizeRefLabel(refRaw === '' ? labelRaw : refRaw);
            if (lookupKey && refLabels.has(lookupKey)) {
              out += stripInlineMarkdown(labelRaw, options);
              i = closeRef + 1;
              continue;
            }
          }
        } else if (refLabels) {
          const lookupKey = normalizeRefLabel(labelRaw);
          if (lookupKey && refLabels.has(lookupKey)) {
            out += stripInlineMarkdown(labelRaw, options);
            i = closeBracket + 1;
            continue;
          }
        }
      }
    }

    // 6. 自动链接 <https://...> / <mailto:...> / <user@host.tld>
    // 注意：普通 HTML 标签（如 <span>）在 react-markdown 未装 rehype-raw 时原样作为文本渲染，不剥离。
    if (ch === '<') {
      const gt = raw.indexOf('>', i + 1);
      if (gt > i + 1) {
        const inner = raw.slice(i + 1, gt);
        if (
          /^[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*$/.test(inner)
          || /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(inner)
        ) {
          out += inner;
          i = gt + 1;
          continue;
        }
      }
    }

    // 7. GFM 删除线（~text~ 与 ~~text~~，对齐 remark-gfm 默认行为）
    if (ch === '~') {
      let run = 0;
      while (i + run < len && raw[i + run] === '~') run += 1;
      if (run === 1 || run === 2) {
        const afterOpen = raw[i + run];
        if (afterOpen && !/\s/.test(afterOpen)) {
          const closeIdx = findClosingEmphasis(raw, i + run, '~', run);
          if (closeIdx > i + run) {
            out += stripInlineMarkdown(raw.slice(i + run, closeIdx), options);
            i = closeIdx + run;
            continue;
          }
        }
      }
      out += raw.slice(i, i + run);
      i += run;
      continue;
    }

    // 8. 加粗 / 斜体（* / ** / *** 与 _ / __ / ___，保留词中下划线如 get_user_name）
    if (ch === '*' || ch === '_') {
      let run = 0;
      while (i + run < len && raw[i + run] === ch) run += 1;
      const prevChar = i > 0 ? raw[i - 1] : '';
      const intrawordOpenBlocked = ch === '_' && WORD_CHAR_RE.test(prevChar);
      if (!intrawordOpenBlocked && run >= 1 && run <= 3) {
        let matched = false;
        for (let tryLen = run; tryLen >= 1; tryLen -= 1) {
          const afterOpen = raw[i + tryLen];
          if (!afterOpen || /\s/.test(afterOpen)) continue;
          const closeIdx = findClosingEmphasis(raw, i + tryLen, ch, tryLen);
          if (closeIdx > i + tryLen) {
            out += stripInlineMarkdown(raw.slice(i + tryLen, closeIdx), options);
            i = closeIdx + tryLen;
            matched = true;
            break;
          }
        }
        if (matched) continue;
      }
      out += raw.slice(i, i + run);
      i += run;
      continue;
    }

    // 9. HTML 实体解码（仅在行内代码之外）
    if (ch === '&') {
      const entity = decodeHtmlEntityAt(raw, i);
      if (entity) {
        out += entity.char;
        i = entity.end;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out.trim();
}

function findKatexAnnotationText(node) {
  if (node == null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findKatexAnnotationText(child);
      if (found !== null) return found;
    }
    return null;
  }
  if (node.type === 'annotation' && node.props?.encoding === 'application/x-tex') {
    return extractHeadingText(node.props.children);
  }
  return findKatexAnnotationText(node.props?.children);
}

/**
 * 从 React children（纯对象结构，零 React 依赖）递归提取干净纯文本：
 * - 支持自定义 img 组件与原生 img 元素的 alt；
 * - 支持 KaTeX 节点提取原始 LaTeX annotation（避免 mathml + html 重复拼接三份）。
 */
export function extractHeadingText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    let acc = '';
    for (const child of node) acc += extractHeadingText(child);
    return acc;
  }
  if (typeof node === 'object' && node.props) {
    if (
      node.type === 'img'
      || node.props.node?.tagName === 'img'
      || (typeof node.props.alt === 'string' && node.props.children === undefined)
    ) {
      return node.props.alt || '';
    }
    const cls = typeof node.props.className === 'string' ? node.props.className : '';
    if (/\bkatex\b/.test(cls)) {
      const tex = findKatexAnnotationText(node.props.children);
      if (tex !== null) return tex;
    }
    if (/\bkatex-mathml\b/.test(cls)) {
      const tex = findKatexAnnotationText(node.props.children);
      return tex !== null ? tex : '';
    }
    return extractHeadingText(node.props.children);
  }
  return '';
}

/**
 * 将标题纯文本转换为稳定、URL 与 HTML id 安全的 slug（支持中英文、数字与 Unicode 字母）。
 * 纯符号或空白标题回退为 'section'。
 */
export function slugifyHeading(text) {
  const slug = String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(NON_SLUG_CHARS_RE, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'section';
}

/**
 * 创建文档级去重 slugger，供 extractMarkdownToc 与 MarkdownRenderer 共用。
 * 同名标题自动依次追加 -2、-3 后缀，并防止与已有含数字后缀的标题碰撞。
 */
export function createSlugger() {
  const used = new Set();
  const counts = new Map();

  return function nextSlug(text) {
    const base = slugifyHeading(text);
    if (!used.has(base)) {
      used.add(base);
      counts.set(base, 1);
      return base;
    }
    let n = (counts.get(base) || 1) + 1;
    let candidate = `${base}-${n}`;
    while (used.has(candidate)) {
      n += 1;
      candidate = `${base}-${n}`;
    }
    counts.set(base, n);
    used.add(candidate);
    return candidate;
  };
}

// ── HAST 侧纯函数 rehype 插件：单次遍历确定性挂载顶层 h1–h4 id / data-toc-id ─────────
const TOC_HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4']);
const SKIP_TOC_CONTAINERS = new Set(['blockquote', 'li']);

function findHastKatexAnnotation(node) {
  if (!node || typeof node !== 'object') return null;
  if (
    node.type === 'element'
    && node.tagName === 'annotation'
    && node.properties?.encoding === 'application/x-tex'
  ) {
    return extractHastHeadingText(node);
  }
  if (!Array.isArray(node.children)) return null;
  for (const child of node.children) {
    const found = findHastKatexAnnotation(child);
    if (found !== null) return found;
  }
  return null;
}

function extractHastHeadingText(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text' || node.type === 'raw') {
    return typeof node.value === 'string' ? node.value : '';
  }
  if (node.type === 'element') {
    if (node.tagName === 'img') {
      return typeof node.properties?.alt === 'string' ? node.properties.alt : '';
    }
    const cls = node.properties?.className;
    const isKatex = Array.isArray(cls)
      ? cls.includes('katex')
      : (typeof cls === 'string' && /\bkatex\b/.test(cls));
    if (isKatex) {
      const tex = findHastKatexAnnotation(node);
      if (tex !== null) return tex;
    }
    const isMathml = Array.isArray(cls)
      ? cls.includes('katex-mathml')
      : (typeof cls === 'string' && /\bkatex-mathml\b/.test(cls));
    if (isMathml) {
      const tex = findHastKatexAnnotation(node);
      return tex !== null ? tex : '';
    }
  }
  if (!Array.isArray(node.children)) return '';
  let out = '';
  for (const child of node.children) out += extractHastHeadingText(child);
  return out;
}

/**
 * 创建轻量无状态 rehype 插件（建议放在 rehypeKatex 之前，也兼容放在其之后）。
 * 每次 HAST 变换内部新建局部 createSlugger()，天然免疫 React 重渲染、StrictMode 与并发渲染漂移。
 */
export function createRehypeTocPlugin(headingIdPrefix) {
  const prefix = typeof headingIdPrefix === 'string' ? headingIdPrefix.trim() : '';
  return function rehypeTocAnchors() {
    return function transform(tree) {
      if (!prefix || !tree) return;
      const nextSlug = createSlugger();
      const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'element') {
          if (SKIP_TOC_CONTAINERS.has(node.tagName)) return;
          if (TOC_HEADING_TAGS.has(node.tagName)) {
            const plain = extractHastHeadingText(node).trim();
            if (plain) {
              const slug = nextSlug(plain);
              if (!node.properties || typeof node.properties !== 'object') {
                node.properties = {};
              }
              node.properties.id = `${prefix}-${slug}`;
              node.properties['data-toc-id'] = slug;
            }
            return;
          }
        }
        if (Array.isArray(node.children)) {
          for (const child of node.children) visit(child);
        }
      };
      visit(tree);
    };
  };
}

// ── 块级跳过状态机（围栏代码 / 块级数学 $$ / CommonMark HTML 块 Type 1–6） ──────────
const BLANK_LINE_RE = /^[ \t]*$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const MATH_OPEN_RE = /^[ ]{0,3}(\${2,})(.*)$/;
const MATH_CLOSE_RE = /^[ ]{0,3}(\${2,})[ \t]*$/;
const HTML_TYPE1_OPEN_RE = /^[ ]{0,3}<(pre|script|style|textarea)(?:[\s>]|$)/i;
const HTML_TYPE1_CLOSE_RE = /<\/(?:pre|script|style|textarea)>/i;
const HTML_TYPE6_OPEN_RE = /^[ ]{0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\s/>]|$)/i;
// CommonMark §4.6 Type 7：单行完整 open tag 或 closing tag（仅可跟行尾空白），不能中断普通段落。
const HTML_TYPE7_OPEN_TAG_RE = /^[ ]{0,3}<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>[ \t]*$/;
const HTML_TYPE7_CLOSE_TAG_RE = /^[ ]{0,3}<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>[ \t]*$/;

// 统一块跳过器，供引用定义收集与目录提取两遍扫描共用，确保跳过边界 100% 一致。
function createBlockSkipper() {
  let fenceChar = '';
  let fenceLen = 0;
  let mathLen = 0;
  let htmlMode = null; // 'type1' | 'type2' | 'type3' | 'type4' | 'type5' | 'type6'

  return function consume(line, inParagraph = false) {
    // 1. 已在围栏代码块内
    if (fenceLen > 0) {
      const closeMatch = line.match(FENCE_CLOSE_RE);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      return true;
    }

    // 2. 已在块级数学 $$ ... $$ 内
    if (mathLen > 0) {
      const closeMatch = line.match(MATH_CLOSE_RE);
      if (closeMatch && closeMatch[1].length >= mathLen) {
        mathLen = 0;
      }
      return true;
    }

    // 3. 已在 HTML 块内
    if (htmlMode) {
      if (htmlMode === 'type6') {
        // CommonMark Type 6 / Type 7：遇空行结束（空行本身交由调用方重置段落状态）
        if (BLANK_LINE_RE.test(line)) {
          htmlMode = null;
          return false;
        }
        return true;
      }
      if (htmlMode === 'type1' && HTML_TYPE1_CLOSE_RE.test(line)) htmlMode = null;
      else if (htmlMode === 'type2' && line.includes('-->')) htmlMode = null;
      else if (htmlMode === 'type3' && line.includes('?>')) htmlMode = null;
      else if (htmlMode === 'type4' && line.includes('>')) htmlMode = null;
      else if (htmlMode === 'type5' && line.includes(']]>')) htmlMode = null;
      return true;
    }

    // 4. 开启围栏代码块（反引号 info string 不得含反引号）
    const fenceOpen = line.match(FENCE_OPEN_RE);
    if (fenceOpen) {
      const marker = fenceOpen[1];
      const info = fenceOpen[2] || '';
      if (marker[0] === '~' || !info.includes('`')) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        return true;
      }
    }

    // 5. 开启块级数学围栏（行首 0–3 空格 + 2+ 个 $，同行剩余部分不含 $；单行 $$x$$ 不视为多行围栏）
    const mathOpen = line.match(MATH_OPEN_RE);
    if (mathOpen && !(mathOpen[2] || '').includes('$')) {
      mathLen = mathOpen[1].length;
      return true;
    }

    // 6. 开启 CommonMark HTML 块（Type 1–6 可中断段落；Type 7 仅允许在非段落上下文开启）
    if (HTML_TYPE1_OPEN_RE.test(line)) {
      if (!HTML_TYPE1_CLOSE_RE.test(line)) htmlMode = 'type1';
      return true;
    }
    if (/^[ ]{0,3}<!--/.test(line)) {
      if (!line.includes('-->')) htmlMode = 'type2';
      return true;
    }
    if (/^[ ]{0,3}<\?/.test(line)) {
      if (!line.includes('?>')) htmlMode = 'type3';
      return true;
    }
    if (/^[ ]{0,3}<![A-Za-z]/.test(line)) {
      if (!line.includes('>')) htmlMode = 'type4';
      return true;
    }
    if (/^[ ]{0,3}<!\[CDATA\[/.test(line)) {
      if (!line.includes(']]>')) htmlMode = 'type5';
      return true;
    }
    if (HTML_TYPE6_OPEN_RE.test(line)) {
      htmlMode = 'type6';
      return true;
    }
    if (!inParagraph && (HTML_TYPE7_OPEN_TAG_RE.test(line) || HTML_TYPE7_CLOSE_TAG_RE.test(line))) {
      htmlMode = 'type6';
      return true;
    }

    return false;
  };
}

// 按 CommonMark 规范剥离 ATX 标题末尾可选的 closing `#` 序列（仅当 `#` 序列前为空白或行首且未被转义）。
function stripAtxClosingHashes(rawContent) {
  const trimmedRight = rawContent.replace(/[ \t]+$/, '');
  const match = trimmedRight.match(/^(.*?)(?:^|[ \t]+)(#+)$/);
  if (!match) return trimmedRight;
  const prefix = match[1];
  if (prefix === '' && /^#+$/.test(trimmedRight)) return '';
  return prefix.replace(/[ \t]+$/, '');
}

const ATX_HEADING_RE = /^[ ]{0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/;
const SETEXT_UNDERLINE_RE = /^[ ]{0,3}(=+|-+)[ \t]*$/;
const THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BLOCKQUOTE_RE = /^[ ]{0,3}>/;
const LIST_ITEM_RE = /^[ ]{0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;
const GFM_TABLE_SEP_RE = /^[ ]{0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)+\|?[ \t]*$/;
const LINK_REF_DEF_LINE_RE = /^[ ]{0,3}\[((?:\\[\s\S]|[^\\\[\]\r\n])+)\]:[ \t]*(.*)$/;

// 校验 CommonMark §4.7 link destination + 可选单个 title（"..." / '...' / (...)）+ 行尾空白。
function isValidLinkDestinationAndTitle(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return false;

  const len = s.length;
  let i = 0;

  // 1. 解析 destination：<...> 尖括号形式，或无空白/控制字符且括号平衡的单 token
  if (s[i] === '<') {
    i += 1;
    let closed = false;
    while (i < len) {
      const ch = s[i];
      if (ch === '\\' && i + 1 < len && ASCII_PUNCT.has(s[i + 1])) {
        i += 2;
        continue;
      }
      if (ch === '<' || ch === '\r' || ch === '\n') return false;
      if (ch === '>') {
        i += 1;
        closed = true;
        break;
      }
      i += 1;
    }
    if (!closed) return false;
  } else {
    let parenDepth = 0;
    const start = i;
    while (i < len) {
      const ch = s[i];
      const code = ch.charCodeAt(0);
      if (ch === ' ' || ch === '\t') break;
      if (code <= 0x1f || code === 0x7f) return false;
      if (ch === '\\' && i + 1 < len && ASCII_PUNCT.has(s[i + 1])) {
        i += 2;
        continue;
      }
      if (ch === '(') {
        parenDepth += 1;
        if (parenDepth > 32) return false;
      } else if (ch === ')') {
        parenDepth -= 1;
        if (parenDepth < 0) return false;
      }
      i += 1;
    }
    if (i === start || parenDepth !== 0) return false;
  }

  // 2. destination 后若已到行尾则直接合法
  if (i >= len) return true;

  // 3. 若有后续内容，destination 与 title 之间必须存在至少 1 个空白字符
  if (s[i] !== ' ' && s[i] !== '\t') return false;
  while (i < len && (s[i] === ' ' || s[i] === '\t')) i += 1;
  if (i >= len) return true;

  // 4. 校验可选单个 title（"..." / '...' / (...)），之后只允许行尾空白
  const openDelim = s[i];
  let closeDelim = '';
  if (openDelim === '"' || openDelim === "'") closeDelim = openDelim;
  else if (openDelim === '(') closeDelim = ')';
  else return false;

  i += 1;
  let titleClosed = false;
  while (i < len) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < len && ASCII_PUNCT.has(s[i + 1])) {
      i += 2;
      continue;
    }
    if (openDelim === '(' && ch === '(') return false;
    if (ch === closeDelim) {
      i += 1;
      titleClosed = true;
      break;
    }
    i += 1;
  }
  if (!titleClosed) return false;

  while (i < len && (s[i] === ' ' || s[i] === '\t')) i += 1;
  return i === len;
}

// 判断是否为合法 CommonMark §4.7 链接引用定义，返回归一化标签（支持同行及下一行 destination）。
function matchLinkRefDefinition(lines, idx) {
  const match = lines[idx].match(LINK_REF_DEF_LINE_RE);
  if (!match) return null;
  const label = normalizeRefLabel(match[1]);
  if (!label) return null;
  const rest = match[2].trim();
  if (rest) {
    return isValidLinkDestinationAndTitle(rest)
      ? { label, consumedNextLine: false }
      : null;
  }
  // 允许 destination 位于紧随其后的下一非空行，同样执行完整 CommonMark §4.7 校验
  if (idx + 1 < lines.length && !BLANK_LINE_RE.test(lines[idx + 1])) {
    const nextLine = lines[idx + 1];
    if (
      !SETEXT_UNDERLINE_RE.test(nextLine)
      && !ATX_HEADING_RE.test(nextLine)
      && isValidLinkDestinationAndTitle(nextLine)
    ) {
      return { label, consumedNextLine: true };
    }
  }
  return null;
}

// 预扫描文档中的链接引用定义 `[label]: url`，跳过围栏/数学块/HTML 块/缩进代码块与段落内部行。
function collectLinkRefDefinitions(lines) {
  const refLabels = new Set();
  const skipBlock = createBlockSkipper();
  let inParagraph = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (skipBlock(line, inParagraph)) {
      inParagraph = false;
      continue;
    }
    if (BLANK_LINE_RE.test(line)) {
      inParagraph = false;
      continue;
    }
    if (ATX_HEADING_RE.test(line) || THEMATIC_BREAK_RE.test(line)) {
      inParagraph = false;
      continue;
    }
    if (!inParagraph) {
      if (INDENTED_CODE_RE.test(line)) continue;
      // 去掉行首引用/列表前缀后仍可识别顶层定义（此处主路径覆盖文档级顶层定义）
      const def = matchLinkRefDefinition(lines, i);
      if (def) {
        refLabels.add(def.label);
        if (def.consumedNextLine) i += 1;
        continue;
      }
      if (BLOCKQUOTE_RE.test(line) || LIST_ITEM_RE.test(line)) {
        continue;
      }
      inParagraph = true;
    } else if (SETEXT_UNDERLINE_RE.test(line)) {
      inParagraph = false;
    }
  }

  return refLabels;
}

/**
 * 提取 Markdown 顶层目录大纲（ATX H1–H4 与 Setext H1–H2，忽略 H5–H6）。
 * 完整跳过反引号/波浪线围栏代码块、块级数学 $$...$$、CommonMark HTML 块（Type 1–7）与缩进代码块。
 * 仅对文档中已定义的合法链接引用标签执行引用剥离，未定义的 [a][b] 原样保留。
 * 返回 [{ id, level, text, rawLine, line }]。
 */
export function extractMarkdownToc(markdownText) {
  if (typeof markdownText !== 'string' || !markdownText) return [];

  const lines = markdownText.split(/\r\n|\n|\r/);
  const refLabels = collectLinkRefDefinitions(lines);
  const inlineOpts = refLabels.size > 0 ? { refLabels } : {};
  const skipBlock = createBlockSkipper();
  const nextSlug = createSlugger();
  const items = [];

  let inNonParaBlock = false;
  let paraLines = [];
  let paraStartLine = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    // 1. 围栏代码块 / 块级数学 $$ / HTML 块（Type 1–7）统一跳过
    if (skipBlock(line, paraLines.length > 0)) {
      paraLines = [];
      inNonParaBlock = false;
      continue;
    }

    // 2. 空行：结束段落与列表/引用/表格上下文
    if (BLANK_LINE_RE.test(line)) {
      paraLines = [];
      inNonParaBlock = false;
      continue;
    }

    // 3. Setext 下划线（=== 为 H1，--- 为 H2；要求前面紧接非空普通段落）
    if (paraLines.length > 0) {
      const setextMatch = line.match(SETEXT_UNDERLINE_RE);
      if (setextMatch) {
        const level = setextMatch[1][0] === '=' ? 1 : 2;
        const rawContent = paraLines.map((l) => l.trim()).join(' ');
        const text = stripInlineMarkdown(rawContent, inlineOpts);
        if (text) {
          items.push({
            id: nextSlug(text),
            level,
            text,
            rawLine: paraLines.join('\n'),
            line: paraStartLine,
          });
        }
        paraLines = [];
        inNonParaBlock = false;
        continue;
      }
    }

    // 4. ATX 标题（H1–H4 录入；H5–H6 忽略；按 CommonMark 规范中断列表/引用/表格与段落）
    const atxMatch = line.match(ATX_HEADING_RE);
    if (atxMatch) {
      paraLines = [];
      inNonParaBlock = false;
      const level = atxMatch[1].length;
      if (level <= 4) {
        const rawContent = stripAtxClosingHashes((atxMatch[2] || '').trim());
        const text = stripInlineMarkdown(rawContent, inlineOpts);
        if (text) {
          items.push({
            id: nextSlug(text),
            level,
            text,
            rawLine: line,
            line: lineNo,
          });
        }
      }
      continue;
    }

    // 5. 水平线：中断任何上下文
    if (THEMATIC_BREAK_RE.test(line)) {
      paraLines = [];
      inNonParaBlock = false;
      continue;
    }

    // 6. 引用块 / 列表项 / GFM 表格体：进入非普通段落上下文，避免其续行后接 `---` 被误判为 Setext
    if (BLOCKQUOTE_RE.test(line)) {
      paraLines = [];
      inNonParaBlock = true;
      continue;
    }
    if (paraLines.length === 0 && LIST_ITEM_RE.test(line)) {
      inNonParaBlock = true;
      continue;
    }
    if (paraLines.length > 0 && /^[ ]{0,3}(?:[-+*]|1[.)])(?:[ \t]+|$)/.test(line)) {
      paraLines = [];
      inNonParaBlock = true;
      continue;
    }
    if (paraLines.length === 1 && GFM_TABLE_SEP_RE.test(line)) {
      paraLines = [];
      inNonParaBlock = true;
      continue;
    }
    if (inNonParaBlock) {
      continue;
    }

    // 7. 缩进代码块与链接引用定义（非段落续行时，不可作为 Setext 标题段落）
    if (paraLines.length === 0) {
      if (INDENTED_CODE_RE.test(line)) continue;
      const def = matchLinkRefDefinition(lines, i);
      if (def) {
        if (def.consumedNextLine) i += 1;
        continue;
      }
    }

    // 8. 普通段落行（累积以便识别后续 Setext 下划线）
    if (paraLines.length === 0) paraStartLine = lineNo;
    paraLines.push(line);
  }

  return items;
}

function readEffectiveZoom(el) {
  const doc = el?.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const root = doc?.documentElement;
  const view = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  if (!root || !view || typeof view.getComputedStyle !== 'function') return 1;
  const raw = view.getComputedStyle(root).getPropertyValue('--ui-zoom').trim();
  const z = Number.parseFloat(raw);
  return Number.isFinite(z) && z > 0 ? z : 1;
}

/**
 * 计算元素 el 相对于滚动容器 scrollContainer 内容顶部的布局像素偏移量。
 * 优先沿 offsetParent 链累加 offsetTop 至 scrollContainer（零强制回流、免疫表格/KaTeX 等中间
 * position: relative 祖先误差及 --ui-zoom 缩放差异）；若中途脱离 scrollContainer 子树或无法到达，
 * 优雅回落至 getBoundingClientRect() 差值并按 --ui-zoom 折算回布局像素。
 */
export function relativeOffsetTop(el, scrollContainer) {
  if (!el || !scrollContainer) return 0;
  if (el === scrollContainer) return 0;

  let top = 0;
  let cur = el;
  let reached = false;
  let steps = 0;
  const hasContains = typeof scrollContainer.contains === 'function';

  while (cur && cur !== scrollContainer && steps < 64) {
    top += Number.isFinite(cur.offsetTop) ? cur.offsetTop : 0;
    const parent = cur.offsetParent;
    if (!parent) break;
    if (parent === scrollContainer) {
      reached = true;
      break;
    }
    if (hasContains && !scrollContainer.contains(parent)) {
      break;
    }
    if (Number.isFinite(parent.clientTop)) {
      top += parent.clientTop;
    }
    if (Number.isFinite(parent.scrollTop)) {
      top -= parent.scrollTop;
    }
    cur = parent;
    steps += 1;
  }

  if (reached) return top;

  if (
    typeof el.getBoundingClientRect === 'function'
    && typeof scrollContainer.getBoundingClientRect === 'function'
  ) {
    const elRect = el.getBoundingClientRect();
    const containerRect = scrollContainer.getBoundingClientRect();
    const zoom = readEffectiveZoom(scrollContainer);
    const scrollTop = Number.isFinite(scrollContainer.scrollTop) ? scrollContainer.scrollTop : 0;
    const clientTop = Number.isFinite(scrollContainer.clientTop) ? scrollContainer.clientTop : 0;
    return (elRect.top - containerRect.top) / zoom + scrollTop - clientTop;
  }

  return top;
}

/**
 * O(log N) 二分查找当前滚动位置应高亮的目录标题 id（零 DOM 访问）。
 * offsets 须按 top 升序排列：[{ id, top }]。
 * - scrollTop === -Infinity 返回首项 id；+Infinity 返回末项 id；仅 NaN/非数字回落 0；
 * - 常规值返回最后一个满足 item.top <= scrollTop + activationOffset 的 id；
 * - 尚未滚至首标题时返回首项 id；空列表返回 null。
 */
export function findActiveTocId(offsets, scrollTop, activationOffset = 24) {
  if (!Array.isArray(offsets) || offsets.length === 0) return null;
  if (scrollTop === -Infinity) return offsets[0]?.id ?? null;
  if (scrollTop === Infinity) return offsets[offsets.length - 1]?.id ?? null;

  const st = typeof scrollTop === 'number' && !Number.isNaN(scrollTop) ? scrollTop : 0;
  const offset = Number.isFinite(activationOffset) ? activationOffset : 24;
  const threshold = st + offset;

  if (threshold < offsets[0].top) {
    return offsets[0]?.id ?? null;
  }

  let lo = 0;
  let hi = offsets.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid].top <= threshold) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return offsets[best]?.id ?? null;
}
