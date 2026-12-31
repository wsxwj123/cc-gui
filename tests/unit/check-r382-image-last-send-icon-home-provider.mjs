// r382 白盒单元测试：生图记住上次服务商、窄窗发送钮纯图标、首页新建会话选择独立 Provider。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOME_DRAFT_BINDING_KEY,
  resolveSessionProviderBindingForPermKey,
} from '../../client/src/utils/sessionProviderModel.js';
import { HOME_DRAFT_KEY } from '../../client/src/utils/steerQueue.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('check-r382-image-last-send-icon-home-provider');

check('1. sessionProviderModel: HOME_DRAFT_KEY 映射至 HOME_DRAFT_BINDING_KEY 且防御原型键与非绑定态', () => {
  assert.equal(HOME_DRAFT_BINDING_KEY, 'home-draft');
  assert.equal(resolveSessionProviderBindingForPermKey({ sessionProviderByKey: {} }, HOME_DRAFT_KEY), null);
  assert.equal(
    resolveSessionProviderBindingForPermKey({
      sessionProviderByKey: { [HOME_DRAFT_BINDING_KEY]: { mode: 'global', binding: null } },
    }, HOME_DRAFT_KEY),
    null,
  );
  const bound = {
    mode: 'session',
    binding: { providerId: 'prov-beta' },
    effective: { providerId: 'prov-beta', name: 'Beta', model: 'beta-m1', available: true },
  };
  assert.deepEqual(
    resolveSessionProviderBindingForPermKey({
      sessionProviderByKey: { [HOME_DRAFT_BINDING_KEY]: bound },
    }, HOME_DRAFT_KEY),
    bound,
  );
  const protoStore = { sessionProviderByKey: Object.create(Object.prototype) };
  assert.equal(resolveSessionProviderBindingForPermKey(protoStore, 'constructor'), null);
});

check('2. ImagePanel: 记忆 key、优先序（显式 > 手选/记忆 > 历史 > 首项）与冷启动竞态兜底', () => {
  const src = read('client/src/components/ImagePanel.jsx');
  assert.ok(src.includes("const LAST_PROVIDER_KEY = 'cgui-image-last-provider-id';"));
  assert.ok(src.includes('function readLastProviderId()'));
  assert.ok(src.includes('function writeLastProviderId(id)'));
  assert.ok(src.includes('function pickDefaultProviderId('));
  assert.ok(src.includes('userPickedProviderRef.current = true;'));
  assert.ok(src.includes('writeLastProviderId(nextId);'));
  assert.ok(src.includes('writeLastProviderId(submitProviderId);'));
  // 冷启动 history 晚到时若无有效 localStorage 记忆且未手选，允许按历史补切
  assert.ok(src.includes('if (!hasValidLast)') && src.includes('histProvId'));
  // 动态执行 pickDefaultProviderId 校验优先序与删除回落
  const fnMatch = src.match(/const LAST_PROVIDER_KEY[\s\S]*?function pickDefaultProviderId[\s\S]*?\n\}[\t ]*(?:\r?\n|$)/);
  assert.ok(fnMatch, '应可提取 pickDefaultProviderId 实现');
  const storeMap = new Map();
  const fakeLs = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k),
  };
  const evalPick = new Function('localStorage', `${fnMatch[0]}; return { readLastProviderId, writeLastProviderId, pickDefaultProviderId };`);
  const { writeLastProviderId, pickDefaultProviderId } = evalPick(fakeLs);
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  assert.equal(pickDefaultProviderId(list, {}), 'a', '无记忆无历史回落首项');
  assert.equal(pickDefaultProviderId(list, { historyList: [{ providerId: 'b' }] }), 'b', '无记忆回退最近历史');
  assert.equal(pickDefaultProviderId(list, { currentId: 'a', userPicked: false, historyList: [{ providerId: 'b' }] }), 'b', '首屏未手选的 list[0] 不挡住晚到 history');
  writeLastProviderId('c');
  assert.equal(pickDefaultProviderId(list, { historyList: [{ providerId: 'b' }] }), 'c', 'localStorage 记忆优先于历史');
  assert.equal(pickDefaultProviderId(list, { currentId: 'b', userPicked: true, historyList: [{ providerId: 'a' }] }), 'b', '用户手选优先于记忆与历史');
  assert.equal(pickDefaultProviderId(list, { preferId: 'a', currentId: 'b', userPicked: true }), 'a', '显式 preferId 最高优先');
  writeLastProviderId('deleted-id');
  assert.equal(pickDefaultProviderId(list, { historyList: [{ providerId: 'deleted-hist' }] }), 'a', '记忆与历史均已删除时回落首项');
});

check('3. index.css: 首页 <560px 纯图标、>=560px 恢复文字；会话窄窗 send-btn/stop-btn 均纯图标收紧；无裸 vh/vw/dvh', () => {
  const css = read('client/src/index.css');
  const idx380 = css.indexOf('@container cgui-composer-shell (min-width: 380px)');
  const idx560 = css.indexOf('@container cgui-composer-shell (min-width: 560px)');
  assert.ok(idx380 > 0 && idx560 > idx380, '须存在 380px 与 560px 两段首页容器查询');
  const block380 = css.slice(idx380, idx560);
  const block560 = css.slice(idx560, css.indexOf('/* === 会话页', idx560));
  assert.ok(!block380.includes('[data-testid="home-send"] .cgui-action-label'), '380px 档不得提前恢复 home-send 文字');
  assert.ok(block560.includes('[data-testid="home-send"] .cgui-action-label') && block560.includes('display: inline'), '560px 档须恢复 home-send 文字');
  assert.ok(css.includes('[data-cgui="composer"][data-composer-narrow="1"] .cgui-composer-tools [data-cgui="send-btn"]'), '会话窄窗格须收紧 send-btn');
  assert.ok(css.includes('[data-cgui="composer"][data-composer-narrow="1"] .cgui-composer-tools [data-cgui="stop-btn"]'), '会话窄窗格须收紧 stop-btn');
  const r382Slice = block380 + block560;
  assert.ok(!/\b\d+(?:\.\d+)?(?:vh|vw|dvh)\b/.test(r382Slice), '改动 CSS 区块不得引入裸 vh/vw/dvh');
});

check('4. SessionSelectors / SessionProviderSelector / App: 首页草稿选服务商与发送前绑草稿失败中止', () => {
  const selSrc = read('client/src/components/SessionSelectors.jsx');
  const provSrc = read('client/src/components/SessionProviderSelector.jsx');
  const appSrc = read('client/src/App.jsx');
  const storeSrc = read('client/src/stores/sessionStore.js');

  assert.ok(storeSrc.includes('clearSessionProviderState:'));
  assert.ok(storeSrc.includes('isDangerousObjectKey(key)'));
  assert.ok(provSrc.includes('skipModelSync = false'));
  assert.ok(provSrc.includes('silentError = false'));
  assert.ok(provSrc.includes('if (!skipModelSync && resolvedPermKey)'));
  assert.ok(selSrc.includes('const isHomeDraft = permKey === HOME_DRAFT_KEY;'));
  assert.ok(selSrc.includes('const providerRowDisabled = !isLocalAllowed || busyProvider || isStreaming || (!targetId && !isHomeDraft);'));
  assert.ok(selSrc.includes("(!targetId && !isHomeDraft)\n        ? '发送开启会话后可单独指定'"));
  assert.ok(selSrc.includes('clearSessionProviderState(HOME_DRAFT_BINDING_KEY)'));
  assert.ok(appSrc.includes('HOME_DRAFT_BINDING_KEY'));
  assert.ok(appSrc.includes('putSessionProviderBinding({'));
  assert.ok(appSrc.includes('skipModelSync: true'));
  assert.ok(appSrc.includes('silentError: true'));
  const putPos = appSrc.indexOf('const bindRes = await putSessionProviderBinding({');
  const wtPos = appSrc.indexOf('let targetProject = project;');
  assert.ok(putPos > 0 && wtPos > putPos, '首页草稿服务商绑定须位于创建 worktree 之前，失败零副作用');
  // 审查 R1 修复断言：首页服务商竞态锁/!desc.found、孤儿草稿释放/并发防误清、存储域防泄漏、生图版本号防覆写
  assert.ok(selSrc.includes('homeSelectSeqRef') && selSrc.includes('if (!desc.found)'));
  assert.ok(selSrc.includes('customModels: sanitizeCustomModels(st.customModels)'));
  assert.ok(appSrc.includes('if (boundDraftId && !draftEnqueued)') && appSrc.includes('latestHome?.binding?.providerId === capturedHomeProviderId'));
  assert.ok(storeSrc.includes('setSessionProviderState: (key, data) => {\n    if (typeof key !== \'string\' || !key || isDangerousObjectKey(key)) return;'));
  assert.ok(storeSrc.includes('delete persisted[HOME_DRAFT_KEY];'));
  const imgSrc = read('client/src/components/ImagePanel.jsx');
  assert.ok(imgSrc.includes('providerPickVersionRef.current === submitPickVersion'));
  assert.ok(imgSrc.includes("writeLastProviderId('')"));
});

console.log(`\ncheck-r382-image-last-send-icon-home-provider: ${passed} passed, 0 failed`);
