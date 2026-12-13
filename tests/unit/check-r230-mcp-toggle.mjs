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
const { createNativeCatalog, cliConfigDir, PROBE_SETTINGS } = await import('../../server/services/native-catalog.js');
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

for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
console.log(`check-r230-mcp-toggle: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
