import { useState, useEffect, useCallback } from 'react';

/**
 * Drag-to-resize hook. Drag along `axis` updates a numeric size bounded to
 * [min, max] and persisted to localStorage if `storageKey` is provided.
 * Returns [size, onMouseDownHandler].
 *
 * `invert: true` flips the delta sign — use for right-edge dividers where
 * dragging RIGHT should SHRINK the right panel.
 */
export function useResizable({ initial, min, max, axis = 'x', storageKey, invert = false }) {
  const [size, setSize] = useState(() => {
    if (storageKey) {
      try {
        const v = parseFloat(localStorage.getItem(storageKey));
        if (Number.isFinite(v)) return Math.max(min, Math.min(max, v));
      } catch {}
    }
    return initial;
  });
  useEffect(() => {
    if (!storageKey) return;
    try { localStorage.setItem(storageKey, String(size)); } catch {}
  }, [size, storageKey]);
  const onMouseDown = useCallback((e) => {
    e.preventDefault();
    const startCoord = axis === 'x' ? e.clientX : e.clientY;
    const startSize = size;
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';
    const onMove = (ev) => {
      const delta = (axis === 'x' ? ev.clientX : ev.clientY) - startCoord;
      const next = Math.max(min, Math.min(max, startSize + (invert ? -delta : delta)));
      setSize(next);
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }, [size, axis, min, max, invert]);
  return [size, onMouseDown];
}

export function Splitter({ onMouseDown, onDoubleClick, axis = 'x', title }) {
  const isVert = axis === 'x';
  const [dragging, setDragging] = useState(false);
  const handleDown = useCallback((e) => {
    setDragging(true);
    const onUp = () => {
      setDragging(false);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('mouseup', onUp);
    window.addEventListener('pointerup', onUp);
    onMouseDown?.(e);
  }, [onMouseDown]);
  return (
    <div
      role="separator"
      aria-orientation={isVert ? 'vertical' : 'horizontal'}
      onMouseDown={handleDown}
      onDoubleClick={onDoubleClick}
      data-cgui-resizer={axis}
      className={`${isVert ? 'cgui-resizer' : 'cgui-resizer-y'}${dragging ? ' dragging' : ''}`}
      title={title || (isVert ? '拖动调节宽度' : '拖动调节高度')}
    />
  );
}
