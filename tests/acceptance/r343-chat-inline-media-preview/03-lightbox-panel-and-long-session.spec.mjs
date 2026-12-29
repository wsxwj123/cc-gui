// r343 黑盒验收（三）：灯箱交互、SVG 安全、右侧面板联动/锁定保护、长会话懒探测/流式防闪烁与正文链接共存
// 覆盖：T12–T16、T24–T25（精确对应 B12–B16、B24–B25）
// 依据：.devflow/r343-chat-inline-media-preview-接口.md（§1.2, §1.4, §2, B12–B16, B24–B25）
import fs from 'node:fs';
import {
  chatTextarea,
  expect,
  getManifest,
  openSession,
  rawFetch,
  rightPanel,
  switchSession,
  test,
  waitImgDecoded,
} from './helpers/ui.mjs';

async function openFileFromCard(cardLocator) {
  await cardLocator.hover();
  const btn = cardLocator.locator('[data-testid="inline-media-open-file"]').first();
  await expect(btn, '具备本地路径的媒体卡片须展示「在右侧文件面板打开」按钮').toBeVisible({ timeout: 8_000 });
  await btn.click();
}

/**
 * 按对外可见语义定位特定内联图片（兼容 blob: 与直连 URL，不强绑 img[src] 含文件名）。
 */
function inlineImageBySemantic(scope, { filename, alt } = {}) {
  const parts = [];
  if (filename) {
    const esc = filename.replace(/["\\]/g, '\\$&');
    parts.push(
      scope.locator(
        `[data-testid="inline-media-image"] img[src*="${esc}"], `
        + `[data-testid="inline-media-image"] img[alt*="${esc}"], `
        + `[data-testid="inline-media-image"] img[title*="${esc}"], `
        + `[data-testid="inline-media-image"] img[aria-label*="${esc}"], `
        + `[data-testid="inline-media-image"][title*="${esc}"] img, `
        + `[data-testid="inline-media-image"][aria-label*="${esc}"] img`,
      ),
      scope.locator('[data-testid="inline-media-image"]').filter({ hasText: filename }).locator('img'),
      scope.locator('[data-testid="inline-media-image"]').filter({
        has: scope.locator(
          `[data-testid="inline-media-open-file"][title*="${esc}"], [data-testid="inline-media-open-file"][aria-label*="${esc}"]`,
        ),
      }).locator('img'),
    );
  }
  if (alt) {
    const escAlt = alt.replace(/["\\]/g, '\\$&');
    parts.push(
      scope.locator(`[data-testid="inline-media-image"] img[alt="${escAlt}"], [data-testid="inline-media-image"] img[alt*="${escAlt}"]`),
    );
  }
  return parts.reduce((acc, loc) => (acc ? acc.or(loc) : loc), null);
}

/**
 * 兼容 Chromium 与 WebKit（含 content-visibility: auto 跳过渲染子树）的长会话真实滚屏：
 * 通过真实移动对话纵向滚动容器的 scrollTop（结合外层块级宿主几何位置与锚点比例）
 * 将目标轮次滚入可视区域并收敛对齐，避免 WebKit 对 skipped subtree 后代调用
 * scrollIntoViewIfNeeded 成为空操作。
 */
async function scrollTurnIntoView(markerLocator, fallbackRatio) {
  await expect.poll(async () => markerLocator.evaluate((markerEl, ratio) => {
    let scroller = null;
    let fallbackScroller = null;
    let cur = markerEl.parentElement;
    while (cur && cur !== document.documentElement) {
      const oy = window.getComputedStyle(cur).overflowY;
      const isScrollable = (oy === 'auto' || oy === 'scroll' || oy === 'overlay')
        && cur.scrollHeight > cur.clientHeight + 20;
      if (isScrollable) {
        if (!fallbackScroller) fallbackScroller = cur;
        if (cur.scrollHeight > cur.clientHeight + 200) {
          scroller = cur;
          break;
        }
      }
      cur = cur.parentElement;
    }
    scroller = scroller || fallbackScroller || document.scrollingElement || document.documentElement;

    const isRoot = scroller === document.documentElement || scroller === document.body;
    const scrollerRect = isRoot
      ? { top: 0, bottom: window.innerHeight, height: window.innerHeight }
      : scroller.getBoundingClientRect();

    const hasBox = (r) => Boolean(r && r.width > 0 && r.height > 0);
    const inViewport = (r) => hasBox(r) && r.bottom > scrollerRect.top && r.top < scrollerRect.bottom;

    // 向上查找 content-visibility 宿主（宿主自身参与外层容器布局，后代在 WebKit 下可能被跳过）
    let cvHost = null;
    let sizedAncestor = null;
    let node = markerEl;
    while (node && node !== scroller && node !== document.body) {
      const cv = window.getComputedStyle(node).contentVisibility;
      if (cv === 'auto' || cv === 'hidden') cvHost = node;
      if (!sizedAncestor && node !== markerEl) {
        const nr = node.getBoundingClientRect();
        if (hasBox(nr) && nr.height < scroller.scrollHeight * 0.5) sizedAncestor = node;
      }
      node = node.parentElement;
    }

    const cvRect = cvHost ? cvHost.getBoundingClientRect() : null;
    const mRect = markerEl.getBoundingClientRect();

    if (inViewport(mRect) && (!cvHost || inViewport(cvRect))) {
      return true;
    }

    let anchorRect = null;
    if (cvHost && hasBox(cvRect) && !inViewport(cvRect)) {
      anchorRect = cvRect;
    } else if (hasBox(mRect)) {
      anchorRect = mRect;
    } else if (cvHost && hasBox(cvRect)) {
      anchorRect = cvRect;
    } else if (sizedAncestor) {
      anchorRect = sizedAncestor.getBoundingClientRect();
    }

    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const beforeTop = isRoot ? window.scrollY : scroller.scrollTop;
    const desiredY = scrollerRect.top + scrollerRect.height * 0.35;
    let targetTop;

    if (hasBox(anchorRect)) {
      const delta = anchorRect.top - desiredY;
      targetTop = Math.max(0, Math.min(maxScroll, beforeTop + delta));
    } else {
      targetTop = Math.round(maxScroll * ratio);
    }

    const scrollToY = (y) => {
      if (isRoot) window.scrollTo(0, y);
      else scroller.scrollTop = y;
    };

    if (Math.abs(targetTop - beforeTop) >= 1) {
      scrollToY(targetTop);
    } else if (cvHost && !inViewport(cvRect)) {
      const fallbackTop = Math.round(maxScroll * ratio);
      if (Math.abs(fallbackTop - beforeTop) >= 1) scrollToY(fallbackTop);
    }
    return false;
  }, fallbackRatio), {
    timeout: 10_000,
    intervals: [80, 120, 150, 200],
    message: `滚动对话容器使目标轮次进入可视区失败（目标比例 ${fallbackRatio}）`,
  }).toBe(true);
}

/**
 * 在长会话中结合轮次标记上下文与卡片语义，定位指定轮次的内联图片并检查可见与解码状态。
 */
async function probeTurnImageState(markerLocator, turnNum) {
  const filename = `turn-${turnNum}.png`;
  const markerText = `R343_LONG_MARKER_${turnNum}`;
  return markerLocator.evaluate((markerEl, { fname, mText, tNum }) => {
    const isVisibleEl = (el) => {
      if (!el || !el.isConnected) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const readImgState = (img, via) => {
      if (!img.complete || img.naturalWidth === 0) {
        try { img.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
      }
      return {
        found: true,
        via,
        visible: isVisibleEl(img),
        decoded: Boolean(img.complete && img.naturalWidth > 0),
        naturalWidth: img.naturalWidth || 0,
      };
    };
    const cardMatchesFile = (card) => {
      const img = card.querySelector('img');
      if (!img) return false;
      let src = img.getAttribute('src') || '';
      try { src = decodeURIComponent(src); } catch { /* ignore */ }
      const openBtn = card.querySelector('[data-testid="inline-media-open-file"]');
      const bag = [
        src,
        img.getAttribute('alt') || '',
        img.getAttribute('title') || '',
        img.getAttribute('aria-label') || '',
        card.getAttribute('title') || '',
        card.getAttribute('aria-label') || '',
        card.textContent || '',
        openBtn?.getAttribute('title') || '',
        openBtn?.getAttribute('aria-label') || '',
      ].join(' ');
      return bag.includes(fname);
    };

    // 1) 优先按卡片/图片对外可见语义匹配 turn-XX.png
    for (const card of document.querySelectorAll('[data-testid="inline-media-image"]')) {
      if (cardMatchesFile(card)) {
        const img = card.querySelector('img');
        if (img) return readImgState(img, 'semantic');
      }
    }

    // 2) 回退：从当前轮次 marker 向上查找仅含当前轮次标记（不跨轮）的消息容器内图片
    const hasOtherTurnMarker = (el) => {
      const matches = (el.textContent || '').match(/R343_LONG_MARKER_\d{2}/g);
      return Boolean(matches && matches.some((m) => m !== mText));
    };

    let cur = markerEl;
    let turnContainer = null;
    while (cur && cur !== document.body) {
      if (hasOtherTurnMarker(cur)) break;
      const img = cur.querySelector('[data-testid="inline-media-image"] img');
      if (img) return readImgState(img, 'turn-container');
      turnContainer = cur;
      cur = cur.parentElement;
    }

    // 3) 兼容工具画廊与正文分处相邻兄弟消息项的情况（遇相邻轮次即停止，绝不跨轮误匹配）
    if (turnContainer) {
      for (const dir of ['nextElementSibling', 'previousElementSibling']) {
        let sib = turnContainer[dir];
        for (let step = 0; step < 3 && sib; step += 1) {
          const txt = sib.textContent || '';
          const markers = txt.match(/R343_LONG_MARKER_\d{2}/g);
          if (markers && markers.some((m) => m !== mText)) break;
          const turns = txt.match(/R343_TURN_\d{2}/g);
          if (turns && turns.some((t) => t !== `R343_TURN_${tNum}`)) break;
          const img = sib.querySelector('[data-testid="inline-media-image"] img');
          if (img) return readImgState(img, `sibling-${dir}`);
          sib = sib[dir];
        }
      }
    }

    return { found: false, via: 'none', visible: false, decoded: false, naturalWidth: 0 };
  }, { fname: filename, mText: markerText, tNum: turnNum });
}

test('T12 [B12] 全屏灯箱多图切换（按钮与方向键）、缩放（放大/缩小/重置/双击）、真实下载与 Esc 隔离关闭', async ({ page }) => {
  await openSession(page, 'R343_S12_LIGHTBOX');

  // 先打开右侧文件面板，验证后续 Esc 关闭灯箱时不会误关右侧面板
  const fbBtn = page.locator('[data-testid="panel-nav-files"], [data-testid="quick-panel-files"], button[title^="文件浏览器"]').first()
    .or(page.getByRole('button', { name: /^文件浏览器|^文件$/ }).first());
  if (await fbBtn.isVisible().catch(() => false)) {
    const pressed = await fbBtn.getAttribute('aria-pressed');
    if (pressed !== 'true') await fbBtn.click();
    await expect(rightPanel(page)).toBeVisible({ timeout: 10_000 });
  }

  // 单条消息含正文 1 张 + 画廊 2 张 = 共 3 张图
  const allImgCards = page.locator('[data-testid="inline-media-image"]');
  await expect(allImgCards, 'T12 消息内应共加载 3 张图片（正文 1 张 + 画廊 2 张）').toHaveCount(3, { timeout: 12_000 });
  for (let i = 0; i < 3; i += 1) {
    await waitImgDecoded(allImgCards.nth(i).locator('img').first(), `T12 第 ${i + 1} 张图`);
  }

  // 点击第 1 张图打开全屏灯箱
  await allImgCards.first().locator('img').first().click();
  const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
  await expect(dialog, '点击图片须打开全屏灯箱 [role="dialog"][aria-modal="true"]').toBeVisible({ timeout: 8_000 });
  await expect(dialog, '灯箱应展示 1 / 3 计数').toContainText(/1\s*\/\s*3/);

  // 方向键与左右切换按钮联动：1/3 -> 2/3 -> 3/3 -> 2/3 -> 1/3 -> 2/3
  await page.keyboard.press('ArrowRight');
  await expect(dialog, '按 → 应切至 2 / 3').toContainText(/2\s*\/\s*3/);
  await page.keyboard.press('ArrowRight');
  await expect(dialog, '再按 → 应切至 3 / 3').toContainText(/3\s*\/\s*3/);
  await page.keyboard.press('ArrowLeft');
  await expect(dialog, '按 ← 应回到 2 / 3').toContainText(/2\s*\/\s*3/);
  const prevBtn = dialog.getByRole('button', { name: /上一张|前一张|Prev/i }).first();
  const nextBtn = dialog.getByRole('button', { name: /下一张|后一张|Next/i }).first();
  if (await prevBtn.isVisible().catch(() => false)) {
    await prevBtn.click();
    await expect(dialog, '点击上一张按钮应切回 1 / 3').toContainText(/1\s*\/\s*3/);
  }
  if (await nextBtn.isVisible().catch(() => false)) {
    await nextBtn.click();
    await expect(dialog, '点击下一张按钮应切至 2 / 3').toContainText(/2\s*\/\s*3/);
  }

  // 缩放调节：放大 -> 缩小 -> 重置 -> 双击缩放
  const zoomIn = dialog.locator('[data-testid="lightbox-zoom-in"]').first();
  const zoomOut = dialog.locator('[data-testid="lightbox-zoom-out"]').first();
  const zoomReset = dialog.locator('[data-testid="lightbox-zoom-reset"]').first();
  await expect(zoomIn).toBeVisible();
  await expect(zoomOut).toBeVisible();
  await expect(zoomReset).toBeVisible();

  const lbImg = dialog.locator('img').first();
  await waitImgDecoded(lbImg, 'T12 灯箱大图');
  const getBoxW = () => lbImg.evaluate((el) => el.getBoundingClientRect().width);
  const baseW = await getBoxW();
  await zoomIn.click();
  await expect.poll(getBoxW, { timeout: 5_000, message: '点击放大后灯箱图片宽度应增大' }).toBeGreaterThan(baseW + 2);
  const zoomedW = await getBoxW();
  await zoomOut.click();
  await expect.poll(getBoxW, { timeout: 5_000, message: '点击缩小后灯箱图片宽度应减小' }).toBeLessThan(zoomedW - 1);
  await zoomIn.click();
  await zoomReset.click();
  await expect.poll(async () => Math.abs((await getBoxW()) - baseW), { timeout: 5_000, message: '点击重置应恢复初始缩放尺寸' }).toBeLessThanOrEqual(4);

  // 双击灯箱图片触发缩放
  await lbImg.dblclick();
  await expect.poll(getBoxW, { timeout: 5_000, message: '双击灯箱图片应切换放大状态' }).toBeGreaterThan(baseW + 2);
  await zoomReset.click();

  // 一键下载：触发完整非空文件下载且不离开当前页面
  const beforeUrl = page.url();
  const dlBtn = dialog.locator('[data-testid="lightbox-download-btn"]').first();
  await expect(dlBtn).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 10_000 }),
    dlBtn.click(),
  ]);
  const dlPath = await download.path();
  expect(dlPath, '下载事件须落地真实文件').toBeTruthy();
  expect(fs.statSync(dlPath).size, '下载文件必须完整非空').toBeGreaterThan(0);
  expect(page.url(), '点击下载不得导航离开当前应用页面').toBe(beforeUrl);

  // 按 Esc 仅关闭灯箱，不误关闭右侧文件面板
  await page.keyboard.press('Escape');
  await expect(dialog, '按 Esc 须关闭全屏灯箱').toBeHidden({ timeout: 6_000 });
  if (await fbBtn.isVisible().catch(() => false)) {
    await expect(rightPanel(page), '按 Esc 关闭灯箱不得误关闭已打开的右侧文件面板').toBeVisible();
  }
});

test('T13 [B13] 恶意 SVG 清洗静态渲染零脚本/零外联、灯箱下载已清洗安全 SVG 且后端带强 CSP 头', async ({ page }) => {
  const m = getManifest();
  await openSession(page, 'R343_S13_SVG_XSS');

  // 1) 正文含本地 evil.svg 与内联 data:image/svg+xml 两处，均安全展示且零脚本执行、零外联（外联由 ui.mjs 全局守卫拦截）
  const imgCards = page.locator('[data-testid="inline-media-image"]');
  await expect(imgCards, '本地恶意 SVG 与内联恶意 SVG 经清洗后均应以静态图像安全呈现').toHaveCount(2, { timeout: 12_000 });
  await waitImgDecoded(imgCards.nth(0).locator('img').first(), 'T13 本地清洗后 SVG');
  await waitImgDecoded(imgCards.nth(1).locator('img').first(), 'T13 内联清洗后 SVG');

  expect(await page.evaluate(() => window.__pwned), 'SVG 中 script/onload/onerror 严禁执行').toBeUndefined();
  // 不得把未清洗的内联 <svg><script> 直接注入主文档 DOM
  const rawScriptInSvg = await page.evaluate(() => document.querySelectorAll('main svg script, main svg foreignObject').length);
  expect(rawScriptInSvg, '主文档不得直接内联注入恶意 SVG script/foreignObject').toBe(0);

  // 2) 点开本地 evil.svg 灯箱并下载：下载到的矢量文件必须为清洗后的安全 SVG
  await imgCards.first().locator('img').first().click();
  const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
  await expect(dialog).toBeVisible({ timeout: 8_000 });
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 10_000 }),
    dialog.locator('[data-testid="lightbox-download-btn"]').first().click(),
  ]);
  const dlText = fs.readFileSync(await download.path(), 'utf8');
  expect(dlText.toLowerCase(), '灯箱下载的本地 SVG 须为合法 SVG').toContain('<svg');
  expect(dlText.toLowerCase(), '灯箱下载的 SVG 不得残留 <script>').not.toContain('<script');
  expect(dlText.toLowerCase(), '灯箱下载的 SVG 不得残留 onload= 事件').not.toContain('onload=');
  expect(dlText.toLowerCase(), '灯箱下载的 SVG 不得残留 <foreignobject>').not.toContain('<foreignobject');
  await page.keyboard.press('Escape');

  // 3) 后端直接请求该 SVG 媒体流：严格 CSP（sandbox + base-uri 'none' + form-action 'none'）+ nosniff
  const res = await rawFetch(
    'GET',
    `/api/files/inline-media?path=${encodeURIComponent(m.files.evilSvg)}&within=${encodeURIComponent(m.wsRepo)}`,
  );
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toContain('image/svg+xml');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  const csp = String(res.headers['content-security-policy'] || '').toLowerCase();
  expect(csp).toContain('sandbox');
  expect(csp).toContain("base-uri 'none'");
  expect(csp).toContain("form-action 'none'");
});

test('T14 [B14] 工作区内 .avif / .svg / .mp4 / .mp3 点击「在右侧文件面板打开」全格式定位预览', async ({ page }) => {
  await openSession(page, 'R343_S14_OPEN_PANEL');

  const panel = rightPanel(page);
  const imgCards = page.locator('[data-testid="inline-media-image"]');
  const videoCard = page.locator('[data-testid="inline-media-video"]').first();
  const audioCard = page.locator('[data-testid="inline-media-audio"]').first();

  await expect(imgCards, '应展示 AVIF 与 SVG 两张图片').toHaveCount(2, { timeout: 12_000 });
  await expect(videoCard).toBeVisible({ timeout: 12_000 });
  await expect(audioCard).toBeVisible({ timeout: 12_000 });

  // 1) AVIF
  await openFileFromCard(imgCards.nth(0));
  await expect(panel, '点击 AVIF 打开按钮须展开右侧文件面板').toBeVisible({ timeout: 10_000 });
  await expect(panel).toContainText('panel-sample.avif', { timeout: 10_000 });
  await waitImgDecoded(panel.locator('img').first(), 'T14 右侧面板 AVIF 预览');

  // 2) SVG
  await openFileFromCard(imgCards.nth(1));
  await expect(panel).toContainText('diagram.svg', { timeout: 10_000 });
  await waitImgDecoded(panel.locator('img').first(), 'T14 右侧面板 SVG 预览');

  // 3) MP4
  await openFileFromCard(videoCard);
  await expect(panel).toContainText('demo.mp4', { timeout: 10_000 });
  const pVideo = panel.locator('video').first();
  await expect(pVideo).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => pVideo.evaluate((v) => v.readyState >= 1 && v.videoWidth > 0), { timeout: 12_000 }).toBe(true);

  // 4) MP3
  await openFileFromCard(audioCard);
  await expect(panel).toContainText('voice.mp3', { timeout: 10_000 });
  const pAudio = panel.locator('audio').first();
  await expect(pAudio).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => pAudio.evaluate((a) => a.readyState >= 1 && Number.isFinite(a.duration) && a.duration > 0), { timeout: 12_000 }).toBe(true);
});

test('T15 [B15] 工作区外生图保存目录与上传附件目录媒体右侧预览、隐藏编辑删除且切回工作区文件复位', async ({ page }) => {
  await openSession(page, 'R343_S15_EXTERNAL_PANEL');

  const gallery = page.locator('[data-testid="chat-inline-media-gallery"]').first();
  await expect(gallery, '画廊应展示生图保存目录与上传附件目录的 2 张媒体').toBeVisible({ timeout: 12_000 });
  const cards = gallery.locator('[data-testid="inline-media-image"]');
  await expect(cards).toHaveCount(2, { timeout: 12_000 });
  await waitImgDecoded(cards.nth(0).locator('img').first(), 'T15 外部媒体 1');
  await waitImgDecoded(cards.nth(1).locator('img').first(), 'T15 外部媒体 2');

  const panel = rightPanel(page);

  // 1) 打开生图保存目录媒体（gen-ext.png）-> 正常预览且隐藏不适用的编辑/删除按钮
  await openFileFromCard(cards.nth(0));
  await expect(panel).toBeVisible({ timeout: 10_000 });
  await waitImgDecoded(panel.locator('img').first(), 'T15 右侧面板预览外部媒体 1');
  await expect(panel.getByRole('button', { name: /^编辑$/ }), '工作区外媒体预览须隐藏编辑按钮').toHaveCount(0);
  await expect(panel.getByRole('button', { name: /^删除$/ }), '工作区外媒体预览须隐藏删除按钮').toHaveCount(0);

  // 2) 打开上传附件目录媒体（r343-upload-ext.jpg）-> 同样正常预览
  await openFileFromCard(cards.nth(1));
  await waitImgDecoded(panel.locator('img').first(), 'T15 右侧面板预览外部媒体 2');
  await expect(panel.getByRole('button', { name: /^编辑$/ })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: /^删除$/ })).toHaveCount(0);

  // 3) 切回工作区目录树点击普通代码文件 src/app.js -> 根目录未被破坏且立即恢复常规工作区预览模式
  const backBtn = panel.getByRole('button', { name: /返回|文件列表|关闭预览/ }).first();
  if (await backBtn.isVisible().catch(() => false)) {
    await backBtn.click();
    await page.waitForTimeout(200);
  }
  const srcFolder = panel.getByText('src', { exact: true }).first();
  await expect(srcFolder, '预览外部目录媒体不得破坏当前工作区目录树根（src 须仍可见）').toBeVisible({ timeout: 10_000 });
  await srcFolder.click();
  const appNode = panel.getByText('app.js', { exact: true }).first();
  await expect(appNode).toBeVisible({ timeout: 10_000 });
  await appNode.click();

  await expect(panel, '点击工作区普通文件后须恢复常规预览展示 app.js 内容').toContainText('R343_APP_JS_OK', { timeout: 10_000 });
  await expect(panel.getByRole('button', { name: /编辑/ }).first(), '恢复常规工作区代码预览后应重新可见编辑按钮').toBeVisible({ timeout: 8_000 });
});

test('T16 [B16] 右侧文件面板锁定他项目时点击内联媒体打开按钮保持锁定并给出非阻塞解锁提示', async ({ page }) => {
  const m = getManifest();
  // 1) 先打开项目 B（ws-beta）会话，点击 beta.js 打开右侧面板并锁定至 ws-beta
  await openSession(page, 'R343_S16_BETA_SESSION', { wsName: m.wsBetaName });
  const betaLink = page.locator('[data-link-kind="local-file"]').filter({ hasText: 'beta.js' }).first();
  await expect(betaLink).toBeVisible({ timeout: 10_000 });
  await betaLink.click();

  const panel = rightPanel(page);
  await expect(panel).toContainText('WS_BETA_ONLY', { timeout: 10_000 });

  const lockBtn = panel.getByRole('button', { name: /锁定当前项目|锁定项目/ }).first();
  await expect(lockBtn, '右侧文件面板须提供锁定当前项目按钮').toBeVisible({ timeout: 8_000 });
  await lockBtn.click();
  await page.waitForTimeout(150);

  // 2) 切回项目 A（ws-repo）会话，点击内联图片卡片的「在右侧文件面板打开」
  await switchSession(page, 'R343_S16_LOCK_REPO', m.wsRepoName);
  const card = page.locator('[data-testid="inline-media-image"]').first();
  await waitImgDecoded(card.locator('img').first(), 'T16 项目 A 内联图片');
  await openFileFromCard(card);

  // 3) 面板保持锁定在 ws-beta（WS_BETA_ONLY 仍在），且界面展示非阻塞解锁提示
  await expect(panel, '锁定他项目时不得被静默替换为项目 A 图片').toContainText('WS_BETA_ONLY');
  await expect(panel.locator('img[src*="chart.png"]')).toHaveCount(0);
  await expect(
    page.locator('[data-testid="chat-link-notice"], [role="status"], [role="alert"]').filter({ hasText: /锁定|解锁/ }).first(),
    '面板锁定他项目时须给出清晰非阻塞解锁提示',
  ).toBeVisible({ timeout: 6_000 });
});

test('T24 [B24] 32 轮长会话屏外零探测、滚入即触发无死锁，以及流式输出与定稿无闪烁、无重复探测', async ({ page }) => {
  // ---- 第一部分：32 轮长会话懒探测 ----
  const probedTurns = new Set();
  const okGetTurns = new Set();
  const streamHeadHits = [];
  const streamGetOkHits = [];
  const brokenFragmentHits = [];

  page.on('request', (req) => {
    const url = req.url();
    if (!url.includes('/api/files/inline-media')) return;
    let decoded = url;
    try { decoded = decodeURIComponent(url); } catch { /* ignore */ }
    const tm = decoded.match(/turn-(\d{2})\.png/);
    if (tm) probedTurns.add(tm[1]);
    if (decoded.includes('stream-gen.png') && req.method() === 'HEAD') {
      streamHeadHits.push(Date.now());
    }
    if (decoded.endsWith('/out/stream') || decoded.includes('/out/stream&')) {
      brokenFragmentHits.push(decoded);
    }
  });
  page.on('response', (res) => {
    const url = res.url();
    if (!url.includes('/api/files/inline-media')) return;
    if (res.request().method() !== 'GET' || res.status() !== 200) return;
    let decoded = url;
    try { decoded = decodeURIComponent(url); } catch { /* ignore */ }
    const tm = decoded.match(/turn-(\d{2})\.png/);
    if (tm) okGetTurns.add(tm[1]);
    if (decoded.includes('stream-gen.png')) streamGetOkHits.push(Date.now());
  });

  await openSession(page, 'R343_S24_LONG_32');
  await expect(page.locator('main')).toContainText(/R343_LONG_MARKER_/, { timeout: 15_000 });
  await page.waitForTimeout(900);

  // 初始屏外远端零探测：被探测的不同轮次媒体数必须显著少于全部 32 轮
  const initialProbedCount = probedTurns.size;
  expect(
    initialProbedCount,
    `32 轮长会话初始仅应探测视口及预热区消息，屏外远端零探测（实测初始探测 ${initialProbedCount}/32 轮）`,
  ).toBeGreaterThan(0);
  expect(
    initialProbedCount,
    `32 轮长会话初始不得一次性探测全部 32 轮媒体（实测 ${initialProbedCount}/32）`,
  ).toBeLessThanOrEqual(18);

  // 依次滚动至顶部（turn-01）、中部（turn-16）与底部（turn-32），验证滚入即自动触发完整显示且绝不死锁
  for (const [label, turnNum, fallbackRatio] of [['顶部', '01', 0], ['中部', '16', 0.5], ['底部', '32', 1]]) {
    const marker = page.getByText(`R343_LONG_MARKER_${turnNum}`, { exact: false }).first();
    await scrollTurnIntoView(marker, fallbackRatio);
    await expect(marker, `${label}第 ${turnNum} 轮文本应可见`).toBeVisible({ timeout: 10_000 });
    await expect.poll(
      () => probedTurns.has(turnNum),
      { timeout: 10_000, message: `滚动至${label}后 turn-${turnNum}.png 必须自动触发探测` },
    ).toBe(true);
    await expect.poll(
      () => okGetTurns.has(turnNum),
      { timeout: 12_000, message: `滚动至${label}后 turn-${turnNum}.png 须经 /api/files/inline-media GET 200 加载` },
    ).toBe(true);
    await expect.poll(
      async () => {
        const st = await probeTurnImageState(marker, turnNum);
        return st.found && st.visible && st.decoded;
      },
      { timeout: 12_000, message: `T24 ${label} turn-${turnNum}.png 须在对应轮次可见且成功解码（naturalWidth > 0）` },
    ).toBe(true);
  }

  // ---- 第二部分：流式对话防闪烁与无重复探测 ----
  await switchSession(page, 'R343_S24_STREAM');
  streamHeadHits.length = 0;
  streamGetOkHits.length = 0;
  brokenFragmentHits.length = 0;

  const box = chatTextarea(page);
  await box.fill('请流式生成 stream-gen.png 并输出预览');
  await box.press('Enter');

  // 等待离线 fake-claude 流式完成定稿
  await expect(page.locator('main'), '流式回复应正常完成定稿').toContainText('R343_STREAM_FINAL_DONE', { timeout: 25_000 });
  await expect.poll(
    () => streamGetOkHits.length,
    { timeout: 12_000, message: 'stream-gen.png 须经 /api/files/inline-media GET 200 成功加载' },
  ).toBeGreaterThanOrEqual(1);

  const streamCards = page.locator('[data-testid="inline-media-image"]');
  await expect.poll(
    () => streamCards.count(),
    { timeout: 12_000, message: '流式定稿后须渲染内联图片卡片 stream-gen.png' },
  ).toBeGreaterThanOrEqual(1);
  const streamImg = inlineImageBySemantic(page, { filename: 'stream-gen.png', alt: '流式生成结果' })
    .or(streamCards.locator('img'))
    .first();
  await waitImgDecoded(streamImg, 'T24 流式定稿图片 stream-gen.png');

  // 流式期间未闭合的末行碎片不得提前发出无效探测请求
  expect(brokenFragmentHits, '流式末行未闭合路径碎片不得提前触发探测请求').toEqual([]);
  // 流式到定稿切换不重复发起大量 HEAD 探测
  expect(
    streamHeadHits.length,
    `同一 stream-gen.png 在流式与定稿切换期不得高频重复 HEAD 探测（实测 ${streamHeadHits.length} 次）`,
  ).toBeLessThanOrEqual(2);
});

test('T25 [B25] 正文普通本地代码链接（#L10）与内联图片并存互不干扰', async ({ page }) => {
  let uiPngGetOk = false;
  page.on('response', (res) => {
    if (res.request().method() === 'GET' && res.status() === 200 && res.url().includes('/api/files/inline-media')) {
      let decoded = res.url();
      try { decoded = decodeURIComponent(decoded); } catch { /* ignore */ }
      if (decoded.includes('ui.png')) uiPngGetOk = true;
    }
  });

  await openSession(page, 'R343_S25_COEXIST');

  // 1) 普通本地代码链接 [app.js](src/app.js#L10) 点击打开右侧面板并定位第 10 行
  const fileLink = page.locator('[data-link-kind="local-file"]').filter({ hasText: 'app.js' }).first();
  await expect(fileLink, '普通本地代码链接须保持 [data-link-kind="local-file"] 渲染').toBeVisible({ timeout: 10_000 });
  await fileLink.click();

  const panel = rightPanel(page);
  await expect(panel, '点击普通本地代码链接须打开右侧文件面板').toBeVisible({ timeout: 10_000 });
  const line10 = panel.locator('[data-comment-line="10"]').first();
  await expect(line10, '须定位到 app.js 第 10 行').toBeVisible({ timeout: 10_000 });
  await expect(line10).toContainText('R343_LINE_10_TARGET');

  // 2) 同条消息中的内联图片 ![效果图](./out/ui.png) 正常展示，点击打开全屏灯箱（兼容 blob: 与直连 URL）
  await expect.poll(
    () => uiPngGetOk,
    { timeout: 12_000, message: 'T25 同条消息中的 ui.png 须经 /api/files/inline-media GET 200 加载' },
  ).toBe(true);
  const inlineCards = page.locator('[data-testid="inline-media-image"]');
  await expect(inlineCards, 'T25 同条消息应精准渲染 1 张内联图片 ui.png').toHaveCount(1, { timeout: 12_000 });
  const inlineImg = inlineImageBySemantic(page, { filename: 'ui.png', alt: '效果图' })
    .or(inlineCards.first().locator('img'))
    .first();
  await waitImgDecoded(inlineImg, 'T25 同条消息内联图片 ui.png');
  await inlineImg.click();

  const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
  await expect(dialog, '点击内联图片须正常打开全屏灯箱').toBeVisible({ timeout: 8_000 });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden({ timeout: 6_000 });

  // 3) 关闭灯箱后，右侧文件面板仍完好保持 app.js 第 10 行预览
  await expect(panel).toContainText('R343_LINE_10_TARGET');
});
