// r364-session-lru-and-full-scrubber 纯黑盒 Playwright UI 助手（零内部源码导入）
// 严格 teardown 顺序：
//   afterPageCleanup 在 page 之前初始化，因此 Playwright 按 LIFO 在 page 异常/控制台断言与 page 关闭完成**之后**
//   才执行 afterPageCleanup 注册的停服/关代理回调，彻底杜绝测试体 finally 早于 page 关闭停服污染 consoleErrors。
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
  afterPageCleanup: async ({}, use) => {
    const cleanups = [];
    await use((fn) => { if (typeof fn === 'function') cleanups.push(fn); });
    // 此时 page 已完成全部断言并彻底关闭，再安全回收临时代理/临时实例
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try { await cleanups[i](); } catch { /* ignore */ }
    }
  },
  page: async ({ page, afterPageCleanup }, use) => {
    void afterPageCleanup; // 建立依赖顺序，确保 page 先于 afterPageCleanup 完成 teardown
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
      window.__r364Unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r364Unhandled.push(msg);
      });
    });

    await use(page);

    try {
      const rej = await page.evaluate(() => window.__r364Unhandled || []);
      unhandledRejections.push(...rej);
    } catch { /* page already closed */ }

    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(pageErrors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandledRejections, '页面不得出现未处理 Promise 拒绝').toEqual([]);
    expect(protectedHits, '严禁触碰受保护本地端口（含 6677）').toEqual([]);
    expect(unexpectedExternal, '验收期间严禁发起任何外网请求').toEqual([]);
    expect(consoleErrors, '页面不得出现未预期控制台报错').toEqual([]);
  },
});

export { expect };

let bootSeq = 0;

export async function bootApp(page, baseURL, { cleanStorage = true, skipDismissApi = false, waitMount = true } = {}) {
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
  const seedTag = `__r364_seed_${bootSeq}_${Date.now()}`;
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
  if (waitMount) {
    await expect(
      page.locator('[data-cgui="topbar"], [data-testid="home-focus-shell"], [data-cgui="project-row"]').first(),
      '应用首屏须完成挂载',
    ).toBeVisible({ timeout: 20_000 });
  }
}

export async function ensureProjectExpanded(page, workspaceName = null) {
  const projRow = workspaceName
    ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
    : page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, `侧栏须展示工作区 ${workspaceName || ''}`).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) === 'false') {
    await projRow.click();
    await page.waitForTimeout(150);
  }
  return projRow;
}

export const sessionRowByTitle = (page, titleText) =>
  page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();

export async function openSessionByTitle(page, titleText, { workspaceName = null, waitText = null } = {}) {
  await ensureProjectExpanded(page, workspaceName);
  const row = sessionRowByTitle(page, titleText);
  await expect(row, `侧栏须可见会话「${titleText}」`).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(chatTextarea(page), '打开会话后输入区须可见').toBeVisible({ timeout: 15_000 });
  if (waitText) {
    await expect(page.getByText(waitText).first(), `会话内容须呈现「${waitText}」`).toBeVisible({ timeout: 15_000 });
  }
  return row;
}

export const chatTextarea = (page) =>
  page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea, main textarea').last();

export const messageList = (scope) => scope.locator('[data-cgui="message-list"]').first();
export const messageRows = (scope) => messageList(scope).locator('[data-turn-uuid]');
export const scrubberOf = (scope) => scope.locator('[data-cgui="turn-scrubber"], [data-testid="turn-scrubber"]').first();
export const loadOlderEntry = (scope) =>
  messageList(scope).locator('[data-history-load-older] button, [data-history-load-older]').or(
    messageList(scope).getByRole('button', { name: /加载更早|更早/ }),
  ).first();

export const searchInput = (page) =>
  page.locator('[data-cgui="sidebar-search"]').or(
    page.getByRole('complementary').getByRole('textbox', { name: /搜索/ }),
  ).first();

export const searchHits = (page) =>
  page.locator('[data-cgui="sidebar"] [data-cgui="search-hit"], [data-cgui="sidebar"] button.sidebar-item');

export async function selectSplitCount(page, n) {
  const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
  await expect(splitBtn, '顶栏「分屏」按钮须可见').toBeVisible({ timeout: 10_000 });
  await splitBtn.click();
  const opt = page.locator(`[data-testid="pane-count-${n}"]`).first();
  if (await opt.count() > 0) {
    await expect(opt, `分屏选项 ${n} 须可见`).toBeVisible({ timeout: 6_000 });
    await opt.click();
  } else {
    const dlg = page.getByRole('dialog').filter({ hasText: /分屏/ }).first();
    await expect(dlg, '分屏选择浮层须可见').toBeVisible({ timeout: 6_000 });
    await dlg.getByRole('button', { name: String(n), exact: true }).first().click();
  }
  await expect(page.getByTestId('pane'), `切换后分屏窗格数须精确为 ${n}`).toHaveCount(n, { timeout: 10_000 });
}

/** 测量滚动容器内指定 UUID 气泡相对于滚动容器顶部的像素偏移（用于零抖动断言）。 */
export async function measureRowTopInList(scope, uuid) {
  return scope.locator('[data-cgui="message-list"]').first().evaluate((list, targetUuid) => {
    const row = list.querySelector(`[data-turn-uuid="${CSS.escape(targetUuid)}"]`);
    if (!row) return null;
    const lr = list.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    return {
      topOffset: rr.top - lr.top,
      scrollTop: list.scrollTop,
      scrollHeight: list.scrollHeight,
      clientHeight: list.clientHeight,
    };
  }, uuid);
}

/** 滚动消息区至指定 scrollTop（纯 DOM 公开属性）。 */
export async function scrollListTo(scope, targetTop) {
  return scope.locator('[data-cgui="message-list"]').first().evaluate((list, top) => {
    list.scrollTop = top;
    list.dispatchEvent(new Event('scroll', { bubbles: true }));
    return {
      scrollTop: list.scrollTop,
      scrollHeight: list.scrollHeight,
      clientHeight: list.clientHeight,
    };
  }, targetTop);
}

/** 获取滚动容器当前位置与首条在视口内可见的 [data-turn-uuid] 行。 */
export async function inspectListAnchor(scope) {
  return scope.locator('[data-cgui="message-list"]').first().evaluate((list) => {
    const lr = list.getBoundingClientRect();
    const rows = [...list.querySelectorAll('[data-turn-uuid]')];
    let visible = null;
    for (const r of rows) {
      const rr = r.getBoundingClientRect();
      if (rr.bottom > lr.top + 8 && rr.top < lr.bottom - 8) {
        visible = {
          uuid: r.getAttribute('data-turn-uuid'),
          topOffset: rr.top - lr.top,
          text: (r.textContent || '').trim().slice(0, 80),
        };
        break;
      }
    }
    return {
      scrollTop: list.scrollTop,
      scrollHeight: list.scrollHeight,
      clientHeight: list.clientHeight,
      distToBottom: list.scrollHeight - list.clientHeight - list.scrollTop,
      rowCount: rows.length,
      anchor: visible,
    };
  });
}

/** 悬停用户气泡并点击「回滚 / 重新编辑」菜单项。 */
export async function pickRollbackItem(page, promptText, itemNameRe) {
  const card = page.locator('[data-cgui="message-list"] [data-turn-uuid]').filter({ hasText: promptText }).last();
  await expect(card, `应存在含「${promptText}」的用户气泡`).toBeVisible({ timeout: 12_000 });
  const deadline = Date.now() + 10_000;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      await card.hover({ timeout: 1500 });
      await card.getByTitle('回滚 / 重新编辑').click({ timeout: 1500 });
      await page.getByRole('button', { name: itemNameRe }).and(page.locator('button')).first().click({ timeout: 1500 });
      return;
    } catch (e) {
      lastErr = String(e?.message || e).split('\n')[0];
      await page.waitForTimeout(150);
    }
  }
  throw new Error(`回滚菜单点击失败 (${itemNameRe}): ${lastErr}`);
}

export async function confirmIfAsked(page, timeout = 3000) {
  const dlg = page.locator('[role="dialog"], [role="alertdialog"], dialog[open], [data-cgui-confirm]').last();
  try { await dlg.waitFor({ state: 'visible', timeout }); } catch { return false; }
  const okBtn = dlg.getByRole('button', { name: /^(确定|确认|删除|继续)$/ }).first();
  if (await okBtn.isVisible().catch(() => false)) {
    await okBtn.click({ timeout: 3000 });
    return true;
  }
  return false;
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

export function watchMessagesTraffic(page) {
  const records = [];
  page.on('request', (req) => {
    try {
      const u = new URL(req.url());
      const m = /^\/api\/sessions\/([^/]+)\/messages$/.exec(u.pathname);
      if (!m) return;
      const rec = {
        sid: decodeURIComponent(m[1]),
        url: req.url(),
        params: Object.fromEntries(u.searchParams.entries()),
        headers: req.headers(),
        at: Date.now(),
        status: null,
        failed: null,
      };
      records.push(rec);
      req.response().then((res) => {
        if (res) rec.status = res.status();
      }).catch(() => {});
    } catch { /* ignore */ }
  });
  page.on('requestfailed', (req) => {
    try {
      const u = new URL(req.url());
      const m = /^\/api\/sessions\/([^/]+)\/messages$/.exec(u.pathname);
      if (!m) return;
      const found = [...records].reverse().find((r) => r.url === req.url() && r.status === null && r.failed === null);
      if (found) found.failed = req.failure()?.errorText || 'aborted';
    } catch { /* ignore */ }
  });
  return records;
}

/** 通过 route.fetch() 透明观测 /api/sessions/:id/messages 的服务端真实 HTTP 状态码（绕过 WebKit Inspector 对 304 的缓存重组上报）。 */
export async function observeMessagesUpstream(page, { pattern = '**/api/sessions/*/messages*', beforeFetch = null } = {}) {
  const records = [];
  const handler = async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const m = /^\/api\/sessions\/([^/]+)\/messages$/.exec(u.pathname);
    if (!m) {
      await route.continue();
      return;
    }
    const rec = {
      sid: decodeURIComponent(m[1]),
      url: req.url(),
      params: Object.fromEntries(u.searchParams.entries()),
      headers: req.headers(),
      at: Date.now(),
      status: null,
    };
    records.push(rec);
    if (typeof beforeFetch === 'function') {
      await beforeFetch(req, rec);
    }
    try {
      const upstream = await route.fetch();
      rec.status = upstream.status();
      await route.fulfill({ response: upstream });
    } catch {
      try { await route.abort(); } catch { /* ignore */ }
    }
  };
  await page.route(pattern, handler);
  return {
    records,
    async stop() {
      await page.unroute(pattern, handler);
    },
  };
}
