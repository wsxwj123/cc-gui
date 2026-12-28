// r329b: 文件浏览器与产物抽屉共用 1A 行内评论交互层（代码行评论 + 划选文字评论 + 攒批汇总栏）。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, MessageSquare, Plus, Send, Trash2, X } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import {
  MAX_COMMENTABLE_CODE_LINES,
  MAX_INLINE_COMMENT_LEN,
  clampInlineComments,
  formatCodeLineRangeLabel,
  formatInlineCommentsForPrompt,
  formatSingleInlineComment,
  inlineCommentSessionKey,
  normalizeCommentTargetKey,
  normalizeInlineComment,
  resolveInlineComposerTarget,
  sanitizeStoredInlineComments,
} from '../utils/inlineComments.js';

const STORAGE_PREFIX = 'cgui-inline-comments:';
const EMPTY_COMMENTS = Object.freeze([]);

function createCommentId() {
  return globalThis.crypto?.randomUUID?.() || `ic-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function loadStoredComments(storageKey) {
  if (!storageKey) return [];
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return [];
    return sanitizeStoredInlineComments(JSON.parse(raw));
  } catch {
    return [];
  }
}

function saveStoredComments(storageKey, list) {
  if (!storageKey) return;
  try {
    const safeList = sanitizeStoredInlineComments(list);
    if (safeList.length === 0) sessionStorage.removeItem(storageKey);
    else sessionStorage.setItem(storageKey, JSON.stringify(safeList));
  } catch {}
}

/**
 * 按会话键（sessionId / draft key / HOME_DRAFT_KEY）隔离管理面板行内评论仓与回填能力。
 * 切换会话首帧即按新键同步读取，杜绝跨会话串条或旧帧闪现。
 */
export function useInlineComments({
  scope = 'file',
  sessionId = null,
  activeSession = null,
  isLocked = false,
  lockedProjectPath = '',
  lockedProjectHash = '',
}) {
  const sessionKey = inlineCommentSessionKey({
    sessionId,
    activeSession,
    isLocked,
    lockedProjectPath,
    lockedProjectHash,
  });
  const storageKey = `${STORAGE_PREFIX}${scope}:${sessionKey}`;

  const [byStorageKey, setByStorageKey] = useState(() => {
    const init = Object.create(null);
    init[storageKey] = loadStoredComments(storageKey);
    return init;
  });

  useEffect(() => {
    setByStorageKey((prev) => {
      if (Object.prototype.hasOwnProperty.call(prev, storageKey)) return prev;
      const next = Object.assign(Object.create(null), prev);
      next[storageKey] = loadStoredComments(storageKey);
      return next;
    });
  }, [storageKey]);

  const comments = useMemo(() => {
    if (Object.prototype.hasOwnProperty.call(byStorageKey, storageKey)) {
      return byStorageKey[storageKey];
    }
    return loadStoredComments(storageKey);
  }, [byStorageKey, storageKey]);

  const [filledFlash, setFilledFlash] = useState(false);
  const [fillWarning, setFillWarning] = useState('');
  const filledTimerRef = useRef(null);
  const warnTimerRef = useRef(null);

  useEffect(() => () => {
    clearTimeout(filledTimerRef.current);
    clearTimeout(warnTimerRef.current);
  }, []);

  useEffect(() => {
    setFilledFlash(false);
    setFillWarning('');
    clearTimeout(filledTimerRef.current);
    clearTimeout(warnTimerRef.current);
  }, [storageKey]);

  const dispatchComposerFill = useCallback((text) => {
    if (!text) return { ok: false };
    const state = useStore.getState();
    const route = resolveInlineComposerTarget({
      sessionId,
      activeSession,
      isLocked,
      lockedProjectPath,
      lockedProjectHash,
      paneSessions: state.paneSessions,
      paneCount: state.paneCount,
      activeTabIndex: state.activeTabIndex,
      selectedSession: state.selectedSession,
      selectedProject: state.selectedProject,
    });
    if (!route.matched || !route.targetKey) {
      setFillWarning('请先在主区打开该会话后再回填');
      clearTimeout(warnTimerRef.current);
      warnTimerRef.current = setTimeout(() => setFillWarning(''), 3000);
      return { ok: false };
    }
    setFillWarning('');
    clearTimeout(warnTimerRef.current);
    window.dispatchEvent(new CustomEvent('cgui:composer-fill', {
      detail: { text, append: true, targetKey: route.targetKey },
    }));
    setFilledFlash(true);
    clearTimeout(filledTimerRef.current);
    filledTimerRef.current = setTimeout(() => setFilledFlash(false), 1500);
    return { ok: true };
  }, [sessionId, activeSession, isLocked, lockedProjectPath, lockedProjectHash]);

  const addComment = useCallback((payload) => {
    const entry = normalizeInlineComment({
      ...payload,
      id: createCommentId(),
      createdAt: Date.now(),
    });
    if (!entry) return false;
    setByStorageKey((prev) => {
      const current = Object.prototype.hasOwnProperty.call(prev, storageKey)
        ? prev[storageKey]
        : loadStoredComments(storageKey);
      const nextList = clampInlineComments([...current, entry]);
      saveStoredComments(storageKey, nextList);
      const nextMap = Object.assign(Object.create(null), prev);
      nextMap[storageKey] = nextList;
      return nextMap;
    });
    return true;
  }, [storageKey]);

  const deleteComment = useCallback((commentId) => {
    if (!commentId) return;
    setByStorageKey((prev) => {
      const current = Object.prototype.hasOwnProperty.call(prev, storageKey)
        ? prev[storageKey]
        : loadStoredComments(storageKey);
      const nextList = current.filter((item) => item.id !== commentId);
      saveStoredComments(storageKey, nextList);
      const nextMap = Object.assign(Object.create(null), prev);
      nextMap[storageKey] = nextList;
      return nextMap;
    });
  }, [storageKey]);

  const clearComments = useCallback(() => {
    saveStoredComments(storageKey, []);
    setByStorageKey((prev) => {
      const nextMap = Object.assign(Object.create(null), prev);
      nextMap[storageKey] = [];
      return nextMap;
    });
  }, [storageKey]);

  const directFillComment = useCallback((payload) => {
    const text = formatSingleInlineComment(payload);
    if (!text) return { ok: false };
    return dispatchComposerFill(text);
  }, [dispatchComposerFill]);

  const fillAllComments = useCallback(() => {
    const text = formatInlineCommentsForPrompt(comments);
    if (!text) return { ok: false };
    return dispatchComposerFill(text);
  }, [comments, dispatchComposerFill]);

  return {
    sessionKey,
    comments,
    addComment,
    deleteComment,
    clearComments,
    directFillComment,
    fillAllComments,
    filledFlash,
    fillWarning,
  };
}

/**
 * 统一 1A 行内评论框：
 * - 默认 Enter（非 IME 组字态）或主按钮「加入批注」进入当前会话攒批队列；
 * - 旁配按钮「直接填入」立即将单条格式化回填聊天输入框，不进入攒批队列；
 * - window 捕获阶段监听 Escape（经 isImeKeydown 避让输入法取消候选），取消评论框不穿透关面板。
 */
function InlineCommentComposer({
  locationLabel,
  quoteSummary = '',
  onAdd,
  onDirectFill,
  onCancel,
  fillWarning = '',
}) {
  const [draft, setDraft] = useState('');
  const boxRef = useRef(null);
  const inputRef = useRef(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    inputRef.current?.focus();
  }, [locationLabel]);

  // 面板内 Esc 守卫：在 window 捕获阶段先于 App.jsx document 捕获接管 Esc 取消，
  // 并经 isImeKeydown(e) 避让输入法取消候选词，阻断穿透关闭右侧面板（check-r147-ime-guard K5）。
  useEffect(() => {
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      if (boxRef.current && e.target && boxRef.current.contains(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        onCancelRef.current?.();
      }
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, []);

  const submitAdd = () => {
    const text = draft.trim();
    if (!text) return;
    const ok = onAdd?.(text);
    if (ok === true) {
      setDraft('');
      onCancel?.();
    }
  };

  const submitDirectFill = () => {
    const text = draft.trim();
    if (!text) return;
    const res = onDirectFill?.(text);
    if (res?.ok === true) {
      setDraft('');
      onCancel?.();
    }
  };

  const trimmedQuote = quoteSummary ? quoteSummary.replace(/\s+/g, ' ').trim() : '';

  return (
    <div
      ref={boxRef}
      data-inline-comment-ui="1"
      className="rounded-md border border-accent/35 bg-canvas p-2 space-y-1.5 min-w-0 max-w-full"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="text-[0.75rem] font-mono px-1.5 py-px rounded bg-accent-subtle text-accent shrink-0">
          {locationLabel || '选段'}
        </span>
        {trimmedQuote && (
          <span className="text-[0.75rem] font-body text-ink-muted truncate min-w-0 flex-1" title={trimmedQuote}>
            “{trimmedQuote.length > 72 ? `${trimmedQuote.slice(0, 72)}…` : trimmedQuote}”
          </span>
        )}
      </div>
      <input
        ref={inputRef}
        data-testid="inline-comment-input"
        type="text"
        maxLength={MAX_INLINE_COMMENT_LEN}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="输入评论（Enter 加入批注，Esc 取消）"
        className="w-full min-w-0 px-2 py-1 text-[0.75rem] font-body bg-canvas-warm/40 border border-canvas-deep rounded text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
        onKeyDown={(e) => {
          if (isImeReactKeydown(e)) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            submitAdd();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent?.stopImmediatePropagation?.();
            onCancel?.();
          }
        }}
      />
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={submitAdd}
          disabled={!draft.trim()}
          className="px-2 py-0.5 rounded text-[0.75rem] font-body bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 transition-colors shrink-0 whitespace-nowrap"
        >
          加入批注
        </button>
        <button
          type="button"
          onClick={submitDirectFill}
          disabled={!draft.trim()}
          title="不加入攒批队列，立即单条追加到聊天输入框"
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body border border-canvas-deep bg-canvas text-ink hover:bg-canvas-warm disabled:opacity-40 transition-colors shrink-0 whitespace-nowrap"
        >
          <Send size={10} />
          直接填入
        </button>
        <button
          type="button"
          onClick={onCancel}
          aria-label="取消评论"
          title="取消"
          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[0.75rem] font-body text-ink-muted hover:text-ink hover:bg-canvas-warm transition-colors shrink-0 whitespace-nowrap ml-auto"
        >
          <X size={11} />
          取消
        </button>
      </div>
      {fillWarning && (
        <div role="status" className="text-[0.75rem] font-body text-warning">
          {fillWarning}
        </div>
      )}
    </div>
  );
}

function InlineCommentCard({ item, showTarget = false, onDelete }) {
  const quoteText = !item.startLine && item.snippet
    ? item.snippet.replace(/\s+/g, ' ').trim()
    : '';
  return (
    <div
      data-inline-comment-ui="1"
      data-inline-comment-id={item.id}
      className="flex items-start justify-between gap-2 rounded-md border border-canvas-deep bg-canvas px-2 py-1.5 min-w-0 max-w-full"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {showTarget && (item.filePath || item.displayName) && (
            <span className="text-[0.75rem] font-mono text-ink-muted truncate max-w-full" title={item.filePath || item.displayName}>
              {item.filePath || item.displayName}
            </span>
          )}
          <span className="inline-block text-[0.75rem] font-mono px-1.5 py-px rounded bg-accent-subtle text-accent shrink-0">
            {item.lineLabel || '选段'}
          </span>
        </div>
        {quoteText && (
          <div className="text-[0.75rem] font-body text-ink-faint truncate" title={quoteText}>
            “{quoteText.length > 72 ? `${quoteText.slice(0, 72)}…` : quoteText}”
          </div>
        )}
        <div className="text-[0.75rem] text-ink font-body whitespace-pre-wrap break-words leading-snug">
          {item.comment}
        </div>
      </div>
      {typeof onDelete === 'function' && (
        <button
          type="button"
          onClick={() => onDelete(item.id)}
          aria-label="删除评论"
          title="删除评论"
          className="p-1 rounded text-ink-faint hover:text-error hover:bg-error/10 transition-colors shrink-0"
        >
          <Trash2 size={11} />
        </button>
      )}
    </div>
  );
}

/**
 * 顶部攒批汇总栏：有评论时展示「N 条评论」（可展开查看与单条删除）、「回填到输入框」与「清空评论」。
 */
export function InlineCommentSummaryBar({
  comments = EMPTY_COMMENTS,
  onFillAll,
  onClearAll,
  onDeleteComment,
  filledFlash = false,
  fillWarning = '',
  className = '',
}) {
  const [expanded, setExpanded] = useState(false);
  const count = Array.isArray(comments) ? comments.length : 0;

  useEffect(() => {
    if (count === 0) setExpanded(false);
  }, [count]);

  if (count === 0) {
    if (!fillWarning) return null;
    return (
      <div
        role="status"
        className={`shrink-0 px-3 py-1 border-b border-warning/30 bg-warning/10 text-[0.75rem] font-body text-warning ${className}`}
      >
        {fillWarning}
      </div>
    );
  }

  return (
    <div
      data-testid="inline-comments-summary"
      data-inline-comment-ui="1"
      className={`shrink-0 border-b border-accent/25 bg-accent-subtle/60 px-2.5 py-1.5 space-y-1.5 min-w-0 max-w-full ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="inline-flex items-center gap-1 text-[0.75rem] font-body text-ink hover:text-accent transition-colors whitespace-nowrap shrink-0"
        >
          <MessageSquare size={11} className="text-accent shrink-0" />
          <span>{count} 条评论</span>
          {expanded ? <ChevronDown size={11} className="text-ink-faint" /> : <ChevronRight size={11} className="text-ink-faint" />}
        </button>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onFillAll}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body bg-accent text-on-accent hover:bg-accent/90 transition-colors whitespace-nowrap shrink-0"
          >
            {filledFlash ? <Check size={10} /> : <Send size={10} />}
            {filledFlash ? '已回填' : '回填到输入框'}
          </button>
          <button
            type="button"
            onClick={onClearAll}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[0.75rem] font-body text-ink-muted hover:text-error hover:bg-error/10 transition-colors whitespace-nowrap shrink-0"
            title="清空当前会话全部评论"
          >
            <Trash2 size={10} />
            清空评论
          </button>
        </div>
      </div>
      {fillWarning && (
        <div role="status" className="text-[0.75rem] font-body text-warning">
          {fillWarning}
        </div>
      )}
      {expanded && (
        <div className="max-h-44 overflow-y-auto space-y-1 pt-1 border-t border-accent/15">
          {comments.map((item) => (
            <InlineCommentCard key={item.id} item={item} showTarget onDelete={onDeleteComment} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 可评论代码行视图：供 FileExplorerPanel 代码预览与 ArtifactsPanel 源码视图共用。
 * - 每行包裹 data-comment-line={lineNum}（1-based），悬停或聚焦展示行首 `+` 评论按钮；
 * - 支持普通单行与 Shift+点击多行范围选区；
 * - 超过 MAX_COMMENTABLE_CODE_LINES（4000 行）自动降级为双列纯 <pre> 避免 DOM 爆炸。
 */
export function CommentableCodeLines({
  code = '',
  filePath = '',
  displayName = '',
  sourceType = 'file',
  targetId = '',
  sessionKey = '',
  contentKey = '',
  comments = EMPTY_COMMENTS,
  onAddComment = null,
  onDirectFill = null,
  onDeleteComment = null,
  fillWarning = '',
  variant = 'explorer',
}) {
  const lines = useMemo(
    () => String(code ?? '').replace(/\r\n?/g, '\n').split('\n'),
    [code],
  );
  const lineCount = lines.length;
  const isOversized = lineCount > MAX_COMMENTABLE_CODE_LINES;
  const canComment = !isOversized && (typeof onAddComment === 'function' || typeof onDirectFill === 'function');

  const oversizedText = useMemo(() => {
    if (!isOversized) return null;
    const nums = new Array(lines.length);
    for (let i = 0; i < lines.length; i += 1) nums[i] = String(i + 1);
    return {
      lineNumbersText: nums.join('\n'),
      joinedCode: lines.join('\n'),
    };
  }, [isOversized, lines]);

  // selection: { anchor: 1-based, end: 1-based } | null
  const [selection, setSelection] = useState(null);
  const lastAnchorRef = useRef(null);

  useEffect(() => {
    setSelection(null);
    lastAnchorRef.current = null;
  }, [sessionKey, targetId, contentKey, code]);

  const normalizedTargetKey = useMemo(
    () => normalizeCommentTargetKey(targetId || filePath || displayName, sourceType),
    [targetId, filePath, displayName, sourceType],
  );

  const targetComments = useMemo(() => {
    if (!Array.isArray(comments) || comments.length === 0 || !normalizedTargetKey) return EMPTY_COMMENTS;
    return comments.filter((c) => {
      if (!c || !c.startLine) return false;
      const itemKey = normalizeCommentTargetKey(c.targetId || c.filePath, c.sourceType || sourceType);
      return itemKey === normalizedTargetKey;
    });
  }, [comments, normalizedTargetKey, sourceType]);

  const { commentsByEndLine, commentedLines } = useMemo(() => {
    const byEnd = new Map();
    const covered = new Set();
    for (const c of targetComments) {
      const s = Math.min(Math.max(1, c.startLine), lineCount);
      const e = Math.min(Math.max(s, c.endLine || s), lineCount);
      if (!byEnd.has(e)) byEnd.set(e, []);
      byEnd.get(e).push(c);
      for (let ln = s; ln <= e; ln += 1) covered.add(ln);
    }
    return { commentsByEndLine: byEnd, commentedLines: covered };
  }, [targetComments, lineCount]);

  const gutterChars = Math.max(2, String(lineCount).length);
  const isArtifact = variant === 'artifact';

  if (isOversized && oversizedText) {
    return (
      <div className="min-w-0 max-w-full">
        <div className="px-3 py-1 text-[0.75rem] font-body text-ink-faint border-b border-canvas-deep bg-canvas-warm/40">
          文件共 {lineCount} 行（超过 {MAX_COMMENTABLE_CODE_LINES} 行），已降级为轻量只读视图。
        </div>
        <div className={`flex min-w-0 font-mono overflow-x-auto ${
          isArtifact
            ? 'rounded-md border border-canvas-deep bg-canvas-warm/50 text-[0.8125rem] leading-[1.6]'
            : 'text-[0.75rem] leading-5'
        }`}
        >
          <pre
            aria-hidden="true"
            style={{ minWidth: `${gutterChars + 1.5}ch` }}
            className="shrink-0 select-none text-right px-2.5 py-2 text-ink-faint border-r border-canvas-deep/70 bg-canvas-warm/50 m-0"
          >
            {oversizedText.lineNumbersText}
          </pre>
          <pre className="flex-1 min-w-0 px-3 py-2 text-ink m-0 whitespace-pre overflow-x-auto">
            <code>{oversizedText.joinedCode}</code>
          </pre>
        </div>
      </div>
    );
  }

  const selLo = selection ? Math.min(selection.anchor, selection.end) : -1;
  const selHi = selection ? Math.max(selection.anchor, selection.end) : -1;
  const selLabel = selection ? formatCodeLineRangeLabel(selLo, selHi) : '';

  const openLineComment = (lineNum, shiftKey) => {
    if (!canComment) return;
    if (shiftKey && (selection || lastAnchorRef.current)) {
      const anchor = selection ? selection.anchor : lastAnchorRef.current;
      setSelection({ anchor, end: lineNum });
      return;
    }
    lastAnchorRef.current = lineNum;
    setSelection({ anchor: lineNum, end: lineNum });
  };

  const closeLineComposer = () => {
    setSelection(null);
    lastAnchorRef.current = null;
  };

  const buildPayload = (commentText) => {
    const snippet = lines.slice(selLo - 1, selHi).join('\n');
    return {
      sourceType,
      targetId: normalizedTargetKey,
      filePath,
      displayName,
      startLine: selLo,
      endLine: selHi,
      lineLabel: selLabel,
      snippet,
      comment: commentText,
    };
  };

  return (
    <div
      style={{ containerType: 'inline-size' }}
      className={`min-w-0 max-w-full overflow-x-auto font-mono ${
        isArtifact
          ? 'rounded-md border border-canvas-deep bg-canvas-warm/50 text-[0.8125rem] leading-[1.6] py-1.5'
          : 'text-[0.75rem] leading-5 py-1'
      }`}
    >
      <div className="min-w-full w-max">
        {lines.map((lineText, idx) => {
          const lineNum = idx + 1;
          const isSelected = selection && lineNum >= selLo && lineNum <= selHi;
          const isCommented = !isSelected && commentedLines.has(lineNum);
          const rowComments = commentsByEndLine.get(lineNum);
          const showComposer = canComment && selection && selHi === lineNum;

          return (
            <React.Fragment key={lineNum}>
              <div
                data-comment-line={String(lineNum)}
                data-comment-selected={isSelected ? '1' : undefined}
                data-comment-annotated={isCommented ? '1' : undefined}
                className={`group flex items-stretch min-w-full transition-colors ${
                  isSelected
                    ? 'bg-accent-subtle/75'
                    : isCommented
                      ? 'bg-accent-subtle/30 hover:bg-accent-subtle/45'
                      : 'hover:bg-canvas-warm/70'
                }`}
              >
                <div
                  className={`sticky left-0 z-[1] flex items-center justify-end gap-0.5 select-none shrink-0 border-r border-canvas-deep/70 pl-1 pr-2 ${
                    isSelected
                      ? 'bg-accent-subtle'
                      : isArtifact
                        ? 'bg-canvas-warm'
                        : 'bg-canvas-warm/90'
                  }`}
                >
                  {canComment && (
                    <button
                      type="button"
                      aria-label="添加评论"
                      title="点击添加该行评论（Shift+点击选择多行）"
                      onMouseDown={(e) => {
                        if (e.shiftKey) e.preventDefault();
                      }}
                      onClick={(e) => {
                        if (e.shiftKey) e.preventDefault();
                        e.stopPropagation();
                        openLineComment(lineNum, e.shiftKey);
                      }}
                      className={`w-4 h-4 rounded inline-flex items-center justify-center text-accent hover:bg-accent hover:text-on-accent transition-opacity shrink-0 ${
                        isSelected
                          ? 'opacity-100 bg-accent/15'
                          : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100'
                      }`}
                    >
                      <Plus size={10} />
                    </button>
                  )}
                  <span
                    style={{ minWidth: `${gutterChars}ch` }}
                    onMouseDown={canComment ? (e) => {
                      if (e.shiftKey) e.preventDefault();
                    } : undefined}
                    onClick={canComment ? (e) => {
                      if (e.shiftKey) {
                        e.preventDefault();
                        openLineComment(lineNum, true);
                      }
                    } : undefined}
                    className="text-right text-ink-faint tabular-nums"
                  >
                    {lineNum}
                  </span>
                </div>
                <span className="px-3 text-ink whitespace-pre flex-1">
                  {lineText.length > 0 ? lineText : ' '}
                </span>
              </div>

              {rowComments && rowComments.map((item) => (
                <div
                  key={item.id}
                  style={{ width: 'min(100cqi, 560px)', maxWidth: '100cqi' }}
                  className="sticky left-0 z-[2] px-2 py-1 border-y border-canvas-deep/60 bg-canvas-warm/50"
                >
                  <InlineCommentCard item={item} onDelete={onDeleteComment} />
                </div>
              ))}

              {showComposer && (
                <div
                  style={{ width: 'min(100cqi, 560px)', maxWidth: '100cqi' }}
                  className="sticky left-0 z-[2] px-2 py-1.5 border-y border-accent/30 bg-canvas-warm/60"
                >
                  <InlineCommentComposer
                    locationLabel={selLabel}
                    onAdd={(text) => onAddComment?.(buildPayload(text))}
                    onDirectFill={(text) => onDirectFill?.(buildPayload(text))}
                    onCancel={closeLineComposer}
                    fillWarning={fillWarning}
                  />
                </div>
              )}
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
}

/**
 * 划选文字评论容器：包裹 Markdown 预览区与纯文本预览区。
 * - 监听容器内部非空选区，在选区附近浮现 [data-testid="selection-comment-trigger"]「+ 评论」轻按钮；
 * - 点击弹出统一 1A 评论框，定位标签显示「选段」并附选中文案摘要；
 * - 展示当前目标已保存的选段评论卡片并支持单条删除。
 */
export function SelectionCommentZone({
  children,
  filePath = '',
  displayName = '',
  sourceType = 'file',
  targetId = '',
  sessionKey = '',
  contentKey = '',
  comments = EMPTY_COMMENTS,
  onAddComment = null,
  onDirectFill = null,
  onDeleteComment = null,
  fillWarning = '',
  className = '',
}) {
  const canComment = typeof onAddComment === 'function' || typeof onDirectFill === 'function';
  const zoneRef = useRef(null);
  const [trigger, setTrigger] = useState(null); // { text, top, left } | null
  const [activeSelection, setActiveSelection] = useState(null); // { text, top } | null
  const activeSelectionRef = useRef(null);
  activeSelectionRef.current = activeSelection;

  useEffect(() => {
    setTrigger(null);
    setActiveSelection(null);
    try {
      window.getSelection?.()?.removeAllRanges?.();
    } catch {}
  }, [sessionKey, targetId, contentKey]);

  const normalizedTargetKey = useMemo(
    () => normalizeCommentTargetKey(targetId || filePath || displayName, sourceType),
    [targetId, filePath, displayName, sourceType],
  );

  const targetSelectionComments = useMemo(() => {
    if (!Array.isArray(comments) || comments.length === 0 || !normalizedTargetKey) return EMPTY_COMMENTS;
    return comments.filter((c) => {
      if (!c || c.startLine) return false;
      const itemKey = normalizeCommentTargetKey(c.targetId || c.filePath, c.sourceType || sourceType);
      return itemKey === normalizedTargetKey;
    });
  }, [comments, normalizedTargetKey, sourceType]);

  const updateSelectionTrigger = useCallback(() => {
    if (!canComment) {
      setTrigger(null);
      return;
    }
    const root = zoneRef.current;
    if (!root) return;
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setTrigger(null);
      return;
    }
    const selectedText = sel.toString().trim();
    if (!selectedText) {
      setTrigger(null);
      return;
    }
    let range;
    try {
      range = sel.getRangeAt(0);
    } catch {
      setTrigger(null);
      return;
    }
    const common = range.commonAncestorContainer;
    const anchorEl = common?.nodeType === 1 ? common : common?.parentElement;
    if (!anchorEl || !root.contains(anchorEl)) {
      setTrigger(null);
      return;
    }
    // 排除发生在评论输入框或已有评论卡片内的选区，防止二次弹窗
    if (anchorEl.closest?.('[data-inline-comment-ui="1"]')) {
      setTrigger(null);
      return;
    }

    const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const zoneRect = root.getBoundingClientRect();
    const rawRect = range.getBoundingClientRect();
    const box = (rawRect.width > 0 || rawRect.height > 0)
      ? rawRect
      : (range.getClientRects?.()[0] || zoneRect);

    const relTopAbove = (box.top - zoneRect.top) / z - 30;
    const relTopBelow = (box.bottom - zoneRect.top) / z + 6;
    const top = relTopAbove >= 4 ? relTopAbove : Math.max(4, relTopBelow);
    const maxLeft = Math.max(4, (zoneRect.width / z) - 96);
    const left = Math.max(4, Math.min((box.left - zoneRect.left) / z, maxLeft));

    setTrigger({ text: selectedText, top, left });
  }, [canComment]);

  useEffect(() => {
    if (!canComment) return undefined;
    const onSelChange = () => {
      if (activeSelectionRef.current) return;
      updateSelectionTrigger();
    };
    document.addEventListener('selectionchange', onSelChange);
    return () => document.removeEventListener('selectionchange', onSelChange);
  }, [canComment, updateSelectionTrigger]);

  const openSelectionComposer = () => {
    if (!canComment || !trigger) return;
    setActiveSelection({ text: trigger.text, top: trigger.top });
    setTrigger(null);
  };

  const closeSelectionComposer = () => {
    setActiveSelection(null);
    setTrigger(null);
    try {
      window.getSelection?.()?.removeAllRanges?.();
    } catch {}
  };

  const buildPayload = (commentText) => ({
    sourceType,
    targetId: normalizedTargetKey,
    filePath,
    displayName,
    startLine: null,
    endLine: null,
    lineLabel: '选段',
    snippet: activeSelection?.text || '',
    comment: commentText,
  });

  return (
    <div
      ref={zoneRef}
      onMouseUp={() => {
        if (canComment && !activeSelectionRef.current) updateSelectionTrigger();
      }}
      onKeyUp={() => {
        if (canComment && !activeSelectionRef.current) updateSelectionTrigger();
      }}
      className={`relative min-w-0 max-w-full ${className}`}
    >
      {targetSelectionComments.length > 0 && (
        <div className="mb-2 space-y-1.5">
          {targetSelectionComments.map((item) => (
            <InlineCommentCard key={item.id} item={item} onDelete={onDeleteComment} />
          ))}
        </div>
      )}

      {children}

      {canComment && trigger && !activeSelection && (
        <button
          type="button"
          data-testid="selection-comment-trigger"
          data-inline-comment-ui="1"
          style={{ top: `${trigger.top}px`, left: `${trigger.left}px` }}
          onMouseDown={(e) => {
            // 阻止 mousedown 先清掉浏览器原生选区导致 selectionchange 提前卸载按钮
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={(e) => {
            e.stopPropagation();
            openSelectionComposer();
          }}
          className="absolute z-20 inline-flex items-center gap-1 px-2 py-1 rounded-md border border-accent/40 bg-canvas text-[0.75rem] font-body text-accent hover:bg-accent hover:text-on-accent shadow-popover transition-colors whitespace-nowrap"
        >
          <Plus size={11} />
          <span>评论</span>
        </button>
      )}

      {canComment && activeSelection && (
        <div
          data-inline-comment-ui="1"
          style={{ top: `${Math.max(4, activeSelection.top)}px` }}
          className="absolute left-1 right-1 z-20 shadow-popover rounded-md"
        >
          <InlineCommentComposer
            locationLabel="选段"
            quoteSummary={activeSelection.text}
            onAdd={(text) => onAddComment?.(buildPayload(text))}
            onDirectFill={(text) => onDirectFill?.(buildPayload(text))}
            onCancel={closeSelectionComposer}
            fillWarning={fillWarning}
          />
        </div>
      )}
    </div>
  );
}
