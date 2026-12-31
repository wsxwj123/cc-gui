// r387-drag-lag-skin-input-split 纯黑盒验收：拖动输入框上边界 / 分屏窗格边界 / 自定义皮肤下拖任意面板边界的流畅性契约
// 判据（与接口文件一致）：
//  - 拖动窗口内主线程「无谓工作」计数（DOM 可观测）：根元素内联样式改写次数、全局皮肤样式表 <style data-cgui-resize-live> 规则改写次数、
//    布局读取次数（Element.prototype 的 clientWidth/clientHeight/scrollHeight/scrollWidth getter 调用次数；页面初始化前包一层计数）
//  - 拖动窗口内 rAF 帧间隔中位数 / P90（相对对照：自定义皮肤 vs 无皮肤同一位置拖动）
//  - 拖动生效与既有守卫：尺寸确实变化、拖动中根元素 data-cgui-resizing="1" 松手移除
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  bootApp,
  newUuid,
  openSingleSession,
  startIsolatedServer,
} from './helpers/harness.mjs';

let srv;
let skinId = null;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r387' });
});

test.afterAll(async () => {
  if (srv) await srv.cleanup();
});

/** 写一条体量可观的会话：每轮含长段落列表 + 表格 + 代码块，撑开拖动时需要重排的布局。 */
function writeRichSession(ws, title, turns = 12) {
  const sid = newUuid();
  const lines = [{ type: 'system', subtype: 'init', uuid: newUuid(), sessionId: sid, cwd: ws.cwd, timestamp: new Date(Date.now() - 90_000).toISOString() }];
  let prev = null;
  for (let i = 0; i < turns; i += 1) {
    const u = newUuid();
    const a = newUuid();
    const ts = new Date(Date.now() - 90_000 + i * 1000).toISOString();
    lines.push({ type: 'user', uuid: u, parentUuid: prev, sessionId: sid, cwd: ws.cwd, timestamp: ts, message: { role: 'user', content: `第 ${i + 1} 轮提问 ${'内容'.repeat(20)}` } });
    const table = ['| 列A | 列B | 列C | 列D | 列E | 列F |', '| --- | --- | --- | --- | --- | --- |', ...Array.from({ length: 8 }, (_, r) => `| 值${r}甲 | 值${r}乙 | ${'说明文字'.repeat(4)} | ${r * 3} | ${r * 7} | 结尾${r} |`)].join('\n');
    const code = '```js\n' + Array.from({ length: 20 }, (_, k) => `const 变量${i}_${k} = "这是第 ${k} 行代码内容，用来撑开代码块高度。";`).join('\n') + '\n```';
    const body = `这是第 ${i + 1} 轮回复正文。\n\n` + Array.from({ length: 8 }, (_, k) => `- 段落 ${k + 1}：${'这是一段比较长的说明文字，用来撑开行宽和行数。'.repeat(7)}`).join('\n') + `\n\n${table}\n\n${code}`;
    lines.push({ type: 'assistant', uuid: a, parentUuid: u, sessionId: sid, cwd: ws.cwd, timestamp: ts, message: { id: `msg_${a.slice(0, 8)}`, role: 'assistant', content: [{ type: 'text', text: body }] } });
    prev = a;
  }
  lines.push({ type: 'custom-title', customTitle: title, sessionId: sid });
  fs.writeFileSync(path.join(ws.pDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  return { sid, title };
}

/** 页面初始化前给布局读取 getter 加计数（拖动窗口内统计 clientWidth/clientHeight 等读取次数）。 */
async function installLayoutReadProbe(page) {
  await page.addInitScript(() => {
    window.__r387Reads = { clientWidth: 0, clientHeight: 0, scrollHeight: 0, scrollWidth: 0 };
    try {
      for (const prop of ['clientWidth', 'clientHeight', 'scrollHeight', 'scrollWidth']) {
        const d = Object.getOwnPropertyDescriptor(Element.prototype, prop);
        if (d && d.get) {
          Object.defineProperty(Element.prototype, prop, {
            configurable: true,
            get() { try { window.__r387Reads[prop] += 1; } catch { /* ignore */ } return d.get.call(this); },
          });
        }
      }
    } catch (e) { window.__r387ReadErr = String(e); }
  });
}

/** 开始测量窗口：清零计数，起 rAF 帧间隔采样与逐帧根样式 / 全局皮肤样式表改写采样。 */
async function startLag(page) {
  await page.evaluate(() => {
    const S = window.__r387Lag = { on: true, frames: [] };
    window.__r387Reads = { clientWidth: 0, clientHeight: 0, scrollHeight: 0, scrollWidth: 0 };
    window.__r387Mut = {
      root: 0, live: 0, on: true,
      _lastRoot: document.documentElement.getAttribute('style') || '',
      _lastLive: '',
    };
    const M = window.__r387Mut;
    const tick = () => {
      if (!M.on) return;
      const r = document.documentElement.getAttribute('style') || '';
      if (r !== M._lastRoot) { M.root += 1; M._lastRoot = r; }
      let l = '';
      try {
        const el = document.querySelector('style[data-cgui-resize-live]');
        l = el ? [...el.sheet.cssRules].map((x) => x.cssText).join('|') : '';
      } catch { l = 'err'; }
      if (l !== M._lastLive) { M.live += 1; M._lastLive = l; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const loop = (t) => { if (!S.on) return; S.frames.push(t); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  });
}

/** 结束测量窗口，返回统计。 */
async function stopLag(page) {
  return page.evaluate(() => {
    const S = window.__r387Lag;
    S.on = false;
    const M = window.__r387Mut;
    M.on = false;
    const gaps = [];
    for (let i = 1; i < S.frames.length; i += 1) gaps.push(S.frames[i] - S.frames[i - 1]);
    const sorted = gaps.slice().sort((a, b) => a - b);
    const pc = (p) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] * 10) / 10 : null);
    const R = window.__r387Reads || {};
    const layoutReads = (R.clientWidth || 0) + (R.clientHeight || 0) + (R.scrollHeight || 0) + (R.scrollWidth || 0);
    return {
      frames: gaps.length,
      med: pc(0.5),
      p90: pc(0.9),
      rootStyleChanges: M.root,
      liveSheetChanges: M.live,
      layoutReads,
      reads: { clientWidth: R.clientWidth || 0, clientHeight: R.clientHeight || 0, scrollHeight: R.scrollHeight || 0, scrollWidth: R.scrollWidth || 0 },
    };
  });
}

/** 按住拖动：从 from 到 to 分若干步移动（每步间隔约 16ms），途中可选读取 data-cgui-resizing 属性；松手后返回途中属性值。 */
async function dragHold(page, from, to, { steps = 30, stepMs = 16, probeResizing = false } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  let duringAttr = null;
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    await page.mouse.move(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
    if (probeResizing && i === Math.ceil(steps / 2)) {
      duringAttr = await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'));
    }
    await page.waitForTimeout(stepMs);
  }
  await page.mouse.up();
  return duringAttr;
}

const center = (b) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
const fmt = (s) => JSON.stringify(s);

async function openSplitWith(page, titleA, titleB) {
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleB }).first();
  await row.hover();
  const more = row.locator('[data-testid="session-actions-btn"], button[aria-label*="会话操作"], [data-testid="session-more-btn"], button[aria-label*="更多"]').first();
  await more.click();
  await page.getByRole('button', { name: '分屏打开', exact: true }).or(page.getByText('分屏打开', { exact: true })).first().click();
  await expect(page.locator('[data-cgui="pane"]')).toHaveCount(2, { timeout: 10_000 });
  await page.waitForTimeout(500);
}

async function importSkin() {
  if (skinId) return skinId;
  const r = await srv.api('POST', '/api/skins/import-inline', { kind: 'trio', name: 'R387 验收皮肤', css: ':root{ --r387-skin-accent:#ff7a00; }\n' });
  expect(r.status, `导入最小自定义皮肤应成功，实际 ${r.status}: ${r.text}`).toBeLessThan(300);
  skinId = r.json?.id || r.json?.skin?.id;
  expect(skinId, `导入皮肤应返回 id: ${r.text}`).toBeTruthy();
  return skinId;
}

// ───────────────────────── A3：拖动输入框上边界调高度 ─────────────────────────

test('T01 [行为1] 拖动输入框上边界调高：拖动中不改写根元素样式、不做逐帧布局读取，高度按拖动变化', async ({ page }) => {
  await installLayoutReadProbe(page);
  const ws = srv.createWorkspace('ws-t01');
  const s1 = writeRichSession(ws, 'R387_T01_输入框拖高');
  await bootApp(page, srv.base);
  await openSingleSession(page, s1.title);
  await page.getByText('这是第 12 轮回复正文。').first().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(700);

  const ta = page.locator('[data-cgui="composer-input"]').first();
  const h0 = await ta.evaluate((el) => el.getBoundingClientRect().height);
  const rh = await page.locator('[data-testid="composer-height-resizer"]').first().boundingBox();
  expect(rh, '输入框上边界调高柄应可见').not.toBeNull();
  const c = center(rh);

  await startLag(page);
  const duringAttr = await dragHold(page, c, { x: c.x, y: c.y - 70 }, { steps: 30, stepMs: 16, probeResizing: true });
  await page.waitForTimeout(120);
  const s = await stopLag(page);
  console.log('[T01] 输入框拖高统计', fmt(s));
  expect(duringAttr, '拖动期间根元素应带 data-cgui-resizing="1"（既有皮肤/样式守卫依赖）').toBe('1');
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing')), '松手后应移除 data-cgui-resizing').toBeNull();

  expect(s.rootStyleChanges, `拖动期间不得逐帧改写根元素内联样式（实测 ${s.rootStyleChanges} 次，统计 ${fmt(s)}）`).toBeLessThanOrEqual(0);
  expect(s.layoutReads, `拖动期间布局读取（clientWidth/Height 等）不得超过 15 次（实测 ${s.layoutReads} 次，分项 ${fmt(s.reads)}）`).toBeLessThanOrEqual(15);
  expect(s.med, `拖动期间帧间隔中位数不应超过 45ms（实测 ${s.med}ms）`).toBeLessThanOrEqual(45);

  const h1 = await ta.evaluate((el) => el.getBoundingClientRect().height);
  expect(h1 - h0, `向上拖动 70px 后输入框应明显变高（${h0} → ${h1}）`).toBeGreaterThanOrEqual(40);
  await page.waitForTimeout(300);
  const h2 = await ta.evaluate((el) => el.getBoundingClientRect().height);
  expect(Math.abs(h2 - h1), `松手后输入框高度应保持（${h1} → ${h2}）`).toBeLessThanOrEqual(2);
});

// ───────────────────────── A2：拖动分屏窗格边界 ─────────────────────────

test('T02 [行为2] 拖动分屏窗格边界调整大小：拖动中无逐帧布局读取、窗格宽度按拖动变化', async ({ page }) => {
  await installLayoutReadProbe(page);
  const ws = srv.createWorkspace('ws-t02');
  const s1 = writeRichSession(ws, 'R387_T02_分屏甲');
  const s2 = writeRichSession(ws, 'R387_T02_分屏乙');
  await bootApp(page, srv.base);
  await openSingleSession(page, s1.title);
  await page.getByText('这是第 12 轮回复正文。').first().waitFor({ timeout: 15_000 });
  await openSplitWith(page, s1.title, s2.title);

  const panes = page.locator('[data-cgui="pane"]');
  const w0 = (await panes.nth(0).boundingBox()).width;
  const sp = await page.locator('[data-testid="pane-split-resizer"]').first().boundingBox();
  expect(sp, '分屏分隔条应可见').not.toBeNull();
  const c = center(sp);

  await startLag(page);
  const duringAttr = await dragHold(page, c, { x: c.x - 90, y: c.y }, { steps: 30, stepMs: 16, probeResizing: true });
  await page.waitForTimeout(120);
  const s = await stopLag(page);
  console.log('[T02] 分屏拖动统计', fmt(s));
  expect(duringAttr, '拖动期间根元素应带 data-cgui-resizing="1"').toBe('1');
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing')), '松手后应移除 data-cgui-resizing').toBeNull();

  expect(s.layoutReads, `拖动期间布局读取不得超过 25 次（实测 ${s.layoutReads} 次，分项 ${fmt(s.reads)}）`).toBeLessThanOrEqual(25);
  expect(s.med, `拖动期间帧间隔中位数不应超过 45ms（实测 ${s.med}ms）`).toBeLessThanOrEqual(45);

  const w1 = (await panes.nth(0).boundingBox()).width;
  expect(w0 - w1, `向左拖动 90px 后左窗格应明显变窄（${Math.round(w0)} → ${Math.round(w1)}）`).toBeGreaterThanOrEqual(40);
});

// ───────────────────────── A5：自定义皮肤下拖任意面板边界 ─────────────────────────

test('T03 [行为3/4] 自定义皮肤下拖动分屏窗格边界：不逐帧改写全局样式表，帧耗时与无皮肤拖动相当，宽度按拖动变化', async ({ page }) => {
  await installLayoutReadProbe(page);
  const ws = srv.createWorkspace('ws-t03');
  const s1 = writeRichSession(ws, 'R387_T03_皮肤分屏甲');
  const s2 = writeRichSession(ws, 'R387_T03_皮肤分屏乙');

  // 无皮肤对照
  await bootApp(page, srv.base);
  await openSingleSession(page, s1.title);
  await page.getByText('这是第 12 轮回复正文。').first().waitFor({ timeout: 15_000 });
  await openSplitWith(page, s1.title, s2.title);
  const sp0 = await page.locator('[data-testid="pane-split-resizer"]').first().boundingBox();
  const c0 = center(sp0);
  await startLag(page);
  await dragHold(page, c0, { x: c0.x - 70, y: c0.y }, { steps: 30, stepMs: 16 });
  await page.waitForTimeout(120);
  const base = await stopLag(page);
  console.log('[T03] 无皮肤分屏拖动', fmt(base));

  // 启用自定义皮肤
  const skin = await importSkin();
  await bootApp(page, srv.base, { 'cgui-skin-id': skin });
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-cgui-skin')), { timeout: 8_000, message: '自定义皮肤应已启用（根元素 data-cgui-skin）' }).toBe(skin);
  await openSingleSession(page, s1.title);
  await page.getByText('这是第 12 轮回复正文。').first().waitFor({ timeout: 15_000 });
  await openSplitWith(page, s1.title, s2.title);

  const panes = page.locator('[data-cgui="pane"]');
  const w0 = (await panes.nth(0).boundingBox()).width;
  const sp1 = await page.locator('[data-testid="pane-split-resizer"]').first().boundingBox();
  const c1 = center(sp1);
  await startLag(page);
  await dragHold(page, c1, { x: c1.x - 70, y: c1.y }, { steps: 30, stepMs: 16 });
  await page.waitForTimeout(120);
  const skinStats = await stopLag(page);
  console.log('[T03] 自定义皮肤分屏拖动', fmt(skinStats));

  expect(skinStats.liveSheetChanges, `自定义皮肤下拖动不得逐帧改写全局皮肤样式表（实测 ${skinStats.liveSheetChanges} 次）`).toBeLessThanOrEqual(3);
  expect(skinStats.med, `自定义皮肤下拖动帧中位数应与无皮肤拖动相当：${skinStats.med}ms vs 无皮肤 ${base.med}ms（允许 +8ms）`).toBeLessThanOrEqual(base.med + 8);
  expect(skinStats.p90, `自定义皮肤下拖动帧 P90 应与无皮肤拖动相当：${skinStats.p90}ms vs 无皮肤 ${base.p90}ms（允许 +12ms）`).toBeLessThanOrEqual(base.p90 + 12);
  const w1 = (await panes.nth(0).boundingBox()).width;
  expect(w0 - w1, `自定义皮肤下向左拖动 70px 后左窗格应明显变窄（${Math.round(w0)} → ${Math.round(w1)}）`).toBeGreaterThanOrEqual(30);
});

test('T04 [行为3/4] 自定义皮肤下拖动左侧栏右边界：不逐帧改写全局样式表，帧耗时与无皮肤拖动相当，侧栏宽度按拖动变化', async ({ page }) => {
  await installLayoutReadProbe(page);
  const ws = srv.createWorkspace('ws-t04');
  const s1 = writeRichSession(ws, 'R387_T04_皮肤侧栏');

  // 无皮肤对照
  await bootApp(page, srv.base);
  await openSingleSession(page, s1.title);
  await page.getByText('这是第 12 轮回复正文。').first().waitFor({ timeout: 15_000 });
  const sb0 = await page.locator('[data-testid="sidebar-resizer"]').first().boundingBox();
  const c0 = center(sb0);
  await startLag(page);
  await dragHold(page, c0, { x: c0.x + 50, y: c0.y }, { steps: 30, stepMs: 16 });
  await page.waitForTimeout(120);
  const base = await stopLag(page);
  console.log('[T04] 无皮肤侧栏拖动', fmt(base));

  // 自定义皮肤
  const skin = await importSkin();
  await bootApp(page, srv.base, { 'cgui-skin-id': skin });
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-cgui-skin')), { timeout: 8_000, message: '自定义皮肤应已启用（根元素 data-cgui-skin）' }).toBe(skin);
  await openSingleSession(page, s1.title);
  await page.getByText('这是第 12 轮回复正文。').first().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(500);

  const side = page.locator('[data-cgui="sidebar"]').first();
  const w0 = (await side.boundingBox()).width;
  const sb1 = await page.locator('[data-testid="sidebar-resizer"]').first().boundingBox();
  const c1 = center(sb1);
  await startLag(page);
  await dragHold(page, c1, { x: c1.x + 50, y: c1.y }, { steps: 30, stepMs: 16 });
  await page.waitForTimeout(120);
  const skinStats = await stopLag(page);
  console.log('[T04] 自定义皮肤侧栏拖动', fmt(skinStats));

  expect(skinStats.liveSheetChanges, `自定义皮肤下拖动侧栏不得逐帧改写全局皮肤样式表（实测 ${skinStats.liveSheetChanges} 次）`).toBeLessThanOrEqual(3);
  expect(skinStats.med, `自定义皮肤下拖动帧中位数应与无皮肤拖动相当：${skinStats.med}ms vs 无皮肤 ${base.med}ms（允许 +8ms）`).toBeLessThanOrEqual(base.med + 8);
  expect(skinStats.p90, `自定义皮肤下拖动帧 P90 应与无皮肤拖动相当：${skinStats.p90}ms vs 无皮肤 ${base.p90}ms（允许 +12ms）`).toBeLessThanOrEqual(base.p90 + 12);
  const w1 = (await side.boundingBox()).width;
  expect(w1 - w0, `自定义皮肤下向右拖动 50px 后侧栏应明显变宽（${Math.round(w0)} → ${Math.round(w1)}）`).toBeGreaterThanOrEqual(25);
});

test('T05 [行为4] 自定义皮肤下拖动输入框上边界：不改写根元素样式与全局皮肤样式表，高度按拖动变化', async ({ page }) => {
  await installLayoutReadProbe(page);
  const ws = srv.createWorkspace('ws-t05');
  const s1 = writeRichSession(ws, 'R387_T05_皮肤输入框');
  const skin = await importSkin();
  await bootApp(page, srv.base, { 'cgui-skin-id': skin });
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-cgui-skin')), { timeout: 8_000, message: '自定义皮肤应已启用（根元素 data-cgui-skin）' }).toBe(skin);
  await openSingleSession(page, s1.title);
  await page.getByText('这是第 12 轮回复正文。').first().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(600);

  const ta = page.locator('[data-cgui="composer-input"]').first();
  const h0 = await ta.evaluate((el) => el.getBoundingClientRect().height);
  const rh = await page.locator('[data-testid="composer-height-resizer"]').first().boundingBox();
  const c = center(rh);
  await startLag(page);
  await dragHold(page, c, { x: c.x, y: c.y - 60 }, { steps: 30, stepMs: 16 });
  await page.waitForTimeout(120);
  const s = await stopLag(page);
  console.log('[T05] 自定义皮肤输入框拖动', fmt(s));

  expect(s.rootStyleChanges, `自定义皮肤下拖动输入框不得逐帧改写根元素内联样式（实测 ${s.rootStyleChanges} 次）`).toBeLessThanOrEqual(2);
  expect(s.liveSheetChanges, `自定义皮肤下拖动输入框不得逐帧改写全局皮肤样式表（实测 ${s.liveSheetChanges} 次）`).toBeLessThanOrEqual(3);
  const h1 = await ta.evaluate((el) => el.getBoundingClientRect().height);
  expect(h1 - h0, `自定义皮肤下向上拖动 60px 后输入框应明显变高（${h0} → ${h1}）`).toBeGreaterThanOrEqual(30);
});

// ───────────────────────── 回归：无皮肤侧栏拖动 ─────────────────────────

test('T06 [行为5] 无自定义皮肤时拖动侧栏右边界：不触发全局皮肤样式表改写，宽度按拖动变化', async ({ page }) => {
  await installLayoutReadProbe(page);
  const ws = srv.createWorkspace('ws-t06');
  const s1 = writeRichSession(ws, 'R387_T06_无皮肤侧栏');
  await bootApp(page, srv.base);
  await openSingleSession(page, s1.title);
  await page.getByText('这是第 12 轮回复正文。').first().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(500);

  const side = page.locator('[data-cgui="sidebar"]').first();
  const w0 = (await side.boundingBox()).width;
  const sb = await page.locator('[data-testid="sidebar-resizer"]').first().boundingBox();
  const c = center(sb);
  await startLag(page);
  await dragHold(page, c, { x: c.x + 50, y: c.y }, { steps: 30, stepMs: 16 });
  await page.waitForTimeout(120);
  const s = await stopLag(page);
  console.log('[T06] 无皮肤侧栏拖动', fmt(s));

  expect(s.liveSheetChanges, `无皮肤拖动不应改写全局皮肤样式表（实测 ${s.liveSheetChanges} 次）`).toBeLessThanOrEqual(3);
  expect(s.layoutReads, `拖动期间布局读取不得超过 25 次（实测 ${s.layoutReads} 次，分项 ${fmt(s.reads)}）`).toBeLessThanOrEqual(25);
  const w1 = (await side.boundingBox()).width;
  expect(w1 - w0, `向右拖动 50px 后侧栏应明显变宽（${Math.round(w0)} → ${Math.round(w1)}）`).toBeGreaterThanOrEqual(25);
});
