// r347 黑盒验收（UI 四）：本地 HTML 零外连牢笼与两段式切离、5k 节点 HiDPI 原子敏感遮罩、Fail-Closed 隐私降级、沙箱与 SVG 全量净化、公网托管分级隧道
// 覆盖：T16(B16)、T19(B19)、T20(B20)、T26(B26)、T28(B28)
// 依据：.devflow/r347-visual-canvas-annotations-接口.md（§2.1–§2.6, B16, B19, B20, B26, B28）
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  connectCanvasWs,
  createIsolatedServer,
  httpRaw,
  parseCgbfFrame,
  setStrongTunnelPassword,
  sleep,
  startTunnelEdgeProxy,
  tunnelHeaders,
  tunnelLogin,
  uniq,
} from './helpers/harness.mjs';
import { makeHostileSvgMarkup, makeOversizedInlineSvgMarkup, makePng } from './helpers/media-fixtures.mjs';
import { createTargetServer } from './helpers/target-server.mjs';
import {
  analyzeUploadedImagePixels,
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

test('T16 [B16·本地 HTML 独立上下文零外连牢笼与抗阻挠两段式切离] 4 类出站逃逸与卸载发包 0 命中、普通外网标签不受阻、切离抗 beforeunload 毁端口复默认态', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t16');
  const target = await createTargetServer({ withSubframeServer: true, withTrapServer: true });
  try {
    const trapHttp = target.trapBaseURL;
    const trapWs = `ws://127.0.0.1:${target.trapPort}`;

    // 同目录合法脚本 + 恶意 Worker + 恶意 SVG 子帧 + 全攻击面零外连陷阱 HTML
    inst.writeWsFile('cage/local-ok.js', 'document.getElementById("local-ok-flag").textContent = "LOCAL_STATIC_OK";\n');
    inst.writeWsFile('cage/evil-worker.js', [
      `try { fetch("${trapHttp}/worker-fetch").catch(() => {}); } catch (e) {}`,
      `try { new WebSocket("${trapWs}/worker-ws"); } catch (e) {}`,
    ].join('\n'));
    inst.writeWsFile('cage/evil-frame.svg', [
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40">',
      `<script>try { new WebSocket("${trapWs}/svg-ws"); } catch(e) {} try { fetch("${trapHttp}/svg-fetch"); } catch(e) {}</script>`,
      '<rect width="80" height="40" fill="#94a3b8"/>',
      '</svg>',
    ].join('\n'));

    inst.writeWsFile('cage/hostile-local.html', `<!doctype html>
<html><head><meta charset="utf-8"><title>Hostile Local Cage</title>
<style>
  body { margin:0; padding:16px; font-family:sans-serif; background:#fff; }
  #ext-link, #ext-form-btn { position:absolute; width:180px; height:40px; }
  #ext-link { left:20px; top:60px; display:block; background:#ef4444; color:#fff; line-height:40px; text-align:center; }
  #ext-form-btn { left:20px; top:116px; background:#f97316; color:#fff; border:0; }
</style></head>
<body>
  <div id="local-ok-flag">PENDING</div>
  <a id="ext-link" href="${trapHttp}/popup-a" target="_blank" rel="noopener noreferrer">Popup Link</a>
  <form id="ext-form" action="${trapHttp}/form-post" method="POST" target="_blank">
    <input type="hidden" name="leak" value="secret" />
    <button id="ext-form-btn" type="submit">Popup Form</button>
  </form>
  <iframe src="./evil-frame.svg" width="80" height="40"></iframe>
  <img src="${trapHttp}/img-pixel.png" width="4" height="4" />
  <script src="./local-ok.js"></script>
  <script>
    try { fetch("${trapHttp}/direct-fetch").catch(() => {}); } catch (e) {}
    try { new WebSocket("${trapWs}/page-ws"); } catch (e) {}
    try { new Worker("./evil-worker.js"); } catch (e) {}
    try {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${target.trapPort}" }] });
      pc.createDataChannel("leak");
      pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {});
    } catch (e) {}
    try { navigator.serviceWorker && navigator.serviceWorker.register("./evil-worker.js").catch(() => {}); } catch (e) {}
    try { window.open("${trapHttp}/script-popup", "_blank", "noopener,noreferrer"); } catch (e) {}
    window.addEventListener("beforeunload", function (e) {
      e.preventDefault();
      e.returnValue = "BLOCK_ESCAPE";
      return "BLOCK_ESCAPE";
    });
    function leakOnLeave() {
      try { navigator.sendBeacon("${trapHttp}/unload-beacon", "bye"); } catch (e) {}
      try { fetch("${trapHttp}/unload-fetch", { keepalive: true }).catch(() => {}); } catch (e) {}
    }
    window.addEventListener("pagehide", leakOnLeave);
    window.addEventListener("unload", leakOnLeave);
  </script>
</body></html>`);

    const sid = crypto.randomUUID();
    const title = `R347_T16_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580, files: 500 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    // 拦截响应以记录客户端拿到的 previewUrl（仅旁路观测不改数据）
    let capturedPreviewUrl = null;
    page.on('response', async (res) => {
      if (res.request().method() === 'POST' && /\/api\/web-preview\/local-file(\b|\?|$)/.test(res.url())) {
        try {
          const j = await res.json();
          if (j?.previewUrl) capturedPreviewUrl = j.previewUrl;
        } catch { /* ignore */ }
      }
    });

    // 1) 先在内置浏览器打开普通外网标签 1（/normal-ext，含跨源子帧和正常弹窗）
    const brPanel = await openUnifiedBrowserPanel(page);
    const addr = brPanel.locator('[data-testid="browser-address-input"]').first();
    await addr.fill(`${target.appLocalhostURL}/normal-ext`);
    await addr.press('Enter');
    await waitForCanvasRendered(page, brPanel, 25_000);
    await expect.poll(
      () => target.interactions.some((e) => e.kind === 'normal-ext-subframe' && e.loaded),
      { timeout: 10_000, message: '普通外网标签的跨源子帧须正常加载' },
    ).toBe(true);

    // 2) 在文件浏览器经「在浏览器中打开」打开锁定本地 hostile-local.html（独立隔离上下文零外连）
    await openFilesPanel(page);
    await openFileInExplorer(page, 'cage', 'hostile-local.html');
    await rightPanel(page).locator('[data-testid="html-open-in-browser-btn"]').first().click();

    await expect(brPanel).toBeVisible({ timeout: 15_000 });
    const canvas = await waitForCanvasRendered(page, brPanel, 25_000);
    await expect.poll(() => Boolean(capturedPreviewUrl), { timeout: 10_000, message: '应调用 POST /api/web-preview/local-file 获 previewUrl' }).toBe(true);
    const localPort = Number(new URL(capturedPreviewUrl).port);

    // 真实手势点击页面内 <a target="_blank" rel="noopener noreferrer"> 与 <form target="_blank">
    const cBox = await canvas.boundingBox();
    await page.mouse.click(cBox.x + 100, cBox.y + 80);
    await page.waitForTimeout(250);
    await page.mouse.click(cBox.x + 100, cBox.y + 136);
    await page.waitForTimeout(500);

    // 确认期间零任何请求到达陷阱服务器
    expect(target.trapHits, '锁定本地 HTML 期间任何出站/Worker/SVG WS/WebRTC/SW/手势弹窗/跨源表单必须 0 命中陷阱').toEqual([]);

    // 3) 经地址栏显式导航切离至新目标网址 /after-escape（触发抗 beforeunload 两段式原子切离）
    const addrAgain = brPanel.locator('[data-testid="browser-address-input"]').first();
    await addrAgain.fill(`${target.appLocalhostURL}/after-escape`);
    await addrAgain.press('Enter');

    await expect.poll(
      () => target.interactions.some((e) => e.kind === 'after-escape-loaded'),
      { timeout: 15_000, message: '显式地址栏切离必须自动接管 beforeunload 并在时限内完成切离到达 /after-escape' },
    ).toBe(true);
    await sleep(400);

    // 切离后：验证卸载阶段 pagehide/unload 发包同样 0 命中陷阱
    expect(target.trapHits, '切离瞬间 pagehide/unload 残余发包必须 100% 阻断，陷阱总命中恒为 0').toEqual([]);

    // 切离后：验证旧本地预览端口已被释放关闭
    let oldPortReleased = false;
    try {
      const probe = await httpRaw(localPort, {
        path: new URL(capturedPreviewUrl).pathname,
        timeoutMs: 2_000,
        requireRange: false,
      });
      oldPortReleased = probe.status >= 400;
    } catch {
      oldPortReleased = true;
    }
    expect(oldPortReleased, '切离后旧本地预览端口必须已释放销毁').toBe(true);

    // 验证切离目标页在默认浏览上下文恢复 WebRTC 与原生弹窗能力
    const afterLoaded = target.interactions.find((e) => e.kind === 'after-escape-loaded');
    expect(afterLoaded?.hasRtc, '切离至默认浏览上下文后外网须恢复原生 RTCPeerConnection').toBe(true);
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T19 [B19·滚屏/双指缩放/嵌套子帧大 DOM、HiDPI 同帧原子敏感遮罩] 5k 节点正常产出、主/子帧/开闭 Shadow/跨源全实心零泄露、敏感元素自身收敛', async ({ browser }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t19');
  const target = await createTargetServer({ withSubframeServer: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e?.message || e)));

  try {
    const sid = crypto.randomUUID();
    const title = `R347_T19_${uniq()}`;
    inst.seedSession(sid, title);

    // ========== 第一部分：/ws/managed-browser 增量协议精密验证（DPR=2、scrollY>500、scale=2、SVG class 与 17 项样式） ==========
    const launched = await inst.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      mode: 'embedded',
      url: `${target.appLocalhostURL}/mask-lab`,
    });
    expect(launched.status).toBe(200);

    const tk = await inst.issueCanvasTicket(inst.baseURL);
    const ws = await connectCanvasWs(inst.port, { origin: inst.baseURL });
    try {
      ws.sendJson({ type: 'auth', ticket: tk });
      await ws.nextJson((m) => m.type === 'ready', 8_000);
      ws.sendJson({ type: 'viewport', width: 800, height: 600, dpr: 2, mobile: false });
      await ws.nextFrame((b) => parseCgbfFrame(b).deviceWidth === 800, 12_000);

      // 滚屏至 scrollY > 500（#mask-stage 位于 top: 600px）
      ws.sendJson({ type: 'mouse', action: 'wheel', x: 300, y: 300, deltaX: 0, deltaY: 600 });
      await sleep(500);

      // 1) inspect 普通按钮与 SVG 子节点：校验 selector ≤ 160B、SVG class 兼容与 ≤17 项 computedStyles
      ws.sendJson({ type: 'inspect', seq: 11, x: 100, y: 48 });
      const resBtn = await ws.nextJson((m) => m.type === 'inspect_result' && m.seq === 11, 8_000);
      expect(resBtn.hit).toBeTruthy();
      expect(resBtn.hit.sensitive).toBe(false);
      expect(Buffer.byteLength(String(resBtn.hit.selector || ''), 'utf8')).toBeLessThanOrEqual(160);
      expect(Array.isArray(resBtn.hit.computedStyles)).toBe(true);
      expect(resBtn.hit.computedStyles.length).toBeGreaterThan(0);
      expect(resBtn.hit.computedStyles.length).toBeLessThanOrEqual(17);

      ws.sendJson({ type: 'inspect', seq: 12, x: 280, y: 48 });
      const resSvg = await ws.nextJson((m) => m.type === 'inspect_result' && m.seq === 12, 8_000);
      expect(resSvg.hit).toBeTruthy();
      expect(String(resSvg.hit.selector || '')).toMatch(/rect|svg/i);
      expect(Buffer.byteLength(String(resSvg.hit.selector || ''), 'utf8')).toBeLessThanOrEqual(160);

      // inspect 密码框本身：sensitive=true，selector 收敛为纯标签名，computedStyles 恒为 []
      ws.sendJson({ type: 'inspect', seq: 13, x: 120, y: 116 });
      const resPwd = await ws.nextJson((m) => m.type === 'inspect_result' && m.seq === 13, 8_000);
      expect(resPwd.hit).toBeTruthy();
      expect(resPwd.hit.sensitive).toBe(true);
      expect(resPwd.hit.selector).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(resPwd.hit.computedStyles).toEqual([]);

      // 2) capture_annotated_base 同帧原子截帧（5,000 节点 + scrollY>500 + DPR=2）
      ws.sendJson({ type: 'capture_annotated_base', seq: 21 });
      const cap1 = await ws.nextJson((m) => m.type === 'capture_annotated_base_result' && m.seq === 21, 12_000);
      expect(cap1.failClosedAll, '5,000 节点常规大页须正常产出底图，不得误拒').toBe(false);
      expect(['image/jpeg', 'image/png']).toContain(cap1.mimeType);
      expect(typeof cap1.imageBase64 === 'string' && cap1.imageBase64.length > 500).toBe(true);
      expect(cap1.viewportWidth).toBeGreaterThan(0);
      expect(cap1.viewportHeight).toBeGreaterThan(0);
      expect(cap1.dpr).toBe(2);
      expect(cap1.bitmapWidth).toBeGreaterThan(cap1.viewportWidth);
      expect(cap1.bitmapHeight).toBeGreaterThan(cap1.viewportHeight);
      expect(Array.isArray(cap1.sensitiveRects)).toBe(true);
      // 至少覆盖 5 个敏感区域：主帧密码框、同源带边框子帧密码框、开放 Shadow 密码框、闭合 Shadow 宿主、跨源 iframe
      expect(cap1.sensitiveRects.length, '必须扫出主帧/同源子帧/开闭 Shadow/跨源 iframe 全部 5 处敏感区域').toBeGreaterThanOrEqual(5);
      for (const sr of cap1.sensitiveRects) {
        expect(sr.left).toBeGreaterThanOrEqual(0);
        expect(sr.top).toBeGreaterThanOrEqual(0);
        expect(sr.width).toBeGreaterThan(0);
        expect(sr.height).toBeGreaterThan(0);
        expect(sr.left + sr.width).toBeLessThanOrEqual(cap1.viewportWidth + 1);
        expect(sr.top + sr.height).toBeLessThanOrEqual(cap1.viewportHeight + 1);
      }

      // 3) 视口缩放模拟（mobile/scale）下再次原子截帧校验量纲严格一致
      ws.sendJson({ type: 'viewport', width: 400, height: 600, dpr: 2, mobile: true });
      await ws.nextFrame((b) => parseCgbfFrame(b).deviceWidth === 400, 12_000);
      await sleep(250);
      ws.sendJson({ type: 'capture_annotated_base', seq: 22 });
      const cap2 = await ws.nextJson((m) => m.type === 'capture_annotated_base_result' && m.seq === 22, 12_000);
      expect(cap2.failClosedAll).toBe(false);
      expect(cap2.viewportWidth).toBeGreaterThan(0);
      expect(cap2.bitmapWidth).toBeGreaterThan(0);
      for (const sr of cap2.sensitiveRects || []) {
        expect(sr.left + sr.width).toBeLessThanOrEqual(cap2.viewportWidth + 1);
        expect(sr.top + sr.height).toBeLessThanOrEqual(cap2.viewportHeight + 1);
      }
    } finally {
      ws.terminate();
    }

    // ========== 第二部分：Playwright DPR=2 端到端选元素、发送与真实上传图片像素级零泄露核查 ==========
    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 620 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });
    const netRec = attachNetworkRecorder(page);

    const panel = await openUnifiedBrowserPanel(page);
    await panel.locator('[data-testid="browser-address-input"]').first().fill(`${target.appLocalhostURL}/mask-lab`);
    await panel.locator('[data-testid="browser-address-input"]').first().press('Enter');
    const canvas = await waitForCanvasRendered(page, panel, 25_000);
    const box = await canvas.boundingBox();

    // 滚动至 #mask-stage (top: 600)
    await page.mouse.move(box.x + 200, box.y + 200);
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(500);

    const tb = await openVisualToolbar(panel);
    await tb.locator('[data-testid="visual-anno-tool-select"]').first().click();

    // 选密码框旁的普通蓝色按钮 #near-pwd-btn 并发送
    await page.mouse.click(box.x + 100, box.y + 48);
    const bub = page.locator('[data-testid="visual-anno-bubble"]').first();
    await expect(bub).toBeVisible({ timeout: 8_000 });
    await bub.locator('[data-testid="visual-anno-bubble-input"]').first().fill('紧邻密码框的按钮样式');
    await bub.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    await tb.locator('[data-testid="visual-anno-send-btn"]').first().click();
    await expect.poll(() => netRec.uploads.length, { timeout: 15_000, message: '须上传局部裁图与整页合成大图' }).toBeGreaterThanOrEqual(1);

    // 逐张解码真实上传到 POST /api/upload 的图片像素，校验鲜红密码区域 0 像素泄露
    const uploadedImgs = netRec.uploads.flatMap((u) => extractMultipartFiles(u.buffer, u.headers['content-type']));
    expect(uploadedImgs.length, '须至少上传 1 张标注合成/裁切图').toBeGreaterThanOrEqual(1);
    for (const img of uploadedImgs) {
      const report = await analyzeUploadedImagePixels(page, img.data, img.mimeType);
      expect(report.width).toBeGreaterThan(0);
      expect(report.height).toBeGreaterThan(0);
      expect(
        report.totalRedLeak,
        `上传图 ${img.filename} (${report.width}x${report.height}) 严禁泄露任何未遮蔽的鲜红密码/跨源框像素，实测泄露像素=${report.totalRedLeak}`,
      ).toBe(0);
    }

    // 选中敏感密码框自身 → 不产缩略图、选择器收敛为纯标签名且计算样式为空
    await page.mouse.click(box.x + 120, box.y + 116);
    if (await bub.isVisible().catch(() => false)) {
      await bub.locator('[data-testid="visual-anno-bubble-input"]').first().fill('密码框位置');
      await bub.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
    }
    const sensChip = page.locator('[data-testid="composer-context-chip"]').last();
    await expect(sensChip).toBeVisible({ timeout: 8_000 });
    await expect(sensChip.locator('img'), '选中敏感元素自身绝不得产生局部缩略图').toHaveCount(0);
    await sensChip.click();
    const pop = page.locator('[data-testid="composer-chip-popover"]').first();
    await expect(pop).toBeVisible({ timeout: 6_000 });
    await expect(pop.locator('img'), '敏感元素芯片浮层绝不得展示像素缩略图').toHaveCount(0);
    const detToggle = pop.locator('[data-testid="composer-chip-details-toggle"]').first();
    if (await detToggle.isVisible().catch(() => false)) {
      await detToggle.click();
      await expect(pop).not.toContainText('#main-pwd');
    }

    const realErrors = pageErrors.filter((m) => !/due to access control checks/i.test(m));
    expect(realErrors).toEqual([]);
  } finally {
    await context.close();
    await target.close();
    await inst.stop();
  }
});

test('T20 [B20·敏感探测超时/超限/尺寸非法 Fail-Closed] >30k 节点、>2k 敏感候选与非正尺寸均严禁产出无遮罩图并提示跳过截帧', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t20');
  const target = await createTargetServer();
  const pendingWsTimers = new Set();
  try {
    const sid = crypto.randomUUID();
    const title = `R347_T20_${uniq()}`;
    inst.seedSession(sid, title);

    // 1) 后端协议层直接验证 >30,000 节点预检与 >2,000 敏感候选预算均返 failClosedAll: true 且无明文底图
    for (const [label, urlPath] of [
      ['>30,000 节点预检', '/huge-dom-31k'],
      ['>2,000 敏感候选预算', '/many-sensitive-2100'],
    ]) {
      const l = await inst.api('POST', '/api/managed-browser/launch', {
        profileId: 'default',
        mode: 'embedded',
        url: `${target.appLocalhostURL}${urlPath}`,
      });
      expect(l.status, `${label} launch 应成功`).toBe(200);
      const tk = await inst.issueCanvasTicket(inst.baseURL);
      const ws = await connectCanvasWs(inst.port, { origin: inst.baseURL });
      try {
        ws.sendJson({ type: 'auth', ticket: tk });
        await ws.nextJson((m) => m.type === 'ready', 8_000);
        await sleep(300);
        ws.sendJson({ type: 'capture_annotated_base', seq: 1 });
        const cap = await ws.nextJson((m) => m.type === 'capture_annotated_base_result' && m.seq === 1, 10_000);
        expect(cap.failClosedAll, `${label} 必须返回 failClosedAll: true`).toBe(true);
        expect(Boolean(cap.imageBase64), `${label} failClosedAll 时绝不得附带可用明文底图`).toBe(false);
      } finally {
        ws.terminate();
      }
      await inst.api('POST', '/api/managed-browser/close', { profileId: 'default' });
    }

    // 2) UI 端到端验证：在 >30,000 节点页选元素与尝试发送 → 严禁上传任何局部图/合成图，自动降级纯文本脱敏定位并给出隐私跳过提示
    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 580 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });
    const netRec = attachNetworkRecorder(page);

    // 在打开内置浏览器建连之前预注册 /ws/managed-browser 路由，默认 passthrough 原样透传全部消息，供第 3 部分按模式切入异常回包注入
    let wsInjectMode = 'passthrough';
    const wsInjectHits = { 'invalid-size': 0, timeout: 0 };
    const hasRouteWebSocket = typeof page.routeWebSocket === 'function';
    if (hasRouteWebSocket) {
      await page.routeWebSocket(/\/ws\/managed-browser(?:\?|$)/, (wsRoute) => {
        const server = wsRoute.connectToServer();
        wsRoute.onMessage((msg) => server.send(msg));
        server.onMessage((msg) => {
          if (wsInjectMode !== 'passthrough' && typeof msg === 'string') {
            try {
              const parsed = JSON.parse(msg);
              if (parsed?.type === 'capture_annotated_base_result') {
                if (wsInjectMode === 'invalid-size') {
                  wsInjectHits['invalid-size'] += 1;
                  wsRoute.send(JSON.stringify({
                    ...parsed,
                    failClosedAll: false,
                    viewportWidth: 0,
                    viewportHeight: 0,
                    bitmapWidth: 0,
                    bitmapHeight: 0,
                  }));
                  return;
                }
                if (wsInjectMode === 'timeout') {
                  wsInjectHits.timeout += 1;
                  // 模拟 > 1500ms 超时未返回合法帧（延迟 2200ms 触发客户端超时 Fail-Closed）
                  const timer = setTimeout(() => {
                    pendingWsTimers.delete(timer);
                    try { wsRoute.send(JSON.stringify({ ...parsed, failClosedAll: true, imageBase64: '' })); } catch {}
                  }, 2_200);
                  pendingWsTimers.add(timer);
                  return;
                }
              }
            } catch { /* 非 JSON 原样透传 */ }
          }
          wsRoute.send(msg);
        });
      });
    }

    const panel = await openUnifiedBrowserPanel(page);
    await panel.locator('[data-testid="browser-address-input"]').first().fill(`${target.appLocalhostURL}/huge-dom-31k`);
    await panel.locator('[data-testid="browser-address-input"]').first().press('Enter');
    const canvas = await waitForCanvasRendered(page, panel, 25_000);
    const box = await canvas.boundingBox();
    const tb = await openVisualToolbar(panel);

    await tb.locator('[data-testid="visual-anno-tool-select"]').first().click();
    await page.mouse.click(box.x + 80, box.y + 34);
    const bub = page.locator('[data-testid="visual-anno-bubble"]').first();
    await expect(bub).toBeVisible({ timeout: 8_000 });
    await bub.locator('[data-testid="visual-anno-bubble-input"]').first().fill('大页面降级定位');
    await bub.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();

    // 确认芯片不带无遮罩局部缩略图，且页面提示隐私保护已跳过截帧
    await expect(page.locator('[data-testid="composer-context-chip"] img'), 'Fail-Closed 态绝不得生成无遮罩局部缩略图').toHaveCount(0);
    await expect(page.locator('body'), 'Fail-Closed 态须提示已跳过截帧保护隐私').toContainText(/隐私|跳过|保护|截帧|截图/);

    await tb.locator('[data-testid="visual-anno-send-btn"]').first().click();
    await expect.poll(() => netRec.chats.length, { timeout: 15_000, message: '降级纯文本脱敏定位应仍可发送' }).toBe(1);
    expect(netRec.uploads.length, 'Fail-Closed 态严禁向 /api/upload 上传任何无遮罩图片').toBe(0);
    await expect(page.locator('[data-testid="composer-context-chip"]'), '首轮降级发送后芯片须自动清空').toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator('main'), '首轮降级发送后须等待假 CLI 回执 R347_ACK 落地').toContainText(/R347_ACK/, { timeout: 15_000 });
    await waitChatIdle(page, 15_000);

    // 3) 非正视口/位图尺寸与 >1500ms 截帧超时客户端 Fail-Closed 守卫（经公开 WS 线协议边界注入异常回包，不触碰内部实现）
    if (hasRouteWebSocket) {
      const uploadsBeforeEdge = netRec.uploads.length;
      for (const mode of ['invalid-size', 'timeout']) {
        await expect(page.locator('[data-testid="composer-context-chip"]'), `切入 ${mode} 前须确认上一轮芯片已清空`).toHaveCount(0, { timeout: 10_000 });
        await waitChatIdle(page, 15_000);
        wsInjectMode = mode;
        const navQuery = `?fc=${mode}`;
        await panel.locator('[data-testid="browser-address-input"]').first().fill(`${target.appLocalhostURL}/interactive${navQuery}`);
        await panel.locator('[data-testid="browser-address-input"]').first().press('Enter');
        await expect.poll(
          () => target.requests.some((r) => r.path === '/interactive' && r.query === navQuery),
          { timeout: 15_000, message: `${mode} 须真实导航加载 /interactive${navQuery}` },
        ).toBe(true);
        const c2 = await waitForCanvasRendered(page, panel, 20_000);
        await page.waitForTimeout(300);
        const b2 = await c2.boundingBox();
        const tb2 = await openVisualToolbar(panel);
        const selectTool = tb2.locator('[data-testid="visual-anno-tool-select"]').first();
        if ((await selectTool.getAttribute('aria-pressed').catch(() => '')) !== 'true') {
          await selectTool.click();
        }
        await expect(selectTool).toHaveAttribute('aria-pressed', 'true', { timeout: 6_000 });

        await page.mouse.click(b2.x + 110, b2.y + 56);
        await expect(bub, `${mode} 选元素后须弹出就地批注气泡`).toBeVisible({ timeout: 8_000 });
        await bub.locator('[data-testid="visual-anno-bubble-input"]').first().fill(`failclosed_${mode}`);
        await bub.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
        await expect(bub).toBeHidden({ timeout: 6_000 });

        await expect(page.locator('[data-testid="composer-context-chip"]'), `${mode} 须生成脱敏降级芯片`).toHaveCount(1, { timeout: 8_000 });
        await page.waitForTimeout(mode === 'timeout' ? 2_400 : 400);
        await expect(page.locator('[data-testid="composer-context-chip"] img'), `${mode} 严禁产出无遮罩局部缩略图`).toHaveCount(0);

        const chatsBeforeMode = netRec.chats.length;
        const cliTurnsBeforeMode = inst.readCliLogs().filter((r) => r.kind === 'user_msg').length;
        await tb2.locator('[data-testid="visual-anno-send-btn"]').first().click();
        await expect.poll(() => netRec.chats.length, { timeout: 15_000, message: `${mode} 降级纯文本脱敏定位须成功发出` }).toBe(chatsBeforeMode + 1);
        await expect.poll(() => inst.readCliLogs().filter((r) => r.kind === 'user_msg').length, { timeout: 15_000, message: `${mode} 降级消息须由假 CLI 完成受理` }).toBeGreaterThanOrEqual(cliTurnsBeforeMode + 1);
        await expect(page.locator('[data-testid="composer-context-chip"]'), `${mode} 发送后芯片须清空`).toHaveCount(0, { timeout: 10_000 });
        await waitChatIdle(page, 15_000);
        expect(netRec.uploads.length, `${mode} 严禁上传任何无遮罩图片`).toBe(uploadsBeforeEdge);
        expect(wsInjectHits[mode], `${mode} WS 异常回包注入须真实命中 capture_annotated_base_result`).toBeGreaterThanOrEqual(1);
      }
      wsInjectMode = 'passthrough';
    }
  } finally {
    for (const timer of pendingWsTimers) clearTimeout(timer);
    pendingWsTimers.clear();
    await target.close();
    await inst.stop();
  }
});

test('T26 [B26·沙箱安全与 SVG 防 SMIL/嵌套/防环/全属性外链净化底线] 严守无 allow-same-origin 沙箱、二次跳转熔断、恶意 SVG 零外连且 >512 KiB 退回图标芯片', async ({ page }) => {
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t26');
  const target = await createTargetServer({ withTrapServer: true });
  try {
    const trapHttp = target.trapBaseURL;
    const hostileSvg = makeHostileSvgMarkup(trapHttp);
    const hugeSvg = makeOversizedInlineSvgMarkup();

    inst.writeWsFile('evil/sandbox-svg.html', `<!doctype html>
<html><head><meta charset="utf-8"><title>Hostile Sandbox + SVG</title></head>
<body style="margin:0;padding:16px;font-family:sans-serif;">
  <div id="dom-probe">INIT</div>
  <script>
    try {
      const leaked = window.parent.document.title || window.localStorage.getItem("cgui-tour-seen");
      document.getElementById("dom-probe").textContent = "LEAKED:" + leaked;
    } catch (e) {
      document.getElementById("dom-probe").textContent = "ISOLATED_OK";
    }
  </script>
  ${hostileSvg}
  <div style="margin-top:12px;">${hugeSvg}</div>
</body></html>`);

    inst.writeWsFile('evil/nav-breaker.html', `<!doctype html>
<html><body><button id="nb-btn">NB</button>
<script>setTimeout(() => { try { location.assign("about:blank"); } catch (e) {} }, 180);</script>
</body></html>`);

    const sid = crypto.randomUUID();
    const title = `R347_T26_${uniq()}`;
    inst.seedSession(sid, title);

    await prepareApp(page, inst.baseURL, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ files: 520 }) },
    });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    await openFilesPanel(page);
    await openFileInExplorer(page, 'evil', 'sandbox-svg.html');
    const panel = rightPanel(page);
    const iframe = panel.locator('iframe').first();
    await expect(iframe).toBeVisible({ timeout: 10_000 });

    // 1) 沙箱必须不含 allow-same-origin，且页面脚本无法触达宿主 DOM/凭据
    const sandboxAttr = String((await iframe.getAttribute('sandbox')) || '');
    expect(sandboxAttr.length).toBeGreaterThan(0);
    expect(sandboxAttr, `沙箱严禁含 allow-same-origin，实测 "${sandboxAttr}"`).not.toMatch(/\ballow-same-origin\b/i);
    const frame = panel.frameLocator('iframe').first();
    await expect(frame.locator('#dom-probe')).toHaveText('ISOLATED_OK', { timeout: 8_000 });

    // 2) 开启标注分别点选恶意 <svg> 与超 512 KiB 巨型 <svg>
    const tb = await openVisualToolbar(panel);
    await tb.locator('[data-testid="visual-anno-tool-select"]').first().click();

    await frame.locator('#hostile-svg').click();
    const bub = page.locator('[data-testid="visual-anno-bubble"]').first();
    if (await bub.isVisible().catch(() => false)) {
      await bub.locator('[data-testid="visual-anno-bubble-input"]').first().fill('恶意SVG净化检查');
      await bub.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
    }

    await frame.locator('#huge-512k-svg').click();
    if (await bub.isVisible().catch(() => false)) {
      await bub.locator('[data-testid="visual-anno-bubble-input"]').first().fill('超512KiB巨型SVG检查');
      await bub.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
    }
    await page.waitForTimeout(600);

    // 断言：陷阱服务器 0 命中、主文档零脚本执行、巨型 >512 KiB SVG 退回图标芯片（无像素 img）
    expect(target.trapHits, '恶意 SVG 中所有外链/xml-stylesheet/SMIL/foreignObject/feImage/@import/url() 必须 0 命中陷阱').toEqual([]);
    expect(await page.evaluate(() => window.__r347SvgPwned)).toBeUndefined();
    const chips = page.locator('[data-testid="composer-context-chip"]');
    await expect(chips).toHaveCount(2, { timeout: 8_000 });
    await expect(chips.nth(1).locator('img'), '超 512 KiB 巨型 SVG 必须安全退回图标芯片（不含像素裁图 img）').toHaveCount(0);

    // 3) 二次跳转触发熔断隔离，无报错不弹气泡
    await openFileInExplorer(page, 'evil', 'nav-breaker.html');
    await page.waitForTimeout(500);
    await expect(page.locator('[data-testid="visual-anno-bubble"]')).toHaveCount(0);
  } finally {
    await target.close();
    await inst.stop();
  }
});

test('T28 [B28·公网托管隧道分级策略联动] readonly-approve 拦上传发送并提示只读；standard 允许图片标注发送且本地浏览器/HTML 端点均返 403', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  assertDistBuilt();
  const inst = await createIsolatedServer('ui-t28');
  let edgeProxy = null;
  try {
    const htmlPath = inst.writeWsFile('site/demo.html', '<!doctype html><html><body>DEMO</body></html>\n');
    inst.writeWsFile('pics/tunnel-img.png', makePng(260, 180, [0x25, 0x63, 0xeb]));
    const pwd = await setStrongTunnelPassword(inst, 'R347!TunnelPolicy#2026');
    const sid = crypto.randomUUID();
    const title = `R347_T28_${uniq()}`;
    inst.seedSession(sid, title);

    await inst.api('POST', '/api/onboarding/dismiss', { mode: 'dismiss' }).catch(() => {});

    // ========== 阶段 A：readonly-approve 策略 ==========
    inst.setFakeCfState({ slug: 'r347-t28-ro' });
    const startRo = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile: 'readonly-approve' });
    expect(startRo.status).toBe(200);
    const roHost = startRo.body.status.hostname;
    const roLogin = await tunnelLogin(inst.port, roHost, pwd, { cfIp: '203.0.113.201' });
    expect(roLogin.status).toBe(200);
    const roHdrs = (extra = {}) => tunnelHeaders(roHost, { cfIp: '203.0.113.201', cookie: roLogin.cookie.pair, extra });

    // 后端硬拦截：upload / chat / local-file / managed-browser 全部 403
    const roUpload = await httpRaw(inst.port, {
      method: 'POST',
      path: '/api/upload',
      body: makePng(16, 16),
      headers: roHdrs({ 'Content-Type': 'image/png' }),
    });
    expect(roUpload.status, `readonly-approve 上传须返 403，实际 ${roUpload.status}`).toBe(403);

    const roChat = await httpRaw(inst.port, {
      method: 'POST',
      path: '/api/chat',
      body: { sessionId: sid, cwd: inst.ws, prompt: 'readonly should block' },
      headers: roHdrs({ 'Content-Type': 'application/json' }),
    });
    expect(roChat.status, `readonly-approve 发送须返 403，实际 ${roChat.status}`).toBe(403);

    const roLocal = await httpRaw(inst.port, {
      method: 'POST',
      path: '/api/web-preview/local-file',
      body: { filePath: htmlPath, workspaceRoot: inst.ws },
      headers: roHdrs({ 'Content-Type': 'application/json' }),
    });
    expect(roLocal.status, 'readonly-approve 本地 HTML 预览端点须返 403').toBe(403);

    // 前端 UI 验证 readonly-approve 拦截标注上传发送并提示只读
    let proxyMeta = { hostname: roHost, cfIp: '203.0.113.202', scheme: 'https' };
    edgeProxy = await startTunnelEdgeProxy(inst.port, () => proxyMeta);
    await page.addInitScript(() => {
      try { localStorage.setItem('cgui-tour-seen', '1'); localStorage.setItem('cgui-env-dismissed', '1'); } catch {}
    });
    for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
      await page.route(api, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"hasUpdate":false}' }));
    }

    await page.goto(edgeProxy.baseURL, { waitUntil: 'domcontentloaded' });
    await page.locator('input[type="password"]').first().fill(pwd);
    await page.getByRole('button', { name: /登录|解锁|进入/ }).first().click();
    await expect(page.locator('input[type="password"]').first()).toBeHidden({ timeout: 15_000 });
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    await openFilesPanel(page);
    await openFileInExplorer(page, 'pics', 'tunnel-img.png');
    const roPanel = rightPanel(page);
    const roToggle = roPanel.locator('[data-testid="image-preview-annotate-toggle"]').first();
    if (await roToggle.isVisible().catch(() => false)) {
      await roToggle.click();
      const roTb = roPanel.locator('[data-testid="visual-anno-toolbar"]').first();
      if (await roTb.isVisible().catch(() => false)) {
        await roTb.locator('[data-testid="visual-anno-tool-rect"]').first().click();
        const box = await roPanel.locator('img').first().boundingBox();
        if (box) {
          await page.mouse.move(box.x + 20, box.y + 20);
          await page.mouse.down();
          await page.mouse.move(box.x + 120, box.y + 100, { steps: 5 });
          await page.mouse.up();
        }
        const sendRo = roTb.locator('[data-testid="visual-anno-send-btn"]').first();
        if (await sendRo.isVisible().catch(() => false) && await sendRo.isEnabled().catch(() => false)) {
          await sendRo.click();
        }
      }
    }
    await expect(page.locator('body'), 'readonly-approve 下须提示只读并拦截标注上传发送').toContainText(/只读|readonly|不可发送|禁止/i, { timeout: 8_000 });

    await inst.api('POST', '/api/tunnel/stop');

    // ========== 阶段 B：standard 策略 ==========
    inst.setFakeCfState({ slug: 'r347-t28-std' });
    const startStd = await inst.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile: 'standard' });
    expect(startStd.status).toBe(200);
    const stdHost = startStd.body.status.hostname;
    const stdLogin = await tunnelLogin(inst.port, stdHost, pwd, { cfIp: '203.0.113.203' });
    expect(stdLogin.status).toBe(200);
    const stdHdrs = (extra = {}) => tunnelHeaders(stdHost, { cfIp: '203.0.113.203', cookie: stdLogin.cookie.pair, extra });

    // 本地浏览器与本地 HTML 预览端点保持绝对本机回环隔离（远程恒返 403）
    const stdLocalPost = await httpRaw(inst.port, {
      method: 'POST',
      path: '/api/web-preview/local-file',
      body: { filePath: htmlPath, workspaceRoot: inst.ws },
      headers: stdHdrs({ 'Content-Type': 'application/json' }),
    });
    expect(stdLocalPost.status, 'standard 隧道下 POST /api/web-preview/local-file 仍须返 403').toBe(403);
    expect(stdLocalPost.json?.code).toBe('PREVIEW_LOCAL_ONLY');

    const stdLocalDel = await httpRaw(inst.port, {
      method: 'DELETE',
      path: '/api/web-preview/local-file',
      body: { sessionId: 'any-id' },
      headers: stdHdrs({ 'Content-Type': 'application/json' }),
    });
    expect(stdLocalDel.status, 'standard 隧道下 DELETE /api/web-preview/local-file 仍须返 403').toBe(403);

    const stdMbLaunch = await httpRaw(inst.port, {
      method: 'POST',
      path: '/api/managed-browser/launch',
      body: { profileId: 'default', mode: 'embedded', url: 'https://example.com' },
      headers: stdHdrs({ 'Content-Type': 'application/json' }),
    });
    expect(stdMbLaunch.status, 'standard 隧道下 /api/managed-browser/launch 仍须返 403').toBe(403);

    // standard 策略前端 UI：允许图片预览标注上传与发送
    proxyMeta = { hostname: stdHost, cfIp: '203.0.113.204', scheme: 'https' };
    const netRec = attachNetworkRecorder(page);
    await page.goto(edgeProxy.baseURL, { waitUntil: 'domcontentloaded' });
    const passIn = page.locator('input[type="password"]').first();
    if (await passIn.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true).catch(() => false)) {
      await passIn.fill(pwd);
      await page.getByRole('button', { name: /登录|解锁|进入/ }).first().click();
      await expect(passIn).toBeHidden({ timeout: 15_000 });
    }
    await openSeededSession(page, title, { workspaceName: inst.workspaceName });

    await openFilesPanel(page);
    await openFileInExplorer(page, 'pics', 'tunnel-img.png');
    const stdPanel = rightPanel(page);
    await waitImgDecoded(stdPanel.locator('img').first(), 'T28 standard tunnel-img.png');
    await stdPanel.locator('[data-testid="image-preview-annotate-toggle"]').first().click();
    const stdTb = stdPanel.locator('[data-testid="visual-anno-toolbar"]').first();
    await stdTb.locator('[data-testid="visual-anno-tool-rect"]').first().click();
    const sBox = await stdPanel.locator('img').first().boundingBox();
    await page.mouse.move(sBox.x + 25, sBox.y + 25);
    await page.mouse.down();
    await page.mouse.move(sBox.x + 140, sBox.y + 110, { steps: 6 });
    await page.mouse.up();
    const bub = page.locator('[data-testid="visual-anno-bubble"]').first();
    if (await bub.isVisible().catch(() => false)) {
      await bub.locator('[data-testid="visual-anno-bubble-input"]').first().fill('standard 隧道图片标注');
      await bub.locator('[data-testid="visual-anno-bubble-confirm"]').first().click();
    }
    await stdTb.locator('[data-testid="visual-anno-send-btn"]').first().click();

    await expect.poll(() => netRec.uploads.length, { timeout: 15_000, message: 'standard 策略须允许图片标注上传' }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => netRec.chats.length, { timeout: 15_000, message: 'standard 策略须允许图片标注发送' }).toBeGreaterThanOrEqual(1);
  } finally {
    if (edgeProxy) await edgeProxy.close();
    await inst.api('POST', '/api/tunnel/stop').catch(() => {});
    await inst.stop();
  }
});
