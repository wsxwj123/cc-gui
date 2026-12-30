// r361b-inline-media-overhaul 纯黑盒 Playwright UI 助手（零内部源码导入、零私有 testid 假设）
import { test as base, expect } from '@playwright/test';
import { PROTECTED_PORTS } from './harness.mjs';

const WEBKIT_NAV_ABORT_NOISE = /due to access control checks/i;
const expectedConsoleAllowMap = new WeakMap();

export function allowExpectedConsoleError(page, pattern) {
  let list = expectedConsoleAllowMap.get(page);
  if (!list) {
    list = [];
    expectedConsoleAllowMap.set(page, list);
  }
  list.push(pattern);
}

export function urlMatchesPath(url, pathname) {
  const escaped = pathname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}(?:\\?|$)`).test(String(url || ''));
}

export const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const consoleErrors = [];
    const unhandledRejections = [];
    const nativeDialogs = [];
    const protectedHits = [];
    const unexpectedExternal = [];

    page.on('pageerror', (err) => {
      const msg = String((err && err.message) || err);
      if (WEBKIT_NAV_ABORT_NOISE.test(msg)) return;
      pageErrors.push(msg);
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (WEBKIT_NAV_ABORT_NOISE.test(text)) return;
      const allowed = expectedConsoleAllowMap.get(page) || [];
      if (allowed.some((re) => re.test(text))) return;
      consoleErrors.push(text);
    });
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });
    page.on('request', (req) => {
      const url = req.url();
      if (!/^https?:\/\//i.test(url)) return;
      try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase();
        const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
        if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
          if (PROTECTED_PORTS.has(port)) protectedHits.push(`${req.method()} ${url}`);
          return;
        }
        unexpectedExternal.push(`${req.method()} ${url}`);
      } catch { /* ignore */ }
    });

    await page.addInitScript(() => {
      window.__r361bUnhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r361bUnhandled.push(msg);
      });
    });

    await use(page);

    try {
      const rej = await page.evaluate(() => window.__r361bUnhandled || []);
      unhandledRejections.push(...rej);
    } catch { /* page closed */ }

    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(pageErrors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandledRejections, '页面不得出现未处理 Promise 拒绝').toEqual([]);
    expect(protectedHits, '严禁触碰受保护本地端口（含 6677）').toEqual([]);
    expect(unexpectedExternal, '验收期间严禁发起任何外网请求（含恶意 SVG 外联）').toEqual([]);
    expect(consoleErrors, '页面不得出现未预期控制台报错').toEqual([]);
  },
});

export { expect };

let bootSeq = 0;

export async function bootApp(page, baseURL, { cleanStorage = true, skipDismissApi = false } = {}) {
  if (!skipDismissApi) {
    await fetch(`${baseURL}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dismiss' }),
      signal: AbortSignal.timeout(4_000),
    }).catch(() => {});
  }

  for (const api of ['/api/version-check', '/api/claude-version-check', '/api/claude-update/status']) {
    await page.route((u) => urlMatchesPath(u.toString(), api), (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true, status: 'idle', running: false, log: [] }),
    }));
  }

  bootSeq += 1;
  const seedTag = `__r361b_seed_${bootSeq}_${Date.now()}`;
  await page.addInitScript(({ clean, tag }) => {
    try {
      if (!sessionStorage.getItem(tag)) {
        sessionStorage.setItem(tag, '1');
        if (clean) localStorage.clear();
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-guide-done', '1');
        localStorage.setItem('cgui_guide_tour_done', '1');
        localStorage.setItem('cgui-onboarding-dismissed', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
      }
    } catch { /* ignore */ }
  }, { clean: cleanStorage, tag: seedTag });

  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], [data-testid="home-focus-shell"], [data-cgui="project-row"]').first(),
    '应用首屏须完成挂载',
  ).toBeVisible({ timeout: 20_000 });
}

export async function ensureProjectExpanded(page, workspaceName) {
  const projRow = workspaceName
    ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
    : page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, `侧栏须展示工作区 ${workspaceName || ''}`).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) === 'false') {
    await projRow.click();
    await page.waitForTimeout(120);
  }
  return projRow;
}

export async function openSessionByTitle(page, titleText, { workspaceName = null, waitText = null } = {}) {
  await ensureProjectExpanded(page, workspaceName);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();
  await expect(row, `侧栏须可见会话「${titleText}」`).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(chatTextarea(page), '打开会话后输入区须可见').toBeVisible({ timeout: 15_000 });
  if (waitText) {
    await expect(page.getByText(waitText).first(), `会话内容须呈现「${waitText}」`).toBeVisible({ timeout: 15_000 });
  }
  return row;
}

export function chatTextarea(page) {
  return page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea, main textarea').last();
}

export function rightPanel(page) {
  return page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first();
}

export async function waitImgDecoded(imgLocator, label, timeout = 12_000) {
  await expect(imgLocator, `${label} 须可见`).toBeVisible({ timeout });
  await expect.poll(
    () => imgLocator.evaluate((el) => Boolean(el.complete && el.naturalWidth > 0)),
    { timeout, message: `${label} 须成功解码 (naturalWidth > 0)` },
  ).toBe(true);
}

export async function stopAllActiveChats(baseURL) {
  try {
    const res = await fetch(`${baseURL}/api/processes`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return;
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data.processes || data.active || []);
    for (const p of list) {
      const pid = p?.pid ?? p?.id;
      if (pid) {
        await fetch(`${baseURL}/api/chat/stop`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pid, sessionId: p?.sessionId }),
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      }
    }
  } catch { /* ignore */ }
}

/**
 * 纯黑盒扫描当前页面（或特定回合标记所在消息块）中位于折叠工作行末的紧凑缩略图条：
 * - 严格排除底部画廊 [data-testid="chat-inline-media-gallery"]、正文 .markdown-content 与全屏灯箱 [role="dialog"]
 * - 按接口契约的外部可视几何特征识别紧凑缩略图（高度约 24px、宽约 24–44px，可见且解码）
 * - 同时识别同一水平带内的唯一可见 +{N} 溢出计数（位于缩略图条左侧）及折叠行容器几何
 */
export async function inspectCollapsedThumbStrip(page, { turnMarker = null, otherMarkers = [] } = {}) {
  return page.evaluate(({ marker, others }) => {
    const isVis = (el) => {
      if (!el || !el.isConnected) return false;
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    let root = document.querySelector('main') || document.body;
    if (marker) {
      const leaf = [...root.querySelectorAll('*')].find(
        (el) => el.childElementCount === 0 && (el.textContent || '').includes(marker),
      );
      if (!leaf) return { foundScope: false, thumbs: [], overflowBadges: [], toggleRect: null };
      let box = leaf.parentElement;
      while (box && box.parentElement && box.parentElement !== root) {
        const pt = box.parentElement.textContent || '';
        if (others.some((o) => o && pt.includes(o))) break;
        box = box.parentElement;
      }
      root = box || root;
    }

    const thumbs = [];
    for (const img of root.querySelectorAll('img')) {
      if (!isVis(img)) continue;
      if (img.closest('[data-testid="chat-inline-media-gallery"]')) continue;
      if (img.closest('[data-testid="inline-media-image"]')) continue;
      if (img.closest('[role="dialog"]')) continue;
      if (img.closest('.markdown-content')) continue;
      if (img.closest('[data-cgui="sidebar"], [data-cgui="topbar"], [data-cgui="composer"]')) continue;
      const r = img.getBoundingClientRect();
      if (r.height >= 16 && r.height <= 34 && r.width >= 16 && r.width <= 56) {
        thumbs.push({
          x: r.left,
          y: r.top,
          width: r.width,
          height: r.height,
          right: r.right,
          bottom: r.bottom,
          cx: r.left + r.width / 2,
          cy: r.top + r.height / 2,
          decoded: Boolean(img.complete && img.naturalWidth > 0),
          naturalWidth: img.naturalWidth || 0,
          naturalHeight: img.naturalHeight || 0,
          src: img.getAttribute('src') || '',
        });
      }
    }
    thumbs.sort((a, b) => a.x - b.x);

    const overflowBadges = [];
    let toggleRect = null;
    if (thumbs.length > 0) {
      const bandTop = Math.min(...thumbs.map((t) => t.y)) - 12;
      const bandBottom = Math.max(...thumbs.map((t) => t.bottom)) + 12;
      for (const el of root.querySelectorAll('*')) {
        if (!isVis(el) || el.children.length > 0) continue;
        const txt = (el.textContent || '').trim();
        if (!/^\+\d+$/.test(txt)) continue;
        const r = el.getBoundingClientRect();
        if (r.top >= bandTop && r.bottom <= bandBottom) {
          overflowBadges.push({ text: txt, x: r.left, y: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
        }
      }
      // 寻找同一水平带内左侧可点击的折叠行标题/按钮
      const firstThumbX = thumbs[0].x;
      const candidates = [...root.querySelectorAll('button, [role="button"]')]
        .filter((b) => {
          if (!isVis(b)) return false;
          if (b.querySelector('img')) return false;
          const r = b.getBoundingClientRect();
          return r.bottom > bandTop && r.top < bandBottom && r.left < firstThumbX - 10 && r.width >= 30;
        })
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      if (candidates[0]) {
        const cr = candidates[0].getBoundingClientRect();
        toggleRect = { x: cr.left, y: cr.top, width: cr.width, height: cr.height, text: (candidates[0].textContent || '').trim() };
      }
    }

    return { foundScope: true, thumbs, overflowBadges, toggleRect };
  }, { marker: turnMarker, others: otherMarkers });
}

/** 检测悬停缩略图后弹出的高清预览浮层（非画廊、非灯箱、尺寸显著大于 24px 缩略图）。 */
export async function inspectHoverPreview(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const found = [];
    for (const img of document.querySelectorAll('img')) {
      if (img.closest('[data-testid="chat-inline-media-gallery"]')) continue;
      if (img.closest('[data-testid="inline-media-image"]')) continue;
      if (img.closest('[role="dialog"]')) continue;
      if (img.closest('.markdown-content')) continue;
      const cs = window.getComputedStyle(img);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
      const r = img.getBoundingClientRect();
      if (r.width >= 72 || r.height >= 72) {
        found.push({
          x: r.left,
          y: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
          decoded: Boolean(img.complete && img.naturalWidth > 0),
          inViewport: r.left >= -1 && r.top >= -1 && r.right <= vw + 1 && r.bottom <= vh + 1,
          vw,
          vh,
        });
      }
    }
    return found;
  });
}

/** 兼容 Chromium/WebKit content-visibility: auto 的长会话滚屏助手。 */
export async function scrollTurnIntoView(markerLocator, fallbackRatio) {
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
        if (cur.scrollHeight > cur.clientHeight + 200) { scroller = cur; break; }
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
    if (inViewport(mRect) && (!cvHost || inViewport(cvRect))) return true;

    const anchorRect = (cvHost && hasBox(cvRect) && !inViewport(cvRect))
      ? cvRect
      : (hasBox(mRect) ? mRect : ((cvHost && hasBox(cvRect)) ? cvRect : sizedAncestor?.getBoundingClientRect()));
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const beforeTop = isRoot ? window.scrollY : scroller.scrollTop;
    const desiredY = scrollerRect.top + scrollerRect.height * 0.35;
    const targetTop = hasBox(anchorRect)
      ? Math.max(0, Math.min(maxScroll, beforeTop + (anchorRect.top - desiredY)))
      : Math.round(maxScroll * ratio);
    const scrollToY = (y) => { if (isRoot) window.scrollTo(0, y); else scroller.scrollTop = y; };
    if (Math.abs(targetTop - beforeTop) >= 1) scrollToY(targetTop);
    else if (cvHost && !inViewport(cvRect)) {
      const fallbackTop = Math.round(maxScroll * ratio);
      if (Math.abs(fallbackTop - beforeTop) >= 1) scrollToY(fallbackTop);
    }
    return false;
  }, fallbackRatio), {
    timeout: 10_000,
    intervals: [80, 120, 150, 200],
    message: `滚动长会话至比例 ${fallbackRatio} 失败`,
  }).toBe(true);
}
