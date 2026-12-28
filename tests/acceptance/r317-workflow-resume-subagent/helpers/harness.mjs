// r317-workflow-resume-subagent 黑盒验收测试公共脚手架（零项目内部模块导入，跨平台隔离）
// 职责：
// 1. 严格在独占端口段 6741-6769 内探测空闲端口（硬拒 6677/6689/6710/8788/8789/8798/8799）
// 2. 创建完全隔离的临时 HOME / TMPDIR / 工作区，剥离宿主代理与 ANTHROPIC_/CLAUDE_CODE_/CGUI_ 环境变量
// 3. 提供符合 Claude Code CLI 2.1.358 / Agent SDK 0.3.358 外部协议的受控假 CLI（含 workspace-trust、
//    PreToolUse + can_use_tool 双层权限检查、local_agent/local_workflow 事件与 stop_task 控制请求）
// 4. 提供原生磁盘夹具写入工具（工作流快照/脚本/日志、普通与工作流子代理转写、外部会话占用文件）
// 5. 收尾仅按自身启动的 child pid 与隔离日志中的假 CLI pid 结束进程，并用 maxRetries 清理临时目录
import assert from 'node:assert/strict';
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
  ? 'Windows SDK spawn 仅接受原生 .exe，禁止写入 .cmd 假 CLI 穿透真实捆绑 claude.exe；含聊天进程的用例仅在 POSIX 执行'
  : false;

const RESERVED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export const MIN_PORT = 6741;
export const MAX_PORT = 6769;
const allocatedPorts = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const encodeProjectDir = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, '-');

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 80) {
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
  if (lo > hi) throw new Error(`非法端口区间 ${minPort}-${maxPort}，必须在 ${MIN_PORT}-${MAX_PORT} 内`);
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
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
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

/** 构造隔离环境变量：剥离宿主 ANTHROPIC_/CLAUDE_CODE_/代理/CGUI_ 变量。 */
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

/** POSIX 假 CLI 包装器（Windows 绝不写 .cmd 进 claude-bin.json）。 */
function writePosixNodeShim(dir, baseName, targetMjsPath) {
  fs.mkdirSync(dir, { recursive: true });
  const shPath = path.join(dir, `${baseName}.sh`);
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${targetMjsPath}" "$@"\n`, { mode: 0o755 });
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

/**
 * 生成遵循 Claude Code CLI 2.1.358 / Agent SDK 0.3.358 外部协议的受控假 CLI。
 * 控制文件位于环境变量 R317_CTL_DIR：
 * - config.json: { version, initFail?, keepAliveOnInitFail? }
 * - scripts/<name>.json: 按用户消息中的 R317_SCRIPT:<name> 触发的剧本
 * - auto-turns/<sid>.json 或 auto-turns/default.json: 无显式标记回合（如系统代发续跑/追问）的剧本数组队列
 * - stop-rules/<taskId>.json: 收到 stop_task 时的行为模式：
 *     { mode: 'normal' | 'race-done' | 'error' | 'silent', error?, wfToolUseId?, wfTaskId?, wfProgressOnStop?, wfProgressOnDone? }
 * - cli.jsonl: 全量审计日志（session_start / turn / stdin / tool_check / stop_task / subagent_append / snapshot_update）
 */
function generateFakeCliSource() {
  return `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.R317_CTL_DIR;
const LOG_FILE = path.join(CTL, 'cli.jsonl');
const CFG_FILE = path.join(CTL, 'config.json');
const argv = process.argv.slice(2);

const readJson = (f, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
};
const writeJson = (f, obj) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj, null, 2));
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
const homeDir = () => process.env.HOME || process.env.USERPROFILE || '.';
const encodeProj = (d) => String(d).replace(/[^A-Za-z0-9]/g, '-');

// 1. workspace-trust 子命令
if (argv[0] === 'workspace-trust') {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch {}
  const cj = readJson(path.join(homeDir(), '.claude.json'), {});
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

// 2. --version / --help / 非交互子命令
if (argv.includes('--version') || argv.includes('-v')) {
  console.log(cfg().version || '2.1.358 (Claude Code)');
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}
if (['mcp', 'plugin', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  process.exit(0);
}

const interactive = argv.includes('--input-format');
let sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
let curMode = argOf('--permission-mode') || 'default';
const MODEL = argOf('--model') || 'claude-sonnet-4-6';
const USAGE = { input_tokens: 12, output_tokens: 6, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const CAPS = ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1', 'msg_lifecycle_v1', 'lifecycle_idle_v1'];

appendLog({ kind: 'session_start', sid, cwd: process.cwd(), argv, interactive, mode: curMode });

if (!interactive) {
  const printArg = argOf('-p');
  if (printArg !== undefined) {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL, tools: ['Workflow', 'Agent', 'SendMessage', 'ToolSearch', 'Bash', 'Read'], mcp_servers: [], permissionMode: curMode, capabilities: CAPS, uuid: crypto.randomUUID() });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'title', duration_ms: 1, num_turns: 1, total_cost_usd: 0, usage: USAGE });
  }
  process.exit(0);
}

const projDir = () => path.join(homeDir(), '.claude', 'projects', encodeProj(process.cwd()));
const mainTranscriptPath = () => path.join(projDir(), sid + '.jsonl');

function appendMainRecord(rec) {
  try {
    const dir = projDir();
    fs.mkdirSync(dir, { recursive: true });
    const f = mainTranscriptPath();
    if (!fs.existsSync(f)) {
      fs.appendFileSync(f, JSON.stringify({ type: 'summary', summary: 'r317 session', leafUuid: crypto.randomUUID() }) + '\\n');
    }
    fs.appendFileSync(f, JSON.stringify({
      isSidechain: false, userType: 'external', entrypoint: 'sdk-ts',
      cwd: process.cwd(), sessionId: sid, version: '2.1.358', gitBranch: '',
      timestamp: new Date().toISOString(), uuid: crypto.randomUUID(), parentUuid: null,
      ...rec,
    }) + '\\n');
  } catch {}
}

// 活跃任务表与工作流进度表（用于响应 stop_task）
const localAgents = new Map(); // taskId -> { taskId, toolUseId, description, status }
const wfRuns = new Map();      // wfToolUseId -> { wfTaskId, wfToolUseId, runId, progress: [...] }
const preToolUseHooks = [];    // [{ callbackId, matcher }]
const pendingHostReqs = new Map();

function askHost(request, timeoutMs = 20_000) {
  const reqId = 'r317_' + crypto.randomBytes(5).toString('hex');
  out({ type: 'control_request', request_id: reqId, request });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHostReqs.delete(reqId);
      resolve({ timedOut: true });
    }, timeoutMs);
    pendingHostReqs.set(reqId, (resp) => {
      clearTimeout(timer);
      resolve(resp);
    });
  });
}

function matcherMatches(matcher, toolName) {
  if (!matcher || matcher === '*' || matcher === '.*') return true;
  try { return new RegExp(matcher).test(toolName); } catch { return matcher === toolName; }
}

/**
 * 严格遵循真实 CLI 协议执行双层工具权限检查：
 * 1) 宿主在 initialize 中注册的 PreToolUse hooks（hook_callback）
 * 2) can_use_tool 控制请求
 */
async function checkToolPermission(toolName, toolInput, opts = {}) {
  const toolUseId = opts.toolUseId || ('toolu_chk_' + crypto.randomBytes(4).toString('hex'));
  const agentId = opts.agentId || null;
  let deniedBy = null;
  let denyReason = null;
  const hookResults = [];

  for (const h of preToolUseHooks) {
    if (!matcherMatches(h.matcher, toolName)) continue;
    const hookInput = {
      hook_event_name: 'PreToolUse',
      session_id: sid,
      cwd: process.cwd(),
      tool_name: toolName,
      tool_input: toolInput,
      tool_use_id: toolUseId,
      ...(agentId ? { agent_id: agentId } : {}),
    };
    const resp = await askHost({
      subtype: 'hook_callback',
      callback_id: h.callbackId,
      input: hookInput,
      tool_use_id: toolUseId,
    });
    hookResults.push(resp);
    const body = resp?.response || {};
    const hs = body.hookSpecificOutput || {};
    if (
      resp?.subtype === 'error'
      || body.continue === false
      || body.decision === 'block'
      || hs.permissionDecision === 'deny'
    ) {
      deniedBy = 'PreToolUse';
      denyReason = hs.permissionDecisionReason || body.reason || body.stopReason || resp?.error || 'denied';
      break;
    }
  }

  let canUseResp = null;
  if (!deniedBy) {
    const canReq = {
      subtype: 'can_use_tool',
      tool_name: toolName,
      input: toolInput,
      tool_use_id: toolUseId,
      ...(agentId ? { agent_id: agentId } : {}),
    };
    canUseResp = await askHost(canReq);
    const body = canUseResp?.response || {};
    if (canUseResp?.timedOut || canUseResp?.subtype === 'error' || body.behavior === 'deny') {
      deniedBy = 'can_use_tool';
      denyReason = body.message || canUseResp?.error || (canUseResp?.timedOut ? 'timeout' : 'denied');
    }
  }

  const allowed = !deniedBy;
  appendLog({
    kind: 'tool_check',
    sid,
    label: opts.label || toolName,
    toolName,
    toolInput,
    agentId,
    allowed,
    deniedBy,
    denyReason,
    hookResults,
    canUseResp,
  });
  return { allowed, deniedBy, denyReason, toolUseId };
}

function emitAssistant(blocks, stopReason = 'end_turn', parentToolUseId = null) {
  const id = 'msg_r317_' + crypto.randomBytes(4).toString('hex');
  const message = { id, type: 'message', role: 'assistant', model: MODEL, content: blocks, stop_reason: stopReason, usage: USAGE };
  out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: parentToolUseId, message });
  if (!parentToolUseId) appendMainRecord({ type: 'assistant', requestId: 'req_' + id, message });
}

function emitToolResult(toolUseId, content, toolUseResult = null, isError = false) {
  const message = { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError, content }] };
  out({ type: 'user', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message, ...(toolUseResult ? { tool_use_result: toolUseResult } : {}) });
  appendMainRecord({ type: 'user', isMeta: false, message, ...(toolUseResult ? { toolUseResult } : {}) });
}

function emitSystem(subtype, extra = {}) {
  out({ type: 'system', subtype, session_id: sid, uuid: crypto.randomUUID(), ...extra });
}

function dequeueAutoScript() {
  const candidates = [
    path.join(CTL, 'auto-turns', sid + '.json'),
    path.join(CTL, 'auto-turns', 'default.json'),
  ];
  for (const f of candidates) {
    const arr = readJson(f, null);
    if (Array.isArray(arr) && arr.length > 0) {
      const next = arr.shift();
      writeJson(f, arr);
      return next;
    }
  }
  return null;
}

function readStopRule(taskId) {
  return readJson(path.join(CTL, 'stop-rules', String(taskId) + '.json'), null);
}

function handleStopTask(msg) {
  const taskId = msg.request?.task_id;
  const rule = readStopRule(taskId) || { mode: 'normal' };
  appendLog({ kind: 'stop_task', sid, taskId, rule });

  if (rule.mode === 'silent') {
    // 故意既不回 control_response（或仅回 success）也不发终态，测试 15s 超时
    if (rule.ackSuccess) {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    }
    return;
  }
  if (rule.mode === 'error') {
    out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: rule.error || 'Simulated stop_task failure' } });
    return;
  }

  // 1) 普通后台子代理（local_agent）
  const ag = localAgents.get(taskId);
  if (ag && ag.status === 'running') {
    ag.status = rule.mode === 'race-done' ? 'completed' : 'stopped';
    emitSystem('task_notification', {
      task_id: ag.taskId,
      tool_use_id: ag.toolUseId,
      status: ag.status,
      summary: ag.status === 'completed' ? 'completed before stop' : 'stopped by user',
    });
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }

  // 2) 工作流内层子代理（匹配 wfRuns 中 agentId === taskId）
  for (const wf of wfRuns.values()) {
    const idx = wf.progress.findIndex((p) => p && p.type === 'workflow_agent' && p.agentId === taskId);
    if (idx >= 0) {
      if (rule.mode === 'race-done') {
        wf.progress[idx] = { ...wf.progress[idx], state: 'done', skipped: false };
      } else {
        wf.progress[idx] = { ...wf.progress[idx], state: 'error', error: 'skipped', skipped: true };
      }
      emitSystem('task_progress', {
        task_id: wf.wfTaskId,
        tool_use_id: wf.wfToolUseId,
        workflow_progress: wf.progress,
      });
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
      return;
    }
  }

  out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: 'No running task found: ' + taskId } });
}

async function runSteps(steps, userText) {
  for (const s of steps || []) {
    if (s.say !== undefined) {
      emitAssistant([{ type: 'text', text: String(s.say) }]);
    } else if (s.sleep) {
      await sleep(Number(s.sleep) || 0);
    } else if (s.touchFile) {
      const p = path.join(CTL, s.touchFile);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, String(process.pid));
    } else if (s.waitFile) {
      const target = path.join(CTL, s.waitFile);
      const t0 = Date.now();
      const maxWait = Number(s.timeoutMs) || 30_000;
      while (!fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(50);
    } else if (s.checkTool) {
      await checkToolPermission(s.checkTool.name, s.checkTool.input || {}, {
        label: s.checkTool.label || s.checkTool.name,
        toolUseId: s.checkTool.toolUseId,
        agentId: s.checkTool.agentId || null,
      });
    } else if (s.startLocalAgent) {
      const a = s.startLocalAgent;
      const t = { taskId: a.agentId, toolUseId: a.toolUseId, description: a.description || 'subagent', status: 'running' };
      localAgents.set(t.taskId, t);
      emitAssistant([{ type: 'tool_use', id: a.toolUseId, name: a.toolName || 'Agent', input: a.toolInput || { description: t.description, prompt: a.prompt || 'work', run_in_background: true } }], 'tool_use');
      emitSystem('task_started', {
        task_id: a.agentId,
        tool_use_id: a.toolUseId,
        description: t.description,
        task_type: 'local_agent',
        subagent_type: a.subagentType || 'general-purpose',
      });
      emitToolResult(a.toolUseId, a.resultText || ('Async agent launched. agentId: ' + a.agentId), {
        status: 'async_launched', agentId: a.agentId,
      });
      if (a.writeTranscript) {
        const subDir = path.join(projDir(), sid, 'subagents');
        fs.mkdirSync(subDir, { recursive: true });
        fs.writeFileSync(path.join(subDir, 'agent-' + a.agentId + '.jsonl'), JSON.stringify({
          isSidechain: true, agentId: a.agentId, sessionId: sid, cwd: process.cwd(),
          type: 'user', uuid: crypto.randomUUID(), parentUuid: null, timestamp: new Date().toISOString(),
          message: { role: 'user', content: a.prompt || 'work' },
        }) + '\\n');
        fs.writeFileSync(path.join(subDir, 'agent-' + a.agentId + '.meta.json'), JSON.stringify({
          agentType: a.subagentType || 'general-purpose', description: t.description, toolUseId: a.toolUseId,
        }));
      }
    } else if (s.completeLocalAgent) {
      const a = localAgents.get(s.completeLocalAgent.agentId);
      if (a && a.status === 'running') {
        a.status = s.completeLocalAgent.status || 'completed';
        emitSystem('task_notification', {
          task_id: a.taskId,
          tool_use_id: a.toolUseId,
          status: a.status,
          summary: s.completeLocalAgent.summary || 'done',
        });
      }
    } else if (s.startWorkflow) {
      const w = s.startWorkflow;
      const progress = Array.isArray(w.progress) ? JSON.parse(JSON.stringify(w.progress)) : [];
      wfRuns.set(w.toolUseId, { wfTaskId: w.taskId, wfToolUseId: w.toolUseId, runId: w.runId, progress });
      emitAssistant([{ type: 'tool_use', id: w.toolUseId, name: 'Workflow', input: w.toolInput || { scriptPath: w.scriptPath, resumeFromRunId: w.resumeFromRunId } }], 'tool_use');
      emitSystem('task_started', {
        task_id: w.taskId,
        tool_use_id: w.toolUseId,
        task_type: 'local_workflow',
        description: w.description || w.workflowName || 'workflow',
      });
      emitToolResult(w.toolUseId, 'Workflow launched in background.', {
        status: 'async_launched',
        taskId: w.taskId,
        taskType: 'local_workflow',
        workflowName: w.workflowName || 'wf',
        runId: w.runId,
      });
      if (progress.length) {
        emitSystem('task_progress', {
          task_id: w.taskId,
          tool_use_id: w.toolUseId,
          workflow_progress: progress,
        });
      }
    } else if (s.updateWorkflowProgress) {
      const u = s.updateWorkflowProgress;
      const wf = wfRuns.get(u.toolUseId);
      if (wf) {
        wf.progress = JSON.parse(JSON.stringify(u.progress));
        emitSystem('task_progress', {
          task_id: wf.wfTaskId,
          tool_use_id: wf.wfToolUseId,
          workflow_progress: wf.progress,
        });
      }
    } else if (s.finishWorkflow) {
      const f = s.finishWorkflow;
      const wf = wfRuns.get(f.toolUseId);
      if (wf) {
        emitSystem('task_notification', {
          task_id: wf.wfTaskId,
          tool_use_id: wf.wfToolUseId,
          status: f.status || 'completed',
          summary: f.summary || 'workflow done',
        });
        wfRuns.delete(f.toolUseId);
      }
    } else if (s.updateSnapshot) {
      const u = s.updateSnapshot;
      const snapPath = path.join(projDir(), sid, 'workflows', u.runId + '.json');
      const cur = readJson(snapPath, {});
      const next = { ...cur, ...u.patch };
      writeJson(snapPath, next);
      appendLog({ kind: 'snapshot_update', sid, runId: u.runId, status: next.status });
    } else if (s.appendSubagentFollowup) {
      const a = s.appendSubagentFollowup;
      const subPath = path.join(projDir(), sid, 'subagents', 'agent-' + a.agentId + '.jsonl');
      const now = new Date().toISOString();
      const base = { isSidechain: true, agentId: a.agentId, sessionId: sid, cwd: process.cwd(), userType: 'external', entrypoint: 'sdk-ts', version: '2.1.358', gitBranch: '', timestamp: now };
      fs.appendFileSync(subPath, JSON.stringify({ ...base, type: 'user', uuid: crypto.randomUUID(), parentUuid: null, message: { role: 'user', content: a.userMessage } }) + '\\n');
      fs.appendFileSync(subPath, JSON.stringify({ ...base, type: 'assistant', uuid: crypto.randomUUID(), parentUuid: null, message: { id: 'msg_sub_' + crypto.randomBytes(4).toString('hex'), type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: a.replyText }], stop_reason: 'end_turn', usage: USAGE } }) + '\\n');
      appendLog({ kind: 'subagent_append', sid, agentId: a.agentId, userMessage: a.userMessage, replyText: a.replyText });
    } else if (s.emit) {
      out({ session_id: sid, uuid: crypto.randomUUID(), ...s.emit });
    }
  }
}

// 后台命令监听（用于在回合结束后持续触发工作流收尾、普通子代理完成等异步事件）
const bgActions = new Set();
setInterval(() => {
  const actDir = path.join(CTL, 'actions');
  if (!fs.existsSync(actDir)) return;
  for (const name of fs.readdirSync(actDir).sort()) {
    if (!name.endsWith('.json') || bgActions.has(name)) continue;
    const p = path.join(actDir, name);
    const act = readJson(p, null);
    if (!act || (act.sid && act.sid !== sid)) continue;
    bgActions.add(name);
    try { fs.unlinkSync(p); } catch {}
    void runSteps(Array.isArray(act.steps) ? act.steps : [act], '');
  }
}, 60);

const queue = [];
let running = false;
async function runTurn(text, uuid) {
  if (uuid) out({ type: 'command_lifecycle', session_id: sid, uuid: crypto.randomUUID(), command_uuid: uuid, state: 'started' });
  const scriptMatch = /R317_SCRIPT:([A-Za-z0-9_.-]+)/.exec(text);
  let scriptObj = scriptMatch ? readJson(path.join(CTL, 'scripts', scriptMatch[1] + '.json'), null) : null;
  if (!scriptObj) scriptObj = dequeueAutoScript();
  const steps = Array.isArray(scriptObj) ? scriptObj : (scriptObj && Array.isArray(scriptObj.steps) ? scriptObj.steps : [{ say: 'R317_OK:' + String(text).slice(0, 60) }]);

  appendMainRecord({ type: 'user', isMeta: false, permissionMode: curMode, message: { role: 'user', content: text } });
  emitSystem('init', {
    cwd: process.cwd(),
    model: MODEL,
    tools: ['Workflow', 'Agent', 'SendMessage', 'ToolSearch', 'Bash', 'Read', 'Write', 'Edit'],
    mcp_servers: [],
    permissionMode: curMode,
    claude_code_version: '2.1.358',
    capabilities: CAPS,
  });
  appendLog({ kind: 'turn', sid, mode: curMode, text });

  await runSteps(steps, text);
  if (!scriptObj || !scriptObj.noResult) {
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R317_DONE', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage: USAGE });
  }
  if (uuid) out({ type: 'command_lifecycle', session_id: sid, uuid: crypto.randomUUID(), command_uuid: uuid, state: 'completed' });
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const item = queue.shift();
      await runTurn(item.text, item.uuid);
    }
  } finally {
    running = false;
  }
}

let keepAliveOnClose = false;
let keepAliveTimer = null;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }
  appendLog({ kind: 'stdin', sid, msgType: msg.type, subtype: msg.request?.subtype || msg.response?.subtype || null, request: msg.type === 'control_request' ? msg.request : undefined });

  if (msg.type === 'control_response') {
    const rid = msg.response?.request_id;
    const fn = rid && pendingHostReqs.get(rid);
    if (fn) { pendingHostReqs.delete(rid); fn(msg.response); }
    return;
  }

  if (msg.type === 'control_request') {
    const req = msg.request || {};
    const c = cfg();
    if (req.subtype === 'initialize') {
      // 解析宿主注册的 PreToolUse hooks
      preToolUseHooks.length = 0;
      const pre = req.hooks && req.hooks.PreToolUse;
      if (Array.isArray(pre)) {
        for (const group of pre) {
          const ids = Array.isArray(group?.hookCallbackIds) ? group.hookCallbackIds : [];
          for (const cid of ids) preToolUseHooks.push({ callbackId: cid, matcher: group?.matcher || null });
        }
      }
      if (c.initFail) {
        if (c.keepAliveOnInitFail) {
          keepAliveOnClose = true;
          if (!keepAliveTimer) keepAliveTimer = setTimeout(() => process.exit(0), 20_000);
        }
        out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: String(c.initFail) } });
        return;
      }
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands: [], output_style: 'default', available_output_styles: ['default'], settings_applied: true, mcp_servers_applied: true } } });
      return;
    }
    if (req.subtype === 'set_permission_mode') {
      curMode = req.mode || curMode;
      appendLog({ kind: 'set_permission_mode', sid, mode: curMode });
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: curMode } } });
      return;
    }
    if (req.subtype === 'stop_task') {
      handleStopTask(msg);
      return;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }

  if (msg.type === 'user') {
    const content = msg.message?.content;
    const text = typeof content === 'string' ? content : (Array.isArray(content) ? content.map((b) => b?.text || '').join('') : '');
    const uuid = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
    if (uuid) out({ type: 'command_lifecycle', session_id: sid, uuid: crypto.randomUUID(), command_uuid: uuid, state: 'queued' });
    queue.push({ text, uuid });
    void pump();
  }
});
rl.on('close', () => {
  if (keepAliveOnClose) return;
  process.exit(0);
});
`;
}

/** 创建隔离后端实例（严格独占端口段 6741-6769）。 */
export async function createIsolatedServer(tag, {
  cliConfig = {},
  extraEnv = {},
  portRange = [MIN_PORT, MAX_PORT],
  noFakeCli = false,
} = {}) {
  if (process.platform === 'win32' && !noFakeCli) {
    throw new Error(
      'Windows 下禁止以 .cmd 假 CLI 写入 claude-bin.json；需聊天进程的用例请标注 { skip: WIN_SDK_FAKE_CLI_SKIP }，纯无 CLI 接口用例请传 { noFakeCli: true }',
    );
  }
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `r317-${tag}-`)));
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

  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true,
    mcpServers: {},
    projects: { [ws]: { hasTrustDialogAccepted: true } },
  }, null, 2));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: {} }, null, 2));

  let cliShim = null;
  if (!noFakeCli) {
    const fakeCliMjs = path.join(binDir, 'fake-claude.mjs');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(fakeCliMjs, generateFakeCliSource(), 'utf8');
    cliShim = writePosixNodeShim(binDir, 'claude', fakeCliMjs);
    fs.writeFileSync(path.join(ctl, 'config.json'), JSON.stringify({
      version: '2.1.358 (Claude Code)',
      ...cliConfig,
    }, null, 2));
    fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), JSON.stringify({ path: cliShim }, null, 2));
  }

  const projectHash = encodeProjectDir(ws);
  const projectDir = path.join(home, '.claude', 'projects', projectHash);
  fs.mkdirSync(projectDir, { recursive: true });

  let port = null;
  let child = null;
  let stdout = '';
  let stderr = '';
  let base = '';
  let ready = null;

  const nodeArgs = fs.existsSync(CU_PRELOAD)
    ? ['--import', pathToFileURL(CU_PRELOAD).href, SERVER_ENTRY]
    : [SERVER_ENTRY];

  for (let attempt = 0; attempt < 3; attempt += 1) {
    port = await findFreePort(portRange);
    stdout = '';
    stderr = '';
    const env = buildIsolatedEnv({ home, tmpDir, port, extraEnv: { R317_CTL_DIR: ctl, ...extraEnv } });
    child = spawn(process.execPath, nodeArgs, { cwd: WORKTREE, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
    tmp, home, tmpDir, ctl, ws, projectHash, projectDir, port, base, child, cliShim,
    getStdout: () => stdout,
    getStderr: () => stderr,

    setCliConfig(patch) {
      const f = path.join(ctl, 'config.json');
      const cur = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
      fs.writeFileSync(f, JSON.stringify({ ...cur, ...patch }, null, 2));
    },

    writeScript(name, def) {
      const dir = path.join(ctl, 'scripts');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(def, null, 2));
    },

    enqueueAutoTurns(sid, turns) {
      const dir = path.join(ctl, 'auto-turns');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${sid || 'default'}.json`), JSON.stringify(turns, null, 2));
    },

    setStopRule(taskId, rule) {
      const dir = path.join(ctl, 'stop-rules');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${taskId}.json`), JSON.stringify(rule, null, 2));
    },

    pushAction(sid, steps) {
      const dir = path.join(ctl, 'actions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}.json`), JSON.stringify({ sid, steps }));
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

    clearCliLogs() {
      const f = path.join(ctl, 'cli.jsonl');
      if (fs.existsSync(f)) fs.writeFileSync(f, '');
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

    openSse(pid) {
      const events = [];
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
              try { events.push(JSON.parse(dataLines.join('\n'))); } catch {}
            }
          }
        } catch {} finally { ended = true; }
      })();
      return {
        events,
        done,
        get ended() { return ended; },
        waitEvent: (pred, ms = 15_000) => waitFor(() => events.find(pred) || null, ms, 40),
        close: () => { try { ctrl.abort(); } catch {} },
      };
    },

    async stop() {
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
      if (cliPids.size > 0) {
        const isAlive = (p) => {
          try { process.kill(p, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
        };
        const deadline = Date.now() + 1_000;
        while (Date.now() < deadline && [...cliPids].some(isAlive)) {
          await sleep(40);
        }
      }
      releasePort(port);
      const TRANSIENT_RM_CODES = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM']);
      const maxPasses = 5;
      for (let attempt = 0; attempt < maxPasses; attempt += 1) {
        try {
          await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 });
          break;
        } catch (err) {
          if (err?.code === 'ENOENT') break;
          if (!TRANSIENT_RM_CODES.has(err?.code)) throw err;
          if (attempt + 1 < maxPasses) {
            await sleep(150 * (attempt + 1));
          } else {
            process.stderr.write(`[r317-harness] cleanup skipped residual ${err.code} on ${tmp}\n`);
          }
        }
      }
    },
  };

  return inst;
}

// ───────────────────────── 原生磁盘夹具辅助工具 ─────────────────────────

/** 断言响应正文中不泄露本机用户主目录、临时目录、工作区、脚本或转写文件绝对路径。 */
export function assertNoPathLeak(text, inst, context = '') {
  const s = String(text || '');
  const needles = [
    inst.tmp,
    inst.home,
    inst.ws,
    '.claude/projects',
    'workflows/scripts',
    'journal.jsonl',
  ].filter(Boolean);
  for (const n of needles) {
    assert.equal(s.includes(n), false, `${context} 响应正文泄露了本机路径碎片 ${JSON.stringify(n)}: ${s.slice(0, 400)}`);
  }
  assert.equal(/\/Users\/|\/home\/|\/private\/var\/|[A-Za-z]:\\/.test(s), false, `${context} 响应正文泄露了绝对路径: ${s.slice(0, 400)}`);
}

/** 写入母会话基础转写文件（支持指定 cwd 与 permissionMode）。 */
export function writeMainSession(inst, sid, { cwd = inst.ws, permissionMode = 'default', extraRecords = [], omitCwd = false } = {}) {
  const file = path.join(inst.projectDir, `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const base = {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'sdk-ts',
    ...(omitCwd ? {} : { cwd }),
    sessionId: sid,
    version: '2.1.358',
    gitBranch: '',
  };
  const now = Date.now() - 60_000;
  const ts = (off) => new Date(now + off * 1000).toISOString();
  const lines = [
    { type: 'summary', summary: 'r317 test session', leafUuid: crypto.randomUUID() },
    {
      ...base,
      type: 'user',
      isMeta: false,
      permissionMode,
      uuid: crypto.randomUUID(),
      parentUuid: null,
      timestamp: ts(1),
      message: { role: 'user', content: 'r317 initial turn' },
    },
    ...extraRecords.map((r, i) => ({
      ...base,
      uuid: crypto.randomUUID(),
      parentUuid: null,
      timestamp: ts(2 + i),
      ...r,
    })),
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return file;
}

/**
 * 落盘一份原生工作流快照 + 持久化脚本 + 执行日志 journal.jsonl。
 * 目录与字段严格遵循 Claude Code CLI 2.1.358 外部协议：
 * - 快照：<projectDir>/<sid>/workflows/<runId>.json
 * - 脚本：<projectDir>/<sid>/workflows/scripts/<scriptRelName>
 * - 日志：<projectDir>/<sid>/subagents/workflows/<runId>/journal.jsonl
 */
export function seedWorkflowFixture(inst, {
  sid = crypto.randomUUID(),
  runId = `wf_${crypto.randomBytes(4).toString('hex')}-001`,
  workflowName = 'r317-demo-workflow',
  status = 'stopped',
  summary = 'stopped mid-run',
  scriptRelName = 'wf.mjs',
  scriptContent = "export const meta = { name: 'r317-demo-workflow' };\nexport default async function(ctx) { return ctx.args; }\n",
  writeScript = true,
  customScriptPath = undefined,
  writeJournal = true,
  journalContent = null,
  args = undefined,
  workflowProgress = null,
  writeMain = true,
  mainCwd = inst.ws,
  mainPermissionMode = 'default',
  omitMainCwd = false,
  rawSnapshotContent = null,
} = {}) {
  const wfDir = path.join(inst.projectDir, sid, 'workflows');
  const scriptsDir = path.join(wfDir, 'scripts');
  const subWfDir = path.join(inst.projectDir, sid, 'subagents', 'workflows', runId);
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(subWfDir, { recursive: true });

  const defaultScriptPath = path.join(scriptsDir, scriptRelName);
  if (writeScript && customScriptPath === undefined) {
    fs.mkdirSync(path.dirname(defaultScriptPath), { recursive: true });
    fs.writeFileSync(defaultScriptPath, scriptContent, 'utf8');
  }
  const scriptPath = customScriptPath !== undefined
    ? customScriptPath
    : (fs.existsSync(defaultScriptPath) ? fs.realpathSync(defaultScriptPath) : defaultScriptPath);

  const journalPath = path.join(subWfDir, 'journal.jsonl');
  if (writeJournal) {
    const content = journalContent !== null
      ? journalContent
      : JSON.stringify({ type: 'step_done', runId, step: 'stepA', timestamp: new Date().toISOString() }) + '\n';
    fs.writeFileSync(journalPath, content, 'utf8');
  }

  const progress = workflowProgress || [
    { type: 'workflow_phase', index: 0, title: '阶段一' },
    { type: 'workflow_agent', index: 0, label: '步骤A', phaseIndex: 0, phaseTitle: '阶段一', agentId: 'ag_stepa001', agentType: 'general-purpose', state: 'done', cached: false },
    { type: 'workflow_agent', index: 1, label: '步骤B', phaseIndex: 0, phaseTitle: '阶段一', agentId: 'ag_stepb002', agentType: 'general-purpose', state: 'error', error: 'skipped', skipped: true },
    { type: 'workflow_agent', index: 2, label: '步骤C', phaseIndex: 0, phaseTitle: '阶段一', state: 'queued' },
  ];

  const snapPath = path.join(wfDir, `${runId}.json`);
  if (rawSnapshotContent !== null) {
    fs.writeFileSync(snapPath, rawSnapshotContent, 'utf8');
  } else {
    const snap = {
      runId,
      workflowName,
      status,
      summary,
      ...(scriptPath !== null ? { scriptPath } : {}),
      ...(args !== undefined ? { args } : {}),
      workflowProgress: progress,
    };
    fs.writeFileSync(snapPath, JSON.stringify(snap, null, 2), 'utf8');
  }

  const toolUseId = `toolu_wf_${crypto.randomBytes(4).toString('hex')}`;
  if (writeMain) {
    writeMainSession(inst, sid, {
      cwd: mainCwd,
      permissionMode: mainPermissionMode,
      omitCwd: omitMainCwd,
      extraRecords: [
        {
          type: 'assistant',
          message: {
            id: `msg_wf_${crypto.randomBytes(3).toString('hex')}`,
            type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
            content: [{ type: 'tool_use', id: toolUseId, name: 'Workflow', input: { scriptPath } }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        },
        {
          type: 'user',
          isMeta: false,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'Workflow launched.' }] },
          toolUseResult: { status: 'async_launched', taskId: 'twf001', taskType: 'local_workflow', workflowName, runId },
        },
      ],
    });
  }

  return { sid, runId, workflowName, toolUseId, snapPath, scriptPath, journalPath, wfDir, scriptsDir, subWfDir };
}

/**
 * 落盘历史已结束普通子代理（或工作流内子代理 / 分支复制品）及母会话归属记录。
 */
export function seedSubagentFixture(inst, {
  sid = crypto.randomUUID(),
  agents = null,
  mainCwd = inst.ws,
  mainPermissionMode = 'default',
  omitMainCwd = false,
  workflowRunId = null,
  workflowAgentId = null,
  workflowToolUseId = null,
} = {}) {
  const list = agents || [{
    toolUseId: `toolu_sub_${crypto.randomBytes(4).toString('hex')}`,
    agentId: `ag_${crypto.randomBytes(5).toString('hex')}`,
    description: '首轮调研子代理',
    prompt: '请记住秘密代号 ALPHA-7429 并汇报',
    reply: '已记住代号 ALPHA-7429，首轮调研完成。',
    writeTranscript: true,
    finished: true,
  }];

  const extraRecords = [];
  const baseTs = Date.now() - 120_000;
  for (const a of list) {
    extraRecords.push({
      type: 'assistant',
      message: {
        id: `msg_subcall_${crypto.randomBytes(3).toString('hex')}`,
        type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
        content: [{ type: 'tool_use', id: a.toolUseId, name: 'Agent', input: { description: a.description || 'sub', prompt: a.prompt || 'do', subagent_type: 'general-purpose' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    if (a.finished !== false) {
      extraRecords.push({
        type: 'user',
        isMeta: false,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: a.toolUseId, content: [{ type: 'text', text: a.reply || 'done' }] }] },
        toolUseResult: { status: 'completed', agentId: a.agentId, agentType: 'general-purpose', content: [{ type: 'text', text: a.reply || 'done' }] },
      });
    } else {
      extraRecords.push({
        type: 'user',
        isMeta: false,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: a.toolUseId, content: `Async agent launched. agentId: ${a.agentId}` }] },
        toolUseResult: { status: 'async_launched', agentId: a.agentId },
      });
    }
    if (a.writeTranscript !== false) {
      const subDir = path.join(inst.projectDir, sid, 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      const subBase = { isSidechain: true, agentId: a.agentId, sessionId: sid, cwd: mainCwd, userType: 'external', entrypoint: 'sdk-ts', version: '2.1.358', gitBranch: '' };
      const lines = [
        { ...subBase, type: 'user', uuid: crypto.randomUUID(), parentUuid: null, timestamp: new Date(baseTs + 1000).toISOString(), message: { role: 'user', content: a.prompt || 'do' } },
        { ...subBase, type: 'assistant', uuid: crypto.randomUUID(), parentUuid: null, timestamp: new Date(baseTs + 2000).toISOString(), message: { id: `msg_sub_${crypto.randomBytes(3).toString('hex')}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: a.reply || 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 15, output_tokens: 8 } } },
      ];
      fs.writeFileSync(path.join(subDir, `agent-${a.agentId}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
      fs.writeFileSync(path.join(subDir, `agent-${a.agentId}.meta.json`), JSON.stringify({
        agentType: 'general-purpose', description: a.description || 'sub', toolUseId: a.toolUseId,
      }), 'utf8');
    }
  }

  if (workflowRunId && workflowAgentId) {
    const wfTu = workflowToolUseId || `toolu_wf_${crypto.randomBytes(4).toString('hex')}`;
    extraRecords.push({
      type: 'assistant',
      message: {
        id: `msg_wfc_${crypto.randomBytes(3).toString('hex')}`,
        type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
        content: [{ type: 'tool_use', id: wfTu, name: 'Workflow', input: { script: 'await agent("wf")' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    extraRecords.push({
      type: 'user',
      isMeta: false,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: wfTu, content: 'Workflow completed.' }] },
      toolUseResult: { status: 'completed', taskId: 'twf999', taskType: 'local_workflow', workflowName: 'wf-sub', runId: workflowRunId },
    });
    const wfSubDir = path.join(inst.projectDir, sid, 'subagents', 'workflows', workflowRunId);
    fs.mkdirSync(wfSubDir, { recursive: true });
    const subBase = { isSidechain: true, agentId: workflowAgentId, sessionId: sid, cwd: mainCwd, userType: 'external', entrypoint: 'sdk-ts', version: '2.1.358', gitBranch: '' };
    fs.writeFileSync(path.join(wfSubDir, `agent-${workflowAgentId}.jsonl`), [
      { ...subBase, type: 'user', uuid: crypto.randomUUID(), parentUuid: null, timestamp: new Date(baseTs + 3000).toISOString(), message: { role: 'user', content: 'workflow inner task' } },
      { ...subBase, type: 'assistant', uuid: crypto.randomUUID(), parentUuid: null, timestamp: new Date(baseTs + 4000).toISOString(), message: { id: 'msg_wfsub_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'workflow inner done' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(wfSubDir, `agent-${workflowAgentId}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', spawnDepth: 1 }), 'utf8');
  }

  writeMainSession(inst, sid, { cwd: mainCwd, permissionMode: mainPermissionMode, omitCwd: omitMainCwd, extraRecords });
  return { sid, agents: list };
}

/** 在隔离临时 HOME 下构造外部进程会话占用登记文件。 */
export function seedExternalSessionLock(inst, sid, pid = process.pid) {
  const sessDir = path.join(inst.home, '.claude', 'sessions');
  fs.mkdirSync(sessDir, { recursive: true });
  const lockFile = path.join(sessDir, `${pid}.json`);
  fs.writeFileSync(lockFile, JSON.stringify({ pid, sessionId: sid, startedAt: Date.now() }), 'utf8');
  return lockFile;
}
