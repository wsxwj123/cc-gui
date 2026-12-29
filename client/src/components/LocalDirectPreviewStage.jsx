// r338: 从原 WebPreviewPanel 抽离的纯本地回环直连隔离 iframe 舞台。
// 完整保留 r331 六重跨窗门控、单文档周期单次 MessageChannel 私有握手（docBoundInCurrentLoadRef + handleIframeLoad）、
// 单调 instanceId 截图防串写（popoverSeqRef）、四档视口缩放与双 IME 守卫 1A 就地评论。
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Shield, X } from './Icon.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { copyText } from '../utils/clipboard.js';
import {
  COMMON_DEV_PORTS,
  getBrowserDynamicProtectedPorts,
  readRecentPreviewUrls,
  recordRecentPreviewUrl,
  removeRecentPreviewUrl,
} from '../utils/webPreviewStorage.js';
import {
  destroyActivePreviewSession,
  getWebPreviewState,
  subscribeWebPreviewState,
  updateWebPreviewState,
} from '../utils/webPreviewSessionState.js';
import {
  MAX_COMMENTS_PER_PAGE,
  MAX_SINGLE_COMMENT_LEN,
  PREVIEW_CHANNEL,
  extractPagePathWithoutHash,
  formatPreviewAnnotations,
  validateInboundBridgeMessage,
  validatePreviewUrl,
} from '../../../server/utils/web-preview-guard.js';
import {
  BrowserCommentPopover,
  BrowserCommentsSummaryBar,
  dispatchComposerFillWithReceipt,
  getFocusedSessionSnapshot,
} from './BrowserAnnotationOverlay.jsx';
import { useVisualAnnotationSession } from '../hooks/useVisualAnnotationSession.js';
import { VisualAnnotationCanvas } from './VisualAnnotationCanvas.jsx';
import { FloatingAnnotationToolbar } from './FloatingAnnotationToolbar.jsx';
import { sanitizePickerSvgCrop } from '../utils/htmlPreviewBridge.js';

const VIEWPORT_WIDTHS = Object.freeze({
  auto: null,
  desktop: 1280,
  tablet: 768,
  mobile: 375,
});

const VIEWPORT_LABELS = Object.freeze({
  auto: '自适应',
  desktop: '桌面 1280',
  tablet: '平板',
  mobile: '手机',
});

// 0.2.509 D-2: 截图能力由宿主服务端下发，进程内缓存避免面板重复探测。
let cachedScreenshotSupported = null;
let screenshotCapabilitiesPromise = null;
function fetchScreenshotSupported() {
  if (typeof cachedScreenshotSupported === 'boolean') {
    return Promise.resolve(cachedScreenshotSupported);
  }
  if (!screenshotCapabilitiesPromise) {
    screenshotCapabilitiesPromise = fetch('/api/screenshot/capabilities', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (typeof data?.supported === 'boolean') {
          cachedScreenshotSupported = data.supported;
          return data.supported;
        }
        return false;
      })
      .catch(() => false)
      .finally(() => {
        screenshotCapabilitiesPromise = null;
      });
  }
  return screenshotCapabilitiesPromise;
}

function createAnnotationId() {
  return globalThis.crypto?.randomUUID?.() || `wp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const LocalDirectPreviewStage = forwardRef(function LocalDirectPreviewStage({
  viewport = 'auto',
  isExpanded = false,
  onError = null,
  onNotice = null,
  onUrlSync = null,
  onNavStateChange = null,
  onPickQuickUrl = null,
  onSwitchToManagedCanvas = null,
  onReturnToStartGuide = null,
  showEmptyGuide = true,
  commentInputRef: externalCommentInputRef = null,
  popoverBoxRef: externalPopoverBoxRef = null,
}, ref) {
  const shared = useSyncExternalStore(subscribeWebPreviewState, getWebPreviewState, getWebPreviewState);
  const {
    session,
    currentPath,
    inputUrl,
    history,
    historyIndex,
    pickerEnabled,
    annotations,
    staleNotice,
    navNotice,
  } = shared;

  const [recentUrls, setRecentUrls] = useState(() => readRecentPreviewUrls());
  const [reloadNonce, setReloadNonce] = useState(0);
  const [iframeSrc, setIframeSrc] = useState(() => (session ? `${session.proxyOrigin}${currentPath}` : ''));
  const [hoverInfo, setHoverInfo] = useState(null);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [summaryExpanded, setSummaryExpanded] = useState(true);

  const [popover, setPopover] = useState(null);
  const [popoverDraft, setPopoverDraft] = useState('');
  const [popoverAttachment, setPopoverAttachment] = useState(null);
  const [popoverError, setPopoverError] = useState('');
  const [screenshotBusy, setScreenshotBusy] = useState(false);
  const [copiedSingle, setCopiedSingle] = useState(false);

  const [screenshotSupported, setScreenshotSupported] = useState(
    () => (typeof cachedScreenshotSupported === 'boolean' ? cachedScreenshotSupported : false),
  );

  useEffect(() => {
    let active = true;
    fetchScreenshotSupported().then((supported) => {
      if (active) setScreenshotSupported(Boolean(supported));
    });
    return () => { active = false; };
  }, []);

  // r347: Host 3 本地直连预览统一接入零打扰可视化标注会话（支持选元素，笔/框/T 诚实引导一键切画布模式）
  const visualSession = useVisualAnnotationSession({
    groupKey: `local-direct:${session?.targetOrigin || 'default'}`,
    hostType: 'local-direct',
    pageTitle: session?.targetOrigin || '本地直连预览',
    pageUrl: inputUrl || '',
    onSwitchToCanvas: typeof onSwitchToManagedCanvas === 'function'
      ? () => onSwitchToManagedCanvas(sharedRef.current.inputUrl || `${sharedRef.current.session?.targetOrigin || ''}${sharedRef.current.currentPath || '/'}`)
      : null,
  });
  const visualSessionRef = useRef(visualSession);
  visualSessionRef.current = visualSession;
  const selectToolActive = Boolean(session && visualSession.toolbarOpen && visualSession.activeTool === 'select');
  const selectToolActiveRef = useRef(selectToolActive);
  selectToolActiveRef.current = selectToolActive;

  const stageRef = useRef(null);
  const iframeWrapRef = useRef(null);
  const iframeRef = useRef(null);
  const internalCommentInputRef = useRef(null);
  const internalPopoverBoxRef = useRef(null);
  const summaryToggleRef = useRef(null);
  const commentInputRef = externalCommentInputRef || internalCommentInputRef;
  const popoverBoxRef = externalPopoverBoxRef || internalPopoverBoxRef;

  const port1Ref = useRef(null);
  const docBoundInCurrentLoadRef = useRef(false);
  const awaitingFirstLoadEventRef = useRef(true);
  const deferredReadyMsgRef = useRef(null);
  const popoverSeqRef = useRef(0);
  const suppressNextNavPathRef = useRef(null);
  const mountedRef = useRef(true);
  const screenshotReqSeqRef = useRef(0);
  const sharedRef = useRef(shared);
  sharedRef.current = shared;
  const popoverRef = useRef(popover);
  popoverRef.current = popover;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      try { port1Ref.current?.close?.(); } catch {}
      port1Ref.current = null;
    };
  }, []);

  // 同步外部 viewport 档位至共享内存态
  useEffect(() => {
    if (sharedRef.current.viewport !== viewport) {
      updateWebPreviewState({ viewport });
    }
  }, [viewport]);

  // 向上同步导航与标注状态
  const canGoBack = Boolean(session && historyIndex > 0);
  const canGoForward = Boolean(session && historyIndex >= 0 && historyIndex < history.length - 1);
  useEffect(() => {
    onNavStateChange?.({
      hasSession: Boolean(session),
      canGoBack,
      canGoForward,
      pickerEnabled: Boolean(visualSession.toolbarOpen),
      annotationCount: visualSession.items.length + annotations.length,
    });
  }, [session, canGoBack, canGoForward, visualSession.toolbarOpen, visualSession.items.length, annotations.length, onNavStateChange]);

  // 挂载/切回时核验会话是否存活
  useEffect(() => {
    if (!session?.sessionId) return;
    let alive = true;
    setIframeSrc((prev) => prev || `${session.proxyOrigin}${currentPath || '/'}`);
    fetch(`/api/web-preview/status?sessionId=${encodeURIComponent(session.sessionId)}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!alive || !d) return;
        if (!d.active || d.matchesSession !== true) {
          updateWebPreviewState({
            staleNotice: '当前预览会话已过期或已被其他标签页替换，点击「重新连接」即可恢复。',
          });
        } else {
          updateWebPreviewState({ staleNotice: null });
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [session?.sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // 监听舞台尺寸
  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      setStageSize({ width: Math.floor(rect.width), height: Math.floor(rect.height) });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [Boolean(session)]);

  const presetWidth = VIEWPORT_WIDTHS[viewport] ?? null;
  const scale = useMemo(() => {
    if (!presetWidth) return 1;
    if (stageSize.width <= 0 || stageSize.height <= 0) return 1;
    return Math.min(1, stageSize.width / presetWidth);
  }, [presetWidth, stageSize.width, stageSize.height]);

  const postToControlPort = useCallback((payload) => {
    const port = port1Ref.current;
    if (!port) return;
    try {
      port.postMessage({ channel: PREVIEW_CHANNEL, ...payload });
    } catch {}
  }, []);

  const syncAnnotationsToIframe = useCallback((list, pathStr) => {
    const curPagePath = extractPagePathWithoutHash(pathStr || '/');
    const items = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (!item || item.fromPreviousPage) continue;
      if (extractPagePathWithoutHash(item.pagePath) !== curPagePath) continue;
      items.push({
        id: item.id,
        index: i + 1,
        selector: item.element?.selector || '',
      });
    }
    postToControlPort({ type: 'picker:sync-annotations', items });
  }, [postToControlPort]);

  useEffect(() => {
    postToControlPort({ type: 'picker:set-mode', enabled: selectToolActive });
    if (!selectToolActive) setHoverInfo(null);
  }, [selectToolActive, postToControlPort]);

  useEffect(() => {
    syncAnnotationsToIframe(annotations, currentPath);
  }, [annotations, currentPath, syncAnnotationsToIframe]);

  const closePopover = useCallback(() => {
    setPopover(null);
    setPopoverDraft('');
    setPopoverAttachment(null);
    setPopoverError('');
    setCopiedSingle(false);
    postToControlPort({ type: 'picker:clear-active-anchor' });
  }, [postToControlPort]);

  const resetHandshakeForNewNavigation = useCallback(() => {
    try { port1Ref.current?.close?.(); } catch {}
    port1Ref.current = null;
    docBoundInCurrentLoadRef.current = false;
    awaitingFirstLoadEventRef.current = true;
    deferredReadyMsgRef.current = null;
  }, []);

  const bindPortAndSyncForReady = useCallback((msg) => {
    const cur = sharedRef.current;
    const curSession = cur.session;
    if (!curSession || !iframeRef.current?.contentWindow) return;

    // 单文档周期内仅执行一次私有 MessageChannel 握手与口令移交
    try { port1Ref.current?.close?.(); } catch {}
    const ch = new MessageChannel();
    port1Ref.current = ch.port1;
    // 接收来自受控 MessageChannel 私有端口的纯 SVG 深度净化局部裁图（仅消费已握手 port1 且经严格校验）
    ch.port1.onmessage = (evt) => {
      if (port1Ref.current !== ch.port1) return;
      const d = evt?.data;
      if (!d || typeof d !== 'object' || d.channel !== PREVIEW_CHANNEL) return;
      if (d.type === 'picker:svg-crop') {
        const crop = sanitizePickerSvgCrop(d);
        if (crop) {
          visualSessionRef.current?.attachSvgCropBySelector(crop.selector, crop.dataUrl);
        }
      }
    };
    if (typeof ch.port1.start === 'function') ch.port1.start();
    try {
      iframeRef.current.contentWindow.postMessage(
        {
          channel: PREVIEW_CHANNEL,
          nonce: curSession.controlNonce,
          type: 'picker:bind-port',
        },
        curSession.proxyOrigin,
        [ch.port2],
      );
    } catch {}
    docBoundInCurrentLoadRef.current = true;

    const incomingPath = msg.path || '/';
    const prevPath = cur.currentPath || '/';
    const suppressed = suppressNextNavPathRef.current === incomingPath;
    if (suppressed) suppressNextNavPathRef.current = null;

    const prevPageNoHash = extractPagePathWithoutHash(prevPath);
    const nextPageNoHash = extractPagePathWithoutHash(incomingPath);
    const pageChanged = prevPageNoHash !== nextPageNoHash;

    let nextAnnotations = cur.annotations;
    let nextNavNotice = cur.navNotice;
    if (pageChanged && cur.annotations.length > 0) {
      nextAnnotations = cur.annotations.map((it) => (
        extractPagePathWithoutHash(it.pagePath) !== nextPageNoHash
          ? { ...it, fromPreviousPage: true }
          : it
      ));
      nextNavNotice = `页面已跳转至 ${nextPageNoHash}，原有未填评论已暂留于底部评论单（来自先前页面）。`;
    }

    let nextHistory = cur.history;
    let nextIndex = cur.historyIndex;
    if (!suppressed && incomingPath !== prevPath) {
      const base = cur.history.slice(0, cur.historyIndex + 1);
      nextHistory = [...base, incomingPath];
      nextIndex = nextHistory.length - 1;
    }

    const nextFullUrl = `${curSession.targetOrigin}${incomingPath}`;
    updateWebPreviewState({
      currentPath: incomingPath,
      inputUrl: nextFullUrl,
      history: nextHistory,
      historyIndex: nextIndex,
      annotations: nextAnnotations,
      navNotice: nextNavNotice,
      staleNotice: null,
    });
    onUrlSync?.(nextFullUrl);

    try {
      ch.port1.postMessage({
        channel: PREVIEW_CHANNEL,
        type: 'picker:set-mode',
        enabled: selectToolActiveRef.current,
      });
      const items = [];
      for (let i = 0; i < nextAnnotations.length; i += 1) {
        const it = nextAnnotations[i];
        if (!it || it.fromPreviousPage) continue;
        if (extractPagePathWithoutHash(it.pagePath) !== nextPageNoHash) continue;
        items.push({ id: it.id, index: i + 1, selector: it.element?.selector || '' });
      }
      ch.port1.postMessage({
        channel: PREVIEW_CHANNEL,
        type: 'picker:sync-annotations',
        items,
      });
    } catch {}
  }, [onUrlSync]);

  const handleIframeLoad = useCallback(() => {
    if (awaitingFirstLoadEventRef.current) {
      awaitingFirstLoadEventRef.current = false;
      deferredReadyMsgRef.current = null;
      return;
    }
    const pending = deferredReadyMsgRef.current;
    deferredReadyMsgRef.current = null;
    if (pending) {
      bindPortAndSyncForReady(pending);
    } else {
      docBoundInCurrentLoadRef.current = false;
    }
  }, [bindPortAndSyncForReady]);

  // 六重跨窗门控
  useEffect(() => {
    const onMessage = (e) => {
      const cur = sharedRef.current;
      const curSession = cur.session;
      if (!curSession) return;
      if (!iframeRef.current || e.source !== iframeRef.current.contentWindow) return;
      if (e.origin !== curSession.proxyOrigin) return;
      const msg = validateInboundBridgeMessage(e.data, curSession.pickerNonce);
      if (!msg) return;

      if (msg.type === 'picker:ready') {
        if (docBoundInCurrentLoadRef.current) {
          deferredReadyMsgRef.current = msg;
          return;
        }
        bindPortAndSyncForReady(msg);
        return;
      }

      if (msg.type === 'picker:navigated') {
        const incomingPath = msg.path || '/';
        const prevPath = cur.currentPath || '/';
        if (suppressNextNavPathRef.current === incomingPath) {
          suppressNextNavPathRef.current = null;
          return;
        }
        let nextHistory = [...cur.history];
        let nextIndex = cur.historyIndex;
        if (msg.kind === 'replace') {
          if (nextIndex >= 0 && nextIndex < nextHistory.length) nextHistory[nextIndex] = incomingPath;
          else { nextHistory = [incomingPath]; nextIndex = 0; }
        } else if (msg.kind === 'pop') {
          const existingIdx = nextHistory.lastIndexOf(incomingPath);
          if (existingIdx >= 0) nextIndex = existingIdx;
          else { nextHistory = [...nextHistory.slice(0, nextIndex + 1), incomingPath]; nextIndex = nextHistory.length - 1; }
        } else if (incomingPath !== prevPath) {
          nextHistory = [...nextHistory.slice(0, nextIndex + 1), incomingPath];
          nextIndex = nextHistory.length - 1;
        }

        const prevPageNoHash = extractPagePathWithoutHash(prevPath);
        const nextPageNoHash = extractPagePathWithoutHash(incomingPath);
        let nextAnnotations = cur.annotations;
        let nextNavNotice = cur.navNotice;
        if (prevPageNoHash !== nextPageNoHash && cur.annotations.length > 0) {
          nextAnnotations = cur.annotations.map((it) => (
            extractPagePathWithoutHash(it.pagePath) !== nextPageNoHash
              ? { ...it, fromPreviousPage: true }
              : it
          ));
          nextNavNotice = `页面路由已跳转至 ${nextPageNoHash}，原有未填评论已暂留于底部评论单（来自先前页面）。`;
        }
        const nextFull = `${curSession.targetOrigin}${incomingPath}`;
        updateWebPreviewState({
          currentPath: incomingPath,
          inputUrl: nextFull,
          history: nextHistory,
          historyIndex: nextIndex,
          annotations: nextAnnotations,
          navNotice: nextNavNotice,
        });
        onUrlSync?.(nextFull);
        return;
      }

      if (msg.type === 'picker:hover') {
        if (!selectToolActiveRef.current) return;
        if (msg.cleared || !msg.label) setHoverInfo(null);
        else setHoverInfo({ label: msg.label, width: msg.width, height: msg.height });
        return;
      }

      if (msg.type === 'picker:selected') {
        if (!selectToolActiveRef.current) return;
        const el = msg.element || {};
        const r = msg.anchorRect || el.rect || null;
        const wr = iframeWrapRef.current?.getBoundingClientRect();
        const w = Math.max(1, wr?.width || 600);
        const h = Math.max(1, wr?.height || 400);
        const normRect = r ? {
          x: Math.max(0, Math.min(1, (r.left || 0) / w)),
          y: Math.max(0, Math.min(1, (r.top || 0) / h)),
          w: Math.max(0.01, Math.min(1, (r.width || 40) / w)),
          h: Math.max(0.01, Math.min(1, (r.height || 24) / h)),
        } : { x: 0.45, y: 0.45, w: 0.1, h: 0.08 };
        void visualSessionRef.current?.addElementItem({
          selector: el.selector || el.tagName || 'element',
          tagName: el.tagName || 'element',
          elementLabel: el.label || el.selector || el.tagName || '元素',
          snippet: el.text || el.snippet || '',
          computedStyles: Array.isArray(el.computedStyles) ? el.computedStyles : [],
          sensitive: Boolean(el.sensitive),
          url: sharedRef.current.inputUrl || '',
        }, { normRect });
        return;
      }

      if (msg.type === 'picker:edit-annotation') {
        const hit = cur.annotations.find((it) => it.id === msg.annotationId);
        if (!hit) return;
        setPopover({
          instanceId: ++popoverSeqRef.current,
          mode: 'edit',
          annotationId: hit.id,
          element: hit.element,
          anchorRect: msg.anchorRect || hit.element?.rect || null,
          offscreen: false,
          opener: 'iframe',
        });
        setPopoverDraft(hit.comment || '');
        setPopoverAttachment(hit.attachment || null);
        setPopoverError('');
        setCopiedSingle(false);
        return;
      }

      if (msg.type === 'picker:anchor-rect') {
        if (!popoverRef.current) return;
        setPopover((prev) => (prev ? {
          ...prev,
          anchorRect: msg.anchorRect || prev.anchorRect,
          offscreen: Boolean(msg.offscreen),
        } : prev));
        return;
      }

      if (msg.type === 'picker:cancelled') {
        visualSessionRef.current?.setActiveTool(null);
        setHoverInfo(null);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [bindPortAndSyncForReady, onUrlSync]);

  const loadUrl = useCallback(async (rawUrl, { skipConfirm = false, preserveAnnotations = false } = {}) => {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) {
      onError?.('请输入本地开发服务地址，例如 http://localhost:5173');
      return { ok: false, status: 400 };
    }
    const dynamicPorts = [
      ...getBrowserDynamicProtectedPorts(),
      ...(sharedRef.current.session?.proxyOrigin ? [Number(new URL(sharedRef.current.session.proxyOrigin).port) || 0] : []),
    ].filter((p) => p > 0);
    const verdict = validatePreviewUrl(trimmed, { dynamicProtectedPorts: dynamicPorts });
    if (!verdict.ok) {
      onError?.(verdict.error);
      return { ok: false, status: verdict.status, code: verdict.code, error: verdict.error };
    }

    const cur = sharedRef.current;
    if (!skipConfirm && !preserveAnnotations && cur.annotations.length > 0 && cur.inputUrl !== verdict.targetUrl) {
      const ok = await confirmDialog('当前预览页仍有未填入输入框的评论，切换地址将清空这些评论。确认切换？', {
        danger: true,
        confirmText: '清空并切换',
      });
      if (!ok) return { ok: false, cancelled: true };
    }

    onError?.('');
    try {
      const res = await fetch('/api/web-preview/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: verdict.targetUrl }),
      });
      const data = await res.json().catch(() => ({}));
      if (!mountedRef.current) return { ok: false };
      if (!res.ok || !data.ok) {
        const msg = data.error || `建立本地预览会话失败（HTTP ${res.status}）`;
        onError?.(msg);
        // 后端返回 403 等错误一律原地报错，绝不回落至受管浏览器
        return { ok: false, status: res.status, code: data.code, error: msg };
      }

      const nextRecent = recordRecentPreviewUrl(data.targetUrl);
      setRecentUrls(nextRecent);
      closePopover();
      setHoverInfo(null);
      resetHandshakeForNewNavigation();
      suppressNextNavPathRef.current = data.initialPath;

      updateWebPreviewState((prev) => ({
        ...prev,
        session: data,
        currentPath: data.initialPath,
        inputUrl: data.targetUrl,
        history: [data.initialPath],
        historyIndex: 0,
        annotations: preserveAnnotations ? prev.annotations : [],
        staleNotice: null,
        navNotice: null,
      }));
      onUrlSync?.(data.targetUrl);
      setIframeSrc(data.entryUrl);
      setReloadNonce((n) => n + 1);
      return { ok: true, data };
    } catch (err) {
      const msg = `无法建立本地预览会话：${err?.message || err}`;
      if (mountedRef.current) onError?.(msg);
      return { ok: false, error: msg };
    }
  }, [closePopover, onError, onUrlSync, resetHandshakeForNewNavigation]);

  const navigateHistory = useCallback(async (delta) => {
    const cur = sharedRef.current;
    if (!cur.session) return;
    const nextIdx = cur.historyIndex + delta;
    if (nextIdx < 0 || nextIdx >= cur.history.length) return;
    if (cur.annotations.length > 0) {
      const ok = await confirmDialog('当前预览页仍有未填入输入框的评论，切换历史记录将清空这些评论。确认继续？', {
        danger: true,
        confirmText: '清空并导航',
      });
      if (!ok) return;
    }
    const nextPath = cur.history[nextIdx];
    resetHandshakeForNewNavigation();
    suppressNextNavPathRef.current = nextPath;
    closePopover();
    setHoverInfo(null);
    const nextFull = `${cur.session.targetOrigin}${nextPath}`;
    updateWebPreviewState({
      historyIndex: nextIdx,
      currentPath: nextPath,
      inputUrl: nextFull,
      annotations: [],
      navNotice: null,
    });
    onUrlSync?.(nextFull);
    setIframeSrc(`${cur.session.proxyOrigin}${nextPath}`);
    setReloadNonce((n) => n + 1);
  }, [closePopover, onUrlSync, resetHandshakeForNewNavigation]);

  const reload = useCallback(async () => {
    const cur = sharedRef.current;
    if (!cur.session) return;
    if (cur.annotations.length > 0) {
      const ok = await confirmDialog('当前预览页仍有未填入输入框的评论，刷新页面将清空这些评论。确认刷新？', {
        danger: true,
        confirmText: '清空并刷新',
      });
      if (!ok) return;
    }
    closePopover();
    setHoverInfo(null);
    resetHandshakeForNewNavigation();
    suppressNextNavPathRef.current = cur.currentPath;
    updateWebPreviewState({ annotations: [], navNotice: null });
    setIframeSrc(`${cur.session.proxyOrigin}${cur.currentPath || '/'}`);
    setReloadNonce((n) => n + 1);
  }, [closePopover, resetHandshakeForNewNavigation]);

  const reset = useCallback(async () => {
    const cur = sharedRef.current;
    if (cur.annotations.length > 0) {
      const ok = await confirmDialog('当前预览页仍有未填入输入框的评论，重置将清空这些评论并关闭预览代理。确认重置？', {
        danger: true,
        confirmText: '清空并重置',
      });
      if (!ok) return;
    }
    closePopover();
    setHoverInfo(null);
    onError?.('');
    resetHandshakeForNewNavigation();
    setIframeSrc('');
    await destroyActivePreviewSession();
  }, [closePopover, onError, resetHandshakeForNewNavigation]);

  const buildDraftItem = useCallback((pop, noteText, att) => {
    const cur = sharedRef.current;
    const vpId = viewportRef.current;
    const w = VIEWPORT_WIDTHS[vpId];
    const vpLabel = w ? `${VIEWPORT_LABELS[vpId] || vpId} (${w}px)` : '自适应';
    return {
      id: pop.annotationId || createAnnotationId(),
      pagePath: extractPagePathWithoutHash(pop.element?.pagePath || cur.currentPath || '/'),
      fromPreviousPage: false,
      viewportLabel: vpLabel,
      comment: noteText,
      element: pop.element,
      attachment: att || null,
    };
  }, []);

  const submitPopoverPrimary = useCallback(() => {
    const pop = popoverRef.current;
    if (!pop) return;
    const trimmed = popoverDraft.trim().slice(0, MAX_SINGLE_COMMENT_LEN);
    if (!trimmed) {
      setPopoverError('请输入评论内容');
      return;
    }
    const cur = sharedRef.current;
    if (pop.mode === 'edit' && pop.annotationId) {
      const nextList = cur.annotations.map((it) => (
        it.id === pop.annotationId ? { ...it, comment: trimmed, attachment: popoverAttachment || null } : it
      ));
      updateWebPreviewState({ annotations: nextList });
      closePopover();
      return;
    }
    if (cur.annotations.length >= MAX_COMMENTS_PER_PAGE) {
      setPopoverError(`单页评论单最多 ${MAX_COMMENTS_PER_PAGE} 条，已达上限；可先打包填入或点击「直接填入输入框」`);
      return;
    }
    const item = buildDraftItem(pop, trimmed, popoverAttachment);
    updateWebPreviewState({ annotations: [...cur.annotations, item] });
    setSummaryExpanded(true);
    closePopover();
  }, [popoverDraft, popoverAttachment, buildDraftItem, closePopover]);

  const submitDirectFill = useCallback(() => {
    const pop = popoverRef.current;
    if (!pop) return;
    const trimmed = popoverDraft.trim().slice(0, MAX_SINGLE_COMMENT_LEN);
    if (!trimmed) {
      setPopoverError('请输入评论内容');
      return;
    }
    const item = buildDraftItem(pop, trimmed, popoverAttachment);
    const formatted = formatPreviewAnnotations([item], { mode: 'single' });
    const targetSnap = getFocusedSessionSnapshot();
    const atts = item.attachment ? [item.attachment] : null;
    const receipt = dispatchComposerFillWithReceipt({
      text: formatted,
      attachments: atts,
      targetKey: targetSnap.targetKey,
      expectedSessionId: targetSnap.expectedSessionId,
    });
    if (!receipt?.ok) {
      const msg = receipt?.reason === 'covered-by-subagent'
        ? '当前窗格正被只读子代理视图覆盖，无法填入输入框，评论草稿已保留。'
        : '当前聚焦聊天窗格不可编辑，无法填入输入框，评论草稿已保留。';
      setPopoverError(msg);
      onNotice?.({ kind: 'warn', text: msg });
      return;
    }
    onNotice?.({
      kind: 'success',
      text: `已将单条评论填入「${targetSnap.title}」输入框（不会自动发送）`,
      showRestore: isExpanded,
    });
    closePopover();
  }, [popoverDraft, popoverAttachment, buildDraftItem, closePopover, isExpanded, onNotice]);

  const handleCopySingleSummary = useCallback(async () => {
    const pop = popoverRef.current;
    if (!pop) return;
    const item = buildDraftItem(pop, popoverDraft.trim() || '（待补充批注）', null);
    const text = formatPreviewAnnotations([item], { mode: 'single' });
    try {
      await copyText(text);
      setCopiedSingle(true);
      setTimeout(() => { if (mountedRef.current) setCopiedSingle(false); }, 1500);
    } catch {}
  }, [popoverDraft, buildDraftItem]);

  const handleDeletePopoverAnnotation = useCallback(() => {
    const pop = popoverRef.current;
    if (!pop || pop.mode !== 'edit' || !pop.annotationId) return;
    updateWebPreviewState({ annotations: sharedRef.current.annotations.filter((it) => it.id !== pop.annotationId) });
    closePopover();
  }, [closePopover]);

  const handleCaptureScreenshot = useCallback(async () => {
    if (screenshotBusy || !screenshotSupported) return;
    const snap = getFocusedSessionSnapshot();
    const popIdAtStart = popoverRef.current?.instanceId ?? null;
    const mySeq = ++screenshotReqSeqRef.current;
    setScreenshotBusy(true);
    setPopoverError('');
    try {
      const res = await fetch('/api/screenshot', { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (!mountedRef.current || mySeq !== screenshotReqSeqRef.current) return;
      if (!res.ok) {
        setPopoverError(d.error || `截图失败（HTTP ${res.status}）`);
        return;
      }
      if (d.canceled) return;
      const preview = d.preview || d.dataUrl || (d.data ? `data:${d.mediaType || 'image/png'};base64,${d.data}` : '');
      const pathVal = d.path || `preview-region-${Date.now()}.png`;
      if (!preview) {
        setPopoverError('未获取到有效截图数据');
        return;
      }
      const att = {
        kind: 'image',
        path: pathVal,
        preview,
        name: String(pathVal).split(/[/\\]+/).pop() || 'screenshot.png',
        bytes: Number(d.bytes) || 0,
      };
      // 按单调 instanceId 匹配写回草稿，防滚动重算坐标误丢截图
      if (popIdAtStart !== null && popoverRef.current?.instanceId === popIdAtStart) {
        setPopoverAttachment(att);
      }
      const nowSnap = getFocusedSessionSnapshot();
      if (nowSnap.targetKey !== snap.targetKey || nowSnap.expectedSessionId !== snap.expectedSessionId) {
        const warnText = '截图返回时目标会话已切换，已拦截跨会话写入并将截图保留在当前评论草稿中。';
        setPopoverError(warnText);
        onNotice?.({ kind: 'warn', text: warnText });
      }
    } catch (err) {
      if (mountedRef.current) setPopoverError(`截图失败：${err?.message || err}`);
    } finally {
      if (mountedRef.current && mySeq === screenshotReqSeqRef.current) setScreenshotBusy(false);
    }
  }, [screenshotBusy, screenshotSupported, onNotice]);

  const packFillAll = useCallback(() => {
    const list = sharedRef.current.annotations;
    if (!list.length) return;
    const formatted = formatPreviewAnnotations(list, { mode: 'batch' });
    const seenPath = new Set();
    const mergedAttachments = [];
    for (const item of list) {
      if (item.attachment && item.attachment.path && !seenPath.has(item.attachment.path)) {
        seenPath.add(item.attachment.path);
        mergedAttachments.push(item.attachment);
      }
    }
    const targetSnap = getFocusedSessionSnapshot();
    const receipt = dispatchComposerFillWithReceipt({
      text: formatted,
      attachments: mergedAttachments,
      targetKey: targetSnap.targetKey,
      expectedSessionId: targetSnap.expectedSessionId,
    });
    if (!receipt?.ok) {
      onNotice?.({
        kind: 'warn',
        text: receipt?.reason === 'covered-by-subagent'
          ? '当前聊天窗格被只读子代理视图覆盖，无法填入输入框，评论单已保留。'
          : '当前聚焦聊天窗格不可编辑，无法填入输入框，评论单已保留。',
      });
      return;
    }
    closePopover();
    updateWebPreviewState({ annotations: [], navNotice: null });
    onNotice?.({
      kind: 'success',
      text: `已将 ${list.length} 条本地预览评论打包填入「${targetSnap.title}」输入框（不会自动发送）`,
      showRestore: isExpanded,
    });
  }, [closePopover, isExpanded, onNotice]);

  const clearAllAnnotations = useCallback(async () => {
    if (sharedRef.current.annotations.length === 0) return;
    const ok = await confirmDialog('确定清空当前全部未填入输入框的评论？', {
      danger: true,
      confirmText: '清空',
    });
    if (!ok) return;
    closePopover();
    updateWebPreviewState({ annotations: [], navNotice: null });
  }, [closePopover]);

  const openEditFromList = useCallback((item) => {
    if (!item) return;
    setPopover({
      instanceId: ++popoverSeqRef.current,
      mode: 'edit',
      annotationId: item.id,
      element: item.element,
      anchorRect: item.element?.rect || null,
      offscreen: false,
      opener: 'list',
      openerId: item.id,
    });
    setPopoverDraft(item.comment || '');
    setPopoverAttachment(item.attachment || null);
    setPopoverError('');
    setCopiedSingle(false);
    if (!item.fromPreviousPage && item.element?.selector) {
      postToControlPort({ type: 'picker:track-selector', selector: item.element.selector });
    }
  }, [postToControlPort]);

  const deleteFromList = useCallback((id) => {
    const nextList = sharedRef.current.annotations.filter((it) => it.id !== id);
    updateWebPreviewState({ annotations: nextList });
    if (popoverRef.current?.annotationId === id) closePopover();
  }, [closePopover]);

  const togglePicker = useCallback(() => {
    visualSessionRef.current?.toggleToolbar();
    setHoverInfo(null);
  }, []);

  useImperativeHandle(ref, () => ({
    loadUrl,
    goBack: () => navigateHistory(-1),
    goForward: () => navigateHistory(1),
    reload,
    reset,
    togglePicker,
    packFillAll,
    hasOpenPopover: () => Boolean(popoverRef.current),
    submitDirectFill,
  }), [loadUrl, navigateHistory, reload, reset, togglePicker, packFillAll, submitDirectFill]);

  const popoverStyle = useMemo(() => {
    if (!popover) return null;
    const stageW = stageSize.width > 0 ? stageSize.width : 280;
    const stageH = stageSize.height > 0 ? stageSize.height : 320;
    const popW = Math.min(264, Math.max(200, stageW - 16));
    const estH = 220;

    let offsetX = 0;
    let offsetY = 0;
    if (stageRef.current && iframeWrapRef.current) {
      const sr = stageRef.current.getBoundingClientRect();
      const wr = iframeWrapRef.current.getBoundingClientRect();
      offsetX = wr.left - sr.left;
      offsetY = wr.top - sr.top;
    }

    const r = popover.anchorRect;
    let left = Math.round((stageW - popW) / 2);
    let top = Math.max(8, stageH - estH - 12);

    if (!popover.offscreen && r && Number.isFinite(r.left) && Number.isFinite(r.top)) {
      const targetW = presetWidth || stageW;
      const targetH = scale > 0 ? Math.ceil(stageH / scale) : stageH;
      const clampedX = Math.max(0, Math.min(targetW, r.left));
      const clampedY = Math.max(0, Math.min(targetH, r.top));
      const clampedBottom = Math.max(0, Math.min(targetH, r.top + (r.height || 0)));

      const anchorX = offsetX + clampedX * scale;
      const belowY = offsetY + clampedBottom * scale + 8;
      const aboveY = offsetY + clampedY * scale - estH - 8;

      left = Math.round(Math.max(8, Math.min(stageW - popW - 8, anchorX)));
      if (belowY + estH <= stageH - 8) top = Math.round(Math.max(8, belowY));
      else if (aboveY >= 8) top = Math.round(aboveY);
      else top = Math.round(Math.max(8, Math.min(stageH - estH - 8, belowY)));
    }

    return {
      position: 'absolute',
      left,
      top,
      width: popW,
      maxWidth: 'calc(100% - 16px)',
      zIndex: 30,
    };
  }, [popover, stageSize.width, stageSize.height, presetWidth, scale]);

  const targetRenderWidth = presetWidth ? Math.round(presetWidth * scale) : null;
  const innerIframeHeight = presetWidth && stageSize.height > 0 ? Math.ceil(stageSize.height / (scale || 1)) : null;

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
      {staleNotice && (
        <div
          role="status"
          className="shrink-0 flex flex-wrap items-center gap-2 px-2.5 py-1.5 border-b border-warning/35 bg-warning/10 text-ink text-[0.75rem] font-body min-w-0"
        >
          <span className="flex-1 min-w-0 break-words">{staleNotice}</span>
          <button
            type="button"
            onClick={() => void loadUrl(inputUrl, { skipConfirm: true, preserveAnnotations: true })}
            className="px-2 py-0.5 rounded bg-accent text-on-accent text-[0.75rem] font-body shrink-0 whitespace-nowrap"
          >
            重新连接
          </button>
          {typeof onReturnToStartGuide === 'function' && (
            <button
              type="button"
              data-testid="browser-return-start-btn"
              onClick={() => onReturnToStartGuide()}
              className="px-2 py-0.5 rounded border border-canvas-deep bg-canvas text-ink-soft hover:text-ink text-[0.75rem] font-body shrink-0 whitespace-nowrap"
            >
              返回起始页
            </button>
          )}
        </div>
      )}

      {navNotice && (
        <div
          role="status"
          className="shrink-0 flex items-start gap-1.5 px-2.5 py-1.5 border-b border-accent/25 bg-accent-subtle/60 text-ink text-[0.75rem] font-body min-w-0"
        >
          <span className="flex-1 min-w-0 break-words">{navNotice}</span>
          <button
            type="button"
            onClick={() => updateWebPreviewState({ navNotice: null })}
            aria-label="关闭跳转提示"
            className="p-0.5 text-ink-muted hover:text-ink shrink-0"
          >
            <X size={12} />
          </button>
        </div>
      )}

      <div
        ref={stageRef}
        data-testid="local-direct-preview-stage"
        className="flex-1 min-h-0 min-w-0 relative overflow-hidden bg-canvas-warm/30 flex flex-col"
      >
        {!session ? (
          showEmptyGuide ? (
            <div data-testid="browser-start-guide" className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3 min-w-0">
              <div className="rounded-panel border border-canvas-deep bg-canvas p-3 space-y-2">
                <div className="flex items-center gap-1.5 text-[0.8125rem] font-medium font-body text-ink">
                  <Shield size={14} className="text-accent shrink-0" />
                  <span>智能双引擎浏览器</span>
                </div>
                <p className="text-[0.75rem] font-body text-ink-muted leading-relaxed">
                  输入 <span className="font-mono">http://localhost:端口</span> 将自动以极速隔离直连预览加载（零 Chrome 启动）；输入任意外网 <span className="font-mono">https://</span> 地址将自动静默启动受控 Chrome 在右侧实时互动画布展示。
                </p>
              </div>

              <div className="space-y-1.5">
                <div className="text-[0.75rem] font-medium font-body text-ink-muted">常见本机开发端口</div>
                <div className="flex flex-wrap gap-1.5">
                  {COMMON_DEV_PORTS.map((item) => (
                    <button
                      key={item.url}
                      type="button"
                      onClick={() => {
                        if (typeof onPickQuickUrl === 'function') onPickQuickUrl(item.url);
                        else void loadUrl(item.url);
                      }}
                      className="px-2 py-1 rounded border border-canvas-deep bg-canvas text-[0.75rem] font-mono text-ink hover:bg-canvas-warm transition-colors"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              {recentUrls.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[0.75rem] font-medium font-body text-ink-muted">最近本地预览</div>
                  <div className="space-y-1">
                    {recentUrls.map((url) => (
                      <div
                        key={url}
                        className="flex items-center gap-1 rounded border border-canvas-deep bg-canvas px-2 py-1 min-w-0"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            if (typeof onPickQuickUrl === 'function') onPickQuickUrl(url);
                            else void loadUrl(url);
                          }}
                          className="flex-1 min-w-0 text-left text-[0.75rem] font-mono text-ink hover:text-accent truncate"
                          title={url}
                        >
                          {url}
                        </button>
                        <button
                          type="button"
                          aria-label={`移除历史 ${url}`}
                          onClick={() => setRecentUrls(removeRecentPreviewUrl(url))}
                          className="p-0.5 text-ink-faint hover:text-ink shrink-0"
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : null
        ) : (
          <div className="flex-1 min-h-0 min-w-0 flex items-start justify-center overflow-hidden relative">
            <div
              ref={iframeWrapRef}
              style={
                presetWidth
                  ? {
                    width: targetRenderWidth || '100%',
                    height: stageSize.height > 0 ? stageSize.height : '100%',
                    overflow: 'hidden',
                    position: 'relative',
                  }
                  : {
                    width: '100%',
                    height: '100%',
                    position: 'relative',
                  }
              }
              className="bg-canvas border-x border-canvas-deep/60"
            >
              <iframe
                key={`${session.sessionId}-${reloadNonce}`}
                ref={iframeRef}
                data-testid="local-direct-iframe"
                title="本地开发服务安全预览"
                src={iframeSrc}
                onLoad={handleIframeLoad}
                sandbox="allow-scripts allow-forms allow-same-origin"
                referrerPolicy="origin"
                style={
                  presetWidth
                    ? {
                      width: presetWidth,
                      height: innerIframeHeight || '100%',
                      transform: `scale(${scale})`,
                      transformOrigin: 'top left',
                      border: 0,
                      display: 'block',
                    }
                    : {
                      width: '100%',
                      height: '100%',
                      border: 0,
                      display: 'block',
                    }
                }
              />
              <VisualAnnotationCanvas
                session={visualSession}
                passthroughSelect={true}
                switchCanvasLabel="切至画布模式"
              />
            </div>

            <FloatingAnnotationToolbar session={visualSession} />

            <BrowserCommentPopover
              popover={popover}
              style={popoverStyle}
              draft={popoverDraft}
              onDraftChange={(val) => {
                setPopoverDraft(val);
                if (popoverError) setPopoverError('');
              }}
              error={popoverError}
              onSubmitPrimary={submitPopoverPrimary}
              onSubmitDirectFill={submitDirectFill}
              onClose={closePopover}
              onDelete={handleDeletePopoverAnnotation}
              onCopySummary={handleCopySingleSummary}
              copied={copiedSingle}
              screenshotSupported={screenshotSupported}
              screenshotBusy={screenshotBusy}
              onCaptureScreenshot={handleCaptureScreenshot}
              attachment={popoverAttachment}
              onRemoveAttachment={() => setPopoverAttachment(null)}
              inputRef={commentInputRef}
              boxRef={popoverBoxRef}
            />
          </div>
        )}
      </div>

      {session && (pickerEnabled || hoverInfo) && (
        <div
          data-testid="browser-hover-bar"
          className="shrink-0 flex items-center justify-between gap-2 px-2.5 py-1 border-t border-canvas-deep bg-canvas-warm/50 text-[0.75rem] font-mono text-ink-muted min-w-0 max-w-full"
        >
          <span className="truncate min-w-0 flex-1">
            {hoverInfo
              ? `${hoverInfo.label} (${hoverInfo.width}×${hoverInfo.height})`
              : '标注模式已开启：悬停元素或划选文字后点击 + 评论，按 Esc 退出'}
          </span>
        </div>
      )}

      <BrowserCommentsSummaryBar
        items={annotations}
        maxItems={MAX_COMMENTS_PER_PAGE}
        expanded={summaryExpanded}
        onToggleExpand={() => setSummaryExpanded((v) => !v)}
        onEditItem={openEditFromList}
        onDeleteItem={deleteFromList}
        onPackFillAll={packFillAll}
        onClearAll={() => void clearAllAnnotations()}
        summaryToggleRef={summaryToggleRef}
      />
    </div>
  );
});
