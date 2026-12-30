import React, { useEffect, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Server, Package, FolderOpen, RefreshCw, Plug, Activity, Check, X, Plus, Pencil, Trash2, Zap, Download, ArrowLeft, LogIn, LogOut, Search, ChevronRight, MoreHorizontal, Shield } from './Icon.jsx';
import { BUILTIN_PLUGINS, pluginInstallErrorMessage, formatPluginReloadNotice } from '../utils/builtinPlugins.js';
import { GitPluginInstallSection } from './GitPluginInstallSection.jsx';
import { findBuiltinMcp } from '../utils/builtinMcpServers.js';
import { McpForm } from './McpForm.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { TOOL_TABS, readToolTab, writeToolTab } from '../utils/toolTabs.js';
import { isImeKeydown } from '../utils/imeGuard.js';
import { makeFetchGate } from '../utils/fetchGate.js';
import { fetchSwr, invalidateSwr, peekSwr } from '../utils/swrCache.js';
import { useStore } from '../stores/sessionStore.js';
import { notifyMcpjsonChanged, MCPJSON_STATE_LABEL, MCPJSON_VIA_LABEL, MCPJSON_DECISION_LABEL, mcpjsonDecisions, mcpjsonCommandLine } from '../utils/mcpjsonApproval.js'; // r249b
import { usePanelScope } from './PanelScopeContext.jsx';
import { formatPingDetail } from '../utils/mcpPingFormat.js';

function PingButton({ name, disabled = false, onLogin = null }) {
  const [state, setState] = useState(null); // null | 'busy' | 'ok' | 'mirror-ok' | 'needs-auth' | 'err'
  const [detail, setDetail] = useState('');
  const timerRef = useRef(null);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  const ping = async (e) => {
    e?.stopPropagation();
    if (disabled) return;
    clearTimeout(timerRef.current);
    setState('busy'); setDetail('');
    try {
      const r = await fetch(`/api/mcp/${encodeURIComponent(name)}/ping`);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setDetail((typeof d?.error === 'string' && d.error.trim()) || `HTTP ${r.status}`);
        setState('err');
      } else if (d.status === 'ok') {
        setDetail(formatPingDetail(d));
        setState(d.viaMirror ? 'mirror-ok' : 'ok');
        timerRef.current = setTimeout(() => setState(null), d.viaMirror ? 6000 : 3000);
      } else if (d.status === 'needs-auth' || d.needsAuth === true) {
        setDetail(formatPingDetail(d));
        setState('needs-auth');
      } else {
        setDetail(formatPingDetail(d));
        setState('err');
      }
    } catch (err) {
      setState('err'); setDetail(err.message);
    }
  };
  return (
    <span className="inline-flex">
      <button type="button" onClick={ping} disabled={disabled}
        title={disabled ? '公网受限模式已禁用探测' : (state === 'err' ? '连接失败 —— 见下方原因' : state === 'needs-auth' ? '需要完成浏览器 OAuth 授权登录' : '点击测试 MCP 服务器连通性 (ping)')}
        className={`p-1 rounded transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
          state === 'ok' || state === 'mirror-ok' ? 'text-success' :
          state === 'needs-auth' ? 'text-amber-700' :
          state === 'err' ? 'text-error' :
          state === 'busy' ? 'text-ink-muted' :
          'text-ink-faint hover:text-ink-muted'
        }`}>
        {state === 'busy' ? <Activity size={14} className="animate-pulse" />
          : state === 'ok' || state === 'mirror-ok' ? <Check size={14} />
          : state === 'needs-auth' ? <LogIn size={14} />
          : state === 'err' ? <X size={14} />
          : <Activity size={14} />}
      </button>
      {state === 'mirror-ok' && (
        <div className="absolute left-0 right-0 top-full mt-1 z-[60] rounded-lg border border-success/30 bg-canvas shadow-popover p-2.5"
          onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-success font-body">已自动通过国内镜像完成首次依赖拉取并连通</span>
            <button type="button" onClick={(e) => { e.stopPropagation(); setState(null); }} className="text-ink-faint hover:text-ink"><X size={14} /></button>
          </div>
        </div>
      )}
      {state === 'needs-auth' && (
        <div data-testid="mcp-ping-needs-auth" className="absolute left-0 right-0 top-full mt-1 z-[60] rounded-lg border border-amber-500/35 bg-canvas shadow-popover p-2.5 space-y-2"
          onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-amber-700 font-body font-medium">需要完成浏览器 OAuth 授权</span>
            <button type="button" onClick={(e) => { e.stopPropagation(); setState(null); }} className="text-ink-faint hover:text-ink"><X size={14} /></button>
          </div>
          {onLogin && (
            <button
              type="button"
              disabled={disabled}
              onClick={(e) => { e.stopPropagation(); setState(null); onLogin(); }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-on-accent bg-accent hover:bg-accent/90 transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <LogIn size={14} />立即去登录
            </button>
          )}
        </div>
      )}
      {state === 'err' && detail && (
        <div className="absolute left-0 right-0 top-full mt-1 z-[60] max-h-56 overflow-auto rounded-lg border border-error/30 bg-canvas shadow-popover p-2.5"
          onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-error font-body font-medium">连接失败原因</span>
            <button type="button" onClick={(e) => { e.stopPropagation(); setState(null); }} className="text-ink-faint hover:text-ink"><X size={14} /></button>
          </div>
          <pre className="text-[length:var(--fs-ui)] text-ink-soft font-mono whitespace-pre-wrap break-all leading-snug">{detail}</pre>
        </div>
      )}
    </span>
  );
}

// ariaChecked:开合要让读屏与验收用例读得到时传 true(工作区开关),加 role="switch" 与 aria-checked;不传则 DOM 同改前。
function Toggle({ enabled, onToggle, loading, disabled = false, testId, title, ariaChecked = false }) {
  const isDisabled = Boolean(loading || disabled);
  return (
    <button
      onClick={() => { if (!isDisabled) onToggle?.(); }}
      disabled={isDisabled}
      data-testid={testId}
      title={title}
      {...(ariaChecked ? { role: 'switch', 'aria-checked': enabled ? 'true' : 'false' } : {})}
      className={`relative w-9 h-5 rounded-full transition-colors shrink-0 overflow-hidden ${
        enabled ? 'bg-success' : 'bg-canvas-sunken'
      } ${isDisabled ? 'opacity-50 cursor-not-allowed' : ''}`}
    >
      <div
        className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow-panel transition-transform ${
          enabled ? 'translate-x-[18px]' : 'translate-x-0.5'
        }`}
      />
    </button>
  );
}

// r230:工作区开关与「在所有工作区停用」的文案(接口文件第三节原文)。
const WS_TITLE_ON = '在这个工作区停用(配置保留;终端里在这个工作区看到的也是停用)';
const WS_TITLE_OFF = '在这个工作区启用';
const WS_NO_CWD_HINT = '选择一个工作区后可在该工作区停用或启用';
const WS_SCOPE_TAG = { project: '项目', local: '本地' };
// 按服务器名存取的小表只认自有属性:名字可以是 __proto__、constructor 这类(接口 2.2 按普通名字处理)。
const ownGet = (obj, key) => (Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined);
const omitKey = (obj, key) => {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return obj;
  const next = { ...obj };
  delete next[key];
  return next;
};

const MCP_SWR_KEY = 'mcp:list';
const MCP_SWR_TTL_MS = 30_000;
const MCP_SYNC_BACKOFF_MS = [2000, 4000, 8000];

export function MCPPanel({ mode = 'all', isRestricted = false } = {}) {
  const remoteAuth = useStore((s) => s.remoteAuth);
  const effectiveRestricted = Boolean(isRestricted || !remoteAuth?.resolved || remoteAuth?.isLocal !== true);
  const initialMcpCache = peekSwr(MCP_SWR_KEY)?.data || null;
  const [servers, setServers] = useState(() => (Array.isArray(initialMcpCache?.mcpServers) ? initialMcpCache.mcpServers : []));
  const [plugins, setPlugins] = useState(() => (Array.isArray(initialMcpCache?.plugins) ? initialMcpCache.plugins : []));
  const [external, setExternal] = useState(() => (Array.isArray(initialMcpCache?.external) ? initialMcpCache.external : []));
  const [loading, setLoading] = useState(() => !initialMcpCache);
  const [syncing, setSyncing] = useState(() => Boolean(initialMcpCache?.syncing && !effectiveRestricted));
  const [error, setError] = useState(null);
  const [toggling, setToggling] = useState(null);
  const [pluginActioning, setPluginActioning] = useState(null); // 更新/卸载进行中的 plugin.name
  const [form, setForm] = useState(null); // null | { add:true } | srv对象 (编辑)
  const [restartHint, setRestartHint] = useState(false); // 增删改后提示生效时机
  // 添加后自动探测:null | { name, busy:true } | { name, detail }(失败详情,含子进程 stderr)
  const [probe, setProbe] = useState(null);
  // r16-5 / r352 M4: mode='mcp'|'plugins' 时由扩展中心壳层统一控制页签，避免多层套娃
  const [tabState, setTabState] = useState(() => readToolTab());
  const tab = mode === 'mcp' ? 'mcp' : mode === 'plugins' ? 'plugins' : tabState;
  const setTab = (id) => { setTabState(id); writeToolTab(id); };
  const isScopedMode = mode === 'mcp' || mode === 'plugins';
  const mounted = useRef(true);

  // r230:工作区开关(接口文件第三节)。当前工作区 = 侧栏选中的工作区;当前会话属于它时带上会话编号
  // (判断与 McpForm.jsx 的 toolsSessionId 相同,改一处要同步另一处)。
  // r275:若面板作用域已锁定项目，工作区与关联会话跟随锁定项目。
  const { isLocked, effectiveProject, effectiveSession } = usePanelScope();
  const selectedProjectPath = useStore((s) => s.selectedProject?.path) || '';
  const storeWsSessionId = useStore((s) => {
    const ss = s.selectedSession;
    const sp = s.selectedProject;
    if (!ss?.sessionId || !sp) return '';
    const same = (ss.projectHash && sp.hash && ss.projectHash === sp.hash) || (ss.projectPath && sp.path && ss.projectPath === sp.path);
    return same ? ss.sessionId : '';
  });
  const wsCwd = isLocked ? (effectiveProject?.path || '') : selectedProjectPath;
  const wsSessionId = isLocked ? (effectiveSession?.sessionId || '') : storeWsSessionId;
  // 最近一次采纳的 GET /api/mcp-workspace:{ cwd(发请求时的当前工作区), disabled, servers, error(列表上方显示的原因) }。
  const [wsState, setWsState] = useState(null);
  const [wsBusy, setWsBusy] = useState({});       // 进行中的停用 / 启用:JSON [cwd, 名字] → 目标 enabled
  const [wsErrors, setWsErrors] = useState({});   // 名字 → 「停用失败:…」/「启用失败:…」(卡片下方一行)
  const [moreOpen, setMoreOpen] = useState(null); // 打开着「⋯」菜单的服务器名
  const [allBusy, setAllBusy] = useState(null);   // 「在所有工作区停用」/「恢复」进行中的服务器名
  // 回应到达时拿来比对当前工作区:请求绑定发起时的工作区,变了就丢弃。
  const wsCwdRef = useRef(wsCwd);
  wsCwdRef.current = wsCwd;
  const wsSessionRef = useRef(wsSessionId);
  wsSessionRef.current = wsSessionId;
  // 只采纳最后发起的那次读取:先发的回来得晚,不能盖掉后发的(比如两张卡片先后停用,各自重读)。
  const wsReadSeq = useRef(0);
  const wsReady = !!wsCwd && wsState?.cwd === wsCwd;
  const wsDisabledSet = new Set(wsReady ? wsState.disabled : []);
  const wsPendingOf = (name) => ownGet(wsBusy, JSON.stringify([wsCwd, name]));
  // 进行中显示目标状态;否则按 2.1 的 disabled。
  const wsEnabledOf = (name) => {
    const pending = wsPendingOf(name);
    return typeof pending === 'boolean' ? pending : !wsDisabledSet.has(name);
  };

  // 读这个工作区的停用名单与连接状态(接口 2.1)。读失败:保留这个工作区上次读到的开合,列表上方显示原因。
  const readWsState = (cwd) => {
    // 公网受限模式下 $HOME 内工作区路径会被脱敏折叠为 ~/...，非绝对路径跳过本机工作区探测避免 400
    if (!cwd || !/^(?:\/|[A-Za-z]:[\\/])/.test(cwd)) {
      wsReadSeq.current += 1;
      setWsState(null);
      return;
    }
    const seq = ++wsReadSeq.current;
    const sid = wsSessionRef.current;
    const query = [`cwd=${encodeURIComponent(cwd)}`];
    if (sid) query.push(`sessionId=${encodeURIComponent(sid)}`);
    const stale = () => !mounted.current || seq !== wsReadSeq.current || wsCwdRef.current !== cwd;
    fetch(`/api/mcp-workspace?${query.join('&')}`)
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((typeof d.error === 'string' && d.error) || `HTTP ${r.status}`);
        if (stale()) return;
        setWsState({
          cwd,
          disabled: Array.isArray(d.disabled) ? d.disabled.filter((n) => typeof n === 'string') : [],
          servers: Array.isArray(d.servers) ? d.servers.filter((x) => x && typeof x.name === 'string' && x.name) : [],
          error: typeof d.error?.message === 'string' ? d.error.message : '',
          // r249b:.mcp.json 名单与批准状态({ servers:[{name, state, via?}], unparsable, target, commands });未信任时不用
          mcpjson: d.workspaceTrusted !== false && d.mcpjson && typeof d.mcpjson === 'object' ? d.mcpjson : null,
        });
      })
      .catch((err) => {
        if (stale()) return;
        const error = err?.message || String(err);
        setWsState((prev) => (prev?.cwd === cwd ? { ...prev, error } : { cwd, disabled: [], servers: [], error }));
      });
  };

  // r249b:批准 / 拒绝 / 撤销工作区 .mcp.json 里的一台(PUT /api/mcp-workspace/approval);请求绑定发起时的工作区。
  // 成功后先按回应改这一行,再重读这个工作区的状态,并通知同一页面的提示行重读;失败把原因放在卡片下方一行。
  const [approvalBusy, setApprovalBusy] = useState({}); // JSON [cwd, 名字] → true
  const handleDecision = async (name, decision) => {
    if (effectiveRestricted) return;
    const cwd = wsCwd;
    if (!cwd) return;
    const key = JSON.stringify([cwd, name]);
    if (ownGet(approvalBusy, key)) return;
    setWsErrors((m) => omitKey(m, name));
    setApprovalBusy((m) => ({ ...m, [key]: true }));
    let failure = '';
    let result = null;
    try {
      const r = await fetch('/api/mcp-workspace/approval', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd, name, decision }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && typeof d?.state === 'string') result = d;
      else failure = (typeof d?.error === 'string' && d.error) || `HTTP ${r.status}`;
    } catch (err) { failure = err?.message || String(err); }
    if (!mounted.current) return;
    setApprovalBusy((m) => omitKey(m, key));
    if (wsCwdRef.current === cwd) {
      if (failure) setWsErrors((m) => ({ ...m, [name]: `${MCPJSON_DECISION_LABEL[decision]}失败:${failure}` }));
      if (result) {
        setWsState((prev) => (prev?.cwd === cwd && prev.mcpjson ? {
          ...prev,
          mcpjson: { ...prev.mcpjson, servers: (prev.mcpjson.servers || []).map((x) => {
            if (x?.name !== name) return x;
            const next = { ...x, state: result.state, ...(result.via ? { via: result.via } : {}) };
            if (!result.via) delete next.via; // 新结果没有 via 时清掉原条目里的旧 via
            return next;
          }) },
        } : prev));
      }
      readWsState(cwd);
    }
    notifyMcpjsonChanged(cwd);
  };

  // 新添加的 server 自动 ping 一次:区分成功/镜像成功/needs-auth/失败
  const autoProbe = async (name) => {
    setProbe({ name, busy: true });
    try {
      const r = await fetch(`/api/mcp/${encodeURIComponent(name)}/ping`);
      const d = await r.json().catch(() => ({}));
      if (!mounted.current) return;
      if (!r.ok) {
        setProbe({ name, status: 'error', detail: (typeof d?.error === 'string' && d.error.trim()) || `HTTP ${r.status}` });
      } else if (d.status === 'ok') {
        if (d.viaMirror) {
          setProbe({ name, status: 'mirror-ok', detail: '已自动通过国内镜像完成首次依赖拉取并连通' });
        } else {
          setProbe(null);
        }
      } else if (d.status === 'needs-auth' || d.needsAuth === true) {
        setProbe({ name, status: 'needs-auth', detail: formatPingDetail(d) });
        setServers((prev) => prev.map((s) => (s.name === name ? { ...s, status: 'needs-auth' } : s)));
      } else {
        setProbe({ name, status: 'error', detail: formatPingDetail(d) });
      }
    } catch (err) {
      if (mounted.current) setProbe({ name, status: 'error', detail: err.message });
    }
  };

  // silent=true:不显示加载态,用于后台静默刷新(拉取后端补好的在线状态)。
  // force=true:?fresh=1 绕过后端 5min 缓存,手动「刷新」按钮用 —— 否则刚 `claude mcp add`
  // 的服务器要等缓存过期才出现(用户报「刷新看不到新加的 MCP」根因)。
  // r150 E3 / r150c M1:几次读取会同时在路上,回来的先后和发起的先后不一样,每次回来都要判一下还该不该采纳。
  // 判定在 utils/fetchGate.js(强制读取与读缓存的读取分开判)。上一版只有一个序号、谁最后发起谁算数:
  // 面板打开后 5 秒内点「刷新」,第 5 秒那次静默读取发起得更晚、回来得更早,「刷新」的结果反而被丢掉。
  const fetchGate = useRef(null);
  if (!fetchGate.current) fetchGate.current = makeFetchGate();
  const mcpAbortRef = useRef(null);
  const syncPollTimerRef = useRef(null);
  const syncPollAttemptRef = useRef(0);
  const restrictedRef = useRef(effectiveRestricted);
  restrictedRef.current = effectiveRestricted;

  const clearSyncFallbackPoll = () => {
    if (syncPollTimerRef.current) {
      clearTimeout(syncPollTimerRef.current);
      syncPollTimerRef.current = null;
    }
    syncPollAttemptRef.current = 0;
  };

  const applyMcpPayload = (data) => {
    if (!data || typeof data !== 'object') return;
    setServers(data.mcpServers || []);
    setPlugins(data.plugins || []);
    setExternal(data.external || []);
    const isSyncing = Boolean(data.syncing && !restrictedRef.current);
    setSyncing(isSyncing);
    if (!isSyncing) {
      clearSyncFallbackPoll();
    } else if (!syncPollTimerRef.current && syncPollAttemptRef.current < MCP_SYNC_BACKOFF_MS.length) {
      const delay = MCP_SYNC_BACKOFF_MS[syncPollAttemptRef.current];
      syncPollAttemptRef.current += 1;
      syncPollTimerRef.current = setTimeout(() => {
        syncPollTimerRef.current = null;
        if (!mounted.current || restrictedRef.current) return;
        invalidateSwr(MCP_SWR_KEY);
        void fetchData(true, false);
      }, delay);
    }
  };

  const fetchData = async (silent = false, force = false) => {
    const effectiveForce = Boolean(force && !restrictedRef.current);
    const ticket = fetchGate.current.begin({ fresh: effectiveForce });
    if (effectiveForce) {
      invalidateSwr(MCP_SWR_KEY);
    }
    const cached = !effectiveForce ? peekSwr(MCP_SWR_KEY)?.data : null;
    if (cached && !silent) {
      applyMcpPayload(cached);
      setLoading(false);
    } else if (!silent) {
      setLoading(true);
    }
    setError(null);
    mcpAbortRef.current?.abort();
    const ac = new AbortController();
    mcpAbortRef.current = ac;
    try {
      const data = await fetchSwr(
        MCP_SWR_KEY,
        async ({ signal }) => {
          const url = effectiveForce ? '/api/mcp?fresh=1' : '/api/mcp';
          const res = await fetch(url, { signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        },
        {
          ttlMs: MCP_SWR_TTL_MS,
          force: effectiveForce,
          signal: ac.signal,
          onBackgroundUpdate: (nextData) => {
            if (!mounted.current || ac.signal.aborted) return;
            if (fetchGate.current.accept(ticket)) {
              applyMcpPayload(nextData);
            }
          },
        },
      );
      if (!mounted.current || ac.signal.aborted) return;
      if (fetchGate.current.accept(ticket)) {
        applyMcpPayload(data);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || ac.signal.aborted) return;
      if (mounted.current && !silent) setError(err.message);
    }
    if (mounted.current && !silent) setLoading(false);
  };
  // 改了东西之后的重读(装 / 卸 / 更新插件、增删改 MCP、登录登出):先作废还在路上的读取 —— 它们读到的
  // 可能是改之前的状态,而且其中若有强制读取,它落地后会把这次重读(读缓存)的结果压掉。
  const pluginRefreshTimerRef = useRef(null);
  const pluginRefreshInFlightRef = useRef(null);
  const pluginRefreshPendingRef = useRef(false);

  const reloadAfterChange = (silent = false, force = false) => {
    fetchGate.current.invalidate();
    invalidateSwr(MCP_SWR_KEY);
    return fetchData(silent, force);
  };

  // r318: 插件变更与 cgui:plugins-changed 合并刷新（250ms 尾沿防抖 + in-flight 合并与在途补拉，并清旧内容缓存与重读工作区 MCP）。
  // supersede=true 用于主动写操作后：先作废变更前发出的旧在途读取，再发起最新刷新并覆写 in-flight 引用；
  // supersede=false 用于外部广播防抖合并：若已有在途请求则置位 pending，在当前请求收尾后自动静默补拉一次。
  const reloadPluginsMerged = ({ silent = false, force = true, supersede = false } = {}) => {
    setPluginContents({});
    if (wsCwdRef.current) readWsState(wsCwdRef.current);
    if (!supersede && pluginRefreshInFlightRef.current) {
      pluginRefreshPendingRef.current = true;
      return pluginRefreshInFlightRef.current;
    }
    if (supersede) pluginRefreshPendingRef.current = false;
    let tracked = null;
    tracked = reloadAfterChange(silent, force).finally(() => {
      if (pluginRefreshInFlightRef.current === tracked) {
        pluginRefreshInFlightRef.current = null;
        if (mounted.current && pluginRefreshPendingRef.current) {
          pluginRefreshPendingRef.current = false;
          void reloadPluginsMergedRef.current({ silent: true, force: true, supersede: true });
        }
      }
    });
    pluginRefreshInFlightRef.current = tracked;
    return tracked;
  };
  const reloadPluginsMergedRef = useRef(reloadPluginsMerged);
  reloadPluginsMergedRef.current = reloadPluginsMerged;

  useEffect(() => {
    mounted.current = true;
    void fetchData(Boolean(peekSwr(MCP_SWR_KEY)?.data), false);
    const onMcpSynced = () => {
      if (!mounted.current || restrictedRef.current) return;
      clearSyncFallbackPoll();
      setSyncing(false);
      invalidateSwr(MCP_SWR_KEY);
      void fetchData(true, false);
    };
    const onPluginsChanged = () => {
      if (restrictedRef.current) return;
      if (pluginRefreshTimerRef.current) clearTimeout(pluginRefreshTimerRef.current);
      pluginRefreshTimerRef.current = setTimeout(() => {
        pluginRefreshTimerRef.current = null;
        if (!mounted.current || restrictedRef.current) return;
        void reloadPluginsMergedRef.current({ silent: true, force: true, supersede: false });
      }, 250);
    };
    window.addEventListener('cgui:mcp-synced', onMcpSynced);
    window.addEventListener('cgui:plugins-changed', onPluginsChanged);
    return () => {
      mounted.current = false;
      mcpAbortRef.current?.abort();
      clearSyncFallbackPoll();
      pluginRefreshPendingRef.current = false;
      if (pluginRefreshTimerRef.current) clearTimeout(pluginRefreshTimerRef.current);
      window.removeEventListener('cgui:mcp-synced', onMcpSynced);
      window.removeEventListener('cgui:plugins-changed', onPluginsChanged);
    };
  }, []);

  // r230:打开面板、当前工作区变化时读一次工作区状态;切换工作区清掉卡片下方的失败提示。
  useEffect(() => {
    setWsErrors({});
    if (wsCwd) readWsState(wsCwd);
    else wsReadSeq.current += 1; // 没有当前工作区:还在路上的读取作废
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsCwd]);

  // 「⋯」菜单:点菜单以外的地方或按 Esc 收起。Esc 不再往外传,免得连面板一起关掉(同「添加插件」弹层)。
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e) => { if (!e.target?.closest?.('[data-mcp-more-menu]')) setMoreOpen(null); };
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      if (document.querySelector('[data-cgui-confirm]')) return;
      e.preventDefault();
      e.stopPropagation();
      setMoreOpen(null);
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onEsc, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onEsc, true);
    };
  }, [moreOpen]);

  // Toggle by name (not array index): the rendered list is sorted enabled-first,
  // so the map index no longer matches the state array index.
  const handleTogglePlugin = async (plugin) => {
    if (effectiveRestricted || !plugin) return;
    const { name } = plugin;
    const newEnabled = plugin.enabled === false;
    // r150 E3:作废还在路上的读取 —— 它读到的是切换之前的状态,回来会把下面的乐观更新盖掉。
    fetchGate.current.invalidate();
    setPlugins((prev) => prev.map((p) => p.name === name ? { ...p, enabled: newEnabled } : p));
    setToggling(name);
    const endpoint = newEnabled
      ? `/api/plugins/${encodeURIComponent(name)}/enable`
      : `/api/plugins/${encodeURIComponent(name)}/disable`;
    fetch(endpoint, { method: 'PUT' })
      .then((r) => { if (!r.ok) return r.json().then((e) => { throw new Error(e.error); }); })
      // r150 E3:切换成功后重读一次(静默、?fresh=1)。插件带来的 MCP 在「MCP 服务器」页签里,停用 / 启用
      // 一个插件,那边的列表也要跟着变;原来只改了本页的开关,MCP 列表要等用户手动点刷新。
      // 用 ?fresh=1:后端的缓存刚被这次切换作废,普通读取只有配置文件里的 MCP,插件带来的要等健康检查补。
      // 重读之前再作废一次:命令执行期间发起的读取(比如第 5 秒那次静默读取)读到的可能还是切换之前的状态。
      .then(() => {
        setPluginContents({});
        if (wsCwdRef.current) readWsState(wsCwdRef.current);
        pluginRefreshPendingRef.current = false;
        fetchGate.current.invalidate();
        let tracked = null;
        tracked = fetchData(true, true).finally(() => {
          if (pluginRefreshInFlightRef.current === tracked) {
            pluginRefreshInFlightRef.current = null;
            if (mounted.current && pluginRefreshPendingRef.current) {
              pluginRefreshPendingRef.current = false;
              void reloadPluginsMergedRef.current({ silent: true, force: true, supersede: true });
            }
          }
        });
        pluginRefreshInFlightRef.current = tracked;
      })
      .catch((err) => {
        console.error('Plugin toggle failed:', err);
        setPlugins((prev) => prev.map((p) => p.name === name ? { ...p, enabled: !newEnabled } : p));
        reloadAfterChange(true);   // 上面作废了在路上的读取,失败时补读一次拿回真实状态(命令可能其实已经生效)
      })
      .finally(() => setToggling(null));
  };

  // r230:工作区开关 → PUT /api/mcp-workspace(接口 2.2)。开 = 在这个工作区启用,关 = 停用;请求绑定发起时的工作区。
  // 进行中开关显示目标状态并带 disabled;失败回到原状态、卡片下方显示原因;成功与失败之后都重读一次 2.1。
  // 回应到达时当前工作区已变:丢弃,不改开关、不显示错误、不重读(新工作区按它自己的读取显示)。
  const handleToggle = async (srv) => {
    const cwd = wsCwdRef.current;
    if (effectiveRestricted || !srv || !cwd) return;
    const { name } = srv;
    const key = JSON.stringify([cwd, name]);
    const enabled = wsDisabledSet.has(name); // 现在停着 → 这次是启用
    setWsErrors((m) => omitKey(m, name));
    setWsBusy((m) => ({ ...m, [key]: enabled }));
    let failure = '';
    try {
      const sid = wsSessionRef.current;
      const r = await fetch('/api/mcp-workspace', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd, ...(sid ? { sessionId: sid } : {}), name, enabled }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        failure = (typeof d.error === 'string' && d.error) || `HTTP ${r.status}`;
      }
    } catch (err) {
      failure = err?.message || String(err);
    }
    if (!mounted.current) return;
    setWsBusy((m) => omitKey(m, key));
    if (wsCwdRef.current !== cwd) return;
    if (failure) {
      setWsErrors((m) => ({ ...m, [name]: `${enabled ? '启用失败' : '停用失败'}:${failure}` }));
    } else {
      setWsState((prev) => (prev?.cwd === cwd
        ? { ...prev, disabled: enabled ? prev.disabled.filter((n) => n !== name) : [...prev.disabled.filter((n) => n !== name), name] }
        : prev));
    }
    readWsState(cwd);
  };

  // r230:「⋯」→「在所有工作区停用」(enable=false,先确认)与卡片上的「恢复」(enable=true):现有 /disable、/enable
  // (接口 2.4,行为不变),不需要当前工作区。成功后按结果改本地列表,先作废在路上的读取,免得旧结果盖回来;
  // 不整表重读:缓存作废后的普通读取只有配置文件里的服务器,插件带的要等健康检查补,重读会让它们暂时消失。
  // 失败:卡片下方显示原因,再重读一次列表。
  const handleAllWorkspaces = async (srv, enable) => {
    if (effectiveRestricted || !srv || allBusy) return;
    const { name } = srv;
    setMoreOpen(null);
    if (!enable) {
      const ok = await confirmDialog(
        `在所有工作区停用「${srv.label || name}」?\n\n会把它从命令行配置里移除(配置存进界面停用表),所有工作区与终端都不再加载;之后可在这里一键恢复。`,
        { danger: true, confirmText: '停用' },
      );
      if (!ok || !mounted.current) return;
    }
    setWsErrors((m) => omitKey(m, name));
    setAllBusy(name);
    try {
      const r = await fetch(`/api/mcp/${encodeURIComponent(name)}/${enable ? 'enable' : 'disable'}`, { method: 'PUT' });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error((typeof d.error === 'string' && d.error) || `HTTP ${r.status}`);
      }
      if (mounted.current) {
        fetchGate.current.invalidate();
        setServers((prev) => prev.map((s) => (s.name === name ? { ...s, enabled: enable } : s)));
      }
    } catch (err) {
      if (mounted.current) {
        setWsErrors((m) => ({ ...m, [name]: `${enable ? '启用失败' : '停用失败'}:${err?.message || String(err)}` }));
        reloadAfterChange(true);
      }
    } finally {
      if (mounted.current) setAllBusy(null);
    }
  };

  // OAuth 登录:执行 claude mcp login,会打开系统浏览器完成授权;进行中按钮转 spinner,
  // 完成后 ?fresh=1 重拉列表刷新状态(needs-auth → connected)。
  const [loggingIn, setLoggingIn] = useState(null);
  const handleLogin = async (srv) => {
    if (effectiveRestricted) return;
    setLoggingIn(srv.name);
    try {
      const r = await fetch(`/api/mcp/${encodeURIComponent(srv.name)}/login`, { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      await reloadAfterChange(false, true);
    } catch (err) {
      await confirmDialog(`登录「${srv.label || srv.name}」失败:\n${err.message}`, { confirmText: '知道了' });
    }
    setLoggingIn(null);
  };

  // OAuth 退出登录:清除该服务器已存储的凭证(claude mcp logout),之后需重新登录才能使用。
  const [loggingOut, setLoggingOut] = useState(null);
  const handleLogout = async (srv) => {
    if (effectiveRestricted) return;
    const ok = await confirmDialog(`退出「${srv.label || srv.name}」的登录?\n\n将执行 claude mcp logout 清除已存储的授权凭证,之后需重新登录才能使用。`, { danger: true, confirmText: '退出登录' });
    if (!ok) return;
    setLoggingOut(srv.name);
    try {
      const r = await fetch(`/api/mcp/${encodeURIComponent(srv.name)}/logout`, { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      await reloadAfterChange(false, true);
    } catch (err) {
      await confirmDialog(`退出登录「${srv.label || srv.name}」失败:\n${err.message}`, { confirmText: '知道了' });
    }
    setLoggingOut(null);
  };

  const handleDelete = async (srv) => {
    if (effectiveRestricted) return;
    if (!(await confirmDialog(`删除 MCP 服务器「${srv.label || srv.name}」?\n会执行 claude mcp remove,不可撤销。`, { danger: true, confirmText: '删除' }))) return;
    setServers((prev) => prev.filter((s) => s.name !== srv.name));
    try {
      const r = await fetch(`/api/mcp/${encodeURIComponent(srv.name)}`, { method: 'DELETE' });
      if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error || r.status); }
    } catch (err) {
      console.error('MCP delete failed:', err);
      reloadAfterChange(); // 失败回拉真实状态
    }
  };

  // Enabled first, disabled last; stable within each group (Array.sort is
  // stable). Re-sorts automatically when a toggle flips `enabled` in state.
  const byEnabled = (a, b) => (a.enabled === false ? 1 : 0) - (b.enabled === false ? 1 : 0);
  const sortedServers = [...servers].sort(byEnabled);
  // r230:这个工作区的 .mcp.json(「项目」)、local 范围(「本地」)服务器,以及运行中会话给出的插件服务器(「插件」),
  // 全局列表里没有的单独成卡,只有工作区开关(接口文件第三节)。
  const globalNames = new Set(servers.map((s) => s.name));
  const wsExtras = wsReady
    ? wsState.servers
      .filter((x) => !globalNames.has(x.name))
      .map((x) => ({ name: x.name, status: x.status, tag: x.name.startsWith('plugin:') ? '插件' : ownGet(WS_SCOPE_TAG, x.scope) }))
      .filter((x) => x.tag)
    : [];
  // r249b:.mcp.json 名单(含上级目录的)里还没有卡片的服务器也单独成卡,用来显示批准状态与按钮
  // r249-14:服务端 servers 条目形状不变,命令信息在 mcpjson.commands 按名字给出,这里合入条目供批准行显示。
  const mcpjsonCmds = wsReady ? wsState?.mcpjson?.commands : null;
  const mcpjsonServers = wsReady && Array.isArray(wsState?.mcpjson?.servers)
    ? wsState.mcpjson.servers
      .map((x) => {
        if (!x || typeof x.name !== 'string' || !mcpjsonCmds || typeof mcpjsonCmds !== 'object') return x;
        if (!Object.prototype.hasOwnProperty.call(mcpjsonCmds, x.name)) return x;
        const c = mcpjsonCmds[x.name];
        return c && typeof c === 'object' ? { ...x, ...c } : x;
      })
      .filter((x) => x && typeof x.name === 'string' && x.name && x.state !== 'untrusted')
    : [];
  for (const x of mcpjsonServers) {
    if (!globalNames.has(x.name) && !wsExtras.some((e) => e.name === x.name)) wsExtras.push({ name: x.name, status: 'unknown', tag: '项目' });
  }
  // user 范围(有「⋯」菜单):全局列表里从命令行配置顶层读到的,或界面停用表里记着 user 范围、刚在这里恢复的。
  const isUserScope = (srv) => srv.source === 'config'
    || (!srv.source && !!srv.disabledConfig && (srv.disabledConfig.scope || 'user') === 'user');
  // 工作区开关:没有当前工作区或这个工作区的状态还没读到时置灰不可点;进行中也带 disabled。
  const wsToggleFor = (srv) => {
    const on = wsEnabledOf(srv.name);
    return (
      <Toggle
        enabled={on}
        loading={!wsReady || wsPendingOf(srv.name) !== undefined}
        disabled={effectiveRestricted}
        onToggle={() => handleToggle(srv)}
        testId="mcp-ws-toggle"
        ariaChecked
        title={effectiveRestricted ? '公网受限模式禁止修改工作区 MCP 开关' : (!wsCwd ? WS_NO_CWD_HINT : on ? WS_TITLE_ON : WS_TITLE_OFF)}
      />
    );
  };
  // r249b:卡片里的批准状态一行(字样 + 按钮,与名字同在一张卡片里);名字不在 .mcp.json 名单里时不显示。
  // 决定来自写入目标以外的位置:字样后注明位置,不给「撤销」。
  const approvalLine = (name) => {
    const a = mcpjsonServers.find((x) => x.name === name);
    const label = a && ownGet(MCPJSON_STATE_LABEL, a.state);
    if (!label) return null;
    const elsewhere = !!a.via && a.via !== wsState?.mcpjson?.target;
    const busy = !!ownGet(approvalBusy, JSON.stringify([wsCwd, name]));
    const tone = a.state === 'approved' ? 'text-success' : a.state === 'rejected' ? 'text-error' : 'text-amber-700';
    const cmdLine = mcpjsonCommandLine(a);
    return (
      <>
        <div className="flex items-center gap-1.5 mt-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
          <span className={`min-w-0 flex-1 truncate ${tone}`}>
            {label}{elsewhere ? `(${ownGet(MCPJSON_VIA_LABEL, a.via) || a.via})` : ''}
          </span>
          {mcpjsonDecisions(a.state, elsewhere).map((dec) => (
            <button key={dec} type="button" disabled={effectiveRestricted || busy} onClick={() => { if (!effectiveRestricted) void handleDecision(name, dec); }}
              className="shrink-0 px-1.5 py-0.5 rounded border border-canvas-deep text-ink-muted hover:bg-canvas-deep transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
              {MCPJSON_DECISION_LABEL[dec]}
            </button>
          ))}
        </div>
        {cmdLine && (
          <div className="mt-0.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-ink-faint truncate" title={cmdLine} data-testid="mcpjson-command">{cmdLine}</div>
        )}
      </>
    );
  };
  const wsErrorLine = (name) => {
    const text = ownGet(wsErrors, name);
    return text ? <div data-testid="mcp-toggle-error" className="mt-1 px-1 text-[length:var(--fs-ui)] text-error font-body leading-snug break-all">{text}</div> : null;
  };
  // r150 E2:账号同步的插件(Claude CLI 从 claude.ai 账号同步到本机的,后端标 source: 'synced')单独成组。
  // 它们不是在本机安装的:只给停用 / 启用,不给卸载、更新、查看内容(这三样都按 installed_plugins.json 工作)。
  const isSyncedPlugin = (p) => p?.source === 'synced';
  const sortedPlugins = plugins.filter((p) => !isSyncedPlugin(p)).sort(byEnabled);
  const sortedSyncedPlugins = plugins.filter(isSyncedPlugin).sort(byEnabled);

  // 官方插件一键安装:已装名(去掉 @marketplace 后缀)用于过滤"添加插件"弹层的推荐项。
  // 只算本机安装的:账号同步来的同名插件不该让推荐项显示成"已安装"。
  const installedPluginIds = new Set(sortedPlugins.map((p) => String(p.name).split('@')[0]));
  const [installingPlugin, setInstallingPlugin] = useState(null);
  const [pluginErr, setPluginErr] = useState('');
  const [reloadingPlugins, setReloadingPlugins] = useState(false);
  const [reloadStatus, setReloadStatus] = useState(null); // null | { ok, text }
  const handleManualReloadPlugins = async () => {
    if (effectiveRestricted || reloadingPlugins) return;
    setReloadingPlugins(true);
    setReloadStatus(null);
    try {
      const r = await fetch('/api/plugins/reload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const d = await r.json().catch(() => ({}));
      if (!mounted.current) return;
      if (!r.ok) throw new Error((typeof d.error === 'string' && d.error) || `HTTP ${r.status}`);
      setReloadStatus({ ok: true, text: formatPluginReloadNotice(d.reload) });
      void reloadPluginsMerged({ silent: true, force: true, supersede: true });
    } catch (e) {
      if (mounted.current) setReloadStatus({ ok: false, text: `热重载失败：${e.message || e}` });
    } finally {
      if (mounted.current) setReloadingPlugins(false);
    }
  };
  // 对齐 MCP 的交互:推荐插件收进"添加"按钮打开的弹层,列表只展示已安装项。
  const [pluginAddOpen, setPluginAddOpen] = useState(false);
  useEffect(() => {
    if (!effectiveRestricted) return;
    setForm(null);
    setPluginAddOpen(false);
    setMoreOpen(null);
  }, [effectiveRestricted]);
  // r147 K4:Esc 只关「添加插件」弹层(同 ✕ / 点遮罩),理由与 McpForm 相同:没有自己的 Esc 处理时,
  // 这一击落到右侧面板的 Esc 监听,整个面板连同弹层一起关掉。window 捕获 + stopPropagation。
  useEffect(() => {
    if (!pluginAddOpen) return;
    const onEsc = (e) => {
      if (e.key !== 'Escape' || isImeKeydown(e)) return;
      if (document.querySelector('[data-cgui-confirm]')) return;
      e.preventDefault();
      e.stopPropagation();
      setPluginAddOpen(false);
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [pluginAddOpen]);
  // 折叠式"全市场搜索"(默认收起,不占密度):走 GET /api/plugins/available(后端缓存
  // `claude plugin list --available --json`);query 变化去抖 350ms 再拉,后端内存过滤。
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState(null); // null | { total, items }
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchErr, setSearchErr] = useState('');
  useEffect(() => {
    if (!searchOpen) return;
    let alive = true;
    const t = setTimeout(async () => {
      setSearchLoading(true); setSearchErr('');
      try {
        const r = await fetch(`/api/plugins/available?q=${encodeURIComponent(searchQuery.trim())}`);
        const d = await r.json();
        if (!alive) return;
        if (!r.ok) throw new Error(d.error || '获取失败');
        setSearchResult(d);
      } catch (e) { if (alive) { setSearchErr(e.message); setSearchResult(null); } }
      if (alive) setSearchLoading(false);
    }, 350);
    return () => { alive = false; clearTimeout(t); };
  }, [searchOpen, searchQuery]);
  const installPlugin = async (plugin) => {
    if (effectiveRestricted) return;
    const id = plugin.id;
    setInstallingPlugin(id); setPluginErr('');
    try {
      const r = await fetch('/api/plugins/install', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        // 非官方源插件(带 repo)让后端先 marketplace add 再装;marketplace 单独带上,
        // 供市场搜索结果(已配置 marketplace、无 repo)装 `name@marketplace` 而非误落官方源。
        body: JSON.stringify({ name: id, ...(plugin.repo ? { repo: plugin.repo } : {}), ...(plugin.marketplace ? { marketplace: plugin.marketplace } : {}) }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(pluginInstallErrorMessage(d.error));
      await reloadPluginsMerged({ silent: false, force: true, supersede: true }); // 刷新已安装列表
      setInstallingPlugin(null); // 先停 spinner 再弹窗
      // 按热重载结果动态展示，全部会话热重载成功时不再误提示必须重启新会话；有 usage 的追加用法说明。
      const reloadLine = d.reload ? `\n${formatPluginReloadNotice(d.reload)}` : (d.needsRestart === false ? '' : '(新会话生效)');
      await confirmDialog(
        `插件「${plugin.name || id}」已安装${reloadLine}${plugin.usage ? '\n\n' + plugin.usage : ''}`,
        { confirmText: '知道了' },
      );
    } catch (e) { setPluginErr(`${id}: ${e.message}`); }
    setInstallingPlugin(null);
  };

  // 更新插件到最新版(claude plugin update,联动安全热重载)。
  const handleUpdatePlugin = async (plugin) => {
    if (effectiveRestricted) return;
    setPluginActioning(plugin.name); setPluginErr('');
    try {
      const r = await fetch(`/api/plugins/${encodeURIComponent(plugin.name)}/update`, { method: 'POST' });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '更新失败');
      const allHotReloaded = Boolean(
        d.reload && d.reload.total > 0
        && d.reload.reloaded === d.reload.total
        && !d.reload.busy && !d.reload.unsupported && !d.reload.failed
        && !(Array.isArray(d.reload.sessions) && d.reload.sessions.some((s) => (Number(s?.errorCount) || 0) > 0)),
      );
      if (d.changed !== false && !allHotReloaded) setRestartHint(true);
      await reloadPluginsMerged({ silent: false, force: true, supersede: true });
      setPluginActioning(null); // 更新已完成,先停 spinner 再弹窗
      // 版本号更新前后没变 → 明确显示"无更新",不再误报"已更新为 vX"。
      const pn = plugin.name.split('@')[0];
      const reloadHint = d.reload ? `\n${formatPluginReloadNotice(d.reload)}` : '\n(新会话生效)';
      await confirmDialog(
        d.changed === false
          ? `插件「${pn}」已是最新,无更新${d.version ? `(v${d.version})` : ''}`
          : d.version
            ? `插件「${pn}」已更新为 v${d.version}${reloadHint}`
            : `插件「${pn}」已更新到最新${reloadHint}`,
        { confirmText: '知道了' },
      );
    } catch (e) { setPluginErr(`${plugin.name}: ${e.message}`); }
    setPluginActioning(null);
  };

  // 插件带来物清单:展开查看某插件提供的技能与命令、子代理、钩子、MCP / LSP 服务器与常驻上下文
  // (GET /api/plugins/:name/contents,r229 起读命令行 `claude plugin details`)。首次展开才拉取,之后开合复用已拉数据。
  const [pluginContents, setPluginContents] = useState({}); // name -> { open, loading?, data?, err? }
  const togglePluginContents = async (plugin) => {
    const cur = pluginContents[plugin.name];
    if (cur?.open) { setPluginContents((m) => ({ ...m, [plugin.name]: { ...cur, open: false } })); return; }
    if (cur?.data || cur?.err) { setPluginContents((m) => ({ ...m, [plugin.name]: { ...cur, open: true } })); return; }
    setPluginContents((m) => ({ ...m, [plugin.name]: { open: true, loading: true } }));
    try {
      const r = await fetch(`/api/plugins/${encodeURIComponent(plugin.name)}/contents`);
      const d = await r.json().catch(() => ({}));
      if (r.status === 404) throw new Error('插件未安装');
      if (!r.ok) throw new Error((typeof d.error === 'string' && d.error) || `HTTP ${r.status}`);
      setPluginContents((m) => ({ ...m, [plugin.name]: { open: true, data: d } }));
    } catch (e) {
      setPluginContents((m) => ({ ...m, [plugin.name]: { open: true, err: e.message } }));
    }
  };

  // 卸载插件(claude plugin uninstall);卸载后在「添加」列表回到未安装态可重装。
  const handleDeletePlugin = async (plugin) => {
    if (effectiveRestricted) return;
    const ok = await confirmDialog(`卸载插件「${plugin.name}」?\n\n将执行 claude plugin uninstall。卸载后可在「添加」里重新安装。`, { danger: true, confirmText: '卸载' });
    if (!ok) return;
    setPluginActioning(plugin.name); setPluginErr('');
    try {
      const r = await fetch(`/api/plugins/${encodeURIComponent(plugin.name)}`, { method: 'DELETE' });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '卸载失败');
      await reloadPluginsMerged({ silent: false, force: true, supersede: true });
      setPluginActioning(null); // 先停 spinner 再弹窗
      const reloadLine = d.reload ? `\n${formatPluginReloadNotice(d.reload)}` : '';
      await confirmDialog(`插件「${plugin.name.split('@')[0]}」已卸载${reloadLine}`, { confirmText: '知道了' });
    } catch (e) { setPluginErr(`${plugin.name}: ${e.message}`); }
    setPluginActioning(null);
  };

  if (loading && servers.length === 0) {
    return (
      <div className="flex items-center justify-center py-12">
        <RefreshCw size={16} className="text-ink-faint animate-spin" />
      </div>
    );
  }

  if (error && servers.length === 0) {
    return (
      <div className="px-4 py-8 text-center space-y-3">
        <Server size={24} className="text-ink-ghost mx-auto" />
        <p className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">加载 MCP 信息失败</p>
        <p className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-ghost font-mono">{error}</p>
        <button
          onClick={() => fetchData()}
          className="text-[length:var(--fs-ui)] leading-[1.2] text-accent hover:text-accent-hover font-body transition-colors"
        >
          重试
        </button>
      </div>
    );
  }

  return (
    <div className={isScopedMode ? 'space-y-4' : 'px-4 py-4 space-y-5 overflow-y-auto h-full'}>
      {!isScopedMode && (
      <div className="flex items-center justify-between -mb-1">
        <h2 className="text-[length:var(--fs-meta)] leading-[1.2] font-medium uppercase tracking-widest text-ink-faint font-body">MCP / 插件</h2>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent('cgui:open-settings', { detail: { section: 'set-permissions' } }))}
            title="前往设置管理 MCP 权限规则（允许 / 询问 / 拒绝）"
            className="flex items-center gap-1 px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint hover:text-ink-muted hover:bg-canvas-warm font-body transition-colors"
          >
            <Shield size={14} />权限规则
          </button>
          <button
            type="button"
            disabled={effectiveRestricted}
            onClick={() => { void fetchData(false, !effectiveRestricted); if (wsCwd && !effectiveRestricted) readWsState(wsCwd); }}
            title={effectiveRestricted ? '公网受限模式禁用强制刷新' : '刷新(重读配置，看到刚用 claude mcp add / plugin install 添加的项)'}
            className="flex items-center gap-1 px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint hover:text-ink-muted hover:bg-canvas-warm font-body transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />刷新
          </button>
        </div>
      </div>
      )}
      {isScopedMode && (
      <div className="flex items-center justify-end gap-1.5">
        {mode === 'mcp' && (
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent('cgui:open-settings', { detail: { section: 'set-permissions' } }))}
            title="前往设置管理 MCP 权限规则（允许 / 询问 / 拒绝）"
            className="flex items-center gap-1 px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint hover:text-ink-muted hover:bg-canvas-warm font-body transition-colors"
          >
            <Shield size={14} />权限规则
          </button>
        )}
        <button
          type="button"
          disabled={effectiveRestricted}
          onClick={() => { void fetchData(false, !effectiveRestricted); if (wsCwd && !effectiveRestricted) readWsState(wsCwd); }}
          title={effectiveRestricted ? '公网受限模式禁用强制刷新' : '重新读取配置'}
          className="flex items-center gap-1 px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint hover:text-ink-muted hover:bg-canvas-warm font-body transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />刷新
        </button>
      </div>
      )}
      {/* r353: 本机冷启动同步态非阻塞温和弱提示；受限态严格不展示 */}
      {!effectiveRestricted && syncing && (
        <div
          data-testid="mcp-syncing-banner"
          className="flex items-center gap-2 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-1.5 font-body"
        >
          <RefreshCw size={14} className="animate-spin shrink-0" />
          <span>正在后台同步插件与在线连接状态…</span>
        </div>
      )}
      {/* ── r16-5 选项卡条(与主题弹层 App.jsx:432 逐字同款)──────────────── */}
      {restartHint && (
        <div className="flex items-start gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
          <span className="flex-1">配置已保存到 claude code,将在每个会话的<b>下条消息</b>自动生效,无需重启会话。</span>
          <button onClick={() => setRestartHint(false)} className="text-amber-700/70 hover:text-amber-700">✕</button>
        </div>
      )}
      {/* 添加后自动探测结果:进行中 / 占位保存提示 / 国内镜像成功 / needs-auth 琥珀引导 / 失败 */}
      {probe?.busy && (
        <div className="flex items-center gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint bg-canvas-warm border border-canvas-deep rounded-lg px-3 py-2">
          <Activity size={14} className="animate-pulse" />正在测试「{probe.name}」连通性…
        </div>
      )}
      {probe && !probe.busy && probe.status === 'incomplete' && (
        <div data-testid="mcp-probe-incomplete" className="flex items-start gap-2 rounded-lg border border-canvas-deep bg-canvas-warm px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body">
          <span className="flex-1">「{probe.name}」已保存为占位配置，请点编辑补齐必填项后再测试连通性。</span>
          <button type="button" onClick={() => setProbe(null)} className="text-ink-faint hover:text-ink shrink-0"><X size={14} /></button>
        </div>
      )}
      {probe && !probe.busy && probe.status === 'mirror-ok' && (
        <div data-testid="mcp-probe-mirror-ok" className="flex items-start gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-success font-body">
          <span className="flex-1">「{probe.name}」已自动通过国内镜像完成首次依赖拉取并连通。</span>
          <button type="button" onClick={() => setProbe(null)} className="text-ink-faint hover:text-ink shrink-0"><X size={14} /></button>
        </div>
      )}
      {probe && !probe.busy && probe.status === 'needs-auth' && (
        <div data-testid="mcp-probe-needs-auth" className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700 font-body font-medium">
              「{probe.name}」已添加，需要完成浏览器 OAuth 授权
            </span>
            <button type="button" onClick={() => setProbe(null)} className="text-ink-faint hover:text-ink shrink-0"><X size={14} /></button>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="mcp-probe-login-btn"
              disabled={effectiveRestricted || loggingIn === probe.name}
              onClick={() => {
                if (effectiveRestricted) return;
                const matched = servers.find((s) => s.name === probe.name) || { name: probe.name };
                void handleLogin(matched);
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-on-accent bg-accent hover:bg-accent/90 transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {loggingIn === probe.name ? <RefreshCw size={14} className="animate-spin" /> : <LogIn size={14} />}
              {loggingIn === probe.name ? '等待授权…' : '立即去登录'}
            </button>
          </div>
        </div>
      )}
      {probe && !probe.busy && (!probe.status || probe.status === 'error') && (
        <div data-testid="mcp-probe-error" className="rounded-lg border border-error/30 bg-error/5 px-3 py-2 space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-error font-body font-medium">「{probe.name}」已添加,但连接测试失败</span>
            <button type="button" onClick={() => setProbe(null)} className="text-ink-faint hover:text-ink"><X size={14} /></button>
          </div>
          <pre className="text-[length:var(--fs-ui)] text-ink-soft font-mono whitespace-pre-wrap break-all leading-snug max-h-40 overflow-auto">{probe.detail}</pre>
        </div>
      )}

      {!isScopedMode && (
      <div role="tablist" aria-label="工具设置分类" className="flex items-center gap-0.5 border-b border-canvas-deep -mx-4 px-4">
        {TOOL_TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[1.2] font-body transition-colors border-b-2 -mb-px ${
              tab === t.id ? 'border-accent text-ink font-medium' : 'border-transparent text-ink-muted hover:text-ink'}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      )}
      {/* MCP Servers(r352 M5: 电脑操控已彻底移出，归口至设置中心「电脑操控」独立选项卡) */}
      {tab === 'mcp' && (
      <div data-testid="mcp-servers-section">
        <h3 className="text-[length:var(--fs-meta)] leading-[1.2] font-medium uppercase tracking-widest text-ink-faint font-body mb-3 flex items-center gap-1.5">
          <Server size={14} />
          MCP 服务器
          <div className="flex-1" />
          <button
            type="button"
            disabled={effectiveRestricted}
            onClick={() => { if (!effectiveRestricted) setForm({ add: true }); }}
            className="flex items-center gap-1 px-2 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium hover:bg-accent/90 transition-colors normal-case tracking-normal disabled:opacity-45 disabled:cursor-not-allowed">
            <Plus size={14} />添加
          </button>
        </h3>
        {/* r230:没有当前工作区时开关置灰,列表上方同一句提示;读不出这个工作区的停用状态时显示原因 */}
        {!wsCwd && (
          <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug border border-canvas-deep bg-canvas rounded px-2 py-1.5 mb-2">{WS_NO_CWD_HINT}</div>
        )}
        {wsReady && wsState.error && (
          <div className="text-[length:var(--fs-ui)] font-body leading-snug border rounded px-2 py-1.5 mb-2 break-all text-amber-700 border-amber-500/30 bg-amber-500/10">{wsState.error}</div>
        )}
        {servers.length > 0 || wsExtras.length > 0 ? (
          <div className="space-y-2">
            {sortedServers.map((srv) => {
              // allOff:已在所有工作区停用(界面停用表里有),没有工作区开关、改给「恢复」;
              // disabled:这个工作区不会加载它(两种停用之一),卡片半透明照旧。
              const allOff = srv.enabled === false;
              const wsOn = wsEnabledOf(srv.name);
              const disabled = allOff || !wsOn;
              const userScope = !allOff && isUserScope(srv);
              // 未连接且内置目录声明了该 server 需要的 env → 行内提示缺什么、去哪填。
              // 列表数据只有 env 键名没有值,故按目录声明提示"可能缺"而非断言。
              const tplEnvKeys = (!disabled && srv.status === 'disconnected')
                ? (findBuiltinMcp(srv.name)?.env || []).map((e) => e.k)
                : [];
              return (
                // 外层不透明:失败提示放在卡片外,不跟着停用卡片一起变淡;展开「⋯」菜单时抬高层级防止被下方兄弟卡片遮挡。
                <div key={srv.name} className={`relative ${moreOpen === srv.name ? 'z-20' : ''}`}>
                <div
                  className={`relative border rounded-lg p-3 transition-all duration-150 ${
                    disabled ? 'bg-canvas-warm/50 border-ink-ghost/30' : 'bg-canvas-warm border-canvas-deep'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1">
                    {/* 左侧:图标+名称。min-w-[96px] 给名称保底宽度,窄面板下右侧操作组自动换行而不把名称压扁。 */}
                    <div className={`flex items-center gap-1.5 min-w-[96px] flex-1 ${disabled ? 'opacity-50' : ''}`}>
                      <Plug
                        size={14}
                        className={`shrink-0 ${disabled ? 'text-ink-ghost' : srv.status === 'connected' ? 'text-success' : 'text-ink-faint'}`}
                        aria-label="服务器图标"
                      />
                      <span className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body truncate ${disabled ? 'text-ink-faint line-through' : 'text-ink'}`}
                        title={srv.label ? `ID: ${srv.name}` : srv.name}>
                        {srv.label || srv.name}
                      </span>
                    </div>
                    {/* 右侧操作组:shrink-0 永不被挤出,ml-auto 确保窄面板换行后右对齐,「⋯」菜单向左内侧展开不溢出。 */}
                    <div className="flex items-center gap-1 shrink-0 ml-auto">
                      <div className={`flex items-center gap-1 ${disabled ? 'opacity-50' : ''}`}>
                        {!disabled && srv.status === 'connected' && (
                          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-success" title="已连接（claude mcp list 显示 connected）">✓</span>
                        )}
                        {!disabled && srv.status === 'disconnected' && (
                          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error" title="未连接">✗</span>
                        )}
                        {/* 退出登录:仅 http/sse(OAuth 型)已连接的服务器。stdio 无登录态不显示。 */}
                        {!disabled && srv.status === 'connected' && srv.transport !== 'stdio' && (
                          <button onClick={() => { if (!effectiveRestricted) void handleLogout(srv); }} disabled={effectiveRestricted || loggingOut === srv.name}
                            title={effectiveRestricted ? '公网受限模式禁止退出登录' : '退出登录:执行 claude mcp logout 清除已存储的授权凭证'}
                            className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-faint hover:text-ink-muted hover:bg-canvas-deep transition-colors disabled:opacity-60 disabled:cursor-not-allowed">
                            {loggingOut === srv.name ? <RefreshCw size={14} className="animate-spin" /> : <LogOut size={14} />}
                            退出登录
                          </button>
                        )}
                        {!disabled && srv.status === 'needs-auth' && (
                          <button onClick={() => { if (!effectiveRestricted) void handleLogin(srv); }} disabled={effectiveRestricted || loggingIn === srv.name}
                            title={effectiveRestricted ? '公网受限模式禁止执行 OAuth 授权登录' : '该服务器需要 OAuth 授权。点击执行 claude mcp login，会打开系统浏览器完成授权。'}
                            className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body cg-tone-warn cg-tone-hover transition-colors disabled:opacity-60 disabled:cursor-not-allowed">
                            {loggingIn === srv.name ? <RefreshCw size={14} className="animate-spin" /> : <LogIn size={14} />}
                            {loggingIn === srv.name ? '等待授权…' : '登录'}
                          </button>
                        )}
                        <PingButton name={srv.name} disabled={effectiveRestricted} onLogin={() => handleLogin(srv)} />
                        <button disabled={effectiveRestricted} onClick={() => { if (!effectiveRestricted) setForm(srv); }} title="编辑"
                          className="p-1 rounded text-ink-faint hover:text-accent hover:bg-canvas-warm transition-colors disabled:opacity-45 disabled:cursor-not-allowed"><Pencil size={14} /></button>
                        <button disabled={effectiveRestricted} onClick={() => { if (!effectiveRestricted) void handleDelete(srv); }} title="删除"
                          className="p-1 rounded text-ink-faint hover:text-error hover:bg-canvas-warm transition-colors disabled:opacity-45 disabled:cursor-not-allowed"><Trash2 size={14} /></button>
                      </div>
                      {userScope && (
                        <div className="relative" data-mcp-more-menu>
                          <button data-testid="mcp-more" title="更多操作" disabled={effectiveRestricted}
                            onClick={() => { if (!effectiveRestricted) setMoreOpen((cur) => (cur === srv.name ? null : srv.name)); }}
                            className={`p-1 rounded transition-colors hover:bg-canvas-warm disabled:opacity-45 disabled:cursor-not-allowed ${moreOpen === srv.name ? 'text-ink' : 'text-ink-faint hover:text-ink-muted'} ${disabled ? 'opacity-50' : ''}`}>
                            <MoreHorizontal size={14} />
                          </button>
                          {moreOpen === srv.name && !effectiveRestricted && (
                            <div className="absolute right-0 top-full mt-1 z-[60] min-w-[148px] rounded-lg border border-canvas-deep bg-canvas shadow-popover py-1">
                              <button onClick={() => { if (!effectiveRestricted) void handleAllWorkspaces(srv, false); }} disabled={effectiveRestricted || !!allBusy}
                                className="w-full text-left px-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-error hover:bg-error/10 transition-colors disabled:opacity-50">
                                在所有工作区停用
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                      <div className={`flex items-center ${disabled ? 'opacity-50' : ''}`}>
                        {allOff ? (
                          <button data-testid="mcp-restore" title={effectiveRestricted ? '公网受限模式禁止恢复 MCP 配置' : '在所有工作区恢复:写回命令行配置'}
                            onClick={() => { if (!effectiveRestricted) void handleAllWorkspaces(srv, true); }} disabled={effectiveRestricted || allBusy === srv.name}
                            className="flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-body bg-accent/10 text-accent hover:bg-accent/20 transition-colors disabled:opacity-60 disabled:cursor-not-allowed">
                            {allBusy === srv.name && <RefreshCw size={14} className="animate-spin" />}
                            恢复
                          </button>
                        ) : wsToggleFor(srv)}
                      </div>
                    </div>
                  </div>
                  <div className={disabled ? 'opacity-50' : ''}>
                    {/* r230-1:传输协议、免确认与停用提示统一放在名称下方元信息行,不与右侧操作组争顶行宽度。 */}
                    {(srv.transport || srv.autoApprove || disabled) && (
                      <div className="flex flex-wrap items-center gap-1.5 mb-1">
                        {srv.transport && (
                          <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono"
                            title="传输协议 (stdio = 子进程, http = HTTP MCP)">
                            {srv.transport}
                          </span>
                        )}
                        {srv.autoApprove && (
                          <span className="shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] px-1.5 py-0.5 cg-tone-warn rounded font-body flex items-center gap-0.5"
                            title="自动执行工具:该服务器的工具调用免确认直接放行">
                            <Zap size={14} />免确认
                          </span>
                        )}
                        {disabled && (
                          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-ghost">
                            {allOff ? '已在所有工作区停用' : '在这个工作区已停用'}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-mono truncate">
                      {srv.command}{srv.args?.length > 0 ? ' ' + srv.args.join(' ') : ''}
                    </div>
                    {srv.env?.length > 0 && (
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint mt-1">
                        环境变量: {srv.env.join(', ')}
                      </div>
                    )}
                    {tplEnvKeys.length > 0 && (
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-amber-700 mt-1 font-body">
                        可能缺 {tplEnvKeys.join(' / ')},点编辑填写。
                      </div>
                    )}
                    {approvalLine(srv.name)}
                  </div>
                </div>
                {wsErrorLine(srv.name)}
                </div>
              );
            })}
            {wsExtras.map((x) => {
              const wsOn = wsEnabledOf(x.name);
              return (
                <div key={`ws:${x.name}`}>
                  <div className={`relative bg-canvas-warm border rounded-lg p-3 transition-all duration-150 ${
                    wsOn ? 'border-canvas-deep' : 'border-ink-ghost/30 opacity-50'
                  }`}>
                    <div className="flex items-center gap-2">
                      <div className="flex items-center gap-1.5 min-w-0 flex-1">
                        <Plug
                          size={14}
                          className={`shrink-0 ${!wsOn ? 'text-ink-ghost' : x.status === 'connected' ? 'text-success' : 'text-ink-faint'}`}
                          aria-label="服务器图标"
                        />
                        <span className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body truncate ${wsOn ? 'text-ink' : 'text-ink-faint line-through'}`} title={x.name}>
                          {x.name}
                        </span>
                        <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-body">{x.tag}</span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {wsToggleFor(x)}
                      </div>
                    </div>
                    {/* 同上:停用徽章放名字下方一行,不与开关挤在同一行。 */}
                    {!wsOn && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-ghost mt-1">在这个工作区已停用</div>}
                    {approvalLine(x.name)}
                  </div>
                  {wsErrorLine(x.name)}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-4 text-center bg-canvas-warm border border-canvas-deep rounded-lg space-y-2">
            <div>没有配置 MCP 服务器</div>
            {/* 空态 CTA:直接打开添加表单(内含内置推荐模板,选模板自动填好命令/env) */}
            <button
              type="button"
              disabled={effectiveRestricted}
              onClick={() => { if (!effectiveRestricted) setForm({ add: true }); }}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium hover:bg-accent/90 transition-colors disabled:opacity-45 disabled:cursor-not-allowed">
              <Plus size={14} />添加 MCP 服务器(含内置推荐)
            </button>
          </div>
        )}
      </div>
      )}

      {/* Plugins(r16-5:整块进「插件」页,块内一行未动) */}
      {tab === 'plugins' && (
      <div>
        <div data-testid="plugins-installed-group">
        <h3 className="text-[length:var(--fs-meta)] leading-[1.2] font-medium uppercase tracking-widest text-ink-faint font-body mb-3 flex items-center gap-1.5">
          <Package size={14} />
          已安装插件
          <div className="flex-1" />
          <button
            type="button"
            data-testid="plugins-reload-btn"
            onClick={() => { if (!effectiveRestricted) void handleManualReloadPlugins(); }}
            disabled={effectiveRestricted || reloadingPlugins}
            title={effectiveRestricted ? '公网受限模式禁止热重载插件' : '对当前空闲常驻会话安全热重载插件（忙碌会话不打断）'}
            className="flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep text-ink-muted hover:text-ink hover:bg-canvas-warm text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium transition-colors normal-case tracking-normal disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <RefreshCw size={14} className={reloadingPlugins ? 'animate-spin' : ''} />
            {reloadingPlugins ? '热重载中…' : '热重载插件'}
          </button>
          {/* 对齐 MCP 服务器的交互:推荐安装项收进"添加"弹层,不再平铺在面板上 */}
          <button
            type="button"
            disabled={effectiveRestricted}
            onClick={() => { if (effectiveRestricted) return; setPluginErr(''); setPluginAddOpen(true); }}
            className="flex items-center gap-1 px-2 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium hover:bg-accent/90 transition-colors normal-case tracking-normal disabled:opacity-45 disabled:cursor-not-allowed">
            <Plus size={14} />添加
          </button>
        </h3>
        {reloadStatus && (
          <div
            data-testid="plugins-reload-status"
            className={`flex items-start gap-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded-lg px-2.5 py-1.5 mb-2 font-body border ${
              reloadStatus.ok
                ? 'text-ink-muted bg-canvas-warm border-canvas-deep'
                : 'text-error bg-error/10 border-error/20'
            }`}
          >
            <span className="flex-1 break-words">{reloadStatus.text}</span>
            <button type="button" onClick={() => setReloadStatus(null)} className="text-ink-faint hover:text-ink shrink-0">
              <X size={14} />
            </button>
          </div>
        )}
        {!pluginAddOpen && pluginErr && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error bg-error/10 border border-error/20 rounded px-2 py-1.5 break-all mb-2 normal-case tracking-normal">{pluginErr}</div>}
        {sortedPlugins.length > 0 ? (
          <div className="space-y-2">
            {sortedPlugins.map((plugin) => {
              const disabled = plugin.enabled === false;
              return (
                <div
                  key={plugin.name}
                  data-testid="plugin-card"
                  data-plugin-name={plugin.name}
                  data-enabled={disabled ? 'false' : 'true'}
                  className={`bg-canvas-warm border rounded-lg p-3 transition-opacity ${
                    disabled ? 'border-ink-ghost/30 opacity-50' : 'border-canvas-deep'
                  }`}
                >
                  <div className="flex items-center gap-2 mb-1">
                    <Package size={14} className={disabled ? 'text-ink-ghost' : 'text-warning/70'} />
                    <span className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body ${disabled ? 'text-ink-faint line-through' : 'text-ink'}`}>
                      {plugin.name}
                    </span>
                    <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono">
                      v{plugin.version}
                    </span>
                    <div className="ml-auto flex items-center gap-1">
                      <button onClick={() => { if (!effectiveRestricted) void handleUpdatePlugin(plugin); }} disabled={effectiveRestricted || !!pluginActioning}
                        title={effectiveRestricted ? '公网受限模式禁止更新插件' : '更新到最新版(claude plugin update,新会话生效)'}
                        className="p-1 rounded text-ink-faint hover:text-accent hover:bg-accent/10 disabled:opacity-50 disabled:cursor-not-allowed">
                        {pluginActioning === plugin.name ? <RefreshCw size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                      </button>
                      <button onClick={() => { if (!effectiveRestricted) void handleDeletePlugin(plugin); }} disabled={effectiveRestricted || !!pluginActioning}
                        title={effectiveRestricted ? '公网受限模式禁止卸载插件' : '卸载(claude plugin uninstall,卸载后可在「添加」重装)'}
                        className="p-1 rounded text-ink-faint hover:text-error hover:bg-error/10 disabled:opacity-50 disabled:cursor-not-allowed">
                        <Trash2 size={14} />
                      </button>
                      <Toggle
                        enabled={!disabled}
                        loading={toggling === plugin.name}
                        disabled={effectiveRestricted}
                        onToggle={() => handleTogglePlugin(plugin)}
                        testId="plugin-toggle"
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-3 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono">
                    <span>scope: {plugin.scope}</span>
                    {plugin.installedAt && (
                      <span>安装: {new Date(plugin.installedAt).toLocaleDateString('zh-CN')}</span>
                    )}
                    <button onClick={() => togglePluginContents(plugin)}
                      className="ml-auto font-body text-ink-faint hover:text-accent transition-colors">
                      {pluginContents[plugin.name]?.open ? '收起' : '查看内容'}
                    </button>
                  </div>
                  {/* 带来物清单(命令行 plugin details):技能与命令合一栏(原生把命令归进技能)、子代理、钩子、
                      MCP / LSP 服务器、常驻上下文估算;解析不出时显示命令行原文。名字一律按文本显示。 */}
                  {pluginContents[plugin.name]?.open && (() => {
                    const pc = pluginContents[plugin.name];
                    if (pc.loading) return <div className="mt-2 pt-2 border-t border-canvas-deep/60 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">读取中…</div>;
                    if (pc.err) return <div className="mt-2 pt-2 border-t border-canvas-deep/60 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body whitespace-pre-wrap break-all">{pc.err}</div>;
                    const d = pc.data || {};
                    if (d.parsed === false) {
                      return (
                        <div className="mt-2 pt-2 border-t border-canvas-deep/60 space-y-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
                          <div className="text-ink-faint">命令行输出的格式未能解析,以下为原文:</div>
                          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-ink-muted bg-canvas rounded p-2">{typeof d.raw === 'string' ? d.raw : ''}</pre>
                        </div>
                      );
                    }
                    const items = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);
                    const sections = [
                      ['技能与命令', items(d.skills)], ['子代理', items(d.agents)], ['钩子', items(d.hooks)],
                      ['MCP 服务器', items(d.mcpServers)], ['LSP 服务器', items(d.lspServers)],
                    ];
                    const alwaysOn = d.tokens?.alwaysOn;
                    return (
                      <div className="mt-2 pt-2 border-t border-canvas-deep/60 space-y-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
                        {sections.map(([label, list]) => (
                          <div key={label} className="text-ink-faint break-all">
                            <span>{label}</span>({list.length}):<span className="font-mono text-ink-muted">{list.length ? list.join('、') : '无'}</span>
                          </div>
                        ))}
                        <div className="text-ink-faint">
                          <span>常驻上下文</span>:<span className="font-mono text-ink-muted">{Number.isFinite(alwaysOn) ? `约 ${alwaysOn.toLocaleString('en-US')} tokens` : '未知'}</span>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-3 text-center bg-canvas-warm border border-canvas-deep rounded-lg">
            没有已安装的插件
          </div>
        )}
        </div>
        {/* r150 E2:账号同步的插件单独成组。只有停用 / 启用(走现有接口,名字是 <name>@synced);
            卸载、更新不提供 —— 它们由账号同步管理,本机卸了下次同步还会回来。 */}
        {sortedSyncedPlugins.length > 0 && (
          <div data-testid="plugins-synced-group" className="mt-5">
            <h3 className="text-[length:var(--fs-meta)] leading-[1.2] font-medium uppercase tracking-widest text-ink-faint font-body mb-1.5 flex items-center gap-1.5">
              <Package size={14} />
              账号同步的插件
            </h3>
            <p className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug mb-2">
              Claude CLI 从 claude.ai 账号同步到本机的插件。在此停用或启用；安装、卸载与更新在 claude.ai 账号中进行。
            </p>
            <div className="space-y-2">
              {sortedSyncedPlugins.map((plugin) => {
                const disabled = plugin.enabled === false;
                return (
                  <div
                    key={plugin.name}
                    data-testid="plugin-card"
                    data-plugin-name={plugin.name}
                    data-enabled={disabled ? 'false' : 'true'}
                    className={`bg-canvas-warm border rounded-lg p-3 transition-opacity ${
                      disabled ? 'border-ink-ghost/30 opacity-50' : 'border-canvas-deep'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <Package size={14} className={`shrink-0 ${disabled ? 'text-ink-ghost' : 'text-warning/70'}`} />
                      <span className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body truncate min-w-0 ${disabled ? 'text-ink-faint line-through' : 'text-ink'}`} title={plugin.name}>
                        {plugin.name}
                      </span>
                      {plugin.version && plugin.version !== '?' && (
                        <span className="shrink-0 text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono">
                          v{plugin.version}
                        </span>
                      )}
                      <div className="ml-auto flex items-center gap-1 shrink-0">
                        {disabled && <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-ghost">已停用</span>}
                        <Toggle
                          enabled={!disabled}
                          loading={toggling === plugin.name}
                          disabled={effectiveRestricted}
                          onToggle={() => handleTogglePlugin(plugin)}
                          testId="plugin-toggle"
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
      )}

      {/* External: 在 all 模式的 external 页签或 mode==='mcp' 有外部项目时展示 */}
      {(tab === 'external' || (mode === 'mcp' && external.length > 0)) && (external.length > 0 ? (
        <div>
          <h3 className="text-[length:var(--fs-meta)] leading-[1.2] font-medium uppercase tracking-widest text-ink-faint font-body mb-3 flex items-center gap-1.5">
            <FolderOpen size={14} />
            外部 MCP 项目
          </h3>
          <div className="space-y-2">
            {external.map((ext) => (
              <div key={ext.name} className="bg-canvas-warm border border-canvas-deep rounded-lg p-3">
                <div className="flex items-center gap-2 mb-1">
                  <FolderOpen size={14} className="text-warning/70" />
                  <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">{ext.name}</span>
                  <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1.5 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono">
                    {ext.type}
                  </span>
                </div>
                {ext.files?.length > 0 && (
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono truncate">
                    {ext.files.slice(0, 5).join(', ')}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div>
          <h3 className="text-[length:var(--fs-meta)] leading-[1.2] font-medium uppercase tracking-widest text-ink-faint font-body mb-3 flex items-center gap-1.5">
            <FolderOpen size={14} />
            外部 MCP 项目
          </h3>
          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body py-3 text-center bg-canvas-warm border border-canvas-deep rounded-lg">
            没有检测到外部 MCP 项目
          </div>
        </div>
      ))}

      {!effectiveRestricted && form && (
        <McpForm
          editing={form.add ? null : form}
          isRestricted={effectiveRestricted}
          onClose={() => setForm(null)}
          onSaved={(savedName, isNew, meta) => {
            reloadAfterChange();
            setRestartHint(true);
            if (!isNew || !savedName) return;
            if (meta?.incomplete) {
              setProbe({ name: savedName, status: 'incomplete' });
              return;
            }
            void autoProbe(savedName);
          }}
        />
      )}

      {/* 添加插件弹层:官方推荐里尚未安装的项(Anthropic 自维护精选,claude-plugins-official)。
          交互对齐 McpForm 模态;安装逻辑复用 installPlugin,未改动。 */}
      {/* 审计批E2:portal 到 body —— 面板 animate-glass-rise 残留 transform 会困住
          fixed 遮罩(盖不满全屏),portal 后恒为真全屏遮罩;点外关闭逻辑不变。 */}
      {!effectiveRestricted && pluginAddOpen && createPortal(
        <div data-cgui-submodal="1" className="fixed inset-0 z-[9500] flex items-center justify-center bg-black/40 backdrop-blur-soft animate-fade-in" onClick={() => setPluginAddOpen(false)}>
          <div data-cgui-panel className="glass-popover w-[560px] max-w-[calc(var(--app-w,100vw)-1.5rem)] max-h-[calc(var(--app-h,100dvh)-2rem)] flex flex-col overflow-hidden rounded-panel shadow-popover animate-glass-rise"
            onClick={(e) => e.stopPropagation()}>
            {/* flex 列三段:animate-glass-rise 收尾留 transform,其内 sticky 头在 WKWebView 失效
                (长列表滚动时头部含关闭按钮会跟着滚走)→ 头/尾 shrink-0 + 正文 flex-1 滚动。 */}
            <div className="shrink-0 px-5 py-4 border-b border-canvas-deep flex items-center gap-3 bg-canvas">
              <button onClick={() => setPluginAddOpen(false)} className="p-1 -ml-1 text-ink-faint hover:text-ink rounded transition-colors" title="返回"><ArrowLeft size={16} /></button>
              <div className="flex-1 text-[0.875rem] font-medium text-ink font-body">添加插件</div>
              <button onClick={() => setPluginAddOpen(false)} className="p-1.5 hover:bg-canvas-warm rounded transition-colors"><X size={14} className="text-ink-faint" /></button>
            </div>
            <div className="flex-1 overflow-y-auto min-h-0 px-5 py-4 space-y-3">
              <fieldset disabled={effectiveRestricted} className="min-w-0 border-0 p-0 m-0">
                <GitPluginInstallSection
                  onInstalled={() => reloadPluginsMerged({ silent: false, force: true, supersede: true })}
                  onReconcile={() => reloadPluginsMerged({ silent: true, force: true, supersede: true })}
                />
              </fieldset>
              {/* 折叠式全市场搜索(高级):默认收起,不占密度。展开后从已配置 marketplace
                  动态搜索全部可装插件。精选清单外的插件可能需 key/Docker/LSP,装了未必即用。 */}
              <div className="border-b border-canvas-deep pb-3">
                <div className="flex items-center">
                  <button
                    onClick={() => setSearchOpen((v) => !v)}
                    className="flex-1 flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[1.2] font-medium text-ink-faint hover:text-ink transition-colors">
                    <ChevronRight size={14} className={`transition-transform ${searchOpen ? 'rotate-90' : ''}`} />
                    <Search size={14} />
                    从全部 marketplace 搜索(高级)
                  </button>
                  {/* r74 分工互链:完整浏览(装机量排序 + MCP 注册表可逛)在扩展市场。 */}
                  <button data-testid="mcp-goto-market"
                    onClick={() => window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'market' } }))}
                    className="shrink-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint hover:text-accent font-body">
                    完整浏览见「扩展市场」→
                  </button>
                </div>
                {searchOpen && (
                  <div className="mt-3 space-y-2">
                    <div className="relative">
                      <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
                      <input
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="按名称 / 描述 / 来源过滤,留空列出全部"
                        className="w-full pl-8 pr-3 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-canvas-warm border border-canvas-deep rounded-lg text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent" />
                    </div>
                    {searchErr && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error bg-error/10 border border-error/20 rounded px-2 py-1.5 break-all">{searchErr}</div>}
                    {searchLoading && <div className="flex items-center gap-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint"><RefreshCw size={14} className="animate-spin" />搜索中…</div>}
                    {!searchLoading && searchResult && (
                      <>
                        {searchResult.items.length === 0 && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint py-1">无匹配插件。</div>}
                        {searchResult.total > searchResult.items.length && (
                          <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">共 {searchResult.total} 项,仅显示前 {searchResult.items.length} 项,请细化关键词。</div>
                        )}
                        <div className="space-y-2">
                          {searchResult.items.map((r) => {
                            const busy = installingPlugin === r.name;
                            const installed = installedPluginIds.has(r.name) || r.installed;
                            return (
                              <div key={r.pluginId} className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 flex items-center gap-3">
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2">
                                    <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">{r.name}</span>
                                    {r.marketplace && <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-px bg-canvas-deep text-ink-faint rounded shrink-0">{r.marketplace}</span>}
                                  </div>
                                  {r.description && <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug mt-0.5">{r.description}</div>}
                                </div>
                                {installed ? (
                                  <span className="shrink-0 flex items-center gap-1 px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-success">
                                    <Check size={14} />已安装
                                  </span>
                                ) : (
                                  <button onClick={() => { if (!effectiveRestricted) void installPlugin({ id: r.name, name: r.name, marketplace: r.marketplace }); }} disabled={effectiveRestricted || !!installingPlugin}
                                    className="shrink-0 flex items-center gap-1 px-2.5 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-on-accent bg-accent hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed">
                                    {busy ? <RefreshCw size={14} className="animate-spin" /> : <Download size={14} />}
                                    {busy ? '安装中…' : '安装'}
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>

              <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
                Anthropic 官方精选,安装后无需配置,新会话生效。带 MCP 标记的插件安装时自动配好对应 MCP,无需再手填。
              </div>
              {pluginErr && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error bg-error/10 border border-error/20 rounded px-2 py-1.5 break-all">{pluginErr}</div>}
              {/* 全部内置插件都列出,已装的标「已安装」而非整条隐藏 —— 否则用户装过的插件
                  (如 superpowers)从列表消失,以为"缺失"(用户实报)。 */}
              <div className="space-y-2">
                {BUILTIN_PLUGINS.map((p) => {
                  const busy = installingPlugin === p.id;
                  const installed = installedPluginIds.has(p.id);
                  return (
                    <div key={p.id} className="bg-canvas-warm border border-canvas-deep rounded-lg p-3 flex items-center gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body">{p.name}</span>
                          {p.mcp && <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-px bg-canvas-deep text-ink-faint rounded">MCP</span>}
                        </div>
                        {/* 不 truncate:关键说明(如 superpowers 的 skill 命名规则)被单行截断会看不到 */}
                        <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug mt-0.5">{p.desc}</div>
                      </div>
                      {installed ? (
                        <span className="shrink-0 flex items-center gap-1 px-2.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-success">
                          <Check size={14} />已安装
                        </span>
                      ) : (
                        <button onClick={() => { if (!effectiveRestricted) void installPlugin(p); }} disabled={effectiveRestricted || !!installingPlugin}
                          className="shrink-0 flex items-center gap-1 px-2.5 py-1 rounded text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-on-accent bg-accent hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed">
                          {busy ? <RefreshCw size={14} className="animate-spin" /> : <Download size={14} />}
                          {busy ? '安装中…' : '安装'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
