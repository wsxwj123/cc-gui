import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const USER_ECHO_URL = new URL('../../../client/src/utils/userEcho.js', import.meta.url).href;
const BG_TASK_STATE_URL = new URL('../../../client/src/utils/bgTaskState.js', import.meta.url).href;
const MONITOR_STATE_URL = new URL('../../../client/src/utils/sessionMonitorState.js', import.meta.url).href;
const STREAM_STATUS_URL = new URL('../../../client/src/utils/streamStatus.js', import.meta.url).href;
const PRIORITY_LAYOUT_URL = new URL('../../../client/src/utils/priorityLayout.js', import.meta.url).href;
const LOCAL_NOTICE_URL = new URL('../../../client/src/utils/localNotice.js', import.meta.url).href;

const CHAT_INPUT_PATH = path.resolve(__dirname, '../../../client/src/components/ChatInput.jsx');
const MONITOR_DRAWER_PATH = path.resolve(__dirname, '../../../client/src/components/SessionMonitorDrawer.jsx');
const TURN_BUBBLE_PATH = path.resolve(__dirname, '../../../client/src/components/TurnBubble.jsx');
const SUBAGENT_VIEW_PATH = path.resolve(__dirname, '../../../client/src/components/SubagentView.jsx');
const APP_PATH = path.resolve(__dirname, '../../../client/src/App.jsx');

function iso(ms) {
  return new Date(ms).toISOString();
}

function defaultTextOf(entry) {
  if (!entry) return '';
  if (typeof entry.text === 'string') return entry.text;
  if (typeof entry.content === 'string') return entry.content;
  if (Array.isArray(entry.content)) {
    return entry.content.map((b) => (typeof b === 'string' ? b : (b?.text || ''))).join('');
  }
  return '';
}

// ==================== 主题 1：BUG-01 控制命令气泡结清与隔离 ====================

test('T01 BUG-01: /compact 与带参 /compact 在非直播分隔线或后续排队用户消息出现后结清', async () => {
  const mod = await import(USER_ECHO_URL);
  assert.equal(typeof mod.isControlUserBubbleSettled, 'function', '缺少导出 isControlUserBubbleSettled');
  assert.equal(typeof mod.dropStaleUserEchoes, 'function', '缺少导出 dropStaleUserEchoes');

  const compactBubble = { type: 'user', text: '/compact', timestamp: iso(10_000), ownerKey: 'pane-a' };
  const compactWithArg = { type: 'user', text: '/compact 保留重点', timestamp: iso(10_000), ownerKey: 'pane-a' };

  const historyWithDivider = [
    { type: 'compact', timestamp: iso(10_000) },
  ];
  assert.equal(mod.isControlUserBubbleSettled(compactBubble, historyWithDivider, defaultTextOf), true);
  assert.equal(mod.isControlUserBubbleSettled(compactWithArg, historyWithDivider, defaultTextOf), true);
  assert.deepEqual(mod.dropStaleUserEchoes([compactBubble], historyWithDivider, defaultTextOf), []);

  const historyWithQueuedTurn = [
    { type: 'compact', timestamp: iso(10_500) },
    { type: 'user', text: '排队消息 M', timestamp: iso(11_000) },
    { type: 'turn', uuid: 't-m', timestamp: iso(11_200), content: '收到' },
  ];
  assert.equal(mod.isControlUserBubbleSettled(compactBubble, historyWithQueuedTurn, defaultTextOf), true);
  assert.equal(mod.isControlUserBubbleSettled(compactWithArg, historyWithQueuedTurn, defaultTextOf), true);
  assert.deepEqual(mod.dropStaleUserEchoes([compactBubble, compactWithArg], historyWithQueuedTurn, defaultTextOf), []);

  // 即使只有后续非并入普通用户消息（尚未写回分隔线）也应结清
  const historyOnlyNextUser = [
    { type: 'user', text: '排队消息 M', timestamp: iso(10_001) },
  ];
  assert.equal(mod.isControlUserBubbleSettled(compactBubble, historyOnlyNextUser, defaultTextOf), true);
});

test('T02 BUG-01: 旧压缩分隔线不误删新 /compact（严格零容差），_live 分隔线与非法时间不触发结清', async () => {
  const mod = await import(USER_ECHO_URL);
  assert.equal(typeof mod.isControlUserBubbleSettled, 'function', '缺少导出 isControlUserBubbleSettled');
  assert.equal(typeof mod.dropStaleUserEchoes, 'function', '缺少导出 dropStaleUserEchoes');

  const oldDividerHistory = [{ type: 'compact', timestamp: iso(10_000) }];
  // 1 秒后再次发起新的 /compact
  const newCompact = { type: 'user', text: '/compact', timestamp: iso(11_000), ownerKey: 'pane-a' };
  assert.equal(mod.isControlUserBubbleSettled(newCompact, oldDividerHistory, defaultTextOf), false);
  assert.deepEqual(mod.dropStaleUserEchoes([newCompact], oldDividerHistory, defaultTextOf), [newCompact]);

  // 仅早 1ms 也不应结清（严格无 -1500ms 容差）
  const slightlyEarlierDivider = [{ type: 'compact', timestamp: iso(10_999) }];
  assert.equal(mod.isControlUserBubbleSettled(newCompact, slightlyEarlierDivider, defaultTextOf), false);

  // 直播分隔线 _live: true 不触发结清
  const liveDividerHistory = [{ type: 'compact', _live: true, timestamp: iso(12_000) }];
  assert.equal(mod.isControlUserBubbleSettled(newCompact, liveDividerHistory, defaultTextOf), false);
  assert.deepEqual(mod.dropStaleUserEchoes([newCompact], liveDividerHistory, defaultTextOf), [newCompact]);

  // 非法时间戳安全返回 false
  const invalidTsCompact = { type: 'user', text: '/compact', timestamp: 'not-a-date', ownerKey: 'pane-a' };
  assert.equal(mod.isControlUserBubbleSettled(invalidTsCompact, [{ type: 'compact', timestamp: iso(99_000) }], defaultTextOf), false);
});

test('T03 BUG-01: /clear 仅在非并入后续 user 后结清，hasSettledRoundCompact 校验合法/非法 sinceTs', async () => {
  const mod = await import(USER_ECHO_URL);
  assert.equal(typeof mod.isControlUserBubbleSettled, 'function', '缺少导出 isControlUserBubbleSettled');
  assert.equal(typeof mod.hasSettledRoundCompact, 'function', '缺少导出 hasSettledRoundCompact');

  const clearEntry = { type: 'user', text: '/clear', timestamp: iso(20_000) };
  const clearWithArg = { type: 'user', text: '/clear hard', timestamp: iso(20_000) };

  // 仅出现并入引导消息（steered: true）不结清
  const onlySteered = [{ type: 'user', text: '补充一下', steered: true, timestamp: iso(21_000) }];
  assert.equal(mod.isControlUserBubbleSettled(clearEntry, onlySteered, defaultTextOf), false);
  assert.equal(mod.isControlUserBubbleSettled(clearWithArg, onlySteered, defaultTextOf), false);

  // 仅出现 compact 分隔线不结清 /clear
  const onlyCompact = [{ type: 'compact', timestamp: iso(21_000) }];
  assert.equal(mod.isControlUserBubbleSettled(clearEntry, onlyCompact, defaultTextOf), false);

  // 出现时间严格晚于气泡的非并入 user 才结清
  const nextUser = [{ type: 'user', text: '新对话第一句', timestamp: iso(20_001) }];
  assert.equal(mod.isControlUserBubbleSettled(clearEntry, nextUser, defaultTextOf), true);
  assert.equal(mod.isControlUserBubbleSettled(clearWithArg, nextUser, defaultTextOf), true);

  // hasSettledRoundCompact
  const hist = [
    { type: 'compact', _live: true, timestamp: iso(30_000) },
    { type: 'compact', timestamp: iso(25_000) },
  ];
  assert.equal(mod.hasSettledRoundCompact(hist, 25_000), true);
  assert.equal(mod.hasSettledRoundCompact(hist, 20_000), true);
  assert.equal(mod.hasSettledRoundCompact(hist, 25_001), false);
  assert.equal(mod.hasSettledRoundCompact(hist, 0), false);
  assert.equal(mod.hasSettledRoundCompact(hist, -1), false);
  assert.equal(mod.hasSettledRoundCompact(hist, Number.NaN), false);
  assert.equal(mod.hasSettledRoundCompact(hist, undefined), false);
});

test('T04 BUG-01: dropSettledControlUserBubbles 按 ownerKeys 隔离且无变化严格返回原引用', async () => {
  const mod = await import(USER_ECHO_URL);
  assert.equal(typeof mod.dropSettledControlUserBubbles, 'function', '缺少导出 dropSettledControlUserBubbles');

  const paneACompact = { type: 'user', text: '/compact', timestamp: iso(10_000), ownerKey: 'pane-a' };
  const paneBCompact = { type: 'user', text: '/compact', timestamp: iso(10_000), ownerKey: 'pane-b' };
  const paneANormal = { type: 'user', text: '继续排查', timestamp: iso(10_000), ownerKey: 'pane-a' };
  const localEntries = [paneACompact, paneBCompact, paneANormal];
  const history = [{ type: 'compact', timestamp: iso(12_000) }];

  // 只清理 pane-a 的已结清控制气泡，保留 pane-b 与普通消息
  const afterPaneA = mod.dropSettledControlUserBubbles(localEntries, history, {
    ownerKeys: 'pane-a',
    textOf: defaultTextOf,
  });
  assert.deepEqual(afterPaneA, [paneBCompact, paneANormal]);

  // 无命中时严格返回原数组引用 (===)
  const unsettledOnly = [{ type: 'user', text: '/compact', timestamp: iso(50_000), ownerKey: 'pane-a' }];
  const unchanged = mod.dropSettledControlUserBubbles(unsettledOnly, history, {
    ownerKeys: ['pane-a'],
    textOf: defaultTextOf,
  });
  assert.equal(unchanged, unsettledOnly);

  // settledByNewTurn: true 仅清匹配 ownerKeys 的控制气泡，不清普通消息或其他会话
  const afterNewTurn = mod.dropSettledControlUserBubbles(localEntries, [], {
    ownerKeys: ['pane-a'],
    textOf: defaultTextOf,
    settledByNewTurn: true,
  });
  assert.deepEqual(afterNewTurn, [paneBCompact, paneANormal]);
});

// ==================== 主题 2：FEAT-02 会话监控运行态、角标与折叠 ====================

test('T05 FEAT-02: bgTaskStatusLabel 正确映射终态与 livePhase/isServerAlive 组合', async () => {
  const mod = await import(BG_TASK_STATE_URL);
  assert.equal(typeof mod.bgTaskStatusLabel, 'function', '缺少导出 bgTaskStatusLabel');

  assert.equal(mod.bgTaskStatusLabel('running'), '运行中');
  assert.equal(mod.bgTaskStatusLabel('running', 'active', false), '运行中');
  assert.equal(mod.bgTaskStatusLabel('done'), '已完成');
  assert.equal(mod.bgTaskStatusLabel('failed'), '已失败');
  assert.equal(mod.bgTaskStatusLabel('error'), '已失败');
  assert.equal(mod.bgTaskStatusLabel('stopped'), '已停');
  assert.equal(mod.bgTaskStatusLabel('killed'), '已停');
  assert.equal(mod.bgTaskStatusLabel('running', 'idle', false), '空闲');
  assert.equal(mod.bgTaskStatusLabel('running', 'idle', true), '运行中');
});

test('T06 FEAT-02: collectLiveBgTaskIds 与 isBgTaskActive 覆盖起跑、静默存活、僵尸与跨会话隔离', async () => {
  const mod = await import(MONITOR_STATE_URL);
  assert.equal(typeof mod.collectLiveBgTaskIds, 'function', '缺少导出 collectLiveBgTaskIds');
  assert.equal(typeof mod.isBgTaskActive, 'function', '缺少导出 isBgTaskActive');

  const activeAgents = [
    {
      kind: 'chat-process',
      sessionId: 'Sess-ABC',
      liveBgTasks: [{ toolUseId: 'tu-1', taskId: 'task-1' }],
      movedTasks: [{ toolUseId: 'tu-2', taskId: 'shell-2' }],
    },
    {
      kind: 'chat-process',
      sessionId: 'other-session',
      liveBgTasks: [{ toolUseId: 'tu-other', taskId: 'task-other' }],
    },
    {
      kind: 'worker',
      sessionId: 'Sess-ABC',
      liveBgTasks: [{ toolUseId: 'tu-ignore' }],
    },
  ];

  const liveIds = mod.collectLiveBgTaskIds(activeAgents, 'sess-abc');
  assert.equal(liveIds instanceof Set, true);
  assert.deepEqual([...liveIds].sort(), ['shell-2', 'task-1', 'tu-1', 'tu-2']);

  // 兼容 Set / Array / null / undefined
  assert.deepEqual([...mod.collectLiveBgTaskIds(new Set(['a', '']))], ['a']);
  assert.deepEqual([...mod.collectLiveBgTaskIds(['b', null])], ['b']);
  assert.equal(mod.collectLiveBgTaskIds(null).size, 0);
  assert.equal(mod.collectLiveBgTaskIds(undefined).size, 0);

  // ① 刚起跑尚无 outputPath（仅有 shellId 或 command）→ true
  assert.equal(mod.isBgTaskActive({ shellId: 'sh-new', status: 'running', livePhase: 'starting' }, liveIds, 'sess-abc'), true);
  assert.equal(mod.isBgTaskActive({ command: 'npm test', status: 'running', livePhase: 'active' }, liveIds, 'sess-abc'), true);

  // ② livePhase === 'idle' 且命中权威存活集合（id 或 shellId）→ true
  assert.equal(mod.isBgTaskActive({ id: 'tu-1', status: 'running', livePhase: 'idle', sessionId: 'sess-abc' }, liveIds, 'sess-abc'), true);
  assert.equal(mod.isBgTaskActive({ id: 'x', shellId: 'shell-2', status: 'running', livePhase: 'idle', sessionId: 'sess-abc' }, liveIds, 'sess-abc'), true);

  // ③ livePhase === 'idle' 且未命中权威存活集合（僵尸条目）→ false
  assert.equal(mod.isBgTaskActive({ id: 'tu-zombie', shellId: 'sh-zombie', status: 'running', livePhase: 'idle', sessionId: 'sess-abc' }, liveIds, 'sess-abc'), false);

  // ④ 终态、空对象、无标识、或不同 sessionId → false
  assert.equal(mod.isBgTaskActive({ id: 'tu-1', status: 'done', livePhase: 'active', sessionId: 'sess-abc' }, liveIds, 'sess-abc'), false);
  assert.equal(mod.isBgTaskActive({ id: 'tu-1', status: 'failed', livePhase: 'active', sessionId: 'sess-abc' }, liveIds, 'sess-abc'), false);
  assert.equal(mod.isBgTaskActive({ id: 'tu-1', status: 'stopped', livePhase: 'active', sessionId: 'sess-abc' }, liveIds, 'sess-abc'), false);
  assert.equal(mod.isBgTaskActive(null, liveIds, 'sess-abc'), false);
  assert.equal(mod.isBgTaskActive({ status: 'running', livePhase: 'active' }, liveIds, 'sess-abc'), false);
  assert.equal(mod.isBgTaskActive({ id: 'tu-1', status: 'running', livePhase: 'idle', sessionId: 'other-session' }, liveIds, 'sess-abc'), false);
});

test('T07 FEAT-02: isSideBranchActive、formatMonitorBadgeCount 与 partitionMonitorItems 行为准确', async () => {
  const mod = await import(MONITOR_STATE_URL);
  assert.equal(typeof mod.isSideBranchActive, 'function', '缺少导出 isSideBranchActive');
  assert.equal(typeof mod.formatMonitorBadgeCount, 'function', '缺少导出 formatMonitorBadgeCount');
  assert.equal(typeof mod.partitionMonitorItems, 'function', '缺少导出 partitionMonitorItems');

  // isSideBranchActive（大小写不敏感）
  assert.equal(mod.isSideBranchActive({ sessionId: 'Branch-1', runningSessionIds: new Set(['branch-1']) }), true);
  assert.equal(mod.isSideBranchActive({ sessionId: 'Branch-2', backgroundSessions: { 'branch-2': true } }), true);
  assert.equal(mod.isSideBranchActive({ sessionId: 'Branch-3', pendingPermissions: [{ sessionId: 'branch-3' }] }), true);
  assert.equal(mod.isSideBranchActive({ sessionId: 'Branch-Done', runningSessionIds: new Set(['branch-1']), backgroundSessions: { 'branch-done': false }, pendingPermissions: [] }), false);
  assert.equal(mod.isSideBranchActive({ sessionId: '' }), false);

  // formatMonitorBadgeCount
  assert.equal(mod.formatMonitorBadgeCount(0), '');
  assert.equal(mod.formatMonitorBadgeCount(-5), '');
  assert.equal(mod.formatMonitorBadgeCount(Number.NaN), '');
  assert.equal(mod.formatMonitorBadgeCount(Number.POSITIVE_INFINITY), '');
  assert.equal(mod.formatMonitorBadgeCount(1), '1');
  assert.equal(mod.formatMonitorBadgeCount(99), '99');
  assert.equal(mod.formatMonitorBadgeCount(100), '99+');
  assert.equal(mod.formatMonitorBadgeCount(250), '99+');

  // partitionMonitorItems 保序拆分
  const items = [
    { id: 'a', active: false },
    { id: 'b', active: true },
    { id: 'c', active: false },
    { id: 'd', active: true },
  ];
  const parted = mod.partitionMonitorItems(items, (x) => x.active);
  assert.deepEqual(parted.active.map((x) => x.id), ['b', 'd']);
  assert.deepEqual(parted.finished.map((x) => x.id), ['a', 'c']);
});

test('T08 FEAT-02 契约: ChatInput.jsx 使用 session-monitor-badge 且移除冗余长文案', async () => {
  const src = fs.readFileSync(CHAT_INPUT_PATH, 'utf8');
  assert.match(src, /data-testid=["']session-monitor-toggle["']/, '缺少 session-monitor-toggle 标识');
  assert.match(src, /data-testid=["']session-monitor-badge["']/, '缺少 session-monitor-badge 角标标识');
  assert.match(src, /会话监控/, '缺少固定正文 "会话监控"');
  assert.equal(src.includes('会话监控 · 子智能体'), false, '不应再拼接 "会话监控 · 子智能体" 长串');
});

test('T09 FEAT-02 契约: SessionMonitorDrawer.jsx 含两处已结束折叠按钮、脉冲高亮且支线不折叠', async () => {
  const src = fs.readFileSync(MONITOR_DRAWER_PATH, 'utf8');
  assert.match(src, /data-testid=["']session-monitor-subagents-finished-toggle["']/, '缺少子智能体已结束折叠按钮');
  assert.match(src, /data-testid=["']session-monitor-bgtasks-finished-toggle["']/, '缺少后台任务已结束折叠按钮');
  assert.match(src, /bg-accent animate-pulse/, '后台任务运行态圆点缺少 bg-accent animate-pulse');
  assert.match(src, /text-accent/, '后台任务运行态文字缺少 text-accent');
  assert.equal(src.includes('side-branches-finished-toggle'), false, '支线会话组不应包含 finished-toggle');
});

// ==================== 主题 3：BUG-03 流式完成后自动收起 ====================

test('T10 BUG-03: shouldSettleWorkGroupsOnStreamEnd 仅在真正终态或主动停止时返回 true', async () => {
  const mod = await import(STREAM_STATUS_URL);
  assert.equal(typeof mod.shouldSettleWorkGroupsOnStreamEnd, 'function', '缺少导出 shouldSettleWorkGroupsOnStreamEnd');

  assert.equal(mod.shouldSettleWorkGroupsOnStreamEnd({ sawDoneEvent: true }), true);
  assert.equal(mod.shouldSettleWorkGroupsOnStreamEnd({ sawTopResult: true }), true);
  assert.equal(mod.shouldSettleWorkGroupsOnStreamEnd({ endedClean: true }), true);
  assert.equal(mod.shouldSettleWorkGroupsOnStreamEnd({ turnAborted: true }), true);
  assert.equal(mod.shouldSettleWorkGroupsOnStreamEnd({}), false);
  assert.equal(mod.shouldSettleWorkGroupsOnStreamEnd({
    sawDoneEvent: false,
    sawTopResult: false,
    endedClean: false,
    turnAborted: false,
  }), false);
});

test('T11 BUG-03: collectRoundTurnUuidsForSettle 完整去重收集流内、重接尾巴与已落盘本轮 turn uuid', async () => {
  const mod = await import(STREAM_STATUS_URL);
  assert.equal(typeof mod.collectRoundTurnUuidsForSettle, 'function', '缺少导出 collectRoundTurnUuidsForSettle');

  const persistedMessages = [
    { type: 'user', text: '上一轮问题', timestamp: iso(1_000) },
    { type: 'turn', uuid: 'old-turn', timestamp: iso(1_500) },
    { type: 'user', text: '本轮问题', timestamp: iso(5_000) },
    { type: 'turn', uuid: 'persisted-first', timestamp: iso(5_200) },
    { type: 'user', text: '并入引导', steered: true, timestamp: iso(5_500) },
    { type: 'turn', uuid: 'persisted-second', timestamp: iso(5_800) },
  ];

  const uuids = mod.collectRoundTurnUuidsForSettle({
    finalTurnUuid: 'final-u',
    streamOwnUuids: ['stream-u', 'persisted-first'],
    resultAssistantUuids: ['result-u'],
    roundUuids: ['round-u', 'final-u'],
    reattachActiveUuid: 'reattach-active-u',
    reattachTailUuid: 'reattach-tail-u',
    persistedMessages,
    roundStartTs: 0,
  });

  assert.equal(uuids.includes('old-turn'), false, '不应误收上一回合的历史 turn uuid');
  for (const expected of [
    'final-u',
    'stream-u',
    'result-u',
    'round-u',
    'reattach-active-u',
    'reattach-tail-u',
    'persisted-first',
    'persisted-second',
  ]) {
    assert.equal(uuids.includes(expected), true, `缺少应结算的 turn uuid: ${expected}`);
  }
  assert.equal(new Set(uuids).size, uuids.length, '返回结果不应包含重复 uuid');
});

test('T12 BUG-03: collectRoundTurnUuidsForSettle 边界（compact/task-notice/peer-message 重置起点与 roundStartTs）', async () => {
  const mod = await import(STREAM_STATUS_URL);
  assert.equal(typeof mod.collectRoundTurnUuidsForSettle, 'function', '缺少导出 collectRoundTurnUuidsForSettle');

  // compact 作为最新回合起点
  const afterCompact = mod.collectRoundTurnUuidsForSettle({
    persistedMessages: [
      { type: 'turn', uuid: 'before-compact', timestamp: iso(1_000) },
      { type: 'compact', timestamp: iso(2_000) },
      { type: 'turn', uuid: 'after-compact', timestamp: iso(2_500) },
    ],
  });
  assert.deepEqual(afterCompact, ['after-compact']);

  // roundStartTs > 0 覆盖过滤
  const byTs = mod.collectRoundTurnUuidsForSettle({
    persistedMessages: [
      { type: 'turn', uuid: 'too-early', timestamp: iso(4_999) },
      { type: 'turn', uuid: 'at-start', timestamp: iso(5_000) },
      { type: 'turn', uuid: 'later', timestamp: iso(6_000) },
    ],
    roundStartTs: 5_000,
  });
  assert.equal(byTs.includes('at-start'), true);
  assert.equal(byTs.includes('later'), true);
  assert.equal(byTs.includes('too-early'), false);

  // 空输入安全返回空数组
  assert.deepEqual(mod.collectRoundTurnUuidsForSettle({}), []);
});

test('T13 BUG-03 契约: TurnBubble.jsx 导出 TurnActiveContext，SubagentView.jsx 调用 settleLiveWorkGroupBucket', async () => {
  const turnSrc = fs.readFileSync(TURN_BUBBLE_PATH, 'utf8');
  assert.match(turnSrc, /export\s+(?:const|function|var|let)\s+TurnActiveContext\b/, 'TurnBubble.jsx 缺少导出 TurnActiveContext');
  assert.match(turnSrc, /turnActive/, 'TurnBubble.jsx 未在 CoworkBlocks 逻辑中使用 turnActive');

  const subSrc = fs.readFileSync(SUBAGENT_VIEW_PATH, 'utf8');
  assert.match(subSrc, /settleLiveWorkGroupBucket\s*\(/, 'SubagentView.jsx 未调用 settleLiveWorkGroupBucket');
});

// ==================== 主题 4：FEAT-04 窄宽优先级退化纯图标 ====================

test('T14 FEAT-04: 优先级常量顺序严格符合接口契约且全部冻结', async () => {
  const mod = await import(PRIORITY_LAYOUT_URL);
  assert.deepEqual(mod.HOME_COMPOSER_PRIORITY_ORDER, ['project', 'model', 'perm', 'effort', 'branch', 'send', 'caret']);
  assert.deepEqual(mod.SESSION_COMPOSER_PRIORITY_ORDER, ['model', 'perm', 'provider', 'effort', 'send', 'caret']);
  assert.deepEqual(mod.STATUS_PILLS_PRIORITY_ORDER, ['queue', 'xs', 'monitor', 'todo', 'plan', 'goal']);
  assert.equal(Object.isFrozen(mod.HOME_COMPOSER_PRIORITY_ORDER), true);
  assert.equal(Object.isFrozen(mod.SESSION_COMPOSER_PRIORITY_ORDER), true);
  assert.equal(Object.isFrozen(mod.STATUS_PILLS_PRIORITY_ORDER), true);
});

test('T15 FEAT-04: estimateTextWidthPx 解耦 DOM、空/非法返回 0 且中文宽度大于等长 ASCII', async () => {
  const mod = await import(PRIORITY_LAYOUT_URL);
  assert.equal(typeof mod.estimateTextWidthPx, 'function');

  assert.equal(mod.estimateTextWidthPx(''), 0);
  assert.equal(mod.estimateTextWidthPx(null), 0);
  assert.equal(mod.estimateTextWidthPx(undefined), 0);
  assert.equal(mod.estimateTextWidthPx(12345), 0);
  assert.equal(mod.estimateTextWidthPx({}), 0);

  const cjk = mod.estimateTextWidthPx('项目文件夹', { fontPx: 13 });
  const ascii = mod.estimateTextWidthPx('abcde', { fontPx: 13 });
  assert.equal(cjk > ascii, true, `中文估算宽(${cjk})应大于等字符数 ASCII(${ascii})`);
  assert.equal(mod.estimateTextWidthPx('项目文件夹', { fontPx: 13 }), cjk, '同一输入应确定性返回');
  assert.equal(mod.estimateTextWidthPx('abcde', { fontPx: 16 }) > ascii, true, 'fontPx 增大宽度应单调增大');
});

test('T16 FEAT-04: computePriorityLayout 严格按低优到高优退化且仅全部退化后允许截断 P1', async () => {
  const mod = await import(PRIORITY_LAYOUT_URL);
  assert.equal(typeof mod.computePriorityLayout, 'function');

  const items = [
    { id: 'project', priority: 1, fullWidth: 260, collapsedWidth: 40, canCollapse: false, allowTruncateLast: true },
    { id: 'model', priority: 2, fullWidth: 100, collapsedWidth: 28 },
    { id: 'perm', priority: 3, fullWidth: 80, collapsedWidth: 28 },
    { id: 'effort', priority: 4, fullWidth: 60, collapsedWidth: 0 },
    { id: 'branch', priority: 5, fullWidth: 90, collapsedWidth: 28 },
    { id: 'send', priority: 6, fullWidth: 70, collapsedWidth: 32 },
    { id: 'caret', priority: 7, fullWidth: 20, collapsedWidth: 0 },
  ];

  // 宽屏充足：零退化零截断
  const wide = mod.computePriorityLayout({ containerWidth: 900, items, gapPx: 4, hysteresisPx: 12 });
  assert.equal(wide.collapsedIds.size, 0);
  assert.equal(wide.truncateId, null);

  // 逐步缩窄：从 caret -> send -> branch -> effort -> perm -> model
  const expectedOrder = ['caret', 'send', 'branch', 'effort', 'perm', 'model'];
  let prevLen = -1;
  let seenFullCollapse = false;
  for (let w = 680; w >= 180; w -= 20) {
    const res = mod.computePriorityLayout({ containerWidth: w, items, gapPx: 4, hysteresisPx: 0 });
    assert.equal(res.collapsedIds.size >= prevLen, true, `宽度 ${w} 下退化项数不应回退`);
    prevLen = res.collapsedIds.size;
    // 验证前缀匹配优先级退化顺序
    for (let i = 0; i < res.collapsedIds.size; i += 1) {
      assert.equal(res.collapsedIds.has(expectedOrder[i]), true, `宽度 ${w} 下应先退化 ${expectedOrder[i]}`);
    }
    // 只要还有低优项未退化，truncateId 必为 null
    if (res.collapsedIds.size < expectedOrder.length) {
      assert.equal(res.truncateId, null, `宽度 ${w} 仍有未退化项时不得提前截断项目名`);
    } else {
      seenFullCollapse = true;
    }
  }
  assert.equal(seenFullCollapse, true, '窄屏测试应覆盖到全部可退化项退化态');

  // 极端窄屏：除 P1 外全退化后仍放不下，truncateId === 'project'
  const tiny = mod.computePriorityLayout({ containerWidth: 220, items, gapPx: 4, hysteresisPx: 12 });
  assert.equal(tiny.collapsedIds.size, expectedOrder.length);
  assert.equal(tiny.truncateId, 'project');
});

test('T17 FEAT-04: computePriorityLayout 迟滞防抖、非法宽度降级与原型键污染免疫', async () => {
  const mod = await import(PRIORITY_LAYOUT_URL);
  assert.equal(typeof mod.computePriorityLayout, 'function');

  const pair = [
    { id: 'project', priority: 1, fullWidth: 100, collapsedWidth: 40, canCollapse: false, allowTruncateLast: true },
    { id: 'caret', priority: 7, fullWidth: 40, collapsedWidth: 0 },
  ];
  // 刚好 144 可放下两项；143 应退化 caret
  const collapsed = mod.computePriorityLayout({ containerWidth: 143, items: pair, gapPx: 4, hysteresisPx: 12 });
  assert.equal(collapsed.collapsedIds.has('caret'), true);

  // 临界宽度 +4px（147 < 144 + 12）：仍保持退化防闪烁
  const withinHysteresis = mod.computePriorityLayout({
    containerWidth: 147,
    items: pair,
    gapPx: 4,
    hysteresisPx: 12,
    prevCollapsedIds: collapsed.collapsedIds,
  });
  assert.equal(withinHysteresis.collapsedIds.has('caret'), true);

  // 超过迟滞余量（160 >= 144 + 12）：恢复展开
  const aboveHysteresis = mod.computePriorityLayout({
    containerWidth: 160,
    items: pair,
    gapPx: 4,
    hysteresisPx: 12,
    prevCollapsedIds: collapsed.collapsedIds,
  });
  assert.equal(aboveHysteresis.collapsedIds.has('caret'), false);

  // 非法/零宽度安全降级
  for (const badWidth of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
    const res = mod.computePriorityLayout({ containerWidth: badWidth, items: pair });
    assert.equal(res.collapsedIds.size, 0);
    assert.equal(res.truncateId, null);
  }

  // 原型污染免疫
  const protoItems = [
    { id: '__proto__', priority: 2, fullWidth: 120, collapsedWidth: 0 },
    { id: 'constructor', priority: 3, fullWidth: 120, collapsedWidth: 0 },
    { id: 'toString', priority: 4, fullWidth: 120, collapsedWidth: 0 },
  ];
  const protoRes = mod.computePriorityLayout({ containerWidth: 50, items: protoItems });
  assert.equal(protoRes.collapsedIds instanceof Set, true);
  assert.equal(({}).polluted, undefined);
});

test('T18 FEAT-04: buildHomeComposerPriorityAttrs 输出 data-prio-* 且零 data-cgui-* 属性', async () => {
  const mod = await import(PRIORITY_LAYOUT_URL);
  assert.equal(typeof mod.buildHomeComposerPriorityAttrs, 'function');

  const wide = mod.buildHomeComposerPriorityAttrs({
    containerWidth: 1200,
    projectLabel: '我的项目',
    modelLabel: 'Claude Sonnet',
    effortLabel: 'High',
    has1m: true,
    permLabel: '默认权限',
    branchLabel: 'main',
    hasBranch: true,
    sendLabel: '发送',
  });
  assert.equal(wide.collapsedIds.size, 0);
  assert.equal(wide.truncateId, null);
  for (const key of Object.keys(wide.attrs || {})) {
    assert.equal(key.startsWith('data-cgui-'), false, `不应包含 data-cgui-* 属性: ${key}`);
  }

  const narrow = mod.buildHomeComposerPriorityAttrs({
    containerWidth: 260,
    projectLabel: '超长项目名称_用于验证极端窄屏下其余所有低优项全退化后才单行省略项目名_0123456789',
    modelLabel: 'Claude Sonnet 4.5',
    effortLabel: 'High',
    has1m: true,
    permLabel: '自动批准',
    branchLabel: 'feature/r396-compact-monitor',
    hasBranch: true,
    sendLabel: '发送',
    isSplit: true,
  });
  assert.equal(narrow.attrs['data-prio-hide-caret'], '1');
  assert.equal(narrow.attrs['data-prio-icon-send'], '1');
  for (const key of Object.keys(narrow.attrs || {})) {
    assert.equal(key.startsWith('data-prio-'), true, `属性必须使用 data-prio-* 命名空间: ${key}`);
    assert.equal(key.startsWith('data-cgui-'), false, `不应包含 data-cgui-* 属性: ${key}`);
  }
});

// ==================== 相邻既有功能回归（改动前必须 PASS） ====================

test('T19 回归: userEcho.dropStaleUserEchoes 对普通消息去重与防误删保持不变', async () => {
  const { dropStaleUserEchoes } = await import(USER_ECHO_URL);
  const diffMsg = { type: 'user', text: '继续排查', timestamp: iso(10_000) };
  const histWithCompactAndOther = [
    { type: 'compact', timestamp: iso(9_000) },
    { type: 'user', text: '另一条消息', timestamp: iso(11_000) },
    { type: 'turn', uuid: 't1', timestamp: iso(11_200), content: 'ok' },
  ];
  assert.deepEqual(dropStaleUserEchoes([diffMsg], histWithCompactAndOther, defaultTextOf), [diffMsg]);

  // 同文本历史推进正常去重
  const sameTextOld = { type: 'user', text: '你好', timestamp: iso(10_000) };
  const histSameTextLater = [
    { type: 'user', text: '你好', timestamp: iso(10_500) },
    { type: 'turn', uuid: 't-reply', timestamp: iso(11_000), content: '收到' },
  ];
  assert.deepEqual(dropStaleUserEchoes([sameTextOld], histSameTextLater, defaultTextOf), []);

  // 后发同文本消息正常保留
  const sameTextNew = { type: 'user', text: '你好', timestamp: iso(20_000) };
  assert.deepEqual(dropStaleUserEchoes([sameTextNew], histSameTextLater, defaultTextOf), [sameTextNew]);
});

test('T20 回归: sessionMonitorState 三分组状态机 2/3 参数兼容、0→1 自展、手动折叠与引用相等性', async () => {
  const { createSessionMonitorState, reconcileSessionMonitorState, toggleGroupState } = await import(MONITOR_STATE_URL);
  const init2 = createSessionMonitorState(0, 0);
  assert.equal(init2.subagents.open, false);
  assert.equal(init2.bgtasks.open, false);
  assert.equal(init2.sideBranches.open, false);

  const init3 = createSessionMonitorState(1, 0, 2);
  assert.equal(init3.subagents.open, true);
  assert.equal(init3.bgtasks.open, false);
  assert.equal(init3.sideBranches.open, true);

  // 2 参数兼容：0 → 1 自动展开
  const s1 = reconcileSessionMonitorState(init2, 1, 0);
  assert.equal(s1.subagents.open, true);
  assert.equal(s1.bgtasks.open, false);
  assert.equal(s1.sideBranches.open, false);

  // 无变化返回原引用
  const s1Same = reconcileSessionMonitorState(s1, 1, 0, 0);
  assert.equal(s1Same, s1);

  // 手动折叠记忆：计数维持 1 时不被强行重展
  const manuallyCollapsed = {
    ...s1,
    subagents: toggleGroupState(s1.subagents),
  };
  assert.equal(manuallyCollapsed.subagents.open, false);
  const s2 = reconcileSessionMonitorState(manuallyCollapsed, 1, 0, 0);
  assert.equal(s2.subagents.open, false);
});

// ==================== 主题 5：BUG-05 排队/转后台不自动展开折叠条 ====================

test('T21 BUG-05: resolveWorkGroupDefaultOpen 不因 hasMoved 自动展开，且 TurnBubble.jsx 移除 hasMovedCommand', async () => {
  const { resolveWorkGroupDefaultOpen } = await import(STREAM_STATUS_URL);
  assert.equal(typeof resolveWorkGroupDefaultOpen, 'function', '缺少导出 resolveWorkGroupDefaultOpen');

  // hostMode / turnActive / 历史态 activeKey: null 下无论 hasMoved 为 true/false 均返回 false
  for (const hasMoved of [false, true]) {
    assert.equal(
      resolveWorkGroupDefaultOpen({ hostMode: true, turnActive: false, segKey: 'g1', activeKey: 'g1', hasMoved }),
      false,
      `hostMode=true, hasMoved=${hasMoved} 应返回 false`,
    );
    assert.equal(
      resolveWorkGroupDefaultOpen({ hostMode: false, turnActive: true, segKey: 'g1', activeKey: 'g1', hasMoved }),
      false,
      `turnActive=true, hasMoved=${hasMoved} 应返回 false`,
    );
    assert.equal(
      resolveWorkGroupDefaultOpen({ hostMode: false, turnActive: false, segKey: 'g1', activeKey: null, hasMoved }),
      false,
      `activeKey=null, hasMoved=${hasMoved} 应返回 false`,
    );
    assert.equal(
      resolveWorkGroupDefaultOpen({ hostMode: false, turnActive: false, segKey: 'g1', activeKey: undefined, hasMoved }),
      false,
      `activeKey=undefined, hasMoved=${hasMoved} 应返回 false`,
    );
    assert.equal(
      resolveWorkGroupDefaultOpen({ hostMode: false, turnActive: false, segKey: 'g1', activeKey: 'g2', hasMoved }),
      false,
      `segKey!==activeKey, hasMoved=${hasMoved} 应返回 false`,
    );
  }

  // 仅非宿主、非 turnActive、activeKey 有效且 segKey === activeKey 返回 true
  assert.equal(
    resolveWorkGroupDefaultOpen({ hostMode: false, turnActive: false, segKey: 'g1', activeKey: 'g1', hasMoved: false }),
    true,
  );
  assert.equal(
    resolveWorkGroupDefaultOpen({ hostMode: false, turnActive: false, segKey: 'g1', activeKey: 'g1', hasMoved: true }),
    true,
  );

  // TurnBubble.jsx 公开契约：调用 resolveWorkGroupDefaultOpen 且不再使用/导入 hasMovedCommand
  const turnBubbleSrc = fs.readFileSync(TURN_BUBBLE_PATH, 'utf8');
  assert.match(turnBubbleSrc, /\bresolveWorkGroupDefaultOpen\s*\(/, 'TurnBubble.jsx 未调用 resolveWorkGroupDefaultOpen');
  assert.doesNotMatch(turnBubbleSrc, /\bhasMovedCommand\b/, 'TurnBubble.jsx 不应再使用或残留导入 hasMovedCommand');
});

// ==================== 主题 6：SEC-06 拒绝/熔断提示跨会话归属 fail-closed 隔离 ====================

test('T22 SEC-06: anchorTurnDenials 与 placeAnchoredDenials 在显式传入 ownerKeys 时严格 fail-closed 隔离', async () => {
  const { anchorTurnDenials, placeAnchoredDenials } = await import(LOCAL_NOTICE_URL);
  assert.equal(typeof anchorTurnDenials, 'function', '缺少导出 anchorTurnDenials');
  assert.equal(typeof placeAnchoredDenials, 'function', '缺少导出 placeAnchoredDenials');

  const hist = [{ type: 'turn', uuid: 'turn-1', timestamp: iso(10_000), content: 'ok' }];

  // ① anchorTurnDenials：显式传入 ownerKeys 时 fail-closed
  const rawChat = [
    { id: 'd-match', type: 'denial', ownerKey: 'sess-current', text: 'match', timestamp: iso(11_000) },
    { id: 'd-other', type: 'denial', ownerKey: 'sess-other', text: 'other', timestamp: iso(11_100) },
    { id: 'd-missing', type: 'denial', text: 'missing', timestamp: iso(11_200) },
    { id: 'd-empty', type: 'denial-circuit-open', ownerKey: '', text: 'empty', timestamp: iso(11_300) },
  ];

  const anchoredFiltered = anchorTurnDenials(rawChat, hist, 0, { ownerKeys: ['sess-current'] });
  const byIdFiltered = Object.fromEntries(anchoredFiltered.map((e) => [e.id, e]));
  assert.equal(byIdFiltered['d-match'].anchorUuid, 'turn-1', '匹配 ownerKey 的条目应被锚定');
  assert.equal(byIdFiltered['d-other'].anchorUuid, undefined, '不匹配 ownerKey 的条目不得被锚定');
  assert.equal(byIdFiltered['d-missing'].anchorUuid, undefined, '缺失 ownerKey 的条目不得被锚定');
  assert.equal(byIdFiltered['d-empty'].anchorUuid, undefined, '空 ownerKey 的条目不得被锚定');

  // 空 ownerKeys: [] 全部 fail-closed 不锚定
  const anchoredEmptyKeys = anchorTurnDenials(rawChat, hist, 0, { ownerKeys: [] });
  for (const e of anchoredEmptyKeys) {
    assert.equal(e.anchorUuid, undefined, `ownerKeys=[] 时条目 ${e.id} 不得被锚定`);
  }

  // 不传 ownerKeys 时保持既有行为（缺失/不匹配 ownerKey 仍可锚定）
  const anchoredLegacy = anchorTurnDenials(rawChat, hist, 0);
  for (const e of anchoredLegacy) {
    assert.equal(e.anchorUuid, 'turn-1', `未传 ownerKeys 时条目 ${e.id} 应保持既有锚定行为`);
  }

  // ② placeAnchoredDenials：多个不同 ownerKey 及缺失 ownerKey 指向同一 anchorUuid
  const anchoredCandidates = [
    { id: 'p-current', type: 'denial', ownerKey: 'sess-current', anchorUuid: 'turn-1', text: 'cur', timestamp: iso(11_000) },
    { id: 'p-other', type: 'denial-circuit-open', ownerKey: 'sess-other', anchorUuid: 'turn-1', text: 'oth', timestamp: iso(11_100) },
    { id: 'p-missing', type: 'denial', anchorUuid: 'turn-1', text: 'mis', timestamp: iso(11_200) },
  ];
  const res = placeAnchoredDenials(hist, anchoredCandidates, { ownerKeys: ['sess-current'] });
  const insertedIds = res.list.filter((m) => m.id).map((m) => m.id);
  assert.deepEqual(insertedIds, ['p-current'], '仅应插入属于 sess-current 的拒绝提示');
  assert.equal(res.placed.size, 1);

  // 全部不属于当前会话时返回原 historyList 引用且 placed.size === 0
  const onlyOther = anchoredCandidates.filter((e) => e.ownerKey !== 'sess-current');
  const resNone = placeAnchoredDenials(hist, onlyOther, { ownerKeys: ['sess-current'] });
  assert.equal(resNone.list, hist, '无归属当前会话条目时必须返回原 historyList 引用');
  assert.equal(resNone.placed.size, 0);

  const resEmptyKeys = placeAnchoredDenials(hist, anchoredCandidates, { ownerKeys: [] });
  assert.equal(resEmptyKeys.list, hist, 'ownerKeys=[] 时必须返回原 historyList 引用');
  assert.equal(resEmptyKeys.placed.size, 0);
});

test('T23 SEC-06 契约: App.jsx 中 denialPlacement 使用 visibleChat 而非未过滤的 chatMessages', () => {
  const appSrc = fs.readFileSync(APP_PATH, 'utf8');
  assert.match(
    appSrc,
    /const\s+denialPlacement\s*=\s*useMemo\s*\(\s*\(\)\s*=>\s*placeAnchoredDenials\s*\(\s*peerPlacement\.list\s*,\s*visibleChat\s*\)\s*,\s*\[\s*peerPlacement\.list\s*,\s*visibleChat\s*\]\s*\)/,
    'App.jsx 中 denialPlacement 必须使用 placeAnchoredDenials(peerPlacement.list, visibleChat) 且依赖 [peerPlacement.list, visibleChat]',
  );
  assert.doesNotMatch(
    appSrc,
    /placeAnchoredDenials\s*\(\s*[^,]+,\s*chatMessages\b/,
    'App.jsx 不得向 placeAnchoredDenials 传入未过滤归属的 chatMessages',
  );
});
