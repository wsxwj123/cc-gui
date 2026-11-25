#!/usr/bin/env node
// r214 白盒单测:会话常驻进程关闭时,回合收尾只剩后台任务在跑 → 进程转空闲;后台任务都结束 → 关掉。
// 钉住三件事:
//   ① 纯函数 msUntilNoFreshLiveTask(离"没有新鲜活后台任务"还有多久)与 hasFreshLiveTask 互为判据;
//   ② 常驻关、手上有新鲜活后台任务、键相同时,复用判定是沿用这个进程('defer'),不另起第二个;
//   ③ 源码接线:finalize 的空闲判据、常驻关的空闲进程不武装空闲回收时长、后台任务簿记消息之后的关闭检查、复用时同步常驻开关。
// 行为本身由验收套件 tests/acceptance/r214-bg-only-stopbtn/ 用真后端 + 假命令行覆盖。
//
// Run: node tests/unit/check-r214-bg-only-stopbtn.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const home = mkdtempSync(join(tmpdir(), 'cgui-r214-'));
process.env.HOME = home; // import 之前先换 HOME:模块顶层若读家目录,读到的是临时目录
process.env.USERPROFILE = home;

const { msUntilNoFreshLiveTask, hasFreshLiveTask, decideIdleSlotReuse, chatCompatKey, SHELL_TASK_FRESH_MS } =
  await import('../../server/routes/chat.js');

let passed = 0;
const failures = [];
function check(label, fn) {
  try { fn(); passed += 1; } catch (e) { failures.push(`✗ ${label}\n    ${String(e?.message || e).split('\n').join('\n    ')}`); }
}

const NOW = 10_000_000_000;
const MIN = 60_000;
const task = (kind, ageMs) => ({ toolUseId: null, kind, epoch: 0, createdAt: NOW - ageMs });
const tasksOf = (...list) => new Map(list.map((t, i) => [`t${i}`, t]));

// ── ① msUntilNoFreshLiveTask ──────────────────────────────────────────────────
check('没有条目 / 不是 Map → 0', () => {
  assert.equal(msUntilNoFreshLiveTask(new Map(), NOW), 0);
  assert.equal(msUntilNoFreshLiveTask(null, NOW), 0);
  assert.equal(msUntilNoFreshLiveTask(undefined, NOW), 0);
});
check('shell 按 SHELL_TASK_FRESH_MS 算到期', () => {
  assert.equal(msUntilNoFreshLiveTask(tasksOf(task('shell', 10 * MIN)), NOW), SHELL_TASK_FRESH_MS - 10 * MIN);
});
check('指定窗口:shell / 其它各按自己的窗口,取最晚到期的那条', () => {
  const win = { shell: 100 * MIN, other: 30 * MIN };
  assert.equal(msUntilNoFreshLiveTask(tasksOf(task('subagent', 10 * MIN)), NOW, win), 20 * MIN);
  assert.equal(msUntilNoFreshLiveTask(tasksOf(task('subagent', 10 * MIN), task('shell', 90 * MIN)), NOW, win), 20 * MIN);
  assert.equal(msUntilNoFreshLiveTask(tasksOf(task('subagent', 5 * MIN), task('shell', 60 * MIN)), NOW, win), 40 * MIN);
});
check('全部过窗 → 0;刚好到窗长算过窗(与 hasFreshLiveTask 的 < 判据一致)', () => {
  const win = { shell: 100 * MIN, other: 30 * MIN };
  assert.equal(msUntilNoFreshLiveTask(tasksOf(task('shell', 100 * MIN), task('unknown', 31 * MIN)), NOW, win), 0);
  assert.equal(hasFreshLiveTask(tasksOf(task('shell', 100 * MIN)), NOW, win), false);
});
check('默认窗口下与 hasFreshLiveTask 互为判据(>0 当且仅当还有新鲜条目)', () => {
  const ages = [0, 1, 10 * MIN, 29 * MIN, 30 * MIN, 31 * MIN, 119 * MIN, 120 * MIN, 121 * MIN, 600 * MIN];
  for (const kind of ['shell', 'subagent', 'unknown']) {
    for (const age of ages) {
      const m = tasksOf(task(kind, age));
      assert.equal(msUntilNoFreshLiveTask(m, NOW) > 0, hasFreshLiveTask(m, NOW), `${kind} 年龄 ${age}ms`);
    }
  }
  const mixed = tasksOf(task('shell', 121 * MIN), task('subagent', 29 * MIN));
  assert.equal(msUntilNoFreshLiveTask(mixed, NOW) > 0, hasFreshLiveTask(mixed, NOW));
});
check('跳过空条目', () => {
  const m = new Map([['a', null], ['b', task('shell', 0)]]);
  assert.equal(msUntilNoFreshLiveTask(m, NOW), SHELL_TASK_FRESH_MS);
});

// ── ② 复用判定:常驻关、只剩后台任务时沿用同一个进程 ────────────────────────────
const key = chatCompatKey({ workingDir: '/tmp/r214', effort: 'medium', appendSystemPrompt: '', promptSuggestions: false,
  globalRead: false, dirs: [], maxBudgetUsd: null, acw: null, ams: null, amm: null, genui: false });
check('常驻关 + 键相同 + 新鲜活 shell → defer(沿用,不关旧开新)', () => {
  assert.equal(decideIdleSlotReuse({ slotCompatKey: key, reuseKey: key, wantKeepAlive: false, liveTasks: tasksOf(task('shell', 0)), now: NOW }), 'defer');
});
check('常驻关 + 键相同 + 没有新鲜活后台任务 → close', () => {
  assert.equal(decideIdleSlotReuse({ slotCompatKey: key, reuseKey: key, wantKeepAlive: false, liveTasks: new Map(), now: NOW }), 'close');
  assert.equal(decideIdleSlotReuse({ slotCompatKey: key, reuseKey: key, wantKeepAlive: false, liveTasks: tasksOf(task('shell', SHELL_TASK_FRESH_MS)), now: NOW }), 'close');
});
check('常驻开 + 键相同 → reuse(不变)', () => {
  assert.equal(decideIdleSlotReuse({ slotCompatKey: key, reuseKey: key, wantKeepAlive: true, liveTasks: new Map(), now: NOW }), 'reuse');
});

// ── ③ 源码接线(去掉整行注释后匹配)────────────────────────────────────────────
const raw = readFileSync(join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
const src = raw.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
const between = (from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点:${from}`);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b > a, `起点之后找不到终点:${to}`);
  return src.slice(a, b);
};

check('finalize:常驻开,或常驻关但手上有新鲜活后台任务 → 转空闲;其余条件不变', () => {
  const fin = between('const finalize = (opts) => {', 'slot.finalizeSuggestionWait = () => {');
  assert.ok(fin.includes('const holdForBgTasks = !slot.keepAlive && hasFreshLiveTask(slot.liveTasks, Date.now());'));
  assert.ok(fin.includes('if ((slot.keepAlive || holdForBgTasks) && slot.sessionId && !slot.closing && !slot.pumpEnded) {'));
  assert.ok(!fin.includes('if (slot.keepAlive && slot.sessionId && !slot.closing && !slot.pumpEnded) {'), '旧判据不应残留');
  assert.ok(/\} else \{\s*\n\s*try \{ input\.close\(\); \} catch \{\}\s*\n\s*\}/.test(fin), '其余情形照旧关输入');
});
check('finalize:常驻关转空闲时只武装到期检查、直接返回,不进空闲回收时长那段;常驻开那段原样在后面', () => {
  const fin = between('const finalize = (opts) => {', 'slot.finalizeSuggestionWait = () => {');
  const iBranch = fin.indexOf('if (!slot.keepAlive) {');
  const iArm = fin.indexOf('armBgTaskExpiryCheck();', iBranch);
  const iReturn = fin.indexOf('return;', iArm);
  const iIdleMs = fin.indexOf('const idleMsNow = () => resolveKeepAliveIdleMs(');
  const iReclaim = fin.indexOf('const idleReclaim = () => {');
  assert.ok(iBranch > 0 && iArm > iBranch && iReturn > iArm, '常驻关分支:武装到期检查后返回');
  assert.ok(iIdleMs > iReturn && iReclaim > iIdleMs, '常驻开的空闲回收段在常驻关分支之后、原样保留');
  assert.ok(fin.indexOf('deliverLine(slot, JSON.stringify({ type: \'done\', exitCode: 0 }));') < iBranch, '常驻关转空闲同样先发 done');
});
check('closeIdleWithoutBgTasks:只管空闲、常驻关、未在关闭中的进程;手上没有新鲜活后台任务才关输入', () => {
  const fn = between('const closeIdleWithoutBgTasks = () => {', 'const armBgTaskExpiryCheck = () => {');
  assert.ok(fn.includes('if (!slot.idle || slot.keepAlive || slot.closing || slot.pumpEnded) return false;'));
  assert.ok(fn.includes('if (hasFreshLiveTask(slot.liveTasks, Date.now())) return false;'));
  assert.ok(/slot\.closing = true;\s*\n\s*try \{ input\.close\(\); \} catch \{\}\s*\n\s*return true;/.test(fn));
});
check('armBgTaskExpiryCheck:按最晚到期时刻武装,到点没关成且仍是常驻关空闲就再等', () => {
  const fn = between('const armBgTaskExpiryCheck = () => {', 'const finalize = (opts) => {');
  assert.ok(fn.includes('msUntilNoFreshLiveTask(slot.liveTasks, Date.now())'));
  assert.ok(fn.includes('if (!closeIdleWithoutBgTasks() && slot.idle && !slot.keepAlive && !slot.closing && !slot.pumpEnded) armBgTaskExpiryCheck();'));
});
check('消息泵:后台任务簿记消息转发之后查一次', () => {
  const iDeliver = src.indexOf('deliverLine(slot, line);');
  const iCheck = src.indexOf("if (m.type === 'system' && (m.task_id || m.subtype === 'background_tasks_changed')) closeIdleWithoutBgTasks();");
  assert.ok(iDeliver > 0 && iCheck > iDeliver, '检查在转发之后');
  assert.ok(src.slice(iDeliver, iCheck).split('\n').length <= 3, '紧跟在转发之后');
});
check('复用:按这条消息同步常驻开关(在推消息之前)', () => {
  const blk = between('s.permissionMode = chosenMode;', "s.input.push({ type: 'user', message: { role: 'user', content: turnContent } });");
  assert.ok(blk.includes('s.keepAlive = wantKeepAlive;'));
});

rmSync(home, { recursive: true, force: true });
if (failures.length) {
  console.error(failures.join('\n'));
  console.error(`✗ r214 bg-only-stopbtn 单测:${failures.length} 条失败 / ${passed} 条通过`);
  process.exit(1);
}
console.log(`✓ r214 bg-only-stopbtn 单测全部通过(${passed} 条)`);
process.exit(0);
