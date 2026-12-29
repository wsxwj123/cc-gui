// r338: 双模式共用 1A 就地评论浮层、底部评论单汇总条与主对话输入框回执回填工具（绝不自动发送）。
import React, { useEffect, useRef } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Send,
  Trash2,
  X,
} from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { focusedComposerKey, HOME_DRAFT_KEY } from '../utils/steerQueue.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import { MAX_SINGLE_COMMENT_LEN } from '../../../server/utils/web-preview-guard.js';

export function getFocusedSessionSnapshot() {
  const st = useStore.getState();
  const idx = st.activeTabIndex || 0;
  const paneSess = (st.paneSessions && st.paneSessions[idx]) || null;
  const targetKey = focusedComposerKey(st);
  const isHome = targetKey === HOME_DRAFT_KEY || !paneSess;
  const sessionId = isHome ? null : (paneSess.sessionId ?? null);
  const title = isHome
    ? '新会话首页'
    : (paneSess.customTitle || paneSess.title || paneSess.firstPrompt || paneSess.sessionId || '当前会话');
  return { targetKey, expectedSessionId: sessionId, title };
}

/** 回填至当前聚焦主对话输入框并返回同步回执（绝不自动发送）。 */
export function dispatchComposerFillWithReceipt({ text, attachments = null, targetKey, expectedSessionId }) {
  if (!text || typeof window === 'undefined') return { ok: false, reason: 'no-target' };
  let receipt = null;
  window.dispatchEvent(new CustomEvent('cgui:composer-fill', {
    detail: {
      text,
      attachments: Array.isArray(attachments) && attachments.length > 0 ? attachments : undefined,
      append: true,
      appendAttachments: true,
      targetKey,
      expectedSessionId,
      requireEditable: true,
      onHandled: (res) => {
        receipt = res;
      },
    },
  }));
  return receipt || { ok: false, reason: 'no-target' };
}

/** 1A 双模式共用就地评论浮层（完整双 IME 守卫：React onKeyDown + 窗口捕获 Esc）。 */
export function BrowserCommentPopover({
  popover,
  style,
  draft,
  onDraftChange,
  error,
  onSubmitPrimary,
  onSubmitDirectFill,
  onClose,
  onDelete = null,
  onCopySummary = null,
  copied = false,
  screenshotSupported = false,
  screenshotBusy = false,
  onCaptureScreenshot = null,
  attachment = null,
  onRemoveAttachment = null,
  inputRef = null,
  boxRef = null,
}) {
  const internalBoxRef = useRef(null);
  const internalInputRef = useRef(null);
  const resolvedBoxRef = boxRef || internalBoxRef;
  const resolvedInputRef = inputRef || internalInputRef;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!popover) return;
    requestAnimationFrame(() => {
      resolvedInputRef.current?.focus();
    });
  }, [popover?.instanceId, popover?.mode, popover?.annotationId, resolvedInputRef]);

  // K5 窗口捕获阶段输入法安全 Esc 监听：组字中的 Esc 不关浮层，非组字 Esc 取消并阻断关闭右侧面板
  useEffect(() => {
    if (!popover) return undefined;
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      if (resolvedBoxRef.current && e.target && resolvedBoxRef.current.contains(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        onCloseRef.current?.();
      }
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [Boolean(popover), resolvedBoxRef]);

  if (!popover || !style) return null;

  const headerLabel = popover.element?.selector || popover.element?.elementLabel || popover.element?.tagName || '元素';
  const excerpt = popover.element?.selectedText || popover.element?.snippet || '';

  return (
    <div
      ref={resolvedBoxRef}
      role="dialog"
      aria-label={popover.mode === 'edit' ? '编辑元素评论' : '添加元素评论'}
      data-testid="browser-comment-popover"
      style={style}
      className="rounded-popover border border-accent/45 bg-canvas shadow-popover p-2.5 space-y-2 text-ink"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-start justify-between gap-1.5 min-w-0">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="text-[0.75rem] font-mono text-accent truncate" title={headerLabel}>
            {headerLabel}
          </div>
          {excerpt && (
            <div className="text-[0.6875rem] font-body text-ink-muted truncate" title={excerpt}>
              {popover.element?.kind === 'selection' || popover.element?.selectedText ? '划选：' : '摘录：'}
              {excerpt}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => onClose?.()}
          aria-label="关闭评论框"
          className="p-0.5 rounded text-ink-faint hover:text-ink hover:bg-canvas-warm shrink-0"
        >
          <X size={13} />
        </button>
      </div>

      <textarea
        ref={resolvedInputRef}
        data-testid="browser-comment-input"
        rows={3}
        maxLength={MAX_SINGLE_COMMENT_LEN}
        value={draft}
        onChange={(e) => onDraftChange(e.target.value)}
        placeholder="输入修改建议（Enter 加入评论单，Shift+Enter 换行，Cmd/Ctrl+Enter 直接填入，Esc 取消）"
        className="w-full min-w-0 px-2 py-1.5 text-[0.75rem] font-body bg-canvas-warm/40 border border-canvas-deep rounded text-ink placeholder:text-ink-faint resize-none focus:outline-none focus:border-accent"
        onKeyDown={(e) => {
          if (isImeReactKeydown(e)) return;
          if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent?.stopImmediatePropagation?.();
            onSubmitDirectFill?.();
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            onSubmitPrimary?.();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent?.stopImmediatePropagation?.();
            onClose?.();
          }
        }}
      />

      <div className="flex items-center justify-between gap-1 text-[0.6875rem] font-mono text-ink-faint">
        <span>{draft.length}/{MAX_SINGLE_COMMENT_LEN}</span>
        <div className="flex items-center gap-1">
          {screenshotSupported && typeof onCaptureScreenshot === 'function' && (
            <button
              type="button"
              disabled={screenshotBusy}
              onClick={() => void onCaptureScreenshot()}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-40 font-body"
            >
              <Camera size={11} />
              <span>{screenshotBusy ? '截图中…' : '附带区域截图'}</span>
            </button>
          )}
          {typeof onCopySummary === 'function' && (
            <button
              type="button"
              onClick={() => void onCopySummary()}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm font-body"
            >
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? '已复制' : '复制单条摘要'}</span>
            </button>
          )}
        </div>
      </div>

      {attachment && (
        <div className="flex items-center gap-2 rounded border border-canvas-deep bg-canvas-warm/40 px-2 py-1 min-w-0">
          {attachment.preview && (
            <img
              src={attachment.preview}
              alt="已附带截图"
              className="w-8 h-6 object-cover rounded border border-canvas-deep shrink-0"
            />
          )}
          <span className="flex-1 min-w-0 truncate text-[0.6875rem] font-mono text-ink-muted">
            {attachment.name || '区域截图'}
          </span>
          {typeof onRemoveAttachment === 'function' && (
            <button
              type="button"
              onClick={onRemoveAttachment}
              aria-label="移除截图"
              className="p-0.5 text-ink-faint hover:text-error shrink-0"
            >
              <X size={11} />
            </button>
          )}
        </div>
      )}

      {error && (
        <div role="status" className="text-[0.6875rem] font-body text-error break-words">
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        <button
          type="button"
          data-testid="browser-comment-submit-btn"
          onClick={() => onSubmitPrimary?.()}
          disabled={!draft.trim()}
          className="px-2 py-1 rounded text-[0.75rem] font-body bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 transition-colors shrink-0 whitespace-nowrap"
        >
          {popover.mode === 'edit' ? '保存' : '加入评论单'}
        </button>
        <button
          type="button"
          data-testid="browser-comment-direct-fill-btn"
          onClick={() => onSubmitDirectFill?.()}
          disabled={!draft.trim()}
          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[0.75rem] font-body border border-canvas-deep bg-canvas text-ink hover:bg-canvas-warm disabled:opacity-40 transition-colors shrink-0 whitespace-nowrap"
        >
          <Send size={11} />
          <span>直接填入输入框</span>
        </button>
        {popover.mode === 'edit' && typeof onDelete === 'function' && (
          <button
            type="button"
            data-testid="browser-comment-delete-btn"
            onClick={() => onDelete()}
            className="inline-flex items-center gap-1 px-1.5 py-1 rounded text-[0.75rem] font-body text-error hover:bg-error/10 transition-colors shrink-0 whitespace-nowrap ml-auto"
          >
            <Trash2 size={11} />
            <span>删除</span>
          </button>
        )}
      </div>
    </div>
  );
}

/** 1A 双模式共用底部评论单汇总条（最多 20 条，支持一键打包填入主对话输入框，绝不自动发送）。 */
export function BrowserCommentsSummaryBar({
  items,
  maxItems = 20,
  expanded,
  onToggleExpand,
  onEditItem,
  onDeleteItem,
  onFillSingleItem = null,
  onPackFillAll,
  onClearAll,
  packing = false,
  summaryToggleRef = null,
}) {
  if (!Array.isArray(items) || items.length === 0) return null;

  return (
    <div
      data-testid="browser-comments-summary"
      className="shrink-0 border-t border-accent/30 bg-accent-subtle/40 px-2.5 py-2 space-y-1.5 min-w-0 max-w-full"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
        <button
          ref={summaryToggleRef}
          type="button"
          onClick={onToggleExpand}
          aria-expanded={expanded}
          className="inline-flex items-center gap-1 text-[0.75rem] font-medium font-body text-ink hover:text-accent min-w-0"
        >
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span>待填入评论（{items.length}/{maxItems}）</span>
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onClearAll}
            className="px-2 py-0.5 rounded text-[0.6875rem] font-body text-ink-muted hover:text-error transition-colors"
          >
            清空
          </button>
          <button
            type="button"
            disabled={packing}
            data-testid="browser-pack-annotations-btn"
            onClick={onPackFillAll}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[0.75rem] font-medium font-body bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            <Send size={11} />
            <span>打包填入输入框</span>
          </button>
        </div>
      </div>

      {expanded && (
        <div className="max-h-[140px] overflow-y-auto space-y-1 pr-0.5">
          {items.map((item, idx) => {
            const label = item.element?.selector || item.element?.elementLabel || item.elementLabel || item.selector || item.title || '元素';
            return (
              <div
                key={item.id}
                className="flex items-start gap-1.5 rounded border border-canvas-deep bg-canvas px-2 py-1 text-[0.75rem] min-w-0"
              >
                <button
                  type="button"
                  data-preview-comment-item={item.id}
                  onClick={() => onEditItem?.(item)}
                  className="flex-1 min-w-0 text-left space-y-0.5 hover:text-accent transition-colors"
                >
                  <div className="flex items-center gap-1 min-w-0">
                    <span className="px-1 py-0 rounded bg-accent/15 text-accent text-[0.625rem] font-mono shrink-0">
                      #{idx + 1}
                    </span>
                    <span className="font-mono text-[0.6875rem] text-ink-muted truncate">{label}</span>
                    {item.fromPreviousPage && (
                      <span className="text-[0.625rem] px-1 rounded bg-warning/15 text-warning shrink-0">先前页面</span>
                    )}
                  </div>
                  <div className="text-ink truncate">{item.comment}</div>
                </button>
                <div className="flex items-center gap-0.5 shrink-0">
                  {typeof onFillSingleItem === 'function' && (
                    <button
                      type="button"
                      onClick={() => onFillSingleItem(item)}
                      title="单条直接填入输入框"
                      className="px-1 py-0.5 text-[0.6875rem] text-accent hover:underline"
                    >
                      填入
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onDeleteItem?.(item.id)}
                    aria-label="删除该条评论"
                    className="p-0.5 text-ink-faint hover:text-error"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
