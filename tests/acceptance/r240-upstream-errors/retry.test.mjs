// r240 B16:应用起的第三方会话的重试次数。只经后端的 HTTP 口(POST /api/chat、GET /api/chat/:pid/stream、GET /api/health);
// 命令行用真实的(不是假 claude),服务商是本文件自己起的假服务商(对所有请求回 HTTP 500 并计数)。
// 后端:sandbox-exec(拒绝一切对外连接,只放行本机 7756 / 7757),隔离家目录(HOME / USERPROFILE / CU_TEST_HOME),带 cu-preload,剥掉 ANTHROPIC_* / CLAUDE_CODE_*。
// 端口只用 7756(后端)、7757(假服务商)。家目录与工作区在系统临时目录的物理路径下,用完留着。假 Key,不连外网。
// 修复前命令行默认重试 10 次(共 11 次、约 3 分钟),所以用例超时留 300 秒。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BACKEND_PORT = 7756;
const UPSTREAM_PORT = 7757;
const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const REAL_CLAUDE = process.env.R240_CLAUDE_BIN || '/Users/wsxwj/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe';
const PROBE_PROMPT = 'R240 重试次数探针';
const CAUSE = 'R240-E-upstream-boom-93af';
const FAKE_KEY = 'sk-fake-r240-retry-0123456789abcdef';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = `http://127.0.0.1:${BACKEND_PORT}`;

function portFree(port) {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

/** 假服务商:对所有请求回 HTTP 500(带原因 CAUSE),记录每个请求。 */
async function startFakeProvider() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, at: Date.now(), isProbe: bodyText.includes(PROBE_PROMPT), stream: /"stream":true/.test(bodyText), model: (bodyText.match(/"model":"([^"]*)"/) || [])[1] });
      const body = JSON.stringify({ type: 'error', error: { type: 'api_error', message: CAUSE } });
      res.writeHead(500, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(UPSTREAM_PORT, '127.0.0.1', resolve); });
  return {
    requests,
    messageCalls: () => requests.filter((r) => r.method === 'POST' && r.url.startsWith('/v1/messages') && !r.url.includes('count_tokens') && r.isProbe).length,
    describe: () => JSON.stringify(requests.map((r) => `${r.method} ${r.url} model=${r.model} stream=${r.stream} 探针提问=${r.isProbe}`)),
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

/** 起一份全新的隔离环境(家目录 + 后端),返回句柄。userEnv:写进 .claude/settings.json env 的额外项。 */
async function startIsolatedBackend(tag, userEnv = {}) {
  assert.ok(fs.existsSync('/usr/bin/sandbox-exec'), '环境不满足:没有 /usr/bin/sandbox-exec');
  assert.ok(fs.existsSync(REAL_CLAUDE), `环境不满足:找不到真实命令行 ${REAL_CLAUDE}(可用 R240_CLAUDE_BIN 指定)`);
  assert.ok(await portFree(BACKEND_PORT), `端口 ${BACKEND_PORT} 已被占用,中止`);
  const tmpReal = fs.realpathSync(os.tmpdir());
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpReal, `r240-retry-${tag}-`)));
  const home = path.join(root, 'home');
  const workspace = path.join(home, 'ws-retry');
  const fakebin = path.join(root, 'bin');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(fakebin, { recursive: true });
  // PATH 里的 claude 指向真实命令行(转发脚本,保持真实命令行的全部行为)。
  const shim = path.join(fakebin, 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${REAL_CLAUDE}" "$@"\n`, { mode: 0o755 });
  const settingsPath = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(settingsPath, `${JSON.stringify({
    env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${UPSTREAM_PORT}`, ANTHROPIC_AUTH_TOKEN: FAKE_KEY, ANTHROPIC_MODEL: 'probe-model-1', ...userEnv },
  }, null, 2)}\n`);
  const sbPath = path.join(root, 'sandbox.sb');
  fs.writeFileSync(sbPath, [
    '(version 1)', '(allow default)', '(deny network-outbound (remote ip "*:*"))',
    `(allow network-outbound (remote ip "localhost:${BACKEND_PORT}"))`, `(allow network-outbound (remote ip "localhost:${UPSTREAM_PORT}"))`,
    '(deny process-exec (literal "/usr/bin/security"))', '',
  ].join('\n'));
  const env = {
    HOME: home, USERPROFILE: home, CU_TEST_HOME: home, PORT: String(BACKEND_PORT), CGUI_DISABLE_FILE_WATCHER: '1',
    PATH: `${fakebin}:/usr/bin:/bin:/usr/sbin:/sbin:${path.dirname(process.execPath)}`, TMPDIR: `${tmpReal}/`,
  };
  const logPath = path.join(root, 'server.log');
  const logFd = fs.openSync(logPath, 'a');
  const child = spawn('/usr/bin/sandbox-exec', ['-f', sbPath, process.execPath, '--import', path.join(WORKTREE, 'tests/unit/q8-helpers/cu-preload.mjs'), path.join(WORKTREE, 'server/index.js')], {
    cwd: root, env, stdio: ['ignore', logFd, logFd],
  });
  let health = null;
  for (let i = 0; i < 80 && !health; i++) {
    try { const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) }); if (r.ok) health = await r.json(); } catch { /* 还没起来 */ }
    if (!health) await sleep(500);
  }
  if (!health) { try { child.kill('SIGKILL'); } catch { /* */ } assert.fail(`环境不满足:后端 ${BACKEND_PORT} 起不来,日志 ${logPath}`); }
  return {
    root, home, workspace, settingsPath, logPath,
    stop: async () => {
      try { child.kill('SIGTERM'); } catch { /* */ }
      for (let i = 0; i < 20 && child.exitCode === null && child.signalCode === null; i++) await sleep(250);
      if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* */ } }
      try { fs.closeSync(logFd); } catch { /* */ }
    },
  };
}

/** 读 GET /api/chat/:pid/stream 直到 done / result 之后再收 1 秒,或超时;流被服务端提前关掉就重连(按 runId+seq 去重)。返回 { events, ended }。 */
async function readTurnStream(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const events = [];
  const seen = new Set();
  let doneAt = 0;
  while (Date.now() < deadline && !(doneAt && Date.now() - doneAt > 1000)) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1000, deadline - Date.now()));
    try {
      const r = await fetch(`${BASE}/api/chat/${encodeURIComponent(pid)}/stream`, { signal: ctrl.signal });
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const got = await Promise.race([reader.read(), sleep(300).then(() => ({ tick: true }))]);
        if (got.tick) { if (doneAt && Date.now() - doneAt > 1000) break; continue; }
        if (got.done) break;
        buf += dec.decode(got.value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
          if (!data) continue;
          try {
            const ev = JSON.parse(data);
            const key = ev.seq !== undefined ? `${ev.runId}:${ev.seq}` : null;
            if (key && seen.has(key)) continue;
            if (key) seen.add(key);
            events.push(ev);
            if ((ev.type === 'done' || ev.type === 'result') && !doneAt) doneAt = Date.now();
          } catch { /* 非 JSON */ }
        }
        if (doneAt && Date.now() - doneAt > 1000) break;
      }
    } catch { /* 超时 / 中断:下一圈判断 */ } finally { clearTimeout(timer); ctrl.abort(); }
    if (!doneAt) await sleep(500);
  }
  return { events, ended: doneAt > 0 };
}

/** 发一条消息并等这一轮结束。返回 { startStatus, events, ended, shown(事件流里所有事件的原文拼接) }。 */
async function sendOneMessage(inst) {
  const epoch = (await (await fetch(`${BASE}/api/health`)).json()).serverEpoch;
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: PROBE_PROMPT, cwd: inst.workspace, model: 'probe-model-1', permissionMode: 'default',
      promptSuggestions: false, clientTurnId: `ct${crypto.randomUUID().slice(0, 10)}`, messageUuid: crypto.randomUUID(), ...(epoch ? { serverEpoch: epoch } : {}),
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch { /* */ }
  assert.equal(res.status, 200, `POST /api/chat 应 200,实际 ${res.status} ${text.slice(0, 300)}(后端日志 ${inst.logPath})`);
  assert.ok(body && body.pid, `POST /api/chat 应返回 pid,实际 ${text.slice(0, 300)}`);
  const { events, ended } = await readTurnStream(body.pid, 280_000);
  return { events, ended, shown: events.map((e) => JSON.stringify(e)).join('\n') };
}

test('B16-1 应用起的第三方会话:服务商持续回 500,共收到 6 次(1+5),界面报错含原因,用户设置文件前后相同', { timeout: 300_000 }, async () => {
  const provider = await startFakeProvider();
  let inst = null;
  try {
    inst = await startIsolatedBackend('default');
    const before = fs.readFileSync(inst.settingsPath);
    const turn = await sendOneMessage(inst);
    await sleep(2000);
    assert.equal(turn.ended, true, `这一轮应在 280 秒内结束(事件 ${JSON.stringify(turn.events.map((e) => `${e.type}${e.subtype ? '/' + e.subtype : ''}`))};服务商请求 ${provider.describe()};后端日志 ${inst.logPath})`);
    assert.equal(provider.messageCalls(), 6, `服务商应共收到 6 次对话请求(1 次 + 重试 5 次),实际 ${provider.messageCalls()};全部请求 ${provider.describe()};事件尾部 ${turn.shown.slice(-700)}`);
    assert.ok(turn.shown.includes(CAUSE), `界面收到的报错应含原因 ${CAUSE};事件 ${turn.shown.slice(-800)}`);
    assert.equal(Buffer.compare(fs.readFileSync(inst.settingsPath), before), 0, '.claude/settings.json 前后内容应完全相同(不写设置文件)');
  } finally {
    if (inst) await inst.stop();
    await provider.close();
  }
});

test('B16-2 用户在设置文件 env 里写 CLAUDE_CODE_MAX_RETRIES 为 1:按用户的值,服务商共收到 2 次,设置文件不变', { timeout: 300_000 }, async () => {
  const provider = await startFakeProvider();
  let inst = null;
  try {
    inst = await startIsolatedBackend('user1', { CLAUDE_CODE_MAX_RETRIES: '1' });
    const before = fs.readFileSync(inst.settingsPath);
    const turn = await sendOneMessage(inst);
    await sleep(2000);
    assert.equal(turn.ended, true, `这一轮应结束(事件 ${JSON.stringify(turn.events.map((e) => `${e.type}${e.subtype ? '/' + e.subtype : ''}`))};服务商请求 ${provider.describe()};后端日志 ${inst.logPath})`);
    assert.equal(provider.messageCalls(), 2, `用户写了 1,服务商应共收到 2 次对话请求,实际 ${provider.messageCalls()};全部请求 ${provider.describe()};事件尾部 ${turn.shown.slice(-700)}`);
    assert.ok(turn.shown.includes(CAUSE), `界面收到的报错应含原因 ${CAUSE};事件 ${turn.shown.slice(-800)}`);
    assert.equal(Buffer.compare(fs.readFileSync(inst.settingsPath), before), 0, '.claude/settings.json 前后内容应完全相同');
  } finally {
    if (inst) await inst.stop();
    await provider.close();
  }
});
