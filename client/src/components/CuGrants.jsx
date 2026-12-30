import React, { useEffect, useState } from 'react';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { getCuGrantToken } from '../utils/cuGrantToken.js';

// computer use「应用授权」区块(r250:内置 cua-driver)。挂在 MCPPanel 的电脑操控卡里,
// 仅当电脑操控已启用(state.json enabled:true)时渲染。
//
// 铁律(沿用 r154):
//   - 状态的唯一真源是服务端:写操作成功后用 POST /grants 的响应【整体覆盖】本地状态,失败回读服务端真值;
//   - 只碰应用身份(bundleId/name/与项名):不读窗口标题、几何、像素。
// r250 变化:每行前台开关删除 → 顶部整体开关(限时,按 expiresAt 显示还剩 N 分钟);
//   新增剪贴板、浏览器两个独立开关,开启前都弹确认框;「只这个会话」授权也显示为 cu-grant-row 行。

const TITLE = '应用授权';
const DESC = '只有列在下面的应用才能被查询窗口、点击或输入。授权按 bundleId 逐个生效，撤销立即生效。';
const EMPTY = '尚未授权任何应用。';
const ADD = '添加应用';
const APPS_NOTE = '当前已安装的应用（只读取应用名称与 bundleId，不读取窗口标题、窗口位置或屏幕内容）。';
const APPS_LOADING = '正在读取应用…';
const APPS_EMPTY = '没有可列出的一般应用；可手动填写 bundleId。';
const APPS_UNAVAILABLE = '运行时尚未就绪；可直接手动填写 bundleId。';
const SEARCH_PLACEHOLDER = '按名称或 bundleId 筛选';
const REFRESH = '重新拉取';
const MANUAL_TITLE = '手动填写 bundleId';
const CHECK = '校验';
const RESULT_MISSING = '未在系统中找到该 bundleId 对应的应用（可能未安装或拼写有误）。';
const RESULT_UNVERIFIED = '未校验：请先确认 bundleId 与目标应用一致。';
const GRANT = '授权';
const REVOKE = '撤销';
const GRANTED_MARK = '已授权';
const SCOPE_TITLE = '允许主屏全部可见内容';
const SCOPE_DESC = '开启后模型可截取整块屏幕的画面（含未授权应用里显示的内容）并按屏幕坐标定位。它与上面的应用授权相互独立，关闭立即生效。';
const SCOPE_CONFIRM = '开启「允许主屏全部可见内容」后，模型可以截取整块屏幕的画面（包括未授权应用里显示的内容），也可以按屏幕坐标定位。这是独立于按应用授权的更高权限，随时可以关闭。';
const HINT_RETRY = '授权已更新。模型若刚刚得到「未授权」的结论，请让它重试一次；授权对下一个动作立即生效。';
const NOT_CONNECTED = '尚未连上后台，请稍后重试。';
const HINT_TOKEN_STALE = '如果你正在面板里操作仍看到本提示，请刷新页面或重启应用。';

// 整体前台开关(限时 5–240 分钟,默认 60)。文案按 INTERFACE §2.2 逐字对齐。
const FG_LABEL = '允许前台操控';
const FG_REMAIN = (mins) => `允许前台操控 · 还剩 ${mins} 分钟`;
const FG_HINT = '开启后 AI 可在所有已获准的应用里移动真实鼠标、切换前台窗口；到点自动关闭。';
const FG_MINUTES = 60;
const FG_CONFIRM = (mins) => `开启后 ${mins} 分钟内，AI 可在所有已获准的应用里移动真实鼠标、切换前台窗口。`;

const CLIP_LABEL = '允许读写剪贴板';
const CLIP_CONFIRM = '开启后，AI 可在所有会话里读取和改写剪贴板，剪贴板里可能有密码等敏感内容。';
const BROWSER_LABEL = '允许使用已登录的浏览器';
const BROWSER_CONFIRM = '开启后，AI 可接管你已登录的 Chrome、Edge 等浏览器，并带着其中的登录状态访问任意网站。';
const BROWSER_WIN_HINT = 'Windows 上接管已登录浏览器时，浏览器自身窗口仍可能弹出前台；如不想被打断，关闭此项改用独立隔离浏览器。';
const BROWSER_DISABLED_HINT = '已开启「禁用内置浏览器工具」，已登录浏览器授权已同步暂停。';
const DISABLE_BROWSER_LABEL = '禁用内置浏览器工具';
const DISABLE_BROWSER_HINT = '开启后不再自动拉起 Edge / Chrome 浏览器窗口，仅操作普通桌面应用（已登录浏览器授权将同步暂停）';
const ALL_APPS_LABEL = '允许全部普通桌面应用';
const ALL_APPS_HINT = '开启后无需逐个添加常见桌面应用；终端、当前桌面应用、系统设置、自动化脚本与密码管理器仍受禁止名单硬保护。';
const ALL_APPS_CONFIRM = '开启后，AI 可直接操控电脑上所有普通桌面应用，无需逐个添加授权。终端、当前桌面应用自身、系统设置、自动化脚本与密码管理器仍受禁止名单硬保护，永不可被操控。随时可关闭。';
const QUICK_SETUP_BTN = '一键配置';
const QUICK_SETUP_APPLY = '一键开启所选权限';
const PICK_APP_BTN = '从电脑选择程序…';
const SESSION_BADGE_PREFIX = '只这个会话 · ';

// ── 文案按"应用身份"切:macOS 是 bundleId,Windows 是 exe 绝对路径 ──────────
const WORDS = {
  bundleId: { desc: DESC, empty: EMPTY, appsNote: APPS_NOTE, appsEmpty: APPS_EMPTY, appsUnavailable: APPS_UNAVAILABLE,
    searchPlaceholder: SEARCH_PLACEHOLDER, manualTitle: MANUAL_TITLE, manualPlaceholder: 'com.example.app',
    resultMissing: RESULT_MISSING, resultUnverified: RESULT_UNVERIFIED },
  exePath: {
    desc: '只有列在下面的应用才能被查询窗口、点击或输入。授权按 exe 路径逐个生效，撤销立即生效。',
    empty: EMPTY,
    appsNote: '当前已安装的桌面应用（只读取应用名称与可执行文件路径，不读取窗口标题、窗口位置或屏幕内容）。',
    appsEmpty: '没有可列举的桌面应用；可手动填写 exe 路径。',
    appsUnavailable: '运行时尚未就绪；可直接手动填写 exe 路径。',
    searchPlaceholder: '按名称或路径筛选',
    manualTitle: '手动填写 exe 路径',
    manualPlaceholder: 'C:\\Program Files\\Example\\app.exe',
    resultMissing: '未在系统中找到该路径对应的可执行文件（可能路径有误）。',
    resultUnverified: '未校验：请先确认 exe 路径与目标应用一致。',
  },
};

const byBundleId = (a, b) => (a.bundleId < b.bundleId ? -1 : a.bundleId > b.bundleId ? 1 : 0);

function normView(d) {
  const fg = d.foreground && typeof d.foreground === 'object' ? d.foreground : {};
  return {
    allApps: d.allApps === true,
    screenScope: d.screenScope === true,
    clipboard: d.clipboard === true,
    browserProfile: d.browserProfile === true,
    disableBrowserTools: d.disableBrowserTools === true,
    foreground: {
      granted: fg.granted === true,
      expiresAt: typeof fg.expiresAt === 'string' && fg.expiresAt ? fg.expiresAt : null,
    },
    apps: Array.isArray(d.apps) ? d.apps : [],
    sessionGrants: Array.isArray(d.sessionGrants) ? d.sessionGrants : [],
  };
}

const EMPTY_QUICK_OPTS = {
  allApps: false,
  screenScope: false,
  foreground: false,
  clipboard: false,
  browserProfile: false,
};

export function CuGrants({ appIdKind = 'bundleId' }) {
  const W = WORDS[appIdKind] || WORDS.bundleId;
  const [grants, setGrants] = useState(null);   // 服务端真值(normView)
  const [grantErr, setGrantErr] = useState('');
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickOpts, setQuickOpts] = useState(EMPTY_QUICK_OPTS);
  const [open, setOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [apps, setApps] = useState(null);
  const [phase, setPhase] = useState('idle');   // idle | loading | ok | unavailable | error
  const [appsErr, setAppsErr] = useState('');
  const [filter, setFilter] = useState('');
  const [selectedApps, setSelectedApps] = useState({});
  const [picking, setPicking] = useState(false);
  const [writing, setWriting] = useState('');
  const [rowErr, setRowErr] = useState(null);   // { scope, message }
  const [manualId, setManualId] = useState('');
  const [check, setCheck] = useState(null);
  const [checkErr, setCheckErr] = useState('');
  const [checking, setChecking] = useState(false);
  const [hint, setHint] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  const loadGrants = async () => {
    try {
      const r = await fetch('/api/computer-use/grants');
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || d.ok === false) throw new Error(d?.error || `HTTP ${r.status}`);
      setGrants(normView(d));
      setGrantErr('');
      setNowTick(Date.now());
    } catch (e) {
      setGrantErr(`授权状态读取失败：${e.message}`);
    }
  };
  useEffect(() => { loadGrants(); }, []);

  const loadApps = async ({ refresh = false } = {}) => {
    setPhase('loading'); setAppsErr('');
    try {
      const url = refresh ? '/api/computer-use/apps?refresh=1' : '/api/computer-use/apps';
      const r = await fetch(url);
      const d = await r.json().catch(() => null);
      if (!d) throw new Error(`HTTP ${r.status}`);
      if (d.code === 'CU_RUNTIME_UNAVAILABLE') { setApps(null); setPhase('unavailable'); return; }
      if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
      setApps(Array.isArray(d.apps) ? d.apps : []);
      setPhase('ok');
    } catch (e) {
      setApps(null); setAppsErr(String(e.message || e)); setPhase('error');
    }
  };

  const normKey = (id) => (appIdKind === 'exePath'
    ? String(id || '').replace(/\//g, '\\').toLowerCase()
    : String(id || ''));
  const busy = !!writing || picking;

  const postGrant = async (payload, scope) => {
    if (writing) return false;
    // 扩权(允许全部普通应用 / 批量应用 / 授权应用 / 开启主屏范围 / 剪贴板 / 浏览器 / 恢复浏览器工具 / 前台开关)需要 WS 下发的面板凭证;收窄或撤销不需要。
    const positive = payload.allApps === true || payload.screenScope === true || payload.clipboard === true
      || payload.browserProfile === true
      || payload.disableBrowserTools === false
      || (payload.foreground && payload.foreground.granted === true)
      || (payload.bundleId && payload.granted !== false)
      || (Array.isArray(payload.apps) && payload.apps.length > 0);
    const token = getCuGrantToken();
    if (positive && !token) {
      setRowErr({ scope, message: NOT_CONNECTED }); setHint('');
      return false;
    }
    setWriting(scope); setRowErr(null); setHint('');
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['X-CGUI-Grant-Token'] = token;
      const r = await fetch('/api/computer-use/grants', { method: 'POST', headers, body: JSON.stringify(payload) });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || d.ok === false) {
        const msg = d?.error || `HTTP ${r.status}`;
        throw new Error(d?.code === 'CU_GRANT_FORBIDDEN' ? `${msg}${HINT_TOKEN_STALE}` : msg);
      }
      const nextView = normView(d);
      setGrants(nextView);
      setNowTick(Date.now());
      // 单行/批量授权生效后同步清理 selectedApps 中已获准项,避免 Windows 大小写差异导致残留。
      const nextGrantedKeys = new Set(nextView.apps.map((a) => normKey(a.bundleId)));
      setSelectedApps((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const k of Object.keys(next)) {
          if (nextGrantedKeys.has(k)) { delete next[k]; changed = true; }
        }
        return changed ? next : prev;
      });
      if (positive) setHint(HINT_RETRY);
      return true;
    } catch (e) {
      setRowErr({ scope, message: `操作失败：${e.message}` });
      await loadGrants();
      return false;
    } finally {
      setWriting('');
    }
  };

  const revokeSession = async (it) => {
    if (busy) return;
    setWriting('list'); setRowErr(null); setHint('');
    try {
      const r = await fetch(
        `/api/computer-use/session-grants/${encodeURIComponent(it.sessionId)}/${encodeURIComponent(it.itemId)}`,
        { method: 'DELETE' },
      );
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || d.ok === false) throw new Error(d?.error || `HTTP ${r.status}`);
      await loadGrants();
    } catch (e) {
      setRowErr({ scope: 'list', message: `操作失败：${e.message}` });
      await loadGrants();
    } finally {
      setWriting('');
    }
  };

  const rowError = (scope) => (rowErr && rowErr.scope === scope
    ? <div data-testid="cu-grant-error" className="text-[length:var(--fs-ui)] text-error font-body leading-snug mt-0.5">{rowErr.message}</div>
    : null);

  const rows = [...(grants?.apps || [])].sort(byBundleId);
  const grantedIds = new Set(rows.map((a) => normKey(a.bundleId)));
  const sessionRows = [];
  for (const s of (grants?.sessionGrants || [])) {
    const sid = s && s.sessionId ? s.sessionId : '';
    const title = s && s.sessionTitle ? s.sessionTitle : sid;
    for (const it of (s && Array.isArray(s.items) ? s.items : [])) {
      sessionRows.push({ ...it, sessionId: sid, sessionTitle: title });
    }
  }
  const q = filter.trim().toLowerCase();
  const visible = phase === 'ok'
    ? [...(apps || [])]
      .filter((a) => !q || a.name.toLowerCase().includes(q) || a.bundleId.toLowerCase().includes(q))
      .sort(byBundleId)
    : [];
  const allAppsOn = grants?.allApps === true;
  const scopeOn = grants?.screenScope === true;
  const clipboardOn = grants?.clipboard === true;
  const browserOn = grants?.browserProfile === true;
  const disableBrowserOn = grants?.disableBrowserTools === true;
  useEffect(() => {
    if (!disableBrowserOn) return;
    setQuickOpts((prev) => (prev.browserProfile ? { ...prev, browserProfile: false } : prev));
  }, [disableBrowserOn]);
  const fgExpiresMs = grants?.foreground?.expiresAt ? Date.parse(grants.foreground.expiresAt) : NaN;
  const fgOn = grants?.foreground?.granted === true && Number.isFinite(fgExpiresMs) && fgExpiresMs > nowTick;
  const fgMins = fgOn ? Math.max(1, Math.round((fgExpiresMs - nowTick) / 60_000)) : 0;
  const fgLabel = fgOn ? FG_REMAIN(fgMins) : FG_LABEL;
  const selectedPending = Object.entries(selectedApps)
    .filter(([k]) => !grantedIds.has(k))
    .map(([, item]) => item);
  const quickSelectedCount = Object.entries(quickOpts)
    .filter(([k, v]) => Boolean(v) && !(disableBrowserOn && k === 'browserProfile'))
    .length;

  const toggleAdd = () => {
    const next = !open;
    setOpen(next);
    if (next && phase === 'idle') loadApps({ refresh: false });
  };

  const toggleQuickSetup = () => {
    const next = !quickOpen;
    setQuickOpen(next);
    if (next) setQuickOpts(EMPTY_QUICK_OPTS);
  };

  const applyQuickSetup = async () => {
    if (busy || quickSelectedCount === 0) return;
    const payload = {};
    const labels = [];
    if (quickOpts.allApps) {
      payload.allApps = true;
      labels.push('允许全部普通桌面应用（终端、当前桌面应用、系统设置、脚本自动化与密码管理器仍受禁止名单硬保护）');
    }
    if (quickOpts.screenScope) {
      payload.screenScope = true;
      labels.push(SCOPE_TITLE);
    }
    if (quickOpts.foreground) {
      payload.foreground = { granted: true, minutes: FG_MINUTES };
      labels.push(`${FG_LABEL}（${FG_MINUTES} 分钟后自动关闭）`);
    }
    if (quickOpts.clipboard) {
      payload.clipboard = true;
      labels.push(CLIP_LABEL);
    }
    if (quickOpts.browserProfile && !disableBrowserOn) {
      payload.browserProfile = true;
      labels.push(BROWSER_LABEL);
    }
    if (labels.length === 0 || Object.keys(payload).length === 0) return;
    const msg = `即将一次性开启以下权限：\n· ${labels.join('\n· ')}\n\n终端、当前桌面应用自身、系统设置、自动化脚本与密码管理器仍受禁止名单硬保护，永不可被操控。随时可逐项关闭。`;
    const ok = await confirmDialog(msg, { danger: true, confirmText: '确认开启', testId: 'cu-quick-setup-confirm' });
    if (!ok) return;
    const saved = await postGrant(payload, 'quick');
    if (saved) {
      setQuickOpen(false);
      setQuickOpts(EMPTY_QUICK_OPTS);
    }
  };

  // 允许全部普通桌面应用:开启前弹确认框;关闭直接撤销,不加摩擦。
  const toggleAllApps = async () => {
    if (busy) return;
    if (allAppsOn) { await postGrant({ allApps: false }, 'allApps'); return; }
    const ok = await confirmDialog(ALL_APPS_CONFIRM, { danger: true, confirmText: '开启', testId: 'cu-all-apps-confirm' });
    if (!ok) return;
    await postGrant({ allApps: true }, 'allApps');
  };

  const pickAppFromOs = async () => {
    if (busy) return;
    const token = getCuGrantToken();
    if (!token) {
      setRowErr({ scope: 'apps', message: NOT_CONNECTED });
      setHint('');
      return;
    }
    setPicking(true);
    setRowErr(null);
    setHint('');
    let picked = null;
    try {
      const headers = { 'Content-Type': 'application/json', 'X-CGUI-Grant-Token': token };
      const r = await fetch('/api/computer-use/pick-app', { method: 'POST', headers });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || d.ok === false) {
        const msg = d?.error || `HTTP ${r.status}`;
        throw new Error(d?.code === 'CU_GRANT_FORBIDDEN' ? `${msg}${HINT_TOKEN_STALE}` : msg);
      }
      if (!d.cancelled && d.bundleId) {
        picked = { bundleId: d.bundleId, name: d.name || d.bundleId };
      }
    } catch (e) {
      setRowErr({ scope: 'apps', message: `选择程序失败：${e.message}` });
    } finally {
      setPicking(false);
    }
    if (picked) {
      await postGrant({ bundleId: picked.bundleId, name: picked.name, granted: true }, 'apps');
    }
  };

  const toggleSelectApp = (app, checked) => {
    const key = normKey(app.bundleId);
    setSelectedApps((prev) => {
      const next = { ...prev };
      if (checked) next[key] = { bundleId: app.bundleId, name: app.name || app.bundleId };
      else delete next[key];
      return next;
    });
  };

  const batchGrantApps = async () => {
    if (busy || selectedPending.length === 0) return;
    const payload = { apps: selectedPending.map(({ bundleId, name }) => ({ bundleId, name })) };
    const ok = await postGrant(payload, 'apps');
    if (ok) setSelectedApps({});
  };

  // 前台整体开关:开启需确认框(默认 60 分钟);关闭直接撤销,不加摩擦。
  const toggleForeground = async () => {
    if (busy) return;
    if (fgOn) { await postGrant({ foreground: { granted: false } }, 'foreground'); return; }
    const ok = await confirmDialog(FG_CONFIRM(FG_MINUTES), { danger: true, confirmText: '开启', testId: 'cu-foreground-confirm' });
    if (!ok) return;
    await postGrant({ foreground: { granted: true, minutes: FG_MINUTES } }, 'foreground');
  };

  const toggleClipboard = async () => {
    if (busy) return;
    if (clipboardOn) { await postGrant({ clipboard: false }, 'clipboard'); return; }
    const ok = await confirmDialog(CLIP_CONFIRM, { danger: true, confirmText: '开启', testId: 'cu-clipboard-confirm' });
    if (!ok) return;
    await postGrant({ clipboard: true }, 'clipboard');
  };

  const toggleBrowserProfile = async () => {
    if (busy || disableBrowserOn) return;
    if (browserOn) { await postGrant({ browserProfile: false }, 'browser'); return; }
    const ok = await confirmDialog(BROWSER_CONFIRM, { danger: true, confirmText: '开启', testId: 'cu-browser-profile-confirm' });
    if (!ok) return;
    await postGrant({ browserProfile: true }, 'browser');
  };

  const toggleDisableBrowserTools = async () => {
    if (busy) return;
    await postGrant({ disableBrowserTools: !disableBrowserOn }, 'disableBrowserTools');
  };

  const toggleScope = async () => {
    if (busy) return;
    if (!scopeOn) {
      const ok = await confirmDialog(SCOPE_CONFIRM, { danger: true, confirmText: '允许', testId: 'cu-screen-scope-confirm' });
      if (!ok) return;
    }
    await postGrant({ screenScope: !scopeOn }, 'screen');
  };

  const checkManual = async () => {
    const id = manualId.trim();
    if (!id || checking) return;
    setChecking(true); setCheck(null); setCheckErr('');
    try {
      const r = await fetch(`/api/computer-use/app-info?bundleId=${encodeURIComponent(id)}`);
      const d = await r.json().catch(() => null);
      if (!d) throw new Error(`HTTP ${r.status}`);
      if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
      setCheck(d.installed ? { state: 'ok', name: d.name, path: d.path } : { state: 'missing' });
    } catch (e) {
      setCheckErr(String(e.message || e));
    } finally {
      setChecking(false);
    }
  };

  const manualState = check?.state || 'unverified';
  const switchCls = (on) => `mt-0.5 shrink-0 w-9 h-5 rounded-full transition-colors relative ${on ? 'bg-accent' : 'bg-ink-faint/30'} disabled:opacity-50`;
  const knobCls = (on) => `absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`;

  return (
    <div data-testid="cu-grants" className="mt-2 pt-2 border-t border-canvas-deep">
      <div className="flex items-center justify-between gap-1.5">
        <div data-testid="cu-grants-title" className="text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body font-medium">{TITLE}</div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button type="button" data-testid="cu-quick-setup-btn" aria-expanded={quickOpen} onClick={toggleQuickSetup}
            disabled={busy || !grants}
            className="px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] bg-accent/10 text-accent hover:bg-accent/20 border border-accent/30 font-body font-medium transition-colors disabled:opacity-50">
            {QUICK_SETUP_BTN}
          </button>
          <button type="button" data-testid="cu-grant-add" aria-expanded={open} onClick={toggleAdd} disabled={busy}
            className="px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:bg-canvas border border-canvas-deep font-body transition-colors disabled:opacity-50">
            {ADD}
          </button>
        </div>
      </div>
      <div data-testid="cu-grants-desc" className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug mt-0.5">{W.desc}</div>

      {quickOpen && (
        <div data-testid="cu-quick-setup-panel" className="mt-2 p-2.5 rounded-lg bg-canvas border border-canvas-deep space-y-1.5">
          <div className="text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body font-medium">勾选需要的常用权限，一次确认即可生效</div>
          <label className="flex items-start gap-2 text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body cursor-pointer">
            <input type="checkbox" data-testid="cu-quick-opt-allApps" checked={quickOpts.allApps}
              onChange={(e) => setQuickOpts((prev) => ({ ...prev, allApps: e.target.checked }))}
              className="mt-0.5 shrink-0 accent-accent" />
            <span>{ALL_APPS_LABEL}（终端、当前桌面应用、系统设置与密码管理器仍受禁止名单硬保护）</span>
          </label>
          <label className="flex items-start gap-2 text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body cursor-pointer">
            <input type="checkbox" data-testid="cu-quick-opt-screenScope" checked={quickOpts.screenScope}
              onChange={(e) => setQuickOpts((prev) => ({ ...prev, screenScope: e.target.checked }))}
              className="mt-0.5 shrink-0 accent-accent" />
            <span>{SCOPE_TITLE}</span>
          </label>
          <label className="flex items-start gap-2 text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body cursor-pointer">
            <input type="checkbox" data-testid="cu-quick-opt-foreground" checked={quickOpts.foreground}
              onChange={(e) => setQuickOpts((prev) => ({ ...prev, foreground: e.target.checked }))}
              className="mt-0.5 shrink-0 accent-accent" />
            <span>{FG_LABEL}（{FG_MINUTES} 分钟自动关闭）</span>
          </label>
          <label className="flex items-start gap-2 text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body cursor-pointer">
            <input type="checkbox" data-testid="cu-quick-opt-clipboard" checked={quickOpts.clipboard}
              onChange={(e) => setQuickOpts((prev) => ({ ...prev, clipboard: e.target.checked }))}
              className="mt-0.5 shrink-0 accent-accent" />
            <span>{CLIP_LABEL}</span>
          </label>
          <label className={`flex items-start gap-2 text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body ${disableBrowserOn ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}>
            <input type="checkbox" data-testid="cu-quick-opt-browserProfile"
              checked={disableBrowserOn ? false : quickOpts.browserProfile}
              disabled={disableBrowserOn}
              onChange={(e) => setQuickOpts((prev) => ({ ...prev, browserProfile: e.target.checked }))}
              className="mt-0.5 shrink-0 accent-accent" />
            <span>{BROWSER_LABEL}</span>
          </label>
          <div className="flex items-center gap-2 pt-1">
            <button type="button" data-testid="cu-quick-setup-apply" onClick={applyQuickSetup}
              disabled={busy || quickSelectedCount === 0}
              className="px-2.5 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium hover:bg-accent/90 transition-colors disabled:opacity-50">
              {QUICK_SETUP_APPLY}
            </button>
            <button type="button" onClick={() => setQuickOpen(false)} disabled={busy}
              className="px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:bg-canvas-deep/40 font-body transition-colors disabled:opacity-50">
              取消
            </button>
          </div>
          {rowError('quick')}
        </div>
      )}

      {grantErr && <div data-testid="cu-grants-error" className="text-[length:var(--fs-ui)] text-error font-body leading-snug mt-1.5">{grantErr}</div>}

      {/* 顶部整体开关:允许全部普通桌面应用、前台操控(限时,按 expiresAt 实算还剩 N 分钟)、剪贴板、浏览器 */}
      <div className="mt-2">
        <div className="flex items-start gap-2">
          <button type="button" data-testid="cu-all-apps-toggle" role="switch" aria-checked={allAppsOn}
            onClick={toggleAllApps} disabled={busy || !grants} className={switchCls(allAppsOn)}>
            <span className={knobCls(allAppsOn)} />
          </button>
          <div className="min-w-0">
            <div data-testid="cu-all-apps-title" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">{ALL_APPS_LABEL}</div>
            <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{ALL_APPS_HINT}</div>
          </div>
        </div>
        {rowError('allApps')}
      </div>

      <div className="mt-2">
        <div className="flex items-start gap-2">
          <button type="button" data-testid="cu-foreground-toggle" role="switch" aria-checked={fgOn}
            onClick={toggleForeground} disabled={busy || !grants} className={switchCls(fgOn)}>
            <span className={knobCls(fgOn)} />
          </button>
          <div className="min-w-0">
            <div data-testid="cu-foreground-title" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">{fgLabel}</div>
            <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{FG_HINT}</div>
          </div>
        </div>
        {rowError('foreground')}
      </div>

      <div className="mt-2">
        <div className="flex items-start gap-2">
          <button type="button" data-testid="cu-clipboard-toggle" role="switch" aria-checked={clipboardOn}
            onClick={toggleClipboard} disabled={busy || !grants} className={switchCls(clipboardOn)}>
            <span className={knobCls(clipboardOn)} />
          </button>
          <div className="min-w-0">
            <div data-testid="cu-clipboard-title" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">{CLIP_LABEL}</div>
          </div>
        </div>
        {rowError('clipboard')}
      </div>

      <div className="mt-2">
        <div className={`flex items-start gap-2 ${disableBrowserOn ? 'opacity-50' : ''}`}>
          <button type="button" data-testid="cu-browser-profile-toggle" role="switch" aria-checked={browserOn}
            onClick={toggleBrowserProfile} disabled={busy || !grants || disableBrowserOn} className={switchCls(browserOn)}>
            <span className={knobCls(browserOn)} />
          </button>
          <div className="min-w-0">
            <div data-testid="cu-browser-profile-title" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">{BROWSER_LABEL}</div>
            <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
              {disableBrowserOn ? BROWSER_DISABLED_HINT : BROWSER_WIN_HINT}
            </div>
          </div>
        </div>
        {rowError('browser')}
      </div>

      <div className="mt-2">
        <div className="flex items-start gap-2">
          <button type="button" data-testid="cu-disable-browser-tools-toggle" role="switch" aria-checked={disableBrowserOn}
            onClick={toggleDisableBrowserTools} disabled={busy || !grants} className={switchCls(disableBrowserOn)}>
            <span className={knobCls(disableBrowserOn)} />
          </button>
          <div className="min-w-0">
            <div data-testid="cu-disable-browser-tools-title" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">{DISABLE_BROWSER_LABEL}</div>
            <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{DISABLE_BROWSER_HINT}</div>
          </div>
        </div>
        {rowError('disableBrowserTools')}
      </div>

      <div data-testid="cu-grants-list" className="mt-1.5">
        {grants && !grantErr && rows.length === 0 && sessionRows.length === 0 && (
          <div data-testid="cu-grants-empty" className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{W.empty}</div>
        )}
        {rows.map((a) => (
          <div key={`always:${a.bundleId}`} data-testid="cu-grant-row" data-scope="always" data-bundle-id={a.bundleId}
            className="flex items-center gap-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
            <span className="text-ink truncate">{a.name}</span>
            <span className="text-ink-faint font-mono truncate">{a.bundleId}</span>
            {a.grantedAt && <span className="text-ink-faint shrink-0">{new Date(a.grantedAt).toLocaleString()}</span>}
            <button type="button" data-testid="cu-grant-revoke" data-bundle-id={a.bundleId} disabled={busy}
              onClick={() => postGrant({ bundleId: a.bundleId, granted: false }, 'list')}
              className="ml-auto px-2 py-0.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error hover:bg-error/10 font-body transition-colors disabled:opacity-50 shrink-0">
              {REVOKE}
            </button>
          </div>
        ))}
        {sessionRows.map((it) => (
          <div key={`session:${it.sessionId}:${it.itemId}`} data-testid="cu-grant-row" data-scope="session"
            data-bundle-id={it.kind === 'app' ? it.id : undefined}
            className="flex items-center gap-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
            <span className="text-ink truncate">{it.name || it.id}</span>
            {it.kind === 'app' && <span className="text-ink-faint font-mono truncate">{it.id}</span>}
            <span data-testid="cu-grant-session-badge" className="text-ink-faint border border-canvas-deep rounded px-1 shrink-0">
              {SESSION_BADGE_PREFIX}{it.sessionTitle}
            </span>
            <button type="button" data-testid="cu-grant-revoke" disabled={busy}
              onClick={() => revokeSession(it)}
              className="ml-auto px-2 py-0.5 rounded-md text-[length:var(--fs-ui)] leading-[1.2] text-error hover:bg-error/10 font-body transition-colors disabled:opacity-50 shrink-0">
              {REVOKE}
            </button>
          </div>
        ))}
        {rowError('list')}
      </div>
      {hint && <div data-testid="cu-grant-hint" className="text-[length:var(--fs-ui)] text-ink-muted font-body leading-snug mt-1">{hint}</div>}

      {open && (
        <div className="mt-2 pt-2 border-t border-canvas-deep">
          <div className="flex items-center gap-2 mb-1.5">
            <button type="button" data-testid="cu-pick-app" onClick={pickAppFromOs} disabled={busy}
              className="px-2.5 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-medium hover:bg-accent/90 transition-colors disabled:opacity-50 shrink-0">
              {picking ? '正在打开程序选择器…' : PICK_APP_BTN}
            </button>
            <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">直接点选桌面程序或快捷方式，无需手输路径</span>
          </div>
          <div data-testid="cu-apps-note" className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{W.appsNote}</div>
          {phase === 'loading' && (
            <div data-testid="cu-apps-loading" className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug mt-1">{APPS_LOADING}</div>
          )}
          {phase === 'unavailable' && (
            <div data-testid="cu-apps-unavailable" className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug mt-1">{W.appsUnavailable}</div>
          )}
          {phase === 'error' && (
            <div data-testid="cu-apps-error" className="text-[length:var(--fs-ui)] text-error font-body leading-snug mt-1">读取应用列表失败：{appsErr}</div>
          )}
          <div className="flex items-center gap-1.5 mt-1.5">
            <input data-testid="cu-app-search" value={filter} onChange={(e) => setFilter(e.target.value)}
              placeholder={W.searchPlaceholder}
              className="flex-1 min-w-0 bg-canvas border border-canvas-deep rounded-md px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body placeholder:text-ink-faint outline-none focus:border-accent" />
            <button type="button" data-testid="cu-apps-refresh" onClick={() => loadApps({ refresh: true })} disabled={phase === 'loading'}
              className="px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:bg-canvas border border-canvas-deep font-body transition-colors disabled:opacity-50 shrink-0">
              {REFRESH}
            </button>
          </div>
          {selectedPending.length > 0 && (
            <div className="flex items-center justify-between gap-2 mt-1.5 px-2 py-1 rounded-md bg-accent/10 border border-accent/20">
              <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body">已选 {selectedPending.length} 个应用</span>
              <div className="flex items-center gap-1.5">
                <button type="button" data-testid="cu-batch-grant" onClick={batchGrantApps} disabled={busy}
                  className="px-2 py-0.5 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-medium hover:bg-accent/90 transition-colors disabled:opacity-50">
                  一键授权选中 ({selectedPending.length})
                </button>
                <button type="button" onClick={() => setSelectedApps({})} disabled={busy}
                  className="px-1.5 py-0.5 rounded-md text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted hover:bg-canvas font-body transition-colors disabled:opacity-50">
                  清空
                </button>
              </div>
            </div>
          )}
          <div className="mt-1">
            {phase === 'ok' && (apps || []).length === 0 && (
              <div data-testid="cu-apps-empty" className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{W.appsEmpty}</div>
            )}
            {phase === 'ok' && (apps || []).length > 0 && visible.length === 0 && (
              <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">没有匹配「{filter}」的应用。</div>
            )}
            {visible.map((a) => {
              const key = normKey(a.bundleId);
              const granted = grants ? grantedIds.has(key) : a.granted === true;
              const checked = !granted && Object.prototype.hasOwnProperty.call(selectedApps, key);
              return (
                <div key={a.bundleId} data-testid="cu-app-option" data-bundle-id={a.bundleId} data-granted={granted ? 'true' : 'false'}
                  className="flex items-center gap-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] font-body">
                  {!granted && (
                    <input type="checkbox" checked={checked} disabled={busy}
                      onChange={(e) => toggleSelectApp(a, e.target.checked)}
                      className="shrink-0 accent-accent" />
                  )}
                  <span className="text-ink truncate">{a.name}</span>
                  <span className="text-ink-faint font-mono truncate">{a.bundleId}</span>
                  {granted ? (
                    <span data-testid="cu-app-granted-mark" className="ml-auto text-[length:var(--fs-ui)] leading-[1.2] text-success shrink-0">{GRANTED_MARK}</span>
                  ) : (
                    <button type="button" data-testid="cu-app-grant" data-bundle-id={a.bundleId} disabled={busy}
                      onClick={() => postGrant({ bundleId: a.bundleId, name: a.name, granted: true }, 'apps')}
                      className="ml-auto px-2 py-0.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-muted hover:bg-canvas border border-canvas-deep font-body transition-colors disabled:opacity-50 shrink-0">
                      {GRANT}
                    </button>
                  )}
                </div>
              );
            })}
            {rowError('apps')}
          </div>

          <div className="mt-2 pt-2 border-t border-canvas-deep">
            <button type="button" data-testid="cu-manual-toggle" aria-expanded={manualOpen}
              onClick={() => setManualOpen((v) => !v)}
              className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint hover:text-ink font-body transition-colors">
              {manualOpen ? '▾' : '▸'} 高级：{W.manualTitle}
            </button>
            {manualOpen && (
              <div className="mt-1.5">
                <div data-testid="cu-manual-title" className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted font-body">{W.manualTitle}</div>
                <div className="flex items-center gap-1.5 mt-1">
                  <input data-testid="cu-manual-input" value={manualId}
                    onChange={(e) => { setManualId(e.target.value); setCheck(null); setCheckErr(''); }}
                    placeholder={W.manualPlaceholder}
                    className="flex-1 min-w-0 bg-canvas border border-canvas-deep rounded-md px-2 py-1 text-[length:var(--fs-ui)] leading-[1.2] text-ink font-mono outline-none focus:border-accent" />
                  <button type="button" data-testid="cu-manual-check" onClick={checkManual} disabled={checking || !manualId.trim()}
                    className="px-2 py-1 rounded-md text-[length:var(--fs-ui)] leading-[1.2] text-ink-muted hover:bg-canvas border border-canvas-deep font-body transition-colors disabled:opacity-50 shrink-0">
                    {CHECK}
                  </button>
                  <button type="button" data-testid="cu-manual-grant" disabled={!manualId.trim() || busy}
                    onClick={() => { const id = manualId.trim(); postGrant({ bundleId: id, ...(check?.state === 'ok' && check.name ? { name: check.name } : {}), granted: true }, 'manual'); }}
                    className="px-2 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-medium hover:bg-accent/90 transition-colors disabled:opacity-50 shrink-0">
                    {GRANT}
                  </button>
                </div>
                {manualId.trim() && (
                  <div data-testid="cu-manual-result" data-state={manualState}
                    className={`text-[length:var(--fs-ui)] font-body leading-snug mt-1 ${manualState === 'ok' ? 'text-ink-muted' : 'text-ink-faint'}`}>
                    {manualState === 'ok'
                      ? (check.path ? `已安装：${check.name}（${check.path}）` : `已安装：${check.name}`)
                      : manualState === 'missing' ? W.resultMissing : W.resultUnverified}
                  </div>
                )}
                {checkErr && (
                  <div data-testid="cu-manual-error" className="text-[length:var(--fs-ui)] text-error font-body leading-snug mt-0.5">
                    校验不可用:{checkErr}
                  </div>
                )}
                {rowError('manual')}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="mt-2.5 pt-2 border-t border-canvas-deep">
        <div className="flex items-start gap-2">
          {/* role=switch 而不是 input[type=checkbox]:面板的 Esc 逻辑会截住落在 INPUT 上的按键。 */}
          <button type="button" data-testid="cu-screen-scope-toggle" role="switch" aria-checked={scopeOn}
            onClick={toggleScope} disabled={busy || !grants}
            className={switchCls(scopeOn)}>
            <span className={knobCls(scopeOn)} />
          </button>
          <div className="min-w-0">
            <div data-testid="cu-screen-scope-title" className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body font-medium">{SCOPE_TITLE}</div>
            <div data-testid="cu-screen-scope-state" className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
              {!grants ? '' : scopeOn ? '已开启' : '已关闭'}
            </div>
          </div>
        </div>
        <div data-testid="cu-screen-scope-desc" className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug mt-1">{SCOPE_DESC}</div>
        {rowError('screen')}
      </div>
    </div>
  );
}
