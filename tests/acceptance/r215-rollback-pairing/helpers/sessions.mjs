// 合成会话记录生成器(不含任何真实对话内容)。每条记录按原样序列化成一行;
// 「被裸换行截成几行」的记录由 brokenResult 产生(一条记录占多行,每行都解析不了)。
import crypto from 'node:crypto';

const MARK = 'ZZSPLITZZ';
export const toolUse = (id) => [{ type: 'tool_use', id, name: 'Bash', input: { command: 'echo SPKCMD', description: '取样命令' } }];
export const text = (t) => [{ type: 'text', text: t }];

export class Sess {
  constructor(ws, hash) {
    this.sid = crypto.randomUUID();
    this.ws = ws;
    this.hash = hash;
    this.entries = []; // { text, uuid, type, ts }
    this.clock = Date.parse('2026-11-20T10:00:00.000Z');
    this.last = null;
  }
  ts() { return new Date((this.clock += 1000)).toISOString(); }
  base() { return { isSidechain: false, userType: 'external', cwd: this.ws, sessionId: this.sid, version: '2.1.331', gitBranch: '' }; }
  add(obj, uuid) { this.entries.push({ text: JSON.stringify(obj), uuid, type: obj.type, ts: obj.timestamp }); this.last = uuid || this.last; return uuid; }
  user(content, parent = this.last) {
    const uuid = crypto.randomUUID();
    return this.add({ parentUuid: parent, ...this.base(), type: 'user', message: { role: 'user', content }, uuid, timestamp: this.ts(), permissionMode: 'default' }, uuid);
  }
  assistant(content, { parent = this.last, msgId = null } = {}) {
    const uuid = crypto.randomUUID();
    const stop = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
    return this.add({ parentUuid: parent, ...this.base(), type: 'assistant', message: { id: msgId || `msg_${uuid.slice(0, 8)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }, requestId: `req_${uuid.slice(0, 8)}`, uuid, timestamp: this.ts() }, uuid);
  }
  resultObj(toolId, out, parent, uuid) {
    return { parentUuid: parent, ...this.base(), type: 'user', message: { role: 'user', content: [{ tool_use_id: toolId, type: 'tool_result', content: out, is_error: false }] }, uuid, timestamp: this.ts(), toolUseResult: { stdout: out, stderr: '', interrupted: false, isImage: false } };
  }
  result(toolId, out, parent = this.last) {
    const uuid = crypto.randomUUID();
    return this.add(this.resultObj(toolId, out, parent, uuid), uuid);
  }
  /** 一条工具结果记录被两个裸换行截成三行:每一行单独都解析不了;后续记录照常挂在它的 uuid 下面。 */
  brokenResult(toolId, tag, parent = this.last) {
    const uuid = crypto.randomUUID();
    const obj = this.resultObj(toolId, `${tag}OUT 第一行 ${MARK} 第二行 ${MARK} 第三行`, parent, uuid);
    this.entries.push({ text: JSON.stringify(obj).split(MARK).join('\n'), uuid, type: 'broken', ts: obj.timestamp });
    this.last = uuid;
    return uuid;
  }
  title(kind, value) {
    const obj = kind === 'custom-title' ? { type: 'custom-title', customTitle: value, sessionId: this.sid } : { type: 'ai-title', aiTitle: value, sessionId: this.sid };
    this.entries.push({ text: JSON.stringify(obj), uuid: null, type: kind, ts: null });
  }
  queue(operation, content) {
    this.entries.push({ text: JSON.stringify({ type: 'queue-operation', operation, timestamp: this.ts(), sessionId: this.sid, ...(content ? { content } : {}) }), uuid: null, type: 'queue-operation', ts: null });
  }
  toText() { return `${this.entries.map((e) => e.text).join('\n')}\n`; }
  indexOf(uuid) { const i = this.entries.findIndex((e) => e.uuid === uuid); if (i < 0) throw new Error(`夹具里没有 ${uuid}`); return i; }
  /** 原文里锚点行之前的全部字节。 */
  prefixBefore(uuid) { return this.entries.slice(0, this.indexOf(uuid)).map((e) => `${e.text}\n`).join(''); }
  /** 锚点行起的标题类记录(本夹具每种只放一条),原样、保持原顺序,每条一行。 */
  titlesFrom(uuid) { return this.entries.slice(this.indexOf(uuid)).filter((e) => e.type === 'custom-title' || e.type === 'ai-title').map((e) => `${e.text}\n`).join(''); }
  tsOf(uuid) { return this.entries[this.indexOf(uuid)].ts; }
  /** tool_use 所在助手记录的 uuid(trim-before-tool 的锚点行)。 */
  lineOfTool(toolId) {
    const e = this.entries.find((x) => x.type === 'assistant' && x.text.includes(`"id":"${toolId}","name"`));
    if (!e) throw new Error(`夹具里没有 tool_use ${toolId}`);
    return e.uuid;
  }
}
