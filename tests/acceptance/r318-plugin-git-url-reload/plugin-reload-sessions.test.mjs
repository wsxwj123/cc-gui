// r318-plugin-git-url-reload 黑盒验收测试 · 组 3：常驻会话安全热重载（空闲复用、写接口联动、忙碌/初始化/超时隔离、老 CLI 降级与正交冷启边界）
// 覆盖接口文档行为清单 12–15、17–18 及对应错误契约（涉及假 CLI 拦截 SDK 聊天会话槽，Windows 下显式 skip）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer as _createIsolatedServer,
  sleep,
  waitFor,
} from './helpers/harness.mjs';

const createIsolatedServer = (tag, opts = {}) => _createIsolatedServer(tag, {
  portRange: [6790, 6799],
  ...opts,
});

const isProcessAlive = (pid) => {
  try { process.kill(Number(pid), 0); return true; } catch (e) { return !(e && e.code === 'ESRCH'); }
};

test('T14 [空闲会话热重载与进程复用·行为12a & 17] 手动 POST /api/plugins/reload 发 refuse_if_busy:true、返完整统计、WS 推 plugins-changed，下条消息复用原进程不冷启', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t14');
  const ws = await inst.openWs();
  try {
    inst.seedInstalledPlugin('demo-a@mkt-a', { version: '1.0.0', enabled: true });

    const sid = crypto.randomUUID();
    const turn1 = await inst.runSimpleTurn(sid, 'T14 turn 1');
    assert.ok(turn1.cliPid, `首回合应获取到假 CLI 进程 PID: ${turn1.resultText}`);
    assert.equal(turn1.reloadCount, 0);

    // 模拟盘上新装一个插件，再触发手动全量热重载
    inst.seedInstalledPlugin('demo-b@mkt-b', { version: '2.0.0', enabled: true });
    const rel = await inst.api('POST', '/api/plugins/reload', {});
    assert.equal(rel.status, 200, `热重载应返回 200: ${rel.text}`);
    assert.equal(rel.body?.ok, true);
    assert.equal(rel.body?.reload?.total, 1, rel.text);
    assert.equal(rel.body?.reload?.reloaded, 1, rel.text);
    assert.equal(rel.body?.reload?.busy, 0, rel.text);
    assert.equal(rel.body?.reload?.unsupported, 0, rel.text);
    assert.equal(rel.body?.reload?.failed, 0, rel.text);

    const s0 = rel.body.reload.sessions[0];
    assert.equal(s0.sessionId, sid);
    assert.equal(s0.status, 'reloaded');
    assert.equal(s0.pluginCount, 2, `热重载后应反映 2 个已启用插件: ${JSON.stringify(s0)}`);
    assert.equal(s0.commandCount, 3, `命令数应含 builtin + 2 个插件命令: ${JSON.stringify(s0)}`);
    assert.equal(s0.agentCount, 3, `子代理数应含 Explore + 2 个插件代理: ${JSON.stringify(s0)}`);
    assert.equal(s0.mcpServerCount, 1);
    assert.equal(s0.errorCount, 0);

    // 验证假 CLI 收到了带拒绝忙碌标志的 reload_plugins 控制请求
    const reqLog = inst.readCliLogs().find((r) => r.kind === 'reload_plugins_req' && r.sid === sid);
    assert.ok(reqLog, '假 CLI 应收到 reload_plugins 控制请求');
    assert.equal(
      reqLog.request?.refuse_if_busy === true || reqLog.request?.refuseIfBusy === true,
      true,
      `reload_plugins 请求须携带 refuse_if_busy=true 标志，实得: ${JSON.stringify(reqLog.request)}`,
    );

    // 验证 WS 收到 plugins-changed 广播
    const wsEv = await ws.waitMsg((m) => m && m.type === 'plugins-changed', 8_000);
    assert.ok(wsEv, `热重载后 WS 应广播 plugins-changed: ${JSON.stringify(ws.msgs)}`);
    assert.equal(wsEv.reload?.reloaded, 1);
    assert.equal(typeof wsEv.ts, 'number');

    // 发送下一条消息：应复用原进程不冷重启，且 R318_RELOADS=1
    const turn2 = await inst.runSimpleTurn(sid, 'T14 turn 2 after reload');
    assert.equal(turn2.cliPid, turn1.cliPid, `errorCount=0 热重载成功后下条消息应复用原进程(${turn1.cliPid})，实得 ${turn2.cliPid}`);
    assert.equal(turn2.reloadCount, 1, `复用进程应保留热重载后的新插件状态(reloadCount=1)，实得 ${turn2.reloadCount}`);
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T15 [既有插件写接口联动·行为12b] disable / enable / update(无变化跳过与有变化重载) / uninstall / install 均返回 reload 并广播，空闲会话全程复用不冷启', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t15');
  const ws = await inst.openWs();
  try {
    const plugId = 'alpha@demo-mkt';
    inst.seedInstalledPlugin(plugId, { version: '1.0.0', enabled: true });
    inst.seedKnownMarketplace('demo-mkt', {
      url: 'https://github.com/team/demo-mkt.git',
      plugins: [{ name: 'alpha', source: './p', version: '1.0.0', description: 'Alpha' }],
    });

    const sid = crypto.randomUUID();
    const t1 = await inst.runSimpleTurn(sid, 'T15 initial turn');
    assert.ok(t1.cliPid);

    // 1. PUT /api/plugins/:name/disable → 联动热重载
    const dis = await inst.api('PUT', `/api/plugins/${encodeURIComponent(plugId)}/disable`);
    assert.equal(dis.status, 200, dis.text);
    assert.equal(dis.body?.reload?.total, 1, `disable 应附加 reload 摘要: ${dis.text}`);
    assert.equal(dis.body?.reload?.reloaded, 1, dis.text);

    // 2. PUT /api/plugins/:name/enable → 联动热重载
    const ena = await inst.api('PUT', `/api/plugins/${encodeURIComponent(plugId)}/enable`);
    assert.equal(ena.status, 200, ena.text);
    assert.equal(ena.body?.reload?.reloaded, 1, `enable 应联动热重载: ${ena.text}`);

    // 3. POST /api/plugins/:name/update（版本无变化 changed=false）→ 跳过热重载且 skippedUnchanged: true
    inst.setCliConfig({ updateChanged: false });
    const reloadCountBefore = inst.readCliLogs().filter((r) => r.kind === 'reload_plugins_req').length;
    const updSame = await inst.api('POST', `/api/plugins/${encodeURIComponent(plugId)}/update`);
    assert.equal(updSame.status, 200, updSame.text);
    assert.equal(updSame.body?.changed, false, `无版本变化时 changed 应为 false: ${updSame.text}`);
    assert.deepEqual(updSame.body?.reload, {
      total: 0,
      reloaded: 0,
      busy: 0,
      unsupported: 0,
      failed: 0,
      sessions: [],
      skippedUnchanged: true,
    });
    const reloadCountAfterSame = inst.readCliLogs().filter((r) => r.kind === 'reload_plugins_req').length;
    assert.equal(reloadCountAfterSame, reloadCountBefore, 'update changed=false 绝不得向会话下发 reload_plugins');

    // 4. POST /api/plugins/:name/update（版本有变化 changed=true）→ 联动热重载
    inst.setCliConfig({ updateChanged: true, nextPluginVersion: '1.1.0' });
    const updNew = await inst.api('POST', `/api/plugins/${encodeURIComponent(plugId)}/update`);
    assert.equal(updNew.status, 200, updNew.text);
    assert.equal(updNew.body?.changed, true, `版本升级后 changed 应为 true: ${updNew.text}`);
    assert.equal(updNew.body?.reload?.reloaded, 1, `版本升级后应联动热重载: ${updNew.text}`);

    // 5. DELETE /api/plugins/:name → 联动热重载
    const del = await inst.api('DELETE', `/api/plugins/${encodeURIComponent(plugId)}`);
    assert.equal(del.status, 200, del.text);
    assert.equal(del.body?.reload?.reloaded, 1, `uninstall 应联动热重载: ${del.text}`);

    // 6. POST /api/plugins/install → 联动热重载
    const ins = await inst.api('POST', '/api/plugins/install', { name: 'alpha', marketplace: 'demo-mkt' });
    assert.equal(ins.status, 200, `既有 POST /api/plugins/install 应 200: ${ins.text}`);
    assert.equal(ins.body?.reload?.reloaded, 1, `install 应联动热重载: ${ins.text}`);

    // WS 收到至少一次 plugins-changed
    const wsEv = await ws.waitMsg((m) => m && m.type === 'plugins-changed', 8_000);
    assert.ok(wsEv, '写接口联动热重载应广播 plugins-changed');

    // 整个系列变更后下条消息仍复用原进程
    const t2 = await inst.runSimpleTurn(sid, 'T15 turn after writes');
    assert.equal(t2.cliPid, t1.cliPid, `连续安全热重载后应复用原进程(${t1.cliPid})，实得 ${t2.cliPid}`);
    assert.ok(t2.reloadCount >= 5, `原进程应累计收到 5 次真实变更的热重载，实得 ${t2.reloadCount}`);
  } finally {
    ws.close();
    await inst.stop();
  }
});

test('T16 [三态并发会话·行为13] 空闲重载、回合忙碌(reload_plugins_busy)与初始化握手中(reload_plugins_initializing)均不打断；全量重载推进换代使被跳过会话下条消息自动冷启', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t16');
  const busyRelease = 't16-busy-release';
  const busyEntered = 't16-busy-entered';
  const initRelease = 't16-init-release';
  try {
    // S1：空闲常驻会话
    const s1 = crypto.randomUUID();
    const s1Turn1 = await inst.runSimpleTurn(s1, 'T16 S1 idle setup');
    assert.ok(s1Turn1.cliPid);

    // S2：回合进行中的忙碌会话
    const s2 = crypto.randomUUID();
    inst.writeScript('t16-busy', [
      { touchFile: busyEntered },
      { waitFile: busyRelease, timeoutMs: 30_000 },
      { say: 'T16_S2_COMPLETED_INTACT PID={{PID}}' },
    ]);
    const s2Chat = await inst.api('POST', '/api/chat', {
      sessionId: s2,
      cwd: inst.ws,
      prompt: 'T16 S2 R318_SCRIPT:t16-busy',
      permissionMode: 'default',
    });
    assert.equal(s2Chat.status, 200, s2Chat.text);
    const s2Sse = inst.openSse(s2Chat.body.pid);

    // 等待 S2 真正进入回合运行态
    const s2TurnLog = await waitFor(
      () => inst.readCliLogs().find((r) => r.kind === 'turn' && r.sid === s2),
      15_000,
      50,
    );
    assert.ok(s2TurnLog, '前置: S2 应进入回合忙碌态');

    // S3：初始化握手中的会话
    const s3 = crypto.randomUUID();
    inst.setInitHoldBySid(s3, { waitFile: initRelease, timeoutMs: 30_000 });
    const s3ChatPromise = inst.api('POST', '/api/chat', {
      sessionId: s3,
      cwd: inst.ws,
      prompt: 'T16 S3 initializing',
      permissionMode: 'default',
    });
    const s3InitLog = await waitFor(
      () => inst.readCliLogs().find((r) => r.kind === 'init_received' && r.sid === s3),
      15_000,
      50,
    );
    assert.ok(s3InitLog, '前置: S3 应停在 initialize 握手阶段');

    try {
      // 全量手动热重载
      const rel = await inst.api('POST', '/api/plugins/reload', {});
      assert.equal(rel.status, 200, `混合三态热重载应返回 200: ${rel.text}`);
      assert.equal(rel.body?.ok, true);
      assert.equal(rel.body?.reload?.total, 3, `应统计全部 3 个会话: ${rel.text}`);
      assert.equal(rel.body?.reload?.reloaded, 1, rel.text);
      assert.equal(rel.body?.reload?.busy, 2, rel.text);
      assert.equal(rel.body?.reload?.unsupported, 0, `初始化中会话绝不得误报为 unsupported: ${rel.text}`);
      assert.equal(rel.body?.reload?.failed, 0, rel.text);

      const bySid = new Map(rel.body.reload.sessions.map((x) => [x.sessionId, x]));
      assert.equal(bySid.get(s1)?.status, 'reloaded');
      assert.equal(bySid.get(s2)?.status, 'busy');
      assert.equal(bySid.get(s2)?.code, 'reload_plugins_busy');
      assert.ok(String(bySid.get(s2)?.reason || '').trim().length > 0, 'S2 应给出清晰中文提示');
      assert.equal(bySid.get(s3)?.status, 'busy');
      assert.equal(bySid.get(s3)?.code, 'reload_plugins_initializing', `S3 应精确标为 reload_plugins_initializing: ${JSON.stringify(bySid.get(s3))}`);
      assert.ok(String(bySid.get(s3)?.reason || '').trim().length > 0, 'S3 应给出清晰中文提示');

      // 验证未向 S2 / S3 发送 reload_plugins，且 S2 进程完好存活
      const reloadReqs = inst.readCliLogs().filter((r) => r.kind === 'reload_plugins_req');
      assert.equal(reloadReqs.some((r) => r.sid === s2), false, '不得向忙碌会话 S2 发送 reload_plugins');
      assert.equal(reloadReqs.some((r) => r.sid === s3), false, '不得向初始化中会话 S3 发送 reload_plugins');
      assert.equal(isProcessAlive(s2TurnLog.pid), true, '忙碌会话 S2 进程不得被中断');

      // 放行 S2 与 S3，验证两者的回合均完好无损完成
      inst.touchCtl(busyRelease);
      inst.touchCtl(initRelease);

      const s2Done = await s2Sse.waitEvent((e) => e && e.type === 'done', 15_000);
      assert.ok(s2Done, 'S2 放行后应完好结束回合');
      assert.equal(
        s2Sse.events.some((e) => e?.type === 'assistant' && JSON.stringify(e).includes('T16_S2_COMPLETED_INTACT')),
        true,
        'S2 应输出完整正文无损坏',
      );

      const s3Chat = await s3ChatPromise;
      assert.equal(s3Chat.status, 200, `S3 放行后应正常返回 200: ${s3Chat.text}`);
      const s3Sse = inst.openSse(s3Chat.body.pid);
      try {
        const s3Done = await s3Sse.waitEvent((e) => e && e.type === 'done', 15_000);
        assert.ok(s3Done, 'S3 放行后应完好结束首回合');
      } finally {
        s3Sse.close();
      }

      // 全量手动重载推进了全局换代时间戳：被跳过的 S2 发下一条消息应自动冷启新进程加载新插件
      const s2Next = await inst.runSimpleTurn(s2, 'T16 S2 next turn after full reload');
      assert.notEqual(s2Next.cliPid, s2TurnLog.pid, `被全量重载跳过的 S2 在下条消息应冷启新进程（旧=${s2TurnLog.pid}, 新=${s2Next.cliPid}）`);

      // 而 S3 在空闲后再次手动热重载应能直接成功重载（不需冷启）
      const relS3 = await inst.api('POST', '/api/plugins/reload', { sessionId: s3 });
      assert.equal(relS3.status, 200, relS3.text);
      assert.equal(relS3.body?.reload?.reloaded, 1, `S3 转为空闲后再次热重载应成功: ${relS3.text}`);
    } finally {
      inst.touchCtl(busyRelease);
      inst.touchCtl(initRelease);
      s2Sse.close();
    }
  } finally {
    await inst.stop();
  }
});

test('T17 [进程侧拒绝忙碌、定向隔离与并发锁·行为14a] 进程返 reload_plugins_busy 归入 busy 且不中断；定向重载不误伤其他会话；并发同会话重载不重叠撞车', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t17');
  try {
    const s1 = crypto.randomUUID();
    const s2 = crypto.randomUUID();
    const t1 = await inst.runSimpleTurn(s1, 'T17 S1 init');
    const t2 = await inst.runSimpleTurn(s2, 'T17 S2 init');
    assert.ok(t1.cliPid && t2.cliPid && t1.cliPid !== t2.cliPid);

    // 1. 进程侧瞬时拒绝 reload_plugins_busy + 定向 sessionId 不触碰 S2
    inst.setReloadRuleBySid(s1, { kind: 'busy_reject' });
    const rBusy = await inst.api('POST', '/api/plugins/reload', { sessionId: s1 });
    assert.equal(rBusy.status, 200, rBusy.text);
    assert.equal(rBusy.body?.reload?.total, 1, rBusy.text);
    assert.equal(rBusy.body?.reload?.busy, 1, rBusy.text);
    assert.equal(rBusy.body?.reload?.reloaded, 0, rBusy.text);
    assert.equal(rBusy.body?.reload?.failed, 0, rBusy.text);
    assert.equal(rBusy.body?.reload?.sessions?.[0]?.sessionId, s1);
    assert.equal(rBusy.body?.reload?.sessions?.[0]?.status, 'busy');
    assert.equal(rBusy.body?.reload?.sessions?.[0]?.code, 'reload_plugins_busy');

    assert.equal(isProcessAlive(t1.cliPid), true, '进程侧拒绝忙碌不得中断原进程');
    assert.equal(
      inst.readCliLogs().some((r) => r.kind === 'reload_plugins_req' && r.sid === s2),
      false,
      '定向重载 S1 不得触碰无关会话 S2',
    );
    // 定向重载 S1 不推进全局换代，S2 发下一条消息仍应复用原进程 t2.cliPid
    const t2Next = await inst.runSimpleTurn(s2, 'T17 S2 unaffected');
    assert.equal(t2Next.cliPid, t2.cliPid, '定向重载 S1 不得误伤 S2 的常驻热复用');
    // S1 也不阻塞后续对话
    const t1AfterBusy = await inst.runSimpleTurn(s1, 'T17 S1 after busy reject');
    assert.ok(t1AfterBusy.cliPid, 'S1 进程侧忙碌拒绝后后续对话应正常完成');

    // 2. 并发对同一会话发起两次热重载：第一路在途（延迟 900ms），第二路被并发保护归入 busy，不向进程发重叠请求
    inst.clearCliLogs();
    inst.setReloadRuleBySid(s2, { kind: 'ok', delayMs: 900 });
    const pA = inst.api('POST', '/api/plugins/reload', { sessionId: s2 });
    await sleep(120);
    const pB = inst.api('POST', '/api/plugins/reload', { sessionId: s2 });
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA.status, 200, resA.text);
    assert.equal(resB.status, 200, resB.text);

    const statuses = [resA.body?.reload?.sessions?.[0]?.status, resB.body?.reload?.sessions?.[0]?.status].sort();
    assert.deepEqual(statuses, ['busy', 'reloaded'], `并发重入同一会话应 1 次 reloaded + 1 次 busy 拦截，实得 A=${resA.text} B=${resB.text}`);
    const busySide = resA.body?.reload?.sessions?.[0]?.status === 'busy' ? resA.body.reload.sessions[0] : resB.body.reload.sessions[0];
    assert.equal(busySide.code, 'reload_plugins_busy');
    const s2Reqs = inst.readCliLogs().filter((r) => r.kind === 'reload_plugins_req' && r.sid === s2);
    assert.equal(s2Reqs.length, 1, `并发重载锁应阻止向同一进程并发发两次 reload_plugins，实发 ${s2Reqs.length} 次`);
  } finally {
    await inst.stop();
  }
});

test('T18 [单槽超时容错与退出热复用池·行为14b] 悬挂超时会话归入 failed(reload_plugins_failed) 不阻塞其他会话、服务零崩溃、下条消息自动冷启不卡死', { skip: WIN_SDK_FAKE_CLI_SKIP, timeout: 60_000 }, async () => {
  const inst = await createIsolatedServer('t18');
  try {
    const sHang = crypto.randomUUID();
    const sGood = crypto.randomUUID();
    const tHang = await inst.runSimpleTurn(sHang, 'T18 hang session');
    const tGood = await inst.runSimpleTurn(sGood, 'T18 good session');
    assert.ok(tHang.cliPid && tGood.cliPid);

    inst.setReloadRuleBySid(sHang, { kind: 'hang' });
    inst.setReloadRuleBySid(sGood, { kind: 'ok' });

    const rel = await inst.api('POST', '/api/plugins/reload', {}, { timeoutMs: 45_000 });
    assert.equal(rel.status, 200, `含单槽超时时主接口仍应返回 200: ${rel.text}`);
    assert.equal(rel.body?.ok, true);
    assert.equal(rel.body?.reload?.total, 2, rel.text);
    assert.equal(rel.body?.reload?.reloaded, 1, rel.text);
    assert.equal(rel.body?.reload?.failed, 1, rel.text);

    const bySid = new Map(rel.body.reload.sessions.map((x) => [x.sessionId, x]));
    assert.equal(bySid.get(sGood)?.status, 'reloaded');
    assert.equal(bySid.get(sHang)?.status, 'failed');
    assert.equal(bySid.get(sHang)?.code, 'reload_plugins_failed', `超时槽位错误码应为 reload_plugins_failed: ${JSON.stringify(bySid.get(sHang))}`);

    // 服务进程健康存活且无未捕获异常
    const health = await inst.api('GET', '/api/health');
    assert.equal(health.status, 200, '单槽重载超时不得导致服务崩溃');
    assert.equal(/UnhandledPromiseRejection|uncaughtException/i.test(inst.getStderr()), false, `stderr 不得含未捕获异常: ${inst.getStderr()}`);

    // 超时槽退出热复用池：下一条消息立即冷启新进程正常回复，不与旧重载撞车或卡死
    inst.setReloadRuleBySid(sHang, { kind: 'ok' });
    const tHangNext = await inst.runSimpleTurn(sHang, 'T18 recover turn');
    assert.notEqual(tHangNext.cliPid, tHang.cliPid, `超时槽位退出热复用池后下条消息应冷启新进程（旧=${tHang.cliPid}, 新=${tHangNext.cliPid}）`);
  } finally {
    await inst.stop();
  }
});

test('T19 [旧版外置 CLI 安全降级·行为15] 未宣告安全热重载能力的会话不发 reload_plugins、归入 unsupported(reload_plugins_unsupported)、不中断进程、下条消息自动冷启生效', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t19', {
    cliConfig: {
      version: '2.1.120 (Claude Code)',
      legacyNoSafeReload: true,
    },
  });
  try {
    await inst.trustWorkspaceViaApi();
    inst.seedInstalledPlugin('legacy-plug@mkt', { version: '1.0.0', enabled: true });
    const sid = crypto.randomUUID();
    const t1 = await inst.runSimpleTurn(sid, 'T19 legacy CLI turn 1');
    assert.ok(t1.cliPid);

    const rel = await inst.api('POST', '/api/plugins/reload', {});
    assert.equal(rel.status, 200, rel.text);
    assert.equal(rel.body?.ok, true);
    assert.equal(rel.body?.reload?.total, 1, rel.text);
    assert.equal(rel.body?.reload?.unsupported, 1, rel.text);
    assert.equal(rel.body?.reload?.reloaded, 0, rel.text);
    assert.equal(rel.body?.reload?.busy, 0, rel.text);
    assert.equal(rel.body?.reload?.failed, 0, rel.text);

    const s0 = rel.body.reload.sessions[0];
    assert.equal(s0.sessionId, sid);
    assert.equal(s0.status, 'unsupported');
    assert.equal(s0.code, 'reload_plugins_unsupported');

    // 严禁向旧版 CLI 下发可能忽略忙碌保护的 reload_plugins 请求
    assert.equal(
      inst.readCliLogs().some((r) => r.kind === 'reload_plugins_req' && r.sid === sid),
      false,
      '不支持安全热重载的旧版 CLI 绝不得收到 reload_plugins 控制请求',
    );
    // 重载调用本身不强杀旧进程
    assert.equal(isProcessAlive(t1.cliPid), true, '旧版 CLI 会话在热重载降级时不应被立即中止');

    // 下一条消息自动冷启新进程加载新插件
    const t2 = await inst.runSimpleTurn(sid, 'T19 legacy CLI turn 2');
    assert.notEqual(t2.cliPid, t1.cliPid, `降级后的旧版 CLI 会话在下条消息应自动冷启新进程（旧=${t1.cliPid}, 新=${t2.cliPid}）`);
  } finally {
    await inst.stop();
  }
});

test('T20 [正交边界·行为18 & errorCount>0] 热重载成功后外部修改 Provider 或 MCP 配置，下条消息仍冷启不吞变更；热重载 errorCount>0 时下条消息同样冷启', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t20');
  try {
    // 子场景 A：热重载成功后切换 Provider 配置 → 下条消息仍冷启
    const sProv = crypto.randomUUID();
    const tp1 = await inst.runSimpleTurn(sProv, 'T20 provider session turn 1');
    assert.ok(tp1.cliPid);

    const relA = await inst.api('POST', '/api/plugins/reload', { sessionId: sProv });
    assert.equal(relA.status, 200, relA.text);
    assert.equal(relA.body?.reload?.reloaded, 1);
    assert.equal(relA.body?.reload?.sessions?.[0]?.errorCount, 0);

    const createdProv = await inst.api('POST', '/api/custom-providers', {
      name: 'R318-Switch-Test',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:19998',
      apiKey: 'r318-dummy-key-1',
      models: ['claude-sonnet-4-6'],
      defaultModel: 'claude-sonnet-4-6',
    });
    assert.equal(createdProv.status, 200, `创建自定义 Provider 应 200: ${createdProv.text}`);
    const sw = await inst.api('POST', '/api/provider/switch', { id: createdProv.body.id });
    assert.equal(sw.status, 200, `切换 Provider 应 200: ${sw.text}`);

    const tp2 = await inst.runSimpleTurn(sProv, 'T20 provider session turn 2');
    assert.notEqual(tp2.cliPid, tp1.cliPid, `热重载后若修改了 Provider 配置，下条消息仍须冷启新进程（旧=${tp1.cliPid}, 新=${tp2.cliPid}）`);

    // 子场景 B：热重载成功后修改 MCP 配置 → 下条消息仍冷启
    const sMcp = crypto.randomUUID();
    const tm1 = await inst.runSimpleTurn(sMcp, 'T20 mcp session turn 1');
    assert.ok(tm1.cliPid);

    const relB = await inst.api('POST', '/api/plugins/reload', { sessionId: sMcp });
    assert.equal(relB.status, 200, relB.text);
    assert.equal(relB.body?.reload?.reloaded, 1);

    const addMcp = await inst.api('POST', '/api/mcp', {
      name: 'r318-added-mcp',
      scope: 'user',
      transport: 'http',
      url: 'https://example.com/mcp',
    });
    assert.equal(addMcp.status, 200, `新增用户级 MCP 应 200: ${addMcp.text}`);

    const tm2 = await inst.runSimpleTurn(sMcp, 'T20 mcp session turn 2');
    assert.notEqual(tm2.cliPid, tm1.cliPid, `热重载后若修改了 MCP 配置，下条消息仍须冷启新进程（旧=${tm1.cliPid}, 新=${tm2.cliPid}）`);

    // 子场景 C：热重载返回 errorCount > 0 → 下条消息不复用原进程，改为冷启
    const sErr = crypto.randomUUID();
    const te1 = await inst.runSimpleTurn(sErr, 'T20 errCount session turn 1');
    assert.ok(te1.cliPid);

    inst.setReloadRuleBySid(sErr, { kind: 'ok', errorCount: 2 });
    const relC = await inst.api('POST', '/api/plugins/reload', {});
    assert.equal(relC.status, 200, relC.text);
    const errRec = relC.body?.reload?.sessions?.find((x) => x.sessionId === sErr);
    assert.equal(errRec?.status, 'reloaded');
    assert.equal(errRec?.errorCount, 2);

    const te2 = await inst.runSimpleTurn(sErr, 'T20 errCount session turn 2');
    assert.notEqual(te2.cliPid, te1.cliPid, `热重载 errorCount>0 时下条消息不应复用原进程，应冷启新进程（旧=${te1.cliPid}, 新=${te2.cliPid}）`);
  } finally {
    await inst.stop();
  }
});
