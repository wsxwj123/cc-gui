#!/usr/bin/env node
// r225 T2/T3:执行前检查(makePreToolUseHook)在原生三档下的裁决与返回形态(逐字钉住,形态写错会被命令行当成空答复而放行),
// 错误契约里不写验收用例的几行(跨会话守卫抛错 / 2 秒没结果、规则阶段抛错、提权守卫、执行前检查超时、执行前检查拒绝的拒绝行),
// 以及起进程参数(全部放行能力、matcher 时限、onFailure 按能力开)与档位原样透传。按对外可观察的结果断言:交给命令行的决定、拒绝行、日志。
// node tests/unit/check-r225-native-hook.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// mcpAutoApproved 读 <家目录>/.claude/gui/mcp-autoapprove.json:家目录指到临时目录(import chat.js 之前设好)。
const fakeHome = mkdtempSync(join(tmpdir(), 'cgui-r225-hook-home-'));
const realHome = process.env.HOME;
const realProfile = process.env.USERPROFILE;
mkdirSync(join(fakeHome, '.claude', 'gui'), { recursive: true });
writeFileSync(join(fakeHome, '.claude', 'gui', 'mcp-autoapprove.json'), JSON.stringify(['r225a']));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;

const chat = await import(join(root, 'server/routes/chat.js'));
const shared = await import(join(root, 'server/utils/perm-shared.js'));
const { makePreToolUseHook, registerSessionRuntimeHooks, applyPermissionModeToSlots } = chat;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${String(e.message).split('\n')[0]}`); }
};
// 日志:收 console.warn,断言带 [r225] / [r151b] 标记
const warns = [];
const realWarn = console.warn;
console.warn = (...a) => { warns.push(a.join(' ')); };
const mkSlot = (guiMode, extra = {}) => {
  const lines = [];
  return { slot: { guiMode, sessionId: 'sid-r225', listeners: new Set([(l) => lines.push(JSON.parse(l))]), earlyLines: [], exitCode: null, ...extra }, lines };
};
const hookIn = (tool_name, tool_input, permission_mode) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input, ...(permission_mode ? { permission_mode } : {}) });
const out = (decision, reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } });
const CONT = { continue: true };
const denials = (lines) => lines.filter((l) => l.type === 'system' && l.subtype === 'permission_denied');

await check('接受编辑:rm / rm -rf / find -delete → ask(逐字形态);mkdir、touch、cp、mv、重定向、curl、git push --force → 不表态', async () => {
  const { slot } = mkSlot('acceptEdits');
  const hook = makePreToolUseHook(slot);
  for (const c of ['rm victim.txt', 'rm -rf dd', "find . -name '*.tmp' -delete"]) {
    assert.deepEqual(await hook(hookIn('Bash', { command: c }, 'acceptEdits'), 'tu1'), out('ask', shared.HOOK_REASON_CONFIRM_DELETE), c);
  }
  for (const c of ['mkdir d1', 'touch t1', 'cp a b', 'mv a b', 'echo x > e1.txt', 'curl https://x', 'git push --force origin main']) {
    assert.deepEqual(await hook(hookIn('Bash', { command: c }, 'acceptEdits'), 'tu2'), CONT, c);
  }
  assert.deepEqual(await hook(hookIn('Write', { file_path: '/x/a', content: 'a' }, 'acceptEdits'), 'tu3'), CONT);
  assert.deepEqual(await hook(hookIn('WebFetch', { url: 'https://x' }, 'acceptEdits'), 'tu4'), CONT, '网页抓取交给原生');
  assert.deepEqual(await hook(hookIn('mcp__r225a__ping', {}, 'acceptEdits'), 'tu5'), out('allow', shared.HOOK_REASON_MCP_AUTO), 'MCP 名单放行');
});
await check('不打扰:MCP 名单 allow、槽级免确认 allow,其余(含 rm)不表态交原生拒绝;放任一律不表态', async () => {
  const sessionOptions = () => null;
  const unhook = registerSessionRuntimeHooks({ sessionOptions });
  const pa = { hook: sessionOptions, names: new Set(['SendMessage']) };
  const { slot } = mkSlot('dontAsk', { sessionAutoAllow: pa });
  const hook = makePreToolUseHook(slot);
  assert.deepEqual(await hook(hookIn('mcp__r225a__ping', {}, 'dontAsk'), 't1'), out('allow', shared.HOOK_REASON_MCP_AUTO));
  assert.deepEqual(await hook(hookIn('mcp__r225b__ping', {}, 'dontAsk'), 't2'), CONT, '名单外交原生拒绝');
  assert.deepEqual(await hook(hookIn('Bash', { command: 'rm x' }, 'dontAsk'), 't3'), CONT);
  assert.deepEqual(await hook(hookIn('SendMessage', {}, 'dontAsk'), 't4'), out('allow', shared.HOOK_REASON_SLOT_ALLOW), '槽级免确认(挂接点仍在位)');
  unhook();
  assert.deepEqual(await hook(hookIn('SendMessage', {}, 'dontAsk'), 't4b'), CONT, '挂接点撤了之后不再按槽级免确认放行');
  const byp = makePreToolUseHook(mkSlot('bypassPermissions').slot);
  for (const c of ['rm -rf dd', 'git push --force origin main']) assert.deepEqual(await byp(hookIn('Bash', { command: c }, 'bypassPermissions'), 't5'), CONT, c);
});
await check('提问工具三档都不表态(不打扰档由原生拒绝)', async () => {
  for (const mode of ['acceptEdits', 'dontAsk', 'bypassPermissions', 'default']) {
    const { slot, lines } = mkSlot(mode);
    assert.deepEqual(await makePreToolUseHook(slot)(hookIn('AskUserQuestion', { questions: [] }, mode), 'q1'), CONT, mode);
    assert.equal(lines.length, 0);
  }
});
await check('逐步确认 / 规划档:删除命令不表态(行为不变,交给命令行与 canUseTool)', async () => {
  for (const mode of ['default', 'plan']) {
    assert.deepEqual(await makePreToolUseHook(mkSlot(mode).slot)(hookIn('Bash', { command: 'rm -rf x' }, mode), 'd1'), CONT, mode);
  }
});
await check('跨会话守卫抛错:原生三档拒绝(拒绝行 + 日志),逐步确认档按没挂接(不表态)', async () => {
  const unhook = registerSessionRuntimeHooks({ preToolUse: () => { throw new Error('boom'); } });
  try {
    for (const mode of ['acceptEdits', 'dontAsk', 'bypassPermissions']) {
      const { slot, lines } = mkSlot(mode);
      warns.length = 0;
      assert.deepEqual(await makePreToolUseHook(slot)(hookIn('Bash', { command: 'ls' }, mode), 'tu-x'), out('deny', chat.HOOK_REASON_XS_GUARD_FAILED), mode);
      const d = denials(lines);
      assert.equal(d.length, 1, `${mode}:应合成一条拒绝事件`);
      assert.equal(d[0].decision_reason_type, 'hook');
      assert.equal(d[0].message, '跨会话检查没有完成,本次调用未执行');
      assert.equal(d[0].tool_use_id, 'tu-x');
      assert.equal(d[0].tool_name, 'Bash');
      assert.ok(warns.some((w) => w.includes('[r151b]')) && warns.some((w) => w.includes('[r225]')), `${mode}:应有日志`);
    }
    const { slot, lines } = mkSlot('default');
    assert.deepEqual(await makePreToolUseHook(slot)(hookIn('Bash', { command: 'ls' }, 'default'), 'tu-y'), CONT, '逐步确认档沿用按没挂接');
    assert.equal(denials(lines).length, 0);
  } finally { unhook(); }
});
await check('跨会话守卫 2 秒没结果:原生档拒绝', async () => {
  const unhook = registerSessionRuntimeHooks({ preToolUse: () => new Promise(() => {}) });
  try {
    const { slot, lines } = mkSlot('acceptEdits');
    const t0 = Date.now();
    assert.deepEqual(await makePreToolUseHook(slot)(hookIn('Bash', { command: 'ls' }, 'acceptEdits'), 'tu-t'), out('deny', '跨会话检查没有完成,本次调用未执行'));
    assert.ok(Date.now() - t0 >= 1900 && Date.now() - t0 < 6000, '约 2 秒后给结果');
    assert.equal(denials(lines).length, 1);
  } finally { unhook(); }
});
await check('跨会话守卫明确拒绝:原样交给命令行,并合成拒绝行', async () => {
  const unhook = registerSessionRuntimeHooks({ preToolUse: () => out('deny', '不能发给另一个 GUI 会话') });
  try {
    const { slot, lines } = mkSlot('dontAsk');
    assert.deepEqual(await makePreToolUseHook(slot)(hookIn('SendMessage', { to: 'x' }, 'dontAsk'), 'tu-s'), out('deny', '不能发给另一个 GUI 会话'));
    assert.equal(denials(lines)[0]?.message, '不能发给另一个 GUI 会话');
  } finally { unhook(); }
});
await check('提权守卫:命令行报告档位更宽 → 询问;不打扰档拒绝(拒绝行 + 日志);同宽或更窄不管', async () => {
  const { slot: s1, lines: l1 } = mkSlot('acceptEdits');
  warns.length = 0;
  assert.deepEqual(await makePreToolUseHook(s1)(hookIn('Bash', { command: 'ls' }, 'bypassPermissions'), 'e1'), out('ask', '命令行报告的权限档位比界面宽'));
  assert.equal(denials(l1).length, 0, '询问不合成拒绝行');
  assert.ok(warns.some((w) => w.includes('[r225]') && w.includes('提权')), '应有日志');
  const { slot: s2 } = mkSlot('default');
  assert.deepEqual(await makePreToolUseHook(s2)(hookIn('Write', { file_path: '/a' }, 'acceptEdits'), 'e2'), out('ask', '命令行报告的权限档位比界面宽'), '逐步确认档同样生效');
  const { slot: s3, lines: l3 } = mkSlot('dontAsk');
  assert.deepEqual(await makePreToolUseHook(s3)(hookIn('Read', { file_path: '/a' }, 'acceptEdits'), 'e3'), out('deny', '命令行报告的权限档位比界面宽'));
  assert.equal(denials(l3)[0]?.message, '命令行报告的权限档位比界面宽');
  const { slot: s4 } = mkSlot('bypassPermissions');
  assert.deepEqual(await makePreToolUseHook(s4)(hookIn('Bash', { command: 'ls' }, 'default'), 'e4'), CONT, '更窄不管');
  const { slot: s5 } = mkSlot('acceptEdits');
  assert.deepEqual(await makePreToolUseHook(s5)(hookIn('Bash', { command: 'ls' }), 'e5'), CONT, '没报档不判');
});
await check('规则阶段抛错:接受编辑档询问(原因「执行前检查出错,需要确认」+ 日志),不打扰档拒绝(r227 Q2),放任交给原生', async () => {
  const bad = () => { const o = hookIn('Bash', null, undefined); Object.defineProperty(o, 'tool_input', { get() { throw new Error('boom'); } }); return o; };
  warns.length = 0;
  assert.deepEqual(await makePreToolUseHook(mkSlot('acceptEdits').slot)(bad(), 'r1'), out('ask', '执行前检查出错,需要确认'));
  assert.ok(warns.some((w) => w.includes('出错')), '应有日志');
  assert.deepEqual(await makePreToolUseHook(mkSlot('dontAsk').slot)(bad(), 'r2'), out('deny', chat.HOOK_REASON_CHECK_FAILED));
  assert.deepEqual(await makePreToolUseHook(mkSlot('bypassPermissions').slot)(bad(), 'r3'), CONT);
});
await check('执行前检查超时(回调 signal 中止,不是停止引起):合成拒绝行「执行前检查超时,本次调用未执行」+ 日志;停止引起的不补', async () => {
  const unhook = registerSessionRuntimeHooks({ preToolUse: () => new Promise((r) => setTimeout(() => r(null), 300)) });
  try {
    const run = async (extra) => {
      const { slot, lines } = mkSlot('acceptEdits', extra);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      await makePreToolUseHook(slot)(hookIn('Bash', { command: 'ls' }, 'acceptEdits'), 'to1', { signal: ac.signal });
      return denials(lines);
    };
    warns.length = 0;
    const d = await run({});
    assert.equal(d.length, 1);
    assert.equal(d[0].message, '执行前检查超时,本次调用未执行');
    assert.equal(d[0].tool_use_id, 'to1');
    assert.ok(warns.some((w) => w.includes('[r225]') && w.includes('超过')), '应有日志');
    assert.equal((await run({ runtimeTurn: { stopRequested: true } })).length, 0, '停止引起的不补');
    assert.equal((await run({ turnRecord: { stopRequested: true } })).length, 0, '停止引起的不补(回合记录)');
    assert.equal((await run({ exitCode: 1 })).length, 0, '进程退出引起的不补');
    // 回调已返回之后再中止:不补(监听已撤)
    const { slot, lines } = mkSlot('acceptEdits');
    const ac = new AbortController();
    await makePreToolUseHook(slot)(hookIn('Bash', { command: 'ls' }, 'acceptEdits'), 'to2', { signal: ac.signal });
    ac.abort();
    assert.equal(denials(lines).length, 0);
  } finally { unhook(); }
});
await check('起进程参数:全部放行能力、matcher 时限 30 秒、onFailure 只在探到支持后才加;六档原样透传', async () => {
  const src = readFileSync(join(root, 'server/routes/chat.js'), 'utf8');
  assert.equal(chat.PRE_TOOL_USE_MATCHER_TIMEOUT_S, 30);
  assert.ok(/allowDangerouslySkipPermissions: true,\n\s+canUseTool: makeCanUseTool\(slot\),/.test(src), '起进程参数带 allowDangerouslySkipPermissions');
  assert.ok(/PreToolUse: \[\{ hooks: \[makePreToolUseHook\(slot\)\], timeout: PRE_TOOL_USE_MATCHER_TIMEOUT_S \}\]/.test(src), '通用 matcher 带时限,不限工具');
  assert.ok(/if \(hookOnFailureKnownSupported\(claudePath\)\) options\.hooks\.PreToolUse\[0\]\.onFailure = 'block';/.test(src), 'onFailure 按能力加');
  assert.ok(/init = qq\.initializationResult\?\.\(\) \?\? null;[\s\S]{0,200}?if \(init\) init\.then\(\(r\) => noteHookOnFailureSupport\(claudePath, r\)/.test(src), '起进程后探测能力(第 21 条改为在 startQuery 里取握手结果)');
  const seen = [];
  const slot = { sessionId: 'sid-m', exitCode: null, guiMode: 'default', permissionMode: 'default', sdkMode: 'default', query: { setPermissionMode: async (v) => { seen.push(v); } } };
  for (const m of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']) await applyPermissionModeToSlots(new Map([[1, slot]]), 'sid-m', m);
  assert.deepEqual(seen, ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);
});
await check('onFailure 能力缓存:同一个命令行文件探到支持才算;文件变了(换版本)重新探', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cgui-r225-cli-'));
  try {
    const cli = join(dir, 'claude');
    writeFileSync(cli, 'v1');
    assert.equal(chat.hookOnFailureKnownSupported(cli), false, '没探过');
    chat.noteHookOnFailureSupport(cli, { hook_on_failure_supported: true });
    assert.equal(chat.hookOnFailureKnownSupported(cli), true);
    writeFileSync(cli, 'v2-longer');
    utimesSync(cli, new Date(), new Date(Date.now() + 5000));
    assert.equal(chat.hookOnFailureKnownSupported(cli), false, '换了文件要重新探');
    chat.noteHookOnFailureSupport(cli, {});
    assert.equal(chat.hookOnFailureKnownSupported(cli), false, '没报支持');
    assert.equal(chat.hookOnFailureKnownSupported(join(dir, 'missing')), false, '文件不存在');
    chat.noteHookOnFailureSupport('', { hook_on_failure_supported: true });
    assert.equal(chat.hookOnFailureKnownSupported(''), true, '开发包自带的命令行按一份记');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// r227 D:执行前检查回调整体兜底(方案 8.5.3 答复表、8.5.4 已判定拒绝不改判)。回调在任何情况下都不 reject。
const { thirdPartyAutoAskOutput } = await import(join(root, 'server/services/auto-audit.js'));
const ASK_CHECK_ERROR = out('ask', '执行前检查出错,需要确认');
await check('r227 U1 外层兜底·入口取值出错:六档 × 官方 / 第三方按答复表答复,不打扰档拒绝并补拒绝行,读不出档位询问;有 [r227] 日志', async () => {
  warns.length = 0;
  assert.equal(chat.HOOK_REASON_CHECK_FAILED, '执行前检查出错,本次调用未执行');
  const badIn = () => { const o = hookIn('Bash', { command: 'ls' }); Object.defineProperty(o, 'tool_name', { get() { throw new Error('boom'); } }); return o; };
  const expected = (mode, thirdParty) => {
    if (mode === 'acceptEdits') return ASK_CHECK_ERROR;
    if (mode === 'dontAsk') return out('deny', chat.HOOK_REASON_CHECK_FAILED);
    return thirdParty ? thirdPartyAutoAskOutput() : CONT;
  };
  for (const thirdParty of [false, true]) {
    for (const mode of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']) {
      const label = `${mode} · 第三方=${thirdParty}`;
      const { slot, lines } = mkSlot(mode, { thirdPartyProvider: thirdParty });
      assert.deepEqual(await makePreToolUseHook(slot)(badIn(), 'u1'), expected(mode, thirdParty), label);
      const d = denials(lines);
      if (mode === 'dontAsk') {
        assert.equal(d.length, 1, `${label}:应合成一条拒绝事件`);
        assert.equal(d[0].message, chat.HOOK_REASON_CHECK_FAILED);
      } else assert.equal(d.length, 0, `${label}:不合成拒绝行`);
    }
    const { slot: throwing } = mkSlot('acceptEdits', { thirdPartyProvider: thirdParty });
    Object.defineProperty(throwing, 'guiMode', { get() { throw new Error('m'); } });
    assert.deepEqual(await makePreToolUseHook(throwing)(badIn(), 'u1m'), ASK_CHECK_ERROR, `档位取值器抛错 · 第三方=${thirdParty}`);
    assert.deepEqual(await makePreToolUseHook(mkSlot('weird', { thirdPartyProvider: thirdParty }).slot)(badIn(), 'u1w'), ASK_CHECK_ERROR, `档位不是六档之一 · 第三方=${thirdParty}`);
  }
  assert.ok(warns.some((w) => w.includes('[r227]') && w.includes('出错')), '应有 [r227] 日志');
});
await check('r227 U2 超时监听挂不上:照常判定(接受编辑 rm 询问、ls 不表态;第三方自动档危险命令询问),有挂接失败日志', async () => {
  warns.length = 0;
  const brokenSignal = () => ({ signal: { aborted: false, addEventListener() { throw new Error('boom'); } } });
  const { slot } = mkSlot('acceptEdits');
  assert.deepEqual(await makePreToolUseHook(slot)(hookIn('Bash', { command: 'rm victim.txt' }, 'acceptEdits'), 'u2a', brokenSignal()), out('ask', shared.HOOK_REASON_CONFIRM_DELETE));
  assert.deepEqual(await makePreToolUseHook(slot)(hookIn('Bash', { command: 'ls' }, 'acceptEdits'), 'u2b', brokenSignal()), CONT);
  const { slot: tp } = mkSlot('auto', { thirdPartyProvider: true });
  assert.deepEqual(await makePreToolUseHook(tp)(hookIn('Bash', { command: 'rm -rf x' }, 'auto'), 'u2c', brokenSignal()), thirdPartyAutoAskOutput());
  assert.ok(warns.some((w) => w.includes('[r227]') && w.includes('超时监听')), '应有挂接失败的日志');
});
await check('r227 U3 写日志或补拒绝行出错不改判:提权守卫、守卫抛错、守卫明确拒绝、规则判定出错、拒绝行合成出错都照原结果', async () => {
  warns.length = 0;
  const collect = console.warn;
  console.warn = () => { throw new Error('warn broke'); };
  try {
    const { slot: sa, lines: la } = mkSlot('dontAsk');
    assert.deepEqual(await makePreToolUseHook(sa)(hookIn('Read', { file_path: '/a' }, 'acceptEdits'), 'u3a'), out('deny', '命令行报告的权限档位比界面宽'), 'a 提权守卫');
    assert.equal(denials(la).length, 1, 'a 应合成一条拒绝事件');
    let unhook = registerSessionRuntimeHooks({ preToolUse: () => { throw new Error('x'); } });
    try {
      for (const mode of ['acceptEdits', 'dontAsk', 'bypassPermissions']) {
        assert.deepEqual(await makePreToolUseHook(mkSlot(mode).slot)(hookIn('Bash', { command: 'ls' }, mode), 'u3b'), out('deny', chat.HOOK_REASON_XS_GUARD_FAILED), `b 守卫抛错 · ${mode}`);
      }
    } finally { unhook(); }
    unhook = registerSessionRuntimeHooks({ preToolUse: () => out('deny', '不能发给另一个 GUI 会话') });
    try {
      assert.deepEqual(await makePreToolUseHook(mkSlot('dontAsk').slot)(hookIn('SendMessage', { to: 'x' }, 'dontAsk'), 'u3c'), out('deny', '不能发给另一个 GUI 会话'), 'c 守卫明确拒绝');
      // BigInt 会话号让合成拒绝行的 JSON.stringify 抛错,进 deliverHookDenial 的 catch,那里写日志也抛
      assert.deepEqual(await makePreToolUseHook(mkSlot('dontAsk', { sessionId: 1n }).slot)(hookIn('SendMessage', { to: 'x' }, 'dontAsk'), 'u3f'), out('deny', '不能发给另一个 GUI 会话'), 'f 守卫明确拒绝 + 拒绝行合成出错');
    } finally { unhook(); }
    const bad = () => { const o = hookIn('Bash', null, undefined); Object.defineProperty(o, 'tool_input', { get() { throw new Error('boom'); } }); return o; };
    assert.deepEqual(await makePreToolUseHook(mkSlot('acceptEdits').slot)(bad(), 'u3d1'), ASK_CHECK_ERROR, 'd 规则判定出错 · 接受编辑');
    assert.deepEqual(await makePreToolUseHook(mkSlot('dontAsk').slot)(bad(), 'u3d2'), out('deny', chat.HOOK_REASON_CHECK_FAILED), 'd 规则判定出错 · 不打扰');
    assert.deepEqual(await makePreToolUseHook(mkSlot('dontAsk', { sessionId: 1n }).slot)(hookIn('Read', { file_path: '/a' }, 'acceptEdits'), 'u3e'), out('deny', '命令行报告的权限档位比界面宽'), 'e 提权守卫 + 拒绝行合成出错');
  } finally { console.warn = collect; }
});
await check('r227 U4 已中止的 signal + 写日志出错:回调不 reject,照样补一条「执行前检查超时」拒绝行', async () => {
  warns.length = 0;
  const collect = console.warn;
  console.warn = () => { throw new Error('warn broke'); };
  try {
    const { slot, lines } = mkSlot('acceptEdits');
    const ac = new AbortController();
    ac.abort();
    await makePreToolUseHook(slot)(hookIn('Bash', { command: 'ls' }, 'acceptEdits'), 'u4', { signal: ac.signal });
    const d = denials(lines);
    assert.equal(d.length, 1, '应合成一条拒绝事件');
    assert.equal(d[0].message, '执行前检查超时,本次调用未执行');
  } finally { console.warn = collect; }
});
await check('r227 U6 守卫内部出错(构造检查参数出错)按守卫失效处理:原生三档拒绝,逐步确认档按没挂接继续判定', async () => {
  warns.length = 0;
  const unhook = registerSessionRuntimeHooks({ preToolUse: () => null });
  try {
    const ctxBroken = (mode) => { const { slot } = mkSlot(mode); Object.defineProperty(slot, 'runId', { get() { throw new Error('ctx'); } }); return slot; };
    for (const mode of ['acceptEdits', 'dontAsk', 'bypassPermissions']) {
      assert.deepEqual(await makePreToolUseHook(ctxBroken(mode))(hookIn('Bash', { command: 'ls' }, mode), 'u6'), out('deny', chat.HOOK_REASON_XS_GUARD_FAILED), mode);
    }
    assert.deepEqual(await makePreToolUseHook(ctxBroken('default'))(hookIn('Bash', { command: 'ls' }, 'default'), 'u6d'), CONT, '逐步确认档按没挂接继续判定');
  } finally { unhook(); }
});

console.warn = realWarn;
// r225 9.10 第 20e 条:「会话进程出错」日志只在起进程阶段(吐出 system/init 之前)写;会话中途出错不写(源码锚)。
await check('第 20e 条:会话进程出错的日志只在起进程阶段写', async () => {
  const chatSrc = readFileSync(join(root, 'server/routes/chat.js'), 'utf8');
  assert.match(chatSrc, /let cliStartPhase = true;/);
  assert.match(chatSrc, /if \(m\.type === 'system' && m\.subtype === 'init'\) cliStartPhase = false;/);
  const lines = chatSrc.split('\n').filter((l) => l.includes('[r225] 会话进程出错'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\s*if \(cliStartPhase\) console\.warn\(/);
});
// r225 9.10 第 21 条:带 onFailure 时第一条消息等握手成功才交;握手被拒时消息留在队列里、作废的视图收尾不关队列;开发包这种报错去掉 onFailure 重起一次。
await check('第 21 条:握手成功前不交消息;握手被拒 → 视图作废、消息留在队列、收尾不关队列;没有握手接口时直接放行', async () => {
  const chatMod = await import(join(root, 'server/routes/chat.js'));
  const mkSource = () => { const items = ['m1']; let closed = false; return { items, isClosed: () => closed,
    next: async () => (items.length ? { value: items.shift(), done: false } : { value: undefined, done: true }), return: async () => { closed = true; return { done: true, value: undefined }; } }; };
  // 握手成功:先挂着,握手结果到了才交出 m1
  const s1 = mkSource(); const g1 = chatMod.makeInitGatedInput(s1);
  let resolveInit; g1.setInit(new Promise((r) => { resolveInit = r; }));
  let got = null; const pending = g1.iterable.next().then((r) => { got = r; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(got, null, '握手结果到之前不应交消息');
  resolveInit({ hook_on_failure_supported: true }); await pending;
  assert.deepEqual(got, { value: 'm1', done: false });
  await g1.iterable.return(); assert.equal(s1.isClosed(), true, '正常视图收尾照旧关队列');
  // 握手被拒:视图作废,m1 留在队列,收尾不关队列;新视图(重起)能拿到 m1
  const s2 = mkSource(); const g2 = chatMod.makeInitGatedInput(s2);
  const rej = Promise.reject(new Error('The process answering initialize does not honor onFailure on hook matchers, so ...')); rej.catch(() => {});
  g2.setInit(rej);
  assert.deepEqual(await g2.iterable.next(), { value: undefined, done: true });
  await g2.iterable.return();
  assert.deepEqual([s2.items, s2.isClosed()], [['m1'], false]);
  const g3 = chatMod.makeInitGatedInput(s2); g3.setInit(null);
  assert.deepEqual(await g3.iterable.next(), { value: 'm1', done: false }, '没有握手接口(null)直接放行');
  assert.ok(chatMod.HOOK_ON_FAILURE_REJECTED_RE.test('The process answering initialize does not honor onFailure on hook matchers, so a hook that fails would not block.'));
});
await check('第 21 条(源码锚):只在带了 onFailure 时走握手门;开发包拒绝起会话时记下不支持、去掉 onFailure、用同一输入队列重起一次', async () => {
  const c = readFileSync(join(root, 'server/routes/chat.js'), 'utf8');
  assert.match(c, /const gate = hookBlockOn\(\) \? makeInitGatedInput\(input\.iterable\) : null;/);
  assert.match(c, /if \(!cliStartPhase \|\| !hookBlockOn\(\) \|\| !HOOK_ON_FAILURE_REJECTED_RE\.test\(String\(e\?\.message \|\| ''\)\)\) throw e;\n\s*noteHookOnFailureSupport\(claudePath, \{ hook_on_failure_supported: false \}\);\n\s*for \(const mm of options\.hooks\.PreToolUse\) delete mm\.onFailure;/);
  assert.match(c, /q = startQuery\(\);\n\s*slot\.query = q;\n\s*yield\* q;/);
  assert.match(c, /for await \(const m of queryWithOnFailureRetry\(\)\) \{/);
  assert.ok(!/for await \(const m of q\) \{/.test(c), '主循环不再直接迭代 q');
});
process.env.HOME = realHome;
if (realProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realProfile;
rmSync(fakeHome, { recursive: true, force: true });
if (failed) { console.log(`check-r225-native-hook: ${failed} 项失败`); process.exit(1); }
console.log('check-r225-native-hook: 全部通过');
process.exit(0);
