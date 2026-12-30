// r362: 内置浏览器严格单行自适应顶栏 + 3 档枚举 rAF 合批 ResizeObserver + Omnibox 自动补全浮层 + ⋯ 溢出菜单。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Bot,
  Copy,
  Download,
  ExternalLink,
  Globe,
  Home,
  Lock,
  Monitor,
  MoreHorizontal,
  MousePointerClick,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Shield,
  Smartphone,
  Square,
  Tablet,
  X,
} from './Icon.jsx';
import { AnchoredPopover, fixedCalibration } from './SessionSelectors.jsx';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import { resolveOmniboxInput } from '../utils/browserUrlRouter.js';
import { isBlankUrl } from '../utils/webPreviewSessionState.js';

const VIEWPORT_PRESETS = Object.freeze([
  { id: 'auto', label: '自适应', badge: '', icon: AppWindow },
  { id: 'desktop', label: '桌面 1280', badge: '1280px', icon: Monitor },
  { id: 'tablet', label: '平板 768', badge: '768px', icon: Tablet },
  { id: 'mobile', label: '手机 375', badge: '375px', icon: Smartphone },
]);

const SEARCH_ENGINE_LABELS = Object.freeze({
  bing: 'Bing',
  google: 'Google',
  duckduckgo: 'DuckDuckGo',
  baidu: '百度',
});

function tierFromWidth(w) {
  if (w >= 380) return 'wide';
  if (w >= 320) return 'compact';
  return 'narrow';
}

export function BrowserToolbar({
  addressInput = '',
  setAddressInput,
  loadedUrl = '',
  addressInputRef,
  onSubmitAddress,
  onSelectSuggestion,
  onRestoreAddress,
  canGoBack = false,
  canGoForward = false,
  isLoading = false,
  onBack,
  onForward,
  onReloadOrStop,
  onGoHome,
  annotationActive = false,
  annotationDisabled = true,
  onToggleAnnotation,
  viewportPreset = 'auto',
  onChangeViewport,
  isLocalDirect = false,
  isManagedRunning = false,
  instMode = null,
  instState = 'idle',
  busyAction = '',
  hasLocalSession = false,
  onSwitchToWindow,
  onSwitchToEmbedded,
  onFocusWindow,
  onSwitchBackToManaged,
  onCloseManaged,
  onResetLocal,
  onHandoffAi,
  onOpenExternal,
  onCopyUrl,
  onOpenImport,
  onOpenTakeoverSettings,
  onOpenBrowserSettings,
  devServers = [],
  quickPorts = [],
  recentUrls = [],
  importedTopSites = [],
  searchEngine = 'bing',
}) {
  const toolbarRef = useRef(null);
  const inputWrapRef = useRef(null);
  const moreBtnRef = useRef(null);
  const suggestionsBoxRef = useRef(null);
  const rafIdRef = useRef(0);

  const [toolbarTier, setToolbarTier] = useState('wide'); // 'wide' | 'compact' | 'narrow'
  const [moreOpen, setMoreOpen] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const [suggestRect, setSuggestRect] = useState(null);

  const suggestionsOpenRef = useRef(suggestionsOpen);
  suggestionsOpenRef.current = suggestionsOpen;
  const onRestoreRef = useRef(onRestoreAddress);
  onRestoreRef.current = onRestoreAddress;

  // 3 档枚举 ResizeObserver（单帧 rAF 合批防 WKWebView RO loop，拖拽期跳过，仅枚举变化才 setState）
  useEffect(() => {
    const el = toolbarRef.current;
    if (!el) return undefined;
    const measureNow = () => {
      rafIdRef.current = 0;
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      const w = Math.round(el.clientWidth || 0);
      if (w <= 0) return;
      const nextTier = tierFromWidth(w);
      setToolbarTier((prev) => (prev === nextTier ? prev : nextTier));
    };
    const scheduleMeasure = () => {
      if (rafIdRef.current) return;
      rafIdRef.current = window.requestAnimationFrame(measureNow);
    };
    scheduleMeasure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(el);
    window.addEventListener('cgui:resize-end', scheduleMeasure);
    return () => {
      if (rafIdRef.current) window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', scheduleMeasure);
    };
  }, []);

  // 地址栏 Esc 捕获监听（原 WorkBrowserPanel.jsx 迁入）：组字中 Esc 不拦截；非组字 Esc 单层退场（建议浮层打开时即使焦点离开输入框亦优先收起，否则还原地址），绝不穿透关面板
  useEffect(() => {
    const onUrlEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      const onAddressInput = Boolean(addressInputRef?.current && e.target === addressInputRef.current);
      if (suggestionsOpenRef.current) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        setSuggestionsOpen(false);
        setHighlightIdx(-1);
        return;
      }
      if (onAddressInput) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        setAddressInput(isBlankUrl(loadedUrl) ? '' : loadedUrl);
        onRestoreRef.current?.();
      }
    };
    window.addEventListener('keydown', onUrlEsc, true);
    return () => window.removeEventListener('keydown', onUrlEsc, true);
  }, [addressInputRef, loadedUrl, setAddressInput]);

  // 建议浮层位置测量（rAF 节流 + fixedCalibration --ui-zoom 坐标标定）与点击外部关闭
  useEffect(() => {
    if (!suggestionsOpen) return undefined;
    let posRafId = 0;
    const measurePosNow = () => {
      posRafId = 0;
      const el = inputWrapRef.current;
      if (!el) return;
      const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
      const cal = fixedCalibration();
      const scaleX = cal.sx || z;
      const scaleY = cal.sy || z;
      const pad = 8 * scaleX;
      const gap = 4 * scaleY;
      const r = el.getBoundingClientRect();
      const vw = window.innerWidth * (scaleX / z);
      const rawW = Math.min(Math.max(220 * scaleX, r.width), Math.max(220 * scaleX, vw - 2 * pad));
      const rawLeft = Math.max(pad, Math.min(r.left, vw - pad - rawW));
      const next = {
        left: Math.round((rawLeft - cal.ox) / cal.sx),
        top: Math.round((r.bottom + gap - cal.oy) / cal.sy),
        width: Math.round(rawW / cal.sx),
      };
      setSuggestRect((prev) => (
        prev && prev.left === next.left && prev.top === next.top && prev.width === next.width
          ? prev
          : next
      ));
    };
    const scheduleUpdatePos = () => {
      if (posRafId) return;
      posRafId = window.requestAnimationFrame(measurePosNow);
    };
    measurePosNow();
    const onDocPointerDown = (e) => {
      if (inputWrapRef.current?.contains(e.target)) return;
      if (suggestionsBoxRef.current?.contains(e.target)) return;
      setSuggestionsOpen(false);
      setHighlightIdx(-1);
    };
    window.addEventListener('resize', scheduleUpdatePos);
    window.addEventListener('scroll', scheduleUpdatePos, true);
    document.addEventListener('pointerdown', onDocPointerDown, true);
    return () => {
      if (posRafId) window.cancelAnimationFrame(posRafId);
      window.removeEventListener('resize', scheduleUpdatePos);
      window.removeEventListener('scroll', scheduleUpdatePos, true);
      document.removeEventListener('pointerdown', onDocPointerDown, true);
    };
  }, [suggestionsOpen]);

  // 构造 Omnibox 自动补全候选项（活跃开发服务 + 快捷端口 + 最近访问 + 已导入站点 + 搜索建议）
  const suggestions = useMemo(() => {
    const raw = String(addressInput || '');
    const q = raw.trim().toLowerCase();
    const list = [];
    const seenUrls = new Set();

    const matchesQuery = (text) => !q || String(text || '').toLowerCase().includes(q);
    const pushItem = (item) => {
      if (list.length >= 8) return;
      if (item.url && seenUrls.has(item.url)) return;
      if (item.url) seenUrls.add(item.url);
      list.push(item);
    };

    for (const srv of devServers || []) {
      if (matchesQuery(srv.label) || matchesQuery(srv.url) || matchesQuery(String(srv.port))) {
        pushItem({
          id: `dev-${srv.port}`,
          kind: 'dev-server',
          title: srv.label,
          subtitle: srv.url,
          url: srv.url,
          alive: true,
        });
      }
    }

    for (const url of recentUrls || []) {
      if (matchesQuery(url)) {
        pushItem({
          id: `recent-${url}`,
          kind: 'recent',
          title: url,
          subtitle: '最近访问',
          url,
        });
      }
    }

    for (const site of importedTopSites || []) {
      if (matchesQuery(site.title) || matchesQuery(site.url)) {
        pushItem({
          id: `site-${site.url}`,
          kind: 'imported',
          title: site.title || site.url,
          subtitle: site.url,
          url: site.url,
        });
      }
    }

    for (const qp of quickPorts || []) {
      const url = `http://localhost:${qp.port}`;
      if (matchesQuery(qp.label) || matchesQuery(String(qp.port)) || matchesQuery(url)) {
        pushItem({
          id: `qp-${qp.port}`,
          kind: 'quick-port',
          title: `${qp.label} (:${qp.port})`,
          subtitle: url,
          url,
        });
      }
    }

    if (q) {
      const resolved = resolveOmniboxInput(raw, { searchEngine });
      if (resolved.kind === 'search') {
        pushItem({
          id: `search-${q}`,
          kind: 'search',
          title: `使用 ${SEARCH_ENGINE_LABELS[searchEngine] || 'Bing'} 搜索「${resolved.query}」`,
          subtitle: resolved.url,
          rawQuery: raw,
        });
      }
    }

    return list;
  }, [addressInput, devServers, importedTopSites, quickPorts, recentUrls, searchEngine]);

  const submitAddressNavigation = () => {
    setSuggestionsOpen(false);
    setHighlightIdx(-1);
    onSubmitAddress?.();
  };

  const pickSuggestion = (item) => {
    setSuggestionsOpen(false);
    setHighlightIdx(-1);
    if (!item) return;
    if (item.kind === 'search') {
      onSubmitAddress?.(item.rawQuery);
    } else if (item.url) {
      onSelectSuggestion?.(item.url);
    }
  };

  const activePresetMeta = VIEWPORT_PRESETS.find((p) => p.id === viewportPreset) || VIEWPORT_PRESETS[0];
  const showViewportBadge = toolbarTier === 'wide' && viewportPreset !== 'auto';
  const currentSafeHttpUrl = /^https?:\/\//i.test(String(loadedUrl || '').trim()) ? String(loadedUrl).trim() : '';

  const addressProtocolIcon = useMemo(() => {
    const u = String(loadedUrl || addressInput || '').trim().toLowerCase();
    if (u.startsWith('https://')) return <Lock size={14} className="text-emerald-600 shrink-0" />;
    if (u.startsWith('http://')) return <Globe size={14} className="text-accent shrink-0" />;
    return <Search size={14} className="text-ink-faint shrink-0" />;
  }, [addressInput, loadedUrl]);

  const runMenuAction = (fn) => {
    setMoreOpen(false);
    fn?.();
  };

  return (
    <div
      ref={toolbarRef}
      data-testid="browser-toolbar"
      data-toolbar-tier={toolbarTier}
      className="shrink-0 h-[38px] min-h-[38px] px-2 border-b border-canvas-deep bg-canvas flex flex-nowrap items-center gap-1 min-w-0 max-w-full"
    >
      {/* 1. 后退（全档常驻） */}
      <button
        type="button"
        onClick={() => onBack?.()}
        disabled={!canGoBack}
        aria-label="后退"
        title="后退"
        className="w-7 h-7 rounded-control flex items-center justify-center text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-35 shrink-0 transition-colors"
      >
        <ArrowLeft size={14} />
      </button>

      {/* 2. 前进（narrow 折入 ⋯） */}
      {toolbarTier !== 'narrow' && (
        <button
          type="button"
          onClick={() => onForward?.()}
          disabled={!canGoForward}
          aria-label="前进"
          title="前进"
          className="w-7 h-7 rounded-control flex items-center justify-center text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-35 shrink-0 transition-colors"
        >
          <ArrowRight size={14} />
        </button>
      )}

      {/* 3. 刷新 / 停止（全档常驻） */}
      <button
        type="button"
        onClick={() => onReloadOrStop?.()}
        aria-label={isLoading ? '停止加载' : '刷新'}
        title={isLoading ? '停止加载' : '刷新'}
        className="w-7 h-7 rounded-control flex items-center justify-center text-ink-muted hover:text-ink hover:bg-canvas-warm shrink-0 transition-colors"
      >
        {isLoading ? <X size={14} /> : <RefreshCw size={14} />}
      </button>

      {/* 4. 主页（narrow 折入 ⋯） */}
      {toolbarTier !== 'narrow' && (
        <button
          type="button"
          data-testid="browser-home-btn"
          onClick={() => onGoHome?.()}
          aria-label="主页"
          title="主页"
          className="w-7 h-7 rounded-control flex items-center justify-center text-ink-muted hover:text-ink hover:bg-canvas-warm shrink-0 transition-colors"
        >
          <Home size={14} />
        </button>
      )}

      {/* 5. Omnibox 地址栏（input 占满容器宽，保证全档位 >=140px） */}
      <div ref={inputWrapRef} className="relative flex-1 min-w-0 flex items-center">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 flex items-center justify-center"
        >
          {addressProtocolIcon}
        </span>
        <input
          ref={addressInputRef}
          type="text"
          value={addressInput}
          onChange={(e) => {
            setAddressInput(e.target.value);
            setSuggestionsOpen(true);
            setHighlightIdx(-1);
          }}
          onFocus={() => setSuggestionsOpen(true)}
          onKeyDown={(e) => {
            if (isImeReactKeydown(e)) return;
            if (e.key === 'ArrowDown') {
              if (suggestions.length > 0) {
                e.preventDefault();
                setSuggestionsOpen(true);
                setHighlightIdx((idx) => (idx + 1) % suggestions.length);
              }
              return;
            }
            if (e.key === 'ArrowUp') {
              if (suggestions.length > 0) {
                e.preventDefault();
                setSuggestionsOpen(true);
                setHighlightIdx((idx) => (idx <= 0 ? suggestions.length - 1 : idx - 1));
              }
              return;
            }
            if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
              e.preventDefault();
              if (suggestionsOpen && highlightIdx >= 0 && suggestions[highlightIdx]) {
                pickSuggestion(suggestions[highlightIdx]);
              } else {
                submitAddressNavigation();
              }
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent?.stopImmediatePropagation?.();
              if (suggestionsOpen) {
                setSuggestionsOpen(false);
                setHighlightIdx(-1);
              } else {
                setAddressInput(isBlankUrl(loadedUrl) ? '' : loadedUrl);
                onRestoreAddress?.();
              }
            }
          }}
          data-testid="browser-address-input"
          aria-label="浏览器地址栏"
          placeholder="搜索或输入网址 / localhost:端口"
          className={`w-full h-7 rounded-control bg-canvas-warm/60 border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink placeholder:font-body placeholder:text-ink-faint focus:outline-none focus:border-accent pl-7 ${
            showViewportBadge ? 'pr-16' : 'pr-2'
          }`}
        />
        {showViewportBadge && (
          <button
            type="button"
            data-testid="browser-viewport-badge"
            onClick={() => onChangeViewport?.('auto')}
            title="点击复位自适应视口"
            className="absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-accent-subtle text-accent border border-accent/35 text-[length:var(--fs-meta)] leading-[1.2] font-mono hover:bg-accent/15"
          >
            <span>{activePresetMeta.badge}</span>
            <X size={14} />
          </button>
        )}
      </div>

      {/* 6. 点选/标注（仅 wide 常驻，compact/narrow 折入 ⋯） */}
      {toolbarTier === 'wide' && (
        <button
          type="button"
          data-testid="browser-annotation-toggle"
          aria-pressed={annotationActive ? 'true' : 'false'}
          aria-label="点选/标注"
          title="点选/标注页面元素"
          disabled={annotationDisabled}
          onClick={() => onToggleAnnotation?.()}
          className={`w-7 h-7 rounded-control flex items-center justify-center shrink-0 transition-colors disabled:opacity-35 ${
            annotationActive
              ? 'bg-accent text-on-accent'
              : 'text-ink-muted hover:text-ink hover:bg-canvas-warm'
          }`}
        >
          <MousePointerClick size={14} />
        </button>
      )}

      {/* 7. 更多 ⋯ 溢出菜单（永不折叠） */}
      <button
        ref={moreBtnRef}
        type="button"
        data-testid="browser-more-menu-btn"
        aria-label="更多操作"
        aria-haspopup="menu"
        aria-expanded={moreOpen}
        title="更多浏览器操作"
        onClick={() => setMoreOpen((v) => !v)}
        className={`w-7 h-7 rounded-control flex items-center justify-center shrink-0 transition-colors ${
          moreOpen ? 'bg-canvas-warm text-ink' : 'text-ink-muted hover:text-ink hover:bg-canvas-warm'
        }`}
      >
        <MoreHorizontal size={14} />
      </button>

      {/* Omnibox 自动补全浮层（Portal 防裁切，不抢焦点） */}
      {suggestionsOpen && suggestions.length > 0 && suggestRect && typeof document !== 'undefined' && createPortal(
        <div
          ref={suggestionsBoxRef}
          data-testid="browser-omnibox-suggestions"
          role="listbox"
          style={{
            position: 'fixed',
            left: suggestRect.left,
            top: suggestRect.top,
            width: suggestRect.width,
            zIndex: 9990,
          }}
          className="rounded-lg border border-canvas-deep bg-[var(--cgui-surface-opaque,var(--bg-canvas))] shadow-popover py-1 max-h-64 overflow-y-auto font-body"
        >
          {suggestions.map((item, idx) => {
            const active = idx === highlightIdx;
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={active}
                onMouseDown={(e) => {
                  // 防止 mousedown 抢走输入框焦点导致失焦竞争
                  e.preventDefault();
                }}
                onClick={() => pickSuggestion(item)}
                className={`w-full px-2.5 py-1.5 text-left flex items-center gap-2 transition-colors ${
                  active ? 'bg-accent-subtle text-ink' : 'hover:bg-canvas-warm text-ink'
                }`}
              >
                {item.kind === 'search' ? (
                  <Search size={14} className="text-ink-muted shrink-0" />
                ) : item.alive ? (
                  <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0 mx-0.5" />
                ) : (
                  <Globe size={14} className="text-ink-faint shrink-0" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] truncate">{item.title}</div>
                  {item.subtitle && (
                    <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-mono truncate">
                      {item.subtitle}
                    </div>
                  )}
                </div>
              </button>
            );
          })}
        </div>,
        document.body,
      )}

      {/* ⋯ 溢出菜单（精确 4 分组，点击即自动收起） */}
      <AnchoredPopover
        anchorRef={moreBtnRef}
        open={moreOpen}
        onRequestClose={() => setMoreOpen(false)}
        drop="down"
        align="right"
        gap={4}
        role="menu"
        data-testid="browser-more-menu"
        className="w-64 py-1.5 font-body"
      >
        {/* 分组 1：已折叠的顶栏核心项（按需展示于顶部，保留原锚点） */}
        {toolbarTier !== 'wide' && (
          <div className="px-1.5 pb-1.5 mb-1 border-b border-canvas-deep space-y-0.5">
            <button
              type="button"
              role="menuitem"
              data-testid="browser-annotation-toggle"
              aria-pressed={annotationActive ? 'true' : 'false'}
              disabled={annotationDisabled}
              onClick={() => runMenuAction(onToggleAnnotation)}
              className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm disabled:opacity-40"
            >
              <MousePointerClick size={14} className={annotationActive ? 'text-accent shrink-0' : 'text-ink-muted shrink-0'} />
              <span>{annotationActive ? '退出点选/标注' : '点选/标注页面元素'}</span>
            </button>
            {toolbarTier === 'narrow' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  aria-label="前进"
                  disabled={!canGoForward}
                  onClick={() => runMenuAction(onForward)}
                  className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm disabled:opacity-40"
                >
                  <ArrowRight size={14} className="text-ink-muted shrink-0" />
                  <span>前进</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="browser-home-btn"
                  onClick={() => runMenuAction(onGoHome)}
                  className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm"
                >
                  <Home size={14} className="text-ink-muted shrink-0" />
                  <span>主页</span>
                </button>
              </>
            )}
          </div>
        )}

        {/* 分组 2：视口尺寸 4 档分段按钮 */}
        <div className="px-2.5 py-1.5 border-b border-canvas-deep space-y-1.5">
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-medium">视口尺寸</div>
          <div className="grid grid-cols-2 gap-1">
            {VIEWPORT_PRESETS.map((preset) => {
              const IconComp = preset.icon;
              const active = viewportPreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  aria-pressed={active ? 'true' : 'false'}
                  data-testid={`browser-viewport-${preset.id}`}
                  onClick={() => runMenuAction(() => onChangeViewport?.(preset.id))}
                  className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-control border text-[length:var(--fs-meta)] leading-[1.2] transition-colors ${
                    active
                      ? 'border-accent/60 bg-accent-subtle text-accent font-medium'
                      : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm'
                  }`}
                >
                  <IconComp size={14} className="shrink-0" />
                  <span className="truncate">{preset.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 分组 3：页面与窗口 */}
        <div className="px-1.5 py-1 border-b border-canvas-deep space-y-0.5">
          {isManagedRunning && !isLocalDirect && instMode === 'embedded' && (
            <button
              type="button"
              role="menuitem"
              data-testid="mb-popout-window-btn"
              disabled={busyAction === 'switch-mode' || instState === 'switching'}
              onClick={() => runMenuAction(onSwitchToWindow)}
              className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm disabled:opacity-40"
            >
              <ExternalLink size={14} className="text-ink-muted shrink-0" />
              <span>切出独立窗口</span>
            </button>
          )}

          {isManagedRunning && !isLocalDirect && instMode === 'window' && (
            <>
              <button
                type="button"
                role="menuitem"
                data-testid="mb-embed-canvas-btn"
                disabled={busyAction === 'switch-mode' || instState === 'switching'}
                onClick={() => runMenuAction(onSwitchToEmbedded)}
                className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-accent font-medium hover:bg-canvas-warm disabled:opacity-40"
              >
                <AppWindow size={14} className="shrink-0" />
                <span>收回内嵌画布</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(onFocusWindow)}
                className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm"
              >
                <ExternalLink size={14} className="text-ink-muted shrink-0" />
                <span>聚焦独立窗口</span>
              </button>
            </>
          )}

          {isLocalDirect && isManagedRunning && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(onSwitchBackToManaged)}
                className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm"
              >
                <AppWindow size={14} className="text-accent shrink-0" />
                <span>切回后台浏览器网页</span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="mb-close-btn"
                disabled={busyAction === 'close'}
                onClick={() => runMenuAction(onCloseManaged)}
                className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error hover:bg-error-subtle disabled:opacity-40"
              >
                <Square size={14} className="shrink-0" />
                <span>关闭后台浏览器进程</span>
              </button>
            </>
          )}

          {currentSafeHttpUrl && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(() => onOpenExternal?.(currentSafeHttpUrl))}
                className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm"
              >
                <ExternalLink size={14} className="text-ink-muted shrink-0" />
                <span>在系统默认浏览器中打开</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => runMenuAction(() => onCopyUrl?.(currentSafeHttpUrl))}
                className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm"
              >
                <Copy size={14} className="text-ink-muted shrink-0" />
                <span>复制当前链接</span>
              </button>
            </>
          )}

          {isManagedRunning && !isLocalDirect && (
            <>
              <button
                type="button"
                role="menuitem"
                data-testid="mb-handoff-isolated-btn"
                disabled={busyAction === 'handoff'}
                onClick={() => runMenuAction(onHandoffAi)}
                className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm disabled:opacity-40"
              >
                <Bot size={14} className="text-accent shrink-0" />
                <span>让 AI 操作当前页</span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="mb-close-btn"
                disabled={busyAction === 'close'}
                onClick={() => runMenuAction(onCloseManaged)}
                className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error hover:bg-error-subtle disabled:opacity-40"
              >
                <Square size={14} className="shrink-0" />
                <span>关闭内置浏览器</span>
              </button>
            </>
          )}

          {isLocalDirect && hasLocalSession && (
            <button
              type="button"
              role="menuitem"
              onClick={() => runMenuAction(onResetLocal)}
              className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm"
            >
              <RotateCcw size={14} className="text-ink-muted shrink-0" />
              <span>重置当前预览</span>
            </button>
          )}
        </div>

        {/* 分组 4：资料与设置 */}
        <div className="px-1.5 pt-1 space-y-0.5">
          <button
            type="button"
            role="menuitem"
            onClick={() => runMenuAction(onOpenImport)}
            className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm"
          >
            <Download size={14} className="text-ink-muted shrink-0" />
            <span>导入本机浏览器资料…</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => runMenuAction(onOpenTakeoverSettings)}
            className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm"
          >
            <Shield size={14} className="text-ink-muted shrink-0" />
            <span>接管已登录浏览器…</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="browser-open-settings-btn"
            onClick={() => runMenuAction(onOpenBrowserSettings)}
            className="w-full px-2 py-1.5 rounded-control text-left flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink hover:bg-canvas-warm"
          >
            <Settings size={14} className="text-ink-muted shrink-0" />
            <span>浏览器设置…</span>
          </button>
        </div>
      </AnchoredPopover>
    </div>
  );
}
