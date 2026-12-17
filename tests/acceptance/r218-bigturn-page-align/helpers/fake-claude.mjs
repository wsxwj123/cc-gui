#!/usr/bin/env node
// r218-bigturn-page-align 的假命令行(复制自 r216 的假命令行,加 bigReplyBytes 字段):照真实命令行 2.1.331 的会话记录形态写盘,只说 stream-json。
// 以 r182-stop-keep-partial 的假命令行为底改出(复制,不引用)。
//
// 一条标准输入用户消息 { type:'user', message:{role:'user',content}, uuid? } 的处理:
//   1. 立刻往会话记录追加 queue-operation{enqueue}(有时间、有 content、没有 uuid);
//   2. 轮到它时(上一轮结束后)追加 queue-operation{dequeue} → [可选:两条 attachment] → 提问行(type:user,uuid = 消息里的 uuid,没有时随机,
//      带 parentUuid / promptId / timestamp / sessionId / message)→ 回复记录 → 结果输出 → 无编号的 last-prompt 记录;
//   3. 消息的 uuid 在这份会话记录里已出现过(启动时读文件 + 本进程收过的):整条忽略,不写记录、不输出结果。
//   4. 一轮还在进行时送达的消息:到达时立刻写入队记录;当前一轮结束后才写出队记录与提问行。
// 记录里的时间一律取电脑当时的时钟(页面时钟偏差影响不到这里)。
// 场景文件 $CGUI_FAKE_CLAUDE_DIR/scenario.json(每轮开始时读一次;没写的字段取默认):
//   chunkCount(默认 3)/ chunkIntervalMs(默认 100)/ textPrefix:慢回合 = chunkCount 大、chunkIntervalMs 大
//   ignoreUuid:true  不认编号 —— 提问行一律用随机 UUID(模拟不认编号的旧版命令行)
//   appendFile:'note.txt'  每一轮在提问行之后往工作区这个文件追加一行 `R:<消息文字>`
//   hookAttach:true  本进程第一条消息在出队记录与提问行之间多写 attachment(hook_success)、attachment(hook_additional_context)
// 日志(按工作目录名分开,供用例断言):
//   $CTL/launch-<目录名>.jsonl  每次启动一行 { t, pid, argv, sid }
//   $CTL/stdin-<目录名>.jsonl   每读到一条标准输入用户消息一行 { t, uuid, text, ignored }
// 收到 control_request/interrupt:结束当前一轮(写半截回复与 [Request interrupted by user] 用户行),回成功应答。
// 页面给新会话起标题时另起的一次命令行(工作目录含 cgui-title):立刻回短标题,不写会话记录,不碰场景与日志。
// r217 起(改法甲,跟上真实命令行 2.1.331 的原生回退与撤回,取样来源同 r217-native-rollback 假命令行):
//   · 带 --resume=<sid> --resume-session-at=<编号> [--resume-drops-turn=<编号>] 启动(校验进程 / 回退点冷启动)时照常应答 initialize;一条消息都没收到就关输入时正常退出(退出码 0);
//   · 续接后写的第一条记录 parentUuid = --resume-session-at 的值,没有这个参数时 = 文件里当前链的最后一条;每条带编号的记录都带 parentUuid 串成链(跨进程接上);回复的 message.id 全局唯一;
//   · control_request cancel_async_message:消息还在排队 → 应答 {cancelled:true}、从队列取出、不写提问行(写一条无编号的 dequeue);否则 {cancelled:false};
//   · control_request interrupt 带 cancel_queued:true:取消全部排队消息,应答 {still_queued:[],cancelled:[…]};不带时照旧应答 {};
//   · system/init 的 capabilities 声明 interrupt_cancel_queued_v1。其余行为不变(仍不发 command_lifecycle)。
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
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const TITLE_GEN = /cgui-title/.test(cwd);
const WS = path.basename(cwd);
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[/\\]/g, '-'));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = 'claude-sonnet-4-6';
const VERSION = '2.1.331';
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' });
const evt = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID() });
const clog = (name, o) => { if (TITLE_GEN) return; try { fs.appendFileSync(path.join(CTL, `${name}-${WS}.jsonl`), `${JSON.stringify({ t: Date.now(), ...o })}\n`); } catch { /* 忽略 */ } };
const append = (line) => {
  if (TITLE_GEN) return;
  try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ }
};

if (!fs.existsSync(CTL)) { try { fs.mkdirSync(CTL, { recursive: true }); } catch { /* 忽略 */ } }
clog('launch', { pid: process.pid, argv, sid });

function readScenario() {
  const d = { chunkCount: 3, chunkIntervalMs: 100, textPrefix: '', ignoreUuid: false, appendFile: null, bigReplyBytes: 0, hookAttach: false };
  try { return { ...d, ...JSON.parse(fs.readFileSync(path.join(CTL, 'scenario.json'), 'utf8')) }; } catch { return d; }
}

// 已在会话记录里出现过的编号(启动时读一次;续接 / 重启后同样生效),加上本进程收过的。
const seen = new Set();
let lastUuid = null;
try {
  for (const l of fs.readFileSync(TRANSCRIPT, 'utf8').split('\n')) {
    try { const o = JSON.parse(l); if (o && typeof o.uuid === 'string' && o.uuid) { seen.add(o.uuid); lastUuid = o.uuid; } } catch { /* 跳过坏行 */ }
  }
} catch { /* 新会话 */ }
if (AT !== undefined) lastUuid = AT; // 带回退点续接:新写的第一条记录接在回退点之后

let interruptRequested = false;
let firstInProcess = true;
const ABORT_FILE = path.join(CTL, `abort-${WS}`);
const aborted = () => fs.existsSync(ABORT_FILE);

function transcriptUser(text, uuid, extra = {}) {
  const u = uuid || crypto.randomUUID();
  append({
    parentUuid: lastUuid, isSidechain: false, promptId: crypto.randomUUID(), type: 'user',
    message: { role: 'user', content: text }, uuid: u, timestamp: stamp(), permissionMode: 'default',
    userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId: sid, version: VERSION, gitBranch: '', ...extra,
  });
  lastUuid = u; seen.add(u);
  return u;
}
function transcriptAssistant(id, content, stopReason, uuid) {
  append({
    parentUuid: lastUuid,
    message: { model: MODEL, id, type: 'message', role: 'assistant', content, stop_reason: stopReason, stop_sequence: null, usage: USAGE },
    requestId: `req_${id}`, type: 'assistant', uuid, timestamp: stamp(), ...baseFields(),
  });
  lastUuid = uuid; seen.add(uuid);
}
function transcriptAttachment(attachment) {
  const uuid = crypto.randomUUID();
  append({ parentUuid: lastUuid, type: 'attachment', attachment, uuid, timestamp: stamp(), ...baseFields() });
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

async function runTitleRound() {
  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', uuid: crypto.randomUUID() });
  emitAssistant(`r218_title_${crypto.randomBytes(3).toString('hex')}`, [{ type: 'text', text: '短标题' }], 'end_turn', crypto.randomUUID());
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: '短标题', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

async function runRound(item) {
  if (TITLE_GEN) { await runTitleRound(); return; }
  const sc = readScenario();
  interruptRequested = false;
  append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(), sessionId: sid });
  if (sc.hookAttach && firstInProcess) {
    transcriptAttachment({ type: 'hook_success', hookName: 'SessionStart:startup', hookEvent: 'SessionStart', content: '' });
    transcriptAttachment({ type: 'hook_additional_context', content: ['r218 hook context'], hookName: 'SessionStart:startup', hookEvent: 'SessionStart' });
  }
  firstInProcess = false;
  transcriptUser(item.text, sc.ignoreUuid ? null : item.uuid);
  if (sc.appendFile) { try { fs.appendFileSync(path.join(cwd, sc.appendFile), `R:${item.text}\n`); } catch { /* 忽略 */ } }

  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: MODEL, tools: [], mcp_servers: [], permissionMode: 'default', capabilities: ['interrupt_cancel_queued_v1'], uuid: crypto.randomUUID() });
  const id = `r218_fake_${crypto.randomUUID()}`;
  const textUuid = crypto.randomUUID();
  evt({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
  evt({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  let body = '';
  for (let i = 1; i <= sc.chunkCount; i += 1) {
    if (interruptRequested || aborted()) break;
    const piece = `${i === 1 ? (sc.textPrefix || '') : ''}片段${String(i).padStart(4, '0')}。`;
    body += piece;
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
    if (i < sc.chunkCount && (await sleepInterruptible(sc.chunkIntervalMs))) break;
  }
  if (interruptRequested) {
    const content = [{ type: 'text', text: body }];
    emitAssistant(id, content, null, textUuid);
    if (body) transcriptAssistant(id, content, null, textUuid);
    out({ type: 'user', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    transcriptUser('[Request interrupted by user]');
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, uuid: crypto.randomUUID(), duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE, errors: [] });
    return;
  }
  evt({ type: 'content_block_stop', index: 0 });
  const content = [{ type: 'text', text: sc.bigReplyBytes > 0 ? body + 'x'.repeat(sc.bigReplyBytes) : body }]; // bigReplyBytes:正文之后接这么多个重复字符(写进会话记录的回复变大)
  emitAssistant(id, content, 'end_turn', textUuid);
  transcriptAssistant(id, content, 'end_turn', textUuid);
  append({ type: 'last-prompt', lastPrompt: item.text.slice(0, 60), sessionId: sid });
  evt({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
  evt({ type: 'message_stop' });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: body, duration_ms: 100, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) { await runRound({ text: printArg, uuid: null }); process.exit(0); }

const queue = [];
let running = false;
async function pump() {
  if (running) return;
  running = true;
  while (queue.length) await runRound(queue.shift());
  running = false;
}
const textOf = (c) => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => (b && b.text) || '').join('') : ''));

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') {
    const req = msg.request || {};
    const reply = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
    const dropQueued = (q, op) => { const i = queue.indexOf(q); if (i < 0) return false; queue.splice(i, 1); append({ type: 'queue-operation', operation: op, timestamp: stamp(), sessionId: sid }); return true; };
    if (req.subtype === 'cancel_async_message') { const q = queue.find((x) => x.uuid && x.uuid === req.message_uuid); reply({ cancelled: Boolean(q && dropQueued(q, 'dequeue')) }); return; }
    if (req.subtype === 'interrupt') {
      if (req.cancel_queued === true) { const cancelled = []; for (const q of queue.slice()) { if (dropQueued(q, 'remove')) cancelled.push(q.uuid); } reply({ still_queued: [], cancelled }); } else reply({});
      interruptRequested = true;
      return;
    }
    reply({});
    return;
  }
  if (msg.type !== 'user') return;
  const text = textOf(msg.message && msg.message.content);
  const uuid = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
  const dup = Boolean(uuid && seen.has(uuid));
  clog('stdin', { uuid, text, ignored: dup });
  if (TITLE_GEN) { queue.push({ text, uuid }); void pump(); return; }
  if (dup) return; // 已出现过的编号:整条忽略,不写任何记录、也不回结果
  if (uuid) seen.add(uuid);
  append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(), sessionId: sid, content: text });
  queue.push({ text, uuid });
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
process.exit(0);
