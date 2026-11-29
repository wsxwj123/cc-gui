// r217-native-rollback 纯函数验收 A2、A3、A6、A7:直接导入接口 3.7 列出的导出函数(只调用,不读源码),不开页面、不起后端。
// 期望的「当前分支」一律由开发包 getSessionMessages 求(接口 3.0.3 以它为准),夹具会话写在本套件隔离家目录里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { seedSession, uniqueTag, rid, ISO, dataRoot } from './helpers/fixtures.mjs';
import { loadServer, sdkMessages, recsOf, nonSystem, displayedOf, buildSession, withEnv } from './helpers/pure.mjs';

const T = (n) => ISO(2, n);
const build = (fn) => buildSession(seedSession, uniqueTag, fn);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ───────────────────────── A2 branchFilter ─────────────────────────
test('A2 branchFilter:无分支原样输出;终端回退过的废弃分支(含其后代)被去掉且无编号记录全保留;压缩之前不去;有效回退点去掉后代;链断开(parentUuid 为空 / 悬空)的记录不去;读开发包失败(null 或两次都 0 条)一条不去', async () => {
  const mod = await loadServer('server/utils/session-branch.js');
  const bad = [];
  const run = async (name, s, extra, check) => {
    const sdk = await sdkMessages(s.ctx);
    const recs = recsOf(s.ctx);
    const r = mod.branchFilter(recs, { sdkMessages: sdk, rewindPoint: null, ...extra });
    check(r, recs, sdk, (m) => bad.push(`${name}:${m}`));
  };
  // 1. 没有分支
  const plain = build((mk, c) => { const [u1, a1, u2, a2] = [rid(), rid(), rid(), rid()];
    return { u1, a1, u2, a2, recs: [{ type: 'summary', summary: 'A2', leafUuid: a2 }, mk.user(u1, null, '问1', T(1)), mk.asst(a1, u1, '答1', T(2)), mk.user(u2, a1, '问2', T(3)), mk.asst(a2, u2, '答2', T(4)), { type: 'last-prompt', lastPrompt: '问2', sessionId: c.sid }] }; });
  await run('没有分支', plain, {}, (r, recs, sdk, fail) => {
    if (!sameJson(r.records, recs)) fail('输出应与输入逐条相同');
    if (!(r.hiddenUuids instanceof Set) || r.hiddenUuids.size !== 0) fail(`hiddenUuids 应为空集合,实际 ${JSON.stringify([...(r.hiddenUuids || [])])}`);
    if (r.leafUuid !== plain.a2) fail(`leafUuid 应为最后一条 ${plain.a2},实际 ${r.leafUuid}`);
  });
  // 2. 终端里回退过:u2/a2 是旧分支(带一条 progress 后代),u2b/a2b 是新分支;两个无编号记录夹在中间
  const br = build((mk, c) => { const [u1, a1, u2, a2, pg, u2b, a2b] = [rid(), rid(), rid(), rid(), rid(), rid(), rid()];
    const progress = { ...c.base, type: 'progress', uuid: pg, parentUuid: a2, timestamp: T(5), data: { type: 'hook_progress' } };
    return { u1, a1, u2, a2, pg, u2b, a2b, recs: [{ type: 'summary', summary: 'A2', leafUuid: a2b }, mk.user(u1, null, '问1', T(1)), mk.asst(a1, u1, '答1', T(2)), mk.user(u2, a1, '旧分支问', T(3)), mk.asst(a2, u2, '旧分支答', T(4)), progress,
      { type: 'custom-title', customTitle: '夹在中间的标题', sessionId: c.sid }, mk.user(u2b, a1, '新分支问', T(6)), mk.asst(a2b, u2b, '新分支答', T(7)), { type: 'last-prompt', lastPrompt: '新分支问', sessionId: c.sid }] }; });
  await run('废弃分支', br, {}, (r, recs, sdk, fail) => {
    const gone = new Set([br.u2, br.a2, br.pg]);
    if (!sameJson(r.records, recs.filter((x) => !gone.has(x.uuid)))) fail(`应只去掉旧分支的问、答与其后代 progress,顺序不变、无编号记录(summary / custom-title / last-prompt)全保留;实际剩 ${r.records.length} 条`);
    if (!sameJson([...r.hiddenUuids].sort(), [...gone].sort())) fail(`hiddenUuids 应为旧分支 3 条,实际 ${JSON.stringify([...r.hiddenUuids])}`);
    if (r.leafUuid !== br.a2b) fail(`leafUuid 应为新分支末端 ${br.a2b},实际 ${r.leafUuid}`);
  });
  // 3. 压缩:压缩边界之前即使有不在当前分支里的记录也一律不去掉
  const cp = build((mk) => { const [u1, a1, u2old, a2old, u2, a2, bd, sm, u3, a3] = Array.from({ length: 10 }, rid);
    return { u2old, recs: [mk.user(u1, null, '问1', T(1)), mk.asst(a1, u1, '答1', T(2)), mk.user(u2old, a1, '压缩前旧分支问', T(3)), mk.asst(a2old, u2old, '压缩前旧分支答', T(4)), mk.user(u2, a1, '问2', T(5)), mk.asst(a2, u2, '答2', T(6)),
      mk.boundary(bd, T(7)), mk.summary(sm, bd, T(8)), mk.user(u3, sm, '压缩后问', T(9)), mk.asst(a3, u3, '压缩后答', T(10))] }; });
  await run('压缩之前', cp, {}, (r, recs, sdk, fail) => { if (!sameJson(r.records, recs)) fail(`压缩边界之前的记录一条都不应去掉;实际 ${r.records.length}/${recs.length} 条`); if (r.hiddenUuids.size) fail('hiddenUuids 应为空'); });
  // 4. 有效回退点:forkAt 之后的全部后代去掉(不论在不在开发包列表里)
  const point = (s, over = {}) => ({ v: 1, sessionId: s.ctx.sid, projectHash: s.ctx.hash, targetUuid: s.u2, kind: 'turn', forkAtUuid: s.a1, dropsTurnUuid: s.u2, leafUuid: s.a2, createdAt: Date.now(), ...over });
  await run('有效回退点', plain, { rewindPoint: point(plain) }, (r, recs, sdk, fail) => {
    const gone = new Set([plain.u2, plain.a2]);
    if (!sameJson(r.records, recs.filter((x) => !gone.has(x.uuid)))) fail(`应去掉回退点 ${plain.a1} 之后的问2、答2,无编号记录保留;实际剩 ${r.records.length} 条`);
    if (!sameJson([...r.hiddenUuids].sort(), [...gone].sort())) fail(`hiddenUuids 应为 {问2,答2},实际 ${JSON.stringify([...r.hiddenUuids])}`);
  });
  await run('末端对不上的回退点', plain, { rewindPoint: point(plain, { leafUuid: rid() }) }, (r, recs, sdk, fail) => { if (!sameJson(r.records, recs)) fail('回退点记的末端与当前末端不符时应忽略,输出与输入相同'); });
  await run('回退点指向文件里没有的记录', plain, { rewindPoint: point(plain, { forkAtUuid: rid() }) }, (r, recs, sdk, fail) => { if (!sameJson(r.records, recs)) fail('forkAt 不是文件里的记录时应忽略,输出与输入相同'); });
  // 5. 开发包读取失败:一条都不去掉,有回退点也按无效忽略
  const recs = recsOf(br.ctx);
  const r5 = mod.branchFilter(recs, { sdkMessages: null, rewindPoint: point(plain) });
  if (!sameJson(r5.records, recs)) bad.push('sdkMessages 为 null:一条都不应去掉(回退点也按无效忽略)');
  if (r5.hiddenUuids.size) bad.push('sdkMessages 为 null:hiddenUuids 应为空');
  // 6. 链断开(接口 3.0.3 第 3 步):parentUuid 为空、或指向文件里没有的编号、往上走到头也碰不到当前分支的记录不算旁支,不去掉;同一份文件里真正挂在当前分支上的旧分支照常去掉
  const orph = build((mk) => { const [o1, o1a, d1, d1a, u1, a1, ou2, oa2, u2, a2] = Array.from({ length: 10 }, rid);
    return { o1, o1a, d1, d1a, ou2, oa2, recs: [mk.user(o1, null, '断链问', T(1)), mk.asst(o1a, o1, '断链答', T(2)), mk.user(d1, rid(), '悬空问', T(3)), mk.asst(d1a, d1, '悬空答', T(4)),
      mk.user(u1, null, '问1', T(5)), mk.asst(a1, u1, '答1', T(6)), mk.user(ou2, a1, '旧分支问', T(7)), mk.asst(oa2, ou2, '旧分支答', T(8)), mk.user(u2, a1, '新分支问', T(9)), mk.asst(a2, u2, '新分支答', T(10))] }; });
  await run('链断开的记录', orph, {}, (r, recs, sdk, fail) => {
    const gone = new Set([orph.ou2, orph.oa2]);
    if (!sameJson(r.records, recs.filter((x) => !gone.has(x.uuid)))) fail(`parentUuid 为空 / 指向不存在编号的 4 条记录必须保留,只去掉挂在当前分支上的旧分支 2 条;实际剩 ${r.records.length}/${recs.length} 条,被去掉的是 ${JSON.stringify(recs.filter((x) => x.uuid && !r.records.some((y) => y && y.uuid === x.uuid)).map((x) => x.uuid))}`);
    if (!sameJson([...r.hiddenUuids].sort(), [...gone].sort())) fail(`hiddenUuids 应只有旧分支 2 条,实际 ${JSON.stringify([...r.hiddenUuids])}`);
  });
  // 7. 开发包两次都读到 0 条而有对话(以空数组表示读不到):一条都不去掉,看起来有效的回退点也按无效忽略
  const r7 = mod.branchFilter(recs, { sdkMessages: [], rewindPoint: point(plain) });
  if (!sameJson(r7.records, recs)) bad.push('sdkMessages 为空数组(两次都读到 0 条):一条都不应去掉');
  if (r7.hiddenUuids.size) bad.push('sdkMessages 为空数组:hiddenUuids 应为空');
  expect(bad, `A2 不符之处:\n${bad.join('\n')}`).toEqual([]);
});

// ───────────────────────── A3 planNativeRewind ─────────────────────────
const E_BEFORE_COMPACT = '这条消息在最近一次压缩之前,命令行只能从压缩之后续接,对话保持原样';
const E_AMBIG = '会话里有多条记录用了这个编号,为免截错没有裁剪';
const E_STALE = '会话里有页面还没显示的新内容,请重新打开这个会话后再回退';
test('A3 planNativeRewind:单轮 / 跨多轮 / 含并入 / fold / before-tool / first / absent 的种类、回退点、validated、丢弃条数;压缩之前、重复编号、页面没显示的新消息各回确切的 409', async () => {
  const mod = await loadServer('server/utils/session-branch.js');
  const bad = [];
  const plan = async (s, params, seen, tweak) => {
    const sdk0 = await sdkMessages(s.ctx);
    const sdk = tweak ? tweak(sdk0) : sdk0;
    const L = nonSystem(sdk);
    const r = mod.planNativeRewind({ records: recsOf(s.ctx), sdkMessages: sdk, displayed: displayedOf(sdk), params, seenUuids: seen });
    return { r, L, dropped: (uuid) => L.length - L.findIndex((m) => m.uuid === uuid), leaf: L[L.length - 1].uuid };
  };
  const want = (name, r, exp) => { for (const [k, v] of Object.entries(exp)) { if (r[k] !== v) bad.push(`${name}:${k} 应为 ${JSON.stringify(v)},实际 ${JSON.stringify(r[k])}`); } };
  const wantErr = (name, r, status, code, error) => { if (!(r && r.ok === false && r.status === status && r.code === code && r.error === error)) bad.push(`${name}:应 ${status} ${code}「${error}」,实际 ${JSON.stringify(r)}`); };
  const three = build((mk) => { const ids = Array.from({ length: 6 }, rid); const [u1, a1, u2, a2, u3, a3] = ids;
    return { u1, a1, u2, a2, u3, a3, recs: [mk.user(u1, null, '问1', T(1)), mk.asst(a1, u1, '答1', T(2)), mk.user(u2, a1, '问2', T(3)), mk.asst(a2, u2, '答2', T(4)), mk.user(u3, a2, '问3', T(5)), mk.asst(a3, u3, '答3', T(6))] }; });
  // 单轮:回退最后一轮
  let p = await plan(three, { uuid: three.u3 }, [three.u3]);
  want('单轮', p.r, { ok: true, kind: 'turn', targetUuid: three.u3, forkAtUuid: three.a2, dropsTurnUuid: three.u3, validated: true, droppedEntries: 2, leafUuid: three.a3 });
  // 跨多轮:回退第二轮,第三轮也在丢弃段里
  p = await plan(three, { uuid: three.u2 }, [three.u2, three.u3]);
  want('跨多轮', p.r, { ok: true, kind: 'turn', targetUuid: three.u2, forkAtUuid: three.a1, dropsTurnUuid: null, validated: false, droppedEntries: 4 });
  // first:第一条提问
  p = await plan(three, { uuid: three.u1 }, [three.u1, three.u2, three.u3]);
  want('first', p.r, { ok: true, kind: 'first', forkAtUuid: null, dropsTurnUuid: null, validated: false, droppedEntries: 6 });
  // absent:编号哪里都没有
  const ghost = rid();
  p = await plan(three, { uuid: ghost }, undefined);
  want('absent', p.r, { ok: true, kind: 'absent', targetUuid: ghost, forkAtUuid: null, dropsTurnUuid: null, validated: false, droppedEntries: 0 });
  // 页面没显示的新用户消息 → SESSION_VIEW_STALE;给全了则通过
  p = await plan(three, { uuid: three.u2 }, [three.u2]);
  wantErr('页面缺第三条', p.r, 409, 'SESSION_VIEW_STALE', E_STALE);
  p = await plan(three, { uuid: three.u2 }, undefined);
  if (!(p.r && p.r.ok === true)) bad.push(`没给 seenUuids 时不查页面可见性,应成功,实际 ${JSON.stringify(p.r)}`);
  // 重复编号:开发包列表里同一编号的提问出现两次
  p = await plan(three, { uuid: three.u2 }, [three.u2, three.u3], (sdk) => { const i = sdk.findIndex((m) => m.uuid === three.u2); return [...sdk.slice(0, i + 1), sdk[i], ...sdk.slice(i + 1)]; });
  wantErr('重复编号', p.r, 409, 'SESSION_ANCHOR_AMBIGUOUS', E_AMBIG);
  // 并入:工具边界处并入一条消息(附件),回退并入的那条 = fold,回退它所在的整轮 = turn 但不交给命令行校验
  const q = rid();
  const fold = build((mk) => { const [u1, a1, u2, tu, tr, att, a2] = Array.from({ length: 7 }, rid);
    return { u1, a1, u2, tr, att, a2, recs: [mk.user(u1, null, '问1', T(1)), mk.asst(a1, u1, '答1', T(2)), mk.user(u2, a1, '问2', T(3)), mk.toolUse(tu, u2, 'toolu_fold1', T(4)), mk.toolResult(tr, tu, 'toolu_fold1', T(5)), mk.queued(att, tr, q, '回合中并入的话', T(6)), mk.asst(a2, att, '答2', T(7))] }; });
  p = await plan(fold, { uuid: q }, undefined);
  want('fold', p.r, { ok: true, kind: 'fold', targetUuid: q, forkAtUuid: fold.tr, dropsTurnUuid: null, validated: false }); // 接口 3.1.2:fold 的 targetUuid = 请求的 uuid 原样
  p = await plan(fold, { uuid: fold.u2 }, undefined);
  want('含并入的整轮', p.r, { ok: true, kind: 'turn', forkAtUuid: fold.a1, dropsTurnUuid: null, validated: false });
  // before-tool:并行工具调用,同一 message.id 的三条回复记录;回退点 = 这条回复最早那条记录的 parentUuid
  const bt = build((mk) => { const [u1, a1, u2, r1, r2, r3, t1, t2, a2] = Array.from({ length: 9 }, rid); const M = `msg_${rid()}`;
    return { u2, r1, recs: [mk.user(u1, null, '问1', T(1)), mk.asst(a1, u1, '答1', T(2)), mk.user(u2, a1, '问2', T(3)), mk.asst(r1, u2, '先说一句', T(4), M), mk.toolUse(r2, r1, 'toolu_pa', T(5), M), mk.toolUse(r3, r2, 'toolu_pb', T(6), M),
      mk.toolResult(t1, r3, 'toolu_pa', T(7)), mk.toolResult(t2, t1, 'toolu_pb', T(8)), mk.asst(a2, t2, '答2', T(9))] }; });
  p = await plan(bt, { toolUseId: 'toolu_pb' }, undefined);
  want('before-tool', p.r, { ok: true, kind: 'before-tool', forkAtUuid: bt.u2, dropsTurnUuid: null, validated: false, droppedEntries: p.dropped(bt.r1) });
  // 压缩:压缩之前的非第一条提问 → 409;压缩之前的第一条提问 → first
  const cmp = build((mk) => { const [u1, a1, u2, a2, bd, sm, u3, a3] = Array.from({ length: 8 }, rid);
    return { u1, u2, recs: [mk.user(u1, null, '问1', T(1)), mk.asst(a1, u1, '答1', T(2)), mk.user(u2, a1, '问2', T(3)), mk.asst(a2, u2, '答2', T(4)), mk.boundary(bd, T(5)), mk.summary(sm, bd, T(6)), mk.user(u3, sm, '压缩后问', T(7)), mk.asst(a3, u3, '压缩后答', T(8))] }; });
  p = await plan(cmp, { uuid: cmp.u2 }, undefined);
  wantErr('压缩之前', p.r, 409, 'SESSION_REWIND_BEFORE_COMPACT', E_BEFORE_COMPACT);
  p = await plan(cmp, { uuid: cmp.u1 }, undefined);
  want('压缩之前的第一条', p.r, { ok: true, kind: 'first', forkAtUuid: null });
  expect(bad, `A3 不符之处:\n${bad.join('\n')}`).toEqual([]);
});

// ───────────────────────── A6 classifyRewindFailure ─────────────────────────
test('A6 classifyRewindFailure:接口 3.1.4 表格逐行(拒绝带 detail 前 300 字、压缩之前与不一致、旧版本、其余未确认),优先级与「看起来像但不是」的反例', async () => {
  const mod = await loadServer('server/utils/session-branch.js');
  const E = {
    REJ: '命令行拒绝了这次回退:要丢弃的部分含有这一轮之外的内容,对话保持原样',
    COMPACT: '这条消息在最近一次压缩之前,命令行只能从压缩之后续接,对话保持原样',
    MISMATCH: '命令行与 CC-GUI 对当前对话的判断不一致,没有回退,对话保持原样',
    UNSUP: '当前命令行版本不支持原生回退(需要 2.1.318 或更新),请升级命令行,对话保持原样',
    UNCONF: '命令行没有确认这次回退,对话保持原样,请稍后再试',
  };
  const long = `Resume rejected by --resume-drops-turn: ${'长'.repeat(400)}`;
  const nomsg = 'No message found with message.uuid of: 00000000-0000-4000-8000-000000000001';
  const base = { resultErrors: [], errorText: '', stderrTail: '', forkAtBeforeLastSegment: false };
  const rows = [
    ['拒绝(带 detail 前 300 字)', { ...base, resultErrors: [long] }, { status: 409, code: 'SESSION_REWIND_REJECTED', error: E.REJ, detail: long.slice(0, 300) }],
    ['找不到消息且回退点在压缩之前', { ...base, resultErrors: [nomsg], forkAtBeforeLastSegment: true }, { status: 409, code: 'SESSION_REWIND_BEFORE_COMPACT', error: E.COMPACT }],
    ['找不到消息且回退点不在压缩之前', { ...base, resultErrors: [nomsg] }, { status: 409, code: 'SESSION_REWIND_MISMATCH', error: E.MISMATCH }],
    ['旧版本:报错文字含 unknown option 与 resume-session-at', { ...base, errorText: "error: unknown option '--resume-session-at'" }, { status: 409, code: 'SESSION_REWIND_UNSUPPORTED', error: E.UNSUP }],
    ['旧版本:标准错误尾部含 unknown option 与 resume-drops-turn', { ...base, stderrTail: "error: unknown option '--resume-drops-turn'\n" }, { status: 409, code: 'SESSION_REWIND_UNSUPPORTED', error: E.UNSUP }],
    ['旧版本:结果文字(errors[0])里含 unknown option', { ...base, resultErrors: ["unknown option '--resume-session-at'"] }, { status: 409, code: 'SESSION_REWIND_UNSUPPORTED', error: E.UNSUP }],
    ['其余拒绝', { ...base, resultErrors: ['boom'] }, { status: 409, code: 'SESSION_REWIND_UNCONFIRMED', error: E.UNCONF }],
    ['什么线索都没有(20 秒没结论)', { ...base }, { status: 409, code: 'SESSION_REWIND_UNCONFIRMED', error: E.UNCONF }],
    ['反例:unknown option 但不是回退相关的选项', { ...base, errorText: "error: unknown option '--foo'" }, { status: 409, code: 'SESSION_REWIND_UNCONFIRMED', error: E.UNCONF }],
    ['优先级:拒绝前缀与 unknown option 同时出现,按拒绝', { ...base, resultErrors: ['Resume rejected by --resume-drops-turn: x'], errorText: "unknown option '--resume-drops-turn'" }, { status: 409, code: 'SESSION_REWIND_REJECTED', error: E.REJ, detail: 'Resume rejected by --resume-drops-turn: x' }],
  ];
  const bad = [];
  for (const [name, input, exp] of rows) {
    const got = mod.classifyRewindFailure(input);
    const ok = got && got.status === exp.status && got.code === exp.code && got.error === exp.error && (exp.detail === undefined ? got.detail === undefined : got.detail === exp.detail);
    if (!ok) bad.push(`${name}:应 ${JSON.stringify(exp).slice(0, 200)},实际 ${JSON.stringify(got).slice(0, 200)}`);
  }
  expect(bad, `A6 不符之处:\n${bad.join('\n')}`).toEqual([]);
});

// ───────────────────────── A7 回退点模块 ─────────────────────────
test('A7 回退点模块:会话编号不合格不拼路径;写 / 读 / 删往返、权限 0600 / 0700、不留临时文件;文件级有效性逐字段', async () => {
  const home = path.join(dataRoot(), 'pure-a7', uniqueTag());
  fs.mkdirSync(home, { recursive: true });
  await withEnv({ HOME: home, USERPROFILE: home }, async () => {
    const mod = await loadServer('server/services/rewind-points.js');
    const sid = rid();
    const bad = [];
    for (const s of ['', 'abc', '../etc/passwd', `${sid}/../x`, 'a b', null, undefined, 123]) { if (mod.rewindPointPath(s) !== null) bad.push(`rewindPointPath(${JSON.stringify(s)}) 应为 null,实际 ${mod.rewindPointPath(s)}`); }
    const want = path.join(home, '.claude-gui', 'rewind-points', `${sid}.json`);
    if (mod.rewindPointPath(sid) !== want) bad.push(`rewindPointPath(合法编号) 应为 ${want},实际 ${mod.rewindPointPath(sid)}`);
    const point = { v: 1, sessionId: sid, projectHash: '-tmp-x', targetUuid: rid(), kind: 'turn', forkAtUuid: rid(), dropsTurnUuid: rid(), leafUuid: rid(), createdAt: 1764000000000 };
    if (mod.readRewindPoint(sid) !== null) bad.push('没写过的会话,readRewindPoint 应为 null');
    await mod.writeRewindPoint(point);
    if (!sameJson(mod.readRewindPoint(sid), point)) bad.push(`写后读应得到同一份内容,实际 ${JSON.stringify(mod.readRewindPoint(sid))}`);
    const mode = (f) => (fs.statSync(f).mode & 0o777).toString(8);
    if (mode(want) !== '600') bad.push(`文件权限应为 600,实际 ${mode(want)}`);
    if (mode(path.dirname(want)) !== '700') bad.push(`目录权限应为 700,实际 ${mode(path.dirname(want))}`);
    const left = fs.readdirSync(path.dirname(want)).filter((n) => n !== `${sid}.json`);
    if (left.length) bad.push(`写完后目录里不应留临时文件,实际还有 ${left.join(',')}`);
    await mod.writeRewindPoint({ ...point, forkAtUuid: 'second-one' });
    if (mod.readRewindPoint(sid)?.forkAtUuid !== 'second-one') bad.push('再写一次应覆盖');
    await mod.deleteRewindPoint(sid);
    if (fs.existsSync(want) || mod.readRewindPoint(sid) !== null) bad.push('删除后文件应不在、读回 null');
    let threw = null; try { await mod.deleteRewindPoint(sid); } catch (e) { threw = e; }
    if (threw) bad.push(`重复删除不应抛错:${threw.message}`);
    const wf = (p) => mod.isRewindPointWellFormed(p, sid);
    const cases = [['完整合法', point, true], ['dropsTurnUuid 为 null', { ...point, dropsTurnUuid: null }, true], ['v 为 2', { ...point, v: 2 }, false], ['sessionId 与文件名不一致', { ...point, sessionId: rid() }, false],
      ['targetUuid 含空格', { ...point, targetUuid: 'bad id' }, false], ['forkAtUuid 为空串', { ...point, forkAtUuid: '' }, false], ['forkAtUuid 129 位', { ...point, forkAtUuid: 'a'.repeat(129) }, false],
      ['leafUuid 缺失', { ...point, leafUuid: undefined }, false], ['dropsTurnUuid 格式错', { ...point, dropsTurnUuid: 'x/y' }, false], ['整体为 null', null, false]];
    for (const [name, p, exp] of cases) { let got; try { got = wf(p); } catch (e) { got = `抛错:${e.message}`; } if (got !== exp) bad.push(`isRewindPointWellFormed ${name}:应为 ${exp},实际 ${got}`); }
    expect(bad, `A7 不符之处:\n${bad.join('\n')}`).toEqual([]);
  });
});
