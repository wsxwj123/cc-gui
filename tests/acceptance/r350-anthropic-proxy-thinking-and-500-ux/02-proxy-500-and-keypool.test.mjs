// r350 黑盒验收（二）：三路本地代理（OpenAI/Anthropic/Gemini）HTTP 500 归类、退化 JSON、10s 慢响应阈值与多 Key 行为（B08–B11）
// 注意：延迟 11s / 15s 用例采用三路与子场景并行请求，控制总时长约 45s。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  startUpstream,
  startIsolatedServer,
  activateProvider,
  sendOnce,
  httpPost,
  assertErrorEnvelope,
  sleep,
} from './lib.mjs';

const DELAY_OVER_10S_MS = 11_000;
const DELAY_B11_MS = 15_000;

const lanes = [
  { key: 'openai', type: 'openai', model: 'r350-oa-model', kMain: 'sk-r350-oa-main-000111222333', kBak: 'sk-r350-oa-bak-444555666777' },
  { key: 'anthropic', type: 'anthropic', model: 'r350-an-model', kMain: 'sk-r350-an2-main-000111222333', kBak: 'sk-r350-an2-bak-444555666777' },
  { key: 'gemini', type: 'gemini', model: 'gemini-2.5-flash', kMain: 'AIzaSy-r350-gm-main-000111222333', kBak: 'AIzaSy-r350-gm-bak-444555666777' },
];

// 启动三路完全隔离的 server/index.js 与各自假上游
const ctxs = await Promise.all(lanes.map(async (lane) => {
  const up = await startUpstream();
  const srv = await startIsolatedServer({ tag: `r350-${lane.key}` });
  const baseURL = lane.type === 'openai'
    ? `${up.baseURL}/v1`
    : (lane.type === 'gemini' ? `${up.baseURL}/v1beta` : up.baseURL);
  const single = await activateProvider(srv, {
    name: `R350 ${lane.key} Single`,
    type: lane.type,
    baseURL,
    apiKey: lane.kMain,
    models: [lane.model],
  });
  return { ...lane, up, srv, baseURL, activeId: single.id, proxyPort: single.proxyPort };
}));

after(async () => {
  await Promise.all(ctxs.flatMap((c) => [c.up.close(), c.srv.stop()]));
});

const sendTagged = (ctx, tag, extra = {}) => httpPost(ctx.proxyPort, {
  path: '/v1/messages',
  timeoutMs: 30_000,
  body: {
    model: ctx.model,
    max_tokens: 64,
    stream: false,
    messages: [{ role: 'user', content: `R350_TAG:${tag}` }],
    ...extra,
  },
});

test('B08 三路代理快速（<=10s）非额度 HTTP 500 归为 gateway_transient 且无 x-should-retry: false', async () => {
  await Promise.all(ctxs.map(async (ctx) => {
    ctx.up.set((_req, res) => sendOnce(res, 500, JSON.stringify({
      error: { type: 'api_error', message: 'temporary upstream internal failure' },
    }), 'application/json'));
    const r = await sendTagged(ctx, 'B08');
    assertErrorEnvelope(r, { status: 500, category: 'gateway_transient', retry: 'absent' }, `B08 [${ctx.key}]`);
    assert.ok(r.ms <= 10_000, `B08 [${ctx.key}]: 快速响应应在 10s 内完成，实际 ${Math.round(r.ms)}ms`);
  }));
});

test('B09 三路代理延迟 11s 返回 HTTP 500（结构化 JSON 与 text/html）均返 500、gateway_transient 且含 x-should-retry: false', async () => {
  const jobs = [];
  for (const ctx of ctxs) {
    ctx.up.clear();
    ctx.up.setRouter(async (_req, res, rec) => {
      await sleep(DELAY_OVER_10S_MS);
      if (rec.bodyText.includes('R350_TAG:B09_HTML')) {
        return sendOnce(res, 500, '<!doctype html><html><body>500 Internal Server Error</body></html>', 'text/html');
      }
      return sendOnce(res, 500, JSON.stringify({
        error: { type: 'api_error', message: 'slow upstream internal failure' },
      }), 'application/json');
    });

    jobs.push((async () => {
      const rJson = await sendTagged(ctx, 'B09_JSON');
      assertErrorEnvelope(rJson, { status: 500, category: 'gateway_transient', retry: 'false' }, `B09 JSON [${ctx.key}]`);
    })());
    jobs.push((async () => {
      const rHtml = await sendTagged(ctx, 'B09_HTML');
      assertErrorEnvelope(rHtml, { status: 500, category: 'gateway_transient', retry: 'false' }, `B09 HTML [${ctx.key}]`);
    })());
  }
  await Promise.all(jobs);
});

test('B10 三路代理退化 JSON 慢 500、200+数字错误码（500/504/503/502/429）与非回复 200', async () => {
  const cases = [
    // ① 退化 JSON + HTTP 500 + 11s
    { tag: 'B10_DEG_1', delay: DELAY_OVER_10S_MS, status: 500, ct: 'application/json', body: '{"error":{}}', expect: { status: 500, category: 'gateway_transient', retry: 'false' } },
    { tag: 'B10_DEG_2', delay: DELAY_OVER_10S_MS, status: 500, ct: 'application/json', body: '{"detail":""}', expect: { status: 500, category: 'gateway_transient', retry: 'false' } },
    { tag: 'B10_DEG_3', delay: DELAY_OVER_10S_MS, status: 500, ct: 'application/json', body: '{"detail":"   "}', expect: { status: 500, category: 'gateway_transient', retry: 'false' } },
    { tag: 'B10_DEG_4', delay: DELAY_OVER_10S_MS, status: 500, ct: 'application/json', body: '{"error":{"message":"   "}}', expect: { status: 500, category: 'gateway_transient', retry: 'false' } },
    // ② 200 + 显式数字错误码 + 11s
    { tag: 'B10_200_500', delay: DELAY_OVER_10S_MS, status: 200, ct: 'application/json', body: '{"error":{"code":500,"message":"boom"}}', expect: { status: 500, category: 'gateway_transient', retry: 'false' } },
    { tag: 'B10_200_504', delay: DELAY_OVER_10S_MS, status: 200, ct: 'application/json', body: '{"error":{"code":504,"message":"gateway timeout"}}', expect: { status: 504, retry: 'false' } },
    { tag: 'B10_200_503', delay: DELAY_OVER_10S_MS, status: 200, ct: 'application/json', body: '{"error":{"code":503,"message":"unavailable"}}', expect: { status: 503, retry: 'false' } },
    { tag: 'B10_200_502', delay: DELAY_OVER_10S_MS, status: 200, ct: 'application/json', body: '{"error":{"code":502,"message":"bad gateway"}}', expect: { status: 502, retry: 'false' } },
    { tag: 'B10_200_429', delay: DELAY_OVER_10S_MS, status: 200, ct: 'application/json', body: '{"error":{"code":429,"message":"rate limit"}}', expect: { status: 429, retry: 'false' } },
    // ③ 非回复 200 HTML 与无数字码错误体
    { tag: 'B10_200_HTML', delay: 0, status: 200, ct: 'text/html', body: '<!doctype html><html><body>not a model reply</body></html>', expect: { status: 502, category: 'unknown', retry: 'false' } },
    { tag: 'B10_200_NOCODE', delay: 0, status: 200, ct: 'application/json', body: '{"error":{"message":"unclassified error without status code"}}', expect: { status: 502, category: 'unknown', retry: 'false' } },
  ];

  const jobs = [];
  for (const ctx of ctxs) {
    ctx.up.clear();
    ctx.up.setRouter(async (_req, res, rec) => {
      const matched = cases.find((c) => rec.bodyText.includes(`R350_TAG:${c.tag}`));
      if (!matched) return sendOnce(res, 404, 'missing tag', 'text/plain');
      if (matched.delay > 0) await sleep(matched.delay);
      return sendOnce(res, matched.status, matched.body, matched.ct);
    });
    for (const c of cases) {
      jobs.push((async () => {
        const r = await sendTagged(ctx, c.tag);
        assertErrorEnvelope(r, c.expect, `B10 ${c.tag} [${ctx.key}]`);
      })());
    }
  }
  await Promise.all(jobs);
});

test('B11 双 Key 池：快速与 15s 非额度 500 不切 Key 不标故障，15s 额度耗尽 500 返 429 quota_exhausted 且不切 Key', async () => {
  // 切换三路至各自的 2-Key failover 池
  for (const ctx of ctxs) {
    const pool = await activateProvider(ctx.srv, {
      name: `R350 ${ctx.key} Pool`,
      type: ctx.type,
      baseURL: ctx.baseURL,
      apiKey: ctx.kMain,
      apiKeys: [{ id: 'b1', key: ctx.kBak, enabled: true }],
      keyPoolStrategy: 'failover',
      models: [ctx.model],
    });
    ctx.poolId = pool.id;
    ctx.proxyPort = pool.proxyPort;
  }

  const primaryStatus = async (ctx) => {
    const res = await ctx.srv.api('GET', `/api/custom-providers/${ctx.poolId}/key-pool`);
    return res.json?.keyPool?.find((k) => k.id === 'primary')?.status;
  };

  // ①a 快速非额度 HTTP 500
  await Promise.all(ctxs.map(async (ctx) => {
    ctx.up.set((_req, res) => sendOnce(res, 500, JSON.stringify({
      error: { type: 'api_error', message: 'fast internal error' },
    }), 'application/json'));
    const r = await sendTagged(ctx, 'B11_FAST_500');
    assertErrorEnvelope(r, { status: 500, category: 'gateway_transient', retry: 'absent' }, `B11①a 快速500 [${ctx.key}]`);
    assert.equal(r.headers['x-cgui-key-failover-tried'], undefined, `B11①a [${ctx.key}]: 不应切 Key`);
    assert.equal(ctx.up.requests.length, 1, `B11①a [${ctx.key}]: 上游仅收 1 次，实际 ${ctx.up.requests.length}`);
    assert.equal(await primaryStatus(ctx), 'active', `B11①a [${ctx.key}]: 主 Key 应保持 active`);
  }));

  // ①b 15s 非额度 HTTP 500
  await Promise.all(ctxs.map(async (ctx) => {
    ctx.up.set(async (_req, res) => {
      await sleep(DELAY_B11_MS);
      return sendOnce(res, 500, JSON.stringify({
        error: { type: 'api_error', message: 'slow internal error' },
      }), 'application/json');
    });
    const r = await sendTagged(ctx, 'B11_SLOW_500');
    assertErrorEnvelope(r, { status: 500, category: 'gateway_transient', retry: 'false' }, `B11①b 15s 500 [${ctx.key}]`);
    assert.equal(r.headers['x-cgui-key-failover-tried'], undefined, `B11①b [${ctx.key}]: 不应切 Key`);
    assert.equal(ctx.up.requests.length, 1, `B11①b [${ctx.key}]: 上游仅收 1 次，实际 ${ctx.up.requests.length}`);
    assert.equal(await primaryStatus(ctx), 'active', `B11①b [${ctx.key}]: 主 Key 应保持 active`);
  }));

  // ② 15s 额度耗尽 JSON HTTP 500（insufficient_balance）
  await Promise.all(ctxs.map(async (ctx) => {
    ctx.up.set(async (_req, res) => {
      await sleep(DELAY_B11_MS);
      return sendOnce(res, 500, JSON.stringify({
        error: { code: 'insufficient_balance', message: 'insufficient_balance: account depleted' },
      }), 'application/json');
    });
    const r = await sendTagged(ctx, 'B11_QUOTA_500');
    assertErrorEnvelope(r, { status: 429, category: 'quota_exhausted', retry: 'false' }, `B11② 15s 额度500 [${ctx.key}]`);
    assert.equal(r.headers['x-cgui-key-failover-tried'], undefined, `B11② [${ctx.key}]: 额度 500 不切 Key`);
    assert.equal(ctx.up.requests.length, 1, `B11② [${ctx.key}]: 上游仅收 1 次，实际 ${ctx.up.requests.length}`);
  }));
});
