// r253-pure-decode-tps 黑盒验收（三）：浏览器真实 UI 展示契约（R251-2 刷新一致性、老会话无感降级、悬停 3+1 行与无速率回退、流式状态行实时刷新与多步剥离，行为 12、13、17、25，共 4 条）。
// 严禁导入任何 server/ 或 client/ 内部模块，只通过真实浏览器页面 DOM / title / 公开 API 观测。
import { test, expect } from '@playwright/test';
import {
  seedSession, createWorkspace, transcriptPath, baseRecFields, writeJsonl,
  uniqueTag, uuidV4, DEFAULT_MODEL,
} from './helpers/fixtures.mjs';
import {
  getMessages, runChatTurn, expectTurnMetricsShape, expectNoPrivateFields,
  openApp, reloadApp, openSessionInUI, sendUiMessage, stopBtn, liveTokRate, readUsageLineSnapshot,
} from './helpers/runtime.mjs';

test('T12 实时流结束与刷新读盘完全一致（R251-2）：多步工具 + 收尾窗续跑全部 9 字段、行内速率与悬停明细零跳变', async ({ page }) => {
  const ctx = seedSession(uniqueTag('t12'));
  await openApp(page, { captureSse: true });
  await openSessionInUI(page, ctx);

  await sendUiMessage(page, '[[r253:multi-result-settle]] T12 多步工具加续跑一致测试');
  await expect(page.locator('[data-cgui="message-list"]').first(), 'T12: 应显示第二段续跑文本').toContainText('R253-T12-P2', { timeout: 35_000 });
  await expect(stopBtn(page), 'T12: 回合应完全结束').toHaveCount(0, { timeout: 25_000 });
  await page.waitForTimeout(500);

  const liveSseMetrics = await page.evaluate(() => {
    const arr = (window.__r253SseEvents || []).filter((e) => e && e.type === 'turn_metrics');
    return arr.length ? arr[arr.length - 1] : null;
  });
  expect(liveSseMetrics, 'T12: 实时流结束前应收到 turn_metrics SSE 事件').toBeTruthy();
  expectTurnMetricsShape(liveSseMetrics.turnMetrics, 'T12.liveSse');

  const liveUi = await readUsageLineSnapshot(page, -1);
  expect(liveUi, 'T12: 实时结束时页面应有用量行').toBeTruthy();
  expect(liveUi.badgeText, `T12: 实时行内速率应为 XX.X tok/s 或整数 tok/s（实际 ${liveUi.badgeText}）`).toMatch(/^\d+(?:\.\d)? tok\/s$/);
  expect(liveUi.badgeTitle, 'T12: 实时徽章悬停应包含流式解码明细').toContain('流式解码');

  // 刷新页面重新拉取历史
  await reloadApp(page);
  await openSessionInUI(page, ctx, 'R253-T12-P2');
  await page.waitForTimeout(400);

  const hist = await getMessages(ctx.sid, ctx.hash);
  expect(hist.status).toBe(200);
  expectNoPrivateFields(hist.json?.messages, 'T12');
  const turns = (hist.json?.messages || []).filter((m) => m.type === 'turn');
  const histTm = turns[turns.length - 1]?.turnMetrics;
  expectTurnMetricsShape(histTm, 'T12.history');
  expect(histTm, 'T12: 刷新读盘的全部 9 个指标字段应与实时 SSE 完全一致').toEqual(liveSseMetrics.turnMetrics);

  const reloadUi = await readUsageLineSnapshot(page, -1);
  expect(reloadUi, 'T12: 刷新后页面应有用量行').toBeTruthy();
  expect(reloadUi.badgeText, 'T12: 刷新前后行内 tok/s 必须完全一致，无跳变').toBe(liveUi.badgeText);
  expect(reloadUi.badgeTitle, 'T12: 刷新前后速率徽章悬停明细必须完全一致').toBe(liveUi.badgeTitle);
  expect(reloadUi.lineTitle, 'T12: 刷新前后用量行容器悬停明细必须完全一致').toBe(liveUi.lineTitle);
});

test('T13 历史老会话无旁路记录无感降级：按整轮口径展示 tok/s 与 3+1 悬停明细，无虚假 TTFT', async ({ page }) => {
  // 无旁路文件，仅磁盘老会话：output_tokens=200, durationMs=4000 -> 整轮 50.0 tok/s
  const ctx = seedSession(uniqueTag('t13'), {
    reply: 'R253-T13-LEGACY 老会话回复',
    usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500 },
    durationMs: 4000,
    includeDuration: true,
  });

  const hist = await getMessages(ctx.sid, ctx.hash);
  expect(hist.status, 'T13: 老会话历史接口应返回 200').toBe(200);
  expectNoPrivateFields(hist.json?.messages, 'T13');
  const turn = (hist.json?.messages || []).find((m) => m.type === 'turn');
  expect(turn, 'T13: 应存在历史回合').toBeTruthy();
  expect(turn.turnMetrics, 'T13: 老会话无旁路记录不应包含 turnMetrics').toBeUndefined();
  expect(turn.durationMs, 'T13: 老会话应保留 durationMs=4000').toBe(4000);

  await openApp(page);
  await openSessionInUI(page, ctx, 'R253-T13-LEGACY');
  const snap = await readUsageLineSnapshot(page, 0);
  expect(snap, 'T13: 老会话应渲染用量行').toBeTruthy();
  expect(snap.badgeText, `T13: 老会话应按整轮口径显示 50.0 tok/s（实际 ${snap.badgeText}）`).toBe('50.0 tok/s');

  const lines = snap.lineTitle.split('\n').filter((l) => l.trim().length > 0);
  expect(lines.length, `T13: 用量行 title 应保留 3 行缓存文案并追加第 4 行速率明细（实际 ${lines.length} 行:\n${snap.lineTitle}）`).toBeGreaterThanOrEqual(4);
  expect(snap.lineTitle, 'T13: 应保留既有缓存命中率文案').toContain('整轮命中率');
  expect(snap.lineTitle, 'T13: 应包含历史整轮口径说明').toMatch(/历史整轮|整轮/);
  expect(snap.badgeTitle, 'T13: 徽章悬停应包含 50.0 tok/s 与历史整轮说明').toContain('50.0 tok/s');
  expect(snap.badgeTitle, 'T13: 无旁路老会话不得捏造带毫秒/秒数的虚假 TTFT').not.toMatch(/首字延迟\s*\d+(?:\.\d+)?\s*(?:ms|s)/i);
  expect(snap.lineText, 'T13: 行内不应出现 NaN 或 Infinity').not.toMatch(/NaN|Infinity/);
});

test('T17 用量行悬停同时保留缓存与速率明细及无速率回退：3+1 行结构、行内无缓存文案、0 输出/<50ms 回退', async ({ page }) => {
  // (a) 有效纯流式回合
  const ctxValid = seedSession(uniqueTag('t17a'));
  await runChatTurn({
    sessionId: ctxValid.sid,
    cwd: ctxValid.cwd,
    prompt: '[[r253:custom:400:800:120]] T17a 有效流式回合',
  });

  await openApp(page);
  await openSessionInUI(page, ctxValid, 'R253-CUSTOM-120');
  const validSnap = await readUsageLineSnapshot(page, -1);
  expect(validSnap, 'T17a: 应渲染用量行').toBeTruthy();
  expect(validSnap.lineText, 'T17a: 行内不应新增缓存明细文案').not.toMatch(/缓存命中|本轮累计读取|整轮命中率/);
  expect(validSnap.badgeText, `T17a: 行内速率徽章应符合格式（实际 ${validSnap.badgeText}）`).toMatch(/^\d+(?:\.\d)? tok\/s$/);

  const titleLines = validSnap.lineTitle.split('\n').filter((l) => l.trim().length > 0);
  expect(titleLines.length, `T17a: 容器 title 应为原 3 行缓存明细 + 第 4 行速率明细（实际:\n${validSnap.lineTitle}）`).toBe(4);
  expect(titleLines.slice(0, 3).join('\n'), 'T17a: 前 3 行应保留缓存明细（含本轮累计读取与整轮命中率）').toContain('整轮命中率');
  expect(titleLines[3], `T17a: 第 4 行应包含速率值、流式解码与整轮耗时（实际 ${titleLines[3]}）`).toContain('tok/s');
  expect(titleLines[3], `T17a: 第 4 行应注明流式解码模式（实际 ${titleLines[3]}）`).toContain('流式解码');
  expect(validSnap.badgeTitle, `T17a: 速率徽章 title 应包含速率明细（实际 ${validSnap.badgeTitle}）`).toContain('流式解码');
  expect(validSnap.badgeTitle, `T17a: 速率徽章 title 应包含首字延迟（实际 ${validSnap.badgeTitle}）`).toMatch(/首字|TTFT/i);

  // (b) 有耗时但输出 token 为 0，以及有效耗时不足 50ms（30ms）的两个回合
  const wsB = createWorkspace(uniqueTag('t17b'));
  const sidB = uuidV4();
  const baseB = baseRecFields(wsB.cwd, sidB);
  const t0 = Date.now() - 20_000;
  const iso = (d) => new Date(t0 + d).toISOString();
  const u1 = uuidV4(); const a1 = uuidV4(); const d1 = uuidV4();
  const u2 = uuidV4(); const a2 = uuidV4(); const d2 = uuidV4();
  writeJsonl(transcriptPath(wsB, sidB), [
    { type: 'summary', summary: 'T17b 无速率回退测试', leafUuid: d2 },
    { ...baseB, parentUuid: null, type: 'user', isMeta: false, message: { role: 'user', content: '零输出回合提问' }, uuid: u1, timestamp: iso(0) },
    { ...baseB, parentUuid: u1, type: 'assistant', uuid: a1, timestamp: iso(500), message: { id: 'msg_t17b_0', type: 'message', role: 'assistant', model: DEFAULT_MODEL, content: [{ type: 'text', text: 'R253-T17B-ZERO' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 3000, cache_creation_input_tokens: 200 } } },
    { ...baseB, parentUuid: a1, type: 'system', subtype: 'turn_duration', durationMs: 2000, isMeta: false, uuid: d1, timestamp: iso(2000) },
    { ...baseB, parentUuid: d1, type: 'user', isMeta: false, message: { role: 'user', content: '极短耗时回合提问' }, uuid: u2, timestamp: iso(3000) },
    { ...baseB, parentUuid: u2, type: 'assistant', uuid: a2, timestamp: iso(3020), message: { id: 'msg_t17b_fast', type: 'message', role: 'assistant', model: DEFAULT_MODEL, content: [{ type: 'text', text: 'R253-T17B-SHORT30' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 3000, cache_creation_input_tokens: 200 } } },
    { ...baseB, parentUuid: a2, type: 'system', subtype: 'turn_duration', durationMs: 30, isMeta: false, uuid: d2, timestamp: iso(3030) },
  ]);

  await reloadApp(page);
  await openSessionInUI(page, { workspaceName: wsB.workspaceName, reply: 'R253-T17B-SHORT30' }, 'R253-T17B-SHORT30');
  const zeroSnap = await readUsageLineSnapshot(page, 0);
  const shortSnap = await readUsageLineSnapshot(page, 1);

  for (const [label, snap] of [['T17b 零输出', zeroSnap], ['T17b <50ms', shortSnap]]) {
    expect(snap, `${label}: 应渲染用量行`).toBeTruthy();
    expect(snap.lineText, `${label}: 不得显示 NaN/Infinity`).not.toMatch(/NaN|Infinity/);
    expect(snap.badgeText, `${label}: 无有效速率时徽章应显示 -- tok/s（实际 ${snap.badgeText}）`).toBe('-- tok/s');
    expect(snap.badgeTitle, `${label}: 无有效速率时徽章 title 应为「本轮未记录生成耗时」（实际 ${snap.badgeTitle}）`).toBe('本轮未记录生成耗时');
    const lns = snap.lineTitle.split('\n').filter((l) => l.trim().length > 0);
    expect(lns.length, `${label}: 无有效速率时用量行容器不追加第 4 行（实际 ${lns.length} 行:\n${snap.lineTitle}）`).toBeLessThanOrEqual(3);
    expect(snap.lineTitle, `${label}: 容器 title 不应包含 tok/s`).not.toContain('tok/s');
  }
});

test('T25 长单步流式状态行持续刷新与多步剥离：单步中 live-tok-rate 实时刷新，多步工具后不被工具耗时拉低', async ({ page }) => {
  // (a) 长单步流式刷新（持续 ~3.2s）
  const ctxA = seedSession(uniqueTag('t25a'));
  await openApp(page);
  await openSessionInUI(page, ctxA);

  await sendUiMessage(page, '[[r253:live-long]] T25a 长单步流式刷新');
  await expect(stopBtn(page), 'T25a: 应进入流式生成状态').toBeVisible({ timeout: 15_000 });

  const liveSamplesA = [];
  const deadlineA = Date.now() + 12_000;
  while (Date.now() < deadlineA) {
    const running = await stopBtn(page).isVisible().catch(() => false);
    if (!running && liveSamplesA.length > 0) break;
    if (await liveTokRate(page).first().isVisible().catch(() => false)) {
      const txt = ((await liveTokRate(page).first().textContent({ timeout: 500 }).catch(() => '')) || '').trim();
      if (txt) liveSamplesA.push({ t: Date.now(), txt });
    }
    if (!running && Date.now() - (deadlineA - 12_000) > 4000) break;
    await page.waitForTimeout(180);
  }
  await expect(stopBtn(page), 'T25a: 回合应正常结束').toHaveCount(0, { timeout: 20_000 });
  const validRatesA = liveSamplesA
    .map((s) => s.txt)
    .filter((t) => /^\d+(?:\.\d)? tok\/s$/.test(t));
  expect(validRatesA.length, `T25a: 长单步流式进行中应观测到有效 live-tok-rate 刷新（样本 ${JSON.stringify(liveSamplesA)}）`).toBeGreaterThanOrEqual(2);
  for (const r of validRatesA) expect(r).not.toMatch(/NaN|Infinity/);

  // (b) 多步工具调用：步 1(600ms 60tok) -> 3000ms 工具停顿 -> 步 2(2400ms 360tok, 纯解码 ~150 tok/s；含工具耗时会被拉低到 < 65 tok/s)
  const ctxB = seedSession(uniqueTag('t25b'));
  await reloadApp(page);
  await openSessionInUI(page, ctxB);

  await sendUiMessage(page, '[[r253:live-tool-strip]] T25b 多步工具流式剥离');
  await expect(stopBtn(page), 'T25b: 应进入流式状态').toBeVisible({ timeout: 15_000 });
  // 等到步 2 正文开始流出（说明 3000ms 工具等待已结束、步 2 正在进行中）
  await expect(page.locator('[data-cgui="message-list"]').first(), 'T25b: 步 2 正文应开始流出').toContainText('step2-02', { timeout: 20_000 });

  const step2Rates = [];
  const deadlineB = Date.now() + 8_000;
  while (Date.now() < deadlineB) {
    const running = await stopBtn(page).isVisible().catch(() => false);
    if (!running) break;
    if (await liveTokRate(page).first().isVisible().catch(() => false)) {
      const txt = ((await liveTokRate(page).first().textContent({ timeout: 500 }).catch(() => '')) || '').trim();
      const m = /^(\d+(?:\.\d)?) tok\/s$/.exec(txt);
      if (m) step2Rates.push(Number(m[1]));
    }
    await page.waitForTimeout(160);
  }
  await expect(stopBtn(page), 'T25b: 回合应正常结束').toHaveCount(0, { timeout: 20_000 });
  expect(step2Rates.length, `T25b: 步 2 流式期间应采样到 live-tok-rate 数值（实际 ${JSON.stringify(step2Rates)}）`).toBeGreaterThanOrEqual(1);
  const maxStep2 = Math.max(...step2Rates);
  expect(maxStep2, `T25b: 步 2 实时速率应剥离 3000ms 工具耗时（期望 >= 80 tok/s，实际 ${JSON.stringify(step2Rates)}）`).toBeGreaterThanOrEqual(80);
  expect(maxStep2, `T25b: 不应因单步重复累加而畸高（实际 ${JSON.stringify(step2Rates)}）`).toBeLessThan(600);

  // 回合结束后用量行平稳衔接
  const endSnap = await readUsageLineSnapshot(page, -1);
  expect(endSnap?.badgeText, `T25b: 结束后用量行速率应有效（实际 ${endSnap?.badgeText}）`).toMatch(/^\d+(?:\.\d)? tok\/s$/);
});
