// r361b-inline-media-overhaul 黑盒 UI 验收（一）：媒体来源净化、降级规范、过程图分层与双模式展示
// 覆盖：T06–T11（精确对应 B01–B05 及 B06/B08/B10 页面端到端可观测结果）
// 依据：.devflow/r361b-inline-media-overhaul-接口.md（§1.1, §1.2, §2, B01–B06, B08, B10）
import fs from 'node:fs';
import path from 'node:path';
import {
  makeHtmlPayload,
  makeMp4,
  makeSizedPng,
  startIsolatedServer,
  startTunnelEdgeProxy,
  writeFileEnsure,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  expect,
  inspectCollapsedThumbStrip,
  openSessionByTitle,
  rightPanel,
  stopAllActiveChats,
  test,
  waitImgDecoded,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r361b-ui-p1', enableFakeCloudflared: true });
  ws = srv.createWorkspace('r361b-ws-p1', { exactName: true });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T06 [B01] 命令行 Shell 模板、变量与通配符假路径零鬼卡、零灰条且零探测请求', async ({ page }) => {
  const placeholderReqs = [];
  const placeholderTokens = ['$f.png', 'sm_$name.png', '${out}.jpg', '$(date).png', '`cmd`.png', '%OUT%.png', '!OUT!.png', '{name}.png', '{a,b}.png', '*.png', 'a?.jpg', '~/pic.png'];

  page.on('request', (req) => {
    const url = req.url();
    if (!url.includes('/api/files/inline-media')) return;
    let decoded = url;
    try { decoded = decodeURIComponent(url); } catch { /* ignore */ }
    if (placeholderTokens.some((tok) => decoded.includes(tok)) || /[\$\*\?`!%]|\{name\}|\{a,b\}|~\//.test(decoded)) {
      placeholderReqs.push(`${req.method()} ${decoded}`);
    }
  });

  const sess = srv.seedSession(ws, {
    title: 'T06命令行占位符拦截会话',
    turns: [
      {
        q: '批量转换占位符脚本测试',
        tools: [
          {
            id: 'toolu_t06_tpl',
            name: 'Bash',
            input: {
              command: [
                'for f in *.png; do convert "$f.png" "sm_$name.png"; done',
                'cp "${out}.jpg" "$(date).png" && echo `cmd`.png',
                'echo "%OUT%.png" "!OUT!.png" "{name}.png" "{a,b}.png" "a?.jpg" "~/pic.png"',
              ].join('\n'),
            },
            result: [
              'Saved $f.png',
              'Saved sm_$name.png',
              'Wrote ${out}.jpg',
              'Output $(date).png',
              'Output `cmd`.png',
              'Generated %OUT%.png and !OUT!.png',
              'Created {name}.png {a,b}.png *.png a?.jpg ~/pic.png',
            ].join('\n'),
          },
        ],
        a: 'T06_SHELL_TPL_DONE 脚本示例已运行完成。',
      },
    ],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T06_SHELL_TPL_DONE' });
  await page.waitForTimeout(800);

  expect(placeholderReqs, '包含 Shell 变量/模板/通配符的伪路径严禁发出 /api/files/inline-media 探测请求').toEqual([]);
  await expect(page.locator('[data-testid="inline-media-image"]'), '假路径不得渲染任何图片卡片').toHaveCount(0);
  await expect(page.locator('[data-testid="chat-inline-media-gallery"]'), '仅含假路径的回合不得渲染空画廊或鬼卡').toHaveCount(0);
  await expect(page.locator('main'), '绝不得渲染「工作区外媒体产物」或白名单灰条').not.toContainText(/工作区外媒体产物|不在预览白名单目录/);
});

test('T07 [B02] 命令行失败猜测静默丢弃零灰条，结构化工具真实含 $ 与 {GUID} 临时路径正常 200 预览', async ({ page }) => {
  allowExpectedConsoleError(page, /403|404|Forbidden|inline-media/i);
  const pngBytes = makeSizedPng(80, 60, [0x25, 0x63, 0xeb]);
  const dollarPng = writeFileEnsure(path.join(ws.cwd, 'out', 'price_$100.png'), pngBytes);
  const guidTmpPng = writeFileEnsure(path.join(srv.tmpDir, '{12345678-90AB-CDEF-1234-567890ABCDEF}', 'guid-ok.png'), pngBytes);
  const homePrivatePng = writeFileEnsure(path.join(srv.home, 'private', 'secret.png'), pngBytes);
  const ghostWsPng = path.join(ws.cwd, 'out', 'ghost.png');

  const okUrls = [];
  page.on('response', (res) => {
    if (res.status() === 200 && res.url().includes('/api/files/inline-media')) {
      try { okUrls.push(decodeURIComponent(res.url())); } catch { okUrls.push(res.url()); }
    }
  });

  const sess = srv.seedSession(ws, {
    title: 'T07失败猜测丢弃与真实美元GUID路径会话',
    turns: [
      {
        q: '同时包含命令行失败猜测与结构化工具真实写入含 $ 和 {GUID} 的图片',
        tools: [
          {
            id: 'toolu_t07_bash_miss',
            name: 'Bash',
            input: { command: `python3 gen.py --out "${ghostWsPng}" && cp x.png "${homePrivatePng}"` },
            result: `Wrote ${ghostWsPng}\nSaved ${homePrivatePng}`,
          },
          {
            id: 'toolu_t07_dollar',
            name: 'Write',
            input: { file_path: dollarPng, content: '(png)' },
            result: `Wrote ${dollarPng}`,
          },
          {
            id: 'toolu_t07_guid',
            name: 'SendUserFile',
            input: { file_path: guidTmpPng },
            result: `Delivered ${guidTmpPng}`,
          },
        ],
        a: 'T07_MIXED_DONE 已完成文件处理。',
      },
    ],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T07_MIXED_DONE' });

  const gallery = page.getByTestId('chat-inline-media-gallery').first();
  await expect(gallery, '应渲染画廊展示两张真实存在的合法图片').toBeVisible({ timeout: 12_000 });
  const cards = gallery.getByTestId('inline-media-image');
  await expect(cards, '仅展示 price_$100.png 与 guid-ok.png 两张真实图，命令行猜测静默丢弃').toHaveCount(2, { timeout: 12_000 });
  await waitImgDecoded(cards.nth(0).locator('img').first(), 'T07 第 1 张真实图');
  await waitImgDecoded(cards.nth(1).locator('img').first(), 'T07 第 2 张真实图');

  expect(okUrls.some((u) => u.includes('price_$100.png')), '真实含 $ 的 price_$100.png 须返 200').toBe(true);
  expect(okUrls.some((u) => u.includes('guid-ok.png')), '临时目录 {GUID} 子目录下 guid-ok.png 须返 200').toBe(true);
  await expect(page.locator('main'), '命令行猜测失败路径绝不得渲染「工作区外媒体产物」灰条').not.toContainText(/工作区外媒体产物|不在预览白名单目录|ghost\.png|secret\.png/);
});

test('T08 [B03] 命令行关闭自由文本泛扫，仅保留显式合法输出视频且不捞入输入老视频或日志旧图', async ({ page }) => {
  const mp4Bytes = makeMp4();
  const pngBytes = makeSizedPng(48, 36, [0x64, 0x74, 0x8b]);
  const oldInputMp4 = writeFileEnsure(path.join(ws.cwd, 'media', 'old-input.mp4'), mp4Bytes);
  const newOutputMp4 = writeFileEnsure(path.join(ws.cwd, 'media', 'new-output.mp4'), mp4Bytes);
  const bareLogPng = writeFileEnsure(path.join(ws.cwd, 'media', 'bare-log-old.png'), pngBytes);
  const quotedLogPng = writeFileEnsure(path.join(ws.cwd, 'media', 'quoted-log-old.png'), pngBytes);

  const sess = srv.seedSession(ws, {
    title: 'T08命令行关闭泛扫保留显式输出会话',
    turns: [
      {
        q: '转码视频并打印检查日志',
        tools: [
          {
            id: 'toolu_t08_ffmpeg',
            name: 'Bash',
            input: { command: `ffmpeg -y -i "${oldInputMp4}" "${newOutputMp4}"` },
            result: [
              `Input #0 from '${oldInputMp4}'`,
              `checked reference asset "${quotedLogPng}"`,
              bareLogPng,
              `frame=24 ok`,
            ].join('\n'),
          },
        ],
        a: 'T08_FFMPEG_DONE 转码完成。',
      },
    ],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T08_FFMPEG_DONE' });

  const gallery = page.getByTestId('chat-inline-media-gallery').first();
  await expect(gallery, '应渲染画廊展示显式输出视频 new-output.mp4').toBeVisible({ timeout: 12_000 });
  await expect(gallery.getByTestId('inline-media-image'), '严禁从命令行输出日志泛扫裸行或引号旧图片').toHaveCount(0);

  const videos = gallery.getByTestId('inline-media-video');
  await expect(videos, '仅展示新生成的 1 个输出视频').toHaveCount(1, { timeout: 10_000 });
  const vSrc = await videos.first().locator('video').first().evaluate((v) => decodeURIComponent(v.currentSrc || v.getAttribute('src') || ''));
  expect(vSrc, '输出视频源路径必须为 new-output.mp4').toContain('new-output.mp4');
  expect(vSrc, '不得混入输入老视频 old-input.mp4').not.toContain('old-input.mp4');
});

test('T09 [B04] 正文缺图静默退回普通文件链接或脱敏文本，415/LOCAL_ONLY/字面~/与危险协议全场景静默', async ({ page }) => {
  allowExpectedConsoleError(page, /403|404|415|Forbidden|LOCAL_ONLY|MEDIA_CONTENT_MISMATCH|inline-media/i);
  const fakeHtmlPng = writeFileEnsure(path.join(ws.cwd, 'out', 'fake-html.png'), makeHtmlPayload());
  const homePrivNope = path.join(srv.home, 'private', 'nope.png');
  const sshSecretPng = writeFileEnsure(path.join(srv.home, '.ssh', 'id.png'), makeSizedPng(24, 24, [0x99, 0x1b, 0x1b]));

  const sess = srv.seedSession(ws, {
    title: 'T09正文降级与415敏感静默会话',
    turns: [
      {
        q: '检查正文缺失图、外图、伪装415、敏感路径与危险协议降级',
        a: [
          'T09_MARKDOWN_FALLBACK_START',
          '',
          '![缺图](./out/missing.png)',
          '',
          `![外图](${homePrivNope})`,
          '',
          `![伪图](${fakeHtmlPng})`,
          '',
          `![密图绝对](${sshSecretPng})`,
          '',
          '![密图字面](~/.ssh/id.png)',
          '',
          '![禁图](/api/files/read?path=a)',
          '',
          '![xss](javascript:alert(1))',
          '',
          'T09_MARKDOWN_FALLBACK_END',
        ].join('\n'),
      },
    ],
  });

  // ---- Part A: 纯本机访问模式 ----
  const localReadReqs = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/files/read')) localReadReqs.push(req.url());
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T09_MARKDOWN_FALLBACK_END' });
  await page.waitForTimeout(900);

  expect(localReadReqs, '渲染阶段严禁对缺失图片发起额外 /api/files/read 请求').toEqual([]);
  await expect(page.locator('[data-testid="inline-media-image"]'), '本机下上述全部非法/缺失/415/敏感图均不得渲染图片卡片').toHaveCount(0);
  await expect(page.locator('main'), '绝不得渲染灰色错误提示条').not.toContainText(/工作区外媒体产物|不在预览白名单目录/);

  const brokenLocal = await page.evaluate(() => Array.from(document.querySelectorAll('main img')).filter((i) => i.complete && i.naturalWidth === 0).length);
  expect(brokenLocal, '本机模式绝不得出现浏览器破图图标').toBe(0);

  // ① 工作区内缺失图 ./out/missing.png -> 静默退回为行内普通本地文件链接样式
  const missingLink = page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: 'missing.png' }).first();
  await expect(missingLink, '本机模式工作区内缺失图片须静默退回为行内普通本地文件链接 [data-link-kind="local-file"]').toBeVisible({ timeout: 8_000 });

  // ② 工作区外普通图 nope.png -> 静默退回为清爽行内文件名文本标签（非本地可点击链接）
  await expect(page.locator('.markdown-content'), '本机模式工作区外不可预览图须退回为行内文件名文本').toContainText('nope.png');
  await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: 'nope.png' }), '工作区外不可预览图不得退回可点击本地文件链接').toHaveCount(0);

  // ③ 415 伪装图 fake-html.png 与 ⑤ 危险路径 -> 绝不退回为可点击本地文件链接且完全静默
  await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: 'fake-html.png' }), '415 伪装图绝不得退回为可点击本地文件链接').toHaveCount(0);
  await expect(page.locator('.markdown-content'), '415 伪装图须完全静默忽略').not.toContainText('fake-html.png');
  await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /\/api\/files\/read|javascript:/ }), '危险协议与站内接口绝不得退回可点击链接').toHaveCount(0);

  // ---- Part B: 公网受限访问模式 ----
  const tun = await srv.startTunnelAndLogin('standard', 'r361b-t09-pub', 'R361B!T09Pub#2026', '203.0.113.69');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  const tildeSshReqs = [];
  const onRemoteReq = (req) => {
    const u = req.url();
    if (u.includes('/api/files/inline-media')) {
      let dec = u;
      try { dec = decodeURIComponent(u); } catch { /* ignore */ }
      if (dec.includes('~/.ssh')) tildeSshReqs.push(dec);
    }
  };
  page.on('request', onRemoteReq);

  try {
    await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T09_MARKDOWN_FALLBACK_END' });
    await page.waitForTimeout(900);

    // 公网下字面 ~/.ssh/id.png 须前端直接静默抑制且零网络请求
    expect(tildeSshReqs, '公网受限模式字面 ~/.ssh/id.png 必须零网络请求直接静默').toEqual([]);
    await expect(page.locator('[data-testid="inline-media-image"]')).toHaveCount(0);

    // 公网下 ①② 仅退回脱敏纯文本文件名，绝不升级为可点击本地文件链接，绝不泄露父目录绝对路径
    await expect(page.locator('.markdown-content [data-link-kind="local-file"]').filter({ hasText: /missing\.png|nope\.png|fake-html\.png|id\.png/ }), '公网受限模式缺图/外图/415/敏感图均严禁渲染为可点击本地文件链接').toHaveCount(0);
    await expect(page.locator('.markdown-content'), '公网下缺图与普通外图退回纯文本脱敏文件名').toContainText('missing.png');
    await expect(page.locator('.markdown-content')).toContainText('nope.png');
    const mdText = await page.locator('.markdown-content').first().innerText();
    expect(mdText, '公网受限模式严禁泄露父目录绝对路径 srv.home').not.toContain(srv.home);
    expect(mdText, '公网受限模式 415 伪装图完全静默').not.toContain('fake-html.png');
    expect(mdText, '公网受限模式 403 LOCAL_ONLY 与字面 ~/.ssh 敏感路径完全静默，零文件名暴露').not.toContain('id.png');
  } finally {
    page.off('request', onRemoteReq);
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T10 [B05] 交付图存在时读文件自查图不挤占终态画廊且保留于折叠行末缩略条，交付全败时读文件图正常释放', async ({ page }) => {
  allowExpectedConsoleError(page, /404|inline-media/i);
  const pngA = makeSizedPng(120, 80, [0x25, 0x63, 0xeb]);
  const pngB = makeSizedPng(100, 100, [0x10, 0xb9, 0x81]);
  const pngC = makeSizedPng(90, 120, [0xf5, 0x9e, 0x0b]);

  const finalPng = writeFileEnsure(path.join(ws.cwd, 'b05', 'final.png'), pngA);
  const inspect1 = writeFileEnsure(path.join(ws.cwd, 'b05', 'inspect-1.png'), pngB);
  const inspect2 = writeFileEnsure(path.join(ws.cwd, 'b05', 'inspect-2.png'), pngC);
  const fallbackRead = writeFileEnsure(path.join(ws.cwd, 'b05', 'fallback-read.png'), pngB);
  const missingDeliver = path.join(ws.cwd, 'b05', 'missing-deliver.png');

  // 延迟 final.png 的响应 450ms，验证交付候选探测期间不会先闪现读文件图再消失
  await page.route('**/api/files/inline-media*', async (route) => {
    const u = route.request().url();
    if (decodeURIComponent(u).includes('final.png')) {
      await new Promise((r) => setTimeout(r, 450));
    }
    await route.continue();
  });

  const sess = srv.seedSession(ws, {
    title: 'T10交付图优先与过程自查图分层会话',
    ageMs: 20_000,
    turns: [
      {
        q: '第 1 轮：交付 final.png + Read 两张过程自查图',
        tools: [
          { id: 'toolu_t10_r1', name: 'Read', input: { file_path: inspect1 }, result: `Read ${inspect1}` },
          { id: 'toolu_t10_r2', name: 'Read', input: { file_path: inspect2 }, result: `Read ${inspect2}` },
          { id: 'toolu_t10_send', name: 'SendUserFile', input: { file_path: finalPng }, result: `Delivered ${finalPng}` },
        ],
        a: 'T10_TURN1_HAS_DELIVERY 最终成图已交付。',
      },
      {
        q: '第 2 轮对照：交付候选全部失败不存在，仅 Read 新鲜自查图',
        tools: [
          { id: 'toolu_t10_fail_send', name: 'SendUserFile', input: { file_path: missingDeliver }, result: `Delivered ${missingDeliver}` },
          { id: 'toolu_t10_r_fb', name: 'Read', input: { file_path: fallbackRead }, result: `Read ${fallbackRead}` },
        ],
        a: 'T10_TURN2_ALL_DELIVERY_FAILED 仅过程图可用。',
      },
    ],
  });

  // 监测第 1 轮画廊期间是否发生过 > 1 张图（即读文件图闪现）
  await bootApp(page, srv.base);
  await page.evaluate(() => {
    window.__t10MaxTurn1GalleryImgs = 0;
    window.__t10Timer = setInterval(() => {
      const leaf = [...document.querySelectorAll('*')].find((el) => el.childElementCount === 0 && (el.textContent || '').includes('T10_TURN1_HAS_DELIVERY'));
      if (!leaf) return;
      let box = leaf.parentElement;
      while (box && box.parentElement && !(box.parentElement.textContent || '').includes('T10_TURN2_ALL_DELIVERY_FAILED')) {
        box = box.parentElement;
      }
      const gal = box?.querySelector('[data-testid="chat-inline-media-gallery"]');
      if (gal) {
        const cnt = gal.querySelectorAll('[data-testid="inline-media-image"]').length;
        if (cnt > window.__t10MaxTurn1GalleryImgs) window.__t10MaxTurn1GalleryImgs = cnt;
      }
    }, 40);
  });

  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T10_TURN2_ALL_DELIVERY_FAILED' });
  await page.waitForTimeout(1000);

  const maxObserved = await page.evaluate(() => {
    clearInterval(window.__t10Timer);
    return window.__t10MaxTurn1GalleryImgs || 0;
  });

  // 核验两轮画廊精确数量：第 1 轮精准 1 张（final.png），第 2 轮精准 1 张（fallback-read.png）
  const perTurnGallery = await page.evaluate(() => {
    const markers = ['T10_TURN1_HAS_DELIVERY', 'T10_TURN2_ALL_DELIVERY_FAILED'];
    return markers.map((mk, idx) => {
      const other = markers[1 - idx];
      const leaf = [...document.querySelectorAll('*')].find((el) => el.childElementCount === 0 && (el.textContent || '').includes(mk));
      if (!leaf) return { count: -1, text: '' };
      let box = leaf.parentElement;
      while (box && box.parentElement && !(box.parentElement.textContent || '').includes(other)) {
        box = box.parentElement;
      }
      const gal = box?.querySelector('[data-testid="chat-inline-media-gallery"]');
      const cards = gal ? [...gal.querySelectorAll('[data-testid="inline-media-image"]')] : [];
      return { count: cards.length, text: gal ? (gal.textContent || '') : '' };
    });
  });

  expect(maxObserved, '交付候选探测期间第 1 轮画廊绝不得提前闪现读文件过程图（峰值数量应 <= 1）').toBeLessThanOrEqual(1);
  expect(perTurnGallery[0].count, '第 1 轮有有效交付图时底部终态画廊仅展示 final.png（数量为 1）').toBe(1);
  expect(perTurnGallery[1].count, '第 2 轮交付候选全部失败时新鲜读文件图 fallback-read.png 须正常释放至底部画廊（数量为 1）').toBe(1);

  // 第 1 轮的 2 张读文件过程自查图保留在折叠工作行末的缩略图预览条中，点击可直接开灯箱翻阅
  await expect.poll(async () => {
    const strip = await inspectCollapsedThumbStrip(page, {
      turnMarker: 'T10_TURN1_HAS_DELIVERY',
      otherMarkers: ['T10_TURN2_ALL_DELIVERY_FAILED'],
    });
    return strip.thumbs.filter((t) => t.decoded).length;
  }, { timeout: 12_000, message: '第 1 轮 2 张读文件过程自查图须保留在折叠工作行末缩略图条并完成解码' }).toBe(2);

  const strip = await inspectCollapsedThumbStrip(page, {
    turnMarker: 'T10_TURN1_HAS_DELIVERY',
    otherMarkers: ['T10_TURN2_ALL_DELIVERY_FAILED'],
  });
  await page.mouse.click(strip.thumbs[0].cx, strip.thumbs[0].cy);
  const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
  await expect(dialog, '点击过程自查图缩略条须打开全屏灯箱查阅').toBeVisible({ timeout: 8_000 });
  await expect(dialog, '灯箱应支持翻阅全部 2 张过程自查图').toContainText(/1\s*\/\s*2/);
  await page.keyboard.press('Escape');
});

test('T11 [B06 / B08 / B10] 本机 tmp 与本会话外部单文件直显及右侧面板预览 vs 公网零 sessionId 与脱敏展示', async ({ page }) => {
  allowExpectedConsoleError(page, /403|Forbidden|LOCAL_ONLY|MEDIA_FORBIDDEN|inline-media/i);
  const pngA = makeSizedPng(96, 64, [0x05, 0x96, 0x69]);
  const pngB = makeSizedPng(80, 60, [0x7c, 0x3a, 0xed]);

  const wsOkPng = writeFileEnsure(path.join(ws.cwd, 't11', 'ws-normal.png'), pngA);
  const tmpMediaPng = writeFileEnsure(path.join(srv.tmpDir, 't11-tmp-render.png'), pngA);
  const extDeliveredDir = path.join(srv.outsideDir, 't11-secret-parent-folder');
  const extDeliveredPng = writeFileEnsure(path.join(extDeliveredDir, 'session-delivered.png'), pngB);
  const sshSecretPng = writeFileEnsure(path.join(srv.home, '.ssh', 't11-key.png'), pngA);

  const sess = srv.seedSession(ws, {
    title: 'T11本机单文件与公网零信任脱敏会话',
    turns: [
      {
        q: '产出工作区图、系统临时图、工作区外写入图与敏感目录图',
        tools: [
          { id: 'toolu_t11_ws', name: 'Write', input: { file_path: wsOkPng, content: '(png)' }, result: `Wrote ${wsOkPng}` },
          { id: 'toolu_t11_tmp', name: 'SendUserFile', input: { file_path: tmpMediaPng }, result: `Sent ${tmpMediaPng}` },
          { id: 'toolu_t11_ext', name: 'Write', input: { file_path: extDeliveredPng, content: '(png)' }, result: `Wrote ${extDeliveredPng}` },
          { id: 'toolu_t11_ssh', name: 'Write', input: { file_path: sshSecretPng, content: '(png)' }, result: `Wrote ${sshSecretPng}` },
        ],
        a: 'T11_DUAL_MODE_READY 全部产物已记录。',
      },
    ],
  });

  // ---- Part A: 纯本机模式 ----
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T11_DUAL_MODE_READY' });

  const gallery = page.getByTestId('chat-inline-media-gallery').first();
  await expect(gallery).toBeVisible({ timeout: 12_000 });
  // 3 张合法非敏感图（工作区 + 系统临时目录 + 本会话写入外部单文件）全部直显解码；.ssh 敏感图静默不展示
  const cards = gallery.getByTestId('inline-media-image');
  await expect(cards, '本机模式工作区图、tmp 图与本会话外部写入图 3 张全部直接预览，敏感 .ssh 图不展示').toHaveCount(3, { timeout: 12_000 });
  for (let i = 0; i < 3; i += 1) {
    await waitImgDecoded(cards.nth(i).locator('img').first(), `T11本机图${i + 1}`);
  }
  await expect(page.locator('main'), '本机 tmp 与本会话单文件直显后不得出现工作区外灰条').not.toContainText(/工作区外媒体产物|不在预览白名单目录|t11-key\.png/);

  // 点击本会话外部写入图 session-delivered.png 的「在右侧文件面板打开」按钮 -> 右侧面板正常预览
  const extCard = cards.filter({ hasText: 'session-delivered.png' }).first();
  await expect(extCard, '画廊须包含 session-delivered.png 卡片').toBeVisible();
  await extCard.hover();
  const openBtn = extCard.getByTestId('inline-media-open-file').first();
  await expect(openBtn, '本机模式本会话外部单文件卡片须支持在右侧文件面板打开').toBeVisible({ timeout: 8_000 });
  await openBtn.click();
  const panel = rightPanel(page);
  await expect(panel, '点击打开按钮须展开右侧文件面板预览 session-delivered.png').toBeVisible({ timeout: 10_000 });
  await expect(panel).toContainText('session-delivered.png', { timeout: 10_000 });
  await waitImgDecoded(panel.locator('img').first(), 'T11右侧文件面板预览外部单文件');

  // ---- Part B: 公网受限模式 ----
  const tun = await srv.startTunnelAndLogin('standard', 'r361b-t11-pub', 'R361B!T11Pub#2026', '203.0.113.71');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  const remoteMediaUrls = [];
  const onReq = (req) => {
    if (req.url().includes('/api/files/inline-media')) remoteMediaUrls.push(req.url());
  };
  page.on('request', onReq);

  try {
    await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T11_DUAL_MODE_READY' });

    const rGallery = page.getByTestId('chat-inline-media-gallery').first();
    await expect(rGallery).toBeVisible({ timeout: 12_000 });
    // 公网受限模式下仅工作区内 ws-normal.png 正常 200 呈现（1 张图）
    const rCards = rGallery.getByTestId('inline-media-image');
    await expect(rCards, '公网受限模式仅工作区内正常图片可内联解码展示').toHaveCount(1, { timeout: 12_000 });
    await waitImgDecoded(rCards.first().locator('img').first(), 'T11公网工作区正常图');

    // 点击公网工作区图打开右侧面板，一并核查所有媒体请求均未附带 sessionId 参数
    await rCards.first().hover();
    const rOpenBtn = rCards.first().getByTestId('inline-media-open-file').first();
    if (await rOpenBtn.isVisible().catch(() => false)) {
      await rOpenBtn.click();
      await waitImgDecoded(rightPanel(page).locator('img').first(), 'T11公网右侧面板工作区图');
    }

    const withSessionId = remoteMediaUrls.filter((u) => /[?&]sessionId=/i.test(u));
    expect(withSessionId, `公网受限模式前端请求媒体接口（含右侧面板）严禁拼接 sessionId 参数，命中: ${JSON.stringify(withSessionId)}`).toEqual([]);

    // 公网受限模式下，工作区外交付图（session-delivered.png）仅展示极简脱敏文件名条，零父目录泄露且无可用本地操作钮
    await expect(rGallery, '公网受限模式明确交付的工作区外图须保留极简脱敏文件名条').toContainText('session-delivered.png');
    await expect(page.locator('main'), '公网受限模式敏感目录项 t11-key.png 须完全静默零展示').not.toContainText('t11-key.png');

    const leakCheck = await rGallery.evaluate((root, forbidden) => {
      const text = root.innerText || '';
      const attrs = [...root.querySelectorAll('*')]
        .map((el) => [el.getAttribute('title'), el.getAttribute('aria-label'), el.getAttribute('href'), el.getAttribute('data-path')].filter(Boolean).join(' '))
        .join(' ');
      return forbidden.filter((s) => s && (text.includes(s) || attrs.includes(s)));
    }, [srv.runDir, 't11-secret-parent-folder', srv.home]);
    expect(leakCheck, `公网脱敏条可见文本及全部提示属性均严禁泄露父目录绝对路径，命中: ${JSON.stringify(leakCheck)}`).toEqual([]);

    for (const labelRe of [/在文件夹中显示/, /复制路径/]) {
      const btns = rGallery.getByRole('button', { name: labelRe });
      const n = await btns.count();
      for (let i = 0; i < n; i += 1) {
        if (await btns.nth(i).isVisible().catch(() => false)) {
          expect(await btns.nth(i).isDisabled(), `公网脱敏条不得允许本地操作按钮 ${labelRe}`).toBe(true);
        }
      }
    }
  } finally {
    page.off('request', onReq);
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});
