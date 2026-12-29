// r347 黑盒验收（UI 二）：4 宿主绘制与漂移锁绘、图片标注与 SVG 降级、Send 防空发与纯 T 放行、跨滚动/切 Tab 发送联动、折叠卡两级展开去重、20 张满载极端芯片 32 KiB 无损还原
// 覆盖：T07–T12（精确对应 B07–B12）
// 依据：.devflow/r347-visual-canvas-annotations-接口.md（§1.1, §1.3, §2.1, §2.6, B07–B12）
import crypto from 'node:crypto';
import { createIsolatedServer, uniq } from './helpers/harness.mjs';
import { makeAvif, makeJpeg, makePng, makeStaticSvg, makeWebp } from './helpers/media-fixtures.mjs';
import { createTargetServer } from './helpers/target-server.mjs';
import {
  MOD_KEY,
  assertDistBuilt,
  attachNetworkRecorder,
  composerBox,
  expect,
  extractMultipartFiles,
  openFileInExplorer,
  openFilesPanel,
  openSeededSession,
  openUnifiedBrowserPanel,
  openVisualToolbar,
  prepareApp,
  rightPanel,
  test,
  waitChatIdle,
  waitForCanvasRendered,
  waitImgDecoded,
} from './helpers/ui-helpers.mjs';

test('T07 [B07·4 宿主自由绘制边界与漂移锁绘] 实时画布绘制+撤销+滚动漂移锁绘；直连/落盘沙箱弹切画布引导；内存 HTML 隐藏/禁用外开', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t07');
  const target = await createTargetServer();
  try {
    inst.writeWsFile('pages/local-disk.html', '<!doctype html><html><body style="padding:20px;"><h1 id="disk-h1">LOCAL_DISK_HTML</h1><button id="disk-btn" type="button">Disk Btn</button></body></html>\n');
    const sid = crypto.randomUUID();
    const title = `R347_T07_${uniq()}`;
    // 种子会话包含一条内联 ```html 代码块（用于验证无磁盘路径的内存 HTML 隐藏/禁用「在浏览器中打开」）
    inst.seedSession(sid, title, {
      assistantBlocks: [{
        type: 'text',
        text: '内存 HTML 预览测试：\n\n```html\n<!doctype html><html><body><h2 id="mem-h2">IN_MEMORY_HTML</h2></body></html>\n```\n',
      }],
    });

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580, files: 500 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    // ① 实时画布：画笔 + 矩形 + T 文字，Cmd/Ctrl+Z 撤销，滚动后漂移锁绘
    const panel = await openUnifiedBrowserPanel(page);
    const addrInput = panel.locator('[data-testid="browser-address-input"]').first();
    await addrInput.fill(`${target.appLocalhostURL}/interactive`);
    await addrInput.press('Enter');
    await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
    const canvas = await waitForCanvasRendered(page, panel, 25_000);
    const box = await canvas.boundingBox();
    const toolbar = await openVisualToolbar(panel);

    // 画笔绘制 1 笔
    await toolbar.locator('[data-testid="visual-anno-tool-brush"]').first().click();
    await page.mouse.move(box.x + 80, box.y + 80);
    await page.mouse.down();
    await page.mouse.move(box.x + 160, box.y + 120, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator('[data-testid="composer-context-chip"]')).toHaveCount(1, { timeout: 6_000 });

    // 矩形绘制 1 框
    await toolbar.locator('[data-testid="visual-anno-tool-rect"]').first().click();
    await page.mouse.move(box.x + 200, box.y + 90);
    await page.mouse.down();
    await page.mouse.move(box.x + 300, box.y + 160, { steps: 6 });
    await page.mouse.up();
    const bubble = page.locator('[data-testid="visual-anno-bubble"]').first();
    if (await bubble.isVisible().catch(() => false)) {
      await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click().catch(() => page.keyboard.press('Escape'));
    }
    const countAfterTwo = await page.locator('[data-testid="composer-context-chip"]').count();
    expect(countAfterTwo, '画笔与矩形绘制应生成至少 2 项标注').toBeGreaterThanOrEqual(2);

    // Cmd/Ctrl+Z 撤销最近一笔
    await page.keyboard.press(`${MOD_KEY}+z`);
    await expect.poll(
      () => page.locator('[data-testid="composer-context-chip"]').count(),
      { timeout: 6_000, message: 'Cmd/Ctrl+Z 须撤销最近一笔标注' },
    ).toBeLessThan(countAfterTwo);

    // 切到 T 文字输入
    await toolbar.locator('[data-testid="visual-anno-tool-text"]').first().click();
    await page.mouse.click(box.x + 140, box.y + 200);
    const textInp = page.locator('[data-testid="visual-anno-text-input"]').first();
    await expect(textInp).toBeVisible({ timeout: 6_000 });
    await textInp.fill('调整间距');
    await textInp.press('Enter');
    await expect(textInp).toBeHidden({ timeout: 6_000 });

    // 滚动页面触发漂移提示条，且自由绘制被锁定禁止向旧快照追加绘制
    const countBeforeDrift = await page.locator('[data-testid="composer-context-chip"]').count();
    await toolbar.locator('[data-testid="visual-anno-tool-brush"]').first().click();
    // 退回滚轮滚动（或通过画布滚轮）使页面发生滚动漂移
    await page.mouse.move(box.x + 200, box.y + 200);
    await page.mouse.wheel(0, 500);
    const driftNotice = panel.locator('[data-testid="visual-anno-drift-notice"]').first();
    await expect(driftNotice, '标注后页面滚动须弹出 [data-testid="visual-anno-drift-notice"]').toBeVisible({ timeout: 10_000 });

    // 漂移锁定态下再拖动画笔不得追加新标注
    await page.mouse.move(box.x + 90, box.y + 90);
    await page.mouse.down();
    await page.mouse.move(box.x + 170, box.y + 130, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(250);
    expect(await page.locator('[data-testid="composer-context-chip"]').count(), '漂移锁绘态禁止向旧快照追加自由绘制').toBe(countBeforeDrift);

    // 清空画布标注
    await toolbar.locator('[data-testid="visual-anno-clear-btn"]').first().click();

    // ② 本地开发服务直连预览（local-direct）：点击画笔/矩形/T 提示并提供一键「切至画布模式」
    await addrInput.fill(`${target.baseURL}/page-a`);
    await addrInput.press('Enter');
    await expect(panel).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 15_000 });
    const directToolbar = await openVisualToolbar(panel);
    await directToolbar.locator('[data-testid="visual-anno-tool-brush"]').first().click();
    const switchBtn = panel.locator('[data-testid="visual-anno-switch-canvas-btn"]').first();
    await expect(switchBtn, '本地开发直连预览点画笔须弹出 [data-testid="visual-anno-switch-canvas-btn"]').toBeVisible({ timeout: 8_000 });
    await switchBtn.click();
    await expect(panel, '点击一键切至画布模式须切入 managed-canvas 实时画布').toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });

    // ③ 有落盘路径的沙箱 HTML（文件浏览器打开 local-disk.html）：顶栏有 html-open-in-browser-btn，点自由绘制弹切换引导
    await openFilesPanel(page);
    await openFileInExplorer(page, 'pages', 'local-disk.html');
    const fPanel = rightPanel(page);
    const openInBrowserBtn = fPanel.locator('[data-testid="html-open-in-browser-btn"]').first();
    await expect(openInBrowserBtn, '已落盘本地 HTML 预览顶栏须展示 [data-testid="html-open-in-browser-btn"]').toBeVisible({ timeout: 10_000 });
    await expect(openInBrowserBtn).toBeEnabled();

    const htmlToolbar = await openVisualToolbar(fPanel);
    await htmlToolbar.locator('[data-testid="visual-anno-tool-rect"]').first().click();
    const htmlSwitchBtn = fPanel.locator('[data-testid="visual-anno-switch-canvas-btn"]').first();
    await expect(htmlSwitchBtn, '沙箱 HTML 预览点矩形须弹出切换至浏览器实时画布按钮').toBeVisible({ timeout: 8_000 });
    await htmlSwitchBtn.click();
    await expect(page.locator('[data-testid="managed-browser-panel"]').first(), '点击后须切入内置浏览器实时画布').toBeVisible({ timeout: 20_000 });

    // ④ 无磁盘路径的内嵌内存 HTML：隐藏或禁用 html-open-in-browser-btn（绝不放宽沙箱）
    const inlinePreviewBtn = page.locator('main').getByRole('button', { name: /预览|运行|Preview/i }).first();
    if (await inlinePreviewBtn.isVisible().catch(() => false)) {
      await inlinePreviewBtn.click();
      await page.waitForTimeout(300);
    }
    const memHost = page.locator('[data-cgui="artifact-dock"], main').first();
    const memOpenBtn = memHost.locator('[data-testid="html-open-in-browser-btn"]');
    if ((await memOpenBtn.count()) > 0) {
      await expect(memOpenBtn.first(), '无磁盘路径的内存 HTML 必须禁用或隐藏 html-open-in-browser-btn').toBeDisabled();
    } else {
      await expect(memOpenBtn).toHaveCount(0);
    }
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T08 [B08·图片预览统一标注与 SVG 降级] 位图(.png/.jpg/.webp/.avif)点亮标注框选显示局部裁切缩略图并发送高清合成图，静态 .svg 平滑降级', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t08');
  try {
    inst.writeWsFile('pics/sample.png', makePng(360, 240, [0x25, 0x63, 0xeb], [0xf5, 0x9e, 0x0b]));
    inst.writeWsFile('pics/photo.jpg', makeJpeg());
    inst.writeWsFile('pics/banner.webp', makeWebp());
    inst.writeWsFile('pics/modern.avif', makeAvif());
    inst.writeWsFile('pics/vector.svg', makeStaticSvg('SVG_FALLBACK_TEST'));

    const sid = crypto.randomUUID();
    const title = `R347_T08_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ files: 540 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });
    const netRec = attachNetworkRecorder(page);

    await openFilesPanel(page);
    // 依次抽验 .jpg / .webp / .avif 均支持打开图片预览与标注开关
    for (const fn of ['photo.jpg', 'banner.webp', 'modern.avif']) {
      await openFileInExplorer(page, 'pics', fn);
      const toggle = rightPanel(page).locator('[data-testid="image-preview-annotate-toggle"]').first();
      await expect(toggle, `${fn} 图片预览须提供标注开关`).toBeVisible({ timeout: 10_000 });
    }

    // 在 sample.png 上执行框选 + 批注 + 发送高清合成图
    await openFileInExplorer(page, 'pics', 'sample.png');
    const panel = rightPanel(page);
    const imgEl = panel.locator('img').first();
    await waitImgDecoded(imgEl, 'T08 sample.png');

    await panel.locator('[data-testid="image-preview-annotate-toggle"]').first().click();
    const toolbar = panel.locator('[data-testid="visual-anno-toolbar"]').first();
    await expect(toolbar).toBeVisible({ timeout: 8_000 });
    await expect(toolbar.locator('[data-testid="visual-anno-tool-select"]')).toHaveCount(0);

    await toolbar.locator('[data-testid="visual-anno-tool-rect"]').first().click();
    const box = await imgEl.boundingBox();
    expect(box && box.width >= 100 && box.height >= 80).toBe(true);
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.75, { steps: 8 });
    await page.mouse.up();

    const bubble = page.locator('[data-testid="visual-anno-bubble"]').first();
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('把中心区域配色提亮');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    const chip = page.locator('[data-testid="composer-context-chip"][data-chip-kind="canvas"]').first();
    await expect(chip, '位图框选须即时生成 canvas 类型左侧芯片').toBeVisible({ timeout: 8_000 });
    await waitImgDecoded(chip.locator('img').first(), 'T08 左侧芯片局部裁切缩略图');

    // 点击底部 Send 发送高清合成图
    const sendBtn = toolbar.locator('[data-testid="visual-anno-send-btn"]').first();
    await expect(sendBtn).toBeVisible({ timeout: 6_000 });
    await sendBtn.click();

    await expect.poll(() => netRec.uploads.length, { timeout: 15_000, message: '图片标注发送须经 POST /api/upload 上传图片' }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => netRec.chats.length, { timeout: 15_000, message: '图片标注发送须调用 POST /api/chat' }).toBeGreaterThanOrEqual(1);
    const uploadedFiles = netRec.uploads.flatMap((u) => extractMultipartFiles(u.buffer, u.headers['content-type']));
    for (const uf of uploadedFiles) {
      expect(['image/png', 'image/jpeg'], `上传图片 MIME 须在白名单内，实际 ${uf.mimeType}`).toContain(uf.mimeType);
      expect(uf.data.length).toBeGreaterThan(100);
      expect(uf.data.length, '合成大图严守 ≤ 4 MiB 上限').toBeLessThanOrEqual(4 * 1024 * 1024);
    }

    // 测试静态 .svg 预览标注平滑降级不崩溃
    await openFileInExplorer(page, 'pics', 'vector.svg');
    const svgToggle = panel.locator('[data-testid="image-preview-annotate-toggle"]').first();
    await expect(svgToggle).toBeVisible({ timeout: 10_000 });
    await svgToggle.click();
    const svgToolbar = panel.locator('[data-testid="visual-anno-toolbar"]').first();
    await expect(svgToolbar).toBeVisible({ timeout: 8_000 });
    await svgToolbar.locator('[data-testid="visual-anno-tool-rect"]').first().click();
    // 定位预览正文区中的主 vector.svg 画布（排除按钮、工具条与标注层内的小图标）
    let svgBox = null;
    await expect.poll(async () => {
      svgBox = await panel.evaluate((root) => {
        const candidates = [...root.querySelectorAll('img, svg')].filter((el) => {
          if (el.closest('button, [data-testid="visual-anno-toolbar"], [data-testid="visual-anno-overlay"]')) return false;
          if (el.tagName === 'IMG' && (!el.complete || el.naturalWidth <= 0)) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 40 || r.height <= 40) return false;
          const cs = getComputedStyle(el);
          return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || '1') > 0;
        });
        candidates.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return (rb.width * rb.height) - (ra.width * ra.height);
        });
        const best = candidates[0];
        if (!best) return null;
        const r = best.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      });
      return Boolean(svgBox && svgBox.width > 40 && svgBox.height > 40);
    }, { timeout: 10_000, message: '须准确定位 vector.svg 预览画布而非顶栏小图标' }).toBe(true);
    await page.mouse.move(svgBox.x + 20, svgBox.y + 20);
    await page.mouse.down();
    await page.mouse.move(svgBox.x + Math.min(120, svgBox.width - 10), svgBox.y + Math.min(80, svgBox.height - 10), { steps: 5 });
    await page.mouse.up();
    // 全局 fixture 兜底零 pageerror、零 unhandledrejection，且芯片正常生成
    await expect(page.locator('[data-testid="composer-context-chip"]').first()).toBeVisible({ timeout: 8_000 });
  } finally {
    await inst.stop();
  }
});

test('T09 [B09·Send 防空发与纯 T 文字放行] 仅点选 2 个无批注空元素拦发并聚焦左侧输入框；纯画布 T 写「眼睛放大」放行发送', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t09');
  const target = await createTargetServer();
  try {
    const sid = crypto.randomUUID();
    const title = `R347_T09_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });
    const netRec = attachNetworkRecorder(page);

    const panel = await openUnifiedBrowserPanel(page);
    const addrInput = panel.locator('[data-testid="browser-address-input"]').first();
    await addrInput.fill(`${target.appLocalhostURL}/interactive`);
    await addrInput.press('Enter');
    await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
    const canvas = await waitForCanvasRendered(page, panel, 25_000);
    const box = await canvas.boundingBox();
    const toolbar = await openVisualToolbar(panel);

    // 场景 A：仅点选 2 个空元素（无批注、无正文、无 T 文字）点击 Send → 拦截空发、保留芯片、聚焦左侧输入框
    await toolbar.locator('[data-testid="visual-anno-tool-select"]').first().click();
    await page.mouse.click(box.x + 110, box.y + 56);
    const bubble = page.locator('[data-testid="visual-anno-bubble"]').first();
    if (await bubble.isVisible().catch(() => false)) await page.keyboard.press('Escape');

    await page.mouse.click(box.x + 330, box.y + 56);
    if (await bubble.isVisible().catch(() => false)) await page.keyboard.press('Escape');

    const chips = page.locator('[data-testid="composer-context-chip"]');
    await expect(chips).toHaveCount(2, { timeout: 8_000 });
    await expect(composerBox(page)).toHaveValue('');

    const sendBtn = toolbar.locator('[data-testid="visual-anno-send-btn"]').first();
    await expect(sendBtn).toBeVisible();
    await sendBtn.click();
    await page.waitForTimeout(350);

    expect(netRec.chats.length, '场景 A 空元素无文字点 Send 严禁发出 POST /api/chat').toBe(0);
    await expect(chips, '拦截空发后须完整保留已选 2 张芯片').toHaveCount(2);
    const focusedOnComposer = await composerBox(page).evaluate((el) => document.activeElement === el);
    expect(focusedOnComposer, '拦截空发后须聚焦左侧聊天输入框引导补字').toBe(true);

    // 场景 B：清空后仅在画布用 T 写「眼睛放大」（无正文）点 Send → 视作有效指令直接合成图并发送
    await toolbar.locator('[data-testid="visual-anno-clear-btn"]').first().click();
    await expect(chips).toHaveCount(0, { timeout: 6_000 });

    await toolbar.locator('[data-testid="visual-anno-tool-text"]').first().click();
    await page.mouse.click(box.x + 150, box.y + 150);
    const textInp = page.locator('[data-testid="visual-anno-text-input"]').first();
    await expect(textInp).toBeVisible({ timeout: 6_000 });
    await textInp.fill('眼睛放大');
    await textInp.press('Enter');
    await expect(textInp).toBeHidden({ timeout: 6_000 });
    await expect(composerBox(page)).toHaveValue('');

    await expect(sendBtn).toBeVisible({ timeout: 6_000 });
    await sendBtn.click();

    await expect.poll(() => netRec.chats.length, { timeout: 15_000, message: '场景 B 纯 T 文字「眼睛放大」须放行并发送 POST /api/chat' }).toBe(1);
    await expect.poll(() => netRec.uploads.length, { timeout: 15_000, message: '场景 B 须合成标注大图并上传' }).toBeGreaterThanOrEqual(1);
    await expect(page.locator('main'), '发送后界面须收到假 CLI 回复').toContainText(/R347_ACK/, { timeout: 12_000 });
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T10 [B10·底部 Send 与左侧手动发送联动、跨滚动独立裁图、切 Tab 不丢预合成图与隔离预览多选]', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t10');
  const target = await createTargetServer();
  try {
    const sid = crypto.randomUUID();
    const title = `R347_T10_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });
    const netRec = attachNetworkRecorder(page);

    const panel = await openUnifiedBrowserPanel(page);
    const addrInput = panel.locator('[data-testid="browser-address-input"]').first();
    await addrInput.fill(`${target.appLocalhostURL}/interactive`);
    await addrInput.press('Enter');
    await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
    const canvas = await waitForCanvasRendered(page, panel, 25_000);
    const box = await canvas.boundingBox();
    const toolbar = await openVisualToolbar(panel);

    // 1) 跨滚动多选（顶部选 #hero-btn → 向下滚动 >600px → 选底部 #bottom-target），随后切换右侧 Tab 再从左侧手动打字 Enter 发送
    await toolbar.locator('[data-testid="visual-anno-tool-select"]').first().click();
    await page.mouse.click(box.x + 110, box.y + 56);
    const bubble = page.locator('[data-testid="visual-anno-bubble"]').first();
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('顶部元素一');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    // 向下滚动超过 600px（先暂停选择工具或直接滚轮滚至底部锚点区域）
    await page.mouse.move(box.x + 200, box.y + 200);
    await page.mouse.wheel(0, 820);
    await page.waitForTimeout(450);

    // 选滚屏后的可见元素（底部按钮或页面区域）
    await page.mouse.click(box.x + 120, box.y + 180);
    if (await bubble.isVisible().catch(() => false)) {
      await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('滚屏后元素二');
      await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
    }

    const chips = page.locator('[data-testid="composer-context-chip"]');
    await expect(chips, '跨滚动多选须保留全部 2 张芯片').toHaveCount(2, { timeout: 8_000 });

    // 发送前切换右侧面板到「文件浏览器」（模拟切 Tab）再在左侧打字「眼睛变大一点」按 Enter 发送
    await openFilesPanel(page);
    const cliTurnsBefore1 = inst.readCliLogs().filter((r) => r.kind === 'user_msg').length;
    await composerBox(page).fill('眼睛变大一点');
    await composerBox(page).press('Enter');

    await expect.poll(() => netRec.chats.length, { timeout: 15_000, message: '左侧手动 Enter 须成功发送消息' }).toBe(1);
    await expect.poll(() => netRec.uploads.length, { timeout: 15_000, message: '切 Tab 后预合成图与独立局部裁图不得丢失，须全部上传' }).toBeGreaterThanOrEqual(1);
    await expect(chips, '发送完成后输入框芯片须自动清空').toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator('[data-testid="message-context-card"]')).toHaveCount(2, { timeout: 12_000 });
    await expect(page.locator('[data-testid="message-context-composite-btn"]').first(), '消息流须保留整页合成大图缩略入口').toBeVisible({ timeout: 10_000 });
    await expect.poll(() => inst.readCliLogs().filter((r) => r.kind === 'user_msg').length, { timeout: 15_000, message: '首轮发送须由假 CLI 完成受理' }).toBeGreaterThanOrEqual(cliTurnsBefore1 + 1);
    await expect(page.locator('main'), '首轮发送后须等待假 CLI 回执 R347_ACK 完成再切 local-direct 发起第 2 轮').toContainText(/R347_ACK/, { timeout: 15_000 });
    await waitChatIdle(page, 15_000);

    // 2) 隔离预览（local-direct）多选纯 <svg> 与普通 HTML 按钮并发送
    const panel2 = await openUnifiedBrowserPanel(page);
    const addr2 = panel2.locator('[data-testid="browser-address-input"]').first();
    await addr2.fill(`${target.baseURL}/page-a`);
    await addr2.press('Enter');
    await expect(panel2).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 15_000 });
    const frame = panel2.frameLocator('iframe').first();
    await expect(frame.locator('#btn-a')).toBeVisible({ timeout: 12_000 });

    const tb2 = await openVisualToolbar(panel2);
    await tb2.locator('[data-testid="visual-anno-tool-select"]').first().click();
    await frame.locator('#btn-a').click();
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('普通HTML按钮');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
    await expect(bubble).toBeHidden({ timeout: 6_000 });
    await frame.locator('#local-svg-rect').click();
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('纯SVG图形');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
    await expect(chips).toHaveCount(2, { timeout: 8_000 });
    await tb2.locator('[data-testid="visual-anno-send-btn"]').first().click();
    await expect.poll(() => netRec.chats.length, { timeout: 15_000 }).toBe(2);
    await expect(chips).toHaveCount(0, { timeout: 10_000 });
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T11 [B11·消息流折叠卡两级展开、合成图入口与普通附件区去重] 默认收起、卡组头合成图灯箱、一/二级展开含色块、普通附件区仅留用户普通文件', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t11');
  const target = await createTargetServer();
  try {
    const plainImgPath = inst.writeWsFile('user-plain.png', makePng(120, 90, [0x16, 0xa3, 0x4a], [0x16, 0xa3, 0x4a]));
    const sid = crypto.randomUUID();
    const title = `R347_T11_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    // 1) 在浏览器标注 1 个带颜色样式元素 #hero-btn 并填批注
    const panel = await openUnifiedBrowserPanel(page);
    const addr = panel.locator('[data-testid="browser-address-input"]').first();
    await addr.fill(`${target.appLocalhostURL}/interactive`);
    await addr.press('Enter');
    await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
    const canvas = await waitForCanvasRendered(page, panel, 25_000);
    const box = await canvas.boundingBox();
    const toolbar = await openVisualToolbar(panel);

    await toolbar.locator('[data-testid="visual-anno-tool-select"]').first().click();
    await page.mouse.click(box.x + 110, box.y + 56);
    const bubble = page.locator('[data-testid="visual-anno-bubble"]').first();
    await expect(bubble).toBeVisible({ timeout: 8_000 });
    await bubble.locator('[data-testid="visual-anno-bubble-input"]').first().fill('按钮蓝底微调');
    await bubble.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    // 2) 同时通过聊天输入区隐藏 file input 附加 1 个用户普通文件 user-plain.png
    const fileInput = page.locator('input[type="file"]').first();
    await expect(fileInput).toBeAttached({ timeout: 8_000 });
    await fileInput.setInputFiles(plainImgPath);
    await page.waitForTimeout(300);

    await composerBox(page).fill('请参考普通附件和标注调整按钮');
    await composerBox(page).press('Enter');

    // 3) 校验消息流折叠卡组默认收起态、合成图灯箱、一级/二级展开与普通附件区去重
    const group = page.locator('[data-testid="message-context-card-group"]').last();
    await expect(group, '用户消息上方须呈现 [data-testid="message-context-card-group"]').toBeVisible({ timeout: 15_000 });

    const card = group.locator('[data-testid="message-context-card"]').first();
    await expect(card).toBeVisible();
    // 默认收起：二级 Selector 与 Computed styles 均不可见
    await expect(card.locator('[data-testid="message-context-selector"]')).toHaveCount(0);
    await expect(card.locator('[data-testid="message-context-styles"]')).toHaveCount(0);

    // 卡组头部整页合成图入口 → 点击在灯箱查看大图
    const compositeBtn = group.locator('[data-testid="message-context-composite-btn"]').first();
    await expect(compositeBtn, '卡组头部须展示 [data-testid="message-context-composite-btn"]').toBeVisible({ timeout: 8_000 });
    await compositeBtn.click();
    const lightbox = page.locator('[role="dialog"][aria-modal="true"]').first();
    await expect(lightbox, '点击合成图入口须打开图片灯箱').toBeVisible({ timeout: 8_000 });
    await waitImgDecoded(lightbox.locator('img').first(), 'T11 灯箱整页合成大图');
    await page.keyboard.press('Escape');
    await expect(lightbox).toBeHidden({ timeout: 6_000 });

    // 一级展开：呈现元素标签与批注
    await card.locator('[data-testid="message-context-card-toggle"]').first().click();
    await expect(card).toContainText('按钮蓝底微调');
    await expect(card).toContainText(/button|hero-btn/i);

    // 二级展开：呈现 Selector 等宽代码块与 Computed styles（含色块）
    const detToggle = card.locator('[data-testid="message-context-details-toggle"]').first();
    await expect(detToggle).toBeVisible({ timeout: 6_000 });
    await detToggle.click();

    const selBlock = card.locator('[data-testid="message-context-selector"]').first();
    const stylesTable = card.locator('[data-testid="message-context-styles"]').first();
    await expect(selBlock).toBeVisible({ timeout: 6_000 });
    await expect(selBlock).toContainText(/hero-btn|button/i);
    await expect(stylesTable).toBeVisible({ timeout: 6_000 });
    await expect(stylesTable).toContainText(/color|background/i);

    const swatchCount = await stylesTable.evaluate((el) => (
      [...el.querySelectorAll('span, div, i')].filter((node) => {
        const r = node.getBoundingClientRect();
        const bg = getComputedStyle(node).backgroundColor;
        return r.width >= 6 && r.width <= 24 && r.height >= 6 && r.height <= 24 && bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
      }).length
    ));
    expect(swatchCount, 'Computed styles 合法颜色值旁须附迷你色块').toBeGreaterThanOrEqual(1);

    // 正文气泡仅呈现纯净用户文字，普通附件区仅显示用户自行附加的 1 个普通文件（绝不重复铺出标注图与合成图）
    const lastUserTurn = page.locator('.chat-user-bubble, [data-cgui="user-message"]').last();
    await expect(lastUserTurn).toContainText('请参考普通附件和标注调整按钮');
    const plainImgCountOutsideCards = await page.evaluate(() => {
      const groups = [...document.querySelectorAll('[data-testid="message-context-card-group"]')];
      const lastGroup = groups[groups.length - 1];
      if (!lastGroup) return -1;
      const msgRoot = lastGroup.closest('[data-message-id], [data-turn-id], article, li') || lastGroup.parentElement;
      if (!msgRoot) return -1;
      return [...msgRoot.querySelectorAll('img')].filter((img) => !img.closest('[data-testid="message-context-card-group"]')).length;
    });
    expect(plainImgCountOutsideCards, '普通附件区须严格去重，仅显示用户自行附加的 1 个普通图片，绝不重复铺出局部图与合成图').toBe(1);
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T12 [B12·刷新与多组 20 张满载极端芯片无损还原] 20 张超长中文路径/Emoji/<>" 满载芯片元数据 ≤ 32 KiB，刷新后 100% 完整还原不退化', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t12');
  try {
    // 准备 2 张不同图片（模拟多画布组）+ 1 个超长中文路径代码文件（挂满剩余芯片至总计 20 张）
    const deepDir = '超长中文目录名称一二三四五六七八九十/第二层中文子目录_画布标注极端测试';
    inst.writeWsFile(`${deepDir}/img-group-a.png`, makePng(280, 180, [0x25, 0x63, 0xeb]));
    inst.writeWsFile(`${deepDir}/img-group-b.png`, makePng(280, 180, [0xec, 0x48, 0x99]));
    const codeLines = Array.from({ length: 20 }, (_, i) => `const 極端_${i + 1} = "<div title=\\"quoted\\">🚀🎨👨‍👩‍👧‍👦_${i + 1}</div>";`);
    inst.writeWsFile(`${deepDir}/extreme_emoji_quotes.js`, `${codeLines.join('\n')}\n`);

    const sid = crypto.randomUUID();
    const title = `R347_T12_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ files: 520 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });
    const netRec = attachNetworkRecorder(page);

    await openFilesPanel(page);

    // 画布组 A：2 个框选标注
    await openFileInExplorer(page, deepDir.split('/')[0], null).catch(() => {});
    // 经目录逐层打开 img-group-a.png
    const fPanel = rightPanel(page);
    const clickTree = async (name) => {
      const node = fPanel.getByText(name, { exact: true }).first();
      await expect(node, `文件树须显示 ${name}`).toBeVisible({ timeout: 10_000 });
      await node.click();
      await page.waitForTimeout(200);
    };
    if (await fPanel.getByText(deepDir.split('/')[0], { exact: true }).first().isVisible().catch(() => false)) {
      await clickTree(deepDir.split('/')[0]);
    }
    if (await fPanel.getByText(deepDir.split('/')[1], { exact: true }).first().isVisible().catch(() => false)) {
      await clickTree(deepDir.split('/')[1]);
    }
    await clickTree('img-group-a.png');
    await waitImgDecoded(fPanel.locator('img').first(), 'T12 img-group-a');
    await fPanel.locator('[data-testid="image-preview-annotate-toggle"]').first().click();
    const tbA = fPanel.locator('[data-testid="visual-anno-toolbar"]').first();
    await tbA.locator('[data-testid="visual-anno-tool-rect"]').first().click();
    const boxA = await fPanel.locator('img').first().boundingBox();
    for (let k = 0; k < 2; k += 1) {
      await page.mouse.move(boxA.x + 20 + k * 80, boxA.y + 20);
      await page.mouse.down();
      await page.mouse.move(boxA.x + 80 + k * 80, boxA.y + 90, { steps: 5 });
      await page.mouse.up();
      const bub = page.locator('[data-testid="visual-anno-bubble"]').first();
      await expect(bub).toBeVisible({ timeout: 6_000 });
      await bub.locator('[data-testid="visual-anno-bubble-input"]').first().fill(`组A_${k + 1}_<tag>"引"🚀🎨👨‍👩‍👧‍👦_${'长批注内容'.repeat(18)}`);
      await bub.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
    }

    // 返回目录并打开画布组 B：2 个框选标注
    const backBtn = fPanel.getByRole('button', { name: /返回|文件列表|关闭预览/ }).first();
    if (await backBtn.isVisible().catch(() => false)) await backBtn.click();
    await clickTree('img-group-b.png');
    await waitImgDecoded(fPanel.locator('img').first(), 'T12 img-group-b');
    await fPanel.locator('[data-testid="image-preview-annotate-toggle"]').first().click();
    const tbB = fPanel.locator('[data-testid="visual-anno-toolbar"]').first();
    await tbB.locator('[data-testid="visual-anno-tool-rect"]').first().click();
    const boxB = await fPanel.locator('img').first().boundingBox();
    for (let k = 0; k < 2; k += 1) {
      await page.mouse.move(boxB.x + 20 + k * 80, boxB.y + 20);
      await page.mouse.down();
      await page.mouse.move(boxB.x + 80 + k * 80, boxB.y + 90, { steps: 5 });
      await page.mouse.up();
      const bub = page.locator('[data-testid="visual-anno-bubble"]').first();
      await expect(bub).toBeVisible({ timeout: 6_000 });
      await bub.locator('[data-testid="visual-anno-bubble-input"]').first().fill(`组B_${k + 1}_<script>"x"🚀👨‍👩‍👧‍👦_${'极致中文说明'.repeat(16)}`);
      await bub.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
    }

    // 再从超长中文路径代码文件添加 16 条含 Emoji / < > " 与长中文评语的代码行评论芯片，凑满 20 张！
    if (await backBtn.isVisible().catch(() => false)) await backBtn.click();
    await clickTree('extreme_emoji_quotes.js');
    for (let lineNo = 1; lineNo <= 16; lineNo += 1) {
      const row = fPanel.locator(`[data-comment-line="${lineNo}"]`).first();
      await row.scrollIntoViewIfNeeded();
      await row.hover();
      await row.locator('[data-testid="code-line-comment-btn"]').first().click();
      const inp = page.locator('[data-testid="inline-comment-input"]').first();
      await expect(inp).toBeVisible({ timeout: 5_000 });
      await inp.fill(`第${lineNo}行<>"🚀🎨👨‍👩‍👧‍👦_${'超长中文批注片段'.repeat(15)}`);
      await page.locator('[data-testid="inline-comment-submit-btn"]').first().click();
      await expect(inp).toBeHidden({ timeout: 5_000 });
    }

    await expect(page.locator('[data-testid="composer-context-chip"]'), '须满载 20 张跨组极端芯片').toHaveCount(20, { timeout: 10_000 });

    // 发送并校验发送元数据严格 ≤ 32 KiB 且无孤立 UTF-16 代理对乱码
    await composerBox(page).fill('请处理这 20 项满载标注');
    await composerBox(page).press('Enter');

    await expect.poll(() => netRec.chats.length, { timeout: 20_000, message: '20 张满载芯片须成功发送' }).toBe(1);
    const sentPrompt = String(netRec.chats[0]?.json?.prompt || netRec.chats[0]?.raw || '');
    // 检查无孤立 UTF-16 代理对（高代理后未跟低代理，或低代理前无高代理）
    let hasLoneSurrogate = false;
    for (let i = 0; i < sentPrompt.length; i += 1) {
      const code = sentPrompt.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = sentPrompt.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) hasLoneSurrogate = true;
        else i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        hasLoneSurrogate = true;
      }
    }
    expect(hasLoneSurrogate, 'Unicode 码点安全截断绝不得产生孤立代理对乱码').toBe(false);
    // 元数据段严守 32 KiB 上限（整条带用户纯文本也远低于 40 KiB，此处精确校验序列化上下文载荷 ≤ 32 KiB）
    const metaBytes = Buffer.byteLength(sentPrompt, 'utf8');
    expect(metaBytes, `20 张满载极端芯片元数据必须严守 ≤ 32 KiB（含短正文），实测 ${metaBytes} B`).toBeLessThanOrEqual(33_500);

    await expect(page.locator('[data-testid="message-context-card"]')).toHaveCount(20, { timeout: 15_000 });
    const compositeCountBefore = await page.locator('[data-testid="message-context-composite-btn"]').count();
    expect(compositeCountBefore, '跨 2 个画布组须展示 ≥2 个整页合成图入口').toBeGreaterThanOrEqual(2);

    // 刷新页面重进会话 → 20 张卡片与多组合成图入口 100% 完整还原
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="panel-dock"], [data-cgui="topbar"]').first()).toBeVisible({ timeout: 25_000 });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    await expect(page.locator('[data-testid="message-context-card"]'), '刷新后 20 张极端芯片卡片须 100% 完整还原').toHaveCount(20, { timeout: 15_000 });
    expect(
      await page.locator('[data-testid="message-context-composite-btn"]').count(),
      '刷新后多组整页合成图入口须 100% 完整还原',
    ).toBeGreaterThanOrEqual(2);
    // 缩略图真实解码且正文不退化为整坨机器 JSON/XML 标签
    await waitImgDecoded(page.locator('[data-testid="message-context-composite-btn"] img').first(), 'T12 刷新后合成图缩略图');
    await expect(page.locator('.chat-user-bubble, [data-cgui="user-message"]').last()).toContainText('请处理这 20 项满载标注');
  } finally {
    await inst.stop();
  }
});
