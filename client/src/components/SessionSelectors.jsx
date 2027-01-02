// P2.0 组件抽离:ModelSelector / ProviderSwitcher / RemoteControlButton 从 App.jsx
// 迁出为独立文件 —— ChatInput(composer 工具行)与 App 都要用它们,而 App import
// ChatInput,留在 App.jsx 会形成循环 import。逻辑原样搬运,不改行为。
import React, { useState, useRef, useEffect, useCallback, useMemo, useContext } from 'react';
import { ChevronDown, ChevronRight, Check, X, Settings, Server, Loader2, Smartphone, Pencil, Cpu, AlertTriangle } from './Icon.jsx';
import { AnchoredPopover, fixedCalibration } from './AnchoredPopover.jsx';
import { ComposerProviderContext, ProviderSourceBadge, bindingCacheKeyOf, isLocalSessionProviderAllowed, putSessionProviderBinding } from './SessionProviderSelector.jsx';
import { useStore } from '../stores/sessionStore.js';
import { ModelBadge, ProviderMark } from './ModelBadge.jsx';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { mergeProviderLists, rowIsCurrent } from '../utils/providerList.js';
import { makeProviderModelGuard, resolveSelectorModel } from '../utils/routing.js';
import { HOME_DRAFT_KEY, queueKeyFor } from '../utils/steerQueue.js';
import { HOME_DRAFT_BINDING_KEY, isSafePropertyKey, resolveEffectiveModelContextFromBinding, resolveProviderDescriptorById, resolveProviderOperationTarget, resolveSessionProviderBindingForPermKey } from '../utils/sessionProviderModel.js';
import { nativeContextWindow } from '../utils/contextWindow.js';
import { notifyOauthMissing } from '../utils/officialAuth.js';
import { ModelPickModal, replaceModelLines, stripJunkModels } from './ModelPickModal.jsx';
import { fetchProviderList, getCachedProviderList } from '../utils/providerListFetch.js';
import { registerAuthResetCleanup } from '../utils/bootstrapClient.js';
import ProviderListWarning from './ProviderListWarning.jsx';
import { isImeKeydown, isImeReactKeydown } from '../utils/imeGuard.js';
import { EFFORT_LEVELS, effortCapsFor, effortAllowed, effortMemoryKey, resolveEffortOnModelChange, useEffortFallback, sanitizeGlobalEffort, readGlobalEffort, readOwnEffort, sanitizeCustomModels } from '../utils/effortCaps.js';

const EMPTY_ARRAY = Object.freeze([]);

// r125:从 GET /api/providers 的三张表里认出"当前激活的是哪一条、属于哪一类、勾选结果写回哪个键"。
// 自定义优先(可编辑项吞并同名导入项时,激活的是自定义那条);官方行(category official)的选择键
// 恒为 builtin-official(列表在已导入机器上给的就是这个合成 id,真 cc-switch 官方行 id 也归到它);
// 其余 claude / openai 导入行以自己的 id 为键。三张表都没有 isCurrent 时返回 null(由调用方兜底)。
export const BUILTIN_OFFICIAL_ID = 'builtin-official';
export function resolveCurrentProvider(d) {
  const custom = (Array.isArray(d?.customProviders) ? d.customProviders : []).find((p) => p?.isCurrent);
  if (custom) return { kind: 'custom', id: custom.id, name: custom.name, type: custom.type, baseURL: custom.baseURL, models: custom.models || [], selectionKey: null };
  const claude = (Array.isArray(d?.providers) ? d.providers : []).find((p) => p?.isCurrent);
  if (claude) {
    const official = claude.category === 'official' || claude.id === BUILTIN_OFFICIAL_ID;
    return { kind: official ? 'official' : 'claude', id: claude.id, name: claude.name, models: claude.models || [], selectionKey: official ? BUILTIN_OFFICIAL_ID : claude.id };
  }
  const openai = (Array.isArray(d?.openaiProviders) ? d.openaiProviders : []).find((p) => p?.isCurrent);
  if (openai) return { kind: 'openai', id: openai.id, name: openai.name, models: openai.models || [], selectionKey: openai.id };
  return null;
}

// r381: ProviderSourceBadge 移至零循环依赖的 SessionProviderSelector.jsx，此处原样 re-export 保持兼容性。
export { ProviderSourceBadge };

function findSessionByPermKey(s, permKey) {
  if (!s || !permKey || permKey === HOME_DRAFT_KEY) return null;
  const panes = Array.isArray(s.paneSessions) ? s.paneSessions : EMPTY_ARRAY;
  for (const item of panes) {
    if (!item || typeof item !== 'object') continue;
    if (item.sessionId && !item.draft && item.sessionId === permKey) return item;
    if (item.draft && item.draftId && queueKeyFor(item) === permKey) return item;
    if (permKey.startsWith('sb-draft:') && item.draft && item.draftId === permKey.slice('sb-draft:'.length)) return item;
  }
  const sel = s.selectedSession;
  if (sel && typeof sel === 'object') {
    if (sel.sessionId && !sel.draft && sel.sessionId === permKey) return sel;
    if (sel.draft && sel.draftId && queueKeyFor(sel) === permKey) return sel;
    if (permKey.startsWith('sb-draft:') && sel.draft && sel.draftId === permKey.slice('sb-draft:'.length)) return sel;
  }
  return null;
}

// r370: AnchoredPopover 与 fixedCalibration 已抽离至零业务、零 store 依赖的 ./AnchoredPopover.jsx，
// 此处原样 re-export 保持既有导入方 100% 向后兼容。
export { AnchoredPopover, fixedCalibration };

const REMOTE_STABLE_LABELS = Object.freeze(['远程', '连接中', '已激活']);

// Header button that hands the active session off to phone control. Like
// Claude Desktop, the server hosts `claude --remote-control --resume <id>` on a
// HIDDEN pseudo-terminal (node-pty) — no terminal window pops up. The Claude
// mobile app then takes over the SAME account/session via Anthropic's relay;
// the GUI keeps syncing via jsonl. While active, the composer is locked to
// avoid two processes writing the same session file. Clicking again reclaims.
// Disabled until the session exists (a sessionId is needed to --resume).
// stacked:顶栏用的竖排形态(图标上/文字下),与相邻的「主题」「设置」按钮同结构同高
// (px-1.5 py-1 + 15px 图标 + 9px 标签)。不传时保持横排小按钮,供手机菜单那行复用。
export function RemoteControlButton({ session, stacked }) {
  const [busy, setBusy] = useState(false);
  const sid = session?.sessionId || null;
  const cwd = session?.projectPath || null;
  const active = useStore((s) => (sid ? !!s.remoteControlled[sid] : false));
  // Remote Control 是第一方能力:CLI 自 2.1.196 起,ANTHROPIC_BASE_URL 指向 api.anthropic.com
  // 以外的主机即禁用。切第三方必写该变量 → 此时按钮置灰(服务端另有硬门,见
  // server/routes/remote-control.js;这里只是别让用户点了才知道)。门控写法同
  // useVisiblePermissionModes 的「自动」档。providerHint 判据是 base URL 主机名,回环代理
  // 落 'unknown' 而不是 'anthropic' —— 方向正确。
  const isOfficial = useStore((s) => (s.currentProvider?.providerHint || 'anthropic') === 'anthropic');

  // 激活期间轮询已有的状态端点:服务端在 pty 输出里发现 CLI 拒绝激活(未登录订阅 / 灰度
  // 未放量等)会杀掉进程并把状态改回未激活;RC 会话在手机侧结束时同理。不跟着解锁的话,
  // 按钮会一直显示「已激活」、输入框一直锁着,而手机根本没接上。
  useEffect(() => {
    if (!sid || !active) return;
    const timer = setInterval(async () => {
      try {
        const r = await fetch(`/api/remote-control?sessionId=${encodeURIComponent(sid)}`);
        const d = await r.json();
        if (d?.active) return;
        useStore.getState().setRemoteControl(sid, false);
        // failure 由服务端读一次即清 → 多处挂载也只提示一次。
        if (d?.failure) confirmDialog('远程控制未能激活：' + d.failure);
      } catch {}
    }, 5000);
    return () => clearInterval(timer);
  }, [sid, active]);

  const toggle = async () => {
    if (!sid || busy) return;
    setBusy(true);
    try {
      const url = active ? '/api/remote-control/stop' : '/api/remote-control';
      const r = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, cwd }),
      });
      const d = await r.json();
      // r249a:远程控制的信任判定按码说明原因(家目录、无法核实、命令行里没有信任记录),不弹信任框
      if (!r.ok && d?.code === 'WORKSPACE_NOT_TRUSTED' && d?.trust?.nativeRequired) throw new Error('远程控制需要命令行里有这个工作区的信任记录（桌面客户端内的信任不算）。请先在终端里进入该文件夹运行 claude 并确认信任，再开启远程控制。');
      if (!r.ok) throw new Error(d.error || r.status);
      useStore.getState().setRemoteControl(sid, !active);
    } catch (e) {
      confirmDialog((active ? '收回远程控制失败：' : '开启远程控制失败：') + e.message);
    }
    setBusy(false);
  };

  const statusLabel = busy ? '连接中' : (active ? '已激活' : '远程');

  return (
    <button
      type="button"
      onClick={toggle}
      // 已激活时不受 provider 门控影响 —— 激活后切了 provider 仍需能点「收回控制」。
      disabled={!sid || busy || (!isOfficial && !active)}
      title={!sid
        ? '先发送一条消息创建会话，再开启远程控制'
        : active
          ? '已在手机上远程控制此会话 · 点击收回控制'
          : isOfficial
            ? '在手机上同账号控制此会话（用 Claude App 接管，需官方 Anthropic 端点 + claude.ai 订阅登录）'
            : '当前 provider 非官方 Anthropic，远程控制不可用。'}
      className={`border border-transparent transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
        stacked
          ? 'px-1.5 py-1 rounded-lg flex flex-col items-center gap-0.5'
          : 'min-w-7 md:h-7 max-md:min-h-7 max-md:py-1 px-2 rounded-control flex items-center justify-center gap-1 text-[length:var(--fs-ui)] leading-[1.2] font-body'
      } ${active
        ? 'bg-success/15 text-success'
        : 'text-ink-muted hover:text-ink cg-hover'}`}
    >
      {busy
        ? <Loader2 size={stacked ? 16 : 16} className="shrink-0 animate-spin" />
        : <Smartphone size={stacked ? 16 : 16} className="shrink-0" />}
      <span className={`ctrl-label cgui-stable-btn border-0 ${stacked ? 'text-[length:var(--fs-meta)] leading-[1.2] font-body' : 'whitespace-nowrap'}`}>
        {REMOTE_STABLE_LABELS.map((slot) => (
          <span key={slot} className="cgui-stable-slot" aria-hidden="true">
            <span className="cgui-stable-ghost-text" data-label={slot} />
          </span>
        ))}
        <span className="cgui-stable-slot">{statusLabel}</span>
      </span>
    </button>
  );
}

// r16-2:低额度红点。数据与用量面板那张额度卡同源(/api/provider-quota,服务端 60s
// 缓存,几处订阅者共享同一份),只有**当前激活的 provider** 有数据 —— 服务端只查它。
// 平时不占地方,只在余额低于阈值 / 用量超阈值时亮。
function useProviderQuotaLow() {
  const [low, setLow] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () => fetch('/api/provider-quota').then((r) => r.json())
      .then((d) => { if (alive) setLow(!!d?.low); }).catch(() => {});
    load();
    window.addEventListener('cgui:chat-done', load);
    window.addEventListener('cgui:provider-change', load);
    const id = setInterval(load, 120_000);
    return () => {
      alive = false;
      window.removeEventListener('cgui:chat-done', load);
      window.removeEventListener('cgui:provider-change', load);
      clearInterval(id);
    };
  }, []);
  return low;
}

// 点红点 = 跳用量面板(那里有完整的方向词/周期/重置时间)。stopPropagation 防止顺带
// 触发外层按钮(顶栏那颗是 popover 开关的兄弟节点,列表那颗是切换行的兄弟节点)。
function QuotaLowDot({ className = '', onJump }) {
  return (
    <button
      type="button"
      title="额度偏低 —— 点击查看用量面板"
      aria-label="额度偏低,查看用量面板"
      onClick={(e) => {
        e.stopPropagation();
        onJump?.();
        window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'usage' } }));
      }}
      className={`w-2 h-2 rounded-full bg-error shrink-0 ${className}`}
    />
  );
}

// 修正批#6:Provider 切换列表 —— 单一列表(mergeProviderLists,与管理页同一数据
// 选择器):官方置顶、其余按名称序,来源用小徽章标注,不再按来源分组。
// 点行即切,当前项打勾;增删改/测试/隐藏/导入在 设置→Provider(底部直达链)。
export function ProviderSwitchList({ onSwitched }) {
  // r125:首帧用最近一次成功的列表(模块级缓存),本组件每次展开都重新挂载,不能每次都从空列表起;
  // 加载失败(服务端报错 / 形状不对 / 超时)不动列表,只显示错误行 + 「重试」(P3-1)。
  const cached = getCachedProviderList();
  const [providers, setProviders] = useState(() => (Array.isArray(cached?.providers) ? cached.providers : []));
  const [openaiProviders, setOpenaiProviders] = useState(() => (Array.isArray(cached?.openaiProviders) ? cached.openaiProviders : []));
  const [customProviders, setCustomProviders] = useState(() => (Array.isArray(cached?.customProviders) ? cached.customProviders : []));
  const [listError, setListError] = useState('');
  // r126:服务端的结构化警告(某份配置 json 损坏 / cc-switch 库出错),每次重新打开本列表都重拉,修好即消失。
  const [listWarnings, setListWarnings] = useState(() => (Array.isArray(cached?.warnings) ? cached.warnings : []));
  const [hiddenProviders, setHiddenProviders] = useState(new Set());
  const [switching, setSwitching] = useState(false);
  const quotaLow = useProviderQuotaLow();
  // Optimistic current id(cc-switch db 的 is_current 我们不写,切换后本地标记)。
  const [activeId, setActiveId] = useState(null);

  const load = () => {
    // 同一时刻只有一个 /api/providers 在飞(fetchProviderList 在途复用,P3-2)。
    fetchProviderList().then((d) => {
      setProviders(d.providers);
      setOpenaiProviders(Array.isArray(d.openaiProviders) ? d.openaiProviders : []);
      setCustomProviders(Array.isArray(d.customProviders) ? d.customProviders : []);
      setListWarnings(Array.isArray(d.warnings) ? d.warnings : []);
      setListError('');
    }).catch((e) => setListError(e?.message || '加载失败'));
    fetch('/api/prefs/hidden-providers').then((r) => r.json())
      .then((d) => setHiddenProviders(new Set(Array.isArray(d.hidden) ? d.hidden : [])))
      .catch(() => {});
  };
  // 挂载即拉(本组件仅在 provider 段展开时挂载,展开即最新);外部改配置也跟着刷新。
  useEffect(() => {
    load();
    const onCh = () => load();
    window.addEventListener('cgui:provider-change', onCh);
    return () => window.removeEventListener('cgui:provider-change', onCh);
  }, []);

  // 审计批挂账:isCur 兼配 dupOf 里的 id(激活的是被合并的导入项时保留行照常高亮)。
  const isCur = (p) => rowIsCurrent(p, activeId);

  const switchTo = async (id, model) => {
    setSwitching(true);
    try {
      const r = await fetch('/api/provider/switch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(model ? { id, model } : { id }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '切换失败');
      notifyOauthMissing(d); // r10-10:切官方但未检测到订阅登录 → 全局横幅指引
      setActiveId(id);
      useStore.getState().clearModelOverrides?.();
      useStore.getState().fetchProvider?.();
      useStore.getState().fetchModel?.();
      window.dispatchEvent(new CustomEvent('cgui:provider-change'));
      onSwitched?.();
    } catch (e) {
      confirmDialog('切换 provider 失败：' + e.message);
    }
    setSwitching(false);
  };

  // 修正批#7:「管理 Provider」不再跳设置(Provider tab 已删),改开独立管理弹窗
  // (App.jsx ProviderManagerModal 监听此事件)。
  const openManager = () => {
    onSwitched?.();
    window.dispatchEvent(new CustomEvent('cgui:open-provider-manager'));
  };
  // 行内编辑:直达管理弹窗并定位到该 provider(自定义项直接进编辑态;导入项的
  // 档位映射/模型管理本就在弹窗内联展开)。官方项无可编辑内容,不给按钮。
  // 手机端不派发此事件(管理走全屏页),按钮仅桌面显示。
  const openEdit = (p) => {
    onSwitched?.();
    window.dispatchEvent(new CustomEvent('cgui:open-provider-manager', { detail: { editId: p.id } }));
  };

  // 审计批挂账:hidden 传入选择器,在合并前过滤 —— 隐藏的导入项不参与吞并/不进「含导入」徽章。
  const rows = mergeProviderLists({ providers, openaiProviders, customProviders, hidden: hiddenProviders });

  return (
    <div>
      <p className="px-3 pt-1 text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
        切换会改写 <code className="font-mono">~/.claude/settings.json</code>（自动备份），<b>对新发的消息生效</b>。
      </p>
      {rows.map((p) => (
        <div key={p.id} className={`flex items-center group/prov ${isCur(p) ? 'bg-accent-subtle' : ''}`}>
          {/* data-provider-id:INTERFACE-r125 §D 行锚点(挂在可点的切换按钮上,即"行"本身)。 */}
          <button type="button" disabled={switching} onClick={() => switchTo(p.id)} data-provider-id={p.id}
            className={`flex-1 min-w-0 text-left px-3 py-1.5 flex items-center gap-2 hover:bg-canvas-warm transition-colors ${switching ? 'opacity-50' : ''}`}>
            {/* r78:每行的 provider 头像(用户设的 emoji / 内置图标 / 上传图;未设按名字回落)。 */}
            <ProviderMark row={p} name={p.name} official={p.source === 'official'} size={15} />
            <span title={p.name} className={`flex-1 min-w-0 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body truncate ${isCur(p) ? 'text-accent font-medium' : 'text-ink'}`}>{p.name}</span>
            {p.source !== 'official' && p.type && (
              <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-px bg-canvas-deep text-ink-faint rounded font-mono shrink-0">{p.type}</span>
            )}
            {isCur(p) && <Check size={14} className="text-accent shrink-0" />}
          </button>
          {isCur(p) && quotaLow && <QuotaLowDot className="mr-1.5" onJump={() => onSwitched?.()} />}
          {p.source !== 'official' && (
            <button type="button" onClick={() => openEdit(p)} title="编辑该 Provider"
              className="p-1 mr-1.5 text-ink-faint hover:text-accent shrink-0 opacity-0 group-hover/prov:opacity-100 group-focus-within/prov:opacity-100 transition-opacity max-md:hidden">
              <Pencil size={14} />
            </button>
          )}
        </div>
      ))}
      {/* r126:配置文件损坏 / cc-switch 库出错的警告行(哪个文件、备份在哪、怎么处理;锚点 provider-list-warning)。 */}
      <ProviderListWarning warnings={listWarnings} className="mx-3 my-1" />
      {/* r125:加载失败只加一行说明 + 「重试」,上面的列表保持上一次成功的结果(P3-1)。 */}
      {listError && (
        <div data-testid="provider-list-error"
          className="mx-3 my-1 px-2 py-1.5 rounded border border-warning/30 bg-warning/10 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-warning font-body flex items-center gap-2">
          <span className="flex-1 min-w-0 truncate" title={listError}>
            Provider 列表加载失败：{listError}{rows.length ? '。当前显示的是上一次加载的结果。' : ''}
          </span>
          <button type="button" onClick={load}
            className="shrink-0 px-1.5 py-0.5 rounded border border-warning/40 hover:bg-warning/15 transition-colors">重试</button>
        </div>
      )}
      <button onClick={openManager}
        className="w-full text-left px-3 py-2 mt-1 text-[length:var(--fs-ui)] leading-[1.2] text-accent hover:bg-canvas-warm border-t border-canvas-deep font-body flex items-center gap-1.5">
        <Settings size={14} /> 管理 Provider（增删改 · 测试 · 隐藏 · 导入）→
      </button>
    </div>
  );
}

// r277: 共享模型目录与当前 Provider 选择状态加载器。
// ModelSelector 迁入每个会话/首页输入框后，多屏会同时挂载多个实例，而空项目态也可能暂未挂载。
// 由本共享加载器负责单飞去重 + 订阅广播，ProviderSwitcher 与所有 ModelSelector 共用同一份请求与缓存，
// 既避免多屏重复刷 /api/model，又确保任何状态下顶栏 Provider 显示名与全局模型目录都第一时间就绪。
const _modelCatalogState = { provider: '', curProv: null, hasSelection: false, rawProviders: null, selections: {}, loaded: false };
const _modelCatalogListeners = new Set();
let _modelCatalogInflight = null;
let _modelCatalogCtrl = null;
let _modelCatalogListening = false;
let _modelCatalogSeq = 0;

function _emitModelCatalog() {
  const snap = {
    provider: _modelCatalogState.provider,
    curProv: _modelCatalogState.curProv,
    hasSelection: _modelCatalogState.hasSelection,
  };
  for (const fn of _modelCatalogListeners) {
    try { fn(snap); } catch {}
  }
}

function _patchModelCatalog(partial) {
  Object.assign(_modelCatalogState, partial);
  _emitModelCatalog();
}

/** r398 M2: 认证切域/登出幂等清空共享模型目录模块缓存并中止/作废在飞 loadModelCatalog。 */
export function resetModelCatalogCache() {
  _modelCatalogSeq += 1;
  const ctrl = _modelCatalogCtrl;
  _modelCatalogCtrl = null;
  _modelCatalogInflight = null;
  _modelCatalogState.provider = '';
  _modelCatalogState.curProv = null;
  _modelCatalogState.hasSelection = false;
  _modelCatalogState.rawProviders = null;
  _modelCatalogState.selections = {};
  _modelCatalogState.loaded = false;
  if (ctrl) {
    try { ctrl.abort(); } catch {}
  }
  _emitModelCatalog();
}

registerAuthResetCleanup(resetModelCatalogCache);

export function loadModelCatalog(force = false) {
  if (!force && _modelCatalogInflight) return _modelCatalogInflight;
  if (!force && _modelCatalogState.loaded) return Promise.resolve(_modelCatalogState);
  const seq = ++_modelCatalogSeq;
  const prevCtrl = _modelCatalogCtrl;
  if (prevCtrl) {
    try { prevCtrl.abort(); } catch {}
  }
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  _modelCatalogCtrl = ctrl;
  const signal = ctrl?.signal;
  const job = (async () => {
    let modelOk = false;
    let provOk = false;

    const pModel = fetch('/api/model', signal ? { signal } : undefined).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }).then((data) => {
      if (seq !== _modelCatalogSeq) return;
      modelOk = true;
      const prov = data.provider || '';
      _modelCatalogState.provider = prov;
      useStore.setState({ providerName: prov });
      if (data.model) useStore.setState({ currentModel: data.model });
      if (Array.isArray(data.available)) useStore.setState({ availableModels: data.available });
      try {
        const defEffort = sanitizeGlobalEffort(data.defaultEffort);
        if (!readGlobalEffort() && defEffort) useStore.setState({ effort: defEffort });
        useStore.setState({ defaultEffort: defEffort });
      } catch {}
      _emitModelCatalog();
    }).catch(() => {});

    const remoteAuthNow = useStore.getState().remoteAuth;
    const isReadonlyApprove = remoteAuthNow?.resolved === true && remoteAuthNow?.accessProfile === 'readonly-approve';
    const pProv = isReadonlyApprove
      ? Promise.resolve().then(() => { provOk = true; })
      : Promise.all([
          fetchProviderList(),
          fetch('/api/provider-models', signal ? { signal } : undefined).then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
          }),
        ]).then(([d, pm]) => {
          if (seq !== _modelCatalogSeq) return;
          provOk = true;
          const raw = d || {};
          const cur = resolveCurrentProvider(raw);
          const selections = (pm && typeof pm.selections === 'object' && pm.selections) || {};
          _modelCatalogState.curProv = cur;
          _modelCatalogState.hasSelection = !!(cur?.selectionKey && Array.isArray(selections[cur.selectionKey]) && selections[cur.selectionKey].length);
          _modelCatalogState.rawProviders = raw;
          _modelCatalogState.selections = selections;
          useStore.setState({ providerCatalogRaw: raw, providerModelSelections: selections });
          _emitModelCatalog();
        }).catch(() => {});

    await Promise.all([pModel, pProv]);
    if (seq === _modelCatalogSeq && modelOk && provOk) {
      _modelCatalogState.loaded = true;
    }
    if (seq === _modelCatalogSeq && modelOk) {
      const prov = _modelCatalogState.provider;
      const latestAuth = useStore.getState().remoteAuth;
      const isLocalNow = latestAuth?.resolved === true && latestAuth?.isLocal === true;
      if (isLocalNow && prov && !useStore.getState().fetchedByProvider[prov]) {
        const curId = _modelCatalogState.curProv?.id;
        fetch('/api/provider/fetch-models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(curId ? { id: curId } : {}),
          ...(signal ? { signal } : null),
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (seq !== _modelCatalogSeq || !d) return;
            useStore.getState().setFetchedModels(prov, Array.isArray(d.models) ? d.models : []);
          })
          .catch(() => {});
      }
    }
    return _modelCatalogState;
  })().finally(() => {
    if (_modelCatalogInflight === job) _modelCatalogInflight = null;
    if (_modelCatalogCtrl === ctrl) _modelCatalogCtrl = null;
  });
  _modelCatalogInflight = job;
  return job;
}

function _ensureProviderChangeBridge() {
  if (_modelCatalogListening || typeof window === 'undefined') return;
  _modelCatalogListening = true;
  window.addEventListener('cgui:provider-change', () => {
    loadModelCatalog(true);
  });
}

// r304: 桌面 ModelSelector 与手机 MobileModelPage 共用同一份模型目录订阅与拉取/写回逻辑，
// 避免桌面/手机出现平行实现。
export function useModelCatalog() {
  const [catalog, setCatalog] = useState(() => ({
    provider: _modelCatalogState.provider,
    curProv: _modelCatalogState.curProv,
    hasSelection: _modelCatalogState.hasSelection,
  }));
  useEffect(() => {
    _ensureProviderChangeBridge();
    const onSnap = (snap) => setCatalog(snap);
    _modelCatalogListeners.add(onSnap);
    setCatalog((prev) => (
      prev.provider === _modelCatalogState.provider
      && prev.curProv === _modelCatalogState.curProv
      && prev.hasSelection === _modelCatalogState.hasSelection
        ? prev
        : {
            provider: _modelCatalogState.provider,
            curProv: _modelCatalogState.curProv,
            hasSelection: _modelCatalogState.hasSelection,
          }
    ));
    loadModelCatalog(false);
    return () => {
      _modelCatalogListeners.delete(onSnap);
    };
  }, []);
  return catalog;
}

export async function fetchProviderModelCandidates({
  curProv,
  provider,
  fetchedKey,
  availableModels = EMPTY_ARRAY,
  customModels = EMPTY_ARRAY,
  fetched = EMPTY_ARRAY,
  hasSelection = false,
  isSessionBound = false,
  bindingUnavailable = false,
  allowGlobalFallback = true,
}) {
  const target = resolveProviderOperationTarget({
    curProv,
    globalCurProv: _modelCatalogState.curProv,
    isSessionBound,
    bindingUnavailable,
    allowGlobalFallback,
  });
  if (target.blocked) {
    return {
      prov: null,
      candidates: [],
      existing: [],
      note: `拉取失败：${target.reason}`,
    };
  }
  let prov = target.prov;
  if (!prov && !target.noGlobalFallback) {
    try { await loadModelCatalog(false); } catch {}
    prov = _modelCatalogState.curProv;
  }
  if (!prov && !target.noGlobalFallback) {
    try {
      prov = resolveCurrentProvider(await fetchProviderList());
      if (prov) _patchModelCatalog({ curProv: prov });
    } catch {}
  }
  const isCustom = prov?.kind === 'custom';
  // 预勾集必须在写入实时目录之前取:官方 / 导入项没有选择时,下拉里并入的就是上一次的实时目录,
  // 拉完再算会把本次目录里的新模型也当成"正在显示"全部预勾。
  const safeCustomModels = sanitizeCustomModels(customModels);
  const shownBefore = isCustom
    ? (prov.models || [])
    : [...availableModels.map((m) => m.id), ...(hasSelection ? [] : fetched), ...safeCustomModels];
  const reqBody = prov?.id ? { id: prov.id } : {};
  const r = await fetch('/api/provider/fetch-models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reqBody),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  const models = Array.isArray(d.models) ? d.models : [];
  // 实时目录进 store(官方 / 导入项无选择时下拉照旧并入全部);失败 / 空目录不覆盖上一次的目录。
  const provKey = target.noGlobalFallback
    ? (fetchedKey || (prov?.id ? `id:${prov.id}` : ''))
    : (fetchedKey || provider || _modelCatalogState.provider);
  if (models.length && provKey) useStore.getState().setFetchedModels(provKey, models);
  // r125:三类 provider 都走勾选弹窗(P2-1)——目录只作候选,确认的才写回。
  const candidates = stripJunkModels(models);
  if (!candidates.length) {
    // P2-4 / C4:失败或空目录不弹窗,给一句含「失败」或「未返回」的原因(上游 note 原样附后)。
    return {
      prov,
      candidates: [],
      existing: [],
      note: d.ok === false
        ? `拉取失败：${d.note || d.error || '上游未返回模型目录'}`
        : `未返回可用模型${d.note ? `：${d.note}` : ''}`,
    };
  }
  const candidateSet = new Set(candidates);
  const existing = isCustom ? shownBefore : [...new Set(shownBefore.filter((id) => candidateSet.has(id)))];
  return { prov, candidates, existing, note: '' };
}

// 勾选确认(r125 以勾选为准):该 provider 的 models = 弹窗最终勾选集(勾掉的移除、新勾的
// 加入;不在本次目录里的既有 id 原样保留,见 replaceModelLines),PUT 持久化。PUT 会同步
// 激活 provider 的模型快照,故 provider-change 事件后重读 /api/model 即见新列表。
// 官方 / 导入项(P2-2):选择 = 弹窗最终勾选 ∩ 本次目录,写进每 provider 模型选择存储
// (PUT /api/provider-models/<键>);服务端 /api/model 随即只给选择 + 当前模型 + 别名。
export async function savePickedProviderModels({
  curProv,
  candidates = EMPTY_ARRAY,
  ids = EMPTY_ARRAY,
  isSessionBound = false,
  bindingUnavailable = false,
  allowGlobalFallback = true,
}) {
  const target = resolveProviderOperationTarget({
    curProv,
    globalCurProv: _modelCatalogState.curProv,
    isSessionBound,
    bindingUnavailable,
    allowGlobalFallback,
  });
  if (target.blocked) throw new Error(target.reason);
  const prov = target.prov;
  if (!prov || !ids.length) return { ok: false, skipped: true, note: '' };
  if (prov.kind === 'custom') {
    const nextModels = replaceModelLines(prov.models || [], candidates, ids);
    const r = await fetch(`/api/custom-providers/${prov.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: prov.name, type: prov.type, baseURL: prov.baseURL, models: nextModels }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || '保存失败');
    if (_modelCatalogState.curProv?.id === prov.id) {
      _patchModelCatalog({ curProv: { ...prov, models: nextModels } });
    }
    const prevRaw = useStore.getState().providerCatalogRaw;
    if (prevRaw && Array.isArray(prevRaw.customProviders)) {
      const nextRaw = {
        ...prevRaw,
        customProviders: prevRaw.customProviders.map((item) => (
          item?.id === prov.id ? { ...item, models: nextModels } : item
        )),
      };
      _modelCatalogState.rawProviders = nextRaw;
      useStore.setState({ providerCatalogRaw: nextRaw });
    }
    await useStore.getState().fetchModel?.();
    window.dispatchEvent(new CustomEvent('cgui:provider-change'));
    return { ok: true, count: nextModels.length, note: `已更新模型列表：${nextModels.length} 个` };
  }
  const candidateSet = new Set(candidates);
  const selection = ids.filter((id) => candidateSet.has(id));
  if (!selection.length) return { ok: false, skipped: true, note: '未勾选任何模型，未做修改' };
  if (!isSafePropertyKey(prov.selectionKey)) return { ok: false, skipped: true, note: '服务商标识不合法，未做修改' };
  const r = await fetch(`/api/provider-models/${encodeURIComponent(prov.selectionKey)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ models: selection }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || '保存失败');
  if (_modelCatalogState.curProv?.selectionKey === prov.selectionKey) {
    _patchModelCatalog({ hasSelection: true });
  }
  const prevSel = useStore.getState().providerModelSelections || {};
  const nextSel = { ...prevSel, [prov.selectionKey]: selection };
  _modelCatalogState.selections = nextSel;
  useStore.setState({ providerModelSelections: nextSel });
  await useStore.getState().fetchModel?.();
  window.dispatchEvent(new CustomEvent('cgui:provider-change'));
  return { ok: true, count: selection.length, note: `已更新模型列表：${selection.length} 个` };
}

function formatComposerModelLabel(model) {
  if (!model) return '';
  return (model.replace(/\[.*?\]/g, '').replace(/-\d{8}$/, '').trim()) || model;
}

// 修正批#1b:Provider 独立按钮(顶栏,与模型分开)。弹层复用 ProviderSwitchList
// (切换真调 /api/provider/switch);`cgui:open-provider` 事件(错误回合"检查
// Provider 设置"按钮)指向本弹层 —— 顶栏单实例,respondOpenProvider 恒开。
// 挂载时触发共享 loadModelCatalog 确保无输入框空态下也能拉齐 providerName 与可用模型。
export function ProviderSwitcher({ hideLabel = false, tourAnchor = false, respondOpenProvider = false, drop = 'down' }) {
  const providerHint = useStore((s) => s.currentProvider?.providerHint || 'anthropic');
  const provider = useStore((s) => s.providerName || '');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const quotaLow = useProviderQuotaLow();
  const label = provider || (providerHint === 'anthropic' ? 'Anthropic' : providerHint);

  useEffect(() => {
    _ensureProviderChangeBridge();
    loadModelCatalog(false);
  }, []);

  useEffect(() => {
    if (!respondOpenProvider) return;
    const onOpenProvider = () => setOpen(true);
    window.addEventListener('cgui:open-provider', onOpenProvider);
    return () => window.removeEventListener('cgui:open-provider', onOpenProvider);
  }, [respondOpenProvider]);

  return (
    <div ref={wrapRef} className="relative" data-cgui="provider-selector" data-tour={tourAnchor ? 'provider-selector' : undefined}>
      <button onClick={() => setOpen(!open)}
        className="flex items-center gap-1 md:h-7 max-md:min-h-7 max-md:py-1 px-2 rounded-control text-ink-muted hover:text-ink cg-hover transition-colors"
        title={`Provider: ${label} — 点击切换;增删改/测试在弹层底部「管理 Provider」`}>
        <Server size={16} className="text-ink-muted shrink-0" />
        {!hideLabel && <span className="ctrl-label text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink-muted whitespace-nowrap max-w-[96px] truncate">{label}</span>}
        <ChevronDown size={14} className="ctrl-caret text-ink-faint shrink-0" />
      </button>
      {/* r16-2:低额度红点(按钮的兄弟节点,不嵌套在 button 里) */}
      {quotaLow && <QuotaLowDot className="absolute -top-0.5 -right-0.5" />}
      <AnchoredPopover anchorRef={wrapRef} open={open} onRequestClose={() => setOpen(false)} drop={drop}
        className="w-72 max-w-[calc(var(--app-w,100vw)-1.5rem)] py-1 max-h-[min(calc(var(--app-h,100dvh)*0.6),calc(var(--app-h,100dvh)-6rem))] overflow-y-auto">
        {/* data-testid="provider-switch-list":INTERFACE-r125 §D 切换列表根(头 + 列表一起,即浮层里
            "同时罩住当前 provider 标题与「管理 Provider」的最深容器")。 */}
        <div data-testid="provider-switch-list">
          <div className="px-3 py-1.5 text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint uppercase tracking-wider font-body border-b border-canvas-deep">
            Provider · 当前 <b className="normal-case">{label}</b>
          </div>
          <ProviderSwitchList onSwitched={() => setOpen(false)} />
        </div>
      </AnchoredPopover>
    </div>
  );
}

// r349 M3 / r381: 单卡片原地下钻互斥服务商/模型/思考强度选择器（彻底废除双层 SideSubmenuPortal）。
// 每次打开复位至 view='root' 并清空搜索词；provider-submenu / model-submenu / effort-submenu 严格互斥；
// 选中服务商后自动切入 model 子页展示变化后的候选模型；选中模型/提交自定义 ID 同步触发思考回落并自动退回 root；选中思考强度直接关闭整卡。
export function ModelSelector({ compact = false, permKey = null, effortPermKey = undefined, tourAnchor = false, drop = 'down', variant = 'default' }) {
  // 严格区分显式 null 与未传 undefined：首页传 permKey={HOME_DRAFT_KEY} effortPermKey={null} 维持写全局默认语义。
  const effectiveEffortKey = effortPermKey === undefined ? permKey : effortPermKey;
  const composerCtx = useContext(ComposerProviderContext);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const storeSession = useStore((s) => findSessionByPermKey(s, permKey));
  const targetSession = composerCtx?.session || storeSession;
  // ChatInput 未透传 session / isRestricted 时，此处按 permKey 从 store 精确解析会话，并仍由全局 remoteAuth 双层 Fail-Closed 门禁收口。
  const isLocalAllowed = isLocalSessionProviderAllowed(remoteAuth, Boolean(composerCtx?.isRestricted));
  const isStreaming = Boolean(composerCtx?.isStreaming);
  const isHomeDraft = permKey === HOME_DRAFT_KEY;
  const isDraftSession = Boolean(targetSession?.draft && !targetSession?.sessionId);
  const targetId = isDraftSession ? (targetSession?.draftId || null) : (targetSession?.sessionId || null);
  const bindingCacheKey = isHomeDraft ? HOME_DRAFT_BINDING_KEY : bindingCacheKeyOf(targetSession);
  const bindingEntry = useStore((s) => (bindingCacheKey ? s.sessionProviderByKey?.[bindingCacheKey] || null : null));

  const globalAvailableModels = useStore((s) => s.availableModels);
  const customModels = useStore((s) => s.customModels);
  const globalCurrentProvider = useStore((s) => s.currentProvider);
  const globalProviderName = useStore((s) => s.providerName || '');
  const globalCurrentModel = useStore((s) => s.currentModel);
  const sessionProviderBinding = useStore((s) => resolveSessionProviderBindingForPermKey(s, permKey));
  const providerCatalogRaw = useStore((s) => s.providerCatalogRaw);
  const providerModelSelections = useStore((s) => s.providerModelSelections);
  const defaultEffort = useStore((s) => s.defaultEffort || '');
  const modelEffortMeta = useStore((s) => s.modelEffortMeta);
  const currentModel = useStore((s) => resolveSelectorModel(s, permKey));
  const effort = useStore((s) => readOwnEffort(s.effortBySession, effectiveEffortKey, s.effort));
  const setModel = (id) => useStore.getState().setModelFor(permKey, id);
  const catalog = useModelCatalog();
  const effectiveCtx = useMemo(() => resolveEffectiveModelContextFromBinding({
    bindingState: sessionProviderBinding,
    providerCatalogRaw,
    providerModelSelections,
    globalAvailableModels,
    globalCurrentProvider,
    globalProviderName: catalog.provider || globalProviderName,
    globalCurrentModel,
  }), [
    sessionProviderBinding,
    providerCatalogRaw,
    providerModelSelections,
    globalAvailableModels,
    globalCurrentProvider,
    catalog.provider,
    globalProviderName,
    globalCurrentModel,
  ]);
  const isSessionBound = effectiveCtx.isSessionBound;
  const bindingUnavailable = effectiveCtx.bindingUnavailable;
  const availableModels = isSessionBound ? effectiveCtx.availableModels : globalAvailableModels;
  const provider = isSessionBound ? effectiveCtx.providerName : catalog.provider;
  const curProv = isSessionBound ? effectiveCtx.curProv : catalog.curProv;
  const hasSelection = isSessionBound ? effectiveCtx.hasSelection : catalog.hasSelection;
  const boundFetchBlocked = isSessionBound && (!curProv || bindingUnavailable);
  const providerHint = isSessionBound ? effectiveCtx.providerHint : (globalCurrentProvider?.providerHint || 'anthropic');
  const openAIProtocol = isSessionBound
    ? (effectiveCtx.protocol === 'openai')
    : ((globalCurrentProvider?.protocol || 'anthropic') === 'openai');

  const bareModelId = String(currentModel || '').replace(/\[1m\]/i, '');
  const caps = effortCapsFor(modelEffortMeta, currentModel);
  const effortMemKey = effortMemoryKey(providerHint, bareModelId);
  const locked = caps.reasoning === false;
  const visibleLevels = EFFORT_LEVELS.filter((e) => e.id === '' || effortAllowed(caps, e.id));
  const currentEffort = EFFORT_LEVELS.find((e) => e.id === effort) || EFFORT_LEVELS[0];
  const displayEffort = effortAllowed(caps, effort || '') ? currentEffort : EFFORT_LEVELS[0];

  const [fellNotice, setFellNotice] = useState(null);
  useEffortFallback({
    permKey: effectiveEffortKey,
    bareModelId,
    meta: modelEffortMeta,
    effort,
    memoryKey: effortMemKey,
    setEffort: (id) => useStore.getState().setEffortFor(effectiveEffortKey, id),
    onNotice: (r) => {
      if (r.reason === 'fallback') {
        const label = EFFORT_LEVELS.find((x) => x.id === r.effort)?.label || r.effort;
        setFellNotice(`该模型不支持原档位,已回落「${label}」`);
      } else if (r.reason === 'locked' && effort) {
        setFellNotice('该模型不支持思考,已回落默认');
      }
    },
  });
  useEffect(() => {
    if (!fellNotice) return;
    const id = setTimeout(() => setFellNotice(null), 5000);
    return () => clearTimeout(id);
  }, [fellNotice]);

  const setEffort = useCallback((id) => {
    useStore.getState().setEffortFor(effectiveEffortKey, id);
    if (bareModelId) { try { localStorage.setItem(effortMemKey, id); } catch {} }
  }, [effectiveEffortKey, bareModelId, effortMemKey]);

  const syncEffortForTargetModel = useCallback((targetModelId) => {
    const bare = String(targetModelId || '').replace(/\[1m\]/i, '');
    if (!bare) return;
    const st = useStore.getState();
    const meta = st.modelEffortMeta;
    const curEff = readOwnEffort(st.effortBySession, effectiveEffortKey, st.effort);
    const nextCaps = effortCapsFor(meta, targetModelId);
    let remembered = '';
    try {
      remembered = localStorage.getItem(effortMemoryKey(providerHint, bare)) || '';
    } catch {}
    const r = resolveEffortOnModelChange(nextCaps, curEff, remembered);
    if (r.changed) {
      st.setEffortFor(effectiveEffortKey, r.effort);
      if (r.reason === 'fallback') {
        const label = EFFORT_LEVELS.find((x) => x.id === r.effort)?.label || r.effort;
        setFellNotice(`该模型不支持原档位,已回落「${label}」`);
      } else if (r.reason === 'locked' && curEff) {
        setFellNotice('该模型不支持思考,已回落默认');
      }
    }
  }, [effectiveEffortKey, providerHint]);

  const [open, setOpen] = useState(false);
  const [view, setView] = useState('root'); // 'root' | 'provider' | 'model' | 'effort'
  const [customInput, setCustomInput] = useState('');
  const [fetchNote, setFetchNote] = useState('');
  const [fetching, setFetching] = useState(false);
  const [query, setQuery] = useState('');
  const [busyProvider, setBusyProvider] = useState(false);
  const [providerCatalogErr, setProviderCatalogErr] = useState('');
  const [fetchedCatalogRaw, setFetchedCatalogRaw] = useState(() => getCachedProviderList());

  const wrapRef = useRef(null);
  const triggerBtnRef = useRef(null);
  const hubPopoverRef = useRef(null);
  const providerRowRef = useRef(null);
  const modelRowRef = useRef(null);
  const effortRowRef = useRef(null);
  const backBtnRef = useRef(null);
  const searchInputRef = useRef(null);
  const providerMenuRef = useRef(null);
  const effortMenuRef = useRef(null);
  const effortLockedRef = useRef(null);
  const prevOpenRef = useRef(false);
  const mountedRef = useRef(true);
  const homeSelectSeqRef = useRef(0);
  const openRef = useRef(open);
  const cacheKeyRef = useRef(bindingCacheKey);
  const targetIdRef = useRef(targetId);
  openRef.current = open;
  cacheKeyRef.current = bindingCacheKey;
  targetIdRef.current = targetId;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      homeSelectSeqRef.current += 1;
    };
  }, []);

  const effectiveCatalogRaw = providerCatalogRaw || fetchedCatalogRaw;
  const providerCatalog = useMemo(
    () => (effectiveCatalogRaw ? mergeProviderLists(effectiveCatalogRaw) : EMPTY_ARRAY),
    [effectiveCatalogRaw],
  );
  const globalProvLabel = catalog.provider || globalProviderName || '';
  const boundProviderLabel = isSessionBound
    ? (effectiveCtx.providerName || sessionProviderBinding?.effective?.name || sessionProviderBinding?.binding?.providerId || '独立服务商')
    : '';
  const providerRowValue = isSessionBound
    ? (bindingUnavailable ? `${boundProviderLabel} · 失效` : boundProviderLabel)
    : (globalProvLabel ? `跟随全局（${globalProvLabel}）` : '跟随全局');
  const providerRowDisabled = !isLocalAllowed || busyProvider || isStreaming || (!targetId && !isHomeDraft);
  const providerRowTitle = !isLocalAllowed
    ? '仅限本机访问时切换单会话服务商'
    : isStreaming
      ? '当前会话正在生成中，结束后可切换服务商'
      : (!targetId && !isHomeDraft)
        ? '发送开启会话后可单独指定'
        : bindingUnavailable
          ? (bindingEntry?.effective?.unavailableReason || '当前会话绑定的服务商已失效，点击重新确认或恢复跟随全局')
          : isSessionBound
            ? `本会话独立使用：${boundProviderLabel}（不影响全局设置）`
            : '当前会话跟随全局默认服务商 · 点击可为本会话单独指定服务商';

  const fetchedCacheKey = isSessionBound
    ? (effectiveCtx.bindingUnavailable ? '' : (curProv?.id ? `id:${curProv.id}` : (effectiveCtx.providerId ? `id:${effectiveCtx.providerId}` : '')))
    : provider;
  const fetched = useStore((s) => (fetchedCacheKey ? s.fetchedByProvider[fetchedCacheKey] : null)) || EMPTY_ARRAY;
  const safeCustomModels = isSessionBound ? EMPTY_ARRAY : sanitizeCustomModels(customModels);
  const [pickCandidates, setPickCandidates] = useState(null);
  const [pickExisting, setPickExisting] = useState(EMPTY_ARRAY);
  const [pickModalOpen, setPickModalOpen] = useState(false);
  const [pickEmptyMsg, setPickEmptyMsg] = useState('');
  const isCustomProvider = curProv?.kind === 'custom';

  const closeAll = useCallback(({ restoreFocus = false } = {}) => {
    setView('root');
    setQuery('');
    setOpen(false);
    if (restoreFocus) {
      try { triggerBtnRef.current?.focus(); } catch {}
      requestAnimationFrame(() => triggerBtnRef.current?.focus());
    }
  }, []);

  const closeSubmenu = useCallback(({ restoreRowFocus = true } = {}) => {
    setView((prev) => {
      if (restoreRowFocus && prev !== 'root') {
        const targetRef = prev === 'effort'
          ? effortRowRef
          : prev === 'provider'
            ? (providerRowRef.current && !providerRowRef.current.disabled ? providerRowRef : modelRowRef)
            : modelRowRef;
        requestAnimationFrame(() => {
          targetRef.current?.focus();
        });
      }
      return 'root';
    });
  }, []);

  const focusSubmenuTarget = useCallback((kind) => {
    requestAnimationFrame(() => {
      if (kind === 'model') {
        searchInputRef.current?.focus();
      } else if (kind === 'provider') {
        const target = providerMenuRef.current?.querySelector('[aria-checked="true"]')
          || providerMenuRef.current?.querySelector('[role="menuitemradio"]');
        target?.focus();
      } else if (kind === 'effort') {
        if (locked) {
          effortLockedRef.current?.focus();
        } else {
          const target = effortMenuRef.current?.querySelector('[aria-checked="true"]')
            || effortMenuRef.current?.querySelector('[role="menuitemradio"]');
          target?.focus();
        }
      }
    });
  }, [locked]);

  const enterSubmenu = useCallback((kind) => {
    setView(kind);
    focusSubmenuTarget(kind);
  }, [focusSubmenuTarget]);

  const loadProviderCatalog = useCallback(() => {
    if (!isLocalAllowed) return;
    fetchProviderList().then((d) => {
      if (d) {
        setFetchedCatalogRaw(d);
        if (useStore.getState().providerCatalogRaw !== d) {
          useStore.setState({ providerCatalogRaw: d });
        }
      }
      setProviderCatalogErr('');
    }).catch((err) => {
      setProviderCatalogErr(err?.message || '服务商列表加载失败');
    });
  }, [isLocalAllowed]);

  useEffect(() => {
    if (!open || view !== 'provider' || !isLocalAllowed) return;
    loadProviderCatalog();
  }, [open, view, isLocalAllowed, loadProviderCatalog]);

  useEffect(() => {
    if (!isLocalAllowed && view === 'provider') setView('root');
  }, [isLocalAllowed, view]);

  useEffect(() => {
    if (!isHomeDraft) return;
    if (remoteAuth?.resolved === true && (remoteAuth?.viaTunnel === true || remoteAuth?.isLocal !== true)) {
      homeSelectSeqRef.current += 1;
      useStore.getState().clearSessionProviderState(HOME_DRAFT_BINDING_KEY);
    }
  }, [isHomeDraft, remoteAuth?.resolved, remoteAuth?.viaTunnel, remoteAuth?.isLocal]);

  const selectProvider = async (nextProviderId) => {
    if (isHomeDraft) {
      if (!isLocalAllowed || busyProvider || isStreaming) return;
      const seq = ++homeSelectSeqRef.current;
      const st = useStore.getState();
      if (nextProviderId === null) {
        st.clearSessionProviderState(HOME_DRAFT_BINDING_KEY);
        const curPin = st.modelBySession?.[HOME_DRAFT_KEY] || '';
        if (curPin) {
          const globalAvail = Array.isArray(st.availableModels) ? st.availableModels : EMPTY_ARRAY;
          const globalOfficial = (st.currentProvider?.providerHint || 'anthropic') === 'anthropic';
          const inGlobal = globalAvail.length > 0
            ? makeProviderModelGuard({
              availableModels: globalAvail,
              customModels: sanitizeCustomModels(st.customModels),
              officialAnthropic: globalOfficial,
            })
            : () => true;
          if (!inGlobal(curPin)) st.clearModelFor?.(HOME_DRAFT_KEY);
        }
      } else {
        if (!isSafePropertyKey(nextProviderId)) return;
        let raw = st.providerCatalogRaw || fetchedCatalogRaw || getCachedProviderList();
        if (!raw) {
          setBusyProvider(true);
          try {
            raw = await fetchProviderList();
            if (raw && mountedRef.current) {
              setFetchedCatalogRaw(raw);
              useStore.setState({ providerCatalogRaw: raw });
            }
          } catch (err) {
            if (mountedRef.current && homeSelectSeqRef.current === seq) {
              setProviderCatalogErr(err?.message || '服务商列表加载失败');
            }
          } finally {
            if (mountedRef.current && homeSelectSeqRef.current === seq) {
              setBusyProvider(false);
            }
          }
        }
        if (!mountedRef.current || homeSelectSeqRef.current !== seq || cacheKeyRef.current !== HOME_DRAFT_BINDING_KEY) return;
        const curSt = useStore.getState();
        if (!isLocalSessionProviderAllowed(curSt.remoteAuth, Boolean(composerCtx?.isRestricted))) return;
        const desc = resolveProviderDescriptorById(
          raw,
          nextProviderId,
          curSt.providerModelSelections,
          {
            globalAvailableModels: curSt.availableModels,
            globalProviderHint: curSt.currentProvider?.providerHint,
            globalModel: curSt.currentModel,
          },
        );
        if (!desc.found) {
          setProviderCatalogErr('服务商列表尚未就绪或目标已不存在，请刷新后重试');
          return;
        }
        curSt.setSessionProviderState(HOME_DRAFT_BINDING_KEY, {
          ok: true,
          mode: 'session',
          binding: { providerId: nextProviderId, model: desc.defaultModel || null },
          effective: {
            providerId: nextProviderId,
            name: desc.providerName || nextProviderId,
            model: desc.defaultModel || null,
            available: true,
          },
        });
        const curPin = curSt.modelBySession?.[HOME_DRAFT_KEY] || '';
        const inNewProvider = desc.availableModels.length > 0
          ? makeProviderModelGuard({
            availableModels: desc.availableModels,
            customModels: EMPTY_ARRAY,
            officialAnthropic: desc.officialAnthropic,
          })
          : () => false;
        if (curPin && !inNewProvider(curPin)) {
          if (desc.defaultModel) curSt.setModelFor(HOME_DRAFT_KEY, desc.defaultModel);
          else curSt.clearModelFor?.(HOME_DRAFT_KEY);
        } else if (!curPin && desc.defaultModel) {
          curSt.setModelFor(HOME_DRAFT_KEY, desc.defaultModel);
        }
      }
      const sameContext = openRef.current === true
        && homeSelectSeqRef.current === seq
        && cacheKeyRef.current === HOME_DRAFT_BINDING_KEY;
      if (sameContext) {
        setQuery('');
        setFetchNote('');
        enterSubmenu('model');
      }
      return;
    }
    if (providerRowDisabled || !bindingCacheKey || !targetId) return;
    const curCacheKey = bindingCacheKey;
    const curTargetId = targetId;
    setBusyProvider(true);
    try {
      const res = await putSessionProviderBinding({
        session: targetSession,
        targetId: curTargetId,
        isDraft: isDraftSession,
        cacheKey: curCacheKey,
        permKey,
        nextProviderId,
        isRestricted: Boolean(composerCtx?.isRestricted),
      });
      if (!mountedRef.current) return;
      const sameContext = openRef.current === true
        && cacheKeyRef.current === curCacheKey
        && targetIdRef.current === curTargetId;
      if (res?.ok) {
        if (sameContext) {
          setQuery('');
          setFetchNote('');
          enterSubmenu('model');
        }
      } else if (res?.alert && sameContext) {
        closeAll({ restoreFocus: true });
      }
    } finally {
      if (mountedRef.current) setBusyProvider(false);
    }
  };

  // 每次打开自动复位至 root 并清空搜索词，焦点落至「模型」触发行
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setView('root');
      setQuery('');
      setFetchNote('');
      requestAnimationFrame(() => modelRowRef.current?.focus());
    }
    prevOpenRef.current = open;
  }, [open]);

  // 子页 Esc 退回 root 并还回焦点（严格先过 isImeKeydown 放行中文组字）
  useEffect(() => {
    if (!open || view === 'root') return undefined;
    const onSubmenuKey = (e) => {
      if (isImeKeydown(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeSubmenu({ restoreRowFocus: true });
      }
    };
    window.addEventListener('keydown', onSubmenuKey, true);
    return () => window.removeEventListener('keydown', onSubmenuKey, true);
  }, [open, view, closeSubmenu]);

  const doFetch = async () => {
    if (boundFetchBlocked) {
      setFetchNote('当前会话绑定的服务商不可用，无法拉取模型');
      return;
    }
    // r349 M3: 点击「拉取」先立即关闭主卡 model-hub-popover 再打开 ModelPickModal，彻底避免双层叠加与 Esc 冲突
    closeAll({ restoreFocus: false });
    setPickModalOpen(true);
    setPickCandidates([]);
    setPickEmptyMsg('');
    setFetching(true);
    setFetchNote('');
    try {
      const { candidates, existing, note } = await fetchProviderModelCandidates({
        curProv,
        provider,
        fetchedKey: fetchedCacheKey,
        availableModels,
        customModels: safeCustomModels,
        fetched,
        hasSelection,
        isSessionBound,
        bindingUnavailable,
      });
      setPickExisting(existing || EMPTY_ARRAY);
      if (!candidates.length) {
        setPickCandidates([]);
        setPickEmptyMsg(note || '未拉取到可用候选模型');
      } else {
        setPickCandidates(candidates);
        setPickEmptyMsg('');
      }
    } catch (e) {
      setPickCandidates([]);
      setPickEmptyMsg('拉取失败：' + (e?.message || '请求异常'));
    }
    setFetching(false);
  };
  const applyPick = async (ids) => {
    const candidates = pickCandidates || [];
    setPickModalOpen(false);
    setPickCandidates(null);
    setPickEmptyMsg('');
    if (boundFetchBlocked) {
      setFetchNote('当前会话绑定的服务商不可用，已禁止写回全局服务商');
      return;
    }
    try {
      const res = await savePickedProviderModels({ curProv, candidates, ids, isSessionBound, bindingUnavailable });
      if (res.note) setFetchNote(res.note);
      // 回写模型后立即同步思考强度能力回落
      const latestModel = resolveSelectorModel(useStore.getState(), permKey);
      if (latestModel) syncEffortForTargetModel(latestModel);
    } catch (e) { setFetchNote('保存失败：' + e.message); }
  };

  const has1m = /\[1m\]/i.test(currentModel || '');
  const native1m = /claude|opus|sonnet|haiku|fable|mythos/i.test(currentModel || '')
    && nativeContextWindow((currentModel || '').replace(/\[1m\]/i, '')) >= 1_000_000;
  // 切换 1M 上下文留在 model 原地页，不跳回 root
  const toggle1m = () => {
    const base = (currentModel || '').replace(/\[1m\]/i, '');
    if (!base) return;
    setModel(has1m ? base : `${base}[1m]`);
  };
  const isForeignModel = (id) => {
    if (provider !== 'Anthropic' || !id) return false;
    const base = id.replace(/\[1m\]$/i, '');
    return !/claude/i.test(base) && !['sonnet', 'opus', 'haiku', 'fable'].includes(base);
  };
  const currentForeign = isForeignModel(currentModel);

  // 选中列表模型：保留 1M 标记 + 同步思考强度回落 + 自动退回顶层 root 页并将焦点还回 model-picker-row
  const selectModel = (id) => {
    const base = id.replace(/\[1m\]/i, '');
    const nextModel = has1m ? `${base}[1m]` : base;
    setModel(nextModel);
    syncEffortForTargetModel(nextModel);
    closeSubmenu({ restoreRowFocus: true });
  };

  const handleCustomSubmit = () => {
    if (bindingUnavailable) return;
    const id = customInput.trim();
    if (!id) return;
    if (!isSessionBound) useStore.getState().addCustomModel(id);
    setCustomInput('');
    selectModel(id);
  };

  const onRootRowKeyDown = (e, rowEl, kind) => {
    if (isImeReactKeydown(e)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const rows = [providerRowRef.current, modelRowRef.current, effortRowRef.current]
        .filter((el) => el && !el.disabled);
      if (!rows.length) return;
      e.preventDefault();
      const idx = rows.indexOf(rowEl);
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const nextIdx = idx >= 0 ? (idx + step + rows.length) % rows.length : 0;
      rows[nextIdx]?.focus();
    } else if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
      if (kind === 'provider' && providerRowDisabled) return;
      e.preventDefault();
      enterSubmenu(kind);
    }
  };

  const onProviderMenuKeyDown = (e) => {
    if (isImeReactKeydown(e)) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    const items = [...(providerMenuRef.current?.querySelectorAll('[role="menuitemradio"]') || [])]
      .filter((el) => !el.disabled);
    if (!items.length) return;
    e.preventDefault();
    const idx = items.indexOf(document.activeElement);
    let nextIdx = 0;
    if (e.key === 'ArrowDown') nextIdx = idx >= 0 ? (idx + 1) % items.length : 0;
    else if (e.key === 'ArrowUp') nextIdx = idx >= 0 ? (idx - 1 + items.length) % items.length : items.length - 1;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = items.length - 1;
    items[nextIdx]?.focus();
  };

  const onEffortMenuKeyDown = (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    const items = [...(effortMenuRef.current?.querySelectorAll('[role="menuitemradio"]') || [])];
    if (!items.length) return;
    e.preventDefault();
    const idx = items.indexOf(document.activeElement);
    let nextIdx = 0;
    if (e.key === 'ArrowDown') nextIdx = idx >= 0 ? (idx + 1) % items.length : 0;
    else if (e.key === 'ArrowUp') nextIdx = idx >= 0 ? (idx - 1 + items.length) % items.length : items.length - 1;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = items.length - 1;
    items[nextIdx]?.focus();
  };

  const q = query.trim().toLowerCase();
  const match = (id, name) => !q || id.toLowerCase().includes(q) || (name || '').toLowerCase().includes(q);
  const customRows = safeCustomModels
    .filter((id) => !availableModels.some((m) => m.id === id))
    .map((id) => ({ id, name: id.replace(/\[1m\]/i, ''), tier: '自定义', source: 'custom', context1m: /\[1m\]/i.test(id) }));
  const fetchedRows = ((isCustomProvider || hasSelection) ? EMPTY_ARRAY : fetched)
    .filter((id) => !availableModels.some((m) => m.id === id) && !safeCustomModels.includes(id))
    .filter((id) => match(id, id))
    .map((id) => ({ id, name: id }));

  if (!currentModel && !isSessionBound) return null;

  const isComposer = variant === 'composer';
  const shortModelLabel = currentModel
    ? formatComposerModelLabel(currentModel)
    : (bindingUnavailable ? '绑定不可用' : '未选择模型');
  const composerLabel = isComposer ? shortModelLabel : '';

  const hubPopoverClassName = view === 'root'
    ? 'w-[268px] max-w-[calc(var(--app-w,100vw)-1.5rem)] rounded-[12px] p-1.5'
    : 'w-[min(288px,calc(var(--app-w,100vw)-1.5rem))] max-h-[min(calc(var(--app-h,100dvh)-6rem),420px)] rounded-[12px] flex flex-col overflow-hidden';

  return (
    <div ref={wrapRef} className="relative min-w-0" data-cgui="model-selector" data-tour={tourAnchor ? 'model-selector' : undefined}>
      <button
        ref={triggerBtnRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (open) {
            closeAll({ restoreFocus: false });
          } else {
            setView('root');
            setQuery('');
            setFetchNote('');
            setOpen(true);
            if (!_modelCatalogState.loaded) loadModelCatalog(false);
          }
        }}
        className={isComposer
          ? 'flex items-center gap-1 md:h-7 px-2 max-md:py-1 rounded-control cg-hover transition-colors min-w-0 max-w-full overflow-hidden'
          : `flex items-center gap-1 md:h-7 max-md:py-1 rounded-control cg-hover transition-colors overflow-hidden ${compact ? 'px-2' : 'px-2.5'}`}
        title={bindingUnavailable
          ? `当前会话绑定的服务商（${provider || '独立服务商'}）不可用，请重新确认或恢复跟随全局`
          : `模型: ${currentModel || '未选择模型'}${providerHint !== 'anthropic' ? `（provider: ${provider || providerHint}）` : ''} · 思考强度: ${locked ? '不支持' : displayEffort.label}`}
      >
        <Cpu size={14} className={`${isComposer ? 'cgui-model-icon ' : ''}${bindingUnavailable ? 'text-error' : 'text-ink-muted'} shrink-0`} />
        {isSessionBound && (
          <span
            data-testid="composer-session-provider-badge"
            className={`ctrl-label cgui-session-provider-badge text-[length:var(--fs-meta)] leading-[1.2] font-body px-1 py-px rounded shrink-0 max-w-[96px] truncate ${
              bindingUnavailable ? 'bg-error/10 text-error font-medium' : 'bg-accent/10 text-accent'
            }`}
          >
            {boundProviderLabel}{bindingUnavailable ? '·失效' : ''}
          </span>
        )}
        {isComposer ? (
          <>
            <span className={`ctrl-label cgui-model-label text-[length:var(--fs-ui)] leading-[1.2] font-body whitespace-nowrap min-w-0 truncate max-w-[184px] ${bindingUnavailable ? 'text-error font-medium' : 'text-ink-soft'}`}>
              {composerLabel}
            </span>
            {has1m && (
              <span className="ctrl-label cgui-model-1m-badge text-[length:var(--fs-meta)] leading-[1.2] font-mono text-accent shrink-0">1M</span>
            )}
            {!locked && (
              <span className="ctrl-label cgui-effort-label text-[length:var(--fs-meta)] leading-[1.2] font-body text-ink-muted whitespace-nowrap shrink-0">
                {displayEffort.label}
              </span>
            )}
          </>
        ) : (
          <span className="ctrl-label inline-flex items-center gap-1 max-w-[120px] overflow-hidden">
            {currentModel ? (
              <ModelBadge model={currentModel} compact={compact} />
            ) : (
              <span className={`text-[length:var(--fs-ui)] leading-[1.2] font-body truncate ${bindingUnavailable ? 'text-error font-medium' : 'text-ink-muted'}`}>
                {shortModelLabel}
              </span>
            )}
            {provider && provider !== 'Anthropic' && !compact && (
              <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono">{provider}</span>
            )}
          </span>
        )}
        <ChevronDown size={14} className={`ctrl-caret text-ink-faint shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {fellNotice && (
        <div
          data-testid="effort-fallback-notice"
          className={`absolute left-1/2 -translate-x-1/2 ${drop === 'up' ? 'bottom-full mb-1' : 'top-full mt-1'} z-[120] px-2.5 py-1 rounded-md bg-ink/90 text-canvas text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body whitespace-nowrap shadow-popover pointer-events-none`}
        >
          {fellNotice}
        </div>
      )}
      <AnchoredPopover
        anchorRef={wrapRef}
        popoverRef={hubPopoverRef}
        open={open}
        onRequestClose={(reason) => closeAll({ restoreFocus: reason === 'escape' })}
        drop={drop}
        disableEscapeClose={view !== 'root'}
        recalcKey={`single-hub:${view}`}
        data-testid="model-hub-popover"
        className={hubPopoverClassName}
      >
        {view === 'root' && (
          <div role="menu" aria-label="服务商、模型与思考强度" className="flex flex-col gap-0.5">
            <button
              ref={providerRowRef}
              type="button"
              role="menuitem"
              data-testid="model-provider-row"
              disabled={providerRowDisabled}
              aria-disabled={providerRowDisabled ? 'true' : undefined}
              title={providerRowTitle}
              onClick={() => {
                if (providerRowDisabled) return;
                enterSubmenu('provider');
              }}
              onKeyDown={(e) => onRootRowKeyDown(e, providerRowRef.current, 'provider')}
              className="cgui-cds-soft w-full flex items-center gap-2 px-2.5 py-2 rounded-[8px] text-left disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body shrink-0">服务商</span>
              <span className={`flex-1 min-w-0 text-right text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body truncate ${
                bindingUnavailable ? 'text-error font-medium' : isSessionBound ? 'text-accent' : 'text-ink-muted'
              }`}>
                {providerRowValue}
              </span>
              {busyProvider ? (
                <Loader2 size={14} className="text-ink-faint shrink-0 animate-spin" />
              ) : (
                <ChevronRight size={14} className="text-ink-faint shrink-0" />
              )}
            </button>
            <button
              ref={modelRowRef}
              type="button"
              role="menuitem"
              data-testid="model-picker-row"
              onClick={() => enterSubmenu('model')}
              onKeyDown={(e) => onRootRowKeyDown(e, modelRowRef.current, 'model')}
              className="cgui-cds-soft w-full flex items-center gap-2 px-2.5 py-2 rounded-[8px] text-left"
            >
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body shrink-0">模型</span>
              <span className="flex-1 min-w-0 flex items-center justify-end gap-1">
                <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body truncate">{shortModelLabel}</span>
                {has1m && <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-mono text-accent shrink-0">1M</span>}
              </span>
              <ChevronRight size={14} className="text-ink-faint shrink-0" />
            </button>
            <div data-cgui="effort-selector" className="w-full">
              <button
                ref={effortRowRef}
                type="button"
                role="menuitem"
                data-testid="model-effort-row"
                aria-disabled={locked ? 'true' : undefined}
                onClick={() => enterSubmenu('effort')}
                onKeyDown={(e) => onRootRowKeyDown(e, effortRowRef.current, 'effort')}
                className={`cgui-cds-soft w-full flex items-center gap-2 px-2.5 py-2 rounded-[8px] text-left ${locked ? 'opacity-60' : ''}`}
              >
                <span className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium font-body shrink-0 ${locked ? 'text-ink-muted' : 'text-ink'}`}>思考强度</span>
                <span className="flex-1 min-w-0 text-right text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted font-body truncate">
                  {locked ? '不支持' : displayEffort.label}
                </span>
                <ChevronRight size={14} className="text-ink-faint shrink-0" />
              </button>
            </div>
          </div>
        )}

        {view === 'provider' && (
          <div
            data-testid="provider-submenu"
            onKeyDown={onProviderMenuKeyDown}
            className="w-full flex-1 min-h-0 flex flex-col overflow-hidden"
          >
            <div className="shrink-0 flex items-center gap-2 px-2 py-1.5 border-b border-canvas-deep bg-canvas">
              <button
                ref={backBtnRef}
                type="button"
                data-testid="model-hub-back"
                onClick={() => closeSubmenu({ restoreRowFocus: true })}
                className="inline-flex items-center gap-0.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-[var(--cgui-brand)] hover:opacity-80 font-body shrink-0 px-1 py-0.5 rounded"
              >
                ‹ 返回
              </button>
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body truncate flex-1 min-w-0">
                服务商 · 仅作用于当前会话
              </span>
            </div>
            {bindingUnavailable && bindingEntry?.effective?.unavailableReason && (
              <div className="mx-2 mt-1.5 px-2 py-1 rounded bg-error/10 border border-error/30 text-[length:var(--fs-meta)] leading-[1.3] text-error flex items-start gap-1.5">
                <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                <span className="min-w-0 break-words">{bindingEntry.effective.unavailableReason}</span>
              </div>
            )}
            <div
              ref={providerMenuRef}
              role="menu"
              aria-label="单会话服务商"
              className="flex-1 min-h-0 overflow-y-auto py-1"
            >
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!isSessionBound}
                data-active={!isSessionBound ? 'true' : undefined}
                data-testid="provider-option-global"
                disabled={busyProvider}
                onClick={() => void selectProvider(null)}
                className={`cgui-cds-soft w-full text-left px-3 py-1.5 flex items-center gap-2 disabled:opacity-50 ${
                  !isSessionBound ? 'text-ink font-medium' : 'text-ink-soft'
                }`}
              >
                <Server size={14} className="shrink-0 text-ink-faint" />
                <span className="flex-1 min-w-0 truncate text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
                  {globalProvLabel ? `跟随全局（${globalProvLabel}）` : '跟随全局'}
                </span>
                {!isSessionBound && <Check size={14} className="text-[var(--cgui-brand)] shrink-0" />}
              </button>
              {providerCatalogErr && (
                <div className="px-3 py-1.5 text-[length:var(--fs-meta)] leading-[1.3] text-error font-body">
                  {providerCatalogErr}
                </div>
              )}
              {providerCatalog.map((p) => {
                const selected = isSessionBound && bindingEntry?.binding?.providerId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    data-active={selected ? 'true' : undefined}
                    data-testid={`provider-option-${p.id}`}
                    disabled={busyProvider}
                    onClick={() => void selectProvider(p.id)}
                    className={`cgui-cds-soft w-full text-left px-3 py-1.5 flex items-center gap-1.5 disabled:opacity-50 ${
                      selected ? 'text-ink font-medium' : 'text-ink-soft'
                    }`}
                  >
                    <span className="flex-1 min-w-0 truncate text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">{p.name}</span>
                    <ProviderSourceBadge p={p} />
                    {selected && <Check size={14} className="text-[var(--cgui-brand)] shrink-0" />}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {view === 'model' && (
          <div data-testid="model-submenu" className="w-full flex-1 min-h-0 flex flex-col overflow-hidden">
            {/* 精简顶条：‹ 返回 + Provider 徽标 + 紧凑 1M 开关 + 拉取按钮 */}
            <div className="shrink-0 flex items-center gap-1.5 px-2 py-1.5 border-b border-canvas-deep bg-canvas">
              <button
                ref={backBtnRef}
                type="button"
                data-testid="model-hub-back"
                onClick={() => closeSubmenu({ restoreRowFocus: true })}
                className="inline-flex items-center gap-0.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-[var(--cgui-brand)] hover:opacity-80 font-body shrink-0 px-1 py-0.5 rounded"
              >
                ‹ 返回
              </button>
              <span className="text-[length:var(--fs-ui)] leading-[1.2] font-mono text-ink-faint truncate flex-1 min-w-0" title={provider || 'Anthropic'}>
                {provider || 'Anthropic'}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={has1m}
                data-testid="model-1m-toggle"
                onClick={toggle1m}
                disabled={bindingUnavailable || !currentModel}
                title={native1m ? '该模型原生支持 1M 上下文' : '追加或移除 [1m] 上下文后缀'}
                className={`px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] leading-[1.2] font-mono shrink-0 transition-colors border disabled:opacity-45 disabled:cursor-not-allowed ${
                  has1m
                    ? 'bg-accent text-on-accent border-accent'
                    : 'bg-canvas-warm text-ink-muted border-canvas-deep hover:text-ink'
                }`}
              >
                1M
              </button>
              <button
                type="button"
                data-testid="model-fetch-btn"
                onClick={doFetch}
                disabled={fetching || boundFetchBlocked}
                title={boundFetchBlocked ? '当前会话绑定的服务商不可用，无法拉取模型' : undefined}
                className="px-1.5 py-0.5 text-[length:var(--fs-meta)] leading-[1.2] border border-canvas-deep bg-canvas-warm text-ink-soft hover:text-ink rounded disabled:opacity-50 disabled:cursor-not-allowed shrink-0 transition-colors"
              >
                {fetching ? '拉取中…' : '拉取'}
              </button>
            </div>

            {/* 紧凑搜索框 + 独立紧凑自定义模型 ID 行 */}
            <div className="shrink-0 px-2.5 py-2 border-b border-canvas-deep/70 bg-canvas space-y-1.5">
              {bindingUnavailable && (
                <div className="text-[length:var(--fs-ui)] text-error font-body leading-snug">
                  当前会话绑定的服务商不可用，请在上一级「服务商」菜单重新确认或切回「跟随全局」。
                </div>
              )}
              {currentForeign && (
                <div className="text-[length:var(--fs-ui)] text-warning font-body leading-snug">
                  当前模型 <code className="font-mono">{currentModel}</code> 不属于当前 Provider，请改选或切换 Provider。
                </div>
              )}
              <input
                ref={searchInputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (isImeReactKeydown(e)) return; }}
                placeholder="搜索模型…"
                className="w-full bg-canvas-warm border border-canvas-deep rounded-md px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink focus:outline-none focus:border-accent/50"
              />
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={customInput}
                  disabled={bindingUnavailable}
                  onChange={(e) => setCustomInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !isImeReactKeydown(e)) handleCustomSubmit(); }}
                  placeholder="自定义模型 ID..."
                  className="flex-1 min-w-0 bg-canvas-warm border border-canvas-deep rounded-md px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-mono text-ink focus:outline-none focus:border-accent/50 disabled:opacity-50"
                />
                <button
                  type="button"
                  onClick={handleCustomSubmit}
                  disabled={bindingUnavailable || !customInput.trim()}
                  className="px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-accent text-on-accent rounded-md hover:bg-accent-hover disabled:bg-canvas-deep disabled:text-ink-ghost transition-colors shrink-0"
                >
                  应用
                </button>
              </div>
              {fetchNote && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">{fetchNote}</div>}
            </div>

            {/* 简洁分组列表 */}
            <div className="flex-1 min-h-0 overflow-y-auto py-1">
              {availableModels.filter((m) => match(m.id, m.name)).map((m) => {
                const isAlias = m.source === 'cli-alias';
                const foreign = isForeignModel(m.id);
                const isSelected = !foreign && (currentModel === m.id || currentModel === `${m.id}[1m]`);
                return (
                  <button
                    type="button"
                    key={m.id}
                    data-active={isSelected ? 'true' : undefined}
                    onClick={() => selectModel(m.id)}
                    className={`cgui-cds-soft w-full text-left px-2.5 py-1.5 flex items-center gap-2 ${
                      isSelected ? 'text-ink font-medium' : 'text-ink-soft'
                    }`}
                  >
                    <div className="flex-1 min-w-0">
                      <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body flex items-center gap-1.5 truncate">
                        <span className="truncate">{m.name}</span>
                        {isAlias && (
                          <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-px bg-warning/15 text-warning rounded font-mono shrink-0">alias</span>
                        )}
                        {m.context1m && (
                          <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-px bg-accent/15 text-accent rounded font-mono shrink-0">1M</span>
                        )}
                        {foreign && (
                          <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-px bg-warning/15 text-warning rounded font-mono shrink-0">异常</span>
                        )}
                      </div>
                      {!isAlias && m.id !== m.name && (
                        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono truncate">{m.id}</div>
                      )}
                    </div>
                    {isSelected && <Check size={14} className="text-[var(--cgui-brand)] shrink-0" />}
                  </button>
                );
              })}
              {customRows.filter((m) => match(m.id, m.name)).map((m) => {
                const isSelected = currentModel === m.id || currentModel === `${m.id}[1m]`;
                return (
                  <div
                    key={m.id}
                    data-active={isSelected ? 'true' : undefined}
                    className={`cgui-cds-soft w-full px-2.5 py-1.5 flex items-center gap-1.5 ${
                      isSelected ? 'text-ink font-medium' : 'text-ink-soft'
                    }`}
                  >
                    <button type="button" onClick={() => selectModel(m.id)} className="flex-1 min-w-0 text-left">
                      <div className="text-[length:var(--fs-ui)] leading-[1.2] font-body flex items-center gap-1.5 truncate">
                        <span className="truncate">{m.name}</span>
                        <span className="text-[length:var(--fs-meta)] leading-[1.2] px-1 py-px bg-accent-subtle text-accent rounded font-mono shrink-0">自定义</span>
                      </div>
                    </button>
                    {isSelected && <Check size={14} className="text-[var(--cgui-brand)] shrink-0" />}
                    <button
                      type="button"
                      onClick={() => useStore.getState().removeCustomModel(m.id)}
                      title="移除自定义模型"
                      className="p-0.5 text-ink-faint hover:text-error shrink-0"
                    >
                      <X size={14} />
                    </button>
                  </div>
                );
              })}
              {fetchedRows.map((m) => {
                const isSelected = currentModel === m.id || currentModel === `${m.id}[1m]`;
                return (
                  <button
                    type="button"
                    key={`f-${m.id}`}
                    data-active={isSelected ? 'true' : undefined}
                    onClick={() => { if (!isSessionBound) useStore.getState().addCustomModel(m.id); selectModel(m.id); }}
                    className={`cgui-cds-soft w-full text-left px-2.5 py-1.5 flex items-center gap-2 ${
                      isSelected ? 'text-ink font-medium' : 'text-ink-soft'
                    }`}
                  >
                    <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body truncate flex-1 min-w-0">{m.name}</span>
                    {isSelected && <Check size={14} className="text-[var(--cgui-brand)] shrink-0" />}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {view === 'effort' && (
          <div
            data-testid="effort-submenu"
            role={locked ? 'region' : 'menu'}
            aria-label={locked ? '思考强度说明' : '思考强度'}
            tabIndex={locked ? -1 : undefined}
            onKeyDown={!locked ? onEffortMenuKeyDown : undefined}
            className="w-full flex-1 min-h-0 flex flex-col overflow-hidden focus:outline-none"
          >
            <div className="shrink-0 flex items-center gap-2 px-2 py-1.5 border-b border-canvas-deep bg-canvas">
              <button
                ref={backBtnRef}
                type="button"
                data-testid="model-hub-back"
                onClick={() => closeSubmenu({ restoreRowFocus: true })}
                className="inline-flex items-center gap-0.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-[var(--cgui-brand)] hover:opacity-80 font-body shrink-0 px-1 py-0.5 rounded"
              >
                ‹ 返回
              </button>
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium text-ink font-body truncate">
                {openAIProtocol ? '思考强度 (reasoning_effort)' : '思考强度'}
              </span>
            </div>
            {locked ? (
              <div
                ref={effortLockedRef}
                tabIndex={-1}
                className="px-3 py-3 text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug focus:outline-none"
              >
                该模型不支持思考
              </div>
            ) : (
              <div ref={effortMenuRef} className="py-1 overflow-y-auto">
                {visibleLevels.map((e) => {
                  const desc = e.id !== '' ? e.desc
                    : (effectiveEffortKey != null && defaultEffort)
                      ? `跟随全局：${EFFORT_LEVELS.find((x) => x.id === defaultEffort)?.label || defaultEffort}`
                      : '模型自适应';
                  const checked = effort === e.id;
                  return (
                    <button
                      key={e.id || 'default'}
                      type="button"
                      role="menuitemradio"
                      aria-checked={checked}
                      data-active={checked ? 'true' : undefined}
                      data-testid={`effort-option-${e.id || 'default'}`}
                      onClick={() => { setEffort(e.id); closeAll({ restoreFocus: true }); }}
                      className={`cgui-cds-soft w-full text-left px-3 py-1.5 flex items-center justify-between gap-2 ${checked ? 'text-ink font-medium' : 'text-ink-soft'}`}
                    >
                      <div className="min-w-0">
                        <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">{e.label}</div>
                        <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug truncate">{desc}</div>
                      </div>
                      {checked && <Check size={14} className="text-[var(--cgui-brand)] shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </AnchoredPopover>
      {pickModalOpen && (
        <ModelPickModal
          candidates={pickCandidates || EMPTY_ARRAY}
          existing={pickExisting}
          loading={fetching}
          emptyMessage={pickEmptyMsg}
          title={`选择模型（${curProv?.name || provider}）`}
          onClose={() => { setPickModalOpen(false); setPickCandidates(null); setPickEmptyMsg(''); }}
          onConfirm={applyPick}
        />
      )}
    </div>
  );
}
