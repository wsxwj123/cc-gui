// r358-perm-notimeout-and-subagent-default 纯黑盒验收公共脚手架（零内部模块导入，不 mock 内部层）
// 职责：
// 1. 严格独占端口段 6801–6849，双层硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799
// 2. 系统短路径隔离 HOME / TMPDIR / 工作区（满足 macOS Unix Socket 103 字节路径限制），按记录 PID 精准回收
// 3. 受控假 Claude CLI（stream-json 线协议：Agent/Task/Bash/AskUserQuestion/ExitPlanMode/auto_denial/静默延迟）
// 4. 离线假 cloudflared 与离线假 cua-driver，以及基于 --mcp-config 公开契约启动的真实 ccgui-cu-access stdio 客户端
// 5. 原始 HTTP（含长挂起与主动断连）/ WS / SSE / 公网边缘透明代理原语
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CF_SCRIPT = path.join(__dirname, 'fake-cloudflared.mjs');
export const FAKE_DRIVER_SCRIPT = path.join(__dirname, 'fake-driver.mjs');
const CU_PRELOAD = path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export const PORT_MIN = 6801;
export const PORT_MAX = 6849;

export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows SDK spawn 仅接受原生 .exe，跳过基于 POSIX shim 的假 CLI 用例'
  : false;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const encodeProjectDir = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, '-');

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
  }
});

export function assertSafePort(port, label = 'port', { requireRange = true } = {}) {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 端口应为合法正整数，实际 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁触碰受保护端口 ${n}`);
  if (requireRange) {
    assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 端口必须在 ${PORT_MIN}–${PORT_MAX} 区间内，实际 ${n}`);
  }
  return n;
}

export async function findFreePort(host = '127.0.0.1') {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const offset = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(offset + i) % candidates.length];
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, host, () => s.close(() => resolve(true)));
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`端口段 ${PORT_MIN}–${PORT_MAX} 内无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await Promise.resolve().then(() => fn()).catch(() => null);
    if (val) return val;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

export function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R358_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* 忽略 */ }
  }
}

export function removePid(pid) {
  activeChildPids.delete(pid);
}

function shellSingleQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function writeExecShim(destPath, scriptPath, shimEnv = {}) {
  const lines = ['#!/bin/sh'];
  for (const [k, v] of Object.entries(shimEnv || {})) {
    if (v === undefined || v === null || v === '') continue;
    lines.push(`export ${k}=${shellSingleQuote(v)}`);
  }
  lines.push(`exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(scriptPath)} "$@"`);
  fs.writeFileSync(destPath, `${lines.join('\n')}\n`, { mode: 0o755 });
  fs.chmodSync(destPath, 0o755);
  return destPath;
}

function maybeCreateSandboxProfile(runDir) {
  if (process.platform !== 'darwin') return null;
  try {
    execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const lines = ['(version 1)', '(allow default)'];
  for (const p of PROTECTED_PORTS) {
    lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
  }
  const file = path.join(runDir, 'deny-ports.sb');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* 忽略清理竞态 */ }
}

/** 从 CLI argv 中按公开参数 `--mcp-config` 解析 MCP 服务配置对象。 */
export function parseMcpFromArgv(argv) {
  if (!Array.isArray(argv)) return null;
  let cfg = null;
  for (let i = 0; i < argv.length; i += 1) {
    let raw = null;
    if (argv[i] === '--mcp-config' || argv[i] === '--mcpConfig') raw = argv[i + 1];
    else if (typeof argv[i] === 'string' && argv[i].startsWith('--mcp-config=')) raw = argv[i].slice('--mcp-config='.length);
    if (!raw) continue;
    let text = raw;
    if (!raw.trim().startsWith('{') && fs.existsSync(raw)) {
      try { text = fs.readFileSync(raw, 'utf8'); } catch { text = ''; }
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.mcpServers) cfg = parsed;
    } catch { /* 非 JSON */ }
  }
  return cfg;
}

/** 生成受控假 Claude CLI（遵循 stream-json 协议，支持 Agent/Task/Bash/AskUserQuestion/ExitPlanMode/auto_denial/延迟输出）。 */
function generateFakeCliSource() {
  return `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.R358_CTL_DIR;
const LOG_FILE = path.join(CTL, 'cli.jsonl');
const CFG_FILE = path.join(CTL, 'config.json');
const argv = process.argv.slice(2);

const readJson = (f, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
};
const appendLog = (obj) => {
  try {
    fs.mkdirSync(CTL, { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify({ t: Date.now(), pid: process.pid, ...obj }) + '\\n');
  } catch {}
};
const argOf = (flag) => {
  const i = argv.indexOf(flag);
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1];
  const pref = argv.find((a) => a.startsWith(flag + '='));
  return pref ? pref.slice(flag.length + 1) : undefined;
};
const cfg = () => readJson(CFG_FILE, {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const getClaudeConfigDir = () => {
  const explicit = typeof process.env.CLAUDE_CONFIG_DIR === 'string' ? process.env.CLAUDE_CONFIG_DIR.trim() : '';
  return explicit || path.join(os.homedir(), '.claude');
};

// 1. workspace-trust 子命令
if (argv[0] === 'workspace-trust') {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch {}
  const cj = readJson(path.join(process.env.HOME || process.env.USERPROFILE || '.', '.claude.json'), {});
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
  const ver = cfg().version || '2.1.358 (Claude Code)';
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
if (['mcp', 'plugin', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  appendLog({ kind: 'subcmd', argv });
  process.exit(0);
}

const interactive = argv.includes('--input-format');
const initSidArg = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
let sid = initSidArg;
let curMode = argOf('--permission-mode') || 'default';
const MODEL = argOf('--model') || 'claude-sonnet-4-6';

appendLog({
  kind: 'session_start',
  sid,
  cwd: process.cwd(),
  argv,
  interactive,
  mode: curMode,
  model: MODEL,
});

if (!interactive) {
  const printArg = argOf('-p');
  if (printArg !== undefined) {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R358_PRINT_OK', duration_ms: 5, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 5, output_tokens: 3 } });
  }
  process.exit(0);
}

const homeDir = process.env.HOME || process.env.USERPROFILE || '.';
let flagSettings = {};
let preToolUseMatchers = [];
let interrupted = false;

function loadSettingsRules() {
  const files = [
    path.join(getClaudeConfigDir(), 'settings.json'),
    path.join(process.cwd(), '.claude', 'settings.json'),
    path.join(process.cwd(), '.claude', 'settings.local.json'),
  ];
  const allow = [];
  const deny = [];
  const ask = [];
  for (const f of files) {
    const obj = readJson(f, null);
    if (!obj || typeof obj !== 'object') continue;
    if (Array.isArray(obj.permissions?.allow)) allow.push(...obj.permissions.allow);
    if (Array.isArray(obj.permissions?.deny)) deny.push(...obj.permissions.deny);
    if (Array.isArray(obj.permissions?.ask)) ask.push(...obj.permissions.ask);
  }
  return { allow, deny, ask };
}

function getEffectiveRules() {
  const disk = loadSettingsRules();
  return {
    allow: [...disk.allow, ...(Array.isArray(flagSettings.permissions?.allow) ? flagSettings.permissions.allow : [])],
    deny: [...disk.deny, ...(Array.isArray(flagSettings.permissions?.deny) ? flagSettings.permissions.deny : [])],
    ask: [...disk.ask, ...(Array.isArray(flagSettings.permissions?.ask) ? flagSettings.permissions.ask : [])],
  };
}

const isAgentTool = (name) => name === 'Agent' || name === 'Task';

function matchesPermRule(rule, toolName, toolInput) {
  if (typeof rule !== 'string' || !rule.trim()) return false;
  const trimmed = rule.trim();
  if (trimmed === toolName) return true;
  if ((trimmed === 'Agent' || trimmed === 'Task') && isAgentTool(toolName)) return true;
  const openIdx = trimmed.indexOf('(');
  if (openIdx <= 0 || !trimmed.endsWith(')')) return false;
  const rTool = trimmed.slice(0, openIdx).trim();
  const spec = trimmed.slice(openIdx + 1, -1).trim();
  const toolMatch = rTool === toolName || ((rTool === 'Agent' || rTool === 'Task') && isAgentTool(toolName));
  if (!toolMatch) return false;
  if (spec === '*' || spec === '*:*' || spec === '') return true;
  if (isAgentTool(toolName)) {
    const st = String(toolInput?.subagent_type || '').trim();
    if (spec.endsWith(':*')) {
      const pref = spec.slice(0, -2);
      return pref === '*' || st.toLowerCase() === pref.toLowerCase();
    }
    return st.toLowerCase() === spec.toLowerCase();
  }
  if (toolName === 'Bash') {
    const cmd = String(toolInput?.command || '').trim();
    if (spec.endsWith(':*')) return cmd.startsWith(spec.slice(0, -2));
    return cmd === spec;
  }
  return false;
}

const matchesAnyRule = (rules, toolName, toolInput) => rules.some((r) => matchesPermRule(r, toolName, toolInput));

function matcherMatchesTool(matcher, toolName) {
  if (!matcher || matcher === '*') return true;
  try {
    return new RegExp('^(' + matcher + ')$').test(toolName) || new RegExp(matcher).test(toolName);
  } catch {
    return matcher === toolName;
  }
}

const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const pendingHostReqs = new Map();

function askHost(request, timeoutMs = 120_000) {
  const reqId = 'r358_' + crypto.randomBytes(5).toString('hex');
  out({ type: 'control_request', request_id: reqId, request });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHostReqs.delete(reqId);
      appendLog({ kind: 'host_req_timeout', sid, subtype: request.subtype, request });
      resolve(null);
    }, timeoutMs);
    pendingHostReqs.set(reqId, (resp) => {
      clearTimeout(timer);
      appendLog({ kind: 'host_response', sid, subtype: request.subtype, request, response: resp });
      resolve(resp);
    });
  });
}

async function runPreToolUseHooks(toolName, toolInput, toolUseId, agentId) {
  const results = [];
  let effectiveInput = { ...(toolInput || {}) };
  for (const m of preToolUseMatchers) {
    if (!matcherMatchesTool(m.matcher, toolName)) continue;
    for (const cbId of (m.hookCallbackIds || [])) {
      const hookInput = {
        hook_event_name: 'PreToolUse',
        tool_name: toolName,
        tool_input: effectiveInput,
        tool_use_id: toolUseId,
        session_id: sid,
        cwd: process.cwd(),
        permission_mode: curMode,
        ...(agentId ? { agent_id: agentId } : {}),
      };
      const resp = await askHost({
        subtype: 'hook_callback',
        callback_id: cbId,
        tool_use_id: toolUseId,
        input: hookInput,
      }, 120_000);
      if (!resp) {
        results.push({ cbId, decision: 'deny', reason: 'Hook interrupted or timed out', raw: null });
        continue;
      }
      const outObj = resp.response || {};
      const hso = outObj.hookSpecificOutput || {};
      if (hso.updatedInput && typeof hso.updatedInput === 'object') {
        effectiveInput = hso.updatedInput;
      }
      let decision = hso.permissionDecision || null;
      let reason = hso.permissionDecisionReason || outObj.reason || outObj.stopReason || null;
      if (!decision && outObj.decision === 'block') decision = 'deny';
      if (!decision && outObj.continue === false) decision = 'deny';
      results.push({ cbId, decision, reason, updatedInput: hso.updatedInput || null, raw: outObj });
    }
  }
  appendLog({ kind: 'pre_tool_use_hooks', sid, toolName, toolUseId, effectiveInput, results });
  if (results.some((r) => r.decision === 'deny')) {
    const hit = results.find((r) => r.decision === 'deny');
    return { decision: 'deny', reason: hit.reason, effectiveInput };
  }
  if (results.some((r) => r.decision === 'ask')) {
    const hit = results.find((r) => r.decision === 'ask');
    return { decision: 'ask', reason: hit.reason, effectiveInput };
  }
  if (results.some((r) => r.decision === 'allow')) {
    const hit = results.find((r) => r.decision === 'allow');
    return { decision: 'allow', reason: hit.reason, effectiveInput };
  }
  return { decision: null, reason: null, effectiveInput };
}

function emitAssistant(content, stopReason = 'end_turn', parentToolUseId = null) {
  out({
    type: 'assistant',
    session_id: sid,
    uuid: crypto.randomUUID(),
    parent_tool_use_id: parentToolUseId,
    message: {
      id: 'msg_r358_' + crypto.randomBytes(4).toString('hex'),
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content,
      stop_reason: stopReason,
      usage,
    },
  });
}

function emitToolResult(toolUseId, content, isError = false, parentToolUseId = null) {
  out({
    type: 'user',
    session_id: sid,
    uuid: crypto.randomUUID(),
    parent_tool_use_id: parentToolUseId,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: Boolean(isError) }],
    },
  });
}

function writeTranscriptUser(text) {
  try {
    const proj = path.join(homeDir, '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(proj, { recursive: true });
    const f = path.join(proj, sid + '.jsonl');
    const base = { isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', cwd: process.cwd(), sessionId: sid, version: '2.1.358', gitBranch: '', timestamp: new Date().toISOString() };
    if (!fs.existsSync(f)) fs.appendFileSync(f, JSON.stringify({ type: 'summary', summary: String(text).slice(0, 40), leafUuid: crypto.randomUUID() }) + '\\n');
    fs.appendFileSync(f, JSON.stringify({ ...base, type: 'user', uuid: crypto.randomUUID(), parentUuid: null, message: { role: 'user', content: text } }) + '\\n');
  } catch {}
}

async function executeApprovedTool(t, id, name, effectiveInput, parentToolUseId) {
  if (t.afterAllowDelayMs && Number(t.afterAllowDelayMs) > 0) {
    await sleep(Number(t.afterAllowDelayMs));
  }
  if (isAgentTool(name)) {
    const taskId = 'task_r358_' + crypto.randomBytes(4).toString('hex');
    appendLog({ kind: 'subagent_started', sid, toolUseId: id, toolName: name, taskId, input: effectiveInput });
    out({
      type: 'system',
      subtype: 'task_started',
      task_id: taskId,
      tool_use_id: id,
      description: String(effectiveInput?.description || ''),
      subagent_type: String(effectiveInput?.subagent_type || 'general-purpose'),
      task_type: 'local_agent',
      session_id: sid,
      uuid: crypto.randomUUID(),
    });
    const okText = t.okOutput || ('SUBAGENT_OK:' + String(effectiveInput?.description || 'done'));
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, outcome: 'executed' });
    return { toolUseId: id, isError: false, content: okText, parentToolUseId };
  }
  appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, outcome: 'executed' });
  return { toolUseId: id, isError: false, content: t.okOutput || ('TOOL_OK:' + name), parentToolUseId };
}

async function evaluateTool(t, { emitToolUseBlock = true } = {}) {
  const id = t.id || ('toolu_r358_' + crypto.randomBytes(4).toString('hex'));
  const name = t.name;
  const origInput = t.input || {};
  const parentToolUseId = t.parentToolUseId || null;
  const agentId = t.agentId || undefined;

  if (emitToolUseBlock) {
    emitAssistant([{ type: 'tool_use', id, name, input: origInput }], 'tool_use', parentToolUseId);
  }

  const hookRes = t.skipHooks ? { decision: null, reason: null, effectiveInput: origInput } : await runPreToolUseHooks(name, origInput, id, agentId);
  let effectiveInput = hookRes.effectiveInput || origInput;

  const rules = getEffectiveRules();
  if (matchesAnyRule(rules.deny, name, effectiveInput) || matchesAnyRule(rules.deny, name, origInput)) {
    const msg = 'Permission to use ' + name + ' has been denied by permissions.deny rule.';
    out({
      type: 'system', subtype: 'permission_denied', tool_name: name, tool_use_id: id,
      decision_reason_type: 'rule', decision_reason: 'Matched permissions.deny rule', message: msg,
      session_id: sid, uuid: crypto.randomUUID(),
    });
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, outcome: 'denied_by_rule' });
    return { toolUseId: id, isError: true, content: msg, parentToolUseId };
  }

  if (hookRes.decision === 'deny') {
    const msg = hookRes.reason || 'Denied by PreToolUse hook';
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, outcome: 'denied_by_hook', reason: msg });
    return { toolUseId: id, isError: true, content: msg, parentToolUseId };
  }

  const alwaysPromptTool = name === 'AskUserQuestion' || name === 'ExitPlanMode';
  const mustAskViaCanUseTool =
    hookRes.decision === 'ask'
    || alwaysPromptTool
    || (hookRes.decision === null && matchesAnyRule(rules.ask, name, effectiveInput))
    || (hookRes.decision === null && !isAgentTool(name) && curMode === 'default' && !matchesAnyRule(rules.allow, name, effectiveInput));

  if (mustAskViaCanUseTool) {
    if (curMode === 'dontAsk') {
      const msg = 'Permission denied automatically in dontAsk mode.';
      appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, outcome: 'denied_by_dont_ask', reason: msg });
      return { toolUseId: id, isError: true, content: msg, parentToolUseId };
    }
    const resp = await askHost({
      subtype: 'can_use_tool',
      tool_name: name,
      input: effectiveInput,
      tool_use_id: id,
      ...(agentId ? { agent_id: agentId } : {}),
      decision_reason_type: hookRes.decision === 'ask' ? 'hook' : 'rule',
      decision_reason: hookRes.reason || 'Tool requires user confirmation',
      permission_suggestions: [],
    }, Number(t.timeoutMs) || 120_000);

    const payload = resp?.response || {};
    if (payload.behavior === 'allow') {
      if (payload.updatedInput && typeof payload.updatedInput === 'object') {
        effectiveInput = payload.updatedInput;
      }
      return executeApprovedTool(t, id, name, effectiveInput, parentToolUseId);
    }
    const denyMsg = payload.message || 'User denied tool execution';
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, outcome: 'denied_by_user', reason: denyMsg });
    return { toolUseId: id, isError: true, content: denyMsg, parentToolUseId };
  }

  return executeApprovedTool(t, id, name, effectiveInput, parentToolUseId);
}

async function evaluateAutoDenial(t, turnDenials, { emitToolUseBlock = true } = {}) {
  const id = t.id || ('toolu_r358_ad_' + crypto.randomBytes(4).toString('hex'));
  const name = t.name || 'Bash';
  const input = t.input || {};
  if (emitToolUseBlock) {
    emitAssistant([{ type: 'tool_use', id, name, input }], 'tool_use', null);
  }
  const reason = t.decisionReason || 'Blocked by auto mode classifier';
  const msg = t.message || ('Permission for this action was denied by the Claude Code auto mode classifier. Reason: ' + reason + '.');
  out({
    type: 'system',
    subtype: 'permission_denied',
    tool_name: name,
    tool_use_id: id,
    decision_reason_type: 'classifier',
    decision_reason: reason,
    message: msg,
    session_id: sid,
    uuid: crypto.randomUUID(),
  });
  turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input });
  appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, outcome: 'denied_by_classifier' });
  return { toolUseId: id, isError: true, content: msg, parentToolUseId: null };
}

async function runSteps(steps, turnDenials) {
  for (const s of steps || []) {
    if (interrupted) break;
    if (typeof s.say === 'string') {
      emitAssistant([{ type: 'text', text: s.say }]);
    } else if (s.emitTaskMarker) {
      const mid = s.emitTaskMarker.id || ('toolu_r358_task_' + crypto.randomBytes(4).toString('hex'));
      emitAssistant([{
        type: 'tool_use',
        id: mid,
        name: 'Task',
        input: s.emitTaskMarker.input || { subagent_type: 'general-purpose', description: '子代理阶段', prompt: '执行子任务' },
      }], 'tool_use', null);
    } else if (s.toolCall) {
      const res = await evaluateTool(s.toolCall, { emitToolUseBlock: true });
      emitToolResult(res.toolUseId, res.content, res.isError, res.parentToolUseId);
      if (s.echoOutcome) {
        emitAssistant([{ type: 'text', text: (res.isError ? 'OUTCOME_ERR:' : 'OUTCOME_OK:') + res.content }]);
      }
    } else if (Array.isArray(s.parallelTools)) {
      const items = s.parallelTools.map((t) => ({ ...t, id: t.id || ('toolu_r358_' + crypto.randomBytes(4).toString('hex')) }));
      emitAssistant(items.map((t) => ({ type: 'tool_use', id: t.id, name: t.name, input: t.input || {} })), 'tool_use', null);
      const results = await Promise.all(items.map((t) => evaluateTool(t, { emitToolUseBlock: false })));
      out({
        type: 'user',
        session_id: sid,
        uuid: crypto.randomUUID(),
        parent_tool_use_id: null,
        message: { role: 'user', content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.toolUseId, content: r.content, is_error: Boolean(r.isError) })) },
      });
    } else if (s.autoDeny) {
      const res = await evaluateAutoDenial(s.autoDeny, turnDenials, { emitToolUseBlock: true });
      emitToolResult(res.toolUseId, res.content, res.isError, null);
    } else if (Array.isArray(s.autoDenyBatch)) {
      const items = s.autoDenyBatch.map((t) => ({ ...t, id: t.id || ('toolu_r358_ad_' + crypto.randomBytes(4).toString('hex')) }));
      emitAssistant(items.map((t) => ({ type: 'tool_use', id: t.id, name: t.name || 'Bash', input: t.input || {} })), 'tool_use', null);
      const results = [];
      for (const t of items) {
        results.push(await evaluateAutoDenial(t, turnDenials, { emitToolUseBlock: false }));
      }
      out({
        type: 'user',
        session_id: sid,
        uuid: crypto.randomUUID(),
        parent_tool_use_id: null,
        message: { role: 'user', content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.toolUseId, content: r.content, is_error: Boolean(r.isError) })) },
      });
    } else if (s.sleep) {
      await sleep(Number(s.sleep) || 0);
    } else if (s.waitFile) {
      const target = path.join(CTL, s.waitFile);
      const t0 = Date.now();
      const maxWait = Number(s.timeoutMs) || 60_000;
      while (!interrupted && !fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(40);
    } else if (s.touchFile) {
      try { fs.writeFileSync(path.join(CTL, s.touchFile), String(process.pid)); } catch {}
    } else if (typeof s.exit === 'number') {
      process.exit(s.exit);
    }
  }
  return false;
}

const queue = [];
let running = false;
async function runTurn(msgObj) {
  interrupted = false;
  const rawContent = msgObj.message && msgObj.message.content;
  const blocks = Array.isArray(rawContent) ? rawContent : null;
  const text = typeof rawContent === 'string'
    ? rawContent
    : (blocks ? blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('') : '');

  appendLog({ kind: 'user_msg', sid, mode: curMode, text: String(text).slice(0, 300) });
  writeTranscriptUser(text);

  const scriptMatch = /R358_SCRIPT:([A-Za-z0-9_.-]+)/.exec(text);
  const scriptObj = scriptMatch ? readJson(path.join(CTL, 'scripts', scriptMatch[1] + '.json'), null) : null;
  const steps = Array.isArray(scriptObj)
    ? scriptObj
    : (scriptObj && Array.isArray(scriptObj.steps) ? scriptObj.steps : [{ say: 'R358_OK:' + String(text).slice(0, 60) }]);

  out({
    type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL,
    tools: ['Agent', 'Bash', 'Read', 'Write', 'Edit', 'AskUserQuestion', 'ExitPlanMode'],
    mcp_servers: [], permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'], uuid: crypto.randomUUID(),
  });

  const turnDenials = [];
  await runSteps(steps, turnDenials);
  out({
    type: 'result',
    subtype: interrupted ? 'error_during_execution' : 'success',
    is_error: Boolean(interrupted),
    session_id: sid,
    uuid: crypto.randomUUID(),
    result: interrupted ? 'Interrupted' : 'R358_DONE',
    duration_ms: 10,
    num_turns: 1,
    total_cost_usd: 0,
    usage,
    ...(turnDenials.length ? { permission_denials: turnDenials } : {}),
  });
  if (scriptObj && typeof scriptObj.exitAfterResultMs === 'number') {
    await sleep(scriptObj.exitAfterResultMs);
    process.exit(0);
  }
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      await runTurn(queue.shift());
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

  if (msg.type === 'control_response') {
    const rid = msg.response && msg.response.request_id;
    const fn = rid && pendingHostReqs.get(rid);
    if (fn) { pendingHostReqs.delete(rid); fn(msg.response); }
    return;
  }

  if (msg.type === 'control_request') {
    const req = msg.request || {};
    if (req.subtype === 'initialize') {
      preToolUseMatchers = Array.isArray(req.hooks?.PreToolUse) ? req.hooks.PreToolUse : [];
      appendLog({
        kind: 'initialize',
        sid,
        hasPreToolUseHook: preToolUseMatchers.length > 0,
        mcpServers: req.mcpServers || req.mcp_servers || null,
        initReq: req,
      });
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            commands: [],
            output_style: 'default',
            available_output_styles: ['default'],
            claude_code_version: String(cfg().version || '2.1.358').split(' ')[0],
            current_permission_mode: curMode,
            settings_applied: true,
            mcp_servers_applied: true,
          },
        },
      });
      return;
    }
    if (req.subtype === 'apply_flag_settings') {
      flagSettings = { ...flagSettings, ...(req.settings || {}) };
      appendLog({ kind: 'apply_flag_settings', sid, settings: req.settings || {} });
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      return;
    }
    if (req.subtype === 'set_permission_mode') {
      curMode = req.mode;
      appendLog({ kind: 'perm_switch', sid, mode: curMode });
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: curMode } } });
      return;
    }
    if (req.subtype === 'interrupt') {
      interrupted = true;
      appendLog({ kind: 'interrupt', sid });
      for (const [rid, fn] of pendingHostReqs.entries()) {
        pendingHostReqs.delete(rid);
        try { fn(null); } catch {}
      }
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      return;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }

  if (msg.type === 'user') {
    queue.push(msg);
    void pump();
  }
});
rl.on('close', () => process.exit(0));
`;
}

/** 原始 HTTP 请求（完整保留自定义 Host / Origin / Cookie / CF-* 头）。 */
export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 20_000,
} = {}) {
  assertSafePort(port, 'httpRaw 目标端口', { requireRange: true });
  const payload = body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const reqHeaders = { Connection: 'close', ...headers };
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payload.length);
    }
    const req = http.request({
      host: target,
      port,
      agent: false,
      method,
      path: reqPath,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json, body: json });
      });
      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy(new Error(`HTTP 请求 ${target}:${port}${reqPath} 超时 (${timeoutMs}ms)`));
      reject(new Error(`HTTP 请求 ${target}:${port}${reqPath} 超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    if (payload !== null) req.end(payload);
    else req.end();
  });
}

/** 发起一个可长挂起且支持主动销毁 TCP 连接的原始 HTTP 请求，返回句柄 { promise, settled, abort() }。 */
export function openHangingRequest(port, {
  method = 'POST',
  path: reqPath,
  body,
  headers = {},
} = {}) {
  assertSafePort(port, 'openHangingRequest 目标端口', { requireRange: true });
  const payload = body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  const reqHeaders = { Connection: 'close', ...headers };
  if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
    reqHeaders['Content-Type'] = 'application/json';
  }
  if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    reqHeaders['Content-Length'] = String(payload.length);
  }
  let isSettled = false;
  let resultVal = null;
  let errorVal = null;
  let reqObj = null;

  const promise = new Promise((resolve) => {
    reqObj = http.request({
      host: '127.0.0.1',
      port,
      agent: false,
      method,
      path: reqPath,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (isSettled) return;
        isSettled = true;
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resultVal = { ok: true, status: res.statusCode, headers: res.headers, text, json, body: json };
        resolve(resultVal);
      });
      res.on('close', () => {
        if (isSettled) return;
        isSettled = true;
        errorVal = new Error('response closed prematurely');
        resolve({ ok: false, aborted: true, error: errorVal.message });
      });
      res.on('error', (err) => {
        if (isSettled) return;
        isSettled = true;
        errorVal = err;
        resolve({ ok: false, aborted: true, error: String(err?.message || err) });
      });
    });
    reqObj.on('error', (err) => {
      if (isSettled) return;
      isSettled = true;
      errorVal = err;
      resolve({ ok: false, aborted: true, error: String(err?.message || err) });
    });
    if (payload !== null) reqObj.end(payload);
    else reqObj.end();
  });

  return {
    promise,
    get settled() { return isSettled; },
    get result() { return resultVal; },
    get error() { return errorVal; },
    abort() {
      try { reqObj?.socket?.destroy(); } catch { /* 忽略 */ }
      try { reqObj?.destroy(); } catch { /* 忽略 */ }
    },
  };
}

/** 根据 CLI `--mcp-config` 公开注入项启动真实 `ccgui-cu-access` stdio MCP 客户端。 */
export function startCuAccessMcpClient(mcpServerDef, { home } = {}) {
  assert.ok(mcpServerDef && mcpServerDef.command, `无效的 ccgui-cu-access MCP 配置: ${JSON.stringify(mcpServerDef)}`);
  const child = spawn(mcpServerDef.command, Array.isArray(mcpServerDef.args) ? mcpServerDef.args : [], {
    env: {
      ...process.env,
      ...(home ? { HOME: home, USERPROFILE: home } : {}),
      ...(mcpServerDef.env || {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  recordPid('ccgui-cu-access', child.pid);

  let buf = '';
  let seq = 0;
  let stderr = '';
  const stdoutMessages = [];
  const pending = new Map();
  let exitedInfo = null;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      removePid(child.pid);
      exitedInfo = { code, signal };
      resolve(exitedInfo);
    });
  });

  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
  child.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      stdoutMessages.push(msg);
      const key = `${typeof msg.id}:${String(msg.id)}`;
      if (msg.id !== undefined && pending.has(key)) {
        const entry = pending.get(key);
        clearTimeout(entry.timer);
        pending.delete(key);
        entry.resolve(msg);
      }
    }
  });

  function sendRaw(obj) {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  function rpc(method, params, { id, timeoutMs = 30_000 } = {}) {
    const reqId = id !== undefined ? id : (++seq);
    const key = `${typeof reqId}:${String(reqId)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(key);
        reject(new Error(`ccgui-cu-access ${method} (id=${JSON.stringify(reqId)}) 超时; stderr=${stderr.slice(-400)}`));
      }, timeoutMs);
      pending.set(key, { resolve, timer });
      sendRaw({ jsonrpc: '2.0', id: reqId, method, params });
    });
  }

  return {
    child,
    pid: child.pid,
    stdoutMessages,
    get stderr() { return stderr; },
    get exited() { return exitedInfo; },
    sendRaw,
    rpc,
    async initialize() {
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r358', version: '1.0' } });
      sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
    },
    async listTools() {
      const r = await rpc('tools/list', {});
      return r.result?.tools || [];
    },
    startToolCall(name, args, { id } = {}) {
      const reqId = id !== undefined ? id : (++seq);
      const key = `${typeof reqId}:${String(reqId)}`;
      let resolved = null;
      const promise = new Promise((resolve) => {
        pending.set(key, {
          timer: null,
          resolve: (m) => { resolved = m; resolve(m); },
        });
        sendRaw({ jsonrpc: '2.0', id: reqId, method: 'tools/call', params: { name, arguments: args } });
      });
      return { id: reqId, promise, get resolved() { return resolved; } };
    },
    async callTool(name, args, { id, timeoutMs = 30_000 } = {}) {
      const r = await rpc('tools/call', { name, arguments: args }, { id, timeoutMs });
      return r.result || r.error || r;
    },
    sendCancelled(params) {
      sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', ...(params !== undefined ? { params } : {}) });
    },
    endStdin() {
      try { child.stdin.end(); } catch { /* 忽略 */ }
    },
    async waitExit(timeoutMs = 5_000) {
      if (exitedInfo) return exitedInfo;
      return Promise.race([exitPromise, sleep(timeoutMs).then(() => null)]);
    },
    close() {
      for (const [, entry] of pending) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      pending.clear();
      try { child.stdin.end(); } catch { /* 忽略 */ }
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
      }
    },
  };
}

/** 构造模拟 Cloudflare 边缘隧道请求头 */
export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.58',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r358-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': ua,
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  return { ...h, ...extra };
}

export function parseAuthSetCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return { raw: '', pair: null };
  const first = (line.split(';')[0] || '').trim();
  return { raw: line, pair: first || null };
}

export async function tunnelLogin(port, hostname, password, opts = {}) {
  const res = await httpRaw(port, {
    method: 'POST',
    path: '/api/login',
    body: { password },
    headers: { 'Content-Type': 'application/json', ...tunnelHeaders(hostname, opts) },
  });
  return { ...res, cookie: parseAuthSetCookie(res.headers) };
}

export async function setStrongTunnelPassword(inst, password = 'R358!TunnelPass#2026') {
  const r = await inst.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
  assert.equal(r.status, 200, `设置隧道强口令应返 200，实际 ${r.status}: ${r.text}`);
  assert.equal(r.body?.ok, true);
  return password;
}

/** 本地透明边缘转发器（用于 Playwright 浏览器模拟通过公网托管隧道访问）。 */
export async function startTunnelEdgeProxy(srvPort, getMeta) {
  assertSafePort(srvPort, 'edgeProxy 目标端口', { requireRange: true });
  const port = await findFreePort('127.0.0.1');
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const meta = typeof getMeta === 'function' ? getMeta() : getMeta;
    const hostname = meta.hostname;
    const fwdHeaders = { ...req.headers };
    fwdHeaders.host = hostname;
    fwdHeaders['cf-ray'] = `r358-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
    fwdHeaders['cf-connecting-ip'] = meta.cfIp || '203.0.113.88';
    fwdHeaders['cf-visitor'] = JSON.stringify({ scheme: meta.scheme || 'https' });
    if (fwdHeaders.origin) fwdHeaders.origin = `https://${hostname}`;
    if (fwdHeaders.referer) fwdHeaders.referer = fwdHeaders.referer.replace(/^https?:\/\/[^/]+/, `https://${hostname}`);
    delete fwdHeaders['accept-encoding'];

    const up = http.request({
      host: '127.0.0.1',
      port: srvPort,
      method: req.method,
      path: req.url,
      headers: fwdHeaders,
    }, (upRes) => {
      const outHeaders = { ...upRes.headers };
      if (outHeaders['set-cookie']) {
        const list = Array.isArray(outHeaders['set-cookie']) ? outHeaders['set-cookie'] : [outHeaders['set-cookie']];
        outHeaders['set-cookie'] = list.map((c) => c.replace(/;\s*Secure\b/gi, ''));
      }
      res.writeHead(upRes.statusCode || 502, outHeaders);
      upRes.pipe(res);
    });
    up.on('error', () => {
      try { res.writeHead(502); res.end('edge proxy error'); } catch { /* 忽略 */ }
    });
    req.pipe(up);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    const meta = typeof getMeta === 'function' ? getMeta() : getMeta;
    const hostname = meta.hostname;
    const upstream = net.connect(srvPort, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const hdrs = { ...req.headers };
      hdrs.host = hostname;
      hdrs['cf-ray'] = `r358-edge-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
      hdrs['cf-connecting-ip'] = meta.cfIp || '203.0.113.88';
      hdrs['cf-visitor'] = JSON.stringify({ scheme: meta.scheme || 'https' });
      hdrs.origin = `https://${hostname}`;
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) lines.push(`${k}: ${v}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(clientSocket);
    sockets.add(upstream);
    const drop = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
      try { upstream.destroy(); } catch { /* 忽略 */ }
      try { clientSocket.destroy(); } catch { /* 忽略 */ }
    };
    upstream.on('error', drop);
    clientSocket.on('error', drop);
    upstream.on('close', drop);
    clientSocket.on('close', drop);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    port,
    baseURL: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of sockets) {
        try { s.destroy(); } catch { /* 忽略 */ }
      }
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}

/** 创建隔离实例：短路径临时 HOME、受控假 CLI、离线假 cloudflared、离线假 cua-driver，启动真实 server/index.js。 */
export async function createIsolatedServer(tag, {
  existingRunDir = null,
  cliConfig = {},
  extraEnv = {},
  initialSettings = { model: 'claude-sonnet-4-6', env: {} },
  initialPrefsRaw = undefined,
  omitPrefsFile = false,
  enableFakeCloudflared = true,
  enableFakeDriver = true,
} = {}) {
  if (process.platform === 'win32') {
    throw new Error(WIN_SDK_FAKE_CLI_SKIP);
  }
  const ownsDir = !existingRunDir;
  const rootEnv = process.env.R358_RUN_ROOT;
  const shortBase = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const shortTag = String(tag || 'i').replace(/[^a-z0-9]/gi, '').slice(0, 6) || 'i';
  const runDir = existingRunDir
    ? fs.realpathSync(existingRunDir)
    : fs.realpathSync(fs.mkdtempSync(path.join(shortBase, `r${shortTag}-`)));
  const home = path.join(runDir, 'h');
  const tmpDir = path.join(runDir, 't');
  const ctl = path.join(runDir, 'c');
  const binDir = path.join(runDir, 'b');
  const ws = path.join(home, 'ws', 'r358-project');
  const guiDir = path.join(home, '.claude-gui');
  const prefsPath = path.join(guiDir, 'prefs.json');
  const settingsPath = path.join(home, '.claude', 'settings.json');
  const driverLogPath = path.join(runDir, 'driver.jsonl');

  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(guiDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(ctl, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  if (ownsDir) {
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
      hasCompletedOnboarding: true,
      mcpServers: {},
      projects: { [ws]: { hasTrustDialogAccepted: true } },
    }, null, 2));
    fs.writeFileSync(path.join(guiDir, 'workspace-trust.json'), JSON.stringify({
      ccGui: [ws],
    }, null, 2));

    fs.writeFileSync(settingsPath, JSON.stringify(initialSettings, null, 2));

    if (initialPrefsRaw !== undefined) {
      fs.writeFileSync(prefsPath, initialPrefsRaw, 'utf8');
    } else if (!omitPrefsFile) {
      let ver = '0.0.0';
      try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch {}
      fs.writeFileSync(prefsPath, `${JSON.stringify({ releaseNotesSeen: ver })}\n`, 'utf8');
    }

    fs.writeFileSync(path.join(guiDir, 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);

    const fakeCliMjs = path.join(binDir, 'fake-claude.mjs');
    fs.writeFileSync(fakeCliMjs, generateFakeCliSource(), 'utf8');
    const cliShim = writeExecShim(path.join(binDir, 'claude'), fakeCliMjs, {
      R358_CTL_DIR: ctl,
    });
    fs.writeFileSync(path.join(guiDir, 'claude-bin.json'), JSON.stringify({ path: cliShim }, null, 2));
    fs.writeFileSync(path.join(ctl, 'config.json'), JSON.stringify({
      version: '2.1.358 (Claude Code)',
      ...cliConfig,
    }, null, 2));
  }

  const cfStatePath = path.join(runDir, 'fake-cf-state.json');
  const cfPidsPath = path.join(runDir, 'fake-cf-pids.log');
  if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ slug: `r358-${shortTag}` }));
  if (!fs.existsSync(cfPidsPath)) fs.writeFileSync(cfPidsPath, '');
  if (enableFakeCloudflared) {
    writeExecShim(path.join(binDir, 'cloudflared'), FAKE_CF_SCRIPT, {
      R358_FAKE_CF_STATE: cfStatePath,
      R358_FAKE_CF_PIDS: cfPidsPath,
      ...(process.env.R358_PIDFILE ? { R358_PIDFILE: process.env.R358_PIDFILE } : {}),
    });
  }

  let driverShim = null;
  if (enableFakeDriver) {
    driverShim = writeExecShim(path.join(binDir, 'cua-driver'), FAKE_DRIVER_SCRIPT, {
      R358_FAKE_DRIVER_LOG: driverLogPath,
      ...(process.env.R358_PIDFILE ? { R358_PIDFILE: process.env.R358_PIDFILE } : {}),
    });
  }

  const port = await findFreePort();
  const oaProxyPort = await findFreePort();
  const anProxyPort = await findFreePort();
  const gmProxyPort = await findFreePort();

  const env = { ...process.env };
  const inheritedPath = env.PATH || '/usr/bin:/bin';
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|node_extra_ca_certs|cgui_|ccgui_|cua_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token)/i.test(k)) {
      delete env[k];
    }
  }
  Object.assign(env, {
    PATH: `${binDir}:${inheritedPath}`,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CU_TEST_HOME: home,
    CLAUDE_CONFIG_DIR: '',
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    OPENAI_PROXY_PORT: String(oaProxyPort),
    ANTHROPIC_PROXY_PORT: String(anProxyPort),
    CGUI_GEMINI_PROXY_PORT: String(gmProxyPort),
    CGUI_NO_OPEN: '1',
    CGUI_OPEN_BROWSER: '0',
    CGUI_DISABLE_FILE_WATCHER: '1',
    DISABLE_AUTOUPDATER: '1',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    R358_CTL_DIR: ctl,
    ...(driverShim ? { CCGUI_CUA_DRIVER: driverShim } : {}),
    ...extraEnv,
  });

  const nodeArgs = fs.existsSync(CU_PRELOAD)
    ? ['--import', pathToFileURL(CU_PRELOAD).href, SERVER_ENTRY]
    : [SERVER_ENTRY];
  const sbProfile = maybeCreateSandboxProfile(runDir);
  const cmd = sbProfile ? '/usr/bin/sandbox-exec' : process.execPath;
  const args = sbProfile ? ['-f', sbProfile, process.execPath, ...nodeArgs] : nodeArgs;

  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');
  const child = spawn(cmd, args, {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
  });
  recordPid(`server-${port}`, child.pid);

  const base = `http://127.0.0.1:${port}`;
  const ready = await waitFor(async () => {
    if (child.exitCode !== null) return null;
    try {
      const r = await httpRaw(port, { method: 'GET', path: '/api/health', timeoutMs: 1200 });
      return r.status === 200 ? true : null;
    } catch { return null; }
  }, 25_000, 120);

  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-2000); } catch {}
    try { child.kill('SIGKILL'); } catch {}
    removePid(child.pid);
    try { fs.closeSync(logFd); } catch {}
    releasePort(port);
    releasePort(oaProxyPort);
    releasePort(anProxyPort);
    releasePort(gmProxyPort);
    if (ownsDir) rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (:${port}, exit=${child.exitCode}): ${tail}`);
  }

  const inst = {
    runDir,
    home,
    tmpDir,
    ctl,
    ws,
    guiDir,
    prefsPath,
    settingsPath,
    cuRuntimeDir: path.join(guiDir, 'cu-runtime'),
    cuGrantsPath: path.join(guiDir, 'cu-runtime', 'grants.json'),
    port,
    oaProxyPort,
    anProxyPort,
    gmProxyPort,
    base,
    baseURL: base,
    pid: child.pid,
    child,

    setFakeCfState(next) {
      fs.writeFileSync(cfStatePath, JSON.stringify(next || {}, null, 2));
    },

    writeScript(name, def) {
      const dir = path.join(ctl, 'scripts');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(def, null, 2));
    },

    touchCtl(relName) {
      const target = path.join(ctl, relName);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(Date.now()));
    },

    readCliLogs() {
      const f = path.join(ctl, 'cli.jsonl');
      if (!fs.existsSync(f)) return [];
      return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    },

    readLogs() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
    },

    seedSession(sid, title, { cwd = ws, replyText = `历史消息 ${title}`, model = 'claude-sonnet-4-6' } = {}) {
      let realCwd = cwd;
      try { realCwd = fs.realpathSync(cwd); } catch { /* 忽略 */ }
      const projDir = path.join(home, '.claude', 'projects', encodeProjectDir(realCwd));
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), JSON.stringify({ cwd: realCwd, addedAt: Date.now() }) + '\n');
      const uId = `u-${sid}`;
      const aId = `a-${sid}`;
      const baseRec = { sessionId: sid, cwd: realCwd, version: '2.1.358', userType: 'external', isSidechain: false };
      const lines = [
        { type: 'summary', summary: title, leafUuid: aId },
        { type: 'custom-title', customTitle: title, sessionId: sid },
        { ...baseRec, parentUuid: null, type: 'user', uuid: uId, timestamp: new Date(Date.now() - 60_000).toISOString(), message: { role: 'user', content: title } },
        {
          ...baseRec,
          parentUuid: uId,
          type: 'assistant',
          uuid: aId,
          timestamp: new Date(Date.now() - 55_000).toISOString(),
          message: {
            id: `msg-${sid}`,
            type: 'message',
            role: 'assistant',
            model,
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: replyText }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
      ];
      fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      return { sid, title, cwd, projDir, model };
    },

    api(method, reqPath, body, { headers = {}, timeoutMs = 25_000 } = {}) {
      return httpRaw(port, {
        method,
        path: reqPath,
        body,
        timeoutMs,
        headers: {
          ...(body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
            ? { 'Content-Type': 'application/json' }
            : {}),
          ...headers,
        },
      });
    },

    async deleteSession(sid) {
      let hash = encodeProjectDir(ws);
      const projs = await inst.api('GET', '/api/projects');
      if (projs.status === 200 && Array.isArray(projs.body)) {
        const hit = projs.body.find((p) => p.path === ws || p.name === path.basename(ws));
        if (hit?.hash) hash = hit.hash;
      }
      return inst.api('DELETE', `/api/sessions/${encodeURIComponent(sid)}?projectHash=${encodeURIComponent(hash)}`);
    },

    async getPendingPermissions() {
      const res = await inst.api('GET', '/api/permissions/pending');
      assert.equal(res.status, 200, `GET /api/permissions/pending 应返 200，实际 ${res.status}: ${res.text}`);
      return Array.isArray(res.body) ? res.body : (Array.isArray(res.body?.items) ? res.body.items : []);
    },

    async respondPermission(id, body, { nonce, useHeader = true, headers = {} } = {}) {
      const reqHeaders = { ...headers };
      const payload = { ...body };
      if (nonce !== undefined) {
        if (useHeader) reqHeaders['X-CGUI-Nonce'] = nonce;
        else payload.nonce = nonce;
      }
      return inst.api('POST', `/api/permissions/respond/${encodeURIComponent(id)}`, payload, { headers: reqHeaders });
    },

    /** 启用电脑操控并返回 WebSocket grant token（用于批准 session/always）。 */
    async enableComputerUse() {
      const ws = await inst.openWs();
      let grantToken = null;
      try {
        const gtEv = await ws.waitMsg((m) => m?.type === 'cu:grant-token' && typeof m.token === 'string', 8_000);
        grantToken = gtEv?.token || null;
      } finally {
        ws.close();
      }
      const headers = grantToken ? { 'X-CGUI-Grant-Token': grantToken } : {};
      const en = await inst.api('POST', '/api/computer-use/enable', { enabled: true }, { headers });
      assert.equal(en.status, 200, `启用电脑操控应返 200，实际 ${en.status}: ${en.text}`);
      return { grantToken, enableRes: en.body };
    },

    /** 启动带电脑操控注入的会话，从假 CLI 启动参数 `--mcp-config` 或 `initialize` 控制帧公开解析 `ccgui-cu-access` 配置。 */
    async startCuSession(sid = crypto.randomUUID(), { scriptName = null, permissionMode = 'default', prompt = 'R358 CU session' } = {}) {
      const finalPrompt = scriptName ? `${prompt} R358_SCRIPT:${scriptName}` : prompt;
      const chat = await inst.api('POST', '/api/chat', {
        sessionId: sid,
        cwd: ws,
        prompt: finalPrompt,
        permissionMode,
      });
      assert.equal(chat.status, 200, `启动电脑操控会话应返 200，实际 ${chat.status}: ${chat.text}`);
      const resolved = await waitFor(() => {
        const logs = inst.readCliLogs().filter((r) => r.sid === sid);
        const startRec = logs.filter((r) => r.kind === 'session_start').pop() || null;
        if (!startRec) return null;
        const fromArgv = parseMcpFromArgv(startRec.argv)?.mcpServers?.['ccgui-cu-access'] || null;
        if (fromArgv?.env?.CCGUI_CU_ACCESS_TOKEN) return { startRec, accessDef: fromArgv };
        const initRec = logs.filter((r) => r.kind === 'initialize').pop() || null;
        const fromInit = initRec?.mcpServers?.['ccgui-cu-access']
          || initRec?.initReq?.mcpServers?.['ccgui-cu-access']
          || initRec?.initReq?.mcp_servers?.['ccgui-cu-access']
          || null;
        if (fromInit?.env?.CCGUI_CU_ACCESS_TOKEN) return { startRec, accessDef: fromInit };
        return null;
      }, 15_000, 50);
      assert.ok(resolved?.accessDef?.env?.CCGUI_CU_ACCESS_TOKEN, `CLI --mcp-config / initialize 应注入 ccgui-cu-access 令牌，CLI 日志: ${JSON.stringify(inst.readCliLogs().filter((r) => r.sid === sid).slice(-4))}`);
      const { startRec, accessDef } = resolved;
      return {
        sid,
        chatPid: chat.body.pid,
        cliPid: startRec.pid,
        accessDef,
        accessToken: accessDef.env.CCGUI_CU_ACCESS_TOKEN,
        accessUrl: accessDef.env.CCGUI_CU_ACCESS_URL,
      };
    },

    openSse(pid) {
      const events = [];
      const stamps = new WeakMap();
      const ctrl = new AbortController();
      let ended = false;
      const done = (async () => {
        try {
          const r = await fetch(`${base}/api/chat/${encodeURIComponent(pid)}/stream`, { signal: ctrl.signal });
          if (!r.ok || !r.body) { ended = true; return; }
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          for (;;) {
            const { value, done: fin } = await reader.read();
            if (fin) break;
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const raw = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const dataLines = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
              if (!dataLines.length) continue;
              try {
                const ev = JSON.parse(dataLines.join('\n'));
                stamps.set(ev, Date.now());
                events.push(ev);
              } catch {}
            }
          }
        } catch {} finally {
          ended = true;
        }
      })();
      return {
        events,
        done,
        get ended() { return ended; },
        stampOf: (ev) => stamps.get(ev) || null,
        waitEvent: (pred, ms = 18_000) => waitFor(() => events.find(pred) || null, ms, 40),
        close: () => { try { ctrl.abort(); } catch {} },
      };
    },

    async openWs({ headers = {} } = {}) {
      const msgs = [];
      const sock = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        origin: headers.Origin || base,
        headers,
      });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('WS open timeout')), 8_000);
        sock.once('open', () => { clearTimeout(t); resolve(); });
        sock.once('error', (e) => { clearTimeout(t); reject(e); });
      });
      sock.on('message', (d) => {
        try { msgs.push(JSON.parse(d.toString('utf8'))); } catch {}
      });
      return {
        msgs,
        waitMsg: (pred, ms = 15_000) => waitFor(() => msgs.find(pred) || null, ms, 40),
        close: () => { try { sock.terminate(); } catch {} },
      };
    },

    async stop({ signal = 'SIGTERM', waitMs = 8_000, cleanupDir = ownsDir } = {}) {
      try { fs.chmodSync(prefsPath, 0o644); } catch {}
      try { fs.chmodSync(inst.cuRuntimeDir, 0o755); } catch {}
      try { fs.chmodSync(inst.cuGrantsPath, 0o644); } catch {}
      try { fs.chmodSync(tmpDir, 0o755); } catch {}

      let exitInfo = { exitCode: child.exitCode, signalCode: child.signalCode, elapsedMs: 0 };
      if (child.exitCode === null && child.signalCode === null) {
        const t0 = Date.now();
        exitInfo = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch {}
            resolve({ exitCode: null, signalCode: 'SIGKILL', elapsedMs: Date.now() - t0, forced: true });
          }, waitMs);
          child.once('exit', (code, sig) => {
            clearTimeout(timer);
            resolve({ exitCode: code, signalCode: sig, elapsedMs: Date.now() - t0, forced: false });
          });
          try { child.kill(signal); } catch {
            clearTimeout(timer);
            resolve({ exitCode: child.exitCode, signalCode: child.signalCode, elapsedMs: Date.now() - t0, forced: false });
          }
        });
      }

      // 精准清理本实例派生的假 CLI、假驱动、假 cloudflared 残留
      const cliPids = new Set(inst.readCliLogs().map((r) => r.pid).filter(Boolean));
      for (const p of cliPids) { try { process.kill(p, 'SIGKILL'); } catch {} }
      try {
        const drvLines = fs.readFileSync(driverLogPath, 'utf8').split('\n').filter(Boolean);
        for (const l of drvLines) {
          try {
            const p = Number(JSON.parse(l)?.pid);
            if (Number.isInteger(p) && p > 1) process.kill(p, 'SIGKILL');
          } catch {}
        }
      } catch {}
      try {
        const cfLines = fs.readFileSync(cfPidsPath, 'utf8').split('\n').filter(Boolean);
        for (const line of cfLines) {
          const p = Number(line.trim().split(/\s+/).pop());
          if (Number.isInteger(p) && p > 1) { try { process.kill(p, 'SIGKILL'); } catch {} }
        }
      } catch {}
      try {
        const kids = spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' });
        for (const c of String(kids.stdout || '').split('\n').filter(Boolean)) {
          try { process.kill(Number(c), 'SIGKILL'); } catch {}
        }
      } catch {}

      removePid(child.pid);
      try { fs.closeSync(logFd); } catch {}
      releasePort(port);
      releasePort(oaProxyPort);
      releasePort(anProxyPort);
      releasePort(gmProxyPort);
      if (cleanupDir) rmDirSafe(runDir);
      return exitInfo;
    },
  };

  return inst;
}
