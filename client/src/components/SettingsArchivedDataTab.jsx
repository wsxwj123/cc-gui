// r349 M2: 设置中心「数据与归档」子页：
// - 已归档会话检索与一键恢复（POST /api/sessions/:sid/archive { projectHash, archived: false }）
// - 会话记录备份清理（StorageTab）与回滚点占用（CheckpointsTab）
// - 原始配置 settings.json 编辑（JsonTab；公网受限态整块屏蔽隐藏防泄密）
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArchiveRestore, RefreshCw, Search, Shield, AlertCircle, Folder } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { fetchSwr, invalidateSwr, peekSwr, setSwrValue } from '../utils/swrCache.js';

const ARCHIVED_SWR_KEY = 'sessions:archived';
const ARCHIVED_SWR_TTL_MS = 15_000;

export function SettingsArchivedDataTab({
  isRestricted = false,
  redactedForTunnel = false,
  storageSlot = null,
  checkpointsSlot = null,
  jsonSlot = null,
}) {
  const hideArchivedForTunnel = isRestricted || redactedForTunnel;
  const initialCached = !hideArchivedForTunnel ? peekSwr(ARCHIVED_SWR_KEY)?.data : null;
  const [archivedItems, setArchivedItems] = useState(() => (Array.isArray(initialCached) ? initialCached : []));
  const [loading, setLoading] = useState(() => (!hideArchivedForTunnel && !Array.isArray(initialCached)));
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [restoringId, setRestoringId] = useState(null);
  const [notice, setNotice] = useState('');
  const abortRef = useRef(null);

  const loadArchived = useCallback(async (force = false) => {
    if (hideArchivedForTunnel) {
      setLoading(false);
      setError('');
      return;
    }
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    const cached = !force ? peekSwr(ARCHIVED_SWR_KEY) : null;
    if (Array.isArray(cached?.data)) {
      setArchivedItems(cached.data);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError('');

    try {
      const items = await fetchSwr(
        ARCHIVED_SWR_KEY,
        async ({ signal }) => {
          const url = force ? '/api/sessions/archived?refresh=1' : '/api/sessions/archived';
          const res = await fetch(url, { cache: 'no-store', signal });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `读取已归档会话失败 (HTTP ${res.status})`);
          return Array.isArray(data.items) ? data.items : [];
        },
        {
          ttlMs: ARCHIVED_SWR_TTL_MS,
          force,
          signal: ac.signal,
          onBackgroundUpdate: (nextItems) => {
            if (!ac.signal.aborted && Array.isArray(nextItems)) {
              setArchivedItems(nextItems);
            }
          },
        },
      );
      if (!ac.signal.aborted) {
        setArchivedItems(Array.isArray(items) ? items : []);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || ac.signal.aborted) return;
      setError(err?.message || '加载已归档会话失败');
    } finally {
      if (abortRef.current === ac) {
        setLoading(false);
      }
    }
  }, [hideArchivedForTunnel]);

  useEffect(() => {
    if (hideArchivedForTunnel) return undefined;
    void loadArchived(false);
    return () => {
      abortRef.current?.abort();
    };
  }, [hideArchivedForTunnel, loadArchived]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return archivedItems;
    return archivedItems.filter((it) => (
      String(it.title || '').toLowerCase().includes(q)
      || String(it.projectName || '').toLowerCase().includes(q)
      || String(it.sessionId || '').toLowerCase().includes(q)
    ));
  }, [archivedItems, query]);

  const handleRestore = async (item) => {
    if (hideArchivedForTunnel || !item?.sessionId) return;
    setRestoringId(item.sessionId);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(item.sessionId)}/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectHash: item.projectHash, archived: false }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `恢复失败 (HTTP ${res.status})`);
      // r364: 恢复归档会话成功后同步失效该会话的内存历史缓存与滚位记忆
      useStore.getState().invalidateSessionHistoryCache?.(item.sessionId, item.projectHash || null);
      setArchivedItems((prev) => {
        const next = prev.filter((x) => x.sessionId !== item.sessionId);
        setSwrValue(ARCHIVED_SWR_KEY, next);
        return next;
      });
      invalidateSwr(ARCHIVED_SWR_KEY);
      setNotice(`已恢复会话「${String(item.title || '').slice(0, 28)}」回原工作区`);
      try {
        const st = useStore.getState();
        if (item.projectHash && typeof st.fetchSessions === 'function') {
          void st.fetchSessions(item.projectHash, { silent: true });
        }
        if (typeof st.fetchProjects === 'function') {
          void st.fetchProjects({ silent: true });
        }
        window.dispatchEvent(new CustomEvent('cgui:sessions-changed', { detail: { projectHash: item.projectHash } }));
      } catch {}
    } catch (err) {
      setError(err?.message || '恢复已归档会话失败');
    } finally {
      setRestoringId(null);
    }
  };

  const hideRawJson = isRestricted || redactedForTunnel;

  return (
    <div className="space-y-4">
      <div id="set-archived-sessions" className="settings-group-card space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">已归档会话</div>
            <div className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body mt-0.5">
              跨工作区检索已归档对话，可一键恢复至原工作区会话列表
            </div>
          </div>
          {!hideArchivedForTunnel && (
            <button
              type="button"
              onClick={() => { void loadArchived(true); }}
              disabled={loading}
              className="h-7 px-2.5 rounded-control border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:text-ink cg-hover inline-flex items-center gap-1.5 font-body disabled:opacity-50"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
              刷新
            </button>
          )}
        </div>

        {hideArchivedForTunnel ? (
          <div data-testid="archived-sessions-local-only" className="flex items-start gap-2 rounded-lg border cg-tone-warn px-3 py-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
            <Shield size={14} className="shrink-0 mt-0.5" />
            <div>
              已归档会话管理仅限电脑本机操作，公网受限访问模式下已暂停跨工作区归档扫描。
            </div>
          </div>
        ) : (
          <>
            <div className="relative">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索已归档会话标题或工作区名称…"
                className="w-full bg-canvas border border-canvas-deep rounded-lg pl-8 pr-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder-ink-faint font-body focus:outline-none focus:border-accent/40"
              />
            </div>

            {error && (
              <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error bg-error-subtle rounded-lg px-2.5 py-2 font-body">
                <AlertCircle size={14} className="shrink-0" />
                <span>{error}</span>
              </div>
            )}
            {notice && (
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] cg-tone-ok border rounded-lg px-2.5 py-1.5 font-body">
                {notice}
              </div>
            )}

            {loading ? (
              <div className="py-4 text-center text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">正在扫描已归档会话…</div>
            ) : filtered.length === 0 ? (
              <div className="py-4 text-center text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
                {archivedItems.length === 0 ? '暂无已归档会话' : '没有匹配的已归档会话'}
              </div>
            ) : (
              <div className="divide-y divide-canvas-deep/60 border border-canvas-deep rounded-lg max-h-64 overflow-y-auto bg-canvas">
                {filtered.map((item) => (
                  <div key={`${item.projectHash}:${item.sessionId}`} className="flex items-center gap-2.5 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body truncate" title={item.title}>{item.title}</div>
                      <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body mt-0.5 truncate">
                        <Folder size={14} className="shrink-0" />
                        <span className="truncate">{item.projectName}</span>
                        <span className="font-mono opacity-75">{String(item.sessionId).slice(0, 8)}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={isRestricted || restoringId === item.sessionId}
                      title={isRestricted ? '公网受限模式仅允许只读浏览，禁止恢复归档' : '恢复回原工作区'}
                      onClick={() => { void handleRestore(item); }}
                      className="shrink-0 h-7 px-2.5 rounded-control border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] font-body text-ink-soft hover:text-ink cg-hover inline-flex items-center gap-1 disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      <ArchiveRestore size={14} />
                      {restoringId === item.sessionId ? '恢复中…' : '恢复'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {storageSlot && (
        <div id="set-storage" className="settings-group-card space-y-2">
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body">存储清理</div>
          {isRestricted ? (
            <>
              <div className="rounded-lg border cg-tone-warn px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body flex items-center gap-1.5">
                <Shield size={14} className="shrink-0" />
                <span>公网受限模式仅支持查看存储占用，清理操作已禁用。</span>
              </div>
              <fieldset disabled className="min-w-0 border-0 p-0 m-0 opacity-75">
                {storageSlot}
              </fieldset>
            </>
          ) : storageSlot}
        </div>
      )}

      {checkpointsSlot && (
        <div id="set-checkpoints" className="settings-group-card space-y-2">
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body">回滚点占用</div>
          {isRestricted ? (
            <>
              <div className="rounded-lg border cg-tone-warn px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body flex items-center gap-1.5">
                <Shield size={14} className="shrink-0" />
                <span>公网受限模式仅支持查看回滚点统计，清理操作已禁用。</span>
              </div>
              <fieldset disabled className="min-w-0 border-0 p-0 m-0 opacity-75">
                {checkpointsSlot}
              </fieldset>
            </>
          ) : checkpointsSlot}
        </div>
      )}

      <div id="set-json" className="settings-group-card">
        <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body mb-2">原始配置 settings.json</div>
        {hideRawJson ? (
          <div data-testid="settings-json-restricted" className="flex items-start gap-2 rounded-lg border cg-tone-warn px-3 py-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
            <Shield size={14} className="shrink-0 mt-0.5" />
            <div>
              公网受限访问模式下已隐藏原始 <code className="font-mono">settings.json</code> 编辑器，防止凭据外泄或误覆写本机配置。
            </div>
          </div>
        ) : jsonSlot}
      </div>
    </div>
  );
}
