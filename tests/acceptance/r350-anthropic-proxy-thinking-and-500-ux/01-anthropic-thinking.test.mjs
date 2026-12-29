// r350 黑盒验收（一）：Anthropic 透传代理思考块保留、合并与反应式 400 自愈（B01–B07）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  startUpstream,
  startIsolatedServer,
  activateProvider,
  sendOnce,
  httpPost,
  credsOf,
  makeAnthropicOkBody,
} from './lib.mjs';

const MODEL = 'r350-an-model';
const K_MAIN = 'sk-r350-an-main-000111222333';
const K_BACKUP = 'sk-r350-an-backup-444555666777';

const anUp = await startUpstream();
const srv = await startIsolatedServer({ tag: 'r350-an' });
const single = await activateProvider(srv, {
  name: 'R350 Anthropic Single',
  type: 'anthropic',
  baseURL: anUp.baseURL,
  apiKey: K_MAIN,
  models: [MODEL],
});
const pool = await activateProvider(srv, {
  name: 'R350 Anthropic Pool',
  type: 'anthropic',
  baseURL: anUp.baseURL,
  apiKey: K_MAIN,
  apiKeys: [{ id: 'b1', key: K_BACKUP, enabled: true }],
  keyPoolStrategy: 'failover',
  models: [MODEL],
});

after(async () => {
  await Promise.all([anUp.close(), srv.stop()]);
});

const resetPool = () => srv.api('POST', `/api/custom-providers/${pool.id}/key-pool/reset`, {});
const getKeyPool = async () => (await srv.api('GET', `/api/custom-providers/${pool.id}/key-pool`)).json?.keyPool || [];

const callAn = (body, proxyPort = pool.proxyPort) => httpPost(proxyPort, {
  path: '/v1/messages',
  body: { model: MODEL, max_tokens: 128, stream: false, ...body },
});

const extractText = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
  return '';
};

test('B01 非空 thinking 块带空 signature:"" 与 tool_use 透传上游并原样保留', async () => {
  anUp.set((_req, res) => sendOnce(res, 200, makeAnthropicOkBody('b01-ok', MODEL)));
  const r = await callAn({
    messages: [
      { role: 'user', content: '查北京天气' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '先调用天气查询工具', signature: '' },
          { type: 'tool_use', id: 'tu_b01_1', name: 'get_weather', input: { city: '北京' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_b01_1', content: '晴' }] },
    ],
  });
  assert.equal(r.status, 200, `B01: 代理应返 200，实际 ${r.status} ${r.text}`);
  assert.equal(anUp.requests.length, 1);
  const assistantMsg = anUp.requests[0].json?.messages?.find((m) => m.role === 'assistant');
  assert.ok(assistantMsg && Array.isArray(assistantMsg.content), 'B01: 上游应收到 assistant 消息');
  assert.deepEqual(assistantMsg.content[0], { type: 'thinking', thinking: '先调用天气查询工具', signature: '' });
  assert.equal(assistantMsg.content[1]?.type, 'tool_use');
  assert.equal(assistantMsg.content[1]?.id, 'tu_b01_1');
});

test('B02 非空 thinking 块省略 signature 键时仍原样保留转发至上游', async () => {
  anUp.set((_req, res) => sendOnce(res, 200, makeAnthropicOkBody('b02-ok', MODEL)));
  const r = await callAn({
    messages: [
      { role: 'user', content: '查上海天气' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '没有 signature 键的思考内容' },
          { type: 'tool_use', id: 'tu_b02_1', name: 'get_weather', input: { city: '上海' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_b02_1', content: '多云' }] },
    ],
  });
  assert.equal(r.status, 200, `B02: 代理应返 200，实际 ${r.status} ${r.text}`);
  assert.equal(anUp.requests.length, 1);
  const assistantMsg = anUp.requests[0].json?.messages?.find((m) => m.role === 'assistant');
  assert.ok(assistantMsg && Array.isArray(assistantMsg.content), 'B02: 上游应收到 assistant 消息');
  assert.deepEqual(assistantMsg.content[0], { type: 'thinking', thinking: '没有 signature 键的思考内容' });
  assert.equal(Object.prototype.hasOwnProperty.call(assistantMsg.content[0], 'signature'), false, 'B02: 原本省略的 signature 键不应被伪造注入');
});

test('B03 纯空白与空 thinking 剔除，变空消息移除并合并相邻 user 消息', async () => {
  anUp.set((_req, res) => sendOnce(res, 200, makeAnthropicOkBody('b03-ok', MODEL)));
  const r = await callAn({
    messages: [
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '' }] },
      { role: 'user', content: '第二问' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '   \n\t  ' },
          { type: 'text', text: '   ' },
          { type: 'text', text: '答' },
        ],
      },
      { role: 'user', content: '第三问' },
    ],
  });
  assert.equal(r.status, 200, `B03: 代理应返 200，实际 ${r.status} ${r.text}`);
  assert.equal(anUp.requests.length, 1);
  const msgs = anUp.requests[0].json?.messages || [];
  assert.equal(msgs.length, 3, `B03: 变空 assistant 移除并合并相邻 user 后应剩 3 条消息，实际 ${JSON.stringify(msgs)}`);
  assert.equal(msgs[0].role, 'user');
  const mergedUserText = extractText(msgs[0].content);
  assert.ok(mergedUserText.includes('第一问') && mergedUserText.includes('第二问'), `B03: 合并后的 user 应保留两段文字，实际 ${JSON.stringify(msgs[0].content)}`);
  assert.equal(msgs[1].role, 'assistant');
  assert.deepEqual(msgs[1].content, [{ type: 'text', text: '答' }], 'B03: 纯空白 thinking 与纯空白 text 均应剔除');
  assert.equal(msgs[2].role, 'user');
});

test('B04 相邻无 text 的 tool_use assistant 合并：保留全部 thinking/redacted_thinking、按序重排且不去重', async () => {
  anUp.set((_req, res) => sendOnce(res, 200, makeAnthropicOkBody('b04-ok', MODEL)));
  const thinkingA = { type: 'thinking', thinking: '思考 A（重复保留）', signature: 'sig-dup-a' };
  const redactedR = { type: 'redacted_thinking', data: 'opaque-redacted-payload' };
  const thinkingB = { type: 'thinking', thinking: '思考 A（重复保留）', signature: 'sig-dup-a' };
  const toolA = { type: 'tool_use', id: 'tu_b04_a', name: 'read_file', input: { path: 'a.txt' } };
  const toolB = { type: 'tool_use', id: 'tu_b04_b', name: 'read_file', input: { path: 'b.txt' } };

  const r1 = await callAn({
    messages: [
      { role: 'user', content: '同时读两个文件' },
      { role: 'assistant', content: [thinkingA, redactedR, toolA] },
      { role: 'assistant', content: [thinkingB, toolB] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_b04_a', content: 'A' },
          { type: 'tool_result', tool_use_id: 'tu_b04_b', content: 'B' },
        ],
      },
    ],
  });
  assert.equal(r1.status, 200, `B04: 代理应返 200，实际 ${r1.status} ${r1.text}`);
  const assistants1 = (anUp.requests[0].json?.messages || []).filter((m) => m.role === 'assistant');
  assert.equal(assistants1.length, 1, `B04: 两条相邻无 text 的 tool_use assistant 应合并为 1 条，实际 ${assistants1.length}`);
  assert.deepEqual(
    assistants1[0].content,
    [thinkingA, redactedR, thinkingB, toolA, toolB],
    'B04: 块序应为 [thinking A, redacted_thinking R, thinking B, tool_use A, tool_use B]，且字段完整未去重',
  );

  // 额外校验：存在其他非 text/非 tool_use 块时居中，且忽略 null/非对象元素
  anUp.clear();
  const customBlock = { type: 'server_tool_use', id: 'stu_1', name: 'lookup', input: { q: 'x' } };
  const thinkingC = { type: 'thinking', thinking: '思考 C', signature: 'sig-c' };
  const r2 = await callAn({
    messages: [
      { role: 'user', content: '再测排序' },
      { role: 'assistant', content: [null, 'ignored-str', thinkingA, toolA, customBlock] },
      { role: 'assistant', content: [thinkingC, toolB] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_b04_a', content: 'A' },
          { type: 'tool_result', tool_use_id: 'tu_b04_b', content: 'B' },
        ],
      },
    ],
  });
  assert.equal(r2.status, 200);
  const assistants2 = (anUp.requests[0].json?.messages || []).filter((m) => m.role === 'assistant');
  assert.equal(assistants2.length, 1);
  assert.deepEqual(assistants2[0].content, [thinkingA, thinkingC, customBlock, toolA, toolB]);
});

test('B05 前一条 assistant 含 text 块时两条相邻 assistant 保持独立不被合并', async () => {
  anUp.set((_req, res) => sendOnce(res, 200, makeAnthropicOkBody('b05-ok', MODEL)));
  const r = await callAn({
    messages: [
      { role: 'user', content: '读文件' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '思考 A', signature: 'sig-1' },
          { type: 'text', text: '我先读取第一个文件' },
          { type: 'tool_use', id: 'tu_b05_a', name: 'read_file', input: { path: 'a.txt' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '思考 B', signature: 'sig-2' },
          { type: 'tool_use', id: 'tu_b05_b', name: 'read_file', input: { path: 'b.txt' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_b05_a', content: 'A' },
          { type: 'tool_result', tool_use_id: 'tu_b05_b', content: 'B' },
        ],
      },
    ],
  });
  assert.equal(r.status, 200, `B05: 代理应返 200，实际 ${r.status} ${r.text}`);
  const assistants = (anUp.requests[0].json?.messages || []).filter((m) => m.role === 'assistant');
  assert.equal(assistants.length, 2, `B05: 含 text 块的 assistant 不得与下一条合并，实际 ${assistants.length}`);
  assert.equal(assistants[0].content.some((b) => b.type === 'text' && b.text === '我先读取第一个文件'), true);
  assert.equal(assistants[1].content.some((b) => b.type === 'tool_use' && b.id === 'tu_b05_b'), true);
});

test('B06 严格验签上游返回思考签名 400 时同步剥离重试 1 次、保留顶层 thinking 开关且主 Key 保持 active', async () => {
  const errCases = [
    'signature cannot be empty in thinking',
    'messages.1.content.0.thinking.signature: Field required',
    'redacted_thinking signature invalid',
  ];
  const topThinking = { type: 'enabled', budget_tokens: 1024 };

  for (const errMsg of errCases) {
    await resetPool();
    let seq = 0;
    anUp.set((_req, res) => {
      seq += 1;
      if (seq === 1) {
        return sendOnce(res, 400, JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: errMsg } }));
      }
      return sendOnce(res, 200, makeAnthropicOkBody('b06-healed', MODEL));
    });

    const r = await callAn({
      thinking: topThinking,
      messages: [
        { role: 'user', content: '第一个问题' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '旧思考', signature: '' },
            { type: 'redacted_thinking', data: 'red-opaque-01' },
            { type: 'text', text: '旧回答' },
          ],
        },
        { role: 'user', content: '继续追问' },
      ],
    });
    assert.equal(r.status, 200, `B06 [${errMsg}]: 自愈重试后应返 200，实际 ${r.status} ${r.text}`);
    assert.equal(r.headers['x-cgui-key-failover-tried'], undefined, `B06 [${errMsg}]: 不应触发切 Key`);
    assert.equal(anUp.requests.length, 2, `B06 [${errMsg}]: 上游应恰好收到 2 次请求，实际 ${anUp.requests.length}`);
    assert.deepEqual(credsOf(anUp.requests[0]), [K_MAIN], `B06 [${errMsg}]: 第 1 次应使用主 Key`);
    assert.deepEqual(credsOf(anUp.requests[1]), [K_MAIN], `B06 [${errMsg}]: 第 2 次重试仍应使用主 Key`);

    const secondBody = anUp.requests[1].json;
    assert.deepEqual(secondBody?.thinking, topThinking, `B06 [${errMsg}]: 顶层 thinking 开关必须原样保留`);
    const allSecondBlocks = (secondBody?.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
    assert.equal(
      allSecondBlocks.some((b) => b?.type === 'thinking' || b?.type === 'redacted_thinking'),
      false,
      `B06 [${errMsg}]: 第 2 次请求历史中不得残留任何 thinking 或 redacted_thinking 块`,
    );
    assert.equal(allSecondBlocks.some((b) => b?.type === 'text' && b.text === '旧回答'), true, `B06 [${errMsg}]: 非思考内容应保留`);

    const primarySlot = (await getKeyPool()).find((k) => k.id === 'primary');
    assert.equal(primarySlot?.status, 'active', `B06 [${errMsg}]: 反应式自愈不得标记主 Key 故障`);
  }
  assert.ok(single.id);
});

test('B07 剥离后全空放弃重试，以及非思考签名/思考参数 400 不触发自愈重试', async () => {
  // ① 仅含一条无签名 thinking 的 assistant 消息 -> 剥离后 messages 为空 -> 放弃重试，上游仅收 1 次，返 400
  anUp.set((_req, res) => sendOnce(res, 400, JSON.stringify({
    type: 'error',
    error: { type: 'invalid_request_error', message: 'messages.0.content.0.thinking.signature: Field required' },
  })));
  const rEmpty = await callAn({
    messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '只有思考', signature: '' }] }],
  });
  assert.equal(rEmpty.status, 400, `B07①: 剥离后全空应返回原 400，实际 ${rEmpty.status}`);
  assert.equal(anUp.requests.length, 1, `B07①: 剥离后全空应放弃重试（仅 1 次上游请求），实际 ${anUp.requests.length}`);

  // ② 非思考签名报错或非签名思考参数报错 -> 不触发剥离重试
  const nonTriggerErrors = [
    'HMAC signature invalid',
    'JWT signature missing',
    'webhook signature required',
    'missing api_key signature',
    'signature cannot be empty',
    'thinking mode requires budget_tokens',
  ];
  for (const errMsg of nonTriggerErrors) {
    anUp.set((_req, res) => sendOnce(res, 400, JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: errMsg },
    })));
    const r = await callAn({
      thinking: { type: 'enabled', budget_tokens: 1024 },
      messages: [
        { role: 'user', content: '问题' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '历史思考', signature: '' }, { type: 'text', text: '历史回复' }] },
        { role: 'user', content: '追问' },
      ],
    });
    assert.equal(r.status, 400, `B07② [${errMsg}]: 应返 400，实际 ${r.status}`);
    assert.equal(anUp.requests.length, 1, `B07② [${errMsg}]: 不应触发剥离重试（仅 1 次上游请求），实际 ${anUp.requests.length}`);
  }
});
