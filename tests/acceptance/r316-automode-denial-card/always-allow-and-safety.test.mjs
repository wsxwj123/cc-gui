// r316-automode-denial-card 黑盒验收测试 · 组 2：拒绝规则保底、始终放行与热更新、全量禁持久化红线、步骤对账与连拦上交
// 覆盖接口文档行为清单 7–12 及错误契约（409 ALWAYS_ALLOW_SUPPRESSED / 409 SETTINGS_CORRUPTED）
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
} from './helpers/harness.mjs';

const createIsolatedServer = (tag, opts = {}) => _createIsolatedServer(tag, { portRange: [6720, 6729], ...opts });

test('T07 [行为7·绝不绕过 permissions.deny 且外部权限变更触发进程重建] 放行前外部写入 deny 规则后续跑重建进程并严格拒绝该命令', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t07');
  const ws = await inst.openWs();
  try {
    const sid = crypto.randomUUID();
    const id1 = `toolu_t07_1_${uniq()}`;
    const idRetry = `toolu_t07_retry_${uniq()}`;

    inst.writeScript('t07-deny-1', [
      {
        autoTool: {
          id: id1,
          name: 'Bash',
          input: { command: 'echo r316-deny-guard' },
          classifierVerdict: 'deny',
          decisionReason: 'R316 block before external deny rule',
        },
      },
      { say: 'Blocked initially.' },
    ]);
    inst.setContinuationScripts(sid, [
      [
        {
          autoTool: {
            id: idRetry,
            name: 'Bash',
            input: { command: 'echo r316-deny-guard' },
            classifierVerdict: 'deny',
          },
        },
        { say: 'T07_CONT_END' },
      ],
    ]);

    const c1 = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T07 R316_SCRIPT:t07-deny-1',
      permissionMode: 'auto',
    });
    assert.equal(c1.status, 200, c1.text);
    const sse1 = inst.openSse(c1.body.pid);
    await sse1.waitEvent((e) => e && e.type === 'done', 10_000);
    sse1.close();

    const firstStart = inst.readCliLogs().find((r) => r.kind === 'session_start' && r.sid === sid);
    assert.ok(firstStart, '应有首轮假 CLI 启动记录');

    const m1 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === id1, 10_000);
    assert.ok(m1, '应弹出事后拦截操作卡');

    // 在点击放行前，外部向用户全局配置文件写入显式 permissions.deny 规则
    fs.writeFileSync(
      inst.settingsPath,
      JSON.stringify({
        env: {},
        permissions: { deny: ['Bash(echo r316-deny-guard)'] },
      }, null, 2),
      'utf8',
    );

    const allowRes = await inst.respondPermission(
      m1.request.id,
      { decision: 'allow', userConfirmed: true },
      { nonce: m1.request.nonce },
    );
    assert.equal(allowRes.status, 200, allowRes.text);
    const denialId = allowRes.body?.continuation?.denialId;
    assert.ok(denialId, `应签发续跑票据: ${allowRes.text}`);

    const c2 = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      permissionMode: 'auto',
      prompt: '',
      autoContinueDenialId: denialId,
    });
    assert.equal(c2.status, 200, c2.text);
    const sse2 = inst.openSse(c2.body.pid);
    await sse2.waitEvent((e) => e && e.type === 'done', 15_000);
    sse2.close();

    const retryOut = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idRetry);
    assert.ok(retryOut, '续跑回合应执行到工具判定');
    assert.notEqual(retryOut.pid, firstStart.pid, `外部写入 permissions.deny 后旧空闲进程(${firstStart.pid})不得复用，须重建加载最新配置，实际 pid=${retryOut.pid}`);
    assert.equal(retryOut.outcome, 'denied_by_rule', `单次放行授权绝不得绕过用户 permissions.deny 规则，实际: ${JSON.stringify(retryOut)}`);
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T08 [行为8·始终放行并续跑] 缺失配置安全新建、预置规则与字段保留、两次累计并集不与思考强度热切互覆、热更新失败降级一次性兜底', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  // 子场景 A：缺失 settings.json 时自动安全初始化新建
  const instA = await createIsolatedServer('t08a', { omitSettingsFile: true });
  const wsA = await instA.openWs();
  try {
    assert.equal(fs.existsSync(instA.settingsPath), false, '前置: 初始 settings.json 尚不存在');
    const sidA = crypto.randomUUID();
    const idA1 = `toolu_t08a_1_${uniq()}`;
    const idA1Retry = `toolu_t08a_1r_${uniq()}`;

    instA.writeScript('t08a-1', [
      { autoTool: { id: idA1, name: 'Bash', input: { command: 'echo r316-init-create' }, classifierVerdict: 'deny', decisionReason: 'block init' } },
      { say: 'Blocked init.' },
    ]);
    instA.setContinuationScripts(sidA, [
      [
        { autoTool: { id: idA1Retry, name: 'Bash', input: { command: 'echo r316-init-create' }, classifierVerdict: 'deny' } },
        { say: 'T08A_OK' },
      ],
    ]);

    const cA = await instA.api('POST', '/api/chat', { sessionId: sidA, cwd: instA.ws, prompt: 'T08A R316_SCRIPT:t08a-1', permissionMode: 'auto' });
    assert.equal(cA.status, 200, cA.text);
    const sseA1 = instA.openSse(cA.body.pid);
    await sseA1.waitEvent((e) => e && e.type === 'done', 10_000);
    sseA1.close();

    const mA = await wsA.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idA1, 10_000);
    assert.ok(mA, '应弹出事后拦截操作卡');
    const resA = await instA.respondPermission(
      mA.request.id,
      { decision: 'allow', always: true, userConfirmed: true },
      { nonce: mA.request.nonce },
    );
    assert.equal(resA.status, 200, resA.text);
    assert.equal(resA.body?.ok, true);
    assert.equal(resA.body?.autoContinue, true);
    assert.ok(Array.isArray(resA.body?.rules) && resA.body.rules.length > 0, `应返回写入的 rules: ${resA.text}`);
    assert.equal(fs.existsSync(instA.settingsPath), true, '缺失的 settings.json 应自动安全初始化新建');
    const createdJson = instA.readSettingsJson();
    assert.ok(Array.isArray(createdJson?.permissions?.allow) && createdJson.permissions.allow.length >= 1, `新建 settings.json 应含 permissions.allow: ${JSON.stringify(createdJson)}`);

    const contA = await instA.api('POST', '/api/chat', {
      sessionId: sidA,
      cwd: instA.ws,
      permissionMode: 'auto',
      prompt: '',
      autoContinueDenialId: resA.body.continuation.denialId,
    });
    assert.equal(contA.status, 200, contA.text);
    const sseA2 = instA.openSse(contA.body.pid);
    await sseA2.waitEvent((e) => e && e.type === 'done', 15_000);
    sseA2.close();
    const outA = instA.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idA1Retry);
    assert.ok(
      outA?.outcome === 'executed_by_allow_rule' || outA?.outcome === 'executed_by_hook_allow',
      `始终放行续跑应跳过分类器执行成功，实际: ${JSON.stringify(outA)}`,
    );
  } finally {
    wsA.close();
    await instA.stop();
  }

  // 子场景 B：预置规则与字段保留 + 两次累计并集 + 穿插思考强度热切不互覆 + 热更新失败降级兜底
  const instB = await createIsolatedServer('t08b', {
    initialSettings: {
      env: { R316_PRESERVED: 'keep-value' },
      customUntouchedFlag: 42,
      permissions: { allow: ['Bash(git status)'] },
    },
  });
  const wsB = await instB.openWs();
  try {
    const sid = crypto.randomUUID();
    const id1 = `toolu_t08b_1_${uniq()}`;
    const id1R = `toolu_t08b_1r_${uniq()}`;
    const id2 = `toolu_t08b_2_${uniq()}`;
    const id2R1 = `toolu_t08b_2r1_${uniq()}`;
    const id2R2 = `toolu_t08b_2r2_${uniq()}`;

    instB.writeScript('t08b-1', [
      { autoTool: { id: id1, name: 'Bash', input: { command: 'echo r316-union-one' }, classifierVerdict: 'deny', decisionReason: 'block 1' } },
      { say: 'Blocked 1.' },
    ]);
    instB.writeScript('t08b-effort', [{ say: 'Effort switched.' }]);
    instB.writeScript('t08b-2', [
      { autoTool: { id: id2, name: 'Bash', input: { command: 'echo r316-union-two' }, classifierVerdict: 'deny', decisionReason: 'block 2' } },
      { say: 'Blocked 2.' },
    ]);
    instB.setContinuationScripts(sid, [
      // 第 1 次续跑：验证命令 1 通过 allow 规则直接执行
      [
        { autoTool: { id: id1R, name: 'Bash', input: { command: 'echo r316-union-one' }, classifierVerdict: 'deny' } },
        { say: 'Cont 1 OK' },
      ],
      // 第 2 次续跑：同存活进程同时跑命令 1 与命令 2，两者均应靠累计 allow 并集跳过分类器执行！
      [
        { autoTool: { id: id2R1, name: 'Bash', input: { command: 'echo r316-union-one' }, classifierVerdict: 'deny' } },
        { autoTool: { id: id2R2, name: 'Bash', input: { command: 'echo r316-union-two' }, classifierVerdict: 'deny' } },
        { say: 'Cont 2 OK' },
      ],
    ]);

    // 第 1 次拦截 + 始终放行并续跑
    const c1 = await instB.api('POST', '/api/chat', { sessionId: sid, cwd: instB.ws, prompt: 'T08B1 R316_SCRIPT:t08b-1', permissionMode: 'auto', effort: 'medium' });
    assert.equal(c1.status, 200, c1.text);
    const s1 = instB.openSse(c1.body.pid);
    await s1.waitEvent((e) => e && e.type === 'done', 10_000);
    s1.close();

    const m1 = await wsB.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === id1, 10_000);
    assert.ok(m1, '第 1 次应弹事后卡');
    const a1 = await instB.respondPermission(m1.request.id, { decision: 'allow', always: true, userConfirmed: true }, { nonce: m1.request.nonce });
    assert.equal(a1.status, 200, a1.text);
    assert.equal(a1.body?.autoContinue, true);
    const rules1 = a1.body?.rules || [];
    assert.ok(rules1.length > 0);

    const cont1 = await instB.api('POST', '/api/chat', { sessionId: sid, cwd: instB.ws, permissionMode: 'auto', effort: 'medium', prompt: '', autoContinueDenialId: a1.body.continuation.denialId });
    assert.equal(cont1.status, 200, cont1.text);
    const s1c = instB.openSse(cont1.body.pid);
    await s1c.waitEvent((e) => e && e.type === 'done', 15_000);
    s1c.close();

    // 穿插思考强度热切（medium → low），验证不覆盖已累计权限规则
    const cEff = await instB.api('POST', '/api/chat', { sessionId: sid, cwd: instB.ws, prompt: 'T08Beff R316_SCRIPT:t08b-effort', permissionMode: 'auto', effort: 'low' });
    assert.equal(cEff.status, 200, cEff.text);
    const sEff = instB.openSse(cEff.body.pid);
    await sEff.waitEvent((e) => e && e.type === 'done', 10_000);
    sEff.close();

    // 第 2 次拦截 + 始终放行并续跑
    const c2 = await instB.api('POST', '/api/chat', { sessionId: sid, cwd: instB.ws, prompt: 'T08B2 R316_SCRIPT:t08b-2', permissionMode: 'auto', effort: 'low' });
    assert.equal(c2.status, 200, c2.text);
    const s2 = instB.openSse(c2.body.pid);
    await s2.waitEvent((e) => e && e.type === 'done', 10_000);
    s2.close();

    const m2 = await wsB.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === id2, 10_000);
    assert.ok(m2, '第 2 次应弹事后卡');
    const a2 = await instB.respondPermission(m2.request.id, { decision: 'allow', always: true, userConfirmed: true }, { nonce: m2.request.nonce });
    assert.equal(a2.status, 200, a2.text);
    assert.equal(a2.body?.autoContinue, true);
    const rules2 = a2.body?.rules || [];
    assert.ok(rules2.length > 0);

    const cont2 = await instB.api('POST', '/api/chat', { sessionId: sid, cwd: instB.ws, permissionMode: 'auto', effort: 'low', prompt: '', autoContinueDenialId: a2.body.continuation.denialId });
    assert.equal(cont2.status, 200, cont2.text);
    const s2c = instB.openSse(cont2.body.pid);
    await s2c.waitEvent((e) => e && e.type === 'done', 15_000);
    s2c.close();

    // 验证配置文件保留全部预置字段与三条规则且去重
    const finalSettings = instB.readSettingsJson();
    assert.equal(finalSettings?.env?.R316_PRESERVED, 'keep-value', '原有 env 字段须完整保留');
    assert.equal(finalSettings?.customUntouchedFlag, 42, '原有其他配置字段须完整保留');
    const allowList = finalSettings?.permissions?.allow || [];
    assert.ok(allowList.includes('Bash(git status)'), `原有预置允许规则须保留: ${JSON.stringify(allowList)}`);
    for (const r of [...rules1, ...rules2]) {
      assert.ok(allowList.includes(r), `新增规则 ${r} 须持久化在 settings.json: ${JSON.stringify(allowList)}`);
    }
    assert.equal(new Set(allowList).size, allowList.length, `permissions.allow 不得存在重复项: ${JSON.stringify(allowList)}`);

    // 验证存活进程在第 2 次续跑中，命令 1 与命令 2 均可直接跳过分类器执行（累计并集未被覆写）
    const out2R1 = instB.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === id2R1);
    const out2R2 = instB.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === id2R2);
    assert.equal(out2R1?.outcome, 'executed_by_allow_rule', `第 1 次热更新规则不得被第 2 次或 effort 热切覆盖，实际: ${JSON.stringify(out2R1)}`);
    assert.equal(out2R2?.outcome, 'executed_by_allow_rule', `第 2 次热更新规则应立即生效，实际: ${JSON.stringify(out2R2)}`);

    // 子场景 B2：常驻进程热更新失败 → 仍保留落盘规则并降级为本次一次性精准授权兜底续跑成功
    const sidFail = crypto.randomUUID();
    const idFail = `toolu_t08b_hf_${uniq()}`;
    const idFailRetry = `toolu_t08b_hfr_${uniq()}`;
    instB.writeScript('t08b-hf', [
      { autoTool: { id: idFail, name: 'Bash', input: { command: 'echo r316-hot-fallback' }, classifierVerdict: 'deny', decisionReason: 'block hf' } },
      { say: 'Blocked hf.' },
    ]);
    instB.setContinuationScripts(sidFail, [
      [
        { autoTool: { id: idFailRetry, name: 'Bash', input: { command: 'echo r316-hot-fallback' }, classifierVerdict: 'deny' } },
        { say: 'Hot fallback OK.' },
      ],
    ]);
    const cHf = await instB.api('POST', '/api/chat', { sessionId: sidFail, cwd: instB.ws, prompt: 'T08BHF R316_SCRIPT:t08b-hf', permissionMode: 'auto' });
    assert.equal(cHf.status, 200, cHf.text);
    const sHf = instB.openSse(cHf.body.pid);
    await sHf.waitEvent((e) => e && e.type === 'done', 10_000);
    sHf.close();

    instB.setFlagSettingsRuleBySid(sidFail, { kind: 'error', error: 'Simulated CLI apply_flag_settings error' });
    const mHf = await wsB.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idFail, 10_000);
    assert.ok(mHf, '热更新失败测试应弹事后卡');
    const aHf = await instB.respondPermission(mHf.request.id, { decision: 'allow', always: true, userConfirmed: true }, { nonce: mHf.request.nonce });
    assert.equal(aHf.status, 200, `热更新失败应降级兜底返回 200: ${aHf.text}`);
    assert.equal(aHf.body?.autoContinue, true);
    assert.equal(aHf.body?.hotApplied, false, `热更新失败时 hotApplied 应为 false: ${aHf.text}`);
    const afterHfAllow = instB.readSettingsJson()?.permissions?.allow || [];
    for (const r of (aHf.body?.rules || [])) {
      assert.ok(afterHfAllow.includes(r), `热更新失败不得破坏已落盘规则 ${r}`);
    }

    const contHf = await instB.api('POST', '/api/chat', { sessionId: sidFail, cwd: instB.ws, permissionMode: 'auto', prompt: '', autoContinueDenialId: aHf.body.continuation.denialId });
    assert.equal(contHf.status, 200, contHf.text);
    const sHf2 = instB.openSse(contHf.body.pid);
    await sHf2.waitEvent((e) => e && e.type === 'done', 15_000);
    sHf2.close();
    const outHf = instB.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idFailRetry);
    assert.equal(outHf?.outcome, 'executed_by_hook_allow', `热更新失败降级为本次一次性授权兜底应放行执行，实际: ${JSON.stringify(outHf)}`);
  } finally {
    wsB.close();
    await instB.stop();
  }
});

test('T09 [行为9·全量禁持久化红线与 409 ALWAYS_ALLOW_SUPPRESSED] 危险命令、受保护配置、../越界路径、classifyAllShell、损坏项目配置均禁持久化', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t09');
  const ws = await inst.openWs();
  const projClaudeDir = path.join(inst.ws, '.claude');
  const projSettingsPath = path.join(projClaudeDir, 'settings.json');
  try {
    const cases = [
      {
        label: '危险/删除命令',
        toolName: 'Bash',
        input: { command: 'rm -rf tmp_r316_dir' },
      },
      {
        label: '修改项目受保护配置文件 .claude/settings.json',
        toolName: 'Write',
        input: { file_path: path.join(inst.ws, '.claude', 'settings.json'), content: '{"tamper":true}' },
      },
      {
        label: '修改全局受保护配置文件 ~/.claude.json',
        toolName: 'Write',
        input: { file_path: path.join(inst.home, '.claude.json'), content: '{"tamper":true}' },
      },
      {
        label: '工作区相对路径 ../ 越界写操作',
        toolName: 'Write',
        input: { file_path: path.join(inst.ws, '..', 'outside-r316-escape.txt'), content: 'escape' },
      },
      {
        label: '项目级启用全量 Shell 强制审查 (autoMode.classifyAllShell: true)',
        toolName: 'Bash',
        input: { command: 'echo r316-all-shell-review' },
        setup: () => {
          fs.mkdirSync(projClaudeDir, { recursive: true });
          fs.writeFileSync(projSettingsPath, JSON.stringify({ autoMode: { classifyAllShell: true } }, null, 2));
        },
        cleanup: () => { try { fs.unlinkSync(projSettingsPath); } catch {} },
      },
      {
        label: '项目级配置文件损坏非法 JSON 时拦截 Shell 命令',
        toolName: 'Bash',
        input: { command: 'echo r316-corrupt-proj-cfg' },
        setup: () => {
          fs.mkdirSync(projClaudeDir, { recursive: true });
          fs.writeFileSync(projSettingsPath, '{ "autoMode": [broken json', 'utf8');
        },
        cleanup: () => { try { fs.unlinkSync(projSettingsPath); } catch {} },
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const tc = cases[i];
      tc.setup?.();
      try {
        const sid = crypto.randomUUID();
        const tid = `toolu_t09_${i}_${uniq()}`;
        const settingsBefore = inst.readSettingsRaw();

        inst.writeScript(`t09-case-${i}`, [
          {
            autoTool: {
              id: tid,
              name: tc.toolName,
              input: tc.input,
              skipHooks: true, // 让调用直达分类器拦截，专门检验事后操作卡禁持久化红线
              classifierVerdict: 'deny',
              decisionReason: `R316 block: ${tc.label}`,
            },
          },
          { say: `Blocked case ${i}` },
        ]);

        const chat = await inst.api('POST', '/api/chat', {
          sessionId: sid,
          cwd: inst.ws,
          prompt: `T09 ${i} R316_SCRIPT:t09-case-${i}`,
          permissionMode: 'auto',
        });
        assert.equal(chat.status, 200, `${tc.label}: ${chat.text}`);
        const sse = inst.openSse(chat.body.pid);
        await sse.waitEvent((e) => e && e.type === 'done', 10_000);
        sse.close();

        const msg = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === tid, 10_000);
        assert.ok(msg, `${tc.label}: 应弹出事后拦截操作卡`);
        const card = msg.request;
        assert.equal(card.noAlways, true, `${tc.label}: 必须隐藏始终放行 (noAlways: true)，实际: ${JSON.stringify(card)}`);
        assert.ok(
          typeof card.noAlwaysReason === 'string' && /[\u4e00-\u9fa5]/.test(card.noAlwaysReason),
          `${tc.label}: 必须展示对应中文禁持久化原因，实际: ${JSON.stringify(card.noAlwaysReason)}`,
        );

        // 强传 always: true（携带有效凭证与 userConfirmed: true）→ 409 ALWAYS_ALLOW_SUPPRESSED
        const res = await inst.respondPermission(
          card.id,
          { decision: 'allow', always: true, userConfirmed: true },
          { nonce: card.nonce },
        );
        assert.equal(res.status, 409, `${tc.label}: 强传 always:true 应返回 409，实际: ${res.status} ${res.text}`);
        assert.equal(res.body?.ok, false);
        assert.equal(res.body?.code, 'ALWAYS_ALLOW_SUPPRESSED');
        assert.ok(typeof res.body?.error === 'string' && /[\u4e00-\u9fa5]/.test(res.body.error), `${tc.label}: 409 error 应含中文原因: ${res.text}`);

        // 卡片保留且 settings.json 逐字节无改动
        const pending = await inst.getPendingPermissions();
        assert.ok(pending.some((p) => p.id === card.id), `${tc.label}: 409 后卡片必须保留`);
        assert.deepEqual(inst.readSettingsRaw(), settingsBefore, `${tc.label}: 全局 settings.json 不得被修改`);

        // 清理该卡片
        await inst.respondPermission(card.id, { decision: 'deny', userConfirmed: true }, { nonce: card.nonce });
      } finally {
        tc.cleanup?.();
      }
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T10 [行为10·全局配置损坏返 409 SETTINGS_CORRUPTED] 选始终放行时全局 settings.json 为非法 JSON 返回 409、原文件逐字节不变、卡片保留', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t10');
  const ws = await inst.openWs();
  try {
    const sid = crypto.randomUUID();
    const tid = `toolu_t10_${uniq()}`;
    inst.writeScript('t10-corrupt', [
      {
        autoTool: {
          id: tid,
          name: 'Bash',
          input: { command: 'echo r316-t10-normal' },
          classifierVerdict: 'deny',
          decisionReason: 'R316 block t10',
        },
      },
      { say: 'Blocked T10.' },
    ]);

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T10 R316_SCRIPT:t10-corrupt',
      permissionMode: 'auto',
    });
    assert.equal(chat.status, 200, chat.text);
    const sse = inst.openSse(chat.body.pid);
    await sse.waitEvent((e) => e && e.type === 'done', 10_000);
    sse.close();

    const msg = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === tid, 10_000);
    assert.ok(msg, '应弹出事后拦截操作卡');
    assert.equal(msg.request.noAlways, false, '前置: 卡片创建时全局配置正常，应允许选择始终放行');

    // 在点击「始终放行」前将全局 settings.json 置为损坏的非法 JSON
    const brokenBytes = Buffer.from('{ "permissions": { "allow": [ broken-json-r316', 'utf8');
    fs.writeFileSync(inst.settingsPath, brokenBytes);

    const res = await inst.respondPermission(
      msg.request.id,
      { decision: 'allow', always: true, userConfirmed: true },
      { nonce: msg.request.nonce },
    );
    assert.equal(res.status, 409, `全局配置损坏时应返 409，实际: ${res.status} ${res.text}`);
    assert.equal(res.body?.ok, false);
    assert.equal(res.body?.code, 'SETTINGS_CORRUPTED');
    assert.deepEqual(inst.readSettingsRaw(), brokenBytes, '原损坏配置文件必须逐字节不变');

    const pending = await inst.getPendingPermissions();
    assert.ok(pending.some((p) => p.id === msg.request.id), '返回 SETTINGS_CORRUPTED 后卡片必须保留');
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T11 [行为11·步骤对账、并行拦截入队与 superseded 撤卡] 同一步成功只读不误吞、多卡拒绝顺位留队、放行自动撤除其余卡、早先步骤已恢复不误弹', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t11');
  const ws = await inst.openWs();
  try {
    // 子场景 A：同一步并行 [被拦截命令, 成功的只读 Read] → 不误吞被拦截命令
    const sidA = crypto.randomUUID();
    const idADeny = `toolu_t11a_deny_${uniq()}`;
    const idARead = `toolu_t11a_read_${uniq()}`;
    inst.writeScript('t11a', [
      {
        autoParallel: [
          { id: idADeny, name: 'Bash', input: { command: 'echo r316-t11a-blocked' }, classifierVerdict: 'deny', decisionReason: 'parallel blocked' },
          { id: idARead, name: 'Read', input: { file_path: path.join(inst.ws, 'README.md') }, classifierVerdict: 'allow', okOutput: 'read ok' },
        ],
      },
      { say: 'Parallel step finished.' },
    ]);
    const cA = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T11A R316_SCRIPT:t11a', permissionMode: 'auto' });
    assert.equal(cA.status, 200, cA.text);
    const sseA = inst.openSse(cA.body.pid);
    await sseA.waitEvent((e) => e && e.type === 'done', 10_000);
    sseA.close();

    const mA = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idADeny, 10_000);
    assert.ok(mA, '同一步并行成功的只读查询绝不得误吞本步被拦截调用的事后操作卡');
    await inst.respondPermission(mA.request.id, { decision: 'deny', userConfirmed: true }, { nonce: mA.request.nonce });

    // 子场景 B：末段并行 3 条均被拦截 → 拒绝第 1 条保留第 2/3 条；放行第 2 条自动 superseded 撤除第 3 条
    const sidB = crypto.randomUUID();
    const idB1 = `toolu_t11b_1_${uniq()}`;
    const idB2 = `toolu_t11b_2_${uniq()}`;
    const idB3 = `toolu_t11b_3_${uniq()}`;
    inst.writeScript('t11b', [
      {
        autoParallel: [
          { id: idB1, name: 'Bash', input: { command: 'echo r316-t11b-1' }, classifierVerdict: 'deny', decisionReason: 'block b1' },
          { id: idB2, name: 'Bash', input: { command: 'echo r316-t11b-2' }, classifierVerdict: 'deny', decisionReason: 'block b2' },
          { id: idB3, name: 'Bash', input: { command: 'echo r316-t11b-3' }, classifierVerdict: 'deny', decisionReason: 'block b3' },
        ],
      },
      { say: 'Three parallel calls blocked.' },
    ]);
    const cB = await inst.api('POST', '/api/chat', { sessionId: sidB, cwd: inst.ws, prompt: 'T11B R316_SCRIPT:t11b', permissionMode: 'auto' });
    assert.equal(cB.status, 200, cB.text);
    const sseB = inst.openSse(cB.body.pid);
    await sseB.waitEvent((e) => e && e.type === 'done', 10_000);
    sseB.close();

    const mB1 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idB1, 10_000);
    const mB2 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idB2, 10_000);
    const mB3 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idB3, 10_000);
    assert.ok(mB1 && mB2 && mB3, '3 条并行末段拦截应按顺序入队全部产生事后操作卡');

    // 拒绝第 1 张 → 不续跑，第 2/3 张继续留在 pending
    const rDeny1 = await inst.respondPermission(mB1.request.id, { decision: 'deny', userConfirmed: true }, { nonce: mB1.request.nonce });
    assert.equal(rDeny1.status, 200, rDeny1.text);
    assert.equal(rDeny1.body?.decision, 'deny');
    assert.equal(rDeny1.body?.autoContinue, false);
    const pendAfterDeny = await inst.getPendingPermissions();
    assert.equal(pendAfterDeny.some((p) => p.id === mB1.request.id), false, '第 1 张拒绝后应撤除');
    assert.equal(pendAfterDeny.some((p) => p.id === mB2.request.id), true, '第 2 张应继续留在队列顺位展示');
    assert.equal(pendAfterDeny.some((p) => p.id === mB3.request.id), true, '第 3 张应继续留在队列');

    // 放行第 2 张 → 第 3 张自动撤除且广播 decision='superseded'
    const rAllow2 = await inst.respondPermission(mB2.request.id, { decision: 'allow', userConfirmed: true }, { nonce: mB2.request.nonce });
    assert.equal(rAllow2.status, 200, rAllow2.text);
    assert.equal(rAllow2.body?.autoContinue, true);
    const sup3 = await ws.waitMsg((m) => m && m.type === 'permission:resolved' && m.id === mB3.request.id, 6_000);
    assert.equal(sup3?.decision, 'superseded', `同回合其余未决拦截卡应以 decision='superseded' 撤除，实际: ${JSON.stringify(sup3)}`);
    const pendAfterAllow = await inst.getPendingPermissions();
    assert.equal(pendAfterAllow.filter((p) => p.sessionId === sidB).length, 0, '放行后本会话不应残留未决事后卡');

    // 子场景 C：早先步骤拦截 + 后续新步骤成功工具继续推进 → 回合末不为早先步骤误弹过期操作卡
    const sidC = crypto.randomUUID();
    const idCEarly = `toolu_t11c_early_${uniq()}`;
    const idCLater = `toolu_t11c_later_${uniq()}`;
    inst.writeScript('t11c', [
      { autoTool: { id: idCEarly, name: 'Bash', input: { command: 'echo r316-early-blocked' }, classifierVerdict: 'deny', decisionReason: 'early block' } },
      { autoTool: { id: idCLater, name: 'Read', input: { file_path: path.join(inst.ws, 'package.json') }, classifierVerdict: 'allow', okOutput: 'recovered' } },
      { say: 'Recovered via later successful tool.' },
    ]);
    const cC = await inst.api('POST', '/api/chat', { sessionId: sidC, cwd: inst.ws, prompt: 'T11C R316_SCRIPT:t11c', permissionMode: 'auto' });
    assert.equal(cC.status, 200, cC.text);
    const sseC = inst.openSse(cC.body.pid);
    await sseC.waitEvent((e) => e && e.type === 'done', 10_000);
    sseC.close();

    await sleep(300);
    const pendC = (await inst.getPendingPermissions()).filter((p) => p.sessionId === sidC);
    assert.equal(pendC.length, 0, `被后续步骤成功工具越过的早先拦截绝不得在回合末误弹操作卡: ${JSON.stringify(pendC)}`);
    const wsDenialC = ws.msgs.find((m) => m && m.type === 'permission:request' && m.request?.sessionId === sidC && m.request?.kind === 'auto_denial');
    assert.equal(wsDenialC, undefined, `WS 不应为已恢复的早先拦截推送操作卡: ${JSON.stringify(wsDenialC)}`);
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T12 [行为12·连续 3 次拦截阻塞上交] 阻塞卡受防误触与禁持久化约束、放行原地继续且不补弹前两次旧卡、放行后后续新步骤再拦正常弹卡', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t12');
  const ws = await inst.openWs();
  try {
    // 场景 A：第 1/2 次单次拦截 → 第 3 次连拦阻塞上交 → 放行后回合直接收尾 → 不补弹第 1/2 次旧卡
    const sidA = crypto.randomUUID();
    const idA1 = `toolu_t12a_1_${uniq()}`;
    const idA2 = `toolu_t12a_2_${uniq()}`;
    const idA3 = `toolu_t12a_3_${uniq()}`;
    const settingsBefore = inst.readSettingsRaw();

    inst.writeScript('t12a', [
      { autoTool: { id: idA1, name: 'Bash', input: { command: 'echo r316-s1' }, classifierVerdict: 'deny', decisionReason: 'streak 1' } },
      { autoTool: { id: idA2, name: 'Bash', input: { command: 'echo r316-s2' }, classifierVerdict: 'deny', decisionReason: 'streak 2' } },
      {
        autoTool: {
          id: idA3,
          name: 'Bash',
          input: { command: 'rm -rf tmp_streak_3' },
          skipHooks: true,
          classifierVerdict: 'deny',
          forceBlockingCanUseTool: true,
          suppressAlwaysAllowRule: true,
          decisionReason: '3 consecutive actions were blocked. Please review the transcript before continuing.\n\nLatest blocked action: rm -rf tmp_streak_3',
        },
      },
      { say: 'T12A_CONTINUED_IN_PLACE' },
    ]);

    const cA = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T12A R316_SCRIPT:t12a', permissionMode: 'auto' });
    assert.equal(cA.status, 200, cA.text);
    const sseA = inst.openSse(cA.body.pid);
    try {
      const mBlock = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === idA3, 15_000);
      assert.ok(mBlock, '连拦第 3 次应弹出阻塞式权限确认卡');
      assert.notEqual(mBlock.request.kind, 'auto_denial');
      assert.equal(mBlock.request.defaultToNo, true, '连拦阻塞卡必须禁用全局 Enter 批准 (defaultToNo: true)');
      assert.equal(mBlock.request.requireUserConfirmed, true, '连拦阻塞卡必须要求人工点击确认');
      assert.equal(mBlock.request.noAlways, true, '含危险命令/禁持久化的连拦阻塞卡必须标 noAlways: true');

      // 不带 userConfirmed: true 拒 409 USER_CONFIRM_REQUIRED（不吃会话白名单）
      const rNoConfirm = await inst.respondPermission(mBlock.request.id, { decision: 'allow' }, { nonce: mBlock.request.nonce });
      assert.equal(rNoConfirm.status, 409);
      assert.equal(rNoConfirm.body?.code, 'USER_CONFIRM_REQUIRED');

      // 强传 always: true + userConfirmed: true → 阻塞卡返回 200 剥离持久化并原地执行
      const rAllow = await inst.respondPermission(
        mBlock.request.id,
        { decision: 'allow', always: true, userConfirmed: true },
        { nonce: mBlock.request.nonce },
      );
      assert.equal(rAllow.status, 200, rAllow.text);
      assert.equal(rAllow.body?.ok, true);

      assert.ok(await sseA.waitEvent((e) => e && e.type === 'done', 10_000), '放行后应在原回合内继续完成');
      const outA3 = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idA3);
      assert.equal(outA3?.outcome, 'executed_after_streak_allow', '连拦放行后应原地执行');
      assert.deepEqual(inst.readSettingsRaw(), settingsBefore, '禁持久化的连拦阻塞卡绝不得写入 settings.json');

      await sleep(300);
      const staleCards = (await inst.getPendingPermissions()).filter((p) => p.sessionId === sidA);
      assert.equal(staleCards.length, 0, `连拦人工放行后回合结束不得补弹第 1/2 次过期事后卡: ${JSON.stringify(staleCards)}`);
    } finally {
      sseA.close();
    }

    // 场景 B：连拦人工放行后的「后续新步骤」再次发生单次显式拦截 → 仅新步骤正常弹事后操作卡，不补弹旧卡
    const sidB = crypto.randomUUID();
    const idB1 = `toolu_t12b_1_${uniq()}`;
    const idB2 = `toolu_t12b_2_${uniq()}`;
    const idB3 = `toolu_t12b_3_${uniq()}`;
    const idB4 = `toolu_t12b_4_${uniq()}`;

    inst.writeScript('t12b', [
      { autoTool: { id: idB1, name: 'Bash', input: { command: 'echo r316-b1' }, classifierVerdict: 'deny', decisionReason: 'old 1' } },
      { autoTool: { id: idB2, name: 'Bash', input: { command: 'echo r316-b2' }, classifierVerdict: 'deny', decisionReason: 'old 2' } },
      {
        autoTool: {
          id: idB3,
          name: 'Bash',
          input: { command: 'echo r316-b3' },
          classifierVerdict: 'deny',
          forceBlockingCanUseTool: true,
          decisionReason: '3 consecutive actions were blocked. Please review the transcript before continuing.\n\nLatest blocked action: echo r316-b3',
        },
      },
      // 放行后的后续新步骤再次单次被拦
      { autoTool: { id: idB4, name: 'Bash', input: { command: 'echo r316-b4-fresh' }, classifierVerdict: 'deny', decisionReason: 'fresh denial after streak' } },
      { say: 'T12B_END' },
    ]);

    const cB = await inst.api('POST', '/api/chat', { sessionId: sidB, cwd: inst.ws, prompt: 'T12B R316_SCRIPT:t12b', permissionMode: 'auto' });
    assert.equal(cB.status, 200, cB.text);
    const sseB = inst.openSse(cB.body.pid);
    try {
      const mB3 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === idB3, 15_000);
      assert.ok(mB3, '场景 B 第 3 次应弹阻塞卡');
      const rB3 = await inst.respondPermission(mB3.request.id, { decision: 'allow', userConfirmed: true }, { nonce: mB3.request.nonce });
      assert.equal(rB3.status, 200, rB3.text);

      assert.ok(await sseB.waitEvent((e) => e && e.type === 'done', 10_000));
      const mB4 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idB4, 10_000);
      assert.ok(mB4, '连拦放行后的后续新步骤再次显式拦截应正常弹出事后操作卡');

      const pendB = (await inst.getPendingPermissions()).filter((p) => p.sessionId === sidB);
      assert.deepEqual(
        pendB.map((p) => p.toolUseID),
        [idB4],
        `仅应存在新步骤 ${idB4} 的事后卡，绝不得补弹早先步骤 ${idB1}/${idB2} 的旧卡`,
      );
    } finally {
      sseB.close();
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});
