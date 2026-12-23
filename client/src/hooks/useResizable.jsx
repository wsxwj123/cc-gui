import { useState, useEffect, useCallback, useRef } from 'react';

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
export function useResizable({ initial, min, max, axis = 'x', storageKey, invert = false, targetRef = null }) {
  const [size, setSize] = useState(() => {
    const effMin = Number.isFinite(min) ? min : 0;
    const effMax = Number.isFinite(max) ? Math.max(effMin, max) : effMin;
    if (storageKey) {
      try {
        const v = parseFloat(localStorage.getItem(storageKey));
        if (Number.isFinite(v)) return Math.max(effMin, Math.min(effMax, v));
      } catch {}
    }
    return initial;
  });
  const [isDragging, setIsDragging] = useState(false);
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const boundsRef = useRef({ min, max, initial });
  boundsRef.current = { min, max, initial };

  const activeCleanupRef = useRef(null);
  useEffect(() => () => {
    activeCleanupRef.current?.();
  }, []);

  const onMouseDown = useCallback((e) => {
    e.preventDefault();
    activeCleanupRef.current?.();

    const { min: curMin, max: curMax } = boundsRef.current;
    const effMin = Number.isFinite(curMin) ? curMin : 0;
    const effMax = Number.isFinite(curMax) ? Math.max(effMin, curMax) : effMin;
    const clamp = (v) => Math.max(effMin, Math.min(effMax, v));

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
    let moved = false;
    let rafId = 0;
    let finished = false;

    setIsDragging(true);
    document.documentElement.setAttribute('data-cgui-resizing', '1');
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';

    const flushFrame = () => {
      rafId = 0;
      if (el) {
        el.style[prop] = `${latest}px`;
      } else {
        setSize(latest);
      }
    };

    const onMove = (ev) => {
      const rawDelta = (axis === 'x' ? ev.clientX : ev.clientY) - startCoord;
      const delta = rawDelta / zoom;
      const next = clamp(Math.round(startSize + (invert ? -delta : delta)));
      if (next === latest) return;
      moved = true;
      latest = next;
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
    };

    const cleanup = (restoreDom = false) => {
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
      setIsDragging(false);
      if (restoreDom && el) el.style[prop] = `${startSize}px`;
      if (activeCleanupRef.current === abortCleanup) activeCleanupRef.current = null;
      try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
    };

    const abortCleanup = () => {
      if (finished) return;
      finished = true;
      cleanup(true);
    };

    const onUp = () => {
      if (finished) return;
      finished = true;
      // 零位移松手（误单击 / 双击首击）：不覆盖已有持久化偏好，仅清理并派发 resize-end
      if (!moved && latest === startSize) {
        cleanup(false);
        return;
      }
      // 先同步写回最终 DOM 尺寸，再清理并派发 cgui:resize-end，确保同步监听器读到最新布局
      if (el) el.style[prop] = `${latest}px`;
      cleanup(false);
      sizeRef.current = latest;
      setSize(latest);
      if (storageKey) {
        try { localStorage.setItem(storageKey, String(latest)); } catch {}
      }
    };

    activeCleanupRef.current = abortCleanup;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('pointerup', onUp);
    window.addEventListener('blur', onUp);
  }, [axis, invert, storageKey, targetRef]);

  const resetSize = useCallback(() => {
    const { min: curMin, max: curMax, initial: curInitial } = boundsRef.current;
    const effMin = Number.isFinite(curMin) ? curMin : 0;
    const effMax = Number.isFinite(curMax) ? Math.max(effMin, curMax) : effMin;
    const rawInitial = Number.isFinite(curInitial) ? curInitial : effMin;
    const rendered = Math.max(effMin, Math.min(effMax, rawInitial));
    const el = targetRef?.current || null;
    const prop = axis === 'x' ? 'width' : 'height';
    if (el) el.style[prop] = `${rendered}px`;
    sizeRef.current = rawInitial;
    setSize(rawInitial);
    if (storageKey) {
      try { localStorage.setItem(storageKey, String(rawInitial)); } catch {}
    }
    try { window.dispatchEvent(new Event('cgui:resize-end')); } catch {}
  }, [axis, storageKey, targetRef]);

  return [size, onMouseDown, resetSize, isDragging];
}

export function Splitter({
  onMouseDown,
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
    dragCleanupRef.current?.();
    setDragging(true);
    const cleanup = () => {
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('blur', onUp);
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      setDragging(false);
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener('mouseup', onUp);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('blur', onUp);
    onMouseDown?.(e);
  }, [onMouseDown]);
  return (
    <div
      role="separator"
      aria-orientation={isVert ? 'vertical' : 'horizontal'}
      aria-label={ariaLabel}
      data-testid={testId}
      onMouseDown={handleDown}
      onDoubleClick={onDoubleClick}
      data-cgui-resizer={axis}
      style={style}
      className={`${isVert ? 'cgui-resizer' : 'cgui-resizer-y'}${dragging ? ' dragging' : ''}${className ? ` ${className}` : ''}`}
      title={title || (isVert ? '拖动调节宽度' : '拖动调节高度')}
    />
  );
}
