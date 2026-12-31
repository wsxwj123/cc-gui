// r385-ui-quickfix-4 纯黑盒验收（T01–T06）
// 只通过页面观测（文案 / role / data-testid / 几何与计算样式）与页面侧 HTTP 拦截观测。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { startIsolatedServer, bootApp, newUuid } from './helpers/harness.mjs';

async function openSessionByTitle(page, srv, ws, title, expectText) {
  await bootApp(page, srv.base);
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: ws.name }).first();
  await expect(projRow, `侧栏应有工作区 ${ws.name}`).toBeVisible({ timeout: 20_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') await projRow.click();
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: title }).first();
  await expect(row, `侧栏应有会话 ${title}`).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.locator('[data-cgui="message-list"]').first()).toContainText(expectText, { timeout: 15_000 });
}

async function openInSplitPane(page, title) {
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: title }).first();
  await expect(row, `侧栏应有会话 ${title}`).toBeVisible({ timeout: 15_000 });
  await row.hover();
  const moreBtn = row.locator('[data-testid="session-actions-btn"], button[aria-label*="会话操作"], [data-testid="session-more-btn"], button[aria-label*="更多"]').first();
  await expect(moreBtn, '会话行悬停后应出现更多操作按钮').toBeVisible({ timeout: 8_000 });
  await moreBtn.click();
  const splitOpt = page.getByRole('button', { name: '分屏打开', exact: true }).or(page.getByText('分屏打开', { exact: true })).first();
  await expect(splitOpt, '更多菜单里应有「分屏打开」').toBeVisible({ timeout: 8_000 });
  await splitOpt.click();
  await expect(page.locator('[data-cgui="pane"]'), '分屏后应有两个窗格').toHaveCount(2, { timeout: 10_000 });
}

// 注入最小的 Tauri 运行时桩：让 isTauri() 为真，对话框插件 open() 的 invoke 返回 __R385_DLG。
async function installTauriDialogStub(page) {
  await page.addInitScript(() => {
    window.__R385_DLG = null;
    window.__TAURI_INTERNALS__ = {
      invoke: (cmd) => {
        if (typeof cmd === 'string' && cmd.startsWith('plugin:dialog|')) return Promise.resolve(window.__R385_DLG);
        return Promise.resolve(null);
      },
      transformCallback: (cb) => cb,
      unregisterCallback: () => {},
      convertFileSrc: (p) => p,
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    };
  });
}

async function openAutomationsNewForm(page) {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'automations', forceOpen: true } })));
  const createBtn = page.getByRole('button', { name: '创建首个定时任务' }).first();
  const newBtn = page.getByRole('button', { name: '新建', exact: true }).first();
  await expect(newBtn.or(createBtn).first(), '自动化面板应有新建任务入口').toBeVisible({ timeout: 10_000 });
  if (await createBtn.isVisible().catch(() => false)) await createBtn.click();
  else await newBtn.click();
  const pickBtn = page.getByRole('button', { name: '选择目录' }).first();
  await expect(pickBtn, '自动化任务表单应有「选择目录」按钮').toBeVisible({ timeout: 8_000 });
  return pickBtn;
}

async function styleFacts(locator) {
  return locator.evaluate((el) => {
    const cs = getComputedStyle(el);
    const sides = ['Top', 'Right', 'Bottom', 'Left'];
    return {
      bg: cs.backgroundColor,
      bgi: cs.backgroundImage,
      borderWidths: sides.map((s) => parseFloat(cs[`border${s}Width`]) || 0),
      borderStyles: sides.map((s) => cs[`border${s}Style`]),
      shadow: cs.boxShadow,
      alpha: (() => {
        const m = /rgba?\(([^)]+)\)/.exec(cs.backgroundColor || '');
        if (!m) return 0;
        const parts = m[1].split(',').map((x) => parseFloat(x));
        return parts.length >= 4 ? parts[3] : 1;
      })(),
    };
  });
}

function expectBlendsIn(f, label) {
  expect(f.borderWidths.every((w) => w === 0) || f.borderStyles.every((s) => s === 'none'), `${label} 不应有可见边框：${JSON.stringify(f)}`).toBe(true);
  expect(f.alpha, `${label} 背景应为透明：${JSON.stringify(f)}`).toBe(0);
  expect(f.bgi === 'none' || f.bgi === '', `${label} 不应有背景图/渐变：${f.bgi}`).toBe(true);
  expect(f.shadow === 'none' || f.shadow === '', `${label} 不应有投影：${f.shadow}`).toBe(true);
}

function writeTodoSession(ws, title) {
  const sid = newUuid();
  const ts = new Date().toISOString();
  const lines = [
    { type: 'system', subtype: 'init', uuid: newUuid(), sessionId: sid, cwd: ws.cwd, timestamp: ts },
    { type: 'user', uuid: newUuid(), parentUuid: null, sessionId: sid, cwd: ws.cwd, timestamp: ts, message: { role: 'user', content: '开始吧' } },
    {
      type: 'assistant', uuid: newUuid(), parentUuid: null, sessionId: sid, cwd: ws.cwd, timestamp: ts,
      message: {
        id: `msg_${sid.slice(0, 8)}`, role: 'assistant',
        content: [
          { type: 'text', text: '先建个任务清单。' },
          { type: 'tool_use', id: `tu_r385_${sid.slice(0, 6)}`, name: 'TodoWrite', input: { todos: [{ content: '事项甲', status: 'pending' }, { content: '事项乙', status: 'completed' }] } },
        ],
      },
    },
    { type: 'custom-title', customTitle: title, sessionId: sid },
  ];
  fs.writeFileSync(path.join(ws.pDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  return { sid, title };
}

test.describe('r385 四项小修：自动化选目录崩溃、胶囊边框、并入入队按钮、分屏正文手柄、视图角标', () => {
  test('T01 [G1] 自动化页选择目录后不崩溃，目标工作区显示所选目录', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't01' });
    try {
      srv.createWorkspace('ws-r385-t01');
      await page.setViewportSize({ width: 1440, height: 900 });
      await installTauriDialogStub(page);
      await bootApp(page, srv.base);
      const pickBtn = await openAutomationsNewForm(page);
      await page.evaluate(() => { window.__R385_DLG = '/tmp/r385-picked-dir'; });
      await pickBtn.click();
      await expect(page.getByText('面板渲染出错'), '选择目录后右侧面板不应报渲染错误').toHaveCount(0);
      await expect(page.locator('body'), '所选目录路径应显示在表单里').toContainText('/tmp/r385-picked-dir', { timeout: 5_000 });
    } finally {
      await srv.cleanup();
    }
  });

  test('T02 [G1] 自动化页选择目录点取消后不崩溃，目标工作区保持原值', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't02' });
    try {
      srv.createWorkspace('ws-r385-t02');
      await page.setViewportSize({ width: 1440, height: 900 });
      await installTauriDialogStub(page);
      await bootApp(page, srv.base);
      const pickBtn = await openAutomationsNewForm(page);
      const cwdField = page.locator('[data-testid="automation-select-cwd"]').first();
      const before = await cwdField.inputValue().catch(() => '');
      await page.evaluate(() => { window.__R385_DLG = null; });
      await pickBtn.click();
      await expect(page.getByText('面板渲染出错'), '取消选择目录后右侧面板不应报渲染错误').toHaveCount(0);
      const after = await page.locator('[data-testid="automation-select-cwd"]').first().inputValue().catch(() => '');
      expect(after, '取消后目标工作区应保持原值').toBe(before);
    } finally {
      await srv.cleanup();
    }
  });

  test('T03 [F1] 「显示任务清单」小条与收起态胶囊无边框无底色；展开的面板仍为不透明实底', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't03' });
    try {
      const ws = srv.createWorkspace('ws-r385-t03');
      const sess = writeTodoSession(ws, 'R385_T03_任务清单会话');
      await page.setViewportSize({ width: 1440, height: 900 });
      await openSessionByTitle(page, srv, ws, sess.title, '任务清单');

      const todoPill = page.locator('[data-cgui="composer-status-pills"]').getByRole('button', { name: /待办/ }).first();
      await expect(todoPill, '输入框上方应有「待办」胶囊按钮').toBeVisible({ timeout: 10_000 });

      // 收起态胶囊：无边框、透明底、无投影
      expectBlendsIn(await styleFacts(todoPill), '收起态「待办」胶囊');

      // 点开：真实面板仍为不透明实底（回归行为 5）
      await todoPill.click();
      const panel = page.locator('[data-cgui="todo-panel"]').first();
      await expect(panel, '点「待办」胶囊后应展开任务清单面板').toBeVisible({ timeout: 8_000 });
      const pf = await styleFacts(panel);
      expect(pf.alpha, `展开后的任务清单面板应为不透明实底：${JSON.stringify(pf)}`).toBeGreaterThan(0.9);

      // 折叠第二次再收起：胶囊仍应融入背景
      await todoPill.click();
      await page.waitForTimeout(150);
      await expect(panel, '再次点胶囊应收起任务清单面板').toBeHidden({ timeout: 8_000 });
      expectBlendsIn(await styleFacts(todoPill), '展开再收起后的「待办」胶囊');

      // 展开后点隐藏按钮：出现「显示任务清单」小条，应无边框无底色无投影
      await todoPill.click();
      await expect(panel, '再次展开任务清单面板').toBeVisible({ timeout: 8_000 });
      const hideBtn = panel.locator('button[title^="隐藏任务清单"]').first();
      await expect(hideBtn).toBeVisible({ timeout: 5_000 });
      await hideBtn.click();
      const showBar = page.getByRole('button', { name: '显示任务清单' }).first();
      await expect(showBar, '隐藏后应出现「显示任务清单」小条').toBeVisible({ timeout: 8_000 });
      expectBlendsIn(await styleFacts(showBar), '「显示任务清单」小条');

      // 点小条恢复任务清单面板
      await showBar.click();
      await expect(panel, '点「显示任务清单」后任务清单面板应恢复').toBeVisible({ timeout: 8_000 });
    } finally {
      await srv.cleanup();
    }
  });

  test('T04 [B3] 回复进行中不再显示「并入」「入队」按钮，停止按钮仍在', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't04' });
    try {
      const ws = srv.createWorkspace('ws-r385-t04');
      const sess = srv.writeSession(ws, { title: 'R385_T04_流式会话', userText: '你好', assistantText: '收到。' });
      await page.route(/\/api\/chat$/, (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pid: 'r385-pid-t04', sessionId: sess.sid, model: 'claude-sonnet-4-6' }) });
      });
      // 接流请求永不应答：让界面保持「回复进行中」
      await page.route(/\/api\/chat\/[^/?]+\/stream/, () => new Promise(() => {}));

      await openSessionByTitle(page, srv, ws, sess.title, '收到。');
      const box = page.locator('textarea').last();
      await expect(box).toBeVisible({ timeout: 15_000 });
      await box.fill('R385_T04 提问：流式中输��框有哪些按钮');
      await box.press('Enter');

      const stopBtn = page.locator('[data-cgui="stop-btn"]').first();
      await expect(stopBtn, '发送后应进入回复进行中状态（出现停止按钮）').toBeVisible({ timeout: 15_000 });
      expect(await page.locator('[data-testid="composer-busy-primary-btn"], [data-testid="composer-busy-secondary-btn"], [data-busy-action]').count(), '回复进行中不应出现并入/入队按钮').toBe(0);
      const composer = page.locator('[data-cgui="composer"]').first();
      expect(await composer.getByRole('button', { name: /并入|入队/ }).count(), '输入框区域不应有名为「并入」「入队」的按钮').toBe(0);
    } finally {
      await srv.cleanup();
    }
  });

  test('T05 [E1] 分屏后每个窗格都显示消息正文宽度拖动手柄且可拖动', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't05' });
    try {
      const ws = srv.createWorkspace('ws-r385-t05');
      const body = '分屏正文宽度标记R385A。\n\n这一段用来量正文列宽：' + '正文内容'.repeat(40);
      const sessA = srv.writeSession(ws, { title: 'R385_T05_长文会话A', userText: '你好', assistantText: body });
      const sessB = srv.writeSession(ws, { title: 'R385_T05_分屏会话B', userText: '你好', assistantText: '分屏第二窗格R385B。' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await openSessionByTitle(page, srv, ws, sessA.title, 'R385A');
      await openInSplitPane(page, sessB.title);

      const panes = page.locator('[data-cgui="pane"]');
      const paneA = panes.filter({ hasText: 'R385A' }).first();
      await expect(paneA, '应能定位到含会话A的窗格').toBeVisible({ timeout: 10_000 });
      const rightHandle = paneA.locator('[data-testid="chat-width-handle-right"]').first();
      const leftHandle = paneA.locator('[data-testid="chat-width-handle-left"]').first();
      await expect(leftHandle, '分屏窗格内应显示正文左边界拖动手柄').toBeVisible({ timeout: 8_000 });
      await expect(rightHandle, '分屏窗格内应显示正文右边界拖动手柄').toBeVisible({ timeout: 8_000 });
      const paneB = panes.filter({ hasText: 'R385B' }).first();
      await expect(paneB, '应能定位到含会话B的第二窗格').toBeVisible({ timeout: 10_000 });
      await expect(paneB.locator('[data-testid="chat-width-handle-left"]').first(), '第二窗格内也应显示正文左边界拖动手柄').toBeVisible({ timeout: 8_000 });
      await expect(paneB.locator('[data-testid="chat-width-handle-right"]').first(), '第二窗格内也应显示正文右边界拖动手柄').toBeVisible({ timeout: 8_000 });

      const md = paneA.locator('.markdown-content').first();
      const mdB = paneB.locator('.markdown-content').first();
      const w0 = (await md.boundingBox()).width;
      const b0 = (await mdB.boundingBox()).width;
      const hb = await rightHandle.boundingBox();
      await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
      await page.mouse.down();
      await page.mouse.move(hb.x + hb.width / 2 - 80, hb.y + hb.height / 2, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(200);
      const w1 = (await md.boundingBox()).width;
      expect(Math.abs(w1 - w0), `拖动分屏窗格内的正文右边界手柄后正文列宽应变化（${Math.round(w0)} → ${Math.round(w1)}）`).toBeGreaterThanOrEqual(20);
      const b1 = (await mdB.boundingBox()).width;
      expect(Math.abs(b1 - b0), `拖动窗格A的正文手柄不应改变窗格B的正文列宽（${Math.round(b0)} → ${Math.round(b1)}）`).toBeLessThanOrEqual(1);

      const rightHandleB = paneB.locator('[data-testid="chat-width-handle-right"]').first();
      const hbB = await rightHandleB.boundingBox();
      await page.mouse.move(hbB.x + hbB.width / 2, hbB.y + hbB.height / 2);
      await page.mouse.down();
      await page.mouse.move(hbB.x + hbB.width / 2 - 60, hbB.y + hbB.height / 2, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(200);
      const b2 = (await mdB.boundingBox()).width;
      expect(Math.abs(b2 - b1), `拖动第二窗格的正文右边界手柄后其正文列宽应变化（${Math.round(b1)} → ${Math.round(b2)}）`).toBeGreaterThanOrEqual(20);
      const w2 = (await md.boundingBox()).width;
      expect(Math.abs(w2 - w1), `拖动窗格B的正文手柄不应改变窗格A的正文列宽（${Math.round(w1)} → ${Math.round(w2)}）`).toBeLessThanOrEqual(1);
    } finally {
      await srv.cleanup();
    }
  });

  test('T06 [H1] 开启「仅看已归档」后视图菜单按钮不显示数字角标，筛选仍生效', async ({ page }) => {
    const srv = await startIsolatedServer({ tag: 't06' });
    try {
      const ws = srv.createWorkspace('ws-r385-t06');
      const active = srv.writeSession(ws, { title: 'R385_T06_活跃会话', userText: '你好', assistantText: '收到。' });
      const archived = srv.writeSession(ws, { title: 'R385_T06_已归档会话', userText: '你好', assistantText: '收到。' });
      const arc = await srv.api('POST', `/api/sessions/${archived.sid}/archive`, { projectHash: ws.hash, archived: true });
      expect(arc.status, `归档种子会话应成功，实际 ${arc.status}: ${arc.text}`).toBe(200);
      await page.setViewportSize({ width: 1440, height: 900 });
      await bootApp(page, srv.base);
      const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: ws.name }).first();
      await expect(projRow).toBeVisible({ timeout: 20_000 });
      if ((await projRow.getAttribute('aria-expanded')) !== 'true') await projRow.click();
      await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: active.title }).first()).toBeVisible({ timeout: 15_000 });

      const viewMenuBtn = page.locator('[data-testid="sidebar-view-menu-btn"]').first();
      const viewMenu = page.locator('[data-testid="sidebar-view-menu-popover"]');
      const onlyArchived = viewMenu.getByRole('button', { name: '仅看已归档', exact: true });
      await expect(viewMenuBtn).toBeVisible({ timeout: 8_000 });
      await viewMenuBtn.click();
      await expect(onlyArchived).toBeVisible({ timeout: 8_000 });
      await onlyArchived.click();
      await page.keyboard.press('Escape');

      await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: archived.title }).first(), '开启「仅看已归档」后应出现已归档会话行').toBeVisible({ timeout: 10_000 });
      await expect(page.locator('[data-testid="sidebar-filter-count"]'), '视图菜单按钮上不应出现筛选数量角标').toHaveCount(0);
      await expect(viewMenuBtn, '视图菜单按钮仍可见且可点').toBeVisible();

      // 筛选条上的「重置筛选」仍可用：点它恢复活跃会话列表，角标仍不出现
      const resetBtn = page.locator('[data-testid="sidebar-reset-filters"]').first();
      await expect(resetBtn, '开启筛选后筛选条上应出现「重置筛选」按钮').toBeVisible({ timeout: 8_000 });
      await resetBtn.click();
      await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: active.title }).first(), '点「重置筛选」后活跃会话行恢复显示').toBeVisible({ timeout: 10_000 });
      await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: archived.title }), '点「重置筛选」后已归档会话行不再显示').toHaveCount(0);
      await expect(page.locator('[data-testid="sidebar-filter-count"]'), '重置筛选后视图菜单按钮上仍不出现筛选数量角标').toHaveCount(0);
    } finally {
      await srv.cleanup();
    }
  });
});
