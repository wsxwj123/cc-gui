// r345: 支线会话前端专属 UI 组件（侧栏展开双分组、支线顶部控制条、全局非阻塞提示条）。
// 独立于 App.jsx 的 SessionItem 区域，保持侧栏行静态守卫整洁且所有图标统一经 Icon.jsx。
import React, { useEffect, useRef, useState } from 'react';
import {
  ArchiveBoxDown, ArchiveRestore, BellOff, Bot, Check, Columns2, Copy, CornerLeftUp, GitBranch,
  Loader2, MoreVertical, Pencil, Pin, Settings, Sparkles, Trash2, Wrench, X,
} from './Icon.jsx';
import { AnchoredPopover } from './SessionSelectors.jsx';
import { useStore } from '../stores/sessionStore.js';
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
        <span className="shrink-0 px-1 rounded bg-canvas-deep/60 text-ink-faint text-[0.625rem] font-body">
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
          <div className="px-2 py-0.5 text-[0.6875rem] font-medium text-ink-faint font-body flex items-center justify-between">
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
          <div className="px-2 py-0.5 text-[0.6875rem] font-medium text-ink-faint font-body flex items-center justify-between">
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
                  <span className="text-[0.625rem] px-1 rounded bg-canvas-deep/60 text-ink-faint font-mono shrink-0 max-w-[84px] truncate">{sub.agentType}</span>
                )}
                {sub.messageCount != null && (
                  <span className="text-[0.6875rem] text-ink-ghost font-mono shrink-0">{sub.messageCount}</span>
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
 * 支线会话顶部控制条（位于对话区上方、顶栏下方）：
 * - 工具模式开关（完整工具 / 仅对话（零工具））
 * - 完成后通知主会话开关 + 通知状态提示
 * - 「总结带回主输入框」按钮（前置核验父会话存活/归档、504/429 降级引用）
 */
export function SideBranchControlBar({
  branch,
  model = null,
  lastAssistantText = '',
  onQuoteLastReply = null,
}) {
  const xsEnabled = useXsEnabled();
  const [updatingTools, setUpdatingTools] = useState(false);
  const [updatingNotify, setUpdatingNotify] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [localWarning, setLocalWarning] = useState('');
  const summarizeAbortRef = useRef(null);
  const userCancelledRef = useRef(false);

  useEffect(() => {
    setLocalWarning('');
    userCancelledRef.current = false;
    summarizeAbortRef.current?.abort();
    summarizeAbortRef.current = null;
    setSummarizing(false);
    return () => {
      summarizeAbortRef.current?.abort();
      summarizeAbortRef.current = null;
    };
  }, [branch?.sessionId]);

  if (!branch?.sessionId) return null;

  const statusText = formatNotifyStatusText(branch, xsEnabled, localWarning);
  const showOpenXsSettings = Boolean(branch.notifyParent && !xsEnabled);

  const toggleTools = async () => {
    if (updatingTools) return;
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
    if (updatingNotify) return;
    setUpdatingNotify(true);
    setLocalWarning('');
    try {
      const res = await useStore.getState().updateSideBranchPrefs(branch.sessionId, { notifyParent: !branch.notifyParent });
      if (!res?.ok) {
        useStore.getState().showSideBranchNotice({ tone: 'error', text: res?.error || '切换自动通知失败' });
      } else if (res.warning) {
        setLocalWarning(res.warning);
      }
    } finally {
      setUpdatingNotify(false);
    }
  };

  const handleCancelSummarize = () => {
    userCancelledRef.current = true;
    summarizeAbortRef.current?.abort();
  };

  const handleSummarizeToParent = async () => {
    if (summarizing) return;
    setSummarizing(true);
    const st = useStore.getState();
    const ctrl = new AbortController();
    userCancelledRef.current = false;
    summarizeAbortRef.current = ctrl;
    const fallbackCopyText = String(lastAssistantText || '').trim() || '（当前支线暂无末条回复可复制）';
    try {
      // B21 前置真实核验所属主会话是否已归档或已被删（避免发无意义摘要模型请求）
      // 注意：verifyParentTargetBeforeBringBack 检测到父会话已删时会立即 applySideBranchDelta 卸载本控制条，
      // 卸载会触发 ctrl.abort()，故此处仅按 userCancelledRef 判定主动取消，确保仍能弹出删除与复制兜底提示。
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
      className="shrink-0 px-3 py-1.5 border-b border-canvas-deep/60 bg-canvas-warm/70 flex items-center gap-2 flex-wrap text-[0.75rem] font-body relative z-20"
    >
      <span className="inline-flex items-center gap-1 font-medium text-accent shrink-0">
        <GitBranch size={12} />
        <span>支线会话</span>
      </span>

      <button
        type="button"
        data-testid="side-branch-tools-toggle"
        disabled={updatingTools}
        onClick={toggleTools}
        title={branch.noTools ? '当前为仅对话（零工具/零MCP/零技能），点击切回完整工具' : '当前允许使用完整工具，点击切换为仅对话（零工具）'}
        className={`h-6 px-2 rounded-md border text-[0.75rem] inline-flex items-center gap-1 transition-colors disabled:opacity-50 ${
          branch.noTools
            ? 'border-amber-400/70 bg-amber-500/10 text-amber-700'
            : 'border-canvas-deep bg-canvas text-ink-soft hover:text-ink'
        }`}
      >
        <Wrench size={11} className="shrink-0" />
        <span>{branch.noTools ? '仅对话（零工具）' : '完整工具'}</span>
      </button>

      <button
        type="button"
        data-testid="side-branch-notify-toggle"
        disabled={updatingNotify}
        onClick={toggleNotify}
        aria-pressed={Boolean(branch.notifyParent)}
        title="开启后，支线每轮对话完成时自动通过跨会话渠道向主会话汇报结论"
        className={`h-6 px-2 rounded-md border text-[0.75rem] inline-flex items-center gap-1 transition-colors disabled:opacity-50 ${
          branch.notifyParent
            ? 'border-accent/50 bg-accent/10 text-accent font-medium'
            : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink'
        }`}
      >
        {branch.notifyParent ? <Check size={11} className="shrink-0" /> : <BellOff size={11} className="shrink-0" />}
        <span>完成后通知主会话</span>
      </button>

      {(branch.notifyParent || branch.lastNotifyStatus || localWarning) && statusText && (
        <span
          data-testid="side-branch-notify-status"
          className="text-[0.6875rem] text-ink-muted truncate max-w-[300px]"
          title={statusText}
        >
          {statusText}
        </span>
      )}

      {showOpenXsSettings && (
        <button
          type="button"
          data-testid="side-branch-open-xs-settings"
          onClick={() => window.dispatchEvent(new CustomEvent('cgui:open-settings', { detail: { section: 'set-xsession', tab: 'session' } }))}
          className="h-5 px-1.5 rounded border border-accent/35 bg-accent/10 text-accent hover:bg-accent/15 text-[0.6875rem] inline-flex items-center gap-1 shrink-0 transition-colors"
          title="打开设置中的「跨会话消息」总开关"
        >
          <Settings size={10} />
          <span>前往设置</span>
        </button>
      )}

      <div className="ml-auto flex items-center gap-1.5 shrink-0">
        {summarizing && (
          <button
            type="button"
            data-testid="side-branch-summarize-cancel"
            onClick={handleCancelSummarize}
            title="取消当前摘要生成并终止后台摘要进程"
            className="h-6 px-2 rounded-md border border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm text-[0.75rem] inline-flex items-center gap-1 transition-colors"
          >
            <X size={11} />
            <span>取消</span>
          </button>
        )}
        <button
          type="button"
          data-testid="side-branch-summarize-to-parent"
          disabled={summarizing}
          onClick={handleSummarizeToParent}
          title="由一次性零工具模型总结本支线核心结论，填入主会话输入框（不自动发送、不写盘）"
          className="h-6 px-2.5 rounded-md border border-accent/40 bg-accent/10 text-accent hover:bg-accent/15 disabled:opacity-50 text-[0.75rem] font-medium inline-flex items-center gap-1 transition-colors"
        >
          {summarizing ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} />}
          <span>{summarizing ? '正在生成摘要…' : '总结带回主输入框'}</span>
        </button>
      </div>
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
