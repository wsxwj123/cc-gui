#!/usr/bin/env node
// 白盒单测：r319-session-conflict-notice
// 全面覆盖 client/src/utils/sessionNotices.js 的全部判定边界、有界存储淘汰、防明文密钥存储，
// 并核验 useWebSocket.js 与 App.jsx 的核心接入锚点。
// Run: node tests/unit/check-r319-session-conflict-notice.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  detectProviderMismatch,
  isExternalSessionWrite,
  readSessionProviderRecord,
  writeSessionProviderRecord,
  readDismissedProviderFp,
  writeDismissedProviderFp,
  STORAGE_MAX_ENTRIES,
  SESSION_PROVIDER_STORAGE_KEY,
  DISMISSED_PROVIDER_STORAGE_KEY,
} from '../../client/src/utils/sessionNotices.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err).split('\n').join('\n      ')}`);
  }
}

function makeMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    dump: (k) => store.get(k) ?? null,
  };
}

console.log('r319 session-conflict-notice 白盒单测');

// ── 1. detectProviderMismatch ─────────────────────────────────
check('空参 / 无历史 / 无 providerFp 一律返回 { mismatch: false }', () => {
  assert.deepEqual(detectProviderMismatch(), { mismatch: false });
  assert.deepEqual(detectProviderMismatch({ hasHistory: false, currentProvider: { providerFp: 'official|111', providerHint: 'anthropic' }, recordedSessionProvider: { fp: 'other|222' } }), { mismatch: false });
  assert.deepEqual(detectProviderMismatch({ hasHistory: true, currentProvider: null, recordedSessionProvider: { fp: 'other|222' } }), { mismatch: false });
  assert.deepEqual(detectProviderMismatch({ hasHistory: true, currentProvider: { providerFp: '', providerHint: 'anthropic' }, sessionModel: 'deepseek-chat' }), { mismatch: false });
});

check('本地记录 fp 与当前 fp 不同 -> provider_switched，默认标签兜底正确', () => {
  const r1 = detectProviderMismatch({
    hasHistory: true,
    currentProvider: { providerFp: 'official|new', providerHint: 'anthropic', label: 'Anthropic 账号B' },
    recordedSessionProvider: { fp: 'official|old', label: 'Anthropic 账号A' },
  });
  assert.deepEqual(r1, {
    mismatch: true,
    reason: 'provider_switched',
    fromLabel: 'Anthropic 账号A',
    toLabel: 'Anthropic 账号B',
  });

  const r2 = detectProviderMismatch({
    hasHistory: true,
    currentProvider: { providerFp: 'https://api.deepseek.com|new', providerHint: 'deepseek' },
    recordedSessionProvider: { fp: 'official|old' },
  });
  assert.deepEqual(r2, {
    mismatch: true,
    reason: 'provider_switched',
    fromLabel: '此前环境',
    toLabel: 'deepseek',
  });

  const r3 = detectProviderMismatch({
    hasHistory: true,
    currentProvider: { providerFp: 'custom|new' },
    recordedSessionProvider: { fp: 'custom|old' },
  });
  assert.equal(r3.toLabel, '当前环境');
});

check('本地记录 fp 与当前 fp 相同 -> 不提醒（即使 CLI 伪装模型名也不误报）', () => {
  const r = detectProviderMismatch({
    hasHistory: true,
    currentProvider: { providerFp: 'https://api.xiaomimimo.com|abc', providerHint: 'mimo', label: 'Mimo' },
    recordedSessionProvider: { fp: 'https://api.xiaomimimo.com|abc', label: 'Mimo' },
    sessionModel: 'claude-sonnet-4-6',
  });
  assert.deepEqual(r, { mismatch: false });
});

check('dismissedFp 命中当前指纹时抑制，切到新指纹后重新提醒', () => {
  const base = {
    hasHistory: true,
    recordedSessionProvider: { fp: 'official|old', label: '旧环境' },
    sessionModel: 'claude-sonnet-4-6',
  };
  assert.deepEqual(detectProviderMismatch({
    ...base,
    currentProvider: { providerFp: 'official|mid', providerHint: 'anthropic', label: '中环境' },
    dismissedFp: 'official|mid',
  }), { mismatch: false });

  const next = detectProviderMismatch({
    ...base,
    currentProvider: { providerFp: 'official|third', providerHint: 'anthropic', label: '新环境' },
    dismissedFp: 'official|mid',
  });
  assert.equal(next.mismatch, true);
  assert.equal(next.reason, 'provider_switched');
});

check('无本地记录：官方 Anthropic 续接全部明确非 Claude 第三方模型家族均触发 model_family_mismatch', () => {
  const thirdPartyModels = [
    'deepseek-chat',
    'deepseek-reasoner',
    'glm-4.5',
    'gpt-4o',
    'gpt-5',
    'o1',
    'o1-mini',
    'o3-mini',
    'o4-mini',
    'kimi-k2',
    'moonshot-v1-32k',
    'qwen2.5-coder-32b',
    'gemini-2.5-pro',
    'mimo-v2-flash',
    'MiniMax-M1',
  ];
  for (const model of thirdPartyModels) {
    const res = detectProviderMismatch({
      hasHistory: true,
      currentProvider: { providerFp: 'official|aaa', providerHint: 'anthropic', label: 'Anthropic' },
      recordedSessionProvider: null,
      sessionModel: model,
    });
    assert.equal(res.mismatch, true, `官方 Anthropic + ${model} 应命中跨家族提醒`);
    assert.equal(res.reason, 'model_family_mismatch');
    assert.equal(res.fromModel, model);
    assert.equal(res.toLabel, 'Anthropic');
  }
});

check('无本地记录：官方 Anthropic + Claude 模型 / 伪模型不误报', () => {
  for (const model of ['claude-sonnet-4-6', 'claude-opus-4-6[1m]', 'claude-haiku-4-5', '<synthetic>', '']) {
    const res = detectProviderMismatch({
      hasHistory: true,
      currentProvider: { providerFp: 'official|aaa', providerHint: 'anthropic', label: 'Anthropic' },
      recordedSessionProvider: null,
      sessionModel: model,
    });
    assert.deepEqual(res, { mismatch: false }, `官方 Anthropic + ${model} 不得误报`);
  }
});

check('无本地记录：非 Anthropic 原生提供商（deepseek/mimo/siliconflow）续接 claude-* 触发跨家族，多家族转发网关不误报', () => {
  for (const hint of ['deepseek', 'mimo', 'siliconflow']) {
    const res = detectProviderMismatch({
      hasHistory: true,
      currentProvider: { providerFp: `https://api.${hint}.com|123`, providerHint: hint, label: hint },
      recordedSessionProvider: null,
      sessionModel: 'claude-sonnet-4-6',
    });
    assert.equal(res.mismatch, true, `${hint} + claude-sonnet-4-6 应命中跨家族`);
    assert.equal(res.reason, 'model_family_mismatch');
  }

  for (const hint of ['openrouter', 'bedrock', 'vertex', 'unknown']) {
    const res = detectProviderMismatch({
      hasHistory: true,
      currentProvider: { providerFp: `https://gw.${hint}.test|123`, providerHint: hint },
      recordedSessionProvider: null,
      sessionModel: 'claude-sonnet-4-6',
    });
    assert.deepEqual(res, { mismatch: false }, `${hint} 合法转发 claude-* 不得误报`);
  }
});

// ── 2. isExternalSessionWrite ─────────────────────────────────
check('isExternalSessionWrite: 流式中与本端写入宽限期内一律返回 false', () => {
  assert.equal(isExternalSessionWrite({
    isStreaming: true, lastSelfWriteAt: 0, now: 100_000, prevCount: 2, nextCount: 5, prevLastId: 'a', nextLastId: 'b',
  }), false);
  assert.equal(isExternalSessionWrite({
    isStreaming: false, lastSelfWriteAt: 95_001, now: 100_000, graceMs: 5000, prevCount: 2, nextCount: 5, prevLastId: 'a', nextLastId: 'b',
  }), false);
  // 刚好满 graceMs（不再 < graceMs）-> 允许检出
  assert.equal(isExternalSessionWrite({
    isStreaming: false, lastSelfWriteAt: 95_000, now: 100_000, graceMs: 5000, prevCount: 2, nextCount: 5, prevLastId: 'a', nextLastId: 'b',
  }), true);
});

check('isExternalSessionWrite: 无新增返回 false，新增或满页尾 ID 变更返回 true', () => {
  assert.equal(isExternalSessionWrite({
    isStreaming: false, prevCount: 10, nextCount: 10, prevLastId: 'm10', nextLastId: 'm10',
  }), false);
  assert.equal(isExternalSessionWrite({
    isStreaming: false, prevCount: 0, nextCount: 0, prevLastId: null, nextLastId: null,
  }), false);
  assert.equal(isExternalSessionWrite({
    isStreaming: false, prevCount: 10, nextCount: 0, prevLastId: 'm10', nextLastId: null,
  }), false);
  // 数量增长
  assert.equal(isExternalSessionWrite({
    isStreaming: false, prevCount: 10, nextCount: 12, prevLastId: 'm10', nextLastId: 'm12',
  }), true);
  // 满页滑动窗口（如 120 条不变但末条 ID 推进）
  assert.equal(isExternalSessionWrite({
    isStreaming: false, prevCount: 120, nextCount: 120, prevLastId: 'm120', nextLastId: 'm121',
  }), true);
  // 外部裁剪改写（条数变少但非空且末条 ID 变化）
  assert.equal(isExternalSessionWrite({
    isStreaming: false, prevCount: 10, nextCount: 8, prevLastId: 'm10', nextLastId: 'm8',
  }), true);
});

// ── 3. 有界持久化工具 ─────────────────────────────────────────
check('无 localStorage 环境读写不抛错且安全返回 null', () => {
  assert.equal(readSessionProviderRecord('sess-1'), null);
  assert.equal(readDismissedProviderFp('sess-1'), null);
  assert.doesNotThrow(() => writeSessionProviderRecord('sess-1', { fp: 'official|aaa', label: 'Anthropic' }));
  assert.doesNotThrow(() => writeDismissedProviderFp('sess-1', 'official|aaa'));
});

check('有界存储读写正常、支持损坏数据容错，且绝不持久化额外敏感密钥字段', () => {
  const mem = makeMemoryStorage();
  const secret = 'sk-ant-do-not-store-this-secret-999';
  writeSessionProviderRecord('sess-safe', {
    fp: 'official|abcdef123456',
    label: 'Anthropic',
    token: secret,
    apiKey: secret,
    ANTHROPIC_AUTH_TOKEN: secret,
  }, mem);
  const raw = mem.dump(SESSION_PROVIDER_STORAGE_KEY);
  assert.ok(raw && !raw.includes(secret), '持久化记录绝不得包含明文密钥');
  const rec = readSessionProviderRecord('sess-safe', mem);
  assert.equal(rec?.fp, 'official|abcdef123456');
  assert.equal(rec?.label, 'Anthropic');

  writeDismissedProviderFp('sess-safe', 'official|abcdef123456', mem);
  assert.equal(readDismissedProviderFp('sess-safe', mem), 'official|abcdef123456');
  // 传空清除忽略状态
  writeDismissedProviderFp('sess-safe', null, mem);
  assert.equal(readDismissedProviderFp('sess-safe', mem), null);

  // 损坏 JSON 容错
  mem.setItem(SESSION_PROVIDER_STORAGE_KEY, '{corrupted-json');
  assert.equal(readSessionProviderRecord('sess-safe', mem), null);
  mem.setItem(DISMISSED_PROVIDER_STORAGE_KEY, '[]');
  assert.equal(readDismissedProviderFp('sess-safe', mem), null);
});

check(`有界存储超 ${STORAGE_MAX_ENTRIES} 条时自动淘汰最旧项，刷新旧条可免于淘汰`, () => {
  const mem = makeMemoryStorage();
  const origNow = Date.now;
  let clock = 1_700_000_000_000;
  Date.now = () => { clock += 10; return clock; };
  try {
    for (let i = 0; i < STORAGE_MAX_ENTRIES; i += 1) {
      writeSessionProviderRecord(`s-${i}`, { fp: `fp-${i}`, label: `L-${i}` }, mem);
      writeDismissedProviderFp(`d-${i}`, `fp-${i}`, mem);
    }
    // 刷新 s-0 与 d-0，使其成为最新项
    writeSessionProviderRecord('s-0', { fp: 'fp-0-refreshed', label: 'L-0' }, mem);
    writeDismissedProviderFp('d-0', 'fp-0-refreshed', mem);

    // 再写入 5 条新记录 -> s-1..s-5 与 d-1..d-5 被淘汰，s-0/d-0 保留
    for (let i = STORAGE_MAX_ENTRIES; i < STORAGE_MAX_ENTRIES + 5; i += 1) {
      writeSessionProviderRecord(`s-${i}`, { fp: `fp-${i}`, label: `L-${i}` }, mem);
      writeDismissedProviderFp(`d-${i}`, `fp-${i}`, mem);
    }

    const provMap = JSON.parse(mem.dump(SESSION_PROVIDER_STORAGE_KEY));
    const disMap = JSON.parse(mem.dump(DISMISSED_PROVIDER_STORAGE_KEY));
    assert.equal(Object.keys(provMap).length, STORAGE_MAX_ENTRIES);
    assert.equal(Object.keys(disMap).length, STORAGE_MAX_ENTRIES);

    assert.equal(readSessionProviderRecord('s-0', mem)?.fp, 'fp-0-refreshed');
    assert.equal(readDismissedProviderFp('d-0', mem), 'fp-0-refreshed');
    for (let i = 1; i <= 5; i += 1) {
      assert.equal(readSessionProviderRecord(`s-${i}`, mem), null, `最旧项 s-${i} 应被淘汰`);
      assert.equal(readDismissedProviderFp(`d-${i}`, mem), null, `最旧项 d-${i} 应被淘汰`);
    }
    assert.equal(readSessionProviderRecord(`s-${STORAGE_MAX_ENTRIES + 4}`, mem)?.fp, `fp-${STORAGE_MAX_ENTRIES + 4}`);
    assert.equal(readDismissedProviderFp(`d-${STORAGE_MAX_ENTRIES + 4}`, mem), `fp-${STORAGE_MAX_ENTRIES + 4}`);
  } finally {
    Date.now = origNow;
  }
});

// ── 4. 前端接入契约核验 ───────────────────────────────────────
check('useWebSocket.js 与 App.jsx 具备 r319 完整事件与横幅锚点', () => {
  const wsSrc = readFileSync(root + 'client/src/hooks/useWebSocket.js', 'utf8');
  assert.ok(wsSrc.includes('export function sendSessionFocus('), 'useWebSocket 须导出 sendSessionFocus');
  assert.ok(wsSrc.includes("case 'session-peers':"), 'useWebSocket 须处理 session-peers 帧');
  assert.ok(wsSrc.includes("'cgui:session-peers'"), 'useWebSocket 须派发 cgui:session-peers');
  assert.ok(wsSrc.includes('providerFp: data.providerFp || null'), 'provider-change 须附带 detail.providerFp');

  const appSrc = readFileSync(root + 'client/src/App.jsx', 'utf8');
  assert.ok(appSrc.includes('data-testid="session-conflict-notice"'), 'App.jsx 须渲染 session-conflict-notice');
  assert.ok(appSrc.includes('data-testid="session-provider-mismatch-notice"'), 'App.jsx 须渲染 session-provider-mismatch-notice');
  assert.ok(appSrc.includes('sendSessionFocus('), 'App.jsx 须上报聚焦会话列表');
});

console.log(`\ncheck-r319-session-conflict-notice: 通过 ${passed} 项，失败 ${failed} 项`);
process.exit(failed ? 1 : 0);
