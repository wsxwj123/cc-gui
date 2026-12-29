// r347: 统一可视化标注交互与矢量叠加层（零打扰穿透、Pointer Events 触屏防误滚、#N 稳定序号、就地白色气泡与 T 文字框）
import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ExternalLink,
  RefreshCw,
  ShieldAlert,
  X,
} from './Icon.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';

function clamp01(v) {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

export function VisualAnnotationCanvas({
  session,
  /** 仅在 pointer select 模式下对受控 Chrome 实时画布由外部处理点选，传 onSelectClick(normX, normY, clientX, clientY) */
  onSelectClick = null,
  /** 当外部有磁盘热刷新待确认通知时传入 */
  refreshPending = false,
  onConfirmRefresh = null,
  /** 一键切换至实时画布按钮文案 */
  switchCanvasLabel = '切至画布模式',
  /** 允许在外部控制 overlay 是否接管 select 点击（例如 iframe 内部直接点击时 overlay 在 select 态可保持 pointer-events: none） */
  passthroughSelect = false,
}) {
  const {
    toolbarOpen,
    activeTool,
    items,
    activeItem,
    setActiveItemId,
    pendingTextAnchor,
    setPendingTextAnchor,
    viewportDrifted,
    driftReason,
    failClosedNotice,
    setFailClosedNotice,
    hostSwitchNotice,
    setHostSwitchNotice,
    readonlyNotice,
    isPixelHost,
    addFreehandItem,
    updateItemNote,
    onSwitchToCanvas,
  } = session;

  const overlayRef = useRef(null);
  const bubbleInputRef = useRef(null);
  const textInputRef = useRef(null);

  const [draftBrush, setDraftBrush] = useState(null); // Array<{x,y}>
  const [draftRect, setDraftRect] = useState(null); // { startX, startY, curX, curY }
  const [textDraft, setTextDraft] = useState('');
  const [bubbleDraft, setBubbleDraft] = useState('');
  const drawingPointerIdRef = useRef(null);

  useEffect(() => {
    if (activeItem) {
      setBubbleDraft(activeItem.note || '');
      const t = setTimeout(() => bubbleInputRef.current?.focus(), 20);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [activeItem?.id]);

  useEffect(() => {
    if (pendingTextAnchor) {
      setTextDraft('');
      const t = setTimeout(() => textInputRef.current?.focus(), 20);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [pendingTextAnchor]);

  const isFreehandActive = isPixelHost && (activeTool === 'brush' || activeTool === 'rect' || activeTool === 'text');
  const shouldInterceptPointer = isFreehandActive || (activeTool === 'select' && !passthroughSelect);

  const getNormPos = (e) => {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return { x: 0, y: 0 };
    return {
      x: clamp01((e.clientX - r.left) / r.width),
      y: clamp01((e.clientY - r.top) / r.height),
    };
  };

  const handlePointerDown = (e) => {
    if (!shouldInterceptPointer) return;
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    e.stopPropagation();

    const pos = getNormPos(e);

    if (activeTool === 'select' && typeof onSelectClick === 'function') {
      onSelectClick(pos.x, pos.y, e.clientX, e.clientY);
      return;
    }

    if (activeTool === 'text') {
      if (viewportDrifted) return;
      setActiveItemId(null);
      setPendingTextAnchor({ normX: pos.x, normY: pos.y });
      return;
    }

    if (viewportDrifted) return;
    drawingPointerIdRef.current = e.pointerId;
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }

    if (activeTool === 'brush') {
      setDraftBrush([pos]);
    } else if (activeTool === 'rect') {
      setDraftRect({ startX: pos.x, startY: pos.y, curX: pos.x, curY: pos.y });
    }
  };

  const handlePointerMove = (e) => {
    if (drawingPointerIdRef.current === null || e.pointerId !== drawingPointerIdRef.current) return;
    e.preventDefault();
    const pos = getNormPos(e);
    if (activeTool === 'brush') {
      setDraftBrush((prev) => (prev ? [...prev, pos] : [pos]));
    } else if (activeTool === 'rect') {
      setDraftRect((prev) => (prev ? { ...prev, curX: pos.x, curY: pos.y } : null));
    }
  };

  const finishDrawing = async (e) => {
    if (drawingPointerIdRef.current === null || e.pointerId !== drawingPointerIdRef.current) return;
    drawingPointerIdRef.current = null;
    try { e.currentTarget.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }

    if (activeTool === 'brush' && draftBrush && draftBrush.length >= 2) {
      const pts = draftBrush;
      setDraftBrush(null);
      let minX = 1; let minY = 1; let maxX = 0; let maxY = 0;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      const pad = 0.02;
      const normRect = {
        x: clamp01(minX - pad),
        y: clamp01(minY - pad),
        w: Math.max(0.04, clamp01(maxX + pad) - clamp01(minX - pad)),
        h: Math.max(0.04, clamp01(maxY + pad) - clamp01(minY - pad)),
      };
      await addFreehandItem({ toolType: 'brush', normRect, points: pts, openBubble: false });
    } else if (activeTool === 'rect' && draftRect) {
      const r = draftRect;
      setDraftRect(null);
      const x = Math.min(r.startX, r.curX);
      const y = Math.min(r.startY, r.curY);
      const w = Math.abs(r.curX - r.startX);
      const h = Math.abs(r.curY - r.startY);
      if (w >= 0.015 && h >= 0.015) {
        await addFreehandItem({ toolType: 'rect', normRect: { x, y, w, h }, openBubble: true });
      }
    } else {
      setDraftBrush(null);
      setDraftRect(null);
    }
  };

  const commitTextAnnotation = async () => {
    const val = textDraft.trim();
    const anchor = pendingTextAnchor;
    setPendingTextAnchor(null);
    setTextDraft('');
    if (!val || !anchor) return;
    await addFreehandItem({
      toolType: 'text',
      normRect: { x: anchor.normX, y: anchor.normY, w: 0.24, h: 0.08 },
      canvasLabel: val,
      openBubble: false,
    });
  };

  const commitBubbleNote = () => {
    if (!activeItem) return;
    updateItemNote(activeItem.id, bubbleDraft.trim());
    setActiveItemId(null);
  };

  const rectPreviewStyle = draftRect ? {
    left: `${Math.min(draftRect.startX, draftRect.curX) * 100}%`,
    top: `${Math.min(draftRect.startY, draftRect.curY) * 100}%`,
    width: `${Math.abs(draftRect.curX - draftRect.startX) * 100}%`,
    height: `${Math.abs(draftRect.curY - draftRect.startY) * 100}%`,
  } : null;

  // 计算气泡安全定位：停靠在远离选中焦点的右下角（底部工具条上方），避免遮挡同行及紧邻下方待选元素；若焦点位于下半区则上翻至右上角
  const bubblePos = activeItem?.normRect && activeItem.normRect.y > 0.58
    ? { right: '12px', top: '48px' }
    : { right: '12px', bottom: '68px' };

  return (
    <div
      ref={overlayRef}
      data-testid="visual-anno-overlay"
      data-active-tool={activeTool || 'none'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrawing}
      onPointerCancel={finishDrawing}
      style={{
        pointerEvents: shouldInterceptPointer ? 'auto' : 'none',
        touchAction: isFreehandActive ? 'none' : 'auto',
      }}
      className={`absolute inset-0 z-[30] select-none overflow-hidden ${
        shouldInterceptPointer
          ? (activeTool === 'text' ? 'cursor-text' : (activeTool === 'select' ? 'cursor-pointer' : 'cursor-crosshair'))
          : ''
      }`}
    >
      {/* 顶部非阻塞状态提示栈（漂移锁绘 / 文件热刷新 / 隐私跳过 / 隔离宿主的切画布引导 / 公网只读拦截） */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="pointer-events-none absolute top-2 left-2 right-2 z-[46] flex flex-col items-center gap-1.5"
      >
        {refreshPending && (
          <button
            type="button"
            data-testid="visual-anno-refresh-notice"
            onClick={(e) => { e.stopPropagation(); onConfirmRefresh?.(); }}
            className="pointer-events-auto inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-500 text-white text-[0.75rem] font-medium shadow-md hover:bg-amber-600 transition-colors"
          >
            <RefreshCw size={12} />
            <span>文件已更新 · 点击刷新预览（将清空未发标注）</span>
          </button>
        )}

        {viewportDrifted && (
          <div
            data-testid="visual-anno-drift-notice"
            onClick={(e) => e.stopPropagation()}
            className="pointer-events-auto max-w-[96%] inline-flex items-center gap-1.5 px-3 py-1 rounded-lg border border-amber-500/40 bg-canvas/95 text-ink text-[0.75rem] shadow-md backdrop-blur-sm"
          >
            <AlertTriangle size={13} className="text-amber-500 shrink-0" />
            <span>{driftReason || '页面已滚动或视口变化，已锁定旧快照绘制；可继续发送或清空重标'}</span>
          </div>
        )}

        {failClosedNotice && (
          <div
            role="status"
            onClick={(e) => e.stopPropagation()}
            className="pointer-events-auto max-w-[96%] inline-flex items-center gap-1.5 px-3 py-1 rounded-lg border border-accent/40 bg-canvas/95 text-ink text-[0.75rem] shadow-md backdrop-blur-sm"
          >
            <ShieldAlert size={13} className="text-accent shrink-0" />
            <span>{failClosedNotice}</span>
            <button
              type="button"
              onClick={() => setFailClosedNotice('')}
              className="text-ink-faint hover:text-ink shrink-0"
              aria-label="关闭隐私提示"
            >
              <X size={12} />
            </button>
          </div>
        )}

        {readonlyNotice && (
          <div
            role="status"
            onClick={(e) => e.stopPropagation()}
            className="pointer-events-auto max-w-[96%] inline-flex items-center gap-1.5 px-3 py-1 rounded-lg border border-amber-500/40 bg-canvas/95 text-ink text-[0.75rem] shadow-md"
          >
            <ShieldAlert size={13} className="text-amber-500 shrink-0" />
            <span>{readonlyNotice}</span>
          </div>
        )}

        {hostSwitchNotice && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="pointer-events-auto max-w-[96%] flex flex-wrap items-center justify-center gap-2 px-3 py-1.5 rounded-xl border border-canvas-deep bg-canvas/95 text-ink text-[0.75rem] shadow-lg backdrop-blur-sm"
          >
            <span>{hostSwitchNotice}</span>
            {typeof onSwitchToCanvas === 'function' && (
              <button
                type="button"
                data-testid="visual-anno-switch-canvas-btn"
                onClick={() => {
                  setHostSwitchNotice('');
                  onSwitchToCanvas();
                }}
                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-accent text-on-accent hover:bg-accent/90 text-[0.75rem] font-medium"
              >
                <ExternalLink size={11} />
                <span>{switchCanvasLabel}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setHostSwitchNotice('')}
              className="text-ink-faint hover:text-ink"
              aria-label="关闭引导"
            >
              <X size={12} />
            </button>
          </div>
        )}
      </div>

      {/* 矢量画笔 SVG 层（仅工具条开启时可见；收起态同步隐藏圆标与绘制层防干扰纯浏览） */}
      {toolbarOpen && (
        <svg
          className="pointer-events-none absolute inset-0 w-full h-full"
          viewBox="0 0 1000 1000"
          preserveAspectRatio="none"
        >
          {items.map((it) => {
            if (it.toolType !== 'brush' || !Array.isArray(it.points) || it.points.length < 2) return null;
            const d = it.points.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`).join(' ');
            return (
              <path
                key={it.id}
                d={d}
                fill="none"
                stroke="#2563eb"
                strokeWidth="4"
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
          {draftBrush && draftBrush.length >= 2 && (
            <path
              d={draftBrush.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`).join(' ')}
              fill="none"
              stroke="#2563eb"
              strokeWidth="4"
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
      )}

      {/* 拖拽中的矩形预览 */}
      {rectPreviewStyle && (
        <div
          style={rectPreviewStyle}
          className="pointer-events-none absolute border-2 border-[#2563eb] bg-[#2563eb]/12 rounded-[3px]"
        />
      )}

      {/* 已创建标注项的蓝色选框与 #N 稳定序号圆标（点 × 收起工具条时同步隐藏，重开工具条自动恢复） */}
      {toolbarOpen && items.map((it) => {
        const r = it.normRect;
        if (!r) return null;
        const isBrush = it.toolType === 'brush';
        const isText = it.toolType === 'text';
        const boxLeft = `${r.x * 100}%`;
        const boxTop = `${r.y * 100}%`;
        const boxW = `${Math.max(2, r.w * 100)}%`;
        const boxH = `${Math.max(2, r.h * 100)}%`;

        return (
          <div
            key={it.id}
            data-testid="visual-anno-item-box"
            data-anno-index={String(it.badgeIndex)}
            style={{
              left: boxLeft,
              top: boxTop,
              width: isText ? 'auto' : boxW,
              height: isText ? 'auto' : boxH,
            }}
            className={`pointer-events-none absolute ${
              isBrush
                ? ''
                : isText
                  ? 'max-w-[70%]'
                  : 'border-2 border-[#2563eb] bg-[#2563eb]/10 rounded-[3px]'
            }`}
          >
            {isText && it.canvasLabel && (
              <div className="px-2 py-0.5 rounded-md bg-[#2563eb] text-white text-[0.75rem] font-medium shadow-sm whitespace-nowrap">
                {it.canvasLabel}
              </div>
            )}
            <button
              type="button"
              data-testid="visual-anno-item-badge"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                setActiveItemId((cur) => (cur === it.id ? null : it.id));
              }}
              style={{ pointerEvents: 'auto' }}
              title={`编辑标注 #${it.badgeIndex}`}
              className="absolute -left-2.5 -top-2.5 w-5 h-5 rounded-full bg-[#2563eb] text-white border-2 border-white shadow-sm flex items-center justify-center text-[0.75rem] font-bold hover:scale-110 transition-transform"
            >
              {it.badgeIndex}
            </button>
          </div>
        );
      })}

      {/* 画布 T 文字原地输入框（IME 安全） */}
      {pendingTextAnchor && (
        <div
          style={{
            left: `${Math.min(68, Math.max(4, pendingTextAnchor.normX * 100))}%`,
            top: `${Math.min(82, Math.max(6, pendingTextAnchor.normY * 100))}%`,
            pointerEvents: 'auto',
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="absolute z-[42] flex items-center gap-1 p-1 rounded-lg border border-accent bg-canvas shadow-lg"
        >
          <input
            ref={textInputRef}
            type="text"
            data-testid="visual-anno-text-input"
            value={textDraft}
            onChange={(e) => setTextDraft(e.target.value)}
            placeholder="输入画布文字（Enter 确认）"
            className="w-40 px-2 py-1 text-[0.75rem] font-body bg-canvas-warm/60 border border-canvas-deep rounded text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
            onKeyDown={(e) => {
              if (isImeReactKeydown(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void commitTextAnnotation();
              }
            }}
          />
          <button
            type="button"
            onClick={() => void commitTextAnnotation()}
            disabled={!textDraft.trim()}
            className="p-1 rounded bg-accent text-on-accent disabled:opacity-40"
            aria-label="确认文字标注"
          >
            <Check size={13} />
          </button>
        </div>
      )}

      {/* 当前激活标注项旁的白色就地批注气泡（IME 安全） */}
      {toolbarOpen && activeItem && (
        <div
          data-testid="visual-anno-bubble"
          style={{ ...bubblePos, pointerEvents: 'auto' }}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="absolute z-[44] w-[min(270px,88%)] rounded-xl border border-canvas-deep bg-canvas shadow-xl p-2 space-y-1.5"
        >
          <div className="flex items-center justify-between gap-1.5 text-[0.75rem] text-ink-muted">
            <span className="inline-flex items-center gap-1 min-w-0 truncate">
              <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-[#2563eb] text-white text-[0.75rem] font-bold shrink-0">
                {activeItem.badgeIndex}
              </span>
              <span className="truncate font-mono">{activeItem.elementLabel || '标注项'}</span>
            </span>
            <button
              type="button"
              onClick={() => setActiveItemId(null)}
              className="text-ink-faint hover:text-ink shrink-0"
              aria-label="关闭批注气泡"
            >
              <X size={12} />
            </button>
          </div>
          <div className="flex items-end gap-1.5">
            <textarea
              ref={bubbleInputRef}
              data-testid="visual-anno-bubble-input"
              rows={2}
              value={bubbleDraft}
              onChange={(e) => {
                setBubbleDraft(e.target.value);
                updateItemNote(activeItem.id, e.target.value);
              }}
              placeholder="输入修改意见（Enter 确认，Shift+Enter 换行）"
              className="flex-1 min-w-0 px-2 py-1 text-[0.75rem] font-body bg-canvas-warm/50 border border-canvas-deep rounded-lg text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent resize-none"
              onKeyDown={(e) => {
                if (isImeReactKeydown(e)) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  commitBubbleNote();
                }
              }}
            />
            <button
              type="button"
              data-testid="visual-anno-bubble-confirm"
              aria-label="确认批注"
              title="确认"
              onClick={commitBubbleNote}
              className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-accent text-on-accent hover:bg-accent/90 shrink-0"
            >
              <Check size={13} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
