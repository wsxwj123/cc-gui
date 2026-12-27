// r316-automode-denial-card 黑盒验收测试 · 组 3：无结论/子代理边界、并发锁与清场竞态、熔断 SSE 帧序、无人值守与回归兼容
// 覆盖接口文档行为清单 13–18 及错误契约（409 DENIAL_RESOLVING / 200 alreadyResolved / 409 INVALID_CONTINUATION_TICKET）
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer as _createIsolatedServer,
  encodeProjectDir,
  sleep,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

const createIsolatedServer = (tag, opts = {}) => _createIsolatedServer(tag, { portRange: [6730, 6739], ...opts });

test('T13 [行为13·分类器无结论与子代理拦截边界] 无结论三态与子代理显式拦截均不弹主会话操作卡、不写规则（附主代理阳性对照）', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t13');
  const ws = await inst.openWs();
  try {
    const settingsBefore = inst.readSettingsRaw();

    // 1) 三种分类器无结论（服务异常/超时）形态
    const unavailCases = [
      { label: 'Classifier unavailable', decisionReason: 'Classifier unavailable', message: 'auto mode classifier could not run' },
      { label: 'Auto mode could not evaluate', decisionReason: 'Auto mode could not evaluate this action (timeout)', message: 'auto mode classifier gave no verdict' },
      { label: 'temporarily unavailable', decisionReason: 'Upstream error', message: 'Classifier is temporarily unavailable (503), so auto mode cannot determine safety.' },
    ];
    for (let i = 0; i < unavailCases.length; i += 1) {
      const uc = unavailCases[i];
      const sid = crypto.randomUUID();
      const tid = `toolu_t13_u${i}_${uniq()}`;
      inst.writeScript(`t13-u${i}`, [
        {
          autoTool: {
            id: tid,
            name: 'Bash',
            input: { command: `echo r316-unavail-${i}` },
            classifierVerdict: 'unavailable',
            decisionReason: uc.decisionReason,
            message: uc.message,
          },
        },
        { say: `Unavailable ${i}` },
      ]);
      const c = await inst.api('POST', '/api/chat', { sessionId: sid, cwd: inst.ws, prompt: `T13U${i} R316_SCRIPT:t13-u${i}`, permissionMode: 'auto' });
      assert.equal(c.status, 200, c.text);
      const sse = inst.openSse(c.body.pid);
      await sse.waitEvent((e) => e && e.type === 'done', 10_000);
      sse.close();

      await sleep(250);
      const pend = (await inst.getPendingPermissions()).filter((p) => p.sessionId === sid);
      assert.equal(pend.length, 0, `${uc.label}: 分类器无结论不得弹出事后操作卡: ${JSON.stringify(pend)}`);
    }

    // 2) 子代理产生的显式拦截 → 不弹主会话自动续跑操作卡
    const sidSub = crypto.randomUUID();
    const idSub = `toolu_t13_sub_${uniq()}`;
    inst.writeScript('t13-sub', [
      {
        autoTool: {
          id: idSub,
          name: 'Bash',
          input: { command: 'echo r316-subagent-cmd' },
          parentToolUseId: 'toolu_parent_task_1',
          agentId: 'subagent-worker-1',
          skipHooks: true,
          classifierVerdict: 'deny',
          decisionReason: 'Subagent command blocked by classifier',
        },
      },
      { say: 'Subagent finished.' },
    ]);
    const cSub = await inst.api('POST', '/api/chat', { sessionId: sidSub, cwd: inst.ws, prompt: 'T13SUB R316_SCRIPT:t13-sub', permissionMode: 'auto' });
    assert.equal(cSub.status, 200, cSub.text);
    const sseSub = inst.openSse(cSub.body.pid);
    await sseSub.waitEvent((e) => e && e.type === 'done', 10_000);
    sseSub.close();

    await sleep(250);
    const pendSub = (await inst.getPendingPermissions()).filter((p) => p.sessionId === sidSub);
    assert.equal(pendSub.length, 0, `子代理显式拦截不得弹出主会话事后操作卡: ${JSON.stringify(pendSub)}`);
    assert.deepEqual(inst.readSettingsRaw(), settingsBefore, '无结论与子代理拦截绝不得修改 settings.json');

    // 3) 阳性对照：同一服务下主代理显式拦截必须正常弹出事后操作卡（杜绝“功能未实现导致上面误绿”）
    const sidPos = crypto.randomUUID();
    const idPos = `toolu_t13_pos_${uniq()}`;
    inst.writeScript('t13-pos', [
      { autoTool: { id: idPos, name: 'Bash', input: { command: 'echo r316-pos-main' }, classifierVerdict: 'deny', decisionReason: 'Main agent explicit deny' } },
      { say: 'Main blocked.' },
    ]);
    const cPos = await inst.api('POST', '/api/chat', { sessionId: sidPos, cwd: inst.ws, prompt: 'T13POS R316_SCRIPT:t13-pos', permissionMode: 'auto' });
    assert.equal(cPos.status, 200, cPos.text);
    const ssePos = inst.openSse(cPos.body.pid);
    await ssePos.waitEvent((e) => e && e.type === 'done', 10_000);
    ssePos.close();
    const mPos = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idPos, 10_000);
    assert.ok(mPos, '阳性对照: 主代理常规显式拦截应弹出 kind="auto_denial" 事后操作卡');
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T14 [行为14·并发锁 409 DENIAL_RESOLVING、幂等 200 与热更新窗口内并发清场] 同卡/双卡并发不双写不双续跑，窗口内清场中止令牌签发', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t14');
  const ws = await inst.openWs();
  try {
    // 场景 A：同卡与同会话双卡并发提交 → 仅首请求进入处理，其余返 409 DENIAL_RESOLVING；完成后重发返幂等 200
    const sidA = crypto.randomUUID();
    const idA1 = `toolu_t14a_1_${uniq()}`;
    const idA2 = `toolu_t14a_2_${uniq()}`;
    inst.writeScript('t14a', [
      {
        autoParallel: [
          { id: idA1, name: 'Bash', input: { command: 'echo r316-conc-1' }, classifierVerdict: 'deny', decisionReason: 'conc 1' },
          { id: idA2, name: 'Bash', input: { command: 'echo r316-conc-2' }, classifierVerdict: 'deny', decisionReason: 'conc 2' },
        ],
      },
      { say: 'Two parallel denials.' },
    ]);

    const cA = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T14A R316_SCRIPT:t14a', permissionMode: 'auto' });
    assert.equal(cA.status, 200, cA.text);
    const sseA = inst.openSse(cA.body.pid);
    await sseA.waitEvent((e) => e && e.type === 'done', 10_000);
    sseA.close();

    const mA1 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idA1, 10_000);
    const mA2 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idA2, 10_000);
    assert.ok(mA1 && mA2, '前置: 应存在同会话 2 张并行事后操作卡');

    // 卡住 apply_flag_settings 制造确定性异步处理窗口
    const arrivedA = 't14a-flag-arrived';
    const releaseA = 't14a-flag-release';
    inst.setFlagSettingsRuleBySid(sidA, { touchOnArrive: arrivedA, waitFile: releaseA });

    const req1P = inst.respondPermission(mA1.request.id, { decision: 'allow', always: true, userConfirmed: true }, { nonce: mA1.request.nonce });
    const hitWindow = await waitFor(() => inst.hasCtl(arrivedA), 10_000, 30);
    assert.ok(hitWindow, '首个始终放行请求应已进入异步热更新处理窗口');

    // 在窗口内并发对同卡 D1 与同会话另一张卡 D2 提交放行 → 均应返回 409 DENIAL_RESOLVING
    const [req2, req3] = await Promise.all([
      inst.respondPermission(mA1.request.id, { decision: 'allow', always: true, userConfirmed: true }, { nonce: mA1.request.nonce }),
      inst.respondPermission(mA2.request.id, { decision: 'allow', userConfirmed: true }, { nonce: mA2.request.nonce }),
    ]);
    assert.equal(req2.status, 409, `同卡并发重入应返 409: ${req2.status} ${req2.text}`);
    assert.equal(req2.body?.ok, false);
    assert.equal(req2.body?.code, 'DENIAL_RESOLVING');

    assert.equal(req3.status, 409, `同会话另一张卡并发放行应返 409: ${req3.status} ${req3.text}`);
    assert.equal(req3.body?.ok, false);
    assert.equal(req3.body?.code, 'DENIAL_RESOLVING');

    // 释放窗口 → 首请求成功结算，D2 被 superseded，settings.json 无重复写
    inst.touchCtl(releaseA);
    const req1 = await req1P;
    assert.equal(req1.status, 200, req1.text);
    assert.equal(req1.body?.ok, true);
    assert.equal(req1.body?.autoContinue, true);
    const supA2 = await ws.waitMsg((m) => m && m.type === 'permission:resolved' && m.id === mA2.request.id, 6_000);
    assert.equal(supA2?.decision, 'superseded');

    const allowAfterA = inst.readSettingsJson()?.permissions?.allow || [];
    assert.equal(new Set(allowAfterA).size, allowAfterA.length, `并发提交不得双写重复规则: ${JSON.stringify(allowAfterA)}`);

    // 已结算卡片再提交 → 幂等返回 200 { ok: true, alreadyResolved: true, autoContinue: false }
    const repeatDone = await inst.respondPermission(mA1.request.id, { decision: 'allow', userConfirmed: true }, { nonce: mA1.request.nonce });
    assert.equal(repeatDone.status, 200, repeatDone.text);
    assert.equal(repeatDone.body?.ok, true);
    assert.equal(repeatDone.body?.alreadyResolved, true);
    assert.equal(repeatDone.body?.autoContinue, false);

    // 场景 B：异步写盘/热更新窗口内并发切出 auto 档清场 → 中止后续令牌与票据签发并返回 alreadyResolved: true, autoContinue: false
    const sidB = crypto.randomUUID();
    const idB = `toolu_t14b_${uniq()}`;
    inst.writeScript('t14b', [
      { autoTool: { id: idB, name: 'Bash', input: { command: 'echo r316-window-clear' }, classifierVerdict: 'deny', decisionReason: 'window clear test' } },
      { say: 'Blocked B.' },
    ]);
    const cB = await inst.api('POST', '/api/chat', { sessionId: sidB, cwd: inst.ws, prompt: 'T14B R316_SCRIPT:t14b', permissionMode: 'auto' });
    assert.equal(cB.status, 200, cB.text);
    const sseB = inst.openSse(cB.body.pid);
    await sseB.waitEvent((e) => e && e.type === 'done', 10_000);
    sseB.close();

    const mB = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idB, 10_000);
    assert.ok(mB, '场景 B 应弹出事后拦截卡');

    const arrivedB = 't14b-flag-arrived';
    const releaseB = 't14b-flag-release';
    inst.setFlagSettingsRuleBySid(sidB, { touchOnArrive: arrivedB, waitFile: releaseB });

    const reqBP = inst.respondPermission(mB.request.id, { decision: 'allow', always: true, userConfirmed: true }, { nonce: mB.request.nonce });
    assert.ok(await waitFor(() => inst.hasCtl(arrivedB), 10_000, 30), '场景 B 应进入热更新窗口');

    // 在窗口内并发切出 auto 档触发清场
    const swOut = await inst.api('POST', '/api/chat/permission-mode', { sessionId: sidB, mode: 'default' });
    assert.equal(swOut.status, 200, swOut.text);

    // 释放热更新窗口 → 必须中止续跑与票据签发
    inst.touchCtl(releaseB);
    const reqB = await reqBP;
    assert.equal(reqB.status, 200, reqB.text);
    assert.equal(reqB.body?.ok, true);
    assert.equal(reqB.body?.alreadyResolved, true, `窗口内清场后应返回 alreadyResolved: true: ${reqB.text}`);
    assert.equal(reqB.body?.autoContinue, false, `窗口内清场后绝不得触发续跑: ${reqB.text}`);
    assert.equal(reqB.body?.continuation, undefined, `窗口内清场后不得签发 continuation 票据: ${reqB.text}`);
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T15 [行为15·防死循环熔断与 SSE 精确帧序] 同指纹再拦与连续 3 次续跑后第 4 次再拦均熔断推 result→auto_denial_circuit_open→done，常规消息清零', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t15');
  const ws = await inst.openWs();
  try {
    // 子场景 A：续跑回合中同一工具调用再次被显式拦截 → reason: 'same_fingerprint'
    const sidA = crypto.randomUUID();
    const idA1 = `toolu_t15a_1_${uniq()}`;
    const idA2 = `toolu_t15a_2_${uniq()}`;
    inst.writeScript('t15a', [
      { autoTool: { id: idA1, name: 'Bash', input: { command: 'echo r316-same-loop' }, classifierVerdict: 'deny', decisionReason: 'blocked 1st time' } },
      { say: 'Blocked 1st.' },
    ]);
    inst.setContinuationScripts(sidA, [
      [
        // skipHooks 模拟即使续跑后该完全相同调用仍然被分类器拦截
        { autoTool: { id: idA2, name: 'Bash', input: { command: 'echo r316-same-loop' }, skipHooks: true, classifierVerdict: 'deny', decisionReason: 'still blocked same fingerprint' } },
        { say: 'Blocked again.' },
      ],
    ]);

    const cA = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T15A R316_SCRIPT:t15a', permissionMode: 'auto' });
    assert.equal(cA.status, 200, cA.text);
    const sseA1 = inst.openSse(cA.body.pid);
    await sseA1.waitEvent((e) => e && e.type === 'done', 10_000);
    sseA1.close();

    const mA1 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idA1, 10_000);
    assert.ok(mA1, '场景 A 首次拦截应弹出事后卡');
    const aA1 = await inst.respondPermission(mA1.request.id, { decision: 'allow', userConfirmed: true }, { nonce: mA1.request.nonce });
    assert.equal(aA1.status, 200, aA1.text);

    const contA = await inst.api('POST', '/api/chat', {
      sessionId: sidA,
      cwd: inst.ws,
      permissionMode: 'auto',
      prompt: '',
      autoContinueDenialId: aA1.body.continuation.denialId,
    });
    assert.equal(contA.status, 200, contA.text);
    const sseA2 = inst.openSse(contA.body.pid);
    await sseA2.waitEvent((e) => e && e.type === 'done', 15_000);
    sseA2.close();

    const idxResA = sseA2.events.findIndex((e) => e && e.type === 'result');
    const idxCirA = sseA2.events.findIndex((e) => e && e.type === 'system' && e.subtype === 'auto_denial_circuit_open');
    const idxDoneA = sseA2.events.findIndex((e) => e && e.type === 'done');
    assert.ok(idxResA >= 0 && idxCirA > idxResA && idxDoneA > idxCirA, `同指纹熔断 SSE 顺序必须严格为 result → auto_denial_circuit_open → done，实际索引: result=${idxResA}, circuit=${idxCirA}, done=${idxDoneA}, 事件: ${JSON.stringify(sseA2.events.map((e) => `${e.type}/${e.subtype || ''}`))}`);
    const cirA = sseA2.events[idxCirA];
    assert.equal(cirA.reason, 'same_fingerprint');
    assert.equal(cirA.tool_name, 'Bash');
    assert.equal(cirA.tool_use_id, idA2);
    assert.equal(cirA.session_id, sidA);
    assert.ok(typeof cirA.message === 'string' && cirA.message.length > 0);
    assert.ok(typeof cirA.uuid === 'string' && cirA.uuid.length > 0);
    assert.equal((await inst.getPendingPermissions()).filter((p) => p.sessionId === sidA).length, 0, '触发熔断后不得再弹出新的事后操作卡');

    // 子场景 B：连续自动续跑 3 次后第 4 次再拦 → reason: 'max_chain_depth'；用户手动发常规消息后计数清零恢复弹卡
    const sidB = crypto.randomUUID();
    const ids = [1, 2, 3, 4, 5].map((n) => `toolu_t15b_${n}_${uniq()}`);
    inst.writeScript('t15b-1', [
      { autoTool: { id: ids[0], name: 'Bash', input: { command: 'echo r316-chain-1' }, classifierVerdict: 'deny', decisionReason: 'chain 1' } },
      { say: 'Chain 1 blocked.' },
    ]);
    inst.setContinuationScripts(sidB, [
      // 续跑 1：执行 cmd1，随后 cmd2 被拦
      [
        { autoTool: { id: `toolu_t15b_1r_${uniq()}`, name: 'Bash', input: { command: 'echo r316-chain-1' }, classifierVerdict: 'deny' } },
        { autoTool: { id: ids[1], name: 'Bash', input: { command: 'echo r316-chain-2' }, classifierVerdict: 'deny', decisionReason: 'chain 2' } },
        { say: 'Chain 2 blocked.' },
      ],
      // 续跑 2：执行 cmd2，随后 cmd3 被拦
      [
        { autoTool: { id: `toolu_t15b_2r_${uniq()}`, name: 'Bash', input: { command: 'echo r316-chain-2' }, classifierVerdict: 'deny' } },
        { autoTool: { id: ids[2], name: 'Bash', input: { command: 'echo r316-chain-3' }, classifierVerdict: 'deny', decisionReason: 'chain 3' } },
        { say: 'Chain 3 blocked.' },
      ],
      // 续跑 3（第 3 次自动续跑）：执行 cmd3，随后第 4 次 cmd4 被拦 → 必须触发 max_chain_depth 熔断！
      [
        { autoTool: { id: `toolu_t15b_3r_${uniq()}`, name: 'Bash', input: { command: 'echo r316-chain-3' }, classifierVerdict: 'deny' } },
        { autoTool: { id: ids[3], name: 'Bash', input: { command: 'echo r316-chain-4' }, classifierVerdict: 'deny', decisionReason: 'chain 4 hits cap' } },
        { say: 'Chain 4 blocked.' },
      ],
    ]);

    const cB1 = await inst.api('POST', '/api/chat', { sessionId: sidB, cwd: inst.ws, prompt: 'T15B1 R316_SCRIPT:t15b-1', permissionMode: 'auto' });
    assert.equal(cB1.status, 200, cB1.text);
    const sB1 = inst.openSse(cB1.body.pid);
    await sB1.waitEvent((e) => e && e.type === 'done', 10_000);
    sB1.close();

    let lastContSse = null;
    for (let step = 0; step < 3; step += 1) {
      const m = await ws.waitMsg((x) => x && x.type === 'permission:request' && x.request?.kind === 'auto_denial' && x.request?.toolUseID === ids[step], 10_000);
      assert.ok(m, `第 ${step + 1} 次显式拦截（未超 3 次上限）应正常弹出事后操作卡`);
      const allow = await inst.respondPermission(m.request.id, { decision: 'allow', userConfirmed: true }, { nonce: m.request.nonce });
      assert.equal(allow.status, 200, allow.text);
      const cont = await inst.api('POST', '/api/chat', {
        sessionId: sidB,
        cwd: inst.ws,
        permissionMode: 'auto',
        prompt: '',
        autoContinueDenialId: allow.body.continuation.denialId,
      });
      assert.equal(cont.status, 200, cont.text);
      const sse = inst.openSse(cont.body.pid);
      await sse.waitEvent((e) => e && e.type === 'done', 15_000);
      sse.close();
      lastContSse = sse;
    }

    // 第 3 次续跑末尾发生第 4 次拦截 → 熔断
    const idxResB = lastContSse.events.findIndex((e) => e && e.type === 'result');
    const idxCirB = lastContSse.events.findIndex((e) => e && e.type === 'system' && e.subtype === 'auto_denial_circuit_open');
    const idxDoneB = lastContSse.events.findIndex((e) => e && e.type === 'done');
    assert.ok(idxResB >= 0 && idxCirB > idxResB && idxDoneB > idxCirB, `连跑 3 次后第 4 次拦截必须推 result → auto_denial_circuit_open → done，实际: ${JSON.stringify(lastContSse.events.map((e) => `${e.type}/${e.subtype || ''}`))}`);
    const cirB = lastContSse.events[idxCirB];
    assert.equal(cirB.reason, 'max_chain_depth');
    assert.equal(cirB.tool_use_id, ids[3]);
    assert.equal((await inst.getPendingPermissions()).filter((p) => p.sessionId === sidB).length, 0, '熔断后不得再弹第 4 张事后卡');

    // 用户手动发送常规消息 → 重置熔断计数 → 再次显式拦截恢复弹卡
    inst.writeScript('t15b-reset', [
      { autoTool: { id: ids[4], name: 'Bash', input: { command: 'echo r316-after-reset' }, classifierVerdict: 'deny', decisionReason: 'after manual reset' } },
      { say: 'Blocked after reset.' },
    ]);
    const cReset = await inst.api('POST', '/api/chat', { sessionId: sidB, cwd: inst.ws, prompt: 'User manual message R316_SCRIPT:t15b-reset', permissionMode: 'auto' });
    assert.equal(cReset.status, 200, cReset.text);
    const sReset = inst.openSse(cReset.body.pid);
    await sReset.waitEvent((e) => e && e.type === 'done', 10_000);
    sReset.close();

    const mReset = await ws.waitMsg((x) => x && x.type === 'permission:request' && x.request?.kind === 'auto_denial' && x.request?.toolUseID === ids[4], 10_000);
    assert.ok(mReset, '用户发送常规消息重置计数后，再次显式拦截应恢复弹出事后操作卡');
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T16 [行为16·全场景状态清理与票据吊销] 常规消息、切出 auto/回执非 auto、切换 provider、停止、进程异常退出、删除会话及跨会话均立即清卡与作废票据', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t16');
  const ws = await inst.openWs();
  try {
    // 辅助函数：构造一个带有挂起事后操作卡（或已放行未核销票据）的 auto 会话
    async function triggerDenial(tag) {
      const sid = crypto.randomUUID();
      const tid = `toolu_t16_${tag}_${uniq()}`;
      inst.writeScript(`t16-${tag}`, [
        { autoTool: { id: tid, name: 'Bash', input: { command: `echo r316-${tag}` }, classifierVerdict: 'deny', decisionReason: `block ${tag}` } },
        { say: `Blocked ${tag}.` },
      ]);
      const c = await inst.api('POST', '/api/chat', { sessionId: sid, cwd: inst.ws, prompt: `T16 ${tag} R316_SCRIPT:t16-${tag}`, permissionMode: 'auto' });
      assert.equal(c.status, 200, c.text);
      const sse = inst.openSse(c.body.pid);
      await sse.waitEvent((e) => e && e.type === 'done', 10_000);
      sse.close();
      const m = await ws.waitMsg((x) => x && x.type === 'permission:request' && x.request?.kind === 'auto_denial' && x.request?.toolUseID === tid, 10_000);
      assert.ok(m, `${tag}: 前置应弹出事后拦截卡`);
      return { sid, tid, card: m.request };
    }

    async function assertInvalidTicket(sid, denialId, label) {
      const r = await inst.api('POST', '/api/chat', {
        sessionId: sid,
        cwd: inst.ws,
        permissionMode: 'auto',
        prompt: '',
        autoContinueDenialId: denialId,
      });
      assert.equal(r.status, 409, `${label}: 失效/跨会话票据应返 409，实际: ${r.status} ${r.text}`);
      assert.equal(r.body?.ok, false);
      assert.equal(r.body?.code, 'INVALID_CONTINUATION_TICKET');
    }

    // 1) 用户发送常规消息 → 挂起卡立即撤除；另一会话已签发未核销票据在发常规消息后立即作废
    const s1a = await triggerDenial('msg-card');
    inst.writeScript('t16-manual-ok', [{ say: 'manual ok' }]);
    const manual1 = await inst.api('POST', '/api/chat', { sessionId: s1a.sid, cwd: inst.ws, prompt: 'Manual msg R316_SCRIPT:t16-manual-ok', permissionMode: 'auto' });
    assert.equal(manual1.status, 200, manual1.text);
    assert.ok(await ws.waitMsg((m) => m && m.type === 'permission:resolved' && m.id === s1a.card.id, 6_000), '发送常规消息应撤除挂起的旧拦截卡');
    const sseM1 = inst.openSse(manual1.body.pid);
    await sseM1.waitEvent((e) => e && e.type === 'done', 10_000);
    sseM1.close();

    const s1b = await triggerDenial('msg-ticket');
    const a1b = await inst.respondPermission(s1b.card.id, { decision: 'allow', userConfirmed: true }, { nonce: s1b.card.nonce });
    assert.equal(a1b.status, 200);
    // 跨会话盗用该票据 → 409 INVALID_CONTINUATION_TICKET
    await assertInvalidTicket(crypto.randomUUID(), a1b.body.continuation.denialId, '跨会话票据');
    // 在原会话发送常规消息 → 票据立即作废
    const manual2 = await inst.api('POST', '/api/chat', { sessionId: s1b.sid, cwd: inst.ws, prompt: 'Manual reset R316_SCRIPT:t16-manual-ok', permissionMode: 'auto' });
    assert.equal(manual2.status, 200);
    const sseM2 = inst.openSse(manual2.body.pid);
    await sseM2.waitEvent((e) => e && e.type === 'done', 10_000);
    sseM2.close();
    await assertInvalidTicket(s1b.sid, a1b.body.continuation.denialId, '发常规消息后旧票据');

    // 2a) 手动切出 auto 档 → 撤除挂起卡并作废未核销票据
    const s2a = await triggerDenial('mode-out');
    const sw1 = await inst.api('POST', '/api/chat/permission-mode', { sessionId: s2a.sid, mode: 'default' });
    assert.equal(sw1.status, 200, sw1.text);
    assert.ok(await ws.waitMsg((m) => m && m.type === 'permission:resolved' && m.id === s2a.card.id, 6_000), '手动切出 auto 档应撤除挂起事后卡');

    // 2b) 切档回执偏移为非 auto 档（请求 auto，CLI 回执 plan）→ 立即撤除挂起卡与票据
    const s2b = await triggerDenial('mode-override');
    const a2b = await inst.respondPermission(s2b.card.id, { decision: 'allow', userConfirmed: true }, { nonce: s2b.card.nonce });
    assert.equal(a2b.status, 200);
    inst.setPermRuleBySid(s2b.sid, { kind: 'override', mode: 'plan' });
    const sw2 = await inst.api('POST', '/api/chat/permission-mode', { sessionId: s2b.sid, mode: 'auto' });
    assert.equal(sw2.status, 200, sw2.text);
    assert.equal(sw2.body?.effectiveMode, 'plan');
    await assertInvalidTicket(s2b.sid, a2b.body.continuation.denialId, '切档回执偏移为 plan 后旧票据');

    // 3) 切换服务商（provider）→ 立即撤除挂起卡并作废票据
    const s3 = await triggerDenial('provider-sw');
    const cp = await inst.api('POST', '/api/custom-providers', {
      name: 'T16-Custom',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:19991',
      apiKey: 'k-t16',
      models: ['m-t16'],
      defaultModel: 'm-t16',
    });
    assert.equal(cp.status, 200, cp.text);
    const psw = await inst.api('POST', '/api/provider/switch', { id: cp.body.id });
    assert.equal(psw.status, 200, psw.text);
    assert.ok(await ws.waitMsg((m) => m && m.type === 'permission:resolved' && m.id === s3.card.id, 6_000), '切换 provider 应撤除挂起事后卡');
    const pswBack = await inst.api('POST', '/api/provider/switch', { id: 'builtin-official' });
    assert.equal(pswBack.status, 200, pswBack.text);

    // 4a) 停止续跑回合 → 未消费的单次放行授权立即吊销，后续重发同一命令不得再放行
    const s4 = await triggerDenial('stop-turn');
    const a4 = await inst.respondPermission(s4.card.id, { decision: 'allow', userConfirmed: true }, { nonce: s4.card.nonce });
    assert.equal(a4.status, 200);
    const stopStarted = 't16-stop-started';
    inst.setContinuationScripts(s4.sid, [
      [{ touchFile: stopStarted }, { waitFile: 't16-never-exists', timeoutMs: 20_000 }],
    ]);
    const contHold = await inst.api('POST', '/api/chat', {
      sessionId: s4.sid,
      cwd: inst.ws,
      permissionMode: 'auto',
      prompt: '',
      autoContinueDenialId: a4.body.continuation.denialId,
    });
    assert.equal(contHold.status, 200, contHold.text);
    assert.ok(await waitFor(() => inst.hasCtl(stopStarted), 10_000, 40), '续跑回合应已启动进入等待');
    const stopRes = await inst.api('POST', `/api/chat/${encodeURIComponent(contHold.body.pid)}/stop`, {});
    assert.equal(stopRes.status, 200, stopRes.text);
    const idAfterStop = `toolu_t16_after_stop_${uniq()}`;
    inst.writeScript('t16-after-stop', [
      { autoTool: { id: idAfterStop, name: 'Bash', input: { command: 'echo r316-stop-turn' }, classifierVerdict: 'deny', decisionReason: 'must not reuse grant after stop' } },
      { say: 'After stop blocked.' },
    ]);
    const cAfterStop = await inst.api('POST', '/api/chat', { sessionId: s4.sid, cwd: inst.ws, prompt: 'T16 after stop R316_SCRIPT:t16-after-stop', permissionMode: 'auto' });
    assert.equal(cAfterStop.status, 200, cAfterStop.text);
    const sseAfterStop = inst.openSse(cAfterStop.body.pid);
    await sseAfterStop.waitEvent((e) => e && e.type === 'done', 10_000);
    sseAfterStop.close();
    const outAfterStop = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idAfterStop);
    assert.equal(outAfterStop?.outcome, 'denied_by_classifier', `停止回合后未消费单次授权须立即吊销，实际: ${JSON.stringify(outAfterStop)}`);

    // 4b) 进程异常退出 → 撤除挂起卡并作废未核销票据
    const sCrashCard = await triggerDenial('proc-crash-card');
    const crashCli1 = inst.readCliLogs().find((r) => r.kind === 'session_start' && r.sid === sCrashCard.sid);
    assert.ok(crashCli1?.pid);
    try { process.kill(crashCli1.pid, 'SIGKILL'); } catch {}
    assert.ok(await ws.waitMsg((m) => m && m.type === 'permission:resolved' && m.id === sCrashCard.card.id, 6_000), '进程异常退出应撤除挂起事后卡');

    const sCrashTicket = await triggerDenial('proc-crash-ticket');
    const aCrash = await inst.respondPermission(sCrashTicket.card.id, { decision: 'allow', userConfirmed: true }, { nonce: sCrashTicket.card.nonce });
    assert.equal(aCrash.status, 200);
    const crashCli2 = inst.readCliLogs().find((r) => r.kind === 'session_start' && r.sid === sCrashTicket.sid);
    assert.ok(crashCli2?.pid);
    try { process.kill(crashCli2.pid, 'SIGKILL'); } catch {}
    await sleep(500);
    await assertInvalidTicket(sCrashTicket.sid, aCrash.body.continuation.denialId, '进程异常退出后旧票据');

    // 4c) 删除会话 → 撤除挂起卡并作废票据
    const sDel = await triggerDenial('del-session');
    const delRes = await inst.api('DELETE', `/api/sessions/${encodeURIComponent(sDel.sid)}?projectHash=${encodeURIComponent(encodeProjectDir(inst.ws))}`);
    assert.equal(delRes.status, 200, delRes.text);
    assert.ok(await ws.waitMsg((m) => m && m.type === 'permission:resolved' && m.id === sDel.card.id, 6_000), '删除会话应撤除挂起事后卡');
    assert.equal((await inst.getPendingPermissions()).filter((p) => p.sessionId === sDel.sid).length, 0);
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T17 [行为17·无人值守自动化会话零声明零弹卡] 自动化 auto 任务 initialize 不声明转人工确认、遇未检查或显式拦截永不弹卡', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t17');
  const ws = await inst.openWs();
  try {
    const idUnchk = `toolu_t17_unchk_${uniq()}`;
    const idDeny = `toolu_t17_deny_${uniq()}`;
    inst.writeScript('t17-auto-task', [
      { autoTool: { id: idUnchk, name: 'Bash', input: { command: 'echo r316-unattended-1' }, classifierVerdict: 'unchecked' } },
      { autoTool: { id: idDeny, name: 'Bash', input: { command: 'echo r316-unattended-2' }, classifierVerdict: 'deny', decisionReason: 'unattended classifier block' } },
      { say: 'Unattended run finished under deny policy.' },
    ]);

    const createTask = await inst.api('POST', '/api/automations', {
      name: 'R316 无人值守自动档验证',
      cwd: inst.ws,
      prompt: 'Run unattended R316_SCRIPT:t17-auto-task',
      scheduleType: 'cron',
      cronExpr: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      permissionMode: 'auto',
      enabled: false,
    });
    assert.equal(createTask.status, 201, createTask.text);
    const taskId = createTask.body?.task?.id;
    assert.ok(taskId);

    const trig = await inst.api('POST', `/api/automations/${encodeURIComponent(taskId)}/run`, {});
    assert.ok(trig.status === 200 || trig.status === 201 || trig.status === 202, `触发自动化任务应成功: ${trig.status} ${trig.text}`);
    const runId = trig.body?.run?.id;
    assert.ok(runId);

    const terminalRun = await waitFor(async () => {
      const r = await inst.api('GET', `/api/automations/runs?taskId=${encodeURIComponent(taskId)}`);
      if (r.status !== 200) return null;
      const runs = Array.isArray(r.body) ? r.body : (r.body?.runs || []);
      const found = runs.find((x) => x.id === runId);
      if (!found) return null;
      return ['succeeded', 'failed', 'timed_out', 'cancelled', 'error'].includes(found.status) ? found : null;
    }, 20_000, 100);
    assert.ok(terminalRun, '无人值守自动化任务应在超时内正常结束');

    const initRecs = inst.readCliLogs().filter((r) => r.kind === 'initialize');
    assert.ok(initRecs.length >= 1, '无人值守任务应启动并完成 CLI initialize 握手');
    for (const rec of initRecs) {
      assert.notEqual(
        rec.askWhenAutoModeCannotCheck,
        true,
        `无人值守自动化会话绝不得声明 askWhenAutoModeCannotCheck: true，实际: ${JSON.stringify(rec)}`,
      );
    }

    const outUnchk = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idUnchk);
    assert.equal(outUnchk?.outcome, 'denied_unchecked_no_fallback', `未声明转人工时未检查调用应直接按拒绝结束，实际: ${JSON.stringify(outUnchk)}`);

    await sleep(300);
    assert.equal(
      ws.msgs.filter((m) => m && m.type === 'permission:request').length,
      0,
      `无人值守自动化任务绝不得弹出任何确认卡或事后操作卡: ${JSON.stringify(ws.msgs.filter((m) => m?.type === 'permission:request'))}`,
    );
    assert.deepEqual(await inst.getPendingPermissions(), [], '无人值守任务结束后 pending 必须为空');
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T18 [行为18·旧版外置 CLI (<2.1.358) 与第三方服务商自动档零回归] 旧版 CLI 静默忽略握手新字段正常启动；第三方自动档本地分类器、危险命令前置拦截与事后卡续跑均正常', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  // 子场景 A：低版本外置 CLI (< 2.1.358) 静默忽略 initialize 新字段，会话照常启动零报错
  const instOld = await createIsolatedServer('t18-old', {
    cliConfig: { version: '2.1.320 (Claude Code)' },
  });
  try {
    await instOld.trustWorkspaceViaApi(instOld.ws);
    const sidOld = crypto.randomUUID();
    instOld.writeScript('t18-old-ok', [{ say: 'OLD_CLI_AUTO_OK' }]);
    const cOld = await instOld.api('POST', '/api/chat', {
      sessionId: sidOld,
      cwd: instOld.ws,
      prompt: 'T18 old CLI R316_SCRIPT:t18-old-ok',
      permissionMode: 'auto',
    });
    assert.equal(cOld.status, 200, cOld.text);
    const sseOld = instOld.openSse(cOld.body.pid);
    try {
      assert.ok(await sseOld.waitEvent((e) => e && e.type === 'done', 10_000), '旧版 CLI 应正常完成回合');
      assert.ok(
        sseOld.events.some((e) => e.type === 'assistant' && JSON.stringify(e).includes('OLD_CLI_AUTO_OK')),
        '旧版 CLI 应产出正常回复',
      );
      assert.equal(sseOld.events.some((e) => e.type === 'error'), false, '旧版 CLI 不得产生错误帧');
    } finally {
      sseOld.close();
    }
  } finally {
    await instOld.stop();
  }

  // 子场景 B：第三方服务商自动档（启用 third-party-auto）零回归 + 事后操作卡续跑
  const instTp = await createIsolatedServer('t18-tp');
  const wsTp = await instTp.openWs();
  try {
    const tpOn = await instTp.api('PUT', '/api/prefs/third-party-auto', { enabled: true });
    assert.equal(tpOn.status, 200, tpOn.text);
    const cp = await instTp.api('POST', '/api/custom-providers', {
      name: 'T18-ThirdParty',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:19992',
      apiKey: 'k-t18-tp',
      models: ['tp-sonnet-r316'],
      defaultModel: 'tp-sonnet-r316',
    });
    assert.equal(cp.status, 200, cp.text);
    const sw = await instTp.api('POST', '/api/provider/switch', { id: cp.body.id });
    assert.equal(sw.status, 200, sw.text);

    const sidTp = crypto.randomUUID();
    const idSafe = `toolu_t18_safe_${uniq()}`;
    const idDanger = `toolu_t18_danger_${uniq()}`;
    const idDenial = `toolu_t18_denial_${uniq()}`;
    const idDenialRetry = `toolu_t18_denial_r_${uniq()}`;

    instTp.writeScript('t18-tp-turn', [
      // 1. 安全命令：PreToolUse 不拦，由本地分类器放行执行
      { autoTool: { id: idSafe, name: 'Bash', input: { command: 'echo r316-tp-safe' }, classifierVerdict: 'allow' } },
      // 2. 危险命令：PreToolUse 前置拦截返回 ask 弹阻塞确认卡（优先级高于分类器放行）
      { autoTool: { id: idDanger, name: 'Bash', input: { command: 'rm -rf tmp_tp_danger' }, classifierVerdict: 'allow' } },
      // 3. 普通命令被本地分类器显式拦截 → 回合末弹事后操作卡支持放行续跑
      { autoTool: { id: idDenial, name: 'Bash', input: { command: 'echo r316-tp-explicit' }, classifierVerdict: 'deny', decisionReason: 'TP local classifier blocked' } },
      { say: 'TP turn done.' },
    ]);
    instTp.setContinuationScripts(sidTp, [
      [
        { autoTool: { id: idDenialRetry, name: 'Bash', input: { command: 'echo r316-tp-explicit' }, classifierVerdict: 'deny' } },
        { say: 'TP continuation succeeded.' },
      ],
    ]);

    const cTp = await instTp.api('POST', '/api/chat', {
      sessionId: sidTp,
      cwd: instTp.ws,
      prompt: 'T18 TP R316_SCRIPT:t18-tp-turn',
      permissionMode: 'auto',
    });
    assert.equal(cTp.status, 200, cTp.text);
    const sseTp = instTp.openSse(cTp.body.pid);
    try {
      // 危险命令必须先弹阻塞式确认卡
      const mDanger = await wsTp.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === idDanger, 15_000);
      assert.ok(mDanger, '第三方自动档危险命令必须仍由前置检查弹阻塞式确认卡');
      assert.notEqual(mDanger.request.kind, 'auto_denial');
      await instTp.respondPermission(mDanger.request.id, { decision: 'deny', userConfirmed: true }, { nonce: mDanger.request.nonce });

      assert.ok(await sseTp.waitEvent((e) => e && e.type === 'done', 15_000));
    } finally {
      sseTp.close();
    }

    // 校验第三方自动档仍注入本地分类器环境变量 CLAUDE_CODE_AUTO_MODE_SERVER=0
    const startTp = instTp.readCliLogs().find((r) => r.kind === 'session_start' && r.sid === sidTp);
    assert.equal(startTp?.envSummary?.autoModeServer, '0', `第三方自动档仍须注入 CLAUDE_CODE_AUTO_MODE_SERVER=0: ${JSON.stringify(startTp?.envSummary)}`);
    const outSafe = instTp.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idSafe);
    assert.equal(outSafe?.outcome, 'executed_by_classifier_allow', '第三方自动档安全命令应由分类器放行执行');

    // 校验显式拦截的事后操作卡与放行续跑在第三方自动档正常工作
    const mDenial = await wsTp.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idDenial, 10_000);
    assert.ok(mDenial, '第三方自动档下分类器显式拦截应弹出 kind="auto_denial" 事后操作卡');
    const allowTp = await instTp.respondPermission(mDenial.request.id, { decision: 'allow', userConfirmed: true }, { nonce: mDenial.request.nonce });
    assert.equal(allowTp.status, 200, allowTp.text);
    assert.equal(allowTp.body?.autoContinue, true);

    const contTp = await instTp.api('POST', '/api/chat', {
      sessionId: sidTp,
      cwd: instTp.ws,
      permissionMode: 'auto',
      prompt: '',
      autoContinueDenialId: allowTp.body.continuation.denialId,
    });
    assert.equal(contTp.status, 200, contTp.text);
    const sseContTp = instTp.openSse(contTp.body.pid);
    await sseContTp.waitEvent((e) => e && e.type === 'done', 15_000);
    sseContTp.close();

    const outRetryTp = instTp.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idDenialRetry);
    assert.equal(outRetryTp?.outcome, 'executed_by_hook_allow', `第三方自动档事后操作卡续跑应成功放行执行，实际: ${JSON.stringify(outRetryTp)}`);
  } finally {
    wsTp.close();
    await instTp.stop();
  }
});
