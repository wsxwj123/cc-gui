// r349 M7 / r355 / r377: 首页底部应季应时应景古诗词条（优先展示匹配今日且未隐藏的远程推送金句；
// 提供「隐藏此句」写入 motd:<id> 并回退本地诗；点击正文换句仅轮换本地诗池不写已读；跨零点自动切换）。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatLocalDateKey,
  getMatchedPoetryList,
  pickDailyPoetry,
  pullNextPoetry,
} from '../data/homePoetry.js';
import { useControlFeed } from '../hooks/useControlFeed.js';
import { useStore } from '../stores/sessionStore.js';

const DAY_CHECK_MS = 60_000;

export const HomePoetryBar = React.memo(function HomePoetryBar({
  season = 'autumn',
  tod = 'morning',
  weather = 'clear',
  hidden = false,
  remoteMotd: remoteMotdProp = undefined,
  onDismissMotd: onDismissMotdProp = undefined,
}) {
  const { feed, dismiss } = useControlFeed({ autoFetch: !hidden });
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isRestricted = remoteAuth?.resolved !== true || remoteAuth.isLocal !== true;

  const remoteMotd = remoteMotdProp !== undefined ? remoteMotdProp : (feed?.motd || null);
  const dismissMotdFn = onDismissMotdProp || dismiss;

  const candidates = useMemo(
    () => getMatchedPoetryList(season, tod, weather),
    [season, tod, weather],
  );

  const [dateKey, setDateKey] = useState(() => formatLocalDateKey());
  const [localOverride, setLocalOverride] = useState(false);
  const [dismissBusy, setDismissBusy] = useState(false);
  const queueRef = useRef([]);
  const lastTextRef = useRef(null);

  const [current, setCurrent] = useState(() => {
    const daily = pickDailyPoetry(candidates, dateKey);
    lastTextRef.current = daily?.text || null;
    return daily;
  });

  // 远程金句变化（如跨零点换句、隐藏后切换下一兜底或新同步结果）时复位临时本地轮换态
  const remoteMotdId = remoteMotd?.id || '';
  useEffect(() => {
    setLocalOverride(false);
  }, [remoteMotdId]);

  // 低频跨零点检测 + 恢复显示/回到前台立即校准当日诗句
  useEffect(() => {
    if (hidden) return undefined;
    const syncDay = () => {
      const nextKey = formatLocalDateKey();
      setDateKey((prev) => (prev === nextKey ? prev : nextKey));
    };
    syncDay();
    const onVisibility = () => {
      if (typeof document === 'undefined' || !document.hidden) syncDay();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    const id = setInterval(syncDay, DAY_CHECK_MS);
    return () => {
      clearInterval(id);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [hidden]);

  // 季节 / 时段 / 天气 / 自然日变化时重置队列并确定性展示当日固定一句
  useEffect(() => {
    const daily = pickDailyPoetry(candidates, dateKey);
    queueRef.current = [];
    lastTextRef.current = daily?.text || null;
    setCurrent(daily);
  }, [candidates, dateKey]);

  const advance = useCallback(() => {
    setLocalOverride(true);
    const next = pullNextPoetry(queueRef.current, candidates, lastTextRef.current);
    if (!next.item) return;
    queueRef.current = next.queue;
    lastTextRef.current = next.item.text;
    setCurrent(next.item);
  }, [candidates]);

  const showingRemote = Boolean(!localOverride && remoteMotd && typeof remoteMotd.text === 'string' && remoteMotd.text);

  const handleDismissRemote = useCallback(async () => {
    if (isRestricted || dismissBusy || !showingRemote || !remoteMotd?.id) return;
    setDismissBusy(true);
    try {
      await dismissMotdFn(`motd:${remoteMotd.id}`);
    } finally {
      setDismissBusy(false);
    }
  }, [isRestricted, dismissBusy, showingRemote, remoteMotd, dismissMotdFn]);

  const displayText = showingRemote ? remoteMotd.text : current?.text;
  const displaySource = showingRemote ? (remoteMotd.source || '') : (current?.source || '');

  if (hidden || !displayText) return null;

  return (
    <div className="w-full flex flex-col items-center justify-end pt-6 pb-2 shrink-0">
      <div className="inline-flex flex-col items-center gap-1">
        <button
          type="button"
          data-testid="home-poetry-bar"
          data-motd-source={showingRemote ? 'remote' : 'local'}
          data-motd-id={showingRemote ? remoteMotd.id : ''}
          onClick={advance}
          title={showingRemote ? '点击切换本地古诗词（不影响下次展示）' : '悬停查看出处，点击切换下一句'}
          className="cgui-poetry-widget group appearance-none border-0 bg-transparent cursor-pointer inline-flex flex-col items-center gap-1 px-3 py-1.5 rounded-xl text-center text-ink-faint hover:text-ink-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/40 transition-colors"
        >
          <span className="cgui-poetry-line text-[0.78125rem] tracking-[0.06em] leading-relaxed transition-colors duration-200">
            {displayText}
          </span>
          {displaySource ? (
            <span className="cgui-poetry-source text-[0.75rem] tracking-[0.04em] text-ink-ghost opacity-0 group-hover:opacity-90 group-focus-visible:opacity-90 translate-y-[2px] group-hover:translate-y-0 group-focus-visible:translate-y-0 transition-all duration-200 h-4 leading-4">
              —— {displaySource}
            </span>
          ) : null}
        </button>

        {showingRemote && !isRestricted && (
          <button
            type="button"
            data-testid="home-motd-dismiss-btn"
            disabled={dismissBusy}
            onClick={handleDismissRemote}
            className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-ghost hover:text-ink-muted bg-transparent border-0 px-2 py-0.5 rounded cursor-pointer disabled:opacity-50 transition-colors"
          >
            {dismissBusy ? '隐藏中…' : '隐藏此句'}
          </button>
        )}
      </div>
    </div>
  );
});

export default HomePoetryBar;
