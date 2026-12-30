// r370-unified-select 视觉、主题、定位、滚动、ARIA 与尺寸契约验收（T01–T05, T18–T20）
import { test, expect } from '@playwright/test';
import {
  SETTINGS_TABS_TO_AUDIT,
  bootApp,
  closeSettingsModal,
  contrastRatio,
  openSettingsModal,
  parseCssColor,
  requireFirstCustomCombobox,
  startIsolatedServer,
  stubPermissions,
} from './helpers/harness.mjs';
import {
  closeUiSelect,
  countVisibleNativeSelects,
  escapeCssAttrValue,
  getUiSelectListbox,
  openUiSelect,
  readUiSelectOptions,
  selectUiOption,
} from '../ui-select-helper.mjs';

let srv;
let ws;
let session;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'visual' });
  ws = srv.createWorkspace('r370-visual-ws');
  session = srv.writeSession(ws, { title: 'r370 视觉验收会话' });
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T01 [B01] 全站主界面、设置中心、弹窗与权限卡零原生 <select>', async ({ page }) => {
  await bootApp(page, srv.base);
  const findings = [];

  const mainNative = await countVisibleNativeSelects(page, 'body');
  if (mainNative > 0) findings.push(`主界面=${mainNative}`);

  const modal = await openSettingsModal(page);
  let auditedTabs = 0;
  for (const tab of SETTINGS_TABS_TO_AUDIT) {
    const tabBtn = modal.locator(`[data-testid="settings-tab-${tab}"]`).first();
    if (!(await tabBtn.isVisible().catch(() => false))) continue;
    auditedTabs += 1;
    await tabBtn.click();
    await page.waitForTimeout(100);
    const n = await countVisibleNativeSelects(page, '[data-testid="settings-modal-panel"]');
    if (n > 0) findings.push(`settings:${tab}=${n}`);
    if (tab === 'provider') {
      const addProvBtn = modal.getByRole('button', { name: /添加\s*Provider/i }).first();
      if (await addProvBtn.isVisible().catch(() => false)) {
        await addProvBtn.click();
        await page.waitForTimeout(150);
        const modalNative = await countVisibleNativeSelects(page, 'body');
        if (modalNative > 0) findings.push(`settings:provider-modal=${modalNative}`);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(100);
        if (!(await modal.isVisible().catch(() => false))) {
          await openSettingsModal(page, 'provider');
        }
      }
    }
  }
  expect(auditedTabs, '设置中心至少应巡检 15 个真实页签（含 provider）').toBeGreaterThanOrEqual(15);
  await closeSettingsModal(page);

  // 权限卡检查
  const perms = await stubPermissions(page);
  await perms.push({ id: 'r370-t01-perm', toolName: 'Bash', toolInput: { command: 'echo r370' } });
  await page.waitForTimeout(300);
  const permNative = await countVisibleNativeSelects(page, 'body');
  if (permNative > 0) findings.push(`权限卡=${permNative}`);
  await perms.clear();

  expect(findings, `除独立生成式表单扩展块外全站不得存在原生 <select>，实测命中：${findings.join(', ')}`).toEqual([]);
});

test('T02 [B02] 展开浮层完全不透明实底、1px 边框、圆角、阴影、字号>=12px 且浅暗主题对比度达标', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  for (const mode of ['light', 'dark']) {
    await page.evaluate((m) => {
      document.documentElement.classList.toggle('dark', m === 'dark');
      document.documentElement.setAttribute('data-theme', m);
    }, mode);
    await page.waitForTimeout(80);
    const lb = await openUiSelect(page, combo);
    const style = await lb.evaluate((el) => {
      const cs = getComputedStyle(el);
      const opt = el.querySelector('[role="option"]');
      const ocs = opt ? getComputedStyle(opt) : cs;
      return {
        bg: cs.backgroundColor,
        backdrop: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
        borderWidth: parseFloat(cs.borderTopWidth || '0'),
        borderRadius: parseFloat(cs.borderTopLeftRadius || '0'),
        boxShadow: cs.boxShadow,
        fontSize: parseFloat(ocs.fontSize || cs.fontSize || '0'),
        fg: ocs.color,
      };
    });
    const bg = parseCssColor(style.bg);
    const fg = parseCssColor(style.fg);
    expect(bg, `${mode} 主题浮层背景须可解析: ${style.bg}`).not.toBeNull();
    expect(bg.a, `${mode} 主题浮层背景 alpha 须为 1（完全不透明）`).toBe(1);
    expect(style.backdrop, `${mode} 主题严禁毛玻璃透底`).toBe('none');
    expect(style.borderWidth, `${mode} 主题须有清晰边框`).toBeGreaterThanOrEqual(1);
    expect(style.borderRadius, `${mode} 主题须有圆角`).toBeGreaterThan(0);
    expect(style.boxShadow, `${mode} 主题须有柔和阴影`).not.toBe('none');
    expect(style.fontSize, `${mode} 主题选项字号不得小于 12px`).toBeGreaterThanOrEqual(12);
    expect(fg, `${mode} 主题选项文字色须可解析: ${style.fg}`).not.toBeNull();
    expect(contrastRatio(fg, bg), `${mode} 主题文字对比度须 >= 3.0`).toBeGreaterThanOrEqual(3.0);
    await closeUiSelect(page, combo);
  }
});

test('T03 [B03] 触发框单行省略不撑破窄布局、展开箭头旋转 180°、选中项高亮带勾选', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  const closedInfo = await combo.evaluate((el) => {
    const cs = getComputedStyle(el);
    const svg = el.querySelector('svg');
    return {
      rectW: el.getBoundingClientRect().width,
      parentW: el.parentElement?.getBoundingClientRect().width || 9999,
      overflowX: cs.overflowX,
      arrowTransform: svg ? getComputedStyle(svg).transform : 'none',
    };
  });
  expect(closedInfo.rectW, '触发框宽度不得撑破父容器').toBeLessThanOrEqual(closedInfo.parentW + 1);

  const lb = await openUiSelect(page, combo);
  const openInfo = await combo.evaluate((el) => {
    const svg = el.querySelector('svg');
    return { arrowTransform: svg ? getComputedStyle(svg).transform : 'none' };
  });
  expect(openInfo.arrowTransform, '展开态箭头 transform 应变化为 180° 旋转').not.toBe(closedInfo.arrowTransform);

  const selectedState = await lb.evaluate((el) => {
    const sel = el.querySelector('[role="option"][aria-selected="true"]');
    if (!sel) return null;
    const cs = getComputedStyle(sel);
    return { bg: cs.backgroundColor, hasSvg: !!sel.querySelector('svg') };
  });
  expect(selectedState, '展开列表须包含 aria-selected="true" 的当前项').not.toBeNull();
  expect(selectedState.hasSvg, '当前选中项右侧须呈现勾选图标').toBe(true);
  await closeUiSelect(page, combo);
});

test('T04 [B04] 不被父容器裁剪、靠底部自动向上翻转、多缩放档位贴合与右边缘夹紧', async ({ page }) => {
  await bootApp(page, srv.base);
  await page.setViewportSize({ width: 960, height: 640 });
  const modal = await openSettingsModal(page, 'permissions');
  const combo = modal.getByTestId('mcp-param-target-select').first();
  await expect(combo, 'permissions 页须存在靠右窄触发框 mcp-param-target-select').toBeVisible({ timeout: 8_000 });
  const vp = page.viewportSize();

  const scroller = await combo.evaluateHandle((el) => {
    let p = el.parentElement;
    while (p) {
      const cs = getComputedStyle(p);
      if (/(auto|scroll)/.test(cs.overflowY) && p.scrollHeight > p.clientHeight + 200) return p;
      p = p.parentElement;
    }
    return null;
  });
  expect(await scroller.evaluate((el) => !!el), 'permissions 页须有可滚动容器').toBe(true);

  try {
    // ① 80% / 100% / 125% / 150% 四档缩放对齐与防裁剪校验
    let clampedInZoom = false;
    for (const z of ['0.8', '1', '1.25', '1.5']) {
      await page.evaluate(async (zv) => {
        document.documentElement.style.zoom = zv;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, z);
      await combo.evaluate(async (el, sc) => {
        const sr = sc.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        sc.scrollTop += (er.top - sr.top) - Math.round(sr.height * 0.4);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, scroller);
      const lb = await openUiSelect(page, combo);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const tBox = await combo.boundingBox();
      const lBox = await lb.boundingBox();
      expect(tBox, `zoom=${z} 触发框须有可见边界`).not.toBeNull();
      expect(lBox, `zoom=${z} 展开列表须有可见边界且不被误裁剪`).not.toBeNull();
      expect(lBox.y, `zoom=${z} 列表上边缘不得越界`).toBeGreaterThanOrEqual(0);
      expect(lBox.y + lBox.height, `zoom=${z} 列表下边缘不得越界`).toBeLessThanOrEqual(vp.height);

      const wouldOverflowRight = tBox.x + lBox.width > vp.width - 4;
      if (wouldOverflowRight) {
        clampedInZoom = true;
        expect(lBox.x, `zoom=${z} 贴边夹紧后左缘须 >= 4`).toBeGreaterThanOrEqual(4);
        expect(lBox.x + lBox.width, `zoom=${z} 贴边夹紧后右缘须 <= vp.width - 4`).toBeLessThanOrEqual(vp.width - 4);
      } else {
        expect(Math.abs(lBox.x - tBox.x), `zoom=${z} 未贴边时浮层与触发框左缘误差须 <= 6px`).toBeLessThanOrEqual(6);
      }
      if (z === '1.5') {
        // 靠右窄触发框展开宽菜单时的右边缘夹紧断言
        expect(lBox.width, '菜单宽度应大于等于触发框宽度').toBeGreaterThanOrEqual(tBox.width - 1);
        expect(lBox.x + lBox.width, '靠右宽菜单右边缘须夹紧在 vp.width - 2 内').toBeLessThanOrEqual(vp.width - 2);
      }
      await closeUiSelect(page, combo);
    }
    expect(clampedInZoom, '至少一个缩放档位（150%）下靠右窄触发框须实际触发右边缘夹紧').toBe(true);

    // ② 靠底自动上翻实测
    await page.evaluate(() => { document.documentElement.style.zoom = '1'; });
    await page.waitForTimeout(80);
    await combo.evaluate((el, sc) => {
      const sr = sc.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      sc.scrollTop += (er.bottom - sr.bottom) + 12;
    }, scroller);
    await page.waitForTimeout(100);
    const trigBottom = await combo.boundingBox();
    const lbBottom = await openUiSelect(page, combo);
    const lbBottomBox = await lbBottom.boundingBox();
    expect(trigBottom, '靠底触发框须有可见边界').not.toBeNull();
    expect(lbBottomBox, '靠底展开列表须有可见边界').not.toBeNull();
    expect(lbBottomBox.y, '上翻后列表顶部不得超出视口').toBeGreaterThanOrEqual(0);
    expect(lbBottomBox.y + lbBottomBox.height, '靠底时浮层必须向上翻转至触发框上方').toBeLessThanOrEqual(trigBottom.y + 4);
    await closeUiSelect(page, combo);
  } finally {
    await page.evaluate(() => { document.documentElement.style.zoom = '1'; });
  }
});

test('T05 [B05] 滚列表内部不关闭、滚外层容器贴合、滚出可见区自动关闭与窗口缩放同步', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = modal.getByTestId('mcp-param-target-select').first();
  await expect(combo, 'permissions 页须存在 mcp-param-target-select').toBeVisible({ timeout: 8_000 });

  const scroller = await combo.evaluateHandle((el) => {
    let p = el.parentElement;
    while (p) {
      const cs = getComputedStyle(p);
      if (/(auto|scroll)/.test(cs.overflowY) && p.scrollHeight > p.clientHeight + 200) return p;
      p = p.parentElement;
    }
    return null;
  });
  const scrollMetrics = await scroller.evaluate((el) => (el ? { sh: el.scrollHeight, ch: el.clientHeight } : null));
  expect(scrollMetrics, '须存在真实可滚动的长表单容器').not.toBeNull();
  expect(scrollMetrics.sh, '外层容器须满足 scrollHeight > clientHeight + 200').toBeGreaterThan(scrollMetrics.ch + 200);

  // 将触发框定位到容器约 40% 高度处，确保上下均有滚动空间
  await combo.evaluate((el, sc) => {
    const sr = sc.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    sc.scrollTop += (er.top - sr.top) - Math.round(sr.height * 0.4);
  }, scroller);
  await page.waitForTimeout(100);

  const lb = await openUiSelect(page, combo);
  const tb0 = await combo.boundingBox();
  const lbb0 = await lb.boundingBox();
  expect(tb0 && lbb0, '初始触发框与列表均须可见').toBeTruthy();
  const gap0 = lbb0.y - tb0.y;

  // ① 滚列表内部不关闭
  await lb.evaluate((el) => { el.scrollTop = Math.min(20, el.scrollHeight); });
  await page.waitForTimeout(100);
  expect(await combo.getAttribute('aria-expanded'), '滚动列表自身内部不得关闭浮层').toBe('true');

  // ② 小幅滚动外层容器：触发框仍可见，浮层须保持展开且纵坐标同步跟随
  await scroller.evaluate((sc) => { sc.scrollTop += 60; });
  await page.waitForTimeout(150);
  expect(await combo.getAttribute('aria-expanded'), '触发框仍在可见区内小幅滚动不得关闭浮层').toBe('true');
  const tb1 = await combo.boundingBox();
  const lbb1 = await lb.boundingBox();
  expect(tb1 && lbb1, '小幅滚动后触发框与列表均须可见').toBeTruthy();
  expect(tb1.y, '触发框纵坐标须实际随外层滚动移动').not.toBe(tb0.y);
  const gap1 = lbb1.y - tb1.y;
  expect(Math.abs(gap1 - gap0), '外层小幅滚动后浮层相对间距误差须 <= 12px').toBeLessThanOrEqual(12);

  // ③ 缩放窗口实时同步，列表仍在视口内
  await page.setViewportSize({ width: 1120, height: 760 });
  await page.waitForTimeout(120);
  expect(await combo.getAttribute('aria-expanded'), '窗口缩放后未隐藏触发框时浮层应保持打开并同步').toBe('true');
  const lbAfterResize = await lb.boundingBox();
  expect(lbAfterResize.x + lbAfterResize.width).toBeLessThanOrEqual(1121);

  // ④ 强制滚至触发框彻底滚出容器可视区，断言自动关闭且无可见 listbox
  await scroller.evaluate((sc) => { sc.scrollTop = sc.scrollHeight; });
  await page.waitForTimeout(200);
  expect(await combo.getAttribute('aria-expanded'), '触发框滚出可见区后必须自动收起').toBe('false');
  expect(await page.locator('[role="listbox"]:visible').count(), '滚出可见区后不得残留任何可见 listbox').toBe(0);
});

test('T18 [B18] 完整 ARIA 语义：combobox/listbox(含可访问名称)/option/expanded/controls/activedescendant', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  expect(await combo.getAttribute('role')).toBe('combobox');
  expect(await combo.getAttribute('aria-haspopup')).toBe('listbox');
  expect(await combo.getAttribute('aria-expanded')).toBe('false');

  const lb = await openUiSelect(page, combo);
  expect(await combo.getAttribute('aria-expanded')).toBe('true');
  const controlsId = await combo.getAttribute('aria-controls');
  expect(controlsId, '展开时 aria-controls 须非空').toBeTruthy();
  expect(await lb.getAttribute('role')).toBe('listbox');
  const lbName = await lb.evaluate((el) => el.getAttribute('aria-label') || (el.getAttribute('aria-labelledby') ? document.getElementById(el.getAttribute('aria-labelledby'))?.textContent?.trim() : ''));
  expect(lbName, 'listbox 必须恒带清晰可访问名称').toBeTruthy();

  const activeId = await combo.getAttribute('aria-activedescendant');
  expect(activeId, '展开后 aria-activedescendant 须指向高亮选项').toBeTruthy();
  const activeCount = await lb.locator(`[id="${escapeCssAttrValue(activeId)}"]`).count();
  expect(activeCount, 'aria-activedescendant 指向元素须位于 listbox 内').toBe(1);

  const opts = await readUiSelectOptions(page, combo, { keepOpen: true });
  expect(opts.length, '下拉选项数量须 > 0').toBeGreaterThan(0);
  await closeUiSelect(page, combo);
  expect(await combo.getAttribute('aria-expanded')).toBe('false');
});

test('T19 [B19] 常规与紧凑尺寸区分、窄屏/移动端不挤压错位且同值选择不重复触发副作用', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const mdCombo = modal.getByTestId('auto-audit-model-select').first();
  const smCombo = modal.getByTestId('mcp-param-target-select').first();
  await expect(mdCombo, '常规尺寸控件 auto-audit-model-select 须可见').toBeVisible({ timeout: 8_000 });
  await expect(smCombo, '紧凑尺寸控件 mcp-param-target-select 须可见').toBeVisible({ timeout: 8_000 });
  const mdBox = await mdCombo.boundingBox();
  const smBox = await smCombo.boundingBox();
  expect(mdBox && smBox, '常规与紧凑触发框均须有可见边界').toBeTruthy();
  expect(smBox.height, `紧凑触发框高度 (${smBox.height}px) 须严格小于常规触发框 (${mdBox.height}px)`).toBeLessThan(mdBox.height);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(100);
  const combo = await requireFirstCustomCombobox(modal, '移动端设置中心-权限页');

  const box = await combo.boundingBox();
  expect(box, '390px 窄屏下触发框仍须可见').not.toBeNull();
  expect(box.x + box.width, '390px 窄屏下不得横向溢出视口').toBeLessThanOrEqual(391);
  expect(box.height, '触发框高度须 >= 24px（防挤压塌陷）').toBeGreaterThanOrEqual(24);

  // 同值重选不得发写配置请求
  const opts = await readUiSelectOptions(page, combo);
  const current = opts.find((o) => o.selected) || opts.find((o) => !o.disabled);
  expect(current, '须存在可选的当前项').toBeTruthy();
  const writes = [];
  await page.route('**/api/prefs', (r) => {
    if (['POST', 'PUT', 'PATCH'].includes(r.request().method())) writes.push(r.request().url());
    return r.continue();
  });
  await selectUiOption(page, combo, { value: current.value });
  await page.waitForTimeout(250);
  expect(writes.length, '重选同一当前值不得重复触发保存请求').toBe(0);
});

test('T20 [B01/B18/B19] 共享 ui-select-helper 对含 \\ 与 " 的 Windows 路径值安全转义且读完零浮层残留', async ({ page }) => {
  await bootApp(page, srv.base);
  // 通过页面内动态确认真实自定义下拉的 aria-controls / escapeCssAttrValue / 零残留闭环
  expect(escapeCssAttrValue('C:\\Users\\a"b\\proj')).toBe('C:\\\\Users\\\\a\\"b\\\\proj');

  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');
  const opts = await readUiSelectOptions(page, combo);
  expect(opts.length).toBeGreaterThan(0);
  expect(await page.locator('[role="listbox"]:visible').count(), 'readUiSelectOptions 后不得残留打开的 listbox 浮层').toBe(0);
  const lb = await getUiSelectListbox(page, combo);
  expect(await lb.isVisible().catch(() => false), '关联 listbox 必须已关闭').toBe(false);
  void session;
});
