// check-r228-checkpoints-retired:影子快照停用之后只留清理旧数据所需(r228 方案 1.8、T6;接口 3.2.6)。
// node tests/unit/check-r228-checkpoints-retired.mjs
// A 进程内挂 routes/checkpoints.js,PATH 指向一个空目录(找不到 git):
//   A1 前提与模块形态(只剩默认导出,清扫、回收、只给测试的内部导出都没了)
//   A2 GET /api/checkpoints-stats 照样列出:count = meta.json 条目数,没有 meta.json 或读不出为 null;只要目录有占用就列;空目录、链接、
//      白名单外的目录名不列;bytes、totalBytes、按占用降序、标题(改名优先,否则首条用户消息)
//   A3 DELETE /api/checkpoints/:sessionId 照样删除;不存在 404、编号不合格 400(形态不变)
//   A4 旧接口统一 410 { ok:false, code:'CHECKPOINT_RETIRED', error },句子一字不差;旧快照目录与工作区逐字节不变;/api/checkpointsfoo 不归兜底
// B 起完整后端(server/index.js;临时 HOME + q8-helpers/cu-preload.mjs 把 userInfo 家目录也指过去;PATH 同样找不到 git):
//   B1 启动不再排清扫:旧版本启动清扫会删掉待回收目录里的 logs/、改写 reclaim-pending.json;这里给最短延迟后目录逐字节不变,日志里没有清扫行;
//      index.js 不再引用清扫排程
//   B2 真实挂载顺序下:统计列得出、旧接口 410、按会话删除删得掉
// 端口 6900–6990;不起命令行、不连受保护端口。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r228-cpr-')));
const NOGIT_BIN = path.join(tmp, 'empty-bin');
fs.mkdirSync(NOGIT_BIN);
process.env.HOME = tmp; process.env.USERPROFILE = tmp; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
process.env.PATH = NOGIT_BIN; // 本进程与它起的子进程都找不到 git(node 自己用绝对路径 process.execPath 起)
const { default: express } = await import('express');
const checkpointsModule = await import('../../server/routes/checkpoints.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const GONE = { ok: false, code: 'CHECKPOINT_RETIRED', error: '文件快照已改用命令行自己的备份，这个接口已停用' };
const sid = (n) => `e2280000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ---------- 夹具小工具 ----------
function put(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return Buffer.byteLength(content);
}
/** 整棵树的逐项快照(不跟随链接):相对路径、类型、大小、修改时间、内容哈希。前后相等 = 一个字节、一个时间戳都没动。 */
function snapshotTree(root) {
  const out = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = fs.lstatSync(p);
      const rel = path.relative(root, p);
      if (st.isSymbolicLink()) out.push([rel, 'link', fs.readlinkSync(p)]);
      else if (st.isDirectory()) { out.push([rel, 'dir', st.mtimeMs]); walk(p); }
      else out.push([rel, 'file', st.size, st.mtimeMs, crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')]);
    }
  };
  walk(root);
  return out;
}
function writeTranscript(home, sessionId, lines) {
  const proj = path.join(home, '.claude', 'projects', '-r228-cpr-ws');
  put(path.join(proj, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify({ sessionId, ...l })).join('\n') + '\n');
}
function request(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = data ? { 'content-type': 'application/json', 'content-length': data.length } : {};
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch { /* 不是 JSON */ }
        resolve({ status: res.statusCode, type: String(res.headers['content-type'] || ''), text: buf, json });
      });
    });
    req.on('error', reject);
    req.setTimeout(15_000, () => req.destroy(new Error(`请求超时 ${method} ${p}`)));
    if (data) req.write(data);
    req.end();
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

// ---------- A:进程内 ----------
const ROOT = path.join(tmp, '.claude', 'gui', 'checkpoints');
const WS = path.join(tmp, 'ws');
put(path.join(WS, 'a.txt'), 'orig-a\n');
const S_META = sid(1), S_BOM = sid(2), S_NOMETA = sid(3), S_BADMETA = sid(4), S_SHAPE = sid(5), S_EMPTY = sid(6), S_LINK = sid(7);
const metaOf = (n) => JSON.stringify({ entries: Array.from({ length: n }, (_, i) => ({ sha: String(i + 1).repeat(40).slice(0, 40), ts: 1_700_000_000_000 + i, label: `第 ${i + 1} 条` })) });
const bytesOf = {};
bytesOf[S_META] = put(path.join(ROOT, S_META, 'meta.json'), metaOf(3)) + put(path.join(ROOT, S_META, 'objects', 'pack', 'p.pack'), 'p'.repeat(9000));
bytesOf[S_BOM] = put(path.join(ROOT, S_BOM, 'meta.json'), String.fromCharCode(0xfeff) + metaOf(2)) + put(path.join(ROOT, S_BOM, 'objects', 'ab', 'cd'), 'b'.repeat(3000));
bytesOf[S_NOMETA] = put(path.join(ROOT, S_NOMETA, 'objects', 'blob'), 'x'.repeat(4096));
bytesOf[S_BADMETA] = put(path.join(ROOT, S_BADMETA, 'meta.json'), '{"entries": [1, 2') + put(path.join(ROOT, S_BADMETA, 'HEAD'), 'ref: refs/heads/master\n');
bytesOf[S_SHAPE] = put(path.join(ROOT, S_SHAPE, 'meta.json'), '{"entries":"不是数组"}');
fs.mkdirSync(path.join(ROOT, S_EMPTY, 'objects', 'pack'), { recursive: true });
put(path.join(ROOT, 'bad.name', 'objects', 'blob'), 'y'.repeat(5000));
put(path.join(ROOT, 'stray.txt'), 'z'.repeat(100));
put(path.join(tmp, 'elsewhere', S_LINK, 'objects', 'blob'), 'w'.repeat(6000));
fs.symlinkSync(path.join(tmp, 'elsewhere', S_LINK), path.join(ROOT, S_LINK));
writeTranscript(tmp, S_META, [{ type: 'user', uuid: 'u1', timestamp: '2026-12-06T06:00:00.000Z', message: { role: 'user', content: '  第一条   提问\n\n帮我改 a.txt  ' } }]);
writeTranscript(tmp, S_BOM, [
  { type: 'user', uuid: 'u2', timestamp: '2026-12-06T06:00:00.000Z', message: { role: 'user', content: '不该用这一条当标题' } },
  { type: 'custom-title', customTitle: '改过名的会话' },
]);

const app = express();
app.use(express.json());
app.use('/api', checkpointsModule.default);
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
const call = (method, p, body) => request(port, method, p, body);

await check('A1 前提:PATH 里找不到 git;checkpoints.js 只剩默认导出(清扫、回收、只给测试的内部导出都已删除)', async () => {
  const probe = spawnSync('git', ['--version']);
  assert.equal(probe.error?.code, 'ENOENT', 'PATH 里不应找得到 git');
  assert.deepEqual(Object.keys(checkpointsModule), ['default']);
});

await check('A2 占用统计不依赖 git:count = meta.json 条目数,读不到为 null;只要有占用就列;空目录、链接、白名单外不列', async () => {
  const r = await call('GET', '/api/checkpoints-stats');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json), ['totalBytes', 'sessions']);
  const rows = r.json.sessions;
  for (const row of rows) assert.deepEqual(Object.keys(row), ['sessionId', 'count', 'bytes', 'title']);
  const want = [
    [S_META, 3, bytesOf[S_META], '第一条 提问 帮我改 a.txt'],
    [S_BOM, 2, bytesOf[S_BOM], '改过名的会话'],
    [S_NOMETA, null, bytesOf[S_NOMETA], ''],
    [S_BADMETA, null, bytesOf[S_BADMETA], ''],
    [S_SHAPE, null, bytesOf[S_SHAPE], ''],
  ].sort((a, b) => b[2] - a[2]);
  assert.deepEqual(rows.map((x) => [x.sessionId, x.count, x.bytes, x.title]), want, '按占用降序;没有 meta.json 的目录也列出、count 为 null');
  assert.equal(r.json.totalBytes, want.reduce((n, x) => n + x[2], 0));
});

await check('A3 按会话删除不依赖 git:删掉整个目录;不存在 404、编号不合格 400(形态不变)', async () => {
  const del = await call('DELETE', `/api/checkpoints/${S_NOMETA}`);
  assert.deepEqual([del.status, del.json], [200, { ok: true, deleted: true }]);
  assert.equal(fs.existsSync(path.join(ROOT, S_NOMETA)), false, '目录已删');
  const again = await call('DELETE', `/api/checkpoints/${S_NOMETA}`);
  assert.deepEqual([again.status, again.json], [404, { error: 'checkpoint session not found', code: 'CHECKPOINT_NOT_FOUND' }]);
  const bad = await call('DELETE', '/api/checkpoints/bad.name');
  assert.deepEqual([bad.status, bad.json], [400, { error: 'invalid sessionId', code: 'CHECKPOINT_NOT_FOUND' }]);
  assert.ok(fs.existsSync(path.join(ROOT, 'bad.name', 'objects', 'blob')), '白名单外的目录不动');
  const link = await call('DELETE', `/api/checkpoints/${S_LINK}`);
  assert.equal(link.status, 200, '是链接时只删链接本身');
  assert.equal(fs.existsSync(path.join(tmp, 'elsewhere', S_LINK, 'objects', 'blob')), true, '链接指向的目录不跟着删');
  const stats = await call('GET', '/api/checkpoints-stats');
  assert.deepEqual(stats.json.sessions.map((x) => x.sessionId).sort(), [S_META, S_BOM, S_BADMETA, S_SHAPE].sort());
});

await check('A4 旧接口统一 410,信封与句子一字不差;不读写旧快照目录与工作区;/api/checkpointsfoo 不归兜底', async () => {
  const before = snapshotTree(ROOT);
  const wsBefore = snapshotTree(WS);
  for (const [method, url, body] of [
    ['POST', '/api/checkpoints', { sessionId: S_META, cwd: WS, label: 'x' }],
    ['GET', `/api/checkpoints?sessionId=${S_META}`],
    ['GET', '/api/checkpoints/'],
    ['GET', `/api/checkpoints/${S_META}`],
    ['GET', `/api/checkpoints/${S_META}/resolve?uuid=u1&timestamp=1700000000000`],
    ['POST', `/api/checkpoints/${S_META}/restore`, { sha: '1'.repeat(40), cwd: WS }],
    ['POST', `/api/checkpoints/${S_META}/restore-file`, { sha: '1'.repeat(40), cwd: WS, file: path.join(WS, 'a.txt'), allowDelete: true }],
    ['DELETE', `/api/checkpoints/${S_META}/${'1'.repeat(40)}`],
    ['DELETE', `/api/checkpoints/${S_META}/abc1234`],
    ['PUT', `/api/checkpoints/${S_META}`, {}],
    ['PATCH', `/api/checkpoints/${S_META}/x/y/z`, {}],
  ]) {
    const r = await call(method, url, body);
    assert.deepEqual([r.status, r.json], [410, GONE], `${method} ${url}:${r.text}`);
    assert.ok(r.type.includes('application/json'), `${method} ${url} 应回 JSON`);
  }
  assert.deepEqual(snapshotTree(ROOT), before, '410 的请求不得读写旧快照目录');
  assert.deepEqual(snapshotTree(WS), wsBefore, '工作区文件不动');
  const other = await call('GET', '/api/checkpointsfoo');
  assert.equal(other.status, 404, '兜底只管 /api/checkpoints 本身及其下');
  assert.equal((await call('GET', '/api/checkpoints-stats')).status, 200, '统计不被兜底吞掉');
});
await new Promise((resolve) => server.close(resolve));

// ---------- B:完整后端 ----------
const HOME_B = path.join(tmp, 'home-b');
const ROOT_B = path.join(HOME_B, '.claude', 'gui', 'checkpoints');
const S_SWEEP = sid(11);
// 旧版本的启动清扫在「没超限但有待回收标记」时补回收:不需要 git 就会删掉 logs/(这正是要停掉的自动删除)。
// meta 条目不带时间:带了旧时间会被判成超龄、改走按天数回收,那条路在不是 git 仓的目录上什么都不改,测不出区别。
put(path.join(ROOT_B, S_SWEEP, 'meta.json'), JSON.stringify({ entries: [{ sha: 'a'.repeat(40), label: '旧快照' }] }));
put(path.join(ROOT_B, S_SWEEP, 'reclaim-pending.json'), JSON.stringify({ dropped: ['f'.repeat(40)] }));
put(path.join(ROOT_B, S_SWEEP, 'logs', 'HEAD'), 'reflog\n');
put(path.join(ROOT_B, S_SWEEP, 'objects', 'blob'), 'q'.repeat(2048));
const old = new Date('2020-01-01T00:00:00Z');
for (const rel of ['meta.json', 'reclaim-pending.json', 'logs/HEAD', 'logs', 'objects/blob', 'objects', '']) fs.utimesSync(path.join(ROOT_B, S_SWEEP, rel), old, old);

const portB = await freePort();
const env = { ...process.env, HOME: HOME_B, USERPROFILE: HOME_B, CU_TEST_HOME: HOME_B, PORT: String(portB), PATH: NOGIT_BIN,
  CGUI_DISABLE_FILE_WATCHER: '1', CGUI_CHECKPOINT_SWEEP: '1', CGUI_CHECKPOINT_SWEEP_DELAY_MS: '0', CGUI_CHECKPOINT_SWEEP_IDLE_MS: '0' };
for (const k of Object.keys(env)) if (k.startsWith('ANTHROPIC_') || k === 'CLAUDE_CONFIG_DIR' || k === 'CGUI_ENABLE_LOCAL_ROUTES') delete env[k];
const preload = pathToFileURL(path.join(REPO, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
const treeB = snapshotTree(ROOT_B);
const child = spawn(process.execPath, ['--import', preload, path.join(REPO, 'server', 'index.js')], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', (b) => { log += b; });
child.stderr.on('data', (b) => { log += b; });
let up = false;
for (let i = 0; i < 120 && !up && child.exitCode === null; i++) {
  try { up = (await request(portB, 'GET', '/api/health')).status === 200; } catch { /* 还没起来 */ }
  if (!up) await new Promise((r) => setTimeout(r, 250));
}

await check('B1 启动不再排清扫:最短延迟下等 2.5 秒,待回收的旧快照目录逐字节不变,日志里没有清扫行;index.js 不再引用清扫排程', async () => {
  assert.ok(up, `完整后端没起来:\n${log.slice(-1500)}`);
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual(snapshotTree(ROOT_B), treeB, '启动后旧快照目录不得被清扫改动');
  assert.ok(!log.includes('[checkpoints] sweep'), `不应出现清扫日志:\n${log.split('\n').filter((l) => l.includes('[checkpoints]')).join('\n')}`);
  const indexSrc = fs.readFileSync(path.join(REPO, 'server', 'index.js'), 'utf8');
  for (const name of ['runStartupSweep', 'checkpointSweepPlan', 'CGUI_CHECKPOINT_SWEEP']) assert.ok(!indexSrc.includes(name), `index.js 仍引用 ${name}`);
});

await check('B2 真实挂载顺序下:统计列得出、旧接口 410、按会话删除删得掉(PATH 里同样没有 git)', async () => {
  assert.ok(up, '完整后端没起来');
  const stats = await request(portB, 'GET', '/api/checkpoints-stats');
  assert.equal(stats.status, 200, stats.text);
  assert.deepEqual(stats.json.sessions.map((x) => [x.sessionId, x.count]), [[S_SWEEP, 1]]);
  for (const [method, url, body] of [['POST', '/api/checkpoints', { sessionId: S_SWEEP, cwd: WS }], ['GET', `/api/checkpoints/${S_SWEEP}`], ['DELETE', `/api/checkpoints/${S_SWEEP}/abc1234`]]) {
    const r = await request(portB, method, url, body);
    assert.deepEqual([r.status, r.json], [410, GONE], `${method} ${url}:${r.text}`);
  }
  assert.deepEqual(snapshotTree(ROOT_B), treeB, '410 不动旧快照目录');
  const del = await request(portB, 'DELETE', `/api/checkpoints/${S_SWEEP}`);
  assert.deepEqual([del.status, del.json], [200, { ok: true, deleted: true }]);
  assert.equal(fs.existsSync(path.join(ROOT_B, S_SWEEP)), false);
});

// 只结束本测试起的那个后端进程:先 TERM,3 秒不退再 KILL
if (child.exitCode === null) {
  child.kill('SIGTERM');
  const exited = await Promise.race([new Promise((r) => child.once('exit', () => r(true))), new Promise((r) => setTimeout(() => r(false), 3000))]);
  if (!exited) { try { child.kill('SIGKILL'); } catch { /* 已退 */ } }
}
const passed = results.filter(Boolean).length;
console.log(`\ncheck-r228-checkpoints-retired: ${passed} passed, ${results.length - passed} failed`);
fs.rmSync(tmp, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
process.exit(passed === results.length ? 0 : 1);
