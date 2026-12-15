#!/usr/bin/env node
// r231:后台命令卡片的「停止」先交给命令行(server/routes/chat.js 的 pickBgTaskStopSlot / stopBgTaskNative)。
//   ① 挑进程纯函数:恰好一个「在跑任务表里有该编号 + 类型 shell + 会话编号一致 + query 有 stopTask」才返回它;
//      两个匹配、类型不是后台命令、会话编号不一致、缺 stopTask、空参数都返回 null。
//   ② 发停止 + 等确认:恰好一个匹配才发 stopTask(恰好 1 次);以任务离开在跑任务表为确认,不依赖通知与应答的先后;
//      请求被拒立即返回 false、不等满时限;一直不回应按时限返回 false,之后晚到的拒绝不留未处理的 promise 拒绝;
//      同步抛错返回 false;应答成功但任务没离开在跑任务表也按超时算。
//   ③ 路由:路径不合形态 400;没有会话进程时照旧按进程结束,返回体带 via:'process'。
// 全程用假的会话进程对象,不起真实命令行;在临时 HOME 里跑。
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const home = mkdtempSync(join(tmpdir(), 'cgui-r231-bgstop-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const unhandled = [];
process.on('unhandledRejection', (e) => { unhandled.push(e); });

const { pickBgTaskStopSlot, stopBgTaskNative, BG_TASK_NATIVE_STOP_TIMEOUT_MS } = await import(`${root}/server/routes/chat.js`);

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n      ${String(e?.message || e).split('\n').slice(0, 4).join('\n      ')}`); }
}

const SID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const TID = 'bzr231x';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 假会话进程:liveTasks 与消息泵簿记同形({ toolUseId, kind, epoch, createdAt });stopTask 行为由 onStop 决定。
function fakeSlot({ sessionId = SID, kind = 'shell', taskId = TID, onStop, withStopTask = true } = {}) {
  const slot = { sessionId, liveTasks: new Map(), stopCalls: [] };
  if (kind) slot.liveTasks.set(taskId, { toolUseId: 'toolu_x', kind, epoch: 0, createdAt: Date.now() });
  slot.query = withStopTask ? { stopTask: (id) => { slot.stopCalls.push(id); return onStop ? onStop(slot, id) : Promise.resolve(); } } : {};
  return slot;
}
// 模拟命令行:先发结束通知(消息泵删条目),再回 success
const notifyThenSuccess = (delayMs) => (slot, id) => new Promise((r) => setTimeout(() => { slot.liveTasks.delete(id); r(); }, delayMs));

console.log('check-r231-bgtask-stop');

await check('时限常量为 5 秒', () => assert.equal(BG_TASK_NATIVE_STOP_TIMEOUT_MS, 5000));

// ── ① 挑进程 ──
await check('挑进程:恰好一个匹配 → 返回它', () => {
  const a = fakeSlot(); const b = fakeSlot({ sessionId: OTHER, taskId: 'other1' });
  assert.equal(pickBgTaskStopSlot([b, a], TID, SID), a);
});
await check('挑进程:两个匹配 → null', () => {
  assert.equal(pickBgTaskStopSlot([fakeSlot(), fakeSlot()], TID, SID), null);
});
await check('挑进程:类型不是后台命令(subagent / unknown)→ null', () => {
  assert.equal(pickBgTaskStopSlot([fakeSlot({ kind: 'subagent' })], TID, SID), null);
  assert.equal(pickBgTaskStopSlot([fakeSlot({ kind: 'unknown' })], TID, SID), null);
});
await check('挑进程:会话编号不一致或会话编号未落定 → null', () => {
  assert.equal(pickBgTaskStopSlot([fakeSlot({ sessionId: OTHER })], TID, SID), null);
  assert.equal(pickBgTaskStopSlot([fakeSlot({ sessionId: null })], TID, SID), null);
});
await check('挑进程:任务不在在跑任务表 / 缺 stopTask / 空参数 / 无进程 → null', () => {
  assert.equal(pickBgTaskStopSlot([fakeSlot({ kind: null })], TID, SID), null);
  assert.equal(pickBgTaskStopSlot([fakeSlot({ withStopTask: false })], TID, SID), null);
  assert.equal(pickBgTaskStopSlot([fakeSlot()], '', SID), null);
  assert.equal(pickBgTaskStopSlot([fakeSlot()], TID, ''), null);
  assert.equal(pickBgTaskStopSlot([], TID, SID), null);
  assert.equal(pickBgTaskStopSlot(undefined, TID, SID), null);
  assert.equal(pickBgTaskStopSlot([null, { sessionId: SID }], TID, SID), null);
});

// ── ② 发停止 + 等确认 ──
await check('恰好一个匹配 → 发 1 次 stopTask(任务编号),任务离开在跑任务表 → true', async () => {
  const a = fakeSlot({ onStop: notifyThenSuccess(30) }); const b = fakeSlot({ sessionId: OTHER, taskId: 'other1' });
  const t0 = Date.now();
  assert.equal(await stopBgTaskNative(TID, SID, [a, b], 5000), true);
  assert.deepEqual(a.stopCalls, [TID]);
  assert.deepEqual(b.stopCalls, []);
  assert.ok(Date.now() - t0 < 1000, '确认后应立即返回');
});
await check('不依赖先后:应答先到、结束通知后到 → 仍以任务离开为确认,返回 true', async () => {
  const a = fakeSlot({ onStop: (slot, id) => { setTimeout(() => slot.liveTasks.delete(id), 150); return Promise.resolve(); } });
  assert.equal(await stopBgTaskNative(TID, SID, [a], 5000), true);
  assert.equal(a.stopCalls.length, 1);
});
await check('两个匹配 → 不发 stopTask,返回 false', async () => {
  const a = fakeSlot({ onStop: notifyThenSuccess(10) }); const b = fakeSlot({ onStop: notifyThenSuccess(10) });
  assert.equal(await stopBgTaskNative(TID, SID, [a, b], 300), false);
  assert.equal(a.stopCalls.length + b.stopCalls.length, 0);
  assert.ok(a.liveTasks.has(TID) && b.liveTasks.has(TID));
});
await check('类型不是后台命令 → 不发 stopTask,返回 false', async () => {
  const a = fakeSlot({ kind: 'subagent', onStop: notifyThenSuccess(10) });
  assert.equal(await stopBgTaskNative(TID, SID, [a], 300), false);
  assert.equal(a.stopCalls.length, 0);
});
await check('会话编号不一致 → 不发 stopTask,返回 false', async () => {
  const a = fakeSlot({ onStop: notifyThenSuccess(10) });
  assert.equal(await stopBgTaskNative(TID, OTHER, [a], 300), false);
  assert.equal(a.stopCalls.length, 0);
});
await check('停止请求被拒 → 立即返回 false,不等满时限', async () => {
  const a = fakeSlot({ onStop: () => new Promise((_, rej) => setTimeout(() => rej(new Error('R231 模拟命令行回错误')), 30)) });
  const t0 = Date.now();
  assert.equal(await stopBgTaskNative(TID, SID, [a], 5000), false);
  assert.ok(Date.now() - t0 < 1000, `被拒后应立即返回,实际 ${Date.now() - t0}ms`);
  assert.equal(a.stopCalls.length, 1);
});
let rejectLate = null;
await check('一直不回应 → 按时限返回 false;之后晚到的拒绝不留未处理的 promise 拒绝', async () => {
  const a = fakeSlot({ onStop: () => new Promise((_, rej) => { rejectLate = rej; }) });
  const t0 = Date.now();
  const result = await stopBgTaskNative(TID, SID, [a], 300);
  const ms = Date.now() - t0;
  assert.equal(result, false);
  assert.ok(ms >= 300 && ms < 1500, `应在时限附近返回,实际 ${ms}ms`);
  assert.equal(a.stopCalls.length, 1);
  rejectLate(new Error('R231 模拟命令行进程退出'));   // 进程退出时开发包才拒绝挂着的请求
  await sleep(50);
});
await check('应答成功但任务没离开在跑任务表 → 按时限返回 false', async () => {
  const a = fakeSlot({ onStop: () => Promise.resolve() });
  assert.equal(await stopBgTaskNative(TID, SID, [a], 300), false);
});
await check('stopTask 同步抛错 → 返回 false,不抛出', async () => {
  const a = fakeSlot({ onStop: () => { throw new Error('R231 模拟同步抛错'); } });
  assert.equal(await stopBgTaskNative(TID, SID, [a], 300), false);
});
await check('不传会话进程表(本进程没有运行中的会话进程)→ false', async () => {
  assert.equal(await stopBgTaskNative(TID, SID), false);
});
await check('全程没有未处理的 promise 拒绝', async () => {
  await sleep(50);
  assert.deepEqual(unhandled.map((e) => String(e?.message || e)), []);
});

// ── ③ 路由:400 与按进程结束的返回体 ──
const express = (await import('express')).default;
const { default: agentsRoutes } = await import(`${root}/server/routes/agents.js`);
const app = express(); app.use(express.json()); app.use('/api', agentsRoutes);
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const kill = async (p) => {
  const r = await fetch(`${base}/api/bgtask/kill`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: p }) });
  return { status: r.status, body: await r.json() };
};
await check('路由:路径不合形态 → 400 invalid bgtask output path', async () => {
  for (const p of ['/tmp/claude-501/x/y/out/bzr231x.output', '/tmp/claude-501/x/y/tasks/bzr231x.txt', '/tmp/claude-501/x/../y/tasks/bzr231x.output']) {
    const r = await kill(p);
    assert.equal(r.status, 400, p);
    assert.deepEqual(r.body, { error: 'invalid bgtask output path' }, p);
  }
});
await check('路由:没有会话进程、无进程持有文件 → 200 { ok, located:false, killed:[], via:process }', async () => {
  const r = await kill(`/tmp/claude-501/-x-r231-ws/${SID}/tasks/bzr231none.output`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, located: false, killed: [], via: 'process' });
});
server.close();

console.log(failed ? `FAIL check-r231-bgtask-stop(${failed} 条红)` : 'PASS check-r231-bgtask-stop');
process.exit(failed ? 1 : 0);
