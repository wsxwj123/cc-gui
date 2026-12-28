import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Activity, Bot, ChevronRight, Square, Terminal, X, Loader2, ExternalLink } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { computeTokenRate, formatTokenRate } from '../utils/tokenRate.js';
import {
  createSessionMonitorState,
  reconcileSessionMonitorState,
  toggleGroupState,
} from '../utils/sessionMonitorState.js';

const AGENT_TERMINAL = new Set(['done', 'stopped', 'error']);
const BG_TERMINAL = new Set(['done', 'failed', 'killed', 'stopped', 'error']);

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
  return agent.description || agent.prompt?.slice(0, 96) || '等待输出…';
}

function agentRateText(agent, now) {
  const end = agent.finishedAt || now;
  const dur = agent.startedAt ? end - agent.startedAt : 0;
  const outTok = Number(agent.outputTokens || agent.usage?.output_tokens || 0);
  if (outTok > 0) return formatTokenRate(computeTokenRate(outTok, dur));
  return null;
}

function BgCommandRow({ task, now }) {
  const [logOpen, setLogOpen] = useState(false);
  const [logText, setLogText] = useState('');
  const [stopping, setStopping] = useState(false);
  const [stopNote, setStopNote] = useState('');
  const offsetRef = useRef(0);
  const preRef = useRef(null);

  const isTerminal = BG_TERMINAL.has(task.status);
  const isIdle = !isTerminal && task.livePhase === 'idle';
  const elapsed = task.startedAt ? Math.max(0, (task.finishedAt || now) - task.startedAt) : 0;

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
    const id = setInterval(poll, 1500);
    return () => { alive = false; clearInterval(id); };
  }, [logOpen, task.outputPath]);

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
      if (d?.ok && d?.located) {
        useStore.getState().upsertBgTask(task.id, { status: 'stopped', finishedAt: Date.now() });
      } else {
        setStopNote('未定位到进程（可能已结束）');
      }
    } catch {
      setStopNote('终止失败，请重试');
    }
    setStopping(false);
  };

  return (
    <div className="rounded-md border border-canvas-deep/70 bg-canvas-warm/60 px-2.5 py-1.5 space-y-1.5">
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[0.75rem] font-mono min-w-0">
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${isTerminal ? 'bg-ink-ghost' : isIdle ? 'bg-amber-500' : 'bg-emerald-500 animate-pulse'}`} />
            <span className="shrink-0 font-medium text-ink">{isTerminal ? '已停' : isIdle ? '空闲' : '后台'}</span>
            <span className="truncate text-ink-soft min-w-0 flex-1" title={task.command || task.description}>
              {task.description || task.command || '后台命令'}
            </span>
            <span className="text-ink-faint shrink-0 tabular-nums">{formatElapsed(elapsed)}</span>
          </div>
          {stopNote && <div className="text-[0.75rem] text-amber-700 mt-0.5">{stopNote}</div>}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {task.outputPath && (
            <button
              type="button"
              onClick={() => setLogOpen((v) => !v)}
              className="h-6 px-2 rounded border border-canvas-deep text-[0.75rem] font-body text-ink-muted hover:text-ink hover:bg-canvas transition-colors flex items-center gap-1"
              title="展开/收起命令输出日志"
            >
              <Terminal size={10} className="shrink-0" />
              <span>{logOpen ? '收起日志' : '日志'}</span>
            </button>
          )}
          {!isTerminal && task.outputPath && (
            <button
              type="button"
              onClick={handleKill}
              disabled={stopping}
              className="h-6 px-2 rounded border border-red-300/70 bg-red-500/10 text-[0.75rem] font-body text-red-600 hover:bg-red-500/20 disabled:opacity-40 transition-colors flex items-center gap-1"
              title="终止此后台命令进程"
            >
              {stopping ? <Loader2 size={10} className="animate-spin" /> : <Square size={9} />}
              <span>终止</span>
            </button>
          )}
        </div>
      </div>
      {logOpen && (
        <pre
          ref={preRef}
          className="max-h-36 overflow-auto rounded border border-canvas-deep/60 bg-canvas px-2 py-1.5 text-[0.75rem] font-mono text-ink-soft whitespace-pre-wrap break-all leading-relaxed"
        >
          {logText || '（暂无输出或等待写入…）'}
        </pre>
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
  const pendingPermissions = useStore((s) => s.pendingPermissions);
  const sessions = useStore((s) => s.sessions);
  const sessionsByProject = useStore((s) => s.sessionsByProject);
  const paneSessions = useStore((s) => s.paneSessions);
  const selectedSession = useStore((s) => s.selectedSession);
  const [now, setNow] = useState(() => Date.now());
  const [stoppingAgentId, setStoppingAgentId] = useState(null);
  const basePanelId = useId();
  const subagentsPanelId = `${basePanelId}-subagents`;
  const bgtasksPanelId = `${basePanelId}-bgtasks`;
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
          hydrated: true,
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

  const scopeKey = sessionId || '__empty__';
  const [groupState, setGroupState] = useState(() => {
    const existing = mapRef.current.get(scopeKey);
    const initial = existing
      ? reconcileSessionMonitorState(existing, sessionAgents.length, sessionBgTasks.length)
      : createSessionMonitorState(sessionAgents.length, sessionBgTasks.length);
    mapRef.current.set(scopeKey, initial);
    return initial;
  });

  // 切换会话时读取或初始化该会话独立的折展状态；同会话内新任务 0 -> >0 且未手动折叠时自动展开
  useEffect(() => {
    const existing = mapRef.current.get(scopeKey);
    const next = existing
      ? reconcileSessionMonitorState(existing, sessionAgents.length, sessionBgTasks.length)
      : createSessionMonitorState(sessionAgents.length, sessionBgTasks.length);
    mapRef.current.set(scopeKey, next);
    setGroupState((prev) => (
      prev.subagents.open === next.subagents.open
      && prev.subagents.userToggled === next.subagents.userToggled
      && prev.bgtasks.open === next.bgtasks.open
      && prev.bgtasks.userToggled === next.bgtasks.userToggled
        ? prev
        : next
    ));
  }, [scopeKey, sessionAgents.length, sessionBgTasks.length, mapRef]);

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

  const anyRunning = sessionAgents.some((a) => !AGENT_TERMINAL.has(a.status))
    || sessionBgTasks.some((t) => !BG_TERMINAL.has(t.status) && t.livePhase !== 'idle');

  useEffect(() => {
    if (!open || !anyRunning) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [open, anyRunning]);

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
        hydrated: true,
      });
    }
    st.setViewingAgent(tabIndex ?? 0, agentId);
    onClose?.();
  };

  const bothEmpty = sessionAgents.length === 0 && sessionBgTasks.length === 0;

  return (
    <div
      data-testid="session-monitor-drawer"
      className="mb-2 rounded-lg border border-accent/40 bg-canvas shadow-popover overflow-hidden animate-fade-in"
    >
      <div className="px-3 py-1.5 border-b border-canvas-deep/70 bg-canvas-warm/70 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0 text-[0.75rem] font-medium text-ink font-body">
          <Activity size={12} className="text-accent shrink-0" />
          <span className="truncate">当前会话监控</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'monitor' } }))}
            className="text-[0.75rem] text-ink-muted hover:text-accent transition-colors flex items-center gap-0.5 font-body"
            title="打开右侧全局监控面板"
          >
            <span>全局监控</span>
            <ExternalLink size={10} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="cgui-hit-safe p-0.5 rounded text-ink-faint hover:text-ink hover:bg-canvas-deep/40 transition-colors"
            title="收起会话监控"
            aria-label="收起会话监控"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      <div className="p-2.5 space-y-2 max-h-64 overflow-y-auto">
        {/* 分组 1：子智能体 */}
        <div className="rounded-md border border-canvas-deep/60 overflow-hidden">
          <button
            type="button"
            data-testid="session-monitor-group-subagents"
            aria-expanded={groupState.subagents.open}
            aria-controls={subagentsPanelId}
            onClick={() => toggleGroup('subagents')}
            className="w-full px-2.5 py-1.5 bg-canvas-warm/50 hover:bg-canvas-warm flex items-center gap-1.5 text-left text-[0.75rem] font-body transition-colors"
          >
            <ChevronRight
              size={12}
              className={`text-ink-faint shrink-0 transition-transform ${groupState.subagents.open ? 'rotate-90' : ''}`}
            />
            <Bot size={12} className="text-ink-muted shrink-0" />
            <span className="font-semibold text-ink">子智能体</span>
            <span
              data-testid="session-monitor-subagents-count"
              className="ml-auto px-1.5 py-px rounded-full bg-canvas-deep/70 text-ink-soft text-[0.6875rem] font-mono tabular-nums"
            >
              {sessionAgents.length}
            </span>
          </button>
          {groupState.subagents.open && (
            <div
              id={subagentsPanelId}
              data-testid="session-monitor-subagents-list"
              className="p-2 space-y-1.5 border-t border-canvas-deep/45 bg-canvas"
            >
              {sessionAgents.length === 0 ? (
                <div className="py-1.5 text-center text-[0.75rem] text-ink-faint font-body">
                  当前会话暂无子智能体
                </div>
              ) : sessionAgents.map((agent) => {
                const st = agentStatusMeta(agent, hasPendingPerm);
                const isLive = !AGENT_TERMINAL.has(agent.status);
                const elapsed = agent.startedAt ? Math.max(0, (agent.finishedAt || now) - agent.startedAt) : 0;
                const rate = agentRateText(agent, now);
                const summary = agentSummary(agent);
                const displayName = agent.teammateName || agent.name || 'Subagent';
                return (
                  <div
                    key={agent.id}
                    className="rounded-md border border-canvas-deep/70 bg-canvas-warm/60 px-2.5 py-1.5 flex items-center justify-between gap-2 min-w-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap text-[0.75rem] font-mono">
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${st.dot}`} />
                        <span className={`font-medium ${st.tone}`}>{st.text}</span>
                        <span className="font-body font-medium text-ink truncate max-w-[160px]" title={displayName}>{displayName}</span>
                        <span className="text-ink-faint tabular-nums">{formatElapsed(elapsed)}</span>
                        {rate && (
                          <span style={{ color: 'var(--cgui-rate-ink, var(--color-accent))' }}>
                            {rate}
                          </span>
                        )}
                      </div>
                      <div className="text-[0.75rem] text-ink-muted truncate mt-0.5 font-body" title={summary}>
                        {summary}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleOpenAgentDetail(agent)}
                        className="h-6 px-2 rounded border border-canvas-deep text-[0.75rem] font-body text-ink-muted hover:text-ink hover:bg-canvas transition-colors"
                        title="展开子代理会话视图"
                      >
                        详情
                      </button>
                      {isLive && (
                        <button
                          type="button"
                          onClick={() => handleStopAgent(agent)}
                          disabled={stoppingAgentId === agent.id}
                          className="h-6 px-2 rounded border border-red-300/70 bg-red-500/10 text-[0.75rem] font-body text-red-600 hover:bg-red-500/20 disabled:opacity-40 transition-colors"
                          title="中断该子代理"
                        >
                          {stoppingAgentId === agent.id ? '…' : '停止'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 分组 2：后台任务 */}
        <div className="rounded-md border border-canvas-deep/60 overflow-hidden">
          <button
            type="button"
            data-testid="session-monitor-group-bgtasks"
            aria-expanded={groupState.bgtasks.open}
            aria-controls={bgtasksPanelId}
            onClick={() => toggleGroup('bgtasks')}
            className="w-full px-2.5 py-1.5 bg-canvas-warm/50 hover:bg-canvas-warm flex items-center gap-1.5 text-left text-[0.75rem] font-body transition-colors"
          >
            <ChevronRight
              size={12}
              className={`text-ink-faint shrink-0 transition-transform ${groupState.bgtasks.open ? 'rotate-90' : ''}`}
            />
            <Terminal size={12} className="text-ink-muted shrink-0" />
            <span className="font-semibold text-ink">后台任务</span>
            <span
              data-testid="session-monitor-bgtasks-count"
              className="ml-auto px-1.5 py-px rounded-full bg-canvas-deep/70 text-ink-soft text-[0.6875rem] font-mono tabular-nums"
            >
              {sessionBgTasks.length}
            </span>
          </button>
          {groupState.bgtasks.open && (
            <div
              id={bgtasksPanelId}
              data-testid="session-monitor-bgtasks-list"
              className="p-2 space-y-1.5 border-t border-canvas-deep/45 bg-canvas"
            >
              {sessionBgTasks.length === 0 ? (
                <div className="py-1.5 text-center text-[0.75rem] text-ink-faint font-body">
                  当前会话暂无后台任务
                </div>
              ) : sessionBgTasks.map((task) => (
                <BgCommandRow key={task.id} task={task} now={now} />
              ))}
            </div>
          )}
        </div>

        {bothEmpty && (
          <div
            data-testid="session-monitor-empty-hint"
            className="pt-0.5 text-center text-[0.75rem] text-ink-faint font-body"
          >
            当前会话暂无子智能体或后台任务
          </div>
        )}
      </div>
    </div>
  );
});
