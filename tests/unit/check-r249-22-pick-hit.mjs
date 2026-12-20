#!/usr/bin/env node
// r249-22 单测:侧栏全局搜索命中一条会话,所属工作区不在页面已加载的 projects 快照里时
// (例如页面打开之后才由终端或其他客户端新建的工作区),点击命中行原先什么也不发生、只清空搜索词。
// 期望:找不到时向服务端重取一次工作区列表再按 hash 重找;找到就用重取到的 project(含 path)走原打开链路;
// 仍找不到才只清空搜索词;已加载的情况保持同步打开、不额外请求。
// 重取在飞期间用户又点了别的命中或清空了搜索(Esc/点 X):重取回来不得覆盖后来的选择/撤销取消。
// 重取失败(网络断/服务端 500)时侧栏已加载的工作区列表不得被清空。
// 做法:从 UnifiedSidebar.jsx 取出 handlePickHit 函数字面量,用最小桩依赖(projects 快照、useStore.getState、
// fetchProjects、setSearchQuery、pickSeqRef)直接执行,对调用结果做行为断言;另加真实 store 验证 fetchProjects
// 失败分支;再补一条源码锚(分屏写聚焦窗格)。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const sb = readFileSync(join(ROOT, 'client/src/components/UnifiedSidebar.jsx'), 'utf8');

function extractPickHit() {
  const at = sb.indexOf('const handlePickHit = ');
  assert.ok(at >= 0, '找不到 handlePickHit');
  const half = sb.indexOf('\n  };', at);
  assert.ok(half > 0, 'handlePickHit 结束锚缺失(保持两层缩进)');
  const semi = sb.indexOf(';', half);
  return sb.slice(at + 'const handlePickHit = '.length, semi); // 去掉声明的结尾分号,得到函数字面量
}

function makeHarness({ initialProjects, freshProjects, splitMode = false, activeTabIndex = 0, fetchFails = false, sessions = [], deferred = false }) {
  const calls = [];
  const state = {
    splitMode,
    activeTabIndex,
    projects: initialProjects, // 重取完成后 store 里换成新列表
    searchQuery: '需要搜索的词',
    sessions,
    sessionsByProject: {},
    paneSessions: [],
    setSelectedProject: (p) => calls.push(['setSelectedProject', p]),
    setSelectedSession: (s) => calls.push(['setSelectedSession', s]),
    setActiveTabSession: (s) => calls.push(['setActiveTabSession', s]),
    fetchMessages: (...a) => calls.push(['fetchMessages', ...a]),
    fetchSessions: (h) => { calls.push(['fetchSessions', h]); return Promise.resolve(); },
    fetchSessionsForPanel: (h) => calls.push(['fetchSessionsForPanel', h]),
    ensureProjectExpanded: (h) => calls.push(['ensureProjectExpanded', h]),
  };
  const useStore = { getState: () => state };
  let fetchCount = 0;
  const releases = [];
  const fetchProjects = () => {
    fetchCount += 1;
    calls.push(['fetchProjects']);
    if (deferred) {
      return new Promise((resolve) => {
        releases.push(() => {
          if (fetchFails) { state.projects = []; resolve(); return; } // 与真实 store 失败分支一致:列表落空、不抛
          state.projects = freshProjects;
          resolve();
        });
      });
    }
    return (async () => {
      await Promise.resolve();
      if (fetchFails) { state.projects = []; return; }
      state.projects = freshProjects;
    })();
  };
  const setSearchQuery = (q) => { state.searchQuery = q; };
  state.setSearchQuery = setSearchQuery;
  const pickSeqRef = { current: 0 };
  const fn = new Function('projects', 'useStore', 'fetchProjects', 'setSearchQuery', 'pickSeqRef', `return (${extractPickHit()});`)(
    initialProjects, useStore, fetchProjects, setSearchQuery, pickSeqRef,
  );
  return {
    fn, calls, state,
    get fetchCount() { return fetchCount; },
    get query() { return state.searchQuery; },
    pickSeqRef,
    releaseFetch(i = 0) { assert.ok(releases[i], '没有第 ' + (i + 1) + ' 个在飞的重取请求'); releases[i](); },
  };
}

const flush = async (fn, hit) => { await fn(hit); await new Promise((r) => setTimeout(r, 0)); };
const names = (calls) => calls.map((c) => c[0]);
let pass = 0; const fails = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log('  ok  ' + name); }
  catch (e) { fails.push(name + ': ' + e.message); console.log('  FAIL ' + name + '\n       ' + e.message); }
}

const tmp = 'tmp-ext-1';
const hitTmp = { sessionId: 'sess-ext', projectHash: tmp, role: 'user', timestamp: null, snippet: '命中' };
const projA = { hash: 'hA', path: '/work/a', sessionCount: 3, lastActivity: '2026-12-20T00:00:00.000Z' };
const projTmp = { hash: tmp, path: '/work/外部新建', sessionCount: 1, lastActivity: '2026-12-20T00:00:00.000Z' };

await check('P1 已加载的工作区:同步打开、不重取列表', async () => {
  const h = makeHarness({ initialProjects: [projA], freshProjects: [projA] });
  await flush(h.fn, { ...hitTmp, projectHash: 'hA', sessionId: 's-a' });
  assert.equal(h.fetchCount, 0, '已加载时不应重取工作区列表');
  const sel = h.calls.find((c) => c[0] === 'setSelectedProject');
  assert.ok(sel && sel[1].hash === 'hA', '选中该工作区');
  const sess = h.calls.find((c) => c[0] === 'setSelectedSession');
  assert.ok(sess && sess[1].sessionId === 's-a', '选中该会话');
  assert.ok(h.calls.some((c) => c[0] === 'fetchMessages' && c[1] === 's-a' && c[2] === 'hA'), '拉取消息');
  assert.ok(h.calls.some((c) => c[0] === 'setSelectedProject' && c[1].path === '/work/a'), '用完整工作区对象(带 path)');
  assert.equal(h.query, '', '收起搜索');
});

await check('P2 未加载的工作区:先重取一次列表,找到后带 path 打开会话', async () => {
  const h = makeHarness({ initialProjects: [projA], freshProjects: [projA, projTmp] });
  await flush(h.fn, hitTmp);
  assert.equal(h.fetchCount, 1, '应重取一次工作区列表');
  assert.ok(names(h.calls).includes('setSelectedProject'), '选中重取到的工作区');
  const sel = h.calls.find((c) => c[0] === 'setSelectedProject');
  assert.equal(sel[1].hash, tmp);
  assert.equal(sel[1].path, '/work/外部新建', '选中对象带真实路径');
  const sess = h.calls.find((c) => c[0] === 'setSelectedSession');
  assert.ok(sess, '应选中命中会话');
  assert.equal(sess[1].sessionId, 'sess-ext');
  assert.equal(sess[1].projectHash, tmp);
  assert.equal(sess[1].projectPath, '/work/外部新建', '最小会话对象带 projectPath');
  const fm = h.calls.find((c) => c[0] === 'fetchMessages');
  assert.ok(fm && fm[1] === 'sess-ext' && fm[2] === tmp, '拉取命中会话消息');
  assert.ok(h.calls.some((c) => c[0] === 'fetchSessionsForPanel' && c[1] === tmp), '刷新侧栏该工作区会话');
  assert.ok(h.calls.some((c) => c[0] === 'ensureProjectExpanded' && c[1] === tmp), '展开该工作区');
  assert.equal(h.query, '', '收起搜索');
});

await check('P3 重取后仍找不到该工作区:不打开别的,只清空搜索词', async () => {
  const h = makeHarness({ initialProjects: [projA], freshProjects: [projA] });
  await flush(h.fn, hitTmp);
  assert.equal(h.fetchCount, 1, '重取一次');
  assert.ok(!names(h.calls).includes('setSelectedProject'), '不得选中别的或伪造的工作区');
  assert.ok(!names(h.calls).includes('fetchMessages'), '不得拉取消息');
  assert.ok(!names(h.calls).includes('setSelectedSession') && !names(h.calls).includes('setActiveTabSession'), '不得切换会话');
  assert.equal(h.query, '', '仍清空搜索词');
});

await check('P4 分屏:未加载工作区打开到聚焦窗格', async () => {
  const h = makeHarness({ initialProjects: [projA], freshProjects: [projA, projTmp], splitMode: true, activeTabIndex: 2 });
  await flush(h.fn, hitTmp);
  const ats = h.calls.find((c) => c[0] === 'setActiveTabSession');
  assert.ok(ats && ats[1].sessionId === 'sess-ext' && ats[1].projectPath === '/work/外部新建', '分屏写入聚焦窗格会话');
  assert.ok(!names(h.calls).includes('setSelectedSession'), '分屏不写单槽会话');
  const fm = h.calls.find((c) => c[0] === 'fetchMessages');
  assert.ok(fm && fm[3] && fm[3].tab === 2, '消息拉到聚焦窗格');
});

await check('P5 重取失败(列表落空):不抛未处理异常、不打开、只清空搜索词', async () => {
  const h = makeHarness({ initialProjects: [projA], freshProjects: [], fetchFails: true });
  let unhandled = null;
  const onUnhandled = (e) => { unhandled = e; };
  process.once('unhandledRejection', onUnhandled);
  try { await flush(h.fn, hitTmp); } catch { /* 同步抛出也按失败处理 */ }
  await new Promise((r) => setTimeout(r, 20));
  process.removeListener('unhandledRejection', onUnhandled);
  assert.equal(unhandled, null, '不得留下未处理的拒绝');
  assert.ok(!names(h.calls).includes('setSelectedProject'), '失败不打开');
  assert.equal(h.query, '', '清空搜索词');
});

await check('P6 重取在飞期间用户又点了已加载的命中:重取回来不得覆盖后点的选择', async () => {
  const h = makeHarness({ initialProjects: [projA], freshProjects: [projA, projTmp], deferred: true });
  const pending = h.fn(hitTmp); // 点未加载命中 A,重取在飞
  assert.equal(h.fetchCount, 1, 'A 触发重取');
  await flush(h.fn, { ...hitTmp, projectHash: 'hA', sessionId: 's-a' }); // 用户随后点已加载命中 B
  assert.ok(h.calls.some((c) => c[0] === 'setSelectedSession' && c[1].sessionId === 's-a'), 'B 当场打开');
  assert.equal(h.query, '', 'B 收起搜索');
  h.releaseFetch();
  await pending;
  await new Promise((r) => setTimeout(r, 0));
  const opened = h.calls.filter((c) => c[0] === 'setSelectedSession').map((c) => c[1].sessionId);
  assert.deepEqual(opened, ['s-a'], '最终只打开后点的 B,A 的续体不得再切走');
  assert.ok(!h.calls.some((c) => c[0] === 'fetchMessages' && c[1] === 'sess-ext'), '不得为 A 拉消息');
  assert.ok(!h.calls.some((c) => c[0] === 'setSelectedProject' && c[1].hash === tmp), '不得选中 A 的工作区');
  assert.ok(!h.calls.some((c) => c[0] === 'ensureProjectExpanded' && c[1] === tmp), '不得展开 A 的工作区');
  assert.ok(!h.calls.some((c) => c[0] === 'fetchSessionsForPanel' && c[1] === tmp), '不得刷新 A 的工作区列表');
  assert.equal(h.query, '', '搜索词保持清空');
});

await check('P7 重取在飞期间用户清空了搜索(Esc/点 X):重取回来不得再打开', async () => {
  const h = makeHarness({ initialProjects: [projA], freshProjects: [projA, projTmp], deferred: true });
  const pending = h.fn(hitTmp);
  h.state.setSearchQuery(''); // 用户按 Esc 或点 X 清除搜索
  h.releaseFetch();
  await pending;
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(!names(h.calls).includes('setSelectedProject'), '取消后不得打开工作区');
  assert.ok(!names(h.calls).includes('setSelectedSession') && !names(h.calls).includes('setActiveTabSession'), '取消后不得切会话');
  assert.ok(!names(h.calls).includes('fetchMessages'), '取消后不得拉消息');
  assert.equal(h.query, '', '搜索词保持清空');
});

await check('P8 重取在飞期间用户改了搜索词:旧续体不得打开也不得清掉新搜索词', async () => {
  const h = makeHarness({ initialProjects: [projA], freshProjects: [projA, projTmp], deferred: true });
  const pending = h.fn(hitTmp);
  h.state.setSearchQuery('新的搜索词');
  h.releaseFetch();
  await pending;
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(!names(h.calls).includes('setSelectedProject'), '改词后旧命中不得打开');
  assert.ok(!names(h.calls).includes('fetchMessages'), '改词后旧命中不得拉消息');
  assert.equal(h.query, '新的搜索词', '不得清掉用户新输入的搜索词');
});

await check('P9 连点两条未加载命中、各自重取先后返回:先点的续体不得覆盖后点的(序号守卫)', async () => {
  const tmp2 = 'tmp-ext-2';
  const projTmp2 = { hash: tmp2, path: '/work/外部新建2', sessionCount: 1, lastActivity: '2026-12-20T00:00:00.000Z' };
  const hitTmp2 = { sessionId: 'sess-ext-2', projectHash: tmp2, role: 'user', timestamp: null, snippet: '命中2' };
  const h = makeHarness({ initialProjects: [projA], freshProjects: [projA, projTmp, projTmp2], deferred: true });
  const pA = h.fn(hitTmp); // 先点 A(未加载)
  const pC = h.fn(hitTmp2); // 再点 C(未加载),搜索词未变、仍非空
  assert.equal(h.fetchCount, 2, '两次各自重取');
  h.releaseFetch(0); // A 的重取先回来
  await pA;
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(!names(h.calls).includes('setSelectedProject'), 'A 先回来但已被 C 取代,不得打开');
  assert.equal(h.query, '需要搜索的词', '搜索词保持(等 C 的结果)');
  h.releaseFetch(1); // C 的重取后回来
  await pC;
  await new Promise((r) => setTimeout(r, 0));
  const opened = h.calls.filter((c) => c[0] === 'setSelectedSession').map((c) => c[1].sessionId);
  assert.deepEqual(opened, ['sess-ext-2'], '最终只打开后点的 C');
  assert.equal(h.query, '', 'C 打开后收起搜索');
});

await check('T3 源码锚:用户随后点侧栏会话行或新建会话会使旧拾取作废(递增 pickSeqRef)', async () => {
  const selAt = sb.indexOf('const handleSelect = (session, project) => {');
  assert.ok(selAt > 0, '找不到 handleSelect');
  const selBlock = sb.slice(selAt, sb.indexOf('\n  };', selAt));
  assert.match(selBlock, /pickSeqRef\.current\s*(\+\+|\+= 1)/, 'handleSelect 选中会话时递增 pickSeqRef');
  const newAt = sb.indexOf('const handleNew = (project) => {');
  assert.ok(newAt > 0, '找不到 handleNew');
  const newBlock = sb.slice(newAt, sb.indexOf('\n  };', newAt));
  assert.match(newBlock, /pickSeqRef\.current\s*(\+\+|\+= 1)/, 'handleNew 新建会话时递增 pickSeqRef');
  const bumpAt = newBlock.search(/pickSeqRef\.current\s*(\+\+|\+= 1)/);
  const trustAt = newBlock.indexOf('ensureWorkspaceTrusted(');
  assert.ok(trustAt > 0, 'handleNew 仍先经 ensureWorkspaceTrusted 确认');
  assert.ok(bumpAt < trustAt, 'handleNew 须在调用 ensureWorkspaceTrusted 之前递增 pickSeqRef:等信任框期间旧搜索重取返回即作废');
});

await check('T1 源码锚:handlePickHit 仍然只清空自己的搜索词、分屏口径不变', async () => {
  const body = extractPickHit();
  assert.match(body, /\.splitMode/, 'pickHit 分 splitMode');
  assert.match(body, /setActiveTabSession\(/, 'split 下写聚焦窗格');
  assert.match(body, /fetchMessages\([^)]*tab: [A-Za-z0-9_.]*activeTabIndex/, '消息也拉到聚焦窗格');
  assert.match(body, /setSelectedSession\(/, '非 split 仍走选中槽');
  assert.ok(!body.match(/setPaneSession\(0,/), '不许恒写 pane 0');
  assert.match(body, /setSearchQuery\(''\)/, '仍会清空搜索词');
});

await check('T2 真实 store:fetchProjects 网络失败或服务端 500 时保留已加载的工作区列表(不清空)', async () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  if (!globalThis.window) globalThis.window = globalThis;
  if (!globalThis.addEventListener) globalThis.addEventListener = () => {};
  if (!globalThis.removeEventListener) globalThis.removeEventListener = () => {};
  if (!globalThis.matchMedia) globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  let mode = 'ok';
  globalThis.fetch = async () => {
    if (mode === 'ok') return { status: 200, ok: true, json: async () => [projA] };
    if (mode === '500') return { status: 500, ok: false, json: async () => ({ error: 'boom' }) };
    throw new Error('network-down');
  };
  const { useStore } = await import('../../client/src/stores/sessionStore.js');
  const st = () => useStore.getState();
  await st().fetchProjects();
  assert.equal(st().projects.length, 1, 'T2 前置:先加载到一个工作区');
  mode = 'throw';
  await st().fetchProjects();
  assert.deepEqual(st().projects.map((p) => p.hash), ['hA'], 'T2 网络失败不得清空已加载的工作区列表');
  assert.ok(st().error, 'T2 网络失败照旧记 error');
  mode = '500';
  await st().fetchProjects();
  assert.deepEqual(st().projects.map((p) => p.hash), ['hA'], 'T2 服务端 500 不得清空已加载的工作区列表');
  assert.ok(st().error, 'T2 服务端 500 要记 error(不再静默落空)');
  mode = 'ok';
  await st().fetchProjects();
  assert.equal(st().error, null, 'T2 成功即清 error');
});

console.log(`\ncheck-r249-22-pick-hit: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
