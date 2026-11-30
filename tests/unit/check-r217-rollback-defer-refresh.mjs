#!/usr/bin/env node
// 单测:r217「编辑后重发」回退途中切走 —— 改后的文字留给原会话、不重发(r146c C1 / C2 的白盒锁)。
//   ① 行为:窗格对会话文件变动的刷新监听(SessionDetail 里 cgui:sessions-changed 那个 effect)在本窗格对这个会话的
//      回退进行中(「回退进行中」标记)时不刷新,标记清掉后补一次。原来照刷:提交前后各来一次文件变动通知,插进来的
//      刷新与回退第 5 步的拉历史同一条请求线、后发的作废先发的 —— 回退那次拉取要么被作废(回退在历史拉回来之前就
//      往下走、重发),要么作废了插进来的那次(慢的是被作废的那条,回退照常重发),「拉历史期间切走就不重发、内容
//      留给本会话」的复查因此对不上真正在等的那次拉取。effect 体从 App.jsx 原样切出来执行,定时器与窗口用替身。
//   ② 结构:编辑后重发按发送时以 resendText 对象交给 handleRollback;留给本会话的内容取 resendText.prompt(改后的
//      文字);第 5 步拉历史之后先复查窗格、切走就 leaveForOwner 并返回,复查在重发之前;等停止落地期间切走由
//      resendReplacing 放弃并调登记的 leaveForOwner(界面上造不出的时序用源码锚,理由同 check-r146b-sibling-guards)。
// Run: node tests/unit/check-r217-rollback-defer-refresh.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const A = readFileSync(root + 'client/src/App.jsx', 'utf8');
const { rollbackBusyFor } = await import(root + 'client/src/utils/historyOps.js');
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${String(e && e.message || e).split('\n')[0]}`); }
};

// ── ① 切出刷新监听 effect 的函数体 ──
const MARK = '// r217:本窗格对这个会话的回退正在进行';
const DEPS = '\n  }, [selectedSession?.sessionId, selectedSession?.projectHash]);';
let effectBody = null;
{
  const m = A.indexOf(MARK);
  if (m > 0) {
    const head = 'useEffect(() => {\n';
    const s = A.lastIndexOf(head, m);
    const e = A.indexOf(DEPS, m);
    if (s > 0 && e > m) effectBody = A.slice(s + head.length, e);
  }
}
const PARAMS = ['selectedSession', 'rollbackBusyFor', 'rollbackBusyRef', 'streamingRef', 'fetchMessagesForTab', 'setChatMessages',
  'getLocalMessages', 'makePersistedIndex', 'isLocalOnlyEntry', 'keepLivePeer', 'window', 'setTimeout', 'clearTimeout'];
/** 按 App.jsx 原样装上监听;返回替身环境(派发事件、跑到期定时器、改标记、卸载)。 */
function mount({ sid = 'S1', busy = null } = {}) {
  const listeners = {};
  const win = {
    addEventListener: (t, f) => { (listeners[t] ||= new Set()).add(f); },
    removeEventListener: (t, f) => { listeners[t]?.delete(f); },
  };
  const timers = new Map();
  let nextId = 0;
  const fetches = [];
  const ref = { current: busy };
  const effect = new Function(...PARAMS, effectBody);
  const cleanup = effect({ sessionId: sid, projectHash: 'P1' }, rollbackBusyFor, ref, { current: false },
    (s, ph, o) => { fetches.push({ s, ph, o }); return Promise.resolve(true); }, () => {}, () => [], () => new Set(), () => false, () => false,
    win, (fn) => { nextId += 1; timers.set(nextId, fn); return nextId; }, (id) => { timers.delete(id); });
  return {
    fetches, ref, timers,
    change: (path) => { for (const f of [...(listeners['cgui:sessions-changed'] || [])]) f({ detail: { path } }); },
    runTimers: () => { const due = [...timers.values()]; timers.clear(); for (const f of due) f(); },
    unmount: () => cleanup?.(),
    listening: () => (listeners['cgui:sessions-changed']?.size || 0),
  };
}

console.log('r217 编辑后重发回退途中切走:刷新监听让路 + 留给原会话');
await check('刷新监听 effect 能从 App.jsx 切出(带 r217 让路说明)', () => {
  assert.ok(effectBody, `找不到「${MARK}」所在的 cgui:sessions-changed 监听 effect`);
  assert.match(effectBody, /cgui:sessions-changed/);
});
await check('没有回退在进行:本会话文件变动 → 立刻刷新一次', () => {
  const t = mount();
  t.change('/projects/x/S1.jsonl');
  assert.equal(t.fetches.length, 1);
  assert.equal(t.fetches[0].s, 'S1');
  assert.equal(t.timers.size, 0);
});
await check('本窗格对本会话的回退在进行:不刷新;期间多次通知并成一次;标记清掉后补刷一次', () => {
  const t = mount({ busy: { key: 'S1' } });
  t.change('/projects/x/S1.jsonl');
  t.change('/projects/x/S1.jsonl');
  assert.equal(t.fetches.length, 0, '回退进行中不应发起刷新(会与回退第 5 步的拉历史互相作废)');
  assert.equal(t.timers.size, 1, '期间的多次通知应并成一次补刷');
  t.runTimers();
  assert.equal(t.fetches.length, 0, '标记还在时复查不应刷新');
  assert.equal(t.timers.size, 1, '标记还在时应继续等');
  t.ref.current = null;
  t.runTimers();
  assert.equal(t.fetches.length, 1, '标记清掉后应补刷一次');
  assert.equal(t.timers.size, 0);
});
await check('回退在进行的是别的会话(标记键不同):本会话照常立刻刷新', () => {
  const t = mount({ busy: { key: 'S2' } });
  t.change('/projects/x/S1.jsonl');
  assert.equal(t.fetches.length, 1);
});
await check('别的会话的文件变动:不刷新也不排补刷', () => {
  const t = mount({ busy: { key: 'S1' } });
  t.change('/projects/x/S9.jsonl');
  assert.equal(t.fetches.length, 0);
  assert.equal(t.timers.size, 0);
});
await check('等补刷期间切会话 / 卸载:撤掉补刷,之后不再替旧会话刷新', () => {
  const t = mount({ busy: { key: 'S1' } });
  t.change('/projects/x/S1.jsonl');
  assert.equal(t.timers.size, 1);
  t.unmount();
  assert.equal(t.timers.size, 0, '清理应撤掉补刷定时器');
  assert.equal(t.listening(), 0);
  t.ref.current = null;
  t.runTimers();
  assert.equal(t.fetches.length, 0);
});

// ── ② 编辑后重发:改后的文字留给原会话、不重发 ──
const RB_HEAD = 'const handleRollback = useCallback(async (msg, { mode, resendText = null, softFiles = false } = {}) => {';
const RB = A.slice(A.indexOf(RB_HEAD), A.indexOf('useEffect(() => { handleRollbackRef.current = handleRollback; }'));
await check('编辑后重发按发送时以 resendText 对象(改后的文字 + 选项)交给 handleRollback', () => {
  assert.match(A, /handleRollbackRef\.current\(pending\.msg, \{ mode: 'both', resendText: \{ prompt, options: opts \} \}\);\n\s*return;/);
});
await check('留给原会话的内容取改后的文字(pendingResend 对 resendText 对象)', () => {
  assert.ok(RB.length > 1000, '找不到 handleRollback');
  const s = RB.indexOf('const pendingResend = () => {');
  const e = RB.indexOf('\n    };\n', s);
  assert.ok(s > 0 && e > s, '找不到 pendingResend');
  const run = new Function('resendText', 'msg', 'resendPayloadForMessage', `${RB.slice(s, e + 7)}\nreturn pendingResend();`);
  const orig = () => ({ prompt: '改前原文', meta: null });
  assert.deepEqual(run({ prompt: '改后的文字', options: { meta: { m: 1 } } }, {}, orig), { prompt: '改后的文字', meta: { m: 1 } });
  assert.match(RB, /const placeBackForOwner = \(\) => \{\s*const \{ prompt: left \} = pendingResend\(\);/);
  assert.match(RB, /localStorage\.setItem\(dk, merged\.next\);/);
  assert.match(RB, /const leaveForOwner = [\s\S]*?const where = placeBackForOwner\(\);\s*leaveSessionNotice\(rbKey, \[/);
});
await check('第 5 步拉历史之后先复查窗格:切走就留给原会话并返回,复查与放弃善后都在重发之前', () => {
  const i5 = RB.indexOf('if (!sessionWasReset && sel?.sessionId && projectHash) {\n      try { await fetchMessagesForTab(sel.sessionId, projectHash, { silent: true }); } catch {}');
  assert.ok(i5 > 0, '找不到第 5 步拉历史');
  const iLeave = RB.indexOf('if (!stillHere()) { leaveForOwner({ notes: diskNotes, trimOk: !trimFailed, wiped: sessionWasReset }); return; }', i5);
  const iAbandon = RB.indexOf('resendAbandonRef.current = () => leaveForOwner(', i5);
  const iResend = RB.indexOf('resendReplacing(', i5);
  assert.ok(iLeave > i5, '拉历史之后应先复查窗格');
  assert.ok(iAbandon > iLeave && iResend > iAbandon, '复查与放弃善后的登记都应在重发之前');
});
await check('等停止落地期间切走:resendReplacing 放弃重发并调登记的善后,不发出', () => {
  const s = A.indexOf('const resendReplacing = useCallback(');
  const body = A.slice(s, A.indexOf('}, [getLocalSession, paneStillOn]);', s));
  const iAbandon = body.indexOf('if (!paneStillOn(ownerKey)) { releaseBusy(); onAbandon?.(); return; }');
  const iSend = body.indexOf('handleSendRef.current?.(text, { ...opts, forceSend: true });');
  assert.ok(s > 0 && iAbandon > 0 && iSend > iAbandon);
});

if (failed) { console.log(`\n${failed} 项失败`); process.exit(1); }
console.log('\n全部通过');
