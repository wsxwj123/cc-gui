// r309 白盒单元测试：两路本地代理响应头超时常量/解析/格式化、UND_ERR_HEADERS_TIMEOUT 竞态归类与路由、
// reasoning_effort 400 重试不串扰、独立/并发请求状态隔离、clientGone 不误标超时、代理停止/重启幂等、
// 以及同步序列化抛错不泄漏定时器。不调用 process.exit()，依靠资源彻底释放自然退出。
// 运行：node tests/unit/check-r309-proxy-headers-timeout.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

for (const key of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) {
  delete process.env[key];
}

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r309-headers-timeout-unit-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

const ENV_KEY = 'CGUI_UPSTREAM_HEADERS_TIMEOUT_MS';
const MODEL = 'r309-unit-model';

const errMod = await import('../../server/utils/upstream-errors.js');
const oaMod = await import('../../server/services/openai-proxy.js');
const anMod = await import('../../server/services/anthropic-proxy.js');

function createFakeUpstream() {
  let handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); };
  const requests = [];
  const sockets = new Set();
  const srv = http.createServer((req, res) => {
    const rec = { method: req.method, url: req.url, receivedAt: Date.now(), closedAt: null, body: '' };
    requests.push(rec);
    const onClose = () => { if (rec.closedAt === null) rec.closedAt = Date.now(); };
    // 注意：不监听 req.on('close')——Node >=16 读完请求体即触发 req 'close'，会造成假阳性。
    res.on('close', () => { if (!res.writableEnded) onClose(); });
    req.socket?.on('close', onClose);
    req.on('data', (c) => { rec.body += c; });
    req.on('end', () => handler(req, res, rec));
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
        closeAllSockets() { for (const s of sockets) { try { s.destroy(); } catch {} } },
        close() {
          for (const s of sockets) { try { s.destroy(); } catch {} }
          return new Promise((r) => srv.close(() => r()));
        },
      });
    });
  });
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

async function waitClosed(rec, maxMs = 1500) {
  const deadline = Date.now() + maxMs;
  while (rec.closedAt === null && Date.now() < deadline) await sleep(20);
  return rec.closedAt;
}

async function waitRequests(up, count, maxMs = 1500) {
  const deadline = Date.now() + maxMs;
  while (up.requests.length < count && Date.now() < deadline) await sleep(20);
  return up.requests.length;
}

async function postMessages(port, extraBody = {}, { waitMs = 3000, signal } = {}) {
  const resp = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': 'sk-r309-unit-client',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 32,
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
      ...extraBody,
    }),
    signal: signal ?? AbortSignal.timeout(waitMs),
  });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: resp.status, retryHeader: resp.headers.get('x-should-retry'), text, json };
}

let passed = 0;
let failed = 0;
async function runCase(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}\n`, err);
  }
}

const uncaught = [];
const onUncaught = (err) => uncaught.push(err);
process.on('unhandledRejection', onUncaught);
process.on('uncaughtException', onUncaught);

let oaUp = null;
let anUp = null;

try {
  oaUp = await createFakeUpstream();
  anUp = await createFakeUpstream();
  let oaPort = Number(await oaMod.startOpenAIProxy(0));
  let anPort = Number(await anMod.startAnthropicProxy(0));
  assert.ok(oaPort > 0 && anPort > 0, `proxies should bind ephemeral ports, got oa=${oaPort}, an=${anPort}`);
  oaMod.setOpenAIUpstream({ baseURL: `http://127.0.0.1:${oaUp.port}/v1`, apiKey: 'sk-r309-unit-oa', model: MODEL });
  anMod.setAnthropicUpstream({ baseURL: `http://127.0.0.1:${anUp.port}`, authToken: 'tok-r309-unit-an', model: MODEL });

  await runCase('1. 两路代理与公共模块常量和导出一致性', () => {
    assert.equal(errMod.DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, 300_000);
    assert.equal(oaMod.DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, 300_000);
    assert.equal(anMod.DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, 300_000);
    assert.strictEqual(oaMod.DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, anMod.DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS);
    assert.strictEqual(oaMod.resolveUpstreamHeadersTimeoutMs, anMod.resolveUpstreamHeadersTimeoutMs);
    assert.strictEqual(oaMod.resolveUpstreamHeadersTimeoutMs, errMod.resolveUpstreamHeadersTimeoutMs);
    assert.equal(typeof oaMod.stopOpenAIProxy, 'function');
    assert.equal(typeof anMod.stopAnthropicProxy, 'function');
    assert.equal(typeof errMod.isUpstreamHeadersTimeoutError, 'function');
  });

  await runCase('2. resolveUpstreamHeadersTimeoutMs 默认、合法边界与非法输入回落', async () => {
    const resolve = oaMod.resolveUpstreamHeadersTimeoutMs;
    await withTimeoutEnv(undefined, () => {
      assert.equal(resolve(), 300_000, '未设 env 回落 300_000');
    });

    for (const [raw, want] of [
      ['100', 100],
      [' 100 ', 100],
      ['1000', 1000],
      ['180000', 180_000],
      ['\t 180000 \n', 180_000],
      ['300000', 300_000],
      [' 300000 ', 300_000],
    ]) {
      await withTimeoutEnv(raw, () => {
        assert.equal(resolve(), want, `env=${JSON.stringify(raw)} 应解析为 ${want}`);
      });
    }

    for (const bad of [
      '', '   ', '0', '-100', '+1000', '50', '99', '300001', '9999999999',
      'abc', '120.5', '1000ms', '1e5', '0x100', 'NaN', 'Infinity',
    ]) {
      await withTimeoutEnv(bad, () => {
        assert.equal(resolve(), 300_000, `非法 env=${JSON.stringify(bad)} 应回落 300_000`);
      });
    }

    await withTimeoutEnv('250', () => {
      assert.equal(resolve(100), 100);
      assert.equal(resolve(1000), 1000);
      assert.equal(resolve(180_000), 180_000);
      assert.equal(resolve(300_000), 300_000);
      assert.equal(resolve(' 250 '), 250);
      for (const bad of [
        undefined, null, NaN, Infinity, -Infinity, 0, -100, 50, 99, 300_001, 120.5,
        true, false, {}, [], '', '   ', '99', '300001', 'abc', '1000ms',
      ]) {
        assert.equal(resolve(bad), 300_000, `显式传参 ${String(bad)} 应回落 300_000`);
      }
    });

    assert.equal(errMod.formatUpstreamHeadersTimeoutMessage(100), 'upstream fetch failed: upstream headers timeout (100ms)');
    assert.equal(errMod.formatUpstreamHeadersTimeoutMessage(250), 'upstream fetch failed: upstream headers timeout (250ms)');
    assert.equal(errMod.formatUpstreamHeadersTimeoutMessage(1000), 'upstream fetch failed: upstream headers timeout (1s)');
    assert.equal(errMod.formatUpstreamHeadersTimeoutMessage(1500), 'upstream fetch failed: upstream headers timeout (1500ms)');
    assert.equal(errMod.formatUpstreamHeadersTimeoutMessage(300_000), 'upstream fetch failed: upstream headers timeout (300s)');
  });

  await runCase('3. isUpstreamHeadersTimeoutError 与 fetchFailureKind 识别 UND_ERR_HEADERS_TIMEOUT', () => {
    const direct = Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' });
    const nested1 = new TypeError('fetch failed', { cause: direct });
    const nested2 = new TypeError('outer', { cause: nested1 });
    const agg = new TypeError('fetch failed', { cause: new AggregateError([direct], 'agg') });
    for (const e of [direct, nested1, nested2, agg]) {
      assert.equal(errMod.isUpstreamHeadersTimeoutError(e), true, '应识别 UND_ERR_HEADERS_TIMEOUT');
      assert.equal(errMod.fetchFailureKind(e), 'abort', 'UND_ERR_HEADERS_TIMEOUT 应归类为 abort 而非 reset');
    }
    for (const other of [
      null,
      undefined,
      {},
      new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }),
      new TypeError('fetch failed', { cause: Object.assign(new Error('closed'), { code: 'UND_ERR_SOCKET' }) }),
    ]) {
      assert.equal(errMod.isUpstreamHeadersTimeoutError(other), false);
    }
  });

  await runCase('4. 两路代理遇到底层 UND_ERR_HEADERS_TIMEOUT 竞态回 502 + noRetry + 超时文案且不触发 auth-probe', async () => {
    const realFetch = globalThis.fetch;
    const mkUndiciHeadersTimeout = () => new TypeError('fetch failed', {
      cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
    });

    await withTimeoutEnv('250', async () => {
      for (const [name, port, urlPath, method] of [
        ['openai-proxy', oaPort, '/v1/messages', 'POST'],
        ['anthropic-proxy', anPort, '/v1/messages', 'POST'],
        ['anthropic-proxy(models)', anPort, '/v1/models', 'GET'],
      ]) {
        const proxyPrefix = `http://127.0.0.1:${port}`;
        const upstreamCalls = [];
        globalThis.fetch = async (input, init) => {
          const target = typeof input === 'string' ? input : (input?.url ?? String(input));
          if (target.startsWith(proxyPrefix)) return realFetch(input, init);
          upstreamCalls.push(target);
          throw mkUndiciHeadersTimeout();
        };
        try {
          const resp = await realFetch(proxyPrefix + urlPath, {
            method,
            headers: method === 'POST'
              ? { 'content-type': 'application/json', 'x-api-key': 'sk-r309', 'anthropic-version': '2023-06-01' }
              : { 'x-api-key': 'sk-r309', 'anthropic-version': '2023-06-01' },
            body: method === 'POST'
              ? JSON.stringify({ model: MODEL, max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hi' }] })
              : undefined,
          });
          const j = await resp.json();
          assert.equal(resp.status, 502, `${name}: 应返回 502`);
          assert.equal(resp.headers.get('x-should-retry'), 'false', `${name}: 应带 x-should-retry:false`);
          assert.equal(j?.error?.message, 'upstream fetch failed: upstream headers timeout (250ms)', `${name}: 文案应统一`);
          assert.equal(upstreamCalls.length, 1, `${name}: 绝不应触发二次 probeUpstreamAuth，实际调用 ${upstreamCalls.length}`);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
    });
  });

  await runCase('5. openai-proxy reasoning_effort 400 重试时第二次超时不串扰（落回原 400）', async () => {
    await withTimeoutEnv('200', async () => {
      oaUp.set((_req, res, rec) => {
        const parsed = JSON.parse(rec.body);
        if (parsed.reasoning_effort) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            error: { message: 'unsupported parameter: reasoning_effort', type: 'invalid_request_error' },
          }));
          return;
        }
        // 第二次重试请求挂起不吐响应头
      });

      const r = await postMessages(oaPort, { effort: 'high' }, { waitMs: 3000 });
      assert.equal(oaUp.requests.length, 2, `应发送首次 + 删参重试共 2 次上游请求，实际 ${oaUp.requests.length}`);
      assert.ok(/"reasoning_effort"\s*:\s*"high"/.test(oaUp.requests[0].body), '首次请求应带 reasoning_effort');
      assert.ok(!/"reasoning_effort"/.test(oaUp.requests[1].body), '二次重试请求应已删除 reasoning_effort');
      assert.equal(r.status, 400, `二次重试超时应落回原 400，不应误报 502，实际 ${r.status} ${r.text}`);
      assert.ok(String(r.json?.error?.message || '').includes('unsupported parameter: reasoning_effort'), `应保留原 400 错误文案，实际 ${r.text}`);
      assert.ok(!r.text.includes('upstream headers timeout'), `不应泄漏二次重试的超时文案，实际 ${r.text}`);
      const closedAt = await waitClosed(oaUp.requests[1], 1500);
      assert.ok(closedAt !== null && closedAt >= oaUp.requests[1].receivedAt + 150, '二次重试应在响应头超时后关闭上游连接');
      oaUp.closeAllSockets();
    });
  });

  await runCase('6. 两次独立请求及并发请求状态隔离与动态 env 生效', async () => {
    await withTimeoutEnv('200', async () => {
      oaUp.set(() => { /* 挂起 */ });
      const rA = await postMessages(oaPort, {}, { waitMs: 2500 });
      assert.equal(rA.status, 502);
      assert.equal(rA.retryHeader, 'false');
      assert.equal(rA.json?.error?.message, 'upstream fetch failed: upstream headers timeout (200ms)');
      oaUp.closeAllSockets();

      oaUp.set(async (_req, res) => {
        await sleep(30);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'cmpl_iso_ok',
          choices: [{ index: 0, message: { role: 'assistant', content: '隔离正常' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
        }));
      });
      const rB = await postMessages(oaPort, {}, { waitMs: 2500 });
      assert.equal(rB.status, 200);
      assert.deepEqual(rB.json?.content, [{ type: 'text', text: '隔离正常' }]);

      oaUp.set(async (_req, res, rec) => {
        if (rec.body.includes('SLOW_HANG')) return;
        await sleep(40);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'cmpl_conc_ok',
          choices: [{ index: 0, message: { role: 'assistant', content: '并发正常' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
        }));
      });
      const [slowRes, fastRes] = await Promise.all([
        postMessages(oaPort, { messages: [{ role: 'user', content: 'SLOW_HANG' }] }, { waitMs: 2500 }),
        postMessages(oaPort, { messages: [{ role: 'user', content: 'FAST_OK' }] }, { waitMs: 2500 }),
      ]);
      assert.equal(slowRes.status, 502);
      assert.equal(slowRes.retryHeader, 'false');
      assert.equal(slowRes.json?.error?.message, 'upstream fetch failed: upstream headers timeout (200ms)');
      assert.equal(fastRes.status, 200);
      assert.deepEqual(fastRes.json?.content, [{ type: 'text', text: '并发正常' }]);
      oaUp.closeAllSockets();
    });

    await withTimeoutEnv('120', async () => {
      oaUp.set(() => {});
      const rC = await postMessages(oaPort, {}, { waitMs: 2500 });
      assert.equal(rC.status, 502);
      assert.equal(rC.json?.error?.message, 'upstream fetch failed: upstream headers timeout (120ms)');
      oaUp.closeAllSockets();
    });
  });

  await runCase('7. clientGone 客户端先取消真断连不误标为响应头超时，且不触发二次探测与后续污染', async () => {
    for (const [name, port, up] of [['openai-proxy', oaPort, oaUp], ['anthropic-proxy', anPort, anUp]]) {
      await withTimeoutEnv('600', async () => {
        up.set(() => { /* 挂起 */ });
        const ac = new AbortController();
        const pending = postMessages(port, {}, { signal: ac.signal }).catch(() => null);
        assert.equal(await waitRequests(up, 1, 1500), 1, `${name}: 上游应收到请求`);
        const rec = up.requests[0];
        await sleep(40);
        // 关键防假阳性断言：客户端未取消前，上游连接必须尚未关闭
        assert.equal(rec.closedAt, null, `${name}: 客户端取消前上游连接不应提前关闭`);
        const abortAt = Date.now();
        ac.abort();
        await pending;
        const closedAt = await waitClosed(rec, 1200);
        assert.ok(closedAt !== null, `${name}: 客户端取消后上游连接应关闭`);
        assert.ok(
          closedAt >= abortAt && closedAt - abortAt < 1000,
          `${name}: 上游连接应在 abort 后 1s 内关闭，实际 delta=${closedAt - abortAt}ms`,
        );
        assert.ok(
          closedAt - rec.receivedAt < 450,
          `${name}: 应由 clientGone 提前关闭而非等到 600ms 超时，实际 ${closedAt - rec.receivedAt}ms`,
        );
        await sleep(650);
        assert.equal(up.requests.length, 1, `${name}: clientGone 不应触发 auth-probe 或二次上游请求`);
        up.closeAllSockets();
      });

      await withTimeoutEnv('150', async () => {
        up.set(() => {});
        const ac = new AbortController();
        const pending = postMessages(port, {}, { signal: ac.signal }).catch(() => null);
        await waitRequests(up, 1, 1500);
        const rec = up.requests[0];
        await sleep(30);
        assert.equal(rec.closedAt, null, `${name}: 取消前连接应保持打开`);
        ac.abort();
        await pending;
        await sleep(180);
        assert.equal(up.requests.length, 1, `${name}: 竞态取消后不应有二次请求`);
        up.closeAllSockets();

        up.set((_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          if (name === 'openai-proxy') {
            res.end(JSON.stringify({
              id: 'cmpl_after_gone',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }));
          } else {
            res.end(JSON.stringify({
              id: 'msg_after_gone', type: 'message', role: 'assistant', model: MODEL,
              content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            }));
          }
        });
        const okRes = await postMessages(port, {}, { waitMs: 2500 });
        assert.equal(okRes.status, 200, `${name}: clientGone 后的正常请求应返回 200，实际 ${okRes.status} ${okRes.text}`);
      });
    }
    assert.equal(uncaught.length, 0, `不应产生未捕获异常，实际 ${uncaught.length}`);
  });

  await runCase('8. openai-proxy 同步序列化抛错时不创建/泄漏 300s 定时器', async () => {
    const origStringify = JSON.stringify;
    const origSetTimeout = globalThis.setTimeout;
    const leakedTimeouts = [];
    await withTimeoutEnv('300000', async () => {
      // 若触发外层 catch 的 auth-probe 探测，返回 200 让其立即结束而非等 8s
      oaUp.set((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
      globalThis.setTimeout = (fn, delay, ...args) => {
        if (delay === 300_000) leakedTimeouts.push(delay);
        return origSetTimeout(fn, delay, ...args);
      };
      JSON.stringify = function patchedStringify(value, ...rest) {
        if (value && typeof value === 'object' && Array.isArray(value.messages)
            && value.messages.some((m) => m?.content === 'BOOM_SERIALIZE')) {
          throw new TypeError('Do not know how to serialize a BigInt');
        }
        return origStringify.call(this, value, ...rest);
      };
      try {
        // 先用原 stringify 构造发给代理的请求体，避免客户端侧先抛错
        const reqBody = origStringify({
          model: MODEL,
          max_tokens: 16,
          stream: false,
          messages: [{ role: 'user', content: 'BOOM_SERIALIZE' }],
        });
        const resp = await fetch(`http://127.0.0.1:${oaPort}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: reqBody,
          signal: AbortSignal.timeout(2000),
        });
        assert.equal(resp.status, 502, `同步序列化抛错应转 502，实际 ${resp.status}`);
        assert.equal(leakedTimeouts.length, 0, `同步序列化抛错前不应创建 300s 定时器，实际创建了 ${leakedTimeouts.length} 次`);
        assert.ok(
          oaUp.requests.every((r) => !r.body.includes('BOOM_SERIALIZE')),
          '序列化抛错不应发出主请求到上游',
        );
      } finally {
        JSON.stringify = origStringify;
        globalThis.setTimeout = origSetTimeout;
      }
    });
  });

  await runCase('9. stopOpenAIProxy / stopAnthropicProxy 幂等关闭与重启可恢复服务', async () => {
    await oaMod.stopOpenAIProxy();
    await oaMod.stopOpenAIProxy(); // 第二次幂等调用不抛错
    assert.equal(oaMod.getProxyPort(), 0, 'openai-proxy 停止后端口应归零');

    await anMod.stopAnthropicProxy();
    await anMod.stopAnthropicProxy(); // 第二次幂等调用不抛错
    assert.equal(anMod.getAnthropicProxyPort(), 0, 'anthropic-proxy 停止后端口应归零');

    // 重启后可重新绑定并正常转发
    oaPort = Number(await oaMod.startOpenAIProxy(0));
    anPort = Number(await anMod.startAnthropicProxy(0));
    assert.ok(oaPort > 0 && anPort > 0, `重启后应绑定有效端口，实际 oa=${oaPort}, an=${anPort}`);

    oaUp.set((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cmpl_restarted',
        choices: [{ index: 0, message: { role: 'assistant', content: 'oa重启正常' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
    const rOa = await postMessages(oaPort, {}, { waitMs: 2500 });
    assert.equal(rOa.status, 200);
    assert.deepEqual(rOa.json?.content, [{ type: 'text', text: 'oa重启正常' }]);

    anUp.set((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_restarted', type: 'message', role: 'assistant', model: MODEL,
        content: [{ type: 'text', text: 'an重启正常' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
    const rAn = await postMessages(anPort, {}, { waitMs: 2500 });
    assert.equal(rAn.status, 200);
    assert.deepEqual(rAn.json?.content, [{ type: 'text', text: 'an重启正常' }]);
  });
} finally {
  process.removeListener('unhandledRejection', onUncaught);
  process.removeListener('uncaughtException', onUncaught);
  await oaMod.stopOpenAIProxy();
  await anMod.stopAnthropicProxy();
  await oaUp?.close();
  await anUp?.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
}

console.log(`Summary: ${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
