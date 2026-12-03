// check-r223-reader:读历史的合批提问行与核对证据(r223 T3;接口 3.0「已处理证据」与取消证据、3.4 的读法、3.8)。
// node tests/unit/check-r223-reader.mjs
// 临时家目录(HOME / CLAUDE_CONFIG_DIR 指向 realpath(tmpdir) 下自建目录,不读真实 ~/.claude、~/.claude-gui)。
// 记录行形态按 RESEARCH:R1(合批提问行的 uuid 取最后一条,其余编号在 mergedSendUuids)、R2(并入附件的 source_uuid、
// absorbed_mid_turn 的 remove 带 deliveryId、enqueue / dequeue 不带编号)、R16(cleared_on_cancel 的 remove,不带 deliveryId)、
// R5(中止后只剩 enqueue)。键的先后照真命令行写下的(提问行 type 在前几个键里;助手回复与附件的 type 写在对象值之后)。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r223-reader-'));
process.env.HOME = home; process.env.USERPROFILE = home; process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const reader = await import('../../server/services/session-reader.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const rid = () => crypto.randomUUID();
const T0 = Date.parse('2026-12-03T08:00:00.000Z');
let clock = T0;
const ts = () => new Date((clock += 1000)).toISOString();
const iso = (ms) => new Date(ms).toISOString();
const WS = path.join(home, 'ws');
fs.mkdirSync(WS, { recursive: true });
const HASH = WS.replace(/[^a-zA-Z0-9]/g, '-');
const PROJ = path.join(home, '.claude', 'projects', HASH);
fs.mkdirSync(PROJ, { recursive: true });
const SIDECAR = path.join(home, '.claude-gui', 'attachments');
const SCAN = path.join(home, 'scan');
fs.mkdirSync(SCAN, { recursive: true });

function rows(sid) {
  const tail = { userType: 'external', entrypoint: 'sdk-ts', cwd: WS, sessionId: sid, version: '2.1.334', gitBranch: '' };
  return {
    user: (uuid, parent, content, extra = {}, at = ts()) => ({ parentUuid: parent, isSidechain: false, promptId: rid(), type: 'user', message: { role: 'user', content }, uuid, timestamp: at, permissionMode: 'default', ...extra, ...tail }),
    asst: (uuid, parent, content, at = ts()) => ({ parentUuid: parent, isSidechain: false, message: { id: `msg_${uuid}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, usage: { input_tokens: 10, output_tokens: 2 } }, type: 'assistant', uuid, timestamp: at, ...tail }),
    queued: (uuid, parent, source, prompt, at = ts()) => ({ parentUuid: parent, isSidechain: false, attachment: { type: 'queued_command', prompt, source_uuid: source, delivery_id: rid(), commandMode: 'prompt', rowSource: 'local', timestamp: at, hostsOwnTurn: true }, type: 'attachment', uuid, timestamp: at, ...tail }),
    enqueue: (content, at = ts()) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: at, sessionId: sid, content }),
    dequeue: (at = ts()) => ({ type: 'queue-operation', operation: 'dequeue', timestamp: at, sessionId: sid }),
    remove: (reason, commandUuid, content, at = ts()) => ({ type: 'queue-operation', operation: 'remove', timestamp: at, sessionId: sid, content, reason, commandUuid, ...(reason === 'absorbed_mid_turn' ? { deliveryId: rid() } : {}) }),
  };
}
const jsonl = (recs) => `${recs.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`;
const writeSession = (sid, recs) => fs.writeFileSync(path.join(PROJ, `${sid}.jsonl`), jsonl(recs));
const writeSidecar = (sid, data) => { fs.mkdirSync(SIDECAR, { recursive: true }); fs.writeFileSync(path.join(SIDECAR, `${sid}.json`), JSON.stringify(data)); };
const read = (sid) => reader.getSessionMessages(sid, HASH);
const users = (out) => out.messages.filter((m) => m.type === 'user');
const sorted = (set) => [...set].sort();
let scanN = 0;
const scanFile = (content) => { const f = path.join(SCAN, `s${++scanN}.jsonl`); fs.writeFileSync(f, content); return f; };
// 不经缓存的结果:拷到一个新路径再扫(缓存按路径记)
const fresh = async (file, ids, opts) => reader.scanQueueEvidence(scanFile(fs.readFileSync(file)), ids, opts);
const shape = (r) => ({ exists: r.exists, processed: sorted(r.processed), cancelled: sorted(r.cancelled) });

console.log('[接口 3.0:已处理证据四种、取消证据,其余不算]');
await check('四种已处理证据各自命中;cleared_on_cancel 命中取消;enqueue / dequeue / 其他 reason 的 remove、非提问行、附件自己的编号都不算', async () => {
  const sid = rid(); const b = rows(sid);
  const [u1, a1, S1, L1, L2, L3, aL, N1, attN1, N2, C1, C2, X1, I1, M1, a2, tr] = Array.from({ length: 17 }, rid);
  const recs = [
    b.enqueue('SPKA1'), b.dequeue(),
    b.user(u1, null, 'SPKA1'), b.asst(a1, u1, [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }]),
    b.enqueue('SPKN1'),
    b.user(tr, a1, [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }]),
    b.queued(attN1, tr, N1, 'SPKN1'),                         // ③ 只有并入附件
    b.remove('absorbed_mid_turn', N2, 'SPKN2'),               // ④ 只有 remove
    b.enqueue('SPKL1'), b.enqueue('SPKL2'), b.enqueue('SPKL3'),
    b.dequeue(), b.dequeue(), b.dequeue(),
    b.user(L3, attN1, 'SPKL1\nSPKL2\nSPKL3', { mergedSendUuids: [L1, L2] }),   // ①L3 ②L1 L2
    b.asst(aL, L3, '合批的答'),
    b.user(S1, aL, [{ type: 'text', text: '单条' }]),          // ① 内容是数组的提问行
    b.remove('cleared_on_cancel', C1, 'SPKC1'), b.remove('cleared_on_cancel', C2, 'SPKC2'),
    b.remove('some_other_reason', X1, 'SPKX'),
    b.user(I1, S1, [{ type: 'text', text: '[Request interrupted by user]' }]),
    b.user(M1, I1, '<command-name>/x</command-name>', { isMeta: true }),
    b.asst(a2, M1, `引用:{"type":"queue-operation","operation":"remove","reason":"absorbed_mid_turn","commandUuid":"${X1}"}`),
  ];
  const file = scanFile(jsonl(recs));
  const ids = [u1, S1, L1, L2, L3, N1, attN1, N2, C1, C2, X1, I1, M1, a2, tr, rid()];
  const out = await reader.scanQueueEvidence(file, ids, { since: T0 });
  assert.equal(out.exists, true);
  assert.deepEqual(sorted(out.processed), [u1, S1, L1, L2, L3, N1, N2].sort());
  assert.deepEqual(sorted(out.cancelled), [C1, C2].sort());
  const only = await reader.scanQueueEvidence(file, [L2, C2], { since: T0 });
  assert.deepEqual(shape(only), { exists: true, processed: [L2], cancelled: [C2] }, '只返回问到的编号');
});
await check('E1d 形态(并入时 remove 与附件同在)与 E13 形态(带 cancel_queued 的中断)', async () => {
  const sid = rid(); const b = rows(sid); const [u1, a1, tr, N1, att, a2, L1, L2] = Array.from({ length: 8 }, rid);
  const recs = [
    b.enqueue('SPKA1 TOOL'), b.dequeue(), b.user(u1, null, 'SPKA1 TOOL'), b.asst(a1, u1, [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
    b.enqueue('SPKL1'), b.enqueue('SPKN1'), b.user(tr, a1, [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }]),
    b.remove('absorbed_mid_turn', N1, 'SPKN1'), b.queued(att, tr, N1, 'SPKN1'), b.asst(a2, att, '答'),
    b.enqueue('SPKL2'), b.remove('cleared_on_cancel', L1, 'SPKL1'), b.remove('cleared_on_cancel', L2, 'SPKL2'),
  ];
  const out = await reader.scanQueueEvidence(scanFile(jsonl(recs)), [N1, L1, L2], { since: T0 });
  assert.deepEqual(shape(out), { exists: true, processed: [N1], cancelled: [L1, L2].sort() });
});
await check('会话文件不存在 → exists:false、两个集合为空;路径是目录 → 抛错', async () => {
  const out = await reader.scanQueueEvidence(path.join(SCAN, 'nope', 'x.jsonl'), [rid()], { since: 0 });
  assert.deepEqual(shape(out), { exists: false, processed: [], cancelled: [] });
  await assert.rejects(reader.scanQueueEvidence(SCAN, [rid()], { since: 0 }));
});

console.log('[接口 3.4:倒读、按 since − 5000 毫秒截止]');
await check('早于 since − 5000 的证据不计;恰好等于的计;没有 timestamp 的行照读', async () => {
  const sid = rid(); const b = rows(sid); const [OLD1, OLD2, EDGE, NOTS, NEW, C_OLD, C_NEW] = Array.from({ length: 7 }, rid);
  const since = T0 + 600000;
  const noTs = b.remove('absorbed_mid_turn', NOTS, 'n'); delete noTs.timestamp;
  const recs = [
    b.user(OLD1, null, 'old', {}, iso(since - 60000)),
    b.remove('absorbed_mid_turn', OLD2, 'old2', iso(since - 5001)),
    b.remove('cleared_on_cancel', C_OLD, 'c-old', iso(since - 5001)),
    b.user(EDGE, OLD1, 'edge', {}, iso(since - 5000)),
    noTs,
    b.remove('cleared_on_cancel', C_NEW, 'c-new', iso(since + 10)),
    b.user(NEW, EDGE, 'new', {}, iso(since + 1000)),
  ];
  const file = scanFile(jsonl(recs));
  const ids = [OLD1, OLD2, EDGE, NOTS, NEW, C_OLD, C_NEW];
  assert.deepEqual(shape(await reader.scanQueueEvidence(file, ids, { since })), { exists: true, processed: [EDGE, NOTS, NEW].sort(), cancelled: [C_NEW] });
  assert.deepEqual(shape(await reader.scanQueueEvidence(scanFile(jsonl(recs)), ids, { since: since - 60000 + 5000 })),
    { exists: true, processed: [OLD1, OLD2, EDGE, NOTS, NEW].sort(), cancelled: [C_OLD, C_NEW].sort() }, 'since 提前到最早那行 + 5000 → 全部计入');
});
await check('倒读遇到第一条早于截止时刻的行即停:更前面的行即使 timestamp 较新也不计', async () => {
  const sid = rid(); const b = rows(sid); const [EARLY, STOP, NEW] = Array.from({ length: 3 }, rid);
  const since = T0 + 600000;
  const recs = [b.user(EARLY, null, 'e', {}, iso(since + 50)), b.user(STOP, EARLY, 's', {}, iso(since - 9000)), b.user(NEW, STOP, 'n', {}, iso(since + 100))];
  assert.deepEqual(shape(await reader.scanQueueEvidence(scanFile(jsonl(recs)), [EARLY, STOP, NEW], { since })), { exists: true, processed: [NEW], cancelled: [] });
});
await check('超长行跨读块(600KB 的工具结果、300KB 的提问)与没有换行结尾的末行', async () => {
  const sid = rid(); const b = rows(sid); const [P1, a1, tr, LONGP, a2, FRAG] = Array.from({ length: 6 }, rid);
  const recs = [
    b.user(P1, null, '前'), b.asst(a1, P1, [{ type: 'tool_use', id: 't9', name: 'Read', input: {} }]),
    b.user(tr, a1, [{ type: 'tool_result', tool_use_id: 't9', content: 'x'.repeat(600 * 1024) }]),
    b.user(LONGP, tr, 'y'.repeat(300 * 1024)), b.asst(a2, LONGP, '答'),
  ];
  const text = jsonl(recs) + JSON.stringify(b.user(FRAG, a2, '末行'));   // 末行没有换行
  assert.deepEqual(shape(await reader.scanQueueEvidence(scanFile(text), [P1, LONGP, FRAG, tr], { since: T0 })), { exists: true, processed: [P1, LONGP, FRAG].sort(), cancelled: [] });
});

console.log('[接口 3.4:同一文件记住已扫位置,结果与重新倒读相同]');
await check('追加、写到一半的末行、since 提前 / 推后、原地改写、变小、换文件:每次都与不经缓存的结果相同', async () => {
  const sid = rid(); const b = rows(sid);
  const ids = Array.from({ length: 12 }, rid);
  const at = (k) => iso(T0 + k * 60000);
  const part1 = [b.user(ids[0], null, 'p0', {}, at(1)), b.remove('cleared_on_cancel', ids[1], 'c1', at(2)), b.user(ids[2], ids[0], 'p2', {}, at(10))];
  const file = path.join(SCAN, 'cached.jsonl');
  fs.writeFileSync(file, jsonl(part1));
  const steps = [];
  const same = async (since, label) => {
    const got = shape(await reader.scanQueueEvidence(file, ids, { since }));
    assert.deepEqual(got, shape(await fresh(file, ids, { since })), label);
    steps.push(got);
  };
  await same(T0 + 9 * 60000, '首次:截止在 p2 之前');
  fs.appendFileSync(file, jsonl([b.remove('absorbed_mid_turn', ids[3], 'n3', at(11)), b.queued(rid(), ids[2], ids[4], 'n4', at(12))]));
  await same(T0 + 9 * 60000, '追加两行后');
  await same(T0 + 0, '截止提前:要往前接着读');
  await same(T0 + 11 * 60000, '截止推后:旧的证据不再算');
  fs.appendFileSync(file, JSON.stringify(b.user(ids[5], ids[2], 'p5', { mergedSendUuids: [ids[6]] }, at(13))));
  await same(T0 + 9 * 60000, '末行写到一半(没有换行)');
  fs.appendFileSync(file, `\n${jsonl([b.remove('cleared_on_cancel', ids[7], 'c7', at(14))])}`);
  await same(T0 + 9 * 60000, '末行写完并再追加');
  const rewritten = jsonl([b.user(ids[8], null, 'q8', {}, at(20)), b.user(rid(), ids[8], 'z'.repeat(fs.statSync(file).size), {}, at(21))]);
  fs.writeFileSync(file, rewritten);   // 同一个文件原地改写,变大
  await same(T0, '原地改写:旧证据(ids 0–7)全部消失');
  fs.writeFileSync(file, jsonl([b.user(ids[9], null, 'q9', {}, at(30))]));
  await same(T0, '变小');
  const other = path.join(SCAN, 'other.jsonl');
  fs.writeFileSync(other, jsonl([b.user(ids[10], null, 'q10', {}, at(40)), b.user(ids[11], ids[10], 'x'.repeat(200), {}, at(41))]));
  fs.renameSync(other, file);           // 换了文件
  await same(T0, '换文件');
  assert.deepEqual(steps.map((s) => s.processed.length + s.cancelled.length), [1, 3, 5, 2, 5, 6, 1, 1, 2], '各步计数');
});
await check('只读:扫完会话目录里文件的名字、大小、修改时刻、内容都不变', async () => {
  const dir = path.join(SCAN, 'ro'); fs.mkdirSync(dir);
  const sid = rid(); const b = rows(sid); const [u1, C1] = [rid(), rid()];
  const f = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(f, jsonl([b.user(u1, null, 'p'), b.remove('cleared_on_cancel', C1, 'c')]));
  const snap = () => fs.readdirSync(dir).map((n) => { const s = fs.statSync(path.join(dir, n)); return [n, s.size, s.mtimeMs, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, n))).digest('hex')]; });
  const before = snap();
  await reader.scanQueueEvidence(f, [u1, C1], { since: 0 });
  await reader.scanQueueEvidence(f, [u1, C1], { since: 0 });
  assert.deepEqual(snap(), before);
});

console.log('[接口 3.8:读历史]');
await check('合批提问行多给 mergedUuids(原样、顺序不变);附件按推入顺序(mergedSendUuids 依次在前、提问行的 uuid 最后)合并,不注入单条的 displayText', async () => {
  const sid = rid(); const b = rows(sid); const [u1, a1, L1, L2, L3, aM] = Array.from({ length: 6 }, rid);
  writeSession(sid, [b.user(u1, null, '第一问'), b.asst(a1, u1, '答'), b.enqueue('SPKL1'), b.enqueue('SPKL2'), b.enqueue('SPKL3'),
    b.dequeue(), b.dequeue(), b.dequeue(), b.user(L3, a1, 'SPKL1\nSPKL2\nSPKL3', { mergedSendUuids: [L1, L2] }), b.asst(aM, L3, '合批的答')]);
  const att = (n) => ({ kind: 'image', name: `${n}.png`, path: `/x/${n}.png` });
  writeSidecar(sid, { messages: {
    [u1]: { attachments: [att('u1')], displayText: '第一问(显示)' },
    [L3]: { attachments: [att('l3')], displayText: 'SPKL3' },
    [L1]: { attachments: [att('l1a'), att('l1b')], displayText: 'SPKL1' },
  } });
  const us = users(await read(sid));
  assert.equal(us.length, 2);
  assert.deepEqual(us[0].attachments, [att('u1')]);
  assert.equal(us[0].displayText, '第一问(显示)', '普通提问行照旧');
  assert.equal('mergedUuids' in us[0], false);
  assert.equal(us[1].uuid, L3);
  assert.equal(us[1].text, 'SPKL1\nSPKL2\nSPKL3');
  assert.deepEqual(us[1].mergedUuids, [L1, L2]);
  assert.deepEqual(us[1].attachments, [att('l1a'), att('l1b'), att('l3')], '与气泡文字同序:L1 的在前、L3(提问行自己)的最后');
  assert.equal('displayText' in us[1], false);
});
await check('合批行的附件一个编号都没找到 → 与改动前相同(正文哈希兜底,带 displayText),另带 mergedUuids', async () => {
  const sid = rid(); const b = rows(sid); const [L1, L2] = [rid(), rid()];
  writeSession(sid, [b.user(L2, null, 'A\nB', { mergedSendUuids: [L1] }), b.asst(rid(), L2, '答')]);
  writeSidecar(sid, { [reader.attachmentTextHash('A\nB')]: { attachments: [{ kind: 'file', name: 'h.txt' }], displayText: 'A B' } });
  const [m] = users(await read(sid));
  assert.deepEqual({ a: m.attachments, d: m.displayText, mu: m.mergedUuids }, { a: [{ kind: 'file', name: 'h.txt' }], d: 'A B', mu: [L1] });
});
await check('mergedSendUuids 为空数组、不是数组、含不合 REF_ID 的元素 → 不加 mergedUuids,附件只按 uuid 找', async () => {
  const sid = rid(); const b = rows(sid); const p = Array.from({ length: 5 }, rid); const A = rid();
  const bad = [[], A, [A, 'bad id'], [A, 7], [A, 'x'.repeat(129)]];
  const recs = []; let parent = null;
  bad.forEach((v, i) => { recs.push(b.user(p[i], parent, `q${i}`, { mergedSendUuids: v })); parent = rid(); recs.push(b.asst(parent, p[i], 'a')); });
  writeSession(sid, recs);
  writeSidecar(sid, { messages: { [p[0]]: { attachments: [{ kind: 'file', name: 'p0' }], displayText: 'q0 显示' }, [A]: { attachments: [{ kind: 'file', name: 'A' }] } } });
  const us = users(await read(sid));
  assert.equal(us.length, 5);
  for (const m of us) assert.equal('mergedUuids' in m, false, m.text);
  assert.deepEqual({ a: us[0].attachments, d: us[0].displayText }, { a: [{ kind: 'file', name: 'p0' }], d: 'q0 显示' });
  for (const m of us.slice(1)) assert.equal('attachments' in m, false, `${m.text} 不按 mergedSendUuids 找附件`);
});
await check('queue-operation 行(enqueue、dequeue、各种 reason 的 remove)不生成消息;并入附件照旧显示为已并入的用户消息', async () => {
  const sid = rid(); const b = rows(sid); const [u1, a1, tr, N1, att, a2] = Array.from({ length: 6 }, rid);
  writeSession(sid, [
    b.enqueue('SPKA1'), b.dequeue(), b.user(u1, null, 'SPKA1'), b.asst(a1, u1, [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
    b.enqueue('SPKN1'), b.user(tr, a1, [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]),
    b.remove('absorbed_mid_turn', N1, 'SPKN1'), b.queued(att, tr, N1, 'SPKN1'), b.asst(a2, att, '答'),
    b.enqueue('QOP-L1'), b.enqueue('QOP-L2'), b.remove('cleared_on_cancel', rid(), 'QOP-L1'), b.remove('cleared_on_cancel', rid(), 'QOP-L2'),
    b.remove('some_other_reason', rid(), 'QOP-X'), b.enqueue('QOP-Z'),
  ]);
  const out = await read(sid);
  assert.deepEqual(users(out).map((m) => [m.uuid, m.text, m.steered === true]), [[u1, 'SPKA1', false], [att, 'SPKN1', true]]);
  assert.equal(JSON.stringify(out.messages).includes('QOP-'), false, '没有一条消息来自 queue-operation 行');
});
await check('中止后只剩 enqueue(R5 E5b 形态)→ 排着的消息不生成消息', async () => {
  const sid = rid(); const b = rows(sid); const [u1, a1] = [rid(), rid()];
  writeSession(sid, [b.enqueue('SPKA1'), b.dequeue(), b.user(u1, null, 'SPKA1'), b.enqueue('QOP-L1'), b.asst(a1, u1, '半截'), b.enqueue('QOP-L2')]);
  const out = await read(sid);
  assert.deepEqual(users(out).map((m) => m.uuid), [u1]);
  assert.equal(JSON.stringify(out.messages).includes('QOP-'), false);
});

fs.rmSync(home, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-reader: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
