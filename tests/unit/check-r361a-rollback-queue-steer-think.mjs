#!/usr/bin/env node
// r361a-rollback-queue-steer-think 白盒单元测试
// 覆盖四大核心能力（P0-ROLLBACK-01 / P0-QUEUE-01 / P0-STEER-01 / P0-THINK-01）：
//   1. session-branch: normUuid 空串防护、droppedPromptUuids 全形态与歧义、fold 父链上溯/多未回答工具/压缩边界/孤儿断链；
//   2. session-history & historyOps: compact-segment 拒绝已并入锚点（含大小写）、错误码拆分与重试文案；
//   3. prefs & local-only-gate & steerQueue & sessionStore: busy-send-mode 枚举/动态 homedir/跨 HOME 缓存隔离/BOM/门禁/6 类本地命令/双序号乱序防护；
//   4. messageAnchor & reattachTail & liveInspect: isSameMessage 哨兵排除与大小写全等交集、tool_use 防早隐与仅活跃轮去重、early_overflow 降级展开与防双份渲染。
// 运行：node tests/unit/check-r361a-rollback-queue-steer-think.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r361a-unit-')));
const homeA = path.join(tmpRoot, 'home-a');
const homeB = path.join(tmpRoot, 'home-b');
fs.mkdirSync(homeA, { recursive: true });
fs.mkdirSync(homeB, { recursive: true });
process.env.HOME = homeA;
process.env.USERPROFILE = homeA;
process.env.CLAUDE_CONFIG_DIR = path.join(homeA, '.claude');
process.env.CGUI_DISABLE_FILE_WATCHER = '1';

const memStorage = new Map();
globalThis.localStorage = {
  get length() { return memStorage.size; },
  key: (i) => [...memStorage.keys()][i] ?? null,
  getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
  setItem: (k, v) => { memStorage.set(k, String(v)); },
  removeItem: (k) => { memStorage.delete(k); },
  clear: () => memStorage.clear(),
};

const br = await import('../../server/utils/session-branch.js');
const hist = await import('../../server/routes/session-history.js');
const prefsMod = await import('../../server/routes/prefs.js');
const gate = await import('../../server/services/local-only-gate.js');
const historyOps = await import('../../client/src/utils/historyOps.js');
const anchorMod = await import('../../client/src/utils/messageAnchor.js');
const steerMod = await import('../../client/src/utils/steerQueue.js');
const tailMod = await import('../../client/src/utils/reattachTail.js');
const liveInspect = await import('../../client/src/utils/liveInspect.js');
const streamStatus = await import('../../client/src/utils/streamStatus.js');
const liveStatus = await import('../../client/src/utils/liveStatus.js');
const { useStore, readBusySendMode, BUSY_SEND_MODE_STORAGE_KEY } = await import('../../client/src/stores/sessionStore.js');

const rid = () => crypto.randomUUID();
let clock = Date.parse('2026-12-30T00:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();

function mkBuilders(sid) {
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: homeA, sessionId: sid, version: '2.1.358', gitBranch: '' };
  const asstRec = (uuid, parent, content, msgId) => ({ ...base, parentUuid: parent, type: 'assistant', uuid, timestamp: ts(), message: { id: msgId || `msg_${uuid}`, type: 'message', role: 'assistant', content } });
  return {
    user: (uuid, parent, content, extra = {}) => ({ ...base, parentUuid: parent, promptId: rid(), type: 'user', message: { role: 'user', content }, uuid, timestamp: ts(), ...extra }),
    asst: (uuid, parent, text, msgId) => asstRec(uuid, parent, [{ type: 'text', text }], msgId),
    tool: (uuid, parent, toolId, msgId) => asstRec(uuid, parent, [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'true' } }], msgId),
    result: (uuid, parent, toolId) => ({ ...base, parentUuid: parent, type: 'user', uuid, timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'ok' }] } }),
    hook: (uuid, parent) => ({ ...base, parentUuid: parent, type: 'attachment', uuid, timestamp: ts(), attachment: { type: 'hook_success', hookName: 'h' } }),
    queued: (uuid, parent, source, text) => ({ ...base, parentUuid: parent, type: 'attachment', uuid, timestamp: ts(), attachment: { type: 'queued_command', prompt: text, ...(source ? { source_uuid: source } : {}) } }),
    dropped: (uuid, parent, droppedIds) => ({ ...base, parentUuid: parent, type: 'user', rowSource: 'harness', uuid, timestamp: ts(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }, droppedPromptUuids: droppedIds }),
    boundary: (uuid) => ({ ...base, parentUuid: null, type: 'system', subtype: 'compact_boundary', uuid, timestamp: ts(), content: 'Conversation compacted', isMeta: false }),
    summary: (uuid, parent) => ({ ...base, parentUuid: parent, type: 'user', uuid, timestamp: ts(), isCompactSummary: true, message: { role: 'user', content: '摘要' } }),
  };
}
const crafted = (pairs) => pairs.map(([type, uuid, extra]) => ({ type, uuid, ...(extra || {}) }));

let passed = 0;
const failed = [];
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed.push(`${name}: ${err?.message || err}`);
    console.error(`  ✗ ${name}\n    ${String(err?.stack || err).split('\n').slice(0, 4).join('\n    ')}`);
  }
}

console.log('[1. P0-ROLLBACK-01: normUuid & droppedPromptUuids]');
await check('normUuid 空串防假阳性与大小写归一化', () => {
  assert.equal(br.normUuid('  AbC-123  '), 'abc-123');
  assert.equal(br.normUuid('   '), '');
  assert.equal(br.normUuid(null), '');
  const sid = rid(); const b = mkBuilders(sid); const [u1, a1] = [rid(), rid()];
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.dropped(rid(), a1, ['', '   '])];
  const sdk = crafted([['user', u1], ['assistant', a1]]);
  const r = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: '   ' } });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SESSION_NOT_FOUND');
});

await check('droppedPromptUuids 末尾/中间/多编号单宿主/大小写无关与连续双打断', () => {
  const sid = rid(); const b = mkBuilders(sid);
  const [u1, a1, hk1, d1, p2a, p2b, hk2, d2, p3, u4, a4] = Array.from({ length: 11 }, rid);
  const recs = [
    b.user(u1, null, '1'),
    b.asst(a1, u1, '1'),
    b.hook(hk1, a1),
    b.dropped(d1, hk1, [p2a, p2b]),
    b.hook(hk2, d1),
    b.dropped(d2, hk2, [p3]),
    b.user(u4, d2, '4'),
    b.asst(a4, u4, '4'),
  ];
  const sdk = crafted([['user', u1], ['assistant', a1], ['user', d1], ['user', d2], ['user', u4], ['assistant', a4]]);
  const r1 = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: p2b.toUpperCase() } });
  assert.equal(r1.ok, true);
  assert.equal(r1.kind, 'dropped');
  assert.equal(r1.targetUuid, d1);
  assert.equal(r1.forkAtUuid, a1);
  assert.equal(r1.validated, false);
  assert.equal(r1.dropsTurnUuid, null);

  const r2 = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: p3 } });
  assert.equal(r2.ok, true);
  assert.equal(r2.kind, 'dropped');
  assert.equal(r2.targetUuid, d2);
  assert.equal(r2.forkAtUuid, d1, '连续双打断回滚第 2 次应停在前一次打断宿主行 d1');
});

await check('droppedPromptUuids 首条转 first、/compact 后含/无摘要落点与压缩前/歧义/废弃分支拦截', () => {
  const sid = rid(); const b = mkBuilders(sid);
  // 首条被打断
  const [hk0, d0, p0] = [rid(), rid(), rid()];
  const rFirst = br.planNativeRewind({
    records: [b.hook(hk0, null), b.dropped(d0, hk0, [p0])],
    sdkMessages: crafted([['user', d0]]),
    params: { uuid: p0 },
  });
  assert.equal(rFirst.ok, true);
  assert.equal(rFirst.kind, 'first');
  assert.equal(rFirst.forkAtUuid, null);

  // /compact 后有摘要 & 无摘要
  const [u1, a1, cb, cs, hk1, d1, p1] = Array.from({ length: 7 }, rid);
  const recsWithSummary = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.boundary(cb), b.summary(cs, cb), b.hook(hk1, cs), b.dropped(d1, hk1, [p1])];
  const rCs = br.planNativeRewind({
    records: recsWithSummary,
    sdkMessages: crafted([['system', cb], ['user', cs], ['user', d1]]),
    params: { uuid: p1 },
  });
  assert.equal(rCs.ok, true);
  assert.equal(rCs.kind, 'dropped');
  assert.equal(rCs.forkAtUuid, cs);

  const recsNoSummary = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.boundary(cb), b.hook(hk1, cb), b.dropped(d1, hk1, [p1])];
  const rCb = br.planNativeRewind({
    records: recsNoSummary,
    sdkMessages: crafted([['system', cb], ['user', d1]]),
    params: { uuid: p1 },
  });
  assert.equal(rCb.ok, true);
  assert.equal(rCb.kind, 'dropped');
  assert.equal(rCb.forkAtUuid, cb);

  // 压缩前非首条 -> BEFORE_COMPACT；压缩后废弃分支 -> NOT_FOUND；双宿主重复 -> AMBIGUOUS
  const [dBefore, pBefore, dSide, pSide, dDup1, dDup2, pDup] = Array.from({ length: 7 }, rid);
  const recsEdge = [
    b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.dropped(dBefore, a1, [pBefore]),
    b.boundary(cb), b.summary(cs, cb),
    b.dropped(dSide, cs, [pSide]),
    b.dropped(dDup1, cs, [pDup]), b.dropped(dDup2, dDup1, [pDup]),
  ];
  const sdkEdge = crafted([['system', cb], ['user', cs], ['user', dDup1], ['user', dDup2]]);
  assert.equal(br.planNativeRewind({ records: recsEdge, sdkMessages: sdkEdge, params: { uuid: pBefore } }).code, 'SESSION_REWIND_BEFORE_COMPACT');
  assert.equal(br.planNativeRewind({ records: recsEdge, sdkMessages: sdkEdge, params: { uuid: pSide } }).code, 'SESSION_NOT_FOUND');
  assert.equal(br.planNativeRewind({ records: recsEdge, sdkMessages: sdkEdge, params: { uuid: pDup } }).code, 'SESSION_ANCHOR_AMBIGUOUS');
});

console.log('[2. P0-STEER-01: fold 回溯、未回答工具无限上溯与 compact-segment 拒绝]');
await check('fold 越过 hook_success、连续并入保留前条、连续多条未回答 tool_use 无限上溯与防环', () => {
  const sid = rid(); const b = mkBuilders(sid);
  const [u1, t1, hk1, t2, hk2, att1, s1, att2, s2, a2] = Array.from({ length: 10 }, rid);
  const recs = [
    b.user(u1, null, '1'),
    b.tool(t1, u1, 'tu_1'),
    b.hook(hk1, t1),
    b.tool(t2, hk1, 'tu_2'),
    b.hook(hk2, t2),
    b.queued(att1, hk2, s1, '并入1'),
    b.queued(att2, att1, s2, '并入2'),
    b.asst(a2, att2, '答'),
  ];
  const sdk = crafted([
    ['user', u1], ['assistant', t1], ['assistant', t2],
    ['user', s1, { isQueuedCommand: true }],
    ['user', s2, { isQueuedCommand: true }],
    ['assistant', a2],
  ]);
  // 回滚第 2 条并入 s2（大写）-> 停在前条并入 att1，保留 s1
  const rS2 = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: s2.toUpperCase() } });
  assert.equal(rS2.ok, true);
  assert.equal(rS2.kind, 'fold');
  assert.equal(rS2.forkAtUuid, att1);
  // 回滚第 1 条并入 s1 -> 跳过 hk2、t2(未回答)、hk1、t1(未回答) 一直退到 u1
  const rS1 = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: s1 } });
  assert.equal(rS1.ok, true);
  assert.equal(rS1.kind, 'fold');
  assert.equal(rS1.forkAtUuid, u1);
  // 直接断链孤儿 null -> 404 SESSION_NOT_FOUND
  const orphan = { ...b.queued(rid(), null, rid(), '孤儿'), parentUuid: null };
  const rOrphan = br.planNativeRewind({
    records: [b.user(u1, null, '1'), orphan],
    sdkMessages: crafted([['user', u1], ['user', orphan.attachment.source_uuid, { isQueuedCommand: true }]]),
    params: { uuid: orphan.attachment.source_uuid },
  });
  assert.equal(rOrphan.code, 'SESSION_NOT_FOUND');
});

await check('compact-segment 拒绝已并入消息（uuid 与 source_uuid 大小写变体均返 400）', () => {
  const sid = rid(); const b = mkBuilders(sid);
  const [u1, a1, att, s1, a2] = Array.from({ length: 5 }, rid);
  const raw = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.queued(att, a1, s1, '并入'), b.asst(a2, att, '2')]
    .map((x) => JSON.stringify(x)).join('\n') + '\n';
  for (const id of [att, att.toUpperCase(), s1, s1.toUpperCase()]) {
    const out = hist.applyHistoryOp('compact-segment', raw, { uuid: id, direction: 'before', model: '' }, { summary: '一段足够长的测试摘要内容用于覆盖校验流程' });
    assert.equal(out.ok, false);
    assert.equal(out.status, 400);
    assert.equal(out.code, 'SESSION_INVALID_INPUT');
  }
});

await check('historyOps cancelQueuedFor 含 dropped，trimFailureReason 区分新码', () => {
  assert.equal(historyOps.cancelQueuedFor({ report: { target: 'dropped' } }), true);
  assert.equal(historyOps.cancelQueuedFor({ report: { target: 'absent' } }), false);
  assert.ok(historyOps.TRIM_RETRY_CODES.includes('SESSION_MESSAGE_STARTED_UNPERSISTED'));
  assert.equal(
    historyOps.trimFailureReason({ code: 'SESSION_MESSAGE_STARTED_UNPERSISTED', error: 'x' }),
    '原因：命令行已开始处理这条消息，但会话记录中尚未落盘。请稍等几秒或刷新会话后再试。',
  );
});

console.log('[3. P0-QUEUE-01: prefs、动态 homedir、门禁、本地命令与 store 乱序防护]');
await check('prefs busySendMode 枚举、动态 homedir 切换与跨 HOME 缓存隔离、BOM 解析', async () => {
  assert.equal(prefsMod.normalizeBusySendMode('steer'), 'steer');
  assert.equal(prefsMod.normalizeBusySendMode('queue'), 'queue');
  assert.equal(prefsMod.normalizeBusySendMode('bad'), 'queue');
  assert.equal(prefsMod.readBusySendModeSync(), 'queue');

  await prefsMod.updatePrefs((p) => { p.busySendMode = 'steer'; p.stallTimeout = '20m'; p.subagentSpawnApproval = true; });
  assert.equal(prefsMod.readBusySendModeSync(), 'steer');
  assert.equal(prefsMod.readStallTimeoutSync(), '20m');
  assert.equal(prefsMod.readSubagentSpawnApprovalSync(), true);

  // 同进程切换 HOME -> B 目录未配置，不得读到 A 目录缓存
  process.env.HOME = homeB;
  process.env.USERPROFILE = homeB;
  assert.equal(prefsMod.readBusySendModeSync(), 'queue');
  assert.equal(prefsMod.readStallTimeoutSync(), '5m');
  assert.equal(prefsMod.readSubagentSpawnApprovalSync(), false);

  // UTF-8 BOM 合法解析
  const dirB = path.join(homeB, '.claude-gui');
  fs.mkdirSync(dirB, { recursive: true });
  fs.writeFileSync(path.join(dirB, 'prefs.json'), '\uFEFF' + JSON.stringify({ busySendMode: 'steer' }), 'utf8');
  assert.equal(prefsMod.readBusySendModeSync(), 'steer');
  process.env.HOME = homeA;
  process.env.USERPROFILE = homeA;
});

await check('local-only-gate 公网受限两档只读放行 GET、双检拦截 PUT 403', () => {
  assert.equal(gate.isTunnelRestrictedReq, gate.isTunnelRestrictedRead);
  for (const profile of ['standard', 'readonly-approve']) {
    assert.equal(gate.evaluateManagedTunnelPolicy(profile, 'GET', '/api/prefs/busy-send-mode').allowed, true, `${profile} GET 放行`);
    const put = gate.evaluateManagedTunnelPolicy(profile, 'PUT', '/api/prefs/busy-send-mode');
    assert.equal(put.allowed, false, `${profile} PUT 拦截`);
    assert.equal(put.code, 'TUNNEL_SCOPE_RESTRICTED');
  }
});

await check('steerQueue 6 类本地命令识别与 resolveBusyEnterAction 全路径', () => {
  for (const cmd of [' /COMPACT', '/clear', '/btw 问题', '/side 支线', '/rc', '/remote-control', 'remote-control']) {
    assert.equal(steerMod.isLocalOnlyCommand(cmd), true, `应识别为本地命令: ${cmd}`);
    assert.deepEqual(
      steerMod.resolveBusyEnterAction({ isStreaming: true, busySendMode: 'steer', modKey: false, text: cmd, canSteer: true }),
      { steer: false, fallbackToQueue: false },
    );
  }
  assert.equal(steerMod.isLocalOnlyCommand('/sidekick'), false);
  assert.deepEqual(
    steerMod.resolveBusyEnterAction({ isStreaming: true, busySendMode: 'queue', modKey: false, text: 'hello', canSteer: true }),
    { steer: false, fallbackToQueue: false },
  );
  assert.deepEqual(
    steerMod.resolveBusyEnterAction({ isStreaming: true, busySendMode: 'queue', modKey: true, text: 'hello', canSteer: true }),
    { steer: true, fallbackToQueue: false },
  );
  assert.deepEqual(
    steerMod.resolveBusyEnterAction({ isStreaming: true, busySendMode: 'steer', modKey: false, text: 'hello', canSteer: true }),
    { steer: true, fallbackToQueue: false },
  );
  assert.deepEqual(
    steerMod.resolveBusyEnterAction({ isStreaming: true, busySendMode: 'steer', modKey: true, text: 'hello', canSteer: true }),
    { steer: false, fallbackToQueue: false },
  );
  assert.deepEqual(
    steerMod.resolveBusyEnterAction({ isStreaming: true, busySendMode: 'steer', modKey: false, text: 'hello', canSteer: false }),
    { steer: false, fallbackToQueue: true },
  );
  assert.deepEqual(
    steerMod.resolveBusyEnterAction({ isStreaming: true, busySendMode: 'steer', modKey: false, editingResend: true, text: 'hello', canSteer: true }),
    { steer: false, fallbackToQueue: false },
  );
});

await check('sessionStore busySendMode 纯读不写盘、双序号并发乱序防护与在途 PUT 后补拉', async () => {
  memStorage.clear();
  assert.equal(readBusySendMode(), 'queue');
  assert.equal(memStorage.has(BUSY_SEND_MODE_STORAGE_KEY), false, '纯读不得往空存储写默认值');

  const resolvers = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => new Promise((resolve) => {
    resolvers.push({ url, method: init.method || 'GET', body: init.body, resolve });
  });
  try {
    // 并发两次 GET，先发的晚返回不得覆写后发
    const g1 = useStore.getState().hydrateBusySendMode();
    const g2 = useStore.getState().hydrateBusySendMode();
    assert.equal(resolvers.length, 2);
    resolvers[1].resolve({ ok: true, status: 200, json: async () => ({ ok: true, value: 'steer' }) });
    await g2;
    assert.equal(useStore.getState().busySendMode, 'steer');
    resolvers[0].resolve({ ok: true, status: 200, json: async () => ({ ok: true, value: 'queue' }) });
    await g1;
    assert.equal(useStore.getState().busySendMode, 'steer', '慢 GET 不得覆写最新值');

    // 在途 PUT 期间触发 hydrate 不吞，并在 PUT 完成后自动补拉；且 WS 先于 HTTP 200 到达时不报失败
    resolvers.length = 0;
    const pPut = useStore.getState().setBusySendMode('queue');
    await useStore.getState().hydrateBusySendMode(); // 在途写期间排队标记 pending
    assert.equal(resolvers.length, 1, '在途 PUT 期间暂缓发 GET');
    useStore.getState().applyRemoteBusySendMode('queue'); // 模拟 WS 广播先到
    resolvers[0].resolve({ ok: true, status: 200, json: async () => ({ ok: true, value: 'queue' }) });
    const putRes = await pPut;
    assert.equal(putRes.ok, true);
    assert.equal(useStore.getState().busySendMode, 'queue');
    // finally 触发的补拉 GET 应已发出
    assert.equal(resolvers.length, 2, '在途 PUT 完成后自动补拉 hydrate');
    resolvers[1].resolve({ ok: true, status: 200, json: async () => ({ ok: true, value: 'queue' }) });
  } finally {
    globalThis.fetch = origFetch;
  }
});

console.log('[4. P0-STEER-01 & P0-THINK-01: isSameMessage、reattachTail 与 liveInspect]');
await check('isSameMessage 大小写全等交集与哨兵排除', () => {
  const id = rid();
  assert.equal(anchorMod.isSameMessage({ uuid: 'att-1', steerUuid: id.toUpperCase() }, { uuid: ` ${id} ` }), true);
  assert.equal(anchorMod.isSameMessage({ uuid: 'streaming' }, { uuid: 'streaming' }), false, '渲染哨兵不同引用不判同条');
  assert.equal(anchorMod.isSameMessage({ uuid: 'streaming-0' }, { uuid: 'streaming-0' }), false);
  assert.equal(anchorMod.isSameMessage({ uuid: 'reattach-tail' }, { uuid: 'reattach-tail' }), false);
  assert.equal(anchorMod.isSameMessage({ uuid: '' }, { uuid: '' }), false);
});

await check('reattachTail 放行带 name 的 tool_use、防早隐且仅当前活跃轮次去重（不误杀跨轮 call_0）', () => {
  const oldTurn = {
    type: 'turn',
    uuid: 't-old',
    blocks: [{ type: 'tool_use', toolCall: { id: 'call_0', name: 'Read', input: {} } }],
  };
  const hist1 = [
    { type: 'user', uuid: 'u1', text: '旧问题' },
    oldTurn,
    { type: 'user', uuid: 'u2', text: '新问题' },
  ];
  const tail = tailMod.makeReattachTail('s1');
  const live = [{ type: 'tool_use', toolCall: { id: 'call_0', name: 'Bash', input: { command: 'ls' } } }];
  // 旧轮有同名 call_0，但当前轮还没有 -> 绝不误杀
  const vis1 = tailMod.visibleTailBlocks(tail, live, hist1);
  assert.equal(vis1.length, 1);
  assert.equal(vis1[0].type, 'tool_use');
  // 新引用历史刷新尚未包含本轮 call_0 -> 运行中工具不被早隐
  const vis2 = tailMod.visibleTailBlocks(tail, live, [...hist1]);
  assert.equal(vis2.length, 1);
  // 当前轮落盘包含 call_0 -> 同帧去重退场
  const hist2 = [...hist1, { type: 'turn', uuid: 't-new', blocks: [{ type: 'tool_use', toolCall: { id: 'call_0', name: 'Bash' } }] }];
  const vis3 = tailMod.visibleTailBlocks(tail, live, hist2);
  assert.equal(vis3.length, 0);
});

await check('liveInspect 防双份判定、空思考防注入、并入 legacySlice 与重接历史双去重', () => {
  // 无并入 legacy 思考/工具 -> TurnBubble 已渲染，底部不双份
  assert.equal(liveInspect.hasRenderedLiveWorkGroup({ streamingThinking: '思考中' }), true);
  assert.equal(liveInspect.hasRenderedLiveWorkGroup({ streamingThinking: '思考中', chatMode: true }), false);
  // 有并入且末段无 group -> 上方未渲染过程组，允许底部展开
  assert.equal(liveInspect.hasRenderedLiveWorkGroup({
    liveSteerSegments: [{ blocks: [{ type: 'thinking', content: '旧' }], steer: { steerId: 's1' } }, { blocks: [{ type: 'text', content: '   ' }], steer: null }],
    streamingThinking: '旧+新',
  }), false);

  // 并入后缺 legacySlice 不崩、空白思考不注入
  assert.deepEqual(liveInspect.collectInspectableLiveItems({ segBlocks: [], legacySlice: null }), []);
  assert.deepEqual(liveInspect.collectInspectableLiveItems({ segBlocks: [], legacySlice: { thinking: '   ', toolCalls: [] } }), []);
  const steerItems = liveInspect.collectInspectableLiveItems({
    segBlocks: [],
    legacySlice: { thinking: '新思考', toolCalls: [{ id: 't_new', name: 'Read' }] },
  });
  assert.equal(steerItems.length, 2);

  // 重接降级（early_overflow）按 historyIndex 去重历史已有思考与活跃轮工具
  const hIdx = tailMod.tailHistoryIndex([
    { type: 'user', uuid: 'u1', text: 'go' },
    { type: 'turn', uuid: 'tr1', blocks: [{ type: 'thinking', content: '已有思考' }, { type: 'tool_use', toolCall: { id: 'tu_done', name: 'Bash' } }] },
  ]);
  const deduped = liveInspect.collectInspectableLiveItems({
    blocks: [
      { type: 'thinking', content: '已有思考' },
      { type: 'thinking', content: '新增思考' },
      { type: 'tool_use', toolCall: { id: 'tu_done', name: 'Bash' } },
      { type: 'tool_use', toolCall: { id: 'tu_live', name: 'Read' } },
    ],
    segBlocks: null,
    historyIndex: hIdx,
  });
  assert.deepEqual(deduped.map((x) => (x.type === 'thinking' ? x.content : x.toolCall.id)), ['新增思考', 'tu_live']);
});

await check('session-branch: sdkMessages 含 stop_hook_summary(system) 时 fold 回溯越过它落回 tool_result', () => {
  const u1 = rid();
  const tu = rid();
  const tr = rid();
  const sh = rid();
  const hk = rid();
  const att = rid();
  const src = rid();
  const a2 = rid();
  const records = [
    { type: 'user', uuid: u1, parentUuid: null, message: { role: 'user', content: '主提问' } },
    { type: 'assistant', uuid: tu, parentUuid: u1, message: { id: 'm_tu', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] } },
    { type: 'user', uuid: tr, parentUuid: tu, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } },
    { type: 'system', subtype: 'stop_hook_summary', uuid: sh, parentUuid: tr },
    { type: 'attachment', uuid: hk, parentUuid: sh, attachment: { type: 'hook_success' } },
    { type: 'attachment', uuid: att, parentUuid: hk, attachment: { type: 'queued_command', source_uuid: src, prompt: '并入' } },
    { type: 'assistant', uuid: a2, parentUuid: att, message: { id: 'm_a2', role: 'assistant', content: [{ type: 'text', text: '答' }] } },
  ];
  // 模拟 includeSystemMessages: true 的 sdkMessages（包含 stop_hook_summary）
  const sdkMessages = [
    { type: 'user', uuid: u1 },
    { type: 'assistant', uuid: tu },
    { type: 'user', uuid: tr },
    { type: 'system', subtype: 'stop_hook_summary', uuid: sh },
    { type: 'user', uuid: src, isQueuedCommand: true },
    { type: 'assistant', uuid: a2 },
  ];
  const p = br.planNativeRewind({ records, sdkMessages, params: { uuid: src.toUpperCase() } });
  assert.equal(p.ok, true);
  assert.equal(p.kind, 'fold');
  assert.equal(p.forkAtUuid, tr, '须越过 system/stop_hook_summary 落在 tool_result 上');
});

await check('streamStatus & liveStatus: 尾部纯空白 text 块不切断 WorkGroup 也不误判正文输出', () => {
  const blocks = [
    { type: 'thinking', content: '思考中' },
    { type: 'tool_use', toolCall: { id: 't1', name: 'Read', input: { file_path: 'a.txt' } } },
    { type: 'text', content: '   \n\t  ' },
  ];
  const segs = streamStatus.groupCoworkBlocks(blocks);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].kind, 'group');
  assert.equal(streamStatus.tailBlockInfo(blocks).lastType, 'tool');
  assert.equal(liveStatus.isLiveLineHostedByGroup({ blocks, stopping: false, compacting: false, chatMode: false }), true);
});

await check('liveInspect steerAnchor 状态机：发送前预锚定 + SSE 吸收点冻结 + 晚到 HTTP 绝不覆写 + 主提问零污染', () => {
  const state = { anchors: {}, offsets: {}, frozen: new Set() };
  const s1 = 'AAAAAAAA-1111-4111-8111-111111111111';
  const s2 = 'bbbbbbbb-2222-4222-8222-222222222222';
  const mainPrompt = 'cccccccc-3333-4333-8333-333333333333';

  // 1) 发送前（早于 fetch）同步写入预锚点（此时前段已有 2 块）
  assert.equal(
    liveInspect.recordProvisionalSteerAnchor(state, s1, {
      blocksLen: 2,
      thinking: '前段旧思考',
      toolCalls: [{ id: 'tool_pre' }],
    }),
    true,
  );
  assert.equal(state.anchors[s1.toLowerCase()], 2);
  assert.equal(state.offsets[s1.toLowerCase()].thinkingSnapshot, '前段旧思考');
  assert.equal(state.offsets[s1.toLowerCase()].toolIds.has('tool_pre'), true);

  // 2) 在吸收前前段又产出 1 块（blocksLen=3），SSE system/status(user_message_uuids) 在新块之前精确落定并冻结
  assert.equal(
    liveInspect.freezeSteerAnchorAtStreamPoint(state, s1.toLowerCase(), {
      blocksLen: 3,
      thinking: '前段旧思考+补充',
      toolCalls: [{ id: 'tool_pre' }, { id: 'tool_pre2' }],
    }),
    true,
  );
  assert.equal(state.anchors[s1.toLowerCase()], 3);
  assert.equal(state.frozen.has(s1.toLowerCase()), true);

  // 3) 晚到的 HTTP 200 返回时，并入后的新思考与新工具已入流（blocksLen=5），绝不得覆写已冻结切口与偏移
  assert.equal(
    liveInspect.recordProvisionalSteerAnchor(state, s1, {
      blocksLen: 5,
      thinking: '前段旧思考+补充+并入后新思考',
      toolCalls: [{ id: 'tool_pre' }, { id: 'tool_pre2' }, { id: 'tool_post' }],
    }),
    false,
  );
  assert.equal(state.anchors[s1.toLowerCase()], 3);
  assert.equal(state.offsets[s1.toLowerCase()].toolIds.has('tool_post'), false);

  // 4) SSE 重复或再次收到同 uuid 幂等不改写；主提问 uuid 不在 knownSteerIds 内绝不污染锚点
  assert.equal(
    liveInspect.freezeSteerAnchorAtStreamPoint(state, s1, { blocksLen: 6, thinking: 'x', toolCalls: [] }),
    false,
  );
  assert.equal(
    liveInspect.freezeSteerAnchorAtStreamPoint(state, mainPrompt, { blocksLen: 0, thinking: '', toolCalls: [] }, {
      knownSteerIds: new Set([s1.toLowerCase()]),
    }),
    false,
  );
  assert.equal(Object.hasOwn(state.anchors, mainPrompt), false);

  // 5) 连续第二条并入在第一条吸收后的新块末尾（blocksLen=5）预锚定；若失败退回则仅清未冻结项、不动已冻结 s1
  assert.equal(liveInspect.recordProvisionalSteerAnchor(state, s2, { blocksLen: 5, thinking: '段2思考', toolCalls: [{ id: 'tool_post' }] }), true);
  assert.equal(state.anchors[s2], 5);
  assert.equal(liveInspect.clearUnfrozenSteerAnchor(state, s1), false);
  assert.equal(state.anchors[s1.toLowerCase()], 3);
  assert.equal(liveInspect.clearUnfrozenSteerAnchor(state, s2), true);
  assert.equal(Object.hasOwn(state.anchors, s2), false);
});

await check('chat.js createSseTailFlusher：防抖合并 burst 并在静默期发出标准注释尾冲刷、关流零泄漏', async () => {
  const chatMod = await import('../../server/routes/chat.js');
  assert.equal(typeof chatMod.createSseTailFlusher, 'function');
  let nextId = 1;
  const scheduled = new Map();
  let writes = 0;
  let allowWrite = true;
  const flusher = chatMod.createSseTailFlusher(
    () => {
      writes += 1;
      return allowWrite;
    },
    {
      delaysMs: [40, 250],
      setTimer: (fn, ms) => {
        const id = nextId++;
        scheduled.set(id, { fn, ms });
        return id;
      },
      clearTimer: (id) => {
        scheduled.delete(id);
      },
    },
  );
  // 模拟 WebKit 触发场景：seq 11/12/13 三帧 burst 连续写入，防抖只保留最后一组 [40, 250]
  flusher.onDataWritten();
  flusher.onDataWritten();
  flusher.onDataWritten();
  assert.equal(flusher.pendingCount(), 2);
  assert.deepEqual([...scheduled.values()].map((x) => x.ms), [40, 250]);

  // 触发 40ms 第一级尾冲刷
  const [firstId, firstEntry] = [...scheduled.entries()][0];
  scheduled.delete(firstId);
  firstEntry.fn();
  assert.equal(writes, 1);
  assert.equal(scheduled.size, 1);
  assert.equal(flusher.pendingCount(), 1);

  // 对端关闭（writeComment 返回 false）时立即取消后续 250ms 级联冲刷
  flusher.onDataWritten();
  assert.equal(flusher.pendingCount(), 2);
  allowWrite = false;
  const [nextTimerId, nextFirst] = [...scheduled.entries()][0];
  scheduled.delete(nextTimerId);
  nextFirst.fn();
  assert.equal(flusher.pendingCount(), 0);
  assert.equal(scheduled.size, 0);

  // 显式 cancel 零定时器残留
  allowWrite = true;
  flusher.onDataWritten();
  assert.equal(flusher.pendingCount(), 2);
  flusher.cancel();
  assert.equal(flusher.pendingCount(), 0);

  // 同时校验 App.jsx 源码保留 content_block_start 初始入参与 assistant 快照无条件回填 orderedBlocks
  const appSrc = fs.readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  assert.match(appSrc, /const initInput = \(cb\.input && typeof cb\.input === 'object' && !Array\.isArray\(cb\.input\)\) \? \{ \.\.\.cb\.input \} : \{\};/);
  assert.match(appSrc, /if \(block\.id && block\.input && typeof block\.input === 'object'\) \{\s*let oi = -1;/);
});

console.log('[5. R1 审计返修回归：大小写透传、账本/撤回兼容、滑窗防双写、动态重试体、锚点隔离、compact-segment 与队列后序]');
await check('file-rewind: 大写 messageUuid 透传磁盘原始 diskUuid 给下游执行者且拒绝非提问行', async () => {
  const { createFileRewindRouter } = await import('../../server/routes/file-rewind.js');
  const expressMod = await import('express');
  const httpMod = await import('node:http');
  const cfgDir = path.join(tmpRoot, 'fr-cfg');
  const sid = rid();
  const ph = 'proj-r361a-case';
  const sessDir = path.join(cfgDir, 'projects', ph);
  fs.mkdirSync(sessDir, { recursive: true });
  const diskPromptUuid = rid();
  const asstUuid = rid();
  const b = mkBuilders(sid);
  const recs = [
    b.user(diskPromptUuid, null, '原始提问'),
    b.asst(asstUuid, diskPromptUuid, '原始回复'),
  ];
  fs.writeFileSync(path.join(sessDir, `${sid}.jsonl`), recs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const seenLive = [];
  const app = expressMod.default();
  app.use(expressMod.default.json());
  app.use('/api', createFileRewindRouter({
    configDir: () => cfgDir,
    withSessionOp: async (_file, _op, fn) => fn(),
    liveRewind: async (_sid, msgUuid, opts) => {
      seenLive.push({ msgUuid, opts });
      return { ok: true, result: { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 } };
    },
  }));
  const server = httpMod.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const res1 = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid.toUpperCase()}/rewind-files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectHash: ph, messageUuid: diskPromptUuid.toUpperCase(), dryRun: true }),
    });
    const d1 = await res1.json();
    assert.equal(res1.status, 200, JSON.stringify(d1));
    assert.equal(seenLive.length, 1);
    assert.equal(seenLive[0].msgUuid, diskPromptUuid, '必须透传落盘原始 diskUuid 而非大写入参');

    const res2 = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/rewind-files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectHash: ph, messageUuid: asstUuid.toUpperCase(), dryRun: true }),
    });
    const d2 = await res2.json();
    assert.equal(res2.status, 404);
    assert.equal(d2.code, 'MESSAGE_NOT_FOUND');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

await check('handoff-ledger: 大写 UUID 命中账本 started / 按原键取消队列 / beforeHandoff 真实落撤回表', async () => {
  const lg = await import('../../server/services/handoff-ledger.js');
  const ma = await import('../../server/utils/message-anchor.js');
  lg.__resetHandoffLedger();
  ma.__resetMessageWithdrawals();
  const sid = rid();
  const uStarted = rid();
  const uQueued = rid();
  const uBefore = rid();
  const cancelledIds = [];
  lg.registerSlot('p-case', {
    sessionId: sid,
    cancel: async (id) => { cancelledIds.push(id); return true; },
  });
  assert.equal(lg.beginHandoff(uStarted, { sessionId: sid, procId: 'p-case' }), true);
  lg.noteLifecycle({ type: 'command_lifecycle', command_uuid: uStarted, state: 'started' });
  assert.equal(lg.handoffStateOf(uStarted.toUpperCase()).known, true);
  assert.equal(lg.handoffVerdictOf(uStarted.toUpperCase()), 'started');
  const wStarted = await lg.withdrawUuids(sid, [uStarted.toUpperCase()]);
  assert.equal(wStarted.started.length, 1);
  assert.equal(wStarted.beforeHandoff.length, 0);

  assert.equal(lg.beginHandoff(uQueued, { sessionId: sid, procId: 'p-case' }), true);
  const wQueued = await lg.withdrawUuids(sid, [uQueued.toUpperCase()]);
  assert.equal(wQueued.cancelled.length, 1);
  assert.deepEqual(cancelledIds, [uQueued], '调用 CLI cancel 必须传递账本原始键');
  assert.equal(ma.isMessageWithdrawn(uQueued), true, '撤回后小写标准键必须登记进撤回表');

  const wBefore = await lg.withdrawUuids(sid, [uBefore.toUpperCase()]);
  assert.equal(wBefore.beforeHandoff.length, 1);
  assert.equal(ma.isMessageWithdrawn(uBefore), true, 'beforeHandoff 大写 UUID 须真实登记小写撤回键');
  assert.equal(lg.beginHandoff(uBefore, { sessionId: sid, procId: 'p-case' }), false, '已撤回编号不可再次推入');
  lg.__resetHandoffLedger();
  ma.__resetMessageWithdrawals();
});

await check('chat.js pushEarlyLine 严格互斥滑窗零双写 + replayEventLog 清空 earlyOverflowed', async () => {
  const chatMod = await import('../../server/routes/chat.js');
  const slot = { earlyLines: [], earlyOverflowed: false, eventLog: [] };
  for (let i = 1; i <= 5000; i += 1) chatMod.pushEarlyLine(slot, `L${i}`);
  assert.equal(slot.earlyOverflowed, false);
  assert.equal(slot.earlyLines.length, 5000);
  // 第 5001 帧触发溢出，严格仅追加 1 次（长度 5001 而非 5002）
  chatMod.pushEarlyLine(slot, 'L5001');
  assert.equal(slot.earlyOverflowed, true);
  assert.equal(slot.earlyLines.length, 5001);
  assert.equal(slot.earlyLines[4999], 'L5000');
  assert.equal(slot.earlyLines[5000], 'L5001');
  // 续写至 5512 触发批量摊销裁剪回 5000 且无任何重复
  for (let i = 5002; i <= 5512; i += 1) chatMod.pushEarlyLine(slot, `L${i}`);
  assert.equal(slot.earlyLines.length, 5000);
  assert.equal(slot.earlyLines[0], 'L513');
  assert.equal(slot.earlyLines[4999], 'L5512');
  assert.equal(new Set(slot.earlyLines).size, 5000);
  // replayEventLog 清空 earlyLines 时同步清 earlyOverflowed
  slot.eventLog.push({ seq: 1, line: '{"type":"x"}' });
  const got = [];
  chatMod.replayEventLog(slot, 0, (l) => got.push(l));
  assert.equal(got.length, 1);
  assert.equal(slot.earlyLines.length, 0);
  assert.equal(slot.earlyOverflowed, false);
});

await check('historyOps runHistoryOpSettled: 支持 () => body 与 getParams 在 onRetry 后读取最新 body', async () => {
  for (const mode of ['fn-param', 'getParams-opt']) {
    let body = { uuid: 'u-old', seenUuids: ['u-old'] };
    const received = [];
    const runOp = async (_sid, _op, p) => {
      received.push({ ...p, seenUuids: [...(p.seenUuids || [])] });
      return received.length === 1 ? { ok: false, code: 'SESSION_MESSAGE_STARTED_UNPERSISTED' } : { ok: true };
    };
    const onRetry = () => { body = { uuid: 'u-new', seenUuids: ['u-old', 'u-new'] }; };
    const res = mode === 'fn-param'
      ? await historyOps.runHistoryOpSettled('s1', 'trim', () => body, { runOp, onRetry, intervalMs: 1, maxMs: 500 })
      : await historyOps.runHistoryOpSettled('s1', 'trim', body, { runOp, onRetry, getParams: () => body, intervalMs: 1, maxMs: 500 });
    assert.equal(res.ok, true, mode);
    assert.deepEqual(received.map((x) => x.uuid), ['u-old', 'u-new'], mode);
    assert.deepEqual(received[1].seenUuids, ['u-old', 'u-new'], mode);
  }
});

await check('liveInspect cloneSteerLegacyOffsets 深克隆与原型隔离 + App.jsx 锚点清理守卫', () => {
  const src = Object.create(null);
  src.s1 = { thinkingSnapshot: 'abc', thinkingLen: 3, toolIds: new Set(['t1']), toolCount: 1 };
  const cloned = liveInspect.cloneSteerLegacyOffsets(src);
  assert.equal(Object.getPrototypeOf(cloned), null);
  cloned.s1.toolIds.add('t2');
  assert.equal(src.s1.toolIds.has('t2'), false, '修改克隆副本不得污染原 Set');
  const appSrc = fs.readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  assert.match(appSrc, /Object\.hasOwn\(steerLegacyOffsetRef\.current, lastCutId\)/);
  assert.match(appSrc, /steerLegacyOffsets:\s*cloneSteerLegacyOffsets\(steerLegacyOffsetRef\.current\)/);
  assert.match(appSrc, /steerFrozenIds:\s*\[\.\.\.steerAnchorFrozenRef\.current\]/);
});

await check('compact-segment 拒绝 droppedPromptUuids 宿主行、内部被丢弃编号与非提问记录（400）', () => {
  const sid = rid();
  const b = mkBuilders(sid);
  const [u1, a1, dHost, pDrop, u2, a2] = Array.from({ length: 6 }, rid);
  const recs = [
    b.user(u1, null, '有效提问1'),
    b.asst(a1, u1, '回复1'),
    b.dropped(dHost, a1, [pDrop]),
    b.user(u2, dHost, '有效提问2'),
    b.asst(a2, u2, '回复2'),
  ];
  const raw = recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const summary = '一段足够长的测试摘要内容用于验证边界拦截逻辑';
  for (const badId of [dHost, dHost.toUpperCase(), pDrop, pDrop.toUpperCase(), a1, a1.toUpperCase()]) {
    const out = hist.applyHistoryOp('compact-segment', raw, { uuid: badId, direction: 'before', model: '' }, { summary });
    assert.equal(out.ok, false, `badId=${badId}`);
    assert.equal(out.status, 400, `badId=${badId}`);
    assert.equal(out.code, 'SESSION_INVALID_INPUT', `badId=${badId}`);
  }
  const good = hist.applyHistoryOp('compact-segment', raw, { uuid: u2.toUpperCase(), direction: 'before', model: '' }, { summary });
  assert.equal(good.ok, true, '有效提问大写锚点仍须放行');
});

await check('cleanupRolledBackTailQueue 1s 内连发 M1/M2/M3 回滚 M2 绝不误伤前序 M1 + session-branch 多重压缩边界收紧', async () => {
  const sk = `sess-tail-${rid().slice(0, 8)}`;
  const t0 = 1_750_000_000_000;
  const u1 = rid(); const u2 = rid(); const u3 = rid();
  useStore.setState((s) => ({
    messageQueue: {
      ...s.messageQueue,
      [sk]: [
        { queueId: 'q1', text: 'M1', queuedAt: t0, formerDeliveryUuids: [u1] },
        { queueId: 'q2', text: 'M2', queuedAt: t0 + 100, formerDeliveryUuids: [u2] },
        { queueId: 'q3', text: 'M3', queuedAt: t0 + 200, formerDeliveryUuids: [u3] },
      ],
    },
  }));
  await useStore.getState().cleanupRolledBackTailQueue(sk, {
    anchorUuid: u2,
    tailUuids: [],
    absentTarget: true,
    sessionId: sk,
    steerTarget: false,
    anchorTs: t0 + 100,
  });
  const remainIds = (useStore.getState().messageQueue[sk] || []).map((x) => x.queueId);
  assert.deepEqual(remainIds, ['q1', 'q2'], '回滚 M2 只能清理后序 M3，绝不因 1s 容差误伤 100ms 前的 M1');

  // session-branch: 两次 compact_boundary(cb1, cb2)，末段 queued_command 的父链越过 cb2 直连更早的 cb1 时必须拒绝
  const sid = rid();
  const b = mkBuilders(sid);
  const [cb1, uA, cb2, s2, att, src] = Array.from({ length: 6 }, rid);
  const recs = [
    b.boundary(cb1),
    b.user(uA, cb1, '早段提问'),
    b.boundary(cb2),
    b.summary(s2, cb2),
    b.queued(att, cb1, src, '异常父链越过末段压缩边界的并入'),
  ];
  const sdk = crafted([['user', s2], ['user', src, { isQueuedCommand: true }]]);
  const res = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: src } });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'SESSION_REWIND_BEFORE_COMPACT');
});

console.log('[6. R2 审计返修回归：跨组排序保序、压缩前打断链头统一收口、锚点复位与撤回大小写口径]');
await check('cleanupRolledBackTailQueue: 跨组排序 [B(now/later, t+500), A(later/local, t)] 不误伤前序 A，同毫秒按 i > anchorIdx 清理 C', async () => {
  const t0 = 1_760_000_000_000;
  // 场景 1: [B(now, t0+500), A(later, t0)] —— 即使 B 排在数组前面，回滚 B 绝不撤回/删除更早入队的 A
  const sk1 = `sess-r2-mix1-${rid().slice(0, 8)}`;
  const uA1 = rid(); const uB1 = rid();
  const withdrawCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/api/chat/queue/withdraw')) {
      withdrawCalls.push(JSON.parse(init?.body || '{}'));
      return { ok: true, status: 200, json: async () => ({ ok: true, results: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  try {
    useStore.setState((s) => ({
      messageQueue: {
        ...s.messageQueue,
        [sk1]: [
          { queueId: 'qB1', text: 'B-now', queuedAt: t0 + 500, delivery: { uuid: uB1, mode: 'now', state: 'steering', at: t0 + 500 } },
          { queueId: 'qA1', text: 'A-later', queuedAt: t0, delivery: { uuid: uA1, mode: 'later', state: 'queued', at: t0 } },
        ],
      },
    }));
    await useStore.getState().cleanupRolledBackTailQueue(sk1, {
      anchorUuid: uB1, tailUuids: [], absentTarget: true, sessionId: sk1, steerTarget: true, anchorTs: t0 + 500,
    });
    assert.deepEqual((useStore.getState().messageQueue[sk1] || []).map((x) => x.queueId), ['qB1', 'qA1'], 'B(now) 不得误删更早的 A(later)');
    assert.equal(withdrawCalls.length, 0, '绝不得向服务端撤回更早的 A(later)');

    // 场景 2: [B(later, t0+500), A(local, t0)] —— 回滚 B 保留更早的本地待发 A
    const sk2 = `sess-r2-mix2-${rid().slice(0, 8)}`;
    const uB2 = rid();
    useStore.setState((s) => ({
      messageQueue: {
        ...s.messageQueue,
        [sk2]: [
          { queueId: 'qB2', text: 'B-later', queuedAt: t0 + 500, delivery: { uuid: uB2, mode: 'later', state: 'queued', at: t0 + 500 } },
          { queueId: 'qA2', text: 'A-local', queuedAt: t0 },
        ],
      },
    }));
    await useStore.getState().cleanupRolledBackTailQueue(sk2, {
      anchorUuid: uB2, tailUuids: [], absentTarget: true, sessionId: sk2, steerTarget: false, anchorTs: t0 + 500,
    });
    assert.deepEqual((useStore.getState().messageQueue[sk2] || []).map((x) => x.queueId), ['qB2', 'qA2'], 'B(later) 不得误删更早的 A(local)');

    // 场景 3: 同毫秒 [B(t0), C(t0)] —— 仍按 i > anchorIdx 清理后序 C
    const sk3 = `sess-r2-same-${rid().slice(0, 8)}`;
    const uB3 = rid();
    useStore.setState((s) => ({
      messageQueue: {
        ...s.messageQueue,
        [sk3]: [
          { queueId: 'qB3', text: 'B-same', queuedAt: t0, formerDeliveryUuids: [uB3] },
          { queueId: 'qC3', text: 'C-same', queuedAt: t0 },
        ],
      },
    }));
    await useStore.getState().cleanupRolledBackTailQueue(sk3, {
      anchorUuid: uB3, tailUuids: [], absentTarget: true, sessionId: sk3, steerTarget: false, anchorTs: t0,
    });
    assert.deepEqual((useStore.getState().messageQueue[sk3] || []).map((x) => x.queueId), ['qB3'], '同毫秒后序 C 须按 i > anchorIdx 清理');
  } finally {
    globalThis.fetch = origFetch;
  }
});

await check('session-branch: 压缩前 droppedPromptUuids 链头判定在 iDrop>=0 与 iDrop<0 双分支统一收口', () => {
  const sid = rid();
  const b = mkBuilders(sid);

  // ① 连续打断第 2 条（位于 firstPromptPos 之前且在压缩之前）：iDrop>=0 与 iDrop<0 均须返 SESSION_REWIND_BEFORE_COMPACT
  {
    const [d1, p1, d2, p2, u1, a1, cb, s1] = Array.from({ length: 8 }, rid);
    const recs = [
      b.dropped(d1, null, [p1]),
      b.dropped(d2, d1, [p2]),
      b.user(u1, d2, '首条提问'),
      b.asst(a1, u1, '回复1'),
      b.boundary(cb),
      b.summary(s1, cb),
    ];
    for (const sdk of [
      crafted([['user', d1], ['user', d2], ['user', u1], ['assistant', a1], ['user', s1]]),
      crafted([['user', s1]]),
    ]) {
      const r = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: p2 } });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'SESSION_REWIND_BEFORE_COMPACT', '连续打断第 2 条不可绕过误判 first');
    }
  }

  // ② 旧 compact_boundary 之后的打断行（位于末段压缩之前）：双分支均须返 SESSION_REWIND_BEFORE_COMPACT
  {
    const [cb1, dAfterCb, pAfterCb, u1, a1, cb2, s2] = Array.from({ length: 7 }, rid);
    const recs = [
      b.boundary(cb1),
      b.dropped(dAfterCb, cb1, [pAfterCb]),
      b.user(u1, dAfterCb, '提问'),
      b.asst(a1, u1, '答'),
      b.boundary(cb2),
      b.summary(s2, cb2),
    ];
    for (const sdk of [
      crafted([['user', dAfterCb], ['user', u1], ['assistant', a1], ['user', s2]]),
      crafted([['user', s2]]),
    ]) {
      const r = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: pAfterCb } });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'SESSION_REWIND_BEFORE_COMPACT', '旧 compact_boundary 后打断行不可误判 first');
    }
  }

  // ③ queued_command 之后的打断行（位于压缩之前）：双分支均须返 SESSION_REWIND_BEFORE_COMPACT
  {
    const [att, qSrc, dAfterQ, pAfterQ, u1, a1, cb, s1] = Array.from({ length: 8 }, rid);
    const recs = [
      b.queued(att, null, qSrc, '前序并入'),
      b.dropped(dAfterQ, att, [pAfterQ]),
      b.user(u1, dAfterQ, '提问'),
      b.asst(a1, u1, '答'),
      b.boundary(cb),
      b.summary(s1, cb),
    ];
    for (const sdk of [
      crafted([['user', qSrc, { isQueuedCommand: true }], ['user', dAfterQ], ['user', u1], ['assistant', a1], ['user', s1]]),
      crafted([['user', s1]]),
    ]) {
      const r = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: pAfterQ } });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'SESSION_REWIND_BEFORE_COMPACT', 'queued_command 后打断行不可误判 first');
    }
  }

  // ④ 真正干净链头首条打断行（后接 u1 与 cb）：iDrop>=0 与 iDrop<0 双分支均一致返 kind: 'first'
  {
    const [hk, dHead, pHead, u1, a1, cb, s1] = Array.from({ length: 7 }, rid);
    const recs = [
      b.hook(hk, null),
      b.dropped(dHead, hk, [pHead]),
      b.user(u1, dHead, '首条提问'),
      b.asst(a1, u1, '答1'),
      b.boundary(cb),
      b.summary(s1, cb),
    ];
    for (const sdk of [
      crafted([['user', dHead], ['user', u1], ['assistant', a1], ['user', s1]]),
      crafted([['user', s1]]),
    ]) {
      const r = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: pHead } });
      assert.equal(r.ok, true, `干净链头打断行应允许转 first: ${JSON.stringify(r)}`);
      assert.equal(r.kind, 'first');
      assert.equal(r.targetUuid, dHead);
    }
  }
});

await check('R2 源码守卫：resetSteerAnchors 覆盖 6 处清理、withdrawPendingOfSlot 大小写撤回与 resolveSteerAnchor 后防切窗/重入', async () => {
  const appSrc = fs.readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  const ledgerSrc = fs.readFileSync(new URL('../../server/services/handoff-ledger.js', import.meta.url), 'utf8');
  assert.match(appSrc, /const resetSteerAnchors = useCallback\(/);
  assert.match(appSrc, /if \(event\.type === 'conversation_reset'\) \{[\s\S]{0,220}resetSteerAnchors\(\);/);
  assert.match(appSrc, /if \(paneStillOn\(rbKey\)\) \{\s*setAbsorbedSteers\(EMPTY_ARRAY\);\s*resetSteerAnchors\(\{ resetCursor: true \}\);\s*\}/);
  assert.match(appSrc, /const resolved = await resolveSteerAnchor\([\s\S]{0,180}if \(!stillHere\(\) \|\| rollbackBusyFor\(rollbackBusyRef\.current, rbKey\)\)/);
  assert.match(ledgerSrc, /export async function withdrawPendingOfSlot[\s\S]*markWithdrawnCompat\(rec \? rec\.uuid : uuid\)/);

  // 实跑 withdrawPendingOfSlot 对大写 interruptCancelQueued 回执的归一化匹配与撤回登记
  const lg = await import('../../server/services/handoff-ledger.js');
  const ma = await import('../../server/utils/message-anchor.js');
  lg.__resetHandoffLedger();
  ma.__resetMessageWithdrawals();
  const sid = rid();
  const u1 = rid();
  lg.registerSlot('p-r2-int', {
    sessionId: sid,
    interruptCancelQueued: async () => ({ cancelled: [u1.toUpperCase()] }),
  });
  assert.equal(lg.beginHandoff(u1, { sessionId: sid, procId: 'p-r2-int', priority: 'later' }), true);
  const wOut = await lg.withdrawPendingOfSlot('p-r2-int', { useInterrupt: true, waitMs: 300 });
  assert.deepEqual(wOut.cancelled, [u1]);
  assert.equal(ma.isMessageWithdrawn(u1), true);
  lg.__resetHandoffLedger();
  ma.__resetMessageWithdrawals();
});

console.log('[7. R3 安全审计返修回归：WS 抢跑撤回/pageWithdrawing/kept 保护、同毫秒跨组与无时间戳安全边界、多宿主歧义与跨会话回退守卫]');
await check('cleanupRolledBackTailQueue: pageWithdrawing 挡住 WS cancelled 抢跑、即使外部降级也能彻底移除且 await 后保护 kept', async () => {
  const t0 = 1_770_000_000_000;
  const sk = `sess-r3-race-${rid().slice(0, 8)}`;
  const uAnchor = rid();
  const uTail = rid();
  const uKept = rid();
  let sawGuardInFlight = false;
  let wsResultInFlight = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/chat/queue/withdraw')) {
      // 1) 验证在途期间 pageWithdrawing 已登记，WS applyQueueLifecycle(cancelled) 被拦截不降级
      sawGuardInFlight = useStore.getState().isPageWithdrawing(uTail);
      wsResultInFlight = useStore.getState().applyQueueLifecycle({
        sessionId: sk, uuid: uTail, state: 'cancelled',
      });
      // 2) 额外模拟外部极端情况：将 uTail 强行降级为 !isDelivered 且将 uKept 在 await 期间标为 kept
      useStore.setState((s) => ({
        messageQueue: {
          ...s.messageQueue,
          [sk]: (s.messageQueue[sk] || []).map((it) => {
            if (it.queueId === 'qTail') {
              const { delivery: _d, ...rest } = it;
              return { ...rest, formerDeliveryUuids: [uTail] };
            }
            if (it.queueId === 'qKept') return { ...it, steerState: 'kept' };
            return it;
          }),
        },
      }));
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, beforeHandoff: [], cancelled: [uTail, uKept], started: [], unknown: [] }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  try {
    useStore.setState((s) => ({
      messageQueue: {
        ...s.messageQueue,
        [sk]: [
          { queueId: 'qAnchor', text: 'Anchor', queuedAt: t0, formerDeliveryUuids: [uAnchor] },
          { queueId: 'qTail', text: 'Tail', queuedAt: t0 + 100, delivery: { uuid: uTail, mode: 'later', state: 'queued', at: t0 + 100 } },
          { queueId: 'qKept', text: 'KeptDuringAwait', queuedAt: t0 + 200, delivery: { uuid: uKept, mode: 'later', state: 'queued', at: t0 + 200 } },
        ],
      },
    }));
    await useStore.getState().cleanupRolledBackTailQueue(sk, {
      anchorUuid: uAnchor, tailUuids: [], absentTarget: true, sessionId: sk, steerTarget: false, anchorTs: t0,
    });
    assert.equal(sawGuardInFlight, true, 'requestWithdraw 在途期间必须登记 pageWithdrawing');
    assert.equal(wsResultInFlight?.action, 'ignored', 'pageWithdrawing 必须拦截在途 WS cancelled 抢跑降级');
    assert.equal(useStore.getState().isPageWithdrawing(uTail), false, 'finally 必须释放 pageWithdrawing');
    const remainIds = (useStore.getState().messageQueue[sk] || []).map((x) => x.queueId);
    assert.deepEqual(remainIds, ['qAnchor', 'qKept'], '已降级的 qTail 须彻底移除，await 期间变为 kept 的 qKept 须保留');
  } finally {
    globalThis.fetch = origFetch;
  }
});

await check('cleanupRolledBackTailQueue: 跨组同毫秒/缺 queuedAt 与无时间戳离队绝不误删无关条目', async () => {
  const t0 = 1_780_000_000_000;
  // 1) 同毫秒跨组 [S2(now, t0), Q1(later, t0), Q2(local, t0)]：回滚 S2 不得误删不同组的 Q1/Q2
  const sk1 = `sess-r3-same-ms-${rid().slice(0, 8)}`;
  const uS2 = rid(); const uQ1 = rid();
  const origFetch = globalThis.fetch;
  let withdrawHit = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/chat/queue/withdraw')) withdrawHit += 1;
    return { ok: true, status: 200, json: async () => ({ ok: true, beforeHandoff: [], cancelled: [], started: [], unknown: [] }) };
  };
  try {
    useStore.setState((s) => ({
      messageQueue: {
        ...s.messageQueue,
        [sk1]: [
          { queueId: 'qS2', text: 'S2-now', queuedAt: t0, delivery: { uuid: uS2, mode: 'now', state: 'steering', at: t0 } },
          { queueId: 'qQ1', text: 'Q1-later', queuedAt: t0, delivery: { uuid: uQ1, mode: 'later', state: 'queued', at: t0 } },
          { queueId: 'qQ2', text: 'Q2-local', queuedAt: t0 },
        ],
      },
    }));
    await useStore.getState().cleanupRolledBackTailQueue(sk1, {
      anchorUuid: uS2, tailUuids: [], absentTarget: true, sessionId: sk1, steerTarget: true, anchorTs: t0,
    });
    assert.deepEqual((useStore.getState().messageQueue[sk1] || []).map((x) => x.queueId), ['qS2', 'qQ1', 'qQ2']);
    assert.equal(withdrawHit, 0);

    // 2) 缺 queuedAt 跨组 [S2(now, t0), Q1(local, undefined)]：不得跨组按数组下标误删 Q1
    const sk2 = `sess-r3-no-ts-${rid().slice(0, 8)}`;
    const uS2b = rid();
    useStore.setState((s) => ({
      messageQueue: {
        ...s.messageQueue,
        [sk2]: [
          { queueId: 'qS2b', text: 'S2-now', queuedAt: t0, delivery: { uuid: uS2b, mode: 'now', state: 'steering', at: t0 } },
          { queueId: 'qQ1b', text: 'Q1-local-no-ts' },
        ],
      },
    }));
    await useStore.getState().cleanupRolledBackTailQueue(sk2, {
      anchorUuid: uS2b, tailUuids: [], absentTarget: true, sessionId: sk2, steerTarget: true, anchorTs: t0,
    });
    assert.deepEqual((useStore.getState().messageQueue[sk2] || []).map((x) => x.queueId), ['qS2b', 'qQ1b']);

    // 3) 无时间戳离队（anchorIdx = -1, anchorTs = 0）：仅清显式 tailUuids，绝不全清无关本地项
    const sk3 = `sess-r3-detached-${rid().slice(0, 8)}`;
    const uExplicit = rid();
    useStore.setState((s) => ({
      messageQueue: {
        ...s.messageQueue,
        [sk3]: [
          { queueId: 'qKeep', text: 'unrelated-local', queuedAt: t0 },
          { queueId: 'qExplicit', text: 'explicit-tail', queuedAt: t0 + 10, formerDeliveryUuids: [uExplicit] },
        ],
      },
    }));
    await useStore.getState().cleanupRolledBackTailQueue(sk3, {
      anchorUuid: rid(), tailUuids: [uExplicit.toUpperCase()], absentTarget: true, sessionId: sk3, steerTarget: false, anchorTs: 0,
    });
    assert.deepEqual((useStore.getState().messageQueue[sk3] || []).map((x) => x.queueId), ['qKeep']);
  } finally {
    globalThis.fetch = origFetch;
  }
});

await check('session-branch: 跨记录重复 queued_command source_uuid（含大小写变体）严格返回 409 SESSION_ANCHOR_AMBIGUOUS', () => {
  const sid = rid();
  const b = mkBuilders(sid);
  const [u1, a1, attOld, attNew, sharedSrc, a2] = Array.from({ length: 6 }, rid);
  const recs = [
    b.user(u1, null, '主提问'),
    b.asst(a1, u1, '回复1'),
    b.queued(attOld, a1, sharedSrc.toUpperCase(), '旧分支或重复并入'),
    b.queued(attNew, a1, sharedSrc.toLowerCase(), '当前分支并入'),
    b.asst(a2, attNew, '回复2'),
  ];
  const sdk = crafted([
    ['user', u1],
    ['assistant', a1],
    ['user', sharedSrc.toLowerCase(), { isQueuedCommand: true }],
    ['assistant', a2],
  ]);
  const r = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: sharedSrc } });
  assert.equal(r.ok, false);
  assert.equal(r.status, 409);
  assert.equal(r.code, 'SESSION_ANCHOR_AMBIGUOUS');
});

await check('R3 源码与行为守卫：handleSteerRollback 归属复查、early_overflow/stream_gap/finally 锚点复位、dropRolledBackSteer 大小写归一', () => {
  const appSrc = fs.readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  assert.match(appSrc, /const handleSteerRollback = useCallback\(async \(msg, opts\) => \{\s*const ownerKey = queueKeyFor\(getLocalSession\(\)\);[\s\S]{0,200}const anchor = await resolveSteerAnchor\(msg\?\.uuid, ownerKey\);\s*if \(!paneStillOn\(ownerKey\)\) return;/);
  assert.match(appSrc, /if \(expectedOwnerKey && !paneStillOn\(expectedOwnerKey\)\) return;/);
  assert.match(appSrc, /if \(event\.type === 'early_overflow'\) \{[\s\S]{0,800}if \(isCurrentTurn\(\)\) resetSteerAnchors\(\);/);
  assert.match(appSrc, /if \(event\.type === 'stream_gap'\) \{[\s\S]{0,500}if \(isCurrentTurn\(\)\) resetSteerAnchors\(\);/);
  assert.match(appSrc, /if \(isCurrentTurn\(\)\) \{\s*setStreamHistCutoff\(null\);\s*setReattachStream\(false\);\s*\}\s*if \(isCurrentTurn\(\)\) resetSteerAnchors\(\);/);
  assert.match(appSrc, /const \{ prompt: resendPrompt, meta: resendMeta \} = resendPayloadForMessage\(effectiveMsg\);/);

  // 实跑 dropRolledBackSteer 对大写 delivery.uuid / prev / formerDeliveryUuids 的归一化匹配
  const sk = `sess-r3-drop-${rid().slice(0, 8)}`;
  const u1 = rid(); const u2 = rid(); const u3 = rid();
  useStore.setState((s) => ({
    messageQueue: {
      ...s.messageQueue,
      [sk]: [
        { queueId: 'q1', text: 'a', delivery: { uuid: u1, prev: [u2], mode: 'now', state: 'steering', at: Date.now() } },
        { queueId: 'q2', text: 'b', formerDeliveryUuids: [u3] },
      ],
    },
  }));
  assert.equal(useStore.getState().dropRolledBackSteer(sk, `  ${u2.toUpperCase()}  `), true);
  assert.equal(useStore.getState().dropRolledBackSteer(sk, `  ${u3.toUpperCase()}  `), true);
  assert.deepEqual(useStore.getState().messageQueue[sk], []);
});

await check('R4 终审收口回归：补停后 stillHere 守卫、cleanup 后条件清 absorbedSteers、带 delivery 的 kept 不撤回与 foldPos=qPos 防偏移', async () => {
  const appSrc = fs.readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  assert.match(appSrc, /withdrawUuids: null,\s*cancelQueued: false,\s*\}\);\s*if \(!stillHere\(\)\) \{[\s\S]{0,420}leaveForOwner\(\{ notes: diskNotes, trimOk: true, wiped: sessionWasReset \}\);\s*return;\s*\}/);
  assert.match(appSrc, /if \(stillHere\(\)\) \{\s*setAbsorbedSteers\(\(prev\) => \{/);
  assert.match(appSrc, /setPendingEditRollback\(\{ msg: effectiveMsg, targetKey: rbKey \}\);/);
  assert.match(appSrc, /String\(steerId\)\.trim\(\)\.toLowerCase\(\)/);

  // 带 delivery 的 kept 条目绝不进入 requestWithdraw 收集循环
  const t0 = 1_790_000_000_000;
  const sk = `sess-r4-kept-${rid().slice(0, 8)}`;
  const uAnchor = rid();
  const uKeptDeliv = rid();
  let withdrawCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/chat/queue/withdraw')) withdrawCalls += 1;
    return { ok: true, status: 200, json: async () => ({ ok: true, beforeHandoff: [], cancelled: [], started: [], unknown: [] }) };
  };
  try {
    useStore.setState((s) => ({
      messageQueue: {
        ...s.messageQueue,
        [sk]: [
          { queueId: 'qA', text: 'anchor', queuedAt: t0, formerDeliveryUuids: [uAnchor] },
          { queueId: 'qKeptDeliv', text: 'kept-delivered', queuedAt: t0 + 100, steerState: 'kept', delivery: { uuid: uKeptDeliv, mode: 'later', state: 'queued', at: t0 + 100 } },
        ],
      },
    }));
    await useStore.getState().cleanupRolledBackTailQueue(sk, {
      anchorUuid: uAnchor, tailUuids: [], absentTarget: true, sessionId: sk, steerTarget: false, anchorTs: t0,
    });
    assert.equal(withdrawCalls, 0, '带 delivery 的 kept 项绝不得发起 requestWithdraw');
    assert.deepEqual((useStore.getState().messageQueue[sk] || []).map((x) => x.queueId), ['qA', 'qKeptDeliv']);
  } finally {
    globalThis.fetch = origFetch;
  }

  // foldPos = qPos：压缩前出现同 uuid 的非 queued_command 畸形记录时，末段唯一 queued_command 不被 idx.posOf 偏移错判为压缩前
  const sid = rid();
  const b = mkBuilders(sid);
  const [dupUuid, cb, s1, u1, a1, src, a2] = Array.from({ length: 7 }, rid);
  const recs = [
    b.hook(dupUuid, null), // 压缩前畸形同 uuid 非 queued_command 记录
    b.boundary(cb),
    b.summary(s1, cb),
    b.user(u1, s1, '压缩后提问'),
    b.asst(a1, u1, '回复1'),
    b.queued(dupUuid, a1, src, '末段并入'),
    b.asst(a2, dupUuid, '回复2'),
  ];
  const sdk = crafted([
    ['user', s1],
    ['user', u1],
    ['assistant', a1],
    ['user', src, { isQueuedCommand: true }],
    ['assistant', a2],
  ]);
  const r = br.planNativeRewind({ records: recs, sdkMessages: sdk, params: { uuid: src } });
  assert.equal(r.ok, true, `foldPos=qPos 应精准定位末段附件而非被压缩前同 uuid 偏移: ${JSON.stringify(r)}`);
  assert.equal(r.kind, 'fold');
  assert.equal(r.forkAtUuid, a1);
});

await check('R5 终审收口回归：sessionReset 迁至 rbKey 后按 rbKey 清队列/并入项、wiped 合并 sessionWasReset、resolveSteerAnchor 空白早退', async () => {
  const appSrc = fs.readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  const storeSrc = fs.readFileSync(new URL('../../client/src/stores/sessionStore.js', import.meta.url), 'utf8');

  assert.match(appSrc, /await useStore\.getState\(\)\.cleanupRolledBackTailQueue\(rbKey, \{\s*anchorUuid: trimAnchor\?\.uuid \|\| effectiveMsg\.steerUuid \|\| effectiveMsg\.uuid,\s*tailUuids: rbWithdrawUuids \|\| \[\],\s*absentTarget: submitAbsent,\s*sessionId: sel\.sessionId,\s*anchorTs: Number\.isFinite\(rbCutTs\) \? rbCutTs : 0,\s*\}\);/);
  assert.match(appSrc, /for \(const did of dropIds\) useStore\.getState\(\)\.dropRolledBackSteer\(rbKey, did\);/);
  assert.match(appSrc, /leaveForOwner\(\{ notes: trimFailed && rbFileRestored \? \[\.\.\.diskNotes, FILE_NOTE_RESTORED\] : diskNotes, trimOk: !trimFailed, trimReason: trimFailed \? trimFailureReason\(trimFailure\) : '', wiped: wipedAway \|\| sessionWasReset \}\);/);
  assert.match(appSrc, /const want = String\(steerId\)\.trim\(\)\.toLowerCase\(\);\s*if \(!want\) return null;/);

  const cleanupSig = storeSrc.slice(storeSrc.indexOf('cleanupRolledBackTailQueue: async ('), storeSrc.indexOf('cleanupRolledBackTailQueue: async (') + 260);
  assert.ok(!cleanupSig.includes('steerTarget'), 'cleanupRolledBackTailQueue 不应保留未使用的 steerTarget 形参');
  assert.ok(!storeSrc.includes("} else if (it.steerState !== 'kept') {\n        localRemoveIds.add(it.queueId);"), '前序已跳过 kept，局部移除分支不再冗余判断');

  // 行为验证：sessionReset 后队列迁入 draftKey(rbKey) 而原 sessionKey 已空，按 rbKey + oldSessionId 可完整清尾并移除并入目标
  const t0 = 1_795_000_000_000;
  const oldSessionId = `sess-r5-old-${rid().slice(0, 8)}`;
  const draftKey = `draft-r5-${rid().slice(0, 8)}`;
  const uAnchor = rid();
  const uTailDeliv = rid();
  const withdrawnReqs = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/api/chat/queue/withdraw')) {
      const parsed = JSON.parse(String(init?.body || '{}'));
      withdrawnReqs.push(parsed);
      return { ok: true, status: 200, json: async () => ({ ok: true, beforeHandoff: [], cancelled: parsed.uuids || [], started: [], unknown: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  try {
    useStore.setState((s) => ({
      messageQueue: {
        ...s.messageQueue,
        [oldSessionId]: [],
        [draftKey]: [
          { queueId: 'qTarget', text: 'target-steer', queuedAt: t0, steerId: uAnchor, formerDeliveryUuids: [uAnchor] },
          { queueId: 'qTailDeliv', text: 'tail-delivered', queuedAt: t0 + 100, delivery: { uuid: uTailDeliv, mode: 'later', state: 'queued', at: t0 + 100 } },
          { queueId: 'qTailLocal', text: 'tail-local', queuedAt: t0 + 200 },
        ],
      },
    }));
    await useStore.getState().cleanupRolledBackTailQueue(draftKey, {
      anchorUuid: uAnchor, tailUuids: [], absentTarget: true, sessionId: oldSessionId, anchorTs: t0,
    });
    assert.equal(withdrawnReqs.length, 1);
    assert.equal(withdrawnReqs[0].sessionId, oldSessionId);
    assert.deepEqual(withdrawnReqs[0].uuids, [uTailDeliv]);
    assert.equal(useStore.getState().dropRolledBackSteer(draftKey, uAnchor), true);
    assert.deepEqual(useStore.getState().messageQueue[draftKey], []);
  } finally {
    globalThis.fetch = origFetch;
  }
});

await check('R6 终审收口回归：无快照重接中止留存适配 tool_use（纯工具与混合块零脏块、finalize 收口）与 tailFlusher unref', async () => {
  const hist = [{ type: 'user', uuid: 'u-r6', text: 'go' }];

  // 1) 纯未回执 tool_use 块中止留存：生成规范 tool_use 块 + 收口中断终态，无 content: undefined 空壳
  const pureBlocks = [{ type: 'tool_use', toolCall: { id: 'tc-pure-1', name: 'Bash', input: { command: 'echo hi' } } }];
  const tailPure = tailMod.tailMarkEnded(tailMod.makeReattachTail('s-r6-pure'), pureBlocks, hist, true, false);
  const resPure = tailMod.materializeRetainedTail(tailPure, null, hist, { turnAborted: true });
  assert.deepEqual(resPure.text, []);
  assert.deepEqual(resPure.thinking, []);
  assert.equal(resPure.blocks.length, 1);
  assert.equal(resPure.toolCalls.length, 1);
  assert.equal(resPure.blocks[0].type, 'tool_use');
  assert.equal('content' in resPure.blocks[0], false, 'tool_use 块绝不能携带 content: undefined');
  assert.equal(resPure.blocks[0].toolCall.id, 'tc-pure-1');
  assert.equal(resPure.blocks[0].toolCall.category, 'call');
  assert.deepEqual(resPure.blocks[0].toolCall.result, { content: '', isError: false, synthetic: true, interrupted: true });
  assert.equal(resPure.toolCalls[0], resPure.blocks[0].toolCall);

  // 2) thinking + 已回执 tool_use + 未回执 tool_use + Task + text 混合块：顺序与语义完全保真
  const doneRes = { content: 'ok', isError: false };
  const mixBlocks = [
    { type: 'thinking', content: '先思考一下' },
    { type: 'tool_use', toolCall: { id: 'tc-done', name: 'Read', input: { file_path: 'a.js' }, result: doneRes } },
    { type: 'tool_use', toolCall: { id: 'tc-pend', name: 'Bash', input: { command: 'sleep 10' } } },
    { type: 'tool_use', toolCall: { id: 'tc-task', name: 'Task', input: { description: 'sub' } } },
    { type: 'text', content: '阶段输出' },
  ];
  const tailMix = tailMod.tailMarkEnded(tailMod.makeReattachTail('s-r6-mix'), mixBlocks, hist, true, false);
  const resMix = tailMod.materializeRetainedTail(tailMix, null, hist, { turnAborted: true });
  assert.deepEqual(resMix.blocks.map((b) => b.type), ['thinking', 'tool_use', 'tool_use', 'tool_use', 'text']);
  assert.deepEqual(resMix.thinking, ['先思考一下']);
  assert.deepEqual(resMix.text, ['阶段输出']);
  assert.equal(resMix.toolCalls.length, 3);
  for (const b of resMix.blocks) {
    if (b.type === 'tool_use') assert.equal('content' in b, false);
  }
  assert.deepEqual(resMix.toolCalls[0].result, doneRes, '已有回执的工具不被覆写');
  assert.equal(resMix.toolCalls[1].result?.interrupted, true, '未回执普通工具补合成中断终态');
  assert.equal(resMix.toolCalls[2].result, undefined, 'Task 工具按原规则不补 result');

  // 3) 源码守卫 + createSseTailFlusher 调用 timer.unref()
  const appSrc = fs.readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  assert.match(appSrc, /const retainedTail = materializeRetainedTail\(tailEnd, null, getLocalMessages\(\), \{ turnAborted: true \}\);\s*if \(retainedTail\.blocks\.length\) \{[\s\S]{0,420}toolCalls: retainedTail\.toolCalls,\s*blocks: retainedTail\.blocks,/);
  const chatMod = await import('../../server/routes/chat.js');
  let unrefCalls = 0;
  const flusher = chatMod.createSseTailFlusher(() => true, {
    delaysMs: [10, 20],
    setTimer: () => ({ unref() { unrefCalls += 1; } }),
    clearTimer: () => {},
  });
  flusher.onDataWritten();
  assert.equal(unrefCalls, 2, 'createSseTailFlusher 应为每个挂起的定时器调用 unref()');
  flusher.cancel();
});

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\ncheck-r361a-rollback-queue-steer-think: ${passed} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
