// r317-workflow-resume-subagent 黑盒验收测试 · 组 2：单停指定子代理（普通子代理 + 工作流内子代理，T08–T13）
// 独占端口段：6750–6759；零项目内部模块导入，全部通过公开 HTTP API / SSE / 假 CLI 审计日志观测。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  assertNoPathLeak,
  createIsolatedServer as _createIsolatedServer,
  seedSubagentFixture,
  sleep,
  waitFor,
} from './helpers/harness.mjs';

const createIsolatedServer = (tag, opts = {}) => _createIsolatedServer(tag, { portRange: [6750, 6759], ...opts });

test('T08 [普通并行子代理精确单停·行为7] 同会话并行两普通子代理单停其一，另一正常完成、主会话保持可用且重复单停幂等', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t08');
  try {
    const sid = crypto.randomUUID();
    const tuA = 'toolu_t08_sub_a';
    const tuB = 'toolu_t08_sub_b';
    const agA = 'ag_t08_sub_a01';
    const agB = 'ag_t08_sub_b02';

    inst.writeScript('t08_two_subs', {
      steps: [
        { startLocalAgent: { toolUseId: tuA, agentId: agA, description: '并行子代理 A', writeTranscript: true } },
        { startLocalAgent: { toolUseId: tuB, agentId: agB, description: '并行子代理 B', writeTranscript: true } },
        { say: '两个后台子代理已并行启动。' },
      ],
    });

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid, cwd: inst.ws, prompt: 'R317_SCRIPT:t08_two_subs', permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);
    const pid = chat.body.pid;
    const sse = inst.openSse(pid);
    try {
      await sse.waitEvent((e) => e && e.type === 'done', 15_000);
    } finally { sse.close(); }

    // 精确单停子代理 A
    const stopA = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-task`, {
      parentSessionId: sid, toolUseId: tuA, agentId: agA,
    });
    assert.equal(stopA.status, 200, `单停子代理 A 应 200: ${stopA.text}`);
    assert.equal(stopA.body?.ok, true);
    assert.equal(stopA.body?.stopped, true);
    assert.equal(stopA.body?.parentSessionId, sid);
    assert.equal(stopA.body?.toolUseId, tuA);

    const stopLogs = inst.readCliLogs().filter((r) => r.kind === 'stop_task' && r.sid === sid);
    assert.deepEqual(stopLogs.map((r) => r.taskId), [agA], '仅应对子代理 A 下发 1 次 stop_task，不得误停 B');

    // 重复单停已停止的子代理 A → 幂等 200 stopped: false
    const stopA2 = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-task`, {
      parentSessionId: sid, toolUseId: tuA, agentId: agA,
    });
    assert.equal(stopA2.status, 200, stopA2.text);
    assert.equal(stopA2.body?.ok, true);
    assert.equal(stopA2.body?.stopped, false);

    // 子代理 B 不受影响正常完成
    inst.pushAction(sid, [{ completeLocalAgent: { agentId: agB, status: 'completed', summary: 'B completed' } }]);
    await sleep(300);

    // 主会话进程仍保持可用，可继续发送下一回合消息
    const nextChat = await inst.api('POST', '/api/chat', {
      sessionId: sid, cwd: inst.ws, prompt: '主会话继续对话确认', permissionMode: 'default',
    });
    assert.equal(nextChat.status, 200, `单停子代理后主会话应仍可用: ${nextChat.text}`);
    const sse2 = inst.openSse(nextChat.body.pid);
    try {
      const doneEv = await sse2.waitEvent((e) => e && e.type === 'done', 15_000);
      assert.ok(doneEv, '主会话后续回合应正常结束');
    } finally { sse2.close(); }
  } finally {
    await inst.stop();
  }
});

test('T09 [工作流内并行子代理精确单停与自然完成诚实返回·行为8] 单停其一转 skipped、并行另一自然完成返回 stopped:false/status:done、缓存命中幂等归一化', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t09');
  try {
    const sid = crypto.randomUUID();
    const runId = 'wf_t09stop-001';
    const wfTu = 'toolu_wf_t09';
    const agA = 'ag_wf_t09_aaa';
    const agB = 'ag_wf_t09_bbb';
    const agCached = 'ag_wf_t09_cac';

    inst.writeScript('t09_wf_parallel', {
      steps: [
        {
          startWorkflow: {
            taskId: 'twf_t09',
            toolUseId: wfTu,
            runId,
            workflowName: 'parallel-wf',
            progress: [
              { type: 'workflow_phase', index: 0, title: '并行阶段' },
              { type: 'workflow_agent', index: 0, label: '缓存助手', agentId: agCached, state: 'done', cached: true },
              { type: 'workflow_agent', index: 1, label: '运行助手A', agentId: agA, state: 'running' },
              { type: 'workflow_agent', index: 2, label: '运行助手B', agentId: agB, state: 'running' },
              { type: 'workflow_agent', index: 3, label: '排队助手C', state: 'queued' },
            ],
          },
        },
        { say: '并行工作流运行中。' },
      ],
    });

    // 为 agB 配置 race-done 规则：收到 stop_task 时恰好自然完成为 state: 'done'
    inst.setStopRule(agB, { mode: 'race-done' });

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid, cwd: inst.ws, prompt: 'R317_SCRIPT:t09_wf_parallel', permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);
    const pid = chat.body.pid;
    const sse = inst.openSse(pid);
    try {
      await sse.waitEvent((e) => e && e.type === 'done', 15_000);
    } finally { sse.close(); }

    // 1. 单停 agA → 确认停止，status 为 skipped
    const rA = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-workflow-agent`, {
      parentSessionId: sid, workflowToolUseId: wfTu, agentId: agA,
    });
    assert.equal(rA.status, 200, `单停工作流内子代理 A 应 200: ${rA.text}`);
    assert.deepEqual(rA.body, {
      ok: true,
      stopped: true,
      parentSessionId: sid,
      workflowToolUseId: wfTu,
      agentId: agA,
      status: 'skipped',
    });
    assertNoPathLeak(rA.text, inst, 'T09 stop agA');

    // 2. 幂等再次单停已跳过的 agA → stopped: false, status: 'skipped'
    const rA2 = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-workflow-agent`, {
      parentSessionId: sid, workflowToolUseId: wfTu, agentId: agA,
    });
    assert.equal(rA2.status, 200, rA2.text);
    assert.equal(rA2.body?.ok, true);
    assert.equal(rA2.body?.stopped, false);
    assert.equal(rA2.body?.status, 'skipped');

    // 3. 单停 agB 时其恰在确认窗口内自然完成 → 诚实返回 stopped: false, status: 'done'
    const rB = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-workflow-agent`, {
      parentSessionId: sid, workflowToolUseId: wfTu, agentId: agB,
    });
    assert.equal(rB.status, 200, `自然完成收尾应诚实返回 200: ${rB.text}`);
    assert.deepEqual(rB.body, {
      ok: true,
      stopped: false,
      parentSessionId: sid,
      workflowToolUseId: wfTu,
      agentId: agB,
      status: 'done',
    });

    // 4. 对已缓存命中的助手调用单停 → 幂等归一化 status: 'done', stopped: false（且不发 stop_task）
    const rCached = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-workflow-agent`, {
      parentSessionId: sid, workflowToolUseId: wfTu, agentId: agCached,
    });
    assert.equal(rCached.status, 200, rCached.text);
    assert.equal(rCached.body?.ok, true);
    assert.equal(rCached.body?.stopped, false);
    assert.equal(rCached.body?.status, 'done');

    const stopTasks = inst.readCliLogs().filter((r) => r.kind === 'stop_task' && r.sid === sid).map((r) => r.taskId);
    assert.deepEqual(stopTasks, [agA, agB], '仅对运行中目标 A、B 发出过 stop_task，不应对已终态/缓存命中助手发 stop_task');

    // 父工作流收尾完成
    inst.pushAction(sid, [{ finishWorkflow: { toolUseId: wfTu, status: 'completed' } }]);
    await sleep(250);
  } finally {
    await inst.stop();
  }
});

test('T10 [工作流内单停参数校验、跨工作流归属与已结束父工作流防护·行为10] 400 / 404 / 409 AGENT_NOT_RUNNING', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t10');
  try {
    const sid = crypto.randomUUID();
    const wf1Tu = 'toolu_wf_t10_one';
    const wf2Tu = 'toolu_wf_t10_two';
    const ag1 = 'ag_t10_wf1_001';
    const ag2 = 'ag_t10_wf2_002';

    inst.writeScript('t10_two_wfs', {
      steps: [
        {
          startWorkflow: {
            taskId: 'twf_t10_1', toolUseId: wf1Tu, runId: 'wf_t10one-001', workflowName: 'wf1',
            progress: [{ type: 'workflow_agent', index: 0, label: 'W1A', agentId: ag1, state: 'running' }],
          },
        },
        {
          startWorkflow: {
            taskId: 'twf_t10_2', toolUseId: wf2Tu, runId: 'wf_t10two-002', workflowName: 'wf2',
            progress: [{ type: 'workflow_agent', index: 0, label: 'W2A', agentId: ag2, state: 'running' }],
          },
        },
        { say: '两个工作流均已运行。' },
      ],
    });

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid, cwd: inst.ws, prompt: 'R317_SCRIPT:t10_two_wfs', permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);
    const pid = chat.body.pid;
    const sse = inst.openSse(pid);
    try {
      await sse.waitEvent((e) => e && e.type === 'done', 15_000);
    } finally { sse.close(); }

    // 1. 参数校验失败 → 400 AGENT_INVALID_INPUT
    const badInputs = [
      ['缺 parentSessionId', { workflowToolUseId: wf1Tu, agentId: ag1 }],
      ['非 UUID parentSessionId', { parentSessionId: 'not-a-uuid', workflowToolUseId: wf1Tu, agentId: ag1 }],
      ['缺 workflowToolUseId', { parentSessionId: sid, agentId: ag1 }],
      ['非法 workflowToolUseId', { parentSessionId: sid, workflowToolUseId: '../bad', agentId: ag1 }],
      ['缺 agentId', { parentSessionId: sid, workflowToolUseId: wf1Tu }],
      ['agentId 过短', { parentSessionId: sid, workflowToolUseId: wf1Tu, agentId: 'ab' }],
      ['agentId 含非法字符', { parentSessionId: sid, workflowToolUseId: wf1Tu, agentId: 'ag/bad' }],
    ];
    for (const [label, body] of badInputs) {
      const r = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-workflow-agent`, body);
      assert.equal(r.status, 400, `${label} 应返回 400: ${r.text}`);
      assert.equal(r.body?.ok, false);
      assert.equal(r.body?.code, 'AGENT_INVALID_INPUT');
    }

    // 2. 不存在的 agentId 与跨工作流错配 (wf1Tu + ag2) → 404 AGENT_NOT_FOUND
    const rUnknown = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-workflow-agent`, {
      parentSessionId: sid, workflowToolUseId: wf1Tu, agentId: 'ag_nonexist_999',
    });
    assert.equal(rUnknown.status, 404, rUnknown.text);
    assert.equal(rUnknown.body?.code, 'AGENT_NOT_FOUND');

    const rCrossWf = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-workflow-agent`, {
      parentSessionId: sid, workflowToolUseId: wf1Tu, agentId: ag2,
    });
    assert.equal(rCrossWf.status, 404, `属于另一工作流的 agentId 应返回 404: ${rCrossWf.text}`);
    assert.equal(rCrossWf.body?.code, 'AGENT_NOT_FOUND');

    // 3. 父工作流 wf1 结束后（即便主进程仍存活）→ 409 AGENT_NOT_RUNNING
    inst.pushAction(sid, [{ finishWorkflow: { toolUseId: wf1Tu, status: 'completed' } }]);
    await sleep(400);
    const rEndedWf = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-workflow-agent`, {
      parentSessionId: sid, workflowToolUseId: wf1Tu, agentId: ag1,
    });
    assert.equal(rEndedWf.status, 409, `父工作流已结束应返回 409 AGENT_NOT_RUNNING: ${rEndedWf.text}`);
    assert.equal(rEndedWf.body?.ok, false);
    assert.equal(rEndedWf.body?.code, 'AGENT_NOT_RUNNING');

    // 4. 对应进程不存在/已退出 → 409 AGENT_NOT_RUNNING
    const rDeadPid = await inst.api('POST', '/api/chat/nonexistent-pid-t10/stop-workflow-agent', {
      parentSessionId: sid, workflowToolUseId: wf2Tu, agentId: ag2,
    });
    assert.equal(rDeadPid.status, 409, `无存活进程应返回 409 AGENT_NOT_RUNNING: ${rDeadPid.text}`);
    assert.equal(rDeadPid.body?.code, 'AGENT_NOT_RUNNING');

    // 全程假 CLI 不得收到任何 stop_task
    const stops = inst.readCliLogs().filter((r) => r.kind === 'stop_task' && r.sid === sid);
    assert.equal(stops.length, 0, `越权/无效/已结束单停不得下发任何 stop_task，实际: ${JSON.stringify(stops)}`);
  } finally {
    await inst.stop();
  }
});

test('T11 [跨会话归属防误停·行为11] AGENT_OWNER_MISMATCH 优先于一切身份查找且不误停原运行子代理', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t11');
  try {
    const sidA = crypto.randomUUID();
    const sidB = crypto.randomUUID();
    const wfTu = 'toolu_wf_t11_a';
    const agA = 'ag_t11_wf_aaa';

    inst.writeScript('t11_wf_a', {
      steps: [
        {
          startWorkflow: {
            taskId: 'twf_t11', toolUseId: wfTu, runId: 'wf_t11a-001', workflowName: 'wf-a',
            progress: [{ type: 'workflow_agent', index: 0, label: 'A', agentId: agA, state: 'running' }],
          },
        },
        { say: '会话 A 工作流运行中。' },
      ],
    });
    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sidA, cwd: inst.ws, prompt: 'R317_SCRIPT:t11_wf_a', permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);
    const pidA = chat.body.pid;
    const sse = inst.openSse(pidA);
    try {
      await sse.waitEvent((e) => e && e.type === 'done', 15_000);
    } finally { sse.close(); }

    // 场景 1：真实存在的目标，但声明 parentSessionId 为 B → 409 AGENT_OWNER_MISMATCH
    const r1 = await inst.api('POST', `/api/chat/${encodeURIComponent(pidA)}/stop-workflow-agent`, {
      parentSessionId: sidB, workflowToolUseId: wfTu, agentId: agA,
    });
    assert.equal(r1.status, 409, r1.text);
    assert.equal(r1.body?.ok, false);
    assert.equal(r1.body?.code, 'AGENT_OWNER_MISMATCH');

    // 场景 2：不存在的 workflowToolUseId 与 agentId，仍必须优先返回 409 AGENT_OWNER_MISMATCH（而非 404）
    const r2 = await inst.api('POST', `/api/chat/${encodeURIComponent(pidA)}/stop-workflow-agent`, {
      parentSessionId: sidB, workflowToolUseId: 'toolu_totally_fake', agentId: 'ag_totally_fake',
    });
    assert.equal(r2.status, 409, `跨会话归属校验应优先于身份查找返回 409，实际 ${r2.status}: ${r2.text}`);
    assert.equal(r2.body?.ok, false);
    assert.equal(r2.body?.code, 'AGENT_OWNER_MISMATCH');

    // 会话 A 的假 CLI 零 stop_task，随后用正确归属 sidA 仍可正常单停证明原运行完好
    assert.equal(inst.readCliLogs().filter((r) => r.kind === 'stop_task' && r.sid === sidA).length, 0);
    const rOk = await inst.api('POST', `/api/chat/${encodeURIComponent(pidA)}/stop-workflow-agent`, {
      parentSessionId: sidA, workflowToolUseId: wfTu, agentId: agA,
    });
    assert.equal(rOk.status, 200, rOk.text);
    assert.equal(rOk.body?.stopped, true);
  } finally {
    await inst.stop();
  }
});

test('T12 [单停底层报错 500 与 15s 确认超时 504 诚实反馈·行为12] 报错快速返回 500 AGENT_STOP_FAILED；15s 未收敛返回 504 AGENT_STOP_TIMEOUT', { skip: WIN_SDK_FAKE_CLI_SKIP, timeout: 45_000 }, async () => {
  const inst = await createIsolatedServer('t12');
  try {
    const sid = crypto.randomUUID();
    const wfTu = 'toolu_wf_t12';
    const agErr = 'ag_t12_error01';
    const agHang = 'ag_t12_hang002';

    inst.writeScript('t12_wf_err_hang', {
      steps: [
        {
          startWorkflow: {
            taskId: 'twf_t12', toolUseId: wfTu, runId: 'wf_t12eh-001', workflowName: 'wf-err-hang',
            progress: [
              { type: 'workflow_agent', index: 0, label: '报错助手', agentId: agErr, state: 'running' },
              { type: 'workflow_agent', index: 1, label: '挂起助手', agentId: agHang, state: 'running' },
            ],
          },
        },
        { say: '工作流已启动。' },
      ],
    });
    inst.setStopRule(agErr, { mode: 'error', error: 'Simulated underlying stop rejection' });
    inst.setStopRule(agHang, { mode: 'silent', ackSuccess: true });

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid, cwd: inst.ws, prompt: 'R317_SCRIPT:t12_wf_err_hang', permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);
    const pid = chat.body.pid;
    const sse = inst.openSse(pid);
    try {
      await sse.waitEvent((e) => e && e.type === 'done', 15_000);
    } finally { sse.close(); }

    // 1. 底层 stop_task 回错 → 快速返回 500 AGENT_STOP_FAILED（不傻等 15s）
    const tErr0 = Date.now();
    const rErr = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-workflow-agent`, {
      parentSessionId: sid, workflowToolUseId: wfTu, agentId: agErr,
    });
    const errMs = Date.now() - tErr0;
    assert.equal(rErr.status, 500, `底层拒绝停止应返回 500: ${rErr.text}`);
    assert.equal(rErr.body?.ok, false);
    assert.equal(rErr.body?.code, 'AGENT_STOP_FAILED');
    assert.ok(errMs < 5_000, `底层报错应快速返回而非等超时，实际耗时 ${errMs}ms`);
    assertNoPathLeak(rErr.text, inst, 'T12 500');

    // 2. 底层仅回 ack 却从未转入终态 → 约 15 秒窗口后返回 504 AGENT_STOP_TIMEOUT
    const tHang0 = Date.now();
    const rHang = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-workflow-agent`, {
      parentSessionId: sid, workflowToolUseId: wfTu, agentId: agHang,
    }, { timeoutMs: 28_000 });
    const hangMs = Date.now() - tHang0;
    assert.equal(rHang.status, 504, `15s 未转终态应返回 504 AGENT_STOP_TIMEOUT: ${rHang.text}`);
    assert.equal(rHang.body?.ok, false);
    assert.equal(rHang.body?.code, 'AGENT_STOP_TIMEOUT');
    assert.ok(hangMs >= 14_000 && hangMs <= 22_000, `超时确认窗口应约为 15s，实际耗时 ${hangMs}ms`);
    assertNoPathLeak(rHang.text, inst, 'T12 504');
  } finally {
    await inst.stop();
  }
});

test('T13 [普通子代理兼容扩展 stop-task·行为15 & 接口2.4] 非法 agentId 返回 400；复开进入运行中后可凭原 toolUseId + agentId 精准单停', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t13');
  try {
    const origToolUseId = 'toolu_t13_orig_sub';
    const agentId = 'ag_t13_reopen01';
    const fx = seedSubagentFixture(inst, {
      agents: [{
        toolUseId: origToolUseId,
        agentId,
        description: '可复开历史子代理',
        prompt: '第一轮任务',
        reply: '第一轮已完成',
        writeTranscript: true,
        finished: true,
      }],
    });

    // 1. 非法 agentId 字段值（空串、纯空白、非字符串、过短、含路径符）→ 400 AGENT_INVALID_INPUT
    for (const [label, badAgentId] of [['空串', ''], ['纯空白', '   '], ['非字符串', 12345], ['过短', 'ab'], ['含斜杠', 'ag/1234']]) {
      const rBad = await inst.api('POST', '/api/chat/any-pid/stop-task', {
        parentSessionId: fx.sid, toolUseId: origToolUseId, agentId: badAgentId,
      });
      assert.equal(rBad.status, 400, `stop-task agentId(${label}) 应返回 400: ${rBad.text}`);
      assert.equal(rBad.body?.ok, false);
      assert.equal(rBad.body?.code, 'AGENT_INVALID_INPUT');
    }

    // 2. 通过 POST /api/subagents/followup 复开该历史子代理，使其以新调用标识再次进入运行态
    const reopenToolUseId = 'toolu_t13_reopen_send';
    inst.enqueueAutoTurns(fx.sid, [{
      steps: [
        {
          startLocalAgent: {
            toolUseId: reopenToolUseId,
            agentId,
            toolName: 'SendMessage',
            toolInput: { to: agentId, message: '请继续深挖' },
            description: '复开运行中子代理',
            resultText: `Sent message to agent ${agentId}`,
          },
        },
        { say: '已唤醒历史子代理继续执行。' },
      ],
    }]);

    const follow = await inst.api('POST', '/api/subagents/followup', {
      parentSessionId: fx.sid,
      projectHash: inst.projectHash,
      toolUseId: origToolUseId,
      agentId,
      text: '请继续深挖',
      cwd: inst.ws,
    });
    assert.equal(follow.status, 200, `复开追问应返回 200: ${follow.text}`);
    const pid = follow.body.pid;
    const sse = inst.openSse(pid);
    try {
      await sse.waitEvent((e) => e && e.type === 'done', 15_000);
    } finally { sse.close(); }

    // 3. 跨会话归属仍必须优先拒绝 → 409 AGENT_OWNER_MISMATCH
    const rWrongOwner = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-task`, {
      parentSessionId: crypto.randomUUID(), toolUseId: origToolUseId, agentId,
    });
    assert.equal(rWrongOwner.status, 409, rWrongOwner.text);
    assert.equal(rWrongOwner.body?.code, 'AGENT_OWNER_MISMATCH');

    // 4. 模拟页面刷新后仅持有原 origToolUseId + agentId（而非本次 reopenToolUseId），仍能精准单停该复开运行中子代理
    const rStop = await inst.api('POST', `/api/chat/${encodeURIComponent(pid)}/stop-task`, {
      parentSessionId: fx.sid, toolUseId: origToolUseId, agentId,
    });
    assert.equal(rStop.status, 200, `凭原 toolUseId + agentId 单停复开子代理应返回 200: ${rStop.text}`);
    assert.equal(rStop.body?.ok, true);
    assert.equal(rStop.body?.stopped, true);
    const stopLogs = inst.readCliLogs().filter((r) => r.kind === 'stop_task' && r.sid === fx.sid);
    assert.deepEqual(stopLogs.map((r) => r.taskId), [agentId]);
  } finally {
    await inst.stop();
  }
});
