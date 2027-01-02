#!/usr/bin/env node
// r398 M5 白盒单测：主 /ws perMessageDeflate + 敏感帧禁压缩 + 双优先级队列 + 背压断连 + resync-required + useWebSocket 健康轮询门控
// Run: node tests/unit/check-r398-m5-ws-priority.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import {
  clients,
  broadcast,
  broadcastLocalOnly,
  broadcastScoped,
  broadcastFiltered,
  sendToClient,
  cleanupClientQueueState,
  getEventPriority,
  shouldCompressEvent,
  NORMAL_WATERMARK_BYTES,
  HIGH_WATERMARK_BYTES,
  HARD_BACKPRESSURE_LIMIT_BYTES,
  MAX_NORMAL_QUEUE_ITEMS,
  MAX_NORMAL_QUEUE_BYTES,
  _getClientQueueStatsForTest,
} from '../../server/broadcast.js';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS ${name}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeMockWs({ bufferedAmount = 0, ctx = { isLocal: true, isTunnelRestricted: false } } = {}) {
  const ee = new EventEmitter();
  const sent = [];
  let terminated = false;
  let closed = false;
  ee.readyState = 1;
  ee.bufferedAmount = bufferedAmount;
  ee.__cguiCtx = ctx;
  ee.sent = sent;
  ee.send = (payload, opts) => {
    sent.push({ payload, json: JSON.parse(payload), opts: opts || null });
  };
  ee.terminate = () => {
    terminated = true;
    ee.readyState = 3;
    ee.emit('close');
  };
  ee.close = () => {
    closed = true;
    ee.readyState = 3;
    ee.emit('close');
  };
  Object.defineProperty(ee, 'terminated', { get: () => terminated });
  Object.defineProperty(ee, 'closed', { get: () => closed });
  return ee;
}

// 1. 优先级分类与未枚举默认 normal + 敏感帧禁压缩映射
await check('1. 优先级映射、因果同级（provider-change + model）、未枚举默认 normal 与敏感帧禁压缩', async () => {
  const expectedHigh = [
    'pong',
    'auth:ok',
    'permission:request',
    'permission:resolved',
    'cu:grant-token',
    'subsession-proposals:token',
    'subsession-proposals:delta',
    'turn-complete',
    'session-state',
    'task-notification-bg',
    'repair-hint',
    'ws-error',
    'model',
    'provider-change',
    'xs:message',
    'xs:turn',
    'xs:config',
    'xs:inbound',
    'queue:enqueued',
    'queue-lifecycle',
  ];
  for (const t of expectedHigh) {
    assert.equal(getEventPriority(t), 'high', `${t} 应为 high`);
  }
  const expectedNormal = [
    'file-change',
    'project-file-change',
    'sessions-batch-changed',
    'hidden-projects',
    'usage-updated',
    'automation:summary',
    'mcp-synced',
    'plugins-available-synced',
    'tunnel:status',
    'unknown-future-event-xyz',
    '',
  ];
  for (const t of expectedNormal) {
    assert.equal(getEventPriority(t), 'normal', `${t} 应为 normal`);
  }
  for (const t of ['cu:grant-token', 'subsession-proposals:token', 'auth:ok', 'permission:request']) {
    assert.equal(shouldCompressEvent(t), false, `敏感帧 ${t} 必须禁压缩`);
  }
  for (const t of ['hidden-projects', 'file-change', 'model', 'provider-change']) {
    assert.equal(shouldCompressEvent(t), true, `普通帧 ${t} 允许按阈值压缩`);
  }
});

// 2. 敏感帧 permission:request 经 broadcast 下发显式传 { compress: false }，普通帧不传禁压缩
await check('2. broadcast 敏感帧传 { compress: false }，普通帧不传禁压缩', async () => {
  const ws = makeMockWs();
  clients.add(ws);
  try {
    broadcast({ type: 'permission:request', request: { id: 'p1', nonce: 'n'.repeat(40), payload: 'x'.repeat(2000) } });
    broadcast({ type: 'hidden-projects', hidden: ['a'.repeat(2000)] });
    await sleep(30);
    const perm = ws.sent.find((s) => s.json.type === 'permission:request');
    const norm = ws.sent.find((s) => s.json.type === 'hidden-projects');
    assert.ok(perm, '须收到 permission:request');
    assert.deepEqual(perm.opts, { compress: false }, 'permission:request 必须显式传 { compress: false }');
    assert.ok(norm, '须收到 hidden-projects');
    assert.equal(norm.opts, null, '普通帧不应强制传 { compress: false }');
  } finally {
    clients.delete(ws);
    cleanupClientQueueState(ws);
  }
});

// 3. 双优先级队列：大批量 normal 积压期间 high 抢占先达，provider-change 与 model 保持 FIFO
await check('3. 批量 normal 积压期间 high 抢占先达且 provider-change/model 保持严格 FIFO', async () => {
  const ws = makeMockWs({ bufferedAmount: NORMAL_WATERMARK_BYTES });
  clients.add(ws);
  try {
    for (let i = 0; i < 20; i += 1) {
      broadcast({ type: 'hidden-projects', seq: i, pad: 'n'.repeat(2048) });
    }
    assert.equal(ws.sent.length, 0, '水位 1 (>=256KiB) 时 normal 必须暂停出队');
    broadcast({ type: 'provider-change', providerFp: 'fp-A' });
    broadcast({ type: 'model', model: 'm-A' });
    broadcast({ type: 'permission:request', request: { id: 'p-prio', nonce: 'abc' } });

    assert.equal(ws.sent.length, 3, 'bufferedAmount < 4MiB 时 3 条 high 帧应立即越过 normal 发送');
    assert.deepEqual(
      ws.sent.map((s) => s.json.type),
      ['provider-change', 'model', 'permission:request'],
      'high 帧顺序须严格 FIFO（provider-change 早于 model）',
    );

    // 放开背压后剩余 normal 应通过 16ms 复查定时器排空
    ws.bufferedAmount = 0;
    await sleep(80);
    const normalSent = ws.sent.filter((s) => s.json.type === 'hidden-projects');
    assert.equal(normalSent.length, 20, '背压解除后所有 20 条 normal 应排空送达');
  } finally {
    clients.delete(ws);
    cleanupClientQueueState(ws);
  }
});

// 4. 同步突发无背压时微批让出（8 条 / 64 KiB），新插入 high 帧抢占未发完 normal
await check('4. 同步突发超 8 条 / 64 KiB 微批预算后让出事件循环，high 抢占未发完 normal', async () => {
  const ws = makeMockWs({ bufferedAmount: 0 });
  clients.add(ws);
  try {
    for (let i = 0; i < 20; i += 1) {
      broadcast({ type: 'file-change', path: `/p/${i}.jsonl`, pad: 'x'.repeat(4000) });
    }
    broadcast({ type: 'provider-change', providerFp: 'fp-sync' });
    broadcast({ type: 'model', model: 'm-sync' });
    await sleep(60);
    const types = ws.sent.map((s) => s.json.type);
    const provIdx = types.indexOf('provider-change');
    const modelIdx = types.indexOf('model');
    const lastNormIdx = types.lastIndexOf('file-change');
    assert.ok(provIdx >= 0 && modelIdx > provIdx, 'provider-change 须严格早于 model');
    assert.ok(modelIdx < lastNormIdx, `high 帧 (${modelIdx}) 须早于未发完的后续 normal (${lastNormIdx})`);
    assert.equal(types.filter((t) => t === 'file-change').length, 20);
  } finally {
    clients.delete(ws);
    cleanupClientQueueState(ws);
  }
});

// 5. 幂等快照类 normal 按 type 尾覆写去重，不误触发 resync-required
await check('5. 幂等快照类 normal 尾覆写去重且不触发 resync-required', async () => {
  const ws = makeMockWs({ bufferedAmount: NORMAL_WATERMARK_BYTES });
  clients.add(ws);
  try {
    for (let i = 1; i <= 10; i += 1) {
      broadcast({ type: 'usage-updated', seq: i });
      broadcastLocalOnly({ type: 'mcp-synced', seq: i });
      broadcast({ type: 'automation:summary', seq: i });
      broadcastLocalOnly({ type: 'plugins-available-synced', seq: i });
    }
    const stats = _getClientQueueStatsForTest(ws);
    assert.equal(stats.normalCount, 4, '4 类幂等快照各仅保留最新 1 条');
    assert.equal(stats.resyncPending, false, '尾覆写去重不得置 resyncPending');

    ws.bufferedAmount = 0;
    await sleep(60);
    const usageMsgs = ws.sent.filter((s) => s.json.type === 'usage-updated');
    assert.equal(usageMsgs.length, 1);
    assert.equal(usageMsgs[0].json.seq, 10, '应保留最新一条快照');
    assert.equal(ws.sent.filter((s) => s.json.type === 'resync-required').length, 0);
  } finally {
    clients.delete(ws);
    cleanupClientQueueState(ws);
  }
});

// 6. normal 队列超 256 条 / 2 MiB 淘汰并确定性发射 resync-required（含 normal.length === 0 时不跳过 resyncPending）
await check('6. normal 超 256 条或 2 MiB 淘汰后排空确定性发 resync-required（含单条超大清空 normal 场景）', async () => {
  // 6a: 超 256 条淘汰
  const ws1 = makeMockWs({ bufferedAmount: NORMAL_WATERMARK_BYTES });
  clients.add(ws1);
  try {
    for (let i = 0; i < MAX_NORMAL_QUEUE_ITEMS + 30; i += 1) {
      broadcast({ type: 'file-change', idx: i });
    }
    const stats = _getClientQueueStatsForTest(ws1);
    assert.equal(stats.normalCount, MAX_NORMAL_QUEUE_ITEMS, 'normal 队列条目硬上限 256');
    assert.equal(stats.resyncPending, true, '淘汰后 resyncPending 必须置位');

    ws1.bufferedAmount = 0;
    await sleep(180);
    const resyncs = ws1.sent.filter((s) => s.json.type === 'resync-required');
    assert.equal(resyncs.length, 1, '全部 normal 排空后须确定性发射单条 resync-required');
    assert.equal(resyncs[0].json.reason, 'queue_overflow');
    assert.equal(typeof resyncs[0].json.at, 'number');
    // resync-required 必须排在所有剩余 normal 之后
    const lastNormIdx = ws1.sent.map((s) => s.json.type).lastIndexOf('file-change');
    const resyncIdx = ws1.sent.map((s) => s.json.type).indexOf('resync-required');
    assert.ok(resyncIdx > lastNormIdx, 'resync-required 须在剩余 normal 排空后发出');
    assert.equal(_getClientQueueStatsForTest(ws1).resyncPending, false, '发射后 resyncPending 清零');
  } finally {
    clients.delete(ws1);
    cleanupClientQueueState(ws1);
  }

  // 6b: 单条超过 2 MiB 导致 normal.length === 0 但 resyncPending === true，末尾绝不提前 return 漏发
  const ws2 = makeMockWs({ bufferedAmount: NORMAL_WATERMARK_BYTES });
  clients.add(ws2);
  try {
    broadcast({ type: 'hidden-projects', huge: 'h'.repeat(MAX_NORMAL_QUEUE_BYTES + 1024) });
    const stats2 = _getClientQueueStatsForTest(ws2);
    assert.equal(stats2.normalCount, 0, '单条超 2 MiB 淘汰后 normal.length 为 0');
    assert.equal(stats2.resyncPending, true, '淘汰后 resyncPending 为 true');
    assert.equal(stats2.hasTimer, true, 'bufferedAmount >= 256 KiB 且 resyncPending 时须挂 16ms 复查定时器');

    ws2.bufferedAmount = 0;
    await sleep(60);
    const resyncs2 = ws2.sent.filter((s) => s.json.type === 'resync-required');
    assert.equal(resyncs2.length, 1, '即使 normal.length === 0，背压解除后也必须补发 resync-required');
  } finally {
    clients.delete(ws2);
    cleanupClientQueueState(ws2);
  }
});

// 7. 水位 2（4 MiB）暂停 high 并共用 16ms 复查定时器唤醒；8 MiB 硬红线强断 terminate() 不影响健康连接
await check('7. 水位 2 (4 MiB) 暂停 high + 16ms 定时唤醒；8 MiB 硬红线 terminate() 不影响健康连接', async () => {
  const wsHighWait = makeMockWs({ bufferedAmount: HIGH_WATERMARK_BYTES });
  clients.add(wsHighWait);
  try {
    broadcast({ type: 'turn-complete', sessionId: 's-wait' });
    assert.equal(wsHighWait.sent.length, 0, 'bufferedAmount >= 4 MiB 须暂停 high 出队');
    const st = _getClientQueueStatsForTest(wsHighWait);
    assert.equal(st.highCount, 1);
    assert.equal(st.hasTimer, true, '水位 2 暂停 high 必须挂 16ms 复查定时器防卡死');

    wsHighWait.bufferedAmount = 0;
    await sleep(60);
    assert.equal(wsHighWait.sent.length, 1, '背压恢复后 16ms 定时器须自动唤醒排空 high');
    assert.equal(wsHighWait.sent[0].json.type, 'turn-complete');
  } finally {
    clients.delete(wsHighWait);
    cleanupClientQueueState(wsHighWait);
  }

  // 8 MiB 硬红线：bufferedAmount + highBytes > 8 MiB 立即 terminate()，同进程健康连接不受影响
  const wsDoomed = makeMockWs({ bufferedAmount: HIGH_WATERMARK_BYTES });
  const wsHealthy = makeMockWs({ bufferedAmount: 0 });
  clients.add(wsDoomed);
  clients.add(wsHealthy);
  try {
    const chunk = 'h'.repeat(1024 * 1024); // 1 MiB high payload
    for (let i = 0; i < 5; i += 1) {
      broadcast({ type: 'repair-hint', idx: i, chunk });
    }
    assert.equal(wsDoomed.terminated, true, '累计 bufferedAmount + highBytes > 8 MiB 必须立即调用 terminate()');
    assert.equal(clients.has(wsDoomed), false, '强断后必须从 clients 摘除');
    assert.equal(_getClientQueueStatsForTest(wsDoomed), null, '强断后必须清理队列与定时器状态');

    assert.equal(wsHealthy.terminated, false, '健康连接不受慢连接强断影响');
    assert.equal(clients.has(wsHealthy), true);
    assert.equal(wsHealthy.sent.length, 5, '健康连接须正常收到全部 5 条消息');
  } finally {
    clients.delete(wsDoomed);
    clients.delete(wsHealthy);
    cleanupClientQueueState(wsDoomed);
    cleanupClientQueueState(wsHealthy);
  }
});

// 8. close / error 立即清理定时器与队列状态；broadcastScoped / broadcastFiltered 保持原语义
await check('8. close/error 自动清理定时器与队列状态，broadcastScoped/Filtered 保持兼容', async () => {
  const wsClose = makeMockWs({ bufferedAmount: NORMAL_WATERMARK_BYTES });
  const wsFull = makeMockWs({ bufferedAmount: 0, ctx: { isLocal: true, isTunnelRestricted: false } });
  const wsRestr = makeMockWs({ bufferedAmount: 0, ctx: { isLocal: false, isTunnelRestricted: true } });
  clients.add(wsClose);
  clients.add(wsFull);
  clients.add(wsRestr);
  try {
    broadcast({ type: 'file-change', path: '/a.jsonl' });
    assert.equal(_getClientQueueStatsForTest(wsClose)?.hasTimer, true);
    wsClose.emit('close');
    assert.equal(_getClientQueueStatsForTest(wsClose), null, 'close 必须立即清理队列状态与定时器');

    broadcastScoped({ type: 'home-weather-prefs', city: 'Beijing' }, { type: 'home-weather-prefs', city: '' });
    broadcastFiltered((c) => (c === wsFull ? { type: 'subsession-proposals:delta', op: 'upsert' } : null));
    assert.equal(wsFull.sent.find((s) => s.json.type === 'home-weather-prefs')?.json.city, 'Beijing');
    assert.equal(wsRestr.sent.find((s) => s.json.type === 'home-weather-prefs')?.json.city, '');
    assert.equal(wsFull.sent.filter((s) => s.json.type === 'subsession-proposals:delta').length, 1);
    assert.equal(wsRestr.sent.filter((s) => s.json.type === 'subsession-proposals:delta').length, 0);
  } finally {
    clients.delete(wsClose);
    clients.delete(wsFull);
    clients.delete(wsRestr);
    cleanupClientQueueState(wsClose);
    cleanupClientQueueState(wsFull);
    cleanupClientQueueState(wsRestr);
  }
});

// 9. 真实 WebSocketServer + ws 客户端验证 perMessageDeflate 协商、1024B 阈值、敏感帧不压缩与 2 MiB maxPayload
await check('9. 真实 ws 库验证 perMessageDeflate 配置（no_context_takeover + 阈值 + 敏感帧禁压缩 + 2 MiB maxPayload）', async () => {
  const srv = http.createServer();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * 1024 * 1024,
    perMessageDeflate: {
      threshold: 1024,
      concurrencyLimit: 10,
      zlibDeflateOptions: { level: 3 },
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
    },
  });
  srv.on('upgrade', (req, sock, head) => {
    wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const serverSockets = [];
  wss.on('connection', (ws) => {
    serverSockets.push(ws);
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => {});
  });

  let client = null;
  try {
    let upgradeExt = '';
    client = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      perMessageDeflate: { clientNoContextTakeover: true },
    });
    client.on('upgrade', (res) => { upgradeExt = String(res.headers['sec-websocket-extensions'] || ''); });
    await new Promise((r, rej) => { client.once('open', r); client.once('error', rej); });
    assert.ok(upgradeExt.includes('permessage-deflate'));
    assert.ok(upgradeExt.includes('client_no_context_takeover'));
    assert.ok(upgradeExt.includes('server_no_context_takeover'));

    const received = [];
    client.on('message', (data) => received.push(JSON.parse(data.toString('utf8'))));
    broadcast({ type: 'hidden-projects', hidden: Array.from({ length: 80 }, (_, i) => `p-${'a'.repeat(30)}-${i}`) });
    broadcast({ type: 'permission:request', request: { id: 'p-real', nonce: 'n'.repeat(32), cmd: 'x'.repeat(2000) } });

    for (let i = 0; i < 40 && received.length < 2; i += 1) await sleep(20);
    assert.equal(received.length, 2, '真实 ws 客户端须无错收到压缩大帧与禁压缩敏感帧');
    assert.ok(received.some((m) => m.type === 'hidden-projects'));
    assert.ok(received.some((m) => m.type === 'permission:request'));

    // 发送 > 2 MiB 负载触发 maxPayload 断开
    const closePromise = new Promise((r) => client.once('close', (code) => r(code)));
    client.send('A'.repeat(2.2 * 1024 * 1024));
    const closeCode = await closePromise;
    assert.equal(closeCode, 1009, '超过 2 MiB maxPayload 服务端须返回 1009 断开');
  } finally {
    try { client?.terminate(); } catch {}
    for (const s of serverSockets) { clients.delete(s); cleanupClientQueueState(s); try { s.terminate(); } catch {} }
    wss.close();
    await new Promise((r) => srv.close(r));
  }
});

// 10. 源码锚点：server/index.js 仅配置主 /ws 与 3 处敏感直发禁压缩；useWebSocket 健康判据与 8s 快检 / resync-required 节流
await check('10. 源码锚点核对：server/index.js 配置 + 敏感直发禁压缩 & useWebSocket 健康门控与 resync-required', async () => {
  const indexSrc = readFileSync(new URL('../../server/index.js', import.meta.url), 'utf8');
  assert.match(indexSrc, /maxPayload:\s*2\s*\*\s*1024\s*\*\s*1024/, 'server/index.js 须配置 2 MiB maxPayload');
  assert.match(indexSrc, /clientNoContextTakeover:\s*true/, 'server/index.js 须配置 clientNoContextTakeover: true');
  assert.match(indexSrc, /serverNoContextTakeover:\s*true/, 'server/index.js 须配置 serverNoContextTakeover: true');
  assert.match(indexSrc, /type:\s*'cu:grant-token'[\s\S]{0,80}\{\s*compress:\s*false\s*\}/, 'cu:grant-token 须禁压缩');
  assert.match(indexSrc, /type:\s*'subsession-proposals:token'[\s\S]{0,80}\{\s*compress:\s*false\s*\}/, 'subsession-proposals:token 须禁压缩');
  assert.match(indexSrc, /type:\s*'auth:ok'[\s\S]{0,40}\{\s*compress:\s*false\s*\}/, 'auth:ok 须禁压缩');
  assert.match(indexSrc, /import\s*\{[^}]*\bsendToClient\b[^}]*\}\s*from\s*'\.\/broadcast\.js'/, 'server/index.js 须从 broadcast.js 导入 sendToClient');
  assert.match(indexSrc, /msg\?\.type === 'ping'[\s\S]{0,80}sendToClient\(ws,\s*\{\s*type:\s*'pong'\s*\}\)/, '应用层 ping 响应须经 sendToClient 走高优与背压断连门禁');

  const hookSrc = readFileSync(new URL('../../client/src/hooks/useWebSocket.js', import.meta.url), 'utf8');
  assert.match(
    hookSrc,
    /export function useWebSocket\((?:\{\s*enabled\s*=\s*true\s*,\s*authEpoch\s*=\s*0\s*\}\s*=\s*\{\})?\)/,
    'useWebSocket() 须保持无参或 M2 合法可选参数签名',
  );
  assert.match(hookSrc, /WS_PONG_FAST_CHECK_MS\s*=\s*8_000/, '须配置 8000ms pong 快检');
  assert.match(hookSrc, /WS_HEALTHY_LAST_MSG_MS\s*=\s*35_000/, '须配置 35000ms 健康入站窗口');
  assert.match(hookSrc, /WS_RESYNC_THROTTLE_MS\s*=\s*3_000/, '须配置 >=3000ms resync-required 节流');
  assert.match(hookSrc, /case 'resync-required':/, '须处理 resync-required 信号帧');
  assert.match(hookSrc, /if \(!wsHealthy\)\s*\{\s*refetchPendingPermissions\(\);/, '仅不健康态在 25s 心跳执行兜底轮询');
});

// 11. 单连接高优发送 sendToClient（pong）走 4 MiB 水位 2 暂停与 8 MiB 硬断连红线，不绕过背压门禁
await check('11. sendToClient(ws, { type: "pong" }) 受 4 MiB 水位 2 暂停、16ms 复查唤醒与 8 MiB 硬红线强断保护', async () => {
  const wsSlow = makeMockWs({ bufferedAmount: HIGH_WATERMARK_BYTES });
  const wsHealthy = makeMockWs({ bufferedAmount: 0 });
  clients.add(wsSlow);
  clients.add(wsHealthy);
  try {
    // 11a: bufferedAmount >= 4 MiB 时 pong 进入 high 队列并挂 16ms 复查，不越权直写 socket
    sendToClient(wsSlow, { type: 'pong' });
    assert.equal(wsSlow.sent.length, 0, 'bufferedAmount >= 4 MiB 时 pong 必须暂停直写并入 high 队列');
    const stMid = _getClientQueueStatsForTest(wsSlow);
    assert.equal(stMid.highCount, 1);
    assert.equal(stMid.hasTimer, true);

    // 11b: 模拟慢连接持续发 ping 导致 bufferedAmount + highBytes 逼近并突破 8 MiB -> 立即 terminate()
    wsSlow.bufferedAmount = HARD_BACKPRESSURE_LIMIT_BYTES - 20;
    sendToClient(wsSlow, { type: 'pong' });
    assert.equal(wsSlow.terminated, true, 'pong 累计突破 8 MiB 硬红线时必须立即调用 terminate() 强断');
    assert.equal(clients.has(wsSlow), false, '强断后必须从 clients 摘除');
    assert.equal(_getClientQueueStatsForTest(wsSlow), null, '强断后必须清理队列状态');

    // 健康连接单发 pong 零延迟直达，不受慢连接强断影响
    sendToClient(wsHealthy, { type: 'pong' });
    assert.equal(wsHealthy.terminated, false);
    assert.equal(wsHealthy.sent.length, 1);
    assert.equal(wsHealthy.sent[0].json.type, 'pong');
  } finally {
    clients.delete(wsSlow);
    clients.delete(wsHealthy);
    cleanupClientQueueState(wsSlow);
    cleanupClientQueueState(wsHealthy);
  }
});

console.log(`PASS check-r398-m5-ws-priority (${passed} checks)`);
