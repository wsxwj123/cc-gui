import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  BookText,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Cpu,
  FileDiff,
  FolderTree,
  Globe,
  GripVertical,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Pin,
  Plus,
  RotateCcw,
  Settings,
  Terminal,
  Wrench,
  X,
} from './Icon.jsx';
import { AnchoredPopover } from './SessionSelectors.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import {
  DEFAULT_PINNED_PANELS,
  TOOL_PANEL_IDS,
  PANEL_META,
  SETTINGS_SHORTCUT_TO_TAB,
  readPinnedPanels,
  writePinnedPanels,
  formatPanelShortcut,
} from '../utils/layoutBudget.js';

const EMPTY_STATUS_MAP = Object.freeze({});

const PANEL_ICONS = Object.freeze({
  files: FolderTree,
  automations: Clock,
  browser: Globe,
  term: Terminal,
  changes: FileDiff,
  artifacts: Layers,
  image: ImageIcon,
  extensions: Wrench,
  usage: BarChart3,
  agents: Bot,
  memory: BookText,
  processes: Cpu,
});

function isQuickPanelActive(id, rightPanel, activeSettingsTab, activeSettingsSection) {
  if (Object.hasOwn(SETTINGS_SHORTCUT_TO_TAB, id)) {
    if (!activeSettingsTab) return false;
    const target = SETTINGS_SHORTCUT_TO_TAB[id];
    if (target.section) {
      return activeSettingsTab === target.tab && activeSettingsSection === target.section;
    }
    return activeSettingsTab === target.tab;
  }
  return rightPanel === id;
}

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
 * r302: 折叠按钮仅聚合未固定面板中的 attention 项（不响应 processes / running 绿点）。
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
  activeOnAccent = false,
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
        className={`${posClass} min-w-[16px] h-[16px] px-1 rounded-full bg-red-500 text-white text-[length:var(--fs-meta)] font-semibold font-mono leading-[1.2] inline-flex items-center justify-center tabular-nums pointer-events-none select-none`}
        title={statusInfo.title || ''}
      >
        {badgeText}
      </span>
    );
  }
  const tone = activeOnAccent
    ? ''
    : (statusInfo.kind === 'attention' ? 'bg-red-500 animate-pulse' : 'bg-emerald-500');
  const posClass = inlineBadge ? 'shrink-0' : `absolute ${className}`;
  return (
    <span
      data-status={statusInfo.kind || 'running'}
      className={`${posClass} w-1.5 h-1.5 rounded-full ${tone} pointer-events-none`}
      style={activeOnAccent ? { background: 'var(--color-on-accent)' } : undefined}
      title={statusInfo.title || ''}
      aria-hidden="true"
    />
  );
}

/**
 * 快捷面板置顶状态 Hook（展开态明文直列导航与 44px 收起轨共用单一数据源并持久化）。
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

  const reorderPinned = useCallback((nextList) => {
    const next = writePinnedPanels(nextList);
    pinnedRef.current = next;
    setPinned(next);
  }, []);

  const resetPinned = useCallback(() => {
    const next = writePinnedPanels([...DEFAULT_PINNED_PANELS]);
    pinnedRef.current = next;
    setPinned(next);
  }, []);

  return { pinned, pinPanel, unpinPanel, reorderPinned, resetPinned };
}

/**
 * r325 左栏展开态「明文直列快捷导航」+ 双列原地展开其余工具 + 常驻自定义拖拽/键盘重排。
 * 严禁任何 <button> 嵌套 <button>；功能主钮与控制按钮以 data-cgui-dock-item / data-cgui-dock-ctrl 严格隔离。
 */
export function SidebarQuickPanelsExpanded({
  pinned,
  onPin,
  onUnpin,
  onReorder = null,
  onReset = null,
  rightPanel,
  activeSettingsTab = null,
  activeSettingsSection = null,
  onTogglePanel,
  panelStatusMap = EMPTY_STATUS_MAP,
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const [customizing, setCustomizing] = useState(false);
  const [draggingId, setDraggingId] = useState(null);
  const isMac = useMemo(() => detectIsMac(), []);
  const navRef = useRef(null);
  const sectionRef = useRef(null);
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const dragCleanupRef = useRef(null);

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  const hiddenIds = useMemo(
    () => TOOL_PANEL_IDS.filter((id) => !pinned.includes(id)),
    [pinned],
  );

  const hiddenStatus = useMemo(
    () => resolveHiddenAttentionStatus(hiddenIds, panelStatusMap),
    [hiddenIds, panelStatusMap],
  );

  const focusControl = useCallback((selector) => {
    if (typeof requestAnimationFrame === 'undefined') return;
    requestAnimationFrame(() => {
      const root = sectionRef.current || document;
      const target = root.querySelector(selector);
      if (target && !target.disabled && typeof target.focus === 'function') {
        target.focus();
      }
    });
  }, []);

  const commitReorder = useCallback((nextList) => {
    if (typeof onReorder === 'function') {
      onReorder(nextList);
    } else {
      writePinnedPanels(nextList);
    }
  }, [onReorder]);

  const handleMove = useCallback((id, delta) => {
    const cur = pinnedRef.current;
    const idx = cur.indexOf(id);
    if (idx < 0) return;
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= cur.length) return;
    const next = [...cur];
    const [item] = next.splice(idx, 1);
    next.splice(targetIdx, 0, item);
    commitReorder(next);

    // 焦点安全迁移：目标按钮因到顶/到底禁用时，立即迁移至同行其他合法按钮，避免焦点退回 document.body
    if (delta < 0 && targetIdx === 0) {
      focusControl(
        next.length > 1
          ? `[data-testid="move-down-panel-${id}"]`
          : `[data-testid="unpin-panel-${id}"]`,
      );
    } else if (delta > 0 && targetIdx === next.length - 1) {
      focusControl(
        next.length > 1
          ? `[data-testid="move-up-panel-${id}"]`
          : `[data-testid="unpin-panel-${id}"]`,
      );
    }
  }, [commitReorder, focusControl]);

  const handleUnpinWithFocus = useCallback((id, idx) => {
    const cur = pinnedRef.current;
    const remaining = cur.filter((x) => x !== id);
    onUnpin(id);
    if (remaining.length > 0) {
      const nextId = remaining[Math.min(idx, remaining.length - 1)];
      focusControl(`[data-testid="unpin-panel-${nextId}"], [data-testid="quick-panel-${nextId}"]`);
    } else {
      focusControl('[data-testid="quick-panels-customize-toggle"]');
    }
  }, [onUnpin, focusControl]);

  const handleReset = useCallback(() => {
    if (typeof onReset === 'function') {
      onReset();
    } else {
      commitReorder([...DEFAULT_PINNED_PANELS]);
    }
  }, [onReset, commitReorder]);

  const handlePointerDragStart = useCallback((e, id) => {
    if (e.pointerType !== 'touch' && (e.button !== 0 || e.ctrlKey)) return;
    e.preventDefault();
    e.stopPropagation();
    dragCleanupRef.current?.();

    const pointerId = e.pointerId;
    try { e.currentTarget.setPointerCapture?.(pointerId); } catch {}
    setDraggingId(id);

    const onPointerMove = (ev) => {
      if (ev.pointerId !== pointerId) return;
      const listEl = navRef.current;
      if (!listEl) return;
      const rows = Array.from(listEl.querySelectorAll('[data-panel-row-id]'));
      if (rows.length < 2) return;
      const cur = pinnedRef.current;
      const fromIdx = cur.indexOf(id);
      if (fromIdx < 0) return;

      let targetIdx = fromIdx;
      for (let i = 0; i < rows.length; i += 1) {
        const rect = rows[i].getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (ev.clientY < midY) {
          targetIdx = i;
          break;
        }
        targetIdx = i;
      }
      if (targetIdx !== fromIdx && targetIdx >= 0 && targetIdx < cur.length) {
        const next = [...cur];
        const [moved] = next.splice(fromIdx, 1);
        next.splice(targetIdx, 0, moved);
        commitReorder(next);
      }
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      window.removeEventListener('blur', onEnd);
      setDraggingId(null);
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
    };

    const onEnd = (ev) => {
      if (ev && ev.pointerId !== undefined && ev.pointerId !== pointerId) return;
      cleanup();
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    window.addEventListener('blur', onEnd);
  }, [commitReorder]);

  return (
    <section
      ref={sectionRef}
      data-cgui="panel-dock"
      data-tour="panel-dock"
      data-testid="sidebar-quick-panels"
      data-customizing={customizing ? '1' : undefined}
      className="shrink-0 px-[10px] pt-1 pb-2 border-b border-canvas-deep/55"
    >
      {pinned.length === 0 ? (
        <div
          data-testid="quick-panels-empty"
          className="px-2.5 py-2 rounded-md border border-dashed border-canvas-deep/80 text-[length:var(--fs-ui)] text-ink-faint font-body text-center leading-snug"
        >
          暂未固定常用入口，点击下方「更多」或「自定义」添加
        </div>
      ) : (
        <ul
          ref={navRef}
          data-testid="quick-panels-nav"
          className="flex flex-col gap-[var(--row-gap)] max-h-[300px] overflow-y-auto"
        >
          {pinned.map((id, idx) => {
            const meta = PANEL_META[id];
            const Icon = PANEL_ICONS[id];
            if (!meta || !Icon) return null;
            const active = isQuickPanelActive(id, rightPanel, activeSettingsTab, activeSettingsSection);
            const statusInfo = panelStatusMap[id] || null;
            const isDragging = draggingId === id;
            return (
              <li
                key={id}
                data-testid={`pinned-panel-row-${id}`}
                data-panel-row-id={id}
                className={`flex items-center gap-1 min-w-0 rounded-[8px] ${
                  isDragging ? 'ring-1 ring-accent bg-accent-subtle/30' : ''
                }`}
              >
                {customizing && (
                  <span
                    data-testid={`drag-handle-panel-${id}`}
                    aria-hidden="true"
                    onPointerDown={(e) => handlePointerDragStart(e, id)}
                    title={`拖动排序「${meta.navLabel}」`}
                    className="w-5 h-7 inline-flex items-center justify-center text-ink-faint hover:text-ink cursor-grab active:cursor-grabbing shrink-0 select-none touch-none"
                  >
                    <GripVertical size={14} />
                  </span>
                )}

                <button
                  type="button"
                  data-cgui-dock-item="1"
                  data-tour={`panel-${id}`}
                  data-testid={`quick-panel-${id}`}
                  data-active={active ? 'true' : undefined}
                  onClick={() => onTogglePanel(id)}
                  aria-pressed={active}
                  title={panelTooltip(id, isMac, statusInfo)}
                  className={`cgui-nav-row-btn cgui-cds-soft cgui-cds-soft-accent flex-1 min-w-0 min-h-[var(--row-h)] px-2.5 py-0.5 rounded-[8px] flex items-center gap-2.5 text-left text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-body ${
                    active ? 'is-active text-ink font-medium' : 'text-ink-soft'
                  }`}
                >
                  <Icon size={16} className={`shrink-0 ${active ? 'text-[var(--cgui-brand)]' : 'text-ink-muted'}`} />
                  <span className="flex-1 min-w-0 truncate">{meta.navLabel}</span>
                  <StatusDotBadge
                    statusInfo={statusInfo}
                    panelId={id}
                    inlineBadge
                  />
                </button>

                {customizing && (
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      data-cgui-dock-ctrl="1"
                      data-testid={`move-up-panel-${id}`}
                      disabled={idx === 0}
                      onClick={() => handleMove(id, -1)}
                      aria-label={`上移${meta.navLabel}`}
                      title="上移"
                      className="w-6 h-6 rounded inline-flex items-center justify-center text-ink-muted hover:text-ink cg-hover disabled:opacity-30 disabled:pointer-events-none"
                    >
                      <ChevronUp size={14} />
                    </button>
                    <button
                      type="button"
                      data-cgui-dock-ctrl="1"
                      data-testid={`move-down-panel-${id}`}
                      disabled={idx === pinned.length - 1}
                      onClick={() => handleMove(id, 1)}
                      aria-label={`下移${meta.navLabel}`}
                      title="下移"
                      className="w-6 h-6 rounded inline-flex items-center justify-center text-ink-muted hover:text-ink cg-hover disabled:opacity-30 disabled:pointer-events-none"
                    >
                      <ChevronDown size={14} />
                    </button>
                    <button
                      type="button"
                      data-cgui-dock-ctrl="1"
                      data-testid={`unpin-panel-${id}`}
                      onClick={() => handleUnpinWithFocus(id, idx)}
                      aria-label={`取消固定${meta.navLabel}`}
                      title={`取消固定「${meta.navLabel}」`}
                      className="w-6 h-6 rounded inline-flex items-center justify-center text-ink-muted hover:text-error cg-hover"
                    >
                      <X size={14} />
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* r352 M4: 折叠控制行 —— 12 项全常驻上限态自动隐藏「更多」，仅留右对齐「自定义」 */}
      <div className={`flex items-center gap-1 pt-1.5 ${hiddenIds.length === 0 ? 'justify-end' : ''}`}>
        {hiddenIds.length > 0 && (
          <button
            type="button"
            data-cgui-dock-ctrl="1"
            data-tour="quick-panels-more"
            data-testid="quick-panels-more"
            onClick={() => setMoreOpen((v) => !v)}
            aria-expanded={moreOpen}
            title={hiddenStatus ? `更多功能（${hiddenStatus.title}）` : '展开或收起更多快捷入口'}
            className="flex-1 min-w-0 h-7 px-2 rounded-control text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted hover:text-ink cg-hover inline-flex items-center gap-1.5 transition-colors text-left"
          >
            <span className="truncate">{moreOpen ? '收起' : '更多'}</span>
            {!moreOpen && hiddenStatus && (
              <StatusDotBadge statusInfo={hiddenStatus} dotOnly inlineBadge />
            )}
            <ChevronDown
              size={14}
              className={`shrink-0 ml-auto transition-transform ${moreOpen ? 'rotate-180' : ''}`}
            />
          </button>
        )}

        <button
          type="button"
          data-cgui-dock-ctrl="1"
          data-testid="quick-panels-customize-toggle"
          onClick={() => setCustomizing((v) => !v)}
          aria-expanded={customizing}
          title={customizing ? '完成自定义排序' : '自定义常驻入口与排序'}
          className={`h-7 px-2 rounded-control text-[length:var(--fs-meta)] leading-[1.2] font-body shrink-0 transition-colors inline-flex items-center ${
            customizing ? 'text-accent font-medium cg-hover' : 'text-ink-muted hover:text-ink cg-hover'
          }`}
        >
          {customizing ? '完成' : '自定义'}
        </button>
      </div>

      {/* 原地双列其余快捷入口胶囊网格（普通展开态渲染；自定义态切为下方可勾选常驻清单） */}
      {!customizing && moreOpen && hiddenIds.length > 0 && (
        <div
          data-testid="quick-panels-more-grid"
          className="cgui-more-panels-grid grid grid-cols-2 gap-1.5 pt-1.5"
        >
          {hiddenIds.map((id) => {
            const meta = PANEL_META[id];
            const Icon = PANEL_ICONS[id];
            if (!meta || !Icon) return null;
            const active = isQuickPanelActive(id, rightPanel, activeSettingsTab, activeSettingsSection);
            const statusInfo = panelStatusMap[id] || null;
            return (
              <div
                key={id}
                data-testid={`more-row-${id}`}
                className="group/more relative flex items-center rounded-[8px] border border-canvas-deep/55 bg-canvas/40 min-w-0"
              >
                <button
                  type="button"
                  data-cgui-dock-item="1"
                  data-testid={`more-panel-${id}`}
                  data-active={active ? 'true' : undefined}
                  onClick={() => onTogglePanel(id)}
                  aria-pressed={active}
                  title={panelTooltip(id, isMac, statusInfo)}
                  className={`cgui-more-pill-btn cgui-cds-soft cgui-cds-soft-accent flex-1 min-w-0 h-[30px] pl-2.5 pr-1 rounded-[7px] flex items-center gap-1.5 text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body ${
                    active ? 'is-active text-ink font-medium' : 'text-ink-soft'
                  }`}
                >
                  <Icon size={14} className={`shrink-0 ${active ? 'text-[var(--cgui-brand)]' : 'text-ink-muted'}`} />
                  <span className="flex-1 min-w-0 truncate">{meta.shortLabel}</span>
                  <StatusDotBadge
                    statusInfo={statusInfo}
                    panelId={id}
                    inlineBadge
                  />
                </button>
                <button
                  type="button"
                  data-cgui-dock-ctrl="1"
                  data-testid={`pin-panel-${id}`}
                  onClick={() => onPin(id)}
                  aria-label={`固定${meta.navLabel}`}
                  title={`固定「${meta.navLabel}」到导航`}
                  className="w-6 h-6 mr-0.5 rounded inline-flex items-center justify-center shrink-0 text-ink-faint hover:text-accent cg-hover transition-opacity opacity-100 md:opacity-0 md:group-hover/more:opacity-100 md:group-focus-within/more:opacity-100"
                >
                  <Pin size={14} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* 自定义态：显露未固定入口直接勾选设为常驻 */}
      {customizing && hiddenIds.length > 0 && (
        <div
          data-testid="quick-panels-customize-add-list"
          className="pt-1.5 mt-1 border-t border-canvas-deep/40 space-y-1"
        >
          <div className="px-1 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">可固定到常驻区</div>
          <div className="grid grid-cols-2 gap-1.5">
            {hiddenIds.map((id) => {
              const meta = PANEL_META[id];
              const Icon = PANEL_ICONS[id];
              if (!meta || !Icon) return null;
              return (
                <div
                  key={id}
                  data-testid={`customize-panel-${id}`}
                  className="flex items-center gap-1.5 px-2 h-[30px] rounded-[8px] border border-dashed border-canvas-deep/80 bg-canvas/40 hover:bg-canvas-warm transition-colors min-w-0"
                >
                  <input
                    type="checkbox"
                    checked={false}
                    data-cgui-dock-ctrl="1"
                    data-testid={`pin-panel-${id}`}
                    aria-label={`固定${meta.navLabel}`}
                    onChange={() => onPin(id)}
                    className="accent-accent shrink-0 cursor-pointer"
                  />
                  <Icon size={14} className="shrink-0 text-ink-muted" />
                  <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-soft truncate">{meta.shortLabel}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {customizing && (
        <div className="flex items-center justify-end pt-1.5 mt-1 border-t border-canvas-deep/40">
          <button
            type="button"
            data-cgui-dock-ctrl="1"
            data-testid="quick-panels-reset"
            onClick={handleReset}
            className="h-6 px-2 rounded-control text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-ink cg-hover font-body inline-flex items-center gap-1 transition-colors"
          >
            <RotateCcw size={14} />
            <span>恢复默认</span>
          </button>
        </div>
      )}
    </section>
  );
}

/**
 * 版式 C 左栏展开态底栏：左侧「设置」+ 右侧更新位插槽。
 */
export function SidebarFooter({
  rightPanel,
  settingsOpen = false,
  onToggleSettings,
  updateNotice = null,
  appVersion = '',
  renderFooterUpdateSlot = null,
}) {
  const isMac = useMemo(() => detectIsMac(), []);
  const active = Boolean(settingsOpen || rightPanel === 'settings');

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
        title={isMac ? '设置 (⌘,)' : '设置 (Ctrl+,)'}
        className={`relative h-7 px-2 rounded-control transition-colors inline-flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[1.2] font-body shrink-0 ${
          active
            ? 'bg-accent-subtle text-accent font-medium'
            : 'text-ink-muted hover:text-ink cg-hover'
        }`}
      >
        <Settings size={16} className="shrink-0" />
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
            className="text-[length:var(--fs-meta)] leading-[1.2] font-mono text-ink-faint tabular-nums px-1.5 select-text truncate"
            title={`桌面客户端 v${appVersion}`}
          >
            {appVersion}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * r325b 左栏收起态主区融合顶栏左端 5 控件组（彻底释放 44px 左轨宽度）：
 *  1) 展开左侧栏按钮（无重复更新红点）；
 *  2) 紧凑「+」新建对话图标钮（data-cgui="sidebar-new-chat"）；
 *  3) 紧凑「工具」下拉触发钮（data-cgui="panel-dock"，点击弹出 role="menu" 完整收纳 14 项功能面板，含焦点管理与键盘导航）；
 *  4) 独立「通用设置」图标钮（data-cgui="settings-btn"）；
 *  5) 兜底更新触发器（空闲 28×28 图标钮，非空闲 <=84px 短胶囊）。
 */
export function SidebarCollapsedTopbarControls({
  pinned,
  rightPanel,
  settingsOpen = false,
  activeSettingsTab = null,
  activeSettingsSection = null,
  onTogglePanel,
  onToggleSettings = null,
  onNewChat = null,
  onExpandSidebar,
  panelStatusMap = EMPTY_STATUS_MAP,
  renderFooterUpdateSlot = null,
  sidebarToggleIcon = null,
}) {
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsBtnRef = useRef(null);
  const toolsMenuRef = useRef(null);
  const isMac = useMemo(() => detectIsMac(), []);

  const hiddenIds = useMemo(
    () => TOOL_PANEL_IDS.filter((id) => !pinned.includes(id)),
    [pinned],
  );
  const allAttentionStatus = useMemo(() => {
    // 聚合全部 14 面板中的 attention 提醒（优先保留有数值角标的项）
    const hits = [];
    for (const id of TOOL_PANEL_IDS) {
      const info = panelStatusMap[id];
      if (info && info.kind === 'attention') hits.push(info);
    }
    if (hits.length === 0) return null;
    const totalCount = hits.reduce((acc, h) => (
      typeof h.badgeCount === 'number' && Number.isFinite(h.badgeCount) && h.badgeCount > 0
        ? acc + Math.floor(h.badgeCount)
        : acc
    ), 0);
    const titles = hits.map((h) => (typeof h.title === 'string' ? h.title.trim() : '')).filter(Boolean);
    return {
      kind: 'attention',
      ...(totalCount > 0 ? { badgeCount: totalCount } : {}),
      title: titles.length > 0 ? titles.join(' · ') : '有待处理提醒',
    };
  }, [panelStatusMap]);

  const anyToolActive = Boolean(
    TOOL_PANEL_IDS.some((id) => isQuickPanelActive(id, rightPanel, activeSettingsTab, activeSettingsSection)),
  );
  const settingsActive = Boolean(settingsOpen || rightPanel === 'settings');
  const showDivider = pinned.length > 0 && hiddenIds.length > 0;

  const closeToolsMenu = useCallback((restoreFocus = false) => {
    setToolsOpen(false);
    if (restoreFocus) {
      toolsBtnRef.current?.focus();
    }
  }, []);

  // 打开工具下拉并变为可见的同一提交周期内，同步将焦点移至当前活跃项或首项
  const focusToolsMenuItem = useCallback(() => {
    const menu = toolsMenuRef.current;
    if (!menu) return;
    const activeItem = rightPanel
      ? menu.querySelector(`[data-testid="collapsed-tool-item-${rightPanel}"]`)
      : null;
    const target = activeItem || menu.querySelector('[role="menuitem"]');
    target?.focus();
  }, [rightPanel]);

  const handleMenuKeyDown = useCallback((e) => {
    if (isImeReactKeydown(e)) return;
    const menu = toolsMenuRef.current;
    if (!menu) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeToolsMenu(true);
      return;
    }
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(idx + 1 + items.length) % items.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  }, [closeToolsMenu]);

  const renderMenuItem = (id) => {
    const meta = PANEL_META[id];
    const Icon = PANEL_ICONS[id];
    if (!meta || !Icon) return null;
    const active = isQuickPanelActive(id, rightPanel, activeSettingsTab, activeSettingsSection);
    const statusInfo = panelStatusMap[id] || null;
    const shortcut = formatPanelShortcut(id, isMac);
    return (
      <button
        key={id}
        type="button"
        role="menuitem"
        data-testid={`collapsed-tool-item-${id}`}
        data-active={active ? 'true' : undefined}
        onClick={() => {
          onTogglePanel(id);
          closeToolsMenu(true);
        }}
        title={panelTooltip(id, isMac, statusInfo)}
        className={`cgui-cds-soft cgui-cds-soft-accent w-full px-2.5 py-1.5 rounded-control flex items-center gap-2 text-left text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body ${
          active ? 'text-ink font-medium' : 'text-ink-soft'
        }`}
      >
        <Icon size={14} className={`shrink-0 ${active ? 'text-[var(--cgui-brand)]' : 'text-ink-muted'}`} />
        <span className="flex-1 min-w-0 truncate">{meta.navLabel}</span>
        <StatusDotBadge statusInfo={statusInfo} panelId={id} inlineBadge />
        {shortcut && (
          <span className="text-[length:var(--fs-meta)] leading-[1.2] font-mono shrink-0 text-ink-faint">
            {shortcut}
          </span>
        )}
        {active && <Check size={14} className="shrink-0 text-[var(--cgui-brand)]" />}
      </button>
    );
  };

  return (
    <div data-testid="collapsed-topbar-controls" data-tour="section-sidebar-collapsed" className="flex items-center gap-1 shrink-0">
      <button
        type="button"
        data-tour="sidebar-toggle"
        data-testid="sidebar-toggle"
        onClick={onExpandSidebar}
        aria-pressed={false}
        title="展开左侧栏"
        aria-label="展开左侧栏"
        className="w-[28px] h-[28px] rounded-control transition-colors inline-flex items-center justify-center shrink-0 text-ink-muted hover:text-ink cg-hover"
      >
        {sidebarToggleIcon}
      </button>

      <button
        type="button"
        data-testid="sidebar-new-session"
        data-cgui="sidebar-new-chat"
        data-tour="sidebar-new-session"
        onClick={() => onNewChat?.()}
        title={isMac ? '新建对话 (⌘N)' : '新建对话 (Ctrl+N)'}
        aria-label="新建对话"
        className="w-[28px] h-[28px] rounded-control transition-colors inline-flex items-center justify-center shrink-0 text-ink-muted hover:text-ink cg-hover"
      >
        <Plus size={16} className="shrink-0" />
      </button>

      <div className="relative inline-flex shrink-0">
        <button
          ref={toolsBtnRef}
          type="button"
          data-testid="collapsed-tools-btn"
          data-cgui="panel-dock"
          data-tour="panel-dock"
          onClick={() => setToolsOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={toolsOpen}
          aria-label="快捷工具"
          title={allAttentionStatus ? `快捷工具（${allAttentionStatus.title}）` : `快捷工具（${TOOL_PANEL_IDS.length} 项）`}
          className={`relative w-[28px] h-[28px] rounded-control transition-colors inline-flex items-center justify-center shrink-0 ${
            anyToolActive || toolsOpen
              ? 'bg-[var(--cgui-sidebar-active)] text-ink'
              : 'text-ink-muted hover:text-ink cg-hover'
          }`}
        >
          <LayoutGrid size={16} className="shrink-0" />
          <StatusDotBadge
            statusInfo={allAttentionStatus}
            className="top-0.5 right-0.5"
            badgeClassName="-top-1 -right-1.5 !min-w-[14px] !h-[14px] !px-[3px] !text-[length:var(--fs-ui)] leading-[var(--lh-ui)]"
            activeOnAccent={anyToolActive || toolsOpen}
          />
        </button>

        <AnchoredPopover
          anchorRef={toolsBtnRef}
          popoverRef={toolsMenuRef}
          open={toolsOpen}
          onRequestClose={(reason) => closeToolsMenu(reason === 'escape')}
          onVisible={focusToolsMenuItem}
          drop="down"
          align="left"
          role="menu"
          data-testid="collapsed-tools-menu"
          className="w-60 p-1.5"
        >
          <div
            onKeyDown={handleMenuKeyDown}
            aria-label="工具面板列表"
            className="space-y-0.5"
          >
            {pinned.map(renderMenuItem)}
            {showDivider && (
              <div className="my-1 border-t border-canvas-deep/60" role="separator" />
            )}
            {hiddenIds.map(renderMenuItem)}
          </div>
        </AnchoredPopover>
      </div>

      <button
        type="button"
        data-testid="collapsed-settings-btn"
        data-cgui="settings-btn"
        data-tour="panel-settings"
        onClick={() => (onToggleSettings ? onToggleSettings() : onTogglePanel('settings'))}
        aria-label="设置"
        aria-pressed={settingsActive}
        title={isMac ? '设置 (⌘,)' : '设置 (Ctrl+,)'}
        className={`relative w-[28px] h-[28px] rounded-control transition-colors inline-flex items-center justify-center shrink-0 ${
          settingsActive
            ? 'bg-[var(--cgui-sidebar-active)] text-ink'
            : 'text-ink-muted hover:text-ink cg-hover'
        }`}
      >
        <Settings size={16} className="shrink-0" />
      </button>

      {renderFooterUpdateSlot ? (
        <div className="inline-flex items-center shrink-0">
          {renderFooterUpdateSlot({ compact: true, topbarFallback: true })}
        </div>
      ) : null}

      <div className="h-4 w-px bg-canvas-deep mx-0.5 shrink-0" aria-hidden="true" />
    </div>
  );
}
