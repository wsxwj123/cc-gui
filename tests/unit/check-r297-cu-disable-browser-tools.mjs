#!/usr/bin/env node
// r297 —— 「禁用内置浏览器工具」开关全链路白盒单测:
//   1) cu-tool-policy 单源表(BROWSER_OPEN_TOOL_NAMES、openToolNamesFor、allowedToolsFor、disallowedToolsFor、policy parts);
//   2) cu-grants 存储规范化、字段顺序、旧 grants.json 向后兼容与 disableBrowserToolsGranted;
//   3) cu-manifest 清单与策略(profiles=[] 与 allow.tools/rules 排除 8 个浏览器工具);
//   4) cu-runtime --grant existing-profile 抑制与热重载切换;
//   5) cu-session prepareProcess / sessionOptions 透传 allowedTools 与 disallowedTools;
//   6) cu-access 禁用时直接拒绝 browserProfile(不弹窗)、混合申请隔离与 list_granted 视图;
//   7) cu-control 400 参数校验、收窄无需凭证、重新放开必须 403 凭证门、落盘与重启触发。
//
// 跑法:node tests/unit/check-r297-cu-disable-browser-tools.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const PRELOAD = pathToFileURL(join(HERE, 'q8-helpers', 'cu-preload.mjs')).href;

// 隔离到临时家目录再跑核心断言(通过子进程 + cu-preload 避免触碰真实 ~/.claude-gui)
if (!process.env.R297_IN_CHILD) {
  const tmpHome = mkdtempSync(join(tmpdir(), 'r297-unit-'));
  try {
    const res = spawnSync(
      process.execPath,
      ['--import', PRELOAD, fileURLToPath(import.meta.url)],
      {
        stdio: 'inherit',
        env: { ...process.env, CU_TEST_HOME: tmpHome, HOME: tmpHome, USERPROFILE: tmpHome, R297_IN_CHILD: '1' },
        timeout: 60_000,
      },
    );
    process.exit(res.status ?? 1);
  } finally {
    try { rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

const {
  BROWSER_OPEN_TOOL_NAMES, MCP_TOOL_PREFIX, CLOSED_TOOL_NAMES, ACCESS_MCP_TOOL_NAMES,
  openToolNamesFor, allowedToolsFor, disallowedToolsFor, foregroundOffPolicyParts, foregroundOnPolicyParts,
} = await import('../../server/computer-use/cu-tool-policy.js');
const {
  emptyGrants, normalizeGrants, disableBrowserToolsGranted, readGrants, writeGrants, GRANTS_FILE,
} = await import('../../server/computer-use/cu-grants.js');
const { buildManifest, manifestToYaml, buildPolicy } = await import('../../server/computer-use/cu-manifest.js');
const { CuRuntimeManager } = await import('../../server/computer-use/cu-runtime.js');
const { installComputerUseSession, getComputerUseCompatFingerprint } = await import('../../server/computer-use/cu-session.js');
const { createCuAccessService, ACCESS_EVENT_REQUEST } = await import('../../server/computer-use/cu-access.js');
const { createComputerUseControl } = await import('../../server/computer-use/cu-control.js');
const { getGrantToken } = await import('../../server/computer-use/grant-token.js');
const { chatCompatKey, decideIdleSlotReuse, withMcpWsEpoch } = await import('../../server/routes/chat.js');

const EXPECTED_BROWSER_TOOLS = [
  'get_browser_state', 'browser_prepare', 'browser_navigate', 'browser_click',
  'browser_type', 'browser_select', 'browser_dialog', 'browser_pointer',
];
const BROWSER_INPUT_TOOLS = ['browser_prepare', 'browser_click', 'browser_dialog', 'browser_pointer'];

let passed = 0;
let failed = 0;
async function check(id, title, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${id} ${title}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${id} ${title}\n     ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n     ') : e}`);
  }
}

await check('T01', 'cu-tool-policy 单源表:BROWSER_OPEN_TOOL_NAMES / openToolNamesFor / allowedToolsFor / disallowedToolsFor', () => {
  assert.deepEqual([...BROWSER_OPEN_TOOL_NAMES], EXPECTED_BROWSER_TOOLS);
  assert.equal(BROWSER_OPEN_TOOL_NAMES.length, 8);
  assert.equal(openToolNamesFor().length, 41);
  const openOff = openToolNamesFor(null, { disableBrowserTools: true });
  assert.equal(openOff.length, 33);
  for (const t of EXPECTED_BROWSER_TOOLS) assert.ok(!openOff.includes(t), `应排除 ${t}`);
  assert.ok(openOff.includes('click') && openOff.includes('get_accessibility_tree'));

  // 自备驱动过滤叠加 disableBrowserTools
  const custom = ['click', 'browser_click', 'browser_navigate', 'get_guide', 'unknown_tool'];
  assert.deepEqual(openToolNamesFor(custom, { disableBrowserTools: true }), ['click', 'get_guide']);
  assert.deepEqual(openToolNamesFor(new Set(custom), { disableBrowserTools: true }), ['click', 'get_guide']);

  // allowedToolsFor 与 disallowedToolsFor 互斥且覆盖全集
  const allowedDef = allowedToolsFor();
  assert.equal(allowedDef.length, 43);
  const allowedOff = allowedToolsFor(null, { disableBrowserTools: true });
  const disallowedOff = disallowedToolsFor(null, { disableBrowserTools: true });
  assert.equal(allowedOff.length, 35);
  assert.equal(disallowedOff.length, CLOSED_TOOL_NAMES.length + 8);
  for (const acc of ACCESS_MCP_TOOL_NAMES) assert.ok(allowedOff.includes(acc));
  for (const t of EXPECTED_BROWSER_TOOLS) {
    const prefixed = `${MCP_TOOL_PREFIX}${t}`;
    assert.ok(!allowedOff.includes(prefixed), `allowedToolsFor 不应含 ${prefixed}`);
    assert.ok(disallowedOff.includes(prefixed), `disallowedToolsFor 应含 ${prefixed}`);
  }
  const disallowedSet = new Set(disallowedOff);
  assert.equal(allowedOff.filter((n) => disallowedSet.has(n)).length, 0, 'allowed 与 disallowed 不得有交集');

  // foregroundOffPolicyParts / foregroundOnPolicyParts 支持对象形态与位置形态
  for (const parts of [
    foregroundOffPolicyParts({ disableBrowserTools: true }),
    foregroundOffPolicyParts(null, { disableBrowserTools: true }),
  ]) {
    for (const t of EXPECTED_BROWSER_TOOLS) {
      assert.ok(!parts.allowTools.includes(t), `fgOff allowTools 不应含 ${t}`);
      assert.ok(!parts.rules.some((r) => r.tool === t), `fgOff rules 不应含 ${t}`);
    }
    for (const t of BROWSER_INPUT_TOOLS) {
      assert.ok(!parts.rules.some((r) => r.tool === t), `输入类浏览器工具 ${t} 不应出现在 rules`);
    }
    assert.equal(parts.rules.length, 15 - 4);
  }
  for (const parts of [
    foregroundOnPolicyParts({ disableBrowserTools: true }),
    foregroundOnPolicyParts(null, { disableBrowserTools: true }),
  ]) {
    assert.equal(parts.allowTools.length, 33);
    for (const t of EXPECTED_BROWSER_TOOLS) {
      assert.ok(!parts.allowTools.includes(t), `fgOn allowTools 不应含 ${t}`);
    }
  }
});

await check('T02', 'cu-grants 存储字段顺序、旧 grants.json 向后兼容与 disableBrowserToolsGranted', () => {
  const def = emptyGrants();
  assert.deepEqual(
    Object.keys(def),
    ['version', 'allApps', 'screenScope', 'clipboard', 'browserProfile', 'disableBrowserTools', 'foreground', 'apps'],
  );
  assert.deepEqual(def.disableBrowserTools, { granted: false, grantedAt: null });
  assert.equal(disableBrowserToolsGranted(def), false);
  assert.equal(disableBrowserToolsGranted(null), false);

  // 旧 grants.json 缺 disableBrowserTools 字段
  const legacyV2 = {
    version: 2,
    allApps: { granted: false, grantedAt: null },
    screenScope: { granted: true, grantedAt: '2026-01-01T00:00:00.000Z' },
    clipboard: { granted: false, grantedAt: null },
    browserProfile: { granted: true, grantedAt: '2026-01-01T00:00:00.000Z' },
    foreground: { granted: false, grantedAt: null, expiresAt: null },
    apps: {},
  };
  const norm = normalizeGrants(legacyV2);
  assert.deepEqual(norm.disableBrowserTools, { granted: false, grantedAt: null });
  assert.equal(disableBrowserToolsGranted(norm), false);

  // 写入并回读 disableBrowserTools=true
  writeGrants({ ...def, disableBrowserTools: { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' } });
  const reloaded = readGrants();
  assert.equal(disableBrowserToolsGranted(reloaded), true);
  assert.deepEqual(reloaded.disableBrowserTools, { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' });
  const disk = JSON.parse(readFileSync(GRANTS_FILE, 'utf8'));
  assert.equal(disk.disableBrowserTools.granted, true);
});

await check('T03', 'cu-manifest 清单与策略:disableBrowserTools 压制 browserProfile/sessionBrowserProfile 并移除 8 个工具', () => {
  const gOn = {
    ...emptyGrants(),
    browserProfile: { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' },
    disableBrowserTools: { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' },
  };
  const m = buildManifest({ grants: gOn, browserProfile: true, sessionBrowserProfile: true });
  assert.deepEqual(m.resources.browser, { profiles: [] });
  assert.equal(m.allow.tools.length, 33);
  for (const t of EXPECTED_BROWSER_TOOLS) assert.ok(!m.allow.tools.includes(t));
  const yaml = manifestToYaml(m);
  assert.ok(yaml.includes('browser:\n    profiles: []\n'), `YAML 应包含空 profiles:\n${yaml}`);
  for (const t of EXPECTED_BROWSER_TOOLS) assert.ok(!yaml.includes(`- ${t}\n`));

  // 显式传 disableBrowserTools: false 覆盖 grants
  const mOverride = buildManifest({ grants: gOn, disableBrowserTools: false });
  assert.deepEqual(mOverride.resources.browser.profiles, [{ kind: 'isolated' }, { kind: 'existing_profile' }]);
  assert.equal(mOverride.allow.tools.length, 41);

  for (const fg of [false, true]) {
    const p = buildPolicy({ foreground: fg, disableBrowserTools: true });
    for (const t of EXPECTED_BROWSER_TOOLS) {
      assert.ok(!p.allow.tools.includes(t));
      assert.ok(!(p.allow.rules || []).some((r) => r.tool === t));
    }
  }
});

await check('T04', 'cu-runtime 抑制 --grant existing-profile 并在开关变化后热重载', async () => {
  const rtDir = mkdtempSync(join(tmpdir(), 'r297-rt-'));
  try {
    let currentGrants = {
      ...emptyGrants(),
      browserProfile: { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' },
      disableBrowserTools: { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' },
    };
    const spawned = [];
    let fakePid = 50000;
    const alive = new Set();
    const fakeSpawn = (cmd, args) => {
      const child = new EventEmitter();
      child.pid = ++fakePid;
      child.unref = () => {};
      alive.add(child.pid);
      spawned.push({ cmd, args: [...args], child });
      return child;
    };
    const mgr = new CuRuntimeManager({
      runtimeDir: rtDir,
      platform: 'darwin',
      driver: { path: '/fake/cua-driver', source: 'override', invalidReason: null },
      getGrantsForSession: () => ({ grants: currentGrants, sessionBrowserProfile: true }),
      spawnProcess: fakeSpawn,
      probeReady: async () => true,
      killProcess: (pid, sig) => {
        if (sig === 0) {
          if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          return;
        }
        alive.delete(pid);
        const rec = spawned.find((s) => s.child.pid === pid);
        if (rec) queueMicrotask(() => rec.child.emit('exit', 0, sig));
      },
      debounceMs: 5,
      killTimeoutMs: 200,
      exitPollMs: 5,
      logger: () => {},
    });

    const desc1 = await mgr.ensureRuntime('sess-r297');
    assert.equal(spawned.length, 1);
    assert.ok(!spawned[0].args.includes('--grant'), 'disableBrowserTools=true 时不得传 --grant');
    assert.ok(!spawned[0].args.includes('existing-profile'), 'disableBrowserTools=true 时不得传 existing-profile');
    const mf1 = readFileSync(desc1.manifestPath, 'utf8');
    const pf1 = readFileSync(desc1.policyPath, 'utf8');
    assert.ok(mf1.includes('profiles: []'));
    for (const t of EXPECTED_BROWSER_TOOLS) {
      assert.ok(!mf1.includes(`- ${t}\n`));
      assert.ok(!pf1.includes(t));
    }

    // 切回 disableBrowserTools=false 后重启热重载:恢复 --grant existing-profile 与浏览器工具
    currentGrants = {
      ...currentGrants,
      disableBrowserTools: { granted: false, grantedAt: null },
    };
    await mgr.restartAll({ reason: 'grant' });
    assert.equal(spawned.length, 2);
    assert.ok(spawned[1].args.includes('--grant') && spawned[1].args.includes('existing-profile'), '放开后应恢复 --grant existing-profile');
    const mf2 = readFileSync(desc1.manifestPath, 'utf8');
    assert.ok(mf2.includes('existing_profile'));
    assert.ok(mf2.includes('- browser_navigate\n'));

    await mgr.stopAll();
    mgr.releaseLock();
  } finally {
    try { rmSync(rtDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

await check('T05', 'cu-session 透传 disableBrowserTools 给 allowedToolsFor / disallowedToolsFor', async () => {
  let disable = true;
  const fakeMgr = {
    setDriver() {},
    lockStatus() { return { held: true, lockedByOther: null }; },
    async ensureRuntime(sid) { return { sessionId: sid, socket: '/tmp/r297.sock' }; },
    getSocket() { return '/tmp/r297.sock'; },
    registerClient() { return { unregister: async () => {} }; },
    clientCount() { return 0; },
    getRuntime() { return null; },
    async stopAll() { return { ok: true, stopped: 0 }; },
  };
  const handle = installComputerUseSession({
    manager: fakeMgr,
    driver: { path: '/fake/cua-driver', source: 'override', invalidReason: null },
    readState: () => ({ enabled: true, thirdPartyLoad: true }),
    readGrants: () => ({
      ...emptyGrants(),
      disableBrowserTools: { granted: disable, grantedAt: disable ? '2026-12-23T00:00:00.000Z' : null },
    }),
    logger: () => {},
  });
  try {
    const prep1 = await handle.hooks.prepareProcess({ sessionId: 'sid-1', thirdPartyProvider: false });
    const opts1 = handle.hooks.sessionOptions({ sessionId: 'sid-1', runId: 1, model: 'claude-opus-4-6', prepared: prep1 });
    assert.equal(opts1.allowedTools.length, 35);
    assert.equal(opts1.disallowedTools.length, 30);
    for (const t of EXPECTED_BROWSER_TOOLS) {
      assert.ok(!opts1.allowedTools.includes(`${MCP_TOOL_PREFIX}${t}`));
      assert.ok(opts1.disallowedTools.includes(`${MCP_TOOL_PREFIX}${t}`));
    }

    disable = false;
    const prep2 = await handle.hooks.prepareProcess({ sessionId: 'sid-2', thirdPartyProvider: false });
    const opts2 = handle.hooks.sessionOptions({ sessionId: 'sid-2', runId: 2, model: 'claude-opus-4-6', prepared: prep2 });
    assert.equal(opts2.allowedTools.length, 43);
    assert.equal(opts2.disallowedTools.length, 22);
    for (const t of EXPECTED_BROWSER_TOOLS) {
      assert.ok(opts2.allowedTools.includes(`${MCP_TOOL_PREFIX}${t}`));
      assert.ok(!opts2.disallowedTools.includes(`${MCP_TOOL_PREFIX}${t}`));
    }
  } finally {
    handle.uninstall();
  }
});

await check('T06', 'cu-access 禁用浏览器工具时拒绝 browserProfile 申请(不弹授权卡)并在 list_granted 体现', async () => {
  const events = [];
  let grantsStore = {
    ...emptyGrants(),
    browserProfile: { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' },
    disableBrowserTools: { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' },
  };
  const svc = createCuAccessService({
    platform: 'darwin',
    broadcast: (ev) => events.push(ev),
    readState: () => ({ enabled: true }),
    readGrants: () => JSON.parse(JSON.stringify(grantsStore)),
    writeGrants: (next) => { grantsStore = normalizeGrants(next, 'darwin'); return grantsStore; },
    listInstalledApps: async () => [{ id: 'com.apple.TextEdit', name: 'TextEdit' }],
    verifyToken: (tok) => (tok === 'tok-1' ? { sessionId: 'sess-acc-1' } : null),
    grantTokenMatches: (t) => t === 'cred-ok',
    log: () => {},
  });

  // 1) 单独申请 browserProfile:立即拒绝,不广播确认卡
  const res = await svc.handleRequest({ token: 'tok-1', body: { browserProfile: true, reason: '打开网页' } });
  assert.equal(res.ok, true);
  assert.deepEqual(res.granted, []);
  assert.equal(res.denied.length, 1);
  assert.equal(res.denied[0].kind, 'browserProfile');
  assert.equal(res.denied[0].reason, 'disabled');
  assert.ok(res.text.includes('禁用内置浏览器工具'), `拒绝说明应提及开关:${res.text}`);
  assert.equal(events.filter((e) => e.type === ACCESS_EVENT_REQUEST).length, 0, '不得弹出浏览器授权卡');

  // 2) list_granted:browserProfile 压制为 false,disableBrowserTools 为 true
  const listed = await svc.handleListGrants({ token: 'tok-1' });
  assert.equal(listed.disableBrowserTools, true);
  assert.equal(listed.browserProfile, false);

  // 3) 混合申请(普通应用 + browserProfile):确认卡仅包含普通应用,批准后 denied 仍含 browserProfile
  const mixedPromise = svc.handleRequest({
    token: 'tok-1',
    body: { apps: ['TextEdit'], browserProfile: true, reason: '编辑并查资料' },
  });
  await new Promise((r) => setTimeout(r, 10));
  const reqEv = events.find((e) => e.type === ACCESS_EVENT_REQUEST);
  assert.ok(reqEv, '混合申请中的普通应用应正常弹确认卡');
  assert.deepEqual(reqEv.payload.items.map((it) => it.kind), ['app'], '确认卡不得包含 browserProfile');
  await svc.respond(reqEv.payload.id, 'session', { grantToken: 'cred-ok' });
  const mixedRes = await mixedPromise;
  assert.ok(mixedRes.granted.some((g) => g.kind === 'app' && g.id === 'com.apple.TextEdit'));
  assert.ok(mixedRes.denied.some((d) => d.kind === 'browserProfile' && d.reason === 'disabled'));
  assert.ok(mixedRes.text.includes('禁用内置浏览器工具'));
});

await check('T07', 'cu-control 校验 400、对称凭证门(收窄免凭/放开需凭 403)、持久化与 onRestart 触发', async () => {
  // 清空临时 grants.json
  writeGrants(emptyGrants());
  const token = getGrantToken();
  const restarts = [];
  const ctl = createComputerUseControl({
    platform: 'darwin',
    listApps: async () => [],
    restartDebounceMs: 5,
    onRestart: async (info) => { restarts.push(info); },
  });

  // 400 非布尔拒绝
  for (const bad of ['true', 1, null, {}]) {
    await assert.rejects(
      () => ctl.updateGrants({ disableBrowserTools: bad }, { credential: token }),
      (e) => e.status === 400 && e.code === 'CU_INVALID_ARGUMENT',
      `非布尔 ${JSON.stringify(bad)} 应返回 400`,
    );
  }

  // 初始 false:无凭证再次写 false 为幂等 no-op,不触发重启
  const noop = await ctl.updateGrants({ disableBrowserTools: false }, { credential: '' });
  assert.equal(noop.disableBrowserTools, false);
  assert.equal(restarts.length, 0);

  // 收窄权限(false -> true):无需凭证即可生效并触发重启
  const on = await ctl.updateGrants({ disableBrowserTools: true }, { credential: '' });
  assert.equal(on.disableBrowserTools, true);
  assert.equal(ctl.getGrants().disableBrowserTools, true);
  assert.equal(restarts.length, 1);

  // 幂等再写 true:不重复重启
  await ctl.updateGrants({ disableBrowserTools: true }, { credential: '' });
  assert.equal(restarts.length, 1);

  // 放宽权限(true -> false):无凭证/错凭证必须 403 CU_GRANT_FORBIDDEN,不改盘不重启
  for (const badCred of ['', 'wrong-token']) {
    await assert.rejects(
      () => ctl.updateGrants({ disableBrowserTools: false }, { credential: badCred }),
      (e) => e.status === 403 && e.code === 'CU_GRANT_FORBIDDEN',
      '无凭证重新放开浏览器工具必须 403',
    );
  }
  assert.equal(ctl.getGrants().disableBrowserTools, true, '403 后磁盘状态不得被改写');
  assert.equal(restarts.length, 1, '403 不得触发重启');

  // 凭有效凭证放宽权限(true -> false):成功、持久化、触发重启
  const off = await ctl.updateGrants({ disableBrowserTools: false }, { credential: token });
  assert.equal(off.disableBrowserTools, false);
  assert.equal(ctl.getGrants().disableBrowserTools, false);
  assert.equal(restarts.length, 2);
});

await check('T08', 'chatCompatKey 与 cu-session 只读指纹随 disableBrowserTools 切换变化且强制重建旧常驻进程', () => {
  const baseKeyInput = {
    workingDir: '/tmp/r297-compat-ws',
    appendSystemPrompt: '',
    promptSuggestions: false,
    globalRead: false,
    dirs: [],
    maxBudgetUsd: null,
    acw: null,
    genui: true,
  };

  // 1) 未安装 cu-session 钩子时直接感知磁盘 grants.json 切换
  writeGrants({ ...emptyGrants(), disableBrowserTools: { granted: false, grantedAt: null } });
  assert.deepEqual(getComputerUseCompatFingerprint(), { disableBrowserTools: false });
  const kOff = chatCompatKey(baseKeyInput);
  assert.equal('cuDisableBrowserTools' in JSON.parse(kOff), false, '关闭时键中不出现 cuDisableBrowserTools');

  writeGrants({ ...emptyGrants(), disableBrowserTools: { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' } });
  assert.deepEqual(getComputerUseCompatFingerprint(), { disableBrowserTools: true });
  const kOn = chatCompatKey(baseKeyInput);
  assert.equal(JSON.parse(kOn).cuDisableBrowserTools, 1);
  assert.notEqual(kOn, kOff, '开启 disableBrowserTools 后 chatCompatKey 必须变化');

  // 含新鲜活后台任务时也必须返回 close(不得命中 defer),确保不复用旧工具名单常驻进程
  const now = Date.now();
  const freshTasks = new Map([['t1', { kind: 'shell', createdAt: now }]]);
  assert.equal(decideIdleSlotReuse({ slotCompatKey: kOff, reuseKey: kOn, wantKeepAlive: true, liveTasks: freshTasks, now }), 'close');
  assert.equal(decideIdleSlotReuse({ slotCompatKey: kOn, reuseKey: kOff, wantKeepAlive: true, liveTasks: freshTasks, now }), 'close');

  // 字段顺序:mjOff/mjNone/mcpWs 仍保持在尾部
  const kTail = withMcpWsEpoch(chatCompatKey({ ...baseKeyInput, mjOff: ['a'], mjNone: true }), 2);
  assert.deepEqual(Object.keys(JSON.parse(kTail)).slice(-3), ['mjOff', 'mjNone', 'mcpWs']);

  // 切回 false 后键与初始逐字相等
  writeGrants({ ...emptyGrants(), disableBrowserTools: { granted: false, grantedAt: null } });
  assert.equal(chatCompatKey(baseKeyInput), kOff, '切回 false 后键应恢复一致');

  // 2) 安装 cu-session 钩子后优先走 compatKey 钩子感知注入的 readGrants
  let mockedDisable = false;
  const fakeMgr = {
    setDriver() {},
    lockStatus() { return { held: true, lockedByOther: null }; },
    async ensureRuntime(sid) { return { sessionId: sid, socket: '/tmp/r297.sock' }; },
    getSocket() { return '/tmp/r297.sock'; },
    registerClient() { return { unregister: async () => {} }; },
    clientCount() { return 0; },
    getRuntime() { return null; },
    async stopAll() { return { ok: true, stopped: 0 }; },
  };
  const handle = installComputerUseSession({
    manager: fakeMgr,
    driver: { path: '/fake/cua-driver', source: 'override', invalidReason: null },
    readState: () => ({ enabled: true, thirdPartyLoad: true }),
    readGrants: () => ({
      ...emptyGrants(),
      disableBrowserTools: { granted: mockedDisable, grantedAt: mockedDisable ? '2026-12-23T00:00:00.000Z' : null },
    }),
    logger: () => {},
  });
  try {
    const kh0 = chatCompatKey(baseKeyInput);
    assert.deepEqual(getComputerUseCompatFingerprint(), { disableBrowserTools: false });
    assert.equal('cuDisableBrowserTools' in JSON.parse(kh0), false);
    mockedDisable = true;
    const kh1 = chatCompatKey(baseKeyInput);
    assert.deepEqual(getComputerUseCompatFingerprint(), { disableBrowserTools: true });
    assert.equal(JSON.parse(kh1).cuDisableBrowserTools, 1);
    assert.notEqual(kh1, kh0);
    mockedDisable = false;
    assert.equal(chatCompatKey(baseKeyInput), kh0);
  } finally {
    handle.uninstall();
  }
});

await check('T09', 'cu-access respond() 竞态防护:挂起确认卡期间开启禁用开关后批准绝不写入 browserProfile', async () => {
  const events = [];
  const logs = [];
  let writeCount = 0;
  let restartCount = 0;
  let grantsStore = {
    ...emptyGrants(),
    browserProfile: { granted: false, grantedAt: null },
    disableBrowserTools: { granted: false, grantedAt: null },
  };
  const svc = createCuAccessService({
    platform: 'darwin',
    broadcast: (ev) => events.push(ev),
    readState: () => ({ enabled: true }),
    readGrants: () => JSON.parse(JSON.stringify(grantsStore)),
    writeGrants: (next) => {
      writeCount += 1;
      grantsStore = normalizeGrants(next, 'darwin');
      return grantsStore;
    },
    listInstalledApps: async () => [{ id: 'com.apple.TextEdit', name: 'TextEdit' }],
    verifyToken: (tok) => (tok === 'tok-race' ? { sessionId: 'sess-race-1' } : null),
    grantTokenMatches: (t) => t === 'cred-ok',
    triggerRestart: async () => { restartCount += 1; return { restarted: true }; },
    restartAll: async () => { restartCount += 1; return { ok: true, restarted: 1 }; },
    log: (line) => logs.push(line),
  });

  // 1) 纯 browserProfile 申请挂起 → 用户开启 disableBrowserTools → 点击「以后都允许」
  const p1 = svc.handleRequest({ token: 'tok-race', body: { browserProfile: true, reason: '查网页' } });
  await new Promise((r) => setTimeout(r, 10));
  const ev1 = events.filter((e) => e.type === ACCESS_EVENT_REQUEST).at(-1);
  assert.ok(ev1, '禁用前应正常弹出确认卡');
  grantsStore.disableBrowserTools = { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' };
  await svc.respond(ev1.payload.id, 'always', { grantToken: 'cred-ok' });
  const r1 = await p1;
  assert.equal(writeCount, 0, '纯 browserProfile 被拦截时不得落盘写 grants.json');
  assert.equal(restartCount, 0, '无批准项时不得重启');
  assert.equal(grantsStore.browserProfile.granted, false, 'grants.browserProfile 不得被置为 true');
  assert.deepEqual(r1.granted, []);
  assert.equal(r1.denied.length, 1);
  assert.equal(r1.denied[0].kind, 'browserProfile');
  assert.equal(r1.denied[0].reason, 'disabled');
  assert.ok(r1.text.includes('内置浏览器工具已被禁用，无法授予已登录浏览器权限'), `返回文本应明确说明:${r1.text}`);
  assert.ok(logs.at(-1).includes('browserProfile:browser-profile'), `审计日志应记录被拒 browserProfile:${logs.at(-1)}`);

  // 2) 混合申请(TextEdit + browserProfile)挂起 → 用户开启 disableBrowserTools → 点击「只这个会话」
  grantsStore.disableBrowserTools = { granted: false, grantedAt: null };
  const p2 = svc.handleRequest({ token: 'tok-race', body: { apps: ['TextEdit'], browserProfile: true, reason: '写文档并开网页' } });
  await new Promise((r) => setTimeout(r, 10));
  const ev2 = events.filter((e) => e.type === ACCESS_EVENT_REQUEST).at(-1);
  assert.equal(ev2.payload.items.length, 2);
  grantsStore.disableBrowserTools = { granted: true, grantedAt: '2026-12-23T00:00:00.000Z' };
  await svc.respond(ev2.payload.id, 'session', { grantToken: 'cred-ok' });
  const r2 = await p2;
  assert.equal(restartCount, 1, 'TextEdit 获准应触发会话重启');
  assert.deepEqual(svc.getSessionGrantSummary('sess-race-1'), {
    apps: [{ id: 'com.apple.TextEdit', name: 'TextEdit' }],
    clipboard: false,
    browserProfile: false,
  });
  assert.deepEqual(r2.granted.map((g) => g.kind), ['app']);
  assert.ok(r2.denied.some((d) => d.kind === 'browserProfile' && d.reason === 'disabled'));
  assert.ok(r2.text.includes('内置浏览器工具已被禁用，无法授予已登录浏览器权限'));
  assert.ok(logs.at(-1).includes('browserProfile:browser-profile'), `混合申请审计日志应包含 browserProfile:${logs.at(-1)}`);
});

await check('T10', 'access-server list_granted 透传 disableBrowserTools 布尔值', async () => {
  let flag = true;
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      apps: [],
      allApps: false,
      clipboard: false,
      browserProfile: false,
      disableBrowserTools: flag,
      screenScope: false,
      foreground: { granted: false, expiresAt: null },
    }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const serverPath = join(HERE, '..', '..', 'server', 'computer-use', 'access-server.js');
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CCGUI_CU_ACCESS_URL: `http://127.0.0.1:${port}/api`, CCGUI_CU_ACCESS_TOKEN: 'tok-ok' },
  });
  let seq = 0;
  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = pending.get(msg.id);
      if (w) { pending.delete(msg.id); w(msg); }
    }
  });
  const rpc = (method, params) => new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    await rpc('initialize', { protocolVersion: '2024-11-05' });
    const rTrue = await rpc('tools/call', { name: 'list_granted', arguments: {} });
    assert.equal(rTrue.result.structuredContent.disableBrowserTools, true);
    assert.equal(JSON.parse(rTrue.result.content[0].text).disableBrowserTools, true);
    flag = false;
    const rFalse = await rpc('tools/call', { name: 'list_granted', arguments: {} });
    assert.equal(rFalse.result.structuredContent.disableBrowserTools, false);
    assert.equal(JSON.parse(rFalse.result.content[0].text).disableBrowserTools, false);
  } finally {
    child.kill();
    await new Promise((r) => srv.close(r));
  }
});

console.log(`\ncheck-r297-cu-disable-browser-tools: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
