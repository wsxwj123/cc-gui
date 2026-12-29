// r343 黑盒验收（二）：来源 2/3 折叠工具图像块、新生成本地媒体画廊、去重、6/12 折叠与纯音频 WebM（T06–T11 对应 B06–B11）
// 依据：.devflow/r343-chat-inline-media-preview-接口.md（§1.1, §1.2, B06–B11）
import {
  expect,
  openSession,
  rightPanel,
  switchSession,
  test,
  waitImgDecoded,
} from './helpers/ui.mjs';

test('T06 [B06] 折叠工具直接返回图像内容块自动呈现于画廊，只读工具老图不混入，无落盘路径不显示打开按钮', async ({ page }) => {
  await openSession(page, 'R343_S06_TOOL_MEM_IMAGE');

  const gallery = page.locator('[data-testid="chat-inline-media-gallery"]').first();
  await expect(gallery, '无需展开工具调用卡片，助手消息下方须直接展示内联媒体画廊').toBeVisible({ timeout: 12_000 });

  // 仅包含 MCP 生图工具返回的 1 张内存图，纯只读 Read 工具读取的老图绝不混入
  const cards = gallery.locator('[data-testid="inline-media-image"]');
  await expect(cards, '画廊应仅展示生图工具返回的 1 张图像，排除纯只读 Read 工具的老图片').toHaveCount(1, { timeout: 10_000 });
  await waitImgDecoded(cards.first().locator('img').first(), 'T06 折叠工具内存图像块');

  // 纯内存无落盘路径不显示「在右侧文件面板打开」按钮
  await expect(
    cards.first().locator('[data-testid="inline-media-open-file"]'),
    '纯内存无落盘路径图像块不得显示「在右侧文件面板打开」按钮',
  ).toHaveCount(0);
});

test('T07 [B07] 折叠工具执行新生成或修改的本地图片/SVG/视频/音频自动汇总展示于画廊', async ({ page }) => {
  await openSession(page, 'R343_S07_TOOL_LOCAL_GEN');

  const gallery = page.locator('[data-testid="chat-inline-media-gallery"]').first();
  await expect(gallery, '正文未写 ![]() 时，画廊须自动汇总展示工具生成的全部 4 类媒体').toBeVisible({ timeout: 12_000 });

  // 2 张图：chart.png + diagram.svg
  const imgCards = gallery.locator('[data-testid="inline-media-image"]');
  await expect(imgCards, '画廊应包含 chart.png 与 diagram.svg 共 2 张图').toHaveCount(2, { timeout: 12_000 });
  await waitImgDecoded(imgCards.nth(0).locator('img').first(), 'T07 画廊第 1 张图');
  await waitImgDecoded(imgCards.nth(1).locator('img').first(), 'T07 画廊第 2 张图');

  // 1 个视频：render.mp4（绝不自动播放）
  const videoCard = gallery.locator('[data-testid="inline-media-video"]');
  await expect(videoCard, '画廊应包含 render.mp4 视频播放器').toHaveCount(1, { timeout: 12_000 });
  const video = videoCard.locator('video').first();
  await expect(video).toHaveAttribute('preload', 'metadata');
  expect(await video.evaluate((v) => v.controls), '画廊视频须启用 controls').toBe(true);
  expect(await video.evaluate((v) => v.autoplay || !v.paused), '画廊视频严禁自动播放').toBe(false);
  await expect.poll(() => video.evaluate((v) => v.readyState >= 1 && v.videoWidth > 0), { timeout: 12_000 }).toBe(true);

  // 1 个音频：tts.mp3（绝不自动播放）
  const audioCard = gallery.locator('[data-testid="inline-media-audio"]');
  await expect(audioCard, '画廊应包含 tts.mp3 音频播放条').toHaveCount(1, { timeout: 12_000 });
  const audio = audioCard.locator('audio').first();
  await expect(audio).toHaveAttribute('preload', 'metadata');
  expect(await audio.evaluate((a) => a.controls), '画廊音频须启用 controls').toBe(true);
  expect(await audio.evaluate((a) => a.autoplay || !a.paused), '画廊音频严禁自动播放').toBe(false);
  await expect.poll(() => audio.evaluate((a) => a.readyState >= 1 && Number.isFinite(a.duration) && a.duration > 0), { timeout: 12_000 }).toBe(true);
});

test('T08 [B08] 只读检查/删除复合命令、失败/中断工具与输入老文件零误报，仅精准展示新生成输出文件', async ({ page }) => {
  await openSession(page, 'R343_S08_TOOL_FILTER');

  const gallery = page.locator('[data-testid="chat-inline-media-gallery"]').first();
  await expect(gallery, '应存在内联媒体画廊展示成功转码产物 out new.mp4').toBeVisible({ timeout: 12_000 });

  // 仅展示 1 个视频产物（out new.mp4），严禁出现任何只读/删除/失败/中断图片或输入老视频
  await expect(gallery.locator('[data-testid="inline-media-image"]'), '只读/删除/失败/中断路径均不得混入画廊').toHaveCount(0);
  await expect(gallery.locator('[data-testid="inline-media-audio"]')).toHaveCount(0);

  const videos = gallery.locator('[data-testid="inline-media-video"]');
  await expect(videos, '仅允许展示新生成的 "out new.mp4"，排除输入老文件 "old input.mp4"').toHaveCount(1, { timeout: 10_000 });
  const src = await videos.first().locator('video').first().evaluate((v) => decodeURIComponent(v.currentSrc || v.getAttribute('src') || ''));
  expect(src, '唯一展示视频的源路径必须是 out new.mp4').toContain('out new.mp4');
  expect(src, '不得误报输入老文件 old input.mp4').not.toContain('old input.mp4');
});

test('T09 [B09] 跨来源精确去重（正文与工具同路径只显 1 次）与同工具内存/落盘合并去重', async ({ page }) => {
  const okGetUrls = [];
  page.on('response', (res) => {
    if (res.request().method() === 'GET' && res.status() === 200 && res.url().includes('/api/files/inline-media')) {
      try {
        okGetUrls.push(decodeURIComponent(res.url()));
      } catch {
        okGetUrls.push(res.url());
      }
    }
  });

  await openSession(page, 'R343_S09_DEDUP');

  // 1) 正文 1 张（plot.png）+ 画廊 2 张（gen.png 合并保留落盘版 + gen-missing.png 保留内存回退版）= 整条消息精准共 3 张图
  const allImgs = page.locator('[data-testid="inline-media-image"]');
  await expect(allImgs, '正文 plot.png 1 张 + 画廊 gen.png 1 张 + gen-missing 回退内存块 1 张 = 精准 3 张').toHaveCount(3, { timeout: 12_000 });
  for (let i = 0; i < 3; i += 1) {
    await waitImgDecoded(allImgs.nth(i).locator('img').first(), `T09 第 ${i + 1} 张去重后图片`);
  }

  // 2) 画廊内部精准 2 张，不含 plot.png
  const gallery = page.locator('[data-testid="chat-inline-media-gallery"]').first();
  await expect(gallery).toBeVisible();
  const galleryCards = gallery.locator('[data-testid="inline-media-image"]');
  await expect(galleryCards, '画廊不得重复展示正文已内联的 plot.png，且 gen.png 合并后画廊应恰好 2 张').toHaveCount(2);

  // 网络层核实：落盘存在的 plot.png 与 gen.png 均经 /api/files/inline-media 成功加载
  expect(okGetUrls.some((u) => u.includes('plot.png')), '正文内联的 plot.png 须经 /api/files/inline-media 成功加载').toBe(true);
  expect(okGetUrls.some((u) => u.includes('gen.png')), '落盘存在的 gen.png 须优先以落盘文件经 /api/files/inline-media 加载').toBe(true);

  // 提取画廊 2 张卡片的对外可见语义（兼容 blob: 与直连 /api/files/inline-media，不强绑 img.src 含文件名）
  const cardInfos = await galleryCards.evaluateAll((cards) => cards.map((card, index) => {
    const img = card.querySelector('img');
    const rawSrc = img?.getAttribute('src') || '';
    let decodedSrc = rawSrc;
    try { decodedSrc = decodeURIComponent(rawSrc); } catch { /* ignore */ }
    const openBtn = card.querySelector('[data-testid="inline-media-open-file"]');
    const semantic = [
      decodedSrc,
      img?.getAttribute('alt') || '',
      img?.getAttribute('title') || '',
      img?.getAttribute('aria-label') || '',
      card.getAttribute('title') || '',
      card.getAttribute('aria-label') || '',
      card.textContent || '',
      openBtn?.getAttribute('title') || '',
      openBtn?.getAttribute('aria-label') || '',
    ].join(' ');
    return {
      index,
      src: decodedSrc,
      semantic,
      hasOpenFileBtn: Boolean(openBtn),
    };
  }));

  expect(cardInfos.some((c) => c.semantic.includes('plot.png')), '画廊严禁重复出现 plot.png').toBe(false);

  // 3) 画廊中仅落盘存在的 gen.png 提供「在右侧文件面板打开」按钮，纯内存回退条目不显示该按钮
  await expect(
    gallery.locator('[data-testid="inline-media-open-file"]'),
    '画廊仅可定位落盘的 gen.png 显示打开文件按钮（精准 1 个）',
  ).toHaveCount(1);

  const diskCards = cardInfos.filter((c) => c.hasOpenFileBtn);
  const memCards = cardInfos.filter((c) => !c.hasOpenFileBtn);
  expect(diskCards, '画廊应恰好有 1 张带打开文件按钮的落盘图片卡片（gen.png）').toHaveLength(1);
  expect(memCards, '画廊应恰好有 1 张无打开文件按钮的内存回退图片卡片（gen-missing）').toHaveLength(1);

  const [diskCard] = diskCards;
  const [memCard] = memCards;
  expect(diskCard.src.startsWith('data:image/'), '落盘存在的 gen.png 卡片不得退回 data:image/ 内存块').toBe(false);
  expect(
    diskCard.src.startsWith('blob:') || diskCard.src.includes('/api/files/inline-media'),
    `落盘存在的 gen.png 卡片 src 应为 blob: 或 /api/files/inline-media（实测 ${diskCard.src.slice(0, 64)}）`,
  ).toBe(true);
  expect(memCard.src.startsWith('data:image/'), '落盘缺失的 gen-missing.png 须自动保留 data:image/ 内存图像块展示').toBe(true);

  // 进一步识别落盘卡片确为 gen.png：若卡片可见文本/属性未直接写出文件名，则经公开「打开文件」按钮核验右侧面板定位结果
  if (!diskCard.semantic.includes('gen.png')) {
    const targetCard = galleryCards.nth(diskCard.index);
    await targetCard.hover();
    const openBtn = targetCard.locator('[data-testid="inline-media-open-file"]').first();
    await expect(openBtn).toBeVisible({ timeout: 8_000 });
    await openBtn.click();
    const panel = rightPanel(page);
    await expect(panel, '点击画廊落盘卡片打开按钮须在右侧文件面板定位 gen.png').toBeVisible({ timeout: 10_000 });
    await expect(panel, '画廊落盘卡片对应的落盘文件必须为 gen.png 而非 plot.png').toContainText('gen.png', { timeout: 10_000 });
  }
});

test('T10 [B10] 14 张图自适应多图网格、6 项默认折叠 / 12 项上限与遇 429 自动退避重试零丢图', async ({ page }) => {
  // 对 grid-07.png 与 grid-11.png 的首次 GET 精确注入 1 次真实 429 MEDIA_READ_BUSY + Retry-After: 1
  const injectedOnce = new Set();
  const retriedUrls = [];
  await page.route('**/api/files/inline-media*', async (route) => {
    const req = route.request();
    const url = req.url();
    if (req.method() === 'GET') {
      const target = ['grid-07.png', 'grid-11.png'].find((k) => url.includes(k));
      if (target) {
        if (!injectedOnce.has(target)) {
          injectedOnce.add(target);
          await route.fulfill({
            status: 429,
            headers: {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              'retry-after': '1',
              'x-cgui-error-code': 'MEDIA_READ_BUSY',
            },
            body: JSON.stringify({ ok: false, code: 'MEDIA_READ_BUSY', error: 'busy' }),
          });
          return;
        }
        retriedUrls.push(target);
      }
    }
    await route.continue();
  });

  await openSession(page, 'R343_S10_GRID_14');

  const gallery = page.locator('[data-testid="chat-inline-media-gallery"]').first();
  await expect(gallery).toBeVisible({ timeout: 12_000 });

  // 1) 默认折叠态：展示前 6 张 + 显示展开按钮 [data-testid="chat-inline-media-expand"]（体现剩余 6 项，总上限 12）
  const imgCards = gallery.locator('[data-testid="inline-media-image"]');
  await expect(imgCards, '默认折叠态须展示前 6 张图').toHaveCount(6, { timeout: 12_000 });
  const expandBtn = gallery.locator('[data-testid="chat-inline-media-expand"]').first();
  await expect(expandBtn, '超出 6 项时须显示展开按钮').toBeVisible({ timeout: 8_000 });
  await expect(expandBtn).toContainText(/6/);

  // 2) 点击展开后精准展示 12 张（第 13–14 张受上限裁剪），且全部 12 张（含曾遇 429 的两张）均完整解码零丢图
  await expandBtn.click();
  await expect(imgCards, '展开后单条消息画廊上限须严格为 12 张').toHaveCount(12, { timeout: 12_000 });

  for (let i = 0; i < 12; i += 1) {
    await waitImgDecoded(imgCards.nth(i).locator('img').first(), `T10 展开后第 ${i + 1} 张图`, 18_000);
  }
  expect(injectedOnce.size, '确认 429 注入已生效于测试目标图片').toBe(2);
  expect(new Set(retriedUrls).size, '遭遇 429 限流的图片须经自动退避重试成功恢复').toBe(2);

  // 3) 自适应多图网格：窄视口（390px）自动降列且无横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const overflowPx = await gallery.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflowPx, '窄屏下多图网格须自动降列，不得产生横向溢出').toBeLessThanOrEqual(2);
});

test('T11 [B11] 纯音频 .webm 自动收缩紧凑高度不留黑框，快速切会话干净释放且零假报错', async ({ page }) => {
  await openSession(page, 'R343_S11_WEBM_SWITCH');

  const gallery = page.locator('[data-testid="chat-inline-media-gallery"]').first();
  await expect(gallery).toBeVisible({ timeout: 12_000 });

  // 等纯音频 .webm 与正常 .mp4 元数据均加载就绪
  const webmEl = gallery.locator('video[src*="audio-only.webm"], audio[src*="audio-only.webm"]').first();
  const mp4El = gallery.locator('video[src*="demo.mp4"]').first();
  await expect(webmEl, 'audio-only.webm 播放器须可见').toBeVisible({ timeout: 12_000 });
  await expect(mp4El, 'demo.mp4 播放器须可见').toBeVisible({ timeout: 12_000 });

  await expect.poll(
    () => webmEl.evaluate((el) => el.readyState >= 1),
    { timeout: 12_000, message: '纯音频 WebM 元数据须加载就绪' },
  ).toBe(true);
  await expect.poll(
    () => mp4El.evaluate((el) => el.readyState >= 1 && el.videoWidth > 0),
    { timeout: 12_000, message: '正常 MP4 元数据须加载就绪' },
  ).toBe(true);

  // 紧凑高度检查：纯音频 WebM 不留 16:9 黑色视频画布
  const webmBox = await webmEl.boundingBox();
  expect(webmBox, '纯音频 WebM 须具备有效渲染盒').toBeTruthy();
  expect(webmBox.height, `纯音频 WebM 须收缩为紧凑高度不留黑框（实测 ${webmBox.height}px）`).toBeLessThanOrEqual(100);

  // 触发静音播放后迅速切往另一会话
  await mp4El.evaluate((v) => { v.muted = true; v.play().catch(() => {}); });
  await switchSession(page, 'R343_S01_MD_LOCAL_IMG');
  await page.waitForTimeout(500);

  const stillPlaying = await page.evaluate(() => (
    Array.from(document.querySelectorAll('video, audio')).filter((m) => !m.paused).length
  ));
  expect(stillPlaying, '切走会话后原音视频播放器须干净停止释放').toBe(0);
  await expect(page.locator('main'), '切走会话不得弹出播放失败或解码失败假报错').not.toContainText(/无法播放|解码失败|播放失败/);
});
