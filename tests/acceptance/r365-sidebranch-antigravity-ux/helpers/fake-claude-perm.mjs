#!/usr/bin/env node
// r365-sidebranch-antigravity-ux 扩展假 claude CLI 桩（遵循标准 stream-json 公开协议）
// 在支持基础握手/门控脚本（touchFile / waitFile / sleep / say）之外，原生支持 canUseTool 控制请求以真实触发待决授权卡
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const CTL = process.env.R345_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const PID_FILE = process.env.R345_PIDFILE || (CTL ? path.join(CTL, 'cli-pids.log') : '');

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

function argOf(flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1] !== undefined) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

if (PID_FILE) {
  try { fs.appendFileSync(PID_FILE, `fake-claude-perm ${process.pid}\n`); } catch { /* 忽略 */ }
}

// 1. workspace-trust
if (argv[0] === 'workspace-trust') {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch { /* 忽略 */ }
  out({ trusted: true, directory: cwd, sandbox_limits_files: false, may_renew_sign_in: true, logout_may_start: true });
  process.exit(0);
}

// 2. --version / -v
if (argv.includes('--version') || argv.includes('-v')) {
  console.log('2.1.358 (Claude Code)');
  process.exit(0);
}

// 3. --help / -h
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}

// 4. 非交互子命令
if (['plugin', 'mcp', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  process.exit(0);
}

const interactive = argv.includes('--input-format');
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
let curMode = argOf('--permission-mode') || 'default';
let curModel = argOf('--model') || 'claude-sonnet-4-6';
let curEffort = argOf('--effort') || 'medium';

// 5. 非交互 -p 模式
if (!interactive) {
  if (!process.stdin.isTTY) {
    for await (const _chunk of process.stdin) { /* 消费 stdin */ }
  }
  const replyText = '支线标题';
  const outFmt = argOf('--output-format') || '';
  if (outFmt === 'stream-json') {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: replyText, duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 5 } });
  } else if (outFmt === 'json') {
    out({ type: 'result', subtype: 'success', is_error: false, result: replyText });
  } else {
    process.stdout.write(`${replyText}\n`);
  }
  process.exit(0);
}

// 6. 交互 stream-json 会话模式
appendLog({ kind: 'session_start', sid, cwd: process.cwd(), argv, model: curModel, permissionMode: curMode });

const usage = { input_tokens: 30, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

function projectHashOf(cwdPath) {
  let real = cwdPath;
  try { real = fs.realpathSync(cwdPath); } catch { /* 忽略 */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
}

function transcriptFile() {
  const dir = path.join(CONFIG_DIR, 'projects', projectHashOf(process.cwd()));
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
  try { fs.appendFileSync(transcriptFile(), `${JSON.stringify(entry)}\n`); } catch { /* 忽略 */ }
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

function emitAssistantText(text, parentUuid = null) {
  const msgUuid = crypto.randomUUID();
  const message = {
    id: `msg_r365_${crypto.randomBytes(4).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: msgUuid, parent_tool_use_id: null, message });
  appendTranscript({ ...baseFields(), type: 'assistant', uuid: msgUuid, parentUuid: parentUuid || readLastUuid(transcriptFile()), effort: curEffort, message });
  return msgUuid;
}

const pendingControlReqs = new Map();
function askHost(request, timeoutMs = 30_000) {
  const requestId = `r365_perm_${crypto.randomBytes(5).toString('hex')}`;
  out({ type: 'control_request', request_id: requestId, request });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingControlReqs.delete(requestId);
      resolve(null);
    }, timeoutMs);
    pendingControlReqs.set(requestId, (resp) => {
      clearTimeout(timer);
      appendLog({ kind: 'perm_response', sid, request, response: resp });
      resolve(resp);
    });
  });
}

let interrupted = false;
let turnCounter = 0;
const queue = [];
let running = false;

function loadTurnScript(text) {
  if (!CTL) return null;
  const tagMatch = /R345_SCRIPT:([A-Za-z0-9_.-]+)/.exec(String(text || ''));
  if (!tagMatch) return null;
  return readJson(path.join(CTL, 'scripts', `${tagMatch[1]}.json`), null);
}

async function runTurn(userText, incomingUuid) {
  interrupted = false;
  turnCounter += 1;
  const tFile = transcriptFile();
  const userUuid = incomingUuid || crypto.randomUUID();
  appendTranscript({
    ...baseFields(),
    type: 'user',
    uuid: userUuid,
    parentUuid: readLastUuid(tFile),
    message: { role: 'user', content: userText },
  });

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd: process.cwd(),
    model: curModel,
    tools: ['Bash', 'Read', 'Write', 'Edit'],
    mcp_servers: [],
    permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'],
    uuid: crypto.randomUUID(),
  });
  appendLog({ kind: 'turn_start', sid, turn: turnCounter, model: curModel, permissionMode: curMode, text: String(userText).slice(0, 400) });

  const scriptObj = loadTurnScript(userText);
  const steps = Array.isArray(scriptObj) ? scriptObj : (Array.isArray(scriptObj?.steps) ? scriptObj.steps : null);
  let lastText = '';
  let lastUuid = userUuid;

  if (steps) {
    for (const s of steps) {
      if (interrupted) break;
      if (s.touchFile && CTL) {
        try { fs.writeFileSync(path.join(CTL, s.touchFile), String(Date.now())); } catch { /* 忽略 */ }
      } else if (s.waitFile && CTL) {
        const target = path.join(CTL, s.waitFile);
        const t0 = Date.now();
        const maxWait = Number(s.timeoutMs) || 35_000;
        while (!interrupted && !fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(40);
      } else if (s.sleep) {
        const end = Date.now() + (Number(s.sleep) || 0);
        while (!interrupted && Date.now() < end) await sleep(40);
      } else if (s.canUseTool) {
        appendLog({ kind: 'can_use_tool_emit', sid, tool: s.canUseTool.tool_name });
        await askHost({
          subtype: 'can_use_tool',
          tool_name: s.canUseTool.tool_name || 'Bash',
          tool_use_id: s.canUseTool.tool_use_id || `toolu_${crypto.randomBytes(4).toString('hex')}`,
          input: s.canUseTool.input || { command: 'echo r365-perm' },
        }, Number(s.timeoutMs) || 30_000);
      } else if (typeof s.say === 'string') {
        lastText = s.say;
        lastUuid = emitAssistantText(s.say, lastUuid);
      }
    }
  } else {
    lastText = `R345_REPLY sid=${sid} model=${curModel} mode=${curMode} msg=${String(userText).slice(0, 100)}`;
    lastUuid = emitAssistantText(lastText, lastUuid);
  }

  out({
    type: 'result',
    subtype: interrupted ? 'interrupted' : 'success',
    is_error: false,
    session_id: sid,
    uuid: crypto.randomUUID(),
    result: lastText,
    duration_ms: 12,
    num_turns: 1,
    total_cost_usd: 0,
    usage,
  });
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

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    const req = msg.request || {};
    appendLog({ kind: 'control_req', sid, subtype: req.subtype || null });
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
            claude_code_version: '2.1.358',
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
    if (req.subtype === 'interrupt') {
      interrupted = true;
      for (const [id, fn] of pendingControlReqs.entries()) {
        pendingControlReqs.delete(id);
        fn({ interrupted: true });
      }
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      return;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type === 'control_response') {
    const resp = msg.response || {};
    const reqId = resp.request_id || msg.request_id;
    const fn = reqId ? pendingControlReqs.get(reqId) : null;
    if (fn) {
      pendingControlReqs.delete(reqId);
      fn(resp);
    }
    return;
  }
  if (msg.type === 'user') {
    const content = msg.message?.content;
    const text = typeof content === 'string'
      ? content
      : (Array.isArray(content) ? content.map((b) => b?.text || '').join('') : '');
    queue.push({ text, uuid: msg.uuid || null });
    void pump();
  }
});
rl.on('close', () => {
  for (const [id, fn] of pendingControlReqs.entries()) {
    pendingControlReqs.delete(id);
    fn(null);
  }
  process.exit(0);
});
