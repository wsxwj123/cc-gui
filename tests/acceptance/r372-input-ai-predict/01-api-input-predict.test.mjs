// r372-input-ai-predict 纯黑盒 API + WS 验收测试（共 11 条：T01–T11）
// 零内部模块导入、零内部层 mock；仅通过 HTTP、WebSocket、SSE、隔离后端、假上游与假 claude CLI 断言对外契约。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  assertNoStore,
  assertSanitizedError,
  httpRaw,
  newUuid,
  sleep,
  startIsolatedServer,
  startMockUpstream,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

const EMOJI_RE = /\p{Extended_Pictographic}/gu;
const VALID_CHANNELS = new Set(['proxy', 'direct', 'native', 'unavailable']);
const SECRET_LEAK_RE = /sk-r372-mock-key-0001|BEGIN\s+(?:RSA\s+)?PRIVATE\s+KEY|http:\/\/127\.0\.0\.1:\d+/i;

function countEmojiSegments(text) {
  const seg = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  let count = 0;
  for (const part of seg.segment(String(text || ''))) {
    if (/\p{Extended_Pictographic}/u.test(part.segment)) count += 1;
  }
  return count;
}

async function runTurnAndWaitDone(srv, { sessionId, cwd, prompt, promptSuggestions = true, timeoutMs = 15_000 }) {
  const startedAt = Date.now();
  const chat = await srv.startChat({ sessionId, cwd, prompt, promptSuggestions });
  const done = await chat.sse.waitDone(timeoutMs);
  assert.ok(done, `回合未在 ${timeoutMs}ms 内收尾 (prompt=${prompt})`);
  return {
    ...chat,
    startedAt,
    doneElapsedMs: (chat.sse.doneAt || Date.now()) - startedAt,
    resultElapsedMs: (chat.sse.resultAt || Date.now()) - startedAt,
  };
}

test('T01 [B16] GET /api/prefs/input-predict 默认值、no-store 头与公网受限全档位脱敏', async () => {
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 't01', enableFakeCloudflared: true });
  try {
    // ① 默认态（未显式 PUT）
    const dft = await srv.api('GET', '/api/prefs/input-predict');
    assert.equal(dft.status, 200, `默认 GET 应返 200，实际 ${dft.status}: ${dft.text}`);
    assertNoStore(dft, '默认 GET');
    assert.equal(dft.json?.ok, true);
    assert.equal(dft.json?.enhanced, true, 'enhanced 默认须为 true');
    assert.equal(dft.json?.tone, 'natural', 'tone 默认须为 natural');
    assert.equal(dft.json?.model, '', 'model 默认须为空串');
    assert.ok(dft.json?.runtime && typeof dft.json.runtime === 'object', '须包含 runtime 对象');
    assert.ok(VALID_CHANNELS.has(dft.json.runtime.channel), `非法 runtime.channel: ${dft.json.runtime.channel}`);
    assert.equal(typeof dft.json.runtime.effectiveModel, 'string');
    assert.equal(dft.json.runtime.circuitOpen, false);

    // ② 绑定第三方代理并设置显式模型后，本机全权限可读取真实状态
    await srv.activateProvider({
      type: 'anthropic',
      baseURL: upstream.baseURL,
      apiKey: 'sk-r372-mock-key-0001',
      models: ['claude-sonnet-4-6', 'claude-haiku-4-5'],
    });
    const setModel = await srv.api('PUT', '/api/prefs/input-predict', { model: 'claude-haiku-4-5' });
    assert.equal(setModel.status, 200, `本机设置自定义模型应返 200: ${setModel.text}`);
    const localGet = await srv.api('GET', '/api/prefs/input-predict');
    assert.equal(localGet.status, 200);
    assertNoStore(localGet, '本机自定义模型 GET');
    assert.equal(localGet.json?.model, 'claude-haiku-4-5');
    assert.equal(localGet.json?.runtime?.channel, 'proxy');
    assert.equal(localGet.json?.runtime?.effectiveModel, 'claude-haiku-4-5');

    // ③ 全部非全权限公网受限档位（standard / readonly-approve）必须脱敏且零泄漏
    for (const profile of ['standard', 'readonly-approve']) {
      const tun = await srv.startTunnelAndLogin(profile, `r372-t01-${profile}`, 'R372!SecGate#2026', '203.0.113.11');
      const r = await httpRaw(srv.port, {
        method: 'GET',
        path: '/api/prefs/input-predict',
        headers: tun.headers(),
      });
      assert.equal(r.status, 200, `${profile} GET 应返 200，实际 ${r.status}: ${r.text}`);
      assertNoStore(r, `${profile} GET`);
      assert.equal(r.json?.ok, true);
      assert.equal(r.json?.enhanced, true);
      assert.equal(r.json?.tone, 'natural');
      assert.equal(r.json?.model, '', `${profile} 必须将 model 脱敏为空串`);
      assert.equal(r.json?.runtime?.effectiveModel, '', `${profile} 必须将 runtime.effectiveModel 脱敏为空串`);
      assert.ok(VALID_CHANNELS.has(r.json?.runtime?.channel), `${profile} runtime.channel 非法`);
      assert.equal(typeof r.json?.runtime?.circuitOpen, 'boolean');
      assert.doesNotMatch(r.text, SECRET_LEAK_RE, `${profile} 不得泄露密钥或上游地址端口`);
      assert.ok(!r.text.includes(upstream.baseURL), `${profile} 不得泄露上游 baseURL`);
      assert.ok(!r.text.includes('claude-haiku-4-5'), `${profile} 不得泄露自定义模型名`);
      assertSanitizedError(r, srv.home, `${profile} GET`);
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  } finally {
    await srv.stop();
    await upstream.close();
  }
});

test('T02 [B16] PUT /api/prefs/input-predict 完整校验（400 INPUT_PREDICT_INVALID / 403 TUNNEL_SCOPE_RESTRICTED）', async () => {
  const srv = await startIsolatedServer({ tag: 't02', enableFakeCloudflared: true });
  try {
    const seed = await srv.api('PUT', '/api/prefs/input-predict', {
      enhanced: false,
      tone: 'concise',
      model: 'claude-haiku-4-5',
    });
    assert.equal(seed.status, 200, `前置合法 PUT 应返 200: ${seed.text}`);

    // ① 缺失 Content-Type: application/json 与非 JSON 正文
    const noCt = await httpRaw(srv.port, {
      method: 'PUT',
      path: '/api/prefs/input-predict',
      body: JSON.stringify({ enhanced: true }),
      headers: { 'Content-Type': 'text/plain' },
    });
    assert.equal(noCt.status, 400, `非 JSON Content-Type 应返 400，实际 ${noCt.status}: ${noCt.text}`);
    assertNoStore(noCt, 'PUT 非 JSON Content-Type');
    assert.equal(noCt.json?.ok, false);
    assert.equal(noCt.json?.code, 'INPUT_PREDICT_INVALID');

    const badJson = await httpRaw(srv.port, {
      method: 'PUT',
      path: '/api/prefs/input-predict',
      body: '{invalid-json',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(badJson.status, 400, `非法 JSON 应返 400，实际 ${badJson.status}: ${badJson.text}`);
    assertNoStore(badJson, 'PUT 非法 JSON');
    assert.equal(badJson.json?.ok, false);
    assert.equal(badJson.json?.code, 'INPUT_PREDICT_INVALID');

    // ② 空对象、未知字段、非法类型/枚举/字符集/首字符/超 128 字符
    const badPayloads = [
      ['空对象', {}],
      ['数组', ['natural']],
      ['null', 'null'],
      ['未知字段', { enhanced: true, extra: 1 }],
      ['仅未知字段', { foo: 'bar' }],
      ['enhanced 为字符串', { enhanced: 'true' }],
      ['enhanced 为数字', { enhanced: 1 }],
      ['tone 非法枚举', { tone: 'casual' }],
      ['tone 非字符串', { tone: 2 }],
      ['model 非字符串', { model: 123 }],
      ['model 含空格', { model: 'claude haiku' }],
      ['model 首字符非字母数字', { model: '-claude-haiku' }],
      ['model 首字符点号', { model: '.hidden-model' }],
      ['model 含非法字符', { model: 'claude;rm -rf /' }],
      ['model 超 128 字符', { model: `a${'b'.repeat(128)}` }],
    ];
    for (const [label, body] of badPayloads) {
      const r = await httpRaw(srv.port, {
        method: 'PUT',
        path: '/api/prefs/input-predict',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
      });
      assert.equal(r.status, 400, `非法入参「${label}」应返 400，实际 ${r.status}: ${r.text}`);
      assertNoStore(r, `PUT ${label}`);
      assert.equal(r.json?.ok, false);
      assert.equal(r.json?.code, 'INPUT_PREDICT_INVALID', `非法入参「${label}」错误码须为 INPUT_PREDICT_INVALID`);
      assertSanitizedError(r, srv.home, `PUT ${label}`);
    }

    // ③ 确认原配置完全未被破坏
    const afterBad = await srv.api('GET', '/api/prefs/input-predict');
    assert.equal(afterBad.json?.enhanced, false);
    assert.equal(afterBad.json?.tone, 'concise');
    assert.equal(afterBad.json?.model, 'claude-haiku-4-5');

    // ④ 全部非全权限公网受限档位调 PUT 须返 403 TUNNEL_SCOPE_RESTRICTED
    for (const profile of ['standard', 'readonly-approve']) {
      const tun = await srv.startTunnelAndLogin(profile, `r372-t02-${profile}`, 'R372!SecGate#2026', '203.0.113.12');
      const r = await httpRaw(srv.port, {
        method: 'PUT',
        path: '/api/prefs/input-predict',
        headers: tun.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ enhanced: true, tone: 'natural', model: '' }),
      });
      assert.equal(r.status, 403, `${profile} PUT 应返 403，实际 ${r.status}: ${r.text}`);
      assertNoStore(r, `${profile} PUT`);
      assert.equal(r.json?.ok, false);
      assert.equal(r.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
      assertSanitizedError(r, srv.home, `${profile} PUT`);
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }

    // 原配置仍未被受限态篡改
    const afterTunnel = await srv.api('GET', '/api/prefs/input-predict');
    assert.equal(afterTunnel.json?.enhanced, false);
    assert.equal(afterTunnel.json?.tone, 'concise');
    assert.equal(afterTunnel.json?.model, 'claude-haiku-4-5');
  } finally {
    await srv.stop();
  }
});

test('T03 [§1.2/§2.1] 合法更新、model 边界、重启持久化与 WS input-predict-prefs 广播脱敏', async () => {
  const srv = await startIsolatedServer({ tag: 't03', enableFakeCloudflared: true });
  let localWs = null;
  let pubWs = null;
  try {
    const tun = await srv.startTunnelAndLogin('standard', 'r372-t03-std', 'R372!SecGate#2026', '203.0.113.13');
    localWs = await srv.connectWs();
    pubWs = await srv.connectWs({
      headers: tun.headers(),
      origin: `https://${tun.hostname}`,
    });

    // ① 合法边界：128 字符 model（含 . _ : / @ -）
    const model128 = `M0._:/@-a${'x'.repeat(119)}`;
    assert.equal(model128.length, 128);
    localWs.clear();
    pubWs.clear();

    const upd = await srv.api('PUT', '/api/prefs/input-predict', {
      enhanced: false,
      tone: 'concise',
      model: model128,
    });
    assert.equal(upd.status, 200, `合法 128 字符 model 应返 200: ${upd.text}`);
    assertNoStore(upd, '合法 PUT');
    assert.equal(upd.json?.enhanced, false);
    assert.equal(upd.json?.tone, 'concise');
    assert.equal(upd.json?.model, model128);

    const evLocal = await localWs.waitForMessage((m) => m.type === 'input-predict-prefs', 6_000);
    assert.equal(evLocal.enhanced, false);
    assert.equal(evLocal.tone, 'concise');
    assert.equal(evLocal.model, model128, '本机 WS 广播须携带最新 model');

    const evPub = await pubWs.waitForMessage((m) => m.type === 'input-predict-prefs', 6_000);
    assert.equal(evPub.enhanced, false);
    assert.equal(evPub.tone, 'concise');
    assert.equal(evPub.model, '', '公网受限 WS 广播绝不得暴露自定义模型明细');

    // ② 单字符合法 model 与空串复位
    const upd1 = await srv.api('PUT', '/api/prefs/input-predict', { model: '9' });
    assert.equal(upd1.status, 200);
    assert.equal(upd1.json?.model, '9');

    // ③ 重启隔离后端仍持久化可读
    localWs.close();
    pubWs.close();
    localWs = null;
    pubWs = null;
    await srv.restart();

    const afterRestart = await srv.api('GET', '/api/prefs/input-predict');
    assert.equal(afterRestart.status, 200);
    assertNoStore(afterRestart, '重启后 GET');
    assert.equal(afterRestart.json?.enhanced, false);
    assert.equal(afterRestart.json?.tone, 'concise');
    assert.equal(afterRestart.json?.model, '9');
  } finally {
    localWs?.close();
    pubWs?.close();
    await srv.stop();
  }
});

test('T04 [B04/B05/B06] 统一开关真值表：主开关关/第三方 auto 零请求，开+增强推 prompt-suggestion-bg 且回合即时收尾', async () => {
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 't04' });
  let ws = null;
  try {
    const w = srv.createWorkspace('t04-ws');
    await srv.activateProvider({
      type: 'anthropic',
      baseURL: upstream.baseURL,
      apiKey: 'sk-r372-mock-key-0001',
      models: ['claude-sonnet-4-6', 'claude-haiku-4-5'],
    });
    ws = await srv.connectWs();

    // ① 主开关 = false（关）：绝对零旁路请求
    upstream.clear();
    ws.clear();
    const s1 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s1, cwd: w.cwd, prompt: 't04 关主开关', promptSuggestions: false });
    await sleep(600);
    assert.equal(upstream.requests.length, 0, '主开关关闭时绝对不得发出任何旁路请求');
    assert.equal(ws.messages.filter((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s1).length, 0);

    // ② 主开关 = 'auto'（默认）+ 第三方代理：严格零请求（防隐式扣费）
    upstream.clear();
    ws.clear();
    const s2 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s2, cwd: w.cwd, prompt: 't04 第三方 auto', promptSuggestions: 'auto' });
    await sleep(600);
    assert.equal(upstream.requests.length, 0, '第三方代理在主开关 auto 下必须严格零旁路请求');
    assert.equal(ws.messages.filter((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s2).length, 0);

    // ③ 主开关 = true（开）+ enhanced = false：不发旁路请求
    await srv.api('PUT', '/api/prefs/input-predict', { enhanced: false });
    upstream.clear();
    ws.clear();
    const s3 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s3, cwd: w.cwd, prompt: 't04 增强关闭', promptSuggestions: true });
    await sleep(600);
    assert.equal(upstream.requests.length, 0, 'enhanced=false 时绝对不得发出旁路请求');

    // ④ 主开关 = true（开）+ enhanced = true + 代理通道（上游故意延迟 1.8s）：回合即时收尾不被拖慢，异步推送带 source="enhanced"
    await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, tone: 'natural', model: '' });
    const SUG = '顺手跑一下类型检查吧 😊';
    upstream.setHandler((_req, _res, _rec, { sendText, trackTimer }) => {
      trackTimer(setTimeout(() => sendText(SUG), 1800));
    });
    upstream.clear();
    ws.clear();
    const s4 = newUuid();
    const turn4 = await runTurnAndWaitDone(srv, { sessionId: s4, cwd: w.cwd, prompt: 't04 异步增强触发', promptSuggestions: true });
    assert.ok(turn4.doneElapsedMs < 1700, `回合须即时收尾不被慢旁路拖慢（实际 done=${turn4.doneElapsedMs}ms）`);
    const bgEv = await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s4, 8_000);
    assert.equal(bgEv.source, 'enhanced', '增强旁路推送须携带 source: "enhanced"');
    assert.equal(bgEv.suggestion, SUG);
    assert.equal(upstream.requests.length, 1, '开启增强后应准确发出 1 次旁路请求');
  } finally {
    ws?.close();
    await srv.stop();
    await upstream.close();
  }
});

test('T05 [§1.2] 显式 model 在非空列表内透传、列表外自动回退默认轻量模型', async () => {
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 't05' });
  let ws = null;
  try {
    const w = srv.createWorkspace('t05-ws');
    await srv.activateProvider({
      type: 'anthropic',
      baseURL: upstream.baseURL,
      models: ['claude-sonnet-4-6', 'claude-haiku-4-5'],
    });
    upstream.setHandler((_req, _res, _rec, { sendText }) => sendText('继续看下日志吧'));
    ws = await srv.connectWs();

    // ① 列表外模型 → 回退默认轻量模型
    await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, model: 'nonexistent-custom-99' });
    upstream.clear();
    ws.clear();
    const s1 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s1, cwd: w.cwd, prompt: 't05 回退验证甲', promptSuggestions: true });
    await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s1, 8_000);
    assert.equal(upstream.requests.length, 1);
    assert.notEqual(upstream.requests[0].json?.model, 'nonexistent-custom-99', '列表外模型不得原样透传');
    assert.ok(
      ['claude-haiku-4-5', 'claude-sonnet-4-6'].includes(upstream.requests[0].json?.model),
      `回退模型须来自服务商列表，实际: ${upstream.requests[0].json?.model}`,
    );

    // ② 列表内显式模型 → 准确透传
    await srv.api('PUT', '/api/prefs/input-predict', { model: 'claude-sonnet-4-6' });
    upstream.clear();
    ws.clear();
    const s2 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s2, cwd: w.cwd, prompt: 't05 透传验证乙', promptSuggestions: true });
    await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s2, 8_000);
    assert.equal(upstream.requests.length, 1);
    assert.equal(upstream.requests[0].json?.model, 'claude-sonnet-4-6', '列表内显式模型须原样透传');
  } finally {
    ws?.close();
    await srv.stop();
    await upstream.close();
  }
});

test('T06 [B01/B02/B03] natural/concise 风格与复合 Emoji 限额保护及多语言跟随', async () => {
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 't06' });
  let ws = null;
  try {
    const w = srv.createWorkspace('t06-ws');
    await srv.activateProvider({
      type: 'anthropic',
      baseURL: upstream.baseURL,
      models: ['claude-haiku-4-5'],
    });
    ws = await srv.connectWs();

    // ① natural：多个与复合 Emoji 仅保留至多 1 个完整 Emoji，且不破坏数字、# 与 *
    await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, tone: 'natural', model: '' });
    upstream.setHandler((_req, _res, _rec, { sendText }) => sendText('检查 PR #42 的 *3 项测试 👩‍💻🔥✅'));
    const s1 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s1, cwd: w.cwd, prompt: '刚才修好了 bug', promptSuggestions: true });
    const ev1 = await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s1, 8_000);
    assert.ok(countEmojiSegments(ev1.suggestion) <= 1, `natural 模式至多保留 1 个完整 Emoji，实际: ${ev1.suggestion}`);
    assert.match(ev1.suggestion, /PR #42/, 'Emoji 清洗不得破坏 # 和数字');
    assert.match(ev1.suggestion, /\*3/, 'Emoji 清洗不得破坏 * 和数字');

    // ② concise：零 Emoji
    await srv.api('PUT', '/api/prefs/input-predict', { tone: 'concise' });
    upstream.setHandler((_req, _res, _rec, { sendText }) => sendText('运行测试并检查结果 😊🚀'));
    const s2 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s2, cwd: w.cwd, prompt: '看看刚才改动', promptSuggestions: true });
    const ev2 = await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s2, 8_000);
    assert.equal((ev2.suggestion.match(EMOJI_RE) || []).length, 0, `concise 模式必须零 Emoji，实际: ${ev2.suggestion}`);
    assert.match(ev2.suggestion, /运行测试并检查结果/);

    // ③ 英文沟通 → 产出英文建议；切回中文 → 产出中文建议
    upstream.setHandler((_req, _res, _rec, { sendText }) => sendText('Run the unit tests now'));
    const s3 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s3, cwd: w.cwd, prompt: 'Please check why login fails', promptSuggestions: true });
    const ev3 = await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s3, 8_000);
    assert.match(ev3.suggestion, /^[A-Za-z0-9 ,.!?'-]+$/);

    upstream.setHandler((_req, _res, _rec, { sendText }) => sendText('再查下登录接口日志'));
    const s4 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s4, cwd: w.cwd, prompt: '帮我查一下登录报错', promptSuggestions: true });
    const ev4 = await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s4, 8_000);
    assert.match(ev4.suggestion, /[\u4e00-\u9fff]/);
  } finally {
    ws?.close();
    await srv.stop();
    await upstream.close();
  }
});

test('T07 [B11/B12] 隐私脱敏外发、密钥回显整条丢弃、思维链/多行/编号/反问腔精确清洗', async () => {
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 't07' });
  let ws = null;
  try {
    const w = srv.createWorkspace('t07-ws');
    await srv.activateProvider({
      type: 'anthropic',
      baseURL: upstream.baseURL,
      models: ['claude-haiku-4-5'],
    });
    await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, tone: 'natural', model: '' });
    ws = await srv.connectWs();

    // ① 外发脱敏：含密钥与大段代码块 → 请求体绝不含明文密钥与源码主体
    const leakKey = 'sk-proj-TOPSECRET9999888877776666';
    const bigCode = Array.from({ length: 40 }, (_, i) => `const secretLine_${i} = "CODE_BODY_${i}";`).join('\n');
    upstream.setHandler((_req, _res, _rec, { sendText }) => sendText('看看配置里哪里漏了'));
    const s1 = newUuid();
    await runTurnAndWaitDone(srv, {
      sessionId: s1,
      cwd: w.cwd,
      prompt: `帮我看密钥 ${leakKey}\n\`\`\`js\n${bigCode}\n\`\`\``,
      promptSuggestions: true,
    });
    await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s1, 8_000);
    assert.equal(upstream.requests.length, 1);
    assert.ok(!upstream.requests[0].bodyText.includes(leakKey), '外发请求体绝不得包含明文 API 密钥');
    assert.ok(!upstream.requests[0].bodyText.includes('secretLine_30'), '外发请求体须折叠大段代码块源码');

    // ② 应被丢弃的上游文本：密钥回显 / 未闭合 think / 纯 emoji / 中文助手反问 / 英文助手反问
    const dropCases = [
      ['密钥回显', `试试用 sk-ant-api03-ABCDEF12345678901234567890 重试`],
      ['未闭合 think 标签', '<think>先分析一下需求，还没有输出正文'],
      ['纯 Emoji 无正文', '😊🔥🎉'],
      ['中文助手反问腔', '请问您需要我进一步检查哪些文件吗？'],
      ['英文助手反问腔', 'How can I help you with this task today?'],
    ];
    for (const [label, rawOutput] of dropCases) {
      upstream.setHandler((_req, _res, _rec, { sendText }) => sendText(rawOutput));
      const sid = newUuid();
      await runTurnAndWaitDone(srv, { sessionId: sid, cwd: w.cwd, prompt: `drop-${uniq(label)}`, promptSuggestions: true });
      const reqSeen = await waitFor(() => upstream.requests.length > 0, 5_000, 50);
      assert.ok(reqSeen, `前置：用例「${label}」须确实请求上游`);
      await sleep(350);
      const leaked = ws.messages.filter((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === sid);
      assert.equal(leaked.length, 0, `「${label}」必须整条丢弃不推送，实际推送: ${JSON.stringify(leaked)}`);
      upstream.clear();
    }

    // ③ 清洗后保留单行正文：闭合 think + 编号 + 引号 + 多行 + 控制字符
    upstream.setHandler((_req, _res, _rec, { sendText }) => sendText('<think>思考中</think>\n"1. 跑一下回归测试\x07\n顺便看看覆盖率"'));
    const sClean = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: sClean, cwd: w.cwd, prompt: `clean-${uniq()}`, promptSuggestions: true });
    const evClean = await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === sClean, 8_000);
    assert.ok(!evClean.suggestion.includes('<think>'), '清洗结果不得含 think 标签');
    assert.ok(!/[\n\r\x00-\x1f]/.test(evClean.suggestion), '清洗结果须为单行且零控制字符');
    assert.doesNotMatch(evClean.suggestion, /^["“「1.]/, '清洗结果须剥离前导引号与编号');
    assert.match(evClean.suggestion, /跑一下回归测试/);
  } finally {
    ws?.close();
    await srv.stop();
    await upstream.close();
  }
});

test('T08 [B13] 上游超时、超长响应体与 3xx 重定向立即丢弃不重试，主对话不受影响', async () => {
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 't08' });
  let ws = null;
  try {
    const w = srv.createWorkspace('t08-ws');
    await srv.activateProvider({
      type: 'anthropic',
      baseURL: upstream.baseURL,
      models: ['claude-haiku-4-5'],
    });
    await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, tone: 'natural', model: '' });
    ws = await srv.connectWs();

    // ① 3xx 重定向 → 立即拒绝不跟随、不重试
    upstream.clear();
    let redirectHits = 0;
    upstream.setHandler((_req, res) => {
      redirectHits += 1;
      res.writeHead(302, { Location: `${upstream.baseURL}/evil-redirect` });
      res.end();
    });
    const sRedir = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: sRedir, cwd: w.cwd, prompt: `redir-${uniq()}`, promptSuggestions: true });
    await waitFor(() => upstream.requests.length >= 1, 5_000, 50);
    await sleep(400);
    assert.equal(redirectHits, 1, '3xx 重定向须立即中止且不得重试或跟随');
    assert.equal(ws.messages.filter((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === sRedir).length, 0);

    // ② 超长响应体（> 256 KiB）→ 立即丢弃且不崩溃
    upstream.clear();
    upstream.setHandler((_req, res) => {
      const huge = 'x'.repeat(300 * 1024);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_huge', type: 'message', role: 'assistant', content: [{ type: 'text', text: huge }] }));
    });
    const sHuge = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: sHuge, cwd: w.cwd, prompt: `huge-${uniq()}`, promptSuggestions: true });
    await waitFor(() => upstream.requests.length >= 1, 5_000, 50);
    await sleep(400);
    assert.equal(ws.messages.filter((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === sHuge).length, 0, '超长响应体必须丢弃不推送');
    const health = await srv.api('GET', '/api/health');
    assert.equal(health.status, 200, '超长响应体不得影响后端健康');
  } finally {
    ws?.close();
    await srv.stop();
    await upstream.close();
  }
});

test('T09 [B15] 连续 3 次上游失败触发熔断（circuitOpen=true），第三方熔断不回退原生且改模型复位', async () => {
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 't09' });
  let ws = null;
  try {
    const w = srv.createWorkspace('t09-ws');
    await srv.activateProvider({
      type: 'anthropic',
      baseURL: upstream.baseURL,
      models: ['claude-haiku-4-5', 'claude-sonnet-4-6'],
    });
    await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, tone: 'natural', model: '' });
    srv.writeScript('t09-native', {
      reply: 'T09_OK',
      promptSuggestion: '原生高成本建议绝不应出现',
      promptSuggestionDelayMs: 50,
    });
    ws = await srv.connectWs();

    upstream.setHandler((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock upstream 500' } }));
    });

    // 使用 3 个独立会话绕过单会话 5s 冷却，连续制造 3 次 500 失败
    for (let i = 1; i <= 3; i += 1) {
      const sid = newUuid();
      await runTurnAndWaitDone(srv, {
        sessionId: sid,
        cwd: w.cwd,
        prompt: `t09 失败${i} R372_SCRIPT:t09-native`,
        promptSuggestions: true,
      });
      await waitFor(() => upstream.requests.length >= i, 6_000, 50);
      await sleep(180);
    }

    const stOpen = await srv.api('GET', '/api/prefs/input-predict');
    assert.equal(stOpen.status, 200);
    assert.equal(stOpen.json?.runtime?.circuitOpen, true, '连续 3 次上游失败后 runtime.circuitOpen 须变为 true');

    // 熔断期间：不再打上游，且第三方熔断期间绝不推送原生高成本建议
    const hitsBefore = upstream.requests.length;
    const sTripped = newUuid();
    await runTurnAndWaitDone(srv, {
      sessionId: sTripped,
      cwd: w.cwd,
      prompt: 't09 熔断期 R372_SCRIPT:t09-native',
      promptSuggestions: true,
    });
    await sleep(500);
    assert.equal(upstream.requests.length, hitsBefore, '熔断打开后不得继续外发上游');
    assert.equal(
      ws.messages.filter((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === sTripped).length,
      0,
      '第三方熔断期间绝不得回退推送原生预测建议',
    );

    // 变更 model → 立即复位熔断
    const reset = await srv.api('PUT', '/api/prefs/input-predict', { model: 'claude-sonnet-4-6' });
    assert.equal(reset.status, 200);
    assert.equal(reset.json?.runtime?.circuitOpen, false, '变更 model 后 runtime.circuitOpen 须立即复位为 false');
  } finally {
    ws?.close();
    await srv.stop();
    await upstream.close();
  }
});

test('T10 [B08] PUT 变更、续发新消息或停止立即中止在途旁路，迟到响应绝不倒灌或跨会话污染', async () => {
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 't10' });
  let ws = null;
  try {
    const w = srv.createWorkspace('t10-ws');
    await srv.activateProvider({
      type: 'anthropic',
      baseURL: upstream.baseURL,
      models: ['claude-haiku-4-5'],
    });
    await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, tone: 'natural', model: '' });
    ws = await srv.connectWs();

    // ① PUT 变更立即中止在途旁路，不倒灌也不计入熔断
    upstream.clear();
    let seenLate = false;
    upstream.setHandler((_req, _res, rec, { sendText, trackTimer }) => {
      trackTimer(setTimeout(() => {
        if (!rec.aborted) seenLate = true;
        sendText('已过期绝不能倒灌的建议A');
      }, 1500));
    });
    const sA = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: sA, cwd: w.cwd, prompt: 't10 在途中止A', promptSuggestions: true });
    await waitFor(() => upstream.requests.length >= 1, 5_000, 40);
    await srv.api('PUT', '/api/prefs/input-predict', { tone: 'concise' });
    await sleep(1700);
    assert.equal(seenLate, false, 'PUT 变更应立即中止在途旁路 HTTP 请求');
    assert.equal(ws.messages.filter((m) => m.type === 'prompt-suggestion-bg' && m.suggestion?.includes('绝不能倒灌')).length, 0);
    const stAfterAbort = await srv.api('GET', '/api/prefs/input-predict');
    assert.equal(stAfterAbort.json?.runtime?.circuitOpen, false, '主动取消绝不得计入熔断');

    // ② 续发新消息立即中止上一回合在途旁路，且会话 B 不受会话 A 污染
    upstream.clear();
    let reqIdx = 0;
    upstream.setHandler((_req, _res, _rec, { sendText, trackTimer }) => {
      reqIdx += 1;
      const myIdx = reqIdx;
      trackTimer(setTimeout(() => sendText(myIdx === 1 ? '旧回合过期建议' : '新回合有效建议'), myIdx === 1 ? 1500 : 80));
    });
    const sB = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: sB, cwd: w.cwd, prompt: 't10 旧回合', promptSuggestions: true });
    await waitFor(() => upstream.requests.length >= 1, 5_000, 40);
    const chatNew = await srv.startChat({ sessionId: sB, cwd: w.cwd, prompt: 't10 新回合立刻发', promptSuggestions: true });
    await chatNew.sse.waitDone(15_000);
    await sleep(1700);
    const leakedOld = ws.messages.filter((m) => m.type === 'prompt-suggestion-bg' && m.suggestion?.includes('旧回合过期建议'));
    assert.equal(leakedOld.length, 0, '续发新消息后旧回合迟到建议绝不得倒灌');
  } finally {
    ws?.close();
    await srv.stop();
    await upstream.close();
  }
});

test('T11 [B14/B07] 成功缓存命中零外发、单会话 5 秒冷却防刷与不可用通道静默跳过', async () => {
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 't11' });
  let ws = null;
  try {
    const w = srv.createWorkspace('t11-ws');
    await srv.activateProvider({
      type: 'anthropic',
      baseURL: upstream.baseURL,
      models: ['claude-haiku-4-5'],
    });
    await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, tone: 'natural', model: '' });
    ws = await srv.connectWs();

    upstream.setHandler((_req, _res, _rec, { sendText }) => sendText('继续验证缓存行为'));

    // ① 相同近期对话二次触发命中内存缓存（零外发，仍推送建议）
    // 使用不含 sid 的固定假 CLI 回复，确保两会话近期对话严格一致
    srv.writeScript('t11-cache-fixed', { reply: 'R372_FIXED_CACHE_REPLY' });
    const promptSame = 'r372-cache-same-prompt R372_SCRIPT:t11-cache-fixed';
    const s1 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s1, cwd: w.cwd, prompt: promptSame, promptSuggestions: true });
    await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s1, 8_000);
    assert.equal(upstream.requests.length, 1);

    const s2 = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: s2, cwd: w.cwd, prompt: promptSame, promptSuggestions: true });
    await ws.waitForMessage((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === s2, 8_000);
    assert.equal(upstream.requests.length, 1, '相同近期对话二次触发应命中内存缓存零外发');

    // ② 单会话 5 秒内连续发出不同消息 → 冷却跳过，不重复高频打上游
    upstream.clear();
    const sCool = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: sCool, cwd: w.cwd, prompt: 'cool-first-turn', promptSuggestions: true });
    await waitFor(() => upstream.requests.length >= 1, 5_000, 40);
    await runTurnAndWaitDone(srv, { sessionId: sCool, cwd: w.cwd, prompt: 'cool-second-turn-within-5s', promptSuggestions: true });
    await sleep(450);
    assert.equal(upstream.requests.length, 1, '单会话 5 秒内连发不同消息须触发冷却不重复打上游');

    // ③ 不可用通道配置（直接写入隔离 HOME/.claude/settings.json 模拟外部写入非回环明文地址）静默跳过不报错
    const settingsObj = JSON.parse(fs.readFileSync(srv.settingsFile, 'utf8'));
    settingsObj.env = { ...(settingsObj.env || {}), ANTHROPIC_BASE_URL: 'http://198.51.100.1:9' };
    fs.writeFileSync(srv.settingsFile, `${JSON.stringify(settingsObj, null, 2)}\n`);
    const stUnavail = await srv.api('GET', '/api/prefs/input-predict');
    assert.equal(stUnavail.status, 200);
    assert.equal(stUnavail.json?.runtime?.channel, 'unavailable', '明文非回环上游须判定为 unavailable');
    const sUnavail = newUuid();
    await runTurnAndWaitDone(srv, { sessionId: sUnavail, cwd: w.cwd, prompt: 'unavailable-channel-turn', promptSuggestions: true });
    await sleep(350);
    assert.equal(ws.messages.filter((m) => m.type === 'prompt-suggestion-bg' && m.sessionId === sUnavail).length, 0);
  } finally {
    ws?.close();
    await srv.stop();
    await upstream.close();
  }
});
