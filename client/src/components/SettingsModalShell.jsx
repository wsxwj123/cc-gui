// r349 M2: 1020×680 居中悬浮圆角设置中心壳体（createPortal 到 document.body，z-[8000]）。
// 关键守卫：
// 1. 纯 opacity 淡入（零残余 transform/filter，绝不困住内部 fixed/sticky）；
// 2. 右下角双轴 ×2 拖拽缩放手柄 + 双击复位 1020×680，矮窗/窄窗最小尺寸自动安全收缩，<768px 自动全屏；
// 3. 打开期屏蔽底层工作区快捷键 Cmd/Ctrl+1..9、Cmd/Ctrl+J、Cmd/Ctrl+\、Cmd/Ctrl+N；
// 4. Esc 捕获先过 isImeKeydown(e)，严格让行更高层模态/确认框/弹层/热键录制；
// 5. 关闭前检查 Provider 表单脏状态（window.__cguiProviderFormDirty）。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from './Icon.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { isImeKeydown } from '../utils/imeGuard.js';
import { getLayoutDim, useBoundaryDrag } from '../hooks/useBoundaryDrag.js';

const HIGHER_OVERLAY_SELECTOR = [
  '[data-cgui-confirm="1"]',
  '[data-cgui-confirm]',
  '[data-cgui-submodal="1"]',
  '[data-cgui-skin-dialog]',
  '[data-cgui-popover-open="1"]',
  '[data-cgui-model-pick="1"]',
  '[data-cgui-modelpick]',
  '[data-cgui-recording-hotkey="1"]',
].join(', ');

const DEFAULT_MODAL_W = 1020;
const DEFAULT_MODAL_H = 680;

export function SettingsModalShell({ open, onClose, isMobile = false, children }) {
  const panelRef = useRef(null);
  const [modalSize, setModalSize] = useState(() => ({
    w: getLayoutDim('setModalW', DEFAULT_MODAL_W),
    h: getLayoutDim('setModalH', DEFAULT_MODAL_H),
  }));

  const tryClose = useCallback(async () => {
    if (window.__cguiProviderFormDirty) {
      const ok = await confirmDialog('Provider 表单有未保存的输入，关闭将丢弃。仍要关闭？', {
        danger: true,
        confirmText: '丢弃并关闭',
      });
      if (!ok) return;
      window.__cguiProviderFormDirty = false;
    }
    onClose?.();
  }, [onClose]);

  const tryCloseRef = useRef(tryClose);
  tryCloseRef.current = tryClose;

  // 响应「重置列宽」一键复位居中设置面板尺寸
  useEffect(() => {
    const onResetDims = () => {
      setModalSize({ w: DEFAULT_MODAL_W, h: DEFAULT_MODAL_H });
      if (panelRef.current?.style) {
        panelRef.current.style.setProperty('--cgui-dim-set-modal-w', `${DEFAULT_MODAL_W}px`);
        panelRef.current.style.setProperty('--cgui-dim-set-modal-h', `${DEFAULT_MODAL_H}px`);
      }
    };
    window.addEventListener('cgui:layout-dims-reset', onResetDims);
    return () => window.removeEventListener('cgui:layout-dims-reset', onResetDims);
  }, []);

  // 打开期键盘门控：屏蔽底层全局快捷键 + Esc 单层退场（含 IME 与高层浮层让行）
  useEffect(() => {
    if (!open) return undefined;
    const onSettingsModalKeydown = (e) => {
      if (isImeKeydown(e)) return;

      const meta = e.metaKey || e.ctrlKey;
      // 屏蔽底层工作区全局快捷键 Cmd/Ctrl+1..9、Cmd/Ctrl+J、Cmd/Ctrl+\、Cmd/Ctrl+N
      if (meta && !e.shiftKey && !e.altKey) {
        const keyLower = String(e.key || '').toLowerCase();
        if (keyLower === ',') {
          e.preventDefault();
          e.stopPropagation();
          void tryCloseRef.current?.();
          return;
        }
        if (/^[1-9]$/.test(e.key) || keyLower === 'j' || e.key === '\\' || keyLower === 'n') {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }

      if (e.key !== 'Escape' || e.repeat) return;
      if (document.querySelector(HIGHER_OVERLAY_SELECTOR)) return;
      e.stopPropagation();
      void tryCloseRef.current?.();
    };
    window.addEventListener('keydown', onSettingsModalKeydown, true);
    return () => window.removeEventListener('keydown', onSettingsModalKeydown, true);
  }, [open]);

  const viewportMaxW = typeof window !== 'undefined' ? Math.max(680, window.innerWidth - 56) : 1600;
  const viewportMaxH = typeof window !== 'undefined' ? Math.max(460, window.innerHeight - 56) : 1200;

  const { handleProps: resizeGripProps } = useBoundaryDrag({
    axis: 'xy',
    dimKey: 'setModalW',
    dimKeyY: 'setModalH',
    cssVar: '--cgui-dim-set-modal-w',
    cssVarY: '--cgui-dim-set-modal-h',
    targetRef: panelRef,
    min: 680,
    max: Math.min(1600, viewportMaxW),
    minY: 460,
    maxY: Math.min(1200, viewportMaxH),
    defaultValue: DEFAULT_MODAL_W,
    defaultValueY: DEFAULT_MODAL_H,
    scaleX: 2,
    scaleY: 2,
    cursor: 'nwse-resize',
    getStartValue: () => {
      const rect = panelRef.current?.getBoundingClientRect();
      return rect?.width ? Math.round(rect.width) : modalSize.w;
    },
    getStartValueY: () => {
      const rect = panelRef.current?.getBoundingClientRect();
      return rect?.height ? Math.round(rect.height) : modalSize.h;
    },
    onCommit: (nextW, nextH) => setModalSize({ w: nextW, h: nextH }),
    onReset: (defW, defH) => setModalSize({ w: defW, h: defH }),
  });

  if (!open || typeof document === 'undefined' || !document.body) return null;

  const panelStyle = isMobile
    ? {
        width: 'var(--app-w, 100vw)',
        height: 'var(--app-h, 100dvh)',
        borderRadius: 0,
      }
    : {
        '--cgui-dim-set-modal-w': `${modalSize.w}px`,
        '--cgui-dim-set-modal-h': `${modalSize.h}px`,
        width: 'min(var(--cgui-dim-set-modal-w, 1020px), calc(var(--app-w, 100vw) - 56px))',
        height: 'min(var(--cgui-dim-set-modal-h, 680px), calc(var(--app-h, 100dvh) - 56px))',
        minWidth: 'min(680px, calc(var(--app-w, 100vw) - 32px))',
        minHeight: 'min(460px, calc(var(--app-h, 100dvh) - 32px))',
      };

  return createPortal(
    <div
      data-cgui-settings-modal="1"
      data-testid="settings-modal-overlay"
      role="presentation"
      onClick={() => { void tryClose(); }}
      className={`fixed inset-0 z-[8000] flex items-center justify-center bg-black/30 backdrop-blur-[3.5px] cgui-settings-fade-in ${
        isMobile ? 'p-0' : 'p-4 md:p-7'
      }`}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="设置中心"
        data-testid="settings-modal-panel"
        style={panelStyle}
        onClick={(e) => e.stopPropagation()}
        className={`relative flex flex-col overflow-hidden bg-canvas border border-canvas-deep text-ink ${
          isMobile ? 'rounded-none border-0' : 'rounded-[16px] shadow-[0_28px_80px_rgba(0,0,0,0.24),0_4px_16px_rgba(0,0,0,0.08)]'
        }`}
      >
        <button
          type="button"
          data-testid="settings-close-btn"
          aria-label="关闭设置"
          title="关闭设置 (Esc)"
          onClick={() => { void tryClose(); }}
          className="absolute top-2.5 right-3 z-20 w-7 h-7 rounded-control inline-flex items-center justify-center text-ink-muted hover:text-ink cg-hover transition-colors"
        >
          <X size={15} />
        </button>

        <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden">
          {children}
        </div>

        {!isMobile && (
          <div
            role="separator"
            aria-label="拖动调整设置窗口尺寸（双击复位）"
            data-testid="settings-modal-resize-grip"
            title="拖动调整设置窗口尺寸（双击复位为 1020×680）"
            {...resizeGripProps}
            className="absolute right-0 bottom-0 z-30 w-4 h-4 cursor-nwse-resize select-none touch-action-none flex items-end justify-end p-1 text-ink-ghost hover:text-[var(--cgui-brand)] transition-colors"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M9 1L1 9M9 5L5 9" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
            </svg>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
