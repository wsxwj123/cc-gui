// r349 M7: 首页底部应季应时应景动态古诗词条（14s 淡入淡出自动轮播、悬停/聚焦暂停并显出处、点击换句严格防连重）。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getMatchedPoetryList, pullNextPoetry } from '../data/homePoetry.js';

const ROTATE_MS = 14_000;
const FADE_MS = 240;

function readMotionReduced() {
  if (typeof window === 'undefined') return false;
  if (document.documentElement?.dataset?.homeMotion === 'reduced') return true;
  return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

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

  const queueRef = useRef([]);
  const lastTextRef = useRef(null);
  const fadeTimerRef = useRef(0);
  const pausedRef = useRef(false);

  const [current, setCurrent] = useState(() => {
    const first = pullNextPoetry([], candidates, null);
    queueRef.current = first.queue;
    lastTextRef.current = first.item?.text || null;
    return first.item;
  });
  const [fading, setFading] = useState(false);
  const [motionReduced, setMotionReduced] = useState(readMotionReduced);

  // 监听首页动效开关与系统 prefers-reduced-motion
  useEffect(() => {
    const sync = () => setMotionReduced(readMotionReduced());
    window.addEventListener('cgui:home-motion-changed', sync);
    const mq = typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    mq?.addEventListener?.('change', sync);
    const mo = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(sync)
      : null;
    if (mo && document.documentElement) {
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-home-motion'] });
    }
    return () => {
      window.removeEventListener('cgui:home-motion-changed', sync);
      mq?.removeEventListener?.('change', sync);
      mo?.disconnect();
    };
  }, []);

  // 季节 / 时段 / 天气切换时重建洗牌队列并立即展示匹配首句
  useEffect(() => {
    clearTimeout(fadeTimerRef.current);
    setFading(false);
    const next = pullNextPoetry([], candidates, lastTextRef.current);
    queueRef.current = next.queue;
    lastTextRef.current = next.item?.text || null;
    setCurrent(next.item);
  }, [candidates]);

  const advance = useCallback((animate = true) => {
    const next = pullNextPoetry(queueRef.current, candidates, lastTextRef.current);
    if (!next.item) return;
    queueRef.current = next.queue;
    lastTextRef.current = next.item.text;
    clearTimeout(fadeTimerRef.current);
    if (!animate || readMotionReduced()) {
      setFading(false);
      setCurrent(next.item);
      return;
    }
    setFading(true);
    fadeTimerRef.current = setTimeout(() => {
      setCurrent(next.item);
      setFading(false);
    }, FADE_MS);
  }, [candidates]);

  useEffect(() => () => clearTimeout(fadeTimerRef.current), []);

  // 14s 自动轮播（减动效 / 悬停 / 聚焦 / 简洁首页 / 页面不可见时暂停）
  useEffect(() => {
    if (hidden || motionReduced) return undefined;
    const id = setInterval(() => {
      if (pausedRef.current || document.hidden || readMotionReduced()) return;
      advance(true);
    }, ROTATE_MS);
    return () => clearInterval(id);
  }, [hidden, motionReduced, advance]);

  if (hidden || !current) return null;

  return (
    <div className="w-full flex flex-col items-center justify-end pt-6 pb-2 shrink-0">
      <button
        type="button"
        data-testid="home-poetry-bar"
        onClick={() => advance(false)}
        onMouseEnter={() => { pausedRef.current = true; }}
        onMouseLeave={() => { pausedRef.current = false; }}
        onFocus={() => { pausedRef.current = true; }}
        onBlur={() => { pausedRef.current = false; }}
        title="悬停暂停并查看出处，点击切换下一句"
        className="cgui-poetry-widget group appearance-none border-0 bg-transparent cursor-pointer inline-flex flex-col items-center gap-1 px-3 py-1.5 rounded-xl text-center text-ink-faint hover:text-ink-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/40 transition-colors"
      >
        <span className={`cgui-poetry-line text-[0.78125rem] tracking-[0.06em] leading-relaxed transition-all duration-300 ${fading ? 'opacity-0 translate-y-[2px]' : 'opacity-100 translate-y-0'}`}>
          {current.text}
        </span>
        <span className="cgui-poetry-source text-[0.6875rem] tracking-[0.04em] text-ink-ghost opacity-0 group-hover:opacity-90 group-focus-visible:opacity-90 translate-y-[2px] group-hover:translate-y-0 group-focus-visible:translate-y-0 transition-all duration-200 h-4 leading-4">
          —— {current.source}
        </span>
      </button>
    </div>
  );
});

export default HomePoetryBar;
