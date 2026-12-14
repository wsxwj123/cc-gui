// r230-mcp-toggle 单测(方案第 5 节各项依次往里追加)。
// 第 1 项(修复一 R229-10 + 配置目录):cliConfigDir 纯函数;取数层的个人设置(保留天数)、指纹、已装插件名、
// installed_plugins.json 修改时间、个人代理目录按子进程环境(d.env())里的 CLAUDE_CONFIG_DIR 找;相对路径 → 保留天数 36500、
// 指纹的个人部分换成固定标记;未设置读家目录;清理子进程环境的两处(provider-env、child-env)不删这个变量。
// 开发包 query 与 execFile 用桩替换,不起任何进程、不连网络;家目录、配置目录、工作区都在系统临时目录。
// 导入被测模块之前先把 HOME 指到临时目录(cleanChildEnv 按 HOME 读个人设置),不读写真实的 ~/.claude、~/.claude.json、~/.claude-gui。
// Run: node tests/unit/check-r230-mcp-toggle.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r230-unit-'));
const SAVED = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
const PROC_HOME = path.join(ROOT, 'proc-home');
fs.mkdirSync(PROC_HOME, { recursive: true });
process.env.HOME = PROC_HOME;
process.env.USERPROFILE = PROC_HOME;
delete process.env.CLAUDE_CONFIG_DIR;
const { createNativeCatalog, cliConfigDir, PROBE_SETTINGS, pickLiveQueries } = await import('../../server/services/native-catalog.js');
const { canonicalCwd } = await import('../../server/utils/safe-path.js');
const { cleanChildEnv, stripHostClaudeEnv } = await import('../../server/utils/child-env.js');
const { stripInheritedProviderEnv, PROVIDER_ROUTING_ENV_KEYS } = await import('../../server/utils/provider-env.js');

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`  ok  ${name}`); }
  catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e?.stack?.split('\n').slice(0, 3).join('\n       ') || e}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const put = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const agentMd = (name) => `---\nname: ${name}\ndescription: r230 ${name}\n---\n`;
const plugins = (...keys) => JSON.stringify({ version: 2, plugins: Object.fromEntries(keys.map((k) => [k, [{ installPath: '/x' }]])) });

// ── 夹具:家目录 HOME(保留 7 天)与配置目录 CFG(保留 60 天)各一套个人设置、个人代理、插件登记 ──
const NEUTRAL = path.join(ROOT, 'neutral');
fs.mkdirSync(NEUTRAL, { recursive: true });
const HOME = path.join(ROOT, 'home');
const CFG = path.join(ROOT, 'cfg');
put(path.join(HOME, '.claude', 'settings.json'), '{"cleanupPeriodDays":7}');
put(path.join(HOME, '.claude', 'agents', 'home-agent.md'), agentMd('home-agent'));
put(path.join(HOME, '.claude', 'plugins', 'installed_plugins.json'), plugins('otherplug@mkt'));
put(path.join(CFG, 'settings.json'), '{"cleanupPeriodDays":60}');
put(path.join(CFG, 'agents', 'cfg-agent.md'), agentMd('cfg-agent'));
put(path.join(CFG, 'plugins', 'installed_plugins.json'), plugins('r230plug@mkt'));
// 工作区设置写 1 天:命令行层的保留天数压过它(r229 规则),这里顺带确认取数层不读它
const mkWs = (home, n) => { const w = path.join(home, 'work', n); put(path.join(w, '.claude', 'settings.json'), '{"cleanupPeriodDays":1}'); return w; };
const WS = mkWs(HOME, 'w');

const INIT = {
  commands: [{ name: 'compact', description: 'Free up context', argumentHint: '', builtin: true }],
  agents: ['cfg-agent', 'home-agent', 'r230plug:pl-agent', 'both-agent'].map((name) => ({ name, description: name })),
};
const SRV_STATUS = () => [{ name: 'srv', status: 'connected', tools: [] }];

/** 开发包桩:每次 query() 记一条;close() 视为进程退出。 */
function makeSdk(behavior = () => ({})) {
  const calls = [];
  const dead = new Set();
  let nextPid = 43000;
  function query({ prompt, options }) {
    const rec = { prompt, options, pid: nextPid += 1 };
    calls.push(rec);
    const b = behavior(rec) || {};
    let endIter;
    const iterEnd = new Promise((r) => { endIter = r; });
    setImmediate(() => options.onProcessSpawned?.(rec.pid));
    return {
      initializationResult: () => Promise.resolve(b.init === undefined ? INIT : b.init),
      mcpServerStatus: async () => (b.status ? b.status(rec) : []),
      supportedCommands: async () => [],
      close: () => { dead.add(rec.pid); endIter(); },
      async* [Symbol.asyncIterator]() { await iterEnd; },
    };
  }
  return { query, calls, dead };
}
const PLUGIN_OUT = 'r230plug 0.0.1\n  Description: R230 fixture plugin\n  Source: r230plug@mkt\n\nComponent inventory\n  Skills (0)\n\nProjected token cost\n  Always-on:   ~1 tok   added to every session\n';
function makeExec() {
  const calls = [];
  return {
    calls,
    execFile(file, args, opts, cb) {
      calls.push({ file, args, opts });
      setTimeout(() => cb(null, PLUGIN_OUT, ''), 5);
      return { pid: 52000 + calls.length, stdin: { end() {} }, kill() {} };
    },
  };
}
// env 不给 → 用取数层默认的 cleanChildEnv(读真实的 process.env,此时 HOME 已指到临时目录)
function mk({ sdk = makeSdk(), exec = null, env, home = HOME, ...over } = {}) {
  const readPaths = [];
  const cat = createNativeCatalog({
    query: sdk.query,
    execFile: exec?.execFile,
    resolveCli: () => '/fake/claude',
    resolveWorkspace: (p) => path.resolve(p),
    ...(env ? { env } : {}),
    home: () => home,
    readFile: (f) => { readPaths.push(f); return fs.promises.readFile(f, 'utf-8'); },
    neutralDir: () => NEUTRAL,
    platform: 'darwin',
    killTree: (pid) => { sdk.dead.add(pid); return true; },
    alive: (pid) => !sdk.dead.has(pid),
    closeGraceMs: 50,
    ...over,
  });
  return { cat, sdk, readPaths };
}
/** 三类读清单的进程(带工作区的命令清单、中立目录的命令清单、工具清单)各起一次,返回各自的命令行层设置。 */
async function probeThree(opts) {
  const sdk = makeSdk(() => ({ status: SRV_STATUS }));
  const t = mk({ sdk, ...opts });
  await t.cat.readCommands({ cwd: WS });
  await t.cat.readCommands({});
  await t.cat.readMcpTools({ cwd: WS, name: 'srv' });
  assert.equal(sdk.calls.length, 3);
  return { ...t, options: sdk.calls.map((c) => c.options) };
}
const wantSettings = (days) => [
  { ...PROBE_SETTINGS, cleanupPeriodDays: days },
  { ...PROBE_SETTINGS, cleanupPeriodDays: days },
  { ...PROBE_SETTINGS, allowedMcpServers: [{ serverName: 'srv' }], cleanupPeriodDays: days },
];

// ── 第 1 项:cliConfigDir 与修复一 ──
await check('A1 cliConfigDir:非空绝对路径 → 该目录及其 settings.json、.claude.json;非空相对路径 → { unsafe: true };没有或为空 → 家目录默认', () => {
  assert.deepEqual(cliConfigDir({ CLAUDE_CONFIG_DIR: CFG, PATH: '/usr/bin' }, HOME), {
    dir: CFG, settingsFile: path.join(CFG, 'settings.json'), globalConfigFile: path.join(CFG, '.claude.json'),
  });
  for (const rel of ['rel-cfg', './cfg', '../cfg', '~/cfg', 'cfg/sub', ' ']) {
    assert.deepEqual(cliConfigDir({ CLAUDE_CONFIG_DIR: rel }, HOME), { unsafe: true }, JSON.stringify(rel));
  }
  const dflt = { dir: path.join(HOME, '.claude'), settingsFile: path.join(HOME, '.claude', 'settings.json'), globalConfigFile: path.join(HOME, '.claude.json') };
  for (const env of [{}, { CLAUDE_CONFIG_DIR: '' }, { CLAUDE_CONFIG_DIR: undefined }, { CLAUDE_CONFIG_DIR: 42 }, null, undefined]) {
    assert.deepEqual(cliConfigDir(env, HOME), dflt, JSON.stringify(env));
  }
  // 绝对与否一律按本平台的 path.isAbsolute(Windows 上盘符路径、UNC 路径算绝对,`C:cfg` 不算)
  for (const s of ['C:\\cfg', 'C:/cfg', 'C:cfg', '\\\\srv\\share\\cfg', '/abs/cfg']) {
    assert.equal(!!cliConfigDir({ CLAUDE_CONFIG_DIR: s }, HOME).unsafe, !path.isAbsolute(s), s);
  }
  if (process.platform === 'win32') {
    assert.equal(cliConfigDir({ CLAUDE_CONFIG_DIR: 'C:\\cfg' }, HOME).settingsFile, 'C:\\cfg\\settings.json');
    assert.deepEqual(cliConfigDir({ CLAUDE_CONFIG_DIR: 'C:cfg' }, HOME), { unsafe: true });
  }
});

await check('A2 带 CLAUDE_CONFIG_DIR(绝对路径):三类读清单的进程按 <该目录>/settings.json 取保留天数,不读家目录那份(R229-10);进程拿到同一个变量', async () => {
  const r = await probeThree({ env: () => ({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: CFG }) });
  assert.deepEqual(r.options.map((o) => o.settings), wantSettings(60));
  assert.deepEqual(r.readPaths, Array(3).fill(path.join(CFG, 'settings.json')), '每次起进程现读,只读配置目录那份');
  for (const o of r.options) assert.equal(o.env.CLAUDE_CONFIG_DIR, CFG);
  // 配置目录里的设置:没有文件 → 30(家目录写着 7 也不用);坏 JSON、超上限、读不出 → 36500
  const denied = async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };
  const cases = [['没有 settings.json', null, 30], ['JSON 坏掉', '{"cleanupPeriodDays":60', 36500], ['大于 36500', '{"cleanupPeriodDays":99999}', 36500], ['读不出', '{"cleanupPeriodDays":60}', 36500, denied]];
  for (const [i, [label, text, want, readFile]] of cases.entries()) {
    const cfg = path.join(ROOT, `cfg-case-${i}`);
    fs.mkdirSync(cfg, { recursive: true });
    if (text !== null) put(path.join(cfg, 'settings.json'), text);
    const c = await probeThree({ env: () => ({ CLAUDE_CONFIG_DIR: cfg }), ...(readFile ? { readFile } : {}) });
    assert.deepEqual(c.options.map((o) => o.settings), wantSettings(want), label);
  }
});

await check('A3 CLAUDE_CONFIG_DIR 是相对路径(配置目录不确定):三类进程的保留天数一律 36500,不读任何个人设置', async () => {
  for (const rel of ['rel-cfg', '~/cfg', './.claude']) {
    const r = await probeThree({ env: () => ({ CLAUDE_CONFIG_DIR: rel }) });
    assert.deepEqual(r.options.map((o) => o.settings), wantSettings(36500), rel);
    assert.deepEqual(r.readPaths, [], rel);
  }
});

await check('A4 没设或为空:读家目录的 ~/.claude/settings.json(r229 行为不变),配置目录 CFG 不读', async () => {
  for (const env of [{ PATH: '/usr/bin' }, { CLAUDE_CONFIG_DIR: '' }]) {
    const r = await probeThree({ env: () => ({ ...env }) });
    assert.deepEqual(r.options.map((o) => o.settings), wantSettings(7), JSON.stringify(env));
    assert.deepEqual(r.readPaths, Array(3).fill(path.join(HOME, '.claude', 'settings.json')));
  }
});

await check('A5 指纹(绝对路径):个人设置、插件两份登记、个人 commands / skills / agents 按配置目录算;家目录那几处变化不触发重读', async () => {
  const home = path.join(ROOT, 'home-fp');
  const cfg = path.join(ROOT, 'cfg-fp');
  put(path.join(home, '.claude', 'settings.json'), '{}');
  put(path.join(cfg, 'settings.json'), '{}');
  const ws = mkWs(home, 'w');
  const { cat, sdk } = mk({ env: () => ({ CLAUDE_CONFIG_DIR: cfg }), home });
  const origin = async () => (await cat.readCommands({ cwd: ws })).native.origin;
  assert.equal(await origin(), 'probe');
  assert.equal(await origin(), 'cache');
  put(path.join(home, '.claude', 'settings.json'), '{"model":"x"}');
  put(path.join(home, '.claude', 'skills', 'h-new', 'SKILL.md'), '---\nname: h-new\n---\n');
  put(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), plugins('a@b'));
  put(path.join(home, '.claude', 'plugins', 'known_marketplaces.json'), '{}');
  assert.equal(await origin(), 'cache', '家目录的个人配置不是命令行用的');
  assert.equal(sdk.calls.length, 1);
  const changes = [
    ['settings.json', () => put(path.join(cfg, 'settings.json'), '{"model":"y"}')],
    ['installed_plugins.json', () => put(path.join(cfg, 'plugins', 'installed_plugins.json'), plugins('a@b'))],
    ['known_marketplaces.json', () => put(path.join(cfg, 'plugins', 'known_marketplaces.json'), '{}')],
    ['commands', () => put(path.join(cfg, 'commands', 'c-new.md'), '---\ndescription: c\n---\n')],
    ['skills', () => put(path.join(cfg, 'skills', 's-new', 'SKILL.md'), '---\nname: s-new\n---\n')],
    ['agents', () => put(path.join(cfg, 'agents', 'a-new.md'), agentMd('a-new'))],
  ];
  for (const [i, [label, change]] of changes.entries()) {
    change();
    assert.equal(await origin(), 'probe', label);
    assert.equal(sdk.calls.length, i + 2, label);
  }
});

await check('A6 指纹(相对路径):个人部分换成固定标记加变量原值 — 家目录变化不触发重读,工作区变化照常触发,变量值改了就重读', async () => {
  const home = path.join(ROOT, 'home-fp-rel');
  put(path.join(home, '.claude', 'settings.json'), '{}');
  const ws = mkWs(home, 'w');
  let envNow = { CLAUDE_CONFIG_DIR: 'rel-a' };
  const { cat, sdk } = mk({ env: () => ({ ...envNow }), home });
  const origin = async () => (await cat.readCommands({ cwd: ws })).native.origin;
  assert.equal(await origin(), 'probe');
  put(path.join(home, '.claude', 'settings.json'), '{"model":"x"}');
  put(path.join(home, '.claude', 'skills', 'h-new', 'SKILL.md'), '---\nname: h-new\n---\n');
  put(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), plugins('a@b'));
  assert.equal(await origin(), 'cache');
  put(path.join(ws, '.claude', 'settings.json'), '{"cleanupPeriodDays":2}');
  assert.equal(await origin(), 'probe', '工作区设置仍在指纹里');
  envNow = { CLAUDE_CONFIG_DIR: 'rel-b' };
  assert.equal(await origin(), 'probe', '变量原值在标记里');
  assert.equal(await origin(), 'cache');
  envNow = {};
  assert.equal(await origin(), 'probe', '去掉变量 → 回到家目录的个人部分');
  assert.equal(sdk.calls.length, 4);
});

await check('A7 已装插件名与个人代理目录按配置目录读;配置目录在工作区链上时个人代理不算工作区的;相对路径时两者都不读', async () => {
  const sourceOf = async (env, cwd = WS) => {
    const { cat } = mk({ env: () => ({ ...env }) });
    const r = await cat.readAgents({ cwd });
    return Object.fromEntries(r.agents.filter((a) => INIT.agents.some((x) => x.name === a.name)).map((a) => [a.name, a.source]));
  };
  const abs = await sourceOf({ CLAUDE_CONFIG_DIR: CFG });
  assert.deepEqual([abs['cfg-agent'], abs['home-agent'], abs['r230plug:pl-agent']], ['user', 'other', 'plugin']);
  const unset = await sourceOf({});
  assert.deepEqual([unset['cfg-agent'], unset['home-agent'], unset['r230plug:pl-agent']], ['other', 'user', 'other']);
  const rel = await sourceOf({ CLAUDE_CONFIG_DIR: 'rel-cfg' });
  assert.deepEqual([rel['cfg-agent'], rel['home-agent'], rel['r230plug:pl-agent']], ['other', 'other', 'other']);
  // 配置目录 = <工作区>/.claude:那里的 agents 是个人代理,不按工作区代理计
  const ws2 = mkWs(HOME, 'w2');
  put(path.join(ws2, '.claude', 'agents', 'both-agent.md'), agentMd('both-agent'));
  assert.equal((await sourceOf({}, ws2))['both-agent'], 'project');
  assert.equal((await sourceOf({ CLAUDE_CONFIG_DIR: path.join(ws2, '.claude') }, ws2))['both-agent'], 'user');
});

await check('A8 插件内容缓存按配置目录里 installed_plugins.json 的修改时间失效:改家目录那份不失效,改配置目录那份重读', async () => {
  const home = path.join(ROOT, 'home-plugin');
  const cfg = path.join(ROOT, 'cfg-plugin');
  put(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), plugins());
  put(path.join(cfg, 'plugins', 'installed_plugins.json'), plugins('r230plug@mkt'));
  const exec = makeExec();
  const { cat } = mk({ exec, env: () => ({ CLAUDE_CONFIG_DIR: cfg }), home });
  const origin = async () => (await cat.readPluginDetails('r230plug')).native.origin;
  assert.equal(await origin(), 'probe');
  assert.equal(await origin(), 'cache');
  await sleep(20);
  put(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), plugins('x@y'));
  assert.equal(await origin(), 'cache');
  put(path.join(cfg, 'plugins', 'installed_plugins.json'), plugins('r230plug@mkt', 'z@y'));
  assert.equal(await origin(), 'probe');
  assert.equal(exec.calls.length, 2);
  assert.equal(exec.calls[0].opts.env.CLAUDE_CONFIG_DIR, cfg);
});

await check('A9 清理子进程环境的两处不删 CLAUDE_CONFIG_DIR:provider-env 的 stripInheritedProviderEnv(键清单不含它)、child-env 的 stripHostClaudeEnv 与 cleanChildEnv', () => {
  assert.equal(PROVIDER_ROUTING_ENV_KEYS.includes('CLAUDE_CONFIG_DIR'), false);
  assert.deepEqual(stripInheritedProviderEnv({ CLAUDE_CONFIG_DIR: CFG, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_MODEL: 'm' }), { CLAUDE_CONFIG_DIR: CFG });
  assert.deepEqual(stripHostClaudeEnv({ CLAUDE_CONFIG_DIR: CFG, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_AGENT_SDK_VERSION: '1' }), { CLAUDE_CONFIG_DIR: CFG });
  for (const v of [CFG, 'rel-cfg']) {
    process.env.CLAUDE_CONFIG_DIR = v;
    try { assert.equal(cleanChildEnv().CLAUDE_CONFIG_DIR, v); } finally { delete process.env.CLAUDE_CONFIG_DIR; }
  }
  assert.equal(Object.prototype.hasOwnProperty.call(cleanChildEnv(), 'CLAUDE_CONFIG_DIR'), false, '没设就不加');
});

await check('A10 默认环境(不注入 env,走 cleanChildEnv):后端带 CLAUDE_CONFIG_DIR 时,进程拿到它,保留天数也从该目录读', async () => {
  process.env.CLAUDE_CONFIG_DIR = CFG;
  try {
    const sdk = makeSdk(() => ({ status: SRV_STATUS }));
    const { cat } = mk({ sdk });
    await cat.readCommands({ cwd: WS });
    await cat.readMcpTools({ cwd: WS, name: 'srv' });
    assert.equal(sdk.calls.length, 2);
    for (const c of sdk.calls) assert.deepEqual([c.options.env.CLAUDE_CONFIG_DIR, c.options.settings.cleanupPeriodDays], [CFG, 60]);
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }
});

// ── 第 2 项:readStoredMcpConfig + allowEntryFor(修复二 R229-11;接口 2.3)──
const MSG = {
  remote: '这个服务器的名字含命令行放行名单不接受的字符(只允许字母、数字、连字符、下划线),它是 http / sse 服务器,无法单独拉起;在这个工作区发一条消息后再查看',
  noCommand: '这个服务器的名字含命令行放行名单不接受的字符,配置文件里也没有它的启动命令;在这个工作区发一条消息后再查看',
  notListed: '按启动命令单独拉起这个服务器没有成功;在这个工作区发一条消息后再查看',
  store: '读不出命令行配置,无法确认这个工作区的停用状态',
};
const SECRET = 'env-secret-r230';
const stdioEntry = (command, ...args) => ({ type: 'stdio', command, args, env: { TOKEN: SECRET } });
/** 一套隔离家目录 + 工作区;store / mcp 写 <家目录>/.claude.json 与 <工作区>/.mcp.json(对象或原文)。 */
function storeFixture(n) {
  const home = path.join(ROOT, `home-store-${n}`);
  const ws = mkWs(home, 'w');
  const write = (file, v) => put(file, typeof v === 'string' ? v : JSON.stringify(v));
  return { home, ws, store: (v) => write(path.join(home, '.claude.json'), v), mcp: (v) => write(path.join(ws, '.mcp.json'), v) };
}
const errOf = (p) => p.then(() => null, (e) => e);
const okStatus = (name, tools = ['t1']) => () => [{ name, status: 'connected', tools: tools.map((t) => ({ name: t })) }];

await check('B1 名字合放行名单(字母、数字、-、_)→ { serverName },不读命令行配置(配置坏了也照旧);__proto__、constructor 也按名字放行', async () => {
  const f = storeFixture('b1');
  f.store('{broken');
  const sdk = makeSdk(() => ({ status: okStatus('srv-ok_1') }));
  const { cat, readPaths } = mk({ sdk, env: () => ({}), home: f.home });
  for (const n of ['srv-ok_1', 'A9', '__proto__', 'constructor']) assert.deepEqual(await cat.allowEntryFor(f.ws, n), { serverName: n });
  const r = await cat.readMcpTools({ cwd: f.ws, name: 'srv-ok_1' });
  assert.equal(r.status, 'connected');
  assert.deepEqual(sdk.calls[0].options.settings.allowedMcpServers, [{ serverName: 'srv-ok_1' }]);
  assert.equal(readPaths.some((p) => p.endsWith('.claude.json') || p.endsWith('.mcp.json')), false, '不读配置');
});

await check('B2 名字含点 / 空格的 stdio:按 local → project → user 取第一处的 command + args 放行,不含 env,不用临时 MCP 配置;列出工具', async () => {
  const f = storeFixture('b2');
  const name = 's.dot';
  const L = stdioEntry('/opt/local-cmd', '--l', 'x y');
  const P = { command: '/opt/project-cmd', args: ['--p'] }; // .mcp.json 不写 type 也是 stdio
  const U = stdioEntry('/opt/user-cmd');
  const layout = ({ local, project, user }) => {
    f.store({ mcpServers: user ? { [name]: user } : {}, projects: { [f.ws]: { mcpServers: local ? { [name]: local } : {} } } });
    f.mcp({ mcpServers: project ? { [name]: project } : {} });
  };
  const sdk = makeSdk(() => ({ status: okStatus(name) }));
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  layout({ local: L, project: P, user: U });
  assert.deepEqual(await cat.allowEntryFor(f.ws, name), { serverCommand: ['/opt/local-cmd', '--l', 'x y'] });
  layout({ project: P, user: U });
  assert.deepEqual(await cat.allowEntryFor(f.ws, name), { serverCommand: ['/opt/project-cmd', '--p'] });
  layout({ user: U });
  assert.deepEqual(await cat.allowEntryFor(f.ws, name), { serverCommand: ['/opt/user-cmd'] });
  const r = await cat.readMcpTools({ cwd: f.ws, name });
  assert.deepEqual([r.status, r.tools.map((t) => t.name), r.native.origin], ['connected', ['t1'], 'probe']);
  const o = sdk.calls[0].options;
  assert.deepEqual(o.settings, { ...PROBE_SETTINGS, allowedMcpServers: [{ serverCommand: ['/opt/user-cmd'] }], cleanupPeriodDays: 30 });
  assert.equal(JSON.stringify(o).includes(SECRET), false, '进程选项里没有 env');
  assert.deepEqual([o.mcpServers, o.strictMcpConfig], [undefined, undefined], '不带临时 MCP 配置');
  f.store({ mcpServers: { 'u space': stdioEntry('/opt/space-cmd', '-a') } });
  assert.deepEqual(await cat.allowEntryFor(f.ws, 'u space'), { serverCommand: ['/opt/space-cmd', '-a'] });
});

await check('B3 名字含点的 http / sse → 409 MCP_NAME_UNSUPPORTED 文案甲,不起进程;local 的 http 压过 user 的 stdio', async () => {
  const f = storeFixture('b3');
  const sdk = makeSdk();
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  for (const type of ['http', 'sse']) {
    f.store({ mcpServers: { 'h.dot': { type, url: 'http://127.0.0.1:9/mcp', headers: { Authorization: `Bearer ${SECRET}` } } } });
    const e = await errOf(cat.readMcpTools({ cwd: f.ws, name: 'h.dot' }));
    assert.deepEqual([e?.status, e?.code, e?.message], [409, 'MCP_NAME_UNSUPPORTED', MSG.remote], type);
  }
  f.store({ mcpServers: { 'h.dot': stdioEntry('/opt/u') }, projects: { [f.ws]: { mcpServers: { 'h.dot': { type: 'http', url: 'http://127.0.0.1:9/mcp' } } } } });
  const e2 = await errOf(cat.readMcpTools({ cwd: f.ws, name: 'h.dot' }));
  assert.deepEqual([e2?.status, e2?.message], [409, MSG.remote]);
  assert.equal(sdk.calls.length, 0);
});

await check('B4 三处配置都没有、或条目里没有可用的启动命令 → 409 文案乙,不起进程;配置文件不存在按空处理', async () => {
  const f = storeFixture('b4');
  const sdk = makeSdk();
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  const expectNoCommand = async (label) => {
    const e = await errOf(cat.readMcpTools({ cwd: f.ws, name: 'x.dot' }));
    assert.deepEqual([e?.status, e?.code, e?.message], [409, 'MCP_NAME_UNSUPPORTED', MSG.noCommand], label);
  };
  await expectNoCommand('两个文件都不存在');
  const s0 = await cat.readStoredMcpConfig(f.ws);
  assert.deepEqual([s0.unreadable, s0.disabled, s0.localNames, s0.projectNames, s0.entry('x.dot')], [undefined, [], [], [], null]);
  f.store({ mcpServers: { 'other.dot': stdioEntry('/opt/o') } });
  await expectNoCommand('别的名字有、这个没有');
  const bad = [['没有 command', { type: 'stdio', args: [] }], ['command 为空', { command: '' }], ['command 不是字符串', { command: ['/opt/a'] }],
    ['args 含非字符串', { command: '/opt/a', args: ['-x', 1] }], ['args 不是数组', { command: '/opt/a', args: '-x' }],
    ['其他类型', { type: 'ws', url: 'ws://127.0.0.1:9' }], ['条目不是对象', 'oops']];
  for (const [label, entry] of bad) {
    f.store({ mcpServers: { 'x.dot': entry } });
    await expectNoCommand(label);
  }
  assert.equal(sdk.calls.length, 0);
});

await check('B5 按启动命令放行后结果里仍没有它 → 409 文案丙(进程起过、随后关闭);合规名字不在结果里仍是 404 MCP_NOT_FOUND', async () => {
  const f = storeFixture('b5');
  f.store({ mcpServers: { 's.dot': stdioEntry('/opt/s', '--x') } });
  const sdk = makeSdk(() => ({ status: () => [{ name: 'other', status: 'connected', tools: [] }] }));
  const { cat } = mk({ sdk, env: () => ({}), home: f.home, notFoundGraceMs: 40, pollMs: 10 });
  const e = await errOf(cat.readMcpTools({ cwd: f.ws, name: 's.dot' }));
  assert.deepEqual([e?.status, e?.code, e?.message], [409, 'MCP_NAME_UNSUPPORTED', MSG.notListed]);
  assert.equal(sdk.calls.length, 1);
  assert.deepEqual(sdk.calls[0].options.settings.allowedMcpServers, [{ serverCommand: ['/opt/s', '--x'] }]);
  await sleep(150);
  assert.ok(sdk.dead.has(sdk.calls[0].pid), '进程已关');
  const e2 = await errOf(cat.readMcpTools({ cwd: f.ws, name: 'plain' }));
  assert.deepEqual([e2?.status, e2?.code], [404, 'MCP_NOT_FOUND']);
});

await check('B6 命令行配置读不出 → 503 STORE_UNREADABLE,不起进程;CLAUDE_CONFIG_DIR 为绝对路径时读该目录的 .claude.json', async () => {
  const f = storeFixture('b6');
  const denied = async (file) => {
    if (file.endsWith('.claude.json')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return fs.promises.readFile(file, 'utf-8');
  };
  const withEntry = { mcpServers: { 's.dot': stdioEntry('/opt/s') } };
  const cases = [
    ['.claude.json 坏掉', () => { f.store('{"mcpServers":'); f.mcp({}); }, {}],
    ['.mcp.json 坏掉', () => { f.store(withEntry); f.mcp('{oops'); }, {}],
    ['.claude.json 顶层是数组', () => { f.store('[]'); f.mcp({}); }, {}],
    ['.mcp.json 顶层是 null', () => { f.store(withEntry); f.mcp('null'); }, {}],
    ['无权限', () => { f.store(withEntry); f.mcp({}); }, { readFile: denied }],
    ['CLAUDE_CONFIG_DIR 是相对路径', () => { f.store(withEntry); f.mcp({}); }, { env: () => ({ CLAUDE_CONFIG_DIR: 'rel-cfg' }) }],
  ];
  for (const [label, arrange, over] of cases) {
    arrange();
    const sdk = makeSdk();
    const { cat } = mk({ sdk, env: () => ({}), home: f.home, ...over });
    assert.deepEqual(await cat.readStoredMcpConfig(f.ws), { unreadable: true }, label);
    const e = await errOf(cat.readMcpTools({ cwd: f.ws, name: 's.dot' }));
    assert.deepEqual([e?.status, e?.code, e?.message], [503, 'STORE_UNREADABLE', MSG.store], label);
    assert.equal(sdk.calls.length, 0, label);
  }
  const cfg = path.join(ROOT, 'cfg-store-b6');
  put(path.join(cfg, '.claude.json'), JSON.stringify({ mcpServers: { 's.dot': stdioEntry('/opt/from-cfg') } }));
  f.store({ mcpServers: { 's.dot': stdioEntry('/opt/from-home') } });
  f.mcp({});
  const { cat } = mk({ env: () => ({ CLAUDE_CONFIG_DIR: cfg }), home: f.home });
  assert.deepEqual(await cat.allowEntryFor(f.ws, 's.dot'), { serverCommand: ['/opt/from-cfg'] });
});

await check('B7 __proto__、constructor 当普通名字:查表只认自有属性,取不到原型上的东西', async () => {
  const f = storeFixture('b7');
  f.store(`{"mcpServers":{"__proto__":{"type":"stdio","command":"/opt/proto-cmd","args":["-p"]}},"projects":{${JSON.stringify(f.ws)}:`
    + '{"disabledMcpServers":["__proto__","constructor",7,null],"mcpServers":{"constructor":{"type":"http","url":"http://127.0.0.1:9/mcp"}}}}}');
  f.mcp('{"mcpServers":{"toString":{"command":"/opt/ts"}}}');
  const s = await mk({ env: () => ({}), home: f.home }).cat.readStoredMcpConfig(f.ws);
  assert.deepEqual(s.disabled, ['__proto__', 'constructor']);
  assert.deepEqual([s.localNames, s.projectNames], [['constructor'], ['toString']]);
  assert.deepEqual(s.entry('__proto__'), { scope: 'user', type: 'stdio', command: '/opt/proto-cmd', args: ['-p'] });
  assert.deepEqual(s.entry('constructor'), { scope: 'local', type: 'http', command: null, args: [] });
  assert.deepEqual(s.entry('toString'), { scope: 'project', type: 'stdio', command: '/opt/ts', args: [] });
  for (const n of ['hasOwnProperty', 'valueOf', '__defineGetter__', 'isPrototypeOf']) assert.equal(s.entry(n), null, n);
  const g = storeFixture('b7-empty');
  g.store('{"projects":{}}');
  const s2 = await mk({ env: () => ({}), home: g.home }).cat.readStoredMcpConfig(g.ws);
  for (const n of ['__proto__', 'constructor', 'toString']) assert.equal(s2.entry(n), null, n);
  assert.deepEqual([s2.disabled, s2.localNames, s2.projectNames], [[], [], []]);
  const wsCtor = mkWs(g.home, 'constructor'); // 末段与原型属性同名的工作区
  assert.deepEqual((await mk({ env: () => ({}), home: g.home }).cat.readStoredMcpConfig(wsCtor)).disabled, []);
});

await check('B8 工作区键:经符号链接、尾斜杠、给的路径、末段同名的别名、NFC / NFD 都能对上;末段同名但不是同一目录的不算', async () => {
  const base = path.join(ROOT, 'home-keys');
  const real = path.join(base, 'real', 'w');
  fs.mkdirSync(real, { recursive: true });
  fs.mkdirSync(path.join(base, 'other', 'w'), { recursive: true });
  fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'), 'dir');
  const viaLink = path.join(base, 'link', 'w');
  const read = async (projects, ws) => {
    put(path.join(base, '.claude.json'), JSON.stringify({ projects }));
    return (await mk({ env: () => ({}), home: base }).cat.readStoredMcpConfig(ws)).disabled;
  };
  const p = (names) => ({ disabledMcpServers: names });
  assert.deepEqual(await read({ [real]: p(['a']) }, viaLink), ['a'], '经符号链接打开,键是真实路径');
  assert.deepEqual(await read({ [real]: p(['a']) }, `${real}${path.sep}`), ['a'], '尾斜杠');
  assert.deepEqual(await read({ [viaLink]: p(['b']) }, viaLink), ['b'], '键是给的路径');
  assert.deepEqual(await read({ [viaLink]: p(['c']) }, real), ['c'], '键是末段同名的别名');
  assert.deepEqual(await read({ [path.join(base, 'other', 'w')]: p(['x']) }, real), [], '末段同名但不是同一目录');
  // 磁盘上是分解形式(NFD);命令行写入的键是 realpath 后 NFC,旧键可能是 realpath 原样
  const wsNfd = path.join(base, `cafe${String.fromCharCode(0x301)}`);
  fs.mkdirSync(wsNfd, { recursive: true });
  const onDisk = fs.realpathSync.native(wsNfd);
  assert.equal(onDisk.normalize('NFC').endsWith(`caf${String.fromCharCode(0xe9)}`), true);
  assert.deepEqual(await read({ [onDisk.normalize('NFC')]: p(['n1']) }, wsNfd), ['n1'], 'NFC 键');
  assert.deepEqual(await read({ [onDisk]: p(['n2']) }, wsNfd), ['n2'], 'realpath 原样的键');
});

await check('B9 放行条目、启动命令与参数、命令行层设置不写日志', async () => {
  const f = storeFixture('b9');
  f.store({ mcpServers: { 'm.dot': stdioEntry('/opt/marker-cmd-r230', '--marker-arg-r230') } });
  const logged = [];
  const saved = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    saved[k] = console[k];
    console[k] = (...a) => { logged.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  }
  try {
    await mk({ sdk: makeSdk(() => ({ status: okStatus('m.dot') })), env: () => ({}), home: f.home }).cat.readMcpTools({ cwd: f.ws, name: 'm.dot' });
    await errOf(mk({ sdk: makeSdk(() => ({ status: () => [] })), env: () => ({}), home: f.home, notFoundGraceMs: 30, pollMs: 10 })
      .cat.readMcpTools({ cwd: f.ws, name: 'm.dot' }));
    const boom = { query: () => { throw new Error('boom'); }, calls: [], dead: new Set() };
    await errOf(mk({ sdk: boom, env: () => ({}), home: f.home }).cat.readMcpTools({ cwd: f.ws, name: 'm.dot' }));
  } finally { Object.assign(console, saved); }
  const text = logged.join('\n');
  for (const s of ['marker-cmd-r230', 'marker-arg-r230', 'serverCommand', 'allowedMcpServers', 'cleanupPeriodDays', SECRET]) assert.equal(text.includes(s), false, s);
});

await check('B10 有可借用的运行中会话时照旧借会话:名字含点也不读配置、不起进程(配置坏了也不报 503)', async () => {
  const f = storeFixture('b10');
  f.store('{broken');
  const sdk = makeSdk();
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  cat.setLiveQueryLookup({ list: () => [{ query: { mcpServerStatus: async () => [{ name: 's.dot', status: 'connected', tools: [{ name: 'lt' }] }] } }] });
  const r = await cat.readMcpTools({ cwd: f.ws, name: 's.dot' });
  assert.deepEqual([r.status, r.tools.map((t) => t.name), r.native.origin, sdk.calls.length], ['connected', ['lt'], 'session', 0]);
});

await check('B11 带 refresh:合规或能按启动命令放行的照旧起进程重读;拉不起来的(http / sse、三处都没有、配置读不出)有可借用会话就借,没有才 409 / 503', async () => {
  const f = storeFixture('b11');
  const goodStore = { mcpServers: { 's.dot': stdioEntry('/opt/s'), 'h.dot': { type: 'http', url: 'http://127.0.0.1:9/mcp' } } };
  f.store(goodStore);
  f.mcp({});
  const names = ['srv', 's.dot', 'h.dot', 'gone.dot'];
  const listed = (tool) => async () => names.map((n) => ({ name: n, status: 'connected', tools: [{ name: tool }] }));
  const sdk = makeSdk(() => ({ status: listed('p') }));
  const { cat } = mk({ sdk, env: () => ({}), home: f.home, notFoundGraceMs: 40, pollMs: 10 });
  const session = { mcpServerStatus: listed('s') };
  let queue = null; // null = 一直有这个会话;数组 = 每次查找依次取一个,取完为没有
  const setLive = (q) => { queue = q; };
  cat.setLiveQueryLookup({ list: () => { const q = queue === null ? session : queue.shift(); return q ? [{ query: q }] : []; } });
  const read = (name) => cat.readMcpTools({ cwd: f.ws, name, refresh: true });
  assert.equal((await read('srv')).native.origin, 'probe', '合规名字:起进程重读');
  assert.equal((await read('s.dot')).native.origin, 'probe', '能按启动命令放行:起进程重读');
  assert.equal(sdk.calls.length, 2);
  assert.deepEqual((await read('h.dot')).tools.map((t) => t.name), ['s'], 'http:借会话');
  assert.equal((await read('gone.dot')).native.origin, 'session', '三处都没有:借会话');
  f.store('{broken');
  assert.equal((await read('s.dot')).native.origin, 'session', '配置读不出:借会话');
  assert.equal(sdk.calls.length, 2, '借会话的三次都没起进程');
  // 借用途中会话被关:起不了进程的再找一个会话
  const gone = { mcpServerStatus: async () => { throw new Error('Query closed before response received'); } };
  f.store(goodStore);
  setLive([gone, session]);
  assert.equal((await read('h.dot')).native.origin, 'session');
  // 会话里没有它:起不了进程的以会话的结果为准(404),不报 409
  setLive([{ mcpServerStatus: async () => [] }]);
  const e404 = await errOf(read('h.dot'));
  assert.deepEqual([e404?.status, e404?.code], [404, 'MCP_NOT_FOUND']);
  // 没有可借用的会话 → 409 甲 / 乙、503
  setLive([]);
  const eRemote = await errOf(read('h.dot'));
  assert.deepEqual([eRemote?.status, eRemote?.message], [409, MSG.remote]);
  setLive([]);
  const eMissing = await errOf(read('gone.dot'));
  assert.deepEqual([eMissing?.status, eMissing?.message], [409, MSG.noCommand]);
  f.store('{broken');
  setLive([]);
  const eStore = await errOf(read('s.dot'));
  assert.deepEqual([eStore?.status, eStore?.code], [503, 'STORE_UNREADABLE']);
  assert.equal(sdk.calls.length, 2);
});

// ── 第 3 项:pickLiveQueries、注入 { list, bumpMcpEpoch }、按工作区的 MCP 代数(方案 1.2、1.9)──
// chat.js 在这里才导入(HOME 仍指临时目录;它导入时把查找注入默认实例,与这里自建的实例无关)
const { chatCompatKey, withMcpWsEpoch, bumpMcpWorkspaceEpoch, decideIdleSlotReuse, liveQueryEntries } = await import('../../server/routes/chat.js');
const idsOf = (arr) => arr.map((x) => x.sessionId);

await check('C1 pickLiveQueries:会话号匹配的在前、其余按原顺序;工作区不同、不可借用、请求没有工作区的不取', () => {
  const wsA = mkWs(HOME, 'pl-a');
  const wsB = mkWs(HOME, 'pl-b');
  const deps = { usable: (s) => !!s.query && s.dead !== true, canonical: canonicalCwd };
  const slot = (id, cwd, extra = {}) => ({ sessionId: id, cwd, query: { id }, ...extra });
  const all = [slot('a1', wsA), slot('b1', wsB), slot('a2', wsA), slot('a3', wsA, { dead: true }), { sessionId: 'a4', cwd: wsA }, slot('a5', '')];
  assert.deepEqual(idsOf(pickLiveQueries(all, { sessionId: 'a2', cwd: wsA }, deps)), ['a2', 'a1']);
  assert.deepEqual(idsOf(pickLiveQueries(all, { sessionId: 'b1', cwd: wsA }, deps)), ['a1', 'a2'], '会话号属于别的工作区 → 不取它');
  assert.deepEqual(idsOf(pickLiveQueries(all, { sessionId: 'a3', cwd: wsA }, deps)), ['a1', 'a2'], '会话号对应的不可借用 → 不取');
  assert.deepEqual(idsOf(pickLiveQueries(all, { cwd: wsA }, deps)), ['a1', 'a2'], '不带会话号');
  assert.deepEqual(idsOf(pickLiveQueries(all, { sessionId: 'b1', cwd: `${wsB}${path.sep}` }, deps)), ['b1'], '规范化后相同');
  for (const cwd of [undefined, null, '']) assert.deepEqual(pickLiveQueries(all, { sessionId: 'a1', cwd }, deps), [], String(cwd));
  assert.deepEqual(idsOf(pickLiveQueries(new Set(all).values(), { sessionId: 'a2', cwd: wsA }, deps)), ['a2', 'a1'], '迭代器输入');
});

await check('C2 取数层借用与改动前一致:读命令清单只借会话号自己的进程(不带会话号、对不上都不借别的);读工具清单取第一个', async () => {
  const ws = mkWs(HOME, 'pl-c2');
  const live = (tag) => ({
    supportedCommands: async () => [{ name: `${tag}:p (MCP)`, description: tag, argumentHint: '' }],
    mcpServerStatus: async () => ['srv', 'srv2'].map((name) => ({ name, status: 'connected', scope: tag, tools: [] })),
  });
  const slots = [{ sessionId: 'sid-x', cwd: ws, query: live('sx') }, { sessionId: 'sid-y', cwd: ws, query: live('sy') }];
  const sdk = makeSdk(() => ({ status: SRV_STATUS }));
  const { cat } = mk({ sdk, env: () => ({}) });
  cat.setLiveQueryLookup({ list: (args) => pickLiveQueries(slots, args, { usable: (s) => !!s.query, canonical: canonicalCwd }) });
  const mcpOf = (r) => r.commands.filter((x) => x.source === 'mcp').map((x) => x.name);
  assert.deepEqual(mcpOf(await cat.readCommands({ cwd: ws, sessionId: 'sid-y' })), ['/mcp__sy__p']);
  assert.deepEqual(mcpOf(await cat.readCommands({ cwd: ws, sessionId: 'sid-z' })), [], '会话号对不上 → 不借同工作区的别的会话');
  assert.deepEqual(mcpOf(await cat.readCommands({ cwd: ws })), [], '不带会话号 → 不借');
  const t1 = await cat.readMcpTools({ cwd: ws, sessionId: 'sid-y', name: 'srv' });
  assert.deepEqual([t1.native.origin, t1.scope], ['session', 'sy'], '会话号匹配的在前');
  const t2 = await cat.readMcpTools({ cwd: ws, sessionId: 'sid-z', name: 'srv2' });
  assert.deepEqual([t2.native.origin, t2.scope], ['session', 'sx'], '对不上 → 同工作区的第一个');
  assert.equal(sdk.calls.filter((c) => c.options.settings.allowedMcpServers).length, 0, '没起工具清单进程');
});

await check('C3 MCP 代数:加一后旧键与新算的不同(有新鲜后台任务也判 close);withMcpWsEpoch 改写后与新算的键逐字相等;别的工作区的键不变', () => {
  const wsA = mkWs(HOME, 'ep-a');
  const wsB = mkWs(HOME, 'ep-b');
  const keyOf = (ws, effort = 'high') => chatCompatKey({ workingDir: ws, effort, appendSystemPrompt: '', promptSuggestions: false, globalRead: false, dirs: [], maxBudgetUsd: null, acw: null, genui: true });
  const now = Date.now();
  const fresh = new Map([['t1', { kind: 'subagent', createdAt: now - 1000 }]]);
  const decide = (slotCompatKey, reuseKey, liveTasks) => decideIdleSlotReuse({ slotCompatKey, reuseKey, wantKeepAlive: true, liveTasks, now });
  const a0 = keyOf(wsA);
  const b0 = keyOf(wsB);
  assert.equal(Object.hasOwn(JSON.parse(a0), 'mcpWs'), false, '代数 0:键与改动前逐字相同');
  assert.equal(decide(a0, keyOf(wsA, 'low'), fresh), 'defer', '对照:只差可延后字段时有新鲜后台任务会延后');
  assert.equal(bumpMcpWorkspaceEpoch(wsA), 1);
  const a1 = keyOf(wsA);
  assert.notEqual(a1, a0);
  assert.equal(JSON.parse(a1).mcpWs, 1);
  assert.equal(decide(a0, a1, fresh), 'close', '代数不同:有新鲜后台任务也关旧开新');
  assert.equal(keyOf(wsB), b0, '别的工作区的键不变');
  assert.equal(withMcpWsEpoch(a0, 1), a1, '改写后与新算的键逐字相等');
  assert.equal(decide(withMcpWsEpoch(a0, 1), a1, new Map()), 'reuse');
  assert.equal(bumpMcpWorkspaceEpoch(`${wsA}${path.sep}`), 2, '同一工作区(尾斜杠)接着加');
  const a2 = keyOf(wsA);
  assert.deepEqual([withMcpWsEpoch(a1, 2), withMcpWsEpoch(a0, 2)], [a2, a2]);
  assert.equal(withMcpWsEpoch(a2, 0), a0, '代数 0 → 不带 mcpWs');
  assert.deepEqual(Object.keys(JSON.parse(withMcpWsEpoch(a0, 3))), [...Object.keys(JSON.parse(a0)), 'mcpWs'], '其余字段与顺序不变');
  for (const bad of ['not json', '[1]', 'null', 7]) assert.equal(withMcpWsEpoch(bad, 1), bad);
  for (const e of [-1, 1.5, '1', null]) assert.equal(withMcpWsEpoch(a0, e), a0);
  assert.equal(bumpMcpWorkspaceEpoch(''), null);
});

await check('C4 注入的 list:idle = 空闲且没被预订且仍能接新回合;不能用的进程不列;markSynced 把该进程的兼容键改成新代数', () => {
  const ws = mkWs(HOME, 'ep-list');
  const keyOf = () => chatCompatKey({ workingDir: ws, effort: 'high', appendSystemPrompt: '', promptSuggestions: false, globalRead: false, dirs: [], maxBudgetUsd: null, acw: null, genui: true });
  const slot = (id, extra = {}) => ({ sessionId: id, cwd: ws, query: { id }, exitCode: null, pumpEnded: false, closing: false, input: { isClosed: () => false }, idle: true, reservedBy: null, compatKey: keyOf(), ...extra });
  const slots = [slot('s-busy', { idle: false }), slot('s-idle'), slot('s-reserved', { reservedBy: 'm1' }), slot('s-closing', { closing: true }), slot('s-exited', { exitCode: 0 })];
  const entries = liveQueryEntries(slots, { sessionId: 's-idle', cwd: ws });
  assert.deepEqual(entries.map((e) => [e.sessionId, e.idle]), [['s-idle', true], ['s-busy', false], ['s-reserved', false]]);
  assert.equal(entries[0].query, slots[1].query);
  const epoch = bumpMcpWorkspaceEpoch(ws);
  assert.notEqual(slots[1].compatKey, keyOf());
  entries[0].markSynced(epoch);
  assert.equal(slots[1].compatKey, keyOf(), '改写后与新算的键逐字相等');
  assert.notEqual(slots[0].compatKey, keyOf(), '其余进程保持过期');
});

for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
console.log(`check-r230-mcp-toggle: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
