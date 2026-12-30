// r361b-inline-media-overhaul 黑盒 UI 验收（三）：自然比例动态贴宽、边界尺寸、音视频/SVG 安全与长会话稳定性
// 覆盖：T16–T19（精确对应 B15–B18）
// 依据：.devflow/r361b-inline-media-overhaul-接口.md（§1.4, B15–B18）
import fs from 'node:fs';
import path from 'node:path';
import {
  makeAudioOnlyWebm,
  makeEvilScriptSvg,
  makeMp3,
  makeMp4,
  makeSizedPng,
  startIsolatedServer,
  writeFileEnsure,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  expect,
  inspectCollapsedThumbStrip,
  inspectHoverPreview,
  openSessionByTitle,
  rightPanel,
  scrollTurnIntoView,
  stopAllActiveChats,
  test,
  urlMatchesPath,
  waitImgDecoded,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r361b-ui-sizing' });
  ws = srv.createWorkspace('r361b-ws-sizing', { exactName: true });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

/** 测量单个卡片内 img 及其图像区外框几何尺寸。 */
async function measureGalleryCards(galleryLocator) {
  return galleryLocator.locator('[data-testid="inline-media-image"]').evaluateAll((cards) => cards.map((card) => {
    const img = card.querySelector('img');
    const cRect = card.getBoundingClientRect();
    const iRect = img ? img.getBoundingClientRect() : { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 };
    // 图像区域容器通常为 img 的直接父元素（或最近尺寸 >= img 且不包含底栏按钮的祖先）
    let frame = img?.parentElement || card;
    while (frame && frame !== card && frame.getBoundingClientRect().width < iRect.width - 1) {
      frame = frame.parentElement;
    }
    const fRect = frame.getBoundingClientRect();
    const btns = [...card.querySelectorAll('button')].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    let btnOverlap = false;
    for (let i = 0; i < btns.length; i += 1) {
      const a = btns[i].getBoundingClientRect();
      for (let j = i + 1; j < btns.length; j += 1) {
        const b = btns[j].getBoundingClientRect();
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 1 && oy > 1) btnOverlap = true;
      }
    }
    const btnA11yOk = btns.every((b) => Boolean((b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent || '').trim()));
    return {
      text: (card.textContent || '').trim(),
      naturalWidth: img?.naturalWidth || 0,
      naturalHeight: img?.naturalHeight || 0,
      cardW: cRect.width,
      cardH: cRect.height,
      cardOverflowX: card.scrollWidth - card.clientWidth,
      frameW: fRect.width,
      frameH: fRect.height,
      imgW: iRect.width,
      imgH: iRect.height,
      btnOverlap,
      btnA11yOk,
    };
  }));
}

test('T16 [B15] 多图画廊自然比例动态贴宽：四张高清异形图等高 ~200px、比例误差 <=5% 且窄竖图零白边零挤压', async ({ page }) => {
  const specs = [
    { name: 'p-9x16.png', w: 450, h: 800, rgb: [0x25, 0x63, 0xeb] },
    { name: 'p-3x4.png', w: 600, h: 800, rgb: [0x10, 0xb9, 0x81] },
    { name: 'p-1x1.png', w: 600, h: 600, rgb: [0xf5, 0x9e, 0x0b] },
    { name: 'p-16x9.png', w: 960, h: 540, rgb: [0x93, 0x33, 0xea] },
  ];
  const files = specs.map((s) => writeFileEnsure(path.join(ws.cwd, 'b15', s.name), makeSizedPng(s.w, s.h, s.rgb)));

  const sess = srv.seedSession(ws, {
    title: 'T16多图自然比例贴宽验真会话',
    turns: [
      {
        q: '生成 9:16、3:4、1:1 与 16:9 四张大图',
        tools: files.map((f, i) => ({
          id: `toolu_t16_${i}`,
          name: 'Write',
          input: { file_path: f, content: '(png)' },
          result: `Wrote ${f}`,
        })),
        a: 'T16_SIZING_4_READY 四张异形高清大图已生成。',
      },
    ],
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T16_SIZING_4_READY' });

  const gallery = page.getByTestId('chat-inline-media-gallery').first();
  await expect(gallery).toBeVisible({ timeout: 12_000 });
  const imgLocs = gallery.locator('[data-testid="inline-media-image"] img');
  await expect(imgLocs).toHaveCount(4, { timeout: 12_000 });
  for (let i = 0; i < 4; i += 1) await waitImgDecoded(imgLocs.nth(i), `T16第${i + 1}张大图`);

  // 外层须为横向自动折行弹性布局（非等宽网格强制同列宽）
  const layoutStyle = await gallery.evaluate((el) => {
    const target = [el, ...el.querySelectorAll('div')].find((d) => d.querySelectorAll(':scope > [data-testid="inline-media-image"]').length >= 4) || el;
    const cs = window.getComputedStyle(target);
    return { display: cs.display, flexWrap: cs.flexWrap };
  });
  expect(layoutStyle.display, `多图画廊外层须为横向弹性布局，实测 ${JSON.stringify(layoutStyle)}`).toMatch(/flex/);
  expect(layoutStyle.flexWrap, `多图画廊须支持自动折行 wrap，实测 ${JSON.stringify(layoutStyle)}`).toBe('wrap');

  const cards = await measureGalleryCards(gallery);
  expect(cards).toHaveLength(4);

  const byDim = (w, h) => cards.find((c) => c.naturalWidth === w && c.naturalHeight === h);
  const c916 = byDim(450, 800);
  const c34 = byDim(600, 800);
  const c11 = byDim(600, 600);
  const c169 = byDim(960, 540);
  expect(Boolean(c916 && c34 && c11 && c169), `四张图自然分辨率均须准确命中，实测=${JSON.stringify(cards.map((c) => [c.naturalWidth, c.naturalHeight]))}`).toBe(true);

  // 四张图图像区高度齐平约 200px，且每张图像框宽高比与原图自然比例偏差 <= 5%
  const heights = [c916, c34, c11, c169].map((c) => c.frameH);
  for (const c of [c916, c34, c11, c169]) {
    expect(c.frameH, `${c.naturalWidth}x${c.naturalHeight} 图像区高度须约 200px（实测 ${c.frameH}px）`).toBeGreaterThanOrEqual(190);
    expect(c.frameH, `${c.naturalWidth}x${c.naturalHeight} 图像区高度须约 200px（实测 ${c.frameH}px）`).toBeLessThanOrEqual(210);
    const natRatio = c.naturalWidth / c.naturalHeight;
    const frameRatio = c.frameW / c.frameH;
    const relErr = Math.abs(frameRatio - natRatio) / natRatio;
    expect(relErr, `${c.naturalWidth}x${c.naturalHeight} 图像框比例(${frameRatio.toFixed(3)})与自然比例(${natRatio.toFixed(3)})偏差须 <= 5%`).toBeLessThanOrEqual(0.05);
    expect(Math.abs(c.frameW - c.imgW), `${c.naturalWidth}x${c.naturalHeight} 不得留左右大白边（frameW=${c.frameW}, imgW=${c.imgW}）`).toBeLessThanOrEqual(6);
    expect(c.cardOverflowX, `${c.naturalWidth}x${c.naturalHeight} 卡片底栏不得横向溢出`).toBeLessThanOrEqual(2);
    expect(c.btnOverlap, `${c.naturalWidth}x${c.naturalHeight} 底栏按钮不得挤压重叠`).toBe(false);
    expect(c.btnA11yOk, `${c.naturalWidth}x${c.naturalHeight} 底栏图标按钮须具完整无障碍名称或提示`).toBe(true);
  }
  expect(Math.max(...heights) - Math.min(...heights), `四张高清大图图像区高度须齐平（实测 ${JSON.stringify(heights)}）`).toBeLessThanOrEqual(6);

  // 9:16 竖图卡片宽度约 113px，明显窄于 16:9 横图卡片（约 356px）
  expect(c916.cardW, `9:16 竖图卡片宽须约 113px（实测 ${c916.cardW}px）`).toBeGreaterThanOrEqual(106);
  expect(c916.cardW, `9:16 竖图卡片宽须约 113px（实测 ${c916.cardW}px）`).toBeLessThanOrEqual(126);
  expect(c169.cardW, `16:9 横图卡片宽须约 356px（实测 ${c169.cardW}px）`).toBeGreaterThanOrEqual(336);
  expect(c169.cardW, `16:9 横图卡片宽须约 356px（实测 ${c169.cardW}px）`).toBeLessThanOrEqual(376);
});

test('T17 [B16] 单图 <=360px、全竖图 ~224px、中小/极小图 1x 不放大、细条收敛、双边极端图与 390px 窄屏防溢出', async ({ page }) => {
  const mk = (name, w, h, rgb) => writeFileEnsure(path.join(ws.cwd, 'b16', name), makeSizedPng(w, h, rgb));

  const singleVert = mk('single-vert.png', 450, 800, [0x25, 0x63, 0xeb]);
  const allVerts = [
    mk('v1.png', 450, 800, [0x0f, 0x76, 0x6e]),
    mk('v2.png', 600, 800, [0x10, 0xb9, 0x81]),
    mk('v3.png', 540, 720, [0x05, 0x96, 0x69]),
  ];
  const smalls = [
    mk('tiny-36x28.png', 36, 28, [0xef, 0x44, 0x44]),
    mk('med-180x180.png', 180, 180, [0xf5, 0x9e, 0x0b]),
    mk('med-350x195.png', 350, 195, [0x63, 0x66, 0xf1]),
    mk('thin-30x180.png', 30, 180, [0xec, 0x48, 0x99]),
  ];
  const stripsAndExtremes = [
    mk('strip-500x180.png', 500, 180, [0x02, 0x84, 0xc7]),
    mk('strip-500x40.png', 500, 40, [0x7c, 0x3a, 0xed]),
    mk('strip-1000x190.png', 1000, 190, [0xd9, 0x77, 0x06]),
    mk('tall-200x1200.png', 200, 1200, [0x16, 0xa3, 0x4a]),
    mk('wide-1600x200.png', 1600, 200, [0xdc, 0x26, 0x26]),
  ];

  const toolList = (prefix, list) => list.map((f, i) => ({
    id: `toolu_t17_${prefix}_${i}`,
    name: 'Write',
    input: { file_path: f, content: '(png)' },
    result: `Wrote ${f}`,
  }));

  const sess = srv.seedSession(ws, {
    title: 'T17全边界尺寸与窄屏布局会话',
    turns: [
      { q: '回合1单张竖图', tools: toolList('t1', [singleVert]), a: 'T17_M1_SINGLE_VERT' },
      { q: '回合2三张全竖图', tools: toolList('t2', allVerts), a: 'T17_M2_ALL_VERT' },
      { q: '回合3中小图与极小图不放大', tools: toolList('t3', smalls), a: 'T17_M3_SMALL_NO_UPSCALE' },
      { q: '回合4单边细条与双边极端图', tools: toolList('t4', stripsAndExtremes), a: 'T17_M4_STRIPS_EXTREME' },
    ],
  });

  await page.setViewportSize({ width: 1440, height: 920 });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T17_M4_STRIPS_EXTREME' });

  const galleries = page.getByTestId('chat-inline-media-gallery');
  await expect(galleries, '4 个回合应呈现 4 个画廊').toHaveCount(4, { timeout: 15_000 });

  // 等待全部图片解码完成
  const allImgs = page.locator('[data-testid="chat-inline-media-gallery"] [data-testid="inline-media-image"] img');
  await expect(allImgs).toHaveCount(1 + 3 + 4 + 5, { timeout: 15_000 });
  const totalCount = await allImgs.count();
  for (let i = 0; i < totalCount; i += 1) {
    await allImgs.nth(i).scrollIntoViewIfNeeded();
    await waitImgDecoded(allImgs.nth(i), `T17图片#${i + 1}`);
  }

  // ① 单张竖图：最大高度 <= 360px 且贴合原比例
  const g1 = await measureGalleryCards(galleries.nth(0));
  expect(g1).toHaveLength(1);
  expect(g1[0].imgH, `单张竖图高度须 <= 360px（实测 ${g1[0].imgH}px）`).toBeLessThanOrEqual(362);
  expect(Math.abs((g1[0].imgW / g1[0].imgH) - (450 / 800)) / (450 / 800), '单张竖图须维持 9:16 比例').toBeLessThanOrEqual(0.05);

  // ② 全竖图组合：图像区行高放宽至约 224px
  const g2 = await measureGalleryCards(galleries.nth(1));
  expect(g2).toHaveLength(3);
  for (const c of g2) {
    expect(c.frameH, `全竖图组合行高须放宽至约 224px（实测 ${c.frameH}px）`).toBeGreaterThanOrEqual(214);
    expect(c.frameH, `全竖图组合行高须放宽至约 224px（实测 ${c.frameH}px）`).toBeLessThanOrEqual(234);
  }

  // ③ 中小图与极小图严格按原图 1x 像素展示、绝不放大拉糊
  const g3 = await measureGalleryCards(galleries.nth(2));
  const find3 = (w, h) => g3.find((c) => c.naturalWidth === w && c.naturalHeight === h);
  const cTiny = find3(36, 28);
  const c180 = find3(180, 180);
  const c350 = find3(350, 195);
  const cThin = find3(30, 180);
  expect(Boolean(cTiny && c180 && c350 && cThin), '4 张中小/极小图须全部就绪').toBe(true);
  for (const c of [cTiny, c180, c350, cThin]) {
    expect(c.imgW, `${c.naturalWidth}x${c.naturalHeight} 绝不得放大宽度（实测 ${c.imgW}px）`).toBeLessThanOrEqual(c.naturalWidth + 1.5);
    expect(c.imgH, `${c.naturalWidth}x${c.naturalHeight} 绝不得放大高度（实测 ${c.imgH}px）`).toBeLessThanOrEqual(c.naturalHeight + 1.5);
    expect(c.cardW, `${c.naturalWidth}x${c.naturalHeight} 卡片外壳最小保持约 112px 宽（实测 ${c.cardW}px）`).toBeGreaterThanOrEqual(108);
    expect(c.frameH, `${c.naturalWidth}x${c.naturalHeight} 图像区最小保持约 96px 高（实测 ${c.frameH}px）`).toBeGreaterThanOrEqual(92);
  }
  expect(cTiny.imgW, `36x28 极小图须保持约 36px 原宽（实测 ${cTiny.imgW}px）`).toBeGreaterThanOrEqual(32);
  expect(c180.frameW, `180x180 中方图框宽须贴合约 180px（实测 ${c180.frameW}px）`).toBeLessThanOrEqual(190);
  expect(c350.frameW, `350x195 中横图框宽须贴合约 350px（实测 ${c350.frameW}px）`).toBeLessThanOrEqual(362);

  // ④ 单边超界细条图收敛 & 双边足量极端图钳制 + 灯箱看完整原比例
  const g4 = await measureGalleryCards(galleries.nth(3));
  const find4 = (w, h) => g4.find((c) => c.naturalWidth === w && c.naturalHeight === h);
  const c500x180 = find4(500, 180);
  const c500x40 = find4(500, 40);
  const c1000x190 = find4(1000, 190);
  const cTall = find4(200, 1200);
  const cWide = find4(1600, 200);
  expect(Boolean(c500x180 && c500x40 && c1000x190 && cTall && cWide), '5 张细条与极端高清图须全部就绪').toBe(true);

  // 500x180 -> 440x158 零上下大白边
  expect(c500x180.frameH, `500x180 图像区高度须收敛至约 158px（实测 ${c500x180.frameH}px）`).toBeGreaterThanOrEqual(148);
  expect(c500x180.frameH, `500x180 图像区高度须收敛至约 158px（实测 ${c500x180.frameH}px）`).toBeLessThanOrEqual(168);
  expect(Math.abs(c500x180.frameH - c500x180.imgH), '500x180 须零上下大白边').toBeLessThanOrEqual(8);

  // 500x40 与 1000x190 -> 等比缩宽至 440，短边绝不拉高，图像区高度收敛至约 96px
  expect(c500x40.imgH, `500x40 短边绝不得拉伸放大（实测 ${c500x40.imgH}px）`).toBeLessThanOrEqual(44);
  expect(c500x40.frameH, `500x40 图像区高须收敛至约 96px（实测 ${c500x40.frameH}px）`).toBeGreaterThanOrEqual(88);
  expect(c500x40.frameH, `500x40 图像区高须收敛至约 96px（实测 ${c500x40.frameH}px）`).toBeLessThanOrEqual(106);

  expect(c1000x190.imgH, `1000x190 短边绝不得拉伸放大（实测 ${c1000x190.imgH}px）`).toBeLessThanOrEqual(92);
  expect(c1000x190.frameH, `1000x190 图像区高须收敛至约 96px（实测 ${c1000x190.frameH}px）`).toBeGreaterThanOrEqual(88);
  expect(c1000x190.frameH, `1000x190 图像区高须收敛至约 96px（实测 ${c1000x190.frameH}px）`).toBeLessThanOrEqual(106);

  // 200x1200 与 1600x200 按 [0.56, 2.2] 与 [112, 440] 钳制
  expect(cTall.cardW, `200x1200 长竖图宽须钳制在约 112px（实测 ${cTall.cardW}px）`).toBeGreaterThanOrEqual(106);
  expect(cTall.cardW, `200x1200 长竖图宽须钳制在约 112px（实测 ${cTall.cardW}px）`).toBeLessThanOrEqual(126);
  expect(cWide.cardW, `1600x200 超宽图宽须钳制在约 440px（实测 ${cWide.cardW}px）`).toBeGreaterThanOrEqual(418);
  expect(cWide.cardW, `1600x200 超宽图宽须钳制在约 440px（实测 ${cWide.cardW}px）`).toBeLessThanOrEqual(454);

  // 点击 200x1200 打开灯箱 -> 灯箱按完整原图比例 200:1200 展示（不截断）
  const tallCard = galleries.nth(3).locator('[data-testid="inline-media-image"]').filter({ hasText: 'tall-200x1200.png' }).first();
  await tallCard.locator('img').first().click();
  const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
  await expect(dialog).toBeVisible({ timeout: 8_000 });
  const lbImg = dialog.locator('img').first();
  await waitImgDecoded(lbImg, 'T17灯箱长竖图');
  const lbRatio = await lbImg.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.width / Math.max(1, r.height);
  });
  expect(Math.abs(lbRatio - (200 / 1200)), `灯箱内 200x1200 须按完整原图比例展示（实测比 ${lbRatio.toFixed(3)}）`).toBeLessThanOrEqual(0.06);
  await page.keyboard.press('Escape');

  // ⑤ 390px 窄视口：全部画廊零横向溢出、宽卡片等比收缩、底栏零挤压
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  for (let idx = 0; idx < 4; idx += 1) {
    const g = galleries.nth(idx);
    await g.scrollIntoViewIfNeeded();
    const overflowX = await g.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflowX, `390px 窄屏下第 ${idx + 1} 个画廊严禁横向溢出（实测 ${overflowX}px）`).toBeLessThanOrEqual(2);
    const narrowCards = await measureGalleryCards(g);
    for (const c of narrowCards) {
      expect(c.cardW, `390px 窄屏下卡片宽不得超过视口（实测 ${c.cardW}px）`).toBeLessThanOrEqual(390);
      expect(c.cardOverflowX, `390px 窄屏下卡片底栏不得横向溢出`).toBeLessThanOrEqual(2);
    }
  }
});

test('T18 [B17] 音视频紧凑不自动播放、恶意 SVG 全通路静态隔离与灯箱/右侧面板核心交互', async ({ page }) => {
  const demoMp4 = writeFileEnsure(path.join(ws.cwd, 'b17', 'demo.mp4'), makeMp4());
  const audioWebm = writeFileEnsure(path.join(ws.cwd, 'b17', 'audio-only.webm'), makeAudioOnlyWebm());
  const voiceMp3 = writeFileEnsure(path.join(ws.cwd, 'b17', 'voice.mp3'), makeMp3());
  const samplePng = writeFileEnsure(path.join(ws.cwd, 'b17', 'sample-120x80.png'), makeSizedPng(120, 80, [0x25, 0x63, 0xeb]));
  const evilGalSvg = writeFileEnsure(path.join(ws.cwd, 'b17', 'evil-gallery.svg'), makeEvilScriptSvg());
  const evilThumbSvg = writeFileEnsure(path.join(ws.cwd, 'b17', 'evil-thumb.svg'), makeEvilScriptSvg());

  const sess = srv.seedSession(ws, {
    title: 'T18音视频紧凑与恶意SVG全通路隔离会话',
    ageMs: 20_000,
    turns: [
      {
        q: '同时展示视频、纯音频WebM、MP3、PNG 与恶意 SVG',
        tools: [
          { id: 'toolu_t18_r_svg', name: 'Read', input: { file_path: evilThumbSvg }, result: `Read ${evilThumbSvg}` },
          { id: 'toolu_t18_mp4', name: 'SendUserFile', input: { file_path: demoMp4 }, result: `Sent ${demoMp4}` },
          { id: 'toolu_t18_webm', name: 'SendUserFile', input: { file_path: audioWebm }, result: `Sent ${audioWebm}` },
          { id: 'toolu_t18_mp3', name: 'SendUserFile', input: { file_path: voiceMp3 }, result: `Sent ${voiceMp3}` },
          { id: 'toolu_t18_png', name: 'Write', input: { file_path: samplePng, content: '(png)' }, result: `Wrote ${samplePng}` },
          { id: 'toolu_t18_svg', name: 'Write', input: { file_path: evilGalSvg, content: '<svg/>' }, result: `Wrote ${evilGalSvg}` },
        ],
        a: 'T18_AV_SVG_READY 正文同时内联恶意矢量图：\n\n![正文恶意SVG](./b17/evil-gallery.svg)\n',
      },
    ],
  });

  let chatPosts = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && urlMatchesPath(req.url(), '/api/chat')) chatPosts += 1;
  });

  await page.setViewportSize({ width: 1380, height: 880 });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T18_AV_SVG_READY' });

  const gallery = page.getByTestId('chat-inline-media-gallery').first();
  await expect(gallery).toBeVisible({ timeout: 12_000 });

  // 1) 视频：不自动播放，高度不超过 min(360, 48% 视口高)
  const mp4El = gallery.locator('video[src*="demo.mp4"]').first();
  await expect(mp4El).toBeVisible({ timeout: 12_000 });
  await expect.poll(() => mp4El.evaluate((v) => v.readyState >= 1 && v.videoWidth > 0), { timeout: 12_000 }).toBe(true);
  const mp4Props = await mp4El.evaluate((v) => ({
    autoplay: v.autoplay,
    paused: v.paused,
    height: v.getBoundingClientRect().height,
  }));
  expect(mp4Props.autoplay, '视频严禁 autoplay').toBe(false);
  expect(mp4Props.paused, '视频挂载后必须处于暂停态').toBe(true);
  expect(mp4Props.height, `视频高度不得超过 360px（实测 ${mp4Props.height}px）`).toBeLessThanOrEqual(362);
  expect(mp4Props.height, `视频高度不得超过视口高度 48%（实测 ${mp4Props.height}px）`).toBeLessThanOrEqual(880 * 0.48 + 6);

  // 2) 纯音频 .webm 保持紧凑高度且不自动播放
  const webmEl = gallery.locator('video[src*="audio-only.webm"], audio[src*="audio-only.webm"]').first();
  await expect(webmEl).toBeVisible({ timeout: 12_000 });
  await expect.poll(() => webmEl.evaluate((el) => el.readyState >= 1), { timeout: 12_000 }).toBe(true);
  const webmBox = await webmEl.boundingBox();
  expect(webmBox.height, `纯音频 .webm 须紧凑收缩（实测 ${webmBox.height}px）`).toBeLessThanOrEqual(100);
  expect(await webmEl.evaluate((el) => el.autoplay || !el.paused)).toBe(false);

  // 3) .mp3 音频播放条不自动播放且宽度紧凑不撑爆超宽屏
  const mp3Card = gallery.getByTestId('inline-media-audio').first();
  await expect(mp3Card).toBeVisible({ timeout: 12_000 });
  const mp3El = mp3Card.locator('audio').first();
  await expect.poll(() => mp3El.evaluate((a) => a.readyState >= 1 && Number.isFinite(a.duration) && a.duration > 0), { timeout: 12_000 }).toBe(true);
  expect(await mp3El.evaluate((a) => a.autoplay || !a.paused)).toBe(false);
  const mp3Box = await mp3Card.boundingBox();
  expect(mp3Box.width, `纯音频播放条在 1380px 宽屏下须保持紧凑宽度（实测 ${mp3Box.width}px）`).toBeLessThanOrEqual(520);

  // 4) 恶意 SVG 在正文、折叠行末缩略图、悬停预览、灯箱全通路零脚本零外联（外联由 ui-helpers 全局守卫验真）
  await page.getByText('同时展示视频、纯音频WebM、MP3、PNG 与恶意 SVG').first().scrollIntoViewIfNeeded();
  await expect.poll(async () => (await inspectCollapsedThumbStrip(page)).thumbs.filter((t) => t.decoded).length, {
    timeout: 10_000,
    message: '过程自查 evil-thumb.svg 须经清洗在折叠行末缩略条安全展示',
  }).toBe(1);
  const preThumb = (await inspectCollapsedThumbStrip(page)).thumbs[0];
  if (preThumb?.src) {
    await page.locator(`main img[src=${JSON.stringify(preThumb.src)}]`).first().scrollIntoViewIfNeeded();
  }
  const svgThumb = (await inspectCollapsedThumbStrip(page)).thumbs[0];
  expect(svgThumb.cy, `折叠行末恶意 SVG 缩略图须位于可视视口内（实测 cy=${svgThumb.cy}）`).toBeGreaterThan(0);
  await page.mouse.move(svgThumb.cx, svgThumb.cy);
  await expect.poll(async () => {
    const previews = await inspectHoverPreview(page);
    return previews.filter((p) => p.decoded && p.inViewport).length;
  }, { timeout: 3_000, message: '悬停折叠行末恶意 SVG 缩略图后须在视口安全边界内弹出已解码预览浮层' }).toBeGreaterThanOrEqual(1);
  await page.mouse.click(svgThumb.cx, svgThumb.cy);
  const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
  await expect(dialog).toBeVisible({ timeout: 8_000 });
  await waitImgDecoded(dialog.locator('img').first(), 'T18灯箱恶意SVG');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden({ timeout: 6_000 });
  expect(await page.evaluate(() => window.__pwned), '恶意 SVG 全通路严禁执行任何脚本').toBeUndefined();
  expect(await page.evaluate(() => document.querySelectorAll('main svg script, main svg foreignObject').length)).toBe(0);

  // 5) sample-120x80.png 灯箱 1:1 / 分辨率 / 复制 / 引用到输入框（不自动发）/ 下载 + 右侧文件面板打开
  const pngCard = gallery.locator('[data-testid="inline-media-image"]').filter({ hasText: 'sample-120x80.png' }).first();
  await waitImgDecoded(pngCard.locator('img').first(), 'T18普通PNG');
  await pngCard.locator('img').first().click();
  await expect(dialog).toBeVisible({ timeout: 8_000 });
  await expect(dialog, '灯箱须展示图片自然分辨率 120 × 80').toContainText(/120\s*[×x]\s*80/);
  await dialog.getByRole('button', { name: /1:1|实际像素/ }).first().click();
  await dialog.getByRole('button', { name: /复制图片|复制/ }).first().click();
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 10_000 }),
    dialog.locator('[data-testid="lightbox-download-btn"]').first().click(),
  ]);
  expect(fs.statSync(await download.path()).size, '灯箱下载文件须非空').toBeGreaterThan(0);
  await dialog.getByRole('button', { name: /引用到输入框|引用/ }).first().click();
  await page.keyboard.press('Escape');
  expect(chatPosts, '点击引用到输入框绝不得自动发送消息').toBe(0);
  await expect(page.locator('[data-cgui="composer"]').first()).toContainText(/sample-120x80\.png/);

  await pngCard.hover();
  await pngCard.getByTestId('inline-media-open-file').first().click();
  await expect(rightPanel(page)).toContainText('sample-120x80.png', { timeout: 10_000 });
  await waitImgDecoded(rightPanel(page).locator('img').first(), 'T18右侧面板PNG预览');
});

test('T19 [B18] 32 轮含折叠工作行长会话屏外懒探测零提前请求，14 张图 6/12 折叠与遇 429 自动重试零丢图', async ({ page }) => {
  // 测试后半段主动注入 2 次 429 限流验证自动退避重试，放行预期 429 资源日志
  allowExpectedConsoleError(page, /429|Too Many Requests|MEDIA_READ_BUSY|inline-media/i);
  // 准备 32 轮长会话（每轮含 1 张交付图 + 1 张留于折叠工作行末缩略条的读文件图）
  const longTurns = [];
  for (let i = 1; i <= 32; i += 1) {
    const n = String(i).padStart(2, '0');
    const deliv = writeFileEnsure(path.join(ws.cwd, 'b18-long', `long-d-${n}.png`), makeSizedPng(64, 48, [(i * 7) & 0xff, 0x60, (240 - i * 5) & 0xff]));
    const readImg = writeFileEnsure(path.join(ws.cwd, 'b18-long', `long-r-${n}.png`), makeSizedPng(64, 48, [0x40, (i * 8) & 0xff, 0xb0]));
    longTurns.push({
      q: `第 ${n} 轮长会话问题`,
      tools: [
        { id: `toolu_b18_r_${n}`, name: 'Read', input: { file_path: readImg }, result: `Read ${readImg}` },
        { id: `toolu_b18_d_${n}`, name: 'SendUserFile', input: { file_path: deliv }, result: `Delivered ${deliv}` },
      ],
      a: `T19_LONG_TURN_${n}\n\n![第${n}轮图](./b18-long/long-d-${n}.png)\n`,
    });
  }
  const longSess = srv.seedSession(ws, { title: 'T19_32轮含折叠工作行长会话', ageMs: 30_000, turns: longTurns });

  // 准备单轮 14 张图会话
  const grid14 = Array.from({ length: 14 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return writeFileEnsure(path.join(ws.cwd, 'b18-grid14', `g14-${n}.png`), makeSizedPng(80, 60, [(i * 18) & 0xff, 0x77, (250 - i * 14) & 0xff]));
  });
  const gridSess = srv.seedSession(ws, {
    title: 'T19_14张图6与12折叠及429重试会话',
    turns: [
      {
        q: '批量输出 14 张图片',
        tools: grid14.map((f, i) => ({
          id: `toolu_b18_g_${i + 1}`,
          name: 'Write',
          input: { file_path: f, content: '(png)' },
          result: `Wrote ${f}`,
        })),
        a: 'T19_GRID14_READY 全部 14 张已生成。',
      },
    ],
  });

  // 追踪长会话交付图与折叠工作行读文件图的探测轮次
  const probedDeliverTurns = new Set();
  const probedThumbTurns = new Set();
  page.on('request', (req) => {
    if (!req.url().includes('/api/files/inline-media')) return;
    let dec = req.url();
    try { dec = decodeURIComponent(req.url()); } catch { /* ignore */ }
    const dm = dec.match(/long-d-(\d{2})\.png/);
    if (dm) probedDeliverTurns.add(dm[1]);
    const rm = dec.match(/long-r-(\d{2})\.png/);
    if (rm) probedThumbTurns.add(rm[1]);
  });

  await page.setViewportSize({ width: 1380, height: 880 });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, longSess.title, { workspaceName: ws.name, waitText: 'T19_LONG_TURN_' });
  await page.waitForTimeout(900);

  // 1) 初始仅探测视口及预热区，屏外远端正文/画廊与折叠行末缩略条均不得一次性全部提前探测
  expect(probedDeliverTurns.size, `初始应已探测近视口交付图（实测 ${probedDeliverTurns.size}/32）`).toBeGreaterThan(0);
  expect(probedDeliverTurns.size, `32 轮长会话初始不得一次性探测全部 32 轮交付图（实测 ${probedDeliverTurns.size}/32）`).toBeLessThanOrEqual(18);
  expect(probedThumbTurns.size, `32 轮长会话初始不得一次性提前探测全部 32 轮折叠行末缩略图（实测 ${probedThumbTurns.size}/32）`).toBeLessThanOrEqual(18);

  // 滚入顶部(01)、中部(16)、底部(32)，验证自动触发并解码无死锁
  for (const [label, num, ratio] of [['顶部', '01', 0], ['中部', '16', 0.5], ['底部', '32', 1]]) {
    const marker = page.getByText(`T19_LONG_TURN_${num}`, { exact: false }).first();
    await scrollTurnIntoView(marker, ratio);
    await expect(marker, `${label}第 ${num} 轮文本须可见`).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => probedDeliverTurns.has(num), { timeout: 10_000, message: `滚入${label}后 long-d-${num}.png 须触发探测` }).toBe(true);
    await expect.poll(() => probedThumbTurns.has(num), { timeout: 10_000, message: `滚入${label}后折叠行末 long-r-${num}.png 须触发懒探测` }).toBe(true);
  }

  // 2) 单轮 14 张图：对 g14-07.png 与 g14-11.png 首次 GET 注入 429 MEDIA_READ_BUSY + Retry-After: 1
  const injected = new Set();
  const retried = new Set();
  await page.route('**/api/files/inline-media*', async (route) => {
    const req = route.request();
    if (req.method() === 'GET') {
      const target = ['g14-07.png', 'g14-11.png'].find((k) => req.url().includes(k));
      if (target) {
        if (!injected.has(target)) {
          injected.add(target);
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
        retried.add(target);
      }
    }
    await route.continue();
  });

  await openSessionByTitle(page, gridSess.title, { workspaceName: ws.name, waitText: 'T19_GRID14_READY' });
  const g14 = page.getByTestId('chat-inline-media-gallery').first();
  await expect(g14).toBeVisible({ timeout: 12_000 });
  const cards = g14.getByTestId('inline-media-image');
  await expect(cards, '14 张图默认折叠态须精准展示前 6 张').toHaveCount(6, { timeout: 12_000 });

  const expandBtn = g14.getByTestId('chat-inline-media-expand').first();
  await expect(expandBtn).toBeVisible({ timeout: 8_000 });
  await expandBtn.click();
  await expect(cards, '展开后单回合上限须精准为 12 张').toHaveCount(12, { timeout: 12_000 });

  for (let i = 0; i < 12; i += 1) {
    await waitImgDecoded(cards.nth(i).locator('img').first(), `T19第${i + 1}张图`, 18_000);
  }
  expect(injected.size, '429 限流注入须命中目标 2 张图').toBe(2);
  expect(retried.size, '遇 429 的 2 张图须全部经自动退避重试恢复零丢图').toBe(2);
});
