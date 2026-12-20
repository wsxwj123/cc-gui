#!/usr/bin/env node
// r249-22 单测:侧栏全局搜索命中一条会话,所属工作区不在页面已加载的 projects 快照里时
// (例如页面打开之后才由终端或其他客户端新建的工作区),点击命中行原先什么也不发生、只清空搜索词。
// 期望:找不到时向服务端重取一次工作区列表再按 hash 重找;找到就用重取到的 project(含 path)走原打开链路;
// 仍找不到才只清空搜索词;已加载的情况保持同步打开、不额外请求。
// 做法:从 UnifiedSidebar.jsx 取出 handlePickHit 函数字面量,用最小桩依赖(projects 快照、useStore.getState、
// fetchProjects、setSearchQuery)直接执行,对调用结果做行为断言;再补一条源码锚(分屏写聚焦窗格)。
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

function makeHarness({ initialProjects, freshProjects, splitMode = false, activeTabIndex = 0, fetchFails = false, sessions = [] }) {
  const calls = [];
  let query = '需要搜索的词';
  const state = {
    splitMode,
    activeTabIndex,
    projects: initialProjects, // 重取完成后 store 里换成新列表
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
  const fetchProjects = async () => {
    fetchCount += 1;
    calls.push(['fetchProjects']);
    await Promise.resolve();
    if (fetchFails) throw new Error('network-down');
    state.projects = freshProjects;
  };
  const setSearchQuery = (q) => { query = q; };
  const fn = new Function('projects', 'useStore', 'fetchProjects', 'setSearchQuery', `return (${extractPickHit()});`)(
    initialProjects, useStore, fetchProjects, setSearchQuery,
  );
  return { fn, calls, state, get fetchCount() { return fetchCount; }, get query() { return query; } };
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

await check('P5 重取失败:不抛未处理异常,只清空搜索词', async () => {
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

await check('T1 源码锚:handlePickHit 仍然只清空自己的搜索词、分屏口径不变', async () => {
  const body = extractPickHit();
  assert.match(body, /\.splitMode/, 'pickHit 分 splitMode');
  assert.match(body, /setActiveTabSession\(/, 'split 下写聚焦窗格');
  assert.match(body, /fetchMessages\([^)]*tab: [A-Za-z0-9_.]*activeTabIndex/, '消息也拉到聚焦窗格');
  assert.match(body, /setSelectedSession\(/, '非 split 仍走选中槽');
  assert.ok(!body.match(/setPaneSession\(0,/), '不许恒写 pane 0');
  assert.match(body, /setSearchQuery\(''\)/, '仍会清空搜索词');
});

console.log(`\ncheck-r249-22-pick-hit: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
