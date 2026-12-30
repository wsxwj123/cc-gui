// r365-sidebranch-antigravity-ux 纯黑盒验收公共脚手架（零项目内部模块导入）
// 独占端口段：6720–6729，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CLAUDE_SCRIPT = path.join(WORKTREE, 'tests', 'acceptance', 'r345-side-branch-sessions', 'helpers', 'fake-claude.mjs');
export const FAKE_CF_SCRIPT = path.join(WORKTREE, 'tests', 'acceptance', 'r345-side-branch-sessions', 'helpers', 'fake-cloudflared.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export const PORT_MIN = 6720;
export const PORT_MAX = 6729;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const newUuid = () => crypto.randomUUID();
export const sha256File = (filePath) => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
export const encodeProjectHash = (dirPath) => {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* 忽略 */ }
  return real.replace(/[^a-zA-Z0-9-]/g, '-');
};

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
  }
});

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 硬拒绝受保护端口 ${n}`);
  assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 端口必须位于 ${PORT_MIN}–${PORT_MAX}，实际 ${n}`);
  return n;
}

export async function findFreePort(host = '127.0.0.1') {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const start = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(start + i) % candidates.length];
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
  throw new Error(`独占端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 80) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve().then(() => fn()).catch(() => null);
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R365_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* 忽略 */ }
  }
}

function shellSingleQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function writeShim(dir, baseName, targetScript, shimEnv = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, baseName);
  const lines = ['#!/bin/sh'];
  for (const [k, v] of Object.entries(shimEnv)) {
    if (v === undefined || v === null || v === '') continue;
    lines.push(`export ${k}=${shellSingleQuote(v)}`);
  }
  lines.push(`exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(targetScript)} "$@"`);
  fs.writeFileSync(dest, `${lines.join('\n')}\n`, { mode: 0o755 });
  fs.chmodSync(dest, 0o755);
  return dest;
}

export function makeRunDir(tag = 'run') {
  const rootEnv = process.env.R365_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r365-${tag}-`)));
  fs.mkdirSync(path.join(dir, 'home', '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ctl'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'fakebin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'workspaces'), { recursive: true });
  return dir;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 忽略 */ }
}

/** 校验统一错误外壳 { ok: false, code, error } 且不含宿主机/隔离 HOME 绝对路径与堆栈。 */
export function assertErrorEnvelope(res, expectedStatus, expectedCode, homeDir, label = '') {
  assert.equal(res.status, expectedStatus, `${label}: 期望 HTTP ${expectedStatus}，实际 ${res.status}: ${res.text}`);
  assert.equal(res.json?.ok, false, `${label}: 错误响应须含 ok: false，实际 ${res.text}`);
  assert.equal(res.json?.code, expectedCode, `${label}: 期望错误码 ${expectedCode}，实际 ${res.json?.code} (${res.text})`);
  assert.equal(typeof res.json?.error, 'string', `${label}: 错误响应须含中文 error 字符串`);
  assert.ok(res.json.error.length > 0, `${label}: error 不得为空`);
  const text = String(res.text || '');
  if (homeDir) assert.ok(!text.includes(homeDir), `${label}: 不得泄露隔离 HOME 路径`);
  const user = os.userInfo().username;
  if (user && user.length >= 3) assert.ok(!text.includes(`/Users/${user}`), `${label}: 不得泄露宿主机用户路径`);
  assert.ok(!/\bat\s+\S+\s+\(\//.test(text), `${label}: 不得泄露调用堆栈`);
}

export const ALLOWED_BRANCH_META_KEYS = new Set([
  'sessionId', 'parentSessionId', 'forkedFromSessionId', 'projectHash',
  'forkedAtUuid', 'parentPermissionMode', 'maxPermissionClass',
  'notifyParent', 'noTools', 'createdAt', 'updatedAt', 'lastNotifyStatus',
]);

export function assertPublicBranchMeta(meta, label = 'BranchMeta') {
  assert.ok(meta && typeof meta === 'object' && !Array.isArray(meta), `${label} 须为对象`);
  const keys = Object.keys(meta);
  assert.equal(keys.length, 12, `${label} 应维持 12 个公开字段，实际 ${keys.length}: ${keys.join(',')}`);
  for (const key of keys) {
    assert.ok(ALLOWED_BRANCH_META_KEYS.has(key), `${label} 出现未声明字段: ${key}`);
  }
}

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.45',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r365-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  return { ...h, ...extra };
}

export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 20_000,
} = {}) {
  assertSafePort(port, 'httpRaw 目标端口');
  const payload = body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const reqHeaders = { Connection: 'close', ...headers };
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payload.length);
    }
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    const req = http.request({ host: target, port, agent: false, method, path: reqPath, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
      res.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy(new Error(`HTTP ${method} ${reqPath} 超时`));
        reject(new Error(`HTTP ${method} ${reqPath} 超时`));
      }
    }, timeoutMs);
    req.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    if (payload !== null) req.end(payload);
    else req.end();
  });
}

export function parseAuthCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return null;
  const first = line.split(';')[0] || '';
  return first.includes('=') ? first.trim() : null;
}

export function countJsonlFiles(dir) {
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).length;
}

export function listJsonlFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
}

export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  enableFakeCloudflared = false,
  initialSettings = null,
  fakeClaudeScript = FAKE_CLAUDE_SCRIPT,
  extraEnv = {},
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const ctl = path.join(runDir, 'ctl');
  const fakebin = path.join(runDir, 'fakebin');
  const wsRoot = path.join(runDir, 'workspaces');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  const prefsPath = path.join(home, '.claude-gui', 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* 忽略 */ }
    fs.writeFileSync(prefsPath, `${JSON.stringify({ releaseNotesSeen: ver })}\n`);
  }
  const permFlag = path.join(home, '.claude-gui', 'permission-guide-shown.flag');
  if (!fs.existsSync(permFlag)) fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);

  const settingsFile = path.join(home, '.claude', 'settings.json');
  if (!fs.existsSync(settingsFile)) {
    fs.writeFileSync(settingsFile, `${JSON.stringify(initialSettings || { model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`);
  }
  const claudeJsonFile = path.join(home, '.claude.json');
  if (!fs.existsSync(claudeJsonFile)) {
    fs.writeFileSync(claudeJsonFile, `${JSON.stringify({ hasCompletedOnboarding: true, mcpServers: {}, projects: {} }, null, 2)}\n`);
  }

  const cliShim = writeShim(fakebin, 'claude', fakeClaudeScript, {
    R345_CTL_DIR: ctl,
    ...(process.env.R365_PIDFILE ? { R345_PIDFILE: process.env.R365_PIDFILE } : {}),
  });
  fs.writeFileSync(path.join(home, '.claude-gui', 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (enableFakeCloudflared) {
    if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R345_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R365_PIDFILE ? { R345_PIDFILE: process.env.R365_PIDFILE } : {}),
    });
  }

  let port = null;
  let oaPort = null;
  let anPort = null;
  let gmPort = null;
  let child = null;
  let logFd = null;
  let base = '';

  const launch = async () => {
    port = await findFreePort();
    oaPort = await findFreePort();
    anPort = await findFreePort();
    gmPort = await findFreePort();
    const logPath = path.join(runDir, `server-${port}.log`);
    logFd = fs.openSync(logPath, 'a');

    const env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token)/i.test(k)) {
        delete env[k];
      }
    }
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      CU_TEST_HOME: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      TMPDIR: tmpDir,
      TEMP: tmpDir,
      TMP: tmpDir,
      PATH: `${fakebin}${path.delimiter}${env.PATH || '/usr/bin:/bin'}`,
      PORT: String(port),
      HOST: '127.0.0.1',
      OPENAI_PROXY_PORT: String(oaPort),
      ANTHROPIC_PROXY_PORT: String(anPort),
      CGUI_GEMINI_PROXY_PORT: String(gmPort),
      CGUI_DISABLE_FILE_WATCHER: '1',
      CGUI_OPEN_BROWSER: '0',
      CGUI_NO_OPEN: '1',
      DISABLE_AUTOUPDATER: '1',
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
      R345_CTL_DIR: ctl,
      ...extraEnv,
    });

    child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: WORKTREE,
      env,
      stdio: ['ignore', logFd, logFd],
      detached: process.platform !== 'win32',
    });
    recordPid(`server-${tag}`, child.pid);
    base = `http://127.0.0.1:${port}`;

    const ready = await waitFor(async () => {
      if (child.exitCode !== null) return null;
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
      return r.ok ? true : null;
    }, 25_000, 120);

    if (!ready) {
      let logTail = '';
      try { logTail = fs.readFileSync(logPath, 'utf8').slice(-1200); } catch { /* 忽略 */ }
      throw new Error(`隔离后端启动失败 (port=${port}, exit=${child?.exitCode}):\n${logTail}`);
    }

    await fetch(`${base}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dismiss' }),
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  };

  const stopChildOnly = async () => {
    if (child && child.exitCode === null) {
      const pid = child.pid;
      if (process.platform !== 'win32') {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* 忽略 */ }
      }
      try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
      const end = Date.now() + 4500;
      while (child.exitCode === null && Date.now() < end) await sleep(60);
      if (child.exitCode === null) {
        if (process.platform !== 'win32') {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
        }
        try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
      }
      activeChildPids.delete(pid);
    }
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* 忽略 */ }
      logFd = null;
    }
    const cliPidFile = path.join(ctl, 'cli-pids.log');
    if (fs.existsSync(cliPidFile)) {
      for (const l of fs.readFileSync(cliPidFile, 'utf8').split('\n').filter(Boolean)) {
        const p = Number(l.trim().split(/\s+/).at(-1));
        if (Number.isInteger(p) && p > 1) {
          try { process.kill(p, 'SIGKILL'); } catch { /* 已退出 */ }
        }
      }
      try { fs.writeFileSync(cliPidFile, ''); } catch { /* 忽略 */ }
    }
    for (const p of [port, oaPort, anPort, gmPort]) {
      if (p) releasePort(p);
    }
    port = oaPort = anPort = gmPort = null;
    child = null;
  };

  await launch();

  const inst = {
    runDir,
    home,
    ctl,
    wsRoot,
    get port() { return port; },
    get base() { return base; },

    createWorkspace(name = 'ws') {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(wsRoot, `${name}-`)));
      const hash = encodeProjectHash(dir);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: dir, addedAt: Date.now() })}\n`);
      const cj = JSON.parse(fs.readFileSync(claudeJsonFile, 'utf8'));
      cj.projects = cj.projects || {};
      cj.projects[dir] = { ...(cj.projects[dir] || {}), hasTrustDialogAccepted: true };
      fs.writeFileSync(claudeJsonFile, `${JSON.stringify(cj, null, 2)}\n`);
      const trustFile = path.join(home, '.claude-gui', 'workspace-trust.json');
      let tObj = {};
      try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')); } catch { /* 忽略 */ }
      if (!Array.isArray(tObj.ccGui)) tObj.ccGui = [];
      if (!tObj.ccGui.includes(dir)) tObj.ccGui.push(dir);
      fs.writeFileSync(trustFile, `${JSON.stringify(tObj, null, 2)}\n`);
      return { cwd: dir, hash, pDir, name: path.basename(dir) };
    },

    seedSession(proj, {
      sid = newUuid(),
      title = '测试主会话',
      turns = null,
      rawLines = null,
      model = 'claude-sonnet-4-6',
      effort = 'high',
      archived = false,
      ageMs = 60_000,
    } = {}) {
      const t0 = Date.now() - ageMs;
      const baseLine = { sessionId: sid, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
      let lines = [];
      const uuids = [];
      let parentUuid = null;
      if (Array.isArray(rawLines)) {
        lines = rawLines.map((l) => ({ ...baseLine, ...l }));
        parentUuid = [...lines].reverse().find((l) => typeof l?.uuid === 'string')?.uuid || null;
      } else {
        const pairs = turns || [
          { q: `${title}：第一轮问题`, a: `${title}_REPLY_1` },
          { q: `${title}：第二轮追问`, a: `${title}_REPLY_2` },
        ];
        pairs.forEach((pair, idx) => {
          const uId = pair.uUuid || newUuid();
          const aId = pair.aUuid || newUuid();
          lines.push({
            ...baseLine,
            parentUuid,
            type: 'user',
            uuid: uId,
            timestamp: new Date(t0 + idx * 4000).toISOString(),
            message: { role: 'user', content: pair.q },
          });
          lines.push({
            ...baseLine,
            parentUuid: uId,
            type: 'assistant',
            uuid: aId,
            effort,
            timestamp: new Date(t0 + idx * 4000 + 2000).toISOString(),
            message: {
              id: `msg_${aId.slice(0, 8)}`,
              type: 'message',
              role: 'assistant',
              model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: pair.a }],
              usage: { input_tokens: 100, output_tokens: 40 },
            },
          });
          uuids.push({ uId, aId });
          parentUuid = aId;
        });
      }
      if (typeof title === 'string' && title.trim()) {
        lines.push({ type: 'custom-title', customTitle: title, sessionId: sid });
      }
      const file = path.join(proj.pDir, `${sid}.jsonl`);
      fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
      if (archived) fs.writeFileSync(path.join(proj.pDir, `${sid}.jsonl.archived`), '');
      return { sid, file, uuids, lastUuid: parentUuid, title, cwd: proj.cwd, hash: proj.hash };
    },

    /** 构造含多轮工具调用的助手回合，用于验证 coveredUuids 与超长继承翻页。 */
    seedLongToolSession(proj, { sid = newUuid(), title = '超长工具主会话', turnCount = 18 } = {}) {
      const t0 = Date.now() - turnCount * 10_000;
      const baseLine = { sessionId: sid, cwd: proj.cwd, version: '2.1.358', userType: 'external', isSidechain: false, gitBranch: '' };
      const lines = [];
      const uuids = [];
      let parentUuid = null;
      for (let i = 1; i <= turnCount; i += 1) {
        const uId = newUuid();
        const aToolId = newUuid();
        const uResId = newUuid();
        const aEndId = newUuid();
        const toolUseId = `toolu_r365_${i}`;
        const ts = t0 + i * 6000;
        lines.push({
          ...baseLine, parentUuid, type: 'user', uuid: uId,
          timestamp: new Date(ts).toISOString(),
          message: { role: 'user', content: `${title}_Q${i}` },
        });
        lines.push({
          ...baseLine, parentUuid: uId, type: 'assistant', uuid: aToolId,
          timestamp: new Date(ts + 1000).toISOString(),
          message: {
            id: `msg_r365_${i}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: `/tmp/f${i}.txt` } }],
            usage: { input_tokens: 50, output_tokens: 20 },
          },
        });
        lines.push({
          ...baseLine, parentUuid: aToolId, type: 'user', uuid: uResId,
          timestamp: new Date(ts + 2000).toISOString(),
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text: `READ_OK_${i}` }] }],
          },
        });
        lines.push({
          ...baseLine, parentUuid: uResId, type: 'assistant', uuid: aEndId,
          timestamp: new Date(ts + 3000).toISOString(),
          message: {
            id: `msg_r365_${i}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn',
            content: [{ type: 'text', text: `${title}_A${i}` }],
            usage: { input_tokens: 60, output_tokens: 30 },
          },
        });
        uuids.push({ uId, aToolId, uResId, aEndId });
        parentUuid = aEndId;
      }
      lines.push({ type: 'custom-title', customTitle: title, sessionId: sid });
      const file = path.join(proj.pDir, `${sid}.jsonl`);
      fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return { sid, file, uuids, lastUuid: parentUuid, title, cwd: proj.cwd, hash: proj.hash };
    },

    writeScript(name, def) {
      const dir = path.join(ctl, 'scripts');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(def, null, 2));
    },

    setFakeCfState(state) {
      fs.writeFileSync(cfStatePath, JSON.stringify(state, null, 2));
    },

    touchCtl(rel) {
      const full = path.join(ctl, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, String(Date.now()));
    },

    hasCtl(rel) {
      return fs.existsSync(path.join(ctl, rel));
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

    async api(method, urlPath, body, { headers = {}, timeoutMs = 25_000, signal = null } = {}) {
      const reqHeaders = { ...headers };
      if (body !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        reqHeaders['content-type'] = 'application/json';
      }
      const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        signal: signal || AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: res.status, headers: res.headers, json, text };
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
              const data = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
              if (!data) continue;
              try { events.push(JSON.parse(data)); } catch { /* 忽略 */ }
            }
          }
        } catch { /* 忽略 */ } finally {
          ended = true;
        }
      })();
      return {
        events,
        done,
        get ended() { return ended; },
        waitEvent: (pred, ms = 20_000) => waitFor(() => events.find(pred) || null, ms, 50),
        close: () => { try { ctrl.abort(); } catch { /* 忽略 */ } },
      };
    },

    async openWs() {
      const msgs = [];
      const sock = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: base });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('WS open timeout')), 8_000);
        sock.once('open', () => { clearTimeout(t); resolve(); });
        sock.once('error', (e) => { clearTimeout(t); reject(e); });
      });
      sock.on('message', (d) => {
        try { msgs.push(JSON.parse(d.toString('utf8'))); } catch { /* 忽略 */ }
      });
      return {
        msgs,
        waitMsg: (pred, ms = 12_000) => waitFor(() => msgs.find(pred) || null, ms, 50),
        close: () => { try { sock.terminate(); } catch { /* 忽略 */ } },
      };
    },

    async sendAndWaitDone(chatBody, { timeoutMs = 20_000 } = {}) {
      const res = await inst.api('POST', '/api/chat', chatBody);
      assert.equal(res.status, 200, `POST /api/chat 应返回 200，实际 ${res.status}: ${res.text}`);
      assert.ok(res.json?.pid, `POST /api/chat 应返回 pid: ${res.text}`);
      const sse = inst.openSse(res.json.pid);
      try {
        const doneEv = await sse.waitEvent((e) => e && (e.type === 'done' || e.type === 'result'), timeoutMs);
        assert.ok(doneEv, `SSE 未在 ${timeoutMs}ms 内结束`);
        await sleep(150);
        return { pid: res.json.pid, events: sse.events, sessionId: res.json.sessionId || chatBody.sessionId };
      } finally {
        sse.close();
      }
    },

    async startTunnelAndLogin(accessProfile, slug, cfIp, password) {
      await inst.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
      inst.setFakeCfState({ mode: 'quick-ok', slug });
      const st = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile });
      assert.equal(st.status, 200, `启动 ${accessProfile} 隧道应返 200: ${st.text}`);
      const hostname = st.json.status.hostname;
      const lg = await httpRaw(port, {
        method: 'POST',
        path: '/api/login',
        headers: tunnelHeaders(hostname, { cfIp }),
        body: { password },
      });
      assert.equal(lg.status, 200, `隧道登录应返 200: ${lg.text}`);
      const cookie = parseAuthCookie(lg.headers);
      assert.ok(cookie, '隧道登录须返回会话 Cookie');
      return { hostname, cookie };
    },

    async stop({ cleanupDir = ownsDir } = {}) {
      await stopChildOnly();
      if (cleanupDir) rmDirSafe(runDir);
    },
  };

  return inst;
}
