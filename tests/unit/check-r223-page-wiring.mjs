// r223 第二批(INTERFACE 3.13 第 24–26 条;代码质量审查第 5、8 条)页面接线的白盒检查:读 App.jsx 与 backgroundDrain.js 的源码,
// 核对交付器、⚡、人工复核与轮询排空的调用形态。行为本身由 check-r223-store-delivery 与 check-r223-native-queue-pure 测。
// node tests/unit/check-r223-page-wiring.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');
const app = read('App.jsx');
const drain = read('utils/backgroundDrain.js');
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
// 一个 useCallback 的源码:从定义处到它的依赖数组那一行为止。
const callbackBody = (name) => {
  const start = app.indexOf(`const ${name} = useCallback(`);
  assert.ok(start >= 0, `App.jsx 里找不到 ${name}`);
  const end = app.indexOf('\n  }, [', start);
  assert.ok(end > start, `${name} 没有依赖数组`);
  return app.slice(start, app.indexOf('\n', end + 1));
};

// 第 24 条:窗格交付器与后台排空把进程号交给交付器(交付器按进程记「旧版命令行不交付」)。
ok(/deliverQueued\(sid, \{[\s\S]*\n\s+pid: \(\) => \(streamingRef\.current && activeProcRef\.current\) \|\| backgroundPidRef\.current \|\| null,/.test(callbackBody('runDeliverer')),
  '第 24 条:窗格交付器传当前进程号(与判在跑回合同源)');
ok(drain.includes('deliver(key, { turnActive: true, pid, rollbackBusy: () => isRollbackBusy(key) })'), '第 24 条:后台排空受理后交付时传刚受理的进程号');

// 第 25 条:⚡ / Cmd+Enter 并入本地待发条目时带上会话的工作区路径(再核要用);再核没有结论时给逐字提示。
{
  const body = callbackBody('steerQueueItem');
  ok(body.includes('st.steerNowQueued(queueKey, queueId, { cwd })'), '第 25 条:并入本地待发条目时传 cwd');
  ok(body.includes("r.outcome === 'recheck-wait') showQueueNotice(queueKey, QUEUE_NOTICE.reconcilePending)"), '第 25 条:再核没有结论 → 提示');
}

// 第 26 条:人工复核条目的「刷新核对」比对它交付过的全部编号。
ok(callbackBody('refreshQueueEvidence').includes('reviewEvidenceUuids(item).some((id) => keys.has(id))'), '第 26 条:刷新核对用交付过的全部编号');

// 代码质量审查第 5 条:轮询排空按 firstDrainableIndex 取队首,队首是已交付条目(或别的不可排空条目)时不空起排空。
{
  const at = app.indexOf('const sawPidFinish = !!lastSeenPidRef.current;');
  ok(at > 0, '轮询排空块还在');
  const around = app.slice(Math.max(0, at - 600), at + 400);
  ok(!around.includes('messageQueue[drainKey] || [])[0]'), '质量审查第 5 条:不再取 list[0] 当队首');
  ok(around.includes('const head = drainList[firstDrainableIndex(drainList)];')
    && around.includes('if (sameSession && head && (!head.hidden || sawPidFinish) && !drainScheduled)'), '质量审查第 5 条:有可排空条目才起排空');
}

console.log(`check-r223-page-wiring: ${checks} checks passed`);
