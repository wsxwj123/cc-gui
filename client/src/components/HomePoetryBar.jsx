// r349 M7 / r355: 首页底部应季应时应景古诗词条（按本地自然日固定、零自动轮播、跨零点自动切换、悬停/聚焦显出处、点击换句严格防连重）。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatLocalDateKey,
  getMatchedPoetryList,
  pickDailyPoetry,
  pullNextPoetry,
} from '../data/homePoetry.js';

const DAY_CHECK_MS = 60_000;

export const HomePoetryBar = React.memo(function HomePoetryBar({
  season = 'autumn',
  tod = 'morning',
  weather = 'clear',
  hidden = false,
}) {
  const candidates = useMemo(
    () => getMatchedPoetryList(season, tod, weather),
    [season, tod, weather],
  );

  const [dateKey, setDateKey] = useState(() => formatLocalDateKey());
  const queueRef = useRef([]);
  const lastTextRef = useRef(null);

  const [current, setCurrent] = useState(() => {
    const daily = pickDailyPoetry(candidates, dateKey);
    lastTextRef.current = daily?.text || null;
    return daily;
  });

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
    const next = pullNextPoetry(queueRef.current, candidates, lastTextRef.current);
    if (!next.item) return;
    queueRef.current = next.queue;
    lastTextRef.current = next.item.text;
    setCurrent(next.item);
  }, [candidates]);

  if (hidden || !current) return null;

  return (
    <div className="w-full flex flex-col items-center justify-end pt-6 pb-2 shrink-0">
      <button
        type="button"
        data-testid="home-poetry-bar"
        onClick={advance}
        title="悬停查看出处，点击切换下一句"
        className="cgui-poetry-widget group appearance-none border-0 bg-transparent cursor-pointer inline-flex flex-col items-center gap-1 px-3 py-1.5 rounded-xl text-center text-ink-faint hover:text-ink-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/40 transition-colors"
      >
        <span className="cgui-poetry-line text-[0.78125rem] tracking-[0.06em] leading-relaxed transition-colors duration-200">
          {current.text}
        </span>
        <span className="cgui-poetry-source text-[0.75rem] tracking-[0.04em] text-ink-ghost opacity-0 group-hover:opacity-90 group-focus-visible:opacity-90 translate-y-[2px] group-hover:translate-y-0 group-focus-visible:translate-y-0 transition-all duration-200 h-4 leading-4">
          —— {current.source}
        </span>
      </button>
    </div>
  );
});

export default HomePoetryBar;
