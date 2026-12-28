#!/usr/bin/env node
// 单测：r334 工作流泳道与监控面板子代理时间线的纯计算逻辑。
import assert from 'node:assert/strict';
import {
  buildSubagentTimelineModel,
  buildWorkflowSwimlaneModel,
  formatDurationCompact,
  parseTimestampMs,
  resolveSwimlaneAgentState,
} from '../../client/src/utils/workflowSwimlane.js';
import { groupWorkflowPhases } from '../../client/src/utils/workflowView.js';

function assertAllFiniteNumbers(value, path = 'root') {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} 出现非有限数字: ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertAllFiniteNumbers(item, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'entry' || k === 'row') continue;
      assertAllFiniteNumbers(v, `${path}.${k}`);
    }
  }
}

function assertPctBounds(leftPct, widthPct, label) {
  assert.ok(leftPct >= 0 && leftPct <= 100, `${label} leftPct 越界: ${leftPct}`);
  assert.ok(widthPct >= 0 && widthPct <= 100, `${label} widthPct 越界: ${widthPct}`);
  assert.ok(leftPct + widthPct <= 100.01, `${label} left+width 越界: ${leftPct}+${widthPct}`);
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok - ${name}`);
}

test('parseTimestampMs / formatDurationCompact 基础与脏值防御', () => {
  assert.equal(parseTimestampMs(1000), 1000);
  assert.equal(parseTimestampMs('1000'), 1000);
  assert.equal(parseTimestampMs('2026-01-01T00:00:00.000Z'), Date.parse('2026-01-01T00:00:00.000Z'));
  assert.equal(parseTimestampMs(-1), null);
  assert.equal(parseTimestampMs(NaN), null);
  assert.equal(parseTimestampMs(Infinity), null);
  assert.equal(parseTimestampMs(''), null);
  assert.equal(parseTimestampMs('invalid-date'), null);
  assert.equal(parseTimestampMs(null), null);

  assert.equal(formatDurationCompact(0), '0s');
  assert.equal(formatDurationCompact(450), '<1s');
  assert.equal(formatDurationCompact(12000), '12s');
  assert.equal(formatDurationCompact(65000), '1m 5s');
  assert.equal(formatDurationCompact(3600000), '1h');
  assert.equal(formatDurationCompact(3720000), '1h 2m');
  assert.equal(formatDurationCompact(-5), null);
  assert.equal(formatDurationCompact(NaN), null);
});

test('buildWorkflowSwimlaneModel 并行区间、排队等待、跨阶段依赖与 blocked/queued 状态', () => {
  const t0 = 1_700_000_000_000;
  const groups = groupWorkflowPhases([
    { type: 'workflow_phase', index: 1, title: '并行调研' },
    { type: 'workflow_phase', index: 2, title: '汇总复核' },
    {
      type: 'workflow_agent', index: 1, label: '前沿调研员', phaseIndex: 1, agentId: 'a1',
      state: 'done', queuedAt: t0, startedAt: t0 + 2000, durationMs: 12000,
    },
    {
      type: 'workflow_agent', index: 2, label: '竞品分析员', phaseIndex: 1, agentId: 'a2',
      state: 'done', queuedAt: t0, startedAt: t0 + 6000, durationMs: 18000,
    },
    {
      type: 'workflow_agent', index: 1, label: '报告汇总员', phaseIndex: 2, agentId: 'a3',
      state: 'done', queuedAt: t0 + 24000, startedAt: t0 + 28000, durationMs: 10000,
    },
    {
      type: 'workflow_agent', index: 2, label: '合规复核员', phaseIndex: 2, agentId: 'a4',
      state: 'blocked', blocked: true, queuedAt: t0 + 24000, startedAt: t0 + 38000, durationMs: 3000,
    },
  ]);

  const model = buildWorkflowSwimlaneModel(groups, 'error', t0 + 50000);
  assertAllFiniteNumbers(model);
  assert.equal(model.hasTimeline, true);
  assert.equal(model.originMs, t0);
  assert.equal(model.endMs, t0 + 41000);
  assert.equal(model.totalMs, 41000);
  assert.equal(model.ticks.length, 3);
  assert.equal(model.ticks[0].label, '0s');
  assert.equal(model.ticks[2].label, '41s');

  assert.equal(model.phases.length, 2);
  assert.equal(model.phases[0].dependsLabel, null);
  assert.equal(model.phases[0].phaseOrder, 1);
  assert.equal(model.phases[1].phaseOrder, 2);
  assert.equal(model.phases[1].prevPhaseTitle, '并行调研');
  assert.equal(model.phases[1].dependsLabel, '阶段 1 → 阶段 2');

  const [a1, a2] = model.phases[0].agents;
  assert.equal(a1.durationLabel, '12s');
  assert.equal(a1.waitMs, 2000);
  assert.equal(a1.waitKind, 'queue');
  assert.equal(a1.waitLabel, '等待 2s');
  assertPctBounds(a1.waitLeftPct, a1.waitWidthPct, 'a1.wait');
  assertPctBounds(a1.runLeftPct, a1.runWidthPct, 'a1.run');

  assert.equal(a2.durationLabel, '18s');
  assert.equal(a2.waitMs, 6000);
  assert.ok(a2.runLeftPct > a1.runLeftPct, '竞品分析员启动更晚');
  assertPctBounds(a2.runLeftPct, a2.runWidthPct, 'a2.run');

  const [a3, a4] = model.phases[1].agents;
  assert.equal(a3.waitLabel, '等待 4s');
  assert.equal(a4.state, 'blocked');
  assert.equal(a4.statusLabel, '已拦截');
  assert.equal(a4.waitLabel, '等待 14s');
  assert.equal(a4.durationLabel, '3s');
  assert.equal(a4.openable, true);
});

test('跨阶段无显式 queuedAt 时自动推导依赖等待区间', () => {
  const t0 = 1_700_000_000_000;
  const groups = groupWorkflowPhases([
    { type: 'workflow_phase', index: 1, title: '收集' },
    { type: 'workflow_phase', index: 2, title: '总结' },
    { type: 'workflow_agent', index: 1, label: '收集员', phaseIndex: 1, state: 'done', startedAt: t0, durationMs: 5000 },
    { type: 'workflow_agent', index: 1, label: '总结员', phaseIndex: 2, state: 'done', startedAt: t0 + 9000, durationMs: 4000 },
  ]);
  const model = buildWorkflowSwimlaneModel(groups, 'done', t0 + 20000);
  assertAllFiniteNumbers(model);
  const summarizer = model.phases[1].agents[0];
  assert.equal(summarizer.waitKind, 'dependency');
  assert.equal(summarizer.waitMs, 4000);
  assert.equal(summarizer.waitLabel, '等待 4s');
  assertPctBounds(summarizer.waitLeftPct, summarizer.waitWidthPct, 'summarizer.wait');
  assertPctBounds(summarizer.runLeftPct, summarizer.runWidthPct, 'summarizer.run');
});

test('缺失时间戳与脏/逆序时间戳安全降级且零 NaN/Infinity', () => {
  const groupsNoTs = groupWorkflowPhases([
    { type: 'workflow_phase', index: 1, title: '顺序准备' },
    { type: 'workflow_phase', index: 2, title: '收尾归档' },
    { type: 'workflow_agent', index: 1, label: '甲', phaseIndex: 1, state: 'done' },
    { type: 'workflow_agent', index: 1, label: '乙', phaseIndex: 2, state: 'queued' },
  ]);
  const fallbackModel = buildWorkflowSwimlaneModel(groupsNoTs, 'done', NaN);
  assertAllFiniteNumbers(fallbackModel);
  assert.equal(fallbackModel.hasTimeline, false);
  assert.equal(fallbackModel.totalMs, 0);
  assert.match(fallbackModel.fallbackNote, /无时间轴/);
  assert.equal(fallbackModel.phases[1].agents[0].state, 'queued');
  assert.equal(fallbackModel.phases[1].agents[0].statusLabel, '排队中');
  assert.equal(fallbackModel.phases[1].agents[0].isSequentialPlaceholder, true);
  assertPctBounds(fallbackModel.phases[1].agents[0].runLeftPct, fallbackModel.phases[1].agents[0].runWidthPct, 'fallback');

  // 逆序 queuedAt > startedAt、负数 durationMs、0ms durationMs 与非有限数
  const t0 = 1_700_000_000_000;
  const dirtyGroups = groupWorkflowPhases([
    { type: 'workflow_phase', index: 1, title: '异常组' },
    {
      type: 'workflow_agent', index: 1, label: '逆序', phaseIndex: 1, state: 'done',
      queuedAt: t0 + 10000, startedAt: t0 + 2000, durationMs: -500,
    },
    {
      type: 'workflow_agent', index: 2, label: '零耗时', phaseIndex: 1, state: 'done',
      queuedAt: NaN, startedAt: t0 + 5000, durationMs: 0,
    },
    {
      type: 'workflow_agent', index: 3, label: '在跑估时', phaseIndex: 1, state: 'progress',
      startedAt: t0 + 1000,
    },
  ]);
  const dirtyModel = buildWorkflowSwimlaneModel(dirtyGroups, 'running', t0 + 8000);
  assertAllFiniteNumbers(dirtyModel);
  assert.equal(dirtyModel.hasTimeline, true);
  const [rev, zeroDur, live] = dirtyModel.phases[0].agents;
  assert.equal(rev.waitMs, 0, '逆序 queuedAt 不应产生负数等待');
  assert.equal(rev.durationMs, null, '负数 durationMs 应被丢弃');
  assert.ok(zeroDur.runWidthPct >= 3, '0ms 条应有保底最小宽度');
  assertPctBounds(zeroDur.runLeftPct, zeroDur.runWidthPct, 'zeroDur');
  assert.equal(live.durationMs, 7000, '运行中且缺 durationMs 时按 nowMs - startedAt 估算');
  assert.equal(live.durationLabel, '7s');

  // 全时间点完全相等且 duration=0 时降级无时间轴
  const sameTs = groupWorkflowPhases([
    { type: 'workflow_phase', index: 1, title: '瞬时组' },
    { type: 'workflow_agent', index: 1, label: 'A', phaseIndex: 1, state: 'done', startedAt: t0, durationMs: 0 },
  ]);
  const sameModel = buildWorkflowSwimlaneModel(sameTs, 'done', t0 + 5000);
  assertAllFiniteNumbers(sameModel);
  assert.equal(sameModel.hasTimeline, false);
});

test('resolveSwimlaneAgentState 兼容 blocked/skipped/queued 与既有终态优先级', () => {
  assert.equal(resolveSwimlaneAgentState({ state: 'done' }, 'stopped'), 'done');
  assert.equal(resolveSwimlaneAgentState({ state: 'blocked', blocked: true }, 'error'), 'blocked');
  assert.equal(resolveSwimlaneAgentState({ state: 'skipped', skipped: true }, 'done'), 'skipped');
  assert.equal(resolveSwimlaneAgentState({ state: 'queued' }, 'done'), 'queued');
  assert.equal(resolveSwimlaneAgentState({ state: 'start', startedAt: 0 }, 'running'), 'queued');
  assert.equal(resolveSwimlaneAgentState({ state: 'start', startedAt: 100 }, 'running'), 'running');
});

test('buildSubagentTimelineModel 支持数字/ISO、liveAgents 合并、单点及缺失降级', () => {
  const t0 = 1_700_000_000_000;
  const subRows = [
    {
      key: 's1|t1', toolUseId: 't1', agentType: 'code-reviewer', description: '安全审查',
      running: false, hasTranscript: true, lastActivity: new Date(t0 + 22000).toISOString(),
    },
    {
      key: 's1|t2', toolUseId: 't2', agentType: 'perf-auditor', description: '性能抽检',
      running: true, hasTranscript: true, lastActivity: new Date(t0 + 34000).toISOString(),
    },
    {
      key: 's1|t3', toolUseId: 't3', agentType: 'doc-writer', description: '文档校验',
      running: false, hasTranscript: true,
    },
  ];
  const liveAgents = {
    t1: { startedAt: t0 + 5000, finishedAt: t0 + 22000, status: 'done' },
    t2: { startedAt: t0 + 12000, status: 'working' },
    t3: { startedAt: t0 + 30000, finishedAt: t0 + 1000, status: 'error' }, // 逆序脏数据
  };

  const model = buildSubagentTimelineModel(subRows, liveAgents, t0 + 40000);
  assertAllFiniteNumbers(model);
  assert.equal(model.hasTimeline, true);
  assert.equal(model.originMs, t0 + 5000);
  assert.equal(model.endMs, t0 + 40000);
  assert.equal(model.totalMs, 35000);

  const [m1, m2, m3] = model.items;
  assert.equal(m1.durationMs, 17000);
  assert.equal(m1.durationLabel, '17s');
  assert.equal(m1.status, 'done');
  assertPctBounds(m1.leftPct, m1.widthPct, 'm1');

  assert.equal(m2.durationMs, 28000);
  assert.equal(m2.status, 'running');
  assert.equal(m2.statusLabel, '运行中');
  assertPctBounds(m2.leftPct, m2.widthPct, 'm2');

  assert.equal(m3.status, 'error');
  assert.equal(m3.durationMs, null, '逆序 finishedAt < startedAt 不得产生负时长');
  assert.equal(m3.isPoint, true);
  assertPctBounds(m3.leftPct, m3.widthPct, 'm3');

  // 全部缺时间戳或全部相等：安全降级无 NaN
  const emptyTimeModel = buildSubagentTimelineModel([
    { key: 'a', agentType: 'alpha', hasTranscript: true },
    { key: 'b', agentType: 'beta', hasTranscript: true },
  ], {}, t0);
  assertAllFiniteNumbers(emptyTimeModel);
  assert.equal(emptyTimeModel.hasTimeline, false);
  assert.match(emptyTimeModel.fallbackNote, /无时间轴/);
  assert.equal(emptyTimeModel.items[0].isFallback, true);
  assertPctBounds(emptyTimeModel.items[1].leftPct, emptyTimeModel.items[1].widthPct, 'fallback-sub');

  const sameTimeModel = buildSubagentTimelineModel([
    { key: 'a', agentType: 'alpha', lastActivity: new Date(t0).toISOString() },
    { key: 'b', agentType: 'beta', lastActivity: new Date(t0).toISOString() },
  ], {}, t0);
  assertAllFiniteNumbers(sameTimeModel);
  assert.equal(sameTimeModel.hasTimeline, false);
});

console.log(`check-r334-workflow-swimlane: ${passed}/${passed} passed`);
