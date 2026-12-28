// r325-ui-flagship-1x-redesign 公共黑盒工具（纯颜色数学、公开 DOM/ARIA 交互与隔离控制文件助手，不导入任何源码）
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';

export const BASE_URL = process.env.R325_BASE_URL || 'http://127.0.0.1:6711';
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);

export function assertIsolatedRuntime() {
  const u = new URL(BASE_URL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
    throw new Error(`拒绝非本机环回地址 BASE_URL=${BASE_URL}`);
  }
  const port = Number(u.port || 80);
  if (PROTECTED_PORTS.has(port) || port < 6711 || port > 6739) {
    throw new Error(`拒绝受保护或越界端口 port=${port}（仅允许 6711-6739）`);
  }
}

let _manifest = null;
export function getManifest() {
  if (_manifest) return _manifest;
  const p = process.env.R325_MANIFEST;
  if (!p || !fs.existsSync(p)) {
    throw new Error(`缺少 R325_MANIFEST=${p || ''}，请通过 run.sh 启动`);
  }
  _manifest = JSON.parse(fs.readFileSync(p, 'utf8'));
  return _manifest;
}

export function getFakeCtlDir() {
  const d = process.env.R325_FAKE_CTL;
  if (!d) throw new Error('缺少 R325_FAKE_CTL，请通过 run.sh 启动');
  return d;
}

export function setFakeScenario(sid, scenario) {
  const ctl = getFakeCtlDir();
  fs.mkdirSync(ctl, { recursive: true });
  // 清理该会话上次残留的控制与任务状态文件，防止陈旧 .kill 误杀新启假 CLI
  for (const suffix of ['kill', 'inject.json', 'complete']) {
    try { fs.unlinkSync(path.join(ctl, `${sid}.${suffix}`)); } catch {}
  }
  try {
    for (const name of fs.readdirSync(ctl)) {
      if (name.startsWith(`${sid}.task-`)) {
        try { fs.unlinkSync(path.join(ctl, name)); } catch {}
      }
    }
  } catch {}
  fs.writeFileSync(path.join(ctl, `${sid}.scenario.json`), JSON.stringify(scenario));
}

export function injectFakeTasks(sid, steps) {
  const ctl = getFakeCtlDir();
  fs.mkdirSync(ctl, { recursive: true });
  fs.writeFileSync(path.join(ctl, `${sid}.inject.json`), JSON.stringify({ steps }));
}

export function completeFakeTasks(sid) {
  const ctl = getFakeCtlDir();
  fs.mkdirSync(ctl, { recursive: true });
  fs.writeFileSync(path.join(ctl, `${sid}.complete`), String(Date.now()));
}

export function readFakeTaskStatus(sid, taskId) {
  try {
    return fs.readFileSync(path.join(getFakeCtlDir(), `${sid}.task-${taskId}`), 'utf8').trim();
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* fallback */ }
  }
}

export function killAllFakeClis() {
  const ctl = process.env.R325_FAKE_CTL;
  if (!ctl || !fs.existsSync(ctl)) return;
  const aliveTargets = [];
  for (const name of fs.readdirSync(ctl)) {
    if (!name.endsWith('.started')) continue;
    const startedPath = path.join(ctl, name);
    const killPath = path.join(ctl, name.replace(/\.started$/, '.kill'));
    let pid = 0;
    try {
      const m = fs.readFileSync(startedPath, 'utf8').match(/pid=(\d+)/);
      if (m) pid = Number(m[1]);
    } catch {}
    if (isPidAlive(pid)) {
      try { fs.writeFileSync(killPath, String(Date.now())); } catch {}
      aliveTargets.push({ pid, startedPath, killPath });
    } else {
      // 进程已结束：直接清掉陈旧 .started 与 .kill，绝不写新 .kill 误杀后续用例
      try { fs.unlinkSync(startedPath); } catch {}
      try { fs.unlinkSync(killPath); } catch {}
    }
  }
  if (aliveTargets.length > 0) {
    const deadline = Date.now() + 450;
    while (Date.now() < deadline && aliveTargets.some((t) => isPidAlive(t.pid))) {
      sleepSyncMs(40);
    }
    for (const t of aliveTargets) {
      if (isPidAlive(t.pid)) {
        try { process.kill(t.pid, 'SIGTERM'); } catch {}
        sleepSyncMs(40);
      }
      try { fs.unlinkSync(t.startedPath); } catch {}
      try { fs.unlinkSync(t.killPath); } catch {}
    }
  }
  // 清理残余的孤儿控制文件
  for (const name of fs.readdirSync(ctl)) {
    if (name.endsWith('.kill') || name.endsWith('.inject.json') || name.endsWith('.complete')) {
      try { fs.unlinkSync(path.join(ctl, name)); } catch {}
    }
  }
}

async function activateProviderById(id, model) {
  const body = model ? { id, model } : { id };
  const sw = await apiJson('POST', '/api/provider/switch', body);
  if (sw.status === 200) return sw;
  if (sw.status === 404) {
    return apiJson('POST', `/api/custom-providers/${encodeURIComponent(id)}/activate`, model ? { model } : {});
  }
  return sw;
}

/**
 * 经公开 API 创建并激活含支持思考模型（claude-opus-4-6）与声明不支持思考模型（gpt-4o, reasoning:false）
 * 的临时自定义 Provider，返回 restore() 用于在 finally 中安全切回原官方 Provider 并删除临时 Provider。
 */
export async function withTemporaryNoThinkProvider() {
  const before = await apiJson('GET', '/api/providers');
  expect(before.status, `GET /api/providers 应返回 200: ${before.text}`).toBe(200);
  const allBuiltin = before.json?.providers ?? [];
  const allCustom = before.json?.customProviders ?? [];
  const current = allCustom.find((p) => p.isCurrent) || allBuiltin.find((p) => p.isCurrent);
  const official = allBuiltin.find(
    (p) => p.category === 'official' || p.appType === 'claude' || p.format === 'claude' || /official/i.test(String(p.id)),
  );
  const restoreId = current?.id || official?.id || 'official';

  const created = await apiJson('POST', '/api/custom-providers', {
    name: `R325-NoThink-${Date.now().toString(36)}`,
    type: 'anthropic',
    baseURL: 'http://127.0.0.1:19995',
    apiKey: 'sk-r325-offline-no-think',
    models: ['claude-opus-4-6', 'gpt-4o'],
    defaultModel: 'claude-opus-4-6',
    modelMeta: {
      'claude-opus-4-6': { reasoning: true },
      'gpt-4o': { reasoning: false },
    },
  });
  expect(created.status, `POST /api/custom-providers 应返回 200: ${created.text}`).toBe(200);
  const id = created.json?.id || created.json?.provider?.id;
  expect(id, `创建自定义 Provider 应返回 id: ${created.text}`).toBeTruthy();

  const sw = await activateProviderById(id, 'claude-opus-4-6');
  expect(sw.status, `激活临时自定义 Provider 应返回 200: ${sw.text}`).toBe(200);

  return {
    id,
    restoreId,
    async restore() {
      const r1 = await activateProviderById(restoreId).catch(() => ({ status: 0 }));
      if (!r1 || r1.status !== 200) {
        const fallbackId = official?.id || (restoreId === 'official' ? 'builtin-official' : 'official');
        await activateProviderById(fallbackId).catch(() => {});
      }
      await apiJson('DELETE', `/api/custom-providers/${encodeURIComponent(id)}`).catch(() => {});
    },
  };
}

export async function apiJson(method, pathname, body = undefined) {
  assertIsolatedRuntime();
  const headers = {};
  const init = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const resp = await fetch(`${BASE_URL}${pathname}`, init);
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: resp.status, json, text };
}

export const test = base.extend({
  page: async ({ page }, use) => {
    assertIsolatedRuntime();
    const pageErrors = [];
    const unhandledRejections = [];
    page.on('pageerror', (err) => pageErrors.push(String((err && err.message) || err)));
    await page.addInitScript(() => {
      window.__r325Unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        window.__r325Unhandled.push(String(ev.reason || 'unhandledrejection'));
      });
    });
    await use(page);
    try {
      const rej = await page.evaluate(() => window.__r325Unhandled || []);
      unhandledRejections.push(...rej);
    } catch {}
    expect(pageErrors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandledRejections, '页面不得出现未处理 Promise 拒绝').toEqual([]);
  },
});
export { expect };

// ───────── 独立 sRGB / WCAG 2.1 颜色与对比度计算 ─────────
export function parseRgba(str) {
  if (!str || typeof str !== 'string') return { r: 0, g: 0, b: 0, a: 0 };
  const m = str.match(/rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
  if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  const s = str.match(/color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+))?\s*\)/i);
  if (s) return { r: Number(s[1]) * 255, g: Number(s[2]) * 255, b: Number(s[3]) * 255, a: s[4] === undefined ? 1 : Number(s[4]) };
  return { r: 0, g: 0, b: 0, a: 0 };
}

export function compositeOver(fg, bg) {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 255, g: 255, b: 255, a: 0 };
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
    a,
  };
}

export function relLum(c) {
  const ch = (v) => {
    const x = Math.max(0, Math.min(1, v / 255));
    return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

export function contrastRatio(c1, c2) {
  const l1 = relLum(c1);
  const l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function toHex({ r, g, b }) {
  const h = (n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0').toUpperCase();
  return `#${h(r)}${h(g)}${h(b)}`;
}

export function resolveEffectiveBg(chainStrs, fallback = { r: 255, g: 255, b: 255, a: 1 }) {
  let acc = fallback;
  for (let i = chainStrs.length - 1; i >= 0; i -= 1) {
    const c = parseRgba(chainStrs[i]);
    if (c.a > 0.001) acc = compositeOver(c, acc);
  }
  return acc;
}

export async function normalizeColorInPage(page, colorExpr) {
  return page.evaluate((c) => {
    const cvs = document.createElement('canvas');
    cvs.width = 1;
    cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000000';
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
  }, colorExpr);
}

/** 测量页面某元素有效前景/背景色与对比度（自动沿祖先链合成半透明背景）。 */
export async function measureContrast(locator) {
  const data = await locator.evaluate((el) => {
    const cvs = document.createElement('canvas');
    cvs.width = 1;
    cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    const norm = (c) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000000';
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
    };
    const cs = getComputedStyle(el);
    const chain = [];
    for (let cur = el; cur; cur = cur.parentElement) {
      chain.push(norm(getComputedStyle(cur).backgroundColor));
    }
    return {
      fg: norm(cs.color),
      selfBg: norm(cs.backgroundColor),
      chain,
      opacity: parseFloat(cs.opacity),
    };
  });
  const bg = resolveEffectiveBg(data.chain);
  const fgRaw = parseRgba(data.fg);
  const fg = compositeOver({ ...fgRaw, a: fgRaw.a * (Number.isFinite(data.opacity) ? data.opacity : 1) }, bg);
  return {
    fg,
    bg,
    selfBg: parseRgba(data.selfBg),
    ratio: contrastRatio(fg, bg),
    fgHex: toHex(fg),
    bgHex: toHex(bg),
  };
}

// ───────── 零依赖 STORE ZIP 生成器（构造 .cguiskin 包） ─────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

// ───────── 页面导航与公开 UI 交互助手 ─────────
export async function stubUpdateEndpoints(page) {
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
}

export async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后', '知道了']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(100);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

let _openHomeSeedSeq = 0;

/**
 * 打开应用首页。initStorage 仅在该 tab 首次加载时写入（按每个 token 独立 sessionStorage 哨兵），
 * 避免同一 page 多次调用 openHome 后在后续 page.reload() 轮流覆写刚持久化好的 localStorage 状态。
 */
export async function openHome(page, { initStorage = null, cleanStorage = false } = {}) {
  await stubUpdateEndpoints(page);
  _openHomeSeedSeq += 1;
  const seedToken = `r325-seed-${_openHomeSeedSeq}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await page.addInitScript(({ init, doClean, token }) => {
    try {
      const doneKey = `__r325_seeded_${token}`;
      if (!sessionStorage.getItem(doneKey)) {
        if (doClean) localStorage.clear();
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
        if (init) {
          for (const [k, v] of Object.entries(init)) {
            if (v === null || v === undefined) localStorage.removeItem(k);
            else localStorage.setItem(k, String(v));
          }
        }
        sessionStorage.setItem(doneKey, '1');
      }
    } catch {}
  }, { init: initStorage, doClean: cleanStorage, token: seedToken });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], button[aria-label="打开会话列表菜单"], [data-cgui="home-input"]').first(),
    '页面主入口应完成首屏挂载',
  ).toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);
}

export async function ensureProjectExpanded(page, workspaceName = 'r325-ws-alpha') {
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first();
  await expect(projRow, `侧栏应显示工作区 ${workspaceName}`).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
    await page.waitForTimeout(150);
  }
  return projRow;
}

export async function openSessionByPattern(page, namePattern, { workspaceName = 'r325-ws-alpha', ...homeOpts } = {}) {
  await openHome(page, homeOpts);
  const isMobile = (page.viewportSize()?.width ?? 1440) < 768;
  if (isMobile) {
    const mobileMenu = page.getByRole('button', { name: '打开会话列表菜单' }).first();
    await expect(mobileMenu, '移动端顶栏应显示「打开会话列表菜单」按钮').toBeVisible({ timeout: 10_000 });
    await mobileMenu.click();
    await page.waitForTimeout(250);
    const wsEntry = page.getByRole('button', { name: '会话与工作区' }).first();
    if (await wsEntry.isVisible().catch(() => false)) {
      await wsEntry.click();
      await page.waitForTimeout(200);
    }
  }
  await ensureProjectExpanded(page, workspaceName);
  const sessRow = page.locator('[data-cgui="session-row"]').filter({ hasText: namePattern }).first();
  await expect(sessRow, `侧栏应出现匹配 ${namePattern} 的会话`).toBeVisible({ timeout: 15_000 });
  await sessRow.click();
  await expect(page.locator('[data-cgui="composer"]').first(), '会话输入区应加载可见').toBeVisible({ timeout: 15_000 });
  await dismissOverlays(page);
  return sessRow;
}

export async function openMainSession(page, opts = {}) {
  await openSessionByPattern(page, /R325_MAIN_SESSION/, opts);
  await expect(page.locator('.markdown-content').first(), '主会话助手正文应可见').toBeVisible({ timeout: 15_000 });
}

export async function openAppearancePopover(page, tabName) {
  const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
  if (!(await pop.isVisible().catch(() => false))) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await expect(pop, '外观弹层应可见').toBeVisible({ timeout: 8_000 });
  }
  if (tabName) {
    await pop.getByRole('tab', { name: tabName, exact: true }).click();
    await page.waitForTimeout(120);
  }
  return pop;
}

export async function closeAppearancePopover(page) {
  const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
  if (await pop.isVisible().catch(() => false)) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await page.waitForTimeout(100);
  }
}

export async function switchTheme(page, modeLabel, familyLabel) {
  const pop = await openAppearancePopover(page, '配色');
  if (modeLabel) {
    await pop.getByRole('button', { name: modeLabel, exact: true }).click();
    await page.waitForTimeout(60);
  }
  if (familyLabel) {
    await pop.getByRole('button', { name: familyLabel, exact: true }).click();
    await page.waitForTimeout(90);
  }
  await closeAppearancePopover(page);
}

export async function ensureDevSkinsEnabled(page) {
  await openAppearancePopover(page, '皮肤');
  const section = page.locator('[data-cgui-skin-section]');
  await expect(section, '外观→皮肤页应挂载 [data-cgui-skin-section]').toBeVisible({ timeout: 10_000 });
  const toggle = section.locator('input[type="checkbox"]').first();
  await expect(toggle, '皮肤页应存在开发者皮肤开关').toBeVisible({ timeout: 8_000 });
  if (!(await toggle.isChecked())) {
    await toggle.click({ force: true });
    const confirm = page.getByRole('dialog').getByRole('button', { name: '我明白,启用', exact: true });
    await expect.poll(async () => {
      if (await confirm.isVisible().catch(() => false)) return 'confirm';
      if (await toggle.isChecked().catch(() => false)) return 'checked';
      return 'wait';
    }, { timeout: 10_000 }).not.toBe('wait');
    if (await confirm.isVisible().catch(() => false)) {
      await confirm.click();
      await page.waitForTimeout(150);
    }
    await openAppearancePopover(page, '皮肤');
  }
  await expect(section.locator('input[type="checkbox"]').first(), '开发者皮肤开关应处于开启状态').toBeChecked({ timeout: 8_000 });
  return section;
}

export async function disableActiveSkin(page) {
  const hasSkin = await page.evaluate(() => Boolean(document.documentElement.getAttribute('data-cgui-skin')));
  if (!hasSkin) return;
  await openAppearancePopover(page, '皮肤');
  const sec = page.locator('[data-cgui-skin-section]');
  const offBtn = sec.getByRole('button', { name: /停用|取消应用|恢复默认|退出试穿|还原|不使用/ }).first();
  if (await offBtn.isVisible().catch(() => false)) {
    await offBtn.click();
    await page.waitForTimeout(200);
  }
  await closeAppearancePopover(page);
}

export async function selectSplitCount(page, n) {
  const trigger = page.locator('[data-testid="pane-count"]').first();
  if (await trigger.isVisible().catch(() => false)) {
    await trigger.click();
    const opt = page.locator(`[data-testid="pane-count-${n}"]`).first();
    if (await opt.isVisible().catch(() => false)) {
      await opt.click();
      await expect(page.locator('[data-testid="pane"]')).toHaveCount(n, { timeout: 8_000 });
      return;
    }
  }
  const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
  await splitBtn.click();
  const dlg = page.getByRole('dialog').filter({ hasText: '分屏数量' }).first();
  await expect(dlg).toBeVisible({ timeout: 5_000 });
  await dlg.getByRole('button', { name: String(n), exact: true }).click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(n, { timeout: 8_000 });
}

export async function focusPane(page, index) {
  const pane = page.locator('[data-testid="pane"]').nth(index);
  await expect(pane).toBeVisible({ timeout: 10_000 });
  const box = await pane.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + Math.min(120, box.height * 0.35));
  await page.waitForTimeout(200);
}
