#!/usr/bin/env node
// r361a-rollback-queue-steer-think 离线假 Claude CLI 2.1.358 桩（只说 stream-json 与 CLI 写盘 JSONL，零上游网络）
import '../../fake-workspace-trust.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const CTL = process.env.R388_CTL_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const PIDFILE = process.env.R388_PIDFILE || '';
const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  return eq === undefined ? undefined : eq.slice(n.length + 1);
};

if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('2.1.358 (Claude Code)\n');
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: claude [options]\n');
  process.exit(0);
}

try { fs.mkdirSync(CTL, { recursive: true }); } catch { /* ignore */ }
try { fs.appendFileSync(path.join(CTL, 'cli-pids.log'), `fake-claude ${process.pid}\n`); } catch { /* ignore */ }
if (PIDFILE) {
  try { fs.appendFileSync(PIDFILE, `fake-claude ${process.pid}\n`); } catch { /* ignore */ }
}

const AT = argOf('--resume-session-at');
const DROPS = argOf('--resume-drops-turn');
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const cwd = process.cwd();
const WS = path.basename(cwd);
const TITLE_GEN = /cgui-title/.test(cwd) || argv.includes('--no-session-persistence');
const PROJ = path.join(process.env.HOME || '.', '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const TRANSCRIPT = path.join(PROJ, `${sid}.jsonl`);
const MODEL = argOf('--model') || 'claude-sonnet-4-6';
const VERSION = '2.1.358';
const USAGE = { input_tokens: 140, output_tokens: 48, cache_read_input_tokens: 2400, cache_creation_input_tokens: 120 };
const NUMBERED = new Set(['user', 'assistant', 'system', 'attachment', 'progress']);

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const baseFields = () => ({ isSidechain: false, userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId: sid, version: VERSION, gitBranch: '' });
const evt = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: uid() });
const clog = (name, o) => {
  if (TITLE_GEN) return;
  try { fs.appendFileSync(path.join(CTL, `${name}-${WS}.jsonl`), `${JSON.stringify({ t: Date.now(), ...o })}\n`); } catch { /* ignore */ }
};
const setFlag = (name) => {
  if (TITLE_GEN) return;
  try { fs.writeFileSync(path.join(CTL, `flag-${name}-${WS}`), `${Date.now()}\n`); } catch { /* ignore */ }
};
const hasGate = (name) => fs.existsSync(path.join(CTL, `gate-${name}-${WS}`));
const append = (line) => {
  if (TITLE_GEN) return;
  try {
    fs.mkdirSync(PROJ, { recursive: true });
    fs.appendFileSync(TRANSCRIPT, `${JSON.stringify(line)}\n`);
  } catch { /* ignore */ }
};

clog('launch', { pid: process.pid, argv, sid });

function readScenario() {
  const defaults = {
    mode: 'fast',
    chunkCount: 3,
    chunkIntervalMs: 80,
    textPrefix: '',
    rowDelayMs: 0,
    appendFile: null,
    postFoldMode: 'text',
    afterSteerMs: 350,
    holdMaxMs: 60_000,
    holdBeforeInit: false,
    rejectWith: null,
    unknownOptionExit: false,
    writeUuidLineOnExit: false,
    cancelPendingMs: 0,
    shortToolId: 'toolu_short_1',
    overflowCount: 5050,
  };
  for (const fname of [`scenario-${WS}.json`, 'scenario.json']) {
    const p = path.join(CTL, fname);
    if (fs.existsSync(p)) {
      try { return { ...defaults, ...JSON.parse(fs.readFileSync(p, 'utf8')) }; } catch { /* ignore */ }
    }
  }
  return defaults;
}

const recs = [];
const seen = new Set();
let lastUuid = null;
let originalLastUuid = null;
function reloadTranscript() {
  recs.length = 0;
  lastUuid = null;
  try {
    for (const l of fs.readFileSync(TRANSCRIPT, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try {
        const o = JSON.parse(l);
        if (!o) continue;
        recs.push(o);
        if (typeof o.uuid === 'string' && o.uuid) {
          seen.add(o.uuid);
          if (NUMBERED.has(o.type)) lastUuid = o.uuid;
        }
      } catch { /* skip broken */ }
    }
  } catch { /* new session */ }
  originalLastUuid = lastUuid;
}
reloadTranscript();

const textOfContent = (c) => (typeof c === 'string'
  ? c
  : (Array.isArray(c) ? c.map((b) => (b && b.text) || '').join('') : ''));

function isPromptRow(r) {
  if (!r || r.type !== 'user' || r.isMeta === true || r.isCompactSummary === true) return false;
  const c = r.message && r.message.content;
  if (typeof c === 'string') { if (!c.trim()) return false; }
  else if (!(Array.isArray(c) && c.some((b) => b && b.type !== 'tool_result'))) return false;
  const t = textOfContent(c).trim();
  return !/^(\[Request interrupted by user|<local-command-stdout>|<local-command-stderr>)/.test(t);
}

function isNonDialogAttachmentOrHook(r) {
  if (!r) return false;
  if (r.type === 'progress') return true;
  if (r.type === 'attachment') {
    const t = r.attachment && r.attachment.type;
    return t !== 'queued_command';
  }
  if (r.type === 'system') {
    return r.subtype !== 'compact_boundary';
  }
  return false;
}

function isUnansweredToolUseRow(r) {
  if (!r || r.type !== 'assistant') return false;
  const blocks = r.message && Array.isArray(r.message.content) ? r.message.content : [];
  return blocks.some((b) => b && b.type === 'tool_use');
}

function rejectAndExit(msg) {
  globalThis.__dead = true;
  process.stdout.write(
    `${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, uuid: uid(), result: '', errors: [msg] })}\n`,
    () => process.exit(1),
  );
}

// 启动校验（遵循 CLI 2.1.358 --resume-session-at / --resume-drops-turn 约束）
if (!TITLE_GEN && (AT !== undefined || DROPS !== undefined)) {
  const sc = readScenario();
  if (sc.unknownOptionExit) {
    globalThis.__dead = true;
    process.stderr.write("error: unknown option '--resume-session-at'\n", () => process.exit(1));
  } else if (sc.rejectWith) {
    rejectAndExit(sc.rejectWith);
  } else {
    let boundary = -1;
    recs.forEach((r, i) => { if (r.type === 'system' && r.subtype === 'compact_boundary') boundary = i; });
    const atRec = recs.find((r, i) => i >= Math.max(boundary, 0) && r.uuid === AT && NUMBERED.has(r.type));
    if (AT !== undefined && !atRec) {
      rejectAndExit(`No message found with message.uuid of: ${AT}`);
    } else if (AT !== undefined && (isNonDialogAttachmentOrHook(atRec) || isUnansweredToolUseRow(atRec))) {
      // 真实 CLI 不能在非对话附着行或未配对的 tool_use 助手行处续接（B13 / B15）
      rejectAndExit(`No message found with message.uuid of: ${AT}`);
    } else {
      let bad = null;
      if (DROPS !== undefined) {
        const byId = new Map(recs.filter((r) => r.uuid && NUMBERED.has(r.type)).map((r) => [r.uuid, r]));
        const dropped = [];
        for (let cur = byId.get(lastUuid); cur && cur.uuid !== AT; cur = byId.get(cur.parentUuid)) dropped.unshift(cur);
        const lead = dropped.findIndex((r) => !(r.type === 'user' && (r.isMeta === true || r.isCompactSummary === true)));
        const head = `Resume rejected by --resume-drops-turn: resuming at ${AT} would discard entries not attributable to turn ${DROPS}`;
        if (dropped.length) {
          const first = dropped[lead < 0 ? 0 : lead];
          if (!(isPromptRow(first) && first.uuid === DROPS)) {
            bad = `${head}: range does not start with the declared turn prompt; first discarded entry 0 [type=${first.type}, uuid=${first.uuid}]`;
          } else {
            dropped.forEach((r, i) => {
              if (bad || i <= (lead < 0 ? 0 : lead)) return;
              if (isPromptRow(r)) bad = `${head}: range contains a user entry not attributable to the declared turn; entry ${i} [type=user, uuid=${r.uuid}]`;
              else if (r.type === 'attachment' && r.attachment && r.attachment.type === 'queued_command') {
                bad = `${head}: range contains absorbed queued content; entry ${i} [type=attachment (queued_command), uuid=${r.uuid}]`;
              }
            });
          }
        }
      }
      if (bad) rejectAndExit(bad);
      else if (AT !== undefined) lastUuid = AT;
    }
  }
}

let interruptRequested = false;
let received = 0;
const ABORT_FILE = path.join(CTL, `abort-${WS}`);
const aborted = () => fs.existsSync(ABORT_FILE);
let running = false;
let roundActive = false;
let foldOpen = false;
const mainQueue = [];
const pendingSteers = [];
const laterQueue = [];
let foldedThisRound = [];
let steerSeenAt = null;
let bgTaskPending = null;

const lifecycle = (uuid, state) => {
  if (uuid && !TITLE_GEN) {
    out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: uid(), session_id: sid });
  }
};

function emitInit() {
  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd,
    model: MODEL,
    tools: ['Bash', 'Read', 'Edit'],
    mcp_servers: [],
    permissionMode: 'default',
    claude_code_version: VERSION,
    capabilities: [
      'interrupt_receipt_v1',
      'interrupt_cancel_queued_v1',
      'interrupt_send_now_v1',
      'interrupt_requeue_taken_v1',
      'msg_lifecycle_v1',
    ],
    uuid: uid(),
  });
}

function transcriptUser(content, uuid, extra = {}) {
  const u = uuid || uid();
  append({
    parentUuid: lastUuid,
    promptId: uid(),
    type: 'user',
    message: { role: 'user', content },
    uuid: u,
    timestamp: stamp(),
    permissionMode: 'default',
    ...baseFields(),
    ...extra,
  });
  lastUuid = u;
  seen.add(u);
  return u;
}

function transcriptAssistant(id, content, stopReason, uuid) {
  const u = uuid || uid();
  append({
    parentUuid: lastUuid,
    message: { model: MODEL, id, type: 'message', role: 'assistant', content, stop_reason: stopReason, stop_sequence: null, usage: USAGE },
    requestId: `req_${id}`,
    type: 'assistant',
    uuid: u,
    timestamp: stamp(),
    ...baseFields(),
  });
  lastUuid = u;
  seen.add(u);
  return u;
}

function emitAssistant(id, content, stopReason, uuid) {
  out({
    type: 'assistant',
    session_id: sid,
    uuid: uuid || uid(),
    parent_tool_use_id: null,
    message: { id, role: 'assistant', model: MODEL, type: 'message', content, stop_reason: stopReason, usage: USAGE },
  });
}

async function waitMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (interruptRequested) return 'stop';
    if (aborted()) return 'abort';
    await sleep(Math.min(25, Math.max(1, end - Date.now())));
  }
  return 'ok';
}

async function waitUntil(pred, maxMs = 45_000) {
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    if (interruptRequested) return 'stop';
    if (aborted()) return 'abort';
    if (pred()) return 'ok';
    await sleep(25);
  }
  return 'timeout';
}

function foldPendingSteers() {
  const absorbed = [];
  while (pendingSteers.length) {
    const s = pendingSteers.shift();
    const deliveryId = uid();
    const attUuid = uid();
    append({
      type: 'queue-operation',
      operation: 'remove',
      timestamp: stamp(),
      sessionId: sid,
      content: s.text,
      reason: 'absorbed_mid_turn',
      commandUuid: s.uuid,
      deliveryId,
    });
    append({
      parentUuid: lastUuid,
      type: 'attachment',
      attachment: {
        type: 'queued_command',
        prompt: s.text,
        source_uuid: s.uuid || attUuid,
        delivery_id: deliveryId,
        commandMode: 'prompt',
        timestamp: s.ts,
      },
      uuid: attUuid,
      timestamp: s.ts,
      ...baseFields(),
    });
    lastUuid = attUuid;
    seen.add(attUuid);
    lifecycle(s.uuid, 'started');
    foldedThisRound.push(s.uuid);
    absorbed.push({ ...s, attUuid });
    clog('folded', { steerUuid: s.uuid, attUuid, text: s.text, hasImage: s.hasImage });
  }
  if (absorbed.length) setFlag('folded');
  return absorbed;
}

function emitInterrupted(item, { droppedMode = false } = {}) {
  const markUuid = uid();
  const markContent = [{ type: 'text', text: '[Request interrupted by user]' }];
  out({ type: 'user', session_id: sid, uuid: markUuid, parent_tool_use_id: null, message: { role: 'user', content: markContent } });
  transcriptUser(markContent, markUuid, droppedMode && item.uuid ? { droppedPromptUuids: [item.uuid] } : {});
  lifecycle(item.uuid, 'cancelled');
  foldedThisRound.splice(0).forEach((u) => lifecycle(u, 'cancelled'));
  out({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    session_id: sid,
    uuid: uid(),
    duration_ms: 80,
    num_turns: 1,
    total_cost_usd: 0,
    usage: USAGE,
    errors: [],
  });
}

async function runTitleRound() {
  emitInit();
  emitAssistant(`msg_title_${uid().slice(0, 8)}`, [{ type: 'text', text: '短标题' }], 'end_turn', uid());
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: uid(), result: '短标题', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
}

async function streamTextTurn(item, sc, textBody) {
  const msgId = `msg_${uid()}`;
  const textUuid = uid();
  evt({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
  evt({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  let body = '';
  for (let i = 1; i <= sc.chunkCount; i += 1) {
    if (interruptRequested || aborted()) break;
    const piece = textBody && i === 1 ? textBody : `${i === 1 ? (sc.textPrefix || '') : ''}片段${String(i).padStart(4, '0')}。`;
    body += piece;
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
    if (i < sc.chunkCount && (await waitMs(sc.chunkIntervalMs)) !== 'ok') break;
  }
  if (interruptRequested) {
    if (body) {
      emitAssistant(msgId, [{ type: 'text', text: body }], null, textUuid);
      transcriptAssistant(msgId, [{ type: 'text', text: body }], null, textUuid);
    }
    emitInterrupted(item);
    return;
  }
  evt({ type: 'content_block_stop', index: 0 });
  emitAssistant(msgId, [{ type: 'text', text: body }], 'end_turn', textUuid);
  transcriptAssistant(msgId, [{ type: 'text', text: body }], 'end_turn', textUuid);
  append({ type: 'last-prompt', lastPrompt: item.text.slice(0, 60), sessionId: sid });
  evt({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
  evt({ type: 'message_stop' });
  foldedThisRound.splice(0).forEach((u) => lifecycle(u, 'completed'));
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: uid(), result: body, duration_ms: 80, num_turns: 1, total_cost_usd: 0, usage: USAGE });
  lifecycle(item.uuid, 'completed');
}

async function runRound(item) {
  if (TITLE_GEN) { await runTitleRound(); return; }
  const sc = readScenario();
  interruptRequested = false;
  steerSeenAt = null;
  foldedThisRound = [];
  roundActive = true;
  foldOpen = false;
  bgTaskPending = null;

  // 本地命令快速模拟（如 /compact /clear /btw 等）
  if (/^\/(compact|clear|btw|side|remote-control|rc)\b/i.test(item.text.trim())) {
    lifecycle(item.uuid, 'started');
    append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(), sessionId: sid });
    transcriptUser(item.text, item.uuid);
    emitInit();
    await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, `LOCAL_CMD_ACK:${item.text.trim()}`);
    roundActive = false;
    return;
  }

  lifecycle(item.uuid, 'started');

  if (sc.holdBeforeInit) {
    setFlag('holding-before-init');
    const r = await waitUntil(() => hasGate('init'), sc.holdMaxMs);
    if (r === 'stop') {
      emitInterrupted(item, { droppedMode: true });
      roundActive = false;
      return;
    }
  }

  if (sc.mode === 'interrupt-drop') {
    const hUuid = uid();
    const sUuid = uid();
    append({ parentUuid: lastUuid, type: 'attachment', attachment: { type: 'hook_success', hookName: 'UserPromptSubmit' }, uuid: hUuid, timestamp: stamp(), ...baseFields() });
    lastUuid = hUuid;
    append({ parentUuid: lastUuid, type: 'attachment', attachment: { type: 'skill_listing', skills: [] }, uuid: sUuid, timestamp: stamp(), ...baseFields() });
    lastUuid = sUuid;
    emitInit();
    setFlag('ready-interrupt-drop');
    const r = await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
    if (r === 'stop') {
      emitInterrupted(item, { droppedMode: true });
      roundActive = false;
      return;
    }
  }

  if (sc.rowDelayMs > 0) {
    emitInit();
    out({ type: 'system', subtype: 'status', status: 'requesting', user_message_uuids: item.uuid ? [item.uuid] : [], uuid: uid(), session_id: sid });
    setFlag('row-delayed');
    const r = await waitMs(sc.rowDelayMs);
    if (r === 'stop') {
      emitInterrupted(item, { droppedMode: true });
      roundActive = false;
      return;
    }
  }

  append({ type: 'queue-operation', operation: 'dequeue', timestamp: stamp(), sessionId: sid });
  transcriptUser(item.rawContent || item.text, item.uuid);
  if (sc.appendFile) {
    try { fs.appendFileSync(path.join(cwd, sc.appendFile), `R:${item.text}\n`); } catch { /* ignore */ }
  }
  if (!(sc.rowDelayMs > 0)) {
    emitInit();
    out({ type: 'system', subtype: 'status', status: 'requesting', user_message_uuids: item.uuid ? [item.uuid] : [], uuid: uid(), session_id: sid });
  }

  if (sc.mode === 'connect-only') {
    setFlag('connect-only-ready');
    const r = await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
    if (r === 'stop') { emitInterrupted(item); roundActive = false; return; }
    await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, 'CONNECT_ONLY_DONE');
    roundActive = false;
    return;
  }

  if (sc.mode === 'only-thinking-tool') {
    const msgId = `msg_${uid()}`;
    const toolId = `toolu_r361a_b18_${uid().slice(0, 6)}`;
    const toolInput = { command: 'echo b18-probe', description: 'B18实时工具调用' };
    evt({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    evt({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
    const thinkLines = [
      'B18_THINK_LINE_1 首轮仅思考阶段开始分析依赖链路。',
      '\nB18_THINK_LINE_2 检查工作区状态并准备发起实时工具调用。',
      '\nB18_THINK_LINE_3 确认尚未输出任何正文字符时用户即可点击展开阅读完整思考。',
    ];
    let thinkFull = '';
    for (const chunk of thinkLines) {
      thinkFull += chunk;
      evt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: chunk } });
      await waitMs(40);
    }
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_b18' } });
    evt({ type: 'content_block_stop', index: 0 });
    setFlag('b18-think-only-ready');

    // 先在纯思考（零正文、零工具调用）阶段挂起，等测试放行 b18-tool 后再推送实时工具调用
    const wTool = await waitUntil(() => hasGate('b18-tool') || hasGate('finish'), sc.holdMaxMs);
    if (wTool === 'stop') { emitInterrupted(item); roundActive = false; return; }
    if (!hasGate('finish')) {
      evt({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: toolId, name: 'Bash', input: {} } });
      evt({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolInput) } });
      evt({ type: 'content_block_stop', index: 1 });
      setFlag('b18-live-ready');
    }

    const w1 = await waitUntil(() => hasGate('b18-more') || hasGate('b18-compact') || hasGate('finish'), sc.holdMaxMs);
    if (w1 === 'stop') { emitInterrupted(item); roundActive = false; return; }

    if (hasGate('b18-more')) {
      const tuUuid = uid();
      const trUuid = uid();
      const blocks = [
        { type: 'thinking', thinking: thinkFull, signature: 'sig_b18' },
        { type: 'tool_use', id: toolId, name: 'Bash', input: toolInput },
      ];
      emitAssistant(msgId, blocks, 'tool_use', tuUuid);
      transcriptAssistant(msgId, blocks, 'tool_use', tuUuid);
      out({ type: 'user', session_id: sid, uuid: trUuid, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'b18-probe-ok', is_error: false }] } });
      append({ parentUuid: lastUuid, type: 'user', uuid: trUuid, timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'b18-probe-ok', is_error: false }] }, ...baseFields() });
      lastUuid = trUuid;
      const msgId2 = `msg_${uid()}`;
      evt({ type: 'message_start', message: { id: msgId2, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
      evt({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
      evt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'B18_THINK_DELTA_LIVE_2 增量思考持续更新中。' } });
      setFlag('b18-delta-sent');
      if (hasGate('b18-compact') || (await waitUntil(() => hasGate('b18-compact') || hasGate('finish'), sc.holdMaxMs)) === 'ok') {
        if (hasGate('b18-compact')) {
          out({ type: 'system', subtype: 'status', status: 'compacting', uuid: uid(), session_id: sid });
          setFlag('b18-compacting');
          await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
        }
      }
      if (interruptRequested) { emitInterrupted(item); roundActive = false; return; }
      evt({ type: 'content_block_stop', index: 0 });
    }
    await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, 'B18_FINAL_ANSWER');
    roundActive = false;
    return;
  }

  if (sc.mode === 'reattach-short-tool') {
    setFlag('reattach-ready');
    const wStart = await waitUntil(() => hasGate('start-stream'), sc.holdMaxMs);
    if (wStart === 'stop') { emitInterrupted(item); roundActive = false; return; }
    const msgId = `msg_${uid()}`;
    const shortId = sc.shortToolId || 'toolu_short_1';
    const toolInput = { command: 'echo b20-current-round', description: 'B20_CURRENT_ROUND_TOOL' };
    const thinkText = 'B20_REATTACH_THINK_ONLY 重接态新思考内容尚未落盘。';
    evt({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    evt({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thinkText } });
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_b20' } });
    evt({ type: 'content_block_stop', index: 0 });
    setFlag('reattach-think-sent');

    const wTool20 = await waitUntil(() => hasGate('reattach-tool') || hasGate('persist') || hasGate('finish'), sc.holdMaxMs);
    if (wTool20 === 'stop') { emitInterrupted(item); roundActive = false; return; }
    evt({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: shortId, name: 'Bash', input: {} } });
    evt({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolInput) } });
    evt({ type: 'content_block_stop', index: 1 });
    setFlag('reattach-stream-sent');

    const wPersist = await waitUntil(() => hasGate('persist'), sc.holdMaxMs);
    if (wPersist === 'stop') { emitInterrupted(item); roundActive = false; return; }
    const tuUuid = uid();
    const trUuid = uid();
    const blocks = [
      { type: 'thinking', thinking: thinkText, signature: 'sig_b20' },
      { type: 'tool_use', id: shortId, name: 'Bash', input: toolInput },
    ];
    emitAssistant(msgId, blocks, 'tool_use', tuUuid);
    transcriptAssistant(msgId, blocks, 'tool_use', tuUuid);
    out({ type: 'user', session_id: sid, uuid: trUuid, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: shortId, content: 'b20-tool-ok', is_error: false }] } });
    append({ parentUuid: lastUuid, type: 'user', uuid: trUuid, timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: shortId, content: 'b20-tool-ok', is_error: false }] }, ...baseFields() });
    lastUuid = trUuid;
    setFlag('reattach-persisted');
    const wEnd = await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
    if (wEnd === 'stop') { emitInterrupted(item); roundActive = false; return; }
    await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, 'B20_FINAL_DONE');
    roundActive = false;
    return;
  }

  if (sc.mode === 'overflow-5050') {
    setFlag('overflow-ready');
    const wGo = await waitUntil(() => hasGate('overflow-go'), sc.holdMaxMs);
    if (wGo === 'stop') { emitInterrupted(item); roundActive = false; return; }
    const msgId = `msg_${uid()}`;
    evt({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    evt({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
    const total = Number(sc.overflowCount) || 5050;
    for (let i = 0; i < total; i += 1) {
      evt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '.' } });
    }
    evt({ type: 'content_block_stop', index: 0 });
    setFlag('overflow-done');

    const wAfter = await waitUntil(() => hasGate('overflow-after'), sc.holdMaxMs);
    if (wAfter === 'stop') { emitInterrupted(item); roundActive = false; return; }
    const msgId2 = `msg_${uid()}`;
    const toolId2 = `toolu_b21_after_${uid().slice(0, 6)}`;
    evt({ type: 'message_start', message: { id: msgId2, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    evt({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'B21_AFTER_OVERFLOW_THINK 降级重接后新到达的思考内容。' } });
    evt({ type: 'content_block_stop', index: 0 });
    evt({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: toolId2, name: 'Read', input: {} } });
    evt({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: 'B21_OVERFLOW_FILE.md' }) } });
    evt({ type: 'content_block_stop', index: 1 });
    setFlag('overflow-post-sent');

    const wEnd = await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
    if (wEnd === 'stop') { emitInterrupted(item); roundActive = false; return; }
    await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, 'B21_OVERFLOW_FINAL');
    roundActive = false;
    return;
  }

  if (sc.mode === 'bg-bash') {
    foldOpen = true;
    const msgId = `msg_${uid()}`;
    const toolId = `toolu_bg_${uid().slice(0, 6)}`;
    const toolInput = { command: 'sleep 30', description: 'BG_LONG_CMD' };
    const tuUuid = uid();
    evt({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    evt({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolId, name: 'Bash', input: {} } });
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolInput) } });
    evt({ type: 'content_block_stop', index: 0 });
    emitAssistant(msgId, [{ type: 'tool_use', id: toolId, name: 'Bash', input: toolInput }], 'tool_use', tuUuid);
    transcriptAssistant(msgId, [{ type: 'tool_use', id: toolId, name: 'Bash', input: toolInput }], 'tool_use', tuUuid);
    bgTaskPending = { toolId, taskId: `task_bg_${uid().slice(0, 6)}`, backgrounded: false };
    setFlag('bg-tool-active');

    const w = await waitUntil(() => (bgTaskPending && bgTaskPending.backgrounded) || hasGate('finish'), sc.holdMaxMs);
    if (w === 'stop') { emitInterrupted(item); roundActive = false; return; }

    // 保持后台运行态继续等待并入或排队测试完成
    const trUuid = uid();
    out({ type: 'user', session_id: sid, uuid: trUuid, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'moved to background', is_error: false }] } });
    append({ parentUuid: lastUuid, type: 'user', uuid: trUuid, timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'moved to background', is_error: false }] }, ...baseFields() });
    lastUuid = trUuid;
    setFlag('bg-running');

    const w2 = await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
    if (w2 === 'stop') { emitInterrupted(item); roundActive = false; return; }
    foldPendingSteers();
    await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, 'BG_ROUND_DONE');
    roundActive = false;
    return;
  }

  if (sc.mode === 'tool-hold') {
    foldOpen = true;
    const msgId = `msg_${uid()}`;
    const toolId = `toolu_hold_${uid().slice(0, 6)}`;
    const toolInput = { command: 'echo tool-hold', description: 'R388_HOLD_TOOL' };
    const preBlocks = [];
    let idx = 0;

    evt({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    if (sc.postFoldMode === 'no-id-prev-tool') {
      const prevThink = 'B19_PRE_OLD_THINK_DO_NOT_DUP 前段旧思考不应在并入后重复出现。';
      evt({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '', signature: '' } });
      evt({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: prevThink } });
      evt({ type: 'content_block_stop', index: idx });
      preBlocks.push({ type: 'thinking', thinking: prevThink, signature: 'sig_pre' });
      idx += 1;
      evt({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: '', name: 'Bash', input: { command: 'echo old-noid' } } });
      evt({ type: 'content_block_stop', index: idx });
      preBlocks.push({ type: 'tool_use', id: '', name: 'Bash', input: { command: 'echo old-noid' } });
      idx += 1;
    } else {
      const preText = 'TOOL_HOLD_PRE_TEXT。';
      evt({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } });
      evt({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: preText } });
      evt({ type: 'content_block_stop', index: idx });
      preBlocks.push({ type: 'text', text: preText });
      idx += 1;
    }

    evt({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: toolId, name: 'Bash', input: {} } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolInput) } });
    evt({ type: 'content_block_stop', index: idx });
    preBlocks.push({ type: 'tool_use', id: toolId, name: 'Bash', input: toolInput });
    const tuUuid = uid();
    emitAssistant(msgId, preBlocks, 'tool_use', tuUuid);
    transcriptAssistant(msgId, preBlocks, 'tool_use', tuUuid);
    evt({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: USAGE });
    evt({ type: 'message_stop' });
    setFlag('tool-holding');

    const wSteer = await waitUntil(
      () => hasGate('tool') || (steerSeenAt !== null && Date.now() - steerSeenAt >= sc.afterSteerMs),
      sc.holdMaxMs,
    );
    if (wSteer === 'stop') { emitInterrupted(item); roundActive = false; return; }

    const trUuid = uid();
    out({ type: 'user', session_id: sid, uuid: trUuid, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'hold-tool-result', is_error: false }] } });
    append({ parentUuid: lastUuid, type: 'user', uuid: trUuid, timestamp: stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'hold-tool-result', is_error: false }] }, ...baseFields() });
    lastUuid = trUuid;

    const absorbed = foldPendingSteers();
    if (absorbed.length) {
      out({ type: 'system', subtype: 'status', status: 'requesting', user_message_uuids: absorbed.map((a) => a.uuid).filter(Boolean), uuid: uid(), session_id: sid });
    }

    const postMode = sc.postFoldMode || 'text';
    if (postMode === 'think-only' || postMode === 'no-id-prev-tool' || postMode === 'whitespace-text') {
      const m2 = `msg_${uid()}`;
      const t2 = `toolu_post_fold_${uid().slice(0, 6)}`;
      evt({ type: 'message_start', message: { id: m2, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
      evt({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
      evt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: `B19_POST_FOLD_THINK_${postMode} 并入后新增思考过程。` } });
      evt({ type: 'content_block_stop', index: 0 });
      evt({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: t2, name: 'Read', input: {} } });
      evt({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: `B19_POST_TOOL_${postMode}.txt` }) } });
      evt({ type: 'content_block_stop', index: 1 });
      if (postMode === 'whitespace-text') {
        evt({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } });
        evt({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '   \n\t  ' } });
        evt({ type: 'content_block_stop', index: 2 });
      }
      setFlag('post-fold-live');
      const wEnd = await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
      if (wEnd === 'stop') { emitInterrupted(item); roundActive = false; return; }
      await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, 'POST_FOLD_DONE');
      roundActive = false;
      return;
    }

    if (postMode === 'whole-block') {
      const m2 = `msg_${uid()}`;
      const t2 = `toolu_post_whole_${uid().slice(0, 6)}`;
      emitAssistant(m2, [
        { type: 'thinking', thinking: 'B19_WHOLE_BLOCK_THINK 整块非流式增量思考内容。', signature: 'sig_wb' },
        { type: 'tool_use', id: t2, name: 'Read', input: { file_path: 'B19_WHOLE_TOOL.txt' } },
      ], 'tool_use', uid());
      setFlag('post-fold-live');
      const wEnd = await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
      if (wEnd === 'stop') { emitInterrupted(item); roundActive = false; return; }
      await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, 'POST_FOLD_WHOLE_DONE');
      roundActive = false;
      return;
    }

    if (postMode === 'hold-after-fold') {
      const m2 = `msg_${uid()}`;
      evt({ type: 'message_start', message: { id: m2, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
      evt({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
      evt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'B16_HOLDING_AFTER_FOLD 并入已落盘但本轮仍在运行中。' } });
      setFlag('post-fold-holding');
      const wEnd = await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
      if (wEnd === 'stop') { emitInterrupted(item); roundActive = false; return; }
      evt({ type: 'content_block_stop', index: 0 });
      await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, 'B16_FOLD_ROUND_DONE');
      roundActive = false;
      return;
    }

    await streamTextTurn(item, { ...sc, chunkCount: 2, chunkIntervalMs: 40 }, 'TOOL_HOLD_FINAL_TEXT。');
    roundActive = false;
    return;
  }

  // r386: 重组多组思考/工具的流式回合，供折叠条并入与收尾验收使用。
  // 阶段：① 首条 assistant 快照（两组 + 正文，标志 fold-pre-ready）→ ② 等并入或 finish 闸门
  //   （无并入时直接收尾）→ ③ 可选：并入待吸收期间再吐一组（foldPendingBlocks）→ ④ 吸收并入并
  //   发 system/status(user_message_uuids) → ⑤ 并入后再吐一组（标志 fold-post-ready）→ ⑥ 等 finish
  //   闸门后流式正文收尾。
  if (sc.mode === 'fold-multi') {
    foldOpen = true;
    const m1 = `msg_${uid()}`;
    const r1 = `toolu_fold_pre1_${uid().slice(0, 6)}`;
    const r2 = `toolu_fold_pre2_${uid().slice(0, 6)}`;
    const THINK1 = 'FOLD_PRE_THINK_1 并入前第一段思考内容。';
    const THINK2 = 'FOLD_PRE_THINK_2 并入前第二段思考内容。';
    const PRETEXT = 'FOLD_PRE_TEXT 并入前正文。';
    const preContent = [];
    let idx = 0;
    evt({ type: 'message_start', message: { id: m1, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '', signature: '' } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: THINK1 } });
    evt({ type: 'content_block_stop', index: idx });
    preContent.push({ type: 'thinking', thinking: THINK1, signature: 'sig_pre1' });
    idx += 1;
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: r1, name: 'Read', input: {} } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: 'FOLD_PRE_READ_1.txt' }) } });
    evt({ type: 'content_block_stop', index: idx });
    preContent.push({ type: 'tool_use', id: r1, name: 'Read', input: { file_path: 'FOLD_PRE_READ_1.txt' } });
    idx += 1;
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: PRETEXT } });
    evt({ type: 'content_block_stop', index: idx });
    preContent.push({ type: 'text', text: PRETEXT });
    idx += 1;
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '', signature: '' } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: THINK2 } });
    evt({ type: 'content_block_stop', index: idx });
    preContent.push({ type: 'thinking', thinking: THINK2, signature: 'sig_pre2' });
    idx += 1;
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: r2, name: 'Read', input: {} } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: 'FOLD_PRE_READ_2.txt' }) } });
    evt({ type: 'content_block_stop', index: idx });
    preContent.push({ type: 'tool_use', id: r2, name: 'Read', input: { file_path: 'FOLD_PRE_READ_2.txt' } });
    const mu1 = uid();
    emitAssistant(m1, preContent, 'tool_use', mu1);
    transcriptAssistant(m1, preContent, 'tool_use', mu1);
    evt({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: USAGE });
    evt({ type: 'message_stop' });
    setFlag('fold-pre-ready');

    const w1 = await waitUntil(() => steerSeenAt !== null || hasGate('finish'), sc.holdMaxMs);
    if (w1 === 'stop') { emitInterrupted(item); roundActive = false; return; }
    if (steerSeenAt === null) {
      await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, sc.foldFinalText || 'FOLD_NO_STEER_FINAL_TEXT。');
      roundActive = false;
      return;
    }

    // 并入到达后、吸收之前继续输出一组（可选）：模拟命令行在工具边界吸收前的续流。
    if (sc.foldPendingBlocks) {
      const m2 = `msg_${uid()}`;
      const p0 = `toolu_fold_pending_${uid().slice(0, 6)}`;
      const PTHINK = 'FOLD_PENDING_THINK 待吸收期间的新思考。';
      const pendingContent = [
        { type: 'thinking', thinking: PTHINK, signature: 'sig_pending' },
        { type: 'tool_use', id: p0, name: 'Read', input: { file_path: 'FOLD_PENDING_READ.txt' } },
      ];
      evt({ type: 'message_start', message: { id: m2, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
      evt({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
      evt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: PTHINK } });
      evt({ type: 'content_block_stop', index: 0 });
      evt({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: p0, name: 'Read', input: {} } });
      evt({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: 'FOLD_PENDING_READ.txt' }) } });
      evt({ type: 'content_block_stop', index: 1 });
      const muP = uid();
      emitAssistant(m2, pendingContent, 'tool_use', muP);
      transcriptAssistant(m2, pendingContent, 'tool_use', muP);
      setFlag('fold-pending-ready');
      if (!sc.foldPendingAutoAbsorb) {
        const wP = await waitUntil(() => hasGate('fold-absorb'), sc.holdMaxMs);
        if (wP === 'stop') { emitInterrupted(item); roundActive = false; return; }
      }
    }

    // 预置工具的结果（正常工具边界）
    const trUuid = uid();
    const toolResultContent = [
      { type: 'tool_result', tool_use_id: r1, content: 'pre1-result', is_error: false },
      { type: 'tool_result', tool_use_id: r2, content: 'pre2-result', is_error: false },
    ];
    out({ type: 'user', session_id: sid, uuid: trUuid, parent_tool_use_id: null, message: { role: 'user', content: toolResultContent } });
    append({ parentUuid: lastUuid, type: 'user', uuid: trUuid, timestamp: stamp(), message: { role: 'user', content: toolResultContent }, ...baseFields() });
    lastUuid = trUuid;

    const absorbed = foldPendingSteers();
    if (absorbed.length) {
      out({ type: 'system', subtype: 'status', status: 'requesting', user_message_uuids: absorbed.map((a) => a.uuid).filter(Boolean), uuid: uid(), session_id: sid });
    }

    // 并入吸收之后的新一组（思考 + 工具调用）
    const m3 = `msg_${uid()}`;
    const q1 = `toolu_fold_post1_${uid().slice(0, 6)}`;
    const POSTTHINK = 'FOLD_POST_THINK 并入后新思考。';
    const postContent = [
      { type: 'thinking', thinking: POSTTHINK, signature: 'sig_post' },
      { type: 'tool_use', id: q1, name: 'Read', input: { file_path: 'FOLD_POST_READ_1.txt' } },
    ];
    evt({ type: 'message_start', message: { id: m3, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    evt({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: POSTTHINK } });
    evt({ type: 'content_block_stop', index: 0 });
    evt({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: q1, name: 'Read', input: {} } });
    evt({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: 'FOLD_POST_READ_1.txt' }) } });
    evt({ type: 'content_block_stop', index: 1 });
    const mu3 = uid();
    emitAssistant(m3, postContent, 'tool_use', mu3);
    transcriptAssistant(m3, postContent, 'tool_use', mu3);
    evt({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: USAGE });
    evt({ type: 'message_stop' });
    setFlag('fold-post-ready');

    const w2 = await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
    if (w2 === 'stop') { emitInterrupted(item); roundActive = false; return; }
    await streamTextTurn(item, { ...sc, chunkCount: sc.foldFinalChunks || 1, chunkIntervalMs: sc.foldFinalIntervalMs || 20 }, sc.foldFinalText || 'FOLD_POST_FINAL_TEXT。');
    roundActive = false;
    return;
  }

  // r386: 并入时前台有一个未返回的 Bash 命令（会被 autoMoveToBackground 触发转后台）的多组回合。
  if (sc.mode === 'fold-bash') {
    foldOpen = true;
    const m1 = `msg_${uid()}`;
    const bId = `toolu_fold_bash_${uid().slice(0, 6)}`;
    const r2 = `toolu_fold_rd2_${uid().slice(0, 6)}`;
    const bashInput = { command: 'sleep 30', description: 'FOLD_BASH_CMD' };
    const preContent = [
      { type: 'thinking', thinking: 'FOLD_BASH_THINK_1 命令前思考。', signature: 'sig_b1' },
      { type: 'tool_use', id: bId, name: 'Bash', input: bashInput },
      { type: 'text', text: 'FOLD_BASH_PRE_TEXT 命令前正文。' },
      { type: 'thinking', thinking: 'FOLD_BASH_THINK_2 读数前思考。', signature: 'sig_b2' },
      { type: 'tool_use', id: r2, name: 'Read', input: { file_path: 'FOLD_BASH_READ_2.txt' } },
    ];
    let idx = 0;
    evt({ type: 'message_start', message: { id: m1, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '', signature: '' } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: 'FOLD_BASH_THINK_1 命令前思考。' } });
    evt({ type: 'content_block_stop', index: idx });
    idx += 1;
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: bId, name: 'Bash', input: {} } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(bashInput) } });
    evt({ type: 'content_block_stop', index: idx });
    idx += 1;
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: 'FOLD_BASH_PRE_TEXT 命令前正文。' } });
    evt({ type: 'content_block_stop', index: idx });
    idx += 1;
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '', signature: '' } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: 'FOLD_BASH_THINK_2 读数前思考。' } });
    evt({ type: 'content_block_stop', index: idx });
    idx += 1;
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: r2, name: 'Read', input: {} } });
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: 'FOLD_BASH_READ_2.txt' }) } });
    evt({ type: 'content_block_stop', index: idx });
    const mu1 = uid();
    emitAssistant(m1, preContent, 'tool_use', mu1);
    transcriptAssistant(m1, preContent, 'tool_use', mu1);
    evt({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: USAGE });
    evt({ type: 'message_stop' });
    bgTaskPending = { toolId: bId, taskId: `task_fold_${uid().slice(0, 6)}`, backgrounded: false };
    setFlag('fold-pre-ready');

    const w1 = await waitUntil(() => steerSeenAt !== null || hasGate('finish'), sc.holdMaxMs);
    if (w1 === 'stop') { emitInterrupted(item); roundActive = false; return; }
    if (steerSeenAt === null) {
      await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, 'FOLD_BASH_NO_STEER_DONE。');
      roundActive = false;
      return;
    }
    await waitUntil(() => (bgTaskPending && bgTaskPending.backgrounded) || hasGate('fold-no-bg'), 4000);
    clog('fold-bg', { backgrounded: !!(bgTaskPending && bgTaskPending.backgrounded) });
    const trUuid = uid();
    const trContent = [
      { type: 'tool_result', tool_use_id: bId, content: (bgTaskPending && bgTaskPending.backgrounded) ? 'moved to background' : 'bash-done', is_error: false },
      { type: 'tool_result', tool_use_id: r2, content: 'read-result', is_error: false },
    ];
    out({ type: 'user', session_id: sid, uuid: trUuid, parent_tool_use_id: null, message: { role: 'user', content: trContent } });
    append({ parentUuid: lastUuid, type: 'user', uuid: trUuid, timestamp: stamp(), message: { role: 'user', content: trContent }, ...baseFields() });
    lastUuid = trUuid;
    const absorbed = foldPendingSteers();
    if (absorbed.length) {
      out({ type: 'system', subtype: 'status', status: 'requesting', user_message_uuids: absorbed.map((a) => a.uuid).filter(Boolean), uuid: uid(), session_id: sid });
    }
    const m3 = `msg_${uid()}`;
    const q1 = `toolu_fold_bpost_${uid().slice(0, 6)}`;
    const postContent = [
      { type: 'thinking', thinking: 'FOLD_BASH_POST_THINK 并入后新思考。', signature: 'sig_bp' },
      { type: 'tool_use', id: q1, name: 'Read', input: { file_path: 'FOLD_BASH_POST_READ.txt' } },
    ];
    evt({ type: 'message_start', message: { id: m3, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    evt({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
    evt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'FOLD_BASH_POST_THINK 并入后新思考。' } });
    evt({ type: 'content_block_stop', index: 0 });
    evt({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: q1, name: 'Read', input: {} } });
    evt({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: 'FOLD_BASH_POST_READ.txt' }) } });
    evt({ type: 'content_block_stop', index: 1 });
    const mu3 = uid();
    emitAssistant(m3, postContent, 'tool_use', mu3);
    transcriptAssistant(m3, postContent, 'tool_use', mu3);
    evt({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: USAGE });
    evt({ type: 'message_stop' });
    setFlag('fold-post-ready');
    const w2 = await waitUntil(() => hasGate('finish'), sc.holdMaxMs);
    if (w2 === 'stop') { emitInterrupted(item); roundActive = false; return; }
    await streamTextTurn(item, { ...sc, chunkCount: 1, chunkIntervalMs: 20 }, 'FOLD_BASH_FINAL_TEXT。');
    roundActive = false;
    return;
  }

  // r388: 流式长回复（大段标记文本逐块吐字，可选带一个进行中的 Task 子代理工具块供监控面板测试）。
  if (sc.mode === 'heavy-stream') {
    const total = Math.max(1, Number(sc.chunks) || 200);
    const chunkMs = Number(sc.chunkMs) || 25;
    const extraLen = Number(sc.extraLen) || 0;
    const mId = `msg_${uid()}`;
    const textUuid = uid();
    const blocksOut = [];
    let idx = 0;
    evt({ type: 'message_start', message: { id: mId, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: USAGE } });
    if (sc.withAgentTool) {
      const taskId = `toolu_r388_task_${uid().slice(0, 6)}`;
      const taskInput = { description: 'R388 后台任务', prompt: '持续处理中', subagent_type: 'general-purpose' };
      evt({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: taskId, name: 'Task', input: {} } });
      evt({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(taskInput) } });
      evt({ type: 'content_block_stop', index: idx });
      blocksOut.push({ type: 'tool_use', id: taskId, name: 'Task', input: taskInput });
      idx += 1;
      setFlag('heavy-task-ready');
    }
    evt({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } });
    let body = '';
    for (let i = 1; i <= total; i += 1) {
      if (interruptRequested || aborted()) break;
      const pad = extraLen > 0 ? `补充说明：${'这是一段较长的说明文字。'.repeat(extraLen)}` : '';
      const piece = `### 小节 ${i}\n这是第 ${i} 段流式内容，含 \`code_${i}\` 与 **重点**：${pad}正常正文。\n\n`;
      body += piece;
      evt({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: piece } });
      if (i === 1) setFlag('heavy-first-chunk');
      if (i === Math.ceil(total / 3)) setFlag('heavy-third');
      if (i === Math.ceil(total * 2 / 3)) setFlag('heavy-twothird');
      if (i < total && (await waitMs(chunkMs)) !== 'ok') break;
    }
    if (interruptRequested) {
      if (body) {
        emitAssistant(mId, [...blocksOut, { type: 'text', text: body }], null, textUuid);
        transcriptAssistant(mId, [...blocksOut, { type: 'text', text: body }], null, textUuid);
      }
      emitInterrupted(item);
      roundActive = false;
      return;
    }
    const tail = sc.tailMark ? `\n\nR388_HEAVY_STREAM_DONE_MARK ${sc.tailMark}` : '\n\nR388_HEAVY_STREAM_DONE_MARK';
    body += tail;
    evt({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: tail } });
    evt({ type: 'content_block_stop', index: idx });
    const fullBlocks = [...blocksOut, { type: 'text', text: body }];
    emitAssistant(mId, fullBlocks, 'end_turn', textUuid);
    transcriptAssistant(mId, fullBlocks, 'end_turn', textUuid);
    append({ type: 'last-prompt', lastPrompt: String(item.text || '').slice(0, 60), sessionId: sid });
    evt({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: USAGE });
    evt({ type: 'message_stop' });
    foldedThisRound.splice(0).forEach((u) => lifecycle(u, 'completed'));
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: uid(), result: body, duration_ms: 80, num_turns: 1, total_cost_usd: 0, usage: USAGE });
    lifecycle(item.uuid, 'completed');
    roundActive = false;
    return;
  }

  // slow 或 fast 默认路径
  const turnSc = sc.mode === 'slow' ? { ...sc, chunkCount: sc.chunkCount || 60, chunkIntervalMs: sc.chunkIntervalMs || 250 } : sc;
  await streamTextTurn(item, turnSc);
  roundActive = false;
}

async function pump() {
  if (running) return;
  running = true;
  while (mainQueue.length || pendingSteers.length || laterQueue.length) {
    if (mainQueue.length) {
      await runRound(mainQueue.shift());
    } else if (pendingSteers.length) {
      await runRound(pendingSteers.shift());
    } else if (laterQueue.length) {
      await runRound(laterQueue.shift());
    }
  }
  running = false;
}

const reply = (requestId, response) => out({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });

function cancelFromQueues(targetUuid, op = 'dequeue') {
  for (const q of [pendingSteers, laterQueue, mainQueue]) {
    const idx = q.findIndex((x) => x.uuid === targetUuid);
    if (idx >= 0) {
      const [item] = q.splice(idx, 1);
      append({ type: 'queue-operation', operation: op, timestamp: stamp(), sessionId: sid });
      lifecycle(item.uuid, 'cancelled');
      return true;
    }
  }
  return false;
}

function onControl(msg) {
  const req = msg.request || {};
  const sc = readScenario();
  clog('control', { subtype: req.subtype, message_uuid: req.message_uuid, cancel_queued: req.cancel_queued });
  if (req.subtype === 'cancel_async_message') {
    const found = [...pendingSteers, ...laterQueue, ...mainQueue].find((x) => x.uuid === req.message_uuid);
    if (found && sc.cancelPendingMs > 0) {
      reply(msg.request_id, { cancelled: false });
      setTimeout(() => cancelFromQueues(req.message_uuid, 'dequeue'), sc.cancelPendingMs);
      return;
    }
    const ok = cancelFromQueues(req.message_uuid, 'dequeue');
    reply(msg.request_id, { cancelled: ok });
    return;
  }
  if (req.subtype === 'interrupt') {
    if (req.cancel_queued === true) {
      const cancelled = [];
      for (const q of [pendingSteers, laterQueue, mainQueue]) {
        for (const item of q.splice(0)) {
          append({ type: 'queue-operation', operation: 'remove', timestamp: stamp(), sessionId: sid, reason: 'cleared_on_cancel', commandUuid: item.uuid, content: item.text });
          lifecycle(item.uuid, 'cancelled');
          if (item.uuid) cancelled.push(item.uuid);
        }
      }
      reply(msg.request_id, { still_queued: [], cancelled });
    } else {
      const still = [...pendingSteers, ...laterQueue, ...mainQueue].map((x) => x.uuid).filter(Boolean);
      reply(msg.request_id, { still_queued: still });
    }
    interruptRequested = true;
    return;
  }
  if (req.subtype === 'background_tasks') {
    if (bgTaskPending && !bgTaskPending.backgrounded) {
      bgTaskPending.backgrounded = true;
      out({
        type: 'system',
        subtype: 'task_started',
        task_id: bgTaskPending.taskId,
        tool_use_id: bgTaskPending.toolId,
        description: 'BG_LONG_CMD',
        task_type: 'local_bash',
        is_backgrounded: true,
        uuid: uid(),
        session_id: sid,
      });
      reply(msg.request_id, { backgrounded: [bgTaskPending.taskId] });
      return;
    }
    reply(msg.request_id, { backgrounded: [] });
    return;
  }
  reply(msg.request_id, {});
}

const printArg = argv.includes('-p') ? argv[argv.indexOf('-p') + 1] : undefined;
if (printArg && !argv.includes('--input-format')) {
  await runRound({ text: printArg, rawContent: printArg, uuid: null, priority: null, hasImage: false, ts: stamp() });
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim() || globalThis.__dead) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_response') return;
  if (msg.type === 'control_request') { onControl(msg); return; }
  if (msg.type !== 'user') return;
  const rawContent = msg.message && msg.message.content;
  const text = textOfContent(rawContent);
  const hasImage = Array.isArray(rawContent) && rawContent.some((b) => b && (b.type === 'image' || b.type === 'document'));
  const uuid = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
  const priority = msg.priority || null;
  const dup = Boolean(uuid && seen.has(uuid));
  clog('stdin', { uuid, text, priority, hasImage, ignored: dup });
  if (TITLE_GEN) {
    mainQueue.push({ text, rawContent, uuid, priority, hasImage, ts: stamp() });
    void pump();
    return;
  }
  if (dup) return;
  received += 1;
  if (uuid) { seen.add(uuid); lifecycle(uuid, 'queued'); }
  append({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(), sessionId: sid, content: text });
  const item = { text, rawContent, uuid, priority, hasImage, ts: stamp() };
  if (roundActive) {
    if (priority === 'later') {
      laterQueue.push(item);
    } else {
      pendingSteers.push(item);
      if (steerSeenAt === null) steerSeenAt = Date.now();
    }
  } else {
    mainQueue.push(item);
  }
  void pump();
});

await new Promise((resolve) => rl.on('close', resolve));
while (running || mainQueue.length || pendingSteers.length || laterQueue.length) await sleep(25);
if (!TITLE_GEN) {
  const sc = readScenario();
  if (received === 0) {
    append({ type: 'mode', mode: 'normal', sessionId: sid });
    append({ type: 'cost-state', sessionId: sid, costUSD: 0 });
  }
  if (sc.writeUuidLineOnExit) {
    append({ parentUuid: received === 0 ? originalLastUuid : lastUuid, type: 'system', subtype: 'informational', content: '退出时写入的带编号记录', uuid: uid(), timestamp: stamp(), isMeta: false, ...baseFields() });
  }
}
process.exit(0);
