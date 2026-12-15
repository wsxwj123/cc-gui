#!/usr/bin/env node
// r214 白盒单测:会话常驻进程关闭时,回合收尾只剩后台任务在跑 → 进程转空闲;后台任务都结束 → 留一段收尾宽限再关。
// 钉住四件事:
//   ① 纯函数 msUntilNoFreshLiveTask(离"没有新鲜活后台任务"还有多久)与 hasFreshLiveTask 互为判据;
//   ② 复用判定:常驻关、手上有新鲜活后台任务、键相同时沿用这个进程('defer'),不另起第二个;再过 reuseModeWithoutDeferral:
//      键与常驻开关都没变 → 按照常复用(不带延后提示),常驻开关改了或偏好类字段不同 → 照旧 'defer';收尾宽限里键相同 → 沿用;
//   ③ 收尾宽限的判定 inBgTaskCloseGrace 与时长常量;
//   ④ 源码接线:finalize 的空闲判据、常驻关的空闲进程不武装空闲回收时长、簿记消息之后挂宽限(不立即关)、宽限到点才关、
//      复活与复用清掉宽限、复用时同步常驻开关。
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

const {
  msUntilNoFreshLiveTask, hasFreshLiveTask, decideIdleSlotReuse, chatCompatKey, SHELL_TASK_FRESH_MS,
  reuseModeWithoutDeferral, inBgTaskCloseGrace, BG_TASK_CLOSE_GRACE_MS,
} = await import('../../server/routes/chat.js');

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

// ── ② 复用判定:常驻关、只剩后台任务时沿用同一个进程;没有要延后生效的改动就不带延后提示 ─────────────
// r237:effort 不再进兼容键;造「只差一个可延后字段」的两个键改用 append(原来用 effort)
const keyOf = (append) => chatCompatKey({ workingDir: '/tmp/r214', appendSystemPrompt: append, promptSuggestions: false,
  globalRead: false, dirs: [], maxBudgetUsd: null, acw: null, ams: null, amm: null, genui: false });
const key = keyOf('medium');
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

// 复用块实际的两步:先 decideIdleSlotReuse,再 reuseModeWithoutDeferral(参数同复用块)
const finalMode = ({ slotKey = key, wantKey = key, slotKeepAlive, wantKeepAlive, liveTasks, inCloseGrace = false }) =>
  reuseModeWithoutDeferral(
    decideIdleSlotReuse({ slotCompatKey: slotKey, reuseKey: wantKey, wantKeepAlive, liveTasks, now: NOW }),
    { slotCompatKey: slotKey, reuseKey: wantKey, slotKeepAlive, wantKeepAlive, inCloseGrace });
const liveShell = () => tasksOf(task('shell', 0));
check('问题一:常驻关起的进程、常驻关的消息、键相同、手上有活后台命令 → reuse(应答不带延后提示)', () => {
  assert.equal(finalMode({ slotKeepAlive: false, wantKeepAlive: false, liveTasks: liveShell() }), 'reuse');
  assert.equal(finalMode({ slotKeepAlive: false, wantKeepAlive: false, liveTasks: tasksOf(task('subagent', 0)) }), 'reuse');
});
check('常驻开时起的进程收到常驻关的消息(键相同,r152b B3)→ 照旧 defer(带延后提示:"关常驻"要等后台任务结束才生效)', () => {
  assert.equal(finalMode({ slotKeepAlive: true, wantKeepAlive: false, liveTasks: liveShell() }), 'defer');
});
check('偏好类字段不同(换了思考强度)→ 照旧 defer,常驻开关开或关都一样', () => {
  for (const [slotKeepAlive, wantKeepAlive] of [[false, false], [true, true], [true, false]]) {
    assert.equal(finalMode({ wantKey: keyOf('high'), slotKeepAlive, wantKeepAlive, liveTasks: liveShell() }), 'defer', `${slotKeepAlive}/${wantKeepAlive}`);
  }
});
check('问题二:常驻关、后台任务都结束、还在收尾宽限里、键相同 → reuse(沿用,不关旧开新);宽限过了 → close', () => {
  assert.equal(finalMode({ slotKeepAlive: false, wantKeepAlive: false, liveTasks: new Map(), inCloseGrace: true }), 'reuse');
  assert.equal(finalMode({ slotKeepAlive: false, wantKeepAlive: false, liveTasks: new Map(), inCloseGrace: false }), 'close');
});
check('收尾宽限里但配置变了(键不同)→ close(与常驻开时后台任务结束后换配置一致)', () => {
  assert.equal(finalMode({ wantKey: keyOf('high'), slotKeepAlive: false, wantKeepAlive: false, liveTasks: new Map(), inCloseGrace: true }), 'close');
});
check('常驻开不变:键相同 → reuse;键不同且没有活后台任务 → close;收尾宽限里打开常驻 → reuse', () => {
  assert.equal(finalMode({ slotKeepAlive: true, wantKeepAlive: true, liveTasks: new Map() }), 'reuse');
  assert.equal(finalMode({ slotKeepAlive: true, wantKeepAlive: true, liveTasks: liveShell() }), 'reuse');
  assert.equal(finalMode({ wantKey: keyOf('high'), slotKeepAlive: true, wantKeepAlive: true, liveTasks: new Map() }), 'close');
  assert.equal(finalMode({ slotKeepAlive: false, wantKeepAlive: true, liveTasks: new Map(), inCloseGrace: true }), 'reuse');
});
check('常驻开时起的进程、没有活后台任务、收到常驻关的消息 → close(改动前就是关旧开新)', () => {
  assert.equal(finalMode({ slotKeepAlive: true, wantKeepAlive: false, liveTasks: new Map() }), 'close');
});
check('reuseModeWithoutDeferral:其余组合原样返回', () => {
  const same = { slotCompatKey: key, reuseKey: key, slotKeepAlive: false, wantKeepAlive: false };
  assert.equal(reuseModeWithoutDeferral('reuse', { ...same, inCloseGrace: false }), 'reuse');
  assert.equal(reuseModeWithoutDeferral('close', { ...same, inCloseGrace: false }), 'close');
  assert.equal(reuseModeWithoutDeferral('defer', { ...same, slotKeepAlive: true }), 'defer');
  assert.equal(reuseModeWithoutDeferral('close', { ...same, slotKeepAlive: true, inCloseGrace: true }), 'close');
});

// ── ③ 收尾宽限 ────────────────────────────────────────────────────────────────
check('BG_TASK_CLOSE_GRACE_MS = 30 秒', () => {
  assert.equal(BG_TASK_CLOSE_GRACE_MS, 30_000);
});
check('inBgTaskCloseGrace:idleTimer 与 bgGraceTimer 是同一个句柄才算在宽限里', () => {
  const h1 = setTimeout(() => {}, 60_000);
  const h2 = setTimeout(() => {}, 60_000);
  try {
    assert.equal(inBgTaskCloseGrace(null), false);
    assert.equal(inBgTaskCloseGrace(undefined), false);
    assert.equal(inBgTaskCloseGrace({ idleTimer: null, bgGraceTimer: null }), false);
    assert.equal(inBgTaskCloseGrace({ idleTimer: h1, bgGraceTimer: h1 }), true);
    assert.equal(inBgTaskCloseGrace({ idleTimer: h2, bgGraceTimer: h1 }), false, 'idleTimer 已换成到期检查 / 空闲回收');
    assert.equal(inBgTaskCloseGrace({ idleTimer: null, bgGraceTimer: h1 }), false, '复用 / 复活已清掉 idleTimer');
    assert.equal(inBgTaskCloseGrace({ idleTimer: h1 }), false, '没有 bgGraceTimer 字段');
  } finally {
    clearTimeout(h1);
    clearTimeout(h2);
  }
});

// ── ④ 源码接线(去掉整行注释后匹配)────────────────────────────────────────────
const raw = readFileSync(join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
const src = raw.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
const between = (from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点:${from}`);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b > a, `起点之后找不到终点:${to}`);
  return src.slice(a, b);
};
const countIn = (s, sub) => s.split(sub).length - 1;

check('finalize:常驻开,或常驻关但手上有新鲜活后台任务 → 转空闲;其余条件不变', () => {
  const fin = between('const finalize = (opts) => {', 'slot.finalizeSuggestionWait = () => {');
  assert.ok(fin.includes('const holdForBgTasks = !slot.keepAlive && hasFreshLiveTask(slot.liveTasks, Date.now());'));
  // r223(接口 3.7 ③):常驻关、本进程账本里还有没有终态的排队消息时同样转空闲(holdForQueued),其余条件不变。
  assert.ok(fin.includes('const holdForQueued = !slot.keepAlive && pendingHandoffs({ procId }).length > 0;'));
  assert.ok(fin.includes('if ((slot.keepAlive || holdForBgTasks || holdForQueued) && slot.sessionId && !slot.closing && !slot.pumpEnded) {'));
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
check('closeIdleWithoutBgTasks 只在两个定时器到点时调(收尾宽限、过新鲜窗的到期检查),消息泵不再直接调', () => {
  assert.equal(countIn(src, 'closeIdleWithoutBgTasks()'), 2);
  const expiry = between('const armBgTaskExpiryCheck = () => {', 'const armBgTaskCloseGrace = () => {');
  const grace = between('const armBgTaskCloseGrace = () => {', 'const finalize = (opts) => {');
  assert.equal(countIn(expiry, 'closeIdleWithoutBgTasks()'), 1);
  assert.equal(countIn(grace, 'closeIdleWithoutBgTasks()'), 1);
});
check('armBgTaskExpiryCheck:按最晚到期时刻武装,到点没关成且仍是常驻关空闲就再等', () => {
  const fn = between('const armBgTaskExpiryCheck = () => {', 'const armBgTaskCloseGrace = () => {');
  assert.ok(fn.includes('msUntilNoFreshLiveTask(slot.liveTasks, Date.now())'));
  assert.ok(fn.includes('if (!closeIdleWithoutBgTasks() && slot.idle && !slot.keepAlive && !slot.closing && !slot.pumpEnded) armBgTaskExpiryCheck();'));
});
check('armBgTaskCloseGrace:不立即关输入;挂 BG_TASK_CLOSE_GRACE_MS 的宽限(同一句柄记进 idleTimer 与 bgGraceTimer),已挂着的不重新计时', () => {
  const fn = between('const armBgTaskCloseGrace = () => {', 'const finalize = (opts) => {');
  assert.ok(fn.includes('if (!slot.idle || slot.keepAlive || slot.closing || slot.pumpEnded) return;'), '常驻开、不空闲、已在关闭中的不碰');
  assert.ok(fn.includes('if (hasFreshLiveTask(slot.liveTasks, Date.now()) || inBgTaskCloseGrace(slot)) return;'), '还有新鲜活后台任务 / 已在宽限里 → 不动');
  assert.ok(!fn.includes('input.close()'), '挂宽限时不关输入');
  assert.ok(!fn.includes('slot.closing = true'), '挂宽限时不置关闭中');
  assert.ok(fn.includes('}, BG_TASK_CLOSE_GRACE_MS);'));
  assert.ok(/slot\.idleTimer = graceTimer;\s*\n\s*slot\.bgGraceTimer = graceTimer;/.test(fn), '同一句柄记进两处');
  assert.ok(/slot\.idleTimer = null;\s*\n\s*slot\.bgGraceTimer = null;\s*\n\s*if \(!closeIdleWithoutBgTasks\(\) && slot\.idle && !slot\.keepAlive && !slot\.closing && !slot\.pumpEnded\) armBgTaskExpiryCheck\(\);/.test(fn),
    '到点:先清句柄,再按条件关;到点又有新鲜活后台任务就改等过新鲜窗');
});
check('消息泵:后台任务簿记消息转发之后挂收尾宽限(旧的立即关已去掉)', () => {
  const iDeliver = src.indexOf('deliverLine(slot, line);');
  const iCheck = src.indexOf("if (m.type === 'system' && (m.task_id || m.subtype === 'background_tasks_changed')) armBgTaskCloseGrace();");
  assert.ok(iDeliver > 0 && iCheck > iDeliver, '在转发之后');
  assert.ok(src.slice(iDeliver, iCheck).split('\n').length <= 3, '紧跟在转发之后');
  assert.ok(!src.includes("if (m.type === 'system' && (m.task_id || m.subtype === 'background_tasks_changed')) closeIdleWithoutBgTasks();"));
});
check('复活守卫清掉 idleTimer(宽限随之结束,通知回合收尾时 finalize 决定去留)', () => {
  const rev = between('if (slot.idle && mainAgentTurnActivity) {', "if (m.type === 'result') {");
  assert.ok(rev.includes('slot.idle = false;'));
  assert.ok(rev.includes('if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }'));
});
check('复用:判定经 reuseModeWithoutDeferral(读同步之前的常驻开关与收尾宽限),在 close 分支、configDeferred 之前;选中后清掉 idleTimer', () => {
  // r216:两处推入改调 userTurnMessage(消息对象带上页面给的编号),截取终点随之换成新的推入语句。
  const blk = between('const tryReuseIdleSlot = async () => {', 's.input.push(userTurnMessage(turnContent, messageUuid));');
  const iMode = blk.indexOf('const reuseMode = reuseModeWithoutDeferral(');
  const iDecide = blk.indexOf('decideIdleSlotReuse({ slotCompatKey: s.compatKey, reuseKey, wantKeepAlive, liveTasks: s.liveTasks }),', iMode);
  const iArgs = blk.indexOf('{ slotCompatKey: s.compatKey, reuseKey, slotKeepAlive: s.keepAlive, wantKeepAlive, inCloseGrace: inBgTaskCloseGrace(s) });', iDecide);
  const iClose = blk.indexOf("if (reuseMode === 'close') {");
  const iDeferred = blk.indexOf("let configDeferred = reuseMode === 'defer';"); // r237:强度热切不成时也会置真,改成 let
  const iClear = blk.indexOf('if (s.idleTimer) { clearTimeout(s.idleTimer); s.idleTimer = null; }');
  const iSync = blk.indexOf('s.keepAlive = wantKeepAlive;');
  assert.ok(iMode > 0 && iDecide > iMode && iArgs > iDecide, '两步判定接在一起');
  assert.ok(iClose > iArgs && iDeferred > iClose && iClear > iDeferred, '判定在 close 分支与 configDeferred 之前,选中后清 idleTimer');
  assert.ok(iSync > iClear, '常驻开关在判定之后才同步(判定读上一回合的值)');
});
check('槽初始化带 bgGraceTimer', () => {
  assert.ok(/idleTimer: null,\s*\n\s*bgGraceTimer: null,/.test(src));
});

rmSync(home, { recursive: true, force: true });
if (failures.length) {
  console.error(failures.join('\n'));
  console.error(`✗ r214 bg-only-stopbtn 单测:${failures.length} 条失败 / ${passed} 条通过`);
  process.exit(1);
}
console.log(`✓ r214 bg-only-stopbtn 单测全部通过(${passed} 条)`);
process.exit(0);
