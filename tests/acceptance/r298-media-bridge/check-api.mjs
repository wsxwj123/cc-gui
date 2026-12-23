import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(__dirname, '../../..');
const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
const CUPRE_URL = pathToFileURL(path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const ALLOWED_APP_IDS = new Set([
  'netease', 'qqmusic', 'kugou', 'kuwo', 'spotify', 'apple-music', 'soda', 'other', null,
]);

const ownRunDir = !process.env.R298_API_RUN_DIR;
const RUN_DIR = process.env.R298_API_RUN_DIR || fs.mkdtempSync(path.join('/private/var/tmp', 'cgui-r298-api-'));
fs.mkdirSync(RUN_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usedPorts = new Set();
const livePids = new Set();

process.on('exit', () => {
  for (const pid of livePids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
  if (ownRunDir) {
    try { fs.rmSync(RUN_DIR, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

function listenerPids(port) {
  const r = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  return String(r.stdout || '').split('\n').map((s) => Number(s.trim())).filter(Boolean);
}

function pickFreePort(start = 6740) {
  for (let p = start; p <= 6999; p += 1) {
    if (PROTECTED_PORTS.has(p) || usedPorts.has(p)) continue;
    if (listenerPids(p).length === 0) {
      usedPorts.add(p);
      return p;
    }
  }
  throw new Error('6700-6999 范围内无空闲端口');
}

function buildSandboxProfile() {
  const sbPath = path.join(RUN_DIR, 'deny-protected-ports.sb');
  if (!fs.existsSync(sbPath)) {
    const lines = ['(version 1)', '(allow default)'];
    for (const p of PROTECTED_PORTS) {
      lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
    }
    fs.writeFileSync(sbPath, `${lines.join('\n')}\n`);
  }
  const probe = spawnSync('sandbox-exec', ['-f', sbPath, '/usr/bin/true'], { stdio: 'ignore' });
  return probe.status === 0 ? sbPath : null;
}

const SANDBOX_PROFILE = buildSandboxProfile();

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)/.test(k) || /_proxy$/i.test(k)) delete env[k];
  }
  for (const k of ['CGUI_TAURI', 'HOST', 'PORT', 'TUNNEL_HOSTNAME']) delete env[k];
  return { ...env, ...extra };
}

async function waitHealthy(port, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await httpReq(port, 'GET', '/api/health', { timeoutMs: 2000 });
    if (r.status === 200) return true;
    await sleep(150);
  }
  return false;
}

async function startServer({ home, port, label, networkConfig = null }) {
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  if (networkConfig) {
    fs.writeFileSync(path.join(home, '.claude-gui', 'network.json'), JSON.stringify(networkConfig, null, 2));
  }
  const logPath = path.join(RUN_DIR, `${label}-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');
  const env = cleanEnv({
    HOME: home,
    USERPROFILE: home,
    CU_TEST_HOME: home,
    PORT: String(port),
    HOST: '127.0.0.1',
    CGUI_DISABLE_FILE_WATCHER: '1',
    NODE_OPTIONS: `--import=${CUPRE_URL}`,
  });
  const cmd = SANDBOX_PROFILE ? 'sandbox-exec' : process.execPath;
  const args = SANDBOX_PROFILE
    ? ['-f', SANDBOX_PROFILE, process.execPath, SERVER_ENTRY]
    : [SERVER_ENTRY];
  const child = spawn(cmd, args, { cwd: WORKTREE, env, stdio: ['ignore', logFd, logFd] });
  fs.closeSync(logFd);
  livePids.add(child.pid);
  child.on('exit', () => livePids.delete(child.pid));

  const ok = await waitHealthy(port, 20_000);
  if (!ok) {
    await stopServer({ child, pid: child.pid });
    const tail = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-800) : '';
    throw new Error(`隔离后端(${label}, port=${port})启动失败:\n${tail}`);
  }
  return { child, pid: child.pid, port, home, logPath };
}

async function stopServer(inst) {
  if (!inst || !inst.child) return;
  if (inst.child.exitCode === null && inst.child.signalCode === null) {
    try { inst.child.kill('SIGTERM'); } catch { /* 忽略 */ }
    const exited = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 3000);
      inst.child.once('exit', () => { clearTimeout(t); resolve(true); });
    });
    if (!exited) {
      try { inst.child.kill('SIGKILL'); } catch { /* 忽略 */ }
      await sleep(200);
    }
  }
  livePids.delete(inst.pid);
}

function httpReq(port, method, reqPath, { headers = {}, body, rawBody, timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const h = { Connection: 'close', ...headers };
    let payload = null;
    if (rawBody !== undefined) {
      payload = Buffer.from(rawBody, 'utf8');
      if (!h['Content-Type'] && !h['content-type']) h['Content-Type'] = 'application/json';
      h['Content-Length'] = String(payload.length);
    } else if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      if (!h['Content-Type'] && !h['content-type']) h['Content-Type'] = 'application/json';
      h['Content-Length'] = String(payload.length);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json, ms: Date.now() - t0, error: null });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`HTTP 超时 ${timeoutMs}ms`)));
    req.on('error', (e) => resolve({ status: null, headers: {}, text: '', json: null, ms: Date.now() - t0, error: String(e?.message || e) }));
    if (payload) req.write(payload);
    req.end();
  });
}

function assertNoCacheHeaders(r, ctx) {
  const cc = String(r.headers['cache-control'] || '').toLowerCase();
  assert.ok(cc.includes('no-store'), `${ctx} 必须携带 Cache-Control: no-store，实际: ${r.headers['cache-control']}`);
  assert.ok(cc.includes('no-cache'), `${ctx} 必须携带 Cache-Control: no-cache，实际: ${r.headers['cache-control']}`);
  assert.ok(cc.includes('must-revalidate'), `${ctx} 必须携带 Cache-Control: must-revalidate，实际: ${r.headers['cache-control']}`);
  assert.equal(String(r.headers.pragma || '').toLowerCase(), 'no-cache', `${ctx} 必须携带 Pragma: no-cache`);
}

function assertLyricsShape(json, ctx) {
  assert.ok(json && typeof json === 'object', `${ctx} 响应须为 JSON 对象`);
  assert.equal(json.ok, true, `${ctx} ok 须为 true`);
  assert.equal(typeof json.disabled, 'boolean', `${ctx} disabled 须为 boolean`);
  assert.equal(typeof json.cached, 'boolean', `${ctx} cached 须为 boolean`);
  assert.equal(typeof json.synced, 'boolean', `${ctx} synced 须为 boolean`);
  assert.equal(typeof json.instrumental, 'boolean', `${ctx} instrumental 须为 boolean`);
  assert.ok(Array.isArray(json.lines), `${ctx} lines 须为数组`);
  assert.ok(json.plainLyrics === null || typeof json.plainLyrics === 'string', `${ctx} plainLyrics 须为 string | null`);
  if (typeof json.plainLyrics === 'string') {
    assert.ok(json.plainLyrics.length <= 100000, `${ctx} plainLyrics 长度不得超过 100000`);
  }
  assert.ok(json.source === null || typeof json.source === 'string', `${ctx} source 须为 string | null`);
  assert.ok(json.lines.length <= 2000, `${ctx} lines 单首最多 2000 行`);
  let prevTime = -1;
  for (const line of json.lines) {
    assert.equal(typeof line.timeMs, 'number', `${ctx} line.timeMs 须为 number`);
    assert.ok(Number.isInteger(line.timeMs) && line.timeMs >= 0, `${ctx} line.timeMs 须为非负整数`);
    assert.ok(line.timeMs >= prevTime, `${ctx} lines 须按 timeMs 升序排列`);
    prevTime = line.timeMs;
    assert.equal(typeof line.text, 'string', `${ctx} line.text 须为 string`);
    assert.ok(line.text.trim().length > 0 && line.text.length <= 500, `${ctx} line.text 须非空且 ≤ 500 字符`);
    assert.ok(!/^\[(ti|ar|al|by|offset):/i.test(line.text), `${ctx} lines 不应保留 LRC 元数据标签: ${line.text}`);
  }
  if (json.code === 'LYRICS_UNAVAILABLE') {
    assert.equal(json.disabled, false, `${ctx} 降级态 disabled 应为 false`);
    assert.equal(json.cached, false, `${ctx} 降级态 cached 应为 false`);
    assert.equal(json.synced, false, `${ctx} 降级态 synced 应为 false`);
    assert.equal(json.instrumental, false, `${ctx} 降级态 instrumental 应为 false`);
    assert.deepEqual(json.lines, [], `${ctx} 降级态 lines 应为空数组`);
    assert.equal(json.plainLyrics, null, `${ctx} 降级态 plainLyrics 应为 null`);
    assert.equal(json.source, null, `${ctx} 降级态 source 应为 null`);
    assert.ok(typeof json.error === 'string' && json.error.length > 0, `${ctx} 降级态 error 应为非空字符串`);
  }
}

function assertStatusShape(json, ctx) {
  assert.ok(json && typeof json === 'object', `${ctx} 响应须为 JSON 对象`);
  assert.equal(json.ok, true, `${ctx} ok 须为 true`);
  assert.equal(typeof json.available, 'boolean', `${ctx} available 须为 boolean`);
  assert.equal(typeof json.playing, 'boolean', `${ctx} playing 须为 boolean`);
  for (const f of ['title', 'artist', 'album']) {
    assert.equal(typeof json[f], 'string', `${ctx} ${f} 须为 string`);
    assert.ok(json[f].length <= 300, `${ctx} ${f} 长度不得超过 300`);
    assert.ok(!/[\r\n]/.test(json[f]), `${ctx} ${f} 不得含未清洗换行`);
  }
  assert.equal(typeof json.hasTimeline, 'boolean', `${ctx} hasTimeline 须为 boolean`);
  assert.ok(Number.isInteger(json.positionMs) && json.positionMs >= 0, `${ctx} positionMs 须为非负整数`);
  assert.ok(Number.isInteger(json.durationMs) && json.durationMs >= 0, `${ctx} durationMs 须为非负整数`);
  if (!json.hasTimeline) {
    assert.equal(json.positionMs, 0, `${ctx} hasTimeline=false 时 positionMs 须为 0`);
    assert.equal(json.durationMs, 0, `${ctx} hasTimeline=false 时 durationMs 须为 0`);
  } else if (json.durationMs > 0) {
    assert.ok(json.positionMs <= json.durationMs, `${ctx} positionMs(${json.positionMs}) 须 <= durationMs(${json.durationMs})`);
  }
  assert.ok(ALLOWED_APP_IDS.has(json.appId), `${ctx} appId 不在白名单枚举内: ${json.appId}`);
  assert.equal(typeof json.appName, 'string', `${ctx} appName 须为 string`);
  assert.ok(json.appName.length <= 60, `${ctx} appName 长度不得超过 60`);
  assert.ok(!/[\x00-\x1f\x7f]/.test(json.appName), `${ctx} appName 不得含控制字符`);
  assert.ok(!/\.(exe|app)$/i.test(json.appName), `${ctx} appName 不得含 .exe/.app 尾缀: ${json.appName}`);
  if (!json.available) {
    assert.equal(json.appId, null, `${ctx} 无播放器时 appId 应为 null`);
    assert.equal(json.appName, '', `${ctx} 无播放器时 appName 应为空字符串`);
  }
  assert.equal(typeof json.canControl, 'boolean', `${ctx} canControl 须为 boolean`);
  assert.equal(json.platform, process.platform, `${ctx} platform 须与当前运行平台一致`);
  assert.ok(typeof json.updatedAt === 'number' && Number.isFinite(json.updatedAt) && json.updatedAt > 0, `${ctx} updatedAt 须为正时间戳`);
}

function openWsListener(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { handshakeTimeout: 5000 });
    const messages = [];
    const waiters = [];
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(String(data));
        messages.push(msg);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          if (waiters[i].pred(msg)) {
            const w = waiters.splice(i, 1)[0];
            clearTimeout(w.timer);
            w.resolve(msg);
          }
        }
      } catch { /* 非 JSON 消息忽略 */ }
    });
    ws.once('open', () => resolve({
      ws,
      waitFor(pred, timeoutMs = 3000) {
        const hit = messages.find(pred);
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error(`等待 WS 广播超时(${timeoutMs}ms)，已收消息: ${JSON.stringify(messages)}`)), timeoutMs);
          waiters.push({ pred, resolve: res, timer });
        });
      },
      clear() { messages.length = 0; },
      close() {
        while (waiters.length > 0) {
          const w = waiters.pop();
          clearTimeout(w.timer);
        }
        try { ws.close(); } catch { /* 忽略 */ }
      },
    }));
    ws.once('error', reject);
  });
}

const results = [];
async function runCase(id, title, fn) {
  try {
    await fn();
    results.push({ id, title, pass: true });
    console.log(`PASS ${id}: ${title}`);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    results.push({ id, title, pass: false, error: msg });
    console.error(`FAIL ${id}: ${title}\n  -> ${msg}`);
  }
}

async function main() {
  const homeA = path.join(RUN_DIR, 'home-a');
  const portA = pickFreePort(6740);
  let instA = await startServer({ home: homeA, port: portA, label: 'instA' });
  let instB = null;

  try {
    // T01 (M01)
    await runCase('T01', 'M01 首次启动 GET /api/prefs/media-lyrics 默认返回 { enabled: true } 且带防缓存头', async () => {
      const r = await httpReq(instA.port, 'GET', '/api/prefs/media-lyrics');
      assert.equal(r.status, 200, `期望 200，实际 ${r.status} ${r.text}`);
      assertNoCacheHeaders(r, 'T01');
      assert.deepEqual(r.json, { enabled: true }, '首次启动默认偏好应精确为 { enabled: true }');
    });

    // T02 (M02)
    await runCase('T02', 'M02 PUT /api/prefs/media-lyrics 持久化、WS 广播与重启保持', async () => {
      const ws = await openWsListener(instA.port);
      try {
        const waitFalse = ws.waitFor((m) => m?.type === 'media-lyrics' && m.enabled === false, 3000);
        const put1 = await httpReq(instA.port, 'PUT', '/api/prefs/media-lyrics', { body: { enabled: false } });
        assert.equal(put1.status, 200, `PUT false 期望 200，实际 ${put1.status} ${put1.text}`);
        assertNoCacheHeaders(put1, 'T02 PUT false');
        assert.deepEqual(put1.json, { ok: true, enabled: false });
        const b1 = await waitFalse;
        assert.deepEqual(b1, { type: 'media-lyrics', enabled: false }, 'WS 应广播关闭事件');

        const get1 = await httpReq(instA.port, 'GET', '/api/prefs/media-lyrics');
        assert.equal(get1.status, 200);
        assert.deepEqual(get1.json, { enabled: false });
      } finally {
        ws.close();
      }

      // 真实重启同一 HOME 的隔离后端验证持久化
      await stopServer(instA);
      instA = await startServer({ home: homeA, port: portA, label: 'instA-restart' });

      const getAfterRestart = await httpReq(instA.port, 'GET', '/api/prefs/media-lyrics');
      assert.equal(getAfterRestart.status, 200, `重启后 GET 期望 200，实际 ${getAfterRestart.status}`);
      assertNoCacheHeaders(getAfterRestart, 'T02 重启后 GET');
      assert.deepEqual(getAfterRestart.json, { enabled: false }, '重启后偏好仍须保持 false');

      const ws2 = await openWsListener(instA.port);
      try {
        const waitTrue = ws2.waitFor((m) => m?.type === 'media-lyrics' && m.enabled === true, 3000);
        const put2 = await httpReq(instA.port, 'PUT', '/api/prefs/media-lyrics', { body: { enabled: true } });
        assert.equal(put2.status, 200);
        assert.deepEqual(put2.json, { ok: true, enabled: true });
        await waitTrue;
      } finally {
        ws2.close();
      }
    });

    // T03 (M03)
    await runCase('T03', 'M03 PUT /api/prefs/media-lyrics 非法入参一律 400 INVALID_INPUT 且不改写原值', async () => {
      await httpReq(instA.port, 'PUT', '/api/prefs/media-lyrics', { body: { enabled: true } });
      const badBodies = [
        JSON.stringify({ enabled: 'false' }),
        JSON.stringify({ enabled: 'true' }),
        JSON.stringify({ enabled: 1 }),
        JSON.stringify({ enabled: 0 }),
        JSON.stringify({}),
        'null',
        '[]',
        '"false"',
      ];
      for (const rawBody of badBodies) {
        const r = await httpReq(instA.port, 'PUT', '/api/prefs/media-lyrics', { rawBody });
        assert.equal(r.status, 400, `非法体 ${rawBody} 期望 400，实际 ${r.status} ${r.text}`);
        assertNoCacheHeaders(r, `T03 ${rawBody}`);
        assert.equal(r.json?.ok, false);
        assert.equal(r.json?.code, 'INVALID_INPUT');
        assert.ok(typeof r.json?.error === 'string' && r.json.error.length > 0);
      }
      const check = await httpReq(instA.port, 'GET', '/api/prefs/media-lyrics');
      assert.equal(check.status, 200);
      assert.deepEqual(check.json, { enabled: true }, '非法写入不得改写既有偏好值');
    });

    // T04 (M04)
    await runCase('T04', 'M04 开关关闭时 /api/media/lyrics 立即短路 disabled:true 零外发且不耗限流', async () => {
      // 先在开启态尝试查询一次同曲目，随后关闭开关验证缓存同样立即失效
      await httpReq(instA.port, 'PUT', '/api/prefs/media-lyrics', { body: { enabled: true } });
      await httpReq(instA.port, 'GET', `/api/media/lyrics?title=${encodeURIComponent('晴天')}&artist=${encodeURIComponent('周杰伦')}`);

      const off = await httpReq(instA.port, 'PUT', '/api/prefs/media-lyrics', { body: { enabled: false } });
      assert.equal(off.status, 200, `关闭开关失败: ${off.status}`);

      for (let i = 0; i < 8; i += 1) {
        const r = await httpReq(instA.port, 'GET', `/api/media/lyrics?title=${encodeURIComponent('晴天')}&artist=${encodeURIComponent('周杰伦')}`);
        assert.equal(r.status, 200, `开关关闭第 ${i + 1} 次查询期望 200，实际 ${r.status} ${r.text}`);
        assertNoCacheHeaders(r, `T04 #${i + 1}`);
        assert.ok(r.ms < 500, `开关关闭应立即短路零外发，实际耗时 ${r.ms}ms`);
        assert.deepEqual(r.json, {
          ok: true,
          disabled: true,
          cached: false,
          synced: false,
          instrumental: false,
          lines: [],
          plainLyrics: null,
          source: null,
        });
      }
      await httpReq(instA.port, 'PUT', '/api/prefs/media-lyrics', { body: { enabled: true } });
    });

    // T05 (M05)
    await runCase('T05', 'M05 /api/media/lyrics 全部非法 query 400 INVALID_QUERY（不耗限流）且合法 durationMs 边界放行', async () => {
      const enabledRes = await httpReq(instA.port, 'PUT', '/api/prefs/media-lyrics', { body: { enabled: true } });
      assert.equal(enabledRes.status, 200, `前置开启开关失败: ${enabledRes.status}`);

      const invalidQueries = [
        ['缺 title', '/api/media/lyrics'],
        ['重复 title 数组', '/api/media/lyrics?title=a&title=b'],
        ['重复 artist 数组', '/api/media/lyrics?title=a&artist=x&artist=y'],
        ['嵌套对象 title[a]=b', '/api/media/lyrics?title[a]=b'],
        ['401 字符空白包裹 title', `/api/media/lyrics?title=${encodeURIComponent(`${' '.repeat(200)}a${' '.repeat(200)}`)}`],
        ['纯空格 title', '/api/media/lyrics?title=%20%20%20'],
        ['201 字符 title', `/api/media/lyrics?title=${encodeURIComponent('a'.repeat(201))}`],
        ['201 字符 artist', `/api/media/lyrics?title=ok&artist=${encodeURIComponent('b'.repeat(201))}`],
        ['201 字符 album', `/api/media/lyrics?title=ok&album=${encodeURIComponent('c'.repeat(201))}`],
        ['负 durationMs', '/api/media/lyrics?title=ok&durationMs=-1'],
        ['非数字 durationMs', '/api/media/lyrics?title=ok&durationMs=123abc'],
        ['超上限 durationMs', '/api/media/lyrics?title=ok&durationMs=999999999'],
      ];
      for (const [label, q] of invalidQueries) {
        const r = await httpReq(instA.port, 'GET', q);
        assert.equal(r.status, 400, `${label} 期望 400，实际 ${r.status} ${r.text}`);
        assertNoCacheHeaders(r, `T05 ${label}`);
        assert.equal(r.json?.ok, false, `${label} ok 应为 false`);
        assert.equal(r.json?.code, 'INVALID_QUERY', `${label} code 应为 INVALID_QUERY`);
        assert.ok(typeof r.json?.error === 'string' && r.json.error.length > 0, `${label} error 应非空`);
      }

      // 合法 durationMs 边界（省略、空串、<500ms），同曲目验证不返 400/429/500
      const baseTitle = encodeURIComponent('r298-valid-duration-edge');
      for (const [label, q] of [
        ['省略 durationMs', `/api/media/lyrics?title=${baseTitle}`],
        ['空串 durationMs=', `/api/media/lyrics?title=${baseTitle}&durationMs=`],
        ['durationMs=300', `/api/media/lyrics?title=${baseTitle}&durationMs=300`],
      ]) {
        const r = await httpReq(instA.port, 'GET', q);
        assert.equal(r.status, 200, `${label} 应合法放行返回 200，实际 ${r.status} ${r.text}`);
        assertNoCacheHeaders(r, `T05 ${label}`);
        assertLyricsShape(r.json, `T05 ${label}`);
      }
    });

    // T06 (M06)
    await runCase('T06', 'M06 /api/media/lyrics 标准曲目结构不变量、LRC 约束与命中缓存复用', async () => {
      const q = `/api/media/lyrics?title=${encodeURIComponent('晴天')}&artist=${encodeURIComponent('周杰伦')}&durationMs=269000`;
      const r1 = await httpReq(instA.port, 'GET', q, { timeoutMs: 7000 });
      assert.equal(r1.status, 200, `首次查歌词期望 200，实际 ${r1.status} ${r1.text}`);
      assertNoCacheHeaders(r1, 'T06 r1');
      assert.ok(r1.ms <= 5500, `端到端预算须在 4s 级安全返回，实际 ${r1.ms}ms`);
      assertLyricsShape(r1.json, 'T06 r1');

      if (!r1.json.code) {
        // 在线成功或在线未命中：短期内存缓存须生效
        const r2 = await httpReq(instA.port, 'GET', q, { timeoutMs: 3000 });
        assert.equal(r2.status, 200);
        assertNoCacheHeaders(r2, 'T06 r2');
        assert.equal(r2.json?.cached, true, '同曲目重复查询应命中服务端短期内存缓存 cached: true');
        assert.ok(r2.ms < 150, `缓存命中时延应极低，实际 ${r2.ms}ms`);
        assert.deepEqual(r2.json?.lines, r1.json?.lines, '缓存命中的 lines 须与首次一致');
      }
    });

    // T07 (M07)
    await runCase('T07', 'M07 /api/media/lyrics 回退查询、无结果与临时故障降级不返 500 且不污染缓存', async () => {
      const qFallback = `/api/media/lyrics?title=${encodeURIComponent('晴天')}&artist=${encodeURIComponent('周杰伦 / Jay Chou')}`;
      const rf = await httpReq(instA.port, 'GET', qFallback, { timeoutMs: 7000 });
      assert.equal(rf.status, 200, `多歌手回退查询期望 200，实际 ${rf.status} ${rf.text}`);
      assertNoCacheHeaders(rf, 'T07 fallback');
      assert.ok(rf.ms <= 5500, `回退查询总耗时应 ≤ 5.5s，实际 ${rf.ms}ms`);
      assertLyricsShape(rf.json, 'T07 fallback');

      const uniq = `r298-nonexistent-${crypto.randomBytes(6).toString('hex')}`;
      const qMiss = `/api/media/lyrics?title=${encodeURIComponent(uniq)}&artist=nobody`;
      const m1 = await httpReq(instA.port, 'GET', qMiss, { timeoutMs: 7000 });
      assert.equal(m1.status, 200, `未命中/离线降级期望 200，实际 ${m1.status} ${m1.text}`);
      assertNoCacheHeaders(m1, 'T07 miss1');
      assert.ok(m1.ms <= 5500, `未命中/降级总耗时应 ≤ 5.5s，实际 ${m1.ms}ms`);
      assertLyricsShape(m1.json, 'T07 miss1');

      const m2 = await httpReq(instA.port, 'GET', qMiss, { timeoutMs: 7000 });
      assert.equal(m2.status, 200);
      if (m1.json.code === 'LYRICS_UNAVAILABLE') {
        assert.equal(m2.json?.cached, false, '临时故障降级结果不得写入缓存');
      } else {
        assert.equal(m1.json.source, null);
        assert.equal(m2.json?.cached, true, '确定的未查到结果应命中短期缓存');
      }
    });

    // T08 (M08) — 重启实例 A 以确保干净的 10 秒 6 次限流窗口
    await runCase('T08', 'M08 /api/media/lyrics 10 秒内超过 6 次未命中缓存新查询返回 429 RATE_LIMITED，已缓存曲目豁免', async () => {
      await stopServer(instA);
      instA = await startServer({ home: homeA, port: portA, label: 'instA-rate' });
      const enableRes = await httpReq(instA.port, 'PUT', '/api/prefs/media-lyrics', { body: { enabled: true } });
      assert.equal(enableRes.status, 200, `开启开关失败: ${enableRes.status}`);

      let cachedQuery = null;
      const statuses = [];
      let rateLimitedRes = null;

      // 连续发 7 首互不相同的新曲目（串行发送确保不提前被 2 路并发打断，准确检验 10s 6 次窗口）
      for (let i = 1; i <= 7; i += 1) {
        const q = `/api/media/lyrics?title=${encodeURIComponent(`r298-rate-${i}-${crypto.randomBytes(4).toString('hex')}`)}`;
        const r = await httpReq(instA.port, 'GET', q, { timeoutMs: 7000 });
        statuses.push(r.status);
        if (i === 1 && r.status === 200 && r.json && !r.json.code) {
          cachedQuery = q;
        }
        if (r.status === 429) {
          rateLimitedRes = r;
        } else {
          assert.equal(r.status, 200, `第 ${i} 首新曲目期望 200 或 429，实际 ${r.status} ${r.text}`);
        }
      }

      assert.ok(rateLimitedRes, `10 秒内 7 首互不相同新曲目必须触发 429，实际状态序列: ${statuses.join(',')}`);
      assertNoCacheHeaders(rateLimitedRes, 'T08 429');
      assert.equal(rateLimitedRes.json?.ok, false);
      assert.equal(rateLimitedRes.json?.code, 'RATE_LIMITED');
      assert.ok(typeof rateLimitedRes.json?.retryAfterMs === 'number' && rateLimitedRes.json.retryAfterMs > 0, `retryAfterMs 须为正数，实际 ${rateLimitedRes.json?.retryAfterMs}`);
      assert.ok(typeof rateLimitedRes.json?.error === 'string' && rateLimitedRes.json.error.length > 0);

      if (cachedQuery) {
        const hit = await httpReq(instA.port, 'GET', cachedQuery);
        assert.equal(hit.status, 200, `已命中缓存曲目应豁免限流返回 200，实际 ${hit.status}`);
        assert.equal(hit.json?.cached, true);
      }
    });

    // T09 (M09)
    await runCase('T09', 'M09 GET /api/media/status 并发合并、字段不变量与 800ms / 200ms 缓存复用', async () => {
      const burst = await Promise.all(
        Array.from({ length: 5 }, () => httpReq(instA.port, 'GET', '/api/media/status', { timeoutMs: 5000 })),
      );
      for (let i = 0; i < burst.length; i += 1) {
        assert.equal(burst[i].status, 200, `并发第 ${i + 1} 次期望 200，实际 ${burst[i].status} ${burst[i].text}`);
        assertNoCacheHeaders(burst[i], `T09 burst #${i + 1}`);
        assertStatusShape(burst[i].json, `T09 burst #${i + 1}`);
      }
      const baseUpdatedAt = burst[0].json.updatedAt;
      for (let i = 1; i < burst.length; i += 1) {
        assert.equal(burst[i].json.updatedAt, baseUpdatedAt, '并发同时请求应合并单次探测并返回相同 updatedAt');
      }

      // 200ms 保护期内发常规请求与 ?refresh=1 均复用缓存
      const fastRegular = await httpReq(instA.port, 'GET', '/api/media/status');
      const fastRefresh = await httpReq(instA.port, 'GET', '/api/media/status?refresh=1');
      assert.equal(fastRegular.status, 200);
      assert.equal(fastRefresh.status, 200);
      assertNoCacheHeaders(fastRefresh, 'T09 refresh=1');
      assert.equal(fastRegular.json.updatedAt, baseUpdatedAt, '800ms 内常规请求应复用缓存 updatedAt');
      assert.equal(fastRefresh.json.updatedAt, baseUpdatedAt, '200ms 保护期内 ?refresh=1 应复用缓存 updatedAt');
      assert.ok(fastRegular.ms < 100, `缓存命中耗时应极短，实际 ${fastRegular.ms}ms`);
    });

    // T10 (M10)
    await runCase('T10', 'M10 POST /api/media/control 非法 action 一律 400 INVALID_ACTION 且不消耗节流额度', async () => {
      await sleep(250);
      const badPayloads = [
        JSON.stringify({ action: 'stop' }),
        JSON.stringify({ action: 'PLAY' }),
        JSON.stringify({ action: '' }),
        JSON.stringify({ action: ' toggle ' }),
        JSON.stringify({ action: 'toggle; rm -rf' }),
        JSON.stringify({}),
        'null',
        '[]',
        '"toggle"',
      ];
      for (const rawBody of badPayloads) {
        const r = await httpReq(instA.port, 'POST', '/api/media/control', { rawBody });
        assert.equal(r.status, 400, `非法体 ${rawBody} 期望 400，实际 ${r.status} ${r.text}`);
        assertNoCacheHeaders(r, `T10 ${rawBody}`);
        assert.equal(r.json?.ok, false);
        assert.equal(r.json?.code, 'INVALID_ACTION');
        assert.ok(typeof r.json?.error === 'string' && r.json.error.length > 0);
      }

      // 紧接 50ms 内发合法请求，断言不被 429 节流（验证 400 未消耗节流额度）
      const stBefore = await httpReq(instA.port, 'GET', '/api/media/status');
      const rOk = await httpReq(instA.port, 'POST', '/api/media/control', { body: { action: 'pause' } });
      assert.notEqual(rOk.status, 429, '连续 400 非法请求后，首次合法控制不得被 429 节流');
      assert.ok(rOk.status === 200 || rOk.status === 502, `合法控制期望 200 或 502，实际 ${rOk.status} ${rOk.text}`);
      assertNoCacheHeaders(rOk, 'T10 合法控制');
      // 若本机原在播放中且被 pause 改变了状态，恢复播放以免打扰用户
      if (stBefore.status === 200 && stBefore.json?.available && rOk.json?.executed) {
        await sleep(260);
        const stNow = await httpReq(instA.port, 'GET', '/api/media/status?refresh=1');
        if (stNow.status === 200 && stNow.json?.playing !== stBefore.json.playing) {
          await httpReq(instA.port, 'POST', '/api/media/control', { body: { action: stBefore.json.playing ? 'play' : 'pause' } });
        }
      }
    });

    // T11 (M11)
    await runCase('T11', 'M11 POST /api/media/control 50ms 连发第 2 次 429（不续期）、无播放器降级不拉起应用', async () => {
      await sleep(260);
      const st0 = await httpReq(instA.port, 'GET', '/api/media/status?refresh=1');
      assert.equal(st0.status, 200, `前置获取状态失败: ${st0.status}`);
      const wasAvailable = Boolean(st0.json?.available);
      const wasPlaying = Boolean(st0.json?.playing);

      const tStart = Date.now();
      const [c1, c2] = await Promise.all([
        httpReq(instA.port, 'POST', '/api/media/control', { body: { action: 'pause' } }),
        sleep(15).then(() => httpReq(instA.port, 'POST', '/api/media/control', { body: { action: 'pause' } })),
      ]);

      assert.ok(c1.status === 200 || c1.status === 502, `第 1 次控制期望 200/502，实际 ${c1.status} ${c1.text}`);
      assertNoCacheHeaders(c1, 'T11 c1');
      assert.equal(c2.status, 429, `50ms 内第 2 次连发必须返回 429，实际 ${c2.status} ${c2.text}`);
      assertNoCacheHeaders(c2, 'T11 c2');
      assert.equal(c2.json?.ok, false);
      assert.equal(c2.json?.code, 'RATE_LIMITED');
      assert.ok(typeof c2.json?.retryAfterMs === 'number' && c2.json.retryAfterMs > 0);

      if (!wasAvailable) {
        assert.equal(c1.status, 200);
        assert.equal(c1.json?.ok, false);
        assert.equal(c1.json?.code, 'MEDIA_UNAVAILABLE');
        assert.equal(c1.json?.action, 'pause');
        assert.equal(c1.json?.executed, false);
        const stCheck = await httpReq(instA.port, 'GET', '/api/media/status?refresh=1');
        assert.equal(stCheck.json?.available, false, '无播放器时执行控制严禁意外拉起系统音乐应用');
      } else if (c1.status === 200 && c1.json?.ok === true) {
        assert.equal(c1.json.executed, true);
        const stAfter = await httpReq(instA.port, 'GET', '/api/media/status');
        assert.equal(stAfter.status, 200);
        assert.ok(stAfter.json.updatedAt >= st0.json.updatedAt, '控制成功后状态缓存应失效并刷新 updatedAt');
      }

      // 校验 429 被拒不顺延原 200ms 冷却时间：在 t+120ms 再发仍 429，等到 t+260ms（距第 3 次不足 200ms）应恢复受理
      const waitTo120 = Math.max(0, 120 - (Date.now() - tStart));
      if (waitTo120 > 0) await sleep(waitTo120);
      if (Date.now() - tStart < 180) {
        const c3 = await httpReq(instA.port, 'POST', '/api/media/control', { body: { action: 'pause' } });
        assert.equal(c3.status, 429, `原窗口内第 3 次仍应 429，实际 ${c3.status}`);
      }
      const waitTo260 = Math.max(0, 260 - (Date.now() - tStart));
      if (waitTo260 > 0) await sleep(waitTo260);
      const c4 = await httpReq(instA.port, 'POST', '/api/media/control', { body: { action: 'pause' } });
      assert.notEqual(c4.status, 429, `429 不应顺延冷却，满 260ms 后第 4 次应受理而非 429，实际 ${c4.status} ${c4.text}`);

      // 若测试前本机在播/停状态被改变，恢复原状
      if (wasAvailable) {
        await sleep(260);
        const stEnd = await httpReq(instA.port, 'GET', '/api/media/status?refresh=1');
        if (stEnd.status === 200 && stEnd.json?.playing !== wasPlaying) {
          await httpReq(instA.port, 'POST', '/api/media/control', { body: { action: wasPlaying ? 'play' : 'pause' } });
        }
      }
    });

    // T12 (M12)
    await runCase('T12', 'M12 POST /api/media/open 非法 app 400 INVALID_APP（不耗节流），合法枚举 100ms 连发第 2 次 429', async () => {
      const badApps = [
        JSON.stringify({ app: 'calc' }),
        JSON.stringify({ app: '' }),
        JSON.stringify({ app: 'NETEASE' }),
        JSON.stringify({ app: 'netease && open /' }),
        JSON.stringify({}),
        'null',
        '[]',
      ];
      for (const rawBody of badApps) {
        const r = await httpReq(instA.port, 'POST', '/api/media/open', { rawBody });
        assert.equal(r.status, 400, `非法体 ${rawBody} 期望 400，实际 ${r.status} ${r.text}`);
        assertNoCacheHeaders(r, `T12 ${rawBody}`);
        assert.equal(r.json?.ok, false);
        assert.equal(r.json?.code, 'INVALID_APP');
        assert.ok(typeof r.json?.error === 'string' && r.json.error.length > 0);
      }

      // 使用极少在 macOS 安装的白名单应用 kuwo 避免弹窗干扰；无论是否安装均校验合法契约 + 连发 429
      const [o1, o2] = await Promise.all([
        httpReq(instA.port, 'POST', '/api/media/open', { body: { app: 'kuwo' } }),
        sleep(25).then(() => httpReq(instA.port, 'POST', '/api/media/open', { body: { app: 'kuwo' } })),
      ]);
      assert.notEqual(o1.status, 429, '前面非法 400 不应消耗节流额度');
      assert.ok(o1.status === 200 || o1.status === 502, `合法 open 期望 200/502，实际 ${o1.status} ${o1.text}`);
      assertNoCacheHeaders(o1, 'T12 o1');
      if (o1.status === 200) {
        if (o1.json?.ok) {
          assert.equal(o1.json.opened, true);
          assert.equal(o1.json.app, 'kuwo');
        } else {
          assert.equal(o1.json?.code, 'APP_NOT_FOUND');
          assert.equal(o1.json?.opened, false);
          assert.equal(o1.json?.app, 'kuwo');
        }
      } else {
        assert.equal(o1.json?.code, 'OPEN_FAILED');
        assert.equal(o1.json?.opened, false);
      }

      assert.equal(o2.status, 429, `100ms 内连发第 2 次必须返回 429，实际 ${o2.status} ${o2.text}`);
      assertNoCacheHeaders(o2, 'T12 o2');
      assert.equal(o2.json?.ok, false);
      assert.equal(o2.json?.code, 'RATE_LIMITED');
      assert.ok(typeof o2.json?.retryAfterMs === 'number' && o2.json.retryAfterMs > 0);
    });

    // T13 (M13) — 带远程密码与隧道域名的隔离实例 B
    await runCase('T13', 'M13 远程访问未鉴权一律 401、跨站 Origin/Sec-Fetch-Site 一律 403、登录后合法 Cookie 放行', async () => {
      const homeB = path.join(RUN_DIR, 'home-b');
      const portB = pickFreePort(6760);
      const pw = 'r298-test-pass-8899';
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
      const tunnelHost = 'tunnel.example.com';

      instB = await startServer({
        home: homeB,
        port: portB,
        label: 'instB-auth',
        networkConfig: { host: '127.0.0.1', port: portB, tunnelHostname: tunnelHost, passwordHash: { salt, hash } },
      });

      const remoteHeaders = {
        Host: tunnelHost,
        'CF-Ray': 'r298-ray-001',
        'CF-Connecting-IP': '203.0.113.42',
      };
      const endpoints = [
        ['GET', '/api/media/status', undefined],
        ['POST', '/api/media/control', { action: 'stop' }],
        ['POST', '/api/media/open', { app: 'calc' }],
        ['GET', '/api/media/lyrics?title=test', undefined],
        ['GET', '/api/prefs/media-lyrics', undefined],
        ['PUT', '/api/prefs/media-lyrics', { enabled: true }],
      ];

      // 1) 未带登录 Cookie 的远程访问一律 401
      for (const [method, ep, body] of endpoints) {
        const r = await httpReq(instB.port, method, ep, { headers: remoteHeaders, body });
        assert.equal(r.status, 401, `远程未鉴权 ${method} ${ep} 期望 401，实际 ${r.status} ${r.text}`);
        assert.equal(r.json?.error, 'unauthorized', `${method} ${ep} error 应为 unauthorized`);
      }

      // 2) 跨站 Origin 与 Sec-Fetch-Site: cross-site 一律 403
      for (const [method, ep, body] of endpoints) {
        const rOrigin = await httpReq(instB.port, method, ep, { headers: { Origin: 'https://evil.example' }, body });
        assert.equal(rOrigin.status, 403, `跨站 Origin ${method} ${ep} 期望 403，实际 ${rOrigin.status} ${rOrigin.text}`);
        const rSfs = await httpReq(instB.port, method, ep, { headers: { 'Sec-Fetch-Site': 'cross-site' }, body });
        assert.equal(rSfs.status, 403, `跨站 Sec-Fetch-Site ${method} ${ep} 期望 403，实际 ${rSfs.status} ${rSfs.text}`);
      }

      // 3) 登录后携带合法 Cookie 放行且各新增路由真实可达（非 404）
      const loginRes = await httpReq(instB.port, 'POST', '/api/login', {
        headers: remoteHeaders,
        body: { password: pw },
      });
      assert.equal(loginRes.status, 200, `远程登录失败: ${loginRes.status} ${loginRes.text}`);
      const setCookies = loginRes.headers['set-cookie'] || [];
      const tokenLine = setCookies.find((c) => c.startsWith('cgui_token=')) || '';
      const token = (tokenLine.match(/cgui_token=([^;]+)/) || [])[1];
      assert.ok(token, '登录应签发 cgui_token Cookie');

      const authedHeaders = { ...remoteHeaders, Cookie: `cgui_token=${token}` };
      const rPrefs = await httpReq(instB.port, 'GET', '/api/prefs/media-lyrics', { headers: authedHeaders });
      assert.equal(rPrefs.status, 200, `登录后 GET /api/prefs/media-lyrics 期望 200，实际 ${rPrefs.status} ${rPrefs.text}`);
      const rStatus = await httpReq(instB.port, 'GET', '/api/media/status', { headers: authedHeaders });
      assert.equal(rStatus.status, 200, `登录后 GET /api/media/status 期望 200，实际 ${rStatus.status} ${rStatus.text}`);
      const rCtrlBad = await httpReq(instB.port, 'POST', '/api/media/control', { headers: authedHeaders, body: { action: 'stop' } });
      assert.equal(rCtrlBad.status, 400, `登录后非法 control 期望 400(证明路由存在且鉴权放行)，实际 ${rCtrlBad.status}`);
      const rOpenBad = await httpReq(instB.port, 'POST', '/api/media/open', { headers: authedHeaders, body: { app: 'calc' } });
      assert.equal(rOpenBad.status, 400, `登录后非法 open 期望 400(证明路由存在且鉴权放行)，实际 ${rOpenBad.status}`);
      const rLyrBad = await httpReq(instB.port, 'GET', '/api/media/lyrics', { headers: authedHeaders });
      assert.equal(rLyrBad.status, 400, `登录后非法 lyrics 期望 400(证明路由存在且鉴权放行)，实际 ${rLyrBad.status}`);
    });
  } finally {
    await stopServer(instB);
    await stopServer(instA);
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  console.log(`\n=== r298 check-api summary: ${passed}/${results.length} passed, ${failed} failed ===`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
