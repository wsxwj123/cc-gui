// r358 纯黑盒验收（组 1）：派子代理前先询问我默认关闭、既有配置保留、显式 ask/deny 规则、异常容错与公网拦截
// 覆盖：T01(B01 HTTP + B02)、T02(B03 HTTP)、T03(B04 后端)、T04(B05)、T05(B06)、T06(B07 API)
// 依据：.devflow/r358-perm-notimeout-and-subagent-default-接口.md（§1.1, §2.1 B01–B07）
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer,
  httpRaw,
  setStrongTunnelPassword,
  sleep,
  tunnelHeaders,
  tunnelLogin,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

test('T01 [B01/B02·全新/缺键/非布尔默认关闭与直派子代理] 无配置/缺键/非严格布尔值均返 enabled:false 及禁缓存头，三模式派 Agent/Task 均直派不弹卡', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t01', { omitPrefsFile: true });
  const ws = await inst.openWs();
  try {
    // 1) 全新环境无 prefs.json：默认关闭且携带禁缓存响应头
    assert.equal(fs.existsSync(inst.prefsPath), false, '前置: 全新环境不应存在 prefs.json');
    const gFresh = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.equal(gFresh.status, 200, gFresh.text);
    assert.deepEqual(gFresh.body, { enabled: false }, '全新环境必须默认返回 { enabled: false }');
    assert.match(String(gFresh.headers['cache-control'] || ''), /no-store/i, 'GET 必须含 Cache-Control: no-store');
    assert.match(String(gFresh.headers.pragma || ''), /no-cache/i, 'GET 必须含 Pragma: no-cache');

    // 2) 缺键或非严格布尔值（"true" / 1 / null / false）均返 { enabled: false }
    const nonTruePrefs = [
      {},
      { releaseNotesSeen: '0.3.358' },
      { subagentSpawnApproval: 'true' },
      { subagentSpawnApproval: 1 },
      { subagentSpawnApproval: null },
      { subagentSpawnApproval: false },
    ];
    for (const obj of nonTruePrefs) {
      fs.writeFileSync(inst.prefsPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
      const g = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
      assert.equal(g.status, 200, g.text);
      assert.deepEqual(g.body, { enabled: false }, `配置 ${JSON.stringify(obj)} 应返回 { enabled: false }`);
    }

    // 删除 prefs.json 恢复纯粹全新状态，验证三模式派 Agent 及历史名 Task 均直派不弹卡
    fs.unlinkSync(inst.prefsPath);
    const cases = [
      { mode: 'default', toolName: 'Agent' },
      { mode: 'acceptEdits', toolName: 'Agent' },
      { mode: 'bypassPermissions', toolName: 'Agent' },
      { mode: 'default', toolName: 'Task' },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const { mode, toolName } = cases[i];
      const sid = crypto.randomUUID();
      const tid = `toolu_t01_${i}_${uniq()}`;
      inst.writeScript(`t01-${i}`, [
        {
          toolCall: {
            id: tid,
            name: toolName,
            input: {
              subagent_type: 'Explore',
              description: `默认关闭直派 ${mode}/${toolName}`,
              prompt: `执行默认直派检查 ${mode}/${toolName}`,
            },
          },
          echoOutcome: true,
        },
        { say: `T01_OK_${mode}_${toolName}` },
      ]);

      const chat = await inst.api('POST', '/api/chat', {
        sessionId: sid,
        cwd: inst.ws,
        prompt: `T01 ${mode} ${toolName} R358_SCRIPT:t01-${i}`,
        permissionMode: mode,
      });
      assert.equal(chat.status, 200, `${mode}/${toolName} 应返 200: ${chat.text}`);
      const sse = inst.openSse(chat.body.pid);
      try {
        assert.ok(await sse.waitEvent((e) => e?.type === 'done', 15_000), `${mode}/${toolName} 默认关闭态应直派完结`);
        assert.match(JSON.stringify(sse.events), /OUTCOME_OK:SUBAGENT_OK/, `${mode}/${toolName} 子代理结果应正常回传主会话`);
      } finally {
        sse.close();
      }

      assert.ok(
        inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
        `${mode}/${toolName} 假 CLI 应直接启动子代理`,
      );
      assert.equal(
        ws.msgs.filter((m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn').length,
        0,
        `${mode}/${toolName} 默认关闭态不得推送 kind="subagent_spawn" 审批卡`,
      );
      assert.deepEqual(await inst.getPendingPermissions(), [], `${mode}/${toolName} 结束后 pending 必须为空`);
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T02 [B03·既有显式开启配置完整保留] 启动前预置 subagentSpawnApproval:true 时 GET 返回 true 且主会话派子代理拦截弹卡', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t02', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true }, null, 2)}\n`,
  });
  const ws = await inst.openWs();
  try {
    const g = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.equal(g.status, 200, g.text);
    assert.deepEqual(g.body, { enabled: true }, '显式开启的既有配置必须完整保留 enabled: true');

    const sid = crypto.randomUUID();
    const tid = `toolu_t02_${uniq()}`;
    inst.writeScript('t02-keep-on', [
      {
        toolCall: {
          id: tid,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: '既有开启拦截验证', prompt: '确认拦截后再执行' },
        },
        echoOutcome: true,
      },
      { say: 'T02_KEEP_ON_DONE' },
    ]);

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T02 R358_SCRIPT:t02-keep-on',
      permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);
    const sse = inst.openSse(chat.body.pid);
    try {
      const reqEv = await ws.waitMsg(
        (m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn' && m.request?.sessionId === sid,
        15_000,
      );
      assert.ok(reqEv, '显式开启配置下必须拦截并弹出 kind="subagent_spawn" 审批卡');

      await sleep(200);
      assert.equal(
        inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
        false,
        '未批准前绝不得启动子代理',
      );

      const ok = await inst.respondPermission(
        reqEv.request.id,
        { decision: 'allow', userConfirmed: true },
        { nonce: reqEv.request.nonce },
      );
      assert.equal(ok.status, 200, ok.text);
      assert.deepEqual(ok.body, { ok: true });
      assert.ok(await sse.waitEvent((e) => e?.type === 'done', 12_000), '批准后回合应正常完成');
      assert.ok(
        inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
        '批准后子代理应成功启动并回传主会话',
      );
    } finally {
      sse.close();
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T03 [B04 后端·手动开关、WS 广播、免询问清除与重启持久化] 开启拦截/清免询问不自动放行挂起卡/重启保持开启/再关闭恢复直派', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  let inst = await createIsolatedServer('t03', { omitPrefsFile: true });
  let ws = await inst.openWs();
  const runDir = inst.runDir;

  try {
    assert.deepEqual((await inst.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: false });

    // 1) 开启开关：返 200 + 推送 WS subagent-spawn-approval { enabled: true }
    const putOn = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: true });
    assert.equal(putOn.status, 200, putOn.text);
    assert.deepEqual(putOn.body, { ok: true, enabled: true });
    const evOn = await ws.waitMsg((m) => m?.type === 'subagent-spawn-approval' && m.enabled === true, 6_000);
    assert.ok(evOn, '开启时必须推送 WS subagent-spawn-approval { enabled: true }');

    // 2) 会话 A 批准并设置本会话不再询问；会话 B 挂起卡在总开关翻转时不得自动放行，且会话 A 免询问被清除
    const sidA = crypto.randomUUID();
    const sidB = crypto.randomUUID();
    inst.writeScript('t03-a1', [
      { toolCall: { id: `toolu_t03_a1_${uniq()}`, name: 'Agent', input: { subagent_type: 'Explore', description: 'A1 首派', prompt: 'A1' } } },
      { say: 'T03_A1_OK' },
    ]);
    const cA1 = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T03A1 R358_SCRIPT:t03-a1', permissionMode: 'default' });
    const sseA1 = inst.openSse(cA1.body.pid);
    try {
      const mA1 = await ws.waitMsg((m) => m?.type === 'permission:request' && m.request?.sessionId === sidA, 15_000);
      assert.ok(mA1, '开启后会话 A 派子代理应弹卡');
      const rA1 = await inst.respondPermission(mA1.request.id, { decision: 'allow', userConfirmed: true, sessionBypassSubagent: true }, { nonce: mA1.request.nonce });
      assert.equal(rA1.status, 200, rA1.text);
      assert.ok(await sseA1.waitEvent((e) => e?.type === 'done', 12_000));
    } finally {
      sseA1.close();
    }

    inst.writeScript('t03-b1', [
      { toolCall: { id: `toolu_t03_b1_${uniq()}`, name: 'Agent', input: { subagent_type: 'Explore', description: 'B1 挂起卡', prompt: 'B1' } } },
      { say: 'T03_B1_OK' },
    ]);
    const cB1 = await inst.api('POST', '/api/chat', { sessionId: sidB, cwd: inst.ws, prompt: 'T03B1 R358_SCRIPT:t03-b1', permissionMode: 'default' });
    const sseB1 = inst.openSse(cB1.body.pid);
    try {
      const mB1 = await ws.waitMsg((m) => m?.type === 'permission:request' && m.request?.sessionId === sidB, 15_000);
      assert.ok(mB1, '会话 B 应弹挂起审批卡');

      // 翻转关闭再开启：已挂起卡 B1 不得自动放行
      const flipOff = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: false });
      assert.equal(flipOff.status, 200);
      await sleep(150);
      assert.ok((await inst.getPendingPermissions()).some((p) => p.id === mB1.request.id), '关闭开关不得自动放行已挂起的审批卡');

      const flipOn = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: true });
      assert.equal(flipOn.status, 200);

      await inst.respondPermission(mB1.request.id, { decision: 'deny', userConfirmed: true }, { nonce: mB1.request.nonce });
      assert.ok(await sseB1.waitEvent((e) => e?.type === 'done', 12_000));
    } finally {
      sseB1.close();
    }

    // 会话 A 再次派子代理：因开关翻转清空了免询问，必须重新弹卡
    inst.writeScript('t03-a2', [
      { toolCall: { id: `toolu_t03_a2_${uniq()}`, name: 'Agent', input: { subagent_type: 'Explore', description: 'A2 重弹', prompt: 'A2' } } },
      { say: 'T03_A2_OK' },
    ]);
    const cA2 = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T03A2 R358_SCRIPT:t03-a2', permissionMode: 'default' });
    const sseA2 = inst.openSse(cA2.body.pid);
    try {
      const mA2 = await ws.waitMsg((m) => m?.type === 'permission:request' && m.request?.sessionId === sidA && m.request?.id !== undefined && m.request?.toolInput?.description === 'A2 重弹' || (m?.type === 'permission:request' && m.request?.sessionId === sidA && m.request?.subagentMeta?.description === 'A2 重弹'), 15_000);
      assert.ok(mA2, '总开关翻转后原会话免询问态须清空，重新派子代理应再次弹卡');
      await inst.respondPermission(mA2.request.id, { decision: 'deny', userConfirmed: true }, { nonce: mA2.request.nonce });
      assert.ok(await sseA2.waitEvent((e) => e?.type === 'done', 12_000));
    } finally {
      sseA2.close();
    }

    // 3) 重启服务（复用同一临时 HOME）：持久化开启仍有效，派子代理继续拦截
    ws.close();
    await inst.stop({ cleanupDir: false });
    inst = await createIsolatedServer('t03-r', { existingRunDir: runDir });
    ws = await inst.openWs();

    assert.deepEqual((await inst.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: true }, '重启后持久化开启状态须保留');

    // 4) 再次关闭后恢复直派
    const putOff = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: false });
    assert.equal(putOff.status, 200);
    assert.deepEqual(putOff.body, { ok: true, enabled: false });
    assert.ok(await ws.waitMsg((m) => m?.type === 'subagent-spawn-approval' && m.enabled === false, 6_000));

    const sidC = crypto.randomUUID();
    const tidC = `toolu_t03_c_${uniq()}`;
    inst.writeScript('t03-c', [
      { toolCall: { id: tidC, name: 'Agent', input: { subagent_type: 'Explore', description: '关闭后直派', prompt: 'C' } }, echoOutcome: true },
      { say: 'T03_C_DONE' },
    ]);
    const cC = await inst.api('POST', '/api/chat', { sessionId: sidC, cwd: inst.ws, prompt: 'T03C R358_SCRIPT:t03-c', permissionMode: 'default' });
    const sseC = inst.openSse(cC.body.pid);
    try {
      assert.ok(await sseC.waitEvent((e) => e?.type === 'done', 12_000), '重新关闭后应直派完结');
    } finally {
      sseC.close();
    }
    assert.equal(ws.msgs.filter((m) => m?.type === 'permission:request' && m.request?.sessionId === sidC).length, 0);
    assert.ok(inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tidC));
  } finally {
    try { ws.close(); } catch {}
    await inst.stop({ cleanupDir: true });
  }
});

test('T04 [B05·默认关闭态不削弱显式 permissions.ask 与 permissions.deny] ask 仍弹卡且 allowSessionBypass=false 返 409；deny 不弹卡直拒', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  // 场景 A：默认关闭 + permissions.ask: ["Agent(Explore)"]
  const instAsk = await createIsolatedServer('t04-ask', {
    omitPrefsFile: true,
    initialSettings: { model: 'claude-sonnet-4-6', permissions: { ask: ['Agent(Explore)'] }, env: {} },
  });
  const wsAsk = await instAsk.openWs();
  try {
    assert.deepEqual((await instAsk.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: false });

    const sid = crypto.randomUUID();
    const tid = `toolu_t04_ask_${uniq()}`;
    instAsk.writeScript('t04-ask', [
      { toolCall: { id: tid, name: 'Agent', input: { subagent_type: 'Explore', description: '显式 ask 规则校验', prompt: '执行受限探索' } }, echoOutcome: true },
      { say: 'T04_ASK_DONE' },
    ]);

    const c = await instAsk.api('POST', '/api/chat', { sessionId: sid, cwd: instAsk.ws, prompt: 'T04ASK R358_SCRIPT:t04-ask', permissionMode: 'default' });
    assert.equal(c.status, 200, c.text);
    const sse = instAsk.openSse(c.body.pid);
    try {
      const reqEv = await wsAsk.waitMsg(
        (m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn' && m.request?.sessionId === sid,
        15_000,
      );
      assert.ok(reqEv, '默认关闭态下显式 permissions.ask 仍须弹出 kind="subagent_spawn" 审批卡');
      assert.equal(reqEv.request.allowSessionBypass, false, 'permission:request 中 allowSessionBypass 必须为 false');

      const pending = await instAsk.getPendingPermissions();
      const pendItem = pending.find((p) => p.id === reqEv.request.id);
      assert.ok(pendItem, 'GET /api/permissions/pending 必须包含该审批卡');
      assert.equal(pendItem.allowSessionBypass, false, 'pending 中 allowSessionBypass 必须为 false');

      // 传 sessionBypassSubagent: true → 409 SESSION_BYPASS_NOT_ALLOWED 且留卡
      const badBypass = await instAsk.respondPermission(
        reqEv.request.id,
        { decision: 'allow', userConfirmed: true, sessionBypassSubagent: true },
        { nonce: reqEv.request.nonce },
      );
      assert.equal(badBypass.status, 409, `传 sessionBypassSubagent:true 应返 409，实际 ${badBypass.status}: ${badBypass.text}`);
      assert.equal(badBypass.body?.ok, false);
      assert.equal(badBypass.body?.code, 'SESSION_BYPASS_NOT_ALLOWED');
      assert.ok((await instAsk.getPendingPermissions()).some((p) => p.id === reqEv.request.id), '409 后卡片必须保留');

      // 正常批准放行
      const allowRes = await instAsk.respondPermission(
        reqEv.request.id,
        { decision: 'allow', userConfirmed: true },
        { nonce: reqEv.request.nonce },
      );
      assert.equal(allowRes.status, 200, allowRes.text);
      assert.ok(await sse.waitEvent((e) => e?.type === 'done', 12_000));
      assert.ok(instAsk.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tid));
    } finally {
      sse.close();
    }
  } finally {
    wsAsk.close();
    await instAsk.stop();
  }

  // 场景 B：默认关闭 + permissions.deny: ["Agent(Explore)"]
  const instDeny = await createIsolatedServer('t04-deny', {
    omitPrefsFile: true,
    initialSettings: { model: 'claude-sonnet-4-6', permissions: { deny: ['Agent(Explore)'] }, env: {} },
  });
  const wsDeny = await instDeny.openWs();
  try {
    assert.deepEqual((await instDeny.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: false });

    const sid = crypto.randomUUID();
    const tid = `toolu_t04_deny_${uniq()}`;
    instDeny.writeScript('t04-deny', [
      { toolCall: { id: tid, name: 'Agent', input: { subagent_type: 'Explore', description: '显式 deny 规则校验', prompt: '绝不可启动' } }, echoOutcome: true },
      { say: 'T04_DENY_DONE' },
    ]);

    const c = await instDeny.api('POST', '/api/chat', { sessionId: sid, cwd: instDeny.ws, prompt: 'T04DENY R358_SCRIPT:t04-deny', permissionMode: 'default' });
    assert.equal(c.status, 200, c.text);
    const sse = instDeny.openSse(c.body.pid);
    try {
      assert.ok(await sse.waitEvent((e) => e?.type === 'done', 15_000), 'deny 规则应直接拒绝结束回合');
      assert.match(JSON.stringify(sse.events), /OUTCOME_ERR|denied|拒绝/i, '应包含拒绝错误结果');
    } finally {
      sse.close();
    }

    assert.equal(
      wsDeny.msgs.filter((m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn').length,
      0,
      'permissions.deny 下绝不得弹审批卡',
    );
    assert.equal(
      instDeny.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
      false,
      'permissions.deny 下绝不得启动子代理',
    );
  } finally {
    wsDeny.close();
    await instDeny.stop();
  }
});

test('T05 [B06·非法入参、损坏起步 Fail-Closed、瞬时不可读写保护与删档回退新默认后损坏保持] 全矩阵容错与最近有效值语义', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  // === 第一部分：全新环境非法入参 + 写入 true 后瞬时不可读 + 删文件回退 false + 随后损坏保持 false ===
  const instA = await createIsolatedServer('t05-a', { omitPrefsFile: true });
  const wsA = await instA.openWs();
  let restoredPerm = true;
  try {
    // 1) 全新环境默认关闭，确立最近有效值为 false
    assert.deepEqual((await instA.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: false });

    // 非法入参全返 400 INVALID_INPUT，零广播，状态维持 false
    for (const payload of [{ enabled: 'yes' }, { enabled: 1 }, {}, []]) {
      const r = await instA.api('PUT', '/api/prefs/subagent-spawn-approval', payload);
      assert.equal(r.status, 400, `非法体 ${JSON.stringify(payload)} 应返 400，实际 ${r.status}: ${r.text}`);
      assert.equal(r.body?.ok, false);
      assert.equal(r.body?.code, 'INVALID_INPUT');
      assert.ok(typeof r.body?.error === 'string' && r.body.error.length > 0);
    }
    const rawBadJson = await instA.api('PUT', '/api/prefs/subagent-spawn-approval', '{broken-json', {
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(rawBadJson.status, 400, `畸形 JSON 应返 400，实际 ${rawBadJson.status}: ${rawBadJson.text}`);
    assert.equal(rawBadJson.body?.ok, false);
    assert.equal(rawBadJson.body?.code, 'INVALID_INPUT');

    await sleep(150);
    assert.equal(wsA.msgs.filter((m) => m?.type === 'subagent-spawn-approval').length, 0, '非法写入不得推送广播');
    assert.deepEqual((await instA.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: false });

    // 2) PUT { enabled: true } 建立最近有效值 true；POSIX 非 root 下 chmod 000 验证读保 true、写返 500 原盘不变
    const putTrue = await instA.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: true });
    assert.equal(putTrue.status, 200, putTrue.text);
    assert.deepEqual(putTrue.body, { ok: true, enabled: true });

    const canTestChmod000 = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
    if (canTestChmod000) {
      const diskBefore = fs.readFileSync(instA.prefsPath, 'utf8');
      fs.chmodSync(instA.prefsPath, 0o000);
      restoredPerm = false;

      const gUnreadable = await instA.api('GET', '/api/prefs/subagent-spawn-approval');
      assert.equal(gUnreadable.status, 200, gUnreadable.text);
      assert.deepEqual(gUnreadable.body, { enabled: true }, '瞬时不可读时 GET 必须维持最近写入有效值 true');

      const pUnreadable = await instA.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: false });
      fs.chmodSync(instA.prefsPath, 0o644);
      restoredPerm = true;

      assert.equal(pUnreadable.status, 500, `瞬时不可读 PUT 应返 500，实际 ${pUnreadable.status}: ${pUnreadable.text}`);
      assert.equal(pUnreadable.body?.ok, false);
      assert.equal(pUnreadable.body?.code, 'STORAGE_WRITE_FAILED');
      assert.equal(fs.readFileSync(instA.prefsPath, 'utf8'), diskBefore, '瞬时不可读放弃写入后原盘文件必须逐字节不变');
    }

    // 3) 确认当前为 true → 删除 prefs.json → GET 立即回退新默认 false 且确立最近有效值 false
    assert.deepEqual((await instA.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: true });
    fs.unlinkSync(instA.prefsPath);
    assert.equal(fs.existsSync(instA.prefsPath), false);

    const gAfterDelete = await instA.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.equal(gAfterDelete.status, 200, gAfterDelete.text);
    assert.deepEqual(gAfterDelete.body, { enabled: false }, '删除 prefs.json 后 GET 必须立即清旧值并回退新默认 { enabled: false }');

    // 4) 在已建立有效值 false 后写入损坏 JSON → GET 保守维持最近有效值 false（不回跳 true）
    fs.writeFileSync(instA.prefsPath, '{"subagentSpawnApproval": true, "corrupt": [', 'utf8');
    const gCorruptAfterFalse = await instA.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.equal(gCorruptAfterFalse.status, 200, gCorruptAfterFalse.text);
    assert.deepEqual(gCorruptAfterFalse.body, { enabled: false }, '已确立最近有效值 false 后遭遇损坏 JSON 须维持 false');
  } finally {
    if (!restoredPerm) {
      try { fs.chmodSync(instA.prefsPath, 0o644); } catch {}
    }
    wsA.close();
    await instA.stop();
  }

  // === 第二部分：起步面对损坏 JSON（从未成功读过）→ Fail-Closed 返回 true 且拦截，随后 PUT 修复留备份 ===
  const BAD_JSON = '{"subagentSpawnApproval": false, "broken": [';
  const instB = await createIsolatedServer('t05-b', { initialPrefsRaw: BAD_JSON });
  const wsB = await instB.openWs();
  try {
    const gStartBad = await instB.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.equal(gStartBad.status, 200, gStartBad.text);
    assert.deepEqual(gStartBad.body, { enabled: true }, '起步面对损坏 prefs.json 必须 Fail-Closed 回退 { enabled: true }');

    const sid = crypto.randomUUID();
    const tid = `toolu_t05_corrupt_${uniq()}`;
    instB.writeScript('t05-corrupt-block', [
      { toolCall: { id: tid, name: 'Agent', input: { subagent_type: 'Explore', description: '起步损坏拦截', prompt: '校验 Fail-Closed' } } },
      { say: 'T05_CORRUPT_DONE' },
    ]);
    const c = await instB.api('POST', '/api/chat', { sessionId: sid, cwd: instB.ws, prompt: 'T05B R358_SCRIPT:t05-corrupt-block', permissionMode: 'default' });
    assert.equal(c.status, 200, c.text);
    const sse = instB.openSse(c.body.pid);
    try {
      const cardEv = await wsB.waitMsg(
        (m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn' && m.request?.sessionId === sid,
        15_000,
      );
      assert.ok(cardEv, '起步损坏 Fail-Closed 态必须拦截派子代理并弹卡');
      await instB.respondPermission(cardEv.request.id, { decision: 'deny', userConfirmed: true }, { nonce: cardEv.request.nonce });
      assert.ok(await sse.waitEvent((e) => e?.type === 'done', 12_000));
    } finally {
      sse.close();
    }

    // PUT { enabled: false } 修复：保留 prefs.json.corrupt* 原字节备份并重建返回 200
    const fixRes = await instB.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: false });
    assert.equal(fixRes.status, 200, fixRes.text);
    assert.deepEqual(fixRes.body, { ok: true, enabled: false });

    const backups = fs.readdirSync(instB.guiDir).filter((n) => n.startsWith('prefs.json.corrupt'));
    assert.ok(backups.length >= 1, `修复损坏配置必须保留 prefs.json.corrupt* 备份，目录内容: ${JSON.stringify(fs.readdirSync(instB.guiDir))}`);
    assert.equal(fs.readFileSync(path.join(instB.guiDir, backups[0]), 'utf8'), BAD_JSON, '损坏备份文件须逐字节保留原内容');
    assert.deepEqual((await instB.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: false });
  } finally {
    wsB.close();
    await instB.stop();
  }
});

test('T06 [B07 API·公网托管受限态开关写拦截] standard 与 readonly-approve 下 PUT 均返 403 TUNNEL_SCOPE_RESTRICTED 且保持默认 false', async () => {
  const inst = await createIsolatedServer('t06', { omitPrefsFile: true });
  const ws = await inst.openWs();
  try {
    assert.deepEqual((await inst.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: false });
    const pwd = await setStrongTunnelPassword(inst, 'R358!TunnelPref#2026');

    for (const profile of ['standard', 'readonly-approve']) {
      inst.setFakeCfState({ slug: `r358-t06-${profile.replace(/[^a-z]/g, '')}` });
      const startRes = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile: profile });
      assert.equal(startRes.status, 200, `${profile} 启动假隧道应返 200: ${startRes.text}`);
      const hostname = startRes.body?.status?.hostname;
      assert.ok(hostname, `${profile} 应返回隧道 hostname`);

      const login = await tunnelLogin(inst.port, hostname, pwd, { cfIp: '203.0.113.61' });
      assert.equal(login.status, 200, `${profile} 隧道登录应返 200: ${login.text}`);
      assert.ok(login.cookie.pair, `${profile} 应签发认证 Cookie`);

      const putRes = await httpRaw(inst.port, {
        method: 'PUT',
        path: '/api/prefs/subagent-spawn-approval',
        body: { enabled: true },
        headers: tunnelHeaders(hostname, {
          cfIp: '203.0.113.61',
          cookie: login.cookie.pair,
          extra: { 'Content-Type': 'application/json' },
        }),
      });
      assert.equal(putRes.status, 403, `${profile} 公网写开关须返 403，实际 ${putRes.status}: ${putRes.text}`);
      assert.equal(putRes.json?.ok, false);
      assert.equal(putRes.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
      assert.ok(typeof putRes.json?.error === 'string' && putRes.json.error.length > 0);

      assert.deepEqual(
        (await inst.api('GET', '/api/prefs/subagent-spawn-approval')).body,
        { enabled: false },
        `${profile} 拦截后开关必须维持默认 false`,
      );
      await inst.api('POST', '/api/tunnel/stop');
    }

    await sleep(150);
    assert.equal(ws.msgs.filter((m) => m?.type === 'subagent-spawn-approval').length, 0, '公网拦截写操作不得产生 WS 广播');
  } finally {
    await inst.api('POST', '/api/tunnel/stop').catch(() => {});
    ws.close();
    await inst.stop();
  }
});
