// r373-fork-worktree-choice 纯黑盒验收公共脚手架（零项目内部模块导入）
// 约束：
// - 独占端口段 6780–6789，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
// - 所有隔离实例使用 mktemp -d 临时 HOME/CLAUDE_CONFIG_DIR，并以 --import cu-preload.mjs + CU_TEST_HOME 启动
// - 仅通过公开 HTTP 接口、假 CLI/Git 垫片日志、Git 磁盘状态与 Playwright 观测外部行为
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CLAUDE_SCRIPT = path.join(__dirname, 'fake-claude.mjs');
export const FAKE_CF_SCRIPT = path.resolve(SUITE_DIR, '..', 'r345-side-branch-sessions', 'helpers', 'fake-cloudflared.mjs');
export const CU_PRELOAD_SCRIPT = path.resolve(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6780;
export const PORT_MAX = 6789;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SHA40_RE = /^[0-9a-f]{40}$/;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const newUuid = () => crypto.randomUUID();

export const REAL_GIT = (() => {
  try {
    const out = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch { /* fallback */ }
  for (const cand of ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git']) {
    if (fs.existsSync(cand)) return cand;
  }
  return 'git';
})();

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* 忽略 */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* 忽略 */ }
  }
});

export function encodeProjectHash(dirPath) {
  let real = dirPath;
  try { real = fs.realpathSync(dirPath); } catch { /* 忽略 */ }
  const s = process.platform === 'darwin' ? real.normalize('NFC') : real;
  const c = s.replace(/[^a-zA-Z0-9]/g, '-');
  if (c.length <= 200) return c;
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return `${c.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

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
  const offset = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(offset + i) % candidates.length];
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.unref();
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
  if (port) allocatedPorts.delete(Number(port));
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
  const pf = process.env.R373_PIDFILE;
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
  const rootEnv = process.env.R373_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r373-${tag}-`)));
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

export function gitEnv(extra = {}) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: '/nonexistent',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'R373 Test',
    GIT_AUTHOR_EMAIL: 'r373@local.test',
    GIT_COMMITTER_NAME: 'R373 Test',
    GIT_COMMITTER_EMAIL: 'r373@local.test',
    ...extra,
  };
}

export function runGit(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync(REAL_GIT, ['-C', cwd, ...args], { env: gitEnv(), encoding: 'utf8' });
  if (!allowFail && r.status !== 0) {
    throw new Error(`git -C ${cwd} ${args.join(' ')} 失败 (code=${r.status}): ${r.stderr || r.stdout}`);
  }
  return r;
}

export function initGitRepo(dir, { withCommit = true, branch = 'main' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const real = fs.realpathSync(dir);
  runGit(real, ['init', '-b', branch]);
  fs.writeFileSync(path.join(real, 'README.md'), `# ${path.basename(real)}\n`);
  if (withCommit) {
    runGit(real, ['add', 'README.md']);
    runGit(real, ['commit', '-q', '-m', 'init']);
  }
  return real;
}

export function gitHeadSha(repoDir) {
  return runGit(repoDir, ['rev-parse', 'HEAD']).stdout.trim();
}

export function listGitBranches(repoDir) {
  const r = runGit(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { allowFail: true });
  if (r.status !== 0) return [];
  return String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export function listDirSafe(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort();
}

/** 校验统一错误体 { ok: false, code, error }，且不泄露主机路径、堆栈或 git 命令原文输出。 */
export function assertErrorEnvelope(res, expectedStatus, expectedCode, homeDir, label = '') {
  assert.equal(res.status, expectedStatus, `${label}: 期望 HTTP ${expectedStatus}，实际 ${res.status}: ${res.text}`);
  assert.equal(res.json?.ok, false, `${label}: 错误响应须含 ok: false，实际 ${res.text}`);
  assert.equal(res.json?.code, expectedCode, `${label}: 期望错误码 ${expectedCode}，实际 ${res.json?.code} (${res.text})`);
  assert.equal(typeof res.json?.error, 'string', `${label}: 错误响应须含中文 error 字符串`);
  assert.ok(res.json.error.trim().length > 0, `${label}: error 不得为空`);
  assertNoSensitiveLeak(res.text, homeDir, label);
}

export function assertNoSensitiveLeak(rawText, homeDir, label = '') {
  const text = String(rawText || '');
  if (homeDir) assert.equal(text.includes(homeDir), false, `${label}: 不得泄露隔离 HOME 路径`);
  let user = '';
  try { user = os.userInfo().username; } catch { /* 忽略 */ }
  if (user && user.length >= 3) {
    assert.equal(text.includes(`/Users/${user}`), false, `${label}: 不得泄露宿主机用户路径`);
  }
  assert.equal(/\bat\s+\S+\s+\(\//.test(text), false, `${label}: 不得泄露调用堆栈`);
  assert.equal(/\bfatal:\s|\bwarning:\s|\bENOENT:|\bEACCES:|\bspawn\s+git\b/i.test(text), false, `${label}: 不得泄露底层命令或系统错误原文`);
}

export function assertNoStoreHeader(headers, label = '') {
  const cc = String(headers?.['cache-control'] || headers?.get?.('cache-control') || '').toLowerCase();
  assert.ok(cc.includes('no-store'), `${label}: 响应须包含 Cache-Control: no-store，实际 "${cc}"`);
}

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.73',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r373-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  return { ...h, ...extra };
}

export function parseAuthCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return null;
  const first = line.split(';')[0] || '';
  return first.includes('=') ? first.trim() : null;
}

export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 25_000,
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

/** 启动本机透明边缘反向代理，将 Playwright 流量包装为受限公网托管隧道请求 */
export async function startTunnelEdgeProxy(serverPort, tunnelHost, { cfIp = '203.0.113.88', cookie } = {}) {
  assertSafePort(serverPort, 'edge proxy upstream');
  const proxyPort = await findFreePort('127.0.0.1');
  const activeSockets = new Set();
  let closing = false;
  const trackSocket = (sock) => {
    if (!sock) return;
    activeSockets.add(sock);
    const cleanup = () => activeSockets.delete(sock);
    sock.once('close', cleanup);
    sock.once('error', cleanup);
  };

  const server = http.createServer((req, res) => {
    if (closing) {
      if (!res.headersSent) res.writeHead(503);
      res.end('edge proxy closing');
      return;
    }
    const fwdHeaders = { ...req.headers };
    fwdHeaders.host = tunnelHost;
    fwdHeaders['cf-ray'] = `r373-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
    fwdHeaders['cf-connecting-ip'] = cfIp;
    fwdHeaders['cf-visitor'] = JSON.stringify({ scheme: 'https' });
    if (fwdHeaders.origin) fwdHeaders.origin = `https://${tunnelHost}`;
    if (fwdHeaders.referer) fwdHeaders.referer = `https://${tunnelHost}/`;
    if (cookie) {
      fwdHeaders.cookie = fwdHeaders.cookie ? `${cookie}; ${fwdHeaders.cookie}` : cookie;
    }
    const up = http.request({
      host: '127.0.0.1',
      port: serverPort,
      method: req.method,
      path: req.url,
      headers: fwdHeaders,
    }, (upRes) => {
      const respHeaders = { ...upRes.headers };
      delete respHeaders['content-security-policy'];
      res.writeHead(upRes.statusCode || 502, respHeaders);
      upRes.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end('bad gateway');
    });
    req.on('aborted', () => up.destroy());
    req.pipe(up);
  });

  server.on('connection', (sock) => {
    if (closing) { sock.destroy(); return; }
    trackSocket(sock);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    if (closing) { clientSocket.destroy(); return; }
    trackSocket(clientSocket);
    const upSocket = net.connect(serverPort, '127.0.0.1', () => {
      if (closing) { upSocket.destroy(); clientSocket.destroy(); return; }
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const hdrs = { ...req.headers };
      hdrs.host = tunnelHost;
      hdrs.origin = `https://${tunnelHost}`;
      hdrs['cf-ray'] = `r373-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
      hdrs['cf-connecting-ip'] = cfIp;
      hdrs['cf-visitor'] = JSON.stringify({ scheme: 'https' });
      if (cookie) hdrs.cookie = hdrs.cookie ? `${cookie}; ${hdrs.cookie}` : cookie;
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      }
      upSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upSocket.write(head);
      upSocket.pipe(clientSocket);
      clientSocket.pipe(upSocket);
    });
    trackSocket(upSocket);
    upSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upSocket.destroy());
    upSocket.on('close', () => { if (!clientSocket.destroyed) clientSocket.destroy(); });
    clientSocket.on('close', () => { if (!upSocket.destroyed) upSocket.destroy(); });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(proxyPort, '127.0.0.1', resolve);
  });

  return {
    port: proxyPort,
    base: `http://127.0.0.1:${proxyPort}`,
    async close() {
      closing = true;
      for (const sock of [...activeSockets]) {
        try { sock.destroy(); } catch { /* 忽略 */ }
      }
      activeSockets.clear();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2500);
        timer.unref?.();
        try { server.close(() => { clearTimeout(timer); resolve(); }); } catch { clearTimeout(timer); resolve(); }
      });
      releasePort(proxyPort);
    },
  };
}

/** 启动完全隔离的真实 server/index.js 实例 */
export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  wrapGit = false,
  enableFakeCloudflared = false,
  holdReleaseFile = '',
  extraEnv = {},
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const ctl = path.join(runDir, 'ctl');
  const fakebin = path.join(runDir, 'fakebin');
  const wsRoot = path.join(runDir, 'workspaces');
  const guiDir = path.join(home, '.claude-gui');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');
  const gitCallsLog = path.join(ctl, 'git-calls.log');
  const claudeJsonFile = path.join(home, '.claude.json');
  const settingsFile = path.join(home, '.claude', 'settings.json');
  const networkConfigPath = path.join(guiDir, 'network.json');

  const prefsPath = path.join(guiDir, 'prefs.json');
  if (!fs.existsSync(prefsPath)) {
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch { /* 忽略 */ }
    fs.writeFileSync(prefsPath, `${JSON.stringify({ onboarding: { dismissed: true, completed: true }, releaseNotesSeen: ver })}\n`);
  }
  const permFlag = path.join(guiDir, 'permission-guide-shown.flag');
  if (!fs.existsSync(permFlag)) fs.writeFileSync(permFlag, `${new Date().toISOString()}\n`);

  if (!fs.existsSync(settingsFile)) {
    fs.writeFileSync(settingsFile, `${JSON.stringify({ model: 'claude-sonnet-4-6', env: {} }, null, 2)}\n`);
  }
  if (!fs.existsSync(claudeJsonFile)) {
    fs.writeFileSync(claudeJsonFile, `${JSON.stringify({ hasCompletedOnboarding: true, mcpServers: {}, projects: {} }, null, 2)}\n`);
  }

  const cliShim = writeShim(fakebin, 'claude', FAKE_CLAUDE_SCRIPT, {
    R373_CTL_DIR: ctl,
    ...(holdReleaseFile ? { R373_HOLD_RELEASE_FILE: holdReleaseFile } : {}),
    ...(process.env.R373_PIDFILE ? { R373_PIDFILE: process.env.R373_PIDFILE } : {}),
  });
  fs.writeFileSync(path.join(guiDir, 'claude-bin.json'), `${JSON.stringify({ path: cliShim }, null, 2)}\n`);

  if (wrapGit) {
    fs.writeFileSync(gitCallsLog, '');
    const gitShim = path.join(fakebin, 'git');
    fs.writeFileSync(
      gitShim,
      `#!/bin/sh\nprintf '%s\\t%s\\t%s\\n' "$$" "$(pwd -P)" "$*" >> ${shellSingleQuote(gitCallsLog)}\nexec ${shellSingleQuote(REAL_GIT)} "$@"\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(gitShim, 0o755);
  }

  if (enableFakeCloudflared) {
    if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok' }));
    writeShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R345_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R373_PIDFILE ? { R373_PIDFILE: process.env.R373_PIDFILE } : {}),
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
      if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|node_extra_ca_certs|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token)/i.test(k)) {
        delete env[k];
      }
    }
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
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
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      R373_CTL_DIR: ctl,
      ...extraEnv,
    });

    child = spawn(process.execPath, ['--import', pathToFileURL(CU_PRELOAD_SCRIPT).href, SERVER_ENTRY], {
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
      const end = Date.now() + 5000;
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
    guiDir,
    ctl,
    wsRoot,
    networkConfigPath,
    cliShim,
    get port() { return port; },
    get base() { return base; },

    async restart() {
      await stopChildOnly();
      await launch();
    },

    createWorkspace(name = 'ws', { initGit = false, withCommit = true, trusted = true, parentDir = wsRoot } = {}) {
      fs.mkdirSync(parentDir, { recursive: true });
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(parentDir, `${name}-`)));
      const hash = encodeProjectHash(dir);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: dir, addedAt: Date.now() })}\n`);
      if (initGit) {
        initGitRepo(dir, { withCommit });
      }
      if (trusted) inst.setWorkspaceTrusted(dir, true);
      return { cwd: dir, hash, pDir, name: path.basename(dir) };
    },

    registerExistingDir(dir, { trusted = false, writeMeta = true } = {}) {
      const real = fs.existsSync(dir) ? fs.realpathSync(dir) : dir;
      const hash = encodeProjectHash(real);
      const pDir = path.join(home, '.claude', 'projects', hash);
      fs.mkdirSync(pDir, { recursive: true });
      if (writeMeta) {
        fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: real, addedAt: Date.now() })}\n`);
      }
      if (trusted) inst.setWorkspaceTrusted(real, true);
      return { cwd: real, hash, pDir, name: path.basename(real) };
    },

    setWorkspaceTrusted(dir, trusted) {
      const cj = JSON.parse(fs.readFileSync(claudeJsonFile, 'utf8'));
      cj.projects = cj.projects || {};
      if (trusted) cj.projects[dir] = { ...(cj.projects[dir] || {}), hasTrustDialogAccepted: true };
      else delete cj.projects[dir];
      fs.writeFileSync(claudeJsonFile, `${JSON.stringify(cj, null, 2)}\n`);
      const trustFile = path.join(guiDir, 'workspace-trust.json');
      let tObj = {};
      try { tObj = JSON.parse(fs.readFileSync(trustFile, 'utf8')); } catch { /* 忽略 */ }
      const list = Array.isArray(tObj.ccGui) ? tObj.ccGui.filter((x) => x !== dir) : [];
      if (trusted) list.push(dir);
      tObj.ccGui = list;
      fs.writeFileSync(trustFile, `${JSON.stringify(tObj, null, 2)}\n`);
    },

    seedSession(proj, {
      sid = newUuid(),
      title = '测试会话',
      turns = null,
      model = 'claude-sonnet-4-6',
      effort = 'high',
      gitBranch = '',
      omitCwd = false,
      customLines = null,
      ageMs = 60_000,
    } = {}) {
      const t0 = Date.now() - ageMs;
      const baseLine = {
        sessionId: sid,
        version: '2.1.358',
        userType: 'external',
        isSidechain: false,
        gitBranch,
        ...(omitCwd ? {} : { cwd: proj.cwd }),
      };
      const file = path.join(proj.pDir, `${sid}.jsonl`);
      if (customLines) {
        fs.writeFileSync(file, `${customLines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`);
        return { sid, file, uuids: [], lastUuid: null, title, cwd: proj.cwd, hash: proj.hash };
      }
      const pairs = turns || [{ q: `${title}：首问`, a: `${title}_REPLY_1` }];
      const lines = [];
      const uuids = [];
      let parentUuid = null;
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
      if (typeof title === 'string' && title.trim()) {
        lines.push({ type: 'custom-title', customTitle: title, sessionId: sid });
      }
      fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return { sid, file, uuids, lastUuid: parentUuid, title, cwd: proj.cwd, hash: proj.hash };
    },

    readGitCalls() {
      if (!fs.existsSync(gitCallsLog)) return [];
      return fs.readFileSync(gitCallsLog, 'utf8').split('\n').filter(Boolean);
    },

    clearGitCalls() {
      if (fs.existsSync(gitCallsLog)) fs.writeFileSync(gitCallsLog, '');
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

    async historyTokens(hash, sid) {
      const r = await inst.api('GET', `/api/sessions/${encodeURIComponent(sid)}/messages?projectHash=${encodeURIComponent(hash)}`);
      assert.equal(r.status, 200, `读历史失败: HTTP ${r.status} ${r.text}`);
      const out = [];
      for (const m of (Array.isArray(r.json?.messages) ? r.json.messages : [])) {
        if (m?.type === 'user') out.push(`user:${m.text}`);
        else if (m?.type === 'turn') {
          for (const b of m.blocks || []) {
            if (b?.type === 'text') out.push(`assistant:${b.content}`);
          }
        }
      }
      return out;
    },

    async startTunnelAndLogin(accessProfile, slug, password = 'R373!TunnelGate#2026', cfIp = '203.0.113.73') {
      await inst.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
      await inst.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
      fs.writeFileSync(cfStatePath, JSON.stringify({ mode: 'quick-ok', slug }, null, 2));
      const st = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile });
      assert.equal(st.status, 200, `启动 ${accessProfile} 隧道应返 200: ${st.text}`);
      const hostname = st.json?.status?.hostname;
      assert.ok(hostname, `隧道启动须返回 hostname: ${st.text}`);
      const lg = await httpRaw(port, {
        method: 'POST',
        path: '/api/login',
        headers: tunnelHeaders(hostname, { cfIp }),
        body: { password },
      });
      assert.equal(lg.status, 200, `隧道登录应返 200: ${lg.text}`);
      const cookie = parseAuthCookie(lg.headers);
      assert.ok(cookie, '隧道登录须返回会话 Cookie');
      return {
        hostname,
        cookie,
        cfIp,
        headers: (extra = {}) => tunnelHeaders(hostname, { cfIp, cookie, extra }),
      };
    },

    async enableStaticTunnelAndLogin(staticHost = 'static-r373.example.com', password = 'R373!StaticPass#2026', cfIp = '203.0.113.173') {
      await inst.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
      let netCfg = {};
      try { netCfg = JSON.parse(fs.readFileSync(networkConfigPath, 'utf8')); } catch { netCfg = {}; }
      netCfg.tunnelHostname = staticHost;
      fs.writeFileSync(networkConfigPath, `${JSON.stringify(netCfg, null, 2)}\n`, { mode: 0o600 });
      const lg = await httpRaw(port, {
        method: 'POST',
        path: '/api/login',
        headers: tunnelHeaders(staticHost, { cfIp }),
        body: { password },
      });
      assert.equal(lg.status, 200, `静态隧道登录应返 200: ${lg.text}`);
      const cookie = parseAuthCookie(lg.headers);
      assert.ok(cookie, '静态隧道登录须返回会话 Cookie');
      return {
        hostname: staticHost,
        cookie,
        cfIp,
        headers: (extra = {}) => tunnelHeaders(staticHost, { cfIp, cookie, extra }),
      };
    },

    async stop({ cleanupDir = ownsDir } = {}) {
      await stopChildOnly();
      if (cleanupDir) rmDirSafe(runDir);
    },
  };

  return inst;
}
