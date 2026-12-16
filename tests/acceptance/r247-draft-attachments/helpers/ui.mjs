// r247 页面操作与观测层。只通过页面(文案 / role / data-* 锚点 / title)、页面发出的 HTTP 请求、公开接口观察;不读源码、不读应用内部状态。
// 打开会话 / 搜索 / 窗格的写法承自 r196 与 r192 套件(复制改用,不 import 它们)。
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import path from 'node:path';
import { expect } from '@playwright/test';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniqueTag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

// ───────────────────────── 进应用 / 刷新 / 重开 ─────────────────────────
/** 进应用并压掉旅游浮层 / 更新检查。split=true:第一次加载时写两格分屏。 */
export async function boot(page, { split = false } = {}) {
  await page.addInitScript((wantSplit) => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      if (wantSplit && !sessionStorage.getItem('r247-split-written')) {
        localStorage.setItem('cgui-pane-count', '2');
        localStorage.setItem('cgui-active-tab-index', '0');
        sessionStorage.setItem('r247-split-written', '1');
      }
    } catch { /* 忽略 */ }
  }, split);
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ hasUpdate: false, localBuild: true }) }));
  }
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
}
/** 刷新页面(先留 800ms 让页面把草稿落到本地存储,真实用户刷新前也有这点间隔)。 */
export async function reload(page) {
  await page.waitForTimeout(800);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
}

// ───────────────────────── 会话:侧栏 / 搜索 ─────────────────────────
const hitRow = (page, mark) => page.locator('[data-cgui="sidebar"] [data-cgui="search-hit"], [data-cgui="sidebar"] button.sidebar-item').filter({ hasText: mark }).first();
async function openBySearch(page, mark) {
  const search = page.getByRole('complementary').getByRole('textbox', { name: /搜索工作区/ });
  await expect(async () => {
    await search.click();
    await search.fill(mark);
    await expect(search).toHaveValue(mark, { timeout: 2_000 });
    await expect(hitRow(page, mark)).toBeVisible({ timeout: 8_000 });
  }).toPass({ timeout: 60_000 });
  await hitRow(page, mark).click();
  try { await expect(search).toHaveValue('', { timeout: 5_000 }); } catch { await search.fill(''); }
  await page.waitForTimeout(800);
}
export const sidebarRow = (page, pattern) => page.locator('[role=button].sidebar-item').filter({ hasText: pattern }).first();

/**
 * 打开(或切到)某条会话:侧栏里已有它的行就点行;没有就走搜索(夹具工作区第一次打开必须搜)。
 * mark = 会话标记(搜索词);rowPattern 可另给侧栏行的匹配(新建会话的标题会被改写时用)。
 */
export async function openSession(page, mark, { rowPattern } = {}) {
  const row = sidebarRow(page, rowPattern || mark);
  if (await row.isVisible().catch(() => false)) {
    await row.click();
    await page.waitForTimeout(600);
  } else {
    await openBySearch(page, mark);
  }
}
export const messageList = (page) => page.locator('[data-cgui="message-list"]');
export const stopBtn = (page) => page.locator('[data-cgui="stop-btn"]');

// ───────────────────────── 窗格 ─────────────────────────
export const panes = (page) => page.locator('[data-testid="pane"]');
export async function focusPane(page, i) {
  const pane = panes(page).nth(i);
  await expect(pane, `第 ${i + 1} 格应存在`).toBeVisible({ timeout: 15_000 });
  const box = await pane.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.35);
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(300);
}

// ───────────────────────── 输入框 / 附件卡片(scope = page 或某一格窗格) ─────────────────────────
// 会话页输入框带 data-cgui="composer-input";新会话首页的输入框只有占位文字,两种都认。
export const composer = (scope) => scope.locator('textarea[data-cgui="composer-input"]').or(scope.getByPlaceholder(/输入消息|开始一个新会话/)).last();
export const fileInput = (scope) => scope.locator('[data-cgui="composer"] input[type=file], [data-cgui="home"] input[type=file]').first();
const CARD_SEL = '[data-testid="attachment-item"]:not([data-testid="queue-item"] [data-testid="attachment-item"])';
export const cards = (scope) => scope.locator(CARD_SEL);
export const queueItems = (scope) => scope.locator('[data-testid="queue-item"]');

/** 每张卡片:可见文字(空白归一)、图片 alt、图片是否加载成功。 */
export const cardInfos = (scope) => cards(scope).evaluateAll((els) => els.map((c) => {
  const img = c.querySelector('img');
  return { text: (c.innerText || '').replace(/\s+/g, ' ').trim(), alt: img ? img.getAttribute('alt') : null, hasImg: Boolean(img), loaded: Boolean(img) && img.complete && img.naturalWidth > 0 };
}));
const SIZE_RE = /\d(\.\d+)?\s*(KB|MB|B)\b/i;
/** 上传完成 = 不再显示「上传中…」与「上传失败」,且显示缩略图或文件大小。 */
export const isDone = (c) => !/上传中|上传失败/.test(c.text) && (c.loaded || SIZE_RE.test(c.text));
export async function expectCardsDone(scope, n, what, timeout = 60_000) {
  await expect.poll(async () => {
    const infos = await cardInfos(scope);
    return infos.length === n && infos.every(isDone) ? 'done' : JSON.stringify(infos.map((i) => ({ t: i.text.slice(0, 40), alt: i.alt, loaded: i.loaded })));
  }, { message: `${what}:应有 ${n} 张已上传完成的卡片`, timeout }).toBe('done');
}
export async function expectCardCount(scope, n, what, timeout = 15_000) {
  await expect(cards(scope), what).toHaveCount(n, { timeout });
}

/** 往输入框添加文件,返回 { paths():读 POST /api/upload 应答里的完整路径 }。不等上传完成。 */
export async function addFiles(page, scope, files) {
  const bodies = [];
  const onResp = (r) => { if (r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/upload') bodies.push(r.json().catch(() => null)); };
  page.on('response', onResp);
  await fileInput(scope).setInputFiles(files.map((f) => ({ name: f.name, mimeType: f.mimeType, buffer: f.buf })));
  const walk = (o, acc) => { if (Array.isArray(o)) o.forEach((x) => walk(x, acc)); else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { if (k === 'path' && typeof v === 'string') acc.push(v); else walk(v, acc); } return acc; };
  return {
    paths: async (n, timeout = 60_000) => {
      const end = Date.now() + timeout;
      while (bodies.length < n) {
        if (Date.now() > end) throw new Error(`${timeout}ms 内只收到 ${bodies.length} 个 /api/upload 应答(需要 ${n} 个)`);
        await sleep(100);
      }
      page.off('response', onResp);
      const acc = [];
      for (const j of await Promise.all(bodies)) walk(j, acc);
      return acc;
    },
  };
}
/** 添加一批文件,等卡片总数到 total 且全部上传完成;返回上传应答里的路径。 */
export async function addAndWait(page, scope, files, total, what) {
  const h = await addFiles(page, scope, files);
  await expectCardsDone(scope, total, what, 90_000);
  const paths = await h.paths(files.length);
  expect(paths.length, `${what}:应读到 ${files.length} 个上传路径`).toBe(files.length);
  return paths;
}

/** 粘贴一张 PNG:往输入框派发带文件的 paste 事件;3 秒内没出现新卡片就退回文件选择(报告里据 annotation 说明)。 */
export async function pasteImage(page, scope, img, expectCardsAfter, annotate) {
  await composer(scope).evaluate((ta, { b64, name }) => {
    const bin = atob(b64); const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([u8], name, { type: 'image/png' }));
    ta.focus();
    ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, { b64: img.buf.toString('base64'), name: img.name });
  const got = await expect(cards(scope)).toHaveCount(expectCardsAfter, { timeout: 4_000 }).then(() => true, () => false);
  if (got) { annotate?.('paste'); return null; }
  annotate?.('paste-fallback-file-input');
  return addFiles(page, scope, [img]);
}

// ───────────────────────── 文件造数据 ─────────────────────────
function crc32(buf) { let c = 0xFFFFFFFF; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k += 1) c = (c & 1) ? (c >>> 1) ^ 0xEDB88320 : c >>> 1; } return (c ^ 0xFFFFFFFF) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** 随机像素 PNG;level 0 = 不压缩(大图用)。 */
export function pngBuffer(w, h, level = 6) {
  const row = w * 3 + 1; const raw = Buffer.alloc(row * h);
  for (let y = 0; y < h; y += 1) { raw[y * row] = 0; crypto.randomFillSync(raw, y * row + 1, w * 3); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))]);
}
export const imageFile = (name, w = 16, h = 16, level = 6) => ({ name, buf: pngBuffer(w, h, level), mimeType: 'image/png' });
/** 约 2.4KB 的文本类附件(卡片上会写「KB」)。 */
export const textFile = (name, mimeType = 'text/plain') => ({ name, buf: Buffer.from(`r247 附件 ${name} ${'x'.repeat(2400)}`), mimeType });

// ───────────────────────── 请求记录 / 拦截 ─────────────────────────
const isChat = (req) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/chat';
/** 记录页面发出的所有 POST /api/chat 的请求体原文。 */
export function recordChat(page) {
  const bodies = [];
  page.on('request', (req) => { if (isChat(req)) bodies.push(req.postData() || ''); });
  return bodies;
}
/** 在输入框按回车发送,返回 /api/chat 应答状态。 */
export async function sendByEnter(page, scope) {
  const box = composer(scope);
  await box.focus();
  const respP = page.waitForResponse((r) => isChat(r.request()), { timeout: 60_000 });
  await box.press('Enter');
  return (await respP).status();
}
export const isUploadPost = (url, method) => method === 'POST' && new URL(url).pathname === '/api/upload';

/** 一个手动放行的闸门:拦住所有 POST /api/upload,直到 release() 才放行(之后的请求直接放行)。 */
export async function gateUploads(page) {
  let release; const gate = new Promise((r) => { release = r; });
  await page.route((u) => u.pathname === '/api/upload', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await gate;
    return route.fallback();
  });
  return { release };
}
/** 让第一个 POST /api/upload 返回 500,之后的放行。 */
export async function failFirstUpload(page) {
  let failed = 0;
  await page.route((u) => u.pathname === '/api/upload', async (route) => {
    if (route.request().method() === 'POST' && failed === 0) {
      failed += 1;
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'r247 injected failure' }) });
    }
    return route.fallback();
  });
}

// ───────────────────────── 提示行 ─────────────────────────
const normPunct = (s) => String(s).replace(/：/g, ':').replace(/（/g, '(').replace(/）/g, ')').replace(/，/g, ',').replace(/\s+/g, '');
export const hintText = (n) => `${n} 个附件未能恢复（文件已被清理或刷新前未上传完成），请重新添加。`;
export const pageHas = async (page, expected) => normPunct(await page.locator('body').innerText()).includes(normPunct(expected));
export async function expectHint(page, n, what) {
  await expect.poll(() => pageHas(page, hintText(n)), { message: `${what}:页面应出现提示「${hintText(n)}」`, timeout: 20_000 }).toBe(true);
}
export async function expectNoHint(page, what, observeMs = 2_500) {
  const end = Date.now() + observeMs;
  while (Date.now() < end) {
    expect(await pageHas(page, '个附件未能恢复'), `${what}:页面不应出现「个附件未能恢复」提示`).toBe(false);
    await page.waitForTimeout(250);
  }
}

export const basenameOf = (p) => path.basename(p);
