// r329b / r339: 文件浏览器、产物抽屉与本地 HTML 预览共用 1A 行内评论交互层（代码行评论 + 划选文字评论 + HTML 元素评论 + 攒批汇总栏）。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronRight, MessageSquare, Plus, Send, Trash2, X } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { focusedComposerKey } from '../utils/steerQueue.js';
import { basenameCrossPlatform } from '../utils/contextChips.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import {
  CHAT_MESSAGE_SENT_EVENT,
  INLINE_COMMENTS_SYNC_EVENT,
  MAX_COMMENTABLE_CODE_LINES,
  MAX_INLINE_COMMENT_LEN,
  clampInlineComments,
  createSerialCommentSyncQueue,
  formatCodeLineRangeLabel,
  formatInlineCommentsForPrompt,
  formatSingleInlineComment,
  fromServerArtifactComment,
  inlineCommentSessionKey,
  mergeServerAndLocalComments,
  normalizeCommentTargetKey,
  normalizeInlineComment,
  resolveInlineComposerTarget,
  sanitizeStoredInlineComments,
  toServerArtifactComment,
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

function saveStoredComments(storageKey, list, { broadcast = true } = {}) {
  if (!storageKey) return;
  try {
    const safeList = sanitizeStoredInlineComments(list);
    if (safeList.length === 0) sessionStorage.removeItem(storageKey);
    else sessionStorage.setItem(storageKey, JSON.stringify(safeList));
    if (broadcast && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(INLINE_COMMENTS_SYNC_EVENT, {
        detail: { storageKey, list: safeList },
      }));
    }
  } catch {}
}

/**
 * 按会话键（sessionId / draft key / HOME_DRAFT_KEY）隔离管理面板行内评论仓与回填能力。
 * 切换会话首帧即按新键同步读取，杜绝跨会话串条或旧帧闪现。
 */
export function useInlineComments({
  scope = 'file',
  sessionId = null,
  projectHash = null,
  activeSession = null,
  isLocked = false,
  lockedProjectPath = '',
  lockedProjectHash = '',
  readOnly = false,
  artifactMetaMap = null,
}) {
  const sessionKey = inlineCommentSessionKey({
    sessionId,
    activeSession,
    isLocked,
    lockedProjectPath,
    lockedProjectHash,
  });
  const storageKey = `${STORAGE_PREFIX}${scope}:${sessionKey}`;
  const serverSyncEnabled = Boolean(scope === 'artifact' && sessionId && projectHash);

  const [byStorageKey, setByStorageKey] = useState(() => {
    const init = Object.create(null);
    init[storageKey] = loadStoredComments(storageKey);
    return init;
  });
  const latestListByKeyRef = useRef(Object.create(null));

  const [serverRevision, setServerRevision] = useState(0);
  const serverRevisionRef = useRef(0);
  serverRevisionRef.current = serverRevision;
  const offlineDirtyRef = useRef(false);
  const localBaseRevisionRef = useRef(0);
  const submittedSessionRef = useRef(null);
  const artifactMetaMapRef = useRef(artifactMetaMap);
  artifactMetaMapRef.current = artifactMetaMap;
  const [conflict, setConflict] = useState(null); // { serverRevision, serverComments, localComments } | null
  const [syncError, setSyncError] = useState('');

  useEffect(() => {
    setByStorageKey((prev) => {
      if (Object.prototype.hasOwnProperty.call(prev, storageKey)) {
        latestListByKeyRef.current[storageKey] = prev[storageKey];
        return prev;
      }
      const loaded = loadStoredComments(storageKey);
      latestListByKeyRef.current[storageKey] = loaded;
      const next = Object.assign(Object.create(null), prev);
      next[storageKey] = loaded;
      return next;
    });
  }, [storageKey]);

  const setListForKey = useCallback((nextList) => {
    latestListByKeyRef.current[storageKey] = nextList;
    saveStoredComments(storageKey, nextList);
    setByStorageKey((prev) => {
      const nextMap = Object.assign(Object.create(null), prev);
      nextMap[storageKey] = nextList;
      return nextMap;
    });
  }, [storageKey]);

  // 服务端评论持久化拉取（仅 scope === 'artifact' 且具备 sessionId + projectHash）
  const reloadServerComments = useCallback(async ({ signal } = {}) => {
    if (!serverSyncEnabled) return null;
    try {
      const url = `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/comments?projectHash=${encodeURIComponent(projectHash)}`;
      const res = await fetch(url, { signal });
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      if (!data?.ok) return null;
      const rev = Number.isSafeInteger(data.revision) && data.revision >= 0 ? data.revision : 0;
      const mapped = (Array.isArray(data.comments) ? data.comments : [])
        .map((c) => fromServerArtifactComment(c, artifactMetaMapRef.current))
        .filter(Boolean);

      // 离线草稿恢复检测：本地有未同步修改且服务端 revision 已前进 → 弹窗/提示由用户选择合并/覆盖/丢弃，禁止静默覆写
      if (offlineDirtyRef.current && rev !== localBaseRevisionRef.current) {
        const localCurrent = loadStoredComments(storageKey);
        setServerRevision(rev);
        serverRevisionRef.current = rev;
        setConflict({
          serverRevision: rev,
          serverComments: mapped,
          localComments: localCurrent,
        });
        return { revision: rev, comments: mapped, conflict: true };
      }

      offlineDirtyRef.current = false;
      localBaseRevisionRef.current = rev;
      setServerRevision(rev);
      serverRevisionRef.current = rev;
      setConflict(null);
      setSyncError('');
      setListForKey(mapped);
      return { revision: rev, comments: mapped, conflict: false };
    } catch (err) {
      if (err?.name === 'AbortError') return null;
      return null;
    }
  }, [serverSyncEnabled, sessionId, projectHash, storageKey, setListForKey]);

  const sendPutOnceRef = useRef(null);
  const syncQueueRef = useRef(null);
  if (!syncQueueRef.current) {
    syncQueueRef.current = createSerialCommentSyncQueue((list, revOverride, reqEpoch) => (
      sendPutOnceRef.current ? sendPutOnceRef.current(list, revOverride, reqEpoch) : Promise.resolve({ ok: true })
    ));
  }

  useEffect(() => {
    syncQueueRef.current?.reset();
    setConflict(null);
    setSyncError('');
    offlineDirtyRef.current = false;
    submittedSessionRef.current = null;
    if (!serverSyncEnabled) {
      setServerRevision(0);
      serverRevisionRef.current = 0;
      localBaseRevisionRef.current = 0;
      return undefined;
    }
    const ctrl = new AbortController();
    void reloadServerComments({ signal: ctrl.signal });
    return () => {
      ctrl.abort();
      syncQueueRef.current?.reset();
    };
  }, [serverSyncEnabled, sessionId, projectHash, reloadServerComments]);

  const sendPutOnce = useCallback(async (nextList, expectedRevOverride = null, reqEpoch = null) => {
    if (!serverSyncEnabled || readOnly) return { ok: true };
    const isStale = () => reqEpoch !== null && syncQueueRef.current?.getEpoch() !== reqEpoch;
    const expectedRevision = expectedRevOverride !== null ? expectedRevOverride : serverRevisionRef.current;
    const serverPayload = nextList
      .map((item) => toServerArtifactComment(item))
      .filter(Boolean);
    try {
      const url = `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/comments?projectHash=${encodeURIComponent(projectHash)}`;
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comments: serverPayload, expectedRevision }),
      });
      const data = await res.json().catch(() => ({}));
      if (isStale()) return { ok: false, stale: true };
      if (res.status === 409 && data?.code === 'ARTIFACT_COMMENTS_CONFLICT') {
        const latestRev = Number.isSafeInteger(data.revision) ? data.revision : expectedRevision;
        setServerRevision(latestRev);
        serverRevisionRef.current = latestRev;
        // 同步拉取最新服务端评论用于展示合并/覆盖/丢弃选项
        let serverComments = [];
        try {
          const rGet = await fetch(url);
          const dGet = await rGet.json().catch(() => ({}));
          if (rGet.ok && Array.isArray(dGet.comments)) {
            serverComments = dGet.comments
              .map((c) => fromServerArtifactComment(c, artifactMetaMapRef.current))
              .filter(Boolean);
          }
        } catch {}
        if (isStale()) return { ok: false, stale: true };
        setConflict({
          serverRevision: latestRev,
          serverComments,
          localComments: nextList,
        });
        setSyncError('评论列表已被其他窗口更新，请选择刷新合并、覆盖保存或丢弃本地修改');
        return { ok: false, conflict: true, revision: latestRev };
      }
      if (!res.ok || !data?.ok) {
        setSyncError(data?.error || `保存评论失败 (${res.status})`);
        return { ok: false, error: data?.error };
      }
      const nextRev = Number.isSafeInteger(data.revision) ? data.revision : expectedRevision + 1;
      offlineDirtyRef.current = false;
      localBaseRevisionRef.current = nextRev;
      setServerRevision(nextRev);
      serverRevisionRef.current = nextRev;
      setConflict(null);
      setSyncError('');
      return { ok: true, revision: nextRev };
    } catch {
      if (isStale()) return { ok: false, stale: true };
      // 短暂离线：保留 sessionStorage 草稿并标记待恢复对账
      offlineDirtyRef.current = true;
      setSyncError('服务暂时不可用，评论已暂存至当前窗口草稿');
      return { ok: false, offline: true };
    }
  }, [serverSyncEnabled, readOnly, sessionId, projectHash]);
  sendPutOnceRef.current = sendPutOnce;

  const persistToServer = useCallback((nextList, expectedRevOverride = null) => {
    if (!serverSyncEnabled || readOnly) return Promise.resolve({ ok: true });
    return syncQueueRef.current.enqueue(nextList, expectedRevOverride);
  }, [serverSyncEnabled, readOnly]);

  // 同页签实时队列同步：使来源面板、ArtifactDock 与全屏模态共享同一会话评论队列与 #N 徽标
  useEffect(() => {
    const onSync = (e) => {
      const detail = e?.detail;
      if (!detail || detail.storageKey !== storageKey) return;
      const synced = sanitizeStoredInlineComments(detail.list);
      setByStorageKey((prev) => {
        const cur = prev[storageKey];
        if (cur && cur.length === synced.length && cur.every((it, idx) => it.id === synced[idx]?.id)) {
          return prev;
        }
        const next = Object.assign(Object.create(null), prev);
        next[storageKey] = synced;
        return next;
      });
    };
    window.addEventListener(INLINE_COMMENTS_SYNC_EVENT, onSync);
    return () => window.removeEventListener(INLINE_COMMENTS_SYNC_EVENT, onSync);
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
    return { ok: true, targetKey: route.targetKey };
  }, [sessionId, activeSession, isLocked, lockedProjectPath, lockedProjectHash]);

  // 监听左侧芯片被删事件，反向清理关联行内评论
  useEffect(() => {
    const onChipRemoved = (e) => {
      if (readOnly) return;
      const cid = e?.detail?.sourceCommentId;
      if (!cid) return;
      const current = loadStoredComments(storageKey);
      if (!current.some((it) => it.id === cid)) return;
      const nextList = current.filter((it) => it.id !== cid);
      setListForKey(nextList);
      if (serverSyncEnabled) void persistToServer(nextList);
    };
    window.addEventListener('cgui:context-chip-removed', onChipRemoved);
    return () => window.removeEventListener('cgui:context-chip-removed', onChipRemoved);
  }, [storageKey, readOnly, serverSyncEnabled, setListForKey, persistToServer]);

  const resolveChipTargetKey = useCallback(() => {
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
    if (route.matched && route.targetKey) return route.targetKey;
    return focusedComposerKey(state);
  }, [sessionId, activeSession, isLocked, lockedProjectPath, lockedProjectHash]);

  const addComment = useCallback((payload) => {
    if (readOnly) return false;
    const entry = normalizeInlineComment({
      ...payload,
      id: createCommentId(),
      createdAt: Date.now(),
    });
    if (!entry) return false;

    const targetKey = resolveChipTargetKey();
    const isCodeComment = payload?.kind === 'code-comment'
      || (Number.isInteger(entry.startLine) && entry.startLine > 0 && !payload?.blockId && payload?.kind !== 'doc-comment');
    const chipKind = payload?.kind === 'doc-comment'
      ? 'doc-comment'
      : (isCodeComment ? 'code-comment' : 'doc-comment');
    const chipRes = useStore.getState().addDraftContextChip(targetKey, {
      kind: chipKind,
      title: entry.displayName || basenameCrossPlatform(entry.filePath || '') || (chipKind === 'code-comment' ? '代码评论' : '文档评论'),
      subtitle: entry.lineLabel || '',
      note: entry.comment || '',
      snippet: entry.snippet || entry.quote || '',
      filePath: entry.filePath || '',
      lineLabel: entry.lineLabel || '',
      startLine: entry.startLine || null,
      endLine: entry.endLine || null,
      blockId: payload?.blockId || '',
      sourceCommentId: entry.id,
    });
    if (!chipRes.ok && chipRes.reason === 'quota') {
      return false;
    }

    const current = Object.prototype.hasOwnProperty.call(latestListByKeyRef.current, storageKey)
      ? latestListByKeyRef.current[storageKey]
      : (Object.prototype.hasOwnProperty.call(byStorageKey, storageKey)
        ? byStorageKey[storageKey]
        : loadStoredComments(storageKey));
    const nextList = clampInlineComments([...current, entry]);
    setListForKey(nextList);
    if (serverSyncEnabled) void persistToServer(nextList);
    return true;
  }, [readOnly, storageKey, byStorageKey, resolveChipTargetKey, setListForKey, serverSyncEnabled, persistToServer]);

  const deleteComment = useCallback((commentId) => {
    if (readOnly || !commentId) return;
    const current = Object.prototype.hasOwnProperty.call(latestListByKeyRef.current, storageKey)
      ? latestListByKeyRef.current[storageKey]
      : (Object.prototype.hasOwnProperty.call(byStorageKey, storageKey)
        ? byStorageKey[storageKey]
        : loadStoredComments(storageKey));
    const nextList = current.filter((item) => item.id !== commentId);
    setListForKey(nextList);
    if (serverSyncEnabled) void persistToServer(nextList);

    const state = useStore.getState();
    const targetKey = resolveChipTargetKey();
    const list = state.draftContextChips?.[targetKey] || [];
    const hit = list.find((c) => c?.sourceCommentId === commentId);
    if (hit) state.removeDraftContextChip(targetKey, hit.id);
  }, [readOnly, storageKey, byStorageKey, resolveChipTargetKey, setListForKey, serverSyncEnabled, persistToServer]);

  const clearComments = useCallback(() => {
    if (readOnly) return;
    setListForKey([]);
    if (serverSyncEnabled) void persistToServer([]);
  }, [readOnly, setListForKey, serverSyncEnabled, persistToServer]);

  // 监听主输入框真正发送成功回调后才清理已回填的评论草稿
  useEffect(() => {
    const onChatSent = (e) => {
      const target = submittedSessionRef.current;
      if (!target) return;
      const d = e?.detail || {};
      const matchSid = target.sessionId && d.sessionId && target.sessionId === d.sessionId;
      const matchKey = target.targetKey && d.targetKey && target.targetKey === d.targetKey;
      if (matchSid || matchKey) {
        submittedSessionRef.current = null;
        clearComments();
      }
    };
    window.addEventListener(CHAT_MESSAGE_SENT_EVENT, onChatSent);
    return () => window.removeEventListener(CHAT_MESSAGE_SENT_EVENT, onChatSent);
  }, [clearComments]);

  const markSubmittedForAutoClear = useCallback((targetKey) => {
    submittedSessionRef.current = { sessionId: sessionId || null, targetKey: targetKey || null };
  }, [sessionId]);

  const resolveConflictMerge = useCallback(async () => {
    if (!conflict) return;
    const merged = mergeServerAndLocalComments(conflict.serverComments, conflict.localComments);
    setListForKey(merged);
    await persistToServer(merged, conflict.serverRevision);
  }, [conflict, setListForKey, persistToServer]);

  const resolveConflictOverwrite = useCallback(async () => {
    if (!conflict) return;
    setListForKey(conflict.localComments);
    await persistToServer(conflict.localComments, conflict.serverRevision);
  }, [conflict, setListForKey, persistToServer]);

  const resolveConflictDiscard = useCallback(() => {
    if (!conflict) return;
    offlineDirtyRef.current = false;
    localBaseRevisionRef.current = conflict.serverRevision;
    setServerRevision(conflict.serverRevision);
    serverRevisionRef.current = conflict.serverRevision;
    setListForKey(conflict.serverComments);
    setConflict(null);
    setSyncError('');
  }, [conflict, setListForKey]);

  const directFillComment = useCallback((payload) => {
    if (readOnly) return { ok: false };
    const text = formatSingleInlineComment(payload);
    if (!text) return { ok: false };
    return dispatchComposerFill(text);
  }, [readOnly, dispatchComposerFill]);

  const fillAllComments = useCallback(() => {
    if (readOnly) return { ok: false };
    const text = formatInlineCommentsForPrompt(comments);
    if (!text) return { ok: false };
    return dispatchComposerFill(text);
  }, [readOnly, comments, dispatchComposerFill]);

  return {
    scope,
    storageKey,
    sessionKey,
    comments,
    revision: serverRevision,
    conflict,
    syncError,
    addComment,
    deleteComment,
    clearComments,
    directFillComment,
    fillAllComments,
    dispatchComposerFill,
    markSubmittedForAutoClear,
    reloadServerComments,
    resolveConflictMerge,
    resolveConflictOverwrite,
    resolveConflictDiscard,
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
export function InlineCommentComposer({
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
          data-testid="inline-comment-submit-btn"
          onClick={submitAdd}
          disabled={!draft.trim()}
          className="px-2.5 py-0.5 rounded text-[0.75rem] font-body bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 transition-colors shrink-0 whitespace-nowrap"
        >
          添加评论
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

function InlineCommentCard({ item, showTarget = false, onDelete, isOrphanMedia = false, isOutdated = false }) {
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
          {isOrphanMedia && (
            <span className="inline-block text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-px rounded bg-warning/15 text-warning shrink-0">
              缓存已清理
            </span>
          )}
          {isOutdated && (
            <span className="inline-block text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-px rounded bg-warning/15 text-warning shrink-0">
              原文已变更
            </span>
          )}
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
  readOnly = false,
  orphanArtifactIds = null,
  outdatedCommentIds = null,
  defaultExpanded = false,
  className = '',
}) {
  const [expanded, setExpanded] = useState(Boolean(defaultExpanded));
  const count = Array.isArray(comments) ? comments.length : 0;

  useEffect(() => {
    if (count === 0) setExpanded(false);
    else if (defaultExpanded) setExpanded(true);
  }, [count, defaultExpanded]);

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
            disabled={readOnly}
            onClick={onFillAll}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
          >
            {filledFlash ? <Check size={10} /> : <Send size={10} />}
            {filledFlash ? '已回填' : '回填到输入框'}
          </button>
          <button
            type="button"
            disabled={readOnly}
            onClick={onClearAll}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[0.75rem] font-body text-ink-muted hover:text-error hover:bg-error/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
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
            <InlineCommentCard
              key={item.id}
              item={item}
              showTarget
              onDelete={readOnly ? null : onDeleteComment}
              isOrphanMedia={Boolean(orphanArtifactIds && orphanArtifactIds.has(item.targetId))}
              isOutdated={Boolean(outdatedCommentIds && outdatedCommentIds.has(item.id))}
            />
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
  highlightRange = null,
  variant = 'explorer',
}) {
  const lines = useMemo(
    () => String(code ?? '').replace(/\r\n?/g, '\n').split('\n'),
    [code],
  );
  const lineCount = lines.length;
  const isOversized = lineCount > MAX_COMMENTABLE_CODE_LINES;
  const canComment = !isOversized && (typeof onAddComment === 'function' || typeof onDirectFill === 'function');
  const rootRef = useRef(null);

  const resolvedHighlight = useMemo(() => {
    const rawStart = Number(highlightRange?.startLine);
    if (!Number.isInteger(rawStart) || rawStart < 1 || lineCount <= 0) return null;
    const rawEnd = Number.isInteger(Number(highlightRange?.endLine)) && Number(highlightRange?.endLine) >= 1
      ? Number(highlightRange.endLine)
      : rawStart;
    const lo = Math.min(rawStart, rawEnd);
    const hi = Math.max(rawStart, rawEnd);
    const clamped = lo > lineCount || hi > lineCount;
    const start = Math.min(Math.max(1, lo), lineCount);
    const end = Math.min(Math.max(start, hi), lineCount);
    return {
      start,
      end,
      clamped,
      requestedStart: lo,
      requestedEnd: hi,
      nonce: highlightRange?.nonce || `${lo}-${hi}`,
    };
  }, [highlightRange, lineCount]);

  useEffect(() => {
    if (!resolvedHighlight || !rootRef.current) return undefined;
    let rafId = 0;
    rafId = window.requestAnimationFrame(() => {
      const container = rootRef.current;
      if (!container) return;
      if (isOversized) {
        let scroller = container.parentElement;
        while (scroller && scroller !== document.body) {
          const st = getComputedStyle(scroller);
          if (/(auto|scroll|overlay)/.test(st.overflowY) && scroller.scrollHeight > scroller.clientHeight) {
            break;
          }
          scroller = scroller.parentElement;
        }
        if (scroller && scroller.scrollHeight > scroller.clientHeight) {
          const ratio = (resolvedHighlight.start - 1) / Math.max(1, lineCount);
          const targetTop = Math.max(0, Math.round(ratio * scroller.scrollHeight - scroller.clientHeight * 0.3));
          scroller.scrollTop = targetTop;
        }
        return;
      }
      const row = container.querySelector(`[data-comment-line="${resolvedHighlight.start}"]`);
      if (row && typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ block: 'center', behavior: 'auto' });
      }
    });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [resolvedHighlight, isOversized, lineCount]);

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
      <div ref={rootRef} className="min-w-0 max-w-full">
        <div
          data-testid="oversized-code-notice"
          role="status"
          className="px-3 py-1 text-[0.75rem] font-body text-ink-muted border-b border-canvas-deep bg-canvas-warm/60"
        >
          {resolvedHighlight
            ? `文件共 ${lineCount} 行（超过 ${MAX_COMMENTABLE_CODE_LINES} 行），已降级为轻量只读视图并滚动至第 ${resolvedHighlight.start} 行附近。`
            : `文件共 ${lineCount} 行（超过 ${MAX_COMMENTABLE_CODE_LINES} 行），已降级为轻量只读视图。`}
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
      ref={rootRef}
      style={{ containerType: 'inline-size' }}
      className={`min-w-0 max-w-full overflow-x-auto font-mono ${
        isArtifact
          ? 'rounded-md border border-canvas-deep bg-canvas-warm/50 text-[0.8125rem] leading-[1.6] py-1.5'
          : 'text-[0.75rem] leading-6 py-1'
      }`}
    >
      {resolvedHighlight?.clamped && (
        <div
          data-testid="line-jump-clamped-notice"
          role="status"
          className="sticky left-0 z-[2] px-3 py-1 mb-1 text-[0.75rem] font-body text-warning bg-warning/10 border-b border-warning/25"
        >
          目标行号 L{resolvedHighlight.requestedStart} 超出文件总行数（共 {lineCount} 行），已钳位定位至末行 L{lineCount}。
        </div>
      )}
      <div className="min-w-full w-max">
        {lines.map((lineText, idx) => {
          const lineNum = idx + 1;
          const isSelected = selection && lineNum >= selLo && lineNum <= selHi;
          const isJumpHighlighted = Boolean(
            resolvedHighlight && lineNum >= resolvedHighlight.start && lineNum <= resolvedHighlight.end,
          );
          const isCommented = !isSelected && commentedLines.has(lineNum);
          const rowComments = commentsByEndLine.get(lineNum);
          const showComposer = canComment && selection && selHi === lineNum;

          return (
            <React.Fragment key={lineNum}>
              <div
                data-comment-line={String(lineNum)}
                data-comment-selected={isSelected ? '1' : undefined}
                data-comment-annotated={isCommented ? '1' : undefined}
                data-jump-highlight={isJumpHighlighted ? '1' : undefined}
                className={`group flex items-stretch min-h-[24px] min-w-full transition-colors ${
                  isSelected
                    ? 'bg-accent-subtle/75'
                    : isJumpHighlighted
                      ? 'bg-accent-subtle/85 shadow-[inset_3px_0_0_var(--color-accent)]'
                      : isCommented
                        ? 'bg-accent-subtle/30 hover:bg-accent-subtle/45'
                        : 'hover:bg-canvas-warm/70'
                }`}
              >
                <div
                  className={`sticky left-0 z-[1] flex items-center justify-end gap-1 select-none shrink-0 border-r border-canvas-deep/70 pl-1 pr-2 ${
                    isSelected || isJumpHighlighted
                      ? 'bg-accent-subtle'
                      : isArtifact
                        ? 'bg-canvas-warm'
                        : 'bg-canvas-warm/90'
                  }`}
                >
                  {canComment && (
                    <span className="w-[22px] h-[22px] inline-flex items-center justify-center shrink-0">
                      <button
                        type="button"
                        data-testid="code-line-comment-btn"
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
                        className={`w-5 h-5 rounded-full inline-flex items-center justify-center bg-accent text-on-accent shadow-sm ring-1 ring-accent/40 hover:brightness-110 hover:scale-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 transition-all shrink-0 ${
                          isSelected
                            ? 'opacity-100 ring-2 ring-accent/50'
                            : 'opacity-0 max-md:opacity-85 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100'
                        }`}
                      >
                        <Plus size={12} strokeWidth={2.5} />
                      </button>
                    </span>
                  )}
                  <span
                    data-testid="code-line-number"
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
                    className="text-right text-ink-faint tabular-nums leading-[22px] shrink-0"
                  >
                    {lineNum}
                  </span>
                </div>
                <span className="px-3 text-ink whitespace-pre flex-1 flex items-center">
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
  const triggerBtnRef = useRef(null);
  const [trigger, setTrigger] = useState(null); // { text, fixedTop, fixedLeft, zoneTop } | null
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
      if (!c || c.startLine || c.elementSelector) return false;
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

    // 计算视口与全部可滚动/裁剪祖先的交集可视框，防止浮动按钮溢出视口或面板
    let visTop = 0;
    let visLeft = 0;
    let visRight = window.innerWidth;
    let visBottom = window.innerHeight;
    let cur = root.parentElement;
    while (cur && cur !== document.documentElement) {
      const cs = getComputedStyle(cur);
      const oy = cs.overflowY;
      const ox = cs.overflowX;
      if (/(auto|scroll|hidden|clip|overlay)/.test(oy) || /(auto|scroll|hidden|clip|overlay)/.test(ox)) {
        const cr = cur.getBoundingClientRect();
        if (cr.width > 0 && cr.height > 0) {
          if (/(auto|scroll|hidden|clip|overlay)/.test(oy)) {
            visTop = Math.max(visTop, cr.top);
            visBottom = Math.min(visBottom, cr.bottom);
          }
          if (/(auto|scroll|hidden|clip|overlay)/.test(ox)) {
            visLeft = Math.max(visLeft, cr.left);
            visRight = Math.min(visRight, cr.right);
          }
        }
      }
      cur = cur.parentElement;
    }

    // 选区完全滚出可视区域时自动隐藏
    if (
      visBottom <= visTop
      || visRight <= visLeft
      || box.bottom < visTop + 2
      || box.top > visBottom - 2
      || box.right < visLeft + 2
      || box.left > visRight - 2
    ) {
      setTrigger(null);
      return;
    }

    const btnW = 86 * z;
    const btnH = 34 * z;
    const gap = 8 * z;
    const pad = 6 * z;

    const topAbove = box.top - btnH - gap;
    const topBelow = box.bottom + gap;
    let fixedTopPx = topAbove >= visTop + pad ? topAbove : topBelow;
    fixedTopPx = Math.max(visTop + pad, Math.min(fixedTopPx, Math.max(visTop + pad, visBottom - btnH - pad)));

    const centerLeft = box.left + (box.width - btnW) / 2;
    const fixedLeftPx = Math.max(visLeft + pad, Math.min(centerLeft, Math.max(visLeft + pad, visRight - btnW - pad)));

    const relTopAbove = (box.top - zoneRect.top) / z - 36;
    const relTopBelow = (box.bottom - zoneRect.top) / z + 6;
    const zoneTop = relTopAbove >= 4 ? relTopAbove : Math.max(4, relTopBelow);

    setTrigger({
      text: selectedText,
      fixedTop: fixedTopPx / z,
      fixedLeft: fixedLeftPx / z,
      zoneTop,
    });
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

  // 按需挂载全局滚动/缩放/外部点击/失焦/Esc 监听：仅浮钮可见且未打开评论框时激活，关闭或卸载即全量解绑
  const triggerVisible = Boolean(canComment && trigger && !activeSelection);
  useEffect(() => {
    if (!triggerVisible) return undefined;
    let rafId = 0;
    const scheduleUpdate = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (!activeSelectionRef.current) updateSelectionTrigger();
      });
    };
    const onOutsideMouseDown = (e) => {
      const target = e.target;
      if (triggerBtnRef.current && target && triggerBtnRef.current.contains(target)) return;
      if (target?.closest?.('[data-inline-comment-ui="1"]')) return;
      setTrigger(null);
    };
    const onWindowBlur = () => {
      setTrigger(null);
    };
    const onTriggerEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      setTrigger(null);
      try {
        window.getSelection?.()?.removeAllRanges?.();
      } catch {}
    };

    window.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true });
    window.addEventListener('resize', scheduleUpdate, { passive: true });
    window.addEventListener('mousedown', onOutsideMouseDown, true);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('keydown', onTriggerEsc, true);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', scheduleUpdate, true);
      window.removeEventListener('resize', scheduleUpdate);
      window.removeEventListener('mousedown', onOutsideMouseDown, true);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('keydown', onTriggerEsc, true);
    };
  }, [triggerVisible, updateSelectionTrigger]);

  const openSelectionComposer = () => {
    if (!canComment || !trigger) return;
    setActiveSelection({ text: trigger.text, top: trigger.zoneTop });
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

      {triggerVisible && typeof document !== 'undefined' && createPortal(
        <button
          ref={triggerBtnRef}
          type="button"
          data-testid="selection-comment-trigger"
          data-inline-comment-ui="1"
          style={{ top: `${trigger.fixedTop}px`, left: `${trigger.fixedLeft}px` }}
          onMouseDown={(e) => {
            // 阻止 mousedown 先清掉浏览器原生选区导致 selectionchange 提前卸载按钮
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={(e) => {
            e.stopPropagation();
            openSelectionComposer();
          }}
          className="fixed z-[9990] inline-flex items-center gap-1 min-h-[30px] px-3 py-1.5 rounded-full bg-accent text-on-accent text-[0.8125rem] font-medium font-body shadow-popover ring-1 ring-white/25 hover:brightness-110 active:scale-95 transition-all whitespace-nowrap"
        >
          <Plus size={14} strokeWidth={2.5} />
          <span>评论</span>
        </button>,
        document.body,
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
