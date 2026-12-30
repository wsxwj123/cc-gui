// r321-doctor-and-mcp-arg-rules 前端页面端到端黑盒验收测试（T20–T22）
// 每条用例起完全隔离的临时后端（端口 6771–6799 动态探测，绝不触碰 6677/6689/6710/8788/8789/8798/8799）。
// 运行前需在工作树构建前端产物：cd client && npx vite build
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { findUiSelectByOption, readUiSelectOptions } from '../ui-select-helper.mjs';
import {
  WORKTREE,
  createIsolatedServer,
  makeStandardDoctorReport,
} from './helpers/harness.mjs';

const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获异常 (pageerror)').toEqual([]);
  },
});

async function prepareCleanApp(page, baseUrl) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch {}
  });
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 30_000 });
  for (const label of ['关闭指引', '跳过', '稍后', '知道了', '已知晓']) {
    const btn = page.getByRole('button', { name: label, exact: true }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click().catch(() => {});
      await page.waitForTimeout(120);
    }
  }
}

async function openSettingsTab(page, tabName) {
  const searchBox = page.getByPlaceholder(/搜索设置/).first();
  if (!(await searchBox.isVisible().catch(() => false))) {
    const settingsBtn = page.locator('[data-cgui="settings-btn"]').first();
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click();
    } else {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+0' : 'Control+0');
    }
    await expect(searchBox).toBeVisible({ timeout: 15_000 });
  }
  const tab = page.getByRole('tab', { name: new RegExp(`^${tabName}$`) })
    .or(page.locator('button').filter({ hasText: new RegExp(`^${tabName}$`) }))
    .first();
  await expect(tab, `设置面板应包含「${tabName}」页签`).toBeVisible({ timeout: 10_000 });
  await tab.click();
}

test.beforeAll(() => {
  expect(
    fs.existsSync(DIST_INDEX),
    `前端静态产物不存在（${DIST_INDEX}），请先在工作树运行 cd client && npx vite build`,
  ).toBe(true);
});

test('T20 [前端·设置环境页诊断区] 默认不自动跑doctor、展示CLAUDE_CONFIG_DIR告警与损坏只读清单、手动点击doctor展示401说明与脱敏原文', async ({ page }) => {
  const inst = await createIsolatedServer('ui-t20', {
    extraEnv: { CLAUDE_CONFIG_DIR: '~/ui-bad-cfg' },
    doctorConfig: {
      mode: 'raw',
      stdout: makeStandardDoctorReport({
        connectivityLine: 'API (api.anthropic.com): answered HTTP 401 in 42 ms',
        warnings: ['UI doctor warning sample sk-ant-api03-SHOULD_MASK_UI'],
      }),
      exitCode: 0,
    },
  });

  try {
    // 构造损坏 agent 与 skill 供本地只读清单展示
    fs.mkdirSync(path.join(inst.home, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(inst.home, '.claude', 'agents', 'broken-ui-agent.md'), 'missing frontmatter', 'utf8');
    fs.mkdirSync(path.join(inst.home, '.claude', 'skills', 'broken-ui-skill'), { recursive: true });

    await prepareCleanApp(page, inst.base);
    await openSettingsTab(page, '环境');

    // 1) 原有环境检查立即可见，且默认不自动执行耗时的 claude doctor
    await expect(page.getByText(/Node\.js/).first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(800);
    expect(inst.readCliLogs().filter((x) => x.kind === 'doctor').length, '打开环境页默认绝不自动执行 claude doctor').toBe(0);

    // 2) CLAUDE_CONFIG_DIR 告警区：显示脱敏原值与修复指引
    await expect(page.getByText(/CLAUDE_CONFIG_DIR/).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/~\/ui-bad-cfg/).first()).toBeVisible();

    // 3) 损坏配置清单区：展示只读声明与损坏条目
    await expect(page.getByText(/只读扫描，不会自动修改或删除文件/)).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/broken-ui-agent\.md/).first()).toBeVisible();

    // 4) 手动点击「运行 claude doctor」：完成后展示连通性 HTTP 401 说明与脱敏原文
    const runBtn = page.getByRole('button', { name: /运行.*claude doctor/i }).first();
    await expect(runBtn).toBeVisible();
    await runBtn.click();

    await expect(page.getByText(/端点已应答，探测不携带 API Key/)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/UI doctor warning sample/).first()).toBeVisible();

    // 展开脱敏原文并断言不含未脱敏密钥
    const rawToggle = page.getByText(/原文|原始输出|raw/i).first();
    if (await rawToggle.isVisible().catch(() => false)) {
      await rawToggle.click().catch(() => {});
    }
    const pageText = await page.evaluate(() => document.body.innerText || '');
    expect(pageText.includes('SHOULD_MASK_UI'), '前端展示的 doctor 输出绝不可含未脱敏密钥').toBe(false);
  } finally {
    await inst.stop();
  }
});

test('T21 [前端·权限规则页] 三栏实时校验与告警、MCP参数快捷构造器持久化刷新仍在、应用内确认删除不调原生dialog', async ({ page }) => {
  const inst = await createIsolatedServer('ui-t21');
  const nativeDialogs = [];
  page.on('dialog', async (d) => {
    nativeDialogs.push(d.message());
    await d.dismiss();
  });

  try {
    await prepareCleanApp(page, inst.base);
    await openSettingsTab(page, '权限');

    // 1) 三栏与语法说明可见
    await expect(page.getByText(/允许/).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/询问/).first()).toBeVisible();
    await expect(page.getByText(/拒绝/).first()).toBeVisible();
    await expect(page.getByText(/mcp__/).first()).toBeVisible();

    // 2) MCP 参数级规则快捷构造器（仅允许选 deny / ask，不含 allow）
    const builderSelect = await findUiSelectByOption(page, page, (o) => /拒绝.*deny|询问.*ask/i.test(o.text) || o.value === 'deny' || o.value === 'ask');
    expect(builderSelect, '应提供 MCP 参数规则快捷构造器的目标列表选择框').toBeTruthy();
    await expect(builderSelect, '应提供 MCP 参数规则快捷构造器的目标列表选择框').toBeVisible({ timeout: 10_000 });
    const builderOpts = (await readUiSelectOptions(page, builderSelect)).map((o) => o.text);
    expect(builderOpts.some((t) => /allow|允许/i.test(t)), `快捷构造器不得包含 allow 选项: ${JSON.stringify(builderOpts)}`).toBe(false);

    // 填写服务器名、工具名、参数名、匹配模式并添加
    const serverInput = page.getByPlaceholder(/服务器|server/i).first();
    const toolInput = page.getByPlaceholder(/工具|tool/i).first();
    const paramInput = page.getByPlaceholder(/参数|param/i).first();
    const patternInput = page.getByPlaceholder(/模式|匹配|pattern|acme/i).first();
    await serverInput.fill('demo');
    await toolInput.fill('ping');
    await paramInput.fill('repo');
    await patternInput.fill('prod*');

    const expectedRule = 'mcp__demo__ping(repo:prod*)';
    await expect(page.getByText(expectedRule).first(), '构造器应实时预览拼接规则').toBeVisible();

    const builderSection = page.locator('section, div, form')
      .filter({ has: builderSelect })
      .filter({ has: serverInput })
      .filter({ hasText: expectedRule })
      .filter({ has: page.getByRole('button', { name: /添加.*规则|加入/ }) })
      .last();
    const builderAddBtn = builderSection.getByRole('button', { name: /添加.*规则|加入/ }).first();
    await builderAddBtn.click();

    // 校验已展示徽章且落盘
    await expect(page.getByText(expectedRule).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/MCP 参数/).first()).toBeVisible();
    await expect.poll(() => {
      const saved = inst.readSettingsJson();
      return Boolean(saved?.permissions?.deny?.includes(expectedRule) || saved?.permissions?.ask?.includes(expectedRule));
    }, { timeout: 10_000 }).toBe(true);

    // 3) 刷新页面后规则仍在
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 30_000 });
    await openSettingsTab(page, '权限');
    await expect(page.getByText(expectedRule).first(), '刷新后持久化的 MCP 参数规则应仍在').toBeVisible({ timeout: 10_000 });

    // 4) 实时校验：在 allow 栏输入带括号 MCP 规则 → 即时报错且禁用「添加」按钮；在 deny 栏输入盘符歧义规则 → 显示非阻断提醒且允许添加
    const allowSection = page.locator('section, div')
      .filter({ hasText: /允许/ })
      .filter({ has: page.locator('input[type="text"], input:not([type])') })
      .filter({ has: page.getByRole('button', { name: /添加/ }) })
      .last();
    const allowBox = allowSection.locator('input[type="text"], input:not([type])').first();
    await allowBox.fill('mcp__demo__ping(repo:acme*)');
    await expect(allowSection.getByRole('button', { name: /添加/ }).first(), 'allow 栏输入非法参数规则必须禁用「添加」').toBeDisabled({ timeout: 5_000 });
    await allowBox.fill('');

    const denySection = page.locator('section, div')
      .filter({ hasText: /拒绝/ })
      .filter({ has: page.locator('input[type="text"], input:not([type])') })
      .filter({ has: page.getByRole('button', { name: /添加/ }) })
      .last();
    const denyBox = denySection.locator('input[type="text"], input:not([type])').first();
    await denyBox.fill('mcp__demo__ping(C:/secret/*)');
    await expect(denySection.getByRole('button', { name: /添加/ }).first(), 'deny 栏盘符歧义属于非阻断提醒，不应禁用「添加」').toBeEnabled({ timeout: 5_000 });
    await denyBox.fill('');

    // 5) 删除规则走应用内确认框，绝不触发浏览器原生 confirm
    const ruleRow = page.locator('li, div').filter({ hasText: expectedRule }).filter({ has: page.getByRole('button', { name: /删除/ }) }).last();
    await ruleRow.getByRole('button', { name: /删除/ }).first().click();
    const confirmHost = page.locator('[data-cgui-confirm], [role="dialog"]').filter({ hasText: /删除|确认/ }).last();
    await expect(confirmHost, '删除规则应弹出应用内确认对话框').toBeVisible({ timeout: 10_000 });
    await confirmHost.getByRole('button', { name: /确认|删除/ }).last().click();

    expect(nativeDialogs, '删除规则绝不可调用浏览器原生 window.confirm').toEqual([]);
    await expect.poll(() => {
      const saved = inst.readSettingsJson();
      return !(saved?.permissions?.deny?.includes(expectedRule) || saved?.permissions?.ask?.includes(expectedRule));
    }, { timeout: 10_000 }).toBe(true);
  } finally {
    await inst.stop();
  }
});

test('T22 [前端·MCP面板快捷入口] 工具面板MCP页签提供轻量「权限规则」按钮并跳转打开设置权限区', async ({ page }) => {
  const inst = await createIsolatedServer('ui-t22');
  try {
    await prepareCleanApp(page, inst.base);

    // 打开右侧工具面板 → MCP 服务器页签
    const toolsDockBtn = page.locator('[data-cgui="panel-dock"] button[title*="工具"], [data-cgui="panel-dock"] button[title*="MCP"]').first();
    await expect(toolsDockBtn).toBeVisible({ timeout: 15_000 });
    await toolsDockBtn.click();

    const mcpTab = page.getByRole('tab', { name: /MCP/ }).first();
    await expect(mcpTab).toBeVisible({ timeout: 10_000 });
    await mcpTab.click();

    const jumpBtn = page.getByRole('button', { name: /权限规则/ }).first();
    await expect(jumpBtn, 'MCP 面板应提供轻量「权限规则」跳转按钮').toBeVisible({ timeout: 10_000 });
    await jumpBtn.click();

    // 断言自动打开设置并跳转至权限规则区
    await expect(page.getByPlaceholder(/搜索设置/).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/拒绝/).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/mcp__/).first()).toBeVisible();
  } finally {
    await inst.stop();
  }
});
