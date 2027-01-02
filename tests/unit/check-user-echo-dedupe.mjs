#!/usr/bin/env node
// 渲染层去重与会话选择一致性自检：
// - 一等主键 messageUuid 精确匹配（无视历史位置、文本形态差异与跨端时钟差）；
// - 归一化/压缩空白同文本 + 连发防误删时间窗兜底（末条已落盘立即消重，不等待 AI 产出回复/命令）；
// - 并发双发不同 messageUuid 保留未落盘项、steered 不误消普通提问；
// - isSameSessionSelection 正式会话与草稿会话判据。
import assert from 'node:assert/strict';
import {
  dropStaleUserEchoes,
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
// t6 空集/无 fetch 文本函数
{
  assert.deepEqual(dropStaleUserEchoes([], [], textOf), []);
  assert.equal(dropStaleUserEchoes([u('l', 'x', base)], [u('h', 'x', base), t('r', 'y', base)]).length, 0);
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
// t9 历史中 steered:true 并入消息不得通过文本兜底误消普通主提问
{
  const hist = [
    u('h0', '初始问题', '2026-10-21T11:48:40.000Z'),
    u('h-steer', '补充说明', '2026-10-21T11:48:50.000Z', { steered: true }),
    t('r1', '好的', '2026-10-21T11:48:52.000Z'),
  ];
  const local = [u('chat-user-3', '补充说明', '2026-10-21T11:48:50.200Z', { messageUuid: '33333333-3333-4333-8333-333333333333' })];
  assert.deepEqual(
    dropStaleUserEchoes(local, hist, textOf),
    local,
    'steered 历史条目不误消普通主提问',
  );
}
// t10 辅助导出：normalizeUserEchoText / squashUserEchoText / userEchoMessageUuids
{
  assert.equal(normalizeUserEchoText('  a\t\n  b  '), 'a b');
  assert.equal(squashUserEchoText('  a\t\n  b  '), 'ab');
  assert.deepEqual(
    userEchoMessageUuids({ uuid: 'chat-user-123', messageUuid: '  ABC-123 ' }),
    ['abc-123'],
    '忽略 chat- 前缀乐观 uuid，收集归一化小写 messageUuid',
  );
  assert.deepEqual(
    userEchoMessageUuids({ uuid: 'DEF-456', messageUuid: 'def-456' }),
    ['def-456'],
    '同一 UUID 去重只保留一份',
  );
  assert.deepEqual(userEchoMessageUuids({ uuid: 'chat-user-123' }), []);
  assert.deepEqual(userEchoMessageUuids(null), []);
}
// t11 isSameSessionSelection 正式会话与草稿会话判据
{
  assert.equal(
    isSameSessionSelection(
      { sessionId: 's1', projectHash: 'p1', title: 'A' },
      { sessionId: 's1', projectHash: 'p1', title: 'B' },
    ),
    true,
    '同一正式会话不同对象引用返回 true',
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
console.log('check-user-echo-dedupe: all passed');
