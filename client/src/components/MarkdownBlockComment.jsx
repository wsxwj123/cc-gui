// r347: Markdown 渲染文档预览块级原地评论双 Context（默认 null 时 0 字节输出差异，支持 li/table DOM 合法性与嵌套抑制）
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, X } from './Icon.jsx';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import { MAX_INLINE_COMMENT_LEN } from '../utils/inlineComments.js';

// 默认 null：聊天消息流与 SSR 路径零开销、严格 0 字节输出变化
export const MarkdownBlockCommentContext = createContext(null);
// 嵌套抑制 Context：外层可评论块（如 <li>/<blockquote>/<table>）置 true，彻底抑制 li > p / blockquote > p / td > p 双 +
export const InsideCommentableBlockContext = createContext(false);

export function makeMarkdownBlockId(tagName, node) {
  const startOff = node?.position?.start?.offset;
  const endOff = node?.position?.end?.offset;
  const tag = String(tagName || 'block').toLowerCase();
  if (Number.isInteger(startOff) && Number.isInteger(endOff)) {
    return `md-${tag}-${startOff}-${endOff}`;
  }
  const line = node?.position?.start?.line;
  const col = node?.position?.start?.column;
  if (Number.isInteger(line)) {
    return `md-${tag}-L${line}C${col || 1}`;
  }
  return `md-${tag}`;
}

/** 原地内嵌白色圆角评论卡（li 内嵌末尾、table 外包独立容器） */
export function MarkdownInlineCommentCard({ blockLabel, snippet, onSubmit, onCancel }) {
  const [draft, setDraft] = useState('');
  const cardRef = useRef(null);
  const inputRef = useRef(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    inputRef.current?.focus();
  }, [blockLabel]);

  // 独立 window 捕获 Esc 监听（走 isImeKeydown 避让组字），关闭评论卡绝不穿透关右侧面板
  useEffect(() => {
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      onCancelRef.current?.();
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, []);

  const submitBlockComment = () => {
    const val = draft.trim();
    if (!val) return;
    onSubmit?.(val);
    setDraft('');
  };

  return (
    <div
      ref={cardRef}
      data-testid="md-inline-comment-card"
      data-inline-comment-ui="1"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="mt-2 mb-1 rounded-xl border border-canvas-deep bg-canvas shadow-md p-2.5 space-y-2 text-ink font-body not-italic font-normal"
    >
      <div className="flex items-center justify-between gap-2 text-[0.72rem] text-ink-muted">
        <span className="inline-flex items-center gap-1.5 min-w-0">
          <span className="px-1.5 py-0.5 rounded bg-accent/12 text-accent font-mono text-[0.68rem] shrink-0">
            {blockLabel || '文档块'}
          </span>
          {snippet && (
            <span className="truncate text-ink-faint" title={snippet}>
              “{snippet.length > 60 ? `${snippet.slice(0, 60)}…` : snippet}”
            </span>
          )}
        </span>
        <button
          type="button"
          onClick={onCancel}
          aria-label="取消评论"
          className="p-0.5 rounded text-ink-faint hover:text-ink shrink-0"
        >
          <X size={13} />
        </button>
      </div>

      <textarea
        ref={inputRef}
        data-testid="inline-comment-input"
        rows={2}
        maxLength={MAX_INLINE_COMMENT_LEN}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="输入对当前段落的评论（Enter 添加评论，Shift+Enter 换行，Esc 取消）"
        className="w-full px-2.5 py-1.5 text-[0.76rem] font-body bg-canvas-warm/50 border border-canvas-deep rounded-lg text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent resize-none"
        onKeyDown={(e) => {
          if (isImeReactKeydown(e)) return;
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            submitBlockComment();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent?.stopImmediatePropagation?.();
            onCancel?.();
          }
        }}
      />

      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="px-2.5 py-1 rounded-lg text-[0.73rem] text-ink-muted hover:text-ink cg-hover"
        >
          取消
        </button>
        <button
          type="button"
          data-testid="inline-comment-submit-btn"
          onClick={submitBlockComment}
          disabled={!draft.trim()}
          className="px-3 py-1 rounded-lg text-[0.73rem] font-medium bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 transition-colors"
        >
          添加评论
        </button>
      </div>
    </div>
  );
}

/**
 * 提供 Markdown 块级评论上下文与悬停 `C` 快捷键监听：
 * 仅在文档渲染预览区（文件浏览器 / 产物抽屉 Markdown 视图）挂载，聊天消息流绝不挂载。
 */
export function MarkdownBlockCommentProvider({
  filePath = '',
  displayName = '',
  targetId = '',
  comments = [],
  onAddComment = null,
  children,
}) {
  const [activeBlock, setActiveBlock] = useState(null); // { blockId, tagName, snippet } | null
  const [hoveredBlock, setHoveredBlock] = useState(null); // { blockId, tagName, snippet } | null
  const [tappedBlockId, setTappedBlockId] = useState(null);
  const [localCommentedIds, setLocalCommentedIds] = useState(() => new Set());

  const hoveredRef = useRef(hoveredBlock);
  hoveredRef.current = hoveredBlock;
  const activeRef = useRef(activeBlock);
  activeRef.current = activeBlock;

  // 切换文档时复位局部状态
  useEffect(() => {
    setActiveBlock(null);
    setHoveredBlock(null);
    setTappedBlockId(null);
    setLocalCommentedIds(new Set());
  }, [targetId, filePath]);

  const commentedBlockIds = useMemo(() => {
    const s = new Set(localCommentedIds);
    if (Array.isArray(comments)) {
      for (const c of comments) {
        if (c?.blockId) s.add(c.blockId);
      }
    }
    return s;
  }, [comments, localCommentedIds]);

  // 快捷键 C：仅当指针悬停在块上 + 无修饰键 + !isImeKeydown + 非输入态 + 无弹窗/灯箱时展开原地评论卡
  useEffect(() => {
    const onKeyDown = (e) => {
      if (isImeKeydown(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (String(e.key || '').toLowerCase() !== 'c') return;
      const t = e.target;
      const tag = String(t?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || t?.isContentEditable) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const sel = window.getSelection?.();
      if (sel && sel.toString().trim().length > 0) return;
      const hov = hoveredRef.current;
      if (!hov || !hov.blockId) return;
      e.preventDefault();
      e.stopPropagation();
      setActiveBlock(hov);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const openBlock = useCallback((blockInfo) => {
    if (!blockInfo?.blockId) return;
    setActiveBlock(blockInfo);
    setTappedBlockId(blockInfo.blockId);
  }, []);

  const closeBlock = useCallback(() => {
    setActiveBlock(null);
  }, []);

  const submitComment = useCallback((blockInfo, commentText) => {
    if (!blockInfo || !commentText) return;
    setLocalCommentedIds((prev) => {
      const next = new Set(prev);
      next.add(blockInfo.blockId);
      return next;
    });
    onAddComment?.({
      sourceType: 'file',
      targetId: targetId || filePath,
      filePath,
      displayName,
      lineLabel: `块 · ${blockInfo.tagName}`,
      blockId: blockInfo.blockId,
      snippet: blockInfo.snippet || '',
      quote: blockInfo.snippet || '',
      comment: commentText,
      kind: 'doc-comment',
    });
    setActiveBlock(null);
  }, [onAddComment, targetId, filePath, displayName]);

  const ctxValue = useMemo(() => ({
    enabled: true,
    activeBlockId: activeBlock?.blockId || null,
    hoveredBlockId: hoveredBlock?.blockId || null,
    tappedBlockId,
    commentedBlockIds,
    setHoveredBlock,
    setTappedBlockId,
    openBlock,
    closeBlock,
    submitComment,
  }), [activeBlock?.blockId, hoveredBlock?.blockId, tappedBlockId, commentedBlockIds, openBlock, closeBlock, submitComment]);

  return (
    <MarkdownBlockCommentContext.Provider value={ctxValue}>
      {children}
    </MarkdownBlockCommentContext.Provider>
  );
}

/** 块右侧边缘触发按钮（仅在悬停/轻点/激活态挂载，避免未悬停块抢占首按钮或遮挡点击） */
export function MarkdownBlockPlusButton({ visible, onClick }) {
  if (!visible) return null;
  return (
    <button
      type="button"
      data-testid="md-block-comment-btn"
      aria-label="评论 (C)"
      title="评论 (C)"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onClick?.();
      }}
      className="absolute right-1 top-1 z-[12] w-6 h-6 rounded-full inline-flex items-center justify-center bg-accent text-on-accent shadow-sm hover:brightness-110 active:scale-95 transition-all opacity-100 pointer-events-auto"
    >
      <Plus size={13} strokeWidth={2.5} />
    </button>
  );
}

/** 提取渲染元素内纯文本摘要（用于评论卡预览与芯片 snippet）。 */
export function readBlockSnippet(el) {
  try {
    return String(el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  } catch {
    return '';
  }
}

/**
 * 通用 Markdown 块评论外壳（用于 h1-h6 / p / blockquote / table 外包 / 普通代码块）；
 * 注意：<li> 不经本组件外包 <div>，由 MarkdownRenderer 的 li 分支合法内嵌渲染。
 */
export function CommentableMarkdownBlock({ tagName, node, children, className = '', isTableWrap = false, asTag = 'div' }) {
  const ctx = useContext(MarkdownBlockCommentContext);
  const inside = useContext(InsideCommentableBlockContext);
  const wrapRef = useRef(null);

  // 未启用或已处于外层可评论块内部 → 原样输出（0 字节差异 / 零嵌套双 +）
  if (!ctx?.enabled || inside) {
    if (asTag === 'blockquote') {
      return <blockquote className={className}>{children}</blockquote>;
    }
    return children;
  }

  const blockId = makeMarkdownBlockId(tagName, node);
  const isActive = ctx.activeBlockId === blockId;
  const isHovered = ctx.hoveredBlockId === blockId;
  const isTapped = ctx.tappedBlockId === blockId;
  const isCommented = ctx.commentedBlockIds?.has(blockId);
  const showBtn = isHovered || isTapped || isActive;

  const blockInfo = () => ({
    blockId,
    tagName,
    snippet: readBlockSnippet(wrapRef.current),
  });

  const WrapperTag = asTag === 'blockquote' ? 'blockquote' : 'div';
  return (
    <WrapperTag
      ref={wrapRef}
      data-md-block-id={blockId}
      data-commented={isCommented ? '1' : undefined}
      onMouseEnter={() => ctx.setHoveredBlock(blockInfo())}
      onMouseLeave={() => ctx.setHoveredBlock((cur) => (cur?.blockId === blockId ? null : cur))}
      onClick={(e) => {
        // 移动端/触屏轻点非链接/非按钮正文区域显隐右侧 + 按钮
        const targetTag = String(e.target?.tagName || '').toLowerCase();
        if (targetTag === 'a' || targetTag === 'button' || targetTag === 'input' || targetTag === 'textarea') return;
        const sel = window.getSelection?.();
        if (sel && sel.toString().trim().length > 0) return;
        ctx.setTappedBlockId((cur) => (cur === blockId ? null : blockId));
      }}
      className={`relative pr-8 max-md:pr-6 rounded-lg transition-colors ${
        isActive
          ? 'bg-accent/[0.08] ring-1 ring-accent/25 px-1.5 -mx-1.5'
          : isCommented
            ? 'bg-accent/[0.05] ring-1 ring-accent/15 px-1.5 -mx-1.5'
            : ''
      } ${className}`}
    >
      <InsideCommentableBlockContext.Provider value={true}>
        {children}
      </InsideCommentableBlockContext.Provider>

      <MarkdownBlockPlusButton
        visible={showBtn}
        onClick={() => ctx.openBlock(blockInfo())}
      />

      {isActive && (
        <MarkdownInlineCommentCard
          blockLabel={isTableWrap ? '表格' : tagName}
          snippet={readBlockSnippet(wrapRef.current)}
          onSubmit={(text) => ctx.submitComment(blockInfo(), text)}
          onCancel={ctx.closeBlock}
        />
      )}
    </WrapperTag>
  );
}
