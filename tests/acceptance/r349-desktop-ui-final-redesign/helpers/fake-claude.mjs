#!/usr/bin/env node
// r349-desktop-ui-final-redesign 离线假 claude CLI 桩（仅遵循 Claude Code 2.1.358 外部 CLI / stream-json 公开协议）
// 不导入任何项目源码，支持：
// 1. --version / -v / --help / workspace-trust / 非交互子命令与 -p 打印模式
// 2. 交互 stream-json 模式：initialize / set_permission_mode / set_model / apply_flag_settings / interrupt
// 3. 受控脚本（R349_SCRIPT:<name> 或 rules/<sid>.json）：thinking、can_use_tool（普通工具/Agent子代理/AskUserQuestion/ExitPlanMode）、
//    真实写盘与中断保留、sleep/waitFile/touchFile 与对话落盘
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const CTL = process.env.R349_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const CFG_FILE = CTL ? path.join(CTL, 'config.json') : '';
const PID_FILE = process.env.R349_PIDFILE || (CTL ? path.join(CTL, 'cli-pids.log') : '');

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

// 1. workspace-trust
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

// 2. --version / -v
if (argv.includes('--version') || argv.includes('-v')) {
  const c = readJson(CFG_FILE, {}) || {};
  const ver = c.version || '2.1.358 (Claude Code)';
  appendLog({ kind: 'version', argv, version: ver });
  console.log(ver);
  process.exit(0);
}

// 3. --help / -h
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}

// 4. 非交互子命令
if (['plugin', 'mcp', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  appendLog({ kind: 'subcmd', argv });
  if (argv[0] === 'doctor') {
    const c = readJson(CFG_FILE, {}) || {};
    if (typeof c.doctorOutput === 'string') {
      process.stdout.write(`${c.doctorOutput}\n`);
    } else {
      process.stdout.write('Claude Code doctor OK\n');
    }
  }
  process.exit(0);
}

const interactive = argv.includes('--input-format');
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
let curMode = argOf('--permission-mode') || 'default';
let curModel = argOf('--model') || 'claude-sonnet-4-6';
let curEffort = argOf('--effort') || 'medium';

// 5. 非交互 -p 模式
if (!interactive) {
  let stdinText = '';
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin) stdinText += chunk.toString('utf8');
  }
  const replyText = 'R349_ONESHOT_SUMMARY_OK';
  const outFmt = argOf('--output-format') || '';
  appendLog({ kind: 'oneshot', sid, model: curModel, promptLen: stdinText.length });
  if (outFmt === 'stream-json') {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({
      type: 'assistant',
      session_id: sid,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: `msg_r349_p_${crypto.randomBytes(4).toString('hex')}`,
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

// 6. 交互 stream-json 模式
const usage = { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 300, cache_creation_input_tokens: 0 };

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

function emitAssistantBlocks(content, { stopReason = 'end_turn', parentUuid = null } = {}) {
  const msgUuid = crypto.randomUUID();
  const message = {
    id: `msg_r349_${crypto.randomBytes(4).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: msgUuid, parent_tool_use_id: null, message });
  appendTranscript({ ...baseFields(), type: 'assistant', uuid: msgUuid, parentUuid: parentUuid || readLastUuid(transcriptFile()), effort: curEffort, message });
  return msgUuid;
}

const pendingHostReqs = new Map();
let reqSeq = 0;
let preToolUseMatchers = [];
let interrupted = false;
let turnCounter = 0;

function sendHostControl(request, timeoutMs = 45_000) {
  reqSeq += 1;
  const reqId = `r349_cli_${reqSeq}_${crypto.randomBytes(3).toString('hex')}`;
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

async function askCanUseTool(toolName, toolInput, toolUseId, agentId = null) {
  // 先走注册的 PreToolUse hook（支持子代理派出审批等 SDK 钩子）
  for (const m of preToolUseMatchers) {
    const matcher = m?.matcher || '';
    let matched = !matcher || matcher === '*';
    if (!matched) {
      try { matched = new RegExp(`^(${matcher})$`).test(toolName) || new RegExp(matcher).test(toolName); } catch { matched = matcher === toolName; }
    }
    if (!matched) continue;
    for (const cbId of (m.hookCallbackIds || [])) {
      const resp = await sendHostControl({
        subtype: 'hook_callback',
        callback_id: cbId,
        tool_use_id: toolUseId,
        input: {
          hook_event_name: 'PreToolUse',
          tool_name: toolName,
          tool_input: toolInput,
          tool_use_id: toolUseId,
          session_id: sid,
          cwd: process.cwd(),
          permission_mode: curMode,
          ...(agentId ? { agent_id: agentId } : {}),
        },
      });
      const outObj = resp?.response || {};
      const hso = outObj.hookSpecificOutput || {};
      if (hso.permissionDecision === 'deny' || outObj.continue === false) {
        return { behavior: 'deny', message: hso.permissionDecisionReason || outObj.stopReason || 'Denied by hook' };
      }
      if (hso.permissionDecision === 'allow') {
        return { behavior: 'allow', updatedInput: hso.updatedInput || toolInput };
      }
    }
  }
  // 再走标准 can_use_tool 控制请求
  const resp = await sendHostControl({
    subtype: 'can_use_tool',
    tool_name: toolName,
    input: toolInput,
    tool_use_id: toolUseId,
    ...(agentId ? { agent_id: agentId } : {}),
  });
  const body = resp?.response || resp || {};
  if (body.behavior === 'allow' || body.decision === 'allow') {
    return { behavior: 'allow', updatedInput: body.updatedInput || toolInput };
  }
  return { behavior: 'deny', message: body.message || 'User denied tool' };
}

function loadTurnScript(text) {
  if (!CTL) return null;
  const tagMatch = /R349_SCRIPT:([A-Za-z0-9_.-]+)/.exec(String(text || ''));
  if (tagMatch) {
    const s = readJson(path.join(CTL, 'scripts', `${tagMatch[1]}.json`), null);
    if (s) return s;
  }
  const ruleFile = path.join(CTL, 'rules', `${sid}.json`);
  const rule = readJson(ruleFile, null);
  if (Array.isArray(rule)) {
    const next = rule.shift();
    try { fs.writeFileSync(ruleFile, JSON.stringify(rule, null, 2)); } catch { /* 忽略 */ }
    return next || null;
  }
  return rule;
}

const queue = [];
let running = false;

function emitLifecycle(uuid, state) {
  if (!uuid) return;
  out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: crypto.randomUUID(), session_id: sid });
}

async function runTurn(userText, incomingUuid) {
  interrupted = false;
  turnCounter += 1;
  emitLifecycle(incomingUuid, 'started');
  const prevUuid = readLastUuid(transcriptFile());
  const userUuid = incomingUuid || crypto.randomUUID();
  appendTranscript({
    ...baseFields(),
    type: 'user',
    uuid: userUuid,
    parentUuid: prevUuid,
    message: { role: 'user', content: userText },
  });

  const scriptObj = loadTurnScript(userText);
  const steps = Array.isArray(scriptObj)
    ? scriptObj
    : (scriptObj && Array.isArray(scriptObj.steps) ? scriptObj.steps : null);

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd: process.cwd(),
    model: curModel,
    tools: ['Bash', 'Read', 'Write', 'Edit', 'Agent', 'AskUserQuestion', 'ExitPlanMode'],
    mcp_servers: [],
    permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'],
    uuid: crypto.randomUUID(),
  });

  appendLog({ kind: 'turn_start', sid, turn: turnCounter, model: curModel, mode: curMode, effort: curEffort, text: String(userText).slice(0, 300) });

  let lastText = '';
  let lastUuid = userUuid;

  if (steps) {
    for (const s of steps) {
      if (interrupted) break;
      if (s.touchFile && CTL) {
        try { fs.writeFileSync(path.join(CTL, s.touchFile), JSON.stringify({ pid: process.pid, sid, turn: turnCounter })); } catch { /* 忽略 */ }
      } else if (s.waitFile && CTL) {
        const target = path.join(CTL, s.waitFile);
        const t0 = Date.now();
        const maxWait = Number(s.timeoutMs) || 45_000;
        while (!interrupted && !fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(40);
      } else if (s.sleep) {
        const end = Date.now() + Number(s.sleep);
        while (!interrupted && Date.now() < end) await sleep(40);
      } else if (typeof s.thinking === 'string') {
        lastUuid = emitAssistantBlocks([{ type: 'thinking', thinking: s.thinking }], { stopReason: 'tool_use', parentUuid: lastUuid });
      } else if (s.parallelToolCalls && Array.isArray(s.parallelToolCalls)) {
        const calls = s.parallelToolCalls.map((c) => ({
          id: c.id || `toolu_r349_${crypto.randomBytes(4).toString('hex')}`,
          name: c.name || 'Agent',
          input: c.input || {},
          agentId: c.agentId || null,
        }));
        lastUuid = emitAssistantBlocks(
          calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
          { stopReason: 'tool_use', parentUuid: lastUuid },
        );
        const decisions = await Promise.all(calls.map((c) => askCanUseTool(c.name, c.input, c.id, c.agentId)));
        const trUuid = crypto.randomUUID();
        const trBlocks = calls.map((c, idx) => ({
          type: 'tool_result',
          tool_use_id: c.id,
          is_error: decisions[idx].behavior !== 'allow',
          content: decisions[idx].behavior === 'allow' ? `ALLOWED:${c.name}` : `DENIED:${decisions[idx].message}`,
        }));
        out({ type: 'user', session_id: sid, uuid: trUuid, message: { role: 'user', content: trBlocks } });
        appendTranscript({ ...baseFields(), type: 'user', uuid: trUuid, parentUuid: lastUuid, message: { role: 'user', content: trBlocks } });
        lastUuid = trUuid;
      } else if (s.toolCall) {
        const tc = s.toolCall;
        const toolId = tc.id || `toolu_r349_${crypto.randomBytes(4).toString('hex')}`;
        const toolName = tc.name || 'Bash';
        const toolInput = tc.input || {};
        lastUuid = emitAssistantBlocks(
          [{ type: 'tool_use', id: toolId, name: toolName, input: toolInput }],
          { stopReason: 'tool_use', parentUuid: lastUuid },
        );
        const decision = tc.requireApproval === false
          ? { behavior: 'allow', updatedInput: toolInput }
          : await askCanUseTool(toolName, toolInput, toolId, tc.agentId || null);
        if (decision.behavior === 'allow' && tc.writeDiskPath && typeof tc.writeDiskContent === 'string') {
          fs.mkdirSync(path.dirname(tc.writeDiskPath), { recursive: true });
          fs.writeFileSync(tc.writeDiskPath, tc.writeDiskContent, 'utf8');
        }
        const trUuid = crypto.randomUUID();
        const trText = decision.behavior === 'allow'
          ? (tc.result || `TOOL_OK:${toolName}`)
          : `TOOL_DENIED:${decision.message}`;
        out({
          type: 'user',
          session_id: sid,
          uuid: trUuid,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, is_error: decision.behavior !== 'allow', content: trText }] },
        });
        appendTranscript({
          ...baseFields(),
          type: 'user',
          uuid: trUuid,
          parentUuid: lastUuid,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, is_error: decision.behavior !== 'allow', content: trText }] },
        });
        lastUuid = trUuid;
      } else if (typeof s.say === 'string') {
        lastText = s.say
          .replace(/\{\{SID\}\}/g, sid)
          .replace(/\{\{MODEL\}\}/g, curModel)
          .replace(/\{\{MODE\}\}/g, curMode)
          .replace(/\{\{EFFORT\}\}/g, curEffort);
        lastUuid = emitAssistantBlocks([{ type: 'text', text: lastText }], { parentUuid: lastUuid });
      }
    }
  } else {
    lastText = `R349_REPLY sid=${sid} model=${curModel} mode=${curMode} effort=${curEffort} msg=${String(userText).slice(0, 80)}`;
    lastUuid = emitAssistantBlocks([{ type: 'text', text: lastText }], { parentUuid: lastUuid });
  }

  out({
    type: 'result',
    subtype: interrupted ? 'interrupted' : 'success',
    is_error: false,
    session_id: sid,
    uuid: crypto.randomUUID(),
    result: lastText,
    duration_ms: 20,
    num_turns: 1,
    total_cost_usd: 0.0012,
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
    if (req.hooks && Array.isArray(req.hooks.PreToolUse)) {
      preToolUseMatchers = req.hooks.PreToolUse;
    }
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
    if (req.cancel_queued === true) {
      const cancelled = [];
      for (const item of queue.splice(0)) {
        if (item.uuid) {
          emitLifecycle(item.uuid, 'cancelled');
          cancelled.push(item.uuid);
        }
      }
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { still_queued: [], cancelled } } });
      return;
    }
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
