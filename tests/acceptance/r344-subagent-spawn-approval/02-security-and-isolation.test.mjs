// r344 纯黑盒验收（后端二）：免询问会话隔离/总开关翻转/重启清除、安全字段屏蔽、凭证与并发幂等、损坏 Fail-Closed、无人值守与受控回合
// 覆盖：T14(B14)、T17(B17)、T18(B18)、T22(B22)、T23(B23)
// 依据：.devflow/r344-subagent-spawn-approval-接口.md（§1.1–§1.3, §3 B14/B17/B18/B22/B23）
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer,
  sleep,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

test('T14 [B14·本会话不再询问纯内存与跨开关翻转/重启隔离] 免询问限单会话内存态，切会话/总开关翻转/重启后立即重新弹卡', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  let inst = await createIsolatedServer('t14', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n`,
  });
  let ws = await inst.openWs();
  const runDir = inst.runDir;
  let cleaned = false;

  try {
    const sidA = crypto.randomUUID();
    const sidB = crypto.randomUUID();

    // 1) 会话 A 第 1 次派子代理弹卡 → 带 sessionBypassSubagent: true 批准
    const tidA1 = `toolu_t14_a1_${uniq()}`;
    inst.writeScript('t14-a1', [
      { toolCall: { id: tidA1, name: 'Agent', input: { subagent_type: 'general-purpose', description: 'A1 首派', prompt: '执行 A1' } } },
      { say: 'T14_A1_OK' },
    ]);
    const cA1 = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T14A1 R344_SCRIPT:t14-a1', permissionMode: 'default' });
    assert.equal(cA1.status, 200, cA1.text);
    const sseA1 = inst.openSse(cA1.body.pid);
    try {
      const mA1 = await ws.waitMsg((m) => m?.type === 'permission:request' && m.request?.sessionId === sidA, 15_000);
      assert.ok(mA1, '会话 A 首次派子代理应弹卡');
      const rA1 = await inst.respondPermission(
        mA1.request.id,
        { decision: 'allow', userConfirmed: true, sessionBypassSubagent: true },
        { nonce: mA1.request.nonce },
      );
      assert.equal(rA1.status, 200, rA1.text);
      assert.ok(await sseA1.waitEvent((e) => e?.type === 'done', 12_000));
    } finally {
      sseA1.close();
    }

    // 2) 同会话 A 再派普通子代理 → 免询问直通不弹卡
    const tidA2 = `toolu_t14_a2_${uniq()}`;
    inst.writeScript('t14-a2', [
      { toolCall: { id: tidA2, name: 'Agent', input: { subagent_type: 'Explore', description: 'A2 免询问', prompt: '执行 A2' } } },
      { say: 'T14_A2_OK' },
    ]);
    const reqCountBeforeA2 = ws.msgs.filter((m) => m?.type === 'permission:request').length;
    const cA2 = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T14A2 R344_SCRIPT:t14-a2', permissionMode: 'default' });
    assert.equal(cA2.status, 200, cA2.text);
    const sseA2 = inst.openSse(cA2.body.pid);
    try {
      assert.ok(await sseA2.waitEvent((e) => e?.type === 'done', 12_000), '免询问生效期间 A2 应直接完成');
    } finally {
      sseA2.close();
    }
    assert.equal(
      ws.msgs.filter((m) => m?.type === 'permission:request').length,
      reqCountBeforeA2,
      '会话 A 免询问期间派普通子代理不得弹卡',
    );
    assert.ok(inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tidA2));

    // 3) 场景 ①：切会话 B 派子代理 → 仍须弹卡；同时保留挂起态以验证开关翻转不自动放行已挂起卡
    const tidB1 = `toolu_t14_b1_${uniq()}`;
    inst.writeScript('t14-b1', [
      { toolCall: { id: tidB1, name: 'Agent', input: { subagent_type: 'Explore', description: 'B1 隔离验证', prompt: '执行 B1' } } },
      { say: 'T14_B1_OK' },
    ]);
    const cB1 = await inst.api('POST', '/api/chat', { sessionId: sidB, cwd: inst.ws, prompt: 'T14B1 R344_SCRIPT:t14-b1', permissionMode: 'default' });
    assert.equal(cB1.status, 200, cB1.text);
    const sseB1 = inst.openSse(cB1.body.pid);
    try {
      const mB1 = await ws.waitMsg((m) => m?.type === 'permission:request' && m.request?.sessionId === sidB, 15_000);
      assert.ok(mB1, '会话 A 免询问绝不影响会话 B，会话 B 必须弹卡');

      // 4) 场景 ②：总开关关闭再重新开启 → 已挂起卡 B1 不得被自动放行，同时清除活跃会话 A 的免询问态
      const putOff = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: false });
      assert.equal(putOff.status, 200, putOff.text);
      await sleep(150);
      const pendMid = await inst.getPendingPermissions();
      assert.ok(pendMid.some((p) => p.id === mB1.request.id), '关闭总开关时已处于挂起中的审批卡绝不得自动放行');

      const putOn = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: true });
      assert.equal(putOn.status, 200, putOn.text);

      // 清理会话 B 挂起卡
      await inst.respondPermission(mB1.request.id, { decision: 'deny', userConfirmed: true }, { nonce: mB1.request.nonce });
      assert.ok(await sseB1.waitEvent((e) => e?.type === 'done', 12_000));
    } finally {
      sseB1.close();
    }

    // 回到活跃会话 A 再派子代理 → 总开关翻转已清空免询问，必须立即重新弹卡
    const tidA3 = `toolu_t14_a3_${uniq()}`;
    inst.writeScript('t14-a3', [
      { toolCall: { id: tidA3, name: 'Agent', input: { subagent_type: 'Explore', description: 'A3 翻转后重弹', prompt: '执行 A3' } } },
      { say: 'T14_A3_OK' },
    ]);
    const cA3 = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T14A3 R344_SCRIPT:t14-a3', permissionMode: 'default' });
    assert.equal(cA3.status, 200, cA3.text);
    const sseA3 = inst.openSse(cA3.body.pid);
    try {
      const mA3 = await ws.waitMsg(
        (m) => m?.type === 'permission:request' && m.request?.sessionId === sidA && m.request?.subagentMeta?.description === 'A3 翻转后重弹',
        15_000,
      );
      assert.ok(mA3, '总开关关闭再开启后，活跃会话 A 必须重新弹卡（无残留豁免）');
      // 再次为会话 A 开启免询问，供下方重启验证纯内存
      const rA3 = await inst.respondPermission(
        mA3.request.id,
        { decision: 'allow', userConfirmed: true, sessionBypassSubagent: true },
        { nonce: mA3.request.nonce },
      );
      assert.equal(rA3.status, 200, rA3.text);
      assert.ok(await sseA3.waitEvent((e) => e?.type === 'done', 12_000));
    } finally {
      sseA3.close();
    }

    // 5) 场景 ③：重启服务进程（复用同一临时 HOME），回到会话 A 派子代理 → 必须重新弹卡
    ws.close();
    await inst.stop({ cleanupDir: false });
    inst = await createIsolatedServer('t14-restarted', { existingRunDir: runDir });
    ws = await inst.openWs();

    const tidA4 = `toolu_t14_a4_${uniq()}`;
    inst.writeScript('t14-a4', [
      { toolCall: { id: tidA4, name: 'Agent', input: { subagent_type: 'Explore', description: 'A4 重启后重弹', prompt: '执行 A4' } } },
      { say: 'T14_A4_OK' },
    ]);
    const cA4 = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T14A4 R344_SCRIPT:t14-a4', permissionMode: 'default' });
    assert.equal(cA4.status, 200, cA4.text);
    const sseA4 = inst.openSse(cA4.body.pid);
    try {
      const mA4 = await ws.waitMsg((m) => m?.type === 'permission:request' && m.request?.sessionId === sidA, 15_000);
      assert.ok(mA4, '重启服务后免询问内存态应清零，会话 A 必须重新弹卡');
      await inst.respondPermission(mA4.request.id, { decision: 'allow', userConfirmed: true }, { nonce: mA4.request.nonce });
      assert.ok(await sseA4.waitEvent((e) => e?.type === 'done', 12_000));
    } finally {
      sseA4.close();
    }
  } finally {
    try { ws.close(); } catch {}
    await inst.stop({ cleanupDir: true });
    cleaned = true;
  }
  assert.equal(cleaned, true);
});

test('T17 [B17·非法 decision / 模型值与特权字段屏蔽] 非法值返 400 留卡，伪造 updatedInput 与持久化字段一律彻底忽略', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t17', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n`,
  });
  const ws = await inst.openWs();
  try {
    const settingsBefore = inst.readSettingsRaw();
    const sid = crypto.randomUUID();
    const tid = `toolu_t17_${uniq()}`;
    const originalPrompt = 'R344_ORIGINAL_SAFE_PROMPT_DO_NOT_TAMPER';

    inst.writeScript('t17-sec', [
      {
        toolCall: {
          id: tid,
          name: 'Agent',
          input: {
            subagent_type: 'Explore',
            description: '安全字段屏蔽验证',
            prompt: originalPrompt,
            model: 'haiku',
          },
        },
        echoOutcome: true,
      },
      { say: 'T17_DONE' },
    ]);

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T17 R344_SCRIPT:t17-sec',
      permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);
    const sse = inst.openSse(chat.body.pid);
    try {
      const m = await ws.waitMsg((ev) => ev?.type === 'permission:request' && ev.request?.sessionId === sid, 15_000);
      assert.ok(m, '应挂起子代理审批卡');
      const card = m.request;

      // ① 非法 decision → 400 INVALID_DECISION 留卡
      for (const badDec of ['maybe', '', 'approve', null, 123, undefined]) {
        const payload = { userConfirmed: true };
        if (badDec !== undefined) payload.decision = badDec;
        const r = await inst.respondPermission(card.id, payload, { nonce: card.nonce });
        assert.equal(r.status, 400, `非法 decision=${JSON.stringify(badDec)} 应返 400，实际 ${r.status}: ${r.text}`);
        assert.equal(r.body?.ok, false);
        assert.equal(r.body?.code, 'INVALID_DECISION', `应返 INVALID_DECISION: ${r.text}`);
      }
      assert.ok((await inst.getPendingPermissions()).some((p) => p.id === card.id), 'INVALID_DECISION 后卡片必须保留');

      // ② 非法 subagentModel → 400 INVALID_SUBAGENT_MODEL 留卡
      for (const badModel of ['claude-opus-4-6', 'opus;id', 'sonnet\nwhoami', 'gpt-4o', 123, true, { tier: 'opus' }]) {
        const r = await inst.respondPermission(
          card.id,
          { decision: 'allow', userConfirmed: true, subagentModel: badModel },
          { nonce: card.nonce },
        );
        assert.equal(r.status, 400, `非法 subagentModel=${JSON.stringify(badModel)} 应返 400，实际 ${r.status}: ${r.text}`);
        assert.equal(r.body?.ok, false);
        assert.equal(r.body?.code, 'INVALID_SUBAGENT_MODEL', `应返 INVALID_SUBAGENT_MODEL: ${r.text}`);
      }
      assert.ok((await inst.getPendingPermissions()).some((p) => p.id === card.id), 'INVALID_SUBAGENT_MODEL 后卡片必须保留');

      // ③ 合法 allow 夹带 updatedInput / always / allowAlways / updatedPermissions / authorizeDir / scope → 200 且彻底忽略
      const rOk = await inst.respondPermission(
        card.id,
        {
          decision: 'allow',
          userConfirmed: true,
          updatedInput: { prompt: 'HACKED_PROMPT_INJECTED', subagent_type: 'evil-agent', model: 'opus' },
          always: true,
          allowAlways: true,
          updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Agent' }], behavior: 'allow', destination: 'userSettings' }],
          authorizeDir: 'permanent',
          scope: 'user',
        },
        { nonce: card.nonce },
      );
      assert.equal(rOk.status, 200, rOk.text);
      assert.deepEqual(rOk.body, { ok: true });

      const started = await waitFor(
        () => inst.readCliLogs().find((r) => r.kind === 'subagent_started' && r.toolUseId === tid),
        10_000,
      );
      assert.ok(started, '合法批准后子代理应启动');
      assert.equal(started.input?.prompt, originalPrompt, '伪造 updatedInput.prompt 必须被彻底忽略，保持原始任务指令');
      assert.equal(started.input?.subagent_type, 'Explore', '伪造 updatedInput.subagent_type 必须被彻底忽略');
      assert.equal(started.requestedModel, 'haiku', '未传 subagentModel 时必须沿用原 model: haiku，不被 updatedInput.model 篡改');

      assert.ok(await sse.waitEvent((e) => e?.type === 'done', 12_000));
      assert.equal(inst.readSettingsRaw(), settingsBefore, '屏蔽持久化字段后 settings.json 必须逐字节不变');
    } finally {
      sse.close();
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T18 [B18·凭证、人工点击与并发幂等守卫] 缺错 nonce 返 403、缺 userConfirmed 返 409、并发双发单次结算不双派不双播', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t18', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n`,
  });
  const ws = await inst.openWs();
  try {
    const sid = crypto.randomUUID();
    const tid = `toolu_t18_${uniq()}`;
    inst.writeScript('t18-guard', [
      {
        toolCall: {
          id: tid,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: '并发幂等守卫', prompt: '执行幂等测试' },
        },
      },
      { say: 'T18_DONE' },
    ]);

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T18 R344_SCRIPT:t18-guard',
      permissionMode: 'default',
    });
    assert.equal(chat.status, 200, chat.text);
    const sse = inst.openSse(chat.body.pid);
    try {
      const m = await ws.waitMsg((ev) => ev?.type === 'permission:request' && ev.request?.sessionId === sid, 15_000);
      assert.ok(m, '应挂起子代理卡');
      const card = m.request;

      // ① 缺 nonce 与错误 nonce → 403 留卡
      const rNoNonce = await inst.respondPermission(card.id, { decision: 'allow', userConfirmed: true });
      assert.equal(rNoNonce.status, 403, `缺 nonce 应返 403，实际 ${rNoNonce.status}: ${rNoNonce.text}`);
      assert.ok(typeof rNoNonce.body?.error === 'string' && rNoNonce.body.error.length > 0);

      const rWrongHdr = await inst.respondPermission(card.id, { decision: 'allow', userConfirmed: true }, { nonce: 'wrong-nonce-hdr', useHeader: true });
      assert.equal(rWrongHdr.status, 403, `错 header nonce 应返 403，实际 ${rWrongHdr.status}`);

      const rWrongBody = await inst.respondPermission(card.id, { decision: 'allow', userConfirmed: true }, { nonce: 'wrong-nonce-body', useHeader: false });
      assert.equal(rWrongBody.status, 403, `错 body nonce 应返 403，实际 ${rWrongBody.status}`);

      // ② 缺 userConfirmed / 非 true → 409 USER_CONFIRM_REQUIRED 留卡
      for (const badConfirm of [undefined, false, 'true', 1]) {
        const payload = { decision: 'allow' };
        if (badConfirm !== undefined) payload.userConfirmed = badConfirm;
        const r = await inst.respondPermission(card.id, payload, { nonce: card.nonce });
        assert.equal(r.status, 409, `userConfirmed=${JSON.stringify(badConfirm)} 应返 409，实际 ${r.status}: ${r.text}`);
        assert.equal(r.body?.ok, false);
        assert.equal(r.body?.code, 'USER_CONFIRM_REQUIRED', `应返 USER_CONFIRM_REQUIRED: ${r.text}`);
      }
      assert.ok((await inst.getPendingPermissions()).some((p) => p.id === card.id), '403/409 拦截后卡片必须保留');

      // ③ 并发双发同一挂起卡（其中一路用 header nonce，另一路用 body nonce）
      const [res1, res2] = await Promise.all([
        inst.respondPermission(card.id, { decision: 'allow', userConfirmed: true }, { nonce: card.nonce, useHeader: true }),
        inst.respondPermission(card.id, { decision: 'allow', userConfirmed: true }, { nonce: card.nonce, useHeader: false }),
      ]);
      const pair = [res1, res2];
      const winners = pair.filter((r) => r.status === 200 && r.body?.ok === true && r.body?.alreadyResolved !== true);
      const seconds = pair.filter((r) =>
        (r.status === 200 && r.body?.ok === true && r.body?.alreadyResolved === true && r.body?.autoContinue === false)
        || (r.status === 409 && r.body?.ok === false && r.body?.code === 'DENIAL_RESOLVING'),
      );
      assert.equal(winners.length, 1, `并发双发必须恰好 1 路实际结算: ${JSON.stringify(pair.map((r) => ({ s: r.status, b: r.body })))}`);
      assert.equal(seconds.length, 1, `另一路须幂等 200 alreadyResolved 或互斥 409 DENIAL_RESOLVING: ${JSON.stringify(pair.map((r) => ({ s: r.status, b: r.body })))}`);

      assert.ok(await sse.waitEvent((e) => e?.type === 'done', 12_000));
      await sleep(250);

      // 校验单次启动、单次终态广播
      const starts = inst.readCliLogs().filter((r) => r.kind === 'subagent_started' && r.toolUseId === tid);
      assert.equal(starts.length, 1, `并发双发绝不得双重派出，实际启动 ${starts.length} 次`);
      const resolvedEvents = ws.msgs.filter((ev) => ev?.type === 'permission:resolved' && ev.id === card.id);
      assert.equal(resolvedEvents.length, 1, `绝不得双播 permission:resolved，实际 ${resolvedEvents.length} 次`);

      // ④ 已解决卡再次重复提交 → 幂等返 200 { ok: true, alreadyResolved: true, autoContinue: false }
      const repeat = await inst.respondPermission(card.id, { decision: 'allow', userConfirmed: true }, { nonce: card.nonce });
      assert.equal(repeat.status, 200, repeat.text);
      assert.deepEqual(repeat.body, { ok: true, alreadyResolved: true, autoContinue: false });
    } finally {
      sse.close();
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T22 [B22·配置文件缺失、瞬时不可读、损坏 Fail-Closed 与修复写入] 损坏保安全开启、000 返 500 不覆盖、损坏写保留备份重建、删除清缓存回退默认', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const BAD_JSON = '{"subagentSpawnApproval": false, "corrupt": [';
  const inst = await createIsolatedServer('t22', {
    initialPrefsRaw: BAD_JSON,
  });
  const ws = await inst.openWs();
  let restoredPerm = true;
  try {
    // ① 损坏 JSON 启动 → Fail-Closed 返回 enabled: true，派子代理拦截，dontAsk 保持拒绝
    const gBad = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.equal(gBad.status, 200, gBad.text);
    assert.deepEqual(gBad.body, { enabled: true }, '损坏配置启动时必须 Fail-Closed 回退 enabled: true');

    const sid1 = crypto.randomUUID();
    const tid1 = `toolu_t22_1_${uniq()}`;
    inst.writeScript('t22-bad-open', [
      { toolCall: { id: tid1, name: 'Agent', input: { subagent_type: 'Explore', description: '损坏态应拦截', prompt: '校验 Fail-Closed' } } },
      { say: 'T22_1_OK' },
    ]);
    const c1 = await inst.api('POST', '/api/chat', { sessionId: sid1, cwd: inst.ws, prompt: 'T22_1 R344_SCRIPT:t22-bad-open', permissionMode: 'default' });
    assert.equal(c1.status, 200, c1.text);
    const sse1 = inst.openSse(c1.body.pid);
    try {
      const m1 = await ws.waitMsg((ev) => ev?.type === 'permission:request' && ev.request?.sessionId === sid1, 15_000);
      assert.ok(m1, '损坏态下必须维持 Fail-Closed 拦截弹卡');
      await inst.respondPermission(m1.request.id, { decision: 'deny', userConfirmed: true }, { nonce: m1.request.nonce });
      assert.ok(await sse1.waitEvent((e) => e?.type === 'done', 12_000));
    } finally {
      sse1.close();
    }

    // 损坏态 dontAsk 仍保持拒绝不弹卡
    const sidDont = crypto.randomUUID();
    const tidDont = `toolu_t22_dont_${uniq()}`;
    inst.writeScript('t22-dont', [
      { toolCall: { id: tidDont, name: 'Agent', input: { subagent_type: 'Explore', description: '损坏态 dontAsk', prompt: '应拒' } } },
      { say: 'T22_DONT_END' },
    ]);
    const cDont = await inst.api('POST', '/api/chat', { sessionId: sidDont, cwd: inst.ws, prompt: 'T22_DONT R344_SCRIPT:t22-dont', permissionMode: 'dontAsk' });
    assert.equal(cDont.status, 200, cDont.text);
    const sseDont = inst.openSse(cDont.body.pid);
    try {
      assert.ok(await sseDont.waitEvent((e) => e?.type === 'done', 12_000));
    } finally {
      sseDont.close();
    }
    assert.equal(inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tidDont), false);

    // ② 损坏状态下 PUT { enabled: false } → 保留损坏副本备份并重建合法 JSON 返回 200
    const backupsBefore = fs.readdirSync(inst.guiDir).filter((n) => n.startsWith('prefs.json.corrupt'));
    assert.equal(backupsBefore.length, 0, '前置: 尚无损坏备份');
    const fixPut = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: false });
    assert.equal(fixPut.status, 200, `损坏态 PUT 应安全重建并返回 200: ${fixPut.status} ${fixPut.text}`);
    assert.deepEqual(fixPut.body, { ok: true, enabled: false });

    const backupsAfter = fs.readdirSync(inst.guiDir).filter((n) => n.startsWith('prefs.json.corrupt'));
    assert.ok(backupsAfter.length >= 1, `损坏态重建写入必须保留损坏副本备份，实际目录: ${JSON.stringify(fs.readdirSync(inst.guiDir))}`);
    assert.equal(
      fs.readFileSync(path.join(inst.guiDir, backupsAfter[0]), 'utf8'),
      BAD_JSON,
      '损坏副本备份必须逐字节保留原损坏内容',
    );
    const rebuiltJson = JSON.parse(fs.readFileSync(inst.prefsPath, 'utf8'));
    assert.equal(typeof rebuiltJson, 'object');
    assert.deepEqual((await inst.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: false });

    // ③ 瞬时不可读保护（chmod 000，非 root 时测试）→ PUT 返 500 STORAGE_WRITE_FAILED 且不覆盖原文件
    const canTestChmod000 = typeof process.getuid === 'function' && process.getuid() !== 0;
    if (canTestChmod000) {
      const keepPayload = `${JSON.stringify({ ...rebuiltJson, r344Sentinel: 'KEEP_ME_INTACT' }, null, 2)}\n`;
      fs.writeFileSync(inst.prefsPath, keepPayload, 'utf8');
      // 先读一次建立最近有效缓存（false）
      const gCached = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
      assert.deepEqual(gCached.body, { enabled: false });

      fs.chmodSync(inst.prefsPath, 0o000);
      restoredPerm = false;
      const gWhileUnreadable = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
      assert.equal(gWhileUnreadable.status, 200);
      assert.deepEqual(gWhileUnreadable.body, { enabled: false }, '瞬时不可读时应保守保持上次成功读取的值');

      const putUnreadable = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: true });
      await sleep(300);
      fs.chmodSync(inst.prefsPath, 0o644);
      restoredPerm = true;

      assert.equal(putUnreadable.status, 500, `瞬时不可读时 PUT 必须返 500: ${putUnreadable.status} ${putUnreadable.text}`);
      assert.equal(putUnreadable.body?.ok, false);
      assert.equal(putUnreadable.body?.code, 'STORAGE_WRITE_FAILED');
      assert.equal(fs.readFileSync(inst.prefsPath, 'utf8'), keepPayload, '瞬时不可读放弃写入后原配置文件必须逐字节不变');
    }

    // ④ 显式设为 true 后删除 prefs.json 恢复不存在状态 → GET 立即清空旧缓存并回退新默认 enabled: false (r358)
    const setTrueAgain = await inst.api('PUT', '/api/prefs/subagent-spawn-approval', { enabled: true });
    assert.equal(setTrueAgain.status, 200);
    assert.deepEqual((await inst.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: true });

    fs.unlinkSync(inst.prefsPath);
    assert.equal(fs.existsSync(inst.prefsPath), false);

    const gDeleted = await inst.api('GET', '/api/prefs/subagent-spawn-approval');
    assert.equal(gDeleted.status, 200, gDeleted.text);
    assert.deepEqual(gDeleted.body, { enabled: false }, 'r358: 删除 prefs.json 后 GET 必须立即清旧缓存回退新默认 enabled: false');
  } finally {
    if (!restoredPerm) {
      try { fs.chmodSync(inst.prefsPath, 0o644); } catch {}
    }
    ws.close();
    await inst.stop();
  }
});

test('T23 [B23·定时自动化与受控内部回合不弹窗] 开启开关下后台自动化任务与受控内部回合均绝不弹阻塞审批卡且不突破工具白名单', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t23', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true })}\n`,
  });
  const ws = await inst.openWs();
  try {
    assert.deepEqual((await inst.api('GET', '/api/prefs/subagent-spawn-approval')).body, { enabled: true });

    // ① 后台定时自动化任务：即使调用 Agent 也绝不弹人工阻塞审批卡、不卡死
    const tidAuto = `toolu_t23_auto_${uniq()}`;
    inst.writeScript('t23-auto', [
      {
        toolCall: {
          id: tidAuto,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: '无人值守自动化子代理', prompt: '后台巡检' },
        },
        echoOutcome: true,
      },
      { say: 'T23_AUTOMATION_DONE' },
    ]);

    const createTask = await inst.api('POST', '/api/automations', {
      name: 'R344 无人值守子代理巡检',
      cwd: inst.ws,
      prompt: 'R344 巡检 R344_SCRIPT:t23-auto',
      scheduleType: 'cron',
      cronExpr: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      permissionMode: 'bypassPermissions',
      confirmBypass: true,
      enabled: false,
    });
    assert.equal(createTask.status, 201, `创建自动化任务应 201: ${createTask.status} ${createTask.text}`);
    const taskId = createTask.body?.task?.id;
    assert.ok(taskId);

    const runTrig = await inst.api('POST', `/api/automations/${encodeURIComponent(taskId)}/run`, {});
    assert.ok([200, 201, 202].includes(runTrig.status), `手动触发自动化应成功: ${runTrig.status} ${runTrig.text}`);
    const runId = runTrig.body?.run?.id;
    assert.ok(runId);

    const finishedRun = await waitFor(async () => {
      const r = await inst.api('GET', `/api/automations/runs?taskId=${encodeURIComponent(taskId)}`);
      if (r.status !== 200) return null;
      const runs = Array.isArray(r.body) ? r.body : (r.body?.runs || []);
      const hit = runs.find((x) => x.id === runId);
      if (!hit) return null;
      return ['succeeded', 'failed', 'timed_out', 'cancelled', 'error'].includes(hit.status) ? hit : null;
    }, 20_000, 100);
    assert.ok(finishedRun, '无人值守自动化任务必须在超时内结束，绝不可因人工审批卡死');
    assert.notEqual(finishedRun.status, 'timed_out', `自动化任务不得超时卡死: ${JSON.stringify(finishedRun)}`);
    assert.equal(
      ws.msgs.filter((m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn').length,
      0,
      '无人值守自动化任务绝不得弹出子代理审批卡',
    );
    assert.deepEqual(await inst.getPendingPermissions(), []);

    // ② 受控内部代发回合（POST /api/chat/btw 旁问，无工具受控回合）
    const sidBtw = crypto.randomUUID();
    inst.seedSession(sidBtw, 'T23 受控回合宿主会话');
    const tidBtw = `toolu_t23_btw_${uniq()}`;
    inst.writeScript('t23-btw', [
      {
        toolCall: {
          id: tidBtw,
          name: 'Agent',
          input: { subagent_type: 'Explore', description: '受控内部回合尝试派子代理', prompt: '不应突破白名单' },
        },
        echoOutcome: true,
      },
      { say: 'T23_BTW_DONE' },
    ]);

    const btwRes = await inst.api('POST', '/api/chat/btw', {
      sessionId: sidBtw,
      cwd: inst.ws,
      question: '顺便问一句 R344_SCRIPT:t23-btw',
      prompt: '顺便问一句 R344_SCRIPT:t23-btw',
      message: '顺便问一句 R344_SCRIPT:t23-btw',
    }, { timeoutMs: 20_000 });
    assert.ok(btwRes.status < 500, `受控内部回合 /api/chat/btw 不应 500 崩溃: ${btwRes.status} ${btwRes.text}`);

    await sleep(300);
    assert.equal(
      ws.msgs.filter((m) => m?.type === 'permission:request' && m.request?.kind === 'subagent_spawn').length,
      0,
      '受控内部回合绝不得弹出子代理审批卡',
    );
    assert.deepEqual(await inst.getPendingPermissions(), [], '受控内部回合结束后 pending 必须为空');
    assert.equal(
      inst.readCliLogs().some((r) => r.kind === 'subagent_started' && r.toolUseId === tidBtw),
      false,
      '受控内部回合绝不得突破工具白名单启动子代理',
    );
  } finally {
    ws.close();
    await inst.stop();
  }
});
