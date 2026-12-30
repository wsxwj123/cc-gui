// 零业务、零 store 依赖的统一锚定弹层壳（供 UiSelect 与 SessionSelectors 共用，纯 Node SSR 零副作用）。
//
// 核心能力：
// 1. portal 到 document.body + fixed 定位（zIndex 9999），彻底摆脱父容器 overflow / transform 裁剪；
// 2. fixedCalibration() 两点探针实测 style px ↔ rect px 换算，水平与垂直双轴对称单次标定，消除跨内核 zoom 二次缩放；
// 3. 单一 measureRafRef + pendingScrollCheckRef 合批 scroll / resize / ResizeObserver 读写分离测量；
// 4. repositionOnScroll 支持按轴独立裁剪（遇 fixed 祖先先裁再 break），触发框不可见时自动触发 onRequestClose('scroll')；
// 5. 外部点击监听 pointerdown（兼容鼠标/触摸、关联 <label> 与嵌套 listbox/confirm 避让），window 捕获 Escape 精确单层退场。
import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { clampPopoverX, popoverMaxWidth } from '../utils/popover.js';
import { isImeKeydown } from '../utils/imeGuard.js';

let fixedCalib = null;
let fixedCalibKey = '';
export function fixedCalibration() {
  if (typeof document === 'undefined' || !document.body) {
    return { ox: 0, oy: 0, sx: 1, sy: 1 };
  }
  const key = `${document.documentElement.style.zoom || '1'}`;
  if (fixedCalib && fixedCalibKey === key) return fixedCalib;
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;left:0;top:0;width:10px;height:10px;visibility:hidden;pointer-events:none';
  document.body.appendChild(probe);
  const r0 = probe.getBoundingClientRect();
  probe.style.left = '100px';
  probe.style.top = '100px';
  const r1 = probe.getBoundingClientRect();
  probe.remove();
  const sx = (r1.left - r0.left) / 100 || 1;
  const sy = (r1.top - r0.top) / 100 || 1;
  fixedCalib = { ox: r0.left, oy: r0.top, sx, sy };
  fixedCalibKey = key;
  return fixedCalib;
}

const CLIP_OVERFLOW_RE = /^(?:auto|scroll|hidden|clip)$/;

export function AnchoredPopover({
  anchorRef, open, onRequestClose, drop = 'down', align = 'left', gap: gapProp = 8,
  clampSelector = null, topAlignRef = null, ignoreOutsideSelector = null,
  disableEscapeClose = false, popoverRef = null, recalcKey = null, onPositionChange = null,
  onVisible = null,
  onMouseEnter = null, onMouseLeave = null,
  onClick = null, onMouseDown = null, onPointerDown = null,
  matchAnchorWidth = false,
  maxMenuHeight = null,
  repositionOnScroll = false,
  surfaceClassName = 'glass-popover cgui-pop-surface',
  role = 'dialog',
  id = undefined,
  'aria-label': ariaLabel = undefined,
  'aria-labelledby': ariaLabelledBy = undefined,
  'data-cgui-select-listbox': selectListboxMark = undefined,
  className = '', 'data-testid': testId, children,
}) {
  const elRef = useRef(null);
  const onRequestCloseRef = useRef(onRequestClose);
  onRequestCloseRef.current = onRequestClose;
  const onPositionChangeRef = useRef(onPositionChange);
  onPositionChangeRef.current = onPositionChange;
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;
  const [pos, setPos] = useState(null);

  const measureRafRef = useRef(0);
  const pendingScrollCheckRef = useRef(false);
  const measureNowRef = useRef(null);

  const setMergedRef = useCallback((node) => {
    elRef.current = node;
    if (popoverRef) popoverRef.current = node;
  }, [popoverRef]);

  const cancelScheduledMeasure = useCallback(() => {
    if (measureRafRef.current) {
      cancelAnimationFrame(measureRafRef.current);
      measureRafRef.current = 0;
    }
    pendingScrollCheckRef.current = false;
  }, []);

  const measureNow = useCallback((checkScrollClip = false) => {
    if (!open) return;
    const a = anchorRef?.current;
    const el = elRef.current;
    if (!a || !el) return;

    const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    // rect 空间 → style 空间：使用两点探针实测标定，双轴对称单次除 scale 换算。
    const cal = fixedCalibration();
    const scaleX = cal.sx || z;
    const scaleY = cal.sy || z;
    const padX = 8 * scaleX;
    const padY = 8 * scaleY;
    const gapY = gapProp * scaleY;

    const r = a.getBoundingClientRect();
    const m = el.getBoundingClientRect();
    const vw = window.innerWidth * (scaleX / z);
    const vh = window.innerHeight * (scaleY / z);

    // 祖先按轴裁剪可见性判定（含 fixed 祖先截断）：触发框滚出可视区即关闭。
    if (repositionOnScroll && checkScrollClip) {
      const clipRect = { left: 0, top: 0, right: vw, bottom: vh };
      const anchorCs = getComputedStyle(a);
      if (anchorCs.position !== 'fixed') {
        let node = a.parentElement;
        while (node && node !== document.documentElement) {
          const cs = getComputedStyle(node);
          const clipX = CLIP_OVERFLOW_RE.test(cs.overflowX);
          const clipY = CLIP_OVERFLOW_RE.test(cs.overflowY);
          if (clipX || clipY) {
            const nr = node.getBoundingClientRect();
            if (clipX) {
              clipRect.left = Math.max(clipRect.left, nr.left);
              clipRect.right = Math.min(clipRect.right, nr.right);
            }
            if (clipY) {
              clipRect.top = Math.max(clipRect.top, nr.top);
              clipRect.bottom = Math.min(clipRect.bottom, nr.bottom);
            }
          }
          if (cs.position === 'fixed') break;
          node = node.parentElement;
        }
      }
      const visW = Math.min(r.right, clipRect.right) - Math.max(r.left, clipRect.left);
      const visH = Math.min(r.bottom, clipRect.bottom) - Math.max(r.top, clipRect.top);
      if (r.width <= 0 || r.height <= 0 || visW <= 0 || visH <= 0) {
        onRequestCloseRef.current?.('scroll');
        return;
      }
    }

    const container = clampSelector ? document.querySelector(clampSelector)?.getBoundingClientRect() || null : null;

    // ── 水平轴对称标定与夹紧 ──
    const availMaxWRect = Math.max(0, vw - 2 * padX);
    const containerMaxW = container ? popoverMaxWidth(container.width) : null;
    const maxWRect = containerMaxW != null ? Math.min(availMaxWRect, containerMaxW) : availMaxWRect;
    const minWRect = Math.min(r.width, maxWRect);
    const effectiveWRect = Math.min(maxWRect, Math.max(m.width, matchAnchorWidth ? minWRect : 0));
    let left = align === 'right' ? r.right - effectiveWRect : r.left;
    left = clampPopoverX({ left, width: effectiveWRect, pad: padX, vw, container });

    // ── 垂直轴对称标定与自动翻转 ──
    const availBelow = Math.max(0, vh - r.bottom - gapY - padY);
    const availAbove = Math.max(0, r.top - gapY - padY);
    const minFlipH = 220 * scaleY;
    const borderY = Math.max(0, (el.offsetHeight || 0) - (el.clientHeight || 0));
    const naturalHRect = ((el.scrollHeight || 0) + borderY) * scaleY;
    const contentHRect = Math.max(m.height, naturalHRect);
    const capH = (avail) => (maxMenuHeight != null ? Math.min(avail, maxMenuHeight * scaleY) : avail);

    let top;
    let maxHeightRect;
    if (drop === 'up') {
      const flipDown = contentHRect > availAbove && availAbove < minFlipH && availBelow > availAbove;
      if (flipDown) {
        top = r.bottom + gapY;
        maxHeightRect = capH(availBelow);
      } else {
        maxHeightRect = capH(availAbove);
        const effH = Math.min(contentHRect, maxHeightRect);
        top = Math.max(padY, r.top - gapY - effH);
      }
    } else {
      const flipUp = contentHRect > availBelow && availBelow < minFlipH && availAbove > availBelow;
      if (flipUp) {
        maxHeightRect = capH(availAbove);
        const effH = Math.min(contentHRect, maxHeightRect);
        top = Math.max(padY, r.top - gapY - effH);
      } else {
        top = r.bottom + gapY;
        maxHeightRect = capH(availBelow);
      }
    }

    // 顶对齐：与所在行顶缘齐平（优先于上面的上下展开/翻转结果）。
    const rowEl = topAlignRef?.current;
    if (rowEl) top = rowEl.getBoundingClientRect().top;
    if (rowEl) {
      maxHeightRect = capH(Math.max(0, vh - 2 * padY));
      const effH = Math.min(contentHRect, maxHeightRect);
      top = Math.min(Math.max(top, padY), Math.max(padY, vh - padY - effH));
    }

    const maxWidth = Math.max(0, Math.floor(maxWRect / scaleX));
    const minWidth = matchAnchorWidth ? Math.min(r.width / scaleX, maxWidth) : null;
    const maxHeight = Math.max(0, Math.floor(maxHeightRect / scaleY));
    const nextPos = {
      left: (left - cal.ox) / cal.sx,
      top: (top - cal.oy) / cal.sy,
      maxWidth,
      minWidth,
      maxHeight,
    };
    setPos((prev) => (
      prev
      && Math.abs(prev.left - nextPos.left) < 0.5
      && Math.abs(prev.top - nextPos.top) < 0.5
      && prev.maxWidth === nextPos.maxWidth
      && prev.minWidth === nextPos.minWidth
      && prev.maxHeight === nextPos.maxHeight
        ? prev
        : nextPos
    ));
    onPositionChangeRef.current?.();
  }, [open, anchorRef, drop, align, gapProp, clampSelector, topAlignRef, matchAnchorWidth, maxMenuHeight, repositionOnScroll]);

  measureNowRef.current = measureNow;

  const scheduleMeasure = useCallback((fromScroll = false) => {
    pendingScrollCheckRef.current = pendingScrollCheckRef.current || fromScroll;
    if (measureRafRef.current) return;
    measureRafRef.current = requestAnimationFrame(() => {
      measureRafRef.current = 0;
      const checkScroll = pendingScrollCheckRef.current;
      pendingScrollCheckRef.current = false;
      measureNowRef.current?.(checkScroll);
    });
  }, []);

  // 打开或布局关键依赖变更时同步测量，首帧无闪跳。
  useLayoutEffect(() => {
    if (!open) {
      cancelScheduledMeasure();
      setPos(null);
      return;
    }
    measureNow(false);
  }, [open, drop, align, gapProp, clampSelector, topAlignRef, matchAnchorWidth, maxMenuHeight, repositionOnScroll, recalcKey, measureNow, cancelScheduledMeasure]);

  // 内容尺寸变化（异步列表加载）→ 合批入单帧 measureRafRef 重定位。
  useLayoutEffect(() => {
    if (!open || !elRef.current || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => scheduleMeasure(false));
    ro.observe(elRef.current);
    return () => {
      ro.disconnect();
      cancelScheduledMeasure();
    };
  }, [open, scheduleMeasure, cancelScheduledMeasure]);

  // 浮层首次从 visibility:hidden 切换为 visible 并提交到 DOM 的同一微任务内通知调用方。
  const isVisible = Boolean(open && pos);
  useLayoutEffect(() => {
    if (isVisible) onVisibleRef.current?.();
  }, [isVisible]);

  // 窗口 resize 与（可选）祖先滚动同步：统一收口至单一 measureRafRef。
  useEffect(() => {
    if (!open) return undefined;
    const onResize = () => scheduleMeasure(false);
    window.addEventListener('resize', onResize);

    let onScroll = null;
    if (repositionOnScroll) {
      onScroll = (e) => {
        if (e.target instanceof Node && elRef.current?.contains(e.target)) return;
        const a = anchorRef?.current;
        if (
          e.target === document
          || e.target === window
          || Boolean(a && e.target instanceof Node && typeof e.target.contains === 'function' && e.target.contains(a))
        ) {
          scheduleMeasure(true);
        }
      };
      window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    }

    return () => {
      window.removeEventListener('resize', onResize);
      if (onScroll) window.removeEventListener('scroll', onScroll, { capture: true });
      cancelScheduledMeasure();
    };
  }, [open, anchorRef, repositionOnScroll, scheduleMeasure, cancelScheduledMeasure]);

  // 外部点击（pointerdown，兼容鼠标/触摸与关联 <label>）与 window 捕获阶段 Escape 单层退场。
  useEffect(() => {
    if (!open) return undefined;
    const isIgnoredOpen = () => !!(ignoreOutsideSelector && document.querySelector(ignoreOutsideSelector));
    const onDown = (e) => {
      if (ignoreOutsideSelector && e.target instanceof Element && e.target.closest(ignoreOutsideSelector)) return;
      if (e.target instanceof Element && e.target.closest('[data-cgui-select-listbox="1"], [data-cgui-confirm]')) {
        if (!elRef.current?.contains(e.target)) return;
      }
      if (elRef.current?.contains(e.target)) return;
      if (anchorRef?.current?.contains(e.target)) return;
      if (Array.from(anchorRef?.current?.labels ?? []).some((l) => l.contains(e.target))) return;
      onRequestCloseRef.current?.('outside');
    };
    const onEsc = (e) => {
      if (e.key === 'Escape' && !isImeKeydown(e)) {
        if (disableEscapeClose || document.querySelector('[data-cgui-confirm]') || isIgnoredOpen()) return;
        const lbs = document.querySelectorAll('[data-cgui-select-listbox="1"]');
        const topLb = lbs[lbs.length - 1];
        if (topLb && !elRef.current?.contains(topLb)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat) return;
        onRequestCloseRef.current?.('escape');
      }
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onEsc, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onEsc, true);
    };
  }, [open, anchorRef, ignoreOutsideSelector, disableEscapeClose]);

  if (!open || typeof document === 'undefined' || !document.body) return null;
  const maxWidthStyle = pos?.maxWidth != null
    ? `min(${pos.maxWidth}px, calc(var(--app-w, 100%) - 16px))`
    : 'calc(var(--app-w, 100%) - 16px)';
  const maxHeightStyle = pos?.maxHeight != null
    ? `min(${pos.maxHeight}px, calc(var(--app-h, 100%) - 16px))`
    : 'calc(var(--app-h, 100%) - 16px)';
  const hasInternalScrollShell = /\boverflow-hidden\b/.test(className);
  return createPortal(
    <div
      ref={setMergedRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-testid={testId}
      data-cgui-popover-open="1"
      data-cgui-select-listbox={selectListboxMark}
      onMouseEnter={onMouseEnter || undefined}
      onMouseLeave={onMouseLeave || undefined}
      onClick={onClick || undefined}
      onMouseDown={onMouseDown || undefined}
      onPointerDown={onPointerDown || undefined}
      style={{
        position: 'fixed',
        left: pos ? pos.left : 0,
        top: pos ? pos.top : 0,
        zIndex: 9999,
        visibility: pos ? 'visible' : 'hidden',
        minWidth: pos?.minWidth != null ? `${pos.minWidth}px` : undefined,
        maxWidth: maxWidthStyle,
        maxHeight: maxHeightStyle,
        overflowY: hasInternalScrollShell ? undefined : 'auto',
      }}
      className={`${surfaceClassName ? `${surfaceClassName} ` : ''}${className}`}
    >
      {children}
    </div>,
    document.body,
  );
}
