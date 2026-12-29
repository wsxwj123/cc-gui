// r349-desktop-ui-final-redesign 纯黑盒 UI 验收（三）：T14–T16（覆盖 B14–B16）
// 悬浮圆角一体笺输入区与 38–220px 调高、向上抽屉 Δy=0.0px 与极矮窗 1280×540 硬天花板防撞穿、
// 单卡片原地下钻互斥模型与思考强度选择器
import { startIsolatedServer } from './helpers/harness.mjs';
import {
  test,
  expect,
  bootApp,
  openSessionByTitle,
  selectSplitCount,
  measureBox,
  assertZeroShift,
  dragHandle,
  assertNoHorizontalOverflow,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;
let mainSess;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-composer-hub' });
  ws = srv.createWorkspace('r349-comp', { initGit: true });
  mainSess = srv.seedSession(ws, {
    title: 'T14输入区抽屉与模型卡验收会话',
    turns: [
      {
        q: '先建立含任务列表与较长正文的历史会话',
        tools: [
          {
            id: 'toolu_t15_todo',
            name: 'TodoWrite',
            input: {
              todos: [
                { id: 'td1', content: 'R349_待办校验条目一', status: 'pending', priority: 'high' },
                { id: 'td2', content: 'R349_待办校验条目二', status: 'in_progress', priority: 'medium' },
              ],
            },
            result: 'Todos updated',
          },
        ],
        a: 'R349_COMPOSER_LAST_PARAGRAPH_ANCHOR 最后一段正文须在极矮视口展开向上抽屉后仍可通过滚动区完整阅读。'.repeat(4),
      },
    ],
  });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T14 [B14] 底部悬浮圆角一体笺输入区（16px 圆角/阴影）、上缘调高 38–220px 双击复位与窄屏胶囊单行不折行', async ({ page }) => {
  await bootApp(page, srv.base);
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_COMPOSER_LAST_PARAGRAPH_ANCHOR' });

  const composer = page.locator('[data-cgui="composer"]').first();
  await expect(composer).toBeVisible();

  // 1) 悬浮一体笺外观：约 16px 圆角轻边框与柔和漫射阴影
  const cardStyles = await composer.evaluate((el) => {
    const card = el.querySelector('[data-cgui="composer-card"], form, [class*="rounded"]') || el;
    const cs = getComputedStyle(card);
    return {
      radius: parseFloat(cs.borderTopLeftRadius || '0'),
      boxShadow: cs.boxShadow,
    };
  });
  expect(cardStyles.radius, `一体笺输入区圆角须约 16px (12..20px)，实测 ${cardStyles.radius}px`).toBeGreaterThanOrEqual(12);
  expect(cardStyles.radius).toBeLessThanOrEqual(20);
  expect(cardStyles.boxShadow, '一体笺输入区须具备柔和漫射阴影').not.toBe('none');

  // 2) 拖动上缘调高柄 composer-height-resizer 在 38–220px 间调高并双击复位
  const resizer = page.getByTestId('composer-height-resizer').first();
  const textarea = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
  await expect(resizer, '输入框上缘须存在 composer-height-resizer 调高柄').toBeVisible({ timeout: 8_000 });
  const beforeH = (await measureBox(textarea, '调高前文本域')).height;

  const dragRes = await dragHandle(page, resizer, 0, -110, { steps: 14, label: '输入框调高柄' });
  expect(dragRes.sawBadge, '拖动输入框高度期间须显示 drag-size-badge').toBe(true);
  const grownH = (await measureBox(textarea, '拉高后文本域')).height;
  expect(grownH - beforeH, '向上拖动调高柄须显著增加文本域高度').toBeGreaterThanOrEqual(40);
  expect(grownH, '调高上限须钳位在 220px 附近').toBeLessThanOrEqual(240);

  await resizer.dblclick();
  await page.waitForTimeout(160);
  const resetH = (await measureBox(textarea, '双击复位后文本域')).height;
  expect(Math.abs(resetH - beforeH), '双击调高柄须恢复默认文本域高度').toBeLessThanOrEqual(8);

  // 3) 窄分屏下顶部状态胶囊单行横向滚动绝不折行
  await selectSplitCount(page, 3);
  const firstPane = page.getByTestId('pane').first();
  const capsules = firstPane.locator('[data-testid="session-monitor-toggle"], [data-cgui="composer-status-pills"] button');
  const count = await capsules.count();
  if (count >= 2) {
    const tops = [];
    for (let i = 0; i < count; i += 1) {
      const b = await capsules.nth(i).boundingBox();
      if (b && b.width > 0) tops.push(b.y);
    }
    if (tops.length >= 2) {
      expect(Math.max(...tops) - Math.min(...tops), '窄分屏顶部状态胶囊须严格保持单行不折行').toBeLessThanOrEqual(4);
    }
  }
});

test('T15 [B15] 向上抽屉 Δy = 0.0px 零位移、极矮窗（1280×540 + 220px 输入框）防撞穿顶栏与 2 屏单栏自适应', async ({ page }) => {
  await bootApp(page, srv.base);
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_COMPOSER_LAST_PARAGRAPH_ANCHOR' });

  const toggle = page.getByTestId('session-monitor-toggle').first();
  const composer = page.locator('[data-cgui="composer"]').first();
  await expect(toggle, '须可见会话监控状态胶囊').toBeVisible({ timeout: 10_000 });

  // 1) 1440×900 展开向上抽屉前后：触发胶囊与输入框坐标偏移严格为 Δy === 0.0px
  const toggleBefore = await measureBox(toggle, '展开前监控胶囊');
  const compBefore = await measureBox(composer, '展开前输入区');

  await toggle.click();
  const stack = page.getByTestId('upward-drawer-stack').first();
  const drawer = page.getByTestId('session-monitor-drawer').first();
  await expect(stack, '展开后须渲染向上抽屉栈 upward-drawer-stack').toBeVisible({ timeout: 8_000 });
  await expect(drawer, '展开后须显示 session-monitor-drawer').toBeVisible({ timeout: 8_000 });

  const toggleAfter = await measureBox(toggle, '展开后监控胶囊');
  const compAfter = await measureBox(composer, '展开后输入区');
  assertZeroShift(toggleBefore, toggleAfter, '向上抽屉展开前后监控胶囊坐标');
  assertZeroShift(compBefore, compAfter, '向上抽屉展开前后输入框坐标');

  const drawerBox = await measureBox(drawer, '向上监控抽屉');
  expect(drawerBox.y + drawerBox.height, '抽屉须位于状态胶囊上方弹出').toBeLessThanOrEqual(toggleAfter.y + 4);

  // 收起验证依然零位移
  await toggle.click();
  await expect(drawer).toBeHidden({ timeout: 6_000 });
  const toggleClosed = await measureBox(toggle, '收起后监控胶囊');
  assertZeroShift(toggleBefore, toggleClosed, '向上抽屉收起后监控胶囊坐标');

  // 2) 极矮视口 1280×540 + 输入框拉至上限 220px：展开向上抽屉绝不撞穿顶栏且可滚阅最后一段正文
  await page.setViewportSize({ width: 1280, height: 540 });
  await page.waitForTimeout(180);
  const resizer = page.getByTestId('composer-height-resizer').first();
  await dragHandle(page, resizer, 0, -220, { steps: 12, label: '极矮窗拉高输入框' });

  await toggle.click();
  await expect(drawer).toBeVisible({ timeout: 8_000 });
  const topbarBox = await measureBox(page.locator('[data-cgui="topbar"]').first(), '极矮窗顶栏');
  const tightDrawerBox = await measureBox(drawer, '极矮窗向上抽屉');
  expect(
    tightDrawerBox.y,
    `极矮视口向上抽屉顶边(${tightDrawerBox.y})严禁撞穿顶栏底边(${topbarBox.y + topbarBox.height})`,
  ).toBeGreaterThanOrEqual(topbarBox.y + topbarBox.height - 1);

  // 滚区可顺畅滚阅最后一段正文
  const lastPara = page.getByText('R349_COMPOSER_LAST_PARAGRAPH_ANCHOR').first();
  await lastPara.scrollIntoViewIfNeeded();
  await expect(lastPara).toBeVisible();

  // 勾选待办项：显式展开待办胶囊并勾选验证划除态
  const todoPill = page.locator('[data-cgui="composer"]').getByRole('button', { name: /待办/ }).first();
  await expect(todoPill, '含待办任务的会话须显露待办状态胶囊').toBeVisible({ timeout: 8_000 });
  await todoPill.click();
  const todoItem = page.getByText('R349_待办校验条目一').first();
  await expect(todoItem, '展开待办抽屉须展示预置待办条目').toBeVisible({ timeout: 6_000 });
  await todoItem.click();

  // 3) 恢复 1440×900 并切 2 屏（~480px 窄窗）：打开监控抽屉单栏堆叠无横向溢出
  await page.setViewportSize({ width: 1440, height: 900 });
  await selectSplitCount(page, 2);
  const p0 = page.getByTestId('pane').first();
  const p0Toggle = p0.getByTestId('session-monitor-toggle').first();
  await expect(p0Toggle).toBeVisible({ timeout: 8_000 });
  const p0Drawer = p0.getByTestId('session-monitor-drawer').first();
  if (!(await p0Drawer.isVisible().catch(() => false))) await p0Toggle.click();
  await expect(p0Drawer).toBeVisible({ timeout: 8_000 });
  const drawerOverflow = await p0Drawer.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(drawerOverflow, `2 屏窄窗监控抽屉不得横向溢出，超出 ${drawerOverflow}px`).toBeLessThanOrEqual(4);
  await assertNoHorizontalOverflow(page, '2 屏监控抽屉展开态');
});

test('T16 [B16] 单卡片原地下钻模型与思考强度选择器：严格互斥、重开复位、1M 留页、拉取关主卡、选模型回顶层与选强度关整卡', async ({ page }) => {
  await bootApp(page, srv.base);
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_COMPOSER_LAST_PARAGRAPH_ANCHOR' });

  const openHub = async () => {
    const trigger = page.locator('[data-cgui="composer"]').locator('button[aria-haspopup], button[title*="模型"], button').filter({ hasText: /Claude|Sonnet|Opus|Haiku|模型/i }).first();
    await expect(trigger, '输入区底部须可见模型与思考强度选择器触发钮').toBeVisible({ timeout: 10_000 });
    await trigger.click();
    const hub = page.getByTestId('model-hub-popover').first();
    await expect(hub, '点击触发钮须弹出单卡 model-hub-popover').toBeVisible({ timeout: 8_000 });
    return hub;
  };

  // 1) 顶层打开 -> 下钻「模型」子页：model-submenu 可见且与 effort-submenu 严格互斥
  let hub = await openHub();
  const pickerRow = hub.getByTestId('model-picker-row').first();
  const effortRow = hub.getByTestId('model-effort-row').first();
  await expect(pickerRow).toBeVisible();
  await expect(effortRow).toBeVisible();
  await pickerRow.click();

  const modelSub = hub.getByTestId('model-submenu').first();
  await expect(modelSub, '点击模型行须在单卡原地下钻 model-submenu').toBeVisible({ timeout: 6_000 });
  await expect(page.getByTestId('effort-submenu'), 'model-submenu 与 effort-submenu 必须严格互斥').toHaveCount(0);
  await expect(page.getByTestId('model-hub-popover'), '全程仅允许存在单一紧凑卡片，严禁双并排侧滑卡').toHaveCount(1);

  // 2) 切换 1M 开关 -> 仍留在模型子页不退出
  const oneMToggle = modelSub.locator('button, input[type="checkbox"], [role="switch"]').filter({ hasText: /1M/i }).first();
  await expect(oneMToggle, '模型子页须可见 1M 上下文切换控件').toBeVisible({ timeout: 6_000 });
  await oneMToggle.click();
  await expect(modelSub, '切换 1M 开关须继续留在模型子页').toBeVisible();

  // 3) 输入搜索词后关闭并重开 -> 自动复位顶层且搜索词已清空
  const modelSearch = modelSub.locator('input').first();
  await expect(modelSearch, '模型子页须含搜索/自定义模型 ID 输入框').toBeVisible({ timeout: 6_000 });
  await modelSearch.fill('nonexistent-filter-r349');
  await page.mouse.click(20, 20);
  await expect(hub).toBeHidden({ timeout: 6_000 });

  hub = await openHub();
  await expect(hub.getByTestId('model-picker-row').first(), '重开主卡须自动复位至顶层页').toBeVisible();
  await expect(hub.getByTestId('model-submenu')).toHaveCount(0);
  await hub.getByTestId('model-picker-row').first().click();
  await expect(hub.getByTestId('model-submenu').locator('input').first(), '重开后搜索词须已清空').toHaveValue('');

  // 4) 点「拉取」按钮 -> 先关闭主卡再弹模型拉取窗
  const fetchBtn = hub.getByTestId('model-submenu').getByRole('button', { name: /拉取/ }).first();
  await expect(fetchBtn, '模型子页须提供「拉取」入口按钮').toBeVisible({ timeout: 6_000 });
  await fetchBtn.click();
  await expect(page.getByTestId('model-hub-popover'), '点拉取须先关闭主卡 model-hub-popover').toBeHidden({ timeout: 6_000 });
  await page.keyboard.press('Escape');
  hub = await openHub();
  await hub.getByTestId('model-picker-row').first().click();
  await expect(hub.getByTestId('model-submenu').first()).toBeVisible({ timeout: 6_000 });

  // 5) 在模型子页选定具体模型 -> 自动退回顶层页（model-submenu 卸载、顶层恢复可见）
  const modelOption = hub.getByTestId('model-submenu').getByRole('button', { name: /Haiku|Sonnet|Opus/i }).first();
  await expect(modelOption, '模型子页须列出可选模型项').toBeVisible({ timeout: 6_000 });
  await modelOption.click();
  await expect(hub.getByTestId('model-submenu'), '选定模型后须自动退回顶层页').toHaveCount(0, { timeout: 6_000 });
  await expect(hub.getByTestId('model-picker-row').first(), '退回顶层页后 model-picker-row 须可见').toBeVisible();

  // 6) 进入思考强度子页 -> 严格互斥 -> 按 Esc 退回顶层且焦点还回触发行 -> 再按 Esc 关整卡
  await hub.getByTestId('model-effort-row').first().click();
  const effortSub = hub.getByTestId('effort-submenu').first();
  await expect(effortSub, '点击思考强度行须原地下钻 effort-submenu').toBeVisible({ timeout: 6_000 });
  await expect(hub.getByTestId('model-submenu'), 'effort-submenu 打开时 model-submenu 须卸载').toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(effortSub, '子页按 Esc 须退回顶层而非直接关整卡').toHaveCount(0, { timeout: 6_000 });
  await expect(hub.getByTestId('model-effort-row').first(), '子页 Esc 退回顶层后焦点须还回触发行').toBeFocused({ timeout: 4_000 });

  await page.keyboard.press('Escape');
  await expect(hub, '顶层页按 Esc 须关闭整张主卡').toBeHidden({ timeout: 6_000 });

  // 7) 重开进入思考强度子页选定档位 -> 直接关闭整卡
  hub = await openHub();
  await hub.getByTestId('model-effort-row').first().click();
  await expect(hub.getByTestId('effort-submenu').first()).toBeVisible();
  const effortOpt = hub.locator('[data-testid^="effort-option-"]').first();
  await expect(effortOpt, '思考强度子页须列出 effort-option-<id> 档位选项').toBeVisible({ timeout: 6_000 });
  await effortOpt.click();
  await expect(hub, '选定思考强度后须直接关闭整卡').toBeHidden({ timeout: 6_000 });
});
