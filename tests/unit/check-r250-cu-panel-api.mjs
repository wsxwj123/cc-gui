#!/usr/bin/env node
// r250 T6 —— 电脑操控控制层与路由(check-r250-cu-panel-api)。
// 覆盖:status 字段与 reason 优先级、驱动异常、runtimeLock、enable/disable 顺序与落盘、doctor 与 recheck 变化才重启、
// restart-all/runtime、grants GET/POST(凭证、禁止应用、分钟校验、v2 落盘与 v1 备份、前台定时器与到期恢复)、
// legacyRegistration、apps/app-info、启动引导(锁/清理/退出任务)与 100ms 合并重启。
// 跑法:node tests/unit/check-r250-cu-panel-api.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, statSync, realpathSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

// r250:管理端点的面板凭证门禁只在原生 Tauri 宿主(CGUI_TAURI=1)下生效;本单测按非 Tauri(开发/测试)口径跑。
// 测试进程若从桌面应用内启动会继承 CGUI_TAURI=1,这里显式清掉,避免把宿主环境带进用例。
delete process.env.CGUI_TAURI;
const TMP = realpathSync(mkdtempSync(join(os.tmpdir(), 'cu-panel-')));
const HOME = join(TMP, 'h');
const CU_DIR = join(HOME, '.claude-gui', 'cu-runtime');
mkdirSync(join(HOME, '.claude'), { recursive: true });
mkdirSync(CU_DIR, { recursive: true });
const realUserInfo = os.userInfo;
os.userInfo = (...a) => ({ ...realUserInfo(...a), homedir: HOME });
os.homedir = () => HOME;
syncBuiltinESMExports();

const controlMod = await import('../../server/computer-use/cu-control.js');
const runtimeMod = await import('../../server/computer-use/cu-runtime.js');
const grantsMod = await import('../../server/computer-use/cu-grants.js');
const commonMod = await import('../../server/computer-use/cu-common.js');
const forbiddenMod = await import('../../server/computer-use/forbidden-apps.js');
const routerMod = await import('../../server/routes/computer-use.js');
const { getGrantToken } = await import('../../server/computer-use/grant-token.js');
const TOKEN = getGrantToken();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const auditWarns = [];
console.warn = (...args) => { auditWarns.push(args.map((a) => String(a)).join(' ')); };
let passed = 0;
let failed = 0;
async function check(id, title, fn) {
  if (typeof title === 'function') { fn = title; title = ''; }
  try {
    resetFiles();
    await fn();
    passed += 1;
    console.log(`ok   ${id}${title ? ` ${title}` : ''}`);
  } catch (e) {
    failed += 1;
    const at = e.stack ? e.stack.split('\n').find((l) => l.includes('check-r250-cu-panel-api')) : '';
    console.log(`FAIL ${id}${title ? ` ${title}` : ''}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}\n     ${at || ''}`);
  }
}
function resetFiles() {
  for (const f of ['grants.json', 'grants.v1.bak.json', 'grants.bak.json', 'state.json', 'lock']) {
    try { rmSync(join(CU_DIR, f), { force: true, recursive: true }); } catch { /* ignore */ }
  }
  try { rmSync(join(HOME, '.claude.json'), { force: true }); } catch { /* ignore */ }
}
const readJsonSafe = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const fileMode = (p) => statSync(p).mode & 0o777;

const DRIVER_OK = { path: '/fake/cua-driver', source: 'override', version: '0.76.7', expectedVersion: '0.76.7', versionMismatch: false, invalidReason: null };
const DRIVER_BAD = { path: '/fake/cua-driver', source: 'override', version: null, expectedVersion: '0.76.7', versionMismatch: false, invalidReason: 'exec_failed' };
const DRIVER_MISMATCH = { path: '/fake/cua-driver', source: 'override', version: '0.73.7', expectedVersion: '0.76.7', versionMismatch: true, invalidReason: null };
const LOCK = { pid: 42424, port: 6677, startedAt: '2026-12-18T00:00:00.000Z' };

function fakeTimers() {
  let seq = 0;
  const map = new Map();
  return {
    map,
    setTimer(fn, ms) { const id = ++seq; map.set(id, { fn, ms, cleared: false }); return id; },
    clearTimer(id) { const t = map.get(id); if (t) t.cleared = true; },
    fireAll() { for (const [id, t] of [...map]) { if (!t.cleared) { map.delete(id); t.fn(); } } },
    active() { return [...map.values()].filter((t) => !t.cleared); },
  };
}

function makeManager(over = {}) {
  const m = {
    lock: null,
    lockStatusVal: { held: true, lockedByOther: null },
    runtimes: over.runtimes || [],
    fullRuntimes: over.fullRuntimes || [],
    restarts: [],
    acquireCalls: 0,
    acquireLock: async () => {
      m.acquireCalls += 1;
      if (over.lockError) throw over.lockError;
      if (!m.lock) m.lock = { pid: 111, port: 7788, startedAt: '2026-12-19T00:00:00.000Z' };
      return m.lock;
    },
    lockStatus: () => m.lockStatusVal,
    cleanupStale: async () => { m.cleaned = (m.cleaned || 0) + 1; return { skipped: false }; },
    restartAll: async (o) => {
      m.restarts.push(o);
      if (over.restartAll) return over.restartAll(o, m);
      return { ok: true, restarted: m.runtimes.length };
    },
    getRuntimes: () => m.runtimes,
    listForStatus: () => m.fullRuntimes,
    stopAll: async () => { m.stopped = (m.stopped || 0) + 1; return { ok: true, stopped: 0 }; },
    releaseLock: () => { m.released = (m.released || 0) + 1; m.lock = null; },
    notePermissionCheck: (r) => {
      const prev = m.lastPerm;
      m.lastPerm = { accessibility: r.accessibility === true, screenRecording: r.screenRecording === true };
      m.permCalls = (m.permCalls || 0) + 1;
      m.lastChanged = prev ? (prev.accessibility !== m.lastPerm.accessibility || prev.screenRecording !== m.lastPerm.screenRecording) : false;
      return m.lastChanged;
    },
  };
  return m;
}

function makeCtl(over = {}) {
  const manager = over.manager || makeManager();
  const timers = fakeTimers();
  const st = {
    clock: Date.parse('2026-12-19T12:00:00.000Z'),
    driver: over.driver === undefined ? DRIVER_OK : over.driver,
    probe: over.probe === undefined ? { ok: false, error: 'no' } : over.probe,
    probeCalls: 0,
  };
  const events = [];
  const access = over.access || {
    listAllSessionGrants: () => over.sessionGrants || [],
    onComputerUseDisabled: () => { events.push('access-disabled'); over.onAccessDisabled?.(); },
  };
  const syncSession = over.syncSession || (async () => { events.push('sync'); return { ok: true, enabled: false, stopped: 0 }; });
  const ctl = controlMod.createComputerUseControl({
    platform: over.platform || 'darwin',
    manager,
    ...(over.listApps ? { listApps: over.listApps } : {}),
    ...(over.fileExists ? { fileExists: over.fileExists } : {}),
    ...(over.realpath ? { realpath: over.realpath } : {}),
    now: () => st.clock,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    resolveDriver: async () => st.driver,
    probePermissions: async () => { st.probeCalls += 1; return typeof st.probe === 'function' ? st.probe() : st.probe; },
    access,
    syncSession,
    registerShutdownTask: over.registerShutdownTask === undefined ? null : over.registerShutdownTask,
    probeTimeoutMs: 500,
    execPath: '/Applications/CC-GUI.app/Contents/MacOS/claude-gui',
    hostBundleId: 'com.claudegui.desktop',
  });
  return { ctl, manager, timers, st, events };
}

// ── 1. 路由形状 ───────────────────────────────────────────────────────────
await check('R1', '路由表:已删 /prepare;各管理端点存在且为异步路由', async () => {
  const routes = [];
  for (const layer of routerMod.default.stack) {
    if (layer.route) for (const m of Object.keys(layer.route.methods)) routes.push(`${m.toUpperCase()} ${layer.route.path}`);
  }
  assert.equal(routes.some((r) => r.includes('/computer-use/prepare')), false, 'prepare 应删除');
  for (const want of [
    'GET /computer-use/status', 'POST /computer-use/enable', 'POST /computer-use/doctor',
    'POST /computer-use/runtime/restart-all', 'GET /computer-use/runtime', 'GET /computer-use/grants',
    'POST /computer-use/grants', 'GET /computer-use/apps', 'GET /computer-use/app-info',
    'GET /computer-use/state', 'POST /computer-use/open-settings',
  ]) assert.ok(routes.includes(want), `缺少路由 ${want}`);
  assert.equal(routes.some((r) => r.includes('session-grants')), false, '会话级撤销路由由 T5 路由提供,不得重复');
  const statusLayer = routerMod.default.stack.find((l) => l.route && l.route.path === '/computer-use/status');
  assert.equal(statusLayer.route.stack[0].handle.constructor.name, 'AsyncFunction');
});

// ── 2. status 字段与 reason 优先级 ────────────────────────────────────────
await check('S1', 'status 字段精确集合(无已删字段)与默认值', async () => {
  const { ctl } = makeCtl();
  const b = await ctl.status();
  assert.deepEqual(Object.keys(b).sort(), [
    'appIdKind', 'driver', 'enabled', 'grantsPath', 'legacyRegistration', 'permissions', 'platform',
    'reason', 'runtimeDir', 'runtimeLock', 'runtimes', 'sessionZero', 'supported',
  ]);
  for (const k of ['helperPath', 'mcpPath', 'nodePath', 'registered', 'registeredNodeMissing', 'inputMode', 'uiaReady', 'capabilities', 'lockscreen']) {
    assert.equal(Object.prototype.hasOwnProperty.call(b, k), false, `不应出现 ${k}`);
  }
  assert.equal(b.platform, 'darwin');
  assert.equal(b.supported, true);
  assert.equal(b.enabled, false);
  assert.equal(b.reason, null);
  assert.equal(b.runtimeLock, null);
  assert.equal(b.appIdKind, 'bundleId');
  assert.ok(b.runtimeDir.endsWith(join('.claude-gui', 'cu-runtime')));
  assert.ok(b.grantsPath.endsWith('grants.json'));
  assert.equal(b.legacyRegistration, false);
  assert.deepEqual(b.driver, DRIVER_OK);
  assert.equal(typeof b.permissions, 'object');
  assert.equal(typeof b.permissions.accessibility, 'boolean');
  assert.equal(typeof b.permissions.screenRecording, 'boolean');
  assert.deepEqual(Object.keys(b.permissions.hostApp).sort(), ['bundleId', 'executable', 'name']);
  assert.equal(b.permissions.hostApp.bundleId, 'com.claudegui.desktop');
  assert.equal(b.permissions.hostApp.name, 'CC-GUI');
  assert.equal(b.sessionZero, false);
  assert.deepEqual(b.runtimes, []);
});

await check('S2', 'reason 优先级:driver missing > driver invalid > locked > null;同优先级下 runtimeLock 形状', async () => {
  const lockedMgr = makeManager();
  lockedMgr.lockStatusVal = { held: false, lockedByOther: { ...LOCK } };
  {
    const { ctl } = makeCtl({ driver: null, manager: lockedMgr });
    const b = await ctl.status();
    assert.equal(b.reason, 'CU_DRIVER_MISSING');
    assert.equal(b.driver, null);
    assert.deepEqual(b.runtimeLock, LOCK);
    assert.deepEqual(b.runtimes, []);
  }
  {
    const { ctl } = makeCtl({ driver: DRIVER_BAD, manager: lockedMgr });
    const b = await ctl.status();
    assert.equal(b.reason, 'CU_DRIVER_INVALID');
    assert.equal(b.driver.version, null);
    assert.equal(b.driver.invalidReason, 'exec_failed');
    assert.deepEqual(b.runtimeLock, LOCK);
  }
  {
    const mgr = makeManager();
    mgr.lockStatusVal = { held: false, lockedByOther: { ...LOCK, extra: true } };
    mgr.runtimes = [{ sessionId: 's', pid: 1, socket: '/x', startedAt: 't', restarts: 0 }];
    const { ctl } = makeCtl({ manager: mgr });
    const b = await ctl.status();
    assert.equal(b.reason, 'CU_RUNTIME_LOCKED');
    assert.deepEqual(b.runtimeLock, LOCK, 'runtimeLock 只含 pid/port/startedAt');
    assert.deepEqual(b.runtimes, [], '被占实例不列运行时');
  }
  {
    const mgr = makeManager();
    mgr.lockStatusVal = { held: true, lockedByOther: null };
    mgr.runtimes = [{ sessionId: 's', pid: 1, socket: '/x', startedAt: 't', restarts: 2 }];
    const { ctl } = makeCtl({ manager: mgr });
    const b = await ctl.status();
    assert.equal(b.reason, null);
    assert.equal(b.runtimeLock, null);
    assert.deepEqual(b.runtimes, mgr.runtimes);
  }
});

await check('S3', '驱动版本不符仅告警(reason 仍 null,versionMismatch:true)', async () => {
  const { ctl } = makeCtl({ driver: DRIVER_MISMATCH });
  const b = await ctl.status();
  assert.equal(b.reason, null);
  assert.equal(b.driver.version, '0.73.7');
  assert.equal(b.driver.versionMismatch, true);
  assert.equal(b.driver.invalidReason, null);
});

await check('S4', 'legacyRegistration 只读 ~/.claude.json 的 ccgui-computer-use 登记', async () => {
  const { ctl } = makeCtl();
  writeFileSync(join(HOME, '.claude.json'), JSON.stringify({ mcpServers: { 'ccgui-computer-use': { command: 'x' } }, projects: {} }));
  assert.equal((await ctl.status()).legacyRegistration, true);
  writeFileSync(join(HOME, '.claude.json'), JSON.stringify({ mcpServers: { other: {} } }));
  assert.equal((await ctl.status()).legacyRegistration, false);
  writeFileSync(join(HOME, '.claude.json'), '{not json');
  assert.equal((await ctl.status()).legacyRegistration, false);
});

// ── 3. enable / disable ───────────────────────────────────────────────────
await check('E1', 'enable 参数校验:非法 enabled / 无字段 / 非法 thirdPartyLoad → 400', async () => {
  const { ctl } = makeCtl();
  await assert.rejects(() => ctl.enable({ enabled: 'yes' }), (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT' && e.error === 'enabled 必须是布尔值。');
  await assert.rejects(() => ctl.enable({}), (e) => e.status === 400 && e.error === 'enabled 必须是布尔值。');
  await assert.rejects(() => ctl.enable({ thirdPartyLoad: 'no' }), (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT');
  assert.equal(existsSync(join(CU_DIR, 'state.json')), false);
});

await check('E2', '仅传 thirdPartyLoad:写 state.json 并返回 {ok,enabled,thirdPartyLoad}', async () => {
  const { ctl } = makeCtl();
  const r = await ctl.enable({ thirdPartyLoad: false });
  assert.deepEqual(r, { ok: true, enabled: false, thirdPartyLoad: false });
  assert.deepEqual(readJsonSafe(join(CU_DIR, 'state.json')), { enabled: false, thirdPartyLoad: false, migratedFrom: null });
  assert.equal(fileMode(join(CU_DIR, 'state.json')), 0o600);
  const r2 = await ctl.enable({ thirdPartyLoad: true });
  assert.deepEqual(r2, { ok: true, enabled: false, thirdPartyLoad: true });
});

await check('E3', 'enable 驱动缺失/无效 → 409 文案;不写 state.json', async () => {
  {
    const { ctl } = makeCtl({ driver: null });
    await assert.rejects(() => ctl.enable({ enabled: true }), (e) => e.status === 409 && e.code === 'CU_DRIVER_MISSING' && e.error === '未找到电脑操控驱动（cua-driver）。');
    assert.equal(existsSync(join(CU_DIR, 'state.json')), false);
  }
  {
    const { ctl } = makeCtl({ driver: DRIVER_BAD });
    await assert.rejects(() => ctl.enable({ enabled: true }), (e) => e.status === 409 && e.code === 'CU_DRIVER_INVALID' && e.error === '电脑操控驱动无法使用：exec_failed');
    assert.equal(existsSync(join(CU_DIR, 'state.json')), false);
  }
});

await check('E4', 'enable 被另一个存活后端占锁 → 409 文案带 pid;不写 state', async () => {
  const mgr = makeManager();
  mgr.acquireLock = async () => { throw runtimeMod.runtimeLockedError(LOCK); };
  mgr.lockStatusVal = { held: false, lockedByOther: LOCK };
  const { ctl } = makeCtl({ manager: mgr });
  await assert.rejects(() => ctl.enable({ enabled: true }), (e) => e.status === 409 && e.code === 'CU_RUNTIME_LOCKED' && e.error === `电脑操控运行时被另一个 CC-GUI 实例（进程 ${LOCK.pid}）占用。`);
  assert.equal(existsSync(join(CU_DIR, 'state.json')), false);
});

await check('E5', '启用成功:保留 thirdPartyLoad/migratedFrom,写 0600,返回精确 {ok,enabled}', async () => {
  grantsMod.writeState({ enabled: false, thirdPartyLoad: false, migratedFrom: null });
  const { ctl } = makeCtl();
  const r = await ctl.enable({ enabled: true });
  assert.deepEqual(r, { ok: true, enabled: true });
  const st = readJsonSafe(join(CU_DIR, 'state.json'));
  assert.deepEqual(st, { enabled: true, thirdPartyLoad: false, migratedFrom: null });
  assert.equal(fileMode(join(CU_DIR, 'state.json')), 0o600);
  assert.equal(fileMode(CU_DIR), 0o700);
  assert.equal((await ctl.status()).enabled, true);
});

await check('E6', 'enable 写 state 失败 → 500 CU_WRITE_FAILED', async () => {
  mkdirSync(join(CU_DIR, 'state.json'), { recursive: true });
  try {
    const { ctl } = makeCtl();
    await assert.rejects(() => ctl.enable({ enabled: true }), (e) => e.status === 500 && e.code === 'CU_WRITE_FAILED' && e.error === '写状态文件失败。');
  } finally { rmSync(join(CU_DIR, 'state.json'), { recursive: true, force: true }); }
});

await check('E7', '卸载顺序:state false → onComputerUseDisabled → 停运行时/吊销令牌 → 清前台定时器;保留 grants.json', async () => {
  grantsMod.writeState({ enabled: true, thirdPartyLoad: true, migratedFrom: null });
  grantsMod.writeGrants(grantsMod.emptyGrants());
  const seen = [];
  const { ctl, events, timers } = makeCtl({
    onAccessDisabled: () => {
      const st = readJsonSafe(join(CU_DIR, 'state.json'));
      seen.push({ at: 'access', enabled: st?.enabled, syncDone: events.includes('sync') });
    },
    syncSession: async () => {
      const st = readJsonSafe(join(CU_DIR, 'state.json'));
      seen.push({ at: 'sync', enabled: st?.enabled, events: [...events] });
      events.push('sync');
      return { ok: true, enabled: false, stopped: 2 };
    },
  });
  // 预置一个前台定时器,卸载应清除它
  writeFileSync(join(CU_DIR, 'grants.json'), JSON.stringify({
    version: 2, screenScope: { granted: false, grantedAt: null }, clipboard: { granted: false, grantedAt: null },
    browserProfile: { granted: false, grantedAt: null },
    foreground: { granted: true, grantedAt: '2026-12-19T11:00:00.000Z', expiresAt: '2026-12-19T12:30:00.000Z' }, apps: {},
  }));
  ctl.scheduleForegroundTimerFromDisk();
  assert.equal(timers.active().length, 1);
  const r = await ctl.enable({ enabled: false });
  assert.deepEqual(r, { ok: true, enabled: false });
  assert.equal(readJsonSafe(join(CU_DIR, 'state.json')).enabled, false);
  assert.deepEqual(seen[0], { at: 'access', enabled: false, syncDone: false });
  assert.equal(seen[1].at, 'sync');
  assert.equal(seen[1].enabled, false);
  assert.deepEqual(seen[1].events, ['access-disabled']);
  assert.equal(events[events.length - 1], 'sync');
  assert.equal(timers.active().length, 0, '卸载应清除前台定时器');
  assert.ok(existsSync(join(CU_DIR, 'grants.json')), 'grants.json 应保留');
  assert.equal((await ctl.status()).enabled, false);
});

// ── 4. doctor / restart-all / runtime ─────────────────────────────────────
const PROBE_OK = {
  ok: true, accessibility: true, screenRecording: true,
  source: { responsible_bundle_id: 'com.claudegui.desktop', responsible_executable: '/Applications/CC-GUI.app/Contents/MacOS/claude-gui' },
};

await check('D1', 'doctor 形状:探测成功取 hostApp(最内层 .app 名);不适用项 ok:null', async () => {
  const { ctl } = makeCtl({ probe: PROBE_OK });
  const d = await ctl.doctor();
  assert.equal(typeof d.ok, 'boolean');
  assert.equal(d.ok, true);
  assert.equal(d.code, undefined);
  assert.deepEqual(Object.keys(d.checks).sort(), ['accessibility', 'driver', 'interactiveSession', 'runtime', 'screenRecording']);
  for (const k of Object.keys(d.checks)) {
    const c = d.checks[k];
    assert.ok(c.ok === null || typeof c.ok === 'boolean', `checks.${k}.ok`);
    assert.equal(typeof c.detail, 'string');
  }
  assert.equal(d.checks.driver.ok, true);
  assert.equal(d.checks.runtime.ok, true);
  assert.equal(d.checks.accessibility.ok, true);
  assert.equal(d.checks.screenRecording.ok, true);
  assert.equal(d.checks.interactiveSession.ok, null);
  assert.deepEqual(d.hostApp, { bundleId: 'com.claudegui.desktop', executable: '/Applications/CC-GUI.app/Contents/MacOS/claude-gui', name: 'CC-GUI' });
});

await check('D2', 'doctor 缺授权 → ok:false + code CU_PERMISSION_REQUIRED', async () => {
  const { ctl } = makeCtl({ probe: { ...PROBE_OK, accessibility: false, screenRecording: true } });
  const d = await ctl.doctor();
  assert.equal(d.ok, false);
  assert.equal(d.code, 'CU_PERMISSION_REQUIRED');
  assert.equal(d.checks.accessibility.ok, false);
  assert.equal(d.checks.screenRecording.ok, true);
});

await check('D3', 'doctor 探测失败(假驱动) → 两项 ok:null,不阻断 ok', async () => {
  const { ctl } = makeCtl({ probe: { ok: false, error: 'check_permissions 返回无法解析' } });
  const d = await ctl.doctor();
  assert.equal(d.checks.accessibility.ok, null);
  assert.equal(d.checks.screenRecording.ok, null);
  assert.equal(typeof d.checks.accessibility.detail, 'string');
  assert.equal(d.ok, true);
  assert.equal(d.code, undefined);
  assert.equal(typeof d.hostApp.bundleId, 'string');
});

await check('D4', '重新检测只在辅助功能/屏幕录制相对上次成功检测有变化时重启(reason=recheck)', async () => {
  let probe = { ...PROBE_OK };
  const { ctl, manager } = makeCtl({ probe: () => probe });
  await ctl.start(); // 启动探测建立基线(note)
  await ctl.status(); // 等启动探测完成
  await ctl.doctor();
  assert.equal(manager.restarts.length, 0, '基线后无变化不重启');
  probe = { ...PROBE_OK, screenRecording: false };
  const d2 = await ctl.doctor();
  assert.equal(d2.code, 'CU_PERMISSION_REQUIRED');
  assert.equal(manager.restarts.length, 1, '有变化应重启一次');
  assert.deepEqual(manager.restarts[0], { reason: 'recheck' });
  await ctl.doctor();
  assert.equal(manager.restarts.length, 1, '再次相同不重启');
  probe = { ...PROBE_OK, accessibility: true, screenRecording: true };
  await ctl.doctor();
  assert.equal(manager.restarts.length, 2, '恢复后又变化应再次重启');
  assert.deepEqual(manager.restarts[1], { reason: 'recheck' });
  assert.ok(manager.permCalls >= 4);
});

await check('D5', 'restart-all 总是重启(force:true, reason=recheck);被占 409;失败 500', async () => {
  const mgr = makeManager({ restartAll: async () => ({ ok: true, restarted: 2 }) });
  const { ctl } = makeCtl({ manager: mgr });
  const r = await ctl.restartAll();
  assert.deepEqual(r, { ok: true, restarted: 2 });
  assert.equal(mgr.restarts.length, 1);
  assert.deepEqual(mgr.restarts[0], { reason: 'recheck', force: true });
  const mgr2 = makeManager();
  mgr2.lockStatusVal = { held: false, lockedByOther: LOCK };
  await assert.rejects(() => makeCtl({ manager: mgr2 }).ctl.restartAll(), (e) => e.status === 409 && e.code === 'CU_RUNTIME_LOCKED');
  const mgr3 = makeManager({ restartAll: async () => { throw runtimeMod.runtimeStartError('驱动未就绪'); } });
  await assert.rejects(() => makeCtl({ manager: mgr3 }).ctl.restartAll(), (e) => e.status === 500 && e.code === 'CU_RUNTIME_START_FAILED' && e.error === '电脑操控运行时启动失败：驱动未就绪');
});

await check('D6', 'GET /runtime 返回 listForStatus 形状;被占为空', async () => {
  const full = [{ sessionId: 's1', pid: 10, socket: '/tmp/a.sock', manifestPath: '/m', policyPath: '/p', startedAt: 't', restarts: 0, lastRestartReason: null }];
  const { ctl } = makeCtl({ manager: makeManager({ fullRuntimes: full }) });
  assert.deepEqual(await ctl.runtime(), { runtimes: full });
  const mgr = makeManager({ fullRuntimes: full });
  mgr.lockStatusVal = { held: false, lockedByOther: LOCK };
  assert.deepEqual(await makeCtl({ manager: mgr }).ctl.runtime(), { runtimes: [] });
});

// ── 5. grants GET/POST ────────────────────────────────────────────────────
const ISO = '2026-12-19T11:00:00.000Z';
function seedV2(over = {}) {
  const base = {
    version: 2,
    screenScope: { granted: false, grantedAt: null },
    clipboard: { granted: false, grantedAt: null },
    browserProfile: { granted: false, grantedAt: null },
    foreground: { granted: false, grantedAt: null, expiresAt: null },
    apps: {},
    ...over,
  };
  writeFileSync(join(CU_DIR, 'grants.json'), JSON.stringify(base, null, 2));
}
const grantCapture = (st, ctl) => ctl.updateGrants;

await check('G1', 'GET /grants 形状:布尔开关、前台按当前时间实算、apps、sessionGrants、grantsPath', async () => {
  seedV2({
    screenScope: { granted: true, grantedAt: ISO }, clipboard: { granted: false, grantedAt: null },
    browserProfile: { granted: true, grantedAt: ISO },
    foreground: { granted: true, grantedAt: ISO, expiresAt: '2026-12-19T12:05:00.000Z' },
    apps: { 'com.apple.TextEdit': { name: 'TextEdit', grantedAt: ISO } },
  });
  const sg = [{ sessionId: 'sid-1', sessionTitle: '会话一', items: [{ itemId: 'com.apple.TextEdit', kind: 'app', id: 'com.apple.TextEdit', name: 'TextEdit' }] }];
  const { ctl, st } = makeCtl({ sessionGrants: sg });
  const v = await ctl.getGrants();
  assert.deepEqual(Object.keys(v).sort(), ['allApps', 'apps', 'browserProfile', 'clipboard', 'disableBrowserTools', 'foreground', 'grantsPath', 'screenScope', 'sessionGrants']);
  assert.equal(v.screenScope, true);
  assert.equal(v.clipboard, false);
  assert.equal(v.browserProfile, true);
  assert.deepEqual(v.foreground, { granted: true, expiresAt: '2026-12-19T12:05:00.000Z' });
  assert.deepEqual(v.apps, [{ bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true, grantedAt: ISO }]);
  assert.deepEqual(v.sessionGrants, sg);
  assert.ok(v.grantsPath.endsWith(join('cu-runtime', 'grants.json')));
  st.clock = Date.parse('2026-12-19T12:05:00.000Z');
  assert.deepEqual((await ctl.getGrants()).foreground, { granted: false, expiresAt: null }, '到点即视为关闭');
});

await check('G2', 'grants.json v1:仅读取不写盘,内存迁移(保留应用与 screenScope,丢应用前台,剔禁止项)', async () => {
  const v1 = `{
  "version": 1,
  "screenScope": { "granted": true, "grantedAt": "${ISO}" },
  "apps": {
    "com.apple.TextEdit": { "name": "TextEdit", "grantedAt": "${ISO}", "foreground": true },
    "com.apple.Terminal": { "name": "Terminal", "grantedAt": "${ISO}" },
    "com.claudegui.desktop": { "name": "CC-GUI", "grantedAt": "${ISO}" }
  }
}
`;
  writeFileSync(join(CU_DIR, 'grants.json'), v1);
  const before = readFileSync(join(CU_DIR, 'grants.json'));
  const { ctl } = makeCtl();
  const v = await ctl.getGrants();
  assert.equal(v.screenScope, true);
  assert.equal(v.clipboard, false);
  assert.equal(v.browserProfile, false);
  assert.deepEqual(v.foreground, { granted: false, expiresAt: null });
  assert.deepEqual(v.apps.map((a) => a.bundleId), ['com.apple.TextEdit']);
  assert.deepEqual(v.apps[0], { bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true, grantedAt: ISO });
  assert.equal(Buffer.compare(readFileSync(join(CU_DIR, 'grants.json')), before), 0, '仅读取不得改写 v1 文件');
});

await check('G3', 'POST /grants 参数校验:minutes 越界/字符串/非整数、逐应用 foreground、无字段、非布尔', async () => {
  const { ctl } = makeCtl();
  const opt = { credential: TOKEN };
  for (const minutes of [4, 241, 7.5, '30', null, 0, -5]) {
    await assert.rejects(() => ctl.updateGrants({ foreground: { granted: true, minutes } }, opt),
      (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT' && e.error === 'minutes 必须是 5 到 240 之间的整数。', `minutes=${JSON.stringify(minutes)}`);
  }
  await assert.rejects(() => ctl.updateGrants({ bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true, foreground: { granted: true } }, opt),
    (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT' && e.error === '前台操控已改为整体开关，请使用 foreground 字段。');
  await assert.rejects(() => ctl.updateGrants({}, opt), (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT');
  await assert.rejects(() => ctl.updateGrants({ clipboard: 'yes' }, opt), (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT');
  await assert.rejects(() => ctl.updateGrants({ bundleId: '' , granted: true }, opt), (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT');
  assert.equal(existsSync(join(CU_DIR, 'grants.json')), false, '校验失败不写盘');
});

await check('G4', 'POST /grants 凭证:扩权(应用/屏幕/剪贴板/浏览器/前台)需凭证,撤销不需要', async () => {
  const { ctl } = makeCtl();
  const forbidden = commonMod.GRANT_FORBIDDEN_MESSAGE;
  for (const body of [{ clipboard: true }, { browserProfile: true }, { screenScope: true }, { foreground: { granted: true } }, { bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true }]) {
    await assert.rejects(() => ctl.updateGrants(body, { credential: '' }),
      (e) => e.status === 403 && e.code === 'CU_GRANT_FORBIDDEN' && e.error === forbidden, JSON.stringify(body));
    await assert.rejects(() => ctl.updateGrants(body, { credential: 'wrong-token' }),
      (e) => e.status === 403 && e.code === 'CU_GRANT_FORBIDDEN', `wrong token ${JSON.stringify(body)}`);
  }
  const ok = await ctl.updateGrants({ clipboard: true }, { credential: TOKEN });
  assert.equal(ok.ok, true);
  assert.equal(ok.clipboard, true);
  const off = await ctl.updateGrants({ clipboard: false }, { credential: '' });
  assert.equal(off.ok, true);
  assert.equal(off.clipboard, false);
  const offFg = await ctl.updateGrants({ foreground: { granted: false } }, { credential: '' });
  assert.equal(offFg.ok, true);
  assert.deepEqual(offFg.foreground, { granted: false, expiresAt: null });
});

await check('G5', 'POST /grants 禁止应用:Terminal / CC-GUI → 403 CU_APP_FORBIDDEN(沿用文案)', async () => {
  const { ctl } = makeCtl();
  for (const [bundleId, name] of [['com.apple.Terminal', 'Terminal'], ['com.claudegui.desktop', 'CC-GUI']]) {
    const want = forbiddenMod.forbiddenGrantMessage(forbiddenMod.forbiddenAppReason(bundleId, 'darwin'));
    await assert.rejects(() => ctl.updateGrants({ bundleId, name, granted: true }, { credential: TOKEN }),
      (e) => e.status === 403 && e.code === 'CU_APP_FORBIDDEN' && e.error === want);
  }
  assert.equal(existsSync(join(CU_DIR, 'grants.json')), false);
});

await check('G6', 'POST /grants 写入 v2:字段与顺序、0600/0700、expiresAt=now+minutes、默认 60、撤销与关闭', async () => {
  const { ctl, st } = makeCtl();
  st.clock = Date.parse('2026-12-19T12:00:00.000Z');
  const r1 = await ctl.updateGrants({ clipboard: true }, { credential: TOKEN });
  assert.deepEqual(r1.foreground, { granted: false, expiresAt: null });
  await ctl.updateGrants({ browserProfile: true }, { credential: TOKEN });
  await ctl.updateGrants({ screenScope: true }, { credential: TOKEN });
  const r2 = await ctl.updateGrants({ bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true }, { credential: TOKEN });
  assert.deepEqual(r2.apps, [{ bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true, grantedAt: '2026-12-19T12:00:00.000Z' }]);
  const r3 = await ctl.updateGrants({ foreground: { granted: true, minutes: 5 } }, { credential: TOKEN });
  assert.equal(r3.foreground.granted, true);
  assert.equal(r3.foreground.expiresAt, '2026-12-19T12:05:00.000Z');
  const disk = readJsonSafe(join(CU_DIR, 'grants.json'));
  assert.deepEqual(Object.keys(disk).sort(), ['allApps', 'apps', 'browserProfile', 'clipboard', 'disableBrowserTools', 'foreground', 'screenScope', 'version']);
  assert.equal(disk.version, 2);
  assert.equal(disk.clipboard.granted, true);
  assert.equal(disk.browserProfile.granted, true);
  assert.equal(disk.screenScope.granted, true);
  assert.equal(disk.foreground.granted, true);
  assert.equal(disk.foreground.expiresAt, '2026-12-19T12:05:00.000Z');
  assert.equal(disk.apps['com.apple.TextEdit'].name, 'TextEdit');
  assert.equal(disk.apps['com.apple.TextEdit'].grantedAt, '2026-12-19T12:00:00.000Z');
  assert.equal(fileMode(join(CU_DIR, 'grants.json')), 0o600);
  assert.equal(fileMode(CU_DIR), 0o700);
  assert.equal(existsSync(join(CU_DIR, 'state.json')), false, 'grants 写入不碰 state.json');
  // 撤销(无凭证)与关闭
  const r4 = await ctl.updateGrants({ bundleId: 'com.apple.TextEdit', granted: false }, { credential: '' });
  assert.deepEqual(r4.apps, []);
  const r5 = await ctl.updateGrants({ foreground: { granted: false } }, { credential: '' });
  assert.deepEqual(r5.foreground, { granted: false, expiresAt: null });
  const disk2 = readJsonSafe(join(CU_DIR, 'grants.json'));
  assert.deepEqual(disk2.foreground, { granted: false, grantedAt: null, expiresAt: null });
  assert.deepEqual(disk2.apps, {});
  // 缺省 60 分钟
  const r6 = await ctl.updateGrants({ foreground: { granted: true } }, { credential: TOKEN });
  assert.equal(r6.foreground.expiresAt, '2026-12-19T13:00:00.000Z');
  // r250 安全修复(第 3 轮复审建议):写入前即按展示口径清洗应用名(bidi/零宽/换行/制表符),落盘不含原始字符
  const RLO = String.fromCharCode(0x202e);
  const ZWSP = String.fromCharCode(0x200b);
  const sneakyName = `Notes${RLO}${ZWSP}\n第二行\t末尾`;
  const r7 = await ctl.updateGrants({ bundleId: 'com.apple.Notes', name: sneakyName, granted: true }, { credential: TOKEN });
  assert.ok(r7.apps.some((a) => a.bundleId === 'com.apple.Notes' && a.name === 'Notes 第二行 末尾'), `写入即清洗: ${JSON.stringify(r7.apps)}`);
  const diskName = readJsonSafe(join(CU_DIR, 'grants.json')).apps['com.apple.Notes'].name;
  assert.equal(diskName, 'Notes 第二行 末尾', '落盘的名称已清洗');
  for (const bad of [RLO, ZWSP, '\n', '\t']) assert.equal(diskName.includes(bad), false);
});

await check('G7', 'v1 首次写回前逐字节备份 grants.v1.bak.json;v2 写回不改备份', async () => {
  const v1 = `${JSON.stringify({
    version: 1,
    screenScope: { granted: true, grantedAt: ISO },
    apps: { 'com.apple.TextEdit': { name: 'TextEdit', grantedAt: ISO, foreground: true }, 'com.apple.Terminal': { name: 'Terminal', grantedAt: ISO } },
  }, null, 2)}\n`;
  writeFileSync(join(CU_DIR, 'grants.json'), v1);
  const original = readFileSync(join(CU_DIR, 'grants.json'));
  const { ctl } = makeCtl();
  await ctl.getGrants();
  assert.equal(existsSync(join(CU_DIR, 'grants.v1.bak.json')), false, '仅读不建备份');
  const w = await ctl.updateGrants({ clipboard: true }, { credential: TOKEN });
  assert.equal(w.ok, true);
  const disk = readJsonSafe(join(CU_DIR, 'grants.json'));
  assert.equal(disk.version, 2);
  assert.deepEqual(Object.keys(disk.apps), ['com.apple.TextEdit']);
  assert.equal(disk.clipboard.granted, true);
  assert.deepEqual(Object.keys(disk).sort(), ['allApps', 'apps', 'browserProfile', 'clipboard', 'disableBrowserTools', 'foreground', 'screenScope', 'version']);
  const bak = readFileSync(join(CU_DIR, 'grants.v1.bak.json'));
  assert.equal(Buffer.compare(bak, original), 0, '备份应与原 v1 逐字节一致');
  assert.equal(fileMode(join(CU_DIR, 'grants.v1.bak.json')), 0o600);
  const keep = readFileSync(join(CU_DIR, 'grants.v1.bak.json'));
  await ctl.updateGrants({ clipboard: false }, { credential: '' });
  assert.equal(Buffer.compare(readFileSync(join(CU_DIR, 'grants.v1.bak.json')), keep), 0, '已存在不覆盖');
});

await check('G8', '授权变化等重启完成再返回;reason 取 grant/foreground-on;无变化不写不重启;100ms 窗口并发合并一次', async () => {
  const mgr = makeManager({ runtimes: [{ sessionId: 's1' }], restartAll: async (o, m) => { m.startedAt = Date.now(); await sleep(30); return { ok: true, restarted: m.runtimes.length }; } });
  const { ctl } = makeCtl({ manager: mgr });
  const t0 = Date.now();
  await ctl.updateGrants({ clipboard: true }, { credential: TOKEN });
  assert.equal(mgr.restarts.length, 1);
  assert.deepEqual(mgr.restarts[0], { reason: 'grant' });
  assert.ok(Date.now() - t0 >= 100 + 25, '应等合并窗口 + 重启完成才返回');
  await ctl.updateGrants({ foreground: { granted: true, minutes: 5 } }, { credential: TOKEN });
  assert.deepEqual(mgr.restarts[1], { reason: 'foreground-on' });
  await ctl.updateGrants({ foreground: { granted: false } }, { credential: '' });
  assert.deepEqual(mgr.restarts[2], { reason: 'grant' });
  await ctl.updateGrants({ bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true }, { credential: TOKEN });
  assert.deepEqual(mgr.restarts[3], { reason: 'grant' });
  const n = mgr.restarts.length;
  const same = await ctl.updateGrants({ clipboard: true }, { credential: TOKEN });
  assert.equal(same.clipboard, true);
  assert.equal(mgr.restarts.length, n, '无实际变化不重启');
  const [r1, r2] = await Promise.all([
    ctl.updateGrants({ clipboard: false }, { credential: '' }),
    ctl.updateGrants({ screenScope: true }, { credential: TOKEN }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(mgr.restarts.length, n + 1, '100ms 窗口内两次触发合并为一次');
  assert.equal(mgr.restarts[n].reason, 'grant');
  const disk = readJsonSafe(join(CU_DIR, 'grants.json'));
  assert.equal(disk.clipboard.granted, false);
  assert.equal(disk.screenScope.granted, true);
});

await check('G9', '前台到期定时器:按剩余时长设;重新开启替换;提前触发重排;到点写回关闭并重启(foreground-expire)', async () => {
  const mgr = makeManager({ runtimes: [{ sessionId: 's1' }] });
  const { ctl, st, timers } = makeCtl({ manager: mgr });
  st.clock = Date.parse('2026-12-19T12:00:00.000Z');
  await ctl.updateGrants({ foreground: { granted: true, minutes: 5 } }, { credential: TOKEN });
  assert.equal(timers.active().length, 1);
  assert.equal(timers.active()[0].ms, 300_000);
  const first = [...timers.map.entries()][0][0];
  // 重新开启(10 分钟)应替换旧定时器
  await ctl.updateGrants({ foreground: { granted: true, minutes: 10 } }, { credential: TOKEN });
  assert.equal(timers.map.get(first).cleared, true, '旧定时器应被清除');
  assert.equal(timers.active().length, 1);
  assert.equal(timers.active()[0].ms, 600_000);
  // 提前触发(还剩 1 分钟):仍在有效期内 → 不写盘不重启,重排剩余 60s
  const before = mgr.restarts.length;
  st.clock = Date.parse('2026-12-19T12:09:00.000Z');
  timers.fireAll();
  assert.equal(readJsonSafe(join(CU_DIR, 'grants.json')).foreground.granted, true);
  assert.equal(timers.active().length, 1);
  assert.equal(timers.active()[0].ms, 60_000);
  assert.equal(mgr.restarts.length, before);
  // 到点:备份原文件、写回关闭态、入队重启(foreground-expire)
  st.clock = Date.parse('2026-12-19T12:10:00.000Z');
  timers.fireAll();
  const disk = readJsonSafe(join(CU_DIR, 'grants.json'));
  assert.deepEqual(disk.foreground, { granted: false, grantedAt: null, expiresAt: null });
  assert.ok(existsSync(join(CU_DIR, 'grants.bak.json')), '到期写回前应备份');
  await sleep(170);
  assert.equal(mgr.restarts.length, before + 1);
  assert.deepEqual(mgr.restarts[before], { reason: 'foreground-expire' });
  assert.deepEqual((await ctl.getGrants()).foreground, { granted: false, expiresAt: null });
  // 关闭前台应清掉定时器
  await ctl.updateGrants({ foreground: { granted: true, minutes: 5 } }, { credential: TOKEN });
  assert.equal(timers.active().length, 1);
  await ctl.updateGrants({ foreground: { granted: false } }, { credential: '' });
  assert.equal(timers.active().length, 0);
  assert.equal(readJsonSafe(join(CU_DIR, 'grants.json')).foreground.granted, false);
});

await check('G9b', '改剪贴板/应用保留有效前台;显式关闭才关;已过期不复活', async () => {
  const mgr = makeManager({ runtimes: [{ sessionId: 's1' }] });
  const { ctl, st, timers } = makeCtl({ manager: mgr });
  st.clock = Date.parse('2026-12-19T12:00:00.000Z');
  await ctl.updateGrants({ foreground: { granted: true, minutes: 10 } }, { credential: TOKEN });
  const onDisk1 = readJsonSafe(join(CU_DIR, 'grants.json')).foreground;
  assert.deepEqual(onDisk1, {
    granted: true, grantedAt: '2026-12-19T12:00:00.000Z', expiresAt: '2026-12-19T12:10:00.000Z',
  });
  const n = mgr.restarts.length;
  const r1 = await ctl.updateGrants({ clipboard: true }, { credential: TOKEN });
  assert.deepEqual(r1.foreground, { granted: true, expiresAt: '2026-12-19T12:10:00.000Z' });
  assert.deepEqual(readJsonSafe(join(CU_DIR, 'grants.json')).foreground, onDisk1, '改剪贴板不丢 grantedAt/expiresAt');
  assert.deepEqual(mgr.restarts[n], { reason: 'grant' }, '仅因剪贴板变化重启,不是前台变化');
  await ctl.updateGrants({ bundleId: 'com.example.Notes', name: 'Notes', granted: true }, { credential: TOKEN });
  assert.deepEqual(readJsonSafe(join(CU_DIR, 'grants.json')).foreground, onDisk1, '加应用不丢前台');
  assert.equal(timers.active().length, 1, '前台到期定时器仍有效');
  const beforeRestarts = mgr.restarts.length;
  await ctl.updateGrants({ clipboard: true }, { credential: TOKEN });
  assert.equal(mgr.restarts.length, beforeRestarts, '授权未变化不重启');
  await ctl.updateGrants({ foreground: { granted: false } }, { credential: '' });
  assert.deepEqual(readJsonSafe(join(CU_DIR, 'grants.json')).foreground, { granted: false, grantedAt: null, expiresAt: null });
  assert.equal(timers.active().length, 0);
  // 已过期(到期定时器尚未触发)时改剪贴板:按关闭归一,不复活
  await ctl.updateGrants({ foreground: { granted: true, minutes: 5 } }, { credential: TOKEN });
  st.clock = Date.parse('2026-12-19T12:16:00.000Z');
  await ctl.updateGrants({ clipboard: false }, { credential: '' });
  assert.deepEqual(readJsonSafe(join(CU_DIR, 'grants.json')).foreground, { granted: false, grantedAt: null, expiresAt: null });
  assert.deepEqual((await ctl.getGrants()).foreground, { granted: false, expiresAt: null });
});

await check('G10', '写授权文件失败 → 500 CU_WRITE_FAILED「写授权文件失败。」', async () => {
  mkdirSync(join(CU_DIR, 'grants.json'), { recursive: true });
  try {
    const { ctl } = makeCtl();
    await assert.rejects(() => ctl.updateGrants({ clipboard: true }, { credential: TOKEN }),
      (e) => e.status === 500 && e.code === 'CU_WRITE_FAILED' && e.error === '写授权文件失败。');
  } finally { rmSync(join(CU_DIR, 'grants.json'), { recursive: true, force: true }); }
});

// ── 6. apps / app-info ────────────────────────────────────────────────────
await check('A1', 'GET /apps:去重、排序、按当前授权标 granted(底层换 cu-apps 扫描)', async () => {
  const listApps = () => [
    { id: 'com.b.TextEdit', name: 'TextEdit' },
    { id: 'com.a.Calc', name: 'Calc' },
    { id: 'com.b.TextEdit', name: 'dup' },
  ];
  seedV2({ apps: { 'com.a.Calc': { name: 'Calc', grantedAt: ISO } } });
  const { ctl } = makeCtl({ listApps });
  const r = await ctl.listApps();
  assert.equal(r.ok, true);
  assert.deepEqual(r.apps, [
    { bundleId: 'com.a.Calc', name: 'Calc', granted: true },
    { bundleId: 'com.b.TextEdit', name: 'TextEdit', granted: false },
  ]);
});

await check('A2', 'GET /app-info:已安装返回 name/path;未安装 installed:false name/path 为 null', async () => {
  const listApps = () => [{ id: 'com.apple.TextEdit', name: 'TextEdit', path: '/System/Applications/TextEdit.app' }];
  const { ctl } = makeCtl({ listApps });
  assert.deepEqual(await ctl.appInfo('com.apple.TextEdit'), {
    ok: true, bundleId: 'com.apple.TextEdit', installed: true, name: 'TextEdit', path: '/System/Applications/TextEdit.app',
  });
  assert.deepEqual(await ctl.appInfo('com.example.Nope'), {
    ok: true, bundleId: 'com.example.Nope', installed: false, name: null, path: null,
  });
});

await check('A3', 'Windows app-info:拒 UNC/设备/../相对/控制符且解析前不触发文件系统;合法盘符路径走 resolveWindowsApp(真实路径、显示名)', async () => {
  const GOOD = 'C:\\Program Files\\Demo\\demo.exe';
  const calls = [];
  const winOver = {
    platform: 'win32',
    fileExists: (p) => { calls.push(['exists', p]); return p === GOOD; },
    realpath: (p) => {
      calls.push(['realpath', p]);
      if (p === GOOD) return `\\\\?\\${GOOD}`;
      throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    },
  };
  const { ctl } = makeCtl(winOver);
  for (const bad of [
    '\\\\attacker\\share\\x',
    '\\\\?\\C:\\Windows\\cmd.exe',
    '\\\\.\\C:\\x\\a.exe',
    'C:\\x\\..\\..\\cmd.exe',
    'relative\\x.exe',
    `C:\\x\\a${String.fromCharCode(0)}.exe`,
    '',
  ]) {
    calls.length = 0;
    const r = await ctl.appInfo(bad);
    assert.deepEqual(r, { ok: true, bundleId: bad, installed: false, name: null, path: null }, `${JSON.stringify(bad)} 应判未安装`);
    assert.deepEqual(calls, [], `${JSON.stringify(bad)} 不得触发任何文件系统访问(防 UNC 触发 SMB)`);
  }
  // 合法盘符但不存在:fileExists 注入返回 false → 不调用 realpath,判未安装
  calls.length = 0;
  const missing = await ctl.appInfo('C:\\Program Files\\Demo\\missing.exe');
  assert.deepEqual(missing, { ok: true, bundleId: 'C:\\Program Files\\Demo\\missing.exe', installed: false, name: null, path: null });
  assert.deepEqual(calls.map((c) => c[0]), ['exists'], '不存在时不再调用 realpath');
  // 合法存在(正斜杠输入按词法规范化为反斜杠路径,realpath 去 \\?\ 前缀)
  calls.length = 0;
  const ok = await ctl.appInfo('C:/Program Files/Demo/demo.exe');
  assert.deepEqual(ok, { ok: true, bundleId: 'C:/Program Files/Demo/demo.exe', installed: true, name: 'demo', path: GOOD });
});

await check('A4', 'Windows grants 写入:拒 UNC/设备/../不存在(400 CU_INVALID_ARGUMENT 不写盘、解析前不碰文件系统);合法盘符按解析后 id/name 写入', async () => {
  const GOOD = 'C:\\Program Files\\Demo\\demo.exe';
  const seen = [];
  const winOver = {
    platform: 'win32',
    fileExists: (p) => { seen.push(p); return p === GOOD; },
    realpath: (p) => p,
  };
  const { ctl } = makeCtl(winOver);
  for (const bad of [
    '\\\\attacker\\share\\x.exe',
    '\\\\?\\C:\\Windows\\cmd.exe',
    '\\\\.\\C:\\x\\a.exe',
    'C:\\x\\..\\cmd.exe',
    'relative.exe',
    `C:\\x\\a${String.fromCharCode(0)}.exe`,
  ]) {
    seen.length = 0;
    await assert.rejects(() => ctl.updateGrants({ bundleId: bad, granted: true }, { credential: TOKEN }),
      (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT', `${JSON.stringify(bad)} 应参数错误`);
    assert.deepEqual(seen, [], `${JSON.stringify(bad)} 解析前不得调用文件系统`);
  }
  seen.length = 0;
  await assert.rejects(() => ctl.updateGrants({ bundleId: 'C:\\Nope\\missing.exe', granted: true }, { credential: TOKEN }),
    (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT', '不存在的盘符路径应参数错误');
  assert.equal(seen.length, 1, '仅对语法合法的盘符路径做一次存在性检查');
  assert.equal(existsSync(join(CU_DIR, 'grants.json')), false, '校验失败不写盘');

  const r = await ctl.updateGrants({ bundleId: 'C:/Program Files/Demo/demo.exe', granted: true }, { credential: TOKEN });
  assert.equal(r.ok, true);
  const disk = readJsonSafe(join(CU_DIR, 'grants.json'));
  assert.deepEqual(Object.keys(disk.apps), [GOOD], '授权使用解析后的规范 id');
  assert.equal(disk.apps[GOOD].name, 'demo', '未传 name 时使用解析后的显示名');
  // 更新授权同样重新解析;显式传入的展示名保留
  const r2 = await ctl.updateGrants({ bundleId: GOOD, name: 'Demo 应用', granted: true }, { credential: TOKEN });
  assert.equal(r2.ok, true);
  const disk2 = readJsonSafe(join(CU_DIR, 'grants.json'));
  assert.equal(disk2.apps[GOOD].name, 'Demo 应用');
  // 撤销不需解析存在性:文件已不在也能按规范 id 撤掉既有授权
  const { ctl: ctlGone } = makeCtl({ platform: 'win32', fileExists: () => false, realpath: () => { throw new Error('gone'); } });
  await ctlGone.updateGrants({ bundleId: GOOD, granted: false }, { credential: '' });
  const disk3 = readJsonSafe(join(CU_DIR, 'grants.json'));
  assert.deepEqual(Object.keys(disk3.apps), []);
});

await check('A5', '授权名称展示清洗(建议 7):bidi/零宽/换行与制表符被剔除、空白折叠、仍截断 200 码点、正常名称不变;isCuaRuntimePath 移入 cu-common 后可判定运行目录', () => {
  const ISO = '2026-01-01T00:00:00.000Z';
  const RLO = String.fromCharCode(0x202e);
  const PDF = String.fromCharCode(0x202c);
  const ZWSP = String.fromCharCode(0x200b);
  const LS = String.fromCharCode(0x2028);
  const raw = {
    version: 2,
    apps: {
      'com.example.Clean': { name: 'Normal App', grantedAt: ISO },
      'com.example.Sneaky': { name: `读取${RLO}合法${PDF}内容${ZWSP}\n第二行\t末尾${LS}`, grantedAt: ISO },
      'com.example.Long': { name: 'x'.repeat(300), grantedAt: ISO },
      'com.example.NonString': { name: 12345, grantedAt: ISO },
    },
  };
  writeFileSync(join(CU_DIR, 'grants.json'), JSON.stringify(raw));
  const g = grantsMod.readGrants({ now: Date.parse(ISO), platformName: 'darwin' });
  assert.equal(g.apps['com.example.Clean'].name, 'Normal App', '正常名称不变');
  const sneaky = g.apps['com.example.Sneaky'].name;
  assert.equal(sneaky, '读取合法内容 第二行 末尾', `清洗后名称: ${JSON.stringify(sneaky)}`);
  for (const bad of [RLO, PDF, ZWSP, LS, '\n', '\t']) assert.equal(sneaky.includes(bad), false, `不得含 ${bad.charCodeAt(0).toString(16)}`);
  assert.equal(Array.from(g.apps['com.example.Long'].name).length, 200, '超长仍截断到 200 码点');
  assert.equal(g.apps['com.example.Long'].name.endsWith('…'), false, '不追加省略号');
  assert.equal(g.apps['com.example.NonString'].name, 'com.example.NonString', '非字符串名称回退到 id');

  const plain = join(HOME, 'plain-a5.txt');
  writeFileSync(plain, 'plain');
  assert.equal(commonMod.isCuaRuntimePath(join(CU_DIR, 'grants.json')), true);
  assert.equal(commonMod.isCuaRuntimePath(CU_DIR), true);
  assert.equal(commonMod.isCuaRuntimePath(join(CU_DIR, 's', 'not-exist-yet.sock')), true, '尚不存在的后代路径按存在的祖先目录判定');
  assert.equal(commonMod.isCuaRuntimePath(join(HOME, 'no-such-dir', 'file.txt')), false, '普通家目录下不存在的路径不误判');
  assert.equal(commonMod.isCuaRuntimePath(plain), false);
  assert.equal(commonMod.isCuaRuntimePath(''), false);
  assert.equal(typeof commonMod.cuaRuntimeCandidates, 'function');
  assert.ok(commonMod.cuaRuntimeCandidates().includes(CU_DIR));
});

await check('A6', 'file/open、file/revert 与 restore-file 命中电脑操控运行目录按 403 拒绝(建议 6)', async () => {
  const express = (await import('express')).default;
  const fcMod = await import('../../server/routes/file-changes.js');
  const frMod = await import('../../server/routes/file-rewind.js');
  const target = join(CU_DIR, 'grants.json');
  writeFileSync(target, '{"version":2,"apps":{}}');
  const app = express();
  app.use(express.json());
  app.use('/api', fcMod.default);
  app.use('/api', frMod.default);
  const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, body: json, text };
  };
  const projectHash = `r250-a6-${process.pid}`;
  const sid = '11111111-1111-4111-8111-111111111111';
  const msgUuid = 'msg-11111111';
  const projDir = join(HOME, '.claude', 'projects', projectHash);
  mkdirSync(projDir, { recursive: true });
  try {
    for (const p of ['/api/file/open', '/api/file/revert']) {
      const r = await post(p, { file: target });
      assert.equal(r.status, 403, `${p} 应 403: ${r.text.slice(0, 160)}`);
      assert.deepEqual(r.body, { error: '该路径属于电脑操控运行目录,不提供访问' });
    }
    // restore-file:会话记录登记的待恢复文件落在电脑操控运行目录 → 403 FILE_RESTORE_REJECTED
    writeFileSync(join(projDir, `${sid}.jsonl`), [
      JSON.stringify({ type: 'user', uuid: msgUuid, cwd: HOME, message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'file-history-snapshot', snapshot: { messageId: msgUuid, trackedFileBackups: { 'grants.json': { backupFileName: null, version: 1, realParentDir: CU_DIR } } } }),
    ].join('\n') + '\n');
    const r = await post(`/api/sessions/${sid}/restore-file`, { projectHash, messageUuid: msgUuid, file: target });
    assert.equal(r.status, 403, `restore-file 应 403: ${r.text.slice(0, 160)}`);
    assert.deepEqual(r.body, { ok: false, code: 'FILE_RESTORE_REJECTED', error: '该路径属于电脑操控运行目录,不提供访问' });
  } finally {
    try { srv.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise((resolve) => { try { srv.close(() => resolve()); } catch { resolve(); } });
    try { rmSync(projDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ── 7. 启动引导 ───────────────────────────────────────────────────────────
await check('B1', 'start:取锁、清陈旧残留(持锁时)、注册退出任务(stopAll+releaseLock)、backendStartedAt 与锁对齐、幂等', async () => {
  const tasks = [];
  const reg = (name, fn, opts) => tasks.push({ name, fn, opts });
  const { ctl, manager } = makeCtl({ registerShutdownTask: reg, probe: PROBE_OK });
  const r = await ctl.start();
  assert.equal(r.started, true);
  assert.equal(manager.acquireCalls, 1);
  assert.equal(manager.cleaned, 1);
  assert.equal(manager.backendStartedAt, manager.lock.startedAt);
  assert.equal(manager.restarts.length, 0, '启动不触发重启');
  const rel = tasks.find((t) => t.opts && t.opts.phase === 'release');
  const kill = tasks.find((t) => t.opts && t.opts.phase === 'kill');
  assert.ok(rel, '应有 release 退出任务');
  assert.ok(kill, '应有 kill 退出任务');
  await rel.fn();
  assert.equal(manager.stopped, 1);
  assert.equal(manager.released, 1);
  await kill.fn();
  assert.equal(manager.released, 2);
  await ctl.start();
  assert.equal(manager.acquireCalls, 1, 'start 幂等');
  assert.equal(tasks.length, 2, '退出任务只登记一次');
});

await check('B2', 'start 被另一个存活后端占锁:保持锁定态、不清理残留;status 为 CU_RUNTIME_LOCKED', async () => {
  const mgr = makeManager();
  mgr.acquireLock = async () => { mgr.acquireCalls += 1; throw runtimeMod.runtimeLockedError(LOCK); };
  mgr.lockStatusVal = { held: false, lockedByOther: { ...LOCK } };
  mgr.runtimes = [{ sessionId: 's', pid: 1, socket: 'x', startedAt: 't', restarts: 0 }];
  const { ctl } = makeCtl({ manager: mgr });
  const r = await ctl.start();
  assert.equal(r.lockedByOther, true);
  assert.equal(mgr.acquireCalls, 1);
  assert.equal(mgr.cleaned, undefined, '被占时不清理残留运行时');
  const st = await ctl.status();
  assert.equal(st.reason, 'CU_RUNTIME_LOCKED');
  assert.deepEqual(st.runtimeLock, LOCK);
  assert.deepEqual(st.runtimes, []);
});

await check('B3', 'start 前台到期恢复:未到期保留原 expiresAt 并设剩余定时器(不延长);已到期/非法写回关闭并备份', async () => {
  const future = '2026-12-19T12:02:00.000Z';
  seedV2({ foreground: { granted: true, grantedAt: ISO, expiresAt: future } });
  {
    const { ctl, st, timers, manager } = makeCtl();
    await ctl.start();
    assert.equal(timers.active().length, 1);
    assert.equal(timers.active()[0].ms, 120_000);
    const disk = readJsonSafe(join(CU_DIR, 'grants.json'));
    assert.equal(disk.foreground.expiresAt, future, '不延长');
    assert.equal(disk.foreground.granted, true);
    assert.equal(manager.restarts.length, 0);
    ctl.clearForegroundTimer();
  }
  resetFiles();
  seedV2({ foreground: { granted: true, grantedAt: ISO, expiresAt: '2026-12-19T11:59:00.000Z' } });
  {
    const { ctl, timers } = makeCtl();
    await ctl.start();
    assert.equal(timers.active().length, 0);
    const disk = readJsonSafe(join(CU_DIR, 'grants.json'));
    assert.deepEqual(disk.foreground, { granted: false, grantedAt: null, expiresAt: null });
    assert.ok(existsSync(join(CU_DIR, 'grants.bak.json')), '写回关闭前应备份');
    const bak = readJsonSafe(join(CU_DIR, 'grants.bak.json'));
    assert.equal(bak.foreground.granted, true);
    assert.equal(bak.foreground.expiresAt, '2026-12-19T11:59:00.000Z');
  }
  resetFiles();
  seedV2({ foreground: { granted: true, grantedAt: ISO, expiresAt: 'not-a-date' } });
  {
    const { ctl, timers } = makeCtl();
    await ctl.start();
    assert.equal(timers.active().length, 0);
    assert.deepEqual(readJsonSafe(join(CU_DIR, 'grants.json')).foreground, { granted: false, grantedAt: null, expiresAt: null });
  }
});

// ── 8. HTTP 路由集成(注入控制层单例,经 express 真正收发)─────────────────
await check('H1', 'HTTP:错误形状 {ok:false,code,error}、状态码、凭证头、params 校验', async () => {
  const express = (await import('express')).default;
  const mgr = makeManager();
  const { ctl } = makeCtl({ manager: mgr, probe: PROBE_OK, listApps: () => [{ id: 'com.apple.TextEdit', name: 'TextEdit', path: '/System/Applications/TextEdit.app' }] });
  controlMod.setComputerUseControlForTests(ctl);
  const app = express();
  app.use(express.json());
  app.use('/api', routerMod.default);
  const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: r.status, body: json, text };
  };
  try {
    const st = await call('GET', '/api/computer-use/status');
    assert.equal(st.status, 200);
    assert.equal(st.body.enabled, false);
    assert.equal(Object.prototype.hasOwnProperty.call(st.body, 'helperPath'), false);

    const bad = await call('POST', '/api/computer-use/enable', { enabled: 'yes' });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body, { ok: false, code: 'CU_INVALID_ARGUMENT', error: 'enabled 必须是布尔值。' });

    const noCred = await call('POST', '/api/computer-use/grants', { clipboard: true });
    assert.equal(noCred.status, 403);
    assert.deepEqual(noCred.body, { ok: false, code: 'CU_GRANT_FORBIDDEN', error: commonMod.GRANT_FORBIDDEN_MESSAGE });

    const ok = await call('POST', '/api/computer-use/grants', { clipboard: true }, { 'x-cgui-grant-token': TOKEN });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.clipboard, true);

    const badMin = await call('POST', '/api/computer-use/grants', { foreground: { granted: true, minutes: 4 } }, { 'x-cgui-grant-token': TOKEN });
    assert.equal(badMin.status, 400);
    assert.equal(badMin.body.code, 'CU_INVALID_ARGUMENT');
    assert.equal(badMin.body.error, 'minutes 必须是 5 到 240 之间的整数。');

    const forbidden = await call('POST', '/api/computer-use/grants', { bundleId: 'com.apple.Terminal', name: 'Terminal', granted: true }, { 'x-cgui-grant-token': TOKEN });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.code, 'CU_APP_FORBIDDEN');

    const apps = await call('GET', '/api/computer-use/apps');
    assert.equal(apps.status, 200);
    assert.deepEqual(apps.body, { ok: true, apps: [{ bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: false }] });

    const aiBad = await call('GET', '/api/computer-use/app-info');
    assert.equal(aiBad.status, 400);
    assert.deepEqual(aiBad.body, { ok: false, code: 'CU_INVALID_ARGUMENT', error: 'bundleId 必须是非空字符串。' });
    const ai = await call('GET', '/api/computer-use/app-info?bundleId=com.apple.TextEdit');
    assert.equal(ai.status, 200);
    assert.equal(ai.body.installed, true);
    assert.equal(ai.body.path, '/System/Applications/TextEdit.app');

    const state = await call('GET', '/api/computer-use/state');
    assert.deepEqual(state.body, { ok: true, enabled: false, thirdPartyLoad: true });

    const rt = await call('GET', '/api/computer-use/runtime');
    assert.deepEqual(rt.body, { runtimes: [] });

    const doc = await call('POST', '/api/computer-use/doctor');
    assert.equal(doc.status, 200);
    assert.equal(doc.body.ok, true);
    assert.ok(doc.body.checks && doc.body.checks.driver);

    const ra = await call('POST', '/api/computer-use/runtime/restart-all');
    assert.deepEqual(ra.body, { ok: true, restarted: 0 });
    assert.deepEqual(mgr.restarts[mgr.restarts.length - 1], { reason: 'recheck', force: true });

    const prep = await call('POST', '/api/computer-use/prepare');
    assert.notEqual(prep.status, 200, '/prepare 应已删除');
  } finally {
    try { srv.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise((resolve) => { try { srv.close(() => resolve()); } catch { resolve(); } });
    controlMod.setComputerUseControlForTests(null);
  }
});

await check('P1', 'Windows pickApp:拒非 .exe / 目录 / 空目标 .lnk / 禁止应用;单飞 409;脚本零双引号;审计日志含完整字段', async () => {
  let seenScript = '';
  const mkWinPickCtl = (stdoutValue, { isFile = true, delayMs = 0 } = {}) => controlMod.createComputerUseControl({
    platform: 'win32',
    fileExists: () => true,
    realpath: (p) => p,
    statSync: () => ({ isFile: () => isFile }),
    execFile: async (_file, args) => {
      seenScript = args[args.length - 1];
      if (delayMs > 0) await sleep(delayMs);
      return { stdout: stdoutValue, stderr: '' };
    },
  });

  // 合法 .exe 普通文件
  const okRes = await mkWinPickCtl('C:\\Apps\\Demo\\demo.exe\r\n').pickApp();
  assert.deepEqual(okRes, { ok: true, cancelled: false, bundleId: 'C:\\Apps\\Demo\\demo.exe', name: 'demo', path: 'C:\\Apps\\Demo\\demo.exe' });
  assert.ok(!seenScript.includes('"'), 'pickApp PS 脚本不得含双引号');
  assert.ok(seenScript.includes('ReleaseComObject($sc)') && seenScript.includes('ReleaseComObject($sh)'), 'pickApp COM 对象须在 finally 释放');

  // 非 .exe (.txt / .lnk) 拒绝
  for (const bad of ['C:\\Apps\\readme.txt', 'C:\\Apps\\shortcut.lnk', '__CCGUI_PICK_INVALID_LNK__']) {
    await assert.rejects(() => mkWinPickCtl(bad).pickApp(), (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT', `应拒 ${bad}`);
  }
  // 指向目录 (即使叫 foo.exe) 拒绝
  await assert.rejects(() => mkWinPickCtl('C:\\Apps\\dir.exe', { isFile: false }).pickApp(),
    (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT', '目录必须拒绝');
  // 禁止名单拒绝
  await assert.rejects(() => mkWinPickCtl('C:\\Windows\\System32\\cmd.exe').pickApp(),
    (e) => e.status === 403 && e.code === 'CU_APP_FORBIDDEN');
  // 单飞并发保护 → 409 CU_PICKER_BUSY
  const busyCtl = mkWinPickCtl('C:\\Apps\\Demo\\demo.exe', { delayMs: 80 });
  const p1 = busyCtl.pickApp();
  await assert.rejects(() => busyCtl.pickApp(), (e) => e.status === 409 && e.code === 'CU_PICKER_BUSY');
  await p1;

  // 审计日志包含 allApps / appsCount / clipboard / browserProfile
  const beforeLen = auditWarns.length;
  const { ctl } = makeCtl();
  await ctl.updateGrants({ allApps: true, clipboard: true, browserProfile: true, apps: [{ bundleId: 'com.apple.TextEdit', name: 'TextEdit' }] }, { credential: TOKEN });
  const lastLog = auditWarns.slice(beforeLen).find((l) => l.includes('[cu-grants]')) || '';
  for (const field of ['allApps=%s', 'appsCount=%s', 'clipboard=%s', 'browserProfile=%s', 'grant ok yes - true 1 - true true -']) {
    assert.ok(lastLog.includes(field), `审计日志缺少 ${field}: ${lastLog}`);
  }
});

console.log(`\ncheck-r250-cu-panel-api: ${passed} passed, ${failed} failed (audit log lines: ${auditWarns.length})`);
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(failed ? 1 : 0);
