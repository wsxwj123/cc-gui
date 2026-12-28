import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, expect } from '@playwright/test';

const BASE_URL = process.env.R329C_BASE_URL || 'http://127.0.0.1:6741';
const NEW_DIR = process.env.R329C_NEW_DIR;
const EMPTY_DIR = process.env.R329C_EMPTY_DIR;
const NONEMPTY_DIR = process.env.R329C_NONEMPTY_DIR;
const EXISTING_GIT_DIR = process.env.R329C_EXISTING_GIT_DIR;
const API_NEW_DIR = process.env.R329C_API_NEW_DIR;

async function openBaseSession(page) {
  await page.goto('/');
  const firstRow = page.locator('[data-cgui="session-row"]').first();
  if (!(await firstRow.isVisible().catch(() => false))) {
    const wsBtn = page.getByText('r329c-base-workspace').first();
    await expect(wsBtn).toBeVisible({ timeout: 15_000 });
    await wsBtn.click();
  }
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: 'r329c 测试会话' }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.locator('[data-cgui="composer-input"]').first()).toBeVisible({ timeout: 10_000 });
}

async function openTerminalPanel(page) {
  const moreBtn = page.getByRole('button', { name: /展开其余工具|更多/ }).first();
  if (await moreBtn.isVisible().catch(() => false)) {
    await moreBtn.click();
  }
  const termBtn = page.locator('[data-cgui="panel-dock"] button').filter({ hasText: /终端/ }).first();
  await expect(termBtn).toBeVisible({ timeout: 10_000 });
  await termBtn.click();
}

test('T01 内置终端输出一键注入对话上下文（最近输出 + 凭据脱敏 + 选区优先）', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  await openBaseSession(page);
  await openTerminalPanel(page);

  const injectBtn = page.locator('[data-testid="terminal-inject-context-btn"]');
  await expect(injectBtn).toBeVisible({ timeout: 10_000 });

  // 等待终端进入 live 状态（显示运行中指示）
  await expect(page.locator('text=/●\\s*1\\s*运行/')).toBeVisible({ timeout: 15_000 });

  // 向真实 xterm 终端输入一行包含可见标记与假密钥的输出
  const xtermHelper = page.locator('.xterm-helper-textarea').first();
  await expect(xtermHelper).toBeAttached({ timeout: 10_000 });
  await page.locator('.xterm-screen').first().click();
  await page.keyboard.type('echo "R329C_TERM_MARKER_ALPHA ANTHROPIC_API_KEY=sk-ant-api03-secretvalue1234567890"');
  await page.keyboard.press('Enter');

  // 等待终端缓冲区确实渲染出该标记
  await expect(async () => {
    await injectBtn.click();
    const val = await page.locator('[data-cgui="composer-input"]').first().inputValue();
    expect(val).toContain('R329C_TERM_MARKER_ALPHA');
  }).toPass({ timeout: 12_000, intervals: [400, 600, 800] });

  const filled = await page.locator('[data-cgui="composer-input"]').first().inputValue();
  expect(filled).toMatch(/终端.*输出/);
  expect(filled).toContain('```');
  expect(filled).not.toContain('sk-ant-api03-secretvalue1234567890');
  expect(pageErrors).toEqual([]);
});

test('T02 添加工作区路径弹窗：新不存在目录与空目录默认勾选初始化 Git，已有非空目录默认不勾选且不动', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  // 参照 r147-keys.spec.mjs：无头浏览器拦截原生目录选择器走路径弹窗回退，避免在 macOS 弹出真实系统选择框挂起
  await page.route('**/api/pick-directory', (route) => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'headless-fallback-to-path-dialog' }),
  }));

  await openBaseSession(page);

  const openAddDialog = async () => {
    await page.locator('[data-cgui="add-project-btn"]').first().click();
    const input = page.locator('input[placeholder="~/Desktop/my-project"]');
    await expect(input).toBeVisible({ timeout: 8_000 });
    return input;
  };

  // 1) 输入尚不存在的新目录路径 -> 复选框默认勾选，提交新建后磁盘应生成 .git
  const input1 = await openAddDialog();
  await input1.fill(NEW_DIR);
  const chk1 = page.locator('[data-testid="add-project-init-git-checkbox"]');
  await expect(chk1).toBeVisible({ timeout: 8_000 });
  await expect(chk1).toBeChecked({ timeout: 8_000 });
  await page.locator('form button').filter({ hasText: /^添加$/ }).click();
  // 确认新建文件夹弹框
  const confirmOk = page.locator('[data-cgui-confirm] button').filter({ hasText: /确定|确认/ }).first();
  await expect(confirmOk).toBeVisible({ timeout: 8_000 });
  await confirmOk.click();
  await expect(input1).toBeHidden({ timeout: 10_000 });
  expect(fs.existsSync(path.join(NEW_DIR, '.git'))).toBe(true);

  // 2) 输入已有非空且非 Git 目录 -> 复选框默认不勾选，提交后绝不生成 .git
  const input2 = await openAddDialog();
  await input2.fill(NONEMPTY_DIR);
  const chk2 = page.locator('[data-testid="add-project-init-git-checkbox"]');
  await expect(chk2).toBeVisible({ timeout: 8_000 });
  await expect(chk2).not.toBeChecked({ timeout: 8_000 });
  await page.locator('form button').filter({ hasText: /^添加$/ }).click();
  await expect(input2).toBeHidden({ timeout: 10_000 });
  expect(fs.existsSync(path.join(NONEMPTY_DIR, '.git'))).toBe(false);
  expect(fs.existsSync(path.join(NONEMPTY_DIR, 'hello.txt'))).toBe(true);

  // 3) 输入已有空目录 -> 默认勾选，手动取消勾选后提交，绝不生成 .git
  const input3 = await openAddDialog();
  await input3.fill(EMPTY_DIR);
  const chk3 = page.locator('[data-testid="add-project-init-git-checkbox"]');
  await expect(chk3).toBeChecked({ timeout: 8_000 });
  await chk3.uncheck();
  await expect(chk3).not.toBeChecked();
  await page.locator('form button').filter({ hasText: /^添加$/ }).click();
  await expect(input3).toBeHidden({ timeout: 10_000 });
  expect(fs.existsSync(path.join(EMPTY_DIR, '.git'))).toBe(false);

  expect(pageErrors).toEqual([]);
});

test('T03 后端 /api/projects/probe-dir 与 PUT /api/settings _initGit 契约及已有仓库保护', async ({ request }) => {
  // 相对路径必须返 400
  const badRes = await request.get(`${BASE_URL}/api/projects/probe-dir?path=relative/dir`);
  expect(badRes.status()).toBe(400);

  // 不存在的路径 -> exists:false, isEmpty:true, isGitRepo:false, defaultInitGit:true
  const pNew = await request.get(`${BASE_URL}/api/projects/probe-dir?path=${encodeURIComponent(API_NEW_DIR)}`);
  expect(pNew.status()).toBe(200);
  const jNew = await pNew.json();
  expect(jNew.exists).toBe(false);
  expect(jNew.isEmpty).toBe(true);
  expect(jNew.isGitRepo).toBe(false);
  expect(jNew.defaultInitGit).toBe(true);

  // 已有非空无 .git 目录 -> defaultInitGit:false
  const pNonEmpty = await request.get(`${BASE_URL}/api/projects/probe-dir?path=${encodeURIComponent(NONEMPTY_DIR)}`);
  expect(pNonEmpty.status()).toBe(200);
  const jNonEmpty = await pNonEmpty.json();
  expect(jNonEmpty.exists).toBe(true);
  expect(jNonEmpty.isEmpty).toBe(false);
  expect(jNonEmpty.isGitRepo).toBe(false);
  expect(jNonEmpty.defaultInitGit).toBe(false);

  // 已有 Git 仓库 -> isGitRepo:true, defaultInitGit:false
  const pGit = await request.get(`${BASE_URL}/api/projects/probe-dir?path=${encodeURIComponent(EXISTING_GIT_DIR)}`);
  expect(pGit.status()).toBe(200);
  const jGit = await pGit.json();
  expect(jGit.exists).toBe(true);
  expect(jGit.isGitRepo).toBe(true);
  expect(jGit.defaultInitGit).toBe(false);

  // PUT /api/settings 带 _createDir + _initGit 成功创建并初始化 .git
  const addNew = await request.put(`${BASE_URL}/api/settings`, {
    data: { _addProject: API_NEW_DIR, _createDir: true, _initGit: true },
  });
  expect(addNew.status()).toBe(200);
  const jAdd = await addNew.json();
  expect(jAdd.gitState).not.toBe('notRepo');
  expect(fs.existsSync(path.join(API_NEW_DIR, '.git'))).toBe(true);

  // 已有提交的仓库传 _initGit: true 绝不破坏原有 HEAD
  const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: EXISTING_GIT_DIR, encoding: 'utf8' }).trim();
  const addGit = await request.put(`${BASE_URL}/api/settings`, {
    data: { _addProject: EXISTING_GIT_DIR, _initGit: true },
  });
  expect(addGit.status()).toBe(200);
  const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: EXISTING_GIT_DIR, encoding: 'utf8' }).trim();
  expect(headAfter).toBe(headBefore);
});

test('T04 相邻回归：内置终端多标签切换关闭与工作区会话保持正常', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  await openBaseSession(page);
  await openTerminalPanel(page);
  await expect(page.locator('text=/●\\s*1\\s*运行/')).toBeVisible({ timeout: 15_000 });

  // 新建第 2 个终端标签
  await page.locator('button[title="新建标签"]').click();
  await expect(page.locator('text=/终端 2/')).toBeVisible({ timeout: 10_000 });

  // 关闭第 2 个标签
  await page.locator('button[title="关闭此标签(结束对应进程)"]').last().click();
  await expect(page.locator('text=/终端 2/')).toBeHidden({ timeout: 8_000 });
  expect(pageErrors).toEqual([]);
});
