// check-r228-session-delete-backup:删会话连带删命令行的原生备份目录 file-history/<编号>(r228 方案 1.7、接口 3.2.5)。
// node tests/unit/check-r228-session-delete-backup.mjs
// DELETE /api/sessions/:sessionId?projectHash= 删掉会话记录之后:projects/ 下别处没有同编号记录、命令行进程登记里没有存活进程在用、
// file-history/<编号> 经 lstat 是真实目录,才删它;否则保留,响应不变。删之前先关本会话常驻进程,并等它的命令行进程真正退出。
//   D1 正常删除 → 删掉;D2 同编号在别的项目目录还有记录 → 保留;D3 登记里有存活进程 → 保留(日志一行);D4 备份目录是链接 → 保留;
//   D5 编号不是会话编号形态 → 保留;D6 本会话有常驻进程(替身)且记着命令行进程号:等那个进程退出后才删,响应在它退出之后;
//   D7 那个进程 3 秒内不退出:会话记录照删(200),备份按「在用」保留。
// 临时 HOME;SDK 的 query() 用 helpers/r151b-sdk-stub.mjs 替身(只替 chat.js 的引入);「命令行进程」是本测试起的空转 node 子进程;
// 端口 6900–6990;不起真实命令行、不连网。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { registerR151bSdkStub } from './helpers/r151b-sdk-stub.mjs';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r228-del-')));
const HOME = path.join(TMP, 'home');
const BIN = path.join(TMP, 'bin');
const WORK = path.join(TMP, 'work');
const CLAUDE_DIR = path.join(HOME, '.claude');
const PROJECTS = path.join(CLAUDE_DIR, 'projects');
const REG = path.join(CLAUDE_DIR, 'sessions');
const FH = path.join(CLAUDE_DIR, 'file-history');
for (const d of [PROJECTS, REG, FH, path.join(HOME, '.claude-gui'), BIN, WORK]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME; process.env.USERPROFILE = HOME; process.env.CLAUDE_CONFIG_DIR = CLAUDE_DIR;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
if (!os.homedir().startsWith(TMP + path.sep)) { console.error('check-r228-session-delete-backup:家目录不在临时目录里,退出'); process.exit(2); }
const NL = String.fromCharCode(10);
fs.writeFileSync(path.join(BIN, 'claude'), ['#!/bin/sh', 'case "$1" in', '  --version) echo "2.1.296 (Claude Code)";;', 'esac', 'exit 0', ''].join(NL));
fs.chmodSync(path.join(BIN, 'claude'), 0o755);
process.env.PATH = [BIN, '/usr/bin', '/bin'].join(path.delimiter);

registerR151bSdkStub();
const calls = (globalThis.__r151bSdkCalls ||= []);
const { default: express } = await import('express');
const chat = await import('../../server/routes/chat.js');
const { default: sessionRoutes } = await import('../../server/routes/sessions.js');
// r249a:夹具工作区 WORK 事先记成已信任(只写 CC-GUI 自己的记录),否则起回合回 403 WORKSPACE_NOT_TRUSTED
await (await import('./helpers/pretrust.mjs')).pretrustInProcess(WORK);

const app = express();
app.use(express.json());
app.use('/api', sessionRoutes);
app.use('/api', chat.default);
let server = null;
let port = 0;
for (let i = 0; i < 40 && !server; i++) {
  const p = 6900 + Math.floor(Math.random() * 91); // 6900–6990
  try {
    server = await new Promise((resolve, reject) => { const s = app.listen(p, '127.0.0.1', () => resolve(s)); s.once('error', reject); });
    port = p;
  } catch { server = null; }
}
assert.ok(server, '6900–6990 没有空闲端口');
function request(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = data ? { 'content-type': 'application/json', 'content-length': data.length } : {};
    const req = http.request({ host: '127.0.0.1', port, method, path: `/api${p}`, headers }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const del = (sid, ph) => request('DELETE', `/sessions/${encodeURIComponent(sid)}?projectHash=${encodeURIComponent(ph)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BACKUP = '0123456789abcdef@v1';
// 一个会话:projects/<ph>/<编号>.jsonl + file-history/<编号>/<备份>
function mk(sid, ph = 'ws-a') {
  fs.mkdirSync(path.join(PROJECTS, ph), { recursive: true });
  const file = path.join(PROJECTS, ph, `${sid}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), sessionId: sid, cwd: WORK, message: { role: 'user', content: 'hi' } }) + NL);
  const dir = path.join(FH, sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, BACKUP), 'backup');
  return { file, dir };
}
const idler = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); // 空转的「命令行进程」
// 命令行进程登记 ~/.claude/sessions/<pid>.json(启动时刻取现在:进程启动不晚于它,核对为有效登记)
const register = (pid, sessionId) => fs.writeFileSync(path.join(REG, `${pid}.json`), JSON.stringify({ pid, sessionId, startedAt: Date.now() }));
async function stopChild(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL');
    await gone;
  }
}
async function waitIdle(pid) {
  for (let i = 0; i < 200; i++) {
    const p = chat.getActiveChatProcesses().find((x) => x.pid === pid);
    if (p && p.idle && p.sessionId) return p;
    await sleep(25);
  }
  throw new Error(`进程槽 ${pid} 没有转入空闲`);
}
// 起一个常驻进程(替身),把它的命令行进程号记成 child 的
async function liveSession(child) {
  const r = await request('POST', '/chat', { prompt: 'r228 删会话', cwd: WORK, keepAlive: true, promptSuggestions: false });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.ok, true);
  const slot = await waitIdle(r.body.pid);
  calls[calls.length - 1].options.onProcessSpawned(child.pid);
  assert.deepEqual(chat.sessionCliPids(slot.sessionId), [child.pid]);
  return slot.sessionId;
}
const warns = [];
const origWarn = console.warn.bind(console);
console.warn = (...a) => { warns.push(a.map(String).join(' ')); origWarn(...a); };
const results = [];
async function check(name, fn) {
  warns.length = 0;
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const ownLines = () => warns.filter((l) => l.startsWith('[file-history]'));

await check('D1 正常删除:会话记录与原生备份目录都删掉,别的会话的备份不动;没有日志', async () => {
  const sid = crypto.randomUUID();
  const a = mk(sid);
  const b = mk(crypto.randomUUID());
  const r = await del(sid, 'ws-a');
  assert.deepEqual([r.status, r.body], [200, { deleted: true }]);
  assert.equal(fs.existsSync(a.file), false); assert.equal(fs.existsSync(a.dir), false);
  assert.ok(fs.existsSync(path.join(b.dir, BACKUP))); assert.ok(fs.existsSync(b.file));
  assert.deepEqual(ownLines(), []);
});

await check('D2 同编号在别的项目目录还有记录 → 备份保留,那份记录不动', async () => {
  const sid = crypto.randomUUID();
  const a = mk(sid, 'ws-a');
  fs.mkdirSync(path.join(PROJECTS, 'ws-b'), { recursive: true });
  const twin = path.join(PROJECTS, 'ws-b', `${sid}.jsonl`);
  fs.writeFileSync(twin, '{}' + NL);
  const r = await del(sid, 'ws-a');
  assert.deepEqual([r.status, r.body], [200, { deleted: true }]);
  assert.equal(fs.existsSync(a.file), false); assert.ok(fs.existsSync(twin));
  assert.ok(fs.existsSync(path.join(a.dir, BACKUP)));
});

await check('D3 命令行进程登记里有本后端以外的存活进程在用这个编号 → 备份保留;日志一行,只有编号前 8 位与原因', async () => {
  const sid = crypto.randomUUID();
  const a = mk(sid);
  const child = idler();
  try {
    register(child.pid, sid);
    const r = await del(sid, 'ws-a');
    assert.deepEqual([r.status, r.body], [200, { deleted: true }]);
    assert.equal(fs.existsSync(a.file), false); assert.ok(fs.existsSync(path.join(a.dir, BACKUP)));
    const lines = ownLines();
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.ok(lines[0].includes(`sid=${sid.slice(0, 8)} `) && lines[0].includes('reason=in-use'), lines[0]);
    assert.ok(!lines[0].includes(sid) && !lines[0].includes(TMP), '不记完整编号与路径');
  } finally { await stopChild(child); }
});

await check('D4 备份目录是链接 → 链接与它指向的目录都不动', async () => {
  const sid = crypto.randomUUID();
  const a = mk(sid);
  fs.rmSync(a.dir, { recursive: true });
  const target = path.join(TMP, 'elsewhere', sid);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
  fs.symlinkSync(target, a.dir);
  const r = await del(sid, 'ws-a');
  assert.deepEqual([r.status, r.body], [200, { deleted: true }]);
  assert.ok(fs.lstatSync(a.dir).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep');
});

await check('D5 编号不是会话编号形态 → 会话记录照删,备份目录保留', async () => {
  for (const sid of ['r228-not-uuid', '-'.repeat(36)]) {
    const a = mk(sid);
    const r = await del(sid, 'ws-a');
    assert.deepEqual([r.status, r.body], [200, { deleted: true }], sid);
    assert.equal(fs.existsSync(a.file), false, sid); assert.ok(fs.existsSync(path.join(a.dir, BACKUP)), sid);
  }
});

await check('D6 本会话有常驻进程:先关进程,等它的命令行进程真正退出(登记随之失效)再删;响应在进程退出之后,备份删掉', async () => {
  const child = idler();
  try {
    const sid = await liveSession(child);
    const a = mk(sid, 'ws-live');
    register(child.pid, sid);
    let killedAt = 0;
    setTimeout(() => { killedAt = Date.now(); child.kill('SIGKILL'); }, 600);
    const r = await del(sid, 'ws-live');
    const doneAt = Date.now();
    assert.deepEqual([r.status, r.body], [200, { deleted: true }]);
    assert.ok(killedAt > 0 && doneAt >= killedAt, '响应在命令行进程退出之后');
    assert.equal(fs.existsSync(a.file), false);
    assert.equal(fs.existsSync(a.dir), false, '进程退出后登记失效,备份删掉');
    assert.ok(chat.getActiveChatProcesses().filter((p) => p.sessionId === sid).every((p) => p.exitCode !== null), '常驻进程已关');
  } finally { await stopChild(child); }
});

await check('D7 命令行进程 3 秒内不退出:会话记录照删(200),备份按「在用」保留', async () => {
  const child = idler();
  try {
    const sid = await liveSession(child);
    const a = mk(sid, 'ws-live');
    register(child.pid, sid);
    const t0 = Date.now();
    const r = await del(sid, 'ws-live');
    const took = Date.now() - t0;
    assert.deepEqual([r.status, r.body], [200, { deleted: true }]);
    assert.ok(took >= 2900 && took < 8000, `等了 ${took} ms`);
    assert.equal(fs.existsSync(a.file), false); assert.ok(fs.existsSync(path.join(a.dir, BACKUP)));
    assert.ok(ownLines().some((l) => l.includes('reason=in-use')));
  } finally { await stopChild(child); }
});

server.close();
chat.closeAllPersistentProcesses();
fs.rmSync(TMP, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((x) => !x).length;
console.log(`\ncheck-r228-session-delete-backup: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
