#!/usr/bin/env node
// r317 白盒单元测试：覆盖纯函数层、受控指令/白名单守卫、跨平台路径校验（含 path.win32 注入）、
// 4 级可续跑分类、工作流内单停裁决、以及前端双键归位 / turnEpoch 防死锁回滚 / baseHistoryLen 同文案去重 /
// stopSingleTask 键分离与两参兜底 / resumingWorkflowRuns 联动禁用。
//
// Run: node --test tests/unit/check-r317-workflow-resume.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  WF_SAFE_ID,
  WF_RUN_ID,
  WF_AGENT_ID,
  WF_TOOL_USE_ID,
  WF_MAX_ARGS_BYTES,
  workflowSnapshotPath,
  workflowJournalPath,
  validateWorkflowScriptPath,
  isHiddenWorkflowScriptPath,
  classifyWorkflowResumability,
} from '../../server/utils/workflow-progress.js';
import {
  CONTROLLED_PROMPT_MAX_CHARS,
  sanitizeUserFollowupText,
  sanitizeWorkflowName,
  buildWorkflowResumePrompt,
  buildSubagentFollowupPrompt,
  parseControlledPrompt,
  isJsonDeepEqual,
  evaluateInternalTurnGuard,
} from '../../server/utils/controlled-prompts.js';
import {
  workflowAgentStopVerdict,
  resolveLiveTaskForStop,
  makePreToolUseHook,
  makeCanUseTool,
  buildStreamCatchupDoneEvent,
} from '../../server/routes/chat.js';
import {
  readSessionRecordedCwdAndMode,
  verifySubagentOwnership,
} from '../../server/services/session-reader.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import {
  sanitizeUserFollowupText as clientSanitizeUserFollowupText,
  subagentDraftKey,
  resolveReopenedAgentOrigKey,
  collectFollowupDeadlockRollbacks,
  agentDisplayMessages,
  FOLLOWUP_DEADLOCK_ERROR_TEXT,
} from '../../client/src/utils/agentView.js';
import {
  invalidateWorkflowSnapshotCache,
  getWorkflowSnapshot,
  resumeUnavailableText,
} from '../../client/src/utils/workflowView.js';

const HASH = '-Users-dev-repo';
const SID = 'c9d4926e-db12-4b39-ab8a-a123d972d341';
const RUN = 'wf_631a4c46-1d3';
const NONCE = '0123456789abcdef';

test('1. controlled-prompts：清洗、nonce 构造与严格解析（防人工伪造误折叠）', () => {
  // 换行归一 + NUL/双向控制字符/C0/DEL 剥离，保留 \t 与 \n，且前后端清洗严格一致
  const dirty = '  第一行\r\n\t第二行\r\u0000\u0007\u007F\u202E\u2066\u200F第三行  ';
  const cleaned = sanitizeUserFollowupText(dirty);
  assert.equal(cleaned, '第一行\n\t第二行\n第三行');
  assert.equal(clientSanitizeUserFollowupText(dirty), cleaned, '前后端清洗结果必须逐字全等');
  assert.equal(sanitizeUserFollowupText('  \r\n\t\u0000\u202E  '), '');
  // 超长不静默截断，由调用方按上限拒绝
  assert.equal(sanitizeUserFollowupText('a'.repeat(CONTROLLED_PROMPT_MAX_CHARS + 5)).length, CONTROLLED_PROMPT_MAX_CHARS + 5);

  // workflowName 清洗：去换行、右括号、控制符，截断 80，空回落 workflow
  assert.equal(sanitizeWorkflowName('deploy]\n\u0007  prod\t\u202Ev2'), 'deploy prod v2');
  assert.equal(sanitizeWorkflowName('   \n]\u0000  '), 'workflow');
  assert.equal(sanitizeWorkflowName('x'.repeat(120)).length, 80);

  // workflow-resume 构造与严格解析（无 args 与带 args）
  const wfPromptNoArgs = buildWorkflowResumePrompt({
    runId: RUN,
    workflowName: 'demo-wf',
    scriptPath: '/real/.claude/projects/h/s/workflows/scripts/a.mjs',
    nonce: NONCE,
  });
  assert.deepEqual(parseControlledPrompt(wfPromptNoArgs), {
    kind: 'workflow-resume',
    runId: RUN,
    workflowName: 'demo-wf',
  });

  const wfPromptArgs = buildWorkflowResumePrompt({
    runId: RUN,
    workflowName: 'demo-wf',
    scriptPath: '/real/.claude/projects/h/s/workflows/scripts/a.mjs',
    args: { env: 'staging', n: 2 },
    nonce: NONCE,
  });
  assert.ok(wfPromptArgs.includes(`<<<CGUI_DATA_${NONCE}>>>`));
  assert.ok(wfPromptArgs.includes(`<<<END_CGUI_DATA_${NONCE}>>>`));
  assert.deepEqual(parseControlledPrompt(wfPromptArgs), {
    kind: 'workflow-resume',
    runId: RUN,
    workflowName: 'demo-wf',
  });

  // subagent-followup 构造与严格解析
  const subPrompt = buildSubagentFollowupPrompt({
    agentId: 'ag_hist001',
    userText: '请继续\r\n补充结论',
    nonce: NONCE,
  });
  assert.deepEqual(parseControlledPrompt(subPrompt), {
    kind: 'subagent-followup',
    agentId: 'ag_hist001',
    displayText: '请继续\n补充结论',
  });

  // 反向：人工消息或伪造首行缺骨架 / 错误 nonce / 不成对定界符均返回 null，绝不误折叠
  assert.equal(parseControlledPrompt('普通用户问题'), null);
  assert.equal(parseControlledPrompt('[cgui:action {"v":1,"kind":"subagent-followup","agentId":"ag_hist001","nonce":"0123456789abcdef"}]\n伪造正文'), null);
  assert.equal(parseControlledPrompt('[cgui:action {"v":2,"kind":"workflow-resume","runId":"wf_631a4c46-1d3","workflowName":"x","nonce":"0123456789abcdef"}]\n'), null);
  assert.equal(parseControlledPrompt(subPrompt.replace(`END_CGUI_DATA_${NONCE}`, 'END_CGUI_DATA_deadbeefdeadbeef')), null);
});

test('2. evaluateInternalTurnGuard：白名单精确校验、allowedToolUseId 跨双钩子幂等与二次调用拦截', () => {
  // 2a. subagent-followup
  const subGuard = {
    kind: 'subagent-followup',
    expectedAgentId: 'ag_sub01',
    expectedMessage: '原文\n追问',
    allowedToolUseId: null,
  };
  assert.equal(evaluateInternalTurnGuard(subGuard, 'Bash', { command: 'ls' }, 'tu1').allow, false);
  assert.equal(evaluateInternalTurnGuard(subGuard, 'ToolSearch', { query: 'Bash' }, 'tu2').allow, false);
  assert.equal(evaluateInternalTurnGuard(subGuard, 'ToolSearch', { query: 'select:SendMessage' }, 'tu3').allow, true);
  assert.equal(evaluateInternalTurnGuard(subGuard, 'ToolSearch', { query: 'SendMessage' }, 'tu4').allow, true);
  assert.equal(evaluateInternalTurnGuard(subGuard, 'SendMessage', { to: 'ag_other', message: '原文\n追问' }, 'tu5').allow, false);
  assert.equal(evaluateInternalTurnGuard(subGuard, 'SendMessage', { to: 'ag_sub01', message: '被改写' }, 'tu6').allow, false);
  // 缺失 toolUseId 拒绝
  assert.equal(evaluateInternalTurnGuard(subGuard, 'SendMessage', { to: 'ag_sub01', message: '原文\n追问' }, '').allow, false);
  // 首次合法调用（PreToolUse）绑定 allowedToolUseId
  assert.equal(evaluateInternalTurnGuard(subGuard, 'SendMessage', { to: 'ag_sub01', message: '原文\n追问' }, 'tu_ok').allow, true);
  assert.equal(subGuard.allowedToolUseId, 'tu_ok');
  // 同一 toolUseId 进入第二道钩子（canUseTool）幂等放行
  assert.equal(evaluateInternalTurnGuard(subGuard, 'SendMessage', { to: 'ag_sub01', message: '原文\n追问' }, 'tu_ok').allow, true);
  // 第二次不同 toolUseId 硬拒绝
  assert.equal(evaluateInternalTurnGuard(subGuard, 'SendMessage', { to: 'ag_sub01', message: '原文\n追问' }, 'tu_second').allow, false);

  // 2b. workflow-resume（含 JSON 深等顺序无关、严禁多余 script/name、undefined args）
  const wfGuard = {
    kind: 'workflow-resume',
    expectedRunId: RUN,
    expectedScriptPath: '/real/wf.mjs',
    expectedArgs: { a: 1, b: [2, { c: true, d: 'x' }] },
    allowedToolUseId: null,
  };
  assert.equal(isJsonDeepEqual({ b: [2, { d: 'x', c: true }], a: 1 }, wfGuard.expectedArgs), true);
  assert.equal(isJsonDeepEqual([1, 2], { 0: 1, 1: 2 }), false);
  assert.equal(evaluateInternalTurnGuard(wfGuard, 'Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN, args: wfGuard.expectedArgs, script: 'evil' }, 'tuw1').allow, false);
  assert.equal(evaluateInternalTurnGuard(wfGuard, 'Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN, args: wfGuard.expectedArgs, name: 'x' }, 'tuw2').allow, false);
  assert.equal(evaluateInternalTurnGuard(wfGuard, 'Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN, args: { a: 2 } }, 'tuw3').allow, false);
  assert.equal(evaluateInternalTurnGuard(wfGuard, 'Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN, args: { b: [2, { d: 'x', c: true }], a: 1 } }, 'tuw_ok').allow, true);
  assert.equal(evaluateInternalTurnGuard(wfGuard, 'Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN, args: wfGuard.expectedArgs }, 'tuw_ok').allow, true);
  assert.equal(evaluateInternalTurnGuard(wfGuard, 'Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN, args: wfGuard.expectedArgs }, 'tuw_dup').allow, false);

  // 无 args 工作流：仅接受 args === undefined
  const wfNoArgs = { kind: 'workflow-resume', expectedRunId: RUN, expectedScriptPath: '/real/wf.mjs', expectedArgs: undefined, allowedToolUseId: null };
  assert.equal(evaluateInternalTurnGuard(wfNoArgs, 'Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN, args: {} }, 'tun1').allow, false);
  assert.equal(evaluateInternalTurnGuard(wfNoArgs, 'Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN }, 'tun2').allow, true);

  // 2c. 致命-3：深嵌套对象（6000 层）与深嵌套数组（10500 层）非递归比对零栈溢出
  let deepObjA = { leaf: 42 };
  let deepObjB = { leaf: 42 };
  let deepObjC = { leaf: 99 };
  for (let i = 0; i < 6000; i += 1) {
    deepObjA = { a: deepObjA };
    deepObjB = { a: deepObjB };
    deepObjC = { a: deepObjC };
  }
  assert.equal(isJsonDeepEqual(deepObjA, deepObjB), true, '6000 层相同嵌套对象应返回 true 且不抛 RangeError');
  assert.equal(isJsonDeepEqual(deepObjA, deepObjC), false, '6000 层不同叶值对象应返回 false 且不抛 RangeError');

  let deepArrA = [1];
  let deepArrB = [1];
  let deepArrC = [2];
  for (let i = 0; i < 10500; i += 1) {
    deepArrA = [deepArrA];
    deepArrB = [deepArrB];
    deepArrC = [deepArrC];
  }
  assert.equal(isJsonDeepEqual(deepArrA, deepArrB), true, '10500 层相同嵌套数组应返回 true 且不抛 RangeError');
  assert.equal(isJsonDeepEqual(deepArrA, deepArrC), false, '10500 层不同叶值数组应返回 false 且不抛 RangeError');

  const wfDeepGuard = {
    kind: 'workflow-resume',
    expectedRunId: RUN,
    expectedScriptPath: '/real/wf.mjs',
    expectedArgs: deepObjA,
    allowedToolUseId: null,
  };
  assert.equal(
    evaluateInternalTurnGuard(wfDeepGuard, 'Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN, args: deepObjB }, 'tuw_deep_ok').allow,
    true,
  );
  assert.equal(
    evaluateInternalTurnGuard(wfDeepGuard, 'Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN, args: deepObjC }, 'tuw_deep_bad').allow,
    false,
  );
});

test('2b. makePreToolUseHook 与 makeCanUseTool：internalGuard 遭遇异常一律 fail-closed 拒绝', async () => {
  const throwingGuard = {
    kind: 'workflow-resume',
    get expectedRunId() { throw new Error('boom-guard'); },
    expectedScriptPath: '/real/wf.mjs',
    expectedArgs: undefined,
    allowedToolUseId: null,
  };
  const slot = {
    runId: 'sdk-guard-err',
    sessionId: SID,
    guiMode: 'default',
    thirdPartyProvider: false,
    listeners: new Set(),
    earlyLines: [],
    eventLog: [],
    seq: 0,
    internalGuard: throwingGuard,
  };
  const preHook = makePreToolUseHook(slot);
  const preOut = await preHook({
    tool_name: 'Workflow',
    tool_input: { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN },
    tool_use_id: 'tu_boom_1',
  }, 'tu_boom_1');
  assert.equal(preOut?.hookSpecificOutput?.permissionDecision, 'deny', 'PreToolUse internalGuard 异常必须 fail-closed deny');

  const canUse = makeCanUseTool(slot);
  const canOut = await canUse('Workflow', { scriptPath: '/real/wf.mjs', resumeFromRunId: RUN }, { toolUseID: 'tu_boom_2' });
  assert.equal(canOut?.behavior, 'deny', 'canUseTool internalGuard 异常必须 fail-closed deny');
});

test('3. workflow-progress：validateWorkflowScriptPath（含 path.win32 注入）、workflowJournalPath 6 段与 classifyWorkflowResumability 4 级优先级', () => {
  assert.equal(WF_MAX_ARGS_BYTES, 65536);
  assert.equal(WF_AGENT_ID.test('ag_1234'), true);
  assert.equal(WF_AGENT_ID.test('ab'), false);
  assert.equal(WF_TOOL_USE_ID.test('toolu_01-abc'), true);
  assert.equal(WF_SAFE_ID.test('..'), false);
  assert.equal(WF_RUN_ID.test(RUN), true);

  // POSIX：逻辑前缀（/tmp/...）与物理前缀（/private/tmp/...）均通过并统一映射至物理规范路径
  const posixOpts = {
    projectsRoot: '/tmp/h/.claude/projects',
    projectsRealRoot: '/private/tmp/h/.claude/projects',
    pathMod: path.posix,
    platform: 'darwin',
  };
  const logicalInput = `/tmp/h/.claude/projects/${HASH}/${SID}/workflows/scripts/MyJob.mjs`;
  const resPosix = validateWorkflowScriptPath(logicalInput, HASH, SID, posixOpts);
  assert.ok(resPosix);
  assert.equal(resPosix.path, `/private/tmp/h/.claude/projects/${HASH}/${SID}/workflows/scripts/MyJob.mjs`);
  assert.equal(resPosix.segments.length, 5);

  // 拦截隐藏文件、越界、相对路径、跨会话、多层子目录、非法扩展名
  const hiddenInput = `/tmp/h/.claude/projects/${HASH}/${SID}/workflows/scripts/.hidden.mjs`;
  assert.equal(isHiddenWorkflowScriptPath(hiddenInput, HASH, SID, posixOpts), true);
  assert.equal(validateWorkflowScriptPath(hiddenInput, HASH, SID, posixOpts), null);
  assert.equal(validateWorkflowScriptPath('relative/wf.mjs', HASH, SID, posixOpts), null);
  assert.equal(validateWorkflowScriptPath(`/tmp/h/.claude/projects/${HASH}/other-sid/workflows/scripts/a.mjs`, HASH, SID, posixOpts), null);
  assert.equal(validateWorkflowScriptPath(`/tmp/h/.claude/projects/${HASH}/${SID}/workflows/scripts/sub/a.mjs`, HASH, SID, posixOpts), null);
  assert.equal(validateWorkflowScriptPath(`/tmp/h/.claude/projects/${HASH}/${SID}/workflows/scripts/../a.mjs`, HASH, SID, posixOpts), null);
  assert.equal(validateWorkflowScriptPath(`/tmp/h/.claude/projects/${HASH}/${SID}/workflows/scripts/a.sh`, HASH, SID, posixOpts), null);

  // Windows path.win32 注入：大小写不敏感前缀匹配 + 混用斜杠 + 保留文件名原始大小写
  const winOpts = {
    projectsRoot: 'C:\\Users\\Alice\\.claude\\projects',
    projectsRealRoot: 'D:\\Real\\.claude\\projects',
    pathMod: path.win32,
    platform: 'win32',
  };
  const winRaw = `c:/users/alice/.claude/projects/${HASH}/${SID}/workflows/scripts/DeployStep.ts`;
  const resWin = validateWorkflowScriptPath(winRaw, HASH, SID, winOpts);
  assert.ok(resWin);
  assert.equal(resWin.path, `D:\\Real\\.claude\\projects\\${HASH}\\${SID}\\workflows\\scripts\\DeployStep.ts`);
  assert.equal(resWin.segments.length, 5);
  assert.equal(validateWorkflowScriptPath(`c:/users/alice/.claude/projects/${HASH}/${SID}/workflows/scripts/.dot.ts`, HASH, SID, winOpts), null);
  assert.equal(isHiddenWorkflowScriptPath(`c:/users/alice/.claude/projects/${HASH}/${SID}/workflows/scripts/.dot.ts`, HASH, SID, winOpts), true);

  // workflowJournalPath 6 段路径 & workflowSnapshotPath 4 段路径
  const jp = workflowJournalPath(HASH, SID, RUN, { projectsRealRoot: '/real/projects', join: path.posix.join });
  assert.ok(jp);
  assert.equal(jp.segments.length, 6);
  assert.equal(jp.path, `/real/projects/${HASH}/${SID}/subagents/workflows/${RUN}/journal.jsonl`);
  assert.equal(workflowJournalPath('..', SID, RUN), null);
  const sp = workflowSnapshotPath(HASH, SID, RUN, { projectsRealRoot: '/real/projects', join: path.posix.join });
  assert.equal(sp.segments.length, 4);

  // classifyWorkflowResumability 4 级固定优先级
  // P1 running 压过 completed_all 与 script_missing
  assert.deepEqual(
    classifyWorkflowResumability({ status: 'completed', workflowProgress: [{ type: 'workflow_agent', state: 'done' }] }, { isActiveRun: true }),
    { resumable: false, reason: 'running' },
  );
  // P2 completed_all 压过 script_missing
  assert.deepEqual(
    classifyWorkflowResumability({
      status: 'completed',
      workflowProgress: [
        { type: 'workflow_agent', state: 'done' },
        { type: 'workflow_agent', state: 'done', cached: true },
      ],
    }),
    { resumable: false, reason: 'completed_all' },
  );
  // completed 但含 skipped 或 0 个助手 → 落入 P3
  assert.deepEqual(
    classifyWorkflowResumability({
      status: 'completed',
      scriptPath: '/x/wf.mjs',
      workflowProgress: [{ type: 'workflow_agent', state: 'error', skipped: true }],
    }),
    { resumable: true, reason: null },
  );
  assert.deepEqual(
    classifyWorkflowResumability({ status: 'completed', scriptPath: '/x/wf.mjs', workflowProgress: [] }),
    { resumable: true, reason: null },
  );
  // P3 缺失 scriptPath / hiddenScript
  assert.deepEqual(classifyWorkflowResumability({ status: 'failed' }), { resumable: false, reason: 'script_missing' });
  assert.deepEqual(classifyWorkflowResumability({ status: 'stopped', hiddenScript: true, scriptPath: '/x/a.mjs' }), { resumable: false, reason: 'hidden_script' });
  // 非活跃 running 残留态可进入 P3
  assert.deepEqual(classifyWorkflowResumability({ status: 'running', scriptPath: '/x/wf.mjs' }), { resumable: true, reason: null });
  // P4 未知状态
  assert.deepEqual(classifyWorkflowResumability({ status: 'weird_state', scriptPath: '/x/wf.mjs' }), { resumable: false, reason: 'status_unknown' });
});

test('4. chat.js 纯函数：workflowAgentStopVerdict 优先级与 cached 归一化 + resolveLiveTaskForStop', () => {
  // 跨会话归属 mismatch 最高优先级
  assert.deepEqual(workflowAgentStopVerdict({
    slotKnown: true, slotSessionId: 'sid-A', parentSessionId: 'sid-B',
    wfLive: false, entry: null, wfToolUseId: 'tu1', finishedEntry: null, hasSnapshotHistory: false,
  }), { http: 409, code: 'AGENT_OWNER_MISMATCH' });

  // cached 终态统一归一化为 done
  assert.deepEqual(workflowAgentStopVerdict({
    slotKnown: true, slotSessionId: SID, parentSessionId: SID,
    wfLive: true, entry: { wfToolUseId: 'tu1', state: 'cached', cached: true, skipped: false },
    wfToolUseId: 'tu1', finishedEntry: null, hasSnapshotHistory: false,
  }), { http: 200, stopped: false, status: 'done' });

  // skipped 终态归一化为 skipped
  assert.deepEqual(workflowAgentStopVerdict({
    slotKnown: true, slotSessionId: SID, parentSessionId: SID,
    wfLive: true, entry: { wfToolUseId: 'tu1', state: 'error', skipped: true },
    wfToolUseId: 'tu1', finishedEntry: null, hasSnapshotHistory: false,
  }), { http: 200, stopped: false, status: 'skipped' });

  // 父工作流已结束且有历史记录 → 409 AGENT_NOT_RUNNING
  assert.deepEqual(workflowAgentStopVerdict({
    slotKnown: true, slotSessionId: SID, parentSessionId: SID,
    wfLive: false, entry: null, wfToolUseId: 'tu1',
    finishedEntry: { wfToolUseId: 'tu1', status: 'done' }, hasSnapshotHistory: false,
  }), { http: 409, code: 'AGENT_NOT_RUNNING' });

  // resolveLiveTaskForStop：优先按 toolUseId，其次按合法 agentId 匹配 kind === 'subagent'（不误匹配 workflow/shell）
  const slot = {
    liveTasks: new Map([
      ['ag_sub01', { toolUseId: 'tu_reopen_send', kind: 'subagent' }],
      ['sh_0001', { toolUseId: 'tu_shell', kind: 'shell' }],
      ['twf_001', { toolUseId: 'tu_wf', kind: 'workflow' }],
    ]),
  };
  assert.deepEqual(resolveLiveTaskForStop(slot, 'tu_reopen_send', null), { taskId: 'ag_sub01', taskKind: 'subagent' });
  assert.deepEqual(resolveLiveTaskForStop(slot, 'tu_orig_agent', 'ag_sub01'), { taskId: 'ag_sub01', taskKind: 'subagent' });
  assert.deepEqual(resolveLiveTaskForStop(slot, 'tu_orig_agent', 'sh_0001'), { taskId: null, taskKind: null });
  assert.deepEqual(resolveLiveTaskForStop(slot, 'tu_orig_agent', 'twf_001'), { taskId: null, taskKind: null });
});

test('5. 前端纯函数：双键归位、turnEpoch 防死锁回滚、baseHistoryLen 同文案乐观气泡去重与缓存失效', async () => {
  assert.equal(subagentDraftKey(SID, 'ag_001'), `${SID}:ag_001`);
  assert.equal(resumeUnavailableText('journal_missing'), '执行日志缺失，无法续跑');

  // 5a. 双键归位：优先内存 activeAgents，刷新后回落 sessions.subagents 元数据
  const activeAgents = {
    tu_orig_1: { sessionId: SID, taskId: 'ag_mem01', status: 'done' },
    tu_other_sess: { sessionId: 'other-sid', taskId: 'ag_mem01', status: 'done' },
  };
  assert.equal(resolveReopenedAgentOrigKey({ activeAgents, sessions: [], sessionId: SID, taskId: 'ag_mem01' }), 'tu_orig_1');
  const sessions = [{
    sessionId: SID,
    subagents: [
      { sessionId: 'agent-ag_disk02', toolUseId: 'tu_disk_2' },
      { sessionId: 'agent-ag_wf03', toolUseId: 'tu_wf_3', workflowId: RUN }, // 工作流内子代理不参与普通子代理复开归位
    ],
  }];
  assert.equal(resolveReopenedAgentOrigKey({ activeAgents: {}, sessions, sessionId: SID, taskId: 'ag_disk02' }), 'tu_disk_2');
  assert.equal(resolveReopenedAgentOrigKey({ activeAgents: {}, sessions, sessionId: SID, taskId: 'ag_wf03' }), null);

  // 5b. turnEpoch 防死锁回滚：严格比对 turnEpoch，不误杀已唤醒（followupStarted: true）或更新回合
  const agentsForRb = {
    tu_stuck: {
      sessionId: SID,
      agentTaskId: 'ag_stuck01',
      status: 'working',
      prevStatusBeforeFollowup: 'done',
      followupPid: 'sdk-9',
      followupTurnEpoch: 2,
      followupStarted: false,
      pendingFollowup: { text: '请重试分析', sentAt: 1000, baseHistoryLen: 2 },
    },
    tu_started: {
      sessionId: SID,
      agentTaskId: 'ag_ok02',
      status: 'working',
      followupPid: 'sdk-9',
      followupTurnEpoch: 2,
      followupStarted: true,
      pendingFollowup: { text: '已唤醒', sentAt: 1000, baseHistoryLen: 2 },
    },
    tu_future_epoch: {
      sessionId: SID,
      agentTaskId: 'ag_fut03',
      status: 'working',
      followupPid: 'sdk-9',
      followupTurnEpoch: 3,
      followupStarted: false,
      pendingFollowup: { text: '下一回合', sentAt: 1000, baseHistoryLen: 2 },
    },
  };
  // 旧回合 epoch=1 结算不触发 epoch=2 回滚
  assert.equal(collectFollowupDeadlockRollbacks({ activeAgents: agentsForRb, pid: 'sdk-9', settledTurnEpoch: 1 }).length, 0);
  // epoch=2 结算仅回滚 tu_stuck，不动 tu_started 与 tu_future_epoch
  const rbs = collectFollowupDeadlockRollbacks({ activeAgents: agentsForRb, pid: 'sdk-9', settledTurnEpoch: 2 });
  assert.equal(rbs.length, 1);
  assert.equal(rbs[0].origKey, 'tu_stuck');
  assert.equal(rbs[0].draftKey, `${SID}:ag_stuck01`);
  assert.equal(rbs[0].draftText, '请重试分析');
  assert.equal(rbs[0].patch.status, 'done');
  assert.equal(rbs[0].patch.terminalAuthoritative, true);
  assert.equal(rbs[0].patch.followupError, FOLLOWUP_DEADLOCK_ERROR_TEXT);
  // 进程退出兜底（procExited: true）才同时回滚 tu_future_epoch，仍不动 tu_started；单回合 streamClosed 带精确 epoch=2 不误伤 epoch=3
  const rbsSingleTurnClose = collectFollowupDeadlockRollbacks({
    activeAgents: agentsForRb, pid: 'sdk-9', settledTurnEpoch: 2, streamClosed: true, procExited: false,
  });
  assert.deepEqual(rbsSingleTurnClose.map((r) => r.origKey), ['tu_stuck'], '单回合流关闭带精确 epoch=2 不得误回滚 epoch=3');
  const rbsProcExit = collectFollowupDeadlockRollbacks({
    activeAgents: agentsForRb, pid: 'sdk-9', settledTurnEpoch: 2, streamClosed: true, procExited: true,
  });
  assert.deepEqual(rbsProcExit.map((r) => r.origKey).sort(), ['tu_future_epoch', 'tu_stuck']);

  // 5c. baseHistoryLen 乐观追问气泡去重：旧历史含相同短语「继续」时，新追问气泡绝不被误消；
  // 只有新增历史区间 history.slice(baseHistoryLen) 落盘同文案 coordinator 气泡后才去重
  const oldHistory = [
    { uuid: 'u1', type: 'user', text: '首轮' },
    { uuid: 't1', type: 'turn', text: ['答1'], blocks: [{ type: 'text', content: '答1' }], toolCalls: [] },
    { uuid: 'u2', type: 'user', text: '继续', fromCoordinator: true },
    { uuid: 't2', type: 'turn', text: ['答2'], blocks: [{ type: 'text', content: '答2' }], toolCalls: [] },
  ];
  const msgsPending = agentDisplayMessages({
    id: 'tu_repeat',
    status: 'working',
    historyMessages: oldHistory,
    historyFinal: true,
    pendingFollowup: { text: '继续', sentAt: 2000, baseHistoryLen: 4 },
    blocks: [],
  }, { running: true });
  assert.equal(msgsPending.filter((m) => m.type === 'user' && m.text === '继续').length, 2, '新增区间未落盘前应保留乐观「继续」气泡');

  const msgsLanded = agentDisplayMessages({
    id: 'tu_repeat',
    status: 'working',
    historyMessages: [...oldHistory, { uuid: 'u3', type: 'user', text: '继续', fromCoordinator: true }],
    historyFinal: true,
    pendingFollowup: { text: '继续', sentAt: 2000, baseHistoryLen: 4 },
    blocks: [],
  }, { running: true });
  assert.equal(msgsLanded.filter((m) => m.type === 'user' && m.text === '继续').length, 2, '新增区间落盘后去重，不出现 3 条「继续」');

  // 5d. workflowView 快照缓存按 runId 精准失效
  invalidateWorkflowSnapshotCache();
  let fetchCount = 0;
  const fetcher = async () => ({ status: 'stopped', n: ++fetchCount });
  const ref = { projectHash: HASH, sid: SID, runId: RUN };
  const s1 = await getWorkflowSnapshot(ref, { fetcher, taskId: 't1' });
  const s2 = await getWorkflowSnapshot(ref, { fetcher, taskId: 't1' });
  assert.equal(fetchCount, 1);
  assert.equal(s1.n, s2.n);
  invalidateWorkflowSnapshotCache(RUN);
  const s3 = await getWorkflowSnapshot(ref, { fetcher, taskId: 't1' });
  assert.equal(fetchCount, 2);
  assert.equal(s3.n, 2);
});

test('6. sessionStore 行为：stopSingleTask 键分离与两参兜底、resumingWorkflowRuns 联动禁用与 sendSubagentFollowup 竞态守卫', async () => {
  // 在 Node 下提供最小 localStorage/window 桩加载 sessionStore
  const storage = new Map();
  const prevLs = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  try {
    const storeMod = await import('../../client/src/stores/sessionStore.js');
    const {
      useStore,
      createTurnTracker,
      recordSettledTurnEpoch,
      markTurnStreamDetached,
      getLastSettledTurnEpoch,
      hasSettledTurnEpoch,
    } = storeMod;

    // 6a. stopSingleTask 两参调用自动使用 activeRunToolUseId 与 agentTaskId，且乐观态恒改原 origKey
    useStore.getState().upsertAgent('tu_orig_sub', {
      sessionId: SID,
      status: 'working',
      activeRunToolUseId: 'tu_reopen_send',
      agentTaskId: 'ag_reopen01',
      taskId: 'ag_reopen01',
    });
    const sentBodies = [];
    globalThis.fetch = async (url, init) => {
      if (String(url) === '/api/agents/active') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ agents: [{ kind: 'chat-process', pid: 'sdk-5', sessionId: SID, stoppable: true }] }),
        };
      }
      if (String(url).includes('/stop-task')) {
        sentBodies.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, stopped: true, parentSessionId: SID, toolUseId: 'tu_reopen_send' }),
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    const stopRes = await useStore.getState().stopSingleTask(SID, 'tu_orig_sub');
    assert.equal(stopRes.stopped, true);
    assert.equal(sentBodies.length, 1);
    assert.equal(sentBodies[0].toolUseId, 'tu_reopen_send', '两参调用必须自动兜底发 activeRunToolUseId');
    assert.equal(sentBodies[0].agentId, 'ag_reopen01', '两参调用必须自动兜底发 agentTaskId');
    assert.equal(useStore.getState().activeAgents.tu_orig_sub.status, 'stopped', '乐观态与终态应落回原 origKey');
    assert.equal(useStore.getState().activeAgents.tu_reopen_send, undefined, '不得按新别名新建条目');

    // 6b. resumingWorkflowRuns 同 runId 联动禁用防并发重复提交，回合结算后自动释放
    let releaseResumeFetch;
    const resumeFetchPending = new Promise((r) => { releaseResumeFetch = r; });
    globalThis.fetch = async (url) => {
      if (String(url) === '/api/workflow-run/resume') {
        await resumeFetchPending;
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, pid: 'sdk-88', turnRunId: 'sdk-88', workflowRunId: RUN, workflowName: 'wf', sessionId: SID, turnEpoch: 1 }),
        };
      }
      return { ok: false, status: 404, body: null, json: async () => null };
    };
    const p1 = useStore.getState().resumeWorkflowRun({ projectHash: HASH, sid: SID, runId: RUN });
    assert.equal(useStore.getState().resumingWorkflowRuns[RUN], true, '续跑进行中应置联动禁用标记');
    const p2 = await useStore.getState().resumeWorkflowRun({ projectHash: HASH, sid: SID, runId: RUN });
    assert.equal(p2.ok, false, '同 runId 重复调用应被立即拦截');
    releaseResumeFetch();
    const r1 = await p1;
    assert.equal(r1.ok, true);
    useStore.getState().settleTurnEpoch('sdk-88', 1, { streamClosed: false, procExited: false });
    assert.equal(useStore.getState().resumingWorkflowRuns[RUN], undefined, '回合结算后释放续跑禁用标记');

    // 6c. sendSubagentFollowup：result 早于 HTTP 响应到达且未唤醒时当场回滚防死锁
    useStore.getState().upsertAgent('tu_fast', {
      sessionId: SID, status: 'done', agentTaskId: 'ag_fast01', historyMessages: [],
    });
    useStore.getState().setSubagentDraft(SID, 'ag_fast01', '快发测试');
    // 模拟常驻进程极快结束，result 在 HTTP 200 返回前已登记 settledTurnEpoch=2
    recordSettledTurnEpoch('sdk-fast', 2, { procExited: false });
    globalThis.fetch = async (url) => {
      if (String(url) === '/api/subagents/followup') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, pid: 'sdk-fast', turnRunId: 'sdk-fast', sessionId: SID, agentId: 'ag_fast01', toolUseId: 'tu_fast', turnEpoch: 2 }),
        };
      }
      return { ok: false, status: 404, body: null, json: async () => null };
    };
    await useStore.getState().sendSubagentFollowup({
      parentSessionId: SID, projectHash: HASH, toolUseId: 'tu_fast', agentId: 'ag_fast01', text: '快发测试',
    });
    const afterFast = useStore.getState().activeAgents.tu_fast;
    assert.equal(afterFast.status, 'done', 'result 早于 HTTP 响应到达且未唤醒时应立即回滚回原状态');
    assert.equal(afterFast.followupError, FOLLOWUP_DEADLOCK_ERROR_TEXT);
    assert.equal(useStore.getState().subagentDrafts[`${SID}:ag_fast01`], '快发测试', '防死锁回滚必须恢复保留原草稿');

    // 验证早到 SSE 已写 followupStarted: true 时，HTTP 200 不得将其覆写回 false
    useStore.getState().upsertAgent('tu_early_sse', {
      sessionId: SID, status: 'done', agentTaskId: 'ag_early01', historyMessages: [],
    });
    globalThis.fetch = async (url) => {
      if (String(url) === '/api/subagents/followup') {
        // 模拟 HTTP 响应返回前 SSE task_started 已提前到达并置 followupStarted: true
        useStore.getState().upsertAgent('tu_early_sse', { followupStarted: true, activeRunToolUseId: 'tu_send_early' });
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, pid: 'sdk-early', turnRunId: 'sdk-early', sessionId: SID, agentId: 'ag_early01', toolUseId: 'tu_early_sse', turnEpoch: 1 }),
        };
      }
      return { ok: false, status: 404, body: null, json: async () => null };
    };
    await useStore.getState().sendSubagentFollowup({
      parentSessionId: SID, projectHash: HASH, toolUseId: 'tu_early_sse', agentId: 'ag_early01', text: '早到事件',
    });
    assert.equal(useStore.getState().activeAgents.tu_early_sse.followupStarted, true, 'HTTP 响应绝不得把早到 SSE 的 followupStarted:true 覆写回 false');

    // 6d. 致命-2 + 重要-2：同一常驻保活 pid 第 1 回合 done(procExited:false) 结束后，
    // 复用该 pid 发起第 2 回合子代理追问与第 3 回合工作流续跑：不写 Infinity 毒化、不误回滚、正常挂流并消费 task_started
    const tracker = createTurnTracker();
    tracker.markTurnStreamAttached('sdk-ka');
    tracker.recordSettledTurnEpoch('sdk-ka', 1, { procExited: false });
    tracker.markTurnStreamDetached('sdk-ka', { procExited: false });
    assert.equal(tracker.getLastSettledTurnEpoch('sdk-ka'), 1, '保活单回合 done 后仅记录精确整数 1，绝不写 Infinity');
    assert.equal(tracker.hasSettledTurnEpoch('sdk-ka', 2), false, '复用第 2 回合不应被第 1 回合误判已结算');

    // 用生产 store 验证完整端到端：sdk-reuse-ka 先经历第 1 回合保活 done(procExited:false)
    useStore.getState().settleTurnEpoch('sdk-reuse-ka', 1, { streamClosed: true, procExited: false });
    markTurnStreamDetached('sdk-reuse-ka', { procExited: false });
    assert.equal(getLastSettledTurnEpoch('sdk-reuse-ka'), 1);
    assert.equal(hasSettledTurnEpoch('sdk-reuse-ka', 2), false);

    // 第 2 回合复用 sdk-reuse-ka 发起历史子代理追问，且无窗格走 consumeBackgroundTurnStream
    useStore.getState().upsertAgent('tu_ka_sub', {
      sessionId: SID, status: 'done', agentTaskId: 'ag_ka001', taskId: 'ag_ka001', historyMessages: [],
    });
    const streamCalls = [];
    const encoder = new TextEncoder();
    let releaseStream2;
    const stream2Hold = new Promise((r) => { releaseStream2 = r; });
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u === '/api/subagents/followup') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true, pid: 'sdk-reuse-ka', turnRunId: 'sdk-reuse-ka',
            sessionId: SID, agentId: 'ag_ka001', toolUseId: 'tu_ka_sub', turnEpoch: 2,
          }),
        };
      }
      if (u === '/api/chat/sdk-reuse-ka/stream') {
        streamCalls.push(u);
        const chunks = [
          encoder.encode(`data: ${JSON.stringify({
            type: 'system', subtype: 'task_started', task_id: 'ag_ka001',
            tool_use_id: 'tu_send_ka2', task_type: 'local_agent', session_id: SID,
          })}\n\n`),
          encoder.encode(`data: ${JSON.stringify({ type: 'result', turnEpoch: 2 })}\n\n`),
          encoder.encode(`data: ${JSON.stringify({ type: 'done', exitCode: 0, keepAlive: true, procExited: false, turnEpoch: 2 })}\n\n`),
        ];
        let idx = 0;
        return {
          ok: true,
          status: 200,
          body: {
            getReader() {
              return {
                async read() {
                  if (idx === 0) await stream2Hold;
                  if (idx >= chunks.length) return { value: undefined, done: true };
                  return { value: chunks[idx++], done: false };
                },
              };
            },
          },
        };
      }
      if (u === '/api/workflow-run/resume') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true, pid: 'sdk-reuse-ka', turnRunId: 'sdk-reuse-ka',
            workflowRunId: 'wf_reuse003', workflowName: 'ka-wf', sessionId: SID, turnEpoch: 3,
          }),
        };
      }
      return { ok: false, status: 404, body: null, json: async () => null };
    };
    const kaSubRes = await useStore.getState().sendSubagentFollowup({
      parentSessionId: SID, projectHash: HASH, toolUseId: 'tu_ka_sub', agentId: 'ag_ka001', text: '第2回合追问',
    });
    assert.equal(kaSubRes.ok, true);
    assert.equal(useStore.getState().activeAgents.tu_ka_sub.status, 'working', '第 2 回合复用保活进程时绝不得瞬间误判回滚');
    assert.equal(useStore.getState().activeAgents.tu_ka_sub.followupError, null);
    assert.equal(streamCalls.length, 1, '第 2 回合必须正常挂载后台 SSE 流');
    // 放行后台 SSE：先收 task_started 置 followupStarted=true，再收 result & done(procExited:false)
    releaseStream2();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(useStore.getState().activeAgents.tu_ka_sub.followupStarted, true, '后台流消费 task_started 必须置 followupStarted=true');
    assert.equal(useStore.getState().activeAgents.tu_ka_sub.activeRunToolUseId, 'tu_send_ka2');
    assert.equal(useStore.getState().activeAgents.tu_ka_sub.status, 'working', '已唤醒追问在主回合 result 后不得误回滚');
    assert.equal(getLastSettledTurnEpoch('sdk-reuse-ka'), 2, '第 2 回合保活 done 后仅记录精确整数 2');

    // 第 3 回合继续复用同一常驻 pid 发起工作流续跑：不提前释放防重禁用态
    globalThis.fetch = async (url) => {
      if (String(url) === '/api/workflow-run/resume') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true, pid: 'sdk-reuse-ka', turnRunId: 'sdk-reuse-ka',
            workflowRunId: 'wf_reuse003', workflowName: 'ka-wf', sessionId: SID, turnEpoch: 3,
          }),
        };
      }
      // 模拟流仍保持挂起，不立即结束
      return new Promise(() => {});
    };
    const kaWfRes = await useStore.getState().resumeWorkflowRun({ projectHash: HASH, sid: SID, runId: 'wf_reuse003' });
    assert.equal(kaWfRes.ok, true);
    assert.equal(useStore.getState().resumingWorkflowRuns.wf_reuse003, true, '第 3 回合复用保活进程时必须保持防重禁用态');
    useStore.getState().settleTurnEpoch('sdk-reuse-ka', 3, { streamClosed: false, procExited: false });
    assert.equal(useStore.getState().resumingWorkflowRuns.wf_reuse003, undefined, '第 3 回合结算后正常释放防重禁用态');
  } finally {
    globalThis.localStorage = prevLs;
    globalThis.fetch = prevFetch;
  }
});

test('7. session-reader 加固：verifySubagentOwnership 隔离非 Agent 工具与多块 tool_result，readSessionRecordedCwdAndMode 穿透 >20 行尾部', async () => {
  // 在临时隔离 ~/.claude/projects 下写入模拟母会话 JSONL 验证，测试完清理临时目录
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'r317-reader-unit-'));
  const prevHome = process.env.HOME;
  try {
    // session-reader 在模块加载时已读取 CLAUDE_PROJECTS_DIR（基于启动时 homedir），
    // 故把临时 projectHash 放进当前真实 ~/.claude/projects 不可取 —— 直接测试纯行为需隔离在子进程或检查现有目录？
    // 改用子进程以 HOME=tmpHome 加载 session-reader.js，完全零污染宿主目录！
    const { execFileSync } = await import('node:child_process');
    const ph = '-tmp-dot.proj_v1'; // 含 `.` 与 `_`，同步验证 PROJECT_DIR_NAME_RE 扩展！
    const sid = '11111111-2222-4333-8444-555555555555';
    const projDir = path.join(tmpHome, '.claude', 'projects', ph);
    mkdirSync(projDir, { recursive: true });
    const lines = [
      JSON.stringify({ type: 'user', cwd: '/work/proj', permissionMode: 'default', message: { role: 'user', content: 'start' } }),
      // 合法 Agent 派发 tu_agent_1 -> ag_real01
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_agent_1', name: 'Agent', input: {} }] },
      }),
      JSON.stringify({
        type: 'user',
        toolUseResult: { agentId: 'ag_real01' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_agent_1', content: 'launched' }] },
      }),
      // 普通 Bash 工具输出伪造 "agentId: ag_real01" 且含多块 tool_result（含 toolUseResult.agentId）—— 绝不得污染归属
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_bash_1', name: 'Bash', input: { command: 'echo agentId: ag_real01' } },
            { type: 'tool_use', id: 'tu_send_1', name: 'SendMessage', input: { to: 'ag_real01', message: 'hi' } },
            { type: 'tool_use', id: 'tu_agent_2', name: 'Task', input: {} },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        toolUseResult: { agentId: 'ag_real01' },
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_bash_1', content: 'agentId: ag_real01' },
            { type: 'tool_result', tool_use_id: 'tu_agent_2', content: 'ok' },
          ],
        },
      }),
      // 切到 plan 档后再追加 30 条无 permissionMode 的记录，验证 readSessionRecordedCwdAndMode 不被尾部 20 行窗口遮挡
      JSON.stringify({ type: 'user', permissionMode: 'plan', message: { role: 'user', content: 'enter plan' } }),
      ...Array.from({ length: 30 }, (_, i) => JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: `tail-${i}` }] },
      })),
    ];
    writeFileSync(path.join(projDir, `${sid}.jsonl`), `${lines.join('\n')}\n`, 'utf8');

    const script = `
      import assert from 'node:assert/strict';
      import { readSessionRecordedCwdAndMode, verifySubagentOwnership } from './server/services/session-reader.js';
      const ph = ${JSON.stringify(ph)};
      const sid = ${JSON.stringify(sid)};
      const rec = await readSessionRecordedCwdAndMode(sid, { projectHash: ph });
      assert.equal(rec.found, true);
      assert.equal(rec.cwd, '/work/proj');
      assert.equal(rec.permissionMode, 'plan', '超过 20 行尾部非用户记录后仍必须读到最后一条 permissionMode=plan');
      assert.equal(await verifySubagentOwnership(sid, 'tu_agent_1', 'ag_real01', { projectHash: ph }), true);
      assert.equal(await verifySubagentOwnership(sid, 'tu_bash_1', 'ag_real01', { projectHash: ph }), false, '非 Agent/Task 工具绝不得通过归属校验');
      assert.equal(await verifySubagentOwnership(sid, 'tu_send_1', 'ag_real01', { projectHash: ph }), false, 'SendMessage 绝不得通过归属校验');
      assert.equal(await verifySubagentOwnership(sid, 'tu_agent_2', 'ag_real01', { projectHash: ph }), false, '多块 tool_result 不得把 ag_real01 误绑给 tu_agent_2');
      assert.equal(await verifySubagentOwnership(sid, 'tu_agent_2', 'ag_other02', { projectHash: ph }), true, 'tu_agent_2 未被污染时可匹配自身未绑定的 ag_other02');
      console.log('READER_OK');
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
      encoding: 'utf8',
    });
    assert.match(out, /READER_OK/);
    // 验证静态导出的函数确实被本文件引用
    assert.equal(typeof readSessionRecordedCwdAndMode, 'function');
    assert.equal(typeof verifySubagentOwnership, 'function');
  } finally {
    if (prevHome !== undefined) process.env.HOME = prevHome;
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('8. R2 安全加固：detached(takeover) 不抹除新窗格登记/不误回滚、常驻空闲不发 procExited:true、exitedEpoch 不毒化新回合', async () => {
  // 8a. 服务端 buildStreamCatchupDoneEvent 区分常驻空闲与进程退出
  assert.deepEqual(
    buildStreamCatchupDoneEvent({ idle: true, pumpEnded: false, exitCode: null, closing: false, turnEpoch: 1 }),
    { type: 'done', exitCode: 0, keepAlive: true, procExited: false, turnEpoch: 2 },
    '回合间空闲的存活常驻进程绝不得发 procExited:true',
  );
  assert.deepEqual(
    buildStreamCatchupDoneEvent({ idle: false, pumpEnded: true, exitCode: 0, closing: false, turnEpoch: 1 }),
    { type: 'done', exitCode: 0, procExited: true, turnEpoch: 2 },
  );
  assert.deepEqual(
    buildStreamCatchupDoneEvent({ idle: true, pumpEnded: false, exitCode: null, closing: true, turnEpoch: 2 }),
    { type: 'done', exitCode: 0, procExited: true, turnEpoch: 3 },
  );

  // 8b. createTurnTracker：连接 token 隔离 + exitedTurnEpochs 仅拦截 <= exitedEpoch
  const storage = new Map();
  const prevLs = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  try {
    const storeMod = await import('../../client/src/stores/sessionStore.js');
    const {
      useStore,
      createTurnTracker,
      markTurnStreamAttached,
      isTurnStreamAttached,
      getExitedTurnEpoch,
    } = storeMod;

    const tk = createTurnTracker();
    const t1 = tk.markTurnStreamAttached('sdk-tok');
    const t2 = tk.markTurnStreamAttached('sdk-tok'); // 模拟新窗格接管换领新 token
    assert.notEqual(t1, t2);
    assert.equal(tk.markTurnStreamDetached('sdk-tok', { procExited: false, token: t1 }), false, '旧连接 token 不得抹除新窗格登记');
    assert.equal(tk.isTurnStreamAttached('sdk-tok'), true);
    assert.equal(tk.markTurnStreamDetached('sdk-tok', { procExited: true, settledTurnEpoch: 1, token: t2 }), true);
    assert.equal(tk.isTurnStreamAttached('sdk-tok'), false);
    assert.equal(tk.getExitedTurnEpoch('sdk-tok'), 1);
    assert.equal(tk.hasSettledTurnEpoch('sdk-tok', 1), true);
    assert.equal(tk.hasSettledTurnEpoch('sdk-tok', 2), false, 'epoch=1 的退出记录绝不得毒化 epoch=2');

    // 8c. 后台流 consumeBackgroundTurnStream 收到 detached(takeover) 时：
    //     不抹除新窗格登记、不写 exitedTurnEpochs、不触发死锁回滚、不释放 resumingWorkflowRuns
    useStore.getState().upsertAgent('tu_takeover', {
      sessionId: SID, status: 'done', agentTaskId: 'ag_tk01', taskId: 'ag_tk01', historyMessages: [],
    });
    const encoder = new TextEncoder();
    let releaseDetached;
    const holdDetached = new Promise((r) => { releaseDetached = r; });
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u === '/api/subagents/followup') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true, pid: 'sdk-takeover', turnRunId: 'sdk-takeover',
            sessionId: SID, agentId: 'ag_tk01', toolUseId: 'tu_takeover', turnEpoch: 2,
          }),
        };
      }
      if (u === '/api/chat/sdk-takeover/stream') {
        const chunks = [
          encoder.encode(`data: ${JSON.stringify({ type: 'detached', reason: 'takeover' })}\n\n`),
        ];
        let idx = 0;
        return {
          ok: true,
          status: 200,
          body: {
            getReader() {
              return {
                async read() {
                  if (idx === 0) await holdDetached;
                  if (idx >= chunks.length) return { value: undefined, done: true };
                  return { value: chunks[idx++], done: false };
                },
              };
            },
          },
        };
      }
      return { ok: false, status: 404, body: null, json: async () => null };
    };
    const fuRes = await useStore.getState().sendSubagentFollowup({
      parentSessionId: SID, projectHash: HASH, toolUseId: 'tu_takeover', agentId: 'ag_tk01', text: '接管测试',
    });
    assert.equal(fuRes.ok, true);
    // 同步绑定一个同 pid 的续跑标记并模拟新窗格接管（换领新 token）
    useStore.setState((s) => ({ resumingWorkflowRuns: { ...(s.resumingWorkflowRuns || {}), wf_tk001: true } }));
    const paneToken = markTurnStreamAttached('sdk-takeover');
    assert.ok(paneToken);
    // 放行旧后台流收到 detached(takeover) 并进入 finally
    releaseDetached();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(isTurnStreamAttached('sdk-takeover'), true, '旧后台流被接管退出不得抹除新窗格的 attached 登记');
    assert.equal(getExitedTurnEpoch('sdk-takeover'), null, '被接管绝不得记入 exitedTurnEpochs');
    assert.equal(useStore.getState().activeAgents.tu_takeover.status, 'working', '被接管绝不得误触发死锁回滚');
    assert.equal(useStore.getState().activeAgents.tu_takeover.followupError, null);
    assert.equal(useStore.getState().resumingWorkflowRuns.wf_tk001, true, '被接管绝不得提前释放 resumingWorkflowRuns');

    // 8d. makeCanUseTool 明确拒绝分支里 deliverLine 异常隔离，仍稳定返回 deny
    const badSlot = {
      sessionId: SID,
      internalGuard: { kind: 'workflow-resume', expectedRunId: RUN, expectedScriptPath: '/x/a.mjs', expectedArgs: undefined, allowedToolUseId: null },
      get listeners() { throw new Error('broken-listeners'); },
    };
    const canUse = makeCanUseTool(badSlot);
    const denyOut = await canUse('Bash', { command: 'whoami' }, { toolUseID: 'tu_bad_deliver' });
    assert.equal(denyOut?.behavior, 'deny', 'deliverLine 异常绝不得阻止明确拒绝返回 deny');
  } finally {
    globalThis.localStorage = prevLs;
    globalThis.fetch = prevFetch;
  }
});

test('9. R2 安全加固：strictProjectHash 阻断跨项目回退、rejectSymlink 逐段拦截软链、权威 toolUseResult.agentId 不被正文污染', async () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'r317-r2-reader-'));
  try {
    const { execFileSync } = await import('node:child_process');
    const phA = '-tmp-proj-alpha';
    const phB = '-tmp-proj-beta';
    const phLink = '-tmp-proj-symlink';
    const sid = '22222222-3333-4444-8555-666666666666';
    const sidLink = '33333333-4444-4555-8666-777777777777';
    const projectsDir = path.join(tmpHome, '.claude', 'projects');
    const dirA = path.join(projectsDir, phA);
    const dirB = path.join(projectsDir, phB);
    const outsideDir = path.join(tmpHome, 'outside');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // dirA 故意不放 sid.jsonl，只放在 dirB（测试 strictProjectHash: true 禁止回退到 dirB）
    // 同时 dirB 的单块 tool_result 带权威 toolUseResult.agentId = ag_auth01，但自由正文提及另一个 agentId: ag_other99
    const dirBLines = [
      JSON.stringify({ type: 'user', cwd: '/work/beta', permissionMode: 'default', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_auth_1', name: 'Agent', input: {} }] },
      }),
      JSON.stringify({
        type: 'user',
        toolUseResult: { agentId: 'ag_auth01' },
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_auth_1', content: 'done; note previous agentId: ag_other99 was unrelated' }],
        },
      }),
    ];
    writeFileSync(path.join(dirB, `${sid}.jsonl`), `${dirBLines.join('\n')}\n`, 'utf8');

    // 软链场景：项目目录软链 + 会话文件软链
    const secretFile = path.join(outsideDir, 'secret.jsonl');
    writeFileSync(secretFile, `${JSON.stringify({ type: 'user', cwd: '/outside', permissionMode: 'default', message: { role: 'user', content: 'secret' } })}\n`, 'utf8');
    symlinkSync(outsideDir, path.join(projectsDir, phLink));
    symlinkSync(secretFile, path.join(dirA, `${sidLink}.jsonl`));

    const script = `
      import assert from 'node:assert/strict';
      import { findSessionFile, readSessionRecordedCwdAndMode, verifySubagentOwnership } from './server/services/session-reader.js';
      const phA = ${JSON.stringify(phA)};
      const phB = ${JSON.stringify(phB)};
      const phLink = ${JSON.stringify(phLink)};
      const sid = ${JSON.stringify(sid)};
      const sidLink = ${JSON.stringify(sidLink)};

      // 1) strictProjectHash: true 绝不从 phA 回退扫描到 phB
      assert.equal(await findSessionFile(sid, { projectHash: phA, strictProjectHash: true, rejectSymlink: true }), null);
      assert.equal((await readSessionRecordedCwdAndMode(sid, { projectHash: phA, strictProjectHash: true, rejectSymlink: true })).found, false);
      assert.equal(await verifySubagentOwnership(sid, 'tu_auth_1', 'ag_auth01', { projectHash: phA, strictProjectHash: true, rejectSymlink: true }), false);

      // 2) rejectSymlink: true 拒绝项目目录软链与会话文件软链（含省略 projectHash 时）
      assert.equal(await findSessionFile(sidLink, { projectHash: phA, strictProjectHash: true, rejectSymlink: true }), null);
      assert.equal(await findSessionFile(sidLink, { rejectSymlink: true }), null);
      assert.equal(await findSessionFile(sid, { projectHash: phLink, strictProjectHash: true, rejectSymlink: true }), null);

      // 3) 权威 toolUseResult.agentId = ag_auth01 生效，正文提及的 ag_other99 绝不污染绑定
      assert.equal(await verifySubagentOwnership(sid, 'tu_auth_1', 'ag_auth01', { projectHash: phB, strictProjectHash: true, rejectSymlink: true }), true);
      assert.equal(await verifySubagentOwnership(sid, 'tu_auth_1', 'ag_other99', { projectHash: phB, strictProjectHash: true, rejectSymlink: true }), false);
      console.log('R2_READER_OK');
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
      encoding: 'utf8',
    });
    assert.match(out, /R2_READER_OK/);
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('10. R2 安全加固：POST /api/workflow-run/resume 拒绝非 UUID 形状的 sid（返回 400 WORKFLOW_INVALID_INPUT）', async () => {
  const { default: agentsRouter } = await import('../../server/routes/agents.js');
  const layer = agentsRouter.stack.find((l) => l.route?.path === '/workflow-run/resume' && l.route.methods?.post);
  assert.ok(layer, '应已注册 POST /workflow-run/resume 路由');
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  let statusCode = 200;
  let body = null;
  const req = { body: { projectHash: HASH, sid: 'not-a-valid-uuid-sid', runId: RUN } };
  const res = {
    status(c) { statusCode = c; return this; },
    json(b) { body = b; return this; },
  };
  await handler(req, res);
  assert.equal(statusCode, 400);
  assert.equal(body?.ok, false);
  assert.equal(body?.code, 'WORKFLOW_INVALID_INPUT');
});

test('11. R3 安全加固：/workflow-run/resume 与 /subagents/followup 拒绝含 .. 段的路径并将普通文件 cwd 的 400 精确返回（不折叠 500）', async () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'r317-r3-cwd-'));
  try {
    const { execFileSync } = await import('node:child_process');
    const ph = '-tmp-r3-proj';
    const sid = '44444444-5555-4666-8777-888888888888';
    const runId = 'wf_r3cwd-001';
    const projDir = path.join(tmpHome, '.claude', 'projects', ph);
    const wfDir = path.join(projDir, sid, 'workflows');
    const scriptsDir = path.join(wfDir, 'scripts');
    const journalDir = path.join(projDir, sid, 'subagents', 'workflows', runId);
    const subDir = path.join(projDir, sid, 'subagents');
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(journalDir, { recursive: true });
    mkdirSync(subDir, { recursive: true });

    const normalFile = path.join(tmpHome, 'not-a-dir.txt');
    writeFileSync(normalFile, 'hello', 'utf8');
    const subLinkTarget = path.join(tmpHome, 'sub');
    mkdirSync(subLinkTarget, { recursive: true });
    // 故意保留字面 `..` 段（不用 path.join，后者会提前词法消解）
    const dotdotCwd = `${subLinkTarget}${path.sep}..`;

    const scriptFile = path.join(scriptsDir, 'job.mjs');
    writeFileSync(scriptFile, 'export default () => {};\n', 'utf8');
    writeFileSync(path.join(journalDir, 'journal.jsonl'), '{"ok":true}\n', 'utf8');
    writeFileSync(path.join(wfDir, `${runId}.json`), JSON.stringify({
      runId,
      workflowName: 'r3-wf',
      status: 'stopped',
      scriptPath: scriptFile,
      workflowProgress: [{ type: 'workflow_agent', index: 0, label: 'A', agentId: 'ag_wf01', state: 'error' }],
    }), 'utf8');

    const sessionLines = [
      JSON.stringify({ type: 'user', cwd: tmpHome, permissionMode: 'default', message: { role: 'user', content: 'init' } }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_r3_sub', name: 'Agent', input: {} }] },
      }),
      JSON.stringify({
        type: 'user',
        toolUseResult: { agentId: 'ag_r3sub01' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_r3_sub', content: 'done' }] },
      }),
    ];
    writeFileSync(path.join(projDir, `${sid}.jsonl`), `${sessionLines.join('\n')}\n`, 'utf8');
    writeFileSync(path.join(subDir, 'agent-ag_r3sub01.jsonl'), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`, 'utf8');

    const script = `
      import assert from 'node:assert/strict';
      import agentsRouter from './server/routes/agents.js';
      import chatRouter from './server/routes/chat.js';

      const invokePost = async (router, routePath, body) => {
        const layer = router.stack.find((l) => l.route?.path === routePath && l.route.methods?.post);
        assert.ok(layer, 'missing route ' + routePath);
        const handler = layer.route.stack[layer.route.stack.length - 1].handle;
        let status = 200;
        let jsonBody = null;
        const res = { status(c) { status = c; return this; }, json(b) { jsonBody = b; return this; } };
        await handler({ body }, res);
        return { status, body: jsonBody };
      };

      const ph = ${JSON.stringify(ph)};
      const sid = ${JSON.stringify(sid)};
      const runId = ${JSON.stringify(runId)};
      const dotdotCwd = ${JSON.stringify(dotdotCwd)};
      const normalFile = ${JSON.stringify(normalFile)};

      // 1) 含 .. 段的 cwd 被 requireCanonical:true 拦截为 400
      const wfDot = await invokePost(agentsRouter, '/workflow-run/resume', { projectHash: ph, sid, runId, cwd: dotdotCwd });
      assert.equal(wfDot.status, 400);
      assert.equal(wfDot.body?.code, 'WORKFLOW_INVALID_INPUT');

      const subDot = await invokePost(chatRouter, '/subagents/followup', {
        parentSessionId: sid, projectHash: ph, toolUseId: 'tu_r3_sub', agentId: 'ag_r3sub01', text: '追问', cwd: dotdotCwd,
      });
      assert.equal(subDot.status, 400);
      assert.equal(subDot.body?.code, 'SUBAGENT_INVALID_INPUT');

      // 2) 普通文件（非目录）作为 cwd 触发 startInternalTurn 400 时，精确映射 400 而非 500
      const wfFile = await invokePost(agentsRouter, '/workflow-run/resume', { projectHash: ph, sid, runId, cwd: normalFile });
      assert.equal(wfFile.status, 400, '普通文件 cwd 必须返回 400 而非 500: ' + JSON.stringify(wfFile));
      assert.equal(wfFile.body?.code, 'WORKFLOW_INVALID_INPUT');

      const subFile = await invokePost(chatRouter, '/subagents/followup', {
        parentSessionId: sid, projectHash: ph, toolUseId: 'tu_r3_sub', agentId: 'ag_r3sub01', text: '追问', cwd: normalFile,
      });
      assert.equal(subFile.status, 400, '普通文件 cwd 必须返回 400 而非 500: ' + JSON.stringify(subFile));
      assert.equal(subFile.body?.code, 'SUBAGENT_INVALID_INPUT');
      console.log('R3_CWD_OK');
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
      encoding: 'utf8',
    });
    assert.match(out, /R3_CWD_OK/);
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('12. R3 修复：consumeBackgroundTurnStream 同源消费并转发 task_notification / workflow_progress / subagent_usage', async () => {
  const storage = new Map();
  const dispatched = [];
  const prevLs = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const prevCustomEvent = globalThis.CustomEvent;
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  globalThis.CustomEvent = class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  globalThis.window = {
    dispatchEvent(ev) {
      // 模拟无窗格 claim cgui:attach-turn-stream，其余全部记录
      dispatched.push({ type: ev.type, detail: ev.detail });
      return true;
    },
  };
  try {
    const { useStore } = await import('../../client/src/stores/sessionStore.js');
    const encoder = new TextEncoder();
    const frames = [
      { type: 'system', subtype: 'task_started', task_id: 'twf_bg_1', tool_use_id: 'tu_wf_bg_1', task_type: 'local_workflow', workflow_name: 'bg-wf', session_id: SID },
      {
        type: 'system',
        subtype: 'task_progress',
        task_id: 'twf_bg_1',
        tool_use_id: 'tu_wf_bg_1',
        summary: '正在跑阶段 2',
        workflow_progress: [{ type: 'workflow_phase', index: 0, title: 'P1' }],
        session_id: SID,
      },
      { type: 'system', subtype: 'task_notification', task_id: 'twf_bg_1', tool_use_id: 'tu_wf_bg_1', status: 'completed', session_id: SID },
      { type: 'system', subtype: 'task_updated', task_id: 'tag_killed_1', tool_use_id: 'tu_killed_1', patch: { status: 'killed' }, session_id: SID },
      { type: 'subagent_usage', tool_use_id: 'tu_wf_bg_1', subagentUsage: { toolUseId: 'tu_wf_bg_1', totalUsd: 0.12 }, session_id: SID },
      { type: 'result', turnEpoch: 1 },
      { type: 'done', exitCode: 0, keepAlive: true, procExited: false, turnEpoch: 1 },
    ];
    const encoded = frames.map((f) => encoder.encode(`data: ${JSON.stringify(f)}\n\n`));
    globalThis.fetch = async (url) => {
      if (String(url) === '/api/chat/sdk-bg-relay/stream') {
        let i = 0;
        return {
          ok: true,
          status: 200,
          body: {
            getReader() {
              return {
                async read() {
                  if (i >= encoded.length) return { value: undefined, done: true };
                  return { value: encoded[i++], done: false };
                },
              };
            },
          },
        };
      }
      return { ok: false, status: 404, body: null, json: async () => null };
    };

    const attached = useStore.getState().ensureTurnStreamAttached(SID, 'sdk-bg-relay', 1);
    assert.equal(attached, true);
    await new Promise((r) => setTimeout(r, 40));

    // 1) local_workflow 启动补建最小工作流条目并更新描述
    const wfEntry = useStore.getState().activeAgents.tu_wf_bg_1;
    assert.ok(wfEntry && wfEntry.workflow === true);
    assert.equal(wfEntry.description, '正在跑阶段 2');

    // 2) 三类原本走 WS 兜底的关键事件均按 100% 对齐字段转发
    const wfProgEv = dispatched.find((e) => e.type === 'cgui:workflow-progress-bg');
    assert.ok(wfProgEv, '应转发 cgui:workflow-progress-bg');
    assert.equal(wfProgEv.detail.tool_use_id, 'tu_wf_bg_1');
    assert.equal(wfProgEv.detail.task_id, 'twf_bg_1');
    assert.equal(wfProgEv.detail.sessionId, SID);
    assert.deepEqual(wfProgEv.detail.workflow_progress, [{ type: 'workflow_phase', index: 0, title: 'P1' }]);

    const notifEv = dispatched.find((e) => e.type === 'cgui:task-notification-bg' && e.detail.tool_use_id === 'tu_wf_bg_1');
    assert.ok(notifEv, '应转发 cgui:task-notification-bg');
    assert.equal(notifEv.detail.tool_use_id, 'tu_wf_bg_1');
    assert.equal(notifEv.detail.task_id, 'twf_bg_1');
    assert.equal(notifEv.detail.status, 'completed');
    assert.equal(notifEv.detail.sessionId, SID);

    const killedEv = dispatched.find((e) => e.type === 'cgui:task-notification-bg' && e.detail.tool_use_id === 'tu_killed_1');
    assert.ok(killedEv, '应转发 task_updated(killed) 的 cgui:task-notification-bg');
    assert.equal(killedEv.detail.task_id, 'tag_killed_1');
    assert.equal(killedEv.detail.status, 'stopped', 'killed 状态必须映射为 stopped，防误标权威 done');
    assert.equal(killedEv.detail.sessionId, SID);

    const usageEv = dispatched.find((e) => e.type === 'cgui:subagent-usage-bg');
    assert.ok(usageEv, '应转发 cgui:subagent-usage-bg');
    assert.equal(usageEv.detail.tool_use_id, 'tu_wf_bg_1');
    assert.equal(usageEv.detail.sessionId, SID);
    assert.deepEqual(usageEv.detail.subagentUsage, { toolUseId: 'tu_wf_bg_1', totalUsd: 0.12 });
  } finally {
    globalThis.localStorage = prevLs;
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevCustomEvent === undefined) delete globalThis.CustomEvent;
    else globalThis.CustomEvent = prevCustomEvent;
  }
});
