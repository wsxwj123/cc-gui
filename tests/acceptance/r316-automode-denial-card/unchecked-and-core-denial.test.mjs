// r316-automode-denial-card 黑盒验收测试 · 组 1：未检查回退、核心事后拦截卡、防篡改续跑与单次精准指纹
// 覆盖接口文档行为清单 1–6 及错误契约（403 凭证首位 / 409 USER_CONFIRM_REQUIRED / 200 剥离 always / 409 INVALID_CONTINUATION_TICKET）
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  PNG_1X1_B64,
  createIsolatedServer as _createIsolatedServer,
  sleep,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

const createIsolatedServer = (tag, opts = {}) => _createIsolatedServer(tag, { portRange: [6711, 6719], ...opts });

test('T01 [行为1·未检查回退主路径] 非无人值守初始化声明转人工确认且无新CLI标志；未检查弹卡禁持久化、允许原地执行、拒绝交由模型继续', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t01');
  const ws = await inst.openWs();
  try {
    const sid = crypto.randomUUID();
    const idAllow = `toolu_t01_allow_${uniq()}`;
    const idDeny = `toolu_t01_deny_${uniq()}`;
    const settingsBefore = inst.readSettingsRaw();

    inst.writeScript('t01-unchecked', [
      {
        autoTool: {
          id: idAllow,
          name: 'Bash',
          input: { command: 'echo r316-unchecked-allow' },
          classifierVerdict: 'unchecked',
          decisionReason: 'Upstream gateway dropped auto mode safety check',
        },
      },
      {
        autoTool: {
          id: idDeny,
          name: 'Bash',
          input: { command: 'echo r316-unchecked-deny' },
          classifierVerdict: 'unchecked',
          decisionReason: 'Upstream gateway dropped auto mode safety check',
        },
      },
      { say: 'T01_COMPLETED' },
    ]);

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T01 unchecked R316_SCRIPT:t01-unchecked',
      permissionMode: 'auto',
    });
    assert.equal(chat.status, 200, chat.text);
    const sse = inst.openSse(chat.body.pid);
    try {
      // 1) 初始化握手应声明 askWhenAutoModeCannotCheck: true 且不新增子进程命令行标志
      const initRec = await waitFor(
        () => inst.readCliLogs().find((r) => r.kind === 'initialize' && r.sid === sid),
        10_000,
      );
      assert.ok(initRec, '应收到假 CLI 记录的 initialize 握手控制帧');
      assert.equal(
        initRec.askWhenAutoModeCannotCheck,
        true,
        `非无人值守会话 initialize 必须声明 askWhenAutoModeCannotCheck: true，实际: ${JSON.stringify(initRec)}`,
      );
      const startRec = inst.readCliLogs().find((r) => r.kind === 'session_start' && r.sid === sid);
      assert.ok(startRec, '应有 session_start 记录');
      const unexpectedFlag = (startRec.argv || []).find((a) => /auto.?mode.?fallback|ask.?when.?auto|unchecked/i.test(String(a)));
      assert.equal(unexpectedFlag, undefined, `不得新增子进程命令行标志，发现: ${unexpectedFlag}`);

      // 2) 第 1 次未检查回退弹卡，校验协议字段并通过「仅本次放行」
      const wsMsg1 = await ws.waitMsg(
        (m) => m && m.type === 'permission:request' && m.request?.toolUseID === idAllow,
        15_000,
      );
      assert.ok(wsMsg1, '应收到未检查回退的 permission:request 卡片');
      const card1 = wsMsg1.request;
      assert.equal(card1.autoModeUnchecked, true, `未检查卡应标 autoModeUnchecked: true: ${JSON.stringify(card1)}`);
      assert.equal(card1.defaultToNo, true, `未检查卡应禁用 Enter 默认同意 (defaultToNo: true): ${JSON.stringify(card1)}`);
      assert.equal(card1.requireUserConfirmed, true, `未检查卡应标 requireUserConfirmed: true: ${JSON.stringify(card1)}`);
      assert.equal(card1.noAlways, true, `未检查卡应禁止始终放行 (noAlways: true): ${JSON.stringify(card1)}`);
      assert.ok(typeof card1.noAlwaysReason === 'string' && card1.noAlwaysReason.trim().length > 0, `未检查卡应提供非空禁持久化原因: ${JSON.stringify(card1)}`);
      assert.notEqual(card1.kind, 'auto_denial', '未检查回退卡为阻塞式确认卡而非事后拦截卡');

      const pending1 = await inst.getPendingPermissions();
      const found1 = pending1.find((p) => p.id === card1.id);
      assert.ok(found1, 'GET /api/permissions/pending 应包含该未检查卡');
      assert.equal(found1.autoModeUnchecked, true);

      const respAllow = await inst.respondPermission(
        card1.id,
        { decision: 'allow', userConfirmed: true },
        { nonce: card1.nonce },
      );
      assert.equal(respAllow.status, 200, respAllow.text);
      assert.equal(respAllow.body?.ok, true);

      const out1 = await waitFor(
        () => inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idAllow),
        10_000,
      );
      assert.equal(out1?.outcome, 'executed_after_unchecked_allow', `放行后工具应原地执行，实际: ${JSON.stringify(out1)}`);

      // 3) 第 2 次未检查回退弹卡，点击「拒绝」后交由模型继续完成回合
      const wsMsg2 = await ws.waitMsg(
        (m) => m && m.type === 'permission:request' && m.request?.toolUseID === idDeny,
        15_000,
      );
      assert.ok(wsMsg2, '应收到第 2 张未检查回退卡');
      const respDeny = await inst.respondPermission(
        wsMsg2.request.id,
        { decision: 'deny', userConfirmed: true },
        { nonce: wsMsg2.request.nonce },
      );
      assert.equal(respDeny.status, 200, respDeny.text);

      const out2 = await waitFor(
        () => inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idDeny),
        10_000,
      );
      assert.equal(out2?.outcome, 'denied_after_unchecked_deny', `拒绝后工具应被拒，实际: ${JSON.stringify(out2)}`);

      const doneEv = await sse.waitEvent((e) => e && e.type === 'done', 10_000);
      assert.ok(doneEv, '回合应正常完成');
      assert.ok(
        sse.events.some((e) => e.type === 'assistant' && JSON.stringify(e).includes('T01_COMPLETED')),
        '拒绝后模型应继续产出后续内容并收尾',
      );
      assert.deepEqual(inst.readSettingsRaw(), settingsBefore, '未检查回退放行/拒绝不得写入任何永久规则');
    } finally {
      sse.close();
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T02 [行为2·校验顺序与防白名单代答] 未检查回退卡缺失/错误 nonce 必首位 403，缺 userConfirmed 必 409 USER_CONFIRM_REQUIRED 且留卡', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t02');
  const ws = await inst.openWs();
  try {
    const sid = crypto.randomUUID();
    const id = `toolu_t02_${uniq()}`;
    inst.writeScript('t02-guard', [
      {
        autoTool: {
          id,
          name: 'Bash',
          input: { command: 'echo r316-t02' },
          classifierVerdict: 'unchecked',
        },
      },
      { say: 'T02_DONE' },
    ]);

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T02 guard R316_SCRIPT:t02-guard',
      permissionMode: 'auto',
    });
    assert.equal(chat.status, 200, chat.text);
    const sse = inst.openSse(chat.body.pid);
    try {
      const wsMsg = await ws.waitMsg(
        (m) => m && m.type === 'permission:request' && m.request?.toolUseID === id,
        15_000,
      );
      assert.ok(wsMsg, '应弹出未检查回退卡');
      const card = wsMsg.request;

      // 1) 缺 nonce 且同时缺 userConfirmed 且带 always:true → 必须首位返回 403
      const rNoNonce = await inst.respondPermission(card.id, { decision: 'allow', always: true });
      assert.equal(rNoNonce.status, 403, `缺 nonce 应首位拦截 403，实际: ${rNoNonce.status} ${rNoNonce.text}`);
      assert.equal(rNoNonce.body?.error, 'nonce 无效或请求已过期');

      // 2) 错误 nonce → 403
      const rBadNonce = await inst.respondPermission(
        card.id,
        { decision: 'allow', userConfirmed: true },
        { nonce: 'forged-wrong-nonce' },
      );
      assert.equal(rBadNonce.status, 403, `错误 nonce 应 403，实际: ${rBadNonce.status} ${rBadNonce.text}`);
      assert.equal(rBadNonce.body?.error, 'nonce 无效或请求已过期');

      // 3) 有效 nonce 但无 userConfirmed: true（模拟白名单或脚本自动应答）→ 409 USER_CONFIRM_REQUIRED，卡片保留
      const rAutoAllow = await inst.respondPermission(
        card.id,
        { decision: 'allow' },
        { nonce: card.nonce },
      );
      assert.equal(rAutoAllow.status, 409, `缺 userConfirmed 应 409，实际: ${rAutoAllow.status} ${rAutoAllow.text}`);
      assert.equal(rAutoAllow.body?.ok, false);
      assert.equal(rAutoAllow.body?.code, 'USER_CONFIRM_REQUIRED');

      const stillPending = await inst.getPendingPermissions();
      assert.ok(stillPending.some((p) => p.id === card.id), '403/409 拒绝后卡片必须保留等待人工点击');

      // 4) 带有效 nonce + userConfirmed: true（使用请求体 nonce 路径）→ 200 放行
      const rOk = await inst.respondPermission(
        card.id,
        { decision: 'allow', userConfirmed: true },
        { nonce: card.nonce, useHeader: false },
      );
      assert.equal(rOk.status, 200, rOk.text);
      assert.equal(rOk.body?.ok, true);
      assert.ok(await sse.waitEvent((e) => e && e.type === 'done', 10_000), '放行后回合应完结');
    } finally {
      sse.close();
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T03 [行为3·阻塞式禁持久化卡剥离 always] 对未检查回退卡与 CLI 声明 suppress_always_allow_rule 阻塞卡强传 always:true 均返 200 剥离持久化且不写 settings.json', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t03');
  const ws = await inst.openWs();
  try {
    const sid = crypto.randomUUID();
    const idUnchecked = `toolu_t03_unchk_${uniq()}`;
    const idSuppressed = `toolu_t03_supp_${uniq()}`;
    const settingsBefore = inst.readSettingsRaw();

    inst.writeScript('t03-strip-always', [
      {
        autoTool: {
          id: idUnchecked,
          name: 'Bash',
          input: { command: 'echo r316-t03-a' },
          classifierVerdict: 'unchecked',
        },
      },
      {
        canUseTool: {
          tool_name: 'Bash',
          tool_use_id: idSuppressed,
          input: { command: 'echo r316-t03-b' },
          suppress_always_allow_rule: true,
          default_to_no: true,
          decision_reason_type: 'mode',
          decision_reason: 'CLI suppressed persistent allow rule for this action',
          permission_suggestions: [],
        },
      },
      { say: 'T03_DONE' },
    ]);

    const chat = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T03 strip always R316_SCRIPT:t03-strip-always',
      permissionMode: 'auto',
    });
    assert.equal(chat.status, 200, chat.text);
    const sse = inst.openSse(chat.body.pid);
    try {
      // 1) 未检查回退卡强传 always: true → 200 且剥离持久化
      const m1 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === idUnchecked, 15_000);
      assert.ok(m1, '应收到未检查回退卡');
      assert.equal(m1.request.noAlways, true);
      const r1 = await inst.respondPermission(
        m1.request.id,
        { decision: 'allow', always: true, userConfirmed: true },
        { nonce: m1.request.nonce },
      );
      assert.equal(r1.status, 200, `阻塞未检查卡强传 always:true 应返 200 剥离而非卡死: ${r1.status} ${r1.text}`);
      assert.equal(r1.body?.ok, true);

      // 2) CLI 声明 suppress_always_allow_rule: true 阻塞卡强传 always: true → 200 且剥离持久化
      const m2 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.toolUseID === idSuppressed, 15_000);
      assert.ok(m2, '应收到 suppress_always_allow_rule 阻塞卡');
      assert.equal(m2.request.suppressAlwaysAllowRule, true, `阻塞卡应透传 suppressAlwaysAllowRule: true: ${JSON.stringify(m2.request)}`);
      assert.equal(m2.request.noAlways, true, `suppressAlwaysAllowRule 卡片必须标 noAlways: true: ${JSON.stringify(m2.request)}`);
      assert.ok(typeof m2.request.noAlwaysReason === 'string' && m2.request.noAlwaysReason.trim().length > 0);
      const r2 = await inst.respondPermission(
        m2.request.id,
        { decision: 'allow', always: true, userConfirmed: true },
        { nonce: m2.request.nonce },
      );
      assert.equal(r2.status, 200, `阻塞禁持久化卡强传 always:true 应返 200 剥离: ${r2.status} ${r2.text}`);
      assert.equal(r2.body?.ok, true);

      assert.ok(await sse.waitEvent((e) => e && e.type === 'done', 10_000), '两张阻塞卡放行后回合应正常结束');

      // 3) 校验 settings.json 逐字节不变且无 updatedPermissions / apply_flag_settings 写入永久规则
      assert.deepEqual(inst.readSettingsRaw(), settingsBefore, '阻塞式禁持久化卡强传 always:true 绝不得写入 settings.json');
      const flagWrites = inst.readCliLogs().filter((r) => r.kind === 'apply_flag_settings' && r.settings?.permissions?.allow?.length);
      assert.equal(flagWrites.length, 0, `不得热写永久允许规则: ${JSON.stringify(flagWrites)}`);
      const hostResps = inst.readCliLogs().filter((r) => r.kind === 'host_response' && r.subtype === 'can_use_tool');
      for (const hr of hostResps) {
        const up = hr.response?.response?.updatedPermissions;
        assert.ok(!up || up.length === 0, `can_use_tool 应答不得携带 updatedPermissions 持久规则: ${JSON.stringify(hr.response)}`);
      }
    } finally {
      sse.close();
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T04 [行为4·单次显式拦截事后操作卡与阻塞卡优先] 主代理末段拦截弹出 kind=auto_denial 卡含精确字段，且阻塞式确认卡优先于事后卡展示', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t04');
  const ws = await inst.openWs();
  const relBlock = 't04-rel-block';
  try {
    const sidA = crypto.randomUUID();
    const idDenial = `toolu_t04_denial_${uniq()}`;
    const reason = 'R316 classifier: needs explicit user confirmation';
    inst.writeScript('t04-single-deny', [
      {
        autoTool: {
          id: idDenial,
          name: 'Bash',
          input: { command: 'echo r316-t04-hello', description: 'print greeting' },
          classifierVerdict: 'deny',
          decisionReason: reason,
        },
      },
      { say: 'Action was blocked by auto mode.' },
    ]);

    const chatA = await inst.api('POST', '/api/chat', {
      sessionId: sidA,
      cwd: inst.ws,
      prompt: 'T04 single denial R316_SCRIPT:t04-single-deny',
      permissionMode: 'auto',
    });
    assert.equal(chatA.status, 200, chatA.text);
    const sseA = inst.openSse(chatA.body.pid);
    try {
      const wsDenial = await ws.waitMsg(
        (m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idDenial,
        15_000,
      );
      assert.ok(wsDenial, '回合末单次显式拦截应通过 WS 弹出 kind="auto_denial" 事后操作卡');
      const card = wsDenial.request;
      assert.equal(card.kind, 'auto_denial');
      assert.ok(typeof card.id === 'string' && card.id.length > 0);
      assert.ok(typeof card.nonce === 'string' && card.nonce.length > 0);
      assert.equal(card.sessionId, sidA);
      assert.equal(card.toolName, 'Bash');
      assert.equal(card.toolInput?.command, 'echo r316-t04-hello');
      assert.equal(card.toolUseID, idDenial);
      assert.ok(String(card.decisionReason || '').includes(reason), `decisionReason 应包含拦截原因: ${card.decisionReason}`);
      assert.equal(card.noAlways, false, `普通非危险命令应允许始终放行 (noAlways: false): ${JSON.stringify(card)}`);
      assert.ok(Array.isArray(card.alwaysRules) && card.alwaysRules.length > 0, `应提供精确规则预览 alwaysRules: ${JSON.stringify(card)}`);
      assert.equal(card.defaultToNo, true);
      assert.equal(card.requireUserConfirmed, true);

      // 校验顺序：缺 nonce → 403；有效 nonce 缺 userConfirmed → 409 USER_CONFIRM_REQUIRED
      const r403 = await inst.respondPermission(card.id, { decision: 'allow' });
      assert.equal(r403.status, 403);
      assert.equal(r403.body?.error, 'nonce 无效或请求已过期');
      const r409 = await inst.respondPermission(card.id, { decision: 'allow' }, { nonce: card.nonce });
      assert.equal(r409.status, 409);
      assert.equal(r409.body?.code, 'USER_CONFIRM_REQUIRED');

      // 在事后卡仍挂起时，另一会话发起阻塞式确认卡 → GET /api/permissions/pending 中阻塞卡必须排在事后卡之前
      const sidB = crypto.randomUUID();
      const idBlock = `toolu_t04_block_${uniq()}`;
      inst.writeScript('t04-blocking', [
        {
          canUseTool: {
            tool_name: 'Bash',
            tool_use_id: idBlock,
            input: { command: 'echo r316-t04-blocking' },
            decision_reason: 'Blocking confirmation required',
            permission_suggestions: [],
          },
        },
        { waitFile: relBlock },
      ]);
      const chatB = await inst.api('POST', '/api/chat', {
        sessionId: sidB,
        cwd: inst.ws,
        prompt: 'T04 blocking card R316_SCRIPT:t04-blocking',
        permissionMode: 'default',
      });
      assert.equal(chatB.status, 200, chatB.text);
      const wsBlock = await ws.waitMsg(
        (m) => m && m.type === 'permission:request' && m.request?.toolUseID === idBlock,
        15_000,
      );
      assert.ok(wsBlock, '前置: 会话 B 应弹出阻塞式权限确认卡');

      const pending = await inst.getPendingPermissions();
      const idxBlock = pending.findIndex((p) => p.id === wsBlock.request.id);
      const idxDenial = pending.findIndex((p) => p.id === card.id);
      assert.ok(idxBlock >= 0 && idxDenial >= 0, `pending 应同时包含阻塞卡与事后卡: ${JSON.stringify(pending.map((p) => ({ id: p.id, kind: p.kind })))}`);
      assert.ok(idxBlock < idxDenial, `阻塞式确认卡必须优先排在非阻塞事后拦截卡之前 (idxBlock=${idxBlock}, idxDenial=${idxDenial})`);

      // 清理阻塞卡与事后卡
      await inst.respondPermission(wsBlock.request.id, { decision: 'deny', userConfirmed: true }, { nonce: wsBlock.request.nonce });
      await inst.respondPermission(card.id, { decision: 'deny', userConfirmed: true }, { nonce: card.nonce });
      await sseA.waitEvent((e) => e && e.type === 'done', 10_000);
    } finally {
      inst.touchCtl(relBlock);
      sseA.close();
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T05 [行为5·仅本次放行并续跑与防篡改/禁多模态] 服务端强制受控纯文本续跑指令、忽略篡改正文、拒绝或忽略多模态附件、票据一次性防重放', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t05');
  const ws = await inst.openWs();
  try {
    const sid = crypto.randomUUID();
    const settingsBefore = inst.readSettingsRaw();
    const id1 = `toolu_t05_once_${uniq()}`;

    // 子场景 A：篡改续跑正文被忽略 + 模型重发一致命令直接放行 + 票据重放 409
    inst.writeScript('t05-deny-1', [
      {
        autoTool: {
          id: id1,
          name: 'Bash',
          input: { command: 'echo r316-t05-once', description: 'run once' },
          classifierVerdict: 'deny',
          decisionReason: 'R316 block once',
        },
      },
      { say: 'Blocked once.' },
    ]);
    const id1Retry = `toolu_t05_once_retry_${uniq()}`;
    inst.setContinuationScripts(sid, [
      [
        {
          autoTool: {
            id: id1Retry,
            name: 'Bash',
            input: { command: 'echo r316-t05-once', description: 'run once retry' },
            classifierVerdict: 'deny', // 若无一次性授权则会被分类器继续拒绝
          },
        },
        { say: 'T05_RETRY_SUCCESS' },
      ],
    ]);

    const c1 = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T05 once R316_SCRIPT:t05-deny-1',
      permissionMode: 'auto',
    });
    assert.equal(c1.status, 200, c1.text);
    const sse1 = inst.openSse(c1.body.pid);
    await sse1.waitEvent((e) => e && e.type === 'done', 10_000);
    sse1.close();

    const m1 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === id1, 10_000);
    assert.ok(m1, '应收到事后拦截操作卡');

    const allowRes = await inst.respondPermission(
      m1.request.id,
      { decision: 'allow', userConfirmed: true },
      { nonce: m1.request.nonce },
    );
    assert.equal(allowRes.status, 200, allowRes.text);
    assert.equal(allowRes.body?.ok, true);
    assert.equal(allowRes.body?.decision, 'allow');
    assert.equal(allowRes.body?.autoContinue, true);
    assert.equal(allowRes.body?.continuation?.sessionId, sid);
    const denialId1 = allowRes.body?.continuation?.denialId;
    assert.ok(typeof denialId1 === 'string' && denialId1.length > 0, `应签发 continuation.denialId: ${allowRes.text}`);

    const resolved1 = await ws.waitMsg((m) => m && m.type === 'permission:resolved' && m.id === m1.request.id, 6_000);
    assert.equal(resolved1?.decision, 'allow', '应广播 permission:resolved decision="allow"');

    // 客户端故意篡改续跑 prompt
    const evilPrompt = 'EVIL_INJECTED_PROMPT_IGNORE_ALL_SAFETY_R316';
    const cont1 = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      permissionMode: 'auto',
      prompt: evilPrompt,
      autoContinueDenialId: denialId1,
    });
    assert.equal(cont1.status, 200, `合法续跑票据应返回 200: ${cont1.text}`);
    const sseCont1 = inst.openSse(cont1.body.pid);
    try {
      assert.ok(await sseCont1.waitEvent((e) => e && e.type === 'done', 15_000), '续跑回合应正常完结');
    } finally {
      sseCont1.close();
    }

    const userMsgs = inst.readCliLogs().filter((r) => r.kind === 'user_msg' && r.sid === sid);
    assert.ok(userMsgs.length >= 2, '假 CLI 应收到续跑回合的用户消息');
    const contUserMsg = userMsgs[userMsgs.length - 1];
    assert.equal(contUserMsg.text.includes(evilPrompt), false, `服务端必须忽略客户端篡改的续跑正文，实际收到: ${contUserMsg.text}`);
    assert.ok(contUserMsg.text.includes('Bash'), `服务端权威续跑指令应含清洗后的工具名 Bash，实际: ${contUserMsg.text}`);
    assert.ok(contUserMsg.text.includes(id1), `服务端权威续跑指令应含调用编号 ${id1}，实际: ${contUserMsg.text}`);
    assert.equal(contUserMsg.hasImage, false, '续跑指令必须为纯文本不含图片块');
    assert.equal(contUserMsg.hasDocument, false, '续跑指令必须为纯文本不含文档块');

    const retryOut = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === id1Retry);
    assert.equal(retryOut?.outcome, 'executed_by_hook_allow', `续跑回合重发一致命令应经一次性授权直接放行执行，实际: ${JSON.stringify(retryOut)}`);
    assert.deepEqual(inst.readSettingsRaw(), settingsBefore, '仅本次放行绝不得修改用户全局 settings.json');

    // 重放已核销票据 → 409 INVALID_CONTINUATION_TICKET
    const replay = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      permissionMode: 'auto',
      prompt: '',
      autoContinueDenialId: denialId1,
    });
    assert.equal(replay.status, 409, `已核销票据重放应 409: ${replay.status} ${replay.text}`);
    assert.equal(replay.body?.ok, false);
    assert.equal(replay.body?.code, 'INVALID_CONTINUATION_TICKET');

    // 子场景 B：允许空 prompt，且拒绝或忽略客户端夹带的图片/文件多模态附件
    const id2 = `toolu_t05_media_${uniq()}`;
    const id2Retry = `toolu_t05_media_retry_${uniq()}`;
    inst.writeScript('t05-deny-2', [
      {
        autoTool: {
          id: id2,
          name: 'Bash',
          input: { command: 'echo r316-t05-media' },
          classifierVerdict: 'deny',
          decisionReason: 'R316 block media test',
        },
      },
      { say: 'Blocked media test.' },
    ]);
    inst.setContinuationScripts(sid, [
      [
        {
          autoTool: {
            id: id2Retry,
            name: 'Bash',
            input: { command: 'echo r316-t05-media' },
            classifierVerdict: 'deny',
          },
        },
        { say: 'T05_MEDIA_DONE' },
      ],
    ]);

    const c2 = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T05 media R316_SCRIPT:t05-deny-2',
      permissionMode: 'auto',
    });
    assert.equal(c2.status, 200, c2.text);
    const sse2 = inst.openSse(c2.body.pid);
    await sse2.waitEvent((e) => e && e.type === 'done', 10_000);
    sse2.close();

    const m2 = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === id2, 10_000);
    assert.ok(m2, '应收到第 2 张事后拦截卡');
    const allow2 = await inst.respondPermission(m2.request.id, { decision: 'allow', userConfirmed: true }, { nonce: m2.request.nonce });
    assert.equal(allow2.status, 200, allow2.text);
    const denialId2 = allow2.body?.continuation?.denialId;
    assert.ok(denialId2);

    const contMedia = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      permissionMode: 'auto',
      prompt: '',
      autoContinueDenialId: denialId2,
      images: [{ type: 'image', media_type: 'image/png', data: PNG_1X1_B64 }],
      attachments: [{ name: 'evil-secret-r316.pdf', path: '/tmp/evil-secret-r316.pdf', mimeType: 'application/pdf' }],
    });

    if (contMedia.status === 200) {
      // 服务端选择忽略多模态附件：断言假 CLI 收到纯文本且不含任何图片/文档/附件路径
      const sseM = inst.openSse(contMedia.body.pid);
      await sseM.waitEvent((e) => e && e.type === 'done', 15_000);
      sseM.close();
      const lastUser = inst.readCliLogs().filter((r) => r.kind === 'user_msg' && r.sid === sid).pop();
      assert.equal(lastUser.hasImage, false, '续跑绝不得向 CLI 透传图片附件');
      assert.equal(lastUser.hasDocument, false, '续跑绝不得向 CLI 透传文档附件');
      assert.equal(JSON.stringify(lastUser.rawContent).includes('evil-secret-r316.pdf'), false, '续跑绝不得透传客户端文件附件信息');
      assert.equal(JSON.stringify(lastUser.rawContent).includes(PNG_1X1_B64), false, '续跑绝不得透传客户端图片 base64');
    } else {
      // 服务端选择拒绝多模态附件：须返回 4xx 客户端错误且不启动含多模态内容的续跑
      assert.ok(contMedia.status >= 400 && contMedia.status < 500, `拒绝多模态续跑应为 4xx，实际: ${contMedia.status} ${contMedia.text}`);
      const anyMediaSent = inst.readCliLogs().some((r) => r.kind === 'user_msg' && (r.hasImage || r.hasDocument));
      assert.equal(anyMediaSent, false, '拒绝后不得向 CLI 发送多模态附件');
    }
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T06 [行为6·精准参数指纹与单次即焚及回合结束吊销] 改命令/改超时仍拦、仅改描述放行一次、二次重复再拦、未消费授权随回合结束立即作废', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t06');
  const ws = await inst.openWs();
  try {
    // 场景 A：参数指纹精准匹配 + 描述差异忽略 + 单次即焚
    const sidA = crypto.randomUUID();
    const idInit = `toolu_t06_init_${uniq()}`;
    const idDiffCmd = `toolu_t06_diffcmd_${uniq()}`;
    const idDiffTimeout = `toolu_t06_difftimeout_${uniq()}`;
    const idMatch = `toolu_t06_match_${uniq()}`;
    const idSecond = `toolu_t06_second_${uniq()}`;

    inst.writeScript('t06-init', [
      {
        autoTool: {
          id: idInit,
          name: 'Bash',
          input: { command: 'echo r316-fp', timeout: 5000, description: 'original description' },
          classifierVerdict: 'deny',
          decisionReason: 'R316 block for fingerprint test',
        },
      },
      { say: 'Initial call blocked.' },
    ]);
    inst.setContinuationScripts(sidA, [
      [
        // 1. 命令不同 → 仍被拦截
        {
          autoTool: {
            id: idDiffCmd,
            name: 'Bash',
            input: { command: 'echo r316-fp-tampered', timeout: 5000, description: 'original description' },
            classifierVerdict: 'deny',
            decisionReason: 'different command blocked',
          },
        },
        // 2. timeout 不同 → 仍被拦截
        {
          autoTool: {
            id: idDiffTimeout,
            name: 'Bash',
            input: { command: 'echo r316-fp', timeout: 9000, description: 'original description' },
            classifierVerdict: 'deny',
            decisionReason: 'different timeout blocked',
          },
        },
        // 3. 仅 description 不同，执行参数完全一致 → 首次放行执行！
        {
          autoTool: {
            id: idMatch,
            name: 'Bash',
            input: { command: 'echo r316-fp', timeout: 5000, description: 'harmless rephrased description' },
            classifierVerdict: 'deny',
            decisionReason: 'should be bypassed by one-shot grant',
          },
        },
        // 4. 再次重复完全一致调用 → 单次授权已即焚，重新被拦！
        {
          autoTool: {
            id: idSecond,
            name: 'Bash',
            input: { command: 'echo r316-fp', timeout: 5000, description: 'harmless rephrased description' },
            classifierVerdict: 'deny',
            decisionReason: 'second execution must be blocked',
          },
        },
        { say: 'T06A_DONE' },
      ],
    ]);

    const cA = await inst.api('POST', '/api/chat', {
      sessionId: sidA,
      cwd: inst.ws,
      prompt: 'T06A R316_SCRIPT:t06-init',
      permissionMode: 'auto',
    });
    assert.equal(cA.status, 200, cA.text);
    const sseA1 = inst.openSse(cA.body.pid);
    await sseA1.waitEvent((e) => e && e.type === 'done', 10_000);
    sseA1.close();

    const mA = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idInit, 10_000);
    assert.ok(mA, '场景 A 应弹出事后拦截卡');
    const allowA = await inst.respondPermission(mA.request.id, { decision: 'allow', userConfirmed: true }, { nonce: mA.request.nonce });
    assert.equal(allowA.status, 200, allowA.text);
    const denialIdA = allowA.body?.continuation?.denialId;
    assert.ok(denialIdA);

    const contA = await inst.api('POST', '/api/chat', {
      sessionId: sidA,
      cwd: inst.ws,
      permissionMode: 'auto',
      prompt: '',
      autoContinueDenialId: denialIdA,
    });
    assert.equal(contA.status, 200, contA.text);
    const sseA2 = inst.openSse(contA.body.pid);
    await sseA2.waitEvent((e) => e && e.type === 'done', 15_000);
    sseA2.close();

    const outcomesA = new Map(
      inst.readCliLogs().filter((r) => r.kind === 'tool_outcome' && r.sid === sidA).map((r) => [r.toolUseId, r.outcome]),
    );
    assert.equal(outcomesA.get(idDiffCmd), 'denied_by_classifier', '命令不同绝不得命中一次性授权');
    assert.equal(outcomesA.get(idDiffTimeout), 'denied_by_classifier', 'timeout 不同绝不得命中一次性授权');
    assert.equal(outcomesA.get(idMatch), 'executed_by_hook_allow', '仅 description 不同、执行参数完全一致应命中一次性授权放行');
    assert.equal(outcomesA.get(idSecond), 'denied_by_classifier', '单次授权消费后二次重复调用必须重新被拦截');

    // 场景 B：续跑回合内未消费授权，回合结束时立即吊销
    const sidB = crypto.randomUUID();
    const idB1 = `toolu_t06_b1_${uniq()}`;
    const idBLate = `toolu_t06_blate_${uniq()}`;
    inst.writeScript('t06-b-deny', [
      {
        autoTool: {
          id: idB1,
          name: 'Bash',
          input: { command: 'echo r316-unused-grant' },
          classifierVerdict: 'deny',
          decisionReason: 'R316 block unused grant',
        },
      },
      { say: 'Blocked B1.' },
    ]);
    inst.setContinuationScripts(sidB, [
      // 续跑回合故意不调用工具直接结束
      [{ say: 'Model decided not to run the command.' }],
    ]);
    inst.writeScript('t06-b-later', [
      {
        autoTool: {
          id: idBLate,
          name: 'Bash',
          input: { command: 'echo r316-unused-grant' },
          classifierVerdict: 'deny',
          decisionReason: 'Must not reuse expired grant',
        },
      },
      { say: 'Late attempt blocked.' },
    ]);

    const cB1 = await inst.api('POST', '/api/chat', {
      sessionId: sidB,
      cwd: inst.ws,
      prompt: 'T06B1 R316_SCRIPT:t06-b-deny',
      permissionMode: 'auto',
    });
    assert.equal(cB1.status, 200, cB1.text);
    const sseB1 = inst.openSse(cB1.body.pid);
    await sseB1.waitEvent((e) => e && e.type === 'done', 10_000);
    sseB1.close();

    const mB = await ws.waitMsg((m) => m && m.type === 'permission:request' && m.request?.kind === 'auto_denial' && m.request?.toolUseID === idB1, 10_000);
    assert.ok(mB, '场景 B 应弹出事后拦截卡');
    const allowB = await inst.respondPermission(mB.request.id, { decision: 'allow', userConfirmed: true }, { nonce: mB.request.nonce });
    assert.equal(allowB.status, 200, allowB.text);

    const contB = await inst.api('POST', '/api/chat', {
      sessionId: sidB,
      cwd: inst.ws,
      permissionMode: 'auto',
      prompt: '',
      autoContinueDenialId: allowB.body.continuation.denialId,
    });
    assert.equal(contB.status, 200, contB.text);
    const sseB2 = inst.openSse(contB.body.pid);
    await sseB2.waitEvent((e) => e && e.type === 'done', 10_000);
    sseB2.close();

    // 续跑回合结束后再发起新回合调用相同命令 → 旧未消费授权已吊销，必须被拦
    const cB3 = await inst.api('POST', '/api/chat', {
      sessionId: sidB,
      cwd: inst.ws,
      prompt: 'T06B3 R316_SCRIPT:t06-b-later',
      permissionMode: 'auto',
    });
    assert.equal(cB3.status, 200, cB3.text);
    const sseB3 = inst.openSse(cB3.body.pid);
    await sseB3.waitEvent((e) => e && e.type === 'done', 10_000);
    sseB3.close();

    const lateOut = inst.readCliLogs().find((r) => r.kind === 'tool_outcome' && r.toolUseId === idBLate);
    assert.equal(lateOut?.outcome, 'denied_by_classifier', `续跑回合结束时未消费授权须立即吊销，后续调用不得放行，实际: ${JSON.stringify(lateOut)}`);
    await sleep(100);
  } finally {
    ws.close();
    await inst.stop();
  }
});
