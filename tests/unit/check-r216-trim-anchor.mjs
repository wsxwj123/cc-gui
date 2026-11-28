#!/usr/bin/env node
// 单测 r216 T1:共用件 server/utils/message-anchor.js 与裁剪(session-history.js 的 OPS.trim + 提交阶段)。
//   纯函数:附带前缀(接口 3.0 的 9 个示例 + 前缀里的标题记录接回)、编号重复 409、「本来就不在」成立 / 四种不成立、
//           isMeta 行与纯 tool_result 行不算提问行、两种新 400、参数键序、fromTimestamp 照旧;消息对象构造与撤回登记。
//   提交阶段(路由挂在 127.0.0.1 的临时端口上,HOME 指到系统临时目录):「本来就不在」时文件哈希不变、不写备份、撤回已登记;
//           落定前文件变了 → 409 SESSION_CHANGED 且不登记;fromTimestamp 与按编号找到的提交照旧写备份。
//   常驻进程在关闭时追加了这条消息:单测里起不了真进程,用纯函数组合(纯追加可吸收 + 按新内容重算改判为截断)加源码顺序守卫锁住。
// 跑法:node tests/unit/check-r216-trim-anchor.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cgui-r216-t1-'));
const home = path.join(tmpRoot, 'home');
const PROJECT = 'r216-t1-proj';
const projDir = path.join(home, '.claude', 'projects', PROJECT);
fs.mkdirSync(projDir, { recursive: true });
fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;

// stat 钩子:「落定前文件变了」用例在提交阶段第 N 次 stat 会话文件之前追加一行。不设钩子时原样透传。
const realStat = fs.promises.stat;
let statHook = null;
fs.promises.stat = async function hookedStat(p, ...rest) {
  if (statHook) await statHook(String(p));
  return realStat.call(this, p, ...rest);
};
syncBuiltinESMExports();

const anchor = await import('../../server/utils/message-anchor.js');
const hist = await import('../../server/routes/session-history.js');
const express = (await import('express')).default;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e}`); }
}

const SID = 'a2160000-0000-4000-8000-0000000000aa';
const rid = () => crypto.randomUUID();
const J = (o) => JSON.stringify(o);
const toRaw = (recs) => `${recs.map((r) => (typeof r === 'string' ? r : J(r))).join('\n')}\n`;
const R = {
  enq: () => ({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-27T10:00:01.000Z', sessionId: SID, content: 'q' }),
  deq: () => ({ type: 'queue-operation', operation: 'dequeue', timestamp: '2026-11-27T10:00:01.000Z', sessionId: SID }),
  noUuid: (type) => ({ type, sessionId: SID }),
  att: (kind) => ({ type: 'attachment', uuid: rid(), attachment: { type: kind }, sessionId: SID }),
  asst: (uuid = rid(), ts = '2026-11-27T10:00:02.000Z') => ({ type: 'assistant', uuid, timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: '回复' }] }, sessionId: SID }),
  meta: () => ({ type: 'user', uuid: rid(), isMeta: true, message: { role: 'user', content: '<command-name>/context</command-name>' }, sessionId: SID }),
  boundary: () => ({ type: 'system', subtype: 'compact_boundary', uuid: rid(), sessionId: SID }),
  summary: () => ({ type: 'user', uuid: rid(), isCompactSummary: true, message: { role: 'user', content: '摘要' }, sessionId: SID }),
  user: (uuid = rid(), content = '问题', ts = '2026-11-27T10:00:01.000Z') => ({ type: 'user', uuid, timestamp: ts, message: { role: 'user', content }, sessionId: SID }),
  toolResult: () => ({ type: 'user', uuid: rid(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }, sessionId: SID }),
  title: (t) => ({ type: 'custom-title', customTitle: t, sessionId: SID }),
};

console.log('纯函数:附带前缀与锚点');

await check('接口 3.0 的 9 个示例:截断起点、新内容、report、affectedRange 逐项相符', () => {
  const EX = [
    ['enqueue,dequeue,user', (A) => [R.enq(), R.deq(), R.user(A)], 0],
    ['@文件 的 tools-used', (A) => [R.enq(), R.deq(), R.noUuid('tools-used'), R.user(A)], 0],
    ['内置命令的 isMeta 说明', (A) => [R.asst(), R.enq(), R.deq(), R.meta(), R.user(A)], 1],
    ['/goal 的 goal_status', (A) => [R.enq(), R.deq(), R.att('goal_status'), R.user(A)], 0],
    ['/compact', (A) => [R.enq(), R.deq(), R.boundary(), R.summary(), R.meta(), R.user(A)], 0],
    ['SessionStart hook', (A) => [R.enq(), R.deq(), R.att('hook_success'), R.att('hook_additional_context'), R.user(A)], 0],
    ['上一轮末尾的 last-prompt、atis-latch 保留', (A) => [R.asst(), R.noUuid('last-prompt'), R.noUuid('atis-latch'), R.enq(), R.deq(), R.user(A)], 3],
    ['回合进行中送达:只截出队记录', (A) => [R.enq(), R.asst(), R.att('queued_command'), R.noUuid('last-prompt'), R.noUuid('atis-latch'), R.deq(), R.user(A)], 5],
    ['没有排队记录:从锚点截', (A) => [R.asst(), R.meta(), R.user(A)], 2],
  ];
  for (const [name, seq, sIn] of EX) {
    const A = rid();
    const pre = [{ type: 'summary', summary: 's', leafUuid: 'x' }, R.user(rid(), '之前的问题'), R.asst()];
    const titleLine = R.title('甲');
    const recs = [...pre, ...seq(A), R.asst(), titleLine];
    const raw = toRaw(recs);
    const S = pre.length + sIn;
    const total = raw.split('\n').length;
    const r = hist.applyHistoryOp('trim', raw, { uuid: A });
    assert.equal(r.ok, true, `${name}:应成功`);
    assert.equal(r.newContent, `${recs.slice(0, S).map(J).join('\n')}\n${J(titleLine)}\n`, `${name}:新内容`);
    assert.equal(r.changed, true, `${name}:changed`);
    assert.equal(J(r.report), J({ op: 'trim', anchor: { kind: 'uuid', uuid: A }, removedFromLine: S, removedRecords: total - S, keptRecords: S }), `${name}:report`);
    assert.equal(J(r.affectedRange), J({ kind: 'lines', fromLine: S, toLine: total }), `${name}:affectedRange`);
  }
});

await check('前缀里的标题记录随前缀截掉后接回末尾;空行跳过、解析不了的行即停', () => {
  const A = rid();
  const t = R.title('前缀里的名字');
  const recs = [R.user(rid(), '一'), R.asst(), R.enq(), '', J(t), R.deq(), R.user(A), R.asst()];
  const r = hist.applyHistoryOp('trim', toRaw(recs), { uuid: A });
  assert.equal(r.report.removedFromLine, 2, '从入队记录截(越过空行与无编号的标题记录)');
  assert.ok(r.newContent.endsWith(`${J(t)}\n`), '标题记录接回末尾');
  const bad = [R.user(rid(), '一'), R.enq(), '{这一行坏了', R.deq(), R.user(A)];
  const r2 = hist.applyHistoryOp('trim', toRaw(bad), { uuid: A });
  assert.equal(r2.report.removedFromLine, 3, '遇到解析不了的行即停,只截出队记录');
  const odd = [R.user(rid(), '一'), R.enq(), R.deq(), { type: 'system', subtype: 'informational', uuid: null }, R.user(A)];
  assert.equal(hist.applyHistoryOp('trim', toRaw(odd), { uuid: A }).report.removedFromLine, 4, 'uuid 字段为 null 的记录不算无编号,遇到即停');
});

await check('出队记录之后遇到带编号的消息自带记录即停(不越界截上一轮)', () => {
  const A = rid();
  const recs = [R.user(rid(), '一'), R.enq(), R.att('prompt_snapshot'), R.deq(), R.user(A)];
  assert.equal(hist.applyHistoryOp('trim', toRaw(recs), { uuid: A }).report.removedFromLine, 3);
  const assistantAnchor = rid();
  const recs2 = [R.user(rid(), '一'), R.att('date'), R.asst(assistantAnchor)];
  assert.equal(hist.applyHistoryOp('trim', toRaw(recs2), { uuid: assistantAnchor }).report.removedFromLine, 2, '没有排队记录时越过的附件一条也不截');
});

await check('同一编号两条 → 409 SESSION_ANCHOR_AMBIGUOUS,文案逐字', () => {
  const dup = rid();
  const r = hist.applyHistoryOp('trim', toRaw([R.user(dup, '第一次'), R.asst(), R.user(dup, '第二次')]), { uuid: dup, prevPromptUuid: 'p' });
  assert.deepEqual(r, { ok: false, status: 409, code: 'SESSION_ANCHOR_AMBIGUOUS', error: '会话里有多条记录用了这个编号,为免截错没有裁剪' });
});

console.log('纯函数:本来就不在');

await check('成立:前一条之后只有回复、isMeta 行、纯 tool_result 行、附件与无编号记录 → ok、changed:false、内容不变', () => {
  const P = rid();
  const msg = rid();
  const recs = [{ type: 'summary', summary: 's', leafUuid: 'x' }, R.user(P, '前一条'), R.asst(), R.meta(), R.toolResult(), R.att('date'), R.noUuid('last-prompt'), R.user(rid(), '   ')];
  const raw = toRaw(recs).replace(/\n$/, ''); // 不带末尾换行:newContent 应是规范化后的原文
  const total = raw.split('\n').length;
  const r = hist.applyHistoryOp('trim', raw, { uuid: msg, prevPromptUuid: P });
  assert.equal(r.ok, true);
  assert.equal(r.changed, false);
  assert.equal(r.newContent, `${raw}\n`);
  assert.equal(r.requiresNewSession, false);
  assert.equal(J(r.report), J({ op: 'trim', anchor: { kind: 'uuid', uuid: msg }, absent: true, removedFromLine: null, removedRecords: 0, keptRecords: total }));
  assert.equal(J(r.affectedRange), J({ kind: 'lines', fromLine: total, toLine: total }));
  const onlyAtt = hist.applyHistoryOp('trim', toRaw([{ type: 'summary', summary: 's' }, { ...R.att('x'), uuid: P }]), { uuid: msg, prevPromptUuid: P });
  assert.equal(onlyAtt.requiresNewSession, true, '整份记录没有真实对话行 → requiresNewSession');
});

await check('不成立的四种 → 404 SESSION_NOT_FOUND;找到锚点时证明不起作用', () => {
  const P = rid();
  const base = [R.user(P, '前一条'), R.asst()];
  const notFound = { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: '会话里找不到该锚点' };
  const msg = rid();
  assert.deepEqual(hist.applyHistoryOp('trim', toRaw(base), { uuid: msg }), notFound, '没给证明');
  assert.deepEqual(hist.applyHistoryOp('trim', toRaw(base), { uuid: msg, prevPromptUuid: 'no-such' }), notFound, '找不到前一条');
  assert.deepEqual(hist.applyHistoryOp('trim', toRaw([...base, R.user(rid(), '后面还有一条')]), { uuid: msg, prevPromptUuid: P }), notFound, '之后有提问行');
  assert.deepEqual(hist.applyHistoryOp('trim', toRaw([...base, R.enq()]), { uuid: msg, prevPromptUuid: P }), notFound, '之后只有一条入队记录');
  const arrPrompt = { ...R.user(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' }, { type: 'image', source: {} }] } };
  assert.deepEqual(hist.applyHistoryOp('trim', toRaw([...base, arrPrompt]), { uuid: msg, prevPromptUuid: P }), notFound, '含非 tool_result 块的数组算提问行');
  const found = hist.applyHistoryOp('trim', toRaw([...base, R.enq(), R.deq(), R.user(msg)]), { uuid: msg, prevPromptUuid: P });
  assert.equal(found.ok && found.report.removedFromLine, 2, '找到锚点 → 照常按附带前缀截');
});

console.log('参数校验');

await check('prevPromptUuid:格式、配对、不给、键序与预览分桶', () => {
  const ok = hist.parseHistoryParams('trim', { uuid: ' u1 ', prevPromptUuid: 'p_1-A' });
  assert.equal(J(ok), J({ ok: true, params: { uuid: 'u1', prevPromptUuid: 'p_1-A' } }));
  assert.equal(J(hist.parseHistoryParams('trim', { prevPromptUuid: 'p', uuid: 'u1' }).params), J({ uuid: 'u1', prevPromptUuid: 'p' }), '键序固定');
  assert.equal(J(hist.parseHistoryParams('trim', { uuid: 'u1', prevPromptUuid: null }).params), J({ uuid: 'u1' }), 'null 算不给');
  const fmt = 'prevPromptUuid 必须是 1 到 128 位字母、数字、_ 或 -';
  for (const bad of ['', 'bad id!', 'a'.repeat(129), 5, {}]) {
    assert.deepEqual(hist.parseHistoryParams('trim', { uuid: 'u1', prevPromptUuid: bad }), { ok: false, error: fmt }, `格式错 ${J(bad)}`);
  }
  assert.equal(hist.parseHistoryParams('trim', { uuid: 'u1', prevPromptUuid: 'a'.repeat(128) }).ok, true, '128 位可以');
  assert.deepEqual(hist.parseHistoryParams('trim', { fromTimestamp: '2026-11-27T10:00:00.000Z', prevPromptUuid: 'ok-id' }), { ok: false, error: 'prevPromptUuid 只能与 uuid 一起给' });
  assert.equal(J(hist.parseHistoryParams('trim', { fromTimestamp: '2026-11-27T18:00:00+08:00' })), J({ ok: true, params: { fromTimestamp: '2026-11-27T10:00:00.000Z' } }), 'fromTimestamp 照旧规范成 ISO');
  assert.equal(hist.anchorKindOf('trim', { uuid: 'u1', prevPromptUuid: 'p' }), 'uuid');
  assert.equal(hist.anchorKindOf('trim', { uuid: 'u1' }), 'uuid');
});

await check('fromTimestamp 锚点照旧:第一条不早于该时刻的记录(任何类型)起截,不看排队记录', () => {
  const recs = [R.user(rid(), '一', '2026-11-27T10:00:00.000Z'), R.asst(rid(), '2026-11-27T10:00:01.000Z'), R.enq(), R.deq(), R.user(rid(), '二', '2026-11-27T10:00:30.000Z')];
  const r = hist.applyHistoryOp('trim', toRaw(recs), { fromTimestamp: '2026-11-27T10:00:01.000Z' });
  assert.equal(J(r.report), J({ op: 'trim', anchor: { kind: 'fromTimestamp', fromTimestamp: '2026-11-27T10:00:01.000Z' }, removedFromLine: 1, removedRecords: 5, keptRecords: 1 }));
});

console.log('共用件 message-anchor.js');

await check('userTurnMessage:不给编号时与改动前逐字相同;合法编号带 uuid;不合法的不带', () => {
  const content = [{ type: 'text', text: '你好' }];
  assert.equal(J(anchor.userTurnMessage('hi')), J({ type: 'user', message: { role: 'user', content: 'hi' } }));
  assert.equal(J(anchor.userTurnMessage(content, undefined)), J({ type: 'user', message: { role: 'user', content } }));
  const u = rid();
  assert.deepEqual(anchor.userTurnMessage('hi', u), { type: 'user', message: { role: 'user', content: 'hi' }, uuid: u });
  assert.ok(!('uuid' in anchor.userTurnMessage('hi', u.toUpperCase())), '大写不带');
  assert.ok(!('uuid' in anchor.userTurnMessage('hi', '')), '空串不带');
});

await check('撤回登记:只收小写第 4 版 UUID、24 小时过期、最多 2000 条(最早的先挤掉)、应答体只有三个字段', () => {
  anchor.__resetMessageWithdrawals();
  const t0 = 1_800_000_000_000;
  const u = rid();
  assert.equal(anchor.isMessageWithdrawn(u, t0), false);
  assert.equal(anchor.markMessageWithdrawn(u, t0), true);
  assert.equal(anchor.isMessageWithdrawn(u, t0 + 24 * 3600_000 - 1), true);
  assert.equal(anchor.isMessageWithdrawn(u, t0 + 24 * 3600_000), false, '满 24 小时过期');
  assert.equal(anchor.markMessageWithdrawn('not-a-uuid', t0), false);
  assert.equal(anchor.markMessageWithdrawn(rid().toUpperCase(), t0), false);
  anchor.__resetMessageWithdrawals();
  const ids = Array.from({ length: 2001 }, rid);
  ids.forEach((id, i) => anchor.markMessageWithdrawn(id, t0 + i));
  assert.equal(anchor.__messageWithdrawalCount(), 2000);
  assert.equal(anchor.isMessageWithdrawn(ids[0], t0 + 3000), false, '最早的被挤掉');
  assert.equal(anchor.isMessageWithdrawn(ids[2000], t0 + 3000), true);
  anchor.markMessageWithdrawn(ids[1], t0 + 5000); // 重复登记挪到最后
  anchor.markMessageWithdrawn(rid(), t0 + 5001);
  assert.equal(anchor.isMessageWithdrawn(ids[1], t0 + 5002), true, '重复登记的没被挤掉');
  assert.equal(anchor.isMessageWithdrawn(ids[2], t0 + 5002), false, '挤掉的是下一条最早的');
  anchor.__resetMessageWithdrawals();
  assert.equal(J(anchor.messageWithdrawnBody()), J({ ok: false, code: 'CHAT_MESSAGE_WITHDRAWN', error: '这条消息已经回退，没有交给命令行' }));
});

console.log('提交阶段(路由)');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api', hist.default);
const server = await new Promise((resolve, reject) => {
  const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  srv.once('error', reject);
});
const base = `http://127.0.0.1:${server.address().port}`;
async function post(sid, body) {
  const res = await fetch(`${base}/api/sessions/${sid}/trim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectHash: PROJECT, ...body }),
  });
  return { status: res.status, json: await res.json() };
}
function seed(recs) {
  const sid = rid();
  const file = path.join(projDir, `${sid}.jsonl`);
  fs.writeFileSync(file, toRaw(recs));
  return { sid, file };
}
const backupsOf = (sid) => fs.readdirSync(projDir).filter((f) => f.startsWith(`${sid}.jsonl.histbak-`));
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
async function previewThenCommit(sid, params) {
  const pv = await post(sid, { ...params, dryRun: true });
  assert.equal(pv.status, 200, `预览 ${J(pv.json)}`);
  return { pv, sub: await post(sid, { ...params, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken }) };
}

try {
  await check('「本来就不在」提交:200、backupRef:null、文件哈希不变、没有新备份、撤回已登记', async () => {
    anchor.__resetMessageWithdrawals();
    const P = rid();
    const { sid, file } = seed([R.user(P, '前一条'), R.asst()]);
    const before = fs.readFileSync(file, 'utf8');
    const msg = rid();
    const { pv, sub } = await previewThenCommit(sid, { uuid: msg, prevPromptUuid: P });
    assert.equal(pv.json.changed, false);
    assert.equal(pv.json.report.absent, true);
    assert.equal(sub.status, 200, J(sub.json));
    assert.deepEqual(
      { ok: sub.json.ok, changed: sub.json.changed, backupRef: sub.json.backupRef, resultSessionId: sub.json.resultSessionId, compatibility: sub.json.compatibility },
      { ok: true, changed: false, backupRef: null, resultSessionId: sid, compatibility: 'compatible' },
    );
    assert.equal(sub.json.baseVersion, pv.json.baseVersion);
    assert.equal(sub.json.resultVersion, hist.versionOf(before));
    assert.equal(J(sub.json.report), J(pv.json.report));
    assert.equal(sha(fs.readFileSync(file, 'utf8')), sha(before));
    assert.deepEqual(backupsOf(sid), []);
    assert.equal(anchor.isMessageWithdrawn(msg), true);
  });

  await check('「本来就不在」提交:落定前文件变了 → 409 SESSION_CHANGED,不登记撤回、不写备份', async () => {
    anchor.__resetMessageWithdrawals();
    const P = rid();
    const { sid, file } = seed([R.user(P, '前一条'), R.asst()]);
    const msg = rid();
    const pv = await post(sid, { uuid: msg, prevPromptUuid: P, dryRun: true });
    let n = 0;
    // 提交阶段对会话文件的第 3 次 stat = 重算之后、落定之前那一次(前两次是开头的基准与关闭常驻进程之后)
    statHook = async (p) => {
      if (p !== file) return;
      n += 1;
      if (n === 3) fs.appendFileSync(file, `${J(R.noUuid('cost-state'))}\n`);
    };
    let sub;
    try {
      sub = await post(sid, { uuid: msg, prevPromptUuid: P, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken });
    } finally { statHook = null; }
    assert.equal(n, 3, '提交阶段应恰好 stat 会话文件三次');
    assert.equal(sub.status, 409, J(sub.json));
    assert.equal(sub.json.code, 'SESSION_CHANGED');
    assert.equal(anchor.isMessageWithdrawn(msg), false);
    assert.deepEqual(backupsOf(sid), []);
  });

  await check('fromTimestamp 提交照旧写备份;按编号找到的提交写备份并从入队记录截', async () => {
    const t = (s) => `2026-11-27T10:00:${String(s).padStart(2, '0')}.000Z`;
    const a = seed([R.user(rid(), '一', t(0)), R.asst(rid(), t(1)), R.user(rid(), '二', t(30)), R.asst(rid(), t(31))]);
    const r1 = (await previewThenCommit(a.sid, { fromTimestamp: t(29) })).sub;
    assert.equal(r1.status, 200, J(r1.json));
    assert.equal(typeof r1.json.backupRef, 'string');
    assert.equal(backupsOf(a.sid).length, 1);
    const A = rid();
    const P = rid();
    const recs = [R.user(P, '一'), R.asst(), R.enq(), R.deq(), R.user(A, '二'), R.asst()];
    const b = seed(recs);
    const r2 = (await previewThenCommit(b.sid, { uuid: A, prevPromptUuid: P })).sub;
    assert.equal(r2.status, 200, J(r2.json));
    assert.equal(typeof r2.json.backupRef, 'string');
    assert.equal(backupsOf(b.sid).length, 1);
    assert.equal(fs.readFileSync(b.file, 'utf8'), toRaw(recs.slice(0, 2)));
  });
} finally {
  await new Promise((resolve) => server.close(resolve));
}

await check('常驻进程关闭时追加了这条消息:纯追加可吸收,按新内容重算改判为截断(从入队记录起)', () => {
  const P = rid();
  const msg = rid();
  const prevRaw = toRaw([R.user(P, '前一条'), R.asst()]);
  assert.equal(hist.applyHistoryOp('trim', prevRaw, { uuid: msg, prevPromptUuid: P }).report.absent, true, '关闭之前判「本来就不在」');
  const freshRaw = prevRaw + toRaw([R.enq(), R.deq(), R.user(msg, '这条'), R.asst()]);
  assert.equal(hist.closeWriteAbsorbable({ prevRaw, freshRaw, idleSlotsClosed: true }), true);
  const re = hist.applyHistoryOp('trim', freshRaw, { uuid: msg, prevPromptUuid: P });
  assert.equal(re.ok && re.changed, true);
  assert.equal(re.report.removedFromLine, 2);
  assert.equal(re.newContent, prevRaw);
});

await check('源码顺序守卫:runSubmitLocked 里「本来就不在」的短路在吸收关闭写入、重算之后,写备份之前;比完文件状态到登记撤回之间没有 await', () => {
  const src = fs.readFileSync(path.join(HERE, '..', '..', 'server', 'routes', 'session-history.js'), 'utf8');
  const body = src.slice(src.indexOf('async function runSubmitLocked('), src.indexOf('async function submitPreview('));
  const iAbsorb = body.indexOf('raw = fresh;');
  const iApply = body.indexOf('const applied = applyHistoryOp(op, raw, params, entry.extra);');
  const iAbsent = body.indexOf('applied.report?.absent === true');
  const iBackup = body.indexOf('return runWithHistoryBackup(');
  assert.ok(iAbsorb > 0 && iApply > iAbsorb && iAbsent > iApply && iBackup > iAbsent, `顺序 ${[iAbsorb, iApply, iAbsent, iBackup]}`);
  const seg = body.slice(body.indexOf('settled.mtimeMs !== before.mtimeMs'), body.indexOf('markMessageWithdrawn(params.uuid)'));
  assert.ok(seg.length > 0 && !/\bawait\b/.test(seg), '比完到登记之间不得有 await');
  assert.ok(seg.includes('isSessionRunning(sid)'), '同一段里复查回合在跑');
});

fs.rmSync(tmpRoot, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
