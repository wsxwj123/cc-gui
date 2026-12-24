#!/usr/bin/env node
// r308:直播期间(streamHistCutoff 生效)本回合已落盘的 steered(queued_command)消息不得穿透进
// 上方历史列表 visibleMessages,而应由下方 liveSteerSegments 按切口渲染 —— 同时承接 r223
// 命令行吸收(queue-lifecycle started/absorbed)后条目已从 messageQueue 移出的空窗,并在流闭包内
// 独占维护 streamAbsorbedSteers 与末段 roundLanded 校验,确保直播中/切走切回/回退/收尾全链路一致。
//
// 直接从 client/src/App.jsx 提取真实 msgTextOf 与 visibleMessages 的 useMemo 函数体执行,
// 并直接 import client/src/utils/reattach.js 与 client/src/utils/steerQueue.js 的真实实现。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  computeRoundTailCheck,
  extractCutoffSteeredItems,
  isRoundTailLanded,
  mergeLiveSteerItems,
} from '../../client/src/utils/reattach.js';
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

// ── ① 源码契约(兼顾既有哨兵与审查修复守卫) ────────────────────────────────
{
  assert.match(
    memoBody,
    /if \(messages\[i\]\?\.type === 'user' && !messages\[i\]\?\.steered\) \{ lastUserIdx = i; break; \}/,
    'afterLastUser 分支必须排除 steered 消息',
  );
  assert.match(
    memoBody,
    /!Number\.isFinite\(ts\) \|\| ts < cut\.sinceTs[\s\S]*?!m\.steered && m\.type === 'user' && !localUserTexts\.has\(msgTextOf\(m\)\)/,
    'sinceTs 分支必须按 Number.isFinite(ts) 处理非法时间戳,并在原主提问放行子串之前排除 !m.steered',
  );
  // [致命-1]:快照必须只读流闭包 streamAbsorbedSteers,绝不读窗格级 ref;收尾清 state 须在 teardownMine() 守卫内
  assert.doesNotMatch(appSrc, /\babsorbedSteersRef\b/, '不得存在易被切会话清空/串扰的窗格级 absorbedSteersRef');
  assert.match(
    appSrc,
    /const streamAbsorbedSteers = Array\.isArray\(seed\?\.absorbedSteers\) \? \[\.\.\.seed\.absorbedSteers\] : \[\];/,
    'handleSend 流闭包内必须初始化专属 streamAbsorbedSteers',
  );
  assert.match(
    appSrc,
    /absorbedSteers: streamAbsorbedSteers\.length \? \[\.\.\.streamAbsorbedSteers\] : \[\],/,
    'putStreamSnapshot 必须只读闭包内 streamAbsorbedSteers',
  );
  assert.match(
    appSrc,
    /window\.addEventListener\('cgui:queue-lifecycle', onStreamSteerAbsorbed\);[\s\S]*?finally \{[\s\S]{0,400}window\.removeEventListener\('cgui:queue-lifecycle', onStreamSteerAbsorbed\);/,
    'queue-lifecycle 吸收监听必须绑定在 handleSend 活跃流生命周期内并在 finally 开头卸载',
  );
  assert.match(
    appSrc,
    /if \(!evSid \|\| ev\.state !== 'started' \|\| ev\.kind !== 'absorbed'/,
    'onStreamSteerAbsorbed 必须防御空 sessionId 且只处理 started+absorbed',
  );
  assert.match(
    appSrc,
    /setAbsorbedSteers\(\(prev\) => \(teardownMine\(\) \? EMPTY_ARRAY : prev\)\);/,
    'finally 清 absorbedSteers 必须位于 teardownMine() 守卫内',
  );
  assert.doesNotMatch(
    appSrc,
    /if \(isCurrentTurn\(\)\) setAbsorbedSteers\(/,
    '严禁在 finally 里裸用 if (isCurrentTurn()) 清 absorbedSteers',
  );
  // [重要-1]:非流窗格不纳入 absorbedSteers;conversation_reset / handleRollback / restoreCheckpoint / 切会话均清理
  assert.match(
    appSrc,
    /absorbedSteers: \(isStreaming && streamOwnerKey === sessionQueueKey\) \? absorbedSteers : EMPTY_ARRAY,/,
    'renderLiveSteerItems 仅在本窗格活跃流期间纳入 absorbedSteers',
  );
  assert.match(
    appSrc,
    /return merged\.length \? merged : EMPTY_ARRAY;/,
    'renderLiveSteerItems 空结果必须返回稳定常量 EMPTY_ARRAY',
  );
  assert.match(
    appSrc,
    /if \(event\.type === 'conversation_reset'\) \{[\s\S]{0,160}streamAbsorbedSteers\.length = 0;\s*setAbsorbedSteers\(EMPTY_ARRAY\);/,
    'conversation_reset(/clear) 必须同步清空 streamAbsorbedSteers 与 absorbedSteers',
  );
  assert.match(
    appSrc,
    /const steerCacheKeyRef = useRef\(sessionQueueKey\);\s*if \(steerCacheKeyRef\.current !== sessionQueueKey\) \{\s*steerCacheKeyRef\.current = sessionQueueKey;\s*steerItemCacheRef\.current\.clear\(\);\s*\}\s*for \(const m of messageQueue\)/,
    '切会话清 steerItemCacheRef 必须在渲染期写入 messageQueue 缓存之前同步执行,避免 Render-before-Effect 倒挂',
  );
  assert.doesNotMatch(
    appSrc,
    /setStreamingBlocks\(\[\]\);\s*setAbsorbedSteers\(EMPTY_ARRAY\);\s*steerItemCacheRef\.current\.clear\(\);/,
    'useEffect([selectedSession]) 不得再重复清空 steerItemCacheRef',
  );
  assert.match(
    appSrc,
    /if \(paneStillOn\(rbKey\)\) setAbsorbedSteers\(EMPTY_ARRAY\);/,
    'restoreCheckpoint 清空 absorbedSteers 必须带 paneStillOn(rbKey) 守卫',
  );
  // [重要-2]:三处 seenUuidsFrom 均传 renderLiveSteerItemsRef.current,三处 withdrawUuidsFrom 仍传 liveSteerItemsRef.current
  assert.equal(
    (appSrc.match(/seenUuidsFrom\([^\n]+renderLiveSteerItemsRef\.current\)/g) || []).length,
    3,
    '三处回退入口的 seenUuidsFrom 必须传入 renderLiveSteerItemsRef.current',
  );
  assert.equal(
    (appSrc.match(/withdrawUuidsFrom\([^\n]+liveSteerItemsRef\.current\)/g) || []).length,
    3,
    '三处回退入口的 withdrawUuidsFrom 必须继续只传入 liveSteerItemsRef.current',
  );
  // [重要-3]:roundLanded 走 computeRoundTailCheck + isRoundTailLanded
  assert.match(
    appSrc,
    /const \{ tail, tailBlocksCount \} = computeRoundTailCheck\(\{/,
    'roundLanded 必须经 computeRoundTailCheck 按末段切口计算校验指纹',
  );
  assert.match(
    appSrc,
    /return isRoundTailLanded\(\{ persisted, tail, tailBlocksCount, attempt \}\);/,
    'roundLanded 必须经 isRoundTailLanded 校验末段落盘',
  );
  // [重要-4]:渲染期同步缓存已交付队列条目(含 delivery.prev)且有容量上限
  assert.match(
    appSrc,
    /const ids = \[m\.delivery\.uuid, \.\.\.\(Array\.isArray\(m\.delivery\.prev\) \? m\.delivery\.prev : \[\]\)\];/,
    '渲染期必须同步缓存已交付条目及其 delivery.prev 中的旧 uuid',
  );
  assert.match(
    appSrc,
    /while \(map\.size > 64\) map\.delete\(map\.keys\(\)\.next\(\)\.value\);/,
    'steerItemCacheRef 必须有容量上限淘汰最旧条目',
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

  const cutoffSteered = extractCutoffSteeredItems(messages, baseCtx.streamHistCutoff);
  assert.deepEqual(
    cutoffSteered.map((it) => it.steerId),
    ['src-cur-steer-1', 'src-cur-steer-2'],
    'extractCutoffSteeredItems 只抽出本轮被截断的 steered,绝不包含旧轮次 steered',
  );
  assert.deepEqual(cutoffSteered[0].opts, { meta: { attachments: curSteer1.attachments, displayText: '看图改口1' } },
    '抽出条目必须透传附件与 displayText 元数据(R35)');
  assert.equal(cutoffSteered[1].opts, undefined, '无附件/displayText 时不生成空 opts');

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

// ── ④ 边界时间戳(=== sinceTs)、无时间戳与非法时间戳严格互补 ───────────────
{
  const noTsUser = { uuid: 'u-nots', type: 'user', text: '无时间戳普通消息' };
  const noTsSteer = { uuid: 'u-nots-steer', type: 'user', text: '无时间戳并入', steered: true, steerUuid: 's-nots' };
  const badTsSteer = { uuid: 'u-badts-steer', type: 'user', text: '非法时间戳并入', steered: true, steerUuid: 's-badts', timestamp: 'not-a-valid-date' };
  const badTsTurn = { uuid: 't-badts', type: 'turn', text: ['非法时间戳回复'], timestamp: 'invalid' };
  const eqTsUser = { uuid: 'u-eq', type: 'user', text: '恰好等于截断时刻的主提问', timestamp: iso(T_CUT) };
  const eqTsSteer = { uuid: 'u-eq-steer', type: 'user', text: '恰好等于截断时刻的并入', steered: true, steerUuid: 's-eq', timestamp: iso(T_CUT) };

  const all = [noTsUser, noTsSteer, badTsSteer, badTsTurn, eqTsUser, eqTsSteer];
  const visible = evalVisibleMessages({ ...baseCtx, messages: all, visibleChat: [] });
  assert.deepEqual(
    visible.map((m) => m.uuid),
    ['u-nots', 'u-nots-steer', 'u-badts-steer', 't-badts', 'u-eq'],
    '无时间戳与非法时间戳条目一律留在上方历史;ts === sinceTs 视为本回合,steered 被截断而无孪生主提问保留',
  );
  assert.deepEqual(
    extractCutoffSteeredItems(all, baseCtx.streamHistCutoff).map((it) => it.steerId),
    ['s-eq'],
    'extractCutoffSteeredItems 严格按 Number.isFinite(ts) && ts >= sinceTs 与 visibleMessages 互补',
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

// ── ⑥ mergeLiveSteerItems 补全 opts.meta(含已有空 opts 对象) + 三路去重 ──
{
  const merged = mergeLiveSteerItems({
    cutoffSteered: [
      { steerId: 'u-1', text: '缺 opts' },
      { steerId: 'u-1b', text: '有空 opts 但缺 meta', opts: {} },
    ],
    absorbedSteers: [
      { steerId: 'U-1', text: '缺 opts', opts: { meta: { attachments: [{ name: 'x.png' }], displayText: '图1' } } },
      { steerId: 'U-1B', text: '有空 opts 但缺 meta', opts: { meta: { attachments: [{ name: 'y.png' }], displayText: '图2' } } },
      { steerId: 'u-2', text: '刚吸收尚未重拉历史' },
    ],
    queueSteers: [{ steerId: 'u-3', text: '仍在队列等待吸收' }],
    persistedSteerIds: new Set(['old-1']),
  });
  assert.deepEqual(merged.map((m) => m.steerId), ['u-1', 'u-1b', 'u-2', 'u-3'], '三路按顺序合并去重');
  assert.deepEqual(merged[0].opts?.meta, { attachments: [{ name: 'x.png' }], displayText: '图1' },
    'cutoffSteered 无 opts 时从缓存补齐 opts.meta');
  assert.deepEqual(merged[1].opts?.meta, { attachments: [{ name: 'y.png' }], displayText: '图2' },
    'cutoffSteered 仅有空 opts({})缺 meta 时同样从缓存补齐 opts.meta');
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
  assert.deepEqual(evalVisibleMessages({ ...afterCtx, messages: m2 }).map((m) => m.uuid), ['u-old', 't-old-1', 'u-cur']);
  assert.deepEqual(extractCutoffSteeredItems(m2, afterCtx.streamHistCutoff).map((it) => it.steerId), ['src-cur-steer-1']);

  const m3 = [oldUser, oldSteer, oldTurn2, curUser];
  assert.equal(evalVisibleMessages({ ...afterCtx, messages: m3 }), m3, '非 steered 主提问已在末尾时返回原引用');
  assert.deepEqual(extractCutoffSteeredItems(m3, afterCtx.streamHistCutoff), [], '未截断时不抽出旧 steered');

  const m4 = [oldSteer, curTurn1, curSteer1];
  assert.equal(evalVisibleMessages({ ...afterCtx, messages: m4 }), m4, '无非 steered 用户消息时不截断');
  assert.deepEqual(extractCutoffSteeredItems(m4, afterCtx.streamHistCutoff), [], '未截断时不抽出');
}

// ── ⑧ roundLanded 末段切口 / 纯工具 / 极短正文 / 跨 steered 误匹配防御 ──
{
  const txt = (content) => ({ type: 'text', content });
  const tool = (id) => ({ type: 'tool_use', toolCall: { id, name: 'Bash', input: {} } });

  // 8a. 多次并入切段:取最大合法切口之后的正文,不跨切口也不受块间空格影响
  {
    const blocks = [
      txt('第一段回复正文。'), tool('t1'),
      txt('第二段收到并入1后的正文。'), tool('t2'),
      txt('第三段收到并入2后的正文。'), tool('t3'),
      txt('最终收尾回复正文长度超过十五字。'),
    ];
    const check = computeRoundTailCheck({
      orderedBlocks: blocks,
      accumulatedText: blocks.filter((b) => b.type === 'text').map((b) => b.content).join(''),
      steerIds: ['st-1', 'st-2', 'st-missing'],
      steerAnchors: { 'st-1': 2, 'st-2': 4 },
    });
    assert.equal(check.tailBlocksCount, 3, '从最大切口 4 起算,末段共有 3 个块');
    assert.equal(check.tail, '最终收尾回复正文长度超过十五字。', '末块 >= 15 字直接取末块规整结尾');

    // 段 3 turn 尚未落盘(persisted 停在 steered 2)→ 必须判 false,不能拿段 2 匹配
    const beforeSeg3 = [
      curUser,
      { type: 'turn', text: ['第一段回复正文。'] },
      { type: 'user', steered: true, steerUuid: 'st-1' },
      { type: 'turn', text: ['第二段收到并入1后的正文。'] },
      { type: 'user', steered: true, steerUuid: 'st-2' },
    ];
    assert.equal(isRoundTailLanded({ persisted: beforeSeg3, ...check, attempt: 0 }), false,
      'persisted 末条是 steered 且末段已有产块 → 不得越过 steered 误命中前段');
    assert.equal(isRoundTailLanded({ persisted: beforeSeg3, ...check, attempt: 9 }), true,
      'attempt >= 9 超时兜底仍放行防死等');

    // 段 3 turn 已落盘(多正文块以单空格连接)→ attempt 0 即刻命中 true
    const afterSeg3 = [
      ...beforeSeg3,
      { type: 'turn', text: ['第三段收到并入2后的正文。', '最终收尾回复正文长度超过十五字。'] },
    ];
    assert.equal(isRoundTailLanded({ persisted: afterSeg3, ...check, attempt: 0 }), true,
      '末段 turn 落盘后 attempt 0 即刻命中');
  }

  // 8b. 段 2 纯工具无正文:tail 必须为空(不拿段 1 正文假阴性空等),且须等段 2 turn 落盘在 steered 之后
  {
    const blocks = [txt('段1很长的正文说明接下来要干嘛。'), tool('t1'), tool('t2')];
    const check = computeRoundTailCheck({
      orderedBlocks: blocks,
      accumulatedText: '段1很长的正文说明接下来要干嘛。',
      steerIds: ['st-1'],
      steerAnchors: { 'st-1': 2 },
    });
    assert.equal(check.tail, '', '段 2 纯工具无正文 → tail 为空串,不拿段 1 正文');
    assert.equal(check.tailBlocksCount, 1, '段 2 有 1 个工具块');

    const onlySteer = [curUser, { type: 'turn', text: ['段1很长的正文说明接下来要干嘛。'] }, { type: 'user', steered: true, steerUuid: 'st-1' }];
    assert.equal(isRoundTailLanded({ persisted: onlySteer, ...check, attempt: 0 }), false,
      '段 2 工具 turn 尚未落盘(末条还是 steered)→ 返回 false');
    const withSeg2Tool = [...onlySteer, { type: 'turn', text: [], toolCalls: [{ id: 't2' }] }];
    assert.equal(isRoundTailLanded({ persisted: withSeg2Tool, ...check, attempt: 0 }), true,
      '段 2 纯工具 turn 落盘后 attempt 0 立即返回 true(无假阴性空等)');
  }

  // 8c. 末段极短正文("< 15 字",如 "OK"):拼接末段全部非空正文块以单空格连接,防 "OK" 误命中前段或块间缺空格
  {
    const blocks = [
      txt('前段先说 OK 然后继续执行任务。'), tool('t1'),
      txt('已按并入调整方案完成步骤A。'), tool('t2'),
      txt('OK'),
    ];
    const check = computeRoundTailCheck({
      orderedBlocks: blocks,
      accumulatedText: blocks.filter((b) => b.type === 'text').map((b) => b.content).join(''),
      steerIds: ['st-1'],
      steerAnchors: { 'st-1': 2 },
    });
    assert.equal(check.tail, '已按并入调整方案完成步骤A。 OK',
      '末块 < 15 字时以单空格拼接末段全部非空正文块,对齐 lastTurn.text.join(" ")');

    const halfPersisted = [
      curUser,
      { type: 'turn', text: ['前段先说 OK 然后继续执行任务。'] },
      { type: 'user', steered: true, steerUuid: 'st-1' },
      { type: 'turn', text: ['已按并入调整方案完成步骤A。'] }, // 末块 "OK" 尚未落盘
    ];
    assert.equal(isRoundTailLanded({ persisted: halfPersisted, ...check, attempt: 0 }), false,
      '末段尾部 "OK" 尚未落盘时返回 false');
    const fullPersisted = [
      ...halfPersisted.slice(0, -1),
      { type: 'turn', text: ['已按并入调整方案完成步骤A。', 'OK'] },
    ];
    assert.equal(isRoundTailLanded({ persisted: fullPersisted, ...check, attempt: 0 }), true,
      '末段完整落盘后单空格拼接精确命中');
  }

  // 8d. legacy 无 orderedBlocks 回落 accumulatedText;accumulatedText 为空(/clear)返回空 tail
  {
    const legacy = computeRoundTailCheck({ orderedBlocks: [], accumulatedText: '普通非流式回复内容' });
    assert.equal(legacy.tail, '普通非流式回复内容');
    assert.equal(legacy.tailBlocksCount, 0);

    const cleared = computeRoundTailCheck({ orderedBlocks: [txt('(no content)')], accumulatedText: '' });
    assert.equal(cleared.tail, '');
  }

  // 8e. 末段正文流式期点未吸收并入(anchor === blocks.length 或越界)与原型链键防御
  {
    const blocks = [
      txt('第一段正文。'), tool('t1'),
      txt('末段正在流式输出的最终回复正文超过十五字。'),
    ];
    const check = computeRoundTailCheck({
      orderedBlocks: blocks,
      accumulatedText: '第一段正文。末段正在流式输出的最终回复正文超过十五字。',
      steerIds: ['st-absorbed', 'st-pending-at-end', 'st-beyond', 'toString', 'constructor'],
      steerAnchors: { 'st-absorbed': 2, 'st-pending-at-end': blocks.length, 'st-beyond': blocks.length + 5 },
    });
    assert.equal(check.tailBlocksCount, 1, '忽略末尾切口 a >= blocks.length,仅采纳前面确有后续块的切口 2');
    assert.equal(check.tail, '末段正在流式输出的最终回复正文超过十五字。',
      '末段未吸收并入不得把 tailBlocks 切空,须保留末段正文 tail 校验');

    // 无已吸收并入、仅有末尾未吸收并入(anchor === blocks.length)时同样不切空
    const onlyEndSteer = computeRoundTailCheck({
      orderedBlocks: [txt('整轮单段正文回复超过十五个字符。')],
      accumulatedText: '整轮单段正文回复超过十五个字符。',
      steerIds: ['ST-END'],
      steerAnchors: { 'st-end': 1 },
    });
    assert.equal(onlyEndSteer.tailBlocksCount, 1, '单段正文末尾未吸收并入(a===1)不得切空');
    assert.equal(onlyEndSteer.tail, '整轮单段正文回复超过十五个字符。', '保留单段正文 tail 校验,防假阳性提前清本地副本');
    assert.equal(
      isRoundTailLanded({ persisted: [curUser, { type: 'turn', text: ['旧的半成品'] }], ...onlyEndSteer, attempt: 0 }),
      false,
      '末段正文尚未落盘时必须返回 false',
    );
  }
}

console.log('✅ check-r308-steer-cutoff-order: 全部 8 组行为与契约断言通过');
