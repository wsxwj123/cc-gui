// r350 黑盒验收（三）：前端报错归因提示与页面展示（B12–B16）
// 100% 纯黑盒：零导入 client/src/，仅通过 Playwright 加载隔离历史会话 .jsonl 并断言可见 DOM 文案、按钮、顺序与耗时。
import fs from 'node:fs';
import { test as base, expect } from '@playwright/test';

const BASE_URL = process.env.R350_BASE_URL || 'http://127.0.0.1:6771';
const FORBIDDEN_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);

const PROXY_HINT_MARKER = '为本机转发代理地址';
const fullHintFor = (addr) => `${addr} 为本机转发代理地址（负责转发请求与管理凭证），本次 5xx 错误通常由上游模型服务商或中转服务返回。请稍后重试；若持续发生，请核查当前 Provider 服务状态、切换模型，或打开「模型 API 请求追踪」查看上游原始报错。`;

let _manifest = null;
function getManifest() {
  if (_manifest) return _manifest;
  const p = process.env.R350_MANIFEST;
  if (!p || !fs.existsSync(p)) {
    throw new Error(`缺少 R350_MANIFEST=${p || ''}，请经 run.sh 启动 UI 测试`);
  }
  _manifest = JSON.parse(fs.readFileSync(p, 'utf8'));
  return _manifest;
}

const test = base.extend({
  page: async ({ page }, use) => {
    const u = new URL(BASE_URL);
    const port = Number(u.port || 80);
    if (FORBIDDEN_PORTS.has(port) || port < 6771 || port > 6799) {
      throw new Error(`拒绝受保护或越界端口: ${BASE_URL}`);
    }
    const pageErrors = [];
    const nativeDialogs = [];
    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });
    await page.addInitScript(() => {
      try {
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
      } catch { /* 忽略 */ }
    });
    for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
      await page.route(api, (r) => r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ hasUpdate: false, localBuild: true }),
      }));
    }
    await use(page);
    expect(nativeDialogs, '严禁触发原生弹窗').toEqual([]);
    // 兼容 WebKit 页面切换或二次导航取消在途请求产生的一次性 noise
    const realErrors = pageErrors.filter((m) => !/due to access control checks/i.test(m));
    expect(realErrors, '页面不应出现未捕获异常 (pageerror)').toEqual([]);
  },
});

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后', '稍后配置', '知道了', '以后再说']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(80);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

async function bootAndExpandWorkspace(page) {
  const { workspaceName } = getManifest();
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"], [data-cgui="panel-dock"]').first()).toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first();
  await expect(projRow, `侧栏须展示工作区 ${workspaceName}`).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
    await page.waitForTimeout(150);
  }
}

async function openSessionByKey(page, key, waitText) {
  const { sessions } = getManifest();
  const title = sessions[key].title;
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: title }).first();
  await expect(row, `侧栏须列出预置会话 ${title}`).toBeVisible({ timeout: 15_000 });
  await row.click();
  const list = page.locator('[data-cgui="message-list"]').first();
  await expect(list, '消息列表须可见').toBeVisible({ timeout: 15_000 });
  if (waitText) {
    await expect(list, `会话 ${title} 应渲染锚点文案 ${waitText}`).toContainText(waitText, { timeout: 15_000 });
  } else {
    await page.waitForTimeout(300);
  }
  return list;
}

const countSubstr = (text, sub) => (sub ? text.split(sub).length - 1 : 0);

test('B12 标准 127.0.0.1:8789 500 报错在报错下方渲染精确中文归因提示且无动作按钮', async ({ page }) => {
  await bootAndExpandWorkspace(page);
  const list = await openSessionByKey(page, 'b12', 'check your inference gateway (127.0.0.1:8789)');

  const expectedHint = fullHintFor('127.0.0.1:8789');
  const hintLocator = list.getByText(expectedHint, { exact: true });
  await expect(hintLocator, 'B12: 应精确渲染 127.0.0.1:8789 的中文归因提示（含「模型 API 请求追踪」）').toBeVisible({ timeout: 10_000 });
  await expect(hintLocator, 'B12: 归因提示应仅出现 1 次').toHaveCount(1);

  // 断言提示位于报错原文下方
  const listText = await list.innerText();
  const idxErr = listText.indexOf('check your inference gateway (127.0.0.1:8789)');
  const idxHint = listText.indexOf('127.0.0.1:8789 为本机转发代理地址');
  expect(idxErr, 'B12: 报错原文应在消息列表中').toBeGreaterThanOrEqual(0);
  expect(idxHint, 'B12: 归因提示应位于报错原文下方').toBeGreaterThan(idxErr);

  // 断言 action === null（不出现 Provider/回退/体检按钮）
  await expect(list.getByRole('button', { name: /检查 Provider 设置|回退到上一条|体检与清理/ })).toHaveCount(0);
});

test('B13 支持 localhost/IPv6/8798/8799 及多 5xx 特征，双地址同时出现时取最先出现的 127.0.0.1:8788', async ({ page }) => {
  await bootAndExpandWorkspace(page);
  const cases = [
    ['b13_8788', '502 Bad Gateway', 'localhost:8788'],
    ['b13_8790', 'HTTP/1.1 500', '[::1]:8790'],
    ['b13_8798', 'status: 500', '127.0.0.1:8798'],
    ['b13_8799', 'inference gateway error (127.0.0.1:8799)', '127.0.0.1:8799'],
  ];
  for (const [key, anchor, expectedAddr] of cases) {
    const list = await openSessionByKey(page, key, anchor);
    await expect(list.getByText(fullHintFor(expectedAddr), { exact: true }), `B13 [${key}]: 应展示 ${expectedAddr} 归因提示`).toBeVisible();
  }

  // 双地址同时出现时取最先出现的 127.0.0.1:8788
  const listFirst = await openSessionByKey(page, 'b13_first', 'first=127.0.0.1:8788 second=127.0.0.1:8789');
  await expect(listFirst.getByText(fullHintFor('127.0.0.1:8788'), { exact: true }), 'B13 双地址: 应取最先出现的 127.0.0.1:8788').toBeVisible();
  await expect(listFirst.getByText('127.0.0.1:8789 为本机转发代理地址')).toHaveCount(0);
});

test('B14 反向误报用例 ①–⑩ 均不展示本地代理归因提示（⑤ 保留「检查 Provider 设置」按钮）', async ({ page }) => {
  await bootAndExpandWorkspace(page);
  const cases = [
    ['b14_01', 'API Error: 500 overloaded'],
    ['b14_02', 'ECONNREFUSED 127.0.0.1:8789'],
    ['b14_03', 'anthropic upstream not configured 127.0.0.1:8789'],
    ['b14_04', 'upstream headers timeout (300s) 127.0.0.1:8789'],
    ['b14_05', 'API Error: 401 Unauthorized (127.0.0.1:8789)'],
    ['b14_06', 'API Error: 500 Internal Server Error (127.0.0.1:8789)'],
    ['b14_07', '127.0.0.1:11434'],
    ['b14_08', '127.0.0.1:87890'],
    ['b14_09', 'my_127.0.0.1:8789'],
    ['b14_10', 'not_localhost:8789'],
  ];

  for (const [key, anchor] of cases) {
    const list = await openSessionByKey(page, key, anchor);
    await page.waitForTimeout(150);
    await expect(list.getByText(PROXY_HINT_MARKER), `B14 [${key}]: 不应渲染本地代理归因提示`).toHaveCount(0);
    if (key === 'b14_05') {
      await expect(list.getByRole('button', { name: /检查 Provider 设置/ }).first(), 'B14⑤: 401 报错仍须保留「检查 Provider 设置」按钮').toBeVisible();
    }
  }
});

test('B15 历史最后回合报错展示归因提示；普通助手正文及已恢复会话不展示', async ({ page }) => {
  await bootAndExpandWorkspace(page);

  // ① 历史最后回合为满足条件的报错 -> 展示
  const errLast = await openSessionByKey(page, 'b15_err_last', 'API Error: 500 Internal Server Error (127.0.0.1:8789)');
  await expect(errLast.getByText(fullHintFor('127.0.0.1:8789'), { exact: true }), 'B15①: 历史最后回合报错应展示归因提示').toBeVisible();

  // ② 普通助手正文含 127.0.0.1:8789 与 500 -> 不展示
  const normal = await openSessionByKey(page, 'b15_normal_text', '仅作普通回答文本展示');
  await page.waitForTimeout(200);
  await expect(normal.getByText(PROXY_HINT_MARKER), 'B15②: 普通助手回合正文不得触发归因提示').toHaveCount(0);

  // ③a 报错后已有新的成功对话 -> 不展示
  const recOk = await openSessionByKey(page, 'b15_recovered_reply', '这次回复正常完成了');
  await page.waitForTimeout(200);
  await expect(recOk.getByText(PROXY_HINT_MARKER), 'B15③a: 报错后已有成功回复不得展示归因提示').toHaveCount(0);

  // ③b 报错后已有新用户消息未回复 -> 不展示
  const recUser = await openSessionByKey(page, 'b15_recovered_user', '用户已发出新消息但尚未收到回复');
  await page.waitForTimeout(200);
  await expect(recUser.getByText(PROXY_HINT_MARKER), 'B15③b: 报错后已有新用户消息不得展示归因提示').toHaveCount(0);
});

test('B16 5 条提示同时命中时本地代理归因提示排在第 5 位，且 200,000+ 字符极端输入渲染耗时 < 1,000ms', async ({ page }) => {
  await bootAndExpandWorkspace(page);
  // 预热普通会话以排除应用首屏冷启动耗时
  await openSessionByKey(page, 'warmup', '预热完成');

  // ① 同时命中 1M、官方未登录、思考签名、[ede_diagnostic] 与 127.0.0.1:8789 500
  const listFive = await openSessionByKey(page, 'b16_five', 'last_content_type=none');
  const proxyHint = fullHintFor('127.0.0.1:8789');
  await expect(listFive.getByText(proxyHint, { exact: true }), 'B16①: 应展示第 5 条本地代理归因提示').toBeVisible({ timeout: 10_000 });

  // 在报错区末尾顺序校验：4 条既有提示文案须按既定顺序排在归因提示之前
  const textFive = await listFive.innerText();
  const idx1M = textFive.indexOf('该会话被识别为 1M 上下文');
  const idxLogin = textFive.indexOf('未检测到订阅登录');
  const idxSig = textFive.indexOf('会话历史里有其他模型留下的思考内容');
  const idxEde = textFive.indexOf('上游返回了内容为空的回复');
  const idxProxy = textFive.indexOf('127.0.0.1:8789 为本机转发代理地址');
  expect(idx1M, 'B16①: 1M 提示应存在').toBeGreaterThan(0);
  expect(idxLogin, 'B16①: 官方未登录提示应存在').toBeGreaterThan(0);
  expect(idxSig, 'B16①: 思考签名提示应存在').toBeGreaterThan(0);
  expect(idxEde, 'B16①: [ede_diagnostic] 提示应存在').toBeGreaterThan(0);
  expect(idxProxy, 'B16①: 归因提示应存在').toBeGreaterThan(0);
  expect(idx1M < idxLogin && idxLogin < idxSig && idxSig < idxEde && idxEde < idxProxy, 'B16①: 5 条提示须满足 1M → 未登录 → 签名 → ede_diagnostic → 本地代理归因 顺序').toBe(true);
  expect(countSubstr(textFive, PROXY_HINT_MARKER), 'B16①: 本地代理归因提示仅出现 1 次').toBe(1);

  // 通过报错区可见提示条 DOM 顺序进一步核实共 5 条提示且第 5 位为本地代理归因提示
  const hintItems = await listFive.evaluate((root) => {
    const marker = '为本机转发代理地址';
    const els = [...root.querySelectorAll('div, p, li')].filter((el) => {
      if (el.children.length > 2) return false;
      const t = (el.textContent || '').trim();
      return t.includes(marker) && t.startsWith('127.0.0.1:8789');
    });
    const leaf = els[els.length - 1];
    if (!leaf || !leaf.parentElement) return null;
    return [...leaf.parentElement.children]
      .map((c) => (c.textContent || '').trim())
      .filter(Boolean);
  });
  expect(hintItems, 'B16①: 应能在报错提示容器中读取到提示列表').not.toBeNull();
  expect(hintItems.length, `B16①: 提示条数应恰好为 5，实际 ${hintItems.length}: ${JSON.stringify(hintItems)}`).toBe(5);
  expect(hintItems[4].startsWith('127.0.0.1:8789 为本机转发代理地址'), `B16①: 第 5 位应为本地代理归因提示，实际 ${hintItems[4]}`).toBe(true);

  // ② 200,000+ 字符极端重复输入切换渲染耗时 < 1,000ms
  const { sessions, hugeLength } = getManifest();
  expect(hugeLength, '前置校验：极端输入长度应 >= 200,000 字符').toBeGreaterThanOrEqual(200_000);
  const hugeRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sessions.b16_huge.title }).first();
  await expect(hugeRow).toBeVisible();
  const t0 = Date.now();
  await hugeRow.click();
  await expect(page.locator('[data-cgui="message-list"]').first().getByText(proxyHint, { exact: true })).toBeVisible({ timeout: 10_000 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const elapsedMs = Date.now() - t0;
  expect(elapsedMs, `B16②: ${hugeLength} 字符极端输入渲染耗时应 < 1,000ms，实际 ${elapsedMs}ms`).toBeLessThan(1_000);
});
