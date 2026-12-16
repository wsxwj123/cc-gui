#!/usr/bin/env node
// r244(第二处):重新打开一个还在跑的子代理页面 —— 先画已落盘的历史,再接实时流进来的部分;
// 流里已落盘的内容按消息 uuid 去掉;子代理结束后重读历史,以历史为准。
// 对象:client/src/utils/agentView.js 的 agentLiveBlocks(去重)与 agentDisplayMessages(拼接),都是纯函数。
// node tests/unit/check-r244-subagent-live-history.mjs
import assert from 'node:assert/strict';
import { agentLiveBlocks, agentDisplayMessages } from '../../client/src/utils/agentView.js';

const txt = (content) => ({ type: 'text', content });
const think = (content) => ({ type: 'thinking', content });
const tool = (id, result = null) => ({ type: 'tool_use', toolCall: { id, name: 'Bash', input: { command: 'ls' }, result } });
const ids = (blocks) => blocks.map((b) => (b.type === 'tool_use' ? b.toolCall.id : b.content));

// 读回的历史:派发提示 + 一个回合,回合由 u1 u2 u3 三条助手记录组成(服务端读子代理转写时给 recordUuids)。
const history = [
  { uuid: 'p0', type: 'user', text: '派发任务' },
  { uuid: 'u1', type: 'turn', text: ['甲'], thinking: ['想'], toolCalls: [], blocks: [think('想'), txt('甲'), tool('t1', { content: 'ok' })], recordUuids: ['u1', 'u2', 'u3'] },
];
// 流(页面在子代理跑到一半时才开始收):u2、u3 已落盘;u4、u5 是读历史之后才流进来的。
const streamBlocks = [txt('甲'), tool('t1'), txt('乙'), tool('t2')];
const streamMarks = [{ uuid: 'u2', at: 0 }, { uuid: 'u3', at: 1 }, { uuid: 'u4', at: 2 }, { uuid: 'u5', at: 3 }];

// 1. 去重:已落盘的 u2 / u3 去掉,只留 u4 / u5 的块,顺序不变。
assert.deepEqual(ids(agentLiveBlocks(streamBlocks, { historyMessages: history, streamMarks })), ['乙', 't2']);
// 2. 没读历史:流式块原样全留。
assert.equal(agentLiveBlocks(streamBlocks, { historyMessages: null, streamMarks }).length, 4);
// 3. 认不出属于哪条消息的块(没有消息标记)照旧保留 —— 宁可重复,不丢内容。
assert.equal(agentLiveBlocks(streamBlocks, { historyMessages: history, streamMarks: [] }).length, 4);
// 4. 同一起点的两条标记:后到的那条管这一块(先到的那条没产出块)。
assert.deepEqual(ids(agentLiveBlocks([txt('乙')], { historyMessages: history, streamMarks: [{ uuid: 'u3', at: 0 }, { uuid: 'u4', at: 0 }] })), ['乙']);
// 5. 回合自己的 uuid(首条记录)也算已落盘(不带 recordUuids 的响应)。
assert.deepEqual(agentLiveBlocks([txt('甲')], { historyMessages: [{ uuid: 'u2', type: 'turn', blocks: [] }], streamMarks: [{ uuid: 'u2', at: 0 }] }), []);
// 6. 水合条目(块的前段就是读历史时写进来的历史块):historyBlockCount 之前的不画,之后的照样按 uuid 去重。
{
  const hydratedBlocks = [think('想'), txt('甲'), tool('t1'), txt('乙'), tool('t2')];
  const marks = [{ uuid: 'u4', at: 3 }, { uuid: 'u5', at: 4 }];
  assert.deepEqual(ids(agentLiveBlocks(hydratedBlocks, { historyMessages: history, historyBlockCount: 3, streamMarks: marks })), ['乙', 't2']);
  const reread = [history[0], { ...history[1], recordUuids: ['u1', 'u2', 'u3', 'u4', 'u5'] }];
  assert.deepEqual(agentLiveBlocks(hydratedBlocks, { historyMessages: reread, historyBlockCount: 3, streamMarks: marks }), []);
}

// 7. 拼接(在跑):历史在前,流里还没落盘的部分接成一个 'streaming' 回合在后;派发提示只来自历史,不重复加。
{
  const agent = { id: 'toolu_x', status: 'working', prompt: '派发任务', blocks: streamBlocks, streamMarks, historyMessages: history, startedAt: 1_700_000_000_000 };
  const msgs = agentDisplayMessages(agent, { running: true });
  assert.deepEqual(msgs.map((m) => m.uuid), ['p0', 'u1', 'streaming']);
  assert.deepEqual(ids(msgs[2].blocks), ['乙', 't2']);
  assert.deepEqual(msgs[2].toolCalls.map((tc) => tc.id), ['t2']);
}
// 8. 结束后以历史为准:重读的历史含全部记录 → 流式回合整段去掉,只剩历史。
{
  const reread = [history[0], { ...history[1], recordUuids: ['u1', 'u2', 'u3', 'u4', 'u5'] }];
  const agent = { id: 'toolu_x', status: 'done', blocks: streamBlocks, streamMarks, historyMessages: reread };
  assert.deepEqual(agentDisplayMessages(agent, { running: false }).map((m) => m.uuid), ['p0', 'u1']);
}
// 9. 没读到历史的实时条目:与改动前相同(派发提示 + 全部流式块)。
{
  const agent = { id: 'toolu_x', status: 'working', prompt: '派发任务', blocks: streamBlocks, streamMarks };
  const msgs = agentDisplayMessages(agent, { running: true });
  assert.deepEqual(msgs.map((m) => m.type), ['user', 'turn']);
  assert.equal(msgs[1].blocks.length, 4);
}
console.log('check-r244-subagent-live-history: 9 组全部通过');
