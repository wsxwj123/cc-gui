// r328-domestic-proxy 验收（二）：工具调用参数 JSON 修复/失败闭合 与 内联 <think> 兼容拆分（T05–T10）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  MODEL, SSE_CT, loadIsolatedProxies, startUpstream, sendOnce, writeChunk,
  httpPost, oaData, oaChunk, parseSse, reconstructSseBlocks, assertErrorEnvelope,
} from './lib.mjs';

const proxies = await loadIsolatedProxies();
const oaUp = await startUpstream();
const OA_KEY = 'sk-r328-toolargs-0123456789ABCDEF';
proxies.oaMod.setOpenAIUpstream({ baseURL: `${oaUp.baseURL}/v1`, apiKey: OA_KEY, model: MODEL });

after(async () => {
  await Promise.all([oaUp.close(), proxies.close()]);
});

const callOa = (stream) => httpPost(proxies.oaPort, {
  body: {
    model: MODEL,
    max_tokens: 128,
    stream,
    messages: [{ role: 'user', content: 'run' }],
  },
});

const oaToolNonStream = (name, args, finish = 'tool_calls') => JSON.stringify({
  id: 'chatcmpl_tc',
  choices: [{
    index: 0,
    message: {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: args } }],
    },
    finish_reason: finish,
  }],
  usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
});

const oaToolStream = (name, argsChunks, finish = 'tool_calls', prefixText = null) => async (_req, res) => {
  res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
  if (prefixText) {
    await writeChunk(res, oaChunk({ role: 'assistant', content: prefixText }));
  }
  await writeChunk(res, oaChunk({
    tool_calls: [{ index: 0, id: 'call_s1', type: 'function', function: { name, arguments: '' } }],
  }));
  for (const part of argsChunks) {
    await writeChunk(res, oaChunk({ tool_calls: [{ index: 0, function: { arguments: part } }] }));
  }
  if (finish !== null) {
    await writeChunk(res, oaChunk({}, finish));
    await writeChunk(res, oaData('[DONE]'));
  }
  res.end();
};

test('T05 工具参数 JSON 安全修复正例（空串、代码围栏、双重编码双向组合、引号感知单尾逗号）', async () => {
  const cases = [
    { label: '合法对象', args: '{"a":1,"s":"hello"}', expect: { a: 1, s: 'hello' } },
    { label: '顶层纯空白', args: '   \n\t  ', expect: {} },
    { label: 'Markdown json 围栏', args: '  ```json\n{"k":"v"}\n```  ', expect: { k: 'v' } },
    { label: '无语言 Markdown 围栏', args: '```\n{"k":2}\n```', expect: { k: 2 } },
    { label: '双重 JSON 编码', args: JSON.stringify('{"nested":true}'), expect: { nested: true } },
    { label: '围栏包双重编码(2层)', args: '```json\n' + JSON.stringify('{"combo":1,}') + '\n```', expect: { combo: 1 } },
    { label: '双重编码包围栏(2层)', args: JSON.stringify('```\n{"combo":2,}\n```'), expect: { combo: 2 } },
    { label: '引号感知单尾逗号', args: '{"arr":[1,2,],"lit":"keep ,} and ,]",}', expect: { arr: [1, 2], lit: 'keep ,} and ,]' } },
  ];

  for (const c of cases) {
    oaUp.set((_req, res) => sendOnce(res, 200, oaToolNonStream('demo_fn', c.args)));
    const rNs = await callOa(false);
    assert.equal(rNs.status, 200, `${c.label}(非流式) 应成功，实际 ${rNs.status}: ${rNs.text.slice(0, 260)}`);
    const block = rNs.json?.content?.find((b) => b.type === 'tool_use');
    assert.ok(block, `${c.label}(非流式) 应包含 tool_use 块`);
    assert.deepEqual(block.input, c.expect, `${c.label}(非流式) 解析结果不符`);

    oaUp.set(oaToolStream('demo_fn', [c.args.slice(0, 4), c.args.slice(4)]));
    const rSt = await callOa(true);
    assert.equal(rSt.status, 200, `${c.label}(流式) 应成功`);
    const { events, blocks } = reconstructSseBlocks(rSt.text);
    const tb = blocks.find((b) => b.type === 'tool_use');
    assert.ok(tb, `${c.label}(流式) 应包含 tool_use 块`);
    let parsed;
    try { parsed = JSON.parse(tb.inputJson); } catch {
      assert.fail(`${c.label}(流式) tool_use inputJson 应为合法 JSON，实际: ${JSON.stringify(tb.inputJson)}`);
    }
    assert.deepEqual(parsed, c.expect, `${c.label}(流式) 解析结果不符`);
    assert.ok(events.some((e) => e.event === 'message_stop'), `${c.label}(流式) 应正常发送 message_stop`);
  }
});

test('T06 工具参数 JSON 严格失败闭合（未开流/非流式）：拒修返 502 + invalid_tool_args 且禁回显原文', async () => {
  const SECRET_SENTINEL = 'SENTINEL_CORRUPT_FRAGMENT_9988';
  const badCases = [
    { label: 'length 截断', args: `{"x":"${SECRET_SENTINEL}"}`, finish: 'length' },
    { label: 'max_tokens 截断', args: '{}', finish: 'max_tokens' },
    { label: '未闭合花括号', args: `{"x":"${SECRET_SENTINEL}"`, finish: 'tool_calls' },
    { label: '未闭合引号', args: `{"x":"${SECRET_SENTINEL}`, finish: 'tool_calls' },
    { label: '冒号后缺值', args: `{"${SECRET_SENTINEL}":}`, finish: 'tool_calls' },
    { label: '尾随多余右括号', args: `{"x":"${SECRET_SENTINEL}"}}`, finish: 'tool_calls' },
    { label: '尾随相同第二对象', args: `{"x":"${SECRET_SENTINEL}"}{"x":"${SECRET_SENTINEL}"}`, finish: 'tool_calls' },
    { label: '连续双逗号', args: `{"x":"${SECRET_SENTINEL}",,}`, finish: 'tool_calls' },
    { label: '解包后空串', args: JSON.stringify('   '), finish: 'tool_calls' },
    { label: '非对象数组', args: `["${SECRET_SENTINEL}"]`, finish: 'tool_calls' },
    { label: '超过 256 KiB', args: JSON.stringify({ pad: `${SECRET_SENTINEL}${'z'.repeat(262150)}` }), finish: 'tool_calls' },
  ];

  for (const c of badCases) {
    const toolName = 'strict_closed_tool';
    oaUp.set((_req, res) => sendOnce(res, 200, oaToolNonStream(toolName, c.args, c.finish)));
    const r = await callOa(false);
    const msg = assertErrorEnvelope(r, {
      status: 502,
      category: 'invalid_tool_args',
      retry: 'false',
      errType: 'api_error',
    }, `T06[${c.label}]`);
    assert.ok(msg.includes(toolName), `T06[${c.label}]: 错误文本应包含工具名 ${toolName}，实际: ${msg}`);
    assert.match(msg, /[\u4e00-\u9fa5]/, `T06[${c.label}]: 错误文本应含中文原因，实际: ${msg}`);
    assert.ok(!msg.includes(SECRET_SENTINEL), `T06[${c.label}]: 严禁回显损坏参数原文`);
  }

  // 流式异常中断（无 finish_reason、无 [DONE]）且尚未发正文
  oaUp.set(oaToolStream('abrupt_tool', [`{"k":"${SECRET_SENTINEL}"}`], null, null));
  const rAbrupt = await callOa(true);
  const msgAbrupt = assertErrorEnvelope(rAbrupt, {
    status: 502,
    category: 'invalid_tool_args',
    retry: 'false',
    errType: 'api_error',
  }, 'T06[流异常中断]');
  assert.ok(msgAbrupt.includes('abrupt_tool'), `应含工具名，实际: ${msgAbrupt}`);
  assert.ok(!msgAbrupt.includes(SECRET_SENTINEL), '严禁回显损坏参数原文');
});

test('T07 工具参数 JSON 流已开块失败闭合：发 event:error、无损坏增量、无 message_stop、禁回显原文', async () => {
  const SENTINEL = 'BROKEN_STREAM_PAYLOAD_7766';
  oaUp.set(oaToolStream('midstream_bad_tool', [`{"bad":"${SENTINEL}`], 'length', '先输出一段正常正文'));
  const r = await callOa(true);
  assert.equal(r.status, 200, '已开出文本块后 HTTP 状态码为 200 SSE 流');
  const events = parseSse(r.text);
  assert.ok(events.some((e) => e.event === 'content_block_delta' && e.data?.delta?.type === 'text_delta'), '应保留前置文本增量');
  assert.ok(!events.some((e) => e.data?.delta?.type === 'input_json_delta'), '严禁发出损坏工具调用的参数增量');
  assert.ok(!events.some((e) => e.event === 'message_stop'), '损坏中止后严禁发送 message_stop');
  const errEv = events.find((e) => e.event === 'error');
  assert.ok(errEv, `流已开块损坏必须发送 SSE event: error，实际尾部: ${r.text.slice(-300)}`);
  assert.equal(errEv.data?.type, 'error');
  assert.equal(errEv.data?.error?.type, 'api_error');
  const msg = String(errEv.data?.error?.message || '');
  assert.ok(msg.includes('midstream_bad_tool'), `错误文本应包含工具名，实际: ${msg}`);
  assert.match(msg, /[\u4e00-\u9fa5]/, `错误文本应包含中文原因，实际: ${msg}`);
  assert.ok(!r.text.includes(SENTINEL), '流事件中严禁回显损坏参数原文');
});

test('T08 <think> 跨 chunk 任意拆分、大小写不敏感、非目标标签保护与流式/非流式完全一致', async () => {
  const content = '前<THINK>推理内容</Think>中<table><tr></tr></table><thinking_style>a</thinking_style><think-box>b</think-box><thought>c</thought>后';
  oaUp.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    id: 'chatcmpl_th1',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 10, total_tokens: 12 },
  })));
  const rNs = await callOa(false);
  assert.equal(rNs.status, 200);
  const nsBlocks = rNs.json?.content || [];
  assert.equal(nsBlocks[0]?.type, 'text');
  assert.equal(nsBlocks[0]?.text, '前');
  assert.equal(nsBlocks[1]?.type, 'thinking');
  assert.equal(nsBlocks[1]?.thinking, '推理内容');
  assert.equal(nsBlocks[2]?.type, 'text');
  assert.equal(nsBlocks[2]?.text, '中<table><tr></tr></table><thinking_style>a</thinking_style><think-box>b</think-box><thought>c</thought>后');

  // 按逐字符（极端跨片拆分）流式发送
  oaUp.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    for (const ch of [...content]) {
      await writeChunk(res, oaChunk({ content: ch }));
    }
    await writeChunk(res, oaChunk({}, 'stop'));
    await writeChunk(res, oaData('[DONE]'));
    res.end();
  });
  const rSt = await callOa(true);
  assert.equal(rSt.status, 200);
  const { blocks: stBlocks } = reconstructSseBlocks(rSt.text);
  assert.equal(stBlocks.length, nsBlocks.length, '流式与非流式语义块数量必须一致');
  for (let i = 0; i < stBlocks.length; i += 1) {
    assert.equal(stBlocks[i].index, i, `块序号应从 0 严格连续，位置 ${i} 实际 ${stBlocks[i].index}`);
    assert.equal(stBlocks[i].type, nsBlocks[i].type);
    if (nsBlocks[i].type === 'thinking') assert.equal(stBlocks[i].thinking, nsBlocks[i].thinking);
    else assert.equal(stBlocks[i].text, nsBlocks[i].text);
  }
});

test('T09 <think> 围栏代码块与行内反引号保护、未闭合行内反引号空行复位与紧贴 </think> 围栏', async () => {
  const sample = [
    '```markdown',
    '<think>围栏内字面</think>',
    '```',
    '行内 `<think>字面</think>` 正文',
    '未闭合反引号 `abc',
    '',
    '<think>复位后真思考</think>~~~txt',
    '<think>波浪围栏内字面</think>',
    '~~~',
  ].join('\n');

  oaUp.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    // 刻意按 5 字符切片跨围栏与标签边界
    for (let i = 0; i < sample.length; i += 5) {
      await writeChunk(res, oaChunk({ content: sample.slice(i, i + 5) }));
    }
    await writeChunk(res, oaChunk({}, 'stop'));
    await writeChunk(res, oaData('[DONE]'));
    res.end();
  });

  const r = await callOa(true);
  assert.equal(r.status, 200);
  const { blocks } = reconstructSseBlocks(r.text);
  const thinkingTexts = blocks.filter((b) => b.type === 'thinking').map((b) => b.thinking);
  const plainText = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');

  assert.deepEqual(thinkingTexts, ['复位后真思考'], '仅有空行复位后的真 <think> 应拆出为 thinking 块');
  assert.ok(plainText.includes('<think>围栏内字面</think>'), '反引号围栏内 <think> 必须按字面输出');
  assert.ok(plainText.includes('`<think>字面</think>`'), '行内反引号内 <think> 必须按字面输出');
  assert.ok(plainText.includes('<think>波浪围栏内字面</think>'), '紧贴 </think> 后的波浪号围栏内标签必须按字面输出');
});

test('T10 <think> 纯空白丢弃、未闭合冲刷、孤立 </think> 保留与 reasoning_content 双通道共存', async () => {
  // 1) 纯空白思考段统一丢弃 + 孤立 </think> 保留正文
  const wsAndOrphan = '<think>  \n\t </think>正文</think>尾';
  oaUp.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    id: 'chatcmpl_ws',
    choices: [{ index: 0, message: { role: 'assistant', content: wsAndOrphan }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  })));
  const rWs = await callOa(false);
  assert.equal(rWs.status, 200);
  assert.deepEqual(rWs.json?.content, [{ type: 'text', text: '正文</think>尾' }]);

  // 2) 未闭合 <think> 流结束冲刷为 thinking 块不丢失
  oaUp.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, oaChunk({ content: '开头<think>未闭合思考' }));
    await writeChunk(res, oaChunk({}, 'stop'));
    await writeChunk(res, oaData('[DONE]'));
    res.end();
  });
  const rOpen = await callOa(true);
  const { blocks: openBlocks } = reconstructSseBlocks(rOpen.text);
  assert.equal(openBlocks[0]?.type, 'text');
  assert.equal(openBlocks[0]?.text, '开头');
  assert.equal(openBlocks[1]?.type, 'thinking');
  assert.equal(openBlocks[1]?.thinking, '未闭合思考');

  // 3) reasoning_content 与内联 <think>（含半截标签前缀）双通道共存
  oaUp.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, oaChunk({ content: '甲<th' }));
    await writeChunk(res, oaChunk({ reasoning_content: '外置思考' }));
    await writeChunk(res, oaChunk({ content: '<think>内联思考</think>乙' }));
    await writeChunk(res, oaChunk({}, 'stop'));
    await writeChunk(res, oaData('[DONE]'));
    res.end();
  });
  const rDual = await callOa(true);
  assert.equal(rDual.status, 200, `双通道流式响应应为 200，实际 ${rDual.status}`);
  const { events: dualEvents, blocks: dualBlocks } = reconstructSseBlocks(rDual.text);
  assert.ok(dualEvents.some((e) => e.event === 'message_stop'), '双通道流式响应应正常结束并发送 message_stop');
  assert.ok(dualBlocks.length >= 3, `双通道应至少产出 [text, thinking..., text] 语义块，实际 ${JSON.stringify(dualBlocks)}`);
  for (let i = 0; i < dualBlocks.length; i += 1) {
    assert.equal(dualBlocks[i].index, i, `双通道块序号应从 0 严格连续，位置 ${i} 实际 ${dualBlocks[i].index}`);
  }
  assert.equal(dualBlocks[0]?.type, 'text', `首块应为 text，实际 ${JSON.stringify(dualBlocks[0])}`);
  assert.equal(dualBlocks[0]?.text, '甲<th', `半截标签前缀应按到达顺序先冲刷至正文且不丢字节，实际 ${JSON.stringify(dualBlocks[0]?.text)}`);
  const midBlocks = dualBlocks.slice(1, -1);
  assert.ok(
    midBlocks.length >= 1 && midBlocks.every((b) => b.type === 'thinking' && b.thinking.trim().length > 0),
    `中间块应全部为非空 thinking 块，实际 ${JSON.stringify(midBlocks)}`,
  );
  const midThinking = midBlocks.map((b) => b.thinking).join('');
  assert.equal(midThinking, '外置思考内联思考', `外置思考与内联思考应按到达顺序完整输出且标签状态未损坏，实际 ${JSON.stringify(midThinking)}`);
  const lastBlock = dualBlocks[dualBlocks.length - 1];
  assert.equal(lastBlock?.type, 'text', `尾块应为 text，实际 ${JSON.stringify(lastBlock)}`);
  assert.equal(lastBlock?.text, '乙', `闭合 </think> 后的正文应完整输出，实际 ${JSON.stringify(lastBlock?.text)}`);
  const allText = dualBlocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
  assert.equal(allText, '甲<th乙', `双通道正文不应丢字节或乱序，实际 ${JSON.stringify(allText)}`);
  assert.ok(
    !allText.includes('<think>') && !allText.includes('</think>')
      && !midThinking.includes('<think>') && !midThinking.includes('</think>'),
    `不应残留未解释的 <think> 或 </think>，text=${JSON.stringify(allText)}, thinking=${JSON.stringify(midThinking)}`,
  );
});
