#!/usr/bin/env node
// r398 M3 白盒单元测试：
//   1. server/utils/compact-history.js：1024 UTF-16 截断与高低代理对守护、11 个关键元字段、
//      递归深度<=3、数组<=30、4096B 标量兜底、>64KiB 内联图剥离与纯图 _fullBytes、状态工具豁免、零原地修改；
//   2. server/utils/history-pagination.js：compact=0|1 与非法/重复参数校验；
//   3. server/services/session-reader.js：computeHistoryVersion compact 隔离、buildToolPayloadEtag、
//      parsedSessionCache 永不存投影数据、getSessionToolPayload（主会话/子代理/跨会话 404/冲突 409）；
//   4. server/services/local-only-gate.js：tool-payload 单键 projectHash 白名单规则；
//   5. client/src/utils/toolPayloadStore.js：128 条/16 MiB LRU、>4 MiB 直出不入 LRU、single-flight 去重、
//      切域清空防脏写、mergeHydratedToolCall 字段级条件合并与结果推进自动作废不覆写新结果；
//   6. client/src/utils/agentView.js：fetchAgentHistory 远程 compact=1 透传与本机零附带。
// Run: node tests/unit/check-r398-m3-compact-history.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../..');

const {
  COMPACT_TEXT_LIMIT,
  COMPACT_ARRAY_MAX_ITEMS,
  COMPACT_INPUT_MAX_BYTES,
  COMPACT_INLINE_IMAGE_MAX_CHARS,
  KEY_META_FIELDS,
  EXEMPT_STATE_TOOL_NAMES,
  truncateUtf16Safe,
  compactToolInput,
  compactToolResult,
  compactToolCall,
  compactMessages,
} = await import('../../server/utils/compact-history.js');

const { parseHistoryPaging } = await import('../../server/utils/history-pagination.js');
const {
  computeHistoryVersion,
  buildToolPayloadEtag,
  getSessionMessages,
  getSessionToolPayload,
  _resetParsedSessionCacheForTest,
} = await import('../../server/services/session-reader.js');
const {
  resolveArtifactReadAllowedQueryKeys,
  evaluateManagedTunnelPolicy,
} = await import('../../server/services/local-only-gate.js');
const {
  TOOL_PAYLOAD_MAX_ENTRIES,
  TOOL_PAYLOAD_MAX_BYTES,
  TOOL_PAYLOAD_SINGLE_MAX_BYTES,
  utf8ByteLength,
  computeExpectedOmittedImages,
  buildCacheEntryFromPayload,
  detectResultStale,
  mergeHydratedToolCall,
  createToolPayloadStore,
  registerToolPayloadUnauthorizedHandler,
} = await import('../../client/src/utils/toolPayloadStore.js');
const { fetchAgentHistory } = await import('../../client/src/utils/agentView.js');
const { summarizeWorkGroup } = await import('../../client/src/utils/streamStatus.js');
const { extractTurnChangedFiles } = await import('../../client/src/utils/turnChangedFiles.js');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n      ${err?.stack || err}`);
  }
}

console.log('r398 M3 远程历史语义投影与单工具按需展开白盒单测');

// ── 1. truncateUtf16Safe & compact-history.js ───────────────────────────
await check('1.1 truncateUtf16Safe 严禁劈裂 UTF-16 高低代理对', () => {
  const s = `${'X'.repeat(1023)}🚀${'Y'.repeat(500)}`;
  const cut = truncateUtf16Safe(s, COMPACT_TEXT_LIMIT);
  assert.equal(cut.length, 1023, '第 1024 码元落高代理时须退至 1023');
  const last = cut.charCodeAt(cut.length - 1);
  assert.equal(last >= 0xd800 && last <= 0xdbff, false);

  const s2 = `${'A'.repeat(1022)}🚀${'B'.repeat(20)}`;
  const cut2 = truncateUtf16Safe(s2, COMPACT_TEXT_LIMIT);
  assert.equal(cut2.length, 1024, '完整代理对恰好落在 1022..1023 时应保留');
  assert.equal(cut2.endsWith('🚀'), true);

  assert.equal(truncateUtf16Safe('short', 1024), 'short');
});

await check('1.2 compactToolInput 递归<=3、数组<=30、11 关键元字段超长截断与 4096B 标量兜底', () => {
  assert.equal(KEY_META_FIELDS.length, 11);

  // 关键元字段本身超 1024 截断，且不原地修改输入
  const longCmd = `echo "${'a'.repeat(1500)}"`;
  const origBash = { command: longCmd, description: 'run' };
  const rBash = compactToolInput(origBash);
  assert.equal(rBash.truncated, true);
  assert.equal(rBash.input.command.length, 1024);
  assert.equal(rBash.input.description, 'run');
  assert.equal(origBash.command, longCmd, '严禁原地修改原 input');

  // 超 30 项数组裁尾，且递归深度 >3 收口
  const origDeep = {
    file_path: '/ws/a.js',
    items: Array.from({ length: 50 }, (_, i) => i),
    l1: { l2: { l3: { l4: 'deep-value' } } },
  };
  const rDeep = compactToolInput(origDeep);
  assert.equal(rDeep.truncated, true);
  assert.equal(rDeep.input.items.length, COMPACT_ARRAY_MAX_ITEMS);
  assert.equal(typeof rDeep.input.l1.l2.l3, 'string', '深度 3 处非空对象须收口为截断串');
  assert.equal(origDeep.items.length, 50, '原数组长度不可被篡改');

  // 处理后仍 >4096B 触发标量元字段 + _preview 兜底（同名对象/数组元字段一并收口）
  const hugeInput = {
    file_path: '/ws/中文/report.ts',
    offset: 10,
    replace_all: true,
    query: { nestedObjNotScalar: 'x'.repeat(2000) }, // 同名键为对象，须一并收口
    a: 'a'.repeat(1500),
    b: 'b'.repeat(1500),
    c: 'c'.repeat(1500),
    d: 'd'.repeat(1500),
    e: 'e'.repeat(1500),
  };
  const rHuge = compactToolInput(hugeInput);
  assert.equal(rHuge.truncated, true);
  assert.equal(rHuge.input.file_path, '/ws/中文/report.ts');
  assert.equal(rHuge.input.offset, 10);
  assert.equal(rHuge.input.replace_all, true);
  assert.equal(rHuge.input.query, undefined, '非标量同名关键元字段须一并收口');
  assert.equal(typeof rHuge.input._preview, 'string');
  assert.ok(rHuge.input._preview.length <= COMPACT_TEXT_LIMIT);
  assert.ok(Buffer.byteLength(JSON.stringify(rHuge.input), 'utf8') <= COMPACT_INPUT_MAX_BYTES);
  assert.ok(rHuge.fullBytes > 7500);
});

await check('1.3 compactToolResult 文本截断、>64KiB 内联图剥离、纯图附 _fullBytes=0 与小图保留', () => {
  // 纯内联大图无文本 -> images=[], _omittedImages=1, _truncated=true, _fullBytes=0
  const bigB64 = 'A'.repeat(COMPACT_INLINE_IMAGE_MAX_CHARS + 100);
  const imgOnly = { toolUseId: 't1', content: '', images: [{ mime: 'image/png', data: bigB64 }], isError: false };
  const rImgOnly = compactToolResult(imgOnly);
  assert.equal(rImgOnly.truncated, true);
  assert.deepEqual(rImgOnly.result.images, []);
  assert.equal(rImgOnly.result._omittedImages, 1);
  assert.equal(rImgOnly.result._truncated, true);
  assert.equal(rImgOnly.result._fullBytes, 0);
  assert.equal(imgOnly.images.length, 1, '原 images 不可修改');

  // 小图(<=65536) + 超长文本 -> 仅截断文本，保留小图，不设 _omittedImages
  const smallB64 = 'B'.repeat(1024);
  const longText = `中文${'Z'.repeat(1500)}`;
  const mix = { toolUseId: 't2', content: longText, images: [{ mime: 'image/png', data: smallB64 }], isError: true };
  const rMix = compactToolResult(mix);
  assert.equal(rMix.truncated, true);
  assert.equal(rMix.result.content.length, 1024);
  assert.equal(rMix.result._fullChars, longText.length);
  assert.equal(rMix.result._fullBytes, Buffer.byteLength(longText, 'utf8'));
  assert.equal(rMix.result.images.length, 1);
  assert.equal(rMix.result._omittedImages, undefined);
  assert.equal(rMix.result.isError, true);
});

await check('1.4 状态工具白名单豁免 + compactMessages 保持 toolCalls 与 blocks 引用一致且原对象零篡改', () => {
  for (const name of ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'ExitPlanMode', 'EnterPlanMode', 'AskUserQuestion']) {
    assert.ok(EXEMPT_STATE_TOOL_NAMES.has(name), `白名单应含 ${name}`);
    const tc = {
      id: `id_${name}`,
      name,
      input: { plan: 'P'.repeat(3000) },
      result: { toolUseId: `id_${name}`, content: 'R'.repeat(3000), isError: false },
    };
    const out = compactToolCall(tc);
    assert.equal(out, tc, `${name} 应原样返回原引用`);
    assert.equal(out._truncated, undefined);
  }

  const sharedTc = {
    id: 'toolu_shared',
    name: 'Bash',
    input: { command: 'echo ok' },
    result: { toolUseId: 'toolu_shared', content: 'X'.repeat(2500), isError: false },
  };
  const turn = {
    type: 'turn',
    uuid: 'u1',
    text: ['FULL_ASSISTANT_TEXT_' + 'M'.repeat(2000)],
    thinking: ['FULL_THINKING_' + 'T'.repeat(2000)],
    toolCalls: [sharedTc],
    blocks: [{ type: 'tool_use', toolCall: sharedTc }, { type: 'text', content: 'FULL_TEXT' }],
  };
  const projected = compactMessages([turn]);
  assert.notEqual(projected[0], turn);
  assert.equal(projected[0].text[0], turn.text[0], '正文不可截断');
  assert.equal(projected[0].thinking[0], turn.thinking[0], 'thinking 不可截断');
  assert.equal(projected[0].toolCalls[0], projected[0].blocks[0].toolCall, '同一 turn 内 toolCalls 与 blocks 须共享投影对象');
  assert.equal(projected[0].toolCalls[0]._truncated, true);
  assert.equal(sharedTc.result.content.length, 2500, '原对象不可被篡改');
});

// ── 2. parseHistoryPaging compact 校验 ──────────────────────────────────
await check('2.1 parseHistoryPaging 支持 compact=0|1 并拒绝非法与重复参数', () => {
  assert.equal(parseHistoryPaging({}).compact, undefined);
  assert.equal(parseHistoryPaging({ compact: '0' }).compact, false);
  assert.equal(parseHistoryPaging({ compact: '1' }).compact, true);
  for (const bad of ['', '2', 'true', 'false', 'invalid', ['1', '1'], ['0', '1']]) {
    const r = parseHistoryPaging({ compact: bad });
    assert.equal(r.ok, false, `compact=${JSON.stringify(bad)} 必须拒绝`);
  }
});

// ── 3. session-reader computeHistoryVersion / getSessionToolPayload ─────
await check('3.1 computeHistoryVersion 隔离 compact=0 与 compact=1 且 ETag 绑定 sig+toolUseId', () => {
  const vDef = computeHistoryVersion('sig-1', { limit: 120 });
  const v0 = computeHistoryVersion('sig-1', { limit: 120, compact: false });
  const v1 = computeHistoryVersion('sig-1', { limit: 120, compact: true });
  assert.equal(vDef, v0);
  assert.notEqual(v0, v1);
  assert.equal(buildToolPayloadEtag('0123456789abcdef9999', 'call_openai.v1:chunk-01'), 'W/"tp-0123456789abcdef-call_openai.v1:chunk-01"');
});

await check('3.2 local-only-gate 对 tool-payload 实施单键 projectHash 白名单放行与多余键拦截', () => {
  const keys = resolveArtifactReadAllowedQueryKeys('GET', '/api/sessions/sid-1/tool-payload/call_a.b:1');
  assert.ok(keys && keys.has('projectHash') && keys.size === 1);
  for (const profile of ['standard', 'readonly-approve']) {
    const okRes = evaluateManagedTunnelPolicy(
      profile,
      'GET',
      '/api/sessions/sid-1/tool-payload/call_a.b:1',
      '/api/sessions/sid-1/tool-payload/call_a.b:1',
      { rawUrl: '/api/sessions/sid-1/tool-payload/call_a.b:1?projectHash=ws-a', query: { projectHash: 'ws-a' } },
    );
    assert.equal(okRes.allowed, true, `${profile} 单键 projectHash 须放行`);
    const badRes = evaluateManagedTunnelPolicy(
      profile,
      'GET',
      '/api/sessions/sid-1/tool-payload/call_a.b:1',
      '/api/sessions/sid-1/tool-payload/call_a.b:1',
      { rawUrl: '/api/sessions/sid-1/tool-payload/call_a.b:1?projectHash=ws-a&extra=1', query: { projectHash: 'ws-a', extra: '1' } },
    );
    assert.equal(badRes.allowed, false, `${profile} 多余 query 须拦截`);
  }
});

await check('3.3 getSessionMessages(compact=1) 不污染 parsedSessionCache 且 getSessionToolPayload 兼容主会话与子代理', async () => {
  const origHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r398-m3-unit-'));
  try {
    process.env.HOME = tmpHome;
    _resetParsedSessionCacheForTest();
    const projHash = '-tmp-r398-m3-proj';
    const projDir = path.join(tmpHome, '.claude', 'projects', projHash);
    const sid = '11111111-2222-4333-8444-555555555555';
    const subId = 'agent-a1b2c3d4';
    fs.mkdirSync(path.join(projDir, sid, 'subagents'), { recursive: true });

    const longOut = `HEAD_${'L'.repeat(2400)}_TAIL_END`;
    const mainLines = [
      JSON.stringify({ type: 'user', uuid: 'u1', sessionId: sid, cwd: '/tmp/r398-m3-proj', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', sessionId: sid, timestamp: '2026-01-01T00:00:01Z', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: 'toolu_main_1', name: 'Bash', input: { command: 'echo main' } }] } }),
      JSON.stringify({ type: 'user', uuid: 'tr1', sessionId: sid, timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_main_1', content: longOut }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'a2', sessionId: sid, timestamp: '2026-01-01T00:00:03Z', message: { id: 'm2', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'done' }] } }),
    ];
    fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), `${mainLines.join('\n')}\n`, 'utf8');

    const subOut = `SUB_HEAD_${'S'.repeat(2200)}_SUB_TAIL`;
    const subLines = [
      JSON.stringify({ type: 'user', uuid: 'su1', isSidechain: true, sessionId: sid, timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: 'sub prompt' } }),
      JSON.stringify({ type: 'assistant', uuid: 'sa1', isSidechain: true, sessionId: sid, timestamp: '2026-01-01T00:00:02Z', message: { id: 'sm1', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: 'toolu_sub_1', name: 'Bash', input: { command: 'echo sub' } }] } }),
      JSON.stringify({ type: 'user', uuid: 'str1', isSidechain: true, sessionId: sid, timestamp: '2026-01-01T00:00:03Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_sub_1', content: subOut }] } }),
    ];
    fs.writeFileSync(path.join(projDir, sid, 'subagents', `${subId}.jsonl`), `${subLines.join('\n')}\n`, 'utf8');

    // 先以 compact=1 读取，再以 compact=0 读取，验证缓存永远保持原始未投影数据
    const resCompact = await getSessionMessages(sid, projHash, { compact: true });
    assert.equal(resCompact.compacted, true);
    assert.equal(resCompact.messages[1].toolCalls[0]._truncated, true);
    assert.equal(resCompact.messages[1].toolCalls[0].result.content.length, 1024);

    const resFull = await getSessionMessages(sid, projHash, { compact: false });
    assert.equal(resFull.compacted, undefined);
    assert.equal(resFull.messages[1].toolCalls[0]._truncated, undefined);
    assert.equal(resFull.messages[1].toolCalls[0].result.content, longOut);

    // 主会话 tool-payload 完整返回
    const tpMain = await getSessionToolPayload(sid, projHash, 'toolu_main_1');
    assert.equal(tpMain.ok, true);
    assert.equal(tpMain.result.content, longOut);
    assert.match(tpMain.etag, /^W\/"tp-[0-9a-f]+-toolu_main_1"$/);

    // 跨会话/不存在 toolUseId -> toolNotFound
    const tpMiss = await getSessionToolPayload(sid, projHash, 'toolu_sub_1');
    assert.equal(tpMiss.toolNotFound, true);

    // 子代理 compact=1 时 view.blocks 也一并投影，而 tool-payload 返回完整子代理输出
    const resSubCompact = await getSessionMessages(subId, projHash, { compact: true });
    assert.equal(resSubCompact.compacted, true);
    assert.equal(resSubCompact.view.kind, 'agent');
    const subViewTool = resSubCompact.view.blocks.find((b) => b?.type === 'tool_use')?.toolCall;
    assert.equal(subViewTool._truncated, true);
    assert.equal(subViewTool.result.content.length, 1024);

    const tpSub = await getSessionToolPayload(subId, projHash, 'toolu_sub_1');
    assert.equal(tpSub.ok, true);
    assert.equal(tpSub.result.content, subOut);

    // 子代理归属冲突 -> conflict
    const tpConflict = await getSessionToolPayload(subId, '-other-proj', 'toolu_sub_1');
    assert.equal(tpConflict.conflict, true);
  } finally {
    _resetParsedSessionCacheForTest();
    process.env.HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ── 4. client/src/utils/toolPayloadStore.js ─────────────────────────────
await check('4.1 toolPayloadStore LRU 128条/16MiB 驱逐、>4MiB 直出不入 LRU 与 single-flight 去重', async () => {
  assert.equal(TOOL_PAYLOAD_MAX_ENTRIES, 128);
  assert.equal(TOOL_PAYLOAD_MAX_BYTES, 16 * 1024 * 1024);
  assert.equal(TOOL_PAYLOAD_SINGLE_MAX_BYTES, 4 * 1024 * 1024);

  // (a) 128 条上限驱逐
  const store = createToolPayloadStore();
  for (let i = 0; i < 135; i += 1) {
    const entry = buildCacheEntryFromPayload('p1', 's1', `t-${i}`, { name: 'Bash', input: { command: `c${i}` }, result: { content: 'ok' } });
    store.put('p1', 's1', `t-${i}`, entry);
  }
  assert.equal(store.getStats().entries, 128);
  assert.equal(store.peek('p1', 's1', 't-0'), null, '最旧条目应被驱逐');
  assert.ok(store.peek('p1', 's1', 't-134'), '最新条目应保留');

  // (b) 16 MiB 字节上限驱逐
  const smallCapStore = createToolPayloadStore({ maxEntries: 128, maxBytes: 1024, singleMaxBytes: 512 });
  for (let i = 0; i < 5; i += 1) {
    const entry = buildCacheEntryFromPayload('p1', 's1', `b-${i}`, { name: 'Bash', input: {}, result: { content: 'x'.repeat(300) } });
    smallCapStore.put('p1', 's1', `b-${i}`, entry);
  }
  assert.ok(smallCapStore.getStats().bytes <= 1024);
  assert.equal(smallCapStore.peek('p1', 's1', 'b-0'), null);

  // (c) 单条 >4 MiB 直出不入 LRU
  const bigStr = 'Z'.repeat(4 * 1024 * 1024 + 1024);
  const bigStore = createToolPayloadStore();
  const bigRes = await bigStore.fetch('p1', 's1', 't-giant', {
    needResult: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, name: 'Bash', input: {}, result: { content: bigStr } }),
    }),
  });
  assert.equal(bigRes.ok, true);
  assert.equal(bigRes.bypassedLru, true, '超 4 MiB 单条须直出不入 LRU');
  assert.equal(bigRes.entry.result.content.length, bigStr.length);
  assert.equal(bigStore.getStats().entries, 0, '超 4 MiB 单条不得写入 LRU');
  assert.equal(bigStore.peek('p1', 's1', 't-giant'), null);

  // (d) 并发 single-flight 去重 + 切域清空拦截晚到响应
  const sfStore = createToolPayloadStore();
  let calls = 0;
  let resolveFetch;
  const mockFetch = () => {
    calls += 1;
    return new Promise((r) => { resolveFetch = r; });
  };
  const p1 = sfStore.fetch('p1', 's1', 't-sf', { needResult: true, fetchImpl: mockFetch });
  const p2 = sfStore.fetch('p1', 's1', 't-sf', { needResult: true, fetchImpl: mockFetch });
  assert.equal(calls, 1, '同键并发请求须 single-flight 合并为 1 次 fetch');
  resolveFetch({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, name: 'Bash', input: { command: 'hi' }, result: { content: 'full' } }),
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(sfStore.getStats().entries, 1);

  // 切域清空防晚到响应污染
  let resolveLate;
  const latePromise = sfStore.fetch('p1', 's1', 't-late', {
    needResult: true,
    fetchImpl: () => new Promise((r) => { resolveLate = r; }),
  });
  sfStore.clear();
  assert.equal(sfStore.getStats().entries, 0);
  resolveLate({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, name: 'Bash', input: {}, result: { content: 'stale-domain' } }),
  });
  const lateRes = await latePromise;
  assert.equal(lateRes.ok, false);
  assert.equal(lateRes.aborted, true);
  assert.equal(sfStore.peek('p1', 's1', 't-late'), null, '切域后晚到响应绝不得写入新域 LRU');
});

await check('4.2 mergeHydratedToolCall 字段级条件合并、小图口径一致与结果推进自动作废不覆写新结果', () => {
  // (a) 小图(<=64KiB) + 长文本口径一致
  const fullText = `中文正文_${'Q'.repeat(1600)}`;
  const smallImg = { mime: 'image/png', data: 'C'.repeat(2048) };
  assert.equal(computeExpectedOmittedImages({ images: [smallImg] }), 0);
  const bigImg = { mime: 'image/png', data: 'D'.repeat(COMPACT_INLINE_IMAGE_MAX_CHARS + 10) };
  assert.equal(computeExpectedOmittedImages({ images: [bigImg] }), 1);

  const cached = buildCacheEntryFromPayload('p1', 's1', 't1', {
    name: 'Edit',
    input: { file_path: '/a.js', old_string: 'old_full', new_string: 'new_full' },
    result: { toolUseId: 't1', content: fullText, images: [smallImg], isError: false },
  });
  assert.equal(cached.resultFullBytes, utf8ByteLength(fullText));
  assert.equal(cached.omittedImages, 0);

  // 同摘要截断快照 -> 合入完整 input & result 并清除 _truncated / _inputTruncated
  const snapSame = {
    id: 't1',
    name: 'Edit',
    _truncated: true,
    _inputTruncated: true,
    _inputFullBytes: 5000,
    input: { file_path: '/a.js', _preview: 'trunc' },
    result: { toolUseId: 't1', content: fullText.slice(0, 1024), images: [smallImg], _truncated: true, _fullBytes: utf8ByteLength(fullText), isError: false },
  };
  const m1 = mergeHydratedToolCall(snapSame, cached);
  assert.equal(m1.staleResult, false);
  assert.equal(m1.hydrated, true);
  assert.equal(m1.toolCall._truncated, undefined);
  assert.equal(m1.toolCall._inputTruncated, undefined);
  assert.equal(m1.toolCall.input.new_string, 'new_full');
  assert.equal(m1.toolCall.result.content, fullText);
  assert.equal(m1.toolCall.result._truncated, undefined);

  // (b) 工具结果推进（无->有）：运行中仅缓存了 input(hasResult=false)，新快照到达 result
  const cachedRunning = buildCacheEntryFromPayload('p1', 's1', 't2', {
    name: 'Bash',
    input: { command: 'long-cmd-full' },
    result: null,
  });
  assert.equal(cachedRunning.hasResult, false);
  const snapArrived = {
    id: 't2',
    name: 'Bash',
    _truncated: true,
    _inputTruncated: true,
    input: { command: 'long-cmd' },
    result: { toolUseId: 't2', content: 'NEW_RESULT_PREVIEW', _truncated: true, _fullBytes: 3333, isError: false },
  };
  assert.equal(detectResultStale(snapArrived.result, cachedRunning), true);
  const m2 = mergeHydratedToolCall(snapArrived, cachedRunning);
  assert.equal(m2.staleResult, true);
  assert.equal(m2.toolCall.input.command, 'long-cmd-full', '仍有效的 input 正常合入');
  assert.equal(m2.toolCall.result.content, 'NEW_RESULT_PREVIEW', '绝不覆写新到达的 result');
  assert.equal(m2.toolCall._truncated, true, 'result 仍截断，顶层 _truncated 须保留以便重拉');

  // (c) 工具结果推进（_fullBytes / isError 变化）：绝不覆写新快照，标 staleResult=true
  const snapProgressed = {
    id: 't1',
    name: 'Edit',
    _truncated: true,
    input: { file_path: '/a.js', old_string: 'old_full', new_string: 'new_full' },
    result: { toolUseId: 't1', content: 'UPDATED_ERR', _truncated: true, _fullBytes: 9999, isError: true },
  };
  const m3 = mergeHydratedToolCall(snapProgressed, cached);
  assert.equal(m3.staleResult, true);
  assert.equal(m3.toolCall.result.content, 'UPDATED_ERR', '不得用旧缓存覆盖推进后的新 result');
  assert.equal(m3.toolCall.result.isError, true);
});

// ── 5. agentView.js fetchAgentHistory 远程 compact=1 透传 ───────────────
await check('5.1 fetchAgentHistory 远程态附 compact=1、本机直连不附 compact=1', async () => {
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  const seenUrls = [];
  globalThis.fetch = async (url) => {
    seenUrls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ messages: [], owner: null, view: { kind: 'agent', blocks: [] } }) };
  };
  try {
    // 远程态
    globalThis.window = { __cguiRemoteAuth: { resolved: true, isLocal: false, viaTunnel: true } };
    await fetchAgentHistory({ agentSessionId: 'agent-1234', projectHash: 'ws-a' });
    assert.match(seenUrls[0], /[?&]compact=1(?:&|$)/, '远程态 fetchAgentHistory 必须带 compact=1');

    // 本机态
    globalThis.window = { __cguiRemoteAuth: { resolved: true, isLocal: true, viaTunnel: false } };
    await fetchAgentHistory({ agentSessionId: 'agent-1234', projectHash: 'ws-a' });
    assert.doesNotMatch(seenUrls[1], /[?&]compact=1(?:&|$)/, '本机态 fetchAgentHistory 不得带 compact=1');
  } finally {
    globalThis.fetch = origFetch;
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  }
});

// ── 6. 源码接线静态守卫 ────────────────────────────────────────────────
await check('6.1 App.jsx 接入 registerAuthResetCleanup(clearToolPayloadStore) 与 ToolPayloadContext', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'client/src/App.jsx'), 'utf8');
  assert.ok(appSrc.includes('registerAuthResetCleanup(clearToolPayloadStore)'), 'App.jsx 须注册 clearToolPayloadStore');
  assert.ok(appSrc.includes('registerToolPayloadUnauthorizedHandler('), 'App.jsx 须注册 toolPayload HTTP 401 全局吊销回调');
  assert.ok(appSrc.includes('<ToolPayloadContext.Provider value={paneToolPayloadCtxValue}>'), 'App.jsx 须挂载主会话 ToolPayloadContext');

  const subSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/SubagentView.jsx'), 'utf8');
  assert.ok(subSrc.includes('<ToolPayloadContext.Provider value={subagentPayloadCtx}>'), 'SubagentView.jsx 须挂载子代理 ToolPayloadContext');
});

await check('6.2 summarizeWorkGroup 与 extractTurnChangedFiles 对 _inputTruncated 隐藏假行统计并标 statsTruncated', () => {
  const truncatedEdit = {
    id: 't-ed-1',
    name: 'Edit',
    _truncated: true,
    _inputTruncated: true,
    input: { file_path: '/ws/a.js', old_string: 'old1\nold2\nold3', new_string: 'new1\nnew2\nnew3\nnew4' },
    result: { toolUseId: 't-ed-1', content: 'ok', isError: false },
  };
  const wgTrunc = summarizeWorkGroup([{ type: 'tool_use', toolCall: truncatedEdit }]);
  assert.equal(wgTrunc.additions, 0);
  assert.equal(wgTrunc.deletions, 0);
  const cfTrunc = extractTurnChangedFiles({ toolCalls: [truncatedEdit], blocks: [{ type: 'tool_use', toolCall: truncatedEdit }] }, '/ws');
  assert.equal(cfTrunc.length, 1);
  assert.equal(cfTrunc[0].fileName, 'a.js');
  assert.equal(cfTrunc[0].additions, 0);
  assert.equal(cfTrunc[0].deletions, 0);
  assert.equal(cfTrunc[0].statsTruncated, true, '截断写盘须标记 statsTruncated=true');

  const fullEdit = { ...truncatedEdit, _truncated: undefined, _inputTruncated: undefined };
  const wgFull = summarizeWorkGroup([{ type: 'tool_use', toolCall: fullEdit }]);
  assert.equal(wgFull.additions, 4);
  assert.equal(wgFull.deletions, 3);
  const cfFull = extractTurnChangedFiles({ toolCalls: [fullEdit], blocks: [{ type: 'tool_use', toolCall: fullEdit }] }, '/ws');
  assert.equal(cfFull[0].additions, 4);
  assert.equal(cfFull[0].deletions, 3);
  assert.equal(Object.prototype.hasOwnProperty.call(cfFull[0], 'statsTruncated'), false, '非截断写盘不得附多余 statsTruncated 键');
});

await check('6.3 [重要-1] >4MiB 旁路条目清除同键旧降级 LRU 防永久遮蔽与无限重拉循环，且绑定 scopeEpoch', async () => {
  const store = createToolPayloadStore();
  // 先入同键旧条目并降级 result（模拟运行中先拉 input，之后结果推进变成 >4MiB）
  const oldEntry = buildCacheEntryFromPayload('p1', 's1', 't-big-loop', {
    name: 'Bash',
    input: { command: 'run-huge' },
    result: { toolUseId: 't-big-loop', content: 'old-v1', isError: false },
  });
  store.put('p1', 's1', 't-big-loop', oldEntry);
  store.invalidateResult('p1', 's1', 't-big-loop');
  assert.equal(store.peek('p1', 's1', 't-big-loop')?.hasResult, false, '降级后旧 LRU 条目保留 hasInput 且 hasResult=false');
  assert.ok(store.getStats().bytes > 0);

  // 拉取 >4 MiB 旁路结果
  const giantContent = `GIANT_${'M'.repeat(4 * 1024 * 1024 + 2048)}`;
  const epochBefore = store.getScopeEpoch();
  const res = await store.fetch('p1', 's1', 't-big-loop', {
    needResult: true,
    forceRefresh: true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        name: 'Bash',
        input: { command: 'run-huge' },
        result: { toolUseId: 't-big-loop', content: giantContent, isError: false },
      }),
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.bypassedLru, true);
  assert.equal(res.entry.scopeEpoch, epochBefore, '旁路条目须绑定当前 scopeEpoch');
  assert.equal(store.peek('p1', 's1', 't-big-loop'), null, '旁路 >4MiB 前必须清除同键旧降级 LRU 条目');
  assert.equal(store.getStats().entries, 0);
  assert.equal(store.getStats().bytes, 0, '清除旧 LRU 后 totalBytes 须正确扣减归零');

  // 合并新快照：无旧 LRU 遮蔽，直接使用旁路 entry 且 staleResult === false
  const snap = {
    id: 't-big-loop',
    name: 'Bash',
    _truncated: true,
    input: { command: 'run-huge' },
    result: { toolUseId: 't-big-loop', content: giantContent.slice(0, 1024), _truncated: true, _fullBytes: utf8ByteLength(giantContent), isError: false },
  };
  const merged = mergeHydratedToolCall(snap, res.entry);
  assert.equal(merged.staleResult, false, '合并旁路新结果后 staleResult 必须为 false，杜绝无限重拉');
  assert.equal(merged.toolCall._truncated, undefined);
  assert.equal(merged.toolCall.result.content.length, giantContent.length);

  // 切域 clear 后 scopeEpoch 递增，旧 localEntry 失效
  store.clear();
  assert.notEqual(store.getScopeEpoch(), res.entry.scopeEpoch, '切域后 scopeEpoch 须递增使旧旁路条目失效');
});

await check('6.4 [重要-2] forceRefresh 与旧在途请求乱序返回防脏写（缓存稳定保留 NEW_V2_FULL）', async () => {
  const store = createToolPayloadStore();
  let resolveReq1;
  let resolveReq2;
  const p1 = store.fetch('p1', 's1', 't-race', {
    needResult: true,
    fetchImpl: () => new Promise((r) => { resolveReq1 = r; }),
  });
  // req1 仍在飞时，触发 forceRefresh req2
  const p2 = store.fetch('p1', 's1', 't-race', {
    needResult: true,
    forceRefresh: true,
    fetchImpl: () => new Promise((r) => { resolveReq2 = r; }),
  });

  // req2 先返回（快新）
  resolveReq2({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, name: 'Bash', input: { command: 'v2' }, result: { content: 'NEW_V2_FULL', isError: false } }),
  });
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(store.peek('p1', 's1', 't-race')?.result?.content, 'NEW_V2_FULL');

  // req1 晚到（慢旧）
  resolveReq1({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, name: 'Bash', input: { command: 'v1' }, result: { content: 'OLD_V1_STALE', isError: false } }),
  });
  const r1 = await p1;
  assert.equal(r1.ok, false);
  assert.equal(r1.aborted, true, '乱序晚到的旧请求必须返回 aborted:true');
  assert.equal(store.peek('p1', 's1', 't-race')?.result?.content, 'NEW_V2_FULL', '缓存必须稳定保留 NEW_V2_FULL');

  // invalidate 后在途旧请求晚到同样不可脏写
  let resolveReq3;
  const p3 = store.fetch('p1', 's1', 't-inv', {
    needResult: true,
    fetchImpl: () => new Promise((r) => { resolveReq3 = r; }),
  });
  store.invalidate('p1', 's1', 't-inv');
  resolveReq3({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, name: 'Bash', input: {}, result: { content: 'STALE_AFTER_INV' } }),
  });
  const r3 = await p3;
  assert.equal(r3.ok, false);
  assert.equal(r3.aborted, true);
  assert.equal(store.peek('p1', 's1', 't-inv'), null);
});

await check('6.5 [加固-2] peek 纯只读不改 LRU 顺序，touch 显式刷新热度', () => {
  const store = createToolPayloadStore({ maxEntries: 2, maxBytes: 1024 * 1024, singleMaxBytes: 512 * 1024 });
  store.put('p1', 's1', 'a', buildCacheEntryFromPayload('p1', 's1', 'a', { name: 'Bash', input: {}, result: { content: 'A' } }));
  store.put('p1', 's1', 'b', buildCacheEntryFromPayload('p1', 's1', 'b', { name: 'Bash', input: {}, result: { content: 'B' } }));
  // peek('a') 不改变顺序，插入 'c' 仍应驱逐最老的 'a'
  assert.equal(store.peek('p1', 's1', 'a')?.result?.content, 'A');
  store.put('p1', 's1', 'c', buildCacheEntryFromPayload('p1', 's1', 'c', { name: 'Bash', input: {}, result: { content: 'C' } }));
  assert.equal(store.peek('p1', 's1', 'a'), null, 'peek 纯只读不得改变 LRU 驱逐序');
  assert.ok(store.peek('p1', 's1', 'b'));
  // touch('b') 刷新热度后插入 'd' 应驱逐 'c' 而保留 'b'
  store.touch('p1', 's1', 'b');
  store.put('p1', 's1', 'd', buildCacheEntryFromPayload('p1', 's1', 'd', { name: 'Bash', input: {}, result: { content: 'D' } }));
  assert.ok(store.peek('p1', 's1', 'b'), 'touch 刷新后的条目须保留');
  assert.equal(store.peek('p1', 's1', 'c'), null);
});

await check('6.6 [重要-3/4 & 加固-1/2] Skill/Bash 展开、finalize/WorkflowCard compact=1 与 TurnChangedFilesCard 接线守卫', () => {
  const turnSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/TurnBubble.jsx'), 'utf8');
  assert.ok(turnSrc.includes("case 'skill':") && turnSrc.includes('HydratedToolCall toolCall={latest}'), 'skill 分支须包裹 HydratedToolCall');
  assert.ok(turnSrc.includes("case 'skilldoc':") && turnSrc.includes('HydratedToolCall toolCall={seg.toolCall}'), 'skilldoc 分支须包裹 HydratedToolCall');
  assert.ok(turnSrc.includes('onCollapse: handleCollapse'), 'HydratedToolCall 须提供 onCollapse 复位 openedRef');
  assert.ok(turnSrc.includes('getToolPayloadScopeEpoch()'), 'HydratedToolCall 须校验 scopeEpoch');

  const skillSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/tools/SkillCard.jsx'), 'utf8');
  assert.ok(skillSrc.includes('ToolPayloadExpandContext') && skillSrc.includes('onExpand') && skillSrc.includes('onCollapse'), 'SkillCard 须消费 ToolPayloadExpandContext');

  const bashSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/tools/BashCard.jsx'), 'utf8');
  assert.ok(bashSrc.includes('moved && !isTruncated'), 'BashCard 截断态须默认收起且未截断 moved 保持不变');

  const wfSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/tools/WorkflowCard.jsx'), 'utf8');
  assert.ok(wfSrc.includes("compactParam = (ra?.resolved === true && ra?.isLocal === false) ? '&compact=1' : ''"), 'WorkflowCard 内层子代理拉取须远程附 compact=1');
  assert.ok(wfSrc.includes('agentSessionId: key') && wfSrc.includes('agentProjectHash: hash'), 'WorkflowCard 须回填 agentSessionId 与 agentProjectHash');

  const appSrc = fs.readFileSync(path.join(ROOT, 'client/src/App.jsx'), 'utf8');
  assert.ok(appSrc.includes('finalizeCompactParam'), 'App.jsx finalize 落盘探测须远程附 compact=1');

  const cfCardSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/TurnChangedFilesCard.jsx'), 'utf8');
  assert.ok(cfCardSrc.includes('statsTruncated'), 'TurnChangedFilesCard 须对截断零统计隐藏 +0 -0');
});

await check('6.7 [R2 重要-1/2 & 加固-1/2] 水合后保留 ExpandContext(onCollapse/touch)、fetchSeqRef 乱序与切键防污染', async () => {
  // 源码级确认 4 项改动精准落位
  const turnSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/TurnBubble.jsx'), 'utf8');
  assert.ok(
    turnSrc.includes('Boolean(rawTruncated || effectiveCached || isStillTruncated || fetchState.loading || fetchState.error)'),
    'needsExpandCtx 须包含 rawTruncated || effectiveCached 以便全文水合后保留 ExpandContext',
  );
  assert.ok(
    turnSrc.includes('fetchSeqRef.current += 1;') && turnSrc.includes('seq !== fetchSeqRef.current'),
    'HydratedToolCall 须在身份变更与请求落地处执行 fetchSeqRef 守卫',
  );
  assert.ok(
    turnSrc.includes('latestResultRef.current = toolCall?.result || null;') && turnSrc.includes('expectedResult: latestResultRef.current'),
    'triggerFetch 须通过 latestResultRef 读取最新 result 避免无关重算',
  );
  assert.ok(
    turnSrc.includes('localEntry && localEntry.scopeEpoch !== currentScopeEpoch') && turnSrc.includes('setLocalEntry(null)'),
    '切域后须及时清零 localEntry 释放 >4MiB 引用',
  );

  // 真打包执行 HydratedToolCall 与 executeHydratedPayloadFetch，验证真实运行行为
  const requireCjs = createRequire(import.meta.url);
  const clientDir = path.join(ROOT, 'client');
  let esbuild;
  try {
    esbuild = requireCjs(path.join(clientDir, 'node_modules/esbuild'));
    requireCjs(path.join(clientDir, 'node_modules/react-dom/server'));
  } catch {
    return;
  }

  // 最小浏览器全局替身（仅支持加载模块与 renderToStaticMarkup，无副作用）
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origLs = globalThis.localStorage;
  const origSs = globalThis.sessionStorage;
  const noop = () => {};
  const mem = new Map();
  const storage = {
    get length() { return mem.size; },
    key: (i) => [...mem.keys()][i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => mem.clear(),
  };
  const fakeEl = () => ({
    style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute: noop, removeAttribute: noop, getAttribute: () => null, appendChild: noop, removeChild: noop,
    addEventListener: noop, removeEventListener: noop, querySelector: () => null, querySelectorAll: () => [],
  });
  globalThis.window = globalThis;
  globalThis.localStorage = storage;
  globalThis.sessionStorage = storage;
  globalThis.document = {
    documentElement: fakeEl(), body: fakeEl(), head: fakeEl(), createElement: fakeEl,
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener: noop, removeEventListener: noop, visibilityState: 'visible', hidden: false, cookie: '', compatMode: 'CSS1Compat',
  };
  if (typeof globalThis.addEventListener !== 'function') globalThis.addEventListener = noop;
  if (typeof globalThis.removeEventListener !== 'function') globalThis.removeEventListener = noop;
  if (typeof globalThis.matchMedia !== 'function') {
    globalThis.matchMedia = () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop });
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r398-m3-r2-'));
  try {
    const entry = path.join(work, 'entry.jsx');
    const srcPath = (rel) => JSON.stringify(path.join(clientDir, 'src', rel));
    fs.writeFileSync(entry, [
      "import React, { useContext } from 'react';",
      "import { renderToStaticMarkup } from 'react-dom/server';",
      `import { HydratedToolCall, executeHydratedPayloadFetch } from ${srcPath('components/TurnBubble.jsx')};`,
      `import { ToolPayloadContext, ToolPayloadExpandContext } from ${srcPath('components/tools/ToolCardShell.jsx')};`,
      `import { toolPayloadStore, buildCacheEntryFromPayload, createToolPayloadStore } from ${srcPath('utils/toolPayloadStore.js')};`,
      'export { executeHydratedPayloadFetch, toolPayloadStore, buildCacheEntryFromPayload, createToolPayloadStore };',
      'export function probeHydrated(loc, toolCall) {',
      '  let capturedCtx = undefined;',
      '  let capturedTc = null;',
      '  function Probe({ tc }) {',
      '    capturedCtx = useContext(ToolPayloadExpandContext);',
      '    capturedTc = tc;',
      '    return React.createElement("span", null, tc?.result?.content || "");',
      '  }',
      '  renderToStaticMarkup(',
      '    React.createElement(ToolPayloadContext.Provider, { value: loc },',
      '      React.createElement(HydratedToolCall, { toolCall }, (hydratedTc) => React.createElement(Probe, { tc: hydratedTc }))',
      '    )',
      '  );',
      '  return { ctx: capturedCtx, tc: capturedTc };',
      '}',
    ].join('\n'));
    const rawPlugin = {
      name: 'r398-raw',
      setup(build) {
        build.onResolve({ filter: /\?raw$/ }, (a) => ({ path: path.join(a.resolveDir, a.path.replace(/\?raw$/, '')), namespace: 'r398-raw' }));
        build.onLoad({ filter: /.*/, namespace: 'r398-raw' }, (a) => ({ contents: fs.readFileSync(a.path, 'utf8'), loader: 'text' }));
      },
    };
    await esbuild.build({
      entryPoints: [entry], bundle: true, format: 'cjs', platform: 'node',
      outfile: path.join(work, 'bundle.cjs'), jsx: 'automatic',
      nodePaths: [path.join(clientDir, 'node_modules')], plugins: [rawPlugin], logLevel: 'silent',
      loader: { '.js': 'jsx', '.css': 'empty', '.woff': 'empty', '.woff2': 'empty', '.ttf': 'empty', '.svg': 'empty', '.png': 'empty', '.md': 'text' },
    });
    const mod = requireCjs(path.join(work, 'bundle.cjs'));

    // (a) [重要-1] 普通未截断卡 ctx === null；截断卡全文水合后 ctx 仍保留且 onCollapse/onExpand(touch) 可用
    mod.toolPayloadStore.clear();
    const loc = { projectHash: 'p-r2', sessionId: 's-r2' };
    const plainTc = { id: 't-plain', name: 'Bash', input: { command: 'ls' }, result: { content: 'ok' } };
    const pPlain = mod.probeHydrated(loc, plainTc);
    assert.equal(pPlain.ctx, null, '未截断普通卡片 ExpandContext 必须保持 null（零基线变动）');

    const fullOut = 'FULL_OUTPUT_AFTER_HYDRATE_999';
    const truncTc = {
      id: 't-hyd',
      name: 'Bash',
      _truncated: true,
      input: { command: 'cat big.log' },
      result: { toolUseId: 't-hyd', content: 'FULL_OUTPUT', _truncated: true, _fullBytes: utf8ByteLength(fullOut), isError: false },
    };
    // 写入全文缓存使卡片进入全文水合态，且通过填满 128 条后测 touch 真实保活
    mod.toolPayloadStore.put('p-r2', 's-r2', 't-hyd', {
      ...mod.buildCacheEntryFromPayload('p-r2', 's-r2', 't-hyd', {
        name: 'Bash',
        input: { command: 'cat big.log' },
        result: { toolUseId: 't-hyd', content: fullOut, isError: false },
      }),
      scopeEpoch: mod.toolPayloadStore.getScopeEpoch(),
      keyVersion: 1,
    });
    const pHyd = mod.probeHydrated(loc, truncTc);
    assert.equal(pHyd.tc._truncated, undefined, '水合后展示对象应已清除 _truncated');
    assert.equal(pHyd.tc.result.content, fullOut);
    assert.ok(pHyd.ctx !== null, '全文水合后必须保留 ToolPayloadExpandContext');
    assert.equal(pHyd.ctx.truncated, false);
    assert.equal(typeof pHyd.ctx.onCollapse, 'function', '水合后收起回调 onCollapse 必须可达');
    assert.equal(typeof pHyd.ctx.onExpand, 'function', '水合后二次展开回调 onExpand 必须可达');

    // 验证调用水合后的 onExpand() 真实触发 touch() 刷新 LRU 热度（填满 127 条其他项后，t-hyd 不会被下一条驱逐）
    for (let i = 0; i < 127; i += 1) {
      mod.toolPayloadStore.put('p-r2', 's-r2', `pad-${i}`, mod.buildCacheEntryFromPayload('p-r2', 's-r2', `pad-${i}`, {
        name: 'Bash', input: {}, result: { content: `v${i}` },
      }));
    }
    pHyd.ctx.onExpand(); // 二次展开触发 touch('p-r2', 's-r2', 't-hyd') 将其移到 LRU 尾部
    mod.toolPayloadStore.put('p-r2', 's-r2', 'pad-evict', mod.buildCacheEntryFromPayload('p-r2', 's-r2', 'pad-evict', {
      name: 'Bash', input: {}, result: { content: 'evict' },
    }));
    assert.ok(mod.toolPayloadStore.peek('p-r2', 's-r2', 't-hyd'), '水合后二次展开触发 touch 须将 t-hyd 保留在 LRU 中');
    assert.equal(mod.toolPayloadStore.peek('p-r2', 's-r2', 'pad-0'), null, '应驱逐未触碰的最老条目 pad-0');
    mod.toolPayloadStore.clear();

    // (b) [重要-2] executeHydratedPayloadFetch：同键 forceRefresh 乱序 aborted 不覆写新 loading/成功状态
    const localStore = mod.createToolPayloadStore();
    const fetchSeqRef = { current: 0 };
    const mountedRef = { current: true };
    const state = { loading: false, error: null, payload: null };
    let abortedCallbacks = 0;
    let errorCallbacks = 0;
    let resolveR1;
    let resolveR2;

    const req1 = mod.executeHydratedPayloadFetch({
      fetchSeqRef, mountedRef, store: localStore,
      projectHash: 'p1', sessionId: 's1', toolUseId: 't-seq', needResult: true, forceRefresh: false,
      fetchImpl: () => new Promise((r) => { resolveR1 = r; }),
      onStart: () => { state.loading = true; state.error = null; },
      onSuccess: (res) => { state.loading = false; state.payload = res.entry.result.content; },
      onAborted: () => { abortedCallbacks += 1; state.loading = false; },
      onError: (msg) => { errorCallbacks += 1; state.loading = false; state.error = msg; },
    });
    const req2 = mod.executeHydratedPayloadFetch({
      fetchSeqRef, mountedRef, store: localStore,
      projectHash: 'p1', sessionId: 's1', toolUseId: 't-seq', needResult: true, forceRefresh: true,
      fetchImpl: () => new Promise((r) => { resolveR2 = r; }),
      onStart: () => { state.loading = true; state.error = null; },
      onSuccess: (res) => { state.loading = false; state.payload = res.entry.result.content; },
      onAborted: () => { abortedCallbacks += 1; state.loading = false; },
      onError: (msg) => { errorCallbacks += 1; state.loading = false; state.error = msg; },
    });

    // req1 晚到或被 forceRefresh 中止返回：seq(1) !== fetchSeqRef(2)，不得把 req2 的 loading 清成 false
    resolveR1({ ok: true, status: 200, json: async () => ({ ok: true, name: 'Bash', input: {}, result: { content: 'OLD_R1' } }) });
    const out1 = await req1;
    assert.equal(out1.ignored, true, '旧代际 req1 必须被 fetchSeqRef 丢弃');
    assert.equal(abortedCallbacks, 0, '旧 req1 被丢弃时不得触发 onAborted 覆写新请求 loading 态');
    assert.equal(state.loading, true, 'req2 仍在途时 loading 必须保持 true');

    // req2 正常完成
    resolveR2({ ok: true, status: 200, json: async () => ({ ok: true, name: 'Bash', input: {}, result: { content: 'NEW_R2' } }) });
    const out2 = await req2;
    assert.equal(out2.ignored, false);
    assert.equal(state.loading, false);
    assert.equal(state.payload, 'NEW_R2');

    // (c) [重要-2] 切键后（身份变更推进 fetchSeqRef）旧请求晚到 500 错误绝不污染新键 error 状态
    let resolveCross;
    const reqCross = mod.executeHydratedPayloadFetch({
      fetchSeqRef, mountedRef, store: localStore,
      projectHash: 'p1', sessionId: 's1', toolUseId: 't-old-key', needResult: true, forceRefresh: true,
      fetchImpl: () => new Promise((r) => { resolveCross = r; }),
      onStart: () => { state.loading = true; state.error = null; },
      onError: (msg) => { errorCallbacks += 1; state.loading = false; state.error = msg; },
    });
    // 模拟切换到新键：useEffect 推进 fetchSeqRef 并复位状态
    fetchSeqRef.current += 1;
    state.loading = false;
    state.error = null;
    resolveCross({ ok: false, status: 500, json: async () => ({ ok: false, error: 'OLD_KEY_500' }) });
    const outCross = await reqCross;
    assert.equal(outCross.ignored, true, '切键后旧键晚到错误必须被 fetchSeqRef 丢弃');
    assert.equal(errorCallbacks, 0, '旧键晚到 500 严禁写入新键 error 态');
    assert.equal(state.error, null);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    if (origLs === undefined) delete globalThis.localStorage; else globalThis.localStorage = origLs;
    if (origSs === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = origSs;
  }
});

await check('6.8 [安全重要-2] toolPayloadStore clear()/invalidate()/invalidateResult() 真实中止 AbortController.signal 且 HTTP 401 触发全局吊销回调', async () => {
  const store = createToolPayloadStore();
  const makeAbortAwareFetch = () => {
    const records = [];
    const fn = (url, init) => {
      const rec = { url, init, aborted: false };
      records.push(rec);
      return new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) {
          rec.aborted = true;
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
          return;
        }
        init?.signal?.addEventListener('abort', () => {
          rec.aborted = true;
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      });
    };
    return { fn, records };
  };

  // (a) clear() 真实触发在飞 AbortController.signal 中止并返回 { ok: false, aborted: true }
  const hClear = makeAbortAwareFetch();
  const pClear = store.fetch('p1', 's1', 't-abort-clear', { needResult: true, fetchImpl: hClear.fn });
  assert.equal(hClear.records.length, 1);
  assert.equal(hClear.records[0].init?.cache, 'no-store', 'fetchImpl 须透传 cache: no-store');
  assert.ok(hClear.records[0].init?.signal instanceof AbortSignal, 'fetchImpl 须透传真实 AbortSignal');
  assert.equal(hClear.records[0].init.signal.aborted, false);
  store.clear();
  assert.equal(hClear.records[0].init.signal.aborted, true, 'clear() 须立即中止在飞 AbortController.signal');
  const resClear = await pClear;
  assert.deepEqual(resClear, { ok: false, aborted: true });
  assert.equal(hClear.records[0].aborted, true);

  // (b) invalidate() 真实触发单键在飞 AbortController.signal 中止
  const hInv = makeAbortAwareFetch();
  const pInv = store.fetch('p1', 's1', 't-abort-inv', { needResult: true, fetchImpl: hInv.fn });
  assert.equal(hInv.records[0].init.signal.aborted, false);
  store.invalidate('p1', 's1', 't-abort-inv');
  assert.equal(hInv.records[0].init.signal.aborted, true, 'invalidate() 须立即中止对应在飞 AbortController.signal');
  const resInv = await pInv;
  assert.deepEqual(resInv, { ok: false, aborted: true });

  // (c) invalidateResult() 亦须立即中止对应在飞 AbortController.signal
  const hInvRes = makeAbortAwareFetch();
  const pInvRes = store.fetch('p1', 's1', 't-abort-invres', { needResult: true, fetchImpl: hInvRes.fn });
  store.invalidateResult('p1', 's1', 't-abort-invres');
  assert.equal(hInvRes.records[0].init.signal.aborted, true, 'invalidateResult() 须立即中止对应在飞 AbortController.signal');
  const resInvRes = await pInvRes;
  assert.deepEqual(resInvRes, { ok: false, aborted: true });

  // (d) HTTP 401（含非 JSON 空体）真实触发经 registerToolPayloadUnauthorizedHandler 注册的未认证吊销回调
  const seen401 = [];
  const unregister = registerToolPayloadUnauthorizedHandler((res) => {
    seen401.push(Number(res?.status));
  });
  try {
    const res401 = await store.fetch('p1', 's1', 't-401', {
      needResult: true,
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        json: async () => { throw new SyntaxError('empty body'); },
      }),
    });
    assert.equal(res401.ok, false);
    assert.equal(res401.status, 401);
    assert.deepEqual(seen401, [401], '收到 HTTP 401 须立即触发已注册的未认证吊销回调');

    // 非 401 错误不得误触发吊销回调
    const res500 = await store.fetch('p1', 's1', 't-500', {
      needResult: true,
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        json: async () => ({ error: 'internal' }),
      }),
    });
    assert.equal(res500.ok, false);
    assert.equal(res500.status, 500);
    assert.deepEqual(seen401, [401], '非 401 响应不得误触发吊销回调');
  } finally {
    unregister();
  }
});

console.log(`\ncheck-r398-m3-compact-history: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
