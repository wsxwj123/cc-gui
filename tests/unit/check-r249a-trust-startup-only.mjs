// r249a:信任记录的快照只在后端启动入口拍(server/index.js 在 listen 之前 await ensureTrustInit())。
// 判定路径(trustOf / isWorkspaceTrusted / workspaceTrustGate)只读:记录文件在就读,不在就按空表,不拍快照、不写文件。
// 起因:判定路径曾在记录文件不存在时拍快照并写进数据目录,没隔离家目录的旧单测因此在真实数据目录里写出了记录文件。
// 隔离家目录(在导入被测模块之前设好);PATH 最前面放一个假 claude:遇 --version 报 2.1.318(低于门槛,不调 workspace-trust
// 子命令),其余参数一律失败退出 —— 全程不碰真实命令行。
// 用 node:test 写;直接 `node tests/unit/check-r249a-trust-startup-only.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../../server/', import.meta.url));

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249a-startup-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
const BIN = path.join(root, 'bin');
fs.mkdirSync(BIN);
const FAKE_LOG = path.join(root, 'fake-claude.log');
fs.writeFileSync(path.join(BIN, 'claude'), [
  '#!/bin/sh',
  `printf '%s\\n' "$*" >> '${FAKE_LOG}'`,
  'if [ "$1" = "--version" ]; then echo "2.1.318 (Claude Code)"; exit 0; fi',
  'exit 1',
  '',
].join('\n'), { mode: 0o755 });
process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH || ''}`;

const RECORD = path.join(HOME, '.claude-gui', 'workspace-trust.json');
const PROJECTS = path.join(HOME, '.claude', 'projects');
/** 在 ~/.claude/projects 下登记一个工作目录(会话记录开头的 cwd 是它),返回它的真实路径。 */
function register(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(PROJECTS, `p-${name}`), { recursive: true });
  fs.writeFileSync(path.join(PROJECTS, `p-${name}`, 's.jsonl'), `${JSON.stringify({ type: 'user', cwd: dir, sessionId: 's' })}\n`);
  return fs.realpathSync(dir);
}
const A = register('ws-a');

const wt = await import('../../server/services/workspace-trust.js');

test('不调启动入口、直接做判定:记录文件不出现;已登记的目录按空表算未信任', async () => {
  const info = await wt.trustOf(A);
  assert.equal(info.trusted, false);
  assert.equal(info.source, null);
  assert.equal(info.nativeCheck, 'skipped', '夹具自检:假 claude 报的版本低于门槛,不调 workspace-trust 子命令');
  assert.equal(await wt.isWorkspaceTrusted(A), false);
  const deny = await wt.workspaceTrustGate(A);
  assert.equal(deny?.status, 403);
  assert.equal(fs.existsSync(RECORD), false, '判定路径写出了记录文件');
  const calls = fs.existsSync(FAKE_LOG) ? fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n') : [];
  assert.ok(calls.includes('--version'), '夹具自检:用的是 PATH 最前面的假 claude');
  assert.ok(!calls.some((c) => c.includes('workspace-trust')), '版本低于门槛时不调 workspace-trust');
});

test('调了启动入口之后:记录文件出现,快照收录已登记的目录,判定随之按「已用过」算信任', async () => {
  await wt.ensureTrustInit();
  assert.equal(fs.existsSync(RECORD), true, '启动入口没写出记录文件');
  const body = JSON.parse(fs.readFileSync(RECORD, 'utf8'));
  assert.deepEqual(body.legacy, [A]);
  assert.equal(typeof body.snapshotAt, 'string');
  const info = await wt.trustOf(A);
  assert.equal(info.trusted, true);
  assert.equal(info.source, 'legacy');
});

test('记录文件已存在:判定只读它,快照之后才登记的目录仍未信任,文件逐字节不变', async () => {
  const before = fs.readFileSync(RECORD);
  const B = register('ws-b');
  wt._resetTrustStateForTest();
  assert.equal((await wt.trustOf(B)).trusted, false, '判定路径重拍了快照');
  assert.equal((await wt.trustOf(A)).source, 'legacy');
  // 启动入口再跑一次(下次启动):文件已存在,不重拍
  wt._resetTrustStateForTest();
  await wt.ensureTrustInit();
  assert.equal((await wt.trustOf(B)).trusted, false, '文件已存在时启动入口重拍了快照');
  assert.ok(fs.readFileSync(RECORD).equals(before), '记录文件被改写');
});

test('源码:启动入口只在 server/index.js 里、开始接请求之前调用;判定路径不调它', () => {
  const read = (rel) => fs.readFileSync(path.join(SERVER, rel), 'utf8');
  const idx = read('index.js');
  const at = idx.indexOf('await ensureTrustInit();');
  assert.ok(at > 0, 'index.js 没在启动时调 ensureTrustInit');
  assert.ok(at < idx.indexOf('createServer(app)') && at < idx.indexOf('.listen('), '启动入口在开始接请求之前');
  const mod = read('services/workspace-trust.js');
  const trustOfBody = mod.slice(mod.indexOf('export async function trustOf('), mod.indexOf('export async function isWorkspaceTrusted('));
  assert.ok(trustOfBody.includes('await loadTrustRecords();') && !trustOfBody.includes('ensureTrustInit'), '判定路径改走只读载入');
  // server/ 下除定义处与 index.js 外,没有别的文件调 ensureTrustInit
  const callers = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
      if (!/\.(m?js|cjs)$/.test(e.name) || e.name.includes('.local.')) continue;
      if (/\bensureTrustInit\(/.test(fs.readFileSync(p, 'utf8'))) callers.push(path.relative(SERVER, p).split(path.sep).join('/'));
    }
  };
  walk(SERVER);
  assert.deepEqual(callers.sort(), ['index.js', 'services/workspace-trust.js']);
});
