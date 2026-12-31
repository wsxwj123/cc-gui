// r390-hotkeys-expand 纯黑盒验收：设置→快捷键速查扩充（6 组/≥30 条/搜索/空态/平台键帽/截图热键当前值）
// 与三条新默认快捷键（⇧⌘H 聚焦输入框、⌘B 左侧栏开关、⌘K 聚焦侧栏搜索）真实生效及门控回归。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  bootApp,
  startIsolatedServer,
} from './helpers/harness.mjs';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const PANEL = '[data-testid="settings-modal-panel"]';

async function openShortcutsTab(page) {
  const footer = page.locator('[data-testid="sidebar-footer"]').first();
  await footer.getByRole('button', { name: /设置/ }).first().click();
  const panel = page.locator(PANEL).first();
  await expect(panel, '设置面板应打开').toBeVisible({ timeout: 12_000 });
  await panel.locator('[data-testid="settings-tab-shortcuts"]').first().click();
  await expect(panel.locator('[data-testid="shortcut-row"]').first(), '快捷键页应列出快捷键条目').toBeVisible({ timeout: 8_000 });
  return panel;
}

async function closeSettings(page) {
  const panel = page.locator(PANEL).first();
  if (await panel.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden({ timeout: 6_000 });
  }
}

async function blurActive(page) {
  await page.evaluate(() => { try { document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch { /* ignore */ } });
}

const activeIsComposer = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return Boolean(a && a.matches && a.matches('textarea[data-cgui="composer-input"]'));
});
const activeIsSidebarSearch = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return Boolean(a && a.tagName === 'INPUT' && String(a.getAttribute('placeholder') || '').includes('搜索工作区'));
});

test('T01 [行为1/2/3/5] 快捷键页扩为五组以上、条目不少于 30 条，补齐漏记快捷键并含三条新默认键', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'r390-t01' });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await bootApp(page, srv.base);
    const panel = await openShortcutsTab(page);

    const titles = await panel.locator('[data-testid="shortcut-group-title"]').allInnerTexts();
    for (const name of ['全局与导航', '分屏与窗格', '对话与输入', '右侧画布与设置', '预览与权限']) {
      expect(titles.some((t) => t.includes(name)), `快捷键页应有分组「${name}」，实际分组：${JSON.stringify(titles)}`).toBe(true);
    }
    expect(titles.length, '分组标题不少于 5 个').toBeGreaterThanOrEqual(5);
    const rows = await panel.locator('[data-testid="shortcut-row"]').count();
    expect(rows, '快捷键条目应不少于 30 条').toBeGreaterThanOrEqual(30);

    const text = await panel.innerText();
    const checks = [
      [/移出.*分屏|分屏.*移出|移出当前分屏窗格/, '移出当前分屏窗格（Delete/Backspace）'],
      [/空闲.*双击|双击.*Esc|清空输入/, '空闲双击 Esc 清空输入'],
      [/撤销/, '撤销 ⌘Z'],
      [/重做/, '重做 ⌘⇧Z / Ctrl+Y'],
      [/窗内检索|窗内搜索|会话内检索|查找/, '窗内检索 ⌘F'],
      [/补全/, 'Tab 补全'],
      [/引用面板|@.*引用/, '@ 引用面板'],
      [/灯箱|切图|上一张|下一张/, '图片灯箱 ←/→'],
      [/制品.*全屏|全屏.*退出/, '制品全屏 Esc'],
      [/同意/, '权限/计划卡 Enter 同意'],
      [/拒绝/, '权限/计划卡 Esc 拒绝'],
      [/聚焦输入框/, '聚焦输入框 ⇧⌘H'],
      [/左侧栏/, '开关左侧栏 ⌘B'],
      [/侧栏搜索|聚焦侧栏/, '聚焦侧栏搜索 ⌘K'],
    ];
    for (const [re, label] of checks) {
      expect(re.test(text), `快捷键页应包含「${label}」条目（正则 ${re}）`).toBe(true);
    }
  } finally {
    await srv.cleanup();
  }
});

test('T02 [行为4] 快捷键页搜索：按动作名/按键字符串过滤、大小写不敏感、无匹配空态、清空恢复', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'r390-t02' });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await bootApp(page, srv.base);
    const panel = await openShortcutsTab(page);
    const input = panel.locator('[data-testid="shortcuts-search-input"]').first();
    await expect(input, '快捷键页应有搜索框').toBeVisible();
    const total = await panel.locator('[data-testid="shortcut-row"]').count();

    // 按动作关键字过滤
    await input.fill('分屏');
    const splitTexts = await panel.locator('[data-testid="shortcut-row"]').allInnerTexts();
    expect(splitTexts.length, '搜索「分屏」应命中条目').toBeGreaterThan(0);
    expect(splitTexts.length, '搜索「分屏」应过滤掉无关条目').toBeLessThan(total);
    expect(splitTexts.join('\n'), '搜索结果应含分屏相关条目').toContain('分屏');
    expect(splitTexts.join('\n'), '搜索结果不应包含「全局截图」').not.toContain('全局截图');

    // 按按键字符串命中（大小写不敏感）
    for (const q of ['cmd+k', 'CMD+K', 'ctrl+k', '⌘K']) {
      await input.fill(q);
      const rows = await panel.locator('[data-testid="shortcut-row"]').allInnerTexts();
      const joined = rows.join('\n');
      expect(rows.length, `按键查询 ${q} 应命中条目`).toBeGreaterThan(0);
      expect(/侧栏搜索|聚焦侧栏/.test(joined), `按键查询 ${q} 应命中「聚焦侧栏搜索」条目，实际：${joined.slice(0, 200)}`).toBe(true);
    }

    // 无匹配空态
    await input.fill('zzzz-no-such-shortcut');
    await expect(panel.locator('[data-testid="shortcuts-empty"]').first(), '无匹配时应显示空态提示').toBeVisible({ timeout: 5_000 });
    const emptyText = await panel.locator('[data-testid="shortcuts-empty"]').first().innerText();
    expect(emptyText, '空态提示应说明没有匹配').toMatch(/没有|未找到|无匹配/);
    expect(await panel.locator('[data-testid="shortcut-row"]').count(), '无匹配时不应渲染任何条目').toBe(0);

    // 清空恢复
    await input.fill('');
    await expect.poll(async () => panel.locator('[data-testid="shortcut-row"]').count(), { timeout: 5_000, message: '清空搜索后应恢复全部条目' }).toBe(total);
    await expect(panel.locator('[data-testid="shortcuts-empty"]')).toHaveCount(0);
  } finally {
    await srv.cleanup();
  }
});

test('T03 [行为6/7/8] 新默认键生效：⇧⌘H 聚焦输入框、⌘B 开关左侧栏、⌘K 聚焦侧栏搜索（收起时先展开）', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'r390-t03' });
  try {
    const ws = srv.createWorkspace('ws-t03');
    const s1 = srv.writeSession(ws, { title: 'R390_T03_阿尔法会话', userText: '你好', assistantText: '收到阿尔法。' });
    srv.writeSession(ws, { title: 'R390_T03_贝塔会话', userText: '你好', assistantText: '收到贝塔。' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await bootApp(page, srv.base);
    await page.locator('[data-cgui="project-row"]').first().click().catch(() => {});
    const row = page.locator('[data-cgui="session-row"]').filter({ hasText: s1.title }).first();
    await row.waitFor({ state: 'visible', timeout: 12_000 });
    await row.click();
    await expect(page.locator('textarea[data-cgui="composer-input"]').first()).toBeVisible({ timeout: 12_000 });

    // ⇧⌘H 聚焦输入框
    await blurActive(page);
    expect(await activeIsComposer(page)).toBe(false);
    await page.keyboard.press(`${MOD}+Shift+H`);
    await expect.poll(() => activeIsComposer(page), { timeout: 5_000, message: '按 ⇧⌘H 后当前窗格输入框应获得焦点' }).toBe(true);

    // ⌘B 开关左侧栏
    const side = page.locator('[data-cgui="sidebar"]').first();
    const b0 = await side.boundingBox();
    expect(b0 && b0.width > 120, `初始左侧栏应可见且有宽度，实际 ${JSON.stringify(b0)}`).toBe(true);
    await blurActive(page);
    await page.keyboard.press(`${MOD}+B`);
    await expect.poll(async () => {
      const b = await side.boundingBox().catch(() => null);
      return b ? Math.round(b.width) : 0;
    }, { timeout: 5_000, message: '按 ⌘B 后左侧栏应收起' }).toBeLessThan(b0.width - 80);
    await blurActive(page);
    await page.keyboard.press(`${MOD}+B`);
    await expect.poll(async () => {
      const b = await side.boundingBox().catch(() => null);
      return b ? Math.round(b.width) : 0;
    }, { timeout: 5_000, message: '再按 ⌘B 左侧栏应恢复展开' }).toBeGreaterThanOrEqual(Math.round(b0.width) - 2);

    // ⌘K 聚焦侧栏搜索框并可输入过滤
    await blurActive(page);
    await page.keyboard.press(`${MOD}+K`);
    await expect.poll(() => activeIsSidebarSearch(page), { timeout: 5_000, message: '按 ⌘K 后侧栏搜索框应获得焦点' }).toBe(true);
    await page.keyboard.type('阿尔法');
    await expect.poll(async () => page.evaluate(() => {
      const a = document.activeElement;
      return a && a.tagName === 'INPUT' ? String(a.value || '') : '';
    }), { timeout: 5_000, message: '聚焦后可直接键入搜索词' }).toContain('阿尔法');
    await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: 'R390_T03_贝塔会话' })).toHaveCount(0, { timeout: 5_000 });
    await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: 'R390_T03_阿尔法会话' }).first()).toBeVisible();

    // 侧栏收起时 ⌘K 先展开再聚焦
    await page.keyboard.press('Escape');
    await blurActive(page);
    await page.keyboard.press(`${MOD}+B`);
    await expect.poll(async () => {
      const b = await side.boundingBox().catch(() => null);
      return b ? Math.round(b.width) : 0;
    }, { timeout: 5_000, message: '先收起左侧栏以测试 ⌘K 自动展开' }).toBeLessThan(b0.width - 80);
    await blurActive(page);
    await page.keyboard.press(`${MOD}+K`);
    await expect.poll(async () => {
      const b = await side.boundingBox().catch(() => null);
      return b ? Math.round(b.width) : 0;
    }, { timeout: 5_000, message: '侧栏收起时按 ⌘K 应先展开侧栏' }).toBeGreaterThanOrEqual(Math.round(b0.width) - 2);
    await expect.poll(() => activeIsSidebarSearch(page), { timeout: 5_000, message: '展开后应聚焦侧栏搜索框' }).toBe(true);
  } finally {
    await srv.cleanup();
  }
});

test('T04 [行为9] 门控与既有快捷键回归：设置打开时新键不触发，⌘, / ⌘/ / ⌘\\ / Esc 正常，输入框打字不受扰', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'r390-t04' });
  try {
    const ws = srv.createWorkspace('ws-t04');
    const s1 = srv.writeSession(ws, { title: 'R390_T04_主会话', userText: '你好', assistantText: '收到。' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await bootApp(page, srv.base);
    await page.locator('[data-cgui="project-row"]').first().click().catch(() => {});
    const row = page.locator('[data-cgui="session-row"]').filter({ hasText: s1.title }).first();
    await row.waitFor({ state: 'visible', timeout: 12_000 });
    await row.click();
    await expect(page.locator('textarea[data-cgui="composer-input"]').first()).toBeVisible({ timeout: 12_000 });

    // 打开设置面板期间：三键不触发
    const panel = await openShortcutsTab(page);
    const side = page.locator('[data-cgui="sidebar"]').first();
    const b0 = await side.boundingBox();
    await page.keyboard.press(`${MOD}+B`);
    await page.keyboard.press(`${MOD}+K`);
    await page.keyboard.press(`${MOD}+Shift+H`);
    await page.waitForTimeout(300);
    expect(await activeIsComposer(page), '设置面板打开时 ⇧⌘H 不应把焦点拉到输入框').toBe(false);
    expect(await activeIsSidebarSearch(page), '设置面板打开时 ⌘K 不应聚焦侧栏搜索').toBe(false);
    const b1 = await side.boundingBox().catch(() => null);
    expect(b1 ? Math.round(b1.width) : 0, '设置面板打开时 ⌘B 不应收起侧栏').toBe(Math.round(b0.width));
    await expect(panel).toBeVisible();

    // Esc 关闭设置
    await closeSettings(page);

    // ⌘, 打开设置
    await blurActive(page);
    await page.keyboard.press(`${MOD}+,`);
    await expect(page.locator(PANEL).first(), '按 ⌘, 应打开设置面板').toBeVisible({ timeout: 8_000 });
    await closeSettings(page);

    // ⌘/ 直达快捷键页
    await blurActive(page);
    await page.keyboard.press(`${MOD}+/`);
    await expect(page.locator(PANEL).first(), '按 ⌘/ 应打开设置面板').toBeVisible({ timeout: 8_000 });
    await expect(page.locator(PANEL).first().locator('[data-testid="shortcut-row"]').first(), '按 ⌘/ 应直达快捷键页').toBeVisible({ timeout: 8_000 });
    await closeSettings(page);

    // ⌘\ 分屏切换
    const panes = page.locator('[data-cgui="pane"]');
    expect(await panes.count(), '初始应单窗格').toBe(1);
    await blurActive(page);
    await page.keyboard.press(`${MOD}+\\`);
    await expect.poll(() => panes.count(), { timeout: 8_000, message: '按 ⌘\\ 应切换为双窗格分屏' }).toBe(2);
    await blurActive(page);
    await page.keyboard.press(`${MOD}+\\`);
    await expect.poll(() => panes.count(), { timeout: 8_000, message: '再按 ⌘\\ 应切回单窗格' }).toBe(1);

    // 输入框打字不受三键干扰
    const ta = page.locator('textarea[data-cgui="composer-input"]').first();
    await ta.click();
    await page.keyboard.type('abc');
    await page.keyboard.press(`${MOD}+Shift+H`);
    await page.keyboard.type('d');
    await expect.poll(async () => ta.inputValue(), { timeout: 5_000, message: '输入框打字不应被 ⇧⌘H 干扰' }).toBe('abcd');
  } finally {
    await srv.cleanup();
  }
});

test('T05 [行为5] 全局截图行显示当前热键值（平台键帽）并注明可在通知页修改', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'r390-t05' });
  try {
    const hk = await srv.api('GET', '/api/prefs/hotkey');
    const raw = String(hk.json?.hotkey ?? hk.json?.accelerator ?? hk.json?.value ?? 'CommandOrControl+Shift+2');
    await page.setViewportSize({ width: 1440, height: 900 });
    await bootApp(page, srv.base);
    const panel = await openShortcutsTab(page);
    const rowTexts = await panel.locator('[data-testid="shortcut-row"]').allInnerTexts();
    const shotRow = rowTexts.find((t) => /全局截图/.test(t));
    expect(shotRow, '应有「全局截图」条目').toBeTruthy();
    // 按平台符号核对当前热键值
    const tokens = raw.split('+').map((s) => s.trim()).filter(Boolean);
    const symMap = { CommandOrControl: ['⌘', 'Ctrl'], Command: ['⌘'], Cmd: ['⌘'], Control: ['⌃', 'Ctrl'], Ctrl: ['⌃', 'Ctrl'], Shift: ['⇧'], Alt: ['⌥', 'Alt'], Option: ['⌥', 'Alt'] };
    for (const tk of tokens) {
      const choices = symMap[tk] || [tk.toUpperCase(), tk];
      expect(choices.some((c) => shotRow.includes(c)), `「全局截图」行应显示当前热键 ${raw} 的对应键帽 ${JSON.stringify(choices)}，实际行：${shotRow}`).toBe(true);
    }
    const panelText = await panel.innerText();
    expect(panelText, '快捷键页应注明全局截图可在通知页修改').toMatch(/通知/);
  } finally {
    await srv.cleanup();
  }
});
