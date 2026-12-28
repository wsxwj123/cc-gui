import React, { useRef, useState } from 'react';
import { useStore } from '../stores/sessionStore.js';
import { AnchoredPopover } from './SessionSelectors.jsx';
import { Columns2, ChevronDown } from './Icon.jsx';

const PANE_COUNTS = [1, 2, 3, 4, 5, 6];

/**
 * r276: 恢复紧凑单按钮「分屏」选择器（Columns2 图标 + 分屏[:N] + ▾），
 * 释放顶栏留白；点击弹出 3×2 网格直选 1–6 屏，完整保留各分屏比例记忆与双击相邻均分。
 */
export function PaneCountPicker() {
  const paneCount = useStore((s) => s.paneCount);
  const setPaneCount = useStore((s) => s.setPaneCount);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);

  const pick = (n) => {
    setPaneCount(n);
    setOpen(false);
  };

  return (
    <div ref={wrapRef} className="relative shrink-0" data-tour="dock-pane">
      <button
        type="button"
        data-testid="pane-count"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`分屏数量（当前 ${paneCount}，可选 1–6）`}
        className={`h-7 px-2 rounded-control transition-colors flex items-center gap-1 text-[0.75rem] font-body ${
          paneCount > 1
            ? 'bg-accent-subtle text-accent font-medium'
            : 'text-ink-muted hover:text-ink cg-hover'
        }`}
      >
        <Columns2 size={13} className="shrink-0" />
        <span className="ctrl-label whitespace-nowrap">
          分屏{paneCount > 1 ? `:${paneCount}` : ''}
        </span>
        <ChevronDown size={10} className="ctrl-caret text-ink-faint shrink-0" />
      </button>

      <AnchoredPopover
        anchorRef={wrapRef}
        open={open}
        onRequestClose={() => setOpen(false)}
        drop="down"
        align="right"
        className="w-44 py-1.5 rounded-panel"
      >
        <div className="px-3 py-1 text-[0.75rem] text-ink-faint uppercase tracking-wider font-body">
          分屏数量
        </div>
        <div className="grid grid-cols-3 gap-1 px-2 pb-1.5">
          {PANE_COUNTS.map((n) => {
            const active = paneCount === n;
            return (
              <button
                key={n}
                type="button"
                data-testid={`pane-count-${n}`}
                aria-pressed={active}
                onClick={() => pick(n)}
                className={`h-7 rounded-control text-[0.8125rem] font-mono tabular-nums transition-colors inline-flex items-center justify-center ${
                  active
                    ? 'bg-accent text-on-accent font-medium'
                    : 'hover:bg-canvas-warm text-ink'
                }`}
              >
                {n}
              </button>
            );
          })}
        </div>
        <div className="px-3 pb-1 text-[0.75rem] text-ink-faint font-body leading-snug">
          点格选数量，再点左侧会话填入当前高亮分屏；双击分隔线均分相邻两格。
        </div>
      </AnchoredPopover>
    </div>
  );
}
