// r338 黑盒验收（二）：残留锁/死锁/无调试端口进程自愈、同/异模式残留接管、绝不误杀无关进程与生命周期状态机（T05–T09）
// 依据：.devflow/r338-unified-embedded-browser-接口.md（§2.1, §2.2, §2.3）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import {
  assertErrorJson,
  assertNoStoreJson,
  httpRaw,
  isPidAlive,
  killPidTree,
  recordPid,
  sleep,
  spawnResidualChrome,
  startIsolatedServer,
} from './helpers/harness.mjs';
import { createTargetServer } from './helpers/target-server.mjs';

/** 仅用于测试准备：向测试自己拉起的残留 Chrome 公开 CDP 端口发一条指令 */
async function cdpSend(wsUrl, method, params = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const id = 1;
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch { /* ignore */ }
      reject(new Error(`CDP ${method} 超时`));
    }, 8_000);
    ws.on('open', () => ws.send(JSON.stringify({ id, method, params })));
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.id === id) {
          clearTimeout(timer);
          ws.close();
          if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
          else resolve(msg.result);
        }
      } catch { /* ignore */ }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test('T05 [锁自愈·含空格路径失效死锁清理 + 无调试端口残留受管活进程安全回收重拉]（§2.1）', async () => {
  // 使用带空格的隔离 HOME 子目录，同步覆盖路径含空格场景
  const srv = await startIsolatedServer({ tag: 't05-lock', homeSubdir: 'home with spaces' });
  const target = await createTargetServer();
  let residual = null;

  try {
    const profileDir = path.join(srv.profilesRoot, 'default');
    fs.mkdirSync(profileDir, { recursive: true });

    // 子场景 A：失效死锁（指向已退出的短命进程 PID）+ 残留 SingletonCookie / SingletonSocket
    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = deadChild.pid;
    await new Promise((r) => deadChild.once('exit', r));
    assert.equal(isPidAlive(deadPid), false, '前置短命进程应已退出');

    const lockPath = path.join(profileDir, 'SingletonLock');
    const cookiePath = path.join(profileDir, 'SingletonCookie');
    const socketPath = path.join(profileDir, 'SingletonSocket');
    fs.symlinkSync(`${os.hostname()}-${deadPid}`, lockPath);
    fs.symlinkSync('1234567890', cookiePath);
    fs.writeFileSync(socketPath, '');

    const rDead = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'embedded',
      url: `${target.baseURL}/page-a`,
    });
    assert.equal(rDead.status, 200, `失效死锁（含空格路径）应自动清理并启动成功，实际 ${rDead.status}: ${rDead.text}`);
    assertNoStoreJson(rDead, 'launch after dead lock');
    assert.equal(rDead.json?.ok, true);
    assert.equal(rDead.json?.takenOver, false);
    assert.equal(rDead.json?.mode, 'embedded');
    assert.equal(rDead.json?.debugReady, true);
    assert.ok(Number.isInteger(rDead.json?.pid) && rDead.json.pid > 1);

    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    await sleep(300);

    // 子场景 B：无有效调试端口的残留受管活进程占用 SingletonLock（原报「浏览器进程提前退出」的根因复现）
    residual = await spawnResidualChrome({
      userDataDir: profileDir,
      headless: true,
      withDebugPort: false,
      initialUrl: 'about:blank',
      tag: 't05-residual-nodebug',
    });
    assert.equal(isPidAlive(residual.pid), true, '前置无调试端口残留受管 Chrome 须存活');

    const rRecover = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'embedded',
      url: `${target.baseURL}/page-b`,
    });
    assert.equal(rRecover.status, 200, `无调试端口残留进程须安全回收并重拉返 200，实际 ${rRecover.status}: ${rRecover.text}`);
    assertNoStoreJson(rRecover, 'launch recover no-debug residual');
    assert.equal(rRecover.json?.ok, true);
    assert.equal(rRecover.json?.takenOver, false);
    assert.equal(rRecover.json?.mode, 'embedded');
    assert.equal(rRecover.json?.debugReady, true);
    assert.notEqual(rRecover.json?.pid, residual.pid, '重拉后的新 PID 应不同于旧无调试端口残留进程');

    await sleep(400);
    assert.equal(isPidAlive(residual.pid), false, `无调试端口残留进程 pid=${residual.pid} 须已被安全回收退出`);
  } finally {
    if (residual) await residual.kill();
    await target.close();
    await srv.stop();
  }
});

test('T06 [锁自愈·带调试端口同模式残留进程自动接管（takenOver:true + 违规页审计免疫 beforeunload + 打开新 url）]（§2.1）', async () => {
  const srv = await startIsolatedServer({ tag: 't06-takeover' });
  const target = await createTargetServer();
  let residual = null;

  try {
    const profileDir = path.join(srv.profilesRoot, 'default');
    // 拉起带调试端口的同模式（embedded/headless）残留受管 Chrome
    residual = await spawnResidualChrome({
      userDataDir: profileDir,
      headless: true,
      withDebugPort: true,
      initialUrl: `${target.baseURL}/page-a`,
      tag: 't06-residual-same-mode',
    });

    // 通过公开 CDP 在残留进程里打开 1 个含 beforeunload 离开拦截的违规协议标签页
    const evilUrl = `data:text/html,${encodeURIComponent(
      '<!doctype html><title>EvilTrap</title><body><button id="arm">arm</button>'
      + '<script>window.onbeforeunload=function(e){e.preventDefault();e.returnValue="stay";return "stay";};</script></body>',
    )}`;
    const newTabRes = await httpRaw(residual.debugPort, {
      method: 'PUT',
      path: `/json/new?${encodeURIComponent(evilUrl)}`,
      requireRange: false,
    });
    let createdTab = newTabRes.json;
    if (!createdTab?.webSocketDebuggerUrl) {
      const fallback = await httpRaw(residual.debugPort, {
        method: 'GET',
        path: `/json/new?${encodeURIComponent(evilUrl)}`,
        requireRange: false,
      });
      createdTab = fallback.json;
    }
    assert.ok(createdTab?.webSocketDebuggerUrl, '前置应能在残留 Chrome 打开违规 data: 页');
    await sleep(300);
    // 模拟真实用户交互激活 beforeunload 守卫
    await cdpSend(createdTab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', {
      type: 'mousePressed', x: 20, y: 20, button: 'left', clickCount: 1,
    });
    await cdpSend(createdTab.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: 20, y: 20, button: 'left', clickCount: 1,
    });

    // 调用 launch（同 mode: embedded + 合法非空 url）-> 接管复用、免疫 beforeunload 强制清理违规页并打开新 url
    const r = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'embedded',
      url: `${target.baseURL}/page-b`,
    });
    assert.equal(r.status, 200, `同模式残留进程接管须返 200，实际 ${r.status}: ${r.text}`);
    assertNoStoreJson(r, 'launch takeover');
    assert.equal(r.json?.ok, true);
    assert.equal(r.json?.takenOver, true, '同模式带调试端口残留进程应返回 takenOver: true');
    assert.equal(r.json?.mode, 'embedded');
    assert.equal(r.json?.pid, residual.pid, '接管应复用原残留进程 PID');
    assert.equal(r.json?.debugReady, true);

    const tabsRes = await srv.api('GET', '/api/managed-browser/tabs?profileId=default');
    assert.equal(tabsRes.status, 200);
    const urls = (tabsRes.json?.tabs || []).map((t) => String(t.url || ''));
    assert.equal(
      urls.some((u) => u.startsWith('data:') || u.startsWith('chrome://') || u.startsWith('file://')),
      false,
      `接管审计后严禁残留任何违规协议标签页，实际 tabs=${JSON.stringify(urls)}`,
    );
    assert.equal(
      urls.some((u) => u.includes('/page-b')),
      true,
      `接管后应自动导航打开本次 launch 携带的合法 url (/page-b)，实际 tabs=${JSON.stringify(urls)}`,
    );
  } finally {
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
    if (residual) await residual.kill();
    await target.close();
    await srv.stop();
  }
});

test('T07 [锁自愈·带调试端口异模式残留进程优雅重拉（takenOver:false + 保留合法页过滤违规页）]（§2.1）', async () => {
  const srv = await startIsolatedServer({ tag: 't07-mismatch-residual' });
  const target = await createTargetServer();
  let residual = null;

  try {
    const profileDir = path.join(srv.profilesRoot, 'default');
    // 残留进程为 embedded（--headless=new + 调试端口），打开合法页 page-a 与违规页 data:
    residual = await spawnResidualChrome({
      userDataDir: profileDir,
      headless: true,
      withDebugPort: true,
      initialUrl: `${target.baseURL}/page-a`,
      tag: 't07-residual-embedded',
    });

    const evilUrl = 'data:text/html,<h1>ForbiddenTab</h1>';
    await httpRaw(residual.debugPort, {
      method: 'PUT',
      path: `/json/new?${encodeURIComponent(evilUrl)}`,
      requireRange: false,
    }).catch(() => {});
    await sleep(250);

    // 本次 launch 显式要求相反模式 mode: "window" -> 优雅退出旧进程、重拉 window、保留 page-a 且过滤 data:
    const r = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'window',
    });
    assert.equal(r.status, 200, `异模式残留重拉须返 200，实际 ${r.status}: ${r.text}`);
    assertNoStoreJson(r, 'launch cross-mode relaunch');
    assert.equal(r.json?.ok, true);
    assert.equal(r.json?.takenOver, false, '异模式残留重拉须返 takenOver: false');
    assert.equal(r.json?.mode, 'window');
    assert.equal(r.json?.debugReady, true);
    assert.notEqual(r.json?.pid, residual.pid, '重拉应产生新进程 PID');

    await sleep(500);
    assert.equal(isPidAlive(residual.pid), false, `异模式旧残留进程 pid=${residual.pid} 须已优雅退出`);

    const tabsRes = await srv.api('GET', '/api/managed-browser/tabs?profileId=default');
    assert.equal(tabsRes.status, 200);
    const urls = (tabsRes.json?.tabs || []).map((t) => String(t.url || ''));
    assert.equal(urls.some((u) => u.includes('/page-a')), true, `应保留合法页 /page-a，实际 ${JSON.stringify(urls)}`);
    assert.equal(urls.some((u) => u.startsWith('data:')), false, `应过滤违规 data: 页，实际 ${JSON.stringify(urls)}`);
  } finally {
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
    if (residual) await residual.kill();
    await target.close();
    await srv.stop();
  }
});

test('T08 [锁安全·绝不误杀无关进程（兄弟目录 Chrome、锁指向无关日常 Chrome 返 409 MB_PROFILE_LOCK_CONFLICT、PID 复用进程 100% 存活）]（§2.1）', async () => {
  const srv = await startIsolatedServer({ tag: 't08-no-collateral' });
  const target = await createTargetServer();
  let siblingChrome = null;
  let dailyChrome = null;
  let innocentProc = null;

  try {
    const profileDir = path.join(srv.profilesRoot, 'default');
    const siblingDir = `${profileDir}-other`;
    const dailyUserDir = path.join(srv.runDir, 'simulated-user-daily-chrome');

    // 1) 兄弟目录 <profileDir>-other 存在真实运行中的 Chrome -> launch default 绝不误杀兄弟目录进程
    siblingChrome = await spawnResidualChrome({
      userDataDir: siblingDir,
      headless: true,
      withDebugPort: false,
      tag: 't08-sibling-chrome',
    });
    assert.equal(isPidAlive(siblingChrome.pid), true);

    const launchOk = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'embedded',
      url: `${target.baseURL}/page-a`,
    });
    assert.equal(launchOk.status, 200, `兄弟目录 Chrome 存在时 launch default 应成功，实际 ${launchOk.status}: ${launchOk.text}`);
    assert.equal(isPidAlive(siblingChrome.pid), true, '兄弟目录 Chrome 必须保持 100% 存活');

    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    await sleep(300);
    assert.equal(isPidAlive(siblingChrome.pid), true, 'close default 后兄弟目录 Chrome 依然必须 100% 存活');

    // 2) 锁文件指向另一个完全无关目录运行的“用户日常 Chrome”进程 -> 绝不误杀且返回 409 MB_PROFILE_LOCK_CONFLICT
    dailyChrome = await spawnResidualChrome({
      userDataDir: dailyUserDir,
      headless: true,
      withDebugPort: false,
      tag: 't08-daily-chrome',
    });
    assert.equal(isPidAlive(dailyChrome.pid), true);

    fs.mkdirSync(profileDir, { recursive: true });
    const lockPath = path.join(profileDir, 'SingletonLock');
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    fs.symlinkSync(`${os.hostname()}-${dailyChrome.pid}`, lockPath);

    const conflictRes = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'embedded',
    });
    assertErrorJson(conflictRes, 409, 'MB_PROFILE_LOCK_CONFLICT', '锁指向非目标目录 Chrome 须返 409 MB_PROFILE_LOCK_CONFLICT');
    await sleep(300);
    assert.equal(isPidAlive(dailyChrome.pid), true, '用户日常 Chrome 进程必须 100% 存活，绝不允许误杀');

    // 3) 锁中 PID 已被系统复用给无关非浏览器常驻进程 -> 该无关进程必须 100% 存活
    innocentProc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000);'], {
      detached: true,
      stdio: 'ignore',
    });
    recordPid('t08-innocent-node', innocentProc.pid);
    await sleep(150);
    assert.equal(isPidAlive(innocentProc.pid), true);

    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    fs.symlinkSync(`${os.hostname()}-${innocentProc.pid}`, lockPath);

    const reusedPidRes = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'embedded',
    });
    assert.ok(
      reusedPidRes.status === 200 || (reusedPidRes.status === 409 && reusedPidRes.json?.code === 'MB_PROFILE_LOCK_CONFLICT'),
      `PID 复用给无关进程时仅允许安全清锁重拉(200)或保守拒锁(409 MB_PROFILE_LOCK_CONFLICT)，实际 ${reusedPidRes.status}: ${reusedPidRes.text}`,
    );
    await sleep(300);
    assert.equal(isPidAlive(innocentProc.pid), true, '锁 PID 复用对应的无关进程必须 100% 存活');
  } finally {
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
    if (siblingChrome) await siblingChrome.kill();
    if (dailyChrome) await dailyChrome.kill();
    if (innocentProc) await killPidTree(innocentProc.pid);
    await target.close();
    await srv.stop();
  }
});

test('T09 [生命周期·缺省 embedded、status state/mode/targetMode、异 mode 409 MB_MODE_MISMATCH 与跨档案 close 隔离]（§2.1–§2.3）', async () => {
  const srv = await startIsolatedServer({ tag: 't09-lifecycle' });
  const target = await createTargetServer();

  try {
    // 1) idle 态 status 字段契约
    const stIdle = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(stIdle.status, 200);
    assertNoStoreJson(stIdle, 'status idle');
    assert.equal(stIdle.json?.instance?.state, 'idle', '未运行时 instance.state 须为 idle');
    assert.equal(stIdle.json?.instance?.mode, null, '未运行时 instance.mode 须为 null');
    assert.equal(stIdle.json?.instance?.targetMode, null, '未运行时 instance.targetMode 须为 null');

    // 2) launch 缺省 mode 为 embedded
    const launched = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      url: `${target.baseURL}/page-a`,
    });
    assert.equal(launched.status, 200, `首次缺省 launch 须返 200，实际 ${launched.status}: ${launched.text}`);
    assert.equal(launched.json?.mode, 'embedded', '首次 launch 缺省 mode 须为 embedded');
    assert.equal(launched.json?.alreadyRunning, false);
    const pid = launched.json.pid;

    const stRun = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(stRun.status, 200);
    assert.equal(stRun.json?.instance?.state, 'running');
    assert.equal(stRun.json?.instance?.mode, 'embedded');
    assert.equal(stRun.json?.instance?.targetMode, null);

    // 3) 同 profileId 未传 mode 或传相同 mode -> 幂等 200 alreadyRunning:true（带 url 则导航）
    const idem1 = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      url: `${target.baseURL}/page-b`,
    });
    assert.equal(idem1.status, 200);
    assert.equal(idem1.json?.alreadyRunning, true);
    assert.equal(idem1.json?.mode, 'embedded');
    assert.equal(idem1.json?.pid, pid);

    const idem2 = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'embedded',
    });
    assert.equal(idem2.status, 200);
    assert.equal(idem2.json?.alreadyRunning, true);
    assert.equal(idem2.json?.pid, pid);

    // 4) 同 profileId 显式传入不同 mode -> 409 MB_MODE_MISMATCH（不静默忽略也不隐式重启）
    const mismatch = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'window',
    });
    assertErrorJson(mismatch, 409, 'MB_MODE_MISMATCH', '同 profileId 异 mode launch');
    assert.equal(isPidAlive(pid), true, 'MB_MODE_MISMATCH 不得关闭或重启现有进程');

    // 5) 另一 profileId -> 409 MB_INSTANCE_LIMIT_REACHED
    const otherLimit = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'work2' });
    assertErrorJson(otherLimit, 409, 'MB_INSTANCE_LIMIT_REACHED', '异 profileId launch');

    // 6) close 传入不匹配的 profileId -> 幂等 200 closed:false 且绝不影响当前 default 实例
    const closeWrong = await srv.api('POST', '/api/managed-browser/close', { profileId: 'other' });
    assert.equal(closeWrong.status, 200);
    assertNoStoreJson(closeWrong, 'close wrong profile');
    assert.equal(closeWrong.json?.ok, true);
    assert.equal(closeWrong.json?.closed, false);
    assert.equal(isPidAlive(pid), true, '关闭不匹配的 profileId 绝不得影响 default 实例');

    // 7) 正确 profileId 关闭 -> closed:true，状态回 idle
    const closeOk = await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    assert.equal(closeOk.status, 200);
    assert.equal(closeOk.json?.closed, true);

    const stAfter = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(stAfter.json?.instance?.state, 'idle');
    assert.equal(stAfter.json?.instance?.mode, null);

    // 8) 启动中并发 close 取消：不崩溃、不遗留孤儿进程、最终回到 idle
    const pLaunch = srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'embedded',
      url: `${target.baseURL}/page-a`,
    });
    await sleep(120);
    const pClose = srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    const [rLaunch, rClose] = await Promise.all([pLaunch, pClose]);
    assert.equal(rClose.status, 200, `并发 close 须返 200，实际 ${rClose.status}: ${rClose.text}`);
    assert.equal(rClose.json?.closed, true, '并发取消启动的 close 须在收束后返 closed: true');
    assert.ok(
      (rLaunch.status === 409 && rLaunch.json?.code === 'MB_LAUNCH_CANCELLED') || rLaunch.status === 200,
      `启动中被并发 close 应返 409 MB_LAUNCH_CANCELLED（若先完成启动则为 200），实际 ${rLaunch.status}: ${rLaunch.text}`,
    );
    const stFinal = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(stFinal.json?.instance?.state, 'idle', '并发取消后实例最终须处于 idle');
  } finally {
    await target.close();
    await srv.stop();
  }
});
