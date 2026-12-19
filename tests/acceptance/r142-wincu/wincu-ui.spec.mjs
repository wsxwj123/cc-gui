// r142-wincu / U-* —— 界面层（r250 新接口）。
//
// 旧引擎的 inputMode 五档副标题与降级提示条、Windows「准备环境」按钮与 POST /prepare、
// 不支持平台占位卡均随 r250 删除（INTERFACE §2.1 只保留新卡片状态与「安装」「卸载」「环境自检」）；
// 对应旧用例 U-02/U-03/U-04/U-06 无对应物，已删除。
//
// 跑法:tests/acceptance/r142-wincu/run-isolated.sh --platform win32 --ui / --platform darwin --ui
import { test, expect } from '@playwright/test';
import { dismissOverlays, openPanel } from '../bugs-20260912/helpers/runtime.mjs';
import { api, platform, uiBase, EnvironmentBlocked } from './helpers/harness.mjs';

async function openCard(page) {
  const status = await api('/api/computer-use/status');
  if (status.status !== 200) throw new EnvironmentBlocked(`/api/computer-use/status 不可用(HTTP ${status.status})`);
  await page.goto(uiBase(), { waitUntil: 'domcontentloaded' });
  await dismissOverlays(page);
  await openPanel(page, '工具');
  const tab = page.getByRole('tab', { name: 'MCP 服务器' });
  await expect(tab, '工具面板要挂出来').toBeVisible({ timeout: 20_000 });
  if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click();
  return status.body;
}

test('U-01 卡片必须存在(非 macOS 也不许整张消失):有「安装」按钮与第三方开关', async ({ page }) => {
  await openCard(page);
  await expect(page.getByRole('button', { name: '安装', exact: true }).first(),
    '§2.1:电脑操控卡片在 Windows 上也必须渲染安装入口').toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('cu-thirdparty-toggle'), '§2.1:第三方模型会话开关').toBeVisible({ timeout: 10_000 });
});

test('U-05 macOS:已删除的「准备环境」按钮不再出现,仍有「安装」按钮', async ({ page }) => {
  if (platform() !== 'darwin') throw new EnvironmentBlocked('本用例要求 CGUI_TEST_PLATFORM=darwin');
  await openCard(page);
  await expect(page.getByRole('button', { name: '准备环境', exact: true }), '§2.1:「准备环境」按钮应删除').toHaveCount(0);
  await expect(page.getByRole('button', { name: '安装', exact: true }).first(), '卡片仍应渲染安装按钮').toBeVisible({ timeout: 20_000 });
});
