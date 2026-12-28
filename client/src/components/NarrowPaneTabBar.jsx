import React, { useEffect, useRef } from 'react';
import { PanelLeft, Edit3 } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { resolveLatestSessionTitle } from '../utils/sessionTitle.js';
import { queueKeyFor, HOME_DRAFT_KEY } from '../utils/steerQueue.js';

function basenameOfPath(p) {
  if (!p || typeof p !== 'string') return '';
  const cleaned = p.replace(/[/\\]+$/, '');
  if (!cleaned) return p;
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] || cleaned;
}

function hasStoredDraft(session) {
  try {
    const key = session ? queueKeyFor(session) : HOME_DRAFT_KEY;
    if (!key) return false;
    const text = localStorage.getItem(`cgui-draft:${key}`);
    if (text && text.trim().length > 0) return true;
    const att = localStorage.getItem(`cgui-draft-attachments:${key}`);
    if (att && att !== '[]' && att.trim().length > 2) return true;
  } catch {
    // 忽略存储读取异常
  }
  return false;
}

/**
 * r275 窄窗折叠分屏标签条：
 * - 当 foldedTabs === true 且非扩大主区态时渲染于聊天区顶部；
 * - 横向可滚动（overflow-x: auto），列出全部打开分屏（含项目名/标题、草稿、运行中或待审批状态点）；
 * - 点击任意标签切回对应分屏，当前活动标签自动滚入视野；
 * - 若左栏展开，右侧提供一键「收起左栏」快捷入口以腾出更多水平宽度。
 */
export function NarrowPaneTabBar({
  paneCount,
  activeTabIndex,
  visiblePaneIndices = [],
  onSelectTab,
  sidebarCollapsed = false,
  onCollapseSidebar = null,
}) {
  const paneSessions = useStore((s) => s.paneSessions);
  const runningSessionIds = useStore((s) => s.runningSessionIds);
  const runningCwds = useStore((s) => s.runningCwds);
  const pendingPermissions = useStore((s) => s.pendingPermissions);
  // 订阅 sessionsByProject 与 customTitles 以跟随最新会话标题
  const sessionsByProject = useStore((s) => s.sessionsByProject);
  const customTitles = useStore((s) => s.customTitles);
  const tabRefs = useRef([]);

  useEffect(() => {
    const el = tabRefs.current[activeTabIndex];
    if (el && typeof el.scrollIntoView === 'function') {
      try {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch {
        // 忽略旧环境选项异常
      }
    }
  }, [activeTabIndex, paneCount]);

  const visibleSet = new Set(Array.isArray(visiblePaneIndices) ? visiblePaneIndices : []);
  const storeSnap = { sessionsByProject, customTitles };

  return (
    <div
      data-testid="narrow-pane-tab-bar"
      className="shrink-0 flex items-center gap-1.5 px-2 py-1 border-b border-canvas-deep bg-canvas-warm/70 min-w-0"
    >
      <div
        role="tablist"
        aria-label="打开的分屏会话"
        className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto"
      >
        {Array.from({ length: paneCount }, (_, i) => {
          const sess = paneSessions?.[i] || null;
          const active = i === activeTabIndex;
          const isVisible = visibleSet.has(i);
          const projName = sess?.projectPath ? basenameOfPath(sess.projectPath) : '';
          const title = sess ? resolveLatestSessionTitle(storeSnap, sess) : '';
          const label = title || projName || `分屏 ${i + 1}`;
          const isPending = Boolean(
            sess?.sessionId
            && Array.isArray(pendingPermissions)
            && pendingPermissions.some((p) => p?.sessionId === sess.sessionId),
          );
          const isRunning = Boolean(
            (sess?.sessionId && runningSessionIds?.has(sess.sessionId))
            || (sess?.projectPath && runningCwds?.has(sess.projectPath)),
          );
          const hasDraft = hasStoredDraft(sess);

          const fullTitle = [
            `分屏 ${i + 1}`,
            projName,
            title && title !== projName ? title : '',
            isPending ? '等待授权' : isRunning ? '运行中' : '',
            hasDraft ? '含未发送草稿' : '',
            isVisible ? '当前可见' : '已收纳（点击切换）',
          ].filter(Boolean).join(' · ');

          return (
            <button
              key={i}
              ref={(node) => { tabRefs.current[i] = node; }}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`narrow-pane-tab-${i}`}
              data-pane-visible={isVisible ? '1' : '0'}
              onClick={() => onSelectTab?.(i)}
              title={fullTitle}
              className={`shrink-0 h-7 px-2 rounded-md text-[0.75rem] font-body inline-flex items-center gap-1.5 border transition-colors whitespace-nowrap max-w-[180px] ${
                active
                  ? 'bg-canvas border-accent/40 text-ink font-medium'
                  : isVisible
                    ? 'bg-canvas/60 border-canvas-deep/70 text-ink-soft hover:bg-canvas'
                    : 'bg-transparent border-transparent text-ink-muted hover:text-ink cg-hover'
              }`}
            >
              <span className="font-mono text-[0.75rem] text-ink-faint shrink-0">{i + 1}</span>
              {isPending ? (
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse shrink-0" aria-label="待审批" />
              ) : isRunning ? (
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" aria-label="运行中" />
              ) : null}
              <span className="truncate">{label}</span>
              {hasDraft && (
                <span
                  className="inline-flex items-center gap-0.5 text-[0.6875rem] text-accent shrink-0"
                  title="含未发送草稿"
                >
                  <Edit3 size={9} />
                </span>
              )}
            </button>
          );
        })}
      </div>

      {!sidebarCollapsed && typeof onCollapseSidebar === 'function' && (
        <button
          type="button"
          data-testid="narrow-collapse-sidebar-btn"
          onClick={onCollapseSidebar}
          title="收起左栏以释放更多对话区宽度"
          className="shrink-0 h-7 px-2 rounded-md border border-canvas-deep/70 bg-canvas/80 hover:bg-canvas text-[0.75rem] text-ink-muted hover:text-ink font-body inline-flex items-center gap-1 transition-colors whitespace-nowrap"
        >
          <PanelLeft size={12} className="shrink-0" />
          <span>收起左栏</span>
        </button>
      )}
    </div>
  );
}
