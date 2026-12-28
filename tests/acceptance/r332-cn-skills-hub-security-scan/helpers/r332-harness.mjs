// r332 纯黑盒验收公共脚手架（零内部模块导入，不 mock 内部业务层）
// 1. 独占端口段 6771–6799，硬拒受保护端口 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
// 2. 全部临时目录、HOME、USERPROFILE、日志、证书与 PID 文件置于 /private/var/tmp/cgui-r332-*
// 3. macOS sandbox-exec 将受保护端口 deny 规则严格置于允许测试端口之前
// 4. 受控本地 HTTPS 桩提供离线 GitHub / Gitee API、Raw 文件与 302 跳转内网仿真
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTestCA } from './tls-ca.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const PRELOAD_PATH = path.join(__dirname, 'offline-net-preload.mjs');

export const TMP_BASE = fs.existsSync('/private/var/tmp')
  ? '/private/var/tmp'
  : fs.realpathSync(os.tmpdir());
export const PORT_MIN = 6771;
export const PORT_MAX = 6799;
export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);

export const EXPECTED_OVERSEAS_SOURCES = [
  'Anthropic 官方',
  'Superpowers',
  '开源社区 (Composio)',
  'Vercel (skills.sh)',
  'Hermes (Nous)',
  'Garden Skills',
];

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

export function getLanIPv4() {
  const ifs = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifs)) {
    if (!/^(en|eth|wlan)\d/i.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
}

export function makeRunDir(tag = 'run') {
  const parent = process.env.R332_RUN_ROOT && fs.existsSync(process.env.R332_RUN_ROOT)
    ? process.env.R332_RUN_ROOT
    : TMP_BASE;
  const dir = fs.mkdtempSync(path.join(parent, `cgui-r332-${tag}-`));
  const real = fs.realpathSync(dir);
  fs.mkdirSync(path.join(real, 'home', '.claude', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(real, 'home', '.agents', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(real, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(real, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(real, 'bins'), { recursive: true });
  return real;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* ignore */ }
}

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁触碰受保护端口 ${n}`);
  assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 必须位于 ${PORT_MIN}-${PORT_MAX}，实际 ${n}`);
  return n;
}

export async function findFreePort() {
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
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`端口段 ${PORT_MIN}-${PORT_MAX} 无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R332_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* ignore */ }
  }
}

function removePid(pid) {
  activeChildPids.delete(pid);
}

export function assertNoStore(res, label = 'response') {
  const cc = String(res.headers?.['cache-control'] || '').toLowerCase();
  assert.ok(cc.includes('no-store'), `${label}: 响应头必须包含 Cache-Control: no-store，实际 "${cc}"`);
}

export function writeSkillDir(baseDir, id, files) {
  const dir = path.join(baseDir, id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (Buffer.isBuffer(content)) fs.writeFileSync(target, content);
    else fs.writeFileSync(target, String(content), 'utf8');
  }
  return dir;
}

/** 构造可供 UI 测试使用的假 claude CLI（压掉开箱向导干扰） */
export function installFakeSystemClaude(binDir, version = '2.1.358') {
  fs.mkdirSync(binDir, { recursive: true });
  const p = path.join(binDir, 'claude');
  const script = `#!/bin/sh\nif [ "$1" = "--version" ] || [ "$1" = "-v" ]; then\n  echo "${version} (Claude Code)"\n  exit 0\nfi\nexit 0\n`;
  fs.writeFileSync(p, script, 'utf8');
  fs.chmodSync(p, 0o755);
  return p;
}

function sha1Hex(str) {
  return crypto.createHash('sha1').update(str).digest('hex');
}

/**
 * 纯离线可控 HTTPS 远端源桩：
 * 支持 GitHub REST/Raw API、Gitee v5/Raw API 与 302 跳转内网仿真。
 */
export async function createRemoteStub(runDir) {
  const tlsDir = path.join(runDir, 'tls');
  const ca = createTestCA(tlsDir);
  const httpsPort = await findFreePort();
  const rulesFile = path.join(runDir, 'preload-rules.json');
  const netLogFile = path.join(runDir, 'preload-net.jsonl');

  const state = {
    repos: new Map(), // key: `${host}:${owner}/${repo}` -> { branch, sha, files: { [rel]: Buffer|string } }
    requests: [],
    rules: { dnsHosts: {}, nxHosts: [], offlineAllUnknown: true, blockStubHttps: false },
  };

  function syncRulesFile() {
    fs.writeFileSync(rulesFile, JSON.stringify(state.rules));
  }
  syncRulesFile();

  function setRepo(host, repo, files, { branch = 'main', sha = null } = {}) {
    const key = `${String(host).toLowerCase()}:${String(repo).toLowerCase()}`;
    const normFiles = {};
    for (const [rel, val] of Object.entries(files)) {
      normFiles[rel.replace(/^\/+/, '')] = Buffer.isBuffer(val) ? val : Buffer.from(String(val), 'utf8');
    }
    const computedSha = sha || sha1Hex(JSON.stringify(Object.keys(normFiles).sort().map((k) => [k, normFiles[k].toString('base64')])));
    state.repos.set(key, { branch, sha: computedSha, files: normFiles });
  }

  function findRepo(host, repo) {
    return state.repos.get(`${String(host).toLowerCase()}:${String(repo).toLowerCase()}`) || null;
  }

  function buildTreeEntries(files) {
    const entries = [];
    const seenDirs = new Set();
    for (const rel of Object.keys(files).sort()) {
      const parts = rel.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        const d = parts.slice(0, i).join('/');
        if (!seenDirs.has(d)) {
          seenDirs.add(d);
          entries.push({ path: d, mode: '040000', type: 'tree', sha: sha1Hex(`tree:${d}`) });
        }
      }
      const buf = files[rel];
      entries.push({ path: rel, mode: '100644', type: 'blob', size: buf.length, sha: sha1Hex(buf) });
    }
    return entries;
  }

  const httpsServer = https.createServer({
    key: ca.defaultKey,
    cert: ca.defaultCert,
    SNICallback: ca.sniCallback,
  }, (req, res) => {
    const rawHost = String(req.headers.host || 'localhost');
    const host = rawHost.toLowerCase().replace(/:\d+$/, '');
    const u = new URL(req.url || '/', `https://${host}`);
    const pathname = decodeURIComponent(u.pathname);
    state.requests.push({ at: Date.now(), host, method: req.method, path: pathname + u.search });

    // 302 跳转受保护内网端口仿真（验证 SSRF 重定向拦截）
    if (host === 'redirect-to-internal.r332.example') {
      res.writeHead(302, { Location: 'http://127.0.0.1:6677/internal-secret', 'Content-Length': '0' });
      res.end();
      return;
    }

    // GitHub API: /repos/:owner/:repo 和 /repos/:owner/:repo/git/trees/:branch
    if (host === 'api.github.com') {
      const mTree = pathname.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees\/([^/]+)$/);
      if (mTree) {
        const rec = findRepo('github', mTree[1]);
        if (!rec) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sha: rec.sha, truncated: false, tree: buildTreeEntries(rec.files) }));
        return;
      }
      const mRepo = pathname.match(/^\/repos\/([^/]+\/[^/]+)$/);
      if (mRepo) {
        const rec = findRepo('github', mRepo[1]);
        if (!rec) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ full_name: mRepo[1], default_branch: rec.branch }));
        return;
      }
    }

    // GitHub Raw: /:owner/:repo/:branch/*
    if (host === 'raw.githubusercontent.com') {
      const mRaw = pathname.match(/^\/([^/]+\/[^/]+)\/([^/]+)\/(.+)$/);
      if (mRaw) {
        const rec = findRepo('github', mRaw[1]);
        const fileBuf = rec?.files?.[mRaw[3]];
        if (fileBuf) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(fileBuf.length) });
          res.end(fileBuf);
          return;
        }
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404: Not Found');
      return;
    }

    // Gitee API & Raw
    if (host === 'gitee.com') {
      const mTree = pathname.match(/^\/api\/v5\/repos\/([^/]+\/[^/]+)\/git\/trees\/([^/]+)$/);
      if (mTree) {
        const rec = findRepo('gitee', mTree[1]);
        if (!rec) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: '404 Not Found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sha: rec.sha, truncated: false, tree: buildTreeEntries(rec.files) }));
        return;
      }
      const mRepo = pathname.match(/^\/api\/v5\/repos\/([^/]+\/[^/]+)$/);
      if (mRepo) {
        const rec = findRepo('gitee', mRepo[1]);
        if (!rec) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: '404 Not Found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ full_name: mRepo[1], default_branch: rec.branch }));
        return;
      }
      const mRaw = pathname.match(/^\/([^/]+\/[^/]+)\/raw\/([^/]+)\/(.+)$/);
      if (mRaw) {
        const rec = findRepo('gitee', mRaw[1]);
        const fileBuf = rec?.files?.[mRaw[3]];
        if (fileBuf) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(fileBuf.length) });
          res.end(fileBuf);
          return;
        }
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `stub 404: ${host}${pathname}` }));
  });

  await new Promise((resolve, reject) => {
    httpsServer.once('error', reject);
    httpsServer.listen(httpsPort, '127.0.0.1', resolve);
  });

  return {
    caCertPath: ca.caCertPath,
    httpsPort,
    rulesFile,
    netLogFile,
    state,
    setRepo,
    setRules(patch) {
      state.rules = { ...state.rules, ...patch };
      syncRulesFile();
    },
    clearLogs() {
      state.requests.length = 0;
      try { fs.writeFileSync(netLogFile, ''); } catch { /* ignore */ }
    },
    readNetLogs() {
      try {
        const txt = fs.readFileSync(netLogFile, 'utf8').trim();
        if (!txt) return [];
        return txt.split('\n').map((l) => {
          try { return JSON.parse(l); } catch { return null; }
        }).filter(Boolean);
      } catch {
        return [];
      }
    },
    async close() {
      httpsServer.closeAllConnections?.();
      await new Promise((r) => httpsServer.close(r));
      releasePort(httpsPort);
    },
  };
}

function maybeCreateSandboxProfile(runDir, allowPorts) {
  if (process.platform !== 'darwin') return null;
  try {
    execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const lines = ['(version 1)', '(allow default)', '(deny network-outbound (remote ip "*:*"))'];
  // 硬红线：受保护端口 deny 规则必须置于 localhost:<p> allow 规则之前，避免 Seatbelt 误杀测试端口
  for (const p of PROTECTED_PORTS) {
    lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
  }
  for (const p of allowPorts) {
    if (!PROTECTED_PORTS.has(Number(p))) {
      lines.push(`(allow network-outbound (remote ip "localhost:${p}"))`);
    }
  }
  const profile = path.join(runDir, `sandbox-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.sb`);
  fs.writeFileSync(profile, `${lines.join('\n')}\n`);
  return profile;
}

/** 原始 HTTP 请求（允许伪造 Host / Origin / Sec-Fetch-Site、发送二进制 Buffer 或畸形 JSON） */
export function rawRequest(baseOrOpts, method, urlPath, { body, headers = {}, host: targetHost, timeoutMs = 20_000 } = {}) {
  const u = typeof baseOrOpts === 'string' ? new URL(baseOrOpts) : null;
  const connectHost = targetHost || u?.hostname || '127.0.0.1';
  const port = Number(u?.port || baseOrOpts.port);
  return new Promise((resolve, reject) => {
    const hasBody = body !== undefined;
    const rawBody = !hasBody
      ? undefined
      : (Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { Connection: 'close', ...headers };
    if (hasBody && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      reqHeaders['Content-Type'] = Buffer.isBuffer(rawBody) ? 'application/octet-stream' : 'application/json';
    }
    if (rawBody !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = Buffer.byteLength(rawBody);
    }
    const req = http.request({
      host: connectHost,
      port,
      path: urlPath,
      method,
      headers: reqHeaders,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json, buffer: buf });
      });
    });
    req.once('timeout', () => { req.destroy(new Error(`rawRequest timeout ${method} ${urlPath}`)); });
    req.once('error', reject);
    if (rawBody !== undefined) req.write(rawBody);
    req.end();
  });
}

/** 启动完全隔离的真实 server/index.js 子进程（端口 6771–6799） */
export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  stub = null,
  host = '127.0.0.1',
  extraEnv = {},
  fakePathDirs = [],
  includeSystemPath = true,
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const port = assertSafePort(await findFreePort(), 'server port');
  const oaProxyPort = assertSafePort(await findFreePort(), 'openai proxy port');
  const anProxyPort = assertSafePort(await findFreePort(), 'anthropic proxy port');
  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');

  const pathParts = [...fakePathDirs];
  if (includeSystemPath) pathParts.push('/usr/bin', '/bin', '/usr/sbin', '/sbin');
  else pathParts.push('/usr/bin', '/bin');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|host|port|tunnel_hostname|node_tls_reject_unauthorized|node_extra_ca_certs)/i.test(k)) {
      delete env[k];
    }
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PATH: pathParts.join(path.delimiter),
    PORT: String(port),
    HOST: host,
    OPENAI_PROXY_PORT: String(oaProxyPort),
    ANTHROPIC_PROXY_PORT: String(anProxyPort),
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    ...extraEnv,
  });

  const nodeArgs = [];
  const allowPorts = [port, oaProxyPort, anProxyPort];
  if (stub) {
    env.NODE_EXTRA_CA_CERTS = stub.caCertPath;
    env.R332_HTTPS_STUB_PORT = String(stub.httpsPort);
    env.R332_RULES_FILE = stub.rulesFile;
    env.R332_NET_LOG_FILE = stub.netLogFile;
    allowPorts.push(stub.httpsPort);
    nodeArgs.push('--import', pathToFileURL(PRELOAD_PATH).href);
  }
  nodeArgs.push(SERVER_ENTRY);

  const sbProfile = maybeCreateSandboxProfile(runDir, allowPorts);
  const cmd = sbProfile ? '/usr/bin/sandbox-exec' : process.execPath;
  const args = sbProfile ? ['-f', sbProfile, process.execPath, ...nodeArgs] : nodeArgs;

  const child = spawn(cmd, args, {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
  });
  recordPid(`server-${port}`, child.pid);

  const baseURL = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const r = await rawRequest(baseURL, 'GET', '/api/health', { timeoutMs: 1000 });
      if (r.status === 200) { ready = true; break; }
    } catch { /* retry */ }
    await sleep(120);
  }
  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-1500); } catch { /* ignore */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    removePid(child.pid);
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    releasePort(port);
    releasePort(oaProxyPort);
    releasePort(anProxyPort);
    if (ownsDir) rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (:${port}): ${tail}`);
  }

  const isChildExited = () => child.exitCode !== null || child.signalCode !== null;
  let resourcesReleased = false;
  function releaseResources(cleanupDir) {
    if (!resourcesReleased) {
      resourcesReleased = true;
      removePid(child.pid);
      try { fs.closeSync(logFd); } catch { /* ignore */ }
      releasePort(port);
      releasePort(oaProxyPort);
      releasePort(anProxyPort);
    }
    if (cleanupDir) rmDirSafe(runDir);
  }

  return {
    runDir,
    home,
    tmpDir,
    port,
    oaProxyPort,
    anProxyPort,
    baseURL,
    logPath,
    pid: child.pid,
    skillsDir: path.join(home, '.claude', 'skills'),
    skillsArchiveDir: path.join(home, '.claude', 'skills-archive'),
    agentsSkillsDir: path.join(home, '.agents', 'skills'),
    api(method, urlPath, body, opts = {}) {
      return rawRequest(baseURL, method, urlPath, { body, ...opts });
    },
    uploadZip(zipBuf, { name = 'skill-pack.zip', contentType = 'application/zip', headers = {} } = {}) {
      return rawRequest(baseURL, 'POST', '/api/skills/stage/archive', {
        body: zipBuf,
        headers: {
          'Content-Type': contentType,
          ...(name !== null ? { 'X-Upload-Name': encodeURIComponent(name) } : {}),
          ...headers,
        },
      });
    },
    readLogs() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
    },
    async stop({ cleanupDir = ownsDir } = {}) {
      if (!isChildExited()) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        const end = Date.now() + 3000;
        while (!isChildExited() && Date.now() < end) await sleep(60);
        if (!isChildExited()) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
      releaseResources(cleanupDir);
    },
  };
}

export async function withIsolatedEnv(tag, opts, fn) {
  const runDir = makeRunDir(tag);
  let stub = null;
  let srv = null;
  try {
    if (opts?.withStub !== false) {
      stub = await createRemoteStub(runDir);
    }
    srv = await startIsolatedServer({ tag, existingRunDir: runDir, stub, ...opts });
    await fn({ runDir, stub, srv });
  } finally {
    if (srv) await srv.stop({ cleanupDir: false });
    if (stub) await stub.close();
    rmDirSafe(runDir);
  }
}
