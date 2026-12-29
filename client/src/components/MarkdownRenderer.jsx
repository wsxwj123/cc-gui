import React, { useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css'; // CJ-3:KaTeX 样式(katex 本体经 mermaid 已在依赖里)
import { preprocessImages } from '../utils/markdownImages.js';
import { preprocessChatInlineMedia } from '../utils/chatInlineMedia.js';
import { createRehypeTocPlugin } from '../utils/markdownToc.js';
import { ArtifactPreview, isPreviewable } from './ArtifactPreview.jsx';
import { CodeBlock } from './CodeBlock.jsx';
import { isGenuiLang } from './GenuiFence.jsx';
import { GenuiFenceGate } from './GenuiFenceGate.jsx';
import { InsideLinkContext, MarkdownLink, TurnFileRefsContext, useChatWorkspace } from './ChatLinkPopover.jsx';
import { ChatInlineMediaContext, MarkdownInlineMedia } from './ChatInlineMedia.jsx';
import {
  formatFileLinkHoverTitle,
  getWorkspaceFileIndexSnapshot,
  quickPrecheckInlineFileRef,
  resolveInlineFileRef,
  shouldMountInlineFileRefSubscriber,
  subscribeWorkspaceFileIndex,
} from '../utils/chatFileRefs.js';
import {
  CommentableMarkdownBlock,
  InsideCommentableBlockContext,
  MarkdownBlockCommentContext,
  MarkdownBlockPlusButton,
  MarkdownInlineCommentCard,
  makeMarkdownBlockId,
  readBlockSnippet,
} from './MarkdownBlockComment.jsx';
import { dockKeyFor } from '../utils/artifactDock.js';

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

function InlineCodeFileRef({ prechecked, workspaceRoot, turnTouchedFiles, rawText, codeProps, children }) {
  const subscribe = useCallback(
    (onStoreChange) => subscribeWorkspaceFileIndex(workspaceRoot, onStoreChange),
    [workspaceRoot],
  );
  const getSnapshot = useCallback(() => {
    const entry = getWorkspaceFileIndexSnapshot(workspaceRoot);
    const resolved = resolveInlineFileRef(prechecked, entry, turnTouchedFiles);
    if (!resolved) return '';
    return `${resolved.relPath}\0${resolved.startLine ?? ''}\0${resolved.endLine ?? ''}`;
  }, [prechecked, workspaceRoot, turnTouchedFiles]);

  const snapKey = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (!snapKey) {
    return (
      <code className="md-inline-code font-mono" {...codeProps}>
        {children}
      </code>
    );
  }
  const [relPath, sStr, eStr] = snapKey.split('\0');
  const startLine = sStr ? Number(sStr) : null;
  const endLine = eStr ? Number(eStr) : null;
  const href = encodeRelPathForLink(relPath, startLine, endLine);
  const hoverTitle = formatFileLinkHoverTitle(relPath, startLine, endLine);
  return (
    <MarkdownLink
      href={href}
      titleOverride={hoverTitle}
      className="cgui-code-file-link"
      isCodeFileRef
    >
      {rawText}
    </MarkdownLink>
  );
}

function InlineCodeGate({ children, codeProps }) {
  const insideLink = useContext(InsideLinkContext);
  const workspace = useChatWorkspace();
  const turnTouchedFiles = useContext(TurnFileRefsContext);

  const workspaceRoot = workspace?.workspaceRoot || '';
  if (!insideLink && workspaceRoot) {
    const rawStr = typeof children === 'string'
      ? children
      : (Array.isArray(children) && children.every((c) => typeof c === 'string') ? children.join('') : '');
    if (rawStr) {
      const prechecked = quickPrecheckInlineFileRef(rawStr, workspaceRoot);
      if (prechecked && shouldMountInlineFileRefSubscriber(prechecked, workspaceRoot, turnTouchedFiles)) {
        return (
          <InlineCodeFileRef
            prechecked={prechecked}
            workspaceRoot={workspaceRoot}
            turnTouchedFiles={turnTouchedFiles}
            rawText={rawStr}
            codeProps={codeProps}
          >
            {children}
          </InlineCodeFileRef>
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
function renderCode({ children, className, node, dockKeyPrefix, isStreaming, ...props }) {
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
      const dockKey = dockKeyFor(dockKeyPrefix, node?.position?.start?.offset);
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

const DEFAULT_REHYPE_PLUGINS = [rehypeKatex];

function MdListItem({ children, node }) {
  const ctx = useContext(MarkdownBlockCommentContext);
  const inside = useContext(InsideCommentableBlockContext);
  const liRef = React.useRef(null);
  if (!ctx?.enabled || inside) {
    return <li className="leading-relaxed">{children}</li>;
  }
  const blockId = makeMarkdownBlockId('li', node);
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

  // ── Strong / Em ───────────────────────────────────────────────
  strong: ({ children }) => (
    <strong className="font-semibold text-ink">{children}</strong>
  ),
  em: ({ children }) => (
    <em className="italic text-ink-soft">{children}</em>
  ),
};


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

  // 仅当显式传入非空 headingIdPrefix 时在 rehypeKatex 之前挂入无状态 rehypeTocAnchors 插件：
  // 每次 HAST 变换内部新建 createSlugger()，天然免疫 React 重渲染/StrictMode 漂移，
  // 且未传或空串时仍使用 DEFAULT_REHYPE_PLUGINS（0 字节变化）。
  const rehypePlugins = useMemo(
    () => (normalizedHeadingPrefix ? [createRehypeTocPlugin(normalizedHeadingPrefix), rehypeKatex] : DEFAULT_REHYPE_PLUGINS),
    [normalizedHeadingPrefix],
  );

  return (
    <div className="markdown-content text-[length:var(--fs-prose)] font-reading leading-[var(--lh-prose)]">
      {/* remarkGfm: GitHub-flavored markdown — tables, strikethrough, task
          lists, autolinks. Without it Claude's `| col | col |` tables come
          out as a single run-on text line (which is what was happening). */}
      {/* urlTransform 恒等:react-markdown 默认会把 `C:\`、`data:` 等非 http 协议的
          src 删成空(聊天气泡 data: 图片"明明写了却不显示"的根因之一)。关掉过滤让
          本地路径/data URL 原样进 img 组件;安全兜底:a 组件 href 白名单照旧生效,
          img 的 src 在浏览器里不执行脚本,data:/blob: 均为惰性资源。 */}
      {/* CJ-3:remarkMath 解析 $...$ / $$...$$,rehypeKatex 渲染成公式。rehype-katex 默认
          throwOnError:false → 错误公式标红不崩。注:不处理 \(..\) / \[..\](Claude 多用 $),
          如需可后续加预处理转换。 */}
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={rehypePlugins}
        components={components}
        urlTransform={(u) => u}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
