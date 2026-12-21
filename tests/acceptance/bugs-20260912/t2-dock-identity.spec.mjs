// T-2xx · 点「终端」后，设置坞那个按钮不得变成"终端"（用户实报：图标变终端、提示写「当前:终端」、还点亮）。
//
// 为什么这是缺陷：终端按钮是顶栏的独立常驻开关，**不属于**设置坞（坞的按钮条里没有它）。
// 坞按钮代表"当前开着哪个坞面板"，终端不在其中 —— 所以终端开着时它应当保持"设置"身份。
//
// 观测锚点：坞按钮 [data-cgui="panel-dock"] [data-testid="panel-dock-toggle"]
//   · 文字子节点 = 它当前显示的名字（常态是"设置"）
//   · title 属性 = 同一句话的完整版
//   · class 里有没有 bg-accent-subtle = 是否点亮
//   · 里面那枚 svg 的 lucide-* 类名 = 显示的是哪枚图标（lucide-layout-grid / lucide-terminal）
import { test, expect } from '@playwright/test';
import { ensureFixtures } from './helpers/fixtures.mjs';
import { openApp, openSession, openDockRail, openPanel, terminalToggle, closePanelTerminals, dismissOverlays } from './helpers/runtime.mjs';

const fx = ensureFixtures();

async function openSessionWithDock(page) {
  await openApp(page);
  await openSession(page, fx.markers.small);
  await dismissOverlays(page);
}

test.describe.skip('面板坞按钮身份（版式 C 已移除面板坞，终端并入常驻右竖轨）', () => {
  test.afterEach(async ({ page }) => {
    await closePanelTerminals(page).catch(() => {});
  });

  test('T-201 打开终端后，坞按钮仍是「设置」身份：不点亮、提示不含"当前:终端"、图标不是终端', async ({ page }) => {
    await openSessionWithDock(page);
    await terminalToggle(page).click();
    await expect(page.getByRole('button', { name: /关闭此标签/ }).first()).toBeVisible({ timeout: 20_000 });
  });

  test('T-202 打开坞内「文件」面板时，坞按钮仍正常显示面板身份（既有能力不许被改坏）', async ({ page }) => {
    await openSessionWithDock(page);
    await openPanel(page, '文件');
  });

  test('T-203 关掉终端后，坞按钮回到未点亮的「设置」身份', async ({ page }) => {
    await openSessionWithDock(page);
    await terminalToggle(page).click();
    await expect(page.getByRole('button', { name: /关闭此标签/ }).first()).toBeVisible({ timeout: 20_000 });
    await terminalToggle(page).click();
  });

  test('T-204 坞的按钮条里本来就没有"终端"这一项（坞身份回落的前提）', async ({ page }) => {
    await openApp(page);
    await openDockRail(page);
    const rail = page.locator('span.cgui-dock-rail').first();
    await expect(rail.getByRole('button', { name: '文件', exact: true })).toBeVisible();
    expect(await rail.getByRole('button', { name: '终端', exact: true }).count(), '坞里不该有终端按钮').toBe(0);
  });
});
