#!/usr/bin/env node
// r217-native-rollback 的假命令行:照真实命令行 2.1.331 的写盘与事件形态,只说 stream-json。
// 以 r216-rollback-time-anchor 的假命令行为底改出(复制,不引用),新增:截断式续接校验、撤回、生命周期事件、并入、各类场景开关。
// 取样来源:派工说明第 2 节(方案阶段在禁网沙箱里用真实命令行 2.1.331 实测得出的表现);没有再另外取样。
//
// 启动参数:--resume=<sid> / --session-id=<sid>、--resume-session-at=<编号>、--resume-drops-turn=<编号>(「参数=值」与分成两项都认)。
// 启动校验(在读标准输入、即应答 initialize 之前):
//   带 --resume-session-at:编号不在最后一段(最后一条 compact_boundary 及之后)里 → 结果消息 errors[0]="No message found with message.uuid of: <编号>",退出码 1;
//   再带 --resume-drops-turn:丢弃段(回退点之后、沿 parentUuid 到末端)的第一条不是该提问行 / 含别的提问行 / 含并入附件 → "Resume rejected by --resume-drops-turn: ..." 退出码 1。
// 接受之后:链上前一条 = 回退点;第一条消息出队时写入队、出队、提问行(parentUuid = 回退点),旧分支原样留在文件里;
//   一条消息都没收到就关输入 → 追加无编号的 mode、cost-state 两行后以 0 退出。
// 消息:每条带 uuid 的标准输入消息 → command_lifecycle queued;出队处理时 started;结束 completed;撤回 cancelled;被中断的一轮 started 之后 cancelled。
// 控制请求:cancel_async_message / interrupt(带 cancel_queued 的见下),其余一律回成功空应答;initialize 在 hangInit 下不应答。
// 场景文件 $CGUI_FAKE_CLAUDE_DIR/scenario.json(每轮 / 每次启动校验时读一次;没写的取默认):
//   chunkCount(3)/ chunkIntervalMs(100)/ textPrefix  慢回合 = chunkCount 大、chunkIntervalMs 大
//   appendFile:'note.txt'   每轮在提问行之后往工作区这个文件追加一行 `R:<消息文字>`
//   tool:true               每轮在第 1 个片段之后带一次工具调用 + 工具结果(工具边界),排队中的消息在此并入(写 remove 与 attachment queued_command)
//   cancelPendingMs:N       cancel_async_message 应答 false,过 N 毫秒再输出 cancelled(模拟启动阶段 / 等模型切换)
//   rejectWith:'文案'        带续接参数的启动一律按这句拒绝
//   unknownOptionExit:true  带续接参数的启动:标准错误写 unknown option 并以 1 退出
//   hangInit:true           永不应答 initialize
//   writeUuidLineOnExit:true 退出时追加一条带编号记录
// 日志(按工作目录名分开):launch-<目录>.jsonl 每次启动一行;stdin-<目录>.jsonl 每条标准输入用户消息一行;control-<目录>.jsonl 每个控制请求一行。
// 页面给新会话起标题时另起的一次命令行(工作目录含 cgui-title):立刻回短标题,不写会话记录,不碰场景与日志。
import '../../fake-workspace-trust.mjs'; // r249c:应答 `workspace-trust --json`
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  return eq === undefined ? undefined : eq.slice(n.length + 1);
};
if (argv.includes('--version') || argv.includes('-v')) { console.log('99.0.0 (Claude Code)'); process.exit(0); }
if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: claude [options]'); process.exit(0); }

const AT = argOf('--resume-session-at');
const DROPS = argOf('--resume-drops-turn');
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const TITLE_GEN = /cgui-title/.test(cwd);
const WS = path.basename(cwd);
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = 'claude-sonnet-4-6';
const VERSION = '2.1.331';
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };
const NUMBERED = new Set(['user', 'assistant', 'system', 'attachment', 'progress']);

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' });
const evt = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: uid() });
const clog = (name, o) => { if (TITLE_GEN) return; try { fs.appendFileSync(path.join(CTL, `${name}-${WS}.jsonl`), `${JSON.stringify({ t: Date.now(), ...o })}\n`); } catch { /* 忽略 */ } };
const append = (line) => {
  if (TITLE_GEN) return;
  try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ }
};
if (!fs.existsSync(CTL)) { try { fs.mkdirSync(CTL, { recursive: true }); } catch { /* 忽略 */ } }
clog('launch', { pid: process.pid, argv, sid });

function readScenario() {
  const d = { chunkCount: 3, chunkIntervalMs: 100, textPrefix: '', appendFile: null, tool: false, cancelPendingMs: 0, rejectWith: null, unknownOptionExit: false, hangInit: false, writeUuidLineOnExit: false };
  try { return { ...d, ...JSON.parse(fs.readFileSync(path.join(CTL, 'scenario.json'), 'utf8')) }; } catch { return d; }
}

// 启动时读一次会话记录:已出现的编号、链上最后一条。
const recs = [];
const seen = new Set();
let lastUuid = null;
try {
  for (const l of fs.readFileSync(TRANSCRIPT, 'utf8').split('\n')) {
    try {
      const o = JSON.parse(l);
      if (!o) continue;
      recs.push(o);
      if (typeof o.uuid === 'string' && o.uuid) { seen.add(o.uuid); if (NUMBERED.has(o.type)) lastUuid = o.uuid; }
    } catch { /* 跳过坏行 */ }
  }
} catch { /* 新会话 */ }

const textOfContent = (c) => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => (b && b.text) || '').join('') : ''));
/** 接口约定里的「提问行」。 */
function isPromptRow(r) {
  if (!r || r.type !== 'user' || r.isMeta === true || r.isCompactSummary === true) return false;
  const c = r.message && r.message.content;
  if (typeof c === 'string') { if (!c.trim()) return false; }
  else if (!(Array.isArray(c) && c.some((b) => b && b.type !== 'tool_result'))) return false;
  const t = textOfContent(c).trim();
  return !/^(\[Request interrupted by user|<local-command-stdout>|<local-command-stderr>)/.test(t);
}
function rejectAndExit(msg) {
  globalThis.__dead = true;
  process.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, uuid: uid(), result: '', errors: [msg] })}\n`, () => process.exit(1));
}

if (!TITLE_GEN && (AT !== undefined || DROPS !== undefined)) {
  const sc = readScenario();
  if (sc.unknownOptionExit) { globalThis.__dead = true; process.stderr.write("error: unknown option '--resume-session-at'\n", () => process.exit(1)); }
  else if (sc.rejectWith) { rejectAndExit(sc.rejectWith); }
  else {
    let boundary = -1;
    recs.forEach((r, i) => { if (r.type === 'system' && r.subtype === 'compact_boundary') boundary = i; });
    const inSegment = recs.some((r, i) => i >= Math.max(boundary, 0) && r.uuid === AT && NUMBERED.has(r.type));
    if (AT !== undefined && !inSegment) { rejectAndExit(`No message found with message.uuid of: ${AT}`); }
    else {
      let bad = null;
      if (DROPS !== undefined) {
        const byId = new Map(recs.filter((r) => r.uuid && NUMBERED.has(r.type)).map((r) => [r.uuid, r]));
        const dropped = [];
        for (let cur = byId.get(lastUuid); cur && cur.uuid !== AT; cur = byId.get(cur.parentUuid)) dropped.unshift(cur);
        const lead = dropped.findIndex((r) => !(r.type === 'user' && (r.isMeta === true || r.isCompactSummary === true)));
        const head = `Resume rejected by --resume-drops-turn: resuming at ${AT} would discard entries not attributable to turn ${DROPS}`;
        if (dropped.length) {
          const first = dropped[lead < 0 ? 0 : lead];
          if (!(isPromptRow(first) && first.uuid === DROPS)) bad = `${head}: range does not start with the declared turn prompt; first discarded entry 0 [type=${first.type}, uuid=${first.uuid}]`;
          else {
            dropped.forEach((r, i) => {
              if (bad || i <= (lead < 0 ? 0 : lead)) return;
              if (isPromptRow(r)) bad = `${head}: range contains a user entry not attributable to the declared turn; entry ${i} [type=user, uuid=${r.uuid}]`;
              else if (r.type === 'attachment' && r.attachment && r.attachment.type === 'queued_command') bad = `${head}: range contains absorbed queued content; entry ${i} [type=attachment (queued_command), uuid=${r.uuid}]`;
            });
          }
        }
      }
      if (bad) rejectAndExit(bad);
      else if (AT !== undefined) lastUuid = AT;
    }
  }
}

// ───────────────────────── 会话记录写入 ─────────────────────────
let interruptRequested = false;
let received = 0;
const ABORT_FILE = path.join(CTL, `abort-${WS}`);
const aborted = () => fs.existsSync(ABORT_FILE);
const queue = [];
let running = false;
const lifecycle = (uuid, state) => { if (uuid) out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: uid(), session_id: sid }); };

function transcriptUser(text, uuid, extra = {}) {
  const u = uuid || uid();
  append({ parentUuid: lastUuid, isSidechain: false, promptId: uid(), type: 'user', message: { role: 'user', content: text }, uuid: u, timestamp: stamp(), permissionMode: 'default', userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId: sid, version: VERSION, gitBranch: '', ...extra });
  lastUuid = u; seen.add(u);
  return u;
}
function transcriptAssistant(id, content, stopReason, uuid) {
  append({ parentUuid: lastUuid, message: { model: MODEL, id, type: 'message', role: 'assistant', content, stop_reason: stopReason, stop_sequence: null, usage: USAGE }, requestId: `req_${id}`, type: 'assistant', uuid, timestamp: stamp(), ...baseFields() });
  lastUuid = uuid; seen.add(uuid);
}
function emitAssistant(id, content, stopReason, uuid) {
  out({ type: 'assistant', session_id: sid, uuid, parent_tool_use_id: null, message: { id, role: 'assistant', model: MODEL, type: 'message', content, stop_reason: stopReason, usage: USAGE } });
}
async function sleepInterruptible(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (interruptRequested) return true;
    if (aborted()) return false;
    await sleep(Math.min(25, Math.max(1, end - Date.now())));
  }
  return interruptRequested;
}
/** 工具边界:把还在排队的消息并入当前回合(写 remove 与 attachment queued_command,回复之后挂在附件下面)。返回被并入的项。 */
function foldQueued() {
  const folded = [];
  while (queue.length) {
    const q = queue.shift();
    const au = uid();
    append({ type: 'queue-operation', operation: 'remove', timestamp: stamp(), sessionId: sid });
    append({ parentUuid: lastUuid, type: 'attachment', attachment: { type: 'queued_command', prompt: q.text, source_uuid: q.uuid || au }, uuid: au, timestamp: stamp(), ...baseFields() });
    lastUuid = au; seen.add(au);
    lifecycle(q.uuid, 'started');
    folded.push(q);
  }
  return folded;
}
const INIT = () => out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', capabilities: ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'msg_lifecycle_v1'], uuid: uid() });

async function runTitleRound() {
  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: uid() });
  emitAssistant(`msg_title_${crypto.randomBytes(3).toString('hex')}`, [{ type: 'text', text: '短标题' }], 'end_turn', uid());
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: uid(), result: '短标题', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

async function runRound(item) {
  if (TITLE_GEN) { await runTitleRound(); return; }
  const sc = readScenario();
  interruptRequested = false;
  lifecycle(item.uuid, 'started');
  if (sc.rowDelayMs) await sleep(sc.rowDelayMs); // 场景开关:started 之后过这么久才写出队与提问行(模拟「命令行已开始处理、记录还没写」)
  append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(), sessionId: sid });
  transcriptUser(item.text, item.uuid);
  if (sc.appendFile) { try { fs.appendFileSync(path.join(cwd, sc.appendFile), `R:${item.text}\n`); } catch { /* 忽略 */ } }
  INIT();
  let id = `msg_${uid()}`;
  let textUuid = uid();
  let folded = [];
  evt({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
  evt({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  let body = '';
  let all = '';
  for (let i = 1; i <= sc.chunkCount; i += 1) {
    if (interruptRequested || aborted()) break;
    const piece = `${i === 1 ? (sc.textPrefix || '') : ''}片段${String(i).padStart(4, '0')}。`;
    body += piece; all += piece;
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
    if (sc.tool && i === 1) {
      const toolId = `toolu_${crypto.randomBytes(6).toString('hex')}`;
      const tuUuid = uid(); const trUuid = uid();
      transcriptAssistant(id, [{ type: 'text', text: body }], null, textUuid);
      transcriptAssistant(id, [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo hi' } }], 'tool_use', tuUuid);
      emitAssistant(id, [{ type: 'text', text: body }, { type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo hi' } }], 'tool_use', tuUuid);
      append({ parentUuid: lastUuid, isSidechain: false, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'hi', is_error: false }] }, uuid: trUuid, timestamp: stamp(), toolUseResult: { stdout: 'hi' }, ...baseFields() });
      lastUuid = trUuid; seen.add(trUuid);
      out({ type: 'user', session_id: sid, uuid: trUuid, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'hi', is_error: false }] } });
      folded = foldQueued();
      id = `msg_${uid()}`; textUuid = uid(); body = '';
    }
    if (i < sc.chunkCount && (await sleepInterruptible(sc.chunkIntervalMs))) break;
  }
  if (interruptRequested) {
    const content = [{ type: 'text', text: body }];
    emitAssistant(id, content, null, textUuid);
    if (body) transcriptAssistant(id, content, null, textUuid);
    out({ type: 'user', session_id: sid, uuid: uid(), parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    transcriptUser([{ type: 'text', text: '[Request interrupted by user]' }], null);
    lifecycle(item.uuid, 'cancelled');
    folded.forEach((q) => lifecycle(q.uuid, 'cancelled'));
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, uuid: uid(), duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE, errors: [] });
    return;
  }
  evt({ type: 'content_block_stop', index: 0 });
  const content = [{ type: 'text', text: body }];
  emitAssistant(id, content, 'end_turn', textUuid);
  transcriptAssistant(id, content, 'end_turn', textUuid);
  append({ type: 'last-prompt', lastPrompt: item.text.slice(0, 60), sessionId: sid });
  evt({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
  evt({ type: 'message_stop' });
  lifecycle(item.uuid, 'completed');
  folded.forEach((q) => lifecycle(q.uuid, 'completed'));
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: uid(), result: all, duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

async function pump() {
  if (running) return;
  running = true;
  while (queue.length) await runRound(queue.shift());
  running = false;
}

// ───────────────────────── 标准输入 ─────────────────────────
const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) { await runRound({ text: printArg, uuid: null }); process.exit(0); }

const reply = (requestId, response) => out({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
function cancelQueuedItem(q, op) {
  const i = queue.indexOf(q);
  if (i < 0) return false;
  queue.splice(i, 1);
  append({ type: 'queue-operation', operation: op, timestamp: stamp(), sessionId: sid });
  lifecycle(q.uuid, 'cancelled');
  return true;
}
function onControl(msg) {
  const req = msg.request || {};
  const sc = readScenario();
  clog('control', { subtype: req.subtype, message_uuid: req.message_uuid, cancel_queued: req.cancel_queued });
  if (req.subtype === 'initialize' && sc.hangInit) return;
  if (req.subtype === 'cancel_async_message') {
    const q = queue.find((x) => x.uuid === req.message_uuid);
    if (q && sc.cancelPendingMs > 0) { reply(msg.request_id, { cancelled: false }); setTimeout(() => cancelQueuedItem(q, 'dequeue'), sc.cancelPendingMs); return; }
    if (q && cancelQueuedItem(q, 'dequeue')) { reply(msg.request_id, { cancelled: true }); return; }
    reply(msg.request_id, { cancelled: false });
    return;
  }
  if (req.subtype === 'interrupt') {
    if (req.cancel_queued === true) {
      const cancelled = [];
      for (const q of queue.slice()) { if (cancelQueuedItem(q, 'remove')) cancelled.push(q.uuid); }
      reply(msg.request_id, { still_queued: [], cancelled });
    } else reply(msg.request_id, { still_queued: queue.map((q) => q.uuid).filter(Boolean) });
    interruptRequested = true;
    return;
  }
  reply(msg.request_id, {});
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim() || globalThis.__dead) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') { onControl(msg); return; }
  if (msg.type !== 'user') return;
  const text = textOfContent(msg.message && msg.message.content);
  const uuid = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
  const dup = Boolean(uuid && seen.has(uuid));
  clog('stdin', { uuid, text, ignored: dup });
  if (TITLE_GEN) { queue.push({ text, uuid }); void pump(); return; }
  if (dup) return; // 已出现过的编号:整条忽略,不写任何记录、也不回结果
  received += 1;
  if (uuid) { seen.add(uuid); lifecycle(uuid, 'queued'); }
  append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(), sessionId: sid, content: text });
  queue.push({ text, uuid });
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
while (running || queue.length) await sleep(25); // 关输入时还有排队的消息:先执行完再退出
if (!TITLE_GEN) {
  const sc = readScenario();
  if (received === 0) {
    append({ type: 'mode', mode: 'normal', sessionId: sid });
    append({ type: 'cost-state', sessionId: sid, costUSD: 0 });
  }
  if (sc.writeUuidLineOnExit) append({ parentUuid: lastUuid, type: 'system', subtype: 'informational', content: '退出时写入的带编号记录', uuid: uid(), timestamp: stamp(), isMeta: false, ...baseFields() });
}
process.exit(0);
