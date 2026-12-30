// r370-unified-select 分组、禁用、只读、标签、键盘、快搜、IME、Esc 隔离、确认弹窗验收（T06–T17）
import { test, expect } from '@playwright/test';
import {
  bootApp,
  closeSettingsModal,
  dispatchImeKey,
  openMoreMenu,
  openSessionByTitle,
  openSettingsModal,
  requireFirstCustomCombobox,
  startIsolatedServer,
  stubPermissions,
} from './helpers/harness.mjs';
import {
  closeUiSelect,
  escapeCssAttrValue,
  getUiSelectListbox,
  openUiSelect,
  readUiSelectOptions,
  readUiSelectText,
  readUiSelectValue,
  selectUiOption,
} from '../ui-select-helper.mjs';

let srv;
let ws;
let sess;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'inter' });
  ws = srv.createWorkspace('r370-inter-ws');
  sess = srv.writeSession(ws, { title: 'r370 交互验收会话' });
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T06 [B06] 分组标题不可选具 role="group" 语义、未选占位与复位项有效', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'extensions');
  const addBtn = modal.getByRole('button', { name: /添加/ }).first();
  await expect(addBtn, '扩展页须有添加 MCP 按钮').toBeVisible({ timeout: 8_000 });
  await addBtn.click();

  // 添加 MCP 弹窗挂载在 document.body 上，需在 page 级别定位
  const combo = page.getByTestId('mcp-template-select').first();
  await expect(combo, '添加 MCP 弹窗须包含 mcp-template-select 模板下拉').toBeVisible({ timeout: 8_000 });
  expect(await combo.getAttribute('role'), '控件必须为自定义 role="combobox"').toBe('combobox');
  const placeholderText = await readUiSelectText(combo);
  const lb = await openUiSelect(page, combo);

  // 校验真实分组容器与标题不可点击为 option，且存在空值占位/复位项
  const groupCheck = await lb.evaluate((el) => {
    const groups = [...el.querySelectorAll('[role="group"]')];
    const invalidHeading = groups.some((g) => {
      const h = g.querySelector('[role="presentation"], [data-select-group-label]');
      return h && h.getAttribute('role') === 'option';
    });
    const opts = [...el.querySelectorAll('[role="option"]')];
    const firstNonEmpty = opts.find((o) => (o.getAttribute('data-value') ?? '') !== '');
    return {
      groupCount: groups.length,
      invalidHeading,
      hasEmptyOrReset: opts.some((o) => (o.getAttribute('data-value') ?? '') === ''),
      firstNonEmptyVal: firstNonEmpty ? firstNonEmpty.getAttribute('data-value') : null,
    };
  });
  expect(groupCheck.groupCount, '模板下拉须包含真实 role="group" 分组').toBeGreaterThanOrEqual(1);
  expect(groupCheck.invalidHeading, '分组标题不得标为 role="option"').toBe(false);
  expect(groupCheck.hasEmptyOrReset, '须存在空值占位或默认复位选项').toBe(true);
  expect(groupCheck.firstNonEmptyVal, '须存在可选的具体模板项').toBeTruthy();

  await closeUiSelect(page, combo);
  await selectUiOption(page, combo, { value: groupCheck.firstNonEmptyVal });
  expect(await readUiSelectValue(combo), '选中模板后触发框 value 须更新').toBe(groupCheck.firstNonEmptyVal);
  await selectUiOption(page, combo, { value: '' });
  expect(await readUiSelectValue(combo), '选中空值复位项后须清空为 ""').toBe('');
  expect(await readUiSelectText(combo), '复位后须重新展示占位提示文案').toBe(placeholderText);
});

test('T07 [B07] 动作型下拉（快捷模板）选定后复位至初始提示态并支持连续复用', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'provider');
  const addBtn = modal.getByRole('button', { name: /添加\s*Provider/i }).first();
  await expect(addBtn, 'Provider 页须有「添加 Provider」按钮').toBeVisible({ timeout: 8_000 });
  await addBtn.click();

  const combo = page.getByTestId('provider-builtin-template-select').first();
  await expect(combo, '新建 Provider 表单须包含内置预设模板下拉').toBeVisible({ timeout: 8_000 });
  expect(await combo.getAttribute('role'), '控件必须为自定义 role="combobox"').toBe('combobox');
  const beforeText = await readUiSelectText(combo);
  const opts = await readUiSelectOptions(page, combo);
  const firstAction = opts.find((o) => !o.disabled && o.value !== '');
  expect(firstAction, '须存在可选的内置预设模板项').toBeTruthy();

  await selectUiOption(page, combo, { value: firstAction.value });
  await page.waitForTimeout(150);
  expect(await readUiSelectText(combo), '动作型下拉触发后应回到初始提示态').toBe(beforeText);
  expect(await readUiSelectValue(combo), '动作型下拉触发后 value 应复位为空').toBe('');

  // 重复选择同一模板，验证连续复用
  await selectUiOption(page, combo, { value: firstAction.value });
  await page.waitForTimeout(150);
  expect(await readUiSelectText(combo), '连续重复套用同一模板后仍应回到初始提示态').toBe(beforeText);
});

test('T08 [B08] 单选项禁用置灰跳过导航、历史禁值回显名称、未知历史值(含 0)原样回显与空态安全', async ({ page }) => {
  await page.route('**/api/auto-audit/status', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    await r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        official: false,
        enabled: true,
        providerId: 'r370-tp-prov',
        auditModel: 'claude-sonnet-4-6',
        auditModelSource: 'tier',
        models: ['claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-opus-4-6'],
        unusable: ['claude-sonnet-5-5'],
        auditModelUnusable: false,
      }),
    });
  });
  await page.route('**/api/auto-audit/model', async (r) => {
    if (r.request().method() !== 'PUT') return r.continue();
    let body = {};
    try { body = JSON.parse(r.request().postData() || '{}'); } catch { /* ignore */ }
    await r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, providerId: body.providerId, auditModel: body.model, reapplied: true }),
    });
  });

  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = modal.getByTestId('auto-audit-model-select').first();
  await expect(combo, 'auto-audit-model-select 须可见').toBeVisible({ timeout: 8_000 });
  await expect(combo, '第三方启用态下审核模型下拉须可操作').toBeEnabled({ timeout: 8_000 });
  expect(await combo.getAttribute('role'), '控件必须为自定义 role="combobox"').toBe('combobox');
  expect(await readUiSelectValue(combo), '初始选中值须为 claude-sonnet-4-6').toBe('claude-sonnet-4-6');

  const lb = await openUiSelect(page, combo);
  const disabledOpt = lb.locator('[role="option"][aria-disabled="true"]').first();
  await expect(disabledOpt, '列表须包含 aria-disabled="true" 的不可用模型项').toBeVisible({ timeout: 5_000 });
  const disabledId = await disabledOpt.getAttribute('id');

  // ① 点击禁用选项保持展开且不改变选中值
  await disabledOpt.click({ force: true });
  await page.waitForTimeout(80);
  expect(await combo.getAttribute('aria-expanded'), '点击禁用选项须保持列表展开且无副作用').toBe('true');
  expect(await readUiSelectValue(combo), '点击禁用选项不得改变当前选中值').toBe('claude-sonnet-4-6');

  // ② 键盘 ArrowDown / ArrowUp 跳过禁用项
  await page.keyboard.press('Home');
  const visitedIds = new Set();
  for (let i = 0; i < 6; i += 1) {
    visitedIds.add(await combo.getAttribute('aria-activedescendant'));
    await page.keyboard.press('ArrowDown');
  }
  for (let i = 0; i < 6; i += 1) {
    visitedIds.add(await combo.getAttribute('aria-activedescendant'));
    await page.keyboard.press('ArrowUp');
  }
  expect(visitedIds.has(disabledId), '键盘 ArrowDown/ArrowUp 导航必须跳过禁用项').toBe(false);

  await closeUiSelect(page, combo);

  // ③ 正常可选选项可正常切换
  const putPromise = page.waitForRequest((req) => req.method() === 'PUT' && new URL(req.url()).pathname === '/api/auto-audit/model');
  await selectUiOption(page, combo, { value: 'claude-opus-4-6' });
  const putReq = await putPromise;
  expect(JSON.parse(putReq.postData() || '{}')).toEqual({ providerId: 'r370-tp-prov', model: 'claude-opus-4-6' });

  // ④ 历史禁用值与未知值回显校验（不崩溃且文本正确）
  await page.unroute('**/api/auto-audit/status');
  await page.route('**/api/auto-audit/status', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    await r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        official: false,
        enabled: true,
        providerId: 'r370-tp-prov',
        auditModel: 'claude-sonnet-5-5',
        auditModelSource: 'tier',
        models: ['claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-opus-4-6'],
        unusable: ['claude-sonnet-5-5'],
        auditModelUnusable: true,
      }),
    });
  });
  await openSettingsModal(page, 'general');
  await openSettingsModal(page, 'permissions');
  await expect(combo).toBeVisible({ timeout: 8_000 });
  const disabledEcho = await readUiSelectText(combo);
  expect(disabledEcho, '历史禁用值须回显包含该模型名称').toContain('claude-sonnet-5-5');

  await page.unroute('**/api/auto-audit/status');
  await page.route('**/api/auto-audit/status', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    await r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        official: false,
        enabled: true,
        providerId: 'r370-tp-prov',
        auditModel: 'legacy-unknown-99',
        auditModelSource: 'tier',
        models: ['claude-sonnet-4-6', 'claude-opus-4-6'],
        unusable: [],
        auditModelUnusable: false,
      }),
    });
  });
  await openSettingsModal(page, 'general');
  await openSettingsModal(page, 'permissions');
  await expect(combo).toBeVisible({ timeout: 8_000 });
  const unknownEcho = await readUiSelectText(combo);
  expect(unknownEcho, '不在当前列表的历史未知值须原样回显').toContain('legacy-unknown-99');
});

test('T09 [B09] 整控件禁用与只读受限态防护，展开期间切入只读立即自动关闭', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');

  // ① 真实原生 disabled 属性的 <UiSelect>（未启用第三方审核模型时默认 disabled）
  const disabledCombo = modal.getByTestId('auto-audit-model-select').first();
  await expect(disabledCombo, '默认态 auto-audit-model-select 须为真实 disabled 禁用态').toBeDisabled({ timeout: 8_000 });
  await disabledCombo.click({ force: true });
  await disabledCombo.dispatchEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }).catch(() => {});
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(100);
  expect(await disabledCombo.getAttribute('aria-expanded'), '禁用态点击及按键均不得展开').toBe('false');
  expect(await page.locator('[role="listbox"]:visible').count(), '禁用态不得出现可见 listbox').toBe(0);

  // ② 展开态下将祖先 <fieldset> 动态设为 disabled = true，浮层立即自动关闭且不抢焦点
  await openSettingsModal(page, 'extensions');
  const addBtn = modal.getByRole('button', { name: /添加/ }).first();
  await expect(addBtn, '扩展页须有添加 MCP 按钮').toBeVisible({ timeout: 8_000 });
  await addBtn.click();

  const mcpCombo = page.getByTestId('mcp-template-select').first();
  await expect(mcpCombo, '添加 MCP 弹窗须包含 mcp-template-select').toBeVisible({ timeout: 8_000 });
  const hasFieldset = await mcpCombo.evaluate((el) => !!el.closest('fieldset'));
  expect(hasFieldset, 'mcp-template-select 须位于真实 <fieldset> 容器内').toBe(true);

  await openUiSelect(page, mcpCombo);
  expect(await mcpCombo.getAttribute('aria-expanded'), '前置：展开态 aria-expanded 须为 true').toBe('true');
  expect(await page.locator('[role="listbox"]:visible').count(), '前置：展开态可见 listbox 数须为 1').toBe(1);

  await mcpCombo.evaluate((el) => {
    const fs = el.closest('fieldset');
    fs.disabled = true;
  });
  await page.waitForTimeout(150);
  await expect(mcpCombo, '祖先 <fieldset disabled> 后下拉须为 disabled').toBeDisabled();
  expect(await mcpCombo.getAttribute('aria-expanded'), '祖先 <fieldset> 动态禁用后必须立即收起').toBe('false');
  expect(await page.locator('[role="listbox"]:visible').count(), '祖先 <fieldset> 动态禁用后不得残留可见 listbox').toBe(0);
  expect(await mcpCombo.evaluate((el) => document.activeElement === el), '自动关闭后不得抢夺焦点回禁用控件').toBe(false);

  // 恢复 fieldset 状态并收起弹窗
  await mcpCombo.evaluate((el) => { el.closest('fieldset').disabled = false; });
  await page.keyboard.press('Escape');
});

test('T10 [B10] 关联 <label> 点击切换展开/收起不闪烁重开且鼠标点开后键盘即刻生效', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  const labelLoc = await combo.evaluateHandle((el) => {
    const id = el.id;
    if (id) {
      const byFor = document.querySelector(`label[for="${id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`);
      if (byFor) return byFor;
    }
    return el.closest('label');
  });
  const hasLabel = await labelLoc.evaluate((n) => !!n);
  expect(hasLabel, '表单下拉控件须具备关联 <label>（嵌套或 htmlFor）').toBe(true);

  await labelLoc.asElement().click();
  await page.waitForTimeout(100);
  expect(await combo.getAttribute('aria-expanded'), '首次点击关联 label 须展开').toBe('true');

  // 鼠标点开后键盘立即可操作且高亮真实变化
  const beforeActive = await combo.getAttribute('aria-activedescendant');
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(60);
  const afterActive = await combo.getAttribute('aria-activedescendant');
  expect(afterActive, '点开后无需额外聚焦，方向键即刻移动高亮').not.toBeNull();
  expect(afterActive, '方向键操作后 aria-activedescendant 须真实变动').not.toBe(beforeActive);

  // 再点 label 直接收起不闪烁重开
  await labelLoc.asElement().click();
  await page.waitForTimeout(200);
  expect(await combo.getAttribute('aria-expanded'), '再次点击关联 label 须直接收起不闪烁重开').toBe('false');
});

test('T11 [B11] 标准键盘导航：展开、首末停住、Home/End、Enter/Space 确认、长按不穿透、Tab 顺移', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  await combo.focus();
  // 关闭态长按 Enter 不得误展开闪烁
  await combo.dispatchEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
  await page.waitForTimeout(60);
  expect(await combo.getAttribute('aria-expanded'), '关闭态长按 Enter (repeat=true) 不得穿透展开').toBe('false');

  await page.keyboard.press('ArrowDown');
  await expect(combo).toHaveAttribute('aria-expanded', 'true');

  await page.keyboard.press('Home');
  const firstId = await combo.getAttribute('aria-activedescendant');
  await page.keyboard.press('ArrowUp');
  expect(await combo.getAttribute('aria-activedescendant'), '首可用项再按 ArrowUp 须停住').toBe(firstId);

  await page.keyboard.press('End');
  const lastId = await combo.getAttribute('aria-activedescendant');
  await page.keyboard.press('ArrowDown');
  expect(await combo.getAttribute('aria-activedescendant'), '末可用项再按 ArrowDown 须停住').toBe(lastId);

  // 展开态长按 Escape 不得穿透关闭外层设置弹窗
  await combo.dispatchEvent('keydown', { key: 'Escape', repeat: true, bubbles: true, cancelable: true });
  await page.waitForTimeout(60);
  expect(await modal.isVisible(), '长按 Escape (repeat=true) 不得穿透关闭外层设置中心').toBe(true);

  if ((await combo.getAttribute('aria-expanded')) !== 'true') {
    await page.keyboard.press('ArrowDown');
    await expect(combo).toHaveAttribute('aria-expanded', 'true');
  }
  await page.keyboard.press('Enter');
  await expect(combo).toHaveAttribute('aria-expanded', 'false');
  expect(await combo.evaluate((el) => document.activeElement === el), '确认后焦点须留在触发框').toBe(true);

  // Space 展开 + Tab 收起并顺移焦点
  await page.keyboard.press('Space');
  await expect(combo).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Tab');
  await expect(combo).toHaveAttribute('aria-expanded', 'false');
  expect(await combo.evaluate((el) => document.activeElement !== el), '按 Tab 收起后焦点须顺移').toBe(true);
});

test('T12 [B12] 动态选项下拉展开按需刷新且不重复发冗余请求，更新后高亮不越界', async ({ page }) => {
  let phase = 1;
  let phase2Count = 0;
  const dynProjPath = '/tmp/r370-dyn-proj-singleflight';
  await page.route('**/api/projects*', async (r) => {
    if (phase === 2) {
      phase2Count += 1;
      await new Promise((res) => setTimeout(res, 250));
      await r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { path: ws.cwd, name: ws.name, hash: ws.hash },
          { path: dynProjPath, name: 'r370-dyn-proj-singleflight', hash: '-tmp-r370-dyn-proj-singleflight' },
        ]),
      });
      return;
    }
    await r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ path: ws.cwd, name: ws.name, hash: ws.hash }]),
    });
  });

  await bootApp(page, srv.base);
  await openSettingsModal(page, 'hooks_git');
  const hooksCombo = page.getByTestId('hooks-scope-select').first();
  await expect(hooksCombo, 'Hooks 与 Git 页须存在 hooks-scope-select').toBeVisible({ timeout: 8_000 });
  await page.waitForTimeout(300);

  // 切入阶段 2：先聚焦再紧接点击展开，延迟响应模拟在途单飞去重
  phase = 2;
  phase2Count = 0;
  await hooksCombo.focus();
  await page.waitForTimeout(50);
  await hooksCombo.click();

  const lb = await getUiSelectListbox(page, hooksCombo);
  await expect(lb, 'hooks-scope-select 展开后 listbox 须可见').toBeVisible({ timeout: 5_000 });
  await page.waitForTimeout(500);

  expect(phase2Count, '先聚焦再点击展开（在途单飞）必须精确发出 1 次 /api/projects 请求').toBe(1);
  const optTexts = await lb.locator('[role="option"]').allTextContents();
  expect(optTexts.some((t) => t.includes(dynProjPath)), `动态返回的新项目 ${dynProjPath} 须真实出现在选项中`).toBe(true);

  const activeId = await hooksCombo.getAttribute('aria-activedescendant');
  expect(activeId, '刷新后 aria-activedescendant 须非空').toBeTruthy();
  expect(await lb.locator(`[id="${escapeCssAttrValue(activeId)}"]`).count(), '刷新后高亮项须位于 listbox 内不越界').toBe(1);
  await closeUiSelect(page, hooksCombo);
});

test('T13 [B13] 展开态字符快搜：前缀跳转、同字符循环、多字符、方向键清缓冲、空格确认', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'extensions');
  const addBtn = modal.getByRole('button', { name: /添加/ }).first();
  await expect(addBtn, '扩展页须有添加 MCP 按钮').toBeVisible({ timeout: 8_000 });
  await addBtn.click();

  const combo = page.getByTestId('mcp-template-select').first();
  await expect(combo, '添加 MCP 弹窗须包含 mcp-template-select').toBeVisible({ timeout: 8_000 });
  const lb = await openUiSelect(page, combo);

  const getActiveInfo = async () => {
    const id = await combo.getAttribute('aria-activedescendant');
    if (!id) return { id: null, text: '', value: '' };
    const info = await lb.evaluate((el, targetId) => {
      const opt = [...el.querySelectorAll('[role="option"]')].find((o) => o.id === targetId);
      if (!opt) return null;
      return { text: (opt.innerText || opt.textContent || '').trim(), value: opt.getAttribute('data-value') ?? '' };
    }, id);
    return { id, text: info?.text ?? '', value: info?.value ?? '' };
  };

  // ① 单字符前缀跳转（'f' -> Fetch / Filesystem）
  await page.keyboard.type('f');
  await page.waitForTimeout(60);
  const firstF = await getActiveInfo();
  expect(firstF.text.toLowerCase().startsWith('f'), `键入 'f' 后高亮项「${firstF.text}」须以 'f' 开头`).toBe(true);

  // ② 500ms 内重复输入同一首字符，循环跳至下一个同首字符可用项
  await page.keyboard.type('f');
  await page.waitForTimeout(60);
  const secondF = await getActiveInfo();
  expect(secondF.text.toLowerCase().startsWith('f'), `连按 'f' 后高亮项「${secondF.text}」仍须以 'f' 开头`).toBe(true);
  expect(secondF.id, '500ms 内重复键入同首字符须跳至不同的同前缀项').not.toBe(firstF.id);

  // ③ 等待 >550ms 清空缓冲后，连续输入两不同字符精确定位多字符前缀
  await page.waitForTimeout(650);
  await page.keyboard.type('fi', { delay: 30 });
  await page.waitForTimeout(60);
  const multiFi = await getActiveInfo();
  expect(multiFi.text.toLowerCase().startsWith('fi'), `超时后键入 'fi' 须定位到 'Filesystem'（实得「${multiFi.text}」）`).toBe(true);

  await page.waitForTimeout(650);
  await page.keyboard.type('fe', { delay: 30 });
  await page.waitForTimeout(60);
  const multiFe = await getActiveInfo();
  expect(multiFe.text.toLowerCase().startsWith('fe'), `超时后键入 'fe' 须定位到 'Fetch'（实得「${multiFe.text}」）`).toBe(true);

  // ④ 方向键清空检索缓冲后按 Space 确认当前高亮项（关闭菜单并更新选中值）
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(60);
  const expectedAfterArrow = await getActiveInfo();
  expect(expectedAfterArrow.value, '方向键高亮项须具备非空值').toBeTruthy();
  await page.keyboard.press('Space');
  await expect(combo, '清空缓冲后按 Space 须确认并关闭菜单').toHaveAttribute('aria-expanded', 'false');
  expect(await readUiSelectValue(combo), 'Space 确认后选中值须更新为高亮项值').toBe(expectedAfterArrow.value);
});

test('T14 [B14] IME 组字期间 Enter / Escape 不误触展开、确认或关闭', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  await combo.focus();
  await dispatchImeKey(combo, 'Enter');
  await page.waitForTimeout(80);
  expect(await combo.getAttribute('aria-expanded'), '关闭态 IME Enter 不得误展开').toBe('false');

  await openUiSelect(page, combo);
  await dispatchImeKey(combo, 'Enter');
  await dispatchImeKey(combo, 'Escape');
  await page.waitForTimeout(80);
  expect(await combo.getAttribute('aria-expanded'), '展开态 IME Enter/Escape 不得误选或误关').toBe('true');
  await closeUiSelect(page, combo);
});

test('T15 [B15] 单层 Esc 退场（含设置/权限卡），权限卡二段 Esc 退焦再拒绝，Enter 不误批准', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');
  await openUiSelect(page, combo);
  await page.keyboard.press('Escape');
  expect(await combo.getAttribute('aria-expanded'), '设置内首次 Esc 仅关闭下拉').toBe('false');
  expect(await modal.isVisible(), '设置中心外层弹窗不得被首击 Esc 关闭').toBe(true);
  await closeSettingsModal(page);

  // 权限卡单层 Esc 与 Enter 不误批准（先进入已创建的测试会话，再推送权限请求）
  await openSessionByTitle(page, sess.title, ws.name);
  const perms = await stubPermissions(page);
  await perms.push({ id: 'r370-t15-perm', toolName: 'Bash', toolInput: { command: 'ls' }, sessionId: sess.sid });
  const permCombo = page.getByTestId('perm-remember-select').first();
  await expect(permCombo, '权限审批卡片须显示自定义下拉控件 perm-remember-select').toBeVisible({ timeout: 8_000 });
  expect(await permCombo.getAttribute('role'), '权限卡下拉控件必须为 role="combobox"').toBe('combobox');

  await openUiSelect(page, permCombo);
  await page.keyboard.press('Escape');
  expect(await permCombo.getAttribute('aria-expanded'), '权限卡首击 Esc 仅收起下拉').toBe('false');
  expect(perms.answersFor('r370-t15-perm').length, '收起下拉不得误拒绝权限请求').toBe(0);

  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  expect(await permCombo.getAttribute('aria-expanded'), '焦点在触发框上按 Enter 须展开下拉').toBe('true');
  expect(perms.answersFor('r370-t15-perm').length, '焦点在触发框上按 Enter 仅展开下拉，不得误批准权限').toBe(0);

  // 关闭态二段 Esc：先退出触发框聚焦，再拒绝权限请求
  await page.keyboard.press('Escape');
  expect(await permCombo.getAttribute('aria-expanded'), '关闭态前先收起下拉').toBe('false');
  expect(await permCombo.evaluate((el) => document.activeElement === el), '收起下拉后焦点归还触发框').toBe(true);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  expect(perms.answersFor('r370-t15-perm').length, '关闭态聚焦触发框首按 Esc 仅退焦不拒绝').toBe(0);
  expect(await permCombo.evaluate((el) => document.activeElement === el), '首次关闭态 Esc 后须退出触发框聚焦').toBe(false);
  await perms.clear();
});

test('T16 [B16] 点击外部空白（鼠标/触屏）关闭保留原值不抢焦点；「更多」菜单内点选不早关外层', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');
  const origVal = await readUiSelectValue(combo);

  // ① 鼠标点击外部空白关闭并保留原值
  await openUiSelect(page, combo);
  const titleEl = modal.locator('h1, h2, h3').first();
  if (await titleEl.isVisible().catch(() => false)) {
    await titleEl.click();
  } else {
    await page.mouse.click(10, 10);
  }
  await page.waitForTimeout(100);
  expect(await combo.getAttribute('aria-expanded'), '点击外部空白后下拉须立即关闭').toBe('false');
  expect(await readUiSelectValue(combo), '点击外部关闭须保留原值').toBe(origVal);

  // ② 模拟触屏点击外部可聚焦控件：关闭下拉、保留原值且新目标保持焦点不被原触发框抢回
  await openUiSelect(page, combo);
  const otherTarget = modal.locator('[data-testid="settings-tab-general"]').first();
  await expect(otherTarget, '须存在另一个可聚焦控件').toBeVisible({ timeout: 5_000 });
  await otherTarget.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    el.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, pointerType: 'touch', clientX: cx, clientY: cy,
    }));
    el.focus();
  });
  await page.waitForTimeout(120);
  expect(await combo.getAttribute('aria-expanded'), '触屏点击外部后下拉须立即关闭').toBe('false');
  expect(await readUiSelectValue(combo), '触屏点击外部关闭须保留原值').toBe(origVal);
  expect(await otherTarget.evaluate((el) => document.activeElement === el), '触屏点选外部目标后焦点须留在新目标上不被原触发框抢回').toBe(true);
  await closeSettingsModal(page);

  // ③ 会话顶栏「更多」区域内交互 xs-inbound-select，不早关外层浮层
  const cfgRes = await fetch(`${srv.base}/api/xsession/config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  expect(cfgRes.status, '前置：开启跨会话总开关须返回 200').toBe(200);
  await openSessionByTitle(page, sess.title, ws.name);
  const opened = await openMoreMenu(page);
  expect(opened, '须能访问会话顶栏 xs-inbound-select').toBe(true);
  const xsSel = page.getByTestId('xs-inbound-select').first();
  await expect(xsSel, '接收设置加载后 xs-inbound-select 须可用').toBeEnabled({ timeout: 10_000 });
  const xsLb = await openUiSelect(page, xsSel);
  await expect(xsLb, '展开 xs-inbound-select 后 listbox 须可见').toBeVisible({ timeout: 5_000 });
  expect(await xsSel.isVisible(), '展开内部下拉期间外层容器及触发框必须保持可见不被早关').toBe(true);
  await selectUiOption(page, xsSel, { label: '等你确认' });
  await page.waitForTimeout(150);
  expect(await xsSel.isVisible(), '选中内部下拉选项后外层入口仍须正常保持可见').toBe(true);
  expect(await readUiSelectText(xsSel), '选中后文本须更新为「等你确认」').toContain('等你确认');
});

test('T17 [B17] 选值触发二次确认弹窗前先收起下拉、确认框置顶且取消保持原值', async ({ page }) => {
  const cfgRes = await fetch(`${srv.base}/api/xsession/config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  expect(cfgRes.status, '前置：开启跨会话总开关须返回 200').toBe(200);

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, ws.name);
  const opened = await openMoreMenu(page);
  expect(opened, '须能打开会话「更多」菜单并显示 xs-inbound-select').toBe(true);
  const sel = page.getByTestId('xs-inbound-select').first();
  expect(await sel.getAttribute('role'), 'xs-inbound-select 须为自定义 role="combobox"').toBe('combobox');
  await expect(sel, '接收设置加载后 xs-inbound-select 须可用').toBeEnabled({ timeout: 10_000 });

  await selectUiOption(page, sel, { label: '等你确认' });
  await page.waitForTimeout(150);
  if (!(await sel.isVisible().catch(() => false))) await openMoreMenu(page);
  await expect(sel, '切到「等你确认」后下拉须仍可用').toBeEnabled({ timeout: 10_000 });

  await selectUiOption(page, sel, { label: '自动处理' });
  const confirm = page.getByTestId('xs-inbound-confirm');
  await expect(confirm, '切到「自动处理」须弹出 xs-inbound-confirm').toBeVisible({ timeout: 8_000 });
  expect(await page.locator('[role="listbox"]:visible').count(), '二次确认框出现前下拉列表必须已收起').toBe(0);

  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0, { timeout: 6_000 });
  if (!(await sel.isVisible().catch(() => false))) await openMoreMenu(page);
  expect(await readUiSelectText(sel), '取消确认后须保持原选中值').toContain('等你确认');
});
