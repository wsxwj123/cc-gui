// check-r223-branch:server/utils/session-branch.js 的 planNativeRewind 合批锚点(r223 T6;接口 3.8 第三条)。
// node tests/unit/check-r223-branch.mjs
// 当前分支 L 由真实开发包 getSessionMessages 在临时家目录里求出(HOME / CLAUDE_CONFIG_DIR 指向 realpath(tmpdir) 下自建目录,
// 不读真实 ~/.claude);合批提问行的形态按 RESEARCH R1/R2:提问行编号取最后一条,其余交付编号记在 mergedSendUuids。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r223-branch-'));
process.env.HOME = home; process.env.USERPROFILE = home; process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const sdk = await import('@anthropic-ai/claude-agent-sdk');
const br = await import('../../server/utils/session-branch.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const rid = () => crypto.randomUUID();
let clock = Date.parse('2026-12-03T00:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();
const WS = path.join(home, 'ws');
fs.mkdirSync(WS, { recursive: true });

function builders(sid) {
  const base = { isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', cwd: WS, sessionId: sid, version: '2.1.334', gitBranch: '' };
  return {
    user: (uuid, parent, content, extra = {}) => ({ ...base, parentUuid: parent, promptId: rid(), type: 'user', message: { role: 'user', content }, uuid, timestamp: ts(), ...extra }),
    asst: (uuid, parent, text) => ({ ...base, parentUuid: parent, type: 'assistant', uuid, timestamp: ts(), message: { id: `msg_${uuid}`, type: 'message', role: 'assistant', content: [{ type: 'text', text }] } }),
    queued: (uuid, parent, source, text) => ({ ...base, parentUuid: parent, type: 'attachment', uuid, timestamp: ts(), attachment: { type: 'queued_command', prompt: text, source_uuid: source } }),
  };
}
// 写进临时家目录,按 r217 的读法读开发包(给 dir;0 条时不给 dir 再读)。
async function sdkRead(sid, recs) {
  const dir = path.join(home, '.claude', 'projects', WS.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`);
  let msgs = await sdk.getSessionMessages(sid, { dir: WS, includeSystemMessages: true });
  if (!msgs.length) msgs = await sdk.getSessionMessages(sid, { includeSystemMessages: true });
  return msgs;
}
const L = (msgs) => msgs.filter((m) => m.type !== 'system');
const displayedOf = (msgs) => L(msgs).map((m) => ({ uuid: m.uuid, type: m.type, ...(m.isQueuedCommand ? { isQueuedCommand: true } : {}) }));
const plan = (recs, msgs, params, seenUuids) => br.planNativeRewind({ records: recs, sdkMessages: msgs, displayed: displayedOf(msgs), params, seenUuids });
const pick = (r, keys) => Object.fromEntries(keys.map((k) => [k, r[k]]));
const KEYS = ['ok', 'kind', 'targetUuid', 'forkAtUuid', 'dropsTurnUuid', 'validated', 'droppedEntries'];
const AMBIG = { ok: false, status: 409, code: 'SESSION_ANCHOR_AMBIGUOUS', error: '会话里有多条记录用了这个编号,为免截错没有裁剪' };
const STALE = { ok: false, status: 409, code: 'SESSION_VIEW_STALE', error: '会话里有页面还没显示的新内容,请重新打开这个会话后再回退' };

console.log('[合批锚点 → turn]');
await check('锚点是合批行 mergedSendUuids 里的编号 → kind turn,目标与 targetUuid 是合批行,回退点、校验与直接用合批行编号时相同', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, A, B, M, aM] = Array.from({ length: 6 }, rid);
  const recs = [b.user(u1, null, '第一问'), b.asst(a1, u1, '答'), b.user(M, a1, '甲\n乙\n丙', { mergedSendUuids: [A, B] }), b.asst(aM, M, '合批的答')];
  const msgs = await sdkRead(sid, recs);
  assert.ok(L(msgs).some((m) => m.uuid === M), '开发包读出的当前分支里有合批行');
  const want = { ok: true, kind: 'turn', targetUuid: M, forkAtUuid: a1, dropsTurnUuid: M, validated: true, droppedEntries: 2 };
  for (const anchor of [A, B, M]) assert.deepEqual(pick(plan(recs, msgs, { uuid: anchor }), KEYS), want, `锚点 ${anchor === M ? '合批行编号' : '合并前编号'}`);
  assert.equal(plan(recs, msgs, { uuid: A }).leafUuid, aM);
  assert.equal(plan(recs, msgs, { uuid: A }, [u1, M]).ok, true, '页面见过合批行 → 通过可见性检查');
  assert.deepEqual(plan(recs, msgs, { uuid: A }, [u1, A, B]), STALE, '页面所见按合批行编号认,只有合并前编号不算见过');
});
await check('合批行之后还有别的提问 → 仍按 turn,丢弃段从合批行起、不交给命令行校验', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, A, M, aM, u3, a3] = Array.from({ length: 7 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(M, a1, '甲\n乙', { mergedSendUuids: [A] }), b.asst(aM, M, '合'), b.user(u3, aM, '3'), b.asst(a3, u3, '3')];
  const msgs = await sdkRead(sid, recs);
  assert.deepEqual(pick(plan(recs, msgs, { uuid: A }), KEYS), { ok: true, kind: 'turn', targetUuid: M, forkAtUuid: a1, dropsTurnUuid: null, validated: false, droppedEntries: 4 });
});
await check('合批行是会话第一条提问 → 照 turn 规则走到头,kind first', async () => {
  const sid = rid(); const b = builders(sid); const [A, M, aM] = Array.from({ length: 3 }, rid);
  const recs = [b.user(M, null, '甲\n乙', { mergedSendUuids: [A] }), b.asst(aM, M, '合')];
  const msgs = await sdkRead(sid, recs);
  assert.deepEqual(pick(plan(recs, msgs, { uuid: A }), ['ok', 'kind', 'targetUuid', 'forkAtUuid']), { ok: true, kind: 'first', targetUuid: M, forkAtUuid: null });
});

console.log('[歧义与只数当前分支]');
await check('两条提问行的 mergedSendUuids 同含锚点、且都在 L 中 → 409 SESSION_ANCHOR_AMBIGUOUS', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, A, M1, a2, M2, a3] = Array.from({ length: 7 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(M1, a1, '合批一', { mergedSendUuids: [A] }), b.asst(a2, M1, '答一'), b.user(M2, a2, '合批二', { mergedSendUuids: [rid(), A] }), b.asst(a3, M2, '答二')];
  const msgs = await sdkRead(sid, recs);
  assert.deepEqual(plan(recs, msgs, { uuid: A }), AMBIG);
  assert.deepEqual(plan(recs, msgs, { uuid: A }, [u1, M1, M2]), AMBIG);
});
await check('同一条合批行在文件里出现两次(续接重放)→ 与直接锚点同一口径,按记录行数算 → 409', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, A, M, aM] = Array.from({ length: 5 }, rid);
  const row = b.user(M, a1, '甲\n乙', { mergedSendUuids: [A] });
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), row, b.asst(aM, M, '合'), { ...row }];
  const msgs = await sdkRead(sid, recs);
  assert.deepEqual(plan(recs, msgs, { uuid: A }), AMBIG);
  assert.deepEqual(plan(recs, msgs, { uuid: M }), AMBIG, '直接用合批行编号时原规则同样判歧义');
});
await check('含锚点的提问行只有一条在 L 中(另一条在已回退掉的分支上)→ 按 L 中那条 turn', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, A, Mold, aOld, Mnew, aNew] = Array.from({ length: 7 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(Mold, a1, '旧合批', { mergedSendUuids: [A] }), b.asst(aOld, Mold, '旧'), b.user(Mnew, a1, '新合批', { mergedSendUuids: [A] }), b.asst(aNew, Mnew, '新')];
  const msgs = await sdkRead(sid, recs);
  assert.ok(!L(msgs).some((m) => m.uuid === Mold) && L(msgs).some((m) => m.uuid === Mnew), '开发包只给最新分支');
  assert.deepEqual(pick(plan(recs, msgs, { uuid: A }), ['ok', 'kind', 'targetUuid', 'forkAtUuid', 'validated']), { ok: true, kind: 'turn', targetUuid: Mnew, forkAtUuid: a1, validated: true });
});

console.log('[先后顺序与不算数的行]');
await check('锚点本身是 L 中提问行的编号 → 先按原规则定位到它,不看别的行的 mergedSendUuids', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, X, aX, M, aM] = Array.from({ length: 6 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(X, a1, 'X'), b.asst(aX, X, 'X 答'), b.user(M, aX, '合', { mergedSendUuids: [X] }), b.asst(aM, M, '合答')];
  const msgs = await sdkRead(sid, recs);
  assert.deepEqual(pick(plan(recs, msgs, { uuid: X }), ['ok', 'kind', 'targetUuid', 'forkAtUuid']), { ok: true, kind: 'turn', targetUuid: X, forkAtUuid: a1 });
});
await check('不是提问行的记录(中断标记、元记录、助手回复)带 mergedSendUuids、或 mergedSendUuids 不是数组 → 不算;并入附件照原规则 fold', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, A, i1, m1, a2, u3, att, Q, a3] = Array.from({ length: 10 }, rid);
  const recs = [
    b.user(u1, null, '1'), b.asst(a1, u1, '1'),
    b.user(i1, a1, [{ type: 'text', text: '[Request interrupted by user]' }], { mergedSendUuids: [A] }),
    b.user(m1, i1, '<command-name>/x</command-name>', { isMeta: true, mergedSendUuids: [A] }),
    { ...b.asst(a2, m1, '答'), mergedSendUuids: [A] },
    b.user(u3, a2, '3', { mergedSendUuids: A }),
    b.queued(att, u3, Q, '并入'), b.asst(a3, att, '3 答'),
  ];
  const msgs = await sdkRead(sid, recs);
  assert.equal(plan(recs, msgs, { uuid: A }).kind, 'absent', '这些行都不算合批行,锚点在文件里没有 → absent(原规则)');
  assert.deepEqual(pick(plan(recs, msgs, { uuid: Q }), ['ok', 'kind', 'targetUuid', 'forkAtUuid']), { ok: true, kind: 'fold', targetUuid: Q, forkAtUuid: u3 });
});

fs.rmSync(home, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-branch: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
