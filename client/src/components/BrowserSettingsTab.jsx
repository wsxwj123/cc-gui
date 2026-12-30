// r362: 设置中心独立「浏览器」选项卡（6 组 18 项 · 归于「集成」组）。
// 严格遵循两段式 Fail-Closed 门禁（订阅 store.remoteAuth）、5 个分组卡片、4 档搜索引擎分段按钮（零原生 <select>）、
// 全部输入框过 isImeReactKeydown(e) 且非组字态 Escape 单层退场 stopPropagation。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Download,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { ChatWebLinkModePicker } from './ChatWebLinkModePicker.jsx';
import { BrowserImportModal } from './BrowserImportModal.jsx';
import {
  dispatchComposerFillWithReceipt,
  getFocusedSessionSnapshot,
} from './BrowserAnnotationOverlay.jsx';
import {
  BROWSER_RECENT_URLS_CHANGED_EVENT,
  clearRecentPreviewUrls,
  readRecentPreviewUrls,
} from '../utils/webPreviewStorage.js';
import {
  mbCancelDownload,
  mbClearBrowsingData,
  mbClose,
  mbDeleteImported,
  mbDeleteRuntime,
  mbGetBrowserPrefs,
  mbGetImported,
  mbGetProgress,
  mbGetSettings,
  mbGetStatus,
  mbHandoff,
  mbPostSettings,
  mbPutBrowserPrefs,
  mbSetTakeoverGrant,
  mbStartDownload,
  subscribeFetchSse,
} from '../utils/managedBrowserApi.js';

const PROFILE_ID = 'default';

const DEFAULT_QUICK_PORTS = Object.freeze([
  { label: 'Vite', port: 5173 },
  { label: 'Next / React', port: 3000 },
  { label: 'Vite Preview', port: 4173 },
  { label: 'Web Dev', port: 8080 },
  { label: 'Python / FastAPI', port: 8000 },
]);

const SEARCH_ENGINE_OPTIONS = Object.freeze([
  { id: 'bing', label: 'Bing' },
  { id: 'google', label: 'Google' },
  { id: 'duckduckgo', label: 'DuckDuckGo' },
  { id: 'baidu', label: '百度' },
]);

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KiB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MiB`;
}

export function BrowserSettingsTab() {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const authResolved = remoteAuth?.resolved === true;
  const isLocal = authResolved && remoteAuth?.isLocal === true;

  const mountedRef = useRef(true);
  const timersRef = useRef(new Set());
  const [prefs, setPrefs] = useState({
    homepageMode: 'start-page',
    customHomepageUrl: '',
    searchEngine: 'bing',
    quickPorts: DEFAULT_QUICK_PORTS.map((p) => ({ ...p })),
  });
  const [homepageModeDraft, setHomepageModeDraft] = useState('start-page');
  const [homepageUrlDraft, setHomepageUrlDraft] = useState('');
  const [homepageError, setHomepageError] = useState('');
  const [homepageSaved, setHomepageSaved] = useState(false);

  const [quickPortLabelDraft, setQuickPortLabelDraft] = useState('');
  const [quickPortNumDraft, setQuickPortNumDraft] = useState('');
  const [quickPortError, setQuickPortError] = useState('');

  const [status, setStatus] = useState(null);
  const [mbSettings, setMbSettings] = useState(null);
  const [imported, setImported] = useState({ topSites: [], extensions: [] });
  const [progress, setProgress] = useState(null);
  const [recentCount, setRecentCount] = useState(() => readRecentPreviewUrls().length);

  const [clearScopes, setClearScopes] = useState({ cookies: true, cache: true, history: true });
  const [importOpen, setImportOpen] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const savedTimerRef = useRef(null);
  const homepageInputRef = useRef(null);

  const scheduleTimer = useCallback((fn, ms) => {
    const id = setTimeout(() => {
      timersRef.current.delete(id);
      if (mountedRef.current) fn();
    }, ms);
    timersRef.current.add(id);
    return id;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const activeTimers = timersRef.current;
    return () => {
      mountedRef.current = false;
      clearTimeout(savedTimerRef.current);
      for (const id of activeTimers) clearTimeout(id);
      activeTimers.clear();
    };
  }, []);

  const flashNotice = useCallback((msg) => {
    setNotice(msg);
    setErrorMsg('');
  }, []);

  const loadBrowserPrefs = useCallback(async () => {
    try {
      const data = await mbGetBrowserPrefs();
      if (!mountedRef.current || !data) return;
      const next = {
        homepageMode: data.homepageMode || 'start-page',
        customHomepageUrl: data.customHomepageUrl || '',
        searchEngine: data.searchEngine || 'bing',
        quickPorts: Array.isArray(data.quickPorts) ? data.quickPorts : DEFAULT_QUICK_PORTS.map((p) => ({ ...p })),
      };
      setPrefs(next);
      setHomepageModeDraft(next.homepageMode);
      setHomepageUrlDraft(next.customHomepageUrl);
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '读取浏览器偏好失败');
    }
  }, []);

  const loadRuntimeData = useCallback(async () => {
    try {
      const [st, cfg, imp] = await Promise.all([
        mbGetStatus(PROFILE_ID),
        mbGetSettings(),
        mbGetImported(PROFILE_ID).catch(() => ({ topSites: [], extensions: [] })),
      ]);
      if (!mountedRef.current) return;
      setStatus(st);
      setMbSettings(cfg);
      setImported({
        topSites: Array.isArray(imp?.topSites) ? imp.topSites : [],
        extensions: Array.isArray(imp?.extensions) ? imp.extensions : [],
      });
      if (st?.managedRuntime?.state && st.managedRuntime.state !== 'idle') {
        const p = await mbGetProgress().catch(() => null);
        if (mountedRef.current && p) setProgress(p);
      }
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '读取浏览器运行状态失败');
    }
  }, []);

  // 仅当认证已决且确认本机时发起数据拉取，杜绝公网首帧/受限请求
  useEffect(() => {
    if (!authResolved || !isLocal) return;
    void loadBrowserPrefs();
    void loadRuntimeData();
  }, [authResolved, isLocal, loadBrowserPrefs, loadRuntimeData]);

  // WS 监听严格受 isLocal 守卫保护
  useEffect(() => {
    if (!authResolved || !isLocal) return undefined;
    const onPrefsChanged = () => { void loadBrowserPrefs(); };
    const onRecentChanged = () => { setRecentCount(readRecentPreviewUrls().length); };
    window.addEventListener('cgui:browser-prefs-changed', onPrefsChanged);
    window.addEventListener(BROWSER_RECENT_URLS_CHANGED_EVENT, onRecentChanged);
    return () => {
      window.removeEventListener('cgui:browser-prefs-changed', onPrefsChanged);
      window.removeEventListener(BROWSER_RECENT_URLS_CHANGED_EVENT, onRecentChanged);
    };
  }, [authResolved, isLocal, loadBrowserPrefs]);

  // 订阅受管 Chromium 下载进度流（仅本机活跃下载时）
  const dlState = progress?.state || status?.managedRuntime?.state || 'idle';
  const dlActive = authResolved && isLocal && ['resolving', 'downloading', 'verifying', 'extracting', 'activating', 'cancelling'].includes(dlState);
  useEffect(() => {
    if (!dlActive) return undefined;
    const ac = new AbortController();
    void subscribeFetchSse('/api/managed-browser/runtime/progress', {
      signal: ac.signal,
      onEvent: (evt) => {
        if (!mountedRef.current || evt.event !== 'progress' || !evt.json) return;
        setProgress(evt.json);
        if (evt.json.state === 'ready' || evt.json.state === 'error' || evt.json.state === 'idle') {
          void loadRuntimeData();
        }
      },
    });
    return () => ac.abort();
  }, [dlActive, loadRuntimeData]);

  // 两段式 Fail-Closed 门禁渲染
  if (!authResolved) {
    return (
      <div
        data-testid="browser-settings-auth-pending"
        className="max-w-[780px] settings-group-card flex items-center gap-2 py-4 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body"
      >
        <Loader2 size={14} className="animate-spin shrink-0 text-accent" />
        <span>正在校验本机访问权限…</span>
      </div>
    );
  }

  if (!isLocal) {
    return (
      <div
        data-testid="browser-settings-restricted-gate"
        className="max-w-[780px] settings-group-card space-y-2"
      >
        <div className="flex items-center gap-2 text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-medium text-ink font-body">
          <Shield size={16} className="text-warning shrink-0" />
          <span>仅限电脑本机操作</span>
        </div>
        <p className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
          内置浏览器配置、本机开发端口探测、资料导入与数据清理均涉及本机网络与隐私边界，远程或公网访问模式下已禁止访问。
        </p>
      </div>
    );
  }

  const instState = status?.instance?.state || 'idle';
  const instMode = status?.instance?.mode || null;
  const isRunning = instState === 'running' || instState === 'switching';
  const kernel = status?.kernel;
  const takeover = status?.takeover;
  const dlPct = progress?.totalBytes > 0
    ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
    : 0;

  const markHomepageSaved = () => {
    setHomepageSaved(true);
    clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setHomepageSaved(false);
    }, 1800);
  };

  const handleSelectHomepageMode = async (mode) => {
    setHomepageModeDraft(mode);
    setHomepageError('');
    if (mode === 'start-page') {
      setBusyAction('save-homepage');
      try {
        const saved = await mbPutBrowserPrefs({ homepageMode: 'start-page' });
        if (!mountedRef.current) return;
        setPrefs((prev) => ({ ...prev, ...saved }));
        markHomepageSaved();
      } catch (err) {
        if (mountedRef.current) setHomepageError(err?.message || '切换主页模式失败');
      } finally {
        if (mountedRef.current) setBusyAction('');
      }
      return;
    }
    // custom-url 态：若已有合法地址则立即保存，否则聚焦输入框引导填写
    if (homepageUrlDraft.trim()) {
      await saveCustomHomepage();
    } else {
      scheduleTimer(() => homepageInputRef.current?.focus?.(), 20);
    }
  };

  const saveCustomHomepage = async () => {
    setHomepageError('');
    setBusyAction('save-homepage');
    try {
      const saved = await mbPutBrowserPrefs({
        homepageMode: 'custom-url',
        customHomepageUrl: homepageUrlDraft,
      });
      if (!mountedRef.current) return;
      setPrefs((prev) => ({ ...prev, ...saved }));
      setHomepageModeDraft(saved.homepageMode);
      setHomepageUrlDraft(saved.customHomepageUrl || '');
      markHomepageSaved();
      flashNotice('自定义主页已保存');
    } catch (err) {
      if (mountedRef.current) {
        setHomepageError(err?.message || '自定义主页地址不合法，请检查后重试');
      }
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleSelectSearchEngine = async (engineId) => {
    if (prefs.searchEngine === engineId) return;
    setBusyAction(`engine-${engineId}`);
    setErrorMsg('');
    try {
      const saved = await mbPutBrowserPrefs({ searchEngine: engineId });
      if (!mountedRef.current) return;
      setPrefs((prev) => ({ ...prev, ...saved }));
      flashNotice('默认搜索引擎已更新');
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '切换搜索引擎失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleAddQuickPort = async () => {
    setQuickPortError('');
    const label = quickPortLabelDraft.trim();
    const portStr = quickPortNumDraft.trim();
    if (!label) {
      setQuickPortError('请输入开发服务名称');
      return;
    }
    if (!/^\d+$/.test(portStr)) {
      setQuickPortError('端口号须为 1024..65535 之间的整数');
      return;
    }
    const port = Number(portStr);
    const nextList = [...prefs.quickPorts, { label, port }];
    setBusyAction('add-port');
    try {
      const saved = await mbPutBrowserPrefs({ quickPorts: nextList });
      if (!mountedRef.current) return;
      setPrefs((prev) => ({ ...prev, ...saved }));
      setQuickPortLabelDraft('');
      setQuickPortNumDraft('');
      flashNotice('常用开发端口已保存并同步至起始页');
    } catch (err) {
      if (mountedRef.current) setQuickPortError(err?.message || '添加快捷端口失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleRemoveQuickPort = async (portToRemove) => {
    setQuickPortError('');
    const nextList = prefs.quickPorts.filter((item) => item.port !== portToRemove);
    setBusyAction(`rm-port-${portToRemove}`);
    try {
      const saved = await mbPutBrowserPrefs({ quickPorts: nextList });
      if (!mountedRef.current) return;
      setPrefs((prev) => ({ ...prev, ...saved }));
    } catch (err) {
      if (mountedRef.current) setQuickPortError(err?.message || '移除快捷端口失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleResetQuickPorts = async () => {
    setQuickPortError('');
    setBusyAction('reset-ports');
    try {
      const saved = await mbPutBrowserPrefs({
        quickPorts: DEFAULT_QUICK_PORTS.map((p) => ({ ...p })),
      });
      if (!mountedRef.current) return;
      setPrefs((prev) => ({ ...prev, ...saved }));
      flashNotice('已恢复默认 5 项开发端口');
    } catch (err) {
      if (mountedRef.current) setQuickPortError(err?.message || '恢复默认端口失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleToggleAiBridge = async () => {
    if (!mbSettings) return;
    setBusyAction('ai-bridge');
    setErrorMsg('');
    try {
      const updated = await mbPostSettings({ aiBridgeEnabled: !mbSettings.aiBridgeEnabled });
      if (!mountedRef.current) return;
      setMbSettings((prev) => ({ ...(prev || {}), ...updated }));
      flashNotice(updated.aiBridgeEnabled ? '已开启独立受控 AI 桥接' : '已关闭独立受控 AI 桥接');
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '切换 AI 桥接失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleKeychainModeChange = async (nextMode) => {
    if (!mbSettings || nextMode === mbSettings.keychainMode) return;
    if (status?.platform !== 'win32') {
      const ok = await confirmDialog(
        '切换登录态存储模式后，重启工作浏览器后该档案原有登录态将失效并需重新登录。确认切换吗？',
        { danger: true, confirmText: '确认切换', cancelText: '取消', testId: 'mb-keychain-switch-confirm' },
      );
      if (!ok) return;
    }
    setBusyAction('keychain');
    setErrorMsg('');
    try {
      const updated = await mbPostSettings({ keychainMode: nextMode });
      if (!mountedRef.current) return;
      setMbSettings((prev) => ({ ...(prev || {}), ...updated }));
      flashNotice(updated.restartRequired ? '登录态存储策略已更新，请重启工作浏览器后生效' : '登录态存储策略已更新');
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '保存钥匙串策略失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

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
      await loadRuntimeData();
      flashNotice('已授予接管本机已登录浏览器权限');
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '授予接管权限失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleRevokeTakeover = async () => {
    setBusyAction('takeover-revoke');
    setErrorMsg('');
    try {
      await mbSetTakeoverGrant(false);
      await loadRuntimeData();
      flashNotice('已撤销接管本机已登录浏览器权限');
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '撤销接管权限失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleExistingHandoff = async (pid) => {
    setBusyAction(`handoff-${pid}`);
    setErrorMsg('');
    try {
      const res = await mbHandoff({ mode: 'existing', pid });
      const chatInputEl = typeof document !== 'undefined'
        ? document.querySelector('[data-cgui="composer-input"], [data-cgui="home-input"]')
        : null;
      if (!chatInputEl) {
        setErrorMsg('未找到可用的对话输入框');
        return;
      }
      const targetSnap = getFocusedSessionSnapshot();
      const receipt = dispatchComposerFillWithReceipt({
        text: res.promptText,
        targetKey: targetSnap.targetKey,
        expectedSessionId: targetSnap.expectedSessionId,
      });
      if (receipt?.ok) {
        flashNotice('已将接管指令填入对话输入框（请确认后手动发送）');
      } else {
        setErrorMsg('未找到可用的对话输入框');
      }
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '生成接管指令失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleClearImported = async (kind) => {
    setBusyAction(`clear-imp-${kind}`);
    setErrorMsg('');
    try {
      await mbDeleteImported(kind, PROFILE_ID);
      await loadRuntimeData();
      flashNotice('已清空所选导入数据');
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '清空导入数据失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleClearBrowsingData = async () => {
    const scopes = ['cookies', 'cache', 'history'].filter((k) => clearScopes[k]);
    if (scopes.length === 0) {
      setErrorMsg('请至少勾选一项要清理的浏览数据');
      return;
    }
    const needsStop = isRunning && scopes.includes('history');
    const confirmMsg = needsStop
      ? '内置浏览器正在运行中，清理浏览历史需要先关闭运行中的浏览器进程。是否立即关闭进程并清理所选数据？（书签与基础偏好配置不会被删除）'
      : '确定清理内置浏览器中选中的会话数据吗？（书签与基础偏好配置不会被删除）';
    const ok = await confirmDialog(confirmMsg, {
      danger: true,
      confirmText: needsStop ? '关闭并清理' : '确认清理',
      cancelText: '取消',
      testId: 'browser-clear-data-confirm',
    });
    if (!ok) return;

    setBusyAction('clear-data');
    setErrorMsg('');
    try {
      if (needsStop) {
        await mbClose(PROFILE_ID);
      }
      await mbClearBrowsingData({ profileId: PROFILE_ID, scopes });
      await loadRuntimeData();
      flashNotice('选中的浏览数据已清理完成');
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '清理浏览数据失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleStartDownload = async () => {
    setBusyAction('download');
    setErrorMsg('');
    try {
      const res = await mbStartDownload('auto');
      if (mountedRef.current) setProgress(res);
      flashNotice('已启动免 VPN 独立 Chromium 下载');
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '启动内核下载失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleCancelDownload = async () => {
    setBusyAction('cancel-dl');
    try {
      const res = await mbCancelDownload();
      if (mountedRef.current) {
        setProgress((prev) => (prev ? { ...prev, state: res.state, phase: res.state } : null));
      }
      await loadRuntimeData();
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '取消下载失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleDeleteRuntime = async () => {
    const ok = await confirmDialog('确定卸载已下载的独立受管 Chromium 内核吗？卸载后若无系统 Chrome/Edge 需重新下载。', {
      danger: true,
      confirmText: '确认卸载',
      cancelText: '取消',
    });
    if (!ok) return;
    setBusyAction('del-runtime');
    setErrorMsg('');
    try {
      await mbDeleteRuntime();
      await loadRuntimeData();
      flashNotice('独立受管 Chromium 已卸载');
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '卸载内核失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleCloseProcess = async () => {
    setBusyAction('close-proc');
    setErrorMsg('');
    try {
      await mbClose(PROFILE_ID);
      await loadRuntimeData();
      flashNotice('已关闭运行中的内置浏览器进程');
    } catch (err) {
      if (mountedRef.current) setErrorMsg(err?.message || '关闭浏览器进程失败');
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  return (
    <div className="max-w-[780px] space-y-4 font-body">
      {errorMsg && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-error/30 bg-error-subtle px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error"
        >
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <span className="flex-1 min-w-0 break-words">{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg('')} aria-label="关闭提示" className="p-0.5 shrink-0">
            <X size={14} />
          </button>
        </div>
      )}

      {!errorMsg && notice && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-accent/30 bg-accent-subtle/60 px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink"
        >
          <CheckCircle2 size={14} className="text-accent shrink-0" />
          <span className="flex-1 min-w-0">{notice}</span>
          <button type="button" onClick={() => setNotice('')} aria-label="关闭状态提示" className="p-0.5 text-ink-muted hover:text-ink shrink-0">
            <X size={14} />
          </button>
        </div>
      )}

      {/* 卡片 1：主页与搜索 */}
      <section id="set-browser-homepage" className="settings-group-card space-y-4">
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-medium text-ink">主页与搜索</div>
            {homepageSaved && (
              <span className="inline-flex items-center gap-1 text-[length:var(--fs-meta)] leading-[1.2] text-emerald-600">
                <Check size={14} /> 已保存
              </span>
            )}
          </div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">
            控制打开浏览器面板或点击主页按钮时的默认页面，以及地址栏输入关键词时使用的搜索引擎。
          </div>
        </div>

        {/* 主页模式选择 */}
        <div className="space-y-2">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink">启动与主页</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" role="radiogroup" aria-label="浏览器主页模式">
            <button
              type="button"
              role="radio"
              aria-checked={homepageModeDraft === 'start-page'}
              data-testid="browser-homepage-mode-start"
              onClick={() => void handleSelectHomepageMode('start-page')}
              className={`px-3 py-2 rounded-control border text-left transition-colors ${
                homepageModeDraft === 'start-page'
                  ? 'border-accent/60 bg-accent-subtle text-ink'
                  : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm'
              }`}
            >
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium">内置起始页</div>
              <div className="text-[length:var(--fs-meta)] leading-snug text-ink-faint mt-0.5">
                展示本机活跃开发服务、快捷端口、常用站点与最近访问
              </div>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={homepageModeDraft === 'custom-url'}
              data-testid="browser-homepage-mode-custom"
              onClick={() => void handleSelectHomepageMode('custom-url')}
              className={`px-3 py-2 rounded-control border text-left transition-colors ${
                homepageModeDraft === 'custom-url'
                  ? 'border-accent/60 bg-accent-subtle text-ink'
                  : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm'
              }`}
            >
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium">自定义主页网址</div>
              <div className="text-[length:var(--fs-meta)] leading-snug text-ink-faint mt-0.5">
                重开浏览器面板或点击主页按钮时自动加载指定网址
              </div>
            </button>
          </div>

          {homepageModeDraft === 'custom-url' && (
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center gap-2">
                <input
                  ref={homepageInputRef}
                  type="text"
                  data-testid="browser-homepage-url-input"
                  data-cgui-esc-local="1"
                  value={homepageUrlDraft}
                  onChange={(e) => {
                    setHomepageUrlDraft(e.target.value);
                    if (homepageError) setHomepageError('');
                  }}
                  onKeyDown={(e) => {
                    if (isImeReactKeydown(e)) return;
                    if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
                      e.preventDefault();
                      void saveCustomHomepage();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      e.nativeEvent?.stopImmediatePropagation?.();
                      setHomepageUrlDraft(prefs.customHomepageUrl || '');
                      setHomepageError('');
                    }
                  }}
                  placeholder="例如 https://docs.example.com 或 http://127.0.0.1:5173"
                  className="flex-1 min-w-0 px-2.5 py-1.5 rounded-control border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
                />
                <button
                  type="button"
                  data-testid="browser-homepage-save-btn"
                  disabled={busyAction === 'save-homepage'}
                  onClick={() => void saveCustomHomepage()}
                  className="px-3 py-1.5 rounded-control bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-50 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium shrink-0"
                >
                  保存主页
                </button>
              </div>
              {homepageError && (
                <div
                  role="alert"
                  data-testid="browser-homepage-error"
                  className="text-[length:var(--fs-meta)] leading-snug text-error"
                >
                  {homepageError}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 4 档搜索引擎分段单选组（严禁使用原生 <select>） */}
        <div className="space-y-1.5 pt-2 border-t border-canvas-deep/70">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink">地址栏默认搜索引擎</div>
          <div
            role="radiogroup"
            aria-label="地址栏默认搜索引擎"
            data-testid="browser-search-engine-group"
            className="grid grid-cols-2 sm:grid-cols-4 gap-1.5"
          >
            {SEARCH_ENGINE_OPTIONS.map((eng) => {
              const active = prefs.searchEngine === eng.id;
              return (
                <button
                  key={eng.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-testid={`browser-search-engine-${eng.id}`}
                  onClick={() => void handleSelectSearchEngine(eng.id)}
                  className={`px-2.5 py-1.5 rounded-control border text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-center transition-colors ${
                    active
                      ? 'bg-accent-subtle text-accent border-accent/50 font-medium'
                      : 'bg-canvas text-ink-muted border-canvas-deep hover:text-ink hover:bg-canvas-warm'
                  }`}
                >
                  {eng.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* 消息中网页链接打开方式（与常规页同源双向同步） */}
        <div id="set-browser-web-link-mode" className="pt-2 border-t border-canvas-deep/70">
          <ChatWebLinkModePicker embedded />
        </div>
      </section>

      {/* 卡片 2：常用本地开发端口 */}
      <section id="set-browser-quick-ports" className="settings-group-card space-y-3">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="space-y-0.5 min-w-0">
            <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-medium text-ink">常用本地开发端口</div>
            <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">
              展示在浏览器起始页并优先纳入本机开发服务实时探测（最多 12 项，仅限 1024–65535 非受保护端口）。
            </div>
          </div>
          <button
            type="button"
            data-testid="browser-quick-port-reset-btn"
            disabled={busyAction === 'reset-ports'}
            onClick={() => void handleResetQuickPorts()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-control border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-ink hover:bg-canvas-warm shrink-0"
          >
            <RotateCcw size={14} />
            <span>恢复默认</span>
          </button>
        </div>

        {prefs.quickPorts.length === 0 ? (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint py-1">
            当前未配置自定义快捷端口，可下方添加或点击「恢复默认」。
          </div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {prefs.quickPorts.map((item) => (
              <div
                key={item.port}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-control border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[var(--lh-ui)]"
              >
                <span className="text-ink font-medium">{item.label}</span>
                <span className="font-mono text-ink-muted">:{item.port}</span>
                <button
                  type="button"
                  aria-label={`移除端口 ${item.port}`}
                  onClick={() => void handleRemoveQuickPort(item.port)}
                  className="p-0.5 text-ink-faint hover:text-error transition-colors"
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center gap-2 flex-wrap">
          <input
            type="text"
            data-testid="browser-quick-port-label-input"
            data-cgui-esc-local="1"
            value={quickPortLabelDraft}
            onChange={(e) => {
              setQuickPortLabelDraft(e.target.value);
              if (quickPortError) setQuickPortError('');
            }}
            onKeyDown={(e) => {
              if (isImeReactKeydown(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleAddQuickPort();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                e.nativeEvent?.stopImmediatePropagation?.();
                setQuickPortLabelDraft('');
                setQuickPortError('');
              }
            }}
            placeholder="名称（如 Storybook）"
            maxLength={40}
            className="flex-1 min-w-[140px] px-2.5 py-1.5 rounded-control border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
          />
          <input
            type="text"
            inputMode="numeric"
            data-testid="browser-quick-port-number-input"
            data-cgui-esc-local="1"
            value={quickPortNumDraft}
            onChange={(e) => {
              setQuickPortNumDraft(e.target.value);
              if (quickPortError) setQuickPortError('');
            }}
            onKeyDown={(e) => {
              if (isImeReactKeydown(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleAddQuickPort();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                e.nativeEvent?.stopImmediatePropagation?.();
                setQuickPortNumDraft('');
                setQuickPortError('');
              }
            }}
            placeholder="端口（如 6006）"
            className="w-32 px-2.5 py-1.5 rounded-control border border-canvas-deep bg-canvas text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
          />
          <button
            type="button"
            data-testid="browser-quick-port-add-btn"
            disabled={busyAction === 'add-port'}
            onClick={() => void handleAddQuickPort()}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-control bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-50 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium shrink-0"
          >
            <Plus size={14} />
            <span>添加</span>
          </button>
        </div>

        {quickPortError && (
          <div role="alert" data-testid="browser-quick-port-error" className="text-[length:var(--fs-meta)] leading-snug text-error">
            {quickPortError}
          </div>
        )}
      </section>

      {/* 卡片 3：AI 协作与接管外部浏览器 */}
      <section id="set-browser-ai-takeover" className="settings-group-card space-y-3.5">
        <div className="space-y-0.5">
          <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-medium text-ink">AI 协作与接管外部浏览器</div>
          <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">
            管理独立受控浏览器 AI 桥接、登录态钥匙串策略与本机已登录浏览器接管授权。
          </div>
        </div>

        {/* AI 桥接开关 */}
        <div className="flex items-center justify-between gap-3 py-1">
          <div className="min-w-0 space-y-0.5">
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink flex items-center gap-1.5">
              <Bot size={14} className="text-accent shrink-0" />
              <span>独立受控 AI 桥接</span>
            </div>
            <div className="text-[length:var(--fs-meta)] leading-snug text-ink-faint">
              允许当前会话的 AI 通过封闭工具查看或操作内置浏览器页面。
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(mbSettings?.aiBridgeEnabled)}
            data-testid="browser-ai-bridge-toggle"
            disabled={!mbSettings || busyAction === 'ai-bridge'}
            onClick={() => void handleToggleAiBridge()}
            className={`px-3 py-1 rounded-control text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium transition-colors shrink-0 ${
              mbSettings?.aiBridgeEnabled
                ? 'bg-accent text-on-accent'
                : 'bg-canvas border border-canvas-deep text-ink-muted hover:text-ink'
            }`}
          >
            {mbSettings?.aiBridgeEnabled ? '已开启' : '已关闭'}
          </button>
        </div>

        {/* 钥匙串策略 */}
        {mbSettings && (
          <div className="space-y-1.5 pt-2 border-t border-canvas-deep/70">
            <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink">登录态存储策略（钥匙串）</div>
            <div className="flex items-center gap-2 flex-wrap" role="radiogroup" aria-label="登录态存储策略">
              {mbSettings.supportedModes?.includes('mock') && (
                <button
                  type="button"
                  role="radio"
                  aria-checked={mbSettings.keychainMode === 'mock'}
                  onClick={() => void handleKeychainModeChange('mock')}
                  className={`px-3 py-1.5 rounded-control border text-[length:var(--fs-ui)] leading-[var(--lh-ui)] transition-colors ${
                    mbSettings.keychainMode === 'mock'
                      ? 'border-accent/60 bg-accent-subtle text-accent font-medium'
                      : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm'
                  }`}
                >
                  模拟钥匙串（免弹窗）
                </button>
              )}
              <button
                type="button"
                role="radio"
                aria-checked={mbSettings.keychainMode === 'system'}
                onClick={() => void handleKeychainModeChange('system')}
                className={`px-3 py-1.5 rounded-control border text-[length:var(--fs-ui)] leading-[var(--lh-ui)] transition-colors ${
                  mbSettings.keychainMode === 'system'
                    ? 'border-accent/60 bg-accent-subtle text-accent font-medium'
                    : 'border-canvas-deep bg-canvas text-ink-muted hover:text-ink hover:bg-canvas-warm'
                }`}
              >
                系统钥匙串
              </button>
            </div>
            {mbSettings.restartRequired && (
              <div className="text-[length:var(--fs-meta)] leading-snug text-warning">
                钥匙串策略已变更，重启内置浏览器后生效（当前会话保持不中断）。
              </div>
            )}
          </div>
        )}

        {/* 外部已登录浏览器接管 */}
        <div className="space-y-2.5 pt-2 border-t border-canvas-deep/70">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="space-y-0.5">
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink">接管本机已登录浏览器</div>
              <div className="text-[length:var(--fs-meta)] leading-snug text-ink-faint">
                电脑操控：{takeover?.computerUseEnabled ? '已启用' : '未启用'} · 接管授权：{takeover?.takeoverGranted ? '已授权' : '未授权'}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {!takeover?.takeoverGranted ? (
                <button
                  type="button"
                  data-testid="mb-takeover-grant-btn"
                  disabled={!takeover?.computerUseEnabled || takeover?.browserToolsDisabled || busyAction === 'takeover-grant'}
                  onClick={() => void handleGrantTakeover()}
                  className="px-3 py-1.5 rounded-control bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-45 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium"
                >
                  开启接管权限
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="mb-takeover-revoke-btn"
                  disabled={busyAction === 'takeover-revoke'}
                  onClick={() => void handleRevokeTakeover()}
                  className="px-3 py-1.5 rounded-control border border-error/40 text-error hover:bg-error-subtle text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium"
                >
                  撤销接管权限
                </button>
              )}
            </div>
          </div>

          {takeover?.browserToolsDisabled && (
            <div className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[length:var(--fs-meta)] leading-snug text-ink-soft">
              当前已开启「禁用内置浏览器工具」，AI 接管通道处于停用状态。
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[length:var(--fs-meta)] leading-[1.2] font-medium text-ink-muted">运行中的外部浏览器进程</span>
              <button
                type="button"
                onClick={() => void loadRuntimeData()}
                className="text-[length:var(--fs-meta)] leading-[1.2] text-accent hover:underline"
              >
                刷新列表
              </button>
            </div>
            {(!takeover?.runningBrowsers || takeover.runningBrowsers.length === 0) ? (
              <div className="text-[length:var(--fs-meta)] leading-snug text-ink-faint">
                未检测到运行中的个人 Chrome / Edge / Brave 进程（仅读取进程元数据，不读取网页内容）。
              </div>
            ) : (
              <div className="space-y-1.5">
                {takeover.runningBrowsers.map((rb) => (
                  <div
                    key={rb.pid}
                    className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-control border border-canvas-deep bg-canvas"
                  >
                    <div className="min-w-0">
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink truncate">{rb.displayName}</div>
                      <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">
                        PID: {rb.pid} · 窗口数: {rb.windowCount}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={!takeover?.computerUseEnabled || !takeover?.takeoverGranted || takeover?.browserToolsDisabled}
                      onClick={() => void handleExistingHandoff(rb.pid)}
                      className="px-2.5 py-1 rounded-control bg-accent text-on-accent hover:bg-accent/90 disabled:opacity-40 text-[length:var(--fs-meta)] leading-[1.2] font-medium shrink-0"
                    >
                      交由 AI 接管
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 卡片 4：资料导入与隐私清理 */}
      <section id="set-browser-data-privacy" className="settings-group-card space-y-3.5">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="space-y-0.5 min-w-0">
            <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-medium text-ink">资料导入与隐私清理</div>
            <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">
              按白名单从本机 Chrome / Edge 导入常用站点与扩展清单，或定向清理受管档案的浏览数据。
            </div>
          </div>
          <button
            type="button"
            data-testid="browser-settings-import-btn"
            onClick={() => setImportOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-control border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-medium shrink-0"
          >
            <Download size={14} />
            <span>导入本机浏览器资料…</span>
          </button>
        </div>

        {/* 已导入站点与扩展分项管理 */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-control border border-canvas-deep bg-canvas">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-medium">已导入常用站点</div>
              <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">{imported.topSites.length} 条</div>
            </div>
            <button
              type="button"
              disabled={imported.topSites.length === 0}
              onClick={() => void handleClearImported('topSites')}
              className="px-2 py-1 rounded text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-error disabled:opacity-35"
            >
              清空
            </button>
          </div>
          <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-control border border-canvas-deep bg-canvas">
            <div className="min-w-0">
              <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-medium">已导入扩展指引</div>
              <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">{imported.extensions.length} 条</div>
            </div>
            <button
              type="button"
              disabled={imported.extensions.length === 0}
              onClick={() => void handleClearImported('extensions')}
              className="px-2 py-1 rounded text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-error disabled:opacity-35"
            >
              清空
            </button>
          </div>
        </div>

        {/* 浏览数据定向清理 */}
        <div className="space-y-2.5 pt-2 border-t border-canvas-deep/70">
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink">清理内置浏览器数据</div>
          <div className="flex flex-wrap items-center gap-4">
            {[
              { id: 'cookies', label: 'Cookie 与登录态' },
              { id: 'cache', label: '页面与代码缓存' },
              { id: 'history', label: '浏览历史与常访记录' },
            ].map((item) => (
              <label
                key={item.id}
                className="inline-flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink cursor-pointer select-none"
              >
                <input
                  type="checkbox"
                  checked={Boolean(clearScopes[item.id])}
                  onChange={(e) => setClearScopes((prev) => ({ ...prev, [item.id]: e.target.checked }))}
                  className="rounded border-canvas-deep accent-accent"
                />
                <span>{item.label}</span>
              </label>
            ))}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              data-testid="browser-clear-data-btn"
              disabled={busyAction === 'clear-data'}
              onClick={() => void handleClearBrowsingData()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-control border border-error/40 text-error hover:bg-error-subtle disabled:opacity-45 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium"
            >
              <Trash2 size={14} />
              <span>{busyAction === 'clear-data' ? '清理中…' : '清理选中数据'}</span>
            </button>
            <button
              type="button"
              disabled={recentCount === 0}
              onClick={() => {
                clearRecentPreviewUrls();
                setRecentCount(0);
                flashNotice('已清空最近本地访问记录');
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-control border border-canvas-deep bg-canvas hover:bg-canvas-warm disabled:opacity-40 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft"
            >
              <span>清空最近本地访问 ({recentCount})</span>
            </button>
          </div>
        </div>
      </section>

      {/* 卡片 5：浏览器内核与状态诊断 */}
      <section id="set-browser-engine" className="settings-group-card space-y-3">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="space-y-0.5 min-w-0">
            <div className="text-[length:var(--fs-prose)] leading-[var(--lh-prose)] font-medium text-ink">浏览器内核与状态诊断</div>
            <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">
              查看本机可用浏览器内核验签状态、受管进程运行状态与免 VPN 独立 Chromium 管理。
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadRuntimeData()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-control border border-canvas-deep bg-canvas hover:bg-canvas-warm text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-ink shrink-0"
          >
            <RefreshCw size={14} />
            <span>重新检测</span>
          </button>
        </div>

        <div className="rounded-control border border-canvas-deep bg-canvas p-3 space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 min-w-0">
              <Globe size={16} className="text-accent shrink-0" />
              <div className="min-w-0">
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink truncate">
                  {status === null
                    ? '正在检测本机可用浏览器内核…'
                    : kernel?.available
                      ? `${kernel.displayName} ${kernel.version || ''}`.trim()
                      : '尚未检测到可用浏览器内核'}
                </div>
                <div className="text-[length:var(--fs-meta)] leading-snug text-ink-faint flex items-center gap-2 flex-wrap mt-0.5">
                  {status === null ? (
                    <span>检测中</span>
                  ) : kernel?.verified ? (
                    <span className="inline-flex items-center gap-1 text-emerald-600">
                      <ShieldCheck size={14} /> 系统权威验签通过
                    </span>
                  ) : (
                    <span>可免 VPN 下载独立受管 Chromium</span>
                  )}
                  <span>·</span>
                  <span>
                    进程状态：{isRunning ? (instMode === 'window' ? '运行中（独立窗口）' : '运行中（内嵌画布）') : '未启动'}
                  </span>
                </div>
              </div>
            </div>

            {isRunning && (
              <button
                type="button"
                disabled={busyAction === 'close-proc'}
                onClick={() => void handleCloseProcess()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-control border border-error/40 text-error hover:bg-error-subtle text-[length:var(--fs-meta)] leading-[1.2] font-medium shrink-0"
              >
                <Square size={14} />
                <span>关闭运行中进程</span>
              </button>
            )}
          </div>

          {dlActive ? (
            <div className="space-y-1.5 pt-2 border-t border-canvas-deep/60">
              <div className="flex items-center justify-between text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft">
                <span>下载阶段：{progress?.phase || dlState}</span>
                <span>{dlPct}%</span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-canvas-deep overflow-hidden">
                <div className="h-full bg-accent transition-all" style={{ width: `${dlPct}%` }} />
              </div>
              <div className="flex items-center justify-between text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted">
                <span>{formatBytes(progress?.downloadedBytes)} / {formatBytes(progress?.totalBytes)}</span>
                <button
                  type="button"
                  onClick={() => void handleCancelDownload()}
                  className="text-error hover:underline"
                >
                  取消下载
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2 flex-wrap pt-2 border-t border-canvas-deep/60">
              {kernel && !kernel.available && (
                <button
                  type="button"
                  disabled={busyAction === 'download'}
                  onClick={() => void handleStartDownload()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-control bg-accent text-on-accent hover:bg-accent/90 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium"
                >
                  <Download size={14} />
                  <span>免 VPN 下载独立 Chromium</span>
                </button>
              )}
              {status?.managedRuntime?.installed && (
                <button
                  type="button"
                  disabled={isRunning || busyAction === 'del-runtime'}
                  onClick={() => void handleDeleteRuntime()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-control border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:text-error disabled:opacity-40"
                >
                  <Trash2 size={14} />
                  <span>卸载独立受管内核</span>
                </button>
              )}
            </div>
          )}
        </div>
      </section>

      <BrowserImportModal
        open={importOpen}
        profileId={PROFILE_ID}
        onClose={() => setImportOpen(false)}
        onImported={() => {
          void loadRuntimeData();
          flashNotice('本机浏览器白名单资料导入完成');
        }}
      />
    </div>
  );
}
