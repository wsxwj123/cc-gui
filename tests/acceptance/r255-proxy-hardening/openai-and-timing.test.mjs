// r255-proxy-hardening 黑盒验收（三）：OpenAI 6 MiB 超长单行与多字节中文、流式连接释放与公开计时接口（C13–C14、C22–C23）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  scrubProxyEnv, assertSafePort, startUpstream, writeChunk, sendOnce, httpPost, msgBody,
  anEvent, anMessageStart, anNormalTail, oaData, oaChunk, parseSse, SSE_CT, MODEL, sleep,
  assertJsonErr, assertSseErr,
} from './lib.mjs';

scrubProxyEnv();

const oaMod = await import(new URL('../../../server/services/openai-proxy.js', import.meta.url).href);
const anMod = await import(new URL('../../../server/services/anthropic-proxy.js', import.meta.url).href);
const timingMod = await import(new URL('../../../server/utils/proxy-timing.js', import.meta.url).href);

const { resetProxyTimingForTest, claimProxyTiming } = timingMod;
assert.equal(typeof resetProxyTimingForTest, 'function', '公开计时模块应导出 resetProxyTimingForTest');
assert.equal(typeof claimProxyTiming, 'function', '公开计时模块应导出 claimProxyTiming');

const oaUp = await startUpstream();
const anUp = await startUpstream();
const oaPort = assertSafePort(await oaMod.startOpenAIProxy(0), 'OpenAI 代理');
const anPort = assertSafePort(await anMod.startAnthropicProxy(0), 'Anthropic 代理');

const OA_KEY = 'sk-r255-oa-timing-0123456789ABCDEFghij';
const AN_KEY = 'sk-r255-an-timing-0123456789ABCDEFghij';
oaMod.setOpenAIUpstream({ baseURL: `http://127.0.0.1:${oaUp.port}/v1`, apiKey: OA_KEY, model: MODEL });
anMod.setAnthropicUpstream({ baseURL: `http://127.0.0.1:${anUp.port}`, authToken: AN_KEY });

after(async () => {
  await Promise.all([oaUp.close(), anUp.close()]);
});

const oaPost = (stream = true, opts = {}) =>
  httpPost(oaPort, { path: '/v1/messages', body: msgBody({ stream }), ...opts });
const anPost = (stream = true, opts = {}) =>
  httpPost(anPort, { path: '/v1/messages?beta=true', body: msgBody({ stream }), ...opts });

/** 轮询极短窗口认领正常请求的计时记录（规避响应尾字节先于服务端 finish 回调到达的微秒级竞态） */
async function claimEventually(msgId, maxWaitMs = 200) {
  const deadline = performance.now() + maxWaitMs;
  while (true) {
    const rec = claimProxyTiming(msgId);
    if (rec !== null) return rec;
    if (performance.now() >= deadline) return null;
    await sleep(10);
  }
}

const T = { timeout: 30000 };

test('C13 OpenAI 流式 6 MiB 无换行超长单行 1 秒内返回 502；跨块多字节中文前后夹长行还原无乱码', T, async () => {
  // 1) 6 MiB 无换行单行（分 1536×4 KiB 到达），1 秒内返回 502 + x-should-retry: false
  const prefix = Buffer.from('data: ', 'utf8');
  const block4k = Buffer.alloc(4 * 1024, 0x61); // 'a'
  const blocks = 1536; // 6 MiB

  up_c13_long: {
    oaUp.set(async (req, res) => {
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      if (!(await writeChunk(res, prefix))) return;
      for (let i = 0; i < blocks; i++) {
        if (!(await writeChunk(res, block4k))) return;
      }
      res.end();
    });

    const r = await oaPost(true, { timeoutMs: 15000 });
    assert.ok(r.ms < 1000, `C13 6 MiB 无换行单行应在 1000ms 内完成，实际 ${Math.round(r.ms)}ms`);
    assertJsonErr(r, { status: 502, retry: 'false' }, 'C13 6 MiB 无换行超长单行');
    break up_c13_long;
  }

  // 2) 长行前后夹跨 chunk 多字节 UTF-8 中文/Emoji 内容块，完整还原无乱码
  const beforeCn = '前置中文多字节验证🚀甲乙丙';
  const afterCn = '后置中文多字节验证🎯丁戊己';
  const beforeLine = Buffer.from(oaChunk({ content: beforeCn }), 'utf8');
  const longComment = Buffer.from(`: ${'k'.repeat(128 * 1024)}\n\n`, 'utf8');
  const afterLine = Buffer.from(oaChunk({ content: afterCn }) + oaChunk({}, 'stop') + oaData('[DONE]'), 'utf8');

  // 刻意在 UTF-8 多字节字符中间切开 chunk
  const beforeIdx = beforeLine.indexOf(Buffer.from('中', 'utf8')) + 1;
  const beforeEmojiIdx = beforeLine.indexOf(Buffer.from('🚀', 'utf8')) + 2;
  const afterIdx = afterLine.indexOf(Buffer.from('🎯', 'utf8')) + 2;

  oaUp.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, beforeLine.subarray(0, beforeIdx));
    await writeChunk(res, beforeLine.subarray(beforeIdx, beforeEmojiIdx));
    await writeChunk(res, beforeLine.subarray(beforeEmojiIdx));
    await writeChunk(res, longComment);
    await writeChunk(res, afterLine.subarray(0, afterIdx));
    await writeChunk(res, afterLine.subarray(afterIdx));
    res.end();
  });

  const rCn = await oaPost(true);
  assert.equal(rCn.status, 200, `C13 跨块中文应返回 200，实际 ${rCn.status}`);
  const textOut = parseSse(rCn.text)
    .filter((e) => e.event === 'content_block_delta' && e.data?.delta?.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(textOut, beforeCn + afterCn, `C13 跨块多字节中文应完整还原无乱码，实际: ${JSON.stringify(textOut)}`);
  assert.ok(!textOut.includes('\ufffd'), 'C13 输出不应包含 UTF-8 替换乱码符 U+FFFD');
});

test('C14 OpenAI 流式遇未发流/已发流 error、解析失败达上限或调用方断开：1 秒内关闭上游连接', T, async () => {
  const pushForever = (res, payload) => {
    const t = oaUp.trackTimer(setInterval(() => {
      if (res.destroyed || res.writableEnded) { clearInterval(t); return; }
      try { res.write(payload); } catch { clearInterval(t); }
    }, 15));
  };

  // 1) 未发流即遇流内 error，上游继续推送大量数据
  {
    let reqRec;
    let triggerAt = 0;
    oaUp.set(async (req, res, rec) => {
      reqRec = rec;
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      triggerAt = performance.now();
      await writeChunk(res, oaData({ error: { message: 'early oa stream error' } }));
      pushForever(res, oaChunk({ content: 'extra-data-' + 'x'.repeat(2048) }));
    });
    const r = await oaPost(true);
    assertJsonErr(r, { status: 502, retry: 'false', includes: ['early oa stream error'] }, 'C14 未发流 error');
    const closedAt = await reqRec.waitClosed(1500);
    assert.ok(
      closedAt !== null && closedAt - triggerAt <= 1000,
      `C14 未发流 error 后 1 秒内上游连接应关闭，实际 ${closedAt === null ? '未关闭' : `${Math.round(closedAt - triggerAt)}ms`}`,
    );
  }

  // 2) 已发流后遇流内 error，上游继续推送大量数据
  {
    let reqRec;
    let triggerAt = 0;
    oaUp.set(async (req, res, rec) => {
      reqRec = rec;
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      await writeChunk(res, oaChunk({ content: '开场白' }));
      await sleep(25);
      triggerAt = performance.now();
      await writeChunk(res, oaData({ error: { message: 'mid oa stream error' } }));
      pushForever(res, oaChunk({ content: 'more-data-' + 'y'.repeat(2048) }));
    });
    const r = await oaPost(true);
    assert.equal(r.status, 200, 'C14 已发流 error 应为 200 SSE');
    assertSseErr(r, { includes: ['mid oa stream error'] }, 'C14 已发流 error');
    const closedAt = await reqRec.waitClosed(1500);
    assert.ok(
      closedAt !== null && closedAt - triggerAt <= 1000,
      `C14 已发流 error 后 1 秒内上游连接应关闭，实际 ${closedAt === null ? '未关闭' : `${Math.round(closedAt - triggerAt)}ms`}`,
    );
  }

  // 3) 解析失败达上限，上游持续推送损坏数据行
  {
    let reqRec;
    let finishClientAt = 0;
    oaUp.set(async (req, res, rec) => {
      reqRec = rec;
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      await writeChunk(res, oaChunk({ content: '首段' }));
      await sleep(20);
      // 连续发送足够多非法 JSON 数据行触发解析失败上限并持续推送
      const badBatch = 'data: {not-valid-json\n\n'.repeat(30);
      await writeChunk(res, badBatch);
      pushForever(res, 'data: {still-bad-json\n\n');
    });
    const r = await oaPost(true);
    finishClientAt = performance.now();
    assert.equal(r.status, 200, 'C14 已发流解析失败达上限应为 200 SSE');
    assertSseErr(r, {}, 'C14 解析失败达上限');
    const closedAt = await reqRec.waitClosed(1500);
    assert.ok(
      closedAt !== null && closedAt - finishClientAt <= 1000,
      `C14 解析失败达上限后 1 秒内上游连接应关闭，实际 ${closedAt === null ? '未关闭' : `${Math.round(closedAt - finishClientAt)}ms`}`,
    );
  }

  // 4) 调用方中途断开，上游持续推送
  {
    let reqRec;
    let abortAt = 0;
    oaUp.set(async (req, res, rec) => {
      reqRec = rec;
      res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
      await writeChunk(res, oaChunk({ content: '第一句' }));
      pushForever(res, oaChunk({ content: '续写' }));
    });
    await oaPost(true, {
      onFirstChunk({ req }) {
        abortAt = performance.now();
        req.destroy();
      },
    }).catch(() => null);
    assert.ok(reqRec && abortAt > 0, 'C14 调用方断开夹具自检：应已收到首块并断开');
    const closedAt = await reqRec.waitClosed(1500);
    assert.ok(
      closedAt !== null && closedAt - abortAt <= 1000,
      `C14 调用方断开后 1 秒内上游连接应关闭，实际 ${closedAt === null ? '未关闭' : `${Math.round(closedAt - abortAt)}ms`}`,
    );
  }
});

test('C22 OpenAI 转换代理公开计时接口：正常纯工具调用流可认领准确计时，中途出错中止作废且不串入后续请求', T, async () => {
  resetProxyTimingForTest();

  // 1) 正常流式回复（纯工具调用攒包，无 text content）
  oaUp.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await sleep(15);
    await writeChunk(res, oaChunk({
      tool_calls: [{ index: 0, id: 'call_r255_1', type: 'function', function: { name: 'lookup', arguments: '' } }],
    }));
    await sleep(15);
    await writeChunk(res, oaChunk({ tool_calls: [{ index: 0, function: { arguments: '{"q":"ok"}' } }] }));
    await writeChunk(res, oaChunk({}, 'tool_calls', { usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 } }));
    await writeChunk(res, oaData('[DONE]'));
    res.end();
  });

  const r1 = await oaPost(true);
  assert.equal(r1.status, 200, `C22 正常工具流应为 200，实际 ${r1.status}`);
  const ev1 = parseSse(r1.text);
  const msgId1 = ev1.find((e) => e.event === 'message_start')?.data?.message?.id;
  assert.equal(typeof msgId1, 'string', 'C22 正常流应含 message_start.message.id');
  const t1 = await claimEventually(msgId1);
  assert.ok(t1, `C22 正常工具调用流应能通过 claimProxyTiming(${msgId1}) 认领计时记录`);
  assert.equal(t1.msgId, msgId1, 'C22 t1.msgId 应匹配');
  assert.equal(t1.aborted, false, 'C22 t1.aborted 应为 false');
  assert.ok(typeof t1.requestStartMs === 'number' && t1.requestStartMs > 0, `C22 requestStartMs 应为正毫秒数，实际 ${t1.requestStartMs}`);
  assert.ok(typeof t1.firstContentMs === 'number' && t1.firstContentMs >= t1.requestStartMs, `C22 firstContentMs(${t1.firstContentMs}) 应 >= requestStartMs(${t1.requestStartMs})`);
  assert.ok(typeof t1.finishedMs === 'number' && t1.finishedMs >= t1.firstContentMs, `C22 finishedMs(${t1.finishedMs}) 应 >= firstContentMs(${t1.firstContentMs})`);
  assert.equal(claimProxyTiming(msgId1), null, 'C22 认领后应消费该记录，二次认领返回 null');

  // 2) 中途出错中止的流式请求 -> 计时记录必须作废（返回 null）
  oaUp.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, oaChunk({ content: '部分输出' }));
    await sleep(15);
    await writeChunk(res, oaData({ error: { message: 'stream aborted mid-way' } }));
    res.end();
  });

  const rErr = await oaPost(true);
  assertSseErr(rErr, { includes: ['stream aborted mid-way'] }, 'C22 中途出错流');
  const errMsgId = parseSse(rErr.text).find((e) => e.event === 'message_start')?.data?.message?.id;
  assert.equal(typeof errMsgId, 'string', 'C22 中途出错流应已发出 message_start.message.id');
  await sleep(30);
  assert.equal(claimProxyTiming(errMsgId), null, `C22 中途出错中止请求 (${errMsgId}) 必须作废计时并返回 null`);

  // 3) 紧随其后的正常流式请求不受污染、不串号
  oaUp.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, oaChunk({ content: '恢复正常' }));
    await writeChunk(res, oaChunk({}, 'stop'));
    await writeChunk(res, oaData('[DONE]'));
    res.end();
  });

  const r3 = await oaPost(true);
  assert.equal(r3.status, 200, 'C22 后续正常流应返回 200');
  const msgId3 = parseSse(r3.text).find((e) => e.event === 'message_start')?.data?.message?.id;
  assert.ok(msgId3 && msgId3 !== errMsgId && msgId3 !== msgId1, 'C22 后续正常流 msgId 应独立');
  const t3 = await claimEventually(msgId3);
  assert.ok(t3, `C22 后续正常流应能认领自身计时 (${msgId3})`);
  assert.equal(t3.msgId, msgId3);
  assert.equal(t3.aborted, false);
  assert.ok(t3.requestStartMs >= t1.finishedMs, 'C22 后续请求计时应晚于首个完成请求，无串号');
});

test('C23 Anthropic 格式代理公开计时接口：正常流式/非流式可认领，流内凭证不可改写中止返回 null', T, async () => {
  resetProxyTimingForTest();

  // 1) 正常流式
  const streamId = 'msg_r255_c23_stream';
  anUp.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, anMessageStart(streamId));
    await sleep(15);
    await writeChunk(res, anNormalTail('流式回复'));
    res.end();
  });
  const rStream = await anPost(true);
  assert.equal(rStream.status, 200, `C23 正常流式应为 200，实际 ${rStream.status}`);
  const ts = await claimEventually(streamId);
  assert.ok(ts, `C23 Anthropic 正常流式应可认领计时 (${streamId})`);
  assert.equal(ts.msgId, streamId);
  assert.equal(ts.aborted, false);
  assert.ok(typeof ts.requestStartMs === 'number' && ts.requestStartMs > 0);
  assert.equal(claimProxyTiming(streamId), null, 'C23 认领后应消费该记录');

  // 2) 正常非流式
  const nonStreamId = 'msg_r255_c23_nonstream';
  const msgJson = JSON.stringify({
    id: nonStreamId,
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content: [{ type: 'text', text: '非流式回复' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 4, output_tokens: 6 },
  });
  anUp.set((req, res) => sendOnce(res, 200, msgJson, 'application/json'));
  const rNon = await anPost(false);
  assert.equal(rNon.status, 200, `C23 正常非流式应为 200，实际 ${rNon.status}`);
  const tn = await claimEventually(nonStreamId);
  assert.ok(tn, `C23 Anthropic 正常非流式应可认领计时 (${nonStreamId})`);
  assert.equal(tn.msgId, nonStreamId);
  assert.equal(tn.aborted, false);
  assert.equal(tn.nonStreaming, true, 'C23 非流式计时 nonStreaming 应为 true');
  assert.ok(typeof tn.requestStartMs === 'number' && tn.requestStartMs > 0);
  assert.ok(typeof tn.finishedMs === 'number' && tn.finishedMs >= tn.requestStartMs);

  // 3) 流内因凭证不可改写而中止 -> 计时必须作废返回 null
  const abortId = 'msg_r255_c23_abort';
  anUp.set(async (req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, anMessageStart(abortId));
    await sleep(15);
    await writeChunk(res, `event: leak_${AN_KEY}\n\n`);
    res.end();
  });
  const rAbort = await anPost(true);
  assertSseErr(rAbort, {}, 'C23 流内凭证不可改写中止');
  await sleep(30);
  assert.equal(claimProxyTiming(abortId), null, `C23 凭证拦截中止请求 (${abortId}) 计时必须返回 null`);
});
