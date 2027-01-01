import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useStore } from '../stores/sessionStore.js';
import {
  buildLayeredScrubberItems,
  resolveLayeredLayoutConfig,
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
// · 保持 role="slider" + 键盘上下键步进 + scope 补加载更早入口 + data-cgui-resizing 期间暂停；
//   scrubber-scope 按钮与悬停浮卡与 role="slider" 保持同级，杜绝 ARIA 嵌套交互控件。

const SHOW_DELAY = 90;
const SWITCH_DELAY = 45;
const HIDE_DELAY = 220;
const SCROLL_ANIM_DURATION_MS = 320;
const SCROLL_ANIM_LOCK_TAIL_MS = 160;
const SCROLL_ANIM_END_GRACE_MS = 80;

function escapeCssAttrValue(value) {
  const str = String(value ?? '');
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str);
  return str.replace(/["\\]/g, '\\$&');
}

function findTurnNode(el, uuid) {
  if (!el || !uuid) return null;
  return el.querySelector(`[data-turn-uuid="${escapeCssAttrValue(uuid)}"]`);
}

function bandEdgeOpacity(item, isHovered) {
  if (isHovered) return 1;
  const total = item.sideTotal || 1;
  if (total <= 1) return 0.72;
  // 顶部最靠外（sidePos = 0）最淡，越靠圆点区越实；底部镜像相反。
  const distFromOuter = item.side === 'top' ? item.sidePos : (total - 1 - item.sidePos);
  const t = distFromOuter / (total - 1);
  return 0.36 + t * 0.44;
}

export default function TurnScrubber({
  containerRef,
  turns,
  onNavigate,
  onJumpToTurn,
  scope = null,
  jumpingUuid = null,
  totalTurnCount = null,
  liveStreaming = false,
  liveReading = false,
}) {
  const rootRef = useRef(null);
  // r388: 流式跟底期间由宿主统一驱动，暂停滚动触发的刻度测量（避免每帧读 scrollHeight/clientHeight 触发布局）。
  const liveStreamingRef = useRef(liveStreaming);
  liveStreamingRef.current = liveStreaming;
  const liveReadingRef = useRef(liveReading);
  liveReadingRef.current = liveReading;
  const boxRef = useRef(null);
  const cardRef = useRef(null);
  const chatMode = useStore((s) => s.chatMode);
  const uiDensity = useStore((s) => s.uiDensity);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  // 预建 uuid → index 查找表，避免滚动 rAF 回调里每帧重复构建 Map。
  const turnIndexByUuid = useMemo(() => {
    const map = new Map();
    for (let i = 0; i < turns.length; i += 1) {
      if (turns[i]?.uuid) map.set(turns[i].uuid, i);
    }
    return map;
  }, [turns]);
  const turnIndexByUuidRef = useRef(turnIndexByUuid);
  turnIndexByUuidRef.current = turnIndexByUuid;

  const [box, setBox] = useState(null); // { top, height, paneWidth } 相对 offsetParent（布局 px）
  const [focusIndex, setFocusIndex] = useState(() => Math.max(0, turns.length - 1));
  const focusUuidRef = useRef(turns[turns.length - 1]?.uuid || null);
  const [hovered, setHovered] = useState(null); // { kind: 'dot', index, anchorY } | { kind: 'band', key, startIndex, endIndex, anchorY }
  const hoveredRef = useRef(null);
  hoveredRef.current = hovered;
  const [cardHeight, setCardHeight] = useState(0);
  const [olderLoading, setOlderLoading] = useState(false);
  const [localJumpingUuid, setLocalJumpingUuid] = useState(null);

  const showTimerRef = useRef(0);
  const hideTimerRef = useRef(0);
  const scrollFrameRef = useRef(0);
  const scrollAnimRef = useRef(0);
  const mountPollRef = useRef(0);
  const programmaticLockUntilRef = useRef(0);
  const jumpGenRef = useRef(0);
  const highlightTimerRef = useRef(0);
  const highlightedElRef = useRef(null);

  const clearHighlight = useCallback(() => {
    clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = 0;
    if (highlightedElRef.current) {
      highlightedElRef.current.classList.remove('ring-2', 'ring-accent/60', 'rounded-lg', 'transition-shadow');
      highlightedElRef.current = null;
    }
  }, []);

  const applyJumpHighlight = useCallback((node) => {
    if (!node || !node.isConnected) return;
    clearHighlight();
    node.classList.add('ring-2', 'ring-accent/60', 'rounded-lg', 'transition-shadow');
    highlightedElRef.current = node;
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = 0;
      if (highlightedElRef.current === node) {
        node.classList.remove('ring-2', 'ring-accent/60', 'rounded-lg', 'transition-shadow');
        highlightedElRef.current = null;
      }
    }, 1400);
  }, [clearHighlight]);

  const clearTransientState = useCallback(() => {
    jumpGenRef.current += 1;
    clearTimeout(showTimerRef.current);
    showTimerRef.current = 0;
    clearTimeout(hideTimerRef.current);
    hideTimerRef.current = 0;
    cancelAnimationFrame(scrollFrameRef.current);
    scrollFrameRef.current = 0;
    cancelAnimationFrame(scrollAnimRef.current);
    scrollAnimRef.current = 0;
    cancelAnimationFrame(mountPollRef.current);
    mountPollRef.current = 0;
    programmaticLockUntilRef.current = 0;
    clearHighlight();
    setLocalJumpingUuid(null);
    setHovered(null);
  }, [clearHighlight]);

  const isProgrammaticScrollActive = () => (
    scrollAnimRef.current !== 0
    || mountPollRef.current !== 0
    || performance.now() < programmaticLockUntilRef.current
  );

  const firstUuid = turns[0]?.uuid || '';
  const lastUuid = turns[turns.length - 1]?.uuid || '';
  const prevEdgesRef = useRef({ firstUuid, lastUuid, len: turns.length });
  const hasMultipleTurns = turns.length >= 2;

  // 会话切换 / 回合归零或不足 2 轮 / 顶部补加载更早回合时保持 focusIndex 合法并清理在途异步状态。
  useEffect(() => {
    const prev = prevEdgesRef.current;
    prevEdgesRef.current = { firstUuid, lastUuid, len: turns.length };
    if (turns.length < 2) {
      clearTransientState();
      focusUuidRef.current = turns[0]?.uuid || null;
      setFocusIndex(0);
      return;
    }
    const targetUuid = focusUuidRef.current;
    const isSessionReset = prev.firstUuid !== firstUuid && prev.lastUuid !== lastUuid;
    if (isSessionReset) {
      clearTransientState();
      const next = turns.length - 1;
      focusUuidRef.current = turns[next]?.uuid || null;
      setFocusIndex(next);
      return;
    }
    if (targetUuid) {
      const relocated = turnIndexByUuidRef.current.get(targetUuid);
      if (relocated != null) {
        setFocusIndex((cur) => (cur === relocated ? cur : relocated));
        return;
      }
    }
    setFocusIndex((cur) => {
      const clamped = Math.max(0, Math.min(turns.length - 1, cur));
      focusUuidRef.current = turns[clamped]?.uuid || null;
      return clamped;
    });
  }, [firstUuid, lastUuid, turns.length, clearTransientState]);

  const measure = useCallback((force = false) => {
    const el = containerRef.current;
    if (!el) return;
    if (!force && liveStreamingRef.current && boxRef.current && boxRef.current.height > 0 && boxRef.current.paneWidth > 0) return;
    const base = rootRef.current?.offsetParent || el.offsetParent;
    let top = 0;
    let node = el;
    while (node && node !== base) {
      top += node.offsetTop;
      node = node.offsetParent;
    }
    const height = el.offsetHeight;
    const paneWidth = Math.round(base?.clientWidth || el.clientWidth || 0);
    if (height > 0 && paneWidth > 0) boxRef.current = { top, height, paneWidth };
    setBox((prev) => (prev && prev.top === top && prev.height === height && prev.paneWidth === paneWidth)
      ? prev : { top, height, paneWidth });
  }, [containerRef]);

  // turns 从 1 轮增至 2 轮时首次挂载 rootRef，重新以真实 offsetParent 测量 box.top 与 paneWidth。
  useLayoutEffect(() => {
    if (hasMultipleTurns) measure();
  }, [measure, hasMultipleTurns]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    let rafId = 0;
    const onObs = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
        measure(true);
      });
    };
    const onResizeEnd = () => measure(true);
    const ro = new ResizeObserver(onObs);
    ro.observe(el);
    window.addEventListener('resize', onObs);
    window.addEventListener('cgui:resize-end', onResizeEnd);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener('resize', onObs);
      window.removeEventListener('cgui:resize-end', onResizeEnd);
    };
  }, [containerRef, measure]);

  // 视口滚动自动追踪当前所在用户回合（rAF 节流；窗口宽度拖拽与程序化跳转期暂停）。
  const syncFocusFromScroll = useCallback(() => {
    const el = containerRef.current;
    const list = turnsRef.current;
    if (!el || list.length === 0) return;
    if (liveStreamingRef.current && !liveReadingRef.current) {
      const last = list.length - 1;
      focusUuidRef.current = list[last]?.uuid || null;
      setFocusIndex((cur) => (cur === last ? cur : last));
      return;
    }
    if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
    if (isProgrammaticScrollActive()) return;

    const nearBottom = el.scrollHeight - (el.scrollTop + el.clientHeight) <= 24;
    if (nearBottom) {
      const last = list.length - 1;
      focusUuidRef.current = list[last]?.uuid || null;
      setFocusIndex((cur) => (cur === last ? cur : last));
      return;
    }

    const indexByUuid = turnIndexByUuidRef.current;
    const nodes = el.querySelectorAll('[data-turn-uuid][data-turn-role="user"]');
    const refY = el.scrollTop + Math.min(el.clientHeight * 0.15, 64);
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
      if (isProgrammaticScrollActive()) return;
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

  // r349 M6: 切换纯聊天模式或空间呼吸密度后下一帧重算刻度轨道与视口焦点，消除位置漂移。
  // r388: 流式期间暂停测量；流式收尾(liveStreaming true→false)后补一次重测与当前回合焦点同步。
  useEffect(() => {
    if (!hasMultipleTurns || liveStreaming) return undefined;
    const raf = requestAnimationFrame(() => {
      measure();
      syncFocusFromScroll();
    });
    return () => cancelAnimationFrame(raf);
  }, [chatMode, uiDensity, hasMultipleTurns, liveStreaming, measure, syncFocusFromScroll]);

  useEffect(() => {
    if (!hasMultipleTurns || !liveReading) return undefined;
    const raf = requestAnimationFrame(() => {
      syncFocusFromScroll();
    });
    return () => cancelAnimationFrame(raf);
  }, [hasMultipleTurns, liveReading, syncFocusFromScroll]);

  // 卸载统一清理所有在途定时器、rAF 与锁。
  useEffect(() => () => clearTransientState(), [clearTransientState]);

  // 浮卡渲染后读取真实高度用于精准上下边界夹紧。
  useLayoutEffect(() => {
    if (!hovered || !cardRef.current) {
      setCardHeight(0);
      return;
    }
    setCardHeight(cardRef.current.offsetHeight || 0);
  }, [hovered]);

  // 平滑滚动到目标回合。保持 onNavigate?.() 严格早于 requestAnimationFrame(step) 启动。
  const scrollToTurn = (uuid, { highlight = false, expectedGen = null } = {}) => {
    if (expectedGen !== null && jumpGenRef.current !== expectedGen) return;
    const el = containerRef.current;
    const node = findTurnNode(el, uuid);
    if (!el || !node) {
      programmaticLockUntilRef.current = 0;
      return;
    }
    cancelAnimationFrame(scrollAnimRef.current);
    scrollAnimRef.current = 0;
    const start = el.scrollTop;
    const initialTarget = Math.max(0, node.offsetTop - 8);
    onNavigate?.();
    if (highlight) applyJumpHighlight(node);
    if (Math.abs(initialTarget - start) < 2) {
      programmaticLockUntilRef.current = 0;
      return;
    }
    const dur = SCROLL_ANIM_DURATION_MS;
    programmaticLockUntilRef.current = performance.now() + dur + SCROLL_ANIM_LOCK_TAIL_MS;
    let t0 = null;
    const ease = (p) => 1 - Math.pow(1 - p, 3);
    const step = (ts) => {
      if ((expectedGen !== null && jumpGenRef.current !== expectedGen) || !node.isConnected || !el.isConnected) {
        scrollAnimRef.current = 0;
        programmaticLockUntilRef.current = 0;
        return;
      }
      if (t0 == null) t0 = ts;
      const p = Math.min(1, (ts - t0) / dur);
      const liveTarget = Math.max(0, node.offsetTop - 8);
      el.scrollTop = start + (liveTarget - start) * ease(p);
      if (p < 1) {
        scrollAnimRef.current = requestAnimationFrame(step);
      } else {
        scrollAnimRef.current = 0;
        programmaticLockUntilRef.current = performance.now() + SCROLL_ANIM_END_GRACE_MS;
      }
    };
    scrollAnimRef.current = requestAnimationFrame(step);
  };

  // 跳转到指定回合索引：立刻切换 focusIndex（触发分层窗口即时展开）并滚动至该回合；
  // 支持 onJumpToTurn 返回 Promise（跨页 untilUuid/anchorUuid/退尾接力），新点击或切会话自动取消旧跳转。
  const jumpToIndex = (idx) => {
    const list = turnsRef.current;
    if (!list.length) return;
    const clamped = Math.max(0, Math.min(list.length - 1, idx));
    const target = list[clamped];
    if (!target) return;

    const myGen = jumpGenRef.current + 1;
    jumpGenRef.current = myGen;
    cancelAnimationFrame(mountPollRef.current);
    mountPollRef.current = 0;
    cancelAnimationFrame(scrollAnimRef.current);
    scrollAnimRef.current = 0;

    const waitAndScroll = (maxTries, highlight) => {
      let tries = 0;
      const tryScroll = () => {
        if (jumpGenRef.current !== myGen) {
          mountPollRef.current = 0;
          return;
        }
        if (findTurnNode(containerRef.current, target.uuid)) {
          mountPollRef.current = 0;
          scrollToTurn(target.uuid, { highlight, expectedGen: myGen });
          return;
        }
        if (tries < maxTries) {
          tries += 1;
          mountPollRef.current = requestAnimationFrame(tryScroll);
        } else {
          mountPollRef.current = 0;
          programmaticLockUntilRef.current = 0;
        }
      };
      mountPollRef.current = requestAnimationFrame(tryScroll);
    };

    const jumpRes = onJumpToTurn ? onJumpToTurn(target.uuid, target) : false;
    if (jumpRes && typeof jumpRes.then === 'function') {
      setLocalJumpingUuid(target.uuid);
      // 跨页异步加载期间保留当前视口焦点布局，避免近焦点圆点在数据落地前就移位导致用户改点其他圆点错位
      programmaticLockUntilRef.current = performance.now() + 15_000;
      Promise.resolve(jumpRes)
        .then((outcome) => {
          if (jumpGenRef.current !== myGen) return;
          setLocalJumpingUuid(null);
          if (outcome === false || (outcome && outcome.ok === false)) {
            programmaticLockUntilRef.current = 0;
            return;
          }
          focusUuidRef.current = target.uuid;
          setFocusIndex(clamped);
          programmaticLockUntilRef.current = performance.now() + SCROLL_ANIM_DURATION_MS + SCROLL_ANIM_LOCK_TAIL_MS;
          waitAndScroll(36, true);
        })
        .catch(() => {
          if (jumpGenRef.current !== myGen) return;
          setLocalJumpingUuid(null);
          programmaticLockUntilRef.current = 0;
        });
      return;
    }

    focusUuidRef.current = target.uuid;
    setFocusIndex(clamped);
    programmaticLockUntilRef.current = performance.now() + SCROLL_ANIM_DURATION_MS + SCROLL_ANIM_LOCK_TAIL_MS;
    setLocalJumpingUuid(null);
    if (!jumpRes) {
      scrollToTurn(target.uuid, { highlight: true, expectedGen: myGen });
      return;
    }
    waitAndScroll(20, true);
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
    showTimerRef.current = 0;
    clearTimeout(hideTimerRef.current);
    hideTimerRef.current = 0;
  };

  const scheduleHover = (nextHover) => {
    clearTimeout(hideTimerRef.current);
    hideTimerRef.current = 0;
    clearTimeout(showTimerRef.current);
    showTimerRef.current = 0;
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
      showTimerRef.current = 0;
      setHovered(nextHover);
    }, delay);
  };

  const scheduleHide = () => {
    clearTimeout(showTimerRef.current);
    showTimerRef.current = 0;
    clearTimeout(hideTimerRef.current);
    hideTimerRef.current = 0;
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = 0;
      setHovered(null);
    }, HIDE_DELAY);
  };

  const safeFocus = Math.max(0, Math.min(Math.max(0, turns.length - 1), focusIndex));

  const layoutConfig = useMemo(
    () => resolveLayeredLayoutConfig(box?.height || 600),
    [box?.height],
  );

  const layered = useMemo(
    () => buildLayeredScrubberItems({
      total: turns.length,
      focusIndex: safeFocus,
      shortThreshold: layoutConfig.shortThreshold,
      nearRadius: layoutConfig.nearRadius,
      maxBandsPerSide: layoutConfig.maxBandsPerSide,
    }),
    [turns.length, safeFocus, layoutConfig.shortThreshold, layoutConfig.nearRadius, layoutConfig.maxBandsPerSide],
  );

  // 键盘步进（role=slider）：仅响应 slider 自身焦点事件，防止内部或冒泡按键误触发整会话跳转。
  const keyBar = (e) => {
    if (e.target !== e.currentTarget) return;
    if (turns.length === 0) return;
    let nextIdx = null;
    if (e.key === 'ArrowDown') nextIdx = Math.min(turns.length - 1, safeFocus + 1);
    else if (e.key === 'ArrowUp') nextIdx = Math.max(0, safeFocus - 1);
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = turns.length - 1;
    if (nextIdx == null) return;
    e.preventDefault();
    cancelHoverTimers();
    setHovered(null);
    jumpToIndex(nextIdx);
  };

  if (!box || !hasMultipleTurns) return null;

  const estimatedCardH = hovered?.kind === 'band' ? 240 : 112;
  const popoverTop = hovered
    ? clampPopoverTop(hovered.anchorY, cardHeight || estimatedCardH, box.height, 8)
    : 0;
  const groupMaxH = Math.min(320, Math.max(120, box.height - 24));
  const maxCardW = box.paneWidth > 0 ? Math.max(180, box.paneWidth - 44) : 304;
  const previewCardW = Math.min(272, maxCardW);
  const groupCardW = Math.min(304, maxCardW);
  const bandBarH = Math.min(13, Math.max(10, layoutConfig.bandSlot - 3));

  const activeJumpingUuid = jumpingUuid || localJumpingUuid || null;
  const displayTotalTurns = Number.isInteger(totalTurnCount) && totalTurnCount >= turns.length
    ? totalTurnCount
    : turns.length;
  const focusTurnNo = Number.isInteger(turns[safeFocus]?.turnIndex)
    ? turns[safeFocus].turnIndex + 1
    : (safeFocus + 1);

  return (
    <div
      ref={rootRef}
      onMouseLeave={scheduleHide}
      style={{ position: 'absolute', right: 4, top: box.top, height: box.height, width: 20, zIndex: 45 }}
      className="max-md:hidden pointer-events-none select-none"
    >
      {/* r151l 范围提示：仅在缺少全会话回合索引时显示，避免全索引模式下误导。 */}
      {scope && !scope.hasFullTurnIndex && scope.total > scope.loaded && (
        <button
          type="button"
          data-cgui="scrubber-scope"
          onClick={loadOlder}
          disabled={!scope.hasMore || olderLoading}
          style={{ position: 'absolute', right: 24, top: 0, width: 'max-content', maxWidth: Math.min(220, maxCardW) }}
          className="glass-popover pointer-events-auto rounded px-1.5 py-0.5 text-[0.75rem] leading-snug font-mono text-ink-faint whitespace-nowrap cursor-pointer hover:text-ink disabled:cursor-default"
          title={`右侧进度条只包含已加载的 ${scope.loaded}/${scope.total} 条消息（更早回合尚未加载）。${scope.hasMore ? '点此补加载一页更早消息；加载后进度条会覆盖更早的回合。' : '已达到加载上限。'}`}
        >
          进度范围 {scope.loaded}/{scope.total}{olderLoading ? ' · 加载中…' : (scope.hasMore ? ' · 加载更早' : ' · 已到上限')}
        </button>
      )}

      {/* 分层刻度轨道（role="slider" 自身不嵌套按钮与浮卡） */}
      <div
        data-cgui="turn-scrubber"
        data-testid="turn-scrubber"
        data-scrubber-jumping={activeJumpingUuid ? '1' : undefined}
        onKeyDown={keyBar}
        tabIndex={0}
        role="slider"
        aria-orientation="vertical"
        aria-label="回合导航"
        aria-valuemin={1}
        aria-valuemax={displayTotalTurns}
        aria-valuenow={focusTurnNo}
        aria-valuetext={`第 ${focusTurnNo} 回合`}
        className="w-full h-full pointer-events-auto flex flex-col items-center justify-center focus:outline-none focus-visible:ring-1 focus-visible:ring-accent/50 rounded"
      >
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
            style={{ height: layoutConfig.arrowSlot }}
            className="w-[20px] flex items-center justify-center text-ink-faint/55 hover:text-ink transition-colors cursor-pointer"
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
                    height: bandBarH,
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
          const dotTurn = turns[item.index];
          const isJumpingDot = Boolean(activeJumpingUuid && dotTurn?.uuid === activeJumpingUuid);
          const distFromHover = hovered?.kind === 'dot' ? Math.abs(hovered.index - item.index) : 99;
          const waveBoost = distFromHover <= 2 ? Math.cos((distFromHover / 2.5) * (Math.PI / 2)) * 2.4 : 0;
          const size = Number((Math.max(item.isActive || isJumpingDot ? 6 : 5, 5 + waveBoost)).toFixed(1));
          return (
            <div
              key={item.key}
              data-scrubber-kind="dot"
              data-turn-index={item.index}
              data-turn-uuid={dotTurn?.uuid || undefined}
              data-scrubber-active={item.isActive ? '1' : undefined}
              data-scrubber-loading={isJumpingDot ? '1' : undefined}
              onMouseEnter={(e) => scheduleHover({
                kind: 'dot',
                index: item.index,
                anchorY: getAnchorY(e.currentTarget),
              })}
              onClick={(e) => {
                e.stopPropagation();
                cancelHoverTimers();
                setHovered(null);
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
                  isJumpingDot
                    ? 'bg-accent opacity-100 ring-2 ring-accent/40 animate-pulse'
                    : item.isActive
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
            style={{ height: layoutConfig.arrowSlot }}
            className="w-[20px] flex items-center justify-center text-ink-faint/55 hover:text-ink transition-colors cursor-pointer"
          >
            <svg width="9" height="6" viewBox="0 0 9 6" fill="none">
              <path d="M1.25 1.5L4.5 4.75L7.75 1.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
        )}
      </div>

      {/* 双形态智能悬停浮卡：与 role="slider" 同级，外包透明右侧桥接层，确保鼠标平滑移入浮卡不消失 */}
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
            const question = String(turn.text ?? '').replace(/\s+/g, ' ').trim() || '(空消息)';
            const reply = String(turn.reply ?? '').trim();
            const globalNo = Number.isInteger(turn.turnIndex) ? (turn.turnIndex + 1) : (hovered.index + 1);
            return (
              <div
                ref={cardRef}
                data-testid="scrubber-preview-card"
                style={{ width: previewCardW, maxWidth: 'calc(var(--cgui-pane-w, var(--app-w, 100%)) - 44px)' }}
                className="glass-popover cgui-pop-surface rounded-xl px-3.5 py-2.5 text-left"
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
                <div className="mt-2 pt-1.5 border-t border-canvas-deep/50 flex items-center justify-between gap-2 text-[0.75rem] text-ink-faint font-mono tabular-nums">
                  <span className="truncate">
                    {timeStr || (scope && !scope.hasFullTurnIndex && scope.total > scope.loaded ? `已加载 ${scope.loaded}/${scope.total}` : '')}
                  </span>
                  <span className="shrink-0">{globalNo}/{displayTotalTurns}</span>
                </div>
              </div>
            );
          })()}

          {hovered.kind === 'band' && (() => {
            const start = Math.max(0, Math.min(turns.length - 1, hovered.startIndex));
            const end = Math.max(start, Math.min(turns.length - 1, hovered.endIndex));
            const headTurn = turns[start];
            const headGlobalStart = Number.isInteger(turns[start]?.turnIndex) ? turns[start].turnIndex + 1 : start + 1;
            const headGlobalEnd = Number.isInteger(turns[end]?.turnIndex) ? turns[end].turnIndex + 1 : end + 1;
            const headTitle = String(headTurn?.text ?? '').replace(/\s+/g, ' ').trim() || `第 ${headGlobalStart}–${headGlobalEnd} 回合`;
            const metaText = formatBandMeta(turns, start, end);
            const slice = turns.slice(start, end + 1);
            return (
              <div
                ref={cardRef}
                data-testid="scrubber-group-card"
                style={{ maxHeight: groupMaxH, width: groupCardW, maxWidth: 'calc(var(--cgui-pane-w, var(--app-w, 100%)) - 44px)' }}
                className="glass-popover cgui-pop-surface rounded-xl overflow-hidden flex flex-col text-left"
              >
                <div className="px-3.5 pt-2.5 pb-2 border-b border-canvas-deep/50 shrink-0">
                  <div className="text-[0.8125rem] font-medium text-ink leading-snug font-body truncate">
                    {headTitle}
                  </div>
                  <div className="mt-0.5 text-[0.75rem] text-ink-faint font-mono tabular-nums truncate">
                    {metaText}
                  </div>
                </div>
                <div className="py-1 overflow-y-auto flex-1 min-h-0">
                  {slice.map((t, offset) => {
                    const turnIdx = start + offset;
                    const globalNo = Number.isInteger(t.turnIndex) ? t.turnIndex + 1 : turnIdx + 1;
                    const tStr = formatTurnTime(t.ts) || `#${globalNo}`;
                    const label = String(t.text ?? '').replace(/\s+/g, ' ').trim() || '(空消息)';
                    return (
                      <button
                        key={t.uuid || turnIdx}
                        type="button"
                        data-testid="scrubber-group-turn"
                        data-turn-index={turnIdx}
                        data-turn-uuid={t.uuid || undefined}
                        onClick={(e) => {
                          e.stopPropagation();
                          cancelHoverTimers();
                          setHovered(null);
                          jumpToIndex(turnIdx);
                        }}
                        className="w-full px-3.5 py-1.5 flex items-center gap-2.5 text-left hover:bg-canvas-warm/80 transition-colors cursor-pointer"
                      >
                        <span className="text-[0.75rem] font-mono tabular-nums text-ink-faint shrink-0 w-[38px]">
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
