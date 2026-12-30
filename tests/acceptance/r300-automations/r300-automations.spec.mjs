// r300-automations 前端 WebKit 纯黑盒验收套件（T24–T26，严格对应 A24–A25）
// 仅依据 .devflow/r300-automations-INTERFACE.md 的对外契约与 data-testid，不导入任何源码。
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { readUiSelectOptions, selectUiOption } from '../ui-select-helper.mjs';

const BACKEND_URL = process.env.R300_BACKEND_URL || 'http://127.0.0.1:6830';
const UI_CTL = process.env.R300_UI_CTL || '';
const WS_GIT = process.env.R300_UI_WS_GIT || '';

const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
    await page.addInitScript(() => {
      try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ }
    });
    for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
      await page.route(api, (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ hasUpdate: false, localBuild: true }),
      }));
    }
    await use(page);
    expect(pageErrors, '页面出现未捕获错误(pageerror)').toEqual([]);
  },
});

async function api(method, pathname, body = undefined) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const r = await fetch(`${BACKEND_URL}${pathname}`, init);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json, text };
}

function releaseGate(gate) {
  if (!UI_CTL) throw new Error('缺少 R300_UI_CTL 环境变量');
  fs.mkdirSync(UI_CTL, { recursive: true });
  fs.writeFileSync(path.join(UI_CTL, `release-${gate}`), String(Date.now()));
}

async function waitGateEntered(gate, timeoutMs = 20_000) {
  const f = path.join(UI_CTL, `entered-${gate}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(f)) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`等待假 CLI 进入 gate=${gate} 超时`);
}

async function waitRunTerminal(runId, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await api('GET', `/api/automations/runs/${encodeURIComponent(runId)}`);
    if (r.status === 200 && r.json?.run && r.json.run.status !== 'running') return r.json.run;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`等待 Run ${runId} 落终态超时`);
}

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let hit = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '以后再说', '知道了']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(120);
        hit = true;
      }
    }
    if (!hit) break;
  }
}

async function bootDesktop(page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"]').first(), '侧栏应加载测试工作区').toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(250);
  await dismissOverlays(page);
}

function moreQuickPanelsBtn(page) {
  return page.locator('[data-cgui="sidebar"], aside').first().getByRole('button', { name: /^更多/ }).first();
}

function sidebarToggleBtn(page) {
  return page.locator('header').first().getByRole('button', { name: /左侧栏|侧栏|边栏/ }).first();
}

async function openAutomationsPanel(page) {
  const panel = page.getByTestId('automations-panel');
  if (await panel.isVisible().catch(() => false)) return panel;

  const quick = page.getByTestId('quick-panel-automations');
  if (await quick.isVisible().catch(() => false)) {
    await quick.click();
    await expect(panel, '点击固定态入口应打开自动化面板').toBeVisible({ timeout: 10_000 });
    return panel;
  }

  const moreBtn = moreQuickPanelsBtn(page);
  await expect(moreBtn, '左侧栏应有「更多」入口按钮').toBeVisible({ timeout: 10_000 });
  await moreBtn.click();
  const moreItem = page.getByTestId('more-panel-automations');
  await expect(moreItem, '「更多」浮层应包含「自动化」入口 [data-testid="more-panel-automations"]').toBeVisible({ timeout: 8_000 });
  await moreItem.click();
  await expect(panel, '点击后右侧应打开 [data-testid="automations-panel"]').toBeVisible({ timeout: 10_000 });
  return panel;
}

test.describe('r300-automations 前端 WebKit 黑盒验收', () => {
  // ── T24 (A24 Part 1) ──
  test('T24 [A24] 「自动化」面板入口、旧快捷键零错位、可视化预设实时预览与「立即试跑」实时流转', async ({ page }) => {
    await bootDesktop(page);

    // 1. 首屏默认固定快捷面板格数保持 4 格不变
    const quickGridItems = page.locator('[data-testid="quick-panels-grid"] [data-testid^="quick-panel-"]');
    await expect(quickGridItems, '首屏默认固定快捷面板应保持 4 格不变').toHaveCount(4, { timeout: 8_000 });

    // 2. 旧快捷键映射不变：Cmd/Ctrl+0 打开设置，Cmd/Ctrl+1 打开文件浏览器，均不误开自动化面板
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${mod}+0`);
    await expect(page.getByTestId('settings-search'), 'Cmd/Ctrl+0 仍应打开设置面板').toBeVisible({ timeout: 8_000 });
    await expect(page.getByTestId('automations-panel')).toHaveCount(0);
    await page.evaluate(() => { if (document.activeElement?.blur) document.activeElement.blur(); });
    await page.keyboard.press(`${mod}+1`);
    await expect(page.getByTestId('automations-panel'), 'Cmd/Ctrl+1 不得错位打开自动化面板').toHaveCount(0);

    // 3. 打开「自动化」面板 → 切任务列表 → 新建任务表单
    const panel = await openAutomationsPanel(page);
    await panel.getByTestId('automations-tab-tasks').click();
    await panel.getByTestId('automations-new-btn').click();
    const form = page.getByTestId('automation-form');
    await expect(form, '点击新建应展示 [data-testid="automation-form"]').toBeVisible({ timeout: 8_000 });

    // 4. 填写表单并通过可视化预设实时预览中文摘要 + 未来 3 次时间
    await form.getByTestId('automation-input-name').fill('UI可视化定时巡检');
    const cwdSel = form.getByTestId('automation-select-cwd');
    const cwdTag = await cwdSel.evaluate((el) => el.tagName);
    const cwdRole = await cwdSel.getAttribute('role');
    if (cwdTag === 'SELECT' || cwdRole === 'combobox') {
      await selectUiOption(page, cwdSel, { value: WS_GIT });
    } else {
      await cwdSel.fill(WS_GIT);
    }
    await form.getByTestId('automation-input-prompt').fill('[[r300:hold:ui24]] 前端试跑验证');

    const presetEl = form.getByTestId('automation-schedule-preset');
    await expect(presetEl, '应提供可视化日程预设控件').toBeVisible({ timeout: 5_000 });
    const presetTag = await presetEl.evaluate((el) => el.tagName);
    const presetRole = await presetEl.getAttribute('role');
    if (presetTag === 'SELECT' || presetRole === 'combobox') {
      const opts = await readUiSelectOptions(page, presetEl);
      const workday = opts.find((o) => /工作日|weekday/i.test(o.text) || /weekday/i.test(o.value)) || opts[0];
      await selectUiOption(page, presetEl, { value: workday.value });
    } else {
      const btn = presetEl.getByRole('button', { name: /工作日|每天/ }).first();
      if (await btn.count()) await btn.click();
    }

    const preview = form.getByTestId('automation-schedule-preview');
    await expect(preview, '日程预览区应实时显示中文日程摘要与未来 3 次触发时间').toBeVisible({ timeout: 8_000 });
    await expect.poll(async () => {
      const txt = (await preview.innerText()).trim();
      const hasZh = /[\u4e00-\u9fff]/.test(txt);
      const timeMatches = txt.match(/\d{2}:\d{2}/g) || [];
      return hasZh && timeMatches.length >= 3;
    }, { timeout: 10_000, message: '预览应渲染中文摘要及至少 3 次未来时间' }).toBe(true);

    // 5. 暂停态保存并在列表中点击「立即试跑」，观测 WS 实时流转运行态 → 终态
    const saveRespP = page.waitForResponse((r) => r.url().includes('/api/automations') && r.request().method() === 'POST' && r.status() === 201, { timeout: 15_000 });
    await form.getByTestId('automation-save-paused').click();
    const saveResp = await saveRespP;
    const createdJson = await saveResp.json();
    const taskId = createdJson.task.id;

    const row = panel.getByTestId(`automation-task-item-${taskId}`);
    await expect(row, '新建任务应出现在任务列表').toBeVisible({ timeout: 10_000 });

    const runRespP = page.waitForResponse((r) => r.url().includes(`/api/automations/${taskId}/run`) && r.request().method() === 'POST', { timeout: 15_000 });
    await row.getByTestId(`task-run-now-${taskId}`).click();
    const runJson = await (await runRespP).json();
    const runId = runJson.run.id;

    await panel.getByTestId('automations-tab-inbox').click();
    const runCard = panel.getByTestId(`automation-run-item-${runId}`);
    await expect(runCard, '收件箱应实时展示运行中卡片').toBeVisible({ timeout: 10_000 });
    await expect(runCard.getByTestId(`run-cancel-${runId}`), '运行中记录应提供「中止」按钮').toBeVisible({ timeout: 10_000 });

    await waitGateEntered('ui24');
    releaseGate('ui24');

    // 实时流转终态：中止按钮消失，展示结果摘要与「打开会话」/「标已读」按钮
    await expect(runCard.getByTestId(`run-cancel-${runId}`), '落终态后中止按钮应消失').toHaveCount(0, { timeout: 15_000 });
    await expect(runCard, '终态卡片应展示结果摘要').toContainText('R300-HOLD-DONE:ui24', { timeout: 10_000 });
    await expect(runCard.getByTestId(`run-open-session-${runId}`), '终态应提供「打开会话」按钮').toBeVisible();
    await expect(runCard.getByTestId(`run-toggle-read-${runId}`), '终态应提供切换已读按钮').toBeVisible();
  });

  // ── T25 (A24 Part 2) ──
  test('T25 [A24] 侧栏关闭 Worktree 显示时，从收件箱点开保留 Worktree 的运行记录可跨工作区直达会话并自动标已读', async ({ page }) => {
    // 经公开 API 在 Git 仓创建 worktree 脏改动任务并跑完 1 次
    const marker = 'R300-WT-UI-JUMP-771';
    const created = await api('POST', '/api/automations', {
      name: 'WT跨工作区跳转任务',
      prompt: `[[r300:wt-dirty:ui-jump.txt:${marker}]] 验证隐藏 Worktree 跳转`,
      cwd: WS_GIT,
      scheduleType: 'cron',
      cronExpr: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      executionEnv: 'worktree',
      sessionMode: 'new',
      enabled: false,
    });
    expect(created.status, `前置创建 worktree 任务应 201，实际 ${created.status} ${created.text.slice(0, 200)}`).toBe(201);
    const taskId = created.json.task.id;

    const trig = await api('POST', `/api/automations/${taskId}/run`);
    expect(trig.status).toBe(202);
    const run = await waitRunTerminal(trig.json.run.id);
    expect(run.status).toBe('succeeded');
    expect(run.worktree?.status).toBe('retained');
    expect(run.read).toBe(false);

    await bootDesktop(page);

    // 确认侧栏默认隐藏 Worktree 工作区（项目行中不含该 worktree 目录名）
    const wtBaseName = path.basename(run.worktree.path);
    const sidebarTexts = await page.locator('[data-cgui="project-row"]').allInnerTexts();
    expect(sidebarTexts.some((t) => t.includes(wtBaseName)), '前置条件：侧栏应关闭 Worktree 显示，不列出该工作树').toBe(false);

    const panel = await openAutomationsPanel(page);
    await panel.getByTestId('automations-tab-inbox').click();
    const card = panel.getByTestId(`automation-run-item-${run.id}`);
    await expect(card, '收件箱应显示保留 Worktree 的运行记录').toBeVisible({ timeout: 10_000 });
    await expect(card.getByTestId(`run-clean-worktree-${run.id}`), '保留 Worktree 卡片应提供清理按钮').toBeVisible();

    // 点击「打开会话」→ 主窗格完整打开该关联会话并自动标为已读
    await card.getByTestId(`run-open-session-${run.id}`).click();
    await expect(page.locator('[data-cgui="message-list"]').first(), '主窗格应打开并渲染该 Worktree 会话正文')
      .toContainText(marker, { timeout: 15_000 });

    await expect.poll(async () => {
      const r = await api('GET', `/api/automations/runs/${run.id}`);
      return r.json?.run?.read;
    }, { timeout: 10_000, message: '点击打开会话后运行记录应自动标为已读' }).toBe(true);
  });

  // ── T26 (A25) ──
  test('T26 [A25] 后台桌面通知截断 <=120 字、99+ 角标在 44px 收起轨与快捷宫格零溢出压边、全已读切换绿点与清零', async ({ page }) => {
    // 注入标准浏览器 Web Notification 观测桩，捕获后台通知正文长度
    await page.addInitScript(() => {
      window.__r300Notifications = [];
      class MockNotification {
        constructor(title, options = {}) {
          window.__r300Notifications.push({ title: String(title || ''), body: String(options?.body || ''), options });
        }
        static permission = 'granted';
        static requestPermission() { return Promise.resolve('granted'); }
      }
      window.Notification = MockNotification;
    });

    await bootDesktop(page);

    // ① 后台窗口失焦/不可见态触发长摘要任务落终态 → 断言桌面通知正文 <= 120 字符
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('blur'));
    });

    const tNotify = await api('POST', '/api/automations', {
      name: '桌面通知长正文任务',
      prompt: '[[r300:long-reply:BGNOTIFY]] 输出超长摘要验证通知截断',
      cwd: WS_GIT,
      scheduleType: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      enabled: false,
    });
    expect(tNotify.status, `前置创建通知测试任务应 201，实际 ${tNotify.status}`).toBe(201);
    const nRun = await api('POST', `/api/automations/${tNotify.json.task.id}/run`);
    expect(nRun.status).toBe(202);
    await waitRunTerminal(nRun.json.run.id);

    await expect.poll(async () => page.evaluate(() => window.__r300Notifications.length), {
      timeout: 12_000,
      message: '后台失焦且通知开启时落终态应触发桌面通知',
    }).toBeGreaterThanOrEqual(1);
    const notif = await page.evaluate(() => window.__r300Notifications[window.__r300Notifications.length - 1]);
    expect(notif.body.length, `桌面通知正文应 <= 120 字符，实际 ${notif.body.length}`).toBeLessThanOrEqual(120);
    expect(notif.body.length, '桌面通知正文不应为空').toBeGreaterThan(0);

    // 恢复页面可见态
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });

    // ② 并发真实跑满 102 条终态未读记录（5 路并发）以触发 99+ 角标
    const setConc = await api('PUT', '/api/automations/settings', { maxConcurrentRuns: 5 });
    expect(setConc.status).toBe(200);
    const batchTasks = [];
    for (let i = 0; i < 5; i += 1) {
      const c = await api('POST', '/api/automations', {
        name: `批量未读-${i}`,
        prompt: `[[r300:ok:b${i}]]`,
        cwd: WS_GIT,
        scheduleType: 'cron',
        cronExpr: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        enabled: false,
      });
      expect(c.status).toBe(201);
      batchTasks.push(c.json.task.id);
    }

    // 每轮并行触发 5 条，共 21 轮 = 105 条终态未读
    for (let round = 0; round < 21; round += 1) {
      const trigList = await Promise.all(batchTasks.map((tid) => api('POST', `/api/automations/${tid}/run`)));
      await Promise.all(trigList.map((r) => {
        expect(r.status).toBe(202);
        return waitRunTerminal(r.json.run.id);
      }));
    }

    // 打开「更多」浮层：断言浮层角标显示 99+，然后固定「自动化」到快捷宫格
    const moreBtn = moreQuickPanelsBtn(page);
    await moreBtn.click();
    const moreBadge = page.getByTestId('more-panel-automations').getByTestId('panel-badge-automations');
    await expect(moreBadge, '未读 > 99 时角标应显示 99+').toHaveText('99+', { timeout: 10_000 });

    const pinBtn = page.getByTestId('pin-panel-automations');
    await expect(pinBtn, '应能将「自动化」固定到快捷宫格').toBeVisible({ timeout: 5_000 });
    await pinBtn.click();
    await page.keyboard.press('Escape');

    // 检查快捷宫格内 99+ 角标几何边界：不溢出卡片且不压边
    const quickBtn = page.getByTestId('quick-panel-automations');
    const quickBadge = quickBtn.getByTestId('panel-badge-automations');
    await expect(quickBadge, '快捷宫格内未读角标应显示 99+').toHaveText('99+', { timeout: 8_000 });
    const qBtnBox = await quickBtn.boundingBox();
    const qBadgeBox = await quickBadge.boundingBox();
    expect(qBtnBox && qBadgeBox, '快捷宫格按钮与角标均应具可见尺寸').toBeTruthy();
    expect(qBadgeBox.x, '宫格角标左缘不应溢出按钮').toBeGreaterThanOrEqual(qBtnBox.x - 2);
    expect(qBadgeBox.x + qBadgeBox.width, '宫格角标右缘不应溢出按钮').toBeLessThanOrEqual(qBtnBox.x + qBtnBox.width + 2);
    expect(qBadgeBox.y, '宫格角标上缘不应溢出按钮').toBeGreaterThanOrEqual(qBtnBox.y - 2);

    // 收起左侧栏至 44px 收起轨，断言 99+ 角标不撑破 44px 轨宽且零溢出压边
    await sidebarToggleBtn(page).click();
    const railBtn = page.getByTestId('rail-panel-automations');
    await expect(railBtn, '44px 收起轨应直接展示 [data-testid="rail-panel-automations"]').toBeVisible({ timeout: 8_000 });
    const railBadge = railBtn.getByTestId('panel-badge-automations');
    await expect(railBadge, '44px 收起轨未读角标应显示 99+').toHaveText('99+', { timeout: 8_000 });

    const railAside = page.locator('[data-cgui="sidebar"], aside').first();
    const asideBox = await railAside.boundingBox();
    const rBadgeBox = await railBadge.boundingBox();
    expect(asideBox && rBadgeBox, '44px 收起轨与 99+ 角标均应具可见尺寸').toBeTruthy();
    const railMetric = await railAside.evaluate((el) => {
      let zoom = 1;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const raw = String(getComputedStyle(cur).zoom || '').trim();
        const parsed = raw.endsWith('%') ? parseFloat(raw) / 100 : parseFloat(raw);
        if (Number.isFinite(parsed) && parsed > 0) zoom *= parsed;
        cur = cur.parentElement;
      }
      zoom = zoom || 1;
      const r = el.getBoundingClientRect();
      return { zoom, layoutWidth: el.offsetWidth || (r.width / zoom), visualWidth: r.width };
    });
    const asideLayoutWidth = asideBox.width / railMetric.zoom;
    expect(
      asideLayoutWidth,
      `44px 收起轨不应被 99+ 角标撑破，实际布局宽 ${asideLayoutWidth.toFixed(2)}px（offsetWidth=${railMetric.layoutWidth.toFixed(2)}px，视觉宽 ${asideBox.width.toFixed(2)}px，zoom=${railMetric.zoom}）`,
    ).toBeLessThanOrEqual(52);
    expect(rBadgeBox.x, '收起轨 99+ 角标左缘不得溢出轨边界').toBeGreaterThanOrEqual(asideBox.x - 1);
    expect(rBadgeBox.x + rBadgeBox.width, '收起轨 99+ 角标右缘不得溢出轨边界').toBeLessThanOrEqual(asideBox.x + asideBox.width + 1);

    // 展开侧栏 → 启动 1 条运行中任务 → 全部标已读后数字角标消失并切回运行绿点 → 结束后清零
    await sidebarToggleBtn(page).click();
    const tRun = await api('POST', '/api/automations', {
      name: '角标切绿点测试',
      prompt: '[[r300:hold:ui26]] 保持运行态',
      cwd: WS_GIT,
      scheduleType: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      enabled: false,
    });
    const runHold = await api('POST', `/api/automations/${tRun.json.task.id}/run`);
    expect(runHold.status).toBe(202);
    await waitGateEntered('ui26');

    const panel = await openAutomationsPanel(page);
    await panel.getByTestId('automations-tab-inbox').click();
    const markAll = panel.getByTestId('inbox-mark-all-read');
    await expect(markAll, '有未读时全已读按钮应可用').toBeEnabled({ timeout: 8_000 });
    await markAll.click();

    await expect(markAll, '全部标已读后按钮应禁用').toBeDisabled({ timeout: 10_000 });
    await expect(page.getByTestId('panel-badge-automations'), '未读清零后数字角标应消失').toHaveCount(0, { timeout: 10_000 });

    // 仍有运行中任务时，入口右上角应切换为运行中绿点指示
    const hasRunningDot = await quickBtn.evaluate((el) => {
      const dots = [...el.querySelectorAll('span, div, svg')];
      return dots.some((node) => {
        const st = getComputedStyle(node);
        const r = node.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const cls = String(node.className || '');
        const dt = String(node.getAttribute('data-testid') || node.getAttribute('data-status') || '');
        return /running|green|emerald|dot/i.test(`${cls} ${dt}`) || /rgb\(\s*\d+,\s*(1[5-9]\d|2\d\d),/.test(st.backgroundColor);
      });
    });
    expect(hasRunningDot, '未读清零但仍有运行中任务时，入口应切回运行中绿点').toBe(true);

    // 释放运行中任务落终态 → 数字角标恢复显示 "1" → 再次全已读后彻底清空
    releaseGate('ui26');
    await waitRunTerminal(runHold.json.run.id);
    await expect(quickBtn.getByTestId('panel-badge-automations'), '运行落终态后未读角标应变为 1').toHaveText('1', { timeout: 10_000 });
    await markAll.click();
    await expect(page.getByTestId('panel-badge-automations'), '全部看完后数字角标应彻底消失').toHaveCount(0, { timeout: 10_000 });
  });
});
