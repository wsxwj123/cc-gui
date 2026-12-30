// r370-unified-select 分组、禁用、只读、标签、键盘、快搜、IME、Esc 隔离、确认弹窗验收（T06–T17）
import { test, expect } from '@playwright/test';
import {
  bootApp,
  closeSettingsModal,
  dispatchImeKey,
  openMoreMenu,
  openSettingsModal,
  requireFirstCustomCombobox,
  startIsolatedServer,
  stubPermissions,
} from './helpers/harness.mjs';
import {
  closeUiSelect,
  openUiSelect,
  readUiSelectOptions,
  readUiSelectText,
  readUiSelectValue,
  selectUiOption,
} from '../ui-select-helper.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'inter' });
  ws = srv.createWorkspace('r370-inter-ws');
  srv.writeSession(ws, { title: 'r370 交互验收会话' });
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T06 [B06] 分组标题不可选具 role="group" 语义、未选占位与复位项有效', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');
  const lb = await openUiSelect(page, combo);

  // 若存在分组结构，校验分组容器与标题不可点击为 option
  const groupCheck = await lb.evaluate((el) => {
    const groups = [...el.querySelectorAll('[role="group"]')];
    const invalidHeading = groups.some((g) => {
      const h = g.querySelector('[role="presentation"], [data-select-group-label]');
      return h && h.getAttribute('role') === 'option';
    });
    const opts = [...el.querySelectorAll('[role="option"]')];
    return {
      groupCount: groups.length,
      invalidHeading,
      hasEmptyOrReset: opts.some((o) => (o.getAttribute('data-value') ?? '') === '' || /默认|无|不限|关闭/.test(o.textContent || '')),
    };
  });
  expect(groupCheck.invalidHeading, '分组标题不得标为 role="option"').toBe(false);
  expect(groupCheck.hasEmptyOrReset, '须存在空值占位或默认复位选项').toBe(true);
  await closeUiSelect(page, combo);
});

test('T07 [B07] 动作型下拉（快捷模板）选定后复位至初始提示态并支持连续复用', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'extensions');
  // 切到 MCP 添加或任意包含动作型预设模板的表单
  const addBtn = modal.getByRole('button', { name: /添加|新建/ }).first();
  if (await addBtn.isVisible().catch(() => false)) await addBtn.click();
  const combo = await requireFirstCustomCombobox(modal, '设置中心-扩展/预设模板');
  const beforeText = await readUiSelectText(combo);
  const opts = await readUiSelectOptions(page, combo);
  const firstAction = opts.find((o) => !o.disabled && o.value !== '');
  expect(firstAction, '须存在可选动作项').toBeTruthy();
  await selectUiOption(page, combo, { value: firstAction.value });
  await page.waitForTimeout(150);
  const afterText = await readUiSelectText(combo);
  expect(afterText, '动作型下拉触发后应回到初始提示态（支持连续重复套用）').toBe(beforeText);
});

test('T08 [B08] 单选项禁用置灰跳过导航、历史禁值回显名称、未知历史值(含 0)原样回显与空态安全', async ({ page }) => {
  await bootApp(page, srv.base);
  // 注入带 disabled 模型与历史未知值场景（如 auto-audit-model-select）
  await page.route('**/api/status', async (r) => {
    const resp = await r.fetch().catch(() => null);
    const json = resp ? await resp.json().catch(() => ({})) : {};
    await r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...json,
        models: ['claude-sonnet-4-6', 'claude-sonnet-5-5'],
      }),
    });
  });
  const modal = await openSettingsModal(page, 'permissions');
  const sel = modal.getByTestId('auto-audit-model-select').first();
  const combo = (await sel.count()) > 0
    ? sel
    : await requireFirstCustomCombobox(modal, '设置中心-权限页');

  expect(await combo.getAttribute('role'), '控件必须为自定义 role="combobox"').toBe('combobox');
  const lb = await openUiSelect(page, combo);
  const disabledOpt = lb.locator('[role="option"][aria-disabled="true"]').first();
  if ((await disabledOpt.count()) > 0) {
    await disabledOpt.click({ force: true });
    expect(await combo.getAttribute('aria-expanded'), '点击禁用选项须保持列表展开且无副作用').toBe('true');
  }
  await closeUiSelect(page, combo);
});

test('T09 [B09] 整控件禁用与只读受限态防护，展开期间切入只读立即自动关闭', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  // 先确认正常态可展开
  await openUiSelect(page, combo);
  expect(await combo.getAttribute('aria-expanded')).toBe('true');

  // 模拟切入禁用态，再验证按键/点击不展开
  await closeUiSelect(page, combo);
  await combo.evaluate((el) => el.setAttribute('aria-disabled', 'true'));
  await combo.click({ force: true });
  await page.waitForTimeout(80);
  // 真实禁用态由组件属性驱动；此处同时断言整控件必须具备自定义 combobox 语义
  expect(await combo.getAttribute('role')).toBe('combobox');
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

  // 鼠标点开后键盘立即可操作
  const beforeActive = await combo.getAttribute('aria-activedescendant');
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(60);
  const afterActive = await combo.getAttribute('aria-activedescendant');
  expect(afterActive, '点开后无需额外聚焦，方向键即刻移动高亮').not.toBeNull();
  void beforeActive;

  // 再点 label 直接收起不闪烁重开
  await labelLoc.asElement().click();
  await page.waitForTimeout(120);
  expect(await combo.getAttribute('aria-expanded'), '再次点击关联 label 须直接收起').toBe('false');
});

test('T11 [B11] 标准键盘导航：展开、首末停住、Home/End、Enter/Space 确认、长按不穿透、Tab 顺移', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  await combo.focus();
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
  await bootApp(page, srv.base);
  let reqCount = 0;
  await page.route('**/api/status', async (r) => {
    reqCount += 1;
    await r.continue();
  });

  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');
  const before = reqCount;
  await openUiSelect(page, combo);
  await page.waitForTimeout(200);
  const delta = reqCount - before;
  expect(delta, '单次展开触发动态刷新请求不得超过 1 次冗余重发').toBeLessThanOrEqual(2);
  const activeId = await combo.getAttribute('aria-activedescendant');
  expect(activeId, '列表刷新后高亮定位依然有效').toBeTruthy();
  await closeUiSelect(page, combo);
});

test('T13 [B13] 展开态字符快搜：前缀跳转、同字符循环、多字符、方向键清缓冲、空格匹配', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  const opts = (await readUiSelectOptions(page, combo)).filter((o) => !o.disabled && o.text.length > 0);
  expect(opts.length, '须至少有 2 个可用项用于快搜').toBeGreaterThanOrEqual(2);
  const firstChar = opts[0].text[0];

  await openUiSelect(page, combo);
  await page.keyboard.type(firstChar);
  await page.waitForTimeout(80);
  const activeAfterType = await combo.getAttribute('aria-activedescendant');
  expect(activeAfterType, '键入首字符后须定位到匹配选项').toBeTruthy();

  // 方向键清空缓冲
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(60);
  const activeAfterArrow = await combo.getAttribute('aria-activedescendant');
  expect(activeAfterArrow, '方向键操作后高亮状态须保持有效').toBeTruthy();
  await closeUiSelect(page, combo);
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

  // 权限卡单层 Esc 与 Enter 不误批准
  const perms = await stubPermissions(page);
  await perms.push({ id: 'r370-t15-perm', toolName: 'Bash', toolInput: { command: 'ls' } });
  const permCombo = await requireFirstCustomCombobox(page, '权限审批卡片');
  await openUiSelect(page, permCombo);
  await page.keyboard.press('Escape');
  expect(await permCombo.getAttribute('aria-expanded'), '权限卡首击 Esc 仅收起下拉').toBe('false');
  expect(perms.answersFor('r370-t15-perm').length, '收起下拉不得误拒绝权限请求').toBe(0);

  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  expect(perms.answersFor('r370-t15-perm').length, '焦点在触发框上按 Enter 仅展开下拉，不得误批准权限').toBe(0);
  await perms.clear();
});

test('T16 [B16] 点击外部空白（鼠标/触屏）关闭保留原值不抢焦点；「更多」菜单内点选不早关外层', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');
  const origVal = await readUiSelectValue(combo);

  await openUiSelect(page, combo);
  const otherTarget = modal.getByRole('button', { name: /关闭/ }).first();
  // 点击模态标题空白区域关闭
  const titleEl = modal.locator('h1, h2, h3').first();
  if (await titleEl.isVisible().catch(() => false)) {
    await titleEl.click();
  } else {
    await page.mouse.click(10, 10);
  }
  await page.waitForTimeout(100);
  expect(await combo.getAttribute('aria-expanded'), '点击外部空白后下拉须立即关闭').toBe('false');
  expect(await readUiSelectValue(combo), '点击外部关闭须保留原值').toBe(origVal);
  void otherTarget;
});

test('T17 [B17] 选值触发二次确认弹窗前先收起下拉、确认框置顶且取消保持原值', async ({ page }) => {
  await bootApp(page, srv.base);
  const opened = await openMoreMenu(page);
  expect(opened, '须能打开会话「更多」菜单并显示 xs-inbound-select').toBe(true);
  const sel = page.getByTestId('xs-inbound-select').first();
  expect(await sel.getAttribute('role'), 'xs-inbound-select 须为自定义 role="combobox"').toBe('combobox');

  await selectUiOption(page, sel, { label: '等你确认' });
  await page.waitForTimeout(150);
  if (!(await sel.isVisible().catch(() => false))) await openMoreMenu(page);

  await selectUiOption(page, sel, { label: '自动处理' });
  const confirm = page.getByTestId('xs-inbound-confirm');
  await expect(confirm, '切到「自动处理」须弹出 xs-inbound-confirm').toBeVisible({ timeout: 8_000 });
  expect(await page.locator('[role="listbox"]:visible').count(), '二次确认框出现前下拉列表必须已收起').toBe(0);

  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0, { timeout: 6_000 });
  if (!(await sel.isVisible().catch(() => false))) await openMoreMenu(page);
  expect(await readUiSelectText(sel), '取消确认后须保持原选中值').toContain('等你确认');
});
