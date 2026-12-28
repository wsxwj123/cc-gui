#!/usr/bin/env node
// 白盒单测：r319-session-conflict-notice
// 全面覆盖：
// 1. client/src/utils/sessionNotices.js 的全部判定边界、无基线/分页前插防误报、有界存储淘汰、防原型污染与防明文密钥；
// 2. server/utils/provider-env.js 的 computeProviderFingerprint（本地 8788/8789/8798/8799 回环代理切换、
//    URL userinfo/?key 清洗不泄密、尾斜杠归一、不可解析 URL 摘要、UTF-8 BOM 一致性）；
// 3. useWebSocket.js 与 App.jsx 的核心接入、禁止忽略触发建档与干净草稿新建锚点。
// Run: node tests/unit/check-r319-session-conflict-notice.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
import {
  computeProviderFingerprint,
  hashProviderSecret,
  normalizeProviderBase,
} from '../../server/utils/provider-env.js';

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

async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err).split('\n').join('\n      ')}`);
  }
}

async function pickFreePort() {
  const forbidden = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
  for (let p = 6711; p <= 6739; p += 1) {
    if (forbidden.has(p)) continue;
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return p;
  }
  throw new Error('端口段 6711-6739 无可用端口');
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

check('isExternalSessionWrite: 无基线(prevCount<=0)与头部加载更早分页前插(prevLastId===nextLastId)绝不误报', () => {
  // 首屏首次装载（prevCount === 0）
  assert.equal(isExternalSessionWrite({
    isStreaming: false, lastSelfWriteAt: 0, now: 20_000, prevCount: 0, nextCount: 24, prevLastId: null, nextLastId: 'm24',
  }), false, 'prevCount === 0 无基线时不得误报外部写入');
  // 顶部「加载更早消息」头部前插：count 增长但尾部最新消息 ID 未变
  assert.equal(isExternalSessionWrite({
    isStreaming: false, lastSelfWriteAt: 0, now: 20_000, prevCount: 120, nextCount: 240, prevLastId: 'm240', nextLastId: 'm240',
  }), false, '分页前插(prevLastId === nextLastId)不得误报外部写入');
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
  // 数量增长且尾部更新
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

// ── 3. 有界持久化与防原型污染 ─────────────────────────────────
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
  writeDismissedProviderFp('sess-safe', null, mem);
  assert.equal(readDismissedProviderFp('sess-safe', mem), null);

  mem.setItem(SESSION_PROVIDER_STORAGE_KEY, '{corrupted-json');
  assert.equal(readSessionProviderRecord('sess-safe', mem), null);
  mem.setItem(DISMISSED_PROVIDER_STORAGE_KEY, '[]');
  assert.equal(readDismissedProviderFp('sess-safe', mem), null);
});

check('__proto__ / constructor / prototype 键名被安全拒绝且不污染 Object.prototype', () => {
  const mem = makeMemoryStorage();
  for (const badKey of ['__proto__', 'constructor', 'prototype']) {
    writeSessionProviderRecord(badKey, { fp: 'evil|111', label: 'Evil' }, mem);
    writeDismissedProviderFp(badKey, 'evil|111', mem);
    assert.equal(readSessionProviderRecord(badKey, mem), null, `${badKey} 不得被读出`);
    assert.equal(readDismissedProviderFp(badKey, mem), null, `${badKey} 不得被读出`);
  }
  assert.equal(({}).fp, undefined, 'Object.prototype 绝不可被污染');

  // 即使存储中已被外部注入 __proto__ JSON，读取也须剔除且返回 null
  mem.setItem(SESSION_PROVIDER_STORAGE_KEY, '{"__proto__":{"fp":"polluted|1","label":"x"},"ok":{"fp":"official|2","label":"OK"}}');
  assert.equal(readSessionProviderRecord('__proto__', mem), null);
  assert.equal(readSessionProviderRecord('ok', mem)?.fp, 'official|2');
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
    writeSessionProviderRecord('s-0', { fp: 'fp-0-refreshed', label: 'L-0' }, mem);
    writeDismissedProviderFp('d-0', 'fp-0-refreshed', mem);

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

// ── 4. 后端 computeProviderFingerprint 统一加固验证 ──────────
check('computeProviderFingerprint: 本地 openai-active / anthropic-active 环回代理切换指纹必变且不泄密', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r319-fp-proxy-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const oaPath = path.join(dir, 'openai-active.json');
    const anPath = path.join(dir, 'anthropic-active.json');

    // OpenAI 环回代理（settings.json 恒为 127.0.0.1:8788 + 占位 token）
    fs.writeFileSync(settingsPath, JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8788', ANTHROPIC_AUTH_TOKEN: 'sk-openai-proxy' },
    }));
    const keyA = 'sk-upstream-openai-secret-A';
    const keyB = 'sk-upstream-openai-secret-B';
    fs.writeFileSync(oaPath, JSON.stringify({
      providerId: 'oa-prov-1',
      baseURL: 'https://api.vendor-a.example/v1/',
      credHash: hashProviderSecret(keyA),
    }));
    const fpOa1 = computeProviderFingerprint({ settingsPath, openaiActivePath: oaPath, anthropicActivePath: anPath });
    assert.ok(fpOa1.length >= 8 && !fpOa1.includes(keyA), `OpenAI 代理指纹应有效且不含明文: ${fpOa1}`);

    // 切换到另一 OpenAI 上游（或换账号 key）-> 指纹必变
    fs.writeFileSync(oaPath, JSON.stringify({
      providerId: 'oa-prov-2',
      baseURL: 'https://api.vendor-b.example/v1',
      credHash: hashProviderSecret(keyB),
    }));
    const fpOa2 = computeProviderFingerprint({ settingsPath, openaiActivePath: oaPath, anthropicActivePath: anPath });
    assert.notEqual(fpOa2, fpOa1, '切换 OpenAI 本地代理上游后 providerFp 必须变化');
    assert.ok(!fpOa2.includes(keyB), 'OpenAI 代理指纹绝不得泄露明文密钥');

    // 切换到 Anthropic 透传代理（localhost:8789 / 8799）
    fs.rmSync(oaPath, { force: true });
    fs.writeFileSync(settingsPath, JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'http://localhost:8789', ANTHROPIC_AUTH_TOKEN: 'sk-cgui-anthropic-proxy' },
    }));
    const tok1 = 'sk-relay-token-1';
    const tok2 = 'sk-relay-token-2';
    fs.writeFileSync(anPath, JSON.stringify({
      providerId: 'an-relay-1',
      baseURL: 'https://relay.example/anthropic',
      credHash: hashProviderSecret(tok1),
    }));
    const fpAn1 = computeProviderFingerprint({ settingsPath, openaiActivePath: oaPath, anthropicActivePath: anPath });
    fs.writeFileSync(anPath, JSON.stringify({
      providerId: 'an-relay-1',
      baseURL: 'https://relay.example/anthropic',
      credHash: hashProviderSecret(tok2),
    }));
    const fpAn2 = computeProviderFingerprint({ settingsPath, openaiActivePath: oaPath, anthropicActivePath: anPath });
    assert.notEqual(fpAn1, fpAn2, 'Anthropic 本地代理更换上游 Token 后 providerFp 必须变化');
    assert.ok(!fpAn1.includes(tok1) && !fpAn2.includes(tok2), 'Anthropic 代理指纹绝不得泄露明文 Token');

    // 残留同一孤儿 marker 时，不同本地回环端口/路径仍须产出不同 providerFp，避免碰撞
    fs.writeFileSync(settingsPath, JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8789/alt', ANTHROPIC_AUTH_TOKEN: 'sk-cgui-anthropic-proxy' },
    }));
    const fpAnAlt = computeProviderFingerprint({ settingsPath, openaiActivePath: oaPath, anthropicActivePath: anPath });
    assert.notEqual(fpAnAlt, fpAn2, '不同本地回环端口或路径即使共享残留 marker 也必须产出不同 providerFp');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('computeProviderFingerprint: URL 含 userinfo/?key 不泄密、尾斜杠归一、非法 URL 走摘要且支持 UTF-8 BOM', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r319-fp-url-'));
  try {
    const noActive = path.join(dir, 'absent.json');
    const urlSecretUser = 'secret-user-name';
    const urlSecretPass = 'secret-pass-word';
    const urlQueryKey1 = 'sk-query-alpha-999';
    const urlQueryKey2 = 'sk-query-beta-888';

    const fpQ1 = computeProviderFingerprint({
      settingsRaw: { env: { ANTHROPIC_BASE_URL: `https://${urlSecretUser}:${urlSecretPass}@relay.example/v1/?key=${urlQueryKey1}#frag` } },
      openaiActivePath: noActive,
      anthropicActivePath: noActive,
    });
    const fpQ2 = computeProviderFingerprint({
      settingsRaw: { env: { ANTHROPIC_BASE_URL: `https://${urlSecretUser}:${urlSecretPass}@relay.example/v1?key=${urlQueryKey2}` } },
      openaiActivePath: noActive,
      anthropicActivePath: noActive,
    });
    for (const leaked of [urlSecretUser, urlSecretPass, urlQueryKey1, urlQueryKey2, '?key=', '#frag']) {
      assert.ok(!fpQ1.includes(leaked) && !fpQ2.includes(leaked), `providerFp 绝不得包含 URL 凭据或查询片段: ${leaked}`);
    }
    assert.ok(fpQ1.startsWith('https://relay.example/v1|'), `应规范化为干净 origin+path，实际=${fpQ1}`);
    assert.notEqual(fpQ1, fpQ2, 'URL 查询参数里的密钥变更必须导致指纹变化');

    // 尾斜杠归一
    const fpNoSlash = computeProviderFingerprint({
      settingsRaw: { env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: 'tok-x' } },
      openaiActivePath: noActive,
      anthropicActivePath: noActive,
    });
    const fpWithSlash = computeProviderFingerprint({
      settingsRaw: { env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic///', ANTHROPIC_AUTH_TOKEN: 'tok-x' } },
      openaiActivePath: noActive,
      anthropicActivePath: noActive,
    });
    assert.equal(fpNoSlash, fpWithSlash, '尾斜杠差异不得引起假切换');

    // 非法 URL 绝不回显原串
    const badRaw = 'not-a-valid-url-with-secret-token-xyz';
    const normBad = normalizeProviderBase(badRaw);
    assert.ok(normBad.base.startsWith('opaque:') && !normBad.base.includes('secret-token-xyz'));
    const fpBad = computeProviderFingerprint({
      settingsRaw: { env: { ANTHROPIC_BASE_URL: badRaw } },
      openaiActivePath: noActive,
      anthropicActivePath: noActive,
    });
    assert.ok(!fpBad.includes('secret-token-xyz'), '非法 URL 原串绝不得回显在 providerFp 中');

    // UTF-8 BOM 一致性
    const payload = JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: 'tok-bom-test' },
    });
    const plainFile = path.join(dir, 'plain.json');
    const bomFile = path.join(dir, 'bom.json');
    fs.writeFileSync(plainFile, payload, 'utf8');
    fs.writeFileSync(bomFile, `\uFEFF${payload}`, 'utf8');
    const fpPlain = computeProviderFingerprint({ settingsPath: plainFile, openaiActivePath: noActive, anthropicActivePath: noActive });
    const fpBom = computeProviderFingerprint({ settingsPath: bomFile, openaiActivePath: noActive, anthropicActivePath: noActive });
    assert.equal(fpBom, fpPlain, '带 UTF-8 BOM 与无 BOM 的 settings.json 必须产出完全一致的 providerFp');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 5. 前端接入、后端导入与 /api/health 运行态核验 ───────────
check('useWebSocket.js / App.jsx / server/index.js 具备完整接入与导入锚点', () => {
  const srvSrc = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');
  assert.match(srvSrc, /import\s*\{[^}]*\breadFileSync\b[^}]*\}\s*from\s*['"]fs['"]/, 'server/index.js 须导入 readFileSync');

  const wsSrc = fs.readFileSync(path.join(root, 'client', 'src', 'hooks', 'useWebSocket.js'), 'utf8');
  assert.ok(wsSrc.includes('export function sendSessionFocus('), 'useWebSocket 须导出 sendSessionFocus');
  assert.ok(wsSrc.includes("case 'session-peers':"), 'useWebSocket 须处理 session-peers 帧');
  assert.ok(wsSrc.includes('latestFocusSessionIds.includes(data.sessionId)'), '迟到 session-peers 帧须按当前聚焦列表过滤');
  assert.ok(wsSrc.includes("'cgui:session-peers'"), 'useWebSocket 须派发 cgui:session-peers');
  assert.ok(wsSrc.includes('providerFp: data.providerFp || null'), 'provider-change 须附带 detail.providerFp');
  assert.ok(wsSrc.includes('function clearSessionPeersCache('), 'useWebSocket 须定义 clearSessionPeersCache');
  assert.ok((wsSrc.match(/clearSessionPeersCache\(\)/g) || []).length >= 3, '断连/切前台重连/卸载三处均须调用 clearSessionPeersCache()');

  const appSrc = fs.readFileSync(path.join(root, 'client', 'src', 'App.jsx'), 'utf8');
  assert.ok(appSrc.includes('data-testid="session-conflict-notice"'), 'App.jsx 须渲染 session-conflict-notice');
  assert.ok(appSrc.includes('data-testid="session-provider-mismatch-notice"'), 'App.jsx 须渲染 session-provider-mismatch-notice');
  assert.ok(appSrc.includes('sendSessionFocus('), 'App.jsx 须上报聚焦会话列表');
  assert.ok(appSrc.includes('readDismissedProviderFp(sid) === currentProviderInfo.providerFp'), '自动建档须跳过已忽略指纹');

  const repairIdx = appSrc.indexOf("runHistoryOp(sessionId, 'repair-official-compat'");
  assert.ok(repairIdx >= 0);
  const repairSlice = appSrc.slice(Math.max(0, repairIdx - 120), repairIdx + 220);
  assert.ok(repairSlice.includes('markSessionSelfWrite(sessionId)'), 'repair-official-compat 前后须调用 markSessionSelfWrite');

  const postChatIdx = appSrc.indexOf('postChat: async (body, { signal } = {}) => {');
  assert.ok(postChatIdx >= 0);
  const postChatSlice = appSrc.slice(postChatIdx, postChatIdx + 420);
  assert.ok(postChatSlice.includes('markSessionSelfWrite(body.sessionId)'), 'backgroundDrain postChat 须调用 markSessionSelfWrite');

  const bannerIdx = appSrc.indexOf('data-testid="session-provider-mismatch-notice"');
  assert.ok(bannerIdx >= 0);
  const bannerSlice = appSrc.slice(bannerIdx, bannerIdx + 1600);
  assert.ok(!bannerSlice.includes('migrateSessionKey'), '提醒条「新建会话」绝不得调用 migrateSessionKey');
  assert.ok(bannerSlice.includes("firstPrompt: '新会话'"), '提醒条「新建会话」须按标准口径构造干净草稿');
  assert.ok(bannerSlice.includes('setPaneMessages(i, [], null)'), '提醒条「新建会话」须经 paneIndexNow() 清空窗格消息');
});

await checkAsync('运行态核查: server/index.js 启动后 GET /api/health 返回非空字符串 version', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r319-health-'));
  const port = await pickFreePort();
  const preload = path.join(root, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');
  const entry = path.join(root, 'server', 'index.js');
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_CODE_')) delete env[k];
  }
  for (const k of ['CLAUDE_CONFIG_DIR', 'CGUI_ENABLE_LOCAL_ROUTES', 'CGUI_WATCHDOG', 'CGUI_TAURI', 'CGUI_OPEN_BROWSER']) {
    delete env[k];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CU_TEST_HOME: home,
    PORT: String(port),
    HOST: '127.0.0.1',
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
  });
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, entry], {
    cwd: home,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let done = false;
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.once('exit', () => { done = true; });
  try {
    const deadline = Date.now() + 15000;
    while (!stdout.includes('server READY') && !done && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(stdout.includes('server READY'), `后端未就绪，stderr=${stderr}`);
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(typeof body.version, 'string', `GET /api/health 须返回字符串 version，实际=${JSON.stringify(body)}`);
    assert.ok(body.version.trim().length > 0, `GET /api/health version 不得为空，实际=${JSON.stringify(body)}`);
  } finally {
    if (!done) {
      try { child.kill('SIGTERM'); } catch {}
      const stopEnd = Date.now() + 3000;
      while (!done && Date.now() < stopEnd) await new Promise((r) => setTimeout(r, 40));
      if (!done) { try { child.kill('SIGKILL'); } catch {} }
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

console.log(`\ncheck-r319-session-conflict-notice: 通过 ${passed} 项，失败 ${failed} 项`);
process.exit(failed ? 1 : 0);
