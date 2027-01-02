#!/usr/bin/env node
// 渲染层去重与会话选择一致性自检：
// - 一等主键 messageUuid（含 mergedUuids）精确匹配（无视历史位置、文本形态差异与跨端时钟差）；
// - 归一化/压缩空白同文本 + 连发防误删时间窗兜底（末条已落盘立即消重，且禁止异 UUID 旧历史误杀新气泡）；
// - 并发双发不同 messageUuid 保留未落盘项、steered 不误消普通提问；
// - isSameSessionSelection 正式会话与草稿会话判据；
// - App.jsx 真实 visibleMessages + makePersistedIndex + dropStaleUserEchoes 联合不变量回归。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  dropStaleUserEchoes,
  isControlUserBubbleSettled,
  normalizeUserEchoText,
  squashUserEchoText,
  userEchoMessageUuids,
  isSameSessionSelection,
} from '../../client/src/utils/userEcho.js';

const textOf = (m) => (Array.isArray(m?.text) ? m.text.join('') : (m?.text || ''));
const u = (uuid, text, ts, extra = {}) => ({ uuid, type: 'user', text, timestamp: ts, ...extra });
const t = (uuid, text, ts) => ({ uuid, type: 'turn', text, timestamp: ts });
const base = '2026-10-21T11:48:50.000Z';

// t1 历史已推进(句后有回复)→ 本地副本被隐藏
{
  const hist = [u('h1', '合并；主机名是什么？', base), t('r1', '回复', '2026-10-21T11:48:55.000Z')];
  const local = [u('chat-user-1', '合并；主机名是什么？', base)];
  assert.deepEqual(dropStaleUserEchoes(local, hist, textOf), [], '历史已推进 → 本地副本撤掉');
}
// t2 历史末条已落盘同一用户消息(AI 尚未产出回复/命令)→ 立即消重不双显
{
  const hist = [u('h1', '合并； 主机名是什么？', base)];
  const local = [u('chat-user-1', '合并；主机名是什么？  ', base)];
  assert.deepEqual(dropStaleUserEchoes(local, hist, textOf), [], '历史末条已落盘 → 立即隐藏本地乐观气泡不双显');
}
// t3 不同文本不动
{
  const hist = [u('h1', '别的话', base), t('r1', '回复', '2026-10-21T11:48:55.000Z')];
  const local = [u('chat-user-1', '合并；主机名是什么？', base)];
  assert.equal(dropStaleUserEchoes(local, hist, textOf).length, 1, '文本不同 → 不动');
}
// t4 同一句话连发两次:后发的那条(时间戳晚 > 1500ms)保留
{
  const hist = [u('h1', '继续', base), t('r1', '回复', '2026-10-21T11:48:55.000Z')];
  const local = [u('chat-user-1', '继续', '2026-10-21T11:49:00.000Z')];
  assert.equal(dropStaleUserEchoes(local, hist, textOf).length, 1, '后发的同文本消息保留');
}
// t5 多个重复无 messageUuid 本地副本全撤;非 user 条目不动;归一化空白
{
  const hist = [u('h1', '合并； 主机名是什么？', base), t('r1', '回复', '2026-10-21T11:48:55.000Z')];
  const local = [u('chat-user-1', '合并；主机名是什么？', base), u('chat-user-2', '合并；主机名是什么？', base), { uuid: 'btw-1', type: 'btw', text: 'x' }];
  const out = dropStaleUserEchoes(local, hist, textOf);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'btw');
}
// t6 空集/无 fetch 文本函数（无 messageUuid 的本地乐观气泡按默认 textOf 正常消重；异真实 UUID 禁止误杀）
{
  assert.deepEqual(dropStaleUserEchoes([], [], textOf), []);
  assert.equal(dropStaleUserEchoes([u('chat-user-l', 'x', base)], [u('h', 'x', base), t('r', 'y', base)]).length, 0);
  assert.equal(
    dropStaleUserEchoes([u('l-real-id', 'x', base)], [u('h-real-id', 'x', base), t('r', 'y', base)]).length,
    1,
    '双方均带不同真实 UUID 时禁止文本兜底误杀',
  );
}
// t7 messageUuid 一等主键匹配（大小写不敏感、无视文本形态差异与跨端时钟偏差、历史末条立即消重）
{
  const sid = '9f1c2b3a-4d5e-4f6a-8b7c-1234567890ab';
  const hist = [u(sid, '<command-message>check</command-message>\n/check', '2026-10-21T11:48:40.000Z')];
  const local = [u('chat-user-99', '/check', '2026-10-21T11:49:10.000Z', { messageUuid: sid.toUpperCase() })];
  assert.deepEqual(
    dropStaleUserEchoes(local, hist, textOf),
    [],
    'messageUuid 命中历史 user 时应无条件消重（无视文本差异与时钟偏差）',
  );
}
// t8 并发双发同文本不同 messageUuid：已落盘项精确消重，未落盘项保留
{
  const u1 = '11111111-1111-4111-8111-111111111111';
  const u2 = '22222222-2222-4222-8222-222222222222';
  const hist = [u(u1, '继续', '2026-10-21T11:48:50.100Z')];
  const l1 = u('chat-user-1', '继续', '2026-10-21T11:48:50.000Z', { messageUuid: u1 });
  const l2 = u('chat-user-2', '继续', '2026-10-21T11:48:50.500Z', { messageUuid: u2 });
  assert.deepEqual(
    dropStaleUserEchoes([l1, l2], hist, textOf),
    [l2],
    '已落盘的 u1 撤除，同文本但不同 messageUuid 且尚未落盘的 u2 保留',
  );
}
// t8b 致命 #1 回归：l1 已结算离场后，同机 <1.5s 连发与客户端慢于服务端 5s 时异 UUID 旧历史不得吞掉 l2
{
  const u1 = '11111111-1111-4111-8111-111111111111';
  const u2 = '22222222-2222-4222-8222-222222222222';
  const h1 = u(u1, '继续', '2026-10-21T11:48:50.000Z');
  const l2Fast = u('chat-user-2', '继续', '2026-10-21T11:48:50.400Z', { messageUuid: u2 });
  const l2SlowClock = u('chat-user-3', '继续', '2026-10-21T11:48:45.000Z', { messageUuid: u2 });
  assert.deepEqual(
    dropStaleUserEchoes([l2Fast], [h1], textOf),
    [l2Fast],
    'l1 离场后 <1.5s 同文本连发，异 UUID 旧历史 h1 不得误杀 l2',
  );
  assert.deepEqual(
    dropStaleUserEchoes([l2SlowClock], [h1], textOf),
    [l2SlowClock],
    '客户端时钟慢于服务端 5s 时，异 UUID 旧历史 h1 不得误杀 l2',
  );
  // 历史记录无真实 UUID 时仍兼容文本+时间窗兜底
  const hUntracked = { type: 'user', text: '继续', timestamp: '2026-10-21T11:48:50.000Z' };
  assert.deepEqual(
    dropStaleUserEchoes([l2Fast], [hUntracked], textOf),
    [],
    '历史条目无真实 UUID 时保持文本+时间窗兜底兼容',
  );
}
// t8c mergedUuids 合批消息精确消重
{
  const u1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const u2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const histMerged = u(u1, '第一句\n第二句', '2026-10-21T11:48:50.000Z', { mergedUuids: [u1, u2.toUpperCase()] });
  const localSecond = u('chat-user-m2', '第二句', '2026-10-21T11:48:50.300Z', { messageUuid: u2 });
  assert.deepEqual(
    dropStaleUserEchoes([localSecond], [histMerged], textOf),
    [],
    'mergedUuids 中的成员 UUID 必须命中第一轮精确消重',
  );
}
// t9 历史中 steered:true 并入消息（无论 UUID 相同或不同）在第一轮与第二轮均不误消普通主提问
{
  const sameId = '33333333-3333-4333-8333-333333333333';
  const diffId = '44444444-4444-4444-8444-444444444444';
  const hist = [
    u('h0', '初始问题', '2026-10-21T11:48:40.000Z'),
    u(sameId, '补充说明', '2026-10-21T11:48:50.000Z', { steered: true }),
    t('r1', '好的', '2026-10-21T11:48:52.000Z'),
  ];
  const localSameUuid = u('chat-user-3a', '补充说明', '2026-10-21T11:48:50.200Z', { messageUuid: sameId });
  const localDiffUuid = u('chat-user-3b', '补充说明', '2026-10-21T11:48:50.200Z', { messageUuid: diffId });
  const localNoUuid = u('chat-user-3c', '补充说明', '2026-10-21T11:48:50.200Z');
  assert.deepEqual(
    dropStaleUserEchoes([localSameUuid, localDiffUuid, localNoUuid], hist, textOf),
    [localSameUuid, localDiffUuid, localNoUuid],
    'steered 历史条目无论同 UUID、异 UUID 或无 UUID 均不误消普通主提问',
  );
}
// t9b Windows CRLF (\r\n) vs macOS LF (\n) 换行归一化一致
{
  const hist = [u('h-eol', '第一行\n第二行\n第三行', base)];
  const local = [u('chat-user-eol', '第一行\r\n第二行\r\n第三行', base)];
  assert.equal(normalizeUserEchoText('a\r\nb\nc'), normalizeUserEchoText('a\nb\nc'));
  assert.equal(squashUserEchoText('a\r\nb\nc'), squashUserEchoText('a\nb\nc'));
  assert.deepEqual(dropStaleUserEchoes(local, hist, textOf), [], 'CRLF 与 LF 换行归一化后应一致消重');
}
// t10 辅助导出：normalizeUserEchoText / squashUserEchoText / userEchoMessageUuids（含 mergedUuids）
{
  assert.equal(normalizeUserEchoText('  a\t\r\n  b  '), 'a b');
  assert.equal(squashUserEchoText('  a\t\r\n  b  '), 'ab');
  assert.deepEqual(
    userEchoMessageUuids({ uuid: 'chat-user-123', messageUuid: '  ABC-123 ' }),
    ['abc-123'],
    '忽略 chat- 前缀乐观 uuid，收集归一化小写 messageUuid',
  );
  assert.deepEqual(
    userEchoMessageUuids({ uuid: 'DEF-456', messageUuid: 'def-456', mergedUuids: ['GHI-789', 'chat-user-skip', 'def-456', '  '] }),
    ['def-456', 'ghi-789'],
    '合并 messageUuid/uuid/mergedUuids 并去重且过滤 chat- 与空串',
  );
  assert.deepEqual(userEchoMessageUuids({ uuid: 'chat-user-123' }), []);
  assert.deepEqual(userEchoMessageUuids(null), []);
}
// t11 isSameSessionSelection 正式会话与草稿会话判据（含大小写 UUID、缺 projectHash、sideBranchDraft）
{
  assert.equal(
    isSameSessionSelection(
      { sessionId: 'S1-ABC', projectHash: 'p1', title: 'A' },
      { sessionId: ' s1-abc ', projectHash: 'p1', title: 'B' },
    ),
    true,
    '同一正式会话不同对象引用与大小写 UUID 返回 true',
  );
  assert.equal(
    isSameSessionSelection(
      { sessionId: 's1', projectHash: 'p1' },
      { sessionId: 's2', projectHash: 'p1' },
    ),
    false,
    '不同 sessionId 返回 false',
  );
  assert.equal(
    isSameSessionSelection(
      { sessionId: 's1', projectHash: 'p1' },
      { sessionId: 's1', projectHash: 'p2' },
    ),
    false,
    '不同 projectHash 返回 false',
  );
  assert.equal(
    isSameSessionSelection({ sessionId: 's1' }, { sessionId: 's1' }),
    false,
    '双方均缺失 projectHash 必须返回 false',
  );
  assert.equal(
    isSameSessionSelection({ sessionId: 's1', projectHash: '' }, { sessionId: 's1', projectHash: '' }),
    false,
    '双方 projectHash 为空串必须返回 false',
  );
  assert.equal(
    isSameSessionSelection({ sessionId: 's1', projectHash: '   ' }, { sessionId: 's1', projectHash: '   ' }),
    false,
    '双方 projectHash 为纯空白串必须返回 false',
  );
  assert.equal(
    isSameSessionSelection({ projectHash: 'p1', draftId: '   ' }, { projectHash: 'p1', draftId: '   ' }),
    false,
    '双方 draftId 为纯空白串必须返回 false',
  );
  assert.equal(
    isSameSessionSelection({ projectHash: ' p1 ', draftId: ' d1 ' }, { projectHash: 'p1', draftId: 'd1' }),
    true,
    '合法 projectHash 与 draftId 首尾空白规范化后一致返回 true',
  );
  assert.equal(
    isSameSessionSelection(
      { projectHash: 'p1', draftId: 'd1', sideBranchDraft: false },
      { projectHash: 'p1', draftId: 'd1', sideBranchDraft: true },
    ),
    false,
    'sideBranchDraft 标志不同必须返回 false',
  );
  assert.equal(
    isSameSessionSelection(
      { projectHash: 'p1', draftId: 'd1', title: '草稿' },
      { projectHash: 'p1', draftId: 'd1', title: '新对象' },
    ),
    true,
    '同一草稿会话不同对象引用返回 true',
  );
  assert.equal(
    isSameSessionSelection(
      { projectHash: 'p1', draftId: 'd1' },
      { projectHash: 'p1', draftId: 'd2' },
    ),
    false,
    '不同 draftId 返回 false',
  );
  assert.equal(
    isSameSessionSelection(
      { projectHash: 'p1', draftId: 'd1' },
      { projectHash: 'p1', draftId: 'd1', sessionId: 's1' },
    ),
    false,
    '草稿升级为正式会话必须返回 false（走 isPromotion 分支）',
  );
  assert.equal(
    isSameSessionSelection({ projectHash: 'p1' }, { projectHash: 'p1' }),
    false,
    '无 sessionId 且无 draftId 返回 false',
  );
  assert.equal(isSameSessionSelection(null, { sessionId: 's1', projectHash: 'p1' }), false);
}

// t12 App.jsx 真实 visibleMessages + makePersistedIndex + dropStaleUserEchoes 联合不变量回归
{
  const appSrc = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  const msgTextMatch = appSrc.match(/^const msgTextOf = [^\n]+;/m);
  assert.ok(msgTextMatch, 'App.jsx 中应存在 msgTextOf 定义');

  // 提取真实 visibleMessages useMemo 函数体
  const vmStartMarker = 'const visibleMessages = useMemo(() => {';
  const vmEndMarker = '}, [messages, streamHistCutoff, streamOwnerKey, sessionQueueKey, visibleChat]);';
  const vmStart = appSrc.indexOf(vmStartMarker);
  const vmEnd = appSrc.indexOf(vmEndMarker, vmStart + vmStartMarker.length);
  assert.ok(vmStart > 0 && vmEnd > vmStart, '应能提取 visibleMessages useMemo 函数体');
  const evalVisibleMessages = new Function(
    'normalizeUserEchoText',
    'squashUserEchoText',
    'userEchoMessageUuids',
    `${msgTextMatch[0]}\n`
    + `return function evalVisibleMessages({ messages, streamHistCutoff, streamOwnerKey, sessionQueueKey, visibleChat = [] }) {\n`
    + `${appSrc.slice(vmStart + vmStartMarker.length, vmEnd)}\n`
    + `};`,
  )(normalizeUserEchoText, squashUserEchoText, userEchoMessageUuids);

  // 提取真实 makePersistedIndex 函数定义
  const mpiStart = appSrc.indexOf('function makePersistedIndex(persisted) {');
  const mpiEnd = appSrc.indexOf('\n// 逐条消息计价求和', mpiStart);
  assert.ok(mpiStart > 0 && mpiEnd > mpiStart, '应能提取 makePersistedIndex 函数体');
  const makePersistedIndex = new Function(
    'normalizeUserEchoText',
    'squashUserEchoText',
    'userEchoMessageUuids',
    'isControlUserBubbleSettled',
    'makeTurnIdentityIndex',
    'localTurnTakenOver',
    `${msgTextMatch[0]}\n${appSrc.slice(mpiStart, mpiEnd)}\nreturn makePersistedIndex;`,
  )(
    normalizeUserEchoText,
    squashUserEchoText,
    userEchoMessageUuids,
    isControlUserBubbleSettled,
    () => ({}),
    () => false,
  );

  const iso = (ms) => new Date(Date.parse('2026-10-21T12:00:00.000Z') + ms).toISOString();
  const u1 = '11111111-1111-4111-8111-111111111111';
  const u2 = '22222222-2222-4222-8222-222222222222';
  const u3 = '33333333-3333-4333-8333-333333333333';

  // 12a 联合不变量：旧轮次 [H1(u1), t1] + 残留 L1(u1) + 新发 L2(u2)
  // visibleMessages 绝不抽走旧轮次 H1(u1)，dropStaleUserEchoes 撤除残留 L1(u1) 保留 L2(u2)，顺序与份数双稳
  {
    const h1 = u(u1, '问题一', iso(0));
    const t1 = t('turn-1', '回复一', iso(2_000));
    const l1Stale = u('chat-user-1', '问题一', iso(0), { messageUuid: u1 });
    const l2Fresh = u('chat-user-2', '问题二', iso(10_000), { messageUuid: u2 });
    const visibleHist = evalVisibleMessages({
      messages: [h1, t1],
      streamHistCutoff: { sinceTs: Date.parse(iso(9_500)), keepUser: true },
      streamOwnerKey: 'sid-1',
      sessionQueueKey: 'sid-1',
      visibleChat: [l1Stale, l2Fresh],
    });
    assert.deepEqual(visibleHist.map((m) => m.uuid), [u1, 'turn-1'], '旧轮次 H1 不得被残留 L1 抽走');
    const renderLocal = dropStaleUserEchoes([l1Stale, l2Fresh], visibleHist, textOf);
    const rendered = [...visibleHist, ...renderLocal];
    assert.deepEqual(
      rendered.map((m) => m.uuid),
      [u1, 'turn-1', 'chat-user-2'],
      '最终渲染顺序严格保持 [H1, t1, L2]，每轮恰 1 份且历史不乱序',
    );
  }

  // 12b 联合不变量：同机 <1.5s 连发 [H1(u1), H2(u2)] + L2(u2)（覆盖 H2 跨端慢于 sinceTs 与正常 >= sinceTs）
  for (const h2TsMs of [10_000 - 2_000, 10_000 + 200]) {
    const h1 = u(u1, '继续', iso(9_600));
    const h2 = u(u2, '继续', iso(h2TsMs));
    const l2 = u('chat-user-2', '继续', iso(10_000), { messageUuid: u2 });
    const visibleHist = evalVisibleMessages({
      messages: [h1, h2],
      streamHistCutoff: { sinceTs: Date.parse(iso(9_900)), keepUser: true },
      streamOwnerKey: 'sid-1',
      sessionQueueKey: 'sid-1',
      visibleChat: [l2],
    });
    assert.deepEqual(visibleHist.map((m) => m.uuid), [u1], 'visibleMessages 仅藏尾部 H2 保留 H1');
    const renderLocal = dropStaleUserEchoes([l2], visibleHist, textOf);
    const rendered = [...visibleHist, ...renderLocal];
    assert.deepEqual(
      rendered.map((m) => m.uuid),
      [u1, 'chat-user-2'],
      `同机 <1.5s 连发最终渲染须为 [H1, L2]（h2TsMs=${h2TsMs}），绝不双边隐藏归 0`,
    );
  }

  // 12c 联合不变量：空串本地气泡不误藏历史空文本气泡（对称校验）
  {
    const hEmpty = u(u3, '   ', iso(10_500));
    const lEmpty = u('chat-user-empty', '', iso(10_000));
    const visibleHist = evalVisibleMessages({
      messages: [hEmpty],
      streamHistCutoff: { sinceTs: Date.parse(iso(10_000)), keepUser: true },
      streamOwnerKey: 'sid-1',
      sessionQueueKey: 'sid-1',
      visibleChat: [lEmpty],
    });
    assert.deepEqual(visibleHist.map((m) => m.uuid), [u3], '空串不入 localUserRawTexts，不靠空文本误藏异消息');
  }

  // 12d makePersistedIndex 回归：异 UUID 隔离、mergedUuids、squash 对齐与空串防护
  {
    const h1 = u(u1, '继续', iso(10_000));
    const hMerged = u(u3, '合批消息', iso(10_500), { mergedUuids: [u3, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'] });
    const hUntracked = { type: 'user', text: '无号 空白 文本', timestamp: iso(12_000) };
    const idx = makePersistedIndex([h1, hMerged, hUntracked]);

    // 客户端慢于服务端 5s，异 UUID 旧历史 H1 不得把未落盘 L2 误判成已落盘
    assert.equal(
      idx.has(u('chat-user-2', '继续', iso(5_000), { messageUuid: u2 })),
      false,
      '异 UUID 旧历史不得在客户端慢于服务端时误判新气泡已落盘',
    );
    // mergedUuids 精确命中
    assert.equal(
      idx.has(u('chat-user-m', '不同文案', iso(20_000), { messageUuid: 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC' })),
      true,
      'mergedUuids 成员命中应直接返回 true',
    );
    // 无真实 UUID 历史按 squashUserEchoText 对齐命中（含 CRLF 与空白差异）
    assert.equal(
      idx.has(u('chat-user-sq', '无号空白\r\n文本', iso(11_000), { messageUuid: u2 })),
      true,
      '无真实 UUID 历史应通过 userLatestUntracked 的 squash 键对齐命中',
    );
    // 无 messageUuid 本地气泡走 userLatestAll，严格保持 latest >= ts 零容差
    assert.equal(idx.has(u('chat-user-old', '继续', iso(10_000))), true);
    assert.equal(idx.has(u('chat-user-newer', '继续', iso(10_001))), false, '严格保持 latest >= ts 零容差防 R37 误删');
    // 空串永不误匹配
    assert.equal(idx.has(u('chat-user-blank', '   ', iso(0))), false, '空串不误判为已落盘');
  }

  // 12e 重要 #1 回归：客户端慢 5s 连发同文本（H1.ts >= cut.sinceTs），visibleMessages 不得拿异 UUID 的 L2 文本藏掉 H1
  {
    const h1 = u(u1, '继续', iso(5_000));
    const h2 = u(u2, '继续', iso(7_000));
    const l2 = u('chat-user-2', '继续', iso(2_000), { messageUuid: u2 });
    const cut = { sinceTs: Date.parse(iso(2_000)), keepUser: true };

    // 情况 A：H2 已落盘
    const visWithH2 = evalVisibleMessages({
      messages: [h1, h2],
      streamHistCutoff: cut,
      streamOwnerKey: 'sid-1',
      sessionQueueKey: 'sid-1',
      visibleChat: [l2],
    });
    assert.deepEqual(visWithH2.map((m) => m.uuid), [u1], '客户端慢 5s 且 H2 已落盘：H1 保留，仅藏 H2');
    assert.deepEqual(
      [...visWithH2, ...dropStaleUserEchoes([l2], visWithH2, textOf)].map((m) => m.uuid),
      [u1, 'chat-user-2'],
      '客户端慢 5s 且 H2 已落盘：联合结果 H1 与 L2 各恰 1 份，绝不归 0',
    );

    // 情况 B：H2 尚未落盘
    const visWithoutH2 = evalVisibleMessages({
      messages: [h1],
      streamHistCutoff: cut,
      streamOwnerKey: 'sid-1',
      sessionQueueKey: 'sid-1',
      visibleChat: [l2],
    });
    assert.deepEqual(visWithoutH2.map((m) => m.uuid), [u1], '客户端慢 5s 且 H2 未落盘：H1 仍保留不被 L2 误藏');
    assert.deepEqual(
      [...visWithoutH2, ...dropStaleUserEchoes([l2], visWithoutH2, textOf)].map((m) => m.uuid),
      [u1, 'chat-user-2'],
      '客户端慢 5s 且 H2 未落盘：联合结果 H1 与 L2 各恰 1 份',
    );
  }

  // 12f 重要 #2 回归：tailUserBoundaryIdx 不得越过 compact / task-notice 等 isPreCut 保留条目，防历史倒挂
  {
    const h1 = u(u1, '第一问', iso(0));
    const l1Stale = u('chat-user-1', '第一问', iso(0), { messageUuid: u1 });
    const l2Fresh = u('chat-user-2', '第二问', iso(10_000), { messageUuid: u2 });
    const cut = { sinceTs: Date.parse(iso(9_500)), keepUser: true };

    for (const mid of [
      { uuid: 'compact-1', type: 'compact', timestamp: iso(5_000) },
      { uuid: 'notice-1', type: 'task-notice', text: '<task-notification>ok</task-notification>', timestamp: iso(5_000) },
    ]) {
      const vis = evalVisibleMessages({
        messages: [h1, mid],
        streamHistCutoff: cut,
        streamOwnerKey: 'sid-1',
        sessionQueueKey: 'sid-1',
        visibleChat: [l1Stale, l2Fresh],
      });
      assert.deepEqual(
        vis.map((m) => m.uuid),
        [u1, mid.uuid],
        `isPreCut 保留项 ${mid.type} 之前的 H1 绝不被抽走`,
      );
      const rendered = [...vis, ...dropStaleUserEchoes([l1Stale, l2Fresh], vis, textOf)];
      assert.deepEqual(
        rendered.map((m) => m.uuid),
        [u1, mid.uuid, 'chat-user-2'],
        `最终渲染顺序严格保持 [H1, ${mid.uuid}, L2]，不发生时序倒挂`,
      );
    }

    // 反面验证：跨端慢时钟的本轮末尾 [H0, t0, H1(u1, ts=8000)]（其后无任何保留项）仍可正常由本地 L1 单源画
    const h0 = u('00000000-0000-4000-8000-000000000000', '旧问', iso(0));
    const t0 = t('turn-0', '旧答', iso(1_000));
    const hTailSlow = u(u1, '新问', iso(8_000));
    const lTail = u('chat-user-tail', '新问', iso(10_000), { messageUuid: u1 });
    const visTail = evalVisibleMessages({
      messages: [h0, t0, hTailSlow],
      streamHistCutoff: cut,
      streamOwnerKey: 'sid-1',
      sessionQueueKey: 'sid-1',
      visibleChat: [lTail],
    });
    assert.deepEqual(visTail.map((m) => m.uuid), [h0.uuid, 'turn-0'], '本轮末尾慢时钟 user 正常由本地气泡单源渲染');
  }

  // 12g 空文本仅附件同 messageUuid 与异 messageUuid 在三处完全对称
  {
    const att = [{ kind: 'image', name: 'pic.png' }];
    const hAtt = u(u1, '', iso(10_200), { attachments: att });
    const lSame = u('chat-user-att1', '', iso(10_000), { messageUuid: u1, attachments: att });
    const lDiff = u('chat-user-att2', '', iso(10_000), { messageUuid: u2, attachments: att });
    const cut = { sinceTs: Date.parse(iso(10_000)), keepUser: true };

    // 同 messageUuid：三处一致认领
    const idx = makePersistedIndex([hAtt]);
    assert.equal(idx.has(lSame), true, '空文本仅附件同 messageUuid 在 makePersistedIndex 命中');
    assert.equal(idx.has(lDiff), false, '空文本仅附件异 messageUuid 在 makePersistedIndex 不误判');
    assert.deepEqual(
      evalVisibleMessages({ messages: [hAtt], streamHistCutoff: cut, streamOwnerKey: 's', sessionQueueKey: 's', visibleChat: [lSame] }),
      [],
      '空文本仅附件同 messageUuid 在 visibleMessages 由本地气泡单源渲染',
    );
    assert.deepEqual(
      evalVisibleMessages({ messages: [hAtt], streamHistCutoff: cut, streamOwnerKey: 's', sessionQueueKey: 's', visibleChat: [lDiff] }).map((m) => m.uuid),
      [u1],
      '空文本仅附件异 messageUuid 在 visibleMessages 互不误藏',
    );
    assert.deepEqual(dropStaleUserEchoes([lSame], [hAtt], textOf), [], '空文本仅附件同 messageUuid 在 dropStaleUserEchoes 消重');
    assert.deepEqual(dropStaleUserEchoes([lDiff], [hAtt], textOf), [lDiff], '空文本仅附件异 messageUuid 在 dropStaleUserEchoes 保留');
  }

  // 12h 原型链敏感键（__proto__ / constructor / toString）安全无污染
  {
    for (const key of ['__proto__', 'constructor', 'toString']) {
      const hProto = u(key, key, iso(10_100));
      const lProtoSame = u('chat-user-p1', key, iso(10_000), { messageUuid: key });
      const lProtoDiff = u('chat-user-p2', key, iso(10_000), { messageUuid: `${key}-other` });
      const idx = makePersistedIndex([hProto]);
      assert.equal(idx.has(lProtoSame), true, `原型键 ${key} 同 ID 正常命中`);
      assert.equal(idx.has(lProtoDiff), false, `原型键 ${key} 异 ID 不误判`);
      assert.deepEqual(dropStaleUserEchoes([lProtoSame, lProtoDiff], [hProto], textOf), [lProtoDiff]);
      const vis = evalVisibleMessages({
        messages: [hProto],
        streamHistCutoff: { sinceTs: Date.parse(iso(10_000)), keepUser: true },
        streamOwnerKey: 's',
        sessionQueueKey: 's',
        visibleChat: [lProtoDiff],
      });
      assert.deepEqual(vis.map((m) => m.uuid), [key], `原型键 ${key} 异 ID 在 visibleMessages 不误藏`);
    }
  }

  // 12i visibleMessages 无注入内联回退与注入 userEcho.js 导出实现行为完全一致
  {
    const evalVisibleFallback = new Function(
      `${msgTextMatch[0]}\n`
      + `return function evalVisibleMessages({ messages, streamHistCutoff, streamOwnerKey, sessionQueueKey, visibleChat = [] }) {\n`
      + `${appSrc.slice(vmStart + vmStartMarker.length, vmEnd)}\n`
      + `};`,
    )();
    const scenarios = [
      // mergedUuids + 跨端慢时钟尾部
      {
        messages: [
          u(u1, '合批前', iso(1_000)),
          t('t-fb', '答', iso(2_000)),
          u(u2, '合批\n正文', iso(8_000), { mergedUuids: [u2, u3] }),
        ],
        streamHistCutoff: { sinceTs: Date.parse(iso(9_500)), keepUser: true },
        streamOwnerKey: 's',
        sessionQueueKey: 's',
        visibleChat: [u('chat-user-fb', '不同文案', iso(10_000), { messageUuid: u3.toUpperCase() })],
      },
      // 慢时钟异 UUID 同文本 + CRLF
      {
        messages: [u(u1, '第一行\n第二行', iso(5_000)), u(u2, '第一行\n第二行', iso(7_000))],
        streamHistCutoff: { sinceTs: Date.parse(iso(2_000)), keepUser: true },
        streamOwnerKey: 's',
        sessionQueueKey: 's',
        visibleChat: [u('chat-user-fb2', '第一行\r\n第二行', iso(2_000), { messageUuid: u2 })],
      },
      // isPreCut compact 之前的旧轮次
      {
        messages: [u(u1, '旧问', iso(0)), { uuid: 'c-fb', type: 'compact', timestamp: iso(5_000) }],
        streamHistCutoff: { sinceTs: Date.parse(iso(9_500)), keepUser: true },
        streamOwnerKey: 's',
        sessionQueueKey: 's',
        visibleChat: [u('chat-user-fb3', '旧问', iso(0), { messageUuid: u1 })],
      },
    ];
    for (let i = 0; i < scenarios.length; i += 1) {
      const injectedOut = evalVisibleMessages(scenarios[i]).map((m) => m.uuid);
      const fallbackOut = evalVisibleFallback(scenarios[i]).map((m) => m.uuid);
      assert.deepEqual(fallbackOut, injectedOut, `visibleMessages 内联回退与模块导入行为必须一致 (case #${i})`);
    }
  }
}

console.log('check-user-echo-dedupe: all passed');
