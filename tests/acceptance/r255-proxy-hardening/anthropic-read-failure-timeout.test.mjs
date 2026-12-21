// r255-proxy-hardening 黑盒验收（二）：Anthropic 非 SSE 读取失败、大偏移藏 Key、无凭证放行与首事件超时（C06–C10）
// 必须在导入代理模块前设置短首事件超时，确保无论模块加载期还是请求期读取该环境变量均生效。
process.env.CGUI_PROXY_FIRST_EVENT_TIMEOUT_MS = '200';

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  scrubProxyEnv, assertSafePort, startUpstream, writeChunk, httpPost, msgBody,
  SSE_CT, sleep, assertJsonErr, assertSseErr, assertNoSecretWindows, collectResponseTexts,
} from './lib.mjs';

scrubProxyEnv();

const anMod = await import(new URL('../../../server/services/anthropic-proxy.js', import.meta.url).href);
const up = await startUpstream();
const anPort = assertSafePort(await anMod.startAnthropicProxy(0), 'Anthropic 代理');
const KEY = 'sk-r255-an-readfail-0123456789ABCDEFghij';
anMod.setAnthropicUpstream({ baseURL: `http://127.0.0.1:${up.port}`, authToken: KEY });

after(async () => {
  await up.close();
});

const anPost = (stream = true, opts = {}) =>
  httpPost(anPort, { path: '/v1/messages?beta=true', body: msgBody({ stream }), ...opts });

/** 发送不完整正文后强行断开连接（故意声明更大的 content-length 确保代理读流触发读取失败） */
function sendTruncatedAndDrop(res, req, body, contentType = 'application/json') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': String(buf.length + 4096),
    connection: 'close',
  });
  res.write(buf);
  setTimeout(() => {
    try { req.socket.destroy(); } catch { /* 忽略 */ }
  }, 25);
}

const T = { timeout: 25000 };

test('C06 Anthropic 200 收到含明文凭证的半截不可解析 JSON 后上游断开：返回 502 + x-should-retry: false 并打码', T, async () => {
  const truncated = `{"error":{"message":"bad upstream auth ${KEY}`;
  for (const stream of [true, false]) {
    up.set((req, res) => sendTruncatedAndDrop(res, req, truncated, 'application/json'));
    const r = await anPost(stream);
    assertJsonErr(r, { status: 502, retry: 'false', includes: ['***'] }, `C06 stream=${stream}`);
    assertNoSecretWindows(collectResponseTexts(r), KEY, `C06 stream=${stream}`);
  }
});

test('C07 Anthropic 200 完整额度 JSON / 半截 HTML / 半截纯文本含凭证后断开：分别返回 429 与 502 且打码', T, async () => {
  // 1) 完整 JSON 额度错误后连接异常断开 -> 429 + x-should-retry: false
  const quotaJson = JSON.stringify({
    error: { message: `insufficient_quota 余额不足 ${KEY}`, code: 'insufficient_quota' },
  });
  up.set((req, res) => sendTruncatedAndDrop(res, req, quotaJson, 'application/json'));
  const rQuota = await anPost(true);
  assertJsonErr(rQuota, { status: 429, retry: 'false', includes: ['***'] }, 'C07 完整额度 JSON 断开');
  assertNoSecretWindows(collectResponseTexts(rQuota), KEY, 'C07 完整额度 JSON 断开');

  // 2) 半截 HTML 含凭证后断开 -> 502 + x-should-retry: false
  up.set((req, res) => sendTruncatedAndDrop(res, req, `<html><body>bad gateway ${KEY}`, 'text/html'));
  const rHtml = await anPost(true);
  assertJsonErr(rHtml, { status: 502, retry: 'false', includes: ['***'] }, 'C07 半截 HTML 断开');
  assertNoSecretWindows(collectResponseTexts(rHtml), KEY, 'C07 半截 HTML 断开');

  // 3) 半截纯文本错误含凭证后断开 -> 502 + x-should-retry: false
  up.set((req, res) => sendTruncatedAndDrop(res, req, `error: upstream rejected ${KEY}`, 'text/plain'));
  const rText = await anPost(true);
  assertJsonErr(rText, { status: 502, retry: 'false', includes: ['***'] }, 'C07 半截纯文本断开');
  assertNoSecretWindows(collectResponseTexts(rText), KEY, 'C07 半截纯文本断开');
});

test('C08 非 SSE 正文凭证位于 200 KiB 之后（未发头断开与超时已发头超长正文）：均拦截打码并中止读取', T, async () => {
  // 子场景 A：未发头，前 220 KiB 无害填充 + 明文凭证，随后上游断开
  const pad220k = 'p'.repeat(220 * 1024);
  const bodyA = `{"error":{"message":"${pad220k} secret=${KEY}`;
  up.set((req, res) => sendTruncatedAndDrop(res, req, bodyA, 'application/json'));
  const rA = await anPost(true);
  assertJsonErr(rA, { status: 502, retry: 'false' }, 'C08a 未发头 >128KiB 藏 Key 断开');
  assertNoSecretWindows(collectResponseTexts(rA), KEY, 'C08a 未发头 >128KiB 藏 Key 断开');

  // 子场景 B：等首字符超时（200ms）后发 > 1 MiB 非 SSE 正文且凭证位于 220 KiB 之后
  let reqRec;
  let sentBodyAt = 0;
  const bigNonSse = `<html><body>${'q'.repeat(220 * 1024)} leak=${KEY} ${'r'.repeat(900 * 1024)}</body></html>`;
  up.set(async (req, res, rec) => {
    reqRec = rec;
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    // 先发纯空白，等待触发 200ms 首事件超时
    await writeChunk(res, '   \n');
    await sleep(360);
    sentBodyAt = performance.now();
    // 分块发出 > 1 MiB 非 SSE 正文，之后保持连接直到被代理中止
    const step = 64 * 1024;
    for (let off = 0; off < bigNonSse.length; off += step) {
      if (!(await writeChunk(res, bigNonSse.slice(off, off + step)))) return;
    }
    const t = up.trackTimer(setInterval(() => {
      if (res.destroyed || res.writableEnded) { clearInterval(t); return; }
      res.write('tail');
    }, 30));
  });

  const rB = await anPost(true);
  assert.equal(rB.status, 200, `C08b 超时已发头应为 200 SSE，实际 ${rB.status}`);
  assertSseErr(rB, {}, 'C08b 超时后 >1MiB 非 SSE 藏 Key');
  assertNoSecretWindows(collectResponseTexts(rB), KEY, 'C08b 超时后 >1MiB 非 SSE 藏 Key');
  const closedAt = await reqRec.waitClosed(1500);
  assert.ok(
    closedAt !== null && closedAt - sentBodyAt <= 1500,
    `C08b 拦截后应及时关闭上游连接，实际 ${closedAt === null ? '未关闭' : `${Math.round(closedAt - sentBodyAt)}ms`}`,
  );
});

test('C09 Anthropic 200 收到不含凭证的半截 JSON 后上游断开：维持既有行为发回已收字节', T, async () => {
  const benignTruncated = '{"error":{"message":"plain truncated upstream error without secret"';
  up.set((req, res) => sendTruncatedAndDrop(res, req, benignTruncated, 'application/json'));
  const r = await anPost(true);
  assert.equal(r.status, 200, `C09 不含凭证半截 JSON 应维持 200 透传已收字节，实际 ${r.status}，体: ${r.text.slice(0, 200)}`);
  assert.equal(r.text, benignTruncated, 'C09 应原样发回已收到的半截字节');
});

test('C10 短首事件超时（CGUI_PROXY_FIRST_EVENT_TIMEOUT_MS=200）后到达含凭证非 SSE 错误：输出打码 SSE error 并 1 秒内关上游', T, async () => {
  const cases = [
    ['非 SSE JSON 错误', JSON.stringify({ error: { message: `late json failure ${KEY}` } })],
    ['非 SSE 纯文本错误', `late plain upstream error: ${KEY}`],
  ];

  for (const [label, payload] of cases) {
    let reqRec;
    let sentAt = 0;
    up.set(async (req, res, rec) => {
      reqRec = rec;
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      await writeChunk(res, '  \t  ');
      await sleep(360); // 超过 200ms 触发首事件超时
      sentAt = performance.now();
      await writeChunk(res, payload);
      // 故意保持连接不 end，验证代理在 1 秒内主动关闭上游连接
      const t = up.trackTimer(setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(t); return; }
        res.write(' ');
      }, 30));
    });

    const r = await anPost(true, { timeoutMs: 5000 });
    assert.equal(r.status, 200, `C10 ${label}: 已发头应为 200 SSE，实际 ${r.status}`);
    assertSseErr(r, { includes: ['***'] }, `C10 ${label}`);
    assertNoSecretWindows(collectResponseTexts(r), KEY, `C10 ${label}`);
    const closedAt = await reqRec.waitClosed(1500);
    assert.ok(
      closedAt !== null && closedAt - sentAt <= 1000,
      `C10 ${label}: 1 秒内上游连接应被关闭，实际 ${closedAt === null ? '未关闭' : `${Math.round(closedAt - sentAt)}ms`}`,
    );
  }
});
