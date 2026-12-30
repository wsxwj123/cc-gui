// r349 M2: 设置中心「项目配置」子页：
// 主从可拖边（<SplitPane dimKey="setMasterW" />）浏览已挂载工作区路径、Git/Worktree 状态、会话数与信任态；
// 仅提供真实后端操作：切换信任态（/api/workspace-trust）、打开目录（/api/reveal-path）与跳转项目级 MCP/权限页，不伪造假表单。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Folder, FolderOpen, GitBranch, RefreshCw, Search,
  ShieldCheck, ShieldAlert, Wrench, Shield, AlertCircle,
} from './Icon.jsx';
import { SplitPane } from '../hooks/useBoundaryDrag.js';
import { fetchSwr, invalidateSwr, peekSwr } from '../utils/swrCache.js';

const PROJECTS_SWR_KEY = 'projects:list';
const PROJECTS_SWR_TTL_MS = 15_000;

function basenameOfPath(p) {
  const s = String(p || '').replace(/[/\\]+$/, '');
  if (!s) return '未知工作区';
  const parts = s.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || s;
}

export function SettingsProjectsTab({
  isLocal = true,
  isRestricted = false,
  onJumpTab = null,
}) {
  const initialCached = peekSwr(PROJECTS_SWR_KEY)?.data;
  const [projects, setProjects] = useState(() => (Array.isArray(initialCached) ? initialCached : []));
  const [loading, setLoading] = useState(() => !Array.isArray(initialCached));
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [selectedHash, setSelectedHash] = useState(() => (Array.isArray(initialCached) ? (initialCached[0]?.hash || null) : null));
  const [trustMap, setTrustMap] = useState({});
  const [trustBusy, setTrustBusy] = useState(false);
  const [trustNotice, setTrustNotice] = useState('');
  const abortRef = useRef(null);

  const loadProjects = useCallback(async (force = false) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    if (force) invalidateSwr(PROJECTS_SWR_KEY);
    const cached = !force ? peekSwr(PROJECTS_SWR_KEY)?.data : null;
    if (Array.isArray(cached)) {
      setProjects(cached);
      setSelectedHash((cur) => (cur && cached.some((p) => p.hash === cur) ? cur : (cached[0]?.hash || null)));
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError('');
    try {
      const arr = await fetchSwr(
        PROJECTS_SWR_KEY,
        async ({ signal }) => {
          const res = await fetch('/api/projects', { signal });
          if (!res.ok) throw new Error(`读取工作区列表失败 (HTTP ${res.status})`);
          const list = await res.json();
          return Array.isArray(list) ? list : [];
        },
        {
          ttlMs: PROJECTS_SWR_TTL_MS,
          force,
          signal: ac.signal,
          onBackgroundUpdate: (nextArr) => {
            if (!ac.signal.aborted && Array.isArray(nextArr)) {
              setProjects(nextArr);
              setSelectedHash((cur) => (cur && nextArr.some((p) => p.hash === cur) ? cur : (nextArr[0]?.hash || null)));
            }
          },
        },
      );
      if (!ac.signal.aborted) {
        setProjects(arr);
        setSelectedHash((cur) => (cur && arr.some((p) => p.hash === cur) ? cur : (arr[0]?.hash || null)));
      }
    } catch (err) {
      if (err?.name !== 'AbortError' && !ac.signal.aborted) {
        setError(err?.message || '读取工作区失败');
      }
    } finally {
      if (abortRef.current === ac) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadProjects(false);
    return () => {
      abortRef.current?.abort();
    };
  }, [loadProjects]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => {
      const text = `${p.path || ''} ${p.displayPath || ''} ${p.branch || ''}`.toLowerCase();
      return text.includes(q);
    });
  }, [projects, query]);

  const selected = useMemo(
    () => projects.find((p) => p.hash === selectedHash) || filtered[0] || null,
    [projects, filtered, selectedHash],
  );

  // 加载当前所选工作区的信任态（本机态调用 GET /api/workspace-trust?cwd=...）
  useEffect(() => {
    const dir = selected?.path;
    if (!dir || isRestricted || dir.startsWith('~')) return undefined;
    let alive = true;
    fetch(`/api/workspace-trust?cwd=${encodeURIComponent(dir)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (alive && d) {
          setTrustMap((prev) => ({ ...prev, [selected.hash]: d }));
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [selected?.hash, selected?.path, isRestricted]);

  const trustInfo = selected ? trustMap[selected.hash] : null;

  const handleToggleTrust = async () => {
    if (!selected?.path || isRestricted || !isLocal || trustInfo?.trusted) return;
    setTrustBusy(true);
    setTrustNotice('');
    setError('');
    try {
      const res = await fetch('/api/workspace-trust', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cwd: selected.path,
          ...(trustInfo?.root ? { expectRoot: trustInfo.root } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `更新信任态失败 (HTTP ${res.status})`);
      setTrustMap((prev) => ({ ...prev, [selected.hash]: { ...(prev[selected.hash] || {}), ...data, trusted: true } }));
      setTrustNotice('已将该工作区加入信任列表');
    } catch (err) {
      setError(err?.message || '切换信任态失败');
    } finally {
      setTrustBusy(false);
    }
  };

  const handleRevealDir = async () => {
    if (!selected?.path || !isLocal || isRestricted) return;
    try {
      await fetch('/api/reveal-path', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: selected.path }),
      });
    } catch {}
  };

  const masterPane = (
    <div className="p-2.5 space-y-2 h-full flex flex-col">
      <div className="flex items-center gap-1.5">
        <div className="relative flex-1 min-w-0">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选工作区…"
            className="w-full bg-canvas-warm border border-canvas-deep rounded-lg pl-7 pr-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder-ink-faint font-body focus:outline-none focus:border-accent/40"
          />
        </div>
        <button
          type="button"
          onClick={() => { void loadProjects(true); }}
          title="刷新工作区"
          className="w-7 h-7 rounded-control border border-canvas-deep inline-flex items-center justify-center text-ink-muted hover:text-ink cg-hover shrink-0"
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto space-y-0.5">
        {loading ? (
          <div className="py-6 text-center text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">加载中…</div>
        ) : filtered.length === 0 ? (
          <div className="py-6 text-center text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">暂无已挂载工作区</div>
        ) : (
          filtered.map((p) => {
            const active = selected?.hash === p.hash;
            const name = basenameOfPath(p.displayPath || p.path || p.hash);
            return (
              <button
                key={p.hash}
                type="button"
                data-active={active ? 'true' : undefined}
                onClick={() => { setSelectedHash(p.hash); setTrustNotice(''); setError(''); }}
                className="w-full text-left px-2.5 py-2 rounded-lg cgui-cds-soft flex items-start gap-2"
              >
                <Folder size={14} className="mt-0.5 shrink-0 text-ink-muted" />
                <div className="min-w-0 flex-1">
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body truncate">{name}</div>
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono truncate">{p.displayPath || p.path}</div>
                </div>
                {typeof p.sessionCount === 'number' && (
                  <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint tabular-nums">
                    {p.sessionCount}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );

  const detailPane = (
    <div className="p-4 space-y-4">
      {error && (
        <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error bg-error-subtle rounded-lg px-2.5 py-2 font-body">
          <AlertCircle size={14} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {trustNotice && (
        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-ok border rounded-lg px-2.5 py-1.5 font-body">
          {trustNotice}
        </div>
      )}
      {!selected ? (
        <div className="py-12 text-center text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">请从左侧选择一个工作区查看配置</div>
      ) : (
        <>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[0.9375rem] font-medium text-ink font-body truncate">
                {basenameOfPath(selected.displayPath || selected.path || selected.hash)}
              </div>
              <div className="text-[length:var(--fs-ui)] leading-[1.2] font-mono text-ink-muted break-all mt-1">
                {selected.displayPath || selected.path}
              </div>
            </div>
            <button
              type="button"
              disabled={!isLocal || isRestricted}
              title={!isLocal || isRestricted ? '公网/远程访问禁用打开本机目录' : '在文件管理器中打开'}
              onClick={() => { void handleRevealDir(); }}
              className="shrink-0 h-7 px-2.5 rounded-control border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] font-body text-ink-soft hover:text-ink cg-hover inline-flex items-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <FolderOpen size={14} />
              打开目录
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="rounded-lg border border-canvas-deep bg-canvas-warm/70 px-3 py-2.5">
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">Git / Worktree</div>
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body mt-1 flex items-center gap-1.5 truncate">
                <GitBranch size={14} className="shrink-0 text-ink-muted" />
                <span className="truncate">
                  {selected.isWorktree
                    ? `Worktree${selected.branch ? ` · ${selected.branch}` : ''}`
                    : (selected.branch ? `Git · ${selected.branch}` : '普通目录')}
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-canvas-deep bg-canvas-warm/70 px-3 py-2.5">
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">会话数</div>
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-mono mt-1 tabular-nums">
                {typeof selected.sessionCount === 'number' ? selected.sessionCount : '—'}
              </div>
            </div>
            <div className="rounded-lg border border-canvas-deep bg-canvas-warm/70 px-3 py-2.5">
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">工作区信任态</div>
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] mt-1 flex items-center gap-1.5 font-body">
                {isRestricted ? (
                  <span className="text-ink-muted">公网只读</span>
                ) : trustInfo?.trusted ? (
                  <span className="text-success inline-flex items-center gap-1"><ShieldCheck size={14} /> 已信任</span>
                ) : (
                  <span className="text-warning inline-flex items-center gap-1"><ShieldAlert size={14} /> 未信任</span>
                )}
              </div>
            </div>
          </div>

          <div className="settings-group-card space-y-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">工作区信任态</div>
                <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-relaxed mt-0.5">
                  信任态写入本机工作区信任记录并与 Claude Code 命令行共享；项目级 MCP 与权限规则可直达对应设置页查看与配置。
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(trustInfo?.trusted)}
                aria-label="信任此工作区"
                data-testid="project-trust-toggle"
                disabled={!isLocal || isRestricted || trustBusy || Boolean(trustInfo?.trusted)}
                onClick={() => { void handleToggleTrust(); }}
                title={isRestricted ? '公网受限模式禁止修改信任态' : (trustInfo?.trusted ? '该工作区已信任' : '点击信任此工作区')}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-55 disabled:cursor-not-allowed ${
                  trustInfo?.trusted ? 'bg-accent border-accent' : 'bg-canvas-deep border-canvas-sunken cursor-pointer'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                    trustInfo?.trusted ? 'translate-x-4' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => onJumpTab?.('extensions', 'mcp')}
                className="h-7 px-2.5 rounded-control border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] font-body text-ink-soft hover:text-ink cg-hover inline-flex items-center gap-1.5"
              >
                <Wrench size={14} />
                前往 MCP 配置
              </button>
              <button
                type="button"
                onClick={() => onJumpTab?.('permissions')}
                className="h-7 px-2.5 rounded-control border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] font-body text-ink-soft hover:text-ink cg-hover inline-flex items-center gap-1.5"
              >
                <Shield size={14} />
                前往权限规则
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );

  return (
    <div id="set-projects" className="h-full flex flex-col min-h-0 border border-canvas-deep rounded-xl overflow-hidden bg-canvas">
      <SplitPane
        dimKey="setMasterW"
        min={180}
        max={360}
        defaultSize={240}
        firstClassName="bg-canvas-warm/30"
        first={masterPane}
        second={detailPane}
      />
    </div>
  );
}
