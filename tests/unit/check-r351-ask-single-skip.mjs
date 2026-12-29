#!/usr/bin/env node
// 白盒单测：r351 AskUserQuestion 多题提问卡单题跳过状态机与组件接入契约
// Run: node --test tests/unit/check-r351-ask-single-skip.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  SKIP_ANSWER_TEXT,
  answerWith,
  isSkipped,
  isHandled,
  questionStatus,
  allHandled,
  hasAnyAnswer,
  firstUnhandled,
  othersHandled,
  clearSkippedQuestion,
  applySkipQuestion,
  applyChoice,
  applyCustomInput,
  buildAskSubmission,
  resolveSkipAction,
} from '../../client/src/utils/askQuestionState.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const Q_SINGLE = [
  { header: '单题', question: '唯一的问题？', options: [{ label: '确定' }, { label: '取消' }] },
];
const Q_TWO = [
  { header: '框架', question: '前端框架选型？', options: [{ label: 'React' }, { label: 'Vue' }] },
  { header: '样式', question: '样式方案？', options: [{ label: 'Tailwind' }, { label: 'CSS' }] },
];
const Q_THREE = [
  { header: '数据库', question: '选择数据库引擎？', options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }] },
  { header: '缓存', question: '是否接入 Redis？', options: [{ label: '需要 Redis' }, { label: '暂不需要' }] },
  { header: '部署', question: '目标部署平台？', multiSelect: true, options: [{ label: 'macOS' }, { label: 'Windows' }] },
];

test('1. 单题跳过：沿用既有 deny + 跳过备注行为，清空当前题残留选择与自定义输入', () => {
  const res = resolveSkipAction(Q_SINGLE, 0, { 0: '确定' }, { 0: '自定义' }, {});
  assert.equal(res.action, 'submit');
  assert.deepEqual(res.picks, {});
  assert.deepEqual(res.customs, {});
  assert.deepEqual(res.skipped, { 0: true });
  assert.equal(res.submission.mode, 'deny');
  assert.equal(res.submission.text, SKIP_ANSWER_TEXT);
  assert.equal(res.submission.structured, undefined);
});

test('2. 多题跳过中间题：仅标记该题跳过、清除其已填内容并前进到下一题，绝不提前提交', () => {
  const picks = { 0: 'PostgreSQL', 1: '需要 Redis' };
  const customs = { 1: '稍后考虑' };
  const res = resolveSkipAction(Q_THREE, 1, picks, customs, {});

  assert.equal(res.action, 'advance');
  assert.equal(res.nextIndex, 2);
  assert.deepEqual(res.picks, { 0: 'PostgreSQL' });
  assert.deepEqual(res.customs, {});
  assert.deepEqual(res.skipped, { 1: true });
  assert.equal(isSkipped(1, res.skipped), true);
  assert.equal(isHandled(0, res.picks, res.customs, res.skipped), true);
  assert.equal(isHandled(1, res.picks, res.customs, res.skipped), true);
  assert.equal(isHandled(2, res.picks, res.customs, res.skipped), false);
  assert.equal(allHandled(Q_THREE, res.picks, res.customs, res.skipped), false);
  assert.equal(firstUnhandled(Q_THREE, res.picks, res.customs, res.skipped), 2);

  // 原对象未被原地突变
  assert.equal(picks[1], '需要 Redis');
  assert.equal(customs[1], '稍后考虑');
});

test('3. 末题跳过且前题未处理：不提交整张卡，跳回首个未处理题', () => {
  const res = resolveSkipAction(Q_TWO, 1, {}, {}, {});
  assert.equal(res.action, 'jump');
  assert.equal(res.nextIndex, 0);
  assert.deepEqual(res.skipped, { 1: true });
  assert.equal(allHandled(Q_TWO, res.picks, res.customs, res.skipped), false);
  assert.equal(firstUnhandled(Q_TWO, res.picks, res.customs, res.skipped), 0);

  // 三题场景：Q1 已答、Q2 未处理、Q3 点跳过 → 应跳回 Q2（下标 1）
  const res3 = resolveSkipAction(Q_THREE, 2, { 0: 'SQLite' }, {}, {});
  assert.equal(res3.action, 'jump');
  assert.equal(res3.nextIndex, 1);
  assert.deepEqual(res3.skipped, { 2: true });
});

test('4. 前题已回答、末题点跳过：立即以 allow + structured 提交，保留前题答案且末题写入 SKIP_ANSWER_TEXT', () => {
  const res = resolveSkipAction(Q_TWO, 1, { 0: 'React' }, {}, {});
  assert.equal(res.action, 'submit');
  assert.equal(res.submission.mode, 'allow');
  assert.deepEqual(res.submission.structured.questions, Q_TWO);
  assert.deepEqual(res.submission.structured.answers, {
    '前端框架选型？': 'React',
    '样式方案？': SKIP_ANSWER_TEXT,
  });
  assert.match(res.submission.text, /【框架】前端框架选型？\n→ React/);
  assert.match(res.submission.text, /【样式】样式方案？\n→ \[用户跳过了此问题/);
});

test('5. 多题全部跳过：前题跳过仅前进，最后一题跳过时按 deny + 跳过备注收尾', () => {
  const step1 = resolveSkipAction(Q_TWO, 0, {}, {}, {});
  assert.equal(step1.action, 'advance');
  assert.equal(step1.nextIndex, 1);
  assert.equal(hasAnyAnswer(Q_TWO, step1.picks, step1.customs), false);

  const step2 = resolveSkipAction(Q_TWO, 1, step1.picks, step1.customs, step1.skipped);
  assert.equal(step2.action, 'submit');
  assert.equal(step2.submission.mode, 'deny');
  assert.equal(step2.submission.text, SKIP_ANSWER_TEXT);
  assert.equal(step2.submission.structured, undefined);
});

test('6. 回头改选（单选/多选）与输入自定义文本自动清除跳过态，纯空白输入不误清', () => {
  // 单选改选清除跳过态
  const c1 = applyChoice(1, 'Tailwind', false, {}, { 1: true });
  assert.deepEqual(c1.picks, { 1: 'Tailwind' });
  assert.deepEqual(c1.skipped, {});
  assert.equal(c1.wasSelected, false);
  assert.equal(questionStatus(1, c1.picks, {}, c1.skipped), 'answered');

  // 多选点选清除跳过态，连选多项拼接「、」
  const m1 = applyChoice(2, 'macOS', true, {}, { 2: true });
  assert.deepEqual(m1.picks, { 2: ['macOS'] });
  assert.deepEqual(m1.skipped, {});
  const m2 = applyChoice(2, 'Windows', true, m1.picks, m1.skipped);
  assert.equal(answerWith(2, m2.picks, {}), 'macOS、Windows');

  // 自定义输入：纯空白不清除跳过态，非空文本自动清除跳过态
  const iBlank = applyCustomInput(1, '   ', {}, { 1: true });
  assert.equal(isSkipped(1, iBlank.skipped), true);
  assert.equal(questionStatus(1, {}, iBlank.customs, iBlank.skipped), 'skipped');

  const iText = applyCustomInput(1, '自建方案', {}, { 1: true });
  assert.equal(isSkipped(1, iText.skipped), false);
  assert.equal(questionStatus(1, {}, iText.customs, iText.skipped), 'answered');
  assert.equal(answerWith(1, {}, iText.customs), '自建方案');
});

test('7. 单选自动提交与异步快照防竞态：前题跳过 + 末题单选满足 othersHandled，且传入 nextSkipped 后走 allow', () => {
  // Q1 已跳过，Q2 为末题单选：在 Q2 点选 Tailwind 时，其余题（Q1）已处理
  const skipped = { 0: true };
  const chosen = applyChoice(1, 'Tailwind', false, {}, skipped);
  assert.equal(othersHandled(Q_TWO, 1, chosen.picks, {}, chosen.skipped), true);
  assert.equal(allHandled(Q_TWO, chosen.picks, {}, chosen.skipped), true);

  const sub = buildAskSubmission(Q_TWO, chosen.picks, {}, chosen.skipped);
  assert.equal(sub.mode, 'allow');
  assert.deepEqual(sub.structured.answers, {
    '前端框架选型？': SKIP_ANSWER_TEXT,
    '样式方案？': 'Tailwind',
  });

  // 竞态防线：Q1 已回答，Q2 曾被跳过，回头在 Q2 单选 Tailwind 并使用 nextSkipped 覆盖快照
  const prevPicks = { 0: 'React' };
  const prevSkipped = { 1: true };
  const reselect = applyChoice(1, 'Tailwind', false, prevPicks, prevSkipped);
  assert.deepEqual(reselect.skipped, {});
  const sub2 = buildAskSubmission(Q_TWO, reselect.picks, {}, reselect.skipped);
  assert.equal(sub2.mode, 'allow');
  assert.deepEqual(sub2.structured.answers, {
    '前端框架选型？': 'React',
    '样式方案？': 'Tailwind',
  });
  // 即使极端情况下误传旧 skipped，真实回答也优先于 skipped
  const subStale = buildAskSubmission(Q_TWO, reselect.picks, {}, prevSkipped);
  assert.equal(subStale.structured.answers['样式方案？'], 'Tailwind');
});

test('8. 组合回答、空题集兜底与单题状态工具边界', () => {
  const picks = { 0: 'PostgreSQL', 2: ['macOS', 'Windows'] };
  const customs = { 0: '16+', 2: 'Docker' };
  const skipped = { 1: true };

  assert.equal(answerWith(0, picks, customs), 'PostgreSQL；16+');
  assert.equal(answerWith(1, picks, customs), '');
  assert.equal(answerWith(2, picks, customs), 'macOS、Windows；Docker');
  assert.equal(questionStatus(0, picks, customs, skipped), 'answered');
  assert.equal(questionStatus(1, picks, customs, skipped), 'skipped');
  assert.equal(questionStatus(2, picks, customs, skipped), 'answered');
  assert.equal(allHandled(Q_THREE, picks, customs, skipped), true);

  const sub = buildAskSubmission(Q_THREE, picks, customs, skipped);
  assert.equal(sub.mode, 'allow');
  assert.deepEqual(sub.structured.answers, {
    '选择数据库引擎？': 'PostgreSQL；16+',
    '是否接入 Redis？': SKIP_ANSWER_TEXT,
    '目标部署平台？': 'macOS、Windows；Docker',
  });

  // 空题集安全回退 deny
  const emptySub = buildAskSubmission([], {}, {}, {});
  assert.equal(emptySub.mode, 'deny');
  assert.equal(emptySub.structured, undefined);
  assert.equal(allHandled([], {}, {}, {}), false);
  assert.equal(firstUnhandled([], {}, {}, {}), -1);
  assert.equal(othersHandled([], 0, {}, {}, {}), false);
  assert.deepEqual(clearSkippedQuestion(0, undefined), {});
  assert.deepEqual(applySkipQuestion(0, undefined, undefined, undefined).skipped, { 0: true });
});

test('9. AskQuestionCard 源码接入契约：保持跳过按钮文案精确、IME 守卫与异步快照传参', () => {
  const src = readFileSync(ROOT + 'client/src/components/PermissionPrompt.jsx', 'utf8');
  const start = src.indexOf('function AskQuestionCard({');
  const end = src.indexOf('\nfunction BoundaryCard({', start);
  assert.ok(start > 0 && end > start, '应能定位 AskQuestionCard 组件');
  const card = src.slice(start, end);

  assert.match(card, />跳过<\/button>/, '跳过按钮文本须精确保持为「跳过」（兼容 r147 K4）');
  assert.match(card, /const submit = \(pOv, cOv, sOv\) =>/, 'submit 须支持覆盖快照参数 sOv');
  assert.match(card, /submit\(nextPicks, customs, nextSkipped\)/, '单选延迟自动提交须传入 nextSkipped 防止竞态');
  assert.match(card, /isImeReactKeydown\(e\)/, '自定义输入框 Enter 须保留 IME 守卫');
  assert.match(card, /resolveSkipAction\(questions, qi, picks, customs, skipped\)/, '跳过按钮须接入 resolveSkipAction');
  assert.match(card, /已跳过/, '回看已跳过题目须渲染已跳过状态提示');
});
