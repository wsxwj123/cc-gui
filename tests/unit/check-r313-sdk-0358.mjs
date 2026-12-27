#!/usr/bin/env node
// r313 白盒单测：覆盖 6 大模块核心纯函数与内部行为边界
// 1. claude-resolver: 版本解析、投递模式判定、SDK 捆绑版本读取、createBinaryProbeCache(stat 跟随软链/TTL/in-flight/LRU)
// 2. chat.js: composeSessionSettingsLayer、parsePermissionModeReceipt、applyPermissionModeToSlots(偏移/非法中止/多槽位最严收敛)
// 3. permissions.js: dropPendingForProc 与 resolvePendingForSession(allowedProcIds 过滤)
// 4. mcp.js: assertSafeName 防注入、buildAddJsonConfig(stdio 数组保真 & http/sse 不写 env)、redactSecretValues 脱敏
// 5. chat.js + liveStatus.js: 心跳排除状态机、computeRetryWaitMs(6h 上限)、shouldStallWatchdogFire、formatHookHeartbeatStatus、formatApiRetryStatus
// 6. subscription-usage.js + UsagePanel.jsx: roundPrecisePercent、parseCliUsageWindows、stale 旧缓存补齐 percentPrecise: null、formatSubscriptionRowMetrics
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r313-unit-')));
const HOME = path.join(ROOT, 'home');
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
fs.mkdirSync(path.join(HOME, '.claude-gui'), { recursive: true });

const resolver = await import('../../server/utils/claude-resolver.js');
const permShared = await import('../../server/utils/perm-shared.js');
const permissions = await import('../../server/routes/permissions.js');
const chat = await import('../../server/routes/chat.js');
const mcp = await import('../../server/routes/mcp.js');
const subUsage = await import('../../server/routes/subscription-usage.js');
const liveStatus = await import('../../client/src/utils/liveStatus.js');

test.after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('claude-resolver: 版本解析、投递模式门控与捆绑 SDK 版本读取', async () => {
  assert.deepEqual(resolver.parseCliVersion('2.1.358 (Claude Code)'), [2, 1, 358]);
  assert.equal(resolver.parseCliVersion('invalid'), null);
  assert.equal(resolver.versionAtLeast([2, 1, 326], [2, 1, 326]), true);
  assert.equal(resolver.versionAtLeast([2, 1, 325], [2, 1, 326]), false);
  assert.equal(resolver.versionAtLeast(null, [2, 1, 326]), false);

  assert.deepEqual(resolver.resolveDeliveryModes([2, 1, 325]), { mcpServersDelivery: 'argv', settingsDelivery: 'argv' });
  assert.deepEqual(resolver.resolveDeliveryModes([2, 1, 326]), { mcpServersDelivery: 'initialize', settingsDelivery: 'argv' });
  assert.deepEqual(resolver.resolveDeliveryModes([2, 1, 327]), { mcpServersDelivery: 'initialize', settingsDelivery: 'initialize' });
  assert.deepEqual(resolver.resolveDeliveryModes(null), { mcpServersDelivery: 'argv', settingsDelivery: 'argv' });

  const bundled = await resolver.getSdkCliVersion(null);
  assert.deepEqual(bundled, [2, 1, 358], '捆绑 CLI 版本应从 SDK package.json 读取为 2.1.358');
  const bundledPath = resolver.bundledSdkCliPath();
  if (bundledPath) {
    assert.deepEqual(await resolver.getSdkCliVersion(bundledPath), [2, 1, 358], '显式传入捆绑 CLI 路径应短路复用捆绑版本号');
  }

  // POSIX: 忽略 SIGTERM 的探测脚本（含子进程）超时后必须在 <1000ms 内被 -pid SIGKILL 整组杀净
  if (process.platform !== 'win32') {
    const pidFile = path.join(ROOT, 'stubborn-probe.pid');
    const childPidFile = path.join(ROOT, 'stubborn-child.pid');
    const stubScript = path.join(ROOT, 'stubborn-probe.sh');
    fs.writeFileSync(
      stubScript,
      `#!/bin/sh\ntrap '' TERM\necho $$ > ${JSON.stringify(pidFile)}\nsleep 30 &\necho $! > ${JSON.stringify(childPidFile)}\nwait\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(stubScript, 0o755);

    // 给新建脚本预留 macOS 沙盒/首次 exec 校验时间，确保进入 trap '' TERM 并写出 PID 后再触发超时
    const probeRes = await resolver.execBinaryProbe(stubScript, [], 900);
    const tAfterTimeout = Date.now();
    assert.deepEqual(probeRes, { ok: false, stdout: '' });

    const readPid = (f) => {
      if (!fs.existsSync(f)) return null;
      const n = Number(fs.readFileSync(f, 'utf8').trim());
      return Number.isInteger(n) && n > 0 ? n : null;
    };
    const isGone = (pid) => {
      try { process.kill(pid, 0); return false; } catch (e) { return Boolean(e && e.code === 'ESRCH'); }
    };
    const rootPid = readPid(pidFile);
    const subPid = readPid(childPidFile);
    assert.ok(rootPid, '假探测脚本应写出自身 PID');

    let allDead = false;
    while (Date.now() - tAfterTimeout < 1000) {
      if (isGone(rootPid) && (!subPid || isGone(subPid))) { allDead = true; break; }
      await new Promise((r) => setTimeout(r, 40));
    }
    if (!allDead) {
      try { process.kill(-rootPid, 'SIGKILL'); } catch {}
      try { process.kill(rootPid, 'SIGKILL'); } catch {}
      if (subPid) { try { process.kill(subPid, 'SIGKILL'); } catch {} }
    }
    assert.equal(allDead, true, '忽略 SIGTERM 的探测进程组必须在 <1000ms 内被 SIGKILL 彻底终止');
  }
});

test('chat.js: verifyInitHandshake 链式校验失败立即触发 onErr 且不挂死', async () => {
  // 1) CLI resolve { settings_applied: false } 后永不退出，应 <500ms 触发 onErr 且保留精确安全文案
  const t0 = Date.now();
  let err1 = null;
  let ok1 = false;
  const errPromise1 = new Promise((resolve) => {
    chat.verifyInitHandshake(Promise.resolve({ settings_applied: false }), {
      requireSettingsApplied: true,
      onOk: () => { ok1 = true; },
      onErr: (e) => { err1 = e; resolve(e); },
    });
  });
  await errPromise1;
  assert.equal(ok1, false);
  assert.ok(Date.now() - t0 < 500, 'settings_applied=false 必须立即失败收口，不得等待 15s 超时');
  assert.match(String(err1?.message || ''), /会话安全设置层/);

  // 2) settings_applied=true 但 mcp_servers_applied=false 立即触发 onErr
  let err2 = null;
  await new Promise((resolve) => {
    chat.verifyInitHandshake(Promise.resolve({ settings_applied: true, mcp_servers_applied: false }), {
      requireSettingsApplied: true,
      requireMcpApplied: true,
      onErr: (e) => { err2 = e; resolve(e); },
    });
  });
  assert.match(String(err2?.message || ''), /受控 MCP 服务/);

  // 3) shouldIgnoreError 命中时不触发 onErr；非忽略 reject 立即触发 onErr
  let ignoredErrCalled = false;
  const vIgnored = chat.verifyInitHandshake(Promise.reject(new Error('retryable onFailure')), {
    requireSettingsApplied: true,
    shouldIgnoreError: (e) => /retryable/.test(String(e?.message || '')),
    onErr: () => { ignoredErrCalled = true; },
  });
  await assert.rejects(vIgnored, /retryable/);
  assert.equal(ignoredErrCalled, false);

  let okAll = false;
  const vOk = chat.verifyInitHandshake(Promise.resolve({ settings_applied: true, mcp_servers_applied: true }), {
    requireSettingsApplied: true,
    requireMcpApplied: true,
    onOk: () => { okAll = true; },
  });
  await vOk;
  assert.equal(okAll, true);
});

test('claude-resolver: createBinaryProbeCache 覆盖软链 stat、TTL、in-flight 去重与 LRU 上限', async () => {
  let clock = 10_000;
  let probeCalls = 0;
  const targetA = path.join(ROOT, 'bin-a');
  const targetB = path.join(ROOT, 'bin-b');
  const link = path.join(ROOT, 'bin-link');
  fs.writeFileSync(targetA, 'aaa');
  fs.writeFileSync(targetB, 'bbbbbb');
  if (process.platform !== 'win32') fs.symlinkSync(targetA, link);

  let mode = 'ok-false';
  let releaseInflight = null;
  const cache = resolver.createBinaryProbeCache({
    ttlOkMs: 60_000,
    ttlFailMs: 5_000,
    maxEntries: 2,
    now: () => clock,
    probe: async (bin) => {
      probeCalls += 1;
      if (mode === 'hold') {
        await new Promise((r) => { releaseInflight = r; });
        return { ok: true, value: 'held:' + bin };
      }
      if (mode === 'ok-false') return { ok: true, value: false };
      if (mode === 'fail') return { ok: false };
      if (mode === 'throw') throw new Error('boom');
      return { ok: true, value: bin };
    },
  });

  // 确定结论 value:false 应走 60s ttlOkMs
  const r1 = await cache.get(targetA);
  assert.deepEqual(r1, { ok: true, value: false });
  clock += 59_000;
  const r2 = await cache.get(targetA);
  assert.deepEqual(r2, { ok: true, value: false });
  assert.equal(probeCalls, 1, 'ok:true + value:false 在 60s 内应命中缓存');

  // 软链切换指向后 stat 变化应自动失效重探
  if (process.platform !== 'win32') {
    mode = 'ok-path';
    const l1 = await cache.get(link);
    assert.equal(l1.ok, true);
    const beforeSwitch = probeCalls;
    fs.unlinkSync(link);
    fs.symlinkSync(targetB, link);
    await cache.get(link);
    assert.equal(probeCalls, beforeSwitch + 1, '软链指向新目标后 stat 变化必须触发重探');
  }

  // 失败与抛错走 5s ttlFailMs（且 stat 失败路径退回 binPath 并走短缓存）
  cache.clear();
  probeCalls = 0;
  mode = 'throw';
  const missing = path.join(ROOT, 'does-not-exist');
  assert.deepEqual(await cache.get(missing), { ok: false, value: null });
  clock += 4_000;
  assert.deepEqual(await cache.get(missing), { ok: false, value: null });
  assert.equal(probeCalls, 1, '5s 内失败短缓存应生效');
  clock += 2_000;
  mode = 'fail';
  assert.deepEqual(await cache.get(missing), { ok: false, value: null });
  assert.equal(probeCalls, 2, '超过 5s 失败短缓存应重探');

  // in-flight 去重
  cache.clear();
  probeCalls = 0;
  mode = 'hold';
  const p1 = cache.get(targetA);
  const p2 = cache.get(targetA);
  const p3 = cache.get(targetA);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(probeCalls, 1, '同 key 并发请求必须共享同一个 in-flight Promise');
  releaseInflight();
  const resAll = await Promise.all([p1, p2, p3]);
  assert.deepEqual(resAll.map((x) => x.value), [`held:${targetA}`, `held:${targetA}`, `held:${targetA}`]);

  // LRU 容量上限 2
  cache.clear();
  probeCalls = 0;
  mode = 'ok-path';
  const targetC = path.join(ROOT, 'bin-c');
  fs.writeFileSync(targetC, 'ccccccccc');
  await cache.get(targetA);
  await cache.get(targetB);
  await cache.get(targetA); // 刷新 A 为最近使用，B 变为最久未用
  await cache.get(targetC); // 淘汰 B
  assert.equal(cache.size(), 2);
  const beforeReprobe = probeCalls;
  await cache.get(targetA);
  assert.equal(probeCalls, beforeReprobe, 'A 应保留在缓存中');
  await cache.get(targetB);
  assert.equal(probeCalls, beforeReprobe + 1, 'B 应已被 LRU 淘汰并重探');
});

test('perm-shared & chat & permissions: 权限严格度全序、三态回执、多槽位最严收敛与按 procId 精确撤卡重裁', async () => {
  assert.deepEqual(
    ['plan', 'dontAsk', 'default', 'acceptEdits', 'auto', 'bypassPermissions'].map((m) => permShared.MODE_STRICTNESS[m]),
    [5, 4, 3, 2, 1, 0],
  );
  assert.equal(permShared.strictestPermissionMode(['bypassPermissions', 'acceptEdits', 'dontAsk']), 'dontAsk');
  assert.equal(permShared.strictestPermissionMode(['default', 'plan']), 'plan');
  assert.equal(permShared.strictestPermissionMode(['invalid']), null);

  assert.deepEqual(chat.parsePermissionModeReceipt('plan', undefined), { status: 'fallback', mode: 'plan', sdkMode: 'plan' });
  assert.deepEqual(chat.parsePermissionModeReceipt('plan', { mode: null }), { status: 'fallback', mode: 'plan', sdkMode: 'plan' });
  assert.deepEqual(chat.parsePermissionModeReceipt('plan', undefined, { expectReceipt: false }), { status: 'fallback', mode: 'plan', sdkMode: 'plan' });
  assert.deepEqual(chat.parsePermissionModeReceipt('plan', {}, { expectReceipt: false }), { status: 'fallback', mode: 'plan', sdkMode: 'plan' });
  assert.equal(chat.parsePermissionModeReceipt('plan', undefined, { expectReceipt: true }).status, 'invalid');
  assert.equal(chat.parsePermissionModeReceipt('plan', {}, { expectReceipt: true }).status, 'invalid');
  assert.equal(chat.parsePermissionModeReceipt('plan', { mode: null }, { expectReceipt: true }).status, 'invalid');
  assert.deepEqual(chat.parsePermissionModeReceipt('auto', { mode: 'default' }, { expectReceipt: true }), { status: 'ok', mode: 'default', sdkMode: 'default' });
  assert.equal(chat.parsePermissionModeReceipt('auto', { mode: '' }).status, 'invalid');
  assert.equal(chat.parsePermissionModeReceipt('auto', { mode: 'future_mode' }).status, 'invalid');

  // >= 2.1.358 槽位收到 SDK 折叠的 undefined → 中止并 409(failed[0].aborted=true)；< 2.1.358 或未知版本槽位 → 兼容回落
  const mkVerSlot = (runId, cliVersion) => ({
    runId,
    sessionId: `sid-ver-${runId}`,
    exitCode: null,
    guiMode: 'default',
    permissionMode: 'default',
    sdkMode: 'default',
    effectiveMode: 'default',
    cliVersion,
    listeners: new Set(),
    earlyLines: [],
    abortedFlag: false,
    abort: { abort() { this._aborted = true; } },
    input: { isClosed: () => false, close() {} },
    query: { setPermissionMode: async () => undefined },
  });
  const sNew = mkVerSlot('ver-new', [2, 1, 358]);
  const rNew = await chat.applyPermissionModeToSlots(new Map([[1, sNew]]), sNew.sessionId, 'bypassPermissions');
  assert.equal(rNew.delivered, 0);
  assert.equal(rNew.failed.length, 1);
  assert.equal(rNew.failed[0].aborted, true, '>=2.1.358 槽位收到 undefined 必须中止');
  assert.equal(sNew.closing, true);

  const sOld = mkVerSlot('ver-old', [2, 1, 320]);
  const rOld = await chat.applyPermissionModeToSlots(new Map([[1, sOld]]), sOld.sessionId, 'plan');
  assert.equal(rOld.delivered, 1);
  assert.equal(rOld.effectiveMode, 'plan');
  assert.equal(rOld.adjusted, false, '<2.1.358 外置旧 CLI 收到 undefined 保持向后兼容');

  const sMock = mkVerSlot('ver-mock', null);
  const rMock = await chat.applyPermissionModeToSlots(new Map([[1, sMock]]), sMock.sessionId, 'plan');
  assert.equal(rMock.delivered, 1);
  assert.equal(rMock.effectiveMode, 'plan');
  assert.equal(rMock.adjusted, false, '未设 cliVersion 的槽位默认保持向后兼容');

  // 多槽位分歧：slot1 回 acceptEdits、slot2 回 plan、slot3 回非法空串 → 最严为 plan，slot1 与 slot3 中止
  const mkSlot = (runId, reply) => ({
    runId,
    sessionId: 'sid-strict',
    exitCode: null,
    guiMode: 'default',
    permissionMode: 'default',
    sdkMode: 'default',
    effectiveMode: 'default',
    listeners: new Set(),
    earlyLines: [],
    eventLog: [],
    abort: new AbortController(),
    input: { close() { this._closed = true; }, isClosed() { return !!this._closed; } },
    query: { setPermissionMode: async () => reply },
  });
  const s1 = mkSlot('p1', { mode: 'acceptEdits' });
  const s2 = mkSlot('p2', { mode: 'plan' });
  const s3 = mkSlot('p3', { mode: '' });
  const res = await chat.applyPermissionModeToSlots(new Map([[1, s1], [2, s2], [3, s3]]), 'sid-strict', 'bypassPermissions');
  assert.equal(res.attempted, 3);
  assert.equal(res.delivered, 1);
  assert.equal(res.effectiveMode, 'plan');
  assert.equal(res.adjusted, true);
  assert.equal(s2.guiMode, 'plan');
  assert.equal(s2.effectiveMode, 'plan');
  assert.equal(s1.closing, true);
  assert.equal(s3.closing, true);
  assert.equal(res.abortedProcIds.has('p1'), true);
  assert.equal(res.abortedProcIds.has('p3'), true);
  assert.equal(res.survivingProcIds.has('p2'), true);
  assert.equal(s2.earlyLines.some((l) => l.includes('"mode_mismatch"') && l.includes('"effective":"plan"')), true);

  // permissions.js: 按 procId 精确撤卡 + 按 allowedProcIds 过滤重裁
  const pA = permissions.requestPermission({ toolName: 'Bash', toolInput: { command: 'echo 1' }, sessionId: 'sid-perm-p', procId: 'proc-dead' });
  const pB = permissions.requestPermission({ toolName: 'Bash', toolInput: { command: 'echo 2' }, sessionId: 'sid-perm-p', procId: 'proc-alive' });
  assert.equal(permissions.dropPendingForProc('proc-dead', '进程已中止'), 1);
  const deadRes = await pA;
  assert.equal(deadRes.decision, 'deny');
  permissions.resolvePendingForSession('sid-perm-p', () => ({ decision: 'allow' }), { allowedProcIds: new Set(['proc-alive']) });
  const aliveRes = await pB;
  assert.equal(aliveRes.decision, 'allow');

  // r313: 多槽位场景下单槽退出(dropPendingForSlot)仅清自身 procId 与无主卡,绝不误杀同会话仍存活槽位的挂起卡
  const sidMulti = 'sid-multi-slot-exit';
  const deadSlot = { runId: 'sdk-dead', sessionId: sidMulti, pumpEnded: true, exitCode: 0 };
  const aliveSlot = { runId: 'sdk-alive', sessionId: sidMulti, pumpEnded: false, exitCode: null };
  const procsMulti = new Map([['sdk-dead', deadSlot], ['sdk-alive', aliveSlot]]);

  const cardDead = permissions.requestPermission({ toolName: 'Write', toolInput: { file_path: '/tmp/dead.txt' }, sessionId: sidMulti, procId: 'sdk-dead' });
  const cardAlive = permissions.requestPermission({ toolName: 'Write', toolInput: { file_path: '/tmp/alive.txt' }, sessionId: sidMulti, procId: 'sdk-alive' });
  const cardUnowned = permissions.requestPermission({ toolName: 'Write', toolInput: { file_path: '/tmp/unowned.txt' }, sessionId: sidMulti });

  let aliveSettledEarly = false;
  cardAlive.then(() => { aliveSettledEarly = true; });
  assert.equal(chat.dropPendingForSlot(deadSlot, 'sdk-dead', { procs: procsMulti }), 1);
  const deadCardRes = await cardDead;
  const unownedCardRes = await cardUnowned;
  assert.equal(deadCardRes.decision, 'deny');
  assert.equal(deadCardRes.reason, 'CLI 进程已退出');
  assert.equal(unownedCardRes.decision, 'deny');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(aliveSettledEarly, false, '同会话仍存活槽位的挂起权限卡不得被退出槽位误清');
  assert.equal(permissions.pendingUserCardCount(sidMulti), 1, '存活槽位挂起卡应完好保留');

  // 最后一个存活槽位退出时,其挂起卡应正常清除并归零
  aliveSlot.pumpEnded = true;
  aliveSlot.exitCode = 0;
  assert.equal(chat.dropPendingForSlot(aliveSlot, 'sdk-alive', { procs: procsMulti }), 1);
  const aliveCardRes = await cardAlive;
  assert.equal(aliveCardRes.decision, 'deny');
  assert.equal(aliveCardRes.reason, 'CLI 进程已退出');
  assert.equal(permissions.pendingUserCardCount(sidMulti), 0);
});

test('mcp.js: assertSafeName 防注入、buildAddJsonConfig 与 redactSecretValues 脱敏', () => {
  for (const okName of ['my-srv', 'claude.ai Google Drive', 'a.b:c@d/e_1']) {
    assert.doesNotThrow(() => mcp.assertSafeName(okName));
  }
  for (const bad of ['', '   ', '-flag', ' -flag', 'a"b', 'a&calc', 'a|b', 'a<b', 'a>b', 'a^b', '%PATH%', 'a!b', 'a\nb', 'a\x00b']) {
    assert.throws(() => mcp.assertSafeName(bad), (e) => e.status === 400, `应拦截非法名: ${JSON.stringify(bad)}`);
  }

  // stdio 数组无损保留带空格参数；http/sse 不附带 env
  const stdioCfg = mcp.buildAddJsonConfig({
    transport: 'stdio',
    command: '/usr/bin/node',
    args: ['--file', 'my config.json'],
    env: { API_TOKEN: 'secret-token-xyz' },
  });
  assert.deepEqual(stdioCfg, {
    type: 'stdio',
    command: '/usr/bin/node',
    args: ['--file', 'my config.json'],
    env: { API_TOKEN: 'secret-token-xyz' },
  });
  const dropped = [];
  const httpCfg = mcp.buildAddJsonConfig({
    transport: 'http',
    url: 'https://example.invalid/mcp',
    headers: { Authorization: 'Bearer tok-9999', 'Bad Key': 'ignored' },
    env: { IGNORED: 'should-not-appear' },
  }, dropped);
  assert.deepEqual(httpCfg, {
    type: 'http',
    url: 'https://example.invalid/mcp',
    headers: { Authorization: 'Bearer tok-9999' },
  });
  assert.equal('env' in httpCfg, false, 'http/sse 配置不应附带 env 字段');
  assert.deepEqual(dropped, ['Bad Key']);

  // 脱敏按长度降序替换 >= 4 凭据值，同时覆盖含引号/反斜杠的 JSON 转义形式，不误伤 < 4 短串
  const redacted = mcp.redactSecretValues(
    'stderr: failed auth Bearer super-secret-key-123 and key=super-secret-key and short=abc',
    ['super-secret-key', 'Bearer super-secret-key-123', 'abc'],
  );
  assert.equal(redacted.includes('super-secret-key'), false);
  assert.equal(redacted.includes('abc'), true);
  assert.equal(redacted.includes('[REDACTED]'), true);

  const trickySecret = 'tok"quote\\slash-9988';
  const jsonStderr = `CLI_FAIL stdin=${JSON.stringify({ env: { K: trickySecret } })}`;
  const redactedJson = mcp.redactSecretValues(jsonStderr, [trickySecret]);
  assert.equal(redactedJson.includes('quote'), false, `JSON 转义凭据必须脱敏: ${redactedJson}`);
  assert.equal(redactedJson.includes('[REDACTED]'), true);

  // buildAddArgs 兼容直接传入 { command, args }（旧 CLI 回退不误报「命令不能为空」）
  assert.deepEqual(
    mcp.buildAddArgs({
      name: 'compat-srv',
      transport: 'stdio',
      scope: 'user',
      command: 'node',
      args: ['-e', 'console.log(1)', 'arg with space'],
      env: { FOO: 'bar' },
    }),
    ['mcp', 'add', '-s', 'user', 'compat-srv', '-e', 'FOO=bar', '--', 'node', '-e', 'console.log(1)', 'arg with space'],
  );
});

test('chat.js + liveStatus.js: 心跳隔离、api_retry 看门狗保护与等待文案格式化全边界', () => {
  const hb = { type: 'tool_progress', heartbeat: true, tool_name: 'PreToolUse', elapsed_time_seconds: 30 };
  const realProg = { type: 'tool_progress', tool_name: 'Bash', elapsed_time_seconds: 5 };
  assert.equal(chat.isMainAgentTurnActivity(hb), false);
  assert.equal(chat.isMainAgentTurnActivity(realProg), true);
  assert.deepEqual(chat.queueStartKind('idle', hb), { mark: 'idle', kind: null });
  assert.deepEqual(chat.queueStartKind('idle', realProg), { mark: 'activity', kind: null });

  const now = 1_700_000_000_000;
  assert.equal(chat.computeRetryWaitMs({ retry_delay_ms: 5000, usage_limit: { resets_at: now / 1000 + 600 } }, now), 600_000);
  assert.equal(chat.computeRetryWaitMs({ retry_delay_ms: 1000, usage_limit: { resets_at: now / 1000 + 100_000 } }, now), chat.MAX_API_RETRY_WAIT_MS);
  assert.equal(chat.computeRetryWaitMs({ retry_delay_ms: 0, usage_limit: { resets_at: now / 1000 - 10 } }, now), 0);

  const slot = { idle: false, turnSubagentSeen: true, revived: false, liveTasks: new Map(), turnEpoch: 1, lastLevelAt: 0, retryWaitUntil: now + 60_000 };
  assert.equal(chat.shouldStallWatchdogFire(slot, now), false, 'retryWaitUntil 未到期时看门狗不得触发');
  assert.equal(chat.shouldStallWatchdogFire(slot, now + 60_000), true, 'retryWaitUntil 到期后恢复触发');

  // formatHookHeartbeatStatus
  assert.deepEqual(liveStatus.formatHookHeartbeatStatus(hb), { text: '正在执行钩子 PreToolUse（已运行 30s）…', kind: 'hook_heartbeat' });
  assert.deepEqual(liveStatus.formatHookHeartbeatStatus({ tool_name: 'Stop', elapsed_time_seconds: 0 }), { text: '正在执行钩子 Stop…', kind: 'hook_heartbeat' });
  assert.deepEqual(liveStatus.formatHookHeartbeatStatus({ tool_name: '', elapsed_time_seconds: NaN }), { text: '正在执行钩子 钩子…', kind: 'hook_heartbeat' });

  // formatApiRetryStatus
  const baseNow = new Date(2026, 11, 27, 10, 0, 0).getTime();
  const sameDayReset = Math.floor(new Date(2026, 11, 27, 14, 30, 0).getTime() / 1000);
  const nextDayReset = Math.floor(new Date(2026, 11, 28, 8, 5, 0).getTime() / 1000);
  const s1 = liveStatus.formatApiRetryStatus({ attempt: 1, max_retries: 3, usage_limit: { rate_limit_type: 'five_hour', resets_at: sameDayReset } }, baseNow);
  assert.equal(s1.kind, 'api_retry');
  assert.equal(s1.text, '已达5 小时用量限额，预计 14:30 重置后自动重试（第 1/3 次）…');

  const s2 = liveStatus.formatApiRetryStatus({ usage_limit: { rate_limit_type: 'seven_day_opus', resets_at: nextDayReset } }, baseNow);
  assert.equal(s2.text, '已达本周 Opus用量限额，预计 12月28日 08:05 重置后自动重试…');

  const s3 = liveStatus.formatApiRetryStatus({ usage_limit: { rate_limit_type: 'custom\x00\x07_' + 'x'.repeat(50), resets_at: Math.floor(baseNow / 1000) - 5 } }, baseNow);
  assert.match(s3.text, /^已达custom_x+用量限额，即将自动重试…$/);
  assert.equal(s3.text.includes('\x00'), false);

  const s4 = liveStatus.formatApiRetryStatus({ error_status: 429, retry_delay_ms: 4200, attempt: 2, max_retries: 5 }, baseNow);
  assert.equal(s4.text, 'API 请求失败(HTTP 429),5s 后自动重试 第 2/5 次…');

  // 超大有限 resets_at（导致 Date 越界 Invalid Date）不得渲染 NaN，应安全降级
  const s5 = liveStatus.formatApiRetryStatus({ attempt: 1, max_retries: 3, usage_limit: { rate_limit_type: 'five_hour', resets_at: 1e16 } }, baseNow);
  assert.equal(s5.kind, 'api_retry');
  assert.equal(s5.text.includes('NaN'), false, `超大 resets_at 不得渲染 NaN: ${s5.text}`);
  assert.equal(s5.text, '已达5 小时用量限额，即将自动重试（第 1/3 次）…');
});

test('subscription-usage.js: percentPrecise 精确解析、边界钳位与旧 stale 缓存补齐', () => {
  assert.equal(subUsage.roundPrecisePercent(89.84), 89.8);
  assert.equal(subUsage.roundPrecisePercent(99.84), 99.8);
  assert.equal(subUsage.roundPrecisePercent(-5), 0);
  assert.equal(subUsage.roundPrecisePercent(150), 100);
  assert.equal(subUsage.roundPrecisePercent(null), null);
  assert.equal(subUsage.roundPrecisePercent(NaN), null);

  const w = subUsage.parseCliUsageWindows({
    five_hour: { utilization: 90, utilization_precise: 89.8, resets_at: '2026-12-28T00:00:00Z' },
    seven_day: { utilization: 100, utilization_precise: 99.8, resets_at: '2026-12-30T00:00:00Z' },
    seven_day_sonnet: { utilization: null, utilization_precise: 12.3 },
    model_scoped: [{ display_name: 'Opus', utilization: 12, utilization_precise: 12.44 }],
  });
  assert.equal(w.session.percent, 90);
  assert.equal(w.session.percentPrecise, 89.8);
  assert.equal(w.weekAll.percent, 100);
  assert.equal(w.weekAll.percentPrecise, 99.8);
  assert.equal(w.weekScoped.percentPrecise, 12.4);
  assert.equal(w.modelScoped[0].percentPrecise, 12.4);

  // 基础 utilization 为 null 整段返回 null，绝不伪造 0
  const noUtil = subUsage.parseCliUsageWindows({ five_hour: { utilization: null, utilization_precise: 5.5 } });
  assert.equal(noUtil.session, null);

  // 旧 stale 缓存缺少 percentPrecise 字段时自动补齐 null
  const legacyPrev = {
    official: true,
    status: 'available',
    source: subUsage.SOURCE,
    fetchedAt: '2026-12-20T00:00:00Z',
    accountScope: { kind: 'official-cli', scopeId: 'acct', authKind: 'oauth-or-none', subscription: 'max' },
    session: { percent: 15, resetAt: null, resetText: null },
    weekAll: { percent: 40, resetAt: null, resetText: null },
    weekScoped: { percent: 10, label: 'Sonnet', resetAt: null, resetText: null },
    modelScoped: [{ percent: 10, label: 'Sonnet', resetAt: null, resetText: null }],
  };
  const stale = subUsage.buildQuotaPayload({
    result: { ok: false, code: 'CLI_TIMEOUT', message: 'timeout' },
    previous: legacyPrev,
    fetchedAt: '2026-12-27T00:00:00Z',
  });
  assert.equal(stale.status, 'stale');
  assert.equal(stale.session.percentPrecise, null);
  assert.equal(stale.weekAll.percentPrecise, null);
  assert.equal(stale.weekScoped.percentPrecise, null);
  assert.equal(stale.modelScoped[0].percentPrecise, null);
});

process.on('beforeExit', () => {});
