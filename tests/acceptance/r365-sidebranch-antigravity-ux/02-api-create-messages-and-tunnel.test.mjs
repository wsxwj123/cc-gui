// r365-sidebranch-antigravity-ux API 纯黑盒验收（二）：R365-T05 – R365-T11
// 覆盖 POST /api/side-branches 扩展开关与 forkedAtUuid、断连零孤儿、GET messages 继承字段与汇总、公网隧道分级两级 403 顺序
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  startIsolatedServer,
  assertErrorEnvelope,
  assertPublicBranchMeta,
  countJsonlFiles,
  httpRaw,
  sleep,
  tunnelHeaders,
} from './helpers/harness.mjs';

let srv;
let ws;
const STRONG_PWD = 'R365!TunnelGate#2026';

test.before(async () => {
  srv = await startIsolatedServer({ tag: 'api-msgs-tunnel', enableFakeCloudflared: true });
  ws = srv.createWorkspace('r365-api-c');
});

test.after(async () => {
  if (srv) await srv.stop();
});

test('R365-T05 POST /api/side-branches 原生支持可选布尔 noTools 与 notifyParent 并维持 12 个公开字段', async () => {
  const parent = srv.seedSession(ws, { title: 'T05开关主会话' });

  const c1 = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'T05双开支线',
    noTools: true,
    notifyParent: true,
  });
  assert.equal(c1.status, 200, `创建应返 200: ${c1.text}`);
  assertPublicBranchMeta(c1.json.branch, 'T05 c1.branch');
  assert.equal(c1.json.branch.noTools, true, 'noTools: true 须原子写入生效');
  assert.equal(c1.json.branch.notifyParent, true, 'notifyParent: true 须原子写入生效');

  const c2 = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'T05默认支线',
  });
  assert.equal(c2.status, 200);
  assertPublicBranchMeta(c2.json.branch, 'T05 c2.branch');
  assert.equal(c2.json.branch.noTools, false);
  assert.equal(c2.json.branch.notifyParent, false);
});

test('R365-T06 forkedAtUuid 无论是否传入 upToUuid 均记录实际分叉锚点 UUID', async () => {
  const parent = srv.seedSession(ws, {
    title: 'T06锚点主会话',
    turns: [
      { q: 'T06第1问', a: 'T06第1答' },
      { q: 'T06第2问', a: 'T06第2答' },
      { q: 'T06第3问', a: 'T06第3答' },
    ],
  });
  const secondAssistantUuid = parent.uuids[1].aId;
  const lastAssistantUuid = parent.uuids[2].aId;

  // 1) 不传 upToUuid -> forkedAtUuid 应记录实际分叉对应的末条母会话消息 UUID（非 null）
  const rAuto = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'T06未传upToUuid',
  });
  assert.equal(rAuto.status, 200, `创建失败: ${rAuto.text}`);
  assertPublicBranchMeta(rAuto.json.branch, 'T06 rAuto');
  assert.equal(rAuto.json.branch.forkedAtUuid, lastAssistantUuid, '未传 upToUuid 时 forkedAtUuid 须记录实际末条锚点 UUID');

  // 2) 显式传入 upToUuid -> forkedAtUuid 精确等于该截断 UUID
  const rExplicit = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    upToUuid: secondAssistantUuid,
    title: 'T06显式upToUuid',
  });
  assert.equal(rExplicit.status, 200, `创建失败: ${rExplicit.text}`);
  assertPublicBranchMeta(rExplicit.json.branch, 'T06 rExplicit');
  assert.equal(rExplicit.json.branch.forkedAtUuid, secondAssistantUuid, '显式传入 upToUuid 时 forkedAtUuid 须匹配该锚点 UUID');

  // 3) GET /api/side-branches 读取同样一致
  const listRes = await srv.api('GET', '/api/side-branches');
  assert.equal(listRes.json?.branches?.[rAuto.json.sessionId]?.forkedAtUuid, lastAssistantUuid);
  assert.equal(listRes.json?.branches?.[rExplicit.json.sessionId]?.forkedAtUuid, secondAssistantUuid);
});

test('R365-T07 客户端在 POST /api/side-branches 落盘前主动断开连接，服务端跳过元数据写入且零孤儿残留', async () => {
  // 构造较大的母会话文件以拉长克隆耗时窗口，便于在落盘前触发断连中止
  const bigParent = srv.seedLongToolSession(ws, { title: 'T07断连大主会话', turnCount: 60 });
  const filesBefore = countJsonlFiles(ws.pDir);
  const branchesBefore = Object.keys((await srv.api('GET', '/api/side-branches')).json?.branches || {});

  const payload = JSON.stringify({
    parentSessionId: bigParent.sid,
    projectHash: ws.hash,
    title: 'T07应被中止的支线',
  });

  await new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: srv.port,
      method: 'POST',
      path: '/api/side-branches',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
      },
    });
    req.on('error', () => resolve());
    req.write(payload);
    // 写入后立刻中止连接，模拟客户端取消/关闭草稿
    setImmediate(() => {
      req.destroy();
      resolve();
    });
  });

  await sleep(600);
  const filesAfter = countJsonlFiles(ws.pDir);
  const branchesAfter = Object.keys((await srv.api('GET', '/api/side-branches')).json?.branches || {});
  assert.equal(filesAfter, filesBefore, `客户端中止创建后磁盘会话文件数须保持 ${filesBefore}，实际 ${filesAfter}（疑似孤儿文件残留）`);
  assert.deepEqual(branchesAfter.sort(), branchesBefore.sort(), '客户端中止创建后支线元数据列表不得新增孤儿记录');
});

test('R365-T08 GET /api/sessions/:sessionId/messages 返回 inherited、forkedFromUuid、coveredUuids 与跨页 inheritanceSummary', async () => {
  const parent = srv.seedLongToolSession(ws, { title: 'T08工具继承主会话', turnCount: 6 });
  const cRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'T08继承字段支线',
  });
  assert.equal(cRes.status, 200);
  const bSid = cRes.json.sessionId;

  // 在支线追加 1 轮自身新消息
  await srv.sendAndWaitDone({
    sessionId: bSid,
    cwd: ws.cwd,
    prompt: 'T08_OWN_NEW_QUESTION',
    permissionMode: 'default',
  });

  const msgRes = await srv.api('GET', `/api/sessions/${bSid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=50`);
  assert.equal(msgRes.status, 200, `读取支线消息应返 200: ${msgRes.text}`);

  const messages = msgRes.json?.messages || [];
  assert.ok(messages.length >= 4, '应返回继承消息与支线新消息');

  // 1) 顶层 inheritanceSummary 跨页汇总对象
  const summary = msgRes.json?.inheritanceSummary;
  assert.ok(summary && typeof summary === 'object', `支线有继承历史时顶层须返回 inheritanceSummary，实际: ${Object.keys(msgRes.json || {}).join(',')}`);
  assert.equal(summary.inheritedTurnCount, 6, `inheritedTurnCount 应精确等于 6 个真实用户轮次，实际 ${summary.inheritedTurnCount}`);
  assert.ok(Number.isInteger(summary.inheritedItemCount) && summary.inheritedItemCount > 0, `inheritedItemCount 须为正整数，实际 ${summary.inheritedItemCount}`);
  assert.equal(summary.lastInheritedParentUuid, parent.lastUuid, 'lastInheritedParentUuid 须等于母会话末条可展示继承消息 UUID');

  // 2) 继承消息带 inherited: true；非继承新消息严格省略 inherited
  const inheritedItems = messages.filter((m) => m?.inherited === true);
  const ownUserMsg = messages.find((m) => JSON.stringify(m).includes('T08_OWN_NEW_QUESTION'));
  assert.ok(inheritedItems.length >= 6, '源自母会话的继承消息须带 inherited: true');
  assert.ok(ownUserMsg, '应包含支线自身新提问消息');
  assert.equal('inherited' in ownUserMsg, false, '非继承消息须严格省略 inherited 字段');

  // 3) 至少有一条继承消息带 forkedFromUuid（母会话源 UUID）
  const parentUuidSet = new Set(parent.uuids.flatMap((u) => [u.uId, u.aToolId, u.uResId, u.aEndId]));
  const withForkedFrom = inheritedItems.filter((m) => typeof m.forkedFromUuid === 'string' && parentUuidSet.has(m.forkedFromUuid));
  assert.ok(withForkedFrom.length >= 1, '继承消息须附带指向母会话源 UUID 的 forkedFromUuid');

  // 4) 由多条底层记录聚合而成的助手回合消息带 coveredUuids；单条用户消息严格省略
  const mergedAssistant = messages.find((m) => m?.role === 'assistant' && Array.isArray(m.coveredUuids) && m.coveredUuids.length >= 2);
  assert.ok(mergedAssistant, '多条记录聚合的助手回合须附带 coveredUuids 数组（>=2 项）');
  assert.equal('coveredUuids' in ownUserMsg, false, '单条记录构成的消息须严格省略 coveredUuids');

  // 5) 分页只拉最新 1 条（未触及继承分界线）时，顶层仍须返回跨页 inheritanceSummary
  const tailRes = await srv.api('GET', `/api/sessions/${bSid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=2`);
  assert.equal(tailRes.status, 200);
  assert.equal(tailRes.json?.inheritanceSummary?.inheritedTurnCount, 6, '仅拉支线尾部消息时 inheritanceSummary 仍须准确跨页统计');
});

test('R365-T09 相邻既有回归：普通非支线会话 messages 严格省略 inheritanceSummary 与 inherited', async () => {
  const plain = srv.seedSession(ws, {
    title: 'T09普通非支线会话',
    turns: [
      { q: 'T09_Q1', a: 'T09_A1' },
      { q: 'T09_Q2', a: 'T09_A2' },
    ],
  });
  const res = await srv.api('GET', `/api/sessions/${plain.sid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=20`);
  assert.equal(res.status, 200);
  assert.equal('inheritanceSummary' in (res.json || {}), false, '无继承历史的普通会话须严格省略 inheritanceSummary');
  for (const m of res.json?.messages || []) {
    assert.equal('inherited' in m, false, '普通会话消息须严格省略 inherited');
    assert.equal('coveredUuids' in m, false, '单条记录构成的消息须严格省略 coveredUuids');
  }
  assert.ok(res.text.includes('T09_A1') && res.text.includes('T09_A2'), '普通会话内容完整返回');
});

test('R365-T10 公网隧道 401 与 readonly-approve：全部支线写端点（含 promote）先返端点级 403 早于 413/400', async () => {
  const parent = srv.seedSession(ws, { title: 'T10隧道只读主会话' });
  const localBranch = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T10既有支线' })).json.sessionId;
  const setPwd = await srv.api('POST', '/api/tunnel/password', { password: STRONG_PWD, revokeExistingSessions: true });
  assert.equal(setPwd.status, 200);

  const ro = await srv.startTunnelAndLogin('readonly-approve', 'r365-ro', '203.0.113.101', STRONG_PWD);
  const roHdr = () => tunnelHeaders(ro.hostname, { cfIp: '203.0.113.101', cookie: ro.cookie });

  try {
    // 1) 未认证远端请求 -> 401
    const unauth = await httpRaw(srv.port, {
      method: 'POST',
      path: `/api/side-branches/${localBranch}/promote`,
      headers: tunnelHeaders(ro.hostname, { cfIp: '203.0.113.101', cookie: null }),
      body: { projectHash: ws.hash },
    });
    assert.equal(unauth.status, 401, `未认证远端升格应先返 401，实际 ${unauth.status}`);

    // 2) readonly-approve：promote 合法体、畸形 JSON、超 1 MiB 一律先返端点级 403 TUNNEL_SCOPE_RESTRICTED
    const oversize = JSON.stringify({ projectHash: ws.hash, pad: 'a'.repeat(1024 * 1024 + 128) });
    for (const [label, method, p, body] of [
      ['ro promote valid', 'POST', `/api/side-branches/${localBranch}/promote`, { projectHash: ws.hash }],
      ['ro promote malformed', 'POST', `/api/side-branches/${localBranch}/promote`, '{broken'],
      ['ro promote oversize', 'POST', `/api/side-branches/${localBranch}/promote`, oversize],
      ['ro create malformed', 'POST', '/api/side-branches', '{broken'],
      ['ro patch oversize', 'PATCH', `/api/side-branches/${localBranch}`, oversize],
    ]) {
      const r = await httpRaw(srv.port, { method, path: p, headers: roHdr(), body });
      assertErrorEnvelope(r, 403, 'TUNNEL_SCOPE_RESTRICTED', srv.home, label);
    }
  } finally {
    await srv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
  }
});

test('R365-T11 公网隧道 standard 模式：升格端点级 403 早于 413/400；noTools:false 字段级 403 晚于 413/400；省略强制 noTools:true', async () => {
  const parent = srv.seedSession(ws, { title: 'T11标准受限主会话' });
  const std = await srv.startTunnelAndLogin('standard', 'r365-std', '203.0.113.102', STRONG_PWD);
  const stdHdr = () => tunnelHeaders(std.hostname, { cfIp: '203.0.113.102', cookie: std.cookie });

  try {
    // 1) standard 模式省略 noTools 创建支线 -> 服务端强制按 noTools: true 创建并返回 noTools: true
    const created = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/side-branches',
      headers: stdHdr(),
      body: { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T11标准默认支线' },
    });
    assert.equal(created.status, 200, `standard 创建支线应返 200: ${created.text}`);
    assert.equal(created.json?.branch?.noTools, true, 'standard 模式省略 noTools 时必须强制返回 noTools: true');
    const stdSid = created.json.sessionId;

    // 2) standard 模式升格端点：合法体、畸形 JSON、超 1 MiB 一律先返端点级 403 TUNNEL_SCOPE_RESTRICTED
    const oversize = JSON.stringify({ projectHash: ws.hash, pad: 'b'.repeat(1024 * 1024 + 128) });
    for (const [label, body] of [
      ['std promote valid', { projectHash: ws.hash }],
      ['std promote malformed', '{broken'],
      ['std promote oversize', oversize],
    ]) {
      const r = await httpRaw(srv.port, {
        method: 'POST',
        path: `/api/side-branches/${stdSid}/promote`,
        headers: stdHdr(),
        body,
      });
      assertErrorEnvelope(r, 403, 'TUNNEL_SCOPE_RESTRICTED', srv.home, label);
    }

    // 3) standard 模式字段级校验顺序：畸形 JSON 与非布尔 noTools 先返 400 SIDE_BRANCH_INVALID_INPUT
    const badJsonCreate = await httpRaw(srv.port, { method: 'POST', path: '/api/side-branches', headers: stdHdr(), body: '{broken' });
    assertErrorEnvelope(badJsonCreate, 400, 'SIDE_BRANCH_INVALID_INPUT', srv.home, 'std create bad json');
    const badTypeCreate = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/side-branches',
      headers: stdHdr(),
      body: { parentSessionId: parent.sid, projectHash: ws.hash, noTools: 'false' },
    });
    assertErrorEnvelope(badTypeCreate, 400, 'SIDE_BRANCH_INVALID_INPUT', srv.home, 'std create non-bool noTools');
    const badTypePatch = await httpRaw(srv.port, {
      method: 'PATCH',
      path: `/api/side-branches/${stdSid}`,
      headers: stdHdr(),
      body: { noTools: 'false' },
    });
    assertErrorEnvelope(badTypePatch, 400, 'SIDE_BRANCH_INVALID_INPUT', srv.home, 'std patch non-bool noTools');

    // 4) standard 模式显式传 noTools: false -> 经 413/400 后返字段级 403 TUNNEL_SCOPE_RESTRICTED
    const createNoToolsFalse = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/side-branches',
      headers: stdHdr(),
      body: { parentSessionId: parent.sid, projectHash: ws.hash, noTools: false },
    });
    assertErrorEnvelope(createNoToolsFalse, 403, 'TUNNEL_SCOPE_RESTRICTED', srv.home, 'std create noTools:false');

    const patchNoToolsFalse = await httpRaw(srv.port, {
      method: 'PATCH',
      path: `/api/side-branches/${stdSid}`,
      headers: stdHdr(),
      body: { noTools: false },
    });
    assertErrorEnvelope(patchNoToolsFalse, 403, 'TUNNEL_SCOPE_RESTRICTED', srv.home, 'std patch noTools:false');
  } finally {
    await srv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
  }
});
