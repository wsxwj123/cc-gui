#!/usr/bin/env node
// r282 黑盒验收测试：第三方 Provider 下用户显式设置 autoCompactWindow（如 500K / 1M）时，
// 服务端仍应为非 claude- 第三方模型注入 CLAUDE_CODE_MAX_CONTEXT_TOKENS 校正物理窗口（同时不覆盖用户显式压缩窗），
// 并在 init 与 /api/model-window 给出 min(显式压缩窗, 模型真实物理窗)，避免徽章与 CLI 窗口跌回 200K 或小窗超限。
//
// Run: node tests/acceptance/r282-explicit-acw-thirdparty/check.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const REAL_HOME = process.env.HOME;
const REAL_PROFILE = process.env.USERPROFILE;
const home = mkdtempSync(join(tmpdir(), 'cgui-r282-accept-'));
mkdirSync(join(home, '.claude'), { recursive: true });
mkdirSync(join(home, '.claude-gui'), { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;

const {
  resolveCompactWindowSettings,
  resolveLinkedWindowInfo,
  resolveDisplayWindowInfo,
} = await import('../../../server/routes/chat.js');
const { reconcileBadgeWindow } = await import('../../../client/src/utils/contextWindow.js');

const write = (rel, obj) => writeFileSync(join(home, rel), JSON.stringify(obj), 'utf8');
const RELAY_ENV = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8799' };

function setup({ settings, provider } = {}) {
  write('.claude/settings.json', settings ?? { env: RELAY_ENV });
  if (provider) {
    write('.claude-gui/active-provider.json', { id: 'p-ds' });
    write('.claude-gui/custom-providers.json', [{ id: 'p-ds', ...provider }]);
  } else {
    write('.claude-gui/active-provider.json', {});
    write('.claude-gui/custom-providers.json', []);
  }
}

const DEEPSEEK_PROVIDER = {
  name: 'DeepSeek',
  type: 'anthropic',
  contextWindow: 1_000_000,
  modelWindows: {
    'deepseek-flash': 1_048_576,
    'deepseek-v4-pro': 1_048_576,
  },
};

let pass = 0;
let fail = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    failures.push(`${name}: ${String(e?.message || e).split('\n')[0]}`);
    console.log(`  ✗ ${name}\n      ${String(e?.message || e).split('\n').slice(0, 3).join('\n      ')}`);
  }
}

try {
  console.log('\n[复现用例：修前应红，修后应绿]');

  test('T1 第三方 DeepSeek 1M + settings.autoCompactWindow=500K → 仅注入 MAX_CONTEXT_TOKENS 且端到端分母恒 500K（不跌回 200K）', () => {
    setup({
      settings: { autoCompactWindow: 500_000, env: RELAY_ENV },
      provider: DEEPSEEK_PROVIDER,
    });
    const acw = resolveCompactWindowSettings('deepseek-flash');
    assert.deepEqual(acw, {
      env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576' },
    }, '应只下发 env.CLAUDE_CODE_MAX_CONTEXT_TOKENS 校正物理窗口，不写 autoCompactWindow 覆盖用户 500K');

    const linked = resolveLinkedWindowInfo('deepseek-flash');
    assert.deepEqual(linked, {
      window: 500_000,
      source: 'linked',
      origin: 'explicit',
    }, 'init 下发窗口应为 min(500K, 1048576)=500K，source=linked 避免被旧 CLI 200K 钳死');

    const display = resolveDisplayWindowInfo('deepseek-flash');
    assert.deepEqual(display, {
      window: 500_000,
      origin: 'explicit',
    }, '/api/model-window 首帧即与实际压缩窗口 500K 一致');

    // 前端端到端：首帧 fetch → init 到达（cli 尚空）→ 旧版 CLI 自报 200K
    let meta = reconcileBadgeWindow(null, { provider: display.window, providerOrigin: display.origin }, 'deepseek-flash');
    assert.equal(meta.window, 500_000, '首帧分母 500K');
    meta = reconcileBadgeWindow(meta, {
      linked: linked.window,
      linkedSource: linked.source,
      linkedOrigin: linked.origin,
    }, 'deepseek-flash');
    assert.equal(meta.window, 500_000, 'init 到达后分母仍 500K（不得被 200K cliBelief 钳回）');
    meta = reconcileBadgeWindow(meta, { cli: 200_000 }, 'deepseek-flash');
    assert.equal(meta.window, 500_000, '旧版 CLI result 自报 200K 后分母仍 500K');
  });

  test('T2 第三方 DeepSeek 1M + settings.autoCompactWindow=1M → 有效窗口与前端分母均为 1M', () => {
    setup({
      settings: { autoCompactWindow: 1_000_000, env: RELAY_ENV },
      provider: DEEPSEEK_PROVIDER,
    });
    assert.deepEqual(resolveCompactWindowSettings('deepseek-v4-pro'), {
      env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576' },
    });
    const linked = resolveLinkedWindowInfo('deepseek-v4-pro');
    assert.deepEqual(linked, {
      window: 1_000_000,
      source: 'linked',
      origin: 'explicit',
    });
    assert.deepEqual(resolveDisplayWindowInfo('deepseek-v4-pro'), {
      window: 1_000_000,
      origin: 'explicit',
    });
    const meta = reconcileBadgeWindow(null, {
      linked: linked.window,
      linkedSource: linked.source,
      linkedOrigin: linked.origin,
    }, 'deepseek-v4-pro');
    assert.equal(meta.window, 1_000_000);
  });

  test('T3 小窗模型防超限（128K + 显式 500K → 128K）与 env.CLAUDE_CODE_AUTO_COMPACT_WINDOW 生效', () => {
    // 3a: 无 provider 覆盖，deepseek-chat 走内置规则表 131,072 < 显式 500,000
    setup({
      settings: { autoCompactWindow: 500_000, env: RELAY_ENV },
    });
    assert.deepEqual(resolveCompactWindowSettings('deepseek-chat'), {
      env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '131072' },
    }, '128K 小窗必须注入 MAX_CONTEXT_TOKENS=131072，防止新版 CLI 误按 500K 撞上游上限');
    assert.deepEqual(resolveLinkedWindowInfo('deepseek-chat'), {
      window: 131_072,
      source: 'linked',
      origin: 'rules',
    }, 'min(500K, 131072)=131072，瓶颈来自规则表');
    assert.deepEqual(resolveDisplayWindowInfo('deepseek-chat'), {
      window: 131_072,
      origin: 'rules',
    });

    // 3b: 通过 env.CLAUDE_CODE_AUTO_COMPACT_WINDOW 显式设定 400K
    setup({
      settings: { env: { ...RELAY_ENV, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' } },
      provider: DEEPSEEK_PROVIDER,
    });
    assert.deepEqual(resolveCompactWindowSettings('deepseek-flash'), {
      env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576' },
    });
    assert.deepEqual(resolveLinkedWindowInfo('deepseek-flash'), {
      window: 400_000,
      source: 'linked',
      origin: 'explicit',
    });
    assert.deepEqual(resolveDisplayWindowInfo('deepseek-flash'), {
      window: 400_000,
      origin: 'explicit',
    });
  });

  console.log('\n[相邻回归用例：修前应绿，修后应绿]');

  test('R1 官方 OAuth 与第三方 claude-* 前缀模型保持 explicit 钳位不误放行', () => {
    // 1a: 官方 OAuth + 显式 500K + claude-sonnet-4-6（原生 200K）→ 钳到 200K；claude-opus-4-8（原生 1M）→ 500K
    setup({ settings: { autoCompactWindow: 500_000, model: 'claude-sonnet-4-6' } });
    assert.equal(resolveCompactWindowSettings('claude-sonnet-4-6'), null);
    const offLinked = resolveLinkedWindowInfo('claude-sonnet-4-6');
    assert.deepEqual(offLinked, { window: 500_000, source: 'explicit', origin: 'explicit' });
    assert.equal(
      reconcileBadgeWindow(null, { linked: offLinked.window, linkedSource: offLinked.source, linkedOrigin: offLinked.origin }, 'claude-sonnet-4-6').window,
      200_000,
    );
    assert.equal(
      reconcileBadgeWindow(null, { linked: offLinked.window, linkedSource: offLinked.source, linkedOrigin: offLinked.origin }, 'claude-opus-4-8').window,
      500_000,
    );

    // 1b: 第三方中转 + 显式 500K + claude-sonnet-4-6（CLI 忽略 claude-* 的 MAX_CONTEXT_TOKENS）→ 保持 explicit 钳到 200K
    setup({
      settings: { autoCompactWindow: 500_000, env: RELAY_ENV },
      provider: { contextWindow: 1_000_000 },
    });
    assert.equal(resolveCompactWindowSettings('claude-sonnet-4-6'), null);
    const relayClaudeLinked = resolveLinkedWindowInfo('claude-sonnet-4-6');
    assert.deepEqual(relayClaudeLinked, { window: 500_000, source: 'explicit', origin: 'explicit' });
    assert.equal(
      reconcileBadgeWindow(null, { linked: relayClaudeLinked.window, linkedSource: relayClaudeLinked.source, linkedOrigin: relayClaudeLinked.origin }, 'claude-sonnet-4-6').window,
      200_000,
    );
  });

  test('R2 手写 CLAUDE_CODE_MAX_CONTEXT_TOKENS 整块让位；无显式值与非法值保持原行为', () => {
    // 2a: 用户手写 env.CLAUDE_CODE_MAX_CONTEXT_TOKENS → 不覆盖
    setup({
      settings: { env: { ...RELAY_ENV, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '300000' } },
      provider: DEEPSEEK_PROVIDER,
    });
    assert.equal(resolveCompactWindowSettings('deepseek-flash'), null);

    // 2b: 未设任何显式压缩窗 → 完整双键联动（1M）
    setup({
      settings: { env: RELAY_ENV },
      provider: DEEPSEEK_PROVIDER,
    });
    assert.deepEqual(resolveCompactWindowSettings('deepseek-flash'), {
      autoCompactWindow: 1_000_000,
      env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576' },
    });
    assert.deepEqual(resolveLinkedWindowInfo('deepseek-flash'), {
      window: 1_048_576,
      source: 'linked',
      origin: 'fetched',
    });

    // 2c: 非法显式值（0）→ 不干预、不报错
    setup({
      settings: { autoCompactWindow: 0, env: RELAY_ENV },
      provider: DEEPSEEK_PROVIDER,
    });
    assert.equal(resolveCompactWindowSettings('deepseek-flash'), null);
    assert.deepEqual(resolveLinkedWindowInfo('deepseek-flash'), { window: null, source: null, origin: null });
  });

  console.log(`\n—— r282-explicit-acw-thirdparty: ${pass} passed / ${fail} failed ——`);
  if (fail > 0) {
    for (const f of failures) console.log(`  FAIL: ${f}`);
    process.exit(1);
  }
} finally {
  process.env.HOME = REAL_HOME;
  if (REAL_PROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = REAL_PROFILE;
  try { rmSync(home, { recursive: true, force: true }); } catch {}
}
