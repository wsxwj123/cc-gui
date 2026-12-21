// r255-proxy-hardening 黑盒验收（一）：Anthropic 透传性能放大、超长块跨片换行、异常混合块、16 MiB 空白与连接释放（C01–C05、C11–C12、C15）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  scrubProxyEnv, assertSafePort, startUpstream, writeChunk, httpPost, msgBody,
  anEvent, anMessageStart, anNormalTail, parseSse, SSE_CT, sleep,
  assertJsonErr, assertSseErr, assertNoSecretWindows, collectResponseTexts,
} from './lib.mjs';

scrubProxyEnv();

const anMod = await import(new URL('../../../server/services/anthropic-proxy.js', import.meta.url).href);
const up = await startUpstream();
const anPort = assertSafePort(await anMod.startAnthropicProxy(0), 'Anthropic 代理');
const KEY = 'sk-r255-an-stream-boundary-0123456789ABCDEF';
anMod.setAnthropicUpstream({ baseURL: `http://127.0.0.1:${up.port}`, authToken: KEY });

after(async () => {
  await up.close();
});

const anPost = (stream = true, opts = {}) =>
  httpPost(anPort, { path: '/v1/messages?beta=true', body: msgBody({ stream }), ...opts });

const T = { timeout: 30000 };

test('C01 Anthropic 流式 200 透传 16 MiB 连续微小注释块：1 秒内完成且逐字节一致', T, async () => {
  const head = Buffer.from(anMessageStart('msg_c01'), 'utf8');
  const tail = Buffer.from(anNormalTail('完成'), 'utf8');
  // 21845 个 ":\n\n" = 65535 字节，重复 256 次 ≈ 16 MiB（5,592,320 个微小注释块）
  const chunkBuf = Buffer.from(':\n\n'.repeat(21845), 'utf8');
  const repeatCount = 256;
  const totalBytes = head.length + chunkBuf.length * repeatCount + tail.length;
  assert.ok(totalBytes >= 16 * 1024 * 1024, `夹具总字节应 >= 16 MiB，实际 ${totalBytes}`);

  up.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    if (!(await writeChunk(res, head))) return;
    for (let i = 0; i < repeatCount; i++) {
      if (!(await writeChunk(res, chunkBuf))) return;
    }
    await writeChunk(res, tail);
    res.end();
  });

  const r = await anPost(true, { timeoutMs: 15000 });
  assert.equal(r.status, 200, `C01 应返回 200，实际 ${r.status}`);
  assert.ok(r.ms < 1000, `C01 16 MiB 微小注释块透传应在 1000ms 内完成，实际 ${Math.round(r.ms)}ms`);
  assert.equal(r.buf.length, totalBytes, `C01 字节总长度应完全一致 (${totalBytes})，实际 ${r.buf.length}`);
  assert.ok(r.buf.subarray(0, head.length).equals(head), 'C01 头部字节应逐字节一致');
  assert.ok(r.buf.subarray(r.buf.length - tail.length).equals(tail), 'C01 尾部字节应逐字节一致');
  // 抽样校验中间多个 64 KiB 段完全一致（避免二次分配 16 MiB 影响测试速度）
  for (const idx of [0, 1, 64, 127, 255]) {
    const start = head.length + idx * chunkBuf.length;
    assert.ok(
      r.buf.subarray(start, start + chunkBuf.length).equals(chunkBuf),
      `C01 第 ${idx} 段微小注释块字节应逐字节一致`,
    );
  }
});

test('C02 Anthropic 流式 16 MiB 注释流夹杂跨 chunk 含凭证错误块与纯注释块：1 秒内打码且不误改注释', T, async () => {
  const head = Buffer.from(anMessageStart('msg_c02'), 'utf8');
  const chunkBuf = Buffer.from(':\n\n'.repeat(21845), 'utf8');
  const halfRepeat = 128; // 前后各 8 MiB，共 16 MiB
  const commentWithKey = Buffer.from(`: key ${KEY}\n\n`, 'utf8');
  const errPayload = anEvent('error', {
    type: 'error',
    error: { type: 'overloaded_error', message: `upstream failed for ${KEY} now` },
  });
  const splitAt = errPayload.indexOf(KEY) + 12; // 刻意在凭证中间拆 chunk
  const errPart1 = Buffer.from(errPayload.slice(0, splitAt), 'utf8');
  const errPart2 = Buffer.from(errPayload.slice(splitAt), 'utf8');

  up.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    if (!(await writeChunk(res, head))) return;
    for (let i = 0; i < halfRepeat; i++) {
      if (!(await writeChunk(res, chunkBuf))) return;
    }
    if (!(await writeChunk(res, commentWithKey))) return;
    if (!(await writeChunk(res, errPart1))) return;
    if (!(await writeChunk(res, errPart2))) return;
    for (let i = 0; i < halfRepeat; i++) {
      if (!(await writeChunk(res, chunkBuf))) return;
    }
    res.end();
  });

  const r = await anPost(true, { timeoutMs: 15000 });
  assert.equal(r.status, 200, `C02 应返回 200，实际 ${r.status}`);
  assert.ok(r.ms < 1000, `C02 16 MiB 混合流应在 1000ms 内完成，实际 ${Math.round(r.ms)}ms`);
  assert.ok(r.buf.includes(commentWithKey), 'C02 纯注释块 : key <KEY> 应保持原字节不变');
  assert.ok(r.buf.subarray(0, head.length).equals(head), 'C02 开头正常事件字节应不变');

  const { errEv, msg } = assertSseErr(r, { errType: 'overloaded_error', includes: ['***'] }, 'C02 错误块');
  assertNoSecretWindows(JSON.stringify(errEv.data), KEY, 'C02 错误块数据');
  assertNoSecretWindows(errEv.rawBlock, KEY, 'C02 错误块原文');
  assert.ok(msg.includes('upstream failed for'), 'C02 错误块非敏感文案应保留');
});

test('C03 Anthropic 超长正常 SSE 块（>1 MiB）分片落在单个 \\n 之间：紧随含凭证错误事件须识别并打码', T, async () => {
  const bigText = 'A'.repeat(1200 * 1024);
  const head = anMessageStart('msg_c03')
    + anEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  const hugeDeltaSingleLf = `event: content_block_delta\ndata: ${JSON.stringify({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: bigText },
  })}\n`;
  const nextChunk = `\n${anEvent('error', {
    type: 'error',
    error: { type: 'api_error', message: `secret leaked ${KEY}` },
  })}`;

  up.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, head);
    await writeChunk(res, hugeDeltaSingleLf);
    await sleep(30); // 确保网络分片分离，首片以单个 \n 结尾
    await writeChunk(res, nextChunk);
    res.end();
  });

  const r = await anPost(true);
  assert.equal(r.status, 200, `C03 应返回 200，实际 ${r.status}`);
  const { errEv } = assertSseErr(r, { includes: ['***'] }, 'C03 紧随超长块的错误事件');
  assertNoSecretWindows(r.text, KEY, 'C03 整段响应');
  assertNoSecretWindows(JSON.stringify(errEv.data), KEY, 'C03 错误事件数据');
});

test('C04 Anthropic 超长块三种换行跨片形态（\\r\\n+\\r\\n、\\r\\n+\\r+\\n、\\r+\\r）：后续含凭证错误事件均须打码', T, async () => {
  const bigText = 'B'.repeat(1200 * 1024);
  const head = anMessageStart('msg_c04')
    + anEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  const deltaCore = `event: content_block_delta\ndata: ${JSON.stringify({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: bigText },
  })}`;
  const errTail = anEvent('error', {
    type: 'error',
    error: { type: 'api_error', message: `cross-eol leak ${KEY}` },
  });

  const cases = [
    ['CRLF+CRLF', [`${deltaCore}\r\n`, `\r\n${errTail}`]],
    ['CRLF+CR+LF(三片)', [`${deltaCore}\r\n`, '\r', `\n${errTail}`]],
    ['CR+CR', [`${deltaCore}\r`, `\r${errTail}`]],
  ];

  for (const [label, parts] of cases) {
    up.set(async (req, res) => {
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      await writeChunk(res, head);
      for (const p of parts) {
        await writeChunk(res, p);
        await sleep(25);
      }
      res.end();
    });

    const r = await anPost(true, { timeoutMs: 5000 });
    assert.equal(r.status, 200, `C04 ${label}: 应返回 200，实际 ${r.status}`);
    assertSseErr(r, { includes: ['***'] }, `C04 ${label}`);
    assertNoSecretWindows(r.text, KEY, `C04 ${label} 响应全文`);
  }
});

test('C05 超长无凭证正常块末尾 \\r\\n 结束不丢字节；超长 >1 MiB error 块（凭证在 200 KiB 后）直接拦截打码', T, async () => {
  // 子场景 A：> 1 MiB 合法无凭证超长块末尾 \r\n 后直接结束流，逐字节一致
  const bigClean = 'C'.repeat(1200 * 1024);
  const cleanPayload = anMessageStart('msg_c05a')
    + anEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    + `event: content_block_delta\ndata: ${JSON.stringify({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: bigClean },
    })}\r\n`;
  const cleanBuf = Buffer.from(cleanPayload, 'utf8');

  up.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, cleanBuf);
    res.end();
  });

  const rClean = await anPost(true);
  assert.equal(rClean.status, 200, `C05a 应返回 200，实际 ${rClean.status}`);
  assert.ok(rClean.buf.equals(cleanBuf), `C05a 末尾 \\r\\n 结束时不得丢字节（期望 ${cleanBuf.length}，实际 ${rClean.buf.length}）`);

  // 子场景 B：> 1 MiB 的 event: error 块，凭证藏在第 220 KiB 之后
  const paddingBefore = 'x'.repeat(220 * 1024);
  const paddingAfter = 'y'.repeat(950 * 1024);
  const hugeErrBlock = anEvent('error', {
    type: 'error',
    error: { type: 'api_error', message: `${paddingBefore} leak ${KEY} ${paddingAfter}` },
  });
  assert.ok(Buffer.byteLength(hugeErrBlock, 'utf8') > 1024 * 1024, '夹具自检：超长 error 块应 > 1 MiB');

  up.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, anMessageStart('msg_c05b'));
    await writeChunk(res, hugeErrBlock);
    res.end();
  });

  const rErr = await anPost(true);
  assert.equal(rErr.status, 200, `C05b 已发头后应返回 200 SSE，实际 ${rErr.status}`);
  assertSseErr(rErr, {}, 'C05b 超长 error 块');
  assertNoSecretWindows(collectResponseTexts(rErr), KEY, 'C05b 超长 error 块拦截');
});

test('C11 非 SSE 超长纯文本（e/d 开头）、单块混入含凭证垃圾行与无 data 的凭证字段行均不原样透传', T, async () => {
  // 1) 未发头：> 64 KiB 以 e 开头无 data: 行的含凭证纯文本
  for (const prefix of ['error_plain_', 'debug_plain_']) {
    const body = `${prefix}${'z'.repeat(70 * 1024)} ${KEY} tail`;
    up.set((req, res) => {
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      res.end(body);
    });
    const r = await anPost(true, { timeoutMs: 5000 });
    assertJsonErr(r, { status: 502, retry: 'false' }, `C11 未发头 ${prefix}`);
    assertNoSecretWindows(collectResponseTexts(r), KEY, `C11 未发头 ${prefix}`);
  }

  // 2) 已发头：单块混入含凭证垃圾行与合法 data: {"type":"ping"}
  {
    let reqRec;
    up.set(async (req, res, rec) => {
      reqRec = rec;
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      await writeChunk(res, anMessageStart('msg_c11_mix'));
      await sleep(20);
      await writeChunk(res, `junk_line_${KEY}\ndata: {"type":"ping"}\n\n`);
      const t = up.trackTimer(setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(t); return; }
        res.write(': keepalive\n\n');
      }, 25));
    });

    const tStart = performance.now();
    const r = await anPost(true, { timeoutMs: 5000 });
    assert.equal(r.status, 200, `C11 混合块已发头应为 200 SSE，实际 ${r.status}`);
    assertSseErr(r, {}, 'C11 单块混入含凭证垃圾行');
    assertNoSecretWindows(collectResponseTexts(r), KEY, 'C11 单块混入含凭证垃圾行');
    assert.ok(!r.text.includes('junk_line_'), 'C11 不应原样透传非法正文行');
    const closedAt = await reqRec.waitClosed(1500);
    assert.ok(closedAt !== null && closedAt - tStart <= 1500, 'C11 混合块拦截后 1 秒内应关闭上游连接');
  }

  // 3) 已发头：无 data: 行的带凭证字段行（event: <KEY> 与 id: <KEY>）
  for (const field of ['event', 'id']) {
    let reqRec;
    let sentAt = 0;
    up.set(async (req, res, rec) => {
      reqRec = rec;
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      await writeChunk(res, anMessageStart(`msg_c11_${field}`));
      await sleep(20);
      sentAt = performance.now();
      await writeChunk(res, `${field}: ${KEY}\n\n`);
      const t = up.trackTimer(setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(t); return; }
        res.write(': keepalive\n\n');
      }, 25));
    });

    const r = await anPost(true, { timeoutMs: 5000 });
    assert.equal(r.status, 200, `C11 ${field} 字段行已发头应为 200 SSE`);
    assertSseErr(r, {}, `C11 无 data 的 ${field}: <KEY>`);
    assertNoSecretWindows(collectResponseTexts(r), KEY, `C11 无 data 的 ${field}: <KEY>`);
    const closedAt = await reqRec.waitClosed(1500);
    assert.ok(closedAt !== null && closedAt - sentAt <= 1000, `C11 ${field}: <KEY> 拦截后 1 秒内应关闭上游连接`);
  }
});

test('C12 Anthropic 流式/非流式 200 发送 16 MiB 纯空白（1024×16 KiB 与 4096×4 KiB）：1 秒内返回 502 响应体为空', T, async () => {
  const shapes = [
    ['stream=true 1024x16KiB', true, Buffer.alloc(16 * 1024, 0x20), 1024],
    ['stream=false 4096x4KiB', false, Buffer.alloc(4 * 1024, 0x0a), 4096],
  ];

  for (const [label, stream, piece, count] of shapes) {
    up.set(async (req, res) => {
      res.writeHead(200, { 'content-type': stream ? SSE_CT : 'application/json', connection: 'close' });
      for (let i = 0; i < count; i++) {
        if (!(await writeChunk(res, piece))) return;
      }
      res.end();
    });

    const r = await anPost(stream, { timeoutMs: 15000 });
    assert.ok(r.ms < 1000, `C12 ${label}: 应在 1000ms 内完成，实际 ${Math.round(r.ms)}ms`);
    assertJsonErr(r, { status: 502, retry: 'false', includes: ['响应体为空'] }, `C12 ${label}`);
  }
});

test('C15 Anthropic 流式透传遇凭证不可改写拦截或调用方中途断开：1 秒内关闭上游连接', T, async () => {
  // 1) 凭证不可改写拦截（无 data 字段含凭证，上游继续推流）
  {
    let reqRec;
    let triggerAt = 0;
    up.set(async (req, res, rec) => {
      reqRec = rec;
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      await writeChunk(res, anMessageStart('msg_c15_redact'));
      await sleep(20);
      triggerAt = performance.now();
      await writeChunk(res, `event: bad_${KEY}\n\n`);
      const t = up.trackTimer(setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(t); return; }
        res.write('event: ping\ndata: {"type":"ping"}\n\n');
      }, 20));
    });

    const r = await anPost(true, { timeoutMs: 5000 });
    assertSseErr(r, {}, 'C15 凭证不可改写拦截');
    assertNoSecretWindows(collectResponseTexts(r), KEY, 'C15 凭证不可改写拦截');
    const closedAt = await reqRec.waitClosed(1500);
    assert.ok(
      closedAt !== null && closedAt - triggerAt <= 1000,
      `C15 拦截后 1 秒内上游连接应关闭，实际 ${closedAt === null ? '未关闭' : `${Math.round(closedAt - triggerAt)}ms`}`,
    );
  }

  // 2) 调用方中途断开，上游仍在持续推流
  {
    let reqRec;
    let abortAt = 0;
    up.set(async (req, res, rec) => {
      reqRec = rec;
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      await writeChunk(res, anMessageStart('msg_c15_abort'));
      const t = up.trackTimer(setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(t); return; }
        res.write('event: ping\ndata: {"type":"ping"}\n\n');
      }, 25));
    });

    await anPost(true, {
      onFirstChunk({ req }) {
        abortAt = performance.now();
        req.destroy();
      },
    }).catch(() => null);

    assert.ok(reqRec, 'C15 调用方断开夹具自检：上游应收到请求');
    assert.ok(abortAt > 0, 'C15 调用方断开夹具自检：应已收到首个分片后断开');
    const closedAt = await reqRec.waitClosed(1500);
    assert.ok(
      closedAt !== null && closedAt - abortAt <= 1000,
      `C15 调用方断开后 1 秒内上游连接应关闭，实际 ${closedAt === null ? '未关闭' : `${Math.round(closedAt - abortAt)}ms`}`,
    );
  }
});
