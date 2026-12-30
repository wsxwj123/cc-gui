// r363 M2: 侧栏搜索框下方按需浮现的「待处理」会话收拢条与展开平铺列表（仅 total > 0 时渲染，零空态占位）。
import React, { useState } from 'react';
import { AlertCircle, ChevronDown, ChevronRight } from './Icon.jsx';

const KIND_META = Object.freeze({
  requires_action: {
    label: '待审批',
    badgeClass: 'cg-tone-warn',
  },
  running: {
    label: '运行中',
    badgeClass: 'bg-accent/12 text-accent',
  },
  unread: {
    label: '未读',
    badgeClass: 'bg-canvas-deep text-ink-soft',
  },
});

export const SidebarPendingDrawer = React.memo(function SidebarPendingDrawer({ pending, onOpenSession }) {
  const [open, setOpen] = useState(false);
  const total = pending?.counts?.total || 0;
  if (total <= 0) return null;

  const items = Array.isArray(pending?.items) ? pending.items : [];
  const cReq = pending.counts.requiresAction || 0;
  const cRun = pending.counts.running || 0;
  const cUnread = pending.counts.unread || 0;

  return (
    <section
      data-testid="sidebar-pending-drawer"
      className="mx-2.5 mb-2 rounded-lg border border-canvas-deep/75 bg-canvas-warm/70 overflow-hidden shrink-0"
    >
      <button
        type="button"
        data-testid="sidebar-pending-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="w-full px-2.5 py-1.5 flex items-center gap-1.5 text-left hover:bg-canvas-deep/35 transition-colors cursor-pointer"
      >
        <AlertCircle size={14} className="shrink-0 text-accent" />
        <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body shrink-0">
          待处理 · {total}
        </span>
        <span className="flex-1 min-w-0 flex items-center justify-end gap-1.5 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body truncate">
          {cReq > 0 && <span data-testid="sidebar-pending-count-action" className="text-[var(--cg-warn-ink)]">待审批 {cReq}</span>}
          {cRun > 0 && <span data-testid="sidebar-pending-count-running" className="text-accent">运行 {cRun}</span>}
          {cUnread > 0 && <span data-testid="sidebar-pending-count-unread">未读 {cUnread}</span>}
        </span>
        {open
          ? <ChevronDown size={14} className="shrink-0 text-ink-faint" />
          : <ChevronRight size={14} className="shrink-0 text-ink-faint" />}
      </button>

      {open && items.length > 0 && (
        <div
          data-testid="sidebar-pending-list"
          className="border-t border-canvas-deep/60 max-h-56 overflow-y-auto py-1 space-y-0.5 bg-canvas"
        >
          {items.map((item) => {
            const meta = KIND_META[item.kind] || KIND_META.unread;
            return (
              <button
                key={item.sessionId}
                type="button"
                data-testid="sidebar-pending-item"
                data-pending-kind={item.kind}
                data-session-id={item.sessionId}
                onClick={() => onOpenSession?.(item)}
                className="w-full px-2.5 py-1.5 flex items-center gap-2 text-left hover:bg-canvas-warm/80 transition-colors cursor-pointer min-w-0"
                title={item.projectName ? `${item.title} · ${item.projectName}` : item.title}
              >
                <span className={`shrink-0 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body ${meta.badgeClass}`}>
                  {meta.label}
                </span>
                <span className="flex-1 min-w-0 flex flex-col">
                  <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body truncate">
                    {item.title}
                  </span>
                  {item.projectName && (
                    <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body truncate">
                      {item.projectName}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
});
