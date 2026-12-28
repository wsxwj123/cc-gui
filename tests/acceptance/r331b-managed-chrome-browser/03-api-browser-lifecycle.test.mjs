// r331b 黑盒验收（三）：工作浏览器生命周期、并发互斥、标签/导航/截图缓存、外部假桩自洽与电脑操控 handoff（T13–T17）
// 唯一依据：.devflow/r331b-managed-chrome-browser-接口.md（§2.1, §5.1–§5.6, §6.3, §8, T12–T13, T16）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import {
  FAKE_CHROME_SCRIPT,
  startIsolatedServer,
  findFreePort,
  releasePort,
  makeRunDir,
  rmDirSafe,
  recordPid,
  removePid,
  assertNoStoreJson,
  sleep,
} from './helpers/harness.mjs';
import { createLocalTargetServer } from './helpers/local-target-server.mjs';

test('T13 [生命周期·launch/close 并发互斥、同档案同/异 URL 与零 debugPort 暴露]（§5.1, §5.3–§5.4, T12）', async () => {
  const srv = await startIsolatedServer({ tag: 't13-life' });
  const targetPort = await findFreePort();
  const targetSrv = await createLocalTargetServer({ port: targetPort, appPort: srv.port });

  try {
    // 1) 未运行前置契约：GET /tabs 返 200 running:false；控制端点返 409 MB_BROWSER_NOT_RUNNING；close 幂等返 closed:false
    const tabs0 = await srv.api('GET', '/api/managed-browser/tabs?profileId=default');
    assert.equal(tabs0.status, 200, `未运行 GET /tabs 须返 200，实际 ${tabs0.status}: ${tabs0.text}`);
    assertNoStoreJson(tabs0, 'tabs idle');
    assert.equal(tabs0.json?.running, false);
    assert.deepEqual(tabs0.json?.tabs, []);

    for (const [m, p, b] of [
      ['POST', '/api/managed-browser/focus', { profileId: 'default' }],
      ['POST', '/api/managed-browser/tabs/new', { profileId: 'default', url: 'about:blank' }],
      ['POST', '/api/managed-browser/navigate', { profileId: 'default', url: 'about:blank' }],
      ['GET', '/api/managed-browser/screenshot?profileId=default', undefined],
    ]) {
      const r = await srv.api(m, p, b);
      assert.equal(r.status, 409, `未运行 ${m} ${p} 须返 409，实际 ${r.status}`);
      assert.equal(r.json?.code, 'MB_BROWSER_NOT_RUNNING');
    }

    const closeIdle = await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    assert.equal(closeIdle.status, 200);
    assert.equal(closeIdle.json?.ok, true);
    assert.equal(closeIdle.json?.closed, false);

    // 2) 同 profileId 并发 launch：首请求与同 URL 次请求合并，携带不同 URL 的并发请求返 409 MB_LAUNCH_IN_PROGRESS
    const urlA = `${targetSrv.baseURL}/page-a`;
    const urlB = `${targetSrv.baseURL}/page-b`;
    const [r1, rSame, rDiff] = await Promise.all([
      srv.api('POST', '/api/managed-browser/launch', { profileId: 'default', url: urlA }),
      srv.api('POST', '/api/managed-browser/launch', { profileId: 'default', url: urlA }),
      srv.api('POST', '/api/managed-browser/launch', { profileId: 'default', url: urlB }),
    ]);

    assert.equal(r1.status, 200, `首个 launch 须返 200，实际 ${r1.status}: ${r1.text.slice(0, 160)}`);
    assertNoStoreJson(r1, 'launch');
    assert.equal(r1.json?.ok, true);
    assert.equal(r1.json?.profileId, 'default');
    assert.equal(r1.json?.alreadyRunning, false);
    assert.ok(Number.isInteger(r1.json?.pid) && r1.json.pid > 1, `pid 应为正整数，实际 ${r1.json?.pid}`);
    assert.equal(r1.json?.debugReady, true);
    assert.ok(r1.json?.tabCount >= 1);
    assert.equal('debugPort' in r1.json, false, 'launch 响应严禁暴露 debugPort');
    assert.equal(r1.text.includes('debugPort'), false);

    assert.equal(rSame.status, 200, `同档案同 URL 并发 launch 须合并返 200，实际 ${rSame.status}: ${rSame.text}`);
    assert.equal(rSame.json?.alreadyRunning, true);
    assert.equal(rSame.json?.pid, r1.json.pid);

    // 若 rDiff 在启动中到达则返 409 MB_LAUNCH_IN_PROGRESS（若在就绪后到达则幂等返 200，此处断言非异常码并在下方测不同 profileId 必 409）
    assert.ok(
      (rDiff.status === 409 && rDiff.json?.code === 'MB_LAUNCH_IN_PROGRESS') || rDiff.status === 200,
      `同档案异 URL 并发 launch 须返 409 MB_LAUNCH_IN_PROGRESS（若已就绪可返 200），实际 ${rDiff.status}: ${rDiff.text}`,
    );

    // 3) 不同 profileId 并发/重叠启动 -> 409 MB_INSTANCE_LIMIT_REACHED
    const otherProfile = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'work2' });
    assert.equal(otherProfile.status, 409, `已有活跃实例时启动另一 profileId 须返 409，实际 ${otherProfile.status}: ${otherProfile.text}`);
    assert.equal(otherProfile.json?.code, 'MB_INSTANCE_LIMIT_REACHED');

    // 4) 优雅关闭并确认进程退出且状态回归 running: false
    const pid = r1.json.pid;
    const closed = await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    assert.equal(closed.status, 200);
    assert.equal(closed.json?.ok, true);
    assert.equal(closed.json?.closed, true);

    await sleep(300);
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    assert.equal(alive, false, `POST /close 后专属浏览器进程 pid=${pid} 必须已退出`);

    const stAfter = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(stAfter.json?.instance?.running, false);
  } finally {
    await srv.stop();
    await targetSrv.close();
    releasePort(targetPort);
  }
});

test('T14 [控制·标签管理、历史导航、未知 tabId 404、关末页补空白页与 focus]（§5.2, §5.4–§5.5, T13）', async () => {
  const srv = await startIsolatedServer({ tag: 't14-tabs' });
  const targetPort = await findFreePort();
  const targetSrv = await createLocalTargetServer({ port: targetPort, appPort: srv.port });

  try {
    const urlA = `${targetSrv.baseURL}/page-a`;
    const urlB = `${targetSrv.baseURL}/page-b`;

    const launched = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default', url: urlA });
    assert.equal(launched.status, 200, `launch 须返 200，实际 ${launched.status}: ${launched.text.slice(0, 140)}`);

    // 1) GET /tabs 列表校验
    const tList1 = await srv.api('GET', '/api/managed-browser/tabs?profileId=default');
    assert.equal(tList1.status, 200);
    assert.equal(tList1.json?.running, true);
    assert.ok(tList1.json?.tabs?.length >= 1);
    const tab1 = tList1.json.tabs.find((t) => t.active) || tList1.json.tabs[0];
    assert.ok(tab1.tabId, 'tab 应含 tabId');

    // 2) 新建标签页 -> 激活切页 -> 历史导航（省略 tabId 默认活动页）
    const newTab = await srv.api('POST', '/api/managed-browser/tabs/new', { profileId: 'default', url: urlA });
    assert.equal(newTab.status, 200, `tabs/new 须返 200，实际 ${newTab.status}: ${newTab.text}`);
    const tab2Id = newTab.json?.tab?.tabId;
    assert.ok(tab2Id && tab2Id !== tab1.tabId, '新建标签应有独立 tabId');
    assert.equal(newTab.json?.tab?.active, true);

    const navB = await srv.api('POST', '/api/managed-browser/navigate', { profileId: 'default', url: urlB });
    assert.equal(navB.status, 200, `navigate B 须返 200，实际 ${navB.status}: ${navB.text}`);
    assert.equal(navB.json?.tabId, tab2Id);
    assert.ok(navB.json?.url?.includes('/page-b'));

    // 省略 tabId 后退回 A -> navigated: true, reason: null
    const back1 = await srv.api('POST', '/api/managed-browser/tabs/back', { profileId: 'default' });
    assert.equal(back1.status, 200);
    assert.equal(back1.json?.navigated, true);
    assert.equal(back1.json?.reason, null);

    // 再次后退无历史 -> navigated: false, reason: "no-history"
    const back2 = await srv.api('POST', '/api/managed-browser/tabs/back', { profileId: 'default' });
    assert.equal(back2.status, 200);
    assert.equal(back2.json?.navigated, false);
    assert.equal(back2.json?.reason, 'no-history');

    // 前进回 B & 重载
    const fwd = await srv.api('POST', '/api/managed-browser/tabs/forward', { profileId: 'default' });
    assert.equal(fwd.status, 200);
    assert.equal(fwd.json?.navigated, true);

    const rel = await srv.api('POST', '/api/managed-browser/tabs/reload', { profileId: 'default' });
    assert.equal(rel.status, 200);
    assert.equal(rel.json?.navigated, true);

    // 3) 激活旧标签 & 未知 tabId 返 404 MB_TAB_NOT_FOUND
    const act1 = await srv.api('POST', '/api/managed-browser/tabs/activate', { profileId: 'default', tabId: tab1.tabId });
    assert.equal(act1.status, 200);
    assert.equal(act1.json?.tabId, tab1.tabId);

    const notFound = await srv.api('POST', '/api/managed-browser/tabs/activate', { profileId: 'default', tabId: 'nonexistent-tab-id-999' });
    assert.equal(notFound.status, 404);
    assert.equal(notFound.json?.code, 'MB_TAB_NOT_FOUND');

    // 4) 依次关闭所有标签：关闭最后一个标签页时自动补空白页，browserClosed: false, tabCount: 1, replacementTabId 非空
    const curTabs = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json.tabs;
    for (let i = 0; i < curTabs.length - 1; i += 1) {
      const c = await srv.api('POST', '/api/managed-browser/tabs/close', { profileId: 'default', tabId: curTabs[i].tabId });
      assert.equal(c.status, 200);
      assert.equal(c.json?.closed, true);
      assert.equal(c.json?.browserClosed, false);
    }
    const lastId = curTabs[curTabs.length - 1].tabId;
    const closeLast = await srv.api('POST', '/api/managed-browser/tabs/close', { profileId: 'default', tabId: lastId });
    assert.equal(closeLast.status, 200, `关闭最后一个标签页须返 200，实际 ${closeLast.status}: ${closeLast.text}`);
    assert.equal(closeLast.json?.closed, true);
    assert.equal(closeLast.json?.browserClosed, false, '关闭末页不得关闭整个浏览器');
    assert.equal(closeLast.json?.tabCount, 1, '关闭末页后应自动补空白页使 tabCount 保持 1');
    assert.ok(typeof closeLast.json?.replacementTabId === 'string' && closeLast.json.replacementTabId.length > 0, '必须返回 replacementTabId');

    // 5) POST /focus 契约校验
    const foc = await srv.api('POST', '/api/managed-browser/focus', { profileId: 'default' });
    assert.equal(foc.status, 200);
    assert.equal(foc.json?.ok, true);
    assert.equal(typeof foc.json?.focused, 'boolean');
    if (foc.json.focused) {
      assert.equal(foc.json.reason, null);
    } else {
      assert.ok(['foreground_blocked', 'other_space'].includes(foc.json.reason));
    }
  } finally {
    await srv.stop();
    await targetSrv.close();
    releasePort(targetPort);
  }
});

test('T15 [控制·截图 3s 节流缓存、导航立即失效、maxWidth 边界与 15s 导航超时]（§5.5–§5.6, T13）', async () => {
  const srv = await startIsolatedServer({ tag: 't15-shot' });
  const targetPort = await findFreePort();
  const targetSrv = await createLocalTargetServer({ port: targetPort, appPort: srv.port });

  try {
    const launched = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      url: `${targetSrv.baseURL}/page-a`,
    });
    assert.equal(launched.status, 200);

    // 1) maxWidth 越界 -> 400 MB_INVALID_INPUT
    for (const badW of ['239', '1281', 'abc', '0']) {
      const r = await srv.api('GET', `/api/managed-browser/screenshot?profileId=default&maxWidth=${badW}`);
      assert.equal(r.status, 400, `maxWidth=${badW} 须返 400，实际 ${r.status}`);
      assert.equal(r.json?.code, 'MB_INVALID_INPUT');
    }

    // 2) 首次截图：image/jpeg + nosniff + no-store + JPEG 魔数 FF D8 FF，无 X-Screenshot-Throttled
    const shot1 = await srv.api('GET', '/api/managed-browser/screenshot?profileId=default&maxWidth=640');
    assert.equal(shot1.status, 200, `首次截图须返 200，实际 ${shot1.status}: ${shot1.text.slice(0, 140)}`);
    assert.ok(String(shot1.headers['content-type'] || '').includes('image/jpeg'));
    assert.equal(String(shot1.headers['x-content-type-options'] || '').toLowerCase(), 'nosniff');
    assert.ok(String(shot1.headers['cache-control'] || '').toLowerCase().includes('no-store'));
    assert.ok(shot1.buf.length > 10 && shot1.buf[0] === 0xff && shot1.buf[1] === 0xd8 && shot1.buf[2] === 0xff, '截图响应体必须以 JPEG 魔数 FF D8 FF 开头');
    assert.notEqual(shot1.headers['x-screenshot-throttled'], '1', '首次截图不应标 X-Screenshot-Throttled: 1');

    // 3) 3 秒内同参二次请求：命中节流缓存并附 X-Screenshot-Throttled: 1
    const shot2 = await srv.api('GET', '/api/managed-browser/screenshot?profileId=default&maxWidth=640');
    assert.equal(shot2.status, 200);
    assert.equal(shot2.headers['x-screenshot-throttled'], '1', '3s 内重复截图必须命中缓存并带 X-Screenshot-Throttled: 1');

    // 4) 执行导航后立刻再截图：缓存立即失效，不再带 X-Screenshot-Throttled: 1
    const nav = await srv.api('POST', '/api/managed-browser/navigate', {
      profileId: 'default',
      url: `${targetSrv.baseURL}/page-b`,
    });
    assert.equal(nav.status, 200);

    const shot3 = await srv.api('GET', '/api/managed-browser/screenshot?profileId=default&maxWidth=640');
    assert.equal(shot3.status, 200);
    assert.notEqual(shot3.headers['x-screenshot-throttled'], '1', 'navigate 后该页 3s 截图缓存必须立即失效');

    // 5) 慢挂起页面触发 15s 导航超时 -> 504 MB_NAVIGATE_TIMEOUT
    const t0 = Date.now();
    const slowNav = await srv.api('POST', '/api/managed-browser/navigate', {
      profileId: 'default',
      url: `${targetSrv.baseURL}/slow-hang`,
    });
    const elapsed = Date.now() - t0;
    assert.equal(slowNav.status, 504, `慢响应超时须返 504，实际 ${slowNav.status}: ${slowNav.text}`);
    assert.equal(slowNav.json?.code, 'MB_NAVIGATE_TIMEOUT');
    assert.ok(elapsed >= 14_000 && elapsed <= 22_000, `导航超时应在 ~15s 左右触发，实测 ${elapsed}ms`);
  } finally {
    await srv.stop();
    await targetSrv.close();
    releasePort(targetPort);
  }
});

test('T16 [外部假托管浏览器桩·CDP 协议与故障模式自洽验证] 离线受控 Chromium 桩启停/CDP/JPEG/崩溃与异常端口文件校验', async () => {
  const dir = makeRunDir('t16-fake-chrome');
  const userDataDir = path.join(dir, 'profile');
  const statePath = path.join(dir, 'state.json');
  const callsPath = path.join(dir, 'calls.jsonl');
  const pidsPath = path.join(dir, 'pids.log');

  const httpGetJson = (port, p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    }).on('error', reject);
  });

  const cdpCall = (ws, id, method, params = {}) => new Promise((resolve, reject) => {
    const onMsg = (raw) => {
      const m = JSON.parse(String(raw));
      if (m.id === id) {
        ws.off('message', onMsg);
        if (m.error) reject(new Error(m.error.message));
        else resolve(m.result);
      }
    };
    ws.on('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });

  let proc = null;
  try {
    // 1) 正常模式：验证 DevToolsActivePort、/json/version、/json/list、WS 导航与合法 JPEG 截图
    fs.writeFileSync(statePath, JSON.stringify({ mode: 'normal', version: '135.0.7049.95' }));
    proc = spawn(process.execPath, [
      FAKE_CHROME_SCRIPT,
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--use-mock-keychain',
      'about:blank',
    ], {
      env: {
        ...process.env,
        R331B_FAKE_CHROME_STATE: statePath,
        R331B_FAKE_CHROME_CALLS: callsPath,
        R331B_FAKE_CHROME_PIDS: pidsPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    recordPid('t16-fake-chrome', proc.pid);

    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(portFile) && Date.now() < deadline) await sleep(50);
    assert.equal(fs.existsSync(portFile), true, '假托管浏览器应写入 DevToolsActivePort');
    const [portLine, wsPathLine] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
    const cdpPort = Number(portLine);
    assert.ok(cdpPort > 0 && wsPathLine.startsWith('/devtools/browser/'));

    const ver = await httpGetJson(cdpPort, '/json/version');
    assert.equal(ver.status, 200);
    assert.ok(String(ver.json?.Browser || '').includes('135.0.7049.95'));

    const list = await httpGetJson(cdpPort, '/json/list');
    assert.equal(list.status, 200);
    assert.equal(list.json.length, 1);

    const ws = new WebSocket(list.json[0].webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    try {
      await cdpCall(ws, 1, 'Page.navigate', { url: 'https://example.com/' });
      const hist = await cdpCall(ws, 2, 'Page.getNavigationHistory');
      assert.equal(hist.entries.length, 2);
      const shot = await cdpCall(ws, 3, 'Page.captureScreenshot', { format: 'jpeg' });
      const jpegBuf = Buffer.from(shot.data, 'base64');
      assert.ok(jpegBuf[0] === 0xff && jpegBuf[1] === 0xd8 && jpegBuf[2] === 0xff, '假桩截图应输出合法 JPEG 字节流');

      // 切换故障模式 screenshot-oversize -> 产出 >2 MiB JPEG
      fs.writeFileSync(statePath, JSON.stringify({ mode: 'screenshot-oversize' }));
      const bigShot = await cdpCall(ws, 4, 'Page.captureScreenshot', { format: 'jpeg' });
      assert.ok(Buffer.from(bigShot.data, 'base64').length > 2 * 1024 * 1024, 'oversize 模式截图应大于 2 MiB');
    } finally {
      ws.close();
    }

    proc.kill('SIGTERM');
    await new Promise((r) => proc.once('exit', r));
    removePid(proc.pid);
    proc = null;

    // 2) 故障模式 exit-immediately：验证非零退出码
    fs.writeFileSync(statePath, JSON.stringify({ mode: 'exit-immediately', exitCode: 42 }));
    const crashProc = spawn(process.execPath, [FAKE_CHROME_SCRIPT, `--user-data-dir=${userDataDir}`], {
      env: { ...process.env, R331B_FAKE_CHROME_STATE: statePath },
      stdio: 'ignore',
    });
    const code = await new Promise((r) => crashProc.once('exit', r));
    assert.equal(code, 42, 'exit-immediately 模式应返回设定退出码');

    // 3) 故障模式 bad-port-file：验证写出受保护端口 6677 供拒绝测试
    fs.rmSync(portFile, { force: true });
    fs.writeFileSync(statePath, JSON.stringify({ mode: 'bad-port-file', spawnHelper: false }));
    proc = spawn(process.execPath, [FAKE_CHROME_SCRIPT, '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`], {
      env: { ...process.env, R331B_FAKE_CHROME_STATE: statePath },
      stdio: 'ignore',
    });
    recordPid('t16-fake-chrome-badport', proc.pid);
    const d2 = Date.now() + 4_000;
    while (!fs.existsSync(portFile) && Date.now() < d2) await sleep(50);
    assert.equal(fs.readFileSync(portFile, 'utf8').trim().split('\n')[0], '6677');
    proc.kill('SIGTERM');
    await new Promise((r) => proc.once('exit', r));
    removePid(proc.pid);
    proc = null;
  } finally {
    if (proc && proc.exitCode === null) {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      removePid(proc.pid);
    }
    rmDirSafe(dir);
  }
});

test('T17 [联动·handoff 模式一/模式二与电脑操控/禁用内置浏览器工具授权边界]（§2.1, §6.3, T16）', async () => {
  // 1) 模式二前置门禁：电脑操控未启用 -> 409 MB_COMPUTER_USE_DISABLED
  const srvCuOff = await startIsolatedServer({ tag: 't17-cu-off', computerUseEnabled: false });
  try {
    const stOff = await srvCuOff.api('GET', '/api/managed-browser/status');
    assert.equal(stOff.status, 200, `GET /status 须返 200，实际 ${stOff.status}: ${stOff.text.slice(0, 140)}`);
    assert.equal(stOff.json?.takeover?.computerUseEnabled, false);

    const hOff = await srvCuOff.api('POST', '/api/managed-browser/handoff', { mode: 'existing', pid: 12345 });
    assert.equal(hOff.status, 409, `电脑操控未启用调 existing handoff 须返 409，实际 ${hOff.status}: ${hOff.text}`);
    assert.equal(hOff.json?.code, 'MB_COMPUTER_USE_DISABLED');
  } finally {
    await srvCuOff.stop();
  }

  // 2) 电脑操控已启用实例：验证禁用工具、模式一桥接开关、模式二授权与 title/url 强制 null
  const srv = await startIsolatedServer({ tag: 't17-cu-on', computerUseEnabled: true });
  const targetPort = await findFreePort();
  const targetSrv = await createLocalTargetServer({ port: targetPort, appPort: srv.port });

  try {
    const token = await srv.getGrantToken();
    assert.ok(typeof token === 'string' && token.length >= 32, '应经公开 /ws 获取 cu:grant-token');

    // 2a) 模式二未授接管权 -> 409 MB_TAKEOVER_CONSENT_REQUIRED
    const hNoConsent = await srv.api('POST', '/api/managed-browser/handoff', { mode: 'existing', pid: 12345 });
    assert.equal(hNoConsent.status, 409, `未授予接管权限须返 409，实际 ${hNoConsent.status}: ${hNoConsent.text}`);
    assert.equal(hNoConsent.json?.code, 'MB_TAKEOVER_CONSENT_REQUIRED');

    // 通过公开电脑操控授权接口授予 browserProfile 权限
    const grantTakeover = await srv.api('POST', '/api/computer-use/grants', { browserProfile: true }, {
      'X-CGUI-Grant-Token': token,
    });
    assert.equal(grantTakeover.status, 200, `授予 browserProfile 权须返 200，实际 ${grantTakeover.status}: ${grantTakeover.text}`);

    const stConsent = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(stConsent.json?.takeover?.takeoverGranted, true);

    // 传入不在运行中外部浏览器列表的伪造 pid -> 400 MB_INVALID_INPUT
    const badPid = await srv.api('POST', '/api/managed-browser/handoff', { mode: 'existing', pid: 99999999 });
    assert.equal(badPid.status, 400, `不在运行列表中的 pid 须返 400，实际 ${badPid.status}: ${badPid.text}`);
    assert.equal(badPid.json?.code, 'MB_INVALID_INPUT');

    // 若当前宿主机观测到运行中的外部浏览器，进一步验证模式二成功且严格返回 title: null, url: null
    const runningExternal = stConsent.json?.takeover?.runningBrowsers?.[0];
    if (runningExternal?.pid) {
      const hExist = await srv.api('POST', '/api/managed-browser/handoff', {
        mode: 'existing',
        pid: runningExternal.pid,
        goal: '帮我检查当前页面订单状态',
      });
      assert.equal(hExist.status, 200, `合规模式二 handoff 须返 200，实际 ${hExist.status}: ${hExist.text}`);
      assert.equal(hExist.json?.mode, 'existing');
      assert.equal(hExist.json?.title, null, '模式二 handoff 必须固定返回 title: null');
      assert.equal(hExist.json?.url, null, '模式二 handoff 必须固定返回 url: null');
      assert.ok(typeof hExist.json?.promptText === 'string' && hExist.json.promptText.length > 0);
    }

    // 2b) 模式一：关闭 aiBridgeEnabled -> 409 MB_AI_BRIDGE_UNAVAILABLE
    await srv.api('POST', '/api/managed-browser/settings', { aiBridgeEnabled: false });
    const hBridgeOff = await srv.api('POST', '/api/managed-browser/handoff', { mode: 'isolated', profileId: 'default' });
    assert.equal(hBridgeOff.status, 409);
    assert.equal(hBridgeOff.json?.code, 'MB_AI_BRIDGE_UNAVAILABLE');

    // 重新开启 aiBridgeEnabled，未启动浏览器 -> 409 MB_BROWSER_NOT_RUNNING
    await srv.api('POST', '/api/managed-browser/settings', { aiBridgeEnabled: true });
    const hNotRun = await srv.api('POST', '/api/managed-browser/handoff', { mode: 'isolated', profileId: 'default' });
    assert.equal(hNotRun.status, 409);
    assert.equal(hNotRun.json?.code, 'MB_BROWSER_NOT_RUNNING');

    // 启动浏览器后模式一 handoff 成功
    const launched = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      url: `${targetSrv.baseURL}/page-a`,
    });
    assert.equal(launched.status, 200);

    const hIso = await srv.api('POST', '/api/managed-browser/handoff', {
      mode: 'isolated',
      profileId: 'default',
      goal: '提取本页主要标题',
    });
    assert.equal(hIso.status, 200, `运行中模式一 handoff 须返 200，实际 ${hIso.status}: ${hIso.text}`);
    assert.equal(hIso.json?.ok, true);
    assert.equal(hIso.json?.mode, 'isolated');
    assert.ok(typeof hIso.json?.promptText === 'string' && hIso.json.promptText.includes('提取本页主要标题'));
    assert.ok(String(hIso.json?.url || '').includes('/page-a'));

    // 2c) 开启「禁用内置浏览器工具」-> 两模式一律返 409 MB_BROWSER_TOOLS_DISABLED
    const disableTools = await srv.api('POST', '/api/computer-use/grants', { disableBrowserTools: true });
    assert.equal(disableTools.status, 200);

    const stDis = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(stDis.json?.takeover?.browserToolsDisabled, true);

    for (const body of [
      { mode: 'isolated', profileId: 'default' },
      { mode: 'existing', pid: runningExternal?.pid || 12345 },
    ]) {
      const r = await srv.api('POST', '/api/managed-browser/handoff', body);
      assert.equal(r.status, 409, `禁用内置浏览器工具后 handoff(${body.mode}) 须返 409，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'MB_BROWSER_TOOLS_DISABLED');
    }
  } finally {
    await srv.stop();
    await targetSrv.close();
    releasePort(targetPort);
  }
});
