// r253-pure-decode-tps 黑盒验收（一）：流式 SSE turn_metrics、测速模式、OpenAI 兼容转换代理、隔离与并发（行为 1–11、23–24，共 13 条）。
// 严禁导入任何 server/ 或 client/ 内部模块，只经公开 HTTP/SSE、假 OpenAI 上游、假 claude CLI 与浏览器 DOM 观测。
import { test, expect } from '@playwright/test';
import { seedSession, uniqueTag, uuidV4 } from './helpers/fixtures.mjs';
import {
  sleep, getMessages, startChat, queueChat, readChatStream, runChatTurn,
  expectTurnMetricsShape, expectNoPrivateFields,
  startMockOpenAIUpstream, oaSseChunk, withIsolatedOpenAIProvider,
  openApp, openSessionInUI, readUsageLineSnapshot,
} from './helpers/runtime.mjs';

function assertTurnMetricsAfterResultBeforeDone(events, label) {
  const summary = events.map((e) => (e?.subtype ? `${e.type}:${e.subtype}` : e?.type)).join(',');
  const idxResult = events.findIndex((e) => e && e.type === 'result');
  const idxMetrics = events.findIndex((e) => e && e.type === 'turn_metrics');
  const idxDone = events.findIndex((e) => e && e.type === 'done');
  expect(idxResult, `${label}: SSE 流应包含 result 事件（实际事件: [${summary}]）`).toBeGreaterThanOrEqual(0);
  expect(idxMetrics, `${label}: SSE 流应包含 turn_metrics 事件（实际事件: [${summary}]）`).toBeGreaterThan(idxResult);
  expect(idxDone, `${label}: SSE 流应包含 done 事件且晚于 turn_metrics（实际事件: [${summary}]）`).toBeGreaterThan(idxMetrics);
  const ev = events[idxMetrics];
  expect(Array.isArray(ev.assistantUuids), `${label}: assistantUuids 应为数组`).toBe(true);
  expect(ev.assistantUuids.length, `${label}: assistantUuids 应至少包含 1 个助手 UUID`).toBeGreaterThanOrEqual(1);
  expect(new Set(ev.assistantUuids).size, `${label}: assistantUuids 应已去重`).toBe(ev.assistantUuids.length);
  return ev;
}

test('T01 单步纯流式解码测速：剥离 TTFT，返回 mode=stream 与纯解码速率', async () => {
  const ctx = seedSession(uniqueTag('t01'));
  // 1500ms TTFT + 1000ms 纯解码吐 100 tok -> 纯解码 ~100 tok/s，全请求仅 ~40 tok/s
  const { events } = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: '[[r253:single-stream]] T01 单步纯流式测试',
  });
  const ev = assertTurnMetricsAfterResultBeforeDone(events, 'T01');
  const tm = ev.turnMetrics;
  expectTurnMetricsShape(tm, 'T01.turnMetrics');
  expect(tm.mode, 'T01: 应为 stream 模式').toBe('stream');
  expect(tm.stepCount, 'T01: 单步调用 stepCount 应为 1').toBe(1);
  expect(tm.bufferedCount, 'T01: 不应命中缓冲突吐').toBe(0);
  expect(tm.outputTokens, 'T01: outputTokens 应为 100').toBe(100);
  expect(tm.ttftMs, `T01: ttftMs 应约 1500ms（实际 ${tm.ttftMs}）`).toBeGreaterThanOrEqual(1100);
  expect(tm.ttftMs, `T01: ttftMs 应约 1500ms（实际 ${tm.ttftMs}）`).toBeLessThanOrEqual(2300);
  expect(tm.streamingMs, `T01: streamingMs 应约 1000ms（实际 ${tm.streamingMs}）`).toBeGreaterThanOrEqual(650);
  expect(tm.streamingMs, `T01: streamingMs 应约 1000ms（实际 ${tm.streamingMs}）`).toBeLessThanOrEqual(1600);
  expect(tm.tps, `T01: 纯解码 tps 应显著高于全请求 40 tok/s（实际 ${tm.tps}）`).toBeGreaterThan(60);
  expect(tm.tps, `T01: 纯解码 tps 应在合理范围内（实际 ${tm.tps}）`).toBeLessThan(165);
  const expectedTps = Number((tm.outputTokens / (tm.streamingMs / 1000)).toFixed(1));
  expect(Math.abs(tm.tps - expectedTps), `T01: tps(${tm.tps}) 应与 outputTokens/streamingMs(${expectedTps}) 一致`).toBeLessThanOrEqual(0.5);
});

test('T02 思考与工具入参同口径计入解码：从首个内容增量（thinking）起算，不因只算正文虚高', async () => {
  const ctx = seedSession(uniqueTag('t02'));
  // 800ms TTFT + 800ms thinking + 400ms text = 1200ms 纯解码吐 120 tok (~100 tok/s；若只算正文 400ms 会虚高到 ~300 tok/s)
  const { events } = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: '[[r253:thinking-then-text]] T02 思考与正文同口径测试',
  });
  const ev = assertTurnMetricsAfterResultBeforeDone(events, 'T02');
  const tm = ev.turnMetrics;
  expectTurnMetricsShape(tm, 'T02.turnMetrics');
  expect(tm.mode).toBe('stream');
  expect(tm.outputTokens).toBe(120);
  expect(tm.ttftMs, `T02: ttftMs 应以首个 thinking 增量起算约 800ms（实际 ${tm.ttftMs}）`).toBeGreaterThanOrEqual(500);
  expect(tm.ttftMs, `T02: ttftMs 不应延迟到正文开始（实际 ${tm.ttftMs}）`).toBeLessThanOrEqual(1300);
  expect(tm.streamingMs, `T02: streamingMs 应覆盖思考+正文约 1200ms（实际 ${tm.streamingMs}）`).toBeGreaterThanOrEqual(850);
  expect(tm.streamingMs, `T02: streamingMs 上界（实际 ${tm.streamingMs}）`).toBeLessThanOrEqual(1900);
  expect(tm.tps, `T02: 速率不应虚高到 ~300 tok/s（实际 ${tm.tps}）`).toBeLessThan(165);
  expect(tm.tps, `T02: 速率应符合 ~100 tok/s（实际 ${tm.tps}）`).toBeGreaterThan(60);
});

test('T03 多步工具调用剥离工具与审批耗时：8s/2.5s 工具等待完全剥离，整轮耗时包含端到端时间', async () => {
  const ctx = seedSession(uniqueTag('t03'));
  // 步1: 300ms TTFT + 700ms 吐 50 tok -> 2500ms 工具等待 -> 步2: 300ms TTFT + 1300ms 吐 200 tok
  // 纯解码 2000ms 吐 250 tok (~125 tok/s)，全回合 ~5100ms (~49 tok/s)
  const { events } = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: '[[r253:tool-multi-step]] T03 多步工具调用剥离耗时',
  });
  const ev = assertTurnMetricsAfterResultBeforeDone(events, 'T03');
  const tm = ev.turnMetrics;
  expectTurnMetricsShape(tm, 'T03.turnMetrics');
  expect(tm.mode).toBe('stream');
  expect(tm.stepCount, 'T03: 两步工具调用 stepCount 应为 2').toBe(2);
  expect(tm.outputTokens, 'T03: 两步输出总和应为 250').toBe(250);
  expect(tm.streamingMs, `T03: 累计纯解码约 2000ms（实际 ${tm.streamingMs}）`).toBeGreaterThanOrEqual(1400);
  expect(tm.streamingMs, `T03: 累计纯解码不应包含 2500ms 工具等待（实际 ${tm.streamingMs}）`).toBeLessThanOrEqual(2800);
  expect(tm.turnDurationMs, `T03: 整轮端到端耗时应包含工具等待 >= 4200ms（实际 ${tm.turnDurationMs}）`).toBeGreaterThanOrEqual(4200);
  expect(tm.apiDurationMs, `T03: apiDurationMs(${tm.apiDurationMs}) 应显著小于 turnDurationMs(${tm.turnDurationMs})，剥离工具等待`).toBeLessThan(tm.turnDurationMs - 1800);
  expect(tm.tps, `T03: 剥离工具等待后纯解码速率应 > 80 tok/s（实际 ${tm.tps}）`).toBeGreaterThan(80);
  expect(tm.tps, `T03: 纯解码速率合理上界（实际 ${tm.tps}）`).toBeLessThan(190);
});

test('T04 多步混合分层加权：步 1 极短落入全请求、步 2 长流式，主速率不被步 1 prefill 拉低', async () => {
  const ctx = seedSession(uniqueTag('t04'));
  // 步1: 1400ms TTFT + 80ms 吐 10 tok（全请求）; 步2: 200ms TTFT + 1000ms 吐 200 tok（流式 ~200 tok/s）
  const { events } = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: '[[r253:mixed-tier]] T04 多步混合分层加权',
  });
  const ev = assertTurnMetricsAfterResultBeforeDone(events, 'T04');
  const tm = ev.turnMetrics;
  expectTurnMetricsShape(tm, 'T04.turnMetrics');
  expect(tm.mode, 'T04: 存在有效流式步时整体模式应为 stream').toBe('stream');
  expect(tm.stepCount, 'T04: 两步调用 stepCount 应为 2').toBe(2);
  expect(tm.outputTokens, 'T04: 分层加权仅用流式步分子 200 tok').toBe(200);
  expect(tm.tps, `T04: 主速率应贴近步 2 流式速率 ~200 tok/s，不被步 1 prefill 拉低（实际 ${tm.tps}）`).toBeGreaterThan(130);
  expect(tm.tps, `T04: 主速率合理上界（实际 ${tm.tps}）`).toBeLessThan(310);
});

test('T05 极短回复自动回落全请求模式：不按短解码窗口虚高，页面悬停注明全请求', async ({ page }) => {
  const ctx = seedSession(uniqueTag('t05'));
  // 900ms TTFT + 120ms 解码 5 tok -> 全请求 ~4.9 tok/s（若按纯解码会虚高到 ~41.7 tok/s）
  const { events } = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: '[[r253:short-whole]] T05 极短回复回落全请求',
  });
  const ev = assertTurnMetricsAfterResultBeforeDone(events, 'T05');
  const tm = ev.turnMetrics;
  expectTurnMetricsShape(tm, 'T05.turnMetrics');
  expect(tm.mode, 'T05: 极短回复应回落 whole 模式').toBe('whole');
  expect(tm.streamingMs, 'T05: whole 模式下 streamingMs 应为 null').toBeNull();
  expect(tm.bufferedCount, 'T05: 非缓冲突吐，bufferedCount 应为 0').toBe(0);
  expect(tm.outputTokens, 'T05: outputTokens 应为 5').toBe(5);
  expect(tm.tps, `T05: 应按全请求口径约 4.9 tok/s，而非虚高 41.7（实际 ${tm.tps}）`).toBeGreaterThan(2.5);
  expect(tm.tps, `T05: 不得虚高（实际 ${tm.tps}）`).toBeLessThan(12);

  await openApp(page);
  await openSessionInUI(page, ctx, 'R253-T05');
  const snap = await readUsageLineSnapshot(page, -1);
  expect(snap, 'T05: 页面应渲染最后一条回合用量行').toBeTruthy();
  expect(snap.badgeTitle, `T05: 速率徽章悬停应显示全请求模式（实际 ${snap.badgeTitle}）`).toContain('全请求');
});

test('T06 假流式/缓冲突吐检测与回落：等 3.5s 后 120ms 突吐 600 tok 回落全请求，悬停注明缓冲突吐', async ({ page }) => {
  const ctx = seedSession(uniqueTag('t06'));
  // streamingMs ~120ms (<1500), 120/3620 = 3.3% (<6%), outputTokens = 600 (>=500)
  // 回落全请求 ~165 tok/s（而非突吐 5000 tok/s）
  const { events } = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: '[[r253:buffered-burst]] T06 缓冲突吐回落测试',
  });
  const ev = assertTurnMetricsAfterResultBeforeDone(events, 'T06');
  const tm = ev.turnMetrics;
  expectTurnMetricsShape(tm, 'T06.turnMetrics');
  expect(tm.mode, 'T06: 命中缓冲突吐应回落 whole 模式').toBe('whole');
  expect(tm.bufferedCount, 'T06: bufferedCount 应为 1').toBe(1);
  expect(tm.streamingMs, 'T06: whole 模式下 streamingMs 应为 null').toBeNull();
  expect(tm.outputTokens, 'T06: outputTokens 应为 600').toBe(600);
  expect(tm.tps, `T06: 回落全请求后 tps 应约 165 tok/s（实际 ${tm.tps}）`).toBeGreaterThan(100);
  expect(tm.tps, `T06: 绝不应是突吐虚高 5000 tok/s（实际 ${tm.tps}）`).toBeLessThan(260);

  await openApp(page);
  await openSessionInUI(page, ctx, 'R253-T06');
  const snap = await readUsageLineSnapshot(page, -1);
  expect(snap, 'T06: 页面应渲染用量行').toBeTruthy();
  expect(snap.badgeTitle, `T06: 悬停应注明缓冲突吐回落（实际 ${snap.badgeTitle}）`).toMatch(/缓冲突吐/);
  expect(snap.lineTitle, `T06: 用量行容器悬停应注明缓冲突吐回落（实际 ${snap.lineTitle}）`).toMatch(/缓冲突吐/);
});

test('T07 正常高速真流式不被误杀：1s TTFT + 1.6s 均匀流式吐 600 tok 保持 mode=stream', async () => {
  const ctx = seedSession(uniqueTag('t07'));
  const { events } = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: '[[r253:fast-true-stream]] T07 正常高速真流式',
  });
  const ev = assertTurnMetricsAfterResultBeforeDone(events, 'T07');
  const tm = ev.turnMetrics;
  expectTurnMetricsShape(tm, 'T07.turnMetrics');
  expect(tm.mode, 'T07: 正常高速真流式不应被误判回落').toBe('stream');
  expect(tm.bufferedCount, 'T07: bufferedCount 应为 0').toBe(0);
  expect(tm.outputTokens, 'T07: outputTokens 应为 600').toBe(600);
  expect(tm.tps, `T07: 高速真流式应约 375 tok/s（实际 ${tm.tps}）`).toBeGreaterThan(240);
  expect(tm.tps, `T07: 高速真流式合理上界（实际 ${tm.tps}）`).toBeLessThan(560);
});

test('T08 OpenAI 兼容协议惰性流首字延迟准确：经进程内转换代理等待 1.5s 首字后流式输出 100 tok', async () => {
  const MODEL = 'r253-oa-model';
  const upstream = await startMockOpenAIUpstream(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' });
    // 惰性流：等待 1500ms 才推第一个内容 chunk，再在 1000ms 内均匀推 5 个 chunk 共 100 tok
    await sleep(1500);
    res.write(oaSseChunk(MODEL, { role: 'assistant', content: 'R253-OA-LAZY 段1。' }));
    for (let i = 2; i <= 5; i += 1) {
      await sleep(250);
      res.write(oaSseChunk(MODEL, { content: `段${i}。` }));
    }
    res.write(oaSseChunk(MODEL, {}, 'stop', { usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } }));
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    await withIsolatedOpenAIProvider({ upstreamBaseURL: upstream.baseURL, model: MODEL }, async () => {
      const ctx = seedSession(uniqueTag('t08'));
      const { events } = await runChatTurn({
        sessionId: ctx.sid,
        cwd: ctx.cwd,
        model: MODEL,
        prompt: '[[r253:openai-lazy]] T08 OpenAI 惰性流测试',
      });

      expect(upstream.requests.length, `T08: 假 OpenAI 上游应收到至少 1 次转发请求（SSE 事件: ${JSON.stringify(events.slice(-4))}）`).toBeGreaterThanOrEqual(1);
      const ev = assertTurnMetricsAfterResultBeforeDone(events, 'T08');
      const tm = ev.turnMetrics;
      expectTurnMetricsShape(tm, 'T08.turnMetrics');
      expect(tm.mode, 'T08: 应为 stream 模式').toBe('stream');
      expect(tm.outputTokens, 'T08: outputTokens 应为 100').toBe(100);
      expect(tm.ttftMs, `T08: 惰性流 ttftMs 应约 1500ms 且绝不归零（实际 ${tm.ttftMs}）`).toBeGreaterThanOrEqual(1050);
      expect(tm.ttftMs, `T08: ttftMs 合理上界（实际 ${tm.ttftMs}）`).toBeLessThanOrEqual(2400);
      expect(tm.streamingMs, `T08: streamingMs 应约 1000ms（实际 ${tm.streamingMs}）`).toBeGreaterThanOrEqual(650);
      expect(tm.tps, `T08: 纯解码速率应约 100 tok/s（实际 ${tm.tps}）`).toBeGreaterThan(60);
      expect(tm.tps, `T08: 纯解码速率合理上界（实际 ${tm.tps}）`).toBeLessThan(165);
    });
  } finally {
    await upstream.close();
  }
});

test('T09 OpenAI 兼容协议纯工具调用步解码时间准确：流式推工具入参 1.2s 不退化为 0ms', async () => {
  const MODEL = 'r253-oa-model';
  const argChunks = ['{"cmd":"echo ', 'r253-oa-', 'tool-stream', '-check","note":"', 'streaming tool args ', 'for 1200ms"}'];
  const upstream = await startMockOpenAIUpstream(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' });
    await sleep(500);
    res.write(oaSseChunk(MODEL, {
      role: 'assistant',
      tool_calls: [{ index: 0, id: 'call_r253_tool_1', type: 'function', function: { name: 'run_check', arguments: argChunks[0] } }],
    }));
    for (let i = 1; i < argChunks.length; i += 1) {
      await sleep(240);
      res.write(oaSseChunk(MODEL, {
        tool_calls: [{ index: 0, function: { arguments: argChunks[i] } }],
      }));
    }
    res.write(oaSseChunk(MODEL, {}, 'tool_calls', { usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } }));
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    await withIsolatedOpenAIProvider({ upstreamBaseURL: upstream.baseURL, model: MODEL }, async () => {
      const ctx = seedSession(uniqueTag('t09'));
      const { events } = await runChatTurn({
        sessionId: ctx.sid,
        cwd: ctx.cwd,
        model: MODEL,
        prompt: '[[r253:openai-tool]] T09 OpenAI 纯工具调用流式测试',
      });

      expect(upstream.requests.length, `T09: 假 OpenAI 上游应收到请求（SSE 事件: ${JSON.stringify(events.slice(-4))}）`).toBeGreaterThanOrEqual(1);
      const ev = assertTurnMetricsAfterResultBeforeDone(events, 'T09');
      const tm = ev.turnMetrics;
      expectTurnMetricsShape(tm, 'T09.turnMetrics');
      expect(tm.mode, 'T09: 纯工具调用流式推送应为 stream 模式').toBe('stream');
      expect(tm.outputTokens, 'T09: outputTokens 应为 100').toBe(100);
      expect(tm.streamingMs, `T09: 流式工具入参解码时长应约 1200ms，不退化为 0ms（实际 ${tm.streamingMs}）`).toBeGreaterThanOrEqual(750);
      expect(tm.streamingMs, `T09: streamingMs 合理上界（实际 ${tm.streamingMs}）`).toBeLessThanOrEqual(2000);
      expect(tm.tps, `T09: 纯解码速率应约 83.3 tok/s（实际 ${tm.tps}）`).toBeGreaterThan(50);
      expect(tm.tps, `T09: 速率合理上界（实际 ${tm.tps}）`).toBeLessThan(140);
    });
  } finally {
    await upstream.close();
  }
});

test('T10 非流式与多块拆条回复正确合并：mode=whole、ttftMs=null、stepCount=1、outputTokens 不翻倍', async () => {
  const ctx = seedSession(uniqueTag('t10'));
  const { events } = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: '[[r253:non-stream-split]] T10 非流式多块拆条',
  });
  const ev = assertTurnMetricsAfterResultBeforeDone(events, 'T10');
  const tm = ev.turnMetrics;
  expectTurnMetricsShape(tm, 'T10.turnMetrics');
  expect(tm.mode, 'T10: 非流式应为 whole 模式').toBe('whole');
  expect(tm.ttftMs, 'T10: 无流式首字锚点时 ttftMs 应为 null').toBeNull();
  expect(tm.streamingMs, 'T10: whole 模式 streamingMs 应为 null').toBeNull();
  expect(tm.stepCount, 'T10: 同 message.id 多块拆条应合并为 stepCount=1').toBe(1);
  expect(tm.outputTokens, 'T10: 同 message.id 的 thinking(40)+text(100) 不翻倍，应为 100').toBe(100);
  expect(tm.tps, `T10: 速率约 100/1.2 = 83.3 tok/s（实际 ${tm.tps}）`).toBeGreaterThan(45);
  expect(tm.tps, `T10: 速率合理上界（实际 ${tm.tps}）`).toBeLessThan(135);
});

test('T11 子代理事件与重试半截步严格隔离：主回合指标不受子代理输出和失败半截步干扰', async () => {
  // (a) 子代理大量输出穿插
  const ctxA = seedSession(uniqueTag('t11a'));
  const resA = await runChatTurn({
    sessionId: ctxA.sid,
    cwd: ctxA.cwd,
    prompt: '[[r253:subagent-mix]] T11a 子代理事件穿插测试',
  });
  const evA = assertTurnMetricsAfterResultBeforeDone(resA.events, 'T11a');
  expectTurnMetricsShape(evA.turnMetrics, 'T11a.turnMetrics');
  expect(evA.turnMetrics.mode).toBe('stream');
  expect(evA.turnMetrics.stepCount, 'T11a: 子代理步不计入主回合 stepCount').toBe(1);
  expect(evA.turnMetrics.outputTokens, 'T11a: 主回合 outputTokens 应仅为 100，不含子代理 5000 tok').toBe(100);
  expect(evA.turnMetrics.tps, `T11a: 速率应约 100 tok/s（实际 ${evA.turnMetrics.tps}）`).toBeGreaterThan(60);
  expect(evA.turnMetrics.tps, `T11a: 速率不应被子代理拉高（实际 ${evA.turnMetrics.tps}）`).toBeLessThan(165);

  // (b) 失败重试半截步丢弃
  const ctxB = seedSession(uniqueTag('t11b'));
  const resB = await runChatTurn({
    sessionId: ctxB.sid,
    cwd: ctxB.cwd,
    prompt: '[[r253:retry-discard]] T11b 失败重试半截步隔离测试',
  });
  const evB = assertTurnMetricsAfterResultBeforeDone(resB.events, 'T11b');
  expectTurnMetricsShape(evB.turnMetrics, 'T11b.turnMetrics');
  expect(evB.turnMetrics.mode).toBe('stream');
  expect(evB.turnMetrics.stepCount, 'T11b: 失败半截步应被丢弃，stepCount=1').toBe(1);
  expect(evB.turnMetrics.outputTokens, 'T11b: outputTokens 应为 100').toBe(100);
  expect(evB.turnMetrics.ttftMs, `T11b: ttftMs 应仅反映成功步 ~400ms，不含失败步 1500ms（实际 ${evB.turnMetrics.ttftMs}）`).toBeLessThan(1100);
  expect(evB.turnMetrics.tps, `T11b: 速率应约 100 tok/s（实际 ${evB.turnMetrics.tps}）`).toBeGreaterThan(60);
  expect(evB.turnMetrics.tps, `T11b: 速率合理上界（实际 ${evB.turnMetrics.tps}）`).toBeLessThan(165);
});

test('T23 固定消息 ID 快速连发不互相覆盖：间隔 <1s 同 message.id 不同记录 UUID 各自命中真实指标', async () => {
  const ctx = seedSession(uniqueTag('t23'), { includeDuration: true, durationMs: 1000 });
  const fixedId = 'msg_r253_fixed_collision_id';

  // 第 1 轮：1000ms 吐 60 tok (~60 tok/s)
  const r1 = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: `[[r253:custom:200:1000:60:${fixedId}]] T23 第一轮`,
  });
  expect(r1.lastTurnMetrics?.turnMetrics?.outputTokens, 'T23 第 1 轮实时 outputTokens 应为 60').toBe(60);

  // 间隔 < 1000ms 立刻发起第 2 轮：相同 fixedId，1000ms 吐 240 tok (~240 tok/s)
  const r2 = await runChatTurn({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: `[[r253:custom:200:1000:240:${fixedId}]] T23 第二轮`,
  });
  expect(r2.lastTurnMetrics?.turnMetrics?.outputTokens, 'T23 第 2 轮实时 outputTokens 应为 240').toBe(240);

  const hist = await getMessages(ctx.sid, ctx.hash);
  expect(hist.status, `T23: 读历史应返回 200: ${hist.text.slice(0, 200)}`).toBe(200);
  expectNoPrivateFields(hist.json?.messages, 'T23');
  const turns = (hist.json?.messages || []).filter((m) => m.type === 'turn');
  expect(turns.length, 'T23: 应有 3 个回合（种子 + 两轮快发）').toBe(3);
  const t1 = turns[1].turnMetrics;
  const t2 = turns[2].turnMetrics;
  expectTurnMetricsShape(t1, 'T23.turn1');
  expectTurnMetricsShape(t2, 'T23.turn2');
  expect(t1.outputTokens, 'T23: 回合 1 读盘 outputTokens 应保持 60，不被回合 2 覆盖').toBe(60);
  expect(t2.outputTokens, 'T23: 回合 2 读盘 outputTokens 应为 240，不被回合 1 覆盖').toBe(240);
  expect(t1.tps, `T23: 回合 1 速率约 60 tok/s（实际 ${t1.tps}）`).toBeLessThan(110);
  expect(t2.tps, `T23: 回合 2 速率约 240 tok/s（实际 ${t2.tps}）`).toBeGreaterThan(150);
});

test('T24 排队新回合不与上一回合串混：两轮各自产出独立 turn_metrics，不串步数/token/耗时', async () => {
  const ctx = seedSession(uniqueTag('t24'));
  const chatRes = await startChat({
    sessionId: ctx.sid,
    cwd: ctx.cwd,
    prompt: '[[r253:custom:200:1200:80]] T24 首发轮',
    keepAlive: true,
    extra: { promptSuggestions: 'auto' },
  });
  expect(chatRes.status, `T24: 首发 /api/chat 应 200: ${chatRes.text.slice(0, 200)}`).toBe(200);

  let queued = false;
  let queueStatus = null;
  const events = await readChatStream(chatRes.json.pid, {
    timeoutMs: 30_000,
    expectedDoneCount: 2,
    waitAfterDoneMs: 800,
    onEvent(ev) {
      if (!queued && (ev.type === 'stream_event' || (ev.type === 'system' && ev.subtype === 'init'))) {
        queued = true;
        void queueChat({
          sessionId: ctx.sid,
          uuid: uuidV4(),
          content: '[[r253:custom:200:1000:200]] T24 排队新回合',
        }).then((r) => { queueStatus = r.status; });
      }
    },
  });

  expect(queueStatus, 'T24: POST /api/chat/queue 应返回 200').toBe(200);
  const tmList = events.filter((e) => e && e.type === 'turn_metrics');
  expect(tmList.length, `T24: 两轮应产出至少 2 条独立 turn_metrics（实际 ${tmList.length}）`).toBeGreaterThanOrEqual(2);
  const first = tmList[0].turnMetrics;
  const second = tmList[tmList.length - 1].turnMetrics;
  expectTurnMetricsShape(first, 'T24.round1');
  expectTurnMetricsShape(second, 'T24.round2');
  expect(first.outputTokens, 'T24: 第一轮 outputTokens 应为 80').toBe(80);
  expect(first.stepCount, 'T24: 第一轮 stepCount 应为 1').toBe(1);
  expect(second.outputTokens, 'T24: 第二轮 outputTokens 应为 200，不得累加第一轮成 280').toBe(200);
  expect(second.stepCount, 'T24: 第二轮 stepCount 应为 1，不得累加第一轮成 2').toBe(1);
  expect(second.turnDurationMs, `T24: 第二轮 turnDurationMs(${second.turnDurationMs}) 不得累加第一轮耗时`).toBeLessThan(2400);

  const hist = await getMessages(ctx.sid, ctx.hash);
  expect(hist.status).toBe(200);
  const turns = (hist.json?.messages || []).filter((m) => m.type === 'turn');
  expect(turns.length, 'T24: 读盘应有 3 个回合（种子 + 2 轮）').toBe(3);
  expect(turns[1].turnMetrics?.outputTokens, 'T24: 读盘第一轮 outputTokens=80').toBe(80);
  expect(turns[2].turnMetrics?.outputTokens, 'T24: 读盘第二轮 outputTokens=200').toBe(200);
});
