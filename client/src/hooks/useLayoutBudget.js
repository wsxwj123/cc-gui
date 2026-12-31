import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { beginResizeSession } from '../utils/resizeGuard.js';
import { getLayoutDim, setLayoutDim } from '../utils/layoutDims.js';
import { showDragBadge, hideDragBadge } from './useBoundaryDrag.js';
import { useStore } from '../stores/sessionStore.js';
import {
  MIN_PANEL_WIDTH,
  MAX_PANEL_WIDTH,
  DEFAULT_RIGHT_PANEL_WIDTH,
  MIN_COMFORTABLE_PANE_PX,
  MIN_OVERLAY_W,
  OVERLAY_GUTTER_PX,
  computeLayoutBudget,
  clampPanelWidth,
  readUnifiedRightPanelWidth,
  writeUnifiedRightPanelWidth,
} from '../utils/layoutBudget.js';

function sameBudget(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.expanded !== b.expanded
    || a.rightOverlay !== b.rightOverlay
    || a.foldedTabs !== b.foldedTabs
    || a.maxVisiblePanes !== b.maxVisiblePanes
    || a.rightRenderWidth !== b.rightRenderWidth
  ) {
    return false;
  }
  const av = a.visiblePaneIndices;
  const bv = b.visiblePaneIndices;
  if (av.length !== bv.length) return false;
  for (let i = 0; i < av.length; i += 1) {
    if (av[i] !== bv[i]) return false;
  }
  return true;
}

/**
 * r275 / r286: 窄窗无损退让、扩大主区互斥与全局统一右侧面板宽 Hook。
 * - ResizeObserver 严格挂载在 SplitMain 与 RightPanel 的共同父容器 stageRef 上，
 *   切断停靠/浮动切换反向影响观察宽的震荡闭环；
 * - 回调内执行 width<=0 || height<=0 早退 + requestAnimationFrame 合帧 + 输出浅比较防无谓 setState；
 * - 13 个右侧面板共用单一 rightWidth，拖动期间直写 DOM，pointerup/mouseup 才落盘 localStorage。
 */
export function useLayoutBudget({
  stageRef,
  rightShellRef = null,
  enabled = true,
  rightOpen = false,
  rightPanelId = null,
  panelExpandedToMain = false,
  paneCount = 1,
  activeTabIndex = 0,
  recentPaneOrder = [],
}) {
  const [rightWidth, setRightWidth] = useState(() => {
    const v1 = getLayoutDim('rightW', null);
    if (Number.isFinite(v1)) return clampPanelWidth(v1, DEFAULT_RIGHT_PANEL_WIDTH);
    return readUnifiedRightPanelWidth();
  });
  const rightWidthRef = useRef(rightWidth);
  rightWidthRef.current = rightWidth;

  const rightPanelIdRef = useRef(rightPanelId);
  rightPanelIdRef.current = rightPanelId;
  // r388: 聚焦窗格/窗格数变化由本 hook 内部订阅 store，仅在预算结果确实变化时更新，避免 MainLayout 整树重渲。
  const recentPaneOrderRef = useRef(Array.isArray(recentPaneOrder) && recentPaneOrder.length ? recentPaneOrder : [activeTabIndex || 0]);
  const budgetInputsRef = useRef({});

  const [stageWidth, setStageWidth] = useState(0);
  const stageWidthRef = useRef(stageWidth);
  stageWidthRef.current = stageWidth;

  useLayoutEffect(() => {
    if (!enabled) {
      setStageWidth((prev) => (prev === 0 ? prev : 0));
      return undefined;
    }
    const el = stageRef?.current;
    if (!el) return undefined;

    let raf = 0;
    const syncWidth = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w <= 0 || h <= 0) return;
      const rounded = Math.round(w);
      setStageWidth((prev) => (prev === rounded ? prev : rounded));
    };

    syncWidth();

    if (typeof ResizeObserver === 'undefined') {
      const onResize = () => {
        if (raf) cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => {
          raf = 0;
          syncWidth();
        });
      };
      window.addEventListener('resize', onResize);
      return () => {
        if (raf) cancelAnimationFrame(raf);
        window.removeEventListener('resize', onResize);
      };
    }

    const ro = new ResizeObserver((entries) => {
      // r276: 面板拖拽期间暂停 ResizeObserver 触发 React 重渲染，松手后由 cgui:resize-end 一次同步。
      if (document.documentElement.hasAttribute('data-cgui-resizing')) return;
      const entry = entries[0];
      const w = entry?.contentRect?.width ?? el.clientWidth;
      const h = entry?.contentRect?.height ?? el.clientHeight;
      if (w <= 0 || h <= 0) return;
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (!document.documentElement.hasAttribute('data-cgui-resizing')) syncWidth();
      });
    });
    const onResizeEnd = () => syncWidth();
    ro.observe(el);
    window.addEventListener('cgui:resize-end', onResizeEnd);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', onResizeEnd);
    };
  }, [stageRef, enabled]);

  const [budget, setBudget] = useState(() => computeLayoutBudget({
    stageWidth: 0,
    rightOpen,
    rightPanelId,
    rightWidth,
    panelExpandedToMain,
    paneCount,
    activeTabIndex,
    recentPaneOrder,
  }));
  const budgetRef = useRef(budget);
  budgetRef.current = budget;
  budgetInputsRef.current = { rightOpen, rightPanelId, panelExpandedToMain };

  useLayoutEffect(() => {
    setBudget((prev) => {
      const next = computeLayoutBudget({
        stageWidth,
        rightOpen,
        rightPanelId,
        rightWidth,
        panelExpandedToMain,
        paneCount,
        activeTabIndex,
        recentPaneOrder: recentPaneOrderRef.current,
        prevRightOverlay: prev.rightOverlay,
        prevFoldedTabs: prev.foldedTabs,
        prevMaxVisiblePanes: prev.maxVisiblePanes,
      });
      return sameBudget(prev, next) ? prev : next;
    });
  }, [
    stageWidth,
    rightOpen,
    rightPanelId,
    rightWidth,
    panelExpandedToMain,
    paneCount,
    activeTabIndex,
    recentPaneOrder,
  ]);

  useEffect(() => {
    const readIdx = (s) => s.activeTabIndex || 0;
    const readCount = (s) => s.paneCount || 1;
    let prevIdx = readIdx(useStore.getState());
    let prevCount = readCount(useStore.getState());
    return useStore.subscribe((s) => {
      const idx = readIdx(s);
      const count = readCount(s);
      if (idx === prevIdx && count === prevCount) return;
      prevIdx = idx;
      prevCount = count;
      recentPaneOrderRef.current = [idx, ...recentPaneOrderRef.current.filter((i) => i !== idx && i >= 0 && i < count)];
      const inputs = budgetInputsRef.current;
      const prev = budgetRef.current;
      const next = computeLayoutBudget({
        stageWidth: stageWidthRef.current,
        rightOpen: inputs.rightOpen,
        rightPanelId: inputs.rightPanelId,
        rightWidth: rightWidthRef.current,
        panelExpandedToMain: inputs.panelExpandedToMain,
        paneCount: count,
        activeTabIndex: idx,
        recentPaneOrder: recentPaneOrderRef.current,
        prevRightOverlay: prev.rightOverlay,
        prevFoldedTabs: prev.foldedTabs,
        prevMaxVisiblePanes: prev.maxVisiblePanes,
      });
      // 常规宽度预算结果不变（visiblePaneIndices 恒全量）时不 setState，避免 MainLayout 空重渲。
      if (!sameBudget(prev, next)) setBudget(next);
    });
  }, []);

  const userSizedRef = useRef((() => {
    if (Number.isFinite(getLayoutDim('rightW', null))) return true;
    try {
      return localStorage.getItem('cgui-right-panel-width') != null;
    } catch {
      return false;
    }
  })());

  useEffect(() => {
    const onResetAll = () => {
      userSizedRef.current = false;
      rightWidthRef.current = DEFAULT_RIGHT_PANEL_WIDTH;
      setRightWidth(DEFAULT_RIGHT_PANEL_WIDTH);
      const shellEl = rightShellRef?.current;
      if (shellEl) shellEl.style.width = `${DEFAULT_RIGHT_PANEL_WIDTH}px`;
    };
    window.addEventListener('cgui:layout-dims-reset', onResetAll);
    return () => window.removeEventListener('cgui:layout-dims-reset', onResetAll);
  }, [rightShellRef]);

  useLayoutEffect(() => {
    const shellEl = rightShellRef?.current;
    if (!shellEl || document.documentElement.hasAttribute('data-cgui-resizing')) return;
    if (budget.expanded) {
      shellEl.style.removeProperty('width');
    } else if (Number.isFinite(budget.rightRenderWidth) && budget.rightRenderWidth > 0) {
      if (userSizedRef.current) {
        shellEl.style.setProperty('width', `${budget.rightRenderWidth}px`, 'important');
      } else {
        shellEl.style.width = `${budget.rightRenderWidth}px`;
      }
    }
  }, [rightShellRef, budget.expanded, budget.rightRenderWidth]);

  const activeDragCleanupRef = useRef(null);

  useEffect(() => () => {
    activeDragCleanupRef.current?.();
  }, []);

  const onRightPanelDrag = useCallback((e) => {
    if (e.pointerType !== 'touch' && (e.button !== 0 || e.ctrlKey)) return;
    const id = rightPanelIdRef.current;
    if (!id) return;
    e.preventDefault();
    activeDragCleanupRef.current?.();

    const handleEl = e.currentTarget;
    const pointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
    if (pointerId !== null) {
      try { handleEl?.setPointerCapture?.(pointerId); } catch {}
    }

    const startX = e.clientX;
    let lastClientX = e.clientX;
    let lastClientY = e.clientY;
    const shellEl = rightShellRef?.current || null;
    const curBudget = budgetRef.current;
    const isOverlay = Boolean(curBudget?.rightOverlay);
    const stageW = stageWidthRef.current > 0
      ? stageWidthRef.current
      : Math.round(stageRef?.current?.clientWidth || 0);
    // r299: 停靠态向左拉宽须预留中间主区至少 MIN_COMFORTABLE_PANE_PX(288px) + 1px 边框，
    // 防止拖动期压爆主区及松手突跳浮层；已处于浮层态时仍允许拖宽至 stageW - OVERLAY_GUTTER_PX 并向右拖回停靠态。
    const maxOverlayW = stageW > 0
      ? Math.min(MAX_PANEL_WIDTH, Math.max(MIN_OVERLAY_W, stageW - OVERLAY_GUTTER_PX))
      : MAX_PANEL_WIDTH;
    const maxDockedW = stageW > 0
      ? Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.floor(stageW - MIN_COMFORTABLE_PANE_PX - 1)))
      : MAX_PANEL_WIDTH;
    const maxDragW = isOverlay ? maxOverlayW : maxDockedW;

    const renderedW = shellEl && shellEl.offsetWidth > 0
      ? Math.round(shellEl.offsetWidth)
      : (isOverlay ? curBudget?.rightRenderWidth : rightWidthRef.current);
    const startW = Math.max(
      MIN_PANEL_WIDTH,
      Math.min(maxDragW, clampPanelWidth(renderedW, isOverlay ? rightWidthRef.current : DEFAULT_RIGHT_PANEL_WIDTH)),
    );

    let zoom = 1;
    try {
      const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom'));
      if (Number.isFinite(z) && z > 0.2) zoom = z;
    } catch {}
    let latestW = startW;
    let moved = false;
    let rafId = 0;
    // r387: 自定义皮肤与内置主题统一写目标面板内联 !important（内联 important 压过皮肤样式表 important），
    // 不再按 hasActiveCustomSkin() 分流逐帧改写全局 CSSOM 槽位；取消拖动由 prevInlineW 恢复原内联值。
    const prevInlineW = shellEl ? shellEl.style.getPropertyValue('width') : '';
    const prevInlinePrio = shellEl ? shellEl.style.getPropertyPriority('width') : '';
    const resizeSession = beginResizeSession({ cursor: 'col-resize' });
    showDragBadge(`${latestW} px`, lastClientX, lastClientY);

    const flushFrame = () => {
      rafId = 0;
      if (shellEl) {
        shellEl.style.setProperty('width', `${latestW}px`, 'important');
      }
      showDragBadge(`${latestW} px`, lastClientX, lastClientY);
    };

    const onMove = (ev) => {
      if (pointerId !== null && typeof ev.pointerId === 'number' && ev.pointerId !== pointerId) return;
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      const delta = (ev.clientX - startX) / zoom;
      const nextW = Math.max(MIN_PANEL_WIDTH, Math.min(maxDragW, Math.round(startW - delta)));
      if (nextW === latestW) {
        showDragBadge(`${latestW} px`, lastClientX, lastClientY);
        return;
      }
      moved = true;
      latestW = nextW;
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
    };

    let finished = false;
    const cleanupListeners = (restoreDom = false) => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', abortCleanup);
      window.removeEventListener('blur', abortCleanup);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('keydown', onKeyDown, true);
      if (pointerId !== null) {
        try { handleEl?.releasePointerCapture?.(pointerId); } catch {}
      }
      if (restoreDom && shellEl) {
        if (prevInlineW) shellEl.style.setProperty('width', prevInlineW, prevInlinePrio);
        else shellEl.style.removeProperty('width');
      }
      hideDragBadge();
      resizeSession.release();
      if (activeDragCleanupRef.current === abortCleanup) {
        activeDragCleanupRef.current = null;
      }
      try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
    };

    const abortCleanup = () => {
      if (finished) return;
      finished = true;
      cleanupListeners(true);
    };

    const onVisibilityChange = () => {
      if (document.hidden) abortCleanup();
    };

    const onKeyDown = (ev) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      abortCleanup();
    };

    const onUp = () => {
      if (finished) return;
      finished = true;
      if (!moved && latestW === startW) {
        cleanupListeners(false);
        return;
      }
      const commitW = Math.min(latestW, maxDragW);
      userSizedRef.current = true;
      const saved = writeUnifiedRightPanelWidth(commitW);
      setLayoutDim('rightW', saved);
      try {
        flushSync(() => {
          rightWidthRef.current = saved;
          setRightWidth(saved);
        });
      } catch {
        rightWidthRef.current = saved;
        setRightWidth(saved);
      }
      if (shellEl) shellEl.style.setProperty('width', `${commitW}px`, 'important');
      cleanupListeners(false);
    };

    activeDragCleanupRef.current = abortCleanup;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', abortCleanup);
    window.addEventListener('blur', abortCleanup);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('keydown', onKeyDown, true);
  }, [rightShellRef, stageRef]);

  const resetRightPanelWidth = useCallback(() => {
    const id = rightPanelIdRef.current;
    if (!id) return;
    userSizedRef.current = true;
    const saved = writeUnifiedRightPanelWidth(DEFAULT_RIGHT_PANEL_WIDTH);
    setLayoutDim('rightW', null);
    rightWidthRef.current = saved;
    setRightWidth(saved);
    const shellEl = rightShellRef?.current;
    if (shellEl) shellEl.style.setProperty('width', `${saved}px`, 'important');
    try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
  }, [rightShellRef]);

  return {
    stageWidth,
    rightWidth,
    budget,
    onRightPanelDrag,
    resetRightPanelWidth,
  };
}
