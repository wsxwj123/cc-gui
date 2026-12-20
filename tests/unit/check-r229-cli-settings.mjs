#!/usr/bin/env node
// R229-1 + R229-12 锁定测试:mcp.js 起的 claude 子命令
//   · 用户个人设置(~/.claude/settings.json)里有钩子或四个外部命令键时,在命令行层加前置
//     `--settings <自有目录里的设置文件>`(内容与 native-catalog.js 的 PROBE_SETTINGS 同源),
//     挡住 SessionEnd 等个人钩子与外部命令;
//   · 个人设置里没有这些键时,子命令参数保持原样(不改动无关用户与既有夹具见到的 argv);
//   · 所有调用都固定在 CC-GUI 自有空目录(~/.claude-gui/native-catalog)起,不在后端当前目录起。
//
// 全程隔离家目录:临时 HOME + PATH 首位放假 claude 脚本,记录每次调用的 cwd 与完整 argv,
// 不读取、不写入真实家目录。运行:
//   env -u CGUI_TAURI -u CGUI_ENABLE_LOCAL_ROUTES -u CGUI_DISABLE_FILE_WATCHER node tests/unit/check-r229-cli-settings.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpRoot = mkdtempSync(join(tmpdir(), 'r229-cli-settings-'));
const home = join(tmpRoot, 'home');
const fakeBin = join(tmpRoot, 'bin');
mkdirSync(home, { recursive: true });
mkdirSync(fakeBin, { recursive: true });
mkdirSync(join(home, '.claude'), { recursive: true });
const logFile = join(tmpRoot, 'calls.log');
const settingsFile = join(home, '.claude', 'settings.json');
const fake = join(fakeBin, 'claude');
// 假 claude:每次调用把 cwd 与每个参数逐行写入日志,自身不输出任何内容(列表解析为空即可)。
writeFileSync(fake, [
  '#!/bin/sh',
  'LOG="$R229_FAKE_LOG"',
  '{',
  '  printf "CALL %s\\n" "$PWD"',
  '  for a in "$@"; do printf "ARG %s\\n" "$a"; done',
  '  printf "END\\n"',
  '} >> "$LOG"',
  'case "$1" in',
  '  --version) echo "2.1.353 (Claude Code)";;',
  'esac',
  'exit 0',
  '',
].join('\n'));
chmodSync(fake, 0o755);
writeFileSync(logFile, '');

process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.R229_FAKE_LOG = logFile;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CLAUDE_CODE_PATH;
process.env.PATH = `${fakeBin}:/usr/bin:/bin:/usr/sbin:/sbin`;

function readCalls() {
  if (!existsSync(logFile)) return [];
  const recs = [];
  let cur = null;
  for (const line of readFileSync(logFile, 'utf-8').split('\n')) {
    if (line === 'END') { if (cur) recs.push(cur); cur = null; continue; }
    if (line.startsWith('CALL ')) { cur = { cwd: line.slice(5), args: [] }; continue; }
    if (line.startsWith('ARG ') && cur) cur.args.push(line.slice(4));
  }
  return recs.filter((c) => c.args[0] !== '--version');
}
function resetLog() { writeFileSync(logFile, ''); }
function setUserSettings(v) { writeFileSync(settingsFile, typeof v === 'string' ? v : JSON.stringify(v)); }
function clearUserSettings() { try { unlinkSync(settingsFile); } catch {} }

const express = (await import('express')).default;
const mcpMod = await import('../../server/routes/mcp.js');
const { PROBE_SETTINGS } = await import('../../server/services/native-catalog.js');
const app = express();
app.use(express.json());
app.use('/api', mcpMod.default);
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

let pass = 0;
const fails = [];
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok  ${name}`); }
  catch (e) { fails.push(name); console.log(`  FAIL ${name}\n       ${String(e?.message || e).split('\n').slice(0, 8).join('\n       ')}`); }
}

const EXPECTED = JSON.parse(JSON.stringify(PROBE_SETTINGS));
const expectDir = () => realpathSync(join(home, '.claude-gui', 'native-catalog'));
const probeFile = () => join(expectDir(), 'probe-settings.json');
const findCall = (calls, ...tokens) => calls.find((c) => tokens.every((t) => c.args.includes(t)));

async function freshList() {
  const r = await fetch(`${base}/api/mcp?fresh=1`);
  assert.equal(r.status, 200, `GET /api/mcp HTTP ${r.status}`);
  await r.text();
}

console.log('\n无个人钩子/外部命令键时:参数保持原样(R229-12 cwd 固定)');

await check('T0 GET /api/mcp?fresh=1 的 mcp list 与 plugin list 参数原样、cwd 为自有空目录', async () => {
  clearUserSettings();
  resetLog();
  await freshList();
  const calls = readCalls();
  const list = findCall(calls, 'mcp', 'list');
  assert.ok(list, `未观察到 mcp list 调用,实际:${JSON.stringify(calls.map((c) => c.args))}`);
  assert.deepEqual(list.args, ['mcp', 'list'], '无钩子时不得改动参数');
  const plugin = findCall(calls, 'plugin', 'list');
  assert.ok(plugin, `未观察到 plugin list 调用,实际:${JSON.stringify(calls.map((c) => c.args))}`);
  assert.deepEqual(plugin.args, ['plugin', 'list'], '无钩子时不得改动参数');
  for (const c of [list, plugin]) assert.equal(realpathSync(c.cwd), expectDir(), `cwd 须为自有空目录,实际:${c.cwd}`);
  assert.equal(existsSync(probeFile()), false, '无钩子时不应写出设置文件');
});

await check('T0b 无钩子时 logout 与 mcp add 参数原样', async () => {
  clearUserSettings();
  resetLog();
  const r1 = await fetch(`${base}/api/mcp/cgui-r229-plain/logout`, { method: 'POST' });
  assert.equal(r1.status, 200, `logout HTTP ${r1.status}`);
  const r2 = await fetch(`${base}/api/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'cgui-r229-plain', transport: 'http', url: 'https://example.invalid/mcp', scope: 'user' }),
  });
  assert.equal(r2.status, 200, `add HTTP ${r2.status}`);
  const calls = readCalls();
  const lo = findCall(calls, 'logout');
  assert.ok(lo, '未观察到 logout 调用');
  assert.deepEqual(lo.args, ['mcp', 'logout', 'cgui-r229-plain']);
  const add = findCall(calls, 'add');
  assert.ok(add, '未观察到 mcp add 调用');
  assert.deepEqual(add.args.slice(0, 2), ['mcp', 'add']);
  assert.ok(add.args.includes('cgui-r229-plain') && add.args.includes('https://example.invalid/mcp'), '原有参数须保留');
  for (const c of [lo, add]) assert.equal(realpathSync(c.cwd), expectDir());
});

console.log('\n个人设置里有钩子或外部命令键时:前置 --settings <自有目录设置文件>');

await check('T1 GET /api/mcp?fresh=1 的 mcp list 与 plugin list 带前置 --settings 文件路径', async () => {
  setUserSettings({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'true' }] }] } });
  resetLog();
  await freshList();
  const calls = readCalls();
  const list = findCall(calls, 'mcp', 'list');
  const plugin = findCall(calls, 'plugin', 'list');
  assert.ok(list && plugin, `缺少调用:${JSON.stringify(calls.map((c) => c.args))}`);
  assert.deepEqual(list.args, ['--settings', probeFile(), 'mcp', 'list'], '--settings 须在子命令之前并指向自有目录设置文件');
  assert.deepEqual(plugin.args, ['--settings', probeFile(), 'plugin', 'list']);
  assert.ok(existsSync(probeFile()), '设置文件须已写入自有目录');
  assert.deepEqual(JSON.parse(readFileSync(probeFile(), 'utf-8')), EXPECTED, '设置文件内容须与 PROBE_SETTINGS 一致');
  if (process.platform !== 'win32') assert.equal(statSync(probeFile()).mode & 0o777, 0o600, '设置文件权限须为 0600');
});

await check('T2 settings 至少禁用钩子并清空四个外部命令键', () => {
  assert.equal(PROBE_SETTINGS.disableAllHooks, true);
  for (const k of ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper']) {
    assert.equal(PROBE_SETTINGS[k], '', `${k} 须置空`);
  }
});

await check('T3 有钩子时 logout(runClaude)带前置 --settings 文件路径', async () => {
  setUserSettings({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'true' }] }] } });
  resetLog();
  const r = await fetch(`${base}/api/mcp/cgui-r229-probe/logout`, { method: 'POST' });
  assert.equal(r.status, 200, `HTTP ${r.status}`);
  const lo = findCall(readCalls(), 'logout');
  assert.ok(lo, '未观察到 logout 调用');
  assert.deepEqual(lo.args, ['--settings', probeFile(), 'mcp', 'logout', 'cgui-r229-probe']);
});

await check('T4 有钩子时 POST /api/mcp(runMcpAdd)带前置 --settings 文件路径', async () => {
  setUserSettings({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'true' }] }] } });
  resetLog();
  const r = await fetch(`${base}/api/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'cgui-r229-probe', transport: 'http', url: 'https://example.invalid/mcp', scope: 'user' }),
  });
  assert.equal(r.status, 200, `HTTP ${r.status}`);
  const add = findCall(readCalls(), 'add');
  assert.ok(add, `未观察到 mcp add 调用:${JSON.stringify(readCalls().map((c) => c.args.slice(0, 4)))}`);
  assert.equal(add.args[0], '--settings', `--settings 必须在子命令之前,实际:${JSON.stringify(add.args.slice(0, 4))}`);
  assert.equal(add.args[1], probeFile());
  assert.deepEqual(add.args.slice(2, 4), ['mcp', 'add']);
  assert.ok(add.args.includes('cgui-r229-probe') && add.args.includes('https://example.invalid/mcp'), '原有参数须保留');
});

await check('T5 有钩子时所有调用都带前置 --settings 且 cwd 为自有空目录', async () => {
  const all = readCalls();
  assert.ok(all.length >= 1);
  for (const c of all) {
    assert.deepEqual(c.args.slice(0, 2), ['--settings', probeFile()], `有调用未带 --settings:${JSON.stringify(c.args.slice(0, 4))}`);
    assert.equal(realpathSync(c.cwd), expectDir(), `cwd 须为自有空目录,实际:${c.cwd}`);
  }
});

await check('T6 只配了外部命令键(apiKeyHelper)也加前置 --settings', async () => {
  setUserSettings({ apiKeyHelper: '/bin/echo key' });
  resetLog();
  await freshList();
  const list = findCall(readCalls(), 'mcp', 'list');
  assert.ok(list, '未观察到 mcp list 调用');
  assert.deepEqual(list.args, ['--settings', probeFile(), 'mcp', 'list']);
});

await check('T6b 个人设置解析失败按有风险处理(保守加 --settings)', async () => {
  setUserSettings('{not json');
  resetLog();
  await freshList();
  const list = findCall(readCalls(), 'mcp', 'list');
  assert.ok(list, '未观察到 mcp list 调用');
  assert.deepEqual(list.args, ['--settings', probeFile(), 'mcp', 'list']);
});

await check('T6c 无关设置或空 hooks 时参数保持原样', async () => {
  setUserSettings({ model: 'x', hooks: {} });
  resetLog();
  await freshList();
  const list = findCall(readCalls(), 'mcp', 'list');
  assert.ok(list, '未观察到 mcp list 调用');
  assert.deepEqual(list.args, ['mcp', 'list']);
});

await check('T8 CLAUDE_CONFIG_DIR 重定向的个人设置里有钩子时按该目录判断并前置 --settings', async () => {
  clearUserSettings();
  const alt = join(tmpRoot, 'alt-cfg-hooks');
  mkdirSync(alt, { recursive: true });
  writeFileSync(join(alt, 'settings.json'), JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'true' }] }] } }));
  process.env.CLAUDE_CONFIG_DIR = alt;
  try {
    resetLog();
    await freshList();
    const list = findCall(readCalls(), 'mcp', 'list');
    assert.ok(list, '未观察到 mcp list 调用');
    assert.deepEqual(list.args, ['--settings', probeFile(), 'mcp', 'list'], '钩子写在 CLAUDE_CONFIG_DIR 指向目录时也须防护');
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }
});

await check('T9 CLAUDE_CONFIG_DIR 为相对路径时保守前置 --settings', async () => {
  clearUserSettings();
  process.env.CLAUDE_CONFIG_DIR = 'relative-cfg';
  try {
    resetLog();
    await freshList();
    const list = findCall(readCalls(), 'mcp', 'list');
    assert.ok(list, '未观察到 mcp list 调用');
    assert.deepEqual(list.args, ['--settings', probeFile(), 'mcp', 'list']);
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }
});

await check('T10 CLAUDE_CONFIG_DIR 指向无钩子的设置时参数保持原样', async () => {
  clearUserSettings();
  const alt = join(tmpRoot, 'alt-cfg-plain');
  mkdirSync(alt, { recursive: true });
  writeFileSync(join(alt, 'settings.json'), JSON.stringify({ model: 'x' }));
  process.env.CLAUDE_CONFIG_DIR = alt;
  try {
    resetLog();
    await freshList();
    const list = findCall(readCalls(), 'mcp', 'list');
    assert.ok(list, '未观察到 mcp list 调用');
    assert.deepEqual(list.args, ['mcp', 'list']);
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }
});

await check('T7 源码锚:mcp.js 仅两处 claudeCommand 调用,且都经同一前置参数 helper', () => {
  const src = readFileSync(join(ROOT, 'server/routes/mcp.js'), 'utf-8');
  const hits = src.match(/claudeCommand\(/g) || [];
  assert.equal(hits.length, 2, `claudeCommand 调用应恰为 2 处,实际 ${hits.length}`);
  const viaHelper = src.match(/claudeCommand\(await withProbeSettings\(args\)\)/g) || [];
  assert.equal(viaHelper.length, 2, `两处都须经 withProbeSettings,实际 ${viaHelper.length}`);
  assert.ok(/import\s*\{[^}]*\bPROBE_SETTINGS\b[^}]*\}\s*from\s*'\.\.\/services\/native-catalog\.js'/.test(src), '须从 native-catalog.js 引入 PROBE_SETTINGS');
});

server.close();
try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
console.log(`\ncheck-r229-cli-settings: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
process.exit(0);
