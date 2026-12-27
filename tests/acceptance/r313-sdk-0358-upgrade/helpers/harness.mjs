// r313-sdk-0358-upgrade 黑盒验收测试公共脚手架（零项目内部模块导入，跨平台支持 macOS/Linux/Windows）
// 职责：
// 1. 探测 6711-6739 区间空闲端口（硬拒 6677/6689/6710/8788/8789/8798/8799）
// 2. 创建完全隔离的临时 HOME / TMPDIR / 假 CLI / 假 cua-driver，写 claude-bin.json
// 3. 拉起真实 `node server/index.js` 并在结束时按自身子进程引用安全收尾与清理目录
// 4. 提供公开 HTTP / SSE（含原始帧与 afterSeq 续接）/ WebSocket 观察与受控假 CLI 脚本工具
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
  ? 'Windows SDK spawn 仅接受原生 .exe，假 CLI 聊天/探测验收仅在 POSIX 运行（Windows 由 T06–T08、跨平台单测及真机清单覆盖）'
  : false;

const RESERVED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const MIN_PORT = 6711;
const MAX_PORT = 6739;
const allocatedPorts = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await Promise.resolve().then(() => fn()).catch(() => null);
    if (val) return val;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

export async function findFreePort([minPort = MIN_PORT, maxPort = MAX_PORT] = []) {
  const candidates = [];
  for (let p = Math.max(MIN_PORT, minPort); p <= Math.min(MAX_PORT, maxPort); p += 1) {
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
  throw new Error(`端口段 ${minPort}-${maxPort} 内无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(port);
}

/** 构造跨平台隔离 env：剥离全部大小写 PATH、宿主 ANTHROPIC_/CLAUDE_CODE_/代理变量，注入隔离目录。 */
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

/** 写入可执行包装器（Windows 生成 .cmd，POSIX 生成 .sh），避免依赖 PATH 顺序或 shebang 兼容性。 */
function writeNodeShim(dir, baseName, targetMjsPath) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${targetMjsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(dir, `${baseName}.sh`);
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${targetMjsPath}" "$@"\n`, { mode: 0o755 });
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

/** 生成受控假 CLI 脚本（全平台通用，状态与控制均位于测试临时目录 ctl）。 */
function generateFakeCliSource() {
  return `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.R313_CTL_DIR;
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

// 1. workspace-trust 子命令（遵循真实 CLI 契约）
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
  const c = cfg();
  const ver = c.version || '2.1.358 (Claude Code)';
  appendLog({ kind: 'version', argv, version: ver });
  console.log(ver);
  process.exit(0);
}

// 3. --help / -h
if (argv.includes('--help') || argv.includes('-h')) {
  const c = cfg();
  const mcpHelpIdx = argv.indexOf('mcp');
  if (mcpHelpIdx >= 0 && argv[mcpHelpIdx + 1] === 'add-json') {
    appendLog({ kind: 'mcp_help', argv, supportAddJsonStdin: c.supportAddJsonStdin !== false });
    if (c.supportAddJsonStdin !== false) {
      console.log([
        'Usage: claude mcp add-json [options] <name> <json>',
        '',
        'Add an MCP server (stdio, SSE, HTTP, or WebSocket) with a JSON string, or - to read it from stdin',
        '',
        'Options:',
        '  -s, --scope <scope>  Configuration scope (local, user, or project) (default: "local")',
        '  -h, --help           display help for command',
      ].join('\\n'));
    } else {
      console.log([
        'Usage: claude mcp add-json [options] <name> <json>',
        '',
        'Add an MCP server (stdio, SSE, HTTP, or WebSocket) with a JSON string',
        '',
        'Options:',
        '  -s, --scope <scope>  Configuration scope (local, user, or project) (default: "local")',
        '  -h, --help           display help for command',
      ].join('\\n'));
    }
    process.exit(0);
  }
  console.log('Usage: claude [options]');
  process.exit(0);
}

// 4. mcp 子命令（支持 add-json stdin 模式 / 传统回退模式 / get / list / remove / 故障注入）
const mcpIdx = argv.indexOf('mcp');
if (mcpIdx >= 0 && !argv.includes('--input-format')) {
  const sub = argv[mcpIdx + 1];
  const rest = argv.slice(mcpIdx + 2);
  let stdinText = '';
  const readsStdin = sub === 'add-json' && rest[rest.length - 1] === '-';
  if (readsStdin) {
    for await (const chunk of process.stdin) stdinText += chunk.toString('utf8');
  }
  appendLog({ kind: 'mcp', sub, argv, stdin: stdinText, cwd: process.cwd() });

  const c = cfg();
  const homeDir = process.env.HOME || process.env.USERPROFILE || '.';
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const loadClaudeJson = () => readJson(claudeJsonPath, { hasCompletedOnboarding: true, mcpServers: {}, projects: {} });
  const saveServer = (scope, name, entry) => {
    const data = loadClaudeJson();
    if (scope === 'local') {
      const cwd = fs.realpathSync(process.cwd());
      data.projects = data.projects || {};
      data.projects[cwd] = data.projects[cwd] || {};
      data.projects[cwd].mcpServers = data.projects[cwd].mcpServers || {};
      data.projects[cwd].mcpServers[name] = entry;
      writeJson(claudeJsonPath, data);
    } else if (scope === 'project') {
      const mcpFile = path.join(process.cwd(), '.mcp.json');
      const cur = readJson(mcpFile, { mcpServers: {} });
      cur.mcpServers = cur.mcpServers || {};
      cur.mcpServers[name] = entry;
      writeJson(mcpFile, cur);
    } else {
      data.mcpServers = data.mcpServers || {};
      data.mcpServers[name] = entry;
      writeJson(claudeJsonPath, data);
    }
  };
  const findServer = (name) => {
    const data = loadClaudeJson();
    if (data.mcpServers && data.mcpServers[name]) return { scope: 'user', entry: data.mcpServers[name] };
    const cwd = fs.realpathSync(process.cwd());
    if (data.projects && data.projects[cwd] && data.projects[cwd].mcpServers && data.projects[cwd].mcpServers[name]) {
      return { scope: 'local', entry: data.projects[cwd].mcpServers[name] };
    }
    const proj = readJson(path.join(process.cwd(), '.mcp.json'), {});
    if (proj.mcpServers && proj.mcpServers[name]) return { scope: 'project', entry: proj.mcpServers[name] };
    return null;
  };
  const hasServerInScope = (scope, name) => {
    if (scope === 'local') {
      const data = loadClaudeJson();
      const cwd = fs.realpathSync(process.cwd());
      return Boolean(data.projects && data.projects[cwd] && data.projects[cwd].mcpServers && data.projects[cwd].mcpServers[name]);
    }
    if (scope === 'project') {
      const proj = readJson(path.join(process.cwd(), '.mcp.json'), {});
      return Boolean(proj.mcpServers && proj.mcpServers[name]);
    }
    const data = loadClaudeJson();
    return Boolean(data.mcpServers && data.mcpServers[name]);
  };
  const parseScopeAndPositional = (args) => {
    let scope = null;
    const positional = [];
    for (let i = 0; i < args.length; i += 1) {
      if ((args[i] === '-s' || args[i] === '--scope') && args[i + 1]) { scope = args[i + 1]; i += 1; }
      else if (args[i].startsWith('--scope=')) { scope = args[i].slice(8); }
      else positional.push(args[i]);
    }
    return { scope, positional };
  };
  const removeServer = (name, scope = null) => {
    const data = loadClaudeJson();
    let removed = false;
    if ((!scope || scope === 'user') && data.mcpServers && data.mcpServers[name]) {
      delete data.mcpServers[name];
      removed = true;
    }
    if ((!scope || scope === 'local') && data.projects) {
      for (const p of Object.values(data.projects)) {
        if (p && p.mcpServers && p.mcpServers[name]) { delete p.mcpServers[name]; removed = true; }
      }
    }
    if (removed) writeJson(claudeJsonPath, data);
    if (!scope || scope === 'project') {
      const mcpFile = path.join(process.cwd(), '.mcp.json');
      const proj = readJson(mcpFile, null);
      if (proj && proj.mcpServers && proj.mcpServers[name]) {
        delete proj.mcpServers[name];
        writeJson(mcpFile, proj);
        removed = true;
      }
    }
    return removed;
  };

  if (sub === 'list') {
    const data = loadClaudeJson();
    const names = Object.keys(data.mcpServers || {});
    if (!names.length) console.log('No MCP servers configured.');
    else for (const n of names) {
      const s = data.mcpServers[n];
      console.log(n + ': ' + (s.command || s.url || '') + ' - ✓ Connected');
    }
    process.exit(0);
  }
  if (sub === 'get') {
    const { positional } = parseScopeAndPositional(rest);
    const name = positional[0];
    const found = findServer(name);
    if (!found) { console.error('Server not found: ' + name); process.exit(1); }
    const s = found.entry;
    const scopeLabel = found.scope === 'local' ? 'Local config' : (found.scope === 'project' ? 'Project config' : 'User config');
    console.log(name + ':');
    console.log('  Scope: ' + scopeLabel);
    console.log('  Type: ' + (s.type || (s.url ? 'http' : 'stdio')));
    if (s.url) console.log('  URL: ' + s.url);
    else console.log('  Command: ' + [s.command, ...(Array.isArray(s.args) ? s.args : [])].filter(Boolean).join(' '));
    process.exit(0);
  }
  if (sub === 'remove') {
    const { scope, positional } = parseScopeAndPositional(rest);
    const name = positional[0];
    if (c.failRemove) { console.error('Simulated remove failure'); process.exit(1); }
    removeServer(name, scope);
    process.exit(0);
  }

  // 强制故障模式：故意在 stderr 回显命令行与 stdin 凭据，验证服务端脱敏
  if (c.mcpForceFail) {
    console.error('CLI_FAIL argv=' + argv.join(' ') + (stdinText ? ' stdin=' + stdinText : ''));
    process.exit(1);
  }

  if (sub === 'add-json') {
    if (readsStdin && c.supportAddJsonStdin === false) {
      console.error("error: unknown option '-' or invalid JSON '-'");
      process.exit(1);
    }
    const { scope: parsedScope, positional } = parseScopeAndPositional(rest);
    const scope = parsedScope || 'user';
    const name = positional[0];
    if (hasServerInScope(scope, name)) {
      console.error('MCP server ' + name + ' already exists in ' + scope + ' config');
      process.exit(1);
    }
    const rawJson = positional[1] === '-' ? stdinText : positional[1];
    let parsed;
    try { parsed = JSON.parse(rawJson); } catch (e) {
      console.error('Invalid JSON: ' + e.message);
      process.exit(1);
    }
    saveServer(scope, name, parsed);
    process.exit(0);
  }

  if (sub === 'add') {
    let scope = 'user';
    let transport = 'stdio';
    const envObj = {};
    const headersObj = {};
    const positional = [];
    let afterDashDash = false;
    const cmdTokens = [];
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i];
      if (afterDashDash) { cmdTokens.push(tok); continue; }
      if (tok === '--') { afterDashDash = true; continue; }
      if ((tok === '-s' || tok === '--scope') && rest[i + 1]) { scope = rest[i + 1]; i += 1; continue; }
      if ((tok === '-t' || tok === '--transport') && rest[i + 1]) { transport = rest[i + 1]; i += 1; continue; }
      if ((tok === '-e' || tok === '--env') && rest[i + 1]) {
        const kv = rest[i + 1]; const eq = kv.indexOf('=');
        if (eq > 0) envObj[kv.slice(0, eq)] = kv.slice(eq + 1);
        i += 1; continue;
      }
      if ((tok === '-H' || tok === '--header') && rest[i + 1]) {
        const kv = rest[i + 1]; const col = kv.indexOf(':');
        if (col > 0) headersObj[kv.slice(0, col).trim()] = kv.slice(col + 1).trim();
        i += 1; continue;
      }
      positional.push(tok);
    }
    const name = positional[0];
    if (hasServerInScope(scope, name)) {
      console.error('MCP server ' + name + ' already exists in ' + scope + ' config');
      process.exit(1);
    }
    if (transport === 'http' || transport === 'sse') {
      const entry = { type: transport, url: positional[1] || '' };
      if (Object.keys(headersObj).length) entry.headers = headersObj;
      saveServer(scope, name, entry);
    } else {
      const tokens = cmdTokens.length ? cmdTokens : positional.slice(1);
      const entry = { type: 'stdio', command: tokens[0] || '', args: tokens.slice(1) };
      if (Object.keys(envObj).length) entry.env = envObj;
      saveServer(scope, name, entry);
    }
    process.exit(0);
  }
  process.exit(0);
}

// 5. 其他非交互子命令
if (['plugin', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  appendLog({ kind: 'subcmd', argv });
  process.exit(0);
}

// 6. stream-json 交互协议
const interactive = argv.includes('--input-format');
const initSidArg = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
let sid = initSidArg;
let curMode = argOf('--permission-mode') || 'default';
const MODEL = argOf('--model') || 'claude-sonnet-4-6';

// 进程号序（用于多槽位测试按序分配不同规则）
const seqFile = path.join(CTL, 'session-seq.txt');
let procIndex = 1;
try {
  fs.appendFileSync(seqFile, String(process.pid) + '\\n');
  procIndex = fs.readFileSync(seqFile, 'utf8').split('\\n').filter(Boolean).length;
} catch {}

appendLog({ kind: 'session_start', sid, cwd: process.cwd(), argv, interactive, procIndex, mode: curMode });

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

function askHost(request, timeoutMs = 45_000) {
  const reqId = 'r313_' + crypto.randomBytes(5).toString('hex');
  out({ type: 'control_request', request_id: reqId, request });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHostReqs.delete(reqId);
      appendLog({ kind: 'perm_response', sid, request, response: null, timedOut: true });
      resolve(null);
    }, timeoutMs);
    pendingHostReqs.set(reqId, (resp) => {
      clearTimeout(timer);
      appendLog({ kind: 'perm_response', sid, request, response: resp });
      // 若宿主允许 Write，真正把文件落盘，便于黑盒断言是否被放行
      try {
        if (request.subtype === 'can_use_tool' && request.tool_name === 'Write' && JSON.stringify(resp).includes('"behavior":"allow"')) {
          const upd = resp?.response?.updatedInput || {};
          const filePath = upd.file_path || request.input?.file_path;
          const content = upd.content !== undefined ? upd.content : (request.input?.content ?? '');
          if (typeof filePath === 'string' && filePath) {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, String(content), 'utf8');
            appendLog({ kind: 'write_executed', sid, filePath });
          }
        }
      } catch {}
      resolve(resp);
    });
  });
}

function emitAssistant(content, stopReason = 'end_turn') {
  const message = {
    id: 'msg_r313_' + crypto.randomBytes(4).toString('hex'),
    type: 'message', role: 'assistant', model: MODEL, content, stop_reason: stopReason, usage,
  };
  out({ type: 'assistant', session_id: sid, uuid: crypto.randomUUID(), parent_tool_use_id: null, message });
}

function writeTranscriptUser(text) {
  try {
    const proj = path.join(process.env.HOME || process.env.USERPROFILE || '.', '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(proj, { recursive: true });
    const f = path.join(proj, sid + '.jsonl');
    const base = { isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', cwd: process.cwd(), sessionId: sid, version: '2.1.358', gitBranch: '', timestamp: new Date().toISOString() };
    if (!fs.existsSync(f)) fs.appendFileSync(f, JSON.stringify({ type: 'summary', summary: String(text).slice(0, 40), leafUuid: crypto.randomUUID() }) + '\\n');
    fs.appendFileSync(f, JSON.stringify({ ...base, type: 'user', uuid: crypto.randomUUID(), parentUuid: null, message: { role: 'user', content: text } }) + '\\n');
  } catch {}
}

async function runSteps(steps) {
  for (const s of steps || []) {
    if (typeof s.say === 'string') {
      emitAssistant([{ type: 'text', text: s.say }]);
    } else if (s.toolUse) {
      emitAssistant([{ type: 'tool_use', id: s.toolUse.id || ('toolu_' + crypto.randomBytes(4).toString('hex')), name: s.toolUse.name, input: s.toolUse.input || {} }], 'tool_use');
    } else if (s.emit) {
      const payload = { session_id: sid, uuid: crypto.randomUUID(), ...s.emit };
      // 动态支持相对当前秒数的 resets_at（offsetSeconds）
      if (payload.usage_limit && typeof payload.usage_limit.resets_at_offset_sec === 'number') {
        const off = payload.usage_limit.resets_at_offset_sec;
        payload.usage_limit = { ...payload.usage_limit, resets_at: Math.floor(Date.now() / 1000) + off };
        delete payload.usage_limit.resets_at_offset_sec;
      }
      out(payload);
    } else if (s.sleep) {
      await sleep(Number(s.sleep) || 0);
    } else if (s.waitFile) {
      const target = path.join(CTL, s.waitFile);
      const t0 = Date.now();
      const maxWait = Number(s.timeoutMs) || 45_000;
      while (!fs.existsSync(target) && Date.now() - t0 < maxWait) await sleep(50);
    } else if (s.canUseTool) {
      await askHost({ subtype: 'can_use_tool', ...s.canUseTool }, Number(s.timeoutMs) || 30_000);
    } else if (s.touchFile) {
      try { fs.writeFileSync(path.join(CTL, s.touchFile), String(process.pid)); } catch {}
    } else if (s.result) {
      out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R313_DONE', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage, ...s.result });
      return true;
    } else if (s.noResult) {
      return true;
    }
  }
  return false;
}

const queue = [];
let running = false;
async function runTurn(text) {
  const sidOverride = /R313_SID:([0-9a-f-]+)/i.exec(text);
  if (sidOverride) sid = sidOverride[1];
  writeTranscriptUser(text);
  const scriptMatch = /R313_SCRIPT:([A-Za-z0-9_.-]+)/.exec(text);
  const scriptObj = scriptMatch ? readJson(path.join(CTL, 'scripts', scriptMatch[1] + '.json'), null) : null;
  const steps = Array.isArray(scriptObj) ? scriptObj : (scriptObj && Array.isArray(scriptObj.steps) ? scriptObj.steps : [{ say: 'R313_OK:' + String(text).slice(0, 50) }]);
  const postSteps = scriptObj && Array.isArray(scriptObj.post) ? scriptObj.post : [];
  const skipFinalResult = Boolean(scriptObj && scriptObj.noResult);

  out({
    type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL,
    tools: ['Bash', 'Read', 'Write', 'Edit'], mcp_servers: [], permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'], uuid: crypto.randomUUID(),
  });
  appendLog({ kind: 'turn', sid, mode: curMode, procIndex, text: String(text).slice(0, 200) });

  const emittedResult = await runSteps(steps);
  if (!emittedResult && !skipFinalResult) {
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R313_DONE', duration_ms: 10, num_turns: 1, total_cost_usd: 0, usage });
  }
  if (postSteps.length) {
    await runSteps(postSteps);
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

function resolvePermSwitchRule(req) {
  const c = cfg();
  const byPid = readJson(path.join(CTL, 'perm-by-pid', String(process.pid) + '.json'), null);
  if (byPid) return byPid;
  const byIdx = readJson(path.join(CTL, 'perm-by-idx', String(procIndex) + '.json'), null);
  if (byIdx) return byIdx;
  const bySid = readJson(path.join(CTL, 'perm-by-sid', String(sid) + '.json'), null);
  if (bySid) return bySid;
  return c.permSwitch || null;
}

let keepAliveOnClose = false;
let keepAliveTimer = null;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }
  appendLog({ kind: 'stdin', sid, procIndex, msgType: msg.type, subtype: msg.request?.subtype || msg.response?.subtype || null, request: msg.type === 'control_request' ? msg.request : undefined });

  if (msg.type === 'control_response') {
    const rid = msg.response && msg.response.request_id;
    const fn = rid && pendingHostReqs.get(rid);
    if (fn) { pendingHostReqs.delete(rid); fn(msg.response); }
    return;
  }

  if (msg.type === 'control_request') {
    const req = msg.request || {};
    const c = cfg();
    if (req.subtype === 'initialize') {
      if (c.initMode === 'empty') {
        if (c.keepAliveOnInitFail) {
          keepAliveOnClose = true;
          if (!keepAliveTimer) keepAliveTimer = setTimeout(() => process.exit(0), 30_000);
        }
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
        return;
      }
      const initFieldsArg = argOf('--initialize-fields') || '';
      const hasSettings = (req.settings !== undefined && req.settings !== null)
        || /\bsettings\b/.test(initFieldsArg);
      const hasMcpServers = Boolean(
        (req.mcpServers && typeof req.mcpServers === 'object' && Object.keys(req.mcpServers).length > 0)
        || (req.mcp_servers && typeof req.mcp_servers === 'object' && Object.keys(req.mcp_servers).length > 0)
        || argv.includes('--await-initialize')
        || /\bmcp[_-]?servers\b/i.test(initFieldsArg)
      );
      const unackedSettings = hasSettings && c.initMode === 'no_settings_ack';
      const unackedMcp = hasMcpServers && c.initMode === 'no_mcp_ack';
      const initResp = { commands: [], output_style: 'default', available_output_styles: ['default'] };
      if (hasSettings) {
        if (unackedSettings) {
          if (c.keepAliveOnInitFail) initResp.settings_applied = false;
        } else {
          initResp.settings_applied = true;
        }
      }
      if (hasMcpServers) {
        if (unackedMcp) {
          if (c.keepAliveOnInitFail) initResp.mcp_servers_applied = false;
        } else {
          initResp.mcp_servers_applied = true;
        }
      }
      if (c.keepAliveOnInitFail && (unackedSettings || unackedMcp)) {
        // 故意忽略 stdin EOF 并用定时器保活（30s 兜底防孤儿），验证服务端主动信号中止而非依赖 stdin 关闭
        keepAliveOnClose = true;
        if (!keepAliveTimer) keepAliveTimer = setTimeout(() => process.exit(0), 30_000);
      }
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: initResp } });
      return;
    }
    if (req.subtype === 'get_usage') {
      if (c.usageError) {
        out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: String(c.usageError) } });
        return;
      }
      const resp = c.usageResponse !== undefined ? c.usageResponse : { rate_limits_available: false };
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: resp } });
      return;
    }
    if (req.subtype === 'set_permission_mode') {
      const rule = resolvePermSwitchRule(req);
      appendLog({ kind: 'perm_switch', sid, procIndex, requested: req.mode, rule });
      if (rule && rule.kind === 'mute') return;
      if (rule && rule.kind === 'reject') {
        out({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: rule.error || 'CLI rejected permission mode change' } });
        return;
      }
      if (rule && rule.kind === 'omit') {
        curMode = req.mode;
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
        return;
      }
      if (rule && rule.kind === 'null') {
        curMode = req.mode;
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: null } } });
        return;
      }
      if (rule && rule.kind === 'empty') {
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: '' } } });
        return;
      }
      if (rule && rule.kind === 'unknown') {
        out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { mode: rule.mode || 'bogus_unknown_mode' } } });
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
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }

  if (msg.type === 'user') {
    const content = msg.message && msg.message.content;
    const text = typeof content === 'string' ? content : (Array.isArray(content) ? content.map((b) => (b && b.text) || '').join('') : '');
    queue.push(text);
    void pump();
  }
});
rl.on('close', () => {
  if (keepAliveOnClose) return;
  process.exit(0);
});
`;
}

/** 生成最小可用的假 cua-driver，用于黑盒触发电脑操控外部 stdio MCP。 */
function generateFakeDriverSource() {
  return `
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const argv = process.argv.slice(2);
const logFile = process.env.R313_DRIVER_LOG || '';
const log = (o) => { if (logFile) try { fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + '\\n'); } catch {} };
const argOf = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

if (argv.includes('--version')) {
  console.log('cua-driver 0.76.7');
  process.exit(0);
}
if (argv[0] === 'serve') {
  const socket = argOf('--socket');
  log({ kind: 'serve', socket });
  try { if (socket && !socket.startsWith('\\\\\\\\.\\\\pipe\\\\')) fs.unlinkSync(socket); } catch {}
  if (socket && !socket.startsWith('\\\\\\\\.\\\\pipe\\\\')) fs.mkdirSync(path.dirname(socket), { recursive: true });
  const srv = net.createServer((s) => { try { s.end(); } catch {} });
  srv.listen(socket, () => log({ kind: 'serve_ready', socket }));
  const cleanup = () => { try { srv.close(); } catch {} try { if (socket && !socket.startsWith('\\\\\\\\.\\\\pipe\\\\')) fs.unlinkSync(socket); } catch {} process.exit(0); };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
  await new Promise(() => {});
}
if (argv[0] === 'mcp') {
  let buf = '';
  process.stdin.on('data', (c) => {
    buf += c.toString('utf8');
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id === undefined) continue;
      if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'cua-driver', version: '0.76.7' } } }) + '\\n');
      else if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [] } }) + '\\n');
      else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n');
    }
  });
  process.stdin.on('end', () => process.exit(0));
  await new Promise(() => {});
}
process.exit(0);
`;
}

/** 创建隔离实例：独立临时目录、隔离 HOME、受控假 CLI、假驱动，启动真实 server/index.js。 */
export async function createIsolatedServer(tag, {
  cliConfig = {},
  extraEnv = {},
  withFakeDriver = false,
  initialClaudeJson = null,
  initialSettings = null,
  portRange = [MIN_PORT, MAX_PORT],
  mcpOnly = false,
} = {}) {
  if (process.platform === 'win32' && mcpOnly !== true) {
    throw new Error(
      'Windows 下 SDK 聊天/探测主路径仅接受原生 .exe，禁止以 .cmd 假 CLI 写入 claude-bin.json 以防穿透真实捆绑 CLI；'
      + '仅 MCP 子命令验收可传 { mcpOnly: true }，其余用例须标注 { skip: WIN_SDK_FAKE_CLI_SKIP }',
    );
  }
  // macOS 下 Unix domain socket sun_path 上限约 103 字节，开启假 cua-driver 时使用较短的 /tmp 基准目录
  const tmpBase = withFakeDriver && process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, `r313-${tag}-`)));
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
  fs.writeFileSync(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify(initialSettings || { env: {} }, null, 2),
  );

  // 写入假 CLI 与配置
  const fakeCliMjs = path.join(binDir, 'fake-claude.mjs');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(fakeCliMjs, generateFakeCliSource(), 'utf8');
  const cliShim = writeNodeShim(binDir, 'claude', fakeCliMjs);
  fs.writeFileSync(path.join(ctl, 'config.json'), JSON.stringify({
    version: '2.1.358 (Claude Code)',
    supportAddJsonStdin: true,
    initMode: 'standard',
    ...cliConfig,
  }, null, 2));
  fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), JSON.stringify({ path: cliShim }, null, 2));

  const driverLog = path.join(ctl, 'driver.jsonl');
  const extra = { R313_CTL_DIR: ctl, ...extraEnv };
  if (withFakeDriver) {
    const fakeDriverMjs = path.join(binDir, 'fake-driver.mjs');
    fs.writeFileSync(fakeDriverMjs, generateFakeDriverSource(), 'utf8');
    const driverShim = writeNodeShim(binDir, 'cua-driver', fakeDriverMjs);
    extra.CCGUI_CUA_DRIVER = driverShim;
    extra.R313_DRIVER_LOG = driverLog;
  }

  let port = null;
  let child = null;
  let stdout = '';
  let stderr = '';
  let base = '';
  let ready = null;

  // 跨进程并发运行多测试文件时，配合独立 portRange + 自身 child 存活复核，彻底杜绝端口争用与误连
  const nodeArgs = fs.existsSync(CU_PRELOAD)
    ? ['--import', pathToFileURL(CU_PRELOAD).href, SERVER_ENTRY]
    : [SERVER_ENTRY];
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
        await sleep(60);
        return child.exitCode === null ? true : null;
      } catch { return null; }
    }, 25_000, 150);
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
    tmp, home, tmpDir, ctl, ws, port, base, child, cliShim, driverLog,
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

    touchCtl(relName) {
      const target = path.join(ctl, relName);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(Date.now()));
    },

    setPermRuleByPid(pid, rule) {
      const dir = path.join(ctl, 'perm-by-pid');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify(rule));
    },

    setPermRuleByIdx(idx, rule) {
      const dir = path.join(ctl, 'perm-by-idx');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${idx}.json`), JSON.stringify(rule));
    },

    setPermRuleBySid(sid, rule) {
      const dir = path.join(ctl, 'perm-by-sid');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(rule));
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

    /** 通过公开 /api/workspace-trust 接口登记工作区信任（供低版本 <2.1.341 外置 CLI 使用）。 */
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

    /** 打开公开 SSE 事件流，保留原始帧（检查 id: 行与 JSON seq 字段），支持 afterSeq 游标续接。 */
    openSse(pid, { afterSeq } = {}) {
      const qs = afterSeq !== undefined ? `?afterSeq=${encodeURIComponent(afterSeq)}` : '';
      const frames = [];
      const events = [];
      const ctrl = new AbortController();
      let ended = false;
      let status = null;
      let resolveOpen;
      const opened = new Promise((r) => { resolveOpen = r; });

      const done = (async () => {
        try {
          const r = await fetch(`${base}/api/chat/${encodeURIComponent(pid)}/stream${qs}`, { signal: ctrl.signal });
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
              const lines = raw.split(/\r?\n/);
              const idLine = lines.find((l) => l.startsWith('id:')) || null;
              const dataLines = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
              if (!dataLines.length) continue;
              let data = null;
              try { data = JSON.parse(dataLines.join('\n')); } catch {}
              const frame = { raw, idLine, data, at: Date.now() };
              frames.push(frame);
              if (data) events.push(data);
            }
          }
        } catch {} finally {
          ended = true;
          resolveOpen(status);
        }
      })();

      return {
        frames,
        events,
        opened,
        done,
        get ended() { return ended; },
        get status() { return status; },
        waitEvent: (pred, ms = 15_000) => waitFor(() => events.find(pred) || null, ms, 50),
        waitFrame: (pred, ms = 15_000) => waitFor(() => frames.find(pred) || null, ms, 50),
        close: () => { try { ctrl.abort(); } catch {} },
      };
    },

    /** 连接公开 WebSocket `/ws`，收集推送事件（如 cu:grant-token / permission:request）。 */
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
        waitMsg: (pred, ms = 12_000) => waitFor(() => msgs.find(pred) || null, ms, 50),
        close: () => { try { sock.terminate(); } catch {} },
      };
    },

    async stop() {
      // 先恢复可能被用例改为只读的 tmpDir 权限，确保清理不失败
      try { fs.chmodSync(tmpDir, 0o755); } catch {}
      // 终止自身记录的假 driver 子进程
      if (fs.existsSync(driverLog)) {
        const pids = new Set();
        for (const line of fs.readFileSync(driverLog, 'utf8').split('\n').filter(Boolean)) {
          try { const o = JSON.parse(line); if (o && o.pid) pids.add(o.pid); } catch {}
        }
        for (const p of pids) { try { process.kill(p, 'SIGTERM'); } catch {} }
      }
      // 只按自身 child 引用结束隔离后端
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
      // 同时结束本次隔离测试中由假 CLI 记录的残留子进程（只按本临时目录日志中的 pid）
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
