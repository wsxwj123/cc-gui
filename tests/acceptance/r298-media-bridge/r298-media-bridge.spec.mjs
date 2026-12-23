import { test as base, expect } from '@playwright/test';

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获错误(pageerror)').toEqual([]);
  },
});

// ── 零依赖标准 STORE ZIP 生成器（用于构造公开 .cguiskin / .zip 皮肤包）──
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function mockStatusPayload(overrides = {}) {
  return {
    ok: true,
    available: true,
    playing: true,
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    positionMs: 10000,
    durationMs: 269000,
    hasTimeline: true,
    appId: 'spotify',
    appName: 'Spotify',
    canControl: true,
    platform: 'darwin',
    updatedAt: Date.now(),
    ...overrides,
  };
}

function mockLyricsPayload(overrides = {}) {
  return {
    ok: true,
    disabled: false,
    cached: false,
    synced: true,
    instrumental: false,
    lines: [
      { timeMs: 12300, text: '第一句' },
      { timeMs: 15050, text: '多点句' },
    ],
    plainLyrics: '第一句\n多点句',
    source: 'lrclib',
    ...overrides,
  };
}

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '知道了']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(150);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

async function openApp(page) {
  await page.addInitScript(() => {
    try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ }
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 25_000 });
  await dismissOverlays(page);
}

async function openSkinSection(page) {
  const skinSection = page.locator('[data-cgui-skin-section]');
  if (await skinSection.isVisible().catch(() => false)) return skinSection;
  const skinTab = page.getByRole('tab', { name: '皮肤' });
  if (!(await skinTab.isVisible().catch(() => false))) {
    const themeBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /主题/ }).first();
    await expect(themeBtn, '顶栏主题按钮应可见').toBeVisible({ timeout: 10_000 });
    await themeBtn.click();
    await expect(skinTab, '主题弹层「皮肤」页签应可见').toBeVisible({ timeout: 10_000 });
  }
  await skinTab.click();
  await expect(skinSection, '皮肤区应可见').toBeVisible({ timeout: 10_000 });
  return skinSection;
}

async function ensureDevSkinsEnabled(page) {
  const skinSection = await openSkinSection(page);
  const checkbox = skinSection.locator('input[type="checkbox"]').first();
  await expect(checkbox, '开发者皮肤(本机)开关应可见').toBeVisible({ timeout: 10_000 });
  if (!(await checkbox.isChecked())) {
    await checkbox.click({ force: true });
    const confirmBtn = page.getByRole('button', { name: '我明白,启用', exact: true });
    await expect.poll(async () => {
      if (await confirmBtn.isVisible().catch(() => false)) return 'confirm';
      if (await checkbox.isChecked().catch(() => false)) return 'checked';
      return 'wait';
    }, { timeout: 10_000 }).not.toBe('wait');
    if (await confirmBtn.isVisible().catch(() => false)) {
      await confirmBtn.click();
    }
  }
  const reopened = await openSkinSection(page);
  await expect(reopened.locator('input[type="checkbox"]').first()).toBeChecked({ timeout: 10_000 });
  return reopened;
}

async function openSettings(page) {
  const search = page.getByPlaceholder(/搜索设置/).first();
  const combo = process.platform === 'darwin' ? 'Meta+0' : 'Control+0';
  let attempt = 0;
  await expect(async () => {
    if (await search.isVisible().catch(() => false)) return;
    attempt += 1;
    if (attempt % 2 === 1) await page.locator('[data-cgui="settings-btn"]').first().click({ timeout: 3000 }).catch(() => {});
    else await page.keyboard.press(combo);
    await expect(search).toBeVisible({ timeout: 4000 });
  }, '设置面板应打开').toPass({ timeout: 30_000 });
  return search;
}

async function installVisibilityShim(page) {
  await page.addInitScript(() => {
    let vis = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => vis,
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => vis !== 'visible',
    });
    window.__r298SetVisibility = (next) => {
      vis = next;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
}

// ── T14 (M14) ───────────────────────────────────────────────────────────────
test('T14 [M14] window.__cguiMedia 不可写/不可配置/冻结，返回状态、歌词与异常降级对象均深冻结', async ({ page }) => {
  await page.route('**/api/media/status*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(mockStatusPayload()),
  }));
  let lyricsMode = 'ok';
  await page.route('**/api/media/lyrics*', (route) => {
    if (lyricsMode === 'rate') {
      return route.fulfill({
        status: 429,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'RATE_LIMITED', error: 'too many', retryAfterMs: 1000 }),
      });
    }
    if (lyricsMode === 'abort') return route.abort('failed');
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(mockLyricsPayload()),
    });
  });
  await page.route('**/api/media/control*', (route) => route.abort('failed'));
  await page.route('**/api/media/open*', (route) => route.abort('failed'));

  await openApp(page);

  const report = await page.evaluate(async () => {
    const m = window.__cguiMedia;
    if (!m) return { exists: false };
    const desc = Object.getOwnPropertyDescriptor(window, '__cguiMedia');
    let overwriteThrew = false;
    try { window.__cguiMedia = null; } catch { overwriteThrew = true; }
    let deleteRes = false;
    try { deleteRes = delete window.__cguiMedia; } catch { deleteRes = false; }
    try { m.version = 999; } catch { /* 预期冻结 */ }

    const st0 = m.getState();
    const stRef = await m.refresh();
    try { stRef.title = 'TAMPERED'; } catch { /* 预期冻结 */ }
    const stAfter = m.getState();

    const lyr = await m.getLyrics({ title: '晴天', artist: '周杰伦' });
    let pushThrew = false;
    try { lyr.lines.push({ timeMs: 0, text: 'x' }); } catch { pushThrew = true; }
    try { lyr.lines[0].text = 'TAMPERED'; } catch { /* 预期冻结 */ }

    const ctrlFail = await m.toggle();
    const openFail = await m.openApp('auto');

    return {
      exists: true,
      sameRef: window.__cguiMedia === m,
      version: m.version,
      frozen: Object.isFrozen(m),
      writable: desc?.writable,
      configurable: desc?.configurable,
      overwriteThrew,
      deleteRes,
      st0Frozen: Object.isFrozen(st0),
      stRefFrozen: Object.isFrozen(stRef),
      stTitlePreserved: stAfter.title === '晴天',
      lyrFrozen: Object.isFrozen(lyr),
      linesFrozen: Object.isFrozen(lyr.lines),
      itemsFrozen: lyr.lines.every((x) => Object.isFrozen(x)),
      firstTextPreserved: lyr.lines[0]?.text === '第一句',
      pushThrew,
      ctrlFailFrozen: Object.isFrozen(ctrlFail) && ctrlFail.ok === false,
      openFailFrozen: Object.isFrozen(openFail) && openFail.ok === false,
    };
  });

  expect(report.exists, '页面加载后应存在 window.__cguiMedia').toBe(true);
  expect(report.sameRef).toBe(true);
  expect(report.version).toBe(1);
  expect(report.frozen).toBe(true);
  expect(report.writable).toBe(false);
  expect(report.configurable).toBe(false);
  expect(report.deleteRes).toBe(false);
  expect(report.st0Frozen).toBe(true);
  expect(report.stRefFrozen).toBe(true);
  expect(report.stTitlePreserved).toBe(true);
  expect(report.lyrFrozen).toBe(true);
  expect(report.linesFrozen).toBe(true);
  expect(report.itemsFrozen).toBe(true);
  expect(report.firstTextPreserved).toBe(true);
  expect(report.ctrlFailFrozen).toBe(true);
  expect(report.openFailFrozen).toBe(true);

  // 验证 429 与断网时 getLyrics 安全 resolve 深冻结降级对象
  lyricsMode = 'rate';
  const rateRes = await page.evaluate(async () => {
    const r = await window.__cguiMedia.getLyrics({ title: '限流测试曲目' });
    return { r, frozen: Object.isFrozen(r), linesFrozen: Object.isFrozen(r?.lines) };
  });
  expect(rateRes.frozen).toBe(true);
  expect(rateRes.linesFrozen).toBe(true);
  expect(rateRes.r).toMatchObject({
    ok: true, disabled: false, cached: false, synced: false, instrumental: false, lines: [], plainLyrics: null, source: null, code: 'LYRICS_UNAVAILABLE',
  });

  lyricsMode = 'abort';
  const abortRes = await page.evaluate(async () => {
    const r = await window.__cguiMedia.getLyrics({ title: '断网测试曲目' });
    return { r, frozen: Object.isFrozen(r), linesFrozen: Object.isFrozen(r?.lines) };
  });
  expect(abortRes.frozen).toBe(true);
  expect(abortRes.linesFrozen).toBe(true);
  expect(abortRes.r).toMatchObject({
    ok: true, disabled: false, cached: false, synced: false, instrumental: false, lines: [], plainLyrics: null, source: null, code: 'LYRICS_UNAVAILABLE',
  });
});

// ── T15 (M15) ───────────────────────────────────────────────────────────────
test('T15 [M15] 零订阅零开销：页面加载后 10 秒内向 /api/media/status 请求数为 0', async ({ page }) => {
  let statusHits = 0;
  page.on('request', (req) => {
    if (req.url().includes('/api/media/status')) statusHits += 1;
  });

  await openApp(page);
  const ready = await page.evaluate(() => {
    if (!window.__cguiMedia || typeof window.__cguiMedia.subscribe !== 'function') return false;
    // 传入非函数应返回空函数且不启动轮询
    const u1 = window.__cguiMedia.subscribe(null);
    const u2 = window.__cguiMedia.subscribe('not-fn');
    if (typeof u1 !== 'function' || typeof u2 !== 'function') return false;
    u1();
    u2();
    return true;
  });
  expect(ready, 'window.__cguiMedia.subscribe 必须已就绪').toBe(true);

  await page.waitForTimeout(10_500);
  expect(statusHits, '无活跃订阅者持续 10 秒内 /api/media/status 请求数必须为 0').toBe(0);
});

// ── T16 (M16) ───────────────────────────────────────────────────────────────
test('T16 [M16] subscribe 可见/隐藏切换停启与 hidden 态订阅唤醒全生命周期', async ({ page }) => {
  await installVisibilityShim(page);
  let reqCount = 0;
  await page.route('**/api/media/status*', (route) => {
    reqCount += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(mockStatusPayload({ title: `Track-${reqCount}`, updatedAt: Date.now() })),
    });
  });

  await openApp(page);
  expect(await page.evaluate(() => Boolean(window.__cguiMedia?.subscribe)), 'window.__cguiMedia 应存在').toBe(true);

  // 场景 ①：可见态订阅 → 立即刷新 + 3000ms 轮询 → hidden 停轮询 → visible 立即刷新并恢复 → unsub 清零
  await page.evaluate(() => {
    window.__r298Calls = [];
    window.__r298Unsub1 = window.__cguiMedia.subscribe((s) => {
      window.__r298Calls.push({ title: s.title, frozen: Object.isFrozen(s) });
    });
  });
  await expect.poll(() => reqCount, { timeout: 3000, message: '可见态 0→1 订阅应立即刷新' }).toBeGreaterThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => window.__r298Calls.length), { timeout: 3000 }).toBeGreaterThanOrEqual(1);
  expect(await page.evaluate(() => window.__r298Calls[0]?.frozen)).toBe(true);

  const afterFirst = reqCount;
  await page.waitForTimeout(3600);
  expect(reqCount, '可见态应按 3000ms 周期轮询').toBeGreaterThan(afterFirst);

  await page.evaluate(() => window.__r298SetVisibility('hidden'));
  await page.waitForTimeout(200);
  const atHidden = reqCount;
  await page.waitForTimeout(3800);
  expect(reqCount, '页面 hidden 期间必须停止后台轮询').toBe(atHidden);

  await page.evaluate(() => window.__r298SetVisibility('visible'));
  await expect.poll(() => reqCount, { timeout: 2000, message: '切回 visible 应立即刷新一次' }).toBeGreaterThan(atHidden);
  const afterResume = reqCount;
  await page.waitForTimeout(3600);
  expect(reqCount, '切回 visible 后应恢复 3000ms 轮询').toBeGreaterThan(afterResume);

  await page.evaluate(() => {
    window.__r298Unsub1();
    window.__r298Unsub1(); // 幂等验证
  });
  await page.waitForTimeout(200);
  const afterUnsub1 = reqCount;
  await page.waitForTimeout(3800);
  expect(reqCount, 'unsub() 后轮询必须立即归零停止').toBe(afterUnsub1);

  // 场景 ②：hidden 态订阅 → 0 请求 → 切回 visible 立即唤醒并启动 3000ms 轮询 → unsub 清零
  await page.evaluate(() => {
    window.__r298SetVisibility('hidden');
    window.__r298Calls2 = 0;
    window.__r298Unsub2 = window.__cguiMedia.subscribe(() => { window.__r298Calls2 += 1; });
  });
  const atHiddenSub = reqCount;
  await page.waitForTimeout(3600);
  expect(reqCount, 'hidden 态订阅期间请求数须为 0').toBe(atHiddenSub);

  await page.evaluate(() => window.__r298SetVisibility('visible'));
  await expect.poll(() => reqCount, { timeout: 2000, message: 'hidden 态订阅切回 visible 须立即自动刷新' }).toBeGreaterThan(atHiddenSub);
  await expect.poll(() => page.evaluate(() => window.__r298Calls2), { timeout: 2000 }).toBeGreaterThanOrEqual(1);
  const afterWake = reqCount;
  await page.waitForTimeout(3600);
  expect(reqCount, '切回 visible 唤醒后须启动 3000ms 轮询').toBeGreaterThan(afterWake);

  await page.evaluate(() => window.__r298Unsub2());
  await page.waitForTimeout(200);
  const afterUnsub2 = reqCount;
  await page.waitForTimeout(3600);
  expect(reqCount, '场景② unsub() 后轮询须归零').toBe(afterUnsub2);
});

// ── T17 (M17) ───────────────────────────────────────────────────────────────
test('T17 [M17] T2 皮肤未在卸载器调用 unsub() 时，停用/切换皮肤后宿主兜底清零轮询', async ({ page }) => {
  let reqCount = 0;
  await page.route('**/api/media/status*', (route) => {
    reqCount += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(mockStatusPayload({ title: `LeakCheck-${reqCount}` })),
    });
  });

  await openApp(page);
  expect(await page.evaluate(() => Boolean(window.__cguiMedia?.subscribe)), 'window.__cguiMedia 应存在').toBe(true);

  const skinSection = await ensureDevSkinsEnabled(page);
  await skinSection.getByRole('button', { name: /导入|生成/ }).first().click();
  const dialog = page.locator('[data-cgui-skin-dialog]');
  await expect(dialog).toBeVisible({ timeout: 10_000 });

  const leakZip = makeZip({
    'skin.json': JSON.stringify({
      format: 'cgui-skin/1',
      tier: 2,
      name: 'R298泄露订阅皮肤',
      light: { vars: { '--color-accent': '#2563EB' } },
      dark: { vars: { '--color-accent': '#60A5FA' } },
    }, null, 2),
    'client.js': `
      window.__r298LeakHits = 0;
      window.__cguiMedia.subscribe(function () {
        window.__r298LeakHits += 1;
      });
      // 故意不退订，验证宿主兜底清理
      window.__cguiSkinDispose = function () {};
    `,
  });

  const fileInput = dialog.locator('input[type="file"][accept*=".cguiskin"]').first();
  await fileInput.setInputFiles({ name: 'r298-leak.cguiskin', mimeType: 'application/zip', buffer: leakZip });
  await expect(dialog, '合法 T2 皮肤包应导入成功').toContainText('已导入「R298泄露订阅皮肤」', { timeout: 10_000 });

  // 关闭对话框，激活刚导入的皮肤
  await dialog.locator('button').first().click();
  const openedSec = await openSkinSection(page);
  const card = openedSec.locator('div').filter({ hasText: 'R298泄露订阅皮肤' }).filter({ has: page.getByRole('button', { name: /试穿|应用/ }) }).last();
  await expect(card, '导入的泄露订阅测试皮肤应出现在列表').toBeVisible({ timeout: 10_000 });
  await card.getByRole('button', { name: /试穿|应用/ }).first().click();

  await expect.poll(() => reqCount, { timeout: 8000, message: '皮肤激活后应开始订阅并请求 /api/media/status' }).toBeGreaterThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => window.__r298LeakHits || 0), { timeout: 8000 }).toBeGreaterThanOrEqual(1);

  // 停用皮肤：若弹层存在「还原默认」「停用」「关闭」「退出试穿」等按钮则点击，否则关闭开发者皮肤总开关或切换回无皮肤
  const secForOff = await openSkinSection(page);
  const offBtn = secForOff.getByRole('button', { name: /停用|还原|关闭皮肤|退出试穿|恢复默认|不使用/ }).first();
  if (await offBtn.isVisible().catch(() => false)) {
    await offBtn.click();
  } else {
    // 取消勾选开发者皮肤开关会卸载 T2 皮肤
    const devToggle = secForOff.locator('input[type="checkbox"]').first();
    await devToggle.click({ force: true });
  }

  await page.waitForTimeout(400);
  const reqAfterOff = reqCount;
  const hitsAfterOff = await page.evaluate(() => window.__r298LeakHits || 0);
  await page.waitForTimeout(4200);
  expect(reqCount, '皮肤停用后宿主必须兜底停止后台 /api/media/status 轮询').toBe(reqAfterOff);
  expect(await page.evaluate(() => window.__r298LeakHits || 0), '皮肤停用后泄露的订阅回调不得再被触发').toBe(hitsAfterOff);
});

// ── T18 (M18) ───────────────────────────────────────────────────────────────
test('T18 [M18] 有/无时间线播放递增、暂停定格、恢复续算与无曲目归零', async ({ page }) => {
  let current = mockStatusPayload({
    available: true, playing: true, title: '有时间线曲目', positionMs: 10_000, durationMs: 200_000, hasTimeline: true,
  });
  await page.route('**/api/media/status*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ...current, updatedAt: Date.now() }),
  }));

  await openApp(page);
  expect(await page.evaluate(() => Boolean(window.__cguiMedia?.refresh)), 'window.__cguiMedia 应存在').toBe(true);

  // 1) hasTimeline: true 播放 1 秒递增，暂停后定格
  await page.evaluate(() => window.__cguiMedia.refresh());
  await page.waitForTimeout(1100);
  const t1 = await page.evaluate(() => window.__cguiMedia.getState());
  expect(t1.hasTimeline).toBe(true);
  expect(t1.positionMs, '有时间线播放 1s 后 positionMs 应平滑递增').toBeGreaterThanOrEqual(10_700);
  expect(t1.positionMs).toBeLessThanOrEqual(12_500);
  expect(t1.estimatedPositionMs).toBe(t1.positionMs);

  current = mockStatusPayload({
    available: true, playing: false, title: '有时间线曲目', positionMs: 11_200, durationMs: 200_000, hasTimeline: true,
  });
  await page.evaluate(() => window.__cguiMedia.refresh());
  await page.waitForTimeout(900);
  const t2 = await page.evaluate(() => window.__cguiMedia.getState());
  expect(t2.positionMs, '有时间线暂停时 positionMs 应定格').toBe(11_200);

  // 2) hasTimeline: false 播放 2s → 暂停 3s（定格）→ 恢复播放 1s（续增）→ 无曲目（归零）
  current = mockStatusPayload({
    available: true, playing: true, title: '无时间线曲目', artist: '歌手B', positionMs: 0, durationMs: 0, hasTimeline: false, appId: 'netease', appName: 'NeteaseMusic',
  });
  await page.evaluate(async () => {
    await window.__cguiMedia.refresh();
    window.__cguiMedia.setLyricOffset(1200);
  });
  await page.waitForTimeout(2000);
  const ntPlay = await page.evaluate(() => window.__cguiMedia.getState());
  expect(ntPlay.hasTimeline).toBe(false);
  expect(ntPlay.estimatedPositionMs, '无时间线播放 2s 后 estimatedPositionMs 应约 2000ms').toBeGreaterThanOrEqual(1500);
  expect(ntPlay.estimatedPositionMs).toBeLessThanOrEqual(2900);

  current = { ...current, playing: false };
  await page.evaluate(() => window.__cguiMedia.refresh());
  const frozenPos = await page.evaluate(() => window.__cguiMedia.getState().estimatedPositionMs);
  await page.waitForTimeout(3000);
  const afterPause = await page.evaluate(() => window.__cguiMedia.getState().estimatedPositionMs);
  expect(afterPause, '无时间线暂停 3s 期间 estimatedPositionMs 必须定格不变').toBe(frozenPos);

  current = { ...current, playing: true };
  await page.evaluate(() => window.__cguiMedia.refresh());
  await page.waitForTimeout(1000);
  const afterResume = await page.evaluate(() => window.__cguiMedia.getState().estimatedPositionMs);
  expect(afterResume - frozenPos, '恢复播放 1s 后应从定格处续增约 1000ms').toBeGreaterThanOrEqual(600);
  expect(afterResume - frozenPos).toBeLessThanOrEqual(1800);

  current = mockStatusPayload({
    available: false, playing: false, title: '', artist: '', album: '', positionMs: 0, durationMs: 0, hasTimeline: false, appId: null, appName: '', canControl: false,
  });
  await page.evaluate(() => window.__cguiMedia.refresh());
  const cleared = await page.evaluate(() => ({
    st: window.__cguiMedia.getState(),
    offset: window.__cguiMedia.getLyricOffset(),
  }));
  expect(cleared.st.estimatedPositionMs, '无曲目时 estimatedPositionMs 须归零').toBe(0);
  expect(cleared.st.lyricOffsetMs, '无曲目时 lyricOffsetMs 须归零').toBe(0);
  expect(cleared.offset, '无曲目时 getLyricOffset() 须归零').toBe(0);
});

// ── T19 (M19) ───────────────────────────────────────────────────────────────
test('T19 [M19] getCurrentLyricIndex 边界匹配、setLyricOffset NaN/夹持与切歌归零', async ({ page }) => {
  let trackTitle = '曲目A';
  await page.route('**/api/media/status*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(mockStatusPayload({ title: trackTitle, playing: false, positionMs: 4600 })),
  }));

  await openApp(page);
  const res = await page.evaluate(async () => {
    const m = window.__cguiMedia;
    if (!m) return { exists: false };
    await m.refresh();
    const lines = [
      { timeMs: 1000, text: '句1' },
      { timeMs: 5000, text: '句2' },
      { timeMs: 10000, text: '句3' },
    ];
    const normal = [500, 1000, 7500, 12000].map((positionMs) => m.getCurrentLyricIndex(lines, { positionMs }));
    const invalidLines = [null, undefined, {}, []].map((x) => m.getCurrentLyricIndex(x, { positionMs: 5000 }));

    const initOffset = m.getLyricOffset();
    const afterNaN = m.setLyricOffset(NaN);
    const afterInf = m.setLyricOffset(Infinity);
    const afterStr = m.setLyricOffset('500');
    const after500 = m.setLyricOffset(500);
    const idxWithOffset = m.getCurrentLyricIndex(lines, { positionMs: 4600 });
    const idxFallbackNaN = m.getCurrentLyricIndex(lines, { positionMs: 4600, offsetMs: NaN });
    const clampedPos = m.setLyricOffset(99999);
    const clampedNeg = m.setLyricOffset(-99999);
    const clampedPos2 = m.setLyricOffset(99999);
    return {
      exists: true,
      normal,
      invalidLines,
      initOffset,
      afterNaN,
      afterInf,
      afterStr,
      after500,
      idxWithOffset,
      idxFallbackNaN,
      clampedPos,
      clampedNeg,
      clampedPos2,
    };
  });

  expect(res.exists, 'window.__cguiMedia 应存在').toBe(true);
  expect(res.normal).toEqual([-1, 0, 1, 2]);
  expect(res.invalidLines).toEqual([-1, -1, -1, -1]);
  expect(res.initOffset).toBe(0);
  expect(res.afterNaN).toBe(0);
  expect(res.afterInf).toBe(0);
  expect(res.afterStr).toBe(0);
  expect(res.after500).toBe(500);
  expect(res.idxWithOffset, '+500 偏移后在 4600ms 应命中下标 1').toBe(1);
  expect(res.idxFallbackNaN, '非法 options.offsetMs 应回退当前偏移').toBe(1);
  expect(res.clampedPos).toBe(30000);
  expect(res.clampedNeg).toBe(-30000);
  expect(res.clampedPos2).toBe(30000);

  // 切歌后 lyricOffsetMs 须自动归零
  trackTitle = '曲目B';
  const afterSwitch = await page.evaluate(async () => {
    await window.__cguiMedia.refresh();
    return { offset: window.__cguiMedia.getLyricOffset(), stateOffset: window.__cguiMedia.getState().lyricOffsetMs };
  });
  expect(afterSwitch.offset).toBe(0);
  expect(afterSwitch.stateOffset).toBe(0);
});

// ── T20 (M20 + AI 皮肤提示词) ───────────────────────────────────────────────
test('T20 [M20] 含 fetch( 的 T2 皮肤被静态校验拒载，仅用 window.__cguiMedia 的皮肤正常装载，且 AI 皮肤提示词包含媒体桥规范', async ({ page }) => {
  await page.route('**/api/media/status*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(mockStatusPayload()),
  }));

  await openApp(page);
  const skinSection = await ensureDevSkinsEnabled(page);

  // 1) 检查 AI 皮肤提示词包含 window.__cguiMedia 与 __cguiSkinDispose 与禁用 fetch/XHR/WS 说明
  await skinSection.getByRole('button', { name: /导入|生成/ }).first().click();
  const dialog = page.locator('[data-cgui-skin-dialog]');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole('button', { name: /提示词/ }).first().click();
  const promptText = await dialog.locator('pre').first().innerText();
  expect(promptText, 'AI 皮肤提示词应包含 window.__cguiMedia').toContain('window.__cguiMedia');
  expect(promptText, 'AI 皮肤提示词应包含 lyricOffsetMs 字段说明').toContain('lyricOffsetMs');
  expect(promptText, 'AI 皮肤提示词应保留 window.__cguiSkinDispose 规范').toContain('window.__cguiSkinDispose');
  expect(promptText, 'AI 皮肤提示词应保留禁用 fetch/XMLHttpRequest/WebSocket 说明').toMatch(/fetch.*XMLHttpRequest.*WebSocket|XMLHttpRequest/i);

  // 2) 导入含 fetch('/api/media/status') 的 T2 皮肤应被静态校验拒载
  const badZip = makeZip({
    'skin.json': JSON.stringify({
      format: 'cgui-skin/1',
      tier: 2,
      name: 'R298恶意Fetch皮肤',
      light: { vars: { '--color-accent': '#EF4444' } },
      dark: { vars: { '--color-accent': '#F87171' } },
    }, null, 2),
    'client.js': `
      fetch('/api/media/status').then(function (r) { return r.json(); });
      window.__cguiSkinDispose = function () {};
    `,
  });
  const fileInput = dialog.locator('input[type="file"][accept*=".cguiskin"]').first();
  await fileInput.setInputFiles({ name: 'r298-bad-fetch.cguiskin', mimeType: 'application/zip', buffer: badZip });
  await expect(dialog, '含 fetch( 的 T2 皮肤必须被静态校验拒绝').toContainText('已拒绝载入', { timeout: 10_000 });
  expect(await dialog.innerText()).not.toContain('已导入「R298恶意Fetch皮肤」');

  // 3) 导入仅用 window.__cguiMedia 的合法 T2 皮肤可正常导入并装载运行
  const goodZip = makeZip({
    'skin.json': JSON.stringify({
      format: 'cgui-skin/1',
      tier: 2,
      name: 'R298合规媒体皮肤',
      light: { vars: { '--color-accent': '#10B981' } },
      dark: { vars: { '--color-accent': '#34D399' } },
    }, null, 2),
    'client.js': `
      var unsub = window.__cguiMedia.subscribe(function (st) {
        document.documentElement.setAttribute('data-r298-good-skin', st.title || 'ok');
      });
      window.__cguiSkinDispose = function () {
        if (typeof unsub === 'function') unsub();
        document.documentElement.removeAttribute('data-r298-good-skin');
      };
    `,
  });
  await fileInput.setInputFiles({ name: 'r298-good-media.cguiskin', mimeType: 'application/zip', buffer: goodZip });
  await expect(dialog, '仅用 window.__cguiMedia 的合法皮肤应导入成功').toContainText('已导入「R298合规媒体皮肤」', { timeout: 10_000 });

  await dialog.locator('button').first().click();
  const openedSec = await openSkinSection(page);
  expect(await openedSec.innerText(), '被拒载的恶意皮肤不得出现在皮肤列表').not.toContain('R298恶意Fetch皮肤');
  const goodCard = openedSec.locator('div').filter({ hasText: 'R298合规媒体皮肤' }).filter({ has: page.getByRole('button', { name: /试穿|应用/ }) }).last();
  await expect(goodCard).toBeVisible({ timeout: 10_000 });
  await goodCard.getByRole('button', { name: /试穿|应用/ }).first().click();

  await expect.poll(
    () => page.evaluate(() => document.documentElement.getAttribute('data-r298-good-skin')),
    { timeout: 10_000, message: '合规媒体皮肤脚本应成功装载执行并收到媒体状态' },
  ).toBe('晴天');
});

// ── T21 (M21) ───────────────────────────────────────────────────────────────
test('T21 [M21] 设置首页签搜索「歌词」定位开关、关闭即时清前端缓存与在途防回写、双标签页同步与 500 回滚', async ({ context, page }) => {
  // 确保后端开关初始为 true
  await page.request.put('/api/prefs/media-lyrics', { data: { enabled: true } }).catch(() => {});

  let releaseSlow = null;
  await page.route('**/api/media/lyrics*', async (route) => {
    const url = new URL(route.request().url());
    const title = url.searchParams.get('title') || '';
    if (title === '慢查询曲目') {
      await new Promise((res) => { releaseSlow = res; });
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(mockLyricsPayload({ lines: [{ timeMs: 1000, text: '延迟返回句' }] })),
      });
    }
    if (title === '缓存曲目') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(mockLyricsPayload({ lines: [{ timeMs: 2000, text: '已缓存句' }] })),
      });
    }
    return route.continue();
  });

  await openApp(page);
  const search = await openSettings(page);

  // 1) 在设置搜索框搜「歌词」「lrclib」「音乐」「媒体」均能定位到联网歌词设置项
  for (const kw of ['歌词', 'lrclib', '音乐', '媒体']) {
    await search.fill(kw);
    const hit = page.locator('button').filter({ hasText: /歌词/ }).first();
    await expect(hit, `设置搜索「${kw}」应命中歌词设置项`).toBeVisible({ timeout: 5_000 });
  }
  await search.fill('歌词');
  await page.locator('button').filter({ hasText: /歌词/ }).first().click();

  // 定位包含 lrclib.net 隐私说明的设置组与 switch 按钮
  const locateLyricsSwitch = (p) => {
    const group = p.locator('div, section').filter({ hasText: 'lrclib.net' }).filter({ has: p.getByRole('switch') }).last();
    return { group, sw: group.getByRole('switch').first() };
  };

  const { group: group1, sw: sw1 } = locateLyricsSwitch(page);
  await expect(group1, '设置组应显示 lrclib.net 隐私说明').toBeVisible({ timeout: 10_000 });
  const descText = await group1.innerText();
  expect(descText).toContain('lrclib.net');
  expect(descText, '隐私说明应告知不上传账号/Cookie/聊天内容').toMatch(/账号|Cookie|聊天/);
  expect(descText, '隐私说明应告知歌词仅内存缓存不落盘').toMatch(/内存|不落盘/);
  await expect(sw1, '初始默认应为开启态').toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });

  // 2) 打开第二个标签页 page2 并打开同一设置开关
  const page2 = await context.newPage();
  await openApp(page2);
  await openSettings(page2);
  const { sw: sw2 } = locateLyricsSwitch(page2);
  await expect(sw2, '标签页 2 初始应为开启态').toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });

  // 3) 在 page1 先命中单曲缓存，再发起慢查询在途，同时点击关闭开关
  const cachedFirst = await page.evaluate(() => window.__cguiMedia.getLyrics({ title: '缓存曲目' }));
  expect(cachedFirst.synced, '前置：开启态应拿到同步歌词').toBe(true);

  await page.evaluate(() => {
    window.__r298SlowPromise = window.__cguiMedia.getLyrics({ title: '慢查询曲目' });
  });
  await expect.poll(() => Boolean(releaseSlow), { timeout: 5_000, message: '慢查询请求应已进入在途状态' }).toBe(true);

  await sw1.click();
  await expect(sw1, '点击后标签页 1 开关应变为关闭').toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });

  // 释放旧在途慢响应，校验不会回写缓存，且查旧缓存曲目和慢查询曲目均立即返回 disabled: true
  releaseSlow();
  const afterOff = await page.evaluate(async () => {
    const slowRes = await window.__r298SlowPromise;
    const reCached = await window.__cguiMedia.getLyrics({ title: '缓存曲目' });
    const reSlow = await window.__cguiMedia.getLyrics({ title: '慢查询曲目' });
    return { slowRes, reCached, reSlow };
  });
  expect(afterOff.slowRes.disabled, '开关关闭后旧在途查询应返回 disabled: true').toBe(true);
  expect(afterOff.reCached.disabled, '开关关闭后先前缓存曲目必须立即失效返回 disabled: true').toBe(true);
  expect(afterOff.reCached.lines).toEqual([]);
  expect(afterOff.reSlow.disabled, '旧在途慢响应不得回写缓存').toBe(true);

  // 4) 标签页 2 实时通过 WS 广播同步为关闭，且查歌词立即返回 disabled: true
  await expect(sw2, '标签页 2 应实时同步为关闭态').toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });
  const p2Lyrics = await page2.evaluate(() => window.__cguiMedia.getLyrics({ title: '晴天' }));
  expect(p2Lyrics.disabled, '标签页 2 同步关闭后查歌词应返回 disabled: true').toBe(true);
  await page2.close();

  // 5) 模拟保存 500 失败：开关回滚原值并显示错误提示
  await page.route('**/api/prefs/media-lyrics', (route) => {
    if (route.request().method() === 'PUT') {
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存失败，请重试' }),
      });
    }
    return route.continue();
  });
  await sw1.click();
  await expect(sw1, 'PUT 500 保存失败后开关必须回滚为原值 false').toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });
  await expect(page.locator('body'), '保存失败应展示错误提示').toContainText(/保存失败|失败/, { timeout: 5_000 });
});
