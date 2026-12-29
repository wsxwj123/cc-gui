// r347 黑盒验收（UI 一）：零打扰纯浏览、工具条极简态、5 级单层 Esc 与 IME 守卫、稳定编号与 20 配额、双向同步与关画布重绘、芯片浮层与色块
// 覆盖：T01–T06（精确对应 B01–B06）
// 依据：.devflow/r347-visual-canvas-annotations-接口.md（§1.1, §1.3, §2.1, §2.6, B01–B06）
import crypto from 'node:crypto';
import { createIsolatedServer, uniq } from './helpers/harness.mjs';
import { makePng } from './helpers/media-fixtures.mjs';
import { createTargetServer } from './helpers/target-server.mjs';
import {
  assertDistBuilt,
  attachNetworkRecorder,
  composerBox,
  dispatchImeKey,
  expect,
  openFileInExplorer,
  openFilesPanel,
  openSeededSession,
  openUnifiedBrowserPanel,
  openVisualToolbar,
  prepareApp,
  rightPanel,
  test,
  waitForCanvasRendered,
  waitImgDecoded,
} from './helpers/ui-helpers.mjs';

async function loadInteractiveInBrowser(page, target) {
  const panel = await openUnifiedBrowserPanel(page);
  const addrInput = panel.locator('[data-testid="browser-address-input"]').first();
  await expect(addrInput).toBeVisible({ timeout: 10_000 });
  await addrInput.fill(`${target.appLocalhostURL}/interactive`);
  await addrInput.press('Enter');
  await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
  const canvas = await waitForCanvasRendered(page, panel, 25_000);
  await page.waitForTimeout(300);
  return { panel, canvas };
}

test('T01 [B01·零打扰纯浏览] 浏览器与图片预览未激活工具态扫过/点击/滚动零高亮零浮标零气泡且原生交互 100% 穿透', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t01');
  const target = await createTargetServer();
  try {
    inst.writeWsFile('assets/hero.png', makePng(320, 200));
    const sid = crypto.randomUUID();
    const title = `R347_T01_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580, files: 520 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    // 1) 内置浏览器实时画布：所有工具未激活态（或打开工具条但未选中任何工具）
    const { panel, canvas } = await loadInteractiveInBrowser(page, target);
    const overlay = panel.locator('[data-testid="visual-anno-overlay"]').first();
    if (await overlay.isVisible().catch(() => false)) {
      await expect(overlay).toHaveAttribute('data-active-tool', 'none');
    }
    for (const tid of ['visual-anno-tool-select', 'visual-anno-tool-brush', 'visual-anno-tool-rect', 'visual-anno-tool-text']) {
      const btn = panel.locator(`[data-testid="${tid}"]`).first();
      if (await btn.isVisible().catch(() => false)) {
        await expect(btn).toHaveAttribute('aria-pressed', 'false');
      }
    }

    const box = await canvas.boundingBox();
    expect(box && box.width >= 300 && box.height >= 260).toBe(true);

    // 移动鼠标扫过页面各元素 → 绝不出现高亮框、+ 浮标或评论气泡
    await page.mouse.move(box.x + 110, box.y + 56);
    await page.waitForTimeout(180);
    await page.mouse.move(box.x + 330, box.y + 56);
    await page.waitForTimeout(180);
    await expect(panel.locator('[data-testid="visual-anno-item-box"]')).toHaveCount(0);
    await expect(panel.locator('[data-testid="visual-anno-bubble"]')).toHaveCount(0);
    await expect(panel.locator('[data-testid="mb-canvas-hover-plus"]')).toHaveCount(0);

    // 点击按钮、点击链接与滚轮滚动 → 100% 穿透至页面原生生效
    await page.mouse.click(box.x + 110, box.y + 56);
    await expect.poll(
      () => target.interactions.some((e) => e.kind === 'click' && e.target === 'hero-btn' && e.count >= 1),
      { timeout: 8_000, message: '未激活工具态点击画布按钮须 100% 穿透触发原生点击' },
    ).toBe(true);

    await page.mouse.move(box.x + 180, box.y + 180);
    await page.mouse.wheel(0, 400);
    await expect.poll(
      () => target.interactions.some((e) => e.kind === 'scroll' && e.scrollY > 0),
      { timeout: 8_000, message: '未激活工具态滚轮须 100% 穿透触发页面滚动' },
    ).toBe(true);

    await expect(panel.locator('[data-testid="visual-anno-bubble"]')).toHaveCount(0);

    // 2) 文件浏览器图片预览：未激活工具态扫过与点击同样零高亮零气泡
    await openFilesPanel(page);
    await openFileInExplorer(page, 'assets', 'hero.png');
    const filePanel = rightPanel(page);
    const imgEl = filePanel.locator('img').first();
    await waitImgDecoded(imgEl, 'T01 图片预览');
    const imgBox = await imgEl.boundingBox();
    expect(imgBox && imgBox.width > 80).toBe(true);
    await page.mouse.move(imgBox.x + imgBox.width / 2, imgBox.y + imgBox.height / 2);
    await page.waitForTimeout(150);
    await expect(filePanel.locator('[data-testid="visual-anno-item-box"]')).toHaveCount(0);
    await expect(filePanel.locator('[data-testid="visual-anno-bubble"]')).toHaveCount(0);
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T02 [B02·工具条极简态] 无标注项时底部悬浮条仅显示核心工具与关闭键，隐藏清空与 Send 按钮（图片预览隐藏选元素键）', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t02');
  const target = await createTargetServer();
  try {
    inst.writeWsFile('assets/shot.png', makePng(320, 200));
    const sid = crypto.randomUUID();
    const title = `R347_T02_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580, files: 520 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    // 1) 内置浏览器实时画布极简态
    const { panel } = await loadInteractiveInBrowser(page, target);
    const toolbar = await openVisualToolbar(panel);

    await expect(toolbar.locator('[data-testid="visual-anno-tool-select"]')).toBeVisible();
    await expect(toolbar.locator('[data-testid="visual-anno-tool-brush"]')).toBeVisible();
    await expect(toolbar.locator('[data-testid="visual-anno-tool-rect"]')).toBeVisible();
    await expect(toolbar.locator('[data-testid="visual-anno-tool-text"]')).toBeVisible();
    await expect(toolbar.locator('[data-testid="visual-anno-close-btn"]')).toBeVisible();
    await expect(toolbar.locator('[data-testid="visual-anno-clear-btn"]'), '0 标注态不得渲染清空按钮').toHaveCount(0);
    await expect(toolbar.locator('[data-testid="visual-anno-send-btn"]'), '0 标注态不得渲染 Send 按钮').toHaveCount(0);

    // 2) 文件浏览器图片预览极简态（隐藏指针选元素键）
    await openFilesPanel(page);
    await openFileInExplorer(page, 'assets', 'shot.png');
    const filePanel = rightPanel(page);
    const imgToggle = filePanel.locator('[data-testid="image-preview-annotate-toggle"]').first();
    await expect(imgToggle, '图片预览顶栏须提供 [data-testid="image-preview-annotate-toggle"]').toBeVisible({ timeout: 10_000 });
    await imgToggle.click();

    const imgToolbar = filePanel.locator('[data-testid="visual-anno-toolbar"]').first();
    await expect(imgToolbar).toBeVisible({ timeout: 8_000 });
    await expect(imgToolbar.locator('[data-testid="visual-anno-tool-select"]'), '图片预览无 DOM，须隐藏选元素键').toHaveCount(0);
    await expect(imgToolbar.locator('[data-testid="visual-anno-tool-brush"]')).toBeVisible();
    await expect(imgToolbar.locator('[data-testid="visual-anno-tool-rect"]')).toBeVisible();
    await expect(imgToolbar.locator('[data-testid="visual-anno-tool-text"]')).toBeVisible();
    await expect(imgToolbar.locator('[data-testid="visual-anno-close-btn"]')).toBeVisible();
    await expect(imgToolbar.locator('[data-testid="visual-anno-clear-btn"]')).toHaveCount(0);
    await expect(imgToolbar.locator('[data-testid="visual-anno-send-btn"]')).toHaveCount(0);
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T03 [B03·5 级单层 Esc 退场、关闭显隐与 IME 守卫] 组字态不误提交不误关、非组字严格逐层退场不关面板、点 × 藏圆标留芯片再开恢复', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t03');
  const target = await createTargetServer();
  try {
    const sid = crypto.randomUUID();
    const title = `R347_T03_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    const { panel, canvas } = await loadInteractiveInBrowser(page, target);
    const toolbar = await openVisualToolbar(panel);
    const overlay = panel.locator('[data-testid="visual-anno-overlay"]').first();

    // 激活指针选元素，点击 #hero-btn 打开就地批注气泡
    const selectBtn = toolbar.locator('[data-testid="visual-anno-tool-select"]').first();
    await selectBtn.click();
    await expect(selectBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(overlay).toHaveAttribute('data-active-tool', 'select');

    const box = await canvas.boundingBox();
    await page.mouse.click(box.x + 110, box.y + 56);

    const bubble = page.locator('[data-testid="visual-anno-bubble"]').first();
    const bubbleInput = bubble.locator('[data-testid="visual-anno-bubble-input"]').first();
    await expect(bubble, '选元素后须弹出 [data-testid="visual-anno-bubble"]').toBeVisible({ timeout: 8_000 });
    await expect(bubbleInput).toBeVisible();

    // 层 1：IME 组字态按 Enter 与 Escape 均不提交不关气泡
    await bubbleInput.fill('IME_草稿_按钮');
    await dispatchImeKey(bubbleInput, 'Enter');
    await dispatchImeKey(bubbleInput, 'Escape');
    await page.waitForTimeout(150);
    await expect(bubble, 'IME 组字态 Enter/Esc 不得关闭气泡').toBeVisible();
    await expect(bubbleInput).toHaveValue('IME_草稿_按钮');

    // 层 2：非组字 Esc 仅关闭气泡，工具仍为 select、工具条仍在、右侧面板仍在
    await bubbleInput.press('Escape');
    await expect(bubble, '非组字 Esc 须仅关闭气泡').toBeHidden({ timeout: 5_000 });
    await expect(selectBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(toolbar).toBeVisible();
    await expect(panel).toBeVisible();

    // 再点画布 T 文字标注验证 visual-anno-text-input 的 IME 守卫与单层 Esc
    const textBtn = toolbar.locator('[data-testid="visual-anno-tool-text"]').first();
    await textBtn.click();
    await expect(overlay).toHaveAttribute('data-active-tool', 'text');
    await page.mouse.click(box.x + 260, box.y + 180);
    const textInput = page.locator('[data-testid="visual-anno-text-input"]').first();
    await expect(textInput, '点击画布 T 工具须出现 [data-testid="visual-anno-text-input"]').toBeVisible({ timeout: 6_000 });
    await textInput.fill('中文组字测试');
    await dispatchImeKey(textInput, 'Enter');
    await dispatchImeKey(textInput, 'Escape');
    await page.waitForTimeout(150);
    await expect(textInput, 'T 文字输入框 IME 组字态 Enter/Esc 不得误关闭').toBeVisible();
    await textInput.press('Escape');
    await expect(textInput).toBeHidden({ timeout: 5_000 });
    await expect(textBtn).toHaveAttribute('aria-pressed', 'true');

    // 层 3：点击已生成左侧芯片打开 composer-chip-popover，验 IME + 非组字 Esc 仅关浮层
    const chip = page.locator('[data-testid="composer-context-chip"]').first();
    await expect(chip, '选中元素后左侧输入框顶部须生成上下文芯片').toBeVisible({ timeout: 8_000 });
    await chip.click();
    const chipPop = page.locator('[data-testid="composer-chip-popover"]').first();
    await expect(chipPop).toBeVisible({ timeout: 6_000 });
    const noteInput = chipPop.locator('[data-testid="composer-chip-note-input"]').first();
    if (await noteInput.isVisible().catch(() => false)) {
      await noteInput.fill('浮层组字');
      await dispatchImeKey(noteInput, 'Escape');
      await page.waitForTimeout(120);
      await expect(chipPop, '芯片浮层 IME Esc 不得误关').toBeVisible();
    }
    await page.keyboard.press('Escape');
    await expect(chipPop, '非组字 Esc 须仅关闭芯片浮层').toBeHidden({ timeout: 5_000 });
    await expect(textBtn, '关闭芯片浮层不应退出当前激活工具').toHaveAttribute('aria-pressed', 'true');
    await expect(toolbar).toBeVisible();

    // 层 4：工具激活态按 Esc → 仅取消当前工具回到纯浏览态（data-active-tool="none"），工具条仍在
    await page.keyboard.press('Escape');
    await expect(textBtn).toHaveAttribute('aria-pressed', 'false', { timeout: 5_000 });
    await expect(overlay).toHaveAttribute('data-active-tool', 'none');
    await expect(toolbar, '取消工具后悬浮工具条应仍在静息态').toBeVisible();
    await expect(panel).toBeVisible();

    // 层 5：工具条静息态按 Esc → 收起悬浮工具条，绝不穿透关闭右侧面板
    await page.keyboard.press('Escape');
    await expect(toolbar, '静息态按 Esc 须收起悬浮工具条').toBeHidden({ timeout: 5_000 });
    await expect(panel, '5 级 Esc 退场绝不得穿透关闭右侧浏览器面板').toBeVisible();

    // 点 × 关闭显隐与无缝恢复：先重开工具条验证 #1 圆标恢复显示 → 点 visual-anno-close-btn → 圆标同步隐藏、左侧芯片保留 → 再开工具条无缝恢复
    const toolbarAgain = await openVisualToolbar(panel);
    await expect(panel.locator('[data-testid="visual-anno-item-badge"]').first(), '重新打开工具条须恢复显示 #1 圆标').toBeVisible({ timeout: 6_000 });

    await toolbarAgain.locator('[data-testid="visual-anno-close-btn"]').first().click();
    await expect(toolbarAgain).toBeHidden({ timeout: 5_000 });
    await expect(panel.locator('[data-testid="visual-anno-item-badge"]'), '点击 × 收起工具条后画布 #N 圆标须同步隐藏').toHaveCount(0);
    await expect(page.locator('[data-testid="composer-context-chip"]'), '点击 × 收起后左侧已有芯片须完整保留').toHaveCount(1);

    await openVisualToolbar(panel);
    await expect(panel.locator('[data-testid="visual-anno-item-badge"]').first(), '再次打开工具条须从既有芯片无缝恢复 #N 圆标').toBeVisible({ timeout: 6_000 });
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T04 [B04·多选稳定编号与全局 20 配额联动] 已有 18 芯片时新增 1/2 项、删 1 项不重排、再连加仅允许补至 20 张且超额拒绝提示', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t04');
  const target = await createTargetServer();
  try {
    // 准备一个 25 行代码文件，通过真实代码行评论在输入框先挂载 18 张 code-comment 芯片
    const codeLines = Array.from({ length: 25 }, (_, i) => `export const ITEM_${i + 1} = ${i + 1};`);
    inst.writeWsFile('src/quota.js', `${codeLines.join('\n')}\n`);
    const sid = crypto.randomUUID();
    const title = `R347_T04_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580, files: 500 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    // 1) 在代码文件里添加 18 张真实 code-comment 芯片
    await openFilesPanel(page);
    await openFileInExplorer(page, 'src', 'quota.js');
    const fPanel = rightPanel(page);
    for (let lineNo = 1; lineNo <= 18; lineNo += 1) {
      const row = fPanel.locator(`[data-comment-line="${lineNo}"]`).first();
      await row.scrollIntoViewIfNeeded();
      await row.hover();
      const plus = row.locator('[data-testid="code-line-comment-btn"]').first();
      await expect(plus).toBeVisible({ timeout: 5_000 });
      await plus.click();
      const inp = page.locator('[data-testid="inline-comment-input"]').first();
      await expect(inp).toBeVisible({ timeout: 5_000 });
      await inp.fill(`预设行评_${lineNo}`);
      await page.locator('[data-testid="inline-comment-submit-btn"]').first().click();
      await expect(inp).toBeHidden({ timeout: 5_000 });
    }
    const allChips = page.locator('[data-testid="composer-context-chip"]');
    await expect(allChips, '前置须在输入框挂载 18 张芯片').toHaveCount(18, { timeout: 10_000 });

    // 2) 切到内置浏览器实时画布，依次选第 1、2 个元素（编号 1、2，总数达 20）
    const { panel, canvas } = await loadInteractiveInBrowser(page, target);
    const toolbar = await openVisualToolbar(panel);
    await toolbar.locator('[data-testid="visual-anno-tool-select"]').first().click();
    const box = await canvas.boundingBox();

    // 添加第 1 项 (#hero-btn)
    await page.mouse.click(box.x + 110, box.y + 56);
    const bubble = page.locator('[data-testid="visual-anno-bubble"]').first();
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('标注一');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    // 添加第 2 项 (#secondary-btn)
    await page.mouse.click(box.x + 330, box.y + 56);
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('标注二');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    await expect(allChips, '18 + 2 应达到全局配额上限 20 张').toHaveCount(20, { timeout: 8_000 });
    const canvasBoxes = panel.locator('[data-testid="visual-anno-item-box"]');
    await expect(canvasBoxes).toHaveCount(2);
    const indicesBeforeDel = await canvasBoxes.evaluateAll((els) => els.map((e) => e.getAttribute('data-anno-index')));
    expect(indicesBeforeDel).toEqual(['1', '2']);

    // 3) 删除第 1 项 → 剩余第 2 项编号必须保持 "2" 不重排，总数变为 19
    const elementChips = page.locator('[data-testid="composer-context-chip"][data-chip-kind="element"]');
    await expect(elementChips).toHaveCount(2);
    await elementChips.first().locator('[data-testid="composer-context-chip-remove"]').first().click();

    await expect(allChips).toHaveCount(19, { timeout: 6_000 });
    await expect(canvasBoxes).toHaveCount(1, { timeout: 6_000 });
    await expect(canvasBoxes.first(), '删除第 1 项后第 2 项编号须稳定保持为 2 不重排').toHaveAttribute('data-anno-index', '2');

    // 4) 尝试连加 2 项（#third-btn 与 #fourth-btn）：仅第 1 次成功（编号稳定递增为 3，总数 20），第 2 次超额拒绝并提示
    await page.mouse.click(box.x + 100, box.y + 122);
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('标注三');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    await expect(allChips).toHaveCount(20, { timeout: 6_000 });
    await expect(canvasBoxes).toHaveCount(2);
    const indicesAfterAdd = await canvasBoxes.evaluateAll((els) => els.map((e) => e.getAttribute('data-anno-index')));
    expect(indicesAfterAdd, '新增项编号须稳定递增为 3，绝不复用已删的 1').toEqual(['2', '3']);

    // 第 21 张尝试 → 拒绝新增且展示配额提示
    await page.mouse.click(box.x + 300, box.y + 122);
    await page.waitForTimeout(300);
    await expect(allChips, '超过全局 20 配额须被拒绝，芯片总数恒 ≤ 20').toHaveCount(20);
    await expect(canvasBoxes, '画布标注项数须与左侧画布芯片严格 1:1 一致').toHaveCount(2);
    await expect(elementChips).toHaveCount(2);
    await expect(page.locator('body'), '超额拒绝时须展示上限提示').toContainText(/20|上限|已满|最多/);
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T05 [B05·左侧芯片实时双向同步与关画布重绘] 实时双向同步、关闭画布后在左侧删项仍可无残影重合成最新大图且文本框不被塞入机器代码', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t05');
  const target = await createTargetServer();
  try {
    const sid = crypto.randomUUID();
    const title = `R347_T05_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });
    const netRec = attachNetworkRecorder(page);

    const { panel, canvas } = await loadInteractiveInBrowser(page, target);
    const toolbar = await openVisualToolbar(panel);
    const box = await canvas.boundingBox();

    // 选 2 个元素 + 1 个矩形涂鸦
    await toolbar.locator('[data-testid="visual-anno-tool-select"]').first().click();
    await page.mouse.click(box.x + 110, box.y + 56);
    const bubble = page.locator('[data-testid="visual-anno-bubble"]').first();
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('保留按钮一');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    await page.mouse.click(box.x + 330, box.y + 56);
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('待删按钮二');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    await toolbar.locator('[data-testid="visual-anno-tool-rect"]').first().click();
    await page.mouse.move(box.x + 60, box.y + 160);
    await page.mouse.down();
    await page.mouse.move(box.x + 190, box.y + 230, { steps: 6 });
    await page.mouse.up();
    if (await bubble.isVisible().catch(() => false)) {
      await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('保留矩形区');
      await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
    }

    const rail = page.locator('[data-testid="composer-context-chips-rail"]').first();
    await expect(rail).toBeVisible({ timeout: 8_000 });
    const chips = rail.locator('[data-testid="composer-context-chip"]');
    await expect(chips, '右侧 3 项标注须实时同步为左侧 3 张芯片').toHaveCount(3, { timeout: 8_000 });
    await expect(composerBox(page), '输入框文本区须保持空白不被塞入机器代码').toHaveValue('');

    // 在画布打开态删左侧第 1 张芯片 → 右侧画布同步少 1 项
    await chips.first().locator('[data-testid="composer-context-chip-remove"]').first().click();
    await expect(chips).toHaveCount(2, { timeout: 6_000 });
    await expect(panel.locator('[data-testid="visual-anno-item-box"]')).toHaveCount(2, { timeout: 6_000 });

    // 关闭右侧浏览器面板，再在左侧点击删除其中 1 张子芯片，然后发送 → 须在无画布挂载态下重合成最新大图并成功上传发送
    const closeRightBtn = rightPanel(page).getByRole('button', { name: /关闭面板|关闭/ }).first();
    await expect(closeRightBtn).toBeVisible({ timeout: 6_000 });
    await closeRightBtn.click();
    await expect(panel).toBeHidden({ timeout: 6_000 });

    await chips.first().locator('[data-testid="composer-context-chip-remove"]').first().click();
    await expect(chips, '关闭画布后在左侧删单项须即时降至 1 张').toHaveCount(1, { timeout: 6_000 });
    await expect(composerBox(page), '删除前后文本框均保持空白无机器代码').toHaveValue('');

    await composerBox(page).fill('请按剩余 1 处标注修改');
    await composerBox(page).press('Enter');

    await expect.poll(() => netRec.chats.length, { timeout: 15_000, message: '手动发送须发出 POST /api/chat' }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => netRec.uploads.length, { timeout: 15_000, message: '关闭画布后仍须重合成并经 /api/upload 上传最新标注图' }).toBeGreaterThanOrEqual(1);
    await expect(page.locator('[data-testid="message-context-card"]'), '消息流须只保留未删的 1 张折叠卡').toHaveCount(1, { timeout: 12_000 });
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T06 [B06·芯片浮层展开与色块] 点击芯片弹出「将随本条消息发送」浮层、局部缩略图、可编辑批注、等宽 Selector 与带色块的计算样式表', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t06');
  const target = await createTargetServer();
  try {
    const sid = crypto.randomUUID();
    const title = `R347_T06_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    const { panel, canvas } = await loadInteractiveInBrowser(page, target);
    const toolbar = await openVisualToolbar(panel);
    await toolbar.locator('[data-testid="visual-anno-tool-select"]').first().click();

    const box = await canvas.boundingBox();
    // 选中蓝底白字按钮 #hero-btn
    await page.mouse.click(box.x + 110, box.y + 56);
    const bubble = page.locator('[data-testid="visual-anno-bubble"]').first();
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('初始按钮批注');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    const chip = page.locator('[data-testid="composer-context-chip"][data-chip-kind="element"]').first();
    await expect(chip).toBeVisible({ timeout: 8_000 });
    await chip.click();

    const pop = page.locator('[data-testid="composer-chip-popover"]').first();
    await expect(pop, '点击芯片须弹出 [data-testid="composer-chip-popover"]').toBeVisible({ timeout: 6_000 });
    await expect(pop, '浮层抬头须显示「将随本条消息发送」').toContainText('将随本条消息发送');

    // 验证局部缩略图已解码
    const thumb = pop.locator('img').first();
    await waitImgDecoded(thumb, 'T06 芯片浮层局部裁切缩略图');

    // 验证可编辑「你的批注」
    const noteInput = pop.locator('[data-testid="composer-chip-note-input"]').first();
    await expect(noteInput).toBeVisible();
    await expect(noteInput).toHaveValue('初始按钮批注');
    await noteInput.fill('更新后的按钮批注');
    await expect(noteInput).toHaveValue('更新后的按钮批注');

    // 验证元素标签展示（button / hero-btn）
    await expect(pop).toContainText(/button|hero-btn|Primary Hero CTA/i);

    // 展开「显示 N 项详情」
    const detailsToggle = pop.locator('[data-testid="composer-chip-details-toggle"]').first();
    await expect(detailsToggle, '须显示「显示 N 项详情」切换开关').toBeVisible({ timeout: 6_000 });
    await expect(detailsToggle).toContainText(/显示\s*\d+\s*项详情/);
    await detailsToggle.click();
    await expect(detailsToggle).toContainText(/隐藏详情/);

    // 验证 Selector 等宽代码块与 Computed styles 键值表及合法颜色迷你色块
    const detailInfo = await pop.evaluate((root) => {
      const text = root.innerText || '';
      const hasSelector = /#hero-btn|button/i.test(text);
      const hasColorProp = /(background-color|color)/i.test(text);
      // 检查等宽字体代码块（code/pre 或 monospace 样式）
      const monoNodes = [...root.querySelectorAll('code, pre, [data-testid="message-context-selector"]')].filter((el) => {
        const ff = getComputedStyle(el).fontFamily.toLowerCase();
        return ff.includes('mono') || ff.includes('menlo') || ff.includes('consolas') || ff.includes('courier') || el.tagName === 'CODE' || el.tagName === 'PRE';
      });
      // 检查颜色值旁迷你色块（带非透明非白实底色的小方块 span/div）
      const swatches = [...root.querySelectorAll('span, div, i')].filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.width > 24 || r.height < 6 || r.height > 24) return false;
        const bg = getComputedStyle(el).backgroundColor;
        return bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
      });
      return {
        hasSelector,
        hasColorProp,
        monoCount: monoNodes.length,
        swatchCount: swatches.length,
      };
    });
    expect(detailInfo.hasSelector, '展开详情须展示元素 Selector').toBe(true);
    expect(detailInfo.hasColorProp, '展开详情须展示 Computed styles 颜色计算属性').toBe(true);
    expect(detailInfo.monoCount, 'Selector 须以等宽代码块展示').toBeGreaterThanOrEqual(1);
    expect(detailInfo.swatchCount, '合法颜色值旁须附迷你色块').toBeGreaterThanOrEqual(1);
  } finally {
    await target.close();
    await inst.stop();
  }
});
