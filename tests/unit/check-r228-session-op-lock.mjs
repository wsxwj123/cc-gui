// check-r228-session-op-lock:server/services/session-op-lock.js 单测(r228 方案 1.2a;接口 3.2 公共约定)。
// node tests/unit/check-r228-session-op-lock.mjs
// 覆盖:先到先做;不同会话互不阻塞;同一份记录经软链接目录、不同大小写到达时同一队;排队超时 503 且不再占队;fn 抛错照样放锁;
// 出队后按种类复查(回合在跑 409、别处命令行在用 409、读不了登记按在用、发送不复查),复查用的是出队那一刻的情况;参数与配置校验。
// 只用 mkdtemp 临时目录,不起进程、不碰真实家目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r228-oplock-')));
process.env.HOME = tmp; process.env.USERPROFILE = tmp; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
const lockMod = await import('../../server/services/session-op-lock.js');
const { createSessionOpLock, withSessionOp, setSessionOpChecks, SESSION_OP_KINDS } = lockMod;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SID = 'a2280000-0000-4000-8000-000000000001';
const SID2 = 'a2280000-0000-4000-8000-000000000002';
const projDir = path.join(tmp, 'projects', '-ws-one');
fs.mkdirSync(projDir, { recursive: true });
const FILE = path.join(projDir, `${SID}.jsonl`);
const FILE2 = path.join(projDir, `${SID2}.jsonl`);
fs.writeFileSync(FILE, '{}\n'); fs.writeFileSync(FILE2, '{}\n');
// 可手动放行的闸:fn 里 await gate.wait,用例里 gate.open()
function gate() { let open; const wait = new Promise((r) => { open = r; }); return { wait, open }; }
const quiet = () => ({ isRunning: () => false, registration: async () => 'none' });

await check('先到先做:同一份记录上的三个操作按到达顺序执行;持有期间后两个在排队;前一个做完才轮到下一个', async () => {
  const lock = createSessionOpLock({ getChecks: quiet });
  const order = [];
  const g = gate();
  const a = lock.withSessionOp(FILE, 'send', async () => { order.push('a-start'); await g.wait; order.push('a-end'); return 'A'; });
  const b = lock.withSessionOp(FILE, 'rewind-files', async () => { order.push('b'); return 'B'; });
  const c = lock.withSessionOp(FILE, 'restore-file', async () => { order.push('c'); return 'C'; });
  await sleep(20);
  assert.deepEqual(order, ['a-start']);
  assert.equal(lock.waitingCount(FILE), 2);
  g.open();
  assert.deepEqual([await a, await b, await c], ['A', 'B', 'C']);
  assert.deepEqual(order, ['a-start', 'a-end', 'b', 'c']);
  assert.equal(lock.waitingCount(FILE), 0);
});

await check('不同会话互不阻塞;同一份记录经软链接目录或不同大小写的路径到达时同一队(macOS / Windows 不分大小写);记录还不存在时按目录真实路径 + 文件名', async () => {
  const lock = createSessionOpLock({ getChecks: quiet });
  const g = gate();
  const order = [];
  const held = lock.withSessionOp(FILE, 'send', async () => { await g.wait; order.push('held'); });
  await lock.withSessionOp(FILE2, 'send', async () => { order.push('other'); });
  assert.deepEqual(order, ['other'], '另一个会话不该等');
  const link = path.join(tmp, 'projects', 'link-ws');
  fs.symlinkSync(projDir, link);
  const viaLink = lock.withSessionOp(path.join(link, `${SID}.jsonl`), 'send', async () => { order.push('via-link'); });
  await sleep(20);
  assert.equal(lock.waitingCount(FILE), 1, '经软链接到达的应排在同一队');
  let viaCase = Promise.resolve();
  if (process.platform === 'darwin' || process.platform === 'win32') {
    viaCase = lock.withSessionOp(path.join(projDir, `${SID.toUpperCase()}.jsonl`), 'send', async () => { order.push('via-case'); });
    await sleep(20);
    assert.equal(lock.waitingCount(FILE), 2, '大小写不同的路径应排在同一队');
  }
  g.open();
  await held; await viaLink; await viaCase;
  assert.deepEqual(order.slice(0, 3), ['other', 'held', 'via-link']);
  const ghostSid = 'a2280000-0000-4000-8000-0000000000ff';
  const ghost = path.join(projDir, `${ghostSid}.jsonl`);
  const g2 = gate();
  const p1 = lock.withSessionOp(ghost, 'send', () => g2.wait);
  const p2 = lock.withSessionOp(path.join(link, `${ghostSid}.jsonl`), 'send', async () => 'ok');
  await sleep(20);
  assert.equal(lock.waitingCount(ghost), 1, '不存在的记录经软链接目录到达也应同一队');
  g2.open(); await p1; assert.equal(await p2, 'ok');
});

await check('排队超时:到点回 503 SESSION_OP_BUSY、fn 不执行、不再占队(排在它后面的照常等前面那个做完就轮到)', async () => {
  const lock = createSessionOpLock({ getChecks: quiet, waitMs: 300 });
  const ran = [];
  const t0 = Date.now();
  const a = lock.withSessionOp(FILE, 'send', async () => { await sleep(450); ran.push('a'); });
  const b = lock.withSessionOp(FILE, 'rewind-files', async () => { ran.push('b'); });
  await sleep(200);
  const c = lock.withSessionOp(FILE, 'send', async () => { ran.push('c'); return Date.now() - t0; });
  const rb = await b;
  assert.ok(Date.now() - t0 >= 290, '应等到上限');
  assert.deepEqual(rb, { ok: false, status: 503, code: 'SESSION_OP_BUSY', error: '这个会话有别的操作在进行，请稍后再试' });
  assert.equal(lock.waitingCount(FILE), 1, '超时的那个应已离队');
  await a;
  const tookC = await c;
  assert.deepEqual(ran, ['a', 'c']);
  assert.ok(tookC >= 440 && tookC < 1000, `c 应在 a 做完后立即轮到,实际 ${tookC}ms`);
});

await check('fn 抛错:错误照抛,锁照样放,下一个照常执行;返回值原样交回', async () => {
  const lock = createSessionOpLock({ getChecks: quiet });
  const a = lock.withSessionOp(FILE, 'trim', async () => { await sleep(30); throw new Error('boom'); });
  const b = lock.withSessionOp(FILE, 'history-submit', async () => ({ ok: true, n: 1 }));
  await assert.rejects(a, /boom/);
  assert.deepEqual(await b, { ok: true, n: 1 });
  assert.equal(lock.waitingCount(FILE), 0);
});

await check('复查·按种类:真还原 / 单文件恢复在回合在跑时回各自的 409 句子;预演回合在跑照做;别处命令行在用(live / unverified / 读登记出错)回 409 SESSION_IN_USE;发送等不复查', async () => {
  const state = { running: false, reg: 'none', regCalls: 0, runCalls: 0 };
  const lock = createSessionOpLock({ getChecks: () => ({
    isRunning: (sid) => { state.runCalls++; assert.equal(sid, SID); return state.running; },
    registration: async (sid) => { state.regCalls++; assert.equal(sid, SID); if (state.reg === 'throw') throw new Error('EACCES'); return state.reg; },
  }) });
  let ran = 0;
  const op = (kind) => lock.withSessionOp(FILE, kind, async () => { ran++; return 'ran'; });
  state.running = true;
  assert.deepEqual(await op('rewind-files'), { ok: false, status: 409, code: 'SESSION_RUNNING', error: '会话正在回复，请先停止再还原文件' });
  assert.deepEqual(await op('restore-file'), { ok: false, status: 409, code: 'SESSION_RUNNING', error: '会话正在回复，请先停止再恢复文件' });
  assert.equal(await op('rewind-preview'), 'ran', '预演在回合在跑时照做');
  assert.equal(ran, 1);
  state.running = false;
  for (const reg of ['live', 'unverified', 'throw']) {
    state.reg = reg;
    for (const kind of ['rewind-preview', 'rewind-files', 'restore-file']) {
      assert.deepEqual(await op(kind), { ok: false, status: 409, code: 'SESSION_IN_USE', error: '这个会话正被另一个命令行进程使用，请先结束它' }, `${reg}/${kind}`);
    }
  }
  assert.equal(ran, 1, '复查不通过时 fn 不执行');
  state.running = true; state.reg = 'live';
  const before = { ...state };
  for (const kind of ['send', 'history-preview', 'history-submit', 'trim']) assert.equal(await op(kind), 'ran', kind);
  assert.equal(state.runCalls, before.runCalls, '这几种不查回合'); assert.equal(state.regCalls, before.regCalls, '这几种不查登记');
  state.running = false; state.reg = 'none';
  assert.equal(await op('rewind-files'), 'ran');
  assert.deepEqual(Object.keys(SESSION_OP_KINDS).sort(), ['history-preview', 'history-submit', 'restore-file', 'rewind-files', 'rewind-preview', 'send', 'trim']);
});

await check('复查用出队那一刻的情况:排队时没在跑、出队前开始跑 → 409;排队时在用、出队前退出 → 照做;登记只在前一个做完之后才查', async () => {
  const state = { running: false, reg: 'none', regAt: [] };
  const lock = createSessionOpLock({ getChecks: () => ({ isRunning: () => state.running, registration: async () => { state.regAt.push(Date.now()); return state.reg; } }) });
  const g = gate();
  let releasedAt = 0;
  const a = lock.withSessionOp(FILE, 'send', async () => { await g.wait; releasedAt = Date.now(); });
  const b = lock.withSessionOp(FILE, 'rewind-files', async () => 'b-ran');
  await sleep(20);
  state.running = true;
  g.open(); await a;
  assert.equal((await b).code, 'SESSION_RUNNING');
  state.running = false; state.reg = 'live';
  const g2 = gate();
  const a2 = lock.withSessionOp(FILE, 'send', async () => { await g2.wait; releasedAt = Date.now(); });
  const b2 = lock.withSessionOp(FILE, 'restore-file', async () => 'b2-ran');
  await sleep(20);
  assert.equal(state.regAt.length, 0, '排队期间不查登记');
  state.reg = 'none';
  g2.open(); await a2;
  assert.equal(await b2, 'b2-ran');
  assert.equal(state.regAt.length, 1);
  assert.ok(state.regAt[0] >= releasedAt, '登记在前一个做完之后才查');
});

await check('参数与配置:种类不认识、文件名不是 <会话编号>.jsonl、fn 不是函数 → TypeError 且不排队;种类要复查而依赖没配 → 抛错;setSessionOpChecks 校验参数,配好后默认那把锁用它', async () => {
  const lock = createSessionOpLock({ getChecks: quiet });
  await assert.rejects(lock.withSessionOp(FILE, 'rewind', async () => {}), TypeError);
  await assert.rejects(lock.withSessionOp(FILE, '__proto__', async () => {}), TypeError);
  for (const bad of [path.join(projDir, 'x.jsonl'), path.join(projDir, `${SID}.json`), 42, null]) {
    await assert.rejects(lock.withSessionOp(bad, 'send', async () => {}), TypeError, String(bad));
  }
  await assert.rejects(lock.withSessionOp(FILE, 'send', null), TypeError);
  assert.equal(lock.waitingCount(FILE), 0);
  const bare = createSessionOpLock({});
  assert.equal(await bare.withSessionOp(FILE, 'send', async () => 'sent'), 'sent', '发送不需要复查依赖');
  await assert.rejects(bare.withSessionOp(FILE, 'rewind-files', async () => 'x'), /复查的依赖没有配置/);
  await assert.rejects(withSessionOp(FILE, 'rewind-preview', async () => 'x'), /复查的依赖没有配置/, '默认那把锁没配置时不静默放行');
  assert.throws(() => setSessionOpChecks({ isRunning: () => false }), TypeError);
  assert.throws(() => setSessionOpChecks({ isRunning: 1, registration: async () => 'none' }), TypeError);
  setSessionOpChecks({ isRunning: () => false, registration: async () => 'live' });
  assert.equal((await withSessionOp(FILE, 'rewind-preview', async () => 'x')).code, 'SESSION_IN_USE');
  setSessionOpChecks({ isRunning: () => false, registration: async () => 'none' });
  assert.equal(await withSessionOp(FILE, 'rewind-preview', async () => 'x'), 'x');
});

fs.rmSync(tmp, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r228-session-op-lock: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
