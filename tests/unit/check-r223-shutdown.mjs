// check-r223-shutdown:结束信号的统一处理(r223 T13;接口 3.5、3.11)。
// node tests/unit/check-r223-shutdown.mjs
// 一、server/utils/shutdown.js 的 runShutdown:释放任务并行且先于结束子进程任务、释放整体最多 1500 毫秒、释放进行中再调用(第二个
//     信号)直接结束、任务抛错不挡后面的任务。每段用带查询串的地址导入一份新的模块实例,互不影响。
// 二、installShutdownSignals:子进程里装好处理,真发 SIGTERM / SIGINT,看退出码 0、结束子进程任务只跑一次、第二个信号直接结束。
// 三、routes/chat-queue.js 的 releaseQueuedForShutdown(真交付账本 + 假进程表):只撤 later 编号、逐条并行、不发中断,
//     三种结论的计数与日志行,总时限,没有排队编号时立即完成。
// 不起命令行、不连网、不写文件。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const SHUTDOWN_URL = new URL('../../server/utils/shutdown.js', import.meta.url);
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 5).join('\n       ')}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let instance = 0;
const freshShutdown = () => import(`${SHUTDOWN_URL.href}?case=${++instance}`);

console.log('[runShutdown]');
await check('释放任务并行跑完之后才跑结束子进程任务(按登记先后);runShutdown 不退出进程', async () => {
  const sd = await freshShutdown();
  const order = [];
  const t0 = Date.now();
  sd.registerShutdownTask('kill-a', () => order.push('kill-a'), { phase: 'kill' });
  sd.registerShutdownTask('rel-1', async () => { order.push('rel-1 start'); await sleep(150); order.push('rel-1 end'); }, { phase: 'release' });
  sd.registerShutdownTask('rel-2', async () => { order.push('rel-2 start'); await sleep(150); order.push('rel-2 end'); }, { phase: 'release' });
  sd.registerShutdownTask('kill-b', () => order.push('kill-b'), { phase: 'kill' });
  await sd.runShutdown();
  const ms = Date.now() - t0;
  assert.deepEqual(order, ['rel-1 start', 'rel-2 start', 'rel-1 end', 'rel-2 end', 'kill-a', 'kill-b']);
  assert.ok(ms >= 140 && ms < 290, `两个 150 毫秒的释放任务并行,共约 150 毫秒(实际 ${ms})`);
});
await check('释放任务一直不结束 → 到 1500 毫秒照样跑结束子进程任务', async () => {
  const sd = await freshShutdown();
  assert.equal(sd.RELEASE_DEADLINE_MS, 1500);
  let killedAt = 0;
  sd.registerShutdownTask('hang', () => new Promise(() => {}), { phase: 'release' });
  sd.registerShutdownTask('kill', () => { killedAt = Date.now(); }, { phase: 'kill' });
  const t0 = Date.now();
  await sd.runShutdown();
  const ms = killedAt - t0;
  assert.ok(killedAt && ms >= 1490 && ms < 1700, `约 1500 毫秒后结束子进程(实际 ${ms})`);
});
await check('释放进行中再调用一次(第二个信号)→ 不再等释放,立即跑结束子进程任务;两次拿到同一个 Promise,任务只跑一次', async () => {
  const sd = await freshShutdown();
  let kills = 0;
  sd.registerShutdownTask('hang', () => new Promise(() => {}), { phase: 'release' });
  sd.registerShutdownTask('kill', () => { kills += 1; }, { phase: 'kill' });
  const t0 = Date.now();
  const first = sd.runShutdown();
  await sleep(100);
  assert.equal(kills, 0, '释放还在等时不结束子进程');
  const second = sd.runShutdown();
  assert.equal(second, first);
  await second;
  const ms = Date.now() - t0;
  assert.ok(ms < 300, `第二次调用后立即结束(实际 ${ms})`);
  await sd.runShutdown();
  assert.equal(kills, 1);
});
await check('没有释放任务 → 结束子进程任务几乎立即执行(不等任何定时器)', async () => {
  const sd = await freshShutdown();
  let kills = 0;
  sd.registerShutdownTask('kill', () => { kills += 1; }, { phase: 'kill' });
  const t0 = Date.now();
  await sd.runShutdown();
  assert.equal(kills, 1);
  assert.ok(Date.now() - t0 < 20, `实际 ${Date.now() - t0}`);
});
await check('任务同步抛错、被拒只记一行日志,不挡后面的任务;阶段名不对的登记直接抛错', async () => {
  const sd = await freshShutdown();
  const order = [];
  const realError = console.error; const lines = [];
  console.error = (...a) => { lines.push(a.join(' ')); };
  try {
    sd.registerShutdownTask('rel-throw', () => { throw new Error('boom1'); }, { phase: 'release' });
    sd.registerShutdownTask('rel-reject', () => Promise.reject(new Error('boom2')), { phase: 'release' });
    sd.registerShutdownTask('rel-ok', async () => { order.push('rel-ok'); }, { phase: 'release' });
    sd.registerShutdownTask('kill-throw', () => { order.push('kill-throw'); throw new Error('boom3'); }, { phase: 'kill' });
    sd.registerShutdownTask('kill-ok', () => order.push('kill-ok'), { phase: 'kill' });
    await sd.runShutdown();
  } finally { console.error = realError; }
  assert.deepEqual(order, ['rel-ok', 'kill-throw', 'kill-ok']);
  assert.deepEqual(lines.sort(), ['[shutdown] kill-throw failed: boom3', '[shutdown] rel-reject failed: boom2', '[shutdown] rel-throw failed: boom1']);
  assert.throws(() => sd.registerShutdownTask('x', () => {}, { phase: 'later' }), TypeError);
  assert.throws(() => sd.registerShutdownTask('x', () => {}), TypeError);
  assert.throws(() => sd.registerShutdownTask('x', null, { phase: 'kill' }), TypeError);
});

console.log('[installShutdownSignals:子进程里真发信号]');
// 子进程:装处理、登记一个释放任务(hang=true 时永不结束)与一个结束子进程任务(同步写一行 killed),就绪后打印 ready。
function startChild({ hang }) {
  const code = `
    import { writeSync } from 'node:fs';
    const sd = await import(${JSON.stringify(SHUTDOWN_URL.href)});
    sd.registerShutdownTask('rel', () => ${hang ? 'new Promise(() => {})' : 'Promise.resolve()'}, { phase: 'release' });
    sd.registerShutdownTask('kill', () => { writeSync(1, 'killed\\n'); }, { phase: 'kill' });
    sd.installShutdownSignals();
    sd.installShutdownSignals(); // 重复安装不重复挂处理
    setInterval(() => {}, 1000);
    writeSync(1, 'ready\\n');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  const ready = new Promise((resolve) => child.stdout.on('data', (d) => { out += d; if (out.includes('ready')) resolve(); }));
  const exited = new Promise((resolve) => child.once('exit', (codeNum, signal) => resolve({ code: codeNum, signal, at: Date.now() })));
  return { child, ready, exited, output: () => out };
}
await check('SIGTERM:释放任务立即完成 → 结束子进程任务跑一次,退出码 0,几乎不耽搁', async () => {
  const c = startChild({ hang: false });
  await c.ready;
  const t0 = Date.now();
  c.child.kill('SIGTERM');
  const ex = await c.exited;
  assert.deepEqual([ex.code, ex.signal], [0, null]);
  assert.equal(c.output().split('\n').filter((l) => l === 'killed').length, 1);
  assert.ok(ex.at - t0 < 300, `实际 ${ex.at - t0} 毫秒`);
});
await check('SIGTERM 后释放卡住,200 毫秒后再来 SIGINT → 直接结束子进程并以退出码 0 退出(不等满 1500 毫秒),任务只跑一次', async () => {
  const c = startChild({ hang: true });
  await c.ready;
  const t0 = Date.now();
  c.child.kill('SIGTERM');
  await sleep(200);
  assert.equal(c.output().includes('killed'), false, '第一个信号后释放还在等');
  c.child.kill('SIGINT');
  const ex = await c.exited;
  const ms = ex.at - t0;
  assert.deepEqual([ex.code, ex.signal], [0, null]);
  assert.equal(c.output().split('\n').filter((l) => l === 'killed').length, 1);
  assert.ok(ms >= 190 && ms < 900, `第二个信号后立即退出(实际 ${ms} 毫秒)`);
});
await check('SIGTERM 后释放卡住、没有第二个信号 → 约 1500 毫秒后照样结束子进程、退出码 0', async () => {
  const c = startChild({ hang: true });
  await c.ready;
  const t0 = Date.now();
  c.child.kill('SIGTERM');
  const ex = await c.exited;
  const ms = ex.at - t0;
  assert.deepEqual([ex.code, ex.signal], [0, null]);
  assert.ok(ms >= 1490 && ms < 2200, `实际 ${ms} 毫秒`);
});

console.log('[releaseQueuedForShutdown(真交付账本)]');
const lg = await import('../../server/services/handoff-ledger.js');
const { releaseQueuedForShutdown } = await import('../../server/routes/chat-queue.js');
const deps = (procIds, extra = {}) => ({
  procs: new Map(procIds.map((id) => [id, { sessionId: `s-${id}` }])),
  ledger: { pendingHandoffs: lg.pendingHandoffs, withdrawUuidsOfSlot: lg.withdrawUuidsOfSlot },
  ...extra,
});
async function captureWarn(fn) {
  const real = console.warn; const lines = [];
  console.warn = (...a) => { lines.push(a.join(' ')); };
  try { return { value: await fn(), lines }; } finally { console.warn = real; }
}
await check('每个进程只撤它无终态的 later 编号:逐条 cancel、并行,不发带 cancel_queued 的中断;先登记 closing 再撤;计数与日志行', async () => {
  lg.__resetHandoffLedger();
  const calls = [];
  const [L1, L2, N1, L3] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const closing = [];
  const slotFns = (pid) => ({
    sessionId: `s-${pid}`,
    cancel: async (u) => { calls.push(`cancel ${pid} ${u === L1 ? 'L1' : u === L2 ? 'L2' : u === L3 ? 'L3' : u}`); await sleep(60); return true; },
    interruptCancelQueued: () => { calls.push(`interrupt ${pid}`); return Promise.resolve({ cancelled: [] }); },
  });
  lg.registerSlot('101', slotFns('101'));
  lg.registerSlot('102', slotFns('102'));
  lg.registerSlot('103', slotFns('103'));
  lg.beginHandoff(L1, { sessionId: 's-101', procId: '101', priority: 'later' });
  lg.beginHandoff(N1, { sessionId: 's-101', procId: '101', priority: null }); // 默认优先级(并入):不撤
  lg.beginHandoff(L2, { sessionId: 's-101', procId: '101', priority: 'later' });
  lg.beginHandoff(L3, { sessionId: 's-103', procId: '103', priority: 'later' });
  const t0 = Date.now();
  const { value, lines } = await captureWarn(() => releaseQueuedForShutdown(deps(['101', '102', '103'], {
    markClosing: (uuids) => { closing.push(...uuids); calls.push(`mark ${uuids.length}`); },
  }), { deadlineMs: 1500 }));
  const ms = Date.now() - t0;
  assert.deepEqual(value, { cancelled: 3, started: 0, unknown: 0 });
  assert.deepEqual(calls, ['mark 2', 'cancel 101 L1', 'cancel 101 L2', 'mark 1', 'cancel 103 L3']);
  assert.deepEqual(closing.sort(), [L1, L2, L3].sort());
  assert.ok(ms < 200, `三条并行各 60 毫秒,共约 60 毫秒(实际 ${ms})`);
  assert.deepEqual(lines, ['[shutdown] queued released: cancelled=3 started=0 unknown=0']);
  assert.deepEqual([L1, L2, L3, N1].map((u) => lg.handoffVerdictOf(u)), ['cancelled', 'cancelled', 'cancelled', null], '并入那条不动');
});
await check('已开始(cancel 回 false 且收到 started)、到点没结论、进程已结束的编号各归其类;总时限按 deadlineMs', async () => {
  lg.__resetHandoffLedger();
  const [A, B, C, D] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  lg.registerSlot('201', {
    sessionId: 's-201',
    cancel: (u) => {
      if (u === A) { lg.noteLifecycle({ type: 'command_lifecycle', command_uuid: A, state: 'started' }); return false; }
      if (u === B) return new Promise(() => {}); // 一直不应答
      return true;
    },
  });
  lg.registerSlot('202', { sessionId: 's-202', cancel: () => true });
  for (const u of [A, B, C]) lg.beginHandoff(u, { sessionId: 's-201', procId: '201', priority: 'later' });
  lg.beginHandoff(D, { sessionId: 's-202', procId: '202', priority: 'later' });
  lg.noteSlotEnded('202'); // 消息泵已结束:不是无终态编号,不撤
  const t0 = Date.now();
  const { value, lines } = await captureWarn(() => releaseQueuedForShutdown(deps(['201', '202']), { deadlineMs: 200 }));
  const ms = Date.now() - t0;
  assert.deepEqual(value, { cancelled: 1, started: 1, unknown: 1 });
  assert.deepEqual(lines, ['[shutdown] queued released: cancelled=1 started=1 unknown=1']);
  assert.ok(ms >= 190 && ms < 450, `到点(200 毫秒)结束(实际 ${ms})`);
});
await check('没有无终态 later 编号 → 立即完成、什么都不调,日志计数全 0;某个进程的撤回同步抛错 → 它的编号算 unknown,别的照常', async () => {
  lg.__resetHandoffLedger();
  let cancels = 0;
  lg.registerSlot('301', { sessionId: 's-301', cancel: () => { cancels += 1; return true; } });
  const N = randomUUID();
  lg.beginHandoff(N, { sessionId: 's-301', procId: '301', priority: null });
  const t0 = Date.now();
  const r1 = await captureWarn(() => releaseQueuedForShutdown(deps(['301']), { deadlineMs: 1500 }));
  assert.ok(Date.now() - t0 < 20);
  assert.deepEqual([r1.value, r1.lines, cancels], [{ cancelled: 0, started: 0, unknown: 0 }, ['[shutdown] queued released: cancelled=0 started=0 unknown=0'], 0]);
  const [X, Y] = [randomUUID(), randomUUID()];
  lg.registerSlot('302', { sessionId: 's-302', cancel: () => true });
  lg.beginHandoff(X, { sessionId: 's-301', procId: '301', priority: 'later' });
  lg.beginHandoff(Y, { sessionId: 's-302', procId: '302', priority: 'later' });
  const broken = deps(['301', '302']);
  broken.ledger = { ...broken.ledger, withdrawUuidsOfSlot: (pid, uuids, opts) => { if (pid === '301') throw new Error('x'); return lg.withdrawUuidsOfSlot(pid, uuids, opts); } };
  const r2 = await captureWarn(() => releaseQueuedForShutdown(broken, { deadlineMs: 1500 }));
  assert.deepEqual(r2.value, { cancelled: 1, started: 0, unknown: 1 });
  assert.deepEqual([lg.handoffVerdictOf(X), lg.handoffVerdictOf(Y)], [null, 'cancelled']);
});

const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-shutdown: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
