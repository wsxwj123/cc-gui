// 子代理(子任务)的【身份 / 来源 / 历史读法】单一实现。
// 三处消费:监控面板(列表与「查看」)、Task 卡(翻历史时水合)、子代理视图(来源标注与停止按钮)。
// 身份 = parentSessionId + toolUseId(与窗格位置/模型名无关);转写读法 = agentSessionId
// + 它所属项目的 projectHash。本文件不 import React/DOM,node 直跑的单测可直接引它。
//
// 为什么不各写一份:任务卡过去把历史按 text/thinking/toolCalls 三个数组拍平再自己拼,
// 时序当场丢失(工具与正文的交错全没了);监控面板又只吃活流,跑完的子代理 0 条目。
// 同一份判据只写一遍,三处才可能长期一致。

import { finalizePendingToolCalls, applyFinalizedToBlocks } from './toolResult.js';
import {
  CONTROLLED_PROMPT_MAX_CHARS as SERVER_CONTROLLED_PROMPT_MAX_CHARS,
  sanitizeUserFollowupText as serverSanitizeUserFollowupText,
} from '../../../server/utils/controlled-prompts.js';

export const TASK_TOOL_NAMES = new Set(['Task', 'Agent']);
export const CONTROLLED_PROMPT_MAX_CHARS = SERVER_CONTROLLED_PROMPT_MAX_CHARS;
// r317:直接复用零 fs / 零 Node 依赖的 server/utils/controlled-prompts.js 同源清洗函数，彻底消除双份漂移。
export const sanitizeUserFollowupText = serverSanitizeUserFollowupText;

export function subagentDraftKey(parentSessionId, agentId) {
  if (!parentSessionId || !agentId) return null;
  return `${parentSessionId}:${agentId}`;
}

/**
 * r317:复开历史普通子代理双键归位纯函数。
 * 优先按同 sessionId 且 (taskId === taskId || agentTaskId === taskId) 命中内存中原条目 origKey；
 * 刷新重连后内存为空时，回落扫描同母会话 sessions 历史元数据 (metaAgent.sessionId === 'agent-' + taskId)。
 */
export function resolveReopenedAgentOrigKey({ activeAgents = {}, sessions = [], sessionId = null, taskId = null } = {}) {
  if (!taskId) return null;
  for (const [k, a] of Object.entries(activeAgents || {})) {
    if (!a) continue;
    if (sessionId && a.sessionId && a.sessionId !== sessionId) continue;
    if (a.taskId === taskId || a.agentTaskId === taskId) return k;
  }
  const expectedAgentSid = `agent-${taskId}`;
  for (const sess of (Array.isArray(sessions) ? sessions : [])) {
    if (!sess) continue;
    if (sessionId && sess.sessionId !== sessionId) continue;
    const hit = (sess.subagents || []).find((m) => m && !m.workflowId && m.sessionId === expectedAgentSid && m.toolUseId);
    if (hit) return hit.toolUseId;
  }
  return null;
}

export const FOLLOWUP_DEADLOCK_ERROR_TEXT = '主会话未能触发子代理复开，已恢复原状态，可重试或返回主会话查看回复。';

/**
 * r317:防死锁回滚纯函数（严格按 turnEpoch 比对；仅当进程确认已退出 procExited===true 或缺省 epoch 流关闭时兜底）。
 * 找出所有归属该 pid 且 followupStarted === false 的未唤醒追问条目，返回需要回滚的补丁清单。
 */
export function collectFollowupDeadlockRollbacks({
  activeAgents = {},
  pid = null,
  settledTurnEpoch = null,
  streamClosed = false,
  procExited = false,
} = {}) {
  if (!pid) return [];
  const pidStr = String(pid);
  const out = [];
  for (const [origKey, a] of Object.entries(activeAgents || {})) {
    if (!a || a.followupStarted !== false) continue;
    if (String(a.followupPid || '') !== pidStr) continue;
    const epochMatched = procExited === true
      || (Number.isFinite(settledTurnEpoch) && Number.isFinite(a.followupTurnEpoch) && a.followupTurnEpoch <= settledTurnEpoch)
      || (streamClosed === true && !Number.isFinite(settledTurnEpoch) && !Number.isFinite(a.followupTurnEpoch));
    if (!epochMatched) continue;
    const prevStatus = a.prevStatusBeforeFollowup || 'done';
    const draftKey = subagentDraftKey(a.sessionId, a.agentTaskId || a.taskId);
    const draftText = typeof a.pendingFollowup?.text === 'string' ? a.pendingFollowup.text : '';
    out.push({
      origKey,
      prevStatus,
      draftKey,
      draftText,
      patch: {
        status: prevStatus,
        terminalAuthoritative: true,
        followupPending: false,
        followupStarted: null,
        followupPid: null,
        followupTurnEpoch: null,
        prevStatusBeforeFollowup: null,
        pendingFollowup: null,
        followupError: FOLLOWUP_DEADLOCK_ERROR_TEXT,
      },
    });
  }
  return out;
}
// 终态词汇与 server 的 AGENT_TERMINAL_STATUSES 同一套(GUI 侧写 done/error/stopped)。
export const AGENT_TERMINAL_STATUSES = new Set(['done', 'error', 'stopped']);
// CLI 的 task-notification 用的是另一套拼写(completed/failed/stopped/killed)—— 两套都要认,
// 但别混用:GUI 条目状态不会写 'completed',通知里也不会写 'done'。
const NOTICE_TERMINAL_STATUSES = new Set(['completed', 'failed', 'stopped', 'killed']);
// 后台启动的子代理:工具结果说"已在后台跑",此刻它还没有终态(CLI 之后会发 task-notification)。
const ASYNC_LAUNCH_RE = /async agent launched|working in the background|已在后台启动/i;

/** 身份键:母会话 + 工具身份。列表去重、迟到响应丢弃、视图归属都用它。 */
export function agentKey(parentSessionId, toolUseId) {
  return `${parentSessionId || ''}|${toolUseId || ''}`;
}

/**
 * 母会话该落在哪个窗格:按 sessionId 身份找,已在任一窗格打开就复用那个窗格(-1 = 没打开)。
 * 刻意不看窗格位置/序号/标题 —— 那正是"查看落在错误母会话上"的来源。
 */
export function locateParentPane(paneSessions, paneCount, parentSessionId) {
  if (!parentSessionId) return -1;
  const list = (paneSessions || []).slice(0, paneCount || 0);
  return list.findIndex((p) => p?.sessionId === parentSessionId);
}

/**
 * 工具结果是否是后台启动回执(async agent launched / working in the background)。
 * 这类结果不代表子代理已完成,仍算在跑;报错结果不算。
 */
export function isAsyncTaskResult(result) {
  if (!result || result.isError) return false;
  const text = typeof result.content === 'string' ? result.content : JSON.stringify(result.content || '');
  return ASYNC_LAUNCH_RE.test(text);
}

/**
 * 运行证据:某母会话的消息里,这条子代理调用现在处于什么状态。
 *   'running' = 还没回结果(前台 Task 在飞),或结果是"后台启动"且此后没有终态通知;
 *   'ended'   = 已有结果(非后台启动)或收到过终态通知;
 *   null      = 这份消息里根本没有它(不是它的母会话,或消息还没加载)—— 不知道就不猜。
 * 与 server 的 agentEvidenceInRecord 同一判据(那边读 jsonl 原始记录,这边读已解析消息)。
 */
export function taskRunEvidence(messages, toolUseId) {
  if (!toolUseId || !Array.isArray(messages)) return null;
  let call = null;
  let sawTerminal = false;
  for (const m of messages) {
    if (!m) continue;
    // task-notification 在 GUI 消息里是 task-notice(带 status/taskId/text),信封正文含
    // <tool-use-id> —— 只有指到本身份的终态才算终态。
    if (m.type === 'task-notice') {
      if (typeof m.text === 'string' && m.text.includes(toolUseId) && NOTICE_TERMINAL_STATUSES.has(m.status)) sawTerminal = true;
      continue;
    }
    if (Array.isArray(m.toolCalls)) {
      for (const tc of m.toolCalls) {
        if (tc && tc.id === toolUseId && TASK_TOOL_NAMES.has(tc.name)) call = tc;
      }
    }
  }
  if (sawTerminal) return 'ended';
  if (!call) return null;
  const result = call.result;
  if (!result) return 'running';            // 前台 Task 还没回结果 = 还在飞
  if (result.isError) return 'ended';
  return isAsyncTaskResult(result) ? 'running' : 'ended';
}

/**
 * 有序展示块拆两半:prompt 走视图自己的"派发任务"气泡,其余按原序交给 CoworkBlocks
 * (与母会话共用同一渲染路径)。view.blocks 由服务端保序,前端不再自己拼。
 */
export function splitHistoryBlocks(blocks) {
  const list = Array.isArray(blocks) ? blocks : [];
  const rest = [];
  let prompt = '';
  for (const b of list) {
    if (b?.type === 'prompt') { if (!prompt && typeof b.content === 'string') prompt = b.content; continue; }
    if (b?.type === 'text' || b?.type === 'thinking' || b?.type === 'tool_use') rest.push(b);
  }
  return { prompt, blocks: rest };
}

/**
 * r244:会话消息 → 有序展示块。规则与服务端 agentViewBlocks 逐条相同:用户消息是 prompt 块,
 * AI 回合沿用 blocks 原顺序,其余类型(通知、压缩分隔等)不进块序列。
 */
export function agentBlocksFromMessages(messages) {
  const blocks = [];
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (m?.type === 'user') blocks.push({ type: 'prompt', content: m.text, uuid: m.uuid, timestamp: m.timestamp });
    else if (m?.type === 'turn') for (const b of (Array.isArray(m.blocks) ? m.blocks : [])) blocks.push(b);
  }
  return blocks;
}

/**
 * r244c:子代理流里一条整条 assistant 消息到达时记下的对账标记(store.noteAgentStreamUuid 调用;纯函数,单测直接测)。
 *   uuid = 这条事件的记录编号(真命令行与转写记录相同);messageId = API 消息编号;count = 内容块总数;
 *   parts = 每个会落成块的内容块落进第几块(i)与它的身份(key):工具调用 = `tool:<id>`,正文 / 思考 = `msg:<message.id>#<序号>`。
 *   序号在同一 message.id 下跨事件连续编(真命令行把一条消息按内容块拆成多条事件、多条记录;服务端读转写按同一规则编,
 *   见 session-reader 的 recordBlockKeys)。块号按 applyAgentDeltaQueue / appendAgentTool 的并块规则推:与末块同为正文 / 思考
 *   (且末块不是报错原文、不在 floor = historyBlockCount 之前)并进末块,报错原文单独成块,工具调用总是新起一块。
 *   at = 第一块的块号(老字段,同义)。
 *   返回 null = 不记(两个编号都没有,或同一记录编号已记过)。
 */
export function agentStreamMark(blocks, marks, { uuid = null, messageId = null, content = [], errorText = false, floor = 0 } = {}) {
  const prev = Array.isArray(marks) ? marks : [];
  const rid = uuid ? String(uuid) : null;
  const mid = messageId ? String(messageId) : null;
  if (!rid && !mid) return null;
  if (rid && prev.some((m) => m && m.uuid === rid)) return null;
  const list = Array.isArray(content) ? content : [];
  const cur = Array.isArray(blocks) ? blocks : [];
  const keepFrom = Number.isFinite(floor) && floor > 0 ? floor : 0;
  let seq = 0;
  if (mid) for (const m of prev) if (m && m.messageId === mid && Number.isFinite(m.count)) seq += m.count;
  let len = cur.length;
  const tail = cur[len - 1];
  let lastType = tail ? tail.type : null;
  let lastErr = !!tail?.errorText;
  const parts = [];
  list.forEach((c, j) => {
    if (c?.type === 'tool_use') {
      parts.push({ i: len, key: c.id ? `tool:${c.id}` : null });
      len += 1; lastType = 'tool_use'; lastErr = false;
      return;
    }
    const kind = (c?.type === 'text' && c.text) ? 'text' : ((c?.type === 'thinking' && c.thinking) ? 'thinking' : null);
    if (!kind) return;
    const key = mid ? `msg:${mid}#${seq + j}` : null;
    const ownBlock = kind === 'text' && !!errorText;
    if (!ownBlock && lastType === kind && !lastErr && len - 1 >= keepFrom) { parts.push({ i: len - 1, key }); return; }
    parts.push({ i: len, key });
    len += 1; lastType = kind; lastErr = ownBlock;
  });
  return { uuid: rid, messageId: mid, count: list.length, at: parts.length ? parts[0].i : cur.length, parts };
}

/**
 * r244:读过历史的子代理条目里,哪些流式块还要接在历史后面画(顺序不变)。
 *   historyBlockCount 之前的块不再画:卡片 / 监控面板水合的条目 = 读历史时一起写进来的历史块;r244c:子代理结束后重读了
 *   历史的条目 = 结束时已流进来的全部块(结束后以历史为准,实时内容整段丢弃,见 SubagentView)。
 *   其余按所属的流式消息对账(streamMarks,agentStreamMark 记下):一块算已落盘(历史已经画了,去掉)要它装着的每个内容块都认得出 ——
 *   记录编号在历史回合里(回合 uuid / recordUuids;真命令行里实时编号与转写记录相同),或工具调用编号在历史里,或
 *   「API 消息编号 # 块序号」在历史回合的 recordBlockKeys 里(r244c:实时事件另起编号、一条记录装多个块时靠后两样)。
 *   认不出的块照旧保留 —— 宁可重复,不丢内容。老形态标记(只有 uuid + 起点 at、没有 parts)按起点归属,与改动前相同。
 */
export function agentLiveBlocks(blocks, { historyMessages = null, historyBlockCount = 0, streamMarks = null } = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  if (!Array.isArray(historyMessages)) return list;
  const start = Math.min(Number.isFinite(historyBlockCount) && historyBlockCount > 0 ? historyBlockCount : 0, list.length);
  const persisted = new Set();
  const persistedKeys = new Set();
  for (const m of historyMessages) {
    if (m?.type !== 'turn') continue;
    if (m.uuid) persisted.add(String(m.uuid));
    for (const u of (Array.isArray(m.recordUuids) ? m.recordUuids : [])) if (u) persisted.add(String(u));
    for (const key of (Array.isArray(m.recordBlockKeys) ? m.recordBlockKeys : [])) if (key) persistedKeys.add(`msg:${key}`);
    for (const b of (Array.isArray(m.blocks) ? m.blocks : [])) if (b?.type === 'tool_use' && b.toolCall?.id) persistedKeys.add(`tool:${b.toolCall.id}`);
    for (const tc of (Array.isArray(m.toolCalls) ? m.toolCalls : [])) if (tc?.id) persistedKeys.add(`tool:${tc.id}`);
  }
  const marks = (Array.isArray(streamMarks) ? streamMarks : [])
    .filter((mk) => mk && Number.isFinite(mk.at) && (mk.uuid || Array.isArray(mk.parts)))
    .map((mk, order) => ({ ...mk, order }))
    .sort((a, b) => (a.at - b.at) || (a.order - b.order));
  const partsByBlock = new Map();
  for (const mk of marks) {
    if (!Array.isArray(mk.parts)) continue;
    for (const p of mk.parts) {
      if (!p || !Number.isFinite(p.i)) continue;
      if (!partsByBlock.has(p.i)) partsByBlock.set(p.i, []);
      partsByBlock.get(p.i).push({ uuid: mk.uuid, key: p.key });
    }
  }
  const known = (p) => !!((p.uuid && persisted.has(String(p.uuid))) || (p.key && persistedKeys.has(p.key)));
  const out = [];
  let k = -1;
  for (let i = start; i < list.length; i++) {
    while (k + 1 < marks.length && marks[k + 1].at <= i) k++;
    const parts = partsByBlock.get(i);
    if (parts) {
      if (parts.every(known)) continue;
    } else if (k >= 0 && !Array.isArray(marks[k].parts) && marks[k].uuid && persisted.has(String(marks[k].uuid))) {
      continue;
    }
    out.push(list[i]);
  }
  return out;
}

// r244c:历史回合里还没回执、实时流已回执的工具调用补上实时结果。在跑时读回的历史里那张工具卡按工具调用编号认出后,
// 实时那张被去掉,结果只在实时那张上;不补的话工具卡会一直转圈到子代理结束。只补空的,历史里已有的结果不动。
function withLiveToolResults(history, blocks) {
  const liveResults = new Map();
  for (const b of blocks) if (b?.type === 'tool_use' && b.toolCall?.id && b.toolCall.result != null) liveResults.set(String(b.toolCall.id), b.toolCall.result);
  if (liveResults.size === 0) return [...history];
  const needs = (tc) => !!tc && tc.result == null && liveResults.has(String(tc.id));
  const fill = (tc) => (needs(tc) ? { ...tc, result: liveResults.get(String(tc.id)) } : tc);
  return history.map((m) => {
    if (m?.type !== 'turn') return m;
    const tcs = Array.isArray(m.toolCalls) ? m.toolCalls : null;
    const bl = Array.isArray(m.blocks) ? m.blocks : null;
    if (!(tcs || []).some(needs) && !(bl || []).some((b) => b?.type === 'tool_use' && needs(b.toolCall))) return m;
    return {
      ...m,
      toolCalls: tcs ? tcs.map(fill) : m.toolCalls,
      blocks: bl ? bl.map((b) => (b?.type === 'tool_use' && needs(b.toolCall) ? { ...b, toolCall: fill(b.toolCall) } : b)) : m.blocks,
    };
  });
}

// r244c:一个回合里还没回执的工具补合成终态(finalizePendingToolCalls:Task / Agent 除外),块里的同一张卡一起改。
function finalizeTurnTools(m) {
  const tcs = Array.isArray(m.toolCalls) ? m.toolCalls : [];
  const bl = Array.isArray(m.blocks) ? m.blocks : null;
  const blockCalls = bl ? bl.filter((b) => b?.type === 'tool_use' && b.toolCall).map((b) => b.toolCall) : [];
  const pending = (tc) => !!tc && !tc.result;
  if (!tcs.some(pending) && !blockCalls.some(pending)) return m;
  return {
    ...m,
    toolCalls: finalizePendingToolCalls(tcs, true),
    ...(bl ? { blocks: applyFinalizedToBlocks(bl, finalizePendingToolCalls(blockCalls, true)) } : {}),
  };
}

/**
 * r244:子代理页面的消息列表(交给与主会话共用的 MessageList),顺序 = 历史在前、流在后。
 *   读过转写(historyMessages)→ 原样用(r244c:历史里还没回执、实时已回执的工具补上实时结果;条目已停止 / 出错且不在跑时,
 *   其余还没回执的工具补合成终态);流式块里还没落盘的部分
 *   (agentLiveBlocks:按记录编号 / 工具调用编号 / API 消息编号 + 块序号去掉已在历史里的)接成一个回合。
 *   r244c:在跑时,这一轮已落盘的部分就是历史的最后一个回合 —— 与流里还没落盘的部分接成同一个在跑回合(主会话同样一轮
 *   一个在跑气泡,状态行挂在这一轮最后一个工作组的头行);历史是结束后读的(historyFinal)时最后一个回合属于已结束的那一轮
 *   (之后被续派唤醒),不接。
 *   没读过(实时条目)→ 派发提示一条用户消息 + 由流式块现拼的一个回合。
 *   现拼回合:在跑时 uuid 用 'streaming'(与主会话流式气泡同一哨兵);条目已停止 / 出错时,对还没回执的工具补合成
 *   终态(finalizePendingToolCalls,与主会话停止同一函数),卡片显示「已停止」而不是一直转圈。
 *   一个回合都没有、但有结果(某些 provider 不流式子代理内部)→ 用结果兜底成一个回合。
 */
export function agentDisplayMessages(agent, { running = false } = {}) {
  if (!agent) return [];
  const id = agent.id || 'agent';
  const blocks = Array.isArray(agent.blocks) ? agent.blocks : [];
  const history = Array.isArray(agent.historyMessages) ? agent.historyMessages : null;
  const startedIso = Number.isFinite(agent.startedAt) ? new Date(agent.startedAt).toISOString() : null;
  const aborted = agent.status === 'stopped' || agent.status === 'error';
  const settled = history ? withLiveToolResults(history, blocks) : [];
  // r244c:停止 / 出错且不在跑 → 历史回合里还没回执的工具同样补合成终态(与下面的实时回合、主会话停止同一函数)。
  // 结束后只画历史、实时内容丢弃,原先由实时回合承担的这一步落到历史回合上,否则卡片一直转圈。
  const out = (history && aborted && !running) ? settled.map((m) => (m?.type === 'turn' ? finalizeTurnTools(m) : m)) : settled;
  if (!history && agent.prompt) out.push({ uuid: `agent-prompt:${id}`, type: 'user', text: agent.prompt, timestamp: startedIso });
  // r317:乐观追问气泡去重仅扫描 history.slice(baseHistoryLen) 新增区间，防止连续发送相同短语被更早历史误消。
  const pendingFollowup = agent?.pendingFollowup && typeof agent.pendingFollowup.text === 'string' && agent.pendingFollowup.text
    ? agent.pendingFollowup
    : null;
  if (pendingFollowup) {
    const baseLen = Number.isFinite(pendingFollowup.baseHistoryLen) && pendingFollowup.baseHistoryLen >= 0
      ? pendingFollowup.baseHistoryLen
      : 0;
    const addedHistory = Array.isArray(history) ? history.slice(baseLen) : [];
    const alreadyInAdded = addedHistory.some(
      (m) => m?.type === 'user' && m.fromCoordinator === true && String(m.text || '').trim() === pendingFollowup.text,
    );
    if (!alreadyInAdded) {
      out.push({
        uuid: `agent-followup-pending:${id}`,
        type: 'user',
        text: pendingFollowup.text,
        fromCoordinator: true,
        pending: true,
        timestamp: Number.isFinite(pendingFollowup.sentAt) ? new Date(pendingFollowup.sentAt).toISOString() : null,
      });
    }
  }
  let live = agentLiveBlocks(blocks, { historyMessages: history, historyBlockCount: agent.historyBlockCount, streamMarks: agent.streamMarks });
  live = live.filter((b) => b && (b.type === 'text' || b.type === 'thinking' || b.type === 'tool_use'));
  const tail = out[out.length - 1];
  const base = (running && history && !agent.historyFinal && tail?.type === 'turn' && Array.isArray(tail.blocks)) ? out.pop() : null;
  if (live.length > 0 || base) {
    let turnBlocks = base ? [...base.blocks, ...live] : live;
    let toolCalls = turnBlocks.filter((b) => b && b.type === 'tool_use' && b.toolCall).map((b) => b.toolCall);
    if (aborted) {
      toolCalls = finalizePendingToolCalls(toolCalls, true);
      turnBlocks = applyFinalizedToBlocks(turnBlocks, toolCalls);
    }
    out.push({
      // 是否「在跑」与标题栏同一判据(SubagentView 的 running,改前 CoworkBlocks 的 isLive 也是它)。
      uuid: running ? 'streaming' : `agent-live:${id}`,
      type: 'turn',
      timestamp: base?.timestamp || startedIso,
      model: agent.model || base?.model || null,
      text: turnBlocks.filter((b) => b && b.type === 'text' && b.content).map((b) => b.content),
      thinking: [],
      toolCalls,
      blocks: turnBlocks,
      startedAt: agent.startedAt ?? null,
      usage: null,
    });
  }
  if (agent.result && !out.some((m) => m && m.type === 'turn')) {
    out.push({
      uuid: `agent-result:${id}`, type: 'turn', timestamp: startedIso, model: agent.model || null,
      text: [typeof agent.result === 'string' ? agent.result : JSON.stringify(agent.result)], thinking: [], toolCalls: [], usage: null,
    });
  }
  return out;
}

/**
 * 条目终态是否可信(R244-1/R183b-5):可信的来源是显式标记 terminalAuthoritative(权威任务通知
 * 或强制停止写入)、用户单卡乐观停止 optimisticStop、停止后服务端已无该任务的 settledBy:'gone'、
 * 以及 taskManaged 且非 level 猜测的终态。水合 done、顶层 result/正常回合 finally 兜底终态、
 * level 猜测不可信。非终态或没有条目一律不可信。水合条目只有被运行证据证实确在跑
 * (hydratedInFlight)才允许被收尾改写;该标记只用于收尾判定,本身不代表可信终态。
 */
export function agentTerminalAuthoritative(agent, nonTerminal) {
  if (nonTerminal || !agent) return false;
  if (agent.terminalAuthoritative === true) return true;
  if (agent.optimisticStop === true) return true;
  if (agent.settledBy === 'gone') return true;
  return agent.taskManaged === true && agent.settledBy !== 'level';
}

/**
 * 子代理视图来源与停止按钮的判据(列表 buildAgentRows 另有一套活流判据)。
 *   running:证据说结束 → false;条目终态可信(terminalAuthoritative 且 nonTerminal 为假) → false,
 *   立即历史,不再被母会话里尚未等到终态通知的运行证据压回(R183b-5 后台子代理失败、
 *   R244-1 停止后收到通知之前);其余按条目自身非终态判定(证据说在跑且条目非终态 → true;
 *   没证据沿用 nonTerminal)。terminalAuthoritative 缺省 false:不带该信息的调用方保持旧契约
 *   (证据说在跑优先于终态)。可信终态由 agentTerminalAuthoritative 判定。
 *   label:合同要求的两档来源,只有"实时/历史"两种说法。
 *   停止按钮 = running:可信终态或证据说结束都摘掉按钮 —— 分支复制品那条正是这么收官的
 *   (复制品的母会话历史里带着源代理的终态通知 → 证据 ended → 没有运行证据 → 不给停)。
 */
export function agentSourceState({ evidence, nonTerminal, terminalAuthoritative = false }) {
  const running = evidence === 'ended'
    ? false
    : (evidence === 'running'
      ? !(terminalAuthoritative && !nonTerminal)
      : !!nonTerminal);
  return { running, label: running ? '实时' : '历史' };
}

/**
 * 有序块 → 卡片用的三个数组(text/thinking/toolCalls)。视图走 blocks(保序),而 Task 卡
 * 的内联展开是三个平铺清单 —— 同一份历史两边都要有,不能因为改读 view.blocks 就让卡片
 * 里原来的思考/工具凭空消失。
 */
export function historyLegacyArrays(blocks) {
  const text = [], thinking = [], toolCalls = [];
  for (const b of (Array.isArray(blocks) ? blocks : [])) {
    if (b?.type === 'text' && b.content) text.push(b.content);
    else if (b?.type === 'thinking' && b.content) thinking.push(b.content);
    else if (b?.type === 'tool_use' && b.toolCall) toolCalls.push(b.toolCall);
  }
  return { text, thinking, toolCalls };
}

/**
 * r183b:子代理正文 → 显示段。子代理卡片的「子代理回复」与监控面板的「回复」共用这一份。
 *   返回 [{ errorText, content }]:errorText=true 的段是上游报错原文(原样显示),其余交给 Markdown。
 *   - 块里没有带 errorText 的文字块 → 至多一段,内容 = agent.text.join('')(与改前交给 Markdown 的逐字相同);
 *   - 有 → 按块的顺序走文字块:报错块各自成段,相邻的普通文字块(中间隔着思考 / 工具也算相邻,
 *     与 text.join 同口径)拼成一段。实时(状态库的块)与读历史(后端块带标记)都走 agent.blocks。
 */
export function splitAgentReply(agent) {
  const text = Array.isArray(agent?.text) ? agent.text : [];
  const blocks = Array.isArray(agent?.blocks) ? agent.blocks : [];
  // 前提:有报错块时只按块走、不看正文数组 agent.text;成立的前提是带报错块的条目,正文都在块里。
  if (!blocks.some((b) => b && b.type === 'text' && b.errorText)) {
    const all = text.join('');
    return all ? [{ errorText: false, content: all }] : [];
  }
  const out = [];
  for (const b of blocks) {
    if (!b || b.type !== 'text' || !b.content) continue;
    const content = String(b.content);
    const prev = out[out.length - 1];
    if (b.errorText) out.push({ errorText: true, content });
    else if (prev && !prev.errorText) prev.content += content;
    else out.push({ errorText: false, content });
  }
  return out;
}

/**
 * 迟到历史响应能不能写进这条条目(丢弃判据)。要写的目标必须仍然是【我们水合的那条】:
 *   条目没了 / 被换成活流条目(自己会到) / 归属变成别的母会话 → 丢弃,不显示旧内容,
 *   也不把旧标题漏进新会话。
 */
export function shouldApplyHistory(current, expectedSessionId) {
  if (!current || !current.hydrated) return false;
  if (expectedSessionId && current.sessionId && current.sessionId !== expectedSessionId) return false;
  return true;
}

/**
 * r244d:子代理结束后重读历史,读回的消息能不能覆盖页面(覆盖后页面只画历史,结束时的实时块整段不画)。
 * 读回的消息里一个回合都没有(转写还没写到)而实时块不为空 → 不覆盖,保留实时内容;否则页面会变空,重开才恢复。
 */
export function endedHistoryReplacesLive(messages, liveBlocks) {
  if (!Array.isArray(messages)) return false;
  if (messages.some((m) => m?.type === 'turn')) return true;
  return !(Array.isArray(liveBlocks) && liveBlocks.length > 0);
}

// 合同:代理打开 15 秒没拿到就是超时。服务端自己也有一条 15 秒超时(504
// HISTORY_READ_TIMEOUT),这里再兜一层客户端计时 —— 服务端没回话(网络半死)时同样要有终点。
export const AGENT_HISTORY_TIMEOUT_MS = 15_000;

/**
 * 读一份子代理转写(唯一四键 schema:{messages,usageTotals,owner,view})。
 * 失败按合同给五种人话文案之一 —— 调用方据此提示并保留当前视图,不在错误母会话上显示"数据不可用"。
 *   · 超时(15 秒没回来,或服务端 504)→「加载超时，可重试」
 *   · 其他读取失败 →「加载失败，可重试」
 *   · 被取消(切换目标/关面板,调用方传 signal)→ aborted:true,【不出文案】(只取消了这次读取)
 */
export async function fetchAgentHistory({ agentSessionId, projectHash, signal = null, timeoutMs = AGENT_HISTORY_TIMEOUT_MS, compact = undefined }) {
  if (!agentSessionId || !projectHash) return { ok: false, message: '无法确定母会话', code: 'AGENT_IDENTITY_INCOMPLETE' };
  const useCompact = typeof compact === 'boolean'
    ? compact
    : Boolean(
      typeof window !== 'undefined'
      && window.__cguiRemoteAuth?.resolved === true
      && window.__cguiRemoteAuth?.isLocal === false,
    );
  const compactParam = useCompact ? '&compact=1' : '';
  const ctl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctl.abort();
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
  try {
    const r = await fetch(
      `/api/sessions/${encodeURIComponent(agentSessionId)}/messages?projectHash=${encodeURIComponent(projectHash)}&includeTurnIndex=0${compactParam}`,
      { signal: ctl.signal, cache: 'no-store' },
    );
    const body = await r.json().catch(() => null);
    if (!r.ok) return { ok: false, status: r.status, code: body?.code || null, message: historyReadFailureText(r.status, body?.code) };
    // r244:messages 与主会话同形(user / turn / task-notice …),子代理页面交给与主会话共用的 MessageList 画。
    // 有它时块由它现算(与服务端 agentViewBlocks 同一摊平规则),两份共用同一批块对象,状态库里不多存一份。
    const messages = Array.isArray(body?.messages) ? body.messages : null;
    const blocks = messages ? agentBlocksFromMessages(messages) : (Array.isArray(body?.view?.blocks) ? body.view.blocks : []);
    // r200:子代理按先后用过的模型与被拦信息(服务端从转写里认出,见 session-reader 的 agentModelTrail)
    return {
      ok: true, owner: body?.owner || null, blocks, messages,
      models: Array.isArray(body?.view?.models) ? body.view.models : null,
      modelRefusal: body?.view?.modelRefusal || null,
    };
  } catch (err) {
    if (signal?.aborted) return { ok: false, aborted: true };                  // 目标已取消:静默丢弃
    if (timedOut || err?.name === 'AbortError') {
      return { ok: false, status: 0, timedOut: true, code: 'AGENT_OPEN_TIMEOUT', message: '加载超时，可重试' };
    }
    return { ok: false, status: 0, code: 'NETWORK', message: '加载失败，可重试' };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener?.('abort', onAbort);
  }
}

/**
 * 读历史失败 → 人话。各档分别可见,不合并成一句"失败"。超时与一般读取失败是两回事:
 * 前者说明对端还在读(或网络半死),后者是读挂了 —— 文案与"可重试"的含义都不同。
 */
export function historyReadFailureText(status, code) {
  if (code === 'AGENT_OWNER_UNRESOLVED') return '无法确定母会话';   // 归属不可靠 = 定位不到母会话
  if (code === 'HISTORY_READ_TIMEOUT' || code === 'AGENT_OPEN_TIMEOUT' || status === 504) return '加载超时，可重试';
  if (status === 404) return '母会话不存在';
  if (status === 403) return '无权查看此会话';
  return '加载失败，可重试';
}

/**
 * 按身份把视图装起来时,水合条目的状态该怎么落(唯一判据,面板与单测共用)。
 *   在跑 → 'working';
 *   确知有转写(索引里挂着)→ 'done'(历史转写 = 它当年跑完过);
 *   其余:看得见结果 → 'done',看不见结果 → 'stopped'(中断残骸,不冒充完成)。
 * 注意"转写未知"(null)不落 'stopped' —— 那是索引还没加载,不是"没有转写"。
 */
export function agentHydrationStatus({ running, hasTranscript, result } = {}) {
  if (running) return 'working';
  if (hasTranscript === true) return 'done';
  return result ? 'done' : 'stopped';
}

/**
 * 「查看」读失败之后该怎么办(唯一判据,面板与单测共用):
 *   'rollback' = 这个母会话根本打不开(不存在/无权限/归属不可靠)→ 回滚刚才的切换,保留用户原视图
 *   'keep'     = 临时读不到(超时/网络/5xx)→ 视图与停止目标原样留着,只提示可重试
 *   'ignore'   = 被取消(切换目标/关面板)→ 只取消了这次读取,【不出任何文案】
 * 超时属于 'keep':超时后既不得把视图说成已完成,也不得替换/摘掉停止按钮 —— 源的状态没变。
 */
export function agentOpenFailureAction(res) {
  if (!res || res.ok) return 'none';
  if (res.aborted) return 'ignore';
  if (res.status === 404 || res.status === 403 || res.code === 'AGENT_OWNER_UNRESOLVED') return 'rollback';
  return 'keep';
}

/**
 * 监控面板的子代理条目(含只存在于历史里的)。三个来源合一,按身份 (parentSessionId,toolUseId)
 * 去重,活流优先 —— 同一个代理不能因为出现在两处而列出两条:
 *   ① 已开窗格会话的消息里的 Task/Agent 工具调用(分支复制品只有这条路:fork 不复制 subagents/ 目录);
 *   ② 已加载项目的会话 subagents 索引(跑完的、本次没打开过的母会话都在这里);
 *   ③ 本页内存里的活流条目(还在跑的最新状态)。
 * running 只认证据:活流非终态,或母会话消息说它还没结束。
 */
export function buildAgentRows({ sessionsByProject, panes, liveAgents, openSessionIds, limit = 30 } = {}) {
  const rows = new Map();
  const put = (key, patch) => { rows.set(key, { ...(rows.get(key) || {}), ...patch }); };
  const ts = (v) => (typeof v === 'string' ? Date.parse(v) : 0) || 0;
  // 哪些母会话已经在索引里。判定"复制品没有自己的转写"需要这个前提:会话都不在索引里时
  // 我们并不知道它有没有转写(刚建的会话、索引还没加载完)—— 那种情况算【不知道】,
  // 不能当成"没有转写",否则新建会话里的子代理会被误标成已停止、还会丢掉停止按钮。
  const indexedSessions = new Set();

  // ② 会话索引:每个母会话的 subagents[]。workflow 内层助手另有专区分组,这里不重复列。
  for (const [hash, list] of Object.entries(sessionsByProject || {})) {
    for (const sess of (list || [])) {
      if (sess?.sessionId) indexedSessions.add(sess.sessionId);
      for (const sub of (sess?.subagents || [])) {
        if (sub?.workflowId) continue;
        const key = agentKey(sess.sessionId, sub.toolUseId || sub.sessionId);
        put(key, {
          key,
          parentSessionId: sess.sessionId,
          parentProjectHash: sess.projectHash || hash,
          parentTitle: sess.customTitle || sess.aiTitle || sess.firstPrompt || '',
          toolUseId: sub.toolUseId || null,
          agentSessionId: sub.sessionId || null,
          agentProjectHash: sess.projectHash || hash,
          agentType: sub.agentType || null,
          model: sub.model || null,
          models: Array.isArray(sub.models) ? sub.models : null,
          prompt: sub.firstPrompt || '',
          lastActivity: sub.lastActivity || sess.lastActivity || null,
          hasTranscript: true,
          running: false,
          live: false,
        });
      }
    }
  }

  // ③ 活流条目:本页内存里还在跑/刚跑完的。sessionId 就是它的母会话(没有母会话的
  // draft 期条目定位不了,不进这份列表)。
  for (const agent of Object.values(liveAgents || {})) {
    if (!agent || agent.hydrated || !agent.id || !agent.sessionId) continue;
    const key = agentKey(agent.sessionId, agent.id);
    const running = !AGENT_TERMINAL_STATUSES.has(agent.status || 'working');
    put(key, {
      key,
      parentSessionId: agent.sessionId,
      toolUseId: agent.id,
      agentType: rows.get(key)?.agentType || agent.teammateName || agent.name || null,
      model: agent.model || rows.get(key)?.model || null,
      models: agent.models || rows.get(key)?.models || null,
      description: agent.description || rows.get(key)?.description || '',
      running,
      live: true,
      lastActivity: agent.finishedAt || agent.startedAt || rows.get(key)?.lastActivity || null,
    });
  }

  // ① 已开窗格会话的消息:补 running 证据,并把 fork 复制品(没有 subagents/ 目录、
  // 也没有活流条目的 Task 工具调用)补成条目。
  for (const pane of (panes || [])) {
    const sess = pane?.session;
    if (!sess?.sessionId || !Array.isArray(pane.messages)) continue;
    for (const m of pane.messages) {
      if (!Array.isArray(m?.toolCalls)) continue;
      for (const tc of m.toolCalls) {
        if (!tc || !TASK_TOOL_NAMES.has(tc.name) || !tc.id) continue;
        const key = agentKey(sess.sessionId, tc.id);
        const known = rows.get(key);
        const evidence = taskRunEvidence(pane.messages, tc.id);
        // 转写存在性三态:索引行 != null → 有;会话在索引里却没这条 → 没有(复制品);会话不在索引 → 不知道。
        const rowHasTranscript = known?.hasTranscript === true ? true
          : (known?.live === true ? known.hasTranscript
            : (indexedSessions.has(sess.sessionId) ? false : null));
        put(key, {
          key,
          parentSessionId: sess.sessionId,
          parentProjectHash: sess.projectHash || pane.projectHash || null,
          parentTitle: rows.get(key)?.parentTitle || sess.customTitle || sess.firstPrompt || '',
          toolUseId: tc.id,
          agentSessionId: known?.agentSessionId || null,
          agentProjectHash: known?.agentProjectHash || sess.projectHash || pane.projectHash || null,
          agentType: known?.agentType || tc.input?.subagent_type || tc.input?.name || null,
          description: tc.input?.description || known?.description || '',
          prompt: tc.input?.prompt || known?.prompt || '',
          result: typeof tc.result?.content === 'string' ? tc.result.content : (known?.result || null),
          // true=索引里有它的转写(或活流条目);false=母会话在索引里、却没有这个 toolUseId
          // 的转写(分支复制品);null=该母会话还没进索引 → 不知道,不许当成"没有转写"。
          hasTranscript: rowHasTranscript,
          // 在不在跑只看证据:活流非终态,或母会话消息说这条 Task 还没结束(没回结果 /
          // 后台启动且此后无终态通知)。转写存在性(hasTranscript)只用来标状态与来源,
          // 不用来否定证据 —— 索引可能是"子代理转写落盘前"抓的(新建会话),拿它当"没有
          // 转写"会把正在跑的子代理误标成已停止。(分支复制品那条路本来就靠证据收官:
          // 复制品的历史里有源代理的终态通知 → evidence = ended。)
          running: known?.live === true ? known.running === true : evidence === 'running',
          live: known?.live === true,
          lastActivity: known?.lastActivity || m.timestamp || null,
        });
      }
    }
  }

  // 同一个 toolUseId 出现在多个母会话(分支复制品撞源会话)时只留一条,否则面板里会出现
  // 两行一模一样的 id,点哪一行都一样地"可能点错母会话"—— 这正是要修的那类错位。
  // 取舍:活流 > 现在开着的母会话(用户眼前那一条) > 有独立转写的(源会话) > 其余。
  const open = new Set(openSessionIds || []);
  const rank = (r) => (r.live ? 8 : 0) + (open.has(r.parentSessionId) ? 4 : 0) + (r.hasTranscript ? 2 : 0) + (r.running ? 1 : 0);
  const byTool = new Map();
  for (const row of rows.values()) {
    const id = row.toolUseId || row.agentSessionId;
    if (!id) continue;                        // 连身份都没有的条目列了也点不动
    const cur = byTool.get(id);
    if (!cur || rank(row) > rank(cur)) byTool.set(id, row);
  }
  // 先跑中的,再按最近活动倒序;条数封顶,免得把"本机所有历史"铺一屏。
  return [...byTool.values()]
    .sort((a, b) => (Number(b.running) - Number(a.running)) || (ts(b.lastActivity) - ts(a.lastActivity)))
    .slice(0, limit);
}

// ── r200:子代理的模型(命令行中途换了模型时显示「原 → 新」)──────────────────────
// 命令行在子代理回复被安全检查拦下时会不问直接换模型重来;页面按先后把用过的模型都记下,
// 只有一个模型时照旧显示一个名字。

/** 尖括号开头的伪模型名(`<synthetic>` 等,报错占位 / 压缩摘要)不算一个模型。 */
export function isRealModelName(model) {
  return typeof model === 'string' && model !== '' && !model.startsWith('<');
}

/**
 * 往「按先后用过的模型」列表里记一个:与上一个相同(同一模型连续多次调用)或是伪模型名就不记。
 * 返回新数组;没有变化时原样返回传入的数组(调用方据此跳过写入)。
 */
export function appendAgentModel(models, model) {
  const list = Array.isArray(models) ? models : [];
  if (!isRealModelName(model) || list[list.length - 1] === model) return list;
  return [...list, model];
}

/** 模型列表 → 显示文字:多个按先后用「 → 」连起来;一个就是它;没有给 null。 */
export function formatModelChain(models) {
  const list = (Array.isArray(models) ? models : []).filter(isRealModelName);
  return list.length ? list.join(' → ') : null;
}

/**
 * 子代理的模型显示文字。先看子代理记录(直播按先后记的 / 打开历史时读回的完整顺序),
 * 再看历史列表给的(转写首尾两个模型),最后退回单个模型名。
 */
export function agentModelLabel(agent, metaAgent = null) {
  return formatModelChain(agent?.models) || formatModelChain(metaAgent?.models)
    || [agent?.model, metaAgent?.model].find(isRealModelName) || null;
}

/**
 * r200:读历史应答里的模型先后与被拦信息 → 子代理记录的字段(子代理页显示完整的「原 → 新」与说明行)。
 * 没有就不给这个键,不覆盖已有的。
 */
export function historyModelFields(res) {
  const models = Array.isArray(res?.models) ? res.models.filter(isRealModelName) : [];
  return {
    ...(models.length ? { models } : {}),
    ...(res?.modelRefusal && typeof res.modelRefusal === 'object' ? { modelRefusal: res.modelRefusal } : {}),
  };
}
