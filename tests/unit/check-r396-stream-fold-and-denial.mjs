#!/usr/bin/env node
// r396 白盒单元测试：BUG-01 压缩/清空命令气泡结清、BUG-03 回合结束自动收起、
// BUG-05 排队转后台防误展、SEC-06 拒绝与熔断提示 fail-closed 跨会话归属隔离。
// node tests/unit/check-r396-stream-fold-and-denial.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

const {
  dropStaleUserEchoes,
  isControlUserBubbleSettled,
  dropSettledControlUserBubbles,
  hasSettledRoundCompact,
} = await import('../../client/src/utils/userEcho.js');

const {
  shouldSettleWorkGroupsOnStreamEnd,
  collectRoundTurnUuidsForSettle,
  resolveWorkGroupDefaultOpen,
} = await import('../../client/src/utils/streamStatus.js');

const {
  anchorTurnDenials,
  placeAnchoredDenials,
  pruneRewoundDenials,
} = await import('../../client/src/utils/localNotice.js');

const iso = (ms) => new Date(ms).toISOString();
const textOf = (m) => (Array.isArray(m?.text) ? m.text.join('') : (m?.text || ''));

// ── 1. BUG-01 userEcho.js ───────────────────────────────────────────────
{
  const c1 = { type: 'user', text: '/compact', timestamp: iso(10_000), ownerKey: 'a' };
  const c2 = { type: 'user', text: '  /COMPACT 保留核心  ', timestamp: iso(10_000), ownerKey: 'a' };
  const clr = { type: 'user', text: '/clear', timestamp: iso(10_000), ownerKey: 'a' };
  const norm = { type: 'user', text: '普通消息', timestamp: iso(10_000), ownerKey: 'a' };

  // 严格零容差：早 1ms 不结清，相等立即结清
  assert.equal(isControlUserBubbleSettled(c1, [{ type: 'compact', timestamp: iso(9_999) }], textOf), false);
  assert.equal(isControlUserBubbleSettled(c1, [{ type: 'compact', timestamp: iso(10_000) }], textOf), true);
  assert.equal(isControlUserBubbleSettled(c2, [{ type: 'compact', timestamp: iso(10_000) }], textOf), true);
  // 直播分隔线 _live 不结清
  assert.equal(isControlUserBubbleSettled(c1, [{ type: 'compact', _live: true, timestamp: iso(15_000) }], textOf), false);
  // /clear 仅在后续非并入普通 user (> entryTs) 时结清
  assert.equal(isControlUserBubbleSettled(clr, [{ type: 'compact', timestamp: iso(20_000) }], textOf), false);
  assert.equal(isControlUserBubbleSettled(clr, [{ type: 'user', text: '引导', steered: true, timestamp: iso(20_000) }], textOf), false);
  assert.equal(isControlUserBubbleSettled(clr, [{ type: 'user', text: '同一毫秒', timestamp: iso(10_000) }], textOf), false);
  assert.equal(isControlUserBubbleSettled(clr, [{ type: 'user', text: '新回合', timestamp: iso(10_001) }], textOf), true);
  // 普通消息不受影响
  assert.equal(isControlUserBubbleSettled(norm, [{ type: 'compact', timestamp: iso(20_000) }], textOf), false);
  assert.equal(isControlUserBubbleSettled(null, [{ type: 'compact', timestamp: iso(20_000) }], textOf), false);
  assert.equal(isControlUserBubbleSettled({ type: 'user', text: '/compact', timestamp: 'bad' }, [{ type: 'compact', timestamp: iso(20_000) }], textOf), false);

  // hasSettledRoundCompact
  const hist = [
    { type: 'compact', _live: true, timestamp: iso(90_000) },
    { type: 'compact', timestamp: iso(50_000) },
  ];
  assert.equal(hasSettledRoundCompact(hist, 50_000), true);
  assert.equal(hasSettledRoundCompact(hist, 50_001), false);
  assert.equal(hasSettledRoundCompact(hist, 0), false);
  assert.equal(hasSettledRoundCompact([], 1000), false);

  // dropSettledControlUserBubbles: ownerKeys 隔离与原引用 ===
  const other = { type: 'user', text: '/compact', timestamp: iso(10_000), ownerKey: 'b' };
  const list = [c1, other, norm];
  const filtered = dropSettledControlUserBubbles(list, [{ type: 'compact', timestamp: iso(11_000) }], {
    ownerKeys: ['a'],
    textOf,
  });
  assert.deepEqual(filtered, [other, norm]);
  const sameRef = dropSettledControlUserBubbles(list, [{ type: 'compact', timestamp: iso(9_000) }], {
    ownerKeys: ['a'],
    textOf,
  });
  assert.equal(sameRef, list);

  // settledByNewTurn 仅清本会话控制命令气泡
  assert.deepEqual(
    dropSettledControlUserBubbles(list, [], { ownerKeys: 'a', textOf, settledByNewTurn: true }),
    [other, norm],
  );
  // M1 fail-closed: 显式传入 ownerKeys: [] 时绝不删除且返回原引用
  assert.equal(
    dropSettledControlUserBubbles(list, [{ type: 'compact', timestamp: iso(11_000) }], {
      ownerKeys: [],
      textOf,
      settledByNewTurn: true,
    }),
    list,
  );
  // M1 fail-closed: 显式传入 ownerKeys: ['pane-a'] + settledByNewTurn 时，缺失/空 ownerKey 控制气泡不被误删
  const noOwnerCompact = { type: 'user', text: '/compact', timestamp: iso(10_000) };
  const emptyOwnerCompact = { type: 'user', text: '/compact', timestamp: iso(10_000), ownerKey: '' };
  const paneACompact = { type: 'user', text: '/compact', timestamp: iso(10_000), ownerKey: 'pane-a' };
  assert.deepEqual(
    dropSettledControlUserBubbles([noOwnerCompact, emptyOwnerCompact, paneACompact], [], {
      ownerKeys: ['pane-a'],
      textOf,
      settledByNewTurn: true,
    }),
    [noOwnerCompact, emptyOwnerCompact],
  );

  // dropStaleUserEchoes 接入控制命令结清
  assert.deepEqual(dropStaleUserEchoes([c1, norm], [{ type: 'compact', timestamp: iso(10_000) }], textOf), [norm]);
}

// ── 2. BUG-03 & BUG-05 streamStatus.js ──────────────────────────────────
{
  assert.equal(shouldSettleWorkGroupsOnStreamEnd({}), false);
  assert.equal(shouldSettleWorkGroupsOnStreamEnd({ sawDoneEvent: true }), true);
  assert.equal(shouldSettleWorkGroupsOnStreamEnd({ sawTopResult: true }), true);
  assert.equal(shouldSettleWorkGroupsOnStreamEnd({ endedClean: true }), true);
  assert.equal(shouldSettleWorkGroupsOnStreamEnd({ turnAborted: true }), true);

  const hist = [
    { type: 'user', text: '旧问题', timestamp: iso(1_000) },
    { type: 'turn', uuid: 't-old', timestamp: iso(1_200) },
    { type: 'task-notice', timestamp: iso(2_000) },
    { type: 'turn', uuid: 't-new-1', timestamp: iso(2_100) },
    { type: 'user', text: '中途并入', steered: true, timestamp: iso(2_200) },
    { type: 'turn', uuid: 't-new-2', timestamp: iso(2_300) },
  ];
  const collected = collectRoundTurnUuidsForSettle({
    finalTurnUuid: 'chat-assistant-1',
    streamOwnUuids: ['t-new-1', 's-1'],
    resultAssistantUuids: ['r-1'],
    roundUuids: ['ru-1'],
    reattachActiveUuid: 're-a',
    reattachTailUuid: 'reattach-tail:sess-1',
    persistedMessages: hist,
  });
  assert.equal(collected.includes('t-old'), false);
  for (const k of ['chat-assistant-1', 't-new-1', 't-new-2', 's-1', 'r-1', 'ru-1', 're-a', 'reattach-tail:sess-1']) {
    assert.equal(collected.includes(k), true, `应包含 ${k}`);
  }
  assert.equal(new Set(collected).size, collected.length);

  // resolveWorkGroupDefaultOpen: hasMoved 永不触发自动展开
  assert.equal(resolveWorkGroupDefaultOpen({ hostMode: true, turnActive: false, segKey: 'g', activeKey: 'g', hasMoved: true }), false);
  assert.equal(resolveWorkGroupDefaultOpen({ hostMode: false, turnActive: true, segKey: 'g', activeKey: 'g', hasMoved: true }), false);
  assert.equal(resolveWorkGroupDefaultOpen({ hostMode: false, turnActive: false, segKey: 'g', activeKey: null, hasMoved: true }), false);
  assert.equal(resolveWorkGroupDefaultOpen({ hostMode: false, turnActive: false, segKey: 'g', activeKey: 'g', hasMoved: false }), true);
  assert.equal(resolveWorkGroupDefaultOpen({ hostMode: false, turnActive: false, segKey: 'g', activeKey: 'g', hasMoved: true }), true);
}

// ── 3. SEC-06 localNotice.js fail-closed 归属隔离 ─────────────────────────
{
  const hist = [{ type: 'turn', uuid: 'turn-shared', timestamp: iso(10_000), content: 'ok' }];
  const chat = [
    { id: 'd-ok', type: 'denial', ownerKey: 's1', timestamp: iso(11_000) },
    { id: 'd-other', type: 'denial', ownerKey: 's2', timestamp: iso(11_100) },
    { id: 'd-missing', type: 'denial', timestamp: iso(11_200) },
    { id: 'd-empty', type: 'denial-circuit-open', ownerKey: '', timestamp: iso(11_300) },
  ];

  // anchorTurnDenials: 显式传入 ownerKeys 时 fail-closed，且 dropOrphanIfNoTurn 不误删其他会话
  const anchored = anchorTurnDenials(chat, [], null, {
    ownerKeys: ['s1'],
    fallbackToLatestTurn: true,
    dropOrphanIfNoTurn: true,
  });
  assert.deepEqual(anchored.map((m) => m.id), ['d-other', 'd-missing', 'd-empty'], '仅允许删除归属 s1 的孤儿条目');

  const anchoredWithHist = anchorTurnDenials(chat, hist, 0, { ownerKeys: ['s1'] });
  assert.equal(anchoredWithHist[0].anchorUuid, 'turn-shared');
  assert.equal(anchoredWithHist[1].anchorUuid, undefined);
  assert.equal(anchoredWithHist[2].anchorUuid, undefined);
  assert.equal(anchoredWithHist[3].anchorUuid, undefined);

  // placeAnchoredDenials: 显式传入 ownerKeys 时 fail-closed
  const candidates = chat.map((e) => ({ ...e, anchorUuid: 'turn-shared' }));
  const placedRes = placeAnchoredDenials(hist, candidates, { ownerKeys: ['s1'] });
  assert.deepEqual(placedRes.list.filter((m) => m.id).map((m) => m.id), ['d-ok']);
  assert.equal(placedRes.placed.size, 1);

  const emptyKeysRes = placeAnchoredDenials(hist, candidates, { ownerKeys: [] });
  assert.equal(emptyKeysRes.list, hist);
  assert.equal(emptyKeysRes.placed.size, 0);

  // pruneRewoundDenials: 显式传入 ownerKeys 时 fail-closed，不误删其他/缺失 ownerKey 条目
  const pruned = pruneRewoundDenials(candidates, [], { ownerKeys: ['s1'] });
  assert.deepEqual(pruned.map((m) => m.id), ['d-other', 'd-missing', 'd-empty']);
  const prunedEmptyKeys = pruneRewoundDenials(candidates, [], { ownerKeys: [] });
  assert.equal(prunedEmptyKeys, candidates);
}

// ── 4. 组件与接线源码锚验证 ───────────────────────────────────────────────
{
  const turnBubble = fs.readFileSync(path.join(ROOT, 'client/src/components/TurnBubble.jsx'), 'utf8');
  assert.match(turnBubble, /export const TurnActiveContext = React\.createContext\(false\);/);
  assert.match(turnBubble, /<TurnActiveContext\.Provider value=\{isTurnActive\}>/);
  assert.match(turnBubble, /const turnActive = useContext\(TurnActiveContext\);/);
  assert.match(turnBubble, /const hostLive = isLive \|\| !!liveHost \|\| turnActive;/);
  assert.match(turnBubble, /resolveWorkGroupDefaultOpen\(/);
  assert.doesNotMatch(turnBubble, /\bhasMovedCommand\b/);
  assert.match(turnBubble, /const \[expanded, setExpanded\] = useState\(false\);/);
  assert.ok(
    turnBubble.indexOf('const turnActive = useContext(TurnActiveContext);') < turnBubble.indexOf('if (chatMode) {'),
    'CoworkBlocks 中 TurnActiveContext Hook 必须声明在 if (chatMode) 提前返回之前',
  );

  const subagent = fs.readFileSync(path.join(ROOT, 'client/src/components/SubagentView.jsx'), 'utf8');
  assert.match(subagent, /settleLiveWorkGroupBucket\(ownSessionKey, \['streaming'\]\)/);
  assert.ok(
    subagent.indexOf('const prevWorkingRef = useRef(working);') < subagent.indexOf('if (!agent) {'),
    'SubagentView 结束结算 Hook 必须声明在 if (!agent) 提前返回之前',
  );

  const app = fs.readFileSync(path.join(ROOT, 'client/src/App.jsx'), 'utf8');
  assert.ok(app.includes('if (!reattachPid && persistedTurnCount({'), 'check-r207 哨兵原句必须保留');
  assert.match(app, /if \(!reattachPid && isCompact\) return hasSettledRoundCompact\(/);
  assert.match(app, /if \(!reattachPid && isClear\) return true;/);
  assert.match(
    app,
    /const denialPlacement = useMemo\(\s*\(\) => placeAnchoredDenials\(peerPlacement\.list, visibleChat\),\s*\[peerPlacement\.list, visibleChat\]\s*\);/,
  );
  assert.ok(
    app.indexOf('const reattachTargetUuidRef = useRef(null);') < app.indexOf('if (!selectedSession) {'),
    'reattachTargetUuidRef 必须声明在 if (!selectedSession) 提前返回之前',
  );
}

console.log('check-r396-stream-fold-and-denial: OK');
