// r333 纯黑盒验收（一）：模型 API 请求诊断追踪日志（T01–T06）
// 覆盖：三协议采集骨架与非缓存用量/cacheReadTokens null vs 0、100 条 FIFO 与重启清零不落盘、
//       多 Key 切换 keyFailover/错误分类/中止/入站 400、筛选与重复同名查询参数 400 INVALID_FILTER、
//       脱敏导出 JSON 与双出口绝对零泄露红线、清空幂等与 /api/* 认证门禁 401。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  SSE_CT,
  startUpstream,
  startIsolatedServer,
  activateProvider,
  sendOnce,
  writeChunk,
  httpPost,
  httpRaw,
  oaData,
  oaChunk,
  gemResponse,
  credsOf,
  assertNoSecretWindows,
  assertNoAnsiOrBidi,
  walkFiles,
  waitFor,
  sleep,
} from './lib.mjs';

const up = await startUpstream();
const srv = await startIsolatedServer({ tag: 'traces' });

after(async () => {
  await Promise.all([up.close(), srv.stop()]);
});

const TRACES_URL = '/api/diagnostics/request-traces';
const EXPORT_URL = '/api/diagnostics/request-traces/export';

async function clearTraces(instance = srv) {
  const r = await instance.api('DELETE', TRACES_URL);
  return r;
}

test('T01 [追踪·三协议骨架与用量] OpenAI/Anthropic/Gemini 采集、cacheReadTokens null vs 0、thinking 真值表与零正文泄露', async () => {
  await clearTraces();

  // 1) OpenAI 兼容代理（流式 SSE + 缓存读取 + 嵌套图片/文档 + 字符串 system + thinking enabled）
  const oa = await activateProvider(srv, {
    name: 'R333 OpenAI Provider',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: 'sk-r333-t01-oa-0123456789abcdef',
    models: ['oa-chat-r333'],
  });
  const sysText = 'SYSTEM_SECRET_MARKER_T01_ALPHA';
  const oaUserSecret = 'USER_SECRET_TEXT_T01_BRAVO';
  const oaToolDescSecret = 'TOOL_DESC_SECRET_T01_CHARLIE';
  const oaToolArgSecret = 'TOOL_ARG_SECRET_T01_DELTA';
  const oaToolResSecret = 'TOOL_RES_SECRET_T01_ECHO';
  const oaReplySecret = 'MODEL_REPLY_SECRET_T01_FOXTROT';
  const imgB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const docB64 = Buffer.from('PDF_DOC_SECRET_CONTENT_T01_GOLF').toString('base64');

  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, oaChunk({ role: 'assistant', content: oaReplySecret }));
    await writeChunk(res, oaChunk({}, 'stop', {
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 200,
        prompt_tokens_details: { cached_tokens: 400 },
      },
    }));
    await writeChunk(res, oaData('[DONE]'));
    res.end();
  });

  const oaResp = await httpPost(oa.proxyPort, {
    body: {
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      stream: true,
      system: sysText,
      tools: [
        { name: 'read_item', description: oaToolDescSecret, input_schema: { type: 'object', properties: {} } },
        { name: 'write_item', description: 'second tool', input_schema: { type: 'object', properties: {} } },
      ],
      tool_choice: { type: 'auto' },
      thinking: { type: 'enabled', budget_tokens: 2048 },
      output_config: { effort: 'medium' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: oaUserSecret },
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: docB64 } },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_t01', name: 'read_item', input: { note: oaToolArgSecret } }],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_t01',
            content: [
              { type: 'text', text: oaToolResSecret },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imgB64 } },
            ],
          }],
        },
      ],
    },
  });
  assert.equal(oaResp.status, 200, `OpenAI 流式代理应返回 200，实际 ${oaResp.status}: ${oaResp.text.slice(0, 300)}`);

  // 2) Anthropic 透传代理（块数组 system + 35 消息截断 roleOrder + adaptive thinking + cacheReadTokens 显式 0）
  const an = await activateProvider(srv, {
    name: 'R333 Anthropic Relay',
    type: 'anthropic',
    baseURL: up.baseURL,
    apiKey: 'sk-ant-r333-t01-0123456789abcdef',
    models: ['claude-sonnet-4-6'],
  });
  up.set((req, res) => {
    if (String(req.url).includes('count_tokens')) {
      return sendOnce(res, 200, JSON.stringify({ input_tokens: 42 }));
    }
    return sendOnce(res, 200, JSON.stringify({
      id: 'msg_t01_an',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [
        { type: 'thinking', thinking: 'THINKING_SECRET_T01_HOTEL' },
        { type: 'text', text: 'AN_REPLY_SECRET_T01_INDIA' },
      ],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 500,
        output_tokens: 100,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 100,
      },
    }));
  });

  const longMsgs = [];
  for (let i = 0; i < 34; i += 1) {
    longMsgs.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `turn-${i}-LONG_MSG_SECRET` });
  }
  longMsgs.push({ role: 'tool', content: 'TOOL_ROLE_MSG_SECRET' });

  const anResp = await httpPost(an.proxyPort, {
    body: {
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      stream: false,
      system: [{ type: 'text', text: 'BLK_SYS_1_' }, { type: 'text', text: 'BLK_SYS_2' }],
      thinking: { type: 'adaptive' },
      messages: longMsgs,
    },
  });
  assert.equal(anResp.status, 200, `Anthropic 代理应返回 200，实际 ${anResp.status}: ${anResp.text.slice(0, 300)}`);

  // 高频 count_tokens 探测不占追踪名额
  await httpPost(an.proxyPort, {
    path: '/v1/messages/count_tokens',
    body: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'count probe' }] },
  });

  // 3) Gemini 原生代理（两条：一条 disabled + cacheReadTokens null；一条 unset+effort + 缓存命中）
  const gm = await activateProvider(srv, {
    name: 'R333 Gemini Native',
    type: 'gemini',
    baseURL: up.baseURL,
    apiKey: 'AIzaSy-r333-t01-0123456789abcdef',
    models: ['gemini-2.5-flash'],
  });
  let gemCall = 0;
  up.set((_req, res) => {
    gemCall += 1;
    if (gemCall === 1) {
      return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'GEM_REPLY_SECRET_1' }], {
        usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 50 },
      })));
    }
    return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'GEM_REPLY_SECRET_2' }], {
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100, cachedContentTokenCount: 250 },
    })));
  });

  const gmResp1 = await httpPost(gm.proxyPort, {
    body: {
      model: 'gemini-2.5-flash',
      max_tokens: 512,
      stream: false,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: 'GEM_PROMPT_SECRET_1' }],
    },
  });
  assert.equal(gmResp1.status, 200, `Gemini 第 1 次请求应 200，实际 ${gmResp1.status}: ${gmResp1.text.slice(0, 300)}`);

  const gmResp2 = await httpPost(gm.proxyPort, {
    body: {
      model: 'gemini-2.5-flash',
      max_tokens: 512,
      stream: false,
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'GEM_PROMPT_SECRET_2' }],
    },
  });
  assert.equal(gmResp2.status, 200, `Gemini 第 2 次请求应 200，实际 ${gmResp2.status}: ${gmResp2.text.slice(0, 300)}`);

  // 4) 查询追踪列表并断言全部契约字段
  const res = await srv.api('GET', TRACES_URL);
  assert.equal(res.status, 200, `查询追踪接口应返 200，实际 ${res.status}: ${res.text}`);
  assert.match(String(res.headers.get('cache-control') || ''), /no-store/i, '查询响应恒带 Cache-Control: no-store');
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.capacity, 100);
  assert.equal(res.json?.totalStored, 4, `count_tokens 不应入环，总存量应为 4，实际 ${res.json?.totalStored}`);
  assert.equal(res.json?.filteredCount, 4);
  assert.equal(res.json?.traces?.length, 4);

  const traces = res.json.traces;
  // 按 seq 严格降序
  for (let i = 1; i < traces.length; i += 1) {
    assert.ok(traces[i - 1].seq > traces[i].seq, '追踪记录须按 seq 严格降序排列');
  }

  // 验证 4 条记录各自语义（顺序：gm2, gm1, an, oa）
  const [tGm2, tGm1, tAn, tOa] = traces;

  // OpenAI 断言
  assert.equal(tOa.protocol, 'openai');
  assert.equal(tOa.transport, 'openai_chat');
  assert.equal(tOa.status, 'ok');
  assert.equal(tOa.httpStatus, 200);
  assert.equal(Number.isInteger(tOa.headersMs) && tOa.headersMs >= 0, true);
  assert.equal(Number.isInteger(tOa.ttfbMs) && tOa.ttfbMs >= 0, true);
  assert.equal(Number.isInteger(tOa.durationMs) && tOa.durationMs >= 0, true);
  assert.equal(tOa.errorCategory, null);
  assert.equal(tOa.errorSubKind, null);
  assert.equal(tOa.errorSummary, null);
  assert.equal(tOa.usage?.inputTokens, 600, 'OpenAI inputTokens 须扣除 cacheReadTokens');
  assert.equal(tOa.usage?.outputTokens, 200);
  assert.equal(tOa.usage?.cacheReadTokens, 400);
  assert.equal(tOa.usage?.cacheHitRatio, 0.4);
  assert.equal(tOa.requestSkeleton?.stream, true);
  assert.equal(tOa.requestSkeleton?.messageCount, 3);
  assert.deepEqual(tOa.requestSkeleton?.roleCounts, { user: 2, assistant: 1, other: 0 });
  assert.equal(tOa.requestSkeleton?.roleOrderTruncated, false);
  assert.equal(tOa.requestSkeleton?.hasSystem, true);
  assert.equal(tOa.requestSkeleton?.systemCharCount, sysText.length);
  assert.equal(tOa.requestSkeleton?.toolCount, 2);
  assert.equal(tOa.requestSkeleton?.hasToolChoice, true);
  assert.equal(tOa.requestSkeleton?.toolChoiceType, 'auto');
  assert.equal(tOa.requestSkeleton?.maxTokens, 4096);
  assert.equal(tOa.requestSkeleton?.thinking?.enabled, true);
  assert.equal(tOa.requestSkeleton?.thinking?.mode, 'enabled');
  assert.equal(tOa.requestSkeleton?.thinking?.budgetTokens, 2048);
  assert.equal(tOa.requestSkeleton?.thinking?.effort, 'medium');
  assert.equal(tOa.requestSkeleton?.hasImages, true);
  assert.equal(tOa.requestSkeleton?.imageCount, 1);
  assert.equal(tOa.requestSkeleton?.hasDocuments, true);
  assert.equal(tOa.requestSkeleton?.documentCount, 1);
  assert.ok(tOa.requestSkeleton?.bodyBytes > 0);

  // Anthropic 断言
  assert.equal(tAn.protocol, 'anthropic');
  assert.equal(tAn.transport, 'anthropic_messages');
  assert.equal(tAn.status, 'ok');
  assert.equal(tAn.stopReason, 'end_turn');
  assert.equal(tAn.usage?.inputTokens, 500);
  assert.equal(tAn.usage?.outputTokens, 100);
  assert.strictEqual(tAn.usage?.cacheReadTokens, 0, '上游显式上报 0 时 cacheReadTokens 必须为数字 0');
  assert.equal(tAn.usage?.cacheCreationTokens, 100);
  assert.strictEqual(tAn.usage?.cacheHitRatio, 0, 'cacheReadTokens===0 且 totalInput>0 时 cacheHitRatio 为 0');
  assert.equal(tAn.requestSkeleton?.messageCount, 35);
  assert.equal(
    tAn.requestSkeleton.roleCounts.user + tAn.requestSkeleton.roleCounts.assistant + tAn.requestSkeleton.roleCounts.other,
    35,
  );
  assert.equal(tAn.requestSkeleton?.roleCounts?.other, 1, 'tool 角色须归入 other');
  assert.equal(tAn.requestSkeleton?.roleOrder?.length, 32, 'roleOrder 最多保留末 32 项');
  assert.equal(tAn.requestSkeleton?.roleOrderTruncated, true);
  assert.equal(tAn.requestSkeleton?.hasSystem, true);
  assert.equal(tAn.requestSkeleton?.systemCharCount, 'BLK_SYS_1_'.length + 'BLK_SYS_2'.length);
  assert.equal(tAn.requestSkeleton?.thinking?.mode, 'adaptive');
  assert.equal(tAn.requestSkeleton?.thinking?.enabled, true);

  // Gemini 断言（null vs 非零缓存 + disabled vs unset/effort）
  assert.equal(tGm1.protocol, 'gemini');
  assert.equal(tGm1.transport, 'gemini_native');
  assert.strictEqual(tGm1.usage?.cacheReadTokens, null, '上游未上报缓存时 cacheReadTokens 必须为 null');
  assert.strictEqual(tGm1.usage?.cacheHitRatio, null, 'cacheReadTokens===null 时 cacheHitRatio 恒为 null');
  assert.equal(tGm1.usage?.inputTokens, 300);
  assert.equal(tGm1.requestSkeleton?.thinking?.mode, 'disabled');
  assert.equal(tGm1.requestSkeleton?.thinking?.enabled, false);

  assert.equal(tGm2.protocol, 'gemini');
  assert.equal(tGm2.transport, 'gemini_native');
  assert.equal(tGm2.usage?.inputTokens, 750, 'Gemini inputTokens 须扣除 cachedContentTokenCount');
  assert.equal(tGm2.usage?.cacheReadTokens, 250);
  assert.equal(tGm2.usage?.cacheHitRatio, 0.25);
  assert.equal(tGm2.requestSkeleton?.thinking?.mode, 'unset');
  assert.equal(tGm2.requestSkeleton?.thinking?.enabled, true, '未设 thinking.type 但传入非 none effort 时 enabled 应为 true');
  assert.equal(tGm2.requestSkeleton?.thinking?.effort, 'high');

  // 绝对不含任何对话正文、系统提示词、工具描述/入参/返回、思考正文、回复正文或 base64 数据
  for (const forbidden of [
    sysText, oaUserSecret, oaToolDescSecret, oaToolArgSecret, oaToolResSecret, oaReplySecret,
    'THINKING_SECRET_T01_HOTEL', 'AN_REPLY_SECRET_T01_INDIA', 'LONG_MSG_SECRET', 'TOOL_ROLE_MSG_SECRET',
    'BLK_SYS_1_', 'GEM_PROMPT_SECRET_1', 'GEM_REPLY_SECRET_1', imgB64.slice(0, 24), docB64.slice(0, 20),
  ]) {
    assert.equal(res.text.includes(forbidden), false, `追踪接口严禁泄露请求或回复正文: ${forbidden}`);
  }
});

test('T02 [追踪·容量 FIFO 与纯内存] 105 条写入严格淘汰最旧 5 条、绝不落盘、重启服务后归零', async () => {
  const srvMem = await startIsolatedServer({ tag: 'traces-fifo' });
  const runDir = srvMem.runDir;
  let srvRestarted = null;
  try {
    const oa = await activateProvider(srvMem, {
      name: 'R333 FIFO Provider',
      type: 'openai',
      baseURL: `${up.baseURL}/v1`,
      apiKey: 'sk-r333-fifo-0123456789abcdef',
      models: ['oa-fifo-model'],
    });
    up.set((_req, res) => sendOnce(res, 200, JSON.stringify({
      id: 'chatcmpl_fifo',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })));

    const ephemeralModel = 'r333-memonly-model-9a8b7c';
    for (let i = 1; i <= 105; i += 1) {
      const r = await httpPost(oa.proxyPort, {
        body: {
          model: ephemeralModel,
          max_tokens: 100 + i,
          stream: false,
          messages: [{ role: 'user', content: `fifo-${i}` }],
        },
      });
      assert.equal(r.status, 200, `第 ${i} 条请求应返回 200`);
    }

    const list = await srvMem.api('GET', TRACES_URL);
    assert.equal(list.status, 200);
    assert.equal(list.json?.capacity, 100);
    assert.equal(list.json?.totalStored, 100, '总存量严禁超过 100');
    assert.equal(list.json?.filteredCount, 100);
    assert.equal(list.json?.traces?.length, 100);
    assert.equal(list.json.traces[0].requestSkeleton?.maxTokens, 205, '最新一条应为第 105 条 (max_tokens=205)');
    assert.equal(list.json.traces[99].requestSkeleton?.maxTokens, 106, '最旧保留条应为第 6 条 (max_tokens=106)，前 5 条 FIFO 淘汰');
    for (let i = 1; i < list.json.traces.length; i += 1) {
      assert.ok(list.json.traces[i - 1].seq > list.json.traces[i].seq);
    }

    // 校验隔离 HOME 与日志目录绝无追踪落盘
    const diskFiles = walkFiles(srvMem.home);
    for (const file of diskFiles) {
      const content = fs.readFileSync(file, 'utf8');
      assert.equal(content.includes(ephemeralModel), false, `追踪记录绝不得落盘于 ${file}`);
    }
    assert.equal(srvMem.readLogs().includes(ephemeralModel), false, '服务端日志不得落盘追踪记录明细');

    // 复用同一 HOME 重启后端 → 追踪环恒归零
    await srvMem.stop({ cleanupDir: false });
    srvRestarted = await startIsolatedServer({ tag: 'traces-fifo-restarted', existingRunDir: runDir });
    const afterRestart = await srvRestarted.api('GET', TRACES_URL);
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.json?.totalStored, 0, '重启服务后内存追踪环必须清零');
    assert.equal(afterRestart.json?.filteredCount, 0);
    assert.deepEqual(afterRestart.json?.traces, []);
  } finally {
    if (srvRestarted) await srvRestarted.stop({ cleanupDir: true });
    else await srvMem.stop({ cleanupDir: true });
  }
});

test('T03 [追踪·Failover/错误/中止/400] 多 Key 切换轨迹、错误分类、客户端中止与入站畸形 JSON 骨架', async () => {
  await clearTraces();

  const k1 = 'sk-r333-fail-slot1-AAAAAAAAAAAA';
  const k2 = 'tp-r333-fail-slot2-BBBBBBBBBBBB';
  const k3 = 'pk-r333-fail-slot3-CCCCCCCCCCCC';
  const oa = await activateProvider(srv, {
    name: 'R333 Failover Pool',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: k1,
    apiKeys: [
      { id: 'b1', key: k2, label: 'REMARK_BACKUP_ONE', enabled: true },
      { id: 'b2', key: k3, label: 'REMARK_BACKUP_TWO', enabled: true },
    ],
    keyPoolStrategy: 'failover',
    models: ['oa-failover'],
  });

  // 1) 多 Key 切换：k1 401 -> k2 429 -> k3 200
  up.set((req, res) => {
    const k = credsOf(req)[0];
    if (k === k1) return sendOnce(res, 401, JSON.stringify({ error: { code: 'invalid_api_key', message: 'k1 bad' } }));
    if (k === k2) return sendOnce(res, 429, JSON.stringify({ error: { message: 'rate limited' } }));
    return sendOnce(res, 200, JSON.stringify({
      id: 'chatcmpl_k3',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok from slot3' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    }));
  });
  const rOk = await httpPost(oa.proxyPort, {
    body: { model: 'oa-failover', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'failover' }] },
  });
  assert.equal(rOk.status, 200, `多 Key 切换后应成功 200，实际 ${rOk.status}`);

  // 2) 上游 403 错误分类（auth_forbidden）
  up.set((_req, res) => sendOnce(res, 403, JSON.stringify({ error: { message: 'access forbidden for account' } })));
  const rErr = await httpPost(oa.proxyPort, {
    body: { model: 'oa-failover', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'err403' }] },
  });
  assert.equal(rErr.status, 403);

  // 3) 客户端主动中止（第 2 步 403 已使原 3-Key 池全部失效/冷却，切换新可用 Key 池再发流式中止请求）
  const k4 = 'sk-r333-abort-slot1-DDDDDDDDDDDD';
  const oaAbort = await activateProvider(srv, {
    name: 'R333 Abort Pool',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: k4,
    models: ['oa-abort'],
  });
  up.set((_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    res.write(': keepalive\n\n');
    const t = setTimeout(() => { try { res.end(); } catch { /* 忽略 */ } }, 10_000);
    up.trackTimer(t);
  });
  await httpPost(oaAbort.proxyPort, {
    body: { model: 'oa-abort', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'abort me' }] },
    abortAfterMs: 260,
  });

  // 4) 入站畸形 JSON（400 bad_request，未发上游）
  const badPayload = '{malformed json payload!!!';
  const rBad = await httpPost(oaAbort.proxyPort, { body: badPayload });
  assert.equal(rBad.status, 400);

  // 等待 4 条记录全部落环（含中止记录异步结算）
  const settled = await waitFor(async () => {
    const q = await srv.api('GET', TRACES_URL);
    return q.json?.totalStored >= 4 ? q.json : null;
  }, 5000, 100);
  assert.ok(settled, '4 条追踪记录（切换成功/403错误/中止/入站400）均应落入内存环');

  const traces = settled.traces;
  const tFailover = traces.find((t) => t.status === 'ok');
  const t403 = traces.find((t) => t.httpStatus === 403);
  const tAbort = traces.find((t) => t.status === 'aborted');
  const tBad = traces.find((t) => t.httpStatus === 400);

  assert.ok(tFailover, '应存在多 Key 切换成功记录');
  assert.equal(tFailover.keyFailover?.attempts, 3);
  assert.equal(tFailover.keyFailover?.switchedCount, 2);
  assert.equal(tFailover.keyFailover?.finalSlot, 'slot#3');
  assert.deepEqual(tFailover.keyFailover?.triedSlots, ['slot#1', 'slot#2', 'slot#3']);
  assert.equal(tFailover.errorCategory, null);
  assert.equal(tFailover.errorSubKind, null);
  assert.equal(tFailover.errorSummary, null);

  assert.ok(t403, '应存在 403 错误记录');
  assert.equal(t403.status, 'error');
  assert.equal(t403.errorCategory, 'auth_forbidden');
  assert.equal(typeof t403.errorSummary, 'string');
  assert.ok(t403.errorSummary.length > 0);

  assert.ok(tAbort, '应存在 aborted 中止记录');
  assert.equal(tAbort.errorCategory, null, 'aborted 时 errorCategory 恒为 null');
  assert.equal(tAbort.errorSubKind, null, 'aborted 时 errorSubKind 恒为 null');
  assert.equal(tAbort.errorSummary, null, 'aborted 时 errorSummary 恒为 null');

  assert.ok(tBad, '应存在入站 400 错误记录');
  assert.equal(tBad.status, 'error');
  assert.equal(tBad.errorCategory, 'bad_request');
  assert.equal(tBad.transport, 'openai_chat', '入站 400 时 transport 仍须属 4 值闭集非 null');
  assert.equal(tBad.headersMs, null);
  assert.equal(tBad.ttfbMs, null);
  assert.equal(tBad.usage, null);
  assert.equal(tBad.keyFailover?.attempts, 0);
  assert.equal(tBad.keyFailover?.finalSlot, null);
  assert.deepEqual(tBad.keyFailover?.triedSlots, []);
  assert.equal(tBad.requestSkeleton?.messageCount, 0);
  assert.equal(tBad.requestSkeleton?.bodyBytes, Buffer.byteLength(badPayload, 'utf8'));

  // 零密钥与密钥备注泄露
  const serialized = JSON.stringify(settled);
  for (const s of [k1, k2, k3, k4]) assertNoSecretWindows(serialized, s, 'T03 追踪输出');
  assert.equal(serialized.includes('REMARK_BACKUP_ONE'), false, '绝不得泄露用户密钥备注');
  assert.equal(serialized.includes('REMARK_BACKUP_TWO'), false, '绝不得泄露用户密钥备注');
});

test('T04 [追踪·筛选与参数校验] protocol/status/limit 组合筛选、重复同名参数 400 INVALID_FILTER 与禁外部写入', async () => {
  await clearTraces();

  // 写入 2 条 openai（1 ok, 1 error）+ 1 条 anthropic（ok）
  const oa = await activateProvider(srv, {
    name: 'R333 Filter OA',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: 'sk-r333-flt-oa-0123456789abcdef',
    models: ['oa-flt'],
  });
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    id: 'f1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
  })));
  await httpPost(oa.proxyPort, { body: { model: 'oa-flt', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'ok' }] } });
  up.set((_req, res) => sendOnce(res, 500, JSON.stringify({ error: { message: 'boom' } })));
  await httpPost(oa.proxyPort, { body: { model: 'oa-flt', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'err' }] } });

  const an = await activateProvider(srv, {
    name: 'R333 Filter AN',
    type: 'anthropic',
    baseURL: up.baseURL,
    apiKey: 'sk-ant-r333-flt-0123456789abcdef',
    models: ['claude-sonnet-4-6'],
  });
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    id: 'msg_f2', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
    usage: { input_tokens: 5, output_tokens: 5 },
  })));
  await httpPost(an.proxyPort, { body: { model: 'claude-sonnet-4-6', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'an' }] } });

  // 合法筛选组合
  const qOa = await srv.api('GET', `${TRACES_URL}?protocol=openai`);
  assert.equal(qOa.status, 200);
  assert.equal(qOa.json?.totalStored, 3);
  assert.equal(qOa.json?.filteredCount, 2);
  assert.ok(qOa.json.traces.every((t) => t.protocol === 'openai'));

  const qErr = await srv.api('GET', `${TRACES_URL}?status=error`);
  assert.equal(qErr.status, 200);
  assert.equal(qErr.json?.filteredCount, 1);
  assert.equal(qErr.json.traces[0].status, 'error');

  const qLim = await srv.api('GET', `${TRACES_URL}?status=ok&limit=1`);
  assert.equal(qLim.status, 200);
  assert.equal(qLim.json?.filteredCount, 2, 'filteredCount 应为筛选后总数而非截断后条数');
  assert.equal(qLim.json?.traces?.length, 1);

  const qGemEmpty = await srv.api('GET', `${TRACES_URL}?protocol=gemini`);
  assert.equal(qGemEmpty.status, 200);
  assert.equal(qGemEmpty.json?.filteredCount, 0);
  assert.deepEqual(qGemEmpty.json?.traces, []);

  // 非法参数及重复同名查询参数 → 查列表与导出双接口统一 400 INVALID_FILTER
  const invalidQueries = [
    '?protocol=openai&protocol=anthropic',
    '?status=ok&status=error',
    '?limit=5&limit=10',
    '?protocol=',
    '?protocol=bedrock',
    '?status=',
    '?status=pending',
    '?limit=',
    '?limit=0',
    '?limit=101',
    '?limit=-1',
    '?limit=1.5',
    '?limit=10abc',
  ];
  for (const endpoint of [TRACES_URL, EXPORT_URL]) {
    for (const qs of invalidQueries) {
      const r = await srv.api('GET', `${endpoint}${qs}`);
      assert.equal(r.status, 400, `${endpoint}${qs} 应返回 400，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'INVALID_FILTER', `${endpoint}${qs} 错误码须为 INVALID_FILTER，实际 ${r.text}`);
      assert.match(String(r.json?.error || ''), /[\u4e00-\u9fa5]/, `${endpoint}${qs} 须带中文错误说明`);
    }
  }

  // 不提供任何外部 HTTP 写入或注入追踪记录的接口
  const injectRes = await srv.api('POST', TRACES_URL, { id: 'forged', protocol: 'openai', status: 'ok' });
  assert.ok(injectRes.status === 404 || injectRes.status === 405, `不应存在外部写入追踪接口，实际 HTTP ${injectRes.status}`);
  const afterInject = await srv.api('GET', TRACES_URL);
  assert.equal(afterInject.json?.totalStored, 3, '外部 POST 不得污染追踪存量');
});

test('T05 [追踪·脱敏导出与零泄露红线] 无冒号文件名、全类型凭据/Cookie/AWS4/URL 脱敏、ANSI/Bidi 剥除与 16KiB 硬上限', async () => {
  await clearTraces();

  const K_MAIN = 'sk-r333-leak-main-ZXCVBNM12345678';
  const K_BAK = 'tp-r333-leak-bak1-QWERTYU87654321';
  const K_DIS = 'gsk_r333_leak_disabled_ASDFGHJ9999';
  const K_REMARK = 'MY_SECRET_REMARK_R333_LABEL';

  const oa = await activateProvider(srv, {
    name: 'Leak\u001b[31mTest\u001b[0m\u202eProvider',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: K_MAIN,
    apiKeys: [
      { id: 'b1', key: K_BAK, label: K_REMARK, enabled: true },
      { id: 'b2', key: K_DIS, label: 'STOPPED_SECRET_REMARK', enabled: false },
    ],
    keyPoolStrategy: 'failover',
    models: ['oa-leak'],
  });

  const jwtSecret = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJyMzMzIn0.R333JwtSignatureSecret999';
  const awsCredSecret = 'AKIAIOSFODNN7EXAMPLE';
  const awsSigSecret = 'aws4sigdeadbeef0123456789abcdef0123456789';
  const cookieSecret = 'SESSION_COOKIE_SECRET_VALUE_AAA';
  const setCookieSecret = 'SET_COOKIE_SECRET_VALUE_BBB';
  const xApiKeySecret = 'XAPIKEY_SECRET_VALUE_CCC';
  const googKeySecret = 'AIzaSyR333GoogSecretValue1234567890';
  const xAuthSecret = 'XAUTH_SECRET_VALUE_DDD';
  const jsonApiKeySecret = 'JSON_ESCAPED_APIKEY_SECRET_EEE';
  const singleAccessSecret = 'SINGLE_QUOTED_ACCESS_SECRET_FFF';
  const clientSecretVal = 'CLIENT_SECRET_VALUE_GGG';
  const refreshSecretVal = 'REFRESH_TOKEN_SECRET_HHH';
  const privateKeySecret = 'PRIVATE_KEY_SECRET_III';
  const ghpSecret = 'ghp_R333GitHubPatSecretToken0123456789';
  const urlPassSecret = 'URL_PASSWORD_SECRET_JJJ';
  const urlQuerySecret = 'URL_QUERY_SECRET_KKK';
  const urlHashSecret = 'URL_HASH_SECRET_LLL';
  const basicSecret = 'dXNlcjpwYXNzU0VDUkVUUjMzMw==';

  const toxicErr = [
    `\u001b[31mERROR\u001b[0m \u202eLeak check: ${K_MAIN} and ${K_BAK} and ${K_DIS}`,
    `Authorization: Bearer ${jwtSecret}`,
    `Authorization: AWS4-HMAC-SHA256 Credential=${awsCredSecret}/20261228/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=${awsSigSecret}`,
    `Proxy-Authorization: Basic ${basicSecret}`,
    `Cookie: sid=${cookieSecret}; csrf=CSRF_SECRET_VAL`,
    `Set-Cookie: sess=${setCookieSecret}; HttpOnly; Path=/`,
    `x-api-key: ${xApiKeySecret} x-goog-api-key: ${googKeySecret} x-auth-token: ${xAuthSecret}`,
    `{\\"api_key\\":\\"${jsonApiKeySecret}\\", 'access_token': '${singleAccessSecret}', "client_secret": "${clientSecretVal}", "refresh_token": "${refreshSecretVal}", "private_key": "${privateKeySecret}"}`,
    `token=${ghpSecret} https://alice:${urlPassSecret}@upstream.example.invalid/v1/chat?key=${urlQuerySecret}&alt=sse#${urlHashSecret}`,
    'PADDING_'.repeat(3000),
  ].join('\n');

  up.set((_req, res) => sendOnce(res, 400, JSON.stringify({ error: { message: toxicErr } })));
  const rToxic = await httpPost(oa.proxyPort, {
    body: { model: 'oa-leak', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'trigger toxic error' }] },
  });
  assert.equal(rToxic.status, 400);

  // 1) 查询接口与导出接口双出口校验
  const listRes = await srv.api('GET', TRACES_URL);
  assert.equal(listRes.status, 200);
  const expRes = await srv.api('GET', `${EXPORT_URL}?protocol=openai&limit=50`);
  assert.equal(expRes.status, 200, `导出接口应返回 200，实际 ${expRes.status}: ${expRes.text.slice(0, 300)}`);

  // 导出响应头契约
  assert.match(String(expRes.headers.get('content-type') || ''), /^application\/json;\s*charset=utf-8$/i);
  const cd = String(expRes.headers.get('content-disposition') || '');
  assert.match(
    cd,
    /^attachment;\s*filename="cc-gui-request-traces-\d{8}-\d{6}\.json"$/,
    `Content-Disposition 须为无冒号跨平台合法文件名，实际: ${cd}`,
  );
  assert.equal(cd.includes(':'), false, '导出文件名绝不可含冒号');
  assert.equal(String(expRes.headers.get('x-content-type-options') || '').toLowerCase(), 'nosniff');
  assert.match(String(expRes.headers.get('cache-control') || ''), /no-store/i);

  // 导出 JSON 顶层结构契约
  assert.equal(expRes.json?.schemaVersion, 1);
  assert.equal(typeof expRes.json?.exportedAt, 'number');
  assert.equal(expRes.json?.redacted, true);
  assert.equal(expRes.json?.capacity, 100);
  assert.equal(expRes.json?.count, expRes.json?.traces?.length);
  assert.deepEqual(expRes.json?.filters, { protocol: 'openai', status: null, limit: 50 });
  assert.ok(expRes.json.traces.length >= 1);

  const forbiddenSecrets = [
    jwtSecret, awsCredSecret, awsSigSecret, basicSecret,
    cookieSecret, setCookieSecret, xApiKeySecret, googKeySecret, xAuthSecret,
    jsonApiKeySecret, singleAccessSecret, clientSecretVal, refreshSecretVal, privateKeySecret,
    ghpSecret, urlPassSecret, urlQuerySecret, urlHashSecret, K_REMARK, 'STOPPED_SECRET_REMARK',
  ];

  for (const [label, payloadText, traces] of [
    ['查询接口', listRes.text, listRes.json.traces],
    ['导出接口', expRes.text, expRes.json.traces],
  ]) {
    assertNoAnsiOrBidi(payloadText, label);
    for (const k of [K_MAIN, K_BAK, K_DIS]) {
      assertNoSecretWindows(payloadText, k, label);
    }
    for (const sec of forbiddenSecrets) {
      assert.equal(payloadText.includes(sec), false, `${label}: 严禁泄露敏感凭据 ${sec}`);
    }
    for (const t of traces) {
      const byteLen = Buffer.byteLength(JSON.stringify(t), 'utf8');
      assert.ok(byteLen <= 16_384, `${label}: 单条追踪记录序列化后必须 <= 16,384 字节，实际 ${byteLen}`);
      assert.ok(Array.from(String(t.providerName || '')).length <= 128, `${label}: providerName <= 128`);
      assert.ok(Array.from(String(t.upstreamUrl || '')).length <= 256, `${label}: upstreamUrl <= 256`);
      assert.equal(/[?#]/.test(String(t.upstreamUrl || '')), false, `${label}: upstreamUrl 绝不含查询串或锚点`);
      if (t.errorSummary !== null) {
        assert.ok(Array.from(t.errorSummary).length <= 500, `${label}: errorSummary <= 500 码点`);
      }
    }
  }
});

test('T06 [追踪·清空幂等与 401 门禁] 清空返回计数、重复清空幂等、seq 继续递增、远端未授权 401 拦截', async () => {
  await clearTraces();
  const oa = await activateProvider(srv, {
    name: 'R333 Clear Auth OA',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: 'sk-r333-clr-0123456789abcdef',
    models: ['oa-clr'],
  });
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    id: 'clr1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 },
  })));
  await httpPost(oa.proxyPort, { body: { model: 'oa-clr', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'c1' }] } });
  await httpPost(oa.proxyPort, { body: { model: 'oa-clr', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'c2' }] } });

  const before = await srv.api('GET', TRACES_URL);
  assert.equal(before.status, 200);
  assert.equal(before.json?.totalStored, 2);
  const maxSeqBefore = before.json.traces[0].seq;

  // 1) 未授权远端请求（模拟经隧道/代理无登录 Cookie）→ 全部 401，且不得清空缓存
  const unauthHeaders = {
    Host: 'localhost',
    'CF-Ray': 'r333-auth-check-ray',
    'CF-Connecting-IP': '203.0.113.42',
  };
  let authCheck = await httpRaw(srv.port, { method: 'GET', path: '/api/auth-status', headers: unauthHeaders });
  assert.equal(authCheck.status, 200);
  let setTempPassword = false;
  if (authCheck.json?.authed === true) {
    // 含 *.local.js 的本地私用构建空 HOME 默认不自动生成随机访问密码；
    // 经公开接口临时设置测试密码启用远端鉴权后再校验未登录 401。
    const pwdRes = await srv.api('POST', '/api/network/password', { password: 'r333-test-pass-1234' });
    assert.equal(pwdRes.status, 200, `临时启用测试密码应返 200，实际 ${pwdRes.status}`);
    setTempPassword = true;
    authCheck = await httpRaw(srv.port, { method: 'GET', path: '/api/auth-status', headers: unauthHeaders });
    assert.equal(authCheck.status, 200);
  }
  try {
    assert.equal(authCheck.json?.authed, false, '前置校验：带 CF 头的外部未登录请求应为未认证态');

    const unauthList = await httpRaw(srv.port, { method: 'GET', path: TRACES_URL, headers: unauthHeaders });
    assert.equal(unauthList.status, 401, `未授权查询应返 401，实际 ${unauthList.status}`);
    const unauthExp = await httpRaw(srv.port, { method: 'GET', path: EXPORT_URL, headers: unauthHeaders });
    assert.equal(unauthExp.status, 401, `未授权导出应返 401，实际 ${unauthExp.status}`);
    const unauthDel = await httpRaw(srv.port, { method: 'DELETE', path: TRACES_URL, headers: unauthHeaders });
    assert.equal(unauthDel.status, 401, `未授权清空应返 401，实际 ${unauthDel.status}`);

    // 伪造非法 Host → 403 DNS-rebinding 防护
    const evilHost = await httpRaw(srv.port, { method: 'GET', path: TRACES_URL, headers: { Host: 'evil.example.invalid' } });
    assert.equal(evilHost.status, 403, `非法 Host 应返 403，实际 ${evilHost.status}`);

    // 确认未授权 DELETE 未影响数据
    const stillThere = await srv.api('GET', TRACES_URL);
    assert.equal(stillThere.json?.totalStored, 2, '未授权 DELETE 绝不得清空追踪数据');
  } finally {
    if (setTempPassword) {
      await srv.api('POST', '/api/network/password', { clear: true }).catch(() => {});
    }
  }

  // 2) 本机正常清空 + 幂等重复清空 + 清空后新请求 seq 单调递增
  const del1 = await srv.api('DELETE', TRACES_URL);
  assert.equal(del1.status, 200);
  assert.deepEqual(del1.json, { ok: true, cleared: 2 });

  const empty = await srv.api('GET', TRACES_URL);
  assert.equal(empty.status, 200);
  assert.equal(empty.json?.totalStored, 0);
  assert.equal(empty.json?.filteredCount, 0);
  assert.deepEqual(empty.json?.traces, []);

  const del2 = await srv.api('DELETE', TRACES_URL);
  assert.equal(del2.status, 200);
  assert.deepEqual(del2.json, { ok: true, cleared: 0 });

  await httpPost(oa.proxyPort, { body: { model: 'oa-clr', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'c3' }] } });
  const afterNew = await srv.api('GET', TRACES_URL);
  assert.equal(afterNew.status, 200);
  assert.equal(afterNew.json?.totalStored, 1);
  assert.ok(afterNew.json.traces[0].seq > maxSeqBefore, `清空后新请求 seq(${afterNew.json.traces[0].seq}) 须严格大于清空前最大 seq(${maxSeqBefore})`);
});
