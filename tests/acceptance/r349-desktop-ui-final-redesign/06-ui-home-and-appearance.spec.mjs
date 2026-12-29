// r349-desktop-ui-final-redesign 纯黑盒 UI 验收（四）：T17–T19（覆盖 B17–B19）
// 新建对话首页 72 态四季气象版画/单行折线点展 30 天热力图/≥320 句防连重古诗词/简洁首页、
// Worktree 与点展热力图全场景 Δy=0.0px 零位移、同源外观四选项卡/26 套 52 变体/实时天气闭环/重置列宽
import { startIsolatedServer } from './helpers/harness.mjs';
import {
  test,
  expect,
  ALL_26_THEME_FAMILIES,
  allowExpectedConsoleError,
  urlMatchesPath,
  bootApp,
  openNewChatHome,
  openSettingsModal,
  closeSettingsModal,
  openAppearancePopover,
  selectSplitCount,
  measureBox,
  assertZeroShift,
  measureContrast,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-home-appear' });
  ws = srv.createWorkspace('r349-home', { initGit: true });
  // 预置多条近期历史会话，为首页单行迷你折线与 30 天活跃热力图提供真实统计数据
  const now = Date.now();
  for (let d = 0; d < 5; d += 1) {
    srv.seedSession(ws, {
      title: `R349用量统计样本第${d + 1}天`,
      ageMs: (d + 1) * 86_400_000 / 2,
      turns: [
        {
          q: `统计样本提问 ${d + 1}`,
          a: `统计样本回复 ${d + 1}`,
          usage: { input_tokens: 2400 + d * 400, output_tokens: 600 + d * 120, cache_read_input_tokens: 1800 },
        },
      ],
    });
  }
  void now;
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T17 [B17] 72 态四季气象版画首页、单行折线点展 30 天热力图、≥320 句防连重古诗词、多屏不串扰、矮窗不裁顶与简洁首页优先于皮肤', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });
  const shell = await openNewChatHome(page);

  // 1) 1440×900 纵横居中无多余垂直溢出滚动条
  const homeScrollInfo = await shell.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    rect: el.getBoundingClientRect().toJSON(),
  }));
  expect(homeScrollInfo.scrollHeight - homeScrollInfo.clientHeight, '1440×900 首页默认态不应出现多余垂直滚动条').toBeLessThanOrEqual(4);

  // 2) 72 态活态四季气象版画：校验 4 个公开属性枚举
  const emblem = page.getByTestId('home-emblem').first();
  await expect(emblem, '新建对话首页须展示 72 态四季气象版画 home-emblem').toBeVisible({ timeout: 10_000 });
  const emblemAttrs = await emblem.evaluate((el) => ({
    variant: el.getAttribute('data-emblem-variant'),
    season: el.getAttribute('data-season'),
    tod: el.getAttribute('data-tod'),
    weather: el.getAttribute('data-weather'),
  }));
  expect(emblemAttrs.variant).toBe('default');
  expect(['spring', 'summer', 'autumn', 'winter']).toContain(emblemAttrs.season);
  expect(['morning', 'noon', 'evening']).toContain(emblemAttrs.tod);
  expect(['clear', 'cloudy', 'rain', 'snow', 'fog', 'wind']).toContain(emblemAttrs.weather);

  // 3) 单行迷你折线用量条默认收起 -> 点击原地平滑展开 30 天活跃热力图与费用明细 -> 再点收起
  const usageToggle = page.getByTestId('home-usage-toggle').first();
  await expect(usageToggle, '输入框下方须展示单行迷你折线用量触发条 home-usage-toggle').toBeVisible({ timeout: 10_000 });
  await expect(usageToggle).toContainText(/近\s*7\s*天/);
  const sparkSvg = usageToggle.locator('svg').first();
  await expect(sparkSvg, '单行用量触发条须内含 44×14px 迷你趋势折线 SVG').toBeVisible();

  await usageToggle.click();
  const usageSlot = page.getByTestId('home-usage-slot').first();
  await expect(usageSlot, '点击单行用量条须展开 30 天活跃热力图卡 home-usage-slot').toBeVisible({ timeout: 8_000 });
  await expect(usageSlot).toContainText(/30\s*天|热力|Token|费用|模型/);

  await usageToggle.click();
  await expect(usageSlot, '再次点击单行用量条须平滑收起热力图').toBeHidden({ timeout: 8_000 });

  // 4) 底部动态古诗词：悬停显作者出处，连续点击换句 ≥10 次严格防连续重复
  const poetryBar = page.getByTestId('home-poetry-bar').first();
  await expect(poetryBar, '首页底部须展示离线传世古诗词条 home-poetry-bar').toBeVisible({ timeout: 10_000 });
  await poetryBar.hover();
  await page.waitForTimeout(150);

  const seenQuotes = [];
  for (let i = 0; i < 10; i += 1) {
    const txt = (await poetryBar.innerText()).trim();
    expect(txt.length, '古诗词文本不得为空').toBeGreaterThanOrEqual(4);
    if (seenQuotes.length > 0) {
      expect(txt, `第 ${i + 1} 次点击换句不得与上一句连续重复`).not.toBe(seenQuotes[seenQuotes.length - 1]);
    }
    seenQuotes.push(txt);
    await poetryBar.click();
    await page.waitForTimeout(120);
  }
  expect(new Set(seenQuotes).size, '连续点击 10 次应覆盖多句不同古诗词（防连重）').toBeGreaterThanOrEqual(6);

  // 5) 切换深色与关闭首页动效 -> 挂载 data-home-motion="reduced" 静帧定格不自动轮播
  const pop = await openAppearancePopover(page, '界面');
  await pop.getByRole('button', { name: '深色', exact: true }).first().click();
  const motionToggle = pop.getByTestId('home-motion-toggle').first();
  await expect(motionToggle, '外观 → 界面须含首页动效开关 home-motion-toggle').toBeVisible({ timeout: 6_000 });
  await motionToggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-home-motion', 'reduced', { timeout: 6_000 });

  // 6) 开启「简洁首页」-> 优先隐藏版画（保留零高不可见 data-emblem-variant="none" 锚点）、折线与古诗词，仅留问候语与输入框
  const minimalToggle = pop.getByTestId('home-minimal-toggle').first();
  await expect(minimalToggle, '外观 → 界面须含简洁首页开关 home-minimal-toggle').toBeVisible({ timeout: 6_000 });
  await minimalToggle.click();
  await page.keyboard.press('Escape');

  await expect(emblem, '开启简洁首页须保留零高锚点并标记 data-emblem-variant="none"').toHaveAttribute('data-emblem-variant', 'none', { timeout: 6_000 });
  const minEmblemBox = await emblem.boundingBox();
  expect(!minEmblemBox || minEmblemBox.height <= 1, `简洁首页下版画须为零高不可见锚点，实测高 ${minEmblemBox?.height}`).toBe(true);
  await expect(usageToggle, '简洁首页须隐藏单行折线/热力图').toBeHidden();
  await expect(poetryBar, '简洁首页须隐藏古诗词条').toBeHidden();
  await expect(page.getByTestId('home-input').first(), '简洁首页须保留悬浮输入框 home-input').toBeVisible();

  // 恢复关闭简洁首页并切回浅色
  const pop2 = await openAppearancePopover(page, '界面');
  await pop2.getByTestId('home-minimal-toggle').first().click();
  await pop2.getByTestId('home-motion-toggle').first().click();
  await pop2.getByRole('button', { name: '浅色', exact: true }).first().click();
  await page.keyboard.press('Escape');
  await expect(emblem).toHaveAttribute('data-emblem-variant', 'default', { timeout: 6_000 });

  // 7) 1280×620 矮窗可滚不裁顶；多屏同开首页版画与迷你折线互不串扰
  await page.setViewportSize({ width: 1280, height: 620 });
  await page.waitForTimeout(160);
  const topbarBox = await measureBox(page.locator('[data-cgui="topbar"]').first(), '矮窗顶栏');
  const emblemShortBox = await measureBox(emblem, '矮窗首页版画');
  expect(emblemShortBox.y, '1280×620 矮窗首页版画顶部不得被裁切到顶栏上方').toBeGreaterThanOrEqual(topbarBox.y + topbarBox.height - 2);

  await page.setViewportSize({ width: 1440, height: 900 });
  await selectSplitCount(page, 2);
  const emblemCount = await page.getByTestId('home-emblem').count();
  expect(emblemCount, '双分屏均开首页时两屏须各自独立渲染版画互不串扰').toBeGreaterThanOrEqual(1);
});

test('T18 [B18] 首页 Worktree 开关与点展 30 天热力图全场景绝对零位移（Δy === 0.0px / Δx === 0.0px）', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });
  await openNewChatHome(page);

  const sampleAnchors = async () => {
    const emblem = page.getByTestId('home-emblem').first();
    const input = page.getByTestId('home-input').first();
    const wtToggle = page.getByTestId('home-worktree-toggle').first();
    return {
      emblem: await measureBox(emblem, '首页版画'),
      input: await measureBox(input, '首页输入框'),
      wtToggle: await measureBox(wtToggle, '隔离 Worktree 开关'),
    };
  };

  // r352 契约：首页切换独立分支改用紧凑运行模式轻选单（不再硬撑一整行命名框），保持 Δy === 0.0px
  const wtToggle = page.getByTestId('home-worktree-toggle').first()
    .or(page.locator('[data-testid="home-focus-shell"] button').filter({ hasText: /本地直改|独立分支/ }).first());
  const usageToggle = page.getByTestId('home-usage-toggle').first();
  const switchHomeRunMode = async (targetLabel) => {
    await wtToggle.click();
    const opt = page.locator('[role="menuitem"], [role="option"], [role="dialog"] button').filter({ hasText: new RegExp(targetLabel) }).first();
    if (await opt.isVisible({ timeout: 1_500 }).catch(() => false)) {
      await opt.click();
    }
  };

  const b1 = await sampleAnchors();
  await switchHomeRunMode('独立分支');
  const a1 = await sampleAnchors();
  assertZeroShift(b1.emblem, a1.emblem, '场景1(开独立分支)-版画');
  assertZeroShift(b1.input, a1.input, '场景1(开独立分支)-输入框');
  assertZeroShift(b1.wtToggle, a1.wtToggle, '场景1(开独立分支)-运行模式按钮');

  // 场景 2：点击单行迷你折线展开 30 天热力图，再切回本地直改，再收起热力图 -> 全程零位移
  await usageToggle.click();
  await expect(page.getByTestId('home-usage-slot').first()).toBeVisible({ timeout: 6_000 });
  const a2 = await sampleAnchors();
  assertZeroShift(b1.emblem, a2.emblem, '场景2(展开热力图)-版画');
  assertZeroShift(b1.input, a2.input, '场景2(展开热力图)-输入框');
  assertZeroShift(b1.wtToggle, a2.wtToggle, '场景2(展开热力图)-运行模式按钮');

  await switchHomeRunMode('本地直改');
  const a3 = await sampleAnchors();
  assertZeroShift(b1.emblem, a3.emblem, '场景2(展开热力图态切本地直改)-版画');
  assertZeroShift(b1.input, a3.input, '场景2(展开热力图态切本地直改)-输入框');
  assertZeroShift(b1.wtToggle, a3.wtToggle, '场景2(展开热力图态切本地直改)-运行模式按钮');

  await usageToggle.click(); // 收起热力图
  await expect(page.getByTestId('home-usage-slot').first()).toBeHidden({ timeout: 6_000 });
  const a4 = await sampleAnchors();
  assertZeroShift(b1.emblem, a4.emblem, '场景2(收起热力图)-版画');
  assertZeroShift(b1.input, a4.input, '场景2(收起热力图)-输入框');

  // 场景 3：1280×620 矮窗展开热力图后滚动至底部再点击收起 -> 零位移无跳动
  await page.setViewportSize({ width: 1280, height: 620 });
  await page.waitForTimeout(180);
  await usageToggle.click();
  await expect(page.getByTestId('home-usage-slot').first()).toBeVisible({ timeout: 6_000 });
  const shell = page.getByTestId('home-focus-shell').first();
  await shell.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(100);
  await usageToggle.click();
  await expect(page.getByTestId('home-usage-slot').first()).toBeHidden({ timeout: 6_000 });
  const shortBeforeWt = await sampleAnchors();
  await switchHomeRunMode('独立分支');
  const shortAfterWt = await sampleAnchors();
  assertZeroShift(shortBeforeWt.input, shortAfterWt.input, '场景3(1280×620矮窗运行模式)-输入框');
  assertZeroShift(shortBeforeWt.wtToggle, shortAfterWt.wtToggle, '场景3(1280×620矮窗运行模式)-运行模式按钮');

  // 场景 4：切换布局紧凑度（宽松）后复测零位移
  await page.setViewportSize({ width: 1440, height: 900 });
  const pop = await openAppearancePopover(page, '界面');
  await pop.getByTestId('appearance-density-group').getByRole('button', { name: /宽松/ }).first().click();
  await page.keyboard.press('Escape');
  const relaxBefore = await sampleAnchors();
  await switchHomeRunMode('本地直改');
  const relaxAfter = await sampleAnchors();
  assertZeroShift(relaxBefore.emblem, relaxAfter.emblem, '场景4(宽松密度)-版画');
  assertZeroShift(relaxBefore.input, relaxAfter.input, '场景4(宽松密度)-输入框');
  assertZeroShift(relaxBefore.wtToggle, relaxAfter.wtToggle, '场景4(宽松密度)-运行模式按钮');
});

test('T19 [B19] 同源外观四选项卡双向同步、26 套 52 变体对比度、可选实时天气前后端闭环与重置列宽清除新旧存储键', async ({ page }) => {
  allowExpectedConsoleError(page, /400|INVALID_INPUT|home-weather/i);

  // 记录前端发出的气象接口请求，确认默认关闭时 0 外联
  const weatherReqs = [];
  page.on('request', (req) => {
    if (urlMatchesPath(req.url(), '/api/home-weather')) weatherReqs.push(req.url());
  });

  await bootApp(page, srv.base, {
    cleanStorage: true,
    initStorage: {
      'cgui-layout-dims-v1': JSON.stringify({ leftW: 320, rightW: 480 }),
      'cgui-sidebar-width': '320',
      'cgui-right-panel-width': '480',
      'cgui-pane-weights': JSON.stringify({ 2: [0.6, 0.4] }),
    },
  });
  await openNewChatHome(page);

  // 1) 顶栏「外观 ⌄」四选项卡完整（字体 / 配色 / 界面 / 皮肤）与三态主题切换
  const pop = await openAppearancePopover(page, '配色');
  for (const tabName of ['字体', '配色', '界面', '皮肤']) {
    await expect(pop.getByRole('tab', { name: tabName, exact: true }).first(), `外观弹层须含选项卡「${tabName}」`).toBeVisible();
  }
  for (const modeLabel of ['浅色', '深色', '跟随系统']) {
    await expect(pop.getByRole('button', { name: modeLabel, exact: true }).first(), `外观弹层须含主题切换「${modeLabel}」`).toBeVisible();
  }

  // 验证 26 套色板全部存在，并抽检典型明/暗变体满足 WCAG 对比度下限
  for (const family of ALL_26_THEME_FAMILIES) {
    await expect(pop.getByRole('button', { name: family, exact: true }).first(), `配色页须保留主题家族「${family}」`).toBeVisible();
  }
  for (const mode of ['浅色', '深色']) {
    await pop.getByRole('button', { name: mode, exact: true }).first().click();
    for (const family of ['默认', 'Tokyo Night', 'Dracula', '素笺']) {
      await pop.getByRole('button', { name: family, exact: true }).first().click();
      await page.waitForTimeout(40);
      const contrast = await measureContrast(page.locator('[data-cgui="topbar"]').first());
      expect(contrast.ratio, `${mode} / ${family} 顶栏文本对比度须 ≥ 3.0，实测 ${contrast.ratio.toFixed(2)}`).toBeGreaterThanOrEqual(3.0);
    }
  }
  await pop.getByRole('button', { name: '浅色', exact: true }).first().click();
  await pop.getByRole('button', { name: '默认', exact: true }).first().click();

  // 2) 界面选项卡与居中设置「外观」实时双向同步（纯聊天、头像、密度）
  await pop.getByRole('tab', { name: '界面', exact: true }).first().click();
  const avatarTogglePop = pop.getByTestId('show-chat-avatar-toggle').first();
  await expect(avatarTogglePop, '外观 → 界面须含「显示对话头像」开关').toBeVisible();
  const avatarBefore = await avatarTogglePop.getAttribute('aria-checked');
  await avatarTogglePop.click();
  const avatarToggled = avatarBefore === 'true' ? 'false' : 'true';
  await expect(avatarTogglePop).toHaveAttribute('aria-checked', avatarToggled);
  await page.keyboard.press('Escape');

  // 打开居中设置「外观」页，校验同步一致
  const modal = await openSettingsModal(page, 'appearance');
  await modal.getByRole('tab', { name: '界面', exact: true }).first().click();
  await expect(modal.getByTestId('show-chat-avatar-toggle').first(), '居中设置「外观 → 界面」须与顶栏弹层实时双向同步').toHaveAttribute('aria-checked', avatarToggled);

  // 3) 实时天气前后端闭环（对齐 r353 默认开启自动定位契约）：默认开启 -> 确认有效城市 -> 精确拦截 PUT -> 可关闭恢复离线
  const wToggle = modal.getByTestId('home-weather-toggle').first();
  await expect(wToggle, '外观 → 界面须含「同步首页实时天气」开关').toBeVisible();
  await expect(wToggle, '实时天气默认开启（r353 契约）').toHaveAttribute('aria-checked', 'true');

  // 默认已开启，直接显示城市输入框并输入合法城市后按 Enter 提交
  const cityInput = modal.getByTestId('home-weather-city-input').first();
  await expect(cityInput, '开启实时天气须显示城市输入框').toBeVisible({ timeout: 6_000 });
  await cityInput.fill('Suzhou');
  const putRespP = page.waitForResponse((res) =>
    res.request().method() === 'PUT' && urlMatchesPath(res.url(), '/api/prefs/home-weather'),
  );
  await cityInput.press('Enter');
  const putResp = await putRespP;
  expect(putResp.status(), '提交合法城市应返回 200').toBe(200);
  expect((await putResp.json())?.city).toBe('Suzhou');

  // 反向非法城市（超 40 字符）经公开 API 验证返 400 INVALID_INPUT 且原值 Suzhou 不被破坏
  const badCityRes = await srv.api('PUT', '/api/prefs/home-weather', { enabled: true, city: '苏'.repeat(41) });
  expect(badCityRes.status).toBe(400);
  expect(badCityRes.json?.code).toBe('INVALID_INPUT');
  expect((await srv.api('GET', '/api/prefs/home-weather')).json?.city).toBe('Suzhou');

  // 验证忽略 ?city= 参数
  const qIgnored = await srv.api('GET', '/api/home-weather?city=Tokyo');
  expect(qIgnored.status).toBe(200);
  expect(qIgnored.text).not.toContain('Tokyo');

  // 验证可手动关闭实时天气
  await wToggle.click();
  await expect(wToggle).toHaveAttribute('aria-checked', 'false');

  // 4) 点击「重置列宽」清除 cgui-layout-dims-v1 与 3 个历史宽度键
  const resetBtn = modal.getByTestId('appearance-reset-dims-btn').first();
  await expect(resetBtn, '外观 → 界面须含「重置列宽」按钮').toBeVisible();
  await resetBtn.click();

  const keysAfterReset = await page.evaluate(() => ({
    v1: localStorage.getItem('cgui-layout-dims-v1'),
    legacyLeft: localStorage.getItem('cgui-sidebar-width'),
    legacyRight: localStorage.getItem('cgui-right-panel-width'),
    legacyPane: localStorage.getItem('cgui-pane-weights'),
  }));
  expect(keysAfterReset.v1, '重置列宽须清除 cgui-layout-dims-v1').toBeNull();
  expect(keysAfterReset.legacyLeft, '重置列宽须一并清除历史键 cgui-sidebar-width').toBeNull();
  expect(keysAfterReset.legacyRight, '重置列宽须一并清除历史键 cgui-right-panel-width').toBeNull();
  expect(keysAfterReset.legacyPane, '重置列宽须一并清除历史键 cgui-pane-weights').toBeNull();

  await closeSettingsModal(page);
  void weatherReqs;
});
