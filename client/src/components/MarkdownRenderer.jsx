import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  containsMathSyntax,
  getLoadedMarkdownMath,
  loadMarkdownMath,
  normalizeLatexDelimiters,
  subscribeMarkdownMath,
} from '../utils/markdownMathLoader.js';
import { preprocessImages } from '../utils/markdownImages.js';
import { preprocessChatInlineMedia } from '../utils/chatInlineMedia.js';
import { createRehypeTocPlugin } from '../utils/markdownToc.js';
import { ArtifactPreview, isPreviewable } from './ArtifactPreview.jsx';
import { CodeBlock } from './CodeBlock.jsx';
import { isGenuiLang } from './GenuiFence.jsx';
import { GenuiFenceGate } from './GenuiFenceGate.jsx';
import { InsideLinkContext, MarkdownLink, TurnFileRefsContext, useChatWorkspace } from './ChatLinkPopover.jsx';
import { ChatInlineMediaContext, MarkdownInlineMedia } from './ChatInlineMedia.jsx';
import { formatShortFileNameWithLine } from '../utils/chatLinks.js';
import {
  MAX_BLOCK_LINK_MATCHES,
  MAX_BLOCK_SCAN_CHARS,
  evaluateFileRefCandidate,
  formatFileLinkHoverTitle,
  scanBareFileRefs,
} from '../utils/chatFileRefs.js';
import {
  CommentableMarkdownBlock,
  InsideCommentableBlockContext,
  MarkdownBlockCommentContext,
  MarkdownBlockOffsetContext,
  MarkdownBlockPlusButton,
  MarkdownInlineCommentCard,
  makeMarkdownBlockId,
  readBlockSnippet,
} from './MarkdownBlockComment.jsx';
import { dockKeyFor } from '../utils/artifactDock.js';

const STREAM_TAIL_DEBOUNCE_MS = 150;
const HAST_EXCLUDED_TAGS = new Set(['a', 'code', 'pre', 'img', 'svg', 'math', 'script', 'style']);
const HAST_OUTER_BLOCK_TAGS = new Set(['p', 'li', 'blockquote', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

function encodeRelPathForLink(relPath, startLine, endLine) {
  const encodedPath = String(relPath || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  if (Number.isInteger(startLine) && startLine >= 1) {
    if (Number.isInteger(endLine) && endLine > startLine) {
      return `${encodedPath}#L${startLine}-L${endLine}`;
    }
    return `${encodedPath}#L${startLine}`;
  }
  return encodedPath;
}

function isExcludedHastElement(node) {
  if (!node || node.type !== 'element') return false;
  if (HAST_EXCLUDED_TAGS.has(node.tagName)) return true;
  const cls = node.properties?.className;
  if (Array.isArray(cls)) {
    return cls.some((c) => c === 'katex' || c === 'katex-display');
  }
  if (typeof cls === 'string') {
    return /\bkatex(?:-display)?\b/.test(cls);
  }
  return false;
}

/**
 * 精确末端偏移流式尾叶查找：
 * - 仅跳过 remark-rehype 在 blockquote/ul/ol 末尾合成的「无 position 且仅含空白」的虚拟文本节点；
 * - 绝不跳过任何带有 position 的真实元素或文本节点；
 * - 仅当唯一最终真实叶节点为非排除子树内的 text 节点且 `node.position?.end?.offset === text.length` 时返回该叶子。
 */
function findUniqueStreamTailLeaf(tree, textLength) {
  if (!tree || !Array.isArray(tree.children) || tree.children.length === 0) return null;
  let cur = tree;
  let inExcluded = false;
  while (cur && Array.isArray(cur.children) && cur.children.length > 0) {
    let idx = cur.children.length - 1;
    while (idx >= 0) {
      const candidate = cur.children[idx];
      const isSyntheticWhitespace = Boolean(
        candidate
        && candidate.type === 'text'
        && !candidate.position
        && typeof candidate.value === 'string'
        && /^\s*$/.test(candidate.value),
      );
      if (isSyntheticWhitespace) {
        idx -= 1;
        continue;
      }
      break;
    }
    if (idx < 0) return null;
    cur = cur.children[idx];
    if (cur && cur.type === 'element' && isExcludedHastElement(cur)) {
      inExcluded = true;
    }
  }
  if (!cur || cur.type !== 'text' || inExcluded) return null;
  const endOffset = cur.position?.end?.offset;
  if (typeof endOffset === 'number' && endOffset === textLength) {
    return cur;
  }
  return null;
}

/**
 * r354 M2: 纯函数 HAST 裸文件引用预分配插件（置于 rehypeKatex 之后）：
 * 1. 整棵排除子树（a/code/pre/img/svg/math/.katex）绝对免疫，杜绝嵌套 <a>；
 * 2. 以最外层块级容器（p/li/blockquote/td/th/h1..h6，内层嵌套块共享外层上限）为唯一计量单元：
 *    - Pass 1 汇总非排除子树文本累计字符数 > 16,384 → 整块保持纯文本；
 *    - Pass 2 单趟局部剩余额度 remaining = 64 按文档顺序预分配不可变节点，渲染期纯读取零变更；
 * 3. 精确末端偏移流式标记仅打在唯一最终文本叶子的末尾未闭合候选上。
 */
export function createRehypeAnnotateBareFileRefs({
  text = '',
  workspaceRoot = '',
  workspaceIndex = null,
  turnTouchedFiles = null,
  isRestricted = true,
  isStreaming = false,
} = {}) {
  return function rehypeAnnotateBareFileRefs() {
    return (tree) => {
      if (!tree || isRestricted || !workspaceRoot || !text) return;

      const streamTailLeaf = isStreaming ? findUniqueStreamTailLeaf(tree, text.length) : null;
      const scanCtx = {
        workspaceRoot,
        indexEntry: workspaceIndex,
        turnTouchedFiles,
        isRestricted,
      };

      const collectNonExcludedTextLeaves = (node, outLeaves) => {
        if (!node || !Array.isArray(node.children)) return 0;
        let totalChars = 0;
        for (let i = 0; i < node.children.length; i += 1) {
          const child = node.children[i];
          if (!child) continue;
          if (child.type === 'text') {
            const val = typeof child.value === 'string' ? child.value : '';
            if (val.length > 0) {
              totalChars += val.length;
              outLeaves.push({ parent: node, leaf: child });
            }
          } else if (child.type === 'element' && !isExcludedHastElement(child)) {
            totalChars += collectNonExcludedTextLeaves(child, outLeaves);
          }
        }
        return totalChars;
      };

      const processOuterBlock = (blockNode) => {
        const leaves = [];
        const totalChars = collectNonExcludedTextLeaves(blockNode, leaves);
        if (totalChars === 0 || totalChars > MAX_BLOCK_SCAN_CHARS) return;

        let remaining = MAX_BLOCK_LINK_MATCHES;
        const replacementsByParent = new Map();

        for (let k = 0; k < leaves.length; k += 1) {
          if (remaining <= 0) break;
          const { parent, leaf } = leaves[k];
          const res = scanBareFileRefs(leaf.value, scanCtx, { maxMatches: remaining });
          if (res.matchCount <= 0) continue;

          remaining -= res.matchCount;
          const isTailLeaf = leaf === streamTailLeaf;
          const replacementNodes = res.segments.map((seg) => {
            if (seg.kind === 'text') {
              return { type: 'text', value: seg.text };
            }
            const tailUnclosed = Boolean(isTailLeaf && seg.isTrailingUnclosed);
            return {
              type: 'element',
              tagName: 'span',
              properties: {
                'data-cgui-bare-file': '1',
                'data-raw-text': seg.rawText,
                'data-rel-path': seg.relPath,
                'data-start-line': seg.startLine != null ? String(seg.startLine) : '',
                'data-end-line': seg.endLine != null ? String(seg.endLine) : '',
                'data-stream-tail-unclosed': tailUnclosed ? '1' : '',
              },
              children: [],
            };
          });

          let mapForParent = replacementsByParent.get(parent);
          if (!mapForParent) {
            mapForParent = new Map();
            replacementsByParent.set(parent, mapForParent);
          }
          mapForParent.set(leaf, replacementNodes);
        }

        for (const [parent, leafMap] of replacementsByParent.entries()) {
          const nextChildren = [];
          for (const ch of parent.children) {
            const repl = leafMap.get(ch);
            if (repl) {
              for (const n of repl) nextChildren.push(n);
            } else {
              nextChildren.push(ch);
            }
          }
          parent.children = nextChildren;
        }
      };

      const walk = (node, inExcluded) => {
        if (!node || !Array.isArray(node.children)) return;
        for (let i = 0; i < node.children.length; i += 1) {
          const child = node.children[i];
          if (!child || child.type !== 'element') continue;
          const excludedHere = inExcluded || isExcludedHastElement(child);
          if (excludedHere) continue;
          if (HAST_OUTER_BLOCK_TAGS.has(child.tagName)) {
            processOuterBlock(child);
          } else {
            walk(child, false);
          }
        }
      };

      walk(tree, false);
    };
  };
}

/**
 * 裸路径预分配节点纯渲染组件（渲染期零共享状态修改，流式末端未闭合候选仅本地 150ms 防抖）。
 */
function BareFileRefNode(props) {
  const insideLink = useContext(InsideLinkContext);
  const workspace = useChatWorkspace();
  const rawText = props['data-raw-text'] || '';
  const relPath = props['data-rel-path'] || '';
  const sStr = props['data-start-line'] || '';
  const eStr = props['data-end-line'] || '';
  const streamTailUnclosed = props['data-stream-tail-unclosed'] === '1';

  const [settledRaw, setSettledRaw] = useState('');
  useEffect(() => {
    if (!streamTailUnclosed) return undefined;
    const timer = setTimeout(() => {
      setSettledRaw(rawText);
    }, STREAM_TAIL_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [streamTailUnclosed, rawText]);

  const isSettled = !streamTailUnclosed || settledRaw === rawText;
  if (insideLink || workspace?.isRestricted !== false || !relPath || !isSettled) {
    return rawText;
  }

  const startLine = sStr ? Number(sStr) : null;
  const endLine = eStr ? Number(eStr) : null;
  const href = encodeRelPathForLink(relPath, startLine, endLine);
  const hoverTitle = formatFileLinkHoverTitle(relPath, startLine, endLine);
  const shortLabel = formatShortFileNameWithLine(relPath, startLine, endLine) || rawText;

  return (
    <MarkdownLink
      href={href}
      titleOverride={hoverTitle}
      foldedLabel={shortLabel}
      isBareFileRef
    >
      {shortLabel}
    </MarkdownLink>
  );
}

function InlineCodeGate({ children, codeProps }) {
  const insideLink = useContext(InsideLinkContext);
  const workspace = useChatWorkspace();
  const turnTouchedFiles = useContext(TurnFileRefsContext);

  const workspaceRoot = workspace?.workspaceRoot || '';
  const isRestricted = workspace?.isRestricted !== false;
  if (!insideLink && !isRestricted && workspaceRoot) {
    const rawStr = typeof children === 'string'
      ? children
      : (Array.isArray(children) && children.every((c) => typeof c === 'string') ? children.join('') : '');
    if (rawStr) {
      const res = evaluateFileRefCandidate(rawStr, {
        workspaceRoot,
        indexEntry: workspace?.workspaceIndex || null,
        turnTouchedFiles,
        isRestricted,
        entryKind: 'code',
      });
      if (res.accepted) {
        const href = encodeRelPathForLink(res.relPath, res.startLine, res.endLine);
        const hoverTitle = formatFileLinkHoverTitle(res.relPath, res.startLine, res.endLine);
        const shortLabel = formatShortFileNameWithLine(res.relPath, res.startLine, res.endLine) || rawStr;
        return (
          <MarkdownLink
            href={href}
            titleOverride={hoverTitle}
            foldedLabel={shortLabel}
            className="cgui-code-file-link"
            isCodeFileRef
          >
            {shortLabel}
          </MarkdownLink>
        );
      }
    }
  }

  return (
    <code className="md-inline-code font-mono" {...codeProps}>
      {children}
    </code>
  );
}

// 围栏代码渲染。抽成函数以便注入 dockKeyPrefix(#3 稳定停靠身份的前缀);node 由
// react-markdown 透传(passNode),node.position.start.offset 是本块在源文本中的起始偏移。
function renderCode({ children, className, node, dockKeyPrefix, isStreaming, baseOffset = 0, ...props }) {
  // children 空值守卫:围栏刚开头(```lang 已到、正文一个字都还没到)时 react-markdown 给的
  // children 是 undefined,String(undefined) 会把字面量 "undefined" 当代码显示出来。
  // 这是既有瑕疵(今天任何语言的围栏在流式首帧都会闪一下),修在这个共用点一次覆盖所有语言。
  const codeStr = children == null ? '' : String(children).replace(/\n$/, '');
  // 块级判定:有 language-xxx 类名(带语言的围栏),或内容含换行。
  // 行内代码按 markdown 定义恒为单行,故"含换行"必是围栏代码块 —— 这一条专门兜住
  // **没标语言的围栏块**(纯 ``` ),否则它无 language- 类名会被误当行内,多行被压成
  // 一段"段落式"橙色等宽文字(用户截图的根因)。
  const isBlock = className?.includes('language-') || codeStr.includes('\n');
  const lang = className?.replace('language-', '') || '';

  if (isBlock) {
    // genui 围栏拦截(r64):cgui-ui / dsh-ui 两个标记就地渲染成组件。放在 isPreviewable
    // 之前只是顺序上的明确 —— 这两个标记不在可预览集合里,html/svg/mermaid 的既有预览
    // 行为一字不变(INTERFACE §1.1 并存要求)。
    // isStreaming 由调用点透传(TurnBubble 的 isLive/isLiveStream),不传即已定稿。
    // 经 GenuiFenceGate 而不是直接 GenuiFence:设置里的渲染开关关掉时退回普通代码块(§4.1)。
    if (isGenuiLang(lang)) return <GenuiFenceGate raw={codeStr} lang={lang} settled={!isStreaming} />;
    // html/svg/mermaid 代码块给「代码/预览」切换;其余语言走普通代码块。
    if (isPreviewable(lang)) {
      const rawOffset = node?.position?.start?.offset;
      const effectiveOffset = Number.isInteger(rawOffset) && Number.isInteger(baseOffset) ? rawOffset + baseOffset : rawOffset;
      const dockKey = dockKeyFor(dockKeyPrefix, effectiveOffset);
      return <ArtifactPreview lang={lang} code={codeStr} dockKey={dockKey} />;
    }
    return (
      <CommentableMarkdownBlock tagName="pre" node={node}>
        <CodeBlock lang={lang} code={codeStr} />
      </CommentableMarkdownBlock>
    );
  }

  return <InlineCodeGate codeProps={props}>{children}</InlineCodeGate>;
}

const DEFAULT_REMARK_PLUGINS = [remarkGfm];
const EMPTY_REHYPE_PLUGINS = [];

function MdListItem({ children, node }) {
  const ctx = useContext(MarkdownBlockCommentContext);
  const inside = useContext(InsideCommentableBlockContext);
  const baseOffset = useContext(MarkdownBlockOffsetContext);
  const liRef = React.useRef(null);
  if (!ctx?.enabled || inside) {
    return <li className="leading-relaxed">{children}</li>;
  }
  const blockId = makeMarkdownBlockId('li', node, baseOffset);
  const isActive = ctx.activeBlockId === blockId;
  const isHovered = ctx.hoveredBlockId === blockId;
  const isTapped = ctx.tappedBlockId === blockId;
  const isCommented = ctx.commentedBlockIds?.has(blockId);
  const showBtn = isHovered || isTapped || isActive;
  const blockInfo = () => ({ blockId, tagName: 'li', snippet: readBlockSnippet(liRef.current) });

  return (
    <li
      ref={liRef}
      data-md-block-id={blockId}
      data-commented={isCommented ? '1' : undefined}
      onMouseEnter={() => ctx.setHoveredBlock(blockInfo())}
      onMouseLeave={() => ctx.setHoveredBlock((cur) => (cur?.blockId === blockId ? null : cur))}
      onClick={(e) => {
        const t = String(e.target?.tagName || '').toLowerCase();
        if (t === 'a' || t === 'button' || t === 'input' || t === 'textarea') return;
        const sel = window.getSelection?.();
        if (sel && sel.toString().trim().length > 0) return;
        ctx.setTappedBlockId((cur) => (cur === blockId ? null : blockId));
      }}
      className={`leading-relaxed relative pr-8 max-md:pr-6 rounded-lg transition-colors ${
        isActive
          ? 'bg-accent/[0.08] ring-1 ring-accent/25 px-1.5 -mx-1.5'
          : isCommented
            ? 'bg-accent/[0.05] ring-1 ring-accent/15 px-1.5 -mx-1.5'
            : ''
      }`}
    >
      <InsideCommentableBlockContext.Provider value={true}>
        {children}
      </InsideCommentableBlockContext.Provider>
      <MarkdownBlockPlusButton visible={showBtn} onClick={() => ctx.openBlock(blockInfo())} />
      {isActive && (
        <MarkdownInlineCommentCard
          blockLabel="列表项"
          snippet={ctx.activeBlockSnippet || readBlockSnippet(liRef.current)}
          onSubmit={(text) => ctx.submitComment(
            { blockId, tagName: 'li', snippet: ctx.activeBlockSnippet || readBlockSnippet(liRef.current) },
            text,
          )}
          onCancel={ctx.closeBlock}
        />
      )}
    </li>
  );
}

const markdownComponents = {
  // ── Headings ──────────────────────────────────────────────────
  // 未启用 headingIdPrefix 时 rehypeTocAnchors 不挂载，id / data-toc-id 均为 undefined，
  // React 不输出空属性，保证聊天区既有渲染 0 字节变化。
  h1: ({ children, id, 'data-toc-id': tocId, node }) => (
    <CommentableMarkdownBlock tagName="h1" node={node}>
      <h1 id={id} data-toc-id={tocId} className="text-[1.5em] font-display font-semibold text-ink mt-6 mb-3 pb-2 border-b border-canvas-deep">
        {children}
      </h1>
    </CommentableMarkdownBlock>
  ),
  h2: ({ children, id, 'data-toc-id': tocId, node }) => (
    <CommentableMarkdownBlock tagName="h2" node={node}>
      <h2 id={id} data-toc-id={tocId} className="text-[1.3em] font-display font-semibold text-ink mt-5 mb-2.5 pb-1.5 border-b border-canvas-deep/60">
        {children}
      </h2>
    </CommentableMarkdownBlock>
  ),
  h3: ({ children, id, 'data-toc-id': tocId, node }) => (
    <CommentableMarkdownBlock tagName="h3" node={node}>
      <h3 id={id} data-toc-id={tocId} className="text-[1.12em] font-display font-medium text-ink-soft mt-4 mb-2">
        {children}
      </h3>
    </CommentableMarkdownBlock>
  ),
  h4: ({ children, id, 'data-toc-id': tocId, node }) => (
    <CommentableMarkdownBlock tagName="h4" node={node}>
      <h4 id={id} data-toc-id={tocId} className="text-[1em] font-display font-medium text-ink-soft mt-3 mb-1.5">
        {children}
      </h4>
    </CommentableMarkdownBlock>
  ),
  h5: ({ children, node }) => (
    <CommentableMarkdownBlock tagName="h5" node={node}>
      <h5 className="text-[0.92em] font-display font-medium text-ink-muted mt-3 mb-1 uppercase tracking-wide">
        {children}
      </h5>
    </CommentableMarkdownBlock>
  ),
  h6: ({ children, node }) => (
    <CommentableMarkdownBlock tagName="h6" node={node}>
      <h6 className="text-[0.88em] font-display font-medium text-ink-faint mt-3 mb-1 uppercase tracking-wide">
        {children}
      </h6>
    </CommentableMarkdownBlock>
  ),

  // ── Code ──────────────────────────────────────────────────────
  // 无 dockKeyPrefix 版(默认);MarkdownRenderer 有前缀时在 useMemo 里覆盖注入。
  code: (props) => renderCode(props),

  // ── Pre (handled by code block above) ─────────────────────────
  pre: ({ children }) => <>{children}</>,

  // ── Paragraph ─────────────────────────────────────────────────
  p: ({ children, node }) => (
    <CommentableMarkdownBlock tagName="p" node={node}>
      <p className="my-3 leading-[var(--lh-prose)]">{children}</p>
    </CommentableMarkdownBlock>
  ),

  // ── Blockquote ────────────────────────────────────────────────
  blockquote: ({ children, node }) => (
    <CommentableMarkdownBlock tagName="blockquote" node={node} asTag="blockquote" className="md-quote">
      {children}
    </CommentableMarkdownBlock>
  ),

  // ── Lists ─────────────────────────────────────────────────────
  ul: ({ children }) => (
    <ul className="my-2 ml-1 space-y-1 list-disc list-outside marker:text-ink-faint pl-5">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2 ml-1 space-y-1 list-decimal list-outside marker:text-ink-faint pl-5">
      {children}
    </ol>
  ),
  li: ({ children, node }) => (
    <MdListItem node={node}>{children}</MdListItem>
  ),

  // ── Table ─────────────────────────────────────────────────────
  table: ({ children, node }) => (
    <CommentableMarkdownBlock tagName="table" node={node} isTableWrap>
      <div className="md-table-wrap">
        <table className="md-table">{children}</table>
      </div>
    </CommentableMarkdownBlock>
  ),
  thead: ({ children }) => (
    <thead>{children}</thead>
  ),
  th: ({ children }) => (
    <th className="md-th">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="md-td">
      {children}
    </td>
  ),

  // ── Horizontal rule ───────────────────────────────────────────
  hr: () => (
    <hr className="border-none border-t border-canvas-deep my-5" />
  ),

  // ── Links ─────────────────────────────────────────────────────
  // r339: 统一经 MarkdownLink 执行协议白名单分类、本地文件无底原生微标及网页三态路由。
  a: ({ href, children }) => <MarkdownLink href={href}>{children}</MarkdownLink>,

  // ── Strong / Em / Span (r354 M2 bare file ref dispatch) ───────
  strong: ({ children }) => (
    <strong className="font-semibold text-ink">{children}</strong>
  ),
  em: ({ children }) => (
    <em className="italic text-ink-soft">{children}</em>
  ),
  span: ({ node: _node, ...props }) => {
    if (props['data-cgui-bare-file'] === '1') {
      return <BareFileRefNode {...props} />;
    }
    return <span {...props} />;
  },
};



// r388: 流式正文增量解析 —— 按「空行分隔的顶层块」切分，已完成块只解析一次并缓存 React 元素，
// 每帧只解析仍在增长的尾块；整段累计正文的逐帧重解析（O(n²)）变为每帧 O(新增块)。
// 语义与整段解析一致的前提：块边界只取围栏代码块之外的顶层空行，且下一非空行不是缩进/列表/引用续行；
// 含有跨块语义的数学块($$)或链接引用定义时回退到整段解析。流式结束(isStreaming=false)仍走整段解析。
export function splitStableStreamBlocks(text) {
  if (!text) return { blocks: [], blockOffsets: [], tail: '', tailOffset: 0 };
  // 线性无回溯判定是否存在链接引用定义行（含嵌套在引用块 `>` 或列表项 `-`/`*`/`+`/`1.`/`1)` 内的 `[label]:`）。
  function hasLinkRefDefLine(src) {
    if (!src.includes(']:')) return false;
    const srcLen = src.length;
    let lineStart = 0;
    while (lineStart < srcLen) {
      let lineEnd = src.indexOf('\n', lineStart);
      if (lineEnd === -1) lineEnd = srcLen;

      let i = lineStart;
      while (i < lineEnd && (src.charCodeAt(i) === 32 || src.charCodeAt(i) === 9)) i += 1;

      while (i < lineEnd) {
        const c = src.charCodeAt(i);
        if (c === 62) { // '>' followed by [ \t]*
          i += 1;
          while (i < lineEnd && (src.charCodeAt(i) === 32 || src.charCodeAt(i) === 9)) i += 1;
          continue;
        }
        if (c === 45 || c === 42 || c === 43) { // '-', '*', '+' followed by [ \t]+
          let j = i + 1;
          while (j < lineEnd && (src.charCodeAt(j) === 32 || src.charCodeAt(j) === 9)) j += 1;
          if (j > i + 1) {
            i = j;
            continue;
          }
          break;
        }
        if (c >= 48 && c <= 57) { // \d{1,9}[.)][ \t]+
          let j = i;
          while (j < lineEnd && j - i < 9 && src.charCodeAt(j) >= 48 && src.charCodeAt(j) <= 57) j += 1;
          if (j < lineEnd && (src.charCodeAt(j) === 46 || src.charCodeAt(j) === 41)) {
            let k = j + 1;
            while (k < lineEnd && (src.charCodeAt(k) === 32 || src.charCodeAt(k) === 9)) k += 1;
            if (k > j + 1) {
              i = k;
              continue;
            }
          }
          break;
        }
        break;
      }

      if (i < lineEnd && src.charCodeAt(i) === 91) { // '['
        for (let j = i + 1; j < lineEnd; j += 1) {
          if (src.charCodeAt(j) === 93) { // ']'
            if (j > i + 1 && j + 1 < lineEnd && src.charCodeAt(j + 1) === 58) { // ']:'
              return true;
            }
            break;
          }
        }
      }

      lineStart = lineEnd + 1;
    }
    return false;
  }
  // HTML 块类型 1–5（<pre>/<script>/<style>/<textarea>、<!-- -->、<? ?>、<!>、<![CDATA[]]>）可跨空行；
  // 行首出现这些标记时保守回退整段解析，避免把同一 HTML 块从空行处切开。
  const htmlBlockStart = /^ {0,3}(?:<(?:pre|script|style|textarea)(?:[\s>]|$)|<!--|<\?|<![A-Z]|<!\[CDATA\[)/im;
  // 链接引用定义可嵌在引用块/列表项里（`> [a]: url`、`- [a]: url`）：逐层剥掉行首引用/列表标记后仍以 `[label]:` 开头即回退。
  if (text.includes('$$') || text.includes('\\[') || hasLinkRefDefLine(text) || htmlBlockStart.test(text)) {
    return { blocks: [], blockOffsets: [], tail: text, tailOffset: 0 };
  }
  const blocks = [];
  const blockOffsets = [];
  let fenceChar = '';
  let fenceLen = 0;
  let blockStart = 0;
  let lastContentEnd = 0;
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = len;
    const line = text.slice(pos, nl);
    const lineEnd = nl < len ? nl + 1 : len;
    if (fenceLen > 0) {
      const m = line.match(/^ {0,3}(\x60{3,}|~{3,})[ \t]*\r?$/);
      if (m && m[1][0] === fenceChar && m[1].length >= fenceLen) { fenceLen = 0; fenceChar = ''; }
    } else {
      // CommonMark §4.5: 反引号开围栏的 info string 不得再包含反引号（行首三反引号行内代码并非围栏）。
      const m = line.match(/^ {0,3}(?:(\x60{3,})[^\x60\r]*|(~{3,})[^\r]*)\r?$/);
      if (m) { const mk = m[1] || m[2]; fenceChar = mk[0]; fenceLen = mk.length; }
    }
    if (line.trim() === '' && fenceLen === 0) {
      if (lastContentEnd > blockStart) {
        let nextPos = lineEnd;
        let nextLine = null;
        let nextLineTerminated = false;
        while (nextPos < len) {
          let nl2 = text.indexOf('\n', nextPos);
          const hasNl = nl2 !== -1;
          if (!hasNl) nl2 = len;
          const l2 = text.slice(nextPos, nl2);
          if (l2.trim() !== '') { nextLine = l2; nextLineTerminated = hasNl; break; }
          nextPos = hasNl ? nl2 + 1 : len;
        }
        if (nextLine !== null) {
          const isContinuation = /^(?: {2,}|\t| {0,3}(?:[-*+][ \t]|\d{1,9}[.)][ \t]|>))/.test(nextLine);
          const isPendingContinuationPrefix = !nextLineTerminated && /^(?: +| {0,3}(?:[-*+]|\d{1,9}[.)]?))\r?$/.test(nextLine);
          if (!isContinuation && !isPendingContinuationPrefix) {
            let s = blockStart;
            while (s < lastContentEnd) {
              const nlB = text.indexOf('\n', s);
              const endB = nlB === -1 || nlB >= lastContentEnd ? lastContentEnd : nlB + 1;
              if (/^[ \t]*\r?\n$/.test(text.slice(s, endB))) s = endB;
              else break;
            }
            let e = lastContentEnd;
            while (e > s && /\s/.test(text[e - 1])) e -= 1;
            if (e > s) {
              blocks.push(text.slice(s, e));
              blockOffsets.push(s);
            }
            blockStart = lastContentEnd;
            lastContentEnd = 0;
          }
        }
      }
    } else if (line.trim() !== '') {
      lastContentEnd = lineEnd;
    }
    pos = lineEnd;
  }
  const rawTail = text.slice(blockStart);
  const mLead = rawTail.match(/^(?:[ \t]*\r?\n)+/);
  const tailOffset = blockStart + (mLead ? mLead[0].length : 0);
  const tail = text.slice(tailOffset);
  return { blocks, blockOffsets, tail, tailOffset: tail ? tailOffset : text.length };
}

function buildRehypePluginsFor({ text, normalizedHeadingPrefix, workspaceRoot, workspaceIndex, turnTouchedFiles, isRestricted, isStreaming, rehypeKatexPlugin }) {
  const canScanBare = !isRestricted && Boolean(workspaceRoot);
  if (!normalizedHeadingPrefix && !canScanBare && !rehypeKatexPlugin) {
    return EMPTY_REHYPE_PLUGINS;
  }
  const list = [];
  if (normalizedHeadingPrefix) list.push(createRehypeTocPlugin(normalizedHeadingPrefix));
  if (rehypeKatexPlugin) list.push(rehypeKatexPlugin);
  if (canScanBare) {
    list.push(createRehypeAnnotateBareFileRefs({
      text,
      workspaceRoot,
      workspaceIndex,
      turnTouchedFiles,
      isRestricted,
      isStreaming,
    }));
  }
  return list;
}

// 流式块解析单元：props 稳定时跳过重解析。已完成块以 isStreaming=false 定稿解析，仅尾块按流式处理。
const MarkdownStreamBlock = React.memo(function MarkdownStreamBlock({
  content, basePath, dockKeyPrefix, isStreaming, baseOffset = 0, normalizedHeadingPrefix, workspaceRoot, workspaceIndex, turnTouchedFiles, isRestricted, mathPlugins = null,
}) {
  const components = useMemo(() => ({
    ...markdownComponents,
    code: (props) => renderCode({ ...props, dockKeyPrefix, isStreaming, baseOffset }),
    a: ({ href, children }) => <MarkdownLink href={href} basePath={basePath}>{children}</MarkdownLink>,
    img: ({ src, alt, title, width, height }) => (
      <MarkdownInlineMedia
        src={src}
        alt={alt}
        title={title}
        width={width}
        height={height}
        basePath={basePath}
        isStreaming={isStreaming}
      />
    ),
  }), [basePath, dockKeyPrefix, isStreaming, baseOffset]);
  const blockHasMath = useMemo(() => containsMathSyntax(content), [content]);
  const activeMath = blockHasMath ? mathPlugins : null;
  const renderContent = useMemo(
    () => (activeMath ? normalizeLatexDelimiters(content) : content),
    [activeMath, content],
  );
  const remarkPlugins = useMemo(
    () => (activeMath?.remarkMath ? [remarkGfm, activeMath.remarkMath] : DEFAULT_REMARK_PLUGINS),
    [activeMath],
  );
  const rehypePlugins = useMemo(() => buildRehypePluginsFor({
    text: renderContent,
    normalizedHeadingPrefix,
    workspaceRoot,
    workspaceIndex,
    turnTouchedFiles,
    isRestricted,
    isStreaming,
    rehypeKatexPlugin: activeMath?.rehypeKatex || null,
  }), [renderContent, normalizedHeadingPrefix, workspaceRoot, workspaceIndex, turnTouchedFiles, isRestricted, isStreaming, activeMath]);
  const md = (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={components}
      urlTransform={(u) => u}
    >
      {renderContent}
    </ReactMarkdown>
  );
  return baseOffset > 0
    ? <MarkdownBlockOffsetContext.Provider value={baseOffset}>{md}</MarkdownBlockOffsetContext.Provider>
    : md;
});

// isStreaming:本条消息是否还在流式产出。genui 围栏据此决定要不要做结构补全、要不要
// 报解析失败(PLAN §1.4)。只有会渲染流式正文的调用点需要传(TurnBubble 三处),其余
// 一律不传 = 已定稿。**不查 DOM**:DOM 探测在 React 19 并发渲染下时序不可靠。
//
// r119【记忆化,流式卡顿的根因之一】:props 全是标量(content/basePath/dockKeyPrefix/
// isStreaming),浅比较就够 —— 内容没变就整棵子树跳过,不重解析。
// 为什么必须有:流式正文是**按块**渲染的(CoworkBlocks 里每个 text 块一个 MarkdownRenderer),
// 一轮跑几百块时,每个 delta 触发的重渲会让**所有已完成块**各自重跑一遍 remark/rehype 解析
// —— 每次提交的代价 = 全部历史块的解析之和(12KB 块 ≈ 3ms,250 块 ≈ 750ms,每帧一次)。
// 实测:重负载下主线程被这种"整份重解析"占满,点「停止」/按 Esc 的输入事件要排 6~11 秒
// 才被受理。记忆化之后,一次提交只重解析**正在长的那一块**(几毫秒),其余块元素身份不变、
// 直接跳过(React 对 memo 命中的子树不会进入)。
// 注意:isStreaming 由 true 变 false 时会各重解析一次(定稿格式与流式格式不同),这是有意的。
// 写法用 React.memo(<具名函数表达式>):组件名仍是 MarkdownRenderer(调试/单测的源码守卫都认它)。
export const MarkdownRenderer = React.memo(function MarkdownRenderer({
  content, basePath, dockKeyPrefix, isStreaming = false, headingIdPrefix = '',
}) {
  const chatInlineMedia = useContext(ChatInlineMediaContext);
  const chatMediaEnabled = Boolean(chatInlineMedia?.enabled);
  const workspace = useChatWorkspace();
  const turnTouchedFiles = useContext(TurnFileRefsContext);
  const workspaceRoot = workspace?.workspaceRoot || '';
  const workspaceIndex = workspace?.workspaceIndex || null;
  const isRestricted = workspace?.isRestricted !== false;

  // basePath/dockKeyPrefix 变化时才重建 components,避免每次渲染都生成新组件。
  // dockKeyPrefix 在流式全程稳定(turn.uuid 恒为 'streaming' 哨兵 + 块序号),故不会抖动。
  const components = useMemo(() => ({
    ...markdownComponents,
    // #3 注入 dockKeyPrefix,让可预览代码块拿到稳定停靠身份。
    code: (props) => renderCode({ ...props, dockKeyPrefix, isStreaming }),
    a: ({ href, children }) => <MarkdownLink href={href} basePath={basePath}>{children}</MarkdownLink>,
    img: ({ src, alt, title, width, height }) => (
      <MarkdownInlineMedia
        src={src}
        alt={alt}
        title={title}
        width={width}
        height={height}
        basePath={basePath}
        isStreaming={isStreaming}
      />
    ),
  }), [basePath, dockKeyPrefix, isStreaming]);

  // 聊天气泡与文件预览统一做图片正文预处理(修复前聊天气泡保持原文,用户只看到路径)。
  // isStreaming 透传:流式中末行不转换,防半截 base64 的 img src 逐 chunk 增长反复重解码。
  // r343: 仅在聊天消息流显式启用 ChatInlineMediaContext.enabled === true 时叠加独立行 file:// 与音视频预处理。
  const text = useMemo(() => {
    const base = preprocessImages(content, isStreaming);
    return chatMediaEnabled ? preprocessChatInlineMedia(base, isStreaming) : base;
  }, [content, isStreaming, chatMediaEnabled]);

  const normalizedHeadingPrefix = typeof headingIdPrefix === 'string' ? headingIdPrefix.trim() : '';

  // r398 M1: 纯 O(n) 状态机按需加载 KaTeX / remark-math，无公式文本零下载且 HTML 输出 0 字节变化。
  const hasMath = useMemo(() => containsMathSyntax(text), [text]);
  const [mathPlugins, setMathPlugins] = useState(() => getLoadedMarkdownMath());

  useEffect(() => {
    if (!hasMath) return undefined;
    const cached = getLoadedMarkdownMath();
    if (cached) {
      if (mathPlugins !== cached) setMathPlugins(cached);
      return undefined;
    }
    let alive = true;
    const unsubscribe = subscribeMarkdownMath((loaded) => {
      if (alive && loaded) setMathPlugins(loaded);
    });
    loadMarkdownMath()
      .then((loaded) => {
        if (alive && loaded) setMathPlugins(loaded);
      })
      .catch(() => { /* 按需加载失败保持原文回退，不阻断对话渲染 */ });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [hasMath, mathPlugins]);

  const activeMath = hasMath ? mathPlugins : null;
  const renderText = useMemo(
    () => (activeMath ? normalizeLatexDelimiters(text) : text),
    [activeMath, text],
  );
  const remarkPlugins = useMemo(
    () => (activeMath?.remarkMath ? [remarkGfm, activeMath.remarkMath] : DEFAULT_REMARK_PLUGINS),
    [activeMath],
  );

  // r354 M2: 在 rehypeKatex 之后挂入纯函数 rehypeAnnotateBareFileRefs，
  // 随 [renderText, workspaceRoot, workspaceIndex, turnTouchedFiles, isRestricted, isStreaming, activeMath] 确定性记忆化；
  // 受限态、无工作区且无公式时复用 EMPTY_REHYPE_PLUGINS（零额外开销，SSR 基线 0 字节变动）。
  const rehypePlugins = useMemo(() => buildRehypePluginsFor({
    text: renderText,
    normalizedHeadingPrefix,
    workspaceRoot,
    workspaceIndex,
    turnTouchedFiles,
    isRestricted,
    isStreaming,
    rehypeKatexPlugin: activeMath?.rehypeKatex || null,
  }), [normalizedHeadingPrefix, renderText, workspaceRoot, workspaceIndex, turnTouchedFiles, isRestricted, isStreaming, activeMath]);

  // r388: 流式期按块增量渲染；已完成块只解析一次并缓存元素身份，每帧仅解析新增块与尾块。
  const streamCacheRef = useRef(null);
  let streamNodes = null;
  // r388: 带目录前缀时 slug 去重跨块有状态（同文重标题需 -2 编号），回退整段解析保证不漂移。
  if (isStreaming && text && !normalizedHeadingPrefix) {
    const split = splitStableStreamBlocks(text);
    let cache = streamCacheRef.current;
    // turnTouchedFiles 每帧可能是内容相同的新数组（随 turn 对象重建），按内容签名比较；workspaceIndex 是稳定快照引用。
    const touchedSig = Array.isArray(turnTouchedFiles)
      ? turnTouchedFiles.map((f) => `${f?.key || f?.relPath || ''}:${f?.kind || ''}`).join('\u0001')
      : '';
    const sameSig = Boolean(cache)
      && cache.basePath === basePath
      && cache.dockKeyPrefix === dockKeyPrefix
      && cache.normalizedHeadingPrefix === normalizedHeadingPrefix
      && cache.workspaceRoot === workspaceRoot
      && cache.workspaceIndex === workspaceIndex
      && cache.touchedSig === touchedSig
      && cache.isRestricted === isRestricted
      && cache.mathPlugins === activeMath;
    if (!sameSig) {
      cache = { basePath, dockKeyPrefix, normalizedHeadingPrefix, workspaceRoot, workspaceIndex, turnTouchedFiles, touchedSig, isRestricted, mathPlugins: activeMath, blocks: [], blockOffsets: [], elems: [] };
      streamCacheRef.current = cache;
    }
    let reusable = split.blocks.length >= cache.blocks.length;
    if (reusable) {
      for (let i = 0; i < cache.blocks.length; i += 1) {
        if (split.blocks[i] !== cache.blocks[i] || split.blockOffsets[i] !== cache.blockOffsets[i]) { reusable = false; break; }
      }
    }
    if (!reusable) { cache.blocks = []; cache.blockOffsets = []; cache.elems = []; }
    const blockProps = { basePath, dockKeyPrefix, normalizedHeadingPrefix, workspaceRoot, workspaceIndex, turnTouchedFiles, isRestricted, mathPlugins: activeMath };
    for (let i = cache.blocks.length; i < split.blocks.length; i += 1) {
      cache.blocks.push(split.blocks[i]);
      cache.blockOffsets.push(split.blockOffsets[i]);
      cache.elems.push(<MarkdownStreamBlock key={`sb-${i}`} content={split.blocks[i]} baseOffset={split.blockOffsets[i]} isStreaming={false} {...blockProps} />);
    }
    streamNodes = cache.elems.slice();
    if (split.tail) {
      streamNodes.push(<MarkdownStreamBlock key="tail" content={split.tail} baseOffset={split.tailOffset} isStreaming {...blockProps} />);
    }
  } else if (streamCacheRef.current) {
    streamCacheRef.current = null;
  }

  return (
    <div className="markdown-content text-[length:var(--fs-prose)] font-reading leading-[var(--lh-prose)]">
      {/* remarkGfm: GitHub-flavored markdown — tables, strikethrough, task
          lists, autolinks. Without it Claude's `| col | col |` tables come
          out as a single run-on text line (which is what was happening). */}
      {/* urlTransform 恒等:react-markdown 默认会把 `C:\`、`data:` 等非 http 协议的
          src 删成空(聊天气泡 data: 图片"明明写了却不显示"的根因之一)。关掉过滤让
          本地路径/data URL 原样进 img 组件;安全兜底:a 组件 href 白名单照旧生效,
          img 的 src 在浏览器里不执行脚本,data:/blob: 均为惰性资源。 */}
      {/* CJ-3 / r398 M1: 仅当 containsMathSyntax 命中时动态载入 remark-math + rehype-katex + katex CSS。 */}
      {streamNodes !== null ? streamNodes : (
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          components={components}
          urlTransform={(u) => u}
        >
          {renderText}
        </ReactMarkdown>
      )}
    </div>
  );
});
