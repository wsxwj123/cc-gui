#!/usr/bin/env node
// r345-side-branch-sessions 纯黑盒假 claude CLI 桩（仅遵循外部 CLI / stream-json / MCP JSON-RPC 公开协议）
// 不导入任何项目源码，支持：
// 1. --version / -v / --help / workspace-trust
// 2. 非交互 -p 模式（用于支线摘要 / 标题生成，支持模拟成功摘要、延时、超时 hang、失败 exit 1、空输出）
// 3. 交互 --input-format stream-json --output-format stream-json 模式：
//    - 完整返回现行 initialize 握手响应（含 mcp_servers_applied / settings_applied / claude_code_version /
//      current_permission_mode / commands / output_style / available_output_styles）
//    - 环境变量缺失时回退读取生效配置目录 settings.json 中的 env
//    - 支持 set_permission_mode / set_model / apply_flag_settings / interrupt 控制请求
//    - 记录启动参数（含工具隔离与 MCP 隔离参数），检测零工具锁定状态
//    - 支持门控脚本（waitFile / touchFile / sleep / say / emptyReply / toolCall / mcpXsessionSend / subagent）
//    - 真实向隔离 HOME 对应会话 .jsonl 追加对话行，供前端与跨重启验证观测
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const CTL = process.env.R345_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const CFG_FILE = CTL ? path.join(CTL, 'config.json') : '';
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

function recordPid(label, pid) {
  if (!PID_FILE || !pid) return;
  try { fs.appendFileSync(PID_FILE, `${label} ${pid}\n`); } catch { /* 忽略 */ }
}

// 像真实 CLI 一样在 process.env 缺失时回退读取生效配置目录 settings.json 中的 env
function hydrateSettingsEnv() {
  const settings = readJson(SETTINGS_FILE, null);
  if (!settings || typeof settings !== 'object' || !settings.env || typeof settings.env !== 'object') return {};
  const applied = {};
  for (const [k, v] of Object.entries(settings.env)) {
    if (typeof v === 'string' && (process.env[k] === undefined || process.env[k] === '')) {
      process.env[k] = v;
      applied[k] = true;
    }
  }
  return applied;
}

const hydratedEnvKeys = hydrateSettingsEnv();

function argOf(flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1] !== undefined) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

function allArgsOf(flag) {
  const res = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1] !== undefined) res.push(argv[i + 1]);
    else if (argv[i].startsWith(`${flag}=`)) res.push(argv[i].slice(flag.length + 1));
  }
  return res;
}

function parseInlineOrFileJson(val) {
  if (!val || typeof val !== 'string') return null;
  try { return JSON.parse(val); } catch { /* 可能是文件路径 */ }
  try {
    if (fs.existsSync(val)) return JSON.parse(fs.readFileSync(val, 'utf8'));
  } catch { /* 忽略 */ }
  return null;
}

/** 根据标准 Claude CLI 参数解析当前会话是否被锁定为零工具/零 MCP/零技能。 */
function inspectToolIsolation() {
  const toolsArg = argOf('--tools');
  const allowedTools = allArgsOf('--allowedTools').concat(allArgsOf('--allowed-tools'));
  const disallowedTools = allArgsOf('--disallowedTools').concat(allArgsOf('--disallowed-tools'));
  const strictMcp = argv.includes('--strict-mcp-config');
  const mcpConfigsRaw = allArgsOf('--mcp-config');
  const mcpConfigs = mcpConfigsRaw.map(parseInlineOrFileJson).filter(Boolean);
  const disableSlash = argv.includes('--disable-slash-commands');
  const settingSources = argOf('--setting-sources');
  const settingsArg = parseInlineOrFileJson(argOf('--settings'));

  const allMcpServers = {};
  for (const mc of mcpConfigs) {
    if (mc && typeof mc.mcpServers === 'object' && mc.mcpServers) {
      Object.assign(allMcpServers, mc.mcpServers);
    }
  }
  const mcpServerNames = Object.keys(allMcpServers);

  const toolsArgEmpty = toolsArg !== undefined && String(toolsArg).trim() === '';
  const disallowedAll = disallowedTools.some((d) => /\*|Bash|Read|Edit|Write|Skill/i.test(String(d)));
  const settingsDisableTools = Boolean(
    settingsArg && (
      settingsArg.disableAllHooks === true
      || (Array.isArray(settingsArg.disallowedTools) && settingsArg.disallowedTools.length > 0)
    ),
  );
  const mcpIsolated = strictMcp && mcpServerNames.length === 0;
  const skillsDisabled = disableSlash || (settingSources !== undefined && String(settingSources).trim() === '') || toolsArgEmpty;

  const noToolsLocked = toolsArgEmpty || (disallowedAll && mcpIsolated) || (settingsDisableTools && toolsArgEmpty);
  return {
    noToolsLocked,
    toolsArg: toolsArg ?? null,
    allowedTools,
    disallowedTools,
    strictMcp,
    mcpServerNames,
    allMcpServers,
    mcpIsolated,
    disableSlash,
    settingSources: settingSources ?? null,
    skillsDisabled,
  };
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

// 4. 其他非交互子命令（plugin / mcp / config / doctor / auth）
if (['plugin', 'mcp', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  appendLog({ kind: 'subcmd', argv });
  process.exit(0);
}

const interactive = argv.includes('--input-format');
const sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
let curMode = argOf('--permission-mode') || 'default';
let curModel = argOf('--model') || 'claude-sonnet-4-6';
let curEffort = argOf('--effort') || 'medium';
const isolation = inspectToolIsolation();

// 5. 非交互 -p 模式（支线摘要、标题生成、一次性请求）
if (!interactive) {
  let stdinText = '';
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin) stdinText += chunk.toString('utf8');
  }
  const printArg = argOf('-p') ?? argOf('--print') ?? '';
  const combinedPrompt = `${printArg}\n${stdinText}`.trim();
  const c = readJson(CFG_FILE, {}) || {};
  const summaryRule = readJson(CTL ? path.join(CTL, 'summary-rule.json') : '', null) || c.summaryRule || null;
  const isSummaryCall = /摘要|总结|summary|支线/i.test(combinedPrompt) || Boolean(summaryRule?.matchAll);

  appendLog({
    kind: 'oneshot',
    sid,
    cwd: process.cwd(),
    argv,
    model: curModel,
    isSummaryCall,
    promptPreview: combinedPrompt.slice(0, 300),
    isolation: {
      noToolsLocked: isolation.noToolsLocked,
      toolsArg: isolation.toolsArg,
      strictMcp: isolation.strictMcp,
      mcpServerNames: isolation.mcpServerNames,
      disableSlash: isolation.disableSlash,
    },
  });

  if (isSummaryCall && summaryRule) {
    if (summaryRule.touchFile && CTL) {
      try { fs.writeFileSync(path.join(CTL, summaryRule.touchFile), String(process.pid)); } catch { /* 忽略 */ }
    }
    if (summaryRule.waitFile && CTL) {
      const target = path.join(CTL, summaryRule.waitFile);
      const t0 = Date.now();
      const maxWait = Number(summaryRule.timeoutMs) || 60_000;
      while (!fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(40);
    }
    if (summaryRule.delayMs) {
      await sleep(Number(summaryRule.delayMs));
    }
    if (summaryRule.mode === 'hang') {
      // 模拟摘要模型卡死超时，保持进程等待直至服务端超时强杀
      await sleep(120_000);
      process.exit(1);
    }
    if (summaryRule.mode === 'fail') {
      process.stderr.write(summaryRule.stderr || 'Simulated summary model failure\n');
      process.exit(1);
    }
    if (summaryRule.mode === 'empty') {
      if (argv.includes('--output-format') && argOf('--output-format') === 'stream-json') {
        out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: '', duration_ms: 5, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 0 } });
      } else if (argv.includes('--output-format') && argOf('--output-format') === 'json') {
        out({ type: 'result', result: '' });
      } else {
        process.stdout.write('');
      }
      process.exit(0);
    }
  }

  const replyText = (isSummaryCall && summaryRule && typeof summaryRule.text === 'string')
    ? summaryRule.text
    : (isSummaryCall ? '【支线结论摘要】已完成支线边界核查，核心结论可直接带回主会话决策。' : '支线标题');

  const outFmt = argOf('--output-format') || '';
  if (outFmt === 'stream-json') {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: curModel, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({
      type: 'assistant',
      session_id: sid,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        id: `msg_r345_p_${crypto.randomBytes(4).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        model: curModel,
        content: [{ type: 'text', text: replyText }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 20, output_tokens: 15 },
      },
    });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: replyText, duration_ms: 12, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 20, output_tokens: 15 } });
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
  cwd: process.cwd(),
  argv,
  model: curModel,
  permissionMode: curMode,
  effort: curEffort,
  hydratedEnvKeys: Object.keys(hydratedEnvKeys),
  isolation: {
    noToolsLocked: isolation.noToolsLocked,
    toolsArg: isolation.toolsArg,
    strictMcp: isolation.strictMcp,
    mcpServerNames: isolation.mcpServerNames,
    mcpIsolated: isolation.mcpIsolated,
    disableSlash: isolation.disableSlash,
    settingSources: isolation.settingSources,
    skillsDisabled: isolation.skillsDisabled,
  },
});

const usage = { input_tokens: 30, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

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
    const file = transcriptFile();
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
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

function emitAssistantBlocks(content, { stopReason = 'end_turn', writeToDisk = true, parentUuid = null } = {}) {
  const msgUuid = crypto.randomUUID();
  const message = {
    id: `msg_r345_${crypto.randomBytes(4).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: curModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: msgUuid, parent_tool_use_id: null, message });
  if (writeToDisk) {
    appendTranscript({ ...baseFields(), type: 'assistant', uuid: msgUuid, parentUuid: parentUuid || readLastUuid(transcriptFile()), effort: curEffort, message });
  }
  return msgUuid;
}

const pendingControlRequests = new Map();
const initializedSdkMcpServers = new Set();
const sdkMcpServersFromInit = new Set();
let controlReqSeq = 0;
let jsonRpcSeq = 0;

function rejectAllPendingControlRequests(reason) {
  for (const [reqId, entry] of pendingControlRequests.entries()) {
    clearTimeout(entry.timer);
    pendingControlRequests.delete(reqId);
    entry.reject(new Error(reason));
  }
}

function sendControlRequest(request, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    controlReqSeq += 1;
    const requestId = `fake_cli_req_${controlReqSeq}_${crypto.randomBytes(4).toString('hex')}`;
    const timer = setTimeout(() => {
      if (!pendingControlRequests.has(requestId)) return;
      pendingControlRequests.delete(requestId);
      reject(new Error(`Control request timeout (${request?.subtype || 'unknown'}): ${requestId}`));
    }, timeoutMs);
    pendingControlRequests.set(requestId, { resolve, reject, timer });
    try {
      out({
        type: 'control_request',
        request_id: requestId,
        request,
      });
    } catch (err) {
      clearTimeout(timer);
      pendingControlRequests.delete(requestId);
      reject(err);
    }
  });
}

function handleControlResponse(msg) {
  const resp = msg && typeof msg.response === 'object' && msg.response ? msg.response : null;
  const reqId = (resp && typeof resp.request_id === 'string' && resp.request_id)
    || (typeof msg?.request_id === 'string' && msg.request_id)
    || null;
  if (!reqId) return;
  const pending = pendingControlRequests.get(reqId);
  if (!pending) return;
  pendingControlRequests.delete(reqId);
  clearTimeout(pending.timer);
  if (resp && resp.subtype === 'error') {
    const errMsg = typeof resp.error === 'string'
      ? resp.error
      : JSON.stringify(resp.error || 'control_response error');
    pending.reject(new Error(errMsg));
    return;
  }
  pending.resolve(resp ? resp.response : null);
}

/** 经 SDK 进程内 MCP 控制通道（control_request subtype=mcp_message）发送 JSON-RPC 2.0 消息。 */
async function sendSdkMcpRpc(serverName, message, timeoutMs = 15_000) {
  const payload = await sendControlRequest({
    subtype: 'mcp_message',
    server_name: serverName,
    message,
  }, timeoutMs);
  return payload && typeof payload === 'object' && 'mcp_response' in payload
    ? payload.mcp_response
    : payload;
}

/** 经 SDK 进程内 MCP 控制协议调用注入的 MCP 工具（首次自动执行 JSON-RPC initialize）。 */
async function invokeSdkMcpTool(serverName, toolName, toolArgs) {
  try {
    if (!initializedSdkMcpServers.has(serverName)) {
      jsonRpcSeq += 1;
      const initResp = await sendSdkMcpRpc(serverName, {
        jsonrpc: '2.0',
        id: jsonRpcSeq,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'fake-claude-r345', version: '2.1.358' },
        },
      });
      if (initResp && initResp.error) {
        return { ok: false, result: null, error: initResp.error };
      }
      initializedSdkMcpServers.add(serverName);
    }
    jsonRpcSeq += 1;
    const callResp = await sendSdkMcpRpc(serverName, {
      jsonrpc: '2.0',
      id: jsonRpcSeq,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: toolArgs,
      },
    });
    if (!callResp || typeof callResp !== 'object') {
      return { ok: false, result: null, error: 'Empty SDK MCP response' };
    }
    if (callResp.error) {
      return { ok: false, result: null, error: callResp.error };
    }
    return { ok: true, result: callResp.result ?? null, error: null };
  } catch (err) {
    return { ok: false, result: null, error: String(err?.message || err) };
  }
}

/** 经公开标准 MCP JSON-RPC 2.0 stdio 协议调用外部命令型 MCP 工具（保留兼容分支）。 */
async function invokeStdioMcpTool(serverCfg, toolName, toolArgs) {
  return new Promise((resolve) => {
    if (!serverCfg || !serverCfg.command) {
      resolve({ ok: false, error: 'MCP server config missing command' });
      return;
    }
    const child = spawn(serverCfg.command, Array.isArray(serverCfg.args) ? serverCfg.args : [], {
      cwd: process.cwd(),
      env: { ...process.env, ...(serverCfg.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    recordPid('fake-cli-mcp', child.pid);
    let settled = false;
    let buf = '';
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
      resolve(val);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'MCP call timeout' }), 15_000);
    const sendRpc = (obj) => {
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
          sendRpc({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
          sendRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: toolArgs } });
        } else if (msg.id === 2) {
          finish({ ok: !msg.error, result: msg.result || null, error: msg.error || null });
        }
      }
    });
    child.on('error', (err) => finish({ ok: false, error: String(err?.message || err) }));
    child.on('exit', () => {
      if (!settled) finish({ ok: false, error: 'MCP server exited early' });
    });

    sendRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'fake-claude-r345', version: '2.1.358' },
      },
    });
  });
}

let interrupted = false;
let turnCounter = 0;

function loadTurnScript(text) {
  if (!CTL) return null;
  const tagMatch = /R345_SCRIPT:([A-Za-z0-9_.-]+)/.exec(String(text || ''));
  if (tagMatch) {
    const s = readJson(path.join(CTL, 'scripts', `${tagMatch[1]}.json`), null);
    if (s) return s;
  }
  // 亦支持按会话编号 + 回合号排队脚本：rules/<sid>.json（数组或单对象）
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

async function runTurn(userText, incomingUuid) {
  interrupted = false;
  turnCounter += 1;
  const tFile = transcriptFile();
  const prevUuid = readLastUuid(tFile);
  const userUuid = incomingUuid || crypto.randomUUID();
  appendTranscript({
    ...baseFields(),
    type: 'user',
    uuid: userUuid,
    parentUuid: prevUuid,
    message: { role: 'user', content: userText },
  });

  const c = readJson(CFG_FILE, {}) || {};
  const scriptObj = loadTurnScript(userText);
  const steps = Array.isArray(scriptObj)
    ? scriptObj
    : (scriptObj && Array.isArray(scriptObj.steps) ? scriptObj.steps : null);

  const advertisedTools = isolation.noToolsLocked ? [] : ['Bash', 'Read', 'Write', 'Edit', 'Agent', 'Skill'];
  const advertisedMcp = isolation.mcpServerNames.map((name) => ({ name, status: 'connected' }));

  out({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    cwd: process.cwd(),
    model: curModel,
    tools: advertisedTools,
    mcp_servers: advertisedMcp,
    permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'],
    uuid: crypto.randomUUID(),
  });

  appendLog({
    kind: 'turn_start',
    sid,
    turn: turnCounter,
    model: curModel,
    permissionMode: curMode,
    effort: curEffort,
    noToolsLocked: isolation.noToolsLocked,
    mcpServerNames: isolation.mcpServerNames,
    text: String(userText).slice(0, 600),
  });

  let lastAssistantText = '';
  let lastWrittenUuid = userUuid;

  if (steps) {
    for (const s of steps) {
      if (interrupted) break;
      if (s.touchFile && CTL) {
        try { fs.writeFileSync(path.join(CTL, s.touchFile), JSON.stringify({ pid: process.pid, sid, turn: turnCounter, at: Date.now() })); } catch { /* 忽略 */ }
      } else if (s.waitFile && CTL) {
        const target = path.join(CTL, s.waitFile);
        const t0 = Date.now();
        const maxWait = Number(s.timeoutMs) || 45_000;
        while (!interrupted && !fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(40);
      } else if (s.sleep) {
        const end = Date.now() + (Number(s.sleep) || 0);
        while (!interrupted && Date.now() < end) await sleep(40);
      } else if (s.toolUse) {
        // 若被锁定为零工具则拒绝执行工具并如实汇报
        if (isolation.noToolsLocked) {
          const deniedText = `TOOL_BLOCKED_NO_TOOLS:${s.toolUse.name}`;
          lastAssistantText = deniedText;
          lastWrittenUuid = emitAssistantBlocks([{ type: 'text', text: deniedText }], { parentUuid: lastWrittenUuid });
        } else {
          const toolId = s.toolUse.id || `toolu_r345_${crypto.randomBytes(4).toString('hex')}`;
          lastWrittenUuid = emitAssistantBlocks(
            [{ type: 'tool_use', id: toolId, name: s.toolUse.name || 'Bash', input: s.toolUse.input || { command: 'echo ok' } }],
            { stopReason: 'tool_use', parentUuid: lastWrittenUuid },
          );
          const trUuid = crypto.randomUUID();
          const trContent = s.toolUse.result || `TOOL_OK:${s.toolUse.name || 'Bash'}`;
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
            parentUuid: lastWrittenUuid,
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: trContent }] },
          });
          lastWrittenUuid = trUuid;
        }
      } else if (s.mcpXsessionSend) {
        // 优先经 SDK 进程内 MCP（type='sdk'）控制通道调用 ccgui-sessions send_message，若配置含 command 则兼容 stdio 分支
        const xsEntry = isolation.allMcpServers['ccgui-sessions']
          ? ['ccgui-sessions', isolation.allMcpServers['ccgui-sessions']]
          : (Object.entries(isolation.allMcpServers).find(([k]) => /xsession|ccgui-sessions/i.test(k)) || null);
        let xsServerName = xsEntry?.[0] || null;
        const xsServer = xsEntry?.[1] || null;
        if (!xsServerName && !isolation.noToolsLocked) {
          xsServerName = sdkMcpServersFromInit.has('ccgui-sessions')
            ? 'ccgui-sessions'
            : ([...sdkMcpServersFromInit].find((k) => /xsession|ccgui-sessions/i.test(k)) || null);
        }
        const toolId = `toolu_xs_${crypto.randomBytes(4).toString('hex')}`;
        const toolInput = {
          to: Array.isArray(s.mcpXsessionSend.to) ? s.mcpXsessionSend.to : [s.mcpXsessionSend.to],
          message: String(s.mcpXsessionSend.message || '主动跨会话汇报'),
        };
        lastWrittenUuid = emitAssistantBlocks(
          [{ type: 'tool_use', id: toolId, name: 'mcp__ccgui-sessions__send_message', input: toolInput }],
          { stopReason: 'tool_use', parentUuid: lastWrittenUuid },
        );
        let callRes;
        let transport = 'none';
        if (xsServer && xsServer.command) {
          transport = 'stdio';
          callRes = await invokeStdioMcpTool(xsServer, 'send_message', toolInput);
        } else if (xsServerName && (xsServer?.type === 'sdk' || sdkMcpServersFromInit.has(xsServerName))) {
          transport = 'sdk';
          callRes = await invokeSdkMcpTool(xsServerName, 'send_message', toolInput);
        } else {
          callRes = { ok: false, error: 'MCP server config missing command' };
        }
        appendLog({
          kind: 'mcp_xsession_send',
          sid,
          turn: turnCounter,
          serverName: xsServerName,
          transport,
          hasServer: Boolean(xsServer || xsServerName),
          callRes,
        });
        const trUuid = crypto.randomUUID();
        const trText = JSON.stringify(callRes.result || callRes);
        out({
          type: 'user',
          session_id: sid,
          uuid: trUuid,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: trText }] },
        });
        appendTranscript({
          ...baseFields(),
          type: 'user',
          uuid: trUuid,
          parentUuid: lastWrittenUuid,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: trText }] },
        });
        lastWrittenUuid = trUuid;
      } else if (s.emptyReply) {
        // 故意不产出任何有效文本回复，用于验证 EMPTY_REPLY 防捞旧回复
        lastAssistantText = '';
      } else if (typeof s.say === 'string') {
        const rendered = s.say
          .replace(/\{\{SID\}\}/g, sid)
          .replace(/\{\{MODEL\}\}/g, curModel)
          .replace(/\{\{MODE\}\}/g, curMode)
          .replace(/\{\{EFFORT\}\}/g, curEffort)
          .replace(/\{\{NOTOOLS\}\}/g, String(isolation.noToolsLocked))
          .replace(/\{\{PID\}\}/g, String(process.pid));
        lastAssistantText = rendered;
        lastWrittenUuid = emitAssistantBlocks([{ type: 'text', text: rendered }], { parentUuid: lastWrittenUuid });
      }
    }
  } else {
    const defaultText = `R345_REPLY sid=${sid} model=${curModel} mode=${curMode} effort=${curEffort} noTools=${isolation.noToolsLocked} msg=${String(userText).slice(0, 100)}`;
    lastAssistantText = defaultText;
    lastWrittenUuid = emitAssistantBlocks([{ type: 'text', text: defaultText }], { parentUuid: lastWrittenUuid });
  }

  out({
    type: 'result',
    subtype: interrupted ? 'interrupted' : 'success',
    is_error: false,
    session_id: sid,
    uuid: crypto.randomUUID(),
    result: lastAssistantText,
    duration_ms: 15,
    num_turns: 1,
    total_cost_usd: 0,
    usage,
  });
  appendLog({ kind: 'turn_done', sid, turn: turnCounter, interrupted, replyPreview: lastAssistantText.slice(0, 200) });

  if (c.exitAfterTurn) {
    process.exit(0);
  }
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
  appendLog({ kind: 'control_req', sid, subtype: req.subtype || null, req });

  if (req.subtype === 'initialize') {
    if (Array.isArray(req.sdkMcpServers)) {
      for (const name of req.sdkMcpServers) {
        if (typeof name === 'string' && name) sdkMcpServersFromInit.add(name);
      }
    }
    const initResp = {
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
    };
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: initResp } });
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
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    handleControlRequest(msg);
    return;
  }
  if (msg.type === 'control_response') {
    handleControlResponse(msg);
    return;
  }
  if (msg.type === 'user') {
    const content = msg.message && msg.message.content;
    const text = typeof content === 'string'
      ? content
      : (Array.isArray(content) ? content.map((b) => (b && b.text) || '').join('') : '');
    queue.push({ text, uuid: msg.uuid || null });
    void pump();
  }
});
rl.on('close', () => {
  rejectAllPendingControlRequests('stdin closed');
  process.exit(0);
});
