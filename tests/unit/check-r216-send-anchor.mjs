#!/usr/bin/env node
// 单测 r216 T5:页面发送带上消息编号(接口 3.6.1、3.6.3)。
//   S 源码守卫(handleSend 无法在 node 里真跑,钉关键写法;改回旧写法会红):
//     · 编号只在带气泡的发送里生成一次,气泡与请求体用的是同一个变量;编号在推入气泡之前生成;
//     · r228:发送前不再建检查点(不请求 /api/checkpoints、没有拍快照的等待、气泡不推迟、不带 checkpointSha、草稿首发不补拍);
//     · 交付门在最后一个等待(取服务实例标识、凭据认领)之后、POST 之前,放行后到 fetch 之间没有等待;
//     · 409 CHAT_MESSAGE_WITHDRAWN 静默收尾(在退回重排、抛错画报错之前 return,走既有 finally);finally 注销交付。
//   B 后台发送(backgroundDrain 真跑,假定时器):请求体带编号、不带 prevPromptUuid;r228:不再调用快照接口(注入的 preflightSnapshot
//     一次都不调,源码里也没有);TURN_SERVER_CHANGED 重发换新编号;结果不明的同号重发沿用原请求体;会话忙退回后再发是新的一次 sendOne、新编号。
// 跑法:node tests/unit/check-r216-send-anchor.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks += 1; };
const ok = (c, m) => { assert.ok(c, m); checks += 1; };
const MSG_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const dropComments = (s) => s.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

// ── S 源码守卫 ────────────────────────────────────────────────────────────────────
{
  const A = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  const imp = /import \{([^}]*)\} from '\.\/utils\/messageAnchor\.js';/.exec(A);
  ok(imp, 'App.jsx 导入 messageAnchor.js');
  const names = new Set(imp[1].split(',').map((s) => s.trim()).filter(Boolean));
  for (const n of ['newMessageUuid', 'trackDelivery', 'waitDeliveryGate', 'untrackDelivery']) ok(names.has(n), `导入了 ${n}`);
  ok(!names.has('prevPromptUuidOf') && !A.includes('prevPromptUuidOf') && !A.includes('userPrevPromptUuid'), 'r217:页面不再取、不再发 prevPromptUuid');

  const head = 'const handleSend = useCallback(async (prompt, opts = {}) => {';
  const hs = A.indexOf(head);
  ok(hs > 0, '找到 handleSend');
  const he = A.indexOf('= useCallback(', hs + head.length);
  const H = A.slice(hs, he > 0 ? he : undefined);
  const at = (s, from = 0) => H.indexOf(s, from);

  // 生成:只在带气泡的那一段里、只一次;顺序 = chat-user 临时编号 → 新编号 → 前一条编号 → 登记 → 定义并推入气泡
  const GEN = 'userMessageUuid = newMessageUuid();';
  const TRACK = 'trackDelivery(userMessageUuid);';
  const seq = ["userMsgUuid = 'chat-user-' + Date.now();", GEN, TRACK, 'const pushBubble = () => {', '\n    pushBubble();\n'].map((s) => at(s));
  ok(seq.every((i, k) => i > 0 && (k === 0 || i > seq[k - 1])), `生成顺序 ${seq.join(' / ')}`);
  eq(H.split(GEN).length - 1, 1, '编号只生成一次');
  eq((H.match(/(?<!let )\buserMessageUuid = /g) || []).length, 1, 'userMessageUuid 只赋值一次(除声明外)');
  ok(H.includes('let userMessageUuid = null;') && at('let userMessageUuid = null;') < at("if (!reattachPid && !hiddenUserMessage) {"), '声明提升在 handleSend 顶层(流式循环与 finally 要用)');
  const blockAt = H.lastIndexOf('if (!reattachPid && !hiddenUserMessage) {', at(GEN));
  ok(blockAt > 0 && H.slice(blockAt, at(GEN)).includes('Push the user bubble IMMEDIATELY'), '生成在带气泡的那一段里(隐藏发送与重接不生成)');

  // 气泡、请求体:同一个变量
  const bubble = H.slice(at('const pushBubble = () => {'), at('if (!paneStillOn(bubbleOwnerKey))'));
  ok(bubble.includes("uuid: userMsgUuid, type: 'user'") && bubble.includes('timestamp: userMsgTimestamp'), '气泡原有 uuid / timestamp 不变');
  ok(bubble.includes('messageUuid: userMessageUuid,'), '气泡带 messageUuid');
  ok(!bubble.includes('prevPromptUuid'), 'r217:气泡不带 prevPromptUuid');
  // r228:发送前不再建检查点
  ok(!bubble.includes('checkpointSha'), 'r228:气泡不再带 checkpointSha');
  ok(!H.includes('/api/checkpoints'), 'r228:handleSend 里不再请求 /api/checkpoints(发送前与草稿首发都不建检查点)');
  for (const gone of ['checkpointPromise', 'preflightLargeSnapshot', 'deferBubbleForAsk', 'askSaveLargeSnapshot', 'oversizeAllowedFor']) {
    ok(!H.includes(gone), `r228:handleSend 里没有「${gone}」(拍快照的等待、气泡推迟与大目录询问都已删)`);
  }
  ok(!/from '\.\/utils\/largeSnapshot\.js'/.test(A), 'r228:App.jsx 不再导入 largeSnapshot.js');
  const call = H.slice(at('const _chatReq = buildChatRequestBody({'), at('});', at('const _chatReq = buildChatRequestBody({')));
  ok(call.includes('messageUuid: userMessageUuid,'), '请求体带同一个编号');

  // 交付门:最后一个等待之后、POST 之前;放行后到 fetch 之间没有等待
  const GATE = 'if (userMessageUuid && !(await waitDeliveryGate(userMessageUuid))) return;';
  const POST = "const res = await fetch('/api/chat', {";
  const iGate = at(GATE);
  ok(iGate > 0, '有交付门');
  for (const w of ['const turnEpoch = serverEpochCache || await fetchServerEpoch();', 'const xsClaimed = await claimXsForSend(opts.xsProcess, sid);']) {
    ok(at(w) > 0 && at(w) < iGate, `交付门在「${w}」之后`);
  }
  ok(iGate < at('const _chatReq = buildChatRequestBody({') && iGate < at(POST), '交付门在组请求体与 POST 之前');
  // 非重接分支的开头(原来紧跟在等发送前快照之后)到 POST:交付门是其中最后一个等待
  const SEND_START = '} else {\n      const { addDirs, globalRead } = useStore.getState();';
  ok(at(SEND_START) > 0 && at(SEND_START) < iGate, '找到非重接分支的开头,且在交付门之前');
  const sendBlock = dropComments(H.slice(at(SEND_START), at(POST)));
  eq(sendBlock.lastIndexOf('await '), sendBlock.indexOf(GATE) + GATE.indexOf('await '), '交付门是 POST 之前的最后一个等待');
  ok(!dropComments(H.slice(iGate + GATE.length, at(POST))).includes('await '), '放行后到 fetch 之间没有等待(同一段同步代码)');
  eq(H.split('waitDeliveryGate(').length - 1, 1, '只有一道门');

  // 409 CHAT_MESSAGE_WITHDRAWN:紧跟读应答之后清理并 return(在退回重排、抛错之前),走既有 finally
  const W409 = "if (res.status === 409 && respJson.code === 'CHAT_MESSAGE_WITHDRAWN') {";
  const iW = at(W409);
  const iResp = at('const respJson = await res.json();', at(POST));
  ok(iW > iResp && iW - iResp < 300, '409 CHAT_MESSAGE_WITHDRAWN 紧跟在读应答之后');
  ok(H.slice(iW, iW + 500).includes('return;'), '409 CHAT_MESSAGE_WITHDRAWN 分支须提前 return');
  for (const later of ["if (res.status === 409 && respJson.code === 'CHAT_SESSION_BUSY') {", 'requeueMessageFront(', "} else if (!res.ok || !respJson.pid) throw new Error(", 'pid = respJson.pid;']) {
    ok(at(later, iResp) > iW, `静默收尾在「${later}」之前`);
  }
  ok(iW > at('const endFinalizing = beginFinalizing([sessionQueueKey]);'), '在 try 里(提前返回走 finally)');

  // finally 注销交付:在最内层收尾里、无条件
  const UNTRACK = 'untrackDelivery(userMessageUuid);';
  eq(H.split(UNTRACK).length - 1, 1, '注销只一处');
  const iEnd = at('endFinalizing(); // r196');
  ok(iEnd > 0 && at(UNTRACK) > iEnd && at(UNTRACK) - iEnd < 120, '注销紧跟在 finally 的 endFinalizing 之后(任何出口都执行)');
  ok(at(UNTRACK) > at('} catch (err) {', iW), '注销在 catch 之后的 finally 里');
}

// ── B 后台发送(backgroundDrain 真跑)──────────────────────────────────────────────────
const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, String(v)); }, removeItem: (k) => { storage.delete(k); },
  key: (i) => [...storage.keys()][i] ?? null, get length() { return storage.size; },
};
const { createBackgroundDrainer, registerPaneDrain, buildBgChatRequest } = await import('../../client/src/utils/backgroundDrain.js');
{ // r228 源码守卫:后台排空不再拍快照(没有 preflightSnapshot 依赖、不请求 /api/checkpoints、没有大目录询问的判据)
  const BD = readFileSync(new URL('../../client/src/utils/backgroundDrain.js', import.meta.url), 'utf8');
  for (const gone of ['preflightSnapshot', '/api/checkpoints', 'largeAsk', 'large-snapshot']) ok(!BD.includes(gone), `r228:backgroundDrain.js 里没有「${gone}」`);
}
const { useStore, RUN_ID } = await import('../../client/src/stores/sessionStore.js');

let clock = 10_000_000;
let timers = [];
let tid = 0;
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
async function advance(ms) {
  const end = clock + ms;
  for (;;) {
    await flush();
    timers.sort((a, b) => a.at - b.at);
    const t = timers[0];
    if (!t || t.at > end) break;
    timers.shift(); clock = t.at; t.fn();
  }
  clock = end;
  await flush();
}
const OK200 = (pid) => ({ status: 200, body: { ok: true, pid } });
const q = (k) => useStore.getState().messageQueue[k] || [];
const item = (queueId) => ({ queueId, text: `msg ${queueId}`, queuedAt: 1, runId: RUN_ID, owner: { cwd: '/w/a', projectHash: '-w-a', histMsg: null } });
function seed(queues) {
  timers = [];
  useStore.setState({
    messageQueue: queues, orphanDraftQueues: {}, permissionModeBySession: {}, modelBySession: {}, permissionMode: 'default',
    currentProvider: { providerHint: 'anthropic' }, autoAuditStatus: { official: true, enabled: false }, remoteControlled: {},
    lastProviderBySession: {}, pendingDeleteSessions: new Set(), availableModels: [], customModels: [], currentModel: 'm-global',
    context1mBySession: {}, providerEpoch: 0, persistentChat: true, maxBudgetUsd: 0, genuiRender: true,
  });
}
function makeEnv(responder) {
  const env = { posts: [], snaps: [], epoch: 'ep-1', accepted: null };
  env.drainer = createBackgroundDrainer({
    subscribe: (cb) => { env.cb = cb; return () => { env.cb = null; }; },
    fetchFresh: async () => ({
      agents: env.accepted ? [{ kind: 'chat-process', pid: env.accepted.pid, sessionId: env.accepted.sessionId, stoppable: true, status: 'streaming' }] : [],
    }),
    store: useStore, runId: RUN_ID,
    postChat: async (body) => {
      env.posts.push(JSON.parse(JSON.stringify(body)));
      const r = responder(env.posts.length);
      if (r === 'network') throw new Error('network');
      if (r?.status === 200 && r?.body?.pid != null) env.accepted = { sessionId: body.sessionId, pid: String(r.body.pid) };
      return r;
    },
    getServerEpoch: async () => env.epoch, clearServerEpoch: () => { env.epoch = 'ep-2'; },
    now: () => clock,
    setTimer: (fn, ms) => { const id = ++tid; timers.push({ at: clock + ms, fn, id }); return id; },
    clearTimer: (id) => { timers = timers.filter((t) => t.id !== id); },
    newTurnId: (() => { let n = 0; return () => `bg-t${++n}`; })(),
    // r228:仍注入一个记录调用的快照函数,用来证明后台发送不再调用它
    preflightSnapshot: async (p) => { env.snaps.push(JSON.parse(JSON.stringify(p))); return { send: true, sha: 'sha-1' }; },
  });
  env.drainer.start();
  env.poll = async () => { env.cb({ agents: [] }); await flush(); };
  return env;
}

{ // B1 受理:请求体带编号,不带 prevPromptUuid;r228:不再拍快照
  seed({ B1: [item('a')] });
  const env = makeEnv(() => OK200('p1'));
  await env.poll();
  eq([env.posts.length, env.snaps.length], [1, 0], 'B1:发一次,不再拍快照(注入的快照函数一次都没调)');
  ok(MSG_UUID.test(env.posts[0].messageUuid), 'B1:请求体带格式正确的 messageUuid');
  ok(!('prevPromptUuid' in env.posts[0]), 'B1:后台发送不带 prevPromptUuid');
  eq([env.posts[0].clientTurnId, env.posts[0].queuedDrain], ['bg-t1', true], 'B1:后台回合编号与 queuedDrain 照旧');
  eq(q('B1'), [], 'B1:受理后移除');
  env.drainer.stop();
}
{ // B2 TURN_SERVER_CHANGED:换新编号重发(同一 clientTurnId、新实例号),不拍快照
  seed({ B2: [item('a')] });
  const env = makeEnv((n) => (n === 1 ? { status: 409, body: { code: 'TURN_SERVER_CHANGED' } } : OK200('p2')));
  await env.poll();
  eq(env.posts.length, 2, 'B2:同一次 sendOne 里重发一次');
  ok(MSG_UUID.test(env.posts[1].messageUuid), 'B2:重发的编号格式正确');
  ok(env.posts[1].messageUuid !== env.posts[0].messageUuid, 'B2:重发换了新编号');
  eq([env.posts[1].clientTurnId, env.posts[1].serverEpoch, env.snaps.length], [env.posts[0].clientTurnId, 'ep-2', 0], 'B2:同号、新实例号、不拍快照');
  const { messageUuid: m0, serverEpoch: e0, ...rest0 } = env.posts[0];
  const { messageUuid: m1, serverEpoch: e1, ...rest1 } = env.posts[1];
  void m0; void e0; void m1; void e1;
  eq(rest1, rest0, 'B2:除编号与实例号外请求体不变');
  env.drainer.stop();
}
{ // B3 结果不明:同号同体重发(同一编号:服务端按回合身份认出同一回合,不会再交给命令行)
  seed({ B3: [item('a')] });
  const env = makeEnv((n) => (n === 1 ? 'network' : OK200('p3')));
  await env.poll();
  await advance(3000);
  eq(env.posts.length, 2, 'B3:3 秒后重发');
  eq(env.posts[1], env.posts[0], 'B3:同号同体(编号不变)');
  env.drainer.stop();
}
{ // B4 会话忙:退回排队,再发是新的一次 sendOne → 新回合编号、新消息编号(两次都不拍快照)
  seed({ B4: [item('a')] });
  const env = makeEnv((n) => (n === 1 ? { status: 409, body: { code: 'CHAT_SESSION_BUSY' } } : OK200('p4')));
  await env.poll();
  registerPaneDrain('B4')();
  await env.poll();
  eq(env.posts.length, 2, 'B4:退回后再发一次');
  ok(env.posts[1].clientTurnId !== env.posts[0].clientTurnId && env.posts[1].messageUuid !== env.posts[0].messageUuid, 'B4:新回合编号、新消息编号');
  eq(env.snaps.length, 0, 'B4:两次发送都不拍快照');
  env.drainer.stop();
}
{ // B5 buildBgChatRequest 不给编号时请求体与改动前相同
  seed({});
  const r = buildBgChatRequest({ key: 'k', item: item('a'), state: useStore.getState(), items: [], serverEpoch: 'ep', clientTurnId: 'bg-x' });
  ok(!JSON.stringify(r.body).includes('messageUuid'), 'B5:不给编号 → 发出的请求体(JSON)里没有 messageUuid');
}

console.log(`✓ check-r216-send-anchor:${checks} 项断言全部通过`);
