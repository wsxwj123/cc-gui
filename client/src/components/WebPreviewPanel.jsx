// r331: 右侧「网页预览（本地开发服务）」面板与统一 1A 元素评论交互实现。
// 遵循：零新增依赖、零 emoji、零原生弹窗、全语义 token、双 IME 守卫、六重跨窗门控、
// 双口令 + MessageChannel 私有信道、纯内存单页评论单（上限 20 条）与信任边界分块回填。

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertCircle,
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Monitor,
  MousePointerClick,
  RefreshCw,
  RotateCcw,
  Send,
  Shield,
  Smartphone,
  Tablet,
  Trash2,
  X,
} from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { focusedComposerKey, HOME_DRAFT_KEY } from '../utils/steerQueue.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { copyText } from '../utils/clipboard.js';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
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
  clearMatchingPendingBrowserOpen,
  isValidHttpWebUrl,
  markBrowserOpenHandled,
  readPendingBrowserOpen,
} from '../utils/chatLinks.js';

const VIEWPORT_PRESETS = Object.freeze([
  Object.freeze({ id: 'auto', label: '自适应', width: null, icon: AppWindow }),
  Object.freeze({ id: 'desktop', label: '桌面 1280', width: 1280, icon: Monitor }),
  Object.freeze({ id: 'tablet', label: '平板', width: 768, icon: Tablet }),
  Object.freeze({ id: 'mobile', label: '手机', width: 375, icon: Smartphone }),
]);

function detectScreenshotSupported() {
  if (typeof navigator === 'undefined') return false;
  const plat = String(navigator.platform || navigator.userAgent || '');
  return /Mac|Win/i.test(plat);
}

function createAnnotationId() {
  return globalThis.crypto?.randomUUID?.() || `wp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function getFocusedSessionSnapshot() {
  const st = useStore.getState();
  const idx = st.activeTabIndex || 0;
  const paneSess = (st.paneSessions && st.paneSessions[idx]) || null;
  const targetKey = focusedComposerKey(st);
  const isHome = targetKey === HOME_DRAFT_KEY || !paneSess;
  const sessionId = isHome ? null : (paneSess.sessionId ?? null);
  const title = isHome
    ? '新会话首页'
    : (paneSess.customTitle || paneSess.title || paneSess.firstPrompt || paneSess.sessionId || '当前会话');
  return { targetKey, expectedSessionId: sessionId, title };
}

function viewportPresetOf(id) {
  return VIEWPORT_PRESETS.find((p) => p.id === id) || VIEWPORT_PRESETS[0];
}

function dispatchComposerFillWithReceipt({ text, attachments = null, targetKey, expectedSessionId }) {
  let receipt = null;
  window.dispatchEvent(new CustomEvent('cgui:composer-fill', {
    detail: {
      text,
      attachments: Array.isArray(attachments) && attachments.length > 0 ? attachments : undefined,
      append: true,
      appendAttachments: true,
      targetKey,
      expectedSessionId,
      requireEditable: true,
      onHandled: (res) => {
        receipt = res;
      },
    },
  }));
  return receipt || { ok: false, reason: 'no-target' };
}

export function WebPreviewPanel({ isExpanded = false, onToggleExpand = null }) {
  const shared = useSyncExternalStore(subscribeWebPreviewState, getWebPreviewState, getWebPreviewState);
  const {
    session,
    currentPath,
    inputUrl,
    history,
    historyIndex,
    viewport,
    pickerEnabled,
    annotations,
    staleNotice,
    navNotice,
  } = shared;

  const [draftUrl, setDraftUrl] = useState(() => inputUrl || '');
  const [recentUrls, setRecentUrls] = useState(() => readRecentPreviewUrls());
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [statusNotice, setStatusNotice] = useState(null); // { kind: 'info'|'warn'|'success', text, showRestore? }
  const [reloadNonce, setReloadNonce] = useState(0);
  const [iframeSrc, setIframeSrc] = useState(() => (session ? `${session.proxyOrigin}${currentPath}` : ''));

  const [hoverInfo, setHoverInfo] = useState(null); // { label, width, height }
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [summaryExpanded, setSummaryExpanded] = useState(true);

  // 1A 就地评论浮层状态
  // { mode: 'create'|'edit', annotationId?, element, anchorRect, offscreen, opener: 'iframe'|'list', openerId? }
  const [popover, setPopover] = useState(null);
  const [popoverDraft, setPopoverDraft] = useState('');
  const [popoverAttachment, setPopoverAttachment] = useState(null);
  const [popoverError, setPopoverError] = useState('');
  const [screenshotBusy, setScreenshotBusy] = useState(false);
  const [copiedSingle, setCopiedSingle] = useState(false);

  const screenshotSupported = useMemo(() => detectScreenshotSupported(), []);

  const panelRef = useRef(null);
  const stageRef = useRef(null);
  const iframeWrapRef = useRef(null);
  const iframeRef = useRef(null);
  const urlInputRef = useRef(null);
  const pickerBtnRef = useRef(null);
  const commentInputRef = useRef(null);
  const popoverBoxRef = useRef(null);
  const summaryToggleRef = useRef(null);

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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      try { port1Ref.current?.close?.(); } catch {}
      port1Ref.current = null;
    };
  }, []);

  // 同步外部 inputUrl 变化至地址栏输入框
  useEffect(() => {
    setDraftUrl(inputUrl || '');
  }, [inputUrl]);

  // 挂载/切回面板时，若已有会话则向后端核验会话是否仍存活且归属本页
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

  // 监听舞台尺寸以驱动四档视口缩放与浮层夹紧（r340: 拖拽期暂停 RO，松手由 cgui:resize-end 一次性同步）
  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      const rect = el.getBoundingClientRect();
      const width = Math.floor(rect.width);
      const height = Math.floor(rect.height);
      setStageSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('cgui:resize-end', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', measure);
    };
  }, [Boolean(session)]);

  const activePreset = viewportPresetOf(viewport);
  const scale = useMemo(() => {
    if (!activePreset.width) return 1;
    if (stageSize.width <= 0 || stageSize.height <= 0) return 1;
    return Math.min(1, stageSize.width / activePreset.width);
  }, [activePreset.width, stageSize.width, stageSize.height]);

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

  // 当标注开关或评论单变化时，经私有端口同步至当前 iframe
  useEffect(() => {
    postToControlPort({ type: 'picker:set-mode', enabled: Boolean(pickerEnabled) });
  }, [pickerEnabled, postToControlPort]);

  useEffect(() => {
    syncAnnotationsToIframe(annotations, currentPath);
  }, [annotations, currentPath, syncAnnotationsToIframe]);

  // 焦点回归工具
  const restoreFocusAfterPopoverClose = useCallback((closedPop, remainingList) => {
    requestAnimationFrame(() => {
      if (!mountedRef.current) return;
      if (closedPop?.opener === 'list') {
        const stillThere = closedPop.openerId
          && Array.isArray(remainingList)
          && remainingList.some((it) => it.id === closedPop.openerId);
        if (stillThere && panelRef.current) {
          const btn = panelRef.current.querySelector(`[data-preview-comment-item="${closedPop.openerId}"]`);
          if (btn && typeof btn.focus === 'function') {
            btn.focus();
            return;
          }
        }
        summaryToggleRef.current?.focus();
        return;
      }
      pickerBtnRef.current?.focus();
    });
  }, []);

  const closePopover = useCallback((opts = {}) => {
    const prev = popoverRef.current;
    setPopover(null);
    setPopoverDraft('');
    setPopoverAttachment(null);
    setPopoverError('');
    setCopiedSingle(false);
    postToControlPort({ type: 'picker:clear-active-anchor' });
    if (prev && !opts.skipFocusRestore) {
      restoreFocusAfterPopoverClose(prev, opts.remainingList ?? sharedRef.current.annotations);
    }
  }, [postToControlPort, restoreFocusAfterPopoverClose]);

  const closePopoverRef = useRef(closePopover);
  closePopoverRef.current = closePopover;

  // 浮层打开时自动聚焦评论 textarea
  useEffect(() => {
    if (popover) {
      requestAnimationFrame(() => {
        commentInputRef.current?.focus();
      });
    }
  }, [popover?.mode, popover?.annotationId, popover?.element?.selector]); // eslint-disable-line react-hooks/exhaustive-deps

  // K5 输入法安全 Esc 捕获监听：就地评论浮层打开时，组字中的 Esc 不关浮层，普通 Esc 取消关闭浮层且不穿透关闭整个右侧面板
  useEffect(() => {
    if (!popover) return undefined;
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      if (popoverBoxRef.current && e.target && popoverBoxRef.current.contains(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        closePopoverRef.current?.();
      }
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [Boolean(popover)]);

  // 地址栏 Esc 捕获监听（早于 App.jsx document 捕获阶段对面板内输入法的 stopPropagation，
  // 保证按 Esc 能稳定还原已加载地址且不穿透关闭面板或触发主会话双击 Esc 停止）
  useEffect(() => {
    const onUrlEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      if (urlInputRef.current && e.target === urlInputRef.current) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        setDraftUrl(sharedRef.current.inputUrl || '');
        setErrorMsg('');
      }
    };
    window.addEventListener('keydown', onUrlEsc, true);
    return () => window.removeEventListener('keydown', onUrlEsc, true);
  }, []);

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

    // 同步路径与 MPA 被动跳离检测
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

    // 经新私有端口立即重同步标注开关与属于当前页的 #N 标记
    try {
      ch.port1.postMessage({
        channel: PREVIEW_CHANNEL,
        type: 'picker:set-mode',
        enabled: Boolean(cur.pickerEnabled),
      });
      const curPage = nextPageNoHash;
      const items = [];
      for (let i = 0; i < nextAnnotations.length; i += 1) {
        const it = nextAnnotations[i];
        if (!it || it.fromPreviousPage) continue;
        if (extractPagePathWithoutHash(it.pagePath) !== curPage) continue;
        items.push({ id: it.id, index: i + 1, selector: it.element?.selector || '' });
      }
      ch.port1.postMessage({
        channel: PREVIEW_CHANNEL,
        type: 'picker:sync-annotations',
        items,
      });
    } catch {}
  }, []);

  const handleIframeLoad = useCallback(() => {
    if (awaitingFirstLoadEventRef.current) {
      // 首份文档完成加载的原生 load：绝不复位已绑标志，丢弃期间恶意重放的 picker:ready
      awaitingFirstLoadEventRef.current = false;
      deferredReadyMsgRef.current = null;
      return;
    }
    // 浏览器宿主触发了后续新文档（如 MPA 跳转 /page2）的真实 load，方允许新周期唯一一次握手
    const pending = deferredReadyMsgRef.current;
    deferredReadyMsgRef.current = null;
    if (pending) {
      bindPortAndSyncForReady(pending);
    } else {
      docBoundInCurrentLoadRef.current = false;
    }
  }, [bindPortAndSyncForReady]);

  // ── 跨窗六重门控与 MessageChannel 握手 ──────────────────────────────────
  useEffect(() => {
    const onMessage = (e) => {
      const cur = sharedRef.current;
      const curSession = cur.session;
      if (!curSession) return;
      // 门控 1 & 2：精确比对 iframe contentWindow 与 proxyOrigin
      if (!iframeRef.current || e.source !== iframeRef.current.contentWindow) return;
      if (e.origin !== curSession.proxyOrigin) return;
      // 门控 3–5：channel、上行 pickerNonce、32 KiB 体积上限与白名单清洗
      const msg = validateInboundBridgeMessage(e.data, curSession.pickerNonce);
      if (!msg) return;

      if (msg.type === 'picker:ready') {
        if (docBoundInCurrentLoadRef.current) {
          // 同文档周期已绑定私有端口：绝不下发新 controlNonce/port2，仅暂存供真实 MPA onLoad 消费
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
          if (nextIndex >= 0 && nextIndex < nextHistory.length) {
            nextHistory[nextIndex] = incomingPath;
          } else {
            nextHistory = [incomingPath];
            nextIndex = 0;
          }
        } else if (msg.kind === 'pop') {
          const existingIdx = nextHistory.lastIndexOf(incomingPath);
          if (existingIdx >= 0) {
            nextIndex = existingIdx;
          } else {
            nextHistory = [...nextHistory.slice(0, nextIndex + 1), incomingPath];
            nextIndex = nextHistory.length - 1;
          }
        } else {
          if (incomingPath !== prevPath) {
            nextHistory = [...nextHistory.slice(0, nextIndex + 1), incomingPath];
            nextIndex = nextHistory.length - 1;
          }
        }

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
          nextNavNotice = `页面路由已跳转至 ${nextPageNoHash}，原有未填评论已暂留于底部评论单（来自先前页面）。`;
        }

        updateWebPreviewState({
          currentPath: incomingPath,
          inputUrl: `${curSession.targetOrigin}${incomingPath}`,
          history: nextHistory,
          historyIndex: nextIndex,
          annotations: nextAnnotations,
          navNotice: nextNavNotice,
        });
        return;
      }

      if (msg.type === 'picker:hover') {
        // 门控 6：非标注态静默丢弃悬停消息
        if (!cur.pickerEnabled) return;
        if (msg.cleared || !msg.label) setHoverInfo(null);
        else setHoverInfo({ label: msg.label, width: msg.width, height: msg.height });
        return;
      }

      if (msg.type === 'picker:selected') {
        // 门控 6：非标注态静默丢弃选中消息
        if (!cur.pickerEnabled) return;
        setPopover({
          instanceId: ++popoverSeqRef.current,
          mode: 'create',
          element: msg.element,
          anchorRect: msg.anchorRect || msg.element.rect || null,
          offscreen: false,
          opener: 'iframe',
        });
        setPopoverDraft('');
        setPopoverAttachment(null);
        setPopoverError('');
        setCopiedSingle(false);
        return;
      }

      if (msg.type === 'picker:edit-annotation') {
        // 门控 6：允许退出标注态编辑，但仅受理真实存在于当前评论单中的 annotationId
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
        updateWebPreviewState({ pickerEnabled: false });
        setHoverInfo(null);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [bindPortAndSyncForReady]);

  // ── 建连 / 换源 / 导航 / 重置 ────────────────────────────────────────────
  const loadTargetUrl = useCallback(async (rawUrl, { skipConfirm = false, preserveAnnotations = false } = {}) => {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) {
      setErrorMsg('请输入本地开发服务地址，例如 http://localhost:5173');
      return;
    }

    // 先做前端前置 URL/端口校验（非法地址直接拦截提示，不弹窗不破坏活跃会话）
    const dynamicPorts = [
      ...getBrowserDynamicProtectedPorts(),
      ...(sharedRef.current.session?.proxyOrigin ? [Number(new URL(sharedRef.current.session.proxyOrigin).port) || 0] : []),
    ].filter((p) => p > 0);
    const verdict = validatePreviewUrl(trimmed, { dynamicProtectedPorts: dynamicPorts });
    if (!verdict.ok) {
      setErrorMsg(verdict.error);
      return;
    }

    // 校验合法后再检查未填评论单前置确认
    const cur = sharedRef.current;
    if (!skipConfirm && !preserveAnnotations && cur.annotations.length > 0 && cur.inputUrl !== verdict.targetUrl) {
      const ok = await confirmDialog('当前预览页仍有未填入输入框的评论，切换地址将清空这些评论。确认切换？', {
        danger: true,
        confirmText: '清空并切换',
      });
      if (!ok) return;
    }

    setErrorMsg('');
    setStatusNotice(null);
    setLoading(true);
    try {
      const res = await fetch('/api/web-preview/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: verdict.targetUrl }),
      });
      const data = await res.json().catch(() => ({}));
      if (!mountedRef.current) return;
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error || `建立预览会话失败（HTTP ${res.status}）`);
        return;
      }

      const nextRecent = recordRecentPreviewUrl(data.targetUrl);
      setRecentUrls(nextRecent);
      closePopover({ skipFocusRestore: true });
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
      setIframeSrc(data.entryUrl);
      setReloadNonce((n) => n + 1);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(`无法建立预览会话：${err?.message || err}`);
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [closePopover, resetHandshakeForNewNavigation]);

  const submitUrlInput = useCallback(() => {
    void loadTargetUrl(draftUrl);
  }, [draftUrl, loadTargetUrl]);

  // r339: 响应公开事件 cgui:open-in-browser 与 15s TTL 暂存槽（仅消费本地回环地址，非回环只读不删槽）
  useEffect(() => {
    const isOwnLoopbackUrl = (rawUrl) => {
      if (!isValidHttpWebUrl(rawUrl)) return false;
      const dynamicPorts = [
        ...getBrowserDynamicProtectedPorts(),
        ...(sharedRef.current.session?.proxyOrigin ? [Number(new URL(sharedRef.current.session.proxyOrigin).port) || 0] : []),
      ].filter((p) => p > 0);
      return validatePreviewUrl(rawUrl.trim(), { dynamicProtectedPorts: dynamicPorts }).ok;
    };

    const onOpenInBrowser = (ev) => {
      const detail = ev?.detail;
      const url = typeof detail?.url === 'string' ? detail.url.trim() : '';
      if (!isOwnLoopbackUrl(url)) return;
      markBrowserOpenHandled(ev);
      clearMatchingPendingBrowserOpen({ nonce: detail?.nonce || '', url });
      setDraftUrl(url);
      void loadTargetUrl(url);
    };

    window.addEventListener('cgui:open-in-browser', onOpenInBrowser);
    const pending = readPendingBrowserOpen();
    if (pending && isOwnLoopbackUrl(pending.url)) {
      const url = pending.url.trim();
      clearMatchingPendingBrowserOpen({ nonce: pending.nonce || '', url });
      setDraftUrl(url);
      void loadTargetUrl(url);
    }
    return () => window.removeEventListener('cgui:open-in-browser', onOpenInBrowser);
  }, [loadTargetUrl]);

  const canGoBack = Boolean(session && historyIndex > 0);
  const canGoForward = Boolean(session && historyIndex >= 0 && historyIndex < history.length - 1);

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
    closePopover({ skipFocusRestore: true });
    setHoverInfo(null);
    updateWebPreviewState({
      historyIndex: nextIdx,
      currentPath: nextPath,
      inputUrl: `${cur.session.targetOrigin}${nextPath}`,
      annotations: [],
      navNotice: null,
    });
    setIframeSrc(`${cur.session.proxyOrigin}${nextPath}`);
    setReloadNonce((n) => n + 1);
  }, [closePopover, resetHandshakeForNewNavigation]);

  const handleRefresh = useCallback(async () => {
    const cur = sharedRef.current;
    if (!cur.session) return;
    if (cur.annotations.length > 0) {
      const ok = await confirmDialog('当前预览页仍有未填入输入框的评论，刷新页面将清空这些评论。确认刷新？', {
        danger: true,
        confirmText: '清空并刷新',
      });
      if (!ok) return;
    }
    closePopover({ skipFocusRestore: true });
    setHoverInfo(null);
    resetHandshakeForNewNavigation();
    suppressNextNavPathRef.current = cur.currentPath;
    updateWebPreviewState({ annotations: [], navNotice: null });
    setIframeSrc(`${cur.session.proxyOrigin}${cur.currentPath || '/'}`);
    setReloadNonce((n) => n + 1);
  }, [closePopover, resetHandshakeForNewNavigation]);

  const handleReset = useCallback(async () => {
    const cur = sharedRef.current;
    if (cur.annotations.length > 0) {
      const ok = await confirmDialog('当前预览页仍有未填入输入框的评论，重置将清空这些评论并关闭预览代理。确认重置？', {
        danger: true,
        confirmText: '清空并重置',
      });
      if (!ok) return;
    }
    closePopover({ skipFocusRestore: true });
    setHoverInfo(null);
    setErrorMsg('');
    setStatusNotice(null);
    resetHandshakeForNewNavigation();
    setIframeSrc('');
    await destroyActivePreviewSession();
  }, [closePopover, resetHandshakeForNewNavigation]);

  const handleOpenInBrowser = useCallback(async () => {
    const curUrl = sharedRef.current.inputUrl;
    if (!curUrl) return;
    const verdict = validatePreviewUrl(curUrl, { dynamicProtectedPorts: getBrowserDynamicProtectedPorts() });
    if (!verdict.ok) {
      setErrorMsg(verdict.error);
      return;
    }
    try {
      const r = await fetch('/api/open-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: verdict.targetUrl }),
      });
      if (!r.ok) window.open(verdict.targetUrl, '_blank', 'noopener,noreferrer');
    } catch {
      window.open(verdict.targetUrl, '_blank', 'noopener,noreferrer');
    }
  }, []);

  // ── 1A 评论提交、编辑、删除、截图与回填 ─────────────────────────────────
  const buildDraftAnnotationItem = useCallback((pop, noteText, att) => {
    const cur = sharedRef.current;
    const preset = viewportPresetOf(cur.viewport);
    const vpLabel = preset.width ? `${preset.label} (${preset.width}px)` : '自适应';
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
        it.id === pop.annotationId
          ? { ...it, comment: trimmed, attachment: popoverAttachment || null }
          : it
      ));
      updateWebPreviewState({ annotations: nextList });
      closePopover({ remainingList: nextList });
      return;
    }

    if (cur.annotations.length >= MAX_COMMENTS_PER_PAGE) {
      setPopoverError(`单页评论单最多 ${MAX_COMMENTS_PER_PAGE} 条，已达上限；可先打包填入或点击「直接填入输入框」`);
      setStatusNotice({
        kind: 'warn',
        text: `评论单已达 ${MAX_COMMENTS_PER_PAGE} 条上限，未覆写已有条目。`,
      });
      return;
    }

    const item = buildDraftAnnotationItem(pop, trimmed, popoverAttachment);
    const nextList = [...cur.annotations, item];
    updateWebPreviewState({ annotations: nextList });
    setSummaryExpanded(true);
    closePopover({ remainingList: nextList });
  }, [popoverDraft, popoverAttachment, buildDraftAnnotationItem, closePopover]);

  const submitDirectFill = useCallback(() => {
    const pop = popoverRef.current;
    if (!pop) return;
    const trimmed = popoverDraft.trim().slice(0, MAX_SINGLE_COMMENT_LEN);
    if (!trimmed) {
      setPopoverError('请输入评论内容');
      return;
    }
    const item = buildDraftAnnotationItem(pop, trimmed, popoverAttachment);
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
      setStatusNotice({ kind: 'warn', text: msg });
      return;
    }
    setStatusNotice({
      kind: 'success',
      text: `已将单条评论填入「${targetSnap.title}」输入框`,
      showRestore: isExpanded,
    });
    closePopover();
  }, [popoverDraft, popoverAttachment, buildDraftAnnotationItem, closePopover, isExpanded]);

  const handleCopySingleSummary = useCallback(async () => {
    const pop = popoverRef.current;
    if (!pop) return;
    const item = buildDraftAnnotationItem(pop, popoverDraft.trim() || '（待补充批注）', null);
    const text = formatPreviewAnnotations([item], { mode: 'single' });
    try {
      await copyText(text);
      setCopiedSingle(true);
      setTimeout(() => { if (mountedRef.current) setCopiedSingle(false); }, 1500);
    } catch {}
  }, [popoverDraft, buildDraftAnnotationItem]);

  const handleDeletePopoverAnnotation = useCallback(() => {
    const pop = popoverRef.current;
    if (!pop || pop.mode !== 'edit' || !pop.annotationId) return;
    const nextList = sharedRef.current.annotations.filter((it) => it.id !== pop.annotationId);
    updateWebPreviewState({ annotations: nextList });
    closePopover({ remainingList: nextList });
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
      // 按单调 instanceId 匹配写回草稿，防止预览页滚动重算坐标更换 popover 对象引用导致误丢截图
      if (popIdAtStart !== null && popoverRef.current?.instanceId === popIdAtStart) {
        setPopoverAttachment(att);
      }
      // 核对发起时冻结的目标窗格/会话是否发生切换
      const nowSnap = getFocusedSessionSnapshot();
      if (nowSnap.targetKey !== snap.targetKey || nowSnap.expectedSessionId !== snap.expectedSessionId) {
        const warnText = '截图返回时目标会话已切换，已拦截跨会话写入并将截图保留在当前评论草稿中。';
        setPopoverError(warnText);
        setStatusNotice({ kind: 'warn', text: warnText });
      }
    } catch (err) {
      if (mountedRef.current) {
        setPopoverError(`截图失败：${err?.message || err}`);
      }
    } finally {
      if (mountedRef.current && mySeq === screenshotReqSeqRef.current) {
        setScreenshotBusy(false);
      }
    }
  }, [screenshotBusy, screenshotSupported]);

  const handlePackFillAll = useCallback(() => {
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
      const msg = receipt?.reason === 'covered-by-subagent'
        ? '当前聊天窗格被只读子代理视图覆盖，无法填入输入框，已完整保留评论单与页面标记。'
        : '当前聚焦聊天窗格不可编辑，无法填入输入框，已完整保留评论单与页面标记。';
      setStatusNotice({ kind: 'warn', text: msg });
      return;
    }
    // 仅确认回填成功后清空评论单并清除页面全部 #N 标记
    closePopover({ skipFocusRestore: true });
    updateWebPreviewState({ annotations: [], navNotice: null });
    setStatusNotice({
      kind: 'success',
      text: `已将 ${list.length} 条评论打包填入「${targetSnap.title}」输入框`,
      showRestore: isExpanded,
    });
  }, [closePopover, isExpanded]);

  const handleClearAllAnnotations = useCallback(async () => {
    if (sharedRef.current.annotations.length === 0) return;
    const ok = await confirmDialog('确定清空当前全部未填入输入框的评论？', {
      danger: true,
      confirmText: '清空',
    });
    if (!ok) return;
    closePopover({ skipFocusRestore: true });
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
    if (popoverRef.current?.annotationId === id) {
      closePopover({ remainingList: nextList });
    }
  }, [closePopover]);

  // ── 面板级 Cmd/Ctrl+Enter 严格作用域隔离 ─────────────────────────────────
  const handlePanelKeyDown = useCallback((e) => {
    const isModEnter = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === 'Enter';
    if (!isModEnter) return;
    // 焦点位于地址栏：不触发打包，阻断串扰主聊天输入框
    if (e.target === urlInputRef.current) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      return;
    }
    if (isImeReactKeydown(e)) return;
    // 焦点位于就地评论框：触发单条「直接填入输入框」
    if (e.target === commentInputRef.current && popoverRef.current) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      submitDirectFill();
      return;
    }
    // 焦点位于面板其他区域且评论单非空：触发「打包填入输入框」
    if (sharedRef.current.annotations.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent?.stopImmediatePropagation?.();
      handlePackFillAll();
    }
  }, [submitDirectFill, handlePackFillAll]);

  // ── 计算就地评论浮层精确定位与四边夹紧坐标 ──────────────────────────────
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
      const targetW = activePreset.width || stageW;
      const targetH = scale > 0 ? Math.ceil(stageH / scale) : stageH;
      const clampedX = Math.max(0, Math.min(targetW, r.left));
      const clampedY = Math.max(0, Math.min(targetH, r.top));
      const clampedBottom = Math.max(0, Math.min(targetH, r.top + (r.height || 0)));

      const anchorX = offsetX + clampedX * scale;
      const belowY = offsetY + clampedBottom * scale + 8;
      const aboveY = offsetY + clampedY * scale - estH - 8;

      left = Math.round(Math.max(8, Math.min(stageW - popW - 8, anchorX)));
      if (belowY + estH <= stageH - 8) {
        top = Math.round(Math.max(8, belowY));
      } else if (aboveY >= 8) {
        top = Math.round(aboveY);
      } else {
        top = Math.round(Math.max(8, Math.min(stageH - estH - 8, belowY)));
      }
    }

    return {
      position: 'absolute',
      left,
      top,
      width: popW,
      maxWidth: 'calc(100% - 16px)',
      zIndex: 30,
    };
  }, [popover, stageSize.width, stageSize.height, activePreset.width, scale]);

  const targetRenderWidth = activePreset.width ? Math.round(activePreset.width * scale) : null;
  const innerIframeHeight = activePreset.width && stageSize.height > 0
    ? Math.ceil(stageSize.height / (scale || 1))
    : null;

  return (
    <div
      ref={panelRef}
      data-testid="web-preview-panel"
      onKeyDown={handlePanelKeyDown}
      className="h-full w-full min-w-0 max-w-full flex flex-col bg-canvas text-ink overflow-hidden select-text"
    >
      {/* 1. 顶部地址栏与导航工具条 */}
      <div className="shrink-0 border-b border-canvas-deep px-2.5 py-2 space-y-1.5 min-w-0 max-w-full">
        <div className="flex items-center gap-1 min-w-0 max-w-full">
          <input
            ref={urlInputRef}
            data-testid="web-preview-url-input"
            type="text"
            value={draftUrl}
            onChange={(e) => setDraftUrl(e.target.value)}
            placeholder="http://localhost:5173"
            aria-label="本地预览地址"
            className="flex-1 min-w-0 px-2 py-1 text-[0.75rem] font-mono bg-canvas-warm/50 border border-canvas-deep rounded text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
            onKeyDown={(e) => {
              if (isImeReactKeydown(e)) return;
              if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
                e.preventDefault();
                submitUrlInput();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                e.nativeEvent?.stopImmediatePropagation?.();
                setDraftUrl(sharedRef.current.inputUrl || '');
                setErrorMsg('');
              }
            }}
          />
          <button
            type="button"
            onClick={submitUrlInput}
            disabled={loading}
            className="px-2 py-1 rounded text-[0.75rem] font-body bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-50 shrink-0 whitespace-nowrap transition-colors"
          >
            {loading ? '加载中' : '前往'}
          </button>
        </div>

        {/* 导航操作与点选/标注开关（280px 窄宽自动折行不溢出） */}
        <div className="flex flex-wrap items-center gap-1 min-w-0 max-w-full">
          <button
            type="button"
            onClick={() => void navigateHistory(-1)}
            disabled={!canGoBack}
            aria-label="后退"
            title="后退"
            className="p-1 rounded border border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-35 transition-colors shrink-0"
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            onClick={() => void navigateHistory(1)}
            disabled={!canGoForward}
            aria-label="前进"
            title="前进"
            className="p-1 rounded border border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-35 transition-colors shrink-0"
          >
            <ArrowRight size={13} />
          </button>
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={!session}
            aria-label="刷新"
            title="刷新页面"
            className="p-1 rounded border border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-35 transition-colors shrink-0"
          >
            <RefreshCw size={13} />
          </button>

          <button
            ref={pickerBtnRef}
            type="button"
            aria-pressed={pickerEnabled ? 'true' : 'false'}
            disabled={!session}
            onClick={() => {
              const next = !pickerEnabled;
              updateWebPreviewState({ pickerEnabled: next });
              if (!next) setHoverInfo(null);
            }}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[0.75rem] font-body border transition-colors shrink-0 whitespace-nowrap disabled:opacity-40 ${
              pickerEnabled
                ? 'border-accent bg-accent text-on-accent'
                : 'border-canvas-deep bg-canvas text-ink hover:bg-canvas-warm'
            }`}
          >
            <MousePointerClick size={12} />
            <span>点选/标注</span>
          </button>

          <button
            type="button"
            onClick={() => void handleOpenInBrowser()}
            disabled={!session}
            aria-label="浏览器打开"
            title="在系统浏览器中打开"
            className="inline-flex items-center gap-1 px-1.5 py-1 rounded text-[0.75rem] font-body border border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-35 transition-colors shrink-0 whitespace-nowrap"
          >
            <ExternalLink size={12} />
            <span>浏览器打开</span>
          </button>

          <button
            type="button"
            onClick={() => void handleReset()}
            disabled={!session && annotations.length === 0}
            aria-label="重置"
            title="重置并关闭本地预览代理"
            className="inline-flex items-center gap-1 px-1.5 py-1 rounded text-[0.75rem] font-body border border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-35 transition-colors shrink-0 whitespace-nowrap"
          >
            <RotateCcw size={12} />
            <span>重置</span>
          </button>
        </div>

        {/* 四档视口切换 */}
        <div className="flex flex-wrap items-center gap-1 min-w-0 max-w-full">
          {VIEWPORT_PRESETS.map((preset) => {
            const IconComp = preset.icon;
            const active = viewport === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={active ? 'true' : 'false'}
                onClick={() => updateWebPreviewState({ viewport: preset.id })}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[0.75rem] font-body border transition-colors shrink-0 whitespace-nowrap ${
                  active
                    ? 'border-accent/60 bg-accent-subtle text-accent font-medium'
                    : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm'
                }`}
              >
                <IconComp size={11} />
                <span>{preset.label}</span>
              </button>
            );
          })}
          {activePreset.width && session && (
            <span className="text-[0.6875rem] font-mono text-ink-faint ml-auto shrink-0">
              {Math.round(scale * 100)}%
            </span>
          )}
        </div>
      </div>

      {/* 2. 拦截 / 过期 / 被动跳转 / 回填反馈提示条 */}
      {errorMsg && (
        <div
          role="alert"
          className="shrink-0 flex items-start gap-1.5 px-2.5 py-1.5 border-b border-error/30 bg-error/10 text-error text-[0.75rem] font-body min-w-0"
        >
          <AlertCircle size={13} className="shrink-0 mt-0.5" />
          <span className="flex-1 min-w-0 break-words">{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg('')}
            aria-label="关闭错误提示"
            className="p-0.5 text-error/80 hover:text-error shrink-0"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {staleNotice && (
        <div
          role="status"
          className="shrink-0 flex flex-wrap items-center gap-2 px-2.5 py-1.5 border-b border-warning/35 bg-warning/10 text-ink text-[0.75rem] font-body min-w-0"
        >
          <span className="flex-1 min-w-0 break-words">{staleNotice}</span>
          <button
            type="button"
            onClick={() => void loadTargetUrl(inputUrl || draftUrl, { skipConfirm: true, preserveAnnotations: true })}
            className="px-2 py-0.5 rounded bg-accent text-on-accent text-[0.75rem] font-body shrink-0 whitespace-nowrap"
          >
            重新连接
          </button>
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

      {statusNotice && (
        <div
          role="status"
          className={`shrink-0 flex flex-wrap items-center gap-2 px-2.5 py-1.5 border-b text-[0.75rem] font-body min-w-0 ${
            statusNotice.kind === 'warn'
              ? 'border-warning/35 bg-warning/10 text-warning'
              : 'border-accent/25 bg-accent-subtle/60 text-ink'
          }`}
        >
          <span className="flex-1 min-w-0 break-words">{statusNotice.text}</span>
          {statusNotice.showRestore && typeof onToggleExpand === 'function' && (
            <button
              type="button"
              onClick={() => {
                onToggleExpand();
                setStatusNotice(null);
              }}
              className="px-2 py-0.5 rounded border border-accent/40 bg-canvas text-accent text-[0.75rem] font-body hover:bg-accent-subtle shrink-0 whitespace-nowrap"
            >
              还原侧栏查看
            </button>
          )}
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            aria-label="关闭状态提示"
            className="p-0.5 text-ink-muted hover:text-ink shrink-0"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* 3. 主预览舞台或空态 */}
      <div
        ref={stageRef}
        className="flex-1 min-h-0 min-w-0 relative overflow-hidden bg-canvas-warm/30 flex flex-col"
      >
        {!session ? (
          <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3 min-w-0">
            <div className="rounded-panel border border-canvas-deep bg-canvas p-3 space-y-2">
              <div className="flex items-center gap-1.5 text-[0.8125rem] font-medium font-body text-ink">
                <Shield size={14} className="text-accent shrink-0" />
                <span>本机隔离安全预览</span>
              </div>
              <p className="text-[0.75rem] font-body text-ink-muted leading-relaxed">
                仅支持预览本机回环 <span className="font-mono">http://localhost</span>、
                <span className="font-mono">127.0.0.1</span> 或 <span className="font-mono">[::1]</span> 开发服务（独立隔离源只读代理，自动拦截非回环与受保护端口）。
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
                      setDraftUrl(item.url);
                      void loadTargetUrl(item.url);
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
                <div className="text-[0.75rem] font-medium font-body text-ink-muted">最近访问</div>
                <div className="space-y-1">
                  {recentUrls.map((url) => (
                    <div
                      key={url}
                      className="flex items-center gap-1 rounded border border-canvas-deep bg-canvas px-2 py-1 min-w-0"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setDraftUrl(url);
                          void loadTargetUrl(url);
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
        ) : (
          <div className="flex-1 min-h-0 min-w-0 flex items-start justify-center overflow-hidden relative">
            <div
              ref={iframeWrapRef}
              style={
                activePreset.width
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
                title="本地开发服务安全预览"
                src={iframeSrc}
                onLoad={handleIframeLoad}
                sandbox="allow-scripts allow-forms allow-same-origin"
                referrerPolicy="origin"
                style={
                  activePreset.width
                    ? {
                      width: activePreset.width,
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
            </div>

            {/* 1A 父窗口隔离就地评论浮层 */}
            {popover && popoverStyle && (
              <div
                ref={popoverBoxRef}
                role="dialog"
                aria-label={popover.mode === 'edit' ? '编辑元素评论' : '添加元素评论'}
                data-testid="web-preview-comment-popover"
                style={popoverStyle}
                className="rounded-popover border border-accent/45 bg-canvas shadow-popover p-2.5 space-y-2 text-ink"
              >
                <div className="flex items-start justify-between gap-1.5 min-w-0">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-[0.75rem] font-mono text-accent truncate" title={popover.element?.selector}>
                      {popover.element?.selector || popover.element?.tagName || '元素'}
                    </div>
                    {popover.element?.selectedText && (
                      <div className="text-[0.6875rem] font-body text-ink-muted truncate" title={popover.element.selectedText}>
                        划选：{popover.element.selectedText}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => closePopover()}
                    aria-label="关闭评论框"
                    className="p-0.5 rounded text-ink-faint hover:text-ink hover:bg-canvas-warm shrink-0"
                  >
                    <X size={13} />
                  </button>
                </div>

                <textarea
                  ref={commentInputRef}
                  data-testid="web-preview-comment-input"
                  rows={3}
                  maxLength={MAX_SINGLE_COMMENT_LEN}
                  value={popoverDraft}
                  onChange={(e) => {
                    setPopoverDraft(e.target.value);
                    if (popoverError) setPopoverError('');
                  }}
                  placeholder="输入修改建议（Enter 加入评论单，Shift+Enter 换行，Esc 取消）"
                  className="w-full min-w-0 px-2 py-1.5 text-[0.75rem] font-body bg-canvas-warm/40 border border-canvas-deep rounded text-ink placeholder:text-ink-faint resize-none focus:outline-none focus:border-accent"
                  onKeyDown={(e) => {
                    if (isImeReactKeydown(e)) return;
                    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
                      e.preventDefault();
                      submitPopoverPrimary();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      e.nativeEvent?.stopImmediatePropagation?.();
                      closePopover();
                    }
                  }}
                />

                <div className="flex items-center justify-between gap-1 text-[0.6875rem] font-mono text-ink-faint">
                  <span>{popoverDraft.length}/{MAX_SINGLE_COMMENT_LEN}</span>
                  <div className="flex items-center gap-1">
                    {screenshotSupported && (
                      <button
                        type="button"
                        disabled={screenshotBusy}
                        onClick={() => void handleCaptureScreenshot()}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm disabled:opacity-40 font-body"
                      >
                        <Camera size={11} />
                        <span>{screenshotBusy ? '截图中…' : '附带区域截图'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleCopySingleSummary()}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm font-body"
                    >
                      {copiedSingle ? <Check size={11} /> : <Copy size={11} />}
                      <span>{copiedSingle ? '已复制' : '复制单条摘要'}</span>
                    </button>
                  </div>
                </div>

                {popoverAttachment && (
                  <div className="flex items-center gap-2 rounded border border-canvas-deep bg-canvas-warm/40 px-2 py-1 min-w-0">
                    {popoverAttachment.preview && (
                      <img
                        src={popoverAttachment.preview}
                        alt="已附带截图"
                        className="w-8 h-6 object-cover rounded border border-canvas-deep shrink-0"
                      />
                    )}
                    <span className="flex-1 min-w-0 truncate text-[0.6875rem] font-mono text-ink-muted">
                      {popoverAttachment.name || '区域截图'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setPopoverAttachment(null)}
                      aria-label="移除截图"
                      className="p-0.5 text-ink-faint hover:text-error shrink-0"
                    >
                      <X size={11} />
                    </button>
                  </div>
                )}

                {popoverError && (
                  <div role="status" className="text-[0.6875rem] font-body text-error break-words">
                    {popoverError}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  <button
                    type="button"
                    onClick={submitPopoverPrimary}
                    disabled={!popoverDraft.trim()}
                    className="px-2 py-1 rounded text-[0.75rem] font-body bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 transition-colors shrink-0 whitespace-nowrap"
                  >
                    {popover.mode === 'edit' ? '保存' : '加入评论单'}
                  </button>
                  <button
                    type="button"
                    onClick={submitDirectFill}
                    disabled={!popoverDraft.trim()}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded text-[0.75rem] font-body border border-canvas-deep bg-canvas text-ink hover:bg-canvas-warm disabled:opacity-40 transition-colors shrink-0 whitespace-nowrap"
                  >
                    <Send size={11} />
                    <span>直接填入输入框</span>
                  </button>
                  {popover.mode === 'edit' && (
                    <button
                      type="button"
                      onClick={handleDeletePopoverAnnotation}
                      className="inline-flex items-center gap-1 px-1.5 py-1 rounded text-[0.75rem] font-body text-error hover:bg-error/10 transition-colors shrink-0 whitespace-nowrap ml-auto"
                    >
                      <Trash2 size={11} />
                      <span>删除</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 4. 悬停元素状态条（缩放较小时正常字号可读） */}
      {session && (pickerEnabled || hoverInfo) && (
        <div
          data-testid="web-preview-hover-bar"
          className="shrink-0 flex items-center justify-between gap-2 px-2.5 py-1 border-t border-canvas-deep bg-canvas-warm/50 text-[0.75rem] font-mono text-ink-muted min-w-0 max-w-full"
        >
          <span className="truncate min-w-0 flex-1">
            {hoverInfo
              ? `${hoverInfo.label} (${hoverInfo.width}×${hoverInfo.height})`
              : '标注模式已开启：悬停元素或划选文字后点击 + 评论，按 Esc 退出'}
          </span>
        </div>
      )}

      {/* 5. 底部单页评论单汇总条 */}
      {annotations.length > 0 && (
        <div
          data-testid="web-preview-comments-summary"
          className="shrink-0 border-t border-accent/30 bg-accent-subtle/40 px-2.5 py-2 space-y-1.5 min-w-0 max-w-full"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0 max-w-full">
            <button
              ref={summaryToggleRef}
              type="button"
              aria-expanded={summaryExpanded ? 'true' : 'false'}
              onClick={() => setSummaryExpanded((v) => !v)}
              className="inline-flex items-center gap-1 text-[0.75rem] font-medium font-body text-ink hover:text-accent shrink-0 whitespace-nowrap"
            >
              {summaryExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>评论单 ({annotations.length}/{MAX_COMMENTS_PER_PAGE} · 共 {annotations.length} 条)</span>
            </button>
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void handleClearAllAnnotations()}
                className="px-1.5 py-0.5 rounded text-[0.75rem] font-body text-ink-muted hover:text-error hover:bg-error/10 transition-colors shrink-0 whitespace-nowrap"
              >
                清空
              </button>
              <button
                type="button"
                onClick={handlePackFillAll}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[0.75rem] font-body bg-accent text-on-accent hover:bg-accent/90 transition-colors shrink-0 whitespace-nowrap"
              >
                <Send size={11} />
                <span>打包填入输入框</span>
              </button>
            </div>
          </div>

          {summaryExpanded && (
            <div className="max-h-32 overflow-y-auto space-y-1 min-w-0 max-w-full">
              {annotations.map((item, idx) => (
                <div
                  key={item.id}
                  className="flex items-start gap-1.5 rounded border border-canvas-deep bg-canvas px-2 py-1 min-w-0 max-w-full"
                >
                  <button
                    type="button"
                    data-preview-comment-item={item.id}
                    onClick={() => openEditFromList(item)}
                    className="flex-1 min-w-0 text-left space-y-0.5 hover:text-accent transition-colors"
                  >
                    <div className="flex flex-wrap items-center gap-1 min-w-0">
                      <span className="text-[0.6875rem] font-mono px-1 rounded bg-accent-subtle text-accent shrink-0">
                        #{idx + 1}
                      </span>
                      <span className="text-[0.6875rem] font-mono text-ink-muted truncate max-w-full">
                        {item.element?.selector || item.element?.tagName}
                      </span>
                      {item.fromPreviousPage && (
                        <span className="text-[0.6875rem] font-body px-1 rounded bg-warning/15 text-warning shrink-0">
                          来自先前页面 {item.pagePath}
                        </span>
                      )}
                    </div>
                    <div className="text-[0.75rem] font-body text-ink truncate">
                      {item.comment}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteFromList(item.id)}
                    aria-label={`删除评论 #${idx + 1}`}
                    className="p-0.5 text-ink-faint hover:text-error shrink-0"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default WebPreviewPanel;
