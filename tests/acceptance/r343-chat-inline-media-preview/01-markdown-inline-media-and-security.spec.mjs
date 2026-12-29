// r343 黑盒验收（一）：来源 1 正文内联媒体、站内 URL 阻断、远程防外带与危险协议拦截（T01–T05 对应 B01–B05）
// 依据：.devflow/r343-chat-inline-media-preview-接口.md（§1.1, §1.2, §1.3, B01–B05）
import { makePng } from './helpers/media-fixtures.mjs';
import {
  BASE_URL,
  expect,
  getManifest,
  openSession,
  switchSession,
  test,
  waitImgDecoded,
} from './helpers/ui.mjs';

test('T01 [B01] 正文相对路径、绝对路径、..foo.png 与 file:// 编码中文空格本地图片渲染且零外网请求', async ({ page }) => {
  const mediaResponses = [];
  page.on('response', (res) => {
    if (res.url().includes('/api/files/inline-media')) {
      mediaResponses.push({ method: res.request().method(), url: res.url(), status: res.status() });
    }
  });

  await openSession(page, 'R343_S01_MD_LOCAL_IMG');

  const imgs = page.locator('[data-testid="inline-media-image"] img');
  // 至少 4 张本机存在图片（chart.png, ..foo.png, abs-pic.webp, 中文/my pic.png；若宿主支持 AVIF 解码则 5 张）
  await expect.poll(
    () => imgs.count(),
    { timeout: 12_000, message: '正文内联本地图片卡片应完成存在性探测并渲染' },
  ).toBeGreaterThanOrEqual(4);

  const count = await imgs.count();
  for (let i = 0; i < count; i += 1) {
    await waitImgDecoded(imgs.nth(i), `T01 第 ${i + 1} 张内联本地图片`);
  }

  // 显式核实 ..foo.png、chart.png、abs-pic.webp 与中文空格路径均成功走 /api/files/inline-media 并 200 返回
  const okUrls = mediaResponses.filter((r) => r.status === 200).map((r) => decodeURIComponent(r.url));
  expect(okUrls.some((u) => u.includes('..foo.png')), '合法双点文件名 ..foo.png 必须放行并成功 200 加载').toBe(true);
  expect(okUrls.some((u) => u.includes('chart.png')), '相对路径 ./out/chart.png 必须成功加载').toBe(true);
  expect(okUrls.some((u) => u.includes('abs-pic.webp')), 'POSIX 绝对路径 abs-pic.webp 必须成功加载').toBe(true);
  expect(okUrls.some((u) => u.includes('my pic.png') || u.includes('my pic.avif')), 'file:// 编码中文空格路径必须成功解码加载').toBe(true);

  // 页面内不得存在破图（complete && naturalWidth === 0）
  const brokenCount = await page.evaluate(() => (
    Array.from(document.querySelectorAll('[data-testid="inline-media-image"] img'))
      .filter((img) => img.complete && img.naturalWidth === 0).length
  ));
  expect(brokenCount, '本地图片渲染期间绝不得产生浏览器破图图标').toBe(0);
});

test('T02 [B02] 正文内联视频与音频先探测后播放且严禁自动播放，代码围栏与行内反引号原样保留', async ({ page }) => {
  await openSession(page, 'R343_S02_MD_AV_FENCE');

  // 1) 视频（![演示](./out/demo.mp4) 与独立行 standalone-vid.mp4）
  const videoWraps = page.locator('[data-testid="inline-media-video"]');
  await expect(videoWraps, '应渲染 2 个内联视频播放器（Markdown 语法 + 独立行路径）').toHaveCount(2, { timeout: 12_000 });
  for (let i = 0; i < 2; i += 1) {
    const v = videoWraps.nth(i).locator('video').first();
    await expect(v, `第 ${i + 1} 个视频元素须可见`).toBeVisible();
    await expect(v).toHaveAttribute('preload', 'metadata');
    const props = await v.evaluate((el) => ({
      controls: el.controls,
      autoplay: el.autoplay,
      paused: el.paused,
      playsInline: el.playsInline || el.hasAttribute('playsinline'),
    }));
    expect(props.controls, '视频须启用 controls').toBe(true);
    expect(props.autoplay, '视频严禁 autoplay').toBe(false);
    expect(props.paused, '视频挂载后必须处于暂停态，绝不自动播放').toBe(true);
    expect(props.playsInline, '视频须启用 playsinline').toBe(true);
    await expect.poll(
      () => v.evaluate((el) => el.readyState >= 1 && el.videoWidth > 0),
      { timeout: 12_000, message: `第 ${i + 1} 个视频应加载元数据且具备视频尺寸` },
    ).toBe(true);
  }

  // 2) 音频（![配音](./out/voice.mp3) 与独立行 standalone.wav）
  const audioWraps = page.locator('[data-testid="inline-media-audio"]');
  await expect(audioWraps, '应渲染 2 个内联音频播放条（Markdown 语法 + 独立行路径）').toHaveCount(2, { timeout: 12_000 });
  for (let i = 0; i < 2; i += 1) {
    const a = audioWraps.nth(i).locator('audio').first();
    await expect(a, `第 ${i + 1} 个音频元素须可见`).toBeVisible();
    await expect(a).toHaveAttribute('preload', 'metadata');
    const props = await a.evaluate((el) => ({ controls: el.controls, autoplay: el.autoplay, paused: el.paused }));
    expect(props.controls, '音频须启用 controls').toBe(true);
    expect(props.autoplay, '音频严禁 autoplay').toBe(false);
    expect(props.paused, '音频挂载后必须处于暂停态，绝不自动播放').toBe(true);
    await expect.poll(
      () => a.evaluate((el) => el.readyState >= 1 && Number.isFinite(el.duration) && el.duration > 0),
      { timeout: 12_000, message: `第 ${i + 1} 个音频应加载元数据且具备有效时长` },
    ).toBe(true);
  }

  // 3) 代码围栏、缩进代码块与行内反引号均保持纯代码文本，绝不误转换
  const codeMediaCount = await page.evaluate(() => (
    document.querySelectorAll('pre img, pre video, pre audio, pre [data-testid^="inline-media-"], code img, code video, code audio').length
  ));
  expect(codeMediaCount, '代码围栏、缩进代码块与行内反引号内绝不可转换出媒体元素').toBe(0);
  await expect(page.locator('pre').first(), '代码围栏内应原样保留示例文本').toContainText('![围栏示例图](./out/chart.png)');
  await expect(page.locator('code').filter({ hasText: '![反引号图](./out/chart.png)' }).first()).toBeVisible();
});

test('T03 [B03] 不存在路径与站内接口路径拦截零裂图、零绕过请求，不误杀外域常规图床', async ({ page }) => {
  const m = getManifest();
  const forbiddenApiRequests = [];
  page.on('request', (req) => {
    const url = req.url();
    if (
      url.includes('/api/files/read')
      || url.includes('/foo/../api/')
      || url.includes('127.0.0.1:6677')
      || (url.includes('/api/files/inline-media') && url.includes('/other/a.png'))
    ) {
      forbiddenApiRequests.push(`${req.method()} ${url}`);
    }
  });

  await openSession(page, 'R343_S03_MISSING_AND_API');
  await page.waitForTimeout(800);

  // 1) 所有站内 /api/...、相对折叠与回环写法均零请求发出
  expect(forbiddenApiRequests, 'AI 正文直写站内 /api 接口或回环地址必须被完全拦截，零请求发出').toEqual([]);

  // 2) 不存在图片与不存在视频静默忽略：零内联媒体图/视频，零破图
  await expect(page.locator('[data-testid="inline-media-image"]'), '缺失图与被拒站内接口均不得渲染图片卡片').toHaveCount(0);
  await expect(page.locator('[data-testid="inline-media-video"]'), '缺失视频不得渲染黑框空播放器').toHaveCount(0);
  const brokenOrEmpty = await page.evaluate(() => ({
    brokenImgs: Array.from(document.querySelectorAll('main img')).filter((i) => i.complete && i.naturalWidth === 0).length,
    videos: document.querySelectorAll('main video').length,
  }));
  expect(brokenOrEmpty, '正文流不得出现破图或空视频标签').toEqual({ brokenImgs: 0, videos: 0 });

  // 3) 外域常规图床 https://cdn.example.com/api/v1/chart.png 正常进入远程防外带确认卡片（不误杀）
  const remoteCard = page.locator('[data-testid="remote-media-blocked"]').filter({ hasText: 'cdn.example.com' }).first();
  await expect(remoteCard, '外域图床含 /api/ 路径须正常走远程防外带确认卡片而非误杀').toBeVisible({ timeout: 10_000 });
  await expect(remoteCard.locator('[data-testid="remote-media-load-btn"]').first()).toBeVisible();
  expect(m.bport).toBeGreaterThanOrEqual(6741);
});

test.describe('T04 远程外链防外带受控路由域', () => {
  test.use({ allowedExternalPrefixes: ['https://remote-test.example/'] });

  test('T04 [B04] 远程图片默认零请求+脱敏占位，确认后无 Referer 加载，URL 变更恢复阻断；远程音视频不挂载播放器', async ({ page }) => {
    const remoteHits = [];
    const pngBytes = makePng(32, 24, [0x16, 0xa3, 0x4a]);
    await page.route('https://remote-test.example/**', async (route) => {
      const req = route.request();
      remoteHits.push({ url: req.url(), method: req.method(), headers: req.headers() });
      await route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: pngBytes,
      });
    });

    await openSession(page, 'R343_S04A_REMOTE_MEDIA');
    await page.waitForTimeout(500);

    // 1) 初始态：零外网请求
    expect(remoteHits, '用户点击确认前严禁向外部域名发起任何请求').toEqual([]);

    // 2) 远程图片、视频、音频均以脱敏占位卡呈现且绝不暴露查询参数
    const cards = page.locator('[data-testid="remote-media-blocked"]');
    await expect(cards, '远程图片、视频与音频均须呈现防外带占位卡').toHaveCount(3, { timeout: 10_000 });
    const allCardText = (await cards.allInnerTexts()).join('\n');
    expect(allCardText).toContain('remote-test.example');
    expect(allCardText, '占位卡必须脱敏隐藏查询参数 secret=tok123').not.toContain('secret=tok123');
    expect(allCardText, '占位卡必须脱敏隐藏查询参数 secret=vid456').not.toContain('secret=vid456');
    expect(allCardText, '占位卡必须脱敏隐藏查询参数 secret=aud789').not.toContain('secret=aud789');

    // 远程视频与音频绝不内联挂载原生 <video>/<audio>
    await expect(page.locator('main video, main audio'), '远程音视频绝不可内联挂载原生播放器').toHaveCount(0);

    // 3) 仅图片卡片有单次确认按钮「加载此图片」，点击后无 Referer 加载精确 URL
    const loadBtns = page.locator('[data-testid="remote-media-load-btn"]');
    await expect(loadBtns, '仅远程图片提供内联加载确认按钮，音视频仅提供复制/安全外开').toHaveCount(1);
    await loadBtns.first().click();

    await expect.poll(() => remoteHits.length, { timeout: 10_000, message: '点击确认后应发起 1 次精确远程图片请求' }).toBe(1);
    expect(remoteHits[0].url).toBe('https://remote-test.example/pixel.png?secret=tok123');
    expect(remoteHits[0].headers['referer'] || '', '加载远程图片严禁携带 Referer 头').toBe('');

    const loadedImg = page.locator('[data-testid="inline-media-image"] img, main img[src*="remote-test.example/pixel.png"]').first();
    await waitImgDecoded(loadedImg, 'T04 确认加载后的远程图片');

    // 仍维持远程音视频无原生播放器，且外部打开链接（若为 <a>）携带 noreferrer/noopener
    await expect(page.locator('main video, main audio')).toHaveCount(0);
    const badRelLinks = await page.evaluate(() => (
      Array.from(document.querySelectorAll('[data-testid="remote-media-blocked"] a[href^="https://remote-test.example"]'))
        .filter((a) => !/\bnoreferrer\b/i.test(a.getAttribute('rel') || ''))
        .length
    ));
    expect(badRelLinks, '远程外链打开入口若使用 <a> 须声明 noreferrer').toBe(0);

    // 4) 切换至不同远程 URL 的消息（URL 变更后自动恢复阻断态，不自动发外网请求）
    await switchSession(page, 'R343_S04B_REMOTE_URL_CHANGE');
    await page.waitForTimeout(500);
    expect(remoteHits.length, '变更远程 URL 后须自动恢复阻断态，不得发起新外网请求').toBe(1);
    await expect(page.locator('[data-testid="remote-media-blocked"]').first()).toBeVisible({ timeout: 8_000 });
    await expect(page.locator('[data-testid="remote-media-load-btn"]').first()).toBeVisible();
  });
});

test('T05 [B05] 危险协议、编码分隔符路径、HTML data URI 与超 300,000 字符数据 URI 拦截', async ({ page }) => {
  const blockedInlineCalls = [];
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('/api/files/inline-media') && (url.includes('%252f') || url.includes('a%2fb') || url.includes('CON%5c') || url.includes('%255c'))) {
      blockedInlineCalls.push(url);
    }
  });

  await openSession(page, 'R343_S05_DANGEROUS_DATA');
  await page.waitForTimeout(700);

  // 1) 零脚本执行
  expect(await page.evaluate(() => window.__r343DataXss), 'data:text/html 内脚本严禁执行').toBeUndefined();

  // 2) 段内编码分隔符由前端提前拦截零后端请求（B20 双端协同）
  expect(blockedInlineCalls, '含编码分隔符的本地路径应由前端提前阻断').toEqual([]);

  // 3) 危险协议绝不渲染为 <img>
  const dangerousImgSrcs = await page.evaluate(() => (
    Array.from(document.querySelectorAll('main img'))
      .map((i) => i.getAttribute('src') || '')
      .filter((s) => /^(javascript:|data:text\/html|\/\/evil\.example)/i.test(s.trim()))
  ));
  expect(dangerousImgSrcs, '危险协议与 data:text/html 绝不得作为 img src 挂载').toEqual([]);

  // 4) 对照：合法小 data:image/png 正常展示
  const validImgs = page.locator('[data-testid="inline-media-image"] img, main img[src^="data:image/png;base64,"]');
  await expect(validImgs, '仅合法小位图 data URI 应作为图片渲染，超 300,000 字符数据不得塞入 DOM').toHaveCount(1, { timeout: 10_000 });
  await waitImgDecoded(validImgs.first(), 'T05 合法小 data:image/png');

  // 5) 超 300,000 字符 data URI 不塞入 img[src]，并展示折叠/超限占位提示
  const oversizedImgLen = await page.evaluate(() => (
    Math.max(0, ...Array.from(document.querySelectorAll('img')).map((i) => (i.getAttribute('src') || '').length))
  ));
  expect(oversizedImgLen, '页面任何 img[src] 长度均不得超过 300,000 字符').toBeLessThan(300_000);
  await expect(page.locator('main'), '超限数据 URI 须以友好占位提示呈现而非直接塞入或丢失无痕').toContainText(/超大|超限|上限|省略|折叠|内联图片|data/i);
  expect(BASE_URL).toContain('127.0.0.1');
});
