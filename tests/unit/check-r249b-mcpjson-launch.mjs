// r249b:起命令行处带上 .mcp.json 拦截名单(接口第 2 节「哪些服务器启动」)。
// · chatCompatKey:名单进兼容键(排在 mcpWs 之前),为空时键与改动前逐字相同;withMcpWsEpoch 改代数时名单保留。
// · bgHookSettings:名单并进后台派发的同一个设置文件,为空时内容与改动前逐字相同。
// · 带名单的临时设置文件(接口 3.3):独占创建、0600;写不出时起会话、后台派发都不起命令行。
// 用 node:test 写;直接 `node tests/unit/check-r249b-mcpjson-launch.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249b-launch-')));
process.env.HOME = path.join(ROOT, 'home');
process.env.USERPROFILE = process.env.HOME;
fs.mkdirSync(path.join(process.env.HOME, '.claude'), { recursive: true });
const { chatCompatKey, withMcpWsEpoch, writeSessionSettingsLayer, jsonArgsToTempFiles } = await import('../../server/routes/chat.js');
const { bgHookSettings, writeBgHookSettings } = await import('../../server/utils/bg-hook-settings.js');

const base = { workingDir: path.join(ROOT, 'ws'), appendSystemPrompt: '', promptSuggestions: false, globalRead: false, dirs: [], maxBudgetUsd: null, acw: null, genui: true };

test('chatCompatKey:名单为空或不给时键相同;名单不同键不同;mjOff 排在 mcpWs 之前', () => {
  const k0 = chatCompatKey(base);
  assert.equal(chatCompatKey({ ...base, mjOff: [] }), k0);
  const kb = chatCompatKey({ ...base, mjOff: ['b'] });
  const kab = chatCompatKey({ ...base, mjOff: ['a', 'b'] });
  assert.notEqual(kb, k0);
  assert.notEqual(kab, kb);
  assert.deepEqual(JSON.parse(kab).mjOff, ['a', 'b']);
  const withEpoch = withMcpWsEpoch(kab, 3);
  const keys = Object.keys(JSON.parse(withEpoch));
  assert.deepEqual(keys.slice(-2), ['mjOff', 'mcpWs']);
  assert.equal(withMcpWsEpoch(withEpoch, 0), kab);
  // 名单读不全:mjNone 进键(为 false 时不出现),也排在 mcpWs 之前
  assert.equal(chatCompatKey({ ...base, mjNone: false }), k0);
  const kn = chatCompatKey({ ...base, mjOff: ['a'], mjNone: true });
  assert.notEqual(kn, chatCompatKey({ ...base, mjOff: ['a'] }));
  assert.deepEqual(Object.keys(JSON.parse(withMcpWsEpoch(kn, 2))).slice(-3), ['mjOff', 'mjNone', 'mcpWs']);
});

test('bgHookSettings:名单非空时并进设置、文件名随之变化;为空时与改动前逐字相同', () => {
  const args = { mode: 'default', port: 7881, node: '/usr/bin/node', script: '/x/hook.mjs', waitMs: 1000, dir: ROOT, platform: 'darwin' };
  const plain = bgHookSettings(args);
  assert.deepEqual(bgHookSettings({ ...args, disabledMcpjsonServers: [] }), plain);
  assert.deepEqual(Object.keys(JSON.parse(plain.text)), ['hooks']);
  const off = bgHookSettings({ ...args, disabledMcpjsonServers: ['a', 'my.srv x'] });
  assert.deepEqual(JSON.parse(off.text).disabledMcpjsonServers, ['a', 'my.srv x']);
  assert.deepEqual(JSON.parse(off.text).hooks, JSON.parse(plain.text).hooks);
  assert.notEqual(off.file, plain.file);
  // 空字符串是合法的服务器名,照样拦;只去掉非字符串
  assert.deepEqual(JSON.parse(bgHookSettings({ ...args, disabledMcpjsonServers: ['', 'a', 1, null] }).text).disabledMcpjsonServers, ['', 'a']);
  assert.deepEqual(JSON.parse(bgHookSettings({ ...args, disabledMcpjsonServers: [''] }).text).disabledMcpjsonServers, ['']);
  assert.deepEqual(bgHookSettings({ ...args, disabledMcpjsonServers: [1, null] }), plain);
});

const canChmodDeny = process.platform !== 'win32' && process.getuid?.() !== 0;
const acw = { env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000' }, autoCompactWindow: 900000 };
const list = { disabledMcpjsonServers: ['a'] };

test('writeSessionSettingsLayer:独占创建、0600;带名单写不出 → CLI_SETTINGS_WRITE_FAILED、不留文件;只有压缩联动时写不出照旧不报错', () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'layer-'));
  assert.deepEqual(writeSessionSettingsLayer({}, { dir }), { file: null, error: null });
  assert.deepEqual(fs.readdirSync(dir), []);
  const ok = writeSessionSettingsLayer({ acw, mcpjsonLayer: { disabledMcpjsonServers: ['a', ''] } }, { dir });
  assert.equal(ok.error, null);
  assert.equal(path.dirname(ok.file), dir);
  assert.deepEqual(JSON.parse(fs.readFileSync(ok.file, 'utf8')), { ...acw, disabledMcpjsonServers: ['a', ''] });
  if (process.platform !== 'win32') assert.equal(fs.statSync(ok.file).mode & 0o777, 0o600);
  const seen = [];
  writeSessionSettingsLayer({ mcpjsonLayer: list }, { dir, write: (f, t, o) => { seen.push(o); fs.writeFileSync(f, t, o); } });
  assert.deepEqual(seen.map((o) => [o.flag, o.mode]), [['wx', 0o600]], '同名已存在即失败、不跟随预先放好的链接');
  if (canChmodDeny) {
    const ro = fs.mkdtempSync(path.join(ROOT, 'ro-'));
    fs.chmodSync(ro, 0o500);
    try {
      const bad = writeSessionSettingsLayer({ acw, mcpjsonLayer: list }, { dir: ro });
      assert.equal(bad.file, null);
      assert.equal(bad.error?.code, 'CLI_SETTINGS_WRITE_FAILED');
      assert.deepEqual(writeSessionSettingsLayer({ acw }, { dir: ro }), { file: null, error: null });
      assert.deepEqual(fs.readdirSync(ro), []);
    } finally { fs.chmodSync(ro, 0o700); }
  }
  // 写到一半失败(磁盘满):报错,写了一半的文件删掉
  const half = fs.mkdtempSync(path.join(ROOT, 'half-'));
  const r = writeSessionSettingsLayer({ mcpjsonLayer: list }, { dir: half, write: (f) => { fs.writeFileSync(f, '{"disab'); throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } });
  assert.equal(r.error?.code, 'CLI_SETTINGS_WRITE_FAILED');
  assert.match(r.error.message, /ENOSPC/);
  assert.deepEqual(fs.readdirSync(half), []);
});

test('起会话:名单文件写不出(回退分支)与 initialize 握手未确认(新分支)均失败闭合并具互斥不变量断言(源码守卫)', () => {
  const src = fs.readFileSync(new URL('../../server/routes/chat.js', import.meta.url), 'utf8');
  const i = src.indexOf('sessionSettings = writeSessionSettingsLayer({ acw, mcpjsonLayer, permissionsLayer });');
  const j = src.indexOf('if (sessionSettings.error) throw sessionSettings.error;');
  const k = src.indexOf('q = startQuery();', j);
  assert.ok(i > 0 && j > i && k > j, '回退分支先写文件,再在起进程前抛出');
  assert.equal(src.slice(j, k).split('\n').length, 2, '抛出与起进程之间没有别的语句');
  assert.match(src.slice(src.lastIndexOf('try {', j), j), /^try \{\s*$/);
  assert.match(src.slice(k, k + 1500), /code: 'CHAT_START_FAILED'/);
  // r313:initialize 投递分支的 fail-closed 与互斥不变量守卫同样必须存在
  assert.match(src, /options\.settings !== undefined && options\.extraArgs\?\.settings !== undefined/);
  assert.match(src, /requireSettingsApplied && r\?\.settings_applied !== true/);
  assert.match(src, /requireMcpApplied && r\?\.mcp_servers_applied !== true/);
  assert.match(src, /abortInitVerifyFailure/);
});

test('writeBgHookSettings:临时文件独占创建、0600、名字带随机数(同内容并发写不撞名);目录不可写时抛错,不留临时文件', async () => {
  const args = { mode: 'default', port: 7881, node: '/usr/bin/node', script: '/x/hook.mjs', waitMs: 1000, platform: 'darwin', disabledMcpjsonServers: ['a'] };
  const dir = fs.mkdtempSync(path.join(ROOT, 'bg-'));
  const s = bgHookSettings({ ...args, dir });
  const [f1, f2] = await Promise.all([writeBgHookSettings(s), writeBgHookSettings(s)]);
  assert.deepEqual([f1, f2], [s.file, s.file]);
  assert.equal(fs.readFileSync(s.file, 'utf8'), s.text);
  if (process.platform !== 'win32') assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
  if (canChmodDeny) {
    const ro = fs.mkdtempSync(path.join(ROOT, 'bg-ro-'));
    fs.chmodSync(ro, 0o500);
    try {
      await assert.rejects(writeBgHookSettings(bgHookSettings({ ...args, dir: ro })));
      assert.deepEqual(fs.readdirSync(ro), []);
    } finally { fs.chmodSync(ro, 0o700); }
  }
});

test('jsonArgsToTempFiles(Windows 经 cmd.exe):内联 JSON 落成独占、0600 的文件;写不出时抛 CLI_SETTINGS_WRITE_FAILED、删掉已写的,不退回内联', () => {
  const settings = JSON.stringify({ disabledMcpjsonServers: ['%PATH%', 'a'] });
  const args = ['-p', '/context', '--settings', settings, '--mcp-config', '{"mcpServers":{}}', '--strict-mcp-config'];
  const dir = fs.mkdtempSync(path.join(ROOT, 'jsonargs-'));
  const r = jsonArgsToTempFiles(args, { dir });
  assert.equal(r.tempFiles.length, 2);
  assert.deepEqual([r.args[3], r.args[5]], r.tempFiles);
  assert.deepEqual([fs.readFileSync(r.tempFiles[0], 'utf8'), fs.readFileSync(r.tempFiles[1], 'utf8')], [settings, '{"mcpServers":{}}']);
  if (process.platform !== 'win32') assert.deepEqual(r.tempFiles.map((f) => fs.statSync(f).mode & 0o777), [0o600, 0o600]);
  assert.deepEqual(args[3], settings, '原数组不改');
  const asPath = ['--settings', '/x/s.json'];
  assert.equal(jsonArgsToTempFiles(asPath, { dir }).args, asPath, '已是路径的不落盘');
  // 第二个写不出:抛出,第一个已写的删掉
  const half = fs.mkdtempSync(path.join(ROOT, 'jsonargs-half-'));
  const write = (f, t, o) => {
    if (f.includes('cgui-mcp-config-')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    fs.writeFileSync(f, t, o);
  };
  assert.throws(() => jsonArgsToTempFiles(args, { dir: half, write }), (e) => e.code === 'CLI_SETTINGS_WRITE_FAILED' && /EACCES/.test(e.message));
  assert.deepEqual(fs.readdirSync(half), []);
  if (canChmodDeny) {
    const ro = fs.mkdtempSync(path.join(ROOT, 'jsonargs-ro-'));
    fs.chmodSync(ro, 0o500);
    try {
      assert.throws(() => jsonArgsToTempFiles(args, { dir: ro }), (e) => e.code === 'CLI_SETTINGS_WRITE_FAILED');
      assert.deepEqual(fs.readdirSync(ro), []);
    } finally { fs.chmodSync(ro, 0o700); }
  }
  // /context:这一错误按拿不到回 available:false(源码守卫)
  const src = fs.readFileSync(new URL('../../server/routes/chat.js', import.meta.url), 'utf8');
  const ctx = src.slice(src.indexOf("router.get('/context/:sessionId'"));
  assert.match(ctx.slice(0, ctx.indexOf('proc.stderr?.resume();')), /if \(e\?\.code === 'CLI_SETTINGS_WRITE_FAILED'\) return res\.json\(\{ available: false/);
});

test('整理摘要与 insights 起命令行时不加载任何 MCP 服务器:带空 --mcp-config 与 --strict-mcp-config(源码守卫)', () => {
  const read = (rel) => fs.readFileSync(new URL(`../../server/routes/${rel}`, import.meta.url), 'utf8');
  const strict = "'--mcp-config', '{\"mcpServers\":{}}', '--strict-mcp-config'";
  const hist = read('session-history.js');
  const summary = hist.slice(hist.indexOf('function generateSegmentSummary('), hist.indexOf('claudeSpawn(args, { cwd: compactCwd'));
  assert.ok(/const args = \[[^\]]*\];/.test(summary) && summary.match(/const args = \[[^\n]*\];/)[0].includes(strict), '整理摘要');
  const insights = read('subscription-usage.js').match(/claudeSpawn\(\['-p', '\/insights'[^\]]*\]/);
  assert.ok(insights && insights[0].includes(strict), 'insights');
});
