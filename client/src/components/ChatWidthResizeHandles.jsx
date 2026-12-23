import React, { useEffect, useRef } from 'react';
import {
  applyChatContentWidth,
  clearChatContentWidth,
  computeResizedChatWidth,
  writeChatContentWidth,
} from '../utils/chatWidth.js';

// r293: 单窗格消息区隐形左右边界拖柄。
// 挂在消息滚动区的父级 relative 包裹层内，不随内容滚出视口；与消息内层
// `px-6` + `max-w-[var(--content-max)] mx-auto` 同宽同中心对齐，左右拖柄各外偏 -7px，
// 既贴合内容列边界又留足右侧 17px 以上安全距离，绝不遮挡顶部工具栏、底部输入框与最右滚动条。
// 拖动期间仅通过 rAF 直接写 DOM（--content-max 与宽度提示文本），0 次 React 重渲染。
const ChatWidthResizeHandles = React.memo(function ChatWidthResizeHandles({ scrollContainerRef }) {
  const colRef = useRef(null);
  const leftHandleRef = useRef(null);
  const rightHandleRef = useRef(null);
  const badgeRef = useRef(null);
  const activeCleanupRef = useRef(null);

  useEffect(() => () => {
    activeCleanupRef.current?.();
  }, []);

  const startDrag = (side) => (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    activeCleanupRef.current?.();

    const colEl = colRef.current;
    if (!colEl) return;
    // offsetWidth 与 clientWidth 在 Chromium / macOS WKWebView 下均为布局 px，与 dx / zoom 同空间。
    const startW = colEl.offsetWidth;
    if (!Number.isFinite(startW) || startW <= 0) return;

    const paneContainerWidth = scrollContainerRef?.current?.clientWidth
      || colEl.parentElement?.clientWidth
      || 0;

    let zoom = 1;
    try {
      const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom'));
      if (Number.isFinite(z) && z > 0.2) zoom = z;
    } catch {}

    const handleEl = side === 'left' ? leftHandleRef.current : rightHandleRef.current;
    const badgeEl = badgeRef.current;
    const startX = e.clientX;
    let latestW = Math.round(startW);
    let hasMoved = false;
    let rafId = 0;
    let finished = false;

    handleEl?.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const showBadge = (w) => {
      if (!badgeEl) return;
      badgeEl.textContent = `${w}px`;
      badgeEl.classList.add('visible');
    };

    const flushFrame = () => {
      rafId = 0;
      document.documentElement.style.setProperty('--content-max', `${latestW}px`);
      showBadge(latestW);
    };

    const onMove = (ev) => {
      const rawDx = ev.clientX - startX;
      if (!hasMoved && Math.abs(rawDx) < 1) return;
      hasMoved = true;
      const delta = rawDx / zoom;
      const nextW = computeResizedChatWidth({
        side,
        startWidth: startW,
        deltaPx: delta,
        paneWidth: paneContainerWidth,
      });
      if (nextW === null) return;
      latestW = nextW;
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
    };

    const cleanup = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('pointerup', onUp);
      window.removeEventListener('blur', onUp);
      handleEl?.classList.remove('dragging');
      badgeEl?.classList.remove('visible');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      if (activeCleanupRef.current === abortCleanup) activeCleanupRef.current = null;
    };

    const abortCleanup = () => {
      if (finished) return;
      finished = true;
      cleanup();
    };

    const onUp = () => {
      if (finished) return;
      finished = true;
      cleanup();
      if (hasMoved) {
        applyChatContentWidth(latestW);
        writeChatContentWidth(latestW);
      }
    };

    activeCleanupRef.current = abortCleanup;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('pointerup', onUp);
    window.addEventListener('blur', onUp);
  };

  const handleReset = (e) => {
    e.preventDefault();
    e.stopPropagation();
    activeCleanupRef.current?.();
    clearChatContentWidth();
    applyChatContentWidth(null);
  };

  return (
    <div className="pointer-events-none absolute inset-0 z-20 px-6 overflow-hidden">
      <div ref={colRef} className="relative h-full max-w-[var(--content-max)] mx-auto">
        <div
          ref={leftHandleRef}
          data-testid="chat-width-handle-left"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整消息区宽度（左边界），双击恢复默认"
          title="拖动调整消息宽度，双击恢复默认"
          onMouseDown={startDrag('left')}
          onDoubleClick={handleReset}
          className="cgui-chat-width-handle pointer-events-auto absolute inset-y-0 -left-[7px] w-[14px] cursor-col-resize"
        />
        <div
          ref={rightHandleRef}
          data-testid="chat-width-handle-right"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整消息区宽度（右边界），双击恢复默认"
          title="拖动调整消息宽度，双击恢复默认"
          onMouseDown={startDrag('right')}
          onDoubleClick={handleReset}
          className="cgui-chat-width-handle pointer-events-auto absolute inset-y-0 -right-[7px] w-[14px] cursor-col-resize"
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
