import React, { useRef, useState } from 'react';
import { useStore } from '../stores/sessionStore.js';
import { AnchoredPopover } from './SessionSelectors.jsx';
import { ChevronDown } from './Icon.jsx';

const DIRECT_COUNTS = [1, 2, 3];
const EXTRA_COUNTS = [4, 5, 6];

/**
 * r275 版式 C 顶栏分屏选择器：
 * - 1屏 / 2屏 / 3屏 三段直选按钮（全页唯一 data-testid="pane-count-1/2/3"）
 * - 尾部更多分屏下拉按钮（data-testid="pane-count"）：paneCount <= 3 显示轻量 ▾，paneCount >= 4 高亮显示 `${paneCount}屏 ▾`
 * - 下拉弹层经 AnchoredPopover 渲染，仅渲染 4 / 5 / 6 三个选项（绝不重复渲染 1/2/3），
 *   零冲突兼容既有验收（含 Playwright strict mode）。
 */
export function PaneCountPicker() {
  const paneCount = useStore((s) => s.paneCount);
  const setPaneCount = useStore((s) => s.setPaneCount);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);

  const isExtra = paneCount >= 4;

  const pick = (n) => {
    setPaneCount(n);
    setOpen(false);
  };

  return (
    <div
      ref={wrapRef}
      data-tour="dock-pane"
      role="group"
      aria-label="分屏数量"
      className="relative inline-flex items-center h-7 p-0.5 rounded-md border border-canvas-deep/70 bg-canvas/70 gap-0.5 shrink-0"
    >
      {DIRECT_COUNTS.map((n) => {
        const active = paneCount === n;
        return (
          <button
            key={n}
            type="button"
            data-testid={`pane-count-${n}`}
            onClick={() => pick(n)}
            aria-pressed={active}
            title={`切换到 ${n} 屏`}
            className={`h-6 px-1.5 rounded text-[11px] font-body leading-none inline-flex items-center justify-center transition-colors shrink-0 ${
              active
                ? 'bg-accent-subtle text-accent font-medium'
                : 'text-ink-muted hover:text-ink hover:bg-black/5'
            }`}
          >
            <span className="font-mono tabular-nums">{n}</span>
            <span className="ctrl-label whitespace-nowrap">屏</span>
          </button>
        );
      })}
      <button
        type="button"
        data-testid="pane-count"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={isExtra ? `更多分屏（当前 ${paneCount} 屏）` : '更多分屏（4–6 屏）'}
        title={isExtra ? `当前 ${paneCount} 屏，点击选择 4–6 屏` : '更多分屏（可选 4–6 屏）'}
        className={`h-6 rounded text-[11px] font-body leading-none inline-flex items-center justify-center gap-0.5 transition-colors shrink-0 ${
          isExtra
            ? 'px-1.5 bg-accent-subtle text-accent font-medium'
            : 'w-6 text-ink-muted hover:text-ink hover:bg-black/5'
        }`}
      >
        {isExtra && (
          <>
            <span className="font-mono tabular-nums">{paneCount}</span>
            <span className="ctrl-label whitespace-nowrap">屏</span>
          </>
        )}
        <ChevronDown size={11} className="shrink-0" />
      </button>

      <AnchoredPopover
        anchorRef={wrapRef}
        open={open}
        onRequestClose={() => setOpen(false)}
        drop="down"
        align="right"
        className="w-40 py-1.5 rounded-panel"
      >
        <div className="px-3 py-1 text-[10px] text-ink-faint uppercase tracking-wider font-body">
          更多分屏（4–6）
        </div>
        <div className="grid grid-cols-3 gap-1 px-2 py-1">
          {EXTRA_COUNTS.map((n) => {
            const active = paneCount === n;
            return (
              <button
                key={n}
                type="button"
                data-testid={`pane-count-${n}`}
                onClick={() => pick(n)}
                aria-pressed={active}
                className={`h-7 rounded-md text-[12px] font-mono tabular-nums transition-colors inline-flex items-center justify-center ${
                  active ? 'bg-accent text-on-accent font-medium' : 'hover:bg-canvas-warm text-ink'
                }`}
              >
                {n}屏
              </button>
            );
          })}
        </div>
        <div className="px-3 pt-1 pb-1 text-[10px] text-ink-faint font-body leading-snug">
          点格选分屏数，关闭分屏点每栏右上角 ✕。
        </div>
      </AnchoredPopover>
    </div>
  );
}
