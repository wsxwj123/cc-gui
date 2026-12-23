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
 * r276: 传入 targetRef 时，拖动期间通过 requestAnimationFrame 直接写目标元素 style.width/height
 * （并按 --ui-zoom 折算鼠标增量），实现 0 次 React 重渲染、0 次磁盘写入的 120fps 跟手拖动；
 * 仅在松手（mouseup/pointerup）时一次性提交 React state 并落盘 localStorage。
 */
export function useResizable({ initial, min, max, axis = 'x', storageKey, invert = false, targetRef = null }) {
  const [size, setSize] = useState(() => {
    if (storageKey) {
      try {
        const v = parseFloat(localStorage.getItem(storageKey));
        if (Number.isFinite(v)) return Math.max(min, Math.min(max, v));
      } catch {}
    }
    return initial;
  });
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const activeCleanupRef = useRef(null);
  useEffect(() => () => {
    activeCleanupRef.current?.();
  }, []);

  const onMouseDown = useCallback((e) => {
    e.preventDefault();
    activeCleanupRef.current?.();

    const startCoord = axis === 'x' ? e.clientX : e.clientY;
    const startSize = sizeRef.current;
    const zoom = readUiZoom();
    const el = targetRef?.current || null;
    const prop = axis === 'x' ? 'width' : 'height';

    let latest = startSize;
    let rafId = 0;
    let finished = false;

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
      const next = Math.max(min, Math.min(max, Math.round(startSize + (invert ? -delta : delta))));
      if (next === latest) return;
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
      cleanup(false);
      if (el) el.style[prop] = `${latest}px`;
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
  }, [axis, min, max, invert, storageKey, targetRef]);

  return [size, onMouseDown];
}

export function Splitter({ onMouseDown, onDoubleClick, axis = 'x', title, className = '', style }) {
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
      onMouseDown={handleDown}
      onDoubleClick={onDoubleClick}
      data-cgui-resizer={axis}
      style={style}
      className={`${isVert ? 'cgui-resizer' : 'cgui-resizer-y'}${dragging ? ' dragging' : ''}${className ? ` ${className}` : ''}`}
      title={title || (isVert ? '拖动调节宽度' : '拖动调节高度')}
    />
  );
}
