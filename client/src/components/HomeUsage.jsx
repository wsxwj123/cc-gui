// r349 M7: 首页单行迷你折线用量触发条 + 原地平滑向下展开 30 天活跃热力图与模型费用分布。
// 复用 utils/homeUsage.js 与 utils/pricing.js 真实计算口径；保持零周期轮询、模块级缓存防闪烁与 RO 拖拽期暂停守卫。
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  abbrevTokens,
  fmtInt,
  heatLevel,
  heatThresholds,
  isEmptyStats,
  legendItems,
  localTodayKey,
  rangeCounts,
  tokensOf,
} from '../utils/homeUsage.js';
import { shiftDayKey } from '../../../server/utils/usage-calendar.js';
import { aggregateCost, displayUsd, formatCost } from '../utils/pricing.js';
import { useStore } from '../stores/sessionStore.js';
import { usePricingVersion } from '../hooks/usePricingVersion.js';
import { fetchSwr, peekSwr } from '../utils/swrCache.js';
import { ChevronRight, ExternalLink } from './Icon.jsx';

const STALE_REFETCH_MS = 45_000;
const USAGE_SWR_KEY = 'usage:stats';
const USAGE_SWR_TTL_MS = 30_000;

/** 根据近 7 天真实每日 Token 走势生成 44×14px 迷你平滑折线与底面渐变路径。 */
function buildSparklinePaths(values) {
  const n = Math.max(2, values.length);
  const max = Math.max(1, ...values);
  const minX = 1.5;
  const maxX = 42.5;
  const topY = 2.2;
  const botY = 12.2;
  const pts = values.map((v, i) => {
    const x = minX + ((maxX - minX) * i) / (n - 1);
    const ratio = v > 0 ? Math.min(1, v / max) : 0;
    const y = botY - ratio * (botY - topY);
    return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)) };
  });
  let line = `M${pts[0].x} ${pts[0].y}`;
  for (let i = 1; i < pts.length; i += 1) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const mx = Number(((prev.x + cur.x) / 2).toFixed(2));
    line += ` C${mx} ${prev.y}, ${mx} ${cur.y}, ${cur.x} ${cur.y}`;
  }
  const area = `${line} L${pts[pts.length - 1].x} 13.6 L${pts[0].x} 13.6 Z`;
  return { line, area };
}

export const HomeUsage = React.memo(function HomeUsage({
  open = false,
  onToggle,
  drawerRef,
  onOpenUsageSettings,
}) {
  const initialHit = peekSwr(USAGE_SWR_KEY);
  const [stats, setStats] = useState(() => (initialHit ? initialHit.data : null));
  const [status, setStatus] = useState(() => (initialHit ? 'ready' : 'loading'));
  const [width, setWidth] = useState(0);
  const mountedRef = useRef(false);
  const bootedRef = useRef(false);
  const rootRef = useRef(null);
  const staleTimerRef = useRef(null);
  const abortRef = useRef(null);
  const reactId = useId();
  const safeId = useMemo(() => `hu${String(reactId || '').replace(/[^a-zA-Z0-9_-]/g, '')}`, [reactId]);
  const drawerId = `${safeId}-drawer`;
  const sparkGradId = `${safeId}-spark`;

  const provider = useStore((s) => s.currentProvider);
  usePricingVersion();

  const fetchStats = useCallback(async (silent, force = false) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    if (!silent) setStatus('loading');
    try {
      const data = await fetchSwr(
        USAGE_SWR_KEY,
        async ({ signal }) => {
          const res = await fetch('/api/usage', { signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        },
        {
          ttlMs: USAGE_SWR_TTL_MS,
          force,
          signal: ac.signal,
          onBackgroundUpdate: (nextData) => {
            if (!mountedRef.current || ac.signal.aborted) return;
            setStats(nextData);
            setStatus('ready');
          },
        },
      );
      if (!mountedRef.current || ac.signal.aborted) return;
      setStats(data);
      setStatus('ready');
    } catch (err) {
      if (err?.name === 'AbortError' || !mountedRef.current || ac.signal.aborted) return;
      const hit = peekSwr(USAGE_SWR_KEY);
      const stale = !hit || (Date.now() - hit.updatedAt) > 5 * 60 * 1000;
      if (!silent || stale) setStatus('error');
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!bootedRef.current) {
      bootedRef.current = true;
      fetchStats(Boolean(peekSwr(USAGE_SWR_KEY)), false);
    }
    const onRefresh = () => fetchStats(true, true);
    window.addEventListener('cgui:usage-updated', onRefresh);
    window.addEventListener('cgui:chat-done', onRefresh);
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      window.removeEventListener('cgui:usage-updated', onRefresh);
      window.removeEventListener('cgui:chat-done', onRefresh);
      if (staleTimerRef.current) {
        clearTimeout(staleTimerRef.current);
        staleTimerRef.current = null;
      }
    };
  }, [fetchStats]);

  useEffect(() => {
    if (staleTimerRef.current) {
      clearTimeout(staleTimerRef.current);
      staleTimerRef.current = null;
    }
    if (!stats?.meta?.stale) return;
    staleTimerRef.current = setTimeout(() => {
      staleTimerRef.current = null;
      fetchStats(true, true);
    }, STALE_REFETCH_MS);
  }, [stats, fetchStats]);

  // r340: 拖拽期暂停 RO 重渲染，松手后通过 cgui:resize-end 一次性同步
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return undefined;
    const measure = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      const w = el.clientWidth || 0;
      setWidth((prev) => (prev === w ? prev : w));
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
  }, []);

  const todayKey = localTodayKey();
  const ready = status === 'ready' && Boolean(stats);
  const empty = ready && isEmptyStats(stats);

  // 按天构建近 30 天（含近 7 天高亮）活跃序列
  const days30 = useMemo(() => {
    const byDayMap = new Map();
    for (const r of stats?.byDay || []) {
      if (!r || typeof r.day !== 'string' || r.day === 'unknown' || r.day > todayKey) continue;
      byDayMap.set(r.day, {
        tokens: tokensOf(r),
        sessions: Number(r.sessions || 0),
      });
    }
    const items = [];
    for (let i = 29; i >= 0; i -= 1) {
      const day = shiftDayKey(todayKey, -i);
      const entry = byDayMap.get(day) || { tokens: 0, sessions: 0 };
      items.push({
        day,
        tokens: entry.tokens,
        sessions: entry.sessions,
        recent: i < 7,
        isToday: i === 0,
      });
    }
    const thresholds = heatThresholds(items.map((x) => x.tokens));
    for (const item of items) {
      item.level = heatLevel(item.tokens, thresholds);
    }
    return items;
  }, [stats, todayKey]);

  const sparkline = useMemo(() => {
    const last7 = days30.slice(-7).map((d) => d.tokens);
    return buildSparklinePaths(last7.length >= 2 ? last7 : [0, 0, 0, 0, 0, 0, 0]);
  }, [days30]);

  const counts7d = useMemo(
    () => (ready ? rangeCounts(stats, '7d', todayKey) : { tokens: 0, sessions: 0, activeDays: 0 }),
    [ready, stats, todayKey],
  );
  const counts30d = useMemo(
    () => (ready ? rangeCounts(stats, '30d', todayKey) : { tokens: 0, sessions: 0, activeDays: 0 }),
    [ready, stats, todayKey],
  );
  const countsAll = useMemo(
    () => (ready ? rangeCounts(stats, 'all', todayKey) : { tokens: 0, sessions: 0, activeDays: 0 }),
    [ready, stats, todayKey],
  );

  const models30d = useMemo(() => {
    if (!ready) return [];
    const list = legendItems(stats, '30d', todayKey);
    return list.slice(0, 4).map((m) => ({
      ...m,
      cost: aggregateCost(m.model, m, provider),
    }));
  }, [ready, stats, todayKey, provider]);

  const estimated30dCost = useMemo(() => {
    if (!models30d.length) return null;
    let totalUsd = 0;
    let hasPriced = false;
    let currency = 'USD';
    let allSubscription = true;
    for (const m of models30d) {
      if (!m.cost.subscription) allSubscription = false;
      if (m.cost.usd != null) {
        totalUsd += m.cost.usd;
        hasPriced = true;
        if (m.cost.currency) currency = m.cost.currency;
      }
    }
    if (allSubscription) return '订阅内';
    if (!hasPriced) return '—';
    return formatCost(displayUsd(totalUsd, currency));
  }, [models30d]);

  const tokens7dText = ready && counts7d.tokens > 0 ? abbrevTokens(counts7d.tokens) : '0';
  const sessions7dNum = ready && Number.isFinite(counts7d.sessions) ? counts7d.sessions : 0;
  const todayTokens = days30[days30.length - 1]?.tokens || 0;
  const compactPanel = width > 0 && width < 520;

  return (
    <div ref={rootRef} data-testid="home-usage" className="w-full min-w-0 flex flex-col items-center mt-4">
      <button
        type="button"
        data-testid="home-usage-toggle"
        aria-expanded={open}
        aria-controls={drawerId}
        onClick={() => onToggle?.(!open)}
        className="group appearance-none border-0 bg-transparent inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-[0.78125rem] font-body text-ink-muted hover:text-ink hover:bg-canvas-warm/70 transition-colors cursor-pointer max-w-full"
      >
        <svg className="w-[44px] h-[14px] block shrink-0" viewBox="0 0 44 14" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={sparkGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--cgui-brand)" stopOpacity="0.24" />
              <stop offset="100%" stopColor="var(--cgui-brand)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={sparkline.area} fill={`url(#${sparkGradId})`} />
          <path
            d={sparkline.line}
            stroke="var(--cgui-brand)"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span className="whitespace-nowrap">近 7 天</span>
        <span className="text-ink font-semibold tabular-nums whitespace-nowrap">{tokens7dText}</span>
        <span className="whitespace-nowrap">Tokens</span>
        <span className="text-ink-ghost">·</span>
        <span className="tabular-nums whitespace-nowrap">{fmtInt(sessions7dNum)} 次会话</span>
        <ChevronRight
          size={11}
          className={`shrink-0 text-ink-faint group-hover:text-ink transition-transform duration-200 ${open ? 'rotate-90 text-accent' : ''}`}
        />
      </button>

      {/* 外层 drawerRef 自身严格零 margin-top（12px 顶距内收为内部 padding-top），确保展开/收起时外层零外边距坍塌跳动 */}
      <div
        id={drawerId}
        ref={drawerRef}
        data-open={open ? 'true' : 'false'}
        aria-hidden={!open}
        className="cgui-home-usage-drawer"
      >
        <div className="cgui-home-usage-drawer-inner">
          <div
            data-testid="home-usage-slot"
            style={{ visibility: open ? 'visible' : 'hidden' }}
            className="pt-3 w-full"
          >
            <div className="rounded-2xl border border-[var(--cgui-card-border)] bg-[var(--cgui-surface-elevated)] shadow-[var(--cgui-card-shadow)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-canvas-deep/60">
                <span className="text-[0.8125rem] font-medium text-ink font-body">近 30 天活跃热力图与费用明细</span>
                <button
                  type="button"
                  data-testid="home-usage-open-settings"
                  onClick={() => onOpenUsageSettings?.()}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-control text-[0.75rem] font-body text-ink-muted hover:text-accent hover:bg-canvas-warm transition-colors"
                >
                  <span>查看完整用量</span>
                  <ExternalLink size={12} />
                </button>
              </div>

              {status === 'loading' && !stats && (
                <div className="py-6 text-center text-[0.75rem] text-ink-faint font-body">正在加载近 30 天用量统计…</div>
              )}

              {status === 'error' && (
                <div className="py-4 flex items-center justify-center gap-2 text-[0.75rem] text-ink-muted font-body">
                  <span>无法加载用量数据</span>
                  <button
                    type="button"
                    onClick={() => fetchStats(false)}
                    className="px-2 py-0.5 rounded-control border border-canvas-deep hover:bg-canvas-warm text-ink"
                  >
                    重试
                  </button>
                </div>
              )}

              {ready && (
                <>
                  {/* 4 格精简 KPI */}
                  <div className={`grid gap-2 pt-3 ${compactPanel ? 'grid-cols-2' : 'grid-cols-4'}`}>
                    <div className="rounded-xl bg-canvas-warm/70 border border-canvas-deep/50 px-2.5 py-2 min-w-0">
                      <div className="text-[0.6875rem] text-ink-faint font-body">30 天 Token</div>
                      <div className="text-[0.875rem] font-mono font-semibold text-ink truncate tabular-nums">
                        {counts30d.tokens > 0 ? abbrevTokens(counts30d.tokens) : '0'}
                      </div>
                    </div>
                    <div className="rounded-xl bg-canvas-warm/70 border border-canvas-deep/50 px-2.5 py-2 min-w-0">
                      <div className="text-[0.6875rem] text-ink-faint font-body">30 天会话</div>
                      <div className="text-[0.875rem] font-mono font-semibold text-ink truncate tabular-nums">
                        {Number.isFinite(counts30d.sessions) ? fmtInt(counts30d.sessions) : '0'}
                      </div>
                    </div>
                    <div className="rounded-xl bg-canvas-warm/70 border border-canvas-deep/50 px-2.5 py-2 min-w-0">
                      <div className="text-[0.6875rem] text-ink-faint font-body">总会话</div>
                      <div className="text-[0.875rem] font-mono font-semibold text-ink truncate tabular-nums">
                        {Number.isFinite(countsAll.sessions) ? fmtInt(countsAll.sessions) : '0'}
                      </div>
                    </div>
                    <div className="rounded-xl bg-canvas-warm/70 border border-canvas-deep/50 px-2.5 py-2 min-w-0">
                      <div className="text-[0.6875rem] text-ink-faint font-body">估算费用</div>
                      <div className="text-[0.875rem] font-mono font-semibold text-ink truncate tabular-nums">
                        {estimated30dCost || '—'}
                      </div>
                    </div>
                  </div>

                  {/* 30 天热力图 + 模型费用分布 */}
                  <div className={`grid gap-4 pt-3.5 items-start ${compactPanel ? 'grid-cols-1' : 'grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]'}`}>
                    <div className="min-w-0">
                      <div className="flex items-center justify-between text-[0.6875rem] text-ink-faint font-body mb-2">
                        <span>每日活跃度（框选为近 7 天）</span>
                        <span className="inline-flex items-center gap-1" aria-hidden="true">
                          <span>低</span>
                          {[0, 1, 2, 3, 4].map((lv) => (
                            <i
                              key={lv}
                              className="inline-block w-2 h-2 rounded-[2px]"
                              style={{ background: `var(--heat-${lv})` }}
                            />
                          ))}
                          <span>高</span>
                        </span>
                      </div>
                      <div
                        data-testid="home-usage-heatmap"
                        className="grid grid-cols-10 gap-1.5"
                      >
                        {days30.map((d) => (
                          <div
                            key={d.day}
                            data-testid="home-usage-cell"
                            data-day={d.day}
                            data-level={d.level}
                            data-recent={d.recent ? 'true' : undefined}
                            title={`${d.day}：${d.tokens > 0 ? `${abbrevTokens(d.tokens)} Tokens` : '无用量'}${d.sessions > 0 ? ` · ${d.sessions} 次会话` : ''}`}
                            className="cgui-home-heat-cell"
                          />
                        ))}
                      </div>
                      <div className="mt-2 flex items-center justify-between text-[0.6875rem] text-ink-faint font-body tabular-nums">
                        <span>30 天前</span>
                        <span>今日活跃 {todayTokens > 0 ? `${abbrevTokens(todayTokens)} Tokens` : '0 Tokens'}</span>
                      </div>
                    </div>

                    <div className="min-w-0">
                      <div className="flex items-center justify-between text-[0.6875rem] text-ink-faint font-body mb-2">
                        <span>模型费用分布</span>
                        <span>近 30 天</span>
                      </div>
                      {empty || models30d.length === 0 ? (
                        <div className="py-5 text-center text-[0.75rem] text-ink-faint font-body">暂无近 30 天模型用量记录</div>
                      ) : (
                        <div className="flex flex-col gap-2.5">
                          {models30d.map((m, idx) => {
                            const costLabel = m.cost.subscription
                              ? '订阅内'
                              : (m.cost.usd != null ? formatCost(displayUsd(m.cost.usd, m.cost.currency)) : '—');
                            const pct = Math.max(0, Math.min(100, Math.round(m.share)));
                            return (
                              <div key={m.model} className="flex flex-col gap-1 min-w-0">
                                <div className="flex items-baseline justify-between gap-2 text-[0.75rem] font-body">
                                  <span className="text-ink font-medium truncate min-w-0" title={m.model}>{m.name}</span>
                                  <span className="text-ink-muted shrink-0 tabular-nums font-mono text-[0.6875rem]">
                                    {costLabel} · {pct}%
                                  </span>
                                </div>
                                <div className="w-full h-1 rounded-full bg-canvas-deep/60 overflow-hidden">
                                  <div
                                    className="h-full rounded-full bg-[var(--cgui-brand)]"
                                    style={{
                                      width: `${Math.max(4, pct)}%`,
                                      opacity: idx === 0 ? 0.82 : (idx === 1 ? 0.56 : 0.34),
                                    }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});

export default HomeUsage;
