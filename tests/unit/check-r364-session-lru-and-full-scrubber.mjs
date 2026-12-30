#!/usr/bin/env node
// r364 白盒单元测试：全会话回合索引、扩展分页、强校验 ETag/304、服务端组装缓存/订阅去重、
// 跨会话搜索 rg 初筛/流式解析/安全门禁，以及前端纯内存 LRU、切域隔离与三线互斥。
// Run: node tests/unit/check-r364-session-lru-and-full-scrubber.mjs

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, rmSync, symlinkSync, utimesSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { openRegularStream } from '../../server/utils/jsonl-parser.js';
import {
  isRoundPrompt,
  extractMessagePlainText,
  normalizeSingleLine,
  utf8ByteLength,
  buildTurnIndex,
  estimateValueBytes,
} from '../../server/utils/turn-index.js';
import {
  parseHistoryPaging,
  sliceMessagesForPage,
  HISTORY_PAGE_MAX_BYTES,
  HISTORY_UNTIL_MAX_BYTES,
} from '../../server/utils/history-pagination.js';
import {
  computeHistoryVersion,
  matchesIfNoneMatch,
  normalizeRelKey,
  subscribeParsedInflight,
  prepareSessionHistory,
  getSessionMessages,
  _resetParsedSessionCacheForTest,
  _getParsedSessionCacheStatsForTest,
} from '../../server/services/session-reader.js';
import {
  buildRgChildEnv,
  loadHiddenProjectsStrict,
  stripLongJsonDataPayloads,
  lineMatchesQueryPrefilter,
  resolveRgSearchPattern,
  scanSessionFileForSearch,
  _resetSearchStateForTest,
  _setSearchRuntimeHooksForTest,
} from '../../server/routes/search.js';
import { createSessionHistoryCache } from '../../client/src/utils/sessionHistoryCache.js';
import {
  reconcileRefreshedMessages,
  nextHistoryJumpSeq,
  resetHistoryJumpSeq,
  isHistoryJumpCurrent,
} from '../../client/src/utils/historyPaging.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('r364 白盒单元测试');

// ── 1. server/utils/turn-index.js ────────────────────────────────────────────
await test('1.1 isRoundPrompt: 行首锚定系统标签过滤、正文提及标签不误杀、纯图/附件放行', () => {
  assert.equal(isRoundPrompt({ type: 'user', text: '正常提问' }), true);
  assert.equal(isRoundPrompt({ type: 'user', text: '帮我分析 <task-notification> 出现的原因' }), true);
  assert.equal(isRoundPrompt({ type: 'user', text: '为什么会有 <local-command-stdout> 标签？' }), true);
  assert.equal(isRoundPrompt({ type: 'user', text: '', attachments: [{ name: 'a.png' }] }), true);

  assert.equal(isRoundPrompt({ type: 'turn', text: ['答'] }), false);
  assert.equal(isRoundPrompt({ type: 'user', text: '并入', steered: true }), false);
  assert.equal(isRoundPrompt({ type: 'user', text: '协同', fromCoordinator: true }), false);
  assert.equal(isRoundPrompt({ type: 'user', text: '元', isMeta: true }), false);
  assert.equal(isRoundPrompt({ type: 'user', text: '摘要', isCompactSummary: true }), false);
  assert.equal(isRoundPrompt({ type: 'user', text: '[Request interrupted by user]' }), false);
  assert.equal(isRoundPrompt({ type: 'user', text: '  <local-command-stdout>ok</local-command-stdout>' }), false);
  assert.equal(isRoundPrompt({ type: 'user', text: '<command-name>/clear</command-name>' }), false);
  assert.equal(isRoundPrompt({ type: 'user', text: '<task-notification>done</task-notification>' }), false);
  assert.equal(isRoundPrompt({ type: 'user', text: '<agent-message>hi</agent-message>' }), false);
  assert.equal(isRoundPrompt({ type: 'user', text: '<cgui-tool-retry>go</cgui-tool-retry>' }), false);
  assert.equal(extractMessagePlainText({ text: ['a', { type: 'text', text: 'b' }] }), 'a\nb');
});

await test('1.2 buildTurnIndex: 结构字段、纯图占位、不泄 thinking、超千轮裁头留尾、512KiB 仅剥 reply 不置截断', () => {
  const msgs = [
    { type: 'user', uuid: 'u0', text: '  第一行\n第二行  ', timestamp: '2026-12-30T08:00:00.000Z' },
    {
      type: 'turn',
      uuid: 't0',
      thinking: ['机密思考不应泄露'],
      blocks: [
        { type: 'thinking', content: '机密思考不应泄露' },
        { type: 'text', content: '首段助手回答正文' },
      ],
    },
    { type: 'user', uuid: 'u1', text: '', attachments: [{ name: 'pic.png' }], timestamp: '2026-12-30T08:01:00.000Z' },
    { type: 'user', uuid: 'u-steered', text: '中途并入', steered: true },
    { type: 'turn', uuid: 't1', text: ['纯图回答'] },
  ];
  const res = buildTurnIndex(msgs);
  assert.equal(res.turnIndexTotal, 2);
  assert.equal(res.turnIndexTruncated, false);
  assert.deepEqual(res.turnIndex[0], {
    turnIndex: 0,
    msgIndex: 0,
    uuid: 'u0',
    ts: '2026-12-30T08:00:00.000Z',
    text: '第一行 第二行',
    reply: '首段助手回答正文',
  });
  assert.equal(res.turnIndex[1].text, '[图片/附件]');
  assert.equal(res.turnIndex[1].reply, '纯图回答');
  assert.equal(res.turnIndex[1].msgIndex, 2);

  // 超 1000 轮裁头留尾：末项必须为 turnIndexTotal - 1
  const many = [];
  for (let i = 0; i < 1050; i += 1) {
    many.push({ type: 'user', uuid: `u-${i}`, text: `问题 ${i}` });
  }
  const cappedCount = buildTurnIndex(many);
  assert.equal(cappedCount.turnIndexTotal, 1050);
  assert.equal(cappedCount.turnIndexTruncated, true);
  assert.equal(cappedCount.turnIndex.length, 1000);
  assert.equal(cappedCount.turnIndex[0].turnIndex, 50);
  assert.equal(cappedCount.turnIndex.at(-1).turnIndex, 1049);

  // 字节上限：先从早轮剥离 reply（未丢弃轮次时 turnIndexTruncated 保持 false）
  const richMsgs = [];
  for (let i = 0; i < 20; i += 1) {
    richMsgs.push({ type: 'user', uuid: `r-${i}`, text: `问${i}` });
    richMsgs.push({ type: 'turn', uuid: `a-${i}`, text: ['回'.repeat(120)] });
  }
  const strippedOnly = buildTurnIndex(richMsgs, { maxBytes: 4500 });
  assert.equal(strippedOnly.turnIndex.length, 20);
  assert.equal(strippedOnly.turnIndexTruncated, false, '仅剥离 reply 未丢弃轮次不得置 turnIndexTruncated');
  assert.equal(strippedOnly.turnIndex[0].reply, '');
  assert.ok(utf8ByteLength(JSON.stringify(strippedOnly.turnIndex)) <= 4500);

  // 全剥 reply 仍超限：裁头留尾并置 turnIndexTruncated = true，末项为最新轮次
  const headDropped = buildTurnIndex(richMsgs, { maxBytes: 800 });
  assert.equal(headDropped.turnIndexTruncated, true);
  assert.ok(headDropped.turnIndex.length > 0 && headDropped.turnIndex.length < 20);
  assert.equal(headDropped.turnIndex.at(-1).turnIndex, 19);
  assert.ok(utf8ByteLength(JSON.stringify(headDropped.turnIndex)) <= 800);
});

await test('1.3 estimateValueBytes: 结构化单源不双算 turn.blocks、WeakSet 判环、深度/节点触顶 Fail-Safe', () => {
  const payload = 'a'.repeat(10_000);
  const turnWithBlocks = {
    type: 'turn',
    text: [payload],
    thinking: [payload],
    toolCalls: [{ id: '1', input: { x: payload } }],
    blocks: [{ type: 'text', content: payload }],
  };
  const est = estimateValueBytes(turnWithBlocks, 1_000_000);
  // 应只计 blocks 里的 10000*2 字节，绝不计成 4 份（80000+）
  assert.ok(est >= 20_000 && est < 30_000, `单源估算应接近 20KB，实际 ${est}`);

  // 循环引用不栈溢出
  const cyc = { name: 'loop' };
  cyc.self = cyc;
  assert.ok(estimateValueBytes(cyc, 10_000) < 10_000);

  // 深度超 16 Fail-Safe 返回 budget + 1
  let deep = { v: 1 };
  for (let i = 0; i < 20; i += 1) deep = { child: deep };
  assert.equal(estimateValueBytes(deep, 5000), 5001);

  // 超预算 Fail-Safe 返回 budget + 1
  assert.equal(estimateValueBytes({ big: 'x'.repeat(5000) }, 1000), 1001);
});

// ── 2. server/utils/history-pagination.js ────────────────────────────────────
await test('2.1 parseHistoryPaging: 互斥参数、重复数组、脏数字、includeTurnIndex 与 anchorUuid 默认 limit', () => {
  assert.equal(parseHistoryPaging({ limit: '10abc' }).ok, false);
  assert.equal(parseHistoryPaging({ before: '5xyz' }).ok, false);
  assert.equal(parseHistoryPaging({ limit: ['10', '20'] }).ok, false);
  assert.equal(parseHistoryPaging({ anchorUuid: 'u1', before: '10' }).ok, false);
  assert.equal(parseHistoryPaging({ anchorUuid: 'u1', untilUuid: 'u2', limit: '10' }).ok, false);
  assert.equal(parseHistoryPaging({ untilUuid: 'u1' }).ok, false, '传 untilUuid 必传 limit');
  assert.equal(parseHistoryPaging({ untilUuid: '../evil', limit: '10' }).ok, false);
  assert.equal(parseHistoryPaging({ includeTurnIndex: 'true' }).ok, false);

  const aDef = parseHistoryPaging({ anchorUuid: 'u-123' });
  assert.equal(aDef.ok, true);
  assert.equal(aDef.limit, 120, '传 anchorUuid 缺省 limit 归一为 120');
  assert.equal(aDef.anchorUuid, 'u-123');

  const inc0 = parseHistoryPaging({ limit: '120', includeTurnIndex: '0' });
  assert.equal(inc0.ok, true);
  assert.equal(inc0.includeTurnIndex, false);
});

await test('2.2 sliceMessagesForPage: untilUuid 单跳 16MiB 扩展与超限未达、anchorUuid 覆及尾端回归常规态与大轮保完整', () => {
  const MB = 1024 * 1024;
  const msgs = [];
  for (let i = 0; i < 40; i += 1) {
    msgs.push({ type: 'user', uuid: `u-${i}`, text: `问 ${i}` });
    msgs.push({ type: 'turn', uuid: `t-${i}`, text: [`答 ${i}`] });
  }
  // untilUuid 缺 before 默认从尾端 total 起向前覆盖
  const uHit = sliceMessagesForPage(msgs, { limit: 10, untilUuid: 'u-20' });
  assert.equal(uHit.anchorFound, true);
  assert.equal(uHit.untilReached, true);
  assert.equal(uHit.messages[0].uuid, 'u-20');
  assert.equal(uHit.messages.at(-1).uuid, 't-39');

  // untilUuid 不存在
  const uMiss = sliceMessagesForPage(msgs, { limit: 10, untilUuid: 'no-such' });
  assert.equal(uMiss.anchorFound, false);
  assert.equal(uMiss.untilReached, false);

  // untilUuid 中间体积超 16MiB -> anchorFound: true, untilReached: false
  const heavy = [];
  for (let i = 0; i < 12; i += 1) {
    heavy.push({ type: 'user', uuid: `hu-${i}`, text: `重问 ${i}` });
    heavy.push({ type: 'turn', uuid: `ht-${i}`, text: ['x'.repeat(2 * MB)] });
  }
  const uOver = sliceMessagesForPage(heavy, { limit: 4, untilUuid: 'hu-0' });
  assert.equal(uOver.anchorFound, true);
  assert.equal(uOver.untilReached, false);
  assert.ok(Buffer.byteLength(JSON.stringify(uOver.messages), 'utf8') <= HISTORY_UNTIL_MAX_BYTES + 2 * MB);

  // anchorUuid 在中段 -> anchorMode: true, hasNewer: true，严格省略 untilReached
  const aMid = sliceMessagesForPage(msgs, { limit: 10, anchorUuid: 'u-5' });
  assert.equal(aMid.anchorFound, true);
  assert.equal(aMid.anchorMode, true);
  assert.equal(aMid.hasNewer, true);
  assert.equal('untilReached' in aMid, false);
  assert.ok(aMid.messages.some((m) => m.uuid === 'u-5'));

  // anchorUuid 覆及尾端 (end === total) -> 自然回归 anchorMode: false, hasNewer: false
  const aTail = sliceMessagesForPage(msgs, { limit: 20, anchorUuid: 'u-38' });
  assert.equal(aTail.anchorFound, true);
  assert.equal(aTail.anchorMode, false);
  assert.equal(aTail.hasNewer, false);
  assert.equal(aTail.messages.at(-1).uuid, 't-39');

  // 单轮回复超 8 MiB 但 <= 50 MiB -> anchorUuid 仍保完整回合
  const bigTurn = [
    { type: 'user', uuid: 'bt-0', text: '开头' },
    { type: 'turn', uuid: 'bta-0', text: ['答0'] },
    { type: 'user', uuid: 'bt-1', text: '大图轮' },
    { type: 'turn', uuid: 'bta-1', text: ['y'.repeat(HISTORY_PAGE_MAX_BYTES + MB)] },
    { type: 'user', uuid: 'bt-2', text: '结尾' },
    { type: 'turn', uuid: 'bta-2', text: ['答2'] },
  ];
  const aBig = sliceMessagesForPage(bigTurn, { limit: 4, anchorUuid: 'bt-1' });
  assert.equal(aBig.anchorFound, true);
  assert.deepEqual(aBig.messages.map((m) => m.uuid), ['bt-1', 'bta-1']);
});

// ── 3. ETag / If-None-Match / parsedInflight / 服务端缓存 ────────────────────
await test('3.1 ETag 规范化十进制参数 + RFC 9110 If-None-Match 弱比较 + parsedInflight 订阅去重', async () => {
  const v1 = computeHistoryVersion('sig-abc', { limit: 120 });
  const v2 = computeHistoryVersion('sig-abc', { limit: Number('0120') });
  assert.equal(v1, v2, 'limit=0120 与 limit=120 共享同一 historyVersion');
  const vAnchorDefault = computeHistoryVersion('sig-abc', { anchorUuid: 'u1' });
  const vAnchor120 = computeHistoryVersion('sig-abc', { anchorUuid: 'u1', limit: 120 });
  assert.equal(vAnchorDefault, vAnchor120, 'anchorUuid 缺 limit 归一为 120');
  const vNoIdx = computeHistoryVersion('sig-abc', { limit: 120, includeTurnIndex: false });
  assert.notEqual(v1, vNoIdx, 'includeTurnIndex 差异须产生不同 ETag');

  const etag = `W/"${v1}"`;
  assert.equal(matchesIfNoneMatch('*', etag), true);
  assert.equal(matchesIfNoneMatch(etag, etag), true);
  assert.equal(matchesIfNoneMatch(`"${v1}"`, etag), true, '弱比较强/弱实体标签等价');
  assert.equal(matchesIfNoneMatch(`W/"other", "${v1}", W/"x"`, etag), true);
  assert.equal(matchesIfNoneMatch('W/"mismatch"', etag), false);

  assert.equal(normalizeRelKey('.\\a\\B.jsonl', { platform: 'win32' }), 'a/b.jsonl');
  assert.equal(normalizeRelKey('./a/B.jsonl', { platform: 'posix' }), 'a/B.jsonl');

  // parsedInflight：入口已 aborted 快拒、单端取消不中断他端、全部取消才 abort 底层
  _resetParsedSessionCacheForTest();
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    subscribeParsedInflight('k-pre', preAborted.signal, async () => 'never'),
    { name: 'AbortError' },
  );
  assert.equal(_getParsedSessionCacheStatsForTest().inflight, 0);

  let runnerCalls = 0;
  let underlyingAborted = false;
  let resolveRun;
  const runPromise = new Promise((r) => { resolveRun = r; });
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = subscribeParsedInflight('k-shared', c1.signal, (sig) => {
    runnerCalls += 1;
    sig.addEventListener('abort', () => { underlyingAborted = true; });
    return runPromise;
  });
  const p2 = subscribeParsedInflight('k-shared', c2.signal, () => {
    runnerCalls += 1;
    return runPromise;
  });
  assert.equal(runnerCalls, 1);
  c1.abort();
  await assert.rejects(p1, { name: 'AbortError' });
  assert.equal(underlyingAborted, false, '仍有存活订阅者 c2 不得中止底层');
  resolveRun('ok-shared');
  assert.equal(await p2, 'ok-shared');

  // 全部取消 → 先删键再 abort
  let abortedAll = false;
  const c3 = new AbortController();
  const p3 = subscribeParsedInflight('k-all', c3.signal, (sig) => new Promise((_r, rej) => {
    sig.addEventListener('abort', () => {
      abortedAll = true;
      assert.equal(_getParsedSessionCacheStatsForTest().inflight, 0, 'abort 前必须先删除 inflight 键');
      rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
  }));
  c3.abort();
  await assert.rejects(p3, { name: 'AbortError' });
  assert.equal(abortedAll, true);
});

await test('3.2 服务端历史缓存仅按 contentSig 跨分页命中 + includeTurnIndex=0 严格省略三键 + 子代理指纹失效', async () => {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const tmpHome = mkdtempSync(join(tmpdir(), 'r364-hist-unit-'));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  _resetParsedSessionCacheForTest();
  try {
    const ph = '-tmp-r364-proj';
    const sid = '11111111-1111-4111-8111-111111111111';
    const projDir = join(tmpHome, '.claude', 'projects', ph);
    mkdirSync(projDir, { recursive: true });
    const lines = [];
    for (let i = 0; i < 6; i += 1) {
      lines.push(JSON.stringify({ type: 'user', uuid: `u-${i}`, timestamp: `2026-12-30T08:0${i}:00.000Z`, message: { role: 'user', content: `问题 ${i}` } }));
      lines.push(JSON.stringify({ type: 'assistant', uuid: `a-${i}`, timestamp: `2026-12-30T08:0${i}:05.000Z`, message: { id: `m-${i}`, model: 'claude-sonnet-4-5', content: [{ type: 'text', text: `回复 ${i}` }] } }));
    }
    writeFileSync(join(projDir, `${sid}.jsonl`), `${lines.join('\n')}\n`);

    const p1 = await getSessionMessages(sid, ph, { limit: 4 });
    assert.equal(p1.messages.length, 4);
    assert.equal(p1.turnIndex.length, 6);
    assert.equal(p1.turnIndexTotal, 6);
    assert.equal(p1.turnIndexTruncated, false);
    assert.equal('anchorFound' in p1, false);
    assert.equal('untilReached' in p1, false);
    assert.equal(_getParsedSessionCacheStatsForTest().entries, 1);

    // 不同分页参数共享同一 contentSig 缓存条目，includeTurnIndex=0 严格省略三键
    const p2 = await getSessionMessages(sid, ph, { limit: 4, before: p1.beforeCursor, includeTurnIndex: false });
    assert.equal(_getParsedSessionCacheStatsForTest().entries, 1, '不同分页参数不得新建缓存条目');
    assert.equal('turnIndex' in p2, false);
    assert.equal('turnIndexTotal' in p2, false);
    assert.equal('turnIndexTruncated' in p2, false);

    // 追加子代理文件 -> 指纹必然变化
    const fpBefore = await prepareSessionHistory(sid, ph, { limit: 4 });
    const subDir = join(projDir, sid, 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'agent-a1.jsonl'), `${JSON.stringify({ type: 'assistant', uuid: 'sa-1', message: { id: 'sm-1', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'sub' }], usage: { input_tokens: 10, output_tokens: 5 } } })}\n`);
    const fpAfter = await prepareSessionHistory(sid, ph, { limit: 4 });
    assert.notEqual(fpBefore.contentSig, fpAfter.contentSig, '新增子代理转写必须使指纹与 ETag 变化');

    // 子代理视图：includeTurnIndex=1 恒返空索引，includeTurnIndex=0 严格省略三键
    const agent1 = await getSessionMessages('agent-a1', ph, { limit: 10 });
    assert.equal(agent1.view.kind, 'agent');
    assert.deepEqual(agent1.turnIndex, []);
    assert.equal(agent1.turnIndexTotal, 0);
    assert.equal(agent1.turnIndexTruncated, false);
    const agent0 = await getSessionMessages('agent-a1', ph, { limit: 10, includeTurnIndex: false });
    assert.equal('turnIndex' in agent0, false);
  } finally {
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevUserProfile;
    _resetParsedSessionCacheForTest();
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ── 4. server/routes/search.js ───────────────────────────────────────────────
await test('4.1 search 纯函数: buildRgChildEnv 白名单、base64 跳过与滑窗预筛、斜杠命令宽初筛', () => {
  const posixEnv = buildRgChildEnv({
    PATH: '/usr/bin',
    HOME: '/tmp/h',
    RIPGREP_CONFIG_PATH: '/evil',
    HTTPS_PROXY: 'http://127.0.0.1:7897',
    ANTHROPIC_API_KEY: 'sk-secret',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CGUI_TOKEN: 'secret',
  }, 'darwin');
  assert.deepEqual(Object.keys(posixEnv).sort(), ['HOME', 'PATH']);

  const winEnv = buildRgChildEnv({
    path: 'C:\\Windows\\System32',
    systemroot: 'C:\\Windows',
    RIPGREP_CONFIG_PATH: 'C:\\bad',
    CLAUDE_API_KEY: 'secret',
  }, 'win32');
  assert.equal(winEnv.PATH, 'C:\\Windows\\System32');
  assert.equal(winEnv.SystemRoot, 'C:\\Windows');
  assert.equal(winEnv.NoDefaultCurrentDirectoryInExePath, '1');
  assert.equal('RIPGREP_CONFIG_PATH' in winEnv, false);

  // 转义安全跳过 >1024 字符 "data" 段，保留短 "data" 与后续正文
  const b64 = 'A'.repeat(4000) + '\\"' + 'B'.repeat(4000);
  const lineWithImg = `{"type":"user","data":"short-val","message":{"content":[{"type":"image","source":{"data":"${b64}"}},{"type":"text","text":"real-needle-99"}]}}`;
  const stripped = stripLongJsonDataPayloads(lineWithImg);
  assert.ok(stripped.includes('"data":"short-val"'), '短 data 字段须保留');
  assert.ok(stripped.includes('real-needle-99'), '后续正文须保留');
  assert.ok(!stripped.includes('AAAA'), '超长 data 载荷须跳过');

  // 跳过后仍 >256KiB 触发 64KiB 重叠滑窗，跨 64KiB 边界关键词不得漏检
  const boundaryLine = 'x'.repeat(64 * 1024 - 4) + 'CrossEdgeKey' + 'y'.repeat(260 * 1024);
  assert.equal(lineMatchesQueryPrefilter(boundaryLine, ['crossedgekey']), true);
  assert.equal(lineMatchesQueryPrefilter(boundaryLine, ['not-present-xyz']), false);

  // 斜杠命令仅匹配 /^\/\S+\s+/
  assert.equal(resolveRgSearchPattern('/compact auth').rgPattern, '/compact');
  assert.equal(resolveRgSearchPattern('/ foo').rgPattern, '/ foo', '"/ foo" 不得退化为单字符 "/"');
  assert.equal(resolveRgSearchPattern('--flag').rgPattern, '--flag');
});

await test('4.2 search 端到端 HTTP 契约: 参数校验、prefs Fail-Closed、mtime 降序、满 5 条正文后追踪末尾标题与无 rg 降级', async () => {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const tmpHome = mkdtempSync(join(tmpdir(), 'r364-search-unit-'));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  _resetSearchStateForTest();

  const searchRouter = (await import('../../server/routes/search.js')).default;
  const app = express();
  app.use('/api', searchRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 缺省 q 返 200 []
    const rEmpty = await fetch(`${base}/api/search`);
    assert.equal(rEmpty.status, 200);
    assert.deepEqual(await rEmpty.json(), { q: '', hits: [], truncated: false });

    // 控制字符 \v 在 trim 前拦截 -> 400
    const rCtrl = await fetch(`${base}/api/search?q=${encodeURIComponent('\vhello')}`);
    assert.equal(rCtrl.status, 400);
    assert.equal((await rCtrl.json()).code, 'SEARCH_INVALID_QUERY');

    // 超 256 字符、重复参数、脏 limit -> 400
    assert.equal((await fetch(`${base}/api/search?q=${'a'.repeat(257)}`)).status, 400);
    assert.equal((await fetch(`${base}/api/search?q=ab&q=cd`)).status, 400);
    assert.equal((await fetch(`${base}/api/search?q=ab&limit=10abc`)).status, 400);

    // 构造 2 个会话：新会话含 6 条正文 + 旧改名被末尾新改名覆盖；旧会话含续聊 summary
    const projDir = join(tmpHome, '.claude', 'projects', '-proj-a');
    mkdirSync(projDir, { recursive: true });
    const oldFile = join(projDir, 'sess-old.jsonl');
    const newFile = join(projDir, 'sess-new.jsonl');
    writeFileSync(oldFile, [
      JSON.stringify({ type: 'summary', summary: '续聊摘要含 alphaKey', timestamp: '2026-12-29T00:00:00.000Z' }),
    ].join('\n') + '\n');
    const newLines = [
      JSON.stringify({ type: 'custom-title', customTitle: '旧标题含 alphaKey' }),
      ...Array.from({ length: 6 }, (_, i) => JSON.stringify({
        type: 'user',
        timestamp: `2026-12-30T01:0${i}:00.000Z`,
        message: { content: `正文第 ${i} 条 alphaKey` },
      })),
      JSON.stringify({ type: 'custom-title', customTitle: '最终标题含 alphaKey' }),
    ];
    writeFileSync(newFile, `${newLines.join('\n')}\n`);
    const tOld = new Date('2026-12-29T00:00:00.000Z');
    const tNew = new Date('2026-12-30T05:00:00.000Z');
    utimesSync(oldFile, tOld, tOld);
    utimesSync(newFile, tNew, tNew);

    // 符号链接文件必须被双层 lstat 拒绝
    const outsideFile = join(tmpHome, 'secret.jsonl');
    writeFileSync(outsideFile, `${JSON.stringify({ type: 'user', message: { content: 'alphaKey from symlink' } })}\n`);
    symlinkSync(outsideFile, join(projDir, 'sess-link.jsonl'));

    // prefs.json 含其他字段但缺省 hiddenProjects -> 合法 200
    mkdirSync(join(tmpHome, '.claude-gui'), { recursive: true });
    writeFileSync(join(tmpHome, '.claude-gui', 'prefs.json'), JSON.stringify({ displayName: 'Tester' }));

    // 强制无 rg 走纯 Node 流式降级验证一致性
    _setSearchRuntimeHooksForTest({ resolveToolFn: () => ({ installed: false, path: null }) });
    const rOk = await fetch(`${base}/api/search?q=alphaKey`);
    assert.equal(rOk.status, 200);
    const body = await rOk.json();
    // 新会话在前，5 条配额：1 最终标题 + 4 正文；旧会话在后 1 条 prompt；软链文件零命中
    assert.equal(body.hits.length, 6);
    assert.equal(body.hits[0].sessionId, 'sess-new');
    assert.equal(body.hits[0].matchSource, 'title');
    assert.equal(body.hits[0].role, 'title');
    assert.ok(body.hits[0].snippet.includes('最终标题'), '须命中最末生效标题而非旧标题');
    assert.equal(body.hits.filter((h) => h.sessionId === 'sess-new').length, 5);
    assert.equal(body.hits[5].sessionId, 'sess-old');
    assert.equal(body.hits[5].matchSource, 'prompt');
    assert.equal(body.hits[5].role, 'user');
    assert.equal(body.hits.some((h) => h.sessionId === 'sess-link'), false);

    // prefs.json 损坏 -> Fail-Closed 脱敏 500 SEARCH_PREFS_UNAVAILABLE（零绝对路径泄露）
    writeFileSync(join(tmpHome, '.claude-gui', 'prefs.json'), '{broken json');
    const rBadPrefs = await fetch(`${base}/api/search?q=alphaKey`);
    assert.equal(rBadPrefs.status, 500);
    const badText = await rBadPrefs.text();
    const badJson = JSON.parse(badText);
    assert.equal(badJson.code, 'SEARCH_PREFS_UNAVAILABLE');
    assert.equal(badText.includes(tmpHome), false, '500 严禁泄露绝对路径');

    // hiddenProjects 非纯字符串数组 -> Fail-Closed 500
    writeFileSync(join(tmpHome, '.claude-gui', 'prefs.json'), JSON.stringify({ hiddenProjects: [123] }));
    assert.equal((await fetch(`${base}/api/search?q=alphaKey`)).status, 500);
    await assert.rejects(loadHiddenProjectsStrict(join(tmpHome, '.claude-gui', 'prefs.json')), { code: 'SEARCH_PREFS_UNAVAILABLE' });

    // 验证 scanSessionFileForSearch 直接调用同样正常
    const directHits = await scanSessionFileForSearch({
      projectHash: '-proj-a',
      sessionId: 'sess-new',
      filePath: newFile,
      mtimeMs: tNew.getTime(),
    }, 'alphaKey');
    assert.equal(directHits.length, 5);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevUserProfile;
    _resetSearchStateForTest();
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ── 5. 前端纯内存 LRU、切域隔离与白名单合并 ──────────────────────────────────
await test('5.1 sessionHistoryCache: pending 禁读写、pending->local 不递增 scopeEpoch、跨安全域清空、15条/预算驱逐与成对版本锁', () => {
  const c = createSessionHistoryCache({ maxEntries: 3, maxBytes: 200_000, singleMaxBytes: 100_000, initialScope: 'pending' });
  assert.equal(c.put('p', 's1', { messages: [{ uuid: '1', text: 'a' }] }), false, 'pending 态禁写');
  assert.equal(c.peek('p', 's1'), null, 'pending 态禁读');

  // pending -> local 不递增 scopeEpoch，仅解封
  const s1 = c.handleScopeChange('local', 'pending');
  assert.equal(s1.changed, true);
  assert.equal(s1.cleared, false);
  assert.equal(s1.scopeEpoch, 0);

  // anchorMode 严禁入缓存与滚表
  assert.equal(c.put('p', 'sa', { messages: [{ uuid: 'a' }], paging: { anchorMode: true } }), false);
  assert.equal(c.setScroll('p0', 'sa', { scrollTop: 100, anchorMode: true }), false);

  // 成对版本锁：loadOlderMessages (preserveTailMeta) 绝不动 tailVersion 与 tailRequestLimit
  assert.equal(c.put('p', 's1', {
    messages: [{ uuid: 'm2', text: 'b' }],
    paging: { beforeCursor: 1, total: 2, hasMore: true },
    tailVersion: 'ver-1',
    tailRequestLimit: 120,
    dirty: false,
  }), true);
  assert.equal(c.put('p', 's1', {
    messages: [{ uuid: 'm1', text: 'a' }, { uuid: 'm2', text: 'b' }],
    paging: { beforeCursor: 0, total: 2, hasMore: false },
    tailVersion: 'should-ignore',
    tailRequestLimit: 240,
  }, { preserveTailMeta: true }), true);
  const hit1 = c.peek('p', 's1');
  assert.equal(hit1.messages.length, 2);
  assert.equal(hit1.tailVersion, 'ver-1');
  assert.equal(hit1.tailRequestLimit, 120);

  // LRU 3 条驱逐（访问 s1 刷新顺序后，写入 s2/s3/s4 淘汰 s2）
  c.put('p', 's2', { messages: [{ uuid: '2' }] });
  c.put('p', 's3', { messages: [{ uuid: '3' }] });
  assert.ok(c.peek('p', 's1'));
  c.put('p', 's4', { messages: [{ uuid: '4' }] });
  assert.equal(c.peek('p', 's2'), null);
  assert.ok(c.peek('p', 's1'));

  // 跨安全域 local -> tunnel:readonly-approve 递增 scopeEpoch 并清空双表
  c.setScroll('p0', 's1', { scrollTop: 200, atBottom: false });
  const s2 = c.handleScopeChange('tunnel:readonly-approve', 'local');
  assert.equal(s2.cleared, true);
  assert.equal(s2.scopeEpoch, 1);
  assert.equal(c.peek('p', 's1'), null);
  assert.equal(c.getScroll('p0', 's1'), null);
  // 旧 scopeEpoch 晚到写入必须被拦截
  assert.equal(c.put('p', 's1', { messages: [{ uuid: 'old' }] }, { reqScopeEpoch: 0 }), false);
});

await test('5.2 reconcileRefreshedMessages: 白名单 A (idx >= 0) 与白名单 B 末轮接缝验证、缩短与断档整份替换', () => {
  const msg = (i, type = 'user') => ({ type, uuid: `u-${i}`, text: `消息 ${i}` });
  const owned = [msg(10), msg(11, 'turn'), msg(12), msg(13, 'turn')];

  // 白名单 A idx === 0（相同窗口刷新）：incremental 不中止 older
  const rSame = reconcileRefreshedMessages(owned, owned, {
    existingBeforeCursor: 10,
    incomingBeforeCursor: 10,
    existingTotal: 14,
    incomingTotal: 14,
  });
  assert.equal(rSame.mode, 'incremental');

  // 白名单 A idx > 0：保留前缀
  const rOverlap = reconcileRefreshedMessages(owned, [msg(12), msg(13, 'turn'), msg(14)], {
    existingBeforeCursor: 10,
    incomingBeforeCursor: 12,
    existingTotal: 14,
    incomingTotal: 15,
  });
  assert.equal(rOverlap.mode, 'incremental');
  assert.equal(rOverlap.messages.length, 5);
  assert.equal(rOverlap.beforeCursor, 10);

  // 白名单 B：紧邻接缝的末轮提问在 turnIndex 且 msgIndex < respStart -> 精确尾接
  const rSeam = reconcileRefreshedMessages(owned, [msg(14), msg(15, 'turn')], {
    existingBeforeCursor: 10,
    incomingBeforeCursor: 14,
    existingTotal: 14,
    incomingTotal: 16,
    incomingTurnIndex: [{ uuid: 'u-12', msgIndex: 12 }, { uuid: 'u-14', msgIndex: 14 }],
  });
  assert.equal(rSeam.mode, 'incremental');
  assert.equal(rSeam.messages.length, 6);

  // 白名单 B 缺少 turnIndex 验证（不同分支或截断）-> 安全降级整份替换
  const rNoProof = reconcileRefreshedMessages(owned, [msg(14), msg(15, 'turn')], {
    existingBeforeCursor: 10,
    incomingBeforeCursor: 14,
    existingTotal: 14,
    incomingTotal: 16,
    incomingTurnIndex: [{ uuid: 'other-branch', msgIndex: 12 }],
  });
  assert.equal(rNoProof.mode, 'replace');
  assert.equal(rNoProof.messages.length, 2);

  // 缩短 -> replace
  const rShort = reconcileRefreshedMessages(owned, [msg(10)], {
    existingBeforeCursor: 10,
    incomingBeforeCursor: 0,
    existingTotal: 14,
    incomingTotal: 5,
  });
  assert.equal(rShort.mode, 'replace');

  // jump 代号独立递增与 reset
  const j1 = nextHistoryJumpSeq(undefined, 0, 's1');
  assert.equal(isHistoryJumpCurrent(j1.seqs, 0, 's1', j1.seq), true);
  const jr = resetHistoryJumpSeq(j1.seqs, 0);
  assert.equal(isHistoryJumpCurrent(jr, 0, 's1', j1.seq), false);
});

await test('5.3 回归: 纯图用户消息计入 turnIndex 占位文案 & projects 根目录 chmod 000 绕过 2s 热缓存返 500', async () => {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const tmpHome = mkdtempSync(join(tmpdir(), 'r364-reg-unit-'));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  _resetParsedSessionCacheForTest();
  _resetSearchStateForTest();

  const projectsRoot = join(tmpHome, '.claude', 'projects');
  const ph = '-proj-reg';
  const projDir = join(projectsRoot, ph);
  mkdirSync(projDir, { recursive: true });
  const sid = 'sess-img-only';
  const filePath = join(projDir, `${sid}.jsonl`);
  writeFileSync(filePath, [
    JSON.stringify({
      type: 'user',
      uuid: 'u-img-1',
      parentUuid: null,
      timestamp: '2026-12-30T01:00:00.000Z',
      message: {
        role: 'user',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }],
      },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a-img-1',
      parentUuid: 'u-img-1',
      timestamp: '2026-12-30T01:00:05.000Z',
      message: { id: 'm-img-1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '收到纯图消息' }] },
    }),
  ].join('\n') + '\n');

  const searchRouter = (await import('../../server/routes/search.js')).default;
  const app = express();
  app.use('/api', searchRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const hist = await getSessionMessages(sid, ph, { limit: 20, includeTurnIndex: true });
    assert.equal(hist.turnIndex.length, 1, '纯图用户提问须计入 turnIndex');
    assert.equal(hist.turnIndex[0].uuid, 'u-img-1');
    assert.ok(hist.turnIndex[0].text.length > 0, '纯图用户提问须生成非空占位文案');

    // 先热查一次灌入 2s 目录缓存，随后立刻 chmod 000（非 root 且非 Windows 校验）
    const warm = await fetch(`${base}/api/search?q=收到纯图`);
    assert.equal(warm.status, 200);
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      chmodSync(projectsRoot, 0o000);
      try {
        const denied = await fetch(`${base}/api/search?q=收到纯图`);
        assert.equal(denied.status, 500, 'projects 根目录 chmod 000 在热缓存期内须立即返回 500');
        const body = await denied.json();
        assert.equal(body.code, 'SEARCH_FAILED');
        assert.ok(!JSON.stringify(body).includes(tmpHome), '500 报错不得泄露本机绝对路径');
      } finally {
        chmodSync(projectsRoot, 0o755);
      }
    }
  } finally {
    await new Promise((r) => server.close(r));
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevUserProfile;
    _resetParsedSessionCacheForTest();
    _resetSearchStateForTest();
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ── 6. R1 独立裁判与安全审计全量回归测试 ───────────────────────────────────────
await test('6.1 R1 致命 #1: macOS hiddenProjects 大小写变体拦截 + realpath/basename 二次核验', async () => {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const tmpHome = mkdtempSync(join(tmpdir(), 'r364-r1-case-'));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  _resetSearchStateForTest();
  _setSearchRuntimeHooksForTest({ platform: 'darwin' });

  const projDir = join(tmpHome, '.claude', 'projects', '-Users-Alice-SecretProj');
  const prefsDir = join(tmpHome, '.claude-gui');
  mkdirSync(projDir, { recursive: true });
  mkdirSync(prefsDir, { recursive: true });
  writeFileSync(join(projDir, 'sess-secret.jsonl'), `${JSON.stringify({
    type: 'user',
    timestamp: '2026-12-30T01:00:00.000Z',
    message: { content: 'r1CaseLeakToken999' },
  })}\n`);
  writeFileSync(join(prefsDir, 'prefs.json'), JSON.stringify({
    hiddenProjects: ['-Users-Alice-SecretProj'],
  }));

  const searchRouter = (await import('../../server/routes/search.js')).default;
  const app = express();
  app.use('/api', searchRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1) loadHiddenProjectsStrict 在 darwin 下统一小写化
    const hiddenDarwin = await loadHiddenProjectsStrict(join(prefsDir, 'prefs.json'), 'darwin');
    assert.equal(hiddenDarwin.has('-users-alice-secretproj'), true, 'darwin 下 hiddenProjects 须统一小写');

    // 2) 小写变体 projectHash 必须被拦截返回空 hits
    const rLower = await fetch(`${base}/api/search?q=r1CaseLeakToken999&projectHash=-users-alice-secretproj`);
    assert.equal(rLower.status, 200);
    assert.deepEqual((await rLower.json()).hits, [], 'macOS 下小写变体 projectHash 绝不可绕过 hiddenProjects');

    // 3) 混合大小写变体与全局搜索同样不可泄露隐藏项目
    const rMixed = await fetch(`${base}/api/search?q=r1CaseLeakToken999&projectHash=-USERS-alice-secretproj`);
    assert.equal(rMixed.status, 200);
    assert.deepEqual((await rMixed.json()).hits, []);
    const rAll = await fetch(`${base}/api/search?q=r1CaseLeakToken999`);
    assert.equal(rAll.status, 200);
    assert.deepEqual((await rAll.json()).hits, []);
  } finally {
    await new Promise((r) => server.close(r));
    _setSearchRuntimeHooksForTest({ platform: process.platform });
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevUserProfile;
    _resetSearchStateForTest();
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

await test('6.2 R1 重要 #3: buildTurnIndex 优先 displayText 防路径/信封泄露 + 控制符过滤', () => {
  assert.equal(normalizeSingleLine('ab\x00\x07\x1b[31m\x7fcd', 80), 'ab[31mcd', '非空白 ASCII 控制符须被剔除');

  const msgs = [
    // displayText 为空串（纯图片附件）→ 直接回落占位，绝不回退读含绝对路径的 text
    {
      type: 'user',
      uuid: 'u-disp-empty',
      timestamp: '2026-12-30T01:00:00.000Z',
      text: '请查看这些附件\n\n附件:\n@/Users/alice/private/secret.png',
      displayText: '',
    },
    // displayText 非空 → 严格优先 displayText，不泄 @绝对路径 与上下文信封
    {
      type: 'user',
      uuid: 'u-disp-ok',
      timestamp: '2026-12-30T01:01:00.000Z',
      text: '<<<CGUI_CTX_V1>>>\n{"path":"/Users/alice/work/main.js"}\n<<<END_CGUI_CTX_V1>>>\n帮我检查\n\n附件:\n@/Users/alice/a.png',
      displayText: '帮我检查\x07这段代码',
    },
    // 旧记录无 displayText → 自动剥离 CGUI_CTX_V1 信封与附件路径段
    {
      type: 'user',
      uuid: 'u-legacy',
      timestamp: '2026-12-30T01:02:00.000Z',
      text: '<<<CGUI_CTX_V1>>>\n{"file":"/Users/bob/secret.env"}\n<<<END_CGUI_CTX_V1>>>\n重构分页逻辑\n\n附件:\n@/Users/bob/doc.pdf',
    },
    // 旧记录无 displayText 且仅为默认附件句 + @路径 → 回落占位不泄路径
    {
      type: 'user',
      uuid: 'u-legacy-only-att',
      timestamp: '2026-12-30T01:03:00.000Z',
      text: '请查看这些附件\n\n附件:\n@/Users/bob/only.png',
    },
  ];
  const res = buildTurnIndex(msgs);
  assert.equal(res.turnIndex.length, 4);
  assert.equal(res.turnIndex[0].text, '[图片/附件]');
  assert.ok(!res.turnIndex[0].text.includes('/Users/alice'));
  assert.equal(res.turnIndex[1].text, '帮我检查这段代码');
  assert.ok(!res.turnIndex[1].text.includes('/Users/alice'));
  assert.equal(res.turnIndex[2].text, '重构分页逻辑');
  assert.ok(!res.turnIndex[2].text.includes('/Users/bob') && !res.turnIndex[2].text.includes('CGUI_CTX_V1'));
  assert.equal(res.turnIndex[3].text, '[图片/附件]');
  assert.ok(!res.turnIndex[3].text.includes('/Users/bob'));
});

await test('6.3 R1 重要 #5: subscribeParsedInflight 多订阅者进度广播与单端取消注销', async () => {
  _resetParsedSessionCacheForTest();
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1Events = [];
  const p2Events = [];
  let emitRef = null;
  let finishRef = null;
  let sharedAborted = false;

  const sub1 = subscribeParsedInflight('sig-progress-broadcast', c1.signal, (sig, emit) => {
    emitRef = emit;
    sig.addEventListener('abort', () => { sharedAborted = true; });
    return new Promise((resolve) => { finishRef = resolve; });
  }, (ev) => p1Events.push(ev));

  const sub2 = subscribeParsedInflight('sig-progress-broadcast', c2.signal, () => {
    throw new Error('should reuse inflight');
  }, (ev) => p2Events.push(ev));

  // 首个事件同时广播给 sub1 和 sub2
  emitRef({ step: 'read', bytes: 65536 });
  assert.equal(p1Events.length, 1);
  assert.equal(p2Events.length, 1);

  // 取消 sub1：sub1 注销进度监听且立即拒绝，底层任务不中止，sub2 继续收到后续进度
  c1.abort();
  await assert.rejects(sub1, (e) => e?.name === 'AbortError');
  assert.equal(sharedAborted, false, '仍有 sub2 活跃时不得中止共享解析');

  emitRef({ step: 'assemble', bytes: 131072 });
  assert.equal(p1Events.length, 1, '已取消的 sub1 不得再收到后续进度');
  assert.equal(p2Events.length, 2, '活跃的 sub2 须继续收到后续进度防误 504');

  finishRef({ ok: true });
  assert.deepEqual(await sub2, { ok: true });
});

await test('6.4 R1 重要 #7 & 建议: openRegularStream O_NOFOLLOW 拒软链、2s 桶内追加实时更新 mtimeMs、仅扫 user/assistant 与 Windows 拒 .cmd', async () => {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const tmpHome = mkdtempSync(join(tmpdir(), 'r364-r1-mtime-'));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  _resetSearchStateForTest();

  const projDir = join(tmpHome, '.claude', 'projects', '-proj-live');
  mkdirSync(projDir, { recursive: true });
  const oldFile = join(projDir, 'sess-older.jsonl');
  const newFile = join(projDir, 'sess-newer.jsonl');
  const targetOutside = join(tmpHome, 'real-outside.jsonl');
  const symFile = join(projDir, 'sess-sym.jsonl');

  writeFileSync(oldFile, [
    JSON.stringify({ type: 'system', message: { content: 'systemNoiseToken88' } }),
    JSON.stringify({ type: 'user', timestamp: '2026-12-29T00:00:00.000Z', message: { content: 'liveMtimeNeedle old' } }),
  ].join('\n') + '\n');
  writeFileSync(newFile, `${JSON.stringify({
    type: 'user', timestamp: '2026-12-30T00:00:00.000Z', message: { content: 'liveMtimeNeedle new' },
  })}\n`);
  writeFileSync(targetOutside, `${JSON.stringify({ type: 'user', message: { content: 'liveMtimeNeedle sym' } })}\n`);
  const tOld = new Date('2026-12-29T00:00:00.000Z');
  const tNew = new Date('2026-12-30T00:00:00.000Z');
  utimesSync(oldFile, tOld, tOld);
  utimesSync(newFile, tNew, tNew);

  if (process.platform !== 'win32') {
    symlinkSync(targetOutside, symFile);
    await assert.rejects(
      () => openRegularStream(symFile),
      (err) => err?.code === 'ELOOP',
      'POSIX 下 openRegularStream 必须经 O_NOFOLLOW 拒绝符号链接',
    );
  }

  // scanSessionFileForSearch 仅接受 user / assistant 正文，忽略 system 类型行
  const sysHits = await scanSessionFileForSearch(
    { projectHash: '-proj-live', sessionId: 'sess-older', filePath: oldFile, mtimeMs: tOld.getTime() },
    'systemNoiseToken88',
    new AbortController().signal,
  );
  assert.deepEqual(sysHits, [], 'scanSessionFileForSearch 不得将 system 行当作正文命中');

  const searchRouter = (await import('../../server/routes/search.js')).default;
  const app = express();
  app.use('/api', searchRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 第一次查询灌入 2s 目录桶缓存：此时 sess-newer 排第 1
    const r1 = await fetch(`${base}/api/search?q=liveMtimeNeedle`);
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.hits[0].sessionId, 'sess-newer');

    // 在 2s 目录缓存窗口内直接追加已有文件 sess-older 并推进其 mtime（父目录 mtime 未变）
    appendFileSync(oldFile, `${JSON.stringify({
      type: 'assistant', timestamp: '2026-12-30T08:00:00.000Z', message: { content: 'liveMtimeNeedle freshly appended' },
    })}\n`);
    const tFresh = new Date('2026-12-30T08:00:00.000Z');
    utimesSync(oldFile, tFresh, tFresh);

    const r2 = await fetch(`${base}/api/search?q=liveMtimeNeedle`);
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.hits[0].sessionId, 'sess-older', '2s 目录缓存期内已有 .jsonl 追加后须实时 lstat 更新 mtimeMs 并重排');
    assert.equal(d2.hits[0].mtimeMs, tFresh.getTime());

    // Windows 下 resolveTool 返回 .cmd 垫片时须安全降级纯流式扫描（不执行 .cmd）
    let spawnCalled = 0;
    _setSearchRuntimeHooksForTest({
      platform: 'win32',
      resolveToolFn: () => ({ installed: true, path: 'C:\\Tools\\rg.cmd' }),
      spawnFn: () => { spawnCalled += 1; throw new Error('must not spawn .cmd'); },
    });
    const rWin = await fetch(`${base}/api/search?q=liveMtimeNeedle`);
    assert.equal(rWin.status, 200);
    assert.equal(spawnCalled, 0, 'Windows 下不得执行 .cmd/.bat rg 垫片');
    assert.ok((await rWin.json()).hits.length >= 2);
  } finally {
    await new Promise((r) => server.close(r));
    _setSearchRuntimeHooksForTest({ platform: process.platform, resolveToolFn: undefined, spawnFn: undefined });
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevUserProfile;
    _resetSearchStateForTest();
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

await test('6.5 R1 致命 #2 & 重要 #4: 前端 403 全局清空全 6 窗格+中止他窗在途+派发对账事件，四分支 403/404 与 exitAnchorToTail cache:no-store', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const dispatchedEvents = [];
  if (!globalThis.window) {
    globalThis.window = {
      dispatchEvent: (ev) => { dispatchedEvents.push(ev?.type || ''); return true; },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  } else {
    const origDispatch = globalThis.window.dispatchEvent?.bind(globalThis.window);
    globalThis.window.dispatchEvent = (ev) => {
      dispatchedEvents.push(ev?.type || '');
      return origDispatch ? origDispatch(ev) : true;
    };
  }

  const fetchCalls = [];
  let responder = null;
  globalThis.fetch = (url, init = {}) => {
    const rec = { url: String(url), init, signal: init.signal };
    fetchCalls.push(rec);
    return responder(rec);
  };

  try {
    const { useStore } = await import('../../client/src/stores/sessionStore.js');
    const { sessionHistoryCache } = await import('../../client/src/utils/sessionHistoryCache.js');
    const st = () => useStore.getState();

    // 切到 local 域解封缓存
    st().setRemoteAuth({ isLocal: true, viaTunnel: false, required: false, accessProfile: null, resolved: true });
    const seedCache = (sid) => {
      sessionHistoryCache.put('ph', sid, {
        messages: [{ type: 'user', uuid: `u-${sid}`, text: sid }],
        paging: { sessionId: sid, hasMore: true, beforeCursor: 10, loaded: 1, total: 11, loading: false, capped: false, anchorMode: false, hasNewer: false },
        tailVersion: `v-${sid}`,
        tailRequestLimit: 120,
      });
      sessionHistoryCache.setScroll('p0', sid, { scrollTop: 50, atBottom: false });
    };

    // (A) fetchMessages 403 -> 清空全部已缓存会话与滚位、递增 scopeEpoch、中止 pane1 在途请求、清空全 6 窗格、派发 cgui:reconcile-auth
    seedCache('s1');
    seedCache('s2');
    seedCache('s3');
    st().setPaneSession(0, { sessionId: 's1', projectHash: 'ph' });
    st().setPaneSession(1, { sessionId: 's2', projectHash: 'ph' });
    st().setPaneMessages(0, [{ type: 'user', uuid: 'u-s1', text: 'old-s1' }], 's1');
    st().setPaneMessages(1, [{ type: 'user', uuid: 'u-s2', text: 'old-s2' }], 's2');

    const epochBefore403 = sessionHistoryCache.getScopeEpoch();
    let pane1Signal = null;
    responder = (rec) => {
      if (rec.url.includes('/s2/messages')) {
        pane1Signal = rec.signal;
        return new Promise((_, reject) => {
          rec.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      }
      return Promise.resolve({
        ok: false,
        status: 403,
        body: { cancel: () => Promise.resolve() },
        json: async () => ({ ok: false, code: 'TUNNEL_SCOPE_RESTRICTED' }),
      });
    };

    const pPane1 = st().fetchMessages('s2', 'ph', { tab: 1, forceReload: true });
    const okPane0 = await st().fetchMessages('s1', 'ph', { tab: 0, forceReload: true });
    await pPane1;

    assert.equal(okPane0, false);
    assert.equal(sessionHistoryCache.getScopeEpoch(), epochBefore403 + 1, '403 须递增 scopeEpoch');
    assert.equal(sessionHistoryCache.getStats().entries, 0, '403 须清空全部缓存会话（含 s2/s3）');
    assert.equal(sessionHistoryCache.getStats().scrollEntries, 0, '403 须清空全部滚位记忆');
    assert.equal(pane1Signal?.aborted, true, '403 须中止其余窗格在途请求');
    assert.deepEqual(st().paneMessages[0], [], '403 须清空当前窗格消息');
    assert.deepEqual(st().paneMessages[1], [], '403 须清空其余窗格消息');
    assert.equal(st().historyLoadByTab[0]?.failed, 'forbidden');
    assert.ok(dispatchedEvents.includes('cgui:reconcile-auth'), '403 须触发 cgui:reconcile-auth 对账事件');

    // (B) loadOlderMessages 404 -> 精准驱逐目标会话缓存并清空本窗格旧消息（保留其它会话缓存）
    seedCache('s-older');
    seedCache('s-keep');
    st().setPaneSession(0, { sessionId: 's-older', projectHash: 'ph' });
    st().setPaneMessages(0, [{ type: 'user', uuid: 'u-old', text: 'old' }], 's-older');
    st().setHistoryPaging(0, { sessionId: 's-older', hasMore: true, beforeCursor: 10, loaded: 1, total: 11, loading: false, capped: false, anchorMode: false, hasNewer: false });
    responder = () => Promise.resolve({ ok: false, status: 404, body: { cancel: () => Promise.resolve() }, json: async () => ({}) });
    await st().loadOlderMessages('s-older', 'ph', { tab: 0 });
    assert.equal(sessionHistoryCache.peek('ph', 's-older'), null, 'loadOlder 404 须驱逐目标会话缓存');
    assert.ok(sessionHistoryCache.peek('ph', 's-keep'), 'loadOlder 404 不应误删其它会话缓存');
    assert.deepEqual(st().paneMessages[0], [], 'loadOlder 404 须清空当前窗格旧消息');
    assert.equal(st().historyLoadByTab[0]?.failed, 'not_found');

    // (C) jumpToHistoryTurn 403 -> 全局清空全部缓存并递增 scopeEpoch
    seedCache('s-jump');
    seedCache('s-keep2');
    st().setPaneSession(0, { sessionId: 's-jump', projectHash: 'ph' });
    st().setPaneMessages(0, [{ type: 'user', uuid: 'u-tail', text: 'tail' }], 's-jump');
    st().setHistoryPaging(0, { sessionId: 's-jump', hasMore: true, beforeCursor: 100, loaded: 1, total: 101, loading: false, capped: false, anchorMode: false, hasNewer: false });
    const epochBeforeJump403 = sessionHistoryCache.getScopeEpoch();
    responder = () => Promise.resolve({ ok: false, status: 403, body: { cancel: () => Promise.resolve() }, json: async () => ({}) });
    await st().jumpToHistoryTurn('s-jump', 'ph', { uuid: 'u-early-1', msgIndex: 0 }, { tab: 0 });
    assert.equal(sessionHistoryCache.getScopeEpoch(), epochBeforeJump403 + 1, 'jump 403 须递增 scopeEpoch');
    assert.equal(sessionHistoryCache.getStats().entries, 0, 'jump 403 须清空全部缓存');
    assert.deepEqual(st().paneMessages[0], []);

    // (D) exitAnchorToTail 必须传 cache:'no-store'，且 404/403 正确清理
    seedCache('s-anchor');
    st().setPaneSession(0, { sessionId: 's-anchor', projectHash: 'ph' });
    st().setPaneMessages(0, [{ type: 'user', uuid: 'u-a', text: 'anchor' }], 's-anchor');
    fetchCalls.length = 0;
    responder = () => Promise.resolve({ ok: false, status: 404, body: { cancel: () => Promise.resolve() }, json: async () => ({}) });
    const exitRes = await st().exitAnchorToTail('s-anchor', 'ph', { tab: 0 });
    assert.equal(exitRes.ok, false);
    assert.equal(fetchCalls[0]?.init?.cache, 'no-store', 'exitAnchorToTail 必须显式携带 cache: "no-store"');
    assert.equal(sessionHistoryCache.peek('ph', 's-anchor'), null, 'exitAnchorToTail 404 须驱逐目标会话缓存');
    assert.deepEqual(st().paneMessages[0], [], 'exitAnchorToTail 404 须清空当前窗格旧消息');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

await test('6.6 R1 重要 #6 & 建议源码守卫: anchorMode 改写 forceReload、恢复归档清缓存、subagents 标脏与零 render 写盘副作用', () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const appSrc = readFileSync(join(repoRoot, 'client/src/App.jsx'), 'utf8');
  const archivedSrc = readFileSync(join(repoRoot, 'client/src/components/SettingsArchivedDataTab.jsx'), 'utf8');
  const wsSrc = readFileSync(join(repoRoot, 'client/src/hooks/useWebSocket.js'), 'utf8');
  const agentViewSrc = readFileSync(join(repoRoot, 'client/src/utils/agentView.js'), 'utf8');

  // 6 处历史改写后刷新必须带 forceReload: true
  const forceReloadMatches = appSrc.match(/fetchMessagesForTab\([^)]*forceReload:\s*true/g) || [];
  assert.ok(forceReloadMatches.length >= 7, `历史改写/修复/清理刷新均须携带 forceReload: true，实际=${forceReloadMatches.length}`);
  assert.match(appSrc, /limit=\$\{HISTORY_PAGE_SIZE\}&includeTurnIndex=0/, '轮末落盘核对须传 includeTurnIndex=0');
  assert.ok(!appSrc.includes('prevScrollSnapRef'), '不得在 React render 体内保留同步写 sessionHistoryCache.setScroll 副作用');

  // 恢复归档清缓存
  assert.match(archivedSrc, /invalidateSessionHistoryCache\?\.\(item\.sessionId,\s*item\.projectHash \|\| null\)/, '恢复归档后须失效内存缓存');

  // subagents/<agent>.jsonl（含嵌套 workflows/wf_*/agent-*.jsonl）变动同步标脏母会话
  assert.match(wsSrc, /const subIdx = segs\.lastIndexOf\('subagents'\)/, 'WS file-change 收到子代理文件变更须经 lastIndexOf 同步标脏母会话');

  // 子代理视图读取显式省略 turnIndex
  assert.match(agentViewSrc, /includeTurnIndex=0/, 'fetchAgentHistory 须传 includeTurnIndex=0');
});

// ── 7. R2 安全审计 3 重要 + 3 建议全量回归测试 ──────────────────────────────────
await test('7.1 R2 重要 #1: /api/search 阶段一与阶段二剥离 CGUI_CTX_V1 信封、附件绝对路径段与非空白控制符', async () => {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const tmpHome = mkdtempSync(join(tmpdir(), 'r364-r2-search-strip-'));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  _resetSearchStateForTest();

  const projDir = join(tmpHome, '.claude', 'projects', '-proj-sec');
  mkdirSync(projDir, { recursive: true });
  const filePath = join(projDir, 'sess-sec-env.jsonl');
  const rawUserPrompt = [
    '<<<CGUI_CTX_V1>>>',
    '{"files":["/Users/secret/private-config.yaml"]}',
    '<<<END_CGUI_CTX_V1>>>',
    '相邻正文关键词SafeNeedle\x00\x07\x1b[31m777\x7f校验完毕',
    '',
    '附件:',
    '@/Users/secret/x.png',
  ].join('\n');
  writeFileSync(filePath, [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-30T09:00:00.000Z',
      message: { role: 'user', content: rawUserPrompt },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-30T09:00:05.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: '收到并处理了\x07回复控制符' }] },
    }),
  ].join('\n') + '\n');

  const searchRouter = (await import('../../server/routes/search.js')).default;
  const { putEntry } = await import('../../server/services/session-index.js');
  const { statSync } = await import('node:fs');
  // 主动灌入含未剥离信封与附件路径的 session-index 内存画像，强制同时校验阶段一（collectStage1MetaHits）与阶段二
  const stFile = statSync(filePath);
  putEntry(filePath, {
    size: stFile.size,
    mtimeMs: stFile.mtimeMs,
    firstUserText200: rawUserPrompt.slice(0, 200),
    firstUserTs: '2026-12-30T09:00:00.000Z',
  });

  const app = express();
  app.use('/api', searchRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1) 搜附件绝对路径或信封标记均不得命中
    const rPath = await fetch(`${base}/api/search?q=${encodeURIComponent('/Users/secret')}`);
    assert.equal(rPath.status, 200);
    assert.deepEqual((await rPath.json()).hits, [], '搜 /Users/secret 不得命中信封或附件绝对路径段');

    const rEnv = await fetch(`${base}/api/search?q=${encodeURIComponent('CGUI_CTX_V1')}`);
    assert.equal(rEnv.status, 200);
    assert.deepEqual((await rEnv.json()).hits, [], '搜 CGUI_CTX_V1 不得命中上下文信封');

    // 2) 搜相邻正文命中时，snippet 严禁包含绝对路径、信封或非空白 ASCII 控制符
    const rBody = await fetch(`${base}/api/search?q=SafeNeedle`);
    assert.equal(rBody.status, 200);
    const bodyData = await rBody.json();
    assert.ok(bodyData.hits.length >= 1, '搜相邻正文关键词须正常命中');
    for (const h of bodyData.hits) {
      assert.ok(!h.snippet.includes('/Users/secret'), `snippet 不得泄露绝对路径: ${h.snippet}`);
      assert.ok(!h.snippet.includes('CGUI_CTX_V1'), `snippet 不得泄露信封标记: ${h.snippet}`);
      assert.equal(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(h.snippet), false, `snippet 不得含非空白控制符: ${JSON.stringify(h.snippet)}`);
    }

    // 3) 助手回复命中时 snippet 也不得含控制符
    const rReply = await fetch(`${base}/api/search?q=${encodeURIComponent('回复控制符')}`);
    assert.equal(rReply.status, 200);
    const replyData = await rReply.json();
    assert.equal(replyData.hits.length, 1);
    assert.equal(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(replyData.hits[0].snippet), false);
  } finally {
    await new Promise((r) => server.close(r));
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevUserProfile;
    _resetSearchStateForTest();
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

await test('7.2 R2 重要 #2 & 建议: runUntilFetch 遇并发缩短放弃拼接并触发整页刷新 + sessionId URL 编码', async () => {
  const prevFetch = globalThis.fetch;
  const fetchCalls = [];
  let responder = null;
  globalThis.fetch = (url, init = {}) => {
    const rec = { url: String(url), init, signal: init.signal };
    fetchCalls.push(rec);
    return responder(rec);
  };

  try {
    const { useStore } = await import('../../client/src/stores/sessionStore.js');
    const { sessionHistoryCache } = await import('../../client/src/utils/sessionHistoryCache.js');
    const st = () => useStore.getState();

    st().setRemoteAuth({ isLocal: true, viaTunnel: false, required: false, accessProfile: null, resolved: true });
    const specialSid = 'sid#with%space';
    st().setPaneSession(0, { sessionId: specialSid, projectHash: 'ph' });
    st().setPaneMessages(0, [{ type: 'user', uuid: 'u-tail-150', text: 'tail' }], specialSid);
    st().setHistoryPaging(0, {
      sessionId: specialSid,
      hasMore: true,
      beforeCursor: 100,
      loaded: 1,
      total: 101,
      loading: false,
      capped: false,
      anchorMode: false,
      hasNewer: false,
    });

    responder = (rec) => {
      if (rec.url.includes('untilUuid=')) {
        // 模拟服务端并发裁剪缩短：data.total(40) < reqTotal(101)
        return Promise.resolve({
          ok: true,
          status: 200,
          body: { cancel: () => Promise.resolve() },
          json: async () => ({
            messages: [{ type: 'user', uuid: 'u-early-1', text: 'stale-early' }],
            beforeCursor: 0,
            total: 40,
            hasMore: false,
            anchorFound: true,
            untilReached: true,
          }),
        });
      }
      // forceReload 整页安全刷新返回最新真实尾页
      return Promise.resolve({
        ok: true,
        status: 200,
        body: { cancel: () => Promise.resolve() },
        json: async () => ({
          messages: [{ type: 'user', uuid: 'u-fresh-40', text: 'fresh-after-trim' }],
          beforeCursor: 39,
          total: 40,
          hasMore: true,
          historyVersion: 'v-fresh-40',
          turnIndex: [{ turnIndex: 0, msgIndex: 39, uuid: 'u-fresh-40', ts: null, text: 'fresh-after-trim', reply: '' }],
          turnIndexTotal: 1,
          turnIndexTruncated: false,
        }),
      });
    };

    const res = await st().jumpToHistoryTurn(specialSid, 'ph', { uuid: 'u-early-1', msgIndex: 0 }, { tab: 0 });
    assert.equal(res.ok, false, '检测到并发缩短时 runUntilFetch 须放弃拼接返回 ok:false');
    assert.equal(res.reason, 'shortened');

    // 等待自动触发的 forceReload 刷新落地
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      fetchCalls.every((c) => c.url.includes(`/api/sessions/${encodeURIComponent(specialSid)}/messages`)),
      'sessionId 须统一经 encodeURIComponent 编码',
    );
    assert.equal(fetchCalls.length, 2, '缩短后须自动触发整页安全刷新');
    const curMsgs = st().paneMessages[0];
    assert.equal(curMsgs.length, 1);
    assert.equal(curMsgs[0].uuid, 'u-fresh-40', '不得残留旧断层窗口，须替换为最新整页');
    assert.equal(sessionHistoryCache.peek('ph', specialSid)?.messages?.[0]?.uuid, 'u-fresh-40');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

await test('7.3 R2 重要 #3 & 建议源码守卫: ChatInput 普通发送互斥锁、sessions.js 延迟写 ETag 与 off(close)、App displayText/strip-thinking、deliverQueued 标脏', () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const chatInputSrc = readFileSync(join(repoRoot, 'client/src/components/ChatInput.jsx'), 'utf8');
  const sessionsSrc = readFileSync(join(repoRoot, 'server/routes/sessions.js'), 'utf8');
  const appSrc = readFileSync(join(repoRoot, 'client/src/App.jsx'), 'utf8');
  const storeSrc = readFileSync(join(repoRoot, 'client/src/stores/sessionStore.js'), 'utf8');

  // ChatInput currentChips.length === 0 分支必须由 sendingContextRef + try/finally 保护
  assert.match(
    chatInputSrc,
    /if \(currentChips\.length === 0\)[\s\S]{0,400}sendingContextRef\.current = true;\s*try \{\s*await dispatchBuiltMessage\(built, (?:normalizedSubmitOpts|submitOpts), false\);\s*\} finally \{\s*sendingContextRef\.current = false;\s*\}/,
    'ChatInput 普通发送路径必须持 sendingContextRef 互斥锁并在 finally 释放',
  );

  // sessions.js: ETag 仅在 304 与 200 路径设置（不得在 getSessionMessages 之前预写），且 finally 调用 res.off('close', onResponseClose)
  const routeStart = sessionsSrc.indexOf("router.get('/sessions/:sessionId/messages'");
  const routeEnd = sessionsSrc.indexOf("router.get('/recent-session'", routeStart);
  const routeSlice = sessionsSrc.slice(routeStart, routeEnd);
  const getMsgPos = routeSlice.indexOf('getSessionMessages(');
  const resJsonPos = routeSlice.indexOf('res.json(result)');
  assert.ok(getMsgPos > 0 && resJsonPos > getMsgPos);
  const beforeGetMsg = routeSlice.slice(0, getMsgPos);
  const afterGetMsgBeforeJson = routeSlice.slice(getMsgPos, resJsonPos);
  // getSessionMessages 之前仅 304 分支内设置 ETag
  assert.match(beforeGetMsg, /if \(matchesIfNoneMatch\([\s\S]*?res\.setHeader\('ETag', prepared\.etag\);\s*return res\.status\(304\)\.end\(\);/, '304 分支须设置 ETag');
  assert.equal((beforeGetMsg.match(/setHeader\('ETag'/g) || []).length, 1, 'getSessionMessages 之前不得在 304 分支外预写 ETag');
  assert.match(afterGetMsgBeforeJson, /res\.setHeader\('ETag', prepared\.etag\);/, '200 res.json 前须设置 ETag');
  assert.match(routeSlice, /finally\s*\{[\s\S]*?res\.off\('close', onResponseClose\);/, 'finally 必须解绑 res.off("close", onResponseClose)');

  // App.jsx: 本地回合列表不因空 displayText 回退读 m.text，两处 strip-thinking 刷新均带 forceReload: true
  const strictDisplayMatches = appSrc.match(/typeof m\.displayText === 'string' \? m\.displayText : \(typeof m\.text === 'string' \? m\.text : ''\)/g) || [];
  assert.ok(strictDisplayMatches.length >= 2, 'App.jsx 本地回合文本须严格判 typeof m.displayText === "string"');
  const stripStart1 = appSrc.indexOf("runHistoryOp(sid0, 'strip-thinking'");
  const stripStart2 = appSrc.indexOf("runHistoryOp(_s.sessionId, 'strip-thinking'");
  assert.ok(stripStart1 > 0 && stripStart2 > 0);
  assert.match(appSrc.slice(stripStart1, stripStart1 + 360), /forceReload:\s*true/, 'strip-thinking 处 1 须带 forceReload: true');
  assert.match(appSrc.slice(stripStart2, stripStart2 + 360), /forceReload:\s*true/, 'strip-thinking 处 2 须带 forceReload: true');

  // sessionStore.js: 无未编码 /api/sessions/${sessionId}/messages，且 deliverQueued 发前标脏
  assert.equal(storeSrc.includes('/api/sessions/${sessionId}/messages'), false, 'sessionStore 不得残留未编码的 /api/sessions/${sessionId}/messages');
  const deliverStart = storeSrc.indexOf('deliverQueued: async (sessionId');
  assert.match(storeSrc.slice(deliverStart, deliverStart + 2500), /markSessionHistoryDirty\?\.\(sessionId\)/, 'deliverQueued 发前须同步标脏');
});

console.log(`\ncheck-r364-session-lru-and-full-scrubber: ${passed} passed, 0 failed`);
