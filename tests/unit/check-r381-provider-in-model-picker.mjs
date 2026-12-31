#!/usr/bin/env node
// r381 单元测试：服务商选择迁入 ModelSelector 复合选择卡片（服务商 → 模型 → 思考强度三行原地下钻）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${err?.message || err}`);
  }
}

const appSrc = read('client/src/App.jsx');
const chatSrc = read('client/src/components/ChatInput.jsx');
const selSrc = read('client/src/components/SessionSelectors.jsx');
const provSrc = read('client/src/components/SessionProviderSelector.jsx');

check('1. App.jsx 移除两处独立 <SessionProviderSelector />，仅单处挂载无渲染 <SessionProviderBindingSync />', () => {
  assert.equal(/<SessionProviderSelector\b/.test(appSrc), false, 'App.jsx 不得再渲染 <SessionProviderSelector />');
  const syncMatches = appSrc.match(/<SessionProviderBindingSync\b/g) || [];
  assert.equal(syncMatches.length, 1, `App.jsx 应仅在窗格根单处挂载 SessionProviderBindingSync，实际 ${syncMatches.length} 处`);
  assert.ok(appSrc.includes('isRestricted={isPaneRestricted}'), 'SessionProviderBindingSync 须透传 isRestricted={isPaneRestricted}');
  assert.ok(appSrc.includes('onNeedCatalog={loadModelCatalog}'), 'SessionProviderBindingSync 须透传 onNeedCatalog={loadModelCatalog}');
});

check('2. 打破 ESM 循环依赖：SessionProviderSelector.jsx 不反向导入 SessionSelectors.jsx', () => {
  assert.equal(/from\s+['"]\.\/SessionSelectors\.jsx['"]/.test(provSrc), false, 'SessionProviderSelector.jsx 不得反向导入 SessionSelectors.jsx');
  assert.ok(provSrc.includes('export const ComposerProviderContext = createContext(null);'));
  assert.ok(provSrc.includes('export function ProviderSourceBadge('));
  assert.ok(provSrc.includes('export function bindingCacheKeyOf('));
  assert.ok(provSrc.includes('export function isLocalSessionProviderAllowed('));
  assert.ok(provSrc.includes('export async function putSessionProviderBinding('));
  assert.ok(provSrc.includes('export function useSessionProviderBinding('));
  assert.ok(provSrc.includes('export function SessionProviderBindingSync('));
  assert.ok(provSrc.includes('export function SessionProviderSelector('), '须保留 SessionProviderSelector 向后兼容导出');
  assert.ok(selSrc.includes('export { ProviderSourceBadge };'), 'SessionSelectors.jsx 须 re-export ProviderSourceBadge');
});

check('3. ModelSelector 顶层 root 菜单严格保持 服务商 → 模型 → 思考强度 三行顺序与禁用/默认语义', () => {
  const rootStart = selSrc.indexOf("{view === 'root' && (");
  const rootEnd = selSrc.indexOf("{view === 'provider' && (");
  assert.ok(rootStart > 0 && rootEnd > rootStart, '未找到 root / provider 子页边界');
  const rootBlock = selSrc.slice(rootStart, rootEnd);

  const idxProv = rootBlock.indexOf('data-testid="model-provider-row"');
  const idxModel = rootBlock.indexOf('data-testid="model-picker-row"');
  const idxEffort = rootBlock.indexOf('data-testid="model-effort-row"');
  assert.ok(idxProv > 0 && idxModel > idxProv && idxEffort > idxModel, 'root 三行顺序必须为 服务商 → 模型 → 思考强度');
  assert.ok(rootBlock.includes('disabled={providerRowDisabled}'), '服务商行须在禁用态设置原生 disabled');
  assert.ok(rootBlock.includes("aria-disabled={providerRowDisabled ? 'true' : undefined}"), '服务商行须同步设置 aria-disabled');
  assert.ok(selSrc.includes('const providerRowDisabled = !isLocalAllowed || busyProvider || isStreaming || (!targetId && !isHomeDraft);'));
  assert.ok(selSrc.includes('(!targetId && !isHomeDraft)'), '非首页且无 targetId 时仍保持禁用');
  assert.ok(selSrc.includes("`跟随全局（${globalProvLabel}）` : '跟随全局'"), '默认须显示「跟随全局」');
});

check('4. provider 子页支持跟随全局 + 合并列表，选中成功后自动切入 model 子页，失败不切换', () => {
  const subStart = selSrc.indexOf("{view === 'provider' && (");
  const subEnd = selSrc.indexOf("{view === 'model' && (");
  assert.ok(subStart > 0 && subEnd > subStart, '未找到 provider / model 子页边界');
  const subBlock = selSrc.slice(subStart, subEnd);

  assert.ok(subBlock.includes('data-testid="provider-submenu"'));
  assert.ok(subBlock.includes('data-testid="model-hub-back"'));
  assert.ok(subBlock.includes('data-testid="provider-option-global"'));
  assert.ok(subBlock.includes('role="menuitemradio"'));
  assert.ok(subBlock.includes('<ProviderSourceBadge p={p} />'));
  assert.ok(subBlock.includes('onClick={() => void selectProvider(null)}'));
  assert.ok(subBlock.includes('onClick={() => void selectProvider(p.id)}'));

  const fnStart = selSrc.indexOf('const selectProvider = async (nextProviderId) => {');
  const fnEnd = selSrc.indexOf('const doFetch = async () => {', fnStart);
  const fnBlock = selSrc.slice(fnStart, fnEnd);
  assert.ok(fnBlock.includes('await putSessionProviderBinding('));
  assert.ok(fnBlock.includes('isRestricted: Boolean(composerCtx?.isRestricted)'));
  assert.ok(fnBlock.includes('const sameContext = openRef.current === true'));
  assert.ok(fnBlock.includes('&& cacheKeyRef.current === curCacheKey'));
  assert.ok(fnBlock.includes('&& targetIdRef.current === curTargetId'));
  assert.ok(fnBlock.includes("if (sameContext) {\n          setQuery('');\n          setFetchNote('');\n          enterSubmenu('model');"));
  assert.ok(fnBlock.includes('else if (res?.alert && sameContext) {'));
});

check('5. 左下角触发按钮独立服务商徽标仅在 isSessionBound 时渲染，失效态带 text-error 与 ·失效', () => {
  assert.ok(selSrc.includes('{isSessionBound && ('));
  assert.ok(selSrc.includes('data-testid="composer-session-provider-badge"'));
  assert.ok(selSrc.includes('max-w-[96px] truncate'));
  assert.ok(selSrc.includes("bindingUnavailable ? 'bg-error/10 text-error font-medium' : 'bg-accent/10 text-accent'"));
  assert.ok(selSrc.includes("{boundProviderLabel}{bindingUnavailable ? '·失效' : ''}"));
});

check('6. 双层 Fail-Closed 与零越权请求守卫（受限态禁止 fetchProviderList 与 GET/PUT /api/sessions/:sid/provider）', () => {
  assert.ok(
    provSrc.includes('remoteAuth?.resolved === true')
    && provSrc.includes('remoteAuth?.viaTunnel !== true')
    && provSrc.includes('remoteAuth?.isLocal === true')
    && provSrc.includes('&& !isRestricted'),
    'isLocalSessionProviderAllowed 须保持双层 Fail-Closed',
  );
  assert.ok(provSrc.includes('if (!isLocalAllowed || !targetId || !cacheKey) return;'), 'fetchBinding 须在非本机态立即返回');
  assert.ok(selSrc.includes('if (!isLocalAllowed) return;'), 'loadProviderCatalog 须在非本机态立即返回');
  assert.ok(selSrc.includes('if (!open || view !== \'provider\' || !isLocalAllowed) return;'));
  assert.ok(selSrc.includes("if (!isLocalAllowed && view === 'provider') setView('root');"));
});

check('7. fetchedRows 绑定态不写全局 addCustomModel（r380 R3 建议 1）', () => {
  const selModelSub = selSrc.slice(selSrc.indexOf('{fetchedRows.map((m) => {'));
  assert.ok(selModelSub.includes('if (!isSessionBound) useStore.getState().addCustomModel(m.id); selectModel(m.id);'));
  const mobileStart = appSrc.indexOf('function MobileModelPage(');
  const mobileEnd = appSrc.indexOf('\nfunction ', mobileStart + 1);
  const appMobileSub = appSrc.slice(mobileStart, mobileEnd > mobileStart ? mobileEnd : undefined);
  assert.ok(appMobileSub.includes('if (!isSessionBound) useStore.getState().addCustomModel(m.id); pick(m.id);'));
});

check('8. ChatInput 保持既有 ModelSelector 标签契约并通过 ComposerProviderContext 透传 isStreaming', () => {
  assert.ok(chatSrc.includes("import { ComposerProviderContext } from './SessionProviderSelector.jsx';"));
  assert.ok(chatSrc.includes('<ComposerProviderContext.Provider value={composerProviderCtx}>'));
  assert.ok(chatSrc.includes('<ModelSelector compact permKey={permKey} tourAnchor={paneIsActive} drop="up" variant="composer" />'));
});

check('9. 样式/图标/键盘卫生守卫：零原生 <select>、零 text-[var(--fs-*)]、零 size={10..12}、IME 守卫', () => {
  for (const [name, src] of [['SessionProviderSelector.jsx', provSrc], ['SessionSelectors.jsx', selSrc]]) {
    assert.equal(/<select[\s>]/i.test(src), false, `${name} 禁原生 <select>`);
    assert.equal(/text-\[var\(--fs-/.test(src), false, `${name} 禁 text-[var(--fs-*)]`);
    assert.equal(/size=\{(?:10|11|12)\}/.test(src), false, `${name} 禁 10-12px 微小图标`);
  }
  assert.ok(selSrc.includes('const onRootRowKeyDown = (e, rowEl, kind) => {\n    if (isImeReactKeydown(e)) return;'));
  assert.ok(selSrc.includes('const onProviderMenuKeyDown = (e) => {\n    if (isImeReactKeydown(e)) return;'));
  // 确保新增代码块不含裸 vw/vh/dvh
  const provSub = selSrc.slice(selSrc.indexOf("{view === 'provider' && ("), selSrc.indexOf("{view === 'model' && ("));
  assert.equal(/\b\d+(?:\.\d+)?(?:dvh|vh|vw)\b/.test(provSub), false, 'provider 子页禁裸 vw/vh/dvh');
});

check('10. [R1] fetchBinding 与 putSessionProviderBinding 具备序列/Abort/epoch 竞态守卫与入口 Fail-Closed 拦截', () => {
  assert.ok(provSrc.includes('const _bindingPutEpochByKey = new Map();'));
  assert.ok(provSrc.includes('const fetchSeqRef = useRef(0);'));
  assert.ok(provSrc.includes('const abortRef = useRef(null);'));
  assert.ok(provSrc.includes('signal: ctrl.signal'));
  assert.ok(provSrc.includes('if (ctrl.signal.aborted || seq !== fetchSeqRef.current || readBindingEpoch(cacheKey) !== epochAtStart)'));
  assert.ok(provSrc.includes("window.addEventListener('cgui:session-provider-changed', onChanged);"));
  const putStart = provSrc.indexOf('export async function putSessionProviderBinding(');
  const putFetch = provSrc.indexOf('await fetch(', putStart);
  const putHead = provSrc.slice(putStart, putFetch);
  assert.ok(putHead.includes('isLocalSessionProviderAllowed(useStore.getState().remoteAuth, isRestricted)'), 'putSessionProviderBinding 须在发 fetch 前执行双层 Fail-Closed 校验');
  assert.ok(putHead.includes("return { ok: false, blocked: true, alert: null, error: '仅限本机访问时切换单会话服务商' };"));
  assert.ok(putHead.includes('bumpBindingEpoch(cacheKey);'), 'PUT 发起前须递增 binding epoch 防止早先 GET 晚到覆写');
});

check('11. [R1] MobileModelPage 失效提示不再残留旧「单会话服务商选择器」文案，且 ComposerProviderContext 注释一致', () => {
  assert.equal(appSrc.includes('单会话服务商选择器'), false, 'App.jsx 不得残留旧「单会话服务商选择器」文案');
  assert.ok(appSrc.includes('当前会话绑定的服务商不可用，请先在桌面端输入框的模型菜单 → 服务商中重新确认或恢复跟随全局。'));
  assert.ok(selSrc.includes('ChatInput 未透传 session / isRestricted 时'));
  assert.ok(provSrc.includes('ChatInput 未透传 session / isRestricted 时'));
});

console.log(`\ncheck-r381-provider-in-model-picker: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
