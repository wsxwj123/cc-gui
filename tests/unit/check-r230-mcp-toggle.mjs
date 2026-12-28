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
let skip = 0;
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`  ok  ${name}`); }
  catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e?.stack?.split('\n').slice(0, 3).join('\n       ') || e}`); }
}
/** 本平台做不了的用例:计为跳过并注明原因,不计为通过。 */
function skipCheck(name, why) { skip += 1; console.log(`  skip ${name}\n       ${why}`); }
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
    isTrusted: async () => true, // r249a:夹具工作区按已信任处理(测的是信任之后的启停与清单行为)
    query: sdk.query,
    execFile: exec?.execFile,
    resolveCli: () => '/fake/claude',
    resolveWorkspace: async (p) => ({ ok: true, real: path.resolve(p), lexical: path.resolve(p) }) /* r243:门禁返回对象 */,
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
// r313: 探测进程在 CLI 版本未知时经 0600 临时文件投递 settings，版本 ≥2.1.358 时经 initialize 传对象；两态统一解包校验内容。
const readSettingsOpt = (s) => (typeof s === 'string' ? JSON.parse(fs.readFileSync(s, 'utf-8')) : s);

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
  assert.deepEqual(r.options.map((o) => readSettingsOpt(o.settings)), wantSettings(60));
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
    assert.deepEqual(c.options.map((o) => readSettingsOpt(o.settings)), wantSettings(want), label);
  }
});

await check('A3 CLAUDE_CONFIG_DIR 是相对路径(配置目录不确定):三类进程的保留天数一律 36500,不读任何个人设置', async () => {
  for (const rel of ['rel-cfg', '~/cfg', './.claude']) {
    const r = await probeThree({ env: () => ({ CLAUDE_CONFIG_DIR: rel }) });
    assert.deepEqual(r.options.map((o) => readSettingsOpt(o.settings)), wantSettings(36500), rel);
    assert.deepEqual(r.readPaths, [], rel);
  }
});

await check('A4 没设或为空:读家目录的 ~/.claude/settings.json(r229 行为不变),配置目录 CFG 不读', async () => {
  for (const env of [{ PATH: '/usr/bin' }, { CLAUDE_CONFIG_DIR: '' }]) {
    const r = await probeThree({ env: () => ({ ...env }) });
    assert.deepEqual(r.options.map((o) => readSettingsOpt(o.settings)), wantSettings(7), JSON.stringify(env));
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
    for (const c of sdk.calls) assert.deepEqual([c.options.env.CLAUDE_CONFIG_DIR, readSettingsOpt(c.options.settings).cleanupPeriodDays], [CFG, 60]);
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
  assert.deepEqual(readSettingsOpt(sdk.calls[0].options.settings).allowedMcpServers, [{ serverName: 'srv-ok_1' }]);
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
  assert.deepEqual(readSettingsOpt(o.settings), { ...PROBE_SETTINGS, allowedMcpServers: [{ serverCommand: ['/opt/user-cmd'] }], cleanupPeriodDays: 30 });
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
  assert.deepEqual(readSettingsOpt(sdk.calls[0].options.settings).allowedMcpServers, [{ serverCommand: ['/opt/s', '--x'] }]);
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
    ['.claude.json 顶层是数组', () => { f.store('[]'); f.mcp({}); }, {}],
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
  // r262 (R230-2): .mcp.json 单独损坏时只清空项目名单并标 projectMcpUnreadable，不牵连 .claude.json；
  // 查不到于 local/user 层的名字仍回 503 STORE_UNREADABLE，已在 user 层的条目照常可读。
  for (const [label, badMcp] of [['.mcp.json 坏掉', '{oops'], ['.mcp.json 顶层是 null', 'null']]) {
    f.store(withEntry);
    f.mcp(badMcp);
    const sdk = makeSdk();
    const { cat } = mk({ sdk, env: () => ({}), home: f.home });
    const st = await cat.readStoredMcpConfig(f.ws);
    assert.equal(st.unreadable, undefined, label);
    assert.equal(st.projectMcpUnreadable, true, label);
    assert.deepEqual(st.projectNames, [], label);
    assert.deepEqual(await cat.allowEntryFor(f.ws, 's.dot'), { serverCommand: ['/opt/s'] }, label);
    const e = await errOf(cat.readMcpTools({ cwd: f.ws, name: 'only.in.project' }));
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
  // r237:effort 不再进兼容键;第二个参数改成 append(仍是可延后字段)
  const keyOf = (ws, append = '') => chatCompatKey({ workingDir: ws, effort: 'high', appendSystemPrompt: append, promptSuggestions: false, globalRead: false, dirs: [], maxBudgetUsd: null, acw: null, genui: true });
  const now = Date.now();
  const fresh = new Map([['t1', { kind: 'subagent', createdAt: now - 1000 }]]);
  const decide = (slotCompatKey, reuseKey, liveTasks) => decideIdleSlotReuse({ slotCompatKey, reuseKey, wantKeepAlive: true, liveTasks, now });
  const a0 = keyOf(wsA);
  const b0 = keyOf(wsB);
  assert.equal(Object.hasOwn(JSON.parse(a0), 'mcpWs'), false, '代数 0:键与改动前逐字相同');
  assert.equal(decide(a0, keyOf(wsA, '对照追加'), fresh), 'defer', '对照:只差可延后字段时有新鲜后台任务会延后');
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

// ── 第 4 项:toggleMcpInWorkspace、readWorkspaceMcpState、invalidateTools(方案 1.1–1.4;接口 2.1、2.2)──
// 命令行写存档由桩模拟(cliWrite:按磁盘当前内容合并,只改这个工作区的停用名单);存档都在临时家目录,env 注入为空(不带 CLAUDE_CONFIG_DIR)。
const TMSG = {
  notFound: '这个工作区的命令行配置里没有这个 MCP 服务器;账号连接器带的服务器要在这个工作区有空闲的运行中会话时才能停用或启用',
  pluginNotFound: '这个工作区的运行中会话里没有这个插件服务器;插件可能已停用或卸载',
  needsSession: '插件带的服务器要在这个工作区有运行中的会话时才能停用或启用;先在这个工作区发一条消息再试',
  sessionsBusy: '这个工作区的会话正在回复;插件带的服务器要等回复结束后才能停用或启用',
  busy: '同时进行的停用或启用过多;稍后重试',
  exited: '命令行进程在操作完成前退出,这个工作区的设置没有改',
  unchanged: '命令行报告已完成,但读到的命令行配置没有变化;状态以重新读取为准',
  unavailable: '找不到可用的 Claude Code 命令行,或命令行没有完成启动',
  timeout: (s) => `操作超时(${s} 秒);状态以重新读取为准`,
};
function toggleFixture(n, disabled = []) {
  const f = storeFixture(`t-${n}`);
  f.store({ mcpServers: { S: stdioEntry('/opt/s') }, projects: { [f.ws]: { disabledMcpServers: disabled } } });
  const file = path.join(f.home, '.claude.json');
  f.disabled = () => JSON.parse(fs.readFileSync(file, 'utf-8')).projects?.[f.ws]?.disabledMcpServers || [];
  f.cliWrite = (name, enabled) => {
    const j = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const p = ((j.projects ||= {})[f.ws] ||= {});
    const set = new Set(p.disabledMcpServers || []);
    if (enabled) set.delete(name); else set.add(name);
    p.disabledMcpServers = [...set];
    fs.writeFileSync(file, JSON.stringify(j));
  };
  return f;
}
/** 开发包桩(中和进程):事件按先后记进 events;toggle 决定回应;close() 后 closeDelayMs 进程才退出;exitAfterMs 到时自行退出。 */
function makeToggleSdk(behavior = () => ({})) {
  const calls = [];
  const dead = new Set();
  const events = [];
  let nextPid = 61000;
  function query({ prompt, options }) {
    const rec = { prompt, options, pid: nextPid += 1 };
    calls.push(rec);
    events.push(`spawn:${rec.pid}`);
    const b = behavior(rec) || {};
    let endIter;
    const iterEnd = new Promise((r) => { endIter = r; });
    const die = () => { if (!dead.has(rec.pid)) { dead.add(rec.pid); events.push(`dead:${rec.pid}`); } endIter(); };
    setImmediate(() => options.onProcessSpawned?.(rec.pid));
    if (b.exitAfterMs !== undefined) setTimeout(die, b.exitAfterMs);
    return {
      initializationResult: () => (b.init ? b.init() : Promise.resolve(INIT)),
      mcpServerStatus: async () => [],
      toggleMcpServer: (name, enabled) => { events.push(`toggle:${rec.pid}`); return b.toggle ? b.toggle(name, enabled) : Promise.resolve(); },
      close: () => { events.push(`close:${rec.pid}`); b.onClose?.(); setTimeout(die, b.closeDelayMs || 0); },
      async* [Symbol.asyncIterator]() { await iterEnd; },
    };
  }
  return { query, calls, dead, events };
}
/** 注入的 list 返回的运行中会话条目:toggle / status 决定回应,markSynced 记进 synced。 */
function fakeSession(id, { idle = true, toggle, status } = {}, events = []) {
  const e = { sessionId: id, idle, synced: [], calls: 0 };
  e.query = {
    toggleMcpServer: (name, enabled) => { e.calls += 1; events.push(`toggle:${id}`); return toggle ? toggle(name, enabled) : Promise.resolve(); },
    mcpServerStatus: () => (status ? status() : Promise.resolve([])),
  };
  e.markSynced = (epoch) => { e.synced.push(epoch); events.push(`synced:${id}:${epoch}`); };
  return e;
}
const triple = (e) => [e?.status, e?.code, e?.message];
const writes = (f, delay = 0) => (n, en) => { setTimeout(() => f.cliWrite(n, en), delay); return new Promise(() => {}); };

await check('D1 会话执行:存档写好即成功,不等回应(回应 5 秒后才来);不起进程;执行者在回应前改成新代数', async () => {
  const f = toggleFixture('d1');
  const sdk = makeToggleSdk();
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  const a = fakeSession('A', { toggle: (n, en) => { setTimeout(() => f.cliWrite(n, en), 30); return new Promise((r) => setTimeout(r, 5000).unref()); } });
  cat.setLiveQueryLookup({ list: () => [a], bumpMcpEpoch: () => 3 });
  const t0 = Date.now();
  const r = await cat.toggleMcpInWorkspace({ cwd: f.ws, sessionId: 'A', name: 'S', enabled: false });
  const ms = Date.now() - t0;
  assert.deepEqual(r, { ok: true, name: 'S', cwd: f.ws, enabled: false });
  assert.ok(ms < 1000, `存档写好后应立即返回,实际 ${ms} ms`);
  assert.deepEqual([f.disabled(), a.calls, a.synced, sdk.calls.length], [['S'], 1, [3], 0]);
});

await check('D2 会话回应成功而存档没变 → 换中和进程一次;中和进程也回应成功而存档没变 → 503 PROBE_CLOSED 乙(两段各等 1 秒),不加代数', async () => {
  const f = toggleFixture('d2');
  const sdk = makeToggleSdk();
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  const a = fakeSession('A');
  let bumps = 0;
  cat.setLiveQueryLookup({ list: () => [a], bumpMcpEpoch: () => { bumps += 1; return 1; } });
  const t0 = Date.now();
  const e = await errOf(cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false }));
  const ms = Date.now() - t0;
  assert.deepEqual(triple(e), [503, 'PROBE_CLOSED', TMSG.unchanged]);
  assert.deepEqual([a.calls, sdk.calls.length, bumps, f.disabled()], [1, 1, 0, []]);
  assert.ok(ms >= 1900 && ms < 4000, `两段各等 1 秒,实际 ${ms} ms`);
});

await check('D3 没有空闲会话 → 中和进程:strictMcpConfig + 空 mcpServers + 三层设置 + 命令行层设置;先回应后关进程,进程退出后才放开队列', async () => {
  const f = toggleFixture('d3');
  const sdk = makeToggleSdk(() => ({ closeDelayMs: 120, toggle: writes(f, 20) }));
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  const busy = fakeSession('B', { idle: false });
  cat.setLiveQueryLookup({ list: () => [busy], bumpMcpEpoch: () => 1 });
  const p1 = cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false }).then((r) => { sdk.events.push('resolved:1'); return r; });
  const p2 = cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'T.dot', enabled: false }).then((r) => { sdk.events.push('resolved:2'); return r; });
  assert.deepEqual([(await p1).ok, (await p2).ok], [true, true]);
  await sleep(250);
  const o = sdk.calls[0].options;
  assert.deepEqual([o.cwd, o.settingSources, o.strictMcpConfig, o.mcpServers, o.persistSession], [f.ws, ['user', 'project', 'local'], true, {}, false]);
  assert.deepEqual(readSettingsOpt(o.settings), { ...PROBE_SETTINGS, cleanupPeriodDays: 30 });
  const [p1id, p2id] = sdk.calls.map((c) => c.pid);
  const at = (s) => sdk.events.indexOf(s);
  assert.ok(at(`toggle:${p1id}`) < at('resolved:1') && at('resolved:1') < at(`close:${p1id}`), sdk.events.join(' '));
  assert.ok(at(`close:${p1id}`) < at(`dead:${p1id}`) && at(`dead:${p1id}`) < at(`spawn:${p2id}`), `第一个进程退出后才放开队列:${sdk.events.join(' ')}`);
  assert.deepEqual([f.disabled(), busy.calls, cat._stats().write], [['S', 'T.dot'], 0, { running: 0, queued: 0 }]);
});

await check('D4 中和进程握手后、存档写好前退出 → 503 PROBE_CLOSED 甲;握手前退出、找不到命令行 → 503 CLI_UNAVAILABLE', async () => {
  const f = toggleFixture('d4');
  const run = (sdk, over = {}) => errOf(mk({ sdk, env: () => ({}), home: f.home, ...over }).cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false }));
  assert.deepEqual(triple(await run(makeToggleSdk(() => ({ exitAfterMs: 80, toggle: () => new Promise(() => {}) })))), [503, 'PROBE_CLOSED', TMSG.exited]);
  assert.deepEqual(triple(await run(makeToggleSdk(() => ({ exitAfterMs: 10, init: () => new Promise(() => {}) })))), [503, 'CLI_UNAVAILABLE', TMSG.unavailable]);
  const sdk3 = makeToggleSdk();
  assert.deepEqual([...triple(await run(sdk3, { resolveCli: () => null })), sdk3.calls.length], [503, 'CLI_UNAVAILABLE', TMSG.unavailable, 0]);
  assert.deepEqual(f.disabled(), []);
});

await check('D5 插件服务器:没有会话 → 409 甲、都在回复 → 409 乙,都不起进程;会话回 Server not found → 404 乙;执行的会话途中退出 → 409 甲', async () => {
  const f = toggleFixture('d5');
  const P = 'plugin:r230plug:plug-srv';
  const sdk = makeToggleSdk();
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  let sessions = [];
  cat.setLiveQueryLookup({ list: () => sessions, bumpMcpEpoch: () => 1 });
  const run = () => errOf(cat.toggleMcpInWorkspace({ cwd: f.ws, name: P, enabled: false }));
  assert.deepEqual(triple(await run()), [409, 'NEEDS_SESSION', TMSG.needsSession]);
  sessions = [fakeSession('B1', { idle: false }), fakeSession('B2', { idle: false })];
  assert.deepEqual(triple(await run()), [409, 'NEEDS_SESSION', TMSG.sessionsBusy]);
  sessions = [fakeSession('A', { toggle: () => Promise.reject(new Error(`Server not found: ${P}`)) })];
  assert.deepEqual(triple(await run()), [404, 'MCP_NOT_FOUND', TMSG.pluginNotFound]);
  sessions = [fakeSession('G', { toggle: () => { setTimeout(() => { sessions = []; }, 30); return new Promise(() => {}); } })];
  assert.deepEqual(triple(await run()), [409, 'NEEDS_SESSION', TMSG.needsSession]);
  assert.deepEqual([sdk.calls.length, f.disabled()], [0, []]);
});

await check('D6 会话回 Server not found / 途中退出 → 换中和进程;中和进程回 Server not found → 404 甲;认不出的报错 → 502 带原文第一行(会话报的不换进程)', async () => {
  const f = toggleFixture('d6');
  let reply = (n) => Promise.reject(new Error(`Server not found: ${n}`));
  const sdk = makeToggleSdk(() => ({ toggle: (n, en) => reply(n, en) }));
  const { cat } = mk({ sdk, env: () => ({}), home: f.home, toggleErrGraceMs: 100 });
  let sessions = [fakeSession('A', { toggle: (n) => Promise.reject(new Error(`Server not found: ${n}`)) })];
  cat.setLiveQueryLookup({ list: () => sessions, bumpMcpEpoch: () => 1 });
  const run = (name) => errOf(cat.toggleMcpInWorkspace({ cwd: f.ws, name, enabled: false }));
  assert.deepEqual([...triple(await run('no-such')), sessions[0].calls, sdk.calls.length], [404, 'MCP_NOT_FOUND', TMSG.notFound, 1, 1]);
  const BEL = String.fromCharCode(7);
  reply = () => Promise.reject(new Error(`MCP server u3 is blocked by${BEL} enterprise managed policy\nsecond line`));
  sessions = [];
  assert.deepEqual(triple(await run('u3')), [502, 'CLI_FAILED', '命令行执行失败:MCP server u3 is blocked by enterprise managed policy']);
  reply = () => Promise.reject(new Error(`\n${'x'.repeat(300)}`));
  assert.deepEqual(triple(await run('u4')), [502, 'CLI_FAILED', `命令行执行失败:${'x'.repeat(200)}`]);
  sessions = [fakeSession('E', { toggle: () => Promise.reject(new Error('boom')) })];
  const before = sdk.calls.length;
  assert.deepEqual([...triple(await run('S')), sdk.calls.length - before], [502, 'CLI_FAILED', '命令行执行失败:boom', 0]);
  reply = (n, en) => { f.cliWrite(n, en); return Promise.resolve(); };
  sessions = [fakeSession('G', { toggle: () => { setTimeout(() => { sessions = []; }, 30); return new Promise(() => {}); } })];
  assert.equal(await run('S'), null, '会话途中退出 → 中和进程完成');
  assert.deepEqual([f.disabled(), sdk.calls.length - before], [['S'], 1]);
});

await check('D7 到总时限:中和进程先关、等它退出,最后回读 —— 关闭时写好 → 200,没写 → 504;会话执行到时限不关会话、回读决定', async () => {
  const f = toggleFixture('d7');
  let onClose = () => {};
  const sdk = makeToggleSdk(() => ({ closeDelayMs: 60, toggle: () => new Promise(() => {}), onClose: () => onClose() }));
  const { cat } = mk({ sdk, env: () => ({}), home: f.home, toggleTimeoutMs: 600 });
  let sessions = [];
  cat.setLiveQueryLookup({ list: () => sessions, bumpMcpEpoch: () => 1 });
  onClose = () => f.cliWrite('S', false);
  const r1 = await cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false });
  sdk.events.push('resolved');
  const pid = sdk.calls[0].pid;
  const at = (s) => sdk.events.indexOf(s);
  assert.equal(r1.ok, true);
  assert.ok(at(`close:${pid}`) < at(`dead:${pid}`) && at(`dead:${pid}`) < at('resolved'), `关进程、进程退出之后才回应:${sdk.events.join(' ')}`);
  onClose = () => {};
  const e2 = await errOf(cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'T', enabled: false }));
  assert.deepEqual(triple(e2), [504, 'CLI_TIMEOUT', TMSG.timeout(1)]);
  const s = fakeSession('A', { toggle: () => new Promise(() => {}) });
  sessions = [s];
  const n = sdk.calls.length;
  const e3 = await errOf(cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'U', enabled: false }));
  assert.deepEqual([...triple(e3), s.calls, sdk.calls.length - n, f.disabled()], [504, 'CLI_TIMEOUT', TMSG.timeout(1), 1, 0, ['S']]);
});

await check('D8 写队列:并发 1;排队已有 5 个时第 6 个 → 429 BUSY;排队中到总时限的移出队列回 504、不执行', async () => {
  const f = toggleFixture('d8');
  const sdk = makeToggleSdk(() => ({ closeDelayMs: 150, toggle: () => new Promise(() => {}) }));
  const { cat } = mk({ sdk, env: () => ({}), home: f.home, toggleTimeoutMs: 600 });
  cat.setLiveQueryLookup({ list: () => [], bumpMcpEpoch: () => 1 });
  const req = (n) => errOf(cat.toggleMcpInWorkspace({ cwd: f.ws, name: n, enabled: false }));
  const first = req('S');
  await sleep(20);
  const queued = ['q1', 'q2', 'q3', 'q4', 'q5'].map(req);
  await sleep(10);
  assert.deepEqual(cat._stats().write, { running: 1, queued: 5 });
  assert.deepEqual(triple(await req('q6')), [429, 'BUSY', TMSG.busy]);
  const errs = await Promise.all(queued);
  assert.deepEqual(errs.map((e) => [e?.status, e?.code]), Array(5).fill([504, 'CLI_TIMEOUT']));
  assert.equal(cat._stats().write.queued, 0, '到时的已移出队列');
  assert.deepEqual(triple(await first), [504, 'CLI_TIMEOUT', TMSG.timeout(1)]);
  await sleep(80);
  assert.deepEqual([sdk.calls.length, cat._stats().write], [1, { running: 0, queued: 0 }], '排队到时的没有执行');
});

await check('D9 成功收尾:代数加一、执行者在回应前改新代数;其余空闲会话在回应之后才调用,成功的改新代数、失败的保持过期,回复中的不调用;只作废这个工作区的工具清单缓存', async () => {
  const f = toggleFixture('d9');
  const ws2 = mkWs(f.home, 'w2');
  const sdk = makeToggleSdk();
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  const events = [];
  const tools = () => Promise.resolve([{ name: 'S', status: 'connected', tools: [{ name: 't1' }] }]);
  const a = fakeSession('A', { toggle: (n, en) => { f.cliWrite(n, en); return Promise.resolve(); }, status: tools }, events);
  const b = fakeSession('B', { status: tools }, events);
  const c = fakeSession('C', { idle: false }, events);
  const x = fakeSession('X', { toggle: () => Promise.reject(new Error('boom')) }, events);
  const o = fakeSession('O', { status: tools }, events);
  const bumps = [];
  cat.setLiveQueryLookup({
    list: ({ cwd }) => (cwd === ws2 ? [o] : [a, b, c, x]),
    bumpMcpEpoch: (cwd) => { bumps.push(cwd); events.push('bump'); return 7; },
  });
  await cat.readMcpTools({ cwd: f.ws, name: 'S' });
  await cat.readMcpTools({ cwd: ws2, name: 'S' });
  assert.equal((await cat.readMcpTools({ cwd: f.ws, name: 'S' })).native.origin, 'cache');
  const r = await cat.toggleMcpInWorkspace({ cwd: f.ws, sessionId: 'A', name: 'S', enabled: false });
  events.push('resolved');
  await sleep(60);
  assert.equal(r.ok, true);
  assert.deepEqual(bumps, [f.ws]);
  const at = (s) => events.indexOf(s);
  assert.ok(at('bump') < at('synced:A:7') && at('synced:A:7') < at('resolved'), events.join(' '));
  assert.ok(at('resolved') < at('toggle:B') && at('resolved') < at('toggle:X'), `其余空闲会话在回应之后才调用:${events.join(' ')}`);
  assert.deepEqual([a.calls, a.synced, b.calls, b.synced, c.calls, x.synced, o.calls], [1, [7], 1, [7], 0, [], 0]);
  assert.equal((await cat.readMcpTools({ cwd: f.ws, name: 'S' })).native.origin, 'session', '这个工作区的工具清单缓存已作废');
  assert.equal((await cat.readMcpTools({ cwd: ws2, name: 'S' })).native.origin, 'cache', '别的工作区不动');
  assert.equal(sdk.calls.length, 0);
});

await check('D10 存档已是目标状态:不发请求、不起进程,直接收尾(代数加一,空闲会话在回应之后同步);插件服务器没有会话也 200', async () => {
  const f = toggleFixture('d10', ['S', 'plugin:p:s']);
  const sdk = makeToggleSdk();
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  const events = [];
  let sessions = [fakeSession('A', {}, events)];
  cat.setLiveQueryLookup({ list: () => sessions, bumpMcpEpoch: () => 4 });
  const r = await cat.toggleMcpInWorkspace({ cwd: f.ws, sessionId: 'A', name: 'S', enabled: false });
  events.push('resolved');
  await sleep(30);
  assert.deepEqual([r.ok, events], [true, ['resolved', 'toggle:A', 'synced:A:4']]);
  sessions = [];
  assert.equal((await cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'plugin:p:s', enabled: false })).ok, true);
  assert.deepEqual([sdk.calls.length, f.disabled()], [0, ['S', 'plugin:p:s']]);
});

await check('D11 读状态:不起进程;停用名单读存档;servers = 存档 local + .mcp.json + 会话给的(剔除 sdk),状态取会话的;会话 1.5 秒不回 → live:false;存档读不出 → 200 带 error', async () => {
  const f = storeFixture('d11');
  f.store(`{"mcpServers":{"U":{"command":"/u"}},"projects":{${JSON.stringify(f.ws)}:{"disabledMcpServers":["U","l.dot","plugin:p:s","U","__proto__"],"mcpServers":{"l.dot":{},"__proto__":{},"constructor":{}}}}}`);
  f.mcp({ mcpServers: { Q: {}, 'l.dot': {} } });
  const sdk = makeToggleSdk();
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  const local = (st = 'unknown') => [{ name: 'l.dot', scope: 'local', status: st }, { name: '__proto__', scope: 'local', status: 'unknown' }, { name: 'constructor', scope: 'local', status: 'unknown' }, { name: 'Q', scope: 'project', status: 'unknown' }];
  assert.deepEqual(await cat.readWorkspaceMcpState({ cwd: f.ws }), { cwd: f.ws, live: false, disabled: ['U', 'l.dot', 'plugin:p:s', '__proto__'], servers: local(), error: null });
  const statuses = [
    { name: 'U', status: 'disabled', scope: 'user', source: 'user' }, { name: 'l.dot', status: 'connected', scope: 'local' },
    { name: 'plugin:p:s', status: 'disabled', scope: 'dynamic', source: 'plugin' }, { name: 'sdk-srv', status: 'connected', source: 'sdk' }, { name: 'w', status: 'weird' },
  ];
  const fromSession = [{ name: 'U', scope: 'user', status: 'disabled' }, { name: 'plugin:p:s', scope: 'dynamic', status: 'disabled' }, { name: 'w', scope: null, status: 'unknown' }];
  cat.setLiveQueryLookup({ list: () => [fakeSession('B', { idle: false, status: () => Promise.resolve(statuses) })] });
  const r1 = await cat.readWorkspaceMcpState({ cwd: f.ws, sessionId: 'B' });
  assert.deepEqual([r1.live, r1.servers], [true, [...local('connected'), ...fromSession]]);
  cat.setLiveQueryLookup({ list: () => [fakeSession('H', { status: () => new Promise(() => {}) })] });
  const t0 = Date.now();
  const r2 = await cat.readWorkspaceMcpState({ cwd: f.ws });
  const ms = Date.now() - t0;
  assert.deepEqual([r2.live, r2.servers], [false, local()]);
  assert.ok(ms >= 1400 && ms < 2500, `会话不回时等 1.5 秒,实际 ${ms} ms`);
  cat.setLiveQueryLookup({ list: () => [fakeSession('R', { status: () => Promise.reject(new Error('closed')) })] });
  assert.equal((await cat.readWorkspaceMcpState({ cwd: f.ws })).live, false);
  f.store('{broken');
  cat.setLiveQueryLookup({ list: () => [fakeSession('B', { status: () => Promise.resolve(statuses) })] });
  const r3 = await cat.readWorkspaceMcpState({ cwd: f.ws });
  const onlySession = [fromSession[0], { name: 'l.dot', scope: 'local', status: 'connected' }, ...fromSession.slice(1)];
  assert.deepEqual([r3.live, r3.disabled, r3.servers, r3.error], [true, [], onlySession, { code: 'STORE_UNREADABLE', message: MSG.store }]);
  const bad = async (args) => triple(await errOf(cat.readWorkspaceMcpState(args)));
  assert.deepEqual(await bad({}), [400, 'INVALID_INPUT', '缺少工作区路径(cwd)']);
  assert.deepEqual(await bad({ cwd: 'rel/w' }), [400, 'INVALID_INPUT', '工作区路径不可用']);
  assert.deepEqual(await bad({ cwd: path.join(f.ws, 'nope') }), [400, 'INVALID_INPUT', '工作区路径不可用']);
  assert.equal(sdk.calls.length, 0, '读状态不起进程');
});

await check('D12 入参:名字不合规 / 缺 cwd / cwd 不可用 / enabled 不是布尔 → 400(先名字、再 cwd、后 enabled);存档读不出 → 503,不调会话、不起进程;__proto__、constructor 按普通名字停用 / 启用', async () => {
  const f = toggleFixture('d12', ['constructor']);
  const sdk = makeToggleSdk(() => ({ toggle: (n, en) => { f.cliWrite(n, en); return Promise.resolve(); } }));
  const { cat } = mk({ sdk, env: () => ({}), home: f.home });
  const a = fakeSession('A', { idle: false });
  cat.setLiveQueryLookup({ list: () => [a], bumpMcpEpoch: () => 1 });
  const bad = async (args) => triple(await errOf(cat.toggleMcpInWorkspace(args)));
  const NAME = [400, 'INVALID_INPUT', 'MCP 服务器名不合规'];
  for (const name of ['a;b', 'x'.repeat(129), '', 42, undefined]) assert.deepEqual(await bad({ cwd: f.ws, name, enabled: false }), NAME);
  assert.deepEqual(await bad({ cwd: 'rel', name: 'a;b', enabled: 1 }), NAME, '先查名字');
  assert.deepEqual(await bad({ name: 'S', enabled: 1 }), [400, 'INVALID_INPUT', '缺少工作区路径(cwd)']);
  for (const cwd of ['rel/w', path.join(f.ws, 'nope'), ['x']]) assert.deepEqual(await bad({ cwd, name: 'S', enabled: 1 }), [400, 'INVALID_INPUT', '工作区路径不可用']);
  for (const enabled of ['false', 0, null, undefined]) assert.deepEqual(await bad({ cwd: f.ws, name: 'S', enabled }), [400, 'INVALID_INPUT', 'enabled 必须是 true 或 false']);
  assert.deepEqual((await cat.toggleMcpInWorkspace({ cwd: f.ws, name: '__proto__', enabled: false })).ok, true);
  assert.deepEqual((await cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'constructor', enabled: true })).ok, true);
  assert.deepEqual(f.disabled(), ['__proto__']);
  const g = toggleFixture('d12b');
  g.store('{broken');
  const sdk2 = makeToggleSdk();
  const t = mk({ sdk: sdk2, env: () => ({}), home: g.home });
  const s = fakeSession('S1');
  t.cat.setLiveQueryLookup({ list: () => [s] });
  const e = await errOf(t.cat.toggleMcpInWorkspace({ cwd: g.ws, name: 'S', enabled: false }));
  assert.deepEqual([...triple(e), s.calls, sdk2.calls.length], [503, 'STORE_UNREADABLE', MSG.store, 0, 0]);
});

await check('D13 并发的开关按调用顺序进写队列:先调用的路径检查后完成,执行顺序仍是调用顺序、最后状态是最后一次操作;路径无效的不等前面的请求(r243 开发交回后定案第 4 条)', async () => {
  const f = toggleFixture('d13');
  const order = [];
  const a = fakeSession('A', { toggle: (n, en) => { order.push(`${n}:${en}`); f.cliWrite(n, en); return Promise.resolve(); } });
  const DENIED = path.join(f.ws, 'denied');
  let releaseFirst;
  const firstHeld = new Promise((r) => { releaseFirst = r; });
  let gateCalls = 0;
  // 注入的路径检查:第 1 次调用(第 1 个请求的)等测试放行;DENIED 判不通过;其余立即通过
  const resolveWorkspace = async (p) => {
    gateCalls += 1;
    if (gateCalls === 1) await firstHeld;
    return p === DENIED ? { ok: false, status: 403 } : { ok: true, real: path.resolve(p), lexical: path.resolve(p) };
  };
  const { cat } = mk({ sdk: makeToggleSdk(), env: () => ({}), home: f.home, resolveWorkspace });
  cat.setLiveQueryLookup({ list: () => [a], bumpMcpEpoch: () => 1 });
  // 第 2 个请求的路径检查(门禁之后 stat 工作区)返回时才放行第 1 个:包一层 fs.promises.stat 看它返回,不靠计时
  const origStat = fs.promises.stat;
  let secondChecked;
  const secondDone = new Promise((r) => { secondChecked = r; });
  fs.promises.stat = async function statSpy(...args) {
    const st = await origStat.apply(this, args);
    if (path.resolve(String(args[0])) === path.resolve(f.ws)) secondChecked();
    return st;
  };
  try {
    const p1 = cat.toggleMcpInWorkspace({ cwd: f.ws, sessionId: 'A', name: 'S', enabled: false });
    const p2 = cat.toggleMcpInWorkspace({ cwd: f.ws, sessionId: 'A', name: 'S', enabled: true });
    const deniedErr = await errOf(cat.toggleMcpInWorkspace({ cwd: DENIED, sessionId: 'A', name: 'S', enabled: false }));
    assert.deepEqual(triple(deniedErr), [400, 'INVALID_INPUT', '工作区路径不可用'], '路径无效的不等第 1 个请求');
    assert.equal(await Promise.race([secondDone.then(() => 'checked'), sleep(5000).then(() => 'stuck')]), 'checked', '夹具自检:第 2 个的路径检查已做完');
    releaseFirst();
    assert.deepEqual([(await p1).ok, (await p2).ok], [true, true]);
  } finally { fs.promises.stat = origStat; releaseFirst(); }
  assert.deepEqual(order, ['S:false', 'S:true'], '执行顺序 = 调用顺序');
  assert.deepEqual(f.disabled(), [], '最后状态 = 最后一次操作(启用)');
});

// ── 安全修复(审计「重要 1」):工作区 .mcp.json 与命令行配置 .claude.json 只读普通文件、限量;读存档以剩余时限为上限 ──
// 特殊文件:指向 /dev/zero 的符号链接、命名管道(mkfifo,win32 跳过)、超过上限的普通文件。卡住的调用由外层时限判失败。
const { execFileSync, spawnSync } = await import('node:child_process');
const { XS_TOOLS_SERVER } = await import('../../server/services/xsession-tools.js');
const POSIX = process.platform !== 'win32';
const HUNG = Symbol('hung');
const within = (p, ms) => { let t; return Promise.race([p, new Promise((r) => { t = setTimeout(() => r(HUNG), ms); })]).finally(() => clearTimeout(t)); };
// 改动前打开命名管道的读端会一直等写端:用非阻塞方式开一次写端放它走(没有读端在等时打开失败,忽略)
const releaseFifo = (p) => { try { fs.closeSync(fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); } catch { /* 没有在等的读端 */ } };
// 合法 JSON 后面补空格到 size 字节:改动前能整份读出、解析成功
const padJson = (file, obj, size) => { const head = Buffer.from(JSON.stringify(obj)); fs.writeFileSync(file, Buffer.concat([head, Buffer.alloc(size - head.length, 0x20)])); };
const SPECIAL = [
  ['指向 /dev/zero 的符号链接', 'zero', POSIX, (p) => fs.symlinkSync('/dev/zero', p)],
  ['命名管道', 'fifo', POSIX, (p) => execFileSync('mkfifo', [p])],
  ['2 MiB 的普通文件', 'big', true, (p) => padJson(p, { mcpServers: { P: stdioEntry('/opt/p') } }, 2 * 1024 * 1024)],
];
/** 不注入 readFile:用取数层默认的读法(与生产相同)。 */
function mkReal({ sdk, home, ...over }) {
  return createNativeCatalog({
    isTrusted: async () => true, // r249a:同上
    query: sdk.query, resolveCli: () => '/fake/claude', resolveWorkspace: async (p) => ({ ok: true, real: path.resolve(p), lexical: path.resolve(p) }) /* r243:门禁返回对象 */, env: () => ({}),
    home: () => home, neutralDir: () => NEUTRAL, platform: 'darwin',
    killTree: (pid) => { sdk.dead.add(pid); return true; }, alive: (pid) => !sdk.dead.has(pid), closeGraceMs: 50, ...over,
  });
}

await check('E0 readRegularFileCapped / readRegularFileCappedSync:普通文件与 readFile 结果相同、恰好等于上限可读;不存在原样抛 ENOENT;超过上限、目录、指向 /dev/zero 的符号链接、命名管道立即报错', async () => {
  const rc = await import('../../server/utils/read-capped.js');
  assert.deepEqual([typeof rc.readRegularFileCapped, typeof rc.readRegularFileCappedSync, rc.MCP_JSON_MAX_BYTES], ['function', 'function', 1024 * 1024]);
  const dir = path.join(ROOT, 'e0');
  fs.mkdirSync(dir, { recursive: true });
  const txt = path.join(dir, 'a.json');
  fs.writeFileSync(txt, `${String.fromCharCode(0xFEFF)}{"a":"中文 r230"}`);
  const size = fs.statSync(txt).size;
  const zero = path.join(dir, 'zero.json');
  const fifo = path.join(dir, 'fifo.json');
  if (POSIX) { fs.symlinkSync('/dev/zero', zero); execFileSync('mkfifo', [fifo]); }
  for (const read of [rc.readRegularFileCapped, (f, m) => rc.readRegularFileCappedSync(f, m)]) {
    assert.equal(await read(txt, 1024), fs.readFileSync(txt, 'utf-8'));
    assert.equal(await read(txt, size), fs.readFileSync(txt, 'utf-8'), '恰好等于上限');
    await assert.rejects(async () => read(txt, size - 1), { code: 'EFBIG' });
    await assert.rejects(async () => read(path.join(dir, 'nope.json'), 10), { code: 'ENOENT' });
    await assert.rejects(async () => read(dir, 10), (e) => e?.code && e.code !== 'ENOENT');
    if (!POSIX) continue;
    for (const p of [zero, fifo]) {
      const t0 = Date.now();
      await assert.rejects(async () => read(p, 1024 * 1024), { code: 'ENOTREG' });
      assert.ok(Date.now() - t0 < 500, `${path.basename(p)} 立即报错`);
    }
  }
});

for (const [label, tag, runs, make] of SPECIAL) {
  const name = `E1 工作区 .mcp.json 是${label}:读状态在时限内降级标 projectMcpUnreadable 而不牵连 .claude.json，停用 .claude.json 服务器照常完成且不爆内存`;
  if (!runs) { skipCheck(name, `跳过(不计为通过):Windows 上建不了${label}`); continue; }
  await check(name, async () => {
    const f = toggleFixture(`e1-${tag}`);
    const mcpFile = path.join(f.ws, '.mcp.json');
    make(mcpFile);
    const sdk = makeToggleSdk(() => ({ toggle: (n, en) => { f.cliWrite(n, en); return Promise.resolve(); } }));
    const cat = mkReal({ sdk, home: f.home });
    cat.setLiveQueryLookup({ list: () => [], bumpMcpEpoch: () => 1 });
    // 改动前读 /dev/zero 要约 200 毫秒、多占约 650 MB 内存才报错:时长分不出来,另看内存增量
    const rss0 = process.memoryUsage().rss;
    try {
      let t0 = Date.now();
      const st = await within(cat.readWorkspaceMcpState({ cwd: f.ws }), 3000);
      assert.notEqual(st, HUNG, '读状态卡住');
      assert.ok(Date.now() - t0 < 1000, `读状态用了 ${Date.now() - t0} 毫秒`);
      assert.deepEqual([st.error, st.projectMcpUnreadable, st.disabled], [null, true, []]);
      t0 = Date.now();
      const ok = await within(cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false }), 3000);
      assert.notEqual(ok, HUNG, '停用卡住');
      assert.ok(Date.now() - t0 < 1000, `停用用了 ${Date.now() - t0} 毫秒`);
      assert.equal(ok?.ok, true);
      assert.deepEqual(f.disabled(), ['S']);
      assert.ok(process.memoryUsage().rss - rss0 < 200 * 1024 * 1024, `内存多占 ${Math.round((process.memoryUsage().rss - rss0) / 1048576)} MB`);
      await sleep(20);
      assert.deepEqual(cat._stats().write, { running: 0, queued: 0 });
      fs.rmSync(mcpFile);
      fs.writeFileSync(mcpFile, '{}');
      const ok2 = await within(cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: true }), 3000);
      assert.equal(ok2?.ok, true);
      assert.deepEqual(f.disabled(), []);
    } finally { if (tag === 'fifo') releaseFifo(mcpFile); }
  });
}

await check('E2 命令行配置 .claude.json 超过 64 MiB:按读不出处理(读状态带 STORE_UNREADABLE,停用 503,不起进程)', async () => {
  const f = toggleFixture('e2');
  const file = path.join(f.home, '.claude.json');
  padJson(file, { mcpServers: { S: stdioEntry('/opt/s') }, projects: { [f.ws]: { disabledMcpServers: [] } } }, 64 * 1024 * 1024 + 1);
  const sdk = makeToggleSdk();
  const cat = mkReal({ sdk, home: f.home });
  cat.setLiveQueryLookup({ list: () => [], bumpMcpEpoch: () => 1 });
  try {
    const st = await cat.readWorkspaceMcpState({ cwd: f.ws });
    assert.deepEqual([st.error?.code, st.disabled], ['STORE_UNREADABLE', []]);
    const e = await errOf(cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false }));
    assert.deepEqual([...triple(e), sdk.calls.length], [503, 'STORE_UNREADABLE', MSG.store, 0]);
  } finally { fs.rmSync(file, { force: true }); }
});

await check('E3 读存档卡住(注入的慢读取):停用到剩余时限回 504、读状态到时限带 STORE_UNREADABLE;挂起期间连续请求合并为 1 次底层读取,写锁已释放,释放挂起恢复后停用照常完成', async () => {
  const f = toggleFixture('e3');
  let hang = true;
  let hungReads = 0;
  const pendingRejects = [];
  const readFile = (file) => {
    if (hang && file.endsWith('.claude.json')) {
      hungReads += 1;
      return new Promise((_, reject) => { pendingRejects.push(reject); });
    }
    return fs.promises.readFile(file, 'utf-8');
  };
  const sdk = makeToggleSdk(() => ({ toggle: (n, en) => { f.cliWrite(n, en); return Promise.resolve(); } }));
  const { cat } = mk({ sdk, env: () => ({}), home: f.home, readFile, toggleTimeoutMs: 600, toggleRecheckMs: 100, stateTimeoutMs: 200 });
  cat.setLiveQueryLookup({ list: () => [], bumpMcpEpoch: () => 1 });
  let t0 = Date.now();
  const e = await within(errOf(cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false })), 3000);
  assert.notEqual(e, HUNG, '停用卡住');
  assert.deepEqual([...triple(e), sdk.calls.length], [504, 'CLI_TIMEOUT', TMSG.timeout(1), 0]);
  assert.ok(Date.now() - t0 < 1500, `停用用了 ${Date.now() - t0} 毫秒`);
  t0 = Date.now();
  const st = await within(cat.readWorkspaceMcpState({ cwd: f.ws }), 3000);
  assert.notEqual(st, HUNG, '读状态卡住');
  assert.ok(Date.now() - t0 < 1000, `读状态用了 ${Date.now() - t0} 毫秒`);
  assert.deepEqual([st.error?.code, st.disabled], ['STORE_UNREADABLE', []]);
  assert.equal(hungReads, 1, '挂起期间连续请求合并为 1 次底层读取');
  await sleep(20);
  assert.deepEqual(cat._stats().write, { running: 0, queued: 0 });
  hang = false;
  for (const reject of pendingRejects.splice(0)) reject(Object.assign(new Error('EIO: hung read released'), { code: 'EIO' }));
  const ok = await within(cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false }), 3000);
  assert.equal(ok?.ok, true);
  assert.deepEqual(f.disabled(), ['S']);
});

await check('E4 发出请求后回读存档卡住:每次回读以剩余时限为上限,到时 504;中和进程照常关闭,写锁释放', async () => {
  const f = toggleFixture('e4');
  let reads = 0;
  const readFile = (file) => (file.endsWith('.claude.json') && (reads += 1) > 1 ? new Promise(() => {}) : fs.promises.readFile(file, 'utf-8'));
  const sdk = makeToggleSdk(() => ({ toggle: () => new Promise(() => {}) }));
  const { cat } = mk({ sdk, env: () => ({}), home: f.home, readFile, toggleTimeoutMs: 600, toggleRecheckMs: 100 });
  cat.setLiveQueryLookup({ list: () => [], bumpMcpEpoch: () => 1 });
  const t0 = Date.now();
  const e = await within(errOf(cat.toggleMcpInWorkspace({ cwd: f.ws, name: 'S', enabled: false })), 3000);
  assert.notEqual(e, HUNG, '停用卡住');
  assert.deepEqual([...triple(e), sdk.calls.length], [504, 'CLI_TIMEOUT', TMSG.timeout(1), 1]);
  assert.ok(Date.now() - t0 < 1500, `停用用了 ${Date.now() - t0} 毫秒`);
  await sleep(50);
  assert.deepEqual([sdk.dead.has(sdk.calls[0].pid), cat._stats().write], [true, { running: 0, queued: 0 }]);
});

await check('E5 shadowingXsServerScopes:工作区 .mcp.json 是命名管道或超过 1 MiB 时立即返回,按有算且不再往上找;JSON 写坏照旧往上找;普通文件声明了同名服务仍报「项目」', async () => {
  const X = path.join(PROC_HOME, 'xs');
  const decl = JSON.stringify({ mcpServers: { [XS_TOOLS_SERVER]: { command: 'x' } } });
  const cases = {};
  const at = (k, inner, outer) => {
    const d = path.join(X, k, 'a');
    fs.mkdirSync(d, { recursive: true });
    if (outer) fs.writeFileSync(path.join(X, k, '.mcp.json'), outer);
    inner(path.join(d, '.mcp.json'));
    cases[k] = d;
  };
  at('plain', (p) => fs.writeFileSync(p, decl));
  at('broken', (p) => fs.writeFileSync(p, '{broken'), decl);
  at('brokenAlone', (p) => fs.writeFileSync(p, '{broken'));
  at('big', (p) => padJson(p, JSON.parse(decl), 2 * 1024 * 1024));
  if (POSIX) {
    at('fifo', (p) => execFileSync('mkfifo', [p]), decl);
    at('fifoAlone', (p) => execFileSync('mkfifo', [p]));
  }
  // 同步读命名管道会卡死整个事件循环:放进子进程跑,外层 20 秒时限
  const outFile = path.join(ROOT, 'e5-out.json');
  const xsUrl = new URL('../../server/services/xsession.js', import.meta.url).href;
  const script = `const { shadowingXsServerScopes } = await import(${JSON.stringify(xsUrl)});
const fs = await import('node:fs');
const out = {};
for (const [k, d] of Object.entries(JSON.parse(process.env.R230_XS_CASES))) {
  const t0 = Date.now();
  out[k] = { scopes: shadowingXsServerScopes(d, { managedPath: process.env.R230_XS_MANAGED }), ms: Date.now() - t0 };
}
fs.writeFileSync(process.env.R230_XS_OUT, JSON.stringify(out));
process.exit(0);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, HOME: PROC_HOME, USERPROFILE: PROC_HOME, R230_XS_CASES: JSON.stringify(cases), R230_XS_MANAGED: path.join(ROOT, 'no-managed.json'), R230_XS_OUT: outFile },
    encoding: 'utf8', timeout: 20000,
  });
  for (const k of ['fifo', 'fifoAlone']) if (cases[k]) releaseFifo(path.join(cases[k], '.mcp.json'));
  assert.equal(r.status, 0, `子进程没有正常结束(信号 ${r.signal}):${String(r.stderr).slice(-300)}`);
  const out = JSON.parse(fs.readFileSync(outFile, 'utf-8'));
  for (const [k, v] of Object.entries(out)) assert.ok(v.ms < 500, `${k} 用了 ${v.ms} 毫秒`);
  assert.ok(out.plain.scopes.includes('项目') && out.broken.scopes.includes('项目'), JSON.stringify(out));
  // 不是普通文件或超过上限:命令行可能照样读得出(超过上限的合法文件),按有算并停止往上找;JSON 写坏照旧往上找,单独在工作区时为「没有」
  const SPECIAL_SCOPE = '项目(.mcp.json 不是普通文件或超过上限,按有算)';
  assert.deepEqual(out.brokenAlone.scopes, [], `JSON 写坏且上级没有:没有 ${JSON.stringify(out)}`);
  assert.deepEqual(out.big.scopes, [SPECIAL_SCOPE], '超过 1 MiB:按有算');
  if (POSIX) {
    assert.deepEqual(out.fifo.scopes, [SPECIAL_SCOPE], '命名管道:按有算,不再往上读外层的普通文件');
    assert.deepEqual(out.fifoAlone.scopes, [SPECIAL_SCOPE], '命名管道单独在工作区:按有算');
  }
});

// ── 安全修复(审计「建议 3」):查看工具时界面停用表只认自有属性 ──
await check('F1 GET /api/mcp/:name/tools:名字是 __proto__、constructor 且已连接时返回工具列表、enabled 全为 true,不报 500;普通名字照旧按界面停用表', async () => {
  const { default: express } = await import('express');
  const { default: mcpRouter } = await import('../../server/routes/mcp.js');
  const { setLiveQueryLookup } = await import('../../server/services/native-catalog.js');
  const ws = path.join(PROC_HOME, 'work', 'f1');
  fs.mkdirSync(ws, { recursive: true });
  // r249a:工具清单接口在工作区未信任时回 403;夹具工作区是这里新建的,先记成已信任(只写 CC-GUI 自己的记录)
  await (await import('./helpers/pretrust.mjs')).pretrustInProcess(ws);
  put(path.join(PROC_HOME, '.claude', 'gui', 'disabled-mcp-tools.json'), JSON.stringify({ srv: ['t1'] }));
  const names = ['__proto__', 'constructor', 'srv'];
  const status = async () => names.map((name) => ({ name, status: 'connected', tools: [{ name: 't1' }, { name: 't2' }] }));
  setLiveQueryLookup({ list: () => [{ sessionId: 'F1', idle: true, query: { mcpServerStatus: status } }], bumpMcpEpoch: () => null });
  const app = express();
  app.use('/api', mcpRouter);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const got = [];
    for (const name of names) {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api/mcp/${encodeURIComponent(name)}/tools?cwd=${encodeURIComponent(ws)}`);
      const body = await r.json();
      got.push([name, r.status, body.status, Array.isArray(body.tools) ? body.tools.map((t) => `${t.name}:${t.enabled}`) : body]);
    }
    assert.deepEqual(got, [
      ['__proto__', 200, 'connected', ['t1:true', 't2:true']],
      ['constructor', 200, 'connected', ['t1:true', 't2:true']],
      ['srv', 200, 'connected', ['t1:false', 't2:true']],
    ], JSON.stringify(got));
  } finally {
    server.close();
    setLiveQueryLookup({ list: () => [], bumpMcpEpoch: () => null });
  }
});

for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
console.log(`check-r230-mcp-toggle: ${pass} passed, ${fail} failed${skip ? `, ${skip} skipped` : ''}`);
process.exit(fail ? 1 : 0);
