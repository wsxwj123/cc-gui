import React, { useCallback, useMemo, useRef, useState } from 'react';
import { AnchoredPopover } from './SessionSelectors.jsx';
import {
  Activity,
  BarChart3,
  BookText,
  Bot,
  ChevronDown,
  Clock,
  Cpu,
  FileDiff,
  FolderTree,
  Image as ImageIcon,
  Layers,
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
  automations: Clock,
  artifacts: Layers,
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

export function formatBadgeCount(count) {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return '';
  const n = Math.floor(count);
  return n > 99 ? '99+' : String(n);
}

/**
 * r302: 「更多 ▾」按钮仅聚合未固定面板中的 attention 项（不响应 processes / running 绿点）。
 * 多项 attention 同时存在时用 ' · ' 拼接全部非空 title，全部为空时兜底 '有待处理提醒'。
 */
export function resolveHiddenAttentionStatus(hiddenIds, panelStatusMap) {
  if (!Array.isArray(hiddenIds) || !panelStatusMap || typeof panelStatusMap !== 'object') return null;
  const hits = [];
  for (const id of hiddenIds) {
    const info = panelStatusMap[id];
    if (info && info.kind === 'attention') hits.push(info);
  }
  if (hits.length === 0) return null;
  if (hits.length === 1) {
    const only = hits[0];
    const t = typeof only.title === 'string' ? only.title.trim() : '';
    return { ...only, kind: 'attention', title: t || '有待处理提醒' };
  }
  const titles = hits
    .map((h) => (typeof h.title === 'string' ? h.title.trim() : ''))
    .filter(Boolean);
  return {
    kind: 'attention',
    title: titles.length > 0 ? titles.join(' · ') : '有待处理提醒',
  };
}

function StatusDotBadge({
  statusInfo,
  panelId = null,
  className = 'top-1 right-1',
  badgeClassName = '',
  dotOnly = false,
  inlineBadge = false,
}) {
  if (!statusInfo) return null;
  const badgeText = !dotOnly ? formatBadgeCount(statusInfo.badgeCount) : '';
  if (badgeText) {
    const posClass = inlineBadge
      ? 'shrink-0'
      : `absolute ${badgeClassName || className}`;
    return (
      <span
        data-testid={panelId ? `panel-badge-${panelId}` : undefined}
        data-status={statusInfo.kind || 'attention'}
        className={`${posClass} min-w-[14px] h-[14px] px-1 rounded-full bg-red-500 text-white text-[0.6875rem] font-semibold font-mono leading-none inline-flex items-center justify-center tabular-nums pointer-events-none select-none`}
        title={statusInfo.title || ''}
      >
        {badgeText}
      </span>
    );
  }
  const tone = statusInfo.kind === 'attention'
    ? 'bg-red-500 animate-pulse'
    : 'bg-emerald-500';
  return (
    <span
      data-status={statusInfo.kind || 'running'}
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
    if (cur.includes(id)) return;
    const next = writePinnedPanels([...cur, id]);
    pinnedRef.current = next;
    setPinned(next);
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
 * 版式 C 左栏展开态顶部「快捷面板」置顶宫格（0–12 格，按固定数量动态增减）与「更多」锚定浮层。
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
  const moreBtnRef = useRef(null);
  const isMac = useMemo(() => detectIsMac(), []);

  const hiddenIds = useMemo(
    () => TOOL_PANEL_IDS.filter((id) => !pinned.includes(id)),
    [pinned],
  );

  const hiddenStatus = useMemo(
    () => resolveHiddenAttentionStatus(hiddenIds, panelStatusMap),
    [hiddenIds, panelStatusMap],
  );

  const closeMore = useCallback(() => {
    setMoreOpen(false);
  }, []);

  const handlePinClick = (id) => {
    if (pinned.includes(id)) return;
    onPin(id);
  };

  const handleUnpinClick = (id) => {
    onUnpin(id);
  };

  return (
    <section
      data-cgui="panel-dock"
      data-tour="panel-dock"
      data-testid="sidebar-quick-panels"
      className="shrink-0 px-2.5 pt-2.5 pb-2.5 border-b border-canvas-deep/55"
    >
      <div className="flex items-center justify-between gap-2 mb-2">
        <span className="text-[0.75rem] font-medium tracking-wide text-ink-faint font-body select-none">
          快捷面板
        </span>
        <button
          ref={moreBtnRef}
          type="button"
          data-tour="quick-panels-more"
          data-testid="quick-panels-more"
          onClick={() => setMoreOpen((v) => !v)}
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
          title={hiddenStatus ? `更多功能面板（${hiddenStatus.title}）` : '查看与自定义更多功能面板'}
          className={`relative h-7 px-1.5 rounded-control text-[0.75rem] font-body inline-flex items-center gap-0.5 transition-colors shrink-0 ${
            moreOpen
              ? 'bg-accent-subtle text-accent'
              : 'text-ink-muted hover:text-ink cg-hover'
          }`}
        >
          <span>更多</span>
          <ChevronDown size={11} className="shrink-0" />
          <StatusDotBadge statusInfo={hiddenStatus} dotOnly className="top-0.5 right-0.5" />
        </button>
      </div>

      {pinned.length === 0 ? (
        <div
          data-testid="quick-panels-empty"
          className="px-2 py-2 rounded-md border border-dashed border-canvas-deep/80 text-[0.75rem] text-ink-faint font-body text-center leading-snug"
        >
          暂未固定，点“更多”固定常用面板
        </div>
      ) : (
        <div data-testid="quick-panels-grid" className="cgui-quick-panels-grid grid grid-cols-4 gap-1.5 max-h-[184px] overflow-y-auto p-1.5">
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
                className={`cgui-quick-tile relative h-[50px] px-1 rounded-panel flex flex-col items-center justify-center gap-1 min-w-0 font-body${
                  active ? ' is-active' : ''
                }`}
              >
                <Icon size={15} className="shrink-0" />
                <span className="text-[0.75rem] leading-tight truncate max-w-full">{meta.shortLabel}</span>
                <StatusDotBadge
                  statusInfo={statusInfo}
                  panelId={id}
                  className="top-1 right-1"
                  badgeClassName="top-0.5 right-0.5"
                />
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
        className="w-[228px] max-w-[calc(var(--app-w,100vw)-1.5rem)] rounded-panel border border-canvas-deep shadow-popover p-2.5 space-y-2 max-h-[calc(var(--app-h,100dvh)-6rem)] overflow-y-auto"
      >
        <div>
          <div className="flex items-center justify-between text-[0.75rem] text-ink-faint font-body mb-1.5">
            <span>已固定快捷面板</span>
            <span className="font-mono tabular-nums">
              {pinned.length}/{TOOL_PANEL_IDS.length}
            </span>
          </div>
          {pinned.length === 0 ? (
            <div className="text-[0.75rem] text-ink-faint font-body px-2 py-1.5 rounded-md bg-canvas-warm/60">
              当前未固定任何项，点下方图钉可固定到快捷面板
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
                    className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md bg-canvas-warm border border-canvas-deep/70 text-[0.75rem] text-ink font-body"
                  >
                    <Icon size={11} className="text-ink-muted shrink-0" />
                    <span>{meta.shortLabel}</span>
                    <button
                      type="button"
                      data-testid={`unpin-panel-${id}`}
                      onClick={() => handleUnpinClick(id)}
                      aria-label={`取消固定${meta.shortLabel}`}
                      title={`取消固定「${meta.shortLabel}」`}
                      className="w-4 h-4 rounded inline-flex items-center justify-center text-ink-faint hover:text-ink cg-hover-strong transition-colors"
                    >
                      <X size={10} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </div>

        <div className="border-t border-canvas-deep/60 pt-2">
          <div className="text-[0.75rem] text-ink-faint font-body mb-1">
            更多功能面板（共 {hiddenIds.length} 项）
          </div>
          {hiddenIds.length === 0 ? (
            <div
              data-testid="quick-panels-all-pinned"
              className="text-[0.75rem] text-ink-faint font-body px-2 py-1.5 rounded-md bg-canvas-warm/60 leading-snug"
            >
              全部 {TOOL_PANEL_IDS.length} 项已固定，点上方 × 可取消固定
            </div>
          ) : (
          <div className="space-y-0.5">
            {hiddenIds.map((id) => {
              const meta = PANEL_META[id];
              const Icon = PANEL_ICONS[id];
              if (!meta || !Icon) return null;
              const active = rightPanel === id;
              const shortcut = formatPanelShortcut(id, isMac);
              const statusInfo = panelStatusMap[id] || null;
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
                      {!formatBadgeCount(statusInfo?.badgeCount) && (
                        <StatusDotBadge statusInfo={statusInfo} dotOnly className="-top-0.5 -right-0.5" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[0.8125rem]">{meta.shortLabel}</span>
                    {formatBadgeCount(statusInfo?.badgeCount) && (
                      <StatusDotBadge statusInfo={statusInfo} panelId={id} inlineBadge />
                    )}
                    {shortcut && (
                      <span className="shrink-0 text-[0.75rem] font-mono text-ink-faint">
                        {shortcut}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    data-testid={`pin-panel-${id}`}
                    onClick={() => handlePinClick(id)}
                    aria-label={`固定${meta.shortLabel}`}
                    title={`固定「${meta.shortLabel}」到快捷面板`}
                    className="w-7 h-7 mr-0.5 rounded-md inline-flex items-center justify-center shrink-0 transition-colors text-ink-faint hover:text-accent hover:bg-accent/10"
                  >
                    <Pin size={12} />
                  </button>
                </div>
              );
            })}
          </div>
          )}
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
        className={`relative h-7 px-2 rounded-control transition-colors inline-flex items-center gap-1.5 text-[0.75rem] font-body shrink-0 ${
          active
            ? 'bg-accent-subtle text-accent font-medium'
            : 'text-ink-muted hover:text-ink cg-hover'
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
            className="text-[0.75rem] font-mono text-ink-faint tabular-nums px-1.5 select-text truncate"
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
        className={`relative w-[28px] h-[28px] rounded-md transition-colors inline-flex items-center justify-center shrink-0 ${
          active
            ? 'bg-accent-subtle text-accent'
            : 'text-ink-muted hover:text-ink cg-hover'
        }`}
      >
        <Icon size={15} className="shrink-0" />
        <StatusDotBadge
          statusInfo={statusInfo}
          panelId={id}
          className="top-0.5 right-0.5"
          badgeClassName="-top-1 -right-1.5 !min-w-[14px] !h-[14px] !px-[3px] !text-[0.6875rem]"
        />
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
      <div className="flex-1 min-h-0 w-full overflow-y-auto overflow-x-hidden py-1.5 flex flex-col items-center gap-1">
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
          className={`relative w-[28px] h-[28px] rounded-md transition-colors inline-flex items-center justify-center shrink-0 ${
            settingsActive
              ? 'bg-accent-subtle text-accent'
              : 'text-ink-muted hover:text-ink cg-hover'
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
            className="w-[32px] h-[20px] inline-flex items-center justify-center text-[0.6875rem] font-mono text-ink-faint tabular-nums select-text"
            title={`CC-GUI v${appVersion}`}
          >
            {compactTail}
          </span>
        ) : null}
      </div>
    </aside>
  );
}
