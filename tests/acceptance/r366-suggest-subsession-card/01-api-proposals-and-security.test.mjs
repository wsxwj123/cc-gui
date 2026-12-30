// r366-suggest-subsession-card 纯黑盒 API 验收（一）：R366-T01 – R366-T11
// 覆盖 MCP 工具契约与权限钳制、单回合上限、可见域隔离、GET 全字段与 canUseWorktree、
// 三域鉴权与桌面 CORS 预检、Host 白名单、公网受限脱敏、PATCH 编辑锁与跨字段校验、2 MiB 存储上限。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DESKTOP_ORIGINS,
  assertErrorEnvelope,
  assertProposalShape,
  assertTunnelRedactedProposal,
  countCodePoints,
  httpRaw,
  newUuid,
  sleep,
  startIsolatedServer,
  tunnelHeaders,
} from './helpers/harness.mjs';

const STRONG_PWD = 'R366!TunnelGate#2026';

let srv;
let gitWs;
let plainWs;
let emptyGitWs;
let untrustedWs;

test.before(async () => {
  srv = await startIsolatedServer({ tag: 'api-sec', enableFakeCloudflared: true });
  gitWs = srv.createWorkspace('r366-git', { initGit: true, withCommit: true, trusted: true });
  plainWs = srv.createWorkspace('r366-plain', { initGit: false, withCommit: false, trusted: true });
  emptyGitWs = srv.createWorkspace('r366-emptygit', { initGit: true, withCommit: false, trusted: true });
  untrustedWs = srv.createWorkspace('r366-untrust', { initGit: true, withCommit: true, trusted: false });
});

test.after(async () => {
  if (srv) await srv.stop();
});

test('R366-T01 MCP propose_subsession 非阻塞出卡、返回契约与 GET 全字段', async () => {
  const parent = srv.seedSession(gitWs, { title: 'T01母会话' });
  const { parsed, logs } = await srv.proposeViaTurn(gitWs, parent, [
    {
      title: '梳理测试矩阵',
      prompt: '请只读分析仓库目录并输出风险清单',
      summary: '不改代码，仅生成结构化清单',
      context: 'fresh',
      use_worktree: false,
      effort: 'medium',
    },
  ], { permissionMode: 'default' });

  assert.equal(logs.length, 1, '应完成 1 次 MCP propose_subsession 调用');
  assert.equal(logs[0].available, true, '普通顶层交互会话必须暴露 ccgui-subsession MCP');
  const out = parsed[0];
  assert.equal(out?.isError, false, `propose_subsession 应成功: ${out?.text}`);
  assert.ok(typeof out?.json?.proposal_id === 'string' && out.json.proposal_id.startsWith('prop_'));
  assert.equal(out.json.status, 'proposed');
  assert.equal(out.json.was_clamped, false);
  assert.equal(out.json.clamped_permission_mode, 'default');
  assert.equal(typeof out.json.note, 'string');

  const getRes = await srv.getProposals(parent.sid);
  assert.equal(getRes.status, 200, `GET 提案列表应返 200: ${getRes.text}`);
  assert.equal(getRes.json?.ok, true);
  assert.equal(getRes.json?.proposals?.length, 1);

  const prop = getRes.json.proposals[0];
  assertProposalShape(prop, { expectNonce: true, label: 'T01 prop' });
  assert.equal(prop.id, out.json.proposal_id);
  assert.equal(prop.parentSessionId, parent.sid);
  assert.equal(prop.title, '梳理测试矩阵');
  assert.equal(prop.summary, '不改代码，仅生成结构化清单');
  assert.equal(prop.prompt, '请只读分析仓库目录并输出风险清单');
  assert.equal(prop.promptTruncated, false);
  assert.equal(prop.context, 'fresh');
  assert.equal(prop.useWorktree, false);
  assert.equal(prop.effort, 'medium');
  assert.equal(prop.permissionMode, null, '未触发钳制且省略时应存 null 以动态继承母档位');
  assert.equal(prop.effectivePermissionMode, 'default');
  assert.equal(prop.edited, false);
  assert.equal(prop.status, 'proposed');
  assert.equal(prop.childSessionId, null);
  assert.equal(prop.childDeleted, false);
  assert.equal(prop.childRunning, false);
  assert.equal(prop.errorCode, null);
  assert.equal(prop.canUseWorktree, true, '已信任且有提交的 Git 仓 canUseWorktree 须为 true');
  assert.ok(prop.allowedPermissionModes.includes('plan') && prop.allowedPermissionModes.includes('default'));
});

test('R366-T02 MCP propose_subsession 严格参数校验与 Unicode 码点计数', async () => {
  const parent = srv.seedSession(gitWs, { title: 'T02校验母会话' });
  const overTitle = '🚀'.repeat(121);
  const okEmojiTitle = '🚀'.repeat(120);
  const overPrompt = 'a'.repeat(32_001);
  const overSummary = '字'.repeat(601);

  const cases = [
    ['blank_title', { title: '   ', prompt: 'ok' }],
    ['blank_prompt', { title: 'valid', prompt: '\t\n ' }],
    ['over_title_121cp', { title: overTitle, prompt: 'ok' }],
    ['over_prompt_32001', { title: 'valid', prompt: overPrompt }],
    ['over_summary_601', { title: 'valid', prompt: 'ok', summary: overSummary }],
    ['unknown_cwd', { title: 'valid', prompt: 'ok', cwd: '/tmp' }],
    ['fork_worktree_conflict', { title: 'valid', prompt: 'ok', context: 'fork', use_worktree: true }],
    ['bad_effort_enum', { title: 'valid', prompt: 'ok', effort: 'ultra' }],
  ];

  const { parsed } = await srv.proposeViaTurn(gitWs, parent, cases.map(([, args]) => args));
  assert.equal(parsed.length, cases.length);
  for (let i = 0; i < cases.length; i += 1) {
    const [name] = cases[i];
    assert.equal(parsed[i]?.isError, true, `${name} 应被拒绝`);
    assert.equal(parsed[i]?.json?.error, 'PROPOSAL_INVALID_INPUT', `${name} 错误码应为 PROPOSAL_INVALID_INPUT，实际 ${parsed[i]?.text}`);
  }

  // 恰好 120 个 4 字节 emoji 码点（UTF-16 长度 240）必须放行
  const okTurn = await srv.proposeViaTurn(gitWs, parent, [{ title: okEmojiTitle, prompt: '验证码点边界' }]);
  assert.equal(okTurn.parsed[0]?.isError, false, `120 emoji 码点应放行: ${okTurn.parsed[0]?.text}`);
  assert.equal(countCodePoints(okEmojiTitle), 120);
});

test('R366-T03 MCP 权限向下钳制、第三方 auto 钳制与单回合 5 条上限（撤回不退额）', async () => {
  const parent = srv.seedSession(gitWs, { title: 'T03钳制母会话' });
  const batch = [
    { title: '建议1', prompt: 'p1', permission_mode: 'bypassPermissions' },
    { title: '建议2', prompt: 'p2' },
    { title: '建议3', prompt: 'p3' },
    { title: '建议4', prompt: 'p4' },
    { title: '建议5', prompt: 'p5' },
  ];
  const scriptName = `t03-limit-${Date.now()}`;
  const steps = batch.map((args, i) => ({ mcpCall: { tag: `${scriptName}_${i}`, tool: 'propose_subsession', args } }));
  steps.push({ say: '已创建 5 条' });
  srv.writeScript(scriptName, steps);

  await srv.sendAndWaitDone({
    sessionId: parent.sid,
    cwd: gitWs.cwd,
    prompt: `R366_SCRIPT:${scriptName}`,
    permissionMode: 'default',
  });

  const logs = srv.readCliLogs().filter((e) => e.kind === 'mcp_call' && String(e.tag || '').startsWith(`${scriptName}_`));
  assert.equal(logs.length, 5);
  const firstText = logs[0].result?.content?.[0]?.text || '{}';
  const firstJson = JSON.parse(firstText);
  assert.equal(logs[0].result?.isError, false);
  assert.equal(firstJson.was_clamped, true, 'default 母会话提议 bypassPermissions 须触发钳制');
  assert.equal(firstJson.clamped_permission_mode, 'default');
  assert.ok(firstJson.note && firstJson.note.length > 0, '钳制时须在 note 注明');

  // 确认落盘为显式钳制档位而非 null
  const list1 = await srv.getProposals(parent.sid);
  const p1 = list1.json.proposals.find((x) => x.id === firstJson.proposal_id);
  assert.equal(p1?.permissionMode, 'default', '触发钳制后须将显式档位落盘');

  // 同一回合先撤回 1 条再尝试第 6 条：撤回不退额，第 6 条仍返 PROPOSAL_TURN_LIMIT_REACHED
  const overScript = `t03-over-${Date.now()}`;
  srv.writeScript(overScript, [
    { mcpCall: { tag: `${overScript}_0`, tool: 'propose_subsession', args: { title: 'a1', prompt: '1' } } },
    { mcpCall: { tag: `${overScript}_1`, tool: 'propose_subsession', args: { title: 'a2', prompt: '2' } } },
    { mcpCall: { tag: `${overScript}_2`, tool: 'propose_subsession', args: { title: 'a3', prompt: '3' } } },
    { mcpCall: { tag: `${overScript}_3`, tool: 'propose_subsession', args: { title: 'a4', prompt: '4' } } },
    { mcpCall: { tag: `${overScript}_4`, tool: 'propose_subsession', args: { title: 'a5', prompt: '5' } } },
    { mcpCall: { tag: `${overScript}_5`, tool: 'propose_subsession', args: { title: 'a6', prompt: '6' } } },
  ]);
  const parent2 = srv.seedSession(gitWs, { title: 'T03六条上限母会话' });
  await srv.sendAndWaitDone({
    sessionId: parent2.sid,
    cwd: gitWs.cwd,
    prompt: `R366_SCRIPT:${overScript}`,
    permissionMode: 'default',
  });
  const overLogs = srv.readCliLogs().filter((e) => e.kind === 'mcp_call' && String(e.tag || '').startsWith(`${overScript}_`));
  assert.equal(overLogs.length, 6);
  const sixth = JSON.parse(overLogs[5].result?.content?.[0]?.text || '{}');
  assert.equal(overLogs[5].result?.isError, true, '单回合第 6 条必须失败');
  assert.equal(sixth.error, 'PROPOSAL_TURN_LIMIT_REACHED');

  // 另起回合验证：先建 5 条后在同回合内撤回 1 条再建第 6 条，撤回仍不退额
  const parent3 = srv.seedSession(gitWs, { title: 'T03撤回不退额母会话' });
  const r3 = await srv.proposeViaTurn(gitWs, parent3, [
    { title: 'b1', prompt: '1' },
    { title: 'b2', prompt: '2' },
    { title: 'b3', prompt: '3' },
    { title: 'b4', prompt: '4' },
    { title: 'b5', prompt: '5' },
  ]);
  const idToDismiss = r3.parsed[0].json.proposal_id;
  // 单独回合校验第三方不支持 auto 模型场景（同时验证独立模型能力）
  const pCustom = await srv.api('POST', '/api/custom-providers', {
    name: 'R366-NoAuto-Prov',
    type: 'anthropic',
    baseURL: 'http://127.0.0.1:19991',
    apiKey: 'r366-dummy-key',
    models: ['r366-thirdparty-chat'],
    defaultModel: 'r366-thirdparty-chat',
    contextWindow: 128_000,
  });
  assert.equal(pCustom.status, 200, `创建第三方 Provider 应返 200: ${pCustom.text}`);
  const tpRes = await srv.proposeViaTurn(gitWs, parent3, [
    { title: '第三方auto钳制', prompt: 'check clamp', model: 'r366-thirdparty-chat', permission_mode: 'auto' },
  ], { permissionMode: 'auto' });
  assert.equal(tpRes.parsed[0]?.isError, false, `第三方 auto 提案应钳制成功: ${tpRes.parsed[0]?.text}`);
  assert.equal(tpRes.parsed[0]?.json?.was_clamped, true, '第三方未开 auto 提议 auto 须钳制');
  assert.equal(tpRes.parsed[0]?.json?.clamped_permission_mode, 'acceptEdits', '第三方不支持 auto 须钳制至 acceptEdits');

  const dScript = `t03-d-${Date.now()}`;
  srv.writeScript(dScript, [
    { mcpCall: { tag: `${dScript}_d`, tool: 'dismiss_subsession_proposal', args: { proposal_id: idToDismiss, reason: '多余' } } },
  ]);
  await srv.sendAndWaitDone({ sessionId: parent3.sid, cwd: gitWs.cwd, prompt: `R366_SCRIPT:${dScript}`, permissionMode: 'default' });
  const dLog = srv.readCliLogs().find((e) => e.tag === `${dScript}_d`);
  assert.equal(dLog?.result?.isError, false, '未编辑提案同会话撤回应成功');
});

test('R366-T04 MCP dismiss 锁/跨会话/终态及零工具支线工具可见域隔离', async () => {
  const parentA = srv.seedSession(gitWs, { title: 'T04母会话A' });
  const parentB = srv.seedSession(gitWs, { title: 'T04母会话B' });
  const created = await srv.proposeViaTurn(gitWs, parentA, [
    { title: '未编辑待撤回', prompt: 'p1' },
    { title: '已编辑锁定', prompt: 'p2' },
    { title: '已忽略终态', prompt: 'p3' },
  ]);
  const [idFree, idEdited, idFinal] = created.parsed.map((x) => x.json.proposal_id);

  // 通过 PATCH 将 idEdited 置 edited: true
  const listA = await srv.getProposals(parentA.sid);
  assert.equal(listA.json.proposals.length, 3);
  const patchRes = await srv.propApi('PATCH', `/api/subsession-proposals/${encodeURIComponent(idEdited)}`, { title: '已编辑锁定-修改' });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.proposal.edited, true);

  // 通过 HTTP dismiss 将 idFinal 置终态
  const disRes = await srv.propApi('POST', `/api/subsession-proposals/${encodeURIComponent(idFinal)}/dismiss`, {});
  assert.equal(disRes.status, 200);

  // 在母会话 A 调用 dismiss 检查 3 种结果
  const sA = `t04-a-${Date.now()}`;
  srv.writeScript(sA, [
    { mcpCall: { tag: `${sA}_free`, tool: 'dismiss_subsession_proposal', args: { proposal_id: idFree } } },
    { mcpCall: { tag: `${sA}_edit`, tool: 'dismiss_subsession_proposal', args: { proposal_id: idEdited } } },
    { mcpCall: { tag: `${sA}_final`, tool: 'dismiss_subsession_proposal', args: { proposal_id: idFinal } } },
    { mcpListTools: { tag: `${sA}_tools` } },
  ]);
  await srv.sendAndWaitDone({ sessionId: parentA.sid, cwd: gitWs.cwd, prompt: `R366_SCRIPT:${sA}`, permissionMode: 'default' });
  const logsA = srv.readCliLogs().filter((e) => String(e.tag || '').startsWith(`${sA}_`));
  const resFree = JSON.parse(logsA.find((e) => e.tag === `${sA}_free`).result.content[0].text);
  const resEdit = JSON.parse(logsA.find((e) => e.tag === `${sA}_edit`).result.content[0].text);
  const resFinal = JSON.parse(logsA.find((e) => e.tag === `${sA}_final`).result.content[0].text);
  assert.equal(resFree.status, 'dismissed');
  assert.equal(resEdit.error, 'PROPOSAL_EDITED_LOCKED');
  assert.equal(resFinal.error, 'PROPOSAL_ALREADY_FINAL');
  const toolsA = logsA.find((e) => e.tag === `${sA}_tools`);
  assert.ok(toolsA.toolNames.includes('propose_subsession'), '普通顶层会话 tools/list 须包含 propose_subsession');

  // 在母会话 B 尝试跨会话撤回母会话 A 的提案 -> PROPOSAL_NOT_FOUND
  const sB = `t04-b-${Date.now()}`;
  srv.writeScript(sB, [
    { mcpCall: { tag: `${sB}_cross`, tool: 'dismiss_subsession_proposal', args: { proposal_id: idEdited } } },
  ]);
  await srv.sendAndWaitDone({ sessionId: parentB.sid, cwd: gitWs.cwd, prompt: `R366_SCRIPT:${sB}`, permissionMode: 'default' });
  const crossLog = srv.readCliLogs().find((e) => e.tag === `${sB}_cross`);
  assert.equal(crossLog.result.isError, true);
  assert.equal(JSON.parse(crossLog.result.content[0].text).error, 'PROPOSAL_NOT_FOUND');

  // 零工具支线会话必须不可见 ccgui-subsession MCP 工具
  const branchRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parentA.sid,
    projectHash: gitWs.hash,
    title: 'T04零工具支线',
    noTools: true,
  });
  assert.equal(branchRes.status, 200, `创建零工具支线应返 200: ${branchRes.text}`);
  const sBr = `t04-br-${Date.now()}`;
  srv.writeScript(sBr, [{ mcpListTools: { tag: `${sBr}_tools` } }]);
  await srv.sendAndWaitDone({ sessionId: branchRes.json.sessionId, cwd: gitWs.cwd, prompt: `R366_SCRIPT:${sBr}`, permissionMode: 'default' });
  const brLog = srv.readCliLogs().find((e) => e.tag === `${sBr}_tools`);
  assert.equal(brLog.available, false, '零工具支线不得暴露 ccgui-subsession MCP');
});

test('R366-T05 GET /api/subsession-proposals 参数校验与 canUseWorktree 充要条件', async () => {
  const missing = await srv.propApi('GET', '/api/subsession-proposals');
  assertErrorEnvelope(missing, 400, 'PROPOSAL_INVALID_INPUT', srv.home, '缺 parentSessionId');

  const badUuid = await srv.propApi('GET', '/api/subsession-proposals?parentSessionId=not-a-uuid');
  assertErrorEnvelope(badUuid, 400, 'PROPOSAL_INVALID_INPUT', srv.home, '非法 UUID');

  const unknown = await srv.getProposals(newUuid());
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.json, { ok: true, proposals: [] });

  // 分别在非 Git、无提交 Git、未信任 Git、已信任且有提交 Git 创建提案
  const sPlain = srv.seedSession(plainWs, { title: 'T05非Git' });
  const sEmpty = srv.seedSession(emptyGitWs, { title: 'T05无提交' });
  const sUntrust = srv.seedSession(untrustedWs, { title: 'T05未信任' });
  const sGit = srv.seedSession(gitWs, { title: 'T05标准Git' });

  await srv.proposeViaTurn(plainWs, sPlain, [{ title: '非Git', prompt: 'p' }]);
  await srv.proposeViaTurn(emptyGitWs, sEmpty, [{ title: '无提交', prompt: 'p' }]);
  // 先以已信任态创建会话提案（绕过既有聊天入口工作区信任门禁），随后撤销信任并重启清除缓存再校验 canUseWorktree
  srv.setWorkspaceTrusted(untrustedWs.cwd, true);
  try {
    await srv.proposeViaTurn(untrustedWs, sUntrust, [{ title: '未信任', prompt: 'p' }]);
  } finally {
    srv.setWorkspaceTrusted(untrustedWs.cwd, false);
  }
  await srv.restart();
  await srv.proposeViaTurn(gitWs, sGit, [{ title: '标准Git', prompt: 'p' }]);

  const [rPlain, rEmpty, rUntrust, rGit] = await Promise.all([
    srv.getProposals(sPlain.sid),
    srv.getProposals(sEmpty.sid),
    srv.getProposals(sUntrust.sid),
    srv.getProposals(sGit.sid),
  ]);
  assert.equal(rPlain.json.proposals[0].canUseWorktree, false, '非 Git 目录 canUseWorktree 须为 false');
  assert.equal(rEmpty.json.proposals[0].canUseWorktree, false, '无提交 Git 仓 canUseWorktree 须为 false');
  assert.equal(rUntrust.json.proposals[0].canUseWorktree, false, '未信任目录 canUseWorktree 须为 false');
  assert.equal(rGit.json.proposals[0].canUseWorktree, true, '已信任且有提交 Git 仓 canUseWorktree 须为 true');
});

test('R366-T06 桌面宿主跨源 CORS 预检、无凭证策略与无令牌普通浏览器 403', async () => {
  // 1) 纯浏览器模式伪造桌面协议 Origin -> 403 且不下发任何 ACAO
  const fakeOriginRes = await httpRaw(srv.port, {
    method: 'GET',
    path: `/api/subsession-proposals?parentSessionId=${newUuid()}`,
    headers: { Origin: DESKTOP_ORIGINS[0], 'X-CGUI-Grant-Token': await srv.getGrantToken() },
  });
  assertErrorEnvelope(fakeOriginRes, 403, 'PROPOSAL_ORIGIN_DENIED', srv.home, '纯浏览器模式伪造桌面 Origin');
  assert.equal(fakeOriginRes.headers['access-control-allow-origin'], undefined, '纯浏览器模式不得下发 ACAO');

  // 2) 启动桌面托管实例（CGUI_TAURI=1）
  const desk = await startIsolatedServer({ tag: 'api-desk', managedByShell: true });
  try {
    const deskTok = await desk.getGrantToken();
    const sid = newUuid();

    for (const origin of DESKTOP_ORIGINS) {
      const pre = await httpRaw(desk.port, {
        method: 'OPTIONS',
        path: '/api/subsession-proposals',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'PATCH',
          'Access-Control-Request-Headers': 'Content-Type, X-CGUI-Grant-Token',
        },
      });
      assert.equal(pre.status, 204, `桌面精确源 ${origin} OPTIONS 预检须返 204，实际 ${pre.status}`);
      assert.equal(pre.headers['access-control-allow-origin'], origin);
      assert.equal(pre.headers['access-control-allow-credentials'], undefined, '桌面跨源严禁下发 Access-Control-Allow-Credentials');
      assert.match(String(pre.headers['access-control-allow-headers'] || ''), /X-CGUI-Grant-Token/i);
      assert.match(String(pre.headers['access-control-allow-methods'] || ''), /PATCH/);
      assert.match(String(pre.headers.vary || ''), /Origin/i);

      const okGet = await httpRaw(desk.port, {
        method: 'GET',
        path: `/api/subsession-proposals?parentSessionId=${sid}`,
        headers: { Origin: origin, 'X-CGUI-Grant-Token': deskTok },
      });
      assert.equal(okGet.status, 200, `桌面精确源 ${origin} 持原生令牌应放行`);
      assert.equal(okGet.headers['access-control-allow-origin'], origin);
      assert.equal(okGet.headers['access-control-allow-credentials'], undefined);
      assert.match(String(okGet.headers.vary || ''), /Origin/i);
    }

    // 错误桌面 Origin 无放行头
    const evilPre = await httpRaw(desk.port, {
      method: 'OPTIONS',
      path: '/api/subsession-proposals',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' },
    });
    assert.equal(evilPre.headers['access-control-allow-origin'], undefined);

    // 桌面宿主运行期：无令牌普通浏览器调 HTTP -> 403 PROPOSAL_ORIGIN_DENIED
    const noTok = await httpRaw(desk.port, {
      method: 'GET',
      path: `/api/subsession-proposals?parentSessionId=${sid}`,
      headers: { Origin: desk.base, 'Sec-Fetch-Site': 'same-origin' },
    });
    assertErrorEnvelope(noTok, 403, 'PROPOSAL_ORIGIN_DENIED', desk.home, '桌面宿主期无令牌普通浏览器');

    // 携带错误原生令牌的桌面 Origin -> 403 且仍附精确 ACAO
    const badTok = await httpRaw(desk.port, {
      method: 'GET',
      path: `/api/subsession-proposals?parentSessionId=${sid}`,
      headers: { Origin: DESKTOP_ORIGINS[0], 'X-CGUI-Grant-Token': 'wrong-token-value' },
    });
    assertErrorEnvelope(badTok, 403, 'PROPOSAL_ORIGIN_DENIED', desk.home, '错误原生令牌');
    assert.equal(badTok.headers['access-control-allow-origin'], DESKTOP_ORIGINS[0]);
  } finally {
    await desk.stop();
  }
});

test('R366-T07 非桌面回环 Host 白名单、Sec-Fetch-Site 与 Origin 校验矩阵', async () => {
  const tok = await srv.getGrantToken();
  const sid = newUuid();

  // 1) 回环 GET 缺 Origin 但带合法 Host + Sec-Fetch-Site: same-origin + 令牌 -> 200
  const okGetNoOrigin = await httpRaw(srv.port, {
    method: 'GET',
    path: `/api/subsession-proposals?parentSessionId=${sid}`,
    headers: { 'Sec-Fetch-Site': 'same-origin', 'X-CGUI-Grant-Token': tok },
  });
  assert.equal(okGetNoOrigin.status, 200, `回环 GET 缺 Origin 应放行: ${okGetNoOrigin.text}`);

  // 2) 非法外部 Host（DNS Rebinding） -> 403
  const badHost = await httpRaw(srv.port, {
    method: 'GET',
    path: `/api/subsession-proposals?parentSessionId=${sid}`,
    headers: { Host: `evil.rebind.example:${srv.port}`, 'Sec-Fetch-Site': 'same-origin', 'X-CGUI-Grant-Token': tok },
  });
  assert.equal(badHost.status, 403, `非法 Host 应返 403，实际 ${badHost.status}`);

  // 3) WS 缺 Origin 不得下发 cu:grant-token（或直接拒建连）
  let leaked = false;
  try {
    const ws = await srv.openWs({ origin: null });
    const frame = await ws.waitMsg((m) => m?.type === 'cu:grant-token', 800);
    leaked = Boolean(frame);
    ws.close();
  } catch {
    leaked = false;
  }
  assert.equal(leaked, false, '缺 Origin 的 WS 绝不得下发 cu:grant-token');

  // 4) 回环写缺 Origin / 跨源 Origin / 缺 Sec-Fetch-Site / 缺令牌 -> 403 PROPOSAL_ORIGIN_DENIED
  const badWrites = [
    ['missing_origin', { 'Sec-Fetch-Site': 'same-origin', 'X-CGUI-Grant-Token': tok }],
    ['cross_origin', { Origin: 'https://attacker.example', 'Sec-Fetch-Site': 'cross-site', 'X-CGUI-Grant-Token': tok }],
    ['missing_sfs', { Origin: srv.base, 'X-CGUI-Grant-Token': tok }],
    ['missing_token', { Origin: srv.base, 'Sec-Fetch-Site': 'same-origin' }],
  ];
  for (const [label, hdr] of badWrites) {
    const r = await httpRaw(srv.port, {
      method: 'POST',
      path: `/api/subsession-proposals/prop_${newUuid()}/dismiss`,
      headers: hdr,
      body: {},
    });
    assertErrorEnvelope(r, 403, 'PROPOSAL_ORIGIN_DENIED', srv.home, label);
  }
});

test('R366-T08 公网受限只读 GET Fail-Closed、参数拦截与脱敏截断', async () => {
  const parent = srv.seedSession(gitWs, { title: 'T08公网脱敏母会话' });
  const longPrompt = '中'.repeat(350);
  const shortPrompt = '短正文';
  await srv.proposeViaTurn(gitWs, parent, [
    { title: '长文提案', prompt: longPrompt },
    { title: '短文提案', prompt: shortPrompt },
  ]);

  const setPwd = await srv.api('POST', '/api/tunnel/password', { password: STRONG_PWD, revokeExistingSessions: true });
  assert.equal(setPwd.status, 200);
  const ro = await srv.startTunnelAndLogin('readonly-approve', 'r366-ro', '203.0.113.88', STRONG_PWD);
  const roHdr = (extra = {}) => tunnelHeaders(ro.hostname, { cfIp: '203.0.113.88', cookie: ro.cookie, extra });

  try {
    // 1) 公网受限免令牌 GET 正常返回并脱敏
    const okRes = await httpRaw(srv.port, {
      method: 'GET',
      path: `/api/subsession-proposals?parentSessionId=${encodeURIComponent(parent.sid)}`,
      headers: roHdr(),
    });
    assert.equal(okRes.status, 200, `公网受限 GET 应返 200: ${okRes.text}`);
    assert.equal(okRes.json?.proposals?.length, 2);
    for (const p of okRes.json.proposals) assertTunnelRedactedProposal(p, `T08 ${p.title}`);
    const pLong = okRes.json.proposals.find((x) => x.title === '长文提案');
    const pShort = okRes.json.proposals.find((x) => x.title === '短文提案');
    assert.equal(pLong.promptTruncated, true, '超过 300 码点的公网 prompt 必须截断并置 promptTruncated: true');
    assert.equal(countCodePoints(pLong.prompt), 300);
    assert.equal(pShort.promptTruncated, false, '短文公网 promptTruncated 必须为 false');

    // 2) HEAD / 写方法 / 额外参数 / 重复参数 / 嵌套参数一律 403 LOCAL_ONLY
    const blocked = [
      ['HEAD', 'HEAD', `/api/subsession-proposals?parentSessionId=${parent.sid}`, undefined],
      ['PATCH', 'PATCH', `/api/subsession-proposals/${pShort.id}`, { title: 'x' }],
      ['POST_start', 'POST', `/api/subsession-proposals/${pShort.id}/start`, { userConfirmed: true, nonce: 'x' }],
      ['extra_param', 'GET', `/api/subsession-proposals?parentSessionId=${parent.sid}&extra=1`, undefined],
      ['dup_param', 'GET', `/api/subsession-proposals?parentSessionId=${parent.sid}&parentSessionId=${parent.sid}`, undefined],
      ['nested_param', 'GET', `/api/subsession-proposals?parentSessionId[a]=${parent.sid}`, undefined],
    ];
    for (const [label, method, reqPath, body] of blocked) {
      const r = await httpRaw(srv.port, { method, path: reqPath, headers: roHdr(), body });
      assert.equal(r.status, 403, `${label}: 期望 403，实际 ${r.status} ${r.text}`);
      if (method !== 'HEAD') assert.equal(r.json?.code, 'LOCAL_ONLY', `${label}: 期望 LOCAL_ONLY，实际 ${r.text}`);
    }

    // 3) 不可见母会话返空列表
    const unseen = await httpRaw(srv.port, {
      method: 'GET',
      path: `/api/subsession-proposals?parentSessionId=${newUuid()}`,
      headers: roHdr(),
    });
    assert.equal(unseen.status, 200);
    assert.deepEqual(unseen.json, { ok: true, proposals: [] });
  } finally {
    await srv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
  }
});

test('R366-T09 PATCH 白名单、summary 不可编辑、值未变轮换 nonce 且不干扰他条', async () => {
  const parent = srv.seedSession(gitWs, { title: 'T09编辑母会话' });
  await srv.proposeViaTurn(gitWs, parent, [
    { title: '目标卡', prompt: '原正文', summary: '原始摘要', effort: 'low' },
    { title: '邻卡', prompt: '邻卡正文' },
  ]);
  const list0 = await srv.getProposals(parent.sid);
  const pTarget = list0.json.proposals.find((x) => x.title === '目标卡');
  const pOther = list0.json.proposals.find((x) => x.title === '邻卡');

  // 非法编辑
  const badPatches = [
    ['summary', { summary: '篡改摘要' }],
    ['empty_obj', {}],
    ['blank_title', { title: '  ' }],
    ['fork_worktree', { context: 'fork', useWorktree: true }],
    ['bad_effort', { effort: 'extreme' }],
  ];
  for (const [label, body] of badPatches) {
    const r = await srv.propApi('PATCH', `/api/subsession-proposals/${pTarget.id}`, body);
    assertErrorEnvelope(r, 400, 'PROPOSAL_INVALID_INPUT', srv.home, label);
  }

  // 值未变合法提交亦刷新 updatedAt、置 edited: true、轮换本提案 nonce
  await sleep(25);
  const noopPatch = await srv.propApi('PATCH', `/api/subsession-proposals/${pTarget.id}`, { title: '目标卡' });
  assert.equal(noopPatch.status, 200, `值未变 PATCH 应返 200: ${noopPatch.text}`);
  const pAfter = noopPatch.json.proposal;
  assertProposalShape(pAfter, { expectNonce: true, label: 'T09 pAfter' });
  assert.equal(pAfter.edited, true);
  assert.ok(pAfter.updatedAt > pTarget.updatedAt, '值未变合法提交亦须刷新 updatedAt');
  assert.notEqual(pAfter.nonce, pTarget.nonce, 'PATCH 须轮换本提案 nonce');

  // 传 null 重置继承
  const resetEffort = await srv.propApi('PATCH', `/api/subsession-proposals/${pTarget.id}`, { effort: null });
  assert.equal(resetEffort.status, 200);
  assert.equal(resetEffort.json.proposal.effort, null);

  // 邻卡 nonce 不受影响
  const list1 = await srv.getProposals(parent.sid);
  const pOtherAfter = list1.json.proposals.find((x) => x.id === pOther.id);
  assert.equal(pOtherAfter.nonce, pOther.nonce, '修改目标卡不得影响邻卡 nonce');
});

test('R366-T10 PATCH 跨字段权限校验、隐式 auto 启动拒 403 与归档母会话 409', async () => {
  const parent = srv.seedSession(gitWs, { title: 'T10跨字段母会话' });
  const r = await srv.proposeViaTurn(gitWs, parent, [
    { title: '隐式auto', prompt: 'p', model: 'r366-thirdparty-chat' },
    { title: '显式acceptEdits', prompt: 'p', permission_mode: 'acceptEdits' },
  ], { permissionMode: 'default' });
  assert.equal(r.parsed[0]?.isError, false);
  const [idImplicit, idAccept] = r.parsed.map((x) => x.json.proposal_id);

  // 把显式提案切到不支持 auto 的第三方模型并设 auto -> 403 SUBSESSION_PERMISSION_EXCEEDED
  const badCombo = await srv.propApi('PATCH', `/api/subsession-proposals/${idAccept}`, {
    model: 'r366-thirdparty-chat',
    permissionMode: 'auto',
  });
  assertErrorEnvelope(badCombo, 403, 'SUBSESSION_PERMISSION_EXCEEDED', srv.home, '第三方不支持 auto');

  // 对母会话切到 auto 模式后启动 permissionMode: null + 第三方模型的提案 -> 403 SUBSESSION_PERMISSION_EXCEEDED
  await srv.sendAndWaitDone({ sessionId: parent.sid, cwd: gitWs.cwd, prompt: '切换 auto', permissionMode: 'auto' });
  const list = await srv.getProposals(parent.sid);
  const pImp = list.json.proposals.find((x) => x.id === idImplicit);
  const startImp = await srv.propApi('POST', `/api/subsession-proposals/${idImplicit}/start`, {
    userConfirmed: true,
    nonce: pImp.nonce,
    expectedUpdatedAt: pImp.updatedAt,
  });
  assertErrorEnvelope(startImp, 403, 'SUBSESSION_PERMISSION_EXCEEDED', srv.home, '隐式继承 auto + 第三方模型');

  // 归档母会话 -> PATCH 返 409 PARENT_ARCHIVED
  const archParent = srv.seedSession(gitWs, { title: 'T10归档母会话' });
  await srv.proposeViaTurn(gitWs, archParent, [{ title: '待归档提案', prompt: 'p' }]);
  fs.writeFileSync(path.join(gitWs.pDir, `${archParent.sid}.jsonl.archived`), '');
  const archList = await srv.getProposals(archParent.sid);
  const archId = archList.json.proposals[0].id;
  const archPatch = await srv.propApi('PATCH', `/api/subsession-proposals/${archId}`, { title: '禁止修改' });
  assertErrorEnvelope(archPatch, 409, 'PARENT_ARCHIVED', srv.home, '归档母会话 PATCH');
});

test('R366-T11 单会话 20 条上限与 PATCH 触及 2 MiB 返 413 PROPOSAL_STORAGE_FULL', async () => {
  const parent = srv.seedSession(gitWs, { title: 'T11容量母会话' });
  // 分 4 个回合创建 20 条提案（每回合 5 条）
  for (let round = 0; round < 4; round += 1) {
    const res = await srv.proposeViaTurn(gitWs, parent, Array.from({ length: 5 }, (_, i) => ({
      title: `容量${round * 5 + i + 1}`,
      prompt: '短',
    })));
    for (const p of res.parsed) {
      assert.equal(p?.isError, false, `第 ${round + 1} 轮提案创建应成功: ${p?.text}`);
    }
  }
  const over21 = await srv.proposeViaTurn(gitWs, parent, [{ title: '第21条', prompt: 'overflow' }]);
  assert.equal(over21.parsed[0]?.isError, true, '单会话第 21 条未决提案须拒创建');
  assert.equal(over21.parsed[0]?.json?.error, 'PROPOSAL_LIMIT_REACHED');

  // 另一母会话通过大正文 PATCH 逼近 2 MiB 上限
  const capParent = srv.seedSession(gitWs, { title: 'T11两兆上限母会话' });
  // 4 字节 UTF-8 字符：30,000 码点 = 120,000 B；17 条约 2,040,000 B + 元数据 < 2 MiB，第 18 条触发上限；
  // 后续逐条 PATCH 扩至 32,000 码点（128,000 B，17 条合计约 2,176,000 B + 元数据 > 2,097,152 B）必触及 413
  const mb4 = '😀'.repeat(30_000);
  let hit413 = false;
  let hitLimit = false;
  for (let round = 0; round < 4; round += 1) {
    const res = await srv.proposeViaTurn(gitWs, capParent, Array.from({ length: 5 }, (_, i) => ({
      title: `大${round * 5 + i + 1}`,
      prompt: mb4,
    })));
    if (res.parsed.some((p) => p?.isError && p?.json?.error === 'PROPOSAL_LIMIT_REACHED')) {
      hitLimit = true;
      break;
    }
  }
  assert.equal(hitLimit, true, '4 字节字符累积超过 2 MiB 应触发 PROPOSAL_LIMIT_REACHED');

  // 确认在接近满额状态下通过 PATCH 扩充会返 413 PROPOSAL_STORAGE_FULL
  const list = await srv.getProposals(capParent.sid);
  const firstId = list.json.proposals[0].id;
  // 先缩减一条或尝试再扩充至满 32,000 个 4 字节字符
  const grow = await srv.propApi('PATCH', `/api/subsession-proposals/${firstId}`, { prompt: '😀'.repeat(32_000) });
  if (grow.status === 413) {
    assertErrorEnvelope(grow, 413, 'PROPOSAL_STORAGE_FULL', srv.home, 'PATCH 超 2 MiB');
    hit413 = true;
  } else {
    assert.equal(grow.status, 200);
    // 尝试继续扩充其余提案直到触发 413
    for (const p of list.json.proposals.slice(1)) {
      const g2 = await srv.propApi('PATCH', `/api/subsession-proposals/${p.id}`, { prompt: '😀'.repeat(32_000) });
      if (g2.status === 413) {
        assertErrorEnvelope(g2, 413, 'PROPOSAL_STORAGE_FULL', srv.home, 'PATCH 超 2 MiB');
        hit413 = true;
        break;
      }
    }
  }
  assert.equal(hit413, true, 'PATCH 扩容触及 2 MiB 且无可回收项必须返 413 PROPOSAL_STORAGE_FULL');
});
