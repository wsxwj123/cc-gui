import React, { useCallback, useMemo, useRef, useState } from 'react';
import { AnchoredPopover } from './SessionSelectors.jsx';
import {
  Activity,
  BarChart3,
  BookText,
  Bot,
  ChevronDown,
  Cpu,
  FileDiff,
  FolderTree,
  Image as ImageIcon,
  Package,
  Pin,
  Settings,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from './Icon.jsx';
import {
  TOOL_PANEL_IDS,
  PANEL_META,
  MAX_PINNED_PANELS,
  readPinnedPanels,
  writePinnedPanels,
  formatPanelShortcut,
} from '../utils/layoutBudget.js';

const EMPTY_STATUS_MAP = Object.freeze({});

const PANEL_ICONS = Object.freeze({
  files: FolderTree,
  term: Terminal,
  changes: FileDiff,
  monitor: Activity,
  agents: Bot,
  usage: BarChart3,
  processes: Cpu,
  mcp: Wrench,
  skills: Sparkles,
  memory: BookText,
  image: ImageIcon,
  market: Package,
  settings: Settings,
});

function detectIsMac() {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
}

function panelTooltip(id, isMac, statusInfo) {
  const meta = PANEL_META[id];
  if (!meta) return '';
  const shortcut = formatPanelShortcut(id, isMac);
  const base = shortcut ? `${meta.label} (${shortcut})` : meta.label;
  return statusInfo?.title ? `${base} — ${statusInfo.title}` : base;
}

function StatusDotBadge({ statusInfo, className = 'top-1 right-1' }) {
  if (!statusInfo) return null;
  const tone = statusInfo.kind === 'attention'
    ? 'bg-red-500 animate-pulse'
    : 'bg-emerald-500';
  return (
    <span
      className={`absolute ${className} w-1.5 h-1.5 rounded-full ${tone} pointer-events-none`}
      title={statusInfo.title || ''}
      aria-hidden="true"
    />
  );
}

/**
 * 快捷面板置顶状态 Hook（展开态宫格与 44px 收起轨共用单一数据源并持久化）。
 */
export function usePinnedPanels() {
  const [pinned, setPinned] = useState(() => readPinnedPanels());
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;

  const pinPanel = useCallback((id) => {
    const cur = pinnedRef.current;
    if (cur.includes(id)) {
      return { ok: true, full: false };
    }
    if (cur.length >= MAX_PINNED_PANELS) {
      return { ok: false, full: true };
    }
    const next = writePinnedPanels([...cur, id]);
    pinnedRef.current = next;
    setPinned(next);
    return { ok: true, full: false };
  }, []);

  const unpinPanel = useCallback((id) => {
    const cur = pinnedRef.current;
    if (!cur.includes(id)) return;
    const next = writePinnedPanels(cur.filter((item) => item !== id));
    pinnedRef.current = next;
    setPinned(next);
  }, []);

  return { pinned, pinPanel, unpinPanel };
}

/**
 * 版式 C 左栏展开态顶部「快捷面板」置顶宫格（0–4 格）与「更多」锚定浮层。
 * 挂 data-cgui="panel-dock" data-tour="panel-dock"。
 */
export function SidebarQuickPanelsExpanded({
  pinned,
  onPin,
  onUnpin,
  rightPanel,
  onTogglePanel,
  panelStatusMap = EMPTY_STATUS_MAP,
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const [fullHint, setFullHint] = useState(false);
  const moreBtnRef = useRef(null);
  const isMac = useMemo(() => detectIsMac(), []);

  const hiddenIds = useMemo(
    () => TOOL_PANEL_IDS.filter((id) => !pinned.includes(id)),
    [pinned],
  );

  const hiddenStatus = useMemo(() => {
    let fallback = null;
    for (const id of hiddenIds) {
      const info = panelStatusMap[id];
      if (!info) continue;
      if (info.kind === 'attention') return info;
      if (!fallback) fallback = info;
    }
    return fallback;
  }, [hiddenIds, panelStatusMap]);

  const closeMore = useCallback(() => {
    setMoreOpen(false);
    setFullHint(false);
  }, []);

  const handlePinClick = (id) => {
    if (pinned.includes(id)) return;
    if (pinned.length >= MAX_PINNED_PANELS) {
      setFullHint(true);
      return;
    }
    const res = onPin(id);
    if (res?.full) setFullHint(true);
    else setFullHint(false);
  };

  const handleUnpinClick = (id) => {
    onUnpin(id);
    setFullHint(false);
  };

  return (
    <section
      data-cgui="panel-dock"
      data-tour="panel-dock"
      data-testid="sidebar-quick-panels"
      className="shrink-0 px-2.5 pt-2.5 pb-2 border-b border-canvas-deep/60"
    >
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <span className="text-[10.5px] font-medium uppercase tracking-wider text-ink-faint font-body select-none">
          快捷面板
        </span>
        <button
          ref={moreBtnRef}
          type="button"
          data-tour="quick-panels-more"
          data-testid="quick-panels-more"
          onClick={() => {
            setMoreOpen((v) => {
              if (v) setFullHint(false);
              return !v;
            });
          }}
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
          title={hiddenStatus ? `更多功能面板（${hiddenStatus.title || '有进行中状态'}）` : '查看与自定义更多功能面板'}
          className={`relative h-6 px-1.5 rounded-md text-[11px] font-body inline-flex items-center gap-0.5 transition-colors shrink-0 ${
            moreOpen
              ? 'bg-accent-subtle text-accent'
              : 'text-ink-muted hover:text-ink hover:bg-black/5'
          }`}
        >
          <span>更多</span>
          <ChevronDown size={11} className="shrink-0" />
          <StatusDotBadge statusInfo={hiddenStatus} className="top-0.5 right-0.5" />
        </button>
      </div>

      {pinned.length === 0 ? (
        <div
          data-testid="quick-panels-empty"
          className="px-2 py-2 rounded-md border border-dashed border-canvas-deep/80 text-[11px] text-ink-faint font-body text-center leading-snug"
        >
          暂未固定，点“更多”选择最多 4 项
        </div>
      ) : (
        <div data-testid="quick-panels-grid" className="grid grid-cols-4 gap-1">
          {pinned.map((id) => {
            const meta = PANEL_META[id];
            const Icon = PANEL_ICONS[id];
            if (!meta || !Icon) return null;
            const active = rightPanel === id;
            const statusInfo = panelStatusMap[id] || null;
            return (
              <button
                key={id}
                type="button"
                data-tour={`panel-${id}`}
                data-testid={`quick-panel-${id}`}
                onClick={() => onTogglePanel(id)}
                aria-pressed={active}
                aria-label={meta.shortLabel}
                title={panelTooltip(id, isMac, statusInfo)}
                className={`relative h-12 px-1 rounded-md transition-colors flex flex-col items-center justify-center gap-1 min-w-0 font-body ${
                  active
                    ? 'bg-accent-subtle text-accent font-medium'
                    : 'text-ink-muted hover:text-ink hover:bg-black/5'
                }`}
              >
                <Icon size={15} className="shrink-0" />
                <span className="text-[10.5px] leading-none truncate max-w-full">{meta.shortLabel}</span>
                <StatusDotBadge statusInfo={statusInfo} className="top-1 right-1" />
              </button>
            );
          })}
        </div>
      )}

      <AnchoredPopover
        anchorRef={moreBtnRef}
        open={moreOpen}
        onRequestClose={closeMore}
        drop="down"
        align="left"
        gap={6}
        data-testid="quick-panels-popover"
        className="w-[268px] max-w-[calc(var(--app-w,100vw)-1.5rem)] rounded-panel border border-canvas-deep shadow-popover p-2.5 space-y-2 max-h-[calc(var(--app-h,100dvh)-6rem)] overflow-y-auto"
      >
        <div>
          <div className="flex items-center justify-between text-[10.5px] text-ink-faint font-body mb-1.5">
            <span>已固定快捷面板</span>
            <span className="font-mono tabular-nums">
              {pinned.length}/{MAX_PINNED_PANELS}
            </span>
          </div>
          {pinned.length === 0 ? (
            <div className="text-[11px] text-ink-faint font-body px-2 py-1.5 rounded-md bg-canvas-warm/60">
              当前未固定任何项，点下方图钉可固定最多 4 项
            </div>
          ) : (
            <div className="flex flex-wrap gap-1">
              {pinned.map((id) => {
                const meta = PANEL_META[id];
                const Icon = PANEL_ICONS[id];
                if (!meta || !Icon) return null;
                return (
                  <span
                    key={id}
                    data-testid={`pinned-chip-${id}`}
                    className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md bg-canvas-warm border border-canvas-deep/70 text-[11px] text-ink font-body"
                  >
                    <Icon size={11} className="text-ink-muted shrink-0" />
                    <span>{meta.shortLabel}</span>
                    <button
                      type="button"
                      data-testid={`unpin-panel-${id}`}
                      onClick={() => handleUnpinClick(id)}
                      aria-label={`取消固定${meta.shortLabel}`}
                      title={`取消固定「${meta.shortLabel}」`}
                      className="w-4 h-4 rounded inline-flex items-center justify-center text-ink-faint hover:text-ink hover:bg-black/10 transition-colors"
                    >
                      <X size={10} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}
          {fullHint && (
            <div
              role="status"
              data-testid="quick-panels-full-hint"
              className="mt-1.5 px-2 py-1 rounded-md bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-700 font-body leading-snug"
            >
              已满 4 格：请先取消上方任一项再固定
            </div>
          )}
        </div>

        <div className="border-t border-canvas-deep/60 pt-2">
          <div className="text-[10.5px] text-ink-faint font-body mb-1">
            更多功能面板（共 {hiddenIds.length} 项）
          </div>
          <div className="space-y-0.5">
            {hiddenIds.map((id) => {
              const meta = PANEL_META[id];
              const Icon = PANEL_ICONS[id];
              if (!meta || !Icon) return null;
              const active = rightPanel === id;
              const shortcut = formatPanelShortcut(id, isMac);
              const statusInfo = panelStatusMap[id] || null;
              const isFull = pinned.length >= MAX_PINNED_PANELS;
              return (
                <div
                  key={id}
                  className={`flex items-center gap-1 rounded-md transition-colors ${
                    active ? 'bg-accent-subtle text-accent' : 'hover:bg-canvas-warm text-ink'
                  }`}
                >
                  <button
                    type="button"
                    data-testid={`more-panel-${id}`}
                    onClick={() => {
                      onTogglePanel(id);
                      closeMore();
                    }}
                    title={panelTooltip(id, isMac, statusInfo)}
                    className="flex-1 min-w-0 px-2 py-1.5 text-left flex items-center gap-2 font-body"
                  >
                    <span className="relative shrink-0 inline-flex items-center justify-center">
                      <Icon size={14} className={active ? 'text-accent' : 'text-ink-muted'} />
                      <StatusDotBadge statusInfo={statusInfo} className="-top-0.5 -right-0.5" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[11.5px]">{meta.label}</span>
                    {shortcut && (
                      <span className="shrink-0 text-[10px] font-mono text-ink-faint">
                        {shortcut}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    data-testid={`pin-panel-${id}`}
                    onClick={() => handlePinClick(id)}
                    aria-label={`固定${meta.shortLabel}`}
                    title={isFull ? '已满 4 格，请先取消上方任一项' : `固定「${meta.shortLabel}」到快捷面板`}
                    className={`w-7 h-7 mr-0.5 rounded-md inline-flex items-center justify-center shrink-0 transition-colors ${
                      isFull
                        ? 'text-ink-faint hover:text-amber-600 hover:bg-amber-500/10'
                        : 'text-ink-faint hover:text-accent hover:bg-accent/10'
                    }`}
                  >
                    <Pin size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </AnchoredPopover>
    </section>
  );
}

/**
 * 版式 C 左栏展开态底栏：左侧「设置」+ 右侧更新位插槽（供 Phase 3 接入 SidebarUpdateControl）。
 */
export function SidebarFooter({
  rightPanel,
  onToggleSettings,
  updateNotice = null,
  appVersion = '',
  renderFooterUpdateSlot = null,
}) {
  const isMac = useMemo(() => detectIsMac(), []);
  const settingsShortcut = formatPanelShortcut('settings', isMac);
  const active = rightPanel === 'settings';

  return (
    <div
      data-testid="sidebar-footer"
      className="shrink-0 px-2 py-1.5 border-t border-canvas-deep/60 flex items-center justify-between gap-1.5"
    >
      <button
        type="button"
        data-cgui="settings-btn"
        data-tour="panel-settings"
        onClick={onToggleSettings}
        aria-pressed={active}
        aria-label="设置"
        title={`设置${settingsShortcut ? ` (${settingsShortcut})` : ''}`}
        className={`relative h-7 px-2 rounded-md transition-colors inline-flex items-center gap-1.5 text-[11.5px] font-body shrink-0 ${
          active
            ? 'bg-accent-subtle text-accent font-medium'
            : 'text-ink-muted hover:text-ink hover:bg-black/5'
        }`}
      >
        <Settings size={14} className="shrink-0" />
        <span>设置</span>
        {updateNotice && !renderFooterUpdateSlot && (
          <span
            className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse shrink-0"
            title="有可用更新"
            aria-hidden="true"
          />
        )}
      </button>

      <div className="min-w-0 flex items-center justify-end">
        {renderFooterUpdateSlot ? (
          renderFooterUpdateSlot({ compact: false })
        ) : appVersion ? (
          <span
            data-testid="sidebar-version-placeholder"
            className="text-[11px] font-mono text-ink-faint tabular-nums px-1.5 select-none truncate"
            title={`CC-GUI v${appVersion}`}
          >
            {appVersion}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 版式 C 左栏收起态 44px 全工具轨：
 * - 挂 data-cgui="panel-dock" data-tour="panel-dock"，双态锚点恒可见；
 * - 纵向直接展示全部 12 个功能面板实体 28×28 图标（窄高可滚动，无二级折叠）；
 * - 仅在 pinned 非空且 hiddenIds 非空时渲染中间细分割线（0 格不画多余分割线）；
 * - 底部固定放置「设置」实体 28×28 按钮（静态 data-cgui="settings-btn"）与更新位插槽。
 */
export function SidebarCollapsedRail({
  pinned,
  rightPanel,
  onTogglePanel,
  panelStatusMap = EMPTY_STATUS_MAP,
  updateNotice = null,
  appVersion = '',
  renderFooterUpdateSlot = null,
}) {
  const isMac = useMemo(() => detectIsMac(), []);
  const hiddenIds = useMemo(
    () => TOOL_PANEL_IDS.filter((id) => !pinned.includes(id)),
    [pinned],
  );
  const settingsShortcut = formatPanelShortcut('settings', isMac);
  const settingsActive = rightPanel === 'settings';
  const showDivider = pinned.length > 0 && hiddenIds.length > 0;
  const compactTail = appVersion ? (appVersion.split('.').pop() || appVersion) : '';

  const renderRailButton = (id) => {
    const meta = PANEL_META[id];
    const Icon = PANEL_ICONS[id];
    if (!meta || !Icon) return null;
    const active = rightPanel === id;
    const statusInfo = panelStatusMap[id] || null;
    return (
      <button
        key={id}
        type="button"
        data-tour={`panel-${id}`}
        data-testid={`rail-panel-${id}`}
        onClick={() => onTogglePanel(id)}
        aria-label={meta.shortLabel}
        aria-pressed={active}
        title={panelTooltip(id, isMac, statusInfo)}
        className={`relative w-7 h-7 rounded-md transition-colors inline-flex items-center justify-center shrink-0 ${
          active
            ? 'bg-accent-subtle text-accent'
            : 'text-ink-muted hover:text-ink hover:bg-black/5'
        }`}
      >
        <Icon size={15} className="shrink-0" />
        <StatusDotBadge statusInfo={statusInfo} className="top-0.5 right-0.5" />
      </button>
    );
  };

  return (
    <aside
      style={{ width: 44 }}
      data-cgui="panel-dock"
      data-tour="panel-dock"
      data-testid="sidebar-collapsed-rail"
      className="sidebar-flank w-[44px] shrink-0 flex flex-col items-center overflow-hidden border-r border-canvas-deep/60"
    >
      <div className="flex-1 min-h-0 w-full overflow-y-auto py-1.5 flex flex-col items-center gap-1">
        {pinned.map(renderRailButton)}
        {showDivider && (
          <div
            data-testid="rail-pinned-divider"
            className="w-5 h-px bg-canvas-deep/80 my-0.5 shrink-0"
            aria-hidden="true"
          />
        )}
        {hiddenIds.map(renderRailButton)}
      </div>

      <div className="shrink-0 w-full py-1.5 border-t border-canvas-deep/60 flex flex-col items-center gap-1">
        <button
          type="button"
          data-cgui="settings-btn"
          data-tour="panel-settings"
          onClick={() => onTogglePanel('settings')}
          aria-label="设置"
          aria-pressed={settingsActive}
          title={`设置${settingsShortcut ? ` (${settingsShortcut})` : ''}`}
          className={`relative w-7 h-7 rounded-md transition-colors inline-flex items-center justify-center shrink-0 ${
            settingsActive
              ? 'bg-accent-subtle text-accent'
              : 'text-ink-muted hover:text-ink hover:bg-black/5'
          }`}
        >
          <Settings size={15} className="shrink-0" />
          {updateNotice && !renderFooterUpdateSlot && (
            <span
              className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse pointer-events-none"
              title="有可用更新"
              aria-hidden="true"
            />
          )}
        </button>

        {renderFooterUpdateSlot ? (
          <div className="w-full flex flex-col items-center">
            {renderFooterUpdateSlot({ compact: true })}
          </div>
        ) : compactTail ? (
          <span
            data-testid="sidebar-version-placeholder"
            className="w-7 h-5 inline-flex items-center justify-center text-[9.5px] font-mono text-ink-faint tabular-nums select-none"
            title={`CC-GUI v${appVersion}`}
          >
            {compactTail}
          </span>
        ) : null}
      </div>
    </aside>
  );
}
