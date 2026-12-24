#!/usr/bin/env node
// r308:直播期间(streamHistCutoff 生效)本回合已落盘的 steered(queued_command)消息不得穿透进
// 上方历史列表 visibleMessages,而应由下方 liveSteerSegments 按切口渲染 —— 同时承接 r223
// 命令行吸收(queue-lifecycle started/absorbed)后条目已从 messageQueue 移出的空窗,确保并入
// 消息既不倒挂到正在直播的 AI 回复上方,也不在吸收后或切走切回时消失;回合结束清空 cutoff 后
// 再由 session-reader 落盘切段历史无缝接管。
//
// 直接从 client/src/App.jsx 提取真实 msgTextOf 与 visibleMessages 的 useMemo 函数体执行,
// 并直接 import client/src/utils/reattach.js 与 client/src/utils/steerQueue.js 的真实实现。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractCutoffSteeredItems, mergeLiveSteerItems } from '../../client/src/utils/reattach.js';
import { persistedSteerKeys } from '../../client/src/utils/steerQueue.js';

const appSrc = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');

function compileVisibleMessagesFromApp(src) {
  const msgTextMatch = src.match(/^const msgTextOf = [^\n]+;/m);
  assert.ok(msgTextMatch, 'App.jsx 中应能找到 msgTextOf 定义');

  const startMarker = 'const visibleMessages = useMemo(() => {';
  const endMarker = '}, [messages, streamHistCutoff, streamOwnerKey, sessionQueueKey, visibleChat]);';
  const startIdx = src.indexOf(startMarker);
  assert.ok(startIdx >= 0, 'App.jsx 中应能找到 visibleMessages useMemo 起点');
  const bodyStart = startIdx + startMarker.length;
  const endIdx = src.indexOf(endMarker, bodyStart);
  assert.ok(endIdx > bodyStart, 'App.jsx 中应能找到 visibleMessages useMemo 终点');
  const memoBody = src.slice(bodyStart, endIdx);

  const factory = new Function(
    `${msgTextMatch[0]}\n`
    + `return function evalVisibleMessages({ messages, streamHistCutoff, streamOwnerKey, sessionQueueKey, visibleChat = [] }) {\n`
    + `${memoBody}\n`
    + `};`,
  );
  return { evalVisibleMessages: factory(), memoBody };
}

const { evalVisibleMessages, memoBody } = compileVisibleMessagesFromApp(appSrc);

// ── ① 源码契约(兼顾既有哨兵兼容) ────────────────────────────────────────
{
  assert.match(
    memoBody,
    /if \(messages\[i\]\?\.type === 'user' && !messages\[i\]\?\.steered\) \{ lastUserIdx = i; break; \}/,
    'afterLastUser 分支必须排除 steered 消息',
  );
  assert.match(
    memoBody,
    /!m\.steered && m\.type === 'user' && !localUserTexts\.has\(msgTextOf\(m\)\)/,
    'sinceTs 分支必须在原主提问放行子串之前排除 !m.steered',
  );
  assert.match(
    appSrc,
    /ev\.state !== 'started' \|\| ev\.kind !== 'absorbed'/,
    'App.jsx 监听 queue-lifecycle 仅把 started+absorbed 接力到 absorbedSteers',
  );
  assert.match(
    appSrc,
    /absorbedSteers: absorbedSteersRef\.current\.length \? \[\.\.\.absorbedSteersRef\.current\] : \[\],/,
    '切走写快照时必须带上本回合已吸收的 absorbedSteers',
  );
  assert.match(
    appSrc,
    /setAbsorbedSteers\(Array\.isArray\(seed\?\.absorbedSteers\) && seed\.absorbedSteers\.length \? seed\.absorbedSteers : EMPTY_ARRAY\);/,
    '切回种回时必须恢复快照里的 absorbedSteers',
  );
  assert.match(
    appSrc,
    /liveSteerItemsRef\.current = liveSteerItems;/,
    '回退用的 liveSteerItemsRef 必须继续只追踪 messageQueue 里未开始处理的 liveSteerItems',
  );
  // r308 收尾落盘 tail 必须取末段非空正文块,不跨并入切段拼接整轮 accumulatedText
  assert.match(
    appSrc,
    /const lastTextBlock = accumulatedText[\s\S]{0,160}?\.find\(\(b\) => b\?\.type === 'text' && typeof b\.content === 'string' && b\.content\.trim\(\)\)/,
    'roundLanded 的 tail 必须从 orderedBlocks 的末段非空正文块提取,防并入切段或短多块回合假阴性空等 1.8s',
  );
}

const T0 = Date.parse('2026-08-09T15:30:00.000Z'); // 历史旧轮次
const T_CUT = Date.parse('2026-08-09T15:37:00.000Z'); // 本回合起流截断时刻
const iso = (ms) => new Date(ms).toISOString();

const oldUser = { uuid: 'u-old', type: 'user', text: '旧轮次提问', timestamp: iso(T0) };
const oldTurn1 = { uuid: 't-old-1', type: 'turn', text: ['旧回复前段'], timestamp: iso(T0 + 1000) };
const oldSteer = {
  uuid: 'att-old-steer', type: 'user', text: '旧轮次并入指令',
  steered: true, steerUuid: 'src-old-steer', timestamp: iso(T0 + 2000),
};
const oldTurn2 = { uuid: 't-old-2', type: 'turn', text: ['旧回复后段'], timestamp: iso(T0 + 3000) };

const curUser = { uuid: 'u-cur', type: 'user', text: '本轮主提问', timestamp: iso(T_CUT + 100) };
const curTurn1 = { uuid: 't-cur-1', type: 'turn', text: ['本轮半成品段1'], timestamp: iso(T_CUT + 2000) };
const curSteer1 = {
  uuid: 'att-cur-steer-1', type: 'user', text: '中途改口1',
  steered: true, steerUuid: 'src-cur-steer-1', timestamp: iso(T_CUT + 3000),
  attachments: [{ kind: 'image', name: 'a.png', path: '/tmp/a.png' }],
  displayText: '看图改口1',
};
const curTurn2 = { uuid: 't-cur-2', type: 'turn', text: ['本轮半成品段2'], timestamp: iso(T_CUT + 4000) };
const curSteer2 = {
  uuid: 'att-cur-steer-2', type: 'user', text: '中途改口2',
  steered: true, steerUuid: 'src-cur-steer-2', timestamp: iso(T_CUT + 5000),
};

const baseCtx = {
  streamHistCutoff: { sinceTs: T_CUT, keepUser: true },
  streamOwnerKey: 'sid-1',
  sessionQueueKey: 'sid-1',
};

// ── ② 本轮 steered 被 visibleMessages 截断,同时由 extractCutoffSteeredItems 互补抽出 ──
{
  const messages = [oldUser, oldTurn1, oldSteer, oldTurn2, curUser, curTurn1, curSteer1, curTurn2, curSteer2];
  const visible = evalVisibleMessages({ ...baseCtx, messages, visibleChat: [] });

  assert.deepEqual(
    visible.map((m) => m.uuid),
    ['u-old', 't-old-1', 'att-old-steer', 't-old-2', 'u-cur'],
    'r68 种回期间:历史旧轮次(含旧 steered)与本轮主提问保留,本轮半成品 turn 与 steered 全部截断',
  );

  const persisted = persistedSteerKeys(visible);
  assert.equal(persisted.has('src-old-steer'), true, '旧轮次并入消息仍在历史里,persistedSteerKeys 正常命中');
  assert.equal(persisted.has('src-cur-steer-1'), false, '本轮并入1不得进入 persistedSteerKeys');
  assert.equal(persisted.has('src-cur-steer-2'), false, '本轮并入2不得进入 persistedSteerKeys');

  // 与 visibleMessages 严格互补:被截断的本轮 steered 全部抽出交给下方切流(含附件与 displayText)
  const cutoffSteered = extractCutoffSteeredItems(messages, baseCtx.streamHistCutoff);
  assert.deepEqual(
    cutoffSteered.map((it) => it.steerId),
    ['src-cur-steer-1', 'src-cur-steer-2'],
    'extractCutoffSteeredItems 只抽出本轮被截断的 steered,绝不包含旧轮次 steered',
  );
  assert.deepEqual(cutoffSteered[0].opts, { meta: { attachments: curSteer1.attachments, displayText: '看图改口1' } },
    '抽出条目必须透传附件与 displayText 元数据(R35)');
  assert.equal(cutoffSteered[1].opts, undefined, '无附件/displayText 时不生成空 opts');

  // 合并到 renderLiveSteerItems:即便 messageQueue 已因 started/absorbed 为空,两条并入仍按切口渲染
  const merged = mergeLiveSteerItems({
    cutoffSteered,
    absorbedSteers: [{ steerId: 'SRC-CUR-STEER-1', text: '中途改口1' }],
    queueSteers: [],
    persistedSteerIds: persisted,
  });
  assert.deepEqual(merged.map((it) => it.steerId), ['src-cur-steer-1', 'src-cur-steer-2'],
    '大小写不敏感去重:absorbedSteers 与 cutoffSteered 同一编号只保留 1 条');
}

// ── ③ 本轮主提问:有本地孪生时隐藏防双显,无本地孪生时保留 ──────────────────
{
  const messages = [oldUser, oldTurn1, curUser, curTurn1, curSteer1];
  const localUser = { uuid: 'chat-user-1', type: 'user', text: '本轮主提问' };
  const withLocal = evalVisibleMessages({ ...baseCtx, messages, visibleChat: [localUser] });
  assert.deepEqual(
    withLocal.map((m) => m.uuid),
    ['u-old', 't-old-1'],
    '有本地主提问气泡时,历史主提问与本轮 steered/turn 均隐藏(不双显)',
  );

  const arrUser = { uuid: 'u-arr', type: 'user', text: ['分段', '提问'], timestamp: iso(T_CUT + 100) };
  const arrLocal = { uuid: 'chat-user-arr', type: 'user', text: '分段提问' };
  assert.deepEqual(
    evalVisibleMessages({ ...baseCtx, messages: [oldUser, arrUser, curSteer1], visibleChat: [arrLocal] }).map((m) => m.uuid),
    ['u-old'],
    '数组形态文本的主提问有本地孪生时同样隐藏',
  );
  assert.deepEqual(
    evalVisibleMessages({ ...baseCtx, messages: [oldUser, arrUser, curSteer1], visibleChat: [] }).map((m) => m.uuid),
    ['u-old', 'u-arr'],
    '无本地孪生时主提问保留、本轮 steered 仍截断',
  );
}

// ── ④ 边界时间戳(=== sinceTs)与无时间戳条目 ────────────────────────────────
{
  const noTsUser = { uuid: 'u-nots', type: 'user', text: '无时间戳普通消息' };
  const noTsSteer = { uuid: 'u-nots-steer', type: 'user', text: '无时间戳并入', steered: true, steerUuid: 's-nots' };
  const noTsTurn = { uuid: 't-nots', type: 'turn', text: ['无时间戳回复'] };
  const eqTsUser = { uuid: 'u-eq', type: 'user', text: '恰好等于截断时刻的主提问', timestamp: iso(T_CUT) };
  const eqTsSteer = { uuid: 'u-eq-steer', type: 'user', text: '恰好等于截断时刻的并入', steered: true, steerUuid: 's-eq', timestamp: iso(T_CUT) };

  const all = [noTsUser, noTsSteer, noTsTurn, eqTsUser, eqTsSteer];
  const visible = evalVisibleMessages({ ...baseCtx, messages: all, visibleChat: [] });
  assert.deepEqual(
    visible.map((m) => m.uuid),
    ['u-nots', 'u-nots-steer', 't-nots', 'u-eq'],
    '无时间戳条目一律保留;ts === sinceTs 视为本回合,steered 被截断而无孪生主提问保留',
  );
  assert.deepEqual(
    extractCutoffSteeredItems(all, baseCtx.streamHistCutoff).map((it) => it.steerId),
    ['s-eq'],
    'extractCutoffSteeredItems 仅抽出 ts >= sinceTs 的 steered,无时间戳留在上方历史不重复抽出',
  );
}

// ── ⑤ 回合结束(cutoff=null)或非本会话流:返回原引用,本轮 steered 无缝接管 ──
{
  const messages = [oldUser, curUser, curTurn1, curSteer1, curTurn2];
  const afterDone = evalVisibleMessages({
    messages,
    streamHistCutoff: null,
    streamOwnerKey: 'sid-1',
    sessionQueueKey: 'sid-1',
    visibleChat: [],
  });
  assert.equal(afterDone, messages, '回合结束 streamHistCutoff 清空后原样返回同一数组引用');
  const persistedDone = persistedSteerKeys(afterDone);
  assert.equal(persistedDone.has('src-cur-steer-1'), true, '回合结束后本轮并入消息由历史统一接管');
  assert.deepEqual(extractCutoffSteeredItems(messages, null), [], 'cutoff 为 null 时不抽出任何条目');
  assert.deepEqual(
    mergeLiveSteerItems({
      cutoffSteered: [],
      absorbedSteers: [{ steerId: 'src-cur-steer-1', text: '中途改口1' }],
      queueSteers: [{ steerId: 'src-cur-steer-1', text: '中途改口1' }],
      persistedSteerIds: persistedDone,
    }),
    [],
    '一旦上方历史已显示该 steered(persistedSteerIds 命中),下方合并列表必清空防双显',
  );

  const otherSession = evalVisibleMessages({
    messages,
    streamHistCutoff: { sinceTs: T_CUT },
    streamOwnerKey: 'sid-other',
    sessionQueueKey: 'sid-1',
    visibleChat: [],
  });
  assert.equal(otherSession, messages, '活跃流不属于当前会话时原样返回同一数组引用');
}

// ── ⑥ mergeLiveSteerItems 补全异步 sidecar opts + 保留未落盘的 absorbed/queue ──
{
  const merged = mergeLiveSteerItems({
    cutoffSteered: [{ steerId: 'u-1', text: '已落盘但 sidecar 尚未就绪' }],
    absorbedSteers: [
      { steerId: 'U-1', text: '已落盘但 sidecar 尚未就绪', opts: { meta: { attachments: [{ name: 'x.png' }], displayText: '图' } } },
      { steerId: 'u-2', text: '刚吸收尚未重拉历史' },
    ],
    queueSteers: [{ steerId: 'u-3', text: '仍在队列等待吸收' }],
    persistedSteerIds: new Set(['old-1']),
  });
  assert.deepEqual(merged.map((m) => m.steerId), ['u-1', 'u-2', 'u-3'], '三路按顺序合并去重');
  assert.deepEqual(merged[0].opts, { meta: { attachments: [{ name: 'x.png' }], displayText: '图' } },
    'cutoffSteered 缺 opts 时自动从本地缓存 absorbedSteers 补齐附件元数据');
}

// ── ⑦ afterLastUser 分支:跳过 steered,并与 extractCutoffSteeredItems 互补 ──
{
  const afterCtx = {
    streamHistCutoff: { afterLastUser: true },
    streamOwnerKey: 'sid-1',
    sessionQueueKey: 'sid-1',
    visibleChat: [],
  };

  const m1 = [oldUser, oldTurn1, oldSteer, oldTurn2, curUser, curTurn1, curSteer1, curTurn2];
  assert.deepEqual(
    evalVisibleMessages({ ...afterCtx, messages: m1 }).map((m) => m.uuid),
    ['u-old', 't-old-1', 'att-old-steer', 't-old-2', 'u-cur'],
    'afterLastUser 跳过本轮 steered,将截断点定在主提问(保留旧轮次 steered)',
  );
  assert.deepEqual(
    extractCutoffSteeredItems(m1, afterCtx.streamHistCutoff).map((it) => it.steerId),
    ['src-cur-steer-1'],
    'afterLastUser 下 extractCutoffSteeredItems 仅抽出截断点之后的本轮 steered',
  );

  const m2 = [oldUser, oldTurn1, curUser, curSteer1];
  assert.deepEqual(
    evalVisibleMessages({ ...afterCtx, messages: m2 }).map((m) => m.uuid),
    ['u-old', 't-old-1', 'u-cur'],
    'afterLastUser 在主提问后紧跟 steered 时截掉 steered',
  );
  assert.deepEqual(
    extractCutoffSteeredItems(m2, afterCtx.streamHistCutoff).map((it) => it.steerId),
    ['src-cur-steer-1'],
    'afterLastUser 主提问后紧跟 steered 时同样抽出',
  );

  const m3 = [oldUser, oldSteer, oldTurn2, curUser];
  assert.equal(evalVisibleMessages({ ...afterCtx, messages: m3 }), m3, '非 steered 主提问已在末尾时返回原引用');
  assert.deepEqual(extractCutoffSteeredItems(m3, afterCtx.streamHistCutoff), [], '未截断时不抽出旧 steered');

  const m4 = [oldSteer, curTurn1, curSteer1];
  assert.equal(evalVisibleMessages({ ...afterCtx, messages: m4 }), m4, '无非 steered 用户消息时不截断');
  assert.deepEqual(extractCutoffSteeredItems(m4, afterCtx.streamHistCutoff), [], '未截断时不抽出');
}

console.log('✅ check-r308-steer-cutoff-order: visibleMessages 截断 + extractCutoffSteeredItems 互补 + mergeLiveSteerItems 三路接力 全部通过');
