import http from 'node:http';
import { test, expect } from '@playwright/test';

const API_BASE = process.env.R304_API_BASE;
const FAKE_KEY = 'sk-r304-ui-stub-key';

async function api(method, url, body) {
  const res = await fetch(`${API_BASE}${url}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

function startOpenAIStub() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url && /\/models(\?|$)/.test(req.url)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          object: 'list',
          data: [
            { id: 'r304-old-a' },
            { id: 'r304-old-b' },
            { id: 'r304-new-c' },
            { id: 'r304-new-d' },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseURL: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function primePage(page) {
  await page.addInitScript(() => {
    try { localStorage.setItem('cgui-tour-seen', '1'); } catch {}
  });
  for (const url of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(url, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
}

async function dismissOverlays(page) {
  for (let i = 0; i < 4; i += 1) {
    let hit = false;
    for (const label of ['稍后', '以后再说', '已知晓']) {
      const btn = page.locator('button').filter({ hasText: label }).last();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(100);
        hit = true;
      }
    }
    if (!hit) break;
  }
}

async function getCustomProvider(id) {
  const r = await api('GET', '/api/providers');
  return (r.json?.customProviders || []).find((p) => p.id === id) || null;
}

let stub;
let providerId;
let providerName = '';

test.describe.serial('r304 模型选择器「拉取最新」端到端复现', () => {
test.beforeAll(async () => {
  stub = await startOpenAIStub();
  providerName = `R304 DeepSeek ${Date.now().toString(36)}`;
  const created = await api('POST', '/api/custom-providers', {
    name: providerName,
    type: 'openai',
    baseURL: stub.baseURL,
    apiKey: FAKE_KEY,
    models: ['r304-old-a', 'r304-old-b'],
    contextWindow: 1_000_000,
    modelPrices: { 'r304-old-b': { input: 2, output: 8 } },
  });
  if (created.status !== 200) throw new Error(`创建自定义 provider 失败: ${created.text}`);
  providerId = created.json?.id || created.json?.provider?.id;
  const sw = await api('POST', '/api/provider/switch', { id: providerId });
  if (sw.status !== 200) throw new Error(`切换 provider 失败: ${sw.text}`);
});

test.afterAll(async () => {
  if (stub) await stub.close();
});

test('T4 桌面端：经本机代理的自定义 provider 点击「拉取最新」真走后端弹出勾选窗并勾选/取消勾选写回', async ({ page }) => {
  await primePage(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 30_000 });
  await dismissOverlays(page);

  const modelBtn = page.locator('[data-cgui="model-selector"] button').first();
  await expect(modelBtn).toBeVisible({ timeout: 15_000 });
  await modelBtn.click();

  const fetchBtn = page.getByRole('button', { name: '拉取最新', exact: true }).first();
  await expect(fetchBtn).toBeVisible({ timeout: 10_000 });
  await fetchBtn.click();

  // 不打桩：真走后端 /api/provider/fetch-models → 本机假上游 → 弹出 ModelPickModal
  const modal = page.locator('[data-testid="model-pick-modal"]');
  await expect(modal, '点击「拉取最新」应弹出模型勾选弹窗，而不是报本机回环代理不支持').toBeVisible({ timeout: 10_000 });

  const boxOldA = modal.locator('[data-testid="model-pick-row"][data-model-id="r304-old-a"] input[type="checkbox"]');
  const boxOldB = modal.locator('[data-testid="model-pick-row"][data-model-id="r304-old-b"] input[type="checkbox"]');
  const boxNewC = modal.locator('[data-testid="model-pick-row"][data-model-id="r304-new-c"] input[type="checkbox"]');
  const boxNewD = modal.locator('[data-testid="model-pick-row"][data-model-id="r304-new-d"] input[type="checkbox"]');

  await expect(boxOldA).toBeChecked();
  await expect(boxOldB).toBeChecked();
  await expect(boxNewC).not.toBeChecked();
  await expect(boxNewD).not.toBeChecked();

  // 取消勾选 r304-old-a，勾选 r304-new-c，确认应用
  await boxOldA.click({ force: true });
  await boxNewC.click({ force: true });
  await expect(boxOldA).not.toBeChecked();
  await expect(boxNewC).toBeChecked();

  await page.locator('[data-testid="model-pick-confirm"]').click();
  await expect(modal).toBeHidden({ timeout: 10_000 });

  // 核实落盘模型列表与原 contextWindow/modelPrices 配置均完整保留
  await expect.poll(async () => {
    const p = await getCustomProvider(providerId);
    return [...(p?.models || [])].sort();
  }, { timeout: 10_000 }).toEqual(['r304-new-c', 'r304-old-b']);

  const saved = await getCustomProvider(providerId);
  expect(saved?.contextWindow).toBe(1_000_000);
  expect(saved?.modelPrices?.['r304-old-b']).toEqual({ input: 2, output: 8 });

  // 重开模型选择器确认下拉已更新
  await modelBtn.click();
  await expect(page.getByText('r304-new-c').first()).toBeVisible({ timeout: 10_000 });
});

test('T5 手机视口：Provider / 模型 页内点击「拉取最新」同样弹出勾选窗并可勾选/取消勾选写回', async ({ page }) => {
  // 重置回初始两模型
  const reset = await api('PUT', `/api/custom-providers/${providerId}`, {
    name: providerName,
    type: 'openai',
    baseURL: stub.baseURL,
    models: ['r304-old-a', 'r304-old-b'],
  });
  expect(reset.status).toBe(200);
  const sw = await api('POST', '/api/provider/switch', { id: providerId });
  expect(sw.status).toBe(200);

  await page.setViewportSize({ width: 390, height: 844 });
  await primePage(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await dismissOverlays(page);

  // 打开移动端抽屉菜单
  const menuRow = page.getByText('Provider / 模型', { exact: true }).first();
  if (!(await menuRow.isVisible().catch(() => false))) {
    const toggle = page.locator('[data-cgui="sidebar-toggle"], button[aria-label*="菜单"], button[title*="菜单"], button[title*="侧栏"]').first();
    await expect(toggle).toBeVisible({ timeout: 15_000 });
    await toggle.click();
  }
  await expect(menuRow).toBeVisible({ timeout: 10_000 });
  await menuRow.click();

  // 展开当前激活 provider
  const provBtn = page.locator('button').filter({ hasText: providerName }).first();
  await expect(provBtn).toBeVisible({ timeout: 10_000 });
  await provBtn.click();

  const fetchBtn = page.getByRole('button', { name: '拉取最新', exact: true }).first();
  await expect(fetchBtn).toBeVisible({ timeout: 10_000 });
  await fetchBtn.click();

  const modal = page.locator('[data-testid="model-pick-modal"]');
  await expect(modal, '手机端点击「拉取最新」同样应弹出模型勾选弹窗').toBeVisible({ timeout: 10_000 });

  const boxOldB = modal.locator('[data-testid="model-pick-row"][data-model-id="r304-old-b"] input[type="checkbox"]');
  const boxNewD = modal.locator('[data-testid="model-pick-row"][data-model-id="r304-new-d"] input[type="checkbox"]');
  await expect(boxOldB).toBeChecked();
  await expect(boxNewD).not.toBeChecked();

  await boxOldB.click({ force: true });
  await boxNewD.click({ force: true });
  await page.locator('[data-testid="model-pick-confirm"]').click();
  await expect(modal).toBeHidden({ timeout: 10_000 });

  await expect.poll(async () => {
    const p = await getCustomProvider(providerId);
    return [...(p?.models || [])].sort();
  }, { timeout: 10_000 }).toEqual(['r304-new-d', 'r304-old-a']);
});
});
