// r339 黑盒验收（四）：AI 回复正文网页链接设置、二选一气泡、内置浏览器联动、mailto 与危险协议拦截（T20–T25，精确对应 B20–B25）
// 依据：.devflow/r339-comment-ux-and-chat-links-接口.md（§1.3, §2, B20–B25）
import {
  test,
  expect,
  openSession,
  openFilesPanel,
  openSettingsPanel,
  rightPanel,
  sampleElementColorAndBox,
} from './helpers/ui.mjs';

function webLinkByText(page, text) {
  return page.locator('.markdown-content a, [data-cgui="message-list"] a').filter({ hasText: text }).first();
}

async function installOpenInBrowserSpy(page) {
  await page.evaluate(() => {
    window.__r339OpenBrowserEvents = [];
    if (!window.__r339OpenBrowserListenerAdded) {
      window.__r339OpenBrowserListenerAdded = true;
      window.addEventListener('cgui:open-in-browser', (ev) => {
        window.__r339OpenBrowserEvents.push(ev.detail ?? null);
      });
    }
  });
}

async function installExternalOpenObserver(page) {
  const apiCalls = [];
  await page.route('**/api/open-url*', async (route) => {
    let payload = null;
    try { payload = route.request().postDataJSON(); } catch {
      payload = route.request().postData() || null;
    }
    apiCalls.push({ method: route.request().method(), url: route.request().url(), payload });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.evaluate(() => {
    window.__r339WindowOpenCalls = [];
    window.open = function (url, target, features) {
      window.__r339WindowOpenCalls.push({ url: String(url || ''), target: target ?? '', features: features ?? '' });
      return null;
    };
  });
  return {
    apiCalls,
    async getAllCalls() {
      const winOpens = await page.evaluate(() => window.__r339WindowOpenCalls || []);
      return {
        apiCalls: [...apiCalls],
        winOpens,
        urls: [
          ...apiCalls.map((c) => String(c.payload?.url || c.payload?.href || c.payload || '')),
          ...winOpens.map((w) => w.url),
        ],
      };
    },
  };
}

async function setWebLinkMode(page, modeTestId) {
  await openSettingsPanel(page);
  await page.locator('[data-testid="settings-tab-general"]').click();
  const opt = page.locator(`[data-testid="${modeTestId}"]`).first();
  await expect(opt, `常规设置中须可见选项 [data-testid="${modeTestId}"]`).toBeVisible({ timeout: 8_000 });
  await opt.click();
  await page.waitForTimeout(150);
}

test('T20 [B20] 常规设置「消息中网页链接打开方式」搜索直达、默认「每次询问」与三态切换刷新持久化', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN', { cleanStorage: true });

  const search = await openSettingsPanel(page);
  // 1) 搜索「网页链接」可直达常规页 #set-chat-web-link-mode
  await search.fill('网页链接');
  const hit = page.locator('[data-testid="settings-search-results"] button, [role="listbox"] button, [role="option"]')
    .filter({ hasText: /网页链接|链接/ }).first()
    .or(page.getByRole('button', { name: /消息中网页链接打开方式|网页链接/ }).first());
  await expect(hit, '设置搜索「网页链接」须出现命中项').toBeVisible({ timeout: 6_000 });
  await hit.click();

  const generalTab = page.locator('[data-testid="settings-tab-general"]');
  const isGeneralActive = await generalTab.evaluate((t) => (
    t.getAttribute('aria-selected') === 'true' || t.getAttribute('data-active') === 'true' || t.getAttribute('aria-pressed') === 'true'
  ));
  expect(isGeneralActive, '点击搜索命中项须跳转并激活「常规」选项卡').toBe(true);

  const section = page.locator('#set-chat-web-link-mode').first();
  await expect(section, '常规页须渲染区块 #set-chat-web-link-mode').toBeVisible({ timeout: 6_000 });
  await expect(section, '区块标题须包含「消息中网页链接打开方式」').toContainText('消息中网页链接打开方式');

  const askOpt = page.locator('[data-testid="chat-link-mode-ask"]').first();
  const builtinOpt = page.locator('[data-testid="chat-link-mode-builtin"]').first();
  const externalOpt = page.locator('[data-testid="chat-link-mode-external"]').first();
  await expect(askOpt).toBeVisible();
  await expect(builtinOpt).toBeVisible();
  await expect(externalOpt).toBeVisible();

  const isSelected = (loc) => loc.evaluate((el) => (
    el.getAttribute('aria-checked') === 'true'
    || el.getAttribute('aria-pressed') === 'true'
    || el.getAttribute('data-active') === 'true'
    || el.getAttribute('data-selected') === 'true'
    || (el instanceof HTMLInputElement && el.checked)
    || Boolean(el.querySelector('input:checked'))
  ));

  expect(await isSelected(askOpt), '默认必须选中「每次询问」').toBe(true);

  // 2) 切换为「默认内置浏览器」并刷新页面验证持久化
  await builtinOpt.click();
  await expect.poll(() => isSelected(builtinOpt), { timeout: 5_000 }).toBe(true);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await openSettingsPanel(page);
  await page.locator('[data-testid="settings-tab-general"]').click();
  await expect(page.locator('#set-chat-web-link-mode')).toBeVisible({ timeout: 8_000 });
  expect(await isSelected(page.locator('[data-testid="chat-link-mode-builtin"]').first()), '刷新页面后须持久保持「默认内置浏览器」').toBe(true);
});

test('T21 [B21] 「每次询问」二选一气泡定位防溢出、区外点击与滚动自动关闭、Esc 不穿透关右侧面板并还焦原链接', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN', { cleanStorage: true });
  const extObs = await installExternalOpenObserver(page);

  // 先展开右侧文件面板，验证按 Esc 关闭气泡不会穿透关闭右侧面板
  await openFilesPanel(page);
  const panel = rightPanel(page);
  await expect(panel).toBeVisible();

  const link = webLinkByText(page, '外网示例链接');
  await expect(link).toBeVisible({ timeout: 10_000 });
  await link.scrollIntoViewIfNeeded();

  // 1) 点击网页链接 -> 弹出二选一气泡且完全在视口内无溢出
  await link.click();
  const pop = page.locator('[data-testid="chat-link-popover"]').first();
  await expect(pop, '默认「每次询问」态点击网页链接须弹出 [data-testid="chat-link-popover"]').toBeVisible({ timeout: 6_000 });
  const btnBuiltin = pop.locator('[data-testid="chat-link-open-builtin"]').first();
  const btnExternal = pop.locator('[data-testid="chat-link-open-external"]').first();
  await expect(btnBuiltin).toContainText('在内置浏览器打开');
  await expect(btnExternal).toContainText('在外部浏览器打开');

  const popRect = (await sampleElementColorAndBox(pop)).rect;
  const vp = page.viewportSize();
  expect(popRect.left).toBeGreaterThanOrEqual(0);
  expect(popRect.top).toBeGreaterThanOrEqual(0);
  expect(popRect.right).toBeLessThanOrEqual(vp.width + 1);
  expect(popRect.bottom).toBeLessThanOrEqual(vp.height + 1);

  // 2) 点击区外空白 -> 气泡立即关闭、不触发导航与外部打开
  await page.mouse.click(12, 12);
  await expect(pop, '点击区外后二选一气泡须立即关闭').toBeHidden({ timeout: 5_000 });
  expect((await extObs.getAllCalls()).urls, '关闭气泡不得触发外部浏览器打开').toEqual([]);

  // 3) 滚动页面消息区 -> 气泡自动关闭
  await link.click();
  await expect(pop).toBeVisible({ timeout: 5_000 });
  await page.evaluate(() => {
    const scrollers = [...document.querySelectorAll('[data-cgui="message-list"], main, main *')]
      .filter((el) => el.scrollHeight > el.clientHeight + 40);
    for (const sc of scrollers) {
      sc.scrollTop += 80;
      sc.dispatchEvent(new Event('scroll', { bubbles: true }));
    }
  });
  await expect(pop, '滚动消息区时二选一气泡须自动关闭').toBeHidden({ timeout: 5_000 });

  // 4) 按 Esc 关闭气泡 -> 不穿透关闭右侧面板，且焦点恢复回原链接
  await link.scrollIntoViewIfNeeded();
  await link.click();
  await expect(pop).toBeVisible({ timeout: 5_000 });
  await page.keyboard.press('Escape');
  await expect(pop, '按 Esc 须关闭二选一气泡').toBeHidden({ timeout: 5_000 });
  await expect(panel, '按 Esc 关闭网页链接气泡绝不得穿透关闭右侧面板').toBeVisible();
  await expect(link, '按 Esc 关闭气泡后若原链接仍在页面中须恢复焦点').toBeFocused({ timeout: 5_000 });
});

test('T22 [B22] 气泡选内置、设置默认内置与直接派发 cgui:open-in-browser 统一联动右侧内置浏览器（含回环/外网分流不串跳）', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN', { cleanStorage: true });
  await installOpenInBrowserSpy(page);

  // 拦截管理浏览器/预览可能发起的后端调用外的不相干噪声，但保留真实后端交互
  const link = webLinkByText(page, '外网示例链接');
  await expect(link).toBeVisible({ timeout: 10_000 });

  // 1) 「每次询问」气泡点击「在内置浏览器打开」-> 派发 1 次 cgui:open-in-browser({ url, focus: true }) 并打开右侧内置浏览器面板
  await link.click();
  const pop = page.locator('[data-testid="chat-link-popover"]').first();
  await expect(pop).toBeVisible({ timeout: 6_000 });
  await pop.locator('[data-testid="chat-link-open-builtin"]').first().click();
  await expect(pop).toBeHidden({ timeout: 5_000 });

  const events1 = await page.evaluate(() => window.__r339OpenBrowserEvents);
  expect(events1.length, '点击气泡「在内置浏览器打开」须恰好派发 1 次 cgui:open-in-browser 事件').toBe(1);
  expect(events1[0]?.focus, '事件 detail.focus 须为 true').toBe(true);
  expect(String(events1[0]?.url || '').replace(/\/$/, ''), '事件 detail.url 须为目标网址 https://example.com').toBe('https://example.com');

  const panel = rightPanel(page);
  await expect(panel, '派发 cgui:open-in-browser 后须自动打开右侧内置浏览器面板').toBeVisible({ timeout: 10_000 });

  // 2) 将设置切为「默认内置浏览器」-> 直接点击链接不弹气泡，直接派发事件
  await setWebLinkMode(page, 'chat-link-mode-builtin');
  await page.evaluate(() => { window.__r339OpenBrowserEvents = []; });

  await link.click();
  await expect(page.locator('[data-testid="chat-link-popover"]'), '默认内置模式下点击网页链接不得弹二选一气泡').toHaveCount(0);
  const events2 = await page.evaluate(() => window.__r339OpenBrowserEvents);
  expect(events2.length, '默认内置模式点击须恰好派发 1 次 cgui:open-in-browser 事件').toBe(1);
  expect(events2[0]?.focus).toBe(true);
  expect(String(events2[0]?.url || '').replace(/\/$/, '')).toBe('https://example.com');

  // 3) 关闭右侧面板后，直接派发公开事件 cgui:open-in-browser（回环地址）-> 自动打开并透传至对应预览/内置浏览器面板
  const closeRight = panel.getByRole('button', { name: /关闭面板|关闭/ }).first();
  if (await closeRight.isVisible().catch(() => false)) {
    await closeRight.click();
    await page.waitForTimeout(200);
  }

  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
      detail: { url: 'http://127.0.0.1:4173/local-demo', focus: true },
    }));
  });

  await expect(panel, '面板原为关闭态时直接派发 cgui:open-in-browser 仍须打开右侧对应面板').toBeVisible({ timeout: 10_000 });
  const addrVal = await panel.locator('input[type="url"], input[type="text"], input:not([type])').first().inputValue().catch(() => '');
  const panelText = await panel.innerText().catch(() => '');
  expect(
    addrVal.includes('127.0.0.1:4173/local-demo') || panelText.includes('127.0.0.1:4173/local-demo') || panelText.includes('网页预览'),
    `派发回环 URL 后右侧内置预览面板须载入目标地址（input="${addrVal}"）`,
  ).toBe(true);
});

test('T23 [B23] 气泡选外部与设置「默认外部浏览器」均走外部浏览器打开接口且不弹冗余气泡', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN', { cleanStorage: true });
  await installOpenInBrowserSpy(page);
  const extObs = await installExternalOpenObserver(page);

  const link = webLinkByText(page, '外网示例链接');
  await expect(link).toBeVisible({ timeout: 10_000 });

  // 1) 「每次询问」气泡点击「在外部浏览器打开」
  await link.click();
  const pop = page.locator('[data-testid="chat-link-popover"]').first();
  await expect(pop).toBeVisible({ timeout: 6_000 });
  await pop.locator('[data-testid="chat-link-open-external"]').first().click();
  await expect(pop).toBeHidden({ timeout: 5_000 });

  await expect.poll(async () => (await extObs.getAllCalls()).urls.length, { timeout: 6_000 }).toBeGreaterThanOrEqual(1);
  const calls1 = await extObs.getAllCalls();
  expect(
    calls1.urls.some((u) => u.replace(/\/$/, '') === 'https://example.com'),
    `外部打开接口须收到 https://example.com，实测 ${JSON.stringify(calls1)}`,
  ).toBe(true);
  expect(await page.evaluate(() => window.__r339OpenBrowserEvents.length), '选择外部浏览器不得派发 cgui:open-in-browser').toBe(0);

  // 2) 设置切换为「默认外部浏览器」-> 直接点击链接不弹气泡，直接调用外部打开接口
  await setWebLinkMode(page, 'chat-link-mode-external');
  const prevCount = calls1.urls.length;
  await link.click();
  await expect(page.locator('[data-testid="chat-link-popover"]'), '默认外部模式下点击网页链接绝不得弹二选一气泡').toHaveCount(0);
  await expect.poll(async () => (await extObs.getAllCalls()).urls.length, { timeout: 6_000 }).toBeGreaterThan(prevCount);
  const calls2 = await extObs.getAllCalls();
  expect(
    calls2.urls.slice(prevCount).some((u) => u.replace(/\/$/, '') === 'https://example.com'),
    `默认外部模式须直接以 https://example.com 调用外部浏览器接口，实测 ${JSON.stringify(calls2.urls.slice(prevCount))}`,
  ).toBe(true);
  expect(await page.evaluate(() => window.__r339OpenBrowserEvents.length), '默认外部模式不得派发 cgui:open-in-browser').toBe(0);
});

test('T24 [B24] mailto: 链接维持既有直接外呼行为（不弹二选一气泡、不触发内置浏览器事件）', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN', { cleanStorage: true });
  await installOpenInBrowserSpy(page);
  const extObs = await installExternalOpenObserver(page);

  // 挂载冒泡末端观测钩子，仅在应用未阻止原生 mailto: 默认跳转时防止无头测试拉起本机邮件客户端，不干扰应用自身处理
  await page.evaluate(() => {
    window.__r339MailtoClickObserved = [];
    window.addEventListener('click', (ev) => {
      const a = ev.target && ev.target.closest ? ev.target.closest('a[href^="mailto:"]') : null;
      if (!a) return;
      window.__r339MailtoClickObserved.push({
        href: a.getAttribute('href'),
        appPreventedDefault: ev.defaultPrevented,
      });
      if (!ev.defaultPrevented) {
        ev.preventDefault();
      }
    }, false);
  });

  const mailLink = page.locator('.markdown-content a[href="mailto:user@example.com"]').first();
  await expect(mailLink, 'mailto: 链接须保留原生 href="mailto:user@example.com"').toBeVisible({ timeout: 10_000 });
  await expect(mailLink, 'mailto: 不得被标记为 local-file').not.toHaveAttribute('data-link-kind', 'local-file');

  await mailLink.click();
  await page.waitForTimeout(250);

  await expect(page.locator('[data-testid="chat-link-popover"]'), '点击 mailto: 绝不得弹出网页二选一气泡').toHaveCount(0);
  expect(await page.evaluate(() => window.__r339OpenBrowserEvents.length), '点击 mailto: 绝不得派发 cgui:open-in-browser').toBe(0);

  const observed = await page.evaluate(() => window.__r339MailtoClickObserved);
  const extCalls = await extObs.getAllCalls();
  const keptNativeOrExternal = (observed.length > 0 && observed[0].appPreventedDefault === false)
    || extCalls.urls.some((u) => u.startsWith('mailto:user@example.com'));
  expect(
    keptNativeOrExternal,
    `mailto: 须维持原生默认跳转或直接外呼系统邮件客户端（observed=${JSON.stringify(observed)}, ext=${JSON.stringify(extCalls.urls)}）`,
  ).toBe(true);
});

test('T25 [B25] 危险协议严格拦截：javascript:/vbscript:/data:/chrome:/协议相对 // 全部渲染为不可点击惰性文本且点击零副作用', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN', { cleanStorage: true });
  await installOpenInBrowserSpy(page);
  const extObs = await installExternalOpenObserver(page);

  const dangerLabels = ['危险JS', '危险混大小写JS', '危险VBS', '危险Data', '危险Chrome', '危险协议相对'];
  const beforeUrl = page.url();

  // 1) 正文 DOM 中绝不得存在任何携带危险协议或协议相对地址的可点击 <a href>
  const dangerousAnchors = await page.evaluate(() => {
    const anchors = [...document.querySelectorAll('.markdown-content a[href], [data-cgui="message-list"] a[href]')];
    return anchors
      .map((a) => ({ text: (a.textContent || '').trim(), href: (a.getAttribute('href') || '').trim() }))
      .filter(({ href }) => /^(javascript|vbscript|data|blob|chrome|about|view-source|smb|ftp):/i.test(href) || href.startsWith('//'));
  });
  expect(
    dangerousAnchors,
    `严禁输出任何携带危险协议或 // 协议相对地址的 <a href>，实测违规锚点：${JSON.stringify(dangerousAnchors)}`,
  ).toEqual([]);

  // 2) 逐一验证 6 类危险文本可见、无有效 href，且点击后零弹窗、零脚本、零气泡、零事件、零外呼、零导航
  for (const label of dangerLabels) {
    const el = page.locator('.markdown-content').getByText(label, { exact: false }).first();
    await expect(el, `正文中应保留惰性文本「${label}」`).toBeVisible({ timeout: 8_000 });
    const hasHref = await el.evaluate((node) => {
      const a = node.closest('a');
      return Boolean(a && a.hasAttribute('href') && (a.getAttribute('href') || '').trim() !== '');
    });
    expect(hasHref, `危险协议「${label}」必须渲染为无有效 href 的惰性文本`).toBe(false);

    await el.click();
    await page.waitForTimeout(100);
  }

  await expect(page.locator('[data-testid="chat-link-popover"]'), '点击危险协议文本不得弹出任何气泡').toHaveCount(0);
  expect(await page.evaluate(() => window.__r339OpenBrowserEvents.length), '点击危险协议文本不得派发内置浏览器事件').toBe(0);
  expect((await extObs.getAllCalls()).urls, '点击危险协议文本不得发起外部打开请求').toEqual([]);
  expect(page.url(), '点击危险协议文本不得导致页面导航跳转').toBe(beforeUrl);
});
