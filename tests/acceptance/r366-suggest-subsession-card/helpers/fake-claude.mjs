#!/usr/bin/env node
// r366-suggest-subsession-card 纯协议假 Claude CLI 桩（遵循 Claude Code 2.1.358 外部 stream-json / SDK MCP 公开协议）
// 零项目内部模块导入。支持：
// - workspace-trust（读取隔离 .claude.json 真实信任树）
// - --version / --help / 非交互子命令 / -p 打印模式
// - 交互 stream-json：initialize（记录 sdkMcpServers）、set_permission_mode、set_model、apply_flag_settings、interrupt
// - SDK 进程内 MCP（control_request subtype=mcp_message）与外部 stdio MCP 双通道：tools/list、tools/call
// - 通过 <CTL>/scripts/<name>.json 与 <CTL>/child-rules.json 编排提案调用、子会话早退、标识失配、初始化挂起、延迟完成与交接标签注入
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const CTL = process.env.R366_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const PID_FILE = process.env.R366_PIDFILE || (CTL ? path.join(CTL, 'cli-pids.log') : '');

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const out = (obj) => {
  try { process.stdout.write(`${JSON.stringify(obj)}\n`); } catch { /* 管道断开 */ }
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

function realCwdOf(p = process.cwd()) {
  try { return fs.realpathSync(p); } catch { return p; }
}

function projectHashOf(cwdPath) {
  return realCwdOf(cwdPath).replace(/[^a-zA-Z0-9-]/g, '-');
}

function parseMcpConfigServers() {
  const raw = argOf('--mcp-config');
  if (!raw) return {};
  try {
    const trimmed = raw.trim();
    const obj = trimmed.startsWith('{') ? JSON.parse(trimmed) : readJson(trimmed, {});
    if (obj && typeof obj.mcpServers === 'object' && obj.mcpServers) return obj.mcpServers;
    return (obj && typeof obj === 'object') ? obj : {};
  } catch {
    return {};
  }
}

recordPid('fake-claude-r366', process.pid);

// 1. workspace-trust（严格基于 ~/.claude.json 信任树）
if (argv[0] === 'workspace-trust') {
  const cwd = realCwdOf();
  const cj = readJson(path.join(HOME, '.claude.json'), {}) || {};
  const projects = (cj && typeof cj.projects === 'object' && cj.projects) || {};
  let trusted = false;
  for (let d = cwd; ; d = path.dirname(d)) {
    if (projects[d] && projects[d].hasTrustDialogAccepted === true) {
      trusted = true;
      break;
    }
    const up = path.dirname(d);
    if (up === d) break;
  }
  out({
    trusted,
    directory: cwd,
    sandbox_limits_files: false,
    may_renew_sign_in: true,
    logout_may_start: true,
  });
  process.exit(0);
}

// 2. --version / -v
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('2.1.358 (Claude Code)\n');
  process.exit(0);
}

// 3. --help / -h
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: claude [options]\n');
  process.exit(0);
}

// 4. 非交互子命令
if (['plugin', 'mcp', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  appendLog({ kind: 'subcmd', argv });
  if (argv[0] === 'doctor') process.stdout.write('Claude Code doctor OK\n');
  process.exit(0);
}

const interactive = argv.includes('--input-format');
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
const isFork = argv.includes('--fork-session');
let curMode = argOf('--permission-mode') || 'default';
let curModel = argOf('--model') || 'claude-sonnet-4-6';
let curEffort = argOf('--effort') || 'high';
const mcpServersFromArgv = parseMcpConfigServers();
const sdkMcpServersFromInit = new Set();
const initializedSdkMcpServers = new Set();

function loadChildRule() {
  const rules = readJson(path.join(CTL, 'child-rules.json'), {}) || {};
  const cwd = realCwdOf();
  if (rules.bySid && rules.bySid[sid]) return rules.bySid[sid];
  if (rules.byCwd && rules.byCwd[cwd]) return rules.byCwd[cwd];
  if (rules.defaultChild && !argOf('--session-id') && isFork) return rules.defaultChild;
  // 按匹配子串命中规则列表
  if (Array.isArray(rules.patterns)) {
    for (const r of rules.patterns) {
      if (r && r.cwdIncludes && cwd.includes(r.cwdIncludes)) return r;
      if (r && r.forkOnly && isFork) return r;
    }
  }
  return null;
}

const childRule = loadChildRule();

// 5. 非交互 -p 打印模式
if (!interactive) {
  let stdinText = '';
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin) stdinText += chunk.toString('utf8');
  }
  const replyText = '子会话标题';
  const outFmt = argOf('--output-format') || '';
  appendLog({ kind: 'oneshot', sid, model: curModel, promptLen: stdinText.length });
  if (outFmt === 'stream-json') {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: realCwdOf(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: replyText, duration_ms: 8, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 5 } });
  } else if (outFmt === 'json') {
    out({ type: 'result', subtype: 'success', is_error: false, result: replyText });
  } else {
    process.stdout.write(`${replyText}\n`);
  }
  process.exit(0);
}

// 6. 交互 stream-json 会话模式
appendLog({
  kind: 'session_start',
  sid,
  cwd: realCwdOf(),
  argv,
  isFork,
  model: curModel,
  permissionMode: curMode,
  effort: curEffort,
  mcpConfigServerNames: Object.keys(mcpServersFromArgv),
  hasNoToolsArg: argv.includes('--tools') && argOf('--tools') === '',
});

// 支持模拟子会话在初始化前早退（触发提前回滚，不干等 20s）；早退时不监听 stdin，杜绝抢先输出 system:init 竞态
const exitBeforeInit = Boolean(childRule?.exitBeforeInit);
if (exitBeforeInit) {
  appendLog({ kind: 'child_exit_before_init', sid, code: childRule.exitCode ?? 1 });
  setTimeout(() => process.exit(childRule.exitCode ?? 1), Number(childRule.exitDelayMs) || 30);
}

const usage = { input_tokens: 60, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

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
  return {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'sdk-ts',
    cwd: realCwdOf(),
    sessionId: sid,
    version: '2.1.358',
    gitBranch: '',
    timestamp: new Date().toISOString(),
  };
}

function emitAssistantBlocks(content, { stopReason = 'end_turn', parentUuid = null } = {}) {
  const msgUuid = crypto.randomUUID();
  const message = {
    id: `msg_r366_${crypto.randomBytes(4).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: msgUuid, parent_tool_use_id: null, message });
  appendTranscript({
    ...baseFields(),
    type: 'assistant',
    uuid: msgUuid,
    parentUuid: parentUuid || readLastUuid(transcriptFile()),
    effort: curEffort,
    message,
  });
  return msgUuid;
}

// SDK MCP 控制请求通道
const pendingControlRequests = new Map();
let controlReqSeq = 0;
let jsonRpcSeq = 0;

function sendControlRequest(request, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    controlReqSeq += 1;
    const requestId = `r366_req_${controlReqSeq}_${crypto.randomBytes(3).toString('hex')}`;
    const timer = setTimeout(() => {
      if (!pendingControlRequests.has(requestId)) return;
      pendingControlRequests.delete(requestId);
      reject(new Error(`Control request timeout (${request?.subtype || 'unknown'})`));
    }, timeoutMs);
    pendingControlRequests.set(requestId, { resolve, reject, timer });
    out({ type: 'control_request', request_id: requestId, request });
  });
}

function handleControlResponse(msg) {
  const resp = msg.response || {};
  const reqId = resp.request_id || msg.request_id;
  const entry = reqId ? pendingControlRequests.get(reqId) : null;
  if (!entry) return;
  pendingControlRequests.delete(reqId);
  clearTimeout(entry.timer);
  if (resp.subtype === 'error') {
    entry.reject(new Error(String(resp.error || 'control_response error')));
    return;
  }
  entry.resolve(resp.response ?? resp);
}

async function sendSdkMcpRpc(serverName, message, timeoutMs = 15_000) {
  const payload = await sendControlRequest({
    subtype: 'mcp_message',
    server_name: serverName,
    message,
  }, timeoutMs);
  return (payload && typeof payload === 'object' && 'mcp_response' in payload)
    ? payload.mcp_response
    : payload;
}

async function ensureSdkMcpInit(serverName) {
  if (initializedSdkMcpServers.has(serverName)) return;
  jsonRpcSeq += 1;
  const initResp = await sendSdkMcpRpc(serverName, {
    jsonrpc: '2.0',
    id: jsonRpcSeq,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'fake-claude-r366', version: '2.1.358' },
    },
  });
  if (initResp?.error) throw new Error(JSON.stringify(initResp.error));
  initializedSdkMcpServers.add(serverName);
}

async function invokeStdioMcpRpc(serverCfg, method, params) {
  return new Promise((resolve) => {
    if (!serverCfg?.command) {
      resolve({ ok: false, error: 'MCP server config missing command' });
      return;
    }
    const child = spawn(serverCfg.command, Array.isArray(serverCfg.args) ? serverCfg.args : [], {
      cwd: realCwdOf(),
      env: { ...process.env, ...(serverCfg.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    recordPid('fake-claude-r366-mcp', child.pid);
    let settled = false;
    let buf = '';
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
      resolve(val);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'stdio MCP timeout' }), 15_000);
    const send = (obj) => {
      try { child.stdin.write(`${JSON.stringify(obj)}\n`); } catch { /* 忽略 */ }
    };
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg = null;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
          send({ jsonrpc: '2.0', id: 2, method, params });
        } else if (msg.id === 2) {
          finish({ ok: !msg.error, result: msg.result ?? null, error: msg.error ?? null });
        }
      }
    });
    child.on('error', (err) => finish({ ok: false, error: String(err?.message || err) }));
    child.on('exit', () => { if (!settled) finish({ ok: false, error: 'stdio MCP exited early' }); });
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-claude-r366', version: '2.1.358' } },
    });
  });
}

function findSubsessionServer() {
  const names = Object.keys(mcpServersFromArgv);
  const argvName = names.find((k) => k === 'ccgui-subsession' || /subsession/i.test(k)) || null;
  if (argvName) {
    const cfg = mcpServersFromArgv[argvName];
    if (cfg && cfg.command) return { name: argvName, transport: 'stdio', cfg };
    return { name: argvName, transport: 'sdk', cfg };
  }
  const sdkName = sdkMcpServersFromInit.has('ccgui-subsession')
    ? 'ccgui-subsession'
    : ([...sdkMcpServersFromInit].find((k) => /subsession/i.test(k)) || null);
  if (sdkName) return { name: sdkName, transport: 'sdk', cfg: null };
  return null;
}

async function callSubsessionMcp(method, params) {
  const srv = findSubsessionServer();
  if (!srv) return { ok: false, available: false, serverName: null, transport: 'none', error: 'SUBSESSION_MCP_NOT_EXPOSED' };
  try {
    if (srv.transport === 'stdio') {
      const r = await invokeStdioMcpRpc(srv.cfg, method, params);
      return { ...r, available: true, serverName: srv.name, transport: 'stdio' };
    }
    await ensureSdkMcpInit(srv.name);
    jsonRpcSeq += 1;
    const resp = await sendSdkMcpRpc(srv.name, { jsonrpc: '2.0', id: jsonRpcSeq, method, params });
    if (!resp || typeof resp !== 'object') {
      return { ok: false, available: true, serverName: srv.name, transport: 'sdk', error: 'Empty SDK MCP response' };
    }
    if (resp.error) {
      return { ok: false, available: true, serverName: srv.name, transport: 'sdk', error: resp.error };
    }
    return { ok: true, available: true, serverName: srv.name, transport: 'sdk', result: resp.result ?? null };
  } catch (err) {
    return { ok: false, available: true, serverName: srv.name, transport: srv.transport, error: String(err?.message || err) };
  }
}

let interrupted = false;
let turnCounter = 0;
const queue = [];
let running = false;

function loadTurnScript(text) {
  if (!CTL) return null;
  const tagMatch = /R366_SCRIPT:([A-Za-z0-9_.-]+)/.exec(String(text || ''));
  if (tagMatch) {
    const sc = readJson(path.join(CTL, 'scripts', `${tagMatch[1]}.json`), null);
    if (sc) return { name: tagMatch[1], def: sc };
  }
  const bySid = readJson(path.join(CTL, 'scripts', `sid-${sid}.json`), null);
  if (bySid) return { name: `sid-${sid}`, def: bySid };
  return null;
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

  const reportedSid = (childRule?.wrongSessionId && turnCounter === 1)
    ? crypto.randomUUID()
    : sid;

  if (childRule?.hangBeforeInitMs && turnCounter === 1) {
    await sleep(Number(childRule.hangBeforeInitMs));
  }

  const srvInfo = findSubsessionServer();
  out({
    type: 'system',
    subtype: 'init',
    session_id: reportedSid,
    cwd: realCwdOf(),
    model: curModel,
    tools: ['Bash', 'Read', 'Write', 'Edit'],
    mcp_servers: [...new Set([...Object.keys(mcpServersFromArgv), ...sdkMcpServersFromInit])].map((n) => ({ name: n, status: 'connected' })),
    permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'],
    uuid: crypto.randomUUID(),
  });
  appendLog({
    kind: 'turn_start',
    sid,
    reportedSid,
    turn: turnCounter,
    model: curModel,
    permissionMode: curMode,
    effort: curEffort,
    subsessionMcpExposed: Boolean(srvInfo),
    sdkMcpServers: [...sdkMcpServersFromInit],
    text: String(userText).slice(0, 600),
  });

  const loaded = loadTurnScript(userText);
  const steps = Array.isArray(loaded?.def) ? loaded.def : (Array.isArray(loaded?.def?.steps) ? loaded.def.steps : null);
  let lastText = '';
  let lastUuid = userUuid;
  let isErrorResult = false;

  if (steps) {
    for (const s of steps) {
      if (interrupted) break;
      if (s.touchFile && CTL) {
        try {
          const full = path.join(CTL, s.touchFile);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, String(Date.now()));
        } catch { /* 忽略 */ }
      } else if (s.waitFile && CTL) {
        const target = path.join(CTL, s.waitFile);
        const t0 = Date.now();
        const maxWait = Number(s.timeoutMs) || 35_000;
        while (!interrupted && !fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(40);
      } else if (s.sleep) {
        const end = Date.now() + (Number(s.sleep) || 0);
        while (!interrupted && Date.now() < end) await sleep(40);
      } else if (s.mcpListTools) {
        const res = await callSubsessionMcp('tools/list', {});
        const toolNames = Array.isArray(res?.result?.tools) ? res.result.tools.map((t) => t?.name) : [];
        appendLog({
          kind: 'mcp_list_tools',
          sid,
          turn: turnCounter,
          tag: s.mcpListTools.tag || 'list',
          available: res.available,
          ok: res.ok,
          serverName: res.serverName,
          transport: res.transport,
          toolNames,
          error: res.error || null,
        });
      } else if (s.mcpCall) {
        const toolId = `toolu_r366_${crypto.randomBytes(4).toString('hex')}`;
        const toolName = String(s.mcpCall.tool || 'propose_subsession');
        const toolArgs = s.mcpCall.args ?? {};
        lastUuid = emitAssistantBlocks(
          [{ type: 'tool_use', id: toolId, name: `mcp__ccgui-subsession__${toolName}`, input: toolArgs }],
          { stopReason: 'tool_use', parentUuid: lastUuid },
        );
        const res = await callSubsessionMcp('tools/call', { name: toolName, arguments: toolArgs });
        appendLog({
          kind: 'mcp_call',
          sid,
          turn: turnCounter,
          tag: s.mcpCall.tag || toolName,
          tool: toolName,
          args: toolArgs,
          available: res.available,
          ok: res.ok,
          serverName: res.serverName,
          transport: res.transport,
          result: res.result ?? null,
          error: res.error ?? null,
        });
        const trUuid = crypto.randomUUID();
        const trContent = JSON.stringify(res.result ?? res.error ?? res);
        out({
          type: 'user',
          session_id: sid,
          uuid: trUuid,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: trContent }] },
        });
        appendTranscript({
          ...baseFields(),
          type: 'user',
          uuid: trUuid,
          parentUuid: lastUuid,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: trContent }] },
        });
        lastUuid = trUuid;
      } else if (s.failTurn) {
        isErrorResult = true;
        lastText = String(s.failTurn.text || 'R366_SIMULATED_TURN_FAILURE');
      } else if (typeof s.say === 'string') {
        lastText = s.say;
        lastUuid = emitAssistantBlocks([{ type: 'text', text: s.say }], { parentUuid: lastUuid });
      }
    }
  } else {
    // 若无脚本，检查 childRule（例如注入伪造 handoff 标签或延迟结束）
    if (childRule?.checkMcpVisibility) {
      const listRes = await callSubsessionMcp('tools/list', {});
      const toolNames = Array.isArray(listRes?.result?.tools) ? listRes.result.tools.map((t) => t?.name) : [];
      appendLog({
        kind: 'child_mcp_visibility',
        sid,
        available: listRes.available,
        toolNames,
        sdkMcpServers: [...sdkMcpServersFromInit],
      });
    }
    if (childRule?.turnDelayMs) {
      const end = Date.now() + Number(childRule.turnDelayMs);
      while (!interrupted && Date.now() < end) await sleep(40);
    }
    if (childRule?.waitFile && CTL) {
      const target = path.join(CTL, childRule.waitFile);
      const t0 = Date.now();
      const maxWait = Number(childRule.timeoutMs) || 35_000;
      while (!interrupted && !fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(40);
    }
    if (childRule?.failTurn) {
      isErrorResult = true;
      lastText = String(childRule.failText || 'CHILD_TURN_FAILED');
    } else {
      lastText = typeof childRule?.sayText === 'string'
        ? childRule.sayText
        : `R366_REPLY sid=${sid} model=${curModel} mode=${curMode} effort=${curEffort} msg=${String(userText).slice(0, 80)}`;
      lastUuid = emitAssistantBlocks([{ type: 'text', text: lastText }], { parentUuid: lastUuid });
    }
  }

  out({
    type: 'result',
    subtype: interrupted ? 'interrupted' : (isErrorResult ? 'error_during_execution' : 'success'),
    is_error: isErrorResult,
    session_id: reportedSid,
    uuid: crypto.randomUUID(),
    result: lastText,
    duration_ms: 15,
    num_turns: 1,
    total_cost_usd: 0,
    usage,
  });
  appendLog({ kind: 'turn_done', sid, turn: turnCounter, interrupted, isError: isErrorResult });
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

if (!exitBeforeInit) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg = null;
    try { msg = JSON.parse(line); } catch { return; }

    if (msg.type === 'control_request') {
      const req = msg.request || {};
      appendLog({ kind: 'control_req', sid, subtype: req.subtype || null });
      if (req.subtype === 'initialize') {
        if (Array.isArray(req.sdkMcpServers)) {
          for (const n of req.sdkMcpServers) {
            if (typeof n === 'string' && n) sdkMcpServersFromInit.add(n);
          }
        }
        if (childRule?.hangInitMs) {
          setTimeout(() => {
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
          }, Number(childRule.hangInitMs));
          return;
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
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
        return;
      }
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      return;
    }

    if (msg.type === 'control_response') {
      handleControlResponse(msg);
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
    for (const [, entry] of pendingControlRequests.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('stdin closed'));
    }
    pendingControlRequests.clear();
    process.exit(0);
  });
}
