// r309 验收测试：两路本地代理（openai-proxy / anthropic-proxy）响应头超时放宽至 300s、
// 环境变量覆写（100..300000ms）、清晰超时文案与相邻回归。只通过对外公开接口与 HTTP 口调用。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const PROXY_ENV_KEYS = [
  'http_proxy',
  'https_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'all_proxy',
  'NODE_USE_ENV_PROXY',
];
for (const key of PROXY_ENV_KEYS) delete process.env[key];

const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'cc-gui-r309-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

const oaMod = await import(new URL('../../../server/services/openai-proxy.js', import.meta.url).href);
const anMod = await import(new URL('../../../server/services/anthropic-proxy.js', import.meta.url).href);

const MODEL = 'r309-test-model';
const OA_KEY = 'sk-fake-r309-openai-0123456789abcdef';
const AN_KEY = 'tok-fake-r309-anthropic-0123456789abcdef';
const SSE = 'text/event-stream; charset=utf-8';
const ENV_KEY = 'CGUI_UPSTREAM_HEADERS_TIMEOUT_MS';

function createFakeUpstream() {
  let handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); };
  const requests = [];
  const sockets = new Set();
  const srv = http.createServer((req, res) => {
    const rec = { method: req.method, url: req.url, receivedAt: Date.now(), closedAt: null };
    requests.push(rec);
    const onClose = () => { if (rec.closedAt === null) rec.closedAt = Date.now(); };
    const sock = req.socket;
    res.on('close', () => { if (!res.writableEnded) onClose(); });
    sock?.on('close', onClose);
    res.once('finish', () => { sock?.off('close', onClose); });
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      rec.body = body;
      handler(req, res, rec);
    });
  });
  srv.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        port,
        requests,
        set(fn) { handler = fn; requests.length = 0; },
        clear() { requests.length = 0; },
        closeAllSockets() { for (const s of sockets) { try { s.destroy(); } catch {} } },
        close() {
          for (const s of sockets) { try { s.destroy(); } catch {} }
          return new Promise((r) => srv.close(() => r()));
        },
      });
    });
  });
}

async function getDeadPort() {
  const s = http.createServer();
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

async function withTimeoutEnv(value, fn) {
  const prev = process.env[ENV_KEY];
  if (value === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = String(value);
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = prev;
  }
}

async function postMessages(port, { stream = false, waitMs = 3000 } = {}) {
  const t0 = Date.now();
  let resp;
  try {
    resp = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'sk-r309-client',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 64,
        stream,
        messages: [{ role: 'user', content: 'hello' }],
      }),
      signal: AbortSignal.timeout(waitMs),
    });
  } catch (err) {
    return { timedOutByClient: true, elapsedMs: Date.now() - t0, err };
  }
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return {
    timedOutByClient: false,
    elapsedMs: Date.now() - t0,
    status: resp.status,
    retryHeader: resp.headers.get('x-should-retry'),
    text,
    json,
  };
}

async function waitClosed(rec, maxMs = 1500) {
  const deadline = Date.now() + maxMs;
  while (rec.closedAt === null && Date.now() < deadline) await sleep(30);
  return rec.closedAt;
}

const oaUp = await createFakeUpstream();
const anUp = await createFakeUpstream();
const oaPort = Number(await oaMod.startOpenAIProxy(0));
const anPort = Number(await anMod.startAnthropicProxy(0));
assert.ok(oaPort > 0, `openai-proxy 应成功绑定临时端口，实际 ${oaPort}`);
assert.ok(anPort > 0, `anthropic-proxy 应成功绑定临时端口，实际 ${anPort}`);

const useOaUp = (baseURL = `http://127.0.0.1:${oaUp.port}/v1`) => oaMod.setOpenAIUpstream({
  baseURL,
  apiKey: OA_KEY,
  model: MODEL,
});
const useAnUp = (baseURL = `http://127.0.0.1:${anUp.port}`) => anMod.setAnthropicUpstream({
  baseURL,
  authToken: AN_KEY,
  model: MODEL,
});

test.after(async () => {
  try {
    await Promise.allSettled([
      Promise.resolve().then(() => oaMod.stopOpenAIProxy?.()),
      Promise.resolve().then(() => anMod.stopAnthropicProxy?.()),
      Promise.resolve().then(() => oaUp.close()),
      Promise.resolve().then(() => anUp.close()),
    ]);
  } finally {
    try {
      rmSync(tmpHome, { recursive: true, force: true });
    } catch {
      // Windows 偶发 EBUSY/EPERM，避免清理报错中断收尾
    }
  }
});

test('T1 [复现] openai-proxy 响应头超时返回 502 + x-should-retry:false + 清晰超时文案并断开上游', async () => {
  useOaUp();
  await withTimeoutEnv('250', async () => {
    for (const stream of [true, false]) {
      oaUp.set(() => { /* 挂起不吐响应头 */ });
      const reqStart = Date.now();
      const r = await postMessages(oaPort, { stream, waitMs: 2500 });
      assert.equal(
        r.timedOutByClient,
        false,
        `stream=${stream}: 代理未按 CGUI_UPSTREAM_HEADERS_TIMEOUT_MS=250 超时返回（等待 ${r.elapsedMs}ms 被测试侧放弃）`,
      );
      assert.equal(r.status, 502, `stream=${stream}: 应返回 502，实际 ${r.status}，体=${r.text}`);
      assert.equal(r.retryHeader, 'false', `stream=${stream}: 响应头超时必须带 x-should-retry:false`);
      assert.equal(r.json?.type, 'error', `stream=${stream}: 应返回标准 error 对象`);
      assert.equal(r.json?.error?.type, 'api_error', `stream=${stream}: error.type 应为 api_error`);
      const msg = String(r.json?.error?.message || '');
      assert.equal(
        msg,
        'upstream fetch failed: upstream headers timeout (250ms)',
        `stream=${stream}: 超时文案应明确标示响应头超时与时长，实际 ${JSON.stringify(msg)}`,
      );
      assert.ok(!msg.includes('This operation was aborted'), `stream=${stream}: 不应透出模糊的 This operation was aborted`);
      assert.equal(oaUp.requests.length, 1, `stream=${stream}: 响应头超时不应触发二次 auth-probe 探测`);
      const closedAt = await waitClosed(oaUp.requests[0], 1500);
      assert.ok(closedAt !== null, `stream=${stream}: 超时后发往上游的连接应被关闭`);
      const closeDelayMs = closedAt - reqStart;
      assert.ok(
        closedAt >= reqStart && closeDelayMs >= 200 && closeDelayMs <= 2000,
        `stream=${stream}: 上游连接应在响应头超时（250ms）附近关闭，实际 ${closeDelayMs}ms`,
      );
      oaUp.closeAllSockets();
    }
  });
});

test('T2 [复现] anthropic-proxy 响应头超时返回 502 + x-should-retry:false + 清晰超时文案并断开上游', async () => {
  useAnUp();
  await withTimeoutEnv('250', async () => {
    for (const stream of [true, false]) {
      anUp.set(() => { /* 挂起不吐响应头 */ });
      const reqStart = Date.now();
      const r = await postMessages(anPort, { stream, waitMs: 2500 });
      assert.equal(
        r.timedOutByClient,
        false,
        `stream=${stream}: 代理未按 CGUI_UPSTREAM_HEADERS_TIMEOUT_MS=250 超时返回（等待 ${r.elapsedMs}ms 被测试侧放弃）`,
      );
      assert.equal(r.status, 502, `stream=${stream}: 应返回 502，实际 ${r.status}，体=${r.text}`);
      assert.equal(r.retryHeader, 'false', `stream=${stream}: 响应头超时必须带 x-should-retry:false`);
      assert.equal(r.json?.type, 'error');
      assert.equal(r.json?.error?.type, 'api_error');
      const msg = String(r.json?.error?.message || '');
      assert.equal(
        msg,
        'upstream fetch failed: upstream headers timeout (250ms)',
        `stream=${stream}: 超时文案应明确标示响应头超时与时长，实际 ${JSON.stringify(msg)}`,
      );
      assert.ok(!msg.includes('This operation was aborted'));
      assert.equal(anUp.requests.length, 1, `stream=${stream}: 响应头超时不应触发二次 auth-probe 探测`);
      const closedAt = await waitClosed(anUp.requests[0], 1500);
      assert.ok(closedAt !== null, `stream=${stream}: 超时后发往上游的连接应被关闭`);
      const closeDelayMs = closedAt - reqStart;
      assert.ok(
        closedAt >= reqStart && closeDelayMs >= 200 && closeDelayMs <= 2000,
        `stream=${stream}: 上游连接应在响应头超时（250ms）附近关闭，实际 ${closeDelayMs}ms`,
      );
      anUp.closeAllSockets();
    }
    // 非 /v1/messages 端点（如 GET /v1/models）同样遵循该响应头超时契约
    anUp.set(() => { /* 挂起不吐响应头 */ });
    const getStart = Date.now();
    const resp = await fetch(`http://127.0.0.1:${anPort}/v1/models`, {
      method: 'GET',
      headers: { 'x-api-key': 'sk-r309-client', 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(2500),
    });
    const j = await resp.json();
    assert.equal(resp.status, 502, 'GET /v1/models 超时应回 502');
    assert.equal(resp.headers.get('x-should-retry'), 'false', 'GET /v1/models 超时应带 x-should-retry:false');
    assert.equal(j?.error?.message, 'upstream fetch failed: upstream headers timeout (250ms)');
    assert.equal(anUp.requests.length, 1, 'GET /v1/models 响应头超时不应触发二次探测');
    const getClosedAt = await waitClosed(anUp.requests[0], 1500);
    assert.ok(getClosedAt !== null, 'GET /v1/models 超时后发往上游的连接应被关闭');
    const getCloseDelayMs = getClosedAt - getStart;
    assert.ok(
      getClosedAt >= getStart && getCloseDelayMs >= 200 && getCloseDelayMs <= 2000,
      `GET /v1/models 上游连接应在响应头超时（250ms）附近关闭，实际 ${getCloseDelayMs}ms`,
    );
    anUp.closeAllSockets();
  });
});

test('T3 [复现/契约] 默认响应头超时提升为 300000ms、非法 env 安全回落，且收到响应头后不切断长流式正文', async () => {
  // 1. 公开默认常量与解析函数校验（两路代理一致）
  for (const [name, mod] of [['openai-proxy', oaMod], ['anthropic-proxy', anMod]]) {
    assert.equal(mod.DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, 300000, `${name}: 默认超时应提升至 300000ms (300s)`);
    assert.equal(typeof mod.resolveUpstreamHeadersTimeoutMs, 'function', `${name}: 应导出 resolveUpstreamHeadersTimeoutMs`);
    await withTimeoutEnv(undefined, () => {
      assert.equal(mod.resolveUpstreamHeadersTimeoutMs(), 300000, `${name}: 未设 env 时应返回 300000`);
    });
    for (const bad of ['', '   ', '0', '-100', '50', '99', '300001', '9999999999', 'abc', '120.5', '1000ms']) {
      await withTimeoutEnv(bad, () => {
        assert.equal(
          mod.resolveUpstreamHeadersTimeoutMs(),
          300000,
          `${name}: 非法 env=${JSON.stringify(bad)} 应回落默认 300000`,
        );
      });
    }
    for (const [raw, want] of [['100', 100], ['1000', 1000], [' 180000 ', 180000], ['300000', 300000]]) {
      await withTimeoutEnv(raw, () => {
        assert.equal(mod.resolveUpstreamHeadersTimeoutMs(), want, `${name}: 合法 env=${JSON.stringify(raw)} 应返回 ${want}`);
      });
    }
  }

  // 2. 整秒超时文案格式化为 Xs（如 1s）
  useOaUp();
  await withTimeoutEnv('1000', async () => {
    oaUp.set(() => {});
    const r = await postMessages(oaPort, { stream: false, waitMs: 3000 });
    assert.equal(r.timedOutByClient, false, '1000ms 应在 3s 内触发超时');
    assert.equal(r.status, 502);
    assert.equal(r.json?.error?.message, 'upstream fetch failed: upstream headers timeout (1s)');
    oaUp.closeAllSockets();
  });

  // 3. 收到响应头后立即 clearTimeout：流式正文持续时间（550ms）大于响应头超时（300ms）仍完整返回 200
  useOaUp();
  useAnUp();
  await withTimeoutEnv('300', async () => {
    oaUp.set(async (_req, res) => {
      await sleep(80);
      res.writeHead(200, { 'content-type': SSE });
      res.write(`data: ${JSON.stringify({ id: 'cmpl_r309', choices: [{ index: 0, delta: { role: 'assistant', content: '段一' }, finish_reason: null }] })}\n\n`);
      await sleep(480);
      res.write(`data: ${JSON.stringify({ id: 'cmpl_r309', choices: [{ index: 0, delta: { content: '段二' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const oaRes = await postMessages(oaPort, { stream: true, waitMs: 3000 });
    assert.equal(oaRes.status, 200, `openai-proxy 收到响应头后长正文不应被掐断，实际 ${oaRes.status} ${oaRes.text}`);
    assert.ok(oaRes.text.includes('段一') && oaRes.text.includes('段二'), `openai-proxy 应收到完整两段正文，实际 ${oaRes.text}`);

    anUp.set(async (_req, res) => {
      await sleep(80);
      res.writeHead(200, { 'content-type': SSE });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_r309', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '甲' } })}\n\n`);
      await sleep(480);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '乙' } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
    });
    const anRes = await postMessages(anPort, { stream: true, waitMs: 3000 });
    assert.equal(anRes.status, 200, `anthropic-proxy 收到响应头后长正文不应被掐断，实际 ${anRes.status} ${anRes.text}`);
    assert.ok(anRes.text.includes('甲') && anRes.text.includes('乙'), `anthropic-proxy 应收到完整两段正文，实际 ${anRes.text}`);
  });
});

test('R1 [相邻回归] 两路代理正常回复返回 200；连接被拒仍返回 502 且不带 x-should-retry:false', async () => {
  useOaUp();
  oaUp.set((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'cmpl_ok',
      choices: [{ index: 0, message: { role: 'assistant', content: '正常回复OA' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    }));
  });
  const rOa = await postMessages(oaPort, { stream: false, waitMs: 3000 });
  assert.equal(rOa.status, 200);
  assert.deepEqual(rOa.json?.content, [{ type: 'text', text: '正常回复OA' }]);

  useAnUp();
  const anBody = JSON.stringify({
    id: 'msg_ok',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content: [{ type: 'text', text: '正常回复AN' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 4 },
  });
  anUp.set((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(anBody);
  });
  const rAn = await postMessages(anPort, { stream: false, waitMs: 3000 });
  assert.equal(rAn.status, 200);
  assert.equal(rAn.text, anBody);

  const deadPort = await getDeadPort();
  useOaUp(`http://127.0.0.1:${deadPort}/v1`);
  const rOaDead = await postMessages(oaPort, { stream: false, waitMs: 5000 });
  assert.equal(rOaDead.status, 502);
  assert.equal(rOaDead.retryHeader, null, 'openai-proxy 连接被拒不应带 x-should-retry:false');
  assert.ok(String(rOaDead.json?.error?.message || '').startsWith('upstream fetch failed:'));

  useAnUp(`http://127.0.0.1:${deadPort}`);
  const rAnDead = await postMessages(anPort, { stream: false, waitMs: 5000 });
  assert.equal(rAnDead.status, 502);
  assert.equal(rAnDead.retryHeader, null, 'anthropic-proxy 连接被拒不应带 x-should-retry:false');
  assert.ok(String(rAnDead.json?.error?.message || '').startsWith('upstream fetch failed:'));
});

test('R2 [相邻回归] 客户端主动断开时，两路代理在 1 秒内关闭发往上游的连接', async () => {
  useOaUp();
  useAnUp();
  for (const [name, port, up] of [['openai-proxy', oaPort, oaUp], ['anthropic-proxy', anPort, anUp]]) {
    up.set(() => { /* 挂起 */ });
    const ac = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'sk-r309-client',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 32,
        stream: true,
        messages: [{ role: 'user', content: 'abort me' }],
      }),
      signal: ac.signal,
    }).catch(() => null);
    for (let i = 0; i < 40 && (up.requests.length === 0 || up.requests[0].body === undefined); i++) await sleep(25);
    assert.equal(up.requests.length, 1, `${name}: 上游应收到请求`);
    const rec = up.requests[0];
    await sleep(30);
    assert.equal(rec.closedAt, null, `${name}: 客户端取消前上游连接不应提前关闭`);
    const t0 = Date.now();
    ac.abort();
    await pending;
    const closedAt = await waitClosed(rec, 1200);
    assert.ok(
      closedAt !== null && closedAt >= t0 && closedAt - t0 <= 1000,
      `${name}: 客户端断开后 1 秒内上游连接应被关闭，实际 ${closedAt === null ? '未关闭' : `${closedAt - t0}ms`}`,
    );
    up.closeAllSockets();
  }
});
