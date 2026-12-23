// r302-sidebar-pin-filter 后端 HTTP / WebSocket 纯黑盒验收套件（T01–T07）
// 严格依据 .devflow/r302-sidebar-pin-filter-接口.md 对外接口契约编写，不导入任何内部模块、不 mock 内部层。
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
const WORKTREE = path.resolve(__dirname, '../../..');
const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');

const RUN_DIR = process.env.R302_RUN_DIR || fs.mkdtempSync('/private/var/tmp/cgui-r302-api-run-');
const WS_ROOT = process.env.R302_WS_ROOT || fs.mkdtempSync('/private/var/tmp/cgui-r302-api-ws-');
const FAKEBIN = process.env.R302_FAKEBIN || '';
const SBPROFILE = process.env.R302_SBPROFILE || '';
const USE_SANDBOX = process.env.R302_USE_SANDBOX === '1';
const CUPRE_URL = process.env.R302_CUPRE_URL || '';
const NOOUT_URL = process.env.R302_NOOUT_URL || '';
const PIDFILE = process.env.R302_PIDFILE || path.join(RUN_DIR, 'api-pids');

const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const usedPorts = new Set();
const activeChildren = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const encodeHash = (p) => p.replace(/[^a-zA-Z0-9-]/g, '-');

function recordPid(label, pid) {
  try { fs.appendFileSync(PIDFILE, `${label} ${pid}\n`); } catch { /* 忽略 */ }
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
  for (let p = 6720; p <= 6999; p += 1) {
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

function trustWorkspace(home, dirPath) {
  const real = fs.realpathSync(dirPath);
  const cFile = path.join(home, '.claude.json');
  let cObj = {};
  try { cObj = JSON.parse(fs.readFileSync(cFile, 'utf8')); } catch { cObj = {}; }
  if (!cObj || typeof cObj !== 'object') cObj = {};
  if (!cObj.projects || typeof cObj.projects !== 'object') cObj.projects = {};
  cObj.projects[real] = { ...(cObj.projects[real] || {}), hasTrustDialogAccepted: true };
  fs.writeFileSync(cFile, JSON.stringify(cObj, null, 2));

  const gDir = path.join(home, '.claude-gui');
  fs.mkdirSync(gDir, { recursive: true });
  const tFile = path.join(gDir, 'workspace-trust.json');
  let tObj = { trusted: [] };
  try { tObj = JSON.parse(fs.readFileSync(tFile, 'utf8')); } catch { tObj = { trusted: [] }; }
  const list = Array.isArray(tObj.trusted) ? tObj.trusted : [];
  if (!list.includes(real)) list.push(real);
  fs.writeFileSync(tFile, JSON.stringify({ ...tObj, trusted: list }, null, 2));
}

function createWorkspaceProject(home, name) {
  const wsPath = realDir(path.join(WS_ROOT, `${name}-${crypto.randomBytes(3).toString('hex')}`));
  const hash = encodeHash(wsPath);
  const pDir = path.join(home, '.claude', 'projects', hash);
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }));
  trustWorkspace(home, wsPath);
  return { wsPath, hash, pDir };
}

function seedJsonlSession(proj, { sid = crypto.randomUUID(), prompt = '测试首条消息', reply = '测试回复', model = 'claude-sonnet-4-6', ageMs = 60_000, archived = false, aiTitle = '' } = {}) {
  const tEnd = Date.now() - ageMs;
  const tsUser = new Date(tEnd - 1000).toISOString();
  const tsAsst = new Date(tEnd).toISOString();
  const lines = [
    ...(aiTitle ? [{ type: 'summary', summary: aiTitle, leafUuid: `${sid}-a1` }] : []),
    {
      type: 'system', subtype: 'init',
      cwd: proj.wsPath, sessionId: sid, version: '2.1.345',
      uuid: `${sid}-sys0`, timestamp: tsUser,
    },
    {
      isSidechain: false, userType: 'external', entrypoint: 'cli',
      cwd: proj.wsPath, sessionId: sid, version: '2.1.345', gitBranch: '',
      type: 'user', uuid: `${sid}-u0`, parentUuid: null, timestamp: tsUser,
      message: { role: 'user', content: prompt },
    },
    {
      isSidechain: false, userType: 'external', entrypoint: 'cli',
      cwd: proj.wsPath, sessionId: sid, version: '2.1.345', gitBranch: '',
      type: 'assistant', uuid: `${sid}-a1`, parentUuid: `${sid}-u0`, timestamp: tsAsst,
      message: {
        id: `msg_${sid.slice(0, 8)}`, type: 'message', role: 'assistant', model,
        content: [{ type: 'text', text: reply }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 },
      },
    },
  ];
  const file = path.join(proj.pDir, `${sid}.jsonl`);
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  const sec = tEnd / 1000;
  fs.utimesSync(file, sec, sec);
  if (archived) {
    const af = path.join(proj.pDir, `${sid}.jsonl.archived`);
    fs.writeFileSync(af, '');
    fs.utimesSync(af, sec, sec);
  }
  return { sid, file, archived };
}

function assertSanitizedErrorText(text, home, ctx) {
  const user = os.userInfo().username;
  assert.ok(!text.includes(home), `${ctx} 不得泄露隔离 HOME 路径`);
  assert.ok(!text.includes(WS_ROOT), `${ctx} 不得泄露工作区宿主机路径`);
  if (user && user.length >= 3) {
    assert.ok(!text.includes(`/Users/${user}`), `${ctx} 不得泄露宿主机用户路径`);
  }
  assert.ok(!/\bat\s+\S+\s+\(\//.test(text), `${ctx} 不得泄露内部异常堆栈`);
}

function rawHttp({ port, method = 'GET', pathname = '/', headers = {}, rawBody = undefined, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { Connection: 'close', ...headers };
    const hasHeader = (name) => Object.keys(reqHeaders).some((k) => k.toLowerCase() === name);
    let bodyBuf = null;
    if (rawBody !== undefined) {
      bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
      if (!hasHeader('content-type')) reqHeaders['Content-Type'] = 'application/json';
      if (!hasHeader('content-length') && !hasHeader('transfer-encoding')) reqHeaders['Content-Length'] = String(bodyBuf.length);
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
    if (bodyBuf !== null) req.end(bodyBuf);
    else req.end();
  });
}

async function waitFor(fn, timeoutMs = 15_000, stepMs = 80) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(stepMs);
  }
  return null;
}

class IsolatedServer {
  constructor(tag, opts = {}) {
    this.tag = tag;
    this.opts = opts;
    this.root = realDir(path.join(RUN_DIR, `inst-${tag}-${crypto.randomBytes(3).toString('hex')}`));
    this.home = realDir(path.join(this.root, 'home'));
    this.ctlDir = realDir(path.join(this.home, 'fake-claude'));
    this.port = null;
    this.child = null;
    this.logPath = path.join(this.root, 'server.log');
    fs.mkdirSync(path.join(this.home, '.claude', 'projects'), { recursive: true });
    fs.mkdirSync(path.join(this.home, '.claude-gui'), { recursive: true });

    if (opts.password) {
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync(String(opts.password), salt, 64).toString('hex');
      this.passwordConfig = { salt, hash, tunnelHostname: opts.tunnelHostname || 'tunnel.r302.example.com' };
    }
  }

  get prefsFile() {
    return path.join(this.home, '.claude-gui', 'prefs.json');
  }

  async start() {
    if (!this.port) this.port = await pickFreePort();
    if (this.passwordConfig) {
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
    });

    const logFd = fs.openSync(this.logPath, 'a');
    const child = USE_SANDBOX && SBPROFILE
      ? spawn('sandbox-exec', ['-f', SBPROFILE, process.execPath, SERVER_ENTRY], { cwd: WORKTREE, env, stdio: ['ignore', logFd, logFd] })
      : spawn(process.execPath, [SERVER_ENTRY], { cwd: WORKTREE, env, stdio: ['ignore', logFd, logFd] });
    fs.closeSync(logFd);

    this.child = child;
    activeChildren.add(child);
    recordPid(`api-${this.tag}`, child.pid);
    child.on('exit', () => activeChildren.delete(child));

    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        const tail = fs.readFileSync(this.logPath, 'utf8').slice(-2000);
        throw new Error(`隔离后端(${this.tag})启动退出 code=${child.exitCode}:\n${tail}`);
      }
      try {
        const r = await rawHttp({ port: this.port, pathname: '/api/health', timeoutMs: 2000 });
        if (r.status === 200) return;
      } catch { /* 等待就绪 */ }
      await sleep(120);
    }
    const tail = fs.readFileSync(this.logPath, 'utf8').slice(-2000);
    throw new Error(`隔离后端(${this.tag}) 25s 内未就绪:\n${tail}`);
  }

  async stop() {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
    const ok = await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
      const t = setTimeout(() => resolve(false), 5000);
      child.once('exit', () => { clearTimeout(t); resolve(true); });
    });
    if (!ok) {
      try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
      await sleep(200);
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (await canListen(this.port)) break;
      await sleep(80);
    }
  }

  async restart() {
    await this.stop();
    await this.start();
  }

  req(method, pathname, body = undefined, extraHeaders = {}) {
    const rawBody = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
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
      waitFor(pred, timeoutMs = 8000) {
        return waitFor(() => events.find((e) => pred(e.msg, e.raw)), timeoutMs, 40);
      },
      close() { try { ws.close(); } catch { /* 忽略 */ } },
    };
  }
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
  for (const c of activeChildren) {
    try { c.kill('SIGKILL'); } catch { /* 忽略 */ }
  }
});

async function main() {
  // ── T01 [类别 1 · B04 + 鉴权/CORS 脱敏] ──
  await runCase('T01', '[B04] GET/PUT /api/prefs/pinned 向后兼容、WS 广播与未鉴权 401/跨站 403 脱敏', async () => {
    const srv = new IsolatedServer('t01');
    await srv.start();
    const ws = await srv.connectWs();
    try {
      // 未传 includeMeta 或传非 "1" 值：逐字沿用既有 { projects, sessions } 结构，不带 sessionItems
      for (const qs of ['', '?includeMeta=0', '?includeMeta=true', '?includeMeta=yes']) {
        const g = await srv.req('GET', `/api/prefs/pinned${qs}`);
        assert.equal(g.status, 200, `GET /api/prefs/pinned${qs} 应返回 200，实际 ${g.status}`);
        assert.deepEqual(Object.keys(g.json || {}).sort(), ['projects', 'sessions'], `GET ${qs} 仅应包含 projects/sessions`);
        assert.deepEqual(g.json, { projects: [], sessions: [] });
      }
      assert.equal(fs.existsSync(srv.prefsFile), false, '纯只读查询不应新建 prefs.json');

      // 旧客户端不带 projectHash 置顶尚未存在的合法 UUID → 200 并广播 pinned
      const ghostUuid = crypto.randomUUID();
      const put1 = await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: ghostUuid, pinned: true });
      assert.equal(put1.status, 200, `不带 projectHash 置顶合法 UUID 应 200，实际 ${put1.status} ${put1.text}`);
      assert.deepEqual(put1.json, { ok: true, projects: [], sessions: [ghostUuid] });

      const ev1 = await ws.waitFor((m) => m.type === 'pinned' && Array.isArray(m.sessions) && m.sessions.includes(ghostUuid));
      assert.ok(ev1, 'PUT /api/prefs/pinned 应通过 /ws 广播 pinned 消息');
      assert.deepEqual(ev1.msg.projects, []);
      assert.deepEqual(ev1.msg.sessions, [ghostUuid]);

      // 幂等重复置顶同一项不重复
      const putDup = await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: ghostUuid, pinned: true });
      assert.equal(putDup.status, 200);
      assert.deepEqual(putDup.json.sessions, [ghostUuid]);

      // 取消置顶移除并广播
      const putOff = await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: ghostUuid, pinned: false });
      assert.equal(putOff.status, 200);
      assert.deepEqual(putOff.json, { ok: true, projects: [], sessions: [] });
      const evOff = await ws.waitFor((m) => m.type === 'pinned' && Array.isArray(m.sessions) && m.sessions.length === 0);
      assert.ok(evOff, '取消置顶应广播更新后的空 sessions 列表');
    } finally {
      ws.close();
      await srv.stop();
    }

    // 远程鉴权 401 与跨站/非法 Host 403 脱敏验证
    const pw = 'r302-secret-pw-7192';
    const tunnelHost = 'tunnel.r302.example.com';
    const secSrv = new IsolatedServer('t01-auth', { password: pw, tunnelHostname: tunnelHost });
    await secSrv.start();
    try {
      const anonHeaders = { Host: tunnelHost, 'CF-Ray': 'r302-ray-1', 'CF-Connecting-IP': '203.0.113.55' };
      for (const [m, p, b] of [
        ['GET', '/api/prefs/pinned?includeMeta=1', undefined],
        ['PUT', '/api/prefs/pinned', { kind: 'project', id: 'p-1', pinned: true }],
        ['GET', '/api/prefs/sidebar-view', undefined],
        ['PUT', '/api/prefs/sidebar-view', { showAutomationSessions: false }],
      ]) {
        const r = await secSrv.req(m, p, b, anonHeaders);
        assert.equal(r.status, 401, `未鉴权远程 ${m} ${p} 应返回 401，实际 ${r.status}`);
        assertSanitizedErrorText(r.text, secSrv.home, `401 ${m} ${p}`);
      }

      const badHost = await secSrv.req('GET', '/api/prefs/pinned?includeMeta=1', undefined, { Host: 'evil.example.com' });
      assert.equal(badHost.status, 403, `非法 Host 应返回 403，实际 ${badHost.status}`);
      assertSanitizedErrorText(badHost.text, secSrv.home, '403 非法 Host');

      const badOrigin = await secSrv.req('PUT', '/api/prefs/pinned', { kind: 'project', id: 'p-1', pinned: true }, { Origin: 'https://evil.example.com' });
      assert.equal(badOrigin.status, 403, `跨站 Origin 应返回 403，实际 ${badOrigin.status}`);
      assertSanitizedErrorText(badOrigin.text, secSrv.home, '403 跨站 Origin');
    } finally {
      await secSrv.stop();
    }
  });

  // ── T02 [类别 1 · B03] ──
  await runCase('T02', '[B03] GET /api/prefs/pinned?includeMeta=1 元数据回退定位、定向查询、只读无写盘、写后一致性与非法参数 400', async () => {
    const srv = new IsolatedServer('t02');
    const projA = createWorkspaceProject(srv.home, 't02-proj-a');
    const projB = createWorkspaceProject(srv.home, 't02-proj-b');
    const s1 = seedJsonlSession(projA, { prompt: 'T02 会话 S1 首条提问', aiTitle: 'T02 自动标题 S1', model: 'claude-sonnet-4-6' });
    const sArch = seedJsonlSession(projA, { prompt: 'T02 已归档会话', archived: true });
    const s2 = seedJsonlSession(projB, { prompt: 'T02 工作区 B 会话 S2', aiTitle: 'T02 自动标题 S2' });

    // 在 projA 中放一个非法符号链接会话与一个不存在 UUID
    const symSid = crypto.randomUUID();
    const externalFile = path.join(srv.root, 'outside-target.jsonl');
    fs.writeFileSync(externalFile, '{"type":"user","message":{"role":"user","content":"secret"}}\n');
    fs.symlinkSync(externalFile, path.join(projA.pDir, `${symSid}.jsonl`));
    const ghostSid = crypto.randomUUID();

    await srv.start();
    const ws = await srv.connectWs();
    try {
      // S1 不传 projectHash（关联缺失）；S2 传过期/错误 projectHash；S_ARCH/sym/ghost 置顶
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: s1.sid, pinned: true })).status, 200);
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: s2.sid, pinned: true, projectHash: 'stale-nonexistent-hash' })).status, 200);
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: sArch.sid, pinned: true, projectHash: projA.hash })).status, 200);
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: symSid, pinned: true, projectHash: projA.hash })).status, 200);
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: ghostSid, pinned: true, projectHash: projA.hash })).status, 200);

      // 纯只读检验：记录调用前 prefs.json 字节与 mtime
      const beforeBytes = fs.readFileSync(srv.prefsFile);
      const beforeMtime = fs.statSync(srv.prefsFile).mtimeMs;

      const metaRes = await srv.req('GET', '/api/prefs/pinned?includeMeta=1');
      assert.equal(metaRes.status, 200, `includeMeta=1 应返回 200，实际 ${metaRes.status} ${metaRes.text}`);
      assert.ok(Array.isArray(metaRes.json?.sessionItems), 'includeMeta=1 必须返回 sessionItems 数组');

      const items = metaRes.json.sessionItems;
      const itemIds = items.map((x) => x.sessionId);
      assert.ok(itemIds.includes(s1.sid), '缺少关联信息的 S1 应自动定位并出现在 sessionItems');
      assert.ok(itemIds.includes(s2.sid), '关联信息过期的 S2 应自动定位到 projB 并出现在 sessionItems');
      assert.ok(itemIds.includes(sArch.sid), '已归档会话 S_ARCH 应出现在 sessionItems');
      assert.ok(!itemIds.includes(ghostSid), '已不存在会话不得列入 sessionItems');
      assert.ok(!itemIds.includes(symSid), '非法符号链接会话不得列入 sessionItems');

      // 校验完整契约字段
      const itemS1 = items.find((x) => x.sessionId === s1.sid);
      const itemS2 = items.find((x) => x.sessionId === s2.sid);
      const itemArch = items.find((x) => x.sessionId === sArch.sid);
      assert.equal(itemS1.projectHash, projA.hash);
      assert.equal(itemS1.projectPath, projA.wsPath);
      assert.equal(itemS1.firstPrompt, 'T02 会话 S1 首条提问');
      assert.equal(typeof itemS1.customTitle, 'string');
      assert.equal(typeof itemS1.aiTitle, 'string');
      assert.ok(Number.isInteger(itemS1.messageCount) && itemS1.messageCount >= 2, `messageCount 应为有效正整数，实际 ${itemS1.messageCount}`);
      assert.ok(typeof itemS1.startTime === 'string' && !Number.isNaN(Date.parse(itemS1.startTime)), 'startTime 应为有效 ISO 时间');
      assert.ok(typeof itemS1.lastActivity === 'string' && !Number.isNaN(Date.parse(itemS1.lastActivity)), 'lastActivity 应为有效 ISO 时间');
      assert.equal(itemS1.model, 'claude-sonnet-4-6');
      assert.equal(itemS1.archived, false);
      assert.equal(itemS1.isAutomation, false);

      assert.equal(itemS2.projectHash, projB.hash);
      assert.equal(itemS2.projectPath, projB.wsPath);
      assert.equal(itemArch.archived, true);

      // 严禁暴露底层原始会话文件路径
      assert.ok(!metaRes.text.includes('.jsonl'), '响应体不得暴露底层 .jsonl 原始会话文件路径');
      assert.ok(!metaRes.text.includes('.claude/projects'), '响应体不得暴露底层 .claude/projects 路径');

      // 纯只读：不产生任何写盘副作用
      assert.equal(Buffer.compare(fs.readFileSync(srv.prefsFile), beforeBytes), 0, 'GET includeMeta=1 不得修改 prefs.json');
      assert.equal(fs.statSync(srv.prefsFile).mtimeMs, beforeMtime, 'GET includeMeta=1 不得触发 prefs.json 写盘');

      // 空串 projectHash= 等同全量；定向 projectHash 仅返回指定工作区
      const emptyQs = await srv.req('GET', '/api/prefs/pinned?includeMeta=1&projectHash=');
      assert.equal(emptyQs.status, 200);
      assert.equal(emptyQs.json.sessionItems.length, items.length, 'projectHash 为空串应按全量处理');

      const scopedA = await srv.req('GET', `/api/prefs/pinned?includeMeta=1&projectHash=${encodeURIComponent(projA.hash)}`);
      assert.equal(scopedA.status, 200);
      const scopedIds = scopedA.json.sessionItems.map((x) => x.sessionId);
      assert.ok(scopedIds.includes(s1.sid) && scopedIds.includes(sArch.sid), '定向查询 projA 应返回 projA 下的置顶会话');
      assert.ok(!scopedIds.includes(s2.sid), '定向查询 projA 不应包含 projB 会话');

      // 高并发查询一致 & 热查询响应及时
      const tHot = Date.now();
      const conc = await Promise.all(Array.from({ length: 5 }, () => srv.req('GET', '/api/prefs/pinned?includeMeta=1')));
      const hotElapsed = Date.now() - tHot;
      for (const r of conc) {
        assert.equal(r.status, 200);
        assert.equal(r.json.sessionItems.length, items.length);
      }
      assert.ok(hotElapsed < 3000, `5 路并发热查询耗时应合理，实际 ${hotElapsed}ms`);

      // 写后无陈旧快照：取消置顶 S1 & 删除会话 S2 后立即查询不得返回陈旧数据
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: s1.sid, pinned: false })).status, 200);
      const afterUnpin = await srv.req('GET', '/api/prefs/pinned?includeMeta=1');
      assert.ok(!afterUnpin.json.sessionItems.some((x) => x.sessionId === s1.sid), '取消置顶后立即查询不得返回陈旧 S1');

      const delS2 = await srv.req('DELETE', `/api/sessions/${s2.sid}?projectHash=${encodeURIComponent(projB.hash)}`);
      assert.equal(delS2.status, 200, `删除会话 S2 应 200，实际 ${delS2.status} ${delS2.text}`);
      const evDel = await ws.waitFor((m) => m.type === 'pinned' && Array.isArray(m.sessions) && !m.sessions.includes(s2.sid));
      assert.ok(evDel, 'DELETE 会话后应同步清除置顶并通过 /ws 广播 pinned');
      const afterDel = await srv.req('GET', '/api/prefs/pinned?includeMeta=1');
      assert.ok(!afterDel.json.sessions.includes(s2.sid), '删除会话后 sessions 中不得残留 S2');
      assert.ok(!afterDel.json.sessionItems.some((x) => x.sessionId === s2.sid), '删除会话后 sessionItems 中不得返回陈旧 S2');

      // 非法 projectHash 校验 → 400 { error }
      const badQueries = [
        '?includeMeta=1&projectHash=a&projectHash=b',
        '?includeMeta=1&projectHash=../etc',
        '?includeMeta=1&projectHash=a/b',
        '?includeMeta=1&projectHash=a%5Cb',
        '?includeMeta=1&projectHash=a%00b',
        `?includeMeta=1&projectHash=${'x'.repeat(257)}`,
        '?includeMeta=1&projectHash=__proto__',
        '?includeMeta=1&projectHash=constructor',
        '?includeMeta=1&projectHash=prototype',
      ];
      for (const q of badQueries) {
        const br = await srv.req('GET', `/api/prefs/pinned${q}`);
        assert.equal(br.status, 400, `非法查询 ${q} 应返回 400，实际 ${br.status} ${br.text}`);
        assert.ok(typeof br.json?.error === 'string' && br.json.error.length > 0, `400 ${q} 应返回非空 error 文案`);
      }
    } finally {
      ws.close();
      await srv.stop();
    }
  });

  // ── T03 [类别 2 · B05] ──
  await runCase('T03', '[B05] PUT /api/prefs/pinned 全参数校验、原型污染防护与 100 项上限/失效清理', async () => {
    const srv = new IsolatedServer('t03');
    const proj = createWorkspaceProject(srv.home, 't03-limit');
    // 预置 101 个真实存在会话用于精确验证 100 项上限与失效清理
    const realSids = Array.from({ length: 101 }, () => seedJsonlSession(proj, { prompt: 'limit-test' }).sid);
    const ghostSid = crypto.randomUUID();
    await srv.start();
    try {
      const badBodies = [
        ['数组 body', '[]'],
        ['字符串 body', '"hello"'],
        ['非法 kind', { kind: 'workspace', id: 'p1', pinned: true }],
        ['非布尔 pinned 字符串', { kind: 'project', id: 'p1', pinned: 'true' }],
        ['非布尔 pinned 数字', { kind: 'project', id: 'p1', pinned: 1 }],
        ['项目 id=__proto__', { kind: 'project', id: '__proto__', pinned: true }],
        ['项目 id=constructor', { kind: 'project', id: 'constructor', pinned: true }],
        ['项目 id=prototype', { kind: 'project', id: 'prototype', pinned: true }],
        ['项目 id 空串', { kind: 'project', id: '', pinned: true }],
        ['项目 id 257 字符', { kind: 'project', id: 'p'.repeat(257), pinned: true }],
        ['项目 id 含路径穿越', { kind: 'project', id: '../escape', pinned: true }],
        ['项目 id 含斜杠', { kind: 'project', id: 'a/b', pinned: true }],
        ['项目携带 projectHash', { kind: 'project', id: 'valid-proj', pinned: true, projectHash: proj.hash }],
        ['项目携带空 projectHash', { kind: 'project', id: 'valid-proj', pinned: true, projectHash: '' }],
        ['会话非 UUID', { kind: 'session', id: 'not-a-uuid', pinned: true }],
        ['会话非法 projectHash 穿越', { kind: 'session', id: realSids[0], pinned: true, projectHash: '../x' }],
        ['会话非法 projectHash 非字符串', { kind: 'session', id: realSids[0], pinned: true, projectHash: 12345 }],
        ['会话非法 projectHash 危险键', { kind: 'session', id: realSids[0], pinned: true, projectHash: 'constructor' }],
        ['会话 projectHash 超 256 字符', { kind: 'session', id: realSids[0], pinned: true, projectHash: 'h'.repeat(257) }],
        ['顶层 __proto__ 原型污染', '{"kind":"project","id":"ok-p","pinned":true,"__proto__":{"polluted":true}}'],
        ['深层 constructor/prototype 污染', '{"kind":"project","id":"ok-p","pinned":true,"meta":{"constructor":{"prototype":{"x":1}}}}'],
        ['数组元素含 __proto__', '{"kind":"project","id":"ok-p","pinned":true,"tags":["__proto__"]}'],
      ];
      for (const [label, body] of badBodies) {
        const r = await srv.req('PUT', '/api/prefs/pinned', body);
        assert.equal(r.status, 400, `${label} 应返回 400，实际 ${r.status} ${r.text}`);
        assert.ok(typeof r.json?.error === 'string' && r.json.error.length > 0, `${label} 应返回非空 error`);
      }

      // 确认上述非法写入全部未改变原置顶状态
      const afterBad = await srv.req('GET', '/api/prefs/pinned');
      assert.deepEqual(afterBad.json, { projects: [], sessions: [] }, '非法请求后原置顶数据必须不变');

      // 256 字符合法项目 ID 允许置顶并可取消
      const id256 = 'p'.repeat(256);
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'project', id: id256, pinned: true })).status, 200);
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'project', id: id256, pinned: false })).status, 200);

      // 工作区 100 项上限
      for (let i = 0; i < 100; i += 1) {
        const r = await srv.req('PUT', '/api/prefs/pinned', { kind: 'project', id: `proj-${i}`, pinned: true });
        assert.equal(r.status, 200, `第 ${i + 1} 个工作区置顶应 200，实际 ${r.status}`);
      }
      // 幂等重复置顶不受上限拦截
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'project', id: 'proj-0', pinned: true })).status, 200);
      // 第 101 个新工作区 → 400 PINNED_LIMIT_EXCEEDED
      const p101 = await srv.req('PUT', '/api/prefs/pinned', { kind: 'project', id: 'proj-100', pinned: true });
      assert.equal(p101.status, 400, `第 101 个工作区应返回 400，实际 ${p101.status}`);
      assert.equal(p101.json?.code, 'PINNED_LIMIT_EXCEEDED');
      // 取消置顶不受上限拦截
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'project', id: 'proj-0', pinned: false })).status, 200);

      // 会话 100 项上限 + 失效会话自动清理：先放 99 个真实会话 + 1 个已不存在 ghostSid
      for (let i = 0; i < 99; i += 1) {
        const r = await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: realSids[i], pinned: true, projectHash: proj.hash });
        assert.equal(r.status, 200, `第 ${i + 1} 个有效会话置顶应 200，实际 ${r.status}`);
      }
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: ghostSid, pinned: true, projectHash: proj.hash })).status, 200);

      // 新增第 100 个真实会话（总槽位触及 100）：应自动清理已不存在的 ghostSid 后成功 200
      const rAutoClean = await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: realSids[99], pinned: true, projectHash: proj.hash });
      assert.equal(rAutoClean.status, 200, `含失效会话时新增应自动清理并返回 200，实际 ${rAutoClean.status} ${rAutoClean.text}`);
      assert.equal(rAutoClean.json.sessions.length, 100);
      assert.ok(!rAutoClean.json.sessions.includes(ghostSid), '失效置顶会话 ghostSid 应已被自动清理');
      assert.ok(rAutoClean.json.sessions.includes(realSids[99]));

      // 此时 100 个均为真实存在会话：幂等重顶 200，第 101 个有效新会话 → 400 PINNED_LIMIT_EXCEEDED
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: realSids[0], pinned: true, projectHash: proj.hash })).status, 200);
      const s101 = await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: realSids[100], pinned: true, projectHash: proj.hash });
      assert.equal(s101.status, 400, `满 100 条有效会话时第 101 条应返回 400，实际 ${s101.status}`);
      assert.equal(s101.json?.code, 'PINNED_LIMIT_EXCEEDED');
      assert.ok(typeof s101.json?.error === 'string' && s101.json.error.includes('100'), `超限文案应含 100 说明，实际 ${s101.json?.error}`);

      // 取消置顶不受上限拦截
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: realSids[0], pinned: false })).status, 200);
    } finally {
      await srv.stop();
    }
  });

  // ── T04 [类别 2 · B06-API] ──
  await runCase('T04', '[B06-API] 目录 EACCES 权限受限时返回 accessDenied:true、不泄路径且满上限时不被误清理', async () => {
    const srv = new IsolatedServer('t04');
    const projNormal = createWorkspaceProject(srv.home, 't04-normal');
    const projDenied = createWorkspaceProject(srv.home, 't04-denied');
    const sidsNormal = Array.from({ length: 100 }, () => seedJsonlSession(projNormal, { prompt: 't04-ok' }).sid);
    const sDenied = seedJsonlSession(projDenied, { prompt: 't04-denied-secret' });

    await srv.start();
    let locked = false;
    try {
      // 先置顶 sDenied + 99 条正常会话 = 100 条
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: sDenied.sid, pinned: true, projectHash: projDenied.hash })).status, 200);
      for (let i = 0; i < 99; i += 1) {
        assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: sidsNormal[i], pinned: true, projectHash: projNormal.hash })).status, 200);
      }

      // 将 projDenied 会话目录设为 000 模拟 EACCES
      fs.chmodSync(projDenied.pDir, 0o000);
      locked = true;

      const meta = await srv.req('GET', '/api/prefs/pinned?includeMeta=1');
      assert.equal(meta.status, 200, `含 EACCES 置顶项时 includeMeta=1 应容错返回 200，实际 ${meta.status} ${meta.text}`);
      const deniedItem = (meta.json?.sessionItems || []).find((x) => x.sessionId === sDenied.sid);
      assert.ok(deniedItem, '权限受限置顶会话必须出现在 sessionItems 中，不得静默消失');
      assert.equal(deniedItem.accessDenied, true, '权限受限项必须标记 accessDenied: true');
      assert.equal(deniedItem.projectHash, projDenied.hash, '权限受限项应保留已知 projectHash');
      assert.ok(!meta.text.includes('.jsonl'), '返回体不得暴露原始 .jsonl 文件路径');

      // 满 100 项时新增第 101 项不得误清理权限受限项 sDenied
      const s101 = await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: sidsNormal[99], pinned: true, projectHash: projNormal.hash });
      assert.equal(s101.status, 400, `权限受限项不可被清理，第 101 项应 400，实际 ${s101.status}`);
      assert.equal(s101.json?.code, 'PINNED_LIMIT_EXCEEDED');
      const after = await srv.req('GET', '/api/prefs/pinned');
      assert.ok(after.json.sessions.includes(sDenied.sid), 'sDenied 必须保留在置顶列表中');
    } finally {
      if (locked) {
        try { fs.chmodSync(projDenied.pDir, 0o755); } catch { /* 忽略 */ }
      }
      await srv.stop();
    }
  });

  // ── T05 [类别 2 · B07] ──
  await runCase('T05', '[B07] 偏好文件不可读(chmod 000)与损坏 JSON 容错：PUT 返回脱敏 500 且原文件逐字节不变，GET 返回默认 200', async () => {
    const srv = new IsolatedServer('t05');
    const proj = createWorkspaceProject(srv.home, 't05-proj');
    const s = seedJsonlSession(proj, { prompt: 't05-session' });
    await srv.start();
    let locked = false;
    try {
      // 写入已知初始偏好状态
      assert.equal((await srv.req('PUT', '/api/prefs/pinned', { kind: 'session', id: s.sid, pinned: true, projectHash: proj.hash })).status, 200);
      assert.equal((await srv.req('PUT', '/api/prefs/sidebar-view', { showAutomationSessions: false })).status, 200);
      const beforeBytes = fs.readFileSync(srv.prefsFile);

      // 锁定 prefs.json 不可读
      fs.chmodSync(srv.prefsFile, 0o000);
      locked = true;

      const putPin = await srv.req('PUT', '/api/prefs/pinned', { kind: 'project', id: proj.hash, pinned: true });
      assert.equal(putPin.status, 500, `不可读时 PUT /api/prefs/pinned 应返回 500，实际 ${putPin.status} ${putPin.text}`);
      assert.equal(putPin.json?.error, '写入置顶失败，请重试');
      assertSanitizedErrorText(putPin.text, srv.home, 'PUT /api/prefs/pinned 500');

      const putView = await srv.req('PUT', '/api/prefs/sidebar-view', { showAutomationSessions: true });
      assert.equal(putView.status, 500, `不可读时 PUT /api/prefs/sidebar-view 应返回 500，实际 ${putView.status} ${putView.text}`);
      assert.equal(putView.json?.error, '写入侧栏视图偏好失败，请重试');
      assertSanitizedErrorText(putView.text, srv.home, 'PUT /api/prefs/sidebar-view 500');

      const getPin = await srv.req('GET', '/api/prefs/pinned');
      assert.equal(getPin.status, 200);
      assert.deepEqual(getPin.json, { projects: [], sessions: [] });

      const getMeta = await srv.req('GET', '/api/prefs/pinned?includeMeta=1');
      assert.equal(getMeta.status, 200);
      assert.deepEqual(getMeta.json, { projects: [], sessions: [], sessionItems: [] });

      const getView = await srv.req('GET', '/api/prefs/sidebar-view');
      assert.equal(getView.status, 200);
      assert.equal(getView.json?.showAutomationSessions, true);

      await sleep(300);
      fs.chmodSync(srv.prefsFile, 0o644);
      locked = false;
      await sleep(200);

      const afterBytes = fs.readFileSync(srv.prefsFile);
      assert.equal(Buffer.compare(afterBytes, beforeBytes), 0, '恢复可读后原偏好文件必须逐字节不变');

      // 损坏 JSON 内容时 GET 同样容错返回默认值 200
      fs.writeFileSync(srv.prefsFile, '{"pinned": [broken');
      const corruptPin = await srv.req('GET', '/api/prefs/pinned');
      assert.equal(corruptPin.status, 200);
      assert.deepEqual(corruptPin.json, { projects: [], sessions: [] });

      const corruptMeta = await srv.req('GET', '/api/prefs/pinned?includeMeta=1');
      assert.equal(corruptMeta.status, 200);
      assert.deepEqual(corruptMeta.json, { projects: [], sessions: [], sessionItems: [] });

      const corruptView = await srv.req('GET', '/api/prefs/sidebar-view');
      assert.equal(corruptView.status, 200);
      assert.equal(corruptView.json?.showAutomationSessions, true);
    } finally {
      if (locked) {
        try { fs.chmodSync(srv.prefsFile, 0o644); } catch { /* 忽略 */ }
      }
      await srv.stop();
    }
  });

  // ── T06 [类别 1/2 · B20 + 2.3] ──
  await runCase('T06', '[B20] GET/PUT /api/prefs/sidebar-view showAutomationSessions 默认值、持久化、WS 广播与非法参数/原型污染 400', async () => {
    const srv = new IsolatedServer('t06');
    await srv.start();
    const ws = await srv.connectWs();
    try {
      // 冷启动默认值
      const g0 = await srv.req('GET', '/api/prefs/sidebar-view');
      assert.equal(g0.status, 200);
      assert.deepEqual(g0.json, {
        groupMode: 'project',
        sortMode: 'recent',
        projectOrder: [],
        showAutomationSessions: true,
      });

      // 部分字段合并写入 + WS 广播全量
      const p1 = await srv.req('PUT', '/api/prefs/sidebar-view', { showAutomationSessions: false });
      assert.equal(p1.status, 200, `关闭 showAutomationSessions 应 200，实际 ${p1.status} ${p1.text}`);
      assert.equal(p1.json.showAutomationSessions, false);
      assert.equal(p1.json.groupMode, 'project');
      assert.equal(p1.json.sortMode, 'recent');

      const ev = await ws.waitFor((m) => m.type === 'sidebar-view' && m.showAutomationSessions === false);
      assert.ok(ev, 'PUT /api/prefs/sidebar-view 应广播全量 sidebar-view 事件');
      assert.equal(ev.msg.groupMode, 'project');
      assert.equal(ev.msg.sortMode, 'recent');

      // 仅改 sortMode 不得覆盖 showAutomationSessions
      const p2 = await srv.req('PUT', '/api/prefs/sidebar-view', { sortMode: 'manual' });
      assert.equal(p2.status, 200);
      assert.equal(p2.json.sortMode, 'manual');
      assert.equal(p2.json.showAutomationSessions, false);

      // 重启后持久化保留
      ws.close();
      await srv.restart();
      const gAfter = await srv.req('GET', '/api/prefs/sidebar-view');
      assert.equal(gAfter.status, 200);
      assert.equal(gAfter.json.sortMode, 'manual');
      assert.equal(gAfter.json.showAutomationSessions, false);

      // 非法参数与原型污染（含数组元素）全部 400 且原偏好不变
      const badPayloads = [
        ['showAutomationSessions 字符串', { showAutomationSessions: 'false' }, 'showAutomationSessions 必须是布尔值'],
        ['showAutomationSessions 数字', { showAutomationSessions: 0 }, 'showAutomationSessions 必须是布尔值'],
        ['showAutomationSessions null', { showAutomationSessions: null }, 'showAutomationSessions 必须是布尔值'],
        ['数组 body', '[]', null],
        ['顶层 __proto__', '{"showAutomationSessions":true,"__proto__":{"polluted":1}}', null],
        ['嵌套 constructor', '{"extra":{"constructor":{"prototype":{"x":1}}}}', null],
        ['projectOrder 数组含 __proto__', '{"projectOrder":["__proto__"]}', null],
        ['projectOrder 数组含 constructor', '{"projectOrder":["constructor"]}', null],
        ['projectOrder 数组含 prototype', '{"projectOrder":["prototype"]}', null],
      ];
      for (const [label, body, expectedErr] of badPayloads) {
        const r = await srv.req('PUT', '/api/prefs/sidebar-view', body);
        assert.equal(r.status, 400, `${label} 应返回 400，实际 ${r.status} ${r.text}`);
        if (expectedErr) {
          assert.equal(r.json?.error, expectedErr, `${label} error 文案应精确匹配`);
        } else {
          assert.ok(typeof r.json?.error === 'string' && r.json.error.length > 0);
        }
      }

      const gUnchanged = await srv.req('GET', '/api/prefs/sidebar-view');
      assert.equal(gUnchanged.json.sortMode, 'manual');
      assert.equal(gUnchanged.json.showAutomationSessions, false);

      // 旧版 prefs.json 缺失 showAutomationSessions 字段时回落 true
      const rawPrefs = JSON.parse(fs.readFileSync(srv.prefsFile, 'utf8'));
      if (rawPrefs.sidebarView) delete rawPrefs.sidebarView.showAutomationSessions;
      fs.writeFileSync(srv.prefsFile, JSON.stringify(rawPrefs, null, 2));
      const gFallback = await srv.req('GET', '/api/prefs/sidebar-view');
      assert.equal(gFallback.status, 200);
      assert.equal(gFallback.json.showAutomationSessions, true, '缺失 showAutomationSessions 时应默认回落 true');
    } finally {
      ws.close();
      await srv.stop();
    }
  });

  // ── T07 [类别 1/2 · B18-API & B19-API & 2.4] ──
  await runCase('T07', '[B18/B19-API] GET /api/projects archivedCount、sessions isAutomation、删除清理来源与目录 403 脱敏', async () => {
    const srv = new IsolatedServer('t07');
    const proj1 = createWorkspaceProject(srv.home, 't07-proj-1');
    const proj2 = createWorkspaceProject(srv.home, 't07-proj-2');
    const h1 = seedJsonlSession(proj1, { prompt: 'T07 人工活跃会话 1' });
    const h2 = seedJsonlSession(proj1, { prompt: 'T07 人工活跃会话 2' });
    const hArch = seedJsonlSession(proj1, { prompt: 'T07 人工已归档会话', archived: true });
    seedJsonlSession(proj2, { prompt: 'T07 工作区2活跃会话' });

    await srv.start();
    let lockedP2 = false;
    try {
      // 通过公开自动化 API 真实触发 1 条自动化会话 A
      const createAuto = await srv.req('POST', '/api/automations', {
        name: 'T07 自动化会话标记检验',
        prompt: '[[r302:ok:t07auto]] 输出自动化检验消息',
        cwd: proj1.wsPath,
        scheduleType: 'cron',
        cronExpr: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        enabled: false,
      });
      assert.equal(createAuto.status, 201, `创建自动化任务应 201，实际 ${createAuto.status} ${createAuto.text}`);
      const runStart = await srv.req('POST', `/api/automations/${createAuto.json.task.id}/run`);
      assert.equal(runStart.status, 202, `立即试跑应 202，实际 ${runStart.status} ${runStart.text}`);
      const runDone = await waitFor(async () => {
        const r = await srv.req('GET', `/api/automations/runs/${runStart.json.run.id}`);
        return r.status === 200 && r.json?.run?.status !== 'running' ? r.json.run : null;
      }, 20_000, 120);
      assert.ok(runDone && runDone.status === 'succeeded' && runDone.sessionId, `自动化任务应成功产出 sessionId，实际 ${JSON.stringify(runDone)}`);
      const autoSid = runDone.sessionId;

      // 1. GET /api/projects → archivedCount 准确且保留既有字段
      const projectsRes = await srv.req('GET', '/api/projects');
      assert.equal(projectsRes.status, 200);
      const list = Array.isArray(projectsRes.json) ? projectsRes.json : projectsRes.json?.projects;
      assert.ok(Array.isArray(list), 'GET /api/projects 应返回数组');
      const p1Row = list.find((p) => p.hash === proj1.hash);
      const p2Row = list.find((p) => p.hash === proj2.hash);
      assert.ok(p1Row && p2Row, 'GET /api/projects 应包含 proj1 与 proj2');
      assert.equal(p1Row.archivedCount, 1, `proj1 archivedCount 应为 1，实际 ${p1Row.archivedCount}`);
      assert.equal(p2Row.archivedCount, 0, `proj2 archivedCount 应为 0，实际 ${p2Row.archivedCount}`);
      assert.ok('lastActivity' in p1Row && 'sessionCount' in p1Row, '既有字段 lastActivity/sessionCount 应保留');

      // 2. GET /api/projects/:hash/sessions → 全量含活跃与已归档，精确返回 isAutomation
      const sessRes = await srv.req('GET', `/api/projects/${encodeURIComponent(proj1.hash)}/sessions`);
      assert.equal(sessRes.status, 200);
      const sessions = Array.isArray(sessRes.json) ? sessRes.json : sessRes.json?.sessions;
      assert.ok(Array.isArray(sessions));
      const sAuto = sessions.find((x) => x.sessionId === autoSid);
      const sH1 = sessions.find((x) => x.sessionId === h1.sid);
      const sH2 = sessions.find((x) => x.sessionId === h2.sid);
      const sHArch = sessions.find((x) => x.sessionId === hArch.sid);
      assert.ok(sAuto && sH1 && sH2 && sHArch, 'sessions 应全量返回活跃、已归档及自动化会话');
      assert.equal(sAuto.isAutomation, true, '自动化任务产出的会话 isAutomation 必须为 true');
      assert.equal(sH1.isAutomation, false, '人工活跃会话 isAutomation 必须为 false');
      assert.equal(sH2.isAutomation, false, '人工活跃会话 isAutomation 必须为 false');
      assert.equal(sHArch.isAutomation, false, '人工已归档会话 isAutomation 必须为 false');
      assert.equal(sHArch.archived, true);

      // 3. 删除自动化会话时同步清理自动化来源标识
      const delAuto = await srv.req('DELETE', `/api/sessions/${autoSid}?projectHash=${encodeURIComponent(proj1.hash)}`);
      assert.equal(delAuto.status, 200, `删除自动化会话应 200，实际 ${delAuto.status} ${delAuto.text}`);
      // 用同一 UUID 重新落盘普通人工会话，验证自动化来源标记已被清除（不再残留 isAutomation: true）
      seedJsonlSession(proj1, { sid: autoSid, prompt: '同 UUID 重建的人工会话' });
      const sessAfter = await srv.req('GET', `/api/projects/${encodeURIComponent(proj1.hash)}/sessions`);
      const listAfter = Array.isArray(sessAfter.json) ? sessAfter.json : sessAfter.json?.sessions;
      const recreated = listAfter.find((x) => x.sessionId === autoSid);
      assert.ok(recreated, '重建后的会话应可见');
      assert.equal(recreated.isAutomation, false, '删除自动化会话时必须一并清理其自动化来源标识');

      // 4. 项目目录无权限时返回既有脱敏 403
      fs.chmodSync(proj2.pDir, 0o000);
      lockedP2 = true;
      const deniedRes = await srv.req('GET', `/api/projects/${encodeURIComponent(proj2.hash)}/sessions`);
      assert.equal(deniedRes.status, 403, `目录不可读时应返回既有 403，实际 ${deniedRes.status}`);
      assertSanitizedErrorText(deniedRes.text, srv.home, '403 /api/projects/:hash/sessions');
    } finally {
      if (lockedP2) {
        try { fs.chmodSync(proj2.pDir, 0o755); } catch { /* 忽略 */ }
      }
      await srv.stop();
    }
  });

  const failed = results.filter((r) => !r.pass);
  console.log(`\n[r302-api] 完成 ${results.length} 条用例：通过 ${results.length - failed.length}，失败 ${failed.length}`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[r302-api] 未捕获异常:', err);
  process.exitCode = 1;
});
