#!/usr/bin/env node
// r223-native-queue 的假命令行:照真实命令行 2.1.334 的排队 / 合批 / 撤回 / 中断 / 登记行为,只说 stream-json。
// 以 r217-native-rollback 的假命令行为底改出(复制,不引用)。用法、记号、环境变量、场景文件见同目录 FAKE-CLI.md。
// 取样来源:r223 方案阶段对真实命令行 2.1.334 的实测(实验 E1、E1b、E1d、E3、E4、E5a/b/c、E7/E7c、E8、E10a、E11、E12、E13、E14、E15、E16、E17/E17b)。
// 取样没有覆盖的行为在 FAKE-CLI.md 的「推断」一节逐条列出。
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
const DEFAULT_MODEL = 'claude-opus-5-5';
const VERSION = '2.1.334';
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };
const NUMBERED = new Set(['user', 'assistant', 'system', 'attachment', 'progress']);

const out = (o) => { try { process.stdout.write(`${JSON.stringify(o)}\n`); } catch { /* 管道已断:忽略 */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', cwd, sessionId: sid, version: VERSION, gitBranch: 'HEAD' });
const evt = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: uid() });
const clog = (name, o) => { if (TITLE_GEN) return; try { fs.appendFileSync(path.join(CTL, `${name}-${WS}.jsonl`), `${JSON.stringify({ t: Date.now(), ...o })}\n`); } catch { /* 忽略 */ } };
const append = (line) => {
  if (TITLE_GEN) return;
  try { fs.mkdirSync(PROJ, { recursive: true }); fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`); } catch { /* 忽略 */ }
};
if (!fs.existsSync(CTL)) { try { fs.mkdirSync(CTL, { recursive: true }); } catch { /* 忽略 */ } }
clog('launch', { pid: process.pid, argv, sid });

function readScenario() {
  const d = { chunkCount: 3, chunkIntervalMs: 100, textPrefix: '', appendFile: null, tool: false, cancelPendingMs: 0, rejectWith: null, unknownOptionExit: false, hangInit: false, writeUuidLineOnExit: false, leaveRegistration: false, rowDelayMs: 0, noLifecycleCap: false };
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


// ───────────────────────── 状态与写入工具 ─────────────────────────
process.stdout.on('error', () => { /* 父进程没了(管道断开):不退出,照常跑完手上的与排着的 */ });
let curModel = argOf('--model') || process.env.CGUI_FAKE_MODEL || DEFAULT_MODEL;
let curPerm = argOf('--permission-mode') || 'default';
let curEffort = argOf('--effort') || 'medium';
let interruptRequested = false;
let received = 0;
let turnIndex = 0;
let lastResultError = false;
const queue = [];
let running = false;
const localRows = []; // setModel 等本地命令的会话记录行,回合结束后(或空闲时立即)写出
const CAPS = ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'interrupt_send_now_v1', 'interrupt_requeue_taken_v1', 'msg_lifecycle_v1', 'request_marker_lists_v1', 'ask_user_question_unanswered_v1', 'lifecycle_wakeup_source_v1', 'sdk_mcp_tools_list_changed', 'sdk_mcp_manifests', 'mcp_read_resource_v1', 'mcp_tool_ui_meta_v1', 'ui_surface_v1', 'mcp_call_result_not_for_model_v1', 'mcp_call_soft_error_result_v1', 'mcp_call_check_permissions_v1', 'voice_call_talk_line_v1', 'withdrawn_files_note_v2', 'withdrawn_tools_v1', 'ui_pane_widget_v1', 'reload_plugins_refuse_if_busy_v1', 'get_usage_detached_v1', 'silent_resend_files_v1', 'lifecycle_idle_v1'];

const lifecycle = (uuid, state) => { if (uuid) out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: uid(), session_id: sid }); };
// 场景开关 noLifecycleCap:true → 能力表里去掉 msg_lifecycle_v1,模拟不声明消息生命周期能力的旧版命令行(只改能力表,其余行为不变)。
const capsNow = () => (readScenario().noLifecycleCap ? CAPS.filter((c) => c !== 'msg_lifecycle_v1') : CAPS);
const INIT = () => out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: curModel, tools: [], mcp_servers: [], permissionMode: curPerm, claude_code_version: VERSION, capabilities: capsNow(), uuid: uid() });
const STATUS_REQ = (uuids) => out({ type: 'system', subtype: 'status', status: 'requesting', session_id: sid, uuid: uid(), user_message_uuids: uuids, written_at: stamp() });

function transcriptUser(content, uuid, extra = {}) {
  const u = uuid || uid();
  append({ parentUuid: lastUuid, isSidechain: false, promptId: uid(), type: 'user', message: { role: 'user', content }, uuid: u, timestamp: stamp(), permissionMode: curPerm, userType: 'external', entrypoint: 'sdk-ts', cwd, sessionId: sid, version: VERSION, gitBranch: 'HEAD', ...extra });
  lastUuid = u; seen.add(u);
  return u;
}
/** 助手记录:message.model 是这一次请求实际用的模型;fakeEffort 是假命令行加的非标准字段(这一轮开始时的思考强度)。 */
function transcriptAssistant(id, content, stopReason, uuid, model, effort) {
  append({ parentUuid: lastUuid, message: { model, id, type: 'message', role: 'assistant', content, stop_reason: stopReason, stop_sequence: null, usage: USAGE }, requestId: `req_${id}`, type: 'assistant', uuid, timestamp: stamp(), fakeEffort: effort, ...baseFields() });
  lastUuid = uuid; seen.add(uuid);
}
function emitAssistant(id, content, stopReason, uuid, model) {
  out({ type: 'assistant', session_id: sid, uuid, parent_tool_use_id: null, message: { id, role: 'assistant', model, type: 'message', content, stop_reason: stopReason, usage: USAGE } });
}
function appendLocalCommand(command, args, stdoutText) {
  const caveat = '<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It\'s recorded here as context for later messages.</local-command-caveat>';
  transcriptUser(caveat, null, { isMeta: true });
  transcriptUser(`<command-name>/${command}</command-name>\n            <command-message>${command}</command-message>\n            <command-args>${args}</command-args>`, null);
  transcriptUser(`<local-command-stdout>${stdoutText}</local-command-stdout>`, null);
}
function flushLocalRows() { while (localRows.length) { const r = localRows.shift(); appendLocalCommand(r.command, r.args, r.stdoutText); } }
async function sleepInterruptible(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (interruptRequested) return true;
    await sleep(Math.min(25, Math.max(1, end - Date.now())));
  }
  return interruptRequested;
}

// ───────────────────────── 进程登记($HOME/.claude/sessions) ─────────────────────────
const SESS_DIR = path.join(process.env.HOME || '.', '.claude', 'sessions');
let regFiles = [];
function writeRegistration() {
  if (TITLE_GEN || globalThis.__dead) return;
  try {
    fs.mkdirSync(SESS_DIR, { recursive: true });
    const jsonFile = path.join(SESS_DIR, `${process.pid}.json`);
    const keyFile = path.join(SESS_DIR, `${process.pid}.${crypto.randomBytes(32).toString('hex')}.key`);
    fs.writeFileSync(jsonFile, JSON.stringify({ pid: process.pid, sessionId: sid, cwd, startedAt: Date.now(), version: VERSION, peerProtocol: 1, peerFeatures: ['notify_idle', 'reply_across_default_dirs', 'artifact_yield'], kind: 'interactive', entrypoint: 'sdk-ts', pidDomain: 'darwin' }));
    fs.writeFileSync(keyFile, JSON.stringify({ peerToken: 'FAKE-PEER-TOKEN-NOT-A-REAL-SECRET', pidDomain: 'darwin' }));
    regFiles = [jsonFile, keyFile];
  } catch { /* 忽略 */ }
}
/** 开关 CGUI_FAKE_KEEP_SESSION_REG=1(或场景 leaveRegistration:true):退出时不删登记,模拟「被强杀后登记残留」(推断,未取样)。 */
function removeRegistration() {
  if (process.env.CGUI_FAKE_KEEP_SESSION_REG === '1' || readScenario().leaveRegistration) return;
  for (const f of regFiles) { try { fs.unlinkSync(f); } catch { /* 忽略 */ } }
  regFiles = [];
}
writeRegistration();
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { // 被中止:排着的消息只留 enqueue 记录(E5b);SIGKILL 捕不到,什么都不写(E5c)
    if (!TITLE_GEN) { append({ type: 'cost-state', sessionId: sid, costUSD: 0 }); removeRegistration(); }
    process.exit(sig === 'SIGTERM' ? 143 : 130);
  });
}

// ───────────────────────── 排队、合批 ─────────────────────────
const isSlash = (q) => /^\/[A-Za-z]/.test(q.text.trim());
const rank = (q) => (q.priority === 'later' ? 1 : 0); // 默认(now / next / 不带)排在全部 later 之前
function batchContent(batch) {
  if (batch.every((q) => typeof q.content === 'string')) return batch.map((q) => q.text).join('\n');
  return batch.flatMap((q) => (Array.isArray(q.content) ? q.content : [{ type: 'text', text: q.text }]));
}
/** 取下一批:先按优先级(默认在前、later 在后,同级按推入顺序);斜杠命令单独成轮并把批次切开;其余同级连续的合成一轮。 */
function nextBatch() {
  if (!queue.length) return null;
  const ordered = queue.map((q, i) => ({ q, i })).sort((a, b) => rank(a.q) - rank(b.q) || a.i - b.i).map((x) => x.q);
  const batch = [ordered[0]];
  if (!isSlash(ordered[0])) {
    for (const q of ordered.slice(1)) { if (rank(q) !== rank(ordered[0]) || isSlash(q)) break; batch.push(q); }
  }
  batch.forEach((q) => queue.splice(queue.indexOf(q), 1));
  return batch;
}
/** 工具边界:把排着的默认优先级消息并入当前回合(later 与斜杠命令不并入)。 */
function foldQueued() {
  const folded = [];
  for (const q of queue.filter((x) => rank(x) === 0 && !isSlash(x))) {
    queue.splice(queue.indexOf(q), 1);
    const au = uid(); const deliveryId = uid();
    append({ type: 'queue-operation', operation: 'remove', timestamp: stamp(), sessionId: sid, content: q.text, reason: 'absorbed_mid_turn', commandUuid: q.uuid, deliveryId });
    append({ parentUuid: lastUuid, isSidechain: false, attachment: { type: 'queued_command', prompt: q.text, source_uuid: q.uuid || au, delivery_id: deliveryId, commandMode: 'prompt', rowSource: 'local', timestamp: stamp(), hostsOwnTurn: true }, type: 'attachment', uuid: au, timestamp: stamp(), ...baseFields() });
    lastUuid = au; seen.add(au);
    lifecycle(q.uuid, 'started');
    folded.push(q);
  }
  return folded;
}

// ───────────────────────── 一轮 ─────────────────────────
async function runTitleRound() {
  out({ type: 'system', subtype: 'init', session_id: sid, cwd, model: curModel, tools: [], mcp_servers: [], permissionMode: 'default', uuid: uid() });
  emitAssistant(`msg_title_${crypto.randomBytes(3).toString('hex')}`, [{ type: 'text', text: '短标题' }], 'end_turn', uid(), curModel);
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: uid(), result: '短标题', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

/** 斜杠命令:本地命令,没有模型请求(num_turns 0),写 caveat / command / local_command 行。 */
async function runSlashRound(item) {
  lifecycle(item.uuid, 'started');
  append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(), sessionId: sid });
  transcriptUser('<local-command-caveat>local command</local-command-caveat>', null, { isMeta: true });
  transcriptUser(item.text, item.uuid, { rowSource: 'local' });
  const lc = uid();
  append({ parentUuid: lastUuid, type: 'system', subtype: 'local_command', content: `<local-command-stdout>fake ${item.text}</local-command-stdout>`, uuid: lc, timestamp: stamp(), isMeta: false, ...baseFields() });
  lastUuid = lc; seen.add(lc);
  INIT();
  const text = `fake local command: ${item.text}`;
  emitAssistant(`msg_${uid()}`, [{ type: 'text', text }], 'end_turn', uid(), curModel);
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: uid(), result: text, duration_ms: 5, num_turns: 0, total_cost_usd: 0, usage: USAGE });
  lifecycle(item.uuid, 'completed');
  lastResultError = false;
}

async function runRound(batch) {
  if (TITLE_GEN) { await runTitleRound(); return; }
  if (batch.length === 1 && isSlash(batch[0])) { await runSlashRound(batch[0]); return; }
  const sc = readScenario();
  interruptRequested = false;
  const last = batch[batch.length - 1];
  const joined = batch.map((q) => q.text).join('\n');
  const turnEffort = curEffort; // 思考强度从下一轮起生效:本轮开始时取定
  const slow = /SLOW(\d+(?:\.\d+)?)/.exec(joined);
  const bashSleep = /BASHSLEEP(\d+(?:\.\d+)?)/.exec(joined);
  const useTool = Boolean(sc.tool || /\bTOOL\b/.test(joined) || bashSleep);
  const pieceCount = Math.max(1, sc.chunkCount);
  const slowMs = slow ? Math.round(parseFloat(slow[1]) * 1000) : Math.max(0, (pieceCount - 1) * sc.chunkIntervalMs);
  batch.forEach((q) => lifecycle(q.uuid, 'started'));
  if (sc.rowDelayMs) await sleep(sc.rowDelayMs); // 场景开关:started 之后过这么久才写出队与提问行
  batch.forEach(() => append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(), sessionId: sid }));
  turnIndex += 1;
  const promptId = uid();
  const merged = batch.slice(0, -1).map((q) => q.uuid).filter(Boolean);
  const userUuid = last.uuid || uid();
  transcriptUser(batchContent(batch), userUuid, { promptId, promptSource: 'sdk', sentAtMs: last.sentAt, rowSource: 'local', turnOrigin: 'sdk', turnPromptId: promptId, turnPosition: { promptIndex: 0, turnIndex }, ...(batch.length > 1 ? { mergedSendUuids: merged } : {}), turnAttributionKey: userUuid });
  if (sc.appendFile) { try { fs.appendFileSync(path.join(cwd, sc.appendFile), `R:${joined}\n`); } catch { /* 忽略 */ } }
  const turnUuids = batch.map((q) => q.uuid).filter(Boolean);
  INIT();
  STATUS_REQ(turnUuids);
  clog('turn', { turnIndex, uuids: turnUuids, effort: turnEffort, model: curModel, tool: useTool });
  let reqModel = curModel;
  let id = `msg_${uid()}`;
  let textUuid = uid();
  let absorbed = [];
  let all = '';
  let interrupted = false;
  evt({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: reqModel, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
  if (useTool) {
    interrupted = await sleepInterruptible(slowMs); // 第一次请求的耗时在先,然后才出工具调用(取样 E1d、E15)
    if (!interrupted) {
      const toolId = `toolu_${crypto.randomBytes(6).toString('hex')}`;
      const tuUuid = uid(); const trUuid = uid();
      const input = { command: bashSleep ? `sleep ${bashSleep[1]}` : 'echo hi' };
      const toolUse = [{ type: 'tool_use', id: toolId, name: 'Bash', input }];
      transcriptAssistant(id, toolUse, 'tool_use', tuUuid, reqModel, turnEffort);
      emitAssistant(id, toolUse, 'tool_use', tuUuid, reqModel);
      if (bashSleep) interrupted = await sleepInterruptible(Math.round(parseFloat(bashSleep[1]) * 1000));
      if (!interrupted) {
        const result = [{ type: 'tool_result', tool_use_id: toolId, content: 'hi', is_error: false }];
        append({ parentUuid: lastUuid, isSidechain: false, promptId, type: 'user', message: { role: 'user', content: result }, uuid: trUuid, timestamp: stamp(), toolUseResult: { stdout: 'hi' }, ...baseFields() });
        lastUuid = trUuid; seen.add(trUuid);
        out({ type: 'user', session_id: sid, uuid: trUuid, parent_tool_use_id: null, message: { role: 'user', content: result } });
        absorbed = foldQueued();
        reqModel = curModel; // 工具边界之后的新请求立即用当前模型(E15)
        id = `msg_${uid()}`; textUuid = uid();
        STATUS_REQ([...turnUuids, ...absorbed.map((q) => q.uuid).filter(Boolean)]);
        evt({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: reqModel, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
        all = `${sc.textPrefix || ''}片段0001。`;
        evt({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        evt({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: all } });
      }
    }
  } else {
    evt({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    for (let i = 1; i <= pieceCount && !interrupted; i += 1) {
      const piece = `${i === 1 ? (sc.textPrefix || '') : ''}片段${String(i).padStart(4, '0')}。`;
      all += piece;
      evt({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
      interrupted = await sleepInterruptible(slowMs / pieceCount);
    }
  }
  if (interrupted) {
    const markUuid = uid();
    const markContent = [{ type: 'text', text: '[Request interrupted by user]' }];
    append({ parentUuid: lastUuid, isSidechain: false, promptId, type: 'user', message: { role: 'user', content: markContent }, rowSource: 'harness', uuid: markUuid, timestamp: stamp(), userType: 'external', entrypoint: 'sdk-ts', cwd, sessionId: sid, version: VERSION, gitBranch: 'HEAD' });
    lastUuid = markUuid; seen.add(markUuid);
    out({ type: 'user', session_id: sid, uuid: markUuid, parent_tool_use_id: null, message: { role: 'user', content: markContent } });
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, uuid: uid(), result: '', duration_ms: 100, num_turns: 2, total_cost_usd: 0, usage: USAGE, errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'] });
    batch.forEach((q) => lifecycle(q.uuid, 'cancelled'));
    absorbed.forEach((q) => lifecycle(q.uuid, 'cancelled'));
    lastResultError = true;
    flushLocalRows();
    return;
  }
  evt({ type: 'content_block_stop', index: 0 });
  const content = [{ type: 'text', text: all }];
  emitAssistant(id, content, 'end_turn', textUuid, reqModel);
  transcriptAssistant(id, content, 'end_turn', textUuid, reqModel, turnEffort);
  flushLocalRows();
  append({ type: 'last-prompt', lastPrompt: last.text.slice(0, 60), leafUuid: lastUuid, sessionId: sid });
  evt({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
  evt({ type: 'message_stop' });
  absorbed.forEach((q) => lifecycle(q.uuid, 'completed')); // 并入的先于本轮结果(E1d、E7)
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: uid(), result: all, duration_ms: 100, num_turns: useTool ? 2 : 1, total_cost_usd: 0, usage: USAGE });
  batch.forEach((q) => lifecycle(q.uuid, 'completed'));
  lastResultError = false;
}

async function pump() {
  if (running) return;
  running = true;
  for (let batch = nextBatch(); batch; batch = nextBatch()) await runRound(batch);
  running = false;
}

// ───────────────────────── 标准输入 ─────────────────────────
const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) { await runRound([{ text: printArg, content: printArg, uuid: null, priority: null, sentAt: Date.now() }]); process.exit(0); }

const reply = (requestId, response) => out({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
/** 撤回一条排着的消息:生命周期 cancelled,会话记录写一行无内容的 dequeue(取样 E3);op 由调用方给。 */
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
  clog('control', { subtype: req.subtype, message_uuid: req.message_uuid, cancel_queued: req.cancel_queued, model: req.model, mode: req.mode, settings: req.settings });
  if (req.subtype === 'initialize' && sc.hangInit) return;
  if (req.subtype === 'cancel_async_message') {
    const q = queue.find((x) => x.uuid && x.uuid === req.message_uuid);
    if (q && sc.cancelPendingMs > 0) { reply(msg.request_id, { cancelled: false }); setTimeout(() => cancelQueuedItem(q, 'dequeue'), sc.cancelPendingMs); return; }
    if (q && cancelQueuedItem(q, 'dequeue')) { reply(msg.request_id, { cancelled: true }); return; }
    reply(msg.request_id, { cancelled: false }); // 已开始 / 已完成 / 不存在
    return;
  }
  if (req.subtype === 'interrupt') {
    if (req.cancel_queued === true) {
      const cancelled = [];
      for (const q of queue.slice()) {
        queue.splice(queue.indexOf(q), 1);
        append({ type: 'queue-operation', operation: 'remove', timestamp: stamp(), sessionId: sid, content: q.text, reason: 'cleared_on_cancel', commandUuid: q.uuid });
        lifecycle(q.uuid, 'cancelled');
        if (q.uuid) cancelled.push(q.uuid);
      }
      reply(msg.request_id, { still_queued: [], cancelled });
    } else reply(msg.request_id, { still_queued: queue.map((q) => q.uuid).filter(Boolean) });
    if (running) interruptRequested = true;
    return;
  }
  if (req.subtype === 'set_model') {
    curModel = req.model && req.model !== 'default' ? req.model : DEFAULT_MODEL; // 立即生效:当前这一轮之后的请求就用新模型
    out({ type: 'user', session_id: sid, uuid: uid(), parent_tool_use_id: null, isReplay: true, message: { role: 'user', content: `<local-command-stdout>Set model to \`${curModel}\`</local-command-stdout>` } });
    localRows.push({ command: 'model', args: curModel, stdoutText: `Set model to \`${curModel}\`` });
    if (!running) flushLocalRows();
    reply(msg.request_id, {});
    return;
  }
  if (req.subtype === 'set_permission_mode') {
    curPerm = req.mode || 'default';
    out({ type: 'system', subtype: 'status', status: null, permissionMode: curPerm, uuid: uid(), session_id: sid, written_at: stamp() });
    reply(msg.request_id, {});
    return;
  }
  if (req.subtype === 'apply_flag_settings') {
    const level = req.settings && req.settings.effortLevel;
    if (typeof level === 'string' && level) curEffort = level; // 当前这一轮已取定旧值,下一轮起生效
    reply(msg.request_id, {});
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
  const content = msg.message && msg.message.content;
  const text = textOfContent(content);
  const uuid = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
  const priority = typeof msg.priority === 'string' ? msg.priority : null;
  const dup = Boolean(uuid && seen.has(uuid));
  clog('stdin', { uuid, text, priority, ignored: dup });
  if (TITLE_GEN) { queue.push({ text, content, uuid, priority }); void pump(); return; }
  if (dup) return; // 已出现过的编号(含撤回过的):整条丢弃,没有生命周期、不写记录、不执行(E7c)
  received += 1;
  if (uuid) { seen.add(uuid); lifecycle(uuid, 'queued'); }
  append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(), sessionId: sid, ...(typeof content === 'string' ? { content: text } : {}) });
  queue.push({ text, content, uuid, priority, sentAt: Date.now() });
  void pump();
});
await new Promise((resolve) => rl.on('close', resolve));
while (running || queue.length) { if (!running) void pump(); await sleep(25); } // 输入结束(含父进程被杀):先跑完手上的与排着的再退出(E5a、E14、E17b)
if (!TITLE_GEN) {
  const sc = readScenario();
  if (received === 0) append({ type: 'mode', mode: 'normal', sessionId: sid });
  append({ type: 'cost-state', sessionId: sid, costUSD: 0 });
  if (sc.writeUuidLineOnExit) append({ parentUuid: lastUuid, type: 'system', subtype: 'informational', content: '退出时写入的带编号记录', uuid: uid(), timestamp: stamp(), isMeta: false, ...baseFields() });
  removeRegistration(); // 排着的全部跑完之后才删登记(E17b)
}
process.exit(lastResultError ? 1 : 0); // 最后一条结果是错误:退出码 1(E13)
