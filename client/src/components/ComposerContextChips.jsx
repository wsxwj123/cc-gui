// r347: 输入框内部顶部横向折叠上下文芯片轨道与预览/批注编辑浮层（会话输入框与首页输入框共用）
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  FileText,
  Image as ImageIcon,
  MousePointerClick,
  Pencil,
  Terminal,
  X,
} from './Icon.jsx';
import { useStore, EMPTY_CONTEXT_CHIPS } from '../stores/sessionStore.js';
import {
  CHIP_KIND_SPEC,
  basenameCrossPlatform,
  extractSafeColorSwatch,
  shouldChipPopoverHandleEsc,
} from '../utils/contextChips.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';

function ChipKindIcon({ kind, size = 12, className = '' }) {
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

export function ComposerContextChips({ permKey }) {
  const rawChips = useStore((s) => (permKey ? s.draftContextChips?.[permKey] : null));
  const chips = rawChips || EMPTY_CONTEXT_CHIPS;
  const notice = useStore((s) => s.contextChipNotice);

  const [openChipId, setOpenChipId] = useState(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const popoverRef = useRef(null);
  const railRef = useRef(null);
  const noteInputRef = useRef(null);

  const activeChip = useMemo(
    () => (openChipId ? chips.find((c) => c?.id === openChipId) || null : null),
    [chips, openChipId],
  );

  // 若激活芯片被删或列表清空，关闭浮层
  useEffect(() => {
    if (openChipId && !activeChip) {
      setOpenChipId(null);
      setDetailsOpen(false);
    }
  }, [openChipId, activeChip]);

  // 自动消退配额/只读即时提示
  useEffect(() => {
    if (!notice) return undefined;
    const t = setTimeout(() => {
      const cur = useStore.getState().contextChipNotice;
      if (cur && cur.at === notice.at) {
        useStore.getState().setContextChipNotice(null);
      }
    }, 4500);
    return () => clearTimeout(t);
  }, [notice]);

  // 点击浮层外部关闭
  useEffect(() => {
    if (!activeChip) return undefined;
    const onPointerDown = (e) => {
      if (popoverRef.current?.contains(e.target)) return;
      if (railRef.current?.contains(e.target)) return;
      setOpenChipId(null);
      setDetailsOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [activeChip]);

  // 5 级单层 Esc 第 3 级：浮层打开态按非组字 Esc 仅关芯片浮层，绝不穿透退出画布工具或关面板；
  // 若模态弹窗或更高优先级（第 2 级）画布就地批注气泡/T 文字输入框可见，主动避让由对应层先消费
  useEffect(() => {
    if (!activeChip) return undefined;
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      const shouldHandle = shouldChipPopoverHandleEsc({
        hasModalDialog: Boolean(document.querySelector('[role="dialog"][aria-modal="true"]')),
        hasCanvasBubbleOrText: Boolean(
          document.querySelector('[data-testid="visual-anno-bubble"], [data-testid="visual-anno-text-input"], [data-testid="md-inline-comment-card"], [data-inline-comment-ui="1"]'),
        ),
        hasActiveChip: true,
      });
      if (!shouldHandle) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      setOpenChipId(null);
      setDetailsOpen(false);
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [activeChip]);

  if (chips.length === 0 && !notice) return null;

  const detailCount = activeChip
    ? (activeChip.selector ? 1 : 0) + (activeChip.computedStyles?.length || 0) + (activeChip.snippet ? 1 : 0) + (activeChip.filePath ? 1 : 0)
    : 0;

  const handleNoteChange = (val) => {
    if (!permKey || !activeChip) return;
    useStore.getState().updateDraftContextChip(permKey, activeChip.id, { note: val });
  };

  const commitNoteAndClose = () => {
    setOpenChipId(null);
    setDetailsOpen(false);
  };

  const handleRemove = (e, chipId) => {
    e.stopPropagation();
    if (!permKey) return;
    if (openChipId === chipId) {
      setOpenChipId(null);
      setDetailsOpen(false);
    }
    useStore.getState().removeDraftContextChip(permKey, chipId);
  };

  return (
    <div className="relative w-full">
      {/* 配额满 / 只读拦截即时提示条 */}
      {notice?.text && (
        <div
          role="status"
          className="mb-1.5 px-2.5 py-1 rounded-lg text-[0.75rem] font-body flex items-center justify-between gap-2 bg-amber-500/12 border border-amber-500/30 text-ink"
        >
          <span className="truncate">{notice.text}</span>
          <button
            type="button"
            onClick={() => useStore.getState().setContextChipNotice(null)}
            className="text-ink-faint hover:text-ink shrink-0"
            aria-label="关闭提示"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* 芯片向上展开预览与批注编辑浮层 */}
      {activeChip && (
        <div
          ref={popoverRef}
          data-testid="composer-chip-popover"
          data-cgui-chip-popover="1"
          className="absolute left-0 bottom-full mb-2 z-[90] w-[min(380px,calc(var(--app-w,100vw)-32px))] rounded-xl border border-canvas-deep bg-canvas shadow-xl overflow-hidden text-ink"
        >
          <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-canvas-deep/70 bg-canvas-warm/70">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-accent text-on-accent text-[0.75rem] font-semibold shrink-0">
                {activeChip.badgeIndex || <ChipKindIcon kind={activeChip.kind} size={10} />}
              </span>
              <span className="text-[0.75rem] font-medium text-ink truncate">将随本条消息发送</span>
            </div>
            <button
              type="button"
              onClick={commitNoteAndClose}
              className="p-0.5 rounded text-ink-faint hover:text-ink cg-hover"
              aria-label="关闭浮层"
            >
              <X size={13} />
            </button>
          </div>

          <div className="p-3 space-y-2.5 max-h-[min(60vh,calc(var(--app-h,100dvh)-6rem))] overflow-y-auto">
            {/* 局部裁切缩略图（仅非敏感项展示） */}
            {!activeChip.sensitive && activeChip.cropPreviewUrl && (
              <div className="rounded-lg border border-canvas-deep bg-canvas-warm/50 p-1.5 flex items-center justify-center overflow-hidden">
                <img
                  src={activeChip.cropPreviewUrl}
                  alt={activeChip.title}
                  className="max-h-36 max-w-full object-contain rounded"
                />
              </div>
            )}

            {/* 元素标签 / 位置标识 */}
            <div className="flex items-center gap-1.5 flex-wrap text-[0.75rem]">
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-accent/10 text-accent font-medium text-[0.75rem]">
                <ChipKindIcon kind={activeChip.kind} size={11} />
                {CHIP_KIND_SPEC[activeChip.kind]?.label || '上下文'}
              </span>
              <span className="font-mono text-[0.75rem] text-ink truncate max-w-[230px]" title={activeChip.elementLabel || activeChip.title}>
                {activeChip.elementLabel || activeChip.title}
              </span>
              {activeChip.lineLabel && (
                <span className="font-mono text-[0.75rem] text-ink-muted bg-canvas-warm px-1.5 py-0.5 rounded">
                  {activeChip.lineLabel}
                </span>
              )}
            </div>

            {/* 可编辑「你的批注」文本框（IME 安全） */}
            <div className="space-y-1">
              <label className="block text-[0.75rem] text-ink-muted font-body">你的批注</label>
              <div className="flex items-start gap-1.5">
                <textarea
                  ref={noteInputRef}
                  data-testid="composer-chip-note-input"
                  rows={2}
                  value={activeChip.note || ''}
                  onChange={(e) => handleNoteChange(e.target.value)}
                  placeholder="补充说明你希望 AI 如何修改…"
                  className="flex-1 min-w-0 px-2.5 py-1.5 text-[0.76rem] font-body bg-canvas-warm/50 border border-canvas-deep rounded-lg text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent resize-none"
                  onKeyDown={(e) => {
                    if (isImeReactKeydown(e)) return;
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      commitNoteAndClose();
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={commitNoteAndClose}
                  title="确认批注"
                  className="p-1.5 rounded-lg bg-accent text-on-accent hover:bg-accent/90 shrink-0"
                >
                  <Check size={13} />
                </button>
              </div>
            </div>

            {/* 二级详情折叠开关：Selector 等宽代码块 + Computed styles 键值表含迷你色块 */}
            {detailCount > 0 && (
              <div className="pt-1 border-t border-canvas-deep/60">
                <button
                  type="button"
                  data-testid="composer-chip-details-toggle"
                  onClick={() => setDetailsOpen((v) => !v)}
                  className="inline-flex items-center gap-1 text-[0.75rem] text-ink-muted hover:text-ink font-body"
                >
                  {detailsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>{detailsOpen ? '隐藏详情' : `显示 ${detailCount} 项详情`}</span>
                </button>

                {detailsOpen && (
                  <div className="mt-2 space-y-2 text-[0.75rem]">
                    {activeChip.filePath && (
                      <div>
                        <div className="text-[0.75rem] text-ink-faint mb-0.5">路径</div>
                        <code className="block font-mono text-[0.75rem] bg-canvas-warm px-2 py-1 rounded border border-canvas-deep/60 break-all">
                          {activeChip.filePath}{activeChip.lineLabel ? ` (${activeChip.lineLabel})` : ''}
                        </code>
                      </div>
                    )}
                    {activeChip.selector && (
                      <div>
                        <div className="text-[0.75rem] text-ink-faint mb-0.5">Selector</div>
                        <code className="block font-mono text-[0.75rem] bg-canvas-warm px-2 py-1 rounded border border-canvas-deep/60 break-all">
                          {activeChip.selector}
                        </code>
                      </div>
                    )}
                    {activeChip.computedStyles?.length > 0 && (
                      <div>
                        <div className="text-[0.75rem] text-ink-faint mb-1">Computed styles</div>
                        <div className="rounded border border-canvas-deep/60 bg-canvas-warm/50 divide-y divide-canvas-deep/40 max-h-40 overflow-y-auto">
                          {activeChip.computedStyles.map((st, idx) => {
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
                    {activeChip.snippet && (
                      <div>
                        <div className="text-[0.75rem] text-ink-faint mb-0.5">摘录</div>
                        <pre className="font-mono text-[0.75rem] bg-canvas-warm px-2 py-1.5 rounded border border-canvas-deep/60 whitespace-pre-wrap break-words max-h-28 overflow-y-auto">
                          {activeChip.snippet}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 横向紧凑可滚动芯片轨道 */}
      {chips.length > 0 && (
        <div
          ref={railRef}
          data-testid="composer-context-chips-rail"
          className="flex items-center gap-1.5 overflow-x-auto pb-1.5 pt-0.5 px-1 no-scrollbar"
        >
          {chips.map((chip) => {
            const isOpen = openChipId === chip.id;
            const spec = CHIP_KIND_SPEC[chip.kind] || CHIP_KIND_SPEC['file-ref'];
            const shortTitle = chip.title || basenameCrossPlatform(chip.filePath) || spec.shortLabel;
            return (
              <div
                key={chip.id}
                role="button"
                tabIndex={0}
                data-testid="composer-context-chip"
                data-chip-kind={chip.kind}
                onClick={() => {
                  setOpenChipId((cur) => (cur === chip.id ? null : chip.id));
                  setDetailsOpen(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setOpenChipId((cur) => (cur === chip.id ? null : chip.id));
                    setDetailsOpen(false);
                  }
                }}
                className={`group relative inline-flex items-center gap-1.5 max-w-[190px] pl-1.5 pr-5 py-1 rounded-lg border text-[0.75rem] font-body cursor-pointer select-none shrink-0 transition-colors ${
                  isOpen
                    ? 'border-accent bg-accent/10 text-ink shadow-sm'
                    : 'border-canvas-deep bg-canvas-warm/80 hover:border-accent/60 text-ink'
                }`}
                title={chip.note ? `${shortTitle} · ${chip.note}` : shortTitle}
              >
                {chip.badgeIndex ? (
                  <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-accent text-on-accent text-[0.75rem] font-bold shrink-0">
                    {chip.badgeIndex}
                  </span>
                ) : (
                  <span className="inline-flex items-center justify-center w-4 h-4 rounded bg-accent/12 text-accent shrink-0">
                    <ChipKindIcon kind={chip.kind} size={11} />
                  </span>
                )}

                {!chip.sensitive && chip.cropPreviewUrl && (
                  <img
                    src={chip.cropPreviewUrl}
                    alt=""
                    className="w-5 h-5 rounded object-cover border border-canvas-deep/70 shrink-0"
                  />
                )}

                <span className="truncate font-medium text-[0.75rem] leading-tight">
                  {shortTitle}
                </span>

                {chip.lineLabel && (
                  <span className="text-[0.75rem] font-mono text-ink-faint shrink-0">
                    {chip.lineLabel}
                  </span>
                )}

                <button
                  type="button"
                  data-testid="composer-context-chip-remove"
                  aria-label="移除上下文芯片"
                  onClick={(e) => handleRemove(e, chip.id)}
                  className="absolute right-1 top-1/2 -translate-y-1/2 p-0.5 rounded-full text-ink-faint hover:text-error hover:bg-error/10 transition-colors"
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
