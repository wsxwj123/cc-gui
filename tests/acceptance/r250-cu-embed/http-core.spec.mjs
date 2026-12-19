// r250 HTTP 接口与落盘:status/doctor、驱动异常、单实例锁、授权接口、v1 迁移、前台到期恢复、卸载收尾。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnBackend, http, waitFor, sleep, readJson, readText, FAKE_DRIVER, MAIN_BASE, manifest, exists, uniq, parseMcpFromArgv, startSession, startAccessServer } from './helpers/backend.mjs';
import os from 'node:os';
import { seedWorkspace, cuRuntimeDir, homeDir } from './helpers/fixtures.mjs';
import { pretrustWorkspace } from '../pretrust.mjs';
import { api, resetMain, expectError, expectFileMode } from './helpers/common.mjs';

let portSeq = 7843;
const nextPort = () => { portSeq += 1; return portSeq; };
const DELETED = ['helperPath', 'mcpPath', 'nodePath', 'registered', 'registeredNodeMissing', 'inputMode', 'uiaReady', 'capabilities', 'lockscreen'];
const unused = ['/tmp/never-1', '/tmp/never-2'];

test('H01 /status 字段完整、已删字段不存在;POST /doctor 检查项形状', async () => {
  await resetMain();
  const st = await api('GET', '/computer-use/status');
  expect(st.status).toBe(200);
  const b = st.body;
  expect(b.platform).toBe('darwin');
  expect(b.supported).toBe(true);
  expect(b.enabled).toBe(false);
  expect(b.reason).toBeNull();
  expect(b.runtimeLock).toBeNull();
  expect(typeof b.appIdKind).toBe('string');
  expect(b.runtimeDir).toContain('.claude-gui/cu-runtime');
  expect(typeof b.grantsPath).toBe('string');
  expect(b.grantsPath.endsWith('grants.json')).toBe(true);
  expect(b.legacyRegistration).toBe(false);
  expect(b.driver).toEqual({ path: expect.any(String), source: 'override', version: '0.76.7', expectedVersion: expect.any(String), versionMismatch: expect.any(Boolean), invalidReason: null });
  expect(b.permissions && typeof b.permissions).toBe('object');
  expect(typeof b.permissions.accessibility).toBe('boolean');
  expect(typeof b.permissions.screenRecording).toBe('boolean');
  expect(b.permissions.hostApp && typeof b.permissions.hostApp).toBe('object');
  expect(typeof b.permissions.hostApp.bundleId).toBe('string');
  expect(typeof b.permissions.hostApp.executable).toBe('string');
  expect(typeof b.permissions.hostApp.name).toBe('string');
  expect(b.sessionZero).toBe(false);
  expect(Array.isArray(b.runtimes)).toBe(true);
  for (const k of DELETED) expect(Object.prototype.hasOwnProperty.call(b, k), `已删字段 ${k} 不应出现`).toBe(false);

  const doc = await api('POST', '/computer-use/doctor');
  expect(doc.status).toBe(200);
  expect(typeof doc.body.ok).toBe('boolean');
  expect(doc.body.hostApp && typeof doc.body.hostApp).toBe('object');
  for (const k of ['driver', 'runtime', 'accessibility', 'screenRecording', 'interactiveSession']) {
    const c = doc.body.checks && doc.body.checks[k];
    expect(c, `doctor.checks.${k} 应存在`).toBeTruthy();
    expect(c.ok === null || typeof c.ok === 'boolean', `checks.${k}.ok 应为布尔或 null`).toBe(true);
    expect(typeof c.detail).toBe('string');
  }
  if (doc.body.checks.accessibility.ok === false || doc.body.checks.screenRecording.ok === false) {
    expect(doc.body.ok).toBe(false);
    expect(doc.body.code).toBe('CU_PERMISSION_REQUIRED');
  }
});

test('H02 驱动解析异常(缺失/相对路径/执行失败/输出不可解析)与启用错误码;版本不符仅告警', async () => {
  const cases = [
    { label: 'missing', driver: null, reason: 'CU_DRIVER_MISSING', driverNull: true, enableStatus: 409, enableCode: 'CU_DRIVER_MISSING', enableText: '未找到电脑操控驱动（cua-driver）。' },
    { label: 'rel', driver: 'rel/cua-driver', reason: 'CU_DRIVER_INVALID', invalid: 'not_absolute', enableStatus: 409, enableCode: 'CU_DRIVER_INVALID', enableText: '电脑操控驱动无法使用：not_absolute' },
    { label: 'execfail', driver: FAKE_DRIVER, scenario: { versionMode: 'exec_failed' }, reason: 'CU_DRIVER_INVALID', invalid: 'exec_failed', enableStatus: 409, enableCode: 'CU_DRIVER_INVALID', enableText: '电脑操控驱动无法使用：exec_failed' },
    { label: 'unparsable', driver: FAKE_DRIVER, scenario: { versionMode: 'unparsable' }, reason: 'CU_DRIVER_INVALID', invalid: 'version_unparsable', enableStatus: 409, enableCode: 'CU_DRIVER_INVALID', enableText: '电脑操控驱动无法使用：version_unparsable' },
    { label: 'mismatch', driver: FAKE_DRIVER, scenario: { version: '0.73.7' }, reason: null, mismatch: true, enableStatus: 200 },
  ];
  for (const c of cases) {
    const inst = spawnBackend(`h02-${c.label}`, { port: nextPort(), driver: c.driver, scenario: c.scenario || {} });
    try {
      await inst.start();
      const st = await inst.http('GET', '/computer-use/status');
      expect(st.status).toBe(200);
      expect(st.body.reason, `${c.label} reason`).toBe(c.reason);
      if (c.driverNull) expect(st.body.driver).toBeNull();
      else if (c.invalid) {
        expect(st.body.driver.version, `${c.label} version 应为 null`).toBeNull();
        expect(st.body.driver.invalidReason).toBe(c.invalid);
      } else {
        expect(st.body.driver.version).toBe('0.73.7');
        expect(st.body.driver.versionMismatch).toBe(true);
        expect(st.body.driver.invalidReason).toBeNull();
      }
      if (c.enableStatus === 409) {
        const en = await inst.http('POST', '/computer-use/enable', { enabled: true });
        expectError(en, 409, c.enableCode, c.enableText);
      } else {
        const en = await inst.http('POST', '/computer-use/enable', { enabled: true });
        expect(en.status, '版本不符仍允许启用').toBe(200);
        expect(en.body).toEqual({ ok: true, enabled: true });
      }
    } finally { await inst.stop(); }
  }
  const bad = await api('POST', '/computer-use/enable', { enabled: 'yes' });
  expectError(bad, 400, 'CU_INVALID_ARGUMENT', 'enabled 必须是布尔值。');
});

test('H03 单实例锁:第二个后端状态为 CU_RUNTIME_LOCKED 且启用 409;锁主被强杀后陈旧锁可接管', async () => {
  const home = path.join(manifest().dataRoot, 'lock-home');
  fs.rmSync(home, { recursive: true, force: true });
  const a = spawnBackend('h03-a', { port: nextPort(), home });
  const b = spawnBackend('h03-b', { port: nextPort(), home });
  const c = spawnBackend('h03-c', { port: nextPort(), home });
  let cStarted = false;
  try {
    await a.start();
    const enA = await a.http('POST', '/computer-use/enable', { enabled: true });
    expect(enA.status).toBe(200);
    const lock = readJson(path.join(home, '.claude-gui', 'cu-runtime', 'lock'));
    expect(lock && typeof lock.pid === 'number' && typeof lock.port === 'number' && typeof lock.startedAt === 'string').toBe(true);
    const stA = await a.http('GET', '/computer-use/status');
    expect(stA.body.reason).toBeNull();
    expect(stA.body.runtimeLock).toBeNull();
    await b.start();
    const stB = await b.http('GET', '/computer-use/status');
    expect(stB.body.reason).toBe('CU_RUNTIME_LOCKED');
    expect(stB.body.runtimeLock).toEqual({ pid: lock.pid, port: lock.port, startedAt: lock.startedAt });
    expect(stB.body.runtimes).toEqual([]);
    const enB = await b.http('POST', '/computer-use/enable', { enabled: true });
    expectError(enB, 409, 'CU_RUNTIME_LOCKED', `电脑操控运行时被另一个 CC-GUI 实例（进程 ${lock.pid}）占用。`);
    b.child.kill('SIGKILL');
    await waitFor(async () => { try { process.kill(b.child.pid, 0); return false; } catch { return true; } }, 3000, 100);
    a.child.kill('SIGKILL');
    await waitFor(async () => { try { process.kill(a.child.pid, 0); return false; } catch { return true; } }, 3000, 100);
    await sleep(200);
    await c.start(); cStarted = true;
    const stC = await waitFor(async () => { const r = await c.http('GET', '/computer-use/status'); return r.body?.reason === null ? r.body : null; }, 6_000, 150);
    expect(stC, '锁主已死后新后端应接管陈旧锁').toBeTruthy();
    expect(stC.runtimeLock).toBeNull();
    const lock2 = readJson(path.join(home, '.claude-gui', 'cu-runtime', 'lock'));
    expect(lock2 && lock2.pid).not.toBe(lock.pid);
    expect((await c.http('POST', '/computer-use/enable', { enabled: true })).status).toBe(200);
  } finally {
    if (cStarted) await c.stop();
    await a.stop(); await b.stop();
  }
});

test('H04 POST /grants:扩权要凭证、前台整体开关与分钟校验、逐应用前台字段 400、落盘 v2 与权限', async () => {
  const inst = spawnBackend('h04', { port: nextPort() });
  try {
    await inst.start();
    expect((await inst.http('POST', '/computer-use/enable', { enabled: true })).status).toBe(200);
    const tok = await inst.token();
    expectError(await inst.http('POST', '/computer-use/grants', { clipboard: true }), 403, 'CU_GRANT_FORBIDDEN');
    expectError(await inst.http('POST', '/computer-use/grants', { browserProfile: true }), 403, 'CU_GRANT_FORBIDDEN');
    expectError(await inst.http('POST', '/computer-use/grants', { foreground: { granted: true } }), 403, 'CU_GRANT_FORBIDDEN');
    expectError(await inst.http('POST', '/computer-use/grants', { screenScope: true }), 403, 'CU_GRANT_FORBIDDEN');
    for (const body of [{ clipboard: true }, { browserProfile: true }, { screenScope: true }]) {
      const r = await inst.http('POST', '/computer-use/grants', body, { token: tok });
      expect(r.status, `${JSON.stringify(body)} 应 200`).toBe(200);
      expect(r.body?.ok).toBe(true);
    }
    for (const minutes of [4, 241, 7.5, '30']) {
      expectError(await inst.http('POST', '/computer-use/grants', { foreground: { granted: true, minutes } }, { token: tok }), 400, 'CU_INVALID_ARGUMENT', 'minutes 必须是 5 到 240 之间的整数。');
    }
    expectError(await inst.http('POST', '/computer-use/grants', { bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true, foreground: { granted: true } }, { token: tok }), 400, 'CU_INVALID_ARGUMENT', '前台操控已改为整体开关，请使用 foreground 字段。');
    const t0 = Date.now();
    const fg = await inst.http('POST', '/computer-use/grants', { foreground: { granted: true, minutes: 5 } }, { token: tok });
    expect(fg.status).toBe(200);
    expect(fg.body.foreground.granted).toBe(true);
    const exp = Date.parse(fg.body.foreground.expiresAt);
    expect(exp >= t0 + 4.5 * 60_000 && exp <= Date.now() + 5.5 * 60_000, 'expiresAt 应在 5 分钟后').toBe(true);
    const g = await inst.http('GET', '/computer-use/grants');
    expect(g.body).toMatchObject({ screenScope: true, clipboard: true, browserProfile: true, foreground: { granted: true, expiresAt: fg.body.foreground.expiresAt } });
    const off = await inst.http('POST', '/computer-use/grants', { foreground: { granted: false } });
    expect(off.status).toBe(200);
    expect(off.body.foreground).toEqual({ granted: false, expiresAt: null });
    expectError(await inst.http('POST', '/computer-use/grants', { bundleId: 'com.apple.Terminal', name: 'Terminal', granted: true }, { token: tok }), 403, 'CU_APP_FORBIDDEN');
    expectError(await inst.http('POST', '/computer-use/grants', { bundleId: 'com.claudegui.desktop', name: 'CC-GUI', granted: true }, { token: tok }), 403, 'CU_APP_FORBIDDEN');
    const gf = path.join(inst.runtimeDir, 'grants.json');
    expectFileMode(gf, 0o600);
    expect(fs.statSync(inst.runtimeDir).mode & 0o777).toBe(0o700);
    const disk = readJson(gf);
    expect(disk.version).toBe(2);
    expect(Object.keys(disk).sort()).toEqual(['apps', 'browserProfile', 'clipboard', 'foreground', 'screenScope', 'version']);
    expect(disk.clipboard.granted).toBe(true);
    expect(disk.browserProfile.granted).toBe(true);
    expect(disk.screenScope.granted).toBe(true);
    expect(disk.foreground.granted).toBe(false);
    const state = readJson(path.join(inst.runtimeDir, 'state.json'));
    expect(state).toMatchObject({ enabled: true, thirdPartyLoad: true, migratedFrom: null });
    expectFileMode(path.join(inst.runtimeDir, 'state.json'), 0o600);
  } finally { await inst.stop(); }
});

test('H05 grants.json v1 迁移:读不写盘、写回前备份 v1.bak、禁止项剔除、旧前台丢弃', async () => {
  const home = path.join(manifest().dataRoot, `h05-home-${uniq()}`);
  const dir = path.join(home, '.claude-gui', 'cu-runtime');
  fs.mkdirSync(dir, { recursive: true });
  const iso = '2026-12-01T00:00:00.000Z';
  const v1 = { version: 1, screenScope: { granted: true, grantedAt: iso }, apps: { 'com.apple.TextEdit': { name: 'TextEdit', grantedAt: iso, foreground: true }, 'com.apple.Terminal': { name: 'Terminal', grantedAt: iso }, 'com.claudegui.desktop': { name: 'CC-GUI', grantedAt: iso } } };
  fs.writeFileSync(path.join(dir, 'grants.json'), JSON.stringify(v1, null, 2));
  const original = fs.readFileSync(path.join(dir, 'grants.json'));
  const inst = spawnBackend('h05', { port: nextPort(), home });
  try {
    await inst.start();
    expect((await inst.http('POST', '/computer-use/enable', { enabled: true })).status).toBe(200);
    const tok = await inst.token();
    const g = await inst.http('GET', '/computer-use/grants');
    expect(g.status).toBe(200);
    expect(g.body.screenScope).toBe(true);
    expect(g.body.clipboard).toBe(false);
    expect(g.body.browserProfile).toBe(false);
    expect(g.body.foreground).toEqual({ granted: false, expiresAt: null });
    expect(g.body.apps.map((a) => a.bundleId)).toEqual(['com.apple.TextEdit']);
    expect(g.body.apps[0]).toMatchObject({ bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true, grantedAt: iso });
    expect(Buffer.compare(fs.readFileSync(path.join(dir, 'grants.json')), original), '仅读取不得改写 v1 文件').toBe(0);
    const w = await inst.http('POST', '/computer-use/grants', { clipboard: true }, { token: tok });
    expect(w.status).toBe(200);
    const disk = readJson(path.join(dir, 'grants.json'));
    expect(disk.version).toBe(2);
    expect(Object.keys(disk.apps)).toEqual(['com.apple.TextEdit']);
    expect(disk.clipboard.granted).toBe(true);
    expect(Buffer.compare(fs.readFileSync(path.join(dir, 'grants.v1.bak.json')), original), '备份应与原 v1 逐字节一致').toBe(0);
  } finally { await inst.stop(); }
});

test('H06 前台授权按 expiresAt 恢复(不延长);到期/无法解析视为关闭并写回关闭态', async () => {
  const home = path.join(manifest().dataRoot, `h06-home-${uniq()}`);
  const dir = path.join(home, '.claude-gui', 'cu-runtime');
  fs.mkdirSync(dir, { recursive: true });
  const future = new Date(Date.now() + 3 * 60_000).toISOString();
  const base = { version: 2, screenScope: { granted: false, grantedAt: null }, clipboard: { granted: false, grantedAt: null }, browserProfile: { granted: false, grantedAt: null }, apps: {} };
  const seed = (expiresAt) => fs.writeFileSync(path.join(dir, 'grants.json'), JSON.stringify({ ...base, foreground: { granted: true, grantedAt: new Date().toISOString(), expiresAt } }, null, 2));
  seed(future);
  const a = spawnBackend('h06-a', { port: nextPort(), home });
  const b = spawnBackend('h06-b', { port: nextPort(), home });
  const c = spawnBackend('h06-c', { port: nextPort(), home });
  const d = spawnBackend('h06-d', { port: nextPort(), home });
  let bUp = false; let cUp = false; let dUp = false;
  try {
    await a.start();
    const g1 = await a.http('GET', '/computer-use/grants');
    expect(g1.body.foreground).toEqual({ granted: true, expiresAt: future });
    await a.stop();
    await b.start(); bUp = true;
    const g2 = await b.http('GET', '/computer-use/grants');
    expect(g2.body.foreground, '重启后仍有效且不延长').toEqual({ granted: true, expiresAt: future });
    await b.stop(); bUp = false;
    seed('2000-01-01T00:00:00.000Z');
    await c.start(); cUp = true;
    const g3 = await waitFor(async () => { const r = await c.http('GET', '/computer-use/grants'); return r.body?.foreground?.granted === false ? r.body : null; }, 6_000, 150);
    expect(g3, '已到期应视为关闭').toBeTruthy();
    expect(g3.foreground.expiresAt).toBeNull();
    const disk = readJson(path.join(dir, 'grants.json'));
    expect(disk.foreground).toEqual({ granted: false, grantedAt: null, expiresAt: null });
    await c.stop(); cUp = false;
    seed('not-a-date');
    await d.start(); dUp = true;
    const g4 = await waitFor(async () => { const r = await d.http('GET', '/computer-use/grants'); return r.body?.foreground?.granted === false ? r.body : null; }, 6_000, 150);
    expect(g4, '无法解析的 expiresAt 应视为关闭').toBeTruthy();
    expect(g4.foreground.expiresAt).toBeNull();
  } finally {
    if (bUp) await b.stop();
    if (cUp) await c.stop();
    if (dUp) await d.stop();
    await a.stop();
  }
});

test('H07 卸载(enabled:false):未决申请按 cancelled 收尾、守护进程与文件清理、保留 grants.json、此后不再注入 MCP', async () => {
  const inst = spawnBackend('h07', { port: nextPort() });
  let access = null;
  try {
    await inst.start();
    expect((await inst.http('POST', '/computer-use/enable', { enabled: true })).status).toBe(200);
    const tok = await inst.token();
    expect((await inst.http('POST', '/computer-use/grants', { bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true }, { token: tok })).status).toBe(200);
    const cwd = path.join(fs.realpathSync(os.tmpdir()), `r250-h07-ws-${uniq()}`);
    fs.mkdirSync(cwd, { recursive: true });
    pretrustWorkspace(inst.home, cwd);
    const sess = await startSession(inst.base, cwd, { root: inst.root, prompt: 'R250 h07' });
    expect(sess.status, '前置:会话应能启动').toBe(200);
    expect(sess.spawn, '前置:假命令行应有启动记录').toBeTruthy();
    const rt0 = await waitFor(async () => { const r = await inst.http('GET', '/computer-use/runtime'); return r.body?.runtimes?.length === 1 ? r.body.runtimes[0] : null; }, 15_000, 250);
    expect(rt0, '启用后起会话应创建运行时').toBeTruthy();
    expect(exists(rt0.socket), '套接字文件应存在').toBe(true);
    expect(exists(rt0.manifestPath) && exists(rt0.policyPath)).toBe(true);
    const pidFile = rt0.socket.replace(/\.sock$/, '.pid');
    expect(exists(pidFile), 'pid 文件应存在').toBe(true);
    const mcp = parseMcpFromArgv(sess.spawn.argv);
    const aenv = mcp?.mcpServers?.['ccgui-cu-access']?.env || {};
    access = startAccessServer({ HOME: inst.home, ...aenv });
    await access.initialize();
    // TextEdit 已在上面授权为「以后都允许」,改申请未获准的剪贴板才会弹卡等待答复。
    const pendingCall = access.callTool('request_access', { clipboard: true, reason: '卸载前申请' }, 60_000);
    const pend = await waitFor(async () => { const r = await inst.http('GET', '/computer-use/access/pending'); return r.body?.requests?.length ? r.body.requests : null; }, 10_000, 150);
    expect(pend && pend[0].items[0].id, '未决申请应出现在 pending').toBeTruthy();
    const dis = await inst.http('POST', '/computer-use/enable', { enabled: false });
    expect(dis.status).toBe(200);
    expect(dis.body).toEqual({ ok: true, enabled: false });
    const res = await pendingCall;
    expect(res.isError).not.toBe(true);
    expect(res.content?.[0]?.text, '未决申请应返回取消文本').toBe('本次申请已取消。');
    expect(res.structuredContent?.denied?.[0]?.reason).toBe('cancelled');
    const pendAfter = await inst.http('GET', '/computer-use/access/pending');
    expect(pendAfter.body).toEqual({ requests: [] });
    const dead = await waitFor(async () => { try { process.kill(rt0.pid, 0); return false; } catch { return true; } }, 5000, 150);
    expect(dead, '守护进程应被结束').toBe(true);
    for (const f of [rt0.socket, pidFile, rt0.manifestPath, rt0.policyPath]) expect(exists(f), `${f} 应被删除`).toBe(false);
    const sdir = path.join(inst.runtimeDir, 's');
    expect(fs.existsSync(sdir) ? fs.readdirSync(sdir) : []).toEqual([]);
    const g = readJson(path.join(inst.runtimeDir, 'grants.json'));
    expect(g && g.apps && g.apps['com.apple.TextEdit'], 'grants.json 应保留').toBeTruthy();
    const st = await inst.http('GET', '/computer-use/status');
    expect(st.body.enabled).toBe(false);
    expect(st.body.runtimes).toEqual([]);
    const disabledReq = await inst.http('POST', '/computer-use/access/request', { apps: ['TextEdit'], reason: '停用后申请' }, { accessToken: aenv.CCGUI_CU_ACCESS_TOKEN });
    expectError(disabledReq, 409, 'CU_ACCESS_DISABLED', '电脑操控已停用。');
    const cwd2 = path.join(fs.realpathSync(os.tmpdir()), `r250-h07-ws2-${uniq()}`);
    fs.mkdirSync(cwd2, { recursive: true });
    pretrustWorkspace(inst.home, cwd2);
    const sess2 = await startSession(inst.base, cwd2, { root: inst.root, prompt: 'R250 h07 second' });
    expect(sess2.spawn, '停用后新会话仍应能起命令行').toBeTruthy();
    const argText = JSON.stringify(sess2.spawn.argv);
    expect(argText, '停用后不再注入 ccgui-computer-use').not.toContain('ccgui-computer-use');
    expect(argText, '停用后不再注入 ccgui-cu-access').not.toContain('ccgui-cu-access');
  } finally {
    try { access?.close(); } catch { /* */ }
    await inst.stop();
  }
});

test('H08 中文与空格路径:驱动路径、家目录、工作区含中文与空格时启用、起会话与运行时正常', async () => {
  const driverCopy = path.join(manifest().dataRoot, '驱动 目录', `cua driver ${uniq()}`);
  const inst = spawnBackend('h08 中文 空格', { port: nextPort(), driverPathCopy: driverCopy });
  try {
    await inst.start();
    const st = await inst.http('GET', '/computer-use/status');
    expect(st.status).toBe(200);
    expect(st.body.reason).toBeNull();
    expect(st.body.driver.path).toBe(driverCopy);
    expect(st.body.driver.source).toBe('override');
    expect((await inst.http('POST', '/computer-use/enable', { enabled: true })).status).toBe(200);
    const cwd = path.join(fs.realpathSync(os.tmpdir()), `r250 中文 工作区 ${uniq()}`);
    fs.mkdirSync(cwd, { recursive: true });
    pretrustWorkspace(inst.home, cwd);
    const sess = await startSession(inst.base, cwd, { root: inst.root, prompt: 'R250 中文 路径' });
    expect(sess.status, '中文空格工作区应能发消息').toBe(200);
    expect(sess.spawn, '假命令行应有启动记录').toBeTruthy();
    const mcp = parseMcpFromArgv(sess.spawn.argv);
    expect(mcp?.mcpServers?.['ccgui-computer-use']?.command, 'MCP 命令应是含中文空格的驱动路径').toBe(driverCopy);
    const rt = await waitFor(async () => { const r = await inst.http('GET', '/computer-use/runtime'); return r.body?.runtimes?.[0] || null; }, 15_000, 250);
    expect(rt, '应创建运行时').toBeTruthy();
    expect(exists(rt.socket), '套接字应存在').toBe(true);
    expect(rt.socket).toContain('h08 中文 空格');
    const serve = inst.driverRecords().filter((r) => r.kind === 'serve').pop();
    expect(serve, '假驱动应被派生为 serve').toBeTruthy();
    expect(serve.argv).toContain(rt.socket);
  } finally { await inst.stop(); }
});
