// r309 白盒单元测试：两路本地代理响应头超时常量/解析/格式化、reasoning_effort 400 重试不串扰、
// 独立/并发请求状态隔离、clientGone 不误标超时与两路导出一致性。
// 运行：node tests/unit/check-r309-proxy-headers-timeout.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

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
    req.on('close', onClose);
    res.on('close', onClose);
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

const oaUp = await createFakeUpstream();
const anUp = await createFakeUpstream();

try {
  const oaPort = Number(await oaMod.startOpenAIProxy(0));
  const anPort = Number(await anMod.startAnthropicProxy(0));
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
  });

  await runCase('2. resolveUpstreamHeadersTimeoutMs 默认、合法边界与非法输入回落', async () => {
    const resolve = oaMod.resolveUpstreamHeadersTimeoutMs;
    await withTimeoutEnv(undefined, () => {
      assert.equal(resolve(), 300_000, '未设 env 回落 300_000');
    });

    // env 合法边界与带空白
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

    // env 非法值一律回落 300_000
    for (const bad of [
      '', '   ', '0', '-100', '+1000', '50', '99', '300001', '9999999999',
      'abc', '120.5', '1000ms', '1e5', '0x100', 'NaN', 'Infinity',
    ]) {
      await withTimeoutEnv(bad, () => {
        assert.equal(resolve(), 300_000, `非法 env=${JSON.stringify(bad)} 应回落 300_000`);
      });
    }

    // 显式传参：合法 number / string 与非法非字符串（含 env 有值时显式传 undefined）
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

    // 文案格式化
    assert.equal(errMod.formatUpstreamHeadersTimeoutMessage(100), 'upstream fetch failed: upstream headers timeout (100ms)');
    assert.equal(errMod.formatUpstreamHeadersTimeoutMessage(250), 'upstream fetch failed: upstream headers timeout (250ms)');
    assert.equal(errMod.formatUpstreamHeadersTimeoutMessage(1000), 'upstream fetch failed: upstream headers timeout (1s)');
    assert.equal(errMod.formatUpstreamHeadersTimeoutMessage(1500), 'upstream fetch failed: upstream headers timeout (1500ms)');
    assert.equal(errMod.formatUpstreamHeadersTimeoutMessage(300_000), 'upstream fetch failed: upstream headers timeout (300s)');
  });

  await runCase('3. openai-proxy reasoning_effort 400 重试时第二次超时不串扰（落回原 400）', async () => {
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
        // 第二次去掉 reasoning_effort 的重试请求挂起不吐响应头，触发本次响应头超时
      });

      const r = await postMessages(oaPort, { effort: 'high' }, { waitMs: 3000 });
      assert.equal(oaUp.requests.length, 2, `应发送首次 + 删参重试共 2 次上游请求，实际 ${oaUp.requests.length}`);
      assert.ok(/"reasoning_effort"\s*:\s*"high"/.test(oaUp.requests[0].body), '首次请求应带 reasoning_effort');
      assert.ok(!/"reasoning_effort"/.test(oaUp.requests[1].body), '二次重试请求应已删除 reasoning_effort');
      assert.equal(r.status, 400, `二次重试超时应落回原 400，不应误报 502，实际 ${r.status} ${r.text}`);
      assert.ok(String(r.json?.error?.message || '').includes('unsupported parameter: reasoning_effort'), `应保留原 400 错误文案，实际 ${r.text}`);
      assert.ok(!r.text.includes('upstream headers timeout'), `不应泄漏二次重试的超时文案，实际 ${r.text}`);
      const closedAt = await waitClosed(oaUp.requests[1], 1500);
      assert.ok(closedAt !== null, '二次重试超时后上游连接应被关闭');
      oaUp.closeAllSockets();
    });
  });

  await runCase('4. 两次独立请求及并发请求状态隔离与动态 env 生效', async () => {
    await withTimeoutEnv('200', async () => {
      // 请求 A 超时 → 502
      oaUp.set(() => { /* 挂起 */ });
      const rA = await postMessages(oaPort, {}, { waitMs: 2500 });
      assert.equal(rA.status, 502);
      assert.equal(rA.retryHeader, 'false');
      assert.equal(rA.json?.error?.message, 'upstream fetch failed: upstream headers timeout (200ms)');
      oaUp.closeAllSockets();

      // 请求 B 紧跟其后正常返回 200（不受 A 污染）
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

      // 并发隔离：一个挂起超时、一个快速成功，互不串扰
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

    // 动态修改 env 后立即按新值生效
    await withTimeoutEnv('120', async () => {
      oaUp.set(() => {});
      const rC = await postMessages(oaPort, {}, { waitMs: 2500 });
      assert.equal(rC.status, 502);
      assert.equal(rC.json?.error?.message, 'upstream fetch failed: upstream headers timeout (120ms)');
      oaUp.closeAllSockets();
    });
  });

  await runCase('5. clientGone 客户端先取消不误标为响应头超时，且不触发二次探测与后续污染', async () => {
    for (const [name, port, up] of [['openai-proxy', oaPort, oaUp], ['anthropic-proxy', anPort, anUp]]) {
      await withTimeoutEnv('600', async () => {
        up.set(() => { /* 挂起 */ });
        const ac = new AbortController();
        const pending = postMessages(port, {}, { signal: ac.signal }).catch(() => null);
        assert.equal(await waitRequests(up, 1, 1500), 1, `${name}: 上游应收到请求`);
        const rec = up.requests[0];
        const abortAt = Date.now();
        ac.abort();
        await pending;
        const closedAt = await waitClosed(rec, 1200);
        assert.ok(closedAt !== null, `${name}: 客户端取消后上游连接应关闭`);
        assert.ok(
          closedAt - rec.receivedAt < 450,
          `${name}: 应由 clientGone 提前关闭而非等到 600ms 超时，实际 ${closedAt - rec.receivedAt}ms (abort后 ${closedAt - abortAt}ms)`,
        );
        // 等过原 600ms 超时点，确认原定时器已清理且不触发任何 probe 或异常
        await sleep(650);
        assert.equal(up.requests.length, 1, `${name}: clientGone 不应触发 auth-probe 或二次上游请求`);
        up.closeAllSockets();
      });

      // 紧接着验证极短超时下 clientGone 竞态与后续正常请求不受影响
      await withTimeoutEnv('150', async () => {
        up.set(() => {});
        const ac = new AbortController();
        const pending = postMessages(port, {}, { signal: ac.signal }).catch(() => null);
        await waitRequests(up, 1, 1500);
        await sleep(30);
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
} finally {
  process.removeListener('unhandledRejection', onUncaught);
  process.removeListener('uncaughtException', onUncaught);
  await oaUp.close();
  await anUp.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
}

console.log(`Summary: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
