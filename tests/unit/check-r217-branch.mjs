// check-r217-branch:server/utils/session-branch.js 白盒单测(r217 S1;接口 3.0.3、3.0.4、3.0.6 记录级、3.1.4、3.7)。
// node tests/unit/check-r217-branch.mjs
// 期望的当前分支由真实开发包 getSessionMessages 在临时家目录里求出(HOME / CLAUDE_CONFIG_DIR 指向 mkdtemp 目录,不读真实 ~/.claude);
// 少数只能靠特制输入走到的分支(遇到当前分支即停、环、读取失败)直接给特制的开发包结果。
// 取样夹具:主仓 .devflow/r217-native-spike/out/*.transcript.jsonl(方案阶段在禁网沙箱里由真实命令行 2.1.331 / 2.1.318 写出的合成会话)。
// 这些文件里带着本机临时目录的路径,不复制进仓库:运行时从主仓 .devflow 读(或用环境变量 R217_SPIKE_OUT 指定),
// 找不到时取样部分打印 SKIP、合成部分照跑。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r217-branch-')));
process.env.HOME = home; process.env.USERPROFILE = home; process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const sdk = await import('@anthropic-ai/claude-agent-sdk');
const br = await import('../../server/utils/session-branch.js');
const reader = await import('../../server/services/session-reader.js');
const seenReads = []; // sdkRead 读到的每份开发包结果(末尾拿来对照精简形态)

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const sorted = (it) => [...it].sort();
const rid = () => crypto.randomUUID();
let clock = Date.parse('2026-11-29T00:00:00.000Z');
const ts = () => new Date((clock += 1000)).toISOString();
const encodeDir = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
const WS = path.join(home, 'ws');
fs.mkdirSync(WS, { recursive: true });

function builders(sid) {
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: WS, sessionId: sid, version: '2.1.331', gitBranch: '' };
  const asstRec = (uuid, parent, content, msgId) => ({ ...base, parentUuid: parent, type: 'assistant', uuid, timestamp: ts(), message: { id: msgId || `msg_${uuid}`, type: 'message', role: 'assistant', content } });
  return {
    user: (uuid, parent, content, extra = {}) => ({ ...base, parentUuid: parent, promptId: rid(), type: 'user', message: { role: 'user', content }, uuid, timestamp: ts(), ...extra }),
    asst: (uuid, parent, text, msgId) => asstRec(uuid, parent, [{ type: 'text', text }], msgId),
    tool: (uuid, parent, toolId, msgId) => asstRec(uuid, parent, [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'true' } }], msgId),
    result: (uuid, parent, toolId) => ({ ...base, parentUuid: parent, type: 'user', uuid, timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'ok' }] } }),
    queued: (uuid, parent, source, text) => ({ ...base, parentUuid: parent, type: 'attachment', uuid, timestamp: ts(), attachment: { type: 'queued_command', prompt: text, ...(source ? { source_uuid: source } : {}) } }),
    boundary: (uuid) => ({ ...base, parentUuid: null, type: 'system', subtype: 'compact_boundary', uuid, timestamp: ts(), content: 'Conversation compacted', isMeta: false, compactMetadata: { trigger: 'manual', preTokens: 1 } }),
    summary: (uuid, parent, promptId) => ({ ...base, parentUuid: parent, type: 'user', uuid, timestamp: ts(), isCompactSummary: true, promptId, message: { role: 'user', content: '摘要' } }),
    meta: (uuid, parent, promptId) => ({ ...base, parentUuid: parent, type: 'user', uuid, timestamp: ts(), isMeta: true, promptId, message: { role: 'user', content: '<command-name>/x</command-name>' } }),
    progress: (uuid, parent) => ({ ...base, parentUuid: parent, type: 'progress', uuid, timestamp: ts(), data: { type: 'hook_progress' } }),
  };
}
const parseLines = (text) => text.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } });

// 写进临时家目录并按接口 3.0.3 第 1 步读开发包:给 dir;0 条时不给 dir 再读;抛错 → null。
async function sdkRead(sid, recs, text) {
  const cwd = br.sdkDirOf(recs) || WS;
  const dir = path.join(home, '.claude', 'projects', encodeDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), text ?? `${recs.filter(Boolean).map((r) => JSON.stringify(r)).join('\n')}\n`);
  const want = br.sdkDirOf(recs);
  try {
    let msgs = await sdk.getSessionMessages(sid, { ...(want ? { dir: want } : {}), includeSystemMessages: true });
    if (!msgs.length && want) msgs = await sdk.getSessionMessages(sid, { includeSystemMessages: true });
    if (Array.isArray(msgs) && recs.length <= 300) seenReads.push({ recs, msgs });
    return msgs;
  } catch { return null; }
}
const L = (msgs) => msgs.filter((m) => m.type !== 'system');
const displayedOf = (msgs) => L(msgs).map((m) => ({ uuid: m.uuid, type: m.type, ...(m.isQueuedCommand ? { isQueuedCommand: true } : {}) }));
const crafted = (pairs) => pairs.map(([type, uuid, extra]) => ({ type, uuid, ...(extra || {}) }));
function captureWarn(fn) {
  const lines = []; const keep = console.warn;
  console.warn = (...a) => lines.push(a.join(' '));
  try { return { value: fn(), lines }; } finally { console.warn = keep; }
}
const isConv = (r) => r && typeof r.uuid === 'string' && (r.type === 'user' || r.type === 'assistant') && r.isMeta !== true && r.isSidechain !== true && !r.teamName;
const lastSegConv = (recs) => { let s = 0; recs.forEach((r, i) => { if (r && r.type === 'system' && r.subtype === 'compact_boundary') s = i; }); return recs.slice(s).filter(isConv).map((r) => r.uuid); };

console.log('[3.0.3 branchFilter / 3.0.6 记录级 / leafUuidOf / sdkDirOf]');
await check('无分支:输出就是传入的数组,hiddenUuids 为空,leafUuid 为最后一条;无编号记录与解析不了的行(null)原样保留', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2] = [rid(), rid(), rid(), rid()];
  const recs = [{ type: 'summary', summary: 's', leafUuid: a2 }, b.user(u1, null, '问1'), b.asst(a1, u1, '答1'), null, b.user(u2, a1, '问2'), b.asst(a2, u2, '答2'), { type: 'last-prompt', lastPrompt: '问2', sessionId: sid }];
  const msgs = await sdkRead(sid, recs);
  const r = br.branchFilter(recs, { sdkMessages: msgs, rewindPoint: null });
  assert.equal(r.records, recs); assert.equal(r.hiddenUuids.size, 0); assert.equal(r.leafUuid, a2);
});
await check('废弃分支:旧问答与其 progress 后代被去掉,夹在中间的 custom-title 等无编号记录保留,顺序不变', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2, pg, u2b, a2b] = Array.from({ length: 7 }, rid);
  const recs = [b.user(u1, null, '问1'), b.asst(a1, u1, '答1'), b.user(u2, a1, '旧问'), b.asst(a2, u2, '旧答'), b.progress(pg, a2), { type: 'custom-title', customTitle: 't', sessionId: sid }, b.user(u2b, a1, '新问'), b.asst(a2b, u2b, '新答')];
  const r = br.branchFilter(recs, { sdkMessages: await sdkRead(sid, recs) });
  assert.deepEqual(sorted(r.hiddenUuids), sorted([u2, a2, pg]));
  assert.deepEqual(r.records, recs.filter((x) => ![u2, a2, pg].includes(x.uuid)));
  assert.equal(r.leafUuid, a2b);
});
await check('链断开(parentUuid 为空 / 指向不存在的编号)的记录不算旁支,一条不去', async () => {
  const sid = rid(); const b = builders(sid); const [o1, o1a, d1, d1a, u1, a1, ou, oa, u2, a2] = Array.from({ length: 10 }, rid);
  const recs = [b.user(o1, null, '断链'), b.asst(o1a, o1, '断链答'), b.user(d1, rid(), '悬空'), b.asst(d1a, d1, '悬空答'), b.user(u1, null, '问1'), b.asst(a1, u1, '答1'), b.user(ou, a1, '旧'), b.asst(oa, ou, '旧答'), b.user(u2, a1, '新'), b.asst(a2, u2, '新答')];
  const r = br.branchFilter(recs, { sdkMessages: await sdkRead(sid, recs) });
  assert.deepEqual(sorted(r.hiddenUuids), sorted([ou, oa]));
});
await check('压缩:最后一段之前的废弃分支一条不去,最后一段里的废弃分支照常去掉', async () => {
  const sid = rid(); const b = builders(sid); const ids = Array.from({ length: 14 }, rid);
  const [u1, a1, u2o, a2o, u2, a2, bd, sm, u3, a3, u4o, a4o, u4, a4] = ids;
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(u2o, a1, '旧'), b.asst(a2o, u2o, '旧'), b.user(u2, a1, '2'), b.asst(a2, u2, '2'), b.boundary(bd), b.summary(sm, bd, rid()), b.user(u3, sm, '3'), b.asst(a3, u3, '3'), b.user(u4o, a3, '旧4'), b.asst(a4o, u4o, '旧4'), b.user(u4, a3, '4'), b.asst(a4, u4, '4')];
  const r = br.branchFilter(recs, { sdkMessages: await sdkRead(sid, recs) });
  assert.deepEqual(sorted(r.hiddenUuids), sorted([u4o, a4o]));
});
await check('后代遇到当前分支上的记录即停(特制开发包结果);旁支自己的 progress 后代照去', () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, x, w, y, z] = Array.from({ length: 6 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.asst(x, a1, '旁支'), b.progress(w, x), b.user(y, x, '被接回'), b.progress(z, y)];
  const r = br.branchFilter(recs, { sdkMessages: crafted([['user', u1], ['assistant', a1], ['user', y]]) });
  assert.deepEqual(sorted(r.hiddenUuids), sorted([x, w]));
});
await check('并入附件的并入编号在当前分支里 = 附件算在分支上:挂在附件下的废弃回复被去掉,附件本身保留', () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, tu, tr, att, q, a2, ao] = Array.from({ length: 9 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(u2, a1, '2'), b.tool(tu, u2, 'toolu_q'), b.result(tr, tu, 'toolu_q'), b.queued(att, tr, q, '并入'), b.asst(a2, att, '2'), b.asst(ao, att, '旧')];
  const sdkMsgs = crafted([['user', u1], ['assistant', a1], ['user', u2], ['assistant', tu], ['user', tr], ['user', q, { isQueuedCommand: true }], ['assistant', a2]]);
  assert.deepEqual(sorted(br.branchFilter(recs, { sdkMessages: sdkMsgs }).hiddenUuids), [ao]);
});
await check('有效回退点:forkAt 的全部后代去掉(不论在不在分支里);末端不符、forkAt 不在文件、点为 null 或缺字段 → 忽略', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2] = Array.from({ length: 4 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(u2, a1, '2'), b.asst(a2, u2, '2')];
  const msgs = await sdkRead(sid, recs);
  const point = { v: 1, sessionId: sid, projectHash: 'p', targetUuid: u2, kind: 'turn', forkAtUuid: a1, dropsTurnUuid: u2, leafUuid: a2, createdAt: 1 };
  assert.deepEqual(sorted(br.branchFilter(recs, { sdkMessages: msgs, rewindPoint: point }).hiddenUuids), sorted([u2, a2]));
  assert.equal(br.isRewindPointLive(point, recs, msgs), true);
  for (const bad of [{ ...point, leafUuid: rid() }, { ...point, forkAtUuid: rid() }, { ...point, leafUuid: undefined }, null]) {
    assert.equal(br.branchFilter(recs, { sdkMessages: msgs, rewindPoint: bad }).hiddenUuids.size, 0);
    assert.equal(br.isRewindPointLive(bad, recs, msgs), false);
  }
});
await check('回退点的后代只去最后一段里的;parentUuid 成环不会卡住', () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, bd, sm, u3, a3, p1, p2] = Array.from({ length: 8 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.boundary(bd), b.summary(sm, bd, rid()), b.user(u3, sm, '3'), b.asst(a3, u3, '3'), b.user(p1, p2, '环1'), b.asst(p2, p1, '环2')];
  const sdkMsgs = crafted([['system', bd], ['user', sm], ['user', u3], ['assistant', a3]]);
  const point = { forkAtUuid: u1, leafUuid: a3 };
  const r = br.branchFilter(recs, { sdkMessages: sdkMsgs, rewindPoint: point });
  assert.equal(r.hiddenUuids.size, 0, '压缩之前的 a1 不去、环上的两条走不到分支也不去');
});
await check('开发包读取失败:null → sdk-unavailable、0 条而最后一段有对话 → sdk-empty,各记一行日志、一条不去、回退点按无效;0 条且没有对话不算失败', () => {
  const sid = 'abcdef12-0000-4000-8000-000000000000'; const b = builders(sid); const [u1, a1, u2, a2] = Array.from({ length: 4 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(u2, a1, '2'), b.asst(a2, u2, '2')];
  const point = { forkAtUuid: a1, leafUuid: a2 };
  for (const [msgs, cat] of [[null, 'sdk-unavailable'], [[], 'sdk-empty']]) {
    const { value, lines } = captureWarn(() => br.branchFilter(recs, { sdkMessages: msgs, rewindPoint: point }));
    assert.equal(value.records, recs); assert.equal(value.hiddenUuids.size, 0); assert.equal(value.leafUuid, null);
    assert.deepEqual(lines, [`[session-branch] sid=abcdef12 read-failed category=${cat}`]);
  }
  const metaOnly = [b.meta(rid(), null, 'p'), { type: 'last-prompt' }];
  const { value, lines } = captureWarn(() => br.branchFilter(metaOnly, { sdkMessages: [], rewindPoint: point }));
  assert.equal(lines.length, 0); assert.equal(value.hiddenUuids.size, 0); assert.equal(br.isRewindPointLive(point, metaOnly, []), false);
});
await check('读取失败日志里的会话号取自记录内容:前 8 位里标识字符以外的(换行、回车、括号、空格)换成「?」,不会多出伪造的日志行', () => {
  const NL = String.fromCharCode(10); const CR = String.fromCharCode(13);
  const evil = 'ab' + NL + '[h] x' + CR + '[session-branch] sid=forged';
  const b = builders(evil); const [u1, a1] = [rid(), rid()];
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1')];
  const { lines } = captureWarn(() => br.branchFilter(recs, { sdkMessages: null }));
  assert.deepEqual(lines, ['[session-branch] sid=ab??h??x read-failed category=sdk-unavailable']);
  assert.ok(!lines[0].includes(NL) && !lines[0].includes(CR), '日志行里不应有换行或回车');
});
await check('leafUuidOf / sdkDirOf / isBeforeLastSegment', () => {
  assert.equal(br.leafUuidOf(crafted([['user', 'a'], ['assistant', 'b'], ['system', 'c']])), 'b');
  assert.equal(br.leafUuidOf([]), null); assert.equal(br.leafUuidOf(null), null); assert.equal(br.leafUuidOf(crafted([['system', 'c']])), null);
  assert.equal(br.sdkDirOf([{ cwd: '/a' }, { type: 'x' }, { cwd: '/b' }, { cwd: '' }, null]), '/b');
  assert.equal(br.sdkDirOf([{ type: 'x' }]), undefined);
  const b = builders(rid()); const [u1, bd, att, u3] = Array.from({ length: 4 }, rid);
  const recs = [b.user(u1, null, '1'), b.queued(att, u1, 'src-1', 'q'), b.boundary(bd), b.user(u3, bd, '3')];
  assert.equal(br.isBeforeLastSegment(recs, u1), true); assert.equal(br.isBeforeLastSegment(recs, 'src-1'), true);
  assert.equal(br.isBeforeLastSegment(recs, u3), false); assert.equal(br.isBeforeLastSegment(recs, bd), false); assert.equal(br.isBeforeLastSegment(recs, 'nope'), false);
});

console.log('[3.0.4 planNativeRewind]');
const E = {
  compact: { status: 409, code: 'SESSION_REWIND_BEFORE_COMPACT', error: '这条消息在最近一次压缩之前,命令行只能从压缩之后续接,对话保持原样' },
  stale: { status: 409, code: 'SESSION_VIEW_STALE', error: '会话里有页面还没显示的新内容,请重新打开这个会话后再回退' },
  ambig: { status: 409, code: 'SESSION_ANCHOR_AMBIGUOUS', error: '会话里有多条记录用了这个编号,为免截错没有裁剪' },
  nf: { status: 404, code: 'SESSION_NOT_FOUND', error: '会话里找不到该锚点' },
  nfTool: { status: 404, code: 'SESSION_NOT_FOUND', error: '会话里找不到该 tool_use 锚点' },
};
const isErr = (r, e) => assert.deepEqual(r, { ok: false, ...e });
const pick = (r, keys) => Object.fromEntries(keys.map((k) => [k, r[k]]));
async function planOn(sid, recs, params, seenUuids, msgs) {
  const m = msgs ?? await sdkRead(sid, recs);
  return br.planNativeRewind({ records: recs, sdkMessages: m, displayed: displayedOf(m), params, seenUuids });
}
await check('turn:单轮可校验;跨多轮、含并入、含别的提问时不校验;被中断那一轮的中断行不算提问', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2, u3, i3] = Array.from({ length: 6 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(u2, a1, '2'), b.asst(a2, u2, '2'), b.user(u3, a2, '3'), b.user(i3, u3, [{ type: 'text', text: '[Request interrupted by user]' }])];
  const r = await planOn(sid, recs, { uuid: u3 });
  assert.deepEqual(pick(r, ['ok', 'kind', 'targetUuid', 'forkAtUuid', 'dropsTurnUuid', 'validated', 'droppedEntries']), { ok: true, kind: 'turn', targetUuid: u3, forkAtUuid: a2, dropsTurnUuid: u3, validated: true, droppedEntries: 2 });
  const r2 = await planOn(sid, recs, { uuid: u2 });
  assert.deepEqual(pick(r2, ['kind', 'forkAtUuid', 'dropsTurnUuid', 'validated', 'droppedEntries']), { kind: 'turn', forkAtUuid: a1, dropsTurnUuid: null, validated: false, droppedEntries: 4 });
});
await check('turn 回退点:同 promptId 的 isMeta / 压缩摘要前置行跳过;promptId 不同就停在前置行;走到压缩边界 → 409;走到头 → first', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, m1, u2, a2, m3, u3] = Array.from({ length: 7 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.meta(m1, a1, 'P2'), b.user(u2, m1, '2', { promptId: 'P2' }), b.asst(a2, u2, '2'), b.meta(m3, a2, 'OTHER'), b.user(u3, m3, '3', { promptId: 'P3' })];
  const msgs = await sdkRead(sid, recs);
  assert.equal((await planOn(sid, recs, { uuid: u2 }, undefined, msgs)).forkAtUuid, a1);
  assert.equal((await planOn(sid, recs, { uuid: u3 }, undefined, msgs)).forkAtUuid, m3);
  const f = await planOn(sid, recs, { uuid: u1 }, undefined, msgs);
  assert.deepEqual(pick(f, ['kind', 'targetUuid', 'forkAtUuid', 'dropsTurnUuid', 'validated', 'droppedEntries']), { kind: 'first', targetUuid: u1, forkAtUuid: null, dropsTurnUuid: null, validated: false, droppedEntries: L(msgs).length });
  const sid2 = rid(); const c = builders(sid2); const [bd, sm, mm, uc] = Array.from({ length: 4 }, rid);
  const recs2 = [c.user(rid(), null, '0'), c.boundary(bd), c.summary(sm, bd, 'PC'), c.meta(mm, sm, 'PC'), c.user(uc, mm, '/compact', { promptId: 'PC' })];
  isErr(await planOn(sid2, recs2, { uuid: uc }), E.compact);
});
await check('fold:按并入编号或附件编号都认;附件没有父记录 → 404;回退点不合 REF_ID → 404', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, tu, tr, att, q, a2] = Array.from({ length: 8 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(u2, a1, '2'), b.tool(tu, u2, 'toolu_f'), b.result(tr, tu, 'toolu_f'), b.queued(att, tr, q, '并入'), b.asst(a2, att, '2')];
  const msgs = await sdkRead(sid, recs);
  for (const anchor of [q, att]) {
    assert.deepEqual(pick(await planOn(sid, recs, { uuid: anchor }, undefined, msgs), ['ok', 'kind', 'targetUuid', 'forkAtUuid', 'dropsTurnUuid', 'validated']), { ok: true, kind: 'fold', targetUuid: anchor, forkAtUuid: tr, dropsTurnUuid: null, validated: false });
  }
  const whole = await planOn(sid, recs, { uuid: u2 }, undefined, msgs);
  assert.deepEqual(pick(whole, ['kind', 'forkAtUuid', 'validated']), { kind: 'turn', forkAtUuid: a1, validated: false });
  const orphanAtt = { ...b.queued(att, null, q, '并入'), parentUuid: null };
  isErr(br.planNativeRewind({ records: [recs[0], recs[1], orphanAtt], sdkMessages: crafted([['user', u1], ['assistant', a1], ['user', q, { isQueuedCommand: true }]]), params: { uuid: q } }), E.nf);
  const dotted = [b.asst('x.y', null, '坏编号'), b.user(u1, 'x.y', '1')];
  isErr(br.planNativeRewind({ records: dotted, sdkMessages: crafted([['assistant', 'x.y'], ['user', u1]]), params: { uuid: u1 } }), E.nf);
});
await check('uuid 锚点其余分支:重复 → 409;最后一段里但不在当前分支 → 404;压缩前第一条 → first、其余 → 409;哪都没有 / 文件不存在 → absent', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2, bd, sm, u3, a3, u4o, a4o, u4, a4] = Array.from({ length: 12 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(u2, a1, '2'), b.asst(a2, u2, '2'), b.boundary(bd), b.summary(sm, bd, rid()), b.user(u3, sm, '3'), b.asst(a3, u3, '3'), b.user(u4o, a3, '旧4'), b.asst(a4o, u4o, '旧4'), b.user(u4, a3, '4'), b.asst(a4, u4, '4')];
  const msgs = await sdkRead(sid, recs);
  const dup = [...msgs]; dup.splice(dup.findIndex((m) => m.uuid === u3) + 1, 0, msgs.find((m) => m.uuid === u3));
  isErr(br.planNativeRewind({ records: recs, sdkMessages: dup, params: { uuid: u3 } }), E.ambig);
  isErr(await planOn(sid, recs, { uuid: u4o }, undefined, msgs), E.nf);
  isErr(await planOn(sid, recs, { uuid: a3 }, undefined, msgs), E.nf);
  assert.deepEqual(pick(await planOn(sid, recs, { uuid: u1 }, undefined, msgs), ['kind', 'targetUuid', 'forkAtUuid']), { kind: 'first', targetUuid: u1, forkAtUuid: null });
  isErr(await planOn(sid, recs, { uuid: u2 }, undefined, msgs), E.compact);
  const ghost = rid();
  assert.deepEqual(await planOn(sid, recs, { uuid: ghost }, [], msgs), { ok: true, kind: 'absent', targetUuid: ghost, forkAtUuid: null, dropsTurnUuid: null, validated: false, droppedEntries: 0, leafUuid: a4 });
  assert.deepEqual(br.planNativeRewind({ records: [], sdkMessages: [], displayed: [], params: { uuid: ghost } }), { ok: true, kind: 'absent', targetUuid: ghost, forkAtUuid: null, dropsTurnUuid: null, validated: false, droppedEntries: 0, leafUuid: null });
});
await check('uuid 锚点按会话记录里的条数判歧义:两条同编号提问行(开发包只留一条)→ 409;同编号的另一条不是提问行 → 不判歧义;只有一条 → turn 不变', async () => {
  const sid = rid(); const b = builders(sid); const [dup, a1, a2] = Array.from({ length: 3 }, rid);
  const recs = [b.user(dup, null, '第一次'), b.asst(a1, dup, '回复一'), b.user(dup, a1, '第二次'), b.asst(a2, dup, '回复二')];
  const msgs = await sdkRead(sid, recs);
  assert.equal(L(msgs).filter((m) => m.uuid === dup).length, 1, '前提:开发包读取时同编号只留一条');
  isErr(await planOn(sid, recs, { uuid: dup }, undefined, msgs), E.ambig);
  const sid2 = rid(); const c = builders(sid2); const [u1, x1, u2, x2] = Array.from({ length: 4 }, rid);
  const mixed = [c.user(u1, null, '1'), c.asst(x1, u1, '1'), c.user(u2, x1, '2'), c.asst(x2, u2, '2'), c.result(u2, x1, 'toolu_same_id')];
  const msgs2 = await sdkRead(sid2, mixed);
  assert.deepEqual(pick(await planOn(sid2, mixed, { uuid: u2 }, undefined, msgs2), ['ok', 'kind', 'targetUuid', 'forkAtUuid']), { ok: true, kind: 'turn', targetUuid: u2, forkAtUuid: x1 });
  const single = mixed.slice(0, 4);
  const msgs3 = await sdkRead(sid2, single);
  assert.deepEqual(pick(await planOn(sid2, single, { uuid: u2 }, undefined, msgs3), ['ok', 'kind', 'targetUuid', 'forkAtUuid', 'validated', 'dropsTurnUuid']), { ok: true, kind: 'turn', targetUuid: u2, forkAtUuid: x1, validated: true, dropsTurnUuid: u2 });
});
await check('fromTimestamp:当前分支里第一条不早于它的提问行(相等也算);只有压缩之前有 → 409;都没有 → 404', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, bd, sm, u3, a3, u4, a4] = Array.from({ length: 8 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.boundary(bd), b.summary(sm, bd, rid()), b.user(u3, sm, '3'), b.asst(a3, u3, '3'), b.user(u4, a3, '4'), b.asst(a4, u4, '4')];
  const msgs = await sdkRead(sid, recs);
  const t = (u) => recs.find((r) => r.uuid === u).timestamp;
  const r = await planOn(sid, recs, { fromTimestamp: t(u4) }, undefined, msgs);
  assert.deepEqual(pick(r, ['kind', 'targetUuid', 'forkAtUuid', 'validated', 'dropsTurnUuid']), { kind: 'turn', targetUuid: u4, forkAtUuid: a3, validated: true, dropsTurnUuid: u4 });
  assert.equal((await planOn(sid, recs, { fromTimestamp: new Date(Date.parse(t(u3)) - 500).toISOString() }, undefined, msgs)).targetUuid, u3);
  const recsNoAfter = recs.slice(0, 4);
  isErr(await planOn(rid(), recsNoAfter, { fromTimestamp: t(u1) }), E.compact);
  isErr(await planOn(sid, recs, { fromTimestamp: '2099-01-01T00:00:00.000Z' }, undefined, msgs), E.nf);
});
await check('toolUseId:回退点 = 整条回复第一条的父记录;工具在废弃分支 → 404(工具文案);在压缩之前 → 409;找不到 → 404;回复没有父记录 → first', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, r1, r2, r3, t1, t2, a2] = Array.from({ length: 9 }, rid); const M = `msg_${rid()}`;
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(u2, a1, '2'), b.asst(r1, u2, '先说', M), b.tool(r2, r1, 'toolu_pa', M), b.tool(r3, r2, 'toolu_pb', M), b.result(t1, r3, 'toolu_pa'), b.result(t2, t1, 'toolu_pb'), b.asst(a2, t2, '2')];
  const msgs = await sdkRead(sid, recs);
  const r = await planOn(sid, recs, { toolUseId: 'toolu_pb' }, undefined, msgs);
  const ll = L(msgs);
  assert.deepEqual(pick(r, ['kind', 'targetUuid', 'forkAtUuid', 'dropsTurnUuid', 'validated', 'droppedEntries']), { kind: 'before-tool', targetUuid: r3, forkAtUuid: u2, dropsTurnUuid: null, validated: false, droppedEntries: ll.length - ll.findIndex((m) => m.uuid === r1) });
  isErr(await planOn(sid, recs, { toolUseId: 'toolu_none' }, undefined, msgs), E.nfTool);
  const sid2 = rid(); const c = builders(sid2); const [v1, w1, ot, v2, w2, bd, sm, v3, w3] = Array.from({ length: 9 }, rid);
  const recs2 = [c.user(v1, null, '1'), c.tool(w1, v1, 'toolu_old'), c.tool(ot, v1, 'toolu_side'), c.user(v2, w1, '2'), c.asst(w2, v2, '2'), c.boundary(bd), c.summary(sm, bd, rid()), c.user(v3, sm, '3'), c.tool(w3, v3, 'toolu_new'), c.tool(rid(), v3, 'toolu_after_side'), c.user(rid(), w3, '4')];
  const msgs2 = await sdkRead(sid2, recs2);
  isErr(await planOn(sid2, recs2, { toolUseId: 'toolu_old' }, undefined, msgs2), E.compact);
  isErr(await planOn(sid2, recs2, { toolUseId: 'toolu_after_side' }, undefined, msgs2), E.nfTool);
  const lone = [c.tool(w1, null, 'toolu_first')];
  assert.deepEqual(pick(br.planNativeRewind({ records: lone, sdkMessages: crafted([['assistant', w1]]), params: { toolUseId: 'toolu_first' } }), ['kind', 'targetUuid', 'forkAtUuid', 'droppedEntries']), { kind: 'first', targetUuid: w1, forkAtUuid: null, droppedEntries: 1 });
});
await check('turn 回退点落在没完成工具调用的回复上:退到这条回复之前(末尾 / 末尾后接标题类 / 末尾一组并行都没结果 / 末尾后只有排队记录),仍交给命令行校验', async () => {
  const title = (sid) => [{ type: 'custom-title', customTitle: '名字', sessionId: sid }, { type: 'ai-title', aiTitle: 'AI名', sessionId: sid }];
  const queue = (sid) => [{ type: 'queue-operation', operation: 'enqueue', timestamp: ts(), sessionId: sid, content: '排队的消息' }, { type: 'queue-operation', operation: 'dequeue', timestamp: ts(), sessionId: sid }];
  const forms = {
    末尾: (b, sid, [u1, a1, u2, a2]) => [b.user(u1, null, '1'), b.tool(a1, u1, 'toolu_e1'), b.user(u2, a1, '2'), b.asst(a2, u2, '2')],
    末尾后接标题类: (b, sid, [u1, a1, u2, a2]) => [b.user(u1, null, '1'), b.tool(a1, u1, 'toolu_e2'), b.user(u2, a1, '2'), b.asst(a2, u2, '2'), ...title(sid)],
    末尾一组并行都没结果: (b, sid, [u1, a1, u2, a2, p2]) => [b.user(u1, null, '1'), b.tool(a1, u1, 'toolu_e3a', 'msg_par3'), b.tool(p2, a1, 'toolu_e3b', 'msg_par3'), b.user(u2, p2, '2'), b.asst(a2, u2, '2')],
    末尾后只有排队记录: (b, sid, [u1, a1, u2, a2]) => [b.user(u1, null, '1'), b.tool(a1, u1, 'toolu_e5'), ...queue(sid), b.user(u2, a1, '2'), b.asst(a2, u2, '2')],
  };
  for (const [name, build] of Object.entries(forms)) {
    const sid = rid(); const ids = Array.from({ length: 5 }, rid); const [u1, a1, u2, , p2] = ids;
    const recs = build(builders(sid), sid, ids);
    const msgs = await sdkRead(sid, recs);
    const ll = L(msgs);
    const replyAt = [a1, p2].map((u) => ll.findIndex((m) => m.uuid === u)).filter((i) => i >= 0);
    const dFrom = Math.min(ll.findIndex((m) => m.uuid === u2), ...replyAt);
    const r = await planOn(sid, recs, { uuid: u2 }, undefined, msgs);
    assert.deepEqual(pick(r, ['ok', 'kind', 'targetUuid', 'forkAtUuid', 'validated', 'dropsTurnUuid', 'droppedEntries']),
      { ok: true, kind: 'turn', targetUuid: u2, forkAtUuid: u1, validated: true, dropsTurnUuid: u2, droppedEntries: ll.length - dFrom }, name);
    const byTs = await planOn(sid, recs, { fromTimestamp: recs.find((x) => x.uuid === u2).timestamp }, undefined, msgs);
    assert.equal(byTs.forkAtUuid, u1, `${name}:按时刻定位同样退一步`);
  }
});
await check('turn 回退点所在回复的工具调用在 R 之前都有结果 → 规则不变;没完成的回复没有父记录 → first;父记录是压缩边界 → 409', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, tr, u2, a2] = Array.from({ length: 5 }, rid);
  const recs = [b.user(u1, null, '1'), b.tool(a1, u1, 'toolu_done'), b.result(tr, a1, 'toolu_done'), b.user(u2, a1, '2'), b.asst(a2, u2, '2')];
  const done = crafted([['user', u1], ['assistant', a1], ['user', tr], ['user', u2], ['assistant', a2]]);
  assert.deepEqual(pick(br.planNativeRewind({ records: recs, sdkMessages: done, params: { uuid: u2 } }), ['kind', 'forkAtUuid', 'validated', 'dropsTurnUuid', 'droppedEntries']),
    { kind: 'turn', forkAtUuid: a1, validated: true, dropsTurnUuid: u2, droppedEntries: 2 });
  const noResult = crafted([['user', u1], ['assistant', a1], ['user', u2], ['assistant', a2]]);
  assert.deepEqual(pick(br.planNativeRewind({ records: recs, sdkMessages: noResult, params: { uuid: u2 } }), ['kind', 'forkAtUuid', 'droppedEntries']),
    { kind: 'turn', forkAtUuid: u1, droppedEntries: 3 }, '结果不在 R 之前的当前分支上就按没完成');
  const sid2 = rid(); const c = builders(sid2); const [w1, v2, w2] = Array.from({ length: 3 }, rid);
  const lone = [c.tool(w1, null, 'toolu_lone'), c.user(v2, w1, '2'), c.asst(w2, v2, '2')];
  const msgs2 = await sdkRead(sid2, lone);
  assert.deepEqual(pick(await planOn(sid2, lone, { uuid: v2 }, undefined, msgs2), ['kind', 'targetUuid', 'forkAtUuid', 'validated', 'dropsTurnUuid', 'droppedEntries']),
    { kind: 'first', targetUuid: v2, forkAtUuid: null, validated: false, dropsTurnUuid: null, droppedEntries: L(msgs2).length });
  const sid3 = rid(); const d = builders(sid3); const [x0, y0, bd, x1, x2, y2] = Array.from({ length: 6 }, rid);
  const cut = [d.user(x0, null, '0'), d.asst(y0, x0, '0'), d.boundary(bd), d.tool(x1, bd, 'toolu_after_compact'), d.user(x2, x1, '2'), d.asst(y2, x2, '2')];
  isErr(br.planNativeRewind({ records: cut, sdkMessages: crafted([['system', bd], ['assistant', x1], ['user', x2], ['assistant', y2]]), params: { uuid: x2 } }), E.compact);
});
await check('页面可见性:丢弃段里显示为用户消息的都要在 seenUuids 里;不给 seenUuids、absent 不查;提问行判定(工具结果、本地命令输出、空白、只有图片)', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, a2, u3, a3, lo, ws, im] = Array.from({ length: 9 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(u2, a1, '2'), b.asst(a2, u2, '2'), b.user(u3, a2, '3'), b.asst(a3, u3, '3'),
    b.user(lo, a3, '<local-command-stdout>x</local-command-stdout>'), b.user(ws, lo, '   '), b.user(im, ws, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }])];
  const msgs = await sdkRead(sid, recs);
  isErr(await planOn(sid, recs, { uuid: u2 }, [u2], msgs), E.stale);
  assert.equal((await planOn(sid, recs, { uuid: u2 }, L(msgs).filter((m) => m.type === 'user').map((m) => m.uuid), msgs)).ok, true);
  assert.equal((await planOn(sid, recs, { uuid: u2 }, undefined, msgs)).ok, true);
  assert.equal((await planOn(sid, recs, { uuid: rid() }, [], msgs)).kind, 'absent');
  isErr(await planOn(sid, recs, { uuid: lo }, undefined, msgs), E.nf);
  isErr(await planOn(sid, recs, { uuid: ws }, undefined, msgs), E.nf);
  assert.deepEqual(pick(await planOn(sid, recs, { uuid: im }, undefined, msgs), ['kind', 'forkAtUuid', 'validated']), { kind: 'turn', forkAtUuid: ws, validated: true });
  assert.throws(() => br.planNativeRewind({ records: recs, sdkMessages: msgs, params: {} }), TypeError);
});
await check('页面可见性只查提问与并入消息:D 里的中断标记、本地命令输出不判 STALE;没见过的提问、并入消息(开发包形态与读历史形态)仍判 STALE', async () => {
  const sid = rid(); const b = builders(sid); const [u1, a1, u2, tu, tr, att, q, a2, it, lo] = Array.from({ length: 10 }, rid);
  const recs = [b.user(u1, null, '1'), b.asst(a1, u1, '1'), b.user(u2, a1, '2'), b.tool(tu, u2, 'toolu_v'), b.result(tr, tu, 'toolu_v'),
    b.queued(att, tr, q, '并入'), b.asst(a2, att, '2'), b.user(it, a2, [{ type: 'text', text: '[Request interrupted by user]' }]),
    b.user(lo, it, '<local-command-stdout>x</local-command-stdout>')];
  const msgs = await sdkRead(sid, recs);
  const inL = new Set(L(msgs).map((m) => m.uuid));
  assert.ok(inL.has(it) && inL.has(lo) && inL.has(q), '前提:中断标记、本地命令输出、并入消息都在当前分支里(都落在 D 中)');
  // 读历史形态:并入是 steered:true 的 user 消息,uuid 为附件自己的编号、steerUuid 为并入编号
  const viewOf = (ms) => L(ms).map((m) => (m.isQueuedCommand ? { uuid: att, type: 'user', steered: true, steerUuid: q } : { uuid: m.uuid, type: m.type }));
  const plan = (seen, displayed) => br.planNativeRewind({ records: recs, sdkMessages: msgs, displayed: displayed ?? displayedOf(msgs), params: { uuid: u2 }, seenUuids: seen });
  // 页面见过目标与并入(没见过中断标记、本地命令输出)→ 不判 STALE
  assert.equal(plan([u2, q]).ok, true);
  assert.equal(plan([u2, att], viewOf(msgs)).ok, true);
  assert.equal(plan([u2, q], viewOf(msgs)).ok, true);
  // 没见过并入消息 → STALE(两种形态都认)
  isErr(plan([u2]), E.stale);
  isErr(plan([u2], viewOf(msgs)), E.stale);
  // 没见过提问 → STALE
  isErr(plan([q]), E.stale);
  isErr(plan([att], viewOf(msgs)), E.stale);
});

console.log('[3.1.4 classifyRewindFailure]');
await check('表格逐行、优先级、反例;detail 取 errors[0] 前 300 个字符(不切断代理对);参数缺省 → 未确认', () => {
  const T = {
    REJ: ['SESSION_REWIND_REJECTED', '命令行拒绝了这次回退:要丢弃的部分含有这一轮之外的内容,对话保持原样'],
    MIS: ['SESSION_REWIND_MISMATCH', '命令行与 CC-GUI 对当前对话的判断不一致,没有回退,对话保持原样'],
    UNS: ['SESSION_REWIND_UNSUPPORTED', '当前命令行版本不支持原生回退(需要 2.1.318 或更新),请升级命令行,对话保持原样'],
    UNC: ['SESSION_REWIND_UNCONFIRMED', '命令行没有确认这次回退,对话保持原样,请稍后再试'],
  };
  const want = ([code, error], detail) => ({ status: 409, code, error, ...(detail === undefined ? {} : { detail }) });
  const rej = `Resume rejected by --resume-drops-turn: ${'长'.repeat(400)}`;
  assert.deepEqual(br.classifyRewindFailure({ resultErrors: [rej] }), want(T.REJ, rej.slice(0, 300)));
  const emoji = `Resume rejected by --resume-drops-turn: ${String.fromCodePoint(0x1F600).repeat(300)}`;
  const d = br.classifyRewindFailure({ resultErrors: [emoji] }).detail;
  const tail = d.charCodeAt(d.length - 1);
  assert.equal(Array.from(d).length, 300); assert.ok(!(tail >= 0xD800 && tail <= 0xDBFF), '末尾不留半个代理对');
  const nomsg = 'No message found with message.uuid of: abc';
  assert.deepEqual(br.classifyRewindFailure({ resultErrors: [nomsg], forkAtBeforeLastSegment: true }), { ...E.compact });
  assert.deepEqual(br.classifyRewindFailure({ resultErrors: [nomsg], forkAtBeforeLastSegment: false }), want(T.MIS));
  assert.deepEqual(br.classifyRewindFailure({ errorText: "error: unknown option '--resume-session-at'" }), want(T.UNS));
  assert.deepEqual(br.classifyRewindFailure({ stderrTail: "x\nerror: unknown option '--resume-drops-turn'\n" }), want(T.UNS));
  assert.deepEqual(br.classifyRewindFailure({ resultErrors: ["unknown option '--resume-session-at'"] }), want(T.UNS));
  assert.deepEqual(br.classifyRewindFailure({ errorText: "error: unknown option '--foo'", stderrTail: 'resume-session-at' }), want(T.UNC), '两个线索分在不同来源不算');
  assert.deepEqual(br.classifyRewindFailure({ resultErrors: ['Resume rejected by --resume-drops-turn: x'], errorText: "unknown option '--resume-drops-turn'" }), want(T.REJ, 'Resume rejected by --resume-drops-turn: x'));
  assert.deepEqual(br.classifyRewindFailure({ resultErrors: ['boom'] }), want(T.UNC));
  assert.deepEqual(br.classifyRewindFailure(), want(T.UNC));
  assert.deepEqual(br.classifyRewindFailure({ resultErrors: [42, 'Resume rejected by --resume-drops-turn: y'] }), want(T.UNC), 'errors[0] 不是字符串时不按第二条判');
});

// ── 取样部分 ─────────────────────────────────────────────────────────────
const SPIKE = [process.env.R217_SPIKE_OUT, path.join(ROOT, '.devflow', 'r217-native-spike', 'out'), path.join(ROOT, '..', '..', '..', '.devflow', 'r217-native-spike', 'out')]
  .filter(Boolean).find((d) => fs.existsSync(path.join(d, 'N0.transcript.jsonl')));
async function spike(name) {
  const text = fs.readFileSync(path.join(SPIKE, `${name}.transcript.jsonl`), 'utf8');
  const recs = parseLines(text);
  const sid = recs.find((r) => r && typeof r.sessionId === 'string').sessionId;
  return { recs, sid, msgs: await sdkRead(sid, recs, text), text };
}
if (!SPIKE) {
  console.log('  SKIP 取样部分:找不到 .devflow/r217-native-spike/out(可用 R217_SPIKE_OUT 指定)');
} else {
  console.log(`[取样] ${SPIKE}`);
  await check('① 没有分支的真机会话(N0、X1、I0、F0、C0、PT0、TB0、TT0、V0):hiddenUuids 为空,输出就是输入', async () => {
    for (const n of ['N0', 'X1', 'I0', 'F0', 'C0', 'PT0', 'TB0', 'TT0', 'V0']) {
      const s = await spike(n);
      assert.ok(Array.isArray(s.msgs) && s.msgs.length > 0, `${n}:开发包应读到消息`);
      const r = br.branchFilter(s.recs, { sdkMessages: s.msgs });
      assert.equal(r.hiddenUuids.size, 0, `${n}:不应去掉 ${sorted(r.hiddenUuids)}`);
      assert.equal(r.records, s.recs, n);
    }
  });
  await check('② 回退后发过消息的会话:最后一段剩下的普通对话记录 = 其中在开发包当前分支里的那些;去掉的都不在分支里', async () => {
    for (const n of ['N1-after-rollback-send', 'N3-after-multi-unvalidated', 'F2-after-unvalidated', 'I1-after', 'C1-after', 'TB1-after']) {
      const s = await spike(n);
      const U = new Set(s.msgs.map((m) => m.uuid));
      const r = br.branchFilter(s.recs, { sdkMessages: s.msgs });
      assert.deepEqual(sorted(lastSegConv(r.records)), sorted(lastSegConv(s.recs).filter((u) => U.has(u))), n);
      assert.ok([...r.hiddenUuids].every((u) => !U.has(u)), `${n}:去掉的记录不该在分支里`);
      console.log(`       ${n}:去掉 ${r.hiddenUuids.size} 条`);
    }
  });
  await check('③ 取样里每个截断形态:planNativeRewind 的种类、回退点、validated 与实测参数一致', async () => {
    const C = [
      ['N0', { uuid: 'c3c3c3c3-0000-4000-8000-000000000003' }, 'turn', 'fcf4453e-adf7-49e9-b1f0-afe1cdbbd396', true, 'RN-a/RN-b 带校验接受'],
      ['N0', { uuid: 'c3c3c3c3-0000-4000-8000-000000000002' }, 'turn', '62e9117a-7435-41ae-a4ab-d9424572d03b', false, 'RN-c 带校验被拒、RN-d 不带接受'],
      ['N0', { uuid: 'c3c3c3c3-0000-4000-8000-000000000001' }, 'first', null, false, 'RN-e 第一条之前没有回退点'],
      ['F0', { uuid: 'd4d4d4d4-0000-4000-8000-000000000002' }, 'turn', '40f45a74-d574-48a7-b4c0-4708e332a0a1', false, 'RF-a 带校验被拒、RF-d 不带接受'],
      ['F0', { uuid: 'd4d4d4d4-0000-4000-8000-000000000003' }, 'fold', '26efb30e-a750-45b5-9a25-84cec4d25e3d', false, 'RF-b 并入编号'],
      ['F0', { uuid: '315b8773-9aba-4d8a-8587-aebfd331e9e0' }, 'fold', '26efb30e-a750-45b5-9a25-84cec4d25e3d', false, 'RF-c 附件编号'],
      ['I0', { uuid: 'e5e5e5e5-0000-4000-8000-000000000002' }, 'turn', '5241817f-5050-47c8-af95-0d712fa9f5a8', true, 'RI-a 带校验接受'],
      ['C0', { uuid: 'f6f6f6f6-0000-4000-8000-000000000003' }, 'turn', '220e02a4-f41c-403e-a36b-74460eeacb8a', true, 'RC-a 带校验接受'],
      ['C0', { uuid: 'f6f6f6f6-0000-4000-8000-000000000002' }, 409, null, false, 'RC-b/RC-c 压缩命令本身被拒'],
      ['TB0', { toolUseId: 'toolu_spk_1' }, 'before-tool', '4f305139-7a8f-49e9-bb62-311533524000', false, 'RTB-c/TB3 接受'],
      ['TT0', { toolUseId: 'toolu_spk_1' }, 'before-tool', '035481d3-e868-46f0-bc58-a63cc6e18fdb', false, 'TT-cut-before-message'],
      ['V0', { uuid: '07070707-0000-4000-8000-000000000004' }, 'turn', 'cb29b295-b0c2-46e0-bd56-d6de00a1fc9c', true, 'RV-a(2.1.318)接受'],
      ['V0', { uuid: '07070707-0000-4000-8000-000000000003' }, 'turn', '0cccb308-d731-4534-be60-4590d9d91dd9', false, 'RV-b 带校验被拒'],
    ];
    for (const [n, params, kind, at, validated, why] of C) {
      const s = await spike(n);
      const r = br.planNativeRewind({ records: s.recs, sdkMessages: s.msgs, displayed: displayedOf(s.msgs), params });
      if (kind === 409) { isErr(r, E.compact); continue; }
      const anchor = params.uuid;
      assert.deepEqual(pick(r, ['ok', 'kind', 'forkAtUuid', 'validated', 'dropsTurnUuid']), { ok: true, kind, forkAtUuid: at, validated, dropsTurnUuid: validated ? anchor : null }, `${n} ${JSON.stringify(params)}(${why})`);
    }
  });
  await check('④ 约 50MB 会话(N0 打头 + 2000 轮「短提问 + 24KB 回复」):hiddenUuids 为空、末端是最后一条回复', async () => {
    const s = await spike('N0');
    const leaf0 = br.leafUuidOf(s.msgs);
    const base = s.recs.find((r) => r && r.type === 'user' && r.cwd);
    const parts = [s.text.endsWith('\n') ? s.text : `${s.text}\n`];
    let parent = leaf0; let last = null; const big = 'x'.repeat(24 * 1024);
    for (let k = 1; k <= 2000; k++) {
      const u = rid(); const a = rid();
      parts.push(`${JSON.stringify({ ...base, uuid: u, parentUuid: parent, promptId: rid(), timestamp: ts(), message: { role: 'user', content: `BIG ${k}` } })}\n`);
      parts.push(`${JSON.stringify({ parentUuid: u, isSidechain: false, type: 'assistant', uuid: a, timestamp: ts(), sessionId: s.sid, cwd: base.cwd, message: { id: `msg_big_${k}_${a}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: big }] } })}\n`);
      parent = a; last = a;
    }
    const text = parts.join('');
    const t0 = Date.now(); const recs = parseLines(text); const tParse = Date.now() - t0;
    const t1 = Date.now(); const msgs = await sdkRead(s.sid, recs, text); const tSdk = Date.now() - t1;
    const t2 = Date.now(); const r = br.branchFilter(recs, { sdkMessages: msgs }); const tFilter = Date.now() - t2;
    console.log(`       ${(text.length / 1048576).toFixed(1)}MB ${recs.length} 行:解析 ${tParse}ms,开发包 ${tSdk}ms,筛选 ${tFilter}ms`);
    assert.ok(text.length > 45 * 1048576);
    assert.equal(r.hiddenUuids.size, 0); assert.equal(r.leafUuid, last); assert.equal(r.records, recs);
  });
}

console.log('[读当前分支的精简形态(session-reader.js 的缓存只存用到的字段)]');
function consumersOf(recs, msgs) {
  const shape = (f) => ({ uuids: f.records.map((r) => r?.uuid ?? null), hidden: sorted(f.hiddenUuids), leaf: f.leafUuid });
  const out = { failure: br.sdkReadFailureOf(recs, msgs), leaf: br.leafUuidOf(msgs), foreign: br.sdkBranchForeignTo(recs, msgs), hasPrompt: br.branchHasPrompt(recs, msgs), filter: shape(br.branchFilter(recs, { sdkMessages: msgs })), plans: [] };
  const leaf = br.leafUuidOf(msgs);
  for (const r of recs) {
    if (!r || typeof r.uuid !== 'string') continue;
    const point = { v: 1, forkAtUuid: r.uuid, leafUuid: leaf };
    out.plans.push(br.isRewindPointLive(point, recs, msgs), shape(br.branchFilter(recs, { sdkMessages: msgs, rewindPoint: point })));
    out.plans.push(br.planNativeRewind({ records: recs, sdkMessages: msgs, params: { uuid: r.uuid } }));
    if (typeof r.timestamp === 'string') out.plans.push(br.planNativeRewind({ records: recs, sdkMessages: msgs, params: { fromTimestamp: r.timestamp } }));
    for (const blk of Array.isArray(r.message?.content) ? r.message.content : []) if (blk?.type === 'tool_use') out.plans.push(br.planNativeRewind({ records: recs, sdkMessages: msgs, params: { toolUseId: blk.id } }));
  }
  return out;
}
await check('本文件各夹具经 readCurrentBranch 得到的精简结果:各调用方(筛选、末端、读取失败、不属于、有无提问、回退点有效性、三种锚点的回退计划)与开发包原样结果逐字段相同', async () => {
  assert.ok(seenReads.length >= 10, `前提:应收集到本文件的夹具,实际 ${seenReads.length} 份`);
  for (const { recs, msgs } of seenReads) {
    const slim = await reader.readCurrentBranch(rid(), recs, undefined, { sdkRead: async () => msgs });
    if (slim === null) { assert.equal(br.sdkBranchForeignTo(recs, msgs), true, '只有判成不属于时才是 null'); continue; }
    assert.deepEqual(consumersOf(recs, slim), consumersOf(recs, msgs));
  }
});

fs.rmSync(home, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r217-branch: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
