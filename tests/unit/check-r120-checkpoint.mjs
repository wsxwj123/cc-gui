#!/usr/bin/env node
// r120 接口层验收测试(r228 改写):旧影子快照的占用统计、按会话删除、删会话连带清理。
//
// r228 起影子快照停用(不再拍快照、不再自动回收,方案 1.8、接口 3.2.6),只留清理旧数据所需的三条路:设置里的占用统计、
// 按会话删除、删会话连带清理。原先测拍快照、体积安全阀、自动清理、restore / resolve、单条删除的用例随功能删除;
// 这里只留这三部分,并去掉对 git 的依赖:旧快照目录直接在磁盘上按原来的形态种出来(meta.json + objects/),不再经接口拍。
// 停用接口统一 410、PATH 里没有 git 时照常列出与删除、启动不再清扫,见 check-r228-checkpoints-retired.mjs。
//
// 起完整后端(server/index.js),临时 HOME 里放旧快照,绝不读写真实 ~/.claude*:HOME 指向临时目录,q8-helpers/cu-preload.mjs
// 把 os.userInfo() 的家目录也指过去(启动时的授权表清理读的是它)。端口 6900–6990。
//
// Run: node tests/unit/check-r120-checkpoint.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMP = realpathSync(mkdtempSync(join(os.tmpdir(), 'cgui-r120-cp-')));
const HOME = join(TMP, 'home');
mkdirSync(HOME, { recursive: true });
const PRELOAD = pathToFileURL(join(ROOT, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;

const checkpointsDir = (home) => join(home, '.claude', 'gui', 'checkpoints');
const sid = (suffix) => `12000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const encodeProjectDir = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');
const snapDir = (sessionId) => join(checkpointsDir(HOME), sessionId);

// ── 计数 ────────────────────────────────────────────────────────────────
let PASS = 0, FAILS = 0;
const failed = [];
async function check(name, fn) {
  try {
    await fn();
    PASS++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    FAILS++;
    failed.push(name);
    const msg = String((e && e.message) || e).split('\n').slice(0, 5).join('\n      ');
    console.log(`  ✗ ${name}\n      ${msg}`);
  }
}

// ── HTTP 小工具 ─────────────────────────────────────────────────────────
function req(port, method, url, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = data ? { 'content-type': 'application/json', 'content-length': data.length } : {};
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON(如 Express 的 HTML 错误页) */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    r.on('error', reject);
    r.setTimeout(30_000, () => r.destroy(new Error(`请求超时 ${method} ${url}`)));
    if (data) r.write(data);
    r.end();
  });
}
async function freePort() {
  for (let i = 0; i < 60; i++) {
    const p = 6900 + Math.floor(Math.random() * 91); // 6900–6990
    const ok = await new Promise((resolve) => {
      const s = http.createServer();
      s.once('error', () => resolve(false));
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return p;
  }
  throw new Error('6900–6990 没有空闲端口');
}

// ── 夹具:旧影子快照目录(按停用前的形态:meta.json 每拍一次一条 + objects/ 里的对象)────────────────
function seedSnapshots(sessionId, count, blobBytes = 2048) {
  const dir = snapDir(sessionId);
  mkdirSync(join(dir, 'objects', 'ab'), { recursive: true });
  const entries = Array.from({ length: count }, (_, i) => ({ sha: String(i + 1).repeat(40).slice(0, 40), ts: Date.now() - i * 1000, label: `快照 ${i + 1}` }));
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ entries }, null, 2));
  writeFileSync(join(dir, 'objects', 'ab', 'cdef'), 'x'.repeat(blobBytes));
  return dir;
}
/** 把会话写进"看起来存在"的会话记录,供 DELETE /api/sessions 找得到它。 */
function writeTranscript(sessionId, cwd) {
  const proj = join(HOME, '.claude', 'projects', encodeProjectDir(cwd));
  mkdirSync(proj, { recursive: true });
  const lines = [
    { type: 'summary', summary: 'r120 test', leafUuid: `${sessionId}-u1` },
    {
      type: 'user', uuid: `${sessionId}-u1`, parentUuid: null, sessionId, cwd,
      timestamp: '2026-09-15T08:00:00.000Z', message: { role: 'user', content: 'hello' },
    },
  ];
  writeFileSync(join(proj, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return proj;
}

// ── 隔离后端 ────────────────────────────────────────────────────────────
function backendEnv(home, port) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, CU_TEST_HOME: home, PORT: String(port), CGUI_DISABLE_FILE_WATCHER: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('ANTHROPIC_') || k === 'CLAUDE_CONFIG_DIR' || k === 'CGUI_ENABLE_LOCAL_ROUTES') delete env[k];
  return env;
}
async function bootServer(home) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', PRELOAD, join(ROOT, 'server', 'index.js')], {
    cwd: TMP, env: backendEnv(home, port), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (b) => { log += b; });
  child.stderr.on('data', (b) => { log += b; });
  for (let i = 0; i < 120 && child.exitCode === null; i += 1) {
    try {
      if ((await req(port, 'GET', '/api/health')).status === 200) return { child, port };
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  try { child.kill('SIGKILL'); } catch { /* 已退 */ }
  throw new Error(`隔离实例没起来(端口 ${port})\n${log.slice(-2000)}`);
}
/** 只结束本测试起的那个进程:先 TERM,3 秒不退再 KILL。 */
async function shutServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([new Promise((r) => child.once('exit', () => r(true))), new Promise((r) => setTimeout(() => r(false), 3000))]);
  if (!exited) { try { child.kill('SIGKILL'); } catch { /* 已退 */ } }
}

// ══════════════════════════════════════════════════════════════════════════
const main = await bootServer(HOME);
const BASE_PORT = main.port;
const api = (method, url, body) => req(BASE_PORT, method, url, body);
console.log(`[r120] 隔离实例就绪:127.0.0.1:${BASE_PORT}(HOME=${HOME})`);

// ── R5 可见性 ───────────────────────────────────────────────────────────
console.log('\nR5 可见性(占用统计)');
await check('R5-1 GET /checkpoints-stats 返回 totalBytes 与每会话明细(count = meta.json 条目数)', async () => {
  const SA = sid(10);
  const SB = sid(11);
  seedSnapshots(SA, 2, 3000);
  seedSnapshots(SB, 1, 1000);
  const res = await api('GET', '/api/checkpoints-stats');
  assert.equal(res.status, 200, `统计端点必须存在,实际 ${res.status}: ${res.text.slice(0, 160)}`);
  assert.ok(Number.isFinite(res.json.totalBytes) && res.json.totalBytes > 0, 'totalBytes 应是正数');
  const list = res.json.sessions;
  assert.ok(Array.isArray(list), `应有每会话明细数组,实际字段:${Object.keys(res.json).join(',')}`);
  const a = list.find((x) => x.sessionId === SA);
  const b = list.find((x) => x.sessionId === SB);
  assert.ok(a, '统计里应能看到会话 A');
  assert.ok(b, '统计里应能看到会话 B');
  assert.equal(a.count, 2, `会话 A 应有 2 条快照,实际 ${a.count}`);
  assert.equal(b.count, 1, `会话 B 应有 1 条快照,实际 ${b.count}`);
  assert.ok(a.bytes > 3000 && b.bytes > 1000, '每个会话应给出实际占用字节数(含 meta.json 与对象)');
  assert.ok(list.indexOf(a) < list.indexOf(b), '按占用从大到小排');
  const sum = list.reduce((n, x) => n + (x.bytes || 0), 0);
  assert.equal(res.json.totalBytes, sum, `totalBytes(${res.json.totalBytes}) 应等于各会话之和(${sum})`);
});

await check('R5-2 空目录时返回全 0 结构而不是 404', async () => {
  const EMPTY_HOME = join(TMP, 'emptyhome');           // 全新 HOME:一个检查点都没有
  mkdirSync(EMPTY_HOME, { recursive: true });
  const other = await bootServer(EMPTY_HOME);
  try {
    const res = await req(other.port, 'GET', '/api/checkpoints-stats');
    assert.equal(res.status, 200, `空目录应 200,实际 ${res.status}`);
    assert.equal(res.json.totalBytes, 0, '空目录总量应为 0');
    assert.ok(Array.isArray(res.json.sessions), '空目录应给空数组而不是缺字段');
    assert.equal(res.json.sessions.length, 0, '空目录不该列出任何会话');
  } finally {
    await shutServer(other.child);
  }
});

// ── R3 按会话删除(接口层) ───────────────────────────────────────────────
console.log('\nR3 按会话删除(接口层)');
await check('R3-1 DELETE /checkpoints/:sessionId 成功:200,统计里不再列出、磁盘目录消失', async () => {
  const S = sid(6);
  seedSnapshots(S, 2);
  const res = await api('DELETE', `/api/checkpoints/${S}`);
  assert.equal(res.status, 200, `删整会话应 200,实际 ${res.status}: ${res.text.slice(0, 200)}`);
  assert.deepEqual(res.json, { ok: true, deleted: true });
  assert.equal(existsSync(snapDir(S)), false, '磁盘上的会话快照目录应消失(否则空间不会降)');
  const stats = await api('GET', '/api/checkpoints-stats');
  assert.ok(!stats.json.sessions.some((x) => x.sessionId === S), '删完后统计里不该再有它');
});

await check('R3-2 DELETE 幂等:同一个会话再删一次仍是 200 或 404,绝不是 500', async () => {
  const S = sid(6);                                   // R3-1 已删过一次
  const res = await api('DELETE', `/api/checkpoints/${S}`);
  assert.ok([200, 404, 204].includes(res.status), `重复删除不得 500,实际 ${res.status}: ${res.text.slice(0, 200)}`);
  const res2 = await api('DELETE', `/api/checkpoints/${S}`);
  assert.ok([200, 404, 204].includes(res2.status), `连删多次仍不得 500,实际 ${res2.status}`);
});

await check('R3-3 DELETE 不存在的会话 → 404,且错误体含稳定错误码', async () => {
  const res = await api('DELETE', `/api/checkpoints/${sid(97)}`);
  assert.equal(res.status, 404, `不存在的会话应 404,实际 ${res.status}: ${res.text.slice(0, 200)}`);
  assert.ok(res.json, '错误体应是 JSON(带稳定错误码),不是 Express 的 HTML 404 页');
  assert.deepEqual(res.json, { error: 'checkpoint session not found', code: 'CHECKPOINT_NOT_FOUND' });
});

// ── R4 删会话连带清理 ───────────────────────────────────────────────────
console.log('\nR4 删会话连带清理');
await check('R4-1 删掉会话后,该会话的旧快照目录一并消失,别的会话的旧快照不动', async () => {
  const S = sid(9);
  const NEIGHBOR = sid(8);
  const cwd = join(HOME, 'work', 'sessions');
  mkdirSync(cwd, { recursive: true });
  writeTranscript(S, cwd);
  seedSnapshots(S, 2);
  seedSnapshots(NEIGHBOR, 1);
  const res = await api('DELETE', `/api/sessions/${S}?projectHash=${encodeProjectDir(cwd)}`);
  assert.equal(res.status, 200, `删会话应成功,实际 ${res.status}: ${res.text.slice(0, 200)}`);
  assert.equal(res.json.deleted, true, '应如实回报 deleted');
  assert.equal(existsSync(snapDir(S)), false, '会话没了,它的旧快照必须一起清掉 —— 否则空间永远只涨不跌');
  assert.equal(existsSync(join(snapDir(NEIGHBOR), 'meta.json')), true, '别的会话的旧快照一个字节都不许动');
});

// ══════════════════════════════════════════════════════════════════════════
await shutServer(main.child);
console.log(`\n—— check-r120-checkpoint:${PASS} 绿 / ${FAILS} 红(共 ${PASS + FAILS} 条)——`);
if (FAILS) { console.log('红的条目:'); for (const n of failed) console.log(`  ✗ ${n}`); }
if (process.env.R120_KEEP_TMP !== '1') { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ } }
else console.log(`[r120] 保留夹具目录:${TMP}`);
process.exit(FAILS ? 1 : 0);
