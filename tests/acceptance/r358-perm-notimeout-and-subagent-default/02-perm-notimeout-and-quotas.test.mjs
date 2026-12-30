// r358 纯黑盒验收（组 2）：主授权通道全类卡片永不超时、异常终止与停服回收、LOCAL_ONLY 隔离与独立配额池防饿死
// 覆盖：T07(B08)、T08(B09)、T09(B13)、T10(B14 主通道)
// 依据：.devflow/r358-perm-notimeout-and-subagent-default-接口.md（§1.2, §1.3, §2.2 B08/B09/B13/B14）
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer,
  httpRaw,
  openHangingRequest,
  setStrongTunnelPassword,
  sleep,
  tunnelHeaders,
  tunnelLogin,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

test('T07 [B08·主授权通道全类卡片稳定挂起永不自动撤卡] 6 类卡片与 POST /api/permissions/request 连续观察 ≥10 秒零自动解决，随后裁决均返 200', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t07', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true }, null, 2)}\n`,
  });
  const ws = await inst.openWs();
  const sses = [];
  let extHang = null;
  try {
    const sidBash = crypto.randomUUID();
    const sidSub = crypto.randomUUID();
    const sidAuto = crypto.randomUUID();
    const sidAsk = crypto.randomUUID();
    const sidPlan = crypto.randomUUID();

    inst.writeScript('t07-bash', [
      { toolCall: { id: `toolu_t07_bash_${uniq()}`, name: 'Bash', input: { command: 'echo r358-t07-bash' } } },
      { say: 'T07_BASH_DONE' },
    ]);
    inst.writeScript('t07-sub', [
      { toolCall: { id: `toolu_t07_sub_${uniq()}`, name: 'Agent', input: { subagent_type: 'Explore', description: 'T07 长挂起子代理', prompt: '等待观察期结束' } } },
      { say: 'T07_SUB_DONE' },
    ]);
    inst.writeScript('t07-auto', [
      { autoDeny: { id: `toolu_t07_ad_${uniq()}`, name: 'Bash', input: { command: 'echo r358-t07-ad' }, decisionReason: 'R358 B08 auto_denial hang check' } },
      { say: 'T07_AUTO_BLOCKED' },
    ]);
    inst.writeScript('t07-ask', [
      {
        toolCall: {
          id: `toolu_t07_ask_${uniq()}`,
          name: 'AskUserQuestion',
          input: {
            questions: [{
              question: 'T07 请选择验证分支',
              header: '验证',
              options: [{ label: '选项A', description: '分支 A' }, { label: '选项B', description: '分支 B' }],
              multiSelect: false,
            }],
          },
        },
      },
      { say: 'T07_ASK_DONE' },
    ]);
    inst.writeScript('t07-plan', [
      { toolCall: { id: `toolu_t07_plan_${uniq()}`, name: 'ExitPlanMode', input: { plan: 'T07 长挂起计划确认步骤' } } },
      { say: 'T07_PLAN_DONE' },
    ]);

    // 1) 并发启动 5 类会话卡片 + 1 条外部 POST /api/permissions/request
    const launches = [
      { sid: sidBash, script: 't07-bash', mode: 'default' },
      { sid: sidSub, script: 't07-sub', mode: 'default' },
      { sid: sidAuto, script: 't07-auto', mode: 'auto' },
      { sid: sidAsk, script: 't07-ask', mode: 'default' },
      { sid: sidPlan, script: 't07-plan', mode: 'plan' },
    ];
    for (const l of launches) {
      const c = await inst.api('POST', '/api/chat', {
        sessionId: l.sid,
        cwd: inst.ws,
        prompt: `T07 ${l.script} R358_SCRIPT:${l.script}`,
        permissionMode: l.mode,
      });
      assert.equal(c.status, 200, `${l.script} 启动对话失败: ${c.text}`);
      sses.push({ ...l, sse: inst.openSse(c.body.pid) });
    }

    const extToolUseId = `toolu_t07_ext_${uniq()}`;
    extHang = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/permissions/request',
      body: {
        toolName: 'Bash',
        toolInput: { command: 'echo r358-t07-ext-req' },
        sessionId: null,
        cwd: inst.ws,
        hookEvent: 'PermissionRequest',
        toolUseID: extToolUseId,
      },
    });

    // 等待 6 类卡片全部进入 pending
    const allCards = await waitFor(async () => {
      const items = await inst.getPendingPermissions();
      const cBash = items.find((p) => p.sessionId === sidBash && p.toolName === 'Bash' && p.kind !== 'auto_denial');
      const cSub = items.find((p) => p.sessionId === sidSub && p.kind === 'subagent_spawn');
      const cAuto = items.find((p) => p.sessionId === sidAuto && p.kind === 'auto_denial');
      const cAsk = items.find((p) => p.sessionId === sidAsk && p.toolName === 'AskUserQuestion');
      const cPlan = items.find((p) => p.sessionId === sidPlan && p.toolName === 'ExitPlanMode');
      const cExt = items.find((p) => p.toolUseID === extToolUseId || p.toolInput?.command === 'echo r358-t07-ext-req');
      if (cBash && cSub && cAuto && cAsk && cPlan && cExt) {
        return { cBash, cSub, cAuto, cAsk, cPlan, cExt };
      }
      return null;
    }, 20_000, 80);
    assert.ok(allCards, `全部 6 类权限卡应挂起待决，当前 pending: ${JSON.stringify(await inst.getPendingPermissions())}`);

    const trackedIds = new Set(Object.values(allCards).map((c) => c.id));
    assert.equal(trackedIds.size, 6, '6 类卡片 id 应互不相同');

    // 2) 连续观察窗口 ≥ 10 秒：零自动撤卡、零 permission:resolved、HTTP 挂起连接持续未返回
    await sleep(10_500);

    const earlyResolved = ws.msgs.filter((m) => m?.type === 'permission:resolved' && trackedIds.has(m.id));
    assert.deepEqual(earlyResolved, [], `10.5 秒观察期内绝不得推送任何 permission:resolved，实际: ${JSON.stringify(earlyResolved)}`);

    const pendingAfterWait = await inst.getPendingPermissions();
    for (const id of trackedIds) {
      assert.ok(pendingAfterWait.some((p) => p.id === id), `观察 10.5 秒后卡片 ${id} 必须仍在 pending`);
    }
    assert.equal(extHang.settled, false, '观察 10.5 秒期间 POST /api/permissions/request 必须持续挂起未返回');

    // 3) 观察窗口结束后逐一提交裁决：均返 200 { ok: true }，外部请求同步返回 200 { decision: "allow" }
    const rBash = await inst.respondPermission(allCards.cBash.id, { decision: 'allow' }, { nonce: allCards.cBash.nonce });
    assert.equal(rBash.status, 200, rBash.text);
    assert.equal(rBash.body?.ok, true);

    const rSub = await inst.respondPermission(allCards.cSub.id, { decision: 'allow', userConfirmed: true }, { nonce: allCards.cSub.nonce });
    assert.equal(rSub.status, 200, rSub.text);
    assert.equal(rSub.body?.ok, true);

    const rAuto = await inst.respondPermission(allCards.cAuto.id, { decision: 'deny', userConfirmed: true }, { nonce: allCards.cAuto.nonce });
    assert.equal(rAuto.status, 200, rAuto.text);
    assert.equal(rAuto.body?.ok, true);

    const rAsk = await inst.respondPermission(allCards.cAsk.id, { decision: 'allow', updatedInput: { answers: { 'T07 请选择验证分支': '选项A' } } }, { nonce: allCards.cAsk.nonce });
    assert.equal(rAsk.status, 200, rAsk.text);
    assert.equal(rAsk.body?.ok, true);

    const rPlan = await inst.respondPermission(allCards.cPlan.id, { decision: 'allow' }, { nonce: allCards.cPlan.nonce });
    assert.equal(rPlan.status, 200, rPlan.text);
    assert.equal(rPlan.body?.ok, true);

    const rExt = await inst.respondPermission(allCards.cExt.id, { decision: 'allow' }, { nonce: allCards.cExt.nonce });
    assert.equal(rExt.status, 200, rExt.text);
    assert.equal(rExt.body?.ok, true);

    const extResp = await Promise.race([extHang.promise, sleep(6_000).then(() => null)]);
    assert.ok(extResp && extResp.ok, `POST /api/permissions/request 应在批准后立即返回，实际: ${JSON.stringify(extResp)}`);
    assert.equal(extResp.status, 200, extResp.text);
    assert.equal(extResp.body?.decision, 'allow', `外部挂起响应体 decision 应为 allow: ${extResp.text}`);

    const emptyAfter = await waitFor(async () => ((await inst.getPendingPermissions()).length === 0 ? true : null), 8_000, 60);
    assert.equal(emptyAfter, true, '全部裁决后 pending 应归零');
  } finally {
    extHang?.abort();
    for (const s of sses) s.sse.close();
    ws.close();
    await inst.stop();
  }
});

test('T08 [B09·主授权通道异常终止与停服 100% 回收] 停会话/删会话(含残留 auto_denial)/切出 auto/切 Provider/客户端断连/SIGTERM 退出码 0 均精准撤卡无泄漏', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t08', {
    initialPrefsRaw: `${JSON.stringify({ subagentSpawnApproval: true }, null, 2)}\n`,
  });
  const ws = await inst.openWs();
  const openHangs = [];
  let alreadyStopped = false;
  try {
    // 1) 停止会话撤除工具卡与 subagent_spawn
    const sidStop = crypto.randomUUID();
    inst.writeScript('t08-stop', [
      {
        parallelTools: [
          { id: `toolu_t08_sb_${uniq()}`, name: 'Bash', input: { command: 'echo t08-stop-bash' } },
          { id: `toolu_t08_sa_${uniq()}`, name: 'Agent', input: { subagent_type: 'Explore', description: '停止撤卡测试', prompt: '将被停止' } },
        ],
      },
      { say: 'T08_STOP_END' },
    ]);
    const cStop = await inst.api('POST', '/api/chat', { sessionId: sidStop, cwd: inst.ws, prompt: 'T08STOP R358_SCRIPT:t08-stop', permissionMode: 'default' });
    assert.equal(cStop.status, 200, cStop.text);
    const stopCards = await waitFor(async () => {
      const list = (await inst.getPendingPermissions()).filter((p) => p.sessionId === sidStop);
      return list.length === 2 ? list : null;
    }, 15_000, 60);
    assert.ok(stopCards, '前置: 应挂起 Bash + subagent_spawn 两张卡');

    const stopRes = await inst.api('POST', `/api/chat/${encodeURIComponent(cStop.body.pid)}/stop`, { hard: true });
    assert.equal(stopRes.status, 200, stopRes.text);
    assert.ok(
      await waitFor(async () => ((await inst.getPendingPermissions()).filter((p) => p.sessionId === sidStop).length === 0 ? true : null), 8_000, 60),
      '停止会话后对应挂起卡必须立即清空',
    );
    for (const card of stopCards) {
      assert.ok(await ws.waitMsg((m) => m?.type === 'permission:resolved' && m.id === card.id, 6_000), `停会话应广播卡片 ${card.id} permission:resolved`);
    }

    // 2) 删除会话（含 ExitPlanMode 与无活跃 CLI 进程但残留 auto_denial）
    const sidDelPlan = crypto.randomUUID();
    const sidDelAuto = crypto.randomUUID();
    const sidKeep = crypto.randomUUID();
    inst.seedSession(sidDelPlan, 'T08 删计划卡会话');
    inst.seedSession(sidDelAuto, 'T08 删残留auto_denial会话');

    inst.writeScript('t08-del-plan', [
      { toolCall: { id: `toolu_t08_dp_${uniq()}`, name: 'ExitPlanMode', input: { plan: '待删计划' } } },
    ]);
    inst.writeScript('t08-del-auto', [
      { autoDeny: { id: `toolu_t08_da_${uniq()}`, name: 'Bash', input: { command: 'echo del-auto' }, decisionReason: '残留 auto_denial 删会话撤卡' } },
      { say: 'Blocked then idle.' },
    ]);
    inst.writeScript('t08-keep', [
      { toolCall: { id: `toolu_t08_keep_${uniq()}`, name: 'Bash', input: { command: 'echo keep-me' } } },
    ]);

    const cDp = await inst.api('POST', '/api/chat', { sessionId: sidDelPlan, cwd: inst.ws, prompt: 'T08DP R358_SCRIPT:t08-del-plan', permissionMode: 'plan' });
    const cDa = await inst.api('POST', '/api/chat', { sessionId: sidDelAuto, cwd: inst.ws, prompt: 'T08DA R358_SCRIPT:t08-del-auto', permissionMode: 'auto' });
    const cKeep = await inst.api('POST', '/api/chat', { sessionId: sidKeep, cwd: inst.ws, prompt: 'T08KEEP R358_SCRIPT:t08-keep', permissionMode: 'default' });
    assert.equal(cDp.status, 200);
    assert.equal(cDa.status, 200);
    assert.equal(cKeep.status, 200);

    const sseDa = inst.openSse(cDa.body.pid);
    await sseDa.waitEvent((e) => e?.type === 'done', 12_000);
    sseDa.close();
    await sleep(250); // 确保 sidDelAuto 假 CLI 进程已退出但 auto_denial 仍残留

    const delReady = await waitFor(async () => {
      const list = await inst.getPendingPermissions();
      const dp = list.find((p) => p.sessionId === sidDelPlan && p.toolName === 'ExitPlanMode');
      const da = list.find((p) => p.sessionId === sidDelAuto && p.kind === 'auto_denial');
      const kp = list.find((p) => p.sessionId === sidKeep);
      return (dp && da && kp) ? { dp, da, kp } : null;
    }, 15_000, 60);
    assert.ok(delReady, `前置: ExitPlanMode、无活跃进程残留 auto_denial 与对照会话卡均应存在，实际 pending=${JSON.stringify((await inst.getPendingPermissions()).map((p) => ({ sid: p.sessionId, tool: p.toolName, kind: p.kind })))}`);

    const rDelPlan = await inst.deleteSession(sidDelPlan);
    assert.equal(rDelPlan.status, 200, rDelPlan.text);
    const rDelAuto = await inst.deleteSession(sidDelAuto);
    assert.equal(rDelAuto.status, 200, rDelAuto.text);

    assert.ok(await ws.waitMsg((m) => m?.type === 'permission:resolved' && m.id === delReady.dp.id, 6_000), '删会话应撤除 ExitPlanMode 卡');
    assert.ok(await ws.waitMsg((m) => m?.type === 'permission:resolved' && m.id === delReady.da.id, 6_000), '删会话应撤除无活跃 CLI 残留的 auto_denial 卡');
    const pendAfterDel = await inst.getPendingPermissions();
    assert.equal(pendAfterDel.some((p) => p.sessionId === sidDelPlan || p.sessionId === sidDelAuto), false, '已删除会话不得残留任何挂起卡');
    assert.ok(pendAfterDel.some((p) => p.id === delReady.kp.id), '删会话绝不得误删其他会话卡片');

    // 清理对照卡
    await inst.respondPermission(delReady.kp.id, { decision: 'deny' }, { nonce: delReady.kp.nonce });

    // 3) 切出 auto 模式与切换 Provider 撤除 auto_denial
    const sidMode = crypto.randomUUID();
    const sidProv = crypto.randomUUID();
    inst.writeScript('t08-mode-ad', [
      { autoDeny: { id: `toolu_t08_mad_${uniq()}`, name: 'Bash', input: { command: 'echo mode-ad' } } },
      { say: 'mode ad' },
    ]);
    inst.writeScript('t08-prov-ad', [
      { autoDeny: { id: `toolu_t08_pad_${uniq()}`, name: 'Bash', input: { command: 'echo prov-ad' } } },
      { say: 'prov ad' },
    ]);
    const cMode = await inst.api('POST', '/api/chat', { sessionId: sidMode, cwd: inst.ws, prompt: 'T08M R358_SCRIPT:t08-mode-ad', permissionMode: 'auto' });
    const cProv = await inst.api('POST', '/api/chat', { sessionId: sidProv, cwd: inst.ws, prompt: 'T08P R358_SCRIPT:t08-prov-ad', permissionMode: 'auto' });
    const sM = inst.openSse(cMode.body.pid);
    const sP = inst.openSse(cProv.body.pid);
    await Promise.all([sM.waitEvent((e) => e?.type === 'done', 12_000), sP.waitEvent((e) => e?.type === 'done', 12_000)]);
    sM.close();
    sP.close();

    const adPair = await waitFor(async () => {
      const list = await inst.getPendingPermissions();
      const m = list.find((p) => p.sessionId === sidMode && p.kind === 'auto_denial');
      const p = list.find((p) => p.sessionId === sidProv && p.kind === 'auto_denial');
      return (m && p) ? { m, p } : null;
    }, 12_000, 60);
    assert.ok(adPair, '前置: 应存在两张 auto_denial 卡');

    // 切出 auto → 撤除 sidMode
    const swMode = await inst.api('POST', '/api/chat/permission-mode', { sessionId: sidMode, mode: 'default' });
    assert.equal(swMode.status, 200, swMode.text);
    assert.ok(await ws.waitMsg((m) => m?.type === 'permission:resolved' && m.id === adPair.m.id, 6_000), '切出 auto 应撤除该会话 auto_denial');
    assert.ok((await inst.getPendingPermissions()).some((p) => p.id === adPair.p.id), '切出单会话 auto 不应误撤另一会话 auto_denial');

    // 切换 Provider → 撤除全部 auto_denial
    const addProv = await inst.api('POST', '/api/custom-providers', {
      name: 'R358-T08-Provider',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:6848',
      apiKey: 'sk-r358-t08-dummy',
      models: ['claude-sonnet-4-6'],
    });
    assert.equal(addProv.status, 200, addProv.text);
    const provId = addProv.body?.provider?.id || addProv.body?.id;
    const swProv = await inst.api('POST', '/api/provider/switch', { id: provId });
    assert.equal(swProv.status, 200, swProv.text);
    assert.ok(await ws.waitMsg((m) => m?.type === 'permission:resolved' && m.id === adPair.p.id, 6_000), '切换 Provider 应撤除全部 auto_denial');

    // 4) POST /api/permissions/request 调用方主动断连 → 立即撤卡并广播
    const abortToolId = `toolu_t08_abort_${uniq()}`;
    const hAbort = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/permissions/request',
      body: { toolName: 'Bash', toolInput: { command: 'echo abort-me' }, toolUseID: abortToolId },
    });
    openHangs.push(hAbort);
    const abortCard = await waitFor(async () => (await inst.getPendingPermissions()).find((p) => p.toolUseID === abortToolId) || null, 8_000, 50);
    assert.ok(abortCard, '前置: 外部挂起请求应进入 pending');

    hAbort.abort();
    assert.ok(await ws.waitMsg((m) => m?.type === 'permission:resolved' && m.id === abortCard.id, 6_000), '客户端断连应广播 permission:resolved');
    assert.ok(
      await waitFor(async () => (!(await inst.getPendingPermissions()).some((p) => p.id === abortCard.id) ? true : null), 6_000, 50),
      '客户端断连后 pending 应清除该卡',
    );

    // 5) 后端服务 SIGTERM 停服：挂起请求不阻滞停服，macOS/Linux 退出码为 0
    const sigToolId = `toolu_t08_sigterm_${uniq()}`;
    const hSig = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/permissions/request',
      body: { toolName: 'Bash', toolInput: { command: 'echo sigterm-hang' }, toolUseID: sigToolId },
    });
    openHangs.push(hSig);
    assert.ok(
      await waitFor(async () => (await inst.getPendingPermissions()).find((p) => p.toolUseID === sigToolId) || null, 8_000, 50),
      '前置: SIGTERM 测试挂起请求应进入 pending',
    );

    ws.close();
    const exitInfo = await inst.stop({ signal: 'SIGTERM', waitMs: 8_000 });
    alreadyStopped = true;
    const hSigRes = await Promise.race([hSig.promise, sleep(3_000).then(() => null)]);
    assert.ok(hSigRes, '停服后挂起的 HTTP 连接必须立即释放');
    if (process.platform !== 'win32') {
      assert.equal(exitInfo.forced, false, `存在长挂起权限连接时 SIGTERM 必须在时限内优雅退出而不应超时强杀: ${JSON.stringify(exitInfo)}`);
      assert.equal(exitInfo.exitCode, 0, `macOS/Linux 停服退出码必须为 0，实际: ${JSON.stringify(exitInfo)}`);
    }
  } finally {
    for (const h of openHangs) h.abort();
    ws.close();
    if (!alreadyStopped) await inst.stop();
  }
});

test('T09 [B13·两条长挂起端点公网/非本机绝对 403 LOCAL_ONLY 隔离] 隧道与代理转发来源均被 403 LOCAL_ONLY 拒绝且零挂起零广播', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t09');
  const ws = await inst.openWs();
  try {
    await inst.enableComputerUse();
    const cuSess = await inst.startCuSession(crypto.randomUUID(), { prompt: 'T09 CU' });
    const wsPermBefore = ws.msgs.filter((m) => m?.type === 'permission:request' || m?.type === 'cu:access-request').length;

    // 阶段 A：未启动隧道，携带公网代理转发头（CF-Ray / X-Forwarded-For / 隧道 Host）→ 均直接返 403 LOCAL_ONLY
    const proxyHeaderVariants = [
      {
        label: '未启隧道 CF-Ray + X-Forwarded-For',
        headers: {
          Host: 'forged-edge.trycloudflare.com',
          'CF-Ray': 'r358-forged-hkg',
          'X-Forwarded-For': '198.51.100.25',
        },
      },
      {
        label: '未启隧道 仅 X-Forwarded-For 外网源地址',
        headers: {
          'X-Forwarded-For': '198.51.100.26',
        },
      },
    ];
    for (const v of proxyHeaderVariants) {
      const rPerm = await httpRaw(inst.port, {
        method: 'POST',
        path: '/api/permissions/request',
        body: { toolName: 'Bash', toolInput: { command: 'echo evil-remote' } },
        headers: { 'Content-Type': 'application/json', ...v.headers },
      });
      assert.equal(rPerm.status, 403, `${v.label} 调 /api/permissions/request 必须返 403，实际 ${rPerm.status}: ${rPerm.text}`);
      assert.equal(rPerm.json?.ok, false);
      assert.equal(rPerm.json?.code, 'LOCAL_ONLY', `${v.label} 应返 LOCAL_ONLY: ${rPerm.text}`);
      assert.ok(typeof rPerm.json?.error === 'string' && rPerm.json.error.length > 0);

      const rCu = await httpRaw(inst.port, {
        method: 'POST',
        path: '/api/computer-use/access/request',
        body: { clipboard: true, reason: '公网代理头越权试探' },
        headers: {
          'Content-Type': 'application/json',
          'X-CGUI-CU-Access': cuSess.accessToken,
          ...v.headers,
        },
      });
      assert.equal(rCu.status, 403, `${v.label} 调 /api/computer-use/access/request 必须返 403，实际 ${rCu.status}: ${rCu.text}`);
      assert.equal(rCu.json?.ok, false);
      assert.equal(rCu.json?.code, 'LOCAL_ONLY', `${v.label} 应返 LOCAL_ONLY: ${rCu.text}`);
      assert.ok(typeof rCu.json?.error === 'string' && rCu.json.error.length > 0);
    }

    // 阶段 B：启动公网托管隧道并登录后，即使携带有效登录 Cookie 与访问令牌，两条端点仍绝对返 403 LOCAL_ONLY
    const pwd = await setStrongTunnelPassword(inst, 'R358!LocalOnly#2026');
    inst.setFakeCfState({ slug: 'r358-t09-edge' });
    const st = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile: 'standard' });
    assert.equal(st.status, 200, st.text);
    const hostname = st.body?.status?.hostname;
    const login = await tunnelLogin(inst.port, hostname, pwd, { cfIp: '203.0.113.99' });
    assert.equal(login.status, 200, login.text);
    const tunnelAuthHdrs = tunnelHeaders(hostname, { cfIp: '203.0.113.99', cookie: login.cookie.pair });

    const rPermTunnel = await httpRaw(inst.port, {
      method: 'POST',
      path: '/api/permissions/request',
      body: { toolName: 'Bash', toolInput: { command: 'echo evil-tunnel' } },
      headers: { 'Content-Type': 'application/json', ...tunnelAuthHdrs },
    });
    assert.equal(rPermTunnel.status, 403, `已登录托管隧道调 /api/permissions/request 必须返 403，实际 ${rPermTunnel.status}: ${rPermTunnel.text}`);
    assert.equal(rPermTunnel.json?.ok, false);
    assert.equal(rPermTunnel.json?.code, 'LOCAL_ONLY', `已登录托管隧道应返 LOCAL_ONLY: ${rPermTunnel.text}`);

    const rCuTunnel = await httpRaw(inst.port, {
      method: 'POST',
      path: '/api/computer-use/access/request',
      body: { clipboard: true, reason: '公网隧道越权试探' },
      headers: {
        'Content-Type': 'application/json',
        'X-CGUI-CU-Access': cuSess.accessToken,
        ...tunnelAuthHdrs,
      },
    });
    assert.equal(rCuTunnel.status, 403, `已登录托管隧道调 /api/computer-use/access/request 必须返 403，实际 ${rCuTunnel.status}: ${rCuTunnel.text}`);
    assert.equal(rCuTunnel.json?.ok, false);
    assert.equal(rCuTunnel.json?.code, 'LOCAL_ONLY', `已登录托管隧道应返 LOCAL_ONLY: ${rCuTunnel.text}`);

    await sleep(200);
    assert.deepEqual(await inst.getPendingPermissions(), [], '公网拦截后主授权 pending 必须为空');
    const cuPend = await inst.api('GET', '/api/computer-use/access/pending');
    assert.equal(cuPend.status, 200);
    assert.deepEqual(cuPend.body?.requests || [], [], '公网拦截后电脑操控 pending 必须为空');
    const wsPermAfter = ws.msgs.filter((m) => m?.type === 'permission:request' || m?.type === 'cu:access-request').length;
    assert.equal(wsPermAfter, wsPermBefore, '公网 403 LOCAL_ONLY 不得推送任何授权广播');
  } finally {
    await inst.api('POST', '/api/tunnel/stop').catch(() => {});
    ws.close();
    await inst.stop();
  }
});

test('T10 [B14 主通道·独立配额池防自我饿死与 auto_denial 单会话 16 / 全局 64 FIFO 淘汰] 外部 64 满不阻断主会话卡；auto_denial 按会话/全局 FIFO 淘汰并播 superseded', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t10');
  const ws = await inst.openWs();
  const extHangs = [];
  try {
    // === 子项 1：外部 POST /api/permissions/request 独立上限 64 条，第 65 条 429，且不阻断主会话进程内卡 ===
    for (let i = 0; i < 64; i += 1) {
      extHangs.push(openHangingRequest(inst.port, {
        method: 'POST',
        path: '/api/permissions/request',
        body: {
          toolName: 'Bash',
          toolInput: { command: `echo ext-pool-${i}` },
          toolUseID: `toolu_t10_ext_${i}`,
        },
      }));
    }

    const filled64 = await waitFor(async () => {
      const items = await inst.getPendingPermissions();
      const count = items.filter((p) => String(p.toolUseID || '').startsWith('toolu_t10_ext_')).length;
      return count === 64 ? count : null;
    }, 15_000, 80);
    assert.equal(filled64, 64, `前置: 64 条外部挂起请求均应进入 pending，实际 ${(await inst.getPendingPermissions()).length}`);

    // 第 65 条立即返 429 PENDING_LIMIT_EXCEEDED（绝不得继续挂起）
    const h65 = openHangingRequest(inst.port, {
      method: 'POST',
      path: '/api/permissions/request',
      body: {
        toolName: 'Bash',
        toolInput: { command: 'echo ext-pool-65' },
        toolUseID: 'toolu_t10_ext_65',
      },
    });
    extHangs.push(h65);
    const r65 = await Promise.race([h65.promise, sleep(3_000).then(() => null)]);
    if (!r65) h65.abort();
    assert.ok(r65 && r65.ok, '外部池第 65 条须立即返回 429 PENDING_LIMIT_EXCEEDED，不得继续挂起');
    assert.equal(r65.status, 429, `外部池第 65 条须立即返 429，实际 ${r65.status}: ${r65.text}`);
    assert.equal(r65.body?.ok, false);
    assert.equal(r65.body?.code, 'PENDING_LIMIT_EXCEEDED');
    assert.ok(typeof r65.body?.error === 'string' && r65.body.error.length > 0);

    // 外部池已满时，主会话进程内 Bash 阻塞授权卡绝不被饿死，正常弹卡并可批准完结
    const sidMain = crypto.randomUUID();
    const tidMain = `toolu_t10_main_${uniq()}`;
    inst.writeScript('t10-main-inproc', [
      { toolCall: { id: tidMain, name: 'Bash', input: { command: 'echo r358-not-starved' } }, echoOutcome: true },
      { say: 'T10_NOT_STARVED_DONE' },
    ]);
    const cMain = await inst.api('POST', '/api/chat', {
      sessionId: sidMain,
      cwd: inst.ws,
      prompt: 'T10MAIN R358_SCRIPT:t10-main-inproc',
      permissionMode: 'default',
    });
    assert.equal(cMain.status, 200, cMain.text);
    const sseMain = inst.openSse(cMain.body.pid);
    try {
      const mainCardEv = await ws.waitMsg(
        (m) => m?.type === 'permission:request' && m.request?.sessionId === sidMain && m.request?.toolUseID === tidMain,
        15_000,
      );
      assert.ok(mainCardEv, '外部 64 池已满时，主会话进程内阻塞授权卡必须仍能正常弹出');
      const allowMain = await inst.respondPermission(mainCardEv.request.id, { decision: 'allow' }, { nonce: mainCardEv.request.nonce });
      assert.equal(allowMain.status, 200, allowMain.text);
      assert.ok(await sseMain.waitEvent((e) => e?.type === 'done', 12_000), '主会话卡放行后回合应顺利完成');
    } finally {
      sseMain.close();
    }

    // 释放 64 条外部连接，验证全部清理
    for (const h of extHangs) h.abort();
    extHangs.length = 0;
    assert.ok(
      await waitFor(async () => ((await inst.getPendingPermissions()).length === 0 ? true : null), 10_000, 80),
      '断开 64 条外部挂起连接后 pending 应清空',
    );

    // === 子项 2：auto_denial 单会话上限 16（FIFO 淘汰最旧且绝不误删会话 B）===
    const sidB = crypto.randomUUID();
    const tidB = `toolu_t10_ad_b_${uniq()}`;
    inst.writeScript('t10-ad-b', [
      { autoDeny: { id: tidB, name: 'Bash', input: { command: 'echo session-b-ad' }, decisionReason: 'Session B card must survive' } },
      { say: 'B done' },
    ]);
    const cB = await inst.api('POST', '/api/chat', { sessionId: sidB, cwd: inst.ws, prompt: 'T10B R358_SCRIPT:t10-ad-b', permissionMode: 'auto' });
    const sB = inst.openSse(cB.body.pid);
    await sB.waitEvent((e) => e?.type === 'done', 12_000);
    sB.close();
    const cardB = await waitFor(async () => (await inst.getPendingPermissions()).find((p) => p.sessionId === sidB && p.kind === 'auto_denial') || null, 10_000, 60);
    assert.ok(cardB, '前置: 会话 B 应持有 1 张 auto_denial 卡');

    // 会话 A 连续产生 18 张 auto_denial → 应 FIFO 淘汰最旧 2 张广播 superseded，保留最新 16 张
    const sidA = crypto.randomUUID();
    const aToolIds = Array.from({ length: 18 }, (_, i) => `toolu_t10_ad_a_${String(i).padStart(2, '0')}`);
    inst.writeScript('t10-ad-a18', [
      {
        autoDenyBatch: aToolIds.map((id, i) => ({
          id,
          name: 'Bash',
          input: { command: `echo session-a-ad-${i}` },
          decisionReason: `Session A denial #${i}`,
        })),
      },
      { say: 'A 18 denials done' },
    ]);
    const cA = await inst.api('POST', '/api/chat', { sessionId: sidA, cwd: inst.ws, prompt: 'T10A R358_SCRIPT:t10-ad-a18', permissionMode: 'auto' });
    const sA = inst.openSse(cA.body.pid);
    await sA.waitEvent((e) => e?.type === 'done', 15_000);
    sA.close();

    const settledA = await waitFor(async () => {
      const items = await inst.getPendingPermissions();
      const aItems = items.filter((p) => p.sessionId === sidA && p.kind === 'auto_denial');
      return aItems.length === 16 && aItems.some((p) => p.toolUseID === aToolIds[17]) ? aItems : null;
    }, 12_000, 60);
    assert.ok(settledA, `会话 A 超 16 张后应保留最新 16 张，当前: ${JSON.stringify((await inst.getPendingPermissions()).filter((p) => p.sessionId === sidA).map((p) => p.toolUseID))}`);
    assert.equal(settledA.length, 16, '会话 A 须精确保留 16 张 auto_denial 卡');
    assert.equal(settledA.some((p) => p.toolUseID === aToolIds[0]), false, '最旧第 0 张应按 FIFO 被淘汰');
    assert.equal(settledA.some((p) => p.toolUseID === aToolIds[1]), false, '次旧第 1 张应按 FIFO 被淘汰');
    for (let i = 2; i < 18; i += 1) {
      assert.ok(settledA.some((p) => p.toolUseID === aToolIds[i]), `较新第 ${i} 张应保留`);
    }

    const supersededCount = ws.msgs.filter((m) => m?.type === 'permission:resolved' && m.decision === 'superseded').length;
    assert.ok(supersededCount >= 2, `淘汰最旧 2 张须推送至少 2 次 permission:resolved { decision: "superseded" }，实际 ${supersededCount}`);
    assert.ok((await inst.getPendingPermissions()).some((p) => p.id === cardB.id), '会话 A 单会话超限淘汰绝不得误删会话 B 的 auto_denial 卡');

    // === 子项 3：全局 64 上限（再加 4 个会话各 16 张，总产生 81 > 64，全局保留 ≤ 64 且最旧会话 B 卡被全局 FIFO 淘汰）===
    for (let sIdx = 0; sIdx < 4; sIdx += 1) {
      const extraSid = crypto.randomUUID();
      inst.writeScript(`t10-ad-g${sIdx}`, [
        {
          autoDenyBatch: Array.from({ length: 16 }, (_, j) => ({
            id: `toolu_t10_g${sIdx}_${j}`,
            name: 'Bash',
            input: { command: `echo global-ad-${sIdx}-${j}` },
            decisionReason: `Global denial ${sIdx}-${j}`,
          })),
        },
        { say: `G${sIdx} done` },
      ]);
      const cG = await inst.api('POST', '/api/chat', { sessionId: extraSid, cwd: inst.ws, prompt: `T10G${sIdx} R358_SCRIPT:t10-ad-g${sIdx}`, permissionMode: 'auto' });
      const sG = inst.openSse(cG.body.pid);
      await sG.waitEvent((e) => e?.type === 'done', 15_000);
      sG.close();
    }

    await sleep(300);
    const allAuto = (await inst.getPendingPermissions()).filter((p) => p.kind === 'auto_denial');
    assert.equal(allAuto.length, 64, `全局 auto_denial 总数上限必须严格为 64，实际 ${allAuto.length}`);
    assert.equal(allAuto.some((p) => p.id === cardB.id), false, '全局超 64 时最早的会话 B auto_denial 卡应按全局 FIFO 淘汰');
    assert.ok(
      ws.msgs.some((m) => m?.type === 'permission:resolved' && m.id === cardB.id && m.decision === 'superseded'),
      '全局 FIFO 淘汰应推送 decision="superseded"',
    );
  } finally {
    for (const h of extHangs) h.abort();
    ws.close();
    await inst.stop();
  }
});
