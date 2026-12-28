// r325b-html-replica-ui-and-settings 纯黑盒验收测试（四）：T15–T17
// 覆盖模块 D（B18–B19）：全部 26 套主题精确顺序与展示名、11 套经典编程配色恢复与持久化、
// 非法 cgui-theme-family 安全回退 default、全量 52 变体与 5 套深色经典亮强调色主按钮对比度 >=4.5:1、
// 「有更新 / 下载中 / 待重启」三态按钮在默认及 5 套深色经典亮强调色主题下对比度 >=4.5:1。
import {
  test, expect,
  ALL_26_THEME_FAMILIES, RESTORED_11_CLASSIC_THEMES, BRIGHT_ACCENT_5_DARK_THEMES,
  openHome, openMainSession, openAppearancePopover, closeAppearancePopover, switchTheme,
  measureContrast, parseRgba, compositeOver, contrastRatio,
} from './helpers/ui.mjs';

test('T15 [B18] 全部 26 套主题家族精确顺序与展示名 + 11 套经典配色恢复与持久化 + 非法 cgui-theme-family 安全回退 default', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  // 1) 打开「外观 → 配色」，枚举全部主题家族按钮并验证精确 26 套顺序与展示名
  const pop = await openAppearancePopover(page, '配色');
  const observedLabels = await pop.evaluate((root) => {
    const modeLabels = new Set(['自动', '跟随系统', '浅色', '深色']);
    const tabLabels = new Set(['配色', '字体', '界面', '皮肤']);
    const buttons = [...root.querySelectorAll('button')].filter((b) => {
      if (b.getAttribute('role') === 'tab') return false;
      const t = (b.innerText || '').trim().split('\n')[0].trim();
      if (!t || modeLabels.has(t) || tabLabels.has(t)) return false;
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    return buttons.map((b) => (b.innerText || '').trim().split('\n')[0].trim());
  });

  const expectedLabels = ALL_26_THEME_FAMILIES.map((f) => f.label);
  expect(
    observedLabels,
    `配色页应按精确顺序完整展示全部 26 套主题（实测 ${observedLabels.length} 套）`,
  ).toEqual(expectedLabels);

  // 2) 逐一点击全部 11 套恢复的经典配色，核实 cgui-theme-family 精确写入对应 ID
  for (const theme of RESTORED_11_CLASSIC_THEMES) {
    await pop.getByRole('button', { name: theme.label, exact: true }).click();
    await page.waitForTimeout(45);
    const storedId = await page.evaluate(() => localStorage.getItem('cgui-theme-family'));
    expect(storedId, `选中经典主题「${theme.label}」应写入精确 ID「${theme.id}」`).toBe(theme.id);
  }
  await closeAppearancePopover(page);

  // 3) 经典配色浅/深切换与刷新持久化验证
  for (const sample of [
    { mode: '深色', modeVal: 'dark', family: RESTORED_11_CLASSIC_THEMES[0] }, // Tokyo Night
    { mode: '浅色', modeVal: 'light', family: RESTORED_11_CLASSIC_THEMES[5] }, // Gruvbox
    { mode: '深色', modeVal: 'dark', family: RESTORED_11_CLASSIC_THEMES[9] }, // 素笺 (github)
  ]) {
    await switchTheme(page, sample.mode, sample.family.label);
    const beforeReloadBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="topbar"]').first()).toBeVisible({ timeout: 15_000 });
    const after = await page.evaluate(() => ({
      family: localStorage.getItem('cgui-theme-family'),
      mode: localStorage.getItem('cgui-theme'),
      bg: getComputedStyle(document.body).backgroundColor,
    }));
    expect(after.family, `刷新后经典配色 ${sample.family.label} ID 应持久化`).toBe(sample.family.id);
    expect(after.mode, `刷新后明暗模式 ${sample.mode} 应持久化`).toBe(sample.modeVal);
    expect(after.bg, `刷新后画布色应与刷新前一致`).toBe(beforeReloadBg);
  }

  // 4) 写入非法/注入 cgui-theme-family 刷新后安全回退 default 且绝不将脏值写入 DOM 属性
  for (const dirty of ['__nonexistent_family__', 'bad" data-xss="1', '<script>', '   ']) {
    await openHome(page, { cleanStorage: true, initStorage: { 'cgui-theme-family': dirty } });
    const check = await page.evaluate((badVal) => {
      const attrs = {};
      for (const a of document.documentElement.attributes) attrs[a.name] = a.value;
      const hasDirtyAttr = Object.values(attrs).some((v) => v.includes(badVal.trim()) && badVal.trim().length > 0);
      return {
        stored: localStorage.getItem('cgui-theme-family'),
        themeAttr: document.documentElement.getAttribute('data-theme-family') || document.documentElement.getAttribute('data-cgui-theme-family') || '',
        hasDirtyAttr,
      };
    }, dirty);
    expect(check.hasDirtyAttr, `非法值 ${JSON.stringify(dirty)} 绝不得写入 html DOM 属性`).toBe(false);
    expect(
      check.stored === null || check.stored === 'default',
      `非法值 ${JSON.stringify(dirty)} 应安全回退 default，实测 stored=${JSON.stringify(check.stored)}`,
    ).toBe(true);
  }
});

test('T16 [B19a] 全量 26 套 × 浅/深（52 变体）正文/次字/折叠行/语义标签与 5 套深色经典亮强调色主按钮对比度 >= 4.5:1', async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  const failures = [];
  const brightDarkBtnRatios = [];
  const brightIds = new Set(BRIGHT_ACCENT_5_DARK_THEMES.map((t) => t.id));

  const pop = await openAppearancePopover(page, '配色');
  for (const mode of ['浅色', '深色']) {
    await pop.getByRole('button', { name: mode, exact: true }).click();
    await page.waitForTimeout(40);

    for (const fam of ALL_26_THEME_FAMILIES) {
      await pop.getByRole('button', { name: fam.label, exact: true }).click();
      await page.waitForTimeout(35);

      const snap = await page.evaluate(() => {
        const cvs = document.createElement('canvas');
        cvs.width = 1; cvs.height = 1;
        const ctx = cvs.getContext('2d', { willReadFrequently: true });
        const norm = (c) => {
          ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
          const d = ctx.getImageData(0, 0, 1, 1).data;
          return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
        };
        const chainOf = (el) => {
          const arr = [];
          for (let cur = el; cur; cur = cur.parentElement) arr.push(norm(getComputedStyle(cur).backgroundColor));
          return arr;
        };
        const measureEl = (el) => (el ? { fg: norm(getComputedStyle(el).color), chain: chainOf(el) } : null);
        const p = document.querySelector('[data-cgui="message-assistant"] p');
        const fold = document.querySelector('[data-work-group-head]');
        const badge = document.querySelector('[data-cgui="badge-context"]');
        const sendBtn = document.querySelector('[data-cgui="send-btn"]');
        const muted = document.querySelector('[data-cgui="usage-line"]') || document.querySelector('[data-testid="breadcrumb-parent"]');
        return {
          canvas: norm(getComputedStyle(document.body).backgroundColor),
          prose: measureEl(p || document.body),
          muted: measureEl(muted),
          fold: measureEl(fold),
          badge: measureEl(badge),
          sendBtn: measureEl(sendBtn),
        };
      });

      const canvas = parseRgba(snap.canvas);
      const resolveBg = (chain) => {
        let acc = canvas;
        for (let i = chain.length - 1; i >= 0; i -= 1) {
          const c = parseRgba(chain[i]);
          if (c.a > 0.001) acc = compositeOver(c, acc);
        }
        return acc;
      };
      const checkItem = (tag, sample, minRatio = 4.5) => {
        if (!sample) return null;
        const bg = resolveBg(sample.chain);
        const fg = compositeOver(parseRgba(sample.fg), bg);
        const cr = contrastRatio(fg, bg);
        if (cr < minRatio) {
          failures.push(`${mode}/${fam.label}(${fam.id}) ${tag}: ${cr.toFixed(2)} < ${minRatio}`);
        }
        return cr;
      };

      checkItem('正文主墨', snap.prose, 4.5);
      checkItem('次级文字', snap.muted, 4.5);
      checkItem('折叠行文字', snap.fold, 4.5);
      checkItem('语义胶囊标签', snap.badge, 4.5);
      const btnCr = checkItem('主按钮文字', snap.sendBtn, 4.5);
      if (mode === '深色' && brightIds.has(fam.id)) {
        brightDarkBtnRatios.push({ id: fam.id, label: fam.label, ratio: btnCr });
      }
    }
  }
  await closeAppearancePopover(page);

  expect(brightDarkBtnRatios.length, '应完整抽检全部 5 套深色经典亮强调色主题').toBe(5);
  for (const r of brightDarkBtnRatios) {
    expect(r.ratio, `深色亮强调主题「${r.label}」主按钮对比度应 >=4.5:1，实测 ${r.ratio?.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
  }
  expect(failures, `52 变体对比度存在不达标项（共 ${failures.length} 项）：\n${failures.slice(0, 20).join('\n')}`).toEqual([]);
});

test('T17 [B19b] 默认浅/深及 5 套深色经典亮强调色下「有更新 / 下载中 / 待重启」三态更新按钮对比度均 >= 4.5:1', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });

  let dlHoldResolve = null;
  // 通过公开 HTTP 路由与宿主 Tauri updater 接口驱动更新按钮依次进入「有更新」「下载中」「待重启」三态
  await page.route('**/api/version-check', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      currentVersion: '0.3.325',
      latestVersion: '9.9.9',
      hasUpdate: true,
      localBuild: false,
      serverPlatform: 'darwin',
      assets: [{ name: 'CC-GUI_9.9.9_aarch64.dmg', url: 'https://example.invalid/cc.dmg', size: 100 * 1048576 }],
    }),
  }));
  await page.route('**/api/claude-version-check', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ currentVersion: '2.1.358', latestVersion: '2.1.358', hasUpdate: false, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false }),
  }));
  await page.route('**/api/claude-update/status', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'idle', running: false, log: [] }),
  }));
  await page.route('**/api/claude-installs', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ installs: [{ method: 'native', path: '/usr/local/bin/claude', version: '2.1.358', active: true }], overridden: false, overrideDead: false }),
  }));
  await page.route('**/api/claude-update-channel', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ channel: 'native', explicit: null }),
  }));

  let tauriReadyTrigger = false;
  await page.addInitScript(() => {
    const cbs = new Map();
    let seq = 0;
    window.__r325bHoldDownload = true;
    window.__r325bFinishDownload = null;
    window.__TAURI_INTERNALS__ = {
      transformCallback(cb) { seq += 1; cbs.set(seq, cb); return seq; },
      unregisterCallback(id) { cbs.delete(id); },
      async invoke(cmd, args) {
        if (cmd === 'plugin:updater|check') {
          return { rid: 301, currentVersion: '0.3.325', version: '9.9.9', date: '', body: '', rawJson: {} };
        }
        if (cmd === 'plugin:updater|download_and_install') {
          const chId = args?.onEvent?.id ?? args?.onEvent;
          const emit = (ev) => {
            const cb = cbs.get(chId);
            if (typeof cb === 'function') cb(ev);
          };
          emit({ event: 'Started', data: { contentLength: 1000 } });
          emit({ event: 'Progress', data: { chunkLength: 420 } });
          if (window.__r325bHoldDownload) {
            await new Promise((resolve) => { window.__r325bFinishDownload = resolve; });
          }
          emit({ event: 'Finished', data: {} });
          return null;
        }
        if (cmd === 'restart_app') return null;
        return null;
      },
      convertFileSrc: (p) => p,
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    };
  });

  await openHome(page, { cleanStorage: true, skipStubUpdates: true });
  const btn = page.locator('[data-testid="version-update-btn"]').first();
  await expect(btn, '有新版本时更新按钮应呈现「有更新」').toContainText('有更新', { timeout: 15_000 });

  const sampleThemes = [
    { mode: '浅色', family: '默认' },
    { mode: '深色', family: '默认' },
    ...BRIGHT_ACCENT_5_DARK_THEMES.map((t) => ({ mode: '深色', family: t.label })),
  ];

  const auditBtnAcrossThemes = async (stateLabel) => {
    for (const t of sampleThemes) {
      await switchTheme(page, t.mode, t.family);
      await page.waitForTimeout(50);
      const c = await measureContrast(btn);
      expect(
        c.ratio,
        `${t.mode}/${t.family} 下「${stateLabel}」更新按钮对比度应 >=4.5:1（fg=${c.fgHex}, bg=${c.bgHex}, ratio=${c.ratio.toFixed(2)}）`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  };

  // 1) 「有更新」态对比度
  await auditBtnAcrossThemes('有更新');

  // 2) 触发下载进入「下载中」态并保持在 42% 测量对比度
  await switchTheme(page, '浅色', '默认');
  await btn.click();
  const pop = page.locator('[data-testid="version-update-popover"]').first();
  await expect(pop).toBeVisible({ timeout: 5_000 });
  const actionBtn = pop.locator('[data-testid="update-card-gui"]').getByRole('button', { name: /自动更新|立即更新|一键下载|下载/ }).first();
  await expect(actionBtn).toBeVisible({ timeout: 5_000 });
  await actionBtn.click();
  await expect(btn, '下载进行中按钮应进入下载/更新中状态').toContainText(/下载|更新中|%/, { timeout: 10_000 });
  await page.keyboard.press('Escape');
  await auditBtnAcrossThemes('下载中');

  // 3) 放行下载完成进入「待重启」态测量对比度
  await page.evaluate(() => {
    window.__r325bHoldDownload = false;
    if (typeof window.__r325bFinishDownload === 'function') window.__r325bFinishDownload();
  });
  tauriReadyTrigger = true;
  await expect(btn, '下载完成后按钮应进入「待重启」状态').toContainText('待重启', { timeout: 10_000 });
  await auditBtnAcrossThemes('待重启');
  expect(tauriReadyTrigger).toBe(true);
  if (dlHoldResolve) dlHoldResolve();
});
