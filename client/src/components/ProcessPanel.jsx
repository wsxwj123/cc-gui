import React, { useCallback, useEffect, useState, useRef } from 'react';
import { Activity, Cpu, MapPin, RefreshCw, Zap, Square, Loader2 } from './Icon.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { fetchSwr, invalidateSwr, peekSwr } from '../utils/swrCache.js';
import { useStore } from '../stores/sessionStore.js';

const PROCESSES_SWR_KEY = 'processes:list';
const PROCESSES_SWR_TTL_MS = 3_000;

// embedded:同一组件内嵌进设置页(R44 入口搬家)时用 —— 去掉自己的 px-4/py-4 与
// 滚动容器(padding 会被宿主设置页的行内距双写;h-full 在自动高度父级下本就不起作用),
// 布局由宿主承担。面板坞里照旧不传 → 默认 false,行为一字不变。
export function ProcessPanel({ embedded = false }) {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isRestricted = !remoteAuth?.resolved
    || (remoteAuth.isLocal !== true && remoteAuth.accessProfile !== 'lan-parity');
  const initialCached = !isRestricted ? (peekSwr(PROCESSES_SWR_KEY)?.data || null) : null;
  const [data, setData] = useState(initialCached);
  const [loading, setLoading] = useState(!isRestricted && !initialCached);
  const [killing, setKilling] = useState(null);
  const mountedRef = useRef(true);
  const abortRef = useRef(null);
  // StrictMode 双挂载:useRef(true) 初值只在首挂载赋值,第二次挂载沿用已被 cleanup
  // 置 false 的同一 ref → 永久 false。effect 体内先置 true 再 return cleanup。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const fetchProcesses = useCallback(async ({ silent = false, force = false } = {}) => {
    if (isRestricted) {
      if (mountedRef.current) setLoading(false);
      return;
    }
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const cached = !force ? peekSwr(PROCESSES_SWR_KEY)?.data : null;
    if (cached && !silent) {
      setData(cached);
      setLoading(false);
    } else if (!silent) {
      setLoading(true);
    }
    try {
      const json = await fetchSwr(
        PROCESSES_SWR_KEY,
        async ({ signal }) => {
          const url = force ? '/api/processes?refresh=1' : '/api/processes';
          const res = await fetch(url, { signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        },
        {
          ttlMs: PROCESSES_SWR_TTL_MS,
          force,
          signal: ac.signal,
          onBackgroundUpdate: (nextData) => {
            if (mountedRef.current && !ac.signal.aborted) setData(nextData);
          },
        },
      );
      if (mountedRef.current && !ac.signal.aborted) setData(json);
    } catch (err) {
      if (err?.name !== 'AbortError' && !ac.signal.aborted) {
        console.error('Failed to fetch processes:', err);
      }
    }
    if (mountedRef.current && abortRef.current === ac) setLoading(false);
  }, [isRestricted]);

  const killProcess = async (pid) => {
    if (isRestricted || !pid || !(await confirmDialog(`确定停止 PID ${pid}？claude CLI 会立即终止。`, { danger: true }))) return;
    setKilling(pid);
    try {
      const r = await fetch(`/api/processes/${pid}/kill`, { method: 'POST' });
      if (!r.ok) {
        const e = await r.json().catch(() => ({}));
        confirmDialog('停止失败：' + (e.error || r.status));
      }
      invalidateSwr(PROCESSES_SWR_KEY);
      await new Promise((r) => setTimeout(r, 500));
      if (!mountedRef.current) return; // 卸载守卫:500ms 等待期间面板可能已关闭
      await fetchProcesses({ silent: false, force: true });
    } catch (err) {
      confirmDialog('停止失败：' + err.message);
    }
    if (mountedRef.current) setKilling(null);
  };

  useEffect(() => {
    if (isRestricted) return undefined;
    void fetchProcesses({ silent: Boolean(peekSwr(PROCESSES_SWR_KEY)?.data), force: false });
    const interval = setInterval(() => {
      void fetchProcesses({ silent: true, force: true });
    }, 10000); // refresh every 10s
    return () => clearInterval(interval);
  }, [fetchProcesses, isRestricted]);

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-12">
        <RefreshCw size={16} className="text-ink-faint animate-spin" />
      </div>
    );
  }

  const sessions = data?.sessionProcesses || [];
  const claudeProcs = data?.claudeProcesses || [];

  return (
    <div className={embedded ? 'space-y-5' : 'px-4 py-4 space-y-5 overflow-y-auto h-full'}>
      {/* Session processes */}
      <div>
        <h3 className="text-[length:var(--fs-meta)] leading-[1.2] font-medium uppercase tracking-widest text-ink-faint font-body mb-3 flex items-center gap-1.5">
          <Activity size={14} />
          会话进程
        </h3>
        {sessions.length === 0 ? (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-4 text-center">
            没有活跃的会话进程
          </div>
        ) : (
          <div className="space-y-2">
            {sessions.map((proc, i) => (
              <div
                key={proc.sessionId || i}
                className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 animate-fade-up"
              >
                <div className="flex items-center gap-2 mb-2">
                  <span className={`w-2 h-2 rounded-full ${proc.alive ? 'bg-success' : 'bg-ink-ghost'}`} />
                  <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-soft">
                    PID {proc.pid || '?'}
                  </span>
                  <span className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-1.5 py-0.5 rounded ${proc.alive ? 'bg-success/15 text-success' : 'bg-canvas-deep text-ink-faint'}`}>
                    {proc.alive ? '运行中' : '已结束'}
                  </span>
                  {proc.alive && proc.pid && (
                    <button
                      onClick={() => killProcess(proc.pid)}
                      disabled={killing === proc.pid}
                      className="ml-auto flex items-center gap-1 text-[length:var(--fs-ui)] leading-[1.2] px-2 py-0.5 rounded cg-tone-err cg-tone-hover border disabled:opacity-50"
                      title={`SIGTERM PID ${proc.pid}`}
                    >
                      {killing === proc.pid ? <Loader2 size={14} className="animate-spin" /> : <Square size={14} />}
                      停止
                    </button>
                  )}
                </div>
                {proc.promptPreview && (
                  <div className="text-[length:var(--fs-ui)] text-ink mb-1.5 font-body leading-snug bg-canvas border border-canvas-deep rounded px-2 py-1 flex items-center gap-1.5 min-w-0">
                    <Activity size={14} className="text-ink-faint shrink-0" />
                    <span className="truncate">{proc.promptPreview}</span>
                  </div>
                )}
                {proc.cwd && (
                  <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono mb-1">
                    <MapPin size={14} />
                    <span className="truncate">{proc.cwd}</span>
                  </div>
                )}
                <div className="flex flex-wrap gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono mt-1.5">
                  {proc.model && <span className="bg-canvas-warm px-1.5 py-0.5 rounded">{proc.model}</span>}
                  {proc.permissionMode && proc.permissionMode !== 'default' && (
                    <span className="bg-warning/15 text-warning px-1.5 py-0.5 rounded">{proc.permissionMode}</span>
                  )}
                  {proc.kind && proc.kind !== 'gui-chat' && (
                    <span className="bg-canvas-warm px-1.5 py-0.5 rounded">{proc.kind}</span>
                  )}
                  {proc.psInfo && (
                    <>
                      <span>CPU {proc.psInfo.cpu}%</span>
                      <span>MEM {proc.psInfo.mem}%</span>
                      <span>运行 {proc.psInfo.elapsed}</span>
                    </>
                  )}
                </div>
                {proc.sessionId && (
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-ghost font-mono mt-1 truncate">
                    {proc.sessionId}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Claude processes from ps */}
      {claudeProcs.length > 0 && (
        <div>
          <h3 className="text-[length:var(--fs-meta)] leading-[1.2] font-medium uppercase tracking-widest text-ink-faint font-body mb-3 flex items-center gap-1.5">
            <Cpu size={14} />
            Claude 进程
          </h3>
          <div className="space-y-1.5">
            {claudeProcs.map((proc, i) => (
              <div key={proc.pid || i} className="bg-canvas-warm border border-canvas-deep rounded-lg p-2.5">
                <div className="flex items-center gap-2">
                  <Zap size={14} className="text-warning/60" />
                  <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-soft">PID {proc.pid}</span>
                  <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono">
                    CPU {proc.cpu}% · MEM {proc.mem}% · {proc.elapsed}
                  </span>
                </div>
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-ghost font-mono mt-1 truncate pl-[19px]">
                  {proc.command}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Refresh */}
      <button
        onClick={() => {
          invalidateSwr(PROCESSES_SWR_KEY);
          void fetchProcesses({ silent: false, force: true });
        }}
        className="w-full flex items-center justify-center gap-1.5 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint hover:text-ink-muted font-body transition-colors"
      >
        <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
        刷新
      </button>
    </div>
  );
}
