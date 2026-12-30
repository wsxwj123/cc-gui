// r365-sidebranch-antigravity-ux API 纯黑盒验收（一）：R365-T01 – R365-T04
// 覆盖 POST /api/side-branches/:sessionId/promote 主路径、流式受限零工具升格与 WS 顺序、业务错误与全写端点入参/体积校验
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  assertErrorEnvelope,
  assertPublicBranchMeta,
  countJsonlFiles,
  httpRaw,
  newUuid,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

let srv;
let ws;

test.before(async () => {
  srv = await startIsolatedServer({ tag: 'api-promote' });
  ws = srv.createWorkspace('r365-api-a');
});

test.after(async () => {
  if (srv) await srv.stop();
});

test('R365-T01 升格支线为主会话：返回契约字段、WS 广播 remove、列表移除且删原母会话零波及', async () => {
  const parent = srv.seedSession(ws, { title: 'T01升格母会话' });
  const cRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'T01待升格支线',
  });
  assert.equal(cRes.status, 200, `前置创建支线应返 200: ${cRes.text}`);
  const bSid = cRes.json.sessionId;
  assertPublicBranchMeta(cRes.json.branch, 'T01 created branch');

  // 先让支线产生 1 轮自身对话
  await srv.sendAndWaitDone({
    sessionId: bSid,
    cwd: ws.cwd,
    prompt: 'T01_BRANCH_UNIQUE_Q',
    permissionMode: 'default',
  });

  const wsClient = await srv.openWs();
  try {
    const pRes = await srv.api('POST', `/api/side-branches/${bSid}/promote`, { projectHash: ws.hash });
    assert.equal(pRes.status, 200, `升格支线应返 200，实际 ${pRes.status}: ${pRes.text}`);
    assert.deepEqual(pRes.json, {
      ok: true,
      sessionId: bSid,
      previousParentSessionId: parent.sid,
      promoted: true,
    });

    const removeEv = await wsClient.waitMsg(
      (m) => m?.type === 'side-branches:delta' && m.op === 'remove' && m.sessionId === bSid,
      10_000,
    );
    assert.ok(removeEv, '升格后须广播 side-branches:delta { op: "remove", sessionId }');

    // GET /api/side-branches 不再包含该会话
    const listRes = await srv.api('GET', '/api/side-branches');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json?.branches?.[bSid], undefined, '升格后支线列表不得再包含该会话');

    // 删除原母会话不波及已升格独立主会话
    const delParent = await srv.api('DELETE', `/api/sessions/${parent.sid}?projectHash=${encodeURIComponent(ws.hash)}`);
    assert.equal(delParent.status, 200);

    const msgsAfter = await srv.api('GET', `/api/sessions/${bSid}/messages?projectHash=${encodeURIComponent(ws.hash)}&limit=50`);
    assert.equal(msgsAfter.status, 200, `删原母会话后已升格会话须可正常读取: ${msgsAfter.text}`);
    assert.ok(msgsAfter.text.includes('T01_BRANCH_UNIQUE_Q'), '已升格会话自身历史须 100% 完好');
    assert.ok(msgsAfter.text.includes('T01升格母会话：第一轮问题'), '已升格会话继承历史须 100% 完好');
  } finally {
    wsClient.close();
  }
});

test('R365-T02 流式运行中零工具且原被父收紧受限的支线升格：先广播 session-sync 再 remove、不断流、不汇报、下轮恢复工具', async () => {
  const run = uniq('t02');
  const parent = srv.seedSession(ws, { title: 'T02受限父会话' });
  // 父会话切至受限档位 plan
  await srv.sendAndWaitDone({
    sessionId: parent.sid,
    cwd: ws.cwd,
    prompt: 'T02父会话切受限档位',
    permissionMode: 'plan',
  });

  // 创建同时带 noTools: true 与 notifyParent: true 的支线
  const cRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'T02零工具受限支线',
    noTools: true,
    notifyParent: true,
  });
  assert.equal(cRes.status, 200, `前置创建支线应返 200: ${cRes.text}`);
  const bSid = cRes.json.sessionId;
  assert.equal(cRes.json.branch?.noTools, true, '创建时传入 noTools: true 须立即生效');
  assert.equal(cRes.json.branch?.notifyParent, true, '创建时传入 notifyParent: true 须立即生效');

  const startFlag = `t02-start-${run}.flag`;
  const goFlag = `t02-go-${run}.flag`;
  srv.writeScript(`t02_stream_${run}`, [
    { touchFile: startFlag },
    { say: `T02_STREAM_BEFORE_${run}` },
    { waitFile: goFlag, timeoutMs: 25_000 },
    { say: `T02_STREAM_AFTER_${run}` },
  ]);

  const wsClient = await srv.openWs();
  let sse = null;
  try {
    const chatRes = await srv.api('POST', '/api/chat', {
      sessionId: bSid,
      cwd: ws.cwd,
      prompt: `T02流式升格任务 R345_SCRIPT:t02_stream_${run}`,
      permissionMode: 'default',
    });
    assert.equal(chatRes.status, 200, `启动支线流式运行应返 200: ${chatRes.text}`);
    sse = srv.openSse(chatRes.json.pid);
    assert.ok(await waitFor(() => srv.hasCtl(startFlag), 15_000), '支线须已进入流式运行态');

    const pRes = await srv.api('POST', `/api/side-branches/${bSid}/promote`, { projectHash: ws.hash });
    assert.equal(pRes.status, 200, `流式运行中升格应返 200: ${pRes.text}`);
    assert.equal(pRes.json?.promoted, true);

    // 校验 WS 广播严格先后顺序：先 session-sync（含受限权限档位），再 side-branches:delta remove
    const removeEv = await wsClient.waitMsg(
      (m) => m?.type === 'side-branches:delta' && m.op === 'remove' && m.sessionId === bSid,
      10_000,
    );
    assert.ok(removeEv, '须广播 side-branches:delta remove');

    const syncIdx = wsClient.msgs.findIndex(
      (m) => m?.type === 'session-sync' && m.permissionModes && typeof m.permissionModes[bSid] === 'string',
    );
    const removeIdx = wsClient.msgs.findIndex(
      (m) => m?.type === 'side-branches:delta' && m.op === 'remove' && m.sessionId === bSid,
    );
    assert.ok(syncIdx >= 0, '触发受限权限固化时须广播 session-sync permissionModes');
    assert.ok(syncIdx < removeIdx, `session-sync(idx=${syncIdx}) 必须严格早于 side-branches:delta remove(idx=${removeIdx})`);

    const solidifiedMode = wsClient.msgs[syncIdx].permissionModes[bSid];
    assert.notEqual(solidifiedMode, 'bypassPermissions', '固化权限档位不得自动提权为 bypassPermissions');

    // 放行流式收尾，确认不断流且未向原母会话发 interrupt
    const interrupted = srv.readCliLogs().some((l) => l.kind === 'control_req' && l.sid === bSid && l.subtype === 'interrupt');
    assert.equal(interrupted, false, '升格不得中断正在运行的流式回合');
    srv.touchCtl(goFlag);
    const doneEv = await sse.waitEvent((e) => e && (e.type === 'done' || e.type === 'result'), 20_000);
    assert.ok(doneEv, '升格后当前流式回合须不断流正常结束');

    // 确认本轮结束后不向原母会话自动汇报
    await new Promise((r) => setTimeout(r, 400));
    const parentTurns = srv.readCliLogs().filter((l) => l.kind === 'turn_start' && l.sid === parent.sid);
    assert.equal(
      parentTurns.some((t) => String(t.text || '').includes(bSid) || String(t.text || '').includes('T02_STREAM_AFTER')),
      false,
      '升格后本轮结束绝不得向原母会话自动汇报',
    );

    // 下一轮应回收旧零工具进程槽，恢复正常工具能力（不传 disallowedTools 全禁）
    srv.clearCliLogs();
    await srv.sendAndWaitDone({
      sessionId: bSid,
      cwd: ws.cwd,
      prompt: `T02_NEXT_TURN_${run}`,
      permissionMode: solidifiedMode,
    });
    const nextLog = srv.readCliLogs().find((l) => l.kind === 'spawn' || l.kind === 'turn_start');
    assert.ok(nextLog, '下轮应正常启动 CLI');
    if (nextLog?.args && Array.isArray(nextLog.args)) {
      const joined = nextLog.args.join(' ');
      assert.ok(!joined.includes('--tools ""') && !joined.includes('--tools='), `升格后下轮不应再锁定零工具: ${joined}`);
    }
  } finally {
    if (sse) sse.close();
    wsClient.close();
  }
});

test('R365-T03 升格业务级错误：非支线与已升格返 404 SIDE_BRANCH_NOT_FOUND，跨区/缺失/软链返 404 SESSION_NOT_FOUND', async () => {
  const wsB = srv.createWorkspace('r365-api-b');
  const mainSession = srv.seedSession(ws, { title: 'T03非支线主会话' });
  const cRes = await srv.api('POST', '/api/side-branches', { parentSessionId: mainSession.sid, projectHash: ws.hash, title: 'T03支线' });
  assert.equal(cRes.status, 200);
  const bSid = cRes.json.sessionId;

  // 1) 非支线调用升格 -> 404 SIDE_BRANCH_NOT_FOUND
  const nonBranch = await srv.api('POST', `/api/side-branches/${mainSession.sid}/promote`, { projectHash: ws.hash });
  assertErrorEnvelope(nonBranch, 404, 'SIDE_BRANCH_NOT_FOUND', srv.home, 'non-branch promote');

  // 2) 跨工作区 projectHash 错配 -> 404 SESSION_NOT_FOUND（先于或按业务级校验）
  const wrongWs = await srv.api('POST', `/api/side-branches/${bSid}/promote`, { projectHash: wsB.hash });
  assertErrorEnvelope(wrongWs, 404, 'SESSION_NOT_FOUND', srv.home, 'cross-workspace promote');

  // 3) 首次升格成功 -> 再次升格返 404 SIDE_BRANCH_NOT_FOUND
  const okRes = await srv.api('POST', `/api/side-branches/${bSid}/promote`, { projectHash: ws.hash });
  assert.equal(okRes.status, 200);
  const repeatRes = await srv.api('POST', `/api/side-branches/${bSid}/promote`, { projectHash: ws.hash });
  assertErrorEnvelope(repeatRes, 404, 'SIDE_BRANCH_NOT_FOUND', srv.home, 'already promoted');

  // 4) 底层会话文件缺失 -> 404 SESSION_NOT_FOUND
  const missRes = await srv.api('POST', '/api/side-branches', { parentSessionId: mainSession.sid, projectHash: ws.hash, title: 'T03待删文件支线' });
  assert.equal(missRes.status, 200);
  const missSid = missRes.json.sessionId;
  fs.unlinkSync(path.join(ws.pDir, `${missSid}.jsonl`));
  const missPromote = await srv.api('POST', `/api/side-branches/${missSid}/promote`, { projectHash: ws.hash });
  assertErrorEnvelope(missPromote, 404, 'SESSION_NOT_FOUND', srv.home, 'missing jsonl promote');

  // 5) 底层文件替换为符号链接 -> 404 SESSION_NOT_FOUND 且不读取/泄露目标内容
  const symRes = await srv.api('POST', '/api/side-branches', { parentSessionId: mainSession.sid, projectHash: ws.hash, title: 'T03软链支线' });
  assert.equal(symRes.status, 200);
  const symSid = symRes.json.sessionId;
  const symFile = path.join(ws.pDir, `${symSid}.jsonl`);
  const secretFile = path.join(srv.runDir, 'secret-outside-r365.txt');
  fs.writeFileSync(secretFile, 'R365_TOP_SECRET_SYMLINK_PAYLOAD\n', { mode: 0o600 });
  fs.unlinkSync(symFile);
  fs.symlinkSync(secretFile, symFile);
  const symPromote = await srv.api('POST', `/api/side-branches/${symSid}/promote`, { projectHash: ws.hash });
  assertErrorEnvelope(symPromote, 404, 'SESSION_NOT_FOUND', srv.home, 'symlink promote');
  assert.ok(!symPromote.text.includes('R365_TOP_SECRET_SYMLINK_PAYLOAD'), '严禁泄露软链目标文件内容');
});

test('R365-T04 全支线写端点校验矩阵：400 SIDE_BRANCH_INVALID_INPUT、413 SIDE_BRANCH_PAYLOAD_TOO_LARGE、防原型污染与 GET 既有回归', async () => {
  const parent = srv.seedSession(ws, { title: 'T04校验主会话' });
  const cRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T04校验支线' });
  assert.equal(cRes.status, 200);
  const bSid = cRes.json.sessionId;
  const filesBefore = countJsonlFiles(ws.pDir);

  // 非法 UUID -> 400 SIDE_BRANCH_INVALID_INPUT
  const badUuidPromote = await srv.api('POST', '/api/side-branches/not-a-uuid/promote', { projectHash: ws.hash });
  assertErrorEnvelope(badUuidPromote, 400, 'SIDE_BRANCH_INVALID_INPUT', srv.home, 'bad uuid promote');

  // 畸形 JSON -> 400 SIDE_BRANCH_INVALID_INPUT
  for (const [m, p] of [
    ['POST', '/api/side-branches'],
    ['PATCH', `/api/side-branches/${bSid}`],
    ['POST', `/api/side-branches/${bSid}/promote`],
  ]) {
    const r = await httpRaw(srv.port, { method: m, path: p, body: '{broken-json' });
    assertErrorEnvelope(r, 400, 'SIDE_BRANCH_INVALID_INPUT', srv.home, `malformed json ${m} ${p}`);
  }

  // promote: 空体、非对象、缺/非法 projectHash、未声明字段、原型污染键名
  const badPromoteBodies = [
    '',
    '[]',
    '"str"',
    'null',
    '{}',
    JSON.stringify({ projectHash: '' }),
    JSON.stringify({ projectHash: '../etc' }),
    JSON.stringify({ projectHash: ws.hash, extra: 1 }),
    `{"projectHash":"${ws.hash}","__proto__":{"polluted":true}}`,
    `{"projectHash":"${ws.hash}","constructor":{}}`,
    `{"projectHash":"${ws.hash}","prototype":{}}`,
  ];
  for (const body of badPromoteBodies) {
    const r = await httpRaw(srv.port, {
      method: 'POST',
      path: `/api/side-branches/${bSid}/promote`,
      body,
    });
    assertErrorEnvelope(r, 400, 'SIDE_BRANCH_INVALID_INPUT', srv.home, `bad promote body: ${body.slice(0, 60)}`);
  }

  // create: 非布尔 noTools / notifyParent、额外字段、非法键名
  const badCreateBodies = [
    JSON.stringify({ parentSessionId: parent.sid, projectHash: ws.hash, noTools: 'true' }),
    JSON.stringify({ parentSessionId: parent.sid, projectHash: ws.hash, notifyParent: 1 }),
    JSON.stringify({ parentSessionId: parent.sid, projectHash: ws.hash, unknownField: true }),
    `{"parentSessionId":"${parent.sid}","projectHash":"${ws.hash}","__proto__":{}}`,
  ];
  for (const body of badCreateBodies) {
    const r = await httpRaw(srv.port, { method: 'POST', path: '/api/side-branches', body });
    assertErrorEnvelope(r, 400, 'SIDE_BRANCH_INVALID_INPUT', srv.home, `bad create body: ${body.slice(0, 60)}`);
  }

  // 超 1 MiB 请求体 -> 413 SIDE_BRANCH_PAYLOAD_TOO_LARGE
  const oversizeBody = JSON.stringify({ projectHash: ws.hash, pad: 'x'.repeat(1024 * 1024 + 128) });
  for (const [m, p] of [
    ['POST', '/api/side-branches'],
    ['PATCH', `/api/side-branches/${bSid}`],
    ['POST', `/api/side-branches/${bSid}/promote`],
  ]) {
    const r = await httpRaw(srv.port, { method: m, path: p, body: oversizeBody });
    assertErrorEnvelope(r, 413, 'SIDE_BRANCH_PAYLOAD_TOO_LARGE', srv.home, `oversize ${m} ${p}`);
  }

  assert.equal(countJsonlFiles(ws.pDir), filesBefore, '被拒请求不得创建任何会话文件');

  // 相邻既有回归：GET /api/side-branches 正常且维持 12 个公开字段
  const getRes = await srv.api('GET', '/api/side-branches');
  assert.equal(getRes.status, 200);
  assertPublicBranchMeta(getRes.json?.branches?.[bSid], 'GET regression branch');
});
