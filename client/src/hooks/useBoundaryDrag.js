// r349 M1: 统一边界拖拽 Hook、portal drag-size-badge 与可复用 <SplitPane />。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { beginResizeSession, hasActiveCustomSkin } from '../utils/resizeGuard.js';
import {
  STORAGE_KEY_LAYOUT_DIMS,
  LEGACY_DIM_KEYS,
  MIN_PANE_WEIGHT,
  PANE_WEIGHT_COUNTS,
  SCALAR_DIM_SPECS,
  SCALAR_DIM_KEYS,
  defaultEqualWeights,
  clampPaneWeights,
  sanitizeScalarDim,
  sanitizeLayoutDims,
  readLayoutDims,
  writeLayoutDims,
  getLayoutDim,
  setLayoutDim,
  getPaneWeightsDim,
  setPaneWeightsDim,
  applyRootLayoutDims,
  resetAllLayoutDims,
} from '../utils/layoutDims.js';

export {
  STORAGE_KEY_LAYOUT_DIMS,
  LEGACY_DIM_KEYS,
  MIN_PANE_WEIGHT,
  PANE_WEIGHT_COUNTS,
  SCALAR_DIM_SPECS,
  SCALAR_DIM_KEYS,
  defaultEqualWeights,
  clampPaneWeights,
  sanitizeScalarDim,
  sanitizeLayoutDims,
  readLayoutDims,
  writeLayoutDims,
  getLayoutDim,
  setLayoutDim,
  getPaneWeightsDim,
  setPaneWeightsDim,
  applyRootLayoutDims,
  resetAllLayoutDims,
};

// ── 全局共享 drag-size-badge portal 订阅器（z-[10080]，pointer-events: none） ──
let _badgeState = null; // { text, x, y } | null
const _badgeListeners = new Set();

function setDragBadge(next) {
  _badgeState = next;
  for (const fn of _badgeListeners) {
    try { fn(_badgeState); } catch {}
  }
}

export function showDragBadge(text, x, y) {
  if (!text) {
    setDragBadge(null);
    return;
  }
  setDragBadge({
    text: String(text),
    x: Number.isFinite(x) ? x : 200,
    y: Number.isFinite(y) ? y : 120,
  });
}

export function hideDragBadge() {
  setDragBadge(null);
}

export function DragSizeBadgePortal() {
  const [badge, setBadge] = useState(_badgeState);
  useEffect(() => {
    _badgeListeners.add(setBadge);
    setBadge(_badgeState);
    return () => { _badgeListeners.delete(setBadge); };
  }, []);
  if (!badge || typeof document === 'undefined' || !document.body) return null;
  const left = Math.min(Math.max(8, Math.round(badge.x + 14)), Math.max(8, (window.innerWidth || 1200) - 110));
  const top = Math.min(Math.max(8, Math.round(badge.y - 28)), Math.max(8, (window.innerHeight || 800) - 32));
  return createPortal(
    React.createElement(
      'div',
      {
        'data-testid': 'drag-size-badge',
        'aria-hidden': 'true',
        className: 'fixed z-[10080] pointer-events-none select-none px-2 py-0.5 rounded-[5px] font-mono text-[0.75rem] leading-snug bg-[#18181B] text-white shadow-lg tabular-nums whitespace-nowrap',
        style: { left, top },
      },
      badge.text,
    ),
    document.body,
  );
}

/**
 * 统一边界拖拽 Hook：
 * - Pointer Events + setPointerCapture + onPointerCancel + rAF 单帧合批
 * - 常规内置主题直写 CSS 变量（外层 5 维挂 :root，其余局部维度挂 targetRef）；第三方皮肤交由 resizeGuard 槽位
 * - 拖拽期更新全局 portal drag-size-badge（z-[10080]）
 */
export function useBoundaryDrag({
  axis = 'x',
  dimKey = null,
  dimKeyY = null,
  cssVar = null,
  cssVarY = null,
  targetRef = null,
  min = 120,
  max = 800,
  minY = 120,
  maxY = 800,
  defaultValue = null,
  defaultValueY = null,
  scaleX = 1,
  scaleY = 1,
  cursor = null,
  resizeSlot = null,
  resizeSlotProp = 'width',
  getStartValue = null,
  getStartValueY = null,
  formatBadge = null,
  onChange = null,
  onCommit = null,
  onReset = null,
} = {}) {
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef(null);

  useEffect(() => () => {
    cleanupRef.current?.();
  }, []);

  const specX = dimKey && Object.hasOwn(SCALAR_DIM_SPECS, dimKey) ? SCALAR_DIM_SPECS[dimKey] : null;
  const specY = dimKeyY && Object.hasOwn(SCALAR_DIM_SPECS, dimKeyY) ? SCALAR_DIM_SPECS[dimKeyY] : null;
  const effMinX = specX ? Math.max(specX.min, min) : min;
  const effMaxX = specX ? Math.min(specX.max, max) : max;
  const effMinY = specY ? Math.max(specY.min, minY) : minY;
  const effMaxY = specY ? Math.min(specY.max, maxY) : maxY;
  const effCssVarX = cssVar || specX?.cssVar || null;
  const effCssVarY = cssVarY || specY?.cssVar || null;
  const isRootX = Boolean(specX?.root);
  const isRootY = Boolean(specY?.root);

  const writeVar = useCallback((varName, pxVal, isRoot, session, slot, prop) => {
    if (!varName) return;
    const valStr = `${Math.round(pxVal)}px`;
    if (hasActiveCustomSkin() && session && slot !== null && slot !== undefined) {
      session.setLiveRule(slot, prop, valStr);
    }
    const el = isRoot ? document.documentElement : (targetRef?.current || null);
    if (el?.style) {
      el.style.setProperty(varName, valStr);
    }
  }, [targetRef]);

  const onPointerDown = useCallback((e) => {
    if (e.pointerType !== 'touch' && (e.button !== 0 || e.ctrlKey)) return;
    e.preventDefault();
    e.stopPropagation();

    const handleEl = e.currentTarget;
    const pointerId = e.pointerId;
    try { handleEl.setPointerCapture?.(pointerId); } catch {}

    const effCursor = cursor || (axis === 'xy' ? 'nwse-resize' : axis === 'y' ? 'row-resize' : 'col-resize');
    const session = beginResizeSession({ cursor: effCursor });
    setDragging(true);

    const startX = e.clientX;
    const startY = e.clientY;
    const initX = typeof getStartValue === 'function'
      ? Number(getStartValue())
      : (dimKey ? getLayoutDim(dimKey, defaultValue ?? effMinX) : (defaultValue ?? effMinX));
    const initY = typeof getStartValueY === 'function'
      ? Number(getStartValueY())
      : (dimKeyY ? getLayoutDim(dimKeyY, defaultValueY ?? effMinY) : (defaultValueY ?? effMinY));

    const safeInitX = Number.isFinite(initX) ? initX : (defaultValue ?? effMinX);
    const safeInitY = Number.isFinite(initY) ? initY : (defaultValueY ?? effMinY);

    let latestX = safeInitX;
    let latestY = safeInitY;
    let lastClientX = startX;
    let lastClientY = startY;
    let rafId = 0;
    let dirty = false;

    const computeBadgeText = (vx, vy) => {
      if (typeof formatBadge === 'function') return formatBadge(vx, vy);
      if (axis === 'xy') return `${Math.round(vx)} × ${Math.round(vy)} px`;
      if (axis === 'y') return `${Math.round(vy)} px`;
      return `${Math.round(vx)} px`;
    };

    const flushFrame = () => {
      rafId = 0;
      if (!dirty) return;
      dirty = false;
      if (axis === 'x' || axis === 'xy') {
        writeVar(effCssVarX, latestX, isRootX, session, resizeSlot, resizeSlotProp);
      }
      if (axis === 'y' || axis === 'xy') {
        writeVar(effCssVarY, latestY, isRootY, session, null, 'height');
      }
      onChange?.(axis === 'y' ? latestY : latestX, latestY);
      setDragBadge({ text: computeBadgeText(latestX, latestY), x: lastClientX, y: lastClientY });
    };

    setDragBadge({ text: computeBadgeText(latestX, latestY), x: startX, y: startY });

    const onMove = (ev) => {
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      if (axis === 'x' || axis === 'xy') {
        const rawX = safeInitX + (ev.clientX - startX) * scaleX;
        latestX = Math.round(Math.min(effMaxX, Math.max(effMinX, rawX)));
      }
      if (axis === 'y' || axis === 'xy') {
        const rawY = safeInitY + (ev.clientY - startY) * scaleY;
        latestY = Math.round(Math.min(effMaxY, Math.max(effMinY, rawY)));
      }
      dirty = true;
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
    };

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (dirty) flushFrame();
      handleEl.removeEventListener('pointermove', onMove);
      handleEl.removeEventListener('pointerup', finish);
      handleEl.removeEventListener('pointercancel', finish);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      try { handleEl.releasePointerCapture?.(pointerId); } catch {}
      session.release();
      setDragBadge(null);
      setDragging(false);
      cleanupRef.current = null;
      if ((axis === 'x' || axis === 'xy') && dimKey) setLayoutDim(dimKey, latestX);
      if ((axis === 'y' || axis === 'xy') && dimKeyY) setLayoutDim(dimKeyY, latestY);
      onCommit?.(axis === 'y' ? latestY : latestX, latestY);
      try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
    };

    cleanupRef.current = finish;
    handleEl.addEventListener('pointermove', onMove);
    handleEl.addEventListener('pointerup', finish);
    handleEl.addEventListener('pointercancel', finish);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
  }, [
    axis, cursor, defaultValue, defaultValueY, dimKey, dimKeyY,
    effCssVarX, effCssVarY, effMaxX, effMaxY, effMinX, effMinY,
    formatBadge, getStartValue, getStartValueY, isRootX, isRootY,
    onChange, onCommit, resizeSlot, resizeSlotProp, scaleX, scaleY, writeVar,
  ]);

  const onDoubleClick = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    const defX = defaultValue ?? specX?.def ?? effMinX;
    const defY = defaultValueY ?? specY?.def ?? effMinY;
    if ((axis === 'x' || axis === 'xy') && dimKey) setLayoutDim(dimKey, null);
    if ((axis === 'y' || axis === 'xy') && dimKeyY) setLayoutDim(dimKeyY, null);
    if ((axis === 'x' || axis === 'xy') && effCssVarX) {
      const el = isRootX ? document.documentElement : targetRef?.current;
      el?.style?.setProperty(effCssVarX, `${defX}px`);
    }
    if ((axis === 'y' || axis === 'xy') && effCssVarY) {
      const el = isRootY ? document.documentElement : targetRef?.current;
      el?.style?.setProperty(effCssVarY, `${defY}px`);
    }
    onReset?.(axis === 'y' ? defY : defX, defY);
    try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
  }, [
    axis, defaultValue, defaultValueY, dimKey, dimKeyY,
    effCssVarX, effCssVarY, effMinX, effMinY, isRootX, isRootY,
    onReset, specX, specY, targetRef,
  ]);

  return {
    dragging,
    handleProps: {
      onPointerDown,
      onDoubleClick,
      'data-dragging': dragging ? 'true' : undefined,
    },
  };
}

/**
 * 可复用局部主从双栏组件 <SplitPane />：
 * 尺寸变量就近挂在局部根容器 containerRef 上，不污染 :root；监听 cgui:layout-dims-reset 一键恢复默认。
 */
export function SplitPane({
  direction = 'horizontal',
  dimKey = 'setMasterW',
  cssVar = null,
  min = 180,
  max = 360,
  defaultSize = 240,
  resizerTestId = 'sub-panel-resizer',
  resizerTitle = '拖动调整宽度（双击复位）',
  className = '',
  firstClassName = '',
  secondClassName = '',
  first,
  second,
}) {
  const isHorizontal = direction !== 'vertical';
  const spec = dimKey && Object.hasOwn(SCALAR_DIM_SPECS, dimKey) ? SCALAR_DIM_SPECS[dimKey] : null;
  const effVar = cssVar || spec?.cssVar || '--cgui-dim-set-master-w';
  const effDefault = defaultSize ?? spec?.def ?? 240;
  const containerRef = useRef(null);
  const [size, setSize] = useState(() => (dimKey ? getLayoutDim(dimKey, effDefault) : effDefault));

  useEffect(() => {
    const onResetAll = () => {
      setSize(effDefault);
      containerRef.current?.style?.setProperty(effVar, `${effDefault}px`);
    };
    window.addEventListener('cgui:layout-dims-reset', onResetAll);
    return () => window.removeEventListener('cgui:layout-dims-reset', onResetAll);
  }, [effDefault, effVar]);

  const { handleProps } = useBoundaryDrag({
    axis: isHorizontal ? 'x' : 'y',
    dimKey: isHorizontal ? dimKey : null,
    dimKeyY: isHorizontal ? null : dimKey,
    cssVar: isHorizontal ? effVar : null,
    cssVarY: isHorizontal ? null : effVar,
    targetRef: containerRef,
    min: isHorizontal ? min : undefined,
    max: isHorizontal ? max : undefined,
    minY: isHorizontal ? undefined : min,
    maxY: isHorizontal ? undefined : max,
    defaultValue: isHorizontal ? effDefault : undefined,
    defaultValueY: isHorizontal ? undefined : effDefault,
    getStartValue: isHorizontal ? () => size : undefined,
    getStartValueY: isHorizontal ? undefined : () => size,
    onCommit: (nextVal) => setSize(nextVal),
    onReset: (defVal) => setSize(defVal),
  });

  const firstStyle = isHorizontal
    ? { width: `var(${effVar}, ${size}px)` }
    : { height: `var(${effVar}, ${size}px)` };

  return React.createElement(
    'div',
    {
      ref: containerRef,
      style: { [effVar]: `${size}px` },
      className: `flex ${isHorizontal ? 'flex-row' : 'flex-col'} min-w-0 min-h-0 flex-1 overflow-hidden ${className}`,
    },
    React.createElement(
      'div',
      {
        style: firstStyle,
        className: `shrink-0 min-w-0 min-h-0 overflow-y-auto ${firstClassName}`,
      },
      first,
    ),
    React.createElement('div', {
      role: 'separator',
      'aria-orientation': isHorizontal ? 'vertical' : 'horizontal',
      'data-testid': resizerTestId,
      title: resizerTitle,
      className: isHorizontal ? 'cgui-sub-resizer-v' : 'cgui-sub-resizer-h',
      ...handleProps,
    }),
    React.createElement(
      'div',
      {
        className: `flex-1 min-w-0 min-h-0 overflow-y-auto ${secondClassName}`,
      },
      second,
    ),
  );
}
