#!/usr/bin/env node
// 分叉截断点自检(r222 起分叉由开发包 forkSession 完成,这里只测两个纯函数;端到端在 tests/unit/check-r222-native-fork.mjs)。
// forkCutoff 把页面给的锚点换算成交给开发包的 upToMessageId:须纳入锚点那一轮的全部内容(tool_result + 末条 assistant)、
// 停在下一条真提问之前,不留悬空 tool_use;锚点在最后一轮 = 整份;旧分支上的锚点、文件里没有的锚点要分别认出来。
import assert from 'node:assert/strict';
import { forkCutoff, isRealUserQuestion } from '../server/services/fork-native.js';

const SID = '11111111-2222-4333-8444-555555555555';
let seq = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const text = (t) => [{ type: 'text', text: t }];
const rec = (type, parent, content, extra = {}) => ({
  type, uuid: nextId(), parentUuid: parent ? parent.uuid : null, sessionId: SID, isSidechain: false,
  message: { role: type, content }, ...extra,
});
// 开发包 getSessionMessages 的结果只用到 uuid(按当前分支顺序)
const branchOf = (...recs) => recs.map((r) => ({ type: r.type, uuid: r.uuid }));

// ── isRealUserQuestion ──
assert.equal(isRealUserQuestion({ type: 'user', message: { content: '问' } }), true, '字符串提问');
assert.equal(isRealUserQuestion({ type: 'user', message: { content: '   ' } }), false, '空白提问不算');
assert.equal(isRealUserQuestion({ type: 'user', message: { content: text('问') } }), true, '文字块提问');
assert.equal(isRealUserQuestion({ type: 'user', message: { content: ['问'] } }), true, '字符串块提问');
assert.equal(isRealUserQuestion({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } }), false, '工具结果不算');
assert.equal(isRealUserQuestion({ type: 'user', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_result' }] } }), false, '文字 + 工具结果不算');
assert.equal(isRealUserQuestion({ type: 'user', isMeta: true, message: { content: '问' } }), false, 'isMeta 不算');
assert.equal(isRealUserQuestion({ type: 'user', isCompactSummary: true, message: { content: '摘要' } }), false, '压缩摘要不算');
assert.equal(isRealUserQuestion({ type: 'assistant', message: { content: text('答') } }), false, '助手不算');
assert.equal(isRealUserQuestion(null), false, 'null 不抛');

// ── 三轮会话:Q1 → A1 → Q2 → A2a(tool_use) → T2(tool_result) → A2b → Q3 → A3 ──
const Q1 = rec('user', null, text('Q1'));
const A1 = rec('assistant', Q1, text('A1'));
const Q2 = rec('user', A1, text('Q2'));
const A2a = rec('assistant', Q2, [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]);
const T2 = rec('user', A2a, [{ type: 'tool_result', tool_use_id: 't1', content: 'file' }]);
const AT = rec('attachment', T2, undefined, { attachment: { type: 'todo_reminder' } });
const P = rec('progress', A2a, undefined, { data: { type: 'hook_progress' } });
const A2b = rec('assistant', AT, text('A2 final'));
const Q3 = rec('user', A2b, text('Q3'));
const A3 = rec('assistant', Q3, text('A3'));
const records = [Q1, A1, Q2, A2a, P, T2, AT, A2b, Q3, A3];
const branch = branchOf(Q1, A1, Q2, A2a, T2, A2b, Q3, A3); // 附件、progress 不在开发包的分支上

assert.deepEqual(forkCutoff(records, branch, null), { cutoff: undefined, via: 'whole' }, '无锚点 = 整份');
for (const [name, anchor] of [['Q2', Q2], ['A2a', A2a], ['T2', T2], ['A2b', A2b]]) {
  assert.equal(forkCutoff(records, branch, anchor.uuid).cutoff, A2b.uuid, `${name}:截到第 2 轮末条 A2b`);
}
assert.equal(forkCutoff(records, branch, Q1.uuid).cutoff, A1.uuid, 'Q1:只到 A1');
assert.equal(forkCutoff(records, branch, Q3.uuid).cutoff, undefined, 'Q3:最后一轮 = 整份');
assert.equal(forkCutoff(records, branch, A3.uuid).cutoff, undefined, 'A3:最后一轮 = 整份');
assert.deepEqual(forkCutoff(records, branch, AT.uuid), { cutoff: A2b.uuid, via: 'branch-ancestor' }, '附件锚点:沿父链找分支上的祖先');
assert.equal(forkCutoff(records, branch, P.uuid).cutoff, A2b.uuid, 'progress 锚点同上');
assert.deepEqual(forkCutoff(records, branch, nextId()), { notFound: true, via: 'absent' }, '文件里没有的锚点');

// 下一条真提问的父记录不在文件里:截到分支上它前面那一条
const Q3x = rec('user', { uuid: nextId() }, text('Q3x'));
assert.deepEqual(forkCutoff([Q1, A1, Q3x], branchOf(Q1, A1, Q3x), Q1.uuid), { cutoff: A1.uuid, via: 'branch-prev' }, '父记录缺失时取分支上的前一条');

// ── 旧分支:Q2old / A2old 在文件里排在新分支前面,不在当前分支上 ──
const Q2old = rec('user', A1, text('Q2 old'));
const A2old = rec('assistant', Q2old, text('A2 old'));
const withOld = [Q1, A1, Q2old, A2old, Q2, A2a, T2, AT, A2b, Q3, A3];
const oldCut = forkCutoff(withOld, branch, A2old.uuid);
assert.equal(oldCut.notFound, true, '旧分支上的锚点:不分叉');
assert.notEqual(oldCut.via, 'absent', '旧分支与「文件里没有」要分开(409 / 404)');
assert.equal(forkCutoff(withOld, branch, Q2.uuid).cutoff, A2b.uuid, '当前分支上的锚点不受旧分支影响');

// ── 压缩:Q1 → A1 → Q2 → A2 → 边界 → 摘要 → Q3 → A3;开发包只给最后一段的分支 ──
const C1 = rec('user', null, text('C-Q1'));
const C1a = rec('assistant', C1, text('C-A1'));
const C2 = rec('user', C1a, text('C-Q2'));
const C2a = rec('assistant', C2, text('C-A2'));
const B = { type: 'system', subtype: 'compact_boundary', uuid: nextId(), parentUuid: null, logicalParentUuid: C2a.uuid, sessionId: SID };
const SUM = rec('user', B, '摘要正文', { isCompactSummary: true });
const C3 = rec('user', SUM, text('C-Q3'));
const C3a = rec('assistant', C3, text('C-A3'));
const compacted = [C1, C1a, C2, C2a, B, SUM, C3, C3a];
const lastSeg = branchOf(B, SUM, C3, C3a);
assert.deepEqual(forkCutoff(compacted, lastSeg, C1.uuid), { cutoff: C1a.uuid, via: 'pre-compact-file-order' }, '压缩前第 1 轮:按文件顺序到 C-A1');
assert.equal(forkCutoff(compacted, lastSeg, C2.uuid).cutoff, SUM.uuid, '压缩前最后一轮:按文件顺序到下一条真提问之前(含边界与摘要,同改动前)');
assert.equal(forkCutoff(compacted, lastSeg, C3.uuid).cutoff, undefined, '压缩后最后一轮 = 整份');

console.log('check-fork: all assertions passed');
