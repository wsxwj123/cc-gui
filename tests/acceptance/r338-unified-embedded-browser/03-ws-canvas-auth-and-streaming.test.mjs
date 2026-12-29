// r338 黑盒验收（三）：一次性画布票据鉴权、WS 握手门禁、CGBF 帧流、单活跃 4409、键鼠/IME/视口与探测脱敏（T10–T13）
// 依据：.devflow/r338-unified-embedded-browser-接口.md（§2.5, §3.1–§3.4）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertErrorJson,
  assertNoStoreJson,
  connectCanvasWs,
  parseCgbfFrame,
  rawWsUpgrade,
  sleep,
  startIsolatedServer,
} from './helpers/harness.mjs';
import { createTargetServer } from './helpers/target-server.mjs';

const HEX64_RE = /^[0-9a-f]{64}$/;

const srv = await startIsolatedServer({ tag: 'api03-ws' });
const target = await createTargetServer({ withSubframeServer: true });

after(async () => {
  await target.close();
  await srv.stop();
});

async function issueTicket(origin = undefined) {
  const headers = origin ? { Origin: origin } : {};
  const r = await srv.api('POST', '/api/managed-browser/canvas/ticket', { profileId: 'default' }, headers);
  assert.equal(r.status, 200, `签发画布票据须返 200，实际 ${r.status}: ${r.text}`);
  assertNoStoreJson(r, 'canvas/ticket');
  assert.equal(r.json?.ok, true);
  assert.match(String(r.json?.ticket || ''), HEX64_RE, 'ticket 须为 64 位小写十六进制串');
  assert.equal(r.json?.expiresInMs, 15_000, 'expiresInMs 须为 15000');
  assert.equal(r.json?.wsPath, '/ws/managed-browser', 'wsPath 须为 /ws/managed-browser');
  return r.json.ticket;
}

test('T10 [画布鉴权·一次性 64hex 票据、Origin 强绑定、WS 握手 400/403/404/429、防重放、3s 超时与关闭作废]（§2.5, §3.1, §3.2）', async () => {
  // 1) 未运行态领票 -> 409 MB_BROWSER_NOT_RUNNING
  const idleTk = await srv.api('POST', '/api/managed-browser/canvas/ticket', { profileId: 'default' });
  assertErrorJson(idleTk, 409, 'MB_BROWSER_NOT_RUNNING', '未运行领票');

  // 启动 embedded 实例
  const launched = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    mode: 'embedded',
    url: `${target.baseURL}/page-a`,
  });
  assert.equal(launched.status, 200, `launch 须返 200，实际 ${launched.status}: ${launched.text}`);

  const pvSession = await srv.api('POST', '/api/web-preview/session', { url: `${target.baseURL}/page-a` });
  const proxyOrigin = pvSession.json?.proxyOrigin;

  try {
    // 2) HTTP Upgrade 握手门禁：400 / 403 / 404
    for (const qKey of ['ticket', 'token', 'wt', 'grant']) {
      const r400 = await rawWsUpgrade(srv.port, {
        rawRequestTarget: `/ws/managed-browser?${qKey}=deadbeef`,
      });
      r400.close();
      assert.equal(r400.status, 400, `URL 含 ?${qKey}= 须返 HTTP 400，实际 ${r400.status}`);
    }

    const r404 = await rawWsUpgrade(srv.port, { rawRequestTarget: '/ws/managed-browser/nonexistent' });
    r404.close();
    assert.equal(r404.status, 404, `未知 WS 路径须返 HTTP 404，实际 ${r404.status}`);

    // 非回环 Host（DNS 重绑定）、跨站/异端口/预览代理源 Origin、非法 Sec-Fetch-Site -> HTTP 403
    const forbiddenUpgrades = [
      { label: 'DNS rebinding Host', opts: { hostHeader: `evil.example:${srv.port}` } },
      { label: '跨站 Origin', opts: { headers: { Origin: 'https://evil.example' } } },
      { label: '异端口 Origin', opts: { headers: { Origin: `http://127.0.0.1:${target.port}` } } },
      ...(proxyOrigin ? [{ label: '本地预览代理 Origin', opts: { headers: { Origin: proxyOrigin } } }] : []),
      { label: 'Sec-Fetch-Site: cross-site', opts: { headers: { 'Sec-Fetch-Site': 'cross-site' } } },
      { label: 'Sec-Fetch-Site: same-site', opts: { headers: { 'Sec-Fetch-Site': 'same-site' } } },
    ];
    for (const item of forbiddenUpgrades) {
      const r403 = await rawWsUpgrade(srv.port, item.opts);
      r403.close();
      assert.equal(r403.status, 403, `${item.label} 握手须返 HTTP 403，实际 ${r403.status}`);
    }

    // 3) 全局未认证并发握手上限 4：第 5 条必须返 HTTP 429
    const pending = [];
    try {
      for (let i = 0; i < 4; i += 1) {
        const c = await connectCanvasWs(srv.port, { origin: srv.baseURL });
        assert.equal(c.upgraded, true, `第 ${i + 1} 条未认证握手应成功升级 101`);
        pending.push(c);
      }
      const fifth = await rawWsUpgrade(srv.port, { headers: { Origin: srv.baseURL } });
      fifth.close();
      assert.equal(fifth.status, 429, `第 5 条并发未认证握手须返 HTTP 429，实际 ${fifth.status}`);
    } finally {
      for (const c of pending) c.terminate();
      await sleep(150);
    }

    // 4) 待认证静默态零帧 + 首帧非 auth / 伪造票据 -> error(MB_CANVAS_UNAUTHORIZED) + 4401
    {
      const c = await connectCanvasWs(srv.port, { origin: srv.baseURL });
      assert.equal(c.upgraded, true);
      await sleep(250);
      assert.equal(c.binaryFrames.length, 0, '未认证前严禁推送任何画面帧');
      c.sendJson({ type: 'pause' });
      const errMsg = await c.nextJson((m) => m.type === 'error', 4_000);
      assert.equal(errMsg.code, 'MB_CANVAS_UNAUTHORIZED');
      const closed = await c.waitClose(4_000);
      assert.equal(closed.code, 4401, `首帧非 auth 须以 4401 关闭，实际 ${closed.code}`);
    }

    {
      const c = await connectCanvasWs(srv.port, { origin: srv.baseURL });
      c.sendJson({ type: 'auth', ticket: 'f'.repeat(64) });
      const errMsg = await c.nextJson((m) => m.type === 'error', 4_000);
      assert.equal(errMsg.code, 'MB_CANVAS_UNAUTHORIZED');
      const closed = await c.waitClose(4_000);
      assert.equal(closed.code, 4401, `伪造票据须以 4401 关闭，实际 ${closed.code}`);
    }

    // 5) Origin 强绑定：带 Origin 签发但无 Origin 连接 -> 4401；无 Origin 签发但带 Origin 连接 -> 4401
    {
      const tkWithOrigin = await issueTicket(srv.baseURL);
      const cNoOrigin = await connectCanvasWs(srv.port, { origin: null });
      cNoOrigin.sendJson({ type: 'auth', ticket: tkWithOrigin });
      const errMsg = await cNoOrigin.nextJson((m) => m.type === 'error', 4_000);
      assert.equal(errMsg.code, 'MB_CANVAS_UNAUTHORIZED');
      const closed = await cNoOrigin.waitClose(4_000);
      assert.equal(closed.code, 4401, '带 Origin 签发、无 Origin 握手须拒 4401');
    }
    {
      const tkNoOrigin = await issueTicket(undefined);
      const cWithOrigin = await connectCanvasWs(srv.port, { origin: srv.baseURL });
      cWithOrigin.sendJson({ type: 'auth', ticket: tkNoOrigin });
      const errMsg = await cWithOrigin.nextJson((m) => m.type === 'error', 4_000);
      assert.equal(errMsg.code, 'MB_CANVAS_UNAUTHORIZED');
      const closed = await cWithOrigin.waitClose(4_000);
      assert.equal(closed.code, 4401, '无 Origin 签发、带 Origin 握手须拒 4401');
    }

    // 6) 3000ms 超时未发 auth -> error(MB_CANVAS_UNAUTHORIZED) + 4401
    {
      const cTimeout = await connectCanvasWs(srv.port, { origin: srv.baseURL });
      const errMsg = await cTimeout.nextJson((m) => m.type === 'error', 6_000);
      assert.equal(errMsg.code, 'MB_CANVAS_UNAUTHORIZED');
      const closed = await cTimeout.waitClose(4_000);
      assert.equal(closed.code, 4401, `3s 未认证超时须以 4401 关闭，实际 ${closed.code}`);
    }

    // 7) 有效票据首帧认证成功 -> 同一票据重放被拒 4401
    {
      const tk = await issueTicket(srv.baseURL);
      const c1 = await connectCanvasWs(srv.port, { origin: srv.baseURL });
      c1.sendJson({ type: 'auth', ticket: tk });
      const ready = await c1.nextJson((m) => m.type === 'ready', 6_000);
      assert.equal(ready.profileId, 'default');
      assert.equal(ready.mode, 'embedded');
      assert.ok(ready.tabId, 'ready 应返回 tabId');

      const cReplay = await connectCanvasWs(srv.port, { origin: srv.baseURL });
      cReplay.sendJson({ type: 'auth', ticket: tk });
      const errReplay = await cReplay.nextJson((m) => m.type === 'error', 4_000);
      assert.equal(errReplay.code, 'MB_CANVAS_UNAUTHORIZED');
      const closedReplay = await cReplay.waitClose(4_000);
      assert.equal(closedReplay.code, 4401, '重复使用票据须拒 4401');
      c1.close();
      await sleep(100);
    }

    // 8) 领一张未消费票据后关闭浏览器 -> 票据立即作废（重启后再消费仍 4401）
    const staleTk = await issueTicket(srv.baseURL);
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'embedded',
      url: `${target.baseURL}/page-a`,
    });
    {
      const cStale = await connectCanvasWs(srv.port, { origin: srv.baseURL });
      cStale.sendJson({ type: 'auth', ticket: staleTk });
      const errStale = await cStale.nextJson((m) => m.type === 'error', 4_000);
      assert.equal(errStale.code, 'MB_CANVAS_UNAUTHORIZED');
      const closedStale = await cStale.waitClose(4_000);
      assert.equal(closedStale.code, 4401, '关闭实例后旧未消费票据须已作废并返 4401');
    }
  } finally {
    await srv.api('DELETE', '/api/web-preview/session').catch(() => {});
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
  }
});

test('T11 [画布推流·CGBF 24B 帧头/JPEG SOI、frame_ack 递增、pause/resume、单活跃连接 4409 与关闭 4410]（§3.2–§3.4）', async () => {
  const launched = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    mode: 'embedded',
    url: `${target.baseURL}/interactive`,
  });
  assert.equal(launched.status, 200);

  let c1 = null;
  let c2 = null;
  try {
    // 1) 建连并校验首帧 CGBF 二进制协议
    const tk1 = await issueTicket(srv.baseURL);
    c1 = await connectCanvasWs(srv.port, { origin: srv.baseURL });
    c1.sendJson({ type: 'auth', ticket: tk1 });
    const ready1 = await c1.nextJson((m) => m.type === 'ready', 6_000);
    assert.equal(ready1.mode, 'embedded');
    assert.ok(ready1.viewport && ready1.viewport.width >= 320 && ready1.viewport.height >= 240);

    const rawF1 = await c1.nextFrame(null, 10_000);
    const f1 = parseCgbfFrame(rawF1);
    assert.ok(f1.seq >= 1, `首帧 seq 须 >= 1，实际 ${f1.seq}`);
    assert.ok(f1.deviceWidth >= 320 && f1.deviceHeight >= 240);
    assert.ok(Number.isFinite(f1.scrollOffsetX) && Number.isFinite(f1.scrollOffsetY) && Number.isFinite(f1.pageScaleFactor));
    c1.sendJson({ type: 'frame_ack', seq: f1.seq });

    // 触发页面视觉变化（点击计数按钮）确认后续帧 seq 单调递增
    c1.sendJson({ type: 'mouse', action: 'down', x: 120, y: 64, button: 'left', clickCount: 1 });
    c1.sendJson({ type: 'mouse', action: 'up', x: 120, y: 64, button: 'left', clickCount: 1 });
    const rawF2 = await c1.nextFrame((b) => parseCgbfFrame(b).seq > f1.seq, 8_000);
    const f2 = parseCgbfFrame(rawF2);
    assert.ok(f2.seq > f1.seq, `帧 seq 须严格递增: ${f2.seq} > ${f1.seq}`);
    c1.sendJson({ type: 'frame_ack', seq: f2.seq });

    // 2) pause 停止推流，resume 恢复推流
    c1.sendJson({ type: 'pause' });
    await sleep(300);
    const countAfterPause = c1.binaryFrames.length;
    await sleep(500);
    assert.equal(c1.binaryFrames.length, countAfterPause, 'pause 后静默期间不应继续推帧');

    c1.sendJson({ type: 'resume' });
    c1.sendJson({ type: 'mouse', action: 'down', x: 120, y: 64, button: 'left', clickCount: 1 });
    c1.sendJson({ type: 'mouse', action: 'up', x: 120, y: 64, button: 'left', clickCount: 1 });
    const rawF3 = await c1.nextFrame((b) => parseCgbfFrame(b).seq > f2.seq, 8_000);
    assert.ok(parseCgbfFrame(rawF3).seq > f2.seq, 'resume 后应恢复推送新帧');

    // 3) 单活跃画布连接上限 = 1：c2 认证通过后 c1 立即收到 4409 被顶替，且 c2 推流不受 c1 关闭回调干扰
    const tk2 = await issueTicket(srv.baseURL);
    c2 = await connectCanvasWs(srv.port, { origin: srv.baseURL });
    c2.sendJson({ type: 'auth', ticket: tk2 });
    const ready2 = await c2.nextJson((m) => m.type === 'ready', 6_000);
    assert.equal(ready2.profileId, 'default');

    const c1Closed = await c1.waitClose(5_000);
    assert.equal(c1Closed.code, 4409, `旧活跃连接被顶替须收到关闭码 4409，实际 ${c1Closed.code}`);

    const c2Frame = parseCgbfFrame(await c2.nextFrame(null, 8_000));
    assert.ok(c2Frame.seq >= 1, '新活跃连接 c2 应持续正常收帧');
    c2.sendJson({ type: 'frame_ack', seq: c2Frame.seq });

    // 4) 主动关闭实例 -> c2 收到关闭码 4410
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    const c2Closed = await c2.waitClose(6_000);
    assert.equal(c2Closed.code, 4410, `实例关闭时在线画布须收到关闭码 4410，实际 ${c2Closed.code}`);
  } finally {
    if (c1) c1.terminate();
    if (c2) c2.terminate();
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
  }
});

test('T12 [画布交互·viewport 调整、键鼠/滚轮、中文 IME 单通道不双输、标签同步、非法输入与限流]（§3.3–§3.4）', async () => {
  target.clearEvents();
  const launched = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    mode: 'embedded',
    url: `${target.baseURL}/interactive`,
  });
  assert.equal(launched.status, 200);

  let ws = null;
  try {
    const tk = await issueTicket(srv.baseURL);
    ws = await connectCanvasWs(srv.port, { origin: srv.baseURL });
    ws.sendJson({ type: 'auth', ticket: tk });
    await ws.nextJson((m) => m.type === 'ready', 6_000);

    // 1) viewport 调整：设置 900×700 dpr=1，验证下行 CGBF 逻辑尺寸同步更新
    ws.sendJson({ type: 'viewport', width: 900, height: 700, dpr: 1, mobile: false });
    const sizedFrame = await ws.nextFrame((b) => {
      const f = parseCgbfFrame(b);
      return f.deviceWidth === 900 && f.deviceHeight === 700;
    }, 10_000);
    ws.sendJson({ type: 'frame_ack', seq: parseCgbfFrame(sizedFrame).seq });

    // 2) 鼠标点击 #counter-btn (left:40, top:40, 180×48 -> center 130, 64)
    ws.sendJson({ type: 'mouse', action: 'move', x: 130, y: 64 });
    ws.sendJson({ type: 'mouse', action: 'down', x: 130, y: 64, button: 'left', clickCount: 1 });
    ws.sendJson({ type: 'mouse', action: 'up', x: 130, y: 64, button: 'left', clickCount: 1 });
    {
      const end = Date.now() + 5_000;
      while (Date.now() < end && !target.interactions.some((e) => e.kind === 'click' && e.count >= 1)) {
        await sleep(80);
      }
      assert.ok(
        target.interactions.some((e) => e.kind === 'click' && e.count === 1),
        `点击画布按钮应触发页面 click count=1，实测 events=${JSON.stringify(target.interactions)}`,
      );
    }

    // 3) 点击焦点输入框 #text-input (left:40, top:110, 280×42 -> center 140, 131) 并发送中文 text 单通道输入
    ws.sendJson({ type: 'mouse', action: 'down', x: 140, y: 131, button: 'left', clickCount: 1 });
    ws.sendJson({ type: 'mouse', action: 'up', x: 140, y: 131, button: 'left', clickCount: 1 });
    await sleep(150);
    ws.sendJson({ type: 'text', text: '你好世界_R338测试' });
    {
      const end = Date.now() + 5_000;
      while (Date.now() < end && !target.interactions.some((e) => e.kind === 'input')) {
        await sleep(80);
      }
      const inputEvents = target.interactions.filter((e) => e.kind === 'input');
      assert.ok(inputEvents.length > 0, 'text 指令应触发页面 input 事件');
      const lastVal = inputEvents[inputEvents.length - 1].value;
      assert.equal(lastVal, '你好世界_R338测试', `中文单通道上屏严禁双输或截断，实际 "${lastVal}"`);
    }

    // 4) 白名单 key commands 放行，非法 commands / 非法数值 / 客户端二进制帧 -> MB_INVALID_INPUT
    ws.sendJson({ type: 'key', action: 'down', key: 'a', modifiers: 4, commands: ['SelectAll'] });
    ws.sendJson({ type: 'key', action: 'up', key: 'a', modifiers: 4 });

    ws.sendJson({ type: 'key', action: 'down', key: 'a', commands: ['NotInWhitelist'] });
    const badCmdErr = await ws.nextJson((m) => m.type === 'error', 4_000);
    assert.equal(badCmdErr.code, 'MB_INVALID_INPUT', '非法 key.commands 须返 MB_INVALID_INPUT');

    ws.sendJson({ type: 'mouse', action: 'move', x: 'NaN', y: 10 });
    const badNumErr = await ws.nextJson((m) => m.type === 'error', 4_000);
    assert.equal(badNumErr.code, 'MB_INVALID_INPUT', '非有限数值须返 MB_INVALID_INPUT');

    ws.sendBinary(Buffer.from([1, 2, 3, 4]));
    const binErr = await ws.nextJson((m) => m.type === 'error', 4_000);
    assert.equal(binErr.code, 'MB_INVALID_INPUT', '客户端发送二进制帧须返 MB_INVALID_INPUT');

    // 5) 鼠标滚轮滚动页面
    ws.sendJson({ type: 'mouse', action: 'wheel', x: 300, y: 300, deltaX: 0, deltaY: 450 });
    {
      const end = Date.now() + 5_000;
      while (Date.now() < end && !target.interactions.some((e) => e.kind === 'scroll' && e.scrollY > 0)) {
        await sleep(80);
      }
      assert.ok(
        target.interactions.some((e) => e.kind === 'scroll' && e.scrollY > 0),
        `wheel 事件应使页面向下滚动，实测 events=${JSON.stringify(target.interactions)}`,
      );
    }

    // 6) 标签页新建切换触发 tab_switched 事件推送
    const newTab = await srv.api('POST', '/api/managed-browser/tabs/new', {
      profileId: 'default',
      url: `${target.baseURL}/page-b`,
    });
    assert.equal(newTab.status, 200);
    const tabSwitched = await ws.nextJson((m) => m.type === 'tab_switched' && m.tabId === newTab.json?.tab?.tabId, 6_000);
    assert.equal(tabSwitched.tabId, newTab.json.tab.tabId);

    // 7) 限流校验：1s 内突发 30 条 inspect（上限 20 req/s）-> 触发 MB_RATE_LIMITED
    for (let i = 1; i <= 30; i += 1) {
      ws.sendJson({ type: 'inspect', seq: 1000 + i, x: 100, y: 100 });
    }
    const rlErr = await ws.nextJson((m) => m.type === 'error' && m.code === 'MB_RATE_LIMITED', 5_000);
    assert.equal(rlErr.code, 'MB_RATE_LIMITED', '超出 inspect 20 req/s 限流须返 MB_RATE_LIMITED');
  } finally {
    if (ws) ws.terminate();
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
  }
});

test('T13 [画布探测·inspect/inspect_selection 坐标/旋转/缩放/原型篡改免疫与表单/密码/Shadow DOM/跨源 iframe 全脱敏]（§3.3–§3.4）', async () => {
  // 加载篡改了 Element.prototype.getBoundingClientRect 与 Array.prototype.map 的综合探测页
  const launched = await srv.api('POST', '/api/managed-browser/launch', {
    profileId: 'default',
    mode: 'embedded',
    url: `${target.baseURL}/inspect-lab?tamper=1`,
  });
  assert.equal(launched.status, 200);

  let ws = null;
  try {
    const tk = await issueTicket(srv.baseURL);
    ws = await connectCanvasWs(srv.port, { origin: srv.baseURL });
    ws.sendJson({ type: 'auth', ticket: tk });
    await ws.nextJson((m) => m.type === 'ready', 6_000);

    ws.sendJson({ type: 'viewport', width: 800, height: 600, dpr: 1, mobile: false });
    await ws.nextFrame((b) => parseCgbfFrame(b).deviceWidth === 800, 10_000);
    await sleep(300);

    let seq = 1;
    const inspectAt = async (x, y) => {
      const cur = seq++;
      ws.sendJson({ type: 'inspect', seq: cur, x, y });
      const res = await ws.nextJson((m) => m.type === 'inspect_result' && m.seq === cur, 6_000);
      assert.equal(res.kind, 'element');
      return res;
    };

    // 1) 普通按钮（同时验证免疫页面篡改 getBoundingClientRect/Array.prototype.map）
    const rBtn = await inspectAt(120, 64);
    assert.ok(rBtn.hit, '应命中 #btn-normal');
    assert.equal(rBtn.hit.tagName, 'button');
    assert.equal(rBtn.hit.sensitive, false);
    assert.ok(rBtn.hit.rect.left >= 20 && rBtn.hit.rect.left <= 60, `原型篡改下 rect.left 须准确，实际 ${rBtn.hit.rect.left}`);
    assert.ok(rBtn.hit.rect.width >= 100, `rect.width 须有效，实际 ${rBtn.hit.rect.width}`);
    assert.ok(String(rBtn.hit.snippet || '').includes('Inspect Target Button'));

    // 2) position: fixed 元素
    const rFixed = await inspectAt(330, 62);
    assert.ok(rFixed.hit, '应命中 #fixed-el');
    assert.equal(rFixed.hit.isFixed, true, '#fixed-el 应标记 isFixed: true');

    // 3) 旋转 25° 元素 -> 返回有效旋转外接包围盒
    const rRot = await inspectAt(110, 202);
    assert.ok(rRot.hit, '应命中旋转元素 #rot-el');
    assert.ok(rRot.hit.rect.width > 100 && rRot.hit.rect.height > 44, `旋转元素外接框高度应大于原始 44px，实际 ${JSON.stringify(rRot.hit.rect)}`);

    // 4) 非敏感表单控件 <input> -> 严禁返回输入值，snippet 必须为 ""
    const rPlain = await inspectAt(150, 280);
    assert.ok(rPlain.hit, '应命中 #plain-input');
    assert.equal(rPlain.hit.snippet, '', '非敏感表单控件 snippet 须为空字符串');
    assert.equal(JSON.stringify(rPlain).includes('PLAIN_INPUT_SECRET_NEVER_LEAK'), false, '绝不可泄露表单输入值');

    // 5) 密码框及其祖先包裹容器 -> sensitive:true, snippet:"[已隐藏敏感输入]", selector/elementLabel 仅纯标签名
    for (const [label, x, y] of [
      ['密码框本身', 150, 360],
      ['含密码框的祖先容器', 52, 330],
    ]) {
      const rSens = await inspectAt(x, y);
      assert.ok(rSens.hit, `应命中 ${label}`);
      assert.equal(rSens.hit.sensitive, true, `${label} 须标记 sensitive: true`);
      assert.equal(rSens.hit.snippet, '[已隐藏敏感输入]', `${label} snippet 须为脱敏占位`);
      assert.match(String(rSens.hit.selector || ''), /^[a-z][a-z0-9-]*$/, `${label} selector 仅允许纯标签名，实际 ${rSens.hit.selector}`);
      assert.match(String(rSens.hit.elementLabel || ''), /^[a-z][a-z0-9-]*$/, `${label} elementLabel 仅允许纯标签名，实际 ${rSens.hit.elementLabel}`);
      assert.equal(JSON.stringify(rSens).includes('PWD_TOP_SECRET_999'), false, `${label} 绝不可泄露密码明文`);
    }

    // 6) 开放 Shadow DOM 内部敏感密码框 -> 同样强制脱敏
    const rShadow = await inspectAt(150, 440);
    assert.ok(rShadow.hit, '应命中 #shadow-host / Shadow DOM 区域');
    assert.equal(rShadow.hit.sensitive, true, '包含开放 Shadow DOM 密码框须标记 sensitive: true');
    assert.equal(rShadow.hit.snippet, '[已隐藏敏感输入]');
    assert.equal(JSON.stringify(rShadow).includes('SHADOW_PWD_777'), false, '绝不可泄露 Shadow DOM 内密码明文');

    // 7) 跨源 <iframe> -> 仅框选顶层 iframe 外框，snippet 为 ""，绝不穿透读取子框架文本
    const rIframe = await inspectAt(150, 525);
    assert.ok(rIframe.hit, '应命中 #cross-iframe');
    assert.equal(rIframe.hit.tagName, 'iframe');
    assert.equal(rIframe.hit.snippet, '', 'iframe snippet 必须置空');
    assert.equal(JSON.stringify(rIframe).includes('IFRAME_INNER_SECRET_666'), false, '严禁穿透读取子框架文本');
    assert.equal(JSON.stringify(rIframe).includes('IFRAME_PWD_SECRET_555'), false);

    // 8) 拖拽划选普通段落 #para-select (left:40, top:110, height:40 -> y=130) 并调用 inspect_selection
    ws.sendJson({ type: 'mouse', action: 'move', x: 41, y: 130 });
    ws.sendJson({ type: 'mouse', action: 'down', x: 41, y: 130, button: 'left', clickCount: 1 });
    ws.sendJson({ type: 'mouse', action: 'move', x: 320, y: 130, button: 'left' });
    ws.sendJson({ type: 'mouse', action: 'up', x: 320, y: 130, button: 'left', clickCount: 1 });
    await sleep(150);

    const selSeq = seq++;
    ws.sendJson({ type: 'inspect_selection', seq: selSeq });
    const rSel = await ws.nextJson((m) => m.type === 'inspect_result' && m.seq === selSeq, 6_000);
    assert.equal(rSel.kind, 'selection');
    assert.ok(rSel.hit, '划选普通段落后 inspect_selection 应返回有效 hit');
    assert.ok(String(rSel.hit.snippet || '').includes('INSPECT_SELECTION'), `选区摘录应含划选文本，实际 ${JSON.stringify(rSel.hit.snippet)}`);

    // 9) 移动端模式（mobile: true）下仍能准确探测坐标与非 1 缩放系数反算精度
    // /inspect-lab 未设 <meta name="viewport">，375×667 mobile 模式按 980px 视口缩放（pageScaleFactor ≈ 375/980），
    // #btn-normal (40,40,160×48) 对应的画布设备视口中心坐标为 (46,24)
    ws.sendJson({ type: 'viewport', width: 375, height: 667, dpr: 2, mobile: true });
    await ws.nextFrame((b) => parseCgbfFrame(b).deviceWidth === 375, 10_000);
    await sleep(200);
    const rMob = await inspectAt(46, 24);
    assert.ok(rMob.hit && rMob.hit.tagName === 'button', `移动端模式下应正常探测按钮，实际 ${JSON.stringify(rMob.hit)}`);
    assert.ok(
      Math.abs(rMob.hit.docX - 40) <= 2 && Math.abs(rMob.hit.docY - 40) <= 2,
      `移动端非 1 缩放系数下 docX/docY 反算应贴合 (40,40)，实际 (${rMob.hit.docX}, ${rMob.hit.docY})`,
    );
  } finally {
    if (ws) ws.terminate();
    await srv.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
  }
});
