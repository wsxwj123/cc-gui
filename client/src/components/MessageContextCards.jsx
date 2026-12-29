// r347: 消息流中用户消息上方的结构化上下文折叠详情卡组（默认收起 + 两级展开 + 卡组头合成图灯箱入口）
import React, { useState } from 'react';
import {
  AlertTriangle,
  AtSign,
  ChevronDown,
  ChevronRight,
  Code2,
  FileText,
  Image as ImageIcon,
  Layers,
  MousePointerClick,
  Pencil,
  Terminal,
} from './Icon.jsx';
import {
  CHIP_KIND_SPEC,
  basenameCrossPlatform,
  extractSafeColorSwatch,
} from '../utils/contextChips.js';

function rawFileUrl(p) {
  return `/api/files/read?path=${encodeURIComponent(p)}&raw=1`;
}

function CardKindIcon({ kind, size = 12, className = '' }) {
  switch (kind) {
    case 'element':
      return <MousePointerClick size={size} className={className} />;
    case 'canvas':
      return <Pencil size={size} className={className} />;
    case 'code-comment':
      return <Code2 size={size} className={className} />;
    case 'doc-comment':
      return <FileText size={size} className={className} />;
    case 'file-ref':
      return <AtSign size={size} className={className} />;
    case 'terminal':
      return <Terminal size={size} className={className} />;
    case 'preview-error':
      return <AlertTriangle size={size} className={className} />;
    default:
      return <ImageIcon size={size} className={className} />;
  }
}

function SingleContextCard({ card, onOpenImage }) {
  const [expanded, setExpanded] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const spec = CHIP_KIND_SPEC[card.kind] || CHIP_KIND_SPEC['file-ref'];
  const cropSrc = !card.sensitive && card.cropAttachment?.path ? rawFileUrl(card.cropAttachment.path) : '';
  const detailCount = (card.selector ? 1 : 0)
    + (card.computedStyles?.length || 0)
    + (card.snippet ? 1 : 0)
    + (card.filePath ? 1 : 0);

  const titleText = card.title || basenameCrossPlatform(card.filePath) || spec.label;

  return (
    <div
      data-testid="message-context-card"
      data-chip-kind={card.kind}
      className="rounded-lg border border-canvas-deep bg-canvas/90 text-ink overflow-hidden shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
    >
      {/* 默认收起一行：序号 + 局部缩略图 + 标题 + 一级展开开关 */}
      <div className="flex items-center gap-2 px-2.5 py-1.5 text-[0.75rem]">
        <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-accent text-on-accent text-[0.75rem] font-bold shrink-0">
          {card.badgeIndex}
        </span>

        {cropSrc ? (
          <button
            type="button"
            onClick={() => onOpenImage?.({ src: cropSrc, name: card.cropAttachment.name || titleText, path: card.cropAttachment.path })}
            className="w-6 h-6 rounded overflow-hidden border border-canvas-deep shrink-0 hover:ring-1 hover:ring-accent"
            title="查看大图"
          >
            <img src={cropSrc} alt={titleText} className="w-full h-full object-cover" />
          </button>
        ) : (
          <span className="inline-flex items-center justify-center w-5 h-5 rounded bg-accent/10 text-accent shrink-0">
            <CardKindIcon kind={card.kind} size={12} />
          </span>
        )}

        <button
          type="button"
          data-testid="message-context-card-toggle"
          onClick={() => setExpanded((v) => !v)}
          className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left hover:text-accent transition-colors"
        >
          <span className="truncate font-medium">
            {spec.shortLabel} · {titleText}
            {card.lineLabel ? ` (${card.lineLabel})` : ''}
          </span>
          <span className="inline-flex items-center gap-0.5 text-[0.75rem] text-ink-faint shrink-0">
            <span>{spec.shortLabel}</span>
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </span>
        </button>
      </div>

      {/* 一级展开：元素标签/路径 + 用户批注 + 二级详情开关 */}
      {expanded && (
        <div className="px-3 pb-2.5 pt-1.5 border-t border-canvas-deep/60 bg-canvas-warm/40 space-y-2 text-[0.75rem]">
          <div className="flex items-center gap-2 flex-wrap">
            {cropSrc && (
              <button
                type="button"
                onClick={() => onOpenImage?.({ src: cropSrc, name: card.cropAttachment.name || titleText, path: card.cropAttachment.path })}
                className="rounded border border-canvas-deep bg-canvas p-0.5 hover:ring-1 hover:ring-accent"
                title="点击放大查看"
              >
                <img src={cropSrc} alt={titleText} className="max-h-20 max-w-[140px] object-contain rounded-sm" />
              </button>
            )}
            <div className="min-w-0 flex-1 space-y-1">
              <div className="font-mono text-[0.75rem] text-ink-muted truncate">
                {card.tagName ? `<${card.tagName}> ` : ''}{titleText}
              </div>
              {(card.note || card.canvasLabel) && (
                <div className="text-[0.78rem] text-ink whitespace-pre-wrap break-words leading-snug">
                  {card.note || card.canvasLabel}
                </div>
              )}
            </div>
          </div>

          {detailCount > 0 && (
            <div className="pt-1 border-t border-canvas-deep/50">
              <button
                type="button"
                data-testid="message-context-details-toggle"
                onClick={() => setDetailsOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[0.75rem] text-ink-muted hover:text-ink"
              >
                {detailsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span>{detailsOpen ? '隐藏详情' : `显示 ${detailCount} 项详情`}</span>
              </button>

              {detailsOpen && (
                <div className="mt-2 space-y-2 text-[0.75rem]">
                  {card.filePath && (
                    <div>
                      <div className="text-[0.75rem] text-ink-faint mb-0.5">文件位置</div>
                      <code className="block font-mono text-[0.75rem] bg-canvas px-2 py-1 rounded border border-canvas-deep/60 break-all">
                        {card.filePath}{card.lineLabel ? ` (${card.lineLabel})` : ''}
                      </code>
                    </div>
                  )}
                  {card.selector && (
                    <div>
                      <div className="text-[0.75rem] text-ink-faint mb-0.5">Selector</div>
                      <code
                        data-testid="message-context-selector"
                        className="block font-mono text-[0.75rem] bg-canvas px-2 py-1 rounded border border-canvas-deep/60 break-all"
                      >
                        {card.selector}
                      </code>
                    </div>
                  )}
                  {card.computedStyles?.length > 0 && (
                    <div>
                      <div className="text-[0.75rem] text-ink-faint mb-1">Computed styles</div>
                      <div
                        data-testid="message-context-styles"
                        className="rounded border border-canvas-deep/60 bg-canvas divide-y divide-canvas-deep/40 max-h-44 overflow-y-auto"
                      >
                        {card.computedStyles.map((st, idx) => {
                          const swatch = extractSafeColorSwatch(st.prop, st.value);
                          return (
                            <div key={`${st.prop}-${idx}`} className="flex items-center justify-between gap-2 px-2 py-1 font-mono text-[0.75rem]">
                              <span className="text-ink-muted shrink-0">{st.prop}</span>
                              <span className="inline-flex items-center gap-1.5 min-w-0 text-ink truncate">
                                {swatch && (
                                  <span
                                    aria-hidden="true"
                                    className="inline-block w-3 h-3 rounded-sm border border-black/15 shrink-0"
                                    style={{ backgroundColor: swatch }}
                                  />
                                )}
                                <span className="truncate">{st.value}</span>
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {card.snippet && (
                    <div>
                      <div className="text-[0.75rem] text-ink-faint mb-0.5">摘录</div>
                      <pre className="font-mono text-[0.75rem] bg-canvas px-2 py-1.5 rounded border border-canvas-deep/60 whitespace-pre-wrap break-words max-h-32 overflow-y-auto">
                        {card.snippet}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function MessageContextCards({ parsedEnvelope, onOpenImage }) {
  if (!parsedEnvelope || !Array.isArray(parsedEnvelope.cards) || parsedEnvelope.cards.length === 0) {
    return null;
  }

  const { cards, composites = [] } = parsedEnvelope;

  return (
    <div
      data-testid="message-context-card-group"
      className="w-full max-w-[540px] mb-2 space-y-1.5"
    >
      {/* 卡组头部整页合成标注图缩略入口（支持多画布组 <= 6 组） */}
      {composites.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap">
          {composites.map((comp, idx) => {
            if (!comp?.attachment?.path) return null;
            const src = rawFileUrl(comp.attachment.path);
            const label = composites.length > 1 ? `完整标注图 #${idx + 1}` : '完整标注图';
            return (
              <button
                key={`${comp.g}-${comp.idx}`}
                type="button"
                data-testid="message-context-composite-btn"
                onClick={() => onOpenImage?.({ src, name: comp.attachment.name || label, path: comp.attachment.path })}
                className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border border-canvas-deep bg-canvas-warm/90 hover:border-accent text-[0.75rem] text-ink transition-colors shadow-xs"
              >
                <img
                  src={src}
                  alt={label}
                  className="w-7 h-5 rounded object-cover border border-canvas-deep/70 shrink-0"
                />
                <Layers size={11} className="text-accent shrink-0" />
                <span className="font-medium">{label}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* 各单张折叠卡片 */}
      <div className="space-y-1">
        {cards.map((card) => (
          <SingleContextCard key={card.id} card={card} onOpenImage={onOpenImage} />
        ))}
      </div>
    </div>
  );
}
