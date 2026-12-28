import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Square, Terminal, X, Loader2, ExternalLink } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { computeTokenRate, formatTokenRate } from '../utils/tokenRate.js';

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
            <span className="text-ink-faint shrink-0">{formatElapsed(elapsed)}</span>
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
 * 输入框上方“会话监控”抽屉（Layout C 规格 4.1）。
 * 严格绑定当前聚焦会话（sessionId / tabIndex），原地向上展开，不遮挡输入框、不占用右侧功能舞台。
 */
export const SessionMonitorDrawer = React.memo(function SessionMonitorDrawer({ open, onClose, sessionId = null, tabIndex = 0 }) {
  const activeAgents = useStore((s) => s.activeAgents);
  const bgTasks = useStore((s) => s.bgTasks);
  const pendingPermissions = useStore((s) => s.pendingPermissions);
  const [now, setNow] = useState(() => Date.now());
  const [stoppingAgentId, setStoppingAgentId] = useState(null);

  const sessionAgents = useMemo(() => {
    if (!sessionId) return [];
    const all = Object.values(activeAgents || {})
      .filter((a) => a && !a.hydrated && a.sessionId === sessionId);
    const live = all.filter((a) => !AGENT_TERMINAL.has(a.status))
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const done = all.filter((a) => AGENT_TERMINAL.has(a.status))
      .sort((a, b) => (b.finishedAt || b.startedAt || 0) - (a.finishedAt || a.startedAt || 0))
      .slice(0, 6);
    return [...live, ...done];
  }, [activeAgents, sessionId]);

  const sessionBgTasks = useMemo(() => {
    if (!sessionId) return [];
    return Object.values(bgTasks || {})
      .filter((t) => t && t.outputPath && t.sessionId === sessionId)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, 8);
  }, [bgTasks, sessionId]);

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

  const handleStopAgent = async (agentId) => {
    if (!sessionId || !agentId || stoppingAgentId) return;
    setStoppingAgentId(agentId);
    try {
      await useStore.getState().stopSingleTask(sessionId, agentId);
    } finally {
      setStoppingAgentId(null);
    }
  };

  const handleOpenAgentDetail = (agentId) => {
    if (!agentId) return;
    useStore.getState().setViewingAgent(tabIndex ?? 0, agentId);
    onClose?.();
  };

  return (
    <div
      data-testid="session-monitor-drawer"
      className="mb-2 rounded-lg border border-accent/40 bg-canvas shadow-popover overflow-hidden animate-fade-in"
    >
      <div className="px-3 py-1.5 border-b border-canvas-deep/70 bg-canvas-warm/70 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0 text-[0.75rem] font-medium text-ink font-body">
          <Activity size={12} className="text-accent shrink-0" />
          <span className="truncate">当前会话监控（绑定子代理与后台命令）</span>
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
            className="p-0.5 rounded text-ink-faint hover:text-ink hover:bg-canvas-deep/40 transition-colors"
            title="收起会话监控"
            aria-label="收起会话监控"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      <div className="p-2.5 space-y-2 max-h-60 overflow-y-auto">
        {sessionAgents.length === 0 && sessionBgTasks.length === 0 ? (
          <div className="py-3 text-center text-[0.75rem] text-ink-faint font-body">
            当前会话暂无绑定的子代理或后台命令
          </div>
        ) : (
          <>
            {sessionAgents.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[0.75rem] font-medium text-ink-faint uppercase tracking-wider px-0.5">
                  绑定子代理 ({sessionAgents.length})
                </div>
                {sessionAgents.map((agent) => {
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
                          <span className="text-ink-faint">{formatElapsed(elapsed)}</span>
                          {rate && <span className="text-ink-muted">{rate}</span>}
                        </div>
                        <div className="text-[0.75rem] text-ink-muted truncate mt-0.5" title={summary}>
                          {summary}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleOpenAgentDetail(agent.id)}
                          className="h-6 px-2 rounded border border-canvas-deep text-[0.75rem] font-body text-ink-muted hover:text-ink hover:bg-canvas transition-colors"
                          title="展开子代理会话视图"
                        >
                          详情
                        </button>
                        {isLive && (
                          <button
                            type="button"
                            onClick={() => handleStopAgent(agent.id)}
                            disabled={stoppingAgentId === agent.id}
                            className="h-6 px-2 rounded border border-red-300/70 bg-red-500/10 text-[0.75rem] font-body text-red-600 hover:bg-red-500/20 disabled:opacity-40 transition-colors"
                            title="中断该子代理"
                          >
                            {stoppingAgentId === agent.id ? '…' : '停'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {sessionBgTasks.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[0.75rem] font-medium text-ink-faint uppercase tracking-wider px-0.5">
                  后台命令行 ({sessionBgTasks.length})
                </div>
                {sessionBgTasks.map((task) => (
                  <BgCommandRow key={task.id} task={task} now={now} />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
});
