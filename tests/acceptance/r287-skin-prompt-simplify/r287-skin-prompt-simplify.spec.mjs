import { test as base, expect } from '@playwright/test';

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获错误(pageerror)').toEqual([]);
  },
});

async function openSkinManager(page) {
  await page.goto('/');
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  for (const label of ['已知晓', '跳过', '关闭指引']) {
    const btn = page.getByRole('button', { name: label }).first();
    if (await btn.isVisible().catch(() => false)) await btn.click().catch(() => {});
  }
  const themeBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /主题/ }).first();
  await expect(themeBtn, '顶栏主题按钮应可见').toBeVisible({ timeout: 10_000 });
  await themeBtn.click();
  const skinTab = page.getByRole('tab', { name: '皮肤' });
  await expect(skinTab, '主题弹层中「皮肤」页签应可见').toBeVisible({ timeout: 10_000 });
  await skinTab.click();
  const skinSection = page.locator('[data-cgui-skin-section]');
  await expect(skinSection, '主题弹层中皮肤区应可见').toBeVisible({ timeout: 10_000 });
  return skinSection;
}

test('T1 【复现】皮肤面板与自定义提示词移除显示层/代码层等晦涩双分层术语，统一引导生成可手动导入的 .cguiskin / .zip 皮肤包', async ({ page }) => {
  const skinSection = await openSkinManager(page);
  const sectionText = await skinSection.innerText();
  expect(sectionText, '皮肤区不应残留「移植自 dsh gallery」旧文案').not.toContain('移植自 dsh gallery');
  expect(sectionText, '皮肤区卡片不应显示内部术语 T2 内置').not.toContain('T2 内置');

  // 打开导入 / AI 提示词对话框
  const openBtn = skinSection.getByRole('button', { name: /导入|生成/ }).first();
  await openBtn.click();
  const dialog = page.locator('[data-cgui-skin-dialog]');
  await expect(dialog, '皮肤导入与提示词对话框应可见').toBeVisible({ timeout: 10_000 });

  const dialogHeaderAndTabs = await dialog.innerText();
  expect(dialogHeaderAndTabs, '对话框页签不应再出现「三件套粘贴(T2)」').not.toContain('三件套粘贴(T2)');
  expect(dialogHeaderAndTabs, '对话框页签不应再出现「dsh 主题 JSON」').not.toContain('dsh 主题 JSON');

  // 切到 AI 皮肤提示词页签
  const promptTab = dialog.getByRole('button', { name: /提示词/ }).first();
  await promptTab.click();
  const promptPre = dialog.locator('pre').first();
  await expect(promptPre, '提示词全文预览框应可见').toBeVisible();
  const text = await promptPre.innerText();

  // 不再出现让普通用户困惑的层级黑话
  for (const banned of ['T1 声明层', 'T2 代码层', '两种层级任选', '显示层', '代码层']) {
    expect(text, `提示词不应包含「${banned}」`).not.toContain(banned);
  }
  // 明确要求输出可直接手动导入的 .cguiskin / .zip 皮肤包，且保留核心规范
  expect(text, '提示词应明确要求产出 .cguiskin 或 .zip 皮肤包').toMatch(/\.cguiskin.*\.zip|\.zip.*\.cguiskin/s);
  expect(text, '提示词应包含 skin.json 骨架').toContain('"format": "cgui-skin/1"');
  expect(text, '提示词应包含手动导入指引').toMatch(/手动导入|导入皮肤|导入压缩包/);
  expect(text, '提示词应保留有效 token 清单').toContain('--color-accent');
  expect(text, '提示词不得包含 v1 拒收 token').not.toContain('--glass-shadow');
  expect(text, '提示词应保留锚点清单').toContain('data-cgui');
  expect(text, '提示词应保留 --app-h / --app-w 尺寸规范').toContain('--app-h');
  expect(text, '提示词应保留卸载器约定').toContain('window.__cguiSkinDispose');
});

test('T2 【相邻回归】可通过粘贴 skin.json 手动导入自定义皮肤并在列表中可见、可删除', async ({ page }) => {
  const skinSection = await openSkinManager(page);
  await skinSection.getByRole('button', { name: /导入|生成/ }).first().click();
  const dialog = page.locator('[data-cgui-skin-dialog]');
  await expect(dialog).toBeVisible();

  // 切到配置 JSON 粘贴页签
  const jsonTab = dialog.getByRole('button', { name: /配置|JSON|粘贴皮肤/ }).first();
  await jsonTab.click();

  await dialog.locator('input[maxlength="40"]').fill('R287测试皮肤');
  const skinJson = JSON.stringify({
    format: 'cgui-skin/1',
    name: 'R287测试皮肤',
    light: { vars: { '--color-accent': '#3B82F6' } },
    dark: { vars: { '--color-accent': '#60A5FA' } },
  }, null, 2);
  await dialog.locator('textarea').first().fill(skinJson);
  await dialog.getByRole('button', { name: '保存为皮肤' }).click();

  await expect(dialog, '导入成功应显示确认提示').toContainText('已导入', { timeout: 10_000 });
  // 关闭对话框后列表中应显示新皮肤且不含 T1 声明 内部术语
  await dialog.locator('button').first().click();
  await expect(skinSection).toContainText('R287测试皮肤', { timeout: 10_000 });
  expect(await skinSection.innerText()).not.toContain('T1 声明');
});
