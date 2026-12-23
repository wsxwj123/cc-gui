import React, { useEffect, useRef } from 'react';
import {
  CHAT_WIDTH_DRAG_THRESHOLD_PX,
  CHAT_WIDTH_HANDLE_OUTSET_PX,
  CSS_VAR_SINGLE_PANE_CONTENT_MAX,
  DEFAULT_PANE_PAD_PX,
  TURN_SCRUBBER_SAFE_PX,
  applyChatContentWidth,
  clearChatContentWidth,
  computeResizedChatWidth,
  getMaxAllowedChatWidth,
  writeChatContentWidth,
} from '../utils/chatWidth.js';

// r293: 单窗格消息区隐形左右边界拖柄。
// 1) 覆盖层与消息滚区同层叠加，动态补偿垂直滚动条宽度（offsetWidth - clientWidth），
//    使居中列与消息内容列（px-6 + max-w-[var(--content-max)] mx-auto）严格像素对齐；
// 2) 左右拖柄挂在内容列外侧（-left-[12px] / -right-[12px]，0px 内侵），不遮挡边缘按钮与文字选区，
//    并避让右侧 TurnScrubber（约 24px）与顶栏/底部输入框；
// 3) 拖拽采用 Pointer Events + 3px 激活阈值 + data-cgui-resizing="1"（防 GenUI iframe 吞事件）
//    + rAF 零重渲染写独立 CSS 变量 --cgui-single-pane-content-max + Escape/pointercancel 取消恢复。
const ChatWidthResizeHandles = React.memo(function ChatWidthResizeHandles({ scrollContainerRef, hasTurnScrubber = false }) {
  const overlayRef = useRef(null);
  const colRef = useRef(null);
  const leftHandleRef = useRef(null);
  const rightHandleRef = useRef(null);
  const badgeRef = useRef(null);
  const activeCleanupRef = useRef(null);

  useEffect(() => () => {
    activeCleanupRef.current?.();
  }, []);

  // 动态补偿滚动条宽 + 在极端窄屏满宽且存在 TurnScrubber 时避让其占用的最右 24px 区域。
  useEffect(() => {
    const syncOverlayGeometry = () => {
      const overlayEl = overlayRef.current;
      const colEl = colRef.current;
      const rightHandleEl = rightHandleRef.current;
      const scrollEl = scrollContainerRef?.current;
      if (!overlayEl) return;
      const scrollbarW = scrollEl
        ? Math.max(0, scrollEl.offsetWidth - scrollEl.clientWidth)
        : 0;
      overlayEl.style.right = scrollbarW > 0 ? `${scrollbarW}px` : '';

      if (colEl && rightHandleEl) {
        const hasScrubber = Boolean(hasTurnScrubber) || Boolean(
          overlayEl.closest?.('[data-cgui-single-chat="1"]')?.querySelector?.('[data-cgui="turn-scrubber"]'),
        );
        // r299: 右侧可用间隙须计入被 overlayEl.style.right 扣掉的垂直滚动条宽；
        // 严禁把右拖柄向内推入内容列（0px 内侵），外侧间隙放不下 12px 时只在外侧缩窄或隐藏右拖柄，
        // 绝不遮挡消息右侧按钮（如「重做这条回复」「分叉」），也不盖住 TurnScrubber。
        const rightGap = Math.max(0, (overlayEl.clientWidth - colEl.offsetWidth) / 2) + scrollbarW;
        const availableOuterGap = rightGap - TURN_SCRUBBER_SAFE_PX;
        if (hasScrubber && availableOuterGap < CHAT_WIDTH_HANDLE_OUTSET_PX) {
          const outerW = Math.max(0, Math.floor(availableOuterGap));
          if (outerW <= 0) {
            rightHandleEl.style.right = '0px';
            rightHandleEl.style.width = '0px';
            rightHandleEl.style.pointerEvents = 'none';
          } else {
            rightHandleEl.style.right = `${-outerW}px`;
            rightHandleEl.style.width = `${outerW}px`;
            rightHandleEl.style.pointerEvents = '';
          }
        } else {
          rightHandleEl.style.right = '';
          rightHandleEl.style.width = '';
          rightHandleEl.style.pointerEvents = '';
        }
      }
    };

    syncOverlayGeometry();
    const scrollEl = scrollContainerRef?.current;
    const colEl = colRef.current;
    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncOverlayGeometry);
      if (scrollEl) ro.observe(scrollEl);
      if (colEl) ro.observe(colEl);
    }
    window.addEventListener('resize', syncOverlayGeometry);
    window.addEventListener('cgui:resize-end', syncOverlayGeometry);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncOverlayGeometry);
      window.removeEventListener('cgui:resize-end', syncOverlayGeometry);
    };
  }, [scrollContainerRef, hasTurnScrubber]);

  const startDrag = (side) => (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    activeCleanupRef.current?.();

    const colEl = colRef.current;
    const overlayEl = overlayRef.current;
    if (!colEl) return;
    // offsetWidth / clientWidth 在 Chromium 与 macOS WKWebView 下均为布局 px，与 dx / zoom 同空间。
    const startW = colEl.offsetWidth;
    if (!Number.isFinite(startW) || startW <= 0) return;

    const scrollEl = scrollContainerRef?.current;
    const paneContainerWidth = scrollEl?.clientWidth || overlayEl?.clientWidth || 0;
    const hasScrubber = Boolean(hasTurnScrubber) || Boolean(
      overlayEl?.closest?.('[data-cgui-single-chat="1"]')?.querySelector?.('[data-cgui="turn-scrubber"]'),
    );
    // 有 TurnScrubber 时对称预留 TurnScrubber（24px）+ 外挂右拖柄（12px）的槽位，防止拉满后重叠；
    // 无 TurnScrubber 时精确对齐容器真实 px-6（两侧合计 48px）。
    const effectivePadPx = hasScrubber
      ? Math.max(DEFAULT_PANE_PAD_PX, (TURN_SCRUBBER_SAFE_PX + CHAT_WIDTH_HANDLE_OUTSET_PX) * 2)
      : DEFAULT_PANE_PAD_PX;

    // 极窄视口下可用宽度不足 MIN_CHAT_CONTENT_WIDTH(480px)：禁止拖拽，避免覆盖用户在大屏保存的宽度。
    if (paneContainerWidth > 0 && getMaxAllowedChatWidth(paneContainerWidth, effectivePadPx) === null) {
      return;
    }

    let zoom = 1;
    try {
      const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom'));
      if (Number.isFinite(z) && z > 0.2) zoom = z;
    } catch {}

    const handleEl = side === 'left' ? leftHandleRef.current : rightHandleRef.current;
    const badgeEl = badgeRef.current;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const prevCustomWidth = document.documentElement.style.getPropertyValue(CSS_VAR_SINGLE_PANE_CONTENT_MAX);
    const prevBodyCursor = document.body.style.cursor;
    const prevBodyUserSelect = document.body.style.userSelect;
    let latestW = Math.round(startW);
    let isDragging = false;
    let rafId = 0;
    let finished = false;

    const showBadge = (w) => {
      if (!badgeEl) return;
      badgeEl.textContent = `${w}px`;
      badgeEl.classList.add('visible');
    };

    const restoreBeforeDrag = () => {
      try {
        if (prevCustomWidth) {
          document.documentElement.style.setProperty(CSS_VAR_SINGLE_PANE_CONTENT_MAX, prevCustomWidth);
        } else {
          document.documentElement.style.removeProperty(CSS_VAR_SINGLE_PANE_CONTENT_MAX);
        }
      } catch {}
    };

    const enterDrag = () => {
      if (isDragging) return;
      isDragging = true;
      document.documentElement.setAttribute('data-cgui-resizing', '1');
      handleEl?.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    };

    const flushFrame = () => {
      rafId = 0;
      document.documentElement.style.setProperty(CSS_VAR_SINGLE_PANE_CONTENT_MAX, `${latestW}px`);
      showBadge(latestW);
    };

    const onPointerMove = (ev) => {
      if (ev.pointerId !== pointerId) return;
      const rawDx = ev.clientX - startX;
      if (!isDragging && Math.abs(rawDx) < CHAT_WIDTH_DRAG_THRESHOLD_PX) return;
      const delta = rawDx / zoom;
      const nextW = computeResizedChatWidth({
        side,
        startWidth: startW,
        deltaPx: delta,
        paneWidth: paneContainerWidth,
        panePadPx: effectivePadPx,
      });
      if (nextW === null) return;
      enterDrag();
      latestW = nextW;
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
    };

    const cleanup = ({ restore = false, commit = false } = {}) => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown, true);
      if (activeCleanupRef.current === abortCleanup) activeCleanupRef.current = null;

      if (!isDragging) return;

      handleEl?.classList.remove('dragging');
      badgeEl?.classList.remove('visible');
      document.documentElement.removeAttribute('data-cgui-resizing');
      document.body.style.cursor = prevBodyCursor;
      document.body.style.userSelect = prevBodyUserSelect;

      if (restore) {
        restoreBeforeDrag();
      } else if (commit) {
        applyChatContentWidth(latestW);
        writeChatContentWidth(latestW);
      }

      try {
        window.dispatchEvent(new Event('cgui:resize-end'));
      } catch {}
    };

    const abortCleanup = () => {
      if (finished) return;
      finished = true;
      cleanup({ restore: true });
    };

    const onPointerUp = (ev) => {
      if (ev.pointerId !== pointerId) return;
      if (finished) return;
      finished = true;
      cleanup({ commit: true });
    };

    const onBlur = () => {
      if (finished) return;
      finished = true;
      cleanup({ commit: true });
    };

    const onPointerCancel = (ev) => {
      if (ev.pointerId !== pointerId) return;
      if (finished) return;
      finished = true;
      cleanup({ restore: true });
    };

    const onKeyDown = (ev) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      if (finished) return;
      finished = true;
      cleanup({ restore: true });
    };

    activeCleanupRef.current = abortCleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown, true);
  };

  const handleReset = (e) => {
    e.preventDefault();
    e.stopPropagation();
    activeCleanupRef.current?.();
    clearChatContentWidth();
    applyChatContentWidth(null);
    try {
      window.dispatchEvent(new Event('cgui:resize-end'));
    } catch {}
  };

  return (
    <div ref={overlayRef} className="pointer-events-none absolute inset-0 z-20 px-6 overflow-hidden">
      <div ref={colRef} className="relative h-full max-w-[var(--content-max)] mx-auto">
        <div
          ref={leftHandleRef}
          data-testid="chat-width-handle-left"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整消息区宽度（左边界），双击恢复默认"
          title="拖动调整消息宽度，双击恢复默认"
          onPointerDown={startDrag('left')}
          onDoubleClick={handleReset}
          className="cgui-chat-width-handle pointer-events-auto absolute inset-y-0 -left-[12px] w-[12px] cursor-col-resize"
        />
        <div
          ref={rightHandleRef}
          data-testid="chat-width-handle-right"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整消息区宽度（右边界），双击恢复默认"
          title="拖动调整消息宽度，双击恢复默认"
          onPointerDown={startDrag('right')}
          onDoubleClick={handleReset}
          className="cgui-chat-width-handle pointer-events-auto absolute inset-y-0 -right-[12px] w-[12px] cursor-col-resize"
        />
        <div
          ref={badgeRef}
          data-testid="chat-width-indicator"
          className="cgui-chat-width-badge pointer-events-none"
        />
      </div>
    </div>
  );
});

export default ChatWidthResizeHandles;
