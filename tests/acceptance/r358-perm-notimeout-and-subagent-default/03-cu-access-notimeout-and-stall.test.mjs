// r358 纯黑盒验收（组 3）：电脑操控授权卡无超时/expiresAt:null/写盘失败恢复、静默超时让路与重置、全通道异常取消与队列上限
// 覆盖：T11(B10)、T12(B11)、T13(B12)、T14(B14 电脑操控)
// 依据：.devflow/r358-perm-notimeout-and-subagent-default-接口.md（§1.3, §2.2 B10/B11/B12/B14）
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer,
  openHangingRequest,
  sleep,
  startCuAccessMcpClient,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

const plOf = (ev) => (ev && ev.payload) || ev;

function blockGrantsWriteWithDir(grantsPath) {
  const backup = fs.existsSync(grantsPath) && fs.statSync(grantsPath).isFile()
    ? fs.readFileSync(grantsPath)
    : null;
  if (fs.existsSync(grantsPath)) {
    fs.rmSync(grantsPath, { recursive: true, force: true });
  }
  // 用非空同名目录占据 grants.json 路径，跨平台（含 POSIX root）确定性触发写盘/rename 失败 (EISDIR)
  fs.mkdirSync(path.join(grantsPath, 'lock-dir'), { recursive: true });
  return () => {
    fs.rmSync(grantsPath, { recursive: true, force: true });
    if (backup !== null) fs.writeFileSync(grantsPath, backup);
  };
}

test('T11 [B10·电脑操控授权卡 expiresAt:null、排队无超时、拒绝冷却与写盘失败双分支恢复] 载荷 6 键固定 expiresAt:null；写盘失败存活重试与断连不死锁队列', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t11');
  const ws = await inst.openWs();
  const openHangs = [];
  let restoreGrants = null;
  try {
    const { grantToken } = await inst.enableComputerUse();
    const grantHdr = grantToken ? { 'X-CGUI-Grant-Token': grantToken } : {};

    const cuSess = await inst.startCuSession(crypto.randomUUID(), { prompt: 'T11 CU B10' });
    const accessHdr = { 'X-CGUI-CU-Access': cuSess.accessToken };

    // 1) 连续发起 2 条不同项申请 → 1 活动卡 + 1 排队项
    const h1 = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/computer-use/access/request',
      body: { clipboard: true, reason: 'B10 活动申请一' },
      headers: accessHdr,
    });
    const h2 = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/computer-use/access/request',
      body: { browserProfile: true, reason: 'B10 排队申请二' },
      headers: accessHdr,
    });
    openHangs.push(h1, h2);

    const ev1 = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B10 活动申请一', 12_000);
    assert.ok(ev1, '应收到第 1 条 cu:access-request 广播');
    const pl1 = plOf(ev1);
    assert.deepEqual(
      Object.keys(pl1).sort(),
      ['expiresAt', 'id', 'items', 'reason', 'sessionId', 'sessionTitle'],
      `cu:access-request 载荷须严格包含 6 键，实际: ${JSON.stringify(Object.keys(pl1).sort())}`,
    );
    assert.equal(pl1.expiresAt, null, `r358 永不过期契约要求 expiresAt 固定为 null，实际: ${JSON.stringify(pl1.expiresAt)}`);

    const pendRes = await inst.api('GET', '/api/computer-use/access/pending');
    assert.equal(pendRes.status, 200);
    const pendItem1 = (pendRes.body?.requests || []).find((r) => r.id === pl1.id);
    assert.ok(pendItem1, 'GET /api/computer-use/access/pending 应包含活动卡');
    assert.deepEqual(Object.keys(pendItem1).sort(), ['expiresAt', 'id', 'items', 'reason', 'sessionId', 'sessionTitle']);
    assert.equal(pendItem1.expiresAt, null, 'pending 列表单项 expiresAt 必须为 null');

    // 观察窗口 ≥ 5 秒：无任何超时解决或自动拒绝
    await sleep(5_000);
    assert.equal(ws.msgs.some((m) => m?.type === 'cu:access-resolved' && plOf(m)?.id === pl1.id), false, '观察期间活动卡不得超时解决');
    assert.equal(h1.settled, false, '观察期间活动申请连接须保持挂起');
    assert.equal(h2.settled, false, '观察期间排队申请连接须保持挂起');

    // 2) 主动拒绝第 1 条 → 激活第 2 条排队卡（expiresAt 亦为 null），且 30 秒内同批重申触发拒绝冷却
    const deny1 = await inst.api('POST', `/api/computer-use/access/respond/${encodeURIComponent(pl1.id)}`, { decision: 'deny' });
    assert.equal(deny1.status, 200, deny1.text);
    const res1 = await h1.promise;
    assert.equal(res1.status, 200);
    assert.equal(res1.body?.denied?.[0]?.reason, 'user');

    const ev2 = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B10 排队申请二', 10_000);
    assert.ok(ev2, '第 1 条结算后必须自动激活第 2 条排队申请');
    const pl2 = plOf(ev2);
    assert.equal(pl2.expiresAt, null, '激活后的第 2 条排队申请 expiresAt 必须同样为 null');

    // 30 秒内重申已拒绝的 clipboard → 直接触发拒绝冷却，不弹新卡
    const coolRes = await inst.api('POST', '/api/computer-use/access/request', {
      clipboard: true,
      reason: 'B10 拒绝后冷却重申',
    }, { headers: accessHdr, timeoutMs: 8_000 });
    assert.equal(coolRes.status, 200, coolRes.text);
    assert.match(String(coolRes.body?.text || ''), /30\s*秒|刚刚已拒绝/, `拒绝后 30 秒内同批重申须触发冷却文本，实际: ${coolRes.text}`);

    // === 3) 写盘失败恢复分支 ①：连接存活 → 返 500 CU_WRITE_FAILED，卡片保持未决，恢复写盘后二次批准返 200 ===
    restoreGrants = blockGrantsWriteWithDir(inst.cuGrantsPath);
    const failWrite = await inst.api('POST', `/api/computer-use/access/respond/${encodeURIComponent(pl2.id)}`, { decision: 'always' }, { headers: grantHdr });
    assert.equal(failWrite.status, 500, `grants.json 写盘失败应返 500，实际 ${failWrite.status}: ${failWrite.text}`);
    assert.equal(failWrite.body?.ok, false);
    assert.equal(failWrite.body?.code, 'CU_WRITE_FAILED');

    await sleep(400);
    const pendAfterFail = await inst.api('GET', '/api/computer-use/access/pending');
    assert.ok(
      (pendAfterFail.body?.requests || []).some((r) => r.id === pl2.id),
      '写盘失败且连接存活时，卡片必须恢复为未决待作答状态继续等待',
    );
    assert.equal(h2.settled, false, '写盘失败后挂起连接不得被误结束');

    // 恢复写盘权限后二次批准 → 返 200 { ok: true } 且原申请成功获批
    restoreGrants();
    restoreGrants = null;
    const retryOk = await inst.api('POST', `/api/computer-use/access/respond/${encodeURIComponent(pl2.id)}`, { decision: 'always' }, { headers: grantHdr });
    assert.equal(retryOk.status, 200, `恢复写盘后二次批准应返 200: ${retryOk.text}`);
    assert.deepEqual(retryOk.body, { ok: true });
    const res2 = await h2.promise;
    assert.equal(res2.status, 200);
    assert.ok((res2.body?.granted || []).some((g) => g.kind === 'browserProfile' && g.scope === 'always'), `二次批准后应返回获批 browserProfile: ${res2.text}`);

    // === 4) 写盘失败恢复分支 ②：写盘失败前调用方已断开连接 → 立即结算为 cancelled 并激活同会话下一条排队申请，不死锁队列 ===
    // 先撤销 browserProfile 以便重新申请，用新会话避开 clipboard 冷却
    const cuSess2 = await inst.startCuSession(crypto.randomUUID(), { prompt: 'T11 CU B10 branch 2' });
    const accessHdr2 = { 'X-CGUI-CU-Access': cuSess2.accessToken };
    const h3 = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/computer-use/access/request',
      body: { clipboard: true, reason: 'B10 断连写盘分支卡一' },
      headers: accessHdr2,
    });
    const h4 = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/computer-use/access/request',
      body: { clipboard: true, reason: 'B10 断连写盘分支排队卡二' },
      headers: accessHdr2,
    });
    openHangs.push(h3, h4);

    const ev3 = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B10 断连写盘分支卡一', 10_000);
    assert.ok(ev3, '前置: 分支② 活动卡一应弹出');
    const pl3 = plOf(ev3);
    await sleep(250); // 确保排队卡二已入队

    restoreGrants = blockGrantsWriteWithDir(inst.cuGrantsPath);
    h3.abort();
    const respOnAbort = await inst.api('POST', `/api/computer-use/access/respond/${encodeURIComponent(pl3.id)}`, { decision: 'always' }, { headers: grantHdr });
    restoreGrants();
    restoreGrants = null;

    assert.ok(
      (respOnAbort.status === 404 && respOnAbort.body?.code === 'CU_ACCESS_NOT_FOUND')
      || (respOnAbort.status === 500 && respOnAbort.body?.code === 'CU_WRITE_FAILED'),
      `断连并发写盘失败应返 404 CU_ACCESS_NOT_FOUND 或 500 CU_WRITE_FAILED，实际 ${respOnAbort.status}: ${respOnAbort.text}`,
    );

    const cancelled3 = await ws.waitMsg((m) => m?.type === 'cu:access-resolved' && plOf(m)?.id === pl3.id, 8_000);
    assert.equal(plOf(cancelled3)?.decision, 'cancelled', '断连后卡一必须以 cancelled 结算');

    const ev4 = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B10 断连写盘分支排队卡二', 8_000);
    assert.ok(ev4, '卡一断连/写失败结算后必须立即激活同会话下一条排队申请卡二，不死锁队列');

    // 清理卡二
    const pl4 = plOf(ev4);
    assert.equal((await inst.api('POST', `/api/computer-use/access/respond/${encodeURIComponent(pl4.id)}`, { decision: 'deny' })).status, 200);
    await h4.promise;
  } finally {
    if (restoreGrants) { try { restoreGrants(); } catch {} }
    for (const h of openHangs) h.abort();
    ws.close();
    await inst.stop();
  }
});

test('T12 [B11·授权卡挂起期静默超时让路 + 放行后获得完整静默窗口] CGUI_STALL_MS=2000 下主阻塞卡与电脑操控卡挂起 >5s 零 stall_notice，放行后延迟 1.2s 仍正常收尾', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t12', {
    extraEnv: { CGUI_STALL_MS: '2000' },
  });
  const ws = await inst.openWs();
  let cuHang = null;
  try {
    // 0) 核验 GET/PUT /api/prefs/stall-timeout 四枚举契约不变
    const st0 = await inst.api('GET', '/api/prefs/stall-timeout');
    assert.equal(st0.status, 200, st0.text);
    for (const v of ['5m', '10m', '20m', 'never', '5m']) {
      const p = await inst.api('PUT', '/api/prefs/stall-timeout', { value: v });
      assert.equal(p.status, 200, `PUT /api/prefs/stall-timeout { value: ${v} } 应返 200: ${p.text}`);
      assert.equal(p.body?.ok, true);
      assert.equal(p.body?.value, v);
    }

    // === 分支 A：主通道阻塞权限卡挂起 > 5s (2.5× CGUI_STALL_MS=2000)，放行后上游延迟 1200ms 正常完结 ===
    const sidA = crypto.randomUUID();
    const tidA = `toolu_t12_bash_${uniq()}`;
    inst.writeScript('t12-perm-stall', [
      { emitTaskMarker: {} },
      {
        toolCall: {
          id: tidA,
          name: 'Bash',
          input: { command: 'echo b11-stall-yield' },
          afterAllowDelayMs: 1200,
        },
        echoOutcome: true,
      },
      { say: 'B11_PERM_AFTER_ALLOW_OK' },
    ]);

    const cA = await inst.api('POST', '/api/chat', {
      sessionId: sidA,
      cwd: inst.ws,
      prompt: 'T12A R358_SCRIPT:t12-perm-stall',
      permissionMode: 'default',
    });
    assert.equal(cA.status, 200, cA.text);
    const sseA = inst.openSse(cA.body.pid);
    try {
      const cardA = await ws.waitMsg(
        (m) => m?.type === 'permission:request' && m.request?.sessionId === sidA && m.request?.toolUseID === tidA,
        15_000,
      );
      assert.ok(cardA, '分支 A 应挂起 Bash 阻塞权限卡');

      // 等待 5200ms（> 2.5 倍 2000ms），且刻意让挂起结束时刻落在一个 2000ms 周期的后半段
      await sleep(5_200);
      const noticesDuringWaitA = sseA.events.filter((e) => e?.type === 'stall_notice');
      assert.deepEqual(noticesDuringWaitA, [], `主阻塞卡挂起 5.2s 期间绝不得下发 stall_notice，实际: ${JSON.stringify(noticesDuringWaitA)}`);
      assert.equal(sseA.ended, false, '主阻塞卡挂起期间回合不得被中止');
      assert.ok((await inst.getPendingPermissions()).some((p) => p.id === cardA.request.id), '主阻塞卡应持续待决');

      // 批准放行 → 假 CLI 延迟 1200ms 再输出后续事件并完结（须获得完整 2000ms 窗口，不瞬间被误杀）
      const okA = await inst.respondPermission(cardA.request.id, { decision: 'allow' }, { nonce: cardA.request.nonce });
      assert.equal(okA.status, 200, okA.text);
      assert.ok(await sseA.waitEvent((e) => e?.type === 'done', 10_000), '放行后延迟 1200ms 的回合应顺利完结');
      assert.match(JSON.stringify(sseA.events), /B11_PERM_AFTER_ALLOW_OK/, '放行后延迟 1200ms 的后续输出必须正常送达');
      assert.deepEqual(
        sseA.events.filter((e) => e?.type === 'stall_notice'),
        [],
        '放行后重获一整轮完整 2000ms 窗口，延迟 1200ms 不得触发 stall_notice',
      );
    } finally {
      sseA.close();
    }

    // === 分支 B：电脑操控授权卡挂起 > 5s (2.5× CGUI_STALL_MS=2000)，结算后延迟 1200ms 正常完结 ===
    await inst.enableComputerUse();
    const sidB = crypto.randomUUID();
    const releaseFlag = 't12-cu-release.flag';
    inst.writeScript('t12-cu-stall', [
      { emitTaskMarker: {} },
      { waitFile: releaseFlag, timeoutMs: 30_000 },
      { sleep: 1200 },
      { say: 'B11_CU_AFTER_ALLOW_OK' },
    ]);

    const cuSessB = await inst.startCuSession(sidB, { scriptName: 't12-cu-stall', prompt: 'T12B' });
    const sseB = inst.openSse(cuSessB.chatPid);
    try {
      const taskEv = await sseB.waitEvent(
        (e) => e?.type === 'assistant' && Array.isArray(e.message?.content) && e.message.content.some((b) => b?.type === 'tool_use' && b.name === 'Task'),
        10_000,
      );
      assert.ok(taskEv, '分支 B 应已进入含子代理步骤的静默监控回合');

      // 立即发起该会话的电脑操控授权卡
      cuHang = openHangingRequest(inst.port, {
        method: 'POST',
        path: '/api/computer-use/access/request',
        body: { clipboard: true, reason: 'B11 电脑操控静默让路' },
        headers: { 'X-CGUI-CU-Access': cuSessB.accessToken },
      });
      const cuEv = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.sessionId === sidB, 10_000);
      assert.ok(cuEv, '分支 B 应挂起电脑操控授权卡');
      const cuId = plOf(cuEv).id;

      // 等待 5200ms（> 2.5 倍 2000ms）
      await sleep(5_200);
      const noticesDuringWaitB = sseB.events.filter((e) => e?.type === 'stall_notice');
      assert.deepEqual(noticesDuringWaitB, [], `电脑操控卡挂起 5.2s 期间绝不得下发 stall_notice，实际: ${JSON.stringify(noticesDuringWaitB)}`);
      assert.equal(sseB.ended, false, '电脑操控卡挂起期间回合不得被中止');
      assert.ok(((await inst.api('GET', '/api/computer-use/access/pending')).body?.requests || []).some((r) => r.id === cuId));

      // 结算电脑操控卡，随后放行假 CLI（延迟 1200ms 再输出）
      assert.equal((await inst.api('POST', `/api/computer-use/access/respond/${encodeURIComponent(cuId)}`, { decision: 'deny' })).status, 200);
      await cuHang.promise;
      inst.touchCtl(releaseFlag);

      assert.ok(await sseB.waitEvent((e) => e?.type === 'done', 10_000), '电脑操控卡结算后延迟 1200ms 的回合应正常完结');
      assert.match(JSON.stringify(sseB.events), /B11_CU_AFTER_ALLOW_OK/, '结算后延迟 1200ms 的输出必须正常送达');
      assert.deepEqual(
        sseB.events.filter((e) => e?.type === 'stall_notice'),
        [],
        '电脑操控卡结算后须立刻重获完整 2000ms 窗口，延迟 1200ms 不得触发 stall_notice',
      );
    } finally {
      inst.touchCtl(releaseFlag);
      sseB.close();
    }
  } finally {
    cuHang?.abort();
    ws.close();
    await inst.stop();
  }
});

test('T13 [B12·电脑操控授权卡全通道异常取消与零僵尸回收] 单条断连/MCP notifications/cancelled(类型区分+零stdout回写)/stdin 关闭≤2s退出/4类批量取消零虚假弹出', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t13');
  const ws = await inst.openWs();
  const openHangs = [];
  const openMcps = [];
  let alreadyStopped = false;
  try {
    await inst.enableComputerUse();

    // === 场景 1：直连 HTTP 活动卡断连激活队头第 2 条，且取消不触发 30 秒冷却 ===
    const s1 = await inst.startCuSession(crypto.randomUUID(), { prompt: 'T13 S1' });
    const hdr1 = { 'X-CGUI-CU-Access': s1.accessToken };
    const h1a = openHangingRequest(inst.port, { method: 'POST', path: '/api/computer-use/access/request', body: { clipboard: true, reason: 'B12 断连卡一' }, headers: hdr1 });
    const h1b = openHangingRequest(inst.port, { method: 'POST', path: '/api/computer-use/access/request', body: { browserProfile: true, reason: 'B12 断连排队卡二' }, headers: hdr1 });
    openHangs.push(h1a, h1b);

    const e1a = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B12 断连卡一', 10_000);
    assert.ok(e1a);
    await sleep(250);
    h1a.abort();

    const r1a = await ws.waitMsg((m) => m?.type === 'cu:access-resolved' && plOf(m)?.id === plOf(e1a).id, 8_000);
    assert.equal(plOf(r1a)?.decision, 'cancelled', 'HTTP 客户端断连应立即广播 cancelled');
    const e1b = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B12 断连排队卡二', 8_000);
    assert.ok(e1b, '单条主动断连取消活动卡必须激活队头第 2 条排队申请');
    h1b.abort();
    await ws.waitMsg((m) => m?.type === 'cu:access-resolved' && plOf(m)?.id === plOf(e1b).id, 8_000);

    // 验证取消不触发 30 秒冷却：立即重申 clipboard 仍正常弹卡
    const h1c = openHangingRequest(inst.port, { method: 'POST', path: '/api/computer-use/access/request', body: { clipboard: true, reason: 'B12 取消后无冷却重申' }, headers: hdr1 });
    openHangs.push(h1c);
    const e1c = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B12 取消后无冷却重申', 8_000);
    assert.ok(e1c, '取消（cancelled）不得触发 30 秒拒绝冷却，同项重申应正常弹卡');
    h1c.abort();
    await ws.waitMsg((m) => m?.type === 'cu:access-resolved' && plOf(m)?.id === plOf(e1c).id, 8_000);

    // === 场景 2：ccgui-cu-access MCP notifications/cancelled（严格区分数字/字符串 requestId + 忽略非法通知 + 零回写 stdout）===
    const mcp1 = startCuAccessMcpClient(s1.accessDef, { home: inst.home });
    openMcps.push(mcp1);
    await mcp1.initialize();

    const callNum = mcp1.startToolCall('request_access', { clipboard: true, reason: 'B12 MCP 数字ID 101' }, { id: 101 });
    const evNum = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B12 MCP 数字ID 101', 10_000);
    assert.ok(evNum, 'MCP request_access (id=101) 应弹出活动卡');

    const callStr = mcp1.startToolCall('request_access', { browserProfile: true, reason: 'B12 MCP 字符串ID "101"' }, { id: '101' });
    await sleep(300); // 等待字符串 "101" 入队

    // 发送缺失/非法 requestId 与不匹配类型通知 → 必须全部忽略，不误伤在途数字 101
    mcp1.sendCancelled({});
    mcp1.sendCancelled({ requestId: null });
    mcp1.sendCancelled({ requestId: true });
    mcp1.sendCancelled({ requestId: 'nonexistent' });
    await sleep(300);
    assert.ok(
      ((await inst.api('GET', '/api/computer-use/access/pending')).body?.requests || []).some((r) => r.id === plOf(evNum).id),
      '畸形或无关 notifications/cancelled 不得误伤活动卡',
    );

    // 精确取消数字 101 → 撤卡广播 cancelled、激活字符串 "101"、绝不向 stdout 回写 id===101 响应
    mcp1.sendCancelled({ requestId: 101 });
    const resNum = await ws.waitMsg((m) => m?.type === 'cu:access-resolved' && plOf(m)?.id === plOf(evNum).id, 8_000);
    assert.equal(plOf(resNum)?.decision, 'cancelled', '合法 notifications/cancelled (id=101) 应立即撤卡');

    const evStr = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B12 MCP 字符串ID "101"', 8_000);
    assert.ok(evStr, '取消数字 101 后，字符串 "101" 绝不可因类型碰撞被误取消，且应立即被激活');

    // 再取消字符串 "101"
    mcp1.sendCancelled({ requestId: '101' });
    const resStr = await ws.waitMsg((m) => m?.type === 'cu:access-resolved' && plOf(m)?.id === plOf(evStr).id, 8_000);
    assert.equal(plOf(resStr)?.decision, 'cancelled', '合法 notifications/cancelled (id="101") 应立即撤卡');

    await sleep(350);
    assert.equal(
      mcp1.stdoutMessages.some((m) => m.id === 101 || m.id === '101'),
      false,
      `已取消调用绝不得向 stdout 回写 JSON-RPC 响应，实际 stdout: ${JSON.stringify(mcp1.stdoutMessages)}`,
    );
    assert.equal(callNum.resolved, null);
    assert.equal(callStr.resolved, null);

    // === 场景 3：关闭 ccgui-cu-access stdin → 立即断开在途请求撤卡并在 ≤2 秒内干净退出无僵尸 ===
    mcp1.startToolCall('request_access', { clipboard: true, reason: 'B12 stdin 关闭测试' }, { id: 202 });
    const evStdin = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B12 stdin 关闭测试', 10_000);
    assert.ok(evStdin);

    const tClose = Date.now();
    mcp1.endStdin();
    const exitMcp = await mcp1.waitExit(2_500);
    const closeElapsed = Date.now() - tClose;
    assert.ok(exitMcp, '关闭 stdin 后 ccgui-cu-access 必须在 ≤2 秒内干净退出，无僵尸残留');
    assert.ok(closeElapsed <= 2_500, `关闭 stdin 退出耗时过长: ${closeElapsed}ms`);
    const resStdin = await ws.waitMsg((m) => m?.type === 'cu:access-resolved' && plOf(m)?.id === plOf(evStdin).id, 6_000);
    assert.equal(plOf(resStdin)?.decision, 'cancelled', 'MCP stdin 关闭必须触发后端撤卡');

    // === 场景 4：批量取消（停止回合 / 删会话 / 停用电脑操控）绝不误弹队头第 2 项 ===
    const runBatchCancelCase = async (label, triggerFn, { keepSessionWait = false } = {}) => {
      const sid = crypto.randomUUID();
      const waitFlag = `t13-wait-${uniq()}`;
      if (keepSessionWait) {
        inst.writeScript(waitFlag, [{ waitFile: waitFlag, timeoutMs: 30_000 }, { say: 'done' }]);
      }
      inst.seedSession(sid, `T13 ${label}`);
      const sess = await inst.startCuSession(sid, {
        scriptName: keepSessionWait ? waitFlag : null,
        prompt: `T13 ${label}`,
      });
      const hdr = { 'X-CGUI-CU-Access': sess.accessToken };
      const r1 = `B12 ${label} 活动1`;
      const r2 = `B12 ${label} 排队2`;
      const ha = openHangingRequest(inst.port, { method: 'POST', path: '/api/computer-use/access/request', body: { clipboard: true, reason: r1 }, headers: hdr });
      const hb = openHangingRequest(inst.port, { method: 'POST', path: '/api/computer-use/access/request', body: { browserProfile: true, reason: r2 }, headers: hdr });
      openHangs.push(ha, hb);

      const ea = await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === r1, 10_000);
      assert.ok(ea, `${label}: 活动卡 1 应弹出`);
      await sleep(300); // 确保排队卡 2 已进入队列

      await triggerFn(sess);

      const [ra, rb] = await Promise.all([
        Promise.race([ha.promise, sleep(8_000).then(() => null)]),
        Promise.race([hb.promise, sleep(8_000).then(() => null)]),
      ]);
      assert.ok(ra && rb, `${label}: 批量取消必须结算活动卡与排队卡`);
      if (ra.ok && ra.body) {
        assert.equal(ra.body?.denied?.[0]?.reason, 'cancelled', `${label}: 活动卡 reason 应为 cancelled`);
        assert.match(String(ra.body?.text || ''), /本次申请已取消。/);
      }
      if (rb.ok && rb.body) {
        assert.equal(rb.body?.denied?.[0]?.reason, 'cancelled', `${label}: 排队卡 reason 应为 cancelled`);
        assert.match(String(rb.body?.text || ''), /本次申请已取消。/);
      }

      const resEv = await ws.waitMsg((m) => m?.type === 'cu:access-resolved' && plOf(m)?.id === plOf(ea).id, 6_000);
      assert.equal(plOf(resEv)?.decision, 'cancelled', `${label}: 活动卡须广播 cancelled`);

      await sleep(350);
      const spuriousPop = ws.msgs.some((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === r2);
      assert.equal(spuriousPop, false, `${label}: 批量取消场景绝不得虚假弹出队头排队卡二`);
      const pendLeft = (await inst.api('GET', '/api/computer-use/access/pending')).body?.requests || [];
      assert.equal(pendLeft.filter((x) => x.sessionId === sid).length, 0, `${label}: pending 须归零`);
      if (keepSessionWait) inst.touchCtl(waitFlag);
    };

    // 4a. 停止会话回合
    await runBatchCancelCase('停止回合', async (sess) => {
      const r = await inst.api('POST', `/api/chat/${encodeURIComponent(sess.chatPid)}/stop`, { hard: true });
      assert.equal(r.status, 200, r.text);
    }, { keepSessionWait: true });

    // 4b. 删除会话
    await runBatchCancelCase('删除会话', async (sess) => {
      const r = await inst.deleteSession(sess.sid);
      assert.equal(r.status, 200, r.text);
    }, { keepSessionWait: true });

    // 4c. 停用电脑操控总开关
    await runBatchCancelCase('停用总开关', async () => {
      const r = await inst.api('POST', '/api/computer-use/enable', { enabled: false });
      assert.equal(r.status, 200, r.text);
    });

    // === 场景 5：重新启用电脑操控，挂起 2 条后对服务发 SIGTERM 停服 → 连接立即释放且退出码 0 ===
    await inst.enableComputerUse();
    const sTerm = await inst.startCuSession(crypto.randomUUID(), { prompt: 'T13 SIGTERM' });
    const hdrTerm = { 'X-CGUI-CU-Access': sTerm.accessToken };
    const ht1 = openHangingRequest(inst.port, { method: 'POST', path: '/api/computer-use/access/request', body: { clipboard: true, reason: 'B12 停服卡1' }, headers: hdrTerm });
    const ht2 = openHangingRequest(inst.port, { method: 'POST', path: '/api/computer-use/access/request', body: { browserProfile: true, reason: 'B12 停服卡2' }, headers: hdrTerm });
    openHangs.push(ht1, ht2);
    assert.ok(await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.reason === 'B12 停服卡1', 10_000));
    await sleep(250);

    ws.close();
    const exitInfo = await inst.stop({ signal: 'SIGTERM', waitMs: 8_000 });
    alreadyStopped = true;
    const [rt1, rt2] = await Promise.all([
      Promise.race([ht1.promise, sleep(3_000).then(() => null)]),
      Promise.race([ht2.promise, sleep(3_000).then(() => null)]),
    ]);
    assert.ok(rt1 && rt2, '停服后挂起的电脑操控申请连接必须立即释放');
    if (process.platform !== 'win32') {
      assert.equal(exitInfo.forced, false, `电脑操控挂起期间 SIGTERM 不应超时强杀: ${JSON.stringify(exitInfo)}`);
      assert.equal(exitInfo.exitCode, 0, `macOS/Linux 停服退出码必须为 0，实际: ${JSON.stringify(exitInfo)}`);
    }
  } finally {
    for (const m of openMcps) m.close();
    for (const h of openHangs) h.abort();
    ws.close();
    if (!alreadyStopped) await inst.stop();
  }
});

test('T14 [B14 电脑操控·单会话 16 / 全局 64 队列上限] 单会话第 17 条与全局第 65 条返 429 CU_ACCESS_QUEUE_FULL 且 MCP 返 isError:true 中文提示', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t14');
  const ws = await inst.openWs();
  const openHangs = [];
  const overflowHangs = [];
  let mcp = null;
  try {
    await inst.enableComputerUse();

    // 1) 单会话并发 16 条（1 活动 + 15 排队）
    const sess1 = await inst.startCuSession(crypto.randomUUID(), { prompt: 'T14 S1' });
    const hdr1 = { 'X-CGUI-CU-Access': sess1.accessToken };
    for (let i = 0; i < 16; i += 1) {
      openHangs.push(openHangingRequest(inst.port, {
        method: 'POST',
        path: '/api/computer-use/access/request',
        body: { clipboard: true, reason: `S1-item-${i}` },
        headers: hdr1,
      }));
    }
    // 确认活动卡已弹出并给予入队窗口，校验没有任何前 16 条被过早拒绝
    assert.ok(await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.sessionId === sess1.sid, 12_000));
    await sleep(600);
    const settledEarly = openHangs.filter((h) => h.settled);
    assert.equal(settledEarly.length, 0, `单会话前 16 条应全部保持未决，提前结束数: ${settledEarly.length} (${JSON.stringify(settledEarly[0]?.result)})`);

    // 第 17 条直连 HTTP 立即返 429 CU_ACCESS_QUEUE_FULL（绝不得继续挂起）
    const h17 = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/computer-use/access/request',
      body: { clipboard: true, reason: 'S1-overflow-17' },
      headers: hdr1,
    });
    overflowHangs.push(h17);
    const r17 = await Promise.race([h17.promise, sleep(3_000).then(() => null)]);
    if (!r17) h17.abort();
    assert.ok(r17 && r17.ok, '单会话第 17 条须立即返回 429 CU_ACCESS_QUEUE_FULL，不得继续挂起');
    assert.equal(r17.status, 429, `单会话第 17 条须返 429，实际 ${r17.status}: ${r17.text}`);
    assert.equal(r17.body?.ok, false);
    assert.equal(r17.body?.code, 'CU_ACCESS_QUEUE_FULL');
    assert.ok(typeof r17.body?.error === 'string' && r17.body.error.length > 0);

    // 通过真实 MCP request_access 触发同会话第 17 条 → 返 isError: true + 中文错误文本
    mcp = startCuAccessMcpClient(sess1.accessDef, { home: inst.home });
    await mcp.initialize();
    const mcpOverflow = await mcp.callTool('request_access', { clipboard: true, reason: 'S1-mcp-overflow' }, { timeoutMs: 10_000 });
    assert.equal(mcpOverflow?.isError, true, `MCP 队列满须返 isError: true，实际: ${JSON.stringify(mcpOverflow)}`);
    const mcpText = String(mcpOverflow?.content?.[0]?.text || '');
    assert.match(mcpText, /[\u4e00-\u9fff]/, `MCP 队列满错误须为中文提示文本，实际: ${mcpText}`);

    // 2) 再起 3 个会话各入队 16 条（合计 4×16 = 64 条满全局上限），第 5 会话第 1 条返 429 CU_ACCESS_QUEUE_FULL
    for (let s = 2; s <= 4; s += 1) {
      const sx = await inst.startCuSession(crypto.randomUUID(), { prompt: `T14 S${s}` });
      const hx = { 'X-CGUI-CU-Access': sx.accessToken };
      for (let i = 0; i < 16; i += 1) {
        openHangs.push(openHangingRequest(inst.port, {
          method: 'POST',
          path: '/api/computer-use/access/request',
          body: { clipboard: true, reason: `S${s}-item-${i}` },
          headers: hx,
        }));
      }
      assert.ok(await ws.waitMsg((m) => m?.type === 'cu:access-request' && plOf(m)?.sessionId === sx.sid, 12_000));
    }
    await sleep(600);
    assert.equal(openHangs.length, 64, `全局未决挂起计数应为 64，实际: ${openHangs.length}`);
    assert.equal(openHangs.filter((h) => h.settled).length, 0, '全局前 64 条应全部保持未决');

    const sess5 = await inst.startCuSession(crypto.randomUUID(), { prompt: 'T14 S5' });
    const hGlobal65 = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/computer-use/access/request',
      body: { clipboard: true, reason: 'S5-global-overflow-65' },
      headers: { 'X-CGUI-CU-Access': sess5.accessToken },
    });
    overflowHangs.push(hGlobal65);
    const rGlobal65 = await Promise.race([hGlobal65.promise, sleep(3_000).then(() => null)]);
    if (!rGlobal65) hGlobal65.abort();
    assert.ok(rGlobal65 && rGlobal65.ok, '全局第 65 条须立即返回 429 CU_ACCESS_QUEUE_FULL，不得继续挂起');
    assert.equal(rGlobal65.status, 429, `全局第 65 条须返 429，实际 ${rGlobal65.status}: ${rGlobal65.text}`);
    assert.equal(rGlobal65.body?.ok, false);
    assert.equal(rGlobal65.body?.code, 'CU_ACCESS_QUEUE_FULL');

    // 3) 全部断连回收后队列归零，可恢复正常申请
    for (const h of openHangs) h.abort();
    openHangs.length = 0;
    for (const h of overflowHangs) h.abort();
    overflowHangs.length = 0;
    const cleared = await waitFor(async () => {
      const p = await inst.api('GET', '/api/computer-use/access/pending');
      return (p.body?.requests || []).length === 0 ? true : null;
    }, 10_000, 80);
    assert.equal(cleared, true, '断连全部 64 条后 pending 须归零');
  } finally {
    mcp?.close();
    for (const h of openHangs) h.abort();
    for (const h of overflowHangs) h.abort();
    ws.close();
    await inst.stop();
  }
});
