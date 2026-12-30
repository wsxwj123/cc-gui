// r361b-inline-media-overhaul 黑盒 UI 验收（二）：流式与重接抑制、折叠行末缩略条交互、灯箱交接与跨回合隔离
// 覆盖：T12–T15（精确对应 B11–B14）
// 依据：.devflow/r361b-inline-media-overhaul-接口.md（§1.3, B11–B14）
import fs from 'node:fs';
import path from 'node:path';
import {
  makeSizedPng,
  startIsolatedServer,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
  writeFileEnsure,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  chatTextarea,
  expect,
  inspectCollapsedThumbStrip,
  inspectHoverPreview,
  openSessionByTitle,
  stopAllActiveChats,
  test,
  waitImgDecoded,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r361b-ui-stream' });
  ws = srv.createWorkspace('r361b-ws-stream', { exactName: true });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T12 [B11] 流式期与断线重接抑制底部画廊、执行中工具不提前探测、行末缩略条宽窄列自适应容量', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const imgs = Array.from({ length: 5 }, (_, i) => writeFileEnsure(
    path.join(ws.cwd, 'b11', `s-${i + 1}.png`),
    makeSizedPng(96, 64, [(i * 45 + 30) & 0xff, 0x70, (230 - i * 35) & 0xff]),
  ));

  const sessMain = srv.seedSession(ws, {
    title: 'T12流式缩略条与重接主会话',
    turns: [{ q: '初始化', a: 'T12_INIT_READY' }],
  });
  const sessOther = srv.seedSession(ws, {
    title: 'T12切换参照会话',
    turns: [{ q: '参照', a: 'T12_OTHER_READY' }],
  });

  srv.writeScript('t12-stream-5', [
    // 先发出正在执行中（未返回 tool_result）的工具，验证绝不提前探测 s-1.png
    { toolBegin: { id: 'toolu_t12_1', name: 'Write', input: { file_path: imgs[0], content: '(png)' } } },
    { touchFile: 't12-inflight.flag' },
    { waitFile: 't12-step2.flag', timeoutMs: 25_000 },
    { toolEnd: { id: 'toolu_t12_1', result: `Wrote ${imgs[0]}` } },
    // 陆续完成其余 4 张图（总计 5 张已完成图片工具）
    ...imgs.slice(1).map((p, idx) => ({
      toolCall: { id: `toolu_t12_${idx + 2}`, name: 'Write', input: { file_path: p, content: '(png)' }, result: `Wrote ${p}` },
    })),
    { touchFile: 't12-five-ready.flag' },
    { waitFile: 't12-finish.flag', timeoutMs: 30_000 },
    { say: 'T12_STREAM_ALL_DONE' },
  ]);

  const s1ProbeReqs = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/files/inline-media')) {
      let dec = req.url();
      try { dec = decodeURIComponent(req.url()); } catch { /* ignore */ }
      if (dec.includes('s-1.png')) s1ProbeReqs.push(`${req.method()} ${dec}`);
    }
  });

  try {
    await page.setViewportSize({ width: 1380, height: 880 });
    await bootApp(page, srv.base);
    await openSessionByTitle(page, sessMain.title, { workspaceName: ws.name, waitText: 'T12_INIT_READY' });

    const box = chatTextarea(page);
    await box.fill('开始生成 5 张图 R361B_SCRIPT:t12-stream-5');
    await box.press('Enter');

    expect(await waitFor(() => srv.hasCtl('t12-inflight.flag'), 15_000), '假 CLI 须进入工具执行中停顿').toBeTruthy();
    await page.waitForTimeout(500);

    // 1) 执行中未返回结果的工具绝不提前发出无效探测，且无底部画廊
    expect(s1ProbeReqs, '正在执行中尚未返回结果的工具绝不得提前发起 /api/files/inline-media 探测').toEqual([]);
    await expect(page.getByTestId('chat-inline-media-gallery'), '流式进行期间绝不得提前渲染底部终态画廊').toHaveCount(0);

    // 2) 放行 5 张工具完成（回合仍未结束）
    srv.touchCtl('t12-step2.flag');
    expect(await waitFor(() => srv.hasCtl('t12-five-ready.flag'), 15_000), '假 CLI 须完成 5 张工具图片并停在流式期').toBeTruthy();

    // 宽列（容器宽 >= 640px）：底部零画廊，折叠工作行末展示最新 3 张缩略图（高 ~24px、宽 24–44px）且左侧唯一 +2
    await expect(page.getByTestId('chat-inline-media-gallery'), '5 张工具完成后只要回合未结束仍不得渲染底部画廊').toHaveCount(0);
    await expect.poll(async () => {
      const st = await inspectCollapsedThumbStrip(page);
      return st.thumbs.filter((t) => t.decoded).length;
    }, { timeout: 12_000, message: '宽列流式期折叠工作行末须展示最新 3 张已解码紧凑缩略图' }).toBe(3);

    const wideStrip = await inspectCollapsedThumbStrip(page);
    for (const t of wideStrip.thumbs) {
      expect(t.height, `缩略图高度须约 24px（实测 ${t.height}px）`).toBeGreaterThanOrEqual(20);
      expect(t.height, `缩略图高度须约 24px（实测 ${t.height}px）`).toBeLessThanOrEqual(28);
      expect(t.width, `缩略图宽度须在 24–44px 附近（实测 ${t.width}px）`).toBeGreaterThanOrEqual(20);
      expect(t.width, `缩略图宽度须在 24–44px 附近（实测 ${t.width}px）`).toBeLessThanOrEqual(48);
    }
    expect(wideStrip.overflowBadges.length, '宽列 5 张图时须展示唯一的 +2 溢出计数').toBe(1);
    expect(wideStrip.overflowBadges[0].text).toBe('+2');
    expect(wideStrip.overflowBadges[0].right, '+2 计数须位于缩略图条左侧').toBeLessThanOrEqual(wideStrip.thumbs[0].x + 6);

    // 3) 窄列（消息列容器宽 < 640px）：自动收敛为最新 1 张 + 左侧唯一 +4
    await page.setViewportSize({ width: 560, height: 860 });
    await expect.poll(async () => {
      const st = await inspectCollapsedThumbStrip(page);
      return st.thumbs.filter((t) => t.decoded).length;
    }, { timeout: 8_000, message: '窄列(<640px)折叠工作行末须自动收敛为最新 1 张缩略图' }).toBe(1);
    const narrowStrip = await inspectCollapsedThumbStrip(page);
    expect(narrowStrip.overflowBadges.length, '窄列 5 张图时须展示唯一的 +4 溢出计数').toBe(1);
    expect(narrowStrip.overflowBadges[0].text).toBe('+4');
    expect(narrowStrip.overflowBadges[0].right, '+4 计数须位于缩略图左侧').toBeLessThanOrEqual(narrowStrip.thumbs[0].x + 6);

    // 4) 断线重接运行态：恢复宽视口，切去参照会话再切回仍在运行的会话，验证仍抑制底部画廊并保持折叠行末缩略条
    await page.setViewportSize({ width: 1380, height: 880 });
    await openSessionByTitle(page, sessOther.title, { workspaceName: ws.name, waitText: 'T12_OTHER_READY' });
    await page.waitForTimeout(250);
    await openSessionByTitle(page, sessMain.title, { workspaceName: ws.name });

    await expect.poll(async () => {
      const st = await inspectCollapsedThumbStrip(page);
      return st.thumbs.filter((t) => t.decoded).length;
    }, { timeout: 12_000, message: '重接运行态折叠工作行末须继续正常呈现 3 张缩略图' }).toBe(3);
    await expect(page.getByTestId('chat-inline-media-gallery'), '重接运行态期间绝不得提前渲染底部终态画廊').toHaveCount(0);

    // 释放结束回合
    srv.touchCtl('t12-finish.flag');
    await expect(page.getByText('T12_STREAM_ALL_DONE').first()).toBeVisible({ timeout: 15_000 });
  } finally {
    srv.touchCtl('t12-step2.flag');
    srv.touchCtl('t12-finish.flag');
  }
});

test('T13 [B12] 折叠行末缩略条交互：边缘悬停视口安全预览、点击直开全组 5 张灯箱保持折叠、点左侧展开并隐藏缩略条', async ({ page }) => {
  const finalPng = writeFileEnsure(path.join(ws.cwd, 'b12', 'final-deliver.png'), makeSizedPng(120, 80, [0x25, 0x63, 0xeb]));
  const inspectImgs = Array.from({ length: 5 }, (_, i) => writeFileEnsure(
    path.join(ws.cwd, 'b12', `inspect-${i + 1}.png`),
    makeSizedPng(140, 100, [(i * 40 + 20) & 0xff, (200 - i * 30) & 0xff, 0x80]),
  ));

  // 交付图占终态画廊，5 张过程 Read 图完整留在折叠工作行末缩略条（宽列显示最新 3 张 + 左侧 +2）
  const sess = srv.seedSession(ws, {
    title: 'T13折叠行末缩略条交互会话',
    ageMs: 25_000,
    turns: [
      {
        q: '读取 5 张过程图并交付最终图',
        tools: [
          ...inspectImgs.map((p, idx) => ({
            id: `toolu_t13_r_${idx + 1}`,
            name: 'Read',
            input: { file_path: p },
            result: `T13_EXPANDED_STEP_DETAIL_${idx + 1} Read ${p}`,
          })),
          { id: 'toolu_t13_send', name: 'SendUserFile', input: { file_path: finalPng }, result: `Delivered ${finalPng}` },
        ],
        a: 'T13_INTERACT_READY 已完成全部核验并交付成图。',
      },
    ],
  });

  await page.setViewportSize({ width: 1380, height: 880 });
  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T13_INTERACT_READY' });

  await expect.poll(async () => {
    const st = await inspectCollapsedThumbStrip(page);
    return st.thumbs.filter((t) => t.decoded).length;
  }, { timeout: 12_000, message: '折叠工作行末须展示最新 3 张已解码缩略图' }).toBe(3);

  const strip = await inspectCollapsedThumbStrip(page);
  expect(strip.overflowBadges.length, '5 张图时须显示唯一 +2 溢出计数').toBe(1);
  expect(strip.overflowBadges[0].text).toBe('+2');
  expect(strip.toggleRect, '折叠工作行左侧须存在可点击标题展开区域').toBeTruthy();

  // ① 悬停最右侧（页面边缘）缩略图 >= 200ms -> 弹出清晰预览浮层且完整落在视口内无裁切，移出立即关闭
  const rightMost = strip.thumbs[strip.thumbs.length - 1];
  await page.mouse.move(rightMost.cx, rightMost.cy);
  await expect.poll(async () => {
    const previews = await inspectHoverPreview(page);
    return previews.filter((p) => p.decoded && p.inViewport).length;
  }, { timeout: 3_000, message: '悬停边缘缩略图约 150ms 后须在视口安全边界内弹出已解码预览浮层' }).toBeGreaterThanOrEqual(1);

  await page.mouse.move(4, 4);
  await expect.poll(async () => (await inspectHoverPreview(page)).length, {
    timeout: 3_000,
    message: '鼠标移出缩略图后悬停预览浮层须立即关闭',
  }).toBe(0);

  // ② 点击第 2 张缩略图 -> 直接打开全屏灯箱并按全组 5 张序列翻阅，同时工作分组保持折叠态
  const secondThumb = strip.thumbs[1];
  await page.mouse.click(secondThumb.cx, secondThumb.cy);

  const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
  await expect(dialog, '点击缩略图须直接打开全屏灯箱').toBeVisible({ timeout: 8_000 });
  await expect(dialog, '灯箱须包含全组完整 5 张序列（不限于可见 3 张）').toContainText(/\/\s*5/);
  await waitImgDecoded(dialog.locator('img').first(), 'T13灯箱选中图');

  // 工作分组保持折叠态（分组内步骤明细未展开）
  await expect(page.getByText('T13_EXPANDED_STEP_DETAIL_1'), '点击缩略图打开灯箱时工作分组须保持折叠态').toHaveCount(0);

  // ③ 灯箱内方向键翻阅全部 5 张并按 Esc 关闭
  const seenCounts = new Set();
  for (let step = 0; step < 6; step += 1) {
    const txt = await dialog.innerText();
    const m = txt.match(/(\d+)\s*\/\s*5/);
    if (m) seenCounts.add(m[1]);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(80);
  }
  expect(seenCounts.size, `灯箱应能完整翻阅全组 5 张图片，实测遍历=${JSON.stringify([...seenCounts])}`).toBe(5);
  await page.keyboard.press('Escape');
  await expect(dialog, '按 Esc 须关闭全屏灯箱').toBeHidden({ timeout: 6_000 });

  // ④ 点击折叠行左侧空白/标题区域展开工作分组 -> 步骤明细展开且行末缩略图条立即自动隐藏
  await page.mouse.click(strip.toggleRect.x + Math.min(24, strip.toggleRect.width / 2), strip.toggleRect.y + strip.toggleRect.height / 2);
  await expect.poll(async () => (await inspectCollapsedThumbStrip(page)).thumbs.length, {
    timeout: 6_000,
    message: '主动展开工作分组后行末缩略图预览条须自动隐藏',
  }).toBe(0);
});

test('T14 [B13] 终态落地展示画廊、瞬态失败自动恢复、灯箱无缝交接不闪退、手动关闭不重弹与上下去重', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  allowExpectedConsoleError(page, /404|inline-media/i);

  const h1 = writeFileEnsure(path.join(ws.cwd, 'b13', 'handoff-1.png'), makeSizedPng(100, 80, [0x25, 0x63, 0xeb]));
  const h2 = writeFileEnsure(path.join(ws.cwd, 'b13', 'handoff-2.png'), makeSizedPng(100, 80, [0x10, 0xb9, 0x81]));
  const transient = path.join(ws.cwd, 'b13', 'transient-ready.png');
  try { fs.unlinkSync(transient); } catch { /* ignore */ }

  const m1 = writeFileEnsure(path.join(ws.cwd, 'b13', 'manual-1.png'), makeSizedPng(90, 70, [0x93, 0x33, 0xea]));
  const m2 = writeFileEnsure(path.join(ws.cwd, 'b13', 'manual-2.png'), makeSizedPng(90, 70, [0xd9, 0x77, 0x06]));

  const sess1 = srv.seedSession(ws, {
    title: 'T14灯箱交接与瞬态恢复会话1',
    turns: [{ q: '初始化', a: 'T14_S1_INIT' }],
  });
  const sess2 = srv.seedSession(ws, {
    title: 'T14手动关闭灯箱不重弹会话2',
    turns: [{ q: '初始化', a: 'T14_S2_INIT' }],
  });

  // 场景①：h1/h2 流式期已落盘，transient 在流式期先缺失(404)，在放行定稿前一刻真实写盘
  srv.writeScript('t14-handoff-open', [
    { toolCall: { id: 'toolu_t14_1', name: 'Write', input: { file_path: h1, content: '(png)' }, result: `Wrote ${h1}` } },
    { toolCall: { id: 'toolu_t14_2', name: 'Write', input: { file_path: h2, content: '(png)' }, result: `Wrote ${h2}` } },
    { toolCall: { id: 'toolu_t14_3', name: 'Write', input: { file_path: transient, content: '(png)' }, result: `Wrote ${transient}` } },
    { touchFile: 't14-s1-ready.flag' },
    { waitFile: 't14-s1-release.flag', timeoutMs: 25_000 },
    { writePng: { path: transient, width: 100, height: 80, rgb: [0xdb, 0x27, 0x77] } },
    { sayStream: { chunks: ['流式即将结束，', 'T14_S1_FINAL_HANDOFF_OK'], intervalMs: 60 } },
  ]);

  // 场景②：流式期打开灯箱并手动关闭后，等待历史落盘接管
  srv.writeScript('t14-manual-close', [
    { toolCall: { id: 'toolu_t14_m1', name: 'Write', input: { file_path: m1, content: '(png)' }, result: `Wrote ${m1}` } },
    { toolCall: { id: 'toolu_t14_m2', name: 'Write', input: { file_path: m2, content: '(png)' }, result: `Wrote ${m2}` } },
    { touchFile: 't14-s2-ready.flag' },
    { waitFile: 't14-s2-release.flag', timeoutMs: 25_000 },
    { sayStream: { chunks: ['即将落盘交接，', 'T14_S2_MANUAL_CLOSE_DONE'], intervalMs: 60 } },
  ]);

  try {
    await bootApp(page, srv.base);
    await openSessionByTitle(page, sess1.title, { workspaceName: ws.name, waitText: 'T14_S1_INIT' });

    const box = chatTextarea(page);
    await box.fill('执行交接与瞬态恢复测试 R361B_SCRIPT:t14-handoff-open');
    await box.press('Enter');

    expect(await waitFor(() => srv.hasCtl('t14-s1-ready.flag'), 15_000), '场景①假 CLI 须停在流式期').toBeTruthy();
    await expect.poll(async () => (await inspectCollapsedThumbStrip(page)).thumbs.filter((t) => t.decoded).length, {
      timeout: 12_000,
      message: '流式期 2 张已就绪图须在折叠行末缩略条呈现',
    }).toBeGreaterThanOrEqual(2);

    // 点缩略图打开灯箱并在整个定稿交接期间高频采样监测不闪退、不破图
    const stripBefore = await inspectCollapsedThumbStrip(page);
    await page.mouse.click(stripBefore.thumbs[0].cx, stripBefore.thumbs[0].cy);
    const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
    await expect(dialog, '流式期点击缩略图须打开全屏灯箱').toBeVisible({ timeout: 8_000 });
    await waitImgDecoded(dialog.locator('img').first(), 'T14交接前灯箱图');

    await page.evaluate(() => {
      window.__t14Drops = 0;
      window.__t14Broken = 0;
      window.__t14Monitor = setInterval(() => {
        const d = document.querySelector('[role="dialog"][aria-modal="true"]');
        if (!d) { window.__t14Drops += 1; return; }
        const img = d.querySelector('img');
        if (img && img.complete && img.naturalWidth === 0) window.__t14Broken += 1;
      }, 30);
    });

    // 放行回合完成：transient.png 写盘并经历本地定稿 -> 历史落盘接管
    srv.touchCtl('t14-s1-release.flag');
    await expect(page.getByText('T14_S1_FINAL_HANDOFF_OK').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(900);

    const monitorRes = await page.evaluate(() => {
      clearInterval(window.__t14Monitor);
      return { drops: window.__t14Drops, broken: window.__t14Broken };
    });
    expect(monitorRes.drops, `定稿交接至历史终态期间灯箱严禁闪退消失（检测到消失 ${monitorRes.drops} 次）`).toBe(0);
    expect(monitorRes.broken, `定稿交接期间灯箱图片严禁破图（检测到破图 ${monitorRes.broken} 次）`).toBe(0);
    await expect(dialog, '交接完成后灯箱仍须保持稳定打开').toBeVisible();
    await waitImgDecoded(dialog.locator('img').first(), 'T14交接后灯箱图');

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 6_000 });

    // 验证终态画廊完整展示全部 3 张图（含流式期瞬态失败的 transient-ready.png 自动重探恢复！）
    const gallery = page.getByTestId('chat-inline-media-gallery').first();
    await expect(gallery, '回合结束后底部终态画廊须正式出现').toBeVisible({ timeout: 12_000 });
    const gCards = gallery.getByTestId('inline-media-image');
    await expect(gCards, '流式期短暂 404 的 transient-ready.png 在回合定稿后须自动重探恢复，画廊共 3 张').toHaveCount(3, { timeout: 15_000 });
    for (let i = 0; i < 3; i += 1) {
      await waitImgDecoded(gCards.nth(i).locator('img').first(), `T14终态画廊图${i + 1}`);
    }

    // 上下去重：全部 3 张已提升至终态画廊，折叠工作行末缩略条自动隐藏（零同屏上下重复）
    await expect.poll(async () => (await inspectCollapsedThumbStrip(page)).thumbs.length, {
      timeout: 8_000,
      message: '已提升至底部终态画廊的图片须从折叠工作行末缩略条自动扣除隐藏',
    }).toBe(0);

    // ---- 场景②：在本地定稿副本上手动关闭灯箱后等待落盘历史接管，灯箱保持关闭绝不自动重弹 ----
    // 给历史消息接口注入 500ms 延迟以稳定拉开本地定稿副本与落盘历史接管的窗口
    const historyRoute = /\/api\/sessions\/[^/]+\/messages/;
    await page.route(historyRoute, async (route) => {
      await new Promise((r) => setTimeout(r, 500));
      await route.continue();
    });
    await openSessionByTitle(page, sess2.title, { workspaceName: ws.name, waitText: 'T14_S2_INIT' });

    const box2 = chatTextarea(page);
    await box2.fill('执行手动关闭不重弹测试 R361B_SCRIPT:t14-manual-close');
    await box2.press('Enter');

    expect(await waitFor(() => srv.hasCtl('t14-s2-ready.flag'), 15_000), '场景②假 CLI 须停在流式期').toBeTruthy();
    await expect.poll(async () => (await inspectCollapsedThumbStrip(page)).thumbs.filter((t) => t.decoded).length, {
      timeout: 12_000,
    }).toBe(2);

    const s2Strip = await inspectCollapsedThumbStrip(page);
    await page.mouse.click(s2Strip.thumbs[0].cx, s2Strip.thumbs[0].cy);
    await expect(dialog, '场景②须打开全屏灯箱').toBeVisible({ timeout: 8_000 });

    // 先放行回合进入定稿，在定稿文本刚出现时手动 Esc 关闭灯箱，再观察落盘历史接管过程
    srv.touchCtl('t14-s2-release.flag');
    await expect(page.getByText('T14_S2_MANUAL_CLOSE_DONE').first()).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('Escape');
    await expect(dialog, '手动按 Esc 须关闭灯箱').toBeHidden({ timeout: 6_000 });

    await page.evaluate(() => {
      window.__t14Reopened = 0;
      window.__t14ReopenTimer = setInterval(() => {
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) window.__t14Reopened += 1;
      }, 30);
    });
    await page.waitForTimeout(1200);
    const reopened = await page.evaluate(() => {
      clearInterval(window.__t14ReopenTimer);
      return window.__t14Reopened;
    });
    expect(reopened, '手动关闭灯箱后在历史落盘接管期间严禁自动重新弹出').toBe(0);
    await expect(dialog).toBeHidden();
    await page.unroute(historyRoute);
  } finally {
    srv.touchCtl('t14-s1-release.flag');
    srv.touchCtl('t14-s2-release.flag');
  }
});

test('T15 [B14] 连续多回合首帧强隔离零残影，第 2 轮流式期绝不串显第 1 轮画廊/缩略图或污染第 1 轮灯箱', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const t1a = writeFileEnsure(path.join(ws.cwd, 'b14', 'turn1-a.png'), makeSizedPng(100, 80, [0x25, 0x63, 0xeb]));
  const t1b = writeFileEnsure(path.join(ws.cwd, 'b14', 'turn1-b.png'), makeSizedPng(100, 80, [0x10, 0xb9, 0x81]));

  const sess = srv.seedSession(ws, {
    title: 'T15连续多回合首帧隔离会话',
    turns: [
      {
        q: '第 1 轮生成两张图',
        tools: [
          { id: 'toolu_t15_1a', name: 'Write', input: { file_path: t1a, content: '(png)' }, result: `Wrote ${t1a}` },
          { id: 'toolu_t15_1b', name: 'Write', input: { file_path: t1b, content: '(png)' }, result: `Wrote ${t1b}` },
        ],
        a: 'T15_TURN1_DONE 第 1 轮两张图已完成。',
      },
    ],
  });

  srv.writeScript('t15-turn2-thinking', [
    { thinking: 'T15_TURN2_THINKING_ONLY 正在分析第 2 轮纯文本问题，未生成任何图片。' },
    { touchFile: 't15-turn2-started.flag' },
    { waitFile: 't15-turn2-release.flag', timeoutMs: 25_000 },
    { say: 'T15_TURN2_PURE_TEXT_DONE 本轮无任何图片产物。' },
  ]);

  try {
    await bootApp(page, srv.base);
    await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T15_TURN1_DONE' });

    // 前置确认：第 1 轮终态画廊精准 2 张图
    const galleries = page.getByTestId('chat-inline-media-gallery');
    await expect(galleries, '第 1 轮须有 1 个终态画廊').toHaveCount(1, { timeout: 12_000 });
    await expect(galleries.first().getByTestId('inline-media-image')).toHaveCount(2, { timeout: 12_000 });

    // 启动首帧残影监测：发送第 2 轮瞬间开始高频观测画廊总数不得 > 1、行末缩略图总数不得 > 0
    await page.evaluate(() => {
      window.__t15MaxGalleries = 0;
      window.__t15MaxStripImgs = 0;
      window.__t15Timer = setInterval(() => {
        const g = document.querySelectorAll('[data-testid="chat-inline-media-gallery"]').length;
        if (g > window.__t15MaxGalleries) window.__t15MaxGalleries = g;
        const stripImgs = [...document.querySelectorAll('main img')].filter((img) => {
          if (img.closest('[data-testid="chat-inline-media-gallery"], [data-testid="inline-media-image"], [role="dialog"], .markdown-content')) return false;
          const r = img.getBoundingClientRect();
          return r.width > 0 && r.height >= 16 && r.height <= 34;
        }).length;
        if (stripImgs > window.__t15MaxStripImgs) window.__t15MaxStripImgs = stripImgs;
      }, 25);
    });

    const box = chatTextarea(page);
    await box.fill('第 2 轮纯文本问题 R361B_SCRIPT:t15-turn2-thinking');
    await box.press('Enter');

    expect(await waitFor(() => srv.hasCtl('t15-turn2-started.flag'), 15_000), '第 2 轮须进入流式思考期').toBeTruthy();
    await page.waitForTimeout(500);

    const ghostStats = await page.evaluate(() => {
      clearInterval(window.__t15Timer);
      return { maxGalleries: window.__t15MaxGalleries, maxStripImgs: window.__t15MaxStripImgs };
    });
    expect(ghostStats.maxGalleries, '第 2 轮首帧起严禁串显第 1 轮画廊（全页画廊数须始终 <= 1）').toBeLessThanOrEqual(1);
    expect(ghostStats.maxStripImgs, '第 2 轮流式期未产出新图时严禁串显第 1 轮行末缩略图残影').toBe(0);

    // 此时点开第 1 轮灯箱：仅包含第 1 轮的 2 张图（1 / 2），不串入第 2 轮状态
    await galleries.first().getByTestId('inline-media-image').first().locator('img').first().click();
    const dialog = page.locator('[role="dialog"][aria-modal="true"]').first();
    await expect(dialog).toBeVisible({ timeout: 8_000 });
    await expect(dialog, '打开第 1 轮灯箱须严格显示 1 / 2，不串入第 2 轮').toContainText(/1\s*\/\s*2/);
    await page.keyboard.press('Escape');

    srv.touchCtl('t15-turn2-release.flag');
    await expect(page.getByText('T15_TURN2_PURE_TEXT_DONE').first()).toBeVisible({ timeout: 15_000 });
    await expect(galleries, '第 2 轮纯文本结束后全页画廊总数仍精准为 1').toHaveCount(1);
  } finally {
    srv.touchCtl('t15-turn2-release.flag');
  }
});
