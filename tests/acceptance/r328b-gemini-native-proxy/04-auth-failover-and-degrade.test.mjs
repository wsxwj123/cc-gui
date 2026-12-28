// r328b-gemini-native-proxy 验收（四）：鉴权边界、非官方回退缓存、5 维 400 降级、错误分类、多 Key 池与超时（T19–T24）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  SSE_CT,
  makeRunDir,
  rmDirSafe,
  startUpstream,
  startOfficialHttpsMock,
  startIsolatedServer,
  activateGeminiProvider,
  sendOnce,
  writeChunk,
  gemResponse,
  gemSse,
  geminiAuthOf,
  httpPost,
  assertErrorEnvelope,
  assertNoSecretWindows,
  sleep,
} from './lib.mjs';

const up = await startUpstream();
const srv = await startIsolatedServer({ tag: 'auth-pool' });

after(async () => {
  await Promise.all([up.close(), srv.stop()]);
});

const okGem = (text = 'ok') => (_req, res) => sendOnce(res, 200, JSON.stringify(gemResponse([{ text }])));

test('T19 官方域 googleapis.com 恒锁 x-goog-api-key 禁回退 Bearer 且禁 ?key=（含大写与端口归一化，离线 TLS 隧道验证）', async () => {
  const runDir = makeRunDir('official-tls');
  const officialMock = await startOfficialHttpsMock(runDir);
  const srvOff = await startIsolatedServer({
    tag: 'official',
    existingRunDir: runDir,
    extraEnv: {
      HTTPS_PROXY: officialMock.proxyURL,
      NODE_USE_ENV_PROXY: '1',
      NODE_EXTRA_CA_CERTS: officialMock.certFile,
    },
  });
  try {
    const key = 'AIzaSy-T19-official-LOCKED123456';
    for (const [label, officialUrl] of [
      ['标准官方域', 'https://generativelanguage.googleapis.com/v1beta'],
      ['大写含端口官方域', 'https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta'],
    ]) {
      const { proxyPort } = await activateGeminiProvider(srvOff, {
        name: `T19 ${label}`,
        baseURL: officialUrl,
        apiKey: key,
        models: ['gemini-2.5-flash'],
      });

      // (a) 正常 200：恒用 x-goog-api-key，绝无 Authorization，绝无 ?key=
      officialMock.set(okGem('official-ok'));
      const rOk = await httpPost(proxyPort, {
        body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hi' }] },
      });
      assert.equal(rOk.status, 200, `[${label}] 应 200，实际 ${rOk.status}: ${rOk.text}`);
      assert.equal(officialMock.requests.length, 1);
      const authOk = geminiAuthOf(officialMock.requests[0]);
      assert.equal(authOk.xGoog, key, `[${label}] 必须通过 x-goog-api-key 发送密钥`);
      assert.equal(authOk.auth, null, `[${label}] 绝不得发送 Authorization 头`);
      assert.equal(authOk.hasQueryKey, false, `[${label}] 绝不得拼接 ?key=`);

      // (b) 官方域返回 401 / 403 -> 恒锁 x-goog-api-key，绝不发起 Authorization: Bearer 回退
      for (const status of [401, 403]) {
        officialMock.set((_req, res) => sendOnce(res, status, JSON.stringify({
          error: {
            code: status,
            status: status === 401 ? 'UNAUTHENTICATED' : 'PERMISSION_DENIED',
            message: 'auth denied',
            details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: status === 401 ? 'API_KEY_INVALID' : 'API_KEY_SERVICE_BLOCKED' }],
          },
        })));
        const rErr = await httpPost(proxyPort, {
          body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'denied' }] },
        });
        assert.equal(rErr.status, status, `[${label}] HTTP ${status} 应如实返回`);
        assert.equal(officialMock.requests.length, 1, `[${label}] 官方域遇 ${status} 严禁回退 Bearer 重试，实际发了 ${officialMock.requests.length} 次`);
        assert.equal(geminiAuthOf(officialMock.requests[0]).auth, null);
      }
    }
  } finally {
    await srvOff.stop({ cleanupDir: false });
    await officialMock.close();
    rmDirSafe(runDir);
  }
});

test('T20 非官方中转首试 401/403 自动回退 Bearer 并缓存、再遇 401 重探 1 次、双 401 不缓存不双记账、回退断连不缓存', async () => {
  const k0 = 'sk-t20-relay-k0-000111222333';
  const k1 = 'sk-t20-relay-k1-000111222333';
  const { id, proxyPort } = await activateGeminiProvider(srv, {
    name: 'T20 Relay Auth',
    baseURL: `${up.baseURL}/relay-a/v1beta`,
    apiKey: k0,
    apiKeys: [{ id: 'b1', key: k1, enabled: true }],
    models: ['gemini-2.5-flash'],
  });

  // 1) 首试 x-goog-api-key 返回 401 -> 同 Key 回退 Bearer 成功，且 primary 保持 active（不标故障、不切 k1）
  up.set((_req, res, rec) => {
    const a = geminiAuthOf(rec);
    assert.equal(a.hasQueryKey, false);
    if (a.bearer === k0) return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'bearer-ok' }])));
    return sendOnce(res, 401, JSON.stringify({ error: { code: 401, message: 'need bearer' } }));
  });
  const r1 = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'm1' }] },
  });
  assert.equal(r1.status, 200, `非官方中转回退 Bearer 应 200，实际 ${r1.status}: ${r1.text}`);
  assert.equal(up.requests.length, 2, '首试 x-goog-api-key + 回退 Bearer 共 2 次');
  assert.equal(geminiAuthOf(up.requests[0]).xGoog, k0);
  assert.equal(geminiAuthOf(up.requests[1]).bearer, k0);
  const kp1 = (await srv.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
  assert.equal(kp1?.keyPool?.find((k) => k.id === 'primary')?.status, 'active', '成功回退 Bearer 时不得把 primary 标为故障');

  // 2) 第二次请求：命中同一 origin + 路径前缀缓存，直接发 Bearer（仅 1 次往返）
  up.clear();
  const r2 = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'm2' }] },
  });
  assert.equal(r2.status, 200);
  assert.equal(up.requests.length, 1, '命中缓存后应直接发送 Bearer（1 次请求）');
  assert.equal(geminiAuthOf(up.requests[0]).bearer, k0);

  // 3) 缓存 Bearer 后续再遇 401 -> 允许重探 1 次切回 x-goog-api-key 成功
  up.set((_req, res, rec) => {
    const a = geminiAuthOf(rec);
    if (a.xGoog === k0) return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'reprobe-xgoog-ok' }])));
    return sendOnce(res, 401, JSON.stringify({ error: { code: 401, message: 'switched back to x-goog' } }));
  });
  const r3 = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'm3' }] },
  });
  assert.equal(r3.status, 200, `缓存方式遇 401 应允许重探 1 次切回 x-goog-api-key，实际 ${r3.status}`);
  assert.equal(up.requests.length, 2);
  assert.equal(geminiAuthOf(up.requests[0]).bearer, k0);
  assert.equal(geminiAuthOf(up.requests[1]).xGoog, k0);

  // 4) 换新路径前缀 /relay-both-401：k0 两种方式全 401 -> 不写入 Bearer 缓存、以单次故障记账并切换 k1（k1 首试仍走 x-goog-api-key）
  const { proxyPort: pFail } = await activateGeminiProvider(srv, {
    name: 'T20 Both401',
    baseURL: `${up.baseURL}/relay-both-401/v1beta`,
    apiKey: k0,
    apiKeys: [{ id: 'b1', key: k1, enabled: true }],
    models: ['gemini-2.5-flash'],
  });
  up.set((_req, res, rec) => {
    const a = geminiAuthOf(rec);
    if (a.key === k1 && a.xGoog === k1) return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'k1-xgoog-ok' }])));
    return sendOnce(res, 401, JSON.stringify({ error: { code: 401, message: 'bad key' } }));
  });
  const rBoth = await httpPost(pFail, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'both401' }] },
  });
  assert.equal(rBoth.status, 200, `k0 双 401 后应切 k1 成功，实际 ${rBoth.status}: ${rBoth.text}`);
  assert.equal(rBoth.headers['x-cgui-key-failover-tried'], '1');
  const k1Req = up.requests.find((r) => geminiAuthOf(r).key === k1);
  assert.equal(geminiAuthOf(k1Req).xGoog, k1, 'k0 双 401 失败不得写入 Bearer 缓存，切 k1 首试仍应走 x-goog-api-key');

  // 5) 换新路径前缀 /relay-neterr：首试 401 后 Bearer 回退遇断连 -> 不写入缓存且明确失败收口
  const { proxyPort: pNet } = await activateGeminiProvider(srv, {
    name: 'T20 NetErr',
    baseURL: `${up.baseURL}/relay-neterr/v1beta`,
    apiKey: k0,
    models: ['gemini-2.5-flash'],
  });
  up.set((_req, res, rec) => {
    if (geminiAuthOf(rec).bearer) {
      res.socket.destroy();
      return;
    }
    sendOnce(res, 401, JSON.stringify({ error: { code: 401, message: 'try bearer' } }));
  });
  const rNet = await httpPost(pNet, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'neterr' }] },
  });
  assert.ok(rNet.status >= 400, `Bearer 回退断连应明确错误收口，实际 ${rNet.status}`);
  // 下一次请求仍须首试 x-goog-api-key（证明未写入错误缓存）
  up.set(okGem('after-neterr'));
  const rAfterNet = await httpPost(pNet, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'check-no-cache' }] },
  });
  assert.equal(rAfterNet.status, 200);
  assert.equal(geminiAuthOf(up.requests[0]).xGoog, k0, '回退断连绝不得缓存 Bearer');
});

test('T21 五维 400 能力降级（含 noZeroThinkingBudget/noMinimalThinkingLevel 省略 thinkingConfig）与认证回退复合总往返硬上限 6', async () => {
  // 1) 维度 1：thinkingBudget: 0 拒收 -> 省略 thinkingConfig 成功，且不影响后续正常开启思考
  const { proxyPort: p1 } = await activateGeminiProvider(srv, {
    name: 'T21 D1',
    baseURL: `${up.baseURL}/d1/v1beta`,
    apiKey: 'AIzaSy-T21-d1-000111222333',
    models: ['gemini-2.5-pro'],
  });
  up.set((_req, res, rec) => {
    const tc = rec.json?.generationConfig?.thinkingConfig;
    if (tc && tc.thinkingBudget === 0) {
      return sendOnce(res, 400, JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'thinkingBudget cannot be 0 for this model' } }));
    }
    return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'd1-ok' }])));
  });
  const rD1 = await httpPost(p1, {
    body: { model: 'gemini-2.5-pro', max_tokens: 64, stream: false, thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'off' }] },
  });
  assert.equal(rD1.status, 200, `thinkingBudget:0 400 应降级省略 thinkingConfig 成功，实际 ${rD1.status}: ${rD1.text}`);
  assert.equal(up.requests.length, 2);
  assert.equal(up.requests[1].json?.generationConfig?.thinkingConfig, undefined);
  // 后续正常开启思考不受 noZeroThinkingBudget 影响
  up.clear();
  const rD1On = await httpPost(p1, {
    body: { model: 'gemini-2.5-pro', max_tokens: 4096, stream: false, thinking: { type: 'enabled', budget_tokens: 2048 }, messages: [{ role: 'user', content: 'on' }] },
  });
  assert.equal(rD1On.status, 200);
  assert.equal(up.requests[0].json?.generationConfig?.thinkingConfig?.thinkingBudget, 2048, 'noZeroThinkingBudget 降级不得影响后续正常开启思考');

  // 2) 维度 2：thinkingLevel: "minimal" 拒收 -> 省略 thinkingConfig 成功
  const { proxyPort: p2 } = await activateGeminiProvider(srv, {
    name: 'T21 D2',
    baseURL: `${up.baseURL}/d2/v1beta`,
    apiKey: 'AIzaSy-T21-d2-000111222333',
    models: ['gemini-3-pro'],
  });
  up.set((_req, res, rec) => {
    if (rec.json?.generationConfig?.thinkingConfig?.thinkingLevel === 'minimal') {
      return sendOnce(res, 400, JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'thinkingLevel minimal is not supported' } }));
    }
    return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'd2-ok' }])));
  });
  const rD2 = await httpPost(p2, {
    body: { model: 'gemini-3-pro', max_tokens: 64, stream: false, thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'min' }] },
  });
  assert.equal(rD2.status, 200, `thinkingLevel:minimal 400 应降级省略 thinkingConfig 成功，实际 ${rD2.status}: ${rD2.text}`);
  assert.equal(up.requests.length, 2);
  assert.equal(up.requests[1].json?.generationConfig?.thinkingConfig, undefined);

  // 3) 维度 3：functionCall.id 拒收 -> 对称剥离 functionCall.id 与 functionResponse.id 重试成功
  const { proxyPort: p3 } = await activateGeminiProvider(srv, {
    name: 'T21 D3',
    baseURL: `${up.baseURL}/d3/v1beta`,
    apiKey: 'AIzaSy-T21-d3-000111222333',
    models: ['gemini-2.5-flash'],
  });
  up.set((_req, res, rec) => {
    const raw = JSON.stringify(rec.json || {});
    if (raw.includes('"id":"tu_d3"')) {
      return sendOnce(res, 400, JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Unknown name "id" at functionCall' } }));
    }
    return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'd3-ok' }])));
  });
  const toolHistory = [
    { role: 'user', content: 'call tool' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_d3', name: 'echo', input: { v: 1 } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_d3', content: 'res' }] },
  ];
  const rD3 = await httpPost(p3, {
    body: { model: 'gemini-2.5-flash', max_tokens: 64, stream: false, messages: toolHistory },
  });
  assert.equal(rD3.status, 200, `functionCall.id 拒收应自动对称剥离重试成功，实际 ${rD3.status}: ${rD3.text}`);
  assert.equal(up.requests.length, 2);
  const retryContents3 = up.requests[1].json?.contents || [];
  const fc3 = retryContents3.find((c) => c.role === 'model')?.parts?.find((p) => p.functionCall)?.functionCall;
  const fr3 = retryContents3[retryContents3.length - 1]?.parts?.find((p) => p.functionResponse)?.functionResponse;
  assert.equal('id' in fc3, false, '重试时 functionCall.id 应剥离');
  assert.equal('id' in fr3, false, '重试时 functionResponse.id 应与 functionCall.id 对称剥离');

  // 4) 维度 4：全量 thinkingConfig 拒收 -> 省略 thinkingConfig 重试成功（维度 5 thoughtSignature 已在 T17 验证，此处再结合复合验证）
  const { proxyPort: p4 } = await activateGeminiProvider(srv, {
    name: 'T21 D4',
    baseURL: `${up.baseURL}/d4/v1beta`,
    apiKey: 'AIzaSy-T21-d4-000111222333',
    models: ['gemini-2.5-pro'],
  });
  up.set((_req, res, rec) => {
    if (rec.json?.generationConfig?.thinkingConfig) {
      return sendOnce(res, 400, JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Unknown name "thinkingConfig" at generationConfig' } }));
    }
    return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'd4-ok' }])));
  });
  const rD4 = await httpPost(p4, {
    body: { model: 'gemini-2.5-pro', max_tokens: 4096, stream: false, effort: 'high', messages: [{ role: 'user', content: 'no tc' }] },
  });
  assert.equal(rD4.status, 200);
  assert.equal(up.requests.length, 2);
  assert.equal(up.requests[1].json?.generationConfig?.thinkingConfig, undefined);

  // 5) 复合场景：401 回退 Bearer + 400 剥离 functionCall.id + 400 剥离 thoughtSignature -> 在总往返上限 6 内成功
  const { proxyPort: pCombo } = await activateGeminiProvider(srv, {
    name: 'T21 Combo',
    baseURL: `${up.baseURL}/combo/v1beta`,
    apiKey: 'sk-t21-combo-000111222333',
    models: ['gemini-2.5-pro'],
  });
  up.set((_req, res, rec) => {
    if (!geminiAuthOf(rec).bearer) {
      return sendOnce(res, 401, JSON.stringify({ error: { code: 401, message: 'use bearer' } }));
    }
    const raw = JSON.stringify(rec.json || {});
    if (raw.includes('"id":"tu_d3"')) {
      return sendOnce(res, 400, JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Unknown name "id" at functionCall' } }));
    }
    if (raw.includes('thoughtSignature')) {
      return sendOnce(res, 400, JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Unknown name "thoughtSignature"' } }));
    }
    return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'combo-ok' }])));
  });
  const rCombo = await httpPost(pCombo, {
    body: { model: 'gemini-2.5-pro', max_tokens: 64, stream: false, messages: toolHistory },
  });
  assert.equal(rCombo.status, 200, `认证回退与多维 400 降级复合场景应成功，实际 ${rCombo.status}: ${rCombo.text}`);
  assert.ok(up.requests.length >= 3 && up.requests.length <= 6, `复合往返次数应在 3..6，实际 ${up.requests.length}`);

  // 6) 总往返硬上限 6：5 枚启用 Key 叠加首次 401 鉴权回退 -> 单次请求总上游往返严格 <= 6
  const keys5 = Array.from({ length: 5 }, (_, i) => `sk-t21-cap6-${i}-000111222333`);
  const { proxyPort: pCap6 } = await activateGeminiProvider(srv, {
    name: 'T21 Cap6',
    baseURL: `${up.baseURL}/cap6/v1beta`,
    apiKey: keys5[0],
    apiKeys: keys5.slice(1).map((k, i) => ({ id: `k${i + 1}`, key: k, enabled: true })),
    models: ['gemini-2.5-flash'],
  });
  up.set((_req, res) => sendOnce(res, 401, JSON.stringify({ error: { code: 401, message: 'all invalid' } })));
  const rCap6 = await httpPost(pCap6, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'cap6' }] },
  });
  assert.equal(rCap6.status, 401);
  assert.ok(up.requests.length <= 6, `含认证回退与切 Key 的总上游往返必须严格 <= 6，实际 ${up.requests.length}`);
});

test('T22 错误体兼容（数组/SSE 内嵌）、结构化 ErrorInfo 鉴权防误判、RetryInfo ceil 钳位与日配额精准归类', async () => {
  const k0 = 'AIzaSy-T22-k0-000111222333';
  const k1 = 'AIzaSy-T22-k1-000111222333';
  const { id, proxyPort } = await activateGeminiProvider(srv, {
    name: 'T22 Errors',
    baseURL: `${up.baseURL}/t22/v1beta`,
    apiKey: k0,
    apiKeys: [{ id: 'b1', key: k1, enabled: true }],
    models: ['gemini-2.5-flash'],
  });

  // 1) 数组包装错误体 [{ error: { code: 400, ErrorInfo: API_KEY_INVALID } }] -> 归 auth_invalid(401) 并标 k0 invalid、切 k1 成功
  up.set((_req, res, rec) => {
    if (geminiAuthOf(rec).key === k0) {
      return sendOnce(res, 400, JSON.stringify([{
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'API key not valid.',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
        },
      }]));
    }
    return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'k1-after-400-auth' }])));
  });
  const rAuth400 = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'e1' }] },
  });
  assert.equal(rAuth400.status, 200);
  let kp = (await srv.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
  assert.equal(kp?.keyPool?.find((k) => k.id === 'primary')?.status, 'invalid');
  assert.equal(kp?.keyPool?.find((k) => k.id === 'primary')?.lastErrorCategory, 'auth_invalid');
  await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, {});

  // 2) 普通 HTTP 400 仅在自然语言 message 回显 "API_KEY_INVALID"（无顶层 ErrorInfo）-> 绝不误判为 auth_invalid，不切 Key
  up.set((_req, res) => sendOnce(res, 400, JSON.stringify({
    error: { code: 400, status: 'INVALID_ARGUMENT', message: 'User prompt mentioned API_KEY_INVALID literally' },
  })));
  const rPlain400 = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'e2' }] },
  });
  assert.equal(rPlain400.status, 400, `普通 400 文本回显绝不得误判为 401，实际 ${rPlain400.status}`);
  assert.notEqual(rPlain400.headers['x-cgui-error-category'], 'auth_invalid');
  assert.equal(up.requests.length, 1, '普通 400 业务错不得切 Key');

  // 3) 结构化 ErrorInfo API_KEY_IP_ADDRESS_BLOCKED -> auth_forbidden (403)
  up.set((_req, res) => sendOnce(res, 403, JSON.stringify({
    error: {
      code: 403,
      status: 'PERMISSION_DENIED',
      message: 'ip blocked',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_IP_ADDRESS_BLOCKED' }],
    },
  })));
  const rForb = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'e3' }] },
  });
  assertErrorEnvelope(rForb, { status: 403, category: 'auth_forbidden' }, '结构化 API_KEY_IP_ADDRESS_BLOCKED');
  await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, {});

  // 4) RetryInfo.retryDelay="4.2s" -> Retry-After: 5 (ceil)；"9999s" -> 钳位 600；且流式未写头内嵌 data: {"error": ...} 同样正确解析
  up.set(async (_req, res) => {
    res.writeHead(200, { 'content-type': SSE_CT, connection: 'close' });
    await writeChunk(res, gemSse({
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: 'rate limited with daily quota wording in plain text only',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '4.2s' }],
      },
    }));
    res.end();
  });
  const rRate = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'e4' }] },
  });
  assertErrorEnvelope(rRate, { status: 429, category: 'rate_limited' }, '无 QuotaFailure 的 429 不得误判日配额');
  assert.equal(Number(rRate.headers['retry-after']), 5, `RetryInfo 4.2s 应向上取整为 5，实际 ${rRate.headers['retry-after']}`);
  await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, {});

  up.set((_req, res) => sendOnce(res, 429, JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: 'slow down',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '9999s' }],
    },
  })));
  const rClamp = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'e4b' }] },
  });
  assert.equal(Number(rClamp.headers['retry-after']), 600, `RetryInfo 9999s 应钳位至 600，实际 ${rClamp.headers['retry-after']}`);
  await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, {});

  // 5) 顶层 QuotaFailure.violations[].quotaId 含 PerDay -> 归 quota_exhausted 且冷却约 30 分钟
  up.set((_req, res, rec) => {
    if (geminiAuthOf(rec).key === k0) {
      return sendOnce(res, 429, JSON.stringify({
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          message: 'quota exceeded',
          details: [{
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests' }],
          }],
        },
      }));
    }
    return sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'k1-after-daily' }])));
  });
  const rDaily = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'e5' }] },
  });
  assert.equal(rDaily.status, 200);
  kp = (await srv.api('GET', `/api/custom-providers/${id}/key-pool`)).json;
  const pSlot = kp?.keyPool?.find((k) => k.id === 'primary');
  assert.equal(pSlot?.status, 'cooling');
  assert.equal(pSlot?.lastErrorCategory, 'quota_exhausted');
  assert.ok(pSlot.cooldownUntil - Date.now() > 25 * 60_000, '日配额冷却时长应接近 30 分钟');
});

test('T23 多 Key 池观测/重置、单请求 5 枚上限、providerFp 稳定性、全池脱敏（含停用 Key）与 500 码点截断、日志零明文', async () => {
  const keys = Array.from({ length: 6 }, (_, i) => `AIzaSy-T23-key${i}-SECRET000${i}999`);
  const disKey = 'AIzaSy-T23-DISABLED-MUSTREDACT888';
  const { id, proxyPort } = await activateGeminiProvider(srv, {
    name: 'T23 KeyPool',
    baseURL: `${up.baseURL}/t23/v1beta`,
    apiKey: keys[0],
    apiKeys: [
      ...keys.slice(1).map((k, i) => ({ id: `b${i + 1}`, key: k, enabled: true })),
      { id: 'dis', key: disKey, enabled: false },
    ],
    keyPoolStrategy: 'failover',
    models: ['gemini-2.5-flash'],
  });

  // 不存在的 ID 返回 404
  assert.equal((await srv.api('GET', '/api/custom-providers/does-not-exist/key-pool')).status, 404);
  assert.equal((await srv.api('POST', '/api/custom-providers/does-not-exist/key-pool/reset', {})).status, 404);

  const fpBeforeSwitch = (await srv.api('GET', '/api/provider')).json?.providerFp;

  // 6 枚启用 Key 全回 429，且错误体故意超 800 码点并混入主 Key、备用 Key 与已停用 Key
  const longErr = `${'错'.repeat(420)} ${keys[0]} ${keys[3]} ${disKey} ${'误'.repeat(420)}`;
  up.set((_req, res) => sendOnce(res, 429, JSON.stringify({
    error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: longErr },
  }), 'application/json', { 'retry-after': '5' }));

  const rCap = await httpPost(proxyPort, {
    body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'cap' }] },
  });
  assert.equal(rCap.status, 429);
  const triedDistinctKeys = new Set(up.requests.map((r) => geminiAuthOf(r).key));
  assert.equal(triedDistinctKeys.size, 5, `6 枚启用 Key 单请求最多尝试 min(6,5)=5 枚不同密钥，实际 ${triedDistinctKeys.size}`);
  for (const secret of [...keys, disKey]) {
    assertNoSecretWindows(rCap.text, secret, '对外错误响应全池脱敏（含已停用 Key）');
  }
  const errMsg = String(rCap.json?.error?.message || '');
  assert.ok([...errMsg].length <= 500, `报错消息应截断至 <= 500 码点，实际 ${[...errMsg].length}`);

  // 运行时轮换切 Key 后 providerFp 严格不变
  const fpAfterRuntime = (await srv.api('GET', '/api/provider')).json?.providerFp;
  assert.equal(fpAfterRuntime, fpBeforeSwitch, '运行时多 Key 轮换绝不得改变 providerFp');

  // 一键复位后所有启用槽位恢复 active
  const rst = await srv.api('POST', `/api/custom-providers/${id}/key-pool/reset`, {});
  assert.equal(rst.status, 200);
  assert.equal(rst.json?.ok, true);
  assert.ok(rst.json?.keyPool?.filter((k) => k.enabled !== false).every((k) => k.status === 'active'));

  // 编辑启停某枚密钥后 providerFp 必定变化
  const putToggle = await srv.api('PUT', `/api/custom-providers/${id}`, {
    name: 'T23 KeyPool',
    type: 'gemini',
    baseURL: `${up.baseURL}/t23/v1beta`,
    apiKeys: [
      ...keys.slice(1).map((_, i) => ({ id: `b${i + 1}`, enabled: true })),
      { id: 'dis', enabled: true },
    ],
    models: ['gemini-2.5-flash'],
  });
  assert.equal(putToggle.status, 200);
  const fpAfterEdit = (await srv.api('GET', '/api/provider')).json?.providerFp;
  assert.notEqual(fpAfterEdit, fpBeforeSwitch, '增删改启停密钥后 providerFp 必须变化');

  // 后端日志零明文密钥
  const logs = srv.readLogs();
  for (const secret of [...keys, disKey]) {
    assert.ok(!logs.includes(secret), '后端日志严禁出现任何明文密钥');
  }
});

test('T24 CGUI_UPSTREAM_HEADERS_TIMEOUT_MS 响应头超时归 headers_timeout（502、x-should-retry: false、不切 Key）', async () => {
  const srvTimeout = await startIsolatedServer({
    tag: 'hdr-timeout',
    extraEnv: { CGUI_UPSTREAM_HEADERS_TIMEOUT_MS: '400' },
  });
  try {
    const { proxyPort } = await activateGeminiProvider(srvTimeout, {
      name: 'T24 Timeout',
      baseURL: `${up.baseURL}/t24/v1beta`,
      apiKey: 'AIzaSy-T24-k0-000111222333',
      apiKeys: [{ id: 'b1', key: 'AIzaSy-T24-k1-000111222333', enabled: true }],
      models: ['gemini-2.5-flash'],
    });

    up.set((_req, res) => {
      const t = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          sendOnce(res, 200, JSON.stringify(gemResponse([{ text: 'too-late' }])));
        }
      }, 2500);
      up.trackTimer(t);
    });

    const r = await httpPost(proxyPort, {
      timeoutMs: 8000,
      body: { model: 'gemini-2.5-flash', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'hang' }] },
    });
    assertErrorEnvelope(r, {
      status: 502,
      category: 'headers_timeout',
      retry: 'false',
    }, '响应头超时');
    assert.equal(up.requests.length, 1, '响应头超时严禁切换备用 Key');
    assert.ok(r.ms < 2200, `覆写 400ms 超时应在 2.2s 内收口，实际 ${Math.round(r.ms)}ms`);
  } finally {
    up.clearTimers();
    await srvTimeout.stop();
  }
});
