#!/usr/bin/env node
// r372-input-ai-predict 离线假 claude CLI 桩（仅遵循外部 stream-json 公开协议）
// 零项目源码导入；支持：
//   - 常规多轮文本回复与回合即时收尾
//   - 可选 gate 阻塞（用于测试在途停止、续发新消息取消旁路）
//   - 可选原生 prompt_suggestion（用于验证关闭增强或官方订阅回退原生、第三方熔断绝不回退原生）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const CTL = process.env.R372_CTL_DIR || process.env.CGUI_FAKE_CLAUDE_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const SCRIPTS_DIR = CTL ? path.join(CTL, 'scripts') : '';
const PID_FILE = process.env.R372_PIDFILE || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (obj) => {
  try { process.stdout.write(`${JSON.stringify(obj)}\n`); } catch { /* 管道关闭 */ }
};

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
  console.log(process.env.R372_FAKE_CLI_VERSION || '2.1.358 (Claude Code)');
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

appendLog({ kind: 'spawn', sid, argv, promptSuggestionsArg: argOf('--prompt-suggestions') ?? null });

if (!interactive) {
  if (!process.stdin.isTTY) {
    for await (const _chunk of process.stdin) { /* 消费 stdin */ }
  }
  const replyText = 'R372_ONESHOT_OK';
  const outFmt = argOf('--output-format') || '';
  if (outFmt === 'stream-json') {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({
      type: 'assistant',
      session_id: sid,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: `msg_r372_p_${crypto.randomBytes(4).toString('hex')}`,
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

const usage = { input_tokens: 820, output_tokens: 160, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 };

function projectHashOf(cwdPath) {
  let real = cwdPath;
  try { real = fs.realpathSync(cwdPath); } catch { /* 忽略 */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
}

function projectDir() {
  const hash = projectHashOf(process.cwd());
  const dir = path.join(CONFIG_DIR, 'projects', hash);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function transcriptFile() {
  return path.join(projectDir(), `${sid}.jsonl`);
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

function extractUserText(msg) {
  const content = msg?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text')
      .map((b) => String(b.text || ''))
      .join('\n');
  }
  return '';
}

function loadTurnScript(text) {
  const m = /R372_SCRIPT:([A-Za-z0-9._-]+)/.exec(String(text || ''));
  if (!m || !SCRIPTS_DIR) return null;
  return readJson(path.join(SCRIPTS_DIR, `${m[1]}.json`), null);
}

function emitAssistantText(text, parentUuid) {
  const msgUuid = crypto.randomUUID();
  const message = {
    id: `msg_r372_${crypto.randomBytes(4).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: msgUuid, parent_tool_use_id: null, message });
  appendTranscript({ ...baseFields(), type: 'assistant', uuid: msgUuid, parentUuid: parentUuid || readLastUuid(transcriptFile()), message });
  return msgUuid;
}

function emitLifecycle(incomingUuid, status) {
  if (!incomingUuid) return;
  out({ type: 'system', subtype: 'message_lifecycle', message_uuid: incomingUuid, status, session_id: sid, uuid: crypto.randomUUID() });
}

let interrupted = false;
let running = false;
let turnCounter = 0;
const queue = [];

async function waitGate(gateName) {
  if (!CTL || !gateName) return;
  const entered = path.join(CTL, `entered-${gateName}`);
  const release = path.join(CTL, `release-${gateName}`);
  fs.mkdirSync(CTL, { recursive: true });
  fs.writeFileSync(entered, String(Date.now()));
  const deadline = Date.now() + 25_000;
  while (!interrupted && !fs.existsSync(release) && Date.now() < deadline) {
    await sleep(40);
  }
}

async function handleUserTurn(msg) {
  turnCounter += 1;
  interrupted = false;
  const userText = extractUserText(msg);
  const incomingUuid = msg?.uuid || msg?.message?.uuid || null;
  const scriptObj = loadTurnScript(userText) || {};

  const prevUuid = readLastUuid(transcriptFile());
  const userUuid = incomingUuid || crypto.randomUUID();
  appendTranscript({
    ...baseFields(),
    type: 'user',
    uuid: userUuid,
    parentUuid: prevUuid,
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

  appendLog({ kind: 'turn_start', sid, turn: turnCounter, model: curModel, mode: curMode, text: userText.slice(0, 300) });

  if (scriptObj.gate) await waitGate(String(scriptObj.gate));
  if (Number(scriptObj.delayMs) > 0 && !interrupted) await sleep(Number(scriptObj.delayMs));

  const replyText = typeof scriptObj.reply === 'string'
    ? scriptObj.reply
    : `R372_REPLY turn=${turnCounter} sid=${sid} msg=${userText.slice(0, 80)}`;
  if (!interrupted) emitAssistantText(replyText, userUuid);

  out({
    type: 'result',
    subtype: interrupted ? 'interrupted' : 'success',
    is_error: false,
    session_id: sid,
    uuid: crypto.randomUUID(),
    result: replyText,
    duration_ms: 80,
    num_turns: 1,
    total_cost_usd: 0.002,
    usage,
  });

  if (typeof scriptObj.promptSuggestion === 'string' && !interrupted) {
    await sleep(Number(scriptObj.promptSuggestionDelayMs) || 80);
    out({
      type: 'prompt_suggestion',
      suggestion: scriptObj.promptSuggestion,
      uuid: crypto.randomUUID(),
      session_id: sid,
    });
    appendLog({ kind: 'native_prompt_suggestion', sid, turn: turnCounter, suggestion: scriptObj.promptSuggestion });
  }

  emitLifecycle(incomingUuid, interrupted ? 'cancelled' : 'completed');
  appendLog({ kind: 'turn_done', sid, turn: turnCounter, interrupted });
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length > 0) {
      const msg = queue.shift();
      await handleUserTurn(msg);
    }
  } finally {
    running = false;
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg = null;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'control_request') {
    const reqId = msg.request_id;
    const sub = msg.request?.subtype;
    appendLog({ kind: 'control_request', sid, subtype: sub, request: msg.request });
    if (sub === 'initialize') {
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: { commands: [], output_style: 'default', available_output_styles: ['default'] },
        },
      });
    } else if (sub === 'interrupt') {
      interrupted = true;
      queue.length = 0;
      out({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response: {} } });
    } else if (sub === 'set_permission_mode') {
      curMode = msg.request?.mode || curMode;
      out({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response: { mode: curMode } } });
    } else if (sub === 'set_model') {
      curModel = msg.request?.model || curModel;
      out({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response: { model: curModel } } });
    } else {
      out({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response: {} } });
    }
    return;
  }

  if (msg.type === 'user') {
    queue.push(msg);
    pump().catch(() => {});
  }
});

process.on('SIGTERM', () => {
  interrupted = true;
  process.exit(0);
});
process.on('SIGINT', () => {
  interrupted = true;
  process.exit(0);
});
