// r338 黑盒验收（四）：embedded ↔ window 无损 switch-mode、Cookie/标签/tabIdMap 保留、WS 上行门禁、并发 409 矩阵与相邻回归（T14–T17）
// 依据：.devflow/r338-unified-embedded-browser-接口.md（§1.1, §2.3, §2.4, §2.5, §3.3, §3.4, §4.2）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertErrorJson,
  assertNoStoreJson,
  connectCanvasWs,
  parseCgbfFrame,
  sleep,
  startIsolatedServer,
} from './helpers/harness.mjs';
import { createTargetServer } from './helpers/target-server.mjs';

const srv = await startIsolatedServer({ tag: 'api04-switch' });
const target = await createTargetServer();

after(async () => {
  await target.close();
  await srv.stop();
});

async function openAuthedCanvas() {
  const tkRes = await srv.api('POST', '/api/managed-browser/canvas/ticket', { profileId: 'default' }, { Origin: srv.baseURL });
  assert.equal(tkRes.status, 200, `领票须返 200，实际 ${tkRes.status}: ${tkRes.text}`);
  const ws = await connectCanvasWs(srv.port, { origin: srv.baseURL });
  ws.sendJson({ type: 'auth', ticket: tkRes.json.ticket });
  await ws.nextJson((m) => m.type === 'ready', 6_000);
  return ws;
}

test('T14 [模式切换·embedded ↔ window 无损保留多标签顺序、原激活页、持久/Session/HttpOnly/SameSite Cookie、localStorage 与 tabIdMap]（§2.4, §3.3）', async () => {
  target.clearEvents();
  const launched = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    mode: 'embedded',
    url: `${target.baseURL}/cookie-page`,
  });
  assert.equal(launched.status, 200, `launch 须返 200，实际 ${launched.status}: ${launched.text}`);
  const oldPid = launched.json.pid;

  let ws = null;
  try {
    // 等待页面写入 Cookie 与 localStorage
    await sleep(400);
    const tListBefore1 = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json.tabs;
    assert.equal(tListBefore1.length, 1);
    const oldTab1 = tListBefore1[0].tabId;

    // 新开第 2 个标签页 /page-b，然后显式激活回 Tab1（验证原激活页精确恢复）
    const newTab = await srv.api('POST', '/api/managed-browser/tabs/new', {
      profileId: 'default',
      url: `${target.baseURL}/page-b`,
    });
    assert.equal(newTab.status, 200);
    const oldTab2 = newTab.json.tab.tabId;

    const act1 = await srv.api('POST', '/api/managed-browser/tabs/activate', {
      profileId: 'default',
      tabId: oldTab1,
    });
    assert.equal(act1.status, 200);

    // 建立在线画布 WS，验证 switch-mode 期间绝不收到 4410 断开
    ws = await openAuthedCanvas();
    const fBefore = await ws.nextFrame(null, 8_000);
    ws.sendJson({ type: 'frame_ack', seq: parseCgbfFrame(fBefore).seq });

    // 1) 切至 window 模式
    const swToWin = await srv.api('POST', '/api/managed-browser/switch-mode', {
      profileId: 'default',
      mode: 'window',
    });
    assert.equal(swToWin.status, 200, `switch-mode(window) 须返 200，实际 ${swToWin.status}: ${swToWin.text}`);
    assertNoStoreJson(swToWin, 'switch-mode window');
    assert.equal(swToWin.json?.ok, true);
    assert.equal(swToWin.json?.mode, 'window');
    assert.equal(swToWin.json?.switched, true);
    assert.notEqual(swToWin.json?.pid, oldPid);
    assert.equal(swToWin.json?.tabCount, 2, '切换后应精确保留 2 个标签页，无多余空白页');

    const map1 = swToWin.json?.tabIdMap || {};
    assert.ok(map1[oldTab1] && map1[oldTab2], `tabIdMap 应包含全部旧->新映射，实际 ${JSON.stringify(map1)}`);
    assert.equal('null' in map1, false, 'tabIdMap 不得包含 "null" 键');
    assert.equal(swToWin.json?.activeTabId, map1[oldTab1], '切换后应显式切回原激活标签页 Tab1');

    // 在线 WS 必须保持连接，且收到 mode_switching -> mode_switched
    assert.equal(ws.closed, null, '正常 switch-mode 期间在线画布 WS 不得被断开（严禁 4410）');
    const evSwitching1 = await ws.nextJson((m) => m.type === 'mode_switching', 4_000);
    assert.equal(evSwitching1.targetMode, 'window');
    const evSwitched1 = await ws.nextJson((m) => m.type === 'mode_switched', 4_000);
    assert.equal(evSwitched1.mode, 'window');
    assert.equal(evSwitched1.tabId, map1[oldTab1]);

    // 校验标签页顺序完整保留
    const tabsInWin = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json.tabs;
    assert.equal(tabsInWin.length, 2);
    assert.ok(tabsInWin[0].url.includes('/cookie-page'), `第 1 标签应仍为 /cookie-page，实际 ${tabsInWin[0].url}`);
    assert.ok(tabsInWin[1].url.includes('/page-b'), `第 2 标签应仍为 /page-b，实际 ${tabsInWin[1].url}`);
    assert.equal(tabsInWin.find((t) => t.active)?.tabId, map1[oldTab1]);

    // 2) 同模式幂等切换 -> 200 switched:false
    const swIdem = await srv.api('POST', '/api/managed-browser/switch-mode', {
      profileId: 'default',
      mode: 'window',
    });
    assert.equal(swIdem.status, 200);
    assert.equal(swIdem.json?.switched, false);

    // 3) 再切回 embedded 模式 -> 同样保留标签、tabIdMap，且在线 WS 自动恢复推帧
    const swToEmb = await srv.api('POST', '/api/managed-browser/switch-mode', {
      profileId: 'default',
      mode: 'embedded',
    });
    assert.equal(swToEmb.status, 200, `switch-mode(embedded) 须返 200，实际 ${swToEmb.status}: ${swToEmb.text}`);
    assert.equal(swToEmb.json?.mode, 'embedded');
    assert.equal(swToEmb.json?.switched, true);
    assert.equal(swToEmb.json?.tabCount, 2);
    assert.equal(ws.closed, null, '切回 embedded 时在线 WS 同样不得断开');
    const evSwitched2 = await ws.nextJson((m) => m.type === 'mode_switched' && m.mode === 'embedded', 5_000);
    assert.equal(evSwitched2.mode, 'embedded');

    const prevFrameCount = ws.binaryFrames.length;
    // 导航至 /echo-cookies，同时触发画面更新与服务端 Cookie + localStorage 核验
    const navEcho = await srv.api('POST', '/api/managed-browser/navigate', {
      profileId: 'default',
      url: `${target.baseURL}/echo-cookies`,
    });
    assert.equal(navEcho.status, 200);

    // 核验切回 embedded 后画面推流恢复
    const resumedFrame = await ws.nextFrame(() => ws.binaryFrames.length > prevFrameCount, 8_000);
    assert.ok(parseCgbfFrame(resumedFrame).seq >= 1, '切回 embedded 后应自动恢复 CGBF 画面推流');

    // 核验全部 Cookie（持久、内存 Session、HttpOnly、SameSite=Lax/Strict）与 localStorage 完整保留
    const end = Date.now() + 5_000;
    while (Date.now() < end && !target.interactions.some((e) => e.kind === 'echo')) {
      await sleep(80);
    }
    const echo = target.interactions.find((e) => e.kind === 'echo');
    assert.ok(echo, '应收到 /echo-cookies 回报');
    assert.ok(echo.cookie.includes('r338_persist=p_val_1'), `持久化 Cookie 须保留，实际 "${echo.cookie}"`);
    assert.ok(echo.cookie.includes('r338_session=s_val_2'), `内存 Session Cookie 须保留，实际 "${echo.cookie}"`);
    assert.ok(echo.cookie.includes('r338_http=h_val_3'), `HttpOnly + SameSite=Lax Cookie 须保留，实际 "${echo.cookie}"`);
    assert.ok(echo.cookie.includes('r338_strict=st_val_4'), `SameSite=Strict Cookie 须保留，实际 "${echo.cookie}"`);
    assert.equal(echo.ls, 'ls_preserved_ok', `localStorage 须保留，实际 "${echo.ls}"`);
  } finally {
    if (ws) ws.terminate();
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
  }
});

test('T15 [模式切换·window 态画布 WS 上行门禁 MB_MODE_MISMATCH 与仅允许 frame_ack/pause]（§2.4, §3.4）', async () => {
  const launched = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    mode: 'window',
    url: `${target.baseURL}/page-a`,
  });
  assert.equal(launched.status, 200);

  let ws = null;
  try {
    ws = await openAuthedCanvas();
    const ready = ws.jsonMessages.find((m) => m.type === 'ready');
    assert.equal(ready?.mode, 'window');

    // window 模式下拒绝全部交互/探测/视口/恢复上行控制消息 -> MB_MODE_MISMATCH
    const rejectedMsgs = [
      { type: 'mouse', action: 'move', x: 50, y: 50 },
      { type: 'key', action: 'down', key: 'a' },
      { type: 'text', text: 'abc' },
      { type: 'inspect', seq: 1, x: 50, y: 50 },
      { type: 'inspect_selection', seq: 2 },
      { type: 'viewport', width: 800, height: 600, dpr: 1, mobile: false },
      { type: 'resume' },
    ];
    for (const payload of rejectedMsgs) {
      ws.sendJson(payload);
      const err = await ws.nextJson((m) => m.type === 'error', 4_000);
      assert.equal(err.code, 'MB_MODE_MISMATCH', `window 态发送 ${payload.type} 须返 MB_MODE_MISMATCH，实际 ${JSON.stringify(err)}`);
    }

    // frame_ack 与 pause 在 window 态放行，不得报错或断连
    const errCountBefore = ws.jsonMessages.filter((m) => m.type === 'error').length;
    ws.sendJson({ type: 'frame_ack', seq: 1 });
    ws.sendJson({ type: 'pause' });
    await sleep(300);
    assert.equal(ws.closed, null, 'window 态发 frame_ack / pause 不得关闭 WS');
    assert.equal(
      ws.jsonMessages.filter((m) => m.type === 'error').length,
      errCountBefore,
      'window 态发 frame_ack / pause 不得返回错误',
    );
  } finally {
    if (ws) ws.terminate();
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
  }
});

test('T16 [模式切换·switching 态并发 409 矩阵（status 200 / 控制 409 / 异档案 409 / close 截停 MB_MODE_SWITCH_CANCELLED）]（§2.3–§2.5, §3.4）', async () => {
  const launched = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    mode: 'embedded',
    url: `${target.baseURL}/page-a`,
  });
  assert.equal(launched.status, 200);

  let ws = null;
  try {
    ws = await openAuthedCanvas();

    // 1) 发起 switch-mode，一旦收到 WS mode_switching（严格处于 switching 状态窗口），立即并发探测全部并发门禁
    const swPromise = srv.api('POST', '/api/managed-browser/switch-mode', {
      profileId: 'default',
      mode: 'window',
    });
    await ws.nextJson((m) => m.type === 'mode_switching', 6_000);

    // 立即并发探测：status / 重入 switch-mode / tabs/new / navigate / canvas/ticket / 异 profileId launch / WS 上行
    ws.sendJson({ type: 'mouse', action: 'move', x: 20, y: 20 });
    const [stRes, reSwitch, newTabRes, navRes, tkRes, otherLaunch] = await Promise.all([
      srv.api('GET', '/api/managed-browser/status'),
      srv.api('POST', '/api/managed-browser/switch-mode', { profileId: 'default', mode: 'embedded' }),
      srv.api('POST', '/api/managed-browser/tabs/new', { profileId: 'default', url: `${target.baseURL}/page-b` }),
      srv.api('POST', '/api/managed-browser/navigate', { profileId: 'default', url: `${target.baseURL}/page-b` }),
      srv.api('POST', '/api/managed-browser/canvas/ticket', { profileId: 'default' }),
      srv.api('POST', '/api/managed-browser/launch', { profileId: 'work2', mode: 'embedded' }),
    ]);

    const swResult = await swPromise;
    assert.equal(swResult.status, 200, `首个 switch-mode 须完成返 200，实际 ${swResult.status}: ${swResult.text}`);

    // status 始终 200（命中 switching 窗口时 state === 'switching' && debugReady === false）
    assert.equal(stRes.status, 200);
    if (stRes.json?.instance?.state === 'switching') {
      assert.equal(stRes.json.instance.running, true);
      assert.equal(stRes.json.instance.debugReady, false);
      assert.equal(stRes.json.instance.targetMode, 'window');
    }

    // 重入 switch-mode / tabs/new / navigate / canvas/ticket 命中 switching 窗口须返 409 MB_MODE_SWITCH_IN_PROGRESS
    assertErrorJson(reSwitch, 409, 'MB_MODE_SWITCH_IN_PROGRESS', 'switching 期间重入 switch-mode');
    assertErrorJson(newTabRes, 409, 'MB_MODE_SWITCH_IN_PROGRESS', 'switching 期间 tabs/new');
    assertErrorJson(navRes, 409, 'MB_MODE_SWITCH_IN_PROGRESS', 'switching 期间 navigate');
    assertErrorJson(tkRes, 409, 'MB_MODE_SWITCH_IN_PROGRESS', 'switching 期间 canvas/ticket');

    // 异 profileId launch 须返 409 MB_INSTANCE_LIMIT_REACHED
    assertErrorJson(otherLaunch, 409, 'MB_INSTANCE_LIMIT_REACHED', 'switching 期间异 profileId launch');

    // WS 在 switching 期间上行 mouse 须收到 MB_MODE_SWITCH_IN_PROGRESS（若已切完则为 MB_MODE_MISMATCH）
    const wsErr = await ws.nextJson((m) => m.type === 'error', 4_000);
    assert.ok(
      wsErr.code === 'MB_MODE_SWITCH_IN_PROGRESS' || wsErr.code === 'MB_MODE_MISMATCH',
      `switching 期间 WS mouse 须返 MB_MODE_SWITCH_IN_PROGRESS，实际 ${JSON.stringify(wsErr)}`,
    );

    // 2) 切换期间被并发 POST /close 截停取消 -> 409 MB_MODE_SWITCH_CANCELLED，WS 不推送 mode_switched 而以 4410 关闭
    const swCancelPromise = srv.api('POST', '/api/managed-browser/switch-mode', {
      profileId: 'default',
      mode: 'embedded',
    });
    await ws.nextJson((m) => m.type === 'mode_switching' && m.targetMode === 'embedded', 6_000);
    const closePromise = srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });

    const [swCancelRes, closeRes] = await Promise.all([swCancelPromise, closePromise]);
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.json?.closed, true);
    assertErrorJson(swCancelRes, 409, 'MB_MODE_SWITCH_CANCELLED', 'switching 中被 close 截停须返 409 MB_MODE_SWITCH_CANCELLED');

    const closedEvt = await ws.waitClose(6_000);
    assert.equal(closedEvt.code, 4410, `close 截停后画布连接须以 4410 关闭，实际 ${closedEvt.code}`);
    assert.equal(
      ws.jsonMessages.some((m) => m.type === 'mode_switched' && m.mode === 'embedded'),
      false,
      '被 close 截停的切换不得推送 mode_switched',
    );
    const stFinal = await srv.api('GET', '/api/managed-browser/status');
    assert.equal(stFinal.json?.instance?.state, 'idle');
  } finally {
    if (ws) ws.terminate();
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
  }
});

test('T17 [相邻回归·保留全部既有受管接口与本地 web-preview 会话契约零破坏]（§1.1, §4.2）', async () => {
  // 1) 本地直连 web-preview 会话创建/销毁无回归
  const pv = await srv.api('POST', '/api/web-preview/session', { url: `${target.baseURL}/page-a` });
  assert.equal(pv.status, 200);
  assertNoStoreJson(pv, 'web-preview session');
  assert.equal(pv.json?.ok, true);
  assert.ok(pv.json?.proxyOrigin);
  const pvDel = await srv.api('DELETE', '/api/web-preview/session');
  assert.equal(pvDel.status, 200);

  // 2) 受管浏览器保留能力端点全部可用且带 no-store
  for (const [m, p] of [
    ['GET', '/api/managed-browser/browsers'],
    ['GET', '/api/managed-browser/import/sources'],
    ['GET', '/api/managed-browser/settings'],
    ['GET', '/api/managed-browser/runtime/progress'],
  ]) {
    const r = await srv.api(m, p);
    assert.equal(r.status, 200, `${m} ${p} 须返 200，实际 ${r.status}: ${r.text}`);
    assertNoStoreJson(r, `${m} ${p}`);
    assert.equal(r.json?.ok, true);
  }

  // 3) 启动后验证 AI handoff 与末页保护仍正常
  const launched = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    mode: 'embedded',
    url: `${target.baseURL}/page-a`,
  });
  assert.equal(launched.status, 200);
  try {
    const handoff = await srv.api('POST', '/api/managed-browser/handoff', {
      mode: 'isolated',
      profileId: 'default',
    });
    assert.equal(handoff.status, 200, `handoff 须返 200，实际 ${handoff.status}: ${handoff.text}`);
    assertNoStoreJson(handoff, 'handoff');
    assert.equal(handoff.json?.ok, true);

    const tabs = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json.tabs;
    const closeLast = await srv.api('POST', '/api/managed-browser/tabs/close', {
      profileId: 'default',
      tabId: tabs[0].tabId,
    });
    assert.equal(closeLast.status, 200);
    assert.equal(closeLast.json?.browserClosed, false);
    assert.equal(closeLast.json?.tabCount, 1);
  } finally {
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
  }
});
