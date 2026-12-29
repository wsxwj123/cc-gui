#!/usr/bin/env node
// r352 M10 & M12 白盒单元测试：覆盖 sessionDelete.js 单源永久删除（失败零副作用、并发复用在飞 Promise、
// 10s 幂等集、占格窗格回退防父会话双开）与 worktreePrefs.js 4 项真实偏好和 WORKTREE_NAME_RE 同源前缀校验。
// Run: node tests/unit/check-r352-session-delete.mjs
import assert from 'node:assert/strict';

const memStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
  setItem: (k, v) => { memStorage.set(k, String(v)); },
  removeItem: (k) => { memStorage.delete(k); },
  clear: () => memStorage.clear(),
};
const dispatchedEvents = [];
globalThis.window = {
  dispatchEvent: (ev) => { dispatchedEvents.push(ev?.type || ''); return true; },
  addEventListener: () => {},
  removeEventListener: () => {},
};
globalThis.CustomEvent = class CustomEvent {
  constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
};
globalThis.Event = class Event {
  constructor(type) { this.type = type; }
};

const wtPrefs = await import('../../client/src/utils/worktreePrefs.js');
const { isValidWorktreeName } = await import('../../server/services/worktree-ops.js');
const {
  deleteSessionPermanently,
  registerPendingUndoCanceller,
  isRecentlyDeleted,
  _resetSessionDeleteStateForTest,
} = await import('../../client/src/utils/sessionDelete.js');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

function makeFakeStore(initial = {}) {
  const calls = [];
  let state = {
    paneCount: 2,
    paneSessions: [null, null],
    sessionsByProject: {},
    sessions: [],
    sideBranchesById: {},
    activeAgents: {},
    viewingAgentByTab: {},
    ...initial,
    markSessionDeleting: (sid) => calls.push(['markDeleting', sid]),
    unmarkSessionDeleting: (sid) => calls.push(['unmarkDeleting', sid]),
    clearSessionStopped: (sid) => calls.push(['clearStopped', sid]),
    clearQueue: (sid) => calls.push(['clearQueue', sid]),
    clearRoundAbnormal: (sid) => calls.push(['clearRoundAbnormal', sid]),
    removePinnedSessionMeta: (sids) => calls.push(['removePinned', sids]),
    syncProjectArchivedCount: (ph) => calls.push(['syncArchived', ph]),
    adjustProjectArchivedCount: (ph, d) => calls.push(['adjustArchived', ph, d]),
    setPaneSession: (idx, sess) => {
      calls.push(['setPaneSession', idx, sess?.sessionId || null]);
      state.paneSessions = state.paneSessions.slice();
      state.paneSessions[idx] = sess;
    },
    setPaneMessages: (idx, msgs) => calls.push(['setPaneMessages', idx, msgs.length]),
    setViewingAgent: (idx, aid) => {
      calls.push(['setViewingAgent', idx, aid]);
      state.viewingAgentByTab = { ...state.viewingAgentByTab, [idx]: aid };
    },
    fetchMessages: (sid, ph, opts) => calls.push(['fetchMessages', sid, ph, opts?.tab]),
  };
  return {
    getState: () => state,
    setState: (updater) => {
      const patch = typeof updater === 'function' ? updater(state) : updater;
      if (patch && patch !== state) state = { ...state, ...patch };
    },
    calls,
  };
}

console.log('1. worktreePrefs.js 4 项真实偏好与同源前缀校验');

await check('前缀校验与后端 isValidWorktreeName 100% 同源对齐', () => {
  for (const bad of [
    '-bad', '.dot', 'a..b', 'tail.', 'x.lock', 'X.LOCK',
    'feat/sub', 'a\\b', 'has space', 'CON', 'con.txt', 'NUL', 'COM1.foo', 'LPT9',
    'a'.repeat(33),
  ]) {
    const res = wtPrefs.validateWorktreePrefix(bad);
    assert.equal(res.ok, false, `非法前缀应被拦截: ${bad}`);
  }

  for (const good of ['', 'feat', 'fix-', 'r352_ui', 'v2.1']) {
    const res = wtPrefs.validateWorktreePrefix(good);
    assert.equal(res.ok, true, `合法前缀应通过: ${good}`);
  }

  const fixedNow = new Date(2026, 3, 1, 12, 30, 45);
  const n1 = wtPrefs.buildAutoWorktreeName('feat', fixedNow, 'a1b2');
  assert.equal(n1, 'feat-20260401-123045-a1b2');
  assert.equal(isValidWorktreeName(n1), true, '拼接名须通过后端 isValidWorktreeName');

  const n2 = wtPrefs.buildAutoWorktreeName('fix-', fixedNow, 'c3d4');
  assert.equal(n2, 'fix-20260401-123045-c3d4', '末尾已有连字符不重复拼接');
  assert.equal(isValidWorktreeName(n2), true);

  const nMax = wtPrefs.buildAutoWorktreeName('a'.repeat(32), fixedNow, 'ffff');
  assert.ok(nMax.length <= 64 && isValidWorktreeName(nMax), '最长前缀拼接后总长 <= 64');
});

await check('4 项偏好读写与事件广播', () => {
  dispatchedEvents.length = 0;
  wtPrefs.setWorktreeDefaultMode('worktree');
  assert.equal(wtPrefs.getWorktreeDefaultMode(), 'worktree');
  wtPrefs.setWorktreeNamePrefix('feat');
  assert.equal(wtPrefs.getWorktreeNamePrefix(), 'feat');
  wtPrefs.setWorktreeAutoArchive(true);
  assert.equal(wtPrefs.getWorktreeAutoArchive(), true);
  wtPrefs.setShowWorktreeProjects(true);
  assert.equal(wtPrefs.getShowWorktreeProjects(), true);
  assert.ok(dispatchedEvents.includes(wtPrefs.WT_VISIBILITY_EVENT));
  assert.ok(dispatchedEvents.includes(wtPrefs.WT_PREFS_EVENT));
});

console.log('2. sessionDelete.js 失败零副作用、并发复用在飞 Promise、10s 幂等与防父会话双开');

await check('DELETE 失败时零副作用：不假删、不写幂等集、不关窗格、不前置停进程', async () => {
  _resetSessionDeleteStateForTest();
  const store = makeFakeStore({
    paneSessions: [{ sessionId: 'branch-1', projectHash: 'ph1' }, null],
    sessionsByProject: { ph1: [{ sessionId: 'parent-1', projectHash: 'ph1' }, { sessionId: 'branch-1', projectHash: 'ph1' }] },
    sideBranchesById: { 'branch-1': { sessionId: 'branch-1', parentSessionId: 'parent-1', projectHash: 'ph1' } },
  });
  const requests = [];
  const res = await deleteSessionPermanently(
    { sessionId: 'branch-1', projectHash: 'ph1' },
    {
      storeApi: store,
      fetchFn: async (url, init) => {
        requests.push([init?.method, url]);
        return { ok: false, status: 500, json: async () => ({ error: '磁盘异常' }) };
      },
    },
  );
  assert.equal(res.ok, false);
  assert.equal(requests.length, 1, '绝不前置发 /stop 停进程，仅发 1 次 DELETE');
  assert.equal(requests[0][0], 'DELETE');
  assert.equal(isRecentlyDeleted('branch-1'), false, '失败不得写入 10s 幂等集');
  assert.ok(store.getState().sideBranchesById['branch-1'], '失败不得假删支线');
  assert.equal(store.getState().paneSessions[0]?.sessionId, 'branch-1', '失败不得关闭窗格');
});

await check('200 成功后全量清理、取消侧栏撤销条、父会话已在另一分屏打开时清至安全空态防双开', async () => {
  _resetSessionDeleteStateForTest();
  let undoCancelled = false;
  registerPendingUndoCanceller('branch-2', () => { undoCancelled = true; });

  const parentSess = { sessionId: 'parent-2', projectHash: 'ph2' };
  const branchSess = { sessionId: 'branch-2', projectHash: 'ph2' };
  const store = makeFakeStore({
    paneCount: 2,
    // 窗格 0 已打开父会话，窗格 1 打开待删支线 → 删除支线后窗格 1 必须清至 null 绝不能双开 parent-2！
    paneSessions: [parentSess, branchSess],
    sessionsByProject: { ph2: [parentSess, branchSess] },
    sideBranchesById: { 'branch-2': { sessionId: 'branch-2', parentSessionId: 'parent-2', projectHash: 'ph2' } },
    viewingAgentByTab: { 1: 'agent-x' },
  });

  const res = await deleteSessionPermanently(
    { sessionId: 'branch-2', projectHash: 'ph2' },
    {
      storeApi: store,
      fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    },
  );
  assert.equal(res.ok, true);
  assert.equal(undoCancelled, true, '应自动取消侧栏撤销倒计时');
  assert.equal(store.getState().sideBranchesById['branch-2'], undefined);
  assert.equal(store.getState().paneSessions[0]?.sessionId, 'parent-2');
  assert.equal(store.getState().paneSessions[1], null, '父会话已在窗格 0 打开，窗格 1 必须清至安全空态防双开');
  assert.equal(store.getState().viewingAgentByTab[1], null, 'viewingAgent 必须置空');
  assert.equal(isRecentlyDeleted('branch-2'), true);

  // 10s 内重复调用命中幂等集，不发第二次 DELETE
  let secondFetchCalled = false;
  const res2 = await deleteSessionPermanently(
    { sessionId: 'branch-2', projectHash: 'ph2' },
    {
      storeApi: store,
      fetchFn: async () => { secondFetchCalled = true; return { ok: true, status: 200 }; },
    },
  );
  assert.equal(res2.ok, true);
  assert.equal(res2.idempotent, true);
  assert.equal(secondFetchCalled, false);
});

await check('单屏占格删支线且父会话未在别处打开时自动安全回退父会话', async () => {
  _resetSessionDeleteStateForTest();
  const parentSess = { sessionId: 'parent-3', projectHash: 'ph3' };
  const branchSess = { sessionId: 'branch-3', projectHash: 'ph3' };
  const store = makeFakeStore({
    paneCount: 1,
    paneSessions: [branchSess],
    sessionsByProject: { ph3: [parentSess, branchSess] },
    sideBranchesById: { 'branch-3': { sessionId: 'branch-3', parentSessionId: 'parent-3', projectHash: 'ph3' } },
  });
  const res = await deleteSessionPermanently(
    { sessionId: 'branch-3', projectHash: 'ph3' },
    {
      storeApi: store,
      fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    },
  );
  assert.equal(res.ok, true);
  assert.equal(store.getState().paneSessions[0]?.sessionId, 'parent-3', '单屏删支线应回退父会话');
});

await check('并发删除同一 sessionId 复用在飞 Promise（失败也同步传播，不吞错）', async () => {
  _resetSessionDeleteStateForTest();
  const store = makeFakeStore();
  let fetchCount = 0;
  let releaseFetch;
  const blocker = new Promise((r) => { releaseFetch = r; });

  const opts = {
    storeApi: store,
    fetchFn: async () => {
      fetchCount += 1;
      await blocker;
      return { ok: false, status: 403, json: async () => ({ error: '拒绝访问' }) };
    },
  };
  const p1 = deleteSessionPermanently({ sessionId: 'race-1', projectHash: 'ph' }, opts);
  const p2 = deleteSessionPermanently({ sessionId: 'race-1', projectHash: 'ph' }, opts);
  releaseFetch();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(fetchCount, 1, '并发请求必须复用唯一在飞 DELETE');
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.equal(r1.error, '拒绝访问');
  assert.equal(r2.error, '拒绝访问');
});

console.log(`\ncheck-r352-session-delete: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
