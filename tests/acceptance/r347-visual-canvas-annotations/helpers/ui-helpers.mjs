// r347 Playwright UI 纯黑盒公共助手（零内部模块导入，仅经公开页面 DOM/ARIA/data-testid/HTTP 驱动）
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { WORKTREE } from './harness.mjs';

export const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');
export const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

export function assertDistBuilt() {
  expect(
    fs.existsSync(DIST_INDEX),
    `前端静态产物不存在 (${DIST_INDEX})，请经 run.sh 或 cd client && npx vite build 构建`,
  ).toBe(true);
}

/** 统一扩展测试夹具：仅过滤 WebKit 二次导航取消噪声 /due to access control checks/i，其余真实异常一律判败。 */
export const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const unhandled = [];
    const nativeDialogs = [];

    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });

    await page.addInitScript(() => {
      window.__r347Unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        window.__r347Unhandled.push(String(ev.reason || 'unhandledrejection'));
      });
    });

    await use(page);

    try {
      const list = await page.evaluate(() => window.__r347Unhandled || []);
      unhandled.push(...list);
    } catch { /* ignore */ }

    const realPageErrors = pageErrors.filter((m) => !/due to access control checks/i.test(m));
    const realUnhandled = unhandled.filter((m) => !/due to access control checks/i.test(m));
    expect(nativeDialogs, '严禁弹出浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(realPageErrors, '页面运行期间不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(realUnhandled, '页面运行期间不得出现未处理 Promise 拒绝').toEqual([]);
  },
});

export { expect };

export async function dismissKnownOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后', '稍后配置', '知道了', '以后再说']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(100);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

export async function prepareApp(page, baseURL, { seedStorage = {} } = {}) {
  await page.request.post(`${baseURL}/api/onboarding/dismiss`, {
    data: { mode: 'dismiss' },
  }).catch(() => {});

  await page.addInitScript((entries) => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
      if (!sessionStorage.getItem('__r347_seed_applied')) {
        sessionStorage.setItem('__r347_seed_applied', '1');
        for (const [k, v] of Object.entries(entries || {})) {
          if (v === null || v === undefined) localStorage.removeItem(k);
          else localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
        }
      }
    } catch { /* ignore */ }
  }, seedStorage);

  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }

  await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="panel-dock"], [data-testid="collapsed-tools-btn"], [data-cgui="topbar"], [data-cgui="topbar-mobile"]').first(),
    '应用首屏须完成挂载',
  ).toBeVisible({ timeout: 25_000 });
  await dismissKnownOverlays(page);
}

async function openMobileSidebarDrawerIfNeeded(page) {
  const drawer = page.locator('aside.mobile-drawer').first();
  if (await drawer.isVisible().catch(() => false)) {
    return true;
  }
  const menuBtn = page.locator('button[aria-label="打开会话列表菜单"]').first();
  if (await menuBtn.isVisible().catch(() => false)) {
    await menuBtn.click();
    await expect(drawer, '点击会话列表菜单后须展开移动端抽屉').toBeVisible({ timeout: 8_000 });
    await page.waitForTimeout(150);
    return true;
  }
  return false;
}

export async function openSeededSession(page, sessionTitle, { workspaceName = 'r347-project' } = {}) {
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sessionTitle }).first();
  const drawer = page.locator('aside.mobile-drawer').first();
  let openedMobileDrawer = false;
  if (!(await targetRow.isVisible().catch(() => false))) {
    const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first();
    if (!(await projRow.isVisible().catch(() => false))) {
      openedMobileDrawer = await openMobileSidebarDrawerIfNeeded(page);
    }
    if ((openedMobileDrawer || (await drawer.isVisible().catch(() => false))) && !(await projRow.isVisible().catch(() => false))) {
      const wsNavBtn = drawer.getByRole('button', { name: '会话与工作区' }).first();
      if (await wsNavBtn.isVisible().catch(() => false)) {
        await wsNavBtn.click();
        await page.waitForTimeout(200);
      }
    }
    if (!(await targetRow.isVisible().catch(() => false))) {
      await expect(projRow, `侧栏须展示工作区 ${workspaceName}`).toBeVisible({ timeout: 20_000 });
      if ((await projRow.getAttribute('aria-expanded').catch(() => '')) !== 'true') {
        await projRow.click();
        await page.waitForTimeout(150);
      }
    }
  }
  await expect(targetRow, `侧栏须展示会话「${sessionTitle}」`).toBeVisible({ timeout: 20_000 });
  await targetRow.click();
  await expect(composerBox(page), '进入会话后主输入框须可见').toBeVisible({ timeout: 15_000 });
  if (openedMobileDrawer) {
    // 移动端选中会话后等待抽屉收起动画落稳，避免后续立即打开文件面板时误判抽屉仍展开
    await drawer.waitFor({ state: 'hidden', timeout: 1_000 }).catch(() => {});
  }
  await dismissKnownOverlays(page);
}

/** 等待当前对话流式回合彻底结束（主回合停止按钮不可见），避免下一轮发送误走排队接口。 */
export async function waitChatIdle(page, timeout = 15_000) {
  await expect.poll(
    () => page.locator('[data-cgui="stop-btn"]:visible, button[title="停止生成"]:visible').count(),
    { timeout, message: '须等待上一轮流式输出彻底结束（停止按钮不可见）回到空闲态' },
  ).toBe(0);
}

export function composerBox(page) {
  return page.locator('[data-cgui="chat-input"] textarea, [data-cgui="composer"] textarea, [data-cgui="home-input"] textarea, main textarea').last();
}

export function rightPanel(page) {
  return page.locator('[data-testid="right-panel-shell"]').first();
}

export async function expandExtraPanelsIfCollapsed(page) {
  const expandBtn = page.locator(
    '[data-cgui="panel-dock"] button[title*="展开或收起其余工具"], [data-cgui="panel-dock"] button:has-text("展开其余工具"), [data-testid="quick-panels-more"]',
  ).first();
  if (await expandBtn.isVisible().catch(() => false)) {
    const expanded = String((await expandBtn.getAttribute('aria-expanded')) || '');
    const text = String((await expandBtn.innerText().catch(() => '')) || '');
    if (expanded === 'false' || text.includes('展开其余工具') || text.includes('更多')) {
      await expandBtn.click();
      await page.waitForTimeout(150);
    }
  }
}

export async function openUnifiedBrowserPanel(page) {
  const existing = page.locator('[data-testid="managed-browser-panel"]').first();
  if (await existing.isVisible().catch(() => false)) return existing;

  const dock = page.locator('[data-cgui="panel-dock"]').first();
  if (await dock.isVisible().catch(() => false)) {
    const findBrowserBtn = () => dock.locator('button')
      .filter({ hasText: /浏览器/ })
      .filter({ hasNotText: /文件浏览器/ })
      .first();
    if (!(await findBrowserBtn().isVisible().catch(() => false))) {
      await expandExtraPanelsIfCollapsed(page);
    }
    const btn = findBrowserBtn();
    await expect(btn, '右侧面板坞须有唯一的「浏览器」入口按钮').toBeVisible({ timeout: 10_000 });
    await btn.click();
  } else {
    await page.locator('[data-testid="collapsed-tools-btn"]').first().click();
    const item = page.locator('[data-testid="collapsed-tools-menu"]')
      .locator('[role="menuitem"], button')
      .filter({ hasText: /浏览器/ })
      .filter({ hasNotText: /文件浏览器/ })
      .first();
    await expect(item).toBeVisible({ timeout: 8_000 });
    await item.click();
  }
  const panel = page.locator('[data-testid="managed-browser-panel"]').first();
  await expect(panel, '须渲染 [data-testid="managed-browser-panel"]').toBeVisible({ timeout: 12_000 });
  return panel;
}

export async function waitForCanvasRendered(page, panel, timeoutMs = 25_000) {
  const canvas = panel.locator('[data-testid="mb-live-canvas"]').first();
  await expect(canvas, '受管内嵌画布须渲染 [data-testid="mb-live-canvas"]').toBeVisible({ timeout: timeoutMs });
  await expect.poll(async () => {
    return canvas.evaluate((el) => {
      if (!el || el.width < 100 || el.height < 100) return false;
      const ctx = el.getContext('2d');
      if (!ctx) return el.width >= 100 && el.height >= 100;
      const sample = ctx.getImageData(0, 0, Math.min(el.width, 200), Math.min(el.height, 200)).data;
      let nonZeroAlpha = 0;
      for (let i = 3; i < sample.length; i += 4) {
        if (sample[i] > 0) nonZeroAlpha += 1;
      }
      return nonZeroAlpha > 100;
    });
  }, { timeout: timeoutMs, message: '实时画布须收到非空白绘制画面帧' }).toBe(true);
  return canvas;
}

export async function openFilesPanel(page) {
  const fbBtn = page.locator('[data-testid="panel-nav-files"], [data-testid="quick-panel-files"], button[title^="文件浏览器"]').first()
    .or(page.getByRole('button', { name: /^文件浏览器|^文件$/ }).first());
  const drawer = page.locator('aside.mobile-drawer').first();
  let targetBtn = fbBtn;
  if (!(await fbBtn.isVisible().catch(() => false))) {
    await openMobileSidebarDrawerIfNeeded(page);
    if (await drawer.isVisible().catch(() => false)) {
      const drawerFbBtn = drawer.getByRole('button', { name: /^文件浏览器|^文件$/ }).first();
      if (!(await drawerFbBtn.isVisible().catch(() => false))) {
        const backBtn = drawer.getByRole('button', { name: /返回/ }).first();
        if (await backBtn.isVisible().catch(() => false)) {
          await backBtn.click();
          await expect(drawerFbBtn, '移动端抽屉点「返回」后须回到一级菜单并显示「文件浏览器」').toBeVisible({ timeout: 8_000 });
        }
      }
      targetBtn = drawerFbBtn;
    }
  }
  await expect(targetBtn, '须可见「文件浏览器」入口').toBeVisible({ timeout: 15_000 });
  const pressed = await targetBtn.getAttribute('aria-pressed');
  const shell = rightPanel(page);
  if (pressed !== 'true' || !(await shell.isVisible().catch(() => false))) {
    await targetBtn.click();
    await page.waitForTimeout(200);
  }
  await expect(shell, '右侧文件面板须展开可见').toBeVisible({ timeout: 10_000 });
  return shell;
}

export async function openFileInExplorer(page, folderName, fileName) {
  const panel = rightPanel(page);
  const fileNode = panel.getByText(fileName, { exact: true }).first();
  if (!(await fileNode.isVisible().catch(() => false))) {
    const backBtn = panel.getByRole('button', { name: /返回|文件列表|关闭预览/ }).first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
      await page.waitForTimeout(150);
    }
  }
  if (folderName && !(await fileNode.isVisible().catch(() => false))) {
    const folder = panel.getByText(folderName, { exact: true }).first();
    await expect(folder, `文件树须显示目录 ${folderName}`).toBeVisible({ timeout: 10_000 });
    await folder.click();
    await page.waitForTimeout(150);
  }
  await expect(fileNode, `文件树须显示目标文件 ${fileName}`).toBeVisible({ timeout: 10_000 });
  await fileNode.click();
  await page.waitForTimeout(250);
  return panel;
}

export async function openDiffPanel(page) {
  await expandExtraPanelsIfCollapsed(page);
  const btn = page.locator('[data-testid="panel-nav-changes"], [data-testid="quick-panel-changes"], button[title*="改动"], button[title*="变更"], button[title*="Diff"]').first()
    .or(page.locator('[data-cgui="panel-dock"] button').filter({ hasText: /改动|变更|审查|Diff/i }).first());
  await expect(btn, '右侧面板坞须提供文件改动/Diff 入口').toBeVisible({ timeout: 10_000 });
  await btn.click();
  await page.waitForTimeout(250);
  await expect(rightPanel(page)).toBeVisible({ timeout: 10_000 });
  return rightPanel(page);
}

export async function openTerminalPanel(page) {
  await expandExtraPanelsIfCollapsed(page);
  const btn = page.locator('[data-testid="panel-nav-terminal"], [data-testid="quick-panel-terminal"], button[title*="终端"]').first()
    .or(page.locator('[data-cgui="panel-dock"] button').filter({ hasText: /终端/ }).first());
  await expect(btn, '右侧面板坞须提供「终端」入口').toBeVisible({ timeout: 10_000 });
  await btn.click();
  await page.waitForTimeout(300);
  await expect(rightPanel(page)).toBeVisible({ timeout: 10_000 });
  return rightPanel(page);
}

/** 打开视觉标注悬浮工具条（兼容浏览器顶栏标注开关、图片预览标注开关或已展开态）。 */
export async function openVisualToolbar(scope) {
  const toolbar = scope.locator('[data-testid="visual-anno-toolbar"]').first();
  if (await toolbar.isVisible().catch(() => false)) return toolbar;

  const toggle = scope.locator(
    '[data-testid="image-preview-annotate-toggle"], [data-testid="browser-annotation-toggle"], [data-testid="html-preview-annotate-toggle"]',
  ).first()
    .or(scope.getByRole('button', { name: /^标注$|标注元素|画布标注/ }).first());
  await expect(toggle, '当前预览视图须可见标注开关按钮').toBeVisible({ timeout: 10_000 });
  await toggle.click();
  await expect(toolbar, '打开标注后须显示 [data-testid="visual-anno-toolbar"]').toBeVisible({ timeout: 8_000 });
  return toolbar;
}

/** 派发 IME 组字态键盘事件（isComposing: true / keyCode: 229）。 */
export async function dispatchImeKey(locator, key) {
  await locator.evaluate((el, k) => {
    const ev = new KeyboardEvent('keydown', { key: k, isComposing: true, bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { value: 229 });
    el.dispatchEvent(ev);
  }, key);
}

/** 划选元素内指定子串或全部文本。 */
export async function selectTextInElement(el, subtext = null) {
  await el.evaluate((node, target) => {
    const sel = window.getSelection();
    sel.removeAllRanges();
    const range = document.createRange();
    if (!target) {
      range.selectNodeContents(node);
    } else {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let found = false;
      while (walker.nextNode()) {
        const tn = walker.currentNode;
        const pos = (tn.nodeValue || '').indexOf(target);
        if (pos >= 0) {
          range.setStart(tn, pos);
          range.setEnd(tn, pos + target.length);
          found = true;
          break;
        }
      }
      if (!found) range.selectNodeContents(node);
    }
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  }, subtext);
}

/** 无侵入旁路记录 POST /api/upload 与 POST /api/chat 真实网络请求（零 mock）。 */
export function attachNetworkRecorder(page) {
  const uploads = [];
  const chats = [];
  const localFileCalls = [];

  page.on('request', (req) => {
    const url = req.url();
    const method = req.method();
    if (method === 'POST' && /\/api\/upload(?:\?|$)/.test(url)) {
      const buf = req.postDataBuffer();
      uploads.push({
        url,
        headers: req.headers(),
        size: buf ? buf.length : 0,
        buffer: buf || Buffer.alloc(0),
        at: Date.now(),
      });
    } else if (method === 'POST' && /\/api\/chat(?:\?|$)/.test(url)) {
      let json = null;
      try { json = req.postDataJSON(); } catch { /* ignore */ }
      chats.push({
        url,
        raw: req.postData() || '',
        json,
        at: Date.now(),
      });
    } else if (/\/api\/web-preview\/local-file(?:\?|$)/.test(url)) {
      let json = null;
      try { json = req.postDataJSON(); } catch { /* ignore */ }
      localFileCalls.push({ method, url, json, at: Date.now() });
    }
  });

  return { uploads, chats, localFileCalls };
}

/** 从 multipart/form-data 原始请求体解析出上传的文件二进制块（供像素级遮罩核查）。 */
export function extractMultipartFiles(buffer, contentTypeHeader = '') {
  const m = String(contentTypeHeader || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m || !Buffer.isBuffer(buffer) || buffer.length === 0) return [];
  const boundary = `--${m[1] || m[2]}`;
  const bBuf = Buffer.from(boundary, 'latin1');
  const sepBuf = Buffer.from('\r\n\r\n', 'latin1');
  const files = [];

  let offset = buffer.indexOf(bBuf);
  while (offset >= 0) {
    const partStart = offset + bBuf.length;
    if (buffer.subarray(partStart, partStart + 2).toString('latin1') === '--') break;
    const next = buffer.indexOf(bBuf, partStart);
    if (next < 0) break;
    const part = buffer.subarray(partStart + 2, next - 2); // 去掉首尾 \r\n
    const hEnd = part.indexOf(sepBuf);
    if (hEnd >= 0) {
      const head = part.subarray(0, hEnd).toString('utf8');
      const body = part.subarray(hEnd + 4);
      const fnMatch = head.match(/filename="([^"]+)"/i);
      const ctMatch = head.match(/content-type:\s*([^\r\n;]+)/i);
      if (fnMatch) {
        files.push({
          filename: fnMatch[1],
          mimeType: (ctMatch ? ctMatch[1] : '').trim().toLowerCase(),
          data: body,
        });
      }
    }
    offset = next;
  }
  return files;
}

/**
 * 在浏览器内解码上传图片（PNG/JPEG），检测：
 *   1) 图片宽高与像素分布；
 *   2) 整张图或指定坐标区域内是否存在鲜红敏感泄露像素（R > 200, G < 50, B < 50）；
 *   3) 遮蔽区域是否呈现 100% 不透明实心纯色覆盖。
 */
export async function analyzeUploadedImagePixels(page, imgBuffer, mimeType = 'image/png', sampleBoxes = []) {
  const b64 = imgBuffer.toString('base64');
  return page.evaluate(async ({ b64Data, mime, boxes }) => {
    const bin = atob(b64Data);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
    const blob = new Blob([arr], { type: mime || 'image/png' });
    const bmp = await createImageBitmap(blob);
    const cvs = document.createElement('canvas');
    cvs.width = bmp.width;
    cvs.height = bmp.height;
    const ctx = cvs.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const full = ctx.getImageData(0, 0, cvs.width, cvs.height).data;
    let totalRedLeak = 0;
    for (let i = 0; i < full.length; i += 4) {
      if (full[i] > 200 && full[i + 1] < 50 && full[i + 2] < 50 && full[i + 3] > 128) {
        totalRedLeak += 1;
      }
    }
    const boxReports = (boxes || []).map((b) => {
      const x0 = Math.max(0, Math.floor(b.left));
      const y0 = Math.max(0, Math.floor(b.top));
      const w = Math.max(1, Math.min(cvs.width - x0, Math.floor(b.width)));
      const h = Math.max(1, Math.min(cvs.height - y0, Math.floor(b.height)));
      const region = ctx.getImageData(x0, y0, w, h).data;
      let redLeak = 0;
      let transparentCount = 0;
      const r0 = region[0]; const g0 = region[1]; const b0 = region[2];
      let maxDeltaFromCenter = 0;
      for (let i = 0; i < region.length; i += 4) {
        const r = region[i]; const g = region[i + 1]; const bl = region[i + 2]; const a = region[i + 3];
        if (a < 250) transparentCount += 1;
        if (r > 200 && g < 50 && bl < 50) redLeak += 1;
        const delta = Math.max(Math.abs(r - r0), Math.abs(g - g0), Math.abs(bl - b0));
        if (delta > maxDeltaFromCenter) maxDeltaFromCenter = delta;
      }
      return {
        label: b.label || '',
        rect: { x0, y0, w, h },
        redLeak,
        transparentCount,
        maxDeltaFromCenter,
      };
    });
    bmp.close?.();
    return { width: cvs.width, height: cvs.height, totalRedLeak, boxReports };
  }, { b64Data: b64, mime: mimeType, boxes: sampleBoxes });
}

/** 校验图片元素完整加载且非破图。 */
export async function waitImgDecoded(imgLocator, label = 'image', timeout = 12_000) {
  await expect(imgLocator, `${label} 须可见`).toBeVisible({ timeout });
  await expect.poll(
    () => imgLocator.evaluate((el) => Boolean(el && el.complete && el.naturalWidth > 0)),
    { timeout, message: `${label} 须成功解码且 naturalWidth > 0` },
  ).toBe(true);
}
