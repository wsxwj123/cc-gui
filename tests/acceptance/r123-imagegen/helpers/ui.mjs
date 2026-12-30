// r123 界面操作层:只按用户看得见的东西 + INTERFACE-r123 公布的 data-testid 定位。
// 入口(探路实测):顶栏面板坞「生图」→ 面板头「生图（自定义生图 provider）」;
//   「新增生图 provider」按钮(title)打开提供方表单:名称 / 协议 select(openai|gemini|chat|mj|mj-proxy)/
//   接口地址 input(placeholder https://api.example.com/v1)/ 密钥 / 模型 input(placeholder gpt-image-2)…;
//   面板里另有「任务列表」页签(历史条目在这里)。
import { expect } from '@playwright/test';

export const UI_BASE = process.env.R123_UI_BASE || '';

export async function prime(page) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ } });
  for (const url of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(url, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ hasUpdate: false, localBuild: true }) }));
  }
}

/** 进应用并压掉一次性浮层。 */
export async function boot(page) {
  await prime(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 40_000 });
  await dismissOverlays(page);
}

/** 反复点掉「稍后 / 以后再说 / 已知晓」这类一次性浮层。 */
export async function dismissOverlays(page, passes = 6) {
  for (let i = 0; i < passes; i += 1) {
    let hit = false;
    for (const label of ['稍后', '以后再说', '已知晓']) {
      const btn = page.locator('button').filter({ hasText: label }).last();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(120);
        hit = true;
      }
    }
    if (!hit) return;
  }
}

/** 右侧常驻竖轨里点某个面板。 */
export async function openDockPanel(page, name) {
  const btn = page.locator('[data-cgui="panel-dock"]').getByRole('button', { name, exact: true }).first();
  await expect(btn, `右侧常驻竖轨里应当有「${name}」`).toBeVisible({ timeout: 10_000 });
  await btn.click({ timeout: 8_000 });
}

export const panelHeader = (page) => page.getByText('生图（自定义生图 provider）').first();

export async function openImagePanel(page) {
  if (!(await panelHeader(page).isVisible().catch(() => false))) await openDockPanel(page, '生图');   // 已开着就别再点(会切走)
  await expect(panelHeader(page), '应打开生图面板').toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(300);
}

/** 刷新页面并等应用重新挂好(不等的话紧跟着的点击会丢)。 */
export async function reloadApp(page) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 40_000 });
  await dismissOverlays(page);
}

/** 生图面板容器 = 罩住面板头的最近的 [data-cgui-panel] 元素。 */
export const imagePanel = (page) => page.locator('[data-cgui-panel]').filter({ has: page.getByText('生图（自定义生图 provider）') }).first();

export async function openNewProviderForm(page) {
  await imagePanel(page).locator('button[title="新增生图 provider"]').first().click({ timeout: 8_000 });
  await expect(baseInput(page), '应出现提供方表单(接口地址输入框)').toBeVisible({ timeout: 10_000 });
}

export const baseInput = (page) => imagePanel(page).getByPlaceholder('https://api.example.com/v1').first();
export const modelInput = (page) => imagePanel(page).getByPlaceholder('gpt-image-2').first();
export const keyInput = (page) => imagePanel(page).getByPlaceholder('sk-…').first();
export const nameInput = (page) => imagePanel(page).getByPlaceholder('我的 gpt-image').first();
import { findUiSelectByOption, selectUiOption } from '../../ui-select-helper.mjs';

export const protocolSelect = (page) => findUiSelectByOption(page, imagePanel(page), { value: 'mj-proxy' });
export async function pickProtocol(page, value) {
  const sel = await protocolSelect(page);
  expect(sel, '生图表单须包含含 mj-proxy 选项的协议下拉').toBeTruthy();
  await selectUiOption(page, sel, { value });
}
export const finalUrl = (page) => page.locator('[data-testid="image-final-url"]');
export const addV1Button = (page) => page.locator('[data-testid="image-add-v1"]');

/** 面板里的「任务列表」页签。 */
export async function openTaskList(page) {
  await imagePanel(page).getByRole('button', { name: '任务列表', exact: true }).first().click({ timeout: 8_000 });
  await page.waitForTimeout(300);
}

export const textOf = (loc) => loc.evaluate((el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim());

// ---------------------------------------------------------------------------
// 生图页(INTERFACE E):预览区锚点 / 「清空」/ 提交新任务 / localStorage 契约
// ---------------------------------------------------------------------------
export const DISMISS_KEY = 'cgui-image-dismissed-preview';
export const previewShot = (page) => imagePanel(page).locator('[data-testid="image-preview-shot"]');
export const clearButton = (page) => imagePanel(page).getByRole('button', { name: /清空/ }).first();
export const imageTab = (page) => imagePanel(page).getByRole('button', { name: '生图', exact: true }).first();
export const promptBox = (page) => imagePanel(page).getByPlaceholder('描述你想要的画面…').first();
export const generateButton = (page) => imagePanel(page).getByRole('button', { name: '生成', exact: true }).first();
/** 生图页的提供方下拉 = 含某个提供方 id 选项的那个下拉框。 */
export const providerSelect = (page, providerId) => findUiSelectByOption(page, imagePanel(page), { value: providerId });
export async function pickProvider(page, providerId) {
  const sel = await providerSelect(page, providerId);
  expect(sel, `生图页的提供方下拉里应有 ${providerId}`).toBeTruthy();
  await selectUiOption(page, sel, { value: providerId });
}
export const readDismissKey = (page) => page.evaluate((k) => localStorage.getItem(k), DISMISS_KEY);
/** 导航前预置该键(null = 删掉这个键)。注意会在每次导航(含刷新)前重放。 */
export async function presetDismissKey(page, value) {
  await page.addInitScript(([k, v]) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* 忽略 */ } }, [DISMISS_KEY, value]);
}
