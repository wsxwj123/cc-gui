import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from 'react';
import {
  buildLayeredScrubberItems,
  resolveBandTargetIndex,
  formatTurnTime,
  formatBandMeta,
  clampPopoverTop,
} from '../utils/turnWave.js';

// 右侧竖向分层折叠回合刻度条（Antigravity 风格）。
// · 短会话（<= 18 轮）：全部渲染为独立实心圆点，不折叠；
// · 长会话（> 18 轮）：围绕当前视口焦点展开近邻独立圆点（边界自动补足约 15 轮），
//   更远的历史/后续回合自适应聚合成竖向圆角短线条带（band），首尾柔和淡出并呈微箭头；
// · 悬停圆点：弹出单回合预览浮卡（提问标题 + 助手回复摘要 + 序号/总轮数）；
// · 悬停短线条带：弹出可移入滚动的回合组清单浮卡（时间范围 · N turns + 逐轮时间/提问，
//   支持鼠标直接移入精准点击单轮跳转）；
// · 点击短线条带本身：立刻跳转至该回合组并将其展开为独立圆点、自动收拢原焦点区；
// · 保持 role="slider" + 键盘上下键步进 + scope 补加载更早入口 + data-cgui-resizing 期间暂停。

const SHOW_DELAY = 90;
const SWITCH_DELAY = 45;
const HIDE_DELAY = 220;
const PROGRAMMATIC_SCROLL_LOCK_MS = 520;

function bandEdgeOpacity(item, isHovered) {
  if (isHovered) return 1;
  const total = item.sideTotal || 1;
  if (total <= 1) return 0.72;
  // 顶部最靠外（sidePos = 0）最淡，越靠圆点区越实；底部镜像相反。
  const distFromOuter = item.side === 'top' ? item.sidePos : (total - 1 - item.sidePos);
  const t = distFromOuter / (total - 1);
  return 0.36 + t * 0.44;
}

export default function TurnScrubber({ containerRef, turns, onNavigate, onJumpToTurn, scope = null }) {
  const rootRef = useRef(null);
  const cardRef = useRef(null);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  const [box, setBox] = useState(null); // { top, height } 相对 offsetParent（布局 px）
  const [focusIndex, setFocusIndex] = useState(() => Math.max(0, turns.length - 1));
  const focusUuidRef = useRef(turns[turns.length - 1]?.uuid || null);
  const [hovered, setHovered] = useState(null); // { kind: 'dot', index, anchorY } | { kind: 'band', key, startIndex, endIndex, anchorY }
  const hoveredRef = useRef(null);
  hoveredRef.current = hovered;
  const [cardHeight, setCardHeight] = useState(0);
  const [olderLoading, setOlderLoading] = useState(false);

  const showTimerRef = useRef(0);
  const hideTimerRef = useRef(0);
  const scrollFrameRef = useRef(0);
  const scrollAnimRef = useRef(0);
  const mountPollRef = useRef(0);
  const programmaticLockUntilRef = useRef(0);

  const firstUuid = turns[0]?.uuid || '';
  const lastUuid = turns[turns.length - 1]?.uuid || '';
  const prevEdgesRef = useRef({ firstUuid, lastUuid, len: turns.length });

  // 会话切换 / 顶部补加载更早回合 / 新回合追加时保持 focusIndex 合法且不乱跳。
  useEffect(() => {
    const prev = prevEdgesRef.current;
    prevEdgesRef.current = { firstUuid, lastUuid, len: turns.length };
    if (turns.length === 0) {
      focusUuidRef.current = null;
      setFocusIndex(0);
      setHovered(null);
      return;
    }
    const targetUuid = focusUuidRef.current;
    const isSessionReset = prev.firstUuid !== firstUuid && prev.lastUuid !== lastUuid;
    if (isSessionReset) {
      const next = turns.length - 1;
      focusUuidRef.current = turns[next]?.uuid || null;
      setFocusIndex(next);
      setHovered(null);
      return;
    }
    if (targetUuid) {
      const relocated = turns.findIndex((t) => t.uuid === targetUuid);
      if (relocated >= 0) {
        setFocusIndex((cur) => (cur === relocated ? cur : relocated));
        return;
      }
    }
    setFocusIndex((cur) => {
      const clamped = Math.max(0, Math.min(turns.length - 1, cur));
      focusUuidRef.current = turns[clamped]?.uuid || null;
      return clamped;
    });
  }, [firstUuid, lastUuid, turns.length]);

  const measure = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const base = rootRef.current?.offsetParent || el.offsetParent;
    let top = 0;
    let node = el;
    while (node && node !== base) {
      top += node.offsetTop;
      node = node.offsetParent;
    }
    setBox((prev) => (prev && prev.top === top && prev.height === el.offsetHeight)
      ? prev : { top, height: el.offsetHeight });
  }, [containerRef]);

  useLayoutEffect(() => { measure(); }, [measure]);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onObs = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      measure();
    };
    const ro = new ResizeObserver(onObs);
    ro.observe(el);
    window.addEventListener('resize', onObs);
    window.addEventListener('cgui:resize-end', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', onObs);
      window.removeEventListener('cgui:resize-end', measure);
    };
  }, [containerRef, measure]);

  // 视口滚动自动追踪当前所在用户回合（rAF 节流；窗口宽度拖拽与程序化跳转动画期间暂停）。
  const syncFocusFromScroll = useCallback(() => {
    const el = containerRef.current;
    const list = turnsRef.current;
    if (!el || list.length === 0) return;
    if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
    if (performance.now() < programmaticLockUntilRef.current) return;

    const nearBottom = el.scrollHeight - (el.scrollTop + el.clientHeight) <= 24;
    if (nearBottom) {
      const last = list.length - 1;
      focusUuidRef.current = list[last]?.uuid || null;
      setFocusIndex((cur) => (cur === last ? cur : last));
      return;
    }

    const indexByUuid = new Map();
    for (let i = 0; i < list.length; i += 1) {
      if (list[i]?.uuid) indexByUuid.set(list[i].uuid, i);
    }
    const nodes = el.querySelectorAll('[data-turn-uuid]');
    const refY = el.scrollTop + Math.min(el.clientHeight * 0.35, 180);
    let bestIdx = -1;
    let firstMountedIdx = -1;
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      const idx = indexByUuid.get(n.getAttribute('data-turn-uuid'));
      if (idx == null) continue;
      if (firstMountedIdx < 0) firstMountedIdx = idx;
      if (n.offsetTop <= refY) {
        bestIdx = idx;
      } else {
        break;
      }
    }
    const resolved = bestIdx >= 0 ? bestIdx : firstMountedIdx;
    if (resolved >= 0) {
      focusUuidRef.current = list[resolved]?.uuid || null;
      setFocusIndex((cur) => (cur === resolved ? cur : resolved));
    }
  }, [containerRef]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onScroll = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      if (performance.now() < programmaticLockUntilRef.current) return;
      if (scrollFrameRef.current) return;
      scrollFrameRef.current = requestAnimationFrame(() => {
        scrollFrameRef.current = 0;
        syncFocusFromScroll();
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    const initRaf = requestAnimationFrame(() => syncFocusFromScroll());
    return () => {
      el.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(initRaf);
      if (scrollFrameRef.current) {
        cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = 0;
      }
    };
  }, [containerRef, syncFocusFromScroll, firstUuid, lastUuid]);

  // 卸载清理所有定时器与 rAF。
  useEffect(() => () => {
    clearTimeout(showTimerRef.current);
    clearTimeout(hideTimerRef.current);
    cancelAnimationFrame(scrollFrameRef.current);
    cancelAnimationFrame(scrollAnimRef.current);
    cancelAnimationFrame(mountPollRef.current);
  }, []);

  // 浮卡渲染后读取真实高度用于精准上下边界夹紧。
  useLayoutEffect(() => {
    if (!hovered || !cardRef.current) {
      setCardHeight(0);
      return;
    }
    setCardHeight(cardRef.current.offsetHeight || 0);
  }, [hovered]);

  // 平滑滚动到目标回合。保持 onNavigate?.() 严格早于 requestAnimationFrame(step) 启动。
  const scrollToTurn = (uuid) => {
    const el = containerRef.current;
    const node = el?.querySelector(`[data-turn-uuid="${uuid}"]`);
    if (!el || !node) return;
    cancelAnimationFrame(scrollAnimRef.current);
    const start = el.scrollTop;
    const initialTarget = Math.max(0, node.offsetTop - 8);
    onNavigate?.();
    if (Math.abs(initialTarget - start) < 2) return;
    const dur = 320;
    let t0 = null;
    const ease = (p) => 1 - Math.pow(1 - p, 3);
    const step = (ts) => {
      if (t0 == null) t0 = ts;
      const p = Math.min(1, (ts - t0) / dur);
      const liveTarget = Math.max(0, node.offsetTop - 8);
      el.scrollTop = start + (liveTarget - start) * ease(p);
      if (p < 1) {
        scrollAnimRef.current = requestAnimationFrame(step);
      } else {
        scrollAnimRef.current = 0;
      }
    };
    scrollAnimRef.current = requestAnimationFrame(step);
  };

  // 跳转到指定回合索引：立刻切换 focusIndex（触发分层窗口即时展开）并滚动至该回合。
  const jumpToIndex = (idx) => {
    const list = turnsRef.current;
    if (!list.length) return;
    const clamped = Math.max(0, Math.min(list.length - 1, idx));
    const target = list[clamped];
    if (!target) return;

    focusUuidRef.current = target.uuid;
    setFocusIndex(clamped);
    programmaticLockUntilRef.current = performance.now() + PROGRAMMATIC_SCROLL_LOCK_MS;
    cancelAnimationFrame(mountPollRef.current);

    if (!onJumpToTurn || !onJumpToTurn(target.uuid)) {
      scrollToTurn(target.uuid);
      return;
    }
    let tries = 0;
    const tryScroll = () => {
      if (containerRef.current?.querySelector(`[data-turn-uuid="${target.uuid}"]`)) {
        mountPollRef.current = 0;
        scrollToTurn(target.uuid);
        return;
      }
      if (tries < 20) {
        tries += 1;
        mountPollRef.current = requestAnimationFrame(tryScroll);
      } else {
        mountPollRef.current = 0;
      }
    };
    mountPollRef.current = requestAnimationFrame(tryScroll);
  };

  const loadOlder = async (e) => {
    e?.stopPropagation?.();
    if (olderLoading || !scope?.hasMore || typeof scope.onLoadOlder !== 'function') return;
    setOlderLoading(true);
    try { await scope.onLoadOlder(); } catch { /* 失败保持原范围，按钮恢复可点 */ } finally { setOlderLoading(false); }
  };

  const getAnchorY = (el) => {
    const root = rootRef.current;
    if (!el || !root) return (box?.height || 0) / 2;
    let y = el.offsetHeight / 2;
    let node = el;
    while (node && node !== root) {
      y += node.offsetTop;
      node = node.offsetParent;
    }
    return y;
  };

  const cancelHoverTimers = () => {
    clearTimeout(showTimerRef.current);
    clearTimeout(hideTimerRef.current);
  };

  const scheduleHover = (nextHover) => {
    clearTimeout(hideTimerRef.current);
    clearTimeout(showTimerRef.current);
    const cur = hoveredRef.current;
    const sameTarget = cur && cur.kind === nextHover.kind && (
      nextHover.kind === 'dot' ? cur.index === nextHover.index : cur.key === nextHover.key
    );
    if (sameTarget) {
      setHovered(nextHover);
      return;
    }
    const delay = cur ? SWITCH_DELAY : SHOW_DELAY;
    showTimerRef.current = setTimeout(() => {
      setHovered(nextHover);
    }, delay);
  };

  const scheduleHide = () => {
    clearTimeout(showTimerRef.current);
    clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      setHovered(null);
    }, HIDE_DELAY);
  };

  const safeFocus = Math.max(0, Math.min(Math.max(0, turns.length - 1), focusIndex));

  // 容器极矮时适度收敛窗口半径与单侧条带上限，避免溢出。
  const layoutConfig = useMemo(() => {
    const h = box?.height || 600;
    if (h < 260) return { nearRadius: 4, maxBandsPerSide: 3, dotSlot: 9, bandSlot: 16 };
    if (h < 340) return { nearRadius: 5, maxBandsPerSide: 4, dotSlot: 10, bandSlot: 17 };
    return { nearRadius: 7, maxBandsPerSide: 6, dotSlot: 11, bandSlot: 18 };
  }, [box?.height]);

  const layered = useMemo(
    () => buildLayeredScrubberItems({
      total: turns.length,
      focusIndex: safeFocus,
      nearRadius: layoutConfig.nearRadius,
      maxBandsPerSide: layoutConfig.maxBandsPerSide,
    }),
    [turns.length, safeFocus, layoutConfig.nearRadius, layoutConfig.maxBandsPerSide],
  );

  // 键盘步进（role=slider）：ArrowUp / ArrowDown / Home / End。
  const keyBar = (e) => {
    if (turns.length === 0) return;
    let nextIdx = null;
    if (e.key === 'ArrowDown') nextIdx = Math.min(turns.length - 1, safeFocus + 1);
    else if (e.key === 'ArrowUp') nextIdx = Math.max(0, safeFocus - 1);
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = turns.length - 1;
    if (nextIdx == null) return;
    e.preventDefault();
    jumpToIndex(nextIdx);
  };

  if (!box || turns.length < 2) return null;

  const estimatedCardH = hovered?.kind === 'band' ? 240 : 112;
  const popoverTop = hovered
    ? clampPopoverTop(hovered.anchorY, cardHeight || estimatedCardH, box.height, 8)
    : 0;
  const groupMaxH = Math.min(320, Math.max(168, box.height - 24));

  return (
    <div
      data-cgui="turn-scrubber"
      data-testid="turn-scrubber"
      ref={rootRef}
      onMouseLeave={scheduleHide}
      onKeyDown={keyBar}
      tabIndex={0}
      role="slider"
      aria-orientation="vertical"
      aria-label="回合导航"
      aria-valuemin={1}
      aria-valuemax={turns.length}
      aria-valuenow={safeFocus + 1}
      aria-valuetext={`第 ${safeFocus + 1} 回合`}
      style={{ position: 'absolute', right: 4, top: box.top, height: box.height, width: 22, zIndex: 45 }}
      className="max-md:hidden pointer-events-auto select-none flex flex-col items-center justify-center focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/50 rounded"
    >
      {/* r151l 范围提示：已加载窗口与磁盘总量不一致时显示，点此补加载更早消息。 */}
      {scope && scope.total > scope.loaded && (
        <button
          type="button"
          data-cgui="scrubber-scope"
          onClick={loadOlder}
          disabled={!scope.hasMore || olderLoading}
          style={{ position: 'absolute', right: 26, top: 0, width: 'max-content', maxWidth: 220 }}
          className="glass-popover rounded px-1.5 py-0.5 text-[0.6875rem] leading-snug font-mono text-ink-faint whitespace-nowrap cursor-pointer hover:text-ink disabled:cursor-default"
          title={`右侧进度条只包含已加载的 ${scope.loaded}/${scope.total} 条消息（更早回合尚未加载）。${scope.hasMore ? '点此补加载一页更早消息；加载后进度条会覆盖更早的回合。' : '已达到加载上限。'}`}
        >
          进度范围 {scope.loaded}/{scope.total}{olderLoading ? ' · 加载中…' : (scope.hasMore ? ' · 加载更早' : ' · 已到上限')}
        </button>
      )}

      {/* 顶部远端折叠柔和微箭头 */}
      {layered.hasTopFold && (
        <div
          aria-hidden="true"
          data-scrubber-arrow="up"
          onClick={(e) => {
            e.stopPropagation();
            cancelHoverTimers();
            setHovered(null);
            jumpToIndex(0);
          }}
          className="w-[20px] h-[14px] flex items-center justify-center text-ink-faint/55 hover:text-ink transition-colors cursor-pointer"
        >
          <svg width="9" height="6" viewBox="0 0 9 6" fill="none">
            <path d="M1.25 4.5L4.5 1.25L7.75 4.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
      )}

      {/* 分层刻度节点列表：远端短线条带 + 近焦点圆点 */}
      {layered.items.map((item) => {
        if (item.kind === 'band') {
          const isHov = hovered?.kind === 'band' && hovered.key === item.key;
          return (
            <div
              key={item.key}
              data-scrubber-kind="band"
              data-band-start={item.startIndex}
              data-band-end={item.endIndex}
              data-band-count={item.count}
              onMouseEnter={(e) => scheduleHover({
                kind: 'band',
                key: item.key,
                startIndex: item.startIndex,
                endIndex: item.endIndex,
                anchorY: getAnchorY(e.currentTarget),
              })}
              onClick={(e) => {
                e.stopPropagation();
                cancelHoverTimers();
                setHovered(null);
                jumpToIndex(resolveBandTargetIndex(item, turns.length));
              }}
              style={{ height: layoutConfig.bandSlot }}
              className="w-[20px] flex items-center justify-center cursor-pointer group"
            >
              <span
                style={{
                  width: 4,
                  height: 14,
                  borderRadius: 999,
                  opacity: bandEdgeOpacity(item, isHov),
                  transform: isHov ? 'scaleY(1.08)' : 'scaleY(1)',
                }}
                className={`block transition-[background-color,opacity,transform] duration-150 ease-out ${
                  isHov ? 'bg-ink/85' : 'bg-ink-faint/60 group-hover:bg-ink/75'
                }`}
              />
            </div>
          );
        }

        const isHov = hovered?.kind === 'dot' && hovered.index === item.index;
        const size = item.isActive ? 6 : (isHov ? 6.5 : 5);
        return (
          <div
            key={item.key}
            data-scrubber-kind="dot"
            data-turn-index={item.index}
            data-scrubber-active={item.isActive ? '1' : undefined}
            onMouseEnter={(e) => scheduleHover({
              kind: 'dot',
              index: item.index,
              anchorY: getAnchorY(e.currentTarget),
            })}
            onClick={(e) => {
              e.stopPropagation();
              cancelHoverTimers();
              jumpToIndex(item.index);
            }}
            style={{ height: layoutConfig.dotSlot }}
            className="w-[20px] flex items-center justify-center cursor-pointer group"
          >
            <span
              style={{
                width: size,
                height: size,
                borderRadius: 999,
              }}
              className={`block transition-[width,height,background-color,opacity,box-shadow] duration-150 ease-out ${
                item.isActive
                  ? 'bg-ink opacity-100 ring-2 ring-ink/15'
                  : (isHov
                    ? 'bg-ink/80 opacity-100'
                    : 'bg-ink-faint/45 opacity-85 group-hover:bg-ink/70')
              }`}
            />
          </div>
        );
      })}

      {/* 底部远端折叠柔和微箭头 */}
      {layered.hasBottomFold && (
        <div
          aria-hidden="true"
          data-scrubber-arrow="down"
          onClick={(e) => {
            e.stopPropagation();
            cancelHoverTimers();
            setHovered(null);
            jumpToIndex(turns.length - 1);
          }}
          className="w-[20px] h-[14px] flex items-center justify-center text-ink-faint/55 hover:text-ink transition-colors cursor-pointer"
        >
          <svg width="9" height="6" viewBox="0 0 9 6" fill="none">
            <path d="M1.25 1.5L4.5 4.75L7.75 1.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
      )}

      {/* 双形态智能悬停浮卡：外包透明右侧桥接层，确保鼠标从刻度条平稳移入浮卡内部而不消失 */}
      {hovered && (
        <div
          onMouseEnter={cancelHoverTimers}
          onMouseLeave={scheduleHide}
          style={{ position: 'absolute', top: popoverTop, right: '100%', paddingRight: 10, zIndex: 50 }}
          className="pointer-events-auto"
        >
          {hovered.kind === 'dot' && turns[hovered.index] && (() => {
            const turn = turns[hovered.index];
            const timeStr = formatTurnTime(turn.ts);
            const question = (turn.text || '(空消息)').replace(/\s+/g, ' ').trim();
            const reply = (turn.reply || '').trim();
            return (
              <div
                ref={cardRef}
                data-testid="scrubber-preview-card"
                className="glass-popover cgui-pop-surface rounded-xl px-3.5 py-2.5 w-[272px] max-w-[min(280px,calc(100vw-4rem))] text-left"
              >
                <div
                  className="text-[0.8125rem] font-medium text-ink leading-snug font-body break-words"
                  style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
                >
                  {question.slice(0, 200)}
                </div>
                {reply && (
                  <div
                    className="mt-1.5 text-[0.75rem] text-ink-muted leading-relaxed font-body break-words"
                    style={{ display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
                  >
                    {reply}
                  </div>
                )}
                <div className="mt-2 pt-1.5 border-t border-canvas-deep/50 flex items-center justify-between gap-2 text-[0.6875rem] text-ink-faint font-mono tabular-nums">
                  <span className="truncate">
                    {timeStr || (scope && scope.total > scope.loaded ? `已加载 ${scope.loaded}/${scope.total}` : '')}
                  </span>
                  <span className="shrink-0">{hovered.index + 1}/{turns.length}</span>
                </div>
              </div>
            );
          })()}

          {hovered.kind === 'band' && (() => {
            const start = Math.max(0, Math.min(turns.length - 1, hovered.startIndex));
            const end = Math.max(start, Math.min(turns.length - 1, hovered.endIndex));
            const headTurn = turns[start];
            const headTitle = ((headTurn?.text || '').replace(/\s+/g, ' ').trim()) || `第 ${start + 1}–${end + 1} 回合`;
            const metaText = formatBandMeta(turns, start, end);
            const slice = turns.slice(start, end + 1);
            return (
              <div
                ref={cardRef}
                data-testid="scrubber-group-card"
                style={{ maxHeight: groupMaxH }}
                className="glass-popover cgui-pop-surface rounded-xl w-[304px] max-w-[min(320px,calc(100vw-4rem))] overflow-hidden flex flex-col text-left"
              >
                <div className="px-3.5 pt-2.5 pb-2 border-b border-canvas-deep/50 shrink-0">
                  <div className="text-[0.8125rem] font-medium text-ink leading-snug font-body truncate">
                    {headTitle}
                  </div>
                  <div className="mt-0.5 text-[0.6875rem] text-ink-faint font-mono tabular-nums truncate">
                    {metaText}
                  </div>
                </div>
                <div className="py-1 overflow-y-auto flex-1 min-h-0">
                  {slice.map((t, offset) => {
                    const turnIdx = start + offset;
                    const tStr = formatTurnTime(t.ts) || `#${turnIdx + 1}`;
                    const label = ((t.text || '(空消息)').replace(/\s+/g, ' ').trim());
                    return (
                      <button
                        key={t.uuid || turnIdx}
                        type="button"
                        data-testid="scrubber-group-turn"
                        data-turn-index={turnIdx}
                        onClick={(e) => {
                          e.stopPropagation();
                          cancelHoverTimers();
                          setHovered(null);
                          jumpToIndex(turnIdx);
                        }}
                        className="w-full px-3.5 py-1.5 flex items-center gap-2.5 text-left hover:bg-canvas-warm/80 transition-colors cursor-pointer"
                      >
                        <span className="text-[0.6875rem] font-mono tabular-nums text-ink-faint shrink-0 w-[38px]">
                          {tStr}
                        </span>
                        <span className="text-[0.75rem] text-ink font-body truncate flex-1 min-w-0">
                          {label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
}
