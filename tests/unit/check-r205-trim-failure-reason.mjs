// r205-rollback-trim-reason 白盒单测:回滚的裁剪失败时,黄字里那句「原因：…」(trimFailureReason)。
// 逐条对照接口文件列的每一种原因(页面用例只造得出「找不到这条消息」一种,其余在这里守),
// 并核对 App.jsx 两处提示都把这句接在第一句之后。页面用例在 tests/acceptance/r205-rollback-trim-reason/。
// 跑法:node tests/unit/check-r205-trim-failure-reason.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { trimFailureReason, runHistoryOpSettled } from '../../client/src/utils/historyOps.js';

let passed = 0;
const fails = [];
const t = async (name, fn) => {
  try { await fn(); passed += 1; } catch (err) { fails.push(`${name}: ${err.message}`); }
};

// 接口文件「对外行为变化」第 1 条的原文。
const RUNNING = '原因：这一轮还没停下来（会话里可能有后台任务在跑）。稍等几秒再点一次回滚。';
const NOT_FOUND = '原因：会话记录里找不到这条消息。';
const CHANGED = '原因：裁剪时会话记录还在写入新内容。稍等几秒再点一次回滚。';
const NOT_SENT = '原因：请求没有发出去。';

// runHistoryOp 失败结果的形状:{ok:false, stage, status, code, error}。
const failed = (code, error, extra = {}) => ({ ok: false, stage: 'submit', status: 409, code, error, ...extra });

// ── 1. 认得出的四种代码:写成人话,不夹后端原文 ─────────────────────────────────
await t('1a SESSION_RUNNING', () => {
  assert.equal(trimFailureReason(failed('SESSION_RUNNING', '该会话有回合正在运行,请先停止再做历史操作')), RUNNING);
});
await t('1b SESSION_NOT_FOUND(预览阶段 404)', () => {
  assert.equal(trimFailureReason(failed('SESSION_NOT_FOUND', '会话里找不到该锚点', { stage: 'preview', status: 404 })), NOT_FOUND);
});
await t('1c 没有专门文案的未知代码按「原文 + 代码括注」写', () => {
  assert.equal(trimFailureReason(failed('SESSION_R215_UNKNOWN_CODE', '某个后端原因')), '原因：某个后端原因（代码 SESSION_R215_UNKNOWN_CODE）。');
});
await t('1d SESSION_CHANGED', () => {
  assert.equal(trimFailureReason(failed('SESSION_CHANGED', '会话刚有新活动,请重新预览再提交')), CHANGED);
});
await t('1e 认得出的代码不夹后端原文', () => {
  const out = trimFailureReason(failed('SESSION_RUNNING', '该会话有回合正在运行,请先停止再做历史操作'));
  assert.ok(!out.includes('请先停止再做历史操作'), out);
});

// ── 2. 其他代码:「原因：」+ 后端原文 +「（代码 XXX）。」;没有代码只写原文,以句号收尾 ─────────
await t('2a SESSION_WRITE_FAILED 带原文与代码,末尾句号', () => {
  assert.equal(
    trimFailureReason(failed('SESSION_WRITE_FAILED', '改写失败,原会话可能未改动:磁盘已满', { status: 500 })),
    '原因：改写失败,原会话可能未改动:磁盘已满（代码 SESSION_WRITE_FAILED）。',
  );
});
await t('2b SESSION_PREVIEW_EXPIRED 带原文与代码,末尾句号', () => {
  assert.equal(
    trimFailureReason(failed('SESSION_PREVIEW_EXPIRED', '预览已失效(过期或服务已重启),请重新预览')),
    '原因：预览已失效(过期或服务已重启),请重新预览（代码 SESSION_PREVIEW_EXPIRED）。',
  );
});
await t('2c 原型链上的名字不算认得出的代码', () => {
  assert.equal(trimFailureReason(failed('toString', 'x')), '原因：x（代码 toString）。');
});
await t('2d 没有代码(后端没回 JSON)时只写原文,不加代码括注,补句号', () => {
  assert.equal(trimFailureReason(failed(null, '预览失败（HTTP 502）', { stage: 'preview', status: 502 })), '原因：预览失败（HTTP 502）。');
});
await t('2e 没有代码、原文已以句号 / 问号 / 叹号结尾(全角或半角):不重复加', () => {
  assert.equal(trimFailureReason(failed(null, '服务暂时不可用。')), '原因：服务暂时不可用。');
  assert.equal(trimFailureReason(failed(null, '会话还在吗？')), '原因：会话还在吗？');
  assert.equal(trimFailureReason(failed(null, '写入失败！')), '原因：写入失败！');
  assert.equal(trimFailureReason(failed(null, 'ENOSPC: no space left on device.')), '原因：ENOSPC: no space left on device.');
});

// ── 3. 请求没发出去 ────────────────────────────────────────────────────────────
await t('3a 请求抛异常({thrown:true})', () => {
  assert.equal(trimFailureReason({ thrown: true }), NOT_SENT);
});
await t('3b 拿不到失败结果(null / undefined)按没发出去写', () => {
  assert.equal(trimFailureReason(null), NOT_SENT);
  assert.equal(trimFailureReason(undefined), NOT_SENT);
});

// ── 4. 与 runHistoryOpSettled 连起来:它给出的失败结果直接喂进来 ───────────────────
await t('4a 不重试的失败原样返回 → 对应原因', async () => {
  let calls = 0;
  const r = await runHistoryOpSettled('sid', 'trim', {}, {
    runOp: async () => { calls += 1; return failed('SESSION_NOT_FOUND', 'x', { stage: 'preview', status: 404 }); },
  });
  assert.equal(calls, 1, '不在重试代码里,只跑一次');
  assert.equal(trimFailureReason(r), NOT_FOUND);
});
await t('4b SESSION_RUNNING 重试到时限仍失败 → 对应原因', async () => {
  let calls = 0;
  const r = await runHistoryOpSettled('sid', 'trim', {}, {
    runOp: async () => { calls += 1; return failed('SESSION_RUNNING', 'x'); }, maxMs: 6, intervalMs: 2,
  });
  assert.ok(calls >= 2, `应重试过,实际 ${calls} 次`);
  assert.equal(trimFailureReason(r), RUNNING);
});

await t('4c SESSION_MESSAGE_STARTED_UNPERSISTED 纳入重试并在耗尽后返回专用原因（非 SESSION_CHANGED）', async () => {
  let calls = 0;
  const r = await runHistoryOpSettled('sid', 'trim', {}, {
    runOp: async () => { calls += 1; return failed('SESSION_MESSAGE_STARTED_UNPERSISTED', '这条消息命令行已经开始处理，但尚未写入会话记录，请稍候重试'); },
    maxMs: 6,
    intervalMs: 2,
  });
  assert.ok(calls >= 2, `应重试过,实际 ${calls} 次`);
  assert.equal(trimFailureReason(r), '原因：命令行已开始处理这条消息，但会话记录中尚未落盘。请稍等几秒或刷新会话后再试。');
  assert.notEqual(trimFailureReason(r), CHANGED);
});

// ── 5. App.jsx:两处提示都把原因接在第一句之后,其余不变 ─────────────────────────
const A = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
const RB = A.slice(A.indexOf('const handleRollback = useCallback'), A.indexOf('useEffect(() => { handleRollbackRef.current = handleRollback; }'));
await t('5a 留在本会话的黄字:第一句 → 原因 → 放回输入框 → 文件结果', () => {
  assert.ok(RB.includes("['会话记录裁剪失败，会话记录没有改动，原定的重发没有发出。', trimFailureReason(trimFailure), where, rbFileNote]")); // r228:文件结果句改名 rbFileNote
});
await t('5b 中途切走留给原会话的提示:第一句之后接原因(只在裁剪失败时)', () => {
  assert.ok(RB.includes("'回退过程中切换了会话：会话记录裁剪失败（磁盘历史未改动），原定的重发没有发出。',\n        trimOk ? '' : trimReason,"));
  // r228:notes 在文件已还原而对话提交失败时多一句「工作区文件已还原…」,trimOk / trimReason 的写法不变。
  // r361a R5:await cleanupRolledBackTailQueue 期间切窗需将 sessionWasReset 并入 wiped，与其余出口保持一致。
  assert.ok(RB.includes("trimOk: !trimFailed, trimReason: trimFailed ? trimFailureReason(trimFailure) : '', wiped: wipedAway || sessionWasReset });"));
});
await t('5c 记下失败结果:接口回的失败与请求抛的异常两条路都记', () => {
  assert.ok(RB.includes('if (!tr.ok) { trimFailed = true; trimFailure = tr; }'));
  assert.ok(RB.includes('} catch { trimFailed = true; if (!trimFailure) trimFailure = { thrown: true }; }'));
});

// ── 6. r217:原生回退的六个新原因句(接口 3.2 逐字)与回到检查点的失败文案 ──────────────────
const R217_REASONS = {
  SESSION_REWIND_REJECTED: '原因：命令行拒绝了这次回退（要丢弃的部分含有这一轮之外的内容，例如回合中途并入的消息）。',
  SESSION_REWIND_BEFORE_COMPACT: '原因：这条消息在最近一次压缩之前，命令行只能从压缩之后续接。',
  SESSION_REWIND_UNSUPPORTED: '原因：当前命令行版本不支持原生回退，请升级到 2.1.318 或更新的版本。',
  SESSION_REWIND_UNCONFIRMED: '原因：命令行没有确认这次回退，请稍后再试。',
  SESSION_REWIND_MISMATCH: '原因：命令行与桌面客户端对当前对话的判断不一致，请重新打开这个会话后再试。',
  SESSION_VIEW_STALE: '原因：会话里有页面还没显示的新内容，请重新打开这个会话后再回退。',
  SESSION_MESSAGE_STARTED_UNPERSISTED: '原因：命令行已开始处理这条消息，但会话记录中尚未落盘。请稍等几秒或刷新会话后再试。',
};
await t('6a 六个新代码各有专门原因句,不夹后端原文与 detail', () => {
  for (const [code, want] of Object.entries(R217_REASONS)) {
    const out = trimFailureReason(failed(code, '后端原文', { stage: 'preview', detail: 'Resume rejected by --resume-drops-turn: x' }));
    assert.equal(out, want, code);
  }
});
await t('6b 其余代码(如 SESSION_ANCHOR_AMBIGUOUS)仍按「原文 + 代码括注」写', () => {
  assert.equal(trimFailureReason(failed('SESSION_ANCHOR_AMBIGUOUS', '会话里有多条记录用了这个编号,为免截错没有裁剪')),
    '原因：会话里有多条记录用了这个编号,为免截错没有裁剪（代码 SESSION_ANCHOR_AMBIGUOUS）。');
});
// r228 T8:回到检查点的提示不再带快照编号(接口 3.1.4),文案常量在 historyOps.js。失败句前缀改为 CHECKPOINT_PREVIEW_FAILED 接原因句:
// 「confirmDialog(`没有回到 checkpoint ${sha…}…」两处 → 「confirmDialog(`${CHECKPOINT_PREVIEW_FAILED}${trimFailureReason(」两处(定位不到消息编号、
// 对话预览失败;原来没有锚点时走只还原文件的旧分支,现在直接提示);提交失败按文件是否已还原分两句(三元,另查)。压缩之前由准备对话
// 返回 'before-compact',有备份时仍问「只还原文件」;只还原文件成功句改用 CHECKPOINT_BEFORE_COMPACT_RESTORED(接口原文,末尾带句号)。
await t('6c 回到检查点:预览与提交失败都弹「没有回到检查点…」接原因句;压缩之前改为确认「只还原文件」;只还原文件的结果文案', async () => {
  const { CHECKPOINT_BEFORE_COMPACT_CONFIRM, CHECKPOINT_PREVIEW_FAILED, CHECKPOINT_BEFORE_COMPACT_RESTORED } = await import('../../client/src/utils/historyOps.js');
  assert.equal(CHECKPOINT_BEFORE_COMPACT_CONFIRM, '这条检查点在最近一次压缩之前，对话不能回退。只还原文件吗？');
  assert.equal(CHECKPOINT_PREVIEW_FAILED, '没有回到检查点：会话回退没有完成，文件与对话都保持原样。');
  assert.equal(CHECKPOINT_BEFORE_COMPACT_RESTORED, '已回到检查点：文件已还原，对话保持原样（这条检查点在最近一次压缩之前）。');
  const A2 = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  const CP = A2.slice(A2.indexOf('const restoreCheckpoint = useCallback'), A2.indexOf('// r211:手机抽屉里的时间线'));
  const FAIL = 'confirmDialog(`${CHECKPOINT_PREVIEW_FAILED}${trimFailureReason(';
  assert.equal(CP.split(FAIL).length - 1, 2, '定位不到消息编号、对话预览失败两处');
  assert.ok(CP.includes(': `${CHECKPOINT_PREVIEW_FAILED}${trimFailureReason(trimFailure)}`);'), '文件没动时提交失败同一句接原因句');
  assert.ok(CP.includes("if (pv.code === 'SESSION_REWIND_BEFORE_COMPACT') return 'before-compact';") && CP.includes("confirmDialog(CHECKPOINT_BEFORE_COMPACT_CONFIRM, { confirmText: '只还原文件', cancelText: '取消' })"));
  assert.ok(CP.includes("CHECKPOINT_BEFORE_COMPACT_RESTORED + (fr.skippedLinks > 0 ? fileRewindSkippedText(fr.skippedLinks) : '')"));
  assert.ok(!CP.includes('sha.slice('), '不再带快照编号');
});
await t('6d 回退菜单:预览失败与提交失败同一句黄字(前缀不变,接原因句)', () => {
  assert.ok(RB.includes("const pv = await previewHistoryOp(sel.sessionId, 'trim', body);\n          if (pv.ok) rbPreview = pv.preview;\n          else { trimFailed = true; trimFailure = pv; }"));
  // r228:文件结果句改由文件流程给出(rbFileNote);文件已还原而对话提交失败另有一句(接口 3.1.4),其余前缀与原因句不变。
  assert.ok(RB.includes(": ['会话记录裁剪失败，会话记录没有改动，原定的重发没有发出。', trimFailureReason(trimFailure), where, rbFileNote].filter(Boolean).join('') });"));
});

console.log(`\n[check-r205-trim-failure-reason] ${passed} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.error('  ✗ ' + f); process.exit(1); }
