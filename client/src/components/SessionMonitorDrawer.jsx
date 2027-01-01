import React, { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Activity, ChevronRight, Columns2, Plus, Square, Terminal, Trash2, X, Loader2 } from './Icon.jsx';
import { useStore, canCreateSideBranchByAuth } from '../stores/sessionStore.js';
import { formatTaskProgressUsage, sanitizeProgressText } from '../utils/streamProgress.js';
import { computeTokenRate, formatTokenRate } from '../utils/tokenRate.js';
import { completionTracker, getDotsVersion, subscribeDots } from '../utils/sessionDots.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { deleteSessionPermanently } from '../utils/sessionDelete.js';
import { BG_TASK_TERMINAL_STATUSES, bgTaskStatusLabel } from '../utils/bgTaskState.js';
import {
  buildArchivedSessionIdSet,
  createSessionMonitorState,
  filterActiveSideBranchesForFamily,
  getSideBranchStatusMeta,
  isBgTaskActive,
  partitionMonitorItems,
  reconcileSessionMonitorState,
  toggleGroupState,
} from '../utils/sessionMonitorState.js';

const AGENT_TERMINAL = new Set(['done', 'stopped', 'error']);
const BG_TERMINAL = BG_TASK_TERMINAL_STATUSES;

function formatElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m ${s}s`;
}

function agentStatusMeta(agent, hasPendingPerm) {
  if (agent.status === 'needs_input' || (hasPendingPerm && !AGENT_TERMINAL.has(agent.status))) {
    return { dot: 'bg-amber-500', text: '待授权', tone: 'text-amber-700' };
  }
  if (agent.status === 'done') return { dot: 'bg-emerald-500', text: '已完成', tone: 'text-emerald-700' };
  if (agent.status === 'error') return { dot: 'bg-red-500', text: '异常', tone: 'text-red-600' };
  if (agent.status === 'stopped') return { dot: 'bg-ink-ghost', text: '已停止', tone: 'text-ink-faint' };
  return { dot: 'bg-accent animate-pulse', text: '运行中', tone: 'text-accent' };
}

function agentSummary(agent) {
  const tcs = Array.isArray(agent.toolCalls) ? agent.toolCalls : [];
  if (tcs.length > 0) {
    const last = tcs[tcs.length - 1];
    const arg = last?.input?.file_path || last?.input?.path || last?.input?.command || last?.input?.pattern || '';
    return `${last.name || '工具'}${arg ? ` · ${String(arg).slice(0, 80)}` : ''}`;
  }
  const texts = Array.isArray(agent.text) ? agent.text : [];
  const tail = texts.length ? String(texts[texts.length - 1] || '').trim() : '';
  if (tail) return tail.split('\n').pop()?.slice(0, 96) || tail.slice(0, 96);
  const prog = sanitizeProgressText(agent.progressSummary, 120);
  if (prog) return prog;
  return agent.description || agent.prompt?.slice(0, 96) || '等待输出…';
}

function agentRateText(agent, now) {
  const end = agent.finishedAt || now;
  const dur = agent.startedAt ? end - agent.startedAt : 0;
  const outTok = Number(agent.outputTokens || agent.usage?.output_tokens || 0);
  if (outTok > 0) return formatTokenRate(computeTokenRate(outTok, dur));
  return null;
}

function BgCommandRow({ task, now, liveBgIdsSet = null, sessionId = null }) {
  const [logOpen, setLogOpen] = useState(false);
  const [logText, setLogText] = useState('');
  const [stopping, setStopping] = useState(false);
  const [stopNote, setStopNote] = useState('');
  const offsetRef = useRef(0);
  const preRef = useRef(null);

  const isTerminal = BG_TERMINAL.has(task.status);
  const isServerAlive = Boolean(
    liveBgIdsSet
    && liveBgIdsSet.size > 0
    && ((typeof task.id === 'string' && task.id && liveBgIdsSet.has(task.id))
      || (typeof task.shellId === 'string' && task.shellId && liveBgIdsSet.has(task.shellId))),
  );
  const isActive = isBgTaskActive(task, liveBgIdsSet, sessionId);
  const isIdle = !isTerminal && task.livePhase === 'idle' && !isServerAlive;
  const elapsed = task.startedAt
    ? Math.max(0, (isTerminal ? (task.finishedAt || task.startedAt) : (task.finishedAt || now)) - task.startedAt)
    : 0;

  useEffect(() => {
    offsetRef.current = 0;
    setLogText('');
  }, [task.outputPath]);

  useEffect(() => {
    if (!logOpen || !task.outputPath) return undefined;
    let alive = true;
    const poll = async () => {
      try {
        const r = await fetch(`/api/bgtask/output?path=${encodeURIComponent(task.outputPath)}&offset=${offsetRef.current}`);
        const d = await r.json();
        if (!alive || !d?.exists) return;
        if (d.content) {
          setLogText((prev) => (prev + d.content).slice(-24000));
          offsetRef.current = d.size;
        }
      } catch {}
    };
    poll();
    if (isTerminal) return () => { alive = false; };
    const id = setInterval(poll, 1500);
    return () => { alive = false; clearInterval(id); };
  }, [logOpen, task.outputPath, isTerminal]);

  useEffect(() => {
    if (logOpen && preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [logText, logOpen]);

  const handleKill = async () => {
    if (stopping || isTerminal || !task.outputPath) return;
    setStopping(true);
    setStopNote('');
    try {
      const r = await fetch('/api/bgtask/kill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: task.outputPath }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d?.ok && d?.located === true) {
        useStore.getState().finalizeBgTask?.({
          toolUseId: task.id,
          status: 'stopped',
          finishedAt: Date.now(),
          sessionId: task.sessionId || null,
        });
      } else if ((r.ok && d?.ok && d?.located === false) || (r.status === 404 && d?.code === 'TASK_NOT_FOUND')) {
        useStore.getState().finalizeBgTask?.({
          toolUseId: task.id,
          status: 'stopped',
          finishedAt: Date.now(),
          sessionId: task.sessionId || null,
        });
        setStopNote('进程已结束，已同步状态');
      } else {
        setStopNote('终止失败，请重试');
      }
    } catch {
      setStopNote('终止失败，请重试');
    } finally {
      setStopping(false);
    }
  };

  const statusText = bgTaskStatusLabel(task.status, task.livePhase, isServerAlive);
  const dotCls = isTerminal
    ? (task.status === 'done' ? 'bg-emerald-500' : (task.status === 'failed' || task.status === 'error' ? 'bg-red-500' : 'bg-ink-ghost'))
    : (isIdle ? 'bg-amber-500' : (isActive ? 'bg-accent animate-pulse' : 'bg-amber-500'));
  const statusToneCls = task.status === 'done'
    ? 'text-emerald-700'
    : (task.status === 'failed' || task.status === 'error'
      ? 'text-red-600'
      : (isTerminal
        ? 'text-ink-faint'
        : (isIdle || !isActive ? 'text-amber-700 dark:text-amber-400' : 'text-accent')));

  return (
    <div
      data-testid="monitor-bgtask-row"
      data-bgtask-status={task.status || 'running'}
      className="rounded-md border border-canvas-deep bg-canvas-warm px-2.5 py-1.5 space-y-1.5 min-w-0"
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={logOpen}
            onClick={() => setLogOpen((v) => !v)}
            className="w-full flex items-center gap-1.5 text-left text-[length:var(--fs-meta)] leading-[1.2] font-mono min-w-0 rounded px-1 py-0.5 -mx-1 hover:bg-canvas/70 transition-colors cursor-pointer"
            title={task.command || task.description || '点击展开/收起任务详情与日志'}
          >
            <ChevronRight size={14} className={`text-ink-faint shrink-0 transition-transform ${logOpen ? 'rotate-90' : ''}`} />
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotCls}`} />
            <span data-testid="monitor-bgtask-status" className={`shrink-0 font-medium ${statusToneCls}`}>{statusText}</span>
            <span className="truncate text-ink-soft min-w-0 flex-1">
              {task.description || task.command || '后台命令'}
            </span>
            <span data-testid="monitor-bgtask-elapsed" className="text-ink-faint shrink-0 tabular-nums">{formatElapsed(elapsed)}</span>
          </button>
          {stopNote && <div data-testid="monitor-bgtask-note" className="text-[length:var(--fs-meta)] leading-[1.2] text-amber-700 mt-0.5 font-body">{stopNote}</div>}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {task.outputPath && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setLogOpen((v) => !v);
              }}
              className="h-6 px-2 rounded border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted hover:text-ink hover:bg-canvas transition-colors flex items-center gap-1"
              title="展开/收起命令输出日志"
            >
              <Terminal size={14} className="shrink-0" />
              <span>{logOpen ? '收起日志' : '日志'}</span>
            </button>
          )}
          {!isTerminal && task.outputPath && (
            <button
              type="button"
              data-testid="monitor-bgtask-kill-btn"
              onClick={(e) => {
                e.stopPropagation();
                handleKill();
              }}
              disabled={stopping}
              className="h-6 px-2 rounded border border-red-300 bg-canvas text-[length:var(--fs-meta)] leading-[1.2] font-body text-red-600 hover:bg-red-500/15 disabled:opacity-40 transition-colors flex items-center gap-1"
              title="终止此后台命令进程"
            >
              {stopping ? <Loader2 size={14} className="animate-spin" /> : <Square size={14} />}
              <span>终止</span>
            </button>
          )}
        </div>
      </div>
      {logOpen && (
        <div
          data-testid="monitor-bgtask-detail"
          className="rounded border border-canvas-deep bg-canvas px-2 py-1.5 space-y-1.5 min-w-0"
        >
          <div className="space-y-0.5 text-[length:var(--fs-meta)] leading-[1.35] font-body text-ink-muted min-w-0">
            {task.command && (
              <div className="font-mono text-[length:var(--fs-meta)] leading-[1.35] text-ink break-all">
                {task.command}
              </div>
            )}
            {task.description && task.description !== task.command && (
              <div className="text-[length:var(--fs-meta)] leading-[1.35] text-ink-soft break-words">
                {task.description}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[length:var(--fs-meta)] leading-[1.35] text-ink-faint">
              <span>状态：{statusText}</span>
              <span>耗时：{formatElapsed(elapsed)}</span>
            </div>
          </div>
          {task.outputPath ? (
            <pre
              ref={preRef}
              className="max-h-36 overflow-auto rounded border border-canvas-deep/70 bg-canvas-warm px-2 py-1.5 text-[length:var(--fs-meta)] font-mono text-ink-soft whitespace-pre-wrap break-all leading-relaxed"
            >
              {logText || '（暂无输出或等待写入…）'}
            </pre>
          ) : (
            <div className="text-[length:var(--fs-meta)] leading-[1.35] font-body text-ink-faint">
              暂无独立日志文件
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * r325 输入框上方“会话监控”双独立折叠分组抽屉（子智能体 / 后台任务）。
 * 严格按 sessionId 过滤与持久化每组折展偏好，不随抽屉卸载或 1s 计时刷新丢失。
 */
export const SessionMonitorDrawer = React.memo(function SessionMonitorDrawer({
  open,
  onClose,
  sessionId = null,
  tabIndex = 0,
  groupStateBySessionRef = null,
}) {
  const activeAgents = useStore((s) => s.activeAgents);
  const bgTasks = useStore((s) => s.bgTasks);
  const liveBgIdsArr = useStore((s) => {
    const sidLow = sessionId ? String(sessionId).toLowerCase() : '';
    const map = s.liveBgTaskIdsBySession;
    return sidLow && map && Object.prototype.hasOwnProperty.call(map, sidLow) ? map[sidLow] : null;
  });
  const pendingPermissions = useStore((s) => s.pendingPermissions);
  const sessions = useStore((s) => s.sessions);
  const sessionsByProject = useStore((s) => s.sessionsByProject);
  const paneSessions = useStore((s) => s.paneSessions);
  const selectedSession = useStore((s) => s.selectedSession);
  const sideBranchesById = useStore((s) => s.sideBranchesById);
  const creatingBranchByParent = useStore((s) => s.creatingBranchByParent);
  const customTitles = useStore((s) => s.customTitles);
  const autoTitles = useStore((s) => s.autoTitles);
  const runningSessionIds = useStore((s) => s.runningSessionIds);
  const backgroundSessions = useStore((s) => s.backgroundSessions);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isRestricted = !remoteAuth?.resolved || remoteAuth?.isLocal !== true;
  const canCreateBranch = canCreateSideBranchByAuth(remoteAuth);
  const [now, setNow] = useState(() => Date.now());
  const [stoppingAgentId, setStoppingAgentId] = useState(null);
  const [branchDeleteError, setBranchDeleteError] = useState('');
  const drawerRef = useRef(null);
  const basePanelId = useId();
  const subagentsPanelId = `${basePanelId}-subagents`;
  const bgtasksPanelId = `${basePanelId}-bgtasks`;
  const sideBranchesPanelId = `${basePanelId}-sidebranches`;
  const fallbackStoreRef = useRef(new Map());
  const mapRef = groupStateBySessionRef || fallbackStoreRef;

  const sessionAgents = useMemo(() => {
    if (!sessionId) return [];
    const byId = new Map();
    for (const a of Object.values(activeAgents || {})) {
      if (!a || a.sessionId !== sessionId) continue;
      const key = a.id || a.toolUseId;
      if (key) byId.set(key, a);
    }
    // 合并当前会话元数据中的历史子代理（避免未打开全局监控面板时历史会话子智能体计数为 0）
    const metaSources = [];
    if (selectedSession?.sessionId === sessionId) metaSources.push(selectedSession);
    for (const ps of (Array.isArray(paneSessions) ? paneSessions : [])) {
      if (ps?.sessionId === sessionId) metaSources.push(ps);
    }
    for (const s of (Array.isArray(sessions) ? sessions : [])) {
      if (s?.sessionId === sessionId) metaSources.push(s);
    }
    for (const list of Object.values(sessionsByProject || {})) {
      if (!Array.isArray(list)) continue;
      for (const s of list) {
        if (s?.sessionId === sessionId) metaSources.push(s);
      }
    }
    for (const src of metaSources) {
      for (const sub of (Array.isArray(src?.subagents) ? src.subagents : [])) {
        const key = sub?.toolUseId || sub?.sessionId;
        if (!key || byId.has(key)) continue;
        byId.set(key, {
          id: key,
          sessionId,
          agentSessionId: sub.sessionId || null,
          agentProjectHash: src.projectHash || null,
          agentTaskId: typeof sub.sessionId === 'string' && sub.sessionId.startsWith('agent-') ? sub.sessionId.slice('agent-'.length) : null,
          name: sub.agentType || '子代理',
          description: sub.description || sub.firstPrompt || '',
          model: sub.model || null,
          status: 'done',
          startedAt: sub.startedAt || src.lastActivity || 0,
          finishedAt: sub.lastActivity || src.lastActivity || 0,
          hydrated: false,
          _fromSessionMeta: true,
        });
      }
    }
    const all = [...byId.values()];
    const live = all.filter((a) => !AGENT_TERMINAL.has(a.status))
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const done = all.filter((a) => AGENT_TERMINAL.has(a.status))
      .sort((a, b) => (b.finishedAt || b.startedAt || 0) - (a.finishedAt || a.startedAt || 0))
      .slice(0, 6);
    return [...live, ...done];
  }, [activeAgents, sessionId, selectedSession, paneSessions, sessions, sessionsByProject]);

  const sessionBgTasks = useMemo(() => {
    if (!sessionId) return [];
    return Object.values(bgTasks || {})
      .filter((t) => t && t.sessionId === sessionId && (t.outputPath || t.shellId || t.command))
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, 8);
  }, [bgTasks, sessionId]);

  const currentSidLow = sessionId ? String(sessionId).toLowerCase() : '';
  const selfBranchMeta = currentSidLow ? (sideBranchesById?.[currentSidLow] || null) : null;
  const dotsVersion = useSyncExternalStore(subscribeDots, getDotsVersion, getDotsVersion);

  const archivedSessionIds = useMemo(() => buildArchivedSessionIdSet({
    sessions,
    sessionsByProject,
    paneSessions,
    selectedSession,
  }), [sessions, sessionsByProject, paneSessions, selectedSession]);

  const sessionSideBranches = useMemo(
    () => filterActiveSideBranchesForFamily(sideBranchesById, sessionId, archivedSessionIds),
    [sideBranchesById, sessionId, archivedSessionIds],
  );

  const isCreatingBranch = Boolean(currentSidLow && creatingBranchByParent?.[currentSidLow]);

  const currentSessionObj = useMemo(() => {
    if (!sessionId) return null;
    const ps = Array.isArray(paneSessions) ? paneSessions[tabIndex ?? 0] : null;
    if (ps?.sessionId === sessionId) return ps;
    if (selectedSession?.sessionId === sessionId) return selectedSession;
    for (const list of Object.values(sessionsByProject || {})) {
      if (!Array.isArray(list)) continue;
      const hit = list.find((s) => s?.sessionId === sessionId);
      if (hit) return hit;
    }
    return (sessions || []).find((s) => s?.sessionId === sessionId) || null;
  }, [sessionId, paneSessions, tabIndex, selectedSession, sessionsByProject, sessions]);

  const scopeKey = sessionId || '__empty__';
  const [deletingBranchIds, setDeletingBranchIds] = useState(() => new Set());
  const [groupState, setGroupState] = useState(() => {
    const existing = mapRef.current.get(scopeKey);
    const initial = existing
      ? reconcileSessionMonitorState(existing, sessionAgents.length, sessionBgTasks.length, sessionSideBranches.length)
      : createSessionMonitorState(sessionAgents.length, sessionBgTasks.length, sessionSideBranches.length);
    mapRef.current.set(scopeKey, initial);
    return initial;
  });

  // 切换会话时读取或初始化该会话独立的折展状态；同会话内新任务 0 -> >0 且未手动折叠时自动展开
  useEffect(() => {
    const existing = mapRef.current.get(scopeKey);
    const next = existing
      ? reconcileSessionMonitorState(existing, sessionAgents.length, sessionBgTasks.length, sessionSideBranches.length)
      : createSessionMonitorState(sessionAgents.length, sessionBgTasks.length, sessionSideBranches.length);
    mapRef.current.set(scopeKey, next);
    setGroupState((prev) => (
      prev.subagents.open === next.subagents.open
      && prev.subagents.userToggled === next.subagents.userToggled
      && prev.bgtasks.open === next.bgtasks.open
      && prev.bgtasks.userToggled === next.bgtasks.userToggled
      && (prev.sideBranches?.open ?? false) === (next.sideBranches?.open ?? false)
      && (prev.sideBranches?.userToggled ?? false) === (next.sideBranches?.userToggled ?? false)
        ? prev
        : next
    ));
  }, [scopeKey, sessionAgents.length, sessionBgTasks.length, sessionSideBranches.length, mapRef]);

  const toggleGroup = (key) => {
    setGroupState((prev) => {
      const next = {
        ...prev,
        [key]: toggleGroupState(prev[key]),
      };
      mapRef.current.set(scopeKey, next);
      return next;
    });
  };

  const hasPendingPerm = useMemo(() => {
    if (!sessionId) return false;
    return (pendingPermissions || []).some((p) => p?.sessionId === sessionId);
  }, [pendingPermissions, sessionId]);

  const liveBgIdsSet = useMemo(
    () => (Array.isArray(liveBgIdsArr) && liveBgIdsArr.length > 0 ? new Set(liveBgIdsArr) : null),
    [liveBgIdsArr],
  );
  const [finishedOpenMap, setFinishedOpenMap] = useState(() => ({}));
  const subagentsFinishedOpen = Boolean(finishedOpenMap[`${scopeKey}:subagents`]);
  const bgtasksFinishedOpen = Boolean(finishedOpenMap[`${scopeKey}:bgtasks`]);
  const toggleFinished = (groupKey) => {
    const k = `${scopeKey}:${groupKey}`;
    setFinishedOpenMap((prev) => ({ ...prev, [k]: !prev[k] }));
  };

  const subagentParts = useMemo(
    () => partitionMonitorItems(sessionAgents, (a) => !AGENT_TERMINAL.has(a.status)),
    [sessionAgents],
  );
  const bgTaskParts = useMemo(
    () => partitionMonitorItems(sessionBgTasks, (t) => isBgTaskActive(t, liveBgIdsSet, sessionId)),
    [sessionBgTasks, liveBgIdsSet, sessionId],
  );

  const anyRunning = subagentParts.active.length > 0 || bgTaskParts.active.length > 0;

  useEffect(() => {
    if (!open || !anyRunning) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [open, anyRunning]);

  useEffect(() => {
    setBranchDeleteError('');
  }, [sessionId]);

  if (!open) return null;

  const handleStopAgent = async (agent) => {
    const agentId = typeof agent === 'string' ? agent : agent?.id;
    if (!sessionId || !agentId || stoppingAgentId) return;
    setStoppingAgentId(agentId);
    try {
      const ag = typeof agent === 'object' && agent ? agent : useStore.getState().activeAgents?.[agentId];
      await useStore.getState().stopSingleTask(sessionId, agentId, {
        targetToolUseId: ag?.activeRunToolUseId || null,
        agentId: ag?.agentTaskId || ag?.taskId || null,
      });
    } finally {
      setStoppingAgentId(null);
    }
  };

  const handleOpenAgentDetail = (agent) => {
    const agentId = typeof agent === 'string' ? agent : agent?.id;
    if (!agentId) return;
    const st = useStore.getState();
    if (!st.activeAgents?.[agentId] && typeof agent === 'object' && agent) {
      st.upsertAgent(agentId, {
        sessionId,
        agentSessionId: agent.agentSessionId || null,
        agentProjectHash: agent.agentProjectHash || null,
        agentTaskId: agent.agentTaskId || null,
        name: agent.name || '子代理',
        description: agent.description || '',
        model: agent.model || null,
        status: agent.status || 'done',
        hydrated: false,
      });
    }
    st.setViewingAgent(tabIndex ?? 0, agentId);
    onClose?.();
  };

  const handleOpenAgentSplit = (agent) => {
    const parentSess = currentSessionObj || (sessionId ? { sessionId, projectHash: agent?.agentProjectHash || '' } : null);
    if (!parentSess) return;
    useStore.getState().openSubagentInSplit(parentSess, agent, { sourcePaneIndex: tabIndex ?? 0 });
    onClose?.();
  };

  const resolveBranchTitle = (branch) => {
    const sid = branch?.sessionId;
    if (!sid) return '支线会话';
    const loaded = useStore.getState().findSessionObject(sid, branch.projectHash);
    return (
      customTitles?.[sid]
      || loaded?.customTitle
      || autoTitles?.[sid]
      || loaded?.aiTitle
      || loaded?.firstPrompt
      || `支线 ${sid.slice(0, 8)}`
    );
  };

  const isBranchRunning = (sid) => {
    if (!sid) return false;
    const low = String(sid).toLowerCase();
    if (runningSessionIds instanceof Set) {
      for (const id of runningSessionIds) {
        if (typeof id === 'string' && id.toLowerCase() === low) return true;
      }
    }
    for (const [k, v] of Object.entries(backgroundSessions || {})) {
      if (v && k.toLowerCase() === low) return true;
    }
    return false;
  };

  const handleOpenBranchHere = (branch) => {
    const st = useStore.getState();
    const target = st.findSessionObject(branch.sessionId, branch.projectHash) || {
      sessionId: branch.sessionId,
      projectHash: branch.projectHash,
      projectPath: (st.projects || []).find((p) => p?.hash === branch.projectHash)?.path || '',
    };
    const idx = tabIndex ?? st.activeTabIndex ?? 0;
    st.setPaneSession(idx, target);
    st.setViewingAgent(idx, null);
    st.setActiveTabIndex(idx);
    onClose?.();
  };

  const handleOpenBranchSplit = (branch) => {
    useStore.getState().openSessionInSplit(
      { sessionId: branch.sessionId, projectHash: branch.projectHash },
      { sourcePaneIndex: tabIndex ?? 0, projectHash: branch.projectHash, role: 'side-branch' },
    );
    onClose?.();
  };

  const handleCreateNewBranch = () => {
    if (!sessionId || isCreatingBranch) return;
    const st = useStore.getState();
    if (!canCreateSideBranchByAuth(st.remoteAuth)) {
      st.showSideBranchNotice({ tone: 'warn', text: '当前公网访问模式不允许新建支线会话' });
      return;
    }
    const projectHash = currentSessionObj?.projectHash || selfBranchMeta?.projectHash || '';
    if (!projectHash) {
      st.showSideBranchNotice({ tone: 'error', text: '无法识别当前会话所属工作区，无法创建支线' });
      return;
    }
    st.openSideBranchDraft({
      parentSessionId: sessionId,
      projectHash,
      projectPath: currentSessionObj?.projectPath || '',
      sourcePaneIndex: tabIndex ?? 0,
    });
    onClose?.();
  };

  // r352 M12: 监控抽屉直接删除支线会话（响应式 Fail-Closed 门禁 + 二次确认 + 行级防连点 + 零假删）
  const handleDeleteBranch = async (branch) => {
    if (isRestricted || !branch?.sessionId) return;
    const sid = branch.sessionId;
    if (deletingBranchIds.has(sid)) return;
    const projectHash = branch.projectHash || currentSessionObj?.projectHash || selfBranchMeta?.projectHash || '';
    if (!projectHash) {
      confirmDialog('无法识别该支线所属工作区，暂不可删除。', { confirmText: '知道了' });
      return;
    }
    const title = resolveBranchTitle(branch);
    let running = isBranchRunning(sid);
    // 多标签页或外部触发的运行中支线可能尚未进入本地轮询缓存，删除确认前按活跃进程表实时复核一次
    if (!running) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 1500);
      try {
        const r = await fetch('/api/agents/active', { cache: 'no-store', signal: ac.signal });
        if (r.ok) {
          const d = await r.json().catch(() => null);
          const low = String(sid).toLowerCase();
          const agents = Array.isArray(d?.agents) ? d.agents : [];
          running = agents.some((a) => (
            a
            && a.kind === 'chat-process'
            && typeof a.sessionId === 'string'
            && a.sessionId.toLowerCase() === low
            && a.stoppable === true
          ));
        }
      } catch {
        // 查询失败保持本地判定，不阻塞删除确认
      } finally {
        clearTimeout(timer);
      }
    }
    const msg = [
      `确认永久删除支线会话「${title}」？`,
      '删除后不可恢复。',
      running ? '该支线正在运行，删除将一并停止当前任务。' : '',
    ].filter(Boolean).join('\n');
    const confirmed = await confirmDialog(msg, {
      danger: true,
      confirmText: '确认删除',
      cancelText: '取消',
    });
    if (!confirmed) return;

    setBranchDeleteError('');
    setDeletingBranchIds((prev) => {
      const next = new Set(prev);
      next.add(sid);
      return next;
    });
    try {
      const res = await deleteSessionPermanently(
        {
          sessionId: sid,
          projectHash,
          parentSessionId: branch.parentSessionId || sessionId || null,
        },
        {
          fallbackToParent: true,
        },
      );
      if (!res.ok) {
        setBranchDeleteError(`删除支线会话失败：${res.error || '未知错误'}`);
      }
    } finally {
      setDeletingBranchIds((prev) => {
        if (!prev.has(sid)) return prev;
        const next = new Set(prev);
        next.delete(sid);
        return next;
      });
    }
  };

  const bothEmpty = sessionAgents.length === 0 && sessionBgTasks.length === 0 && sessionSideBranches.length === 0;

  return (
    <div
      ref={drawerRef}
      data-testid="session-monitor-drawer"
      className="flex flex-col max-h-[calc(var(--app-h,100%)*0.45)] min-h-0 rounded-xl border border-canvas-deep bg-[var(--cgui-surface-opaque)] shadow-popover overflow-hidden overflow-x-hidden animate-fade-in"
    >
      <div className="shrink-0 px-3 py-1.5 border-b border-canvas-deep bg-canvas-warm flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">
          <Activity size={14} className="text-[var(--cgui-brand)] shrink-0" />
          <span className="truncate">当前会话监控</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="cgui-hit-safe p-0.5 rounded text-ink-faint hover:text-ink hover:bg-canvas-deep transition-colors"
            title="收起会话监控 (Esc)"
            aria-label="收起会话监控"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* r352 M7: 纵向并列三行独立折叠区（子智能体 / 后台任务 / 支线会话），无横向双栏与分隔条 */}
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col divide-y divide-canvas-deep bg-[var(--cgui-surface-opaque)]">
        {/* 第 1 行：子智能体 */}
        <div className="min-w-0">
          <button
            type="button"
            data-testid="session-monitor-group-subagents"
            aria-expanded={groupState.subagents.open}
            aria-controls={subagentsPanelId}
            onClick={() => toggleGroup('subagents')}
            className="w-full px-3 py-2 bg-canvas-warm hover:bg-canvas-deep/50 flex items-center gap-2 text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors"
          >
            <ChevronRight
              size={14}
              className={`text-ink-faint shrink-0 transition-transform ${groupState.subagents.open ? 'rotate-90' : ''}`}
            />
            <span className="font-semibold text-ink">子智能体</span>
            <span
              data-testid="session-monitor-subagents-count"
              className="ml-auto px-1.5 py-px rounded-full bg-canvas-deep text-ink-soft text-[length:var(--fs-meta)] leading-[1.2] font-mono tabular-nums"
            >
              {sessionAgents.length}
            </span>
          </button>
          {groupState.subagents.open && (
            <div
              id={subagentsPanelId}
              data-testid="session-monitor-subagents-list"
              className="p-2.5 space-y-1.5 border-t border-canvas-deep bg-[var(--cgui-surface-opaque)]"
            >
              {sessionAgents.length === 0 ? (
                <div className="py-1.5 text-center text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
                  当前会话暂无子智能体
                </div>
              ) : (() => {
                const renderAgentRow = (agent) => {
                  const st = agentStatusMeta(agent, hasPendingPerm);
                  const isLive = !AGENT_TERMINAL.has(agent.status);
                  const elapsed = agent.startedAt ? Math.max(0, (agent.finishedAt || now) - agent.startedAt) : 0;
                  const rate = agentRateText(agent, now);
                  const progressUsageText = formatTaskProgressUsage(agent.progressUsage);
                  const summary = agentSummary(agent);
                  const displayName = agent.teammateName || agent.name || 'Subagent';
                  return (
                    <div
                      key={agent.id}
                      data-testid="monitor-subagent-row"
                      className="rounded-md border border-canvas-deep bg-canvas-warm px-2.5 py-1.5 flex items-center justify-between gap-2 min-w-0"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap text-[length:var(--fs-meta)] leading-[1.2] font-mono">
                          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${st.dot}`} />
                          <span className={`font-medium ${st.tone}`}>{st.text}</span>
                          <span className="font-body font-medium text-ink truncate max-w-[180px]" title={displayName}>{displayName}</span>
                          <span className="text-ink-faint tabular-nums">{formatElapsed(elapsed)}</span>
                          {progressUsageText && (
                            <span data-testid="monitor-subagent-progress-usage" className="text-ink-faint tabular-nums">
                              {progressUsageText}
                            </span>
                          )}
                          {rate && (
                            <span style={{ color: 'var(--cgui-rate-ink, var(--color-accent))' }}>
                              {rate}
                            </span>
                          )}
                        </div>
                        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted truncate mt-0.5 font-body" title={summary}>
                          {summary}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleOpenAgentDetail(agent)}
                          className="h-6 px-2 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted hover:text-ink transition-colors"
                          title="展开子代理会话视图"
                        >
                          详情
                        </button>
                        <button
                          type="button"
                          data-testid="monitor-subagent-open-split"
                          onClick={() => handleOpenAgentSplit(agent)}
                          className="h-6 px-2 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted hover:text-accent transition-colors inline-flex items-center gap-1"
                          title="在独立分屏窗格打开子智能体"
                        >
                          <Columns2 size={14} />
                          <span>分屏</span>
                        </button>
                        {isLive && (
                          <button
                            type="button"
                            onClick={() => handleStopAgent(agent)}
                            disabled={stoppingAgentId === agent.id}
                            className="h-6 px-2 rounded border border-red-300 bg-canvas text-[length:var(--fs-meta)] leading-[1.2] font-body text-red-600 hover:bg-red-500/15 disabled:opacity-40 transition-colors"
                            title="中断该子代理"
                          >
                            {stoppingAgentId === agent.id ? '…' : '停止'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                };
                return (
                  <>
                    {subagentParts.active.map(renderAgentRow)}
                    {subagentParts.finished.length > 0 && (
                      <>
                        <button
                          type="button"
                          data-testid="session-monitor-subagents-finished-toggle"
                          aria-expanded={subagentsFinishedOpen}
                          onClick={() => toggleFinished('subagents')}
                          className="w-full px-2 py-1 rounded border border-dashed border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted hover:text-ink hover:bg-canvas-warm flex items-center gap-1.5 transition-colors cursor-pointer"
                        >
                          <ChevronRight size={14} className={`shrink-0 transition-transform ${subagentsFinishedOpen ? 'rotate-90' : ''}`} />
                          <span>{`已结束（${subagentParts.finished.length}） · ${subagentsFinishedOpen ? '点击收起' : '点击展开'}`}</span>
                        </button>
                        {subagentsFinishedOpen && subagentParts.finished.map(renderAgentRow)}
                      </>
                    )}
                  </>
                );
              })()}
            </div>
          )}
        </div>

        {/* 第 2 行：后台任务 */}
        <div className="min-w-0">
          <button
            type="button"
            data-testid="session-monitor-group-bgtasks"
            aria-expanded={groupState.bgtasks.open}
            aria-controls={bgtasksPanelId}
            onClick={() => toggleGroup('bgtasks')}
            className="w-full px-3 py-2 bg-canvas-warm hover:bg-canvas-deep/50 flex items-center gap-2 text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors"
          >
            <ChevronRight
              size={14}
              className={`text-ink-faint shrink-0 transition-transform ${groupState.bgtasks.open ? 'rotate-90' : ''}`}
            />
            <span className="font-semibold text-ink">后台任务</span>
            <span
              data-testid="session-monitor-bgtasks-count"
              className="ml-auto px-1.5 py-px rounded-full bg-canvas-deep text-ink-soft text-[length:var(--fs-meta)] leading-[1.2] font-mono tabular-nums"
            >
              {sessionBgTasks.length}
            </span>
          </button>
          {groupState.bgtasks.open && (
            <div
              id={bgtasksPanelId}
              data-testid="session-monitor-bgtasks-list"
              className="p-2.5 space-y-1.5 border-t border-canvas-deep bg-[var(--cgui-surface-opaque)]"
            >
              {sessionBgTasks.length === 0 ? (
                <div className="py-1.5 text-center text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
                  当前会话暂无后台任务
                </div>
              ) : (
                <>
                  {bgTaskParts.active.map((task) => (
                    <BgCommandRow key={task.id} task={task} now={now} liveBgIdsSet={liveBgIdsSet} sessionId={sessionId} />
                  ))}
                  {bgTaskParts.finished.length > 0 && (
                    <>
                      <button
                        type="button"
                        data-testid="session-monitor-bgtasks-finished-toggle"
                        aria-expanded={bgtasksFinishedOpen}
                        onClick={() => toggleFinished('bgtasks')}
                        className="w-full px-2 py-1 rounded border border-dashed border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted hover:text-ink hover:bg-canvas-warm flex items-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <ChevronRight size={14} className={`shrink-0 transition-transform ${bgtasksFinishedOpen ? 'rotate-90' : ''}`} />
                        <span>{`已结束（${bgTaskParts.finished.length}） · ${bgtasksFinishedOpen ? '点击收起' : '点击展开'}`}</span>
                      </button>
                      {bgtasksFinishedOpen && bgTaskParts.finished.map((task) => (
                        <BgCommandRow key={task.id} task={task} now={now} liveBgIdsSet={liveBgIdsSet} sessionId={sessionId} />
                      ))}
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* 第 3 行：支线会话 */}
        <div className="min-w-0">
          <button
            type="button"
            data-testid="session-monitor-group-side-branches"
            aria-expanded={Boolean(groupState.sideBranches?.open)}
            aria-controls={sideBranchesPanelId}
            onClick={() => toggleGroup('sideBranches')}
            className="w-full px-3 py-2 bg-canvas-warm hover:bg-canvas-deep/50 flex items-center gap-2 text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body transition-colors"
          >
            <ChevronRight
              size={14}
              className={`text-ink-faint shrink-0 transition-transform ${groupState.sideBranches?.open ? 'rotate-90' : ''}`}
            />
            <span className="font-semibold text-ink">支线会话</span>
            <span
              data-testid="session-monitor-side-branches-count"
              className="ml-auto px-1.5 py-px rounded-full bg-canvas-deep text-ink-soft text-[length:var(--fs-meta)] leading-[1.2] font-mono tabular-nums"
            >
              {sessionSideBranches.length}
            </span>
          </button>
          {groupState.sideBranches?.open && (
            <div
              id={sideBranchesPanelId}
              data-testid="session-monitor-side-branches-list"
              className="p-2.5 space-y-1.5 border-t border-canvas-deep bg-[var(--cgui-surface-opaque)]"
            >
              {branchDeleteError && (
                <div
                  role="alert"
                  data-testid="monitor-side-branch-error"
                  className="rounded-md border cg-tone-err px-2.5 py-1.5 text-[length:var(--fs-meta)] leading-[1.2] font-body flex items-center justify-between gap-2 min-w-0"
                >
                  <span className="min-w-0 flex-1 break-words">{branchDeleteError}</span>
                  <button
                    type="button"
                    onClick={() => setBranchDeleteError('')}
                    className="shrink-0 p-0.5 rounded hover:bg-canvas-deep/40 text-current"
                    aria-label="关闭错误提示"
                    title="关闭错误提示"
                  >
                    <X size={14} />
                  </button>
                </div>
              )}
              {sessionSideBranches.length === 0 ? (
                <div className="py-1.5 text-center text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">
                  当前会话暂无支线会话
                </div>
              ) : sessionSideBranches.map((branch) => {
                const isCurrent = branch.sessionId === currentSidLow;
                const running = isBranchRunning(branch.sessionId);
                const isUnread = dotsVersion >= 0 && completionTracker.has(branch.sessionId);
                const stMeta = getSideBranchStatusMeta({
                  sessionId: branch.sessionId,
                  running,
                  pendingPermissions,
                  isUnread,
                });
                const title = resolveBranchTitle(branch);
                return (
                  <div
                    key={branch.sessionId}
                    data-testid="monitor-side-branch-row"
                    data-branch-status={stMeta.key}
                    className={`rounded-md border px-2.5 py-1.5 flex items-center justify-between gap-2 min-w-0 bg-canvas-warm ${
                      isCurrent ? 'border-accent' : 'border-canvas-deep'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-[length:var(--fs-meta)] leading-[1.2] font-body min-w-0">
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${stMeta.dot}`} />
                        <span className={`shrink-0 text-[length:var(--fs-meta)] leading-[1.2] font-medium ${stMeta.tone}`}>{stMeta.text}</span>
                        <span className="truncate font-medium text-ink min-w-0" title={title}>{title}</span>
                        {isCurrent && (
                          <span className="shrink-0 px-1.5 py-px rounded bg-accent text-white text-[length:var(--fs-meta)] leading-[1.2] font-medium">
                            当前
                          </span>
                        )}
                        {branch.noTools && (
                          <span className="shrink-0 px-1 py-px rounded bg-canvas-deep text-ink-faint text-[length:var(--fs-meta)] leading-[1.2]">
                            零工具
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid="monitor-side-branch-open"
                        onClick={() => handleOpenBranchHere(branch)}
                        className="h-6 px-2 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted hover:text-ink transition-colors"
                        title="在当前窗格切换至该支线"
                      >
                        打开
                      </button>
                      <button
                        type="button"
                        data-testid="monitor-side-branch-open-split"
                        onClick={() => handleOpenBranchSplit(branch)}
                        className="h-6 px-2 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted hover:text-accent transition-colors inline-flex items-center gap-1"
                        title="在独立分屏窗格打开该支线"
                      >
                        <Columns2 size={14} />
                        <span>分屏</span>
                      </button>
                      {!isRestricted && (
                        <button
                          type="button"
                          data-testid="monitor-side-branch-delete"
                          disabled={deletingBranchIds.has(branch.sessionId)}
                          onClick={() => { void handleDeleteBranch(branch); }}
                          className="h-6 px-1.5 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted hover:text-[var(--cg-err-ink)] hover:border-[var(--cg-err-border)] disabled:opacity-45 transition-colors inline-flex items-center justify-center"
                          title="永久删除该支线会话"
                          aria-label={`删除支线 ${title}`}
                        >
                          {deletingBranchIds.has(branch.sessionId)
                            ? <Loader2 size={14} className="animate-spin" />
                            : <Trash2 size={14} />}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
              <div className="pt-1 flex justify-end">
                <button
                  type="button"
                  data-testid="monitor-new-side-branch"
                  disabled={!sessionId || isCreatingBranch || !canCreateBranch}
                  onClick={handleCreateNewBranch}
                  className="h-6 px-2.5 rounded border border-accent bg-canvas text-accent hover:bg-canvas-warm disabled:opacity-45 text-[length:var(--fs-meta)] leading-[1.2] font-body transition-colors inline-flex items-center gap-1"
                >
                  {isCreatingBranch ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
                  <span>新建支线</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {bothEmpty && (
          <div
            data-testid="session-monitor-empty-hint"
            className="py-2 text-center text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body bg-[var(--cgui-surface-opaque)]"
          >
            当前会话暂无子智能体、后台任务或支线会话
          </div>
        )}
      </div>
    </div>
  );
});
