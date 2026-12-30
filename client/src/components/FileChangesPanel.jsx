import React, { useEffect, useMemo, useState, useRef, useCallback } from 'react';
import { FileText, Edit3, Terminal, RefreshCw, ChevronDown, ChevronRight, ExternalLink, RotateCcw, Check, Eye, EyeOff, MessageSquare, Send, Trash2 } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { DiffViewer } from './DiffViewer.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { createLatestGate } from '../utils/latestRequest.js';
import {
  FILE_RESTORE_NO_BACKUP, fileRestoreBlockedText, fileRestoreConfirmText, fileRestoreAfterGit, fileRestoreResult, fileRestoreFailedText,
} from '../utils/historyOps.js';
import { usePanelScope } from './PanelScopeContext.jsx';
import { detectDuplicateBasenames, formatSmartFileParts } from '../utils/fileLabel.js';
import { basenameCrossPlatform } from '../utils/contextChips.js';
import { getLayoutDim, useBoundaryDrag } from '../hooks/useBoundaryDrag.js';
import {
  formatAnnotationsForPrompt,
  clampSessionAnnotations,
  normalizeAnnotationEntry,
  sanitizeStoredAnnotations,
  resolveComposerTargetKey,
} from '../utils/diffAnnotations.js';

const ANNOTATION_STORAGE_PREFIX = 'cgui-diff-annotations-';
const EMPTY_ANNOTATIONS = Object.freeze([]);

function loadSessionAnnotations(sid) {
  if (!sid) return [];
  try {
    const raw = sessionStorage.getItem(`${ANNOTATION_STORAGE_PREFIX}${sid}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return sanitizeStoredAnnotations(parsed);
  } catch {
    return [];
  }
}

function persistSessionAnnotations(sid, list) {
  if (!sid) return;
  try {
    const key = `${ANNOTATION_STORAGE_PREFIX}${sid}`;
    const safeList = sanitizeStoredAnnotations(list);
    if (safeList.length === 0) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(safeList));
  } catch {}
}

function createAnnotationId() {
  return globalThis.crypto?.randomUUID?.() || `ann-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatTime(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function reviewKey(change) {
  return change.id || `${change.type}:${change.file || change.command}:${change.timestamp}:${change.uuid || ''}`;
}

// 按回合(turnIndex)把变更分组。同一文件在不同回合的修改会落到不同组,用户一眼就能看出
// "这次改动是哪轮对话、对应我哪条消息"产生的。组间按 turnIndex **倒序**(最新回合在最
// 上),方便从最新变更开始往回滚;组内保持原始顺序。
function groupByTurn(changes) {
  const byIndex = new Map();
  for (const c of changes) {
    const ti = c.turnIndex ?? 0;
    if (!byIndex.has(ti)) {
      byIndex.set(ti, { turnIndex: ti, turnPrompt: c.turnPrompt || '', turnTs: c.turnTs || c.timestamp, items: [] });
    }
    byIndex.get(ti).items.push(c);
  }
  return [...byIndex.values()].sort((a, b) => b.turnIndex - a.turnIndex);
}

function ChangeItem({
  change,
  duplicateBasenames,
  sessionId,
  projectHash,
  reviewed,
  onToggleReviewed,
  annotations = EMPTY_ANNOTATIONS,
  onAddAnnotation,
  onDeleteAnnotation,
  forceExpandNonce = 0,
  forceExpandScroll = true,
}) {
  const [expanded, setExpanded] = useState(false);
  const itemRef = useRef(null);
  useEffect(() => {
    if (forceExpandNonce > 0) {
      setExpanded(true);
      if (forceExpandScroll) {
        try { itemRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch {}
      }
    }
  }, [forceExpandNonce, forceExpandScroll]);
  const [busy, setBusy] = useState(null);
  const [reverted, setReverted] = useState(false);
  // AZ13:回滚成功原本只把 hover-only 图标变勾,鼠标移开就看不见 → 用户感知不到成功。
  // 加一条短暂常显的成功文案。
  const [flash, setFlash] = useState(''); // '' | 闪字文字(恢复成功后显示 2.6s)
  const flashTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(flashTimerRef.current), []);
  // 两条链路语义不同:git = 恢复到最近一次提交(丢弃全部未提交修改);原生备份 = 恢复到这一轮之前。
  // 闪字按实际走的链路与结果如实写(接口 3.1.6),别都说"已恢复"。
  const markReverted = (text) => {
    setReverted(true);
    setFlash(text);
    clearTimeout(flashTimerRef.current); // 连续恢复:清旧 timer,新提示拿满 2.6s
    flashTimerRef.current = setTimeout(() => setFlash(''), 2600);
  };

  // r228(接口 3.1.6、3.2.3):会话编号、工作区标识、这一轮的编号(messageUuid)都来自本条目与面板参数,点下时记下,
  // 之后的请求不读当前选中的会话。
  const revert = async (e) => {
    e.stopPropagation();
    // Bash 改的文件命令行没有为它保存备份:不发请求,直接提示。子代理改的文件照样确认、走 git(测试锁定后补定)。
    const blocked = fileRestoreBlockedText(change);
    if (blocked) { confirmDialog(blocked); return; }
    if (!change.file) return;
    const file = change.file;
    const messageUuid = typeof change.messageUuid === 'string' && change.messageUuid ? change.messageUuid : null;
    if (!(await confirmDialog(fileRestoreConfirmText(file, change), { danger: true }))) return;
    setBusy('revert');
    try {
      // 链路1:git checkout HEAD。不传 allowDeleteUntracked:不归 git 管的文件(不在仓库里回 400、未跟踪回 409)
      // 与其余非 200 结果:主对话的改动落到链路2,由这一轮的备份决定「恢复原内容」还是「这一轮新建才删」;
      // 子代理改的文件命令行没有为它保存备份,只提示、不走链路2(fileRestoreAfterGit)。
      const res = await fetch('/api/file/revert', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file }),
      });
      const afterGit = fileRestoreAfterGit(change, res.ok);
      if (afterGit.flash) { markReverted(afterGit.flash); return; }
      if (afterGit.alert) { confirmDialog(afterGit.alert); return; }
      // 链路2:这一轮的原生备份(3.2.3)。条目没有 messageUuid(开启原生快照之前的回合等)不发请求。
      if (!messageUuid) { confirmDialog(FILE_RESTORE_NO_BACKUP); return; }
      const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/restore-file`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectHash, messageUuid, file }),
      });
      // 非 JSON 应答(网关 5xx HTML)容错为 {},按状态码给失败句。
      const out = fileRestoreResult({ status: r.status, body: await r.json().catch(() => ({})) });
      if (out.flash) markReverted(out.flash);
      else confirmDialog(out.alert);
      // 请求抛错:子代理改的文件按 git 没恢复处理(只发了 git 这一个请求),其余写「恢复失败：<原因>」。
    } catch (err) { confirmDialog(fileRestoreAfterGit(change, false).alert || fileRestoreFailedText(err.message)); }
    finally { setBusy(null); }
  };

  const open = async (e) => {
    e.stopPropagation();
    if (!change.file) return;
    setBusy('open');
    try {
      await fetch('/api/file/open', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: change.file }),
      });
    } catch {}
    setBusy(null);
  };

  const icon = change.type === 'edit' ? Edit3 : change.type === 'write' ? FileText : Terminal;
  const Icon = icon;
  const isBash = change.type === 'bash';
  const fileParts = !isBash ? formatSmartFileParts(change.file || '', duplicateBasenames) : null;
  const bashLabel = isBash ? change.command?.slice(0, 80) : '';
  const detail = isBash ? change.command : change.file;

  return (
    <div ref={itemRef} className={`group border rounded-lg overflow-hidden animate-fade-up ${reviewed ? 'border-success/25 bg-success/5' : 'border-canvas-deep'}`}>
      <div
        role="button"
        tabIndex={0}
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-2 px-3 py-2 hover:bg-canvas-warm/60 transition-colors text-left cursor-pointer"
      >
        {expanded ? (
          <ChevronDown size={14} className="text-ink-faint shrink-0" />
        ) : (
          <ChevronRight size={14} className="text-ink-faint shrink-0" />
        )}
        <Icon size={14} className={`shrink-0 ${isBash ? 'text-warning/70' : 'text-accent/60'}`} />
        {isBash ? (
          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-mono truncate flex-1" title={detail || ''}>
            {bashLabel}
          </span>
        ) : (
          <span
            className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-mono flex items-baseline min-w-0 flex-1 overflow-hidden"
            title={fileParts?.fullPath || detail || ''}
          >
            {fileParts?.parentDir && (
              <span className="text-ink-faint shrink-0">{fileParts.parentDir}/</span>
            )}
            <span className="truncate min-w-0">{fileParts?.stem || change.file}</span>
            {fileParts?.ext && <span className="shrink-0">{fileParts.ext}</span>}
            {change.editIndex != null && (
              <span className="shrink-0 text-ink-faint">{` #${change.editIndex + 1}`}</span>
            )}
          </span>
        )}
        {change.subagent && (
          <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-px rounded bg-canvas-deep text-ink-faint shrink-0" title={`来自子代理 ${change.subagent}`}>子代理</span>
        )}
        {change.diff && (
          <span className="flex items-center gap-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono shrink-0">
            {change.deletions > 0 && <span className="text-red-500">-{change.deletions}</span>}
            {change.additions > 0 && <span className="text-green-600">+{change.additions}</span>}
          </span>
        )}
        {annotations.length > 0 && (
          <span
            className="inline-flex items-center gap-0.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-accent bg-accent-subtle px-1 rounded shrink-0"
            title={`该文件变更含 ${annotations.length} 条批注`}
          >
            <MessageSquare size={14} />
            {annotations.length}
          </span>
        )}
        {flash && (
          <span className="flex items-center gap-0.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-success shrink-0 animate-fade-up">
            <Check size={14} /> {flash}
          </span>
        )}
        <span className="flex items-center gap-1 shrink-0">
          <button
            onClick={(e) => { e.stopPropagation(); onToggleReviewed(change); }}
            className={`p-1 rounded transition-colors ${reviewed ? 'bg-success/10 hover:bg-success/15' : 'cg-hover-strong'}`}
            title={reviewed ? '标记为未审查' : '标记为已审查'}
          >
            {reviewed ? <EyeOff size={14} className="text-success" /> : <Eye size={14} className="text-ink-muted" />}
          </button>
          {change.file && (
            <span className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
            <button onClick={open} disabled={busy === 'open'}
              className="p-1 cg-hover-strong rounded" title="在编辑器中打开">
              <ExternalLink size={14} className="text-ink-muted" />
            </button>
            <button onClick={revert} disabled={busy === 'revert' || reverted}
              className="p-1 hover:bg-error/15 rounded" title={reverted ? '已恢复' : '恢复到 git HEAD'}>
              {reverted
                ? <Check size={14} className="text-success" />
                : <RotateCcw size={14} className={busy === 'revert' ? 'text-ink-faint animate-spin' : 'text-error'} />}
            </button>
            </span>
          )}
        </span>
        <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-mono shrink-0">
          {formatTime(change.timestamp)}
        </span>
      </div>

      {expanded && (
        <div className="border-t border-canvas-deep p-3 space-y-2 animate-fade-in bg-canvas">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
            类型: {change.type === 'edit' ? '编辑' : change.type === 'write' ? '写入' : '命令'}
          </div>
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-mono break-all">
            {detail}
          </div>
          {change.diff ? (
            <div className="border border-canvas-sunken rounded-md overflow-hidden">
              <DiffViewer
                diff={change.diff}
                maxHeight="max-h-96"
                annotations={annotations}
                onAddAnnotation={onAddAnnotation}
                onDeleteAnnotation={onDeleteAnnotation}
                filePath={change.file}
              />
            </div>
          ) : change.type === 'bash' ? (
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body bg-canvas-warm border border-canvas-sunken rounded p-2">
              该命令可能修改文件，但无法从命令文本可靠生成逐文件 diff。请结合 Git 面板或文件树确认实际变更。
            </div>
          ) : null}
          {!change.diff && change.type === 'edit' && change.oldPreview && (
            <div>
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body mb-1">旧内容:</div>
              <pre className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas-warm border border-canvas-sunken rounded p-2 font-mono text-ink-muted overflow-x-auto max-h-24">
                {change.oldPreview}
              </pre>
            </div>
          )}
          {!change.diff && change.preview && (
            <div>
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body mb-1">
                {change.type === 'edit' ? '新内容:' : '内容预览:'}
              </div>
              <pre className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas-warm border border-canvas-sunken rounded p-2 font-mono text-ink-muted overflow-x-auto max-h-24">
                {change.preview}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function FileChangesPanel({ sessionId, projectHash }) {
  const [changes, setChanges] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [reviewedMap, setReviewedMap] = useState({});
  const [focusExpandMap, setFocusExpandMap] = useState({});
  const [focusNotice, setFocusNotice] = useState('');
  const pendingFocusRef = useRef(
    typeof window !== 'undefined' && window.__cguiPendingChangesFocus
      ? window.__cguiPendingChangesFocus
      : null,
  );
  const storageKey = sessionId ? `cgui-file-review-${sessionId}` : null;

  // r329: 按 sessionId 隔离存储 Diff 行内批注（Map 结构 + sessionStorage 持久化），
  // 切换会话首帧即按新 sessionId 读取，避免跨会话串扰或旧帧闪现。
  const [annotationsBySession, setAnnotationsBySession] = useState(() => (
    sessionId ? { [sessionId]: loadSessionAnnotations(sessionId) } : {}
  ));

  useEffect(() => {
    if (!sessionId) return;
    setAnnotationsBySession((prev) => (
      Object.prototype.hasOwnProperty.call(prev, sessionId)
        ? prev
        : { ...prev, [sessionId]: loadSessionAnnotations(sessionId) }
    ));
  }, [sessionId]);

  const sessionAnnotations = useMemo(() => {
    if (!sessionId) return EMPTY_ANNOTATIONS;
    if (Object.prototype.hasOwnProperty.call(annotationsBySession, sessionId)) {
      return annotationsBySession[sessionId];
    }
    return loadSessionAnnotations(sessionId);
  }, [sessionId, annotationsBySession]);

  const annotationsByChange = useMemo(() => {
    const map = new Map();
    for (const ann of sessionAnnotations) {
      if (!ann || !ann.changeKey) continue;
      if (!map.has(ann.changeKey)) map.set(ann.changeKey, []);
      map.get(ann.changeKey).push(ann);
    }
    return map;
  }, [sessionAnnotations]);

  const [filledFlash, setFilledFlash] = useState(false);
  const [fillWarning, setFillWarning] = useState('');
  const filledTimerRef = useRef(null);
  const warningTimerRef = useRef(null);
  useEffect(() => () => {
    clearTimeout(filledTimerRef.current);
    clearTimeout(warningTimerRef.current);
  }, []);
  useEffect(() => {
    setFilledFlash(false);
    setFillWarning('');
    clearTimeout(filledTimerRef.current);
    clearTimeout(warningTimerRef.current);
  }, [sessionId]);

  const resolveDiffChipTargetKey = useCallback(() => {
    const state = useStore.getState();
    const route = resolveComposerTargetKey({
      sessionId,
      paneSessions: state.paneSessions,
      paneCount: state.paneCount,
      activeTabIndex: state.activeTabIndex,
      selectedSession: state.selectedSession,
    });
    return route.matched && route.targetKey ? route.targetKey : null;
  }, [sessionId]);

  const addAnnotation = useCallback((changeKey, fallbackFilePath, payload) => {
    if (!sessionId) return;
    const entry = normalizeAnnotationEntry({
      id: createAnnotationId(),
      changeKey,
      filePath: payload?.filePath || fallbackFilePath || '',
      lineLabel: payload?.lineLabel || '',
      startRowIndex: payload?.startRowIndex,
      endRowIndex: payload?.endRowIndex,
      startLine: payload?.startLine,
      snippet: payload?.snippet || '',
      comment: payload?.comment,
      createdAt: Date.now(),
    });
    if (!entry) return;
    setAnnotationsBySession((prev) => {
      const current = Object.prototype.hasOwnProperty.call(prev, sessionId)
        ? prev[sessionId]
        : loadSessionAnnotations(sessionId);
      const next = clampSessionAnnotations([...current, entry]);
      persistSessionAnnotations(sessionId, next);
      return { ...prev, [sessionId]: next };
    });
    // r347: Diff 批注实时同步至左侧输入框折叠芯片
    const tk = resolveDiffChipTargetKey();
    if (tk) {
      const base = basenameCrossPlatform(entry.filePath) || 'Diff';
      const title = entry.lineLabel ? `${base} ${entry.lineLabel}` : base;
      useStore.getState().addDraftContextChip(tk, {
        kind: 'code-comment',
        title,
        subtitle: entry.filePath,
        filePath: entry.filePath,
        lineLabel: entry.lineLabel || '',
        startLine: entry.startLine || null,
        note: entry.comment || '',
        snippet: entry.snippet || '',
        sourceCommentId: entry.id,
      });
    }
  }, [sessionId, resolveDiffChipTargetKey]);

  const deleteAnnotation = useCallback((annotationId) => {
    if (!sessionId || !annotationId) return;
    setAnnotationsBySession((prev) => {
      const current = Object.prototype.hasOwnProperty.call(prev, sessionId)
        ? prev[sessionId]
        : loadSessionAnnotations(sessionId);
      const next = current.filter((a) => a.id !== annotationId);
      persistSessionAnnotations(sessionId, next);
      return { ...prev, [sessionId]: next };
    });
    const tk = resolveDiffChipTargetKey();
    if (tk) {
      const chips = useStore.getState().draftContextChips?.[tk] || [];
      for (const ch of chips) {
        if (ch?.sourceCommentId === annotationId) {
          useStore.getState().removeDraftContextChip(tk, ch.id);
        }
      }
    }
  }, [sessionId, resolveDiffChipTargetKey]);

  // 反向同步：芯片删除时同步删除对应 Diff 批注
  useEffect(() => {
    if (!sessionId) return undefined;
    const onChipRemoved = (e) => {
      const srcId = e?.detail?.sourceCommentId;
      if (!srcId) return;
      setAnnotationsBySession((prev) => {
        const current = Object.prototype.hasOwnProperty.call(prev, sessionId)
          ? prev[sessionId]
          : loadSessionAnnotations(sessionId);
        if (!current.some((a) => a.id === srcId)) return prev;
        const next = current.filter((a) => a.id !== srcId);
        persistSessionAnnotations(sessionId, next);
        return { ...prev, [sessionId]: next };
      });
    };
    window.addEventListener('cgui:context-chip-removed', onChipRemoved);
    return () => window.removeEventListener('cgui:context-chip-removed', onChipRemoved);
  }, [sessionId]);

  const clearAnnotations = useCallback(() => {
    if (!sessionId) return;
    const prevIds = new Set(sessionAnnotations.map((a) => a.id));
    persistSessionAnnotations(sessionId, []);
    setAnnotationsBySession((prev) => ({ ...prev, [sessionId]: [] }));
    const tk = resolveDiffChipTargetKey();
    if (tk && prevIds.size > 0) {
      const chips = useStore.getState().draftContextChips?.[tk] || [];
      for (const ch of chips) {
        if (ch?.sourceCommentId && prevIds.has(ch.sourceCommentId)) {
          useStore.getState().removeDraftContextChip(tk, ch.id);
        }
      }
    }
  }, [sessionId, sessionAnnotations, resolveDiffChipTargetKey]);

  const fillAnnotationsToComposer = useCallback(() => {
    if (!sessionAnnotations.length) return;
    const state = useStore.getState();
    const route = resolveComposerTargetKey({
      sessionId,
      paneSessions: state.paneSessions,
      paneCount: state.paneCount,
      activeTabIndex: state.activeTabIndex,
      selectedSession: state.selectedSession,
    });
    if (!route.matched || !route.targetKey) {
      setFillWarning('请先在主区打开该会话后再回填');
      clearTimeout(warningTimerRef.current);
      warningTimerRef.current = setTimeout(() => setFillWarning(''), 3000);
      return;
    }
    setFillWarning('');
    clearTimeout(warningTimerRef.current);
    // r347: 统一将尚未入栏的批注以折叠芯片加入目标会话，绝不向输入框倾倒大段 Markdown 文本
    const existing = state.draftContextChips?.[route.targetKey] || [];
    const existingSrcIds = new Set(existing.map((c) => c?.sourceCommentId).filter(Boolean));
    for (const entry of sessionAnnotations) {
      if (existingSrcIds.has(entry.id)) continue;
      const base = basenameCrossPlatform(entry.filePath) || 'Diff';
      const title = entry.lineLabel ? `${base} ${entry.lineLabel}` : base;
      state.addDraftContextChip(route.targetKey, {
        kind: 'code-comment',
        title,
        subtitle: entry.filePath,
        filePath: entry.filePath,
        lineLabel: entry.lineLabel || '',
        startLine: entry.startLine || null,
        note: entry.comment || '',
        snippet: entry.snippet || '',
        sourceCommentId: entry.id,
      });
    }
    try {
      window.dispatchEvent(new CustomEvent('cgui:focus-composer', { detail: { key: route.targetKey } }));
    } catch { /* ignore */ }
    setFilledFlash(true);
    clearTimeout(filledTimerRef.current);
    filledTimerRef.current = setTimeout(() => setFilledFlash(false), 1500);
  }, [sessionAnnotations, sessionId]);

  useEffect(() => {
    if (!storageKey) { setReviewedMap({}); return; }
    try {
      setReviewedMap(JSON.parse(localStorage.getItem(storageKey) || '{}'));
    } catch {
      setReviewedMap({});
    }
  }, [storageKey]);

  const saveReviewedMap = (next) => {
    setReviewedMap(next);
    if (storageKey) {
      try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch {}
    }
  };

  const toggleReviewed = (change) => {
    const key = reviewKey(change);
    const next = { ...reviewedMap };
    if (next[key]) delete next[key];
    else next[key] = { reviewedAt: new Date().toISOString() };
    saveReviewedMap(next);
  };

  // r146 R7:面板跟随活动窗格,会话一换就重取;先发的那次(上一个会话)可能晚回来。
  // 只认最新一次请求,过期响应一律丢弃(否则列出的是另一个会话的改动,撤销却按当前会话做)。
  const latestFetchRef = useRef(null);
  if (!latestFetchRef.current) latestFetchRef.current = createLatestGate();
  const fetchChanges = async () => {
    const isLatest = latestFetchRef.current.begin();
    if (!sessionId || !projectHash) return;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(
        `/api/sessions/${sessionId}/file-changes?projectHash=${encodeURIComponent(projectHash)}`
      );
      // Server may return a 5xx HTML error page; .json() would throw and a
      // non-array body would crash the .map() below. Coerce to [] defensively.
      // 5xx 时置 error 态而非空列表——"该会话没有文件变更记录"会让用户误以为
      // AI 没改任何文件。
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        if (!isLatest()) return;
        setLoadError(d.error || `${res.status}`);
        setChanges([]);
      } else {
        const data = await res.json().catch(() => []);
        if (!isLatest()) return;
        setChanges(Array.isArray(data) ? data : []);
      }
    } catch (err) {
      if (!isLatest()) return;
      console.error('Failed to fetch file changes:', err);
      setLoadError(err.message);
    }
    setLoading(false);
  };

  useEffect(() => { fetchChanges(); }, [sessionId, projectHash]);

  // r349 M6 / r355: 监听回复末尾审查条 cgui:changes-focus，按绝对路径 → 相对路径 → 文件名三级精确降级展开同文件全部修改（仅界面最顶一条触发滚动）
  const applyPendingFocus = useCallback((target, list) => {
    if (!target || !Array.isArray(list)) return;
    if (target.sessionId && sessionId && target.sessionId !== sessionId) return;
    const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '').toLowerCase();
    const targetFp = norm(target.filePath);
    const targetRel = norm(target.relPath);
    const targetName = String(target.fileName || '').trim().toLowerCase();
    const hasDirHint = targetFp.includes('/') || targetRel.includes('/');
    const fileItems = list.filter((c) => c && c.type !== 'bash' && c.file);
    let hits = [];
    if (targetFp) {
      hits = fileItems.filter((c) => norm(c.file) === targetFp);
    }
    if (hits.length === 0 && targetRel) {
      hits = fileItems.filter((c) => {
        const cf = norm(c.file);
        if (targetRel.includes('/')) return cf === targetRel || cf.endsWith(`/${targetRel}`);
        if (targetFp.includes('/')) return cf === targetRel;
        return cf === targetRel || cf.endsWith(`/${targetRel}`);
      });
    }
    if (hits.length === 0 && targetName && !hasDirHint) {
      hits = fileItems.filter((c) => {
        const cf = norm(c.file);
        return cf === targetName || cf.endsWith(`/${targetName}`);
      });
    }
    pendingFocusRef.current = null;
    if (typeof window !== 'undefined') delete window.__cguiPendingChangesFocus;
    if (hits.length === 0) {
      setFocusNotice(`未能匹配到「${target.fileName || target.relPath || target.filePath || '目标文件'}」的逐行 Diff（可能已被删除或无可比对快照）`);
      return;
    }
    const topHit = groupByTurn(hits)[0]?.items?.[0] || hits[0];
    const topScrollKey = reviewKey(topHit);
    setFocusExpandMap((prev) => {
      const next = { ...prev };
      for (const h of hits) {
        const key = reviewKey(h);
        const prevEntry = prev[key];
        const prevSeq = typeof prevEntry === 'number' ? prevEntry : (prevEntry?.seq || 0);
        next[key] = { seq: prevSeq + 1, scroll: key === topScrollKey };
      }
      return next;
    });
    const anyDiff = hits.some((h) => Boolean(h.diff));
    setFocusNotice(anyDiff ? '' : `「${target.fileName || hits[0].file}」暂无逐行 Diff，已展开变更摘要`);
  }, [sessionId]);

  useEffect(() => {
    const onFocus = (e) => {
      const d = e?.detail;
      if (!d) return;
      pendingFocusRef.current = d;
      if (!loading) applyPendingFocus(d, changes);
    };
    window.addEventListener('cgui:changes-focus', onFocus);
    return () => window.removeEventListener('cgui:changes-focus', onFocus);
  }, [loading, changes, applyPendingFocus]);

  useEffect(() => {
    if (!loading && pendingFocusRef.current) {
      applyPendingFocus(pendingFocusRef.current, changes);
    }
  }, [loading, changes, applyPendingFocus]);

  const duplicateBasenames = useMemo(
    () => detectDuplicateBasenames(
      changes.filter((c) => c && c.type !== 'bash' && c.file).map((c) => c.file),
    ),
    [changes],
  );

  const splitRootRef = useRef(null);
  const [panelW, setPanelW] = useState(0);
  const [listPaneW, setListPaneW] = useState(() => getLayoutDim('subChangesW', 180));
  useEffect(() => {
    const el = splitRootRef.current;
    if (!el) return undefined;
    const measure = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      const w = Math.round(el.clientWidth || 0);
      if (w > 0) setPanelW((prev) => (prev === w ? prev : w));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('cgui:resize-end', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', measure);
    };
  }, [loading, loadError, changes.length]);
  useEffect(() => {
    const onReset = () => {
      setListPaneW(180);
      splitRootRef.current?.style?.setProperty('--cgui-dim-sub-changes-w', '180px');
    };
    window.addEventListener('cgui:layout-dims-reset', onReset);
    return () => window.removeEventListener('cgui:layout-dims-reset', onReset);
  }, []);
  const changesSplitDrag = useBoundaryDrag({
    axis: 'x',
    dimKey: 'subChangesW',
    cssVar: '--cgui-dim-sub-changes-w',
    targetRef: splitRootRef,
    min: 120,
    max: 360,
    defaultValue: 180,
    getStartValue: () => listPaneW,
    onCommit: (nextW) => setListPaneW(nextW),
    onReset: (defW) => setListPaneW(defW),
  });

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <RefreshCw size={14} className="text-ink-faint animate-spin" />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="text-[length:var(--fs-ui)] leading-[1.2] text-red-600 font-body py-6 text-center px-4">
        变更记录加载失败：{loadError}
        <button onClick={() => fetchChanges()} className="block mx-auto mt-2 text-accent hover:underline">重试</button>
      </div>
    );
  }

  if (changes.length === 0) {
    return (
      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-6 text-center">
        该会话没有文件变更记录
      </div>
    );
  }

  const wideTwoCol = panelW >= 520;
  const groupedChanges = groupByTurn(changes);

  const mainDiffColumn = (
    <div className="space-y-1.5 min-w-0">
      <div className="flex items-center justify-between mb-2">
        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono">
          {changes.filter((change) => reviewedMap[reviewKey(change)]).length}/{changes.length} 已审查
        </span>
        <div className="flex items-center gap-1">
          <button
            onClick={() => {
              const next = {};
              for (const change of changes) next[reviewKey(change)] = { reviewedAt: new Date().toISOString() };
              saveReviewedMap(next);
            }}
            className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint hover:text-ink-muted font-body px-1 py-0.5 rounded hover:bg-canvas-warm"
          >
            完成审查
          </button>
          <button
            onClick={fetchChanges}
            className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint hover:text-ink-muted font-body p-1 rounded hover:bg-canvas-warm"
            title="刷新"
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>
      {focusNotice && (
        <div role="status" data-testid="file-changes-focus-notice" className="mb-2 rounded-md border border-canvas-deep bg-canvas-warm/70 px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
          {focusNotice}
        </div>
      )}
      {sessionAnnotations.length > 0 && (
        <div
          data-testid="diff-annotations-summary"
          className="mb-2 rounded-md border border-accent/25 bg-accent-subtle/60 px-2.5 py-1.5 space-y-1"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="inline-flex items-center gap-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink whitespace-nowrap shrink-0">
              <MessageSquare size={14} className="text-accent shrink-0" />
              <span>{sessionAnnotations.length} 条批注</span>
            </span>
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={fillAnnotationsToComposer}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-ui)] leading-[1.2] font-body bg-accent text-on-accent hover:bg-accent/90 transition-colors whitespace-nowrap shrink-0"
              >
                {filledFlash ? <Check size={14} /> : <Send size={14} />}
                {filledFlash ? '已回填' : '回填到输入框'}
              </button>
              <button
                type="button"
                onClick={clearAnnotations}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted hover:text-error hover:bg-error/10 transition-colors whitespace-nowrap shrink-0"
                title="清空当前会话全部批注"
              >
                <Trash2 size={14} />
                清空批注
              </button>
            </div>
          </div>
          {fillWarning && (
            <div role="status" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-warning">
              {fillWarning}
            </div>
          )}
        </div>
      )}
      {groupedChanges.map((group) => (
        <div key={group.turnIndex} className="space-y-1.5">
          <div className="flex items-center gap-2 px-1 pt-2 pb-1 border-b border-canvas-deep/40">
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-accent shrink-0">回合 {group.turnIndex || '—'}</span>
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body truncate" title={group.turnPrompt}>
              {group.turnPrompt || '(无对应用户消息)'}
            </span>
            <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-mono shrink-0 ml-auto">{formatTime(group.turnTs)}</span>
          </div>
          {group.items.map((change, i) => {
            const cKey = reviewKey(change);
            return (
              <ChangeItem
                key={cKey || i}
                change={change}
                duplicateBasenames={duplicateBasenames}
                sessionId={sessionId}
                projectHash={projectHash}
                reviewed={!!reviewedMap[cKey]}
                onToggleReviewed={toggleReviewed}
                annotations={annotationsByChange.get(cKey) || EMPTY_ANNOTATIONS}
                onAddAnnotation={(note) => addAnnotation(cKey, change.file, note)}
                onDeleteAnnotation={deleteAnnotation}
                forceExpandNonce={typeof focusExpandMap[cKey] === 'number' ? focusExpandMap[cKey] : (focusExpandMap[cKey]?.seq || 0)}
                forceExpandScroll={typeof focusExpandMap[cKey] === 'number' ? true : (focusExpandMap[cKey]?.scroll !== false)}
              />
            );
          })}
        </div>
      ))}
    </div>
  );

  return (
    <div
      ref={splitRootRef}
      style={{ '--cgui-dim-sub-changes-w': `${listPaneW}px` }}
      className={wideTwoCol ? 'flex h-full min-h-0 min-w-0 overflow-hidden' : 'min-w-0'}
    >
      {wideTwoCol ? (
        <>
          <div
            style={{ width: 'var(--cgui-dim-sub-changes-w, 180px)' }}
            className="shrink-0 min-w-0 overflow-y-auto pr-2 space-y-1 border-r border-canvas-deep/50"
          >
            <div className="px-1.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink-faint font-body">
              变更文件（{changes.length}）
            </div>
            {changes.map((c, idx) => {
              const cKey = reviewKey(c);
              const name = c.file ? basenameCrossPlatform(c.file) : (c.command || '变更');
              const isRev = Boolean(reviewedMap[cKey]);
              return (
                <button
                  key={cKey || idx}
                  type="button"
                  onClick={() => setFocusExpandMap((prev) => ({ ...prev, [cKey]: Date.now() }))}
                  title={c.file || c.command || ''}
                  className={`w-full text-left px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono truncate transition-colors ${
                    isRev ? 'text-ink-faint hover:bg-canvas-warm' : 'text-ink-soft hover:text-ink hover:bg-canvas-warm'
                  }`}
                >
                  {name}
                </button>
              );
            })}
          </div>
          <div
            role="separator"
            aria-orientation="vertical"
            data-testid="sub-panel-resizer"
            title="拖动调整变更文件列表宽度（双击复位）"
            className="cgui-sub-resizer-v"
            {...changesSplitDrag.handleProps}
          />
          <div className="flex-1 min-w-0 overflow-y-auto pl-2.5">
            {mainDiffColumn}
          </div>
        </>
      ) : mainDiffColumn}
    </div>
  );
}

export function FileReviewPanel() {
  const selectedSession = useStore((s) => s.selectedSession);
  const paneSessions = useStore((s) => s.paneSessions);
  const activeTabIndex = useStore((s) => s.activeTabIndex);
  const { isLocked, effectiveSession } = usePanelScope();
  const activeSession = isLocked
    ? effectiveSession
    : (paneSessions?.[activeTabIndex] || selectedSession);

  if (!activeSession?.sessionId || !activeSession?.projectHash) {
    return (
      <div className="h-full flex items-center justify-center px-6 text-center">
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
          {isLocked ? '当前锁定项目没有可审查的会话' : '当前没有可审查的会话'}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto px-3 py-3">
      {/* r228:单文件恢复按会话编号 + 工作区标识 + 这一轮的编号找备份(接口 3.2.3),不再需要工作目录 */}
      <FileChangesPanel
        sessionId={activeSession.sessionId}
        projectHash={activeSession.projectHash}
      />
    </div>
  );
}
