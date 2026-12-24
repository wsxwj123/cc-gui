#!/usr/bin/env node
// 单测 r216 T6:回滚与回到检查点按消息编号定位(接口 3.6.4、3.6.5)。
//   R 源码守卫(handleRollback 无法在 node 里真跑,钉关键写法;改回旧写法会红):
//     · 定位不再按时间相等,两处都找不到时按 messageUuid;裁剪锚点用 trimAnchorForMessage(r228:不再挑影子快照,
//       checkpointResolveParams 与 resolve / restore 调用都已删除,文件还原见 check-r228-file-rewind-flow),
//       为 null 时不发请求、按 SESSION_NOT_FOUND 失败;不再出现 fromTimestamp;
//     · 在途气泡在停回合之前撤回交付,裁剪一结束就 settle(成功含「本来就不在」),finally 兜底 settle(false);
//     · 「本来就不在」按普通成功处理,不另加提示。
//   C 源码守卫(restoreCheckpoint,桌面与手机两个入口共用):锚点用 trimAnchorForCheckpoint;新条目先撤回、裁剪后 settle、finally 兜底;
//     按编号裁剪成功后去掉对应本地气泡及其后的本地内容(旁问保留)并清暂存;结果弹窗文字(r228 起不带快照编号,见 C 段注释);失败接原因句。
//   T 时序:用真实的交付登记模拟「发送停在门前 / 快照比回退慢」两种情形,裁剪成功不发、失败照发、抛错兜底照发。
// 跑法:node tests/unit/check-r216-rollback-anchor.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { trackDelivery, untrackDelivery, waitDeliveryGate, withdrawDelivery, newMessageUuid } from '../../client/src/utils/messageAnchor.js';
import { trimFailureReason } from '../../client/src/utils/historyOps.js';

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks += 1; };
const ok = (c, m) => { assert.ok(c, m); checks += 1; };
const code = (src) => src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n'); // 去掉整行注释

const A = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
const imp = /import \{([^}]*)\} from '\.\/utils\/messageAnchor\.js';/.exec(A);
ok(imp, 'App.jsx 导入 messageAnchor.js');
const names = new Set(imp[1].split(',').map((s) => s.trim()).filter(Boolean));
for (const n of ['withdrawDelivery', 'trimAnchorForMessage', 'trimAnchorForCheckpoint']) ok(names.has(n), `导入了 ${n}`);
ok(!names.has('checkpointResolveParams') && !A.includes('checkpointResolveParams'), 'r228:不再导入、调用 checkpointResolveParams');

// ── R handleRollback ──────────────────────────────────────────────────────────────
{
  const RB = A.slice(A.indexOf('const handleRollback = useCallback'), A.indexOf('useEffect(() => { handleRollbackRef.current = handleRollback; }'));
  ok(RB.length > 1000, '取到 handleRollback');
  const at = (s, from = 0) => RB.indexOf(s, from);
  // 定位
  ok(!code(RB).includes('m.timestamp === msg.timestamp'), '不再按时间相等匹配');
  const FB = 'if (idxInChat === -1 && idxInStore === -1 && msg.messageUuid) {';
  ok(at(FB) > at('let idxInStore = messages.findIndex((m) => m.uuid === msg.uuid);'), '先按 uuid 找,两处都找不到才回落');
  const fb = RB.slice(at(FB), at('}', at(FB)) + 1);
  ok(fb.includes('idxInStore = messages.findIndex((m) => m.uuid === msg.messageUuid);'), '历史里找 uuid === messageUuid');
  ok(fb.includes('idxInChat = chatMessages.findIndex((m) => m.messageUuid === msg.messageUuid);'), '本地里找 messageUuid 相同的');
  // r228:影子快照停用 —— 回退里不再挑快照、不再调旧的 resolve / restore 接口,文件还原改走 runFileRewindFlow
  ok(!RB.includes('resolveCheckpointSha') && !RB.includes('/api/checkpoints') && !RB.includes('checkpointSha'), 'r228:回退里没有影子快照的调用');
  ok(RB.includes('const fr = await runFileRewindFlow({') && RB.includes("kind: 'files'"), 'r228:回退消息和文件、编辑后重发、只还原文件都走 runFileRewindFlow');
  // 裁剪锚点
  ok(!code(RB).includes('fromTimestamp'), '回滚不再发 fromTimestamp');
  const iAnchor = at('const trimAnchor = trimAnchorForMessage(msg);');
  ok(iAnchor > 0 && at('const body = trimAnchor ? { projectHash, ...trimAnchor, ...(rbSeenUuids ? { seenUuids: rbSeenUuids } : {}) } : null;') > iAnchor, 'r217:请求体 = projectHash + 锚点 + seenUuids(有才带)');
  ok(at('const rbSeenUuids = seenUuidsFrom(msg, chatMessages, messages, renderLiveSteerItemsRef.current);') > 0 && at('const rbWithdrawUuids = withdrawUuidsFrom(msg, chatMessages, liveSteerItemsRef.current);') > 0, 'r217/r308:seenUuids 含已显示并入(renderLiveSteerItemsRef),withdrawUuids 只含队列未开始项(liveSteerItemsRef)');
  ok(at("await previewHistoryOp(sel.sessionId, 'trim', body)") > at('} else {', at('if (!body) {')), 'r217:有锚点才预览');
  const nullBranch = RB.slice(at('if (!body) {'), at('} else {', at('if (!body) {')));
  ok(nullBranch.includes('trimFailed = true;') && nullBranch.includes("trimFailure = { code: 'SESSION_NOT_FOUND' };") && !nullBranch.includes('runHistoryOpSettled'),
    '锚点为 null:不发裁剪请求,按 SESSION_NOT_FOUND 失败');
  ok(at("await runHistoryOpSettled(sel.sessionId, 'trim', body)") > at('} else {', at('if (!body) {')), '有锚点才发(带重试)');
  // 撤回交付
  const WD = "if (msg.messageUuid && typeof msg.uuid === 'string' && msg.uuid.startsWith('chat-')) deliveryWithdrawal = withdrawDelivery(msg.messageUuid);";
  const iWd = at(WD);
  ok(iWd > 0, '在途气泡撤回交付');
  ok(at('let deliveryWithdrawal = null;') > 0 && at('let deliveryWithdrawal = null;') < at('const rbBusy = { key: rbKey };'), '撤回句柄在 try 之外声明(finally 要用)');
  for (const before of ["if (mode === 'edit' && (composerText || hasAttach)) {", 'if (idxInChat === -1 && idxInStore === -1 && !steerTarget) {', 'let rbHandedOff = false;\n    try {']) {
    ok(at(before) > 0 && at(before) < iWd, `撤回在「${before.split('\n')[0]}」之后(只回填输入框 / 找不到消息的出口不撤回)`);
  }
  ok(iWd < at('await stopTurnForRollback({ pid: startPid, ownerKey: rbKey, sessionId: sel?.sessionId, withdrawUuids: rbWithdrawUuids, cancelQueued: cancelQueuedFor(rbPreview) });'), '撤回在停回合之前');
  ok(iWd < at("await previewHistoryOp(sel.sessionId, 'trim', body)"), 'r217:撤回交付在预览之前(预览失败时 settle(false) 放行)');
  eq(RB.split('withdrawDelivery(').length - 1, 1, '回滚里只撤回一处');
  // settle:裁剪一结束;finally 兜底
  const SETTLE = 'deliveryWithdrawal?.settle(!trimFailed);';
  const iSettle = at(SETTLE);
  const iTrimCatch = at('} catch { trimFailed = true; if (!trimFailure) trimFailure = { thrown: true }; }');
  ok(iSettle > at("await runHistoryOpSettled(sel.sessionId, 'trim', body)") && iSettle > iTrimCatch, '裁剪(含抛错)结束后 settle');
  ok(iSettle > at('} catch { trimFollowupFailed = true; }'), 'settle 在转草稿处理之后(r206 截取的裁剪段保持原样)');
  ok(!code(RB.slice(iTrimCatch, iSettle)).includes('await '), '裁剪结束到 settle 之间没有等待');
  for (const later of ['if (!stillHere()) {\n      // r182', 'if (trimFailed) {\n      const where = placeBackForOwner();', 'truncateUi();\n', 'resendReplacing(']) {
    ok(at(later) > iSettle, `settle 在「${later.split('\n')[0]}」之前`);
  }
  const fin = RB.slice(RB.lastIndexOf('} finally {'));
  ok(fin.includes('if (!rbHandedOff && rollbackBusyRef.current === rbBusy) rollbackBusyRef.current = null;') && fin.includes('deliveryWithdrawal?.settle(false);'), 'finally 兜底 settle(false)');
  // 「本来就不在」按普通成功处理
  // r228(r216 P8 的修复):预览为「本来就不在」时只影响文件这一步 —— 这条消息没有单独的文件备份,prepareConversation 告诉文件流程
  // 不真还原(返回 'absent',该行由 check-r228-file-rewind-flow 第 13 段钉住);对话的结果照旧按普通成功处理、不另加提示。
  // 去掉这一行再查,其余代码仍不许出现 absent。
  ok(!code(RB).replace("if (!trimFailed && previewTargetAbsent(rbPreview)) return 'absent';", '').includes('absent'), '回滚不为「本来就不在」另加分支或提示(文件这一步那一行除外)');
  // 失败提示的原因句(沿用现有形式)
  eq(trimFailureReason({ code: 'SESSION_NOT_FOUND' }), '原因：会话记录里找不到这条消息。', 'SESSION_NOT_FOUND 的原因句');
  eq(trimFailureReason({ ok: false, code: 'SESSION_ANCHOR_AMBIGUOUS', error: '会话里有多条记录用了这个编号,为免截错没有裁剪' }),
    '原因：会话里有多条记录用了这个编号,为免截错没有裁剪（代码 SESSION_ANCHOR_AMBIGUOUS）。', '重复编号走兜底写法');
  ok(RB.includes(": ['会话记录裁剪失败，会话记录没有改动，原定的重发没有发出。', trimFailureReason(trimFailure), where, rbFileNote].filter(Boolean).join('') });"), '失败黄字形式不变');
}

// ── C restoreCheckpoint ───────────────────────────────────────────────────────────
// r228 T8:回到检查点改走公共文件还原流程(接口 3.1.2–3.1.4,先文件后对话),下面的锚点随之同步(逐条原因):
//   · 锚点只认消息编号(条目都来自接口 3.2.2、都带 messageUuid):trimAnchor = trimAnchorForCheckpoint(entry);没有编号或缺工作区标识
//     直接提示失败,不再有「先停回合、只还原文件、不裁剪」的旧条目分支(原 if (!trimParams) 随之删除);
//   · 撤回交付、seenUuids / withdrawUuids、trimParams 都在 prepareConversation 里(确认之后)算,cpTarget 不再带 trimByUuid 条件;
//   · 文件在提交之前由公共流程还原,提交之后不再还原文件:原「成功后还原文件,再去掉本地气泡」改为「提交失败先返回,成功后去掉本地气泡」;
//   · 结果弹窗不再带快照编号(接口 3.1.4):失败 = CHECKPOINT_PREVIEW_FAILED 接原因句(定位不到编号、预览失败、文件没动时提交失败三处),
//     文件已还原而提交失败 = fileRestoredConversationFailedText;成功 = CHECKPOINT_RESTORED_PREFIX 接文件结果句。「本来就不在」不再单列
//     一句(接口只给一句成功句;本来就不在时「会话已回退到这条消息之前」同样成立),trimAbsent 随之删除;
//   · 留存副本按条目的 ts(毫秒;取不到为 null → cutTsOf 给 NaN → 整表删)清理。
{
  const CP_AT = A.indexOf('const restoreCheckpoint = useCallback');
  const CP = A.slice(CP_AT, A.indexOf('// r211:手机抽屉里的时间线', CP_AT));
  ok(CP.length > 1000, '取到 restoreCheckpoint');
  ok(CP.includes('const cpSeenUuids = cpTarget ? seenUuidsFrom(cpTarget, chatMessagesRef.current, getLocalMessages(), renderLiveSteerItemsRef.current) : null;') && CP.includes('const cpWithdrawUuids = cpTarget ? withdrawUuidsFrom(cpTarget, chatMessagesRef.current, liveSteerItemsRef.current) : null;') && CP.includes('const cpTarget = paneStillOn(rbKey) ? { messageUuid } : null;'), 'r217/r308:seenUuids 从条目对应的消息起算并含已显示并入,withdrawUuids 只含队列未开始项');
  const at = (s, from = 0) => CP.indexOf(s, from);
  ok(CP.includes('const trimAnchor = trimAnchorForCheckpoint(entry);') && CP.includes('const trimByUuid = !!trimAnchor?.uuid;'), '锚点由 trimAnchorForCheckpoint 给');
  ok(!code(CP).includes('fromTimestamp'), '时间锚点只在 trimAnchorForCheckpoint 里(旧条目)');
  ok(at('if (!projectHash || !trimByUuid) {') > 0 && at('if (!projectHash || !trimByUuid) {') < at('const fr = await runFileRewindFlow({'), '没有消息编号或工作区标识:不发任何请求,直接提示');
  const WD = 'deliveryWithdrawal = withdrawDelivery(messageUuid);';
  ok(at(WD) > at('rollbackBusyRef.current = rbBusy;') && at(WD) < at('if (paneStillOn(rbKey)) await stopTurnForRollback('), '在挂标记之后、停回合之前撤回');
  ok(CP.includes('trimParams = { projectHash, ...trimAnchor, ...(cpSeenUuids ? { seenUuids: cpSeenUuids } : {}) };') && at("await runHistoryOpSettled(sessionId, 'trim', trimParams);") > at('trimParams = { projectHash'), '预览与带重试提交用同一份参数');
  ok(CP.includes('if (tr.ok) dropRetainedSince(sessionId, cutTsOf(new Date(ts).getTime()));'), '留存副本照旧按 entry.ts 清理');
  const iSettle = at('deliveryWithdrawal?.settle(trimOk);');
  ok(iSettle > at("await runHistoryOpSettled(sessionId, 'trim'") && iSettle < at('if (!trimOk) {', iSettle + 1), '提交结束后、弹窗之前 settle');
  const fin = CP.slice(CP.lastIndexOf('} finally {'));
  ok(fin.includes('deliveryWithdrawal?.settle(false);') && fin.includes('if (rollbackBusyRef.current === rbBusy) rollbackBusyRef.current = null;'), 'finally 兜底 settle(false)');
  // 去掉本地气泡(按编号裁剪成功之后)
  const rm = CP.slice(at('      dropUserStash(rbKey);'), at('const s = getLocalSession();'));
  ok(rm.length > 0, '按编号裁剪成功 → 清该会话键的暂存气泡');
  ok(rm.includes('prev.findIndex((m) => m.messageUuid === messageUuid)') && rm.includes("prev.filter((m, i) => i < at || m.type === 'btw')") && rm.includes('at === -1 ? prev'),
    '只按 messageUuid 相等定位;它及之后的本地内容去掉、旁问保留;没有相等的不动');
  ok(at('      dropUserStash(rbKey);') > at('if (!trimOk) {', iSettle + 1), '提交失败先返回;成功后去掉本地气泡');
  // 结果弹窗(接口 3.1.4,不再带快照编号)
  eq(CP.split('${CHECKPOINT_PREVIEW_FAILED}${trimFailureReason(').length - 1, 3, '失败:定位不到编号、预览失败、文件没动时提交失败三处,接原因句');
  ok(CP.includes('? fileRestoredConversationFailedText(trimFailureCause(trimFailure))'), '文件已还原而对话提交失败');
  // r246(R245-1):回到第一个检查点(提交结果 sessionReset,会话转成新草稿)时同一个结果弹窗换开头句;其余检查点仍是
  // CHECKPOINT_RESTORED_PREFIX 接文件结果句,原句不变。弹窗调用仍是这一处(计数见 check-r99-dev-wiring / check-r99-content-risk)。
  ok(CP.includes('confirmDialog((cpReset ? CHECKPOINT_FIRST_RESTORED : CHECKPOINT_RESTORED_PREFIX) + fr.fileNote);'), '成功句接文件结果句(第一个检查点换开头句,其余原句不变)');
  ok(!CP.includes('sha.slice('), '不再带快照编号');
  ok(CP.includes('} catch { if (!trimOk && !trimFailure) trimFailure = { thrown: true }; }'), '请求抛错 → 原因写「请求没有发出去」');
  eq(trimFailureReason({ thrown: true }), '原因：请求没有发出去。', '请求没发出去的原因句');
  eq(trimFailureReason(null), '原因：请求没有发出去。', '没有发裁剪请求(没有锚点)时同上');
  // 两个入口都交给这一个函数
  ok(A.includes('onRestore={restoreCheckpoint}') && A.includes('d.result = restoreCheckpoint(d);'), '桌面与手机入口共用');
}

// ── T 时序(真实交付登记;发送一侧照 handleSend 的顺序:登记 → 等快照 → 过门 → 发)──────────────
{
  const tick = () => new Promise((r) => setTimeout(r, 0));
  // 一次「发送」:登记后等 snapshot(由测试控制何时完成),再过门;返回是否发出。finally 注销。
  const send = (uuid, snapshot) => (async () => {
    trackDelivery(uuid);
    try {
      await snapshot;
      if (!(await waitDeliveryGate(uuid))) return 'not-sent';
      return 'sent';
    } finally { untrackDelivery(uuid); }
  })();
  // 一次「回退」:撤回 → 裁剪(结果由测试给)→ settle;抛错时 finally 兜底 settle(false)。
  const rollback = async (uuid, trim) => {
    let w = null;
    try {
      w = withdrawDelivery(uuid);
      const r = await trim();
      w.settle(r.ok);
      return r.ok;
    } finally { w?.settle(false); }
  };
  const deferred = () => { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; };

  // 1 快照比回退慢(P5 形态):回退裁剪成功(本来就不在)→ 快照完成后过门 → 不发
  { const u = newMessageUuid(); const snap = deferred(); const s = send(u, snap.p); await tick();
    eq(await rollback(u, async () => ({ ok: true, data: { report: { absent: true } } })), true, 'T1:回退成功');
    snap.resolve(); eq(await s, 'not-sent', 'T1:快照比回退慢 → 裁剪成功后不再发出'); }
  // 2 回退先撤回、裁剪还没结束时快照拍完:发送停在门前等裁剪结果;成功 → 不发
  { const u = newMessageUuid(); const snap = deferred(); const trimDone = deferred(); const s = send(u, snap.p); await tick();
    const rb = rollback(u, () => trimDone.p); // 撤回在 rollback 的同步部分里完成
    snap.resolve(); await tick();
    let settled = false; s.then(() => { settled = true; }); await tick(); await tick();
    eq(settled, false, 'T2:裁剪结束前发送停在门前');
    trimDone.resolve({ ok: true }); await rb; eq(await s, 'not-sent', 'T2:裁剪成功 → 不发'); }
  // 3 同上,裁剪失败 → 照常发出(界面没截,消息照常送达)
  { const u = newMessageUuid(); const snap = deferred(); const trimDone = deferred(); const s = send(u, snap.p); await tick();
    const rb = rollback(u, () => trimDone.p);
    snap.resolve(); await tick();
    trimDone.resolve({ ok: false, code: 'SESSION_NOT_FOUND' }); await rb; eq(await s, 'sent', 'T3:裁剪失败 → 照常发出'); }
  // 4 回退中途抛错(没走到 settle)→ finally 兜底放行,不会永远停在门前
  { const u = newMessageUuid(); const snap = deferred(); const s = send(u, snap.p); await tick();
    const rb = rollback(u, async () => { await tick(); throw new Error('网络断开'); }).catch(() => {});
    snap.resolve(); await rb;
    eq(await s, 'sent', 'T4:回退抛错 → 兜底放行'); }
  // 4b 发送已过门(已发出 POST)之后才回退:页面这一侧不再拦(由服务端的撤回登记兜住)
  { const u = newMessageUuid(); const s = send(u, Promise.resolve()); await tick();
    eq(await s, 'sent', 'T4b:撤回之前已过门的照常发出');
    eq(await rollback(u, async () => ({ ok: true })), true, 'T4b:之后的回退照常完成'); }
  // 5 发送早已结束(已注销)再回退:撤回不生效,也不影响之后的新发送
  { const u = newMessageUuid(); eq(await send(u, Promise.resolve()), 'sent', 'T5:先发完');
    eq(await rollback(u, async () => ({ ok: true })), true, 'T5:之后回退');
    const u2 = newMessageUuid(); eq(await send(u2, Promise.resolve()), 'sent', 'T5:新的发送(新编号)照常发出'); }
}

// ── r217(接口 3.2):提交阶段(含重试器内部的重新预览)失败时,各入口都显示前缀与原因 ──────────────────────────────
{
  const { runHistoryOpSettled } = await import('../../client/src/utils/historyOps.js');
  // 重试器:先 SESSION_CHANGED,重新预览得到别的失败 → 原样交回(不吞、不再重试),原因句按代码写
  const seq = [{ ok: false, stage: 'submit', code: 'SESSION_CHANGED', error: 'x' }, { ok: false, stage: 'preview', status: 409, code: 'SESSION_VIEW_STALE', error: 'y' }];
  let n = 0;
  const r = await runHistoryOpSettled('s', 'trim', {}, { runOp: async () => seq[Math.min(n++, seq.length - 1)], intervalMs: 1, maxMs: 1000 });
  eq([n, r.stage, r.code], [2, 'preview', 'SESSION_VIEW_STALE'], '重试器重新预览的失败原样交回');
  eq(trimFailureReason(r), '原因：会话里有页面还没显示的新内容，请重新打开这个会话后再回退。', '重新预览的失败有原因句');
  const seg = (start, end) => A.slice(A.indexOf(start), A.indexOf(end, A.indexOf(start)));
  // 回退菜单与编辑后重发(同一个 handleRollback):提交失败 → 黄字前缀 + 原因句
  const RB2 = seg('const handleRollback = useCallback', 'useEffect(() => { handleRollbackRef.current = handleRollback; }');
  ok(RB2.includes("tr = await runHistoryOpSettled(sel.sessionId, 'trim', body);\n        if (!tr.ok) { trimFailed = true; trimFailure = tr; }"), '回退菜单:提交失败记下结果');
  ok(RB2.includes(": ['会话记录裁剪失败，会话记录没有改动，原定的重发没有发出。', trimFailureReason(trimFailure), where, rbFileNote].filter(Boolean).join('') });"), '回退菜单:黄字前缀 + 原因句');
  ok(RB2.includes("trimOk: !trimFailed, trimReason: trimFailed ? trimFailureReason(trimFailure) : '', wiped: wipedAway });"), '回退菜单:切走时原因留给本会话');
  // 回到检查点:提交失败 → 「没有回到检查点…」+ 原因句(r228 T8:不再带快照编号,前缀改为 CHECKPOINT_PREVIEW_FAILED;文件已还原时
  // 改说「文件已还原，但对话没有回退：<原因>」,两句都带原因)
  ok(A.includes("if (!tr.ok) trimFailure = tr;") && A.includes(': `${CHECKPOINT_PREVIEW_FAILED}${trimFailureReason(trimFailure)}`);') && A.includes('? fileRestoredConversationFailedText(trimFailureCause(trimFailure))'), '回到检查点:提交失败的弹窗带原因句');
  // 报错下方的按钮(内容审核回退走 handleRetryTool):提交失败 → 「回退失败：」+ 服务端原因
  ok(A.includes("if (!tr.ok) throw new Error(tr.error || tr.status);") && A.includes("confirmDialog(opts.contentRisk ? '回退失败：' + err.message : '工具局部重做失败：' + err.message);"), '报错下方按钮:提交失败弹窗带原因');
}

console.log(`✓ check-r216-rollback-anchor:${checks} 项断言全部通过`);
