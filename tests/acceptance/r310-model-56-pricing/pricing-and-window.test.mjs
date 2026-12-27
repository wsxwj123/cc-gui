#!/usr/bin/env node
// r310-model-56-pricing 黑盒验收测试（只调用公开导出，不依赖内部实现）
// 覆盖：Opus 5.6 / Sonnet 5.6 / Fable 5.2 / Mythos 5.2 的 1M 上下文窗口、内置定价与 1h 写价、
// 裸别名默认指向、OFFICIAL_MODEL_ALIASES、远端 cacheWrite5m/cacheWrite1h/longPrompt 兼容及既有模型回归。
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem: () => {} };

const { nativeContextWindow } = await import('../../../client/src/utils/contextWindow.js');
const { setPricingCatalog } = await import('../../../client/src/utils/pricingCatalog.js');
const { resolvePrice, computeCost, setUserPrices } = await import('../../../client/src/utils/pricing.js');
const { OFFICIAL_MODEL_ALIASES } = await import('../../../server/utils/pricing-rules.js');

const M1 = 1_000_000;
const K200 = 200_000;
const M = 1_000_000;
const provider = { providerHint: 'anthropic', model: null, hasAuthKey: true };

const useRemote = (prices = {}, quotes = []) => {
  setUserPrices([], false);
  setPricingCatalog({ source: 'official-sources', prices, quotes, providers: [], refresh: null });
};

const near = (a, b, label) => {
  assert.ok(typeof a === 'number' && Math.abs(a - b) < 1e-9, `${label}: 实得 ${a}, 应为 ${b}`);
};

test('新行为1: Opus 5.6 / Sonnet 5.6 / Fable 5.2 / Mythos 5.2 原生 1M 窗口（含点写法与日期后缀）', () => {
  for (const id of [
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'claude-opus-5.6',
    'claude-sonnet-5.6',
    'claude-opus-5-6-20261201',
    'claude-sonnet-5-6-20261201',
    'claude-fable-5-2',
    'claude-mythos-5-2',
    'claude-fable-5-2-20261201',
    'claude-opus-5-6[1m]',
    'claude-sonnet-5-6[1m]',
  ]) {
    assert.equal(nativeContextWindow(id), M1, `${id} 应识别为原生 1M 上下文`);
  }
});

test('新行为2: 内置价目表精确收录 Opus 5.6 / Sonnet 5.6 / Fable 5.2 / Mythos 5.2（含 5m/1h 写价）', () => {
  useRemote({});
  const cases = [
    ['claude-opus-5-6',   { in: 4, out: 20, cr: 0.2, cw5: 5,   cw1h: 8  }],
    ['claude-sonnet-5-6', { in: 2, out: 10, cr: 0.1, cw5: 2.5, cw1h: 4  }],
    ['claude-fable-5-2',  { in: 8, out: 40, cr: 0.2, cw5: 10,  cw1h: 16 }],
    ['claude-mythos-5-2', { in: 8, out: 40, cr: 0.2, cw5: 10,  cw1h: 16 }],
  ];
  for (const [id, w] of cases) {
    const r = resolvePrice(id, { provider, promptTokens: 1000, fullPromptTokens: 1000 });
    assert.equal(r.ok, true, `${id} 应有价`);
    assert.equal(r.tier, 'offline', `${id} 应命中内置表`);
    assert.equal(r.matchedExactly, true, `${id} 应精确命中而非前缀猜测`);
    near(r.prices.input, w.in, `${id} input`);
    near(r.prices.output, w.out, `${id} output`);
    near(r.prices.cacheRead, w.cr, `${id} cacheRead`);
    near(r.prices.cacheWrite5m, w.cw5, `${id} cacheWrite5m`);
    near(r.prices.cacheWrite1h, w.cw1h, `${id} cacheWrite1h`);

    // 带 [1m] 与日期后缀不回落旧代（例如 fable-5-2 不得落回 fable-5 的 $10/$50）
    for (const variant of [`${id}[1m]`, `${id}-20261201`]) {
      const rv = resolvePrice(variant, { provider, promptTokens: 1000, fullPromptTokens: 1000 });
      assert.equal(rv.ok, true, `${variant} 应有价`);
      near(rv.prices.input, w.in, `${variant} input`);
      near(rv.prices.output, w.out, `${variant} output`);
      near(rv.prices.cacheRead, w.cr, `${variant} cacheRead`);
      near(rv.prices.cacheWrite5m, w.cw5, `${variant} cacheWrite5m`);
      near(rv.prices.cacheWrite1h, w.cw1h, `${variant} cacheWrite1h`);
    }

    // 1h 写费精算
    const cost1h = computeCost(id, {
      input_tokens: 100_000,
      output_tokens: 100_000,
      cache_read_input_tokens: 100_000,
      cache_creation_input_tokens: 100_000,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100_000 },
    }, provider);
    assert.ok(cost1h, `${id} 1h computeCost 不应为空`);
    near(cost1h.totalUsd, (w.in + w.out + w.cr + w.cw1h) * 100_000 / M, `${id} 1h 总费用`);
  }
});

test('新行为3: 默认裸别名对齐 CLI 2.1.358（opus→5.6, sonnet→5.6, fable→5.2, haiku→5.5含longPrompt）与 OFFICIAL_MODEL_ALIASES', () => {
  useRemote({});
  const aliasExpect = [
    ['opus',   { in: 4, out: 20, cr: 0.2, cw5: 5,   cw1h: 8  }],
    ['sonnet', { in: 2, out: 10, cr: 0.1, cw5: 2.5, cw1h: 4  }],
    ['fable',  { in: 8, out: 40, cr: 0.2, cw5: 10,  cw1h: 16 }],
  ];
  for (const [alias, w] of aliasExpect) {
    const r = resolvePrice(alias, { provider, promptTokens: 1000, fullPromptTokens: 1000 });
    assert.equal(r.ok, true, `${alias} 应有价`);
    assert.equal(r.tier, 'offline', `${alias} 应命中内置表`);
    near(r.prices.input, w.in, `${alias} input`);
    near(r.prices.output, w.out, `${alias} output`);
    near(r.prices.cacheRead, w.cr, `${alias} cacheRead`);
    near(r.prices.cacheWrite5m, w.cw5, `${alias} cacheWrite5m`);
    near(r.prices.cacheWrite1h, w.cw1h, `${alias} cacheWrite1h`);
  }
  const haikuShort = resolvePrice('haiku', { provider, fullPromptTokens: 50_000 });
  const haikuLong = resolvePrice('haiku', { provider, fullPromptTokens: 150_000 });
  near(haikuShort.prices.input, 0.1, 'haiku 短提示基础档');
  near(haikuLong.prices.input, 0.5, 'haiku 超10万提示高档');

  assert.equal(OFFICIAL_MODEL_ALIASES['claude-opus-5-6'], 'Claude Opus 5.6');
  assert.equal(OFFICIAL_MODEL_ALIASES['claude-sonnet-5-6'], 'Claude Sonnet 5.6');
  assert.equal(OFFICIAL_MODEL_ALIASES['claude-fable-5-2'], 'Claude Fable 5.2');
  assert.equal(OFFICIAL_MODEL_ALIASES['claude-mythos-5-2'], 'Claude Mythos 5.2');
});

test('新行为4: 远端 compat 表支持 cacheWrite5m / cacheWrite1h / longPrompt 字段（含 snake_case gateway 写法）', () => {
  useRemote({
    'anthropic/claude-opus-5.9': {
      input: 6,
      output: 30,
      cacheRead: 0.3,
      cacheWrite5m: 7.5,
      cacheWrite1h: 12,
      longPrompt: {
        above: 200_000,
        input: 9,
        output: 45,
        cacheRead: 0.45,
        cacheWrite5m: 11.25,
        cacheWrite1h: 18,
      },
    },
  });
  const base = resolvePrice('claude-opus-5-9', { provider, fullPromptTokens: 100_000 });
  assert.equal(base.ok, true);
  assert.equal(base.tier, 'official-compat');
  near(base.prices.cacheWrite5m, 7.5, '远端 cacheWrite5m');
  near(base.prices.cacheWrite1h, 12, '远端 cacheWrite1h');

  const high = resolvePrice('claude-opus-5-9', { provider, fullPromptTokens: 250_000 });
  assert.equal(high.ok, true);
  near(high.prices.input, 9, '远端 longPrompt input');
  near(high.prices.output, 45, '远端 longPrompt output');
  near(high.prices.cacheWrite5m, 11.25, '远端 longPrompt cacheWrite5m');
  near(high.prices.cacheWrite1h, 18, '远端 longPrompt cacheWrite1h');
});

test('回归: 既有 4.6/5/5.5 窗口与定价边界不受影响', () => {
  assert.equal(nativeContextWindow('claude-opus-4-6'), K200);
  assert.equal(nativeContextWindow('claude-sonnet-4-6'), K200);
  assert.equal(nativeContextWindow('claude-opus-4-6[1m]'), M1);
  assert.equal(nativeContextWindow('claude-opus-5-5'), M1);
  assert.equal(nativeContextWindow('claude-sonnet-5-5'), M1);
  assert.equal(nativeContextWindow('claude-haiku-5-5'), M1);
  assert.equal(nativeContextWindow('claude-opus-5-20260101'), K200);
  assert.equal(nativeContextWindow('claude-sonnet-5-20260101'), K200);
  assert.equal(nativeContextWindow('claude-sonnet-52'), K200);

  useRemote({});
  const f51 = resolvePrice('claude-fable-5-1', { provider });
  near(f51.prices.input, 10, 'fable-5-1 仍为 $10');
  near(f51.prices.cacheRead, 0.25, 'fable-5-1 仍为 $0.25');
  const o55 = resolvePrice('claude-opus-5-5', { provider });
  near(o55.prices.input, 4, 'opus-5-5 仍为 $4');
});
