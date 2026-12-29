import { test, expect } from '@playwright/test';

const BASE = process.env.R346_BASE_URL;
const EXISTING_SID = '11111111-2222-4333-8444-555555553461';
const EXISTING_TITLE = 'R346已有老会话：保留规划档';

async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function bootApp(page, { resetDefault = true } = {}) {
  if (resetDefault) {
    await api('PUT', '/api/prefs/session-sync', { defaultPermissionMode: 'default' }).catch(() => {});
  }
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('__r346_seeded')) {
      sessionStorage.setItem('__r346_seeded', '1');
      localStorage.clear();
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
      localStorage.setItem('cgui-guide-done', '1');
    }
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 15_000 });
}

async function openPermissionsSettings(page) {
  const permTab = page.getByRole('tab', { name: '权限', exact: true }).first();
  if (!(await permTab.isVisible().catch(() => false))) {
    const settingsBtn = page.getByRole('button', { name: '通用设置' }).first();
    await expect(settingsBtn).toBeVisible({ timeout: 8_000 });
    await settingsBtn.click();
    await expect(permTab, '设置面板须显示「权限」选项卡').toBeVisible({ timeout: 8_000 });
  }
  await permTab.click();
}

function composerPermBtn(page) {
  return page.locator('button[title^="权限模式:"], button[aria-label^="权限模式:"]').first();
}

test('T01 后端 /api/prefs/session-sync 支持 defaultPermissionMode 默认值、6 档写入持久化与非法值 400 校验', async () => {
  const g0 = await api('GET', '/api/prefs/session-sync');
  expect(g0.status).toBe(200);
  expect(g0.json?.defaultPermissionMode, '初始新建会话默认权限模式须为 default').toBe('default');

  for (const mode of ['auto', 'bypassPermissions', 'plan', 'acceptEdits', 'dontAsk', 'default']) {
    const put = await api('PUT', '/api/prefs/session-sync', { defaultPermissionMode: mode });
    expect(put.status, `写入合法档位 ${mode} 须返回 200`).toBe(200);
    expect(put.json?.ok).toBe(true);
    expect(put.json?.defaultPermissionMode).toBe(mode);

    const check = await api('GET', '/api/prefs/session-sync');
    expect(check.json?.defaultPermissionMode, `GET 须持久化返回 ${mode}`).toBe(mode);
  }

  // 先切为 auto，再测非法值均被 400 拒绝且不覆盖 auto
  await api('PUT', '/api/prefs/session-sync', { defaultPermissionMode: 'auto' });
  for (const bad of ['yolo', '', null, 123, '__proto__', 'Auto']) {
    const res = await api('PUT', '/api/prefs/session-sync', { defaultPermissionMode: bad });
    expect(res.status, `非法值 ${JSON.stringify(bad)} 须返回 400`).toBe(400);
  }
  const after = await api('GET', '/api/prefs/session-sync');
  expect(after.json?.defaultPermissionMode, '非法写入后原合法值 auto 不得被破坏').toBe('auto');

  // 复位为 default
  await api('PUT', '/api/prefs/session-sync', { defaultPermissionMode: 'default' });
});

test('T02 「设置 → 权限」顶部 6 档选择、放任风险提示与刷新后持久化一致', async ({ page }) => {
  await bootApp(page);
  await openPermissionsSettings(page);

  const section = page.locator('[data-testid="default-permission-mode-section"]').first();
  await expect(section, '设置 → 权限顶部须渲染新建会话默认权限模式区块').toBeVisible({ timeout: 8_000 });

  for (const mode of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']) {
    await expect(section.locator(`[data-testid="default-perm-mode-${mode}"]`), `须包含档位 ${mode}`).toBeVisible();
  }
  await expect(section.locator('[data-testid="default-perm-mode-default"]')).toHaveAttribute('aria-checked', 'true');

  // 切换为「自动」并确认落盘
  await section.locator('[data-testid="default-perm-mode-auto"]').click();
  await expect(section.locator('[data-testid="default-perm-mode-auto"]')).toHaveAttribute('aria-checked', 'true');
  await expect.poll(async () => (await api('GET', '/api/prefs/session-sync')).json?.defaultPermissionMode).toBe('auto');

  // 切换为「放任」并验证风险警告提示可见
  await section.locator('[data-testid="default-perm-mode-bypassPermissions"]').click();
  await expect(section.locator('[data-testid="default-perm-mode-bypassPermissions"]')).toHaveAttribute('aria-checked', 'true');
  const warn = section.locator('[data-testid="default-perm-mode-danger-note"]');
  await expect(warn, '选中「放任」时须展示醒目风险提示').toBeVisible();

  // 刷新页面重新进入「设置 → 权限」，保持「放任」与风险提示
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openPermissionsSettings(page);
  const section2 = page.locator('[data-testid="default-permission-mode-section"]').first();
  await expect(section2.locator('[data-testid="default-perm-mode-bypassPermissions"]')).toHaveAttribute('aria-checked', 'true');
  await expect(section2.locator('[data-testid="default-perm-mode-danger-note"]')).toBeVisible();

  // 切回「逐步确认」后风险提示消失
  await section2.locator('[data-testid="default-perm-mode-default"]').click();
  await expect(section2.locator('[data-testid="default-perm-mode-danger-note"]')).toHaveCount(0);
});

test('T03 新建会话/首页草稿自动继承默认权限模式，且不覆盖已有老会话各自记住的模式', async ({ page }) => {
  await bootApp(page);
  // 预设老会话显式记住为 plan（规划）
  const pRes = await api('PUT', '/api/prefs/session-sync', {
    kind: 'permissionMode',
    sessionId: EXISTING_SID,
    value: 'plan',
  });
  expect(pRes.status).toBe(200);

  // 在设置中将默认权限改为「自动」
  await openPermissionsSettings(page);
  await page.locator('[data-testid="default-perm-mode-auto"]').click();
  await expect(page.locator('[data-testid="default-perm-mode-auto"]')).toHaveAttribute('aria-checked', 'true');

  // 点「新建对话」回到首页草稿 -> 输入框底部权限按钮须显示「自动」
  await page.getByRole('button', { name: '新建对话' }).first().click();
  await expect(composerPermBtn(page), '新建会话草稿须继承默认权限「自动」').toContainText('自动', { timeout: 8_000 });

  // 在该新建草稿中单次切换为「规划」-> 不得反向覆盖设置里的默认权限「自动」
  await composerPermBtn(page).click();
  await page.getByRole('option', { name: /规划/ }).first().click();
  await expect(composerPermBtn(page)).toContainText('规划');
  expect((await api('GET', '/api/prefs/session-sync')).json?.defaultPermissionMode, '草稿单次切权限不得覆写全局默认权限').toBe('auto');

  // 打开老会话 -> 老会话须保持自己记住的「规划」，不被默认「自动」覆盖
  const row = page.locator('[data-cgui="session-row"]', { hasText: EXISTING_TITLE }).first();
  if (!(await row.isVisible().catch(() => false))) {
    await page.locator('[data-cgui="project-row"]').first().click();
  }
  await expect(row).toBeVisible({ timeout: 8_000 });
  await row.click();
  await expect(page.getByText('R346_EXISTING_SESSION_REPLY', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(composerPermBtn(page), '已有老会话须保持自己的「规划」模式，不被新建默认覆盖').toContainText('规划', { timeout: 8_000 });

  // 再把默认权限切为「放任」并点「新建对话」-> 新草稿显示「放任」，再切回老会话仍是「规划」
  await openPermissionsSettings(page);
  await page.locator('[data-testid="default-perm-mode-bypassPermissions"]').click();
  await page.getByRole('button', { name: '新建对话' }).first().click();
  await expect(composerPermBtn(page), '新建对话须立即采用最新默认「放任」').toContainText('放任', { timeout: 8_000 });

  await row.click();
  await expect(composerPermBtn(page), '再次回到老会话仍保持「规划」').toContainText('规划', { timeout: 8_000 });
});

test('T04 相邻回归：草稿单次切换权限不破坏默认设置，既有 session-sync 读写与 clear 不受影响', async ({ page }) => {
  await bootApp(page);

  // 1) 既有 session-sync 读写与 clear 保持原契约
  const r1 = await api('PUT', '/api/prefs/session-sync', { kind: 'modelPin', sessionId: EXISTING_SID, value: 'claude-opus-4-6' });
  expect(r1.status).toBe(200);
  expect(r1.json?.modelPins?.[EXISTING_SID]).toBe('claude-opus-4-6');

  const r2 = await api('PUT', '/api/prefs/session-sync', { clear: 'modelPins' });
  expect(r2.status).toBe(200);
  expect(r2.json?.modelPins).toEqual({});

  // 2) 若已配置默认权限（跳过新行为前允许未生效时仅校验单次切换后会话同步不抛错），验证新建草稿页可正常切换权限菜单
  await page.getByRole('button', { name: '新建对话' }).first().click();
  const permBtn = composerPermBtn(page);
  await expect(permBtn).toBeVisible({ timeout: 8_000 });
  await permBtn.click();
  const planOpt = page.getByRole('option', { name: /规划/ }).first();
  await expect(planOpt).toBeVisible({ timeout: 5_000 });
  await planOpt.click();
  await expect(permBtn).toContainText('规划');
});
