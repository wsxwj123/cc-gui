#!/usr/bin/env node
// r353 W2 白盒单测：
// 1) PROVIDER_QUOTA_META 与 BUILTIN_PROVIDERS 70 条 1:1 映射（32 live / 2 local / 36 console-only）
// 2) classifyProviderQuota 5 步纯判定（custom/local/live/console-only/relay、非默认端口、明文 http、userinfo、自定义 ID 跳 Codex）
// 3) 5 家新探针（StepFun / Poe / Hyperbolic / AiHubMix / Yunwu）+ MiniMax used_percent + 302.AI 与 8 海外站零探测 + 低额度告警跳过规则
// 4) /api/provider-quota 路由：双代际防 ABA、2s 仅成功防抖（失败清防抖且不续期旧缓存 TTL）、并发 ?force=1 合并、冷读复用 forceInflight、
//    5 张槽位 Map maxEntries=128 淘汰上限、?providerId= 404/400、invalidateProviderQuotaForId 即时失效、SSRF blocked 零请求、
//    受限态无参 local-only 零外联与 UsagePanel.jsx 静态锚点。
// Run: node tests/unit/check-r353-provider-quota.mjs

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempHome = await mkdtemp(join(tmpdir(), 'cgui-r353-w2-'));
process.env.HOME = tempHome;
process.env.USERPROFILE = tempHome;

let passed = 0;
async function runTest(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

const { BUILTIN_PROVIDERS } = await import('../../server/utils/builtin-providers.js');
const {
  PROVIDER_QUOTA_META,
  classifyProviderQuota,
  pickCandidates,
  parseQuota,
  probeQuota,
  computeLow,
  computeAlert,
  DEFAULT_THRESHOLDS,
} = await import('../../server/services/provider-quota.js');

const {
  default: providerQuotaRouter,
  MAX_SLOT_ENTRIES,
  invalidateProviderQuotaForId,
  clearAllProviderQuotaState,
  _inspectQuotaMaps,
} = await import('../../server/routes/provider-quota.js');
const express = (await import('express')).default;

// ── 1. 70 家 1:1 映射与分类计数 ──────────────────────────────────────────────
await runTest('70 家 BUILTIN_PROVIDERS 与 PROVIDER_QUOTA_META 1:1 精确覆盖 (32/2/36)', async () => {
  assert.equal(BUILTIN_PROVIDERS.length, 70, '内置 Provider 应为 70 家');
  const builtinIds = new Set(BUILTIN_PROVIDERS.map((p) => p.id));
  const metaIds = new Set(Object.keys(PROVIDER_QUOTA_META));
  assert.equal(metaIds.size, 70, 'PROVIDER_QUOTA_META 键数应为 70');
  for (const id of builtinIds) {
    assert.ok(metaIds.has(id), `缺少元数据: ${id}`);
  }
  for (const id of metaIds) {
    assert.ok(builtinIds.has(id), `多余元数据: ${id}`);
  }

  let live = 0;
  let local = 0;
  let consoleOnly = 0;
  for (const bp of BUILTIN_PROVIDERS) {
    const meta = PROVIDER_QUOTA_META[bp.id];
    const cls = classifyProviderQuota(bp);
    assert.equal(cls.category, meta.category, `${bp.id} 默认配置分类须与元数据一致`);
    if (meta.category === 'live') live += 1;
    else if (meta.category === 'local') local += 1;
    else if (meta.category === 'console-only') consoleOnly += 1;
    else assert.fail(`未知元数据类别: ${bp.id} -> ${meta.category}`);

    if (meta.consoleUrl != null) {
      assert.match(meta.consoleUrl, /^https:\/\//, `${bp.id} consoleUrl 必须为 https`);
    }
    if (meta.category === 'console-only') {
      assert.ok(meta.consoleUrl, `${bp.id} console-only 必须含 consoleUrl`);
      assert.deepEqual(pickCandidates(bp), [], `${bp.id} console-only 必须零候选探针`);
    }
    if (meta.category === 'local') {
      assert.deepEqual(pickCandidates(bp), [], `${bp.id} local 必须零候选探针`);
    }
  }
  assert.equal(live, 32, 'live 数量应为 32');
  assert.equal(local, 2, 'local 数量应为 2');
  assert.equal(consoleOnly, 36, 'console-only 数量应为 36');
  assert.equal(PROVIDER_QUOTA_META['302ai'].consoleUrl, 'https://302.ai/');
  assert.equal(PROVIDER_QUOTA_META['302ai-anthropic'].consoleUrl, 'https://302.ai/');
});

// ── 2. classifyProviderQuota 5 步纯判定 ─────────────────────────────────────
await runTest('classifyProviderQuota 严格 5 步分类、主机/端口/协议/userinfo 与自定义 ID 跳 Codex', async () => {
  // ① 自定义 quotaURL 独占归 custom；仅填 quotaKey 无 quotaURL 保持内置分类
  assert.equal(
    classifyProviderQuota({ id: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', quotaURL: 'https://example.com/q' }).category,
    'custom',
  );
  assert.equal(
    classifyProviderQuota({ id: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', quotaKey: 'sk-or-mgmt' }).category,
    'live',
  );

  // ② 本地模型：回环归 local，改远程/带 userinfo 归 relay
  assert.equal(classifyProviderQuota({ id: 'ollama-local', baseURL: 'http://127.0.0.1:11434/v1' }).category, 'local');
  assert.equal(classifyProviderQuota({ id: 'ollama-local', baseURL: 'http://localhost:11434/v1' }).category, 'local');
  assert.equal(classifyProviderQuota({ id: 'lmstudio-local', baseURL: 'http://[::1]:1234/v1' }).category, 'local');
  assert.equal(classifyProviderQuota({ id: 'ollama-local', baseURL: 'https://ollama.example.com/v1' }).category, 'relay');
  assert.equal(classifyProviderQuota({ id: 'ollama-local', baseURL: 'http://user:pass@127.0.0.1:11434/v1' }).category, 'relay');

  // ③ 非默认端口、明文 http、userinfo、改反代均归 relay（绝不命中官方探针）
  for (const badBase of [
    'http://api.stepfun.com/v1',
    'https://api.stepfun.com:8443/v1',
    'https://u:p@api.stepfun.com/v1',
    'https://proxy.example.com/v1',
  ]) {
    const cls = classifyProviderQuota({ id: 'stepfun', baseURL: badBase });
    assert.equal(cls.category, 'relay', `stepfun 异常地址 ${badBase} 须归 relay`);
    const cands = pickCandidates({ id: 'stepfun', baseURL: badBase, type: 'openai' });
    assert.ok(!cands.some((c) => c.vendor === 'stepfun'), `异常地址 ${badBase} 不得触发 stepfun 官方探针`);
  }

  // ④ 自定义 ID 填 https://api.openai.com/v1 归 console-only 且跳过本机 Codex
  const customOpenAI = { id: 'my-custom-openai', baseURL: 'https://api.openai.com/v1', type: 'openai' };
  assert.equal(classifyProviderQuota(customOpenAI).category, 'console-only');
  assert.deepEqual(pickCandidates(customOpenAI), []);

  // 内置 openai 改反代归 relay 且跳过本机 Codex
  const relayOpenAI = { id: 'openai', baseURL: 'https://my-relay.example.com/v1', type: 'openai' };
  assert.equal(classifyProviderQuota(relayOpenAI).category, 'relay');
  assert.ok(!pickCandidates(relayOpenAI).some((c) => c.vendor === 'codex'));

  // ⑤ 302.AI 与 8 海外站均归 console-only 且零探测
  for (const id of ['302ai', '302ai-anthropic', 'xai-grok', 'groq', 'mistral', 'perplexity', 'together', 'fireworks', 'fireworks-anthropic', 'cerebras']) {
    const bp = BUILTIN_PROVIDERS.find((x) => x.id === id);
    assert.equal(classifyProviderQuota(bp).category, 'console-only', `${id} 须归 console-only`);
    assert.deepEqual(pickCandidates(bp), [], `${id} 不得产出探测候选`);
  }
});

// ── 3. 5 家新探针解析器、MiniMax 兼容与告警边界 ──────────────────────────────
await runTest('StepFun / Poe / Hyperbolic / AiHubMix / Yunwu / MiniMax 解析与低额度告警跳过规则', async () => {
  // StepFun: prepaid 正余额 & postpaid 0/负余额（跳过低额度告警）
  const sfCands = pickCandidates({ id: 'stepfun', baseURL: 'https://api.stepfun.com/v1', type: 'openai' });
  assert.equal(sfCands.length, 1);
  assert.equal(sfCands[0].vendor, 'stepfun');
  assert.equal(sfCands[0].urls[0], 'https://api.stepfun.com/v1/accounts');
  const sfPre = parseQuota(sfCands[0], [{ object: 'account', type: 'prepaid', balance: 42.5 }]);
  assert.equal(sfPre.currency, 'CNY');
  assert.equal(sfPre.items[0].value, 42.5);
  assert.equal(sfPre.items[0].skipLowAlert, undefined);
  const sfPost = parseQuota(sfCands[0], [{ object: 'account', type: 'postpaid', balance: -12.34 }]);
  assert.equal(sfPost.currency, 'CNY');
  assert.equal(sfPost.items[0].value, -12.34);
  assert.equal(sfPost.items[0].skipLowAlert, true);
  assert.equal(computeLow({ ok: true, ...sfPost }, DEFAULT_THRESHOLDS), false, 'StepFun postpaid 负余额不得触发低额度红点');

  // Poe: 积分无币种 + 跳过金额低额度告警
  const poeCands = pickCandidates({ id: 'poe', baseURL: 'https://api.poe.com/v1', type: 'openai' });
  assert.equal(poeCands[0].vendor, 'poe');
  assert.equal(poeCands[0].urls[0], 'https://api.poe.com/usage/current_balance');
  const poeRes = parseQuota(poeCands[0], [{ current_point_balance: 5 }]);
  assert.equal(poeRes.currency, null);
  assert.equal(poeRes.items[0].value, 5);
  assert.equal(poeRes.items[0].label, '积分');
  assert.equal(poeRes.items[0].skipLowAlert, true);
  assert.equal(computeLow({ ok: true, ...poeRes }, DEFAULT_THRESHOLDS), false, 'Poe 积分不得触发金额低额度告警');

  // Hyperbolic: balanceCents / 100
  const hypCands = pickCandidates({ id: 'hyperbolic', baseURL: 'https://api.hyperbolic.xyz/v1', type: 'openai' });
  assert.equal(hypCands[0].vendor, 'hyperbolic');
  assert.equal(hypCands[0].urls[0], 'https://api.hyperbolic.xyz/v2/customer/balance');
  const hypRes = parseQuota(hypCands[0], [{ balanceCents: 1234 }]);
  assert.equal(hypRes.currency, 'USD');
  assert.equal(hypRes.items[0].value, 12.34);

  // AiHubMix: 配 quotaKey 走裸头 /api/user/self 且遇 401/403 直报 auth 绝不回退 apiKey
  const ahmWithKey = pickCandidates({ id: 'aihubmix-anthropic', baseURL: 'https://aihubmix.com', type: 'anthropic', quotaKey: 'ahm-qk' });
  assert.equal(ahmWithKey[0].vendor, 'aihubmix-self');
  assert.equal(ahmWithKey[0].auth, 'raw');
  assert.equal(ahmWithKey[0].stopOnAuthError, true);
  assert.equal(ahmWithKey[0].urls[0], 'https://aihubmix.com/api/user/self');
  const ahmParsed = parseQuota(ahmWithKey[0], [{ success: true, data: { quota: 5_000_000 } }]);
  assert.equal(ahmParsed.currency, 'USD');
  assert.equal(ahmParsed.items[0].value, 10);

  let ahmCalls = 0;
  const ahm403 = await probeQuota(ahmWithKey, async () => {
    ahmCalls += 1;
    return { status: 403, body: { error: 'forbidden' } };
  });
  assert.equal(ahm403.ok, false);
  assert.equal(ahm403.reason, 'auth');
  assert.equal(ahmCalls, 1, 'aihubmix-self 遇 403 须立即止步，不得回退 One-API');

  const ahmNoKey = pickCandidates({ id: 'aihubmix', baseURL: 'https://aihubmix.com/v1', type: 'openai' });
  assert.equal(ahmNoKey[0].vendor, 'oneapi');

  // Yunwu: 严格带尾斜杠 + unlimited_quota 跳过红点 + 失败回退 One-API
  const ywCands = pickCandidates({ id: 'yunwu', baseURL: 'https://yunwu.ai/v1', type: 'openai' });
  assert.equal(ywCands[0].vendor, 'yunwu');
  assert.equal(ywCands[0].urls[0], 'https://yunwu.ai/api/usage/token/');
  assert.equal(ywCands[1].vendor, 'oneapi');
  const ywUnlim = parseQuota(ywCands[0], [{ code: true, data: { unlimited_quota: true, total_used: 1_500_000 } }]);
  assert.equal(ywUnlim.items[0].skipLowAlert, true);
  assert.equal(ywUnlim.items[0].unlimited, true);
  assert.equal(computeAlert({ ok: true, ...ywUnlim }, DEFAULT_THRESHOLDS, false), false, 'Yunwu 无限额不触发红点');
  const ywLim = parseQuota(ywCands[0], [{ code: true, data: { unlimited_quota: false, total_available: 2_500_000, total_granted: 5_000_000 } }]);
  assert.equal(ywLim.items[0].value, 5);
  assert.equal(ywLim.items[0].max, 10);

  // MiniMax 兼容 current_interval_used_percent / current_weekly_used_percent
  const mmCands = pickCandidates({ id: 'minimax', baseURL: 'https://api.minimaxi.com/v1', type: 'openai' });
  const mmRes = parseQuota(mmCands[0], [{ model_remains: [{ current_interval_used_percent: 37.5, current_weekly_used_percent: 12.5 }] }]);
  assert.equal(mmRes.items[0].direction, 'used');
  assert.equal(mmRes.items[0].percent, 37.5);
  assert.equal(mmRes.items[1].direction, 'used');
  assert.equal(mmRes.items[1].percent, 12.5);
});

// ── 4. /api/provider-quota 路由：防 ABA / 2s 仅成功防抖 / 并发合并 / 128 槽淘汰 / 受限态 ──
const guiDir = join(tempHome, '.claude-gui');
const claudeDir = join(tempHome, '.claude');
await mkdir(guiDir, { recursive: true });
await mkdir(claudeDir, { recursive: true });

const customProvidersPath = join(guiDir, 'custom-providers.json');
const activeProviderPath = join(guiDir, 'active-provider.json');
const settingsPath = join(claudeDir, 'settings.json');

const app = express();
app.use(express.json());
// 允许单测用请求头模拟公网受限态（与 local-only-gate 仅在测试专用隔离 express 实例里测试路由自身兜底，不修改源码）
app.use('/api', providerQuotaRouter);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;
const origFetch = globalThis.fetch;

async function writeProvidersAndActivate(providers, activeId) {
  await writeFile(customProvidersPath, JSON.stringify(providers, null, 2));
  await writeFile(activeProviderPath, JSON.stringify({ id: activeId || null }));
  const active = providers.find((p) => p.id === activeId);
  if (active) {
    await writeFile(settingsPath, JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: active.baseURL,
        ANTHROPIC_AUTH_TOKEN: active.apiKey || 'sk-test-token',
      },
    }, null, 2));
  } else {
    await writeFile(settingsPath, JSON.stringify({ env: {} }, null, 2));
  }
}

try {
  // 4.1 双代际防 ABA：慢普通请求 P1 滞后于强刷 P2 完成，绝不覆盖 P2 缓存也不误写冷却
  await runTest('双代际防 ABA：慢普通请求滞后于 ?force=1 强刷完成时不覆盖缓存与冷却', async () => {
    clearAllProviderQuotaState();
    const p = {
      id: 'aba-relay',
      name: 'ABA Relay',
      type: 'openai',
      baseURL: 'https://1.1.1.1/v1',
      apiKey: 'sk-aba-secret-1234',
      models: ['m1'],
    };
    await writeProvidersAndActivate([p], p.id);

    let callSeq = 0;
    let releaseP1;
    const p1Gate = new Promise((r) => { releaseP1 = r; });

    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(baseUrl)) return origFetch(url, init);
      callSeq += 1;
      const mySeq = callSeq;
      if (mySeq === 1) {
        // P1 第 1 跳卡住直到 P2 完成后才失败返回 500
        await p1Gate;
        return new Response(JSON.stringify({ error: 'stale-p1-fail' }), { status: 500 });
      }
      // P2 强刷立刻成功返回 88 USD
      if (String(url).includes('/subscription')) {
        return new Response(JSON.stringify({ hard_limit_usd: 100 }), { status: 200 });
      }
      return new Response(JSON.stringify({ total_usage: 1200 }), { status: 200 }); // 12 USD used -> 88 left
    };

    // 启动 P1 普通冷读
    const p1Req = origFetch(`${baseUrl}/api/provider-quota`);
    await new Promise((r) => setTimeout(r, 30));

    // 启动 P2 ?force=1 强刷（应立即推进 slotEpoch 并成功写缓存 88）
    const p2Res = await (await origFetch(`${baseUrl}/api/provider-quota?force=1`)).json();
    assert.equal(p2Res.ok, true, `p2Res 应成功，实际: ${JSON.stringify(p2Res)}`);
    assert.equal(p2Res.items[0].value, 88);

    // 放行迟到的失败 P1
    releaseP1();
    await p1Req;
    await new Promise((r) => setTimeout(r, 20));

    // 再次普通读取：必须依然是 P2 的 88（绝不被 P1 覆写，也不应因 P1 失败进入冷却）
    const afterRes = await (await origFetch(`${baseUrl}/api/provider-quota`)).json();
    assert.equal(afterRes.ok, true);
    assert.equal(afterRes.items[0].value, 88);
    assert.equal(afterRes.degraded, undefined);
  });

  // 4.2 2s 仅成功防抖 + 失败清除防抖且不续期旧缓存 TTL + 并发 ?force=1 合并 + 冷读复用 forceInflight
  await runTest('2s 仅成功防抖、失败清除防抖、并发 ?force=1 合并与冷读复用 forceInflight', async () => {
    clearAllProviderQuotaState();
    const p = {
      id: 'debounce-relay',
      name: 'Debounce Relay',
      type: 'openai',
      baseURL: 'https://1.1.1.1/v1',
      apiKey: 'sk-deb-secret-9999',
      models: ['m1'],
    };
    await writeProvidersAndActivate([p], p.id);

    let mode = 'ok';
    let upstreamRounds = 0;
    let slowGate = null;

    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(baseUrl)) return origFetch(url, init);
      if (String(url).includes('/subscription')) {
        upstreamRounds += 1;
        if (slowGate) await slowGate;
      }
      if (mode === 'fail') {
        return new Response(JSON.stringify({ error: 'upstream 502' }), { status: 502 });
      }
      if (String(url).includes('/subscription')) {
        return new Response(JSON.stringify({ hard_limit_usd: 50 }), { status: 200 });
      }
      return new Response(JSON.stringify({ total_usage: 500 }), { status: 200 }); // 45 left
    };

    // 并发 2 个 ?force=1 + 1 个普通冷读：应合并为 1 轮出站探测
    let releaseSlow;
    slowGate = new Promise((r) => { releaseSlow = r; });
    const f1 = origFetch(`${baseUrl}/api/provider-quota?force=1`).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 20));
    const f2 = origFetch(`${baseUrl}/api/provider-quota?force=1`).then((r) => r.json());
    const n1 = origFetch(`${baseUrl}/api/provider-quota`).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 20));
    releaseSlow();
    slowGate = null;

    const [r1, r2, rn1] = await Promise.all([f1, f2, n1]);
    assert.equal(upstreamRounds, 1, '并发强刷与普通冷读须合并为同一轮探测');
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(rn1.ok, true);
    assert.equal(r1.items[0].value, 45);

    // 成功强刷后立刻再 ?force=1：命中 2s 防抖，不发上游请求，返 debounced: true
    const deb = await (await origFetch(`${baseUrl}/api/provider-quota?force=1`)).json();
    assert.equal(deb.ok, true);
    assert.equal(deb.debounced, true);
    assert.equal(upstreamRounds, 1, '防抖命中不得发新请求');

    // 失效重测：先普通成功落缓存，再上游转失败，强制探测失败回放 degraded: true 且清除防抖
    clearAllProviderQuotaState();
    upstreamRounds = 0;
    mode = 'ok';
    const seed = await (await origFetch(`${baseUrl}/api/provider-quota`)).json();
    assert.equal(seed.ok, true);
    assert.equal(upstreamRounds, 1);

    mode = 'fail';
    const failForce1 = await (await origFetch(`${baseUrl}/api/provider-quota?force=1`)).json();
    assert.equal(failForce1.degraded, true, '强刷失败且有旧缓存时回放旧缓存并标 degraded: true');
    assert.equal(failForce1.debounced, undefined);
    assert.equal(upstreamRounds, 2);

    // 紧接着再强刷一次：因为上次强刷失败（清了防抖），必须重新发探测而非防抖！
    const failForce2 = await (await origFetch(`${baseUrl}/api/provider-quota?force=1`)).json();
    assert.equal(failForce2.debounced, undefined, '强刷失败后不得触发 2s 防抖');
    assert.equal(upstreamRounds, 3);
  });

  // 4.3 5 张槽位 Map maxEntries=128 淘汰上限 + invalidateProviderQuotaForId + 404/400
  await runTest('5 张槽位 Map 上限 128 淘汰、invalidate 即时失效与 ?providerId= 404/400', async () => {
    clearAllProviderQuotaState();
    const providers = [];
    for (let i = 0; i < MAX_SLOT_ENTRIES + 12; i += 1) {
      providers.push({
        id: `p-${i}`,
        name: `P ${i}`,
        type: 'openai',
        baseURL: 'https://1.1.1.1/v1',
        apiKey: `sk-key-${i}`,
        models: ['m1'],
      });
    }
    await writeProvidersAndActivate(providers, 'p-0');

    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(baseUrl)) return origFetch(url, init);
      if (String(url).includes('/subscription')) {
        return new Response(JSON.stringify({ hard_limit_usd: 20 }), { status: 200 });
      }
      return new Response(JSON.stringify({ total_usage: 100 }), { status: 200 });
    };

    for (let i = 0; i < MAX_SLOT_ENTRIES + 12; i += 1) {
      const r = await (await origFetch(`${baseUrl}/api/provider-quota?providerId=p-${i}&force=1`)).json();
      assert.equal(r.ok, true);
    }

    const sizes = _inspectQuotaMaps();
    assert.ok(sizes.cacheBySlot <= MAX_SLOT_ENTRIES, `cacheBySlot size (${sizes.cacheBySlot}) <= ${MAX_SLOT_ENTRIES}`);
    assert.ok(sizes.lastForceSucceededAtBySlot <= MAX_SLOT_ENTRIES, `lastForceSucceededAtBySlot size <= ${MAX_SLOT_ENTRIES}`);
    assert.ok(sizes.cooldownBySlot <= MAX_SLOT_ENTRIES);
    assert.ok(sizes.endpointMemo <= MAX_SLOT_ENTRIES);
    assert.ok(sizes.alertBySlot <= MAX_SLOT_ENTRIES);

    // invalidateProviderQuotaForId 清除指定 providerId 对应槽位
    const targetId = `p-${MAX_SLOT_ENTRIES + 11}`;
    const beforeCache = _inspectQuotaMaps().cacheBySlot;
    invalidateProviderQuotaForId(targetId);
    assert.equal(_inspectQuotaMaps().cacheBySlot, beforeCache - 1, 'invalidate 后目标槽位应立即移出缓存');

    // 未知 providerId -> 404 PROVIDER_NOT_FOUND
    const r404 = await origFetch(`${baseUrl}/api/provider-quota?providerId=non-existent-id`);
    assert.equal(r404.status, 404);
    assert.equal((await r404.json()).code, 'PROVIDER_NOT_FOUND');

    // 重复参数数组 / 控制字符 -> 400 INVALID_INPUT
    const r400Dup = await origFetch(`${baseUrl}/api/provider-quota?force=1&force=2`);
    assert.equal(r400Dup.status, 400);
    assert.equal((await r400Dup.json()).code, 'INVALID_INPUT');

    const r400Ctrl = await origFetch(`${baseUrl}/api/provider-quota?providerId=abc%00def`);
    assert.equal(r400Ctrl.status, 400);
    assert.equal((await r400Ctrl.json()).code, 'INVALID_INPUT');
  });

  // 4.4 SSRF 回环/私网/云元数据拦截零出站且零密钥泄露
  await runTest('SSRF 回环/私网/云元数据拦截零出站请求且零密钥泄露', async () => {
    clearAllProviderQuotaState();
    const secretKey = 'sk-super-secret-do-not-leak-xyz';
    const providers = [
      { id: 'ssrf-lo', name: 'Loop', type: 'openai', baseURL: 'http://127.0.0.1:18080/v1', apiKey: secretKey, models: ['m'] },
      { id: 'ssrf-meta', name: 'Meta', type: 'openai', baseURL: 'https://1.1.1.1/v1', quotaURL: 'http://169.254.169.254/latest/meta-data/', apiKey: secretKey, models: ['m'] },
      { id: 'ssrf-priv', name: 'Priv', type: 'openai', baseURL: 'https://10.0.0.5/v1', apiKey: secretKey, models: ['m'] },
    ];
    await writeProvidersAndActivate(providers, 'ssrf-lo');

    let externalCalls = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(baseUrl)) return origFetch(url, init);
      externalCalls += 1;
      throw new Error('不应触发任何外联请求');
    };

    for (const id of ['ssrf-lo', 'ssrf-meta', 'ssrf-priv']) {
      const resp = await origFetch(`${baseUrl}/api/provider-quota?providerId=${id}`);
      assert.equal(resp.status, 200);
      const text = await resp.text();
      assert.ok(!text.includes(secretKey), '响应中绝不能包含明文密钥');
      const data = JSON.parse(text);
      assert.equal(data.ok, false);
      assert.equal(data.reason, 'blocked', `${id} 须返 blocked`);
    }
    assert.equal(externalCalls, 0, 'SSRF 拦截必须零出站请求');
  });

  // 4.5 UsagePanel.jsx 静态锚点核验
  await runTest('UsagePanel.jsx 具备 provider-quota-refresh-btn、provider-quota-list、顶部联动与 0 Emoji', async () => {
    const src = await readFile(new URL('../../client/src/components/UsagePanel.jsx', import.meta.url), 'utf8');
    assert.ok(src.includes('data-testid="provider-quota-refresh-btn"'));
    assert.ok(src.includes('data-testid="provider-quota-list"'));
    assert.ok(src.includes("cgui:provider-quota-refresh"));
    assert.ok(src.includes('openExternalUrl('));
    assert.ok(src.includes('/api/provider-quota?force=1'));
    assert.ok(src.includes('/api/provider-quota?providerId='));
    assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(src), 'UsagePanel.jsx 不得包含 Emoji');
  });
} finally {
  globalThis.fetch = origFetch;
  server.close();
  await rm(tempHome, { recursive: true, force: true });
}

console.log(`ALL PASS check-r353-provider-quota (${passed} tests)`);
