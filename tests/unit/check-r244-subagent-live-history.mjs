#!/usr/bin/env node
// r244(第二处):重新打开一个还在跑的子代理页面 —— 先画已落盘的历史,再接实时流进来的部分;
// 流里已落盘的内容按消息 uuid 去掉;子代理结束后重读历史,以历史为准。
// 对象:client/src/utils/agentView.js 的 agentLiveBlocks(去重)与 agentDisplayMessages(拼接),都是纯函数。
// node tests/unit/check-r244-subagent-live-history.mjs
import assert from 'node:assert/strict';
import { agentLiveBlocks, agentDisplayMessages, agentStreamMark, endedHistoryReplacesLive } from '../../client/src/utils/agentView.js';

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

// 7. 拼接(在跑):历史在前,流里还没落盘的部分接在后面;派发提示只来自历史,不重复加。
//    r244c 改期望:在跑时这一轮已落盘的部分(历史最后一个回合 u1)与没落盘的部分接成同一个 'streaming' 回合
//    (主会话同样一轮一个在跑气泡,状态行挂在这一轮最后一个工作组的头行),不再拆成 u1 + streaming 两个气泡。
{
  const agent = { id: 'toolu_x', status: 'working', prompt: '派发任务', blocks: streamBlocks, streamMarks, historyMessages: history, startedAt: 1_700_000_000_000 };
  const msgs = agentDisplayMessages(agent, { running: true });
  assert.deepEqual(msgs.map((m) => m.uuid), ['p0', 'streaming']);
  assert.deepEqual(ids(msgs[1].blocks), ['想', '甲', 't1', '乙', 't2']);
  assert.deepEqual(msgs[1].toolCalls.map((tc) => tc.id), ['t1', 't2']);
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
// ── r244c:去重除记录编号外也按工具调用编号、API 消息编号 + 块序号认;结束后只显示历史 ──
// 内容块(整条 assistant 消息里的样子)与喂流:标记由被测的 agentStreamMark 记;块按 store 的并块规则追加
// (applyAgentDeltaQueue / appendAgentTool:与末块同为正文 / 思考并进末块,报错原文单独成块,末块在 historyBlockCount 之前不并)。
const C = { think: (t) => ({ type: 'thinking', thinking: t }), text: (t) => ({ type: 'text', text: t }), tool: (id) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }) };
function feed(agent, ev) {
  const floor = agent.historyBlockCount || 0;
  const mark = agentStreamMark(agent.blocks, agent.streamMarks, { uuid: ev.uuid, messageId: ev.mid, content: ev.content, errorText: !!ev.errorText, floor });
  if (mark) agent.streamMarks = [...agent.streamMarks, mark];
  for (const c of ev.content) {
    if (c.type === 'tool_use') { agent.blocks = [...agent.blocks, tool(c.id)]; continue; }
    const body = c.type === 'text' ? c.text : c.thinking;
    if (!body) continue;
    const last = agent.blocks[agent.blocks.length - 1];
    if (ev.errorText && c.type === 'text') agent.blocks = [...agent.blocks, { type: 'text', content: body, errorText: true }];
    else if (last && last.type === c.type && !last.errorText && agent.blocks.length > floor) agent.blocks = [...agent.blocks.slice(0, -1), { ...last, content: last.content + body }];
    else agent.blocks = [...agent.blocks, { type: c.type, content: body }];
  }
}
const fresh = () => ({ blocks: [], streamMarks: [] });

// 10. 形态一(真命令行:一条上游消息按内容块拆成多条事件 / 多条记录,实时编号 = 记录编号)
{
  const a = fresh();
  feed(a, { uuid: 'r1', mid: 'M', content: [C.think('想')] });
  feed(a, { uuid: 'r2', mid: 'M', content: [C.text('甲')] });
  feed(a, { uuid: 'r3', mid: 'M', content: [C.tool('t1')] });
  // 同一消息编号下块序号跨事件连续编(服务端读转写时跨记录同样连续编,recordBlockKeys)
  assert.deepEqual(a.streamMarks.map((m) => m.parts.map((p) => p.key)), [['msg:M#0'], ['msg:M#1'], ['tool:t1']]);
  const turn = { uuid: 'r1', type: 'turn', blocks: [think('想'), txt('甲'), tool('t1')], toolCalls: [{ id: 't1' }], recordUuids: ['r1', 'r2', 'r3'], recordBlockKeys: ['M#0', 'M#1'] };
  assert.deepEqual(agentLiveBlocks(a.blocks, { historyMessages: [turn], streamMarks: a.streamMarks }), []);
  // 不靠记录编号,只靠消息编号 + 块序号与工具调用编号:同样全部认出
  const noUuid = { ...turn, uuid: 'x', recordUuids: [] };
  assert.deepEqual(agentLiveBlocks(a.blocks, { historyMessages: [noUuid], streamMarks: a.streamMarks }), []);
  // 工具调用那条记录还没写进转写:只留工具卡
  const partial = { ...noUuid, blocks: [think('想'), txt('甲')], toolCalls: [] };
  assert.deepEqual(ids(agentLiveBlocks(a.blocks, { historyMessages: [partial], streamMarks: a.streamMarks })), ['t1']);
}
// 11. 形态二(一条记录装多个块,实时事件另起编号;本套件假命令行即此形态)
{
  const a = fresh();
  feed(a, { uuid: 'live-1', mid: 'M2', content: [C.text('先跑一条命令'), C.tool('t9')] });
  feed(a, { uuid: 'live-2', mid: 'M3', content: [C.think('再想'), C.text('读历史之后才流进来')] });
  const turn = { uuid: 'rec-1', type: 'turn', blocks: [txt('先跑一条命令'), tool('t9')], toolCalls: [{ id: 't9' }], recordUuids: ['rec-1'], recordBlockKeys: ['M2#0'] };
  assert.deepEqual(ids(agentLiveBlocks(a.blocks, { historyMessages: [turn], streamMarks: a.streamMarks })), ['再想', '读历史之后才流进来']);
  // 块序号相同、消息编号不同:认不出,不误删
  const other = { uuid: 'rec-9', type: 'turn', blocks: [txt('别的')], toolCalls: [], recordBlockKeys: ['M9#0'] };
  assert.equal(agentLiveBlocks(a.blocks, { historyMessages: [other], streamMarks: a.streamMarks }).length, 4);
}
// 12. 两条消息的正文并进了同一块:只有前一条落盘 → 整块保留(宁可重复,不丢);两条都落盘 → 去掉
{
  const a = fresh();
  feed(a, { uuid: 'l1', mid: 'A', content: [C.text('前半')] });
  feed(a, { uuid: 'l2', mid: 'B', content: [C.text('后半')] });
  assert.equal(a.blocks.length, 1);
  assert.deepEqual(a.streamMarks.map((m) => m.parts.map((p) => p.i)), [[0], [0]]);
  const onlyA = { uuid: 'h', type: 'turn', blocks: [txt('前半')], toolCalls: [], recordBlockKeys: ['A#0'] };
  assert.equal(agentLiveBlocks(a.blocks, { historyMessages: [onlyA], streamMarks: a.streamMarks }).length, 1);
  assert.deepEqual(agentLiveBlocks(a.blocks, { historyMessages: [{ ...onlyA, recordBlockKeys: ['A#0', 'B#0'] }], streamMarks: a.streamMarks }), []);
}
// 13. 块号推算跟着并块规则走:报错原文单独成块,之后的正文不并进报错块;末块在 historyBlockCount 之前不并入
{
  const a = fresh();
  feed(a, { uuid: 'e0', mid: 'N', content: [C.text('正文')] });
  feed(a, { uuid: 'e1', mid: 'E', content: [C.text('API Error')], errorText: true });
  feed(a, { uuid: 'e2', mid: 'F', content: [C.text('之后')] });
  assert.deepEqual(a.streamMarks.map((m) => m.parts.map((p) => p.i)), [[0], [1], [2]]);
  const b = { blocks: [txt('上一轮')], streamMarks: [], historyBlockCount: 1 };
  feed(b, { uuid: 'n1', mid: 'NEW', content: [C.text('新一轮')] });
  assert.deepEqual(ids(b.blocks), ['上一轮', '新一轮']);
  assert.deepEqual(b.streamMarks[0].parts.map((p) => p.i), [1]);
}
// 14. 结束后重读了历史(historyFinal + historyBlockCount = 结束时的块数):只显示历史,实时内容一概不画 —— 编号全对不上也一样
{
  const a = fresh();
  feed(a, { uuid: 'z1', mid: 'Z', content: [C.text('甲'), C.tool('t1')] });
  const hist = [{ uuid: 'p0', type: 'user', text: '派发任务' }, { uuid: 'h1', type: 'turn', blocks: [txt('甲'), tool('t1', { content: 'ok' })], toolCalls: [{ id: 't1', result: { content: 'ok' } }] }];
  const agent = { id: 'toolu_x', status: 'stopped', blocks: a.blocks, streamMarks: [], historyMessages: hist, historyFinal: true, historyBlockCount: a.blocks.length };
  assert.deepEqual(agentDisplayMessages(agent, { running: false }).map((m) => m.uuid), ['p0', 'h1']);
  // 对照:不丢弃实时内容时,对不上编号的实时那份会再画一遍(L11 修前的现象)
  assert.deepEqual(agentDisplayMessages({ ...agent, historyFinal: false, historyBlockCount: 0 }, { running: false }).map((m) => m.uuid), ['p0', 'h1', 'agent-live:toolu_x']);
}
// 15. 在跑、实时内容都已落盘(L11 运行中):历史最后一个回合接成在跑回合;实时已回执而历史里还没结果的工具补上实时结果
{
  const a = fresh();
  feed(a, { uuid: 'live-1', mid: 'M2', content: [C.text('先跑命令'), C.tool('t9')] });
  a.blocks = a.blocks.map((b) => (b.type === 'tool_use' ? { ...b, toolCall: { ...b.toolCall, result: { content: 'done' } } } : b));
  const hist = [{ uuid: 'p0', type: 'user', text: '派发任务' }, { uuid: 'rec-1', type: 'turn', timestamp: 'T1', blocks: [txt('先跑命令'), tool('t9')], toolCalls: [{ id: 't9', name: 'Bash', input: {}, result: null }], recordBlockKeys: ['M2#0'] }];
  const agent = { id: 'toolu_x', status: 'working', blocks: a.blocks, streamMarks: a.streamMarks, historyMessages: hist };
  const msgs = agentDisplayMessages(agent, { running: true });
  assert.deepEqual(msgs.map((m) => m.uuid), ['p0', 'streaming']);
  assert.deepEqual(ids(msgs[1].blocks), ['先跑命令', 't9']);
  assert.deepEqual(msgs[1].blocks[1].toolCall.result, { content: 'done' });
  assert.equal(msgs[1].timestamp, 'T1');
  const idle = agentDisplayMessages(agent, { running: false });
  assert.deepEqual(idle.map((m) => m.uuid), ['p0', 'rec-1']);
  assert.deepEqual(idle[1].toolCalls[0].result, { content: 'done' });
  assert.equal(hist[1].toolCalls[0].result, null); // 读回的历史本身不改
}
// 16. 历史是结束后读的、之后被续派唤醒(historyFinal + 在跑):新一轮单独成在跑回合,不并进上一轮,首段正文不被丢弃
{
  const hist = [{ uuid: 'p0', type: 'user', text: '派发任务' }, { uuid: 'h1', type: 'turn', blocks: [txt('上一轮')], toolCalls: [] }];
  const a = { blocks: [txt('上一轮')], streamMarks: [], historyBlockCount: 1 };
  feed(a, { uuid: 'n1', mid: 'NEW', content: [C.text('新一轮')] });
  const agent = { id: 'toolu_x', status: 'working', blocks: a.blocks, streamMarks: a.streamMarks, historyMessages: hist, historyFinal: true, historyBlockCount: 1 };
  const msgs = agentDisplayMessages(agent, { running: true });
  assert.deepEqual(msgs.map((m) => m.uuid), ['p0', 'h1', 'streaming']);
  assert.deepEqual(ids(msgs[2].blocks), ['新一轮']);
}
// 17. 停止 / 出错后只画历史时(L11 停止后),历史回合里还没回执的工具补合成终态(「已停止」),Agent 工具不补;
//     完成的不补;条目已停止而运行判据仍说在跑(两个判据不一致的窗口)时,接成的在跑回合按原规则补;读回的历史本身不改。
{
  const hist = [{ uuid: 'p0', type: 'user', text: '派发任务' }, { uuid: 'h1', type: 'turn', blocks: [txt('甲'), tool('t1'), { type: 'tool_use', toolCall: { id: 'ag', name: 'Agent', input: {}, result: null } }], toolCalls: [{ id: 't1', name: 'Bash', input: {}, result: null }, { id: 'ag', name: 'Agent', input: {}, result: null }] }];
  const base = { id: 'toolu_x', blocks: [txt('甲'), tool('t1')], streamMarks: [], historyMessages: hist, historyFinal: true, historyBlockCount: 2 };
  const stoppedMsgs = agentDisplayMessages({ ...base, status: 'stopped' }, { running: false });
  assert.deepEqual(stoppedMsgs.map((m) => m.uuid), ['p0', 'h1']);
  assert.equal(stoppedMsgs[1].blocks[1].toolCall.result?.interrupted, true);
  assert.equal(stoppedMsgs[1].toolCalls[0].result?.interrupted, true);
  assert.equal(stoppedMsgs[1].blocks[2].toolCall.result, null);
  assert.equal(agentDisplayMessages({ ...base, status: 'error' }, { running: false })[1].blocks[1].toolCall.result?.interrupted, true);
  assert.equal(agentDisplayMessages({ ...base, status: 'done' }, { running: false })[1].blocks[1].toolCall.result, null);
  assert.equal(agentDisplayMessages({ ...base, status: 'stopped', historyFinal: false }, { running: true }).at(-1).blocks[1].toolCall.result?.interrupted, true);
  assert.equal(hist[1].blocks[1].toolCall.result, null);
}
// ── r244d:子代理页面与主会话的两处有意差别(源码断言:JSX 进不了 node,只钉关键判据)──
const { readFileSync } = await import('node:fs');
const srcOf = (rel) => readFileSync(new URL('../../client/src/' + rel, import.meta.url), 'utf8');
const listSrc = srcOf('components/MessageList.jsx');
const turnSrc = srcOf('components/TurnBubble.jsx');
const subSrc = srcOf('components/SubagentView.jsx');
const appSrc = srcOf('App.jsx');
const subList = (subSrc.match(/<MessageList\b[\s\S]*?\/>/) || [''])[0];
const appList = (appSrc.match(/<MessageList\b[\s\S]*?\/>/) || [''])[0];
const turnEl = (listSrc.match(/<TurnBubble\b[\s\S]*?\/>/) || [''])[0];
// 18. 第 1 项:子代理页面不画「重做此工具」。按钮只在 onRetryTool 为真时画;消息列表只在调用方传了工具级重做回调时
//     才给回合传包装函数,子代理页面不传;主会话恒传,行为不变。
{
  assert.ok(subList && appList && turnEl, '两处 <MessageList> 与消息列表里的 <TurnBubble> 都要找得到');
  assert.match(turnSrc, /\{onRetryTool && \(/, '「重做此工具」按钮只在 onRetryTool 为真时画');
  assert.match(turnEl, /onRetryTool=\{onRetryTool \? getToolCb\(msg\) : undefined\}/, '调用方没传工具级重做回调时不给回合传包装函数');
  assert.doesNotMatch(subList, /onRetryTool/, '子代理页面不传工具级重做回调');
  assert.match(appList, /onRetryTool=\{stableRetryTool\}/, '主会话照旧传工具级重做回调');
}
// 19. 第 2 项:子代理页面的用量行只显示 token 与命中率、不显示金额(金额只在任务卡上);主会话不传开关,页面不变。
{
  assert.match(subList, /\bhideCost\b/, '子代理页面给消息列表传 hideCost');
  assert.doesNotMatch(appList, /hideCost/, '主会话不传 hideCost');
  assert.match(listSrc, /liveHostValue = null, hideCost = false \}\) \{/, '消息列表的 hideCost 默认关');
  assert.match(turnEl, /hideCost=\{hideCost\}/, '消息列表把开关交给回合');
  assert.match(turnSrc, /function TurnBubbleInner\(\{[^}]*, hideCost = false \}\)/, '回合的 hideCost 默认关');
  assert.match(turnSrc, /<UsageDisplay message=\{turn\} hideCost=\{hideCost\} \/>/, '回合把开关交给用量行');
  assert.match(turnSrc, /function UsageDisplay\(\{ message, hideCost = false \}\)/, '用量行的 hideCost 默认关');
  assert.match(turnSrc, /const cost = hideCost \? null : computeCostForMessage\(message, provider\);/, '关金额时不按单价表算金额');
  assert.match(turnSrc, /const unavailable = cost \|\| hideCost \? null : costUnavailableReason\(/, '关金额时也不画「未定价」之类的费用说明');
  assert.match(turnSrc, /const authoritative = !hideCost && official && /, '关金额时也不画命令行上报的官方金额');
}
// 20. 第 4 项:子代理结束后重读的历史一个回合都没有(转写还没写到)而实时块不为空 → 不覆盖,保留实时内容;
//     有回合 → 覆盖(结束后以历史为准);没有回合、实时块也为空 → 照常写入(没有可丢的内容)。
{
  const promptOnly = [{ uuid: 'p0', type: 'user', text: '派发任务' }];
  const withTurn = [...promptOnly, { uuid: 'h1', type: 'turn', blocks: [txt('甲')], toolCalls: [] }];
  const liveBlocks = [txt('甲'), tool('t1')];
  assert.equal(endedHistoryReplacesLive(promptOnly, liveBlocks), false, '没有回合、实时块不为空:不覆盖');
  assert.equal(endedHistoryReplacesLive([], liveBlocks), false, '读回空列表:不覆盖');
  assert.equal(endedHistoryReplacesLive(withTurn, liveBlocks), true, '有回合:以历史为准');
  assert.equal(endedHistoryReplacesLive(promptOnly, []), true, '实时块为空:照常写入');
  assert.equal(endedHistoryReplacesLive(promptOnly, undefined), true, '没有实时块:照常写入');
  // 页面效果:不覆盖时照旧画派发提示 + 实时回复;照旧覆盖则只剩派发提示(修前现象)
  const agent = { id: 'toolu_x', status: 'done', prompt: '派发任务', blocks: liveBlocks, streamMarks: [] };
  assert.deepEqual(agentDisplayMessages(agent, { running: false }).map((m) => m.type), ['user', 'turn']);
  assert.deepEqual(agentDisplayMessages({ ...agent, historyMessages: promptOnly, historyFinal: true, historyBlockCount: liveBlocks.length }, { running: false }).map((m) => m.type), ['user']);
  // 子代理页面结束后重读历史,先过这道判据再写(源码断言)
  assert.match(subSrc, /if \(ended && !endedHistoryReplacesLive\(res\.messages, cur\.blocks\)\) return;/, '子代理页面结束后重读历史要先过判据');
}
console.log('check-r244-subagent-live-history: 20 组全部通过');
