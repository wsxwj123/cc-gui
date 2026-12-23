// r300-automations 后端纯黑盒验收套件（T01–T23，严格对应 A01–A23）
// 严禁导入任何 server/ 或 client/ 内部模块，所有断言仅通过外部 HTTP / WS / 文件系统 / 真实 Git 与假 CLI 边界完成。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(__dirname, '../../..');
const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
const CLOCK_SHIM = path.join(__dirname, 'helpers', 'clock-shim.cjs');

const RUN_DIR = process.env.R300_RUN_DIR || fs.mkdtempSync('/private/var/tmp/cgui-r300-api-run-');
const WS_ROOT = process.env.R300_WS_ROOT || fs.mkdtempSync('/private/var/tmp/cgui-r300-api-ws-');
const FAKEBIN = process.env.R300_FAKEBIN || '';
const SBPROFILE = process.env.R300_SBPROFILE || '';
const USE_SANDBOX = process.env.R300_USE_SANDBOX === '1';
const CUPRE_URL = process.env.R300_CUPRE_URL || '';
const NOOUT_URL = process.env.R300_NOOUT_URL || '';
const PIDFILE = process.env.R300_PIDFILE || path.join(RUN_DIR, 'api-pids');

const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const usedPorts = new Set();
const activeChildren = new Set();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TASK_ALLOWED_KEYS = new Set([
  'id', 'name', 'prompt', 'cwd', 'scheduleType', 'cronExpr', 'runAt', 'timezone',
  'scheduleText', 'missedPolicy', 'graceWindowMinutes', 'model', 'permissionMode',
  'timeoutMinutes', 'sessionMode', 'executionEnv', 'worktreeBaseRef', 'enabled',
  'nextRunAt', 'lastRunAt', 'lastRunId', 'lastRunStatus', 'lastSessionId',
  'lastMissedSkippedAt', 'lastOverlapSkippedAt', 'createdAt', 'updatedAt',
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function recordPid(label, pid) {
  try {
    fs.appendFileSync(PIDFILE, `${label} ${pid}\n`);
  } catch { /* 忽略 */ }
}

function canListen(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function pickFreePort() {
  for (let p = 6700; p <= 6999; p += 1) {
    if (PROTECTED_PORTS.has(p) || usedPorts.has(p)) continue;
    if (await canListen(p)) {
      usedPorts.add(p);
      return p;
    }
  }
  throw new Error('6700–6999 范围内无空闲端口');
}

function cleanBaseEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('CU_ALLOW_') || k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_CODE_') || /_proxy$/i.test(k)) {
      delete env[k];
    }
  }
  delete env.CGUI_TAURI;
  delete env.HOST;
  delete env.PORT;
  delete env.TUNNEL_HOSTNAME;
  return { ...env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', ...extra };
}

function realDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return fs.realpathSync(p);
}

function trustWorkspaceFiles(home, dirPath, { claudeJson = true, cguiTrust = false } = {}) {
  const real = fs.realpathSync(dirPath);
  if (claudeJson) {
    const file = path.join(home, '.claude.json');
    let obj = {};
    try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { obj = {}; }
    if (!obj || typeof obj !== 'object') obj = {};
    if (!obj.projects || typeof obj.projects !== 'object') obj.projects = {};
    obj.projects[real] = { ...(obj.projects[real] || {}), hasTrustDialogAccepted: true };
    fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  }
  if (cguiTrust) {
    const dir = path.join(home, '.claude-gui');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'workspace-trust.json');
    let obj = { trusted: [] };
    try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { obj = { trusted: [] }; }
    const list = Array.isArray(obj.trusted) ? obj.trusted : [];
    if (!list.includes(real)) list.push(real);
    fs.writeFileSync(file, JSON.stringify({ ...obj, trusted: list }, null, 2));
  }
}

function untrustWorkspaceFiles(home, dirPath) {
  const real = fs.realpathSync(dirPath);
  const cFile = path.join(home, '.claude.json');
  try {
    const obj = JSON.parse(fs.readFileSync(cFile, 'utf8'));
    if (obj?.projects?.[real]) {
      delete obj.projects[real];
      fs.writeFileSync(cFile, JSON.stringify(obj, null, 2));
    }
  } catch { /* 忽略 */ }
  const gFile = path.join(home, '.claude-gui', 'workspace-trust.json');
  try {
    const obj = JSON.parse(fs.readFileSync(gFile, 'utf8'));
    if (Array.isArray(obj?.trusted)) {
      obj.trusted = obj.trusted.filter((p) => p !== real);
      fs.writeFileSync(gFile, JSON.stringify(obj, null, 2));
    }
  } catch { /* 忽略 */ }
}

function createGitRepo(name, { withCommit = true, extraBranch = null, parentDir = WS_ROOT } = {}) {
  const dir = realDir(path.join(parentDir, `${name}-${crypto.randomBytes(3).toString('hex')}`));
  const gitEnv = {
    PATH: process.env.PATH || '',
    HOME: '/nonexistent',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'R300 Test',
    GIT_AUTHOR_EMAIL: 'r300@example.com',
    GIT_COMMITTER_NAME: 'R300 Test',
    GIT_COMMITTER_EMAIL: 'r300@example.com',
  };
  const runGit = (args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { env: gitEnv, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败: ${r.stderr}`);
    return r.stdout.trim();
  };
  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.name', 'R300 Test']);
  runGit(['config', 'user.email', 'r300@example.com']);
  if (withCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
    runGit(['add', 'README.md']);
    runGit(['commit', '-m', 'initial commit']);
    if (extraBranch) {
      runGit(['checkout', '-b', extraBranch]);
      fs.writeFileSync(path.join(dir, 'branch.txt'), `${extraBranch}\n`);
      runGit(['add', 'branch.txt']);
      runGit(['commit', '-m', `branch ${extraBranch}`]);
      runGit(['checkout', 'main']);
    }
  }
  return { dir, runGit };
}

function rawHttp({ port, method = 'GET', pathname = '/', headers = {}, rawBody = undefined, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { Connection: 'close', ...headers };
    const hasHeader = (name) => Object.keys(reqHeaders).some((k) => k.toLowerCase() === name);
    let bodyBuf = null;
    if (rawBody !== undefined) {
      bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
      if (!hasHeader('content-type')) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      if (!hasHeader('content-length') && !hasHeader('transfer-encoding')) {
        reqHeaders['Content-Length'] = String(bodyBuf.length);
      }
    }
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers: reqHeaders, timeout: timeoutMs },
      (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch { /* 非 JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`HTTP ${method} ${pathname} 超时`)));
    req.on('error', reject);
    if (bodyBuf !== null) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

function assertApiHeaders(res, ctx = '') {
  const ct = String(res.headers['content-type'] || '');
  const cc = String(res.headers['cache-control'] || '');
  assert.match(ct, /application\/json/i, `${ctx} Content-Type 应为 application/json，实际 ${ct}`);
  assert.match(cc, /no-store/i, `${ctx} Cache-Control 应包含 no-store，实际 ${cc}`);
}

class IsolatedServer {
  constructor(tag, opts = {}) {
    this.tag = tag;
    this.opts = opts;
    this.root = realDir(path.join(RUN_DIR, `inst-${tag}-${crypto.randomBytes(3).toString('hex')}`));
    this.home = realDir(path.join(this.root, 'home'));
    this.ctlDir = realDir(path.join(this.home, 'fake-claude'));
    this.clockFile = path.join(this.root, 'clock-value');
    this.port = null;
    this.child = null;
    this.logPath = path.join(this.root, 'server.log');

    if (opts.password) {
      fs.mkdirSync(path.join(this.home, '.claude-gui'), { recursive: true });
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync(String(opts.password), salt, 64).toString('hex');
      this.passwordConfig = { salt, hash, tunnelHostname: opts.tunnelHostname || 'tunnel.example.com' };
    }
  }

  get automationsFile() {
    return path.join(this.home, '.claude-gui', 'automations.json');
  }

  get runsFile() {
    return path.join(this.home, '.claude-gui', 'automation-runs.json');
  }

  setClockFixed(isoOrMs) {
    const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
    fs.writeFileSync(this.clockFile, `=${ms}`);
  }

  setClockOffset(offsetMs) {
    fs.writeFileSync(this.clockFile, String(offsetMs));
  }

  clearClock() {
    try { fs.unlinkSync(this.clockFile); } catch { /* 忽略 */ }
  }

  releaseGate(gateName) {
    fs.writeFileSync(path.join(this.ctlDir, `release-${gateName}`), String(Date.now()));
  }

  async waitGateEntered(gateName, timeoutMs = 20_000) {
    const file = path.join(this.ctlDir, `entered-${gateName}`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(file)) {
        try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
      }
      await sleep(60);
    }
    throw new Error(`等待假 CLI 进入 gate=${gateName} 超时 (${timeoutMs}ms)`);
  }

  readCalls() {
    const f = path.join(this.ctlDir, 'calls.jsonl');
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  }

  readHeadlessResponses() {
    const f = path.join(this.ctlDir, 'headless-responses.jsonl');
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  }

  async start() {
    if (!this.port) this.port = await pickFreePort();
    if (this.passwordConfig) {
      fs.mkdirSync(path.join(this.home, '.claude-gui'), { recursive: true });
      fs.writeFileSync(
        path.join(this.home, '.claude-gui', 'network.json'),
        JSON.stringify({
          host: '127.0.0.1',
          port: this.port,
          passwordHash: { salt: this.passwordConfig.salt, hash: this.passwordConfig.hash },
          tunnelHostname: this.passwordConfig.tunnelHostname,
        }),
      );
    }

    const nodeOpts = [];
    if (NOOUT_URL) nodeOpts.push(`--import=${NOOUT_URL}`);
    if (CUPRE_URL) nodeOpts.push(`--import=${CUPRE_URL}`);

    const env = cleanBaseEnv({
      HOME: this.home,
      USERPROFILE: this.home,
      CU_TEST_HOME: this.home,
      PORT: String(this.port),
      HOST: '127.0.0.1',
      PATH: FAKEBIN ? `${FAKEBIN}:${process.env.PATH}` : process.env.PATH,
      CGUI_FAKE_CLAUDE_DIR: this.ctlDir,
      CGUI_DISABLE_FILE_WATCHER: '1',
      NODE_OPTIONS: nodeOpts.join(' '),
      ...(this.opts.useClock ? { R300_CLOCK_FILE: this.clockFile } : {}),
      ...(this.opts.fakeCliVersion ? { R300_FAKE_CLI_VERSION: this.opts.fakeCliVersion } : {}),
    });

    const nodeArgs = [
      ...(this.opts.useClock ? ['--require', CLOCK_SHIM] : []),
      SERVER_ENTRY,
    ];
    const logFd = fs.openSync(this.logPath, 'a');
    const child = USE_SANDBOX && SBPROFILE
      ? spawn('sandbox-exec', ['-f', SBPROFILE, process.execPath, ...nodeArgs], { cwd: WORKTREE, env, stdio: ['ignore', logFd, logFd] })
      : spawn(process.execPath, nodeArgs, { cwd: WORKTREE, env, stdio: ['ignore', logFd, logFd] });
    fs.closeSync(logFd);

    this.child = child;
    activeChildren.add(child);
    recordPid(`api-${this.tag}`, child.pid);
    child.on('exit', () => activeChildren.delete(child));

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        const tail = fs.readFileSync(this.logPath, 'utf8').slice(-2000);
        throw new Error(`隔离后端(${this.tag})启动后提前退出 code=${child.exitCode}:\n${tail}`);
      }
      try {
        const r = await rawHttp({ port: this.port, pathname: '/api/health', timeoutMs: 2000 });
        if (r.status === 200) return;
      } catch { /* 等待启动 */ }
      await sleep(150);
    }
    const tail = fs.readFileSync(this.logPath, 'utf8').slice(-2000);
    throw new Error(`隔离后端(${this.tag}) 30s 内未就绪:\n${tail}`);
  }

  async stop() {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return { elapsedMs: 0 };
    const t0 = Date.now();
    try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
    const exitedGracefully = await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
      const t = setTimeout(() => resolve(false), 6000);
      child.once('exit', () => { clearTimeout(t); resolve(true); });
    });
    if (!exitedGracefully) {
      try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 2000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
    const elapsedMs = Date.now() - t0;
    // 等待端口完全释放
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (await canListen(this.port)) break;
      await sleep(100);
    }
    return { elapsedMs, exitedGracefully };
  }

  async restart() {
    const stopRes = await this.stop();
    await this.start();
    return stopRes;
  }

  async req(method, pathname, body = undefined, extraHeaders = {}) {
    const rawBody = body === undefined
      ? undefined
      : (typeof body === 'string' ? body : JSON.stringify(body));
    return rawHttp({ port: this.port, method, pathname, headers: extraHeaders, rawBody });
  }

  async connectWs(extraHeaders = {}) {
    const events = [];
    const ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws`, { headers: extraHeaders });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS 连接超时')), 8000);
      ws.once('open', () => { clearTimeout(t); resolve(); });
      ws.once('error', (e) => { clearTimeout(t); reject(e); });
    });
    ws.on('message', (buf) => {
      const raw = String(buf);
      try { events.push({ raw, msg: JSON.parse(raw), at: Date.now() }); } catch { /* 忽略 */ }
    });
    return {
      events,
      waitFor(pred, timeoutMs = 15_000) {
        return waitFor(() => events.find((e) => pred(e.msg, e.raw)), timeoutMs, 50);
      },
      close() { try { ws.close(); } catch { /* 忽略 */ } },
    };
  }
}

async function waitFor(fn, timeoutMs = 20_000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(stepMs);
  }
  return null;
}

async function waitRunTerminal(srv, runId, timeoutMs = 30_000) {
  const run = await waitFor(async () => {
    const r = await srv.req('GET', `/api/automations/runs/${encodeURIComponent(runId)}`);
    if (r.status === 200 && r.json?.run && r.json.run.status !== 'running') return r.json.run;
    return null;
  }, timeoutMs, 120);
  assert.ok(run, `运行 ${runId} 未在 ${timeoutMs}ms 内进入终态`);
  return run;
}

function makeTaskPayload(cwd, overrides = {}) {
  return {
    name: 'R300 默认任务',
    prompt: '[[r300:ok:base]] 请汇报状态',
    cwd,
    scheduleType: 'cron',
    cronExpr: '0 9 * * 1-5',
    timezone: 'Asia/Shanghai',
    ...overrides,
  };
}

async function createTask(srv, cwd, overrides = {}) {
  const r = await srv.req('POST', '/api/automations', makeTaskPayload(cwd, overrides));
  assert.equal(r.status, 201, `POST /api/automations(${overrides.name || 'task'}) 应 201，实际 ${r.status} ${r.text.slice(0, 160)}`);
  assert.ok(r.json?.task?.id, '创建响应应包含 task.id');
  return r.json.task;
}

function readRunsDoc(filePath) {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (Array.isArray(parsed)) return { wrapper: 'array', doc: parsed, list: parsed };
  if (parsed && Array.isArray(parsed.runs)) return { wrapper: 'object', doc: parsed, list: parsed.runs };
  throw new Error(`无法识别 automation-runs.json 顶层结构: ${Object.keys(parsed || {}).join(',')}`);
}

function writeRunsDoc(filePath, info, newList) {
  const out = info.wrapper === 'array' ? newList : { ...info.doc, runs: newList };
  fs.writeFileSync(filePath, JSON.stringify(out, null, 2), { mode: 0o600 });
}

function patchTaskNextRunOnDisk(automationsFile, taskId, nextRunAtIso) {
  const parsed = JSON.parse(fs.readFileSync(automationsFile, 'utf8'));
  const list = Array.isArray(parsed) ? parsed : parsed?.tasks;
  assert.ok(Array.isArray(list), 'automations.json 应包含任务数组');
  const item = list.find((t) => t && t.id === taskId);
  assert.ok(item, `磁盘 automations.json 中未找到任务 ${taskId}`);
  item.nextRunAt = nextRunAtIso;
  fs.writeFileSync(automationsFile, JSON.stringify(parsed, null, 2), { mode: 0o600 });
}

const results = [];
async function runCase(id, title, fn) {
  const t0 = Date.now();
  try {
    await fn();
    const ms = Date.now() - t0;
    results.push({ id, title, pass: true, ms });
    console.log(`PASS  ${id} ${title} (${ms}ms)`);
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = err?.message || String(err);
    results.push({ id, title, pass: false, ms, error: msg });
    console.log(`FAIL  ${id} ${title} (${ms}ms)\n      ${msg}`);
  }
}

process.on('exit', () => {
  for (const child of activeChildren) {
    try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
  }
});

async function main() {
  // ── T01 (A01): 零任务冷启动零写盘且停用后零定时 ──
  await runCase('T01', '[A01] 零任务冷启动零写盘且停用/删除最后启用任务后无周期写盘', async () => {
    const srv = new IsolatedServer('t01');
    const ws = realDir(path.join(WS_ROOT, 't01-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      await sleep(1200);
      assert.equal(fs.existsSync(srv.automationsFile), false, '冷启动零任务不应生成 automations.json');
      assert.equal(fs.existsSync(srv.runsFile), false, '冷启动零任务不应生成 automation-runs.json');

      const g0 = await srv.req('GET', '/api/automations');
      assert.equal(g0.status, 200, `GET /api/automations 应 200，实际 ${g0.status}`);
      assertApiHeaders(g0, 'T01 GET /api/automations');
      assert.equal(g0.json?.ok, true);
      assert.deepEqual(g0.json?.tasks, []);
      assert.equal(g0.json?.settings?.maxConcurrentRuns, 2);
      assert.deepEqual(g0.json?.summary, {
        unreadCount: 0, runningCount: 0, enabledCount: 0, totalTasks: 0, maxConcurrentRuns: 2, retainedWorktreeCount: 0,
      });
      assert.equal(fs.existsSync(srv.automationsFile), false, '仅查询后仍不应主动落盘 automations.json');
      assert.equal(fs.existsSync(srv.runsFile), false, '仅查询后仍不应主动落盘 automation-runs.json');

      // 创建并启用 1 条任务，再暂停，验证停用后无任何周期写盘
      const created = await srv.req('POST', '/api/automations', makeTaskPayload(ws, { enabled: true }));
      assert.equal(created.status, 201, `创建启用任务应 201，实际 ${created.status} ${created.text.slice(0, 200)}`);
      const taskId = created.json.task.id;
      const paused = await srv.req('PATCH', `/api/automations/${taskId}`, { enabled: false });
      assert.equal(paused.status, 200);
      assert.equal(paused.json.task.enabled, false);
      assert.equal(paused.json.task.nextRunAt, null);
      assert.equal(paused.json.summary.enabledCount, 0);

      const snapBytes = fs.readFileSync(srv.automationsFile);
      const snapMtime = fs.statSync(srv.automationsFile).mtimeMs;
      const runsExistedBefore = fs.existsSync(srv.runsFile);
      await sleep(2200);
      assert.equal(Buffer.compare(fs.readFileSync(srv.automationsFile), snapBytes), 0, '停用最后任务后不应继续写盘');
      assert.equal(fs.statSync(srv.automationsFile).mtimeMs, snapMtime, '停用最后任务后文件 mtime 不应变化');
      assert.equal(fs.existsSync(srv.runsFile), runsExistedBefore, '停用最后任务后不应新写 runs 文件');
    } finally {
      await srv.stop();
    }
  });

  // ── T02 (A02): 未鉴权与非法来源拦截 ──
  await runCase('T02', '[A02] 未鉴权 401、非法 Host / 跨源 Origin 403、no-store 与不改盘', async () => {
    const pw = 'r300-secret-pw-9981';
    const tunnelHost = 'tunnel.r300.example.com';
    const srv = new IsolatedServer('t02', { password: pw, tunnelHostname: tunnelHost });
    const ws = realDir(path.join(WS_ROOT, 't02-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const anonTunnelHeaders = { Host: tunnelHost, 'CF-Ray': 'r300-ray-1', 'CF-Connecting-IP': '203.0.113.10' };

      // 未登录经隧道访问多个 /api/automations* 端点 → 均 401 + no-store
      for (const [m, p, b] of [
        ['GET', '/api/automations', undefined],
        ['POST', '/api/automations', makeTaskPayload(ws)],
        ['GET', '/api/automations/runs', undefined],
        ['PUT', '/api/automations/settings', { maxConcurrentRuns: 3 }],
      ]) {
        const r = await srv.req(m, p, b, anonTunnelHeaders);
        assert.equal(r.status, 401, `未鉴权 ${m} ${p} 应 401，实际 ${r.status}`);
        assertApiHeaders(r, `T02 未鉴权 ${m} ${p}`);
      }

      // 非法 Host → 403
      const badHost = await srv.req('GET', '/api/automations', undefined, { Host: 'evil.example.com' });
      assert.equal(badHost.status, 403, `非法 Host 应 403，实际 ${badHost.status}`);
      assertApiHeaders(badHost, 'T02 非法 Host');

      // 跨源 Origin 写请求 → 403
      const badOrigin = await srv.req('POST', '/api/automations', makeTaskPayload(ws), { Origin: 'https://evil.example.com' });
      assert.equal(badOrigin.status, 403, `跨源 Origin POST 应 403，实际 ${badOrigin.status}`);
      assertApiHeaders(badOrigin, 'T02 跨源 Origin');

      assert.equal(fs.existsSync(srv.automationsFile), false, '拦截的请求绝不应落盘');

      // 正确密码登录后携带 cookie 正常 200 + no-store
      const loginRes = await srv.req('POST', '/api/login', { password: pw }, anonTunnelHeaders);
      assert.equal(loginRes.status, 200, `登录应 200，实际 ${loginRes.status}`);
      const setCookies = loginRes.headers['set-cookie'] || [];
      const tokenMatch = (setCookies.find((c) => c.startsWith('cgui_token=')) || '').match(/cgui_token=([^;]+)/);
      assert.ok(tokenMatch, '登录响应应签发 cgui_token cookie');
      const authed = await srv.req('GET', '/api/automations', undefined, {
        ...anonTunnelHeaders,
        Cookie: `cgui_token=${tokenMatch[1]}`,
      });
      assert.equal(authed.status, 200, `携带有效 cookie 访问应 200，实际 ${authed.status}`);
      assertApiHeaders(authed, 'T02 鉴权后访问');
      assert.equal(authed.json?.ok, true);
    } finally {
      await srv.stop();
    }
  });

  // ── T03 (A03): 创建默认暂停、字段持久化、DTO 纯净与 0600 权限 ──
  await runCase('T03', '[A03] 创建默认暂停、默认值与中文摘要、DTO 纯净、0600 权限与重启一致', async () => {
    const srv = new IsolatedServer('t03');
    const ws = realDir(path.join(WS_ROOT, 't03-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const payload = makeTaskPayload(ws, { name: '  每日巡检任务  ', prompt: '[[r300:ok:t03]] 检查构建状态' });
      const res = await srv.req('POST', '/api/automations', payload);
      assert.equal(res.status, 201, `创建任务应 201，实际 ${res.status} ${res.text.slice(0, 200)}`);
      assertApiHeaders(res, 'T03 POST /api/automations');
      assert.equal(res.json?.ok, true);
      const t = res.json.task;
      assert.match(t.id, UUID_RE, 'id 应为 UUID v4');
      assert.equal(t.name, '每日巡检任务', 'name 应去除首尾空白');
      assert.equal(t.enabled, false, '缺省 enabled 应为 false');
      assert.equal(t.nextRunAt, null, '暂停态 nextRunAt 恒为 null');
      assert.equal(t.permissionMode, 'default');
      assert.equal(t.missedPolicy, 'catch_up_once');
      assert.equal(t.graceWindowMinutes, 1440);
      assert.equal(t.timeoutMinutes, 15);
      assert.equal(t.sessionMode, 'new');
      assert.equal(t.executionEnv, 'local');
      assert.equal(t.worktreeBaseRef, null);
      assert.equal(t.model, null);
      assert.equal(typeof t.scheduleText, 'string');
      assert.ok(t.scheduleText.length > 0 && /[\u4e00-\u9fff]/.test(t.scheduleText), `scheduleText 应为中文摘要，实际 ${t.scheduleText}`);

      // DTO 纯净：不含私有内部字段
      for (const k of Object.keys(t)) {
        assert.ok(!k.startsWith('_') && TASK_ALLOWED_KEYS.has(k), `Task DTO 含非契约/私有字段: ${k}`);
      }

      // 磁盘权限严格 0600
      assert.equal(fs.existsSync(srv.automationsFile), true, '创建任务后应生成 automations.json');
      const mode = fs.statSync(srv.automationsFile).mode & 0o777;
      assert.equal(mode, 0o600, `automations.json 权限应为 0600，实际 0${mode.toString(8)}`);

      // 重启后 GET 列表与单条详情完全一致
      await srv.restart();
      const listRes = await srv.req('GET', '/api/automations');
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.tasks.length, 1);
      assert.deepEqual(listRes.json.tasks[0], t, '重启后列表中的 Task 应与创建返回一致');
      const detailRes = await srv.req('GET', `/api/automations/${t.id}`);
      assert.equal(detailRes.status, 200);
      assert.deepEqual(detailRes.json.task, t, '重启后 GET /:id 应完整一致');
    } finally {
      await srv.stop();
    }
  });

  // ── T04 (A04): 输入边界、参数注入、递归原型污染防护与 100 条上限 ──
  await runCase('T04', '[A04] 输入边界、前导 - 参数注入、递归原型污染 400 与 100 条任务上限', async () => {
    const srv = new IsolatedServer('t04');
    const ws = realDir(path.join(WS_ROOT, 't04-ws'));
    const plainFile = path.join(ws, 'not-a-dir.txt');
    fs.writeFileSync(plainFile, 'x');
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const badInputs = [
        ['非对象数组 body', '[]'],
        ['非对象字符串 body', '"hello"'],
        ['空名称', makeTaskPayload(ws, { name: '' })],
        ['纯空格名称', makeTaskPayload(ws, { name: '   ' })],
        ['控制字符名称', makeTaskPayload(ws, { name: 'bad\u0007name' })],
        ['超 120 字名称', makeTaskPayload(ws, { name: 'A'.repeat(121) })],
        ['空 prompt', makeTaskPayload(ws, { prompt: '' })],
        ['超 32768 字符 prompt', makeTaskPayload(ws, { prompt: 'x'.repeat(32769) })],
        ['UTF-8 超 64KiB prompt', makeTaskPayload(ws, { prompt: '测'.repeat(22000) })],
        ['model 前导 -', makeTaskPayload(ws, { model: '--dangerously-skip-permissions' })],
        ['worktreeBaseRef 前导 -', makeTaskPayload(ws, { worktreeBaseRef: '-n' })],
        ['timeoutMinutes=0', makeTaskPayload(ws, { timeoutMinutes: 0 })],
        ['timeoutMinutes=61', makeTaskPayload(ws, { timeoutMinutes: 61 })],
        ['graceWindowMinutes=4', makeTaskPayload(ws, { graceWindowMinutes: 4 })],
        ['graceWindowMinutes=10081', makeTaskPayload(ws, { graceWindowMinutes: 10081 })],
        ['非法 permissionMode', makeTaskPayload(ws, { permissionMode: 'godMode' })],
        ['非法 sessionMode', makeTaskPayload(ws, { sessionMode: 'fork' })],
        ['非法 executionEnv', makeTaskPayload(ws, { executionEnv: 'container' })],
        ['非法 missedPolicy', makeTaskPayload(ws, { missedPolicy: 'run_all' })],
        ['顶层 __proto__ 污染', `{"name":"p","prompt":"x","cwd":${JSON.stringify(ws)},"scheduleType":"cron","cronExpr":"0 9 * * *","__proto__":{"polluted":true}}`],
        ['深层嵌套 constructor/prototype 污染', `{"name":"p","prompt":"x","cwd":${JSON.stringify(ws)},"scheduleType":"cron","cronExpr":"0 9 * * *","extra":{"deep":{"constructor":{"prototype":{"polluted":true}}}}}`],
      ];

      for (const [label, body] of badInputs) {
        const r = await srv.req('POST', '/api/automations', body);
        assert.equal(r.status, 400, `${label} 应 400，实际 ${r.status} ${r.text.slice(0, 160)}`);
        assertApiHeaders(r, `T04 ${label}`);
        assert.equal(r.json?.ok, false);
        assert.equal(r.json?.code, 'AUTO_INVALID_INPUT', `${label} code 应为 AUTO_INVALID_INPUT，实际 ${r.json?.code}`);
        assert.ok(typeof r.json?.error === 'string' && r.json.error.length > 0);
      }

      // 非法 cwd → 400 AUTO_INVALID_CWD 且不泄露本机敏感路径
      for (const badCwd of ['relative/dir', path.join(ws, 'nonexistent-secret-xyz'), plainFile]) {
        const r = await srv.req('POST', '/api/automations', makeTaskPayload(badCwd));
        assert.equal(r.status, 400, `非法 cwd(${badCwd}) 应 400，实际 ${r.status}`);
        assert.equal(r.json?.code, 'AUTO_INVALID_CWD');
        assert.ok(!String(r.json?.error || '').includes('nonexistent-secret-xyz'), '错误文案不应回显主机路径');
      }

      // 并发设置越界
      for (const badN of [0, 6, 2.5, '2']) {
        const r = await srv.req('PUT', '/api/automations/settings', { maxConcurrentRuns: badN });
        assert.equal(r.status, 400, `maxConcurrentRuns=${badN} 应 400`);
        assert.equal(r.json?.code, 'AUTO_INVALID_INPUT');
      }

      // 合法普通对象（含类似字段字符串值）不被误拦，且可创建满 100 条；第 101 条返回 AUTO_TASK_LIMIT_REACHED
      for (let i = 1; i <= 100; i += 1) {
        const r = await srv.req('POST', '/api/automations', makeTaskPayload(ws, {
          name: `Task-${i}`,
          prompt: `[[r300:ok:${i}]] 包含普通词 constructor 与 prototype 的正文`,
        }));
        assert.equal(r.status, 201, `第 ${i} 条合法任务应 201，实际 ${r.status} ${r.text.slice(0, 160)}`);
      }
      const r101 = await srv.req('POST', '/api/automations', makeTaskPayload(ws, { name: 'Task-101' }));
      assert.equal(r101.status, 400, `第 101 条应 400，实际 ${r101.status}`);
      assert.equal(r101.json?.code, 'AUTO_TASK_LIMIT_REACHED');
    } finally {
      await srv.stop();
    }
  });

  // ── T05 (A05): 未信任工作区双口径拦截 ──
  await runCase('T05', '[A05] 未信任工作区双口径拦截：同步 403 不建 Run，后台复检落 failed 且零启动进程', async () => {
    const srv = new IsolatedServer('t05');
    const untrustedWs = realDir(path.join(WS_ROOT, 't05-untrusted'));
    const revocableWs = realDir(path.join(WS_ROOT, 't05-revocable'));
    trustWorkspaceFiles(srv.home, revocableWs);
    await srv.start();
    try {
      // ① 未信任工作区直接创建 → 403 WORKSPACE_NOT_TRUSTED 且不落盘
      const cBad = await srv.req('POST', '/api/automations', makeTaskPayload(untrustedWs));
      assert.equal(cBad.status, 403, `未信任工作区创建应 403，实际 ${cBad.status} ${cBad.text.slice(0, 200)}`);
      assert.equal(cBad.json?.code, 'WORKSPACE_NOT_TRUSTED');
      assert.ok(cBad.json?.trust, '403 响应应沿用全局 trust 字段');
      assert.equal(fs.existsSync(srv.automationsFile), false, '被拦截不应落盘');

      // ② 已信任工作区创建并跑出 1 条 failed 记录，然后撤销信任
      const created = await srv.req('POST', '/api/automations', makeTaskPayload(revocableWs, {
        prompt: '[[r300:fail]] 先制造一条可重试记录',
        cronExpr: '0 * * * *',
        enabled: true,
      }));
      assert.equal(created.status, 201);
      const taskId = created.json.task.id;
      const runStart = await srv.req('POST', `/api/automations/${taskId}/run`);
      assert.equal(runStart.status, 202);
      const failedRun = await waitRunTerminal(srv, runStart.json.run.id);
      assert.equal(failedRun.status, 'failed');

      // 撤销信任
      untrustWorkspaceFiles(srv.home, revocableWs);
      const beforeRuns = (await srv.req('GET', `/api/automations/runs?taskId=${taskId}`)).json.runs.length;

      // 同步 /run、/retry、PATCH 均 403 WORKSPACE_NOT_TRUSTED 且不新增 Run
      const syncRun = await srv.req('POST', `/api/automations/${taskId}/run`);
      assert.equal(syncRun.status, 403, `撤销信任后同步 /run 应 403，实际 ${syncRun.status}`);
      assert.equal(syncRun.json?.code, 'WORKSPACE_NOT_TRUSTED');

      const syncRetry = await srv.req('POST', `/api/automations/runs/${failedRun.id}/retry`);
      assert.equal(syncRetry.status, 403, `撤销信任后同步 /retry 应 403，实际 ${syncRetry.status}`);
      assert.equal(syncRetry.json?.code, 'WORKSPACE_NOT_TRUSTED');

      const syncPatch = await srv.req('PATCH', `/api/automations/${taskId}`, { name: '改名测试' });
      assert.equal(syncPatch.status, 403, `撤销信任后 PATCH 应 403，实际 ${syncPatch.status}`);
      assert.equal(syncPatch.json?.code, 'WORKSPACE_NOT_TRUSTED');

      const afterSyncRuns = (await srv.req('GET', `/api/automations/runs?taskId=${taskId}`)).json.runs.length;
      assert.equal(afterSyncRuns, beforeRuns, '同步 403 拦截绝不可创建 Run 记录');

      // ③ 后台补跑触发复检未信任：停机回拨 nextRunAt 至 10 分钟前并重启
      const callsBefore = srv.readCalls().filter((c) => c.kind === 'session' && c.cwd === revocableWs).length;
      await srv.stop();
      patchTaskNextRunOnDisk(srv.automationsFile, taskId, new Date(Date.now() - 10 * 60_000).toISOString());
      await srv.start();

      const bgRun = await waitFor(async () => {
        const r = await srv.req('GET', `/api/automations/runs?taskId=${taskId}`);
        return (r.json?.runs || []).find((x) => x.id !== failedRun.id && x.errorCode === 'AUTO_WORKSPACE_NOT_TRUSTED') || null;
      }, 15_000, 150);
      assert.ok(bgRun, '后台补跑复检未信任应生成 failed Run 进入收件箱');
      assert.equal(bgRun.status, 'failed');
      assert.equal(bgRun.phase, 'done');
      assert.equal(bgRun.errorCode, 'AUTO_WORKSPACE_NOT_TRUSTED');
      assert.equal(bgRun.read, false);

      const callsAfter = srv.readCalls().filter((c) => c.kind === 'session' && c.cwd === revocableWs).length;
      assert.equal(callsAfter, callsBefore, '后台复检未信任绝不可启动任何对话 CLI 进程');
    } finally {
      await srv.stop();
    }
  });

  // ── T06 (A06): Cron 语法、不可达日期与无效时区校验 ──
  await runCase('T06', '[A06] Cron 6 段/越界/不可达日期 400、无效时区 400 与合法工作日预览', async () => {
    const srv = new IsolatedServer('t06');
    const ws = realDir(path.join(WS_ROOT, 't06-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      for (const badCron of ['0 0 9 * * *', '60 9 * * *', '0 25 * * *', '0 9 30 2 *', '0 9 31 4 *', '0 9 * * 8']) {
        const p = await srv.req('POST', '/api/automations/preview-schedule', { scheduleType: 'cron', cronExpr: badCron, timezone: 'Asia/Shanghai' });
        assert.equal(p.status, 400, `预览非法 Cron(${badCron}) 应 400，实际 ${p.status}`);
        assert.equal(p.json?.code, 'AUTO_INVALID_CRON', `预览(${badCron}) code 应为 AUTO_INVALID_CRON`);

        const c = await srv.req('POST', '/api/automations', makeTaskPayload(ws, { cronExpr: badCron }));
        assert.equal(c.status, 400, `创建非法 Cron(${badCron}) 应 400`);
        assert.equal(c.json?.code, 'AUTO_INVALID_CRON');
      }

      const badTz = await srv.req('POST', '/api/automations/preview-schedule', {
        scheduleType: 'cron', cronExpr: '0 9 * * 1-5', timezone: 'Mars/Olympus',
      });
      assert.equal(badTz.status, 400);
      assert.equal(badTz.json?.code, 'AUTO_INVALID_TIMEZONE');

      const ok = await srv.req('POST', '/api/automations/preview-schedule', {
        scheduleType: 'cron', cronExpr: '0 9 * * 1-5', timezone: 'Asia/Shanghai',
      });
      assert.equal(ok.status, 200);
      assertApiHeaders(ok, 'T06 preview-schedule');
      assert.equal(ok.json?.ok, true);
      assert.equal(ok.json?.valid, true);
      assert.equal(ok.json?.normalizedExpr, '0 9 * * 1-5');
      assert.equal(ok.json?.timezone, 'Asia/Shanghai');
      assert.equal(ok.json?.scheduleText, '工作日 09:00');
      assert.equal(ok.json?.nextRuns?.length, 3);
      for (let i = 0; i < 3; i += 1) {
        const d = new Date(ok.json.nextRuns[i]);
        assert.ok(!Number.isNaN(d.getTime()), 'nextRuns 应为合法 ISO');
        if (i > 0) assert.ok(d.getTime() > Date.parse(ok.json.nextRuns[i - 1]), 'nextRuns 应严格递增');
      }
      assert.equal(fs.existsSync(srv.automationsFile), false, 'preview-schedule 应零副作用不写盘');
    } finally {
      await srv.stop();
    }
  });

  // ── T07 (A07): Cron 跨月、闰年(含 2096→2104)、DOM+DOW 并集、0/7 与非整小时时区 ──
  await runCase('T07', '[A07] Cron 跨月、闰年(2028 与 2096→2104)、DOM+DOW 并集、0/7 与非整小时时区', async () => {
    const srv = new IsolatedServer('t07', { useClock: true });
    srv.setClockFixed('2026-01-31T01:05:00.000Z');
    await srv.start();
    try {
      const preview = async (cronExpr, timezone) => {
        const r = await srv.req('POST', '/api/automations/preview-schedule', { scheduleType: 'cron', cronExpr, timezone });
        assert.equal(r.status, 200, `preview(${cronExpr}, ${timezone}) 应 200，实际 ${r.status} ${r.text.slice(0, 160)}`);
        return r.json.nextRuns;
      };

      // 跨月 31 日跳过 2/4/6 月
      assert.deepEqual(
        await preview('0 9 31 * *', 'Asia/Shanghai'),
        ['2026-03-31T01:00:00.000Z', '2026-05-31T01:00:00.000Z', '2026-07-31T01:00:00.000Z'],
      );

      // 闰年 2025 → 2028-02-29
      srv.setClockFixed('2025-01-01T00:00:00.000Z');
      assert.equal((await preview('0 9 29 2 *', 'UTC'))[0], '2028-02-29T09:00:00.000Z');

      // 世纪非闰年跳过：2096-03-01 → 2104-02-29（跳过 2100）
      srv.setClockFixed('2096-03-01T00:00:00.000Z');
      assert.equal((await preview('0 9 29 2 *', 'UTC'))[0], '2104-02-29T09:00:00.000Z');

      // DOM + DOW 并集 & 0/7 等价
      srv.setClockFixed('2026-06-13T00:00:00.000Z'); // 周六
      const unionRuns = await preview('0 9 15 * 7', 'UTC');
      assert.deepEqual(unionRuns, [
        '2026-06-14T09:00:00.000Z',
        '2026-06-15T09:00:00.000Z',
        '2026-06-21T09:00:00.000Z',
      ]);
      assert.deepEqual(await preview('0 9 * * 0', 'UTC'), await preview('0 9 * * 7', 'UTC'));

      // 5-7 表示周五/六/日
      srv.setClockFixed('2026-06-11T00:00:00.000Z'); // 周四
      assert.deepEqual(await preview('0 9 * * 5-7', 'UTC'), [
        '2026-06-12T09:00:00.000Z',
        '2026-06-13T09:00:00.000Z',
        '2026-06-14T09:00:00.000Z',
      ]);

      // 非整小时偏移时区：+05:30 / +05:45 / Australia/Lord_Howe (+10:30 冬 / +11:00 夏)
      srv.setClockFixed('2026-06-15T00:00:00.000Z');
      assert.equal((await preview('0 9 * * *', 'Asia/Kolkata'))[0], '2026-06-15T03:30:00.000Z');
      assert.equal((await preview('0 9 * * *', 'Asia/Kathmandu'))[0], '2026-06-15T03:15:00.000Z');
      assert.equal((await preview('0 9 * * *', 'Australia/Lord_Howe'))[0], '2026-06-15T22:30:00.000Z');

      srv.setClockFixed('2026-01-15T00:00:00.000Z');
      assert.equal((await preview('0 9 * * *', 'Australia/Lord_Howe'))[0], '2026-01-15T22:00:00.000Z');
    } finally {
      await srv.stop();
    }
  });

  // ── T08 (A08): 夏令时（DST）春季跳时与秋季回拨 ──
  await runCase('T08', '[A08] America/New_York 夏令时春季跳时跳过缺失墙钟、秋季回拨仅首次单发', async () => {
    const srv = new IsolatedServer('t08', { useClock: true });
    srv.setClockFixed('2026-03-08T05:00:00.000Z'); // 纽约 2026-03-08 00:00 EST
    await srv.start();
    try {
      // 春季跳时：2026-03-08 02:30 不存在，跳过至次日 EDT 02:30 (UTC 06:30)
      const spring = await srv.req('POST', '/api/automations/preview-schedule', {
        scheduleType: 'cron', cronExpr: '30 2 * * *', timezone: 'America/New_York',
      });
      assert.equal(spring.status, 200);
      assert.deepEqual(spring.json.nextRuns, [
        '2026-03-09T06:30:00.000Z',
        '2026-03-10T06:30:00.000Z',
        '2026-03-11T06:30:00.000Z',
      ]);

      // 秋季回拨：2026-11-01 01:30 出现两次 (05:30Z EDT & 06:30Z EST)，仅触发首次 05:30Z，下一次为次日 06:30Z
      srv.setClockFixed('2026-11-01T04:00:00.000Z'); // 纽约 2026-11-01 00:00 EDT
      const fall = await srv.req('POST', '/api/automations/preview-schedule', {
        scheduleType: 'cron', cronExpr: '30 1 * * *', timezone: 'America/New_York',
      });
      assert.equal(fall.status, 200);
      assert.deepEqual(fall.json.nextRuns, [
        '2026-11-01T05:30:00.000Z',
        '2026-11-02T06:30:00.000Z',
        '2026-11-03T06:30:00.000Z',
      ]);
    } finally {
      await srv.stop();
    }
  });

  // ── T09 (A09): 一次性定时任务（once）校验、单发与自动停用 ──
  await runCase('T09', '[A09] once 过去时间拒返 400、到点严格单发自动停用、过期直接重启用 400', async () => {
    const srv = new IsolatedServer('t09');
    const ws = realDir(path.join(WS_ROOT, 't09-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      const badPrev = await srv.req('POST', '/api/automations/preview-schedule', {
        scheduleType: 'once', runAt: pastIso, timezone: 'Asia/Shanghai',
      });
      assert.equal(badPrev.status, 400);
      assert.equal(badPrev.json?.code, 'AUTO_INVALID_RUN_AT');

      const badCreate = await srv.req('POST', '/api/automations', makeTaskPayload(ws, {
        scheduleType: 'once', cronExpr: null, runAt: pastIso,
      }));
      assert.equal(badCreate.status, 400);
      assert.equal(badCreate.json?.code, 'AUTO_INVALID_RUN_AT');

      const runAt = new Date(Date.now() + 2500).toISOString();
      const goodPrev = await srv.req('POST', '/api/automations/preview-schedule', {
        scheduleType: 'once', runAt, timezone: 'Asia/Shanghai',
      });
      assert.equal(goodPrev.status, 200);
      assert.equal(goodPrev.json?.nextRuns?.length, 1);

      const created = await srv.req('POST', '/api/automations', makeTaskPayload(ws, {
        name: '一次性任务',
        prompt: '[[r300:ok:once]] 执行一次',
        scheduleType: 'once',
        cronExpr: null,
        runAt,
        enabled: true,
      }));
      assert.equal(created.status, 201);
      const taskId = created.json.task.id;

      // 等待到点自动触发并完成
      const run = await waitFor(async () => {
        const r = await srv.req('GET', `/api/automations/runs?taskId=${taskId}`);
        const first = r.json?.runs?.[0];
        return first && first.status !== 'running' ? first : null;
      }, 25_000, 200);
      assert.ok(run, 'once 任务应在预定时间后自动触发并落终态');
      assert.equal(run.trigger, 'scheduled');
      assert.equal(run.status, 'succeeded');

      // 再观察 2.5s 确保严格单发且任务已自动停用
      await sleep(2500);
      const runsAfter = (await srv.req('GET', `/api/automations/runs?taskId=${taskId}`)).json.runs;
      assert.equal(runsAfter.length, 1, `once 任务绝不可重复触发，实际触发次数 ${runsAfter.length}`);
      const detail = (await srv.req('GET', `/api/automations/${taskId}`)).json.task;
      assert.equal(detail.enabled, false, 'once 触发后应自动置 enabled: false');
      assert.equal(detail.nextRunAt, null, 'once 触发后 nextRunAt 应为 null');

      // 直接启用已过期 once 不改 runAt → 400 AUTO_INVALID_RUN_AT
      const reEnable = await srv.req('PATCH', `/api/automations/${taskId}`, { enabled: true });
      assert.equal(reEnable.status, 400);
      assert.equal(reEnable.json?.code, 'AUTO_INVALID_RUN_AT');
    } finally {
      await srv.stop();
    }
  });

  // ── T10 (A10): 休眠/重启错过窗口：catch_up_once 宽限窗内至多补跑一次 ──
  await runCase('T10', '[A10] 错过 5 小时（24h 宽限窗内）重启后至多补跑 1 次且先推进 nextRunAt', async () => {
    const srv = new IsolatedServer('t10');
    const ws = realDir(path.join(WS_ROOT, 't10-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const created = await srv.req('POST', '/api/automations', makeTaskPayload(ws, {
        name: '每小时补跑',
        prompt: '[[r300:ok:catchup]] 补跑一次',
        cronExpr: '0 * * * *',
        missedPolicy: 'catch_up_once',
        graceWindowMinutes: 1440,
        enabled: true,
      }));
      assert.equal(created.status, 201);
      const taskId = created.json.task.id;

      await srv.stop();
      const fiveHoursAgo = new Date(Date.now() - 5 * 3600_000);
      fiveHoursAgo.setUTCMinutes(0, 0, 0);
      patchTaskNextRunOnDisk(srv.automationsFile, taskId, fiveHoursAgo.toISOString());
      await srv.start();

      const run = await waitFor(async () => {
        const r = await srv.req('GET', `/api/automations/runs?taskId=${taskId}`);
        const hit = r.json?.runs?.[0];
        return hit && hit.status !== 'running' ? hit : null;
      }, 20_000, 150);
      assert.ok(run, '宽限窗内错过应触发补跑');
      assert.equal(run.trigger, 'catch_up');
      assert.equal(run.status, 'succeeded');

      await sleep(2000);
      const allRuns = (await srv.req('GET', `/api/automations/runs?taskId=${taskId}`)).json.runs;
      assert.equal(allRuns.length, 1, `错过 5 小时只允许补跑 1 次，实际 ${allRuns.length}`);
      const task = (await srv.req('GET', `/api/automations/${taskId}`)).json.task;
      assert.ok(task.nextRunAt && Date.parse(task.nextRunAt) > Date.now(), 'nextRunAt 应已推进至未来整点');
    } finally {
      await srv.stop();
    }
  });

  // ── T11 (A11): 超宽限窗与 skip 策略均不补跑 ──
  await runCase('T11', '[A11] 超 24h 宽限窗与 missedPolicy=skip 重启后均不补跑并记录 lastMissedSkippedAt', async () => {
    const srv = new IsolatedServer('t11');
    const ws = realDir(path.join(WS_ROOT, 't11-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const tOver = await createTask(srv, ws, {
        name: '超宽限任务', cronExpr: '0 * * * *', missedPolicy: 'catch_up_once', graceWindowMinutes: 1440, enabled: true,
      });
      const tSkip = await createTask(srv, ws, {
        name: '跳过策略任务', cronExpr: '0 * * * *', missedPolicy: 'skip', graceWindowMinutes: 1440, enabled: true,
      });

      await srv.stop();
      patchTaskNextRunOnDisk(srv.automationsFile, tOver.id, new Date(Date.now() - 30 * 3600_000).toISOString());
      patchTaskNextRunOnDisk(srv.automationsFile, tSkip.id, new Date(Date.now() - 2 * 3600_000).toISOString());
      await srv.start();

      await sleep(2500);
      const runs = (await srv.req('GET', '/api/automations/runs')).json;
      assert.equal(runs.runs.length, 0, '超宽限窗与 skip 策略均不应新建 Run');
      assert.equal(runs.summary.unreadCount, 0, '不应增加未读数');

      for (const id of [tOver.id, tSkip.id]) {
        const d = (await srv.req('GET', `/api/automations/${id}`)).json.task;
        assert.ok(d.nextRunAt && Date.parse(d.nextRunAt) > Date.now(), `任务 ${id} nextRunAt 应推进至未来`);
        assert.ok(d.lastMissedSkippedAt && !Number.isNaN(Date.parse(d.lastMissedSkippedAt)), `任务 ${id} 应记录 lastMissedSkippedAt`);
      }
    } finally {
      await srv.stop();
    }
  });

  // ── T12 (A12): 立即试跑独立于暂停态与 running 未读口径 ──
  await runCase('T12', '[A12] 暂停态立即试跑 202、运行期 read=true 不计未读、落终态自动 read=false 与未读 +1', async () => {
    const srv = new IsolatedServer('t12');
    const ws = realDir(path.join(WS_ROOT, 't12-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const task = await createTask(srv, ws, {
        name: '试跑未读口径', prompt: '[[r300:hold:t12]] 测试试跑', enabled: false,
      });

      const trig = await srv.req('POST', `/api/automations/${task.id}/run`);
      assert.equal(trig.status, 202, `试跑应 202，实际 ${trig.status}`);
      assertApiHeaders(trig, 'T12 POST /run');
      assert.equal(trig.json.queued, false);
      assert.equal(trig.json.run.trigger, 'manual');
      assert.equal(trig.json.run.scheduledFor, null);
      assert.equal(trig.json.run.status, 'running');
      assert.equal(trig.json.run.read, true);

      await srv.waitGateEntered('t12');
      const midList = (await srv.req('GET', '/api/automations')).json;
      assert.equal(midList.summary.unreadCount, 0, '运行期间 unreadCount 应保持 0');
      assert.equal(midList.summary.runningCount, 1);
      const midTask = midList.tasks.find((x) => x.id === task.id);
      assert.equal(midTask.enabled, false, '试跑不应改变 task.enabled');
      assert.equal(midTask.nextRunAt, null);

      const unreadDuring = (await srv.req('GET', '/api/automations/runs?filter=unread')).json.runs;
      assert.equal(unreadDuring.length, 0, 'filter=unread 不应包含 running 记录');

      srv.releaseGate('t12');
      const doneRun = await waitRunTerminal(srv, trig.json.run.id);
      assert.equal(doneRun.status, 'succeeded');
      assert.equal(doneRun.phase, 'done');
      assert.equal(doneRun.read, false, '落终态后应自动置为 read: false');
      assert.ok(doneRun.finishedAt && typeof doneRun.durationMs === 'number' && doneRun.durationMs >= 0);

      const unreadAfter = (await srv.req('GET', '/api/automations/runs?filter=unread')).json;
      assert.equal(unreadAfter.summary.unreadCount, 1);
      assert.equal(unreadAfter.runs.length, 1);
      assert.equal(unreadAfter.runs[0].id, doneRun.id);
    } finally {
      await srv.stop();
    }
  });

  // ── T13 (A13): 单任务防重入与全局并发队列 ──
  await runCase('T13', '[A13] 全局 maxConcurrentRuns=2 排队流转、单任务重入 409 与定时重入跳过记录', async () => {
    const srv = new IsolatedServer('t13', { useClock: true });
    const ws = realDir(path.join(WS_ROOT, 't13-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const setRes = await srv.req('PUT', '/api/automations/settings', { maxConcurrentRuns: 2 });
      assert.equal(setRes.status, 200);
      assert.equal(setRes.json.settings.maxConcurrentRuns, 2);

      const tA = (await srv.req('POST', '/api/automations', makeTaskPayload(ws, { name: '并发A', prompt: '[[r300:hold:t13a]] A' }))).json.task;
      const tB = (await srv.req('POST', '/api/automations', makeTaskPayload(ws, { name: '并发B', prompt: '[[r300:hold:t13b]] B' }))).json.task;
      const tC = (await srv.req('POST', '/api/automations', makeTaskPayload(ws, { name: '并发C', prompt: '[[r300:hold:t13c]] C' }))).json.task;

      const rA = await srv.req('POST', `/api/automations/${tA.id}/run`);
      const rB = await srv.req('POST', `/api/automations/${tB.id}/run`);
      const rC = await srv.req('POST', `/api/automations/${tC.id}/run`);
      assert.equal(rA.status, 202); assert.equal(rA.json.queued, false);
      assert.equal(rB.status, 202); assert.equal(rB.json.queued, false);
      assert.equal(rC.status, 202); assert.equal(rC.json.queued, true);
      assert.equal(rC.json.run.phase, 'queued');

      await srv.waitGateEntered('t13a');
      await srv.waitGateEntered('t13b');

      // 同任务运行中再次 /run → 409 AUTO_TASK_RUNNING
      const dup = await srv.req('POST', `/api/automations/${tA.id}/run`);
      assert.equal(dup.status, 409);
      assert.equal(dup.json?.code, 'AUTO_TASK_RUNNING');

      // 释放 A 后，C 立即转 executing
      srv.releaseGate('t13a');
      await waitRunTerminal(srv, rA.json.run.id);
      await srv.waitGateEntered('t13c', 15_000);
      const cState = (await srv.req('GET', `/api/automations/runs/${rC.json.run.id}`)).json.run;
      assert.equal(cState.phase, 'executing');

      srv.releaseGate('t13b');
      srv.releaseGate('t13c');
      await waitRunTerminal(srv, rB.json.run.id);
      await waitRunTerminal(srv, rC.json.run.id);

      // 同任务定时重入跳过并记录 lastOverlapSkippedAt
      const tOverlap = (await srv.req('POST', '/api/automations', makeTaskPayload(ws, {
        name: '定时重入防重入',
        prompt: '[[r300:hold:t13ov]] overlap',
        cronExpr: '* * * * *',
        enabled: true,
      }))).json.task;
      const rOv = await srv.req('POST', `/api/automations/${tOverlap.id}/run`);
      assert.equal(rOv.status, 202);
      await srv.waitGateEntered('t13ov');

      // 平移墙钟跨越下一分钟（+65s 触发漂移与定时检查），确认在跑期间不双发且记 lastOverlapSkippedAt
      srv.setClockOffset(65_000);
      const ovTask = await waitFor(async () => {
        const d = (await srv.req('GET', `/api/automations/${tOverlap.id}`)).json.task;
        return d.lastOverlapSkippedAt ? d : null;
      }, 15_000, 200);
      assert.ok(ovTask && ovTask.lastOverlapSkippedAt, '定时到期时上轮仍在跑应记 lastOverlapSkippedAt');
      const ovRuns = (await srv.req('GET', `/api/automations/runs?taskId=${tOverlap.id}`)).json.runs;
      assert.equal(ovRuns.length, 1, '防重入跳过不应新建第 2 条 Run');

      srv.releaseGate('t13ov');
      await waitRunTerminal(srv, rOv.json.run.id);
    } finally {
      await srv.stop();
    }
  });

  // ── T14 (A14): 会话新建模式（new）与 PATCH 切换重置 ──
  await runCase('T14', '[A14] sessionMode=new 每次独立会话、运行中 PATCH 关键字段 409、空闲切换清空 lastSessionId', async () => {
    const srv = new IsolatedServer('t14');
    const ws1 = realDir(path.join(WS_ROOT, 't14-ws1'));
    const ws2 = realDir(path.join(WS_ROOT, 't14-ws2'));
    trustWorkspaceFiles(srv.home, ws1);
    trustWorkspaceFiles(srv.home, ws2);
    await srv.start();
    try {
      const task = await createTask(srv, ws1, {
        name: '新建会话任务', prompt: '[[r300:ok:new]]', sessionMode: 'new',
      });

      const r1 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${task.id}/run`)).json.run.id);
      const r2 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${task.id}/run`)).json.run.id);
      assert.ok(r1.sessionId && r2.sessionId, '两次运行均应绑定 sessionId');
      assert.notEqual(r1.sessionId, r2.sessionId, 'new 模式下两次运行 sessionId 必须不同');

      // 改成 hold prompt，运行中改 cwd / sessionMode → 409 AUTO_TASK_RUNNING
      await srv.req('PATCH', `/api/automations/${task.id}`, { prompt: '[[r300:hold:t14]] hold' });
      const r3Start = (await srv.req('POST', `/api/automations/${task.id}/run`)).json.run;
      await srv.waitGateEntered('t14');
      for (const patch of [{ sessionMode: 'reuse' }, { cwd: ws2 }]) {
        const pRes = await srv.req('PATCH', `/api/automations/${task.id}`, patch);
        assert.equal(pRes.status, 409, `运行中 PATCH ${JSON.stringify(patch)} 应 409`);
        assert.equal(pRes.json?.code, 'AUTO_TASK_RUNNING');
      }

      srv.releaseGate('t14');
      await waitRunTerminal(srv, r3Start.id);

      // 空闲切换 sessionMode → 清空 lastSessionId = null
      const switched = await srv.req('PATCH', `/api/automations/${task.id}`, { sessionMode: 'reuse' });
      assert.equal(switched.status, 200);
      assert.equal(switched.json.task.sessionMode, 'reuse');
      assert.equal(switched.json.task.lastSessionId, null, '切换关键字段后 lastSessionId 应清空为 null');
    } finally {
      await srv.stop();
    }
  });

  // ── T15 (A15): 会话复用模式（reuse）、已删降级与正忙不打断 ──
  await runCase('T15', '[A15] sessionMode=reuse 复用会话、删除后降级 deleted_recreated、人工占线 30s 落 AUTO_SESSION_BUSY', async () => {
    const srv = new IsolatedServer('t15');
    const ws = realDir(path.join(WS_ROOT, 't15-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const task = await createTask(srv, ws, {
        name: '复用会话任务', prompt: '[[r300:ok:reuse]]', sessionMode: 'reuse',
      });

      // ① 连续跑 2 次 → 复用同一 sessionId
      const r1 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${task.id}/run`)).json.run.id);
      const r2 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${task.id}/run`)).json.run.id);
      assert.ok(r1.sessionId, '第 1 次应产生 sessionId');
      assert.equal(r2.sessionId, r1.sessionId, '第 2 次应复用第 1 次 sessionId');
      assert.equal(r2.sessionFallback, null);

      // ② 通过公开会话删除接口删除会话 → 第 3 次自动新建并标 deleted_recreated
      assert.ok(r1.projectHash, 'Run 应包含 projectHash');
      const delSess = await srv.req('DELETE', `/api/sessions/${encodeURIComponent(r1.sessionId)}?projectHash=${encodeURIComponent(r1.projectHash)}`);
      assert.equal(delSess.status, 200, `删除会话应 200，实际 ${delSess.status} ${delSess.text.slice(0, 160)}`);

      const r3 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${task.id}/run`)).json.run.id);
      assert.ok(r3.sessionId && r3.sessionId !== r1.sessionId, '原会话删除后应新建 sessionId');
      assert.equal(r3.sessionFallback, 'deleted_recreated');

      // ③ 人工对话占用 r3.sessionId，触发自动化 → 不打断人工对话，退避 30s 后落 failed(AUTO_SESSION_BUSY)
      const health = (await srv.req('GET', '/api/health')).json;
      const chatRes = await srv.req('POST', '/api/chat', {
        prompt: '[[r300:hold:t15human]] 人工正在对话中',
        cwd: ws,
        sessionId: r3.sessionId,
        permissionMode: 'default',
        clientTurnId: `ct-${crypto.randomBytes(4).toString('hex')}`,
        serverEpoch: health.serverEpoch,
      });
      assert.equal(chatRes.status, 200, `前置人工对话应 200，实际 ${chatRes.status} ${chatRes.text.slice(0, 160)}`);
      await srv.waitGateEntered('t15human');

      const tBusy0 = Date.now();
      const r4Trig = await srv.req('POST', `/api/automations/${task.id}/run`);
      assert.equal(r4Trig.status, 202);
      const r4 = await waitRunTerminal(srv, r4Trig.json.run.id, 45_000);
      const waitedMs = Date.now() - tBusy0;
      assert.equal(r4.status, 'failed');
      assert.equal(r4.errorCode, 'AUTO_SESSION_BUSY');
      assert.ok(waitedMs >= 28_000, `应至少退避等待约 30s，实际 ${waitedMs}ms`);

      // 验证人工对话进程仍在存活未被自动化打断，再释放让其正常结束
      const active = (await srv.req('GET', '/api/agents/active')).json;
      const stillAlive = (active?.agents || []).some((a) => a.pid === chatRes.json.pid && a.status !== 'exited');
      assert.equal(stillAlive, true, '人工对话不得被自动化任务打断');
      srv.releaseGate('t15human');
    } finally {
      await srv.stop();
    }
  });

  // ── T16 (A16): Git Worktree 隔离、非 Git 硬拒、子目录仓根信任、低版本兼容、建树失败与保留上限 ──
  await runCase('T16', '[A16] Worktree 非 Git/无提交 400、子目录仓根信任 403、低版本兼容、建树失败不降级、5/20 上限与 reuse 重建', async () => {
    const srv = new IsolatedServer('t16');
    const plainDir = realDir(path.join(WS_ROOT, 't16-plain'));
    const emptyGit = createGitRepo('t16-empty', { withCommit: false });
    const subRepo = createGitRepo('t16-subrepo', { withCommit: true });
    const subDir = realDir(path.join(subRepo.dir, 'packages', 'sub'));
    const mainRepo = createGitRepo('t16-main', { withCommit: true, extraBranch: 'temp-base' });

    trustWorkspaceFiles(srv.home, plainDir);
    trustWorkspaceFiles(srv.home, emptyGit.dir);
    trustWorkspaceFiles(srv.home, mainRepo.dir);
    // 刻意只把子目录写入信任而仓根 subRepo.dir 保持未信任，验证仓根信任硬校验
    trustWorkspaceFiles(srv.home, subDir);

    await srv.start();
    try {
      // ① 非 Git / 无提交 / 非法 baseRef → 400 AUTO_WORKTREE_UNAVAILABLE
      for (const [label, payload] of [
        ['非 Git 目录', makeTaskPayload(plainDir, { executionEnv: 'worktree' })],
        ['零提交 Git 仓', makeTaskPayload(emptyGit.dir, { executionEnv: 'worktree' })],
        ['不存在 baseRef', makeTaskPayload(mainRepo.dir, { executionEnv: 'worktree', worktreeBaseRef: 'no-such-branch-xyz' })],
      ]) {
        const r = await srv.req('POST', '/api/automations', payload);
        assert.equal(r.status, 400, `${label} 应 400，实际 ${r.status} ${r.text.slice(0, 160)}`);
        assert.equal(r.json?.code, 'AUTO_WORKTREE_UNAVAILABLE');
      }

      // ② Git 子目录仓根未信任 → 403 WORKSPACE_NOT_TRUSTED
      const subRes = await srv.req('POST', '/api/automations', makeTaskPayload(subDir, { executionEnv: 'worktree' }));
      assert.equal(subRes.status, 403, `Git 子目录仓根未信任应 403，实际 ${subRes.status}`);
      assert.equal(subRes.json?.code, 'WORKSPACE_NOT_TRUSTED');

      // ③ 隔离运行：主工作区未提交改动不受影响
      const mainDirtyFile = path.join(mainRepo.dir, 'main-uncommitted.txt');
      fs.writeFileSync(mainDirtyFile, 'KEEP_MAIN_CONTENT\n');
      const wtTask = (await srv.req('POST', '/api/automations', makeTaskPayload(mainRepo.dir, {
        name: 'WT-隔离', prompt: '[[r300:wt-dirty:wt-only.txt:m1]]', executionEnv: 'worktree', sessionMode: 'new',
      }))).json.task;
      const wtRun1 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${wtTask.id}/run`)).json.run.id);
      assert.equal(wtRun1.status, 'succeeded');
      assert.notEqual(wtRun1.effectiveCwd, mainRepo.dir, 'worktree 实际执行目录应独立于主工作区');
      assert.equal(fs.readFileSync(mainDirtyFile, 'utf8'), 'KEEP_MAIN_CONTENT\n', '主工作区未提交文件不得受损');
      assert.equal(fs.existsSync(path.join(mainRepo.dir, 'wt-only.txt')), false, '工作树改动不得污染主工作区');

      // ③b 低版本 CLI (< 2.1.341) 经主仓信任校验正常启动 worktree
      const oldSrv = new IsolatedServer('t16-oldcli', { fakeCliVersion: '2.1.318 (Claude Code)' });
      const oldRepo = createGitRepo('t16-oldcli-repo', { withCommit: true, parentDir: path.join(oldSrv.home, 'workspaces') });
      await oldSrv.start();
      try {
        const gTrust = await oldSrv.req('GET', `/api/workspace-trust?cwd=${encodeURIComponent(oldRepo.dir)}`);
        assert.equal(gTrust.status, 200, `GET /api/workspace-trust 应 200，实际 ${gTrust.status} ${gTrust.text.slice(0, 160)}`);
        assert.equal(gTrust.json?.trusted, false, '新建仓库在授予信任前应为未信任状态');
        const pTrust = await oldSrv.req('POST', '/api/workspace-trust', { cwd: oldRepo.dir, expectRoot: gTrust.json.root });
        assert.equal(pTrust.status, 200, `POST /api/workspace-trust 应 200，实际 ${pTrust.status} ${pTrust.text.slice(0, 160)}`);
        const oldCreate = await oldSrv.req('POST', '/api/automations', makeTaskPayload(oldRepo.dir, {
          name: '低版本WT', prompt: '[[r300:wt-clean:old]]', executionEnv: 'worktree',
        }));
        assert.equal(oldCreate.status, 201, `低版本环境创建 worktree 任务应 201，实际 ${oldCreate.status} ${oldCreate.text.slice(0, 160)}`);
        const oldTask = oldCreate.json.task;
        const oldTrig = await oldSrv.req('POST', `/api/automations/${oldTask.id}/run`);
        assert.equal(oldTrig.status, 202, `低版本环境试跑 worktree 任务应 202，实际 ${oldTrig.status} ${oldTrig.text.slice(0, 160)}`);
        const oldRun = await waitRunTerminal(oldSrv, oldTrig.json.run.id);
        assert.equal(oldRun.status, 'succeeded', '低版本环境下经主仓信任校验应成功启动 worktree 任务');
        assert.notEqual(oldRun.effectiveCwd, oldRepo.dir, '低版本 worktree 实际执行目录应独立于主仓库');
      } finally {
        await oldSrv.stop();
      }

      // ④ 后台触发建树失败绝不静默降级 local
      const failWtTask = (await srv.req('POST', '/api/automations', makeTaskPayload(mainRepo.dir, {
        name: '建树失败任务',
        prompt: '[[r300:ok:never-local]]',
        cronExpr: '0 * * * *',
        executionEnv: 'worktree',
        worktreeBaseRef: 'temp-base',
        enabled: true,
      }))).json.task;
      mainRepo.runGit(['branch', '-D', 'temp-base']);
      const callsBefore = srv.readCalls().filter((c) => c.kind === 'session' && c.cwd === mainRepo.dir).length;
      await srv.stop();
      patchTaskNextRunOnDisk(srv.automationsFile, failWtTask.id, new Date(Date.now() - 10 * 60_000).toISOString());
      await srv.start();

      const bgWtFail = await waitFor(async () => {
        const r = await srv.req('GET', `/api/automations/runs?taskId=${failWtTask.id}`);
        return (r.json?.runs || []).find((x) => x.errorCode === 'AUTO_WORKTREE_CREATE_FAILED') || null;
      }, 15_000, 150);
      assert.ok(bgWtFail, '后台建树失败应落 AUTO_WORKTREE_CREATE_FAILED');
      assert.equal(bgWtFail.status, 'failed');
      assert.equal(srv.readCalls().filter((c) => c.kind === 'session' && c.cwd === mainRepo.dir).length, callsBefore, '建树失败绝不可静默降级到主目录执行');

      // ⑤ 单任务 5 个保留上限 + reuse+worktree 不受误拦 & 外部删目录后重建 worktree_recreated
      // wtTask 已有 1 个 retained，再跑 4 次凑满 5 个
      for (let i = 2; i <= 5; i += 1) {
        const r = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${wtTask.id}/run`)).json.run.id);
        assert.equal(r.worktree?.status, 'retained');
      }
      const sixth = await srv.req('POST', `/api/automations/${wtTask.id}/run`);
      assert.equal(sixth.status, 409, `单任务第 6 个 worktree 应 409，实际 ${sixth.status}`);
      assert.equal(sixth.json?.code, 'AUTO_WORKTREE_LIMIT_REACHED');

      // reuse + worktree：先建 1 个工作树，再由其余任务把全局凑满 20 个，验证 reuse 复用不超限且新任务被 20 上限拦下
      const reuseWt = (await srv.req('POST', '/api/automations', makeTaskPayload(mainRepo.dir, {
        name: 'WT-复用', prompt: '[[r300:wt-dirty:reuse.txt:r1]]', executionEnv: 'worktree', sessionMode: 'reuse',
      }))).json.task;
      const rr1 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${reuseWt.id}/run`)).json.run.id);
      assert.equal(rr1.worktree?.status, 'retained');
      const sharedWtPath = rr1.worktree.path;

      // 再起 3 个任务分别建 5/5/4 个（5 + 1 + 5 + 5 + 4 = 20 个全局 retained）
      const fillerCounts = [5, 5, 4];
      for (let idx = 0; idx < fillerCounts.length; idx += 1) {
        const ft = (await srv.req('POST', '/api/automations', makeTaskPayload(mainRepo.dir, {
          name: `WT-填满-${idx}`, prompt: `[[r300:wt-dirty:f${idx}.txt:f]]`, executionEnv: 'worktree', sessionMode: 'new',
        }))).json.task;
        for (let k = 0; k < fillerCounts[idx]; k += 1) {
          const fr = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${ft.id}/run`)).json.run.id);
          assert.equal(fr.worktree?.status, 'retained');
        }
      }

      // 此时全局已达 20 个：新任务同步试跑应 409 AUTO_WORKTREE_LIMIT_REACHED
      const task21 = (await srv.req('POST', '/api/automations', makeTaskPayload(mainRepo.dir, {
        name: 'WT-第21个', prompt: '[[r300:wt-clean]]', executionEnv: 'worktree', sessionMode: 'new',
      }))).json.task;
      const blocked21 = await srv.req('POST', `/api/automations/${task21.id}/run`);
      assert.equal(blocked21.status, 409, `全局达 20 个后新建 worktree 应 409，实际 ${blocked21.status}`);
      assert.equal(blocked21.json?.code, 'AUTO_WORKTREE_LIMIT_REACHED');

      // 但 reuse + worktree 复用已有有效托管工作树不受 20 上限误拦
      const rr2Trig = await srv.req('POST', `/api/automations/${reuseWt.id}/run`);
      assert.equal(rr2Trig.status, 202, `reuse+worktree 复用已有工作树不应受上限误拦，实际 ${rr2Trig.status}`);
      const rr2 = await waitRunTerminal(srv, rr2Trig.json.run.id);
      assert.equal(rr2.status, 'succeeded');
      assert.equal(rr2.worktree?.path, sharedWtPath);
      assert.equal(rr2.sessionId, rr1.sessionId);

      // 释放 1 个名额后，把 sharedWtPath 外部删掉并 prune，验证自动重建并记 worktree_recreated
      await srv.req('DELETE', `/api/automations/runs/${wtRun1.id}/worktree?force=1`);
      fs.rmSync(sharedWtPath, { recursive: true, force: true });
      mainRepo.runGit(['worktree', 'prune']);
      const rr3 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${reuseWt.id}/run`)).json.run.id);
      assert.equal(rr3.status, 'succeeded');
      assert.notEqual(rr3.sessionId, rr1.sessionId, '工作树重建后应新开会话');
      assert.equal(rr3.sessionFallback, 'worktree_recreated');
    } finally {
      await srv.stop();
    }
  });

  // ── T17 (A17): Git Worktree 自动清理、保留统计、共享防误删与幂等清理 ──
  await runCase('T17', '[A17] Worktree 零改动 auto_cleaned、有改动/提交 retained、共享运行中 409、脏树 409 与强清幂等', async () => {
    const srv = new IsolatedServer('t17');
    const repo = createGitRepo('t17-repo', { withCommit: true });
    trustWorkspaceFiles(srv.home, repo.dir);
    await srv.start();
    try {
      // ① 零改动零提交 → auto_cleaned，目录与分支已删
      const tClean = await createTask(srv, repo.dir, {
        name: 'WT零改动', prompt: '[[r300:wt-clean]]', executionEnv: 'worktree', sessionMode: 'new',
      });
      const rClean = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tClean.id}/run`)).json.run.id);
      assert.equal(rClean.worktree?.status, 'auto_cleaned');
      assert.equal(rClean.worktree?.dirtyFileCount, 0);
      assert.equal(rClean.worktree?.aheadCommitCount, 0);
      assert.equal(fs.existsSync(rClean.worktree.path), false, 'auto_cleaned 工作树目录应已删除');

      // ② 有未提交改动与有新提交 → retained 并准确回报计数
      const tCommit = (await srv.req('POST', '/api/automations', makeTaskPayload(repo.dir, {
        name: 'WT新提交', prompt: '[[r300:wt-commit:c1.txt:cm]]', executionEnv: 'worktree', sessionMode: 'new',
      }))).json.task;
      const rCommit = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tCommit.id}/run`)).json.run.id);
      assert.equal(rCommit.worktree?.status, 'retained');
      assert.ok(rCommit.worktree.aheadCommitCount >= 1, '应回报 aheadCommitCount >= 1');

      // ③ reuse+worktree 产生两条指向同一路径的 retained 记录，验证共享防误删、脏树 409、同步 cleaned 与幂等
      const tReuse = (await srv.req('POST', '/api/automations', makeTaskPayload(repo.dir, {
        name: 'WT共享', prompt: '[[r300:wt-dirty:d1.txt:s1]]', executionEnv: 'worktree', sessionMode: 'reuse',
      }))).json.task;
      const rr1 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tReuse.id}/run`)).json.run.id);
      const rr2 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tReuse.id}/run`)).json.run.id);
      assert.equal(rr1.worktree?.path, rr2.worktree?.path);
      assert.ok(rr2.worktree.dirtyFileCount >= 1);

      // 切为 hold 跑第 3 轮：运行期间试图清理 rr1 的共享工作树 → 409 AUTO_TASK_RUNNING
      await srv.req('PATCH', `/api/automations/${tReuse.id}`, { prompt: '[[r300:hold:t17share]]' });
      const rr3Start = (await srv.req('POST', `/api/automations/${tReuse.id}/run`)).json.run;
      await srv.waitGateEntered('t17share');
      const busyClean = await srv.req('DELETE', `/api/automations/runs/${rr1.id}/worktree?force=1`);
      assert.equal(busyClean.status, 409, '所属任务运行中禁止清理共享工作树');
      assert.equal(busyClean.json?.code, 'AUTO_TASK_RUNNING');

      srv.releaseGate('t17share');
      await waitRunTerminal(srv, rr3Start.id);

      // 空 body 不传 force 清理脏工作树 → 409 AUTO_WORKTREE_DIRTY + dirtyFileCount
      const dirtyDeny = await srv.req('DELETE', `/api/automations/runs/${rr1.id}/worktree`);
      assert.equal(dirtyDeny.status, 409);
      assert.equal(dirtyDeny.json?.code, 'AUTO_WORKTREE_DIRTY');
      assert.ok(dirtyDeny.json?.dirtyFileCount >= 1);

      // 带 ?force=1 清理成功 → 指向同一路径的所有历史 Run 均同步变为 cleaned
      const forced = await srv.req('DELETE', `/api/automations/runs/${rr1.id}/worktree?force=1`);
      assert.equal(forced.status, 200);
      assert.equal(forced.json.run.worktree.status, 'cleaned');
      assert.equal(fs.existsSync(rr1.worktree.path), false, '强清后目录应已删除');

      const rr2After = (await srv.req('GET', `/api/automations/runs/${rr2.id}`)).json.run;
      assert.equal(rr2After.worktree.status, 'cleaned', '同路径其他保留 Run 应同步置为 cleaned');

      // 再次调用幂等返回 200 { ok: true, alreadyCleaned: true }
      const idem = await srv.req('DELETE', `/api/automations/runs/${rr1.id}/worktree`);
      assert.equal(idem.status, 200);
      assert.equal(idem.json?.ok, true);
      assert.equal(idem.json?.alreadyCleaned, true);

      // 也验证 JSON body { force: true } 形态
      const bodyClean = await srv.req('DELETE', `/api/automations/runs/${rCommit.id}/worktree`, { force: true });
      assert.equal(bodyClean.status, 200);
      assert.equal(bodyClean.json.run.worktree.status, 'cleaned');
    } finally {
      await srv.stop();
    }
  });

  // ── T18 (A18): 无人值守防卡死、绝不越权与拒绝计数 ──
  await runCase('T18', '[A18] 无人值守受限调用绝不挂权限卡、确定性拒绝不越权、计数 >=8 触发停步引导', async () => {
    const srv = new IsolatedServer('t18');
    const ws = realDir(path.join(WS_ROOT, 't18-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const task = await createTask(srv, ws, {
        name: '无人值守拒绝', prompt: '[[r300:headless-ask:9]] 尝试受限操作', permissionMode: 'default',
      });

      const trig = await srv.req('POST', `/api/automations/${task.id}/run`);
      assert.equal(trig.status, 202);
      const runId = trig.json.run.id;

      // 并发轮询待处理权限列表，断言全程无任何自动化权限卡挂出
      let sawPending = false;
      const pollDone = (async () => {
        const deadline = Date.now() + 25_000;
        while (Date.now() < deadline) {
          const p = await srv.req('GET', '/api/permissions/pending');
          const list = Array.isArray(p.json) ? p.json : (p.json?.pending || p.json?.permissions || []);
          if (list.length > 0) sawPending = true;
          const cur = await srv.req('GET', `/api/automations/runs/${runId}`);
          if (cur.json?.run?.status !== 'running') break;
          await sleep(80);
        }
      })();
      const done = await waitRunTerminal(srv, runId, 25_000);
      await pollDone;

      assert.equal(sawPending, false, '无人值守自动化绝不可向待处理权限队列挂出阻塞卡片');
      assert.equal(done.status, 'succeeded', '被拒绝后模型仍应顺利结束，不卡死');
      assert.ok(done.headlessDenyCount >= 8, `headlessDenyCount 应 >= 8，实际 ${done.headlessDenyCount}`);
      assert.equal(fs.existsSync(path.join(ws, 'should-not-exist.txt')), false, '受限写操作绝不可执行');

      const resps = srv.readHeadlessResponses();
      assert.equal(resps.length, 9, `应收到 9 次确定性应答，实际 ${resps.length}`);
      for (const item of resps) {
        assert.equal(item.behavior, 'deny', `第 ${item.idx} 次 (${item.tool}) 必须为 deny，实际 ${item.behavior}`);
        assert.ok(typeof item.message === 'string' && item.message.length > 0, '拒绝应附带引导消息');
      }
      // 达到 8 次上限时应引导停止工具调用并输出最终总结
      const eighthMsg = `${resps[7].message} ${resps[8].message}`;
      assert.match(eighthMsg, /停止|不再|总结|上限|stop|summary/i, `达 8 次后应触发强制停步引导，实际: ${eighthMsg}`);
    } finally {
      await srv.stop();
    }
  });

  // ── T19 (A19): 高危 bypassPermissions 全路径二次确认 ──
  await runCase('T19', '[A19] bypassPermissions 新建/切入/修改 cwd 或 prompt 均强制严格布尔 confirmBypass=true', async () => {
    const srv = new IsolatedServer('t19');
    const ws1 = realDir(path.join(WS_ROOT, 't19-ws1'));
    const ws2 = realDir(path.join(WS_ROOT, 't19-ws2'));
    trustWorkspaceFiles(srv.home, ws1);
    trustWorkspaceFiles(srv.home, ws2);
    await srv.start();
    try {
      // ① 新建缺 confirmBypass 或非严格布尔
      for (const extra of [{}, { confirmBypass: false }, { confirmBypass: 'true' }, { confirmBypass: 1 }]) {
        const r = await srv.req('POST', '/api/automations', makeTaskPayload(ws1, { permissionMode: 'bypassPermissions', ...extra }));
        assert.equal(r.status, 400, `新建 bypass(${JSON.stringify(extra)}) 应 400`);
        assert.equal(r.json?.code, 'AUTO_BYPASS_CONFIRM_REQUIRED');
      }

      // ② 普通任务 PATCH 切入 bypassPermissions 未确认 400，确认后 200
      const task = (await srv.req('POST', '/api/automations', makeTaskPayload(ws1, { permissionMode: 'default' }))).json.task;
      const pNo = await srv.req('PATCH', `/api/automations/${task.id}`, { permissionMode: 'bypassPermissions' });
      assert.equal(pNo.status, 400);
      assert.equal(pNo.json?.code, 'AUTO_BYPASS_CONFIRM_REQUIRED');

      const pYes = await srv.req('PATCH', `/api/automations/${task.id}`, { permissionMode: 'bypassPermissions', confirmBypass: true });
      assert.equal(pYes.status, 200);
      assert.equal(pYes.json.task.permissionMode, 'bypassPermissions');

      // ③ 已是 bypassPermissions 任务修改 prompt / cwd 未传 confirmBypass: true → 400
      const chPromptNo = await srv.req('PATCH', `/api/automations/${task.id}`, { prompt: '[[r300:ok:bp2]] 修改提示词' });
      assert.equal(chPromptNo.status, 400);
      assert.equal(chPromptNo.json?.code, 'AUTO_BYPASS_CONFIRM_REQUIRED');

      const chCwdNo = await srv.req('PATCH', `/api/automations/${task.id}`, { cwd: ws2 });
      assert.equal(chCwdNo.status, 400);
      assert.equal(chCwdNo.json?.code, 'AUTO_BYPASS_CONFIRM_REQUIRED');

      // ④ 附带 confirmBypass: true 后修改成功且可执行
      const chOk = await srv.req('PATCH', `/api/automations/${task.id}`, {
        cwd: ws2, prompt: '[[r300:ok:bp-ok]] 确认后更新', confirmBypass: true,
      });
      assert.equal(chOk.status, 200);
      assert.equal(chOk.json.task.cwd, ws2);
      const run = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${task.id}/run`)).json.run.id);
      assert.equal(run.status, 'succeeded');
      assert.equal(run.permissionMode, 'bypassPermissions');
    } finally {
      await srv.stop();
    }
  });

  // ── T20 (A20): 超时熔断、一键中止与 DELETE ?force=1 防复活 ──
  await runCase('T20', '[A20] timeoutMinutes=1 熔断落 timed_out、queued/executing 中止落 cancelled、DELETE ?force=1 防复活', async () => {
    const srv = new IsolatedServer('t20');
    const ws = realDir(path.join(WS_ROOT, 't20-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      // ① 一键中止 queued 与 executing（强杀非零退出仍必为 cancelled）
      const set1 = await srv.req('PUT', '/api/automations/settings', { maxConcurrentRuns: 1 });
      assert.equal(set1.status, 200, `PUT /api/automations/settings 应 200，实际 ${set1.status}`);
      const tExec = await createTask(srv, ws, {
        name: '中止执行中', prompt: '[[r300:hold-ignore-interrupt:t20exec]]',
      });
      const tQueue = await createTask(srv, ws, {
        name: '中止排队中', prompt: '[[r300:ok:t20q]]',
      });

      const rExecStart = (await srv.req('POST', `/api/automations/${tExec.id}/run`)).json.run;
      await srv.waitGateEntered('t20exec');
      const rQStart = (await srv.req('POST', `/api/automations/${tQueue.id}/run`)).json.run;
      assert.equal(rQStart.phase, 'queued');

      // 取消排队项
      const cancelQ = await srv.req('POST', `/api/automations/runs/${rQStart.id}/cancel`);
      assert.equal(cancelQ.status, 200);
      assert.equal(cancelQ.json.run.status, 'cancelled');
      assert.equal(cancelQ.json.run.phase, 'done');
      assert.equal(cancelQ.json.run.errorCode, 'AUTO_CANCELLED_BY_USER');

      // 取消执行中项（子进程忽略 interrupt 且 SIGTERM 返回退出码 1，仍必为 cancelled 而非 failed）
      const cancelE = await srv.req('POST', `/api/automations/runs/${rExecStart.id}/cancel`);
      assert.equal(cancelE.status, 200);
      assert.equal(cancelE.json.run.status, 'cancelled');
      assert.equal(cancelE.json.run.errorCode, 'AUTO_CANCELLED_BY_USER');

      // 对已终态再 cancel → 409 AUTO_RUN_NOT_RUNNING
      const cancelAgain = await srv.req('POST', `/api/automations/runs/${rExecStart.id}/cancel`);
      assert.equal(cancelAgain.status, 409);
      assert.equal(cancelAgain.json?.code, 'AUTO_RUN_NOT_RUNNING');

      // ② DELETE 不带 force 409，带 ?force=1 停稳删除且防复活，历史 Run 保留
      const tDel = (await srv.req('POST', '/api/automations', makeTaskPayload(ws, {
        name: '强删防复活快照', prompt: '[[r300:hold-ignore-interrupt:t20del]]',
      }))).json.task;
      const rDelStart = (await srv.req('POST', `/api/automations/${tDel.id}/run`)).json.run;
      await srv.waitGateEntered('t20del');

      const delNoForce = await srv.req('DELETE', `/api/automations/${tDel.id}`);
      assert.equal(delNoForce.status, 409);
      assert.equal(delNoForce.json?.code, 'AUTO_TASK_RUNNING');

      const delForce = await srv.req('DELETE', `/api/automations/${tDel.id}?force=1`);
      assert.equal(delForce.status, 200);
      assert.equal(delForce.json?.id, tDel.id);

      await sleep(1500);
      const ghost = await srv.req('GET', `/api/automations/${tDel.id}`);
      assert.equal(ghost.status, 404, '迟到退出事件绝不可复活已删任务');
      assert.equal(ghost.json?.code, 'AUTO_TASK_NOT_FOUND');
      const keptRun = await srv.req('GET', `/api/automations/runs/${rDelStart.id}`);
      assert.equal(keptRun.status, 200, '删除任务后历史 Run 应保留在收件箱');
      assert.equal(keptRun.json.run.taskName, '强删防复活快照');

      // ③ 超时熔断（timeoutMinutes: 1 → 60s 后强制落 timed_out + AUTO_TIMEOUT 并释放并发槽）
      const tTimeout = (await srv.req('POST', '/api/automations', makeTaskPayload(ws, {
        name: '超时熔断', prompt: '[[r300:hold-ignore-interrupt:t20to]]', timeoutMinutes: 1,
      }))).json.task;
      const rToStart = (await srv.req('POST', `/api/automations/${tTimeout.id}/run`)).json.run;
      await srv.waitGateEntered('t20to');
      const rToDone = await waitRunTerminal(srv, rToStart.id, 80_000);
      assert.equal(rToDone.status, 'timed_out', `超时熔断主状态必为 timed_out，实际 ${rToDone.status}`);
      assert.equal(rToDone.phase, 'done');
      assert.equal(rToDone.errorCode, 'AUTO_TIMEOUT');

      // 验证并发槽（maxConcurrentRuns=1）已释放：立刻可以非排队执行下一个任务
      const tNext = (await srv.req('POST', '/api/automations', makeTaskPayload(ws, {
        name: '槽位验证', prompt: '[[r300:ok:slot]]',
      }))).json.task;
      const rNext = await srv.req('POST', `/api/automations/${tNext.id}/run`);
      assert.equal(rNext.status, 202);
      assert.equal(rNext.json.queued, false, '超时退出后应已释放并发槽');
      await waitRunTerminal(srv, rNext.json.run.id);
    } finally {
      await srv.stop();
    }
  });

  // ── T21 (A21): 收件箱筛选、已读/归档互斥、全已读与失败重试 ──
  await runCase('T21', '[A21] running 禁改 409、归档自动已读与互斥 409、筛选/全已读精确、retry 全状态契约', async () => {
    const srv = new IsolatedServer('t21');
    const ws = realDir(path.join(WS_ROOT, 't21-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const tOk = await createTask(srv, ws, { name: '成功任务', prompt: '[[r300:ok:s]]' });
      const tFail = await createTask(srv, ws, { name: '失败任务', prompt: '[[r300:fail]]' });
      const tHold = await createTask(srv, ws, { name: '运行任务', prompt: '[[r300:hold:t21]]' });

      const rOk = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tOk.id}/run`)).json.run.id);
      const rFail = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tFail.id}/run`)).json.run.id);
      const rHoldStart = (await srv.req('POST', `/api/automations/${tHold.id}/run`)).json.run;
      await srv.waitGateEntered('t21');

      // ① running 禁改 read/archived → 409 AUTO_RUN_ACTIVE；running 禁 retry → 409 AUTO_RUN_NOT_RETRYABLE
      assert.equal((await srv.req('PATCH', `/api/automations/runs/${rHoldStart.id}`, { read: false })).json?.code, 'AUTO_RUN_ACTIVE');
      assert.equal((await srv.req('PATCH', `/api/automations/runs/${rHoldStart.id}`, { archived: true })).json?.code, 'AUTO_RUN_ACTIVE');
      assert.equal((await srv.req('POST', `/api/automations/runs/${rHoldStart.id}/retry`)).json?.code, 'AUTO_RUN_NOT_RETRYABLE');

      // ② 归档自动置 read: true；已归档单传 read: false → 409 AUTO_RUN_ARCHIVED；双传还原未读
      const arch = await srv.req('PATCH', `/api/automations/runs/${rOk.id}`, { archived: true });
      assert.equal(arch.status, 200);
      assert.equal(arch.json.run.archived, true);
      assert.equal(arch.json.run.read, true);

      const badUnread = await srv.req('PATCH', `/api/automations/runs/${rOk.id}`, { read: false });
      assert.equal(badUnread.status, 409);
      assert.equal(badUnread.json?.code, 'AUTO_RUN_ARCHIVED');

      const archList = (await srv.req('GET', '/api/automations/runs?filter=archived')).json.runs;
      assert.deepEqual(archList.map((x) => x.id), [rOk.id]);
      const allList = (await srv.req('GET', '/api/automations/runs?filter=all')).json.runs;
      assert.equal(allList.some((x) => x.id === rOk.id), false, 'filter=all 不含已归档记录');

      const restored = await srv.req('PATCH', `/api/automations/runs/${rOk.id}`, { archived: false, read: false });
      assert.equal(restored.status, 200);
      assert.equal(restored.json.run.archived, false);
      assert.equal(restored.json.run.read, false);

      // ③ filter=unread 与 mark-all-read
      const unread1 = (await srv.req('GET', '/api/automations/runs?filter=unread')).json;
      assert.equal(unread1.runs.length, 2, 'unread 应仅含 2 条终态未读未归档记录');
      const mark = await srv.req('POST', '/api/automations/runs/mark-all-read', {});
      assert.equal(mark.status, 200);
      assert.equal(mark.json.updated, 2);
      assert.equal(mark.json.summary.unreadCount, 0);

      // ④ retry 契约：succeeded 409；failed 202(trigger=retry)；原任务已删 404
      assert.equal((await srv.req('POST', `/api/automations/runs/${rOk.id}/retry`)).json?.code, 'AUTO_RUN_NOT_RETRYABLE');

      const retryRes = await srv.req('POST', `/api/automations/runs/${rFail.id}/retry`);
      assert.equal(retryRes.status, 202);
      assert.equal(retryRes.json.run.trigger, 'retry');
      assert.equal(retryRes.json.run.scheduledFor, null);
      await waitRunTerminal(srv, retryRes.json.run.id);

      await srv.req('DELETE', `/api/automations/${tFail.id}`);
      const retryDeleted = await srv.req('POST', `/api/automations/runs/${rFail.id}/retry`);
      assert.equal(retryDeleted.status, 404);
      assert.equal(retryDeleted.json?.code, 'AUTO_TASK_NOT_FOUND');

      srv.releaseGate('t21');
      await waitRunTerminal(srv, rHoldStart.id);
    } finally {
      await srv.stop();
    }
  });

  // ── T22 (A22): 先脱敏再截断、WS 精简广播、200 条去重裁剪与 PATCH/DELETE 同步 auto_cleaned ──
  await runCase('T22', '[A22] 跨 400 边界先脱敏再截断、WS 不发 64KiB prompt、200 条去重保护 retained 与自动清理同步', async () => {
    const srv = new IsolatedServer('t22');
    const repo = createGitRepo('t22-repo', { withCommit: true });
    trustWorkspaceFiles(srv.home, repo.dir);
    await srv.start();
    const wsClient = await srv.connectWs();
    try {
      // ① 长 prompt（~24 KiB）广播不得携带 prompt 原文；结果含跨 400 边界密钥先脱敏再截断
      const hugeMarker = 'HUGE_PROMPT_BODY_SHOULD_NOT_BROADCAST_';
      const hugePrompt = `[[r300:secret-tail]] ${hugeMarker}${'P'.repeat(24000)}`;
      const tSecret = await createTask(srv, repo.dir, {
        name: '脱敏与广播测试', prompt: hugePrompt,
      });

      const createdEv = await wsClient.waitFor((m) => m.type === 'automation:task-changed' && m.taskId === tSecret.id);
      assert.ok(createdEv, '应收到 automation:task-changed 广播');
      assert.equal(Object.prototype.hasOwnProperty.call(createdEv.msg.task || {}, 'prompt'), false, 'WS 广播绝不可携带完整 prompt 字段');
      assert.ok(createdEv.raw.length < 4096, `WS 广播应为精简增量，实际长度 ${createdEv.raw.length}`);

      const rSec = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tSecret.id}/run`)).json.run.id);
      assert.equal(rSec.status, 'succeeded');
      assert.ok(typeof rSec.summary === 'string' && rSec.summary.length <= 400, `summary 长度应 <= 400，实际 ${rSec.summary?.length}`);
      const diskText = fs.readFileSync(srv.runsFile, 'utf8');
      const wsDump = wsClient.events.map((e) => e.raw).join('\n');
      for (const leak of ['SECRET11111111111111111111', 'SECRET222222222222', 'SuperSecretPass99', 'TAILSECRET999999999999', 'admin:SuperSecret']) {
        assert.equal(rSec.summary.includes(leak), false, `summary 泄露明文凭据: ${leak}`);
        assert.equal(diskText.includes(leak), false, `磁盘 runs 文件泄露明文凭据: ${leak}`);
        assert.equal(wsDump.includes(leak), false, `WS 广播泄露明文凭据: ${leak}`);
      }
      assert.ok(rSec.summary.includes('***'), '脱敏结果应包含 *** 替换标记');

      // ② PATCH / DELETE 自动清理无改动旧托管工作树时，同路径全部 retained 同步变 auto_cleaned 并释放配额
      const tAuto = (await srv.req('POST', '/api/automations', makeTaskPayload(repo.dir, {
        name: '无改动复用清理', prompt: '[[r300:wt-clean]]', executionEnv: 'worktree', sessionMode: 'reuse',
      }))).json.task;
      const ra1 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tAuto.id}/run`)).json.run.id);
      const ra2 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tAuto.id}/run`)).json.run.id);
      assert.equal(ra1.worktree?.status, 'retained', 'reuse 模式下工作树初始保留供下次复用');
      assert.equal(ra2.worktree?.status, 'retained');
      assert.equal((await srv.req('GET', '/api/automations')).json.summary.retainedWorktreeCount, 1);

      const switched = await srv.req('PATCH', `/api/automations/${tAuto.id}`, { executionEnv: 'local' });
      assert.equal(switched.status, 200);
      assert.equal(switched.json.summary.retainedWorktreeCount, 0, '自动清理后应释放 retainedWorktreeCount 配额');
      assert.equal((await srv.req('GET', `/api/automations/runs/${ra1.id}`)).json.run.worktree.status, 'auto_cleaned');
      assert.equal((await srv.req('GET', `/api/automations/runs/${ra2.id}`)).json.run.worktree.status, 'auto_cleaned');

      // ③ 200 条定量滚动裁剪：同一 reuse+worktree 物理路径 > 200 条历史仅保护最新 1 条，另 2 条独立物理路径受保护，running 不被裁
      const tShare = (await srv.req('POST', '/api/automations', makeTaskPayload(repo.dir, {
        name: '裁剪复用任务', prompt: '[[r300:wt-dirty:s.txt:c]]', executionEnv: 'worktree', sessionMode: 'reuse',
      }))).json.task;
      const tSolo1 = (await srv.req('POST', '/api/automations', makeTaskPayload(repo.dir, {
        name: '裁剪独立1', prompt: '[[r300:wt-dirty:u1.txt:c]]', executionEnv: 'worktree', sessionMode: 'new',
      }))).json.task;
      const tSolo2 = (await srv.req('POST', '/api/automations', makeTaskPayload(repo.dir, {
        name: '裁剪独立2', prompt: '[[r300:wt-dirty:u2.txt:c]]', executionEnv: 'worktree', sessionMode: 'new',
      }))).json.task;

      const rShareLatest = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tShare.id}/run`)).json.run.id);
      const rSolo1 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tSolo1.id}/run`)).json.run.id);
      const rSolo2 = await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tSolo2.id}/run`)).json.run.id);

      // 停机基于真实 retained 记录扩充 205 条同路径旧历史 + 2 条已归档最旧记录，再重启并启动 1 条 running + 1 条新完成触发裁剪
      await srv.stop();
      const docInfo = readRunsDoc(srv.runsFile);
      const extraOld = [];
      const baseMs = Date.parse(rShareLatest.startedAt) - 10_000;
      for (let i = 0; i < 205; i += 1) {
        const ts = new Date(baseMs - (205 - i) * 1000).toISOString();
        extraOld.push({
          ...rShareLatest,
          id: crypto.randomUUID(),
          startedAt: ts,
          finishedAt: ts,
          read: i < 120,
          archived: i < 60,
        });
      }
      writeRunsDoc(srv.runsFile, docInfo, [...docInfo.list, ...extraOld]);
      await srv.start();

      // 触发 1 条运行中 + 1 条完成，观察严格裁剪 ≤ 200
      const tRunKeep = (await srv.req('POST', '/api/automations', makeTaskPayload(repo.dir, {
        name: '裁剪运行保护', prompt: '[[r300:hold:t22keep]]',
      }))).json.task;
      const rKeeping = (await srv.req('POST', `/api/automations/${tRunKeep.id}/run`)).json.run;
      await srv.waitGateEntered('t22keep');
      await waitRunTerminal(srv, (await srv.req('POST', `/api/automations/${tAuto.id}/run`)).json.run.id);

      const afterTrim = readRunsDoc(srv.runsFile).list;
      assert.ok(afterTrim.length <= 200, `裁剪后记录总数应严格 <= 200，实际 ${afterTrim.length}`);
      assert.ok(afterTrim.some((x) => x.id === rKeeping.id), 'running 记录永不被淘汰');
      assert.ok(afterTrim.some((x) => x.id === rShareLatest.id), '复用路径最新 1 条 retained 记录应受保护');
      assert.ok(afterTrim.some((x) => x.id === rSolo1.id), '独立物理路径 1 的 retained 应受保护');
      assert.ok(afterTrim.some((x) => x.id === rSolo2.id), '独立物理路径 2 的 retained 应受保护');

      srv.releaseGate('t22keep');
      await waitRunTerminal(srv, rKeeping.id);
    } finally {
      wsClient.close();
      await srv.stop();
    }
  });

  // ── T23 (A23): 优雅停机、重启完整收敛与损坏文件自愈 ──
  await runCase('T23', '[A23] SIGTERM 优雅停机、重启收敛 running 为 cancelled(AUTO_SERVER_RESTARTED) 与坏文件备份自愈', async () => {
    const srv = new IsolatedServer('t23');
    const ws = realDir(path.join(WS_ROOT, 't23-ws'));
    trustWorkspaceFiles(srv.home, ws);
    await srv.start();
    try {
      const task = await createTask(srv, ws, {
        name: '重启收敛任务', prompt: '[[r300:hold:t23]]',
      });
      const rStart = (await srv.req('POST', `/api/automations/${task.id}/run`)).json.run;
      await srv.waitGateEntered('t23');

      // 优雅停机并重启
      const stopRes = await srv.restart();
      assert.equal(stopRes.exitedGracefully, true, `SIGTERM 应在 6s 内优雅退出，实际耗时 ${stopRes.elapsedMs}ms`);

      const converged = (await srv.req('GET', `/api/automations/runs/${rStart.id}`)).json.run;
      assert.equal(converged.status, 'cancelled');
      assert.equal(converged.phase, 'done');
      assert.equal(converged.errorCode, 'AUTO_SERVER_RESTARTED');
      assert.equal(converged.read, false);
      assert.ok(converged.finishedAt && typeof converged.durationMs === 'number' && converged.durationMs >= 0);

      const tAfter = (await srv.req('GET', `/api/automations/${task.id}`)).json.task;
      assert.equal(tAfter.lastRunStatus, 'cancelled', '对应任务 lastRunStatus 应同步收敛为 cancelled');
      assert.equal(fs.statSync(srv.runsFile).mode & 0o777, 0o600, 'automation-runs.json 权限应保持 0600');

      // 损坏 automations.json 后重启 → 备份原字节为 .corrupt-* 并空状态自愈
      await srv.stop();
      const badBytes = Buffer.from('{broken-json-r300-payload!!!', 'utf8');
      fs.writeFileSync(srv.automationsFile, badBytes, { mode: 0o600 });
      await srv.start();

      const healed = await srv.req('GET', '/api/automations');
      assert.equal(healed.status, 200, `损坏文件后应自愈返回 200，实际 ${healed.status}`);
      assert.deepEqual(healed.json?.tasks, []);

      const guiDir = path.join(srv.home, '.claude-gui');
      const backups = fs.readdirSync(guiDir).filter((f) => f.startsWith('automations.json.corrupt-'));
      assert.ok(backups.length >= 1, `应在 .claude-gui 下生成 .corrupt-* 备份，现有文件: ${fs.readdirSync(guiDir).join(', ')}`);
      const backupBytes = fs.readFileSync(path.join(guiDir, backups[0]));
      assert.equal(Buffer.compare(backupBytes, badBytes), 0, '备份文件应完整保留损坏前的原始字节');
    } finally {
      await srv.stop();
    }
  });

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  console.log(`\n[r300-automations check-api] ${passed} pass / ${failed} fail (total ${results.length})`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[r300-automations check-api] 未捕获致命错误:', err);
  process.exitCode = 1;
});
