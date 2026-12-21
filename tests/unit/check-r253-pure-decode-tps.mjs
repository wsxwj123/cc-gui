#!/usr/bin/env node
// R253 白盒单元测试：覆盖 proxy-timing.js、turn-metrics.js、turn-metrics-store.js、
// client/src/utils/tokenRate.js、前后端 isContentDeltaEvent 一致性与全部安全边界。
// Run: node tests/unit/check-r253-pure-decode-tps.mjs
import assert from 'node:assert/strict';
import {
  mkdtempSync, rmSync, statSync, lstatSync, writeFileSync, readFileSync,
  symlinkSync, readdirSync, utimesSync, mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  MAX_PROXY_TIMING_ENTRIES,
  PROXY_TIMING_TTL_MS,
  recordProxyTimingStart,
  updateProxyTimingFirstContent,
  finishProxyTiming,
  abortProxyTiming,
  claimProxyTiming,
  resetProxyTimingForTest,
  proxyTimingCountForTest,
} from '../../server/utils/proxy-timing.js';

import {
  isContentDeltaEvent as serverIsContentDeltaEvent,
  isBufferedTailFlush as serverIsBufferedTailFlush,
  resolveStepSpeed,
  aggregateTurnMetrics,
  TurnMetricsTracker,
  MAX_TRACKER_STEPS,
} from '../../server/services/turn-metrics.js';

import {
  MAX_STEPS_PER_SESSION,
  MAX_SESSION_FILES,
  MAX_METRICS_FILE_BYTES,
  MAX_MSG_ID_LEN,
  MAX_UUIDS_PER_STEP,
  MAX_UUID_LEN,
  appendTurnMetrics,
  loadTurnMetrics,
  deleteTurnMetrics,
  copyTurnMetrics,
  flushPruneForTest,
  sessionQueueSizeForTest,
  resetDirPruneStateForTest,
} from '../../server/services/turn-metrics-store.js';

import { resolveConfiguredOpenAIProxyPort } from '../../server/services/openai-proxy.js';

import {
  isContentDeltaEvent as clientIsContentDeltaEvent,
  isBufferedTailFlush as clientIsBufferedTailFlush,
  resolveTurnRateInfo,
  rememberTurnMetrics,
  rememberTurnRate,
  formatRateTooltip,
  formatUsageLineRateSuffix,
  formatDurationShort,
  formatTokenRate,
  resetRateCachesForTest,
  metricsCacheSizeForTest,
} from '../../client/src/utils/tokenRate.js';

let pass = 0;
const fails = [];
const check = (name, fn) => {
  try { fn(); pass += 1; console.log('  ok  ' + name); }
  catch (e) { fails.push(name + ': ' + e.message); console.log('  FAIL ' + name + '\n       ' + e.message); }
};
const checkAsync = async (name, fn) => {
  try { await fn(); pass += 1; console.log('  ok  ' + name); }
  catch (e) { fails.push(name + ': ' + e.message); console.log('  FAIL ' + name + '\n       ' + e.message); }
};

// ── 1. proxy-timing.js ──────────────────────────────────────────────────
check('P1 proxy-timing FIFO 队列抗固定 msgId 覆盖与三段式原地更新', () => {
  resetProxyTimingForTest();
  const base = Date.now() - 5000;
  const e1 = recordProxyTimingStart('fixed_msg', { requestStartMs: base, source: 'openai-proxy' });
  const e2 = recordProxyTimingStart('fixed_msg', { requestStartMs: base + 1000, source: 'openai-proxy' });
  updateProxyTimingFirstContent(e1, base + 300);
  updateProxyTimingFirstContent(e1, base + 999); // 只记首次
  finishProxyTiming(e1, { finishedMs: base + 2300 });

  const c1 = claimProxyTiming('fixed_msg', base + 2500);
  assert.equal(c1, e1);
  assert.equal(c1.firstContentMs, base + 300);
  assert.equal(c1.finishedMs, base + 2300);

  // c2 在 claim 之后原地 finish 也能读到最新终值
  const c2 = claimProxyTiming('fixed_msg', base + 2500);
  assert.equal(c2, e2);
  updateProxyTimingFirstContent(e2, base + 1400);
  finishProxyTiming(e2, { finishedMs: base + 3400 });
  assert.equal(c2.firstContentMs, base + 1400);
  assert.equal(c2.finishedMs, base + 3400);
  assert.equal(claimProxyTiming('fixed_msg', base + 2500), null);
});

check('P2 proxy-timing bufferedReplay 禁止写 firstContentMs，abort 作废移除', () => {
  resetProxyTimingForTest();
  const now = Date.now();
  const bufEntry = recordProxyTimingStart('msg_buf', {
    requestStartMs: now - 1000, firstContentMs: now - 500, bufferedReplay: true, source: 'openai-proxy',
  });
  assert.equal(bufEntry.firstContentMs, null);
  updateProxyTimingFirstContent(bufEntry, now - 100);
  assert.equal(bufEntry.firstContentMs, null);

  const abEntry = recordProxyTimingStart('msg_ab', { requestStartMs: now - 500, source: 'openai-proxy' });
  abortProxyTiming(abEntry);
  assert.equal(abEntry.aborted, true);
  assert.equal(claimProxyTiming('msg_ab', now), null);
});

check('P3 proxy-timing 512 容量上限淘汰与 TTL 过期跳过', () => {
  resetProxyTimingForTest();
  const now = Date.now();
  for (let i = 0; i < MAX_PROXY_TIMING_ENTRIES + 25; i++) {
    recordProxyTimingStart(`m_${i}`, { requestStartMs: now - 100, source: 'openai-proxy' });
  }
  assert.equal(proxyTimingCountForTest(), MAX_PROXY_TIMING_ENTRIES);
  assert.equal(claimProxyTiming('m_0', now), null, '最旧条目应被淘汰');
  assert.ok(claimProxyTiming(`m_${MAX_PROXY_TIMING_ENTRIES + 24}`, now), '最新条目应保留');

  resetProxyTimingForTest();
  recordProxyTimingStart('m_old', { requestStartMs: now - PROXY_TIMING_TTL_MS - 1000, source: 'openai-proxy' });
  assert.equal(claimProxyTiming('m_old', now), null, '超过 TTL 应跳过');
  recordProxyTimingStart('m_future', { requestStartMs: now + 10_000, source: 'openai-proxy' });
  assert.equal(claimProxyTiming('m_future', now), null, '超前 >5s 应跳过');
});

// ── 2. 前后端 isContentDeltaEvent / isBufferedTailFlush 一致性 ──────────
check('M1 前后端 isContentDeltaEvent 与 isBufferedTailFlush 逐例一致', () => {
  const deltaCases = [
    null,
    {},
    { type: 'message_delta', delta: { text: 'a' } },
    { type: 'content_block_delta', delta: null },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: '' } },
    { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } },
    { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '' } },
    { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"a":1}' } },
    { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '' } },
    { type: 'content_block_delta', delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_delta', delta: { type: 'citations_delta', citation: {} } },
  ];
  const expected = [false, false, false, false, true, false, true, false, true, false, false, false];
  deltaCases.forEach((ev, i) => {
    assert.equal(serverIsContentDeltaEvent(ev), expected[i], `server case ${i}`);
    assert.equal(clientIsContentDeltaEvent(ev), expected[i], `client case ${i}`);
  });

  const bufCases = [
    [600, 200, 25200, true],   // 典型缓冲突吐
    [600, 2000, 4000, false],  // 正常高速真流式
    [499, 200, 25200, false],  // token < 500
    [600, 1500, 30000, false], // streamingMs >= 1500
    [600, 1200, 10000, false], // ratio 0.12 >= 0.06
  ];
  for (const [out, streamMs, durMs, exp] of bufCases) {
    assert.equal(serverIsBufferedTailFlush(out, streamMs, durMs), exp);
    assert.equal(clientIsBufferedTailFlush(out, streamMs, durMs), exp);
  }
});

// ── 3. resolveStepSpeed & aggregateTurnMetrics ──────────────────────────
check('M2 单步判定与多步分层加权聚合', () => {
  // 纯流式
  const s1 = resolveStepSpeed({ outputTokens: 100, ttftMs: 3000, streamingMs: 2000, durationMs: 5000 });
  assert.equal(s1.mode, 'stream');
  assert.equal(s1.tps, 50);

  // 极短回复回落 whole
  const sShort = resolveStepSpeed({ outputTokens: 5, ttftMs: 880, streamingMs: 120, durationMs: 1000 });
  assert.equal(sShort.mode, 'whole');
  assert.equal(sShort.tps, 5);

  // 假流式缓冲突吐回落 whole
  const sBuf = resolveStepSpeed({ outputTokens: 600, ttftMs: 25000, streamingMs: 200, durationMs: 25200 });
  assert.equal(sBuf.mode, 'whole');
  assert.equal(sBuf.bufferedTail, true);
  assert.equal(sBuf.tps, 23.8);

  // < 50ms 与 0 output 被过滤
  assert.equal(resolveStepSpeed({ outputTokens: 10, durationMs: 30 }).tps, null);
  assert.equal(resolveStepSpeed({ outputTokens: 0, durationMs: 2000 }).tps, null);

  // 多步混合：短 whole 步 + 长 stream 步 → 分层加权仅用 stream 步算主速率，stepCount=2
  const agg = aggregateTurnMetrics([
    { outputTokens: 10, ttftMs: 1800, streamingMs: 200, durationMs: 2000 },
    { outputTokens: 200, ttftMs: 500, streamingMs: 2000, durationMs: 2500 },
  ], 12500);
  assert.deepEqual(agg, {
    tps: 100,
    mode: 'stream',
    ttftMs: 1800,
    streamingMs: 2000,
    apiDurationMs: 4500,
    turnDurationMs: 12500,
    outputTokens: 200,
    stepCount: 2,
    bufferedCount: 0,
  });
});

// ── 4. TurnMetricsTracker 状态机 ────────────────────────────────────────
check('M3 Tracker: 多步工具剥离、迟到 assistant.uuid 回填、子代理/api_retry/compact 隔离', () => {
  let clock = 100_000;
  const tracker = new TurnMetricsTracker({ now: () => clock, claimProxy: () => null });
  tracker.startTurn(clock);

  // 冷启 init 耗时 2s，应被剥离
  clock += 2000;
  tracker.onMessage({ type: 'system', subtype: 'init' });

  // 步 1：等待 1s 首字（思考增量）→ 1s 解码 50 tok → 调工具
  clock += 1000;
  tracker.onMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', model: 'claude-sonnet-4-6' } } });
  tracker.onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'signature_delta', signature: 'ignored' } } });
  tracker.onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'plan' } } });
  // 穿插子代理事件应被完全忽略
  tracker.onMessage({ type: 'stream_event', parent_tool_use_id: 'toolu_sub', event: { type: 'message_delta', usage: { output_tokens: 9999 } } });
  clock += 1000;
  tracker.onMessage({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 50 } } });
  tracker.onMessage({ type: 'stream_event', event: { type: 'message_stop' } });
  // assistant 晚于 message_stop 到达，回填 uuid
  clock += 50;
  tracker.onMessage({ type: 'assistant', uuid: 'asst-1', message: { id: 'm1', model: 'claude-sonnet-4-6', usage: { output_tokens: 50 } } });

  // 工具执行 + 人工审批 8 秒
  clock += 8000;
  tracker.onMessage({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });

  // 半截失败步 + api_retry（应被丢弃且跳过退避 1s）
  clock += 200;
  tracker.onMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm_fail', model: 'claude-sonnet-4-6' } } });
  tracker.onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'err' } } });
  clock += 300;
  tracker.onMessage({ type: 'system', subtype: 'api_retry', retry_delay_ms: 1000 });

  // 退避 1s + TTFT 500ms 后步 2：2s 解码 200 tok
  clock += 1500;
  tracker.onMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm2', model: 'claude-sonnet-4-6' } } });
  tracker.onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'answer' } } });
  clock += 2000;
  tracker.onMessage({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 200 } } });
  tracker.onMessage({ type: 'assistant', uuid: 'asst-2', message: { id: 'm2', model: 'claude-sonnet-4-6', usage: { output_tokens: 200 } } });
  tracker.onMessage({ type: 'stream_event', event: { type: 'message_stop' } });

  // 首次 result（8s 工具耗时被剥离）
  const r1 = tracker.onResult({ type: 'result', duration_ms: 14000 });
  assert.ok(r1);
  assert.equal(r1.turnMetrics.mode, 'stream');
  assert.equal(r1.turnMetrics.tps, 83.3); // (50 + 200) / (1 + 2)
  assert.equal(r1.turnMetrics.stepCount, 2);
  assert.equal(r1.turnMetrics.turnDurationMs, 14000);
  assert.deepEqual(r1.assistantUuids, ['asst-1', 'asst-2']);

  // 4s 续跑第二次 result：累加 turnDurationMs
  clock += 1000;
  const r2 = tracker.onResult({ type: 'result', duration_ms: 2000 });
  assert.equal(r2.turnMetrics.turnDurationMs, 16000);

  // 排队新回合 command_lifecycle(started, kind='turn') 清空上一轮
  clock += 500;
  tracker.onMessage({ type: 'command_lifecycle', state: 'started' }, { queueKind: 'turn' });
  assert.equal(tracker.steps.length, 0);
  assert.equal(tracker.turnDurationMs, 0);
});

check('M4 Tracker: 无流式多块合并、手动 /compact 隔离、OpenAI 纯 tool_use 代理修正与 500 步上限', () => {
  let clock = 200_000;
  const tracker = new TurnMetricsTracker({ now: () => clock, claimProxy: () => null });
  tracker.startTurn(clock);
  clock += 2000;
  tracker.onMessage({ type: 'assistant', uuid: 'u-think', message: { id: 'same_msg', model: 'claude-sonnet-4-6', usage: { output_tokens: 40 } } });
  clock += 100;
  tracker.onMessage({ type: 'assistant', uuid: 'u-text', message: { id: 'same_msg', model: 'claude-sonnet-4-6', usage: { output_tokens: 100 } } });
  const r = tracker.onResult({ type: 'result', duration_ms: 2100 });
  assert.equal(r.turnMetrics.mode, 'whole');
  assert.equal(r.turnMetrics.stepCount, 1);
  assert.equal(r.turnMetrics.outputTokens, 100);
  assert.deepEqual(r.assistantUuids, ['u-think', 'u-text']);

  // 手动 /compact 回合不产出 turnMetrics
  const cmpTracker = new TurnMetricsTracker({ now: () => clock, claimProxy: () => null });
  cmpTracker.startTurn(clock, { isCompact: true });
  cmpTracker.onMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'cmp_m', model: 'claude-sonnet-4-6' } } });
  cmpTracker.onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'sum' } } });
  clock += 1000;
  cmpTracker.onMessage({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 80 } } });
  cmpTracker.onMessage({ type: 'stream_event', event: { type: 'message_stop' } });
  cmpTracker.onMessage({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } });
  assert.equal(cmpTracker.onResult({ type: 'result', duration_ms: 1200 }), null);

  // OpenAI 代理纯 tool_use 攒包修正（message_stop 前仅 5ms，但代理记录真实 2000ms 流解码）
  resetProxyTimingForTest();
  const t0 = Date.now() - 5000;
  const pEntry = recordProxyTimingStart('oa_tool', { requestStartMs: t0, firstContentMs: t0 + 3000, source: 'openai-proxy' });
  const oaTracker = new TurnMetricsTracker({ now: () => t0 + 5000 });
  oaTracker.startTurn(t0);
  oaTracker.onMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'oa_tool', model: 'gpt-4o' } } }, { now: t0 + 4995 });
  oaTracker.onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"x":1}' } } }, { now: t0 + 4998 });
  finishProxyTiming(pEntry, { finishedMs: t0 + 5000 });
  oaTracker.onMessage({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 100 } } }, { now: t0 + 5000 });
  oaTracker.onMessage({ type: 'stream_event', event: { type: 'message_stop' } }, { now: t0 + 5000 });
  const oaRes = oaTracker.onResult({ type: 'result', duration_ms: 5000 }, t0 + 5000);
  assert.equal(oaRes.turnMetrics.mode, 'stream');
  assert.equal(oaRes.turnMetrics.ttftMs, 3000);
  assert.equal(oaRes.turnMetrics.streamingMs, 2000);
  assert.equal(oaRes.turnMetrics.tps, 50);

  // 500 步上限裁剪
  const bigTracker = new TurnMetricsTracker({ now: () => clock, claimProxy: () => null });
  bigTracker.startTurn(clock);
  for (let i = 0; i < MAX_TRACKER_STEPS + 20; i++) {
    clock += 1000;
    bigTracker.onMessage({ type: 'assistant', uuid: `u-${i}`, message: { id: `m-${i}`, model: 'claude-sonnet-4-6', usage: { output_tokens: 30 } } });
    bigTracker.onMessage({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${i}` }] } });
  }
  assert.equal(bigTracker.steps.length, MAX_TRACKER_STEPS);
});

// ── 5. turn-metrics-store.js（隔离目录）─────────────────────────────────
const storeTmp = mkdtempSync(join(tmpdir(), 'cgui-r253-store-'));
const storeDir = join(storeTmp, 'turn-metrics');
const origEnvDir = process.env.CGUI_TURN_METRICS_DIR;
process.env.CGUI_TURN_METRICS_DIR = storeDir;
resetDirPruneStateForTest();

try {
  await checkAsync('S1 原子写、权限 0700/0600、大小写归一与无残留临时文件', async () => {
    const upperSid = randomUUID().toUpperCase();
    const lowerSid = upperSid.toLowerCase();
    const ok = await appendTurnMetrics(upperSid, [
      { msgId: 'msg_1', uuids: ['a1'], at: 1000, out: 100, ttft: 500, stream: 2000, dur: 2500, nonStream: false },
    ]);
    assert.equal(ok, true);
    const files = readdirSync(storeDir);
    assert.deepEqual(files, [`${lowerSid}.json`], '文件名必须小写且无残留 .tmp');
    if (process.platform !== 'win32') {
      assert.equal(statSync(storeDir).mode & 0o777, 0o700, '目录权限 0700');
      assert.equal(statSync(join(storeDir, `${lowerSid}.json`)).mode & 0o777, 0o600, '文件权限 0600');
    }
    const idx = await loadTurnMetrics(upperSid);
    assert.ok(idx);
    assert.equal(idx.byUuid.get('a1').step.out, 100);
    assert.equal(idx.byUniqueMsgId.get('msg_1').step.out, 100);
    assert.equal(sessionQueueSizeForTest(), 0, '写队列完成后无残留键');
  });

  await checkAsync('S2 非法 sessionId、软链、超大 >512KB 与损坏 JSON 安全拦截', async () => {
    for (const bad of ['', '../evil', 'a/b', `${randomUUID()}\n`, 'not-a-uuid', null, 123]) {
      assert.equal(await appendTurnMetrics(bad, [{ msgId: 'm', uuids: ['u'], at: 1, out: 10, dur: 100 }]), false);
      assert.equal(await loadTurnMetrics(bad), null);
      assert.equal(await deleteTurnMetrics(bad), false);
    }

    // 软链拦截
    const secretFile = join(storeTmp, 'secret.json');
    writeFileSync(secretFile, JSON.stringify({ v: 1, sessionId: 'x', steps: { m1: { msgId: 'm1', uuids: ['u1'], at: 1, out: 10, dur: 100 } } }));
    const linkSid = randomUUID();
    symlinkSync(secretFile, join(storeDir, `${linkSid}.json`));
    assert.equal(await loadTurnMetrics(linkSid), null, 'load 拒绝软链');
    assert.equal(await copyTurnMetrics(linkSid, randomUUID()), false, 'copy 拒绝软链');
    assert.equal(await deleteTurnMetrics(linkSid), false, 'delete 拒绝软链');
    assert.ok(lstatSync(join(storeDir, `${linkSid}.json`)).isSymbolicLink(), '软链未被误删');

    // 超大 >512KB 拦截
    const hugeSid = randomUUID();
    writeFileSync(join(storeDir, `${hugeSid}.json`), 'x'.repeat(MAX_METRICS_FILE_BYTES + 10));
    assert.equal(await loadTurnMetrics(hugeSid), null, '超过 512KB 应忽略');

    // 损坏 JSON 与版本不匹配容错
    const badJsonSid = randomUUID();
    writeFileSync(join(storeDir, `${badJsonSid}.json`), '{"v":1,"steps":{');
    assert.equal(await loadTurnMetrics(badJsonSid), null);
    const badVerSid = randomUUID();
    writeFileSync(join(storeDir, `${badVerSid}.json`), JSON.stringify({ v: 99, steps: {} }));
    assert.equal(await loadTurnMetrics(badVerSid), null);
  });

  await checkAsync('S3 固定 msgId 同毫秒撞车不覆盖、读侧 byUniqueMsgId 剔冲突、缺失键跳过', async () => {
    const sid = randomUUID();
    await appendTurnMetrics(sid, [
      { msgId: null, uuids: [], at: 1000, out: 50, dur: 1000 }, // 缺失键应跳过
      { msgId: 'fixed_id', uuids: ['u-first'], at: 5000, out: 100, ttft: 500, stream: 2000, dur: 2500, nonStream: false },
      { msgId: 'fixed_id', uuids: ['u-second'], at: 5000, out: 200, ttft: 600, stream: 1000, dur: 1600, nonStream: false }, // 同毫秒不同 uuid
      { msgId: 'unique_id', uuids: ['u-uniq'], at: 5100, out: 80, ttft: 400, stream: 1000, dur: 1400, nonStream: false },
    ]);
    const raw = JSON.parse(readFileSync(join(storeDir, `${sid}.json`), 'utf8'));
    assert.ok(!('uuid:undefined' in raw.steps), '不得写入 uuid:undefined');
    assert.equal(Object.keys(raw.steps).length, 3);

    const idx = await loadTurnMetrics(sid);
    assert.equal(idx.byUuid.get('u-first').step.out, 100);
    assert.equal(idx.byUuid.get('u-second').step.out, 200);
    assert.equal(idx.byUniqueMsgId.has('fixed_id'), false, '冲突 msgId 不得进 byUniqueMsgId');
    assert.equal(idx.byUniqueMsgId.get('unique_id').step.out, 80);
  });

  await checkAsync('S4 单会话 500 步裁剪、分叉拷贝独立、并发写串行化与删除联动', async () => {
    const sid = randomUUID();
    const batch = [];
    for (let i = 0; i < MAX_STEPS_PER_SESSION + 20; i++) {
      batch.push({ msgId: `m_${i}`, uuids: [`u_${i}`], at: 10_000 + i, out: 30, ttft: 100, stream: 600, dur: 700, nonStream: false });
    }
    await appendTurnMetrics(sid, batch);
    const idx = await loadTurnMetrics(sid);
    assert.equal(idx.stepCount, MAX_STEPS_PER_SESSION);
    assert.equal(idx.byUuid.has('u_0'), false, '最旧步被裁剪');
    assert.equal(idx.byUuid.has(`u_${MAX_STEPS_PER_SESSION + 19}`), true, '最新步保留');

    // 分叉拷贝独立
    const dstSid = randomUUID();
    assert.equal(await copyTurnMetrics(sid, dstSid), true);
    await appendTurnMetrics(dstSid, [{ msgId: 'dst_only', uuids: ['u_dst'], at: 99_999, out: 50, dur: 1000 }]);
    const srcAfter = await loadTurnMetrics(sid);
    const dstAfter = await loadTurnMetrics(dstSid);
    assert.equal(srcAfter.byUuid.has('u_dst'), false);
    assert.equal(dstAfter.byUuid.has('u_dst'), true);

    // 并发写串行化 + 删除
    const concSid = randomUUID();
    await Promise.all([
      appendTurnMetrics(concSid, [{ msgId: 'c1', uuids: ['cu1'], at: 1, out: 10, dur: 500 }]),
      appendTurnMetrics(concSid, [{ msgId: 'c2', uuids: ['cu2'], at: 2, out: 20, dur: 500 }]),
      appendTurnMetrics(concSid, [{ msgId: 'c3', uuids: ['cu3'], at: 3, out: 30, dur: 500 }]),
    ]);
    const cIdx = await loadTurnMetrics(concSid);
    assert.equal(cIdx.stepCount, 3);
    assert.equal(await deleteTurnMetrics(concSid), true);
    assert.equal(await loadTurnMetrics(concSid), null);
    assert.equal(sessionQueueSizeForTest(), 0);
  });

  await checkAsync('S5 全局 500 文件单飞白名单淘汰（保留无关文件与新鲜 tmp，清理陈旧专属 tmp）', async () => {
    const pruneDir = join(storeTmp, 'prune-test');
    mkdirSync(pruneDir, { recursive: true, mode: 0o700 });
    process.env.CGUI_TURN_METRICS_DIR = pruneDir;
    resetDirPruneStateForTest();

    // 放一个无关文件、一个陈旧专属 tmp、一个新鲜专属 tmp
    const unrelated = join(pruneDir, 'keep-me.txt');
    writeFileSync(unrelated, 'do not touch');
    const staleTmp = join(pruneDir, `.tm-${randomUUID()}-aabbccddeeff.tmp`);
    writeFileSync(staleTmp, 'stale');
    const past = new Date(Date.now() - 20 * 60 * 1000);
    utimesSync(staleTmp, past, past);
    const freshTmp = join(pruneDir, `.tm-${randomUUID()}-112233445566.tmp`);
    writeFileSync(freshTmp, 'fresh');

    // 先预置 500 个合法文件
    const baseMs = Date.now() - 600_000;
    const oldestSid = randomUUID();
    for (let i = 0; i < MAX_SESSION_FILES; i++) {
      const id = i === 0 ? oldestSid : randomUUID();
      const p = join(pruneDir, `${id}.json`);
      writeFileSync(p, JSON.stringify({ v: 1, sessionId: id, updatedAt: baseMs + i, steps: {} }));
      const t = new Date(baseMs + i * 1000);
      utimesSync(p, t, t);
    }
    // 再写入第 501 个合法文件触发非阻塞后台淘汰，并等待后台单飞淘汰结束
    const newestSid = randomUUID();
    await appendTurnMetrics(newestSid, [{ msgId: 'new1', uuids: ['nu1'], at: Date.now(), out: 50, dur: 1000 }]);
    await flushPruneForTest(pruneDir);

    const names = readdirSync(pruneDir);
    const jsonFiles = names.filter((n) => n.endsWith('.json'));
    assert.equal(jsonFiles.length, MAX_SESSION_FILES, '合法 json 文件总数必须裁剪回 500');
    assert.ok(!names.includes(`${oldestSid}.json`), '最旧文件被淘汰');
    assert.ok(names.includes(`${newestSid}.json`), '最新文件保留');
    assert.ok(names.includes('keep-me.txt'), '无关文件完好保留');
    assert.ok(!names.includes(staleTmp.split(/[/\\]/).pop()), '超过 10 分钟陈旧专属 tmp 被清理');
    assert.ok(names.includes(freshTmp.split(/[/\\]/).pop()), '新鲜 tmp 不误删');
  });

  await checkAsync('S6 安全加固: 写侧 512KB 自动裁剪、msgId/uuids 长度与数量截断、""/布尔值拒绝', async () => {
    const capDir = join(storeTmp, 'cap-test');
    mkdirSync(capDir, { recursive: true, mode: 0o700 });
    process.env.CGUI_TURN_METRICS_DIR = capDir;
    resetDirPruneStateForTest();

    // 截断超长 msgId（>256）、超多 uuids（>64）与超长单 uuid（>128），并拒绝 ""/布尔值数值字段
    const sid = randomUUID();
    const longMsgId = 'm'.repeat(400);
    const manyUuids = Array.from({ length: 80 }, (_, i) => `u${String(i).padStart(2, '0')}_${'x'.repeat(200)}`);
    await appendTurnMetrics(sid, [
      { msgId: longMsgId, uuids: manyUuids, at: 1000, out: 50, ttft: '', stream: true, dur: 1000, nonStream: false },
      { msgId: 'bad_bool_out', uuids: ['ub1'], at: 1001, out: true, dur: 1000 }, // out=true 必须拒绝
      { msgId: 'bad_str_out', uuids: ['ub2'], at: 1002, out: '', dur: 1000 },    // out='' 必须拒绝
    ]);
    const idx = await loadTurnMetrics(sid);
    assert.equal(idx.stepCount, 1, '布尔与空串 out 必须被拒绝');
    const step = idx.byUniqueMsgId.get('m'.repeat(MAX_MSG_ID_LEN))?.step;
    assert.ok(step, 'msgId 应截断至 256');
    assert.equal(step.uuids.length, MAX_UUIDS_PER_STEP, 'uuids 数量上限 64');
    assert.equal(step.uuids[0].length, MAX_UUID_LEN, '单条 uuid 长度上限 128');
    assert.equal(step.ttft, null, '空串 ttft 不得转成 0');
    assert.equal(step.stream, null, '布尔 stream 不得转成 1');

    // 写盘超 512KB 自动按最旧 at 淘汰至 <= 512KB
    const bigSid = randomUUID();
    const bigSteps = [];
    for (let i = 0; i < 160; i++) {
      bigSteps.push({
        msgId: `big_${i}_${'a'.repeat(200)}`,
        uuids: Array.from({ length: 40 }, (_, j) => `id_${i}_${j}_${'z'.repeat(110)}`),
        at: 1000 + i,
        out: 100,
        ttft: 100,
        stream: 1000,
        dur: 1100,
      });
    }
    await appendTurnMetrics(bigSid, bigSteps);
    const diskSize = statSync(join(capDir, `${bigSid}.json`)).size;
    assert.ok(diskSize <= MAX_METRICS_FILE_BYTES, `写盘体积应 <= 512KB（实际 ${diskSize}）`);
    const reloaded = await loadTurnMetrics(bigSid);
    assert.ok(reloaded && reloaded.stepCount > 0 && reloaded.stepCount < 160, '自动裁剪后可读且保留最新步');
    assert.ok(reloaded.byUniqueMsgId.has(`big_159_${'a'.repeat(200)}`), '最新步应保留');
  });
} finally {
  if (origEnvDir === undefined) delete process.env.CGUI_TURN_METRICS_DIR;
  else process.env.CGUI_TURN_METRICS_DIR = origEnvDir;
  resetDirPruneStateForTest();
  rmSync(storeTmp, { recursive: true, force: true });
}

// ── 6. client/src/utils/tokenRate.js ───────────────────────────────────
check('C1 tokenRate: resolveTurnRateInfo 优先级、null 兜底、formatRateTooltip 三模式与 200 缓存上限', () => {
  resetRateCachesForTest();
  assert.equal(formatDurationShort(420), '420ms');
  assert.equal(formatDurationShort(1120), '1.1s');
  assert.equal(formatDurationShort(65000), '1m 05s');
  assert.equal(formatTokenRate(125.6), '126 tok/s');
  assert.equal(formatTokenRate(68.4), '68.4 tok/s');

  // 无有效速率时统一返回 null
  assert.equal(resolveTurnRateInfo({ uuid: 'z1', durationMs: 2000, usage: { output_tokens: 0 } }), null);
  assert.equal(resolveTurnRateInfo({ uuid: 'z2', durationMs: 30, usage: { output_tokens: 10 } }), null);
  assert.equal(formatRateTooltip(null), null);
  assert.equal(formatUsageLineRateSuffix(null), '');

  // stream 单步与多步
  const tipStream1 = formatRateTooltip(resolveTurnRateInfo({
    turnMetrics: { tps: 50, mode: 'stream', ttftMs: 3000, streamingMs: 2000, apiDurationMs: 5000, turnDurationMs: 5000, outputTokens: 100, stepCount: 1, bufferedCount: 0 },
  }));
  assert.equal(tipStream1, '纯解码速率 50.0 tok/s · 首字延迟 3.0s · 模式：流式解码 · 整轮耗时 5.0s');

  const tipStream2 = formatRateTooltip(resolveTurnRateInfo({
    turnMetrics: { tps: 83.3, mode: 'stream', ttftMs: 1200, streamingMs: 3000, apiDurationMs: 4500, turnDurationMs: 12500, outputTokens: 250, stepCount: 2, bufferedCount: 0 },
  }));
  assert.equal(tipStream2, '纯解码速率 83.3 tok/s · 首字延迟 1.2s · 模式：流式解码（2 次调用，纯解码 3.0s） · 整轮耗时 12.5s');

  // whole 缓冲突吐
  const tipBuf = formatRateTooltip(resolveTurnRateInfo({
    turnMetrics: { tps: 23.8, mode: 'whole', ttftMs: 25000, streamingMs: null, apiDurationMs: 25200, turnDurationMs: 25200, outputTokens: 600, stepCount: 1, bufferedCount: 1 },
  }));
  assert.equal(tipBuf, '输出速率 23.8 tok/s · 首字延迟 25.0s · 模式：全请求（缓冲突吐已回落） · 整轮耗时 25.2s');

  // 历史老会话 turn 口径
  const tipOld = formatRateTooltip(resolveTurnRateInfo({
    uuid: 'old-1', durationMs: 4000, usage: { output_tokens: 200 },
  }));
  assert.equal(tipOld, '平均输出速率 50.0 tok/s · 模式：全请求（历史整轮口径）· 整轮耗时 4.0s');

  // metricsCache 200 上限 FIFO 淘汰
  for (let i = 0; i < 230; i++) {
    rememberTurnMetrics(`mk-${i}`, { tps: 50 + i * 0.1, mode: 'stream', ttftMs: 100, streamingMs: 1000, apiDurationMs: 1100, turnDurationMs: 1100, outputTokens: 50, stepCount: 1, bufferedCount: 0 });
  }
  assert.equal(metricsCacheSizeForTest(), 200);
  assert.equal(resolveTurnRateInfo({ uuid: 'mk-0' }), null);
  assert.ok(resolveTurnRateInfo({ uuid: 'mk-229' }));
  rememberTurnRate('rk-1', 40);
  assert.equal(resolveTurnRateInfo({ uuid: 'rk-1' }).mode, 'turn');

  // 审计边界：""/布尔值不得转成 0/1，负 streamingMs 不判缓冲突吐，极慢舍入 0 不当有效速率
  assert.equal(serverIsBufferedTailFlush(600, -10, 25000), false, '服务端负 streamingMs 不得判缓冲突吐');
  assert.equal(clientIsBufferedTailFlush(600, -10, 25000), false, '前端负 streamingMs 不得判缓冲突吐');
  assert.equal(resolveStepSpeed({ outputTokens: 1, durationMs: 600_000 }).tps, null, '极慢舍入为 0.0 不得返回有效速率');
  assert.equal(resolveStepSpeed({ outputTokens: 1, durationMs: 600_000 }).mode, null);

  const infoWithBadTypes = resolveTurnRateInfo({
    turnMetrics: { tps: 50, mode: 'stream', ttftMs: '', streamingMs: true, apiDurationMs: false, turnDurationMs: '', outputTokens: 100, stepCount: 1, bufferedCount: 0 },
  });
  assert.equal(infoWithBadTypes.ttftMs, null, '空串 ttftMs 不得变 0');
  assert.equal(infoWithBadTypes.streamingMs, null, '布尔 streamingMs 不得变 1');
  assert.equal(infoWithBadTypes.turnDurationMs, null, '空串 turnDurationMs 不得变 0');
  assert.equal(resolveTurnRateInfo({ turnMetrics: { tps: true, mode: 'stream' } }), null, '布尔 tps 必须拒绝');
});

check('A1 CGUI_OPENAI_PROXY_PORT 排除受保护端口与当前进程 PORT/CGUI_PORT', () => {
  const prevOa = process.env.CGUI_OPENAI_PROXY_PORT;
  const prevPort = process.env.PORT;
  const prevCguiPort = process.env.CGUI_PORT;
  try {
    process.env.PORT = '6755';
    process.env.CGUI_PORT = '6766';
    for (const denied of ['6677', '8789', '8798', '8799', '6755', '6766', '80', '70000', 'abc', '']) {
      process.env.CGUI_OPENAI_PROXY_PORT = denied;
      assert.equal(resolveConfiguredOpenAIProxyPort(), null, `应拒绝端口 ${denied}`);
    }
    process.env.CGUI_OPENAI_PROXY_PORT = '7883';
    assert.equal(resolveConfiguredOpenAIProxyPort(), 7883, '合法隔离端口应放行');
  } finally {
    if (prevOa === undefined) delete process.env.CGUI_OPENAI_PROXY_PORT; else process.env.CGUI_OPENAI_PROXY_PORT = prevOa;
    if (prevPort === undefined) delete process.env.PORT; else process.env.PORT = prevPort;
    if (prevCguiPort === undefined) delete process.env.CGUI_PORT; else process.env.CGUI_PORT = prevCguiPort;
  }
});

check('A2 源码安全守卫: O_NOFOLLOW/分块读、anthropic-proxy abortProxyTiming、settings 503、chat !slot.closing', () => {
  const storeSrc = readFileSync(new URL('../../server/services/turn-metrics-store.js', import.meta.url), 'utf8');
  assert.match(storeSrc, /O_NOFOLLOW/, '读旁路须带 O_NOFOLLOW');
  assert.match(storeSrc, /O_NONBLOCK/, '读旁路须带 O_NONBLOCK');
  assert.match(storeSrc, /fh\.read\(/, '读旁路须使用限量分块 fh.read');
  assert.ok(!/fh\.readFile\(/.test(storeSrc), '读旁路不得使用无上限 fh.readFile');

  const anthSrc = readFileSync(new URL('../../server/services/anthropic-proxy.js', import.meta.url), 'utf8');
  assert.match(anthSrc, /abortProxyTiming\(timingEntry\)/, 'anthropic-proxy 错误/中止分支须调用 abortProxyTiming');
  assert.match(anthSrc, /clientRes\.writableEnded \|\| clientRes\.destroyed/, 'anthropic-proxy 非流式写前须检查连接态');

  const setSrc = readFileSync(new URL('../../server/routes/settings.js', import.meta.url), 'utf8');
  assert.match(setSrc, /if \(!port \|\| port <= 0\)/, 'settings.js 须拦截 port <= 0');
  assert.match(setSrc, /OpenAI 兼容代理启动失败/, 'port <= 0 须返回 503 提示');

  const chatSrc = readFileSync(new URL('../../server/routes/chat.js', import.meta.url), 'utf8');
  assert.match(chatSrc, /if \(slot\.metricsTracker && !slot\.closing\)/, 'chat.js result 落盘前须带 !slot.closing 守卫');
});

console.log(`\ncheck-r253-pure-decode-tps: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
