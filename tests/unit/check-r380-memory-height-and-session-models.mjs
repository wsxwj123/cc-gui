#!/usr/bin/env node
// r380 白盒单元测试：
// 1. SettingsPanel / MemoryPanel / AgentsPanel 定高弹性布局与零裸视口单位守卫；
// 2. sessionProviderModel 纯函数：会话/草稿键匹配、全类型 Provider 模型目录解析、加载窗口防误杀；
// 3. resolveSelectorModel / buildChatRequestBody / buildBgChatRequest 与单会话独立 Provider 联动隔离。
// Run: node tests/unit/check-r380-memory-height-and-session-models.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUILTIN_OFFICIAL_ID,
  isSafePropertyKey,
  resolveEffectiveModelContextForSession,
  resolveProviderDescriptorById,
  resolveProviderOperationTarget,
  resolveSessionProviderBindingForPermKey,
} from '../../client/src/utils/sessionProviderModel.js';
import { resolveSelectorModel } from '../../client/src/utils/routing.js';
import { buildChatRequestBody } from '../../client/src/utils/chatRequest.js';
import { buildBgChatRequest } from '../../client/src/utils/backgroundDrain.js';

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
    console.log(`  ✗ ${name}\n      ${String(err?.message || err)}`);
  }
}

const RAW_PROVIDERS = {
  customProviders: [
    {
      id: 'prov-alpha',
      name: 'Provider Alpha',
      type: 'anthropic',
      baseURL: 'https://alpha.example.com',
      models: ['alpha-model-1', 'alpha-model-2'],
      defaultModel: 'alpha-model-1',
      isCurrent: true,
    },
    {
      id: 'prov-beta',
      name: 'Provider Beta',
      type: 'openai',
      baseURL: 'https://beta.example.com/v1',
      models: ['beta-model-x', 'beta-model-y', 'beta-model-x', ''],
      defaultModel: 'beta-model-x',
      isCurrent: false,
    },
  ],
  providers: [
    {
      id: BUILTIN_OFFICIAL_ID,
      name: 'Claude 官方',
      category: 'official',
      models: [],
      isCurrent: false,
    },
    {
      id: 'cc-claude-1',
      name: 'Imported Claude Relay',
      category: null,
      models: ['relay-m1', 'relay-m2'],
      isCurrent: false,
    },
  ],
  openaiProviders: [
    {
      id: 'cc-oai-1',
      name: 'Imported OpenAI',
      models: ['oai-m1', 'oai-m2', 'oai-m3'],
      isCurrent: false,
    },
  ],
};

function makeBaseStore(overrides = {}) {
  return {
    currentProvider: { providerHint: 'custom', protocol: 'anthropic', baseUrl: 'http://127.0.0.1:8789' },
    providerName: 'Provider Alpha',
    currentModel: 'alpha-model-1',
    availableModels: [
      { id: 'alpha-model-1', name: 'alpha-model-1' },
      { id: 'alpha-model-2', name: 'alpha-model-2' },
    ],
    customModels: [],
    providerEpoch: 0,
    modelBySession: {},
    context1mBySession: {},
    paneSessions: [],
    selectedSession: null,
    sessionProviderByKey: {},
    providerCatalogRaw: RAW_PROVIDERS,
    providerModelSelections: {},
    ...overrides,
  };
}

check('1. SettingsPanel #set-memory 与 #set-agents 使用 var(--app-h) 定高 flex 列容器且无裸 vh/vw/dvh', () => {
  const src = fs.readFileSync(path.join(root, 'client/src/components/SettingsPanel.jsx'), 'utf8');
  const memLine = src.split('\n').find((l) => l.includes('id="set-memory"'));
  const agentLine = src.split('\n').find((l) => l.includes('id="set-agents"'));
  assert.ok(memLine, '未找到 #set-memory');
  assert.ok(agentLine, '未找到 #set-agents');
  for (const [label, line] of [['#set-memory', memLine], ['#set-agents', agentLine]]) {
    assert.ok(line.includes('var(--app-h'), `${label} 必须基于 var(--app-h) 声明高度`);
    assert.ok(/h-\[clamp\(/.test(line), `${label} 必须使用明确 clamp 高度而非仅 min-h`);
    assert.ok(line.includes('flex flex-col'), `${label} 必须声明 flex flex-col`);
    assert.equal(/\b\d+(?:\.\d+)?(?:vw|vh|dvh)\b/.test(line), false, `${label} 严禁裸视口单位`);
  }
});

check('2. MemoryPanel 与 AgentsPanel 根节点与编辑区维持 flex-1 min-h-0 弹性撑满链', () => {
  const memSrc = fs.readFileSync(path.join(root, 'client/src/components/MemoryPanel.jsx'), 'utf8');
  const agentSrc = fs.readFileSync(path.join(root, 'client/src/components/AgentsPanel.jsx'), 'utf8');
  assert.ok(memSrc.includes('className="flex-1 min-h-0 h-full flex flex-col"'), 'MemoryPanel 根节点需 flex-1 min-h-0 h-full flex flex-col');
  assert.equal((memSrc.match(/<textarea[\s\S]*?flex-1 min-h-0/g) || []).length >= 2, true, 'MemoryPanel 两处编辑器 textarea 均须保持 flex-1 min-h-0');
  assert.ok(agentSrc.includes('className="flex-1 min-h-0 h-full flex flex-col"'), 'AgentsPanel 根节点需 flex-1 min-h-0 h-full flex flex-col');
  assert.ok(agentSrc.includes('className="flex-1 min-w-0 min-h-0 flex flex-col"'), 'AgentsPanel 右侧编辑区需含 min-h-0');
  assert.ok(agentSrc.includes('className="flex-1 min-h-0 bg-canvas-warm'), 'AgentsPanel textarea 需含 flex-1 min-h-0');
  assert.equal(/\b\d+(?:\.\d+)?(?:vw|vh|dvh)\b/.test(memSrc), false, 'MemoryPanel 不得出现裸视口单位');
  assert.equal(/\b\d+(?:\.\d+)?(?:vw|vh|dvh)\b/.test(agentSrc), false, 'AgentsPanel 不得出现裸视口单位');
});

check('3. resolveSessionProviderBindingForPermKey 精准匹配真会话/草稿/支线草稿并过滤非 session 态与原型键', () => {
  const betaEntry = { mode: 'session', binding: { providerId: 'prov-beta', model: null }, effective: { providerId: 'prov-beta', name: 'Provider Beta', model: 'beta-model-x', available: true } };
  const globalEntry = { mode: 'global', binding: null, effective: { providerId: 'prov-alpha', name: 'Provider Alpha', model: 'alpha-model-1', available: true } };
  const s = makeBaseStore({
    paneSessions: [{ draft: true, projectHash: 'proj1', draftId: 'd170000-1' }],
    sessionProviderByKey: {
      'session:sid-b': betaEntry,
      'session:sid-g': globalEntry,
      'draft:d170000-1': betaEntry,
      'draft:sb-42': betaEntry,
      'draft:custom-uuid-9': betaEntry,
    },
  });

  assert.equal(resolveSessionProviderBindingForPermKey(s, 'sid-b'), betaEntry);
  assert.equal(resolveSessionProviderBindingForPermKey(s, 'sid-g'), null);
  assert.equal(resolveSessionProviderBindingForPermKey(s, 'sid-missing'), null);
  assert.equal(resolveSessionProviderBindingForPermKey(s, 'toString'), null);
  assert.equal(resolveSessionProviderBindingForPermKey(s, 'draft-proj1-d170000-1'), betaEntry);
  assert.equal(resolveSessionProviderBindingForPermKey({ ...s, paneSessions: [] }, 'draft-proj1-d170000-1'), betaEntry);
  assert.equal(resolveSessionProviderBindingForPermKey(s, 'sb-draft:sb-42'), betaEntry);
  assert.equal(resolveSessionProviderBindingForPermKey({ ...s, paneSessions: [] }, 'draft-proj1-custom-uuid-9'), betaEntry);
});

check('4. resolveProviderDescriptorById 覆盖 custom / official / claude / openai / selections / 未加载窗口', () => {
  const beta = resolveProviderDescriptorById(RAW_PROVIDERS, 'prov-beta', {});
  assert.equal(beta.found, true);
  assert.equal(beta.officialAnthropic, false);
  assert.equal(beta.protocol, 'openai');
  assert.equal(beta.providerName, 'Provider Beta');
  assert.equal(beta.defaultModel, 'beta-model-x');
  assert.deepEqual(beta.availableModels.map((m) => m.id), ['beta-model-x', 'beta-model-y']);

  const official = resolveProviderDescriptorById(RAW_PROVIDERS, BUILTIN_OFFICIAL_ID, {}, { globalProviderHint: 'custom' });
  assert.equal(official.found, true);
  assert.equal(official.officialAnthropic, true);
  assert.equal(official.providerName, 'Anthropic');
  assert.ok(official.availableModels.some((m) => m.id === 'sonnet' && m.source === 'cli-alias'));
  assert.ok(official.availableModels.some((m) => m.id === 'claude-sonnet-4-6'));

  const oaiWithSel = resolveProviderDescriptorById(RAW_PROVIDERS, 'cc-oai-1', { 'cc-oai-1': ['oai-m2'] });
  assert.equal(oaiWithSel.hasSelection, true);
  assert.deepEqual(oaiWithSel.availableModels.map((m) => m.id), ['oai-m2']);

  const claudeImport = resolveProviderDescriptorById(RAW_PROVIDERS, 'cc-claude-1', {});
  assert.equal(claudeImport.found, true);
  assert.equal(claudeImport.officialAnthropic, false);
  assert.deepEqual(claudeImport.availableModels.map((m) => m.id), ['relay-m1', 'relay-m2']);

  const loadingFallback = resolveProviderDescriptorById(null, 'prov-beta', {}, {
    bindingState: {
      mode: 'session',
      binding: { providerId: 'prov-beta', model: null },
      effective: { providerId: 'prov-beta', name: 'Provider Beta', model: 'beta-model-x', available: true },
    },
  });
  assert.equal(loadingFallback.found, false);
  assert.equal(loadingFallback.catalogLoaded, false);
  assert.deepEqual(loadingFallback.availableModels.map((m) => m.id), ['beta-model-x']);
  assert.equal(loadingFallback.defaultModel, 'beta-model-x');
});

check('5. 分屏独立绑定会话：resolveSelectorModel 不被全局白名单误杀，且拦下旧全局残留模型', () => {
  const betaEntry = {
    mode: 'session',
    binding: { providerId: 'prov-beta', model: null },
    effective: { providerId: 'prov-beta', name: 'Provider Beta', model: 'beta-model-x', available: true },
  };
  const s = makeBaseStore({
    sessionProviderByKey: { 'session:sid-beta': betaEntry },
    modelBySession: { 'sid-beta': 'beta-model-y', 'sid-alpha': 'alpha-model-2' },
    paneSessions: [
      { sessionId: 'sid-alpha', model: 'alpha-model-1' },
      { sessionId: 'sid-beta', model: 'alpha-model-1' },
    ],
  });

  // 独立绑定会话选中的 beta-model-y 放行，不被全局 Alpha 白名单误杀
  assert.equal(resolveSelectorModel(s, 'sid-beta'), 'beta-model-y');
  // 跟随全局的会话继续用 Alpha
  assert.equal(resolveSelectorModel(s, 'sid-alpha'), 'alpha-model-2');

  // 独立绑定会话若残留旧全局 pin 或旧全局元数据，应被 Beta 白名单拦截并落到 Beta 默认模型
  const sStale = makeBaseStore({
    sessionProviderByKey: { 'session:sid-beta': betaEntry },
    modelBySession: { 'sid-beta': 'alpha-model-2' },
    paneSessions: [{ sessionId: 'sid-beta', model: 'alpha-model-1' }],
  });
  assert.equal(resolveSelectorModel(sStale, 'sid-beta'), 'beta-model-x');

  // 开机/加载窗口（providerCatalogRaw 尚未返回）不得误杀已 pin 的 beta-model-y
  const sBooting = makeBaseStore({
    providerCatalogRaw: null,
    sessionProviderByKey: { 'session:sid-beta': betaEntry },
    modelBySession: { 'sid-beta': 'beta-model-y' },
    paneSessions: [{ sessionId: 'sid-beta', model: 'alpha-model-1' }],
  });
  assert.equal(resolveSelectorModel(sBooting, 'sid-beta'), 'beta-model-y');
  // 加载窗口无 pin 时落到 effective.model，不被未校验的旧全局元数据 alpha-model-1 盖过
  assert.equal(resolveSelectorModel({ ...sBooting, modelBySession: {} }, 'sid-beta'), 'beta-model-x');

  // 切回跟随全局后，残留的 beta-model-y 被全局 Alpha 白名单拦截并回落 alpha-model-1
  const sReverted = makeBaseStore({
    sessionProviderByKey: { 'session:sid-beta': { mode: 'global', binding: null, effective: { providerId: 'prov-alpha', model: 'alpha-model-1' } } },
    modelBySession: { 'sid-beta': 'beta-model-y' },
  });
  assert.equal(resolveSelectorModel(sReverted, 'sid-beta'), 'alpha-model-1');
});

check('6. 发送路径（buildChatRequestBody + buildBgChatRequest）精准携带独立绑定会话所选模型', () => {
  const betaEntry = {
    mode: 'session',
    binding: { providerId: 'prov-beta', model: null },
    effective: { providerId: 'prov-beta', name: 'Provider Beta', model: 'beta-model-x', available: true },
  };
  const s = makeBaseStore({
    sessionProviderByKey: { 'session:sid-beta': betaEntry },
    modelBySession: { 'sid-beta': 'beta-model-y' },
  });

  const effBeta = resolveEffectiveModelContextForSession(s, 'sid-beta');
  const reqBeta = buildChatRequestBody({
    prompt: 'hello',
    sessionId: 'sid-beta',
    cwd: '/tmp/ws',
    modelPin: s.modelBySession['sid-beta'],
    histModel: 'alpha-model-1',
    globalModel: effBeta.fallbackModel,
    availableModels: effBeta.guardAvailableModels,
    customModels: s.customModels,
    officialAnthropic: effBeta.officialAnthropic,
  });
  assert.equal(reqBeta.body.model, 'beta-model-y');

  const bgBeta = buildBgChatRequest({
    key: 'sid-beta',
    item: { text: 'bg hello', owner: { cwd: '/tmp/ws', histMsg: { model: 'alpha-model-1' } } },
    state: s,
    items: [],
  });
  assert.equal(bgBeta.body.model, 'beta-model-y');

  // 另一未绑定会话同步走全局 Alpha，不受 Beta 影响
  const effAlpha = resolveEffectiveModelContextForSession(s, 'sid-alpha');
  const reqAlpha = buildChatRequestBody({
    prompt: 'hello alpha',
    sessionId: 'sid-alpha',
    cwd: '/tmp/ws',
    modelPin: undefined,
    histModel: null,
    globalModel: effAlpha.fallbackModel,
    availableModels: effAlpha.guardAvailableModels,
    customModels: s.customModels,
    officialAnthropic: effAlpha.officialAnthropic,
  });
  assert.equal(reqAlpha.body.model, 'alpha-model-1');
});

check('7. 全局第三方时，独立绑定官方 builtin-official 的会话放行 claude-* 与 [1m]', () => {
  const officialEntry = {
    mode: 'session',
    binding: { providerId: BUILTIN_OFFICIAL_ID, model: null },
    effective: { providerId: BUILTIN_OFFICIAL_ID, name: 'Claude 官方', model: null, available: true },
  };
  const s = makeBaseStore({
    sessionProviderByKey: { 'session:sid-off': officialEntry },
    modelBySession: { 'sid-off': 'claude-opus-4-6' },
    context1mBySession: { 'sid-off': true },
  });
  assert.equal(resolveSelectorModel(s, 'sid-off'), 'claude-opus-4-6[1m]');
  const eff = resolveEffectiveModelContextForSession(s, 'sid-off');
  assert.equal(eff.officialAnthropic, true);
  assert.equal(eff.providerName, 'Anthropic');
});

check('8. [R1-重要1] 全局 customModels 绝不串入独立绑定会话，未绑定会话仍正常放行', () => {
  const betaEntry = {
    mode: 'session',
    binding: { providerId: 'prov-beta', model: null },
    effective: { providerId: 'prov-beta', name: 'Provider Beta', model: 'beta-model-x', available: true },
  };
  const s = makeBaseStore({
    customModels: ['global-custom-only'],
    sessionProviderByKey: { 'session:sid-beta': betaEntry },
    modelBySession: {
      'sid-beta': 'global-custom-only',
      'sid-alpha': 'global-custom-only',
    },
  });
  // 独立绑定会话不得放行全局 customModels，应拦截并回落 Beta 默认模型
  assert.equal(resolveSelectorModel(s, 'sid-beta'), 'beta-model-x');
  const bgBeta = buildBgChatRequest({
    key: 'sid-beta',
    item: { text: 'hi', owner: { cwd: '/tmp/ws' } },
    state: s,
    items: [],
  });
  assert.equal(bgBeta.body.model, 'beta-model-x');

  // 跟随全局的会话照常放行全局 customModels
  assert.equal(resolveSelectorModel(s, 'sid-alpha'), 'global-custom-only');
  const bgAlpha = buildBgChatRequest({
    key: 'sid-alpha',
    item: { text: 'hi', owner: { cwd: '/tmp/ws' } },
    state: s,
    items: [],
  });
  assert.equal(bgAlpha.body.model, 'global-custom-only');

  const selectorsSrc = fs.readFileSync(path.join(root, 'client/src/components/SessionSelectors.jsx'), 'utf8');
  assert.ok(selectorsSrc.includes('const safeCustomModels = isSessionBound ? EMPTY_ARRAY : sanitizeCustomModels(customModels);'));
  const appSrc = fs.readFileSync(path.join(root, 'client/src/App.jsx'), 'utf8');
  assert.ok(appSrc.includes('customModels: effectiveModelCtx.isSessionBound ? EMPTY_ARRAY : guardCustom'));
  assert.ok(appSrc.includes('customModels: _effSend.isSessionBound ? EMPTY_ARRAY : _stM.customModels'));
});

check('9. [R1-重要2] 发送链路透传单会话 providerHint，避免 autoAuditStatus 未就绪时 gateThirdPartyAuto 误判', () => {
  // 场景 A：全局为官方 Anthropic、autoAuditStatus 尚未加载，但会话独立绑定第三方 Beta → auto 必须降级为 default
  const betaEntry = {
    mode: 'session',
    binding: { providerId: 'prov-beta', model: null },
    effective: { providerId: 'prov-beta', name: 'Provider Beta', model: 'beta-model-x', available: true },
  };
  const sGlobalOfficial = makeBaseStore({
    currentProvider: { providerHint: 'anthropic', protocol: 'anthropic', baseUrl: '' },
    autoAuditStatus: null,
    permissionModeBySession: { 'sid-beta': 'auto', 'sid-global': 'auto' },
    sessionProviderByKey: { 'session:sid-beta': betaEntry },
  });
  const bgBeta = buildBgChatRequest({
    key: 'sid-beta',
    item: { text: 'run', owner: { cwd: '/tmp/ws' } },
    state: sGlobalOfficial,
    items: [],
  });
  assert.equal(bgBeta.autoDowngraded, true);
  assert.equal(bgBeta.body.permissionMode, 'default');

  const bgGlobal = buildBgChatRequest({
    key: 'sid-global',
    item: { text: 'run', owner: { cwd: '/tmp/ws' } },
    state: sGlobalOfficial,
    items: [],
  });
  assert.equal(bgGlobal.autoDowngraded, false);
  assert.equal(bgGlobal.body.permissionMode, 'auto');

  // 场景 B：全局为第三方、autoAuditStatus 尚未加载，但会话独立绑定官方 builtin-official → auto 不降级
  const officialEntry = {
    mode: 'session',
    binding: { providerId: BUILTIN_OFFICIAL_ID, model: null },
    effective: { providerId: BUILTIN_OFFICIAL_ID, name: 'Claude 官方', model: null, available: true },
  };
  const sGlobalThird = makeBaseStore({
    currentProvider: { providerHint: 'custom', protocol: 'anthropic', baseUrl: 'http://127.0.0.1:8789' },
    autoAuditStatus: null,
    permissionModeBySession: { 'sid-off': 'auto' },
    sessionProviderByKey: { 'session:sid-off': officialEntry },
  });
  const bgOff = buildBgChatRequest({
    key: 'sid-off',
    item: { text: 'run', owner: { cwd: '/tmp/ws' } },
    state: sGlobalThird,
    items: [],
  });
  assert.equal(bgOff.autoDowngraded, false);
  assert.equal(bgOff.body.permissionMode, 'auto');

  const appSrc = fs.readFileSync(path.join(root, 'client/src/App.jsx'), 'utf8');
  assert.ok(appSrc.includes('gateThirdPartyAuto(permissionMode, _stAuto.autoAuditStatus, _sendProviderHint)'));
  assert.ok(appSrc.includes('providerHint: _sendProviderHint,'));
});

check('10. [R1-重要3] 独立绑定会话 fallbackModel 为空时不泄漏全局 currentModel', () => {
  const emptyProvRaw = {
    ...RAW_PROVIDERS,
    customProviders: [
      ...RAW_PROVIDERS.customProviders,
      { id: 'prov-empty', name: 'Empty Provider', type: 'anthropic', baseURL: 'https://empty.example.com', models: [], defaultModel: '' },
    ],
  };
  const emptyEntry = {
    mode: 'session',
    binding: { providerId: 'prov-empty', model: null },
    effective: { providerId: 'prov-empty', name: 'Empty Provider', model: null, available: true },
  };
  const s = makeBaseStore({
    providerCatalogRaw: emptyProvRaw,
    sessionProviderByKey: { 'session:sid-empty': emptyEntry },
    modelBySession: {},
  });
  assert.equal(resolveSelectorModel(s, 'sid-empty'), '');
});

check('11. [R1-重要4/建议1] 原型保留键拦截与 draft- 最长后缀匹配防跨草稿串扰', () => {
  assert.equal(isSafePropertyKey('__proto__'), false);
  assert.equal(isSafePropertyKey('constructor'), false);
  assert.equal(isSafePropertyKey('prototype'), false);
  assert.equal(isSafePropertyKey('prov-beta'), true);

  // 原型保留键作为 providerId / selectionKey 时，不得读到原型链方法或触发异常
  const protoRaw = {
    customProviders: [],
    providers: [{ id: 'constructor', name: 'Bad', category: null, models: ['m-safe'] }],
    openaiProviders: [{ id: 'prototype', name: 'BadOAI', models: ['oai-safe'] }],
  };
  const d1 = resolveProviderDescriptorById(protoRaw, 'constructor', {});
  assert.equal(d1.hasSelection, false);
  assert.deepEqual(d1.availableModels.map((m) => m.id), ['m-safe']);
  const d2 = resolveProviderDescriptorById(protoRaw, 'prototype', {});
  assert.equal(d2.hasSelection, false);
  assert.deepEqual(d2.availableModels.map((m) => m.id), ['oai-safe']);

  // 短后缀 draft:1 先于长后缀 draft:abc-1 插入，查询 draft-proj1-abc-1 必须命中更长的 draft:abc-1
  const shortEntry = { mode: 'session', binding: { providerId: 'prov-alpha', model: null }, effective: { providerId: 'prov-alpha', name: 'Alpha', model: 'alpha-model-1', available: true } };
  const longEntry = { mode: 'session', binding: { providerId: 'prov-beta', model: null }, effective: { providerId: 'prov-beta', name: 'Beta', model: 'beta-model-x', available: true } };
  const s = makeBaseStore({
    paneSessions: [],
    selectedSession: null,
    sessionProviderByKey: {
      'draft:1': shortEntry,
      'draft:abc-1': longEntry,
    },
  });
  assert.equal(resolveSessionProviderBindingForPermKey(s, 'draft-proj1-abc-1'), longEntry);
  assert.equal(resolveSessionProviderBindingForPermKey(s, 'draft-proj1-1'), shortEntry);

  const selectorsSrc = fs.readFileSync(path.join(root, 'client/src/components/SessionSelectors.jsx'), 'utf8');
  assert.ok(selectorsSrc.includes('if (!isSafePropertyKey(prov.selectionKey))'));
});

check('12. [R1-重要5/建议2/建议3] 绑定失效显式拦截绝不放行旧残留 + 缓存键隔离 + 空默认切入清理旧 pin', () => {
  // 形态 A：目录已加载但绑定的服务商已被删除（catalogLoaded === true && found === false）
  const deletedEntry = {
    mode: 'session',
    binding: { providerId: 'prov-deleted', model: null },
    effective: { providerId: 'prov-deleted', name: 'Deleted Provider', model: 'deleted-m1', available: true },
  };
  const sDeleted = makeBaseStore({
    sessionProviderByKey: { 'session:sid-del': deletedEntry },
    modelBySession: { 'sid-del': 'alpha-model-1' },
    paneSessions: [{ sessionId: 'sid-del', model: 'alpha-model-1' }],
  });
  const effDel = resolveEffectiveModelContextForSession(sDeleted, 'sid-del');
  assert.equal(effDel.bindingUnavailable, true);
  assert.deepEqual(effDel.availableModels, []);
  assert.equal(effDel.fallbackModel, '');
  assert.equal(resolveSelectorModel(sDeleted, 'sid-del'), '');
  const bgDel = buildBgChatRequest({
    key: 'sid-del',
    item: { text: 'hello', owner: { cwd: '/tmp/ws', histMsg: { model: 'alpha-model-1' } } },
    state: sDeleted,
    items: [],
  });
  assert.equal(bgDel.body.model, null);

  // 形态 B：服务端明确返回 effective.available === false（即使目录尚未加载）
  const unavailableEntry = {
    mode: 'session',
    binding: { providerId: 'prov-beta', model: null },
    effective: { providerId: 'prov-beta', name: 'Provider Beta', model: 'beta-model-x', available: false },
  };
  const sUnavail = makeBaseStore({
    providerCatalogRaw: null,
    sessionProviderByKey: { 'session:sid-unavail': unavailableEntry },
    modelBySession: { 'sid-unavail': 'alpha-model-1' },
  });
  assert.equal(resolveEffectiveModelContextForSession(sUnavail, 'sid-unavail').bindingUnavailable, true);
  assert.equal(resolveSelectorModel(sUnavail, 'sid-unavail'), '');
  assert.equal(buildBgChatRequest({
    key: 'sid-unavail',
    item: { text: 'hello', owner: { cwd: '/tmp/ws' } },
    state: sUnavail,
    items: [],
  }).body.model, null);

  // 建议 2 & 3 源码守卫
  const selectorsSrc = fs.readFileSync(path.join(root, 'client/src/components/SessionSelectors.jsx'), 'utf8');
  assert.ok(selectorsSrc.includes('const fetchedCacheKey = isSessionBound'));
  const provSelSrc = fs.readFileSync(path.join(root, 'client/src/components/SessionProviderSelector.jsx'), 'utf8');
  assert.ok(provSelSrc.includes('else if (!nextModel && curPin && !inNewProvider(curPin))'));
});

check('13. [R2-重要1] ModelSelector 在独立绑定失效或空默认模型下保持可见触发器与明确占位文案', () => {
  const selectorsSrc = fs.readFileSync(path.join(root, 'client/src/components/SessionSelectors.jsx'), 'utf8');
  assert.ok(
    selectorsSrc.includes('if (!currentModel && !isSessionBound) return null;'),
    'ModelSelector 不得在 isSessionBound 且 currentModel 为空时返回 null 隐藏整按钮',
  );
  assert.equal(
    selectorsSrc.includes('if (!currentModel) return null;'),
    false,
    '不得保留无条件 if (!currentModel) return null',
  );
  assert.ok(selectorsSrc.includes("bindingUnavailable ? '绑定不可用' : '未选择模型'"), '失效态与空默认态须有明确占位文案');
  assert.ok(selectorsSrc.includes('disabled={fetching || boundFetchBlocked}'), '绑定态不可用/缺 curProv 时须禁用拉取按钮');
  assert.ok(selectorsSrc.includes('disabled={bindingUnavailable}'), '绑定失效态须禁用自定义模型输入框防错误写入');
  assert.ok(selectorsSrc.includes('if (bindingUnavailable) return;'), 'handleCustomSubmit 须拦截失效绑定写入');
});

check('14. [R2-重要2] 绑定态拉取与写回严禁回退全局 _modelCatalogState.curProv（运行时纯函数 + 源码接线）', () => {
  const globalProv = { kind: 'custom', id: 'prov-alpha', name: 'Provider Alpha', models: ['alpha-model-1'] };
  const boundProv = { kind: 'custom', id: 'prov-beta', name: 'Provider Beta', models: ['beta-model-x'] };

  // 独立绑定态且 curProv 为空 → 拒绝并绝不回退 globalProv
  const rMissing = resolveProviderOperationTarget({ curProv: null, globalCurProv: globalProv, isSessionBound: true, bindingUnavailable: false });
  assert.equal(rMissing.blocked, true);
  assert.equal(rMissing.prov, null);
  assert.ok(rMissing.reason.includes('禁止操作全局服务商'));

  // 独立绑定态且 bindingUnavailable 为真（即便传了旧 curProv）→ 拒绝
  const rUnavail = resolveProviderOperationTarget({ curProv: boundProv, globalCurProv: globalProv, isSessionBound: true, bindingUnavailable: true });
  assert.equal(rUnavail.blocked, true);
  assert.equal(rUnavail.prov, null);

  // 显式 allowGlobalFallback: false 且缺 curProv → 拒绝
  const rNoFallback = resolveProviderOperationTarget({ curProv: null, globalCurProv: globalProv, allowGlobalFallback: false });
  assert.equal(rNoFallback.blocked, true);
  assert.equal(rNoFallback.prov, null);

  // 独立绑定态且 curProv 有效 → 精准返回本会话 boundProv
  const rBoundOk = resolveProviderOperationTarget({ curProv: boundProv, globalCurProv: globalProv, isSessionBound: true, bindingUnavailable: false });
  assert.equal(rBoundOk.blocked, false);
  assert.equal(rBoundOk.prov, boundProv);

  // 非绑定态缺 curProv → 正常回退 globalProv
  const rGlobalOk = resolveProviderOperationTarget({ curProv: null, globalCurProv: globalProv, isSessionBound: false, bindingUnavailable: false });
  assert.equal(rGlobalOk.blocked, false);
  assert.equal(rGlobalOk.prov, globalProv);

  // 核查 SessionSelectors.jsx 与 App.jsx MobileModelPage 接线
  const selectorsSrc = fs.readFileSync(path.join(root, 'client/src/components/SessionSelectors.jsx'), 'utf8');
  assert.equal((selectorsSrc.match(/resolveProviderOperationTarget\(/g) || []).length >= 2, true, 'fetch 与 save 两处均须走 resolveProviderOperationTarget');
  assert.ok(selectorsSrc.includes('savePickedProviderModels({ curProv, candidates, ids, isSessionBound, bindingUnavailable })'));
  const appSrc = fs.readFileSync(path.join(root, 'client/src/App.jsx'), 'utf8');
  assert.ok(appSrc.includes('disabled={fetching || isMobileRestricted || boundFetchBlocked}'), 'MobileModelPage 须在 boundFetchBlocked 时禁用拉取');
  assert.ok(appSrc.includes('savePickedProviderModels({ curProv, candidates, ids, isSessionBound, bindingUnavailable })'), 'MobileModelPage 保存须传 isSessionBound/bindingUnavailable');
});

check('15. [R2-建议1] sessionStore.js clearModelFor 与 setFetchedModels 拦截原型保留键', () => {
  const storeSrc = fs.readFileSync(path.join(root, 'client/src/stores/sessionStore.js'), 'utf8');
  assert.ok(storeSrc.includes('clearModelFor: (key) => {\n    if (!key || isDangerousObjectKey(key)) return;'), 'clearModelFor 须经 isDangerousObjectKey 守卫');
  assert.ok(storeSrc.includes('setFetchedModels: (provider, models) => {\n    if (!provider || isDangerousObjectKey(provider)) return;'), 'setFetchedModels 须经 isDangerousObjectKey 守卫');
});

console.log(`\ncheck-r380-memory-height-and-session-models: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
