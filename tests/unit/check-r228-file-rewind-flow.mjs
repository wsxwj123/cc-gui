#!/usr/bin/env node
// 单测 r228 T7:文件还原的公共流程(client/src/utils/fileRewindFlow.js 的 runFileRewindFlow,接口 3.1.2–3.1.4)。
//   请求与弹框都用替身注入,不连任何服务。覆盖:正常还原;清单为空不调真还原;409 FILE_REWIND_CHANGED 按新清单再确认一次后成功;
//   再次 409;部分还原;用户取消;没有备份;对话回退类文件失败后选「只回退对话」或取消;只还原文件的几种失败句;预演失败;
//   beforeRestore 的时机与中止;重做整轮不弹框(silent);r228 T8:beforeRestore 返回 'files' 后按只还原文件处理(回到检查点在压缩之前);
//   测试锁定后补定(3.1.3):预演回 404 MESSAGE_NOT_FOUND 按「没有单独的文件备份」处理(第 12 段);对话预览说这条消息本来就
//   不在会话记录里时 beforeRestore 返回 'absent',不调真还原(r216 P8 的修复,第 13 段,含两个调用处的源码守卫)。
// 跑法:node tests/unit/check-r228-file-rewind-flow.mjs
import assert from 'node:assert/strict';
import { runFileRewindFlow } from '../../client/src/utils/fileRewindFlow.js';

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks += 1; };
const ok = (c, m) => { assert.ok(c, m); checks += 1; };

const NOTE = '命令行（Bash）和子代理改动的文件不会还原。';
const RUNNING = '当前回合还在进行，确认后会先停止它。';
const REASON = '这一轮没有文件备份（开启原生快照之前的回合、超出命令行保留的最近 100 轮、备份已被清理，或设置里关闭了文件备份）';
const RESTORED_NOTE = '工作区文件已还原到这条消息发送前的状态。';
const UNTOUCHED = '工作区文件未改动。';
const CWD = '/w/p';
const A = `${CWD}/a.js`;
const B = `${CWD}/b.js`;
const C = '/outside/c.txt';
const SID = '11111111-2222-4333-8444-555555555555';
const MID = '66666666-7777-4888-9999-aaaaaaaaaaaa';

// 替身:responses 依次作为每次请求的应答({ status, body } 或 'throw');answers 依次作为每次确认框的选择。
function harness({ responses, answers = [], before = true, running = false } = {}) {
  const log = { calls: [], confirms: [], alerts: [], notices: [], before: 0 };
  const api = {
    async rewindFiles(sessionId, body) {
      log.calls.push({ sessionId, body });
      const r = responses[log.calls.length - 1];
      if (r === undefined) throw new Error(`多出的请求 #${log.calls.length}`);
      if (r === 'throw') throw new TypeError('Failed to fetch');
      return r;
    },
  };
  const ui = {
    confirm: async (message, opts) => { log.confirms.push({ message, ...opts }); return answers.length ? answers.shift() : true; },
    alert: async (message) => { log.alerts.push(message); },
    notify: (text) => { log.notices.push(text); },
  };
  const beforeRestore = async () => { log.before += 1; return before; };
  return { log, args: { sessionId: SID, projectHash: 'ph-1', messageUuid: MID, cwd: CWD, api, ui, beforeRestore, running } };
}
const preview = (files, extra = {}) => ({ status: 200, body: { ok: true, canRewind: true, files, previewHash: 'h1', ...extra } });
const restored = (files, skippedLinks = 0) => ({ status: 200, body: { ok: true, restored: true, files, skippedLinks } });
const changed = (files, previewHash = 'h2') => ({ status: 409, body: { ok: false, code: 'FILE_REWIND_CHANGED', error: '要还原的文件在确认之后有变化，请重新确认', files, previewHash } });

// ── 1 正常还原 ─────────────────────────────────────────────────────────────────────────
{
  const { log, args } = harness({ responses: [preview([A, B, C]), restored([A, B, C])] });
  const r = await runFileRewindFlow({ ...args, kind: 'files' });
  eq([r.outcome, r.proceed, r.fileNote], ['restored', false, ''], '只还原文件:还原成功,不往下回退对话');
  eq(log.calls.map((c) => c.body), [
    { projectHash: 'ph-1', messageUuid: MID, dryRun: true },
    { projectHash: 'ph-1', messageUuid: MID, dryRun: false, expectedHash: 'h1' },
  ], '先预演,再带确认时清单的 previewHash 真还原');
  ok(log.calls.every((c) => c.sessionId === SID), '请求用开始时记下的会话编号');
  eq(log.confirms.length, 1, '确认一次');
  eq(log.confirms[0].message.split('\n'), ['只还原文件？对话保持原样。', '会被还原的文件（3 个）：', '· a.js', '· b.js', '以下文件在工作区外：', `· ${C}`, NOTE], '确认框文字');
  eq([log.confirms[0].danger, log.confirms[0].confirmText, log.confirms[0].cancelText], [true, '还原', '取消'], '危险样式与按钮');
  eq(log.before, 1, '确认之后、真还原之前调 beforeRestore');
  eq(log.notices, ['已把 3 个文件还原到这条消息发送前的状态。'], '结果句');
}
{
  const { log, args } = harness({ responses: [preview([A, B]), restored([A, B], 1)] });
  const r = await runFileRewindFlow({ ...args, kind: 'files' });
  eq([r.outcome, r.skippedLinks], ['restored', 1], '跳过的链接数');
  eq(log.notices, ['已把 1 个文件还原到这条消息发送前的状态。另有 1 个文件是链接或所在目录已变，没有还原。'], 'N = 清单数减 skippedLinks,句末接跳过句');
}
for (const kind of ['both', 'edit', 'checkpoint']) {
  const { log, args } = harness({ responses: [preview([A]), restored([A])] });
  const r = await runFileRewindFlow({ ...args, kind, label: '提问' });
  eq([r.outcome, r.proceed, r.fileNote], ['restored', true, RESTORED_NOTE], `${kind}:还原成功 → 往下回退对话,结束提示接已还原句`);
  eq(log.notices, [], `${kind}:文件这一步不单独提示`);
}
{
  const { args } = harness({ responses: [preview([A, B]), restored([A, B], 2)] });
  const r = await runFileRewindFlow({ ...args, kind: 'both' });
  eq(r.fileNote, `${RESTORED_NOTE}另有 2 个文件是链接或所在目录已变，没有还原。`, '对话回退类的文件结果句也带跳过句');
}

// ── 2 清单为空:照样确认,不调真还原 ─────────────────────────────────────────────────────
{
  const { log, args } = harness({ responses: [preview([])] });
  const r = await runFileRewindFlow({ ...args, kind: 'files' });
  eq([r.outcome, log.calls.length, log.before], ['empty', 1, 0], '只还原文件:清单为空 → 不调真还原,不调 beforeRestore');
  ok(log.confirms[0].message.includes('这条消息之后没有需要还原的文件。'), '确认框写明没有需要还原的文件');
  eq(log.notices, ['没有需要还原的文件，工作区未改动。'], '结果句');
}
{
  const { log, args } = harness({ responses: [preview([])] });
  const r = await runFileRewindFlow({ ...args, kind: 'both' });
  eq([r.outcome, r.proceed, r.fileNote, log.calls.length, log.before, log.notices.length], ['empty', true, UNTOUCHED, 1, 0, 0], '回退消息和文件:清单为空 → 照常回退对话,文件句为未改动');
}
{
  const { args } = harness({ responses: [preview([A]), { status: 200, body: { ok: true, restored: false, files: [] } }] });
  const r = await runFileRewindFlow({ ...args, kind: 'files' });
  eq(r.outcome, 'empty', '真还原回 restored:false 按清单为空处理');
}

// ── 3 409 FILE_REWIND_CHANGED:按新清单再确认一次 ─────────────────────────────────────────
{
  const { log, args } = harness({ responses: [preview([A]), changed([A, C]), restored([A, C])], running: () => true });
  const r = await runFileRewindFlow({ ...args, kind: 'both' });
  eq([r.outcome, r.proceed, r.files], ['restored', true, [A, C]], '再确认后用新清单还原成功');
  eq(log.calls[2].body.expectedHash, 'h2', '再提交用新的 previewHash');
  eq(log.confirms.length, 2, '共确认两次');
  eq(log.confirms[1].message.split('\n'), ['要还原的文件在确认之后有变化，按新的清单还原吗？', '会被还原的文件（2 个）：', '· a.js', '以下文件在工作区外：', `· ${C}`, NOTE], '再确认的文字(不带回合在跑行)');
  eq([log.confirms[1].confirmText, log.confirms[1].cancelText], ['还原', '不还原文件'], '再确认的按钮');
  ok(log.confirms[0].message.endsWith(RUNNING), '第一次确认时回合在跑 → 加那一行');
  eq(log.before, 1, 'beforeRestore 只调一次');
}
{
  // 再次 409
  const files = harness({ responses: [preview([A]), changed([B]), changed([C], 'h3')] });
  const r1 = await runFileRewindFlow({ ...files.args, kind: 'files' });
  eq([r1.outcome, files.log.calls.length], ['failed', 3], '只还原文件:再次 409 → 不再问');
  eq(files.log.notices, ['要还原的文件仍在变化，这次没有还原文件。'], '只还原文件:仍在变化的提示');
  const conv = harness({ responses: [preview([A]), changed([B]), changed([C], 'h3')] });
  const r2 = await runFileRewindFlow({ ...conv.args, kind: 'edit' });
  eq([r2.outcome, r2.proceed, r2.fileNote, conv.log.notices.length], ['conversation-only', true, UNTOUCHED, 0], '编辑后重发:再次 409 → 文件记为未动,照常只回退对话');
}
{
  // 选「不还原文件」
  const files = harness({ responses: [preview([A]), changed([B])], answers: [true, false] });
  const r1 = await runFileRewindFlow({ ...files.args, kind: 'files' });
  eq([r1.outcome, files.log.calls.length, files.log.notices], ['failed', 2, ['要还原的文件仍在变化，这次没有还原文件。']], '只还原文件:选不还原文件');
  const conv = harness({ responses: [preview([A]), changed([B])], answers: [true, false] });
  const r2 = await runFileRewindFlow({ ...conv.args, kind: 'both' });
  eq([r2.outcome, r2.proceed, r2.fileNote], ['conversation-only', true, UNTOUCHED], '回退消息和文件:选不还原文件 → 只回退对话');
}

// ── 4 部分还原(500 partial:true)──────────────────────────────────────────────────────
{
  const bad = { status: 500, body: { ok: false, code: 'FILE_REWIND_FAILED', error: '文件还原没有完成：超时', partial: true } };
  const files = harness({ responses: [preview([A]), bad] });
  const r1 = await runFileRewindFlow({ ...files.args, kind: 'files' });
  eq([r1.outcome, files.log.notices], ['partial', ['文件还原过程出错，工作区可能已部分还原，请检查改动。']], '只还原文件:部分还原');
  const conv = harness({ responses: [preview([A]), bad] });
  const r2 = await runFileRewindFlow({ ...conv.args, kind: 'both' });
  eq([r2.outcome, r2.proceed, conv.log.notices, conv.log.confirms.length], ['partial', false, ['文件还原过程出错，工作区可能已部分还原，请检查改动。对话没有回退。'], 1], '回退消息和文件:部分还原 → 不回退对话,不再问');
}

// ── 5 用户取消 ─────────────────────────────────────────────────────────────────────────
for (const kind of ['both', 'edit', 'files', 'checkpoint']) {
  const { log, args } = harness({ responses: [preview([A])], answers: [false] });
  const r = await runFileRewindFlow({ ...args, kind });
  eq([r.outcome, r.proceed, log.calls.length, log.before, log.notices.length], ['cancelled', false, 1, 0, 0], `${kind}:取消 → 什么都不做`);
}

// ── 6 没有备份(canRewind:false)────────────────────────────────────────────────────────
{
  const missing = { status: 200, body: { ok: true, canRewind: false, code: 'FILE_CHECKPOINT_MISSING', error: '这一轮没有文件备份' } };
  const files = harness({ responses: [missing] });
  const r1 = await runFileRewindFlow({ ...files.args, kind: 'files' });
  eq([r1.outcome, r1.proceed, files.log.alerts, files.log.confirms.length, files.log.calls.length], ['missing', false, [`${REASON}，无法还原文件。`], 0, 1], '只还原文件:提示框,不做改动');
  const yes = harness({ responses: [missing], running: true });
  const r2 = await runFileRewindFlow({ ...yes.args, kind: 'both' });
  eq([r2.outcome, r2.proceed, r2.fileNote, yes.log.calls.length], ['missing', true, UNTOUCHED, 1], '回退消息和文件:选只回退对话 → 照常回退对话,文件句未改动');
  eq(yes.log.confirms[0].message.split('\n'), [`${REASON}，只能回退对话，工作区文件不会改动。`, RUNNING], '没有备份的确认框文字(回合在跑)');
  eq([yes.log.confirms[0].confirmText, yes.log.confirms[0].cancelText], ['只回退对话', '取消'], '没有备份的按钮');
  const no = harness({ responses: [missing], answers: [false] });
  eq((await runFileRewindFlow({ ...no.args, kind: 'edit' })).outcome, 'cancelled', '编辑后重发:没有备份时取消');
}

// ── 7 对话回退类文件失败 → 「仍要只回退对话吗？」;只还原文件的失败句 ────────────────────────────────
{
  const running409 = { status: 409, body: { ok: false, code: 'SESSION_RUNNING', error: '会话正在回复，请先停止' } };
  const busy503 = { status: 503, body: { ok: false, code: 'SESSION_OP_BUSY', error: '这个会话有别的操作在进行，请稍后再试' } };
  const go = harness({ responses: [preview([A]), running409] });
  const r1 = await runFileRewindFlow({ ...go.args, kind: 'both' });
  eq([r1.outcome, r1.proceed, r1.fileNote, r1.code], ['conversation-only', true, UNTOUCHED, 'SESSION_RUNNING'], '选只回退对话 → 照常回退对话,文件句未改动');
  eq(go.log.confirms[1].message, '文件没有还原：会话正在回复，请先停止。仍要只回退对话吗？', '失败后的确认框文字');
  eq([go.log.confirms[1].confirmText, go.log.confirms[1].cancelText], ['只回退对话', '取消'], '失败后的按钮');
  const stop = harness({ responses: [preview([A]), busy503], answers: [true, false] });
  const r2 = await runFileRewindFlow({ ...stop.args, kind: 'checkpoint' });
  eq([r2.outcome, r2.proceed], ['cancelled', false], '选取消 → 什么都不回退');
  eq(stop.log.confirms[1].message, '文件没有还原：这个会话有别的操作在进行，请稍后再试。仍要只回退对话吗？', '503 也问');
  const end = harness({ responses: [preview([A]), { status: 500, body: { ok: false, code: 'FILE_REWIND_FAILED', error: '文件还原没有完成：执行者退出。', partial: false } }] });
  await runFileRewindFlow({ ...end.args, kind: 'both' });
  eq(end.log.confirms[1].message, '文件没有还原：文件还原没有完成：执行者退出。仍要只回退对话吗？', 'error 句末的句号不重复');
  const f1 = harness({ responses: [preview([A]), running409] });
  eq((await runFileRewindFlow({ ...f1.args, kind: 'files' })).outcome, 'failed', '只还原文件:409 SESSION_RUNNING');
  eq(f1.log.notices, ['会话正在回复，文件没有还原。'], '只还原文件:会话正在回复');
  const f2 = harness({ responses: [preview([A]), busy503] });
  await runFileRewindFlow({ ...f2.args, kind: 'files' });
  eq(f2.log.notices, ['文件没有还原：这个会话有别的操作在进行，请稍后再试'], '只还原文件:其余失败带 error 原文');
  const f3 = harness({ responses: [preview([A]), 'throw'] });
  await runFileRewindFlow({ ...f3.args, kind: 'files' });
  eq(f3.log.notices, ['文件没有还原：请求没有发出去'], '只还原文件:请求没发出去');
}

// ── 8 预演失败:提示「没有还原：<error>」,什么都不做 ──────────────────────────────────────────
{
  // 测试锁定后补定(3.1.3):404 MESSAGE_NOT_FOUND 在回退消息和文件、编辑后重发、只还原文件三个入口改按「没有单独的文件备份」处理
  // (见第 12 段);回到检查点不在其中,仍按预演失败 —— 这一条原来用 kind 'both',改为 'checkpoint',断言内容不变。
  const p1 = harness({ responses: [{ status: 404, body: { ok: false, code: 'MESSAGE_NOT_FOUND', error: '这条消息不在当前对话里，或不是用户提问' } }] });
  const r1 = await runFileRewindFlow({ ...p1.args, kind: 'checkpoint' });
  eq([r1.outcome, r1.proceed, r1.code, p1.log.alerts, p1.log.confirms.length, p1.log.before], ['preview-failed', false, 'MESSAGE_NOT_FOUND', ['没有还原：这条消息不在当前对话里，或不是用户提问'], 0, 0], '非 200');
  const p0 = harness({ responses: [{ status: 404, body: { ok: false, code: 'SESSION_NOT_FOUND', error: '会话不存在' } }] });
  const r0 = await runFileRewindFlow({ ...p0.args, kind: 'both' });
  eq([r0.outcome, r0.proceed, r0.code, p0.log.alerts, p0.log.confirms.length], ['preview-failed', false, 'SESSION_NOT_FOUND', ['没有还原：会话不存在'], 0], '回退消息和文件:其余 404(会话不存在)仍是预演失败');
  const p2 = harness({ responses: ['throw'] });
  eq((await runFileRewindFlow({ ...p2.args, kind: 'files' })).outcome, 'preview-failed', '请求抛错');
  eq(p2.log.alerts, ['没有还原：请求没有发出去'], '请求抛错的提示');
  const p3 = harness({ responses: [{ status: 502, body: {} }] });
  await runFileRewindFlow({ ...p3.args, kind: 'files' });
  eq(p3.log.alerts, ['没有还原：请求失败（HTTP 502）'], '没有 error 时写 HTTP 状态');
}

// ── 9 beforeRestore 返回 false → 中止,文件不动 ───────────────────────────────────────────
{
  const { log, args } = harness({ responses: [preview([A])], before: false });
  const r = await runFileRewindFlow({ ...args, kind: 'both' });
  eq([r.outcome, r.proceed, log.calls.length, log.notices.length], ['aborted', false, 1, 0], '准备失败(对话预览失败)→ 不调真还原,由调用方提示');
}

// ── 10 重做整轮(silent):不弹确认框,照样还原 ───────────────────────────────────────────────
{
  const { log, args } = harness({ responses: [preview([A]), restored([A])], answers: [false, false] });
  const r = await runFileRewindFlow({ ...args, kind: 'both', silent: true });
  eq([r.outcome, r.proceed, log.confirms.length, log.before], ['restored', true, 0, 1], 'silent:不弹框,按确认处理');
  const m = harness({ responses: [{ status: 200, body: { ok: true, canRewind: false, code: 'FILE_CHECKPOINT_MISSING' } }] });
  const r2 = await runFileRewindFlow({ ...m.args, kind: 'both', silent: true });
  eq([r2.outcome, r2.proceed, m.log.confirms.length], ['missing', true, 0], 'silent:没有备份 → 直接只回退对话');
}

// ── 11 r228 T8:beforeRestore 返回 'files' → 照常真还原,从这里起按只还原文件处理(回到检查点在最近一次压缩之前、选了只还原文件)──
{
  // 成功:用确认时清单的 previewHash 真还原;不往下回退对话;结果句按只还原文件
  const { log, args } = harness({ responses: [preview([A, B]), restored([A, B])], before: 'files' });
  const r = await runFileRewindFlow({ ...args, kind: 'checkpoint', label: '提问' });
  eq([r.outcome, r.proceed, r.fileNote, log.before], ['restored', false, '', 1], "'files':还原成功,不往下回退对话");
  eq(log.calls.map((c) => c.body.dryRun === false && c.body.expectedHash), [false, 'h1'], '只预演一次,用确认时清单的 previewHash 真还原');
  eq(log.confirms[0].message.split('\n')[0], '回到这条消息发送前？', '确认框仍是回到检查点的框(切换发生在确认之后)');
  eq(log.notices, ['已把 2 个文件还原到这条消息发送前的状态。'], '结果句按只还原文件');
}
{
  // 真还原的其余失败:不问「仍要只回退对话吗」,直接给只还原文件的失败句
  const { log, args } = harness({ responses: [preview([A]), { status: 409, body: { ok: false, code: 'SESSION_IN_USE', error: '这个会话正被另一个命令行进程使用，请先结束它' } }], before: 'files' });
  const r = await runFileRewindFlow({ ...args, kind: 'checkpoint' });
  eq([r.outcome, r.proceed, log.confirms.length], ['failed', false, 1], "'files':失败不再问只回退对话");
  eq(log.notices, ['文件没有还原：这个会话正被另一个命令行进程使用，请先结束它'], '失败句按只还原文件');
}
{
  // 409 FILE_REWIND_CHANGED 照常按新清单再确认一次;选「不还原文件」→ 只还原文件的「仍在变化」句
  const { log, args } = harness({ responses: [preview([A]), changed([A, B])], answers: [true, false], before: 'files' });
  const r = await runFileRewindFlow({ ...args, kind: 'checkpoint' });
  eq([r.outcome, r.proceed, log.confirms.length], ['failed', false, 2], "'files':409 照常再确认,选不还原 → failed");
  eq(log.confirms[1].message.split('\n')[0], '要还原的文件在确认之后有变化，按新的清单还原吗？', '再确认的框');
  eq(log.notices, ['要还原的文件仍在变化，这次没有还原文件。'], '只还原文件的仍在变化句');
}
{
  // 部分还原:只还原文件的句子(不带「对话没有回退」)
  const { log, args } = harness({ responses: [preview([A]), { status: 500, body: { ok: false, code: 'FILE_REWIND_FAILED', error: '文件还原没有完成：超时', partial: true } }], before: 'files' });
  const r = await runFileRewindFlow({ ...args, kind: 'checkpoint' });
  eq([r.outcome, log.notices], ['partial', ['文件还原过程出错，工作区可能已部分还原，请检查改动。']], "'files':部分还原的句子");
}
{
  // 返回 true 时对话回退类照旧(不受这次扩展影响)
  const { log, args } = harness({ responses: [preview([A]), restored([A])], before: true });
  const r = await runFileRewindFlow({ ...args, kind: 'checkpoint' });
  eq([r.outcome, r.proceed, r.fileNote, log.notices.length], ['restored', true, RESTORED_NOTE, 0], 'true:照常往下回退对话,文件结果句给调用方');
}

// ── 12 测试锁定后补定(3.1.3):预演回 404 MESSAGE_NOT_FOUND —— 这条消息没有单独的文件备份(回合进行中并入,或还没写进会话记录)──
{
  const NO_OWN = '这条消息没有单独的文件备份（回合进行中并入，或还没写进会话记录）';
  const notFound = { status: 404, body: { ok: false, code: 'MESSAGE_NOT_FOUND', error: '这条消息不在当前对话里，或不是用户提问' } };
  // 回退消息和文件(回合在跑):弹确认框,选「只回退对话」→ 照常回退对话,文件结果句为未改动;不调真还原、不调 beforeRestore
  const both = harness({ responses: [notFound], running: () => true });
  const r1 = await runFileRewindFlow({ ...both.args, kind: 'both' });
  eq([r1.outcome, r1.proceed, r1.fileNote, r1.code], ['missing', true, UNTOUCHED, 'MESSAGE_NOT_FOUND'], '回退消息和文件:只回退对话,文件未改动');
  eq([both.log.calls.length, both.log.before, both.log.alerts.length, both.log.notices.length], [1, 0, 0, 0], '只预演一次,不真还原,不提示「没有还原」');
  eq(both.log.confirms[0].message.split('\n'), [`${NO_OWN}，只能回退对话，工作区文件不会改动。`, RUNNING], '确认框:原因句 + 只能回退对话,回合在跑时加那一行');
  eq([both.log.confirms[0].danger, both.log.confirms[0].confirmText, both.log.confirms[0].cancelText], [true, '只回退对话', '取消'], '危险样式与按钮');
  // 编辑后重发(不在跑):只有原因句一行;取消 → 什么都不做
  const edit = harness({ responses: [notFound], answers: [false] });
  const r2 = await runFileRewindFlow({ ...edit.args, kind: 'edit' });
  eq([r2.outcome, r2.proceed, r2.fileNote, edit.log.calls.length, edit.log.before], ['cancelled', false, '', 1, 0], '编辑后重发:取消 → 不回退、不还原');
  eq(edit.log.confirms[0].message, `${NO_OWN}，只能回退对话，工作区文件不会改动。`, '不在跑时只有原因句一行');
  // 只还原文件:提示框,不做任何改动
  const files = harness({ responses: [notFound] });
  const r3 = await runFileRewindFlow({ ...files.args, kind: 'files' });
  eq([r3.outcome, r3.proceed, r3.code, files.log.alerts, files.log.confirms.length, files.log.calls.length, files.log.before], ['missing', false, 'MESSAGE_NOT_FOUND', [`${NO_OWN}，无法还原文件。`], 0, 1, 0], '只还原文件:提示无法还原文件');
  // 重做整轮(silent):照它原来的「预演失败只回退对话」处理,不弹确认框
  const soft = harness({ responses: [notFound] });
  const r4 = await runFileRewindFlow({ ...soft.args, kind: 'both', silent: true });
  eq([r4.outcome, r4.proceed, soft.log.confirms.length, soft.log.calls.length], ['preview-failed', false, 0, 1], 'silent:仍按预演失败,不弹确认框');
  // 只认 404 + MESSAGE_NOT_FOUND:别的状态码带同一个代码仍是预演失败
  const odd = harness({ responses: [{ status: 500, body: { ok: false, code: 'MESSAGE_NOT_FOUND', error: '出错了' } }] });
  eq((await runFileRewindFlow({ ...odd.args, kind: 'both' })).outcome, 'preview-failed', '500 + MESSAGE_NOT_FOUND 不算这一条');
}

// ── 13 beforeRestore 返回 'absent'(对话预览说这条消息本来就不在会话记录里)→ 不调真还原,按没有单独的文件备份只回退对话 ──
// r216 P8 的根因:「本来就不在」的预览不校验、提交时才按交付账本定能否回退;先还原文件再提交时,提交失败会留下「文件已还原、对话没回退」。
for (const kind of ['both', 'edit', 'checkpoint']) {
  const { log, args } = harness({ responses: [preview([A, B])], before: 'absent' });
  const r = await runFileRewindFlow({ ...args, kind, label: '提问' });
  eq([r.outcome, r.proceed, r.fileNote, r.code], ['missing', true, UNTOUCHED, 'MESSAGE_NOT_FOUND'], `${kind}:'absent' → 只回退对话,文件结果句为未改动`);
  eq([log.calls.length, log.before, log.confirms.length, log.notices.length, log.alerts.length], [1, 1, 1, 0, 0], `${kind}:只预演一次,不真还原,不另外提示`);
}
{
  const { previewTargetAbsent } = await import('../../client/src/utils/historyOps.js');
  eq([
    previewTargetAbsent({ report: { target: 'absent', absent: true } }), previewTargetAbsent({ report: { target: 'turn' } }),
    previewTargetAbsent({ report: { target: 'first' } }), previewTargetAbsent(null), previewTargetAbsent({}),
  ], [true, false, false, false, false], 'previewTargetAbsent 只认 report.target 为 absent');
  // 两个调用处(回退菜单 handleRollback、回到检查点 restoreCheckpoint)把预览的「本来就不在」交给流程
  const { readFileSync } = await import('node:fs');
  const APP = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
  const RB = APP.slice(APP.indexOf('const handleRollback = useCallback'), APP.indexOf('const restoreCheckpoint = useCallback'));
  const stopMatch = RB.match(/await stopTurnForRollback\(\{\s*pid: startPid,\s*ownerKey: rbKey,\s*sessionId: sel\?\.sessionId,\s*withdrawUuids: rbWithdrawUuids,\s*cancelQueued: cancelQueuedFor\(rbPreview\),\s*\}\);/);
  const iStop = stopMatch ? stopMatch.index : -1;
  const iAbsent = RB.indexOf("if (!trimFailed && previewTargetAbsent(rbPreview)) return 'absent';");
  const iEnd = RB.indexOf('return !trimFailed;\n    };');
  ok(iStop > 0 && iStop < iAbsent && iAbsent < iEnd, `handleRollback:预览通过、停回合分支之后,本来就不在 → 'absent'(${iStop} / ${iAbsent} / ${iEnd})`);
  ok(RB.includes('beforeRestore: prepareConversation, silent: softFiles,'), 'handleRollback:prepareConversation 仍是文件流程的 beforeRestore');
  const CP = APP.slice(APP.indexOf('const restoreCheckpoint = useCallback'), APP.indexOf('// r211:手机抽屉里的时间线'));
  const iFail = CP.indexOf("return 'failed';");
  const iKeep = CP.indexOf('cpPreview = pv.preview;');
  const iStop2 = CP.indexOf('if (paneStillOn(rbKey)) await stopTurnForRollback({ pid: runningPidHere(),');
  ok(iFail > 0 && iFail < iKeep && iKeep < iStop2, `restoreCheckpoint:预览通过后记下应答(${iFail} / ${iKeep} / ${iStop2})`);
  ok(CP.includes("if (st === 'ok') return previewTargetAbsent(cpPreview) ? 'absent' : true;"), "restoreCheckpoint:准备好且本来就不在 → 'absent'");
}

console.log(`✓ check-r228-file-rewind-flow:${checks} 项断言全部通过`);
