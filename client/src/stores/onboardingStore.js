// r327: 首启开箱向导与免 VPN 托管 CLI 安装器前端状态管理（Zustand）。
// 负责向导生命周期、镜像测速、按 jobId 防串扰的 SSE 进度订阅、终态 snapshot 收敛、
// cancelling 按钮锁定、后台保活与 done 后自动重刷。
import { create } from 'zustand';
import { useUpdateStore } from './updateStore.js';

export const DEFAULT_JOB = Object.freeze({
  jobId: null,
  status: 'idle',
  stage: 'idle',
  source: null,
  resolvedSource: null,
  sourceLabel: null,
  version: null,
  receivedBytes: 0,
  totalBytes: null,
  percent: null,
  speedBps: 0,
  etaSeconds: null,
  attempt: 0,
  fallbackFrom: null,
  activated: false,
  effectiveSource: null,
  errorCode: null,
  error: null,
  recoveryHint: null,
  startedAt: null,
  finishedAt: null,
});

export const SOURCE_OPTIONS = Object.freeze([
  { id: 'auto', label: '自动择优（免 VPN 国内镜像优先）', region: 'auto' },
  { id: 'npmmirror', label: '阿里云镜像', region: 'cn' },
  { id: 'tencent', label: '腾讯云镜像', region: 'cn' },
  { id: 'huawei', label: '华为云镜像', region: 'cn' },
  { id: 'npmjs', label: 'npm 官方源', region: 'global' },
  { id: 'official-native', label: '官方原生通道', region: 'global' },
]);

export const STAGE_LABELS = Object.freeze({
  idle: '等待开始',
  resolving: '1/6 解析版本元数据',
  downloading: '2/6 正在下载安装包',
  verifying: '3/6 校验完整性摘要',
  extracting: '4/6 流式安全解压',
  'self-checking': '5/6 隔离环境自检',
  activating: '6/6 原子切换激活版本',
  cancelling: '正在取消并清理临时文件…',
  done: '安装完成',
  cancelled: '已取消安装',
  error: '安装失败',
});

let _eventSource = null;
let _streamJobId = null;

function closeActiveEventSource() {
  if (_eventSource) {
    try { _eventSource.close(); } catch {}
    _eventSource = null;
  }
  _streamJobId = null;
}

function dispatchWindowEvent(name, detail) {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(name, detail ? { detail } : undefined));
    }
  } catch {}
}

export const useOnboardingStore = create((set, get) => {
  const handleInstallTerminalRefresh = async () => {
    try {
      await Promise.all([
        get().loadOnboardingStatus({ autoOpen: false }),
        get().loadInstallerStatus(),
      ]);
    } catch {}
    try {
      const u = useUpdateStore.getState();
      u.loadCcInstalls?.();
      u.checkCcUpdate?.({ withInstalls: false });
    } catch {}
    dispatchWindowEvent('cgui:recheck-updates');
    dispatchWindowEvent('cgui:cli-status-changed');
  };

  return {
    wizardOpen: false,
    manualReopen: false,
    step: 1,
    statusLoaded: false,
    onboardingStatus: null,
    installerStatus: null,
    mirrorsData: null,
    probing: false,
    selectedSource: 'auto',
    job: DEFAULT_JOB,
    fallbackNotice: null,
    streamConnected: false,
    bgNotice: false,
    actionError: null,
    activating: false,
    uninstalling: false,

    setStep: (step) => set({ step: step === 2 ? 2 : 1 }),
    setSelectedSource: (source) => set({ selectedSource: source || 'auto' }),
    clearActionError: () => set({ actionError: null }),
    dismissBgNotice: () => set({ bgNotice: false }),

    loadOnboardingStatus: async ({ autoOpen = false } = {}) => {
      try {
        const res = await fetch('/api/onboarding/status', { cache: 'no-store' });
        if (!res.ok) return null;
        const data = await res.json();
        set((s) => ({
          onboardingStatus: data,
          statusLoaded: true,
          ...(autoOpen && data.shouldShow && !s.wizardOpen
            ? {
                wizardOpen: true,
                manualReopen: false,
                step: data.recommendedStep === 2 ? 2 : 1,
              }
            : {}),
        }));

        // 非本机访问时跳过仅本机的安装器状态请求，避免无意义 403
        if (data.localInstallAllowed !== false) {
          void get().loadInstallerStatus();
        }
        void get().loadMirrors();
        return data;
      } catch {
        set({ statusLoaded: true });
        return null;
      }
    },

    loadInstallerStatus: async () => {
      const ob = get().onboardingStatus;
      if (ob && ob.localInstallAllowed === false) return null;
      try {
        const res = await fetch('/api/cli-installer/status', { cache: 'no-store' });
        if (!res.ok) return null;
        const data = await res.json();
        const serverJob = data?.job || DEFAULT_JOB;
        set({
          installerStatus: data,
          job: serverJob,
        });
        if (serverJob.status === 'running' && serverJob.jobId && (!_eventSource || _streamJobId !== serverJob.jobId)) {
          get().connectStream(serverJob.jobId);
        } else if (typeof data?.managed?.installed === 'boolean') {
          // 漏广播双向兜底：仅在设置页已加载过 ccInstalls（Array）时对称比对 managed 安装态，不一致即补刷
          try {
            const u = useUpdateStore.getState();
            if (Array.isArray(u.ccInstalls)) {
              const hasManaged = u.ccInstalls.some((i) => i?.managed || i?.method === 'managed');
              if (hasManaged !== data.managed.installed) {
                void u.loadCcInstalls?.();
                void u.loadCcVersion?.();
              }
            }
          } catch {}
        }
        return data;
      } catch {
        return null;
      }
    },

    loadMirrors: async () => {
      try {
        const res = await fetch('/api/cli-installer/mirrors', { cache: 'no-store' });
        if (!res.ok) return null;
        const data = await res.json();
        set({ mirrorsData: data });
        return data;
      } catch {
        return null;
      }
    },

    probeMirrors: async (force = false) => {
      const ob = get().onboardingStatus;
      if (ob && ob.localInstallAllowed === false) return null;
      set({ probing: true, actionError: null });
      try {
        const res = await fetch('/api/cli-installer/probe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: Boolean(force) }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          set({ actionError: data?.error || `测速失败 (HTTP ${res.status})` });
          return null;
        }
        set({ mirrorsData: data });
        return data;
      } catch (err) {
        set({ actionError: err?.message || '测速请求失败' });
        return null;
      } finally {
        set({ probing: false });
      }
    },

    connectStream: (jobId) => {
      closeActiveEventSource();
      if (typeof EventSource === 'undefined') return;
      const qs = jobId ? `?jobId=${encodeURIComponent(jobId)}` : '';
      const es = new EventSource(`/api/cli-installer/stream${qs}`);
      _eventSource = es;
      _streamJobId = jobId || null;
      set({ streamConnected: true });

      const matchesCurrent = (payload) => {
        const curJobId = get().job?.jobId;
        if (!payload?.jobId) return true;
        if (_streamJobId && payload.jobId !== _streamJobId) return false;
        if (curJobId && payload.jobId !== curJobId && _streamJobId !== payload.jobId) return false;
        return true;
      };

      const parseData = (e) => {
        try { return JSON.parse(e.data); } catch { return null; }
      };

      es.addEventListener('snapshot', (e) => {
        const snap = parseData(e);
        if (!snap || !matchesCurrent(snap)) return;
        _streamJobId = snap.jobId || _streamJobId;
        set({ job: { ...DEFAULT_JOB, ...snap } });
        if (snap.status !== 'running') {
          closeActiveEventSource();
          set({ streamConnected: false, bgNotice: false });
          if (snap.status === 'done') {
            void handleInstallTerminalRefresh();
          }
        }
      });

      es.addEventListener('stage', (e) => {
        const d = parseData(e);
        if (!d || !matchesCurrent(d)) return;
        set((s) => {
          // cancelling 阶段不可被滞后/重连历史帧倒退回早期阶段
          const nextStage = s.job.stage === 'cancelling' && d.stage && d.stage !== 'cancelling'
            ? 'cancelling'
            : (d.stage || s.job.stage);
          return {
            job: {
              ...s.job,
              jobId: d.jobId || s.job.jobId,
              status: 'running',
              stage: nextStage,
              resolvedSource: d.resolvedSource !== undefined ? d.resolvedSource : s.job.resolvedSource,
              sourceLabel: d.sourceLabel !== undefined ? d.sourceLabel : s.job.sourceLabel,
              version: d.version !== undefined ? d.version : s.job.version,
            },
          };
        });
      });

      es.addEventListener('progress', (e) => {
        const d = parseData(e);
        if (!d || !matchesCurrent(d)) return;
        set((s) => {
          // cancelling 阶段不再被滞后 progress 帧覆写阶段态
          if (s.job.stage === 'cancelling') return s;
          return {
            job: {
              ...s.job,
              jobId: d.jobId || s.job.jobId,
              status: 'running',
              stage: 'downloading',
              resolvedSource: d.resolvedSource ?? s.job.resolvedSource,
              sourceLabel: d.sourceLabel ?? s.job.sourceLabel,
              version: d.version ?? s.job.version,
              receivedBytes: d.receivedBytes ?? s.job.receivedBytes,
              totalBytes: d.totalBytes !== undefined ? d.totalBytes : s.job.totalBytes,
              percent: d.percent !== undefined ? d.percent : s.job.percent,
              speedBps: d.speedBps ?? s.job.speedBps,
              etaSeconds: d.etaSeconds !== undefined ? d.etaSeconds : s.job.etaSeconds,
            },
          };
        });
      });

      es.addEventListener('fallback', (e) => {
        const d = parseData(e);
        if (!d || !matchesCurrent(d)) return;
        set({ fallbackNotice: d });
      });

      es.addEventListener('done', (e) => {
        const d = parseData(e);
        if (!d || !matchesCurrent(d)) return;
        closeActiveEventSource();
        set((s) => ({
          streamConnected: false,
          bgNotice: false,
          job: {
            ...s.job,
            jobId: d.jobId || s.job.jobId,
            status: 'done',
            stage: 'done',
            version: d.version ?? s.job.version,
            resolvedSource: d.source ?? s.job.resolvedSource,
            activated: Boolean(d.activated),
            effectiveSource: d.effectiveSource ?? null,
            errorCode: null,
            error: null,
            recoveryHint: null,
          },
        }));
        void handleInstallTerminalRefresh();
      });

      es.addEventListener('cancelled', (e) => {
        const d = parseData(e);
        if (!d || !matchesCurrent(d)) return;
        closeActiveEventSource();
        set((s) => ({
          streamConnected: false,
          bgNotice: false,
          job: {
            ...s.job,
            jobId: d.jobId || s.job.jobId,
            status: 'cancelled',
            stage: 'cancelled',
            errorCode: 'CANCELLED',
            error: null,
            recoveryHint: null,
          },
        }));
      });

      es.addEventListener('error', (e) => {
        // 区分服务端发来的 event: error 载荷帧与底层 SSE 断连事件
        if (e && typeof e.data === 'string' && e.data) {
          const d = parseData(e);
          if (!d || !matchesCurrent(d)) return;
          closeActiveEventSource();
          set((s) => ({
            streamConnected: false,
            bgNotice: false,
            job: {
              ...s.job,
              jobId: d.jobId || s.job.jobId,
              status: 'error',
              stage: 'error',
              errorCode: d.errorCode || 'SOURCE_UNREACHABLE',
              error: d.error || '安装失败',
              recoveryHint: d.recoveryHint || null,
            },
          }));
          return;
        }
        // 网络/流断开时通过权威 /status 对账收敛
        if (_eventSource === es && es.readyState === EventSource.CLOSED) {
          closeActiveEventSource();
          set({ streamConnected: false });
          void get().loadInstallerStatus();
        }
      });
    },

    startInstall: async ({ source, version, autoFallback = true, activate = true } = {}) => {
      const cur = get().job;
      if (cur?.status === 'running') return { ok: false, error: '已有安装任务进行中' };
      const chosenSource = source || get().selectedSource || 'auto';
      set({
        selectedSource: chosenSource,
        fallbackNotice: null,
        actionError: null,
        bgNotice: false,
      });
      try {
        const payload = { source: chosenSource, autoFallback, activate };
        if (version) payload.version = version;
        const res = await fetch('/api/cli-installer/install', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = data?.error || `启动安装失败 (HTTP ${res.status})`;
          set({ actionError: msg });
          if (res.status === 409 && data?.jobId) {
            void get().loadInstallerStatus();
          }
          return { ok: false, code: data?.code, error: msg };
        }
        set({
          job: { ...DEFAULT_JOB, ...(data.job || {}), jobId: data.jobId, status: 'running' },
        });
        get().connectStream(data.jobId);
        return { ok: true, jobId: data.jobId };
      } catch (err) {
        const msg = err?.message || '启动安装请求失败';
        set({ actionError: msg });
        return { ok: false, error: msg };
      }
    },

    cancelInstall: async () => {
      const cur = get().job;
      if (!cur || cur.status !== 'running' || cur.stage === 'cancelling') return;
      set((s) => ({
        actionError: null,
        job: { ...s.job, stage: 'cancelling', status: 'running' },
      }));
      try {
        const res = await fetch('/api/cli-installer/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cur.jobId ? { jobId: cur.jobId } : {}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          set({ actionError: data?.error || '取消请求失败' });
          void get().loadInstallerStatus();
          return;
        }
        if (data?.reason === 'CRITICAL_SECTION') {
          set((s) => ({
            actionError: '已进入最后一步原子切换，无法半途打断，请等待数秒完成',
            job: { ...s.job, stage: 'activating', status: 'running' },
          }));
        } else if (data?.cancelled === false && data?.state && data.state !== 'running') {
          void get().loadInstallerStatus();
        }
      } catch (err) {
        set({ actionError: err?.message || '取消请求失败' });
        void get().loadInstallerStatus();
      }
    },

    activateManaged: async (preferOverSystem = true) => {
      set({ activating: true, actionError: null });
      try {
        const res = await fetch('/api/cli-installer/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preferOverSystem: Boolean(preferOverSystem) }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          set({ actionError: data?.error || `切换失败 (HTTP ${res.status})` });
          return { ok: false, error: data?.error };
        }
        await handleInstallTerminalRefresh();
        return { ok: true, data };
      } catch (err) {
        set({ actionError: err?.message || '切换失败' });
        return { ok: false, error: err?.message };
      } finally {
        set({ activating: false });
      }
    },

    uninstallManaged: async () => {
      set({ uninstalling: true, actionError: null });
      try {
        const res = await fetch('/api/cli-installer/managed', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          set({ actionError: data?.error || `卸载失败 (HTTP ${res.status})` });
          return { ok: false, error: data?.error };
        }
        set({ job: DEFAULT_JOB, fallbackNotice: null });
        await handleInstallTerminalRefresh();
        return { ok: true, data };
      } catch (err) {
        set({ actionError: err?.message || '卸载失败' });
        return { ok: false, error: err?.message };
      } finally {
        set({ uninstalling: false });
      }
    },

    openWizardManual: (initialStep = null) => {
      const curOb = get().onboardingStatus;
      const nextStep = initialStep === 1 || initialStep === 2
        ? initialStep
        : (curOb?.cliReady ? 2 : 1);
      // 手动重开不改写后端持久化 dismissed/completed 状态
      set({
        wizardOpen: true,
        manualReopen: true,
        step: nextStep,
        bgNotice: false,
      });
      void get().loadOnboardingStatus({ autoOpen: false });
    },

    closeWizardSessionOnly: () => {
      const running = get().job?.status === 'running';
      set({
        wizardOpen: false,
        bgNotice: running,
      });
    },

    dismissWizard: async (mode = 'dismiss') => {
      const { manualReopen, onboardingStatus, job } = get();
      const running = job?.status === 'running';
      // 手动重开关闭，或非本机只读会话点击稍后配置：只关前端内存态，不写后端 dismissed
      if ((manualReopen && mode === 'dismiss') || onboardingStatus?.localInstallAllowed === false) {
        set({ wizardOpen: false, bgNotice: running });
        return true;
      }
      set({ wizardOpen: false, bgNotice: running });
      try {
        const res = await fetch('/api/onboarding/dismiss', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode }),
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (data) {
            set((s) => ({
              onboardingStatus: s.onboardingStatus
                ? {
                    ...s.onboardingStatus,
                    completed: Boolean(data.completed),
                    dismissed: Boolean(data.dismissed),
                    shouldShow: false,
                  }
                : s.onboardingStatus,
            }));
          }
        }
      } catch {}
      return true;
    },

    /** r398 M2: 认证切域/登出时关闭 SSE 进度流并复位开箱向导与安装器内存态。 */
    reset: () => {
      closeActiveEventSource();
      set({
        wizardOpen: false,
        manualReopen: false,
        step: 1,
        statusLoaded: false,
        onboardingStatus: null,
        installerStatus: null,
        mirrorsData: null,
        probing: false,
        selectedSource: 'auto',
        job: DEFAULT_JOB,
        fallbackNotice: null,
        streamConnected: false,
        bgNotice: false,
        actionError: null,
        activating: false,
        uninstalling: false,
      });
    },
  };
});

// r327: 监听跨组件/跨标签页（WS cli-installer-changed 与 updateStore 卸载）的 CLI 状态变更事件，
// 卸载后立刻重置陈旧 done job（消除切回 EnvCheckPanel 反复触发刷新）；来自服务端 WS 的变更同步联动
// 刷新 updateStore 的 ccInstalls 与 ccInfo（fromWs 隔离客户端自发事件，零循环风险）。
export function handleCliStatusChangedEvent(detail) {
  const action = detail?.action;
  const fromWs = detail?.fromWs === true;
  const state = useOnboardingStore.getState();
  const syncUpdateStoreFromWs = () => {
    if (!fromWs) return;
    try {
      const u = useUpdateStore.getState();
      void u.loadCcInstalls?.();
      void u.loadCcVersion?.();
    } catch {}
  };
  if (action === 'uninstalled') {
    if (state.job?.status !== 'running') {
      useOnboardingStore.setState({ job: DEFAULT_JOB, fallbackNotice: null });
    }
    void state.loadOnboardingStatus({ autoOpen: false });
    syncUpdateStoreFromWs();
    return;
  }
  if (action === 'installed' || action === 'activated') {
    if (state.job?.status !== 'running') {
      void state.loadOnboardingStatus({ autoOpen: false });
    }
    syncUpdateStoreFromWs();
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('cgui:cli-status-changed', (ev) => {
    handleCliStatusChangedEvent(ev?.detail);
  });
}
