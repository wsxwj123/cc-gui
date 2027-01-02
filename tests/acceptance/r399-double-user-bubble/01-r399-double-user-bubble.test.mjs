import test from 'node:test';
import assert from 'node:assert/strict';

const USER_ECHO_URL = new URL('../../../client/src/utils/userEcho.js', import.meta.url).href;
const textOf = (m) => (Array.isArray(m?.text) ? m.text.join('') : (m?.text || ''));
const iso = (offsetMs) => new Date(Date.parse('2027-01-02T12:00:00.000Z') + offsetMs).toISOString();

// ==================== 复现用例（修复前必须 FAIL） ====================

test('T01 复现: 新消息已落盘为历史末条且 AI 尚未输出回复或命令时，dropStaleUserEchoes 立即消重不双显', async () => {
  const { dropStaleUserEchoes } = await import(USER_ECHO_URL);

  // 1a) 无 messageUuid 的普通同文本 / 归一化空白文本，历史末条即本条用户消息（无后续 turn）
  const histTailPlain = [
    { uuid: 'h-prev-u', type: 'user', text: '上一轮问题', timestamp: iso(0) },
    { uuid: 'h-prev-t', type: 'turn', text: ['上一轮回复'], timestamp: iso(2_000) },
    { uuid: 'h-curr-u', type: 'user', text: '排查一下双气泡问题', timestamp: iso(10_200) },
  ];
  const localPlain = [
    { uuid: 'chat-user-1000', type: 'user', text: '排查一下双气泡问题   ', timestamp: iso(10_000) },
  ];
  assert.deepEqual(
    dropStaleUserEchoes(localPlain, histTailPlain, textOf),
    [],
    '历史末条已落盘同一用户消息（尚无 AI turn）时，必须立即隐藏本地乐观气泡防止双渲染',
  );

  // 1b) 带 messageUuid 一等主键命中历史末条：即便文本因附件标签/自动续跑文案/斜杠命令重构不同，
  // 且跨设备时钟偏差使客户端 entryTs 明显晚于服务端 hitAt，也必须精确消重
  const sharedUuid = '9f1c2b3a-4d5e-4f6a-8b7c-1234567890ab';
  const histTailByUuid = [
    { uuid: sharedUuid, type: 'user', text: '<command-message>check</command-message>\n/check', timestamp: iso(10_000) },
  ];
  const localByUuid = [
    {
      uuid: 'chat-user-2000',
      messageUuid: sharedUuid.toUpperCase(),
      type: 'user',
      text: '/check',
      timestamp: iso(25_000), // 模拟远程设备时钟比宿主机快 15 秒
    },
  ];
  assert.deepEqual(
    dropStaleUserEchoes(localByUuid, histTailByUuid, textOf),
    [],
    'messageUuid 命中已渲染历史末条时必须无条件隐藏本地副本（无视文本形态差异与跨端时钟差）',
  );
});

test('T02 复现: 多条同文本并发按 messageUuid 精确剔除已落盘项并保留未落盘项，且 steered 不误消普通提问', async () => {
  const { dropStaleUserEchoes } = await import(USER_ECHO_URL);

  // 2a) 本地同时有 U1（已落盘于历史末条）与 U2（500ms 后同文本连发、尚未落盘）
  const u1 = '11111111-1111-4111-8111-111111111111';
  const u2 = '22222222-2222-4222-8222-222222222222';
  const histU1Tail = [
    { uuid: u1, type: 'user', text: '继续', timestamp: iso(10_100) },
  ];
  const localFirst = { uuid: 'chat-user-1', messageUuid: u1, type: 'user', text: '继续', timestamp: iso(10_000) };
  const localSecond = { uuid: 'chat-user-2', messageUuid: u2, type: 'user', text: '继续', timestamp: iso(10_500) };
  assert.deepEqual(
    dropStaleUserEchoes([localFirst, localSecond], histU1Tail, textOf),
    [localSecond],
    '已按 messageUuid 落盘的 U1 必须隐藏，不同 messageUuid 且未落盘的 U2 必须保留',
  );

  // 2b) 历史中仅有 steered:true 的并入消息与普通主提问同文本且 messageUuid 不同，不得误消普通主提问
  const histSteeredOnly = [
    { uuid: 'h-u0', type: 'user', text: '初始问题', timestamp: iso(0) },
    { uuid: 'h-steer-1', type: 'user', steered: true, text: '补充一下', timestamp: iso(5_000) },
    { uuid: 'h-t1', type: 'turn', text: ['好的'], timestamp: iso(6_000) },
  ];
  const localNormal = {
    uuid: 'chat-user-3',
    messageUuid: '33333333-3333-4333-8333-333333333333',
    type: 'user',
    text: '补充一下',
    timestamp: iso(5_200),
  };
  assert.deepEqual(
    dropStaleUserEchoes([localNormal], histSteeredOnly, textOf),
    [localNormal],
    '历史中的 steered 并入消息不应通过文本兜底误消普通主提问气泡',
  );
});

// ==================== 相邻既有功能回归（修复前必须 PASS） ====================

test('T03 回归: 历史已推进去重、不同文本保留、间隔 >1500ms 同文本二次连发保留、非 user 条目不动', async () => {
  const { dropStaleUserEchoes } = await import(USER_ECHO_URL);

  const histAdvanced = [
    { uuid: 'h1', type: 'user', text: '继续', timestamp: iso(10_000) },
    { uuid: 'r1', type: 'turn', text: ['已完成'], timestamp: iso(12_000) },
  ];
  const staleOld = { uuid: 'chat-user-old', type: 'user', text: '继续', timestamp: iso(10_000) };
  const freshRepeat = { uuid: 'chat-user-new', type: 'user', text: '继续', timestamp: iso(20_000) };
  const diffPrompt = { uuid: 'chat-user-diff', type: 'user', text: '换个问题', timestamp: iso(10_000) };
  const btwNote = { uuid: 'btw-1', type: 'btw', text: '旁问', timestamp: iso(10_000) };
  const denialNote = { uuid: 'denied-1', type: 'denial', message: '已拦截', timestamp: iso(10_000) };

  assert.deepEqual(
    dropStaleUserEchoes([staleOld, freshRepeat, diffPrompt, btwNote, denialNote], histAdvanced, textOf),
    [freshRepeat, diffPrompt, btwNote, denialNote],
  );
});

test('T04 回归: /compact 与 /clear 控制命令气泡零提前容差结清与不误删', async () => {
  const {
    dropStaleUserEchoes,
    isControlUserBubbleSettled,
    dropSettledControlUserBubbles,
  } = await import(USER_ECHO_URL);

  const compactBubble = { uuid: 'chat-user-c1', type: 'user', ownerKey: 's1', text: '/compact focus', timestamp: iso(10_000) };
  const oldDivider = [{ type: 'compact', timestamp: iso(9_999) }];
  const liveDivider = [{ type: 'compact', _live: true, timestamp: iso(10_000) }];
  const settledDivider = [{ type: 'compact', timestamp: iso(10_000) }];

  assert.equal(isControlUserBubbleSettled(compactBubble, oldDivider, textOf), false);
  assert.equal(isControlUserBubbleSettled(compactBubble, liveDivider, textOf), false);
  assert.equal(isControlUserBubbleSettled(compactBubble, settledDivider, textOf), true);
  assert.deepEqual(dropStaleUserEchoes([compactBubble], oldDivider, textOf), [compactBubble]);
  assert.deepEqual(dropStaleUserEchoes([compactBubble], settledDivider, textOf), []);

  const clearBubble = { uuid: 'chat-user-cl1', type: 'user', ownerKey: 's1', text: '/clear', timestamp: iso(10_000) };
  const nextTurnHist = [{ uuid: 'h-next', type: 'user', text: '新话题', timestamp: iso(10_500) }];
  assert.deepEqual(
    dropSettledControlUserBubbles([clearBubble], nextTurnHist, { ownerKeys: ['s1'], textOf }),
    [],
  );
});
