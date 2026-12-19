#!/usr/bin/env node
// r250 T4 —— 会话注入电脑操控(cu-session.js)与 chat.js 运行时钩子多注册。
// 覆盖:钩子多注册/注销与 autoAllow 按注册点身份、stdio-only 不关工具搜索、注入配置形状与 --text-only、
// 工具名单合并去重、资格矩阵、冷启失败不注入、重连回调、令牌签发/校验/吊销、manager 复用与 sync 卸载、
// 冷启前异步准备钩子顺序与合并、chat 冷启集成(用 SDK 替身,不起真实命令行/驱动)。
// 跑法:node tests/unit/check-r250-cu-session.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, realpathSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cgui-r250-cu-session-')));
const HOME = join(TMP, 'home');
const BIN = join(TMP, 'bin');
const WORK = join(TMP, 'work');
for (const d of [join(HOME, '.claude', 'sessions'), join(HOME, '.claude-gui'), BIN, WORK]) mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
process.env.PATH = `${BIN}:/usr/bin:/bin`;
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_CODE_|CUA_|CCGUI_CUA_DRIVER)/.test(k)) delete process.env[k];
writeFileSync(join(BIN, 'claude'), '#!/bin/sh\ncase "$1" in\n  --version) echo "2.1.296 (Claude Code)";;\n  --help) echo "Usage: claude [options]";;\nesac\nexit 0\n');
chmodSync(join(BIN, 'claude'), 0o755);

const { registerR151bSdkStub } = await import('./helpers/r151b-sdk-stub.mjs');
registerR151bSdkStub();
const { pretrustInProcess } = await import('./helpers/pretrust.mjs');
const { default: express } = await import('express');
const chat = await import('../../server/routes/chat.js');
const cu = await import('../../server/computer-use/cu-session.js');
const policy = await import('../../server/computer-use/cu-tool-policy.js');
await pretrustInProcess([WORK]);

let passed = 0;
let failed = 0;
async function check(id, title, fn) {
  if (typeof title === 'function') { fn = title; title = ''; }
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${id}${title ? ` ${title}` : ''}`);
  } catch (e) {
    failed += 1;
    const at = e.stack ? e.stack.split('\n').find((l) => l.includes('check-r250-cu-session')) : '';
    console.log(`FAIL ${id}${title ? ` ${title}` : ''}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}\n     ${at || ''}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, what, ms = 4000) {
  for (const t = Date.now(); Date.now() - t < ms;) { if (await pred()) return true; await sleep(20); }
  throw new Error(`等不到: ${what}`);
}
const FAKE_DRIVER = { path: '/fake/cua-driver', source: 'override', version: '0.76.7', expectedVersion: '0.76.7', versionMismatch: false, invalidReason: null };
const WORKTREE = resolvePath(fileURLToPath(new URL('../..', import.meta.url)));
const ACCESS_SERVER = join(WORKTREE, 'server', 'computer-use', 'access-server.js');

// 假运行时管理器:不派生任何真实进程;client 连接/注销、运行时存在与否、stopAll 都记下来供断言。
function makeFakeManager(ctl = {}) {
  const calls = { ensure: [], setDriver: [], register: [], unregister: [], stopSession: [], stopAll: 0 };
  const runtimes = new Map();
  const clients = new Map();
  const m = {
    calls, runtimes, clients, lastEntry: null, driver: null,
    setDriver(d) { m.driver = d; calls.setDriver.push(d); },
    lockStatus() { const owner = ctl.lockOwner ? ctl.lockOwner() : null; return owner ? { held: false, lockedByOther: owner, lock: null } : { held: true, lockedByOther: null, lock: null }; },
    async ensureRuntime(sid) {
      calls.ensure.push(sid);
      const err = ctl.startError ? ctl.startError() : null;
      if (err) throw err;
      if (!runtimes.has(sid)) runtimes.set(sid, { sessionId: sid, socket: `/tmp/fake-cu-${sid}.sock` });
      return { sessionId: sid, socket: runtimes.get(sid).socket };
    },
    getSocket(sid) { return runtimes.get(sid)?.socket || null; },
    getRuntime(sid) { return runtimes.get(sid) || null; },
    clientCount(sid) { return clients.get(sid)?.size || 0; },
    registerClient(sid, client) {
      calls.register.push({ sid, client });
      let set = clients.get(sid);
      if (!set) { set = new Set(); clients.set(sid, set); }
      const entry = { sid, client, active: true };
      set.add(entry); m.lastEntry = entry;
      return {
        client, get active() { return entry.active; },
        async unregister() {
          if (!entry.active) return;
          entry.active = false;
          set.delete(entry);
          calls.unregister.push({ sid, label: client.label });
          if (set.size === 0) await m.stopSession(sid);
        },
      };
    },
    async stopSession(sid) { calls.stopSession.push(sid); runtimes.delete(sid); },
    async stopAll() { calls.stopAll += 1; runtimes.clear(); clients.clear(); return { ok: true, stopped: 1 }; },
  };
  return m;
}

function makeSlot({ sessionId = 's-1', runId = 1, model = 'claude-sonnet-4-6', thirdPartyProvider = false, prepared = null, guiMode = 'default', cwd = '/tmp/w' } = {}) {
  return { sessionId, runId, turnEpoch: 0, guiMode, cwd, model, thirdPartyProvider, preparedSession: prepared, listeners: new Set(), earlyLines: [], exitCode: null };
}
function makeDeps(over = {}) {
  const state = over.state || { enabled: true, thirdPartyLoad: true };
  const ctl = over.ctl || {};
  const mgr = over.manager || makeFakeManager(ctl);
  const logs = [];
  const deps = {
    manager: mgr,
    readState: () => state,
    readGrants: () => ({ version: 2, screenScope: { granted: false }, clipboard: { granted: false }, browserProfile: { granted: false }, foreground: { granted: false }, apps: {} }),
    resolveDriver: async () => over.driver !== undefined ? over.driver : FAKE_DRIVER,
    port: over.port ?? 7788,
    execPath: over.execPath ?? '/usr/bin/node',
    logger: (line) => logs.push(String(line)),
    ...over.deps,
  };
  return { state, mgr, logs, deps, ctl };
}
async function prepareAndOptions(handle, view, options = { env: { KEEP: 'keep-me' } }) {
  const prepared = await handle.hooks.prepareProcess(view);
  const slot = makeSlot({ ...view, prepared });
  chat.applySessionOptions(slot, options);
  return { prepared, slot, options };
}
const toolResult = (hookOut) => hookOut?.hookSpecificOutput?.permissionDecision || null;

try {
  await check('H1 多注册与注销:两个 sessionOptions 合并、autoAllow 按注册点放行', async () => {
    const SDK_SERVER = { type: 'sdk', name: 'ccgui-sessions', instance: {} };
    const STDIO_SERVER = { type: 'stdio', command: '/fake/drv', args: ['mcp'] };
    const ALLOW_A = 'mcp__ccgui-sessions__list_sessions';
    const ALLOW_B = 'ToolB';
    const unA = chat.registerSessionRuntimeHooks({
      sessionOptions: () => ({ mcpServers: { 'ccgui-sessions': SDK_SERVER }, autoAllow: [ALLOW_A] }),
    });
    const unB = chat.registerSessionRuntimeHooks({
      sessionOptions: () => ({ mcpServers: { 'ccgui-computer-use': STDIO_SERVER }, autoAllow: [ALLOW_B] }),
    });
    let unA2 = null;
    try {
      const slot = makeSlot({ guiMode: 'dontAsk' });
      const opts = { env: { KEEP: 'keep-me' } };
      chat.applySessionOptions(slot, opts);
      assert.deepEqual(Object.keys(opts.mcpServers).sort(), ['ccgui-computer-use', 'ccgui-sessions']);
      assert.equal(opts.env.ENABLE_TOOL_SEARCH, 'false', '含进程内 MCP 时关工具搜索');
      const hook = chat.makePreToolUseHook(slot);
      const call = (name) => hook({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: {}, permission_mode: 'dontAsk' }, 'tu');
      assert.equal(toolResult(await call(ALLOW_A)), 'allow');
      assert.equal(toolResult(await call(ALLOW_B)), 'allow');
      unA();
      assert.equal(toolResult(await call(ALLOW_A)), null, 'A 注销后 A 的 autoAllow 不再放行');
      assert.equal(toolResult(await call(ALLOW_B)), 'allow', 'A 注销不影响 B 的注册点');
      // 再挂一个 A(同名但不同注册点)
      unA2 = chat.registerSessionRuntimeHooks({ sessionOptions: () => ({ autoAllow: [ALLOW_A] }) });
      const slot2 = makeSlot({ guiMode: 'dontAsk' });
      chat.applySessionOptions(slot2, { env: { KEEP: 'keep-me' } });
      assert.equal(toolResult(await chat.makePreToolUseHook(slot2)({ hook_event_name: 'PreToolUse', tool_name: ALLOW_A, tool_input: {}, permission_mode: 'dontAsk' }, 'tu')), 'allow', '撤 A 后新注册点恢复放行');
      unB();
      assert.equal(toolResult(await call(ALLOW_B)), null, 'B 注销后 B 不再放行');
      unA2(); unA2 = null;
      assert.equal(toolResult(await call(ALLOW_A)), null);
      unA();
      assert.equal(JSON.parse(chat.chatCompatKey({ workingDir: WORK, appendSystemPrompt: '', promptSuggestions: false, globalRead: false, dirs: [], maxBudgetUsd: null, acw: null, genui: true })).xs, undefined, '全部注销后兼容键无 xs');
    } finally { if (unA2) unA2(); unA(); unB(); }
  });

  await check('H2 多注册单个出错只丢自己、准备钩子顺序/合并/容错', async () => {
    const unBad = chat.registerSessionRuntimeHooks({
      sessionOptions: () => ({ mcpServers: [1], autoAllow: ['Bad'] }),
      prepareProcess: () => { throw new Error('prep boom'); },
    });
    const order = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const unSlow = chat.registerSessionRuntimeHooks({
      prepareProcess: async (view) => { order.push(['slow', view]); await gate; return { y: 1, x: 1 }; },
      sessionOptions: () => ({ mcpServers: { good: { type: 'stdio', command: 'ok' } }, autoAllow: ['Good'] }),
    });
    const unFast = chat.registerSessionRuntimeHooks({
      prepareProcess: (view) => { order.push(['fast', view]); return { y: 2, z: 3 }; },
      sessionOptions: () => ({ mcpServers: { good: { type: 'stdio', command: 'override' } }, autoAllow: ['Good2'], allowedTools: ['T1'], disallowedTools: ['D1'] }),
    });
    const view = Object.freeze({ sessionId: 's', draftId: null, cwd: '/w', model: 'm', thirdPartyProvider: false, guiMode: 'default' });
    const pending = chat.runPrepareSessionHooks(view);
    await sleep(10);
    assert.equal(order.length, 1, '按登记顺序 await:第二个要等第一个完成');
    release();
    const merged = await pending;
    assert.deepEqual(order.map((o) => o[0]), ['slow', 'fast']);
    assert.deepEqual(merged, { x: 1, y: 2, z: 3 }, '按注册顺序浅合并,后者覆盖同键');
    const slot = makeSlot({ prepared: merged });
    const opts = { env: { KEEP: 'keep-me' } };
    chat.applySessionOptions(slot, opts);
    assert.deepEqual(opts.mcpServers, { good: { type: 'stdio', command: 'override' } }, '出错注册点不挡其它注册点');
    assert.deepEqual(opts.allowedTools, ['T1']);
    assert.deepEqual(opts.disallowedTools, ['D1']);
    unBad(); unSlow(); unFast();
  });

  await check('H4 preToolUse 多注册:任一 deny 即拒绝,注销 deny 注册点后其余照常', async () => {
    const unFirst = chat.registerSessionRuntimeHooks({ preToolUse: () => null });
    const DENY = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'blocked by second' } };
    const unSecond = chat.registerSessionRuntimeHooks({ preToolUse: () => DENY });
    try {
      const slot = makeSlot({ guiMode: 'default' });
      const hook = chat.makePreToolUseHook(slot);
      const out = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, permission_mode: 'default' }, 'tu-deny');
      assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
      assert.equal(out.hookSpecificOutput.permissionDecisionReason, 'blocked by second');
      unSecond();
      const after = await chat.makePreToolUseHook(slot)({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, permission_mode: 'default' }, 'tu-cont');
      assert.equal(after.continue, true, '注销 deny 注册点后回到不表态');
    } finally { unSecond(); unFirst(); }
  });

  await check('H3 stdio-only 不写工具搜索关闭键,含进程内 MCP 时写', async () => {
    const unStdio = chat.registerSessionRuntimeHooks({
      sessionOptions: () => ({ mcpServers: { 'ccgui-computer-use': { type: 'stdio', command: 'drv', args: ['mcp'] } } }),
    });
    const opts1 = { env: { KEEP: 'keep-me' } };
    chat.applySessionOptions(makeSlot(), opts1);
    assert.equal(opts1.env.ENABLE_TOOL_SEARCH, undefined, '只有 stdio 服务时不写 ENABLE_TOOL_SEARCH');
    assert.equal(opts1.env.MCP_CONNECTION_NONBLOCKING, undefined);
    assert.equal(opts1.env.KEEP, 'keep-me');
    unStdio();
    const unSdk = chat.registerSessionRuntimeHooks({
      sessionOptions: () => ({ mcpServers: { xs: { type: 'sdk', name: 'xs', instance: {} } } }),
    });
    const opts2 = { env: { KEEP: 'keep-me' } };
    chat.applySessionOptions(makeSlot(), opts2);
    assert.equal(opts2.env.ENABLE_TOOL_SEARCH, 'false', '含进程内 MCP 时写关闭键');
    assert.equal(opts2.env.MCP_CONNECTION_NONBLOCKING, 'false');
    const opts3 = {};
    chat.applySessionOptions(makeSlot(), opts3);
    assert.equal(opts3.env.ENABLE_TOOL_SEARCH, 'false', 'options.env 缺失时仍补上(以 cleanChildEnv 为底)');
    assert.equal(opts3.env.HOME, HOME);
    unSdk();
  });

  await check('C1 注入配置形状、令牌、工具名单、--text-only 两种模型', async () => {
    const { mgr, deps } = makeDeps();
    const handle = cu.installComputerUseSession(deps);
    try {
      const base = { sessionId: 's-inject', runId: 11, cwd: WORK, model: 'claude-sonnet-4-6', thirdPartyProvider: false, guiMode: 'default' };
      const prepared = await handle.hooks.prepareProcess(base);
      assert.ok(prepared?.computerUse?.inject, '合格会话应准备注入');
      const slot = makeSlot({ ...base, prepared });
      const options = { allowedTools: ['Read(//**)'], disallowedTools: ['mcp__other__x'] };
      chat.applySessionOptions(slot, options);
      const srv = options.mcpServers;
      assert.deepEqual(Object.keys(srv).sort(), ['ccgui-computer-use', 'ccgui-cu-access']);
      assert.equal(srv['ccgui-computer-use'].type, 'stdio');
      assert.equal(srv['ccgui-computer-use'].command, FAKE_DRIVER.path);
      assert.deepEqual(srv['ccgui-computer-use'].args, ['mcp', '--embedded', '--socket', `/tmp/fake-cu-s-inject.sock`]);
      const env = srv['ccgui-computer-use'].env;
      assert.equal(env.CUA_TELEMETRY_ENABLED, '0');
      assert.equal(env.CUA_DRIVER_RS_TELEMETRY_ENABLED, '0');
      assert.equal(env.CUA_DRIVER_RS_UPDATE_CHECK, '0');
      const acc = srv['ccgui-cu-access'];
      assert.equal(acc.type, 'stdio');
      assert.equal(acc.command, '/usr/bin/node');
      assert.equal(acc.args.length, 1);
      assert.equal(resolvePath(acc.args[0]), ACCESS_SERVER);
      assert.equal(acc.env.CCGUI_CU_ACCESS_URL, 'http://127.0.0.1:7788/api');
      assert.match(acc.env.CCGUI_CU_ACCESS_TOKEN, /^[0-9a-f]{32,}$/);
      const verified = cu.verifyAccessToken(acc.env.CCGUI_CU_ACCESS_TOKEN);
      assert.deepEqual(verified, { sessionId: 's-inject' });
      // 既有工具名合并、去重、不覆盖
      const wantAllowed = new Set(['Read(//**)', ...policy.ALLOWED_TOOLS]);
      assert.equal(options.allowedTools.length, wantAllowed.size);
      assert.deepEqual(new Set(options.allowedTools), wantAllowed);
      const wantDenied = new Set(['mcp__other__x', ...policy.disallowedToolsFor()]);
      assert.equal(options.disallowedTools.length, wantDenied.size);
      assert.deepEqual(new Set(options.disallowedTools), wantDenied);
      // 重复项去重
      const dup = { allowedTools: [policy.ALLOWED_TOOLS[0]], disallowedTools: [policy.disallowedToolsFor()[0]] };
      chat.applySessionOptions(makeSlot({ ...base, runId: 13, prepared: await handle.hooks.prepareProcess({ ...base, runId: 13 }) }), dup);
      assert.equal(dup.allowedTools.length, policy.ALLOWED_TOOLS.length);
      assert.equal(dup.disallowedTools.length, policy.disallowedToolsFor().length);
      // --text-only:不收图片 / 拿不准的模型追加;Claude 官方模型不追加
      const textModel = async (runId, model) => {
        const v = { ...base, runId, model };
        const prep = await handle.hooks.prepareProcess(v);
        const opts = {};
        chat.applySessionOptions(makeSlot({ ...v, prepared: prep }), opts);
        return opts.mcpServers['ccgui-computer-use'].args;
      };
      for (const [runId, model, hasTextOnly] of [[21, 'claude-opus-4-8', false], [22, 'deepseek-v4-pro', true], [23, 'some-unknown-model', true]]) {
        const args = await textModel(runId, model);
        assert.equal(args.includes('--text-only'), hasTextOnly, `${model}: --text-only`);
        if (hasTextOnly) assert.equal(args[args.length - 1], '--text-only');
        assert.equal(args[3], `/tmp/fake-cu-${base.sessionId}.sock`);
      }
      assert.ok(mgr.calls.ensure.length >= 1);
    } finally { handle.uninstall(); }
  });

  await check('Q1 资格矩阵与冷启失败不注入不中断', async () => {
    let state = { enabled: false, thirdPartyLoad: true };
    let driver = FAKE_DRIVER;
    let lockOwner = null;
    let startError = null;
    const mgr = makeFakeManager({ lockOwner: () => lockOwner, startError: () => startError });
    const logs = [];
    const handle = cu.installComputerUseSession({
      manager: mgr, readState: () => state, readGrants: () => ({ apps: {} }),
      resolveDriver: async () => driver, port: 7788, execPath: '/usr/bin/node', logger: (l) => logs.push(String(l)),
    });
    try {
      const base = { sessionId: 's-q', runId: 31, cwd: WORK, model: 'claude-sonnet-4-6', thirdPartyProvider: false, guiMode: 'default' };
      const tryInject = async (extra = {}, runId = base.runId) => {
        const v = { ...base, ...extra, runId };
        const prepared = await handle.hooks.prepareProcess(v);
        const opts = {};
        chat.applySessionOptions(makeSlot({ ...v, prepared }), opts);
        return { prepared, opts, injected: !!(opts.mcpServers && opts.mcpServers['ccgui-computer-use']) };
      };
      let r = await tryInject({}, 31);
      assert.equal(r.injected, false, '未启用不注入');
      assert.equal(mgr.calls.ensure.length, 0, '未启用不创建运行时');
      state = { enabled: true, thirdPartyLoad: true };
      driver = { ...FAKE_DRIVER, invalidReason: 'exec_failed' };
      r = await tryInject({}, 32);
      assert.equal(r.injected, false, '驱动无效不注入');
      driver = null;
      r = await tryInject({}, 33);
      assert.equal(r.injected, false, '驱动缺失不注入');
      driver = FAKE_DRIVER;
      lockOwner = { pid: 4321, port: 7000, startedAt: '2026-01-01T00:00:00.000Z' };
      r = await tryInject({}, 34);
      assert.equal(r.injected, false, '单实例锁被占不注入');
      assert.equal(mgr.calls.ensure.length, 0, '锁被占不调用 ensureRuntime');
      assert.ok(logs.some((l) => l.includes('4321')), '锁被占记录日志');
      lockOwner = null;
      // 第三方默认加载
      r = await tryInject({ thirdPartyProvider: true }, 35);
      assert.equal(r.injected, true, '第三方默认加载');
      // 第三方开关关时不注入
      state = { enabled: true, thirdPartyLoad: false };
      r = await tryInject({ thirdPartyProvider: true }, 36);
      assert.equal(r.injected, false, '第三方开关关闭时不注入');
      // 官方不受第三方开关影响
      r = await tryInject({ thirdPartyProvider: false }, 37);
      assert.equal(r.injected, true, '官方模型不受第三方开关影响');
      // 冷启失败(运行时启动失败 / 锁被占错误):不注入、不抛出
      state = { enabled: true, thirdPartyLoad: true };
      startError = Object.assign(new Error('电脑操控运行时启动失败：模拟'), { code: 'CU_RUNTIME_START_FAILED' });
      r = await tryInject({}, 38);
      assert.equal(r.injected, false, '运行时启动失败不注入');
      assert.ok(logs.some((l) => l.includes('CU_RUNTIME_START_FAILED')), '失败记录日志');
      startError = Object.assign(new Error('被占用'), { code: 'CU_RUNTIME_LOCKED' });
      r = await tryInject({}, 39);
      assert.equal(r.injected, false, 'ensureRuntime 报锁被占不注入');
      assert.ok(logs.some((l) => l.includes('CU_RUNTIME_LOCKED')));
      // 草稿新会话(无正式 sessionId)不注入,绝不用 draftId 当会话短号
      startError = null;
      const draftView = { ...base, sessionId: null, draftId: 'draft-abc', runId: 40 };
      const dp = await handle.hooks.prepareProcess(draftView);
      assert.equal(dp, null, '草稿冷启没有正式会话编号时不注入');
    } finally { handle.uninstall(); }
  });

  await check('R1 重连回调、onFailure 重起替换、注销后不再调用、start_failed/aborted 清理', async () => {
    const { mgr, deps } = makeDeps();
    const handle = cu.installComputerUseSession(deps);
    try {
      const view = { sessionId: 's-reconn', runId: 51, cwd: WORK, model: 'claude-sonnet-4-6', thirdPartyProvider: false, guiMode: 'default' };
      const prepared = await handle.hooks.prepareProcess(view);
      const opts = {};
      chat.applySessionOptions(makeSlot({ ...view, prepared }), opts);
      const token = opts.mcpServers['ccgui-cu-access'].env.CCGUI_CU_ACCESS_TOKEN;
      const seen = [];
      const q1 = { reconnectMcpServer: async (name) => { seen.push(name); } };
      handle.hooks.processStarted({ procId: 51, query: q1, sessionId: view.sessionId, prepared });
      assert.equal(mgr.calls.register.length, 1);
      assert.equal(mgr.clientCount('s-reconn'), 1);
      await mgr.lastEntry.client.reconnect();
      assert.deepEqual(seen, ['ccgui-computer-use'], '重连回调在 query 上调用 reconnectMcpServer(ccgui-computer-use)');
      // onFailure 重起:同 procId 再通知一次,新客户端登记、旧的注销,不把运行时停掉
      const seen2 = [];
      const q2 = { reconnectMcpServer: async (name) => { seen2.push(name); } };
      handle.hooks.processStarted({ procId: 51, query: q2, sessionId: view.sessionId, prepared });
      await waitFor(() => mgr.calls.unregister.length >= 1, '旧客户端注销');
      assert.equal(mgr.calls.register.length, 2);
      assert.equal(mgr.clientCount('s-reconn'), 1, '替换期间客户端数不归零');
      assert.equal(mgr.calls.stopSession.includes('s-reconn'), false, '替换不停止运行时');
      await mgr.lastEntry.client.reconnect();
      assert.deepEqual(seen2, ['ccgui-computer-use']);
      assert.equal(seen.length, 1, '旧 query 不再被调用');
      handle.hooks.processEnded({ procId: 51, query: q2, sessionId: view.sessionId, reason: 'exit', prepared });
      await waitFor(() => mgr.clientCount('s-reconn') === 0 && mgr.calls.stopSession.includes('s-reconn'), '退出后注销并停止运行时');
      await sleep(10);
      assert.equal(cu.verifyAccessToken(token), null, '进程结束后吊销令牌');
      assert.equal(mgr.calls.unregister.length, 2);
      // 注销后运行时管理器侧不再持有客户端:再取连接集合为空,不会调用旧 query
      assert.equal(mgr.clients.get('s-reconn').size, 0);
      // 起进程失败:吊销令牌并收掉空运行时,不登记客户端
      const regBefore = mgr.calls.register.length;
      const v2 = { ...view, sessionId: 's-fail', runId: 52 };
      const prep2 = await handle.hooks.prepareProcess(v2);
      const opt2 = {};
      chat.applySessionOptions(makeSlot({ ...v2, prepared: prep2 }), opt2);
      const tok2 = opt2.mcpServers['ccgui-cu-access'].env.CCGUI_CU_ACCESS_TOKEN;
      handle.hooks.processEnded({ procId: 52, query: null, sessionId: 's-fail', reason: 'start_failed', prepared: prep2 });
      await waitFor(() => mgr.calls.stopSession.includes('s-fail'), 'start_failed 后停止空运行时');
      await sleep(10);
      assert.equal(cu.verifyAccessToken(tok2), null);
      assert.equal(mgr.calls.register.length, regBefore, '起进程失败不登记客户端');
      // prepare 后冷启被放弃(aborted,procId=null):收掉空运行时
      const v3 = { ...view, sessionId: 's-abort', runId: 53 };
      const prep3 = await handle.hooks.prepareProcess(v3);
      assert.ok(prep3?.computerUse?.inject);
      handle.hooks.processEnded({ procId: null, query: null, sessionId: null, reason: 'aborted', prepared: prep3 });
      await waitFor(() => mgr.calls.stopSession.includes('s-abort'), 'aborted 后停止空运行时');
    } finally { handle.uninstall(); }
  });

  await check('T1 令牌签发/校验/吊销与跨会话不互认', async () => {
    const tA = cu.issueAccessToken('sess-A');
    const tA2 = cu.issueAccessToken('sess-A');
    const tB = cu.issueAccessToken('sess-B');
    for (const t of [tA, tA2, tB]) assert.match(t, /^[0-9a-f]{32,}$/);
    assert.notEqual(tA, tA2);
    assert.deepEqual(cu.verifyAccessToken(tA), { sessionId: 'sess-A' });
    assert.deepEqual(cu.verifyAccessToken(tB), { sessionId: 'sess-B' });
    assert.equal(cu.verifyAccessToken('deadbeef'), null);
    assert.equal(cu.verifyAccessToken(''), null);
    assert.equal(cu.verifyAccessToken(null), null);
    assert.equal(cu.verifyAccessToken(123), null);
    // 跨会话不互认:吊销 A 不影响 B
    assert.equal(cu.revokeSessionTokens('sess-A'), 2);
    assert.equal(cu.verifyAccessToken(tA), null);
    assert.equal(cu.verifyAccessToken(tA2), null);
    assert.deepEqual(cu.verifyAccessToken(tB), { sessionId: 'sess-B' });
    // revokeAccessToken 接受会话编号或令牌本身
    assert.equal(cu.revokeAccessToken('sess-B'), 1);
    assert.equal(cu.verifyAccessToken(tB), null);
    const tC = cu.issueAccessToken('sess-C');
    const tC2 = cu.issueAccessToken('sess-C');
    assert.equal(cu.revokeAccessToken(tC), 1, '按令牌吊销一条');
    assert.equal(cu.verifyAccessToken(tC), null);
    assert.deepEqual(cu.verifyAccessToken(tC2), { sessionId: 'sess-C' });
    assert.equal(cu.revokeAccessToken('not-a-session-or-token'), 0);
    cu.revokeSessionTokens('sess-C');
  });

  await check('G1 授权回调协议:readGrants 回退 + getSessionGrants 会话级授权', async () => {
    const grants = { version: 2, apps: { 'com.apple.TextEdit': { name: 'TextEdit', grantedAt: 't' } }, clipboard: { granted: true }, browserProfile: { granted: false }, screenScope: { granted: false }, foreground: { granted: false } };
    const handle = cu.installComputerUseSession({
      runtimeDir: join(TMP, 'rt-g1'),
      readGrants: () => grants,
      getSessionGrants: (sid) => (sid === 'sid-g' ? { apps: ['com.apple.TextEdit'], clipboard: false, browserProfile: true } : null),
      port: 7788, logger: () => {},
    });
    try {
      assert.ok(handle.manager instanceof (await import('../../server/computer-use/cu-runtime.js')).CuRuntimeManager);
      assert.equal(cu.getRuntimeManager(), handle.manager);
      const out = handle.manager.getGrantsForSession('sid-g');
      assert.equal(out.grants, grants);
      assert.deepEqual(out.sessionApps, ['com.apple.TextEdit']);
      assert.equal(out.sessionClipboard, false);
      assert.equal(out.sessionBrowserProfile, true);
      const out2 = handle.manager.getGrantsForSession('sid-other');
      assert.equal(out2.grants, grants);
      assert.deepEqual(out2.sessionApps, []);
      assert.equal(out2.sessionClipboard, false);
      cu.setSessionGrantsProvider(() => ({ sessionApps: ['x'], sessionClipboard: true }));
      const out3 = handle.manager.getGrantsForSession('sid-any');
      assert.deepEqual(out3.sessionApps, ['x']);
      assert.equal(out3.sessionClipboard, true);
      cu.setSessionGrantsProvider(null);
    } finally { handle.uninstall(); }
  });

  await check('S1 manager 复用、幂等安装与 syncComputerUseSession 卸载/恢复', async () => {
    const { mgr, deps, state } = makeDeps();
    const handle = cu.installComputerUseSession(deps);
    try {
      assert.equal(cu.getRuntimeManager(), mgr, 'getRuntimeManager 返回装配的同一实例');
      assert.equal(cu.installComputerUseSession({ manager: makeFakeManager() }), handle, '重复安装幂等');
      const view = { sessionId: 's-sync', runId: 61, cwd: WORK, model: 'claude-sonnet-4-6', thirdPartyProvider: false, guiMode: 'default' };
      const prepared = await handle.hooks.prepareProcess(view);
      assert.equal(mgr.calls.ensure.length, 1, '钩子没有重复注册');
      const opts = {};
      chat.applySessionOptions(makeSlot({ ...view, prepared }), opts);
      const token = opts.mcpServers['ccgui-cu-access'].env.CCGUI_CU_ACCESS_TOKEN;
      assert.ok(cu.verifyAccessToken(token));
      // 卸载(状态已写 enabled:false):停止全部运行时、吊销令牌
      state.enabled = false;
      const res = await cu.syncComputerUseSession();
      assert.equal(res.enabled, false);
      assert.equal(mgr.calls.stopAll, 1, '卸载时停止全部运行时');
      assert.equal(cu.verifyAccessToken(token), null, '卸载吊销令牌');
      // 后续冷启不再注入
      const p2 = await handle.hooks.prepareProcess({ ...view, runId: 62 });
      assert.equal(p2, null, '卸载后不再注入');
      const opts2 = {};
      chat.applySessionOptions(makeSlot({ ...view, runId: 62, prepared: null }), opts2);
      assert.equal(opts2.mcpServers, undefined);
      // 启用恢复注入(无需重新安装)
      state.enabled = true;
      const p3 = await handle.hooks.prepareProcess({ ...view, sessionId: 's-sync2', runId: 63 });
      assert.ok(p3?.computerUse?.inject, '启用后恢复注入');
      // 显式 enabled:false 时即使状态还是 true 也停
      await cu.syncComputerUseSession({ enabled: false });
      assert.equal(mgr.calls.stopAll, 2);
      const p4 = await handle.hooks.prepareProcess({ ...view, sessionId: 's-sync3', runId: 64 });
      assert.ok(p4?.computerUse?.inject, 'sync 只停运行时,不卸钩子');
    } finally { handle.uninstall(); }
  });

  await check('I1 chat 冷启集成:prepare 先于起进程、options 注入两个 MCP 与工具名单、processStarted/Ended', async () => {
    const { mgr, deps } = makeDeps();
    const app = express();
    app.use(express.json());
    app.use('/api', chat.default);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const port = server.address().port;
    deps.port = port;
    const handle = cu.installComputerUseSession(deps);
    try {
      const sid = 'aaaaaaaa-0000-4000-8000-0000000000a1';
      const r = await fetch(`http://127.0.0.1:${port}/api/chat`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, cwd: WORK, prompt: 'hello cu', model: 'claude-sonnet-4-6', permissionMode: 'default', promptSuggestions: false, keepAlive: false }),
      });
      const body = await r.json();
      assert.equal(r.status, 200, JSON.stringify(body));
      const calls = globalThis.__r151bSdkCalls || [];
      const rec = calls.at(-1);
      assert.ok(rec, 'SDK 替身应收到 query');
      assert.ok(mgr.calls.ensure.includes(sid), '起进程前已 ensureRuntime');
      assert.deepEqual(Object.keys(rec.options.mcpServers || {}).sort(), ['ccgui-computer-use', 'ccgui-cu-access']);
      assert.equal(rec.options.mcpServers['ccgui-computer-use'].command, FAKE_DRIVER.path);
      assert.deepEqual(rec.options.mcpServers['ccgui-computer-use'].args, ['mcp', '--embedded', '--socket', `/tmp/fake-cu-${sid}.sock`]);
      assert.equal(rec.options.mcpServers['ccgui-cu-access'].env.CCGUI_CU_ACCESS_URL, `http://127.0.0.1:${port}/api`);
      assert.match(rec.options.mcpServers['ccgui-cu-access'].env.CCGUI_CU_ACCESS_TOKEN, /^[0-9a-f]{32,}$/);
      assert.deepEqual([...rec.options.allowedTools].sort(), [...policy.ALLOWED_TOOLS].sort());
      assert.deepEqual([...rec.options.disallowedTools].sort(), [...policy.disallowedToolsFor()].sort());
      assert.equal(mgr.calls.register.length, 1, 'query 创建后登记重连客户端');
      assert.equal(mgr.calls.register[0].sid, sid);
      await waitFor(() => mgr.calls.unregister.length >= 1 && mgr.clientCount(sid) === 0, '进程收尾后注销客户端', 5000);
      try { chat.closeAllPersistentProcesses(); } catch {}
      await sleep(30);
    } finally {
      handle.uninstall();
      await new Promise((r) => server.close(r));
    }
  });
} finally {
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
}
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
setTimeout(() => process.exit(process.exitCode), 50).unref();
