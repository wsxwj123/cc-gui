// r347: 底部居中悬浮标注工具条（浏览器预览 & 图片预览共用，280px 窄分屏紧凑折行零溢出）
import React from 'react';
import {
  MousePointerClick,
  Pencil,
  Send,
  Square,
  Trash2,
  Type,
  X,
} from './Icon.jsx';

export function FloatingAnnotationToolbar({
  session = null,
  open: openProp,
  supportsElementSelect: supportsSelectProp,
  activeTool: activeToolProp,
  itemCount: itemCountProp,
  onSelectTool: onSelectToolProp,
  onClear: onClearProp,
  onSend: onSendProp,
  onClose: onCloseProp,
}) {
  const open = openProp !== undefined ? openProp : Boolean(session?.toolbarOpen);
  const supportsElementSelect = supportsSelectProp !== undefined
    ? supportsSelectProp
    : (session ? Boolean(session.supportsElementSelect) : true);
  const activeTool = activeToolProp !== undefined ? activeToolProp : (session?.activeTool ?? null);
  const itemCount = itemCountProp !== undefined ? itemCountProp : (Array.isArray(session?.items) ? session.items.length : 0);
  const onSelectTool = onSelectToolProp || session?.selectTool;
  const onClear = onClearProp || session?.clearAll;
  const onSend = onSendProp || session?.sendAnnotations;
  const onClose = onCloseProp || session?.closeToolbar;

  if (!open) return null;

  const toolBtnCls = (active) => (
    `inline-flex items-center justify-center w-7 h-7 rounded-full transition-colors shrink-0 ${
      active
        ? 'bg-accent text-on-accent shadow-xs'
        : 'text-ink-muted hover:text-ink hover:bg-canvas-deep/60'
    }`
  );

  return (
    <div
      data-testid="visual-anno-toolbar"
      role="toolbar"
      aria-label="可视化画布标注工具条"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="pointer-events-auto absolute bottom-3 left-1/2 -translate-x-1/2 z-[45] max-w-[calc(100%-16px)] flex flex-wrap items-center justify-center gap-0.5 px-1.5 py-1 rounded-full border border-canvas-deep/90 bg-canvas/95 backdrop-blur-md shadow-lg"
    >
      {supportsElementSelect && (
        <button
          type="button"
          data-testid="visual-anno-tool-select"
          aria-pressed={activeTool === 'select' ? 'true' : 'false'}
          aria-label="指针选元素"
          title="指针选元素"
          onClick={() => onSelectTool?.('select')}
          className={toolBtnCls(activeTool === 'select')}
        >
          <MousePointerClick size={14} />
        </button>
      )}

      <button
        type="button"
        data-testid="visual-anno-tool-brush"
        aria-pressed={activeTool === 'brush' ? 'true' : 'false'}
        aria-label="自由画笔"
        title="自由画笔"
        onClick={() => onSelectTool?.('brush')}
        className={toolBtnCls(activeTool === 'brush')}
      >
        <Pencil size={14} />
      </button>

      <button
        type="button"
        data-testid="visual-anno-tool-rect"
        aria-pressed={activeTool === 'rect' ? 'true' : 'false'}
        aria-label="矩形框选"
        title="矩形框选"
        onClick={() => onSelectTool?.('rect')}
        className={toolBtnCls(activeTool === 'rect')}
      >
        <Square size={14} />
      </button>

      <button
        type="button"
        data-testid="visual-anno-tool-text"
        aria-pressed={activeTool === 'text' ? 'true' : 'false'}
        aria-label="文字标注"
        title="文字标注 (T)"
        onClick={() => onSelectTool?.('text')}
        className={toolBtnCls(activeTool === 'text')}
      >
        <Type size={14} />
      </button>

      {/* 极简态硬规：仅存在 >=1 条标注项时渲染清空与 Send 按钮 */}
      {itemCount > 0 && (
        <>
          <span className="w-px h-4 bg-canvas-deep mx-0.5 shrink-0" aria-hidden="true" />
          <button
            type="button"
            data-testid="visual-anno-clear-btn"
            aria-label="清空标注"
            title="清空全部标注"
            onClick={() => onClear?.()}
            className="inline-flex items-center justify-center w-7 h-7 rounded-full text-ink-muted hover:text-error hover:bg-error/10 transition-colors shrink-0"
          >
            <Trash2 size={14} />
          </button>
          <button
            type="button"
            data-testid="visual-anno-send-btn"
            aria-label="发送标注"
            title="发送标注给 AI"
            onClick={() => onSend?.()}
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-full bg-accent text-on-accent hover:bg-accent/90 text-[0.75rem] font-medium transition-colors shrink-0"
          >
            <Send size={12} />
            <span>Send</span>
          </button>
        </>
      )}

      <span className="w-px h-4 bg-canvas-deep mx-0.5 shrink-0" aria-hidden="true" />
      <button
        type="button"
        data-testid="visual-anno-close-btn"
        aria-label="关闭标注工具条"
        title="关闭标注工具条（保留左侧芯片）"
        onClick={() => onClose?.()}
        className="inline-flex items-center justify-center w-7 h-7 rounded-full text-ink-faint hover:text-ink hover:bg-canvas-deep/60 transition-colors shrink-0"
      >
        <X size={14} />
      </button>
    </div>
  );
}
