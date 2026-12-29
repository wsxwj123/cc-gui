// r331b: 右侧独立「工作浏览器」控制台面板（双模式：专属隔离工作浏览器 + 一键授权接管本机已登录 Chrome/Edge + 1A 统一评论交互）。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bot,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  Globe,
  Loader2,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Shield,
  ShieldCheck,
  Square,
  Target,
  Trash2,
  X,
} from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { focusedComposerKey } from '../utils/steerQueue.js';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { BrowserImportModal } from './BrowserImportModal.jsx';
import { validatePreviewUrl } from '../../../server/utils/web-preview-guard.js';
import { getBrowserDynamicProtectedPorts } from '../utils/webPreviewStorage.js';
import {
  clearMatchingPendingBrowserOpen,
  isValidHttpWebUrl,
  markBrowserOpenHandled,
  readPendingBrowserOpen,
} from '../utils/chatLinks.js';
import {
  mbActivateTab,
  mbAddAnnotation,
  mbBackTab,
  mbCancelDownload,
  mbCaptureAnnotation,
  mbClearAnnotations,
  mbClose,
  mbCloseTab,
  mbDeleteAnnotation,
  mbDeleteImported,
  mbFetchScreenshotObjectUrl,
  mbFocus,
  mbFormatAnnotations,
  mbForwardTab,
  mbGetAnnotations,
  mbGetImported,
  mbGetProgress,
  mbGetSettings,
  mbGetStatus,
  mbGetTabs,
  mbHandoff,
  mbLaunch,
  mbNavigate,
  mbNewTab,
  mbPatchAnnotation,
  mbPostSettings,
  mbReloadTab,
  mbSetAnnotationMode,
  mbSetTakeoverGrant,
  mbStartDownload,
  normalizeAddressBarUrl,
  subscribeFetchSse,
} from '../utils/managedBrowserApi.js';

const PROFILE_ID = 'default';

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KiB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MiB`;
}

/** 回填至主区对话输入框（绝不自动发送）；仅匹配正式主区聊天框，绝不误匹配其他面板的 textarea。 */
function dispatchComposerFillVerified(text) {
  if (!text || typeof window === 'undefined' || typeof document === 'undefined') return false;
  const chatInputEl = document.querySelector('[data-cgui="composer-input"], [data-cgui="home-input"]');
  if (!chatInputEl) return false;
  const targetKey = focusedComposerKey(useStore.getState());
  window.dispatchEvent(new CustomEvent('cgui:composer-fill', {
    detail: { text, append: true, targetKey },
  }));
  return true;
}

export function WorkBrowserPanel() {
  const [viewMode, setViewMode] = useState('isolated'); // 'isolated' | 'existing'
  const [status, setStatus] = useState(null);
  const [settings, setSettings] = useState(null);
  const [tabs, setTabs] = useState([]);
  const [activeTabId, setActiveTabId] = useState(null);
  const [addressInput, setAddressInput] = useState('');
  const [imported, setImported] = useState({ topSites: [], extensions: [] });
  const [annotations, setAnnotations] = useState({
    tabId: null,
    modeActive: false,
    staleUrl: false,
    count: 0,
    bytes: 0,
    maxItems: 20,
    maxBytes: 32768,
    items: [],
  });
  const [progress, setProgress] = useState(null);
  const [shotUrl, setShotUrl] = useState('');
  const [loadingShot, setLoadingShot] = useState(false);

  const [busyAction, setBusyAction] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [infoMsg, setInfoMsg] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  // 侧栏安全评论输入与行内编辑（严禁在常规视图渲染 <textarea>）
  const [sidebarCommentOpen, setSidebarCommentOpen] = useState(false);
  const [sidebarCommentText, setSidebarCommentText] = useState('');
  const [pendingCapture, setPendingCapture] = useState(null);
  const [editingAnnId, setEditingAnnId] = useState(null);
  const [editingAnnText, setEditingAnnText] = useState('');

  const shotUrlRef = useRef('');
  const mountedRef = useRef(true);
  const activeTabIdRef = useRef(null);
  activeTabIdRef.current = activeTabId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (shotUrlRef.current) {
        URL.revokeObjectURL(shotUrlRef.current);
        shotUrlRef.current = '';
      }
    };
  }, []);

  const flashInfo = useCallback((msg) => {
    setInfoMsg(msg);
    setErrorMsg('');
  }, []);

  const refreshAnnotations = useCallback(async (tabId) => {
    try {
      const data = await mbGetAnnotations(tabId || undefined, PROFILE_ID);
      if (mountedRef.current && data) {
        setAnnotations(data);
      }
    } catch {
      if (mountedRef.current) {
        setAnnotations((prev) => ({ ...prev, count: 0, bytes: 0, items: [], modeActive: false, staleUrl: false }));
      }
    }
  }, []);

  const refreshScreenshot = useCallback(async (tabId) => {
    if (!mountedRef.current) return;
    setLoadingShot(true);
    try {
      const nextUrl = await mbFetchScreenshotObjectUrl({ profileId: PROFILE_ID, tabId, maxWidth: 640 });
      if (!mountedRef.current) {
        URL.revokeObjectURL(nextUrl);
        return;
      }
      if (shotUrlRef.current) URL.revokeObjectURL(shotUrlRef.current);
      shotUrlRef.current = nextUrl;
      setShotUrl(nextUrl);
    } catch {
      // 截图按需失败不阻塞主控制台
    } finally {
      if (mountedRef.current) setLoadingShot(false);
    }
  }, []);

  const refreshAll = useCallback(async ({ withScreenshot = false } = {}) => {
    try {
      const [st, cfg, imp] = await Promise.all([
        mbGetStatus(PROFILE_ID),
        mbGetSettings(),
        mbGetImported(PROFILE_ID).catch(() => ({ topSites: [], extensions: [] })),
      ]);
      if (!mountedRef.current) return;
      setStatus(st);
      setSettings(cfg);
      setImported({
        topSites: Array.isArray(imp?.topSites) ? imp.topSites : [],
        extensions: Array.isArray(imp?.extensions) ? imp.extensions : [],
      });

      if (st?.instance?.running) {
        const tRes = await mbGetTabs(PROFILE_ID);
        if (!mountedRef.current) return;
        const list = Array.isArray(tRes?.tabs) ? tRes.tabs : [];
        setTabs(list);
        const cur = list.find((t) => t.active) || list[0] || null;
        const nextTabId = cur?.tabId || null;
        setActiveTabId(nextTabId);
        if (cur?.url) setAddressInput(cur.url);
        if (nextTabId) {
          await refreshAnnotations(nextTabId);
          if (withScreenshot) void refreshScreenshot(nextTabId);
        }
      } else {
        setTabs([]);
        setActiveTabId(null);
        setAnnotations((prev) => ({ ...prev, tabId: null, count: 0, bytes: 0, items: [], modeActive: false, staleUrl: false }));
        if (shotUrlRef.current) {
          URL.revokeObjectURL(shotUrlRef.current);
          shotUrlRef.current = '';
          setShotUrl('');
        }
      }

      if (st?.managedRuntime?.state && st.managedRuntime.state !== 'idle') {
        const p = await mbGetProgress().catch(() => null);
        if (mountedRef.current && p) setProgress(p);
      }
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '读取工作浏览器状态失败');
    }
  }, [refreshAnnotations, refreshScreenshot]);

  useEffect(() => {
    void refreshAll({ withScreenshot: true });
  }, [refreshAll]);

  // 订阅运行态评论单实时 SSE 事件（强制带管理凭证头）
  const isRunning = Boolean(status?.instance?.running);
  useEffect(() => {
    if (!isRunning) return undefined;
    const ac = new AbortController();
    void subscribeFetchSse(`/api/managed-browser/annotations/events?profileId=${encodeURIComponent(PROFILE_ID)}`, {
      signal: ac.signal,
      onEvent: (evt) => {
        if (!mountedRef.current || !evt?.json) return;
        if (evt.event === 'annotations_changed') {
          const d = evt.json;
          if (!activeTabIdRef.current || d.tabId === activeTabIdRef.current) {
            setAnnotations((prev) => ({
              ...prev,
              tabId: d.tabId,
              modeActive: Boolean(d.modeActive),
              staleUrl: Boolean(d.staleUrl),
              count: Number(d.count) || 0,
              bytes: Number(d.bytes) || 0,
              items: Array.isArray(d.items) ? d.items : [],
            }));
          }
        } else if (evt.event === 'annotation_fill_single') {
          const txt = evt.json.promptText;
          if (txt && dispatchComposerFillVerified(txt)) {
            flashInfo('已将该条页面评论填入对话输入框（不会自动发送）');
          }
        } else if (evt.event === 'annotation_open_sidebar') {
          const cap = evt.json.capture;
          if (cap) setPendingCapture(cap);
          setSidebarCommentOpen(true);
          flashInfo('已转入安全侧栏输入评论（内容不经网页隔离世界）');
        }
      },
    });
    return () => ac.abort();
  }, [isRunning, flashInfo]);

  // 订阅受管 Chromium 下载进度流
  const dlState = progress?.state || status?.managedRuntime?.state || 'idle';
  const dlActive = ['resolving', 'downloading', 'verifying', 'extracting', 'activating', 'cancelling'].includes(dlState);
  useEffect(() => {
    if (!dlActive) return undefined;
    const ac = new AbortController();
    void subscribeFetchSse('/api/managed-browser/runtime/progress', {
      signal: ac.signal,
      onEvent: (evt) => {
        if (!mountedRef.current || evt.event !== 'progress' || !evt.json) return;
        setProgress(evt.json);
        if (evt.json.state === 'ready' || evt.json.state === 'error' || evt.json.state === 'idle') {
          void refreshAll();
        }
      },
    });
    return () => ac.abort();
  }, [dlActive, refreshAll]);

  // ── 动作处理 ──────────────────────────────────────────────────────────────

  const handleStartDownload = async (source = 'auto') => {
    setBusyAction('download');
    setErrorMsg('');
    try {
      const res = await mbStartDownload(source);
      setProgress(res);
      flashInfo('已启动免 VPN 受管 Chromium 下载');
    } catch (err) {
      setErrorMsg(err?.message || '启动下载失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleCancelDownload = async () => {
    setBusyAction('cancel-dl');
    try {
      const res = await mbCancelDownload();
      setProgress((prev) => (prev ? { ...prev, state: res.state, phase: res.state } : null));
      await refreshAll();
    } catch (err) {
      setErrorMsg(err?.message || '取消下载失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleLaunch = async (initialUrl) => {
    setBusyAction('launch');
    setErrorMsg('');
    try {
      await mbLaunch({ profileId: PROFILE_ID, ...(initialUrl ? { url: initialUrl } : {}) });
      await refreshAll({ withScreenshot: true });
      flashInfo('专属工作浏览器已启动');
    } catch (err) {
      setErrorMsg(err?.message || '启动专属工作浏览器失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleCloseBrowser = async () => {
    setBusyAction('close');
    setErrorMsg('');
    try {
      await mbClose(PROFILE_ID);
      await refreshAll();
      flashInfo('专属工作浏览器已关闭');
    } catch (err) {
      setErrorMsg(err?.message || '关闭失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleFocusBrowser = async () => {
    setErrorMsg('');
    try {
      const res = await mbFocus(PROFILE_ID);
      if (res?.focused) flashInfo('已将专属工作浏览器窗口置于前台');
      else flashInfo('未能切至前台（窗口可能位于其他桌面空间或受系统前台限制）');
    } catch (err) {
      setErrorMsg(err?.message || '聚焦窗口失败');
    }
  };

  const confirmNavigationIfAnnotationsPending = useCallback(async () => {
    if (!annotations.items || annotations.items.length === 0) return true;
    return confirmDialog(
      `当前标签页有 ${annotations.items.length} 条尚未填入输入框的评论单，继续导航将保留评论并标记为页面已变更。是否继续导航？`,
      { confirmText: '继续导航', cancelText: '取消', testId: 'mb-nav-pending-ann-confirm' },
    );
  }, [annotations.items]);

  const navSeqRef = useRef(0);
  const statusRef = useRef(status);
  statusRef.current = status;

  const navigateExternalUrl = useCallback(async (rawUrl) => {
    const normalized = normalizeAddressBarUrl(rawUrl);
    if (!normalized) return;
    setAddressInput(normalized);
    if (!statusRef.current?.instance?.running) return;
    const seq = ++navSeqRef.current;
    setBusyAction('navigate');
    setErrorMsg('');
    try {
      await mbNavigate(normalized, activeTabIdRef.current, PROFILE_ID);
      if (seq === navSeqRef.current) {
        await refreshAll({ withScreenshot: true });
      }
    } catch (err) {
      if (seq === navSeqRef.current && err?.code !== 'MB_CAPTURE_CANCELLED') {
        setErrorMsg(err?.message || '页面导航失败');
      }
    } finally {
      if (seq === navSeqRef.current) {
        setBusyAction('');
      }
    }
  }, [refreshAll]);

  // r339: 响应公开事件 cgui:open-in-browser 与 15s TTL 暂存槽（仅消费非本地回环 URL，回环只读不删槽）
  useEffect(() => {
    const isOwnExternalUrl = (rawUrl) => {
      if (!isValidHttpWebUrl(rawUrl)) return false;
      const verdict = validatePreviewUrl(rawUrl.trim(), { dynamicProtectedPorts: getBrowserDynamicProtectedPorts() });
      return !verdict.ok;
    };

    const onOpenInBrowser = (ev) => {
      const detail = ev?.detail;
      const url = typeof detail?.url === 'string' ? detail.url.trim() : '';
      if (!isOwnExternalUrl(url)) return;
      markBrowserOpenHandled(ev);
      clearMatchingPendingBrowserOpen({ nonce: detail?.nonce || '', url });
      void navigateExternalUrl(url);
    };

    window.addEventListener('cgui:open-in-browser', onOpenInBrowser);
    const pending = readPendingBrowserOpen();
    if (pending && isOwnExternalUrl(pending.url)) {
      const url = pending.url.trim();
      clearMatchingPendingBrowserOpen({ nonce: pending.nonce || '', url });
      void navigateExternalUrl(url);
    }
    return () => window.removeEventListener('cgui:open-in-browser', onOpenInBrowser);
  }, [navigateExternalUrl]);

  const submitAddressNavigation = useCallback(async () => {
    const normalized = normalizeAddressBarUrl(addressInput);
    if (!normalized) return;
    if (!(await confirmNavigationIfAnnotationsPending())) return;
    const seq = ++navSeqRef.current;
    setAddressInput(normalized);
    setBusyAction('navigate');
    setErrorMsg('');
    try {
      await mbNavigate(normalized, activeTabId, PROFILE_ID);
      if (seq === navSeqRef.current) {
        await refreshAll({ withScreenshot: true });
      }
    } catch (err) {
      // 已被更新的导航请求替代时忽略旧报错，避免覆盖最新页状态
      if (seq === navSeqRef.current && err?.code !== 'MB_CAPTURE_CANCELLED') {
        setErrorMsg(err?.message || '页面导航失败');
      }
    } finally {
      if (seq === navSeqRef.current) {
        setBusyAction('');
      }
    }
  }, [addressInput, activeTabId, confirmNavigationIfAnnotationsPending, refreshAll]);

  const handleTabNavAction = async (fn) => {
    if (!(await confirmNavigationIfAnnotationsPending())) return;
    setErrorMsg('');
    try {
      await fn();
      await refreshAll({ withScreenshot: true });
    } catch (err) {
      setErrorMsg(err?.message || '操作失败');
    }
  };

  const handleNewTab = async () => {
    setErrorMsg('');
    try {
      await mbNewTab('about:blank', PROFILE_ID);
      await refreshAll({ withScreenshot: true });
    } catch (err) {
      setErrorMsg(err?.message || '新建标签页失败');
    }
  };

  const handleSwitchTab = async (tabId) => {
    setErrorMsg('');
    try {
      await mbActivateTab(tabId, PROFILE_ID);
      setActiveTabId(tabId);
      const found = tabs.find((t) => t.tabId === tabId);
      if (found?.url) setAddressInput(found.url);
      await refreshAnnotations(tabId);
      void refreshScreenshot(tabId);
    } catch (err) {
      setErrorMsg(err?.message || '切换标签页失败');
    }
  };

  const handleCloseTab = async (tabId) => {
    setErrorMsg('');
    try {
      await mbCloseTab(tabId, PROFILE_ID);
      await refreshAll({ withScreenshot: true });
    } catch (err) {
      setErrorMsg(err?.message || '关闭标签页失败');
    }
  };

  // ── 设置（macOS 钥匙串切换二次确认警告 + AI 桥接开关）───────────────────────

  const handleKeychainModeChange = async (nextMode) => {
    if (!settings || nextMode === settings.keychainMode) return;
    if (status?.platform === 'darwin') {
      const ok = await confirmDialog(
        '切换登录态存储模式后，重启后该档案已有登录态将失效，需重新登录。确认切换吗？',
        { danger: true, confirmText: '确认切换', cancelText: '取消', testId: 'mb-keychain-switch-confirm' },
      );
      if (!ok) return;
    }
    setErrorMsg('');
    try {
      const updated = await mbPostSettings({ keychainMode: nextMode });
      setSettings((prev) => ({ ...(prev || {}), ...updated }));
      flashInfo(updated.restartRequired ? '登录态存储策略已更新，请重启工作浏览器使新模式生效' : '登录态存储策略已更新');
    } catch (err) {
      setErrorMsg(err?.message || '保存设置失败');
    }
  };

  const handleToggleAiBridge = async () => {
    if (!settings) return;
    setErrorMsg('');
    try {
      const updated = await mbPostSettings({ aiBridgeEnabled: !settings.aiBridgeEnabled });
      setSettings((prev) => ({ ...(prev || {}), ...updated }));
      await refreshAll();
      flashInfo(updated.aiBridgeEnabled ? '已开启独立受控 AI 桥接' : '已关闭独立受控 AI 桥接');
    } catch (err) {
      setErrorMsg(err?.message || '切换 AI 桥接失败');
    }
  };

  // ── 1A 统一评论交互操作 ───────────────────────────────────────────────────

  const handleToggleAnnotationMode = async () => {
    setErrorMsg('');
    try {
      const res = await mbSetAnnotationMode(!annotations.modeActive, activeTabId, PROFILE_ID);
      setAnnotations((prev) => ({ ...prev, modeActive: Boolean(res?.modeActive) }));
      flashInfo(res?.modeActive ? '已开启页内点选标注模式（悬停元素或划选文本点击 + 评论）' : '已退出标注模式，已有 # 标记保留');
    } catch (err) {
      setErrorMsg(err?.message || '切换标注模式失败');
    }
  };

  const handleCaptureSelection = async () => {
    setErrorMsg('');
    try {
      const res = await mbCaptureAnnotation('selection', activeTabId, PROFILE_ID);
      const cap = res?.capture;
      if (cap) {
        setPendingCapture({
          kind: cap.kind || 'selection',
          title: cap.title || '',
          url: cap.url || '',
          snippet: cap.snippet || '',
          selector: cap.selector || '',
          elementLabel: cap.elementLabel || '',
        });
        setSidebarCommentOpen(true);
        setSidebarCommentText('');
        flashInfo(`已采集划选片段：「${String(cap.snippet || '').slice(0, 40)}」，请补充评论`);
      }
    } catch (err) {
      setErrorMsg(err?.message || '采集划选文本失败');
    }
  };

  const submitSidebarComment = useCallback(async () => {
    const trimmed = sidebarCommentText.trim();
    if (!trimmed) return;
    const curTab = tabs.find((t) => t.tabId === activeTabId) || tabs[0];
    setErrorMsg('');
    try {
      await mbAddAnnotation({
        profileId: PROFILE_ID,
        tabId: activeTabId || undefined,
        kind: pendingCapture?.kind || 'selection',
        title: pendingCapture?.title || curTab?.title || '当前页面',
        url: pendingCapture?.url || curTab?.url || 'about:blank',
        snippet: pendingCapture?.snippet || curTab?.title || curTab?.url || '当前页面',
        ...(pendingCapture?.selector ? { selector: pendingCapture.selector } : {}),
        ...(pendingCapture?.elementLabel ? { elementLabel: pendingCapture.elementLabel } : {}),
        comment: trimmed,
      });
      setSidebarCommentText('');
      setPendingCapture(null);
      setSidebarCommentOpen(false);
      await refreshAnnotations(activeTabId);
    } catch (err) {
      setErrorMsg(err?.message || '新增评论失败');
    }
  }, [sidebarCommentText, pendingCapture, tabs, activeTabId, refreshAnnotations]);

  const submitEditAnnotation = useCallback(async () => {
    if (!editingAnnId || !editingAnnText.trim()) return;
    setErrorMsg('');
    try {
      await mbPatchAnnotation(editingAnnId, editingAnnText.trim(), activeTabId, PROFILE_ID);
      setEditingAnnId(null);
      setEditingAnnText('');
      await refreshAnnotations(activeTabId);
    } catch (err) {
      setErrorMsg(err?.message || '更新评论失败');
    }
  }, [editingAnnId, editingAnnText, activeTabId, refreshAnnotations]);

  const handleDeleteAnnotationItem = async (id) => {
    setErrorMsg('');
    try {
      await mbDeleteAnnotation(id, activeTabId, PROFILE_ID);
      await refreshAnnotations(activeTabId);
    } catch (err) {
      setErrorMsg(err?.message || '删除评论失败');
    }
  };

  const handleFillSingleAnnotation = async (item) => {
    setErrorMsg('');
    try {
      const formatted = await mbFormatAnnotations([item]);
      if (dispatchComposerFillVerified(formatted.promptText)) {
        flashInfo(`已将 #${item.number} 填入对话输入框（不会自动发送）`);
      } else {
        setErrorMsg('未找到可用的对话输入框，无法回填');
      }
    } catch (err) {
      setErrorMsg(err?.message || '格式化单条评论失败');
    }
  };

  const handlePackAnnotationsToComposer = useCallback(async () => {
    if (!annotations.items || annotations.items.length === 0) return;
    setBusyAction('pack');
    setErrorMsg('');
    try {
      const formatted = await mbFormatAnnotations(annotations.items);
      const filled = dispatchComposerFillVerified(formatted.promptText);
      if (!filled) {
        setErrorMsg('未找到可用的对话输入框，评论单已保留');
        return;
      }
      // 确认回填成功后自动清空评论单，失败则保留
      await mbClearAnnotations(activeTabId, PROFILE_ID);
      await refreshAnnotations(activeTabId);
      flashInfo(`已将 ${formatted.count} 条评论打包填入输入框（不会自动发送）`);
    } catch (err) {
      setErrorMsg(err?.message || '打包填入输入框失败，评论单已保留');
    } finally {
      setBusyAction('');
    }
  }, [annotations.items, activeTabId, refreshAnnotations, flashInfo]);

  const handleClearAllAnnotations = async () => {
    setErrorMsg('');
    try {
      await mbClearAnnotations(activeTabId, PROFILE_ID);
      await refreshAnnotations(activeTabId);
    } catch (err) {
      setErrorMsg(err?.message || '清空评论单失败');
    }
  };

  const handleIsolatedHandoff = async () => {
    setBusyAction('handoff');
    setErrorMsg('');
    try {
      const res = await mbHandoff({
        mode: 'isolated',
        profileId: PROFILE_ID,
        tabId: activeTabId || undefined,
      });
      if (dispatchComposerFillVerified(res.promptText)) {
        flashInfo('已将当前页面操作指引填入输入框（请确认后手动发送）');
      } else {
        setErrorMsg('未找到可用的对话输入框');
      }
    } catch (err) {
      setErrorMsg(err?.message || '生成页面交接指引失败');
    } finally {
      setBusyAction('');
    }
  };

  // ── 模式二：接管已登录本机浏览器 ──────────────────────────────────────────

  const handleGrantTakeover = async () => {
    const ok = await confirmDialog(
      '开启「接管已登录浏览器」授权后，AI 可经电脑操控访问你日常运行中的 Chrome / Edge 窗口与已登录会话。确定授予此权限吗？',
      { danger: true, confirmText: '确认开启', cancelText: '取消', testId: 'mb-takeover-grant-confirm' },
    );
    if (!ok) return;
    setBusyAction('takeover-grant');
    setErrorMsg('');
    try {
      await mbSetTakeoverGrant(true);
      await refreshAll();
      flashInfo('已授予接管本机已登录浏览器权限');
    } catch (err) {
      setErrorMsg(err?.message || '授予接管权限失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleRevokeTakeover = async () => {
    // 撤销权限立即生效，免二次确认
    setBusyAction('takeover-revoke');
    setErrorMsg('');
    try {
      await mbSetTakeoverGrant(false);
      await refreshAll();
      flashInfo('已撤销接管本机已登录浏览器权限');
    } catch (err) {
      setErrorMsg(err?.message || '撤销接管权限失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleExistingHandoff = async (pid) => {
    setBusyAction(`handoff-${pid}`);
    setErrorMsg('');
    try {
      const res = await mbHandoff({ mode: 'existing', pid });
      if (dispatchComposerFillVerified(res.promptText)) {
        flashInfo('已将接管指令填入对话输入框（请确认后手动发送）');
      } else {
        setErrorMsg('未找到可用的对话输入框');
      }
    } catch (err) {
      setErrorMsg(err?.message || '生成接管指令失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleClearImported = async (kind) => {
    setErrorMsg('');
    try {
      await mbDeleteImported(kind, PROFILE_ID);
      await refreshAll();
      flashInfo('已清理对应导入数据');
    } catch (err) {
      setErrorMsg(err?.message || '清理失败');
    }
  };

  // ── 渲染计算 ──────────────────────────────────────────────────────────────

  const kernel = status?.kernel;
  const takeover = status?.takeover;
  const dlPct = progress?.totalBytes > 0
    ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
    : 0;

  return (
    <div
      data-testid="managed-browser-panel"
      className="h-full min-w-0 flex flex-col overflow-hidden bg-canvas text-ink font-body text-xs"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && annotations.items.length > 0) {
          e.preventDefault();
          void handlePackAnnotationsToComposer();
        }
      }}
    >
      {/* 顶部双模式视图切换 */}
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-canvas-deep">
        <div role="tablist" aria-label="工作浏览器模式切换" className="flex items-center gap-1 min-w-0">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'isolated'}
            onClick={() => setViewMode('isolated')}
            className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors truncate ${
              viewMode === 'isolated'
                ? 'bg-accent text-on-accent'
                : 'text-ink-muted hover:text-ink hover:bg-canvas-warm'
            }`}
          >
            专属工作浏览器
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'existing'}
            onClick={() => setViewMode('existing')}
            className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors truncate ${
              viewMode === 'existing'
                ? 'bg-accent text-on-accent'
                : 'text-ink-muted hover:text-ink hover:bg-canvas-warm'
            }`}
          >
            接管已登录浏览器
          </button>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setImportOpen(true)}
            title="导入本机 Chrome/Edge 白名单资料"
            className="px-2 py-1 rounded-md text-[0.75rem] text-ink-soft hover:text-ink hover:bg-canvas-warm transition-colors inline-flex items-center gap-1"
          >
            <Download size={13} />
            <span>导入资料</span>
          </button>
          <button
            type="button"
            onClick={() => setSettingsOpen((v) => !v)}
            aria-expanded={settingsOpen}
            title="工作浏览器设置（钥匙串与 AI 桥接）"
            className={`p-1.5 rounded-md transition-colors ${
              settingsOpen ? 'bg-canvas-warm text-ink' : 'text-ink-muted hover:text-ink hover:bg-canvas-warm'
            }`}
            aria-label="设置"
          >
            <Settings size={14} />
          </button>
        </div>
      </div>

      {/* 可折叠设置抽屉 */}
      {settingsOpen && settings && (
        <div className="shrink-0 px-3 py-2.5 border-b border-canvas-deep bg-canvas-warm/50 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="font-medium text-ink">独立受控 AI 桥接</div>
              <div className="text-[0.6875rem] text-ink-muted">允许当前会话 AI 通过封闭工具操作专属浏览器</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(settings.aiBridgeEnabled)}
              onClick={handleToggleAiBridge}
              className={`px-2.5 py-1 rounded-md text-[0.6875rem] font-medium transition-colors ${
                settings.aiBridgeEnabled ? 'bg-accent text-on-accent' : 'bg-canvas border border-canvas-deep text-ink-muted'
              }`}
            >
              {settings.aiBridgeEnabled ? '已开启' : '已关闭'}
            </button>
          </div>

          <div className="space-y-1">
            <div className="font-medium text-ink">登录态存储策略</div>
            <div className="flex items-center gap-1.5 flex-wrap">
              {settings.supportedModes?.includes('mock') && (
                <button
                  type="button"
                  role="radio"
                  aria-checked={settings.keychainMode === 'mock'}
                  onClick={() => handleKeychainModeChange('mock')}
                  className={`px-2.5 py-1 rounded-md text-[0.6875rem] border transition-colors ${
                    settings.keychainMode === 'mock'
                      ? 'border-accent bg-accent/10 text-ink font-medium'
                      : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink'
                  }`}
                >
                  模拟钥匙串（免弹窗）
                </button>
              )}
              <button
                type="button"
                role="radio"
                aria-checked={settings.keychainMode === 'system'}
                onClick={() => handleKeychainModeChange('system')}
                className={`px-2.5 py-1 rounded-md text-[0.6875rem] border transition-colors ${
                  settings.keychainMode === 'system'
                    ? 'border-accent bg-accent/10 text-ink font-medium'
                    : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink'
                }`}
              >
                系统钥匙串
              </button>
            </div>
            {settings.restartRequired && (
              <div className="text-[0.6875rem] text-amber-600">
                策略已变更，重启专属工作浏览器后生效。
              </div>
            )}
          </div>
        </div>
      )}

      {/* 全局提示与错误条 */}
      {(errorMsg || infoMsg) && (
        <div className="shrink-0 px-3 pt-2">
          {errorMsg && (
            <div className="rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-[0.75rem] text-red-600 flex items-center justify-between gap-2">
              <span className="min-w-0 break-words">{errorMsg}</span>
              <button type="button" onClick={() => setErrorMsg('')} className="shrink-0 p-0.5"><X size={12} /></button>
            </div>
          )}
          {!errorMsg && infoMsg && (
            <div className="rounded-md border border-canvas-deep bg-canvas-warm/70 px-2.5 py-1.5 text-[0.75rem] text-ink-soft flex items-center justify-between gap-2">
              <span className="min-w-0 break-words">{infoMsg}</span>
              <button type="button" onClick={() => setInfoMsg('')} className="shrink-0 p-0.5"><X size={12} /></button>
            </div>
          )}
        </div>
      )}

      {/* 主体内容区 */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-3">
        {viewMode === 'isolated' ? (
          <>
            {/* 内核状态卡 */}
            <div className="rounded-lg border border-canvas-deep bg-canvas-warm/40 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Globe size={15} className="text-accent shrink-0" />
                  <div className="min-w-0">
                    <div className="font-medium text-ink truncate">
                      {kernel?.available ? `${kernel.displayName} ${kernel.version || ''}`.trim() : '尚未检测到可用浏览器内核'}
                    </div>
                    <div className="text-[0.6875rem] text-ink-muted flex items-center gap-1.5">
                      {kernel?.verified ? (
                        <span className="inline-flex items-center gap-1 text-emerald-600">
                          <ShieldCheck size={12} /> 系统权威验签通过
                        </span>
                      ) : (
                        <span>需安装 Chrome / Edge 或下载独立受管内核</span>
                      )}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => refreshAll({ withScreenshot: isRunning })}
                  className="p-1 rounded text-ink-muted hover:text-ink hover:bg-canvas-warm"
                  title="刷新状态"
                >
                  <RefreshCw size={13} />
                </button>
              </div>

              {/* 无可用内核：免 VPN 下载 + 手动安装指引 */}
              {kernel && !kernel.available && (
                <div className="space-y-2 pt-1 border-t border-canvas-deep/70">
                  <div className="text-[0.75rem] text-ink-soft leading-relaxed">
                    本机未检测到已验签的 Google Chrome 或 Microsoft Edge。可一键经免 VPN 镜像下载独立受管 Chromium，或自行手动安装 Chrome / Edge 后刷新。
                  </div>
                  {dlActive ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-[0.6875rem] text-ink-soft">
                        <span>阶段：{progress?.phase || dlState}（源：{progress?.source || 'npmmirror'}）</span>
                        <span>{dlPct}%</span>
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-canvas-deep overflow-hidden">
                        <div className="h-full bg-accent transition-all" style={{ width: `${dlPct}%` }} />
                      </div>
                      <div className="flex items-center justify-between text-[0.6875rem] text-ink-muted">
                        <span>{formatBytes(progress?.downloadedBytes)} / {formatBytes(progress?.totalBytes)}</span>
                        <button
                          type="button"
                          onClick={handleCancelDownload}
                          disabled={busyAction === 'cancel-dl'}
                          className="text-red-600 hover:underline"
                        >
                          取消下载
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        onClick={() => handleStartDownload('auto')}
                        disabled={busyAction === 'download'}
                        className="px-3 py-1.5 rounded-md bg-accent text-on-accent hover:bg-accent/90 font-medium inline-flex items-center gap-1.5"
                      >
                        {busyAction === 'download' ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                        <span>免 VPN 下载独立 Chromium</span>
                      </button>
                      <span className="text-[0.6875rem] text-ink-muted">手动安装：Google Chrome / Microsoft Edge</span>
                    </div>
                  )}
                  {progress?.error && (
                    <div className="text-[0.6875rem] text-red-600">{progress.error.message}</div>
                  )}
                </div>
              )}

              {/* 有可用内核：启动 / 聚焦 / 关闭 / AI 交接 */}
              {kernel?.available && !isRunning && (
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => handleLaunch()}
                    disabled={busyAction === 'launch'}
                    data-testid="mb-launch-btn"
                    className="px-3 py-1.5 rounded-md bg-accent text-on-accent hover:bg-accent/90 font-medium inline-flex items-center gap-1.5"
                  >
                    {busyAction === 'launch' ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
                    <span>启动工作浏览器</span>
                  </button>
                </div>
              )}

              {kernel?.available && isRunning && (
                <div className="flex items-center gap-1.5 flex-wrap pt-1">
                  <button
                    type="button"
                    onClick={handleFocusBrowser}
                    className="px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink inline-flex items-center gap-1"
                  >
                    <ExternalLink size={12} />
                    <span>聚焦窗口</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleIsolatedHandoff}
                    disabled={busyAction === 'handoff'}
                    data-testid="mb-handoff-isolated-btn"
                    className="px-2.5 py-1 rounded-md bg-accent text-on-accent hover:bg-accent/90 font-medium inline-flex items-center gap-1"
                  >
                    <Bot size={12} />
                    <span>让 AI 操作此页面</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleCloseBrowser}
                    disabled={busyAction === 'close'}
                    data-testid="mb-close-btn"
                    className="px-2.5 py-1 rounded-md border border-red-500/40 text-red-600 hover:bg-red-500/10 inline-flex items-center gap-1 ml-auto"
                  >
                    <Square size={11} />
                    <span>关闭浏览器</span>
                  </button>
                </div>
              )}
            </div>

            {/* 运行态：导航地址栏 + 标签页 + 节流缩略图 + 1A 评论交互 */}
            {isRunning && (
              <>
                <div className="space-y-2">
                  <div className="flex items-center gap-1 min-w-0">
                    <button
                      type="button"
                      onClick={() => handleTabNavAction(() => mbBackTab(activeTabId, PROFILE_ID))}
                      title="后退"
                      aria-label="后退"
                      className="p-1.5 rounded border border-canvas-deep hover:bg-canvas-warm shrink-0"
                    >
                      <ArrowLeft size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleTabNavAction(() => mbForwardTab(activeTabId, PROFILE_ID))}
                      title="前进"
                      aria-label="前进"
                      className="p-1.5 rounded border border-canvas-deep hover:bg-canvas-warm shrink-0"
                    >
                      <ArrowRight size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleTabNavAction(() => mbReloadTab(activeTabId, PROFILE_ID))}
                      title="刷新"
                      aria-label="刷新页面"
                      className="p-1.5 rounded border border-canvas-deep hover:bg-canvas-warm shrink-0"
                    >
                      <RefreshCw size={13} />
                    </button>
                    <input
                      type="url"
                      value={addressInput}
                      onChange={(e) => setAddressInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (isImeReactKeydown(e)) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void submitAddressNavigation();
                        }
                      }}
                      data-testid="mb-address-input"
                      aria-label="网页地址栏"
                      placeholder="输入网址（支持裸域自动补 https://）"
                      className="flex-1 min-w-0 px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas text-ink text-xs focus:outline-none focus:border-accent"
                    />
                  </div>

                  {/* 标签页列表 */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[0.6875rem] text-ink-muted">
                      <span>标签页 ({tabs.length})</span>
                      <button
                        type="button"
                        onClick={handleNewTab}
                        className="inline-flex items-center gap-0.5 text-accent hover:underline"
                      >
                        <Plus size={12} /> 新建标签
                      </button>
                    </div>
                    <div className="space-y-1">
                      {tabs.map((tab) => {
                        const isAct = tab.tabId === activeTabId;
                        return (
                          <div
                            key={tab.tabId}
                            className={`flex items-center gap-1.5 px-2 py-1.5 rounded-md border transition-colors ${
                              isAct ? 'border-accent bg-accent/10' : 'border-canvas-deep bg-canvas hover:bg-canvas-warm/60'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => handleSwitchTab(tab.tabId)}
                              className="flex-1 min-w-0 text-left"
                            >
                              <div className="font-medium text-ink truncate">{tab.title || '新标签页'}</div>
                              <div className="text-[0.6875rem] text-ink-muted truncate">{tab.url}</div>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleCloseTab(tab.tabId)}
                              aria-label="关闭标签页"
                              className="p-1 rounded text-ink-muted hover:text-red-600 shrink-0"
                            >
                              <X size={12} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* 节流缩略图预览（严禁 URL 查询参数带 token，仅 blob: 地址） */}
                  <div className="rounded-lg border border-canvas-deep bg-canvas-warm/30 overflow-hidden">
                    <div className="flex items-center justify-between px-2.5 py-1.5 border-b border-canvas-deep text-[0.6875rem] text-ink-muted">
                      <span className="inline-flex items-center gap-1"><Eye size={12} /> 页面缩略图（3s 节流）</span>
                      <button
                        type="button"
                        onClick={() => refreshScreenshot(activeTabId)}
                        disabled={loadingShot}
                        className="text-accent hover:underline inline-flex items-center gap-1"
                      >
                        {loadingShot && <Loader2 size={11} className="animate-spin" />}
                        刷新预览
                      </button>
                    </div>
                    {shotUrl ? (
                      <img
                        src={shotUrl}
                        alt="工作浏览器当前页面缩略图"
                        className="w-full max-h-[180px] object-contain bg-canvas-warm/60 block"
                      />
                    ) : (
                      <div className="py-5 text-center text-[0.6875rem] text-ink-muted">
                        点击「刷新预览」获取当前标签页缩略图
                      </div>
                    )}
                  </div>
                </div>

                {/* 1A 统一评论交互区 */}
                <div className="rounded-lg border border-canvas-deep bg-canvas-warm/30 p-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1.5 font-medium text-ink">
                      <MessageSquare size={13} className="text-accent" />
                      <span>页面评论单（1A）</span>
                    </div>
                    <div className="flex items-center gap-1 flex-wrap">
                      <button
                        type="button"
                        onClick={handleToggleAnnotationMode}
                        className={`px-2 py-1 rounded text-[0.6875rem] border transition-colors inline-flex items-center gap-1 ${
                          annotations.modeActive
                            ? 'border-accent bg-accent text-on-accent'
                            : 'border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft'
                        }`}
                      >
                        <Target size={11} />
                        <span>{annotations.modeActive ? '退出标注模式' : '开启点选标注'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleCaptureSelection}
                        className="px-2 py-1 rounded text-[0.6875rem] border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft"
                      >
                        采集划选
                      </button>
                      <button
                        type="button"
                        onClick={() => setSidebarCommentOpen((v) => !v)}
                        className="px-2 py-1 rounded text-[0.6875rem] border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft"
                      >
                        转侧栏安全输入
                      </button>
                    </div>
                  </div>

                  {sidebarCommentOpen && (
                    <div className="space-y-1">
                      {pendingCapture?.snippet && (
                        <div className="flex items-center justify-between gap-1.5 rounded border border-canvas-deep bg-canvas-warm/70 px-2 py-1 text-[0.6875rem] text-ink-soft">
                          <span className="truncate">已采集摘录：{pendingCapture.snippet}</span>
                          <button
                            type="button"
                            onClick={() => setPendingCapture(null)}
                            aria-label="清除采集摘录"
                            className="shrink-0 text-ink-muted hover:text-ink"
                          >
                            <X size={11} />
                          </button>
                        </div>
                      )}
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={sidebarCommentText}
                          onChange={(e) => setSidebarCommentText(e.target.value)}
                          onKeyDown={(e) => {
                            if (isImeReactKeydown(e)) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void submitSidebarComment();
                            } else if (e.key === 'Escape') {
                              setSidebarCommentOpen(false);
                            }
                          }}
                          data-testid="mb-sidebar-comment-input"
                          placeholder="在安全侧栏输入评论意见（Enter 加入评论单）"
                          className="flex-1 min-w-0 px-2 py-1 rounded border border-canvas-deep bg-canvas text-ink text-xs focus:outline-none focus:border-accent"
                        />
                        <button
                          type="button"
                          onClick={submitSidebarComment}
                          className="px-2.5 py-1 rounded bg-accent text-on-accent text-[0.6875rem] shrink-0"
                        >
                          加入
                        </button>
                      </div>
                    </div>
                  )}

                  {annotations.staleUrl && (
                    <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[0.6875rem] text-ink-soft flex items-center gap-1">
                      <AlertTriangle size={12} className="text-amber-600 shrink-0" />
                      <span>页面地址已变更，当前保留原页面评论单，可继续打包或清空。</span>
                    </div>
                  )}

                  {annotations.items.length === 0 ? (
                    <div className="text-[0.6875rem] text-ink-muted py-1">
                      暂无页面评论。开启点选标注在网页内悬停元素点击 +，或点击「转侧栏安全输入」添加评论。
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {annotations.items.map((item) => (
                        <div key={item.id} className="rounded border border-canvas-deep bg-canvas p-2 space-y-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="inline-flex items-center gap-1 font-medium text-ink min-w-0 truncate">
                              <span className="px-1.5 py-0.5 rounded bg-accent/15 text-accent text-[0.625rem] font-mono">#{item.number}</span>
                              <span className="truncate">{item.elementLabel || item.title || '划选片段'}</span>
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleFillSingleAnnotation(item)}
                                className="text-[0.6875rem] text-accent hover:underline"
                                title="单条直接填入对话输入框"
                              >
                                直接填入
                              </button>
                              <button
                                type="button"
                                onClick={() => { setEditingAnnId(item.id); setEditingAnnText(item.comment); }}
                                className="p-0.5 text-ink-muted hover:text-ink"
                                aria-label="编辑评论"
                              >
                                <Pencil size={11} />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteAnnotationItem(item.id)}
                                className="p-0.5 text-ink-muted hover:text-red-600"
                                aria-label="删除评论"
                              >
                                <Trash2 size={11} />
                              </button>
                            </div>
                          </div>
                          {item.snippet && (
                            <div className="text-[0.6875rem] text-ink-muted truncate bg-canvas-warm/60 px-1.5 py-0.5 rounded">
                              {item.snippet}
                            </div>
                          )}
                          {editingAnnId === item.id ? (
                            <div className="flex items-center gap-1 pt-0.5">
                              <input
                                type="text"
                                value={editingAnnText}
                                onChange={(e) => setEditingAnnText(e.target.value)}
                                onKeyDown={(e) => {
                                  if (isImeReactKeydown(e)) return;
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void submitEditAnnotation();
                                  } else if (e.key === 'Escape') {
                                    setEditingAnnId(null);
                                  }
                                }}
                                data-testid="mb-edit-comment-input"
                                className="flex-1 min-w-0 px-2 py-0.5 rounded border border-canvas-deep bg-canvas text-xs"
                              />
                              <button type="button" onClick={submitEditAnnotation} className="px-2 py-0.5 rounded bg-accent text-on-accent text-[0.6875rem]">保存</button>
                            </div>
                          ) : (
                            <div className="text-xs text-ink break-words">{item.comment}</div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}

            {/* 已导入的常用站点与扩展商店指引 */}
            {(imported.topSites.length > 0 || imported.extensions.length > 0) && (
              <div className="rounded-lg border border-canvas-deep bg-canvas-warm/30 p-2.5 space-y-2.5">
                {imported.topSites.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-ink">已导入常用站点 ({imported.topSites.length})</span>
                      <button type="button" onClick={() => handleClearImported('topSites')} className="text-[0.6875rem] text-ink-muted hover:text-red-600">
                        清空
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {imported.topSites.slice(0, 12).map((site) => (
                        <button
                          key={site.url}
                          type="button"
                          onClick={() => {
                            if (isRunning) {
                              void handleTabNavAction(() => mbNavigate(site.url, activeTabId, PROFILE_ID));
                            } else {
                              void handleLaunch(site.url);
                            }
                          }}
                          className="max-w-full px-2 py-0.5 rounded border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[0.6875rem] text-ink-soft truncate"
                          title={site.url}
                        >
                          {site.title}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {imported.extensions.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-ink">已装扩展官方商店指引 ({imported.extensions.length})</span>
                      <button type="button" onClick={() => handleClearImported('extensions')} className="text-[0.6875rem] text-ink-muted hover:text-red-600">
                        清空
                      </button>
                    </div>
                    <div className="space-y-1">
                      {imported.extensions.slice(0, 10).map((ext) => (
                        <div key={ext.id} className="flex items-center justify-between gap-2 text-[0.6875rem] px-2 py-1 rounded bg-canvas border border-canvas-deep">
                          <span className="truncate text-ink">{ext.name} <span className="text-ink-muted">v{ext.version}</span></span>
                          <button
                            type="button"
                            onClick={() => {
                              if (isRunning) {
                                setErrorMsg('');
                                void mbNewTab(ext.storeUrl, PROFILE_ID)
                                  .then(() => refreshAll({ withScreenshot: true }))
                                  .catch((err) => setErrorMsg(err?.message || '打开扩展商店页失败'));
                              } else {
                                void handleLaunch(ext.storeUrl);
                              }
                            }}
                            className="text-accent hover:underline shrink-0"
                          >
                            商店页
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          /* 视图二：一键授权接管本机已登录 Chrome / Edge */
          <div className="space-y-3">
            <div className="rounded-lg border border-canvas-deep bg-canvas-warm/40 p-3 space-y-2.5">
              <div className="flex items-center gap-2 font-medium text-ink">
                <Shield size={15} className="text-accent shrink-0" />
                <span>本机已登录浏览器接管状态</span>
              </div>

              <div className="grid grid-cols-2 gap-2 text-[0.6875rem]">
                <div className="rounded border border-canvas-deep bg-canvas p-2">
                  <div className="text-ink-muted">电脑操控引擎</div>
                  <div className="font-medium text-ink mt-0.5">
                    {takeover?.computerUseEnabled ? '已启用' : '未启用'}
                  </div>
                </div>
                <div className="rounded border border-canvas-deep bg-canvas p-2">
                  <div className="text-ink-muted">已登录浏览器接管授权</div>
                  <div className="font-medium text-ink mt-0.5 flex items-center gap-1">
                    {takeover?.takeoverGranted ? (
                      <>
                        <CheckCircle2 size={12} className="text-emerald-600" /> 已授权
                      </>
                    ) : '未授权'}
                  </div>
                </div>
              </div>

              {takeover?.browserToolsDisabled && (
                <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-[0.6875rem] text-ink-soft">
                  当前已开启「禁用内置浏览器工具」，AI 接管通道处于停用状态。
                </div>
              )}

              {takeover?.platformHint === 'macos-remote-debug-prompt' && (
                <div className="text-[0.6875rem] text-ink-muted leading-relaxed">
                  macOS 提示：首次接管运行中的 Chrome / Edge 时，系统浏览器会弹出「Allow remote debugging?」确认框，授权后可保持 30 分钟空闲 / 8 小时有效。
                </div>
              )}
              {takeover?.platformHint === 'windows-foreground-and-admin' && (
                <div className="text-[0.6875rem] text-ink-muted leading-relaxed">
                  Windows 提示：接管运行中浏览器受前台权限与管理员权限边界约束，以普通用户启动的浏览器可正常接管。
                </div>
              )}

              <div className="flex items-center gap-2 pt-1">
                {!takeover?.takeoverGranted ? (
                  <button
                    type="button"
                    disabled={!takeover?.computerUseEnabled || takeover?.browserToolsDisabled || busyAction === 'takeover-grant'}
                    onClick={handleGrantTakeover}
                    data-testid="mb-takeover-grant-btn"
                    className="px-3 py-1.5 rounded-md bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-50 font-medium"
                  >
                    开启接管权限
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyAction === 'takeover-revoke'}
                    onClick={handleRevokeTakeover}
                    data-testid="mb-takeover-revoke-btn"
                    className="px-3 py-1.5 rounded-md border border-red-500/40 text-red-600 hover:bg-red-500/10 font-medium"
                  >
                    撤销接管权限
                  </button>
                )}
              </div>
            </div>

            <div className="rounded-lg border border-canvas-deep bg-canvas-warm/30 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium text-ink">检测到的运行中外部浏览器</span>
                <button
                  type="button"
                  onClick={() => refreshAll()}
                  className="text-[0.6875rem] text-accent hover:underline"
                >
                  刷新列表
                </button>
              </div>
              {(!takeover?.runningBrowsers || takeover.runningBrowsers.length === 0) ? (
                <div className="text-[0.6875rem] text-ink-muted py-2">
                  未检测到运行中的个人 Chrome / Edge / Brave 进程（仅读取进程元数据，绝不读取页面内容）。
                </div>
              ) : (
                <div className="space-y-1.5">
                  {takeover.runningBrowsers.map((rb) => (
                    <div key={rb.pid} className="flex items-center justify-between gap-2 px-2.5 py-2 rounded border border-canvas-deep bg-canvas">
                      <div className="min-w-0">
                        <div className="font-medium text-ink truncate">{rb.displayName}</div>
                        <div className="text-[0.6875rem] text-ink-muted">PID: {rb.pid} · 窗口数: {rb.windowCount}</div>
                      </div>
                      <button
                        type="button"
                        disabled={!takeover?.computerUseEnabled || !takeover?.takeoverGranted || takeover?.browserToolsDisabled}
                        onClick={() => handleExistingHandoff(rb.pid)}
                        className="px-2.5 py-1 rounded bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 text-[0.6875rem] shrink-0"
                      >
                        交由 AI 接管
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 底栏 1A 评论汇总条（存在评论时常驻底栏，支持 Cmd/Ctrl+Enter 打包填入） */}
      {viewMode === 'isolated' && isRunning && annotations.items.length > 0 && (
        <div
          data-testid="mb-annotations-footer"
          className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-t border-canvas-deep bg-canvas-warm/70"
        >
          <div className="text-[0.6875rem] text-ink-soft min-w-0 truncate">
            <span>{annotations.count}/{annotations.maxItems} 条</span>
            <span className="mx-1">·</span>
            <span>{formatBytes(annotations.bytes)} / 32 KiB</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleClearAllAnnotations}
              className="px-2 py-1 rounded text-[0.6875rem] text-ink-muted hover:text-red-600"
            >
              清空
            </button>
            <button
              type="button"
              disabled={busyAction === 'pack'}
              onClick={handlePackAnnotationsToComposer}
              data-testid="mb-pack-annotations-btn"
              className="px-2.5 py-1 rounded-md bg-accent text-on-accent hover:bg-accent/90 font-medium text-[0.75rem]"
            >
              打包填入输入框
            </button>
          </div>
        </div>
      )}

      <BrowserImportModal
        open={importOpen}
        profileId={PROFILE_ID}
        onClose={() => setImportOpen(false)}
        onImported={() => {
          void refreshAll();
          flashInfo('本机浏览器白名单资料导入完成');
        }}
      />
    </div>
  );
}
