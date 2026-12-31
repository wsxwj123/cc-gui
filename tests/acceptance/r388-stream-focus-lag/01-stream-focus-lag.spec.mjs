// r388-stream-focus-lag 纯黑盒验收：AI 流式长回复时整界面流畅（含会话监控面板操作）与分屏点击切换窗格聚焦不卡
// 判据（与接口文件一致）：
//  - 页面级 DOM 可观测探针：rAF 帧间隔中位数/P90/P99、布局读取次数（Element.prototype 的 clientWidth/clientHeight/scrollHeight/scrollWidth getter 调用次数）
//  - 分屏切换聚焦：Chromium CDP Performance.getMetrics 的 TaskDuration 增量（250ms 窗口）与布局读取次数，4 次交替切换取中位数
//  - 流式期间点击：设置面板可见耗时、会话监控抽屉可见耗时、点击监控面板内任务条目后两帧内得到响应（界面继续刷新）的耗时
// 夹具：r388 隔离后端 + 假命令行 heavy-stream 模式（300 块标记文本逐块流式输出，带一个进行中的 Task 子代理供监控面板显示）
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { newUuid, startIsolatedServer, waitFor } from './helpers/r388-harness.mjs';
import { bootApp, messageList, openSessionByTitle, sendIdleMessage, stopBtn } from './helpers/ui-helpers.mjs';

/** 写一条体量可观的会话（长列表 + 表格 + 代码块）；末轮正文形如「这是第 N 轮回复正文。」供区分会话。 */
function writeRichSession(ws, title, turns = 12) {
  const sid = newUuid();
  const lines = [{ type: 'system', subtype: 'init', uuid: newUuid(), sessionId: sid, cwd: ws.cwd, timestamp: new Date(Date.now() - 90_000).toISOString() }];
  let prev = null;
  for (let i = 0; i < turns; i += 1) {
    const u = newUuid();
    const a = newUuid();
    const ts = new Date(Date.now() - 90_000 + i * 1000).toISOString();
    lines.push({ type: 'user', uuid: u, parentUuid: prev, sessionId: sid, cwd: ws.cwd, timestamp: ts, message: { role: 'user', content: `第 ${i + 1} 轮提问 ${'内容'.repeat(20)}` } });
    const table = ['| 列A | 列B | 列C | 列D |', '| --- | --- | --- | --- |', ...Array.from({ length: 8 }, (_, r) => `| 值${r}甲 | 值${r}乙 | ${'说明文字'.repeat(4)} | ${r * 3} |`)].join('\n');
    const code = '```js\n' + Array.from({ length: 18 }, (_, k) => `const 变量${i}_${k} = "这是第 ${k} 行代码内容，用来撑开代码块高度。";`).join('\n') + '\n```';
    const body = `这是第 ${i + 1} 轮回复正文。\n\n` + Array.from({ length: 8 }, (_, k) => `- 段落 ${k + 1}：${'这是一段比较长的说明文字，用来撑开行宽和行数。'.repeat(7)}`).join('\n') + `\n\n${table}\n\n${code}`;
    lines.push({ type: 'assistant', uuid: a, parentUuid: u, sessionId: sid, cwd: ws.cwd, timestamp: ts, message: { id: `msg_${a.slice(0, 8)}`, role: 'assistant', content: [{ type: 'text', text: body }] } });
    prev = a;
  }
  lines.push({ type: 'custom-title', customTitle: title, sessionId: sid });
  fs.writeFileSync(path.join(ws.pDir, `${sid}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  return { sid, title };
}

async function installReadProbe(page) {
  await page.addInitScript(() => {
    window.__r388Reads = { clientWidth: 0, clientHeight: 0, scrollHeight: 0, scrollWidth: 0 };
    try {
      for (const prop of ['clientWidth', 'clientHeight', 'scrollHeight', 'scrollWidth']) {
        const d = Object.getOwnPropertyDescriptor(Element.prototype, prop);
        if (d && d.get) Object.defineProperty(Element.prototype, prop, { configurable: true, get() { try { window.__r388Reads[prop] += 1; } catch { /* ignore */ } return d.get.call(this); } });
      }
    } catch (e) { window.__r388ReadErr = String(e); }
  });
}

async function startLag(page) {
  await page.evaluate(() => {
    const S = window.__r388Lag = { on: true, frames: [] };
    window.__r388Reads = { clientWidth: 0, clientHeight: 0, scrollHeight: 0, scrollWidth: 0 };
    const loop = (t) => { if (!S.on) return; S.frames.push(t); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  });
}
async function stopLag(page) {
  return page.evaluate(() => {
    const S = window.__r388Lag;
    S.on = false;
    const gaps = [];
    for (let i = 1; i < S.frames.length; i += 1) gaps.push(S.frames[i] - S.frames[i - 1]);
    const sorted = gaps.slice().sort((a, b) => a - b);
    const pc = (p) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] * 10) / 10 : null);
    const R = window.__r388Reads || {};
    const reads = { clientWidth: R.clientWidth || 0, clientHeight: R.clientHeight || 0, scrollHeight: R.scrollHeight || 0, scrollWidth: R.scrollWidth || 0 };
    return {
      frames: gaps.length, med: pc(0.5), p90: pc(0.9), p99: pc(0.99), max: sorted.length ? Math.round(sorted[sorted.length - 1]) : null,
      reads, readTotal: reads.clientWidth + reads.clientHeight + reads.scrollHeight + reads.scrollWidth,
    };
  });
}

const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
const fmt = (x) => JSON.stringify(x);

async function openSplitWith(page, titleB) {
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleB }).first();
  await row.hover();
  const more = row.locator('[data-testid="session-actions-btn"], button[aria-label*="会话操作"], [data-testid="session-more-btn"], button[aria-label*="更多"]').first();
  await more.click();
  await page.getByRole('button', { name: '分屏打开', exact: true }).or(page.getByText('分屏打开', { exact: true })).first().click();
  await expect(page.locator('[data-cgui="pane"]')).toHaveCount(2, { timeout: 10_000 });
  await page.waitForTimeout(500);
}

/** 起一轮 heavy-stream 长回复并等到 1/3 进度。 */
async function startHeavyStream(page, srv, ws, title, { chunks = 300, chunkMs = 15, extraLen = 24 } = {}) {
  const s1 = writeRichSession(ws, title, 10);
  await bootApp(page, srv.base);
  await openSessionByTitle(page, s1.title, { workspaceName: ws.name, waitText: '这是第 10 轮回复正文。' });
  srv.setScenario(ws.name, { mode: 'heavy-stream', chunks, chunkMs, extraLen, withAgentTool: true });
  await sendIdleMessage(page, 'R388_STREAM_START');
  const ok = await waitFor(() => srv.hasFlag(ws.name, 'heavy-third'), 25_000);
  expect(ok, '流式长回复应进入 1/3 进度（heavy-third）').toBe(true);
  return s1;
}

// ───────────────────────── 一、分屏点击切换窗格聚焦 ─────────────────────────

test('T01 [行为2] 分屏点击切换窗格聚焦：两窗格各自内容保持、再点能切回', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'r388-t01', enableFakeCloudflared: false });
  try {
    const ws = srv.createWorkspace('ws-t01');
    const s1 = writeRichSession(ws, 'R388_T01_甲', 24);
    const s2 = writeRichSession(ws, 'R388_T01_乙', 26);
    await bootApp(page, srv.base);
    await openSessionByTitle(page, s1.title, { workspaceName: ws.name, waitText: '这是第 24 轮回复正文。' });
    await openSplitWith(page, s2.title);
    const panes = page.locator('[data-cgui="pane"]');
    const focusState = () => page.evaluate(() => [...document.querySelectorAll('[data-cgui="pane"]')].map((el) => el.getAttribute('data-pane-focused')));
    const clickPane = async (idx) => {
      const b = await panes.nth(idx).boundingBox();
      await page.mouse.click(b.x + b.width * 0.5, b.y + b.height * 0.4);
    };
    const init = await focusState();
    expect(init.filter((v) => v === '1').length, `分屏后应恰有一个窗格聚焦，实际 ${fmt(init)}`).toBe(1);
    const other = init[0] === '1' ? 1 : 0;
    const want1 = other === 1 ? ['0', '1'] : ['1', '0'];
    const want0 = other === 1 ? ['1', '0'] : ['0', '1'];
    await clickPane(other);
    await expect.poll(focusState, { timeout: 5_000, message: `点击窗格 ${other} 后应聚焦该窗格` }).toEqual(want1);
    await clickPane(1 - other);
    await expect.poll(focusState, { timeout: 5_000, message: '点击另一窗格后应切回聚焦另一窗格' }).toEqual(want0);
    await clickPane(other);
    await expect.poll(focusState, { timeout: 5_000, message: '再次点击该窗格应再次切换' }).toEqual(want1);

    await expect(panes.nth(0)).toContainText('这是第 24 轮回复正文。');
    await expect(panes.nth(1)).toContainText('这是第 26 轮回复正文。');
  } finally {
    await srv.stop();
  }
});

test('T02 [行为1] 分屏切换聚焦主线程工作量：4 次交替切换的 TaskDuration 增量与布局读取次数中位数受限', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'CDP Performance.getMetrics 仅在 Chromium 可用；WebKit 下由 T01 做功能回归');
  const srv = await startIsolatedServer({ tag: 'r388-t02', enableFakeCloudflared: false });
  try {
    await installReadProbe(page);
    const ws = srv.createWorkspace('ws-t02');
    for (let w = 0; w < 2; w += 1) {
      const wsw = w === 0 ? ws : srv.createWorkspace(`ws-t02-extra${w}`);
      for (let k = 0; k < 40; k += 1) writeRichSession(wsw, `R388_T02_EXTRA_${w}_${k}`, 2);
    }
    const s1 = writeRichSession(ws, 'R388_T02_甲', 24);
    const s2 = writeRichSession(ws, 'R388_T02_乙', 26);
    await bootApp(page, srv.base);
    await openSessionByTitle(page, s1.title, { workspaceName: ws.name, waitText: '这是第 24 轮回复正文。' });
    await openSplitWith(page, s2.title);
    await page.waitForTimeout(800);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const readMetrics = async () => {
      const { metrics } = await cdp.send('Performance.getMetrics');
      const m = {};
      for (const x of metrics) m[x.name] = x.value;
      return m;
    };
    const panes = page.locator('[data-cgui="pane"]');
    const dTasks = [];
    const idleTasks = [];
    const dScripts = [];
    const idleScripts = [];
    const readTotals = [];
    const pick = (m) => ({ task: (m.TaskDuration || 0) * 1000, script: (m.ScriptDuration || 0) * 1000 });
    for (let round = 0; round < 4; round += 1) {
      const target = round % 2 === 0 ? 1 : 0;
      const box = await panes.nth(target).boundingBox();
      // 同页同负载的空闲基线窗（不点击、同样 320ms）：扣掉背景定时器/动画等与切换焦点无关的主线程工作
      const b0 = pick(await readMetrics());
      await page.waitForTimeout(320);
      const b1 = pick(await readMetrics());
      const idleTask = Math.round(b1.task - b0.task);
      const idleScript = Math.round(b1.script - b0.script);
      idleTasks.push(idleTask);
      idleScripts.push(idleScript);
      // 点击窗口
      const m0 = pick(await readMetrics());
      await startLag(page);
      await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.4);
      await page.waitForTimeout(320);
      const s = await stopLag(page);
      const m1 = pick(await readMetrics());
      const dTask = Math.round(m1.task - m0.task);
      const dScript = Math.round(m1.script - m0.script);
      dTasks.push(dTask);
      dScripts.push(dScript);
      readTotals.push(s.readTotal);
      const focused = await page.evaluate(() => [...document.querySelectorAll('[data-cgui="pane"]')].map((el) => el.getAttribute('data-pane-focused')));
      expect(focused[target], `第 ${round + 1} 次点击后目标窗格应获得焦点`).toBe('1');
      console.log(`[T02] round${round} clickTask=${dTask}ms idleTask=${idleTask}ms clickScript=${dScript}ms idleScript=${idleScript}ms reads=${s.readTotal} ${fmt(s.reads)}`);
    }
    const netTasks = dTasks.map((v, i) => v - idleTasks[i]);
    const netScripts = dScripts.map((v, i) => v - idleScripts[i]);
    const medNetTask = median(netTasks);
    const medNetScript = median(netScripts);
    const medReads = median(readTotals);
    console.log(`[T02] median netTask=${medNetTask}ms netScript=${medNetScript}ms reads=${medReads}`, fmt({ dTasks, idleTasks, netTasks, dScripts, idleScripts, netScripts, readTotals }));
    expect(medNetTask, `切换聚焦相对同页空闲基线的 TaskDuration 净增量中位数应 ≤ 12ms（实测 ${medNetTask}ms，净各次 ${fmt(netTasks)}）`).toBeLessThanOrEqual(12);
    expect(medReads, `切换聚焦期间布局读取次数中位数应 ≤ 4（实测 ${medReads}，各次 ${fmt(readTotals)}）`).toBeLessThanOrEqual(4);
  } finally {
    await srv.stop();
  }
});

// ───────────────────────── 二、AI 流式长回复时界面流畅 ─────────────────────────

const STREAM_ZONE = {
  med: 22,
  p90: 36,
  p99: 50,
  readsPerFrame: 4,
  readAllowance: 40,
};

function assertStreamSmooth(s, label) {
  console.log(`[${label}]`, fmt(s));
  expect(s.med, `${label}: 流式期间帧间隔中位数应 ≤ ${STREAM_ZONE.med}ms（实测 ${s.med}ms）`).toBeLessThanOrEqual(STREAM_ZONE.med);
  expect(s.p90, `${label}: 流式期间帧间隔 P90 应 ≤ ${STREAM_ZONE.p90}ms（实测 ${s.p90}ms）`).toBeLessThanOrEqual(STREAM_ZONE.p90);
  expect(s.p99, `${label}: 流式期间帧间隔 P99 应 ≤ ${STREAM_ZONE.p99}ms（实测 ${s.p99}ms）`).toBeLessThanOrEqual(STREAM_ZONE.p99);
  const budget = s.frames * STREAM_ZONE.readsPerFrame + STREAM_ZONE.readAllowance;
  expect(s.readTotal, `${label}: 流式期间布局读取次数应 ≤ 帧数×${STREAM_ZONE.readsPerFrame}+${STREAM_ZONE.readAllowance}=${budget}（实测 ${s.readTotal}，分项 ${fmt(s.reads)}，帧数 ${s.frames}）`).toBeLessThanOrEqual(budget);
}

test('T03 [行为3/5] 流式长回复期间帧间隔与布局读取受限，正文完整、停止键可见、正常收尾', async ({ page }) => {
  test.setTimeout(120_000);
  const srv = await startIsolatedServer({ tag: 'r388-t03', enableFakeCloudflared: false });
  try {
    await installReadProbe(page);
    const ws = srv.createWorkspace('ws-t03');
    await startHeavyStream(page, srv, ws, 'R388_T03_流式长回复');
    await expect(stopBtn(page), '流式期间停止键应可见').toBeVisible({ timeout: 8_000 });

    await startLag(page);
    await page.waitForTimeout(2600);
    const s = await stopLag(page);
    assertStreamSmooth(s, 'T03');
    expect(await stopBtn(page).count(), '采样窗口内回复应仍在流式中（停止键仍在）').toBeGreaterThan(0);

    const list = messageList(page).first();
    await expect(list).toContainText('R388_HEAVY_STREAM_DONE_MARK', { timeout: 40_000 });
    await expect(stopBtn(page)).toHaveCount(0, { timeout: 15_000 });
    const txt = await list.innerText();
    expect(txt, '最终正文应包含开头小节内容（不丢字）').toContain('小节 1');
    expect(txt, '最终正文应包含末尾小节内容（不丢字）').toContain('小节 300');
    await expect(list).toContainText('R388_HEAVY_STREAM_DONE_MARK');
  } finally {
    await srv.stop();
  }
});

test('T04 [行为4/6] 流式期间点设置与会话监控面板条目响应及时，面板可打开', async ({ page }) => {
  test.setTimeout(120_000);
  const srv = await startIsolatedServer({ tag: 'r388-t04', enableFakeCloudflared: false });
  try {
    await installReadProbe(page);
    const ws = srv.createWorkspace('ws-t04');
    await startHeavyStream(page, srv, ws, 'R388_T04_流式点击响应');
    await expect(stopBtn(page), '流式期间停止键应可见').toBeVisible({ timeout: 8_000 });

    // 1) 流式期间点「设置」
    await startLag(page);
    const settingsRes = await page.evaluate(async () => {
      const btn = [...document.querySelectorAll('[data-testid="sidebar-footer"] button')].find((b) => /设置/.test(b.textContent || ''));
      if (!btn) return { err: 'no settings btn' };
      const t0 = performance.now();
      btn.click();
      await new Promise((resolve, reject) => {
        const tEnd = performance.now() + 4000;
        const check = () => {
          const p = document.querySelector('[data-testid="settings-modal-panel"]');
          if (p && p.getBoundingClientRect().width > 0) resolve();
          else if (performance.now() > tEnd) reject(new Error('settings panel not visible within 4s'));
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      });
      return { dt: Math.round(performance.now() - t0) };
    });
    await page.evaluate(() => {
      const p = document.querySelector('[data-testid="settings-modal-panel"]');
      const close = p && p.querySelector('[data-testid="settings-close-btn"]');
      if (close) close.click(); else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await page.waitForTimeout(300);

    // 2) 流式期间点「会话监控」胶囊打开抽屉，再点其中的任务条目测两帧内界面响应的耗时
    const monitorRes = await page.evaluate(async () => {
      const btn = [...document.querySelectorAll('[data-cgui="composer"] button')].find((b) => /会话监控/.test(b.textContent || ''));
      if (!btn) return { err: 'no monitor capsule' };
      const t0 = performance.now();
      btn.click();
      await new Promise((resolve, reject) => {
        const tEnd = performance.now() + 4000;
        const check = () => {
          const p = document.querySelector('[data-testid="session-monitor-drawer"]');
          if (p && p.getBoundingClientRect().height > 0) resolve();
          else if (performance.now() > tEnd) reject(new Error('monitor drawer not visible within 4s'));
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      });
      const openDt = Math.round(performance.now() - t0);
      const drawer = document.querySelector('[data-testid="session-monitor-drawer"]');
      const row = drawer && drawer.querySelector('[data-testid^="monitor-subagent"], [data-testid="monitor-bgtask-row"]');
      if (!row) return { openDt, rowClick: null, err: 'no monitor row' };
      const t1 = performance.now();
      row.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { openDt, rowClick: Math.round(performance.now() - t1) };
    });
    await page.waitForTimeout(400);
    const s = await stopLag(page);
    console.log('[T04]', fmt({ settingsRes, monitorRes, s }));
    expect(settingsRes.err, `设置按钮应存在并打开设置面板: ${fmt(settingsRes)}`).toBeUndefined();
    expect(settingsRes.dt, `流式期间点击设置到面板可见应 ≤ 150ms（实测 ${settingsRes.dt}ms）`).toBeLessThanOrEqual(150);
    expect(monitorRes.err, `会话监控胶囊与任务条目应存在: ${fmt(monitorRes)}`).toBeUndefined();
    expect(monitorRes.openDt, `流式期间打开会话监控面板应 ≤ 150ms（实测 ${monitorRes.openDt}ms）`).toBeLessThanOrEqual(150);
    expect(monitorRes.rowClick, `流式期间点击会话监控任务条目后两帧内响应应 ≤ 80ms（实测 ${monitorRes.rowClick}ms）`).toBeLessThanOrEqual(80);
    expect(s.med, `流式点击采样窗口内帧间隔中位数应 ≤ ${STREAM_ZONE.med}ms（实测 ${s.med}ms）`).toBeLessThanOrEqual(STREAM_ZONE.med);
    expect(s.p90, `流式点击采样窗口内帧间隔 P90 应 ≤ ${STREAM_ZONE.p90}ms（实测 ${s.p90}ms）`).toBeLessThanOrEqual(STREAM_ZONE.p90);
  } finally {
    await srv.stop();
  }
});
