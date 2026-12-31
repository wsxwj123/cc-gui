// r302-sidebar-pin-filter 前端 WebKit 纯黑盒端到端验收套件（T08–T24，严格覆盖 B01–B25 前端行为）
// 仅依据 .devflow/r302-sidebar-pin-filter-接口.md 编写，不导入内部模块、不 mock 内部层、不断言内部 store。
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';

const BACKEND_URL = process.env.R302_BACKEND_URL || 'http://127.0.0.1:6860';
const UI_CTL = process.env.R302_UI_CTL || '';
const MANIFEST_PATH = process.env.R302_MANIFEST || '';

let _manifestCache = null;
function getM() {
  if (_manifestCache) return _manifestCache;
  if (!MANIFEST_PATH || !fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`缺少 UI 夹具清单文件 R302_MANIFEST=${MANIFEST_PATH}（请通过 run.sh 启动）`);
  }
  _manifestCache = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  return _manifestCache;
}

const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const dialogs = [];
    page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
    page.on('dialog', async (d) => {
      dialogs.push({ type: d.type(), message: d.message() });
      await d.dismiss().catch(() => {});
    });
    await page.addInitScript(() => {
      try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ }
    });
    for (const url of ['**/api/version-check', '**/api/claude-version-check']) {
      await page.route(url, (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ hasUpdate: false, localBuild: true }),
      }));
    }
    await use(page);
    expect(dialogs, '严禁弹出原生 alert/confirm/prompt 弹窗').toEqual([]);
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
  if (!UI_CTL) return;
  fs.mkdirSync(UI_CTL, { recursive: true });
  fs.writeFileSync(path.join(UI_CTL, `release-${gate}`), String(Date.now()));
}

function releaseAllGates() {
  if (!UI_CTL || !fs.existsSync(UI_CTL)) return;
  for (const name of fs.readdirSync(UI_CTL)) {
    const m = /^entered-(.+)$/.exec(name);
    if (m) {
      fs.writeFileSync(path.join(UI_CTL, `release-${m[1]}`), String(Date.now()));
    }
  }
}

async function waitGateEntered(gate, timeoutMs = 20_000) {
  const f = path.join(UI_CTL, `entered-${gate}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(f)) {
      try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; }
    }
    await new Promise((r) => setTimeout(r, 70));
  }
  throw new Error(`等待假 CLI 进入 gate=${gate} 超时`);
}

async function waitRunTerminal(runId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await api('GET', `/api/automations/runs/${encodeURIComponent(runId)}`);
    if (r.status === 200 && r.json?.run && r.json.run.status !== 'running') return r.json.run;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`等待自动化 Run ${runId} 落终态超时`);
}

/** 通过公开 HTTP 接口清理所有挂起待审批授权与残留运行中进程，确保跨用例无污染。 */
async function cleanupPendingAndProcesses() {
  releaseAllGates();

  const denyAllPending = async () => {
    const res = await api('GET', '/api/permissions/pending').catch(() => null);
    const items = Array.isArray(res?.json?.items) ? res.json.items : [];
    for (const item of items) {
      if (!item?.id) continue;
      await api('POST', `/api/permissions/respond/${encodeURIComponent(item.id)}`, {
        decision: 'deny',
        nonce: item.nonce,
        userConfirmed: true,
      }).catch(() => {});
    }
    return items.length;
  };

  const listRunningAgents = async () => {
    const res = await api('GET', '/api/agents/active').catch(() => null);
    const agents = Array.isArray(res?.json?.agents) ? res.json.agents : [];
    return agents.filter((a) => {
      if (a.kind === 'chat-process') return a.status === 'streaming' || a.status === 'starting';
      if (a.kind === 'cli-session') return a.stoppable === true;
      return false;
    });
  };

  const waitClean = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const pendingLeft = await denyAllPending();
      const running = await listRunningAgents();
      if (pendingLeft === 0 && running.length === 0) return true;
      await new Promise((r) => setTimeout(r, 120));
    }
    return false;
  };

  // 先放行门控并拒绝挂起审批，给进程短窗口自然收尾；仍有滞留运行态时通过公开停止接口兜底
  const settled = await waitClean(2_000);
  if (!settled) {
    const running = await listRunningAgents();
    for (const a of running) {
      if (a.kind === 'chat-process' && a.pid !== undefined && a.pid !== null) {
        await api('POST', `/api/chat/${encodeURIComponent(String(a.pid))}/stop`, {
          hard: true,
          allTasks: true,
        }).catch(() => {});
      } else if (a.kind === 'cli-session' && a.pid) {
        await api('POST', `/api/processes/${encodeURIComponent(String(a.pid))}/kill`).catch(() => {});
      }
    }
    await waitClean(5_000);
  }
}

/** 每条用例前后通过公开 API 重置偏好、目录权限、挂起授权与运行态，保持用例间完全隔离。 */
async function resetServerState() {
  const M = getM();
  await cleanupPendingAndProcesses();
  try { fs.chmodSync(M.denied.pDir, 0o755); } catch { /* 忽略 */ }

  // 清除所有置顶项
  const curPin = await api('GET', '/api/prefs/pinned');
  if (curPin.status === 200 && curPin.json) {
    for (const pid of (curPin.json.projects || [])) {
      await api('PUT', '/api/prefs/pinned', { kind: 'project', id: pid, pinned: false });
    }
    for (const sid of (curPin.json.sessions || [])) {
      await api('PUT', '/api/prefs/pinned', { kind: 'session', id: sid, pinned: false });
    }
  }

  // 清空隐藏工作区
  await api('PUT', '/api/prefs/hidden-projects', { hidden: [] });

  // 复位侧栏视图偏好
  await api('PUT', '/api/prefs/sidebar-view', {
    groupMode: 'project',
    sortMode: 'recent',
    projectOrder: [],
    showAutomationSessions: true,
  });

  // 清理自动化未读记录，避免跨用例污染「更多」按钮红点
  const runs = await api('GET', '/api/automations/runs');
  if (runs.status === 200 && Array.isArray(runs.json?.runs)) {
    for (const run of runs.json.runs) {
      if (run.status !== 'running' && run.read === false) {
        await api('PATCH', `/api/automations/runs/${encodeURIComponent(run.id)}`, { read: true });
      }
    }
  }
}

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let hit = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '以后再说', '知道了']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(100);
        hit = true;
      }
    }
    if (!hit) break;
  }
}

async function bootApp(page, { skipWaitRow = false } = {}) {
  await api('POST', '/api/onboarding/dismiss', { mode: 'dismiss' }).catch(() => {});
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  if (!skipWaitRow) {
    await expect(page.locator('[data-cgui="project-row"]').first(), '侧栏应渲染工作区列表').toBeVisible({ timeout: 20_000 });
  }
  await page.waitForTimeout(250);
  await dismissOverlays(page);
}

// ── 语义化通用定位器（基于对外界面契约与既有可访问锚点，不绑内部实现） ──
const sidebar = (page) => page.locator('[data-cgui="sidebar"], aside').first();

/** 顶部独立「置顶」栏目的折叠/标题按钮 */
function pinnedHeaderBtn(page) {
  return sidebar(page).locator(
    '[data-cgui="pinned-section-toggle"], [data-testid="pinned-section-toggle"], button:has-text("置顶")',
  ).filter({ hasText: /^置顶(\s*\d+(\s*\/\s*\d+)?)?$/ }).first();
}

/** 顶部独立「置顶」栏目容器（若显式带 data-cgui/data-testid 优先命中，否则取包含标题按钮的独立区块） */
function pinnedSection(page) {
  const explicit = sidebar(page).locator('[data-cgui="pinned-section"], [data-testid="pinned-section"], [data-testid="sidebar-pinned-section"]').first();
  return explicit.or(pinnedHeaderBtn(page).locator('xpath=ancestor::*[self::section or self::div][1]'));
}

/** 侧栏顶部视图/筛选菜单按钮 */
function viewMenuBtn(page) {
  return sidebar(page).getByRole('button', { name: /排序与分组|筛选|侧栏视图|视图/ }).first();
}

/** 打开视图菜单并返回可见菜单面板定位器 */
async function openViewMenu(page) {
  const btn = viewMenuBtn(page);
  await expect(btn, '侧栏顶部应有视图/筛选菜单按钮').toBeVisible({ timeout: 10_000 });
  await btn.click();
  await expect(page.getByText(/分组方式|排序方式/).first(), '视图菜单应展开').toBeVisible({ timeout: 6_000 });
}

/** 仅匹配下方主工作区列表中的某项目行（排除顶部置顶区内副本） */
function mainProjectRow(page, projectName) {
  return sidebar(page).locator('[data-cgui="project-row"]').filter({ hasText: projectName }).last();
}

/** 展开下方主工作区列表中的目标项目行 */
async function expandMainProject(page, projectName) {
  const row = mainProjectRow(page, projectName);
  await expect(row, `主列表应显示工作区 ${projectName}`).toBeVisible({ timeout: 15_000 });
  if ((await row.getAttribute('aria-expanded')) !== 'true') {
    await row.click();
  }
  return row;
}

/** 折叠下方主工作区列表中的目标项目行 */
async function collapseMainProject(page, projectName) {
  const row = mainProjectRow(page, projectName);
  if (await row.isVisible().catch(() => false)) {
    if ((await row.getAttribute('aria-expanded')) === 'true') {
      await row.click();
    }
  }
}

/** 在指定容器内检查无嵌套 <button>（UI 契约第 3 节卫生项） */
async function assertNoNestedButtons(page) {
  const nestedCount = await sidebar(page).locator('button button').count();
  expect(nestedCount, '侧栏内严禁存在嵌套 <button>').toBe(0);
}

/** 打开会话行的 ⋯ 操作菜单 */
async function openSessionActions(page, rowLocator) {
  await expect(rowLocator).toBeVisible({ timeout: 12_000 });
  await rowLocator.hover();
  const actBtn = rowLocator.locator('xpath=..').getByTestId('session-actions-btn').first();
  await expect(actBtn, '会话行应提供 ⋯ 操作按钮').toBeVisible({ timeout: 5_000 });
  await actBtn.click();
}

/** 检查元素右上角状态点颜色（返回 { hasRed, hasGreen }） */
async function inspectCornerDots(locator) {
  return locator.evaluate((el) => {
    const nodes = [...el.querySelectorAll('span, div, i, circle')];
    let hasRed = false;
    let hasGreen = false;
    for (const n of nodes) {
      const r = n.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.width > 18 || r.height > 18) continue;
      const st = getComputedStyle(n);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
      const color = n.tagName.toLowerCase() === 'circle' ? (st.fill || '') : (st.backgroundColor || '');
      const cls = `${n.getAttribute('class') || ''} ${n.getAttribute('data-testid') || ''} ${n.getAttribute('data-status') || ''}`;
      const rgb = color.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      const alpha = rgb && rgb[4] !== undefined ? Number(rgb[4]) : 1;
      const R = rgb ? Number(rgb[1]) : 0;
      const G = rgb ? Number(rgb[2]) : 0;
      const B = rgb ? Number(rgb[3]) : 0;
      if (alpha > 0.1) {
        if ((R >= 165 && G <= 125 && B <= 140) || /red|rose|danger|alert|unread/i.test(cls)) hasRed = true;
        if ((G >= 135 && R <= 130 && B <= 170) || /green|emerald|running/i.test(cls)) hasGreen = true;
      }
    }
    return { hasRed, hasGreen };
  });
}

/** 构造一条运行中/授权挂起会话：打开目标工作区会话并发送受控指令 */
async function startFakeCliTurn(page, projectName, sessionMark, promptText, gateName) {
  await expandMainProject(page, projectName);
  const row = sidebar(page).locator('[data-cgui="session-row"]').filter({ hasText: sessionMark }).first();
  await expect(row, `应能看到会话 ${sessionMark}`).toBeVisible({ timeout: 15_000 });
  await row.click();
  const box = page.getByPlaceholder(/输入消息|开始一个新会话/).last();
  await expect(box, '消息输入框应可见').toBeVisible({ timeout: 15_000 });
  await box.fill(promptText);
  await box.press('Enter');
  return waitGateEntered(gateName, 20_000);
}

test.beforeEach(async () => {
  await resetServerState();
});

test.afterEach(async () => {
  await resetServerState();
});

test.describe('r302-sidebar-pin-filter 前端 WebKit 黑盒验收', () => {
  // ── T08 [类别 3 · B01 & B02] ──
  test('T08 [B01/B02] 无置顶项时隐藏「置顶」栏目；置顶折叠工作区的单会话后刷新立即可见并点击直达加载消息', async ({ page }) => {
    const M = getM();
    await bootApp(page);

    // B01：无任何置顶项时，顶部不渲染「置顶」栏目且不占垂直空间
    await expect(pinnedHeaderBtn(page), '无置顶项时顶部不得渲染「置顶」栏目').toHaveCount(0);

    // 展开工作区 Beta，对会话 S1 置顶（优先走界面菜单，不可用时回退核验契约）
    await expandMainProject(page, M.beta.name);
    const betaS1 = sidebar(page).locator('[data-cgui="session-row"]').filter({ hasText: 'R302-BETA-S1' }).first();
    await openSessionActions(page, betaS1);
    const pinMenuBtn = page.getByRole('menuitem', { name: /置顶/ }).or(page.getByRole('button', { name: /^置顶/ })).first();
    await expect(pinMenuBtn, '会话操作菜单应提供置顶入口').toBeVisible({ timeout: 5_000 });
    await pinMenuBtn.click();

    // 折叠工作区 Beta 后刷新页面，验证冷启动无需展开 Beta 即可在顶部「置顶」区直接打开 S1
    await collapseMainProject(page, M.beta.name);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
    await dismissOverlays(page);

    // 确认 Beta 仍处于折叠状态
    await collapseMainProject(page, M.beta.name);

    // B02：顶部「置顶」栏目立即可见 S1（含标题与所属工作区短名）
    await expect(pinnedHeaderBtn(page), '有置顶会话时刷新后顶部应立即渲染「置顶」栏目').toBeVisible({ timeout: 10_000 });
    const pSec = pinnedSection(page);
    await expect(pSec, '顶部「置顶」区应展示会话 S1 标题').toContainText('R302-BETA-S1', { timeout: 10_000 });
    await expect(pSec, '顶部「置顶」区单会话行应展示所属工作区短名').toContainText(M.beta.name, { timeout: 10_000 });

    // 无需先展开 Beta，直接点击置顶区中的 S1 → 主消息区加载出 S1 的真实历史消息
    await pSec.getByText('R302-BETA-S1').first().click();
    await expect(page.locator('[data-cgui="message-list"]').first(), '点击置顶会话应直达打开并加载消息正文')
      .toContainText('BETA_S1_LOADED_MARKER_981', { timeout: 15_000 });
  });

  // ── T09 [类别 3 · B08] ──
  test('T09 [B08] 置顶工作区文件夹：顶部置顶区支持展开/新建/菜单/取消置顶，下方主列表保留并显置顶标记且无嵌套 button', async ({ page }) => {
    const M = getM();
    await api('PUT', '/api/prefs/pinned', { kind: 'project', id: M.beta.hash, pinned: true });
    await bootApp(page);

    await expect(pinnedHeaderBtn(page), '置顶工作区后顶部应显示「置顶」栏目').toBeVisible({ timeout: 10_000 });
    const pSec = pinnedSection(page);

    // 顶部置顶区内可见工作区 Beta，并支持展开查看会话
    const pinnedProjRow = pSec.locator('[data-cgui="project-row"], [role="button"]').filter({ hasText: M.beta.name }).first();
    await expect(pinnedProjRow, '顶部「置顶」区应展示已置顶工作区 Beta').toBeVisible({ timeout: 10_000 });
    await pinnedProjRow.click();
    await expect(pSec, '顶部置顶工作区应可直接展开查看会话').toContainText('R302-BETA-S1', { timeout: 10_000 });

    // 支持 + 新建会话与 ⋯ 菜单
    await pinnedProjRow.hover();
    const wrapper = pinnedProjRow.locator('xpath=..');
    await expect(wrapper.getByRole('button', { name: /新建会话/ }).first(), '置顶工作区应支持 + 新建会话').toBeVisible({ timeout: 5_000 });
    const opsBtn = wrapper.getByRole('button', { name: /工作区操作/ }).first();
    await expect(opsBtn, '置顶工作区应支持 ⋯ 操作菜单').toBeVisible({ timeout: 5_000 });
    await opsBtn.click();
    await expect(page.getByText(/取消置顶/).first(), '置顶工作区 ⋯ 菜单应包含取消置顶项').toBeVisible({ timeout: 5_000 });
    await page.keyboard.press('Escape');

    // 下方主工作区列表仍保留 Beta（侧栏中 Beta 项目行应同时存在于置顶区与主列表）并带有置顶标记
    const allBetaRows = sidebar(page).locator('[data-cgui="project-row"]').filter({ hasText: M.beta.name });
    await expect(allBetaRows, '置顶工作区在顶部置顶区与下方主列表中均应存在（不从原列表移除）').toHaveCount(2, { timeout: 10_000 });
    const mainBeta = allBetaRows.last();
    const hasPinIndicator = await mainBeta.evaluate((el) => {
      const txt = el.innerHTML || '';
      return Boolean(
        el.querySelector('[data-pinned="true"], [aria-label*="已置顶"], [title*="已置顶"], [title*="置顶"], svg')
        || /已置顶|pin/i.test(txt),
      );
    });
    expect(hasPinIndicator, '下方主列表中的已置顶工作区应显示置顶标记').toBe(true);

    // 无嵌套 <button>
    await assertNoNestedButtons(page);

    // 一键取消置顶后顶部置顶栏目消失
    await pinnedProjRow.hover();
    const quickUnpin = wrapper.getByRole('button', { name: /取消置顶/ }).first();
    if (await quickUnpin.isVisible().catch(() => false)) {
      await quickUnpin.click();
    } else {
      await opsBtn.click();
      await page.getByText(/取消置顶/).first().click();
    }
    await expect(pinnedHeaderBtn(page), '取消唯一置顶工作区后「置顶」栏目应立即隐藏').toHaveCount(0, { timeout: 10_000 });
  });

  // ── T10 [类别 3 · B09] ──
  test('T10 [B09] 折叠「置顶」栏目刷新保持、取消最后一项即消失、置顶 API 失败时自动回滚并提示错误', async ({ page }) => {
    const M = getM();
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: M.beta.sessions.s1.sid, pinned: true, projectHash: M.beta.hash });
    await bootApp(page);

    const header = pinnedHeaderBtn(page);
    await expect(header, '顶部「置顶」栏目应可见').toBeVisible({ timeout: 10_000 });
    await expect(pinnedSection(page)).toContainText('R302-BETA-S1', { timeout: 10_000 });

    // 折叠「置顶」栏目 → 内容隐藏 → 刷新页面后仍保持折叠态
    await header.click();
    await expect(pinnedSection(page).getByText('R302-BETA-S1')).toHaveCount(0, { timeout: 5_000 });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(pinnedHeaderBtn(page), '刷新后「置顶」栏目标题仍应可见').toBeVisible({ timeout: 15_000 });
    await expect(pinnedSection(page).getByText('R302-BETA-S1'), '刷新后应记住本机折叠态，内容保持折叠').toHaveCount(0, { timeout: 5_000 });

    // 展开后，先拦截 PUT /api/prefs/pinned 返回 400 PINNED_LIMIT_EXCEEDED 验证失败回滚与错误提示
    await pinnedHeaderBtn(page).click();
    await expect(pinnedSection(page)).toContainText('R302-BETA-S1', { timeout: 8_000 });

    await page.route('**/api/prefs/pinned', (route) => {
      if (route.request().method() === 'PUT') {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: '置顶数量已达上限（最多 100 项）', code: 'PINNED_LIMIT_EXCEEDED' }),
        });
      }
      return route.continue();
    });

    // 在主列表尝试置顶 Alpha 的今天会话 → API 失败应回滚并展示明确错误提示
    await expandMainProject(page, M.alpha.name);
    const alphaToday = sidebar(page).locator('[data-cgui="session-row"]').filter({ hasText: 'R302-ALPHA-TODAY' }).first();
    await openSessionActions(page, alphaToday);
    await page.getByRole('menuitem', { name: /置顶/ }).or(page.getByRole('button', { name: /^置顶/ })).first().click();

    await expect(page.getByText(/置顶数量已达上限|置顶失败|最多 100 项/).first(), 'API 失败时页面应展示明确错误提示').toBeVisible({ timeout: 8_000 });
    await expect(pinnedSection(page).getByText('R302-ALPHA-TODAY'), 'API 失败时置顶态应自动回滚，不得残留在置顶区').toHaveCount(0, { timeout: 5_000 });

    // 解除拦截，取消置顶最后一项 S1 → 「置顶」栏目立即消失
    await page.unroute('**/api/prefs/pinned');
    const pinnedS1 = pinnedSection(page).getByText('R302-BETA-S1').first();
    await pinnedS1.hover();
    const unpinBtn = pinnedSection(page).getByRole('button', { name: /取消置顶/ }).first();
    await expect(unpinBtn, '置顶项应提供一键取消置顶按钮').toBeVisible({ timeout: 5_000 });
    await unpinBtn.click();
    await expect(pinnedHeaderBtn(page), '取消最后一项后「置顶」栏目应立即消失').toHaveCount(0, { timeout: 10_000 });
  });

  // ── T11 [类别 3 · B06-UI] ──
  test('T11 [B06-UI] 权限受限置顶会话：展示受限行、点击给权限指引、豁免临时筛选、搜索匹配、随隐藏工作区隐藏、不可勾选删除且可一键取消置顶', async ({ page }) => {
    const M = getM();
    const deniedSid = M.denied.sessions.s1.sid;
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: deniedSid, pinned: true, projectHash: M.denied.hash });
    // 将 denied 工作区会话目录设为 000 模拟 EACCES
    fs.chmodSync(M.denied.pDir, 0o000);

    try {
      await bootApp(page);
      await expect(pinnedHeaderBtn(page), '存在权限受限置顶会话时顶部应渲染「置顶」栏目').toBeVisible({ timeout: 10_000 });
      const pSec = pinnedSection(page);

      // 展示受限提示行（不静默消失）
      const deniedRow = pSec.locator('[role="button"], button, div').filter({ hasText: /无权限|权限受限|无法读取|拒绝访问|00000000/ }).first();
      await expect(deniedRow, '顶部「置顶」区应展示权限受限提示行').toBeVisible({ timeout: 10_000 });

      // 点击给出权限指引提示
      await deniedRow.click();
      await expect(page.getByText(/权限|完全磁盘访问|拒绝访问|无法读取/).first(), '点击受限行应给出权限指引').toBeVisible({ timeout: 8_000 });

      // 施加临时筛选（今天）时受限行豁免保留不崩溃
      await openViewMenu(page);
      await page.getByRole('button', { name: '今天', exact: true }).or(page.getByText('今天', { exact: true })).first().click();
      await page.keyboard.press('Escape');
      await expect(deniedRow, '施加临时筛选时权限受限行应豁免保留').toBeVisible({ timeout: 5_000 });

      // 重置筛选
      const resetBtn = sidebar(page).getByRole('button', { name: /重置筛选/ }).first();
      if (await resetBtn.isVisible().catch(() => false)) await resetBtn.click();

      // 搜索时可按短 ID / 工作区名 / 受限文案匹配
      const search = sidebar(page).locator('[data-cgui="sidebar-search"], input[type="search"], input[placeholder*="搜索"]').first();
      await search.fill(deniedSid.slice(0, 8));
      await expect(deniedRow, '搜索会话短 ID 时应匹配权限受限行').toBeVisible({ timeout: 5_000 });
      await search.fill('no-such-keyword-zzzz-9999');
      await expect(deniedRow, '不相关搜索词时应过滤掉权限受限行').toBeHidden({ timeout: 5_000 });
      await search.fill('');

      // 批量多选模式下不可勾选删除
      await page.getByTestId('sidebar-batch-delete-toggle').click();
      const deniedCheckbox = deniedRow.locator('input[type="checkbox"]');
      if (await deniedCheckbox.count()) {
        await expect(deniedCheckbox.first(), '权限受限条目不得允许勾选删除').toBeDisabled();
      } else {
        await deniedRow.click().catch(() => {});
      }
      await expect(sidebar(page).getByRole('button', { name: /删除所选/ }).first(), '权限受限条目不可被勾选，删除所选按钮应保持禁用').toBeDisabled();
      await page.getByTestId('sidebar-batch-delete-toggle').click();

      // 所属工作区隐藏时同步隐藏
      await api('PUT', '/api/prefs/hidden-projects', { hidden: [M.denied.hash] });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 15_000 });
      await expect(pinnedHeaderBtn(page), '所属工作区隐藏后受限置顶项应同步隐藏').toHaveCount(0, { timeout: 8_000 });

      // 取消隐藏后复现，并允许一键取消置顶
      await api('PUT', '/api/prefs/hidden-projects', { hidden: [] });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(pinnedHeaderBtn(page), '取消隐藏后受限置顶项应复现').toBeVisible({ timeout: 15_000 });
      const unpinBtn = pinnedSection(page).getByRole('button', { name: /取消置顶/ }).first();
      await unpinBtn.click({ force: true });
      await expect(pinnedHeaderBtn(page), '一键取消置顶受限项后置顶栏应消失').toHaveCount(0, { timeout: 10_000 });
    } finally {
      try { fs.chmodSync(M.denied.pDir, 0o755); } catch { /* 忽略 */ }
    }
  });

  // ── T12 [类别 3 · B10] ──
  test('T12 [B10] 折叠未加载工作区的置顶会话执行重命名、归档与取消归档实时同步，归档后立即切「仅看已归档」即刻可见（失败自动回滚）', async ({ page }) => {
    const M = getM();
    const sid = M.beta.sessions.s2.sid;
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: sid, pinned: true, projectHash: M.beta.hash });
    await bootApp(page);

    // 确保 Beta 保持折叠未加载，且初始 archivedCount === 0
    await collapseMainProject(page, M.beta.name);
    const pSec = pinnedSection(page);
    await expect(pSec).toContainText('R302-BETA-S2', { timeout: 10_000 });

    // 1. 重命名置顶区会话 S2 → 标题立即更新
    const pinnedRow = pSec.locator('[data-cgui="session-row"], [role="button"]').filter({ hasText: 'R302-BETA-S2' }).first();
    await openSessionActions(page, pinnedRow);
    await page.getByTestId('session-actions-rename').click();
    const renameBox = page.getByPlaceholder(/自定义标题/).first();
    await renameBox.fill('R302-BETA-S2-已改名');
    await renameBox.press('Enter');
    await expect(pSec, '重命名后顶部置顶区应即时显示新标题').toContainText('R302-BETA-S2-已改名', { timeout: 10_000 });

    // 2. 模拟归档 API 失败 → 自动回滚原状（S2 留在默认置顶区）
    await page.route('**/api/sessions/*/archive*', (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: '归档服务模拟失败' }),
    }));
    const renamedRow = pSec.locator('[data-cgui="session-row"], [role="button"]').filter({ hasText: 'R302-BETA-S2-已改名' }).first();
    await openSessionActions(page, renamedRow);
    await page.getByRole('menuitem', { name: /归档/ }).or(page.getByRole('button', { name: /归档/ })).first().click();
    await expect(pSec, '归档失败后应自动回滚，会话保留在默认置顶区').toContainText('R302-BETA-S2-已改名', { timeout: 8_000 });
    await page.unroute('**/api/sessions/*/archive*');

    // 3. 真实归档 S2 → 立即退出默认置顶区，且无需等待轮询立即开启「仅看已归档」即可见 Beta 与 S2
    await openSessionActions(page, renamedRow);
    await page.getByRole('menuitem', { name: /归档/ }).or(page.getByRole('button', { name: /归档/ })).first().click();
    await expect(pSec.getByText('R302-BETA-S2-已改名'), '归档后会话应立即退出默认置顶区').toHaveCount(0, { timeout: 8_000 });

    await openViewMenu(page);
    await page.getByText('仅看已归档').first().click();
    await page.keyboard.press('Escape');

    // 立刻可见置顶区与工作区 Beta（archivedCount 已实时 +1）
    await expect(pinnedSection(page), '开启「仅看已归档」后应立刻在置顶区可见刚归档的 S2').toContainText('R302-BETA-S2-已改名', { timeout: 8_000 });
    await expect(mainProjectRow(page, M.beta.name), '开启「仅看已归档」后原无归档的折叠工作区 Beta 应立即可见').toBeVisible({ timeout: 8_000 });

    // 4. 在归档视图下取消归档 S2 → 立即退出归档视图并恢复至默认置顶区
    const archPinnedRow = pinnedSection(page).locator('[data-cgui="session-row"], [role="button"]').filter({ hasText: 'R302-BETA-S2-已改名' }).first();
    await openSessionActions(page, archPinnedRow);
    await page.getByRole('menuitem', { name: /取消归档|恢复/ }).or(page.getByRole('button', { name: /取消归档|恢复/ })).first().click();
    await sidebar(page).getByRole('button', { name: /重置筛选/ }).first().click();
    await expect(pinnedSection(page), '取消归档后 S2 应立即回到默认置顶区').toContainText('R302-BETA-S2-已改名', { timeout: 8_000 });
  });

  // ── T13 [类别 3 · B11] ──
  test('T13 [B11] 删除已置顶会话：撤销窗内隐藏与撤销恢复、仅置顶区可见时折叠置顶栏立即落实删除、单列表折叠置顶栏不误提前删、批量删含归档准确扣减', async ({ page }) => {
    const M = getM();
    const s3 = M.beta.sessions.s3;
    const s4 = M.beta.sessions.s4;
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: s3.sid, pinned: true, projectHash: M.beta.hash });
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: s4.sid, pinned: true, projectHash: M.beta.hash });
    await bootApp(page);
    await collapseMainProject(page, M.beta.name);

    const pSec = pinnedSection(page);
    await expect(pSec).toContainText('R302-BETA-S3', { timeout: 10_000 });

    // ① 撤销窗内 S3 即时隐藏，点「撤销」完整恢复
    const s3Row = pSec.locator('[data-cgui="session-row"], [role="button"]').filter({ hasText: 'R302-BETA-S3' }).first();
    await s3Row.hover();
    await s3Row.locator('[data-testid="session-quick-delete-btn"]').first().click();
    await page.locator('[data-cgui-confirm]').getByRole('button', { name: '删除', exact: true }).click();
    await expect(pSec.getByText('R302-BETA-S3'), '撤销窗内 S3 应即时隐藏').toHaveCount(0, { timeout: 5_000 });

    const undoBtn = page.getByRole('button', { name: /撤销/ }).first();
    await expect(undoBtn, '删除后撤销窗内应出现「撤销」入口').toBeVisible({ timeout: 5_000 });
    await undoBtn.click();
    await expect(pSec, '点击撤销后 S3 应完整恢复').toContainText('R302-BETA-S3', { timeout: 8_000 });

    // ② 单列表模式下单删 S3 后立刻折叠置顶栏目 → 不误提前发 DELETE，仍可撤销
    await openViewMenu(page);
    await page.getByText('单列表').first().click();
    await page.keyboard.press('Escape');

    let earlyDeleteFired = false;
    const onReq = (req) => {
      if (req.method() === 'DELETE' && req.url().includes(`/api/sessions/${s3.sid}`)) earlyDeleteFired = true;
    };
    page.on('request', onReq);
    const s3RowFlat = pinnedSection(page).locator('[data-cgui="session-row"], [role="button"]').filter({ hasText: 'R302-BETA-S3' }).first();
    await s3RowFlat.hover();
    await s3RowFlat.locator('[data-testid="session-quick-delete-btn"]').first().click();
    await page.locator('[data-cgui-confirm]').getByRole('button', { name: '删除', exact: true }).click();
    await pinnedHeaderBtn(page).click(); // 折叠置顶栏目
    await page.waitForTimeout(800);
    expect(earlyDeleteFired, '单列表模式下折叠置顶栏不得误提前落实 DELETE').toBe(false);
    await page.getByRole('button', { name: /撤销/ }).first().click();
    page.off('request', onReq);
    await pinnedHeaderBtn(page).click(); // 重新展开置顶栏目

    // 切回按工作区模式
    await openViewMenu(page);
    await page.getByText('按工作区').first().click();
    await page.keyboard.press('Escape');
    await collapseMainProject(page, M.beta.name);

    // ③ 仅置顶区可见（所属工作区折叠）且撤销窗内折叠置顶栏目 → 立即落实删除并移除置顶记录
    const delRespP = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().includes(`/api/sessions/${s4.sid}`), { timeout: 10_000 });
    const s4Row = pinnedSection(page).locator('[data-cgui="session-row"], [role="button"]').filter({ hasText: 'R302-BETA-S4' }).first();
    await s4Row.hover();
    await s4Row.locator('[data-testid="session-quick-delete-btn"]').first().click();
    await page.locator('[data-cgui-confirm]').getByRole('button', { name: '删除', exact: true }).click();
    await pinnedHeaderBtn(page).click(); // 立刻折叠置顶栏触发立即落实
    const delResp = await delRespP;
    expect(delResp.status(), '仅置顶区可见时折叠置顶栏应立即落实 DELETE 返回 200').toBe(200);
    const pinAfter = await api('GET', '/api/prefs/pinned');
    expect(pinAfter.json.sessions.includes(s4.sid), '删除后应同步移除置顶记录').toBe(false);

    // ④ 批量删除含已归档会话 → 准确扣减 archivedCount 并移除置顶记录
    await pinnedHeaderBtn(page).click();
    const archSid = M.alpha.sessions.archived.sid;
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: archSid, pinned: true, projectHash: M.alpha.hash });
    await openViewMenu(page);
    await page.getByText('仅看已归档').first().click();
    await page.keyboard.press('Escape');

    await page.getByTestId('sidebar-batch-delete-toggle').click();
    await pinnedSection(page).getByText('R302-ALPHA-ARCH').first().click();
    await sidebar(page).getByRole('button', { name: /删除所选/ }).first().click();
    await page.locator('[data-cgui-confirm]').getByRole('button', { name: '删除', exact: true }).click();

    await expect.poll(async () => {
      const pr = await api('GET', '/api/projects');
      const list = Array.isArray(pr.json) ? pr.json : pr.json?.projects || [];
      return list.find((p) => p.hash === M.alpha.hash)?.archivedCount;
    }, { timeout: 10_000, message: '批量删除已归档会话后 Alpha 的 archivedCount 应实时归零' }).toBe(0);
    const pinEnd = await api('GET', '/api/prefs/pinned');
    expect(pinEnd.json.sessions.includes(archSid), '批量删除后对应置顶记录应清除').toBe(false);
  });

  // ── T14 [类别 4 · B12] ──
  test('T14 [B12] 隐藏已置顶工作区刷新首帧不闪烁、隐藏列表请求失败不锁死置顶区、置顶 Worktree 关闭 WT 仍可见', async ({ page }) => {
    const M = getM();
    await api('PUT', '/api/prefs/pinned', { kind: 'project', id: M.beta.hash, pinned: true });
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: M.beta.sessions.s1.sid, pinned: true, projectHash: M.beta.hash });
    await api('PUT', '/api/prefs/pinned', { kind: 'project', id: M.alpha.hash, pinned: true });
    await api('PUT', '/api/prefs/hidden-projects', { hidden: [M.beta.hash] });

    // ① 延迟 hidden-projects 400ms，验证加载首帧不闪烁已隐藏的 Beta 及其会话
    let hiddenReleased = false;
    let flickeredBeforeHiddenLoaded = false;
    await page.route('**/api/prefs/hidden-projects', async (route) => {
      await new Promise((r) => setTimeout(r, 400));
      hiddenReleased = true;
      await route.continue();
    });

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const deadline = Date.now() + 600;
    while (!hiddenReleased && Date.now() < deadline) {
      const txt = await sidebar(page).innerText().catch(() => '');
      if (txt.includes(M.beta.name) || txt.includes('R302-BETA-S1')) {
        flickeredBeforeHiddenLoaded = true;
        break;
      }
      await page.waitForTimeout(35);
    }
    expect(flickeredBeforeHiddenLoaded, '冷启动等待 hidden-projects 结束前不得闪烁已隐藏置顶项').toBe(false);
    await expect(pinnedSection(page), '加载完成后非隐藏的 Alpha 应在置顶区正常显示').toContainText(M.alpha.name, { timeout: 15_000 });
    await expect(pinnedSection(page)).not.toContainText(M.beta.name);
    await page.unroute('**/api/prefs/hidden-projects');

    // 取消隐藏后 Beta 及其置顶会话复现
    await api('PUT', '/api/prefs/hidden-projects', { hidden: [] });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(pinnedSection(page), '取消隐藏后 Beta 应复现').toContainText(M.beta.name, { timeout: 15_000 });
    await expect(pinnedSection(page), '取消隐藏后 Beta 置顶会话应复现').toContainText('R302-BETA-S1', { timeout: 10_000 });

    // ② hidden-projects 接口返回 500 时不得锁死置顶区
    await page.route('**/api/prefs/hidden-projects', (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'hidden list down' }),
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(pinnedSection(page), '隐藏列表请求失败时绝不锁死置顶区，仍应展示置顶项').toContainText(M.alpha.name, { timeout: 15_000 });
    await page.unroute('**/api/prefs/hidden-projects');

    // ③ 显式置顶 Worktree 工作区 W，在无筛选态关闭 WT 按钮后仍在置顶区保持可见
    await api('PUT', '/api/prefs/pinned', { kind: 'project', id: M.wt.hash, pinned: true });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 15_000 });
    const wtBtn = sidebar(page).getByRole('button', { name: /Worktree/i }).first();
    await expect(wtBtn, '侧栏顶部应有 Worktree(WT) 切换按钮').toBeVisible({ timeout: 8_000 });
    if ((await wtBtn.getAttribute('aria-pressed')) === 'true') {
      await wtBtn.click();
    }
    await expect(pinnedSection(page), '无筛选态关闭 WT 按钮后，被显式置顶的 Worktree 仍应在置顶区可见')
      .toContainText(M.wt.name, { timeout: 10_000 });
  });

  // ── T15 [类别 4 · B13，已对齐 r359 P1-PINNED-DEDUPE-01 已置顶单会话全局去重契约] ──
  test('T15 [B13] 批量多选模式：已置顶单会话唯一展示，置顶项目与主列表共享会话双处勾选同步，全选/计数去重仅计 1 次', async ({ page }) => {
    const M = getM();
    const s5 = M.beta.sessions.s5;
    await api('PUT', '/api/prefs/pinned', { kind: 'project', id: M.beta.hash, pinned: true });
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: s5.sid, pinned: true, projectHash: M.beta.hash });
    await bootApp(page);

    // 展开顶部置顶项目 Beta 以及下方主列表 Beta
    const betaProjRows = sidebar(page).locator('[data-cgui="project-row"]').filter({ hasText: M.beta.name });
    await expect(betaProjRows).toHaveCount(2, { timeout: 10_000 });
    for (let i = 0; i < 2; i += 1) {
      if ((await betaProjRows.nth(i).getAttribute('aria-expanded')) !== 'true') {
        await betaProjRows.nth(i).click();
      }
    }

    // r359 P1-PINNED-DEDUPE-01：已单独置顶的 S5 仅在顶部「置顶」单会话区出现 1 处（不再在置顶项目子列表与主列表重复）
    const s5Instances = sidebar(page).locator('[data-cgui="session-row"], [role="button"]').filter({ hasText: 'R302-BETA-S5' });
    await expect(s5Instances, '已单独置顶的会话 S5 应仅在顶部置顶单会话区唯一展示 1 处').toHaveCount(1, { timeout: 10_000 });

    // 未单独置顶的 S1 仍同时出现在顶部置顶项目 Beta 子列表与下方主列表 Beta 子列表共 2 处
    const s1Instances = sidebar(page).locator('[data-cgui="session-row"], [role="button"]').filter({ hasText: 'R302-BETA-S1' });
    await expect(s1Instances, '未单独置顶的会话 S1 应同时出现在置顶项目子列表与下方主列表共 2 处').toHaveCount(2, { timeout: 10_000 });

    // 进入批量多选模式并勾选第 1 处 S1
    await page.getByTestId('sidebar-batch-delete-toggle').click();
    await s1Instances.first().click();

    // 断言选中计数仅计 1 条，且两处勾选态同步
    await expect(sidebar(page), '同一会话双处重复渲染时已选计数应仅计 1 条').toContainText(/已选\s*1|删除所选\s*\(?\s*1\s*\)?/, { timeout: 5_000 });
    const checkedStates = await s1Instances.evaluateAll((els) => els.map((el) => {
      const cb = el.querySelector('input[type="checkbox"]');
      return cb ? cb.checked : el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true';
    }));
    expect(checkedStates, '两处 S1 勾选状态必须同步为选中').toEqual([true, true]);

    // 点击「全选」与「取消全选」：对 Beta 内的重复会话及单独置顶的 S5 去重仅计一次
    const selectAllBtn = sidebar(page).getByRole('button', { name: /全选/ }).first();
    await expect(selectAllBtn, '批量工具条应提供「全选」按钮').toBeVisible({ timeout: 5_000 });
    await selectAllBtn.click();

    // 当前仅展开了 Beta（含 s1, s2, s3, s5 等独立会话；s4 如在前用例已删则余 4 条），去重后绝对等于不重复的 sessionId 数量
    const betaApi = await api('GET', `/api/projects/${encodeURIComponent(M.beta.hash)}/sessions`);
    const betaActiveCount = (Array.isArray(betaApi.json) ? betaApi.json : betaApi.json?.sessions || []).filter((x) => !x.archived).length;
    await expect(sidebar(page), `全选计数应去重等于独立会话数 ${betaActiveCount}`).toContainText(
      new RegExp(`已选\\s*${betaActiveCount}|删除所选\\s*\\(?\\s*${betaActiveCount}\\s*\\)?`),
      { timeout: 5_000 },
    );

    const clearAllBtn = sidebar(page).getByRole('button', { name: /取消全选|清空/ }).first();
    await clearAllBtn.click();
    await expect(sidebar(page).getByRole('button', { name: /删除所选/ }).first(), '取消全选后删除按钮应禁用').toBeDisabled({ timeout: 5_000 });
  });

  // ── T16 [类别 4 · B14] ──
  test('T16 [B14] 顶栏工作区选择器定位滚动：点选已置顶项目 P 或底部工作区时，始终滚动展开下方主列表对应行而不误跳顶部置顶区', async ({ page }) => {
    const M = getM();
    // 置顶最靠下的填充工作区 r302-ws-pad-14，确保主列表里它在可视区下方、同时顶部置顶区也有它的副本
    const targetPad = M.pads[M.pads.length - 1];
    await api('PUT', '/api/prefs/pinned', { kind: 'project', id: targetPad.hash, pinned: true });
    await bootApp(page);

    const allTargetRows = sidebar(page).locator('[data-cgui="project-row"]').filter({ hasText: targetPad.name });
    await expect(allTargetRows, '目标工作区应同时出现在顶部置顶区与下方主列表').toHaveCount(2, { timeout: 10_000 });

    // 从顶栏工作区选择器点选该工作区
    const pickerBtn = page.locator('[data-tour="workspace-picker"] button').first();
    await expect(pickerBtn).toBeVisible({ timeout: 10_000 });
    await pickerBtn.click();
    const opt = page.getByRole('option').filter({ hasText: targetPad.name }).first();
    await expect(opt).toBeVisible({ timeout: 10_000 });
    await opt.click();

    // 断言：展开并滚动到位的必须是下方主列表的副本（.last()），而非停在顶部的置顶区副本（.first()）
    await expect.poll(async () => {
      return page.evaluate((name) => {
        const rows = [...document.querySelectorAll('[data-cgui="project-row"]')].filter((el) => (el.textContent || '').includes(name));
        if (rows.length < 2) return null;
        const mainRow = rows[rows.length - 1];
        let scroller = mainRow.parentElement;
        while (scroller && scroller !== document.body) {
          const st = getComputedStyle(scroller);
          if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 20) break;
          scroller = scroller.parentElement;
        }
        const sRect = scroller ? scroller.getBoundingClientRect() : null;
        const rRect = mainRow.getBoundingClientRect();
        return {
          mainExpanded: mainRow.getAttribute('aria-expanded'),
          scrolledDown: scroller ? scroller.scrollTop > 0 : false,
          mainVisibleInScroller: sRect ? (rRect.top >= sRect.top - 5 && rRect.bottom <= sRect.bottom + 5) : false,
        };
      }, targetPad.name);
    }, { timeout: 10_000, message: '顶栏工作区选择器应滚动并展开下方主工作区对应行，而非误跳顶部置顶区' }).toEqual({
      mainExpanded: 'true',
      scrolledDown: true,
      mainVisibleInScroller: true,
    });
  });

  // ── T17 [类别 4 · B15] ──
  test('T17 [B15] 按工作区/单列表模式顶部保留置顶栏、单列表组合筛选生效、手动排序在筛选或搜索时禁用拖拽柄且不丢隐藏项排位', async ({ page }) => {
    const M = getM();
    const padHidden = M.pads[0];
    const order = [M.alpha.hash, padHidden.hash, M.beta.hash, M.gamma.hash];
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: M.beta.sessions.s1.sid, pinned: true, projectHash: M.beta.hash });
    await api('PUT', '/api/prefs/hidden-projects', { hidden: [padHidden.hash] });
    await api('PUT', '/api/prefs/sidebar-view', { groupMode: 'project', sortMode: 'manual', projectOrder: order, showAutomationSessions: true });
    await bootApp(page);

    // 1. 按工作区 + 手动排序：顶部置顶区不允许拖拽，下方主列表可拖拽；开启临时筛选或搜索词时禁用下方拖拽柄
    const pinnedDraggable = await pinnedSection(page).locator('[draggable="true"]').count();
    expect(pinnedDraggable, '顶部「置顶」区不得支持拖拽排序').toBe(0);

    const dragHandleCount = async () => sidebar(page).locator('[data-cgui="project-row"]').last().locator('xpath=ancestor::*[self::div or self::li][1]').evaluate((el) => {
      const container = el.closest('[data-cgui="sidebar"], aside');
      if (!container) return 0;
      return container.querySelectorAll('[draggable="true"], [data-cgui="drag-handle"], [aria-label*="拖拽"]').length;
    });
    const baselineDrag = await dragHandleCount();
    expect(baselineDrag, '无筛选无搜索的手动排序模式下主工作区应启用拖拽柄').toBeGreaterThan(0);

    // 激活「今天」筛选 → 拖拽柄禁用
    await openViewMenu(page);
    await page.getByText('今天', { exact: true }).first().click();
    await page.keyboard.press('Escape');
    expect(await dragHandleCount(), '激活临时筛选时下方主工作区手动拖拽柄必须禁用').toBe(0);

    // 清除筛选后恢复
    await sidebar(page).getByRole('button', { name: /重置筛选/ }).first().click();
    expect(await dragHandleCount(), '清除筛选后手动拖拽柄应恢复').toBeGreaterThan(0);

    // 输入搜索词时同样禁用拖拽柄，清空后恢复且隐藏项排位无损
    const search = sidebar(page).locator('[data-cgui="sidebar-search"]').first();
    await search.fill('R302');
    expect(await dragHandleCount(), '存在搜索词时下方主工作区手动拖拽柄必须禁用').toBe(0);
    await search.fill('');
    expect(await dragHandleCount(), '清空搜索词后拖拽柄应恢复').toBeGreaterThan(0);

    const viewAfter = await api('GET', '/api/prefs/sidebar-view');
    expect(viewAfter.json.projectOrder, '隐藏工作区排位必须保持无损').toEqual(order);

    // 2. 切到「单列表」模式：顶部仍保留「置顶」栏目，并正常结合「今天」筛选命中今日会话、过滤 60 天前旧会话
    await openViewMenu(page);
    await page.getByText('单列表').first().click();
    await page.getByText('今天', { exact: true }).first().click();
    await page.keyboard.press('Escape');

    await expect(pinnedHeaderBtn(page), '单列表模式下顶部仍应保留「置顶」栏目').toBeVisible({ timeout: 8_000 });
    await expect(sidebar(page), '单列表 + 今天筛选应展示今日会话').toContainText('R302-ALPHA-TODAY', { timeout: 12_000 });
    await expect(sidebar(page), '单列表 + 今天筛选不应展示 60 天前旧会话').not.toContainText('R302-ALPHA-60D');
  });

  // ── T18 [类别 5 · B16] ──
  test('T18 [B16] 活跃时间筛选（今天/最近7天/最近30天）：精准按时间窗过滤、视图按钮高亮计数、顶部筛选条、置顶区「可见/基数总数」与菜单保持打开', async ({ page }) => {
    const M = getM();
    // 置顶 1 条今天会话 + 1 条 60 天前会话（基数总数 = 2）
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: M.alpha.sessions.today.sid, pinned: true, projectHash: M.alpha.hash });
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: M.alpha.sessions.d60.sid, pinned: true, projectHash: M.alpha.hash });
    await bootApp(page);

    // 无筛选时置顶区计数显示基数总数 2
    await expect(pinnedHeaderBtn(page), '无筛选时置顶区计数应显示有效基数总数 2').toContainText('2', { timeout: 8_000 });
    await expect(pinnedHeaderBtn(page)).not.toContainText('/');

    // 监控折叠的 60 天前填充工作区不应被批量拉取 sessions
    const padFetched = [];
    page.on('request', (req) => {
      if (req.url().includes('/sessions') && req.url().includes('r302-ws-pad-')) {
        padFetched.push(req.url());
      }
    });

    await expandMainProject(page, M.alpha.name);
    await openViewMenu(page);

    // 1. 选「今天」：菜单保持打开支持组合筛选；Alpha 下仅留今天会话；置顶区显示 1/2；视图按钮高亮带激活数；顶部出现筛选条
    await page.getByText('今天', { exact: true }).first().click();
    await expect(page.getByText('最近 7 天', { exact: true }).first(), '切换筛选后视图菜单应保持打开支持组合筛选').toBeVisible({ timeout: 3_000 });
    await expect(pinnedHeaderBtn(page), '筛选隐藏部分置顶项时计数应显示 1/2').toContainText(/1\s*\/\s*2/, { timeout: 8_000 });
    await expect(sidebar(page).getByRole('button', { name: /重置筛选/ }).first(), '筛选生效时顶部应显示筛选条与「重置筛选」').toBeVisible({ timeout: 5_000 });
    await expect(sidebar(page)).toContainText('R302-ALPHA-TODAY');
    await expect(sidebar(page)).not.toContainText('R302-ALPHA-3D');
    await expect(sidebar(page)).not.toContainText('R302-ALPHA-15D');
    await expect(sidebar(page)).not.toContainText('R302-ALPHA-60D');

    // 2. 选「最近 7 天」：包含今天与 3 天前，不含 15 天前/60 天前
    await page.getByText('最近 7 天', { exact: true }).first().click();
    await expect(sidebar(page)).toContainText('R302-ALPHA-3D', { timeout: 5_000 });
    await expect(sidebar(page)).not.toContainText('R302-ALPHA-15D');

    // 3. 选「最近 30 天」：包含今天、3 天前、15 天前，不含 60 天前
    await page.getByText('最近 30 天', { exact: true }).first().click();
    await expect(sidebar(page)).toContainText('R302-ALPHA-15D', { timeout: 5_000 });
    await expect(sidebar(page)).not.toContainText('R302-ALPHA-60D');

    // 性能边界：开启活跃时间筛选时不向未命中折叠填充工作区发批量 sessions 请求
    expect(padFetched, '开启活跃时间筛选时不得向未命中折叠工作区发批量会话请求').toEqual([]);
  });

  // ── T19 [类别 5 · B17] ──
  test('T19 [B17] 会话状态筛选：「运行中」仅留运行中工作区与会话；「待处理 / 未读」精准保留折叠工作区中的待审批授权与刚完成未读会话', async ({ page }) => {
    const M = getM();
    await bootApp(page);

    // 1. 启动运行中会话（Gamma RUN）
    await startFakeCliTurn(page, M.gamma.name, 'R302-GAMMA-RUN', '[[r302:hold:t19run]] 保持运行态', 't19run');
    // 2. 启动待审批授权会话（Gamma PERM）
    await startFakeCliTurn(page, M.gamma.name, 'R302-GAMMA-PERM', '[[r302:perm:t19perm]] 申请工具授权', 't19perm');
    await expect(page.getByRole('button', { name: '拒绝', exact: true }).first(), '授权卡应挂出').toBeVisible({ timeout: 15_000 });

    // 3. 制造刚完成未查看会话（Gamma UNREAD）：开跑后切走至 Alpha，再放行完成
    await startFakeCliTurn(page, M.gamma.name, 'R302-GAMMA-UNREAD', '[[r302:hold:t19unread]] 后台完成未读', 't19unread');
    await expandMainProject(page, M.alpha.name);
    await sidebar(page).locator('[data-cgui="session-row"]').filter({ hasText: 'R302-ALPHA-TODAY' }).first().click();
    releaseGate('t19unread');
    await page.waitForTimeout(800);

    // 折叠 Gamma 验证折叠态工作区仍能被精准保留
    await collapseMainProject(page, M.gamma.name);

    // 筛选「运行中」：保留 Gamma，过滤掉无运行中会话的 Alpha/Beta
    await openViewMenu(page);
    await page.getByText('运行中', { exact: true }).first().click();
    await page.keyboard.press('Escape');
    await expect(mainProjectRow(page, M.gamma.name), '「运行中」筛选应保留含运行中会话的工作区 Gamma').toBeVisible({ timeout: 8_000 });
    await expect(mainProjectRow(page, M.beta.name), '「运行中」筛选应过滤无运行中会话的工作区 Beta').toHaveCount(0, { timeout: 8_000 });

    // 筛选「待处理 / 未读」：精准保留存在待审批授权和刚完成未读会话的折叠工作区 Gamma，展开后可见对应会话
    await openViewMenu(page);
    await page.getByText(/待处理.*未读|待处理|未读/).first().click();
    await page.keyboard.press('Escape');
    await expect(mainProjectRow(page, M.gamma.name), '「待处理 / 未读」应保留存在待审批/未读的折叠工作区 Gamma').toBeVisible({ timeout: 8_000 });
    await expandMainProject(page, M.gamma.name);
    await expect(sidebar(page), '展开 Gamma 后应可见待审批授权或未读会话').toContainText(/R302-GAMMA-PERM|R302-GAMMA-UNREAD/, { timeout: 8_000 });

    // 清理：放行运行中门控，切回 R302-GAMMA-PERM 拒绝挂起的授权卡并等待授权清理完成
    releaseGate('t19run');
    const permRow = sidebar(page).locator('[data-cgui="session-row"]').filter({ hasText: 'R302-GAMMA-PERM' }).first();
    if (!(await permRow.isVisible().catch(() => false))) {
      const resetBtn = sidebar(page).getByRole('button', { name: /重置筛选/ }).first();
      if (await resetBtn.isVisible().catch(() => false)) await resetBtn.click();
      await expandMainProject(page, M.gamma.name);
    }
    await expect(permRow, '清理阶段应可见待审批会话 R302-GAMMA-PERM').toBeVisible({ timeout: 8_000 });
    await permRow.click();
    const deny = page.getByRole('button', { name: '拒绝', exact: true }).first();
    await expect(deny, '切回 R302-GAMMA-PERM 后授权卡「拒绝」按钮应可见').toBeVisible({ timeout: 10_000 });
    await deny.click();
    await expect.poll(async () => {
      const p = await api('GET', '/api/permissions/pending');
      return Array.isArray(p.json?.items) ? p.json.items.length : -1;
    }, { timeout: 10_000, message: '点击拒绝后挂起待审批授权应清零' }).toBe(0);
  });

  // ── T20 [类别 5 · B18-UI] ──
  test('T20 [B18-UI] 全局「仅看已归档」筛选：不向无归档折叠工作区发请求，并与单工作区 ⋯ 菜单归档入口协调且支持一键退出', async ({ page }) => {
    const M = getM();
    // 给 Alpha 预置一条已归档会话（确保独立于 T13 的删归档）
    const extraArchSid = '00000000-0000-4000-8000-000000302888';
    const f = path.join(M.alpha.pDir, `${extraArchSid}.jsonl`);
    const nowIso = new Date().toISOString();
    fs.writeFileSync(f, [
      JSON.stringify({ type: 'summary', summary: 'R302-T20-ARCH 全局归档检验会话', leafUuid: `${extraArchSid}-a1` }),
      JSON.stringify({ isSidechain: false, userType: 'external', cwd: M.alpha.path, sessionId: extraArchSid, type: 'user', uuid: `${extraArchSid}-u0`, parentUuid: null, timestamp: nowIso, message: { role: 'user', content: 'R302-T20-ARCH 全局归档检验会话' } }),
      JSON.stringify({ isSidechain: false, userType: 'external', cwd: M.alpha.path, sessionId: extraArchSid, type: 'assistant', uuid: `${extraArchSid}-a1`, parentUuid: `${extraArchSid}-u0`, timestamp: nowIso, message: { id: 'm-t20', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'arch ok' }] } }),
    ].join('\n') + '\n');
    fs.writeFileSync(`${f}.archived`, '');

    await bootApp(page);

    const zeroArchFetched = [];
    page.on('request', (req) => {
      if (req.url().includes('/sessions') && req.url().includes('r302-ws-pad-')) {
        zeroArchFetched.push(req.url());
      }
    });

    await openViewMenu(page);
    await page.getByText('仅看已归档').first().click();
    await page.keyboard.press('Escape');

    // Alpha 有归档可见，展开后仅展示已归档会话，不展示活跃会话；无归档的填充工作区不发批量请求
    await expect(mainProjectRow(page, M.alpha.name), '含已归档会话的 Alpha 应可见').toBeVisible({ timeout: 8_000 });
    await expandMainProject(page, M.alpha.name);
    await expect(sidebar(page)).toContainText('R302-T20-ARCH', { timeout: 8_000 });
    await expect(sidebar(page)).not.toContainText('R302-ALPHA-TODAY');
    expect(zeroArchFetched, '开启「仅看已归档」时不得向 archivedCount=0 的折叠工作区发批量请求').toEqual([]);

    // 打开 Alpha 行 ⋯ 菜单：应与全局归档状态协调，提供退出全局归档视图入口
    const alphaRow = mainProjectRow(page, M.alpha.name);
    await alphaRow.hover();
    await alphaRow.locator('xpath=..').getByRole('button', { name: /工作区操作/ }).first().click();
    const exitGlobalArch = page.getByText(/退出.*归档|显示正常会话|取消仅看已归档|全部会话/).first();
    await expect(exitGlobalArch, '工作区 ⋯ 菜单应与全局归档态协调并提供一键退出全局归档入口').toBeVisible({ timeout: 6_000 });
    await exitGlobalArch.click();

    await expect(sidebar(page).getByRole('button', { name: /重置筛选/ }), '一键退出全局归档后顶部临时筛选条应消失').toHaveCount(0, { timeout: 8_000 });
    await expect(sidebar(page), '退出全局归档后应恢复显示活跃会话').toContainText('R302-ALPHA-TODAY', { timeout: 8_000 });
  });

  // ── T21 [类别 5 · B19-UI] ──
  test('T21 [B19-UI] 显示自动化会话偏好：关闭后全视图隐藏不进筛选条、刷新与跨标签页同步、仅自动化工作区显示「已隐藏 N 条自动化会话」及快捷恢复、失败回滚', async ({ page, context }) => {
    const M = getM();
    // 真实创建并运行 2 条自动化任务：1 条在 Alpha（并置顶），1 条在 AutoOnly 工作区
    const mkAuto = async (name, cwd, marker) => {
      const c = await api('POST', '/api/automations', {
        name,
        prompt: `[[r302:ok:${marker}]] ${name}`,
        cwd,
        scheduleType: 'cron',
        cronExpr: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        enabled: false,
      });
      expect(c.status, `创建自动化任务应 201，实际 ${c.status}`).toBe(201);
      const run = await api('POST', `/api/automations/${c.json.task.id}/run`);
      expect(run.status).toBe(202);
      const done = await waitRunTerminal(run.json.run.id);
      expect(done.status).toBe('succeeded');
      expect(done.sessionId).toBeTruthy();
      return done.sessionId;
    };

    const autoAlphaSid = await mkAuto('R302自动化Alpha任务', M.alpha.path, 'autoA');
    await mkAuto('R302自动化独占任务', M.autoOnly.path, 'autoOnly');
    await api('PUT', '/api/prefs/pinned', { kind: 'session', id: autoAlphaSid, pinned: true, projectHash: M.alpha.hash });

    await bootApp(page);
    await expect(pinnedSection(page), '默认开启「显示自动化会话」时置顶区应可见自动化会话').toContainText('R302自动化Alpha任务', { timeout: 10_000 });

    // 先打开第二个标签页监听跨端 WS 同步
    const page2 = await context.newPage();
    await page2.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch {} });
    await bootApp(page2);

    // 模拟保存失败 → 开关自动回滚并提示错误
    await page.route('**/api/prefs/sidebar-view', (route) => {
      if (route.request().method() === 'PUT') {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: '写入侧栏视图偏好失败，请重试' }),
        });
      }
      return route.continue();
    });
    await openViewMenu(page);
    await page.getByText('显示自动化会话').first().click();
    await expect(page.getByText(/写入侧栏视图偏好失败|保存失败|重试/).first(), '保存失败时应提示错误').toBeVisible({ timeout: 8_000 });
    await expect(pinnedSection(page), '保存失败时应自动回滚，自动化会话仍保持可见').toContainText('R302自动化Alpha任务', { timeout: 5_000 });
    await page.unroute('**/api/prefs/sidebar-view');

    // 正常关闭「显示自动化会话」
    await page.getByText('显示自动化会话').first().click();
    await page.keyboard.press('Escape');

    // 置顶区与工作区树中均隐藏，且不常驻顶部临时筛选条
    await expect(pinnedHeaderBtn(page), '关闭自动化显示后唯一自动化置顶项隐藏，置顶区自动隐藏').toHaveCount(0, { timeout: 8_000 });
    await expect(sidebar(page).getByRole('button', { name: /重置筛选/ }), '关闭自动化显示不得触发顶部临时筛选条').toHaveCount(0);

    // 展开仅含自动化会话的 AutoOnly 工作区 → 提示「已隐藏 N 条自动化会话」并提供「显示自动化」快捷恢复
    await expandMainProject(page, M.autoOnly.name);
    await expect(sidebar(page), '仅含自动化会话的工作区应提示已隐藏自动化条数').toContainText(/已隐藏\s*\d+\s*条自动化会话/, { timeout: 8_000 });
    const showAutoQuickBtn = sidebar(page).getByRole('button', { name: /显示自动化/ }).first();
    await expect(showAutoQuickBtn, '应提供「显示自动化」快捷恢复入口').toBeVisible({ timeout: 5_000 });

    // 另一标签页通过 WS 同步为隐藏态；刷新后当前页也保持关闭态
    await expect(pinnedHeaderBtn(page2), '另一标签页应通过 WS 同步隐藏自动化置顶项').toHaveCount(0, { timeout: 8_000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 15_000 });
    await expect(pinnedHeaderBtn(page), '刷新页面后「显示自动化会话」应保持关闭持久化').toHaveCount(0, { timeout: 8_000 });

    // 点快捷恢复入口恢复显示
    await expandMainProject(page, M.autoOnly.name);
    await sidebar(page).getByRole('button', { name: /显示自动化/ }).first().click();
    await expect(pinnedSection(page), '点击「显示自动化」后应立即恢复显示自动化会话').toContainText('R302自动化Alpha任务', { timeout: 8_000 });
    await page2.close();
  });

  // ── T22 [类别 5 · B21 & B22] ──
  test('T22 [B21/B22] 点击「重置筛选」与刷新页面均复位 3 项临时筛选，且不覆盖持久化的「显示自动化会话」与分组/排序偏好', async ({ page }) => {
    await bootApp(page);

    // 设置持久化偏好：关闭「显示自动化会话」，排序设为「按名称」或「手动」
    await openViewMenu(page);
    await page.getByText('显示自动化会话').first().click();
    await page.getByText('手动').first().click();

    // 同时激活 3 项临时筛选：「今天」+「运行中」+「仅看已归档」
    await page.getByText('今天', { exact: true }).first().click();
    await page.getByText('运行中', { exact: true }).first().click();
    await page.getByText('仅看已归档').first().click();
    await page.keyboard.press('Escape');

    // r385 H1：视图菜单按钮不再显示筛选数量角标（数字遮挡图标），改由下方筛选条与「重置筛选」体现激活了 3 项
    await expect(viewMenuBtn(page).locator('[data-testid="sidebar-filter-count"]'), '视图菜单按钮不再显示筛选数量角标').toHaveCount(0, { timeout: 5_000 });
    await expect(viewMenuBtn(page), '视图菜单按钮不再显示筛选数量数字 3').not.toContainText('3', { timeout: 5_000 });
    const resetBtn = sidebar(page).getByRole('button', { name: /重置筛选/ }).first();
    await expect(resetBtn).toBeVisible({ timeout: 5_000 });

    // B21：点「重置筛选」→ 3 项临时筛选全部归位、筛选条消失，但「显示自动化会话」保持关闭
    await resetBtn.click();
    await expect(sidebar(page).getByRole('button', { name: /重置筛选/ })).toHaveCount(0, { timeout: 5_000 });
    const prefAfterReset = await api('GET', '/api/prefs/sidebar-view');
    expect(prefAfterReset.json.showAutomationSessions, '「重置筛选」绝不得覆盖持久化的 showAutomationSessions=false').toBe(false);
    expect(prefAfterReset.json.sortMode, '「重置筛选」不得覆盖持久化的排序方式').toBe('manual');

    // B22：重新激活 3 项临时筛选后刷新页面 → 临时筛选自动归位，持久化偏好保留
    await openViewMenu(page);
    await page.getByText('今天', { exact: true }).first().click();
    await page.getByText('运行中', { exact: true }).first().click();
    await page.getByText('仅看已归档').first().click();
    await page.keyboard.press('Escape');
    await expect(sidebar(page).getByRole('button', { name: /重置筛选/ }).first()).toBeVisible({ timeout: 5_000 });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 15_000 });
    await expect(sidebar(page).getByRole('button', { name: /重置筛选/ }), '刷新后 3 项临时筛选必须全部自动复位').toHaveCount(0, { timeout: 8_000 });
    const prefAfterReload = await api('GET', '/api/prefs/sidebar-view');
    expect(prefAfterReload.json.showAutomationSessions, '刷新后 showAutomationSessions=false 应持久化保留').toBe(false);
    expect(prefAfterReload.json.sortMode, '刷新后排序方式应持久化保留').toBe('manual');
  });

  // ── T23 [类别 6 · B23] ──
  test('T23 [B23] 筛选 0 结果空态与重置入口、组合筛选展开 0 命中工作区不骤然蒸发、目录 403 拒访提示永不被筛选空态覆盖', async ({ page }) => {
    const M = getM();
    await bootApp(page);

    // ① 组合筛选导致全局 0 结果 → 显示筛选无结果提示与「重置筛选」按钮
    await openViewMenu(page);
    await page.getByText('今天', { exact: true }).first().click();
    await page.getByText('运行中', { exact: true }).first().click();
    await page.getByText('仅看已归档').first().click();
    await page.keyboard.press('Escape');

    await expect(sidebar(page), '全局筛选 0 结果应提示无符合条件内容').toContainText(/没有符合当前筛选条件/, { timeout: 8_000 });
    await expect(sidebar(page).getByRole('button', { name: /重置筛选/ }).first(), '空态应提供「重置筛选」按钮').toBeVisible({ timeout: 5_000 });
    await sidebar(page).getByRole('button', { name: /重置筛选/ }).first().click();

    // ② 模拟目录 403 拒访状态，同时叠加临时筛选「今天」→ 拒访且文件未丢失提示优先显示，不被筛选无结果覆盖
    await page.route(`**/api/projects/${encodeURIComponent(M.denied.hash)}/sessions*`, (route) => route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'no-disk-access',
        error: '系统拒绝访问该工作区目录',
        hint: '系统拒绝访问该目录，您的本地会话文件未丢失，请在系统设置授予完全磁盘访问权限。',
        canOpenSettings: true,
      }),
    }));

    await openViewMenu(page);
    await page.getByText('今天', { exact: true }).first().click();
    await page.keyboard.press('Escape');

    const deniedProjRow = mainProjectRow(page, M.denied.name);
    await expect(deniedProjRow, '含今天活动时间戳的 denied 工作区应保留在列表中').toBeVisible({ timeout: 8_000 });
    await deniedProjRow.click();
    await expect(sidebar(page), '403 拒访提示必须优先显示（含拒绝访问/未丢失提示），绝不被筛选无结果文案覆盖')
      .toContainText(/拒绝访问|未丢失|完全磁盘访问/, { timeout: 8_000 });
    await page.unroute(`**/api/projects/${encodeURIComponent(M.denied.hash)}/sessions*`);

    // ③ 组合筛选下展开一个实际 0 条会话匹配的工作区：保留展开行并在区内显示温和无结果提示，工作区行不突然消失
    await sidebar(page).getByRole('button', { name: /重置筛选/ }).first().click();
    await openViewMenu(page);
    await page.getByText('今天', { exact: true }).first().click();
    await page.getByText('仅看已归档').first().click();
    await page.keyboard.press('Escape');

    // 将 Alpha 展开后检查（若某未加载工作区在组合筛选下返回 0 条，例如拦截 Beta 的 sessions 返回空数组但 Beta 曾因项目元数据保留）
    await page.route(`**/api/projects/${encodeURIComponent(M.alpha.hash)}/sessions*`, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([]),
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 15_000 });
    await openViewMenu(page);
    await page.getByText('今天', { exact: true }).first().click();
    await page.getByText('仅看已归档').first().click();
    await page.keyboard.press('Escape');

    const alphaRow = mainProjectRow(page, M.alpha.name);
    await expect(alphaRow, '组合筛选展开前 Alpha 工作区行应可见').toBeVisible({ timeout: 8_000 });
    await alphaRow.click();
    await expect(alphaRow, '展开确认 0 条命中后，该工作区行应保留展开不骤然蒸发').toBeVisible({ timeout: 5_000 });
    await expect(alphaRow).toHaveAttribute('aria-expanded', 'true');
    await expect(sidebar(page), '0 命中展开区内应展示温和无结果或重置提示').toContainText(/没有符合|暂无|重置筛选/, { timeout: 5_000 });
    await page.unroute(`**/api/projects/${encodeURIComponent(M.alpha.hash)}/sessions*`);
  });

  // ── T24 [类别 6 · B24 & B25] ──
  test('T24 [B24/B25] 快捷面板「更多」按钮降噪：仅运行中进程时无绿点红点且浮层进程项保留绿点；待审批授权+未读自动化同时存在时打红点并聚合悬停文案，清零后消失', async ({ page }) => {
    const M = getM();
    await bootApp(page);
    const moreBtn = page.getByTestId('quick-panels-more');
    await expect(moreBtn, '左侧快捷面板应有「更多」按钮').toBeVisible({ timeout: 10_000 });
    const defaultTitle = await moreBtn.getAttribute('title');
    expect(defaultTitle, '「更多」按钮应有默认悬停文案').toBeTruthy();

    // B24：启动 1 个运行中会话进程（无待审批授权、无未读自动化结果）
    await startFakeCliTurn(page, M.gamma.name, 'R302-GAMMA-RUN', '[[r302:hold:t24proc]] 保持进程运行', 't24proc');
    await expect(page.locator('[data-cgui="stop-btn"]'), '运行中会话应出现停止按钮').toHaveCount(1, { timeout: 10_000 });

    // 先打开「更多」浮层，等待「进程」条目感知到运行中进程并显示绿点与进程数（排除前端轮询尚未同步的假阴性）
    await moreBtn.click();
    const procItem = page.getByTestId('more-panel-processes');
    await expect(procItem, '「更多」浮层应包含「进程」条目').toBeVisible({ timeout: 6_000 });
    await expect.poll(async () => {
      const dots = await inspectCornerDots(procItem);
      const t = (await procItem.getAttribute('title')) || '';
      return { hasGreen: dots.hasGreen, hasCount: /\d+\s*个|运行|进程.*\d+|\(\d+\)/.test(t) || /\d+/.test(t.replace(/⌘\d+/g, '')) };
    }, { timeout: 12_000, message: '「更多」浮层内的「进程」条目自身应保留运行中绿点与进程数说明' }).toEqual({
      hasGreen: true,
      hasCount: true,
    });
    await page.keyboard.press('Escape');

    // 在进程已确认为运行态后，校验「更多」按钮自身无绿点无红点且悬停保持默认文案
    const dotsRunningOnly = await inspectCornerDots(moreBtn);
    expect(dotsRunningOnly, '仅存在运行中进程时，「更多」按钮不得显示绿点或红点').toEqual({ hasRed: false, hasGreen: false });
    expect(await moreBtn.getAttribute('title'), '仅存在运行中进程时，「更多」按钮悬停提示应保持默认文案').toBe(defaultTitle);

    // B25：同时制造待审批授权 + 未读自动化结果
    // 1. 触发 1 次自动化任务落终态（产生 1 条未读结果）
    const cAuto = await api('POST', '/api/automations', {
      name: 'R302红点验证任务',
      prompt: '[[r302:ok:t24red]] 验证红点聚合',
      cwd: M.alpha.path,
      scheduleType: 'cron',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      enabled: false,
    });
    expect(cAuto.status).toBe(201);
    const autoRun = await api('POST', `/api/automations/${cAuto.json.task.id}/run`);
    expect(autoRun.status).toBe(202);
    const autoDone = await waitRunTerminal(autoRun.json.run.id);
    expect(autoDone.read).toBe(false);

    // 2. 在 Gamma PERM 会话触发待审批授权
    await startFakeCliTurn(page, M.gamma.name, 'R302-GAMMA-PERM', '[[r302:perm:t24perm]] 触发待审批授权', 't24perm');
    await expect(page.getByRole('button', { name: '拒绝', exact: true }).first(), '待审批授权卡应出现').toBeVisible({ timeout: 15_000 });

    // 断言「更多」按钮出现红点，且悬停提示聚合两项提醒文案
    await expect.poll(async () => (await inspectCornerDots(moreBtn)).hasRed, {
      timeout: 10_000,
      message: '存在待审批授权与未读自动化结果时，「更多」按钮应打红点',
    }).toBe(true);

    const aggTitle = (await moreBtn.getAttribute('title')) || '';
    expect(aggTitle, `「更多」悬停文案应变化且聚合提醒内容，实际 "${aggTitle}"`).not.toBe(defaultTitle);
    expect(aggTitle, `悬停文案应聚合授权/监控与自动化两项提醒，实际 "${aggTitle}"`).toMatch(/授权|审批|监控/);
    expect(aggTitle, `悬停文案应聚合自动化未读提醒，实际 "${aggTitle}"`).toMatch(/自动化|未读/);

    // 清理：处理待审批授权 + 标已读自动化结果 + 放行运行中进程 → 红点消失
    await page.getByRole('button', { name: '拒绝', exact: true }).first().click();
    await api('PATCH', `/api/automations/runs/${encodeURIComponent(autoDone.id)}`, { read: true });
    releaseGate('t24proc');

    await expect.poll(async () => (await inspectCornerDots(moreBtn)).hasRed, {
      timeout: 10_000,
      message: '待审批授权与未读自动化全部清零后，「更多」按钮红点应消失',
    }).toBe(false);
  });
});
