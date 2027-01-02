import { create } from 'zustand';

// r62:断流自动续看的次数上限(防 attach 也一断就重连的死循环)。
// 口径=【每轮更新总额】:成功续上不回充,只在用户新发起一轮更新时归零——是刻意取舍不是 bug
// (15s 心跳已消除主要断因,3 次总额只兜极端网络)。
export const UPDATE_STREAM_MAX_RECONNECT = 3;

// 安装方式中文标签(检测结果 method → 展示名)。brew 版本滞后,不作为切换目标。
export const METHOD_LABEL = {
  managed: '应用托管',
  npm: 'npm',
  native: '官方安装器',
  brew: 'Homebrew(版本滞后)',
  unknown: '未知',
};

// 自动选当前平台对应的安装包资产。
// 优先用 serverPlatform(后端 process.platform)— Tauri WebView2/WKWebView 的
// navigator.userAgent 在某些版本被改写过,光靠前端 UA 容易 miss。serverPlatform
// 是 Node 报告的 'darwin' / 'win32' / 'linux',绝对可靠。
export function pickAssetForPlatform(assets, serverPlatform) {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  let platform = serverPlatform;
  if (!platform && typeof navigator !== 'undefined') {
    const ua = (navigator.userAgent || '').toLowerCase();
    if (ua.includes('mac')) platform = 'darwin';
    else if (ua.includes('windows') || (navigator.platform || '').toLowerCase().includes('win')) platform = 'win32';
  }
  if (platform === 'darwin') return assets.find((a) => /\.dmg$/i.test(a.name)) || null;
  if (platform === 'win32') {
    return assets.find((a) => /x64-setup\.exe$/i.test(a.name))
      || assets.find((a) => /\.exe$/i.test(a.name))
      || assets.find((a) => /\.msi$/i.test(a.name)) || null;
  }
  return null;
}

// 把 serverPlatform + asset 文件名翻译成人类可读的"目标系统"标签,
// 让按钮文字明确告知用户下载的是哪个平台版本(避免 Intel Mac 用户误装 ARM 包等)。
export function describeAssetTarget(asset, serverPlatform) {
  if (!asset) return null;
  const name = (asset.name || '').toLowerCase();
  if (serverPlatform === 'darwin' || /\.dmg$/.test(name)) {
    if (name.includes('aarch64') || name.includes('arm64')) return 'Mac · Apple Silicon (M 芯片)';
    if (name.includes('x86_64') || name.includes('x64')) return 'Mac · Intel';
    return 'Mac';
  }
  if (serverPlatform === 'win32' || /\.(exe|msi)$/.test(name)) {
    const installer = /\.msi$/.test(name) ? 'MSI 安装包' : '安装程序';
    if (name.includes('x64')) return `Windows · x64 · ${installer}`;
    if (name.includes('arm64')) return `Windows · ARM64 · ${installer}`;
    return `Windows · ${installer}`;
  }
  if (serverPlatform === 'linux') return 'Linux';
  return null;
}

// 运行时外部依赖适配层：默认指向真实浏览器/Tauri 实现；支持依赖注入以便 Node 单测。
const defaultAdapters = {
  fetch: (...args) => globalThis.fetch(...args),
  confirmDialog: async (message, opts) => {
    const { confirmDialog } = await import('../utils/confirmDialog.jsx');
    return confirmDialog(message, opts);
  },
  checkTauriUpdate: async (opts) => {
    // 动态 import:浏览器环境没有 Tauri IPC,静态 import 会在非 Tauri 下直接崩。
    const { check } = await import('@tauri-apps/plugin-updater');
    return check(opts);
  },
  invokeTauri: async (cmd, args) => {
    // 改走 Rust 侧 restart_app 命令(杀 node 后端+app.restart()),绕开 process 插件在 remote
    // 上下文(http://127.0.0.1:<port>)的 ACL 门控。
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke(cmd, args);
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  reconnectBackoffMs: 500,
};

let _adapters = { ...defaultAdapters };

export function setUpdateStoreAdapters(overrides = null) {
  _adapters = overrides ? { ...defaultAdapters, ...overrides } : { ...defaultAdapters };
}

// 模块级单飞状态：确保流式消费/重连/对账/安装轮询与任何组件挂载生命周期彻底解耦。
let _ccStreamInFlight = false;
// 仅标记前端主动发起 POST /api/claude-update/stream 尚在途、服务端还未返回响应的窗口，
// 与被动 attach 续看退避解耦，避免服务端已空闲后仍被被动重连锁死重启。
let _ccStartPending = false;
let _restartInFlight = false;
let _reconcilePromise = null;
let _channelAlignFlight = { promise: null, force: false };
const reconnectRef = { current: 0 };
let _installPollTimer = null;
let _guiCheckSeq = 0;
let _ccCheckSeq = 0;
let _ccInstallsSeq = 0;
let _ccChannelSeq = 0;
let _channelAlignSeq = 0;
let _managedEventSource = null;
let _managedJobId = null;

function closeManagedEventSource() {
  if (_managedEventSource) {
    try { _managedEventSource.close(); } catch { /* ignore */ }
    _managedEventSource = null;
  }
  _managedJobId = null;
}

function dispatchRecheckUpdates() {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('cgui:recheck-updates'));
    }
  } catch { /* 非窗口环境 */ }
}

const initialState = {
  // CC-GUI 更新状态
  guiInfo: null,
  guiCheckStatus: 'idle', // idle | checking | ok | err
  guiCheckError: null,
  guiAu: { status: 'idle' }, // idle | checking | downloading | ready | none | fallback
  guiDl: { status: 'idle' }, // idle | downloading | done | err

  // Claude Code CLI 更新状态
  ccInfo: null,
  ccCheckStatus: 'idle', // idle | checking | ok | err
  ccLoadError: false,
  ccRunning: false,
  ccBusy: false,
  ccResult: null,
  ccLogLines: [],
  ccRestoredNote: null,
  ccInstalls: null,
  ccOverrideDead: null,
  ccOverridePaused: null,
  ccChannel: null,
  ccChannelExplicit: null,
  ccChannelLoaded: false,
  ccChannelNote: '',

  // 角标已完成/失败提示手动关闭标记
  cornerDismissed: false,
  // 最近一次重启被强阻断/失败的原因（供浮层内联展示，不依赖模态弹窗）
  lastRestartBlockReason: '',
};

export const useUpdateStore = create((set, get) => {
  const applyUpdateStatus = (d) => {
    if (!d) return;
    // 判官r62-P2③:对账拿到 done 也要熄更新红点(断流续看后这条路径概率升高)。
    if (d.status === 'done') {
      set({ ccResult: { ok: true, done: true }, cornerDismissed: false });
      dispatchRecheckUpdates();
    } else if (d.status === 'error' && d.error) {
      set({ ccResult: { ok: false, error: d.error }, cornerDismissed: false });
    }
    if (d.restored?.path) set({ ccRestoredNote: d.restored.path });
  };

  const pollForInstall = (method) => {
    if (_installPollTimer) clearInterval(_installPollTimer);
    let tries = 0;
    _installPollTimer = setInterval(async () => {
      if (++tries > 36) {
        clearInterval(_installPollTimer);
        _installPollTimer = null;
        return;
      }
      let list = [];
      try {
        list = (await (await _adapters.fetch('/api/claude-installs')).json()).installs || [];
      } catch { return; }
      const hit = list.find((i) => i.method === method && !i.broken);
      if (!hit) return;
      clearInterval(_installPollTimer);
      _installPollTimer = null;
      set({ ccInstalls: list });
      if (!hit.active) await get().switchCcActive(hit.path);
      else await get().checkCcUpdate();
      set({ ccResult: { ok: true, installedMethod: method }, cornerDismissed: false });
    }, 5000);
  };

  // r13-p2-21 / r22-③ / r252:应用级单飞流消费 —— 首次发起与「续看」共用同一条链路。
  const doUpdateStream = async ({ attach = false, allowCrossChannel = false, _reconnecting = false } = {}) => {
    if (_ccStreamInFlight && !_reconnecting) return;
    _ccStreamInFlight = true;
    const isStarting = !attach && !_reconnecting;
    if (isStarting) _ccStartPending = true;
    set({ ccRunning: true, ccBusy: true, cornerDismissed: false });
    if (!attach) reconnectRef.current = 0; // 新一轮更新,重连额度归零
    let sawFinal = false; // 本条流是否给出了结论(done/error)
    let handoffReconnect = false;
    try {
      // r26-C1:跨渠道确认回执随请求体下发;服务端无回执的裸调用一律拒绝(409/error 帧)。
      const r = await _adapters.fetch(
        attach ? '/api/claude-update/attach' : '/api/claude-update/stream',
        allowCrossChannel
          ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allowCrossChannel: true }) }
          : { method: 'POST' },
      );
      // 主动启动请求已到达服务端并拿到响应，后续运行态交由 /api/claude-update/status 权威对账。
      if (isStarting) _ccStartPending = false;
      if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const ln of lines) {
          if (!ln.trim()) continue;
          let ev;
          try { ev = JSON.parse(ln); } catch { continue; }
          if (ev.type === 'log') {
            set((s) => ({ ccLogLines: [...s.ccLogLines.slice(-200), ev.line] }));
          } else if (ev.type === 'start') {
            set((s) => ({
              ccLogLines: ev.attached && !_reconnecting
                ? [`$ ${ev.command}`]
                : [...s.ccLogLines, `$ ${ev.command}`],
            }));
          } else if (ev.type === 'error') {
            sawFinal = true;
            set({ ccResult: { ok: false, error: ev.error }, cornerDismissed: false });
          } else if (ev.type === 'override-restored') {
            set((s) => ({
              ccLogLines: [...s.ccLogLines, `✓ 已自动恢复你的手动指定:${ev.path}${ev.version ? ` (v${ev.version})` : ''}`],
              ccRestoredNote: ev.path || '',
            }));
            get().loadCcInstalls();
          } else if (ev.type === 'done') {
            sawFinal = true;
            // r34-③:done 无条件覆盖 result —— 服务端已在 done 帧带上 error,优先用它。
            set({
              ccResult: ev.code === 0
                ? { ok: true, done: true }
                : { ok: false, error: ev.error || `命令退出码 ${ev.code}（见下方日志)` },
              cornerDismissed: false,
            });
            // 更新成功后立刻重查并更新角标与版本信息。
            if (ev.code === 0) dispatchRecheckUpdates();
          }
        }
      }
      // r62/r252:无论是否 attach，流没给终态结论(!sawFinal)均走既有 /status 对账；
      // 对账若发现服务端仍在运行且未超重连上限，退避后自动 attach 续看。
      if (!sawFinal) {
        try {
          const d = await (await _adapters.fetch('/api/claude-update/status')).json();
          if (d?.running === true && reconnectRef.current < UPDATE_STREAM_MAX_RECONNECT) {
            reconnectRef.current += 1;
            set((s) => ({
              ccLogLines: [...s.ccLogLines, `连接中断,正在续看更新进度…(第 ${reconnectRef.current}/${UPDATE_STREAM_MAX_RECONNECT} 次)`],
            }));
            if (_adapters.reconnectBackoffMs > 0) await _adapters.sleep(_adapters.reconnectBackoffMs);
            handoffReconnect = true;
            return doUpdateStream({ attach: true, _reconnecting: true });
          }
          applyUpdateStatus(d);
        } catch {}
      }
    } catch (e) {
      // r62:断流 ≠ 更新失败。先自动改走【只续看、绝不 spawn】的 attach 通道对账,连不上 3 次才认输报错。
      if (reconnectRef.current < UPDATE_STREAM_MAX_RECONNECT) {
        reconnectRef.current += 1;
        set((s) => ({
          ccLogLines: [...s.ccLogLines, `连接中断,正在续看更新进度…(第 ${reconnectRef.current}/${UPDATE_STREAM_MAX_RECONNECT} 次)`],
        }));
        if (_adapters.reconnectBackoffMs > 0) await _adapters.sleep(_adapters.reconnectBackoffMs);
        handoffReconnect = true;
        return doUpdateStream({ attach: true, _reconnecting: true });
      }
      set({ ccResult: { ok: false, error: e.message || '请求失败' }, cornerDismissed: false });
    } finally {
      if (isStarting) _ccStartPending = false;
      if (!handoffReconnect) {
        _ccStreamInFlight = false;
        set({ ccBusy: false, ccRunning: false });
      }
    }
  };

  return {
    ...initialState,

    applyUpdateStatus,
    doUpdateStream,

    syncPollResults: ({ guiData, ccData } = {}) => {
      const patch = {};
      if (guiData && typeof guiData === 'object') {
        patch.guiInfo = guiData;
        if (guiData.error) {
          if (get().guiCheckStatus !== 'ok') {
            patch.guiCheckStatus = 'err';
            patch.guiCheckError = guiData.error;
          }
        } else {
          patch.guiCheckStatus = 'ok';
          patch.guiCheckError = null;
        }
      }
      if (ccData && typeof ccData === 'object') {
        patch.ccInfo = ccData;
        patch.ccLoadError = false;
        patch.ccCheckStatus = ccData.installed === false ? 'idle' : (ccData.error ? 'err' : 'ok');
      }
      if (Object.keys(patch).length > 0) set(patch);
    },

    fetchGuiVersionOnly: async () => {
      try {
        const d = await (await _adapters.fetch('/api/version-check')).json();
        set((s) => {
          if (s.guiCheckStatus === 'ok' || s.guiAu.status !== 'idle' || s.guiDl.status !== 'idle') {
            return { guiInfo: { ...(s.guiInfo || {}), ...d } };
          }
          return { guiInfo: { ...(s.guiInfo || {}), currentVersion: d.currentVersion } };
        });
      } catch {}
    },

    checkGuiUpdate: async () => {
      const seq = ++_guiCheckSeq;
      set({ guiCheckStatus: 'checking', guiCheckError: null });
      try {
        const r = await _adapters.fetch('/api/version-check');
        if (!r || ('ok' in r && !r.ok)) {
          const d = await r?.json?.().catch(() => ({})) || {};
          if (seq !== _guiCheckSeq) return;
          set({ guiCheckStatus: 'err', guiCheckError: d.error || `HTTP ${r?.status || 'ERR'}` });
          return;
        }
        const d = await r.json();
        if (seq !== _guiCheckSeq) return;
        if (d.error) {
          set((s) => ({
            guiCheckStatus: 'err',
            guiCheckError: d.error,
            guiInfo: { ...(s.guiInfo || {}), currentVersion: d.currentVersion ?? s.guiInfo?.currentVersion ?? null },
          }));
        } else {
          set({ guiCheckStatus: 'ok', guiCheckError: null, guiInfo: d });
        }
      } catch (e) {
        if (seq !== _guiCheckSeq) return;
        set({ guiCheckStatus: 'err', guiCheckError: e.message || '网络错误' });
      }
    },

    startGuiAutoUpdate: async () => {
      const { guiAu, guiInfo } = get();
      if (guiAu.status === 'checking' || guiAu.status === 'downloading') return;
      if (!guiInfo || guiInfo.localBuild === true) return;
      set({ guiAu: { status: 'checking' }, cornerDismissed: false });
      try {
        const update = await _adapters.checkTauriUpdate({
          ...(guiInfo?.proxy ? { proxy: guiInfo.proxy } : {}),
          timeout: 30000,
        });
        if (!update) {
          set({ guiAu: { status: 'none' } });
          return;
        }
        let received = 0;
        let total = 0;
        set({ guiAu: { status: 'downloading', percent: 0, received: 0, total: 0 } });
        await update.downloadAndInstall((ev) => {
          if (ev.event === 'Started') {
            total = ev.data.contentLength || 0;
          } else if (ev.event === 'Progress') {
            received += ev.data.chunkLength || 0;
            const pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
            set({ guiAu: { status: 'downloading', percent: pct, received, total } });
          } else if (ev.event === 'Finished') {
            set({ guiAu: { status: 'downloading', percent: 100, received, total } });
          }
        });
        set({ guiAu: { status: 'ready' }, cornerDismissed: false });
      } catch (e) {
        console.warn('[updater] 自动更新失败,回落手动下载流:', e);
        set({
          guiAu: { status: 'fallback', message: String(e?.message || e || '').slice(0, 200) },
          cornerDismissed: false,
        });
      }
    },

    startGuiDownload: async (assetArg) => {
      const { guiDl, guiInfo } = get();
      if (guiDl.status === 'downloading') return;
      if (!guiInfo || guiInfo.localBuild === true) return;
      const asset = assetArg || pickAssetForPlatform(guiInfo?.assets, guiInfo?.serverPlatform);
      if (!asset) return;
      set({
        guiDl: { status: 'downloading', percent: 0, received: 0, total: asset.size || 0 },
        cornerDismissed: false,
      });
      try {
        const r = await _adapters.fetch('/api/download-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: asset.url, filename: asset.name }),
        });
        const ct = r.headers.get('content-type') || '';
        if (!r.ok || !ct.includes('ndjson')) {
          const d = await r.json().catch(() => ({}));
          set({ guiDl: { status: 'err', message: d.error || `HTTP ${r.status}` }, cornerDismissed: false });
          return;
        }
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let final = null;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let ev;
            try { ev = JSON.parse(line); } catch { continue; }
            if (ev.type === 'progress') {
              const pct = ev.total > 0 ? Math.min(100, Math.round((ev.received / ev.total) * 100)) : 0;
              set({ guiDl: { status: 'downloading', percent: pct, received: ev.received, total: ev.total } });
            } else if (ev.type === 'done') {
              final = { status: 'done', path: ev.path, platform: ev.platform };
            } else if (ev.type === 'error') {
              final = { status: 'err', message: ev.error };
            }
          }
        }
        set({ guiDl: final || { status: 'err', message: '下载中断' }, cornerDismissed: false });
      } catch (e) {
        set({ guiDl: { status: 'err', message: e.message || '网络错误' }, cornerDismissed: false });
      }
    },

    restartGuiApp: async (opts = {}) => {
      if (_restartInFlight) return false;
      _restartInFlight = true;
      const silentDialog = opts?.silentDialog === true;
      const blockMsg = 'Claude Code 正在更新中，请等更新完成后再重启，避免中断导致 claude 路径失效。';
      const failCheckMsg = '无法确认 Claude Code 更新状态，为避免中断可能正在进行的 CLI 更新，暂未自动重启。请稍后重试。';
      try {
        set({ lastRestartBlockReason: '' });
        // r275: 前置检查主动发起 CLI 更新的启动在途窗口（_ccStartPending），
        // 堵住点击更新后服务端尚未落盘 running 态的竞态，同时避免被动 attach 续看退避锁死重启。
        if (_ccStartPending) {
          set({ lastRestartBlockReason: blockMsg });
          if (!silentDialog) await _adapters.confirmDialog(blockMsg, { confirmText: '知道了' });
          return false;
        }
        // r252/r275: 向服务端 /api/claude-update/status 实时对账（fail-closed：HTTP 非 ok、
        // 超时/网络异常或响应结构无效均不得放行重启；仅在 !_ccStartPending 且服务端明确非 running 时清理过期 ccRunning 放行）。
        let statusData = null;
        let checkFailed = false;
        try {
          const fetchOpts = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? { signal: AbortSignal.timeout(1500) }
            : undefined;
          const res = await _adapters.fetch('/api/claude-update/status', fetchOpts);
          if (!res || ('ok' in res && !res.ok)) {
            checkFailed = true;
          } else {
            statusData = await res.json();
          }
        } catch {
          checkFailed = true;
        }
        if (checkFailed || !statusData || typeof statusData !== 'object' || typeof statusData.running !== 'boolean') {
          set({ lastRestartBlockReason: failCheckMsg });
          if (!silentDialog) await _adapters.confirmDialog(failCheckMsg, { confirmText: '知道了' });
          return false;
        }
        if (_ccStartPending || statusData.running === true || statusData.status === 'running') {
          if (!_ccStartPending) get().reconcileCcUpdate();
          set({ lastRestartBlockReason: blockMsg });
          if (!silentDialog) await _adapters.confirmDialog(blockMsg, { confirmText: '知道了' });
          return false;
        }
        // 服务端明确确认 CLI 未在运行且无主动启动在途：同步清理过期残留的 ccRunning 标记后放行重启。
        if (get().ccRunning) {
          set({ ccRunning: false, ccBusy: false });
        }
        try {
          await _adapters.invokeTauri('restart_app');
          return true;
        } catch (e) {
          const quitHint = get().guiInfo?.serverPlatform === 'win32'
            ? '请手动完全退出桌面客户端再重新打开即可完成更新。'
            : '请手动完全退出 App(Cmd+Q)再重新打开即可完成更新。';
          const errMsg = '自动重启失败：' + String(e?.message || e) + `\n\n更新其实已下载安装，${quitHint}`;
          set({ lastRestartBlockReason: errMsg });
          if (!silentDialog) {
            await _adapters.confirmDialog(errMsg, { confirmText: '知道了' });
          }
          return false;
        }
      } finally {
        _restartInFlight = false;
      }
    },

    loadCcVersion: async () => {
      const seq = ++_ccCheckSeq;
      try {
        const opts = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? { signal: AbortSignal.timeout(30000) }
          : undefined;
        const d = await (await _adapters.fetch('/api/claude-version-check', opts)).json();
        if (seq !== _ccCheckSeq) return;
        set({
          ccInfo: d,
          ccLoadError: false,
          ccCheckStatus: d.installed === false ? 'idle' : (d.error ? 'err' : 'ok'),
        });
      } catch {
        if (seq !== _ccCheckSeq) return;
        set({ ccLoadError: true });
      }
    },

    checkCcUpdate: async ({ withInstalls = true } = {}) => {
      const seq = ++_ccCheckSeq;
      set({ ccCheckStatus: 'checking', ccLoadError: false });
      try {
        const r = await _adapters.fetch('/api/claude-version-check');
        if (!r || ('ok' in r && !r.ok)) {
          const d = await r?.json?.().catch(() => ({})) || {};
          if (seq !== _ccCheckSeq) return;
          set((s) => ({
            ccCheckStatus: 'err',
            ccInfo: { ...(s.ccInfo || {}), error: d.error || `HTTP ${r?.status || 'ERR'}` },
          }));
          return;
        }
        const d = await r.json();
        if (seq !== _ccCheckSeq) return;
        set({
          ccInfo: d,
          ccCheckStatus: d.installed === false ? 'idle' : (d.error ? 'err' : 'ok'),
        });
      } catch (e) {
        if (seq !== _ccCheckSeq) return;
        set((s) => ({
          ccCheckStatus: 'err',
          ccInfo: { ...(s.ccInfo || {}), error: e.message || '网络错误' },
        }));
      }
      if (withInstalls) get().loadCcInstalls();
    },

    loadCcInstalls: async () => {
      const seq = ++_ccInstallsSeq;
      try {
        const d = await (await _adapters.fetch('/api/claude-installs')).json();
        if (seq !== _ccInstallsSeq) return;
        set((s) => ({
          ccInstalls: d.installs || [],
          ccOverrideDead: d.overrideDead ? { override: d.override || '' } : null,
          ccOverridePaused: d.overridePaused ? { path: d.overridePausedPath || '' } : null,
          ...(d.overrideRestored ? { ccRestoredNote: d.overrideRestoredPath || '' } : { ccRestoredNote: s.ccRestoredNote }),
        }));
      } catch {
        if (seq !== _ccInstallsSeq) return;
        set({ ccInstalls: [] });
      }
    },

    loadCcChannel: async () => {
      const seq = ++_ccChannelSeq;
      try {
        const r = await _adapters.fetch('/api/claude-update-channel');
        if (seq !== _ccChannelSeq) return { ok: false, stale: true };
        if (!r || ('ok' in r && !r.ok)) {
          return { ok: false, error: `HTTP ${r?.status || 'ERR'}` };
        }
        const d = await r.json();
        if (seq !== _ccChannelSeq) return { ok: false, stale: true };
        const explicit = d?.explicit ?? null;
        const channel = d?.channel || get().ccChannel;
        set({
          ccChannel: channel,
          ccChannelExplicit: explicit,
          ccChannelLoaded: true,
        });
        return { ok: true, channel, explicit };
      } catch (e) {
        if (seq !== _ccChannelSeq) return { ok: false, stale: true };
        return { ok: false, error: e?.message || '读取更新渠道失败' };
      }
    },

    pickCcChannel: async (ch, opts = {}) => {
      const seq = ++_ccChannelSeq;
      const prevExplicit = get().ccChannelExplicit;
      set({ ccChannelNote: '' });
      try {
        const r = await _adapters.fetch('/api/claude-update-channel', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channel: ch }),
        });
        const d = await r?.json?.().catch(() => ({})) || {};
        if (seq !== _ccChannelSeq) return { ok: false, stale: true };
        if (!r || ('ok' in r && !r.ok) || d?.ok === false) {
          set({ ccChannelExplicit: prevExplicit });
          return { ok: false, error: d?.error || `HTTP ${r?.status || 'ERR'}` };
        }
        set({
          ccChannelExplicit: ch,
          ccChannelLoaded: true,
          ...(d?.channel !== undefined ? { ccChannel: d.channel } : {}),
        });
        if (d?.channelInstallMissing) {
          set({
            ccChannelNote: `本机未检测到${ch === 'npm' ? ' npm ' : '原生'}渠道的 claude 安装,继续使用当前安装。若需切换,请在下方安装列表选择或以该方式安装。`,
          });
        }
        if (opts?.skipRefresh !== true) {
          get().checkCcUpdate();
          get().loadCcInstalls();
        }
        return { ok: true, data: d };
      } catch (e) {
        if (seq !== _ccChannelSeq) return { ok: false, stale: true };
        set({ ccChannelExplicit: prevExplicit });
        return { ok: false, error: e?.message || '网络错误' };
      }
    },

    // r325b E.2: 存量显式更新渠道单飞自动复位（绝不静默吞 GET/PUT 错；force: true 不复用非 force 旧在飞 Promise；
    // 双序列号守卫防止慢旧 GET 200 乱序覆写状态或触发过期二次 PUT）
    ensureCcAutoChannelAligned: async ({ force = false, afterSwitch = false } = {}) => {
      if (_channelAlignFlight.promise && (!force || _channelAlignFlight.force)) {
        return _channelAlignFlight.promise;
      }
      const alignSeq = ++_channelAlignSeq;
      const run = (async () => {
        let st = get();
        if (!st.ccChannelLoaded || force) {
          const loaded = await get().loadCcChannel();
          if (loaded?.stale || alignSeq !== _channelAlignSeq) {
            return { ok: false, reset: false, stale: true };
          }
          st = get();
          if (!loaded?.ok || !st.ccChannelLoaded) {
            const detail = loaded?.error || '未能读取更新渠道配置';
            const msg = afterSwitch
              ? `安装方式已切但未能确认旧渠道偏好状态，请点重试后再检查/更新（${detail}）`
              : `无法读取历史更新渠道配置（${detail}），请先重试后再检查或更新`;
            return { ok: false, reset: false, error: msg };
          }
        }
        if (alignSeq !== _channelAlignSeq) {
          return { ok: false, reset: false, stale: true };
        }
        if (st.ccChannelExplicit === null) {
          return { ok: true, reset: false };
        }
        const res = await get().pickCcChannel(null, { skipRefresh: true });
        if (res?.stale || alignSeq !== _channelAlignSeq) {
          return { ok: false, reset: false, stale: true };
        }
        if (!res?.ok) {
          const detail = res?.error || '未能重置旧更新渠道';
          const msg = afterSwitch
            ? `安装方式已切但旧渠道偏好解绑失败，请点重试后再检查/更新（${detail}）`
            : `历史显式更新渠道自动恢复「跟随安装方式」失败（${detail}），请先重试后再检查或更新`;
          return { ok: false, reset: false, error: msg };
        }
        return { ok: true, reset: true };
      })();
      _channelAlignFlight = { promise: run, force: Boolean(force) };
      try {
        return await run;
      } finally {
        if (_channelAlignFlight.promise === run) {
          _channelAlignFlight = { promise: null, force: false };
        }
      }
    },

    switchCcActive: async (path) => {
      set({ ccBusy: true });
      try {
        const r = await _adapters.fetch('/api/claude-active', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path }),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.error || 'HTTP ' + r.status);
        }
        await get().loadCcInstalls();
        await get().checkCcUpdate();
      } catch (e) {
        set({ ccResult: { ok: false, error: e.message || '切换失败' } });
      }
      if (!get().ccRunning) set({ ccBusy: false });
    },

    activateManagedCli: async (preferOverSystem = true) => {
      set({ ccBusy: true });
      try {
        const r = await _adapters.fetch('/api/cli-installer/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preferOverSystem: Boolean(preferOverSystem) }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status);
        await get().loadCcInstalls();
        await get().checkCcUpdate();
        dispatchRecheckUpdates();
      } catch (e) {
        set({ ccResult: { ok: false, error: e.message || '切换托管版失败' } });
      }
      if (!get().ccRunning) set({ ccBusy: false });
    },

    uninstallManagedCli: async () => {
      const ok = await _adapters.confirmDialog(
        '确定卸载应用托管安装的 Claude Code CLI？\n\n仅移除 ~/.claude-gui/cli 下的托管版本，不会触碰你系统原有的 CLI 安装。',
        { danger: true, confirmText: '卸载托管版', cancelText: '取消', testId: 'uninstall-managed-cli-confirm' },
      );
      if (!ok) return false;
      set({ ccBusy: true, ccResult: null });
      try {
        const r = await _adapters.fetch('/api/cli-installer/managed', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status);
        await get().loadCcInstalls();
        await get().checkCcUpdate();
        dispatchRecheckUpdates();
        try {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('cgui:cli-status-changed', { detail: { action: 'uninstalled' } }));
          }
        } catch {}
        return true;
      } catch (e) {
        set({ ccResult: { ok: false, error: e.message || '卸载托管版失败' } });
        return false;
      } finally {
        if (!get().ccRunning) set({ ccBusy: false });
      }
    },

    pauseCcOverride: async () => {
      set({ ccBusy: true });
      try {
        const r = await _adapters.fetch('/api/claude-active', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pause: true }),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.error || 'HTTP ' + r.status);
        }
        await get().loadCcInstalls();
        await get().checkCcUpdate();
      } catch (e) {
        set({ ccResult: { ok: false, error: e.message || '暂停失败' } });
      }
      if (!get().ccRunning) set({ ccBusy: false });
    },

    startCcUpdate: async () => {
      if (get().ccRunning || _ccStreamInFlight) return;
      const state = get().ccInfo || {};
      // r395: 托管版（~/.claude-gui/cli）走内置免代理托管安装器闭环，严守 official-native 渠道隔离。
      if (state.method === 'managed') {
        let installSource = 'auto';
        try {
          const sr = await _adapters.fetch('/api/cli-installer/status');
          if (sr && (!('ok' in sr) || sr.ok)) {
            const sd = await sr.json().catch(() => null);
            const curSource = sd?.managed?.source || sd?.current?.source || null;
            if (curSource === 'official-native') installSource = 'official-native';
          }
        } catch { /* 读取状态失败时回落 auto（仅在国内 npm 镜像范围内自动选择） */ }
        const sourceTip = installSource === 'official-native'
          ? '保持官方原生来源'
          : '免代理国内镜像优先';
        if (!(await _adapters.confirmDialog(`将通过应用内置托管安装器（${sourceTip}）更新托管版 Claude Code 到 v${state.latestVersion || '最新'}，进度实时显示在下方。\n更新期间请勿在 GUI 内发消息（Windows 会锁住 claude.exe 导致覆盖失败）。确定继续?`))) return;
        if (get().ccRunning || _ccStreamInFlight) return;
        _ccStreamInFlight = true;
        set({
          ccBusy: true,
          ccRunning: true,
          ccResult: null,
          ccLogLines: [`[managed] 正在启动托管版更新 (source=${installSource})…`],
          cornerDismissed: false,
        });
        const finishManaged = (result, refresh = false) => {
          closeManagedEventSource();
          _ccStreamInFlight = false;
          set({ ccRunning: false, ccBusy: false, ccResult: result, cornerDismissed: false });
          if (refresh) {
            void get().loadCcInstalls();
            void get().checkCcUpdate();
            dispatchRecheckUpdates();
          }
        };
        try {
          const r = await _adapters.fetch('/api/cli-installer/install', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              source: installSource,
              activate: true,
              autoFallback: installSource !== 'official-native',
            }),
          });
          const d = await r?.json?.().catch(() => ({})) || {};
          if (!r || ('ok' in r && !r.ok) || d?.ok === false || !d?.jobId) {
            finishManaged({ ok: false, error: d?.error || `HTTP ${r?.status || 'ERR'}` });
            return;
          }
          const jobId = d.jobId;
          if (typeof EventSource === 'undefined') {
            finishManaged({ ok: false, error: '当前环境不支持进度流（EventSource）' });
            return;
          }
          closeManagedEventSource();
          const es = new EventSource(`/api/cli-installer/stream?jobId=${encodeURIComponent(jobId)}`);
          _managedEventSource = es;
          _managedJobId = jobId;
          const parseEv = (e) => { try { return JSON.parse(e.data); } catch { return null; } };
          const appendLine = (line) => {
            if (!line) return;
            set((s) => ({ ccLogLines: [...s.ccLogLines.slice(-200), line] }));
          };
          es.addEventListener('stage', (e) => {
            const p = parseEv(e);
            if (!p) return;
            const src = p.sourceLabel || p.resolvedSource || '';
            appendLine(`[${p.stage || 'stage'}]${src ? ` ${src}` : ''}${p.version ? ` v${p.version}` : ''}`);
          });
          es.addEventListener('progress', (e) => {
            const p = parseEv(e);
            if (!p) return;
            if (typeof p.percent === 'number' && p.percent % 20 === 0) {
              appendLine(`[download] ${p.percent}%`);
            }
          });
          es.addEventListener('fallback', (e) => {
            const p = parseEv(e);
            if (!p) return;
            appendLine(`[fallback] ${p.from || ''} → ${p.to || ''} ${p.reason || ''}`.trim());
          });
          es.addEventListener('done', (e) => {
            const p = parseEv(e);
            appendLine(`✓ 托管版更新完成${p?.version ? ` (v${p.version})` : ''}`);
            finishManaged({ ok: true, done: true }, true);
          });
          es.addEventListener('cancelled', () => {
            appendLine('已取消托管版更新');
            finishManaged({ ok: false, error: '已取消更新' });
          });
          es.addEventListener('error', (e) => {
            if (e && typeof e.data === 'string' && e.data) {
              const p = parseEv(e);
              finishManaged({ ok: false, error: p?.error || '托管版更新失败' });
              return;
            }
            if (_managedEventSource === es && (typeof EventSource === 'undefined' || es.readyState === EventSource.CLOSED)) {
              finishManaged({ ok: false, error: '更新进度流连接已断开，请重新检查更新状态' });
            }
          });
        } catch (e) {
          finishManaged({ ok: false, error: e?.message || '托管版更新启动失败' });
        }
        return;
      }
      // r26-C1:跨渠道(显式 npm 渠道 × 非 npm 安装)先明示再确认 —— 裸跑会把更新
      // 写进 npm 前缀的另一份安装,PATH 里先生效的仍是当前安装(假成功)。
      if (state.crossChannel) {
        if (!(await _adapters.confirmDialog(`你选择的更新渠道(npm)与当前安装方式(${METHOD_LABEL[state.method] || state.method || '未知'})不一致:将安装到 npm 全局前缀,与当前安装是两份;PATH 里先生效的仍是当前安装(更新后这里显示的版本可能不变)。\n更新将安装 npm 渠道的最新版,该版本号可能与上方显示的版本号不同(上方比对的是当前安装所属渠道)。\n建议先把更新渠道改回「跟随安装方式」。\n更新期间请勿在 GUI 内发消息(Windows 会重新锁住 claude.exe,导致覆盖失败)。仍要继续吗?`))) return;
        if (get().ccRunning || _ccStreamInFlight) return;
        set({ ccBusy: true, ccResult: null, ccLogLines: [], cornerDismissed: false });
        return doUpdateStream({ allowCrossChannel: true });
      }
      const cmd = state.updateCommand || 'claude upgrade';
      if (!(await _adapters.confirmDialog(`将在应用内运行【${cmd}】更新 Claude Code 到 v${state.latestVersion}（安装方式：${state.method || '未知'}），进度实时显示在下方。\n更新在后台进行:关掉这个面板不会中断,回来还能接着看进度。\n更新期间请勿在 GUI 内发消息(Windows 会重新锁住 claude.exe,导致覆盖失败)。\n（墙内需已开系统代理;若卡住可点"改用终端"。）确定继续?`))) return;
      if (get().ccRunning || _ccStreamInFlight) return;
      set({ ccBusy: true, ccResult: null, ccLogLines: [], cornerDismissed: false });
      return doUpdateStream();
    },

    cancelCcUpdate: async () => {
      if (!(await _adapters.confirmDialog('终止正在进行的更新?\n下载/解压到一半被终止可能留下半成品安装(claude 暂时不可用),重新运行一次更新即可补齐。', { danger: true }))) return;
      if (_managedJobId) {
        const jobId = _managedJobId;
        try {
          await _adapters.fetch('/api/cli-installer/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobId }),
          });
        } catch (e) {
          set({ ccResult: { ok: false, error: e.message || '终止请求失败' } });
          return;
        } finally {
          closeManagedEventSource();
          _ccStreamInFlight = false;
          set({ ccRunning: false, ccBusy: false });
        }
        return;
      }
      try {
        const d = await (await _adapters.fetch('/api/claude-update/cancel', { method: 'POST' })).json();
        if (!d?.cancelled) {
          set({ ccResult: { ok: false, error: '没有正在进行的更新(可能已经结束)。' } });
        } else if (d.deferred) {
          set((s) => ({
            ccLogLines: [...s.ccLogLines, '已记下取消:更新进程尚未启动,将在启动前中止(不会有半成品)。'],
          }));
        }
      } catch (e) {
        set({ ccResult: { ok: false, error: e.message || '终止请求失败' } });
      }
    },

    startCcUpdateTerminal: async () => {
      set({ ccBusy: true, ccResult: null, cornerDismissed: false });
      try {
        const d = await (await _adapters.fetch('/api/claude-update', { method: 'POST' })).json();
        set({ ccResult: d });
      } catch (e) {
        set({ ccResult: { ok: false, error: e.message || '请求失败' } });
      }
      if (!get().ccRunning) set({ ccBusy: false });
    },

    installCc: async (method = 'npm', isSwitch = false) => {
      const state = get().ccInfo || {};
      const label = method === 'npm'
        ? 'npm install -g @anthropic-ai/claude-code --allow-scripts=@anthropic-ai/claude-code(需 Node ≥ 20)'
        : '官方安装器(irm claude.ai/install.ps1 | iex / curl claude.ai/install.sh | bash)';
      const msg = isSwitch
        ? `将打开终端以【${label}】重新安装 Claude Code,把安装方式从「${METHOD_LABEL[state.method] || state.method || '未知'}」切换为「${METHOD_LABEL[method]}」。\n安装需联网访问 npm / claude.ai —— 墙内请先开代理(Clash 等开启系统代理)。\n完成后回来点"检查更新"重新识别;若仍显示旧方式,是 PATH 里旧安装更靠前所致(旧的不会被自动删除)。确定继续?`
        : `将打开终端运行【${label}】安装 Claude Code。\n安装需联网访问 npm / claude.ai —— 墙内请先开代理(Clash 等开启系统代理)。\n请在弹出的终端里查看进度,完成后回来点"检查更新"。确定继续?`;
      if (!(await _adapters.confirmDialog(msg))) return;
      set({ ccBusy: true, ccResult: null, cornerDismissed: false });
      try {
        const d = await (await _adapters.fetch('/api/claude-install', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method }),
        })).json();
        set({ ccResult: d });
        if (d.ok) pollForInstall(method);
      } catch (e) {
        set({ ccResult: { ok: false, error: e.message || '请求失败' } });
      }
      if (!get().ccRunning) set({ ccBusy: false });
    },

    reconcileCcUpdate: () => {
      if (_ccStreamInFlight) return Promise.resolve();
      if (_reconcilePromise) return _reconcilePromise;
      _reconcilePromise = (async () => {
        try {
          const d = await (await _adapters.fetch('/api/claude-update/status')).json();
          // r252:await 期间若已由 startCcUpdate 启动新一轮更新流，立即放弃旧对账，避免覆盖新日志/结果。
          if (!d || _ccStreamInFlight) return;
          if (d.running) {
            set({ ccBusy: true, cornerDismissed: false });
            doUpdateStream({ attach: true });
            return;
          }
          if (Array.isArray(d.log) && d.log.length) {
            set({ ccLogLines: d.log.slice(-200) });
          }
          applyUpdateStatus(d);
        } catch {} finally {
          _reconcilePromise = null;
        }
      })();
      return _reconcilePromise;
    },

    dismissCornerFinished: () => {
      const { guiDl, guiAu } = get();
      const patch = { cornerDismissed: true, ccResult: null };
      if (guiDl.status === 'done' || guiDl.status === 'err') patch.guiDl = { status: 'idle' };
      if (guiAu.status === 'fallback' || guiAu.status === 'none') patch.guiAu = { status: 'idle' };
      set(patch);
    },

    resetForTests: () => {
      closeManagedEventSource();
      _ccStreamInFlight = false;
      _ccStartPending = false;
      _restartInFlight = false;
      _reconcilePromise = null;
      _channelAlignFlight = { promise: null, force: false };
      _guiCheckSeq = 0;
      _ccCheckSeq = 0;
      _ccInstallsSeq = 0;
      _ccChannelSeq = 0;
      _channelAlignSeq = 0;
      reconnectRef.current = 0;
      if (_installPollTimer) {
        clearInterval(_installPollTimer);
        _installPollTimer = null;
      }
      set({ ...initialState });
    },
    reset: () => {
      get().resetForTests();
    },
  };
});

// r275: 双链路软件更新状态摘要纯函数（严格按方案 §4.2 8 级优先级真值表）。
// 纯函数，无 DOM/React 依赖，Node 单测可直接导入验证。
export function summarizeDualUpdateStatus(state = {}, currentVersion = '') {
  const s = state && typeof state === 'object' ? state : {};
  const guiInfo = s.guiInfo || null;
  const guiCheckStatus = s.guiCheckStatus || 'idle';
  const guiAu = s.guiAu || { status: 'idle' };
  const guiDl = s.guiDl || { status: 'idle' };
  const ccInfo = s.ccInfo || null;
  const ccCheckStatus = s.ccCheckStatus || 'idle';
  const ccRunning = Boolean(s.ccRunning);
  const ccResult = s.ccResult ?? null;
  const cornerDismissed = Boolean(s.cornerDismissed);
  const updateNotice = s.updateNotice || null;

  const isLocalBuild = guiInfo?.localBuild === true;

  const guiDownloadingObj = guiAu.status === 'downloading'
    ? guiAu
    : (guiDl.status === 'downloading' ? guiDl : null);

  let guiPercent = null;
  let guiHasTotal = false;
  if (!isLocalBuild && guiDownloadingObj) {
    const total = Number(guiDownloadingObj.total);
    const rawPct = Number(guiDownloadingObj.percent);
    if (Number.isFinite(total) && total > 0) {
      guiHasTotal = true;
      guiPercent = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, Math.round(rawPct))) : 0;
    } else if (guiDownloadingObj.total === undefined && Number.isFinite(rawPct) && rawPct > 0) {
      guiHasTotal = true;
      guiPercent = Math.max(0, Math.min(100, Math.round(rawPct)));
    }
  }

  // localBuild === true 时 GUI 链路不对外报公开包更新或下载失败（点开浮层内展示本地构建提示）
  const guiEffective = isLocalBuild
    ? { activeDl: false, checking: false, ready: false, failed: false, available: false }
    : {
        activeDl: Boolean(guiDownloadingObj),
        checking: guiAu.status === 'checking' || guiCheckStatus === 'checking',
        ready: guiAu.status === 'ready',
        failed: !cornerDismissed && (guiDl.status === 'err' || guiAu.status === 'fallback'),
        available: Boolean(guiInfo?.hasUpdate) || Boolean(updateNotice?.gui),
      };

  const cliRunning = ccRunning;
  const cliChecking = ccCheckStatus === 'checking';
  const cliFailed = !cornerDismissed && ccResult != null && ccResult.ok === false;
  const cliAvailable = Boolean(ccInfo?.hasUpdate) || Boolean(updateNotice?.cc);

  const rawVer = String(currentVersion || guiInfo?.currentVersion || '').trim().replace(/^v/i, '');
  const versionText = rawVer || '0.0.0';
  const compactVersion = rawVer ? (rawVer.split('.').pop() || rawVer) : 'ver';

  // 优先级 1：双链路同时下载/更新中（绝不编造合并百分比）
  if (guiEffective.activeDl && cliRunning) {
    return {
      priority: 1,
      kind: 'both-updating',
      label: '更新中 · 2',
      compactLabel: '·2',
      tone: 'accent',
      icon: 'spin',
      percent: null,
      guiActive: true,
      cliActive: true,
    };
  }

  // 优先级 2a：仅 GUI 下载中（无总量显「下载中」）
  if (guiEffective.activeDl && !cliRunning) {
    return {
      priority: '2a',
      kind: 'gui-downloading',
      label: guiHasTotal && guiPercent !== null ? `下载 ${guiPercent}%` : '下载中',
      compactLabel: guiHasTotal && guiPercent !== null ? `${guiPercent}%` : '',
      tone: 'accent',
      icon: 'spin',
      percent: guiHasTotal ? guiPercent : null,
      guiActive: true,
      cliActive: false,
    };
  }

  // 优先级 2b：仅 CLI 更新中
  if (!guiEffective.activeDl && cliRunning) {
    return {
      priority: '2b',
      kind: 'cli-updating',
      label: '更新中',
      compactLabel: '',
      tone: 'accent',
      icon: 'spin',
      percent: null,
      guiActive: false,
      cliActive: true,
    };
  }

  // 优先级 3：至少一链路检查中（双链同查亦显「检查中」）
  if (guiEffective.checking || cliChecking) {
    return {
      priority: 3,
      kind: 'checking',
      label: '检查中',
      compactLabel: '',
      tone: 'accent',
      icon: 'spin',
      percent: null,
      guiActive: guiEffective.checking,
      cliActive: cliChecking,
    };
  }

  // 优先级 4：GUI 待重启 + CLI 失败
  if (guiEffective.ready && cliFailed) {
    return {
      priority: 4,
      kind: 'attention-both',
      label: '待处理 · 2',
      compactLabel: '',
      tone: 'error',
      icon: 'alert',
      percent: null,
      guiActive: true,
      cliActive: true,
    };
  }

  // 优先级 5 / 5b：任一链路失败
  if (guiEffective.failed || cliFailed) {
    return {
      priority: 5,
      kind: 'error',
      label: '更新异常',
      compactLabel: '',
      tone: 'error',
      icon: 'alert',
      percent: null,
      guiActive: guiEffective.failed,
      cliActive: cliFailed,
    };
  }

  // 优先级 6：仅 GUI 待重启
  if (guiEffective.ready) {
    return {
      priority: 6,
      kind: 'ready',
      label: '待重启',
      compactLabel: '',
      tone: 'success',
      icon: 'restart',
      percent: null,
      guiActive: true,
      cliActive: false,
    };
  }

  // 优先级 7：至少一链有可用更新（localBuild 已在 guiEffective 排除）
  if (guiEffective.available || cliAvailable) {
    return {
      priority: 7,
      kind: 'available',
      label: '有更新',
      compactLabel: '',
      tone: 'accent',
      icon: 'download',
      percent: null,
      guiActive: guiEffective.available,
      cliActive: cliAvailable,
    };
  }

  // 优先级 8：空闲 / 已最新 / localBuild
  return {
    priority: 8,
    kind: 'idle',
    label: versionText,
    compactLabel: compactVersion,
    tone: 'muted',
    icon: 'none',
    percent: null,
    guiActive: false,
    cliActive: false,
  };
}

// 顶层具名导出，便于组件、App.jsx 与单测直接调用。
export const checkGuiUpdate = () => useUpdateStore.getState().checkGuiUpdate();
export const checkCcUpdate = (opts) => useUpdateStore.getState().checkCcUpdate(opts);
export const startGuiAutoUpdate = () => useUpdateStore.getState().startGuiAutoUpdate();
export const startGuiDownload = (asset) => useUpdateStore.getState().startGuiDownload(asset);
export const restartGuiApp = (opts) => useUpdateStore.getState().restartGuiApp(opts);
export const doUpdateStream = (opts) => useUpdateStore.getState().doUpdateStream(opts);
export const startCcUpdate = () => useUpdateStore.getState().startCcUpdate();
export const cancelCcUpdate = () => useUpdateStore.getState().cancelCcUpdate();
export const reconcileCcUpdate = () => useUpdateStore.getState().reconcileCcUpdate();
export const syncPollResults = (payload) => useUpdateStore.getState().syncPollResults(payload);
export const dismissCornerFinished = () => useUpdateStore.getState().dismissCornerFinished();
