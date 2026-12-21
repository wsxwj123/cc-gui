#!/usr/bin/env node
// r265 (R216-3 + R216-4 + R216-6 + 新R2 + R247-2) 锁定测试:
// 1. R216-3: waitDeliveryGate 支持兜底超时(超时按未发出 false 并自动清理等待者),postJson 带请求超时 AbortSignal.timeout。
// 2. R216-4: App.jsx 收到 409 CHAT_MESSAGE_WITHDRAWN 时清理 userMsgUuid 气泡、dropStashedUserBubble,
//    并在非本页撤回时给出轻提示。
// 3. R216-6: App.jsx handleRollback 切走窗格(!stillHere && !trimFailed)及 trimFollowupFailed 分支补清
//    dropUserStash 与 dropStashedLocalNotices。
// 4. 新R2: App.jsx done 定稿副本挂载(8119 行附近)包进 startTransition 且带 localCopiesCleared 闩锁,
//    与 finally 清直播气泡同批提交,消除 4 秒闪现重复。
// 5. R247-2: HomeState 文字草稿接入 localStorage(cgui-draft:${HOME_DRAFT_KEY}),
//    附件复用 sessionStore.draftAttachments[HOME_DRAFT_KEY],发送成功后清空。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trackDelivery, waitDeliveryGate, withdrawDelivery, untrackDelivery, DELIVERY_GATE_TIMEOUT_MS } from '../../client/src/utils/messageAnchor.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ── 1. R216-3: waitDeliveryGate 兜底超时 + historyOps postJson 请求超时 ────────
{
  assert.ok(Number.isFinite(DELIVERY_GATE_TIMEOUT_MS) && DELIVERY_GATE_TIMEOUT_MS >= 10_000,
    'R216-3: messageAnchor.js 须导出合理默认 DELIVERY_GATE_TIMEOUT_MS');
  const uuid = 'r265-timeout-uuid-1';
  trackDelivery(uuid);
  const h = withdrawDelivery(uuid);
  // 不调用 h.settle,传入短超时 40ms 验证兜底按未发出返回 false
  const t0 = Date.now();
  const ok = await waitDeliveryGate(uuid, { timeoutMs: 40 });
  const elapsed = Date.now() - t0;
  assert.equal(ok, false, 'R216-3: 交付门超时须返回 false(按未发出处理)');
  assert.ok(elapsed >= 30 && elapsed < 1000, `R216-3: 兜底超时耗时应在合理范围(${elapsed}ms)`);
  h.settle(false);
  untrackDelivery(uuid);

  // 正常 settle(true) / settle(false) 仍立即可得
  const u2 = 'r265-normal-uuid-2';
  trackDelivery(u2);
  const h2 = withdrawDelivery(u2);
  const p2 = waitDeliveryGate(u2, { timeoutMs: 2000 });
  h2.settle(false);
  assert.equal(await p2, true, 'R216-3: 正常 settle(false) 照常放行');
  untrackDelivery(u2);

  const histOps = readFileSync(join(REPO, 'client/src/utils/historyOps.js'), 'utf8');
  const postFn = histOps.slice(histOps.indexOf('async function postJson'), histOps.indexOf('export async function runHistoryOp'));
  assert.match(postFn, /AbortSignal\.timeout|AbortController/, 'R216-3: historyOps postJson 须带请求超时控制');
}

const appSrc = readFileSync(join(REPO, 'client/src/App.jsx'), 'utf8');

// ── 2. R216-4: 409 CHAT_MESSAGE_WITHDRAWN 清气泡 + 清 stash + 轻提示 ───────────
{
  const idx = appSrc.indexOf("respJson.code === 'CHAT_MESSAGE_WITHDRAWN'");
  assert.ok(idx > 0, '能定位 CHAT_MESSAGE_WITHDRAWN 分支');
  const nextIdx = appSrc.indexOf("respJson?.code === 'WORKSPACE_NOT_TRUSTED'", idx);
  assert.ok(nextIdx > idx);
  const block = appSrc.slice(idx, nextIdx);
  assert.ok(block.includes('setChatMessages') && block.includes('userMsgUuid'), 'R216-4: 409 CHAT_MESSAGE_WITHDRAWN 须移除乐观气泡 userMsgUuid');
  assert.ok(block.includes('dropStashedUserBubble'), 'R216-4: 409 CHAT_MESSAGE_WITHDRAWN 须清理暂存气泡');
  assert.ok(block.includes('setProviderSwitchNotice'), 'R216-4: 非本页撤回时须给出轻提示');
}

// ── 3. R216-6: handleRollback 切走与 trimFollowupFailed 分支补清 stash ─────────
{
  const cut1 = appSrc.indexOf('if (!stillHere()) {', appSrc.indexOf('handleRollback'));
  assert.ok(cut1 > 0, '能定位 handleRollback !stillHere 分支');
  const block1 = appSrc.slice(cut1, cut1 + 900);
  assert.ok(block1.includes('dropUserStash('), 'R216-6: !stillHere 分支须补调 dropUserStash');
  assert.ok(block1.includes('dropStashedLocalNotices('), 'R216-6: !stillHere 分支须补调 dropStashedLocalNotices');

  const cut2 = appSrc.indexOf('if (trimFollowupFailed) {', cut1 + 900);
  assert.ok(cut2 > cut1, '能定位 trimFollowupFailed 分支');
  const block2 = appSrc.slice(cut2, cut2 + 900);
  assert.ok(block2.includes('dropUserStash('), 'R216-6: trimFollowupFailed 分支须补调 dropUserStash');
  assert.ok(block2.includes('dropStashedLocalNotices('), 'R216-6: trimFollowupFailed 分支须补调 dropStashedLocalNotices');
}

// ── 4. 新R2: done 定稿副本挂载包进 startTransition + localCopiesCleared 闩锁 ──
{
  const idx = appSrc.indexOf('} else if (!reattachPid || seeded)');
  assert.ok(idx > 0, '能定位 done 定稿副本挂载分支');
  const snippet = appSrc.slice(idx, idx + 220);
  assert.ok(snippet.includes('startTransition('), '新R2: done 定稿副本 setChatMessages 须包进 startTransition 与 finally 清直播气泡同批提交');
  assert.ok(snippet.includes('localCopiesCleared'), '新R2: done 定稿副本须带 localCopiesCleared 闩锁防止历史接管后重复追加');
}

// ── 5. R247-2: HomeState 文字草稿 localStorage + 附件持久化 ────────────────────
{
  const hStart = appSrc.indexOf('const [chosenHash, setChosenHash] = useState(null);');
  assert.ok(hStart > 0, '能定位 HomeState 状态区');
  const hEnd = appSrc.indexOf('// 斜杠命令(', hStart);
  assert.ok(hEnd > hStart);
  const homeHead = appSrc.slice(hStart, hEnd);
  assert.match(homeHead, /cgui-draft:.*HOME_DRAFT_KEY|HOME_DRAFT_STORAGE_KEY/, 'R247-2: HomeState 文字草稿须持久化到 localStorage');
  assert.match(homeHead, /draftAttachments|setDraftAttachments/, 'R247-2: HomeState 附件须接入 sessionStore.draftAttachments[HOME_DRAFT_KEY]');
}

console.log('check-r265-rollback-flash-home: PASS');
