#!/usr/bin/env node
// r223(接口 3.7、3.9.1;方案第 4 节 T11「排队那一轮开始的瞬间排空发出一条跨会话『处理』消息 → 409 后在这一轮结束后发出」):
// 点卡片【处理】的这条从队列发出时 POST /api/chat 回 409 queued-turn-running,条目放回本地队列最前面(隐藏、带 xsProcess,
// 仍是本地待发、不交给命令行),会话记「排队回合在跑」,不弹提示;服务端在入口钩子之前回这个 409、凭据没兑换,凭据放回内存,
// 这一轮结束后再发时不再认领(消息此刻是 claimed,再认领会被拒)。
// 白盒:真 import utils/xsession.js、stores/sessionStore.js、utils/steerQueue.js,服务端换成按路径应答的 fetch 替身;
// App.jsx 里 409 分支的位置与写法从源码钉住。
// node tests/unit/check-r223-xs-queued-turn-requeue.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const mem = new Map();
globalThis.localStorage = {
  get length() { return mem.size; }, key: (i) => [...mem.keys()][i] ?? null,
  getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); }, clear: () => mem.clear(),
};
if (!globalThis.window) globalThis.window = globalThis;
if (!globalThis.addEventListener) { globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {}; }

const calls = [];
const routes = {};
globalThis.fetch = async (url, opts = {}) => {
  const method = (opts && opts.method) || 'GET';
  const u = new URL(url, 'http://127.0.0.1:6998');
  calls.push(`${method} ${u.pathname}`);
  const h = routes[`${method} ${u.pathname}`];
  const r = h ? h(u) : { status: 404, body: { ok: false } };
  return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async () => { for (let i = 0; i < 6; i += 1) await sleep(0); };
const count = (s) => calls.filter((c) => c === s).length;

const xs = await import('../../client/src/utils/xsession.js');
const { useStore } = await import('../../client/src/stores/sessionStore.js');
const { isDeliverableKind } = await import('../../client/src/utils/steerQueue.js');

const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const M1 = '11111111-0000-4000-8000-000000000001';
const M2 = '22222222-0000-4000-8000-000000000002';
const TOKEN = 'cccccccc-0000-4000-8000-00000000000c';
const TOKEN2 = 'dddddddd-0000-4000-8000-00000000000d';
const msg = (id, status) => ({
  id, createdAt: '2026-12-04T01:00:00.000Z', status, chainId: id, hop: 1,
  from: { kind: 'user', sessionId: null, title: '' }, to: { sessionId: B, title: '乙' },
  body: `正文-${id.slice(0, 2)}`, bodyBytes: 9, via: null,
  heldReason: status === 'pending' ? 'target-card' : null, heldText: status === 'pending' ? '等待你确认后处理' : null,
});
let serverMsgs = [msg(M1, 'pending'), msg(M2, 'pending')];
routes['GET /api/xsession/config'] = () => ({ status: 200, body: { enabled: true, nativeGuard: { lastFailureAt: null }, stored: { unfinished: 0 } } });
routes['GET /api/xsession/pending'] = () => ({ status: 200, body: { total: 0, sessions: [] } });
routes['GET /api/xsession/messages'] = () => ({ status: 200, body: { messages: serverMsgs } });
const storageText = () => [...mem.values()].join('\n');
const queueOf = () => useStore.getState().messageQueue[B] || [];

// 会话正忙时 App.jsx handleSend 的入队写法(opts 浅拷贝、去掉回调后整份进队列,见 persistableQueueOpts)
const persistable = (opts) => { const q = { ...opts }; delete q.onEnqueueFailure; delete q.onQueued; delete q.fromComposer; return q; };
const busySend = (prompt, opts) => useStore.getState().enqueueMessage(B, { text: prompt, queuedAt: Date.now(), hidden: !!opts.hiddenUserMessage, opts: persistable(opts) });
// App.jsx handleSend 收到 409 queued-turn-running 时的写法(第 4 节从源码钉住同样的调用)
const bounceQueuedTurn = (q, fields) => {
  const requeued = useStore.getState().requeueMessageFront(B, {
    text: q.text, queuedAt: Date.now(), hidden: !!q.opts.hiddenUserMessage, opts: persistable(q.opts),
  }, { afterBusy: true });
  assert.ok(requeued, '放回队列成功');
  xs.xsHoldClaimForRetry(q.opts.xsProcess, fields);
  useStore.getState().markQueuedTurnRunning(B);
  return requeued;
};

await xs.loadXsConfig();
const unwatch = xs.watchXsInbox(B);
await settle();

// ── 1. 409 queued-turn-running:放回队首、身份不变、记标记、凭据只回内存;这一轮结束后再发不再认领,用同一张凭据 ──
{
  await xs.processXsMessage({ sessionId: B, messageId: M1, send: busySend, isStillOn: () => true });
  useStore.getState().enqueueMessage(B, { text: '排在后面的普通消息', queuedAt: Date.now(), hidden: false, opts: {} });
  await settle();
  routes[`POST /api/xsession/messages/${M1}/claim`] = () => ({ status: 200, body: { ok: true, id: M1, sessionId: B, token: TOKEN } });
  const popped = useStore.getState().shiftMessage(B); // 窗格排空弹出队首
  assert.equal(popped.text, xs.XS_PROMPT_PLACEHOLDER);
  const c1 = await xs.claimXsForSend(popped.opts.xsProcess, B);
  assert.deepEqual(c1, { ok: true, fields: { xsMessageId: M1, xsToken: TOKEN } });
  assert.equal(count(`POST /api/xsession/messages/${M1}/claim`), 1, '发出前认领一次');

  bounceQueuedTurn(popped, c1.fields);
  const head = queueOf()[0];
  assert.equal(queueOf().length, 2, '条目没丢');
  assert.equal(head.text, xs.XS_PROMPT_PLACEHOLDER, '回到队列最前面');
  assert.equal(head.hidden, true, '仍是隐藏条目(后台排空不发,等窗格)');
  assert.deepEqual(head.opts, { hiddenUserMessage: true, xsProcess: { messageId: M1, sessionId: B } }, '跨会话身份不变');
  assert.equal(head.delivery, undefined, '本地待发');
  assert.equal(isDeliverableKind(head), false, '不交给命令行');
  assert.equal(queueOf()[1].text, '排在后面的普通消息', '后面的条目顺序不变');
  assert.equal(useStore.getState().queuedTurnRunning[B], true, '会话记「排队回合在跑」');
  assert.ok(!storageText().includes(TOKEN), '凭据不进 localStorage');
  assert.ok(!JSON.stringify(queueOf()).includes(TOKEN), '队列条目里没有凭据');

  // 这一轮结束:标记清掉,排空再弹出同一条;认领直接用内存里那张,不再 POST claim(消息此刻是 claimed,再认领会被拒)
  routes[`POST /api/xsession/messages/${M1}/claim`] = () => ({ status: 409, body: { ok: false, code: 'XS_NOT_PENDING', error: '这条消息不是待处理状态', status: 'claimed' } });
  useStore.getState().clearTurnFlags(B);
  assert.equal(useStore.getState().queuedTurnRunning[B], undefined, '这一轮结束清标记');
  const again = useStore.getState().shiftMessage(B);
  assert.equal(again.queueId, head.queueId, '弹出的是放回的那一条');
  const c2 = await xs.claimXsForSend(again.opts.xsProcess, B);
  assert.deepEqual(c2, { ok: true, fields: { xsMessageId: M1, xsToken: TOKEN } }, '用放回内存的同一张凭据');
  assert.equal(count(`POST /api/xsession/messages/${M1}/claim`), 1, '没有再认领');
  const c3 = await xs.claimXsForSend(again.opts.xsProcess, B);
  assert.equal(c3.ok, false, '凭据只用一次:第二次不再给');
  useStore.getState().shiftMessage(B);
  console.log('✓ 409 queued-turn-running:放回队首、身份不变、记标记;这一轮结束后用同一张凭据发出');
}

// ── 2. 放凭据的校验:与 xsProcess 对不上或字段不全不放(仍按原路认领) ──
{
  serverMsgs = [msg(M1, 'claimed'), msg(M2, 'pending')];
  const p2 = { messageId: M2, sessionId: B };
  assert.equal(xs.xsHoldClaimForRetry(p2, { xsMessageId: M1, xsToken: TOKEN2 }), false, '消息编号对不上');
  assert.equal(xs.xsHoldClaimForRetry(p2, { xsMessageId: M2, xsToken: 'abc' }), false, '凭据形状不对');
  assert.equal(xs.xsHoldClaimForRetry(p2, null), false, '没有字段');
  assert.equal(xs.xsHoldClaimForRetry({ messageId: M2 }, { xsMessageId: M2, xsToken: TOKEN2 }), false, '缺会话编号');
  routes[`POST /api/xsession/messages/${M2}/claim`] = () => ({ status: 200, body: { ok: true, id: M2, sessionId: B, token: TOKEN2 } });
  const c = await xs.claimXsForSend(p2, B);
  assert.equal(count(`POST /api/xsession/messages/${M2}/claim`), 1, '没放进内存的照常认领');
  assert.deepEqual(c, { ok: true, fields: { xsMessageId: M2, xsToken: TOKEN2 } });
  console.log('✓ 放凭据的校验');
}

// ── 3. 放回之后用户在卡片上【撤回】:队列里那条一并撤掉,内存凭据作废(与点卡片时认领的那种相同) ──
{
  serverMsgs = [msg(M2, 'claimed')];
  useStore.getState().enqueueMessage(B, { text: xs.XS_PROMPT_PLACEHOLDER, queuedAt: Date.now(), hidden: true, opts: { hiddenUserMessage: true, xsProcess: { messageId: M2, sessionId: B } } });
  assert.equal(xs.xsHoldClaimForRetry({ messageId: M2, sessionId: B }, { xsMessageId: M2, xsToken: TOKEN2 }), true);
  routes[`POST /api/xsession/messages/${M2}/release`] = () => ({ status: 200, body: { ok: true } });
  const r = await xs.releaseXsMessage({ sessionId: B, messageId: M2 });
  assert.deepEqual(r, { ok: true });
  assert.equal(queueOf().length, 0, '队列里那条一并撤掉');
  routes[`POST /api/xsession/messages/${M2}/claim`] = () => ({ status: 409, body: { ok: false, code: 'XS_NOT_PENDING', error: 'x', status: 'pending' } });
  const before = count(`POST /api/xsession/messages/${M2}/claim`);
  const c = await xs.claimXsForSend({ messageId: M2, sessionId: B }, B);
  assert.equal(c.ok, false);
  assert.equal(count(`POST /api/xsession/messages/${M2}/claim`), before + 1, '内存凭据已作废,只能重新认领');
  console.log('✓ 撤回后内存凭据作废');
}
unwatch?.();

// ── 4. App.jsx 源码:409 queued-turn-running 分支在「点卡片的被拒」之前;放回成功后才放凭据;分支里不弹提示 ──
{
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, '../../client/src/App.jsx'), 'utf8');
  const qtr = src.indexOf("if (res.status === 409 && respJson.code === 'queued-turn-running') {");
  const xsReject = src.indexOf('if (opts.xsProcess && !startTimedOut && (!res.ok || !respJson.pid)) {');
  const busy = src.indexOf("if (res.status === 409 && respJson.code === 'CHAT_SESSION_BUSY') {");
  assert.ok(qtr > 0 && xsReject > 0 && busy > 0, '三个分支都在');
  assert.equal(src.indexOf("if (res.status === 409 && respJson.code === 'queued-turn-running') {", qtr + 1), -1, '409 queued-turn-running 分支只有一处');
  assert.ok(qtr < xsReject && xsReject < busy, '先认 queued-turn-running,再认点卡片的被拒,再认会话正忙');
  const body = src.slice(qtr, src.indexOf('\n        return;\n      }', qtr));
  const throwAt = body.indexOf("if (!requeued) throw new Error(");
  const holdAt = body.indexOf('if (opts.xsProcess && xsFields) xsHoldClaimForRetry(opts.xsProcess, xsFields);');
  assert.ok(throwAt > 0 && holdAt > throwAt, '放回队列成功之后才放凭据');
  assert.ok(body.includes('hidden: !!hiddenUserMessage, opts: persistableQueueOpts()'), '放回的条目带原 opts(含 xsProcess)与隐藏标志');
  assert.ok(body.includes('useStore.getState().markQueuedTurnRunning(sid);'), '记「排队回合在跑」');
  assert.ok(!body.includes('setProviderSwitchNotice') && !body.includes('xsClaimNotSent'), '不弹提示、不按没发出刷新卡片');
  assert.ok(/import \{[^}]*\bxsHoldClaimForRetry\b[^}]*\} from '\.\/utils\/xsession\.js';/.test(src), 'App.jsx 引入 xsHoldClaimForRetry');
  console.log('✓ App.jsx:409 queued-turn-running 分支先于点卡片的被拒,放回成功后才放凭据');
}

console.log('check-r223-xs-queued-turn-requeue: 全部通过');
