#!/usr/bin/env node
// r363 白盒单元测试：覆盖 M1（空框 Tab/Esc 预测、过程进度纯函数与 streamProgressStore、历史 tool_use_summary 解析）
// 与 M2（批量去重与空标识、超时环境变量、403 LOCAL_ONLY 门禁、emitSessionIdleIfNeeded 排他复位、单调 wsSeq/reqSeq 防倒灌/防 idle 复活与待处理收拢）。
// Run: node tests/unit/check-r363-sdk-thin-shell.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 隔离 HOME，防止读写本机真实 ~/.claude
const fakeHome = mkdtempSync(join(tmpdir(), 'cgui-r363-unit-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;

// 最小浏览器存储替身（供 sessionStore.js 顶层加载）
if (typeof globalThis.localStorage === 'undefined') {
  const mem = new Map();
  globalThis.localStorage = {
    get length() { return mem.size; },
    key: (i) => [...mem.keys()][i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => mem.clear(),
  };
}
if (typeof globalThis.window === 'undefined') {
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    localStorage: globalThis.localStorage,
    location: { protocol: 'http:', host: '127.0.0.1:6821', hostname: '127.0.0.1', origin: 'http://127.0.0.1:6821' },
  };
}

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err?.message || err).split('\n').slice(0, 5).join('\n      ')}`);
  }
}

const { canAcceptSuggestionOnTab, canDismissSuggestionOnEsc } = await import('../../client/src/utils/composerSuggestion.js');
const {
  sanitizeProgressText,
  formatThinkingTokensHint,
  formatTaskProgressUsage,
  resolveWorkGroupSummary,
} = await import('../../client/src/utils/streamProgress.js');
const {
  useStreamProgressStore,
  EMPTY_TOOL_SUMMARIES,
  TOOL_SUMMARIES_PER_SESSION_MAX,
  TOOL_SUMMARIES_SESSIONS_MAX,
  _getPendingThinkingTimerCountForTest,
} = await import('../../client/src/stores/streamProgressStore.js');
const { computePendingSessions } = await import('../../client/src/utils/projectPanel.js');
const { useStore, _resetSdkStateSeqForTest } = await import('../../client/src/stores/sessionStore.js');
const { createAgentsActivePoller } = await import('../../client/src/utils/agentsActivePoller.js');
const { sanitizeToolSummaryText, TURN_TOOL_SUMMARIES_MAX, getSessionMessages } = await import('../../server/services/session-reader.js');
const { isTunnelRestrictedLocalOnly } = await import('../../server/services/local-only-gate.js');
const { emitSessionIdleIfNeeded, resetSlotSdkSessionStateForNewTurn } = await import('../../server/routes/chat.js');
const {
  safeId,
  archiveSingleSession,
  deleteSingleSession,
  stopActiveSessionWithin,
  normalizeBatchSessionItems,
  resolveBatchDeleteBudgetMs,
  resolveBatchDeleteStopTimeoutMs,
} = await import('../../server/routes/sessions.js');

const makeKeyEvent = (overrides = {}) => ({
  key: 'Tab',
  repeat: false,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  keyCode: 9,
  nativeEvent: { isComposing: false, keyCode: 9, key: overrides.key || 'Tab' },
  ...overrides,
});

console.log('r363-sdk-thin-shell-sandbox-import 白盒单元测试');

await check('M1-1: canAcceptSuggestionOnTab 空框单按放行，repeat/非空/空格/修饰键/菜单/历史翻页/IME 均拒绝', () => {
  const base = {
    e: makeKeyEvent({ key: 'Tab' }),
    text: '',
    suggestion: '运行全部单测',
    isStreaming: false,
    rcLocked: false,
    disabled: false,
    showCommands: false,
    atOpen: false,
    historyCursor: -1,
  };
  assert.equal(canAcceptSuggestionOnTab(base), true);
  assert.equal(canAcceptSuggestionOnTab({ ...base, e: makeKeyEvent({ key: 'Tab', repeat: true }) }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, text: 'a' }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, text: ' ' }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, suggestion: '   ' }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, e: makeKeyEvent({ key: 'Tab', shiftKey: true }) }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, showCommands: true }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, atOpen: true }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, historyCursor: 0 }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, isStreaming: true }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, rcLocked: true }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, disabled: true }), false);
  // IME 守卫三态
  assert.equal(canAcceptSuggestionOnTab({ ...base, e: makeKeyEvent({ nativeEvent: { isComposing: true } }) }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, e: makeKeyEvent({ keyCode: 229 }) }), false);
  assert.equal(canAcceptSuggestionOnTab({ ...base, e: makeKeyEvent({ key: 'Process' }) }), false);
});

await check('M1-2: canDismissSuggestionOnEsc 仅空框非菜单非编辑重发非 IME 下消费 Esc', () => {
  const base = {
    e: makeKeyEvent({ key: 'Escape', keyCode: 27 }),
    text: '',
    suggestion: '建议文本',
    isStreaming: false,
    rcLocked: false,
    disabled: false,
    showCommands: false,
    atOpen: false,
    editingResend: false,
  };
  assert.equal(canDismissSuggestionOnEsc(base), true);
  assert.equal(canDismissSuggestionOnEsc({ ...base, editingResend: true }), false);
  assert.equal(canDismissSuggestionOnEsc({ ...base, showCommands: true }), false);
  assert.equal(canDismissSuggestionOnEsc({ ...base, atOpen: true }), false);
  assert.equal(canDismissSuggestionOnEsc({ ...base, text: 'x' }), false);
  assert.equal(canDismissSuggestionOnEsc({ ...base, e: makeKeyEvent({ key: 'Escape', keyCode: 229 }) }), false);
});

await check('M1-3: streamProgress 纯函数（清洗控制符/Bidi、思考 token 格式化、子任务用量、工作组三级回退）', () => {
  const cleaned = sanitizeProgressText('已核查\u202e控制符\u0007  与\n换行', 120);
  assert.equal(cleaned, '已核查 控制符 与 换行');
  assert.equal(cleaned.includes('\u202e'), false);
  assert.equal(cleaned.includes('\u0007'), false);

  assert.equal(formatThinkingTokensHint(NaN), '');
  assert.equal(formatThinkingTokensHint(Infinity), '');
  assert.equal(formatThinkingTokensHint(0), '');
  assert.equal(formatThinkingTokensHint(-10), '');
  assert.equal(formatThinkingTokensHint('420'), '');
  assert.equal(formatThinkingTokensHint(420), '约 420 tokens');
  assert.equal(formatThinkingTokensHint(1200), '约 1.2k tokens');

  assert.equal(formatTaskProgressUsage({ tool_uses: 3, duration_ms: 12000 }), '3 次工具 · 12s');
  assert.equal(formatTaskProgressUsage({ tool_uses: 2, duration_ms: 75000 }), '2 次工具 · 1m15s');
  assert.equal(formatTaskProgressUsage(null), '');

  const items = [
    { type: 'tool_use', toolCall: { id: 't1', name: 'Read' } },
    { type: 'tool_use', toolCall: { id: 't2', name: 'Bash' } },
  ];
  assert.equal(resolveWorkGroupSummary(items, { t2: '实时摘要' }, { t2: '历史摘要' }), '实时摘要');
  assert.equal(resolveWorkGroupSummary(items, EMPTY_TOOL_SUMMARIES, { t1: '历史\u202e摘要' }), '历史 摘要');
  assert.equal(resolveWorkGroupSummary(items, EMPTY_TOOL_SUMMARIES, null), '');
});

await check('M1-4: streamProgressStore 节流防乱序、不闪退、迁移迁 timer、64 键封顶与彻底清理', async () => {
  const st = useStreamProgressStore.getState();
  st.clearSessionProgress('sA');
  st.clearSessionProgress('sB');
  st.clearSessionProgress('draft-1');
  st.clearSessionProgress('real-1');

  // 非法值静默忽略
  st.noteThinkingTokens('sA', NaN);
  st.noteThinkingTokens('sA', -5);
  st.noteThinkingTokens('sA', 0);
  assert.equal(useStreamProgressStore.getState().thinkingHintBySid.sA, undefined);

  // 首帧立即落盘，乱序小值不回跳，高频更新挂节流定时器
  st.noteThinkingTokens('sA', 420);
  assert.equal(useStreamProgressStore.getState().thinkingHintBySid.sA, '约 420 tokens');
  st.noteThinkingTokens('sA', 180);
  assert.equal(useStreamProgressStore.getState().thinkingHintBySid.sA, '约 420 tokens');
  st.noteThinkingTokens('sA', 1200); // 在 200ms 窗内排队
  assert.equal(useStreamProgressStore.getState().thinkingHintBySid.sB, undefined, '多会话强隔离');

  // 记录 tool_use_summary 并验证 resetThinkingTokens 绝不清空 toolSummaries 且显式清除 timer
  st.noteToolUseSummary('sA', { summary: '检查认证链路', preceding_tool_use_ids: ['tu_1', 'tu_2'] });
  st.resetThinkingTokens('sA');
  assert.equal(useStreamProgressStore.getState().thinkingHintBySid.sA, undefined);
  assert.equal(useStreamProgressStore.getState().toolSummariesBySid.sA?.tu_1, '检查认证链路', 'resetThinkingTokens 绝不得清 toolSummaries');

  // draft -> real 迁移同步清除旧 timer 并补刷未落盘缓冲
  st.noteThinkingTokens('draft-1', 300);
  st.noteThinkingTokens('draft-1', 1500); // 挂起 timer
  st.noteToolUseSummary('draft-1', { summary: '草稿工具摘要', preceding_tool_use_ids: ['tu_d1'] });
  st.migrateProgressOwner('draft-1', 'real-1');
  assert.equal(useStreamProgressStore.getState().thinkingHintBySid['draft-1'], undefined);
  assert.equal(useStreamProgressStore.getState().thinkingHintBySid['real-1'], '约 1.5k tokens', '迁入未落盘缓冲立即补刷');
  assert.equal(useStreamProgressStore.getState().toolSummariesBySid['real-1']?.tu_d1, '草稿工具摘要');
  assert.equal(_getPendingThinkingTimerCountForTest(), 0, '旧 timer 必须已清除');

  // 64 键封顶
  for (let i = 0; i < TOOL_SUMMARIES_PER_SESSION_MAX + 10; i += 1) {
    st.noteToolUseSummary('real-1', { summary: `摘要${i}`, preceding_tool_use_ids: [`k_${i}`] });
  }
  const keys = Object.keys(useStreamProgressStore.getState().toolSummariesBySid['real-1'] || {});
  assert.equal(keys.length, TOOL_SUMMARIES_PER_SESSION_MAX);
  assert.equal(keys.includes('k_0'), false, '超出 64 键应淘汰最旧键');

  st.clearSessionProgress('sA');
  st.clearSessionProgress('real-1');
  assert.equal(useStreamProgressStore.getState().toolSummariesBySid['real-1'], undefined);
});

await check('M1-5: session-reader 历史 JSONL 只读解析 tool_use_summary（含无 uuid 行、控制符/Bidi 清洗与 64 键封顶）', async () => {
  assert.equal(sanitizeToolSummaryText('  核对\u202e\u0007文件  '), '核对 文件');

  const projectHash = '-tmp-r363-unit-proj';
  const sid = '11111111-1111-4111-8111-111111111111';
  const projDir = join(fakeHome, '.claude', 'projects', projectHash);
  mkdirSync(projDir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'user', uuid: 'u-1', sessionId: sid, cwd: '/tmp/r363-unit-proj', timestamp: '2026-12-30T10:00:00.000Z', message: { role: 'user', content: '查代码' } }),
    JSON.stringify({
      type: 'assistant', uuid: 'a-1', sessionId: sid, cwd: '/tmp/r363-unit-proj', timestamp: '2026-12-30T10:00:01.000Z',
      message: {
        id: 'msg-1', role: 'assistant', model: 'claude-sonnet-4-6',
        content: [
          { type: 'tool_use', id: 'tu_hist_1', name: 'Read', input: { file_path: '/tmp/a.js' } },
          { type: 'tool_use', id: 'tu_hist_2', name: 'Bash', input: { command: 'ls' } },
        ],
      },
    }),
    // 刻意不带 uuid 验证 skipMainFileLine 放行 tool_use_summary
    JSON.stringify({
      type: 'tool_use_summary',
      session_id: sid,
      summary: '已阅读源码\u202e\u0007并检查目录',
      preceding_tool_use_ids: ['tu_hist_1', 'tu_hist_2'],
    }),
    // 塞入超 64 个键测试封顶
    ...Array.from({ length: TURN_TOOL_SUMMARIES_MAX + 5 }, (_, i) => JSON.stringify({
      type: 'tool_use_summary',
      session_id: sid,
      summary: `扩展摘要_${i}`,
      preceding_tool_use_ids: [`tu_extra_${i}`],
    })),
    JSON.stringify({
      type: 'assistant', uuid: 'a-2', sessionId: sid, cwd: '/tmp/r363-unit-proj', timestamp: '2026-12-30T10:00:02.000Z',
      message: { id: 'msg-2', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: '检查完毕' }] },
    }),
    // 第二回合无 tool_use_summary -> 不应挂多余 toolSummaries 字段
    JSON.stringify({ type: 'user', uuid: 'u-2', sessionId: sid, cwd: '/tmp/r363-unit-proj', timestamp: '2026-12-30T10:01:00.000Z', message: { role: 'user', content: '第二问' } }),
    JSON.stringify({
      type: 'assistant', uuid: 'a-3', sessionId: sid, cwd: '/tmp/r363-unit-proj', timestamp: '2026-12-30T10:01:01.000Z',
      message: { id: 'msg-3', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: '普通回复' }] },
    }),
  ];
  writeFileSync(join(projDir, `${sid}.jsonl`), `${lines.join('\n')}\n`, 'utf8');

  const res = await getSessionMessages(sid, projectHash);
  assert.ok(!res.notFound && Array.isArray(res.messages));
  const turns = res.messages.filter((m) => m.type === 'turn');
  assert.equal(turns.length, 2);
  assert.ok(turns[0].toolSummaries && typeof turns[0].toolSummaries === 'object');
  assert.equal(Object.keys(turns[0].toolSummaries).length, TURN_TOOL_SUMMARIES_MAX, '单回合封顶 64 键');
  assert.equal(turns[0].toolSummaries[`tu_extra_${TURN_TOOL_SUMMARIES_MAX + 4}`], `扩展摘要_${TURN_TOOL_SUMMARIES_MAX + 4}`);
  assert.equal(turns[1].toolSummaries, undefined, '无 tool_use_summary 的回合不应挂载 toolSummaries');

  // 独立验证单条清洗保留
  const sid2 = '22222222-2222-4222-8222-222222222222';
  writeFileSync(join(projDir, `${sid2}.jsonl`), [
    JSON.stringify({ type: 'user', uuid: 'u2-1', sessionId: sid2, cwd: '/tmp/r363-unit-proj', timestamp: '2026-12-30T10:00:00.000Z', message: { role: 'user', content: '问' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a2-1', sessionId: sid2, cwd: '/tmp/r363-unit-proj', timestamp: '2026-12-30T10:00:01.000Z', message: { id: 'm2-1', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: 'tu_clean', name: 'Read', input: {} }] } }),
    JSON.stringify({ type: 'tool_use_summary', session_id: sid2, summary: '已核查\u202e\u0007安全边界', preceding_tool_use_ids: ['tu_clean'] }),
  ].join('\n') + '\n', 'utf8');
  const res2 = await getSessionMessages(sid2, projectHash);
  const turn2 = res2.messages.find((m) => m.type === 'turn');
  assert.equal(turn2?.toolSummaries?.tu_clean, '已核查 安全边界');
});

await check('M2-1: normalizeBatchSessionItems 非法元素空标识、Windows 保留首见大小写去重、环境变量安全区间解析', () => {
  const winRes = normalizeBatchSessionItems([
    { projectHash: 'Proj-Alpha', sessionId: 'AAA-1' },
    { projectHash: 'proj-alpha', sessionId: 'aaa-1' }, // Windows 下视为重复
    null,
    'bad-string',
    { projectHash: '../escape', sessionId: 'bbb-2' },
    { projectHash: 'Proj-Beta', sessionId: 'CCC-3' },
  ], { platform: 'win32' });
  assert.equal(winRes.deduped, 1);
  assert.deepEqual(winRes.validItems, [
    { projectHash: 'Proj-Alpha', sessionId: 'aaa-1' },
    { projectHash: 'Proj-Beta', sessionId: 'ccc-3' },
  ], 'Windows 下去重须保留首见原始大小写 projectHash，sessionId 统一小写');
  assert.equal(winRes.invalidFailed.length, 3);
  for (const inv of winRes.invalidFailed) {
    assert.equal(inv.projectHash, '');
    assert.equal(inv.sessionId, '');
    assert.equal(inv.code, 'INVALID_SESSION_ITEM');
  }

  // POSIX 区分 projectHash 大小写
  const posixRes = normalizeBatchSessionItems([
    { projectHash: 'Proj-Alpha', sessionId: 'AAA-1' },
    { projectHash: 'proj-alpha', sessionId: 'aaa-1' },
  ], { platform: 'darwin' });
  assert.equal(posixRes.deduped, 0);
  assert.equal(posixRes.validItems.length, 2);

  // 超时环境变量安全区间覆写与超界回落
  assert.equal(resolveBatchDeleteBudgetMs({}), 40_000);
  assert.equal(resolveBatchDeleteBudgetMs({ CGUI_BATCH_DELETE_BUDGET_MS: '500' }), 500);
  assert.equal(resolveBatchDeleteBudgetMs({ CGUI_BATCH_DELETE_BUDGET_MS: '100' }), 40_000);
  assert.equal(resolveBatchDeleteBudgetMs({ CGUI_BATCH_DELETE_BUDGET_MS: '999999' }), 40_000);
  assert.equal(resolveBatchDeleteBudgetMs({ CGUI_BATCH_DELETE_BUDGET_MS: 'NaN' }), 40_000);

  assert.equal(resolveBatchDeleteStopTimeoutMs({}), 8_000);
  assert.equal(resolveBatchDeleteStopTimeoutMs({ CGUI_BATCH_DELETE_STOP_TIMEOUT_MS: '600' }), 600);
  assert.equal(resolveBatchDeleteStopTimeoutMs({ CGUI_BATCH_DELETE_STOP_TIMEOUT_MS: '50' }), 8_000);
  assert.equal(resolveBatchDeleteStopTimeoutMs({ CGUI_BATCH_DELETE_STOP_TIMEOUT_MS: '12000' }), 8_000);
});

await check('M2-2: local-only-gate 公网受限统一将批量归档与批量删除归入 403 LOCAL_ONLY', () => {
  assert.equal(isTunnelRestrictedLocalOnly('POST', '/api/sessions/batch-archive'), true);
  assert.equal(isTunnelRestrictedLocalOnly('POST', '/api/sessions/batch-delete'), true);
  assert.equal(isTunnelRestrictedLocalOnly('POST', '/api/sessions/batch-delete/'), true);
});

await check('M2-3: emitSessionIdleIfNeeded 排除自身、同 sessionId 有活槽不复位、无活槽仅播一次 idle', () => {
  const events = [];
  const emit = (ev) => events.push(ev);

  const s1 = { sessionId: 'sid-1', lastBroadcastStateSid: 'sid-1', sdkSessionState: 'requires_action', cwd: '/tmp/a', projectDirName: 'p1', projectDirNameFor: '/tmp/a', pumpEnded: true, exitCode: 1 };
  const s1OtherLive = { sessionId: 'sid-1', lastBroadcastStateSid: 'sid-1', sdkSessionState: 'running', cwd: '/tmp/a', pumpEnded: false, exitCode: null };
  const s2OtherSid = { sessionId: 'sid-2', lastBroadcastStateSid: 'sid-2', sdkSessionState: 'running', cwd: '/tmp/b', pumpEnded: false, exitCode: null };

  // 同 sessionId 还有其他活槽 -> 不广播 idle，但清空自身状态
  const procsBusy = new Map([['p1', s1], ['p2', s1OtherLive]]);
  assert.equal(emitSessionIdleIfNeeded(s1, { procs: procsBusy, emit }), false);
  assert.equal(events.length, 0);
  assert.equal(s1.sdkSessionState, 'idle');
  assert.equal(s1.lastBroadcastStateSid, null);

  // 仅剩其他 sessionId 活槽（及自身） -> 广播 1 次 idle，二次调用幂等 no-op
  s1.lastBroadcastStateSid = 'sid-1';
  s1.sdkSessionState = 'requires_action';
  const procsOnlyOtherSid = new Map([['p1', s1], ['p3', s2OtherSid]]);
  assert.equal(emitSessionIdleIfNeeded(s1, { procs: procsOnlyOtherSid, emit }), true);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: 'session-state', sessionId: 'sid-1', state: 'idle', projectHash: 'p1' });
  assert.equal(emitSessionIdleIfNeeded(s1, { procs: procsOnlyOtherSid, emit }), false, '二次调用幂等');
  assert.equal(events.length, 1);
});

await check('M2-4: sessionStore 单调 wsSeq/reqSeq 防倒灌、防 idle 复活与陈旧项正常收敛', () => {
  _resetSdkStateSeqForTest();
  useStore.setState({ wsSeq: 0, sdkSessionStateBySid: {}, sdkIdleExplicitBySid: {} });

  // 初始 running
  useStore.getState().applyWsSessionState({ sessionId: 's1', state: 'running', projectHash: 'p1' });
  const reqSeq1 = useStore.getState().wsSeq;

  // 在途期间 WS 抢先推 requires_action
  useStore.getState().applyWsSessionState({ sessionId: 's1', state: 'requires_action', projectHash: 'p1' });
  // 晚到的旧 HTTP running 回包到达 -> 绝不倒灌覆写 requires_action
  useStore.getState().reconcileSdkSessionStates([
    { kind: 'chat-process', stoppable: true, sessionId: 's1', sdkSessionState: 'running', projectHash: 'p1' },
  ], reqSeq1);
  assert.equal(useStore.getState().sdkSessionStateBySid.s1?.state, 'requires_action');

  // 再次发起对账记 reqSeq2，期间 WS 抢先推 idle 删键
  const reqSeq2 = useStore.getState().wsSeq;
  useStore.getState().applyWsSessionState({ sessionId: 's1', state: 'idle', projectHash: 'p1' });
  assert.equal(useStore.getState().sdkSessionStateBySid.s1, undefined);
  assert.equal(useStore.getState().sdkIdleExplicitBySid.s1, true);

  // 晚到的旧 HTTP running 回包到达 -> 绝不复活 s1！
  useStore.getState().reconcileSdkSessionStates([
    { kind: 'chat-process', stoppable: true, sessionId: 's1', sdkSessionState: 'running', projectHash: 'p1' },
  ], reqSeq2);
  assert.equal(useStore.getState().sdkSessionStateBySid.s1, undefined, '已转 idle 的会话绝不可被旧 HTTP 复活');

  // 新一次对账（无并发更新）-> 收敛陈旧 ghost，并补入服务端新活跃 s2
  useStore.setState((s) => ({ sdkSessionStateBySid: { ...s.sdkSessionStateBySid, sGhost: { state: 'running', projectHash: 'p2' } } }));
  const reqSeq3 = useStore.getState().wsSeq;
  useStore.getState().reconcileSdkSessionStates([
    { kind: 'chat-process', stoppable: true, sessionId: 's2', sdkSessionState: 'requires_action', projectHash: 'p2' },
  ], reqSeq3);
  assert.equal(useStore.getState().sdkSessionStateBySid.sGhost, undefined, '陈旧 ghost 项应被收敛');
  assert.equal(useStore.getState().sdkSessionStateBySid.s2?.state, 'requires_action');
});

await check('M2-5: computePendingSessions 过滤已归档、纯 WS 未展开兜底、严格优先级排序与显式 idle 防复活', () => {
  const res = computePendingSessions({
    projects: [
      { hash: 'p1', path: '/ws/proj-alpha' },
      { hash: 'p2', path: '/ws/proj-beta' },
      { hash: 'p3', path: '/ws/proj-gamma' },
    ],
    sessionsByProject: {
      p2: [
        { sessionId: 'sRun', projectHash: 'p2', firstPrompt: '运行中会话', lastActivity: '2026-12-30T10:00:00Z' },
        { sessionId: 'sArch', projectHash: 'p2', firstPrompt: '已归档会话', archived: true, lastActivity: '2026-12-30T10:05:00Z' },
      ],
    },
    sdkSessionStateBySid: {
      // p1 未展开（sessionsByProject 无 p1），仅靠纯 WS 推送 requires_action
      sReqUnexpanded: { state: 'requires_action', projectHash: 'p1' },
      sArch: { state: 'requires_action', projectHash: 'p2' }, // 已归档必须被过滤
    },
    sdkIdleExplicitBySid: {
      sExplicitIdle: true,
    },
    runningSessionIds: new Set(['sRun', 'sExplicitIdle']),
    unreadEntries: [
      { sessionId: 'sUnread', projectHash: 'p3' },
      { sessionId: 'sNoHash', projectHash: null },
    ],
    customTitles: {
      sReqUnexpanded: '未展开待审批',
      sUnread: '未读完成会话',
      sNoHash: '无哈希会话',
    },
  });

  assert.equal(res.counts.total, 4);
  assert.equal(res.counts.requiresAction, 1);
  assert.equal(res.counts.running, 1);
  assert.equal(res.counts.unread, 2);
  assert.deepEqual(res.items.map((x) => [x.sessionId, x.kind]), [
    ['sReqUnexpanded', 'requires_action'],
    ['sRun', 'running'],
    ['sUnread', 'unread'],
    ['sNoHash', 'unread'],
  ]);
  assert.equal(res.items[0].projectName, 'proj-alpha');
  assert.equal(res.items[3].projectHash, null, '缺失 projectHash 保持安全 null');
});

await check('M2-6: markSessionsRecentlyDeleted 与 isRecentlyDeleted 10s 窗口短路守卫', async () => {
  const {
    markSessionsRecentlyDeleted,
    isRecentlyDeleted,
    RECENTLY_DELETED_TTL_MS,
  } = await import('../../client/src/utils/sessionDelete.js');

  const t0 = 1_700_000_000_000;
  const marked = markSessionsRecentlyDeleted(['AbC-Del-1', '  def-del-2  ', '', null], t0);
  assert.equal(marked, 2, '应忽略空项并统计 2 条有效 sessionId');
  assert.equal(isRecentlyDeleted('abc-del-1', t0), true, '小写归一化应命中刚删除会话');
  assert.equal(isRecentlyDeleted('DEF-DEL-2', t0 + RECENTLY_DELETED_TTL_MS), true, '10s 边界内应持续命中');
  assert.equal(isRecentlyDeleted('abc-del-1', t0 + RECENTLY_DELETED_TTL_MS + 1), false, '超过 10s TTL 应自动过期');

  // 验证即使 pendingDeleteSessions 已释放，fetchMessages 在 10s 保护窗口内也必须短路且零请求
  const liveSid = 'r363-batch-del-guard-sid';
  markSessionsRecentlyDeleted([liveSid], Date.now());
  const prevPane = useStore.getState().paneSessions?.[0] || null;
  useStore.getState().setPaneSession(0, { sessionId: liveSid, projectHash: 'p-guard' });
  useStore.getState().unmarkSessionDeleting?.([liveSid]);
  assert.equal(useStore.getState().pendingDeleteSessions?.has(liveSid), false);

  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('should not fetch recently deleted session');
  };
  try {
    const ok = await useStore.getState().fetchMessages(liveSid, 'p-guard', { tab: 0, silent: true });
    assert.equal(ok, false, 'recentlyDeleted 会话触发 fetchMessages 须短路返回 false');
    assert.equal(fetchCalls, 0, 'recentlyDeleted 会话绝不得发出 /messages 请求');
  } finally {
    globalThis.fetch = origFetch;
    useStore.getState().setPaneSession(0, prevPane);
  }
});

await check('SEC-1: stopActiveSessionWithin 在 stopPromise 先 settle 且 PID 延迟 150ms 退出时无微任务死循环且正常退出', async () => {
  let pidAlive = true;
  let timerTicks = 0;
  const exitTimer = setTimeout(() => { pidAlive = false; }, 150);
  const heartbeat = setInterval(() => { timerTicks += 1; }, 25);
  try {
    const start = Date.now();
    const res = await stopActiveSessionWithin('sec1-sid', Date.now() + 1500, {
      getCliPids: () => [999999],
      closePersistent: async () => ({ timedOut: false }),
      abortRewinds: async () => {},
      isPidAlive: () => pidAlive,
      isSlotAlive: () => false,
      isRewindAlive: () => false,
    });
    const elapsed = Date.now() - start;
    assert.equal(res.ok, true, 'PID 退出后须返回 ok: true');
    assert.ok(elapsed >= 130 && elapsed < 1000, `应在 PID 退出后及时返回，实际耗时 ${elapsed}ms`);
    assert.ok(timerTicks >= 2, `事件循环不得被微任务饿死，heartbeat 须正常触发，实际=${timerTicks}`);
  } finally {
    clearTimeout(exitTimer);
    clearInterval(heartbeat);
  }

  // closePersistent 显式 timedOut 时须立即返回 ok: false 而不空转
  const tStart = Date.now();
  const resTo = await stopActiveSessionWithin('sec1-timeout-sid', Date.now() + 1500, {
    getCliPids: () => [999998],
    closePersistent: async () => ({ timedOut: true }),
    abortRewinds: async () => {},
    isPidAlive: () => true,
    isSlotAlive: () => true,
    isRewindAlive: () => false,
  });
  assert.equal(resTo.ok, false);
  assert.ok(Date.now() - tStart < 300, 'closePersistent timedOut 须立即早退而非等到 deadlineMs');
});

await check('SEC-2: deleteSingleSession(skipProcessStop:true) 进锁删盘前二次复检活进程返 SESSION_BUSY 且不删盘', async () => {
  const hash = 'sec2-proj';
  const sid = '11111111-2222-3333-4444-555555555555';
  const pdir = join(fakeHome, '.claude', 'projects', hash);
  mkdirSync(pdir, { recursive: true });
  const jsonl = join(pdir, `${sid}.jsonl`);
  writeFileSync(jsonl, '{"type":"user","uuid":"u1","message":{"role":"user","content":"hi"}}\n', 'utf-8');

  const out = await deleteSingleSession(hash, sid, {
    skipProcessStop: true,
    skipBroadcast: true,
    skipCacheInvalidate: true,
    skipPrefsWrite: true,
    isSessionActive: () => true,
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'SESSION_BUSY');
  assert.equal(existsSync(jsonl), true, '命中活进程二次复检时绝不得删盘');
});

await check('SEC-3: archiveSingleSession 非 ENOENT 错误严格脱敏不泄露绝对路径，safeId 拒绝 . 与 :', async () => {
  assert.equal(safeId('.'), false, 'safeId 必须拒绝单点 .');
  assert.equal(safeId('..'), false);
  assert.equal(safeId('C:foo'), false, 'safeId 必须拒绝含冒号（Windows 盘符/ADS）');
  assert.equal(safeId('abc:stream'), false);
  assert.equal(safeId('valid-session-id_01'), true);

  const hash = 'sec3-proj';
  const sid = '22222222-3333-4444-5555-666666666666';
  const pdir = join(fakeHome, '.claude', 'projects', hash);
  mkdirSync(pdir, { recursive: true });
  const jsonl = join(pdir, `${sid}.jsonl`);
  writeFileSync(jsonl, '{"type":"user","uuid":"u1","message":{"role":"user","content":"hi"}}\n', 'utf-8');
  // 预建同名目录制造 EISDIR，触发 writeFile 失败
  mkdirSync(`${jsonl}.archived`, { recursive: true });

  const out = await archiveSingleSession(hash, sid, true, { skipBroadcast: true, skipCacheInvalidate: true });
  assert.equal(out.ok, false);
  assert.equal(out.status, 500);
  assert.equal(out.code, 'ARCHIVE_FAILED');
  assert.equal(out.error, '无法更新归档状态');
  assert.equal(out.error.includes(fakeHome), false, '错误响应绝不可泄露本机绝对路径');
  assert.equal(out.error.includes('.archived'), false, '错误响应绝不可泄露磁盘文件名');
});

await check('SEC-4: clearSdkSessionStateForIds 推进 wsSeq，reconcileSdkSessionStates 对 isRecentlyDeleted 零复活且排除 status:idle', async () => {
  const { markSessionsRecentlyDeleted } = await import('../../client/src/utils/recentlyDeletedSessions.js');
  _resetSdkStateSeqForTest();
  useStore.setState({ wsSeq: 0, sdkSessionStateBySid: {}, sdkIdleExplicitBySid: {} });

  // 先标记 sDel 为运行中，记下旧 reqSeq，随后删除清理
  useStore.getState().applyWsSessionState({ sessionId: 'sDel', state: 'running', projectHash: 'p1' });
  const seqBeforeClear = useStore.getState().wsSeq;
  markSessionsRecentlyDeleted(['sDel'], Date.now());
  useStore.getState().clearSdkSessionStateForIds(['sDel']);
  assert.ok(useStore.getState().wsSeq > seqBeforeClear, 'clearSdkSessionStateForIds 须推进 wsSeq');
  assert.equal(useStore.getState().sdkSessionStateBySid.sDel, undefined);
  assert.equal(useStore.getState().sdkIdleExplicitBySid.sDel, true);

  // 晚到的旧 HTTP 对账（seqBeforeClear）和新 HTTP 对账均不得复活 sDel，且 status:idle 不入活跃表
  useStore.getState().reconcileSdkSessionStates([
    { kind: 'chat-process', stoppable: true, status: 'running', sessionId: 'sDel', sdkSessionState: 'running', projectHash: 'p1' },
    { kind: 'chat-process', stoppable: true, status: 'idle', sessionId: 'sKeepAliveIdle', sdkSessionState: 'running', projectHash: 'p1' },
    { kind: 'chat-process', stoppable: true, status: 'running', sessionId: 'sRealRun', sdkSessionState: 'running', projectHash: 'p1' },
  ], seqBeforeClear);
  assert.equal(useStore.getState().sdkSessionStateBySid.sDel, undefined, '已删会话绝不可被旧/新 HTTP 对账复活');
  assert.equal(useStore.getState().sdkSessionStateBySid.sKeepAliveIdle, undefined, 'status:idle 的常驻空闲进程不得残留待处理');
  assert.equal(useStore.getState().sdkSessionStateBySid.sRealRun?.state, 'running');

  // 新 seq 对账下 sDel 因 isRecentlyDeleted 依然零复活
  const seqNow = useStore.getState().wsSeq;
  useStore.getState().reconcileSdkSessionStates([
    { kind: 'chat-process', stoppable: true, status: 'running', sessionId: 'sDel', sdkSessionState: 'requires_action', projectHash: 'p1' },
  ], seqNow);
  assert.equal(useStore.getState().sdkSessionStateBySid.sDel, undefined, '10s 保护窗口内新对账同样不得复活已删会话');
});

await check('SEC-5: emitSessionIdleIfNeeded 在 lastBroadcastStateSid 为空时回退 slot.sessionId', () => {
  const emitted = [];
  const slot = {
    sessionId: 'fallback-sid-1',
    cwd: '/tmp/fb',
    sdkSessionState: 'requires_action',
    lastBroadcastStateSid: null,
    pumpEnded: true,
    exitCode: 0,
  };
  const ok = emitSessionIdleIfNeeded(slot, { procs: new Map([[9, slot]]), emit: (p) => emitted.push(p) });
  assert.equal(ok, true, '非 idle 且 lastBroadcastStateSid 为空时须回退 slot.sessionId 补发 idle');
  assert.equal(slot.sdkSessionState, 'idle');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].sessionId, 'fallback-sid-1');
  assert.equal(emitted[0].state, 'idle');
});

await check('SEC-6: toolSummaries 拒绝 __proto__/constructor/prototype 污染且顶层会话受 128 LRU 驱逐', async () => {
  // 1) 后端 session-reader 历史 JSONL 原型污染防护
  const hash = 'sec6-proto';
  const sid = '33333333-4444-5555-6666-777777777777';
  const pdir = join(fakeHome, '.claude', 'projects', hash);
  mkdirSync(pdir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-30T10:00:00.000Z', message: { role: 'user', content: 'test' } }),
    JSON.stringify({
      type: 'assistant', uuid: 'a1', timestamp: '2026-12-30T10:00:01.000Z',
      message: { id: 'msg_p1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_safe', name: 'Read', input: { file_path: 'a.js' } }] },
    }),
    JSON.stringify({ type: 'tool_use_summary', summary: '安全摘要', preceding_tool_use_ids: ['__proto__', 'constructor', 'prototype', 'toolu_safe'] }),
  ];
  writeFileSync(join(pdir, `${sid}.jsonl`), `${lines.join('\n')}\n`, 'utf-8');
  const parsed = await getSessionMessages(sid, hash);
  const msgList = Array.isArray(parsed) ? parsed : (parsed?.messages || []);
  const turn = msgList.find((m) => m.type === 'turn');
  assert.ok(turn?.toolSummaries);
  assert.equal(Object.getPrototypeOf(turn.toolSummaries), null, '后端 turn.toolSummaries 应为无原型字典');
  assert.deepEqual(Object.keys(turn.toolSummaries), ['toolu_safe']);
  assert.equal(({}).polluted, undefined);

  // 2) 前端 streamProgressStore 原型键拒绝 + 顶层 128 LRU 上限
  const store = useStreamProgressStore.getState();
  useStreamProgressStore.setState({ thinkingHintBySid: {}, toolSummariesBySid: {} });
  store.noteToolUseSummary('__proto__', { summary: 'bad', preceding_tool_use_ids: ['t1'] });
  store.noteToolUseSummary('sid-safe', { summary: '有效摘要', preceding_tool_use_ids: ['__proto__', 'constructor', 'prototype', 't-ok'] });
  assert.equal(Object.prototype.hasOwnProperty.call(useStreamProgressStore.getState().toolSummariesBySid, '__proto__'), false);
  assert.deepEqual(Object.keys(useStreamProgressStore.getState().toolSummariesBySid['sid-safe']), ['t-ok']);

  // 压入 135 个会话，验证顶层严格封顶 128 且最旧被驱逐、最新保留
  for (let i = 0; i < TOOL_SUMMARIES_SESSIONS_MAX + 7; i += 1) {
    store.noteToolUseSummary(`lru-sid-${i}`, { summary: `摘要 ${i}`, preceding_tool_use_ids: [`t-${i}`] });
  }
  const bySid = useStreamProgressStore.getState().toolSummariesBySid;
  const sidKeys = Object.keys(bySid);
  assert.equal(sidKeys.length, TOOL_SUMMARIES_SESSIONS_MAX, `顶层会话数须封顶 ${TOOL_SUMMARIES_SESSIONS_MAX}`);
  assert.equal(Object.prototype.hasOwnProperty.call(bySid, 'sid-safe'), false, '最旧会话应被 LRU 驱逐');
  assert.equal(Object.prototype.hasOwnProperty.call(bySid, 'lru-sid-0'), false, '早入队会话应被 LRU 驱逐');
  assert.equal(bySid[`lru-sid-${TOOL_SUMMARIES_SESSIONS_MAX + 6}`]?.[`t-${TOOL_SUMMARIES_SESSIONS_MAX + 6}`], `摘要 ${TOOL_SUMMARIES_SESSIONS_MAX + 6}`);
});

await check('R2-1: 常驻保活槽复用与主 agent 续跑复活均复位 sdkSessionState / lastBroadcastStateSid', () => {
  const slot = {
    idle: true,
    sessionId: 'reuse-sid-1',
    sdkSessionState: 'idle',
    lastBroadcastStateSid: 'reuse-sid-1',
  };
  resetSlotSdkSessionStateForNewTurn(slot);
  assert.equal(slot.sdkSessionState, null);
  assert.equal(slot.lastBroadcastStateSid, null);

  // 源码守卫：确认 tryReuseIdleSlot 复用提交点与主 agent 续跑复活点均调用复位
  const rootDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const chatSrc = readFileSync(join(rootDir, 'server/routes/chat.js'), 'utf8');
  assert.match(chatSrc, /s\.idle\s*=\s*false;\s*resetSlotSdkSessionStateForNewTurn\(s\);/,
    'tryReuseIdleSlot 将 s.idle 翻回 false 时必须调用 resetSlotSdkSessionStateForNewTurn(s)');
  assert.match(chatSrc, /if\s*\(slot\.idle\s*&&\s*mainAgentTurnActivity\)\s*\{\s*slot\.idle\s*=\s*false;\s*resetSlotSdkSessionStateForNewTurn\(slot\);/,
    '主 agent 续跑将 slot.idle 翻回 false 时必须调用 resetSlotSdkSessionStateForNewTurn(slot)');
});

await check('R2-2: 新鲜对账释放陈旧 sdkIdleExplicitBySid 恢复复用/续跑运行态，且严格守卫旧回包/宽限项/已删会话与 beforeFetch 冻结', async () => {
  const { markSessionsRecentlyDeleted, clearRecentlyDeletedForTest } = await import('../../client/src/utils/recentlyDeletedSessions.js');
  clearRecentlyDeletedForTest();
  _resetSdkStateSeqForTest();
  useStore.setState({ wsSeq: 0, sdkSessionStateBySid: {}, sdkIdleExplicitBySid: {}, pendingDeleteSessions: new Set() });

  // 1) 第 1 轮转 idle -> 记录 sdkIdleExplicitBySid
  useStore.getState().applyWsSessionState({ sessionId: 'sReuse', state: 'running', projectHash: 'p1' });
  const seqBeforeIdle = useStore.getState().wsSeq;
  useStore.getState().applyWsSessionState({ sessionId: 'sReuse', state: 'idle', projectHash: 'p1' });
  const seqAfterIdle = useStore.getState().wsSeq;
  assert.equal(useStore.getState().sdkIdleExplicitBySid.sReuse, true);

  // 2) 晚到的旧 HTTP 回包（reqSeq < lastWsSeqBySid）绝不释放 sdkIdleExplicitBySid、绝不复活
  useStore.getState().reconcileSdkSessionStates([
    { kind: 'chat-process', stoppable: true, status: 'streaming', sessionId: 'sReuse', sdkSessionState: 'running', projectHash: 'p1' },
  ], seqBeforeIdle);
  assert.equal(useStore.getState().sdkIdleExplicitBySid.sReuse, true, '晚到旧回包绝不得释放 sdkIdleExplicitBySid');
  assert.equal(useStore.getState().sdkSessionStateBySid.sReuse, undefined, '晚到旧回包绝不得复活 sReuse');

  // 3) 本轮收尾窗：进程虽仍 streaming 但服务端明确 sdkSessionState === "idle" -> 保留 sdkIdleExplicitBySid
  useStore.getState().reconcileSdkSessionStates([
    { kind: 'chat-process', stoppable: true, status: 'streaming', sessionId: 'sReuse', sdkSessionState: 'idle', projectHash: 'p1' },
  ], seqAfterIdle);
  assert.equal(useStore.getState().sdkIdleExplicitBySid.sReuse, true, '服务端仍报 sdkSessionState=idle 时须维持显式 idle 拦截');

  // 4) 第 2 轮复用 / 主 agent 续跑 / 兼容 CLI：服务端已复位 sdkSessionState=null，新鲜对账（reqSeq >= lastWsSeqBySid）释放陈旧 idle
  useStore.getState().reconcileSdkSessionStates([
    { kind: 'chat-process', stoppable: true, status: 'streaming', sessionId: 'sReuse', sdkSessionState: null, projectHash: 'p1' },
  ], seqAfterIdle);
  assert.equal(useStore.getState().sdkIdleExplicitBySid.sReuse, undefined, '新一轮新鲜对账须释放陈旧 sdkIdleExplicitBySid');

  // 5) 本端发送新消息触发 clearExplicitIdleForSession 立即释放，同时对已删会话不生效
  useStore.getState().applyWsSessionState({ sessionId: 'sLocalSend', state: 'idle', projectHash: 'p1' });
  assert.equal(useStore.getState().sdkIdleExplicitBySid.sLocalSend, true);
  useStore.getState().clearExplicitIdleForSession('sLocalSend');
  assert.equal(useStore.getState().sdkIdleExplicitBySid.sLocalSend, undefined);

  // 6) 60s 宽限已结束条目（done/error/idle 或 stoppable:false）与已删会话绝不复活
  useStore.getState().applyWsSessionState({ sessionId: 'sDelKeep', state: 'running', projectHash: 'p1' });
  markSessionsRecentlyDeleted(['sDelKeep'], Date.now());
  useStore.getState().clearSdkSessionStateForIds(['sDelKeep']);
  const seqAfterDel = useStore.getState().wsSeq;
  useStore.getState().reconcileSdkSessionStates([
    { kind: 'chat-process', stoppable: false, status: 'done', sessionId: 'sDoneGrace', sdkSessionState: 'running', projectHash: 'p1' },
    { kind: 'chat-process', stoppable: true, status: 'error', sessionId: 'sErrGrace', sdkSessionState: 'running', projectHash: 'p1' },
    { kind: 'chat-process', stoppable: true, status: 'streaming', sessionId: 'sDelKeep', sdkSessionState: 'running', projectHash: 'p1' },
  ], seqAfterDel);
  assert.equal(useStore.getState().sdkSessionStateBySid.sDoneGrace, undefined, 'stoppable:false 的 60s 宽限项绝不复活');
  assert.equal(useStore.getState().sdkSessionStateBySid.sErrGrace, undefined, 'status:error 的 60s 宽限项绝不复活');
  assert.equal(useStore.getState().sdkSessionStateBySid.sDelKeep, undefined, '已删会话绝不复活');
  assert.equal(useStore.getState().sdkIdleExplicitBySid.sDelKeep, true, '已删会话保护窗口内保留 sdkIdleExplicitBySid');

  // 7) 验证 createAgentsActivePoller.beforeFetch 在 fetchActive 之前同步冻结 seq 并透传给订阅者
  let syntheticSeq = 10;
  let capturedMeta = null;
  let resolveFetch = null;
  const poller = createAgentsActivePoller({
    beforeFetch: () => ({ wsSeq: syntheticSeq }),
    fetchActive: () => new Promise((resolve) => { resolveFetch = resolve; }),
    intervalMs: 0,
    hiddenIntervalMs: 0,
    timeoutMs: 0,
    isHidden: () => false,
    onVisibilityChange: () => () => {},
  });
  const unsub = poller.subscribe((_data, meta) => { capturedMeta = meta; });
  await new Promise((r) => setTimeout(r, 10));
  syntheticSeq = 99; // 模拟请求在途期间新 WS 事件推进 wsSeq
  resolveFetch({ agents: [] });
  await new Promise((r) => setTimeout(r, 10));
  unsub();
  assert.deepEqual(capturedMeta, { wsSeq: 10 }, 'beforeFetch 必须在 fetch 发起前冻结 wsSeq 而非响应返回时读取');
  clearRecentlyDeletedForTest();
});

await check('R2-3: clearSessionProgress 维持 toolSummariesBySid 无原型不变量，且混合大小写 sessionId 清理一致', () => {
  const sp = useStreamProgressStore.getState();
  useStreamProgressStore.setState({ thinkingHintBySid: {}, toolSummariesBySid: Object.create(null) });
  sp.noteToolUseSummary('MixedCase-Sid-A', { summary: 'A 摘要', preceding_tool_use_ids: ['t1'] });
  sp.noteToolUseSummary('MixedCase-Sid-B', { summary: 'B 摘要', preceding_tool_use_ids: ['t2'] });
  // 用小写 ID 清理混合大小写会话
  sp.clearSessionProgress('mixedcase-sid-a');
  const mapAfter = useStreamProgressStore.getState().toolSummariesBySid;
  assert.equal(Object.getPrototypeOf(mapAfter), null, 'clearSessionProgress 后 toolSummariesBySid 须维持无原型字典');
  assert.equal(Object.prototype.hasOwnProperty.call(mapAfter, 'MixedCase-Sid-A'), false, '小写 ID 应成功清理混合大小写会话摘要');
  assert.equal(mapAfter['MixedCase-Sid-B']?.t2, 'B 摘要');

  // sessionStore 混合大小写状态与删除守卫一致收敛
  _resetSdkStateSeqForTest();
  useStore.setState({ wsSeq: 0, sdkSessionStateBySid: {}, sdkIdleExplicitBySid: {}, pendingDeleteSessions: new Set() });
  useStore.getState().applyWsSessionState({ sessionId: 'MixedCase-Sid-C', state: 'requires_action', projectHash: 'p1' });
  useStore.getState().markSessionDeleting(['MixedCase-Sid-C']);
  assert.equal(useStore.getState().isSessionPendingDelete('mixedcase-sid-c'), true, 'pendingDelete 判据应大小写无关');
  useStore.getState().clearSdkSessionStateForIds(['mixedcase-sid-c']);
  assert.equal(Object.keys(useStore.getState().sdkSessionStateBySid).length, 0, '小写删除回包应清掉混合大小写 sdkSessionStateBySid');
  useStore.getState().unmarkSessionDeleting(['mixedcase-sid-c']);
  assert.equal(useStore.getState().isSessionPendingDelete('MixedCase-Sid-C'), false, '小写 unmark 应清掉混合大小写 pendingDelete');
});

await check('R2-4: deleteSingleSession 进锁前 stat 非 ENOENT 报错提前返 500 DELETE_FAILED 且不进入停进程', async () => {
  // 在 ~/.claude/projects 下创建一个名为 projectHash 的常规文件，使 stat(join(projectsRoot, hash, sid.jsonl)) 报 ENOTDIR
  const projectsDir = join(fakeHome, '.claude', 'projects');
  mkdirSync(projectsDir, { recursive: true });
  const badHash = 'r2-enotdir-file-hash';
  writeFileSync(join(projectsDir, badHash), 'not-a-dir', 'utf8');
  const sid = '44444444-5555-6666-7777-888888888888';

  const out = await deleteSingleSession(badHash, sid, {
    skipProcessStop: true,
    skipBroadcast: true,
    skipCacheInvalidate: true,
    skipPrefsWrite: true,
    isSessionActive: () => { throw new Error('should not enter lock or process stop on stat failure'); },
  });
  assert.equal(out.ok, false);
  assert.equal(out.status, 500);
  assert.equal(out.code, 'DELETE_FAILED');
  assert.equal(out.error, '无法删除会话文件');
  assert.equal(out.error.includes(fakeHome), false, '错误文案不得泄露绝对路径');
});

rmSync(fakeHome, { recursive: true, force: true });
console.log(`\ncheck-r363-sdk-thin-shell: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
