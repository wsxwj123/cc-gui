#!/usr/bin/env node
// r266 (R247-1 + R223-1 + R237-2) 锁定测试:
// 1. R247-1: ChatInput / sessionStore.updateClaimDraft 写 localStorage 前剥离大图 base64 preview,
//    并返回是否写盘成功,失败时在 ChatInput 中给出错误提示。
// 2. R223-1: nativeQueue.js 导出 RECONCILE_MAX_WAIT_MS,sessionStore 的 reconcileHolds 记首保持时刻 firstAt,
//    超过总时长上限无论 busyBy 为何(含 'cli'/'backend')均转人工复核,防止旧版 CLI 永久卡住。
// 3. R237-2: requestDeliver / requestPromote / requestSteer 支持透传可选 effort;
//    chat-queue.js 校验可选 effort 并传入推入前热切逻辑;chat.js 推入前检测 effort 变化并热切 applyFlagSettings。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as nq from '../../client/src/utils/nativeQueue.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ── 1. R223-1: nativeQueue.js RECONCILE_MAX_WAIT_MS 与 sessionStore 总时长上限 ──
{
  assert.ok(Number.isFinite(nq.RECONCILE_MAX_WAIT_MS) && nq.RECONCILE_MAX_WAIT_MS >= 60_000,
    'R223-1: nativeQueue.js 须导出 RECONCILE_MAX_WAIT_MS (>= 60_000)');
  const storeSrc = readFileSync(join(REPO, 'client/src/stores/sessionStore.js'), 'utf8');
  assert.ok(storeSrc.includes('RECONCILE_MAX_WAIT_MS'), 'R223-1: sessionStore.js 须引入并使用 RECONCILE_MAX_WAIT_MS');
  assert.ok(storeSrc.includes('firstAt'), 'R223-1: reconcileHolds 须记录首保持时刻 firstAt 判断总时长超时');
}

// ── 2. R247-1: updateClaimDraft 剥离大 preview 并返回写盘状态,ChatInput 失败提示 ──
{
  const storeSrc = readFileSync(join(REPO, 'client/src/stores/sessionStore.js'), 'utf8');
  const fnIdx = storeSrc.indexOf('updateClaimDraft:');
  assert.ok(fnIdx > 0, '能定位 sessionStore.updateClaimDraft');
  const fnBody = storeSrc.slice(fnIdx, fnIdx + 1200);
  assert.ok(fnBody.includes('attachmentMetaForPersistence') || fnBody.includes('preview: undefined') || fnBody.includes('stripPreview'),
    'R247-1: updateClaimDraft 持久化前须剥离大图 preview');
  assert.match(fnBody, /return\s+(saved|ok|persisted|true|false)/, 'R247-1: updateClaimDraft 须返回写盘是否成功');

  const inputSrc = readFileSync(join(REPO, 'client/src/components/ChatInput.jsx'), 'utf8');
  const idx = inputSrc.indexOf('updateClaimDraft(');
  assert.ok(idx > 0, '能定位 ChatInput updateClaimDraft 调用');
  const snippet = inputSrc.slice(idx - 120, idx + 320);
  assert.ok(snippet.includes('setAttachmentError'), 'R247-1: ChatInput 在 updateClaimDraft 写盘失败时须通过 setAttachmentError 提示用户');
}

// ── 3. R237-2: 排队 / 并入 / 引导请求透传 effort 并在推入前热切 ──────────────────
{
  // nativeQueue.js 三个请求封装支持 effort 字段
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { status: 200, json: async () => ({ ok: true, accepted: true, promoted: true }) };
  };
  try {
    await nq.requestDeliver({ sessionId: '11111111-1111-4111-8111-111111111111', uuid: '22222222-2222-4222-8222-222222222222', content: 'hi', effort: 'high' });
    await nq.requestPromote({ sessionId: '11111111-1111-4111-8111-111111111111', uuid: '22222222-2222-4222-8222-222222222222', newUuid: '33333333-3333-4333-8333-333333333333', content: 'hi', effort: 'max' });
    await nq.requestSteer({ sessionId: '11111111-1111-4111-8111-111111111111', uuid: '22222222-2222-4222-8222-222222222222', content: 'hi', effort: 'low' });
    // 不传 effort 时保持旧请求体不含 effort 键
    await nq.requestDeliver({ sessionId: '11111111-1111-4111-8111-111111111111', uuid: '22222222-2222-4222-8222-222222222222', content: 'hi' });
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(calls[0].body.effort, 'high', 'R237-2: requestDeliver 须透传 effort');
  assert.equal(calls[1].body.effort, 'max', 'R237-2: requestPromote 须透传 effort');
  assert.equal(calls[2].body.effort, 'low', 'R237-2: requestSteer 须透传 effort');
  assert.equal('effort' in calls[3].body, false, 'R237-2: 未传 effort 时不额外写入 effort 键');

  // 后端 chat-queue.js 与 chat.js 接线守卫
  const cqSrc = readFileSync(join(REPO, 'server/routes/chat-queue.js'), 'utf8');
  assert.ok(cqSrc.includes('effort'), 'R237-2: chat-queue.js 须解析可选 effort 并传入处理链路');
  const chatSrc = readFileSync(join(REPO, 'server/routes/chat.js'), 'utf8');
  const steerIdx = chatSrc.indexOf("router.post('/chat/steer'");
  assert.ok(steerIdx > 0, '能定位 /chat/steer 路由');
  assert.ok(chatSrc.slice(steerIdx, steerIdx + 2500).includes('effort'), 'R237-2: /chat/steer 须支持 effort 推入前热切');
}

console.log('check-r266-queue-effort-draft: PASS');
