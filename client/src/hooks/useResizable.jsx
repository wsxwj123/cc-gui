import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { flushSync } from 'react-dom';
import { beginResizeSession, hasActiveCustomSkin } from '../utils/resizeGuard.js';
import { getLayoutDim, setLayoutDim } from '../utils/layoutDims.js';
import { showDragBadge, hideDragBadge } from './useBoundaryDrag.js';

function readUiZoom() {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom');
    const z = parseFloat(raw);
    return Number.isFinite(z) && z > 0.2 ? z : 1;
  } catch {
    return 1;
  }
}

/**
 * Drag-to-resize hook.
 * r276 / r306:
 * - 传入 targetRef 时，拖动期间通过 requestAnimationFrame 直接写目标元素 style.width/height
 *   （并按 --ui-zoom 折算鼠标增量），实现 0 次 React 重渲染、0 次磁盘写入的 120fps 跟手拖动；
 * - 返回四元组 [size, onMouseDown, resetSize, isDragging]，向后兼容 [size, onMouseDown] 解构；
 * - 支持动态上下限、从当前实际渲染尺寸平滑起拖、零位移松手保护、单次幂等松手清理与双击复位。
 */
export function useResizable({ initial, min, max, axis = 'x', storageKey, dimKey = null, invert = false, targetRef = null, liveSlot = null }) {
  const effectiveDimKey = dimKey || (storageKey === 'cgui-sidebar-width' ? 'leftW' : null);
  const [size, setSize] = useState(() => {
    const effMin = Number.isFinite(min) ? min : 0;
    const effMax = Number.isFinite(max) ? Math.max(effMin, max) : effMin;
    if (effectiveDimKey) {
      const fromV1 = getLayoutDim(effectiveDimKey, null);
      if (Number.isFinite(fromV1)) return Math.max(effMin, Math.min(effMax, fromV1));
    }
    if (storageKey) {
      try {
        const v = parseFloat(localStorage.getItem(storageKey));
        if (Number.isFinite(v)) return Math.max(effMin, Math.min(effMax, v));
      } catch {}
    }
    return initial;
  });
  const [isDragging, setIsDragging] = useState(false);
  const userSizedRef = useRef((() => {
    if (effectiveDimKey && Number.isFinite(getLayoutDim(effectiveDimKey, null))) return true;
    if (!storageKey) return false;
    try {
      return Number.isFinite(parseFloat(localStorage.getItem(storageKey)));
    } catch {
      return false;
    }
  })());
  const sizeRef = useRef(size);
  sizeRef.current = size;

  // 若用户已拖过或已有持久化宽度，用内联 !important 压过第三方重型皮肤的 width/height !important 锁死。
  useLayoutEffect(() => {
    if (!userSizedRef.current) return;
    const el = targetRef?.current;
    if (!el || document.documentElement.hasAttribute('data-cgui-resizing')) return;
    const prop = axis === 'x' ? 'width' : 'height';
    el.style.setProperty(prop, `${size}px`, 'important');
  }, [size, axis, targetRef]);

  const boundsRef = useRef({ min, max, initial });
  boundsRef.current = { min, max, initial };

  const activeCleanupRef = useRef(null);
  useEffect(() => () => {
    activeCleanupRef.current?.();
  }, []);

  // 响应「重置列宽」一键恢复默认尺寸
  useEffect(() => {
    if (!effectiveDimKey) return undefined;
    const onResetAll = () => {
      const { initial: curInitial } = boundsRef.current;
      const def = Number.isFinite(curInitial) ? curInitial : 248;
      userSizedRef.current = false;
      sizeRef.current = def;
      setSize(def);
      const el = targetRef?.current;
      const prop = axis === 'x' ? 'width' : 'height';
      if (el) el.style.setProperty(prop, `${def}px`, 'important');
    };
    window.addEventListener('cgui:layout-dims-reset', onResetAll);
    return () => window.removeEventListener('cgui:layout-dims-reset', onResetAll);
  }, [axis, effectiveDimKey, targetRef]);

  const onMouseDown = useCallback((e) => {
    if (e.pointerType !== 'touch' && (e.button !== 0 || e.ctrlKey)) return;
    e.preventDefault();
    activeCleanupRef.current?.();

    const { min: curMin, max: curMax } = boundsRef.current;
    const effMin = Number.isFinite(curMin) ? curMin : 0;
    const effMax = Number.isFinite(curMax) ? Math.max(effMin, curMax) : effMin;
    const clamp = (v) => Math.max(effMin, Math.min(effMax, v));

    const handleEl = e.currentTarget;
    const pointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
    if (pointerId !== null) {
      try { handleEl?.setPointerCapture?.(pointerId); } catch {}
    }

    const startCoord = axis === 'x' ? e.clientX : e.clientY;
    const zoom = readUiZoom();
    const el = targetRef?.current || null;
    const prop = axis === 'x' ? 'width' : 'height';
    const offsetProp = axis === 'x' ? 'offsetWidth' : 'offsetHeight';

    // 优先读取目标元素当前实际渲染的逻辑尺寸，避免记忆宽大于当前动态上限时起拖突跳
    let startSize = clamp(sizeRef.current);
    if (el) {
      const offsetVal = el[offsetProp];
      if (Number.isFinite(offsetVal) && offsetVal > 0) {
        startSize = clamp(Math.round(offsetVal));
      } else if (typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect();
        const rendered = rect?.[prop];
        if (Number.isFinite(rendered) && rendered > 0) {
          startSize = clamp(Math.round(rendered / zoom));
        }
      }
    }

    let latest = startSize;
    let lastClientX = e.clientX;
    let lastClientY = e.clientY;
    let moved = false;
    let rafId = 0;
    let finished = false;
    const hasLiveSlot = liveSlot !== null && liveSlot !== undefined;
    // r340: 仅存在第三方/自定义皮肤时走全局 CSSOM 槽位，常规内置主题直写目标节点内联样式（零全局 CSSStyleSheet 写入）
    const useLiveSheet = hasLiveSlot && hasActiveCustomSkin();
    const prevInlineVal = el ? el.style.getPropertyValue(prop) : '';
    const prevInlinePrio = el ? el.style.getPropertyPriority(prop) : '';
    if (!hasLiveSlot) setIsDragging(true);
    const resizeSession = beginResizeSession({ cursor: axis === 'x' ? 'col-resize' : 'row-resize' });
    showDragBadge(`${latest} px`, lastClientX, lastClientY);

    const flushFrame = () => {
      rafId = 0;
      if (useLiveSheet) {
        resizeSession.setLiveRule(liveSlot, prop, `${latest}px`, el);
      } else if (el) {
        el.style.setProperty(prop, `${latest}px`, 'important');
      } else {
        setSize(latest);
      }
      showDragBadge(`${latest} px`, lastClientX, lastClientY);
    };

    const onMove = (ev) => {
      if (pointerId !== null && typeof ev.pointerId === 'number' && ev.pointerId !== pointerId) return;
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      const rawDelta = (axis === 'x' ? ev.clientX : ev.clientY) - startCoord;
      const delta = rawDelta / zoom;
      const next = clamp(Math.round(startSize + (invert ? -delta : delta)));
      if (next === latest) {
        showDragBadge(`${latest} px`, lastClientX, lastClientY);
        return;
      }
      moved = true;
      latest = next;
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
    };

    const cleanup = (restoreDom = false) => {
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
      if (restoreDom && el && !useLiveSheet) {
        if (prevInlineVal) el.style.setProperty(prop, prevInlineVal, prevInlinePrio);
        else el.style.removeProperty(prop);
      }
      hideDragBadge();
      resizeSession.release();
      if (!hasLiveSlot) setIsDragging(false);
      if (activeCleanupRef.current === abortCleanup) activeCleanupRef.current = null;
      try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
    };

    const abortCleanup = () => {
      if (finished) return;
      finished = true;
      cleanup(true);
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
      // 零位移松手（误单击 / 双击首击）：不覆盖已有持久化偏好，仅清理并派发 resize-end
      if (!moved && latest === startSize) {
        cleanup(false);
        return;
      }
      // 先 flushSync 同步落入真实 React DOM，再以内联 !important 写最终尺寸压过第三方皮肤 !important 锁死，最后清 CSSOM 守卫防回弹
      userSizedRef.current = true;
      try {
        flushSync(() => {
          sizeRef.current = latest;
          setSize(latest);
        });
      } catch {
        sizeRef.current = latest;
        setSize(latest);
      }
      if (effectiveDimKey) {
        setLayoutDim(effectiveDimKey, latest);
      }
      if (storageKey) {
        try { localStorage.setItem(storageKey, String(latest)); } catch {}
      }
      if (el) el.style.setProperty(prop, `${latest}px`, 'important');
      cleanup(false);
    };

    activeCleanupRef.current = abortCleanup;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', abortCleanup);
    window.addEventListener('blur', abortCleanup);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('keydown', onKeyDown, true);
  }, [axis, effectiveDimKey, invert, liveSlot, storageKey, targetRef]);

  const resetSize = useCallback(() => {
    const { min: curMin, max: curMax, initial: curInitial } = boundsRef.current;
    const effMin = Number.isFinite(curMin) ? curMin : 0;
    const effMax = Number.isFinite(curMax) ? Math.max(effMin, curMax) : effMin;
    const rawInitial = Number.isFinite(curInitial) ? curInitial : effMin;
    const rendered = Math.max(effMin, Math.min(effMax, rawInitial));
    const el = targetRef?.current || null;
    const prop = axis === 'x' ? 'width' : 'height';
    userSizedRef.current = true;
    if (el) el.style.setProperty(prop, `${rendered}px`, 'important');
    sizeRef.current = rawInitial;
    setSize(rawInitial);
    if (effectiveDimKey) {
      setLayoutDim(effectiveDimKey, null);
    }
    if (storageKey) {
      try { localStorage.setItem(storageKey, String(rawInitial)); } catch {}
    }
    try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
  }, [axis, effectiveDimKey, storageKey, targetRef]);

  return [size, onMouseDown, resetSize, isDragging];
}

export function Splitter({
  onMouseDown,
  onPointerDown,
  onDoubleClick,
  axis = 'x',
  title,
  className = '',
  style,
  testId,
  ariaLabel,
}) {
  const isVert = axis === 'x';
  const [dragging, setDragging] = useState(false);
  const dragCleanupRef = useRef(null);

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  const handleDown = useCallback((e) => {
    if (e.pointerType !== 'touch' && (e.button !== 0 || e.ctrlKey)) return;
    dragCleanupRef.current?.();
    try { flushSync(() => setDragging(true)); } catch { setDragging(true); }
    const cleanup = () => {
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('keydown', onEsc, true);
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      setDragging(false);
    };
    const onVis = () => {
      if (document.hidden) onUp();
    };
    const onEsc = (ev) => {
      if (ev.key === 'Escape') onUp();
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener('mouseup', onUp);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('keydown', onEsc, true);
    if (onPointerDown) onPointerDown(e);
    else onMouseDown?.(e);
  }, [onMouseDown, onPointerDown]);
  return (
    <div
      role="separator"
      aria-orientation={isVert ? 'vertical' : 'horizontal'}
      aria-label={ariaLabel}
      data-testid={testId}
      onPointerDown={handleDown}
      onDoubleClick={onDoubleClick}
      data-cgui-resizer={axis}
      style={style}
      className={`${isVert ? 'cgui-resizer' : 'cgui-resizer-y'}${dragging ? ' dragging' : ''}${className ? ` ${className}` : ''}`}
      title={title || (isVert ? '拖动调节宽度' : '拖动调节高度')}
    />
  );
}
