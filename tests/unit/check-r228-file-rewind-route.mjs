// check-r228-file-rewind-route:文件还原三个接口的路由层(r228 接口 3.2 公共约定、3.2.1–3.2.3;方案 1.2、1.2a、1.6)。
// node tests/unit/check-r228-file-rewind-route.mjs
// server/routes/file-rewind.js 的 createFileRewindRouter 起在本机 6900–6990 的端口上。执行者两种:注入的常驻进程(假结果,或经真实的
// chat.js rewindFilesOnLiveSlot + 假进程表)与真实的续接进程(services/native-file-rewind.js 的 withSideRewind,起本文件写出的假命令行)。
// 会话锁用 createSessionOpLock 另建一把(出队后复查可控)。会话记录是合成的,开发包读当前分支照常读临时 HOME 下的文件。
// 不起真实命令行、不连网;HOME 指向 mkdtemp 临时目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r228-route-')));
process.env.HOME = tmp; process.env.USERPROFILE = tmp; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const express = (await import('express')).default;
const { createFileRewindRouter, previewHashOf } = await import('../../server/routes/file-rewind.js');
const { createSessionOpLock } = await import('../../server/services/session-op-lock.js');
const nfr = await import('../../server/services/native-file-rewind.js');
const chat = await import('../../server/routes/chat.js');
const { projectDirNameOf } = await import('../../server/utils/safe-path.js');

const CONFIG = path.join(tmp, '.claude');
const WS = path.join(tmp, 'ws');
fs.mkdirSync(WS, { recursive: true });
// r249a:夹具工作区 WS 事先记成已信任(只写 CC-GUI 自己的记录),否则续接进程起不来(403 WORKSPACE_NOT_TRUSTED)
await (await import('./helpers/pretrust.mjs')).pretrustInProcess(WS);
const PH = projectDirNameOf(WS);
fs.mkdirSync(path.join(CONFIG, 'projects', PH), { recursive: true });
const FAKE = path.join(tmp, 'fake-claude.mjs');
const LOG = path.join(tmp, 'fake.jsonl');
// 假命令行:答 initialize 与 rewind_files 控制请求。R228_MODE = ok | missing | error | hang;预演清单取 R228_FILES(JSON 数组)
fs.writeFileSync(FAKE, `import fs from 'node:fs';
import readline from 'node:readline';
const mode = process.env.R228_MODE || 'ok';
const files = JSON.parse(process.env.R228_FILES || '[]');
const log = (o) => fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ pid: process.pid, ...o }) + '\\n');
log({ kind: 'launch', cwd: process.cwd() });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const req = msg.request || {};
  if (msg.type !== 'control_request') return;
  const ok = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
  const fail = (error) => out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error } });
  if (req.subtype === 'initialize') return ok({ commands: [] });
  if (req.subtype !== 'rewind_files') return fail('unsupported');
  log({ kind: 'rewind', uuid: req.user_message_id ?? null, dryRun: req.dry_run === true });
  if (mode === 'hang') return;
  if (mode === 'missing') return ok({ canRewind: false, error: 'No file checkpoint found for this message.' });
  if (mode === 'error') return fail('Disk exploded at /secret/path');
  if (req.dry_run) return ok({ canRewind: true, filesChanged: files, insertions: 3, deletions: 1 });
  return ok({ canRewind: true, skippedLinks: 0 });
});
rl.on('close', () => process.exit(0));
`);
const fakeLog = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 合成会话:U1(第一轮;登记 b.txt 的备份 b0、n1.txt 为这一轮新建)→ A1 → U2(第二轮)→ A2 → U3(没有快照行)→ A3;
// UB 是从 A1 岔出去的旧分支(带快照行,不在当前分支)。备份放 <CONFIG>/file-history/<会话编号>/。
const T = { U1: '2026-12-06T05:49:31.177Z', UB: '2026-12-06T05:49:31.500Z', U2: '2026-12-06T05:49:32.000Z', U3: '2026-12-06T05:49:33.000Z' };
function session() {
  const sid = crypto.randomUUID();
  const [U1, U2, U3, UB, A1, A2, A3, AB] = Array.from({ length: 8 }, () => crypto.randomUUID());
  const hist = path.join(CONFIG, 'file-history', sid);
  fs.mkdirSync(hist, { recursive: true });
  const backup = (tp, v, content) => {
    const n = `${crypto.createHash('sha256').update(`${sid}/${tp}`).digest('hex').slice(0, 16)}@v${v}`;
    fs.writeFileSync(path.join(hist, n), content);
    return { backupFileName: n, version: v, backupTime: T.U1, realParentDir: WS };
  };
  const created = (v) => ({ backupFileName: null, version: v, backupTime: T.U1, realParentDir: WS });
  const snap = (id, backups) => ({ type: 'file-history-snapshot', messageId: id, snapshot: { messageId: id, trackedFileBackups: backups, timestamp: T.U1 }, isSnapshotUpdate: false });
  const delta = (id, tp, b) => ({ type: 'file-history-delta', messageId: crypto.randomUUID(), snapshotMessageId: id, trackingPath: tp, backup: b, timestamp: T.U1 });
  const user = (uuid, text, parentUuid, ts) => ({ parentUuid, isSidechain: false, type: 'user', message: { role: 'user', content: text }, uuid, timestamp: ts, cwd: WS, sessionId: sid });
  const asst = (uuid, parentUuid, ts) => ({ parentUuid, isSidechain: false, type: 'assistant', message: { role: 'assistant', id: `msg_${uuid}`, content: [{ type: 'text', text: 'ok' }] }, uuid, timestamp: ts, cwd: WS, sessionId: sid });
  const records = [
    snap(U1, {}), user(U1, '第一轮', null, T.U1),
    delta(U1, 'b.txt', backup('b.txt', 1, 'b0')), delta(U1, 'n1.txt', created(1)),
    asst(A1, U1, T.U1),
    snap(UB, {}), user(UB, '岔出去的一轮', A1, T.UB), asst(AB, UB, T.UB),
    snap(U2, { 'b.txt': backup('b.txt', 2, 'b1'), 'n1.txt': backup('n1.txt', 2, 'n1-a') }),
    user(U2, '第二轮\n\n  多个   空白', A1, T.U2), asst(A2, U2, T.U2),
    user(U3, '第三轮没有快照行', A2, T.U3), asst(A3, U3, T.U3),
  ];
  const file = path.join(CONFIG, 'projects', PH, `${sid}.jsonl`);
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { sid, file, U1, U2, U3, UB, A1 };
}
// 工作区当前:b.txt = 'b-now'、n1.txt = 'n1-now'(每个用例开头重置;工作区里只放普通文件与链接)
function resetWs() {
  for (const f of fs.readdirSync(WS)) fs.rmSync(path.join(WS, f), { force: true });
  fs.writeFileSync(path.join(WS, 'b.txt'), 'b-now');
  fs.writeFileSync(path.join(WS, 'n1.txt'), 'n1-now');
}

// ── 路由与可控依赖 ──
const NO_CHECKS = () => ({ isRunning: () => false, registration: async () => 'none' });
let lockChecks = NO_CHECKS();
const newLock = (waitMs) => createSessionOpLock({ getChecks: () => lockChecks, waitMs });
let lock = newLock(5000);
let onLockedDone = null; // 锁内的操作做完、放锁之前调用(查执行者是否已经终止)
let liveImpl = async () => null; // 默认:本会话没有可用的常驻进程
let sideImpl = (...a) => nfr.withSideRewind(...a);
let sideMode = 'ok';
let sideFiles = [];
const liveCalls = [];
const deps = {
  withSessionOp: (file, kind, fn) => lock.withSessionOp(file, kind, async () => { try { return await fn(); } finally { onLockedDone?.(kind); } }),
  liveRewind: (sid, uuid, opts) => { liveCalls.push([sid, uuid, opts]); return liveImpl(sid, uuid, opts); },
  sideRewind: (...a) => sideImpl(...a),
  sideLaunch: () => ({ env: { PATH: process.env.PATH, HOME: tmp, R228_MODE: sideMode, R228_FILES: JSON.stringify(sideFiles) }, claudePath: FAKE }),
  liveTimeoutMs: 300,
  sideTimeoutMs: 1500,
};
const app = express();
app.use(express.json());
app.use('/api', createFileRewindRouter(deps));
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
function call(method, p, body) {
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
const rewind = (sid, body) => call('POST', `/sessions/${sid}/rewind-files`, { projectHash: PH, ...body });
const restore = (sid, body) => call('POST', `/sessions/${sid}/restore-file`, { projectHash: PH, ...body });
const checkpoints = (sid, q = `?projectHash=${encodeURIComponent(PH)}`) => call('GET', `/sessions/${sid}/file-checkpoints${q}`);

const results = [];
async function check(name, fn) {
  liveCalls.length = 0; liveImpl = async () => null; sideImpl = (...a) => nfr.withSideRewind(...a); sideMode = 'ok'; sideFiles = [];
  lockChecks = NO_CHECKS(); lock = newLock(5000); onLockedDone = null; resetWs();
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const ok = (result) => ({ ok: true, result: nfr.normalizeRewindResult(result) });
// 假常驻进程:预演回 preview,真还原回 real
const liveFake = (preview, real = { canRewind: true, skippedLinks: 0 }) => async (sid, uuid, { dryRun }) => ok(dryRun ? preview : real);
const H16 = 'a'.repeat(16);
const MISSING_200 = { ok: true, canRewind: false, code: 'FILE_CHECKPOINT_MISSING', error: '这一轮没有文件备份' };
const MISSING_409 = { ok: false, code: 'FILE_CHECKPOINT_MISSING', error: '这一轮没有文件备份' };
const MSG_NOT_FOUND = { ok: false, code: 'MESSAGE_NOT_FOUND', error: '这条消息不在当前对话里，或不是用户提问' };
const SESSION_NOT_FOUND = { ok: false, code: 'SESSION_NOT_FOUND', error: '会话不存在' };
const BACKUP_MISSING = { ok: false, code: 'FILE_BACKUP_MISSING', error: '这一轮没有这个文件的备份（开启原生快照之前的回合、超出命令行保留的最近 100 轮，或备份已被清理），无法单独恢复' };
const REWIND_BUSY = { ok: false, code: 'FILE_REWIND_BUSY', error: '同时在还原的会话太多，请稍后再试' };
const OP_BUSY = { ok: false, code: 'SESSION_OP_BUSY', error: '这个会话有别的操作在进行，请稍后再试' };
const IN_USE = { ok: false, code: 'SESSION_IN_USE', error: '这个会话正被另一个命令行进程使用，请先结束它' };

await check('公共约定·400:编号与请求体不合格一律 SESSION_INVALID_INPUT,写明的句子逐字;不叫执行者', async () => {
  const s = session();
  const b = path.join(WS, 'b.txt');
  const shapes = [
    await call('POST', '/sessions/not-a-session/rewind-files', { projectHash: PH, messageUuid: s.U2, dryRun: true }),
    await call('POST', `/sessions/${s.sid}/rewind-files`, { messageUuid: s.U2, dryRun: true }),
    await rewind(s.sid, { projectHash: 'a/b', messageUuid: s.U2, dryRun: true }),
    await rewind(s.sid, { projectHash: '..', messageUuid: s.U2, dryRun: true }),
    await rewind(s.sid, { messageUuid: '../x', dryRun: true }),
    await rewind(s.sid, { messageUuid: 'a'.repeat(129), dryRun: true }),
    await call('POST', `/sessions/${s.sid}/rewind-files`, [1, 2]),
    await call('POST', '/sessions/not-a-session/restore-file', { projectHash: PH, messageUuid: s.U1, file: b }),
    await restore(s.sid, { messageUuid: 7, file: b }),
    await checkpoints('not-a-session'),
    await checkpoints(s.sid, ''),
    await checkpoints(s.sid, '?projectHash=a%2Fb'),
  ];
  for (const r of shapes) {
    assert.equal(r.status, 400); assert.equal(r.body.ok, false); assert.equal(r.body.code, 'SESSION_INVALID_INPUT');
    assert.equal(typeof r.body.error, 'string'); assert.ok(r.body.error);
  }
  const DRY = { ok: false, code: 'SESSION_INVALID_INPUT', error: 'dryRun 必须是布尔值(true=只预演,false=还原)' };
  for (const dryRun of [undefined, 'true', 1, null]) {
    const r = await rewind(s.sid, { messageUuid: s.U2, dryRun });
    assert.equal(r.status, 400); assert.deepEqual(r.body, DRY);
  }
  const HASH = { ok: false, code: 'SESSION_INVALID_INPUT', error: 'expectedHash 必须是预演返回的 previewHash' };
  for (const expectedHash of [undefined, 'A'.repeat(16), 'a'.repeat(15), 'a'.repeat(17), 'g'.repeat(16), 7]) {
    const r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash });
    assert.equal(r.status, 400); assert.deepEqual(r.body, HASH);
  }
  const FILE = { ok: false, code: 'SESSION_INVALID_INPUT', error: 'file 必须是绝对路径' };
  for (const file of [undefined, 'b.txt', './b.txt', 5, `${WS}/b${String.fromCharCode(0)}.txt`, '/' + 'a'.repeat(5000)]) {
    const r = await restore(s.sid, { messageUuid: s.U1, file });
    assert.equal(r.status, 400); assert.deepEqual(r.body, FILE);
  }
  assert.equal(liveCalls.length, 0);
  liveImpl = liveFake({ canRewind: true, filesChanged: [] });
  assert.equal((await rewind(s.sid, { messageUuid: s.U2, dryRun: true, expectedHash: 'junk' })).status, 200, '预演不看 expectedHash');
  assert.equal(liveCalls.length, 1);
});

await check('公共约定·404 SESSION_NOT_FOUND:会话记录不在(三个接口、projectHash 指向别的目录);不叫执行者', async () => {
  const sid = crypto.randomUUID();
  const u = crypto.randomUUID();
  const s = session();
  for (const r of [
    await rewind(sid, { messageUuid: u, dryRun: true }), await rewind(sid, { messageUuid: u, dryRun: false, expectedHash: H16 }),
    await restore(sid, { messageUuid: u, file: path.join(WS, 'b.txt') }), await checkpoints(sid),
    await rewind(s.sid, { projectHash: 'other-project', messageUuid: s.U2, dryRun: true }),
  ]) {
    assert.equal(r.status, 404); assert.deepEqual(r.body, SESSION_NOT_FOUND);
  }
  assert.equal(liveCalls.length, 0);
});

await check('R228-SEC-1 编号大小写:大写编号的检查点列表、预演与真还原按同一小写会话处理(传给执行者的编号是小写)', async () => {
  // 本机测试目录所在磁盘不区分大小写,文件层面大小写都能找到;真正的鉴别是「传给执行者的编号已是小写」
  // (大小写敏感的磁盘上,按大写拼出的会话文件路径会找不到记录)。
  const s = session();
  const q = `?projectHash=${encodeURIComponent(PH)}`;
  const lower = await checkpoints(s.sid, q);
  assert.equal(lower.status, 200, '小写编号读检查点 200');
  const upper = await checkpoints(s.sid.toUpperCase(), q);
  assert.equal(upper.status, 200, '大写编号也定位到同一份会话记录');
  assert.deepEqual(upper.body, lower.body, '大写与小写读到同一份检查点');
  const files = [path.join(WS, 'b.txt')];
  liveImpl = liveFake({ canRewind: true, filesChanged: files, insertions: 1, deletions: 0 });
  const r = await rewind(s.sid.toUpperCase(), { messageUuid: s.U2, dryRun: true });
  assert.equal(r.status, 200, '大写编号预演 200');
  assert.equal(r.body.ok, true);
  assert.deepEqual(liveCalls, [[s.sid, s.U2, { dryRun: true, timeoutMs: 300 }]], '大写编号进到接口前已转小写');
  // 真还原(共用入参解析):预演与还原两步传给执行者的编号都应是同一小写编号
  liveCalls.splice(0);
  liveImpl = liveFake({ canRewind: true, filesChanged: files, insertions: 1, deletions: 0 }, { canRewind: true, skippedLinks: 0 });
  const real = await rewind(s.sid.toUpperCase(), { messageUuid: s.U2, dryRun: false, expectedHash: previewHashOf(files) });
  assert.equal(real.status, 200, '大写编号真还原 200');
  assert.deepEqual(real.body, { ok: true, restored: true, files, skippedLinks: 0 });
  assert.deepEqual(liveCalls, [
    [s.sid, s.U2, { dryRun: true, timeoutMs: 300 }],
    [s.sid, s.U2, { dryRun: false, timeoutMs: 300 }],
  ], '真还原的预演与还原传给执行者的编号都是小写');
});

await check('公共约定·404 MESSAGE_NOT_FOUND:编号合格但不在当前分支视图里(没有这条、旧分支)或不是用户提问(助手回复);不叫执行者', async () => {
  const s = session();
  liveImpl = liveFake({ canRewind: true, filesChanged: [path.join(WS, 'b.txt')] });
  for (const u of [crypto.randomUUID(), 'abc_DEF-1', s.UB, s.A1]) {
    for (const r of [
      await rewind(s.sid, { messageUuid: u, dryRun: true }), await rewind(s.sid, { messageUuid: u, dryRun: false, expectedHash: H16 }),
      await restore(s.sid, { messageUuid: u, file: path.join(WS, 'b.txt') }),
    ]) {
      assert.equal(r.status, 404, u); assert.deepEqual(r.body, MSG_NOT_FOUND);
    }
  }
  assert.equal(liveCalls.length, 0);
  assert.equal((await rewind(s.sid, { messageUuid: s.U2, dryRun: true })).status, 200, '对照:当前分支里的提问');
});

await check('3.2.1 预演·常驻进程:200 带清单(命令行顺序)、previewHash(排序后换行连接的 sha256 前 16 位)、增删行数;不起续接进程', async () => {
  const s = session();
  const files = [path.join(WS, 'z.txt'), path.join(WS, 'b.txt'), path.join(WS, 'B.txt')];
  liveImpl = liveFake({ canRewind: true, filesChanged: files, insertions: 4, deletions: 2 });
  const n0 = fakeLog().length;
  const r = await rewind(s.sid, { messageUuid: s.U2, dryRun: true });
  const want = crypto.createHash('sha256').update([...files].sort().join('\n')).digest('hex').slice(0, 16);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, canRewind: true, files, previewHash: want, insertions: 4, deletions: 2 });
  assert.equal(previewHashOf(files), want);
  assert.deepEqual(liveCalls, [[s.sid, s.U2, { dryRun: true, timeoutMs: 300 }]]);
  assert.equal(fakeLog().length, n0, '常驻进程可用时不起续接进程');
  liveImpl = liveFake({ canRewind: true });
  const empty = await rewind(s.sid, { messageUuid: s.U1, dryRun: true });
  assert.deepEqual(empty.body, { ok: true, canRewind: true, files: [], previewHash: previewHashOf([]), insertions: 0, deletions: 0 });
});

await check('3.2.1 预演·没有备份:命令行两种原文与其他 canRewind:false 都回同一句 200,原文不进响应', async () => {
  const s = session();
  for (const error of ['No file checkpoint found for this message.', 'File rewinding is not enabled.', 'Weird /secret/path text', undefined]) {
    liveImpl = liveFake({ canRewind: false, error });
    const r = await rewind(s.sid, { messageUuid: s.U2, dryRun: true });
    assert.equal(r.status, 200); assert.deepEqual(r.body, MISSING_200);
  }
});

await check('3.2.1 真还原·常驻进程:同一执行者先预演再还原;哈希不符 409 带新清单、不还原;清单为空不调用还原;canRewind:false 与回合在跑', async () => {
  const s = session();
  const files = [path.join(WS, 'b.txt'), path.join(WS, 'n1.txt')];
  const H = previewHashOf(files);
  const dryRuns = () => liveCalls.splice(0).map((c) => c[2].dryRun);
  liveImpl = liveFake({ canRewind: true, filesChanged: files }, { canRewind: true, skippedLinks: 1 });
  let r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: H });
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, restored: true, files, skippedLinks: 1 });
  assert.deepEqual(dryRuns(), [true, false]);
  r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: 'f'.repeat(16) });
  assert.equal(r.status, 409);
  assert.deepEqual(r.body, { ok: false, code: 'FILE_REWIND_CHANGED', error: '要还原的文件在确认之后有变化，请重新确认', files, previewHash: H });
  assert.deepEqual(dryRuns(), [true]);
  liveImpl = liveFake({ canRewind: true, filesChanged: [] });
  r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: previewHashOf([]) });
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, restored: false, files: [] });
  assert.deepEqual(dryRuns(), [true]);
  liveImpl = liveFake({ canRewind: false, error: 'File rewinding is not enabled.' });
  r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: H });
  assert.equal(r.status, 409); assert.deepEqual(r.body, MISSING_409);
  assert.deepEqual(dryRuns(), [true]);
  // 真还原被命令行以「没有备份」拒绝(执行者归成 canRewind:false)→ 同一种 409;其余 canRewind:false = 命令行报还原失败 → 500 partial:false
  liveImpl = liveFake({ canRewind: true, filesChanged: files }, { canRewind: false, error: 'No file checkpoint found for this message.' });
  r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: H });
  assert.equal(r.status, 409); assert.deepEqual(r.body, MISSING_409);
  liveImpl = liveFake({ canRewind: true, filesChanged: files }, { canRewind: false, error: 'Failed to rewind /secret/a' });
  r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: H });
  assert.equal(r.status, 500); assert.deepEqual(r.body, { ok: false, code: 'FILE_REWIND_FAILED', error: '文件还原没有完成：命令行报错', partial: false });
  liveImpl = async (sid, uuid, { dryRun }) => (dryRun ? ok({ canRewind: true, filesChanged: files }) : { ok: false, kind: 'running' });
  r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: H });
  assert.equal(r.status, 409); assert.deepEqual(r.body, { ok: false, code: 'SESSION_RUNNING', error: '会话正在回复，请先停止再还原文件' });
});

await check('3.2.1 执行失败:500 FILE_REWIND_FAILED 带 partial(真还原已发出为 true);detail 不进响应与日志,日志只记编号前 8 位', async () => {
  const s = session();
  const files = [path.join(WS, 'b.txt')];
  const secret = 'SECRET-DETAIL-/Users/someone/private.txt';
  liveImpl = async (sid, uuid, { dryRun }) => (dryRun ? ok({ canRewind: true, filesChanged: files }) : nfr.rewindFailure('cli-error', { partial: true, detail: secret }));
  const logs = [];
  const warn = console.warn;
  console.warn = (...a) => { logs.push(a.map(String).join(' ')); };
  let r1; let r2;
  try {
    r1 = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: previewHashOf(files) });
    liveImpl = async () => nfr.rewindFailure('cli-error', { partial: false, detail: secret });
    r2 = await rewind(s.sid, { messageUuid: s.U2, dryRun: true });
  } finally { console.warn = warn; }
  assert.equal(r1.status, 500); assert.deepEqual(r1.body, { ok: false, code: 'FILE_REWIND_FAILED', error: '文件还原没有完成：命令行报错', partial: true });
  assert.equal(r2.status, 500); assert.deepEqual(r2.body, { ok: false, code: 'FILE_REWIND_FAILED', error: '文件还原没有完成：命令行报错', partial: false });
  assert.ok(!(JSON.stringify([r1.body, r2.body]) + logs.join('\n')).includes('SECRET-DETAIL'), '失败原文不进响应与日志');
  const own = logs.filter((l) => l.startsWith('[file-rewind]'));
  assert.ok(own.some((l) => l.includes(`sid=${s.sid.slice(0, 8)} `) && l.includes('FILE_REWIND_FAILED')), '日志记编号前 8 位与错误代码');
  assert.ok(!own.some((l) => l.includes(s.sid)), '日志不记完整会话编号');
});

await check('执行者选择:常驻进程不可用 → 续接进程(工作目录取会话记录);同一进程先预演再还原;预演后常驻进程不可用 → 续接进程上从预演重来', async () => {
  const s = session();
  const files = [path.join(WS, 'b.txt')];
  sideFiles = files;
  const n0 = fakeLog().length;
  let r = await rewind(s.sid, { messageUuid: s.U2, dryRun: true });
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, canRewind: true, files, previewHash: previewHashOf(files), insertions: 3, deletions: 1 });
  r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: previewHashOf(files) });
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, restored: true, files, skippedLinks: 0 });
  const log = fakeLog().slice(n0);
  const launches = log.filter((e) => e.kind === 'launch');
  assert.equal(launches.length, 2); assert.ok(launches.every((e) => e.cwd === WS), JSON.stringify(launches));
  assert.deepEqual(log.filter((e) => e.pid === launches[1].pid && e.kind === 'rewind').map((e) => [e.uuid, e.dryRun]), [[s.U2, true], [s.U2, false]]);
  assert.ok(launches.every((e) => !alive(e.pid)), '续接进程用完即退');
  liveCalls.length = 0;
  const n1 = fakeLog().length;
  liveImpl = async (sid, uuid, { dryRun }) => (dryRun ? ok({ canRewind: true, filesChanged: files }) : null);
  r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: previewHashOf(files) });
  assert.equal(r.status, 200); assert.equal(r.body.restored, true);
  assert.deepEqual(liveCalls.map((c) => c[2].dryRun), [true, false]);
  assert.deepEqual(fakeLog().slice(n1).filter((e) => e.kind === 'rewind').map((e) => e.dryRun), [true, false]);
});

await check('续接进程没有名额 → 503 FILE_REWIND_BUSY(预演、真还原、单文件恢复相同)', async () => {
  const s = session();
  sideImpl = async () => ({ busy: true });
  for (const r of [
    await rewind(s.sid, { messageUuid: s.U2, dryRun: true }), await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: H16 }),
    await restore(s.sid, { messageUuid: s.U1, file: path.join(WS, 'b.txt') }),
  ]) {
    assert.equal(r.status, 503); assert.deepEqual(r.body, REWIND_BUSY);
  }
});

await check('超时·续接进程:到点先终止再回 500(预演 partial:false);放锁时进程已退出,排在后面的同会话操作随后照做', async () => {
  const s = session();
  const files = [path.join(WS, 'b.txt')];
  sideMode = 'hang';
  const n0 = fakeLog().length;
  const seen = [];
  onLockedDone = () => { seen.push(fakeLog().slice(n0).filter((e) => e.kind === 'launch').map((e) => alive(e.pid))); };
  const first = rewind(s.sid, { messageUuid: s.U2, dryRun: true });
  for (let i = 0; i < 100 && !fakeLog().slice(n0).some((e) => e.kind === 'rewind'); i++) await sleep(20);
  sideMode = 'ok'; sideFiles = files;
  const second = rewind(s.sid, { messageUuid: s.U2, dryRun: true });
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.status, 500);
  assert.deepEqual(r1.body, { ok: false, code: 'FILE_REWIND_FAILED', error: '文件还原没有完成：命令行 2 秒内没有完成', partial: false });
  assert.equal(r2.status, 200); assert.deepEqual(r2.body.files, files);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], [false], '第一个操作放锁时,挂住的续接进程已退出');
});

await check('超时·常驻进程:控制通道到点 → 先关本会话进程并等它退出,再回 500(真还原已发出 partial:true),之后才放锁', async () => {
  const s = session();
  const files = [path.join(WS, 'b.txt')];
  let closed = 0;
  let closedDone = false;
  const slot = { sessionId: s.sid, idle: true, exitCode: null, closing: false, pumpEnded: false, input: { isClosed: () => false },
    query: { rewindFiles: (uuid, { dryRun }) => (dryRun ? Promise.resolve({ canRewind: true, filesChanged: files }) : new Promise(() => {})) } };
  const procs = new Map([['p0', slot]]);
  const closeSession = async (id) => { closed++; assert.equal(id, s.sid); await sleep(150); closedDone = true; };
  liveImpl = (sid, uuid, opts) => chat.rewindFilesOnLiveSlot(sid, uuid, { ...opts, procs, closeSession });
  const seen = [];
  onLockedDone = () => { seen.push(closedDone); };
  const r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: previewHashOf(files) });
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { ok: false, code: 'FILE_REWIND_FAILED', error: '文件还原没有完成：命令行 1 秒内没有完成', partial: true });
  assert.equal(closed, 1); assert.deepEqual(seen, [true]);
});

await check('会话锁:排队超时 503;出队后回合在跑 409 SESSION_RUNNING(预演照做);别的命令行进程在用 409 SESSION_IN_USE;检查点列表不排队', async () => {
  const s = session();
  const b = path.join(WS, 'b.txt');
  liveImpl = liveFake({ canRewind: true, filesChanged: [b] });
  lock = newLock(300);
  let release = null;
  const held = lock.withSessionOp(s.file, 'send', () => new Promise((r) => { release = r; }));
  for (let i = 0; i < 50 && !release; i++) await sleep(10);
  const pre = await rewind(s.sid, { messageUuid: s.U2, dryRun: true });
  const real = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: H16 });
  const one = await restore(s.sid, { messageUuid: s.U1, file: b });
  for (const r of [pre, real, one]) { assert.equal(r.status, 503); assert.deepEqual(r.body, OP_BUSY); }
  assert.equal((await checkpoints(s.sid)).status, 200, '检查点列表不进锁');
  release(); await held;
  assert.equal(liveCalls.length, 0);
  lockChecks = { isRunning: () => true, registration: async () => 'none' };
  let r = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: H16 });
  assert.equal(r.status, 409); assert.deepEqual(r.body, { ok: false, code: 'SESSION_RUNNING', error: '会话正在回复，请先停止再还原文件' });
  r = await restore(s.sid, { messageUuid: s.U1, file: b });
  assert.equal(r.status, 409); assert.deepEqual(r.body, { ok: false, code: 'SESSION_RUNNING', error: '会话正在回复，请先停止再恢复文件' });
  assert.equal(liveCalls.length, 0);
  assert.equal((await rewind(s.sid, { messageUuid: s.U2, dryRun: true })).status, 200, '回合在跑也能预演');
  liveCalls.length = 0;
  for (const registration of [async () => 'live', async () => 'unverified', async () => { throw new Error('EACCES'); }]) {
    lockChecks = { isRunning: () => false, registration };
    for (const x of [
      await rewind(s.sid, { messageUuid: s.U2, dryRun: true }), await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: H16 }),
      await restore(s.sid, { messageUuid: s.U1, file: b }),
    ]) {
      assert.equal(x.status, 409); assert.deepEqual(x.body, IN_USE);
    }
  }
  assert.equal(liveCalls.length, 0);
});

await check('3.2.2 检查点列表:当前分支里带快照行的提问,最新在前,标签压空白、时间为毫秒;会话记录读不出时三个接口各回 500', async () => {
  const s = session();
  const r = await checkpoints(s.sid);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, entries: [
    { messageUuid: s.U2, ts: Date.parse(T.U2), label: '第二轮 多个 空白' },
    { messageUuid: s.U1, ts: Date.parse(T.U1), label: '第一轮' },
  ] });
  fs.chmodSync(s.file, 0o000);
  try {
    const list = await checkpoints(s.sid);
    assert.equal(list.status, 500); assert.deepEqual(list.body, { ok: false, code: 'FILE_HISTORY_READ_FAILED', error: '读取会话记录失败' });
    const rw = await rewind(s.sid, { messageUuid: s.U2, dryRun: true });
    assert.equal(rw.status, 500); assert.deepEqual(rw.body, { ok: false, code: 'FILE_REWIND_FAILED', error: '文件还原没有完成：读取会话记录失败', partial: false });
    const rf = await restore(s.sid, { messageUuid: s.U1, file: path.join(WS, 'b.txt') });
    assert.equal(rf.status, 500); assert.deepEqual(rf.body, { ok: false, code: 'FILE_RESTORE_FAILED', error: '恢复没有完成：读取会话记录失败' });
  } finally { fs.chmodSync(s.file, 0o600); }
  assert.equal(liveCalls.length, 0);
});

await check('3.2.3 单文件恢复:工作区外 403、没登记 404 在预演之前;预演没有备份 404、预演失败 500、不在清单 unchanged;restored / deleted / already-absent;链接 403', async () => {
  const s = session();
  const b = path.join(WS, 'b.txt');
  const n1 = path.join(WS, 'n1.txt');
  liveImpl = liveFake({ canRewind: true, filesChanged: [b, n1] });
  const outside = path.join(tmp, 'outside.txt');
  fs.writeFileSync(outside, 'x');
  let r = await restore(s.sid, { messageUuid: s.U1, file: outside });
  assert.equal(r.status, 403); assert.deepEqual(r.body, { ok: false, code: 'FILE_RESTORE_REJECTED', error: '这个文件在工作区外，不能单独恢复' });
  r = await restore(s.sid, { messageUuid: s.U1, file: path.join(WS, 'never.txt') });
  assert.equal(r.status, 404); assert.deepEqual(r.body, BACKUP_MISSING);
  r = await restore(s.sid, { messageUuid: s.U3, file: b });
  assert.equal(r.status, 404); assert.deepEqual(r.body, BACKUP_MISSING);
  assert.equal(liveCalls.length, 0, '这三种不起执行者');
  liveImpl = liveFake({ canRewind: false, error: 'No file checkpoint found for this message.' });
  r = await restore(s.sid, { messageUuid: s.U1, file: b });
  assert.equal(r.status, 404); assert.deepEqual(r.body, BACKUP_MISSING);
  liveImpl = async () => nfr.rewindFailure('cli-error', { detail: 'SECRET-DETAIL' });
  r = await restore(s.sid, { messageUuid: s.U1, file: b });
  assert.equal(r.status, 500); assert.deepEqual(r.body, { ok: false, code: 'FILE_RESTORE_FAILED', error: '恢复没有完成：命令行报错' });
  liveImpl = liveFake({ canRewind: true, filesChanged: [n1] });
  r = await restore(s.sid, { messageUuid: s.U1, file: b });
  assert.deepEqual([r.status, r.body], [200, { ok: true, action: 'unchanged' }]);
  assert.equal(fs.readFileSync(b, 'utf8'), 'b-now');
  liveImpl = liveFake({ canRewind: true, filesChanged: [b, n1] });
  r = await restore(s.sid, { messageUuid: s.U1, file: b });
  assert.deepEqual([r.status, r.body], [200, { ok: true, action: 'restored' }]);
  assert.equal(fs.readFileSync(b, 'utf8'), 'b0');
  r = await restore(s.sid, { messageUuid: s.U1, file: n1 });
  assert.deepEqual([r.status, r.body], [200, { ok: true, action: 'deleted' }]);
  assert.equal(fs.existsSync(n1), false);
  r = await restore(s.sid, { messageUuid: s.U1, file: n1 });
  assert.deepEqual([r.status, r.body], [200, { ok: true, action: 'already-absent' }]);
  const victim = path.join(WS, 'victim.txt');
  fs.writeFileSync(victim, 'victim');
  fs.rmSync(b);
  fs.symlinkSync(victim, b);
  liveCalls.length = 0;
  r = await restore(s.sid, { messageUuid: s.U1, file: b });
  assert.equal(r.status, 403); assert.deepEqual(r.body, { ok: false, code: 'FILE_RESTORE_REJECTED', error: '这个文件是链接或不是普通文件，不能单独恢复' });
  assert.equal(fs.readFileSync(victim, 'utf8'), 'victim'); assert.equal(liveCalls.length, 1, '链接在预演之后判出');
});

await check('3.2.3 常驻进程不可用 → 续接进程上预演后写回;同一会话的单文件恢复进锁(回合在跑 409 不起进程)', async () => {
  const s = session();
  const b = path.join(WS, 'b.txt');
  sideFiles = [b];
  const n0 = fakeLog().length;
  const r = await restore(s.sid, { messageUuid: s.U1, file: b });
  assert.deepEqual([r.status, r.body], [200, { ok: true, action: 'restored' }]);
  assert.equal(fs.readFileSync(b, 'utf8'), 'b0');
  const log = fakeLog().slice(n0);
  assert.deepEqual(log.filter((e) => e.kind === 'rewind').map((e) => [e.uuid, e.dryRun]), [[s.U1, true]], '只预演,不调用真还原');
  lockChecks = { isRunning: () => true, registration: async () => 'none' };
  const n1 = fakeLog().length;
  assert.equal((await restore(s.sid, { messageUuid: s.U1, file: b })).status, 409);
  assert.equal(fakeLog().length, n1);
});

await check('r250·运行目录保护:回退清单含电脑操控运行目录文件时预演与真还原都 403 FILE_REWIND_REJECTED,不调真还原;相对路径按会话工作目录解析;普通清单照常 200', async () => {
  const s = session();
  const b = path.join(WS, 'b.txt');
  const rtDir = path.join(tmp, '.claude-gui', 'cu-runtime');
  fs.mkdirSync(rtDir, { recursive: true });
  const rtFile = path.join(rtDir, 'grants.json');
  fs.writeFileSync(rtFile, '{"version":2}');
  const denyBody = { ok: false, code: 'FILE_REWIND_REJECTED', error: '该路径属于电脑操控运行目录,不提供访问' };
  const files = [b, rtFile];
  liveImpl = liveFake({ canRewind: true, filesChanged: files });
  const dry = await rewind(s.sid, { messageUuid: s.U2, dryRun: true });
  assert.equal(dry.status, 403); assert.deepEqual(dry.body, denyBody);
  const real = await rewind(s.sid, { messageUuid: s.U2, dryRun: false, expectedHash: previewHashOf(files) });
  assert.equal(real.status, 403); assert.deepEqual(real.body, denyBody);
  assert.equal(liveCalls.every((c) => c[2].dryRun === true), true, '被拒时只做了预演,没有调用真还原');
  assert.equal(liveCalls.length, 2, '预演与真还原各调用一次预演,真还原在预演之后就被拒');
  liveImpl = liveFake({ canRewind: true, filesChanged: [b, path.relative(WS, rtFile)] });
  const rel = await rewind(s.sid, { messageUuid: s.U2, dryRun: true });
  assert.equal(rel.status, 403); assert.deepEqual(rel.body, denyBody, '相对路径按会话工作目录解析后命中');
  liveImpl = liveFake({ canRewind: true, filesChanged: [rtDir] });
  assert.equal((await rewind(s.sid, { messageUuid: s.U2, dryRun: true })).status, 403, '运行目录本身也在保护范围');
  const link = path.join(WS, 'link-to-grants.json');
  fs.symlinkSync(rtFile, link);
  liveImpl = liveFake({ canRewind: true, filesChanged: [link] });
  const viaLink = await rewind(s.sid, { messageUuid: s.U2, dryRun: true });
  assert.equal(viaLink.status, 403); assert.deepEqual(viaLink.body, denyBody, '末段符号链接取真实路径后命中');
  fs.unlinkSync(link);
  liveImpl = liveFake({ canRewind: true, filesChanged: [b] });
  const okr = await rewind(s.sid, { messageUuid: s.U2, dryRun: true });
  assert.equal(okr.status, 200); assert.equal(okr.body.ok, true); assert.deepEqual(okr.body.files, [b]);
  fs.rmSync(path.join(tmp, '.claude-gui'), { recursive: true, force: true });
});

server.close();
fs.rmSync(tmp, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((x) => !x).length;
console.log(`\ncheck-r228-file-rewind-route: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
