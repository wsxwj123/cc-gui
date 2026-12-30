// r344 纯黑盒验收（后端一）：开关非法入参、关闭兼容、跨模式统一拦截、dontAsk 收紧与显式 deny 硬拦截
// 覆盖：T02(B2)、T03(B3)、T04(B4)、T11(B11)、T12(B12)
// 依据：.devflow/r344-subagent-spawn-approval-接口.md（§1.1–§1.3, §3 B2/B3/B4/B11/B12）
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer,
  startMockUpstream,
  sleep,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

test('T02 [B2·开关非法入参] PUT /api/prefs/subagent-spawn-approval 拒绝非布尔/缺字段/数组返 400 INVALID_INPUT 且不改状态不误广播', async () => {
  const inst = await createIsolatedServer('t02');
  const ws = await inst.openWs();
  try {
    const g0 = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.equal(g0.status, 200, g0.text);
    assert.deepEqual(g0.body, { enabled: false }, 'r358: 全新环境默认应关闭');
    assert.match(String(g0.headers['cache-control'] || ''), /no-store/i, 'GET 必须返回 Cache-Control: no-store');
    assert.match(String(g0.headers.pragma || ''), /no-cache/i, 'GET 必须返回 Pragma: no-cache');

    const badPayloads = [
      { enabled: 'yes' },
      { enabled: 'true' },
      { enabled: 1 },
      { enabled: 0 },
      { enabled: null },
      {},
      [],
      'true',
    ];
    for (const payload of badPayloads) {
      const r = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', payload);
      assert.equal(r.status, 400, `非法体 ${JSON.stringify(payload)} 应返 400，实际 ${r.status}: ${r.text}`);
      assert.equal(r.body?.ok, false);
      assert.equal(r.body?.code, 'INVALID_INPUT', `非法体 ${JSON.stringify(payload)} code 应为 INVALID_INPUT: ${r.text}`);
      assert.ok(typeof r.body?.error === 'string' && r.body.error.length > 0, '400 须附非空 error 文案');
    }

    await sleep(150);
    assert.equal(
      ws.msgs.filter((m) => m?.type === 'subagent-spawn-approval').length,
      0,
      '非法写入绝不得推送 subagent-spawn-approval 广播',
    );
    const g1 = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.deepEqual(g1.body, { enabled: false }, '非法写入后原开关状态必须保持 false');

    // 先合法开启，再发非法体，验证仍保持 true
    const on = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: true });
    assert.equal(on.status, 200, on.text);
    assert.deepEqual(on.body, { ok: true, enabled: true });

    const badAfterOn = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: 'yes' });
    assert.equal(badAfterOn.status, 400);
    assert.equal(badAfterOn.body?.code, 'INVALID_INPUT');
    const g2 = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.deepEqual(g2.body, { enabled: true }, '非法写入后原 true 状态必须保持不变');
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T03 [B3·开关关闭兼容性] 显式关闭开关后 default / acceptEdits / bypassPermissions 派子代理均不弹卡直接执行', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t03');
  const ws = await inst.openWs();
  try {
    const off = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: false });
    assert.equal(off.status, 200, off.text);
    assert.deepEqual(off.body, { ok: true, enabled: false });
    const wsSync = await ws.waitMsg((m) => m?.type === 'subagent-spawn-approval' && m.enabled === false, 6_000);
    assert.ok(wsSync, '关闭开关应广播 subagent-spawn-approval { enabled: false }');

    for (const mode of ['default', 'acceptEdits', 'bypassPermissions']) {
      const sid = crypto.randomUUID();
      const tid = `toolu_t03_${mode}_${uniq()}`;
      inst.writeScript(`t03-${mode}`, [
        {
          toolCall: {
            id: tid,
            name: 'Agent',
            input: {
              subagent_type: 'Explore',
              description: `开关关闭直派 (${mode})`,
              prompt: `检查目录结构 (${mode})`,
              model: 'haiku',
            },
          },
          echoOutcome: true,
        },
        { say: `T03_DONE_${mode}` },
      ]);

      const chat = await inst.api('POST', '/api/chat', {
        sessionId: sid,
        cwd: inst.ws,
        prompt: `T03 ${mode} R344_SCRIPT:t03-${mode}`,
        permissionMode: mode,
      });
      assert.equal(chat.status, 200, `${mode} 启动对话应 200: ${chat.text}`);
      const sse = inst.openSse(chat.body.pid);
      try {
        assert.ok(await sse.waitEvent((e) => e?.type === 'done', 15_000), `${mode} 应不阻塞直接完成`);
      } finally {
        sse.close();
      }

      const started = inst.readCliLogs().find((r) => r.kind === 'subagent_started' && r.toolUseId === tid);
      assert.ok(started, `${mode} 开关关闭时子代理应直接启动执行`);
      assert.equal(
        ws.msgs.filter((m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn').length,
        0,
        `${mode} 开关关闭时不得弹出任何 subagent_spawn 审批卡`,
      );
      assert.deepEqual(await inst.getPendingPermissions(), [], `${mode} 结束后 pending 应为空`);
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T04 [B4·跨模式统一拦截] 默认开启态下 5 种模式调用 Agent 及历史名 Task 均拦截弹卡，未批准前上游零子代理请求', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const upstream = await startMockUpstream();
  const inst = await createIsolatedServer('t04', {
    cliConfig: { upstreamBaseURL: upstream.baseURL },
  });
  const ws = await inst.openWs();
  try {
    const putOn = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: true });
    assert.equal(putOn.status, 200, putOn.text);
    const g = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.deepEqual(g.body, { enabled: true }, '显式开启后开关应为 true');

    const cases = [
      { mode: 'default', toolName: 'Agent' },
      { mode: 'acceptEdits', toolName: 'Agent' },
      { mode: 'bypassPermissions', toolName: 'Agent' },
      { mode: 'auto', toolName: 'Agent' },
      { mode: 'plan', toolName: 'Agent' },
      { mode: 'default', toolName: 'Task' },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const { mode, toolName } = cases[i];
      upstream.clear();
      const sid = crypto.randomUUID();
      const tid = `toolu_t04_${i}_${mode}_${toolName}_${uniq()}`;
      inst.writeScript(`t04-${i}`, [
        {
          toolCall: {
            id: tid,
            name: toolName,
            input: {
              subagent_type: 'general-purpose',
              description: `跨模式拦截 ${mode}/${toolName}`,
              prompt: `执行核验任务 ${mode}/${toolName}`,
              model: 'sonnet',
            },
          },
          echoOutcome: true,
        },
        { say: `T04_OK_${mode}_${toolName}` },
      ]);

      const chat = await inst.api('POST', '/api/chat', {
        sessionId: sid,
        cwd: inst.ws,
        prompt: `T04 ${mode} ${toolName} R344_SCRIPT:t04-${i}`,
        permissionMode: mode,
      });
      assert.equal(chat.status, 200, `${mode}/${toolName} 对话启动失败: ${chat.text}`);
      const sse = inst.openSse(chat.body.pid);
      try {
        const reqEv = await ws.waitMsg(
          (m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn' && m.request?.sessionId === sid,
          15_000,
        );
        assert.ok(reqEv, `${mode}/${toolName} 必须拦截并推送 kind="subagent_spawn" 审批卡`);
        const card = reqEv.request;
        assert.equal(card.kind, 'subagent_spawn');
        assert.equal(card.toolName, toolName === 'Task' ? card.toolName : 'Agent');
        assert.ok(card.toolName === 'Agent' || card.toolName === 'Task', `toolName 应为 Agent 或 Task，实际 ${card.toolName}`);
        assert.equal(card.requireUserConfirmed, true);
        assert.equal(card.noAlways, true);
        assert.equal(card.allowSessionBypass, true);
        assert.equal(Object.prototype.hasOwnProperty.call(card.toolInput || {}, 'prompt'), false, 'toolInput 不得重复携带 prompt');
        assert.equal(card.subagentMeta?.subagentType, 'general-purpose');
        assert.equal(card.subagentMeta?.requestedModel, 'sonnet');

        // 未批准前确认子代理未启动且上游零请求
        await sleep(220);
        assert.equal(
          inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
          false,
          `${mode}/${toolName} 未批准前子代理绝不可启动`,
        );
        assert.equal(upstream.subagentRequests().length, 0, `${mode}/${toolName} 未批准前上游不得收到子代理请求`);

        const pending = await inst.getPendingPermissions();
        assert.ok(pending.some((p) => p.id === card.id), 'GET /api/permissions/pending 必须包含挂起子代理卡');

        // 人工批准后才启动并完成
        const ok = await inst.respondPermission(card.id, { decision: 'allow', userConfirmed: true }, { nonce: card.nonce });
        assert.equal(ok.status, 200, ok.text);
        assert.deepEqual(ok.body, { ok: true });

        const resolved = await ws.waitMsg((m) => m?.type === 'permission:resolved' && m.id === card.id, 8_000);
        assert.equal(resolved?.decision, 'allow');

        const started = await waitFor(
          () => inst.readCliLogs().find((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
          10_000,
        );
        assert.ok(started, `${mode}/${toolName} 批准后子代理必须启动`);
        assert.equal(upstream.subagentRequests().length, 1, `${mode}/${toolName} 批准后上游应收到 1 次子代理请求`);
        assert.ok(await sse.waitEvent((e) => e?.type === 'done', 12_000), `${mode}/${toolName} 回合应正常完结`);
      } finally {
        sse.close();
      }
    }
  } finally {
    ws.close();
    await inst.stop();
    await upstream.close();
  }
});

test('T11 [B11·dontAsk 只收紧不放宽] dontAsk 初始调用直接拒绝零弹卡，挂起中途切 dontAsk 立即自动拒绝撤卡', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t11', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n`,
  });
  const ws = await inst.openWs();
  try {
    // 场景 A：初始 dontAsk 模式派子代理 → 零弹卡直接拒绝
    const sidA = crypto.randomUUID();
    const tidA = `toolu_t11_a_${uniq()}`;
    inst.writeScript('t11-a', [
      {
        toolCall: {
          id: tidA,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: 'dontAsk 禁止派出', prompt: '不要启动' },
        },
        echoOutcome: true,
      },
      { say: 'T11_A_FINISHED' },
    ]);
    const cA = await inst.api('POST', '/api/chat', {
      sessionId: sidA,
      cwd: inst.ws,
      prompt: 'T11A R344_SCRIPT:t11-a',
      permissionMode: 'dontAsk',
    });
    assert.equal(cA.status, 200, cA.text);
    const sseA = inst.openSse(cA.body.pid);
    try {
      assert.ok(await sseA.waitEvent((e) => e?.type === 'done', 15_000), 'dontAsk 回合应直接拒绝结束而非卡死');
      const allSseText = JSON.stringify(sseA.events);
      assert.match(allSseText, /OUTCOME_ERR|拒绝|dontAsk|denied/i, '对话流应包含明确拒绝提示');
    } finally {
      sseA.close();
    }

    assert.equal(
      ws.msgs.filter((m) => m?.type === 'permission:request' && m.request?.sessionId === sidA).length,
      0,
      'dontAsk 模式下绝不得弹出任何审批卡',
    );
    assert.equal(
      inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tidA),
      false,
      'dontAsk 模式下子代理绝不可启动',
    );
    assert.deepEqual(await inst.getPendingPermissions(), []);

    // 场景 B：default 模式下挂起子代理卡，中途切至 dontAsk → 立即自动拒绝并撤卡
    const sidB = crypto.randomUUID();
    const tidB = `toolu_t11_b_${uniq()}`;
    inst.writeScript('t11-b', [
      {
        toolCall: {
          id: tidB,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: '中途切 dontAsk 应撤卡', prompt: '测试中途收紧' },
        },
        echoOutcome: true,
      },
      { say: 'T11_B_AFTER_DENY' },
    ]);
    const cB = await inst.api('POST', '/api/chat', {
      sessionId: sidB,
      cwd: inst.ws,
      prompt: 'T11B R344_SCRIPT:t11-b',
      permissionMode: 'default',
    });
    assert.equal(cB.status, 200, cB.text);
    const sseB = inst.openSse(cB.body.pid);
    try {
      const reqB = await ws.waitMsg(
        (m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn' && m.request?.sessionId === sidB,
        15_000,
      );
      assert.ok(reqB, '前置: default 模式应挂起子代理审批卡');
      const cardB = reqB.request;

      const sw = await inst.api('POST', '/api/chat/permission-mode', { sessionId: sidB, mode: 'dontAsk' });
      assert.equal(sw.status, 200, sw.text);

      const resolvedB = await ws.waitMsg((m) => m?.type === 'permission:resolved' && m.id === cardB.id, 8_000);
      assert.ok(resolvedB, '中途切至 dontAsk 必须立即撤除挂起子代理卡');
      assert.equal(resolvedB.decision, 'deny', `中途切 dontAsk 终态应为 deny，实际 ${JSON.stringify(resolvedB)}`);

      assert.ok(await sseB.waitEvent((e) => e?.type === 'done', 12_000), '撤卡拒绝后回合应收尾');
      assert.equal(
        inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tidB),
        false,
        '中途切 dontAsk 后子代理绝不可启动',
      );
      const pendAfter = (await inst.getPendingPermissions()).filter((p) => p.sessionId === sidB);
      assert.equal(pendAfter.length, 0, '切 dontAsk 后挂起列表必须清空');
    } finally {
      sseB.close();
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T12 [B12·显式 deny 规则不可绕过] permissions.deny:["Agent"] 不弹卡直拒，细粒度 ["Agent(Explore)"] 即使批准仍被底层硬拒', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  // 场景 A：粗粒度 permissions.deny: ["Agent"] → 根本不弹卡且直接报错
  const instA = await createIsolatedServer('t12-global-deny', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n`,
    initialSettings: {
      model: 'claude-sonnet-4-6',
      permissions: { deny: ['Agent'] },
      env: {},
    },
  });
  const wsA = await instA.openWs();
  try {
    const sid = crypto.randomUUID();
    const tid = `toolu_t12_global_${uniq()}`;
    instA.writeScript('t12-global', [
      {
        toolCall: {
          id: tid,
          name: 'Agent',
          input: { subagent_type: 'general-purpose', description: '被全局 deny 拦', prompt: '绝不应启动' },
        },
        echoOutcome: true,
      },
      { say: 'T12_GLOBAL_END' },
    ]);
    const c = await instA.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: instA.ws,
      prompt: 'T12 global deny R344_SCRIPT:t12-global',
      permissionMode: 'default',
    });
    assert.equal(c.status, 200, c.text);
    const sse = instA.openSse(c.body.pid);
    try {
      assert.ok(await sse.waitEvent((e) => e?.type === 'done', 15_000), '全局 deny 应直接报错完结');
      assert.match(JSON.stringify(sse.events), /OUTCOME_ERR|denied|拒绝/i, '全局 deny 应返回错误结果');
    } finally {
      sse.close();
    }
    assert.equal(
      wsA.msgs.filter((m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn').length,
      0,
      'permissions.deny:["Agent"] 全局拒绝时绝不得弹出子代理审批卡',
    );
    assert.equal(
      instA.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
      false,
      '全局 deny 下子代理绝不可启动',
    );
  } finally {
    wsA.close();
    await instA.stop();
  }

  // 场景 B：细粒度 permissions.deny: ["Agent(Explore)"] → 即使人工批准放行仍被底层硬拒绝，子代理绝不启动
  const instB = await createIsolatedServer('t12-fine-deny', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n`,
    initialSettings: {
      model: 'claude-sonnet-4-6',
      permissions: { deny: ['Agent(Explore)'] },
      env: {},
    },
  });
  const wsB = await instB.openWs();
  try {
    const sid = crypto.randomUUID();
    const tid = `toolu_t12_fine_${uniq()}`;
    instB.writeScript('t12-fine', [
      {
        toolCall: {
          id: tid,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: '被细粒度 deny 拦', prompt: '绝不应启动 Explore' },
        },
        echoOutcome: true,
      },
      { say: 'T12_FINE_END' },
    ]);
    const c = await instB.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: instB.ws,
      prompt: 'T12 fine deny R344_SCRIPT:t12-fine',
      permissionMode: 'default',
    });
    assert.equal(c.status, 200, c.text);
    const sse = instB.openSse(c.body.pid);
    try {
      // 若前端侧弹出了审批卡，模拟用户点批准；若已前置拦截则直接等待 done
      const outcome = await waitFor(() => {
        const cardMsg = wsB.msgs.find((m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn' && m.request?.sessionId === sid);
        if (cardMsg) return { type: 'card', card: cardMsg.request };
        const doneEv = sse.events.find((e) => e?.type === 'done');
        if (doneEv) return { type: 'done' };
        return null;
      }, 15_000, 40);
      assert.ok(outcome, '细粒度 deny 场景应收到挂起卡或直接结束');
      if (outcome.type === 'card') {
        const allowRes = await instB.respondPermission(
          outcome.card.id,
          { decision: 'allow', userConfirmed: true },
          { nonce: outcome.card.nonce },
        );
        assert.equal(allowRes.status, 200, allowRes.text);
        assert.ok(await sse.waitEvent((e) => e?.type === 'done', 12_000));
      }
      assert.match(JSON.stringify(sse.events), /OUTCOME_ERR|denied|拒绝/i, '细粒度 deny 最终必须产生拒绝错误');
    } finally {
      sse.close();
    }

    assert.equal(
      instB.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
      false,
      'permissions.deny:["Agent(Explore)"] 即使审批放行，底层硬拒绝后子代理绝不可启动',
    );
    const toolOut = instB.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === tid);
    assert.ok(toolOut && /denied/i.test(toolOut.outcome), `细粒度 deny 终态应为 denied，实际 ${JSON.stringify(toolOut)}`);
  } finally {
    wsB.close();
    await instB.stop();
  }
});
