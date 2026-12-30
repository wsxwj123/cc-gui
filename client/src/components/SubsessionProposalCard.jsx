// r366: AI 建议子会话一键派发授权卡片（单卡、同回合聚合组、汇总确认弹层与底部兜底槽）。
// 严格遵守仓内 UI 规范：仅用 UiSelect（零原生 <select>）、图标走 ./Icon.jsx、
// 字号一律 text-[length:var(--fs-*)]、零裸视口单位、零 Emoji、IME 走 isImeReactKeydown、
// 公网受限响应式订阅 useStore((s) => s.remoteAuth) + 服务端脱敏只读双层 Fail-Closed。
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronUp, Columns2,
  CornerLeftUp, Edit3, ExternalLink, GitBranch, Loader2, Play, RefreshCw,
  ShieldAlert, Sparkles, X, XCircle,
} from './Icon.jsx';
import { UiSelect } from './UiSelect.jsx';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import { useStore } from '../stores/sessionStore.js';

const EMPTY_PROPOSALS = Object.freeze([]);
const PROPOSE_TOOL_FULL = 'mcp__ccgui-subsession__propose_subsession';

export const SubsessionProposalActionsContext = createContext(null);

export function countUnicodeCodePoints(str) {
  let n = 0;
  for (const _ of String(str ?? '')) n += 1; // eslint-disable-line no-unused-vars
  return n;
}

export function isPromptOverPreview(prompt) {
  const text = String(prompt ?? '');
  if (!text) return false;
  const lines = text.split(/\r?\n/);
  if (lines.length > 3) return true;
  return countUnicodeCodePoints(text) > 160;
}

export function isRemoteAuthRestricted(remoteAuth) {
  if (!remoteAuth || typeof remoteAuth !== 'object') return false;
  if (remoteAuth.isLocal === true) return false;
  if (remoteAuth.isManagedTunnel === true) {
    return remoteAuth.accessProfile !== 'lan-parity';
  }
  if (remoteAuth.viaTunnel === true) return true;
  return false;
}

function parseProposalIdFromToolResult(rawContent) {
  const tryParseText = (txt) => {
    if (typeof txt !== 'string' || !txt.trim()) return null;
    try {
      const obj = JSON.parse(txt);
      if (typeof obj?.proposal_id === 'string' && obj.proposal_id.startsWith('prop_')) {
        return obj.proposal_id;
      }
      if (Array.isArray(obj?.content)) {
        for (const item of obj.content) {
          const hit = tryParseText(item?.text);
          if (hit) return hit;
        }
      }
    } catch {}
    return null;
  };
  if (typeof rawContent === 'string') return tryParseText(rawContent);
  if (Array.isArray(rawContent)) {
    for (const part of rawContent) {
      const hit = parseProposalIdFromToolResult(part?.text ?? part);
      if (hit) return hit;
    }
  }
  if (rawContent && typeof rawContent === 'object') {
    if (typeof rawContent.proposal_id === 'string' && rawContent.proposal_id.startsWith('prop_')) {
      return rawContent.proposal_id;
    }
    if (rawContent.content !== undefined) return parseProposalIdFromToolResult(rawContent.content);
    if (rawContent.text !== undefined) return tryParseText(rawContent.text);
  }
  return null;
}

/** 从单条回合记录提取本回合由 propose_subsession 产生的 proposal_id 有序去重列表。 */
export function extractProposalIdsFromTurn(turn) {
  if (!turn || typeof turn !== 'object') return EMPTY_PROPOSALS;
  const ids = [];
  const seen = new Set();
  const pushId = (id) => {
    if (typeof id === 'string' && id.startsWith('prop_') && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };
  const inspectTool = (tc) => {
    if (!tc || typeof tc !== 'object') return;
    const name = String(tc.name || tc.toolName || '');
    if (name !== PROPOSE_TOOL_FULL && name !== 'propose_subsession') return;
    const hit = parseProposalIdFromToolResult(tc.result ?? tc.output ?? tc.toolResult);
    if (hit) pushId(hit);
  };
  if (Array.isArray(turn.blocks)) {
    for (const b of turn.blocks) {
      if (b?.type === 'tool' && b.toolCall) inspectTool(b.toolCall);
      else if (b?.toolCall) inspectTool(b.toolCall);
    }
  }
  if (Array.isArray(turn.toolCalls)) {
    for (const tc of turn.toolCalls) inspectTool(tc);
  }
  return ids.length ? ids : EMPTY_PROPOSALS;
}

const PERM_LABELS = {
  plan: '仅规划 (plan)',
  dontAsk: '不打扰 (dontAsk)',
  default: '默认确认 (default)',
  acceptEdits: '接受编辑 (acceptEdits)',
  auto: '自动审核 (auto)',
  bypassPermissions: '全部放行 (bypassPermissions)',
};

const EFFORT_OPTIONS = [
  { value: '__inherit__', label: '跟随母会话' },
  { value: 'low', label: '低 (low)' },
  { value: 'medium', label: '中 (medium)' },
  { value: 'high', label: '高 (high)' },
  { value: 'max', label: '最高 (max)' },
];

const CONTEXT_OPTIONS = [
  { value: 'fresh', label: '全新上下文 (fresh)' },
  { value: 'fork', label: '继承母历史 (fork)' },
];

function isPendingProposal(p) {
  return p?.status === 'proposed' || p?.status === 'start_failed';
}

function isNonReadOnlyProposal(p) {
  // 单一消费 effectivePermissionMode !== 'plan' 判非只读
  return p?.effectivePermissionMode !== null && p?.effectivePermissionMode !== 'plan';
}

/** 桌面宿主期无令牌普通浏览器静默占位提示（不暴露任何提案内容）。 */
export function SubsessionDesktopHostPlaceholder() {
  return (
    <div
      data-testid="subsession-desktop-host-placeholder"
      role="region"
      aria-label="桌面客户端子会话提案提示"
      className="my-2 px-3.5 py-2.5 rounded-lg border border-canvas-deep bg-canvas-warm text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted flex items-center gap-2"
    >
      <ShieldAlert size={14} className="shrink-0 text-amber-600" />
      <span>桌面客户端运行中，请在桌面窗口查看与操作</span>
    </div>
  );
}

/** 单条提案卡片（待决 / 启动中 / 已启动 / 已在此处理 / 已忽略）。 */
function SubsessionProposalSingleCard({
  proposal,
  parentSessionId,
  readOnly,
  onStartSingle,
  onRefreshParent,
  onFillComposer,
  onOpenChild,
  onSplitChild,
}) {
  const patchProposal = useStore((s) => s.patchSubsessionProposal);
  const handleHere = useStore((s) => s.handleSubsessionProposalHere);
  const dismissProposal = useStore((s) => s.dismissSubsessionProposal);

  const [promptExpanded, setPromptExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(proposal.title || '');
  const [editPrompt, setEditPrompt] = useState(proposal.prompt || '');
  const [editContext, setEditContext] = useState(proposal.context || 'fresh');
  const [editWorktree, setEditWorktree] = useState(Boolean(proposal.useWorktree));
  const [editPerm, setEditPerm] = useState(proposal.permissionMode || '__inherit__');
  const [editEffort, setEditEffort] = useState(proposal.effort || '__inherit__');
  const [saving, setSaving] = useState(false);
  const [busyOp, setBusyOp] = useState(null); // 'start' | 'here' | 'dismiss' | null
  const [confirmReviewOpen, setConfirmReviewOpen] = useState(false);
  const [reviewedUpdatedAt, setReviewedUpdatedAt] = useState(proposal.updatedAt);
  const [staleNotice, setStaleNotice] = useState(null);
  const [cardError, setCardError] = useState(null);

  const prevUpdatedAtRef = useRef(proposal.updatedAt);
  useEffect(() => {
    if (proposal.updatedAt !== prevUpdatedAtRef.current) {
      if (editing || confirmReviewOpen) {
        // 审阅或编辑期间收到远端 updatedAt 变化推送，不静默覆写，提醒已变更
        setStaleNotice('该提案内容已在别处更新，请刷新并重新确认');
      } else {
        setReviewedUpdatedAt(proposal.updatedAt);
      }
      prevUpdatedAtRef.current = proposal.updatedAt;
    }
  }, [proposal.updatedAt, editing, confirmReviewOpen]);

  const isReadOnlyCard = readOnly || proposal.effectivePermissionMode === null;
  const nonReadOnlyPerm = isNonReadOnlyProposal(proposal);
  const overPreview = useMemo(() => isPromptOverPreview(proposal.prompt), [proposal.prompt]);
  const promptCodePoints = useMemo(() => countUnicodeCodePoints(proposal.prompt), [proposal.prompt]);

  const permOptions = useMemo(() => {
    const allowed = Array.isArray(proposal.allowedPermissionModes) ? proposal.allowedPermissionModes : [];
    const opts = [{ value: '__inherit__', label: `继承母权限 (${proposal.effectivePermissionMode || 'plan'})` }];
    for (const m of allowed) {
      opts.push({ value: m, label: PERM_LABELS[m] || m });
    }
    return opts;
  }, [proposal.allowedPermissionModes, proposal.effectivePermissionMode]);

  const openEditor = () => {
    if (isReadOnlyCard || !isPendingProposal(proposal)) return;
    setEditTitle(proposal.title || '');
    setEditPrompt(proposal.prompt || '');
    setEditContext(proposal.context || 'fresh');
    setEditWorktree(Boolean(proposal.useWorktree));
    setEditPerm(proposal.permissionMode || '__inherit__');
    setEditEffort(proposal.effort || '__inherit__');
    setReviewedUpdatedAt(proposal.updatedAt);
    setStaleNotice(null);
    setCardError(null);
    setEditing(true);
  };

  const cancelEditor = () => {
    setEditing(false);
    setCardError(null);
  };

  const saveEdit = async () => {
    if (saving || isReadOnlyCard) return;
    const t = editTitle.trim();
    const pr = editPrompt.trim();
    if (!t || !pr) {
      setCardError('标题和指令正文均不能为空');
      return;
    }
    setSaving(true);
    setCardError(null);
    const res = await patchProposal(proposal.id, {
      title: editTitle,
      prompt: editPrompt,
      context: editContext,
      useWorktree: editContext === 'fork' ? false : Boolean(editWorktree),
      permissionMode: editPerm === '__inherit__' ? null : editPerm,
      effort: editEffort === '__inherit__' ? null : editEffort,
    });
    setSaving(false);
    if (!res?.ok) {
      setCardError(res?.error || '保存失败，请重试');
      return;
    }
    setEditing(false);
    setStaleNotice(null);
    if (res.proposal?.updatedAt) {
      setReviewedUpdatedAt(res.proposal.updatedAt);
    }
  };

  const handleQuickPatch = async (patch) => {
    if (isReadOnlyCard || busyOp || saving) return;
    setCardError(null);
    const res = await patchProposal(proposal.id, patch);
    if (!res?.ok) {
      setCardError(res?.error || '更新配置失败');
    } else if (res.proposal?.updatedAt) {
      setReviewedUpdatedAt(res.proposal.updatedAt);
      setStaleNotice(null);
    }
  };

  const runStartWithSnapshot = async (snapshotTs) => {
    if (busyOp || isReadOnlyCard) return;
    setBusyOp('start');
    setCardError(null);
    setStaleNotice(null);
    try {
      const res = await onStartSingle(proposal, snapshotTs);
      if (!res?.ok) {
        if (res?.conflict) {
          setStaleNotice(res.error || '提案已变更，请刷新后重试');
        } else {
          setCardError(res?.error || '启动子会话失败');
        }
      } else {
        setConfirmReviewOpen(false);
      }
    } finally {
      setBusyOp(null);
    }
  };

  const handleStartClick = () => {
    if (busyOp || isReadOnlyCard) return;
    const snapTs = confirmReviewOpen ? reviewedUpdatedAt : proposal.updatedAt;
    if (!confirmReviewOpen) setReviewedUpdatedAt(snapTs);
    if (nonReadOnlyPerm && overPreview && !promptExpanded && !confirmReviewOpen) {
      setPromptExpanded(true);
      setConfirmReviewOpen(true);
      return;
    }
    void runStartWithSnapshot(snapTs);
  };

  const handleHandleHereClick = async () => {
    if (busyOp || isReadOnlyCard) return;
    setBusyOp('here');
    setCardError(null);
    try {
      const res = await handleHere(proposal.id);
      if (!res?.ok) {
        setCardError(res?.error || '操作失败');
        return;
      }
      onFillComposer?.(res.prompt ?? proposal.prompt ?? '');
    } finally {
      setBusyOp(null);
    }
  };

  const handleDismissClick = async () => {
    if (busyOp || isReadOnlyCard) return;
    setBusyOp('dismiss');
    setCardError(null);
    try {
      const res = await dismissProposal(proposal.id);
      if (!res?.ok) setCardError(res?.error || '忽略失败');
    } finally {
      setBusyOp(null);
    }
  };

  // ── 1. 已启动 / 启动中 不可逆行 ──
  if (proposal.status === 'starting' || proposal.status === 'started') {
    const isStarting = proposal.status === 'starting';
    const isRunning = isStarting || proposal.childRunning === true || proposal.lastTurnStatus === 'running';
    const isFailed = !isStarting && !isRunning && proposal.lastTurnStatus === 'failed';
    const isDone = !isStarting && !isRunning && proposal.lastTurnStatus === 'completed';
    const canNavigate = !isReadOnlyCard && !isStarting && Boolean(proposal.childSessionId) && !proposal.childDeleted;

    return (
      <article
        data-testid="subsession-proposal-card"
        data-proposal-id={proposal.id}
        data-proposal-status={proposal.status}
        className="rounded-lg border border-canvas-deep bg-canvas-warm px-3.5 py-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)]"
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1 font-medium text-ink min-w-0 truncate">
            {isRunning
              ? <Loader2 size={14} className="shrink-0 animate-spin text-accent" />
              : isFailed
                ? <XCircle size={14} className="shrink-0 text-red-600" />
                : <CheckCircle2 size={14} className="shrink-0 text-emerald-600" />}
            <span className="truncate">{proposal.title}</span>
          </span>
          <span className="px-1.5 py-0.5 rounded bg-canvas-deep/60 text-ink-soft text-[length:var(--fs-meta)] leading-[1.2] shrink-0">
            {isStarting ? '启动中' : '已启动'}
          </span>
          <span className={`px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] shrink-0 ${
            isRunning
              ? 'bg-accent/15 text-accent'
              : isFailed
                ? 'bg-red-500/15 text-red-700'
                : isDone
                  ? 'bg-emerald-500/15 text-emerald-700'
                  : 'bg-canvas-deep/50 text-ink-muted'
          }`}>
            {isRunning ? '运行中' : isFailed ? '执行失败' : isDone ? '已完成' : '已就绪'}
          </span>
          {proposal.worktreeBranch && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink-muted font-mono text-[length:var(--fs-meta)] leading-[1.2] shrink-0">
              <GitBranch size={12} />
              <span>{proposal.worktreeBranch}</span>
            </span>
          )}
          {proposal.childDeleted && (
            <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint shrink-0">子会话已删除</span>
          )}
          {!isReadOnlyCard && (
            <div className="ml-auto flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={!canNavigate}
                onClick={() => canNavigate && onOpenChild?.(proposal)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-canvas-deep bg-canvas hover:bg-canvas-deep/60 text-ink text-[length:var(--fs-meta)] leading-[1.2] disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                title={proposal.childDeleted ? '子会话已删除' : '打开子会话'}
              >
                <ExternalLink size={12} />
                <span>打开</span>
              </button>
              <button
                type="button"
                disabled={!canNavigate}
                onClick={() => canNavigate && onSplitChild?.(proposal)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-canvas-deep bg-canvas hover:bg-canvas-deep/60 text-ink text-[length:var(--fs-meta)] leading-[1.2] disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                title={proposal.childDeleted ? '子会话已删除' : '在分屏打开子会话'}
              >
                <Columns2 size={12} />
                <span>分屏</span>
              </button>
              {proposal.handoffText && (
                <button
                  type="button"
                  onClick={() => onFillComposer?.(proposal.handoffText)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-accent/40 bg-accent/10 hover:bg-accent/20 text-accent text-[length:var(--fs-meta)] leading-[1.2] transition-colors"
                  title="将隔离交接摘要填入母会话输入框（不自动发送）"
                >
                  <CornerLeftUp size={12} />
                  <span>带回母输入框</span>
                </button>
              )}
            </div>
          )}
        </div>
        {proposal.completionSummary && (
          <div className="mt-2 pt-2 border-t border-canvas-deep/60 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft whitespace-pre-wrap break-words">
            {proposal.completionSummary}
          </div>
        )}
      </article>
    );
  }

  // ── 2. 已在此处理行 ──
  if (proposal.status === 'sent_here') {
    return (
      <article
        data-testid="subsession-proposal-card"
        data-proposal-id={proposal.id}
        data-proposal-status="sent_here"
        className="rounded-lg border border-canvas-deep bg-canvas-warm px-3.5 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] flex flex-wrap items-center gap-2"
      >
        <span className="font-medium text-ink truncate min-w-0 flex-1">{proposal.title}</span>
        <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted shrink-0">已在此处理</span>
        {!isReadOnlyCard && (
          <button
            type="button"
            disabled={proposal.promptTruncated === true}
            onClick={() => onFillComposer?.(proposal.prompt || '')}
            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-canvas-deep bg-canvas hover:bg-canvas-deep/60 text-ink text-[length:var(--fs-meta)] leading-[1.2] disabled:opacity-45 disabled:cursor-not-allowed transition-colors shrink-0"
            title={proposal.promptTruncated ? '正文已超过 24 小时并截断，无法重新填入' : '将指令重新填入母会话输入框'}
          >
            <CornerLeftUp size={12} />
            <span>重新填入</span>
          </button>
        )}
      </article>
    );
  }

  // ── 3. 已忽略收口行 ──
  if (proposal.status === 'dismissed') {
    return (
      <article
        data-testid="subsession-proposal-card"
        data-proposal-id={proposal.id}
        data-proposal-status="dismissed"
        className="rounded-lg border border-canvas-deep/70 bg-canvas-warm/60 px-3.5 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] flex items-center gap-2 text-ink-muted"
      >
        <span className="truncate min-w-0 flex-1 line-through">{proposal.title}</span>
        <span className="text-[length:var(--fs-meta)] leading-[1.2] shrink-0">已忽略</span>
      </article>
    );
  }

  // ── 4. 待决 / 启动失败 完整审阅与编辑卡片 ──
  return (
    <article
      data-testid="subsession-proposal-card"
      data-proposal-id={proposal.id}
      data-proposal-status={proposal.status}
      className="rounded-lg border border-canvas-deep bg-canvas-warm p-3.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] space-y-2.5"
    >
      {/* 头部：标题、状态/权限/Worktree 徽标 */}
      <div className="flex flex-wrap items-start gap-2 min-w-0">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Sparkles size={14} className="shrink-0 text-accent" />
            <h4 className="font-medium text-ink break-words">{proposal.title}</h4>
            {proposal.edited && (
              <span className="px-1.5 py-0.5 rounded bg-canvas-deep/60 text-ink-muted text-[length:var(--fs-meta)] leading-[1.2]">已编辑</span>
            )}
            {proposal.status === 'start_failed' && (
              <span className="px-1.5 py-0.5 rounded bg-red-500/15 text-red-700 text-[length:var(--fs-meta)] leading-[1.2]">
                启动失败{proposal.errorCode ? ` (${proposal.errorCode})` : ''}
              </span>
            )}
          </div>
          {proposal.summary && (
            <p className="mt-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft break-words">
              {proposal.summary}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {proposal.effectivePermissionMode && (
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] ${
                nonReadOnlyPerm
                  ? 'bg-amber-500/15 text-amber-800 border border-amber-500/30'
                  : 'bg-canvas-deep/60 text-ink-soft'
              }`}
              title="子会话生效权限档位"
            >
              {nonReadOnlyPerm && <AlertTriangle size={12} className="shrink-0" />}
              <span>权限: {proposal.effectivePermissionMode}</span>
            </span>
          )}
          {proposal.useWorktree && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-canvas border border-canvas-deep text-ink-soft text-[length:var(--fs-meta)] leading-[1.2]">
              <GitBranch size={12} />
              <span>独立 Worktree</span>
            </span>
          )}
        </div>
      </div>

      {/* 展开编辑表单 or 只读正文预览 */}
      {editing && !isReadOnlyCard ? (
        <div className="space-y-2.5 pt-1 border-t border-canvas-deep/60">
          <div>
            <label className="block text-[length:var(--fs-meta)] leading-[var(--lh-meta)] text-ink-muted mb-1">
              子会话标题
            </label>
            <input
              type="text"
              data-testid="proposal-edit-title-input"
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              onKeyDown={(e) => {
                if (isImeReactKeydown(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void saveEdit();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelEditor();
                }
              }}
              className="w-full px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas text-ink text-[length:var(--fs-ui)] leading-[var(--lh-ui)] focus:outline-none focus:border-accent"
              placeholder="输入子会话任务标题"
            />
          </div>
          <div>
            <label className="block text-[length:var(--fs-meta)] leading-[var(--lh-meta)] text-ink-muted mb-1">
              首轮指令正文（{countUnicodeCodePoints(editPrompt)} 码点）
            </label>
            <textarea
              data-testid="proposal-edit-prompt-input"
              rows={5}
              value={editPrompt}
              onChange={(e) => setEditPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (isImeReactKeydown(e)) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelEditor();
                } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void saveEdit();
                }
              }}
              className="w-full px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas text-ink font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] focus:outline-none focus:border-accent"
              placeholder="输入发送给子会话的完整任务指令"
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
              <span className="block text-[length:var(--fs-meta)] leading-[var(--lh-meta)] text-ink-muted mb-1">上下文</span>
              <UiSelect
                size="sm"
                aria-label="子会话上下文模式"
                options={CONTEXT_OPTIONS}
                value={editContext}
                onChange={(val) => {
                  setEditContext(val);
                  if (val === 'fork') setEditWorktree(false);
                }}
              />
            </div>
            <div>
              <span className="block text-[length:var(--fs-meta)] leading-[var(--lh-meta)] text-ink-muted mb-1">权限档位</span>
              <UiSelect
                size="sm"
                aria-label="子会话权限档位"
                options={permOptions}
                value={editPerm}
                onChange={(val) => setEditPerm(val)}
              />
            </div>
            <div>
              <span className="block text-[length:var(--fs-meta)] leading-[var(--lh-meta)] text-ink-muted mb-1">思考强度</span>
              <UiSelect
                size="sm"
                aria-label="子会话思考强度"
                options={EFFORT_OPTIONS}
                value={editEffort}
                onChange={(val) => setEditEffort(val)}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="inline-flex items-center gap-1.5 text-[length:var(--fs-meta)] leading-[var(--lh-meta)] text-ink-soft cursor-pointer select-none">
              <input
                type="checkbox"
                checked={editWorktree}
                disabled={!proposal.canUseWorktree || editContext === 'fork'}
                onChange={(e) => setEditWorktree(e.target.checked)}
                className="rounded border-canvas-deep accent-accent"
              />
              <span>使用独立 Git Worktree</span>
            </label>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={cancelEditor}
                disabled={saving}
                className="px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-deep/50 text-ink-muted text-[length:var(--fs-ui)] leading-[1.2]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void saveEdit()}
                disabled={saving}
                className="inline-flex items-center gap-1 px-3 py-1 rounded-md bg-accent text-white hover:opacity-90 text-[length:var(--fs-ui)] leading-[1.2] disabled:opacity-50"
              >
                {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                <span>保存</span>
              </button>
            </div>
          </div>
          {cardError && (
            <div className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-red-700">
              {cardError}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-canvas-deep/50 opacity-50">
            <button type="button" disabled className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-accent/60 text-white text-[length:var(--fs-meta)] leading-[1.2] cursor-not-allowed">
              <Play size={12} />
              <span>后台启动</span>
            </button>
            <button type="button" disabled className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas text-ink-muted text-[length:var(--fs-meta)] leading-[1.2] cursor-not-allowed">
              <CornerLeftUp size={12} />
              <span>在此处理</span>
            </button>
            <button type="button" disabled className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas text-ink-muted text-[length:var(--fs-meta)] leading-[1.2] cursor-not-allowed ml-auto">
              <X size={12} />
              <span>忽略</span>
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* 正文预览（首 2-3 行）+ 码点数 */}
          <div className="rounded-md bg-canvas border border-canvas-deep/70 px-3 py-2">
            <div
              className={`font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft whitespace-pre-wrap break-words ${
                !promptExpanded && overPreview ? 'line-clamp-3' : ''
              }`}
            >
              {proposal.prompt}
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">
              <span>{promptCodePoints} 码点{proposal.promptTruncated ? '（已截断）' : ''}</span>
              {overPreview && (
                <button
                  type="button"
                  onClick={() => setPromptExpanded((v) => !v)}
                  className="inline-flex items-center gap-0.5 text-accent hover:underline"
                >
                  {promptExpanded ? <><ChevronUp size={12} /><span>收起全文</span></> : <><ChevronDown size={12} /><span>查看全文</span></>}
                </button>
              )}
            </div>
          </div>

          {/* 快捷配置行（仅非只读展示，全部使用 UiSelect） */}
          {!isReadOnlyCard && (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <div className="min-w-[130px]">
                <UiSelect
                  size="sm"
                  aria-label="权限档位"
                  options={permOptions}
                  value={proposal.permissionMode || '__inherit__'}
                  onChange={(val) => void handleQuickPatch({ permissionMode: val === '__inherit__' ? null : val })}
                />
              </div>
              <div className="min-w-[120px]">
                <UiSelect
                  size="sm"
                  aria-label="思考强度"
                  options={EFFORT_OPTIONS}
                  value={proposal.effort || '__inherit__'}
                  onChange={(val) => void handleQuickPatch({ effort: val === '__inherit__' ? null : val })}
                />
              </div>
              <label className="inline-flex items-center gap-1.5 text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft select-none">
                <input
                  type="checkbox"
                  checked={Boolean(proposal.useWorktree)}
                  disabled={!proposal.canUseWorktree || proposal.context === 'fork' || Boolean(busyOp)}
                  onChange={(e) => void handleQuickPatch({ useWorktree: e.target.checked })}
                  className="rounded border-canvas-deep accent-accent"
                />
                <span>独立 Worktree</span>
              </label>
            </div>
          )}

          {/* 非只读超预览单卡启动审阅确认提示 */}
          {confirmReviewOpen && !isReadOnlyCard && (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink">
                该提案含写权限（{proposal.effectivePermissionMode}），请审阅已展开的完整正文后确认启动。
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setConfirmReviewOpen(false)}
                  className="px-2.5 py-1 rounded border border-canvas-deep bg-canvas text-ink-muted text-[length:var(--fs-meta)] leading-[1.2]"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyOp)}
                  onClick={() => void runStartWithSnapshot(reviewedUpdatedAt)}
                  className="px-2.5 py-1 rounded bg-accent text-white text-[length:var(--fs-meta)] leading-[1.2] disabled:opacity-50"
                >
                  确认启动
                </button>
              </div>
            </div>
          )}

          {/* 冲突与错误提示 */}
          {staleNotice && (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 flex items-center justify-between gap-2">
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink">{staleNotice}</span>
              <button
                type="button"
                onClick={async () => {
                  await onRefreshParent?.(parentSessionId);
                  setStaleNotice(null);
                  setConfirmReviewOpen(false);
                }}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-amber-500/40 bg-canvas text-ink text-[length:var(--fs-meta)] leading-[1.2] shrink-0"
              >
                <RefreshCw size={12} />
                <span>刷新</span>
              </button>
            </div>
          )}
          {cardError && (
            <div className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-red-700">
              {cardError}
            </div>
          )}

          {/* 操作栏：非只读显示全部按钮；公网受限只读模式不渲染操作按钮 */}
          {isReadOnlyCard ? (
            <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint pt-0.5">
              公网只读模式，不可后台启动或修改此提案
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <button
                type="button"
                disabled={Boolean(busyOp)}
                onClick={handleStartClick}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-accent text-white hover:opacity-90 text-[length:var(--fs-ui)] leading-[1.2] font-medium disabled:opacity-50 transition-opacity"
              >
                {busyOp === 'start' ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                <span>后台启动</span>
              </button>
              <button
                type="button"
                disabled={Boolean(busyOp)}
                onClick={() => void handleHandleHereClick()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-deep/50 text-ink text-[length:var(--fs-ui)] leading-[1.2] disabled:opacity-50 transition-colors"
              >
                <CornerLeftUp size={14} />
                <span>在此处理</span>
              </button>
              <button
                type="button"
                disabled={Boolean(busyOp)}
                onClick={openEditor}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-deep/50 text-ink-soft text-[length:var(--fs-ui)] leading-[1.2] disabled:opacity-50 transition-colors"
              >
                <Edit3 size={14} />
                <span>编辑</span>
              </button>
              <button
                type="button"
                disabled={Boolean(busyOp)}
                onClick={() => void handleDismissClick()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-deep/50 text-ink-muted text-[length:var(--fs-ui)] leading-[1.2] disabled:opacity-50 transition-colors ml-auto"
              >
                <X size={14} />
                <span>忽略</span>
              </button>
            </div>
          )}
        </>
      )}
    </article>
  );
}

/** 「全部启动」汇总确认弹层（支持内嵌展开折叠正文、锁存快照与并发 1 顺序执行）。 */
function BatchStartConfirmDialog({ proposals, onClose, onConfirmAll, running }) {
  const [expandedIds, setExpandedIds] = useState(() => new Set());

  useEffect(() => {
    const onEsc = (e) => {
      if (isImeKeydown(e)) return;
      if (e.key === 'Escape' && !running) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [onClose, running]);

  const toggleExpand = (id) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div
      data-cgui-modal=""
      className="fixed inset-0 z-[10050] bg-black/45 flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !running) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="确认全部启动子会话"
        className="w-full max-w-[600px] max-h-[80%] flex flex-col rounded-xl border border-canvas-deep bg-canvas shadow-xl overflow-hidden"
      >
        <div className="shrink-0 px-4 py-3 border-b border-canvas-deep flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-medium text-ink text-[length:var(--fs-prose)] leading-[var(--lh-prose)]">
            <Play size={16} className="text-accent" />
            <span>汇总确认：顺序启动 {proposals.length} 条子会话</span>
          </div>
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            aria-label="关闭弹层"
            className="p-1 rounded hover:bg-canvas-deep/60 text-ink-muted"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-2.5">
          {proposals.map((p) => {
            const nonRo = isNonReadOnlyProposal(p);
            const over = isPromptOverPreview(p.prompt);
            const expanded = expandedIds.has(p.id);
            return (
              <div key={p.id} className="rounded-lg border border-canvas-deep bg-canvas-warm p-3 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-ink text-[length:var(--fs-ui)] leading-[var(--lh-ui)]">{p.title}</span>
                  <span className={`px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] ${
                    nonRo ? 'bg-amber-500/15 text-amber-800' : 'bg-canvas-deep/60 text-ink-soft'
                  }`}>
                    权限: {p.effectivePermissionMode || 'plan'}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-canvas border border-canvas-deep text-ink-muted text-[length:var(--fs-meta)] leading-[1.2]">
                    {p.useWorktree ? '独立 Worktree' : '同工作区'}
                  </span>
                </div>
                <div className={`font-mono text-[length:var(--fs-meta)] leading-[var(--lh-meta)] text-ink-soft whitespace-pre-wrap break-words ${
                  !expanded && over ? 'line-clamp-2' : ''
                }`}>
                  {p.prompt}
                </div>
                {over && (
                  <button
                    type="button"
                    onClick={() => toggleExpand(p.id)}
                    className="inline-flex items-center gap-1 text-[length:var(--fs-meta)] leading-[1.2] text-accent hover:underline"
                  >
                    {expanded ? <><ChevronUp size={12} /><span>收起正文</span></> : <><ChevronDown size={12} /><span>展开审阅完整正文</span></>}
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <div className="shrink-0 px-4 py-3 border-t border-canvas-deep flex items-center justify-end gap-2 bg-canvas-warm">
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            className="px-3 py-1.5 rounded-md border border-canvas-deep bg-canvas text-ink-muted text-[length:var(--fs-ui)] leading-[1.2]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={running}
            onClick={onConfirmAll}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-accent text-white hover:opacity-90 text-[length:var(--fs-ui)] leading-[1.2] font-medium disabled:opacity-50"
          >
            {running ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            <span>确认启动全部</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/** 提案分组渲染组件（单卡或同回合聚合组 + 「全部启动」汇总与顺序执行）。 */
export function SubsessionProposalGroup({ parentSessionId, proposals, label = null }) {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const fetchProposals = useStore((s) => s.fetchSubsessionProposals);
  const startProposal = useStore((s) => s.startSubsessionProposal);
  const actions = useContext(SubsessionProposalActionsContext);

  const [batchDialogOpen, setBatchDialogOpen] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchSnapshot, setBatchSnapshot] = useState(EMPTY_PROPOSALS);
  const [batchReport, setBatchReport] = useState(null);

  const list = Array.isArray(proposals) ? proposals : EMPTY_PROPOSALS;
  const readOnly = isRemoteAuthRestricted(remoteAuth)
    || list.every((p) => p?.effectivePermissionMode === null);

  const pendingList = useMemo(() => list.filter(isPendingProposal), [list]);

  /**
   * 统一单条启动器（精确落实双页签并发变更冲突三分支）：
   * - 分支③：本地 nonce 已被 WS 清除时按需 GET 领取最新 nonce 并比对 updatedAt === reviewedUpdatedAt；失配主动中止不发 start；
   * - 分支①：409 PROPOSAL_STATE_CONFLICT -> 返回 conflict 提示变更刷新；
   * - 分支②：403 PROPOSAL_CONFIRMATION_REQUIRED -> 同等返回 conflict 提示变更刷新，绝不自动拉新 nonce 静默重试！
   */
  const startSingleProposal = useCallback(async (prop, expectedUpdatedAt) => {
    if (!prop?.id || !parentSessionId) return { ok: false, error: '无效提案' };
    let useNonce = prop.nonce || null;

    if (!useNonce) {
      // 分支③：WS 已清旧 nonce，按需 GET 领新 nonce 并校验快照
      const refetched = await fetchProposals(parentSessionId, { silent: true });
      const latest = (refetched?.proposals || []).find((x) => x.id === prop.id);
      if (!latest || latest.updatedAt !== expectedUpdatedAt || !latest.nonce) {
        return {
          ok: false,
          conflict: true,
          code: 'PROPOSAL_STATE_CONFLICT',
          error: '提案内容已变更，已中止启动，请刷新后重新确认',
        };
      }
      useNonce = latest.nonce;
    }

    const res = await startProposal(prop.id, {
      userConfirmed: true,
      nonce: useNonce,
      expectedUpdatedAt,
    });
    if (!res?.ok) {
      const isConflict = res?.status === 409
        || res?.code === 'PROPOSAL_STATE_CONFLICT'
        || (res?.status === 403 && res?.code === 'PROPOSAL_CONFIRMATION_REQUIRED');
      return {
        ok: false,
        conflict: isConflict,
        code: res?.code || 'SUBSESSION_START_FAILED',
        error: isConflict
          ? (res?.error || '提案已变更或冲突，请刷新后重试')
          : (res?.error || '启动子会话失败'),
      };
    }
    return res;
  }, [fetchProposals, parentSessionId, startProposal]);

  const handleOpenBatchDialog = () => {
    if (readOnly || pendingList.length < 2) return;
    setBatchSnapshot(pendingList.map((p) => ({ ...p, reviewedUpdatedAt: p.updatedAt })));
    setBatchReport(null);
    setBatchDialogOpen(true);
  };

  const handleConfirmBatch = async () => {
    if (batchRunning || batchSnapshot.length === 0) return;
    setBatchRunning(true);
    let okCount = 0;
    const failures = [];
    try {
      for (const item of batchSnapshot) {
        const latestInStore = (useStore.getState().subsessionProposalsByParent?.[String(parentSessionId).toLowerCase()] || [])
          .find((x) => x.id === item.id) || item;
        const r = await startSingleProposal(latestInStore, item.reviewedUpdatedAt);
        if (r?.ok) {
          okCount += 1;
        } else {
          failures.push({ title: item.title, error: r?.error || '启动失败' });
        }
      }
      setBatchReport({ okCount, failures });
      setBatchDialogOpen(false);
    } finally {
      setBatchRunning(false);
    }
  };

  if (list.length === 0) return null;

  return (
    <div
      data-testid="subsession-proposal-group"
      aria-label={label || '子会话派发建议'}
      className="my-2.5 space-y-2"
    >
      {(pendingList.length >= 2 || label || batchReport) && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-1.5 text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted">
            <Sparkles size={13} className="text-accent" />
            <span>{label || `子会话建议（${list.length} 条）`}</span>
          </div>
          {!readOnly && pendingList.length >= 2 && (
            <button
              type="button"
              disabled={batchRunning}
              onClick={handleOpenBatchDialog}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-accent/15 hover:bg-accent/25 text-accent text-[length:var(--fs-meta)] leading-[1.2] font-medium disabled:opacity-50 transition-colors"
            >
              <Play size={12} />
              <span>全部启动（{pendingList.length}）</span>
            </button>
          )}
        </div>
      )}

      {batchReport && (
        <div
          data-testid="subsession-batch-report"
          className="rounded-md border border-canvas-deep bg-canvas-warm px-3 py-2 text-[length:var(--fs-meta)] leading-[var(--lh-meta)] text-ink-soft"
        >
          <span>批量启动完成：成功 {batchReport.okCount} 条</span>
          {batchReport.failures.length > 0 && (
            <span className="text-red-700">
              ，失败 {batchReport.failures.length} 条（{batchReport.failures.map((f) => `${f.title}: ${f.error}`).join('；')}）
            </span>
          )}
        </div>
      )}

      <div className="space-y-2">
        {list.map((prop) => (
          <SubsessionProposalSingleCard
            key={prop.id}
            proposal={prop}
            parentSessionId={parentSessionId}
            readOnly={readOnly}
            onStartSingle={startSingleProposal}
            onRefreshParent={(pid) => fetchProposals(pid, { silent: false })}
            onFillComposer={(text) => actions?.onFillComposer?.(text)}
            onOpenChild={(p) => actions?.onOpenChild?.(p)}
            onSplitChild={(p) => actions?.onSplitChild?.(p)}
          />
        ))}
      </div>

      {batchDialogOpen && (
        <BatchStartConfirmDialog
          proposals={batchSnapshot}
          running={batchRunning}
          onClose={() => setBatchDialogOpen(false)}
          onConfirmAll={() => void handleConfirmBatch()}
        />
      )}
    </div>
  );
}

/** 回合内嵌渲染器：按本回合 tool_result 中的 proposal_id 匹配提案；无提案直接 return null（零基线漂移）。 */
export function TurnSubsessionProposals({ turn }) {
  const actions = useContext(SubsessionProposalActionsContext);
  const rawSid = (typeof turn?.sessionId === 'string' && turn.sessionId)
    ? turn.sessionId
    : (typeof actions?.parentSessionId === 'string' ? actions.parentSessionId : '');
  const parentSid = rawSid ? rawSid.toLowerCase() : '';
  const allForParent = useStore((s) => (
    parentSid ? (s.subsessionProposalsByParent?.[parentSid] || EMPTY_PROPOSALS) : EMPTY_PROPOSALS
  ));
  const ids = useMemo(() => extractProposalIdsFromTurn(turn), [turn]);
  const matched = useMemo(() => {
    if (!ids.length || !allForParent.length) return EMPTY_PROPOSALS;
    const byId = new Map(allForParent.map((p) => [p.id, p]));
    const out = [];
    for (const id of ids) {
      const p = byId.get(id);
      if (p) out.push(p);
    }
    return out.length ? out : EMPTY_PROPOSALS;
  }, [ids, allForParent]);

  if (!matched.length) return null;
  return (
    <div className="max-w-[var(--content-max)] mx-auto mt-1.5">
      <SubsessionProposalGroup parentSessionId={parentSid} proposals={matched} />
    </div>
  );
}

/** 底部未认领提案兜底槽 + 桌面宿主无令牌占位提示。 */
export function UnclaimedSubsessionProposalsSlot({ parentSessionId, claimedProposalIds }) {
  const pid = typeof parentSessionId === 'string' && parentSessionId ? parentSessionId.toLowerCase() : '';
  const allForParent = useStore((s) => (
    pid ? (s.subsessionProposalsByParent?.[pid] || EMPTY_PROPOSALS) : EMPTY_PROPOSALS
  ));
  const authBlocked = useStore((s) => (
    pid ? Boolean(s.subsessionProposalsAuthBlockedByParent?.[pid]) : false
  ));

  const unclaimed = useMemo(() => {
    if (!allForParent.length) return EMPTY_PROPOSALS;
    const claimed = claimedProposalIds instanceof Set ? claimedProposalIds : new Set();
    const out = allForParent.filter((p) => !claimed.has(p.id) && p.status !== 'dismissed');
    return out.length ? out : EMPTY_PROPOSALS;
  }, [allForParent, claimedProposalIds]);

  if (authBlocked) {
    return (
      <div className="px-6">
        <div className="max-w-[var(--content-max)] mx-auto">
          <SubsessionDesktopHostPlaceholder />
        </div>
      </div>
    );
  }
  if (!unclaimed.length) return null;
  return (
    <div className="px-6 pb-2" data-testid="subsession-proposals-fallback-slot">
      <div className="max-w-[var(--content-max)] mx-auto">
        <SubsessionProposalGroup
          parentSessionId={pid}
          proposals={unclaimed}
          label={unclaimed.length >= 2 ? `待处理子会话建议（${unclaimed.length} 条）` : null}
        />
      </div>
    </div>
  );
}
