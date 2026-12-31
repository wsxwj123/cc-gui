import React, { useEffect, useRef } from 'react';
import { beginResizeSession, hasActiveCustomSkin } from '../utils/resizeGuard.js';
import { setLayoutDim } from '../utils/layoutDims.js';
import { showDragBadge, hideDragBadge } from '../hooks/useBoundaryDrag.js';
import {
  CHAT_WIDTH_DRAG_THRESHOLD_PX,
  CHAT_WIDTH_HANDLE_OUTSET_PX,
  CSS_VAR_SINGLE_PANE_CONTENT_MAX,
  DEFAULT_PANE_PAD_PX,
  TURN_SCRUBBER_SAFE_PX,
  applyChatContentWidth,
  applyScopedChatContentWidth,
  clearChatContentWidth,
  clearScopedChatContentWidth,
  restoreScopedChatContentWidth,
  computeResizedChatWidth,
  getEffectiveMaxChatWidth,
  readChatContentWidth,
  writeChatContentWidth,
} from '../utils/chatWidth.js';

// r387: 自定义皮肤下单窗格拖动期的临时 --content-max 内联覆盖（仅挂在 [data-cgui-single-chat="1"] 节点，不触碰根级变量）。
const CSS_VAR_CONTENT_MAX = '--content-max';

// r293: 单窗格消息区隐形左右边界拖柄。
// 1) 覆盖层与消息滚区同层叠加，动态补偿垂直滚动条宽度（offsetWidth - clientWidth），
//    使居中列与消息内容列（px-6 + max-w-[var(--content-max)] mx-auto）严格像素对齐；
// 2) 左右拖柄挂在内容列外侧（-left-[12px] / -right-[12px]，0px 内侵），不遮挡边缘按钮与文字选区，
//    并避让右侧 TurnScrubber（约 24px）与顶栏/底部输入框；
// 3) 拖拽采用 Pointer Events + 3px 激活阈值 + data-cgui-resizing="1"（防 GenUI iframe 吞事件）
//    + rAF 零重渲染写独立 CSS 变量 --cgui-single-pane-content-max + Escape/pointercancel 取消恢复。
// r385 E1: 除单窗格外的分屏窗格也渲染本组件（paneScoped=true）：
// 宽度写入所属窗格壳元素的 --content-max 内联变量，仅影响该窗格正文列，不读写全局宽度存储；
// 退出分屏时清理内联变量，恢复单窗格全局变量语义。
const ChatWidthResizeHandles = React.memo(function ChatWidthResizeHandles({ scrollContainerRef, hasTurnScrubber = false, paneScoped = false }) {
  const overlayRef = useRef(null);
  const colRef = useRef(null);
  const leftHandleRef = useRef(null);
  const rightHandleRef = useRef(null);
  const badgeRef = useRef(null);
  const activeCleanupRef = useRef(null);

  useEffect(() => () => {
    activeCleanupRef.current?.();
  }, []);

  useEffect(() => {
    const onResetAll = () => {
      if (paneScoped) {
        overlayRef.current?.closest?.('[data-cgui-chat-pane-scope="1"]')?.style.removeProperty('--content-max');
        return;
      }
      clearChatContentWidth();
      applyChatContentWidth(null);
      clearScopedChatContentWidth(overlayRef.current?.closest?.('[data-cgui-single-chat="1"]'));
    };
    window.addEventListener('cgui:layout-dims-reset', onResetAll);
    return () => window.removeEventListener('cgui:layout-dims-reset', onResetAll);
  }, [paneScoped]);

  useEffect(() => {
    const root = document.documentElement;
    if (!root || typeof MutationObserver !== 'function') return undefined;
    const syncSkinPriority = () => {
      if (hasActiveCustomSkin()) return;
      if (paneScoped) {
        const scopeEl = overlayRef.current?.closest?.('[data-cgui-chat-pane-scope="1"]');
        const val = scopeEl?.style.getPropertyValue('--content-max');
        if (val && scopeEl?.style.getPropertyPriority('--content-max') === 'important') {
          restoreScopedChatContentWidth(scopeEl, val, '');
        }
        return;
      }
      clearScopedChatContentWidth(overlayRef.current?.closest?.('[data-cgui-single-chat="1"]'));
      applyChatContentWidth(readChatContentWidth());
    };
    const mo = new MutationObserver(syncSkinPriority);
    mo.observe(root, { attributes: true, attributeFilter: ['data-cgui-skin'] });
    return () => mo.disconnect();
  }, [paneScoped]);

  useEffect(() => {
    if (!paneScoped) return undefined;
    const scopeEl = overlayRef.current?.closest?.('[data-cgui-chat-pane-scope="1"]');
    return () => {
      scopeEl?.style.removeProperty('--content-max');
    };
  }, [paneScoped]);

  // 动态补偿滚动条宽 + 在极端窄屏满宽且存在 TurnScrubber 时避让其占用的最右 24px 区域。
  useEffect(() => {
    const syncOverlayGeometry = () => {
      if (document.documentElement.hasAttribute('data-cgui-resizing')) return;
      const overlayEl = overlayRef.current;
      const colEl = colRef.current;
      const rightHandleEl = rightHandleRef.current;
      const scrollEl = scrollContainerRef?.current;
      if (!overlayEl) return;
      const scrollbarW = scrollEl
        ? Math.max(0, scrollEl.offsetWidth - scrollEl.clientWidth)
        : 0;
      overlayEl.style.right = scrollbarW > 0 ? `${scrollbarW}px` : '';

      const leftHandleEl = leftHandleRef.current;
      if (colEl && rightHandleEl) {
        const hasScrubber = Boolean(hasTurnScrubber) || Boolean(
          overlayEl.closest?.('[data-cgui-single-chat="1"]')?.querySelector?.('[data-cgui="turn-scrubber"]'),
        );
        const paneContainerWidth = scrollEl?.clientWidth || overlayEl.clientWidth || 0;
        const effectiveMax = paneContainerWidth > 0
          ? getEffectiveMaxChatWidth(paneContainerWidth, { hasScrubber, panePadPx: DEFAULT_PANE_PAD_PX })
          : 0;
        // r325b: 可用上限 <= MIN_CHAT_CONTENT_WIDTH (480) 时，隐藏并禁用左右拖柄（仅在非拖拽态同步 DOM 样式）
        if (paneContainerWidth > 0 && effectiveMax === null) {
          if (leftHandleEl) {
            leftHandleEl.style.visibility = 'hidden';
            leftHandleEl.style.pointerEvents = 'none';
          }
          rightHandleEl.style.visibility = 'hidden';
          rightHandleEl.style.pointerEvents = 'none';
          return;
        }
        if (leftHandleEl) {
          leftHandleEl.style.visibility = '';
          leftHandleEl.style.pointerEvents = '';
        }
        rightHandleEl.style.visibility = '';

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
    let syncRaf = 0;
    const onResizingGuardedSync = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      if (syncRaf) cancelAnimationFrame(syncRaf);
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
        syncOverlayGeometry();
      });
    };
    const scrollEl = scrollContainerRef?.current;
    const colEl = colRef.current;
    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onResizingGuardedSync);
      if (scrollEl) ro.observe(scrollEl);
      if (colEl) ro.observe(colEl);
    }
    window.addEventListener('resize', onResizingGuardedSync);
    window.addEventListener('cgui:resize-end', syncOverlayGeometry);
    return () => {
      if (syncRaf) cancelAnimationFrame(syncRaf);
      ro?.disconnect();
      window.removeEventListener('resize', onResizingGuardedSync);
      window.removeEventListener('cgui:resize-end', syncOverlayGeometry);
    };
  }, [scrollContainerRef, hasTurnScrubber]);

  const startDrag = (side) => (e) => {
    if (e.pointerType !== 'touch' && (e.button !== 0 || e.ctrlKey)) return;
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
    // 极窄容器下自适应上限 <= MIN_CHAT_CONTENT_WIDTH (480px)：实时二次校验禁止拖拽，保护大屏持久化宽度。
    if (paneContainerWidth > 0 && getEffectiveMaxChatWidth(paneContainerWidth, { hasScrubber, panePadPx: DEFAULT_PANE_PAD_PX }) === null) {
      return;
    }

    let zoom = 1;
    try {
      const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom'));
      if (Number.isFinite(z) && z > 0.2) zoom = z;
    } catch {}

    const handleEl = side === 'left' ? leftHandleRef.current : rightHandleRef.current;
    const singleChatEl = overlayEl?.closest?.('[data-cgui-single-chat="1"]') || null;
    const paneScopeEl = paneScoped ? (overlayEl?.closest?.('[data-cgui-chat-pane-scope="1"]') || null) : null;
    const badgeEl = badgeRef.current;
    // r387: 自定义皮肤下拖动改为目标节点内联 !important（压过皮肤样式表 important），
    // 不再逐帧改写全局 CSSOM 槽位；松手后恢复原内联状态交还皮肤层叠规则。
    const useCustomSkin = hasActiveCustomSkin();
    const writePriority = useCustomSkin ? 'important' : '';
    const prevSingleMax = singleChatEl ? singleChatEl.style.getPropertyValue(CSS_VAR_SINGLE_PANE_CONTENT_MAX) : '';
    const prevSingleMaxPrio = singleChatEl ? singleChatEl.style.getPropertyPriority(CSS_VAR_SINGLE_PANE_CONTENT_MAX) : '';
    const prevContentMax = singleChatEl ? singleChatEl.style.getPropertyValue(CSS_VAR_CONTENT_MAX) : '';
    const prevContentMaxPrio = singleChatEl ? singleChatEl.style.getPropertyPriority(CSS_VAR_CONTENT_MAX) : '';
    const prevBadgeOpacity = badgeEl ? badgeEl.style.getPropertyValue('opacity') : '';
    const prevBadgeOpacityPrio = badgeEl ? badgeEl.style.getPropertyPriority('opacity') : '';
    const prevScopeMax = paneScopeEl ? paneScopeEl.style.getPropertyValue('--content-max') : '';
    const prevScopeMaxPrio = paneScopeEl ? paneScopeEl.style.getPropertyPriority('--content-max') : '';
    const pointerId = e.pointerId;
    try { handleEl?.setPointerCapture?.(pointerId); } catch {}
    const startX = e.clientX;
    let lastClientX = e.clientX;
    let lastClientY = e.clientY;
    let latestW = Math.round(startW);
    let isDragging = false;
    let rafId = 0;
    let finished = false;
    let resizeSession = null;

    const showBadge = () => {
      if (!badgeEl) return;
      badgeEl.textContent = `${latestW}px`;
      badgeEl.classList.add('visible');
    };
    const hideBadge = () => {
      if (!badgeEl) return;
      badgeEl.classList.remove('visible');
      badgeEl.textContent = '';
      if (useCustomSkin) {
        if (prevBadgeOpacity) badgeEl.style.setProperty('opacity', prevBadgeOpacity, prevBadgeOpacityPrio);
        else badgeEl.style.removeProperty('opacity');
      }
    };

    const enterDrag = () => {
      if (isDragging) return;
      isDragging = true;
      handleEl?.classList.add('dragging');
      resizeSession = beginResizeSession({ cursor: 'col-resize' });
      if (useCustomSkin) badgeEl?.style.setProperty('opacity', '1', 'important');
      showBadge();
      showDragBadge(`${latestW} px`, lastClientX, lastClientY);
    };

    const flushFrame = () => {
      rafId = 0;
      if (paneScoped) {
        applyScopedChatContentWidth(paneScopeEl, latestW, writePriority);
      } else if (useCustomSkin) {
        if (singleChatEl) applyScopedChatContentWidth(singleChatEl, latestW, 'important');
      } else if (singleChatEl) {
        singleChatEl.style.setProperty(CSS_VAR_SINGLE_PANE_CONTENT_MAX, `${latestW}px`);
      }
      showBadge();
      showDragBadge(`${latestW} px`, lastClientX, lastClientY);
    };

    const onPointerMove = (ev) => {
      if (ev.pointerId !== pointerId) return;
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      const rawDx = ev.clientX - startX;
      if (!isDragging && Math.abs(rawDx) < CHAT_WIDTH_DRAG_THRESHOLD_PX) return;
      const delta = rawDx / zoom;
      const nextW = computeResizedChatWidth({
        side,
        startWidth: startW,
        deltaPx: delta,
        paneWidth: paneContainerWidth,
        panePadPx: DEFAULT_PANE_PAD_PX,
        hasScrubber,
      });
      if (nextW === null) return;
      latestW = nextW;
      enterDrag();
      if (!rafId) rafId = requestAnimationFrame(flushFrame);
    };

    const restoreSingleChatInline = () => {
      if (!singleChatEl) return;
      if (prevSingleMax) singleChatEl.style.setProperty(CSS_VAR_SINGLE_PANE_CONTENT_MAX, prevSingleMax, prevSingleMaxPrio);
      else singleChatEl.style.removeProperty(CSS_VAR_SINGLE_PANE_CONTENT_MAX);
    };

    const restoreScopeInline = () => {
      if (!paneScopeEl) return;
      restoreScopedChatContentWidth(paneScopeEl, prevScopeMax, prevScopeMaxPrio);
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
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('keydown', onKeyDown, true);
      try { handleEl?.releasePointerCapture?.(pointerId); } catch {}
      hideDragBadge();
      if (activeCleanupRef.current === abortCleanup) activeCleanupRef.current = null;

      if (!isDragging) return;

      const committed = !restore && commit && latestW !== Math.round(startW);
      if (committed) {
        if (paneScoped) {
          applyScopedChatContentWidth(paneScopeEl, latestW, writePriority);
        } else {
          applyChatContentWidth(latestW, undefined, writePriority);
          if (useCustomSkin && singleChatEl) applyScopedChatContentWidth(singleChatEl, latestW, 'important');
          writeChatContentWidth(latestW);
          setLayoutDim('proseW', latestW);
        }
      } else if (paneScoped) {
        restoreScopeInline();
      } else if (useCustomSkin) {
        if (singleChatEl) restoreScopedChatContentWidth(singleChatEl, prevContentMax, prevContentMaxPrio);
      } else {
        restoreSingleChatInline();
      }
      hideBadge();

      handleEl?.classList.remove('dragging');
      resizeSession?.release();
      resizeSession = null;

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
      cleanup({ restore: true });
    };

    const onVisibilityChange = () => {
      if (document.hidden) abortCleanup();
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
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('keydown', onKeyDown, true);
  };

  const handleReset = (e) => {
    e.preventDefault();
    e.stopPropagation();
    activeCleanupRef.current?.();
    if (paneScoped) {
      overlayRef.current?.closest?.('[data-cgui-chat-pane-scope="1"]')?.style.removeProperty('--content-max');
      try {
        window.dispatchEvent(new Event('cgui:resize-end'));
      } catch {}
      return;
    }
    clearChatContentWidth();
    applyChatContentWidth(null);
    setLayoutDim('proseW', null);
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
