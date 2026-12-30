#!/usr/bin/env node
// r360 离线假 claude CLI 桩（仅遵循外部 CLI 公开协议，零项目源码导入）
// 支持：--version / --help / workspace-trust / mcp list / mcp get（真实执行本地 stdio MCP 握手与本地 HTTP 探测）/ mcp add-json / mcp add / mcp remove / mcp login
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const CTL = process.env.R360_CTL_DIR || '';
const HOME = process.env.HOME || process.env.USERPROFILE || process.cwd();
const LOG_FILE = CTL ? path.join(CTL, 'cli.jsonl') : '';
const CFG_FILE = CTL ? path.join(CTL, 'config.json') : '';
const PID_FILE = process.env.R360_PIDFILE || '';

if (PID_FILE) {
  try { fs.appendFileSync(PID_FILE, `fake-claude ${process.pid}\n`); } catch { /* ignore */ }
}

const readJson = (f, fallback = null) => {
  if (!f) return fallback;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
};
const writeJson = (f, obj) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
};
const appendLog = (obj) => {
  if (!LOG_FILE) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify({ t: Date.now(), pid: process.pid, ...obj })}\n`);
  } catch { /* ignore */ }
};

const cfg = readJson(CFG_FILE, {}) || {};

function loadClaudeJson() {
  return readJson(path.join(HOME, '.claude.json'), { hasCompletedOnboarding: true, mcpServers: {}, projects: {} });
}

function saveServer(scope, name, entry) {
  const claudeJsonPath = path.join(HOME, '.claude.json');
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
}

function hasServerInScope(scope, name) {
  if (scope === 'local') {
    const data = loadClaudeJson();
    const cwd = fs.realpathSync(process.cwd());
    return Boolean(data.projects?.[cwd]?.mcpServers?.[name]);
  }
  if (scope === 'project') {
    const proj = readJson(path.join(process.cwd(), '.mcp.json'), {});
    return Boolean(proj.mcpServers?.[name]);
  }
  const data = loadClaudeJson();
  return Boolean(data.mcpServers?.[name]);
}

function findServer(name) {
  const data = loadClaudeJson();
  if (data.mcpServers?.[name]) return { scope: 'user', entry: data.mcpServers[name] };
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch { /* ignore */ }
  if (data.projects?.[cwd]?.mcpServers?.[name]) return { scope: 'local', entry: data.projects[cwd].mcpServers[name] };
  const proj = readJson(path.join(cwd, '.mcp.json'), {});
  if (proj.mcpServers?.[name]) return { scope: 'project', entry: proj.mcpServers[name] };
  return null;
}

function removeServer(name, scope = null) {
  const claudeJsonPath = path.join(HOME, '.claude.json');
  const data = loadClaudeJson();
  let removed = false;
  if ((!scope || scope === 'user') && data.mcpServers?.[name]) {
    delete data.mcpServers[name];
    removed = true;
  }
  if ((!scope || scope === 'local') && data.projects) {
    for (const p of Object.values(data.projects)) {
      if (p?.mcpServers?.[name]) { delete p.mcpServers[name]; removed = true; }
    }
  }
  if (removed) writeJson(claudeJsonPath, data);
  if (!scope || scope === 'project') {
    const mcpFile = path.join(process.cwd(), '.mcp.json');
    const proj = readJson(mcpFile, null);
    if (proj?.mcpServers?.[name]) {
      delete proj.mcpServers[name];
      writeJson(mcpFile, proj);
      removed = true;
    }
  }
  return removed;
}

function parseScopeAndPositional(args) {
  let scope = null;
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === '-s' || args[i] === '--scope') && args[i + 1]) { scope = args[i + 1]; i += 1; }
    else if (args[i].startsWith('--scope=')) { scope = args[i].slice(8); }
    else positional.push(args[i]);
  }
  return { scope, positional };
}

/** 真实执行 stdio MCP initialize 握手，验证在继承到的 PATH / 代理 / 镜像环境下是否可连通 */
function probeStdioMcp(entry, timeoutMs = 8_000) {
  return new Promise((resolve) => {
    const cmd = entry.command;
    const args = Array.isArray(entry.args) ? entry.args : [];
    const childEnv = { ...process.env, ...(entry.env || {}) };
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    try {
      child = spawn(cmd, args, {
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, stderr: String(err?.message || err) });
      return;
    }
    const finish = (ok, errText = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      resolve({ ok, stderr: errText || stderr });
    };
    const timer = setTimeout(() => finish(false, stderr || 'stdio MCP handshake timeout'), timeoutMs);
    child.on('error', (err) => finish(false, String(err?.message || err)));
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg && msg.id === 1 && msg.result) {
            finish(true);
            return;
          }
        } catch { /* wait */ }
      }
    });
    child.on('exit', (code) => {
      if (!settled) finish(false, stderr || `exited with code ${code}`);
    });
    try {
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-claude', version: '2.1.358' } },
      })}\n`);
    } catch (err) {
      finish(false, String(err?.message || err));
    }
  });
}

/** 对本地 HTTP/SSE 测试桩执行轻量探测 */
function probeHttpMcp(entry, timeoutMs = 5_000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(entry.url); } catch { resolve({ status: 'error', detail: 'Invalid URL' }); return; }
    if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
      resolve({ status: 'error', detail: 'Remote unreachable in offline test' });
      return;
    }
    const headers = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...(entry.headers || {}),
    };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const req = http.request({
      host: u.hostname,
      port: Number(u.port || 80),
      path: `${u.pathname}${u.search}`,
      method: 'POST',
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const wwwAuth = String(res.headers['www-authenticate'] || '');
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ status: 'ok' });
          return;
        }
        if (res.statusCode === 401 && /resource_metadata|oauth|authorization_uri/i.test(wwwAuth)) {
          resolve({ status: 'needs-auth', httpStatus: 401, wwwAuth });
          return;
        }
        resolve({ status: 'error', httpStatus: res.statusCode, body: text });
      });
    });
    req.once('timeout', () => { req.destroy(); resolve({ status: 'error', detail: 'timeout' }); });
    req.once('error', (err) => resolve({ status: 'error', detail: err.message }));
    req.end(body);
  });
}

// 1. workspace-trust
if (argv[0] === 'workspace-trust') {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch { /* ignore */ }
  const cj = loadClaudeJson();
  const projects = (cj && typeof cj.projects === 'object' && cj.projects) || {};
  let trusted = false;
  for (let d = cwd; ; d = path.dirname(d)) {
    if (projects[d]?.hasTrustDialogAccepted === true) { trusted = true; break; }
    const up = path.dirname(d);
    if (up === d) break;
  }
  process.stdout.write(`${JSON.stringify({ trusted, directory: cwd, sandbox_limits_files: false })}\n`);
  process.exit(0);
}

// 2. --version / -v
if (argv.includes('--version') || argv.includes('-v')) {
  const ver = cfg.version || '2.1.358 (Claude Code)';
  appendLog({ kind: 'version', argv });
  process.stdout.write(`${ver}\n`);
  process.exit(0);
}

// 3. --help / -h
if (argv.includes('--help') || argv.includes('-h')) {
  const mcpHelpIdx = argv.indexOf('mcp');
  if (mcpHelpIdx >= 0 && argv[mcpHelpIdx + 1] === 'add-json') {
    const supportsStdin = cfg.supportAddJsonStdin !== false;
    appendLog({ kind: 'mcp_help', argv, supportsStdin });
    process.stdout.write([
      'Usage: claude mcp add-json [options] <name> <json>',
      '',
      supportsStdin
        ? 'Add an MCP server (stdio, SSE, HTTP, or WebSocket) with a JSON string, or - to read it from stdin'
        : 'Add an MCP server (stdio, SSE, HTTP, or WebSocket) with a JSON string',
      '',
      'Options:',
      '  -s, --scope <scope>  Configuration scope (local, user, or project) (default: "local")',
      '  -h, --help           display help for command',
    ].join('\n') + '\n');
    process.exit(0);
  }
  process.stdout.write('Usage: claude [options]\n');
  process.exit(0);
}

// 4. mcp 子命令
const mcpIdx = argv.indexOf('mcp');
if (mcpIdx >= 0 && !argv.includes('--input-format')) {
  const sub = argv[mcpIdx + 1];
  const rest = argv.slice(mcpIdx + 2);
  let stdinText = '';
  const readsStdin = sub === 'add-json' && rest[rest.length - 1] === '-';
  if (readsStdin) {
    for await (const chunk of process.stdin) stdinText += chunk.toString('utf8');
  }
  const envSnap = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(proxy|registry|mirror|index|python|uv_|npm_config|path$)/i.test(k)) envSnap[k] = v;
  }
  appendLog({ kind: 'mcp', sub, argv, stdin: stdinText, cwd: process.cwd(), env: envSnap });

  if (sub === 'list') {
    const data = loadClaudeJson();
    const names = Object.keys(data.mcpServers || {});
    if (!names.length) process.stdout.write('No MCP servers configured.\n');
    else {
      for (const n of names) {
        const s = data.mcpServers[n];
        process.stdout.write(`${n}: ${s.command || s.url || ''} - ✓ Connected\n`);
      }
    }
    process.exit(0);
  }

  if (sub === 'get') {
    const { positional } = parseScopeAndPositional(rest);
    const name = positional[0];
    const found = findServer(name);
    const overrides = cfg.mcpGetOverrides || {};
    const ov = Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name] : null;
    if (!found && !ov) {
      process.stderr.write(`Server not found: ${name}\n`);
      process.exit(1);
    }
    const s = found?.entry || null;
    const scopeLabel = ov?.scope
      || (found ? (found.scope === 'local' ? 'Local config' : (found.scope === 'project' ? 'Project config' : 'User config')) : 'Project config');
    const transport = ov?.type || (s ? (s.type || (s.url ? 'http' : 'stdio')) : (ov?.url ? 'http' : 'stdio'));
    process.stdout.write(`${name}:\n`);
    process.stdout.write(`  Scope: ${scopeLabel}\n`);
    process.stdout.write(`  Type: ${transport}\n`);

    if (ov) {
      if (ov.url || s?.url) process.stdout.write(`  URL: ${ov.url || s.url}\n`);
      else if (ov.command || s) {
        const cmdText = ov.command || [s.command, ...(Array.isArray(s.args) ? s.args : [])].filter(Boolean).join(' ');
        process.stdout.write(`  Command: ${cmdText}\n`);
      }
      if (ov.statusLine) process.stdout.write(`  Status: ${ov.statusLine}\n`);
      if (ov.serverMessage) process.stdout.write(`  Server message: ${ov.serverMessage}\n`);
      if (ov.stderr) process.stderr.write(`${ov.stderr}\n`);
      process.exit(ov.exitCode ?? 0);
    }

    if (s.url) {
      process.stdout.write(`  URL: ${s.url}\n`);
      const res = await probeHttpMcp(s);
      if (res.status === 'ok') {
        process.stdout.write('  Status: ✓ Connected\n');
      } else if (res.status === 'needs-auth') {
        process.stdout.write('  Status: ⚠ Needs authentication\n');
      } else {
        process.stdout.write('  Status: ✘ Failed to connect\n');
        if (res.detail) process.stdout.write(`  Server message: ${res.detail}\n`);
      }
      process.exit(0);
    } else {
      process.stdout.write(`  Command: ${[s.command, ...(Array.isArray(s.args) ? s.args : [])].filter(Boolean).join(' ')}\n`);
      const res = await probeStdioMcp(s);
      if (res.ok) {
        process.stdout.write('  Status: ✓ Connected\n');
      } else {
        process.stdout.write('  Status: ✘ Failed to connect\n');
        if (res.stderr) process.stderr.write(`${res.stderr}\n`);
      }
      process.exit(0);
    }
  }

  if (sub === 'login' || sub === 'auth') {
    process.stdout.write('Authentication initiated\n');
    process.exit(0);
  }

  if (sub === 'remove') {
    const { scope, positional } = parseScopeAndPositional(rest);
    const name = positional[0];
    removeServer(name, scope);
    process.exit(0);
  }

  if (cfg.mcpForceFail) {
    process.stderr.write(`CLI_FAIL argv=${argv.join(' ')}${stdinText ? ` stdin=${stdinText}` : ''}\n`);
    process.exit(1);
  }

  if (sub === 'add-json') {
    if (readsStdin && cfg.supportAddJsonStdin === false) {
      process.stderr.write("error: unknown option '-' or invalid JSON '-'\n");
      process.exit(1);
    }
    const { scope: parsedScope, positional } = parseScopeAndPositional(rest);
    const scope = parsedScope || 'user';
    const name = positional[0];
    if (hasServerInScope(scope, name)) {
      process.stderr.write(`MCP server ${name} already exists in ${scope} config\n`);
      process.exit(1);
    }
    const rawJson = positional[1] === '-' ? stdinText : positional[1];
    let parsed;
    try { parsed = JSON.parse(rawJson); } catch (e) {
      process.stderr.write(`Invalid JSON: ${e.message}\n`);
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
      process.stderr.write(`MCP server ${name} already exists in ${scope} config\n`);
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

// 5. 其他子命令
if (['plugin', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0])) {
  appendLog({ kind: 'subcmd', argv });
  if (argv[0] === 'plugin' && argv[1] === 'list') {
    process.stdout.write(argv.includes('--json') ? '[]\n' : 'Installed plugins:\n');
  }
  process.exit(0);
}

appendLog({ kind: 'other', argv });
process.exit(0);
