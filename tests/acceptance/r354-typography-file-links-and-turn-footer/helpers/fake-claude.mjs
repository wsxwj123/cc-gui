#!/usr/bin/env node
// r354-typography-file-links-and-turn-footer 离线假 claude CLI 桩（仅遵循外部 stream-json 公开协议）
// 不导入任何项目源码；支持普通对话、工具调用与逐块 stream_event text_delta 流式输出控制
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const CTL = process.env.R354_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const CFG_FILE = CTL ? path.join(CTL, 'config.json') : '';
const PID_FILE = process.env.R354_PIDFILE || (CTL ? path.join(CTL, 'cli-pids.log') : '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function readJson(filePath, fallback = null) {
  if (!filePath) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

function appendLog(obj) {
  if (!LOG_FILE) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify({ t: Date.now(), pid: process.pid, ...obj })}\n`);
  } catch { /* 忽略 */ }
}

function recordPid(label, pid) {
  if (!PID_FILE || !pid) return;
  try { fs.appendFileSync(PID_FILE, `${label} ${pid}\n`); } catch { /* 忽略 */ }
}

function argOf(flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1] !== undefined) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

recordPid('fake-claude', process.pid);

if (argv[0] === 'workspace-trust') {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch { /* 忽略 */ }
  const cj = readJson(path.join(HOME, '.claude.json'), {});
  const projects = (cj && typeof cj.projects === 'object' && cj.projects) || {};
  let trusted = false;
  for (let d = cwd; ; d = path.dirname(d)) {
    if (projects[d] && projects[d].hasTrustDialogAccepted === true) { trusted = true; break; }
    const up = path.dirname(d);
    if (up === d) break;
  }
  out({ trusted, directory: cwd, sandbox_limits_files: false, may_renew_sign_in: true, logout_may_start: true });
  process.exit(0);
}

if (argv.includes('--version') || argv.includes('-v')) {
  const c = readJson(CFG_FILE, {}) || {};
  console.log(c.version || '2.1.358 (Claude Code)');
  process.exit(0);
}

if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}

if (['plugin', 'mcp', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argOf('--input-format')) {
  appendLog({ kind: 'subcmd', argv });
  if (argv[0] === 'doctor') process.stdout.write('Claude Code doctor OK\n');
  process.exit(0);
}

const hasPrintFlag = argv.includes('-p') || argv.includes('--print') || argv.some((a) => a.startsWith('-p=') || a.startsWith('--print='));
const interactive = Boolean(argOf('--input-format')) || !hasPrintFlag;
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
let curMode = argOf('--permission-mode') || 'default';
let curModel = argOf('--model') || 'claude-sonnet-4-6';
let curEffort = argOf('--effort') || 'medium';

if (!interactive) {
  if (!process.stdin.isTTY) {
    for await (const _chunk of process.stdin) { /* 消费 stdin */ }
  }
  const replyText = 'R354_ONESHOT_OK';
  const outFmt = argOf('--output-format') || '';
  if (outFmt === 'stream-json') {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({
      type: 'assistant',
      session_id: sid,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: `msg_r354_p_${crypto.randomBytes(4).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        model: curModel,
        content: [{ type: 'text', text: replyText }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 24, output_tokens: 16 },
      },
    });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: replyText, duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 24, output_tokens: 16 } });
  } else if (outFmt === 'json') {
    out({ type: 'result', subtype: 'success', is_error: false, result: replyText });
  } else {
    process.stdout.write(`${replyText}\n`);
  }
  process.exit(0);
}

const usage = { input_tokens: 1280, output_tokens: 340, cache_read_input_tokens: 4200, cache_creation_input_tokens: 0 };

function projectHashOf(cwdPath) {
  let real = cwdPath;
  try { real = fs.realpathSync(cwdPath); } catch { /* 忽略 */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
}

function transcriptFile() {
  const hash = projectHashOf(process.cwd());
  const dir = path.join(CONFIG_DIR, 'projects', hash);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${sid}.jsonl`);
}

function readLastUuid(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj.uuid === 'string') return obj.uuid;
    }
  } catch { /* 忽略 */ }
  return null;
}

function appendTranscript(entry) {
  try {
    fs.appendFileSync(transcriptFile(), `${JSON.stringify(entry)}\n`);
  } catch { /* 忽略 */ }
}

function baseFields() {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch { /* 忽略 */ }
  return {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'sdk-ts',
    cwd,
    sessionId: sid,
    version: '2.1.358',
    gitBranch: '',
    timestamp: new Date().toISOString(),
  };
}

function emitAssistantBlocks(content, { stopReason = 'end_turn', parentUuid = null, skipTranscript = false } = {}) {
  const msgUuid = crypto.randomUUID();
  const message = {
    id: `msg_r354_${crypto.randomBytes(4).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: msgUuid, parent_tool_use_id: null, message });
  if (!skipTranscript) {
    appendTranscript({ ...baseFields(), type: 'assistant', uuid: msgUuid, parentUuid: parentUuid || readLastUuid(transcriptFile()), effort: curEffort, message });
  }
  return msgUuid;
}

const pendingHostReqs = new Map();
let reqSeq = 0;
let interrupted = false;
let turnCounter = 0;

function sendHostControl(request, timeoutMs = 45_000) {
  reqSeq += 1;
  const reqId = `r354_cli_${reqSeq}_${crypto.randomBytes(3).toString('hex')}`;
  out({ type: 'control_request', request_id: reqId, request });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHostReqs.delete(reqId);
      resolve({ subtype: 'timeout' });
    }, timeoutMs);
    pendingHostReqs.set(reqId, (resp) => {
      clearTimeout(timer);
      resolve(resp);
    });
  });
}

function handleControlResponse(msg) {
  const resp = msg && typeof msg.response === 'object' ? msg.response : null;
  const reqId = resp?.request_id || msg?.request_id;
  if (!reqId) return;
  const fn = pendingHostReqs.get(reqId);
  if (!fn) return;
  pendingHostReqs.delete(reqId);
  fn(resp || {});
}

async function askCanUseTool(toolName, toolInput, toolUseId) {
  const resp = await sendHostControl({
    subtype: 'can_use_tool',
    tool_name: toolName,
    input: toolInput,
    tool_use_id: toolUseId,
  });
  const body = resp?.response || resp || {};
  if (body.behavior === 'allow' || body.decision === 'allow') {
    return { behavior: 'allow', updatedInput: body.updatedInput || toolInput };
  }
  return { behavior: 'deny', message: body.message || 'User denied tool' };
}

function loadTurnScript(text) {
  if (!CTL) return null;
  const tagMatch = /R354_SCRIPT:([A-Za-z0-9_.-]+)/.exec(String(text || ''));
  if (tagMatch) {
    const s = readJson(path.join(CTL, 'scripts', `${tagMatch[1]}.json`), null);
    if (s) return s;
  }
  return null;
}

const queue = [];
let running = false;

function emitLifecycle(uuid, state) {
  if (!uuid) return;
  out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: crypto.randomUUID(), session_id: sid });
}

async function waitCtlFile(relName, maxWait = 45_000) {
  if (!CTL || !relName) return;
  const target = path.join(CTL, relName);
  const t0 = Date.now();
  while (!interrupted && !fs.existsSync(target) && Date.now() - t0 < maxWait) {
    await sleep(30);
  }
}

function touchCtlFile(relName) {
  if (!CTL || !relName) return;
  try {
    const p = path.join(CTL, relName);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ pid: process.pid, sid, turn: turnCounter }));
  } catch { /* 忽略 */ }
}

async function runStreamText(chunks, parentUuid, { skipTranscript = false } = {}) {
  const msgId = `msg_r354_s_${crypto.randomBytes(4).toString('hex')}`;
  const se = (event) => out({ type: 'stream_event', event, session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID() });
  se({
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: curModel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 120, output_tokens: 1 },
    },
  });
  se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });

  let fullText = '';
  for (const ch of chunks) {
    if (interrupted) break;
    if (typeof ch === 'string') {
      fullText += ch;
      se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ch } });
      continue;
    }
    if (typeof ch.text === 'string' && ch.text.length > 0) {
      fullText += ch.text;
      se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ch.text } });
    }
    if (ch.touchFile) touchCtlFile(ch.touchFile);
    if (ch.waitFile) await waitCtlFile(ch.waitFile, Number(ch.timeoutMs) || 35_000);
    if (ch.sleepMs) {
      const end = Date.now() + Number(ch.sleepMs);
      while (!interrupted && Date.now() < end) await sleep(25);
    }
  }

  se({ type: 'content_block_stop', index: 0 });
  se({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 80 } });
  se({ type: 'message_stop' });

  const msgUuid = crypto.randomUUID();
  const message = {
    id: msgId,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content: [{ type: 'text', text: fullText }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: msgUuid, parent_tool_use_id: null, message });
  if (!skipTranscript) {
    appendTranscript({ ...baseFields(), type: 'assistant', uuid: msgUuid, parentUuid: parentUuid || readLastUuid(transcriptFile()), effort: curEffort, message });
  }
  return { msgUuid, fullText };
}

async function runTurn(userText, incomingUuid) {
  interrupted = false;
  turnCounter += 1;
  emitLifecycle(incomingUuid, 'started');

  const scriptObj = loadTurnScript(userText);
  const steps = Array.isArray(scriptObj)
    ? scriptObj
    : (scriptObj && Array.isArray(scriptObj.steps) ? scriptObj.steps : null);
  const skipTranscript = Boolean(scriptObj && !Array.isArray(scriptObj) && scriptObj.skipTranscript);

  const prevUuid = readLastUuid(transcriptFile());
  const userUuid = incomingUuid || crypto.randomUUID();
  if (!skipTranscript) {
    appendTranscript({
      ...baseFields(),
      type: 'user',
      uuid: userUuid,
      parentUuid: prevUuid,
      message: { role: 'user', content: userText },
    });
  }

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd: process.cwd(),
    model: curModel,
    tools: ['Bash', 'Read', 'Write', 'Edit', 'Agent', 'SendUserFile'],
    mcp_servers: [],
    permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'],
    uuid: crypto.randomUUID(),
  });

  appendLog({ kind: 'turn_start', sid, turn: turnCounter, model: curModel, mode: curMode, text: String(userText).slice(0, 300) });

  let lastText = '';
  let lastUuid = userUuid;

  if (steps) {
    for (const s of steps) {
      if (interrupted) break;
      if (s.touchFile) {
        touchCtlFile(s.touchFile);
      } else if (s.waitFile) {
        await waitCtlFile(s.waitFile, Number(s.timeoutMs) || 45_000);
      } else if (s.sleep) {
        const end = Date.now() + Number(s.sleep);
        while (!interrupted && Date.now() < end) await sleep(30);
      } else if (Array.isArray(s.streamText)) {
        const r = await runStreamText(s.streamText, lastUuid, { skipTranscript });
        lastUuid = r.msgUuid;
        lastText = r.fullText;
      } else if (typeof s.thinking === 'string') {
        lastUuid = emitAssistantBlocks([{ type: 'thinking', thinking: s.thinking }], { stopReason: 'tool_use', parentUuid: lastUuid, skipTranscript });
      } else if (s.systemEvent) {
        out({ type: 'system', session_id: sid, uuid: crypto.randomUUID(), ...s.systemEvent });
      } else if (s.toolCall) {
        const tc = s.toolCall;
        const toolId = tc.id || `toolu_r354_${crypto.randomBytes(4).toString('hex')}`;
        const toolName = tc.name || 'Bash';
        const toolInput = tc.input || {};
        lastUuid = emitAssistantBlocks(
          [{ type: 'tool_use', id: toolId, name: toolName, input: toolInput }],
          { stopReason: 'tool_use', parentUuid: lastUuid, skipTranscript },
        );
        const decision = tc.requireApproval === false
          ? { behavior: 'allow', updatedInput: toolInput }
          : await askCanUseTool(toolName, toolInput, toolId);
        if (decision.behavior === 'allow' && tc.writeDiskPath) {
          fs.mkdirSync(path.dirname(tc.writeDiskPath), { recursive: true });
          if (typeof tc.writeDiskBase64 === 'string') {
            fs.writeFileSync(tc.writeDiskPath, Buffer.from(tc.writeDiskBase64, 'base64'));
          } else if (typeof tc.writeDiskContent === 'string') {
            fs.writeFileSync(tc.writeDiskPath, tc.writeDiskContent, 'utf8');
          }
        }
        const trUuid = crypto.randomUUID();
        const trContent = decision.behavior === 'allow'
          ? (tc.result ?? `TOOL_OK:${toolName}`)
          : `TOOL_DENIED:${decision.message}`;
        out({
          type: 'user',
          session_id: sid,
          uuid: trUuid,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, is_error: decision.behavior !== 'allow', content: trContent }] },
        });
        if (!skipTranscript) {
          appendTranscript({
            ...baseFields(),
            type: 'user',
            uuid: trUuid,
            parentUuid: lastUuid,
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, is_error: decision.behavior !== 'allow', content: trContent }] },
          });
        }
        lastUuid = trUuid;
      } else if (typeof s.say === 'string') {
        lastText = s.say.replace(/\{\{SID\}\}/g, sid);
        lastUuid = emitAssistantBlocks([{ type: 'text', text: lastText }], { parentUuid: lastUuid, skipTranscript });
      }
    }
  } else {
    lastText = `R354_REPLY sid=${sid} msg=${String(userText).slice(0, 100)}`;
    lastUuid = emitAssistantBlocks([{ type: 'text', text: lastText }], { parentUuid: lastUuid, skipTranscript });
  }

  out({
    type: 'result',
    subtype: interrupted ? 'interrupted' : 'success',
    is_error: false,
    session_id: sid,
    uuid: crypto.randomUUID(),
    result: lastText,
    duration_ms: 220,
    num_turns: 1,
    total_cost_usd: 0.0123,
    usage,
  });
  emitLifecycle(incomingUuid, interrupted ? 'cancelled' : 'completed');
  appendLog({ kind: 'turn_done', sid, turn: turnCounter, interrupted });
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length > 0) {
      const item = queue.shift();
      await runTurn(item.text, item.uuid);
    }
  } finally {
    running = false;
  }
}

function handleControlRequest(msg) {
  const req = msg.request || {};
  const c = readJson(CFG_FILE, {}) || {};
  if (req.subtype === 'initialize') {
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          commands: [],
          output_style: 'default',
          available_output_styles: ['default'],
          claude_code_version: String(c.version || '2.1.358').split(' ')[0],
          current_permission_mode: curMode,
          session_state: 'idle',
          capabilities: ['ui_surface_v1', 'interrupt_cancel_queued_v1'],
          work_in_flight: { background_tasks: 0, session_crons: 0, session_cron_list: [], busy: false },
          settings_applied: true,
          mcp_servers_applied: true,
        },
      },
    });
    return;
  }
  if (req.subtype === 'set_permission_mode') {
    if (typeof req.mode === 'string' && req.mode) curMode = req.mode;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: curMode, permission_mode: curMode } } });
    return;
  }
  if (req.subtype === 'set_model') {
    if (typeof req.model === 'string' && req.model) curModel = req.model;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { model: curModel } } });
    return;
  }
  if (req.subtype === 'apply_flag_settings') {
    if (req.settings && typeof req.settings.effortLevel === 'string') curEffort = req.settings.effortLevel;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (req.subtype === 'rewind_files') {
    appendLog({ kind: 'control_rewind_files', sid, userMessageId: req.user_message_id || null, dryRun: Boolean(req.dry_run) });
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 },
      },
    });
    return;
  }
  if (req.subtype === 'cancel_async_message') {
    const idx = queue.findIndex((item) => item.uuid && item.uuid === req.message_uuid);
    let cancelled = false;
    if (idx >= 0) {
      const [removed] = queue.splice(idx, 1);
      emitLifecycle(removed.uuid, 'cancelled');
      cancelled = true;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { cancelled } } });
    return;
  }
  if (req.subtype === 'interrupt') {
    interrupted = true;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') return handleControlRequest(msg);
  if (msg.type === 'control_response') return handleControlResponse(msg);
  if (msg.type === 'user') {
    const content = msg.message && msg.message.content;
    const text = typeof content === 'string'
      ? content
      : (Array.isArray(content) ? content.map((b) => (b && b.text) || '').join('') : '');
    const msgUuid = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
    emitLifecycle(msgUuid, 'queued');
    queue.push({ text, uuid: msgUuid });
    void pump();
  }
});
rl.on('close', () => process.exit(0));
