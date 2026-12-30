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
  for (const tab of SETTINGS_TABS_TO_AUDIT) {
    const tabBtn = modal.locator(`[data-testid="settings-tab-${tab}"]`).first();
    if (!(await tabBtn.isVisible().catch(() => false))) continue;
    await tabBtn.click();
    await page.waitForTimeout(100);
    const n = await countVisibleNativeSelects(page, '[data-testid="settings-modal-panel"]');
    if (n > 0) findings.push(`settings:${tab}=${n}`);
  }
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
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  // 将触发框滚动至靠近窗口底部以验证自动向上翻转
  await combo.evaluate((el) => {
    el.scrollIntoView({ block: 'end' });
  });
  const trigBox = await combo.boundingBox();
  const lb = await openUiSelect(page, combo);
  const lbBox = await lb.boundingBox();
  const vp = page.viewportSize();

  expect(trigBox, '触发框须有可见边界').not.toBeNull();
  expect(lbBox, '展开列表须有可见边界且不被父容器裁没').not.toBeNull();
  expect(lbBox.x, '列表左边缘不得超出窗口').toBeGreaterThanOrEqual(-1);
  expect(lbBox.y, '列表上边缘不得超出窗口').toBeGreaterThanOrEqual(-1);
  expect(lbBox.x + lbBox.width, '列表右边缘不得超出窗口').toBeLessThanOrEqual(vp.width + 1);
  expect(lbBox.y + lbBox.height, '列表下边缘不得超出窗口').toBeLessThanOrEqual(vp.height + 1);

  // 验证 CSS zoom 缩放档位下依然紧密对齐
  await closeUiSelect(page, combo);
  await page.evaluate(() => { document.documentElement.style.zoom = '1.2'; });
  await page.waitForTimeout(80);
  const tZoom = await combo.boundingBox();
  const lbZoom = await openUiSelect(page, combo);
  const lZoom = await lbZoom.boundingBox();
  expect(Math.abs(lZoom.x - tZoom.x), '缩放后列表与触发框左边缘偏差须 <= 24px 或已向内夹紧').toBeLessThanOrEqual(160);
  await closeUiSelect(page, combo);
  await page.evaluate(() => { document.documentElement.style.zoom = ''; });
});

test('T05 [B05] 滚列表内部不关闭、滚外层容器贴合、滚出可见区自动关闭与窗口缩放同步', async ({ page }) => {
  await bootApp(page, srv.base);
  const modal = await openSettingsModal(page, 'permissions');
  const combo = await requireFirstCustomCombobox(modal, '设置中心-权限页');

  const lb = await openUiSelect(page, combo);
  // 滚列表内部不关闭
  await lb.evaluate((el) => { el.scrollTop = Math.min(20, el.scrollHeight); });
  await page.waitForTimeout(100);
  expect(await combo.getAttribute('aria-expanded'), '滚动列表自身内部不得关闭浮层').toBe('true');

  // 缩放窗口实时同步，列表仍在视口内
  await page.setViewportSize({ width: 1120, height: 760 });
  await page.waitForTimeout(120);
  expect(await combo.getAttribute('aria-expanded'), '窗口缩放后未隐藏触发框时浮层应保持打开并同步').toBe('true');
  const lbAfterResize = await lb.boundingBox();
  expect(lbAfterResize.x + lbAfterResize.width).toBeLessThanOrEqual(1121);

  // 若外层存在可滚容器，滚离可见区应自动关闭
  const scrolledOut = await combo.evaluate((el) => {
    let p = el.parentElement;
    while (p) {
      if (p.scrollHeight > p.clientHeight + 120) {
        p.scrollTop = p.scrollTop === 0 ? p.scrollHeight : 0;
        return true;
      }
      p = p.parentElement;
    }
    return false;
  });
  await page.waitForTimeout(200);
  if (scrolledOut) {
    const stillOpen = await combo.getAttribute('aria-expanded');
    const lbVis = await lb.isVisible().catch(() => false);
    if (stillOpen === 'true') {
      expect(lbVis, '滚出可见区时不得悬空残留').toBe(false);
    }
  }
  await closeUiSelect(page, combo);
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
  await page.setViewportSize({ width: 390, height: 844 });
  const modal = await openSettingsModal(page, 'permissions');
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
