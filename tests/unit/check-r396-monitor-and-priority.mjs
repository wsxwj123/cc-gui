// r396 FEAT-02 & FEAT-04 白盒单元测试：
// 覆盖 bgTaskState / sessionMonitorState / priorityLayout 的正常、边界、迟滞防抖、
// 原型键污染免疫与跨会话隔离，以及 App/ChatInput/SessionMonitorDrawer/sessionStore/index.css 静态接线检查。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bgTaskStatusLabel } from '../../client/src/utils/bgTaskState.js';
import {
  collectLiveBgTaskIds,
  isBgTaskActive,
  isSideBranchActive,
  formatMonitorBadgeCount,
  partitionMonitorItems,
  createSessionMonitorState,
  reconcileSessionMonitorState,
  toggleGroupState,
} from '../../client/src/utils/sessionMonitorState.js';
import {
  HOME_COMPOSER_PRIORITY_ORDER,
  SESSION_COMPOSER_PRIORITY_ORDER,
  STATUS_PILLS_PRIORITY_ORDER,
  estimateTextWidthPx,
  computePriorityLayout,
  buildHomeComposerPriorityAttrs,
  buildSessionComposerPriorityAttrs,
  buildStatusPillsPriorityAttrs,
} from '../../client/src/utils/priorityLayout.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('=== check-r396-monitor-and-priority ===');

check('1. bgTaskStatusLabel 兼容 1/2/3 参数且区分运行中与空闲', () => {
  assert.equal(bgTaskStatusLabel('running'), '运行中');
  assert.equal(bgTaskStatusLabel('running', 'active', false), '运行中');
  assert.equal(bgTaskStatusLabel('running', 'idle', false), '空闲');
  assert.equal(bgTaskStatusLabel('running', 'idle', true), '运行中');
  assert.equal(bgTaskStatusLabel('done'), '已完成');
  assert.equal(bgTaskStatusLabel('failed'), '已失败');
  assert.equal(bgTaskStatusLabel('error'), '已失败');
  assert.equal(bgTaskStatusLabel('stopped'), '已停');
  assert.equal(bgTaskStatusLabel('killed'), '已停');
});

check('2. collectLiveBgTaskIds 跨会话隔离与多格式输入兼容', () => {
  const agents = [
    { kind: 'chat-process', sessionId: 'S-One', liveBgTasks: [{ toolUseId: 'tu1', taskId: 'sh1' }], movedTasks: [{ toolUseId: 'tu2', taskId: 'sh2' }] },
    { kind: 'chat-process', sessionId: 'S-Two', liveBgTasks: [{ toolUseId: 'tu_other' }] },
    { kind: 'worker', sessionId: 'S-One', liveBgTasks: [{ toolUseId: 'tu_worker' }] },
  ];
  const ids = collectLiveBgTaskIds(agents, 's-one');
  assert.deepEqual([...ids].sort(), ['sh1', 'sh2', 'tu1', 'tu2']);
  assert.equal(ids.has('tu_other'), false);
  assert.equal(ids.has('tu_worker'), false);
  assert.deepEqual([...collectLiveBgTaskIds(new Set(['x', '']))], ['x']);
  assert.deepEqual([...collectLiveBgTaskIds(['y', null])], ['y']);
  assert.equal(collectLiveBgTaskIds(null).size, 0);
});

check('3. isBgTaskActive 覆盖起跑/静默存活/僵尸/终态/跨会话', () => {
  const live = new Set(['tu-live', 'sh-live']);
  assert.equal(isBgTaskActive({ shellId: 'sh-new', status: 'running' }, live, 's1'), true);
  assert.equal(isBgTaskActive({ id: 'tu-live', status: 'running', livePhase: 'idle', sessionId: 's1' }, live, 's1'), true);
  assert.equal(isBgTaskActive({ id: 'other', shellId: 'sh-live', status: 'running', livePhase: 'idle', sessionId: 's1' }, live, 's1'), true);
  assert.equal(isBgTaskActive({ id: 'tu-dead', status: 'running', livePhase: 'idle', sessionId: 's1' }, live, 's1'), false);
  assert.equal(isBgTaskActive({ id: 'tu-live', status: 'done', livePhase: 'active', sessionId: 's1' }, live, 's1'), false);
  assert.equal(isBgTaskActive({ id: 'tu-live', status: 'running', livePhase: 'idle', sessionId: 's2' }, live, 's1'), false);
  assert.equal(isBgTaskActive({ status: 'running' }, live, 's1'), false);
});

check('4. isSideBranchActive / formatMonitorBadgeCount / partitionMonitorItems', () => {
  assert.equal(isSideBranchActive({ sessionId: 'B1', runningSessionIds: new Set(['b1']) }), true);
  assert.equal(isSideBranchActive({ sessionId: 'B2', backgroundSessions: { b2: true } }), true);
  assert.equal(isSideBranchActive({ sessionId: 'B3', pendingPermissions: [{ sessionId: 'b3' }] }), true);
  assert.equal(isSideBranchActive({ sessionId: 'B4', runningSessionIds: ['b1'], backgroundSessions: { b4: false } }), false);
  assert.equal(formatMonitorBadgeCount(0), '');
  assert.equal(formatMonitorBadgeCount(-1), '');
  assert.equal(formatMonitorBadgeCount(NaN), '');
  assert.equal(formatMonitorBadgeCount(7), '7');
  assert.equal(formatMonitorBadgeCount(99), '99');
  assert.equal(formatMonitorBadgeCount(100), '99+');
  const part = partitionMonitorItems([{ v: 1 }, { v: 2 }, { v: 3 }], (x) => x.v % 2 === 1);
  assert.deepEqual(part.active.map((x) => x.v), [1, 3]);
  assert.deepEqual(part.finished.map((x) => x.v), [2]);
});

check('5. sessionMonitorState 三分组状态机向后兼容', () => {
  const s0 = createSessionMonitorState(0, 0);
  const s1 = reconcileSessionMonitorState(s0, 0, 1);
  assert.equal(s1.bgtasks.open, true);
  assert.equal(reconcileSessionMonitorState(s1, 0, 1, 0), s1);
  const toggled = { ...s1, bgtasks: toggleGroupState(s1.bgtasks) };
  assert.equal(reconcileSessionMonitorState(toggled, 0, 1, 0).bgtasks.open, false);
});

check('6. priorityLayout 常量冻结、文本估算与退化优先级', () => {
  assert.equal(Object.isFrozen(HOME_COMPOSER_PRIORITY_ORDER), true);
  assert.equal(Object.isFrozen(SESSION_COMPOSER_PRIORITY_ORDER), true);
  assert.equal(Object.isFrozen(STATUS_PILLS_PRIORITY_ORDER), true);
  assert.equal(estimateTextWidthPx(''), 0);
  assert.equal(estimateTextWidthPx(null), 0);
  assert.equal(estimateTextWidthPx('中文测试') > estimateTextWidthPx('abcd'), true);

  const sessionRes = buildSessionComposerPriorityAttrs({
    containerWidth: 260,
    modelLabel: 'claude-sonnet-4-5',
    effortLabel: '高',
    has1m: true,
    permLabel: '默认权限',
    providerLabel: 'DeepSeek',
    providerUnavailable: true,
    sendLabel: '发送',
  });
  assert.equal(sessionRes.attrs['data-prio-hide-provider'], undefined, '失效态服务商徽章不得按 P3 隐藏');
  for (const k of Object.keys(sessionRes.attrs)) {
    assert.equal(k.startsWith('data-prio-'), true);
    assert.equal(k.startsWith('data-cgui-'), false);
  }

  const pillsRes = buildStatusPillsPriorityAttrs({
    containerWidth: 200,
    hasQueue: true,
    hasXs: true,
    hasMonitor: true,
    hasTodo: true,
    hasPlan: true,
    hasGoal: true,
  });
  assert.equal(pillsRes.attrs['data-prio-icon-goal'], '1');
  for (const k of Object.keys(pillsRes.attrs)) {
    assert.equal(k.startsWith('data-prio-'), true);
    assert.equal(k.startsWith('data-cgui-'), false);
  }

  const homeNarrow = buildHomeComposerPriorityAttrs({
    containerWidth: 380,
    projectLabel: '超长项目名称_用于验证先退化低优再截断P1_0123456789',
    modelLabel: 'deepseek-flash',
    effortLabel: '高',
    permLabel: '默认权限',
    branchLabel: 'feature/r396-compact-monitor',
    hasBranch: true,
  });
  assert.equal(homeNarrow.attrs['data-prio-hide-caret'], '1');
  assert.equal(homeNarrow.attrs['data-prio-icon-send'], '1');
});

check('7. computePriorityLayout 迟滞防抖与原型污染免疫', () => {
  const items = [
    { id: 'p1', priority: 1, fullWidth: 100, collapsedWidth: 40, canCollapse: false, allowTruncateLast: true },
    { id: 'caret', priority: 7, fullWidth: 40, collapsedWidth: 0 },
  ];
  const r1 = computePriorityLayout({ containerWidth: 143, items, gapPx: 4, hysteresisPx: 12 });
  assert.equal(r1.collapsedIds.has('caret'), true);
  const r2 = computePriorityLayout({ containerWidth: 147, items, gapPx: 4, hysteresisPx: 12, prevCollapsedIds: r1.collapsedIds });
  assert.equal(r2.collapsedIds.has('caret'), true);
  const r3 = computePriorityLayout({ containerWidth: 160, items, gapPx: 4, hysteresisPx: 12, prevCollapsedIds: r1.collapsedIds });
  assert.equal(r3.collapsedIds.has('caret'), false);

  const proto = computePriorityLayout({
    containerWidth: 10,
    items: [{ id: '__proto__', priority: 2, fullWidth: 50, collapsedWidth: 0 }],
  });
  assert.equal(proto.collapsedIds.has('__proto__'), true);
  assert.equal(({}).polluted, undefined);
});

check('8. 静态接线与 CSS 顺序检查', () => {
  const storeSrc = fs.readFileSync(path.join(ROOT, 'client/src/stores/sessionStore.js'), 'utf8');
  assert.match(storeSrc, /liveBgTaskIdsBySession\s*:\s*Object\.create\(null\)/);
  assert.match(storeSrc, /const nextLiveBgIds = new Map\(\);/);
  assert.match(storeSrc, /const finalizedLiveBgMap = Object\.create\(null\);/);
  for (const protoKey of ['toString', '__proto__', 'constructor']) {
    const ids = collectLiveBgTaskIds(
      [{ kind: 'chat-process', sessionId: protoKey, liveBgTasks: [{ toolUseId: `tu-${protoKey}` }] }],
      protoKey,
    );
    assert.deepEqual([...ids], [`tu-${protoKey}`]);
  }
  assert.equal(({}).polluted, undefined);
  const appSrc = fs.readFileSync(path.join(ROOT, 'client/src/App.jsx'), 'utf8');
  assert.match(appSrc, /buildHomeComposerPriorityAttrs/);
  assert.match(appSrc, /data-testid="project-selector"[\s\S]{0,600}className="inline-flex max-w-full/);
  const chatSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/ChatInput.jsx'), 'utf8');
  assert.match(chatSrc, /buildSessionComposerPriorityAttrs/);
  assert.match(chatSrc, /buildStatusPillsPriorityAttrs/);
  assert.match(chatSrc, /data-testid="session-monitor-badge"/);
  for (const cls of [
    'cgui-pill-label-goal',
    'cgui-pill-label-plan',
    'cgui-pill-label-todo',
    'cgui-pill-label-xs',
    'cgui-pill-label-queue',
    'cgui-pill-goal',
    'cgui-pill-plan',
    'cgui-pill-todo',
    'cgui-pill-xs',
    'cgui-pill-queue',
  ]) {
    assert.equal(chatSrc.includes(cls), true, `ChatInput.jsx 缺少胶囊类名: ${cls}`);
  }
  assert.match(chatSrc, /todoTotal\s*>\s*0/);
  assert.match(chatSrc, /visiblePlanCount\s*>\s*0/);
  assert.equal(/hasTodo:\s*!chatMode\s*&&\s*todos\.length\s*>\s*0/.test(chatSrc), false, '不应直接读取未判空的 todos.length');
  const drawerSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/SessionMonitorDrawer.jsx'), 'utf8');
  assert.match(drawerSrc, /session-monitor-subagents-finished-toggle/);
  assert.match(drawerSrc, /session-monitor-bgtasks-finished-toggle/);
  assert.equal(drawerSrc.includes('side-branches-finished-toggle'), false);
  const cssSrc = fs.readFileSync(path.join(ROOT, 'client/src/index.css'), 'utf8');
  for (const sel of [
    '[data-prio-icon-goal="1"] .cgui-pill-goal',
    '[data-prio-icon-plan="1"] .cgui-pill-plan',
    '[data-prio-icon-todo="1"] .cgui-pill-todo',
    '[data-prio-icon-xs="1"] .cgui-pill-xs',
    '[data-prio-icon-queue="1"] .cgui-pill-queue',
  ]) {
    assert.equal(cssSrc.includes(sel), true, `index.css 缺少纯图标 28px 选择器: ${sel}`);
  }
  const prioIdx = cssSrc.indexOf('[data-prio-hide-caret="1"]');
  const r383Idx = cssSrc.indexOf('[data-cgui-pane-split][data-pane-count]:not([data-pane-count="1"])');
  assert.equal(prioIdx > 0 && r383Idx > prioIdx, true, 'data-prio-* 规则必须位于 r383 分屏规则之前');
});

console.log(`check-r396-monitor-and-priority: ${passed} passed, 0 failed`);
