// r345: 支线会话前端专属 UI 组件（侧栏展开双分组、支线顶部控制条、全局非阻塞提示条）。
// 独立于 App.jsx 的 SessionItem 区域，保持侧栏行静态守卫整洁且所有图标统一经 Icon.jsx。
import React, { useEffect, useRef, useState } from 'react';
import {
  ArchiveBoxDown, ArchiveRestore, BellOff, Bot, Check, Columns2, Copy, CornerLeftUp,
  ExternalLink, GitBranch, Loader2, Lock, MapPin, MoreVertical, Pencil, Pin, Settings, Sparkles, Trash2, Wrench, X,
} from './Icon.jsx';
import { AnchoredPopover } from './SessionSelectors.jsx';
import {
  useStore,
  canCreateSideBranchByAuth,
  canPromoteSideBranchByAuth,
  mustForceNoToolsByAuth,
} from '../stores/sessionStore.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { useXsEnabled } from '../utils/xsession.js';
import { resolveSessionTitle } from '../utils/sessionTitle.js';
import { completionTracker } from '../utils/sessionDots.js';

function SideBranchRowItem({
  branchSession,
  isSelected,
  running,
  pinned = false,
  onSelect,
  onOpenSplit,
  onTogglePin = null,
  onArchive = null,
  onDelete = null,
}) {
  const sid = branchSession.sessionId;
  const customTitle = useStore((s) => s.customTitles[sid]);
  const autoTitle = useStore((s) => s.autoTitles[sid]);
  const setCustomTitle = useStore((s) => s.setCustomTitle);
  const branchMeta = useStore((s) => s.sideBranchesById?.[sid?.toLowerCase()]);

  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [updatingNotify, setUpdatingNotify] = useState(false);
  const renameSettledRef = useRef(false);
  const menuBtnRef = useRef(null);
  const rowRef = useRef(null);

  const isArchived = !!branchSession.archived;
  const title = resolveSessionTitle(branchSession, customTitle, autoTitle) || `支线 ${String(sid || '').slice(0, 8)}`;

  const startRename = (e) => {
    e?.stopPropagation();
    renameSettledRef.current = false;
    setMenuOpen(false);
    setDraft(title.slice(0, 200));
    setRenaming(true);
  };
  const saveRename = () => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    setCustomTitle(sid, draft);
    setRenaming(false);
  };
  const cancelRename = () => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    setRenaming(false);
  };
  const handleToggleNotify = async (e) => {
    e?.stopPropagation();
    setMenuOpen(false);
    if (updatingNotify || !sid) return;
    setUpdatingNotify(true);
    try {
      const nextVal = !branchMeta?.notifyParent;
      const res = await useStore.getState().updateSideBranchPrefs(sid, { notifyParent: nextVal });
      if (!res?.ok) {
        useStore.getState().showSideBranchNotice({ tone: 'error', text: res?.error || '切换自动通知失败' });
      } else if (res.warning) {
        useStore.getState().showSideBranchNotice({ tone: 'warn', text: res.warning });
      }
    } finally {
      setUpdatingNotify(false);
    }
  };
  const handleDeleteBranch = async (e) => {
    e?.stopPropagation();
    setMenuOpen(false);
    const ok = await confirmDialog('删除该支线会话的本地历史记录？操作不可恢复。', {
      danger: true,
      confirmText: '删除',
      detail: '仅删除该支线会话，不会影响所属主会话或其他支线。',
    });
    if (ok) onDelete?.(branchSession);
  };

  if (renaming) {
    return (
      <div data-testid="sidebar-side-branch-row" className="px-2 py-1">
        <input
          autoFocus
          maxLength={200}
          value={draft}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (isImeReactKeydown(e)) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              saveRename();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.nativeEvent?.stopImmediatePropagation?.();
              cancelRename();
            }
          }}
          onBlur={saveRename}
          placeholder="自定义标题（清空恢复默认）"
          className="w-full bg-canvas border border-accent/40 rounded-md px-2 py-1 text-[0.75rem] text-ink font-body focus:outline-none focus:ring-2 focus:ring-accent/30"
        />
      </div>
    );
  }

  return (
    <div
      ref={rowRef}
      data-testid="sidebar-side-branch-row"
      role="button"
      tabIndex={0}
      onClick={(e) => { e.stopPropagation(); onSelect(branchSession); }}
      onDoubleClick={(e) => {
        if (e.target?.closest?.('button')) return;
        startRename(e);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(branchSession);
        }
      }}
      className={`group/sb relative w-full text-left px-2 py-1.5 rounded-md transition-colors cursor-pointer flex items-center gap-1.5 min-w-0 text-[0.75rem] ${
        isSelected ? 'bg-[var(--cgui-sidebar-active)] text-ink font-medium' : 'hover:bg-canvas-warm/60 text-ink-muted'
      }`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${running ? 'bg-accent animate-pulse' : 'bg-emerald-500/70'}`} />
      <GitBranch size={10} className="text-accent/80 shrink-0" />
      <span className="truncate font-body flex-1 min-w-0" title={title}>{title}</span>
      {pinned && <Pin size={9} className="text-accent fill-accent shrink-0" />}
      {branchMeta?.noTools && (
        <span className="shrink-0 px-1 rounded bg-canvas-deep/60 text-ink-faint text-[0.75rem] font-body">
          零工具
        </span>
      )}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        className={`flex items-center gap-0.5 shrink-0 transition-opacity ${
          menuOpen
            ? 'opacity-100'
            : 'opacity-100 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover/sb:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within/sb:opacity-100'
        }`}
      >
        <button
          type="button"
          data-testid="side-branch-open-split"
          onClick={(e) => { e.stopPropagation(); onOpenSplit?.(branchSession); }}
          title="分屏打开该支线会话"
          aria-label="分屏打开支线会话"
          className="w-5 h-5 rounded inline-flex items-center justify-center text-ink-faint hover:text-accent hover:bg-canvas-deep/60 transition-colors"
        >
          <Columns2 size={11} />
        </button>
        <div className="relative">
          <button
            type="button"
            ref={menuBtnRef}
            data-testid="session-actions-btn"
            aria-expanded={menuOpen}
            onClick={(e) => { e.stopPropagation(); setMenuOpen((v) => !v); }}
            title="支线操作"
            aria-label="支线操作"
            className={`w-5 h-5 rounded inline-flex items-center justify-center text-ink-faint hover:text-ink hover:bg-canvas-deep/60 transition-colors ${menuOpen ? 'bg-canvas-deep/60 text-ink' : ''}`}
          >
            <MoreVertical size={11} />
          </button>
          <AnchoredPopover
            anchorRef={menuBtnRef}
            open={menuOpen}
            onRequestClose={() => setMenuOpen(false)}
            drop="down"
            align="right"
            gap={4}
            clampSelector=".sidebar-flank"
            topAlignRef={rowRef}
            className="w-44 py-1"
            data-testid="session-actions-menu"
          >
            <button
              type="button"
              role="menuitem"
              data-testid="session-actions-pin"
              onClick={(e) => { e.stopPropagation(); setMenuOpen(false); onTogglePin?.(branchSession); }}
              className="w-full px-2.5 py-1.5 text-left text-[0.75rem] font-body text-ink-soft hover:bg-canvas-warm flex items-center gap-2 transition-colors"
            >
              <Pin size={11} className={pinned ? 'text-accent fill-accent' : 'text-ink-faint'} />
              <span>{pinned ? '取消置顶' : '置顶到列表最前'}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="session-actions-rename"
              onClick={startRename}
              className="w-full px-2.5 py-1.5 text-left text-[0.75rem] font-body text-ink-soft hover:bg-canvas-warm flex items-center gap-2 transition-colors"
            >
              <Pencil size={11} className="text-ink-faint" />
              <span>重命名</span>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="session-actions-notify-parent"
              disabled={updatingNotify}
              onClick={handleToggleNotify}
              className="w-full px-2.5 py-1.5 text-left text-[0.75rem] font-body text-ink-soft hover:bg-canvas-warm disabled:opacity-45 flex items-center gap-2 transition-colors"
            >
              {branchMeta?.notifyParent ? <Check size={11} className="text-accent" /> : <BellOff size={11} className="text-ink-faint" />}
              <span>{branchMeta?.notifyParent ? '关闭完成后通知主会话' : '开启完成后通知主会话'}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="session-actions-archive"
              onClick={(e) => { e.stopPropagation(); setMenuOpen(false); onArchive?.(branchSession); }}
              className="w-full px-2.5 py-1.5 text-left text-[0.75rem] font-body text-ink-soft hover:bg-canvas-warm flex items-center gap-2 transition-colors"
            >
              {isArchived ? <ArchiveRestore size={11} className="text-accent" /> : <ArchiveBoxDown size={11} className="text-ink-faint" />}
              <span>{isArchived ? '取消归档' : '收纳到归档页'}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="session-actions-delete"
              onClick={handleDeleteBranch}
              className="w-full px-2.5 py-1.5 text-left text-[0.75rem] font-body text-error hover:bg-error-subtle/60 border-t border-canvas-deep/40 mt-1 pt-1.5 flex items-center gap-2 transition-colors"
            >
              <Trash2 size={11} />
              <span>删除支线</span>
            </button>
          </AnchoredPopover>
        </div>
      </div>
    </div>
  );
}

/**
 * 侧栏父会话展开后的双独立分组：
 * 1) 支线会话（sidebar-side-branches-group / sidebar-side-branch-row / side-branch-open-split）
 * 2) 子智能体（sidebar-subagents-group / sidebar-subagent-row / subagent-open-split）
 */
export function SideBranchExpandedChildren({
  parentSession,
  parentTitle,
  childSideBranches = [],
  subagents = [],
  focusSessionId = null,
  pinnedSessSet = null,
  onSelectSession,
  onOpenBranchSplit,
  onOpenSubagentSplit,
  onTogglePin = null,
  onArchive = null,
  onDelete = null,
}) {
  const runningSessionIds = useStore((s) => s.runningSessionIds);
  const hasBranches = Array.isArray(childSideBranches) && childSideBranches.length > 0;
  const hasSubs = Array.isArray(subagents) && subagents.length > 0;
  if (!hasBranches && !hasSubs) return null;

  return (
    <div className="ml-5 pl-2 border-l border-canvas-deep space-y-2 mb-1.5 mt-0.5">
      {hasBranches && (
        <div data-testid="sidebar-side-branches-group" className="space-y-0.5">
          <div className="px-2 py-0.5 text-[0.75rem] font-medium text-ink-faint font-body flex items-center justify-between">
            <span>支线会话</span>
            <span className="font-mono tabular-nums">{childSideBranches.length}</span>
          </div>
          {childSideBranches.map((sb) => (
            <SideBranchRowItem
              key={sb.sessionId}
              branchSession={sb}
              isSelected={!!sb.sessionId && focusSessionId === sb.sessionId}
              running={runningSessionIds instanceof Set && runningSessionIds.has(sb.sessionId)}
              pinned={pinnedSessSet instanceof Set && pinnedSessSet.has(sb.sessionId)}
              onSelect={onSelectSession}
              onOpenSplit={onOpenBranchSplit}
              onTogglePin={onTogglePin}
              onArchive={onArchive}
              onDelete={onDelete}
            />
          ))}
        </div>
      )}
      {hasSubs && (
        <div data-testid="sidebar-subagents-group" className="space-y-0.5">
          <div className="px-2 py-0.5 text-[0.75rem] font-medium text-ink-faint font-body flex items-center justify-between">
            <span>子智能体</span>
            <span className="font-mono tabular-nums">{subagents.length}</span>
          </div>
          {subagents.map((sub) => {
            const label = sub.description || sub.firstPrompt || sub.agentType || '子任务';
            const subObj = {
              ...sub,
              isSubagent: true,
              parentSessionId: parentSession.sessionId,
              parentTitle,
              projectPath: sub.projectPath || parentSession.projectPath,
              projectHash: sub.projectHash || parentSession.projectHash,
            };
            return (
              <div
                key={sub.sessionId || sub.toolUseId}
                data-testid="sidebar-subagent-row"
                role="button"
                tabIndex={0}
                onClick={(e) => { e.stopPropagation(); onSelectSession(subObj); }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectSession(subObj);
                  }
                }}
                className="group/sub w-full text-left px-2 py-1.5 rounded-md hover:bg-canvas-warm/50 transition-colors cursor-pointer flex items-center gap-1.5 min-w-0 text-[0.75rem]"
              >
                <Bot size={10} className="text-violet-600/80 shrink-0" />
                <span className="text-ink-muted font-body truncate flex-1 min-w-0" title={label}>{label}</span>
                {sub.agentType && sub.agentType !== label && (
                  <span className="text-[0.75rem] px-1 rounded bg-canvas-deep/60 text-ink-faint font-mono shrink-0 max-w-[84px] truncate">{sub.agentType}</span>
                )}
                {sub.messageCount != null && (
                  <span className="text-[0.75rem] text-ink-ghost font-mono shrink-0">{sub.messageCount}</span>
                )}
                <button
                  type="button"
                  data-testid="subagent-open-split"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSubagentSplit?.(parentSession, sub);
                  }}
                  title="分屏打开该子智能体"
                  aria-label="分屏打开子智能体"
                  className="shrink-0 w-5 h-5 rounded inline-flex items-center justify-center text-ink-faint hover:text-accent hover:bg-canvas-deep/60 opacity-100 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover/sub:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within/sub:opacity-100 transition-opacity"
                >
                  <Columns2 size={11} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 统计一组支线中是否存在运行中或未读支线（供父会话收起态徽标点提示）。 */
export function hasActiveOrUnreadChildBranch(childSideBranches, runningSessionIds) {
  if (!Array.isArray(childSideBranches) || childSideBranches.length === 0) return false;
  for (const sb of childSideBranches) {
    if (!sb?.sessionId) continue;
    if (runningSessionIds instanceof Set && runningSessionIds.has(sb.sessionId)) return true;
    if (completionTracker.has(sb.sessionId)) return true;
  }
  return false;
}

function formatNotifyStatusText(branch, xsEnabled, localWarning) {
  if (localWarning) return localWarning;
  const st = branch?.lastNotifyStatus;
  if (branch?.notifyParent && !xsEnabled) {
    return '跨会话总开关未开启，回合完成后暂不自动通知主会话';
  }
  if (!st) {
    return branch?.notifyParent ? '已开启：每轮完成后将自动通知主会话' : '';
  }
  if (st.state === 'delivered') return '已自动通知主会话';
  if (st.state === 'queued') return '主会话运行中，汇报已入队等待投递';
  if (st.state === 'card') {
    if (st.reason === 'class-mismatch') return '权限类别不同，汇报已降级为主会话待处理卡片';
    if (st.reason === 'chain-limit') return '已达跨会话连锁上限，汇报已转为待处理卡片';
    return '汇报已送达主会话待处理卡片';
  }
  if (st.state === 'skipped') {
    if (st.reason === 'XS_DISABLED') return '跨会话总开关已关闭，本轮未自动通知';
    if (st.reason === 'SAME_TURN_ALREADY_SENT') return '本回合已主动发送跨会话消息，已跳过重复汇报';
    if (st.reason === 'EMPTY_REPLY') return '本回合无有效回复文本，未自动通知';
    if (st.reason === 'COOLDOWN') return '触发通知冷却/频控，本轮暂跳过';
    if (st.reason === 'PARENT_ARCHIVED') return '所属主会话已归档，无法自动通知';
    if (st.reason === 'PARENT_DELETED') return '所属主会话已删除，无法自动通知';
    return '本轮未触发自动通知';
  }
  if (st.state === 'failed') return '自动通知投递失败，请稍后重试或手动带回';
  return '';
}

/**
 * 支线会话顶部控制条（位于对话区上方、顶栏下方），同时支持正式支线与纯内存草稿支线：
 * - 条上常驻：支线标识、来源锚点条（anchorSlot）、创建中/摘要中「取消」、「更多」折叠按钮
 * - r389: 下列选项全部收进「更多」菜单（AnchoredPopover，role=menu）：
 *   工具模式开关（完整工具 / 仅对话（零工具）；公网 standard 锁定仅对话）、
 *   完成后通知主会话开关 + 通知状态提示 + 前往设置、
 *   正式态「总结带回主输入框」与「升格为独立主会话」（仅本机/lan-parity 可见可用，二次确认）、
 *   定位来源、分屏态「关闭分屏」
 */
export function SideBranchControlBar({
  branch = null,
  draftBranch = null,
  paneCount = 1,
  model = null,
  lastAssistantText = '',
  onQuoteLastReply = null,
  onCloseSplit = null,
  onCancelDraftCreate = null,
  locating = false,
  onLocateSource = null,
  anchorSlot = null,
}) {
  const xsEnabled = useXsEnabled();
  const remoteAuth = useStore((s) => s.remoteAuth);
  const [updatingTools, setUpdatingTools] = useState(false);
  const [updatingNotify, setUpdatingNotify] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [localWarning, setLocalWarning] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const moreBtnRef = useRef(null);
  const summarizeAbortRef = useRef(null);
  const userCancelledRef = useRef(false);

  const isDraft = Boolean(!branch?.sessionId && draftBranch?.sideBranchDraft === true);
  const identityKey = isDraft ? draftBranch?.draftId : branch?.sessionId;

  useEffect(() => {
    setLocalWarning('');
    userCancelledRef.current = false;
    summarizeAbortRef.current?.abort();
    summarizeAbortRef.current = null;
    setSummarizing(false);
    setPromoting(false);
    setMoreOpen(false);
    return () => {
      summarizeAbortRef.current?.abort();
      summarizeAbortRef.current = null;
    };
  }, [identityKey]);

  if (!isDraft && !branch?.sessionId) return null;

  const forceNoTools = mustForceNoToolsByAuth(remoteAuth);
  const canMutateBranch = canCreateSideBranchByAuth(remoteAuth);
  const canPromote = !isDraft && canPromoteSideBranchByAuth(remoteAuth);
  const isCreating = Boolean(isDraft && draftBranch?.creating);
  const effectiveNoTools = isDraft
    ? (forceNoTools ? true : Boolean(draftBranch?.noTools))
    : Boolean(branch?.noTools);
  const effectiveNotify = isDraft ? Boolean(draftBranch?.notifyParent) : Boolean(branch?.notifyParent);
  const toolsLocked = forceNoTools && effectiveNoTools;

  const statusText = isDraft
    ? (isCreating ? '正在创建支线并发送首句…' : (effectiveNotify && !xsEnabled ? '跨会话总开关未开启，回合完成后暂不自动通知主会话' : ''))
    : formatNotifyStatusText(branch, xsEnabled, localWarning);
  const showOpenXsSettings = Boolean(effectiveNotify && !xsEnabled);

  const toggleTools = async () => {
    if (!canMutateBranch || updatingTools || isCreating || toolsLocked) return;
    if (isDraft) {
      useStore.getState().updateSideBranchDraftPrefs(draftBranch.draftId, { noTools: !effectiveNoTools });
      return;
    }
    setUpdatingTools(true);
    try {
      const res = await useStore.getState().updateSideBranchPrefs(branch.sessionId, { noTools: !branch.noTools });
      if (!res?.ok) {
        useStore.getState().showSideBranchNotice({ tone: 'error', text: res?.error || '切换支线工具模式失败' });
      }
    } finally {
      setUpdatingTools(false);
    }
  };

  const toggleNotify = async () => {
    if (!canMutateBranch || updatingNotify || isCreating) return;
    const nextNotify = !effectiveNotify;
    const openXsSettings = [{
      label: '前往设置',
      onClick: () => {
        useStore.getState().dismissSideBranchNotice();
        window.dispatchEvent(new CustomEvent('cgui:open-settings', { detail: { section: 'set-xsession', tab: 'session' } }));
      },
    }];
    if (isDraft) {
      useStore.getState().updateSideBranchDraftPrefs(draftBranch.draftId, { notifyParent: nextNotify });
      if (nextNotify && !xsEnabled) {
        useStore.getState().showSideBranchNotice({
          tone: 'warn',
          text: '跨会话总开关未开启，回合完成后暂不自动通知主会话',
          actions: openXsSettings,
        });
      }
      return;
    }
    setUpdatingNotify(true);
    setLocalWarning('');
    try {
      const res = await useStore.getState().updateSideBranchPrefs(branch.sessionId, { notifyParent: nextNotify });
      if (!res?.ok) {
        useStore.getState().showSideBranchNotice({ tone: 'error', text: res?.error || '切换自动通知失败' });
      } else if (nextNotify && (res.warning || !xsEnabled)) {
        if (res.warning) setLocalWarning(res.warning);
        useStore.getState().showSideBranchNotice({
          tone: 'warn',
          text: res.warning || '跨会话总开关未开启，回合完成后暂不自动通知主会话',
          actions: !xsEnabled ? openXsSettings : undefined,
        });
      }
    } finally {
      setUpdatingNotify(false);
    }
  };

  const handlePromote = async () => {
    if (isDraft || !canPromote || promoting || !branch?.sessionId) return;
    const confirmed = await confirmDialog('将此支线升格为独立主会话？', {
      confirmText: '确认升格',
      cancelText: '取消',
      detail: '升格后将解除与原主会话的父子关联、停止向原主会话自动汇报，并保留全部对话历史（不会自动放宽原受限权限）。流式运行中升格不断流。',
    });
    if (!confirmed) return;
    setPromoting(true);
    try {
      const res = await useStore.getState().promoteSideBranch(branch.sessionId, branch.projectHash);
      if (!res?.ok) {
        useStore.getState().showSideBranchNotice({ tone: 'error', text: res?.error || '升格为独立主会话失败' });
      }
    } finally {
      setPromoting(false);
    }
  };

  const handleCancelSummarize = () => {
    userCancelledRef.current = true;
    summarizeAbortRef.current?.abort();
  };

  const handleSummarizeToParent = async () => {
    if (!canMutateBranch || isDraft || summarizing || !branch?.sessionId) return;
    setSummarizing(true);
    const st = useStore.getState();
    const ctrl = new AbortController();
    userCancelledRef.current = false;
    summarizeAbortRef.current = ctrl;
    const fallbackCopyText = String(lastAssistantText || '').trim() || '（当前支线暂无末条回复可复制）';
    try {
      const check = await st.verifyParentTargetBeforeBringBack(branch);
      if (userCancelledRef.current) return;
      if (!check.ok) {
        if (check.reason === 'archived') {
          st.showSideBranchNotice({
            tone: 'warn',
            text: '所属主会话已归档，暂不可用，无法直接带回主输入框。可复制到剪贴板保存。',
            copyText: fallbackCopyText,
          });
        } else if (check.reason === 'deleted') {
          st.showSideBranchNotice({
            tone: 'warn',
            text: '所属主会话已删除或不存在，当前支线已自动解绑。可复制到剪贴板保存。',
            copyText: fallbackCopyText,
          });
        } else {
          st.showSideBranchNotice({
            tone: 'error',
            text: '核验所属主会话状态失败，请稍后重试',
            copyText: String(lastAssistantText || '').trim() || null,
          });
        }
        return;
      }
      if (ctrl.signal.aborted) return;

      const payload = { projectHash: branch.projectHash };
      if (typeof model === 'string' && model.trim()) payload.model = model.trim();
      const res = await fetch(`/api/side-branches/${encodeURIComponent(branch.sessionId)}/summarize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        const fallbackActions = [];
        if (typeof onQuoteLastReply === 'function' && lastAssistantText) {
          fallbackActions.push({
            label: '引用末条回复',
            onClick: () => {
              st.dismissSideBranchNotice();
              onQuoteLastReply(lastAssistantText);
            },
          });
        }
        fallbackActions.push({
          label: '重试',
          onClick: () => {
            st.dismissSideBranchNotice();
            void handleSummarizeToParent();
          },
        });
        if (res.status === 504 || data?.code === 'SIDE_BRANCH_SUMMARY_TIMEOUT') {
          st.showSideBranchNotice({
            tone: 'warn',
            text: '支线摘要生成超时，可重试或直接引用末条回复到主输入框。',
            actions: fallbackActions,
          });
        } else if (res.status === 429 || data?.code === 'SIDE_BRANCH_SUMMARY_BUSY') {
          st.showSideBranchNotice({
            tone: 'warn',
            text: '当前摘要请求繁忙，请稍后重试或直接引用末条回复。',
            actions: fallbackActions,
          });
        } else if (res.status === 404 && data?.code === 'SIDE_BRANCH_NOT_FOUND') {
          st.applySideBranchDelta({ op: 'remove', sessionId: branch.sessionId });
          void st.hydrateSideBranches();
          st.showSideBranchNotice({
            tone: 'warn',
            text: data?.error || '所属主会话已不存在，当前支线已自动解绑。可复制到剪贴板保存。',
            copyText: fallbackCopyText,
          });
        } else if (res.status === 409 && data?.code === 'PARENT_ARCHIVED') {
          void st.hydrateSideBranches();
          st.showSideBranchNotice({
            tone: 'warn',
            text: '所属主会话已归档，不可用。可复制到剪贴板保存。',
            copyText: fallbackCopyText,
          });
        } else {
          st.showSideBranchNotice({
            tone: 'error',
            text: data?.error || '支线摘要生成失败，请重试或引用末条回复。',
            actions: fallbackActions,
          });
        }
        return;
      }

      const headerTitle = data.sourceTitle || '支线会话';
      const formatted = `【来自支线「${headerTitle}」的结论摘要】\n${data.summary}`;
      await st.fillSessionComposer(branch.parentSessionId, {
        text: formatted,
        append: true,
        projectHash: branch.projectHash,
        focusSession: true,
        fallbackSession: check.parent || null,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || ctrl.signal.aborted) {
        return;
      }
      st.showSideBranchNotice({
        tone: 'error',
        text: '支线摘要请求异常，请重试或直接引用末条回复。',
      });
    } finally {
      if (summarizeAbortRef.current === ctrl) summarizeAbortRef.current = null;
      setSummarizing(false);
    }
  };

  return (
    <div
      data-testid="side-branch-bar"
      data-side-branch-draft={isDraft ? '1' : undefined}
      className="shrink-0 border-b border-canvas-deep/60 bg-canvas-warm/70 text-[length:var(--fs-meta)] leading-[1.2] font-body relative z-20"
    >
      <div className="px-3 py-1.5 flex items-center gap-2 flex-wrap">
        <span className="inline-flex items-center gap-1 font-medium text-accent shrink-0">
          {isCreating ? <Loader2 size={13} className="animate-spin" /> : <GitBranch size={13} />}
          <span>{isDraft ? '支线草稿' : '支线会话'}</span>
        </span>
        <div className="ml-auto flex items-center gap-1.5 shrink-0">
          {isDraft && isCreating && typeof onCancelDraftCreate === 'function' && (
            <button
              type="button"
              data-testid="side-branch-cancel-create"
              onClick={onCancelDraftCreate}
              title="取消创建支线会话并中止请求"
              className="h-6 px-2 rounded-md border border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm text-[length:var(--fs-meta)] leading-[1.2] inline-flex items-center gap-1 transition-colors"
            >
              <X size={13} />
              <span>取消</span>
            </button>
          )}
          {!isDraft && summarizing && (
            <button
              type="button"
              data-testid="side-branch-summarize-cancel"
              onClick={handleCancelSummarize}
              title="取消当前摘要生成并终止后台摘要进程"
              className="h-6 px-2 rounded-md border border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm text-[length:var(--fs-meta)] leading-[1.2] inline-flex items-center gap-1 transition-colors"
            >
              <X size={13} />
              <span>取消</span>
            </button>
          )}
          <button
            type="button"
            ref={moreBtnRef}
            data-testid="side-branch-more-btn"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            aria-label="更多"
            title="更多支线操作"
            onClick={() => setMoreOpen((v) => !v)}
            className={`h-6 px-2 rounded-md border text-[length:var(--fs-meta)] leading-[1.2] inline-flex items-center gap-1 shrink-0 transition-colors ${
              moreOpen
                ? 'border-accent/50 bg-accent/10 text-accent'
                : 'border-canvas-deep bg-canvas text-ink-soft hover:text-ink hover:bg-canvas-warm'
            }`}
          >
            <MoreVertical size={13} className="shrink-0" />
            <span>更多</span>
          </button>
        </div>
      </div>
      <AnchoredPopover
        anchorRef={moreBtnRef}
        open={moreOpen}
        onRequestClose={() => setMoreOpen(false)}
        drop="down"
        align="right"
        gap={4}
        role="menu"
        aria-label="更多支线操作"
        className="w-56 py-1"
        data-testid="side-branch-more-menu"
      >
        <button
          type="button"
          role="menuitem"
          data-testid="side-branch-tools-toggle"
          disabled={!canMutateBranch || updatingTools || isCreating || toolsLocked}
          aria-pressed={effectiveNoTools}
          onClick={async () => { try { await toggleTools(); } finally { setMoreOpen(false); } }}
          title={!canMutateBranch
            ? '当前访问模式不允许修改支线工具设置'
            : (toolsLocked
              ? '当前公网受限模式锁定为仅对话（零工具），不可切换为完整工具'
              : (effectiveNoTools ? '当前为仅对话（零工具/零MCP/零技能），点击切回完整工具' : '当前允许使用完整工具，点击切换为仅对话（零工具）'))}
          className={`w-full px-2.5 py-1.5 text-left text-[0.75rem] leading-[1.4] font-body hover:bg-canvas-warm flex items-center gap-2 transition-colors disabled:opacity-45 ${
            effectiveNoTools ? 'text-amber-700' : 'text-ink-soft'
          }`}
        >
          {toolsLocked ? <Lock size={13} className="shrink-0" /> : <Wrench size={13} className="shrink-0" />}
          <span>{effectiveNoTools ? '仅对话（零工具）' : '完整工具'}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          data-testid="side-branch-notify-toggle"
          disabled={!canMutateBranch || updatingNotify || isCreating}
          onClick={async () => { try { await toggleNotify(); } finally { setMoreOpen(false); } }}
          aria-pressed={effectiveNotify}
          title={!canMutateBranch
            ? '当前访问模式不允许修改支线自动通知设置'
            : '开启后，支线每轮对话完成时自动通过跨会话渠道向主会话汇报结论'}
          className={`w-full px-2.5 py-1.5 text-left text-[0.75rem] leading-[1.4] font-body hover:bg-canvas-warm flex items-center gap-2 transition-colors disabled:opacity-45 ${
            effectiveNotify ? 'text-accent font-medium' : 'text-ink-soft'
          }`}
        >
          {effectiveNotify ? <Check size={13} className="shrink-0" /> : <BellOff size={13} className="shrink-0" />}
          <span>完成后通知主会话</span>
        </button>

        {statusText && (
          <div
            data-testid="side-branch-notify-status"
            className="px-2.5 pb-1.5 pt-0.5 text-[0.75rem] leading-[1.4] font-body text-ink-faint break-words"
            title={statusText}
          >
            {statusText}
          </div>
        )}

        {showOpenXsSettings && (
          <button
            type="button"
            role="menuitem"
            data-testid="side-branch-open-xs-settings"
            onClick={() => {
              setMoreOpen(false);
              window.dispatchEvent(new CustomEvent('cgui:open-settings', { detail: { section: 'set-xsession', tab: 'session' } }));
            }}
            className="w-full px-2.5 py-1.5 text-left text-[0.75rem] leading-[1.4] font-body text-accent hover:bg-canvas-warm flex items-center gap-2 transition-colors"
            title="打开设置中的「跨会话消息」总开关"
          >
            <Settings size={13} className="shrink-0" />
            <span>前往设置</span>
          </button>
        )}

        {!isDraft && (
          <button
            type="button"
            role="menuitem"
            data-testid="side-branch-summarize-to-parent"
            disabled={!canMutateBranch || summarizing}
            onClick={() => { setMoreOpen(false); void handleSummarizeToParent(); }}
            title={!canMutateBranch
              ? '当前访问模式不允许生成支线摘要'
              : '由一次性零工具模型总结本支线核心结论，填入主会话输入框（不自动发送、不写盘）'}
            className="w-full px-2.5 py-1.5 text-left text-[0.75rem] leading-[1.4] font-body text-accent hover:bg-canvas-warm flex items-center gap-2 transition-colors disabled:opacity-45 border-t border-canvas-deep/40 mt-1 pt-1.5"
          >
            {summarizing ? <Loader2 size={13} className="animate-spin shrink-0" /> : <Sparkles size={13} className="shrink-0" />}
            <span>{summarizing ? '正在生成摘要…' : '总结带回主输入框'}</span>
          </button>
        )}

        {canPromote && (
          <button
            type="button"
            role="menuitem"
            data-testid="side-branch-promote"
            disabled={promoting}
            onClick={() => { setMoreOpen(false); void handlePromote(); }}
            title="将此支线升格为独立主会话（解除父子关联、保留历史、不自动提权）"
            className="w-full px-2.5 py-1.5 text-left text-[0.75rem] leading-[1.4] font-body text-ink-soft hover:bg-canvas-warm flex items-center gap-2 transition-colors disabled:opacity-45"
          >
            {promoting ? <Loader2 size={13} className="animate-spin shrink-0" /> : <ExternalLink size={13} className="shrink-0" />}
            <span>升格为独立主会话</span>
          </button>
        )}

        {typeof onLocateSource === 'function' && (
          <button
            type="button"
            role="menuitem"
            data-testid="side-branch-locate-source"
            disabled={locating}
            onClick={() => { setMoreOpen(false); void onLocateSource(); }}
            title="在所属主会话中定位并高亮来源轮次"
            className="w-full px-2.5 py-1.5 text-left text-[0.75rem] leading-[1.4] font-body text-accent hover:bg-canvas-warm flex items-center gap-2 transition-colors disabled:opacity-45 border-t border-canvas-deep/40 mt-1 pt-1.5"
          >
            {locating ? <Loader2 size={13} className="animate-spin shrink-0" /> : <MapPin size={13} className="shrink-0" />}
            <span>定位来源</span>
          </button>
        )}

        {paneCount > 1 && typeof onCloseSplit === 'function' && (
          <button
            type="button"
            role="menuitem"
            data-testid="side-branch-close-split"
            onClick={() => { setMoreOpen(false); onCloseSplit(); }}
            title="一键关闭当前支线分屏（后台运行不中断，焦点回主会话）"
            className="w-full px-2.5 py-1.5 text-left text-[0.75rem] leading-[1.4] font-body text-ink-soft hover:bg-canvas-warm flex items-center gap-2 transition-colors"
          >
            <X size={13} className="shrink-0" />
            <span>关闭分屏</span>
          </button>
        )}
      </AnchoredPopover>
      {anchorSlot}
    </div>
  );
}

/**
 * r365 / r389: 支线顶部单行来源锚点条（正式活跃支线只读继承摘要 + 草稿来源提示）。
 * 展开/收起继承历史入口已删除；定位来源移入控制条的「更多」菜单。
 */
export function SideBranchInheritAnchorBar({
  isDraft = false,
  parentTitle = '',
  upToUuid = null,
  summary = null,
}) {
  if (!isDraft && !summary) return null;
  const turns = Number.isInteger(summary?.inheritedTurnCount) ? summary.inheritedTurnCount : 0;
  const items = Number.isInteger(summary?.inheritedItemCount) ? summary.inheritedItemCount : 0;
  const label = isDraft
    ? `源自「${parentTitle || '主会话'}」${upToUuid ? '指定轮次' : '最新对话'}（未保存草稿，发送首句时落盘）`
    : `继承自「${parentTitle || '主会话'}」${turns > 0 ? `前 ${turns} 轮对话` : ` ${items} 条历史消息`}`;

  return (
    <div
      data-testid="side-branch-inherit-bar"
      className="px-3 py-1 border-t border-canvas-deep/50 bg-canvas-warm/40 flex items-center gap-2 text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted"
    >
      <GitBranch size={13} className="text-accent shrink-0" />
      <span className="truncate flex-1 min-w-0" title={label}>{label}</span>
    </div>
  );
}

/** 全局非阻塞支线提示条（支持复制到剪贴板、重试、引用末条回复等降级操作）。 */
export function SideBranchNoticeBanner() {
  const notice = useStore((s) => s.sideBranchNotice);
  const dismiss = useStore((s) => s.dismissSideBranchNotice);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [notice?.id]);

  if (!notice) return null;

  const handleCopy = async () => {
    if (!notice.copyText) return;
    try {
      await navigator.clipboard?.writeText?.(notice.copyText);
    } catch { /* 剪贴板不可用时仍给出已触发反馈 */ }
    setCopied(true);
  };

  return (
    <div
      data-testid="side-branch-notice"
      role="status"
      className="fixed top-[60px] left-1/2 -translate-x-1/2 z-[10100] pointer-events-none max-w-[calc(var(--app-w,100vw)-2rem)]"
    >
      <div className="pointer-events-auto glass-popover w-[460px] max-w-full rounded-panel shadow-popover px-4 py-2.5 animate-glass-rise ring-1 ring-amber-400/50">
        <div className="flex items-start gap-2">
          <CornerLeftUp size={13} className="mt-1 shrink-0 text-accent" />
          <div className="flex-1 min-w-0 space-y-2">
            <div className="text-[0.8125rem] leading-relaxed text-ink font-body">{notice.text}</div>
            {(notice.copyText || (notice.actions && notice.actions.length > 0)) && (
              <div className="flex items-center gap-1.5 flex-wrap">
                {notice.copyText && (
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="h-6 px-2.5 rounded border border-accent/40 bg-accent/10 text-accent hover:bg-accent/15 text-[0.75rem] font-body inline-flex items-center gap-1"
                  >
                    {copied ? <Check size={11} /> : <Copy size={11} />}
                    <span>{copied ? '已复制到剪贴板' : '复制到剪贴板'}</span>
                  </button>
                )}
                {(notice.actions || []).map((act, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => act.onClick?.()}
                    className="h-6 px-2.5 rounded border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft hover:text-ink text-[0.75rem] font-body"
                  >
                    {act.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={dismiss}
            aria-label="关闭提示"
            className="shrink-0 p-0.5 rounded text-ink-faint hover:text-ink"
          >
            <X size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}
