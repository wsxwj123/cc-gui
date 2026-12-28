// r317-workflow-resume-subagent 黑盒验收测试 · 组 1：工作流快照元字段与一键断点续跑（T01–T07）
// 独占端口段：6741–6749；零项目内部模块导入，全部通过公开 HTTP API / SSE / 原生磁盘落盘观测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  assertNoPathLeak,
  createIsolatedServer as _createIsolatedServer,
  seedExternalSessionLock,
  seedWorkflowFixture,
  sleep,
  waitFor,
} from './helpers/harness.mjs';

const createIsolatedServer = (tag, opts = {}) => _createIsolatedServer(tag, { portRange: [6741, 6749], ...opts });

const wfQuery = (inst, sid, runId) =>
  `/api/workflow-run?projectHash=${encodeURIComponent(inst.projectHash)}&sid=${encodeURIComponent(sid)}&runId=${encodeURIComponent(runId)}`;

test('T01 [GET /api/workflow-run 扩展元字段与固定优先级·接口2.1] resumable / resumeUnavailableReason 判定、优先级覆盖及零脚本路径泄露', async () => {
  const inst = await createIsolatedServer('t01', { noFakeCli: true });
  try {
    // 1. 已中断且有跳过/未完成子代理 + 脚本与日志完整 → resumable: true, resumeUnavailableReason: null
    const fxOk = seedWorkflowFixture(inst, {
      status: 'stopped',
      workflowName: 'wf-resumable',
      args: { secretParam: 'DO_NOT_LEAK_ARGS_VALUE' },
      scriptContent: 'export const SECRET_SCRIPT_MARKER = "DO_NOT_LEAK_SCRIPT_BODY";\n',
    });
    const rOk = await inst.api('GET', wfQuery(inst, fxOk.sid, fxOk.runId));
    assert.equal(rOk.status, 200, `可续跑快照应 200: ${rOk.text}`);
    assert.equal(rOk.body.resumable, true, `可续跑快照 resumable 应为 true: ${rOk.text}`);
    assert.equal(rOk.body.resumeUnavailableReason, null, `可续跑快照 reason 应为 null: ${rOk.text}`);
    assert.equal(rOk.text.includes('DO_NOT_LEAK_SCRIPT_BODY'), false, '快照查询不得透传脚本原文');
    assert.equal(rOk.text.includes('DO_NOT_LEAK_ARGS_VALUE'), false, '快照查询不得透传运行参数原文');
    assert.equal(Object.hasOwn(rOk.body, 'scriptPath'), false, '快照查询不得透传 scriptPath');
    assertNoPathLeak(rOk.text, inst, 'T01 可续跑查询');

    // 2. 全部子代理成功/缓存命中 → completed_all（且优先级 2 高于优先级 3：即便脚本缺失也报 completed_all）
    const fxAllDone = seedWorkflowFixture(inst, {
      status: 'completed',
      writeScript: false,
      workflowProgress: [
        { type: 'workflow_phase', index: 0, title: 'P1' },
        { type: 'workflow_agent', index: 0, label: 'A', agentId: 'ag_done01', state: 'done', cached: false },
        { type: 'workflow_agent', index: 1, label: 'B', agentId: 'ag_done02', state: 'done', cached: true },
      ],
    });
    const rDone = await inst.api('GET', wfQuery(inst, fxAllDone.sid, fxAllDone.runId));
    assert.equal(rDone.status, 200, rDone.text);
    assert.equal(rDone.body.resumable, false, `全完成快照 resumable 应为 false: ${rDone.text}`);
    assert.equal(rDone.body.resumeUnavailableReason, 'completed_all', `优先级 2 应胜过脚本缺失返回 completed_all: ${rDone.text}`);

    // 3. status='completed' 但存在 skipped/error 子代理 → 仍可续跑
    const fxPartial = seedWorkflowFixture(inst, {
      status: 'completed',
      workflowProgress: [
        { type: 'workflow_agent', index: 0, label: 'A', agentId: 'ag_p01', state: 'done' },
        { type: 'workflow_agent', index: 1, label: 'B', agentId: 'ag_p02', state: 'error', error: 'skipped', skipped: true },
      ],
    });
    const rPartial = await inst.api('GET', wfQuery(inst, fxPartial.sid, fxPartial.runId));
    assert.equal(rPartial.status, 200, rPartial.text);
    assert.equal(rPartial.body.resumable, true, `含 skipped 子代理的 completed 快照应可续跑: ${rPartial.text}`);
    assert.equal(rPartial.body.resumeUnavailableReason, null);

    // 4. status='completed' 但不含任何 workflow_agent → 不误判为 completed_all
    const fxZero = seedWorkflowFixture(inst, {
      status: 'completed',
      workflowProgress: [{ type: 'workflow_phase', index: 0, title: 'Empty' }],
    });
    const rZero = await inst.api('GET', wfQuery(inst, fxZero.sid, fxZero.runId));
    assert.equal(rZero.status, 200, rZero.text);
    assert.notEqual(rZero.body.resumeUnavailableReason, 'completed_all', '无任何子代理的快照不应判定为 completed_all');

    // 5. 优先级 3：script_missing / hidden_script / script_invalid / journal_missing / journal_invalid
    const fxNoScript = seedWorkflowFixture(inst, { status: 'failed', writeScript: false });
    const rNoScript = await inst.api('GET', wfQuery(inst, fxNoScript.sid, fxNoScript.runId));
    assert.equal(rNoScript.body.resumable, false);
    assert.equal(rNoScript.body.resumeUnavailableReason, 'script_missing', rNoScript.text);
    assertNoPathLeak(rNoScript.text, inst, 'T01 script_missing');

    const fxHidden = seedWorkflowFixture(inst, { status: 'failed', scriptRelName: '.hidden.mjs' });
    const rHidden = await inst.api('GET', wfQuery(inst, fxHidden.sid, fxHidden.runId));
    assert.equal(rHidden.body.resumable, false);
    assert.equal(rHidden.body.resumeUnavailableReason, 'hidden_script', rHidden.text);

    const outsideScript = path.join(inst.ws, 'outside-wf.mjs');
    fs.writeFileSync(outsideScript, 'export default async () => {};\n');
    const fxOutScript = seedWorkflowFixture(inst, { status: 'failed', customScriptPath: outsideScript });
    const rOutScript = await inst.api('GET', wfQuery(inst, fxOutScript.sid, fxOutScript.runId));
    assert.equal(rOutScript.body.resumable, false);
    assert.equal(rOutScript.body.resumeUnavailableReason, 'script_invalid', rOutScript.text);

    const fxNoJournal = seedWorkflowFixture(inst, { status: 'failed', writeJournal: false });
    const rNoJournal = await inst.api('GET', wfQuery(inst, fxNoJournal.sid, fxNoJournal.runId));
    assert.equal(rNoJournal.body.resumable, false);
    assert.equal(rNoJournal.body.resumeUnavailableReason, 'journal_missing', rNoJournal.text);

    const fxEmptyJournal = seedWorkflowFixture(inst, { status: 'failed', journalContent: '' });
    const rEmptyJournal = await inst.api('GET', wfQuery(inst, fxEmptyJournal.sid, fxEmptyJournal.runId));
    assert.equal(rEmptyJournal.body.resumable, false);
    assert.equal(rEmptyJournal.body.resumeUnavailableReason, 'journal_invalid', rEmptyJournal.text);

    // 6. 优先级 4：status_unknown
    const fxUnknown = seedWorkflowFixture(inst, { status: 'mystery_unknown_status' });
    const rUnknown = await inst.api('GET', wfQuery(inst, fxUnknown.sid, fxUnknown.runId));
    assert.equal(rUnknown.body.resumable, false);
    assert.equal(rUnknown.body.resumeUnavailableReason, 'status_unknown', rUnknown.text);
  } finally {
    await inst.stop();
  }
});

test('T02 [工作流断点续跑主路径·行为1&2&5] 自动回填 cwd、忽略客户端伪造脚本、还原原参数、白名单硬拦越权工具并原位更新快照', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t02');
  try {
    const origArgs = { env: 'staging', batchSize: 3, tags: ['alpha', 'beta'] };
    const fx = seedWorkflowFixture(inst, {
      status: 'stopped',
      workflowName: 'pipeline-deploy',
      args: origArgs,
    });

    // 代发回合剧本：先试探越权工具与篡改参数（必须全部 deny），再以规范物理 scriptPath + resumeFromRunId + 原 args 调用 Workflow（必须 allow）
    inst.enqueueAutoTurns(fx.sid, [{
      steps: [
        { checkTool: { label: 'deny_bash', name: 'Bash', input: { command: 'echo pwned' } } },
        { checkTool: { label: 'deny_extra_script', name: 'Workflow', input: { script: 'evil()', scriptPath: fx.scriptPath, resumeFromRunId: fx.runId, args: origArgs } } },
        { checkTool: { label: 'deny_wrong_runid', name: 'Workflow', input: { scriptPath: fx.scriptPath, resumeFromRunId: 'wf_other-999', args: origArgs } } },
        { checkTool: { label: 'deny_wrong_args', name: 'Workflow', input: { scriptPath: fx.scriptPath, resumeFromRunId: fx.runId, args: { env: 'prod' } } } },
        { checkTool: { label: 'allow_workflow', name: 'Workflow', input: { scriptPath: fx.scriptPath, resumeFromRunId: fx.runId, args: origArgs } } },
        {
          startWorkflow: {
            taskId: 'twf_resume_01',
            toolUseId: 'toolu_wf_resume_01',
            runId: fx.runId,
            workflowName: fx.workflowName,
            scriptPath: fx.scriptPath,
            resumeFromRunId: fx.runId,
            toolInput: { scriptPath: fx.scriptPath, resumeFromRunId: fx.runId, args: origArgs },
            progress: [
              { type: 'workflow_phase', index: 0, title: '阶段一' },
              { type: 'workflow_agent', index: 0, label: '步骤A', agentId: 'ag_stepa001', state: 'done', cached: true },
              { type: 'workflow_agent', index: 1, label: '步骤B', agentId: 'ag_stepb002', state: 'done', cached: false },
              { type: 'workflow_agent', index: 2, label: '步骤C', agentId: 'ag_stepc003', state: 'done', cached: false },
            ],
          },
        },
        {
          updateSnapshot: {
            runId: fx.runId,
            patch: {
              status: 'completed',
              summary: 'resumed and completed',
              workflowProgress: [
                { type: 'workflow_phase', index: 0, title: '阶段一' },
                { type: 'workflow_agent', index: 0, label: '步骤A', agentId: 'ag_stepa001', state: 'done', cached: true },
                { type: 'workflow_agent', index: 1, label: '步骤B', agentId: 'ag_stepb002', state: 'done', cached: false },
                { type: 'workflow_agent', index: 2, label: '步骤C', agentId: 'ag_stepc003', state: 'done', cached: false },
              ],
            },
          },
        },
        { finishWorkflow: { toolUseId: 'toolu_wf_resume_01', status: 'completed', summary: 'all done' } },
        { say: '工作流已断点续跑完成。' },
      ],
    }]);

    // 故意省略 cwd（验证自动回填），并塞入禁止字段 script / scriptPath 验证后端完全不采信
    const res = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash,
      sid: fx.sid,
      runId: fx.runId,
      script: 'throw new Error("client_injected_script")',
      scriptPath: '/etc/passwd',
    });
    assert.equal(res.status, 200, `续跑接口应返回 200: ${res.text}`);
    assertNoPathLeak(res.text, inst, 'T02 POST /api/workflow-run/resume');
    assert.equal(res.body.ok, true);
    assert.ok(typeof res.body.pid === 'string' && res.body.pid.length > 0, `应返回 pid: ${res.text}`);
    assert.ok(typeof res.body.turnRunId === 'string' && res.body.turnRunId.length > 0, `应返回 turnRunId: ${res.text}`);
    assert.equal(res.body.workflowRunId, fx.runId);
    assert.equal(res.body.workflowName, fx.workflowName);
    assert.equal(res.body.sessionId, fx.sid);
    assert.equal(typeof res.body.turnEpoch, 'number');
    assert.ok(res.body.turnEpoch >= 1);

    const sse = inst.openSse(res.body.pid);
    try {
      const doneEv = await sse.waitEvent((e) => e && e.type === 'done', 20_000);
      assert.ok(doneEv, '续跑回合 SSE 流应正常完成');
    } finally {
      sse.close();
    }

    // 断言代发回合白名单拦截结果
    const checks = inst.readCliLogs().filter((r) => r.kind === 'tool_check' && r.sid === fx.sid);
    const byLabel = Object.fromEntries(checks.map((c) => [c.label, c]));
    assert.equal(byLabel.deny_bash?.allowed, false, `越权工具 Bash 必须被拒绝: ${JSON.stringify(byLabel.deny_bash)}`);
    assert.equal(byLabel.deny_extra_script?.allowed, false, `携带多余 script 键的 Workflow 必须被拒绝: ${JSON.stringify(byLabel.deny_extra_script)}`);
    assert.equal(byLabel.deny_wrong_runid?.allowed, false, `篡改 resumeFromRunId 的 Workflow 必须被拒绝: ${JSON.stringify(byLabel.deny_wrong_runid)}`);
    assert.equal(byLabel.deny_wrong_args?.allowed, false, `篡改 args 的 Workflow 必须被拒绝: ${JSON.stringify(byLabel.deny_wrong_args)}`);
    assert.equal(byLabel.allow_workflow?.allowed, true, `符合精确规范参数的 Workflow 应被放行: ${JSON.stringify(byLabel.allow_workflow)}`);

    // 验证客户端伪造的 script 内容绝未进入代发给 CLI 的提示词
    const turnLog = inst.readCliLogs().find((r) => r.kind === 'turn' && r.sid === fx.sid);
    assert.ok(turnLog, '假 CLI 应收到代发回合消息');
    assert.equal(String(turnLog.text).includes('client_injected_script'), false, '客户端传入的 script 不得进入代发提示词');
    assert.equal(String(turnLog.text).includes('/etc/passwd'), false, '客户端传入的 scriptPath 不得进入代发提示词');

    // 原位快照已更新为全完成，再次查询 GET /api/workflow-run 不可再续跑
    const after = await inst.api('GET', wfQuery(inst, fx.sid, fx.runId));
    assert.equal(after.status, 200, after.text);
    assert.equal(after.body.status, 'completed');
    assert.equal(after.body.resumable, false);
    assert.equal(after.body.resumeUnavailableReason, 'completed_all');
    assertNoPathLeak(after.text, inst, 'T02 续跑后快照查询');
  } finally {
    await inst.stop();
  }
});

test('T03 [工作流续跑状态冲突矩阵·行为3&4] 全完成、活跃运行中(优先级1)、母会话正忙、plan 只读模式、外部占用均 409 拒绝且不打断原回合', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t03');
  try {
    // 1. 全成功工作流 → 409 WORKFLOW_ALREADY_COMPLETED
    const fxDone = seedWorkflowFixture(inst, {
      status: 'completed',
      workflowProgress: [
        { type: 'workflow_agent', index: 0, label: 'A', agentId: 'ag_d1', state: 'done' },
      ],
    });
    const rDone = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxDone.sid, runId: fxDone.runId,
    });
    assert.equal(rDone.status, 409, rDone.text);
    assert.equal(rDone.body?.ok, false);
    assert.equal(rDone.body?.code, 'WORKFLOW_ALREADY_COMPLETED');
    assertNoPathLeak(rDone.text, inst, 'T03 ALREADY_COMPLETED');

    // 2. 活跃运行中的工作流 → GET 报 running (优先级 1 压过脚本缺失)，POST 报 409 WORKFLOW_STILL_RUNNING
    const fxRunning = seedWorkflowFixture(inst, { status: 'stopped', writeScript: false });
    const wfTu = 'toolu_wf_live_t03';
    inst.writeScript('t03_run_wf', {
      steps: [
        {
          startWorkflow: {
            taskId: 'twf_live_03',
            toolUseId: wfTu,
            runId: fxRunning.runId,
            workflowName: fxRunning.workflowName,
            progress: [
              { type: 'workflow_agent', index: 0, label: 'A', agentId: 'ag_live03', state: 'running' },
            ],
          },
        },
        { say: '工作流已在后台启动。' },
      ],
    });
    const startChat = await inst.api('POST', '/api/chat', {
      sessionId: fxRunning.sid, cwd: inst.ws, prompt: 'R317_SCRIPT:t03_run_wf', permissionMode: 'default',
    });
    assert.equal(startChat.status, 200, startChat.text);
    const sseRun = inst.openSse(startChat.body.pid);
    try {
      await sseRun.waitEvent((e) => e && e.type === 'done', 15_000);
    } finally { sseRun.close(); }

    const rGetRunning = await inst.api('GET', wfQuery(inst, fxRunning.sid, fxRunning.runId));
    assert.equal(rGetRunning.status, 200, rGetRunning.text);
    assert.equal(rGetRunning.body.resumable, false);
    assert.equal(rGetRunning.body.resumeUnavailableReason, 'running', `活跃运行中应优先报 running: ${rGetRunning.text}`);

    const rPostRunning = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxRunning.sid, runId: fxRunning.runId,
    });
    assert.equal(rPostRunning.status, 409, rPostRunning.text);
    assert.equal(rPostRunning.body?.ok, false);
    assert.equal(rPostRunning.body?.code, 'WORKFLOW_STILL_RUNNING');
    assertNoPathLeak(rPostRunning.text, inst, 'T03 STILL_RUNNING');
    inst.pushAction(fxRunning.sid, [{ finishWorkflow: { toolUseId: wfTu, status: 'completed' } }]);

    // 3. 母会话正在回复中 → 409 SESSION_BUSY 且不打断正在进行的主回合
    const fxBusy = seedWorkflowFixture(inst, { status: 'stopped' });
    inst.writeScript('t03_busy_hold', {
      steps: [
        { touchFile: 't03-busy-started' },
        { waitFile: 't03-busy-release', timeoutMs: 20_000 },
        { say: 'T03_BUSY_TURN_INTACT' },
      ],
    });
    const busyChat = await inst.api('POST', '/api/chat', {
      sessionId: fxBusy.sid, cwd: inst.ws, prompt: 'R317_SCRIPT:t03_busy_hold', permissionMode: 'default',
    });
    assert.equal(busyChat.status, 200, busyChat.text);
    const busySse = inst.openSse(busyChat.body.pid);
    try {
      const started = await waitFor(() => fs.existsSync(path.join(inst.ctl, 't03-busy-started')), 10_000);
      assert.ok(started, '前提：母会话应进入回复中');
      const rBusy = await inst.api('POST', '/api/workflow-run/resume', {
        projectHash: inst.projectHash, sid: fxBusy.sid, runId: fxBusy.runId,
      });
      assert.equal(rBusy.status, 409, rBusy.text);
      assert.equal(rBusy.body?.ok, false);
      assert.equal(rBusy.body?.code, 'SESSION_BUSY');
      assertNoPathLeak(rBusy.text, inst, 'T03 SESSION_BUSY');

      // 放行主回合，确认原回合未被中断并完整收到收尾正文
      inst.touchCtl('t03-busy-release');
      const resEv = await busySse.waitEvent((e) => e && e.type === 'result', 15_000);
      assert.ok(resEv && resEv.is_error === false, '拒绝续跑后原主回合应完好收尾');
      assert.equal(
        busySse.events.some((e) => e?.type === 'assistant' && JSON.stringify(e).includes('T03_BUSY_TURN_INTACT')),
        true,
        '原主回合正文应完整输出',
      );
    } finally { busySse.close(); }

    // 4. plan 只读规划模式（显式参数 & 母会话当前生效档位为 plan）→ 409 WORKFLOW_PLAN_MODE_FORBIDDEN，且绝不越权切档
    const fxPlan = seedWorkflowFixture(inst, { status: 'stopped', mainPermissionMode: 'plan' });
    const planWarm = await inst.api('POST', '/api/chat', {
      sessionId: fxPlan.sid, cwd: inst.ws, prompt: '进入只读规划模式', permissionMode: 'plan',
    });
    assert.equal(planWarm.status, 200, planWarm.text);
    const planSse = inst.openSse(planWarm.body.pid);
    try {
      await planSse.waitEvent((e) => e && e.type === 'done', 15_000);
    } finally { planSse.close(); }
    inst.clearCliLogs();

    const rPlanParam = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxPlan.sid, runId: fxPlan.runId, permissionMode: 'plan',
    });
    assert.equal(rPlanParam.status, 409, rPlanParam.text);
    assert.equal(rPlanParam.body?.ok, false);
    assert.equal(rPlanParam.body?.code, 'WORKFLOW_PLAN_MODE_FORBIDDEN');

    const rPlanSession = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxPlan.sid, runId: fxPlan.runId,
    });
    assert.equal(rPlanSession.status, 409, rPlanSession.text);
    assert.equal(rPlanSession.body?.ok, false);
    assert.equal(rPlanSession.body?.code, 'WORKFLOW_PLAN_MODE_FORBIDDEN');
    const permSwitches = inst.readCliLogs().filter((r) => r.kind === 'set_permission_mode' && r.sid === fxPlan.sid);
    assert.equal(permSwitches.length, 0, 'plan 模式下不得越权切换权限模式');

    // 5. 外部进程占用 → 409 SESSION_LOCKED_EXTERNALLY
    const fxExt = seedWorkflowFixture(inst, { status: 'stopped' });
    seedExternalSessionLock(inst, fxExt.sid, process.pid);
    const rExt = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxExt.sid, runId: fxExt.runId,
    });
    assert.equal(rExt.status, 409, rExt.text);
    assert.equal(rExt.body?.ok, false);
    assert.equal(rExt.body?.code, 'SESSION_LOCKED_EXTERNALLY');
    assertNoPathLeak(rExt.text, inst, 'T03 LOCKED_EXTERNALLY');
  } finally {
    await inst.stop();
  }
});

test('T04 [工作流续跑输入校验、路径穿越与请求路径软链·行为5] 400 WORKFLOW_INVALID_INPUT 与 404 WORKFLOW_NOT_FOUND', async () => {
  const inst = await createIsolatedServer('t04', { noFakeCli: true });
  try {
    const validSid = crypto.randomUUID();
    const validRunId = 'wf_abcd1234-001';

    // 1. 缺必填参数与非法格式 → 400 WORKFLOW_INVALID_INPUT
    const invalidPayloads = [
      ['缺 projectHash', { sid: validSid, runId: validRunId }],
      ['缺 sid', { projectHash: inst.projectHash, runId: validRunId }],
      ['缺 runId', { projectHash: inst.projectHash, sid: validSid }],
      ['projectHash 含斜杠', { projectHash: 'a/b', sid: validSid, runId: validRunId }],
      ['projectHash 为 ..', { projectHash: '..', sid: validSid, runId: validRunId }],
      ['sid 含路径分隔符', { projectHash: inst.projectHash, sid: '../escape', runId: validRunId }],
      ['runId 无 wf_ 前缀', { projectHash: inst.projectHash, sid: validSid, runId: 'run_123456' }],
      ['runId 含第二个下划线', { projectHash: inst.projectHash, sid: validSid, runId: 'wf_bad_001' }],
      ['runId 过短', { projectHash: inst.projectHash, sid: validSid, runId: 'wf_a' }],
      ['runId 超 64 字符', { projectHash: inst.projectHash, sid: validSid, runId: `wf_${'a'.repeat(65)}` }],
    ];
    for (const [label, body] of invalidPayloads) {
      const r = await inst.api('POST', '/api/workflow-run/resume', body);
      assert.equal(r.status, 400, `${label} 应返回 400，实际 ${r.status}: ${r.text}`);
      assert.equal(r.body?.ok, false, `${label} ok 应为 false`);
      assert.equal(r.body?.code, 'WORKFLOW_INVALID_INPUT', `${label} code 错误: ${r.text}`);
      assertNoPathLeak(r.text, inst, `T04 ${label}`);
    }

    // 2. cwd 缺失且母会话记录无 cwd 可回填 / 传入不存在的 cwd → 400 WORKFLOW_INVALID_INPUT
    const fxNoCwd = seedWorkflowFixture(inst, { status: 'stopped', omitMainCwd: true });
    const rNoCwd = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxNoCwd.sid, runId: fxNoCwd.runId,
    });
    assert.equal(rNoCwd.status, 400, `缺失且无法回填 cwd 应返回 400: ${rNoCwd.text}`);
    assert.equal(rNoCwd.body?.code, 'WORKFLOW_INVALID_INPUT');
    assertNoPathLeak(rNoCwd.text, inst, 'T04 缺 cwd');

    const fxBadCwd = seedWorkflowFixture(inst, { status: 'stopped' });
    const rBadCwd = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxBadCwd.sid, runId: fxBadCwd.runId,
      cwd: path.join(inst.tmp, 'non-existent-workspace-dir'),
    });
    assert.equal(rBadCwd.status, 400, `不存在 cwd 应返回 400: ${rBadCwd.text}`);
    assert.equal(rBadCwd.body?.code, 'WORKFLOW_INVALID_INPUT');
    assertNoPathLeak(rBadCwd.text, inst, 'T04 非法 cwd');

    // 3. 快照不存在或目标为目录 → 404 WORKFLOW_NOT_FOUND
    const rMissing = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxBadCwd.sid, runId: 'wf_missing-404', cwd: inst.ws,
    });
    assert.equal(rMissing.status, 404, rMissing.text);
    assert.equal(rMissing.body?.ok, false);
    assert.equal(rMissing.body?.code, 'WORKFLOW_NOT_FOUND');

    const dirSnapRunId = 'wf_isdir-404';
    fs.mkdirSync(path.join(inst.projectDir, fxBadCwd.sid, 'workflows', `${dirSnapRunId}.json`), { recursive: true });
    const rIsDir = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxBadCwd.sid, runId: dirSnapRunId, cwd: inst.ws,
    });
    assert.equal(rIsDir.status, 404, rIsDir.text);
    assert.equal(rIsDir.body?.code, 'WORKFLOW_NOT_FOUND');

    // 4. 请求定位的快照路径链存在符号链接 → 400 WORKFLOW_INVALID_INPUT（区别于快照内部引用的 409）
    if (process.platform !== 'win32') {
      const fxLink = seedWorkflowFixture(inst, { status: 'stopped' });
      const realCopy = path.join(inst.tmp, 'external-snap.json');
      fs.copyFileSync(fxLink.snapPath, realCopy);
      fs.unlinkSync(fxLink.snapPath);
      fs.symlinkSync(realCopy, fxLink.snapPath);
      const rLink = await inst.api('POST', '/api/workflow-run/resume', {
        projectHash: inst.projectHash, sid: fxLink.sid, runId: fxLink.runId, cwd: inst.ws,
      });
      assert.equal(rLink.status, 400, `快照路径本身为软链应返回 400: ${rLink.text}`);
      assert.equal(rLink.body?.ok, false);
      assert.equal(rLink.body?.code, 'WORKFLOW_INVALID_INPUT');
      assertNoPathLeak(rLink.text, inst, 'T04 快照软链');
    }
  } finally {
    await inst.stop();
  }
});

test('T05 [快照内部引用失效与 409 reason 枚举·行为5] script_missing / hidden_script / script_invalid(越界与软链) / journal_missing / journal_invalid / status_unknown', async () => {
  const inst = await createIsolatedServer('t05', { noFakeCli: true });
  try {
    const assertNotResumable = async (label, fx, expectedReason) => {
      const r = await inst.api('POST', '/api/workflow-run/resume', {
        projectHash: inst.projectHash, sid: fx.sid, runId: fx.runId, cwd: inst.ws,
      });
      assert.equal(r.status, 409, `${label} 应返回 409，实际 ${r.status}: ${r.text}`);
      assert.equal(r.body?.ok, false, `${label} ok 应为 false`);
      assert.equal(r.body?.code, 'WORKFLOW_NOT_RESUMABLE', `${label} code 错误: ${r.text}`);
      assert.equal(r.body?.reason, expectedReason, `${label} reason 应为 ${expectedReason}: ${r.text}`);
      assertNoPathLeak(r.text, inst, `T05 ${label}`);
    };

    await assertNotResumable('缺失脚本', seedWorkflowFixture(inst, { status: 'stopped', writeScript: false }), 'script_missing');
    await assertNotResumable('隐藏脚本', seedWorkflowFixture(inst, { status: 'stopped', scriptRelName: '.secret.mjs' }), 'hidden_script');

    const outside = path.join(inst.ws, 'outside.mjs');
    fs.writeFileSync(outside, 'export default async () => {};\n');
    await assertNotResumable('越界脚本', seedWorkflowFixture(inst, { status: 'stopped', customScriptPath: outside }), 'script_invalid');

    await assertNotResumable('缺失日志', seedWorkflowFixture(inst, { status: 'stopped', writeJournal: false }), 'journal_missing');
    await assertNotResumable('空日志文件', seedWorkflowFixture(inst, { status: 'stopped', journalContent: '' }), 'journal_invalid');
    await assertNotResumable('未知状态', seedWorkflowFixture(inst, { status: 'alien_state' }), 'status_unknown');

    if (process.platform !== 'win32') {
      // 脚本文件为符号链接 → 409 script_invalid
      const fxScriptSym = seedWorkflowFixture(inst, { status: 'stopped' });
      const symTarget = path.join(inst.tmp, 'target-script.mjs');
      fs.writeFileSync(symTarget, 'export default async () => {};\n');
      fs.unlinkSync(fxScriptSym.scriptPath);
      fs.symlinkSync(symTarget, fxScriptSym.scriptPath);
      await assertNotResumable('脚本软链', fxScriptSym, 'script_invalid');

      // journal.jsonl 为符号链接 → 409 journal_invalid
      const fxJournalSym = seedWorkflowFixture(inst, { status: 'stopped' });
      const jTarget = path.join(inst.tmp, 'target-journal.jsonl');
      fs.writeFileSync(jTarget, '{"ok":true}\n');
      fs.unlinkSync(fxJournalSym.journalPath);
      fs.symlinkSync(jTarget, fxJournalSym.journalPath);
      await assertNotResumable('日志软链', fxJournalSym, 'journal_invalid');
    }
  } finally {
    await inst.stop();
  }
});

test('T06 [大快照 32 MiB 与损坏快照 / 64 KiB 参数超限拦截·行为6] 413 / 422 精确拒绝且服务端保持健康', async () => {
  const inst = await createIsolatedServer('t06', { noFakeCli: true });
  try {
    // 1. >32 MiB 稀疏快照文件 → 413 WORKFLOW_SNAPSHOT_TOO_LARGE
    const fxHuge = seedWorkflowFixture(inst, { status: 'stopped' });
    fs.truncateSync(fxHuge.snapPath, 32 * 1024 * 1024 + 4096);
    const rHugeGet = await inst.api('GET', wfQuery(inst, fxHuge.sid, fxHuge.runId));
    assert.equal(rHugeGet.status, 413, `GET 超 32 MiB 快照应保持 413: ${rHugeGet.text}`);
    const rHugePost = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxHuge.sid, runId: fxHuge.runId, cwd: inst.ws,
    });
    assert.equal(rHugePost.status, 413, rHugePost.text);
    assert.equal(rHugePost.body?.ok, false);
    assert.equal(rHugePost.body?.code, 'WORKFLOW_SNAPSHOT_TOO_LARGE');
    assertNoPathLeak(rHugePost.text, inst, 'T06 413');

    // 2. 空快照 / 损坏 JSON / 顶层数组 → 422 WORKFLOW_SNAPSHOT_CORRUPT
    for (const [label, raw] of [['空文件', ''], ['JSON损坏', '{"runId": broken'], ['顶层数组', '[{"a":1}]']]) {
      const fxBad = seedWorkflowFixture(inst, { status: 'stopped', rawSnapshotContent: raw });
      const rBad = await inst.api('POST', '/api/workflow-run/resume', {
        projectHash: inst.projectHash, sid: fxBad.sid, runId: fxBad.runId, cwd: inst.ws,
      });
      assert.equal(rBad.status, 422, `${label} 应返回 422: ${rBad.text}`);
      assert.equal(rBad.body?.ok, false);
      assert.equal(rBad.body?.code, 'WORKFLOW_SNAPSHOT_CORRUPT');
      assertNoPathLeak(rBad.text, inst, `T06 ${label}`);
    }

    // 3. 原保存 args 序列化超 64 KiB → 422 WORKFLOW_SNAPSHOT_CORRUPT
    const fxBigArgs = seedWorkflowFixture(inst, {
      status: 'stopped',
      args: { payload: 'x'.repeat(66_000) },
    });
    const rBigArgs = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxBigArgs.sid, runId: fxBigArgs.runId, cwd: inst.ws,
    });
    assert.equal(rBigArgs.status, 422, `args 超 64 KiB 应返回 422: ${rBigArgs.text}`);
    assert.equal(rBigArgs.body?.ok, false);
    assert.equal(rBigArgs.body?.code, 'WORKFLOW_SNAPSHOT_CORRUPT');
    assertNoPathLeak(rBigArgs.text, inst, 'T06 args 64KiB');

    // 确认服务端存活健康
    const health = await inst.api('GET', '/api/health');
    assert.equal(health.status, 200);
  } finally {
    await inst.stop();
  }
});

test('T07 [续跑并发防重与 500 内部失败收口·行为4 & 接口2.2] 同 runId 并发双发仅放行 1 次；CLI 初始化失败返回 500 WORKFLOW_RESUME_FAILED', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t07');
  try {
    // 1. 并发双发同一续跑请求 → 仅 1 次 200，另 1 次 409，假 CLI 仅收到 1 次回合
    const fxRace = seedWorkflowFixture(inst, { status: 'stopped' });
    inst.enqueueAutoTurns(fxRace.sid, [{
      steps: [
        { touchFile: 't07-race-started' },
        { waitFile: 't07-race-release', timeoutMs: 15_000 },
        { say: 'T07_RACE_DONE' },
      ],
    }]);
    const reqBody = { projectHash: inst.projectHash, sid: fxRace.sid, runId: fxRace.runId, cwd: inst.ws };
    const [r1, r2] = await Promise.all([
      inst.api('POST', '/api/workflow-run/resume', reqBody),
      inst.api('POST', '/api/workflow-run/resume', reqBody),
    ]);
    const sorted = [r1, r2].sort((a, b) => a.status - b.status);
    assert.equal(sorted[0].status, 200, `并发双发应恰有 1 个成功 200: ${JSON.stringify([r1.status, r2.status])}`);
    assert.equal(sorted[1].status, 409, `并发双发第 2 个应被 409 拒绝: ${sorted[1].text}`);
    assert.ok(['SESSION_BUSY', 'WORKFLOW_STILL_RUNNING'].includes(sorted[1].body?.code), `并发拒绝码应为 SESSION_BUSY 或 WORKFLOW_STILL_RUNNING: ${sorted[1].text}`);

    const sse = inst.openSse(sorted[0].body.pid);
    try {
      await waitFor(() => fs.existsSync(path.join(inst.ctl, 't07-race-started')), 10_000);
      inst.touchCtl('t07-race-release');
      await sse.waitEvent((e) => e && e.type === 'done', 15_000);
    } finally { sse.close(); }
    await sleep(150);
    const raceTurns = inst.readCliLogs().filter((r) => r.kind === 'turn' && r.sid === fxRace.sid);
    assert.equal(raceTurns.length, 1, `同 runId 并发触发应仅启动 1 次续跑回合，实际 ${raceTurns.length}`);

    // 2. 启动回合内部异常 → 500 WORKFLOW_RESUME_FAILED 且零路径泄露
    inst.setCliConfig({ initFail: 'simulated_cli_init_crash', keepAliveOnInitFail: true });
    const fxFail = seedWorkflowFixture(inst, { status: 'stopped' });
    const rFail = await inst.api('POST', '/api/workflow-run/resume', {
      projectHash: inst.projectHash, sid: fxFail.sid, runId: fxFail.runId, cwd: inst.ws,
    });
    assert.equal(rFail.status, 500, `CLI 初始化失败应返回 500: ${rFail.text}`);
    assert.equal(rFail.body?.ok, false);
    assert.equal(rFail.body?.code, 'WORKFLOW_RESUME_FAILED');
    assertNoPathLeak(rFail.text, inst, 'T07 500');
  } finally {
    await inst.stop();
  }
});
