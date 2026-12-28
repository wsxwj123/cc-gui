// r328b-gemini-native-proxy 验收（三）：thoughtSignature 完整保真、跨重启持久化、跨 Provider 与切回 Anthropic 自愈（T14–T18）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  SSE_CT,
  CLIENT_DUMMY_KEY,
  startUpstream,
  startIsolatedServer,
  readSafeActiveProxy,
  activateGeminiProvider,
  sendOnce,
  writeChunk,
  gemResponse,
  gemSse,
  httpPost,
  reconstructSse,
  extractCreatedProvider,
  sleep,
} from './lib.mjs';

const up = await startUpstream();
const srv = await startIsolatedServer({ tag: 'signature' });

after(async () => {
  await Promise.all([up.close(), srv.stop()]);
});

const okGem = (text = 'ok') => (_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([{ text }])));

test('T14 thinking 块形态：流式禁 signature_delta、非流式省略 signature、纯空白思考丢弃、首片正文即闭合思考块不阻塞', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T14 ThinkingShape',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T14-think-000111222333',
    models: ['gemini-2.5-pro'],
  });

  // 1) 非流式：纯空白思考丢弃，有效思考合并为 thinking 块且严格省略 signature 字段
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([
    { thought: true, text: '   \n\t  ' },
    { thought: true, text: '第一步分析；', thoughtSignature: 'sig-nonstream-1' },
    { thought: true, text: '第二步推导' },
    { text: '最终答案' },
  ]))));
  const rNon = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-pro', max_tokens: 128, stream: false, messages: [{ role: 'user', content: 'q' }] },
  });
  assert.equal(rNon.status, 200, `非流式应 200，实际 ${rNon.status}: ${rNon.text}`);
  const thinkBlocks = (rNon.json?.content || []).filter((b) => b.type === 'thinking');
  assert.equal(thinkBlocks.length, 1, `多段有效思考应合并输出且丢弃空白思考，实际 ${JSON.stringify(rNon.json?.content)}`);
  assert.equal(thinkBlocks[0].thinking, '第一步分析；第二步推导');
  assert.equal('signature' in thinkBlocks[0], false, '非流式 thinking 块必须省略 signature 字段');

  // 2) 仅空白思考 + 正文 -> 不输出任何空 thinking 块
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([
    { thought: true, text: '   ' },
    { text: '仅正文' },
  ]))));
  const rBlank = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-pro', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'q2' }] },
  });
  assert.equal(rBlank.status, 200);
  assert.equal((rBlank.json?.content || []).filter((b) => b.type === 'thinking').length, 0, '纯空白思考段不得输出空 thinking 块');

  // 3) 流式：不发 signature_delta、content_block_start.thinking===""、首片非空正文即闭合 thinking 块且不缓冲阻塞正文流
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, gemSse(gemResponse([{ thought: true, text: '  ' }], { finishReason: undefined })));
    await writeChunk(res, gemSse(gemResponse([{ thought: true, text: '流式思考', thoughtSignature: 'sig-stream-1' }], { finishReason: undefined })));
    await writeChunk(res, gemSse(gemResponse([{ text: 'FIRST_BODY_TOKEN' }], { finishReason: undefined })));
    await sleep(450);
    await writeChunk(res, gemSse(gemResponse([{ text: '_TAIL' }], { finishReason: 'STOP' })));
    res.end();
  });

  const payload = Buffer.from(JSON.stringify({
    model: 'gemini-2.5-pro',
    max_tokens: 128,
    stream: true,
    messages: [{ role: 'user', content: 'stream non-block' }],
  }), 'utf8');

  const timing = await new Promise((resolve, reject) => {
    let raw = '';
    let firstTextAt = null;
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      agent: false,
      method: 'POST',
      path: '/v1/messages',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': CLIENT_DUMMY_KEY,
        'content-length': String(payload.length),
        connection: 'close',
      },
    }, (res) => {
      res.on('data', (c) => {
        raw += c.toString('utf8');
        if (firstTextAt === null && raw.includes('FIRST_BODY_TOKEN')) {
          firstTextAt = performance.now();
        }
      });
      res.on('end', () => resolve({ status: res.statusCode, raw, firstTextAt, endAt: performance.now() }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });

  assert.equal(timing.status, 200);
  assert.ok(timing.firstTextAt !== null, '应收到首片正文 FIRST_BODY_TOKEN');
  assert.ok(timing.endAt - timing.firstTextAt >= 200, `首片正文应实时吐出而不等待尾帧阻塞，间隔仅 ${Math.round(timing.endAt - timing.firstTextAt)}ms`);

  const parsed = reconstructSse(timing.raw);
  assert.equal(parsed.signatureDeltas.length, 0, '流式严禁发送 signature_delta');
  assert.equal(parsed.blocks[0]?.type, 'thinking');
  assert.deepEqual(parsed.blocks[0]?.startBlock, { type: 'thinking', thinking: '' });
  assert.equal(parsed.blocks[0]?.thinking, '流式思考');
  assert.equal(parsed.blocks[1]?.type, 'text');
  assert.equal(parsed.blocks[1]?.text, 'FIRST_BODY_TOKEN_TAIL');
  // 校验 thinking 块的 content_block_stop 出现在首个 text_delta 之前
  const idxThinkStop = parsed.events.findIndex((e) => e.event === 'content_block_stop' && e.data?.index === 0);
  const idxFirstText = parsed.events.findIndex((e) => e.event === 'content_block_delta' && e.data?.delta?.type === 'text_delta');
  assert.ok(idxThinkStop >= 0 && idxFirstText > idxThinkStop, '收到首片正文时须先闭合 thinking 块再发正文增量');
});

test('T15 thoughtSignature 跨轮完整保真：thought_signature 兼容、空文本尾 part 挂靠且绝不覆写、客户端丢弃 thinking 块与并行多工具', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T15 SigFidelity',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T15-sig-000111222333',
    models: ['gemini-2.5-pro'],
  });

  // 场景 A：text 已有签名 + 后续空文本尾 part 带另一签名 -> 绝不覆写已有签名
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, gemSse(gemResponse([
      { thought: true, text: '先思考', thought_signature: 'sig-thought-keep' },
      { text: '正文回答A', thoughtSignature: 'sig-text-keep' },
    ], { finishReason: undefined })));
    await writeChunk(res, gemSse(gemResponse([
      { text: '', thoughtSignature: 'sig-empty-must-not-overwrite' },
    ], { finishReason: 'STOP' })));
    res.end();
  });
  const rA1 = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-pro', max_tokens: 128, stream: true, messages: [{ role: 'user', content: '问题A' }] },
  });
  assert.equal(rA1.status, 200);

  // 客户端续聊时即使丢弃了无 signature 的历史 thinking 块，仅发回正文，真签名仍须完整回传
  up.set(okGem('收到A续聊'));
  const rA2 = await httpPost(proxyPort, {
    body: {
      model: 'gemini-2.5-pro',
      max_tokens: 128,
      stream: false,
      messages: [
        { role: 'user', content: '问题A' },
        { role: 'assistant', content: [{ type: 'text', text: '正文回答A' }] },
        { role: 'user', content: '追问A' },
      ],
    },
  });
  assert.equal(rA2.status, 200);
  const modelPartsA = up.requests[0].json?.contents?.find((c) => c.role === 'model')?.parts || [];
  const textPartA = modelPartsA.find((p) => p.text === '正文回答A');
  assert.equal(textPartA?.thoughtSignature, 'sig-text-keep', `已有签名绝不得被空文本尾 part 覆写，实际 parts=${JSON.stringify(modelPartsA)}`);

  // 场景 B：正文无签名，仅空文本尾 part 带 thoughtSignature -> 成功挂靠并在下一轮原样回传
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, gemSse(gemResponse([{ text: '正文回答B' }], { finishReason: undefined })));
    await writeChunk(res, gemSse(gemResponse([{ text: '', thought_signature: 'sig-tail-attached-B' }], { finishReason: 'STOP' })));
    res.end();
  });
  assert.equal((await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-pro', max_tokens: 128, stream: true, messages: [{ role: 'user', content: '问题B' }] },
  })).status, 200);

  up.set(okGem('收到B续聊'));
  assert.equal((await httpPost(proxyPort, {
    body: {
      model: 'gemini-2.5-pro',
      max_tokens: 128,
      stream: false,
      messages: [
        { role: 'user', content: '问题B' },
        { role: 'assistant', content: [{ type: 'text', text: '正文回答B' }] },
        { role: 'user', content: '追问B' },
      ],
    },
  })).status, 200);
  const modelPartsB = up.requests[0].json?.contents?.find((c) => c.role === 'model')?.parts || [];
  assert.ok(
    modelPartsB.some((p) => p.thoughtSignature === 'sig-tail-attached-B'),
    `空文本尾 part 签名应被挂靠回传，实际 parts=${JSON.stringify(modelPartsB)}`,
  );

  // 场景 C：并行多工具调用各自携带独立 thoughtSignature，下一轮原样归位
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([
    { thought: true, text: '工具规划', thoughtSignature: 'sig-plan-tools' },
    { functionCall: { name: 'read_a', args: { p: '1' } }, thoughtSignature: 'sig-fc-A' },
    { functionCall: { name: 'read_b', args: { p: '2' } }, thought_signature: 'sig-fc-B' },
  ], { finishReason: 'STOP' }))));
  const rC1 = await httpPost(proxyPort, {
    body: {
      model: 'gemini-2.5-pro',
      max_tokens: 128,
      stream: false,
      tools: [
        { name: 'read_a', input_schema: { type: 'object', properties: { p: { type: 'string' } } } },
        { name: 'read_b', input_schema: { type: 'object', properties: { p: { type: 'string' } } } },
      ],
      messages: [{ role: 'user', content: '并发查两个文件' }],
    },
  });
  assert.equal(rC1.status, 200);
  const tus = (rC1.json?.content || []).filter((b) => b.type === 'tool_use');
  assert.equal(tus.length, 2);

  up.set(okGem('并发工具完成'));
  const rC2 = await httpPost(proxyPort, {
    body: {
      model: 'gemini-2.5-pro',
      max_tokens: 128,
      stream: false,
      messages: [
        { role: 'user', content: '并发查两个文件' },
        // 故意省略 thinking 块，验证即使客户端不回传 thinking 块，工具调用签名仍完整回传
        { role: 'assistant', content: tus },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: tus[0].id, content: 'A-data' },
            { type: 'tool_result', tool_use_id: tus[1].id, content: 'B-data' },
          ],
        },
      ],
    },
  });
  assert.equal(rC2.status, 200);
  const fcParts = (up.requests[0].json?.contents?.find((c) => c.role === 'model')?.parts || []).filter((p) => p.functionCall);
  assert.equal(fcParts.length, 2);
  assert.equal(fcParts[0].thoughtSignature, 'sig-fc-A', `第一个并行工具应保留 sig-fc-A，实际 ${JSON.stringify(fcParts)}`);
  assert.equal(fcParts[1].thoughtSignature, 'sig-fc-B', `第二个并行工具应保留 sig-fc-B，实际 ${JSON.stringify(fcParts)}`);
});

test('T16 thoughtSignature 跨进程重启持久化恢复（0600 索引）、重启自动恢复路由、同 Origin 换模型续聊与并发短回复防碰撞', async () => {
  const srvPersist = await startIsolatedServer({ tag: 'sig-restart' });
  const runDir = srvPersist.runDir;
  let srvRestarted = null;
  try {
    const { proxyPort } = await activateGeminiProvider(srvPersist, {
      name: 'T16 Persist',
      baseURL: `${up.baseURL}/v1beta`,
      apiKey: 'AIzaSy-T16-persist-000111222333',
      models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    });

    // 1) 记录重启前文本与工具签名
    up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([
      { text: '持久文本答复', thoughtSignature: 'sig-persist-text-999' },
    ]))));
    assert.equal((await httpPost(proxyPort, {
      body: { model: 'gemini-2.5-flash', max_tokens: 64, stream: false, messages: [{ role: 'user', content: '持久化文本问题' }] },
    })).status, 200);

    up.set((_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([
      { functionCall: { name: 'run_sql', args: { q: 'select 1' } }, thoughtSignature: 'sig-persist-tool-888' },
    ]))));
    const rTool1 = await httpPost(proxyPort, {
      body: {
        model: 'gemini-2.5-flash',
        max_tokens: 64,
        stream: false,
        tools: [{ name: 'run_sql', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
        messages: [{ role: 'user', content: '持久化工具问题' }],
      },
    });
    assert.equal(rTool1.status, 200);
    const tuSaved = rTool1.json?.content?.find((b) => b.type === 'tool_use');
    assert.ok(tuSaved);

    // 2) 并发短回复防碰撞：两个不同历史上下文同时收到相同短文本 "OK"，各自赋予不同签名，后续续聊互不串签
    up.set((req, res, rec) => {
      const prompt = JSON.stringify(rec.json?.contents || []);
      const sig = prompt.includes('CTX_ALPHA') ? 'sig-short-ALPHA' : 'sig-short-BETA';
      return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'OK', thoughtSignature: sig }])));
    });
    const [rShortA, rShortB] = await Promise.all([
      httpPost(proxyPort, { body: { model: 'gemini-2.5-flash', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'CTX_ALPHA' }] } }),
      httpPost(proxyPort, { body: { model: 'gemini-2.5-flash', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'CTX_BETA' }] } }),
    ]);
    assert.equal(rShortA.status, 200);
    assert.equal(rShortB.status, 200);

    up.set(okGem('cont'));
    await Promise.all([
      httpPost(proxyPort, {
        body: {
          model: 'gemini-2.5-flash',
          max_tokens: 32,
          stream: false,
          messages: [
            { role: 'user', content: 'CTX_ALPHA' },
            { role: 'assistant', content: 'OK' },
            { role: 'user', content: 'NEXT_A' },
          ],
        },
      }),
      httpPost(proxyPort, {
        body: {
          model: 'gemini-2.5-flash',
          max_tokens: 32,
          stream: false,
          messages: [
            { role: 'user', content: 'CTX_BETA' },
            { role: 'assistant', content: 'OK' },
            { role: 'user', content: 'NEXT_B' },
          ],
        },
      }),
    ]);
    const reqAlpha = up.requests.find((r) => JSON.stringify(r.json).includes('NEXT_A'));
    const reqBeta = up.requests.find((r) => JSON.stringify(r.json).includes('NEXT_B'));
    assert.equal(reqAlpha?.json?.contents?.find((c) => c.role === 'model')?.parts?.[0]?.thoughtSignature, 'sig-short-ALPHA', '并发短回复 ALPHA 不得串签');
    assert.equal(reqBeta?.json?.contents?.find((c) => c.role === 'model')?.parts?.[0]?.thoughtSignature, 'sig-short-BETA', '并发短回复 BETA 不得串签');

    // 3) POSIX 下本地落盘文件（含签名索引）权限须为 0600
    if (process.platform !== 'win32') {
      const jsonFiles = fs.readdirSync(srvPersist.cguiDir).filter((f) => f.endsWith('.json'));
      for (const f of jsonFiles) {
        const mode = fs.statSync(path.join(srvPersist.cguiDir, f)).mode & 0o777;
        assert.equal(mode, 0o600, `${f} 落盘权限应为 0600，实际 ${mode.toString(8)}`);
      }
    }

    // 4) 优雅停止并复用同一 HOME 重启后端（不再调用 switch，验证路由与签名索引双双自动恢复）
    await srvPersist.stop({ cleanupDir: false });
    srvRestarted = await startIsolatedServer({ tag: 'sig-restarted', existingRunDir: runDir });

    const curAfter = await srvRestarted.api('GET', '/api/provider');
    assert.equal(curAfter.status, 200);
    assert.equal(curAfter.json?.protocol, 'gemini', '重启后应自动恢复原生 Gemini 激活路由');
    const restartedProxyPort = readSafeActiveProxy(srvRestarted.settingsPath).port;

    // 重启后同 Origin 换模型（gemini-2.5-flash -> gemini-2.5-pro）续聊文本 -> 依然命中 sig-persist-text-999
    up.set(okGem('重启后续聊成功'));
    const rAfterText = await httpPost(restartedProxyPort, {
      body: {
        model: 'gemini-2.5-pro',
        max_tokens: 64,
        stream: false,
        messages: [
          { role: 'user', content: '持久化文本问题' },
          { role: 'assistant', content: '持久文本答复' },
          { role: 'user', content: '重启后继续' },
        ],
      },
    });
    assert.equal(rAfterText.status, 200, `重启后续聊应 200，实际 ${rAfterText.status}: ${rAfterText.text}`);
    const restoredTextParts = up.requests[0].json?.contents?.find((c) => c.role === 'model')?.parts || [];
    assert.ok(
      restoredTextParts.some((p) => p.thoughtSignature === 'sig-persist-text-999'),
      `重启后同 Origin 换模型续聊应从持久化索引命中真签名，实际 ${JSON.stringify(restoredTextParts)}`,
    );

    // 重启后续聊工具轮 -> 依然命中 sig-persist-tool-888
    up.clear();
    const rAfterTool = await httpPost(restartedProxyPort, {
      body: {
        model: 'gemini-2.5-pro',
        max_tokens: 64,
        stream: false,
        messages: [
          { role: 'user', content: '持久化工具问题' },
          { role: 'assistant', content: [tuSaved] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: tuSaved.id, content: '1' }] },
        ],
      },
    });
    assert.equal(rAfterTool.status, 200);
    const restoredToolParts = up.requests[0].json?.contents?.find((c) => c.role === 'model')?.parts || [];
    assert.equal(
      restoredToolParts.find((p) => p.functionCall)?.thoughtSignature,
      'sig-persist-tool-888',
      `重启后工具轮应命中持久化真签名，实际 ${JSON.stringify(restoredToolParts)}`,
    );
  } finally {
    if (srvRestarted) await srvRestarted.stop({ cleanupDir: true });
    else await srvPersist.stop({ cleanupDir: true });
  }
});

test('T17 跨 Provider 历史缺失真签名：省略裸 thought 块、工具轮首 functionCall 注入 skip_thought_signature_validator 及上游 400 剥离重试', async () => {
  const { proxyPort } = await activateGeminiProvider(srv, {
    name: 'T17 CrossProvider',
    baseURL: `${up.baseURL}/v1beta`,
    apiKey: 'AIzaSy-T17-cross-000111222333',
    models: ['gemini-2.5-pro'],
  });

  const crossMessages = [
    { role: 'user', content: '之前在 Claude 聊的工具任务' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '外源思考不得裸发给Gemini', signature: 'anthropic-foreign-sig' },
        { type: 'tool_use', id: 'foreign_tu_1', name: 'tool_x', input: { a: 1 } },
        { type: 'tool_use', id: 'foreign_tu_2', name: 'tool_y', input: { b: 2 } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'foreign_tu_1', content: 'ok1' },
        { type: 'tool_result', tool_use_id: 'foreign_tu_2', content: 'ok2' },
      ],
    },
  ];

  // 1) 上游接收 skip_thought_signature_validator 哨兵
  up.set(okGem('跨源续聊成功'));
  const r1 = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-pro', max_tokens: 64, stream: false, messages: crossMessages },
  });
  assert.equal(r1.status, 200);
  const modelParts = up.requests[0].json?.contents?.find((c) => c.role === 'model')?.parts || [];
  assert.equal(modelParts.some((p) => p.thought === true), false, '跨来源无本源签名的历史 thinking 块必须省略，绝不发裸 thought:true');
  const fcParts = modelParts.filter((p) => p.functionCall);
  assert.equal(fcParts.length, 2);
  assert.equal(fcParts[0].thoughtSignature, 'skip_thought_signature_validator', '无真签名工具轮首个 functionCall 应注入官方校验绕过哨兵');
  assert.equal(fcParts[1].thoughtSignature, undefined, '同一轮仅首个 functionCall 注入哨兵，后续工具不重复注入');

  // 2) 旧上游 400 明确拒收 thoughtSignature -> 自动剥离重试 1 次成功
  let attempts = 0;
  up.set((_req, res, rec) => {
    attempts += 1;
    const hasSig = JSON.stringify(rec.json || {}).includes('thoughtSignature');
    if (attempts === 1 && hasSig) {
      return sendOnce(res, 400, JSON.stringify({
        error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid JSON payload received. Unknown name "thoughtSignature" at \'contents[1].parts[0]\'' },
      }));
    }
    return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: '剥离签名后成功' }])));
  });
  const r2 = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-pro', max_tokens: 64, stream: false, messages: crossMessages },
  });
  assert.equal(r2.status, 200, `旧上游拒收 thoughtSignature 应自动剥离重试成功，实际 ${r2.status}: ${r2.text}`);
  assert.equal(attempts, 2);
  assert.equal(JSON.stringify(up.requests[1].json).includes('thoughtSignature'), false, '重试请求应已剥离 thoughtSignature');
});

test('T18 切回第三方 Anthropic 透传代理自愈：历史无签名 thinking 块遇 400 自动剥离并合并同角色重试成功（不标 Key 故障）；全空放弃重试返原 400', async () => {
  const created = await srv.api('POST', '/api/custom-providers', {
    name: 'T18 Anthropic Relay',
    type: 'anthropic',
    baseURL: up.baseURL,
    apiKey: 'sk-ant-t18-relay-000111222333',
    apiKeys: [{ id: 'b1', key: 'sk-ant-t18-backup-000111222333', enabled: true }],
    models: ['claude-sonnet-4-5'],
  });
  assert.equal(created.status, 200, `创建 Anthropic 中转应 200，实际 ${created.status}: ${created.text}`);
  const id = extractCreatedProvider(created.json)?.id;
  const sw = await srv.api('POST', '/api/provider/switch', { id });
  assert.equal(sw.status, 200);
  const anPort = readSafeActiveProxy(srv.settingsPath).port;

  // 1) 包含一条仅含无签名 thinking 的 assistant 消息（剥离后变空需剔除并合并相邻 user）+ 一条含 thinking+text 的 assistant 消息
  let calls = 0;
  up.set((_req, res, rec) => {
    calls += 1;
    const hasThinking = JSON.stringify(rec.json?.messages || []).includes('"type":"thinking"');
    if (hasThinking) {
      return sendOnce(res, 400, JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'messages.1.content.0.thinking.signature: Field required (invalid thinking signature)' },
      }));
    }
    return sendOnce(res, 200, JSON.stringify({
      id: 'msg_healed',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: '透传代理自愈成功' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5 },
    }));
  });

  const rHeal = await httpPost(anPort, {
    body: {
      model: 'claude-sonnet-4-5',
      max_tokens: 64,
      stream: false,
      messages: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '只有无签名思考的空壳轮' }] },
        { role: 'user', content: '补充说明' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '第二轮无签名思考' },
            { type: 'text', text: '第二轮正文' },
          ],
        },
        { role: 'user', content: '第三问' },
      ],
    },
  });
  assert.equal(rHeal.status, 200, `切回第三方 Anthropic 透传代理遇无签名 thinking 400 应自动剥离自愈，实际 ${rHeal.status}: ${rHeal.text}`);
  assert.equal(calls, 2, '应恰好先试原请求遇 400、再剥离重试 1 次成功');
  const retryMsgs = up.requests[1].json?.messages || [];
  assert.equal(JSON.stringify(retryMsgs).includes('"type":"thinking"'), false, '重试请求应已剥离历史 thinking 块');
  // 校验已剔除变空 assistant 消息且相邻 user 已合并（不得出现连续相同 role）
  for (let i = 1; i < retryMsgs.length; i += 1) {
    assert.notEqual(retryMsgs[i].role, retryMsgs[i - 1].role, `剔除空消息后相邻同角色必须合并，实际 roles=${JSON.stringify(retryMsgs.map((m) => m.role))}`);
  }
  // 校验不标 Key 故障
  const kp = (await srv.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
  assert.equal(kp?.keyPool?.find((k) => k.id === 'primary')?.status, 'active', '自愈剥离重试绝不得将 Key 标为故障');

  // 2) 反向边界：若所有消息剥离 thinking 后全空，必须放弃重试直接返回原 400（上游仅收到 1 次请求）
  calls = 0;
  up.clear();
  const rAllEmpty = await httpPost(anPort, {
    body: {
      model: 'claude-sonnet-4-5',
      max_tokens: 64,
      stream: false,
      messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '仅有思考没有其他消息' }] }],
    },
  });
  assert.equal(rAllEmpty.status, 400, `剥离后全空必须返原 400，实际 ${rAllEmpty.status}`);
  assert.equal(calls, 1, '剥离后消息全空时必须放弃重试，仅向上游发 1 次请求');
});
