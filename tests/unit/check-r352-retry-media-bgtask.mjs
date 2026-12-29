#!/usr/bin/env node
// r352 M13 & M14 & M15 白盒单元测试：
// 1. messageAnchor.js 重做锚点定位 + historyOps.js 前后端共享 SESSION_NOT_FOUND 契约；
// 2. chatInlineMedia.js P1 SendUserFile/present_files、Read 时钟域隔离 15min 窗、UPLOAD_DIR/steered 附件去重、
//    Agent/Task/Skill 禁 P5、200 项 LRU、按 dedupeKey 定向订阅失效、通道 ③ 500 项 LRU 与安全脱敏 basename；
// 3. bgTaskState.js 终态收口、tool_result 前置报错短路与数组 content 兼容、WS 重连双键对账与 5s 缓冲。
// Run: node tests/unit/check-r352-retry-media-bgtask.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { isValidRetryUserMessage, findRetryUserMessage } = await import('../../client/src/utils/messageAnchor.js');
const { trimFailureReason } = await import('../../client/src/utils/historyOps.js');
const media = await import('../../client/src/utils/chatInlineMedia.js');
const bg = await import('../../client/src/utils/bgTaskState.js');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

console.log('1. M13 重做定位与 trimFailureReason 共享契约');

await check('findRetryUserMessage 跳过打断标记/meta/纯 tool_result/空行，兼容 steered 与 messageUuid', () => {
  const msgs = [
    { type: 'user', uuid: 'u-real', text: ['请重构首页'] },
    { type: 'user', uuid: 'u-meta', isMeta: true, text: ['meta'] },
    { type: 'user', uuid: 'u-empty', text: ['   '] },
    { type: 'user', uuid: 'u-tr', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    { type: 'user', uuid: 'u-int', text: ['[Request interrupted by user for tool use]'] },
    { type: 'turn', uuid: 'a-1', text: ['好的'] },
  ];
  assert.equal(findRetryUserMessage(msgs, 'a-1')?.uuid, 'u-real');
  assert.equal(findRetryUserMessage(msgs, ''), null);
  assert.equal(findRetryUserMessage(msgs, null), null);
  assert.equal(findRetryUserMessage([], 'a-1'), null);

  // 兼容 steered 并入提问与 messageUuid
  const steeredMsgs = [
    { type: 'user', uuid: 'u-1', text: ['主问题'] },
    { type: 'user', messageUuid: 'steer-uuid-1', steered: true, text: ['补充要求'] },
    { type: 'user', uuid: 'u-int2', text: ['[Request interrupted by user]'] },
    { type: 'turn', uuid: 'a-2', text: ['完成'] },
  ];
  assert.equal(findRetryUserMessage(steeredMsgs, 'a-2')?.messageUuid, 'steer-uuid-1');

  // 无有效用户提问（仅有打断标记与无锚点合成行）返回 null
  const noValid = [
    { type: 'user', text: ['没有 uuid'] },
    { type: 'user', uuid: 'u-i', text: ['[Request interrupted by user]'] },
    { type: 'turn', uuid: 'a-3', text: ['orphan'] },
  ];
  assert.equal(findRetryUserMessage(noValid, 'a-3'), null);
  assert.equal(isValidRetryUserMessage({ type: 'user', uuid: 'u-att', text: [], attachments: [{ path: '/a.png' }] }), true);
});

await check('trimFailureReason 与后端「会话不存在」前后端共享契约', () => {
  const sessionsRouteSrc = fs.readFileSync(root + 'server/routes/sessions.js', 'utf8');
  assert.ok(sessionsRouteSrc.includes("error: '会话不存在'") || sessionsRouteSrc.includes('error: "会话不存在"'), '后端缺失会话文件应返回「会话不存在」');
  assert.equal(
    trimFailureReason({ code: 'SESSION_NOT_FOUND', error: '会话不存在' }),
    '原因：找不到该会话的记录文件（可能目录已变化或文件已移除）。',
  );
  assert.equal(
    trimFailureReason({ code: 'SESSION_FILE_NOT_FOUND', reason: 'session_file_missing', error: 'session file not found' }),
    '原因：找不到该会话的记录文件（可能目录已变化或文件已移除）。',
  );
  assert.equal(
    trimFailureReason({ code: 'SESSION_NOT_FOUND', error: '会话里找不到该锚点' }),
    '原因：会话记录里找不到这条消息。',
  );
});

console.log('2. M14 内联媒体高置信提取、时钟域隔离新鲜窗、定向缓存失效与脱敏');

await check('P1 SendUserFile/present_files、Agent/Task/Skill 禁 P5 与 Read 单轮内存图 <= 4', () => {
  const turn = {
    timestamp: '2026-12-30T10:00:00.000Z',
    blocks: [
      { type: 'tool_use', toolCall: { id: 's1', name: 'SendUserFile', input: { files: ['/ws/deliver.png'] }, result: { content: 'sent', isError: false } } },
      { type: 'tool_use', toolCall: { id: 'p1', name: 'present_files', input: { paths: ['/ws/report.svg'] }, result: { content: 'ok', isError: false } } },
      { type: 'tool_use', toolCall: { id: 'ag1', name: 'Agent', input: {}, result: { content: 'saved to /ws/agent-good.png\n"/ws/agent-noise-p5.png"\n/ws/raw-p5.png', isError: false } } },
      { type: 'tool_use', toolCall: { id: 'ag2', name: 'Agent', input: {}, result: { content: '无关日志提及 /ws/工作区 R352/noise.png，最终图片已保存至 /ws/工作区 R352/subagent-result.png', isError: false } } },
      { type: 'tool_use', toolCall: { id: 'w1', name: 'Write', input: { file_path: '/ext/exported-diagram.svg' }, result: { content: 'Saved /ext/exported-diagram.svg', isError: false } } },
    ],
  };
  const items = media.extractTurnGalleryItems(turn, { workspaceRoot: '/ws' });
  const paths = items.map((i) => i.path);
  assert.ok(paths.includes('/ws/deliver.png'), 'SendUserFile P1 必须收录');
  assert.ok(paths.includes('/ws/report.svg'), 'present_files P1 必须收录');
  assert.ok(paths.includes('/ws/agent-good.png'), 'Agent P4 明确保存语义必须收录');
  assert.ok(paths.includes('/ws/工作区 R352/subagent-result.png'), 'Agent P4 含空格中文路径必须完整提取');
  assert.equal(paths.includes('/ws/工作区 R352/noise.png'), false, 'Agent 同行前段噪音路径不得误捞');
  assert.equal(paths.some((p) => p && p.endsWith('/-diagram.svg')), false, 'exported-diagram.svg 不得被动词正则误拆出 -diagram.svg');
  assert.equal(paths.includes('/ws/agent-noise-p5.png'), false, 'Agent 严禁 P5 扫日志');
  assert.equal(paths.includes('/ws/raw-p5.png'), false, 'Agent 严禁 P5 裸行噪音');

  // Read 单轮纯内存图上限 4 张 + 排除 UPLOAD_DIR 与用户原图
  const makeB64 = (n) => 'A'.repeat(80) + String(n).repeat(40) + 'Z'.repeat(80);
  const readManyTurn = {
    timestamp: '2026-12-30T10:00:00.000Z',
    blocks: [
      { type: 'tool_use', toolCall: { id: 'r-up', name: 'Read', input: { file_path: '/home/u/.claude-gui/uploads/u1.png' }, result: { content: '', images: [{ mime: 'image/png', data: makeB64(0) }], isError: false } } },
      ...Array.from({ length: 6 }, (_, i) => ({
        type: 'tool_use',
        toolCall: {
          id: `r-${i}`,
          name: 'Read',
          input: { file_path: `/ext/img-${i}.png` },
          result: { content: '', images: [{ mime: 'image/png', data: makeB64(i + 1) }], isError: false },
        },
      })),
    ],
  };
  const readItems = media.extractTurnGalleryItems(readManyTurn, { workspaceRoot: '/ws' });
  assert.equal(readItems.some((i) => i.path?.includes('uploads')), false, 'UPLOAD_DIR 原图必须过滤');
  const withFallback = readItems.filter((i) => i.fallbackImage);
  assert.equal(withFallback.length, 4, '单轮 Read 纯内存图上限严格 <= 4');
});

await check('单趟 O(N) buildTurnUserAttachmentsMap 覆盖主提问 + steered + 流式态', () => {
  const res = media.buildTurnUserAttachmentsMap([
    { type: 'user', uuid: 'u1', text: ['看图'], attachments: [{ path: '/ws/main-upload.png' }] },
    { type: 'user', uuid: 'u2', steered: true, text: ['再看这张'], attachments: [{ path: '/ws/steer-upload.png' }] },
    { type: 'turn', uuid: 't1', text: ['好的'] },
  ], '/ws');
  const set1 = res.byTurnUuid.get('t1');
  assert.ok(set1.has('/ws/main-upload.png') && set1.has('/ws/steer-upload.png'));
  assert.ok(res.latestActivePaths.has('/ws/main-upload.png') && res.latestActivePaths.has('/ws/steer-upload.png'));
});

await check('Read 15 分钟新鲜窗口严格隔离 server/client 时钟域且缺 Last-Modified 保守', () => {
  const serverTurnMs = Date.parse('2026-12-30T10:00:00.000Z');
  // server 域直接比对，绝不叠加 10 小时假 clockOffsetMs
  assert.equal(media.shouldDisplayReadMediaCandidate({
    probeResult: { ok: true, lastModifiedMs: serverTurnMs - 5 * 60_000, clockOffsetMs: 10 * 3600_000 },
    turnStartedAtMs: serverTurnMs,
    turnStartedSource: 'server',
  }), true);
  // 2 天前仓库旧图拦截
  assert.equal(media.shouldDisplayReadMediaCandidate({
    probeResult: { ok: true, lastModifiedMs: serverTurnMs - 48 * 3600_000, clockOffsetMs: 0 },
    turnStartedAtMs: serverTurnMs,
    turnStartedSource: 'server',
  }), false);
  // client 域对齐 clockOffsetMs（客户端慢 1 小时，服务端文件刚生成）
  const clientStart = serverTurnMs - 3600_000;
  assert.equal(media.shouldDisplayReadMediaCandidate({
    probeResult: { ok: true, lastModifiedMs: serverTurnMs - 60_000, clockOffsetMs: 3600_000 },
    turnStartedAtMs: clientStart,
    turnStartedSource: 'client',
  }), true);
  // 缺 Last-Modified：仅同回合含写盘/生图工具时保守放行
  assert.equal(media.shouldDisplayReadMediaCandidate({
    probeResult: { ok: true, lastModifiedMs: null, clockOffsetMs: 0 },
    turnStartedAtMs: serverTurnMs,
    turnStartedSource: 'server',
    turnHasWriteOrGenTool: false,
  }), false);
  assert.equal(media.shouldDisplayReadMediaCandidate({
    probeResult: { ok: true, lastModifiedMs: null, clockOffsetMs: 0 },
    turnStartedAtMs: serverTurnMs,
    turnStartedSource: 'server',
    turnHasWriteOrGenTool: true,
  }), true);
});

await check('probeInlineMedia ETag/Last-Modified/clockOffsetMs + 按 dedupeKey 精准订阅失效 + 200 LRU + 脱敏 basename', async () => {
  media.clearInlineMediaCaches();
  const url = media.buildInlineMediaUrl('/ws/out.png', '/ws');
  const key = media.normalizeMediaDedupeKey('/ws/out.png');
  let callCount = 0;
  const fakeFetch = async () => {
    callCount += 1;
    return {
      ok: true,
      status: 200,
      headers: {
        get: (h) => ({
          'ETag': `"v${callCount}"`,
          'Last-Modified': 'Wed, 30 Dec 2026 10:00:00 GMT',
          'Date': 'Wed, 30 Dec 2026 10:00:05 GMT',
          'X-CGUI-Media-Kind': 'image',
        }[h] || ''),
      },
    };
  };

  let notified = 0;
  const unsub = media.subscribeInlineMediaKey(key, () => { notified += 1; });
  const r1 = await media.probeInlineMedia(url, { fetchFn: fakeFetch });
  assert.equal(r1.ok, true);
  assert.equal(r1.ver, '"v1"');

  // 定向失效后仅通知订阅者并清缓存
  media.invalidateInlineMediaCache(['/ws/out.png']);
  assert.equal(notified, 1);
  assert.equal(media.peekProbeInlineMediaCache(url), null);
  const r2 = await media.probeInlineMedia(url, { fetchFn: fakeFetch });
  assert.equal(r2.ver, '"v2"');
  assert.ok(media.appendMediaVersionParam(url, r2.ver).includes('_v='));
  unsub();

  // 通道 ③ 按 (turnUuid, toolUseId, dedupeKey) 去重，支持同回合两次不同 toolUseId 覆写同名图
  assert.equal(media.shouldTriggerLiveMediaInvalidation('t1', 'tc1', key), true);
  assert.equal(media.shouldTriggerLiveMediaInvalidation('t1', 'tc1', key), false);
  assert.equal(media.shouldTriggerLiveMediaInvalidation('t1', 'tc2', key), true);

  // 跨平台安全 basename（覆盖 Windows 反斜杠且不泄露父目录）
  assert.equal(media.safeMediaBasename('C:\\Users\\alice\\docs\\out.png'), 'out.png');
  assert.equal(media.safeMediaBasename('/Users/alice/secret/pic.svg'), 'pic.svg');
});

console.log('3. M15 bgTaskState.js 终态收口、前置报错短路与 WS 重连双键对账');

await check('isBgTaskStillRunningToolResult 前置报错短路 + 数组 content 兼容 + run_in_background 校验', () => {
  // run_in_background: true 但启动即报错且无后台标志 → 立即收口 failed（绝不僵死）
  assert.equal(
    bg.classifyBgTaskToolResult({ is_error: true, content: 'Permission denied' }, null, { run_in_background: true }),
    'failed',
  );
  // 同步短命令正常返回（数组 content）→ 收口 done
  assert.equal(
    bg.classifyBgTaskToolResult({ is_error: false, content: [{ type: 'text', text: 'hello world' }] }, null, { run_in_background: false }),
    'done',
  );
  // 真正后台运行中（含 written to: .output 或 backgroundTaskId 或 run_in_background 非报错）→ running
  assert.equal(
    bg.isBgTaskStillRunningToolResult({ is_error: false, content: [{ type: 'text', text: 'Command running in background, written to: /tmp/a.output' }] }, null, null),
    true,
  );
  assert.equal(
    bg.isBgTaskStillRunningToolResult({ is_error: false, content: 'ok' }, { backgroundTaskId: 'bg-1' }, null),
    true,
  );
  assert.equal(
    bg.isBgTaskStillRunningToolResult({ is_error: false, content: 'launched' }, null, { run_in_background: true }),
    true,
  );
});

await check('finalizeBgTaskInMap 采信事件时间、跨会话隔离与幂等', () => {
  const init = {
    tu1: { id: 'tu1', shellId: 'sh-1', sessionId: 's1', status: 'running', livePhase: 'idle', startedAt: 1000 },
    tu2: { id: 'tu2', shellId: 'sh-2', sessionId: 's2', status: 'running', startedAt: 2000 },
  };
  // 跨会话拦截
  const cross = bg.finalizeBgTaskInMap(init, { toolUseId: 'tu1', status: 'completed', sessionId: 's2' });
  assert.equal(cross, init, '跨会话广播绝不误收 s1 的任务');

  // 正常按 shellId 反查收口，优先采信事件自身 timestamp 且清 livePhase
  const evTime = Date.parse('2026-12-30T10:05:00.000Z');
  const next = bg.finalizeBgTaskInMap(init, { taskId: 'sh-1', status: 'completed', eventTimestamp: '2026-12-30T10:05:00.000Z', sessionId: 's1' });
  assert.equal(next.tu1.status, 'done');
  assert.equal(next.tu1.finishedAt, evTime);
  assert.equal('livePhase' in next.tu1, false);
  assert.equal(next.tu2.status, 'running');

  // 幂等：已终态不再覆写
  const again = bg.finalizeBgTaskInMap(next, { toolUseId: 'tu1', status: 'failed', sessionId: 's1' });
  assert.equal(again, next);
});

await check('reconcileBgTasksAfterReconnect 双键匹配 + 5s 缓冲 + 保守收口 stopped', () => {
  const start = 100_000;
  const tasks = {
    'tu-live-by-id': { id: 'tu-live-by-id', shellId: 'sh-a', sessionId: 's1', status: 'running', startedAt: start - 20_000 },
    'tu-live-by-shell': { id: 'tu-live-by-shell', shellId: 'sh-b', sessionId: 's1', status: 'running', startedAt: start - 20_000 },
    'tu-grace': { id: 'tu-grace', shellId: 'sh-new', sessionId: 's1', status: 'running', startedAt: start - 2_000 },
    'tu-stale-in-live-proc': { id: 'tu-stale-in-live-proc', shellId: 'sh-gone', sessionId: 's1', status: 'running', startedAt: start - 15_000 },
    'tu-dead-proc': { id: 'tu-dead-proc', shellId: 'sh-dead', sessionId: 's-exited', status: 'running', startedAt: start - 1_000 },
  };
  const agents = [
    {
      kind: 'chat-process',
      sessionId: 's1',
      status: 'running',
      liveBgTasks: [{ toolUseId: 'tu-live-by-id', taskId: 'other' }],
      movedTasks: [{ toolUseId: 'other2', taskId: 'sh-b' }],
    },
  ];
  const out = bg.reconcileBgTasksAfterReconnect(tasks, agents, { reconcileStartTs: start, graceMs: 5000 });
  assert.equal(out['tu-live-by-id'].status, 'running', '按 toolUseId 命中存活集保持运行');
  assert.equal(out['tu-live-by-shell'].status, 'running', '按 shellId 命中存活集保持运行');
  assert.equal(out['tu-grace'].status, 'running', '5s 缓冲期内不误收');
  assert.equal(out['tu-stale-in-live-proc'].status, 'stopped', '超时且双键未命中保守收口 stopped');
  assert.equal(out['tu-dead-proc'].status, 'stopped', '所属 chat-process 已退出保守收口 stopped');
});

console.log(`\ncheck-r352-retry-media-bgtask: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
