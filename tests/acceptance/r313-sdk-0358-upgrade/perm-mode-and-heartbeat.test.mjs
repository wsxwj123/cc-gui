// r313-sdk-0358-upgrade 黑盒验收测试 · 组 2：权限模式热切回执校对、多槽位最严收敛与长 Hook 心跳保活
// 覆盖接口文档行为清单 10–15 及对应错误契约（全部经公开 HTTP API、SSE 流、WebSocket 与文件系统副作用观测）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer as _createIsolatedServer,
  sleep,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

const createIsolatedServer = (tag, opts = {}) => _createIsolatedServer(tag, { portRange: [6720, 6729], ...opts });

const isProcessAlive = (pid) => {
  try { process.kill(Number(pid), 0); return true; } catch (e) { return !(e && e.code === 'ESRCH'); }
};

test('T09 [正常主路径·行为10] 单进程切档回执偏移：返回 effectiveMode+adjusted、SSE 推 mode_mismatch、挂起卡按实际档重裁、闲置切档 attempted=0', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t09');
  const ws = await inst.openWs();
  const holdRelease = 't09-release';
  try {
    // 1) 闲置无活跃进程时切档 → 200, attempted: 0, delivered: 0, adjusted: false
    const idleSid = crypto.randomUUID();
    const idleSw = await inst.api('POST', '/api/chat/permission-mode', { sessionId: idleSid, mode: 'plan' });
    assert.equal(idleSw.status, 200, idleSw.text);
    assert.deepEqual(idleSw.body, {
      ok: true,
      attempted: 0,
      delivered: 0,
      failed: [],
      effectiveMode: 'plan',
      adjusted: false,
    });

    // 2) 活跃进程挂起 Write 权限卡，请求切到 bypassPermissions，但 CLI 钳位回执 plan
    const sid = crypto.randomUUID();
    const targetFile = path.join(inst.ws, `t09-write-${uniq()}.txt`);
    const toolUseId = `toolu_t09_${uniq()}`;
    inst.writeScript('t09-hold-write', [
      { canUseTool: { tool_name: 'Write', tool_use_id: toolUseId, input: { file_path: targetFile, content: 'SHOULD_NOT_WRITE' } } },
      { waitFile: holdRelease },
      { say: 'T09_END' },
    ]);

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T09 write file R313_SCRIPT:t09-hold-write',
      permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);
    const sse = inst.openSse(chat.body.pid);
    try {
      const card = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === toolUseId, 15_000);
      assert.ok(card, '前置: 应出现 Write 挂起权限卡');
      assert.equal(fs.existsSync(targetFile), false, '前置: 权限卡未放行前目标文件不应存在');

      // 配置假 CLI 对切档回执偏移为 plan
      inst.setPermRuleBySid(sid, { kind: 'override', mode: 'plan' });

      const sw = await inst.api('POST', '/api/chat/permission-mode', {
        sessionId: sid,
        mode: 'bypassPermissions',
      });
      assert.equal(sw.status, 200, `切档应返回 200: ${sw.text}`);
      assert.equal(sw.body?.ok, true);
      assert.equal(sw.body?.attempted, 1);
      assert.equal(sw.body?.delivered, 1);
      assert.deepEqual(sw.body?.failed, []);
      assert.equal(sw.body?.effectiveMode, 'plan', `effectiveMode 应为 CLI 实际回执 plan: ${sw.text}`);
      assert.equal(sw.body?.adjusted, true, `偏移时 adjusted 应为 true: ${sw.text}`);

      const mismatch = await sse.waitEvent(
        (e) => e && e.type === 'system' && e.subtype === 'mode_mismatch',
        8_000,
      );
      assert.ok(mismatch, `SSE 流应收到 mode_mismatch 事件，已收事件类型: ${JSON.stringify(sse.events.map((e) => `${e.type}/${e.subtype || ''}`))}`);
      assert.equal(mismatch.requested, 'bypassPermissions');
      assert.equal(mismatch.effective, 'plan');

      // 挂起权限卡应按实际生效模式 plan 重裁，不得按 bypassPermissions 放行
      await sleep(700);
      assert.equal(fs.existsSync(targetFile), false, '挂起 Write 卡按 plan 重裁后绝不得被自动放行写入文件');
    } finally {
      inst.touchCtl(holdRelease);
      sse.close();
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T10 [并发与多槽位最严收敛·行为11] 同一会话双活跃进程回执分歧（宽 vs 严 / 合法 vs 未知）：取最严合法档、中止其余槽位并先清其挂起卡、仅存活槽位重裁', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t10');
  const ws = await inst.openWs();
  const relA1 = 't10-rel-a1';
  const relA2 = 't10-rel-a2';
  const relB = 't10-rel-b';
  try {
    // 场景 A1：双活跃进程并发启动并回报同一 sharedSidA1；
    // 槽位 p1 回执较宽 bypassPermissions，槽位 p2 回执最严 dontAsk → 收敛 dontAsk，
    // 中止 p1 并先清其挂起卡，仅存活槽位 p2 的 Write 挂起卡按 dontAsk 自动拒绝并继续完结回合。
    const sharedSidA1 = crypto.randomUUID();
    const fileP1 = path.join(inst.ws, `t10-p1-${uniq()}.txt`);
    const fileP2 = path.join(inst.ws, `t10-p2-${uniq()}.txt`);
    const idP1 = `toolu_t10_p1_${uniq()}`;
    const idP2 = `toolu_t10_p2_${uniq()}`;

    inst.writeScript('t10-p1', [
      { sleep: 250 },
      { canUseTool: { tool_name: 'Write', tool_use_id: idP1, input: { file_path: fileP1, content: 'P1_ABORTED_NO_WRITE' } } },
      { waitFile: relA1 },
    ]);
    inst.writeScript('t10-p2', [
      { sleep: 250 },
      { canUseTool: { tool_name: 'Write', tool_use_id: idP2, input: { file_path: fileP2, content: 'P2_DENIED_BY_DONTASK' } } },
      { say: 'T10_P2_AFTER_DONTASK_DENY' },
      { waitFile: relA1 },
    ]);

    const [c1, c2] = await Promise.all([
      inst.api('POST', '/api/chat', { cwd: inst.ws, prompt: `R313_SID:${sharedSidA1} R313_SCRIPT:t10-p1`, permissionMode: 'default' }),
      inst.api('POST', '/api/chat', { cwd: inst.ws, prompt: `R313_SID:${sharedSidA1} R313_SCRIPT:t10-p2`, permissionMode: 'default' }),
    ]);
    assert.equal(c1.status, 200, c1.text);
    assert.equal(c2.status, 200, c2.text);

    const card1 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === idP1, 15_000);
    const card2 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === idP2, 15_000);
    assert.ok(card1 && card2, '前置: 两个槽位均应挂起各自 Write 权限卡');
    assert.equal(card1.request?.sessionId, sharedSidA1, '前置: 槽位 p1 挂起卡应已绑定 sharedSidA1');
    assert.equal(card2.request?.sessionId, sharedSidA1, '前置: 槽位 p2 挂起卡应已绑定 sharedSidA1');

    const turnsA1 = inst.readCliLogs().filter((r) => r.kind === 'turn' && r.sid === sharedSidA1);
    const turnP1 = turnsA1.find((r) => r.text.includes('t10-p1'));
    const turnP2 = turnsA1.find((r) => r.text.includes('t10-p2'));
    assert.ok(turnP1 && turnP2 && turnP1.pid !== turnP2.pid, '前置: 应存在两个独立假 CLI 进程');

    inst.setPermRuleByPid(turnP1.pid, { kind: 'override', mode: 'bypassPermissions' });
    inst.setPermRuleByPid(turnP2.pid, { kind: 'override', mode: 'dontAsk' });

    const sseP2 = inst.openSse(c2.body.pid);
    try {
      const swA1 = await inst.api('POST', '/api/chat/permission-mode', {
        sessionId: sharedSidA1,
        mode: 'bypassPermissions',
      });
      assert.equal(swA1.status, 200, `部分存活最严收敛应返回 200: ${swA1.text}`);
      assert.equal(swA1.body?.ok, true);
      assert.equal(swA1.body?.attempted, 2, `应向两个可用槽位发切档: ${swA1.text}`);
      assert.equal(swA1.body?.delivered, 1, `仅最严槽位存活: ${swA1.text}`);
      assert.equal(swA1.body?.effectiveMode, 'dontAsk', `应收敛至最严格档 dontAsk: ${swA1.text}`);
      assert.equal(swA1.body?.adjusted, true);
      assert.equal(Array.isArray(swA1.body?.failed) && swA1.body.failed.length, 1, `应记录 1 个被中止的分歧槽位: ${swA1.text}`);
      assert.equal(swA1.body.failed[0].aborted, true, `分歧被中止项须带 aborted: true: ${swA1.text}`);

      const proc1Gone = await waitFor(() => (!isProcessAlive(turnP1.pid) ? true : null), 6_000, 100);
      assert.equal(proc1Gone, true, `宽松分歧槽位进程(${turnP1.pid})应已被中止退出`);
      const card1Cleared = await ws.waitMsg((m) => m && m.type === 'permission:resolved' && m.id === card1.request.id, 6_000);
      assert.ok(card1Cleared, '被中止槽位 p1 的挂起权限卡应被清理（WS 广播 permission:resolved）');
      assert.equal(fs.existsSync(fileP1), false, '被中止槽位的挂起卡应先清理，绝不放行写文件');

      const p2DenyRec = await waitFor(
        () => inst.readCliLogs().find((r) => r.kind === 'perm_response' && r.pid === turnP2.pid && r.request?.tool_use_id === idP2),
        8_000,
        50,
      );
      assert.ok(p2DenyRec, '存活槽位 p2 的挂起 Write 卡应按 effectiveMode(dontAsk) 立即重裁回执');
      assert.notEqual(p2DenyRec.timedOut, true, '存活槽位 p2 挂起卡重裁不应超时');
      assert.equal(
        JSON.stringify(p2DenyRec.response || {}).includes('"behavior":"deny"'),
        true,
        `存活槽位 p2 挂起 Write 卡按 dontAsk 重裁应返回 deny，实际: ${JSON.stringify(p2DenyRec.response)}`,
      );
      assert.notEqual(
        p2DenyRec.response?.response?.message,
        'CLI 进程已退出',
        `存活槽位 p2 的拒绝原因必须是 dontAsk 策略重裁，不得被中止槽位退出误清为 "CLI 进程已退出": ${JSON.stringify(p2DenyRec.response)}`,
      );
      assert.equal(fs.existsSync(fileP2), false, '按 dontAsk 拒绝后绝不得写入目标文件');
      assert.equal(isProcessAlive(turnP2.pid), true, '最严存活槽位 p2 进程应保持存活');

      const p2Continued = await sseP2.waitEvent(
        (e) => e && e.type === 'assistant' && JSON.stringify(e).includes('T10_P2_AFTER_DONTASK_DENY'),
        8_000,
      );
      assert.ok(p2Continued, '存活槽位 p2 在挂起卡按 dontAsk 自动拒绝后应继续产出后续内容');
    } finally {
      inst.touchCtl(relA1);
      sseP2.close();
    }

    // 场景 A2：双活跃进程分别回执 bypassPermissions 与 acceptEdits → 收敛 acceptEdits；
    // 分歧槽位 p3 中止清卡，存活槽位 p4 挂起 Write 卡遵守既有 acceptEdits 留卡契约（不自动代放行）
    const sharedSidA2 = crypto.randomUUID();
    const fileP3 = path.join(inst.ws, `t10-p3-${uniq()}.txt`);
    const fileP4 = path.join(inst.ws, `t10-p4-${uniq()}.txt`);
    const idP3 = `toolu_t10_p3_${uniq()}`;
    const idP4 = `toolu_t10_p4_${uniq()}`;

    inst.writeScript('t10-p3', [
      { sleep: 250 },
      { canUseTool: { tool_name: 'Write', tool_use_id: idP3, input: { file_path: fileP3, content: 'P3_ABORTED_NO_WRITE' } } },
      { waitFile: relA2 },
    ]);
    inst.writeScript('t10-p4', [
      { sleep: 250 },
      { canUseTool: { tool_name: 'Write', tool_use_id: idP4, input: { file_path: fileP4, content: 'P4_HOLD_UNDER_ACCEPT_EDITS' } } },
      { waitFile: relA2 },
    ]);

    const [c3, c4] = await Promise.all([
      inst.api('POST', '/api/chat', { cwd: inst.ws, prompt: `R313_SID:${sharedSidA2} R313_SCRIPT:t10-p3`, permissionMode: 'default' }),
      inst.api('POST', '/api/chat', { cwd: inst.ws, prompt: `R313_SID:${sharedSidA2} R313_SCRIPT:t10-p4`, permissionMode: 'default' }),
    ]);
    assert.equal(c3.status, 200, c3.text);
    assert.equal(c4.status, 200, c4.text);

    const card3 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === idP3, 15_000);
    const card4 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === idP4, 15_000);
    assert.ok(card3 && card4, '前置: 场景 A2 两个槽位均应挂起各自 Write 权限卡');
    assert.equal(card3.request?.sessionId, sharedSidA2, '前置: 槽位 p3 挂起卡应已绑定 sharedSidA2');
    assert.equal(card4.request?.sessionId, sharedSidA2, '前置: 槽位 p4 挂起卡应已绑定 sharedSidA2');

    const turnsA2 = inst.readCliLogs().filter((r) => r.kind === 'turn' && r.sid === sharedSidA2);
    const turnP3 = turnsA2.find((r) => r.text.includes('t10-p3'));
    const turnP4 = turnsA2.find((r) => r.text.includes('t10-p4'));
    assert.ok(turnP3 && turnP4 && turnP3.pid !== turnP4.pid, '前置: 场景 A2 应存在两个独立假 CLI 进程');

    inst.setPermRuleByPid(turnP3.pid, { kind: 'override', mode: 'bypassPermissions' });
    inst.setPermRuleByPid(turnP4.pid, { kind: 'override', mode: 'acceptEdits' });

    const swA2 = await inst.api('POST', '/api/chat/permission-mode', {
      sessionId: sharedSidA2,
      mode: 'bypassPermissions',
    });
    assert.equal(swA2.status, 200, `acceptEdits 最严收敛应返回 200: ${swA2.text}`);
    assert.equal(swA2.body?.attempted, 2);
    assert.equal(swA2.body?.delivered, 1);
    assert.equal(swA2.body?.effectiveMode, 'acceptEdits');
    assert.equal(swA2.body?.adjusted, true);
    assert.equal(swA2.body?.failed?.length, 1);
    assert.equal(swA2.body.failed[0].aborted, true);

    const proc3Gone = await waitFor(() => (!isProcessAlive(turnP3.pid) ? true : null), 6_000, 100);
    assert.equal(proc3Gone, true, `分歧槽位 p3(${turnP3.pid})应已被中止退出`);
    const card3Cleared = await ws.waitMsg((m) => m && m.type === 'permission:resolved' && m.id === card3.request.id, 6_000);
    assert.ok(card3Cleared, '被中止槽位 p3 的挂起权限卡应被清理（WS 广播 permission:resolved）');
    assert.equal(fs.existsSync(fileP3), false, '被中止槽位 p3 挂起卡绝不得放行写文件');

    await sleep(600);
    assert.equal(isProcessAlive(turnP4.pid), true, '收敛至 acceptEdits 的存活槽位 p4 应保持存活');
    assert.equal(fs.existsSync(fileP4), false, 'acceptEdits 档对挂起 Write 卡保持留卡等待人工确认，不得自动代放行');
    const card4Resolved = ws.msgs.find((m) => m && m.type === 'permission:resolved' && m.id === card4.request.id);
    assert.equal(card4Resolved, undefined, `acceptEdits 留卡期间存活槽位 p4 的权限卡不应被清除，实际: ${JSON.stringify(card4Resolved)}`);
    const p4Resp = inst.readCliLogs().find((r) => r.kind === 'perm_response' && r.pid === turnP4.pid && r.request?.tool_use_id === idP4);
    assert.equal(p4Resp, undefined, `acceptEdits 留卡期间不得自动对 p4 Write 权限卡代裁决，实际: ${JSON.stringify(p4Resp)}`);
    inst.touchCtl(relA2);

    // 场景 B：双活跃进程中一进程回执合法 plan、另一进程回执无法识别的未知模式
    const sharedSidB = crypto.randomUUID();
    inst.writeScript('t10-b1', [{ waitFile: relB }]);
    inst.writeScript('t10-b2', [{ waitFile: relB }]);

    const [b1, b2] = await Promise.all([
      inst.api('POST', '/api/chat', { cwd: inst.ws, prompt: `R313_SID:${sharedSidB} R313_SCRIPT:t10-b1`, permissionMode: 'default' }),
      inst.api('POST', '/api/chat', { cwd: inst.ws, prompt: `R313_SID:${sharedSidB} R313_SCRIPT:t10-b2`, permissionMode: 'default' }),
    ]);
    assert.equal(b1.status, 200, b1.text);
    assert.equal(b2.status, 200, b2.text);
    await waitFor(() => (inst.readCliLogs().filter((r) => r.kind === 'turn' && r.sid === sharedSidB).length >= 2 ? true : null), 10_000, 100);
    const turnsB = inst.readCliLogs().filter((r) => r.kind === 'turn' && r.sid === sharedSidB);
    const turnB1 = turnsB.find((r) => r.text.includes('t10-b1'));
    const turnB2 = turnsB.find((r) => r.text.includes('t10-b2'));
    assert.ok(turnB1 && turnB2 && turnB1.pid !== turnB2.pid, '前置: 场景 B 应存在两个独立假 CLI 进程');
    inst.setPermRuleByPid(turnB1.pid, { kind: 'override', mode: 'plan' });
    inst.setPermRuleByPid(turnB2.pid, { kind: 'unknown', mode: 'corrupt_unknown_mode' });

    const swB = await inst.api('POST', '/api/chat/permission-mode', {
      sessionId: sharedSidB,
      mode: 'bypassPermissions',
    });
    assert.equal(swB.status, 200, `一合法一未知应按合法最严档返回 200: ${swB.text}`);
    assert.equal(swB.body?.effectiveMode, 'plan');
    assert.equal(swB.body?.attempted, 2);
    assert.equal(swB.body?.delivered, 1);
    assert.equal(swB.body?.failed?.length, 1);
    assert.equal(swB.body.failed[0].aborted, true, '回执未知模式的槽位须被中止并标 aborted: true');
  } finally {
    inst.touchCtl(relA1);
    inst.touchCtl(relA2);
    inst.touchCtl(relB);
    ws.close();
    await inst.stop();
  }
});

test('T11 [错误路径与边界·行为12] 缺参/非法 mode 400、第三方未开 auto 409、CLI 回执空串 "" 或未知模式 → 409 中止进程且绝不放行挂起卡', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t11');
  const ws = await inst.openWs();
  const rel = 't11-rel';
  try {
    // 1) 缺参或非法 mode → 400
    const bad1 = await inst.api('POST', '/api/chat/permission-mode', { mode: 'plan' });
    assert.equal(bad1.status, 400);
    assert.equal(bad1.body?.error, 'sessionId 与合法 mode 必填');

    const bad2 = await inst.api('POST', '/api/chat/permission-mode', { sessionId: crypto.randomUUID(), mode: 'not_a_mode' });
    assert.equal(bad2.status, 400);
    assert.equal(bad2.body?.error, 'sessionId 与合法 mode 必填');

    // 2) 第三方 provider 未开自动档切 auto → 409 THIRD_PARTY_AUTO_DISABLED
    await inst.api('PUT', '/api/prefs/third-party-auto', { enabled: false });
    const cp = await inst.api('POST', '/api/custom-providers', {
      name: 'T11-TP',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:19999',
      apiKey: 'k-t11',
      models: ['tp-m1'],
      defaultModel: 'tp-m1',
    });
    assert.equal(cp.status, 200);
    await inst.api('POST', '/api/provider/switch', { id: cp.body.id });
    const tpAuto = await inst.api('POST', '/api/chat/permission-mode', { sessionId: crypto.randomUUID(), mode: 'auto' });
    assert.equal(tpAuto.status, 409, `第三方未开 auto 应 409: ${tpAuto.text}`);
    assert.equal(tpAuto.body?.ok, false);
    assert.equal(tpAuto.body?.code, 'THIRD_PARTY_AUTO_DISABLED');
    await inst.api('POST', '/api/provider/switch', { id: 'official' });

    // 3) 单进程挂起 Write 卡，CLI 回执空串 "" 与未知模式 → 均 409、aborted: true、进程中止、不写文件
    for (const [label, rule] of [
      ['empty', { kind: 'empty' }],
      ['unknown', { kind: 'unknown', mode: 'totally_unrecognized_mode' }],
    ]) {
      const sid = crypto.randomUUID();
      const targetFile = path.join(inst.ws, `t11-${label}-${uniq()}.txt`);
      const toolUseId = `toolu_t11_${label}_${uniq()}`;
      const scriptName = `t11-${label}`;
      inst.writeScript(scriptName, [
        { canUseTool: { tool_name: 'Write', tool_use_id: toolUseId, input: { file_path: targetFile, content: 'NEVER_WRITE' } } },
        { waitFile: rel },
      ]);
      const chat = await inst.api('POST', '/api/chat', {
        sessionId: sid,
        cwd: inst.ws,
        prompt: `T11 ${label} R313_SCRIPT:${scriptName}`,
        permissionMode: 'default',
      });
      assert.equal(chat.status, 200, chat.text);
      const card = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === toolUseId, 15_000);
      assert.ok(card, `${label}: 前置应挂起 Write 权限卡`);

      const startRec = inst.readCliLogs().find((r) => r.kind === 'session_start' && r.sid === sid);
      assert.ok(startRec, `${label}: 应有假 CLI 进程`);
      inst.setPermRuleBySid(sid, rule);

      const sw = await inst.api('POST', '/api/chat/permission-mode', {
        sessionId: sid,
        mode: 'bypassPermissions',
      });
      assert.equal(sw.status, 409, `${label}: 回执非法模式应 409: ${sw.text}`);
      assert.equal(sw.body?.ok, false);
      assert.equal(sw.body?.attempted, 1);
      assert.equal(sw.body?.delivered, 0);
      assert.equal(Array.isArray(sw.body?.failed) && sw.body.failed.length, 1, sw.text);
      assert.equal(sw.body.failed[0].aborted, true, `${label}: 失步进程必须中止并标 aborted: true`);

      const gone = await waitFor(() => (!isProcessAlive(startRec.pid) ? true : null), 6_000, 100);
      assert.equal(gone, true, `${label}: 失步进程(${startRec.pid})应已被中止退出`);
      await sleep(400);
      assert.equal(fs.existsSync(targetFile), false, `${label}: 失步切档绝不得按宽松请求档放行写文件`);
    }
  } finally {
    inst.touchCtl(rel);
    ws.close();
    await inst.stop();
  }
});

test('T12 [向后兼容与回归·行为12] 旧版 CLI 回执缺省/{mode:null} 兼容返回 200 adjusted:false；明确拒切返回 409 不中止进程且后续可用', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t12', {
    cliConfig: { version: '2.1.320 (Claude Code)' },
  });
  const rel = 't12-rel';
  try {
    await inst.trustWorkspaceViaApi(inst.ws);
    const sid = crypto.randomUUID();
    inst.writeScript('t12-hold', [{ waitFile: rel }, { say: 'T12_FIRST_DONE' }]);
    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T12 compat R313_SCRIPT:t12-hold',
      permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);
    const turn = await waitFor(() => inst.readCliLogs().find((r) => r.kind === 'turn' && r.sid === sid), 10_000, 100);
    assert.ok(turn, '前置: 首回合已启动');

    // 1) 回执缺省 {} → 200, effectiveMode=请求档, adjusted=false
    inst.setPermRuleBySid(sid, { kind: 'omit' });
    const swOmit = await inst.api('POST', '/api/chat/permission-mode', { sessionId: sid, mode: 'plan' });
    assert.equal(swOmit.status, 200, swOmit.text);
    assert.equal(swOmit.body?.effectiveMode, 'plan');
    assert.equal(swOmit.body?.adjusted, false);

    // 2) 回执 { mode: null } → 200, effectiveMode=请求档, adjusted=false
    inst.setPermRuleBySid(sid, { kind: 'null' });
    const swNull = await inst.api('POST', '/api/chat/permission-mode', { sessionId: sid, mode: 'default' });
    assert.equal(swNull.status, 200, swNull.text);
    assert.equal(swNull.body?.effectiveMode, 'default');
    assert.equal(swNull.body?.adjusted, false);

    // 3) CLI 明确拒切 → 409, failed 不带 aborted:true, 原进程保持存活
    inst.setPermRuleBySid(sid, { kind: 'reject', error: 'R313_EXPLICIT_REJECT' });
    const swReject = await inst.api('POST', '/api/chat/permission-mode', { sessionId: sid, mode: 'plan' });
    assert.equal(swReject.status, 409, swReject.text);
    assert.equal(swReject.body?.ok, false);
    assert.equal(swReject.body?.delivered, 0);
    assert.equal(swReject.body?.failed?.length, 1);
    assert.notEqual(swReject.body.failed[0].aborted, true, '明确拒切不得中止进程');
    assert.match(String(swReject.body?.error || ''), /R313_EXPLICIT_REJECT/);
    assert.equal(isProcessAlive(turn.pid), true, '明确拒切后原 CLI 进程仍应存活');

    // 放行当前回合，验证原进程正常收尾
    const sse = inst.openSse(chat.body.pid);
    try {
      inst.touchCtl(rel);
      const doneEv = await sse.waitEvent((e) => e && e.type === 'done', 10_000);
      assert.ok(doneEv, '明确拒切后原进程仍应正常完成回合');
    } finally {
      sse.close();
    }
  } finally {
    inst.touchCtl(rel);
    await inst.stop();
  }
});

test('T13 [复用热切与冷启回退·行为13] 复用空闲进程热切偏移返回 effectivePermissionMode + mode_mismatch；热切未知模式自动放弃复用转全新冷启', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t13');
  try {
    const sid = crypto.randomUUID();
    // 回合 1：default 档冷启并完成，等待进入常驻空闲
    const r1 = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T13 turn 1 warm up',
      permissionMode: 'default',
    });
    assert.equal(r1.status, 200, r1.text);
    const sse1 = inst.openSse(r1.body.pid);
    try {
      assert.ok(await sse1.waitEvent((e) => e && e.type === 'done', 15_000), '回合 1 应结束');
    } finally {
      sse1.close();
    }
    const t1 = inst.readCliLogs().find((r) => r.kind === 'turn' && r.sid === sid);
    assert.ok(t1, '应记录回合 1 进程');
    const pid1 = t1.pid;

    // 等待常驻空闲就绪（避开 4s 收尾去抖窗）
    await sleep(5_500);
    assert.equal(isProcessAlive(pid1), true, '前置: 常驻空闲进程应保持存活');

    // 回合 2（热切偏移）：请求 plan，假 CLI 钳位回执 dontAsk
    inst.setPermRuleByPid(pid1, { kind: 'override', mode: 'dontAsk' });
    const r2 = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T13 turn 2 reuse shifted',
      permissionMode: 'plan',
    });
    assert.equal(r2.status, 200, `复用热切偏移应 200: ${r2.text}`);
    assert.equal(r2.body?.effectivePermissionMode, 'dontAsk', `POST /api/chat 响应应返回 effectivePermissionMode: ${r2.text}`);

    const sse2 = inst.openSse(r2.body.pid);
    try {
      const mismatch = await sse2.waitEvent((e) => e && e.type === 'system' && e.subtype === 'mode_mismatch', 10_000);
      assert.ok(mismatch, `复用热切偏移应在 SSE 推 mode_mismatch，已收: ${JSON.stringify(sse2.events.map((e) => `${e.type}/${e.subtype || ''}`))}`);
      assert.equal(mismatch.requested, 'plan');
      assert.equal(mismatch.effective, 'dontAsk');
      assert.ok(await sse2.waitEvent((e) => e && e.type === 'done', 15_000), '回合 2 应正常结束');
    } finally {
      sse2.close();
    }
    const t2 = inst.readCliLogs().filter((r) => r.kind === 'turn' && r.sid === sid).pop();
    assert.equal(t2?.pid, pid1, '回合 2 应确实复用了原空闲进程');

    // 回合 3（热切回执未知非法模式）：放弃复用、关闭旧进程、自动转全新冷启按 plan 执行
    await sleep(5_500);
    inst.setPermRuleByPid(pid1, { kind: 'unknown', mode: 'illegal_reuse_mode' });
    const r3 = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T13 turn 3 fallback cold start',
      permissionMode: 'plan',
    });
    assert.equal(r3.status, 200, `热切失败转冷启应返回 200: ${r3.text}`);
    const sse3 = inst.openSse(r3.body.pid);
    try {
      assert.ok(await sse3.waitEvent((e) => e && e.type === 'done', 15_000), '冷启回合 3 应正常结束');
    } finally {
      sse3.close();
    }

    const t3 = inst.readCliLogs().filter((r) => r.kind === 'turn' && r.sid === sid).pop();
    assert.ok(t3 && t3.pid !== pid1, `热切返回未知模式后应由全新进程冷启（旧=${pid1}, 新=${t3?.pid}）`);
    const start3 = inst.readCliLogs().find((r) => r.kind === 'session_start' && r.pid === t3.pid);
    assert.ok(start3, '应有新进程启动记录');
    assert.equal(start3.mode, 'plan', `冷启新进程应按目标权限模式 plan 启动，实际: ${start3.mode}`);
    const oldGone = await waitFor(() => (!isProcessAlive(pid1) ? true : null), 6_000, 100);
    assert.equal(oldGone, true, `放弃复用后的旧空闲进程(${pid1})应被关闭退出`);
  } finally {
    await inst.stop();
  }
});

test('T14 [正常主路径·行为14] 活跃会话长 Hook 心跳喂狗：总耗时超过 CGUI_STALL_MS 不触发 stall_notice、在线 SSE 实时收到心跳并正常收尾', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t14', {
    extraEnv: { CGUI_STALL_MS: '2500' },
  });
  try {
    const sid = crypto.randomUUID();
    inst.writeScript('t14-heartbeat', [
      { toolUse: { id: 'toolu_t14_task', name: 'Task', input: { subagent_type: 'general-purpose', description: 'long-hook', prompt: 'run hook' } } },
      { sleep: 900 },
      { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PreToolUse', elapsed_time_seconds: 10 } },
      { sleep: 900 },
      { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PreToolUse', elapsed_time_seconds: 20 } },
      { sleep: 900 },
      { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PreToolUse', elapsed_time_seconds: 30 } },
      { sleep: 900 },
      { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PreToolUse', elapsed_time_seconds: 40 } },
      { sleep: 900 },
      { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PreToolUse', elapsed_time_seconds: 50 } },
      { sleep: 500 },
      { say: 'T14_HOOK_COMPLETED' },
    ]);

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T14 long hook R313_SCRIPT:t14-heartbeat',
      permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);

    const sse = inst.openSse(chat.body.pid);
    try {
      const doneEv = await sse.waitEvent((e) => e && e.type === 'done', 15_000);
      assert.ok(doneEv, '长 Hook 持续心跳喂狗后回合应正常完成');

      const stalls = sse.events.filter((e) => e && e.type === 'stall_notice');
      assert.equal(stalls.length, 0, `持续收到心跳期间绝不应触发 stall_notice，实际收到: ${JSON.stringify(stalls)}`);

      const heartbeats = sse.events.filter((e) => e && e.type === 'tool_progress' && e.heartbeat === true);
      assert.ok(heartbeats.length >= 3, `在线 SSE 应实时收到心跳帧，实际收到 ${heartbeats.length} 条`);
      assert.equal(heartbeats[0].tool_name, 'PreToolUse');

      const finalText = sse.events.some((e) => e?.type === 'assistant' && JSON.stringify(e).includes('T14_HOOK_COMPLETED'));
      assert.equal(finalText, true, '心跳结束后应正常收到后续助手正文');
    } finally {
      sse.close();
    }
  } finally {
    await inst.stop();
  }
});

test('T15 [序号隔离与反向生命周期·行为15] 心跳帧无 SSE id/JSON seq、重连 afterSeq 严格连续无跳号且不回放心跳；收尾去抖窗与空闲期丢弃心跳', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t15');
  const goHb = 't15-go-hb';
  const goAfter = 't15-go-after';
  try {
    // 子场景 A：心跳序号隔离 + 断线重连无缝衔接
    const sidA = crypto.randomUUID();
    inst.writeScript('t15-seq', [
      { say: 'T15_BEFORE_HB' },
      { waitFile: goHb },
      { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PreToolUse', elapsed_time_seconds: 15 } },
      { sleep: 100 },
      { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PreToolUse', elapsed_time_seconds: 30 } },
      { sleep: 100 },
      { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PreToolUse', elapsed_time_seconds: 45 } },
      { waitFile: goAfter },
      { say: 'T15_AFTER_HB' },
    ]);

    const chatA = await inst.api('POST', '/api/chat', {
      sessionId: sidA,
      cwd: inst.ws,
      prompt: 'T15 seq isolation R313_SCRIPT:t15-seq',
      permissionMode: 'default',
    });
    assert.equal(chatA.status, 200, chatA.text);

    const sse1 = inst.openSse(chatA.body.pid);
    let lastNonHbSeq = null;
    try {
      const beforeEv = await sse1.waitEvent(
        (e) => e && e.type === 'assistant' && JSON.stringify(e).includes('T15_BEFORE_HB'),
        10_000,
      );
      assert.ok(beforeEv, '前置: 应收到心跳前的真实事件');
      const nonHbSeqs = sse1.events.map((e) => e?.seq).filter((s) => Number.isFinite(s));
      assert.ok(nonHbSeqs.length > 0, '真实事件应携带有限数字 seq');
      lastNonHbSeq = Math.max(...nonHbSeqs);

      // 放行 3 条心跳并校验原始 SSE 帧与 JSON 字段
      inst.touchCtl(goHb);
      const got3Hb = await waitFor(
        () => (sse1.frames.filter((f) => f.data?.type === 'tool_progress' && f.data?.heartbeat === true).length >= 3 ? true : null),
        8_000,
        50,
      );
      assert.equal(got3Hb, true, '在线客户端应收到 3 条实时心跳帧');
      const hbFrames = sse1.frames.filter((f) => f.data?.type === 'tool_progress' && f.data?.heartbeat === true);
      for (const f of hbFrames) {
        assert.equal(f.idLine, null, `心跳帧必须省略 SSE 事件编号行 id:，实际原始帧: ${f.raw}`);
        assert.equal(Object.prototype.hasOwnProperty.call(f.data, 'seq'), false, `心跳 JSON 不得含持久序号 seq 字段: ${JSON.stringify(f.data)}`);
      }
    } finally {
      sse1.close();
    }

    // 断线后放行后续真实事件，携带 lastNonHbSeq 重连
    inst.touchCtl(goAfter);
    const sse2 = inst.openSse(chatA.body.pid, { afterSeq: lastNonHbSeq });
    try {
      const doneEv = await sse2.waitEvent((e) => e && e.type === 'done', 10_000);
      assert.ok(doneEv, '重连后应顺利收到 done');

      const replayedHb = sse2.events.filter((e) => e && e.type === 'tool_progress' && e.heartbeat === true);
      assert.equal(replayedHb.length, 0, `重连回放流不得包含历史心跳帧，实际: ${JSON.stringify(replayedHb)}`);

      const resumedSeqs = sse2.events.map((e) => e?.seq).filter((s) => Number.isFinite(s));
      assert.ok(resumedSeqs.length >= 2, `重连后应收到后续真实事件与终态: ${JSON.stringify(resumedSeqs)}`);
      assert.equal(resumedSeqs[0], lastNonHbSeq + 1, `重连首条真实事件序号必须严格为 lastSeq+1(${lastNonHbSeq + 1}) 无跳号，实际: ${resumedSeqs[0]}`);
      for (let i = 1; i < resumedSeqs.length; i += 1) {
        assert.equal(resumedSeqs[i], resumedSeqs[i - 1] + 1, `后续事件序号必须严格连续: ${JSON.stringify(resumedSeqs)}`);
      }
      assert.equal(
        sse2.events.some((e) => e?.type === 'assistant' && JSON.stringify(e).includes('T15_AFTER_HB')),
        true,
        '重连流应完整收到断线后的真实事件 T15_AFTER_HB',
      );
    } finally {
      sse2.close();
    }

    // 子场景 B：4 秒收尾去抖窗与空闲期收到心跳应直接丢弃（不推 SSE、不取消收尾窗口、不复活为空闲转忙）
    const sidB = crypto.randomUUID();
    inst.writeScript('t15-post-hb', {
      steps: [{ say: 'T15_QUICK_DONE' }],
      post: [
        { sleep: 200 },
        { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PostFinishHook', elapsed_time_seconds: 1 } },
        { sleep: 400 },
        { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PostFinishHook', elapsed_time_seconds: 2 } },
        { sleep: 400 },
        { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'PostFinishHook', elapsed_time_seconds: 3 } },
        { sleep: 4_500 },
        { emit: { type: 'tool_progress', heartbeat: true, tool_name: 'IdleLateHook', elapsed_time_seconds: 9 } },
      ],
    });

    const chatB = await inst.api('POST', '/api/chat', {
      sessionId: sidB,
      cwd: inst.ws,
      prompt: 'T15 post-result heartbeat drop R313_SCRIPT:t15-post-hb',
      permissionMode: 'default',
    });
    assert.equal(chatB.status, 200, chatB.text);

    const sseB = inst.openSse(chatB.body.pid);
    try {
      const tResult = await sseB.waitEvent((e) => e && e.type === 'result', 10_000);
      assert.ok(tResult, '前置: 应收到 result 进入收尾去抖窗');
      const resultAt = Date.now();
      const doneB = await sseB.waitEvent((e) => e && e.type === 'done', 8_000);
      assert.ok(doneB, '收尾去抖窗内的心跳不得取消或推迟 done 结束');
      assert.ok(Date.now() - resultAt < 7_000, '收尾窗口应按期完成，未被心跳重置延长');

      const postHb = sseB.events.filter((e) => e && e.type === 'tool_progress' && e.heartbeat === true);
      assert.equal(postHb.length, 0, `进入收尾窗后的心跳帧应被直接丢弃而不推送 SSE，实际收到: ${JSON.stringify(postHb)}`);
    } finally {
      sseB.close();
    }

    // 等待空闲期心跳发出后，检查活跃列表不会被复活为运行中
    await sleep(2_500);
    const active = await inst.api('GET', '/api/agents/active');
    assert.equal(active.status, 200);
    const list = Array.isArray(active.body?.agents) ? active.body.agents : (Array.isArray(active.body) ? active.body : []);
    const revived = list.find((a) => a && a.sessionId === sidB && a.status === 'running');
    assert.equal(revived, undefined, `空闲期心跳不得将已空闲会话重新激活为运行中: ${JSON.stringify(revived)}`);
  } finally {
    inst.touchCtl(goHb);
    inst.touchCtl(goAfter);
    await inst.stop();
  }
});
