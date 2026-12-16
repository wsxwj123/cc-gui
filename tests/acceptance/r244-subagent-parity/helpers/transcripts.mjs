// r244-subagent-parity 套件的转写造数据工具:同一份「事件列表」既能铺成子代理转写(isSidechain)也能铺成主会话转写,
// 这样「子代理页面」与「主会话页面」用的是同一份内容。不 import 产品代码。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const OPEN_VIEW_TITLE = '在子代理会话窗口打开';
export const MODEL = 'claude-opus-5';
const uid = () => crypto.randomUUID();
export const USAGE_A = { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 8800, cache_creation_input_tokens: 0 };
export const USAGE_B = { input_tokens: 700, output_tokens: 90, cache_read_input_tokens: 4300, cache_creation_input_tokens: 0 };

/** 由用例标记派生出的固定 id。nested 为嵌套子代理。 */
export function subIds(tag) {
  const hex = crypto.createHash('sha1').update(`r244-${tag}`).digest('hex');
  return {
    agentId: `a${hex.slice(0, 15)}`,
    toolUseId: `toolu_r244_${tag}`,
    description: `R244 子代理 ${tag}`,
    prompt: `请去做 R244 的事 ${tag}`,
    nestedAgentId: `a${hex.slice(15, 30)}`,
    nestedToolUseId: `toolu_r244_n_${tag}`,
    nestedDescription: `R244 嵌套子代理 ${tag}`,
  };
}

/**
 * 事件 → 记录。事件形态:
 *   { u: '文字', t }                       普通用户消息
 *   { a: [内容块…], usage?, t, id? }        助手消息(一条 = 一次 API 调用 = 一个回合)
 *   { tr: [{ id, content, result? }], t }  工具结果(用户记录)
 * t = 相对起点的秒数。
 */
export function recordsFromEvents(events, { tag, sid, cwd, base0, sidechain, agentId, firstUserIsPrompt }) {
  const common = { isSidechain: sidechain, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.328', gitBranch: '', ...(sidechain ? { agentId } : {}) };
  const recs = [];
  let prev = null;
  let k = 0;
  let sec = 0;
  for (const ev of events) {
    sec = ev.t !== undefined ? ev.t : sec + 20;
    const uuid = uid();
    const ts = new Date(base0 + sec * 1000).toISOString();
    let rec;
    if (ev.coord !== undefined) {
      // 续派消息:子代理转写里是命令行真实落盘的协调者模板句(isMeta + origin.kind=coordinator);孪生主会话里同一句话就是一条普通用户消息。
      const body = sidechain
        ? `The coordinator sent a message while you were working:\n${ev.coord}\n\nAddress this before completing your current task.`
        : ev.coord;
      rec = sidechain
        ? { type: 'user', isMeta: true, origin: { kind: 'coordinator' }, message: { role: 'user', content: body } }
        : { type: 'user', message: { role: 'user', content: body }, promptId: 'r244-prompt', isMeta: false, permissionMode: 'default', promptSource: 'sdk' };
    } else if (ev.u !== undefined) {
      rec = { type: 'user', message: { role: 'user', content: ev.u }, ...(sidechain ? {} : { promptId: 'r244-prompt', isMeta: false, permissionMode: 'default', promptSource: 'sdk' }) };
    } else if (ev.a) {
      k += 1;
      const hasTool = ev.a.some((b) => b.type === 'tool_use');
      const id = ev.id || `msg_r244_${tag}_${sidechain ? 's' : 'm'}${k}`;
      const message = { model: MODEL, id, type: 'message', role: 'assistant', content: ev.a, stop_reason: hasTool ? 'tool_use' : 'end_turn', stop_sequence: null, stop_details: null, usage: ev.usage || { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
      if (ev.usage === null) delete message.usage; // 第三方 provider:转写里没有用量记录
      rec = { type: 'assistant', effort: 'high', requestId: `req_${id}`, message };
    } else {
      rec = { type: 'user', message: { role: 'user', content: ev.tr.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content })) }, toolUseResult: ev.tr[0].result };
    }
    recs.push({ ...common, parentUuid: prev, ...rec, uuid, timestamp: ts });
    prev = uuid;
  }
  return recs;
}

export function writeJsonl(file, recs) {
  const cwd = recs.find((l) => l && l.cwd)?.cwd;
  if (cwd) fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${recs.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

/** 子代理转写与 meta。agentId / toolUseId 取自 ids。 */
export function writeSubagentFiles({ projectDir, sid, cwd, tag, base0, events, agentId, toolUseId, description, spawnDepth = 1, dirSuffix = '' }) {
  const dir = path.join(projectDir, sid, 'subagents', dirSuffix);
  const recs = recordsFromEvents(events, { tag, sid, cwd, base0, sidechain: true, agentId });
  writeJsonl(path.join(dir, `agent-${agentId}.jsonl`), recs);
  fs.writeFileSync(path.join(dir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description, toolUseId, model: 'opus', spawnDepth }));
}

export const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
