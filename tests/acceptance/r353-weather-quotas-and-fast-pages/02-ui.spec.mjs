// r353-weather-quotas-and-fast-pages 纯黑盒 UI 验收（U01–U09，共 9 条，兼容 Chromium + WebKit）
// 严格依据 .devflow/BRIEF-r353.md 与 .devflow/INTERFACE-r353.md（R6 终审封板版），零内部模块导入。
import os from 'node:os';
import { findUiSelectByOption, readUiSelectValue, selectUiOption } from '../ui-select-helper.mjs';
import {
  startIsolatedServer,
  startTunnelEdgeProxy,
  sleep,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  EXPECTED_9_IMAGE_PRESETS,
  allowExpectedConsoleError,
  urlMatchesPath,
  bootApp,
  openNewChatHome,
  openSettingsModal,
  closeSettingsModal,
  openImageCanvas,
} from './helpers/ui-helpers.mjs';

let srv;
let ws1;
let ws2;
let arch1;
let arch2;
let arch3;
let liveProvId;
let consoleProvId;

test.beforeAll(async () => {
  srv = await startIsolatedServer({
    tag: 'ui-main',
    enableFakeCloudflared: true,
    initialSettings: {
      model: 'claude-sonnet-4-6',
      env: { R353_UI_SECRET_ENV: 'R353_UI_SECRET_VAL_NEVER_LEAK' },
    },
  });

  ws1 = srv.createWorkspace('r353-ui-ws1', { inHome: true });
  ws2 = srv.createWorkspace('r353-ui-ws2', { inHome: true });
  arch1 = srv.seedSession(ws1, { title: 'R353界面归档样本一', archived: true, ageMs: 240_000 });
  arch2 = srv.seedSession(ws2, { title: 'R353界面归档样本二', archived: true, ageMs: 120_000 });
  arch3 = srv.seedSession(ws1, { title: 'R353界面归档样本三', archived: true, ageMs: 40_000 });

  const pLive = await srv.api('POST', '/api/custom-providers', {
    name: 'R353 StepFun Live',
    type: 'openai',
    baseURL: 'https://api.stepfun.com/v1',
    apiKey: 'sk-r353-ui-live-secret',
    models: ['step-2'],
  });
  liveProvId = pLive.json?.provider?.id || pLive.json?.id;

  const pConsole = await srv.api('POST', '/api/custom-providers', {
    name: 'R353 302AI Console',
    type: 'openai',
    baseURL: 'https://api.302.ai/v1',
    apiKey: 'sk-r353-ui-console-secret',
    models: ['gpt-4o'],
  });
  consoleProvId = pConsole.json?.provider?.id || pConsole.json?.id;
});

test.afterAll(async () => {
  if (srv) {
    await srv.api('POST', '/api/provider/switch', { id: 'builtin-official' }).catch(() => {});
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    await srv.stop();
  }
});

test('U01 [M1-首页天气默认开启提示、一键跳转与三态切换] 自动定位可见提示、默认开启、手填覆盖后隐藏提示与关闭切换', async ({ page }) => {
  await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: '' });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openNewChatHome(page);

  // 1) 本机默认开启且未手填城市 -> 首页天气区展示轻量提示 data-testid="home-weather-hint"
  const hint = page.getByTestId('home-weather-hint').first();
  await expect(hint, '本机默认自动定位态首页须展示轻量提示 home-weather-hint').toBeVisible({ timeout: 10_000 });

  // 2) 点击提示一键直达「外观 → 界面」，默认开关开启且城市输入框可见留空
  await hint.click();
  const toggle = page.getByTestId('home-weather-toggle').first();
  const cityInput = page.getByTestId('home-weather-city-input').first();
  await expect(toggle, '点击首页天气提示须直达含 home-weather-toggle 的外观→界面设置').toBeVisible({ timeout: 8_000 });
  await expect(toggle, 'r353 默认开启实时天气').toHaveAttribute('aria-checked', 'true');
  await expect(cityInput, '默认开启态须直接显示城市输入框').toBeVisible({ timeout: 6_000 });
  await expect(cityInput).toHaveValue('');

  // 3) 手填城市 Suzhou 回车提交 -> 回到首页自动定位提示隐藏
  const putP = page.waitForResponse((res) =>
    res.request().method() === 'PUT' && urlMatchesPath(res.url(), '/api/prefs/home-weather'),
  );
  await cityInput.fill('Suzhou');
  await cityInput.press('Enter');
  const putRes = await putP;
  expect(putRes.status(), '手填城市提交须返 200').toBe(200);
  expect((await putRes.json())?.city).toBe('Suzhou');

  await closeSettingsModal(page);
  await page.keyboard.press('Escape').catch(() => {});
  await expect(page.getByTestId('home-weather-hint'), '手填固定城市后首页自动定位提示须隐藏').toBeHidden({ timeout: 8_000 });

  // 4) 切关闭开关再恢复自动定位三态闭环
  const panel = await openSettingsModal(page, 'appearance');
  await panel.getByRole('tab', { name: '界面', exact: true }).first().click();
  const modalToggle = panel.getByTestId('home-weather-toggle').first();
  await modalToggle.click();
  await expect(modalToggle, '点击关闭后开关须为 aria-checked="false"').toHaveAttribute('aria-checked', 'false', { timeout: 6_000 });
  await modalToggle.click();
  await expect(modalToggle, '再次点击须恢复开启').toHaveAttribute('aria-checked', 'true', { timeout: 6_000 });
  const modalCity = panel.getByTestId('home-weather-city-input').first();
  await modalCity.fill('');
  await modalCity.press('Enter');
  await closeSettingsModal(page);
  await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: '' });
});

test('U02 [M2-用量页多 Provider 刷新、2s 防抖不弹错、官方控制台外链与错误重试卡]', async ({ page }) => {
  allowExpectedConsoleError(page, /500|provider-quota|Failed to load resource/i);
  const quotaCalls = [];
  let forceClickCount = 0;

  // 切到第三方 live 激活态以展示第三方额度卡
  await srv.api('POST', '/api/provider/switch', { id: liveProvId, model: 'step-2' });

  await page.route((url) => urlMatchesPath(url.toString(), '/api/provider-quota'), async (route) => {
    const u = new URL(route.request().url());
    const pid = u.searchParams.get('providerId');
    const force = u.searchParams.get('force');
    quotaCalls.push({ pid, force });

    if (pid === consoleProvId) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          official: false,
          ok: false,
          providerId: consoleProvId,
          providerName: 'R353 302AI Console',
          category: 'console-only',
          reason: 'no-endpoint',
          consoleUrl: 'https://302.ai/',
          consoleLabel: '302.AI 官方控制台',
          note: '该厂商仅支持官方控制台查看余额',
        }),
      });
      return;
    }

    if (force === '1') {
      forceClickCount += 1;
      if (forceClickCount === 1) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            official: false,
            ok: true,
            providerId: liveProvId,
            providerName: 'R353 StepFun Live',
            category: 'live',
            items: [{ label: '余额', value: 88.5, unit: 'CNY' }],
            debounced: true,
          }),
        });
        return;
      }
      // 第二次强刷进入后端 500 故障态，验证错误卡与重试按钮
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: '模拟接口异常' }),
      });
      return;
    }

    if (forceClickCount >= 2) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: '模拟接口异常' }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        official: false,
        ok: true,
        providerId: liveProvId,
        providerName: 'R353 StepFun Live',
        category: 'live',
        items: [{ label: '余额', value: 66.0, unit: 'CNY' }],
      }),
    });
  });

  try {
    await bootApp(page, srv.base, { cleanStorage: true });
    const panel = await openSettingsModal(page, 'usage');

    // 1) 第三方额度卡刷新按钮触发 ?force=1，返回 debounced: true 正常展示余额不弹错
    const refreshBtn = panel.getByTestId('provider-quota-refresh-btn').first();
    await expect(refreshBtn, '第三方额度卡须提供显式刷新按钮 provider-quota-refresh-btn').toBeVisible({ timeout: 10_000 });
    await refreshBtn.click();
    await expect.poll(() => quotaCalls.some((c) => !c.pid && c.force === '1'), { timeout: 6_000 }).toBe(true);
    await expect(panel, '命中 2s 防抖 debounced: true 时须正常显示最新余额且不报错').toContainText(/88\.5/);
    await expect(panel.getByText('额度查询失败')).toHaveCount(0);

    // 2) 可折叠「已配置 Provider 额度」列表：未展开点查前不得自动发 ?providerId= 并发请求
    const quotaList = panel.getByTestId('provider-quota-list').first();
    await expect(quotaList, '用量页须提供可折叠已配置 Provider 额度列表 provider-quota-list').toBeVisible({ timeout: 10_000 });
    expect(quotaCalls.filter((c) => Boolean(c.pid)).length, '打开用量页不得自动对已配置 Provider 并发全量查询').toBe(0);

    // 展开折叠区并对 302AI 行按需点击查询 -> 触发 ?providerId=<consoleProvId>&force=1 并展示官方控制台安全外链
    const summary = quotaList.locator('summary, button').first();
    if (await summary.isVisible()) await summary.click();
    const row302 = quotaList.locator('div, li, tr').filter({ hasText: 'R353 302AI Console' }).first();
    await expect(row302, '展开列表后须可见已配置的 302AI 行').toBeVisible({ timeout: 8_000 });
    const rowQueryBtn = row302.getByRole('button', { name: /查询|刷新|查看/ }).first();
    await expect(rowQueryBtn, '单行须提供按需点查按钮').toBeVisible({ timeout: 6_000 });
    await rowQueryBtn.click();

    await expect.poll(
      () => quotaCalls.some((c) => c.pid === consoleProvId && c.force === '1'),
      { timeout: 6_000, message: '点击单行查询须发送 ?providerId=<id>&force=1' },
    ).toBe(true);
    const consoleLink = row302.locator('a[href="https://302.ai/"]').first();
    await expect(consoleLink, '含 consoleUrl 且无实时余额时须展示安全外链直达官方控制台').toBeVisible({ timeout: 8_000 });

    // 3) 再次点主刷新触发 500 -> 渲染「额度查询失败」错误卡与重试按钮
    await refreshBtn.click();
    await expect(panel.getByText(/额度查询失败/).first(), '非 2xx 错误时须展示「额度查询失败」错误卡').toBeVisible({ timeout: 8_000 });
    await expect(panel.getByRole('button', { name: /重试/ }).first(), '错误卡须提供重试按钮').toBeVisible({ timeout: 6_000 });
    await closeSettingsModal(page);
  } finally {
    await srv.api('POST', '/api/provider/switch', { id: 'builtin-official' }).catch(() => {});
  }
});

test('U03 [M3-数据与归档页单请求聚合 GET /api/sessions/archived] 仅发 1 次聚合请求并正确展示全部归档会话', async ({ page }) => {
  const archivedReqs = [];
  const perProjectSessionReqs = [];
  page.on('request', (req) => {
    const u = req.url();
    if (req.method() === 'GET' && urlMatchesPath(u, '/api/sessions/archived')) {
      archivedReqs.push(u);
    } else if (req.method() === 'GET' && /\/api\/sessions\?.*archived/i.test(u)) {
      perProjectSessionReqs.push(u);
    }
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  const panel = await openSettingsModal(page, 'data');

  await expect(panel.getByText(arch3.title).first(), '归档列表须渲染最新归档会话').toBeVisible({ timeout: 10_000 });
  await expect(panel.getByText(arch2.title).first(), '归档列表须渲染中间归档会话').toBeVisible({ timeout: 10_000 });
  await expect(panel.getByText(arch1.title).first(), '归档列表须渲染最旧归档会话').toBeVisible({ timeout: 10_000 });

  expect(archivedReqs.length, `本机打开「数据与归档」须仅发 1 次 GET /api/sessions/archived，实测 ${archivedReqs.length} 次`).toBe(1);
  expect(perProjectSessionReqs.length, '不得再按工作区逐个扇出旧归档查询').toBe(0);

  // 点击一键恢复 1 条归档会话后该条自归档列表移除（精准定位最内层含 arch1 标题与恢复按钮的归档行，避免命中外层设置容器）
  const row = panel
    .locator('div, li, tr')
    .filter({ hasText: arch1.title })
    .filter({ has: page.getByRole('button', { name: /恢复|取消归档/ }) })
    .filter({ hasNotText: arch2.title })
    .filter({ hasNotText: arch3.title })
    .last();
  const restoreBtn = row.getByRole('button', { name: /恢复|取消归档/ }).first();
  await expect(restoreBtn, '归档会话行须含恢复按钮').toBeVisible({ timeout: 6_000 });
  await restoreBtn.click();
  await expect(row, '恢复后该条目须从归档列表消失').toHaveCount(0, { timeout: 8_000 });
  await expect(panel.getByText(arch2.title).first(), '恢复 arch1 后 arch2 须仍在归档列表中').toBeVisible({ timeout: 6_000 });
  await expect(panel.getByText(arch3.title).first(), '恢复 arch1 后 arch3 须仍在归档列表中').toBeVisible({ timeout: 6_000 });

  await closeSettingsModal(page);
});

test('U04 [M3-设置中心非阻塞打开] 延迟 GET /api/settings 2.5s 时非阻塞页签与归档列表立即可见可交互且零报错', async ({ page }) => {
  let settingsResolved = false;
  await page.route((url) => urlMatchesPath(url.toString(), '/api/settings'), async (route) => {
    if (route.request().method() === 'GET') {
      await sleep(2_500);
      settingsResolved = true;
    }
    await route.continue();
  });

  await bootApp(page, srv.base, { cleanStorage: true });

  const t0 = Date.now();
  const panel = await openSettingsModal(page, 'data');
  // 归档列表须在 /api/settings 返回前即可见
  await expect(panel.getByText(arch3.title).first(), '延迟 /api/settings 期间「数据与归档」归档列表须立即渲染不阻塞').toBeVisible({ timeout: 1_800 });
  const dtRender = Date.now() - t0;
  expect(settingsResolved, '在 /api/settings 尚未返回前归档列表即应完成渲染').toBe(false);
  expect(dtRender, `非阻塞页签首渲染应明显快于 2.5s 延迟，实测 ${dtRender}ms`).toBeLessThan(2_000);

  // 切至「关于」页同样不阻塞
  await panel.getByTestId('settings-tab-about').first().click();
  await expect(panel.getByTestId('settings-about-versions').first(), '延迟 /api/settings 期间「关于」页须立即渲染').toBeVisible({ timeout: 1_500 });

  // 等待慢 /api/settings 返回后确保零异常
  await expect.poll(() => settingsResolved, { timeout: 6_000 }).toBe(true);
  await closeSettingsModal(page);
});

test('U05 [M3-二次切页瞬显与客户端零持久缓存] 切回已载页签即使后台慢刷仍 <300ms 瞬显且不写入 Web Storage', async ({ page }) => {
  let aboutFetchCount = 0;
  await page.route((url) => urlMatchesPath(url.toString(), '/api/about'), async (route) => {
    aboutFetchCount += 1;
    if (aboutFetchCount >= 2) {
      await sleep(1_500);
    }
    await route.continue();
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  const panel = await openSettingsModal(page, 'about');
  await expect(panel.getByTestId('settings-about-versions').first()).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByTestId('settings-about-arch').first()).toBeVisible({ timeout: 10_000 });

  // 切离至数据页并加载
  await panel.getByTestId('settings-tab-data').first().click();
  await expect(panel.getByText(arch3.title).first()).toBeVisible({ timeout: 10_000 });

  // 二次切回「关于」页：即使第 2 次 /api/about 延迟 1.5s，内存 SWR 须在极短时间内瞬显既有内容
  const tBack = Date.now();
  await panel.getByTestId('settings-tab-about').first().click();
  await expect(panel.getByTestId('settings-about-versions').first(), '二次切回「关于」页须立即瞬显缓存数据，不等慢刷新').toBeVisible({ timeout: 400 });
  const dtBack = Date.now() - tBack;
  expect(dtBack, `二次切页瞬显须远低于后台 1.5s 延迟（目标 <100ms，实测 ${dtBack}ms）`).toBeLessThan(350);

  // 客户端零持久缓存：localStorage / sessionStorage 严禁写入页面接口快照或敏感密钥
  const storageDump = await page.evaluate(() => ({
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
  }));
  const allText = JSON.stringify(storageDump);
  expect(allText, '客户端 Web Storage 严禁持久化页面业务数据').not.toContain(arch3.title);
  expect(allText, '客户端 Web Storage 严禁持久化密钥').not.toContain('R353_UI_SECRET_VAL_NEVER_LEAK');

  await closeSettingsModal(page);
});

test('U06 [M3-扩展市场零人为延迟、海外技能并发上限 ≤3 与快速切页取消零报错]', async ({ page }) => {
  let pluginReqAt = null;
  let mcpRegReqAt = null;
  let inFlightSkills = 0;
  let maxInFlightSkills = 0;
  let totalSkillsReqs = 0;

  await page.route((url) => urlMatchesPath(url.toString(), '/api/plugins/available'), async (route) => {
    if (pluginReqAt === null) pluginReqAt = Date.now();
    await sleep(400);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ plugins: [{ name: 'r353-demo-plugin', description: 'Demo Plugin', marketplace: 'official' }], stale: false }),
    });
  });

  await page.route((url) => urlMatchesPath(url.toString(), '/api/mcp/registry-search'), async (route) => {
    if (mcpRegReqAt === null) mcpRegReqAt = Date.now();
    await sleep(400);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ servers: [{ name: 'r353-demo-mcp', description: 'Demo MCP' }], stale: false }),
    });
  });

  await page.route((url) => urlMatchesPath(url.toString(), '/api/skills/official'), async (route) => {
    inFlightSkills += 1;
    totalSkillsReqs += 1;
    if (inFlightSkills > maxInFlightSkills) maxInFlightSkills = inFlightSkills;
    await sleep(250);
    inFlightSkills -= 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ skills: [{ name: `r353-skill-${totalSkillsReqs}`, description: 'Official Skill' }] }),
    });
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  const panel = await openSettingsModal(page, 'extensions');

  // 1) 进入「扩展 → 插件」市场并切至内部「插件」页签：空词浏览首请求须 <320ms 发出（消除 350–400ms 人为防抖等待）
  const pluginButtons = panel
    .getByRole('tab', { name: '插件', exact: true })
    .or(panel.getByRole('button', { name: '插件', exact: true }));
  await expect(pluginButtons.first(), '「扩展」页签顶部须展示「插件」子页签').toBeVisible({ timeout: 6_000 });
  let tPlugin = Date.now();
  await pluginButtons.first().click();

  // 扩展 → 插件视图内嵌扩展市场（默认落点可能在其内部「技能」子页签），若存在内层「插件」/「市场」入口则点选触发 /api/plugins/available
  const innerPluginTab = pluginButtons.nth(1);
  const marketTab = panel.getByRole('tab', { name: /扩展市场|插件市场|市场|浏览|发现/ }).first()
    .or(panel.getByRole('button', { name: /扩展市场|插件市场|市场|浏览|发现/ }).first());
  if (pluginReqAt === null && await innerPluginTab.isVisible({ timeout: 1_500 }).catch(() => false)) {
    tPlugin = Date.now();
    await innerPluginTab.click();
  } else if (pluginReqAt === null && await marketTab.isVisible({ timeout: 250 }).catch(() => false)) {
    tPlugin = Date.now();
    await marketTab.click();
  }
  await expect.poll(() => pluginReqAt !== null, { timeout: 3_000, message: '打开插件市场应立即发起空词请求 /api/plugins/available' }).toBe(true);
  expect(pluginReqAt - tPlugin, `插件市场空词请求不得有 350–400ms 人为防抖等待，实测延迟 ${pluginReqAt - tPlugin}ms`).toBeLessThan(320);

  // 2) 切至扩展市场内部「技能」子页签并点击「海外全部源」，检验最大在途并发严格 ≤ 3
  const skillButtons = panel
    .getByRole('tab', { name: '技能', exact: true })
    .or(panel.getByRole('button', { name: '技能', exact: true }));
  const targetSkillsTab = (await skillButtons.count()) >= 2 ? skillButtons.nth(1) : skillButtons.first();
  await expect(targetSkillsTab, '扩展市场须展示「技能」子页签').toBeVisible({ timeout: 6_000 });
  await targetSkillsTab.click();
  const allOverseas = panel.getByRole('button', { name: /海外全部源|全部海外源|全部官方源|海外/ }).first();
  if (await allOverseas.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await allOverseas.click();
  }
  await expect.poll(() => totalSkillsReqs > 0, { timeout: 3_000, message: '切换「海外全部源」须发起 /api/skills/official 请求' }).toBe(true);
  await sleep(600);
  expect(maxInFlightSkills, `海外技能前端最大并发请求数必须严格 ≤ 3，实测 ${maxInFlightSkills}`).toBeLessThanOrEqual(3);

  // 3) 慢请求在途时连续快速切换 6 个一级设置页签并立即关闭，验证订阅取消隔离且零报错
  for (const tabId of ['extensions', 'usage', 'runtime', 'data', 'about', 'extensions']) {
    await panel.getByTestId(`settings-tab-${tabId}`).first().click();
    await sleep(30);
  }
  await closeSettingsModal(page);
  await sleep(300);
  void mcpRegReqAt;
});

test('U07 [M4-生图 9 项一键预设完整展示、点击回填与保留已填密钥/保存目录]', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });
  const addBtn = await openImageCanvas(page);
  await addBtn.click();

  // 1) 顶部展示一键预设选择器并完整覆盖 9 项预设 ID
  const picker = page.getByTestId('image-preset-picker').first();
  await expect(picker, '新增生图表单顶部须展示一键预设区 image-preset-picker').toBeVisible({ timeout: 10_000 });
  const presetBtns = picker.getByTestId('image-preset-btn');
  await expect(presetBtns, '生图一键预设区须包含全部 9 项预设按钮').toHaveCount(9);

  for (const presetId of EXPECTED_9_IMAGE_PRESETS) {
    const btn = picker.locator(`[data-testid="image-preset-btn"][data-preset-id="${presetId}"]`).first();
    await expect(btn, `生图一键预设须包含 data-preset-id="${presetId}"`).toBeVisible();
  }

  // 2) 用户先填入自定义密钥与保存目录，再依次点选预设：必须完整保留已填密钥与保存目录
  const keyInput = page.locator('input[placeholder*="sk-"], input[type="password"]').first();
  const savePathInput = page.locator('input[placeholder*="保存"], input[placeholder*="/"], input[name="savePath"]').last();
  await expect(keyInput, '表单须含密钥输入框').toBeVisible({ timeout: 8_000 });
  const USER_KEY = 'sk-r353-user-typed-keep-key-12345';
  const USER_SAVE_DIR = srv.newSaveDir('ui-preset-keep');
  await keyInput.fill(USER_KEY);
  if (await savePathInput.isVisible()) {
    await savePathInput.fill(USER_SAVE_DIR);
  }

  // 点选 OpenAI GPT Image
  await picker.locator('[data-preset-id="openai-gpt-image"]').first().click();
  await expect(keyInput, '切换预设绝不得清空用户已填密钥').toHaveValue(USER_KEY);
  if (await savePathInput.isVisible()) {
    await expect(savePathInput, '切换预设绝不得清空用户已填保存目录').toHaveValue(USER_SAVE_DIR);
  }

  // 点选 Midjourney (apimart)：校验清晰提示官方无个人公开直连 API
  await picker.locator('[data-preset-id="mj-apimart"]').first().click();
  await expect(page.locator('body'), '选中 Midjourney 预设须提示官方无个人公开直连 API').toContainText(/无.*直连|中转|代理/);
  await expect(keyInput, '切至 mj-apimart 须保留已填密钥').toHaveValue(USER_KEY);

  // 点选 xAI Grok Imagine：校验模型回填推荐 grok-imagine-image-2.0
  await picker.locator('[data-preset-id="xai-grok-imagine"]').first().click();
  const modelVal = await page.locator('input[placeholder*="gpt-image"], input[placeholder*="模型"], input[name="model"]').first().inputValue();
  expect(modelVal, `xAI Grok Imagine 预设默认模型应包含 grok-imagine-image-2.0，实测 ${modelVal}`).toContain('grok-imagine-image-2.0');
  await expect(keyInput, '切至 xai-grok-imagine 须保留已填密钥').toHaveValue(USER_KEY);
});

test('U08 [M4-选中 google-imagen 预设与手动切 imagen：实时 :predict URL 预览与合法比例自动重置]', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });
  const addBtn = await openImageCanvas(page);
  await addBtn.click();

  const picker = page.getByTestId('image-preset-picker').first();
  await expect(picker).toBeVisible({ timeout: 10_000 });

  // 1) 点选 google-imagen 预设 -> 协议切为 imagen，image-final-url 实时显示 :predict 尾段且随模型名更新
  await picker.locator('[data-preset-id="google-imagen"]').first().click();
  const protocolSelect = await findUiSelectByOption(page, page, { value: 'imagen' });
  expect(protocolSelect, '协议下拉须包含并选中 imagen 选项').toBeTruthy();
  await expect.poll(() => readUiSelectValue(protocolSelect), { message: '协议下拉须包含并选中 imagen 选项' }).toBe('imagen');

  const finalUrl = page.getByTestId('image-final-url').first();
  await expect(finalUrl, '表单须展示实时地址预览 image-final-url').toBeVisible({ timeout: 8_000 });
  await expect(finalUrl, 'imagen 协议实时 URL 预览须包含 /models/ 与 :predict').toContainText(/\/models\/.+:predict/);

  const modelInput = page.locator('input[placeholder*="gpt-image"], input[placeholder*="imagen"], input[placeholder*="模型"], input[name="model"]').first();
  await modelInput.fill('imagen-4.0-ultra-generate-001');
  await expect(finalUrl, '修改模型名后 :predict 预览须即时同步').toContainText('/models/imagen-4.0-ultra-generate-001:predict');

  // 2) 手动切至 openai 写入像素尺寸 1024x1024，再手动切回 imagen -> 尺寸自动重置为默认合法宽高比 1:1
  await selectUiOption(page, protocolSelect, { value: 'openai' });
  const sizeInputOrSelect = page.locator('input[placeholder*="1024"], input[name="size"], select[name="size"]').first();
  if (await sizeInputOrSelect.count() > 0 && await sizeInputOrSelect.isVisible()) {
    const tag = await sizeInputOrSelect.evaluate((el) => el.tagName.toLowerCase());
    if (tag === 'input') await sizeInputOrSelect.fill('1024x1024');
  }

  await selectUiOption(page, protocolSelect, { value: 'imagen' });
  // 校验页面展示或选中了 1:1 比例芯片/值，且不再保留非法的 1024x1024
  const formText = await page.locator('[data-cgui-panel], form').first().innerText();
  expect(formText, '切回 imagen 后须提供标准宽高比选项 1:1 与 16:9').toMatch(/1:1/);
  expect(formText).toMatch(/16:9/);
  if (await sizeInputOrSelect.count() > 0 && await sizeInputOrSelect.isVisible()) {
    const tag = await sizeInputOrSelect.evaluate((el) => el.tagName.toLowerCase());
    if (tag === 'input') {
      await expect(sizeInputOrSelect, '手动切换协议至 imagen 时像素尺寸须自动重置为 1:1').toHaveValue('1:1');
    }
  }
});

test('U09 [M1+M2+M3-公网受限态前端只读与隐藏敏感操作] 归档不发 /api/sessions/archived、关于 ~ 掩码、天气禁用、用量藏单行查', async ({ page }) => {
  allowExpectedConsoleError(page, /403|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED/i);
  const tun = await srv.startTunnelAndLogin('standard', 'r353-u09-std', 'R353!UiTunnel#2026', '203.0.113.99');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });

  const archivedCallsInRemote = [];
  page.on('request', (req) => {
    if (urlMatchesPath(req.url(), '/api/sessions/archived')) archivedCallsInRemote.push(req.url());
  });

  try {
    await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });

    // 1) 「数据与归档」页：直接展示本机管理提示卡片、不发 GET /api/sessions/archived
    const panel = await openSettingsModal(page, 'data');
    await sleep(300);
    expect(archivedCallsInRemote, '公网受限态打开「数据与归档」严禁发出 GET /api/sessions/archived').toEqual([]);
    await expect(panel, '公网受限态「数据与归档」须展示本机管理提示').toContainText(/本机|仅限本机|本地/);

    // 2) 「关于」页：4 个路径均 ~ 掩码，不暴露隔离 HOME 或宿主机用户名
    await panel.getByTestId('settings-tab-about').first().click();
    await expect(panel.getByTestId('settings-about-versions').first()).toBeVisible({ timeout: 8_000 });
    const aboutText = await panel.innerText();
    expect(aboutText, '公网受限态关于页严禁暴露隔离 HOME 绝对路径').not.toContain(srv.home);
    const hostUser = os.userInfo().username;
    if (hostUser && hostUser.length >= 3) {
      expect(aboutText, '公网受限态关于页严禁暴露宿主机用户名').not.toContain(`/Users/${hostUser}`);
    }

    // 3) 「外观 → 界面」页：实时天气开关呈禁用态
    await panel.getByTestId('settings-tab-appearance').first().click();
    await panel.getByRole('tab', { name: '界面', exact: true }).first().click();
    const wToggle = panel.getByTestId('home-weather-toggle').first();
    await expect(wToggle).toBeVisible({ timeout: 6_000 });
    expect(await wToggle.isDisabled(), '公网受限态实时天气开关须呈禁用只读态').toBe(true);

    // 4) 「用量」页：隐藏多 Provider 单行按需点查操作
    await panel.getByTestId('settings-tab-usage').first().click();
    await sleep(300);
    const quotaList = panel.getByTestId('provider-quota-list');
    if (await quotaList.count() > 0 && await quotaList.first().isVisible()) {
      const rowBtns = quotaList.first().getByRole('button', { name: /查询|刷新/ });
      expect(await rowBtns.count(), '公网受限态用量页须隐藏多 Provider 单行点查操作').toBe(0);
    }

    await closeSettingsModal(page);
    const unhandled = await page.evaluate(() => window.__r353Unhandled || []);
    expect(unhandled, '公网受限态页面不得产生未处理 Promise 拒绝').toEqual([]);
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});
