// r316-automode-denial-card 黑盒验收测试公共脚手架（零项目内部模块导入）
// 职责：
// 1. 探测 6711–6739 区间空闲端口（硬拒 6677/6689/6710/8788/8789/8798/8799）
// 2. 创建完全隔离的临时 HOME / TMPDIR / 受控假 CLI，写 claude-bin.json
// 3. 拉起真实 `node server/index.js` 并在收尾时仅按自身记录的 pid 安全终止与清理临时目录
// 4. 完整遵循 Claude Code CLI 2.1.358 stream-json 线协议（initialize / PreToolUse hook_callback /
//    can_use_tool / apply_flag_settings / set_permission_mode / system:permission_denied / result.permission_denials）
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
const CU_PRELOAD = path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');

export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows SDK spawn 仅接受原生 .exe，禁止以 .cmd 假 CLI 写入 claude-bin.json 以防穿透真实捆绑 claude.exe'
  : false;

const RESERVED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const MIN_PORT = 6711;
const MAX_PORT = 6739;
const allocatedPorts = new Set();

export const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z0u8AAAAASUVORK5CYII=';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const encodeProjectDir = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, '-');

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 60) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await Promise.resolve().then(() => fn()).catch(() => null);
    if (val) return val;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

export async function findFreePort([minPort = MIN_PORT, maxPort = MAX_PORT] = []) {
  const lo = Math.max(MIN_PORT, minPort);
  const hi = Math.min(MAX_PORT, maxPort);
  const candidates = [];
  for (let p = lo; p <= hi; p += 1) {
    if (!RESERVED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const offset = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(offset + i) % candidates.length];
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => {
        s.close(() => resolve(true));
      });
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`端口段 ${lo}-${hi} 内无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(port);
}

export function buildIsolatedEnv({ home, tmpDir, port, extraEnv = {} }) {
  const env = { ...process.env };
  const inheritedPath = env.PATH || env.Path || env.path || '';
  for (const k of Object.keys(env)) {
    if (/^(path|anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|cua_)/i.test(k)) {
      delete env[k];
    }
  }
  Object.assign(env, {
    PATH: inheritedPath,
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
    CGUI_NO_OPEN: '1',
    CGUI_DISABLE_FILE_WATCHER: '1',
    DISABLE_AUTOUPDATER: '1',
    ...extraEnv,
  });
  return env;
}

function writePosixShim(dir, baseName, targetMjsPath) {
  fs.mkdirSync(dir, { recursive: true });
  const shPath = path.join(dir, `${baseName}.sh`);
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${targetMjsPath}" "$@"\n`, { mode: 0o755 });
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

/** 生成受控假 CLI 脚本（严格遵循 Claude Code 2.1.358 stream-json 控制协议）。 */
function generateFakeCliSource() {
  return `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.R316_CTL_DIR;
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

// 5. stream-json 交互模式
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
  envSummary: {
    hasAutoModeServer: Object.prototype.hasOwnProperty.call(process.env, 'CLAUDE_CODE_AUTO_MODE_SERVER'),
    autoModeServer: process.env.CLAUDE_CODE_AUTO_MODE_SERVER ?? null,
    hasAutoModeModel: Object.prototype.hasOwnProperty.call(process.env, 'CLAUDE_CODE_AUTO_MODE_MODEL'),
    autoModeModel: process.env.CLAUDE_CODE_AUTO_MODE_MODEL ?? null,
  },
});

if (!interactive) {
  const printArg = argOf('-p');
  if (printArg !== undefined) {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'title', duration_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
  }
  process.exit(0);
}

// 进程启动时加载 settings 快照（模拟真实 CLI 启动读取权限规则与 classifyAllShell）
const homeDir = process.env.HOME || process.env.USERPROFILE || '.';
function loadSettingsLayers() {
  const files = [
    path.join(homeDir, '.claude', 'settings.json'),
    path.join(process.cwd(), '.claude', 'settings.json'),
    path.join(process.cwd(), '.claude', 'settings.local.json'),
  ];
  const allow = [];
  const deny = [];
  let classifyAllShell = false;
  for (const f of files) {
    const obj = readJson(f, null);
    if (!obj || typeof obj !== 'object') continue;
    if (Array.isArray(obj.permissions?.allow)) allow.push(...obj.permissions.allow);
    if (Array.isArray(obj.permissions?.deny)) deny.push(...obj.permissions.deny);
    if (obj.autoMode?.classifyAllShell === true) classifyAllShell = true;
  }
  return { allow, deny, classifyAllShell };
}
const startupLayers = loadSettingsLayers();
let flagSettings = {};
let initializedAskUnchecked = false;
let preToolUseMatchers = [];

function getEffectiveAllowRules() {
  const merged = [...startupLayers.allow];
  if (Array.isArray(flagSettings.permissions?.allow)) {
    merged.push(...flagSettings.permissions.allow);
  }
  return merged;
}

function getEffectiveDenyRules() {
  const merged = [...startupLayers.deny];
  if (Array.isArray(flagSettings.permissions?.deny)) {
    merged.push(...flagSettings.permissions.deny);
  }
  return merged;
}

function getEffectiveClassifyAllShell() {
  if (flagSettings.autoMode && typeof flagSettings.autoMode.classifyAllShell === 'boolean') {
    return flagSettings.autoMode.classifyAllShell;
  }
  return startupLayers.classifyAllShell;
}

function normalizeRulePath(p) {
  let s = String(p || '').trim();
  if (s.startsWith('//')) s = s.slice(1);
  return s;
}

function matchesPermRule(rule, toolName, toolInput) {
  if (typeof rule !== 'string' || !rule.trim()) return false;
  const trimmed = rule.trim();
  if (trimmed === toolName) return true;
  const openIdx = trimmed.indexOf('(');
  if (openIdx <= 0 || !trimmed.endsWith(')')) return false;
  const rTool = trimmed.slice(0, openIdx);
  const spec = trimmed.slice(openIdx + 1, -1);
  const toolMatch = rTool === toolName || (rTool === 'Edit' && (toolName === 'Write' || toolName === 'Edit'));
  if (!toolMatch) return false;
  if (spec === '*' || spec === '') return true;
  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const cmd = String(toolInput?.command || '').trim();
    if (spec.endsWith(':*')) {
      const pref = spec.slice(0, -2);
      return cmd === pref || cmd.startsWith(pref + ' ') || cmd.startsWith(pref);
    }
    if (spec.endsWith(' *')) {
      const pref = spec.slice(0, -2);
      return cmd === pref || cmd.startsWith(pref + ' ');
    }
    return cmd === spec;
  }
  const fp = String(toolInput?.file_path || toolInput?.path || '').trim();
  if (!fp) return false;
  const normSpec = normalizeRulePath(spec);
  if (normSpec.endsWith('/*') || normSpec.endsWith('/**')) {
    const dir = normSpec.replace(/\\/\\*+$/, '');
    return fp === dir || fp.startsWith(dir + '/');
  }
  return fp === normSpec;
}

function matchesAnyRule(rules, toolName, toolInput) {
  return rules.some((r) => matchesPermRule(r, toolName, toolInput));
}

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

function askHost(request, timeoutMs = 45_000) {
  const reqId = 'r316_' + crypto.randomBytes(5).toString('hex');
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

async function runPreToolUseHooks(toolName, toolInput, toolUseId) {
  const results = [];
  for (const m of preToolUseMatchers) {
    if (!matcherMatchesTool(m.matcher, toolName)) continue;
    for (const cbId of (m.hookCallbackIds || [])) {
      const resp = await askHost({
        subtype: 'hook_callback',
        callback_id: cbId,
        tool_use_id: toolUseId,
        input: {
          hook_event_name: 'PreToolUse',
          tool_name: toolName,
          tool_input: toolInput || {},
          tool_use_id: toolUseId,
          session_id: sid,
          cwd: process.cwd(),
          permission_mode: curMode,
        },
      }, 15_000);
      const outObj = resp?.response || {};
      const hso = outObj.hookSpecificOutput || {};
      results.push({ cbId, decision: hso.permissionDecision || null, reason: hso.permissionDecisionReason || null, raw: outObj });
    }
  }
  appendLog({ kind: 'pre_tool_use_hooks', sid, toolName, toolUseId, toolInput, results });
  if (results.some((r) => r.decision === 'deny')) {
    return results.find((r) => r.decision === 'deny');
  }
  if (results.some((r) => r.decision === 'ask')) {
    return results.find((r) => r.decision === 'ask');
  }
  if (results.some((r) => r.decision === 'allow')) {
    return results.find((r) => r.decision === 'allow');
  }
  return { decision: null, reason: null };
}

function emitAssistant(content, stopReason = 'end_turn', parentToolUseId = null) {
  const message = {
    id: 'msg_r316_' + crypto.randomBytes(4).toString('hex'),
    type: 'message', role: 'assistant', model: MODEL, content, stop_reason: stopReason, usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: parentToolUseId, message });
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

/** 按真实 CLI 2.1.358 顺序执行一次工具调用判定，返回 { toolUseId, isError, content } */
async function evaluateAutoTool(t, turnDenials, { emitToolUseBlock = true } = {}) {
  const id = t.id || ('toolu_r316_' + crypto.randomBytes(4).toString('hex'));
  const name = t.name;
  const input = t.input || {};
  const parentToolUseId = t.parentToolUseId || null;
  const agentId = t.agentId || undefined;

  if (emitToolUseBlock) {
    emitAssistant([{ type: 'tool_use', id, name, input }], 'tool_use', parentToolUseId);
  }

  // 1) PreToolUse hook（跳过子代理显式指定 skipHooks 时除外）
  const hookRes = t.skipHooks ? { decision: null, reason: null } : await runPreToolUseHooks(name, input, id);

  // 2) 用户 permissions.deny 规则最高优先级（绝不被 hook allow 绕过）
  if (matchesAnyRule(getEffectiveDenyRules(), name, input)) {
    const reason = 'Matched permissions.deny rule';
    const msg = 'Permission to use ' + name + ' has been denied by permissions.deny rule.';
    out({
      type: 'system', subtype: 'permission_denied', tool_name: name, tool_use_id: id,
      ...(agentId ? { agent_id: agentId } : {}),
      decision_reason_type: 'rule', decision_reason: reason, message: msg,
      session_id: sid, uuid: crypto.randomUUID(),
    });
    turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input });
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'denied_by_rule' });
    return { toolUseId: id, isError: true, content: msg, parentToolUseId };
  }

  // 3) PreToolUse hook 裁决
  if (hookRes.decision === 'deny') {
    const msg = hookRes.reason || 'Denied by PreToolUse hook';
    out({
      type: 'system', subtype: 'permission_denied', tool_name: name, tool_use_id: id,
      ...(agentId ? { agent_id: agentId } : {}),
      decision_reason_type: 'hook', decision_reason: msg, message: msg,
      session_id: sid, uuid: crypto.randomUUID(),
    });
    turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input });
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'denied_by_hook' });
    return { toolUseId: id, isError: true, content: msg, parentToolUseId };
  }

  if (hookRes.decision === 'ask') {
    const resp = await askHost({
      subtype: 'can_use_tool',
      tool_name: name,
      input,
      tool_use_id: id,
      ...(agentId ? { agent_id: agentId } : {}),
      decision_reason_type: 'hook',
      decision_reason: hookRes.reason || 'PreToolUse hook requested confirmation',
      permission_suggestions: [],
    }, Number(t.timeoutMs) || 30_000);
    const allowed = Boolean(resp && JSON.stringify(resp).includes('"behavior":"allow"'));
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: allowed ? 'executed_after_hook_ask' : 'denied_after_hook_ask', resp });
    return { toolUseId: id, isError: !allowed, content: allowed ? (t.okOutput || 'OK_HOOK_ASK') : 'User denied tool', parentToolUseId };
  }

  if (hookRes.decision === 'allow') {
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'executed_by_hook_allow' });
    return { toolUseId: id, isError: false, content: t.okOutput || 'OK_HOOK_ALLOW', parentToolUseId };
  }

  // 4) permissions.allow 规则检查（classifyAllShell 开启时 Shell 工具仍走分类器）
  const isShell = name === 'Bash' || name === 'PowerShell';
  if (!(isShell && getEffectiveClassifyAllShell()) && matchesAnyRule(getEffectiveAllowRules(), name, input)) {
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'executed_by_allow_rule' });
    return { toolUseId: id, isError: false, content: t.okOutput || 'OK_ALLOW_RULE', parentToolUseId };
  }

  // 5) 自动模式分类器 / 未检查回退
  const verdict = t.classifierVerdict || 'allow';
  if (verdict === 'unchecked') {
    if (initializedAskUnchecked) {
      const resp = await askHost({
        subtype: 'can_use_tool',
        tool_name: name,
        input,
        tool_use_id: id,
        ...(agentId ? { agent_id: agentId } : {}),
        auto_mode_unchecked: true,
        suppress_always_allow_rule: true,
        default_to_no: true,
        decision_reason_type: 'mode',
        decision_reason: t.decisionReason || 'Auto mode safety check is unavailable on this gateway',
        permission_suggestions: [],
      }, Number(t.timeoutMs) || 30_000);
      const allowed = Boolean(resp && JSON.stringify(resp).includes('"behavior":"allow"'));
      appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: allowed ? 'executed_after_unchecked_allow' : 'denied_after_unchecked_deny', resp });
      return { toolUseId: id, isError: !allowed, content: allowed ? (t.okOutput || 'OK_UNCHECKED_ALLOW') : 'User denied unchecked tool', parentToolUseId };
    }
    const msg = 'Auto mode safety check is not available for this session and no human fallback is enabled.';
    out({
      type: 'system', subtype: 'permission_denied', tool_name: name, tool_use_id: id,
      ...(agentId ? { agent_id: agentId } : {}),
      decision_reason_type: 'classifier',
      decision_reason: 'Auto mode safety check unavailable',
      message: msg,
      session_id: sid, uuid: crypto.randomUUID(),
    });
    turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input, auto_mode_unchecked: 'no_check_in_session' });
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'denied_unchecked_no_fallback' });
    return { toolUseId: id, isError: true, content: msg, parentToolUseId };
  }

  if (verdict === 'unavailable') {
    const reason = t.decisionReason || 'Classifier unavailable';
    const msg = t.message || 'Auto mode classifier is temporarily unavailable, so auto mode cannot determine safety.';
    out({
      type: 'system', subtype: 'permission_denied', tool_name: name, tool_use_id: id,
      ...(agentId ? { agent_id: agentId } : {}),
      decision_reason_type: 'classifier',
      decision_reason: reason,
      message: msg,
      session_id: sid, uuid: crypto.randomUUID(),
    });
    turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input, auto_mode_unchecked: 'no_verdict' });
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'denied_unavailable' });
    return { toolUseId: id, isError: true, content: msg, parentToolUseId };
  }

  if (verdict === 'deny') {
    if (t.forceBlockingCanUseTool) {
      const resp = await askHost({
        subtype: 'can_use_tool',
        tool_name: name,
        input,
        tool_use_id: id,
        ...(agentId ? { agent_id: agentId } : {}),
        decision_reason_type: 'classifier',
        decision_reason: t.decisionReason || '3 consecutive actions were blocked. Please review the transcript before continuing.\\n\\nLatest blocked action: classifier blocked action',
        default_to_no: t.defaultToNo !== false,
        ...(t.suppressAlwaysAllowRule ? { suppress_always_allow_rule: true } : {}),
        permission_suggestions: [],
      }, Number(t.timeoutMs) || 30_000);
      const allowed = Boolean(resp && JSON.stringify(resp).includes('"behavior":"allow"'));
      appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: allowed ? 'executed_after_streak_allow' : 'denied_after_streak_deny', resp });
      return { toolUseId: id, isError: !allowed, content: allowed ? (t.okOutput || 'OK_STREAK_ALLOW') : 'User denied after streak', parentToolUseId };
    }
    const reason = t.decisionReason || 'Blocked by auto mode classifier';
    const msg = t.message || ('Permission for this action was denied by the Claude Code auto mode classifier. Reason: ' + reason + '.');
    out({
      type: 'system', subtype: 'permission_denied', tool_name: name, tool_use_id: id,
      ...(agentId ? { agent_id: agentId } : {}),
      decision_reason_type: 'classifier',
      decision_reason: reason,
      message: msg,
      session_id: sid, uuid: crypto.randomUUID(),
    });
    turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input });
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'denied_by_classifier' });
    return { toolUseId: id, isError: true, content: msg, parentToolUseId };
  }

  // verdict === 'allow'
  appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'executed_by_classifier_allow' });
  return { toolUseId: id, isError: false, content: t.okOutput || 'OK_CLASSIFIER_ALLOW', parentToolUseId };
}

async function runSteps(steps, turnDenials) {
  for (const s of steps || []) {
    if (typeof s.say === 'string') {
      emitAssistant([{ type: 'text', text: s.say }]);
    } else if (s.autoTool) {
      const res = await evaluateAutoTool(s.autoTool, turnDenials, { emitToolUseBlock: true });
      emitToolResult(res.toolUseId, res.content, res.isError, res.parentToolUseId);
    } else if (Array.isArray(s.autoParallel)) {
      // 同一步 assistant 消息中并行发出多个 tool_use 块
      const items = s.autoParallel.map((t) => ({
        ...t,
        id: t.id || ('toolu_r316_' + crypto.randomBytes(4).toString('hex')),
      }));
      emitAssistant(
        items.map((t) => ({ type: 'tool_use', id: t.id, name: t.name, input: t.input || {} })),
        'tool_use',
        null,
      );
      const results = [];
      for (const t of items) {
        results.push(await evaluateAutoTool(t, turnDenials, { emitToolUseBlock: false }));
      }
      out({
        type: 'user',
        session_id: sid,
        uuid: crypto.randomUUID(),
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.toolUseId, content: r.content, is_error: Boolean(r.isError) })),
        },
      });
    } else if (s.canUseTool) {
      const resp = await askHost({ subtype: 'can_use_tool', ...s.canUseTool }, Number(s.timeoutMs) || 30_000);
      appendLog({ kind: 'perm_response', sid, request: s.canUseTool, response: resp });
    } else if (s.emit) {
      out({ session_id: sid, uuid: crypto.randomUUID(), ...s.emit });
    } else if (s.sleep) {
      await sleep(Number(s.sleep) || 0);
    } else if (s.waitFile) {
      const target = path.join(CTL, s.waitFile);
      const t0 = Date.now();
      const maxWait = Number(s.timeoutMs) || 45_000;
      while (!fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(50);
    } else if (s.touchFile) {
      try { fs.writeFileSync(path.join(CTL, s.touchFile), String(process.pid)); } catch {}
    } else if (typeof s.exit === 'number') {
      process.exit(s.exit);
    } else if (s.result) {
      out({
        type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(),
        result: 'R316_DONE', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage,
        permission_denials: turnDenials,
        ...s.result,
      });
      return true;
    } else if (s.noResult) {
      return true;
    }
  }
  return false;
}

function popContinuationScript(targetSid) {
  const f = path.join(CTL, 'cont-scripts', targetSid + '.json');
  const arr = readJson(f, null);
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const first = arr.shift();
  try { fs.writeFileSync(f, JSON.stringify(arr, null, 2)); } catch {}
  return first;
}

const queue = [];
let running = false;
async function runTurn(msgObj) {
  const rawContent = msgObj.message && msgObj.message.content;
  const blocks = Array.isArray(rawContent) ? rawContent : null;
  const text = typeof rawContent === 'string'
    ? rawContent
    : (blocks ? blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('') : '');
  const hasImage = Boolean(blocks && blocks.some((b) => b && b.type === 'image'));
  const hasDocument = Boolean(blocks && blocks.some((b) => b && b.type === 'document'));
  const blockTypes = blocks ? blocks.map((b) => b && b.type) : ['string'];

  const sidOverride = /R316_SID:([0-9a-f-]+)/i.exec(text);
  if (sidOverride) sid = sidOverride[1];

  appendLog({ kind: 'user_msg', sid, mode: curMode, text, rawContent, hasImage, hasDocument, blockTypes });
  writeTranscriptUser(text);

  const scriptMatch = /R316_SCRIPT:([A-Za-z0-9_.-]+)/.exec(text);
  let scriptObj = null;
  if (scriptMatch) {
    scriptObj = readJson(path.join(CTL, 'scripts', scriptMatch[1] + '.json'), null);
  } else {
    scriptObj = popContinuationScript(sid);
  }
  const steps = Array.isArray(scriptObj)
    ? scriptObj
    : (scriptObj && Array.isArray(scriptObj.steps) ? scriptObj.steps : [{ say: 'R316_OK:' + String(text).slice(0, 60) }]);
  const skipFinalResult = Boolean(scriptObj && scriptObj.noResult);

  out({
    type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL,
    tools: ['Bash', 'Read', 'Write', 'Edit'], mcp_servers: [], permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'], uuid: crypto.randomUUID(),
  });
  appendLog({ kind: 'turn', sid, mode: curMode, text: String(text).slice(0, 200) });

  const turnDenials = [];
  const emittedResult = await runSteps(steps, turnDenials);
  if (!emittedResult && !skipFinalResult) {
    out({
      type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(),
      result: 'R316_DONE', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage,
      permission_denials: turnDenials,
    });
  }
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const m = queue.shift();
      await runTurn(m);
    }
  } finally {
    running = false;
  }
}

function resolvePermSwitchRule() {
  const bySid = readJson(path.join(CTL, 'perm-by-sid', String(sid) + '.json'), null);
  if (bySid) return bySid;
  return cfg().permSwitch || null;
}

function resolveFlagSettingsRule() {
  const bySid = readJson(path.join(CTL, 'flag-by-sid', String(sid) + '.json'), null);
  if (bySid) return bySid;
  return cfg().applyFlagSettingsRule || null;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }
  appendLog({
    kind: 'stdin',
    sid,
    msgType: msg.type,
    subtype: msg.request?.subtype || msg.response?.subtype || null,
    request: msg.type === 'control_request' ? msg.request : undefined,
  });

  if (msg.type === 'control_response') {
    const rid = msg.response && msg.response.request_id;
    const fn = rid && pendingHostReqs.get(rid);
    if (fn) { pendingHostReqs.delete(rid); fn(msg.response); }
    return;
  }

  if (msg.type === 'control_request') {
    const req = msg.request || {};
    if (req.subtype === 'initialize') {
      initializedAskUnchecked = req.askWhenAutoModeCannotCheck === true;
      preToolUseMatchers = Array.isArray(req.hooks?.PreToolUse) ? req.hooks.PreToolUse : [];
      appendLog({
        kind: 'initialize',
        sid,
        askWhenAutoModeCannotCheck: req.askWhenAutoModeCannotCheck,
        hasPreToolUseHook: preToolUseMatchers.length > 0,
        version: cfg().version || '2.1.358 (Claude Code)',
      });
      const initFieldsArg = argOf('--initialize-fields') || '';
      const hasSettings = (req.settings !== undefined && req.settings !== null) || /\\bsettings\\b/.test(initFieldsArg);
      const hasMcpServers = Boolean(
        (req.mcpServers && typeof req.mcpServers === 'object' && Object.keys(req.mcpServers).length > 0)
        || (req.mcp_servers && typeof req.mcp_servers === 'object' && Object.keys(req.mcp_servers).length > 0)
        || argv.includes('--await-initialize')
        || /\\bmcp[_-]?servers\\b/i.test(initFieldsArg)
      );
      const initResp = { commands: [], output_style: 'default', available_output_styles: ['default'] };
      if (hasSettings) initResp.settings_applied = true;
      if (hasMcpServers) initResp.mcp_servers_applied = true;
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: initResp } });
      return;
    }

    if (req.subtype === 'apply_flag_settings') {
      appendLog({ kind: 'apply_flag_settings', sid, settings: req.settings || {} });
      const rule = resolveFlagSettingsRule();
      const handleApply = async () => {
        if (rule && rule.touchOnArrive) {
          try { fs.writeFileSync(path.join(CTL, rule.touchOnArrive), String(process.pid)); } catch {}
        }
        if (rule && rule.waitFile) {
          const target = path.join(CTL, rule.waitFile);
          const t0 = Date.now();
          const maxWait = Number(rule.timeoutMs) || 30_000;
          while (!fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(40);
        }
        if (rule && rule.kind === 'mute') return;
        if (rule && rule.kind === 'error') {
          out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: rule.error || 'Simulated apply_flag_settings failure' } });
          return;
        }
        flagSettings = { ...flagSettings, ...(req.settings || {}) };
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      };
      void handleApply();
      return;
    }

    if (req.subtype === 'set_permission_mode') {
      const rule = resolvePermSwitchRule();
      appendLog({ kind: 'perm_switch', sid, requested: req.mode, rule });
      if (rule && rule.kind === 'mute') return;
      if (rule && rule.kind === 'reject') {
        out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: rule.error || 'CLI rejected permission mode change' } });
        return;
      }
      if (rule && rule.kind === 'override') {
        curMode = rule.mode;
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: rule.mode } } });
        return;
      }
      curMode = req.mode;
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: req.mode } } });
      return;
    }

    if (req.subtype === 'interrupt') {
      appendLog({ kind: 'interrupt', sid });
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
rl.on('close', () => {
  process.exit(0);
});
`;
}

/** 创建隔离实例：独立临时目录、隔离 HOME、受控假 CLI，启动真实 server/index.js。 */
export async function createIsolatedServer(tag, {
  cliConfig = {},
  extraEnv = {},
  initialClaudeJson = null,
  initialSettings = { env: {} },
  omitSettingsFile = false,
  portRange = [MIN_PORT, MAX_PORT],
} = {}) {
  if (process.platform === 'win32') {
    throw new Error(WIN_SDK_FAKE_CLI_SKIP);
  }
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `r316-${tag}-`)));
  const home = path.join(tmp, 'h');
  const tmpDir = path.join(tmp, 't');
  const ctl = path.join(tmp, 'c');
  const binDir = path.join(tmp, 'b');
  const ws = path.join(home, 'ws', 'proj');

  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(ctl, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const claudeJson = initialClaudeJson || {
    hasCompletedOnboarding: true,
    mcpServers: {},
    projects: { [ws]: { hasTrustDialogAccepted: true } },
  };
  if (!claudeJson.projects) claudeJson.projects = {};
  claudeJson.projects[ws] = { ...(claudeJson.projects[ws] || {}), hasTrustDialogAccepted: true };
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(claudeJson, null, 2));

  const settingsPath = path.join(home, '.claude', 'settings.json');
  if (!omitSettingsFile) {
    fs.writeFileSync(settingsPath, JSON.stringify(initialSettings, null, 2));
  }

  const fakeCliMjs = path.join(binDir, 'fake-claude.mjs');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(fakeCliMjs, generateFakeCliSource(), 'utf8');
  const cliShim = writePosixShim(binDir, 'claude', fakeCliMjs);

  fs.writeFileSync(path.join(ctl, 'config.json'), JSON.stringify({
    version: '2.1.358 (Claude Code)',
    ...cliConfig,
  }, null, 2));
  fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), JSON.stringify({ path: cliShim }, null, 2));

  const extra = { R316_CTL_DIR: ctl, ...extraEnv };
  const nodeArgs = fs.existsSync(CU_PRELOAD)
    ? ['--import', pathToFileURL(CU_PRELOAD).href, SERVER_ENTRY]
    : [SERVER_ENTRY];

  let port = null;
  let child = null;
  let stdout = '';
  let stderr = '';
  let base = '';
  let ready = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    port = await findFreePort(portRange);
    stdout = '';
    stderr = '';
    const env = buildIsolatedEnv({ home, tmpDir, port, extraEnv: extra });
    child = spawn(process.execPath, nodeArgs, {
      cwd: WORKTREE,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    base = `http://127.0.0.1:${port}`;
    ready = await waitFor(async () => {
      if (child.exitCode !== null) return null;
      try {
        const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
        if (!r.ok) return null;
        await sleep(50);
        return child.exitCode === null ? true : null;
      } catch { return null; }
    }, 25_000, 120);
    if (ready) break;
    try { child.kill('SIGKILL'); } catch {}
    await new Promise((r) => child.once('exit', r));
    releasePort(port);
    if (!/EADDRINUSE/i.test(stderr) && attempt >= 1) break;
  }

  if (!ready) {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw new Error(`后端启动失败 (port=${port}, exit=${child?.exitCode}):\nstderr=${stderr.slice(-800)}\nstdout=${stdout.slice(-400)}`);
  }

  const inst = {
    tmp, home, tmpDir, ctl, ws, port, base, child, cliShim, settingsPath,
    getStdout: () => stdout,
    getStderr: () => stderr,

    setCliConfig(patch) {
      const cur = JSON.parse(fs.readFileSync(path.join(ctl, 'config.json'), 'utf8'));
      fs.writeFileSync(path.join(ctl, 'config.json'), JSON.stringify({ ...cur, ...patch }, null, 2));
    },

    writeScript(name, def) {
      const dir = path.join(ctl, 'scripts');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(def, null, 2));
    },

    setContinuationScripts(sid, scriptList) {
      const dir = path.join(ctl, 'cont-scripts');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(scriptList, null, 2));
    },

    setPermRuleBySid(sid, rule) {
      const dir = path.join(ctl, 'perm-by-sid');
      fs.mkdirSync(dir, { recursive: true });
      if (rule === null) {
        try { fs.unlinkSync(path.join(dir, `${sid}.json`)); } catch {}
      } else {
        fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(rule));
      }
    },

    setFlagSettingsRuleBySid(sid, rule) {
      const dir = path.join(ctl, 'flag-by-sid');
      fs.mkdirSync(dir, { recursive: true });
      if (rule === null) {
        try { fs.unlinkSync(path.join(dir, `${sid}.json`)); } catch {}
      } else {
        fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(rule));
      }
    },

    touchCtl(relName) {
      const target = path.join(ctl, relName);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(Date.now()));
    },

    hasCtl(relName) {
      return fs.existsSync(path.join(ctl, relName));
    },

    readCliLogs() {
      const f = path.join(ctl, 'cli.jsonl');
      if (!fs.existsSync(f)) return [];
      return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    },

    readSettingsRaw() {
      return fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath) : null;
    },

    readSettingsJson() {
      if (!fs.existsSync(settingsPath)) return null;
      return JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    },

    async trustWorkspaceViaApi(cwd = ws) {
      const g = await inst.api('GET', `/api/workspace-trust?cwd=${encodeURIComponent(cwd)}`);
      if (g.status !== 200 || !g.body?.root) {
        throw new Error(`GET /api/workspace-trust 失败: ${g.status} ${g.text}`);
      }
      const p = await inst.api('POST', '/api/workspace-trust', { cwd, expectRoot: g.body.root });
      if (p.status !== 200) {
        throw new Error(`POST /api/workspace-trust 失败: ${p.status} ${p.text}`);
      }
      return p.body;
    },

    async api(method, urlPath, body, { headers = {}, timeoutMs = 30_000 } = {}) {
      const reqHeaders = { ...headers };
      if (body !== undefined) reqHeaders['content-type'] = 'application/json';
      const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, body: json, text };
    },

    async getPendingPermissions() {
      const res = await inst.api('GET', '/api/permissions/pending');
      if (res.status !== 200) throw new Error(`GET /api/permissions/pending 失败: ${res.status} ${res.text}`);
      return Array.isArray(res.body) ? res.body : (Array.isArray(res.body?.items) ? res.body.items : []);
    },

    async respondPermission(id, body, { nonce, useHeader = true } = {}) {
      const headers = {};
      const payload = { ...body };
      if (nonce !== undefined) {
        if (useHeader) headers['X-CGUI-Nonce'] = nonce;
        else payload.nonce = nonce;
      }
      return inst.api('POST', `/api/permissions/respond/${encodeURIComponent(id)}`, payload, { headers });
    },

    openSse(pid) {
      const events = [];
      const ctrl = new AbortController();
      let ended = false;
      let status = null;
      let resolveOpen;
      const opened = new Promise((r) => { resolveOpen = r; });

      const done = (async () => {
        try {
          const r = await fetch(`${base}/api/chat/${encodeURIComponent(pid)}/stream`, { signal: ctrl.signal });
          status = r.status;
          resolveOpen(status);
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
              if (!raw.trim()) continue;
              const dataLines = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
              if (!dataLines.length) continue;
              try { events.push(JSON.parse(dataLines.join('\n'))); } catch {}
            }
          }
        } catch {} finally {
          ended = true;
          resolveOpen(status);
        }
      })();

      return {
        events,
        opened,
        done,
        get ended() { return ended; },
        get status() { return status; },
        waitEvent: (pred, ms = 15_000) => waitFor(() => events.find(pred) || null, ms, 40),
        close: () => { try { ctrl.abort(); } catch {} },
      };
    },

    async openWs() {
      const wsMod = await import('ws');
      const WS = wsMod.default || wsMod.WebSocket;
      const msgs = [];
      const sock = new WS(`ws://127.0.0.1:${port}/ws`, { origin: base });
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
        waitMsg: (pred, ms = 12_000) => waitFor(() => msgs.find(pred) || null, ms, 40),
        close: () => { try { sock.terminate(); } catch {} },
      };
    },

    async stop() {
      try { fs.chmodSync(tmpDir, 0o755); } catch {}
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch {}
            resolve();
          }, 4_000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
        });
      }
      const cliPids = new Set(inst.readCliLogs().map((r) => r.pid).filter(Boolean));
      for (const p of cliPids) {
        try { process.kill(p, 'SIGKILL'); } catch {}
      }
      releasePort(port);
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };

  return inst;
}
