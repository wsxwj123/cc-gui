// r229:取数层(server/services/native-catalog.js)+ resolveCatalogCli + killTreeByPid。
// 开发包 query 与 execFile 用桩替换(createNativeCatalog 的注入口),不起任何进程、不连网络;家目录与工作区在系统临时目录。
// 覆盖:进程选项(输入流从不产出、不连 MCP、挡钩子与取密钥命令、不写会话)、读完即关、缓存与指纹(不含 ~/.claude.json)、
// 同工作区共用与全局上限 / 排队、方案第 3 节表逐格、工具清单只放行目标、插件服务器不起进程、插件名白名单与 `--`。
// Run: node tests/unit/check-r229-native-catalog.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNativeCatalog, PROBE_SETTINGS, CatalogError, prepareNeutralDir, pickLiveQueries } from '../../server/services/native-catalog.js';
import { canonicalCwd } from '../../server/utils/safe-path.js';
import { killTreeByPid } from '../../server/utils/process-tree.js';
import { resolveCatalogCliFrom } from '../../server/utils/claude-resolver.js';

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`  ok  ${name}`); }
  catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e?.stack?.split('\n').slice(0, 8).join('\n       ') || e}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const put = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
// r313:兼容 0600 临时路径文件(版本未知/低版本回退)与内联对象(>=2.1.327 initialize)两种 settings 传参形态。
function readSettingsObj(o) {
  if (typeof o?.settings === 'string') {
    const st = fs.lstatSync(o.settings);
    assert.equal(st.isFile(), true, `settings 路径必须指向常规文件: ${o.settings}`);
    return JSON.parse(fs.readFileSync(o.settings, 'utf8'));
  }
  return o?.settings;
}

// ── 夹具:隔离家目录与工作区 ──
const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r229-unit-'));
const HOME = path.join(ROOT, 'home');
const NEUTRAL = path.join(ROOT, 'neutral');
fs.mkdirSync(NEUTRAL, { recursive: true });
put(path.join(HOME, '.claude', 'settings.json'), '{}');
put(path.join(HOME, '.claude.json'), '{"n":0}');
put(path.join(HOME, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'r229plug@r229mkt': [{ installPath: '/x' }] } }));
put(path.join(HOME, '.claude', 'skills', 'u-skill', 'SKILL.md'), '---\nname: u-skill\ndescription: s\n---\n');
put(path.join(HOME, '.claude', 'agents', 'u-agent.md'), '---\nname: u-agent\ndescription: R229 user agent\n---\n');
put(path.join(HOME, '.claude', 'agents', 'file-x.md'), '---\nname: fm-named\ndescription: differs\n---\n');
put(path.join(HOME, '.claude', 'agents', 'broken.md'), '---\nname: broken\n---\n');
const wsN = (n) => { const w = path.join(HOME, 'work', n); put(path.join(w, '.claude', 'agents', 'p-agent.md'), '---\nname: p-agent\ndescription: p\n---\n'); return w; };

const INIT = {
  commands: [
    { name: 'compact', description: 'Free up context', argumentHint: '', builtin: true },
    { name: 'u-skill', description: 'R229 user skill (user)', argumentHint: '' },
    { name: 'p-cmd', description: 'R229 project command (project)', argumentHint: '' },
    { name: 'r229plug:pl-cmd', description: '(r229plug) R229 plugin command', argumentHint: '' },
  ],
  agents: [
    { name: 'Explore', description: 'builtin' }, { name: 'u-agent', description: 'R229 user agent' },
    { name: 'fm-named', description: 'differs' }, { name: 'p-agent', description: 'p' }, { name: 'r229plug:pl-agent', description: 'pl' },
  ],
};

/** 开发包桩:每次 query() 记一条;behavior(rec) 决定握手、MCP 状态与退出。close() 视为进程退出(除非 ignoreClose)。 */
function makeSdk(behavior = () => ({})) {
  const calls = [];
  const dead = new Set();
  let nextPid = 41000;
  function query({ prompt, options }) {
    const rec = { prompt, options, closed: false, pid: nextPid += 1 };
    calls.push(rec);
    const b = behavior(rec) || {};
    rec.b = b;
    let endIter;
    const iterEnd = new Promise((r) => { endIter = r; });
    rec.exit = () => { dead.add(rec.pid); endIter({ exited: true }); };
    setImmediate(() => options.onProcessSpawned?.(rec.pid));
    if (b.exitAfterMs !== undefined) setTimeout(rec.exit, b.exitAfterMs);
    return {
      initializationResult: () => (b.init === 'hang' ? new Promise(() => {}) : b.init instanceof Promise ? b.init : Promise.resolve(b.init === undefined ? INIT : b.init)),
      mcpServerStatus: async () => (b.status ? b.status(rec) : []),
      supportedCommands: async () => b.sessionCommands || [],
      close: () => { rec.closed = true; if (!b.ignoreClose) { dead.add(rec.pid); endIter({ closed: true }); } },
      async* [Symbol.asyncIterator]() { const r = await iterEnd; if (r.exited) throw new Error('Claude Code process exited with code 1'); },
    };
  }
  return { query, calls, dead };
}

// defaultNeutral:不替换中立目录,用取数层自己的(<家目录>/.claude-gui/native-catalog)
function mk({ sdk = makeSdk(), exec = null, defaultNeutral = false, ...over } = {}) {
  const killed = [];
  const cat = createNativeCatalog({
    query: sdk.query,
    execFile: exec?.execFile,
    resolveCli: () => '/fake/claude',
    resolveWorkspace: async (p) => ({ ok: true, real: path.resolve(p), lexical: path.resolve(p) }) /* r243:门禁返回对象 */,
    env: () => ({ PATH: '/usr/bin', MARK: 'clean-env' }),
    home: () => HOME,
    isTrusted: async () => true, // r249a:夹具工作区按已信任处理(测的是信任之后的清单行为;本单测没改 HOME,真实判定会读真实家目录)
    mcpjsonLaunch: async () => ({ off: [], noMcp: false }), // r249b:工作区 .mcp.json 拦截名单为空(真实判定会起信任探测)
    ...(defaultNeutral ? {} : { neutralDir: () => NEUTRAL }),
    platform: 'darwin',
    killTree: (pid) => { killed.push(pid); sdk.dead.add(pid); exec?.onKill?.(pid); return true; },
    alive: (pid) => !sdk.dead.has(pid),
    closeGraceMs: 50,
    ...over,
  });
  return { cat, sdk, killed };
}

// ── 清单进程 ──
await check('C1 清单进程选项:输入流不产出、不连 MCP、挡钩子与取密钥命令、不写会话、三层设置、读完即关', async () => {
  const { cat, sdk } = mk();
  const ws = wsN('c1');
  const r = await cat.readCommands({ cwd: ws });
  assert.equal(sdk.calls.length, 1);
  const o = sdk.calls[0].options;
  assert.deepEqual(o.mcpServers, {});
  assert.equal(o.strictMcpConfig, true);
  assert.equal(o.persistSession, false);
  assert.deepEqual(o.settingSources, ['user', 'project', 'local']);
  const c1Settings = readSettingsObj(o);
  assert.deepEqual(c1Settings, { disableAllHooks: true, apiKeyHelper: '', awsAuthRefresh: '', awsCredentialExport: '', otelHeadersHelper: '', cleanupPeriodDays: 30 });
  assert.deepEqual({ ...PROBE_SETTINGS, cleanupPeriodDays: 30 }, c1Settings);
  assert.equal(o.pathToClaudeCodeExecutable, '/fake/claude');
  assert.equal(o.cwd, ws);
  assert.equal(o.env.MARK, 'clean-env');
  assert.equal('permissionMode' in o, false);
  assert.equal(sdk.calls[0].closed, true, '读完即关');
  assert.equal(r.native.origin, 'probe');
  assert.equal(r.native.error, null);
});
await check('C1s 会话记录保留天数:三类读清单的进程都在命令行层带 cleanupPeriodDays,按个人设置取值且永远是 1–36500 的整数;PROBE_SETTINGS 原有各键不变', async () => {
  assert.deepEqual({ ...PROBE_SETTINGS }, { disableAllHooks: true, apiKeyHelper: '', awsAuthRefresh: '', awsCredentialExport: '', otelHeadersHelper: '' });
  const denied = async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };
  const cases = [
    ['文件不存在', null, 30],
    ['没写这个键', '{"env":{"A":"1"}}', 30],
    ['合法整数', '{"cleanupPeriodDays":7}', 7],
    ['下限 1', '{"cleanupPeriodDays":1}', 1],
    ['上限 36500', '{"cleanupPeriodDays":36500}', 36500],
    ['0', '{"cleanupPeriodDays":0}', 36500],
    ['负数', '{"cleanupPeriodDays":-3}', 36500],
    ['小数', '{"cleanupPeriodDays":1.5}', 36500],
    ['字符串', '{"cleanupPeriodDays":"30"}', 36500],
    ['null', '{"cleanupPeriodDays":null}', 36500],
    ['大于 36500', '{"cleanupPeriodDays":99999}', 36500],
    ['JSON 坏掉', '{"cleanupPeriodDays":7', 36500],
    ['顶层是数组', '[{"cleanupPeriodDays":7}]', 36500],
    ['读不出', '{"cleanupPeriodDays":7}', 36500, denied],
  ];
  for (const [i, [label, text, want, readFile]] of cases.entries()) {
    const home = path.join(ROOT, `home-cleanup-${i}`);
    const ws = path.join(home, 'work', 'w');
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
    put(path.join(ws, '.claude', 'settings.json'), '{"cleanupPeriodDays":1}');
    if (text !== null) put(path.join(home, '.claude', 'settings.json'), text);
    const sdk = makeSdk(() => ({ status: () => [{ name: 'srv', status: 'connected', tools: [] }] }));
    const { cat } = mk({ sdk, home: () => home, ...(readFile ? { readFile } : {}) });
    await cat.readCommands({ cwd: ws });
    await cat.readCommands({});
    await cat.readMcpTools({ cwd: ws, name: 'srv' });
    assert.equal(sdk.calls.length, 3, label);
    const [withWs, neutral, tools] = sdk.calls.map((c) => c.options);
    assert.deepEqual([withWs.cwd, neutral.cwd, tools.cwd], [ws, NEUTRAL, ws], label);
    assert.deepEqual(readSettingsObj(withWs), { ...PROBE_SETTINGS, cleanupPeriodDays: want }, label);
    assert.deepEqual(readSettingsObj(neutral), { ...PROBE_SETTINGS, cleanupPeriodDays: want }, label);
    assert.deepEqual(readSettingsObj(tools), { ...PROBE_SETTINGS, allowedMcpServers: [{ serverName: 'srv' }], cleanupPeriodDays: want }, label);
    for (const o of [withWs, neutral, tools]) {
      const v = readSettingsObj(o).cleanupPeriodDays;
      assert.ok(Number.isInteger(v) && v >= 1 && v <= 36500, `${label}:${v}`);
    }
  }
  // 每次起进程时现读:改个人设置后刷新,新进程带新值
  const home = path.join(ROOT, 'home-cleanup-reread');
  const ws = path.join(home, 'work', 'w');
  fs.mkdirSync(ws, { recursive: true });
  put(path.join(home, '.claude', 'settings.json'), '{"cleanupPeriodDays":7}');
  const { cat, sdk } = mk({ home: () => home });
  await cat.readCommands({ cwd: ws });
  put(path.join(home, '.claude', 'settings.json'), '{"cleanupPeriodDays":9}');
  await cat.readCommands({ cwd: ws, refresh: true });
  assert.deepEqual(sdk.calls.map((c) => readSettingsObj(c.options).cleanupPeriodDays), [7, 9]);
});
await check('C1d r313 settings 投递分流:ver=null 优先 0600 临时路径文件;ver>=2.1.327 走 initialize;写盘失败兜底 argv', async () => {
  const wsNull = wsN('c1d-null');
  const { cat: catNull, sdk: sdkNull } = mk({ getCliVersion: async () => null });
  await catNull.readCommands({ cwd: wsNull });
  const optNull = sdkNull.calls[0].options;
  assert.equal(typeof optNull.settings, 'string', 'ver=null 应优先走 0600 临时路径文件');
  assert.equal(optNull.settingsDelivery, undefined);
  if (process.platform !== 'win32') {
    assert.equal(fs.lstatSync(optNull.settings).mode & 0o777, 0o600, '临时设置文件权限应为 0600');
  }
  assert.deepEqual(readSettingsObj(optNull), { ...PROBE_SETTINGS, cleanupPeriodDays: 30 });

  const wsNew = wsN('c1d-new');
  const sdkNew = makeSdk(() => ({ init: { ...INIT, settings_applied: true } }));
  const { cat: catNew } = mk({ sdk: sdkNew, getCliVersion: async () => [2, 1, 358] });
  await catNew.readCommands({ cwd: wsNew });
  const optNew = sdkNew.calls[0].options;
  assert.equal(optNew.settingsDelivery, 'initialize');
  assert.equal(typeof optNew.settings, 'object');
  assert.deepEqual(optNew.settings, { ...PROBE_SETTINGS, cleanupPeriodDays: 30 });

  const wsFallback = wsN('c1d-fb');
  const { cat: catFb, sdk: sdkFb } = mk({
    getCliVersion: async () => null,
    neutralDir: () => { throw new Error('unwritable'); },
  });
  await catFb.readCommands({ cwd: wsFallback });
  const optFb = sdkFb.calls[0].options;
  assert.equal(optFb.settingsDelivery, 'argv');
  assert.equal(typeof optFb.settings, 'object');
});
await check('C1b 输入流一条消息都不推(关闭前 next() 一直挂着,关闭后结束且不带值)', async () => {
  const sdk = makeSdk(() => ({ init: 'hang' }));
  const { cat } = mk({ sdk, catalogTimeoutMs: 400 });
  const p = cat.readCommands({ cwd: wsN('c1b') });
  await sleep(30);
  const it = sdk.calls[0].prompt;
  const before = await Promise.race([it.next(), sleep(80).then(() => 'pending')]);
  assert.equal(before, 'pending');
  await p;
  const after = await Promise.race([it.next(), sleep(80).then(() => 'pending')]);
  assert.deepEqual(after, { value: undefined, done: true });
});
await check('C1c 没有可用工作区:中立目录在 <家目录>/.claude-gui 下、权限 0700,清单进程只读个人这一层设置', async () => {
  const home = path.join(ROOT, 'home-neutral-ok');
  fs.mkdirSync(home, { recursive: true });
  const want = path.join(home, '.claude-gui', 'native-catalog');
  const { cat, sdk } = mk({ home: () => home, defaultNeutral: true });
  const a = await cat.readCommands({});
  assert.equal(sdk.calls.length, 1);
  assert.equal(sdk.calls[0].options.cwd, want);
  assert.deepEqual(sdk.calls[0].options.settingSources, ['user']);
  assert.equal(a.native.error, null);
  const st = fs.lstatSync(want);
  assert.equal(st.isDirectory() && !st.isSymbolicLink(), true);
  assert.equal(st.mode & 0o777, 0o700);
  // cwd 不可用(相对路径)同样按中立目录、只读个人一层;子代理也一样
  const b = await cat.readCommands({ cwd: 'rel/x', refresh: true });
  assert.equal(sdk.calls[1].options.cwd, want);
  assert.deepEqual(sdk.calls[1].options.settingSources, ['user']);
  assert.equal(b.native.error.code, 'INVALID_INPUT');
  await cat.readAgents({ refresh: true });
  assert.deepEqual(sdk.calls[2].options.settingSources, ['user']);
  // 有工作区时仍读三层
  await cat.readCommands({ cwd: wsN('c1c') });
  assert.deepEqual(sdk.calls[3].options.settingSources, ['user', 'project', 'local']);
});
await check('C1d 中立目录不合格(是链接、是文件、属主不是当前用户)→ CLI_UNAVAILABLE 兜底,不起进程、不换目录;已有目录权限过宽收回 0700', async () => {
  const mkHome = (n) => { const h = path.join(ROOT, `home-neutral-${n}`); fs.mkdirSync(path.join(h, '.claude-gui'), { recursive: true }); return h; };
  const leaf = (h) => path.join(h, '.claude-gui', 'native-catalog');
  const codeOf = (fn) => { try { fn(); return 'ok'; } catch (e) { return e.code; } };
  // 链接(指向一个真目录)
  const hLink = mkHome('link');
  const elsewhere = path.join(ROOT, 'elsewhere-dir');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.symlinkSync(elsewhere, leaf(hLink));
  assert.equal(codeOf(() => prepareNeutralDir(hLink, { platform: 'darwin' })), 'CLI_UNAVAILABLE');
  const { cat, sdk } = mk({ home: () => hLink, defaultNeutral: true });
  const r = await cat.readCommands({});
  assert.equal(sdk.calls.length, 0, '不起进程');
  assert.equal(r.commands, null);
  assert.equal(r.native.error.code, 'CLI_UNAVAILABLE');
  const ag = await cat.readAgents({});
  assert.equal(sdk.calls.length, 0);
  assert.equal(ag.native.error.code, 'CLI_UNAVAILABLE');
  // 普通文件
  const hFile = mkHome('file');
  fs.writeFileSync(leaf(hFile), 'x');
  assert.equal(codeOf(() => prepareNeutralDir(hFile, { platform: 'darwin' })), 'CLI_UNAVAILABLE');
  // 属主不是当前用户;Windows 跳过属主校验
  const hOwner = mkHome('owner');
  const uid = process.getuid();
  assert.equal(codeOf(() => prepareNeutralDir(hOwner, { platform: 'darwin', getuid: () => uid + 1 })), 'CLI_UNAVAILABLE');
  assert.equal(codeOf(() => prepareNeutralDir(hOwner, { platform: 'darwin', getuid: () => null })), 'CLI_UNAVAILABLE');
  assert.equal(prepareNeutralDir(hOwner, { platform: 'win32', getuid: () => uid + 1 }), leaf(hOwner));
  // 已存在、权限 0755 → 收回 0700
  const hWide = mkHome('wide');
  fs.mkdirSync(leaf(hWide), { mode: 0o755 });
  fs.chmodSync(leaf(hWide), 0o755);
  assert.equal(prepareNeutralDir(hWide, { platform: 'darwin' }), leaf(hWide));
  assert.equal(fs.statSync(leaf(hWide)).mode & 0o777, 0o700);
});
await check('C2 命令列表:来源齐全;不带 sessionId 没有 MCP;带活会话的 sessionId 才有,查找带会话号与工作区', async () => {
  const lookups = [];
  const { cat } = mk();
  const session = { supportedCommands: async () => [{ name: 'r229.dot:dot_prompt (MCP)', description: 'p', argumentHint: '' }, { name: 'u-skill', description: 'x (user)' }] };
  // r230:查找改为 list(同工作区可借用的进程,会话号匹配的在前);每次都多给一个别的会话,验证读命令清单不借它
  const other = { supportedCommands: async () => [{ name: 'other:o (MCP)', description: 'o', argumentHint: '' }] };
  cat.setLiveQueryLookup({ list: (a) => { lookups.push(a); return [...(a.sessionId === 'sid-live' ? [{ sessionId: 'sid-live', query: session }] : []), { sessionId: 'sid-other', query: other }]; } });
  const ws = wsN('c2');
  const a = await cat.readCommands({ cwd: ws });
  const src = new Set(a.commands.map((c) => c.source));
  for (const s of ['builtin', 'user', 'project', 'plugin']) assert.ok(src.has(s), s);
  assert.equal(src.has('mcp'), false);
  const b = await cat.readCommands({ cwd: ws, sessionId: 'sid-live' });
  assert.deepEqual(b.commands.filter((c) => c.source === 'mcp').map((c) => c.name), ['/mcp__r229_dot__dot_prompt']);
  assert.equal(b.commands.filter((c) => c.name === '/u-skill').length, 1);
  const c = await cat.readCommands({ cwd: ws, sessionId: 'sid-gone' });
  assert.equal(c.commands.some((x) => x.source === 'mcp'), false);
  assert.ok(lookups.length === 2 && lookups.every((l) => l.cwd === ws && typeof l.sessionId === 'string'), '命令列表按会话号 + 工作区找,不按工作区找别的会话');
});
await check('C2w 借用会话进程核对工作区(pickLiveQueries):同会话号同工作区借;不同工作区读命令清单不借、读工具清单落到同工作区的其他活会话或自起进程;没有工作区不借', async () => {
  const wsA = wsN('lk-a');
  const wsB = wsN('lk-b');
  const connected = (name, extra = {}) => ({ name, status: 'connected', tools: [{ name: 'ping', annotations: {} }], ...extra });
  const live = (tag, prompt) => ({
    tag, supportedCommands: async () => [{ name: `${prompt} (MCP)`, description: tag }],
    mcpServerStatus: async () => [connected('srv', { scope: tag })],
  });
  const qA = live('A', 'srvA:pa');
  const qB = live('B', 'srvB:pb');
  const slotA = { sessionId: 'sid-a', cwd: wsA, query: qA };
  const slotB = { sessionId: 'sid-b', cwd: wsB, query: qB };
  const deps = { usable: (s) => !!s.query && s.dead !== true, canonical: canonicalCwd };
  // 纯函数(r230 起 pickLiveQueries 返回同工作区可借用的进程,会话号匹配的在前;读命令清单不借别的会话由取数层判断,见下)
  const ids = (arr) => arr.map((s) => s.sessionId);
  assert.deepEqual(ids(pickLiveQueries([slotA, slotB], { sessionId: 'sid-a', cwd: wsA }, deps)), ['sid-a']);
  assert.deepEqual(ids(pickLiveQueries([slotA, slotB], { sessionId: 'sid-b', cwd: wsA }, deps)), ['sid-a'], '会话号属于别的工作区 → 不取它,只有同工作区的');
  assert.deepEqual(ids(pickLiveQueries([slotB], { sessionId: 'sid-b', cwd: wsA }, deps)), [], '同工作区没有活会话 → 不借');
  for (const cwd of [null, undefined, '']) assert.deepEqual(pickLiveQueries([slotA], { sessionId: 'sid-a', cwd }, deps), [], `没有工作区:${cwd}`);
  assert.deepEqual(pickLiveQueries([{ ...slotA, dead: true }], { sessionId: 'sid-a', cwd: wsA }, deps), [], '不可用的进程不借');
  assert.deepEqual(pickLiveQueries([{ ...slotA, cwd: '' }], { sessionId: 'sid-a', cwd: wsA }, deps), [], '进程没有工作区 → 不借');
  const alias = path.join(ROOT, 'lk-alias');
  fs.symlinkSync(wsA, alias);
  assert.deepEqual(ids(pickLiveQueries([slotA], { sessionId: 'sid-a', cwd: `${alias}/` }, deps)), ['sid-a'], '规范化后相同(链接别名、尾斜杠)');
  assert.deepEqual(ids(pickLiveQueries(new Map([[1, slotB], [2, slotA]]).values(), { sessionId: 'sid-x', cwd: wsA }, deps)), ['sid-a'], '迭代器输入');
  // 经取数层:读命令清单
  const sdk = makeSdk(() => ({ status: () => [connected('srv', { scope: 'probe' })] }));
  const { cat } = mk({ sdk });
  let slots = [slotA, slotB];
  cat.setLiveQueryLookup({ list: (args) => pickLiveQueries(slots, args, deps) });
  const mcpOf = (r) => r.commands.filter((x) => x.source === 'mcp').map((x) => x.name);
  assert.deepEqual(mcpOf(await cat.readCommands({ cwd: wsA, sessionId: 'sid-a' })), ['/mcp__srvA__pa']);
  assert.deepEqual(mcpOf(await cat.readCommands({ cwd: wsA, sessionId: 'sid-b' })), [], '会话号属于别的工作区 → 不显示它的 MCP 提示命令');
  assert.deepEqual(mcpOf(await cat.readCommands({ sessionId: 'sid-a' })), [], '没有工作区 → 不借');
  assert.deepEqual(mcpOf(await cat.readCommands({ cwd: 'rel/x', sessionId: 'sid-a' })), [], '工作区不可用 → 不借');
  // 经取数层:读工具清单
  const t1 = await cat.readMcpTools({ cwd: wsA, sessionId: 'sid-b', name: 'srv' });
  assert.deepEqual([t1.native.origin, t1.scope], ['session', 'A'], '会话号对不上 → 同工作区的其他活会话');
  const t2 = await cat.readMcpTools({ cwd: wsB, sessionId: 'sid-b', name: 'srv' });
  assert.deepEqual([t2.native.origin, t2.scope], ['session', 'B']);
  slots = [slotB];
  const before = sdk.calls.length;
  const wsC = wsN('lk-c');
  const t3 = await cat.readMcpTools({ cwd: wsC, sessionId: 'sid-b', name: 'srv' });
  assert.deepEqual([t3.native.origin, t3.scope, sdk.calls.length - before, sdk.calls.at(-1).options.cwd], ['probe', 'probe', 1, wsC], '同工作区没有活会话 → 自起进程');
});
await check('C3 缓存与指纹:配置不变 → cache;改 ~/.claude.json 不算变化;新建技能文件 → 重读', async () => {
  const { cat, sdk } = mk();
  const ws = wsN('c3');
  await cat.readCommands({ cwd: ws });
  const t0 = Date.now();
  const r2 = await cat.readCommands({ cwd: ws });
  assert.equal(r2.native.origin, 'cache');
  assert.ok(Date.now() - t0 < 1000);
  put(path.join(HOME, '.claude.json'), '{"n":1}');
  assert.equal((await cat.readCommands({ cwd: ws })).native.origin, 'cache');
  assert.equal(sdk.calls.length, 1);
  put(path.join(HOME, '.claude', 'skills', 'u-new', 'SKILL.md'), '---\nname: u-new\n---\n');
  const r4 = await cat.readCommands({ cwd: ws });
  assert.equal(r4.native.origin, 'probe');
  assert.equal(sdk.calls.length, 2);
  assert.equal((await cat.readAgents({ cwd: ws })).native.origin, 'cache', '命令与代理共用一次清单读取');
  await cat.readCommands({ cwd: ws, refresh: true });
  assert.equal(sdk.calls.length, 3, 'refresh 强制重读');
});
await check('C4 同一工作区并发请求共用一个清单进程', async () => {
  const { cat, sdk } = mk();
  const ws = wsN('c4');
  await Promise.all([cat.readCommands({ cwd: ws }), cat.readAgents({ cwd: ws }), cat.readCommands({ cwd: ws })]);
  assert.equal(sdk.calls.length, 1);
});
await check('C5 全局最多 3 个清单进程,其余排队;排队超过上限 → BUSY 兜底', async () => {
  const gates = [];
  const sdk = makeSdk(() => { let open; const init = new Promise((r) => { open = () => r(INIT); }); gates.push(open); return { init }; });
  const { cat } = mk({ sdk, queueMax: 1 });
  const ps = ['c5a', 'c5b', 'c5c', 'c5d', 'c5e'].map((n) => cat.readCommands({ cwd: wsN(n) }));
  // r271 (R230-9): 高负载下异步 checkCwd + fingerprint 到达限流器的耗时不定，用短轮询等待 3 个在跑 + 1 个已被 BUSY 拒收，避免固定 150ms 竞态
  const PENDING = Symbol('pending');
  let done = [];
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    done = (await Promise.all(ps.map((p) => Promise.race([p, sleep(0).then(() => PENDING)])))).filter((x) => x !== PENDING);
    if (sdk.calls.length === 3 && done.length === 1) break;
    await sleep(20);
  }
  assert.equal(sdk.calls.length, 3, '同时最多 3 个');
  assert.equal(done.length, 1, '恰有一个被拒');
  const busy = done[0];
  assert.equal(busy.commands, null);
  assert.equal(busy.native.error.code, 'BUSY');
  gates[0]();
  const d2 = Date.now() + 3000;
  while (Date.now() < d2 && sdk.calls.length < 4) await sleep(20);
  assert.equal(sdk.calls.length, 4, '有空位后排队的那个开始');
  gates.forEach((g) => g());
  await Promise.all(ps);
});
await check('C6 第 2 行:命令行缺失 → commands:null + CLI_UNAVAILABLE;子代理只列个人目录文件、loaded:null', async () => {
  const { cat, sdk } = mk({ resolveCli: () => null });
  const ws = wsN('c6');
  const c = await cat.readCommands({ cwd: ws });
  assert.deepEqual([c.commands, c.native.error.code], [null, 'CLI_UNAVAILABLE']);
  const a = await cat.readAgents({ cwd: ws });
  assert.equal(a.native.error.code, 'CLI_UNAVAILABLE');
  assert.ok(a.agents.length >= 2 && a.agents.every((x) => x.source === 'user' && x.loaded === null && x.editable === true));
  assert.equal(sdk.calls.length, 0);
});
await check('C7 第 2 行:握手前进程退出 → CLI_UNAVAILABLE', async () => {
  const { cat } = mk({ sdk: makeSdk(() => ({ init: 'hang', exitAfterMs: 10 })) });
  const c = await cat.readCommands({ cwd: wsN('c7') });
  assert.equal(c.native.error.code, 'CLI_UNAVAILABLE');
});
await check('C8 第 3 行:握手结果缺 commands / agents → CLI_TOO_OLD', async () => {
  const { cat } = mk({ sdk: makeSdk(() => ({ init: { models: [] } })) });
  const ws = wsN('c8');
  assert.equal((await cat.readCommands({ cwd: ws })).native.error.code, 'CLI_TOO_OLD');
  assert.equal((await cat.readAgents({ cwd: ws })).native.error.code, 'CLI_TOO_OLD');
});
await check('C9 第 4 行:握手不回应 → 到总时限 CLI_TIMEOUT,关闭,宽限后仍在则杀进程树', async () => {
  const sdk = makeSdk(() => ({ init: 'hang', ignoreClose: true }));
  const { cat, killed } = mk({ sdk, catalogTimeoutMs: 150 });
  const t0 = Date.now();
  const c = await cat.readCommands({ cwd: wsN('c9') });
  assert.equal(c.native.error.code, 'CLI_TIMEOUT');
  assert.ok(Date.now() - t0 >= 140);
  assert.equal(sdk.calls[0].closed, true);
  await sleep(450);
  assert.deepEqual(killed, [sdk.calls[0].pid]);
  assert.equal(cat.ownProbePids().has(sdk.calls[0].pid), false, '确认退出后移出自有进程表');
});
await check('C10 第 7 行:读到过之后出错 → 旧值 + stale + error;第 8 行:配置变了、3 秒内没读完 → 旧值 + stale、error 为 null', async () => {
  let mode = 'ok';
  const sdk = makeSdk(() => (mode === 'ok' ? {} : mode === 'exit' ? { init: 'hang', exitAfterMs: 5 } : { init: new Promise((r) => setTimeout(() => r(INIT), 250)) }));
  const { cat } = mk({ sdk, staleWaitMs: 80 });
  const ws = wsN('c10');
  await cat.readCommands({ cwd: ws });
  mode = 'exit';
  const r7 = await cat.readCommands({ cwd: ws, refresh: true });
  assert.ok(Array.isArray(r7.commands) && r7.commands.length > 0);
  assert.deepEqual([r7.native.stale, r7.native.error.code, r7.native.origin], [true, 'CLI_UNAVAILABLE', 'cache']);
  mode = 'slow';
  put(path.join(ws, '.claude', 'commands', 'p-new.md'), '---\ndescription: n\n---\n');
  const r8 = await cat.readCommands({ cwd: ws });
  assert.deepEqual([r8.native.stale, r8.native.error], [true, null]);
  await sleep(300);
  const r9 = await cat.readCommands({ cwd: ws });
  assert.deepEqual([r9.native.stale, r9.native.origin], [false, 'cache'], '后台读完已写缓存');
});
await check('C11 第 1 行:cwd 相对路径 / 不存在 / 是文件 → 按中立目录读,INVALID_INPUT', async () => {
  const { cat, sdk } = mk();
  const file = path.join(ROOT, 'a-file');
  put(file, 'x');
  for (const bad of ['rel/path', path.join(ROOT, 'nope'), file]) {
    const r = await cat.readCommands({ cwd: bad, refresh: true });
    assert.equal(r.native.error.code, 'INVALID_INPUT', bad);
    assert.ok(Array.isArray(r.commands));
    assert.equal(sdk.calls.at(-1).options.cwd, NEUTRAL);
  }
  const a = await cat.readAgents({ cwd: 'rel' });
  assert.equal(a.native.error.code, 'INVALID_INPUT');
});
await check('C12 子代理:四类来源、frontmatter 名字、只有个人可编辑、未加载的个人文件 loaded:false', async () => {
  const { cat } = mk();
  const r = await cat.readAgents({ cwd: wsN('c12') });
  const by = Object.fromEntries(r.agents.map((a) => [`${a.source}:${a.name}`, a]));
  for (const k of ['other:Explore', 'user:u-agent', 'user:fm-named', 'project:p-agent', 'plugin:r229plug:pl-agent', 'user:broken']) assert.ok(by[k], k);
  assert.equal(by['user:broken'].loaded, false);
  assert.equal(r.agents.some((a) => a.name === 'file-x'), false);
  for (const a of r.agents) assert.equal(a.editable, a.source === 'user');
});

// ── MCP 工具清单 ──
const connected = (name, extra = {}) => ({ name, status: 'connected', scope: 'user', tools: [{ name: 'ping', annotations: { readOnly: true } }, { name: 'wipe', annotations: { destructive: true } }, { name: 'echo', annotations: {} }], ...extra });
await check('T1 工具清单进程:不设空 MCP 与 strictMcpConfig,只放行目标服务器,挡钩子;connected → 工具与标记;取完即关', async () => {
  const sdk = makeSdk(() => ({ status: () => [connected('srv')] }));
  const { cat } = mk({ sdk });
  const r = await cat.readMcpTools({ cwd: wsN('t1'), name: 'srv' });
  const o = sdk.calls[0].options;
  assert.equal('mcpServers' in o, false);
  assert.equal('strictMcpConfig' in o, false);
  const t1Settings = readSettingsObj(o);
  assert.deepEqual(t1Settings.allowedMcpServers, [{ serverName: 'srv' }]);
  assert.equal(t1Settings.disableAllHooks, true);
  assert.equal(t1Settings.apiKeyHelper, '');
  assert.equal(o.persistSession, false);
  assert.deepEqual([r.status, r.scope, r.native.origin], ['connected', 'user', 'probe']);
  assert.deepEqual(r.tools, [{ name: 'ping', readOnly: true }, { name: 'wipe', destructive: true }, { name: 'echo' }]);
  assert.equal(sdk.calls[0].closed, true);
});
await check('T1b r249b 工具清单进程带工作区 .mcp.json 拦截名单;名单读不全 → 不起进程、409 MCP_NOT_APPROVED,不写缓存', async () => {
  const sdk = makeSdk(() => ({ status: () => [connected('srv')] }));
  const seen = [];
  const { cat } = mk({ sdk, mcpjsonLaunch: async (ws) => { seen.push(ws); return { off: ['b', 'my.srv x'], noMcp: false }; } });
  const ws = wsN('t1b');
  await cat.readMcpTools({ cwd: ws, name: 'srv' });
  assert.deepEqual(seen, [ws], '按工具清单进程的工作目录取名单');
  const t1bSettings = readSettingsObj(sdk.calls[0].options);
  assert.deepEqual(t1bSettings.disabledMcpjsonServers, ['b', 'my.srv x']);
  assert.deepEqual(t1bSettings.allowedMcpServers, [{ serverName: 'srv' }]);
  const sdk2 = makeSdk(() => ({ status: () => [connected('srv')] }));
  const { cat: cat2 } = mk({ sdk: sdk2, mcpjsonLaunch: async () => ({ off: [], noMcp: true }) });
  const ws2 = wsN('t1b-none');
  for (const refresh of [false, true]) {
    await assert.rejects(cat2.readMcpTools({ cwd: ws2, name: 'srv', refresh }), (e) => e instanceof CatalogError && e.code === 'MCP_NOT_APPROVED' && e.status === 409);
  }
  assert.equal(sdk2.calls.length, 0, '名单读不全时不起工具清单进程');
});
await check('T2 30 秒缓存:再查 origin=cache 不起进程;refresh 重新起进程', async () => {
  const sdk = makeSdk(() => ({ status: () => [connected('srv')] }));
  const { cat } = mk({ sdk });
  const ws = wsN('t2');
  await cat.readMcpTools({ cwd: ws, name: 'srv' });
  assert.equal((await cat.readMcpTools({ cwd: ws, name: 'srv' })).native.origin, 'cache');
  assert.equal(sdk.calls.length, 1);
  assert.equal((await cat.readMcpTools({ cwd: ws, name: 'srv', refresh: true })).native.origin, 'probe');
  assert.equal(sdk.calls.length, 2);
});
await check('T3 借活会话:origin=session、不起进程;会话途中被关 → 改起进程一次', async () => {
  const sdk = makeSdk(() => ({ status: () => [connected('srv')] }));
  const { cat } = mk({ sdk });
  const ws = wsN('t3');
  const live = { mcpServerStatus: async () => [connected('srv', { scope: 'project' })] };
  cat.setLiveQueryLookup({ list: ({ cwd }) => (cwd === ws ? [{ query: live }] : []) });
  const r = await cat.readMcpTools({ cwd: ws, name: 'srv' });
  assert.deepEqual([r.native.origin, r.scope, sdk.calls.length], ['session', 'project', 0]);
  const gone = { mcpServerStatus: async () => { throw new Error('Query closed before response received'); } };
  cat.setLiveQueryLookup({ list: () => [{ query: gone }] });
  const r2 = await cat.readMcpTools({ cwd: wsN('t3b'), name: 'srv' });
  assert.deepEqual([r2.native.origin, r2.status, sdk.calls.length], ['probe', 'connected', 1]);
  cat.setLiveQueryLookup({ list: () => [{ query: live }] });
  const r3 = await cat.readMcpTools({ cwd: wsN('t3c'), name: 'srv', refresh: true });
  assert.deepEqual([r3.native.origin, sdk.calls.length], ['probe', 2], '非插件服务器 refresh 不借会话,起新进程读当时的配置');
});
await check('T4 插件带的服务器:没有活会话 → needs-session 不起进程;有 → 借会话(refresh 也借)', async () => {
  const sdk = makeSdk(() => ({ status: () => [] }));
  const { cat } = mk({ sdk });
  const ws = wsN('t4');
  const name = 'plugin:r229plug:plug-stdio';
  const r = await cat.readMcpTools({ cwd: ws, name });
  assert.deepEqual([r.status, r.tools, sdk.calls.length], ['needs-session', null, 0]);
  cat.setLiveQueryLookup({ list: () => [{ query: { mcpServerStatus: async () => [connected(name, { scope: 'dynamic' })] } }] });
  const r2 = await cat.readMcpTools({ cwd: ws, name, refresh: true });
  assert.deepEqual([r2.status, r2.native.origin, sdk.calls.length], ['connected', 'session', 0]);
});
await check('T5 第 9 行:服务器不在结果里 → MCP_NOT_FOUND(404)', async () => {
  const { cat } = mk({ sdk: makeSdk(() => ({ status: () => [connected('other')] })), notFoundGraceMs: 50 });
  const e = await cat.readMcpTools({ cwd: wsN('t5'), name: 'srv' }).catch((x) => x);
  assert.ok(e instanceof CatalogError);
  assert.deepEqual([e.code, e.status], ['MCP_NOT_FOUND', 404]);
});
await check('T6 failed / needs-auth:tools=null、error 为原文;原文为空时 failed 仍给非空 error', async () => {
  const sdk = makeSdk((rec) => {
    const s = readSettingsObj(rec.options);
    const isDead = s.allowedMcpServers[0].serverName === 'dead';
    return { status: () => [{ name: isDead ? 'dead' : 'na', status: isDead ? 'failed' : 'needs-auth', error: isDead ? `ENOENT: posix_spawn '/nonexistent'${String.fromCharCode(0x202e)}` : '' }] };
  });
  const { cat } = mk({ sdk });
  const ws = wsN('t6');
  const r = await cat.readMcpTools({ cwd: ws, name: 'dead' });
  assert.deepEqual([r.status, r.tools, r.error], ['failed', null, "ENOENT: posix_spawn '/nonexistent'"]);
  const r2 = await cat.readMcpTools({ cwd: ws, name: 'na' });
  assert.deepEqual([r2.status, r2.tools, 'error' in r2], ['needs-auth', null, false]);
  const sdk3 = makeSdk(() => ({ status: () => [{ name: 'x', status: 'failed' }] }));
  const r3 = await mk({ sdk: sdk3 }).cat.readMcpTools({ cwd: ws, name: 'x' });
  assert.ok(r3.error && r3.error.trim());
});
await check('T7 第 4 / 5 / 3 行:一直 pending → CLI_TIMEOUT(504)并杀进程;握手后退出 → PROBE_CLOSED(503);不支持 mcp_status → CLI_TOO_OLD(503)', async () => {
  const pend = makeSdk(() => ({ status: () => [{ name: 'srv', status: 'pending' }], ignoreClose: true }));
  const a = mk({ sdk: pend, toolsTimeoutMs: 200 });
  const e1 = await a.cat.readMcpTools({ cwd: wsN('t7'), name: 'srv' }).catch((x) => x);
  assert.deepEqual([e1.code, e1.status], ['CLI_TIMEOUT', 504]);
  await sleep(400);
  assert.deepEqual(a.killed, [pend.calls[0].pid]);
  const exits = makeSdk((rec) => ({ status: () => { setTimeout(rec.exit, 1); return [{ name: 'srv', status: 'pending' }]; } }));
  const e2 = await mk({ sdk: exits }).cat.readMcpTools({ cwd: wsN('t7b'), name: 'srv' }).catch((x) => x);
  assert.deepEqual([e2.code, e2.status], ['PROBE_CLOSED', 503]);
  const old = makeSdk(() => ({ status: () => { throw new Error('Unknown control request subtype: mcp_status'); } }));
  const e3 = await mk({ sdk: old }).cat.readMcpTools({ cwd: wsN('t7c'), name: 'srv' }).catch((x) => x);
  assert.deepEqual([e3.code, e3.status], ['CLI_TOO_OLD', 503]);
});
await check('T8 第 1 / 2 行:缺 cwd、cwd 不可用 → 400 不起进程;命令行缺失 → 503;握手前退出 → 503 CLI_UNAVAILABLE', async () => {
  const { cat, sdk } = mk();
  for (const args of [{ name: 'srv' }, { name: 'srv', cwd: 'rel' }, { name: 'srv', cwd: path.join(ROOT, 'nope') }, { name: 42, cwd: wsN('t8') }]) {
    const e = await cat.readMcpTools(args).catch((x) => x);
    assert.deepEqual([e.code, e.status], ['INVALID_INPUT', 400], JSON.stringify(args));
  }
  assert.equal(sdk.calls.length, 0);
  const e2 = await mk({ resolveCli: () => null }).cat.readMcpTools({ cwd: wsN('t8'), name: 'srv' }).catch((x) => x);
  assert.deepEqual([e2.code, e2.status], ['CLI_UNAVAILABLE', 503]);
  const e3 = await mk({ sdk: makeSdk(() => ({ init: 'hang', exitAfterMs: 5 })) }).cat.readMcpTools({ cwd: wsN('t8'), name: 'srv' }).catch((x) => x);
  assert.deepEqual([e3.code, e3.status], ['CLI_UNAVAILABLE', 503]);
});
await check('T9 第 7 行:读到过之后出错 → 旧值 + stale + error;第 6 行:排队超过上限 → BUSY(429)', async () => {
  let ok = true;
  const sdk = makeSdk(() => (ok ? { status: () => [connected('srv')] } : { init: 'hang', exitAfterMs: 5 }));
  const { cat } = mk({ sdk });
  const ws = wsN('t9');
  await cat.readMcpTools({ cwd: ws, name: 'srv' });
  ok = false;
  const r = await cat.readMcpTools({ cwd: ws, name: 'srv', refresh: true });
  assert.deepEqual([r.status, r.native.stale, r.native.error.code], ['connected', true, 'CLI_UNAVAILABLE']);
  const hold = makeSdk(() => ({ init: 'hang' }));
  const b = mk({ sdk: hold, toolsMax: 1, queueMax: 1, toolsTimeoutMs: 300 });
  const ps = ['a', 'b', 'c'].map((n) => b.cat.readMcpTools({ cwd: ws, name: n }).catch((x) => x));
  // r243 改:checkCwd 改为异步后三个请求到达限流器的先后不再固定;改为断言恰有一个是 BUSY(429)(原断言:第三个是 BUSY)
  const rs = await Promise.all(ps);
  assert.deepEqual(rs.filter((x) => x?.code === 'BUSY').map((x) => x.status), [429]);
});

// ── 插件内容 ──
const E5 = 'r229plug 0.0.1\n  Description: R229 fixture plugin\n  Source: r229plug@r229mkt\n\nComponent inventory\n  Skills (2)  pl-cmd, pl-skill\n  Agents (1)  pl-agent\n  Hooks (1)  SessionStart  (harness-only — no model context cost)\n  MCP servers (1)  plug-stdio  (tool schemas resolved at runtime; not counted)\n  LSP servers (0)\n\nProjected token cost\n  Always-on:   ~24 tok   added to every session\n';
function makeExec(behavior) {
  const calls = [];
  const exec = {
    calls,
    execFile(file, args, opts, cb) {
      const child = { pid: 52000 + calls.length, stdin: { end() {} }, kill() {} };
      const rec = { file, args, opts, child, cb };
      calls.push(rec);
      const b = behavior(rec);
      if (b.throwSync) throw b.throwSync;
      if (!b.hang) setTimeout(() => cb(b.error || null, b.stdout || '', b.stderr || ''), 5);
      return child;
    },
    onKill(pid) { const c = calls.find((x) => x.child.pid === pid); c?.cb(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', code: null }), '', ''); },
  };
  return exec;
}
const nonzero = (stdout, stderr = '') => ({ error: Object.assign(new Error('Command failed'), { code: 1 }), stdout, stderr });
await check('K1 插件名不合规 → 400 INVALID_INPUT,不起命令行;合规 → execFile 直接起、无 shell、带 --', async () => {
  const exec = makeExec(() => ({ stdout: E5 }));
  const { cat } = mk({ exec });
  for (const bad of ['a"b', 'a&b', 'a|b', 'a%b', 'a^b', 'a b', `a${String.fromCharCode(10)}b`, '--help', '-x', '']) {
    const e = await cat.readPluginDetails(bad).catch((x) => x);
    assert.deepEqual([e.code, e.status], ['INVALID_INPUT', 400], JSON.stringify(bad));
  }
  assert.equal(exec.calls.length, 0);
  const r = await cat.readPluginDetails('r229plug@r229mkt');
  assert.deepEqual(exec.calls[0].args, ['plugin', 'details', '--', 'r229plug@r229mkt']);
  assert.equal(exec.calls[0].file, '/fake/claude');
  assert.deepEqual([exec.calls[0].opts.shell, exec.calls[0].opts.windowsHide], [false, true]);
  assert.deepEqual([r.skills, r.commands, r.agents, r.tokens.alwaysOn, r.parsed, r.hasMcp, r.bare], [['pl-cmd', 'pl-skill'], [], ['pl-agent'], 24, true, true, 'r229plug']);
  assert.equal(r.raw.includes('Component inventory'), true);
  assert.equal(r.native.origin, 'probe');
});
await check('K1c 插件详情进程的 cwd 固定为中立目录;中立目录不可用 → CLI_UNAVAILABLE,不起进程', async () => {
  const exec = makeExec(() => ({ stdout: E5 }));
  const { cat } = mk({ exec });
  await cat.readPluginDetails('r229plug');
  assert.equal(exec.calls[0].opts.cwd, NEUTRAL);
  // 不替换中立目录:用取数层自己的 <家目录>/.claude-gui/native-catalog
  const home = path.join(ROOT, 'home-plugin-cwd');
  fs.mkdirSync(home, { recursive: true });
  const exec2 = makeExec(() => ({ stdout: E5 }));
  await mk({ exec: exec2, home: () => home, defaultNeutral: true }).cat.readPluginDetails('r229plug');
  assert.equal(exec2.calls[0].opts.cwd, path.join(home, '.claude-gui', 'native-catalog'));
  // 中立目录是链接(不合格)
  const homeBad = path.join(ROOT, 'home-plugin-cwd-bad');
  fs.mkdirSync(path.join(homeBad, '.claude-gui'), { recursive: true });
  fs.symlinkSync(NEUTRAL, path.join(homeBad, '.claude-gui', 'native-catalog'));
  const exec3 = makeExec(() => ({ stdout: E5 }));
  const e = await mk({ exec: exec3, home: () => homeBad, defaultNeutral: true }).cat.readPluginDetails('r229plug').catch((x) => x);
  assert.deepEqual([e.code, e.status], ['CLI_UNAVAILABLE', 503]);
  assert.equal(exec3.calls.length, 0);
  // 注入的中立目录直接抛错
  const exec4 = makeExec(() => ({ stdout: E5 }));
  const e4 = await mk({ exec: exec4, neutralDir: () => { throw new CatalogError('CLI_UNAVAILABLE', '中立目录不可用'); } }).cat.readPluginDetails('r229plug').catch((x) => x);
  assert.deepEqual([e4.code, e4.status, exec4.calls.length], ['CLI_UNAVAILABLE', 503, 0]);
});
await check('K2 缓存:再查 cache;installed_plugins.json 改动后重读', async () => {
  const exec = makeExec(() => ({ stdout: E5 }));
  const { cat } = mk({ exec });
  await cat.readPluginDetails('r229plug');
  assert.equal((await cat.readPluginDetails('r229plug')).native.origin, 'cache');
  await sleep(20);
  put(path.join(HOME, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'r229plug@r229mkt': [{ installPath: '/y' }] } }));
  assert.equal((await cat.readPluginDetails('r229plug')).native.origin, 'probe');
  assert.equal(exec.calls.length, 2);
});
await check('K3 出错归类:not found → 404;unknown command → 503 CLI_TOO_OLD;其他非零 → 502 CLI_FAILED;起不来 → 503;超时 → 504 并杀进程树', async () => {
  const cases = [
    [nonzero('Plugin "nope" not found. Run `claude plugin list` to see installed plugins.'), 'PLUGIN_NOT_FOUND', 404],
    [nonzero('', "error: unknown command 'details'"), 'CLI_TOO_OLD', 503],
    [nonzero('', ''), 'CLI_FAILED', 502],
    [{ error: Object.assign(new Error('spawn /fake/claude ENOENT'), { code: 'ENOENT', syscall: 'spawn /fake/claude' }) }, 'CLI_UNAVAILABLE', 503],
    [{ throwSync: Object.assign(new Error('EACCES'), { code: 'EACCES' }) }, 'CLI_UNAVAILABLE', 503],
  ];
  for (const [b, code, status] of cases) {
    const e = await mk({ exec: makeExec(() => b) }).cat.readPluginDetails('r229plug').catch((x) => x);
    assert.deepEqual([e.code, e.status], [code, status], code);
  }
  const e5 = await mk({ exec: makeExec(() => nonzero('boom line one\nsecond')) }).cat.readPluginDetails('r229plug').catch((x) => x);
  assert.ok(e5.message.includes('boom line one') && !e5.message.includes('second'));
  const exec = makeExec(() => ({ hang: true }));
  const t = mk({ exec, pluginTimeoutMs: 120 });
  const e6 = await t.cat.readPluginDetails('r229plug').catch((x) => x);
  assert.deepEqual([e6.code, e6.status], ['CLI_TIMEOUT', 504]);
  assert.deepEqual(t.killed, [exec.calls[0].child.pid]);
  assert.equal(await mk({ resolveCli: () => null, exec }).cat.readPluginDetails('r229plug').then(() => 'ok', (x) => x.code), 'CLI_UNAVAILABLE');
});

// ── 自有进程、杀树、命令行解析、模块依赖 ──
await check('X1 ownProbePids 在读取期间含命令行进程号;killAllProbes 逐个杀树', async () => {
  const sdk = makeSdk(() => ({ init: 'hang' }));
  const { cat, killed } = mk({ sdk, catalogTimeoutMs: 300 });
  const p = cat.readCommands({ cwd: wsN('x1') });
  await sleep(40);
  const pid = sdk.calls[0].pid;
  assert.equal(cat.ownProbePids().has(pid), true);
  cat.killAllProbes();
  assert.deepEqual(killed, [pid]);
  await p;
});
await check('X2 killTreeByPid:Windows 走 taskkill /F /T /PID;其余平台 SIGTERM,5 秒后仍在补 SIGKILL;非法进程号不动', () => {
  const runs = [];
  assert.equal(killTreeByPid(1234, { platform: 'win32', execFileSync: (f, a) => runs.push([f, a]) }), true);
  assert.deepEqual(runs, [['taskkill', ['/F', '/T', '/PID', '1234']]]);
  const sigs = [];
  let later = null;
  assert.equal(killTreeByPid(99, { platform: 'darwin', kill: (p, s) => sigs.push(s), setTimer: (fn, ms) => { later = [fn, ms]; return {}; } }), true);
  assert.deepEqual(sigs, ['SIGTERM']);
  assert.equal(later[1], 5000);
  later[0]();
  assert.deepEqual(sigs, ['SIGTERM', 0, 'SIGKILL']);
  for (const bad of [0, -1, 1.5, '12', null]) assert.equal(killTreeByPid(bad, { platform: 'darwin', kill: () => { throw new Error('不该调用'); } }), false);
});
await check('X3 resolveCatalogCliFrom:Windows 上 .cmd / 无扩展名 → 开发包自带 claude.exe,从不返回 .cmd;其余平台原样;都没有 → null', () => {
  const resolve = (id) => `C:\\sdk\\node_modules\\${id.replace(/\//g, '\\')}`;
  for (const p of ['C:\\npm\\claude.cmd', 'C:\\npm\\claude', null]) {
    const got = resolveCatalogCliFrom(p, { platform: 'win32', arch: 'x64', resolve, exists: () => true });
    assert.equal(got, 'C:\\sdk\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe');
  }
  assert.equal(resolveCatalogCliFrom('C:\\x\\claude.exe', { platform: 'win32' }), 'C:\\x\\claude.exe');
  assert.equal(resolveCatalogCliFrom('/usr/local/bin/claude', { platform: 'darwin' }), '/usr/local/bin/claude');
  assert.equal(resolveCatalogCliFrom(null, { platform: 'win32', arch: 'x64', resolve: () => { throw new Error('none'); } }), null);
  assert.equal(resolveCatalogCliFrom(null, { platform: 'linux', arch: 'x64', resolve: (id) => `/n/${id}`, exists: (f) => f.includes('-musl') }), '/n/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude');
});
await check('X4 取数层不导入 chat.js(避免循环导入);chat.js 注入活会话查找', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const src = fs.readFileSync(path.join(root, 'server', 'services', 'native-catalog.js'), 'utf8');
  assert.equal(/from ['"][^'"]*routes\/chat\.js['"]/.test(src), false);
  const chat = fs.readFileSync(path.join(root, 'server', 'routes', 'chat.js'), 'utf8');
  assert.ok(/setLiveQueryLookup\(/.test(chat));
  assert.ok(/setLiveQueryLookup\(\{\s*list: \(args = \{\}\) => liveQueryEntries\(activeProcesses\.values\(\), args\)/.test(chat), '注册的查找函数取活会话进程表');
  assert.ok(/export function liveQueryEntries\(slots, args = \{\}\) \{[^\n]*\n\s*return pickLiveQueries\(slots, args,/.test(chat), '经 pickLiveQueries 核对工作区');
  assert.equal(/initCommandCache|mergeInitCommands|getInitCommands/.test(chat), false);
});

console.log(`check-r229-native-catalog: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
