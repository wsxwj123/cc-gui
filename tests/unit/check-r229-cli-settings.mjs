#!/usr/bin/env node
// R229-1 + R229-12 锁定测试:mcp.js 起的每个 claude 子命令都在命令行层禁用个人设置钩子
// (--settings 前置参数,与 native-catalog.js 的 PROBE_SETTINGS 同源),且固定在 CC-GUI
// 自有空目录(~/.claude-gui/native-catalog)起,不在后端当前目录起。
//
// 全程隔离家目录:临时 HOME + PATH 首位放假 claude 脚本,记录每次调用的 cwd 与完整 argv,
// 不读取、不写入真实家目录。运行:
//   env -u CGUI_TAURI -u CGUI_ENABLE_LOCAL_ROUTES -u CGUI_DISABLE_FILE_WATCHER node tests/unit/check-r229-cli-settings.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpRoot = mkdtempSync(join(tmpdir(), 'r229-cli-settings-'));
const home = join(tmpRoot, 'home');
const fakeBin = join(tmpRoot, 'bin');
mkdirSync(home, { recursive: true });
mkdirSync(fakeBin, { recursive: true });
const logFile = join(tmpRoot, 'calls.log');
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
  return recs;
}

const express = (await import('express')).default;
const mcpMod = await import('../../server/routes/mcp.js');
const { PROBE_SETTINGS } = await import('../../server/services/native-catalog.js');
const router = mcpMod.default;
const app = express();
app.use(express.json());
app.use('/api', router);
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

let pass = 0;
const fails = [];
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok  ${name}`); }
  catch (e) { fails.push(name); console.log(`  FAIL ${name}\n       ${String(e?.message || e).split('\n').slice(0, 8).join('\n       ')}`); }
}

const EXPECTED = JSON.parse(JSON.stringify(PROBE_SETTINGS));

console.log('\nR229-1 每个 claude 子命令都带前置 --settings(禁用钩子等)');

await check('T1 GET /api/mcp?fresh=1 触发的 mcp list 与 plugin list 均带前置 --settings', async () => {
  const r = await fetch(`${base}/api/mcp?fresh=1`);
  assert.equal(r.status, 200, `HTTP ${r.status}`);
  const calls = readCalls().filter((c) => c.args[0] !== '--version');
  const list = calls.find((c) => c.args.includes('mcp') && c.args.includes('list'));
  assert.ok(list, `未观察到 mcp list 调用,实际:${JSON.stringify(calls.map((c) => c.args))}`);
  const plugin = calls.find((c) => c.args.includes('plugin') && c.args.includes('list'));
  assert.ok(plugin, `未观察到 plugin list 调用,实际:${JSON.stringify(calls.map((c) => c.args))}`);
  for (const c of [list, plugin]) {
    assert.equal(c.args[0], '--settings', `--settings 必须是第一个参数(子命令之前),实际:${JSON.stringify(c.args.slice(0, 4))}`);
    assert.deepEqual(JSON.parse(c.args[1]), EXPECTED, 'settings JSON 须与 PROBE_SETTINGS 一致');
    assert.equal(c.args[2], c === list ? 'mcp' : 'plugin', '子命令须在 --settings 之后');
  }
});

await check('T2 settings 至少禁用钩子并清空四个外部命令键', () => {
  assert.equal(PROBE_SETTINGS.disableAllHooks, true);
  for (const k of ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper']) {
    assert.equal(PROBE_SETTINGS[k], '', `${k} 须置空`);
  }
});

await check('T3 POST /api/mcp/:name/logout 走的 runClaude 也带前置 --settings', async () => {
  const before = readCalls().length;
  const r = await fetch(`${base}/api/mcp/cgui-r229-probe/logout`, { method: 'POST' });
  assert.equal(r.status, 200, `HTTP ${r.status}`);
  const calls = readCalls().slice(before).filter((c) => c.args[0] !== '--version');
  const lo = calls.find((c) => c.args.includes('logout'));
  assert.ok(lo, '未观察到 logout 调用');
  assert.equal(lo.args[0], '--settings');
  assert.deepEqual(JSON.parse(lo.args[1]), EXPECTED);
  assert.deepEqual(lo.args.slice(2), ['mcp', 'logout', 'cgui-r229-probe']);
});

console.log('\nR229-1 + R229-12 claude mcp add(runMcpAdd)同样带 --settings 且 cwd 固定');

await check('T4 POST /api/mcp(添加 http 服务器)走的 runMcpAdd 带前置 --settings', async () => {
  const before = readCalls().length;
  const r = await fetch(`${base}/api/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'cgui-r229-probe', transport: 'http', url: 'https://example.invalid/mcp', scope: 'user' }),
  });
  assert.equal(r.status, 200, `HTTP ${r.status}: ${await r.clone().text().catch(() => '')}`);
  const calls = readCalls().slice(before).filter((c) => c.args[0] !== '--version');
  const add = calls.find((c) => c.args.includes('mcp') && c.args.includes('add'));
  assert.ok(add, `未观察到 mcp add 调用,实际:${JSON.stringify(calls.map((c) => c.args.slice(0, 4)))}`);
  assert.equal(add.args[0], '--settings', `--settings 必须在子命令之前,实际:${JSON.stringify(add.args.slice(0, 4))}`);
  assert.deepEqual(JSON.parse(add.args[1]), EXPECTED);
  assert.equal(add.args[2], 'mcp');
  assert.equal(add.args[3], 'add');
  assert.ok(add.args.includes('cgui-r229-probe') && add.args.includes('https://example.invalid/mcp'), '原有参数须保留');
});

await check('T5 所有观察到的非 --version 调用都带同一前置 --settings 且 cwd 为自有空目录', () => {
  const all = readCalls().filter((c) => c.args[0] !== '--version');
  assert.ok(all.length >= 4, `调用次数过少:${all.length}`);
  const expectDir = realpathSync(join(home, '.claude-gui', 'native-catalog'));
  for (const c of all) {
    assert.equal(c.args[0], '--settings', `有调用未带 --settings:${JSON.stringify(c.args.slice(0, 4))}`);
    assert.deepEqual(JSON.parse(c.args[1]), EXPECTED);
    assert.equal(realpathSync(c.cwd), expectDir, `cwd 须为自有空目录,实际:${c.cwd}`);
  }
});

await check('T6 源码锚:mcp.js 仅两处 claudeCommand 调用,且都经同一前置参数 helper', () => {
  const src = readFileSync(join(ROOT, 'server/routes/mcp.js'), 'utf-8');
  const hits = src.match(/claudeCommand\(/g) || [];
  assert.equal(hits.length, 2, `claudeCommand 调用应恰为 2 处,实际 ${hits.length}`);
  assert.ok(!/claudeCommand\(\s*args\s*\)/.test(src), '不得再有未经前置参数的 claudeCommand(args)');
  assert.ok(/import\s*\{[^}]*\bPROBE_SETTINGS\b[^}]*\}\s*from\s*'\.\.\/services\/native-catalog\.js'/.test(src), '须从 native-catalog.js 引入 PROBE_SETTINGS');
  assert.ok(src.includes("JSON.stringify(PROBE_SETTINGS)"), '须序列化 PROBE_SETTINGS 作为 --settings 值');
});

server.close();
try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
console.log(`\ncheck-r229-cli-settings: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
process.exit(0);
