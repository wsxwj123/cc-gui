import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  MIN_PANEL_WIDTH,
  MAX_PANEL_WIDTH,
  computeLayoutBudget,
  getDefaultPanelWidth,
  clampPanelWidth,
  readPanelWidths,
  writePanelWidths,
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
 * r275: 窄窗无损退让、扩大主区互斥与按面板 ID 记忆宽 Hook。
 * - ResizeObserver 严格挂载在 SplitMain 与 RightPanel 的共同父容器 stageRef 上，
 *   切断停靠/浮动切换反向影响观察宽的震荡闭环；
 * - 回调内执行 width<=0 || height<=0 早退 + requestAnimationFrame 合帧 + 输出浅比较防无谓 setState；
 * - 拖动右面板仅在拖动期间更新实时宽状态，pointerup/mouseup 才落盘 localStorage。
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
  const [panelWidths, setPanelWidths] = useState(() => readPanelWidths());
  const panelWidthsRef = useRef(panelWidths);
  panelWidthsRef.current = panelWidths;

  const rightPanelIdRef = useRef(rightPanelId);
  rightPanelIdRef.current = rightPanelId;

  const rightWidth = rightPanelId
    ? clampPanelWidth(panelWidths[rightPanelId], getDefaultPanelWidth(rightPanelId))
    : getDefaultPanelWidth(null);

  const [stageWidth, setStageWidth] = useState(0);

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
        recentPaneOrder,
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

  useLayoutEffect(() => {
    const shellEl = rightShellRef?.current;
    if (!shellEl || document.documentElement.hasAttribute('data-cgui-resizing')) return;
    if (budget.expanded) {
      shellEl.style.width = '';
    } else if (Number.isFinite(budget.rightRenderWidth) && budget.rightRenderWidth > 0) {
      shellEl.style.width = `${budget.rightRenderWidth}px`;
    }
  }, [rightShellRef, budget.expanded, budget.rightRenderWidth]);

  const activeDragCleanupRef = useRef(null);

  useEffect(() => () => {
    activeDragCleanupRef.current?.();
  }, []);

  const onRightPanelDrag = useCallback((e) => {
    const id = rightPanelIdRef.current;
    if (!id) return;
    e.preventDefault();
    activeDragCleanupRef.current?.();

    const startX = e.clientX;
    const startW = clampPanelWidth(panelWidthsRef.current[id], getDefaultPanelWidth(id));
    let zoom = 1;
    try {
      const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom'));
      if (Number.isFinite(z) && z > 0.2) zoom = z;
    } catch {}
    const shellEl = rightShellRef?.current || null;
    let latestW = startW;
    let rafId = 0;

    document.documentElement.setAttribute('data-cgui-resizing', '1');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const flushFrame = () => {
      rafId = 0;
      if (shellEl) {
        shellEl.style.width = `${latestW}px`;
      } else {
        setPanelWidths((prev) => {
          if (prev[id] === latestW) return prev;
          const next = Object.assign(Object.create(null), prev, { [id]: latestW });
          panelWidthsRef.current = next;
          return next;
        });
      }
    };

    const onMove = (ev) => {
      const delta = (ev.clientX - startX) / zoom;
      const nextW = Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(startW - delta)));
      if (nextW === latestW) return;
      latestW = nextW;
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
    };

    let finished = false;
    const cleanupListeners = (restoreDom = false) => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('pointerup', onUp);
      window.removeEventListener('blur', onUp);
      document.documentElement.removeAttribute('data-cgui-resizing');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      if (restoreDom && shellEl) shellEl.style.width = `${startW}px`;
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

    const onUp = () => {
      if (finished) return;
      finished = true;
      cleanupListeners(false);
      if (shellEl) shellEl.style.width = `${latestW}px`;
      const toPersist = Object.assign(Object.create(null), panelWidthsRef.current, { [id]: latestW });
      const saved = writePanelWidths(toPersist);
      panelWidthsRef.current = saved;
      setPanelWidths(saved);
    };

    activeDragCleanupRef.current = abortCleanup;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('pointerup', onUp);
    window.addEventListener('blur', onUp);
  }, [rightShellRef]);

  const resetRightPanelWidth = useCallback(() => {
    const id = rightPanelIdRef.current;
    if (!id) return;
    const defW = getDefaultPanelWidth(id);
    const next = Object.assign(Object.create(null), panelWidthsRef.current, { [id]: defW });
    const saved = writePanelWidths(next);
    panelWidthsRef.current = saved;
    setPanelWidths(saved);
  }, []);

  return {
    stageWidth,
    rightWidth,
    budget,
    onRightPanelDrag,
    resetRightPanelWidth,
  };
}
