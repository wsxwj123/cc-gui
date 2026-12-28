// r321-doctor-and-mcp-arg-rules 黑盒验收测试公共脚手架（零项目内部模块导入）
// 职责：
// 1. 独占端口段 6771–6799 动态探测空闲端口（严禁触碰 6677/6689/6710/8788/8789/8798/8799）
// 2. 创建完全隔离的临时 HOME / TMPDIR / 工作区 / 受控假 claude CLI 桩
// 3. 拉起真实 `node server/index.js`，退出时仅按自身记录的 pid 兜底终止并重试清理临时目录
// 4. 封装 HTTP / SSE / WebSocket 对外契约调用
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
const CU_PRELOAD = path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');

export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows Agent SDK spawn 仅接受原生 .exe，跳过依赖假 CLI stream-json 的运行时会话测试'
  : false;

// 受保护端口集合（含 6677 / 6689 / 6710 与两路代理端口）
const RESERVED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export const PORT_MIN = 6771;
export const PORT_MAX = 6799;
const allocatedPorts = new Set();
const activeChildren = new Set();

process.on('exit', () => {
  for (const pid of activeChildren) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
});

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await Promise.resolve().then(() => fn()).catch(() => null);
    if (val) return val;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

export function removeDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // 尝试修复只读目录/文件权限后再删
    try {
      const stack = [dir];
      while (stack.length) {
        const cur = stack.pop();
        try { fs.chmodSync(cur, 0o700); } catch {}
        let entries = [];
        try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch {}
        for (const e of entries) {
          const full = path.join(cur, e.name);
          if (e.isSymbolicLink()) continue;
          if (e.isDirectory()) stack.push(full);
          else { try { fs.chmodSync(full, 0o600); } catch {} }
        }
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
}

export async function findFreePort([minPort = PORT_MIN, maxPort = PORT_MAX] = []) {
  const lo = Math.max(PORT_MIN, minPort);
  const hi = Math.min(PORT_MAX, maxPort);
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

export function buildIsolatedEnv({ home, tmpDir, port, binDir = null, extraEnv = {}, stripPathToNodeOnly = false }) {
  const env = { ...process.env };
  const inheritedPath = env.PATH || env.Path || env.path || '';
  for (const k of Object.keys(env)) {
    if (/^(path|anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|cua_|openai_|github_token|gh_token)/i.test(k)) {
      delete env[k];
    }
  }
  let effectivePath = inheritedPath;
  if (stripPathToNodeOnly) {
    effectivePath = binDir || '';
  } else if (binDir) {
    effectivePath = `${binDir}${path.delimiter}${inheritedPath}`;
  }
  Object.assign(env, {
    PATH: effectivePath,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CU_TEST_HOME: home,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    CGUI_NO_OPEN: '1',
    CGUI_OPEN_BROWSER: '0',
    CGUI_DISABLE_FILE_WATCHER: '1',
    DISABLE_AUTOUPDATER: '1',
  });
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined) delete env[k];
    else env[k] = String(v);
  }
  return env;
}

function writeCliShim(dir, targetMjsPath) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, 'claude.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${targetMjsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(dir, 'claude');
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${targetMjsPath}" "$@"\n`, { mode: 0o755 });
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

/** 默认的正常 `claude doctor` 输出报告样本 */
export function makeStandardDoctorReport({
  running = 'npm-global (2.1.358)',
  platform = 'darwin-arm64',
  search = 'OK (bundled)',
  autoUpdates = 'enabled',
  connectivityLine = 'API (127.0.0.1): answered HTTP 200 in 1 ms',
  invalidSettings = [],
  ruleWarnings = [],
  warnings = [],
  remoteControl = ['Remote Control: disabled'],
  machine = ['OS: test-os'],
} = {}) {
  const lines = [
    'Diagnostics',
    ` └ Currently running: ${running}`,
    ` └ Path: /fake/bin/claude`,
    ` └ Platform: ${platform}`,
    ` └ Search: ${search}`,
    ` └ Auto-updates: ${autoUpdates}`,
    '',
    'Connectivity',
    ` └ ${connectivityLine}`,
  ];
  if (invalidSettings.length) {
    lines.push('', 'Invalid Settings', ...invalidSettings.map((x) => ` └ ${x}`));
  }
  if (ruleWarnings.length) {
    lines.push('', 'Rule Warnings', ...ruleWarnings.map((x) => ` └ ${x}`));
  }
  if (warnings.length) {
    lines.push('', 'Warnings', ...warnings.map((x) => ` └ ${x}`));
  }
  if (remoteControl.length) {
    lines.push('', 'Remote Control', ...remoteControl.map((x) => ` └ ${x}`));
  }
  if (machine.length) {
    lines.push('', 'Machine', ...machine.map((x) => ` └ ${x}`));
  }
  return lines.join('\n') + '\n';
}

/** 生成跨平台受控假 CLI 源码（支持 doctor / workspace-trust / --version / stream-json） */
function generateFakeCliSource() {
  return `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const CTL = process.env.R321_CTL_DIR;
const LOG_FILE = path.join(CTL, 'cli.jsonl');
const CFG_FILE = path.join(CTL, 'config.json');
const DOCTOR_CFG_FILE = path.join(CTL, 'doctor-config.json');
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

// 1. doctor 子命令
if (argv[0] === 'doctor' && !argv.includes('--input-format')) {
  const dcfg = readJson(DOCTOR_CFG_FILE, {}) || {};
  const hasCfgDir = Object.prototype.hasOwnProperty.call(process.env, 'CLAUDE_CONFIG_DIR');
  const rawCfgDir = hasCfgDir ? process.env.CLAUDE_CONFIG_DIR : undefined;
  let cwdReal = process.cwd();
  try { cwdReal = fs.realpathSync(cwdReal); } catch {}
  appendLog({
    kind: 'doctor',
    argv,
    cwd: process.cwd(),
    cwdReal,
    hasClaudeConfigDir: hasCfgDir,
    claudeConfigDir: rawCfgDir ?? null,
    mode: dcfg.mode || 'raw',
  });

  // 模拟真实 CLI 遇到未展开 ~ 时会在当前目录错误建出字面 ~ 目录（用于校验服务端 409 防护）
  if (rawCfgDir && rawCfgDir.startsWith('~')) {
    try { fs.mkdirSync(path.join(process.cwd(), '~'), { recursive: true }); } catch {}
  }

  const runDoctor = async () => {
    if (dcfg.mode === 'hang') {
      if (dcfg.spawnGrandchildPidFile) {
        const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        try { fs.writeFileSync(path.join(CTL, dcfg.spawnGrandchildPidFile), String(g.pid)); } catch {}
      }
      if (dcfg.arrivedFile) {
        try { fs.writeFileSync(path.join(CTL, dcfg.arrivedFile), String(process.pid)); } catch {}
      }
      setInterval(() => {}, 1000);
      return;
    }

    if (dcfg.mode === 'wait_gate') {
      const seqFile = path.join(CTL, dcfg.arrivedLogFile || 'doctor-arrived.jsonl');
      try {
        fs.appendFileSync(seqFile, JSON.stringify({ pid: process.pid, cwd: cwdReal, t: Date.now() }) + '\\n');
      } catch {}
      const releasePath = path.join(CTL, dcfg.releaseFile || 'doctor-release');
      const deadline = Date.now() + (Number(dcfg.maxWaitMs) || 20_000);
      while (!fs.existsSync(releasePath) && Date.now() < deadline) {
        await sleep(30);
      }
    }

    if (typeof dcfg.delayMs === 'number' && dcfg.delayMs > 0) {
      await sleep(dcfg.delayMs);
    }

    const stdoutText = typeof dcfg.stdout === 'string'
      ? dcfg.stdout
      : 'Diagnostics\\n └ Currently running: npm-global (2.1.358)\\n └ Platform: darwin-arm64\\n └ Search: OK (bundled)\\n └ Auto-updates: enabled\\n\\nConnectivity\\n └ API (127.0.0.1): answered HTTP 200 in 1 ms\\n';
    const stderrText = typeof dcfg.stderr === 'string' ? dcfg.stderr : '';
    const writeAndFlush = (stream, text) => {
      if (!text) return Promise.resolve();
      return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        stream.on('error', finish);
        try {
          stream.write(text, finish);
        } catch {
          finish();
        }
      });
    };
    await Promise.all([
      writeAndFlush(process.stdout, stdoutText),
      writeAndFlush(process.stderr, stderrText),
    ]);
    process.exit(Number.isInteger(dcfg.exitCode) ? dcfg.exitCode : 0);
  };
  void runDoctor();
} else if (argv[0] === 'workspace-trust') {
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
} else if (argv.includes('--version') || argv.includes('-v')) {
  const ver = cfg().version || '2.1.358 (Claude Code)';
  appendLog({ kind: 'version', argv, version: ver });
  console.log(ver);
  process.exit(0);
} else if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
} else if (['mcp', 'plugin', 'config', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  appendLog({ kind: 'subcmd', argv });
  process.exit(0);
} else {
  // stream-json 交互模式（模拟真实 claude CLI 2.1.358 原生 permissions.deny/ask/allow 与控制协议）
  const interactive = argv.includes('--input-format');
  let sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
  let curMode = argOf('--permission-mode') || 'default';
  const MODEL = argOf('--model') || 'claude-sonnet-4-6';

  const BS = String.fromCharCode(92);

  function isStrictAbsConfigDir(raw) {
    if (typeof raw !== 'string' || !raw || raw.trim() !== raw) return false;
    if (/[\\x00-\\x1f\\x7f]/.test(raw)) return false;
    if (process.platform === 'win32') {
      if (/^[A-Za-z]:/.test(raw) && (raw[2] === '/' || raw[2] === BS)) {
        return !/[?*:]/.test(raw.slice(2));
      }
      if (raw.startsWith(BS + BS) && !raw.startsWith(BS + BS + BS)) {
        const c2 = raw[2];
        if ((c2 === '?' || c2 === '.') && raw[3] === BS) return false;
        const rest = raw.slice(2);
        if (/[?*:/]/.test(rest)) return false;
        const parts = rest.split(BS);
        const host = parts[0] || '';
        const share = parts[1] || '';
        if (!host || /\\s/.test(host) || host === '.' || host === '..') return false;
        const shareTrim = share.trim();
        if (!shareTrim || shareTrim === '.' || shareTrim === '..') return false;
        return true;
      }
      return false;
    }
    return raw.startsWith('/');
  }

  function resolveEffectiveConfigDir() {
    const raw = process.env.CLAUDE_CONFIG_DIR;
    if (isStrictAbsConfigDir(raw)) return raw;
    return path.join(process.env.HOME || process.env.USERPROFILE || '.', '.claude');
  }

  function loadStartupPermissions() {
    const configDir = resolveEffectiveConfigDir();
    const settingsObj = readJson(path.join(configDir, 'settings.json'), null);
    const perms = settingsObj && typeof settingsObj === 'object' && !Array.isArray(settingsObj)
      && settingsObj.permissions && typeof settingsObj.permissions === 'object' && !Array.isArray(settingsObj.permissions)
      ? settingsObj.permissions
      : {};
    const toList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length > 0) : []);
    return {
      configDir,
      deny: toList(perms.deny),
      ask: toList(perms.ask),
      allow: toList(perms.allow),
    };
  }

  function globToRegExp(pattern, flags = '') {
    const escaped = pattern.replace(/[.+?^$(){}|[\\]\\\\]/g, '\\\\$&').replace(/\\*/g, '[\\\\s\\\\S]*');
    return new RegExp('^' + escaped + '$', flags);
  }

  function stringifyParamValue(val) {
    if (typeof val === 'string') return val;
    if (val === null || typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') {
      return String(val);
    }
    try { return JSON.stringify(val); } catch { return String(val); }
  }

  function matchPermissionRule(rule, toolName, toolInput, { allowParamRule = true, allowWildcardServer = true } = {}) {
    if (typeof rule !== 'string' || !rule || rule.trim() !== rule) return false;
    const lp = rule.indexOf('(');
    if (lp < 0) {
      if (rule.includes(')')) return false;
      if (rule === toolName) return true;
      if (rule.startsWith('mcp__')) {
        const body = rule.slice(5);
        if (!body || /\\s/.test(body) || body.startsWith('__') || body.endsWith('__') || body.includes('____')) return false;
        const sepIdx = body.indexOf('__');
        const serverPart = sepIdx < 0 ? body : body.slice(0, sepIdx);
        if (!allowWildcardServer && serverPart.includes('*')) return false;
        if (!rule.includes('*')) {
          if (sepIdx < 0) return toolName.startsWith(rule + '__');
          return false;
        }
        if (rule === 'mcp__*') return toolName.startsWith('mcp__');
        return globToRegExp(rule).test(toolName);
      }
      return false;
    }

    if (!rule.endsWith(')')) return false;
    const head = rule.slice(0, lp);
    const spec = rule.slice(lp + 1, -1);
    if (!head || head.includes(')') || !spec.trim()) return false;

    if (head.startsWith('mcp__')) {
      if (!allowParamRule) return false;
      const body = head.slice(5);
      if (!body || body.includes('*') || /\\s/.test(body) || !body.includes('__') || body.startsWith('__') || body.endsWith('__') || body.includes('____')) {
        return false;
      }
      if (head !== toolName) return false;
      const colonIdx = spec.indexOf(':');
      if (colonIdx < 0) return false;
      const param = spec.slice(0, colonIdx).trim();
      const pattern = spec.slice(colonIdx + 1).trim();
      if (!param || /\\s/.test(param) || !pattern) return false;
      if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return false;
      if (!Object.prototype.hasOwnProperty.call(toolInput, param)) return false;
      const rawVal = toolInput[param];
      if (rawVal === undefined) return false;
      const valStr = stringifyParamValue(rawVal).trim();
      return globToRegExp(pattern, 'i').test(valStr);
    }

    return false;
  }

  function findMatchedRule(rules, toolName, toolInput, opts) {
    for (const r of rules) {
      if (matchPermissionRule(r, toolName, toolInput, opts)) return r;
    }
    return null;
  }

  function isHostAllowed(resp) {
    if (!resp || typeof resp !== 'object') return false;
    if (resp.subtype && resp.subtype !== 'success') return false;
    const inner = resp.response && typeof resp.response === 'object' ? resp.response : resp;
    return inner.behavior === 'allow';
  }

  // 启动时读取一次生效配置目录的 settings.json（反映真实 CLI 进程级配置快照，用于检验服务端热刷新）
  const startupPerms = loadStartupPermissions();

  appendLog({ kind: 'session_start', sid, cwd: process.cwd(), argv, interactive, mode: curMode, startupPerms });

  if (!interactive) {
    const printArg = argOf('-p');
    if (printArg !== undefined) {
      out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
      out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'title', duration_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
    }
    process.exit(0);
  }

  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const pendingHostReqs = new Map();
  let preToolUseMatchers = [];

  function matcherMatchesTool(matcher, toolName) {
    if (!matcher || matcher === '*') return true;
    try {
      return new RegExp('^(' + matcher + ')$').test(toolName) || new RegExp(matcher).test(toolName);
    } catch {
      return matcher === toolName;
    }
  }

  function askHost(request, timeoutMs = 45_000) {
    const reqId = 'r321_' + crypto.randomBytes(5).toString('hex');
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
    if (results.some((r) => r.decision === 'deny')) return results.find((r) => r.decision === 'deny');
    if (results.some((r) => r.decision === 'ask')) return results.find((r) => r.decision === 'ask');
    if (results.some((r) => r.decision === 'allow')) return results.find((r) => r.decision === 'allow');
    return { decision: null, reason: null };
  }

  function emitAssistant(content, stopReason = 'end_turn') {
    const message = {
      id: 'msg_r321_' + crypto.randomBytes(4).toString('hex'),
      type: 'message', role: 'assistant', model: MODEL, content, stop_reason: stopReason, usage,
    };
    out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message });
  }

  function emitToolResult(toolUseId, content, isError = false) {
    out({
      type: 'user',
      session_id: sid,
      uuid: crypto.randomUUID(),
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: Boolean(isError) }],
      },
    });
  }

  async function evaluateTool(t, turnDenials) {
    const id = t.id || ('toolu_r321_' + crypto.randomBytes(4).toString('hex'));
    const name = t.name;
    const input = t.input || {};
    emitAssistant([{ type: 'tool_use', id, name, input }], 'tool_use');

    // Step 1: 上游 CLI 2.1.358 原生 permissions.deny 最高优先级（不被 PreToolUse allow / permissions.allow / bypassPermissions 放行）
    const matchedDenyRule = findMatchedRule(startupPerms.deny, name, input, { allowParamRule: true, allowWildcardServer: true });
    if (matchedDenyRule) {
      const reason = 'Matched permissions.deny rule: ' + matchedDenyRule;
      const msg = 'Permission to use ' + name + ' has been denied by rule ' + matchedDenyRule + '.';
      out({
        type: 'system',
        subtype: 'permission_denied',
        tool_name: name,
        tool_use_id: id,
        decision_reason_type: 'rule',
        decision_reason: reason,
        message: msg,
        session_id: sid,
        uuid: crypto.randomUUID(),
      });
      turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input });
      appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'denied_by_rule', rule: matchedDenyRule, reason });
      return { toolUseId: id, isError: true, content: msg };
    }

    // Step 2: PreToolUse hook（所有权限档位含 bypassPermissions 都会执行；hook deny 立即拒绝，hook allow 不得绕过 permissions.ask）
    const hookRes = await runPreToolUseHooks(name, input, id);
    if (hookRes.decision === 'deny') {
      const msg = hookRes.reason || 'Denied by PreToolUse hook';
      out({
        type: 'system',
        subtype: 'permission_denied',
        tool_name: name,
        tool_use_id: id,
        decision_reason_type: 'hook',
        decision_reason: msg,
        message: msg,
        session_id: sid,
        uuid: crypto.randomUUID(),
      });
      turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input });
      appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'denied_by_hook', reason: msg });
      return { toolUseId: id, isError: true, content: msg };
    }

    // Step 3: 上游 CLI 2.1.358 原生 permissions.ask 优先级高于 PreToolUse allow / permissions.allow / bypassPermissions / acceptEdits / dontAsk
    const matchedAskRule = findMatchedRule(startupPerms.ask, name, input, { allowParamRule: true, allowWildcardServer: true });
    if (matchedAskRule) {
      if (curMode === 'dontAsk') {
        const reason = 'Matched permissions.ask rule in dontAsk mode: ' + matchedAskRule;
        const msg = 'Permission to use ' + name + ' has been denied in dontAsk mode by ask rule ' + matchedAskRule + '.';
        out({
          type: 'system',
          subtype: 'permission_denied',
          tool_name: name,
          tool_use_id: id,
          decision_reason_type: 'rule',
          decision_reason: reason,
          message: msg,
          session_id: sid,
          uuid: crypto.randomUUID(),
        });
        turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input });
        appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'denied_by_ask_rule_dont_ask', rule: matchedAskRule, reason });
        return { toolUseId: id, isError: true, content: msg };
      }

      const resp = await askHost({
        subtype: 'can_use_tool',
        tool_name: name,
        input,
        tool_use_id: id,
        decision_reason_type: 'rule',
        decision_reason: {
          type: 'rule',
          message: 'Matched permissions.ask rule: ' + matchedAskRule,
        },
        permission_suggestions: [],
      }, Number(t.timeoutMs) || 30_000);
      const allowed = isHostAllowed(resp);
      if (!allowed) turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input });
      appendLog({
        kind: 'tool_outcome',
        sid,
        toolUseId: id,
        toolName: name,
        input,
        outcome: allowed ? 'executed_after_rule_ask' : 'denied_after_rule_ask',
        rule: matchedAskRule,
        resp,
      });
      return { toolUseId: id, isError: !allowed, content: allowed ? (t.okOutput || 'OK_RULE_ASK') : 'Denied after rule ask' };
    }

    // Step 4: 未命中 deny/ask，保持原有 PreToolUse ask/allow、permissions.allow、bypassPermissions 与 can_use_tool 协议流程
    if (hookRes.decision === 'ask') {
      const resp = await askHost({
        subtype: 'can_use_tool',
        tool_name: name,
        input,
        tool_use_id: id,
        decision_reason_type: 'hook',
        decision_reason: hookRes.reason || 'PreToolUse hook requested confirmation',
        permission_suggestions: [],
      }, Number(t.timeoutMs) || 30_000);
      const allowed = isHostAllowed(resp);
      if (!allowed) turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input });
      appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: allowed ? 'executed_after_hook_ask' : 'denied_after_hook_ask', resp });
      return { toolUseId: id, isError: !allowed, content: allowed ? (t.okOutput || 'OK_HOOK_ASK') : 'Denied after hook ask' };
    }
    if (hookRes.decision === 'allow') {
      appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'executed_by_hook_allow' });
      return { toolUseId: id, isError: false, content: t.okOutput || 'OK_HOOK_ALLOW' };
    }

    const matchedAllowRule = curMode === 'plan'
      ? null
      : findMatchedRule(startupPerms.allow, name, input, { allowParamRule: false, allowWildcardServer: false });
    if (matchedAllowRule) {
      appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'executed_by_allow_rule', rule: matchedAllowRule });
      return { toolUseId: id, isError: false, content: t.okOutput || 'OK_ALLOW_RULE' };
    }

    // Step 5: bypassPermissions 下若无规则/钩子拦截，直接放行
    if (curMode === 'bypassPermissions') {
      appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: 'executed_by_bypass' });
      return { toolUseId: id, isError: false, content: t.okOutput || 'OK_BYPASS' };
    }

    // Step 6: 其余模式走宿主 can_use_tool 裁决
    const resp = await askHost({
      subtype: 'can_use_tool',
      tool_name: name,
      input,
      tool_use_id: id,
      permission_suggestions: [],
    }, Number(t.timeoutMs) || 30_000);
    const allowed = isHostAllowed(resp);
    if (!allowed) turnDenials.push({ tool_name: name, tool_use_id: id, tool_input: input });
    appendLog({ kind: 'tool_outcome', sid, toolUseId: id, toolName: name, input, outcome: allowed ? 'executed_by_can_use_tool' : 'denied_by_can_use_tool', resp });
    return { toolUseId: id, isError: !allowed, content: allowed ? (t.okOutput || 'OK_ALLOWED') : 'Denied by host' };
  }

  const queue = [];
  let running = false;

  async function runTurn(msgObj) {
    const rawContent = msgObj.message && msgObj.message.content;
    const text = typeof rawContent === 'string'
      ? rawContent
      : (Array.isArray(rawContent) ? rawContent.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('') : '');

    appendLog({ kind: 'user_msg', sid, mode: curMode, text });
    const scriptMatch = /R321_SCRIPT:([A-Za-z0-9_.-]+)/.exec(text);
    const scriptObj = scriptMatch ? readJson(path.join(CTL, 'scripts', scriptMatch[1] + '.json'), null) : null;
    const steps = Array.isArray(scriptObj) ? scriptObj : (scriptObj?.steps || [{ say: 'R321_OK' }]);

    out({
      type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL,
      tools: ['Bash', 'Read', 'Write', 'Edit', 'mcp__demo__ping'], mcp_servers: [{ name: 'demo', status: 'connected' }],
      permissionMode: curMode, capabilities: ['msg_lifecycle_v1'], uuid: crypto.randomUUID(),
    });

    const turnDenials = [];
    for (const s of steps) {
      if (typeof s.say === 'string') {
        emitAssistant([{ type: 'text', text: s.say }]);
      } else if (s.tool) {
        const res = await evaluateTool(s.tool, turnDenials);
        emitToolResult(res.toolUseId, res.content, res.isError);
      } else if (s.sleep) {
        await sleep(Number(s.sleep) || 0);
      }
    }

    out({
      type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(),
      result: 'R321_DONE', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage,
      permission_denials: turnDenials,
    });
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
        appendLog({ kind: 'initialize', sid, hasPreToolUseHook: preToolUseMatchers.length > 0 });
        out({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: msg.request_id,
            response: {
              commands: [],
              output_style: 'default',
              available_output_styles: ['default'],
              settings_applied: true,
              mcp_servers_applied: true,
            },
          },
        });
        return;
      }
      if (req.subtype === 'set_permission_mode') {
        curMode = req.mode;
        appendLog({ kind: 'perm_switch', sid, mode: curMode });
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: curMode } } });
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
}
`;
}

/** 创建完全隔离的后端实例并等待 /api/health 就绪 */
export async function createIsolatedServer(tag, {
  cliConfig = {},
  doctorConfig = null,
  extraEnv = {},
  initialClaudeJson = null,
  initialSettings = { env: {} },
  omitSettingsFile = false,
  noFakeCli = false,
  trustDefaultWs = true,
  workspaceName = 'proj',
  portRange = [PORT_MIN, PORT_MAX],
} = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `r321-${tag}-`)));
  const home = path.join(tmp, 'h');
  const tmpDir = path.join(tmp, 't');
  const ctl = path.join(tmp, 'c');
  const binDir = path.join(tmp, 'b');
  const ws = path.join(home, 'ws', workspaceName);

  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(ctl, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const claudeJson = initialClaudeJson ? structuredClone(initialClaudeJson) : {
    hasCompletedOnboarding: true,
    mcpServers: {},
    projects: {},
  };
  if (!claudeJson.projects) claudeJson.projects = {};
  if (trustDefaultWs) {
    claudeJson.projects[ws] = { ...(claudeJson.projects[ws] || {}), hasTrustDialogAccepted: true };
  }
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(claudeJson, null, 2));

  const settingsPath = path.join(home, '.claude', 'settings.json');
  if (!omitSettingsFile) {
    fs.writeFileSync(settingsPath, JSON.stringify(initialSettings, null, 2));
  }

  let cliShim = null;
  if (!noFakeCli) {
    const fakeCliMjs = path.join(binDir, 'fake-claude.mjs');
    fs.writeFileSync(fakeCliMjs, generateFakeCliSource(), 'utf8');
    cliShim = writeCliShim(binDir, fakeCliMjs);
    fs.writeFileSync(path.join(ctl, 'config.json'), JSON.stringify({ version: '2.1.358 (Claude Code)', ...cliConfig }, null, 2));
    if (doctorConfig) {
      fs.writeFileSync(path.join(ctl, 'doctor-config.json'), JSON.stringify(doctorConfig, null, 2));
    }
    fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), JSON.stringify({ path: cliShim }, null, 2));
  } else {
    // 明确指向一个不存在的路径，并清空 PATH，确保绝不穿透宿主真实 claude CLI
    fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), JSON.stringify({ path: path.join(binDir, 'nonexistent-claude-bin') }, null, 2));
  }

  const extra = { R321_CTL_DIR: ctl, ...extraEnv };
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
    const env = buildIsolatedEnv({
      home,
      tmpDir,
      port,
      binDir: noFakeCli ? null : binDir,
      stripPathToNodeOnly: noFakeCli,
      extraEnv: extra,
    });
    child = spawn(process.execPath, nodeArgs, {
      cwd: WORKTREE,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    activeChildren.add(child.pid);
    child.once('exit', () => activeChildren.delete(child.pid));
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
    }, 25_000, 100);
    if (ready) break;
    try { child.kill('SIGKILL'); } catch {}
    await new Promise((r) => child.once('exit', r));
    releasePort(port);
    if (!/EADDRINUSE/i.test(stderr) && attempt >= 1) break;
  }

  if (!ready) {
    removeDirSafe(tmp);
    throw new Error(`后端启动失败 (port=${port}, exit=${child?.exitCode}):\nstderr=${stderr.slice(-800)}\nstdout=${stdout.slice(-400)}`);
  }

  const inst = {
    tmp, home, tmpDir, ctl, ws, port, base, child, cliShim, settingsPath,
    getStdout: () => stdout,
    getStderr: () => stderr,

    setDoctorConfig(dcfg) {
      fs.writeFileSync(path.join(ctl, 'doctor-config.json'), JSON.stringify(dcfg || {}, null, 2));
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

    readCtlFile(relName) {
      const target = path.join(ctl, relName);
      return fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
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
      try { fs.unlinkSync(f); } catch {}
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

    async api(method, urlPath, body, { headers = {}, timeoutMs = 30_000, rawBody = null } = {}) {
      const reqHeaders = { ...headers };
      let payload;
      if (rawBody !== null) {
        if (!reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json';
        payload = rawBody;
      } else if (body !== undefined) {
        reqHeaders['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: reqHeaders,
        body: payload,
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
      removeDirSafe(tmp);
    },
  };

  return inst;
}
