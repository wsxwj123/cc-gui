#!/usr/bin/env node
// 单测:R240-11 第 5 条——OpenAI 转换代理流式解析失败达上限时写 SSE error 事件(不再按正常 end_turn 收尾);
// 空负载的 data: 行(个别中转用作心跳)不计入解析失败次数。覆盖:流式转换(① 心跳不计数、② 达上限写 SSE error、
// ③ 1023 次边界不误伤、④ 未发流即达上限仍是第 3 类 502 JSON)、非流式聚合应答里的空负载心跳(⑤)。
// 错标 Content-Type 的回放在 check-r240-security-fixes.mjs 里同步断言。
// 只连本机回环上的假中转。
// Run: node tests/unit/check-r240-11-sse-parse.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { errorTypeForStatus, UNRECOGNIZED_PREFIX } from '../../server/utils/upstream-errors.js';
import { startOpenAIProxy, setOpenAIUpstream } from '../../server/services/openai-proxy.js';

const KEY = 'sk-fake-test+ab/CD=0123456789abcdefABCDEF';
const FIXED = '上游流解析失败次数过多,回复不完整,已中止';
let passed = 0;
const ok = () => { passed += 1; };

let reply = null;
const upstream = http.createServer((req, res) => {
  req.resume();
  res.on('error', () => {});
  req.on('end', async () => {
    res.writeHead(200, { 'content-type': reply.ct });
    for (const c of reply.chunks) { res.write(c); await new Promise((r) => setImmediate(r)); }
    res.end();
  });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
setOpenAIUpstream({ baseURL: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: KEY, model: 'test-model' });
const port = await startOpenAIProxy(0);
const post = async (stream, chunks, ct) => {
  reply = { chunks, ct };
  const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'k', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-test', max_tokens: 16, stream, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, retry: r.headers.get('x-should-retry'), text: buf.toString('utf8') };
};
const chunkLine = (t, finish = null) => 'data: ' + JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: t }, finish_reason: finish }] }) + '\n\n';
const DONE = 'data: [DONE]\n\n';
const SSE_CT = 'text/event-stream';
const BAD = 'data: ' + KEY + '\n'; // 不可解析的 data: 行,带凭证片段
const errEvent = (text) => {
  const i = text.lastIndexOf('event: error\n');
  if (i < 0) return null;
  const line = text.slice(i).split('\n').find((l) => l.startsWith('data: '));
  return line ? JSON.parse(line.slice(6)) : null;
};

try {
  // ① 空负载 data: 行(心跳)不计失败:1100+ 次也不截断,后续内容与正常收尾都在
  {
    const heartbeats = 'data:\n'.repeat(600) + 'data:   \n'.repeat(500) + 'data:\r\n'.repeat(50);
    const r = await post(true, [chunkLine('前') + heartbeats + chunkLine('后') + DONE], SSE_CT);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('"text":"前"') && r.text.includes('"text":"后"'), '心跳之后的内容仍转换');
    assert.ok(r.text.includes('"stop_reason":"end_turn"') && r.text.includes('event: message_stop'), '照常收尾');
    assert.ok(!r.text.includes('event: error'), '不写错误事件');
    ok();
  }
  // ② 已发流后解析失败到上限:写 SSE error 事件后结束;不是正常 end_turn/message_stop;不带坏行原文与凭证
  {
    const r = await post(true, [chunkLine('前半') + BAD.repeat(1100) + chunkLine('后半') + DONE], SSE_CT);
    assert.equal(r.status, 200, '已开始发流,HTTP 状态仍是 200');
    assert.ok(r.text.includes('"text":"前半"'), '已收到内容保留');
    assert.ok(!r.text.includes('后半'), '达上限后的内容不再处理');
    assert.ok(!r.text.includes('event: message_stop'), '不再写 message_stop');
    assert.ok(!r.text.includes('"stop_reason":"end_turn"'), '不再按正常 end_turn 收尾');
    const e = errEvent(r.text);
    assert.ok(e, '应写 event: error');
    assert.equal(e.type, 'error');
    assert.equal(e.error?.type, errorTypeForStatus(502));
    assert.equal(e.error?.message, FIXED);
    assert.ok(!r.text.includes('sk-fake-test+ab'), '错误事件不带坏行原文与凭证');
    ok();
  }
  // ③ 1023 次失败的边界:未到上限不截断,后续内容与正常收尾都在
  {
    const r = await post(true, [chunkLine('前') + BAD.repeat(1023) + chunkLine('后') + DONE], SSE_CT);
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('"text":"后"') && r.text.includes('event: message_stop') && !r.text.includes('event: error'), '1023 次不误伤');
    ok();
  }
  // ④ 未发流就达上限:仍是第 3 类 502 JSON(非 200),不是 SSE error 事件
  {
    const r = await post(true, [BAD.repeat(1100) + chunkLine('后') + DONE], SSE_CT);
    assert.equal(r.status, 502);
    assert.equal(r.retry, 'false');
    const j = JSON.parse(r.text);
    assert.equal(j.type, 'error');
    assert.ok(j.error.message.startsWith(UNRECOGNIZED_PREFIX), j.error.message.slice(0, 60));
    assert.ok(!r.text.includes('event: error') && !r.text.includes('sk-fake-test+ab'));
    ok();
  }
  // ⑤ 非流式聚合应答里空负载 data: 行同样不计失败(心跳之后内容齐全)
  {
    const r = await post(false, [chunkLine('前') + 'data:\n'.repeat(1100) + chunkLine('后', 'stop') + DONE], 'text/plain');
    assert.equal(r.status, 200);
    const j = JSON.parse(r.text);
    assert.equal(j.type, 'message');
    assert.equal(j.content[0].text, '前后');
    assert.equal(j.stop_reason, 'end_turn');
    ok();
  }
  console.log(`check-r240-11-sse-parse: ${passed} 项通过`);
  process.exit(0); // 代理监听没有停止接口,成功跑完显式退出;断言失败按未捕获异常退出码 1 退出
} finally {
  upstream.close();
}
