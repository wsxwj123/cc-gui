// r215-rollback-pairing · 接口黑盒:合成会话记录 + 隔离后端,只依据接口约定 3.1–3.4。
// 用 bash run.sh 运行(它起隔离后端并导出 R215_ROOT)。每个用例一条独立会话(会话号与目录各自随机)。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WS, newCtx, randId, readSession, writeSession, sessionPath, backupsOf } from './helpers/env.mjs';
import { Sess, toolUse, text } from './helpers/sessions.mjs';
import { rollbackFlow } from './helpers/flow.mjs';

function mk() { const s = new Sess(WS, null); s.hash = `r215-api-${s.sid.slice(0, 8)}`; return s; }
function put(s) { writeSession(s.hash, s.sid, s.toText()); return s; }
const trimPrefix = (s, u) => s.prefixBefore(u) + s.titlesFrom(u);
async function run(ctx, bad, label, s, op, anchor, expected) {
  const r = await rollbackFlow(ctx, s, op, anchor, expected);
  for (const p of r.problems) bad.push(`${label}:${p}`);
  return r;
}
const done = (ctx, bad) => { assert.deepEqual(bad, [], `放行/内容核对不通过:\n${bad.join('\n')}`); assert.equal(ctx.noUnverified(), 0, '响应里不应再出现 SESSION_COMPATIBILITY_UNVERIFIED / "unverified"'); };

test('trim_没有结果的调用在保留部分末尾或废弃分支上_放行且保留部分逐字节原样', async () => {
  const ctx = newCtx(); const bad = [];
  { const s = mk(); s.user('API1A 问题一'); s.assistant(toolUse('toolu_a1end')); const u2 = s.user('API1B 问题二'); s.assistant(text('API1BR 回答二')); put(s);
    await run(ctx, bad, '末尾(uuid 锚点)', s, 'trim', u2, trimPrefix(s, u2)); }
  { const s = mk(); const u1 = s.user('API1C 问题'); s.assistant(toolUse('toolu_a1abn')); // 废弃分支:没有结果、没有子节点
    const y = s.assistant(text('API1CR 重试后的回答'), { parent: u1 }); s.user('API1D 第二问', y); s.assistant(text('API1DR 回答'));
    const u3 = s.user('API1E 第三问'); s.assistant(text('API1ER 回答')); put(s);
    await run(ctx, bad, '废弃分支(fromTimestamp 锚点)', s, 'trim', { fromTimestamp: s.tsOf(u3) }, trimPrefix(s, u3)); }
  done(ctx, bad);
});

test('trim_工具结果记录被裸换行截成几行_放行且坏行原样保留', async () => {
  const ctx = newCtx(); const bad = []; const s = mk();
  s.user('API2A 问题一'); s.assistant(toolUse('toolu_a2')); const rb = s.brokenResult('toolu_a2', 'API2');
  s.assistant(text('API2AR 坏行之后的回答'), { parent: rb }); s.user('API2B 问题二'); s.assistant(text('API2BR 回答'));
  const u3 = s.user('API2C 问题三'); s.assistant(text('API2CR 回答')); put(s);
  assert.ok(readSession(s.hash, s.sid).split('\n').length > s.entries.length + 1, '夹具自检:坏记录应占多行');
  await run(ctx, bad, '坏行', s, 'trim', u3, trimPrefix(s, u3));
  done(ctx, bad);
});

test('trim_这次回滚拆开调用与结果且调用在末尾_放行并只接回标题类记录', async () => {
  const ctx = newCtx(); const bad = []; const s = mk();
  s.user('API3A 问题一'); const a1 = s.assistant(toolUse('toolu_a3'));
  s.queue('enqueue', 'API3Q 工具运行时排队的消息');
  const u2 = s.user('API3B 工具运行时插进来的消息', a1); // 锚点:结果在它之后
  const r = s.result('toolu_a3', 'API3OUT', a1); s.assistant(text('API3AR 回答'), { parent: r });
  s.title('custom-title', 'API3 自定义名'); s.title('ai-title', 'API3 AI 名'); put(s);
  // r216:锚点正前面紧挨着入队记录,按编号截断时连这条入队记录一起截(接口 3.0 附带前缀:S = 入队记录所在行);之前的各行逐字保留。
  const cut = s.entries.findIndex((e) => e.type === 'queue-operation');
  assert.ok(cut > 0 && cut === s.indexOf(u2) - 1, '夹具自检:入队记录应紧挨在锚点之前');
  const expected = s.entries.slice(0, cut).map((e) => `${e.text}\n`).join('') + s.titlesFrom(u2);
  await run(ctx, bad, '拆开-末尾', s, 'trim', u2, expected);
  done(ctx, bad);
});

test('trim_这次回滚拆开调用与结果且调用在中间_放行且保留部分原样不动', async () => {
  const ctx = newCtx(); const bad = []; const s = mk();
  s.user('API4A 问题一'); const a1 = s.assistant(toolUse('toolu_a4'));
  const b1 = s.user('API4B 工具运行时插进来的第一条', a1); const b2 = s.user('API4C 工具运行时插进来的第二条', b1);
  const r = s.result('toolu_a4', 'API4OUT', a1); s.assistant(text('API4AR 回答'), { parent: r }); put(s);
  await run(ctx, bad, '拆开-中间', s, 'trim', b2, trimPrefix(s, b2));
  done(ctx, bad);
});

test('trim-before-tool_保留部分有没有结果的调用(中间/末尾/废弃分支)_放行且保留部分逐字节原样', async () => {
  const ctx = newCtx(); const bad = [];
  { const s = mk(); s.user('API5A 问题'); s.assistant(toolUse('toolu_a5mid')); s.user('API5B 接着问'); s.assistant(text('API5BR 回答'));
    s.user('API5C 再问'); const a = s.assistant(toolUse('toolu_a5ttm')); s.result('toolu_a5ttm', 'API5OUT1', a); s.assistant(text('API5CR 回答')); put(s);
    await run(ctx, bad, '中间', s, 'trim-before-tool', 'toolu_a5ttm', s.prefixBefore(s.lineOfTool('toolu_a5ttm'))); }
  { const s = mk(); s.user('API5D 问题'); s.assistant(toolUse('toolu_a5end')); const a = s.assistant(toolUse('toolu_a5tte'));
    s.result('toolu_a5tte', 'API5OUT2', a); s.assistant(text('API5DR 回答')); put(s);
    await run(ctx, bad, '末尾', s, 'trim-before-tool', 'toolu_a5tte', s.prefixBefore(s.lineOfTool('toolu_a5tte'))); }
  { const s = mk(); const u1 = s.user('API5E 问题'); s.assistant(toolUse('toolu_a5abn')); const y = s.assistant(text('API5ER 重试回答'), { parent: u1 });
    s.user('API5F 再问', y); const a = s.assistant(toolUse('toolu_a5ttb')); s.result('toolu_a5ttb', 'API5OUT3', a); s.assistant(text('API5FR 回答')); put(s);
    await run(ctx, bad, '废弃分支', s, 'trim-before-tool', 'toolu_a5ttb', s.prefixBefore(s.lineOfTool('toolu_a5ttb'))); }
  done(ctx, bad);
});

test('trim-before-tool_结果行被截坏放行;调用与结果被拆开时按旧规则救回结果', async () => {
  const ctx = newCtx(); const bad = [];
  { const s = mk(); s.user('API6A 问题'); s.assistant(toolUse('toolu_a6x')); const rb = s.brokenResult('toolu_a6x', 'API6');
    s.assistant(text('API6AR 坏行之后的回答'), { parent: rb }); s.user('API6B 再问'); const a = s.assistant(toolUse('toolu_a6tt')); s.result('toolu_a6tt', 'API6OUT', a); s.assistant(text('API6BR 回答')); put(s);
    await run(ctx, bad, '坏行', s, 'trim-before-tool', 'toolu_a6tt', s.prefixBefore(s.lineOfTool('toolu_a6tt'))); }
  { const s = mk(); s.user('API6C 问题'); s.assistant(toolUse('toolu_a6p')); const a2 = s.assistant(toolUse('toolu_a6rs'));
    const rp = s.result('toolu_a6p', 'API6OUTP', a2); s.result('toolu_a6rs', 'API6OUTT', rp); s.assistant(text('API6CR 回答')); put(s);
    const prefix = s.prefixBefore(s.lineOfTool('toolu_a6rs'));
    const r = await rollbackFlow(ctx, s, 'trim-before-tool', 'toolu_a6rs', null);
    for (const p of r.problems) bad.push(`救回:${p}`);
    if (!r.problems.length) {
      const got = readSession(s.hash, s.sid);
      if (!got.startsWith(prefix)) bad.push('救回:新内容应以锚点前原文逐字节开头');
      const rest = got.slice(prefix.length).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      if (rest.length !== 1) bad.push(`救回:锚点之后应只追加 1 条救回的结果记录,实际 ${rest.length} 条`);
      else {
        const c = rest[0].message?.content;
        if (rest[0].type !== 'user' || !Array.isArray(c) || c.length !== 1 || c[0].type !== 'tool_result' || c[0].tool_use_id !== 'toolu_a6p') bad.push(`救回:追加的应是只含 toolu_a6p 结果块的 user 记录,实际 ${JSON.stringify(rest[0]).slice(0, 200)}`);
      }
      if (got.includes('API6OUTT')) bad.push('救回:被锚点删掉的那次调用本身的结果不应被救');
    } }
  done(ctx, bad);
});

test('R25-25正向_保留部分含一条没有结果的调用_预览compatible且提交200带备份', async () => {
  const ctx = newCtx(); const bad = []; const s = mk();
  s.user('API7A 问题一'); const a1 = s.assistant(toolUse('toolu_r2525')); s.user('API7B 调用没结果就接着问', a1); s.assistant(text('API7BR 回答'));
  const u3 = s.user('API7C 问题三'); s.assistant(text('API7CR 回答')); put(s);
  const r = await run(ctx, bad, 'R25-25', s, 'trim', u3, trimPrefix(s, u3));
  assert.equal(r.preview.json?.compatibility, 'compatible', '预览 compatibility');
  assert.equal(r.submit?.status, 200, `提交状态 ${r.submit?.text?.slice(0, 160)}`);
  done(ctx, bad);
});

test('非法输入_缺参类型错_一律400且不读会话文件也不写备份', async () => {
  const ctx = newCtx(); const s = mk(); s.user('API8A 问题'); s.assistant(toolUse('toolu_a8')); const u2 = s.user('API8B 问题二'); s.assistant(text('API8BR')); put(s);
  const before = readSession(s.hash, s.sid); const h = s.hash; const ghost = randId();
  const T = (body) => ['trim', s.sid, body]; const B = (body) => ['trim-before-tool', s.sid, body];
  const reqs = {
    缺dryRun: T({ projectHash: h, uuid: u2 }), dryRun是字符串: T({ projectHash: h, uuid: u2, dryRun: 'true' }), dryRun是数字: T({ projectHash: h, uuid: u2, dryRun: 1 }),
    uuid与fromTimestamp都给: T({ projectHash: h, uuid: u2, fromTimestamp: '2026-11-20T10:00:05Z', dryRun: true }), 两个都不给: T({ projectHash: h, dryRun: true }),
    uuid全空白: T({ projectHash: h, uuid: '   ', dryRun: true }), fromTimestamp全空白: T({ projectHash: h, fromTimestamp: '  ', dryRun: true }), fromTimestamp解析不了: T({ projectHash: h, fromTimestamp: 'not-a-date', dryRun: true }),
    projectHash空: T({ projectHash: '', uuid: u2, dryRun: true }), projectHash含路径跳转: T({ projectHash: '../escape', uuid: u2, dryRun: true }),
    toolUseId全空白: B({ projectHash: h, toolUseId: '   ', dryRun: true }), toolUseId缺: B({ projectHash: h, dryRun: true }),
    提交缺previewToken: T({ projectHash: h, uuid: u2, dryRun: false, baseVersion: 'v' }), 提交baseVersion为null: T({ projectHash: h, uuid: u2, dryRun: false, previewToken: 'x', baseVersion: null }), 提交baseVersion为空串: T({ projectHash: h, uuid: u2, dryRun: false, previewToken: 'x', baseVersion: '' }),
    会话根本不存在时校验仍先于读文件: ['trim', ghost, { projectHash: h, uuid: u2 }],
  };
  const bad = [];
  for (const [name, [op, sid, body]] of Object.entries(reqs)) {
    const r = await ctx.post(sid, op, body);
    if (r.status !== 400 || r.json?.code !== 'SESSION_INVALID_INPUT' || r.json?.ok !== false || typeof r.json?.error !== 'string' || /\n\s+at /.test(r.text)) bad.push(`${name}:应为 400 SESSION_INVALID_INPUT 信封(无堆栈),实际 ${r.status} ${r.text.slice(0, 140)}`);
  }
  assert.deepEqual(bad, []);
  assert.equal(readSession(h, s.sid), before, '会话文件不应改变'); assert.equal(backupsOf(h, s.sid).length, 0, '不应写备份'); assert.equal(fs.existsSync(sessionPath(h, ghost)), false);
  assert.equal(ctx.noUnverified(), 0);
});

test('锚点找不到_会话不存在_解析不了的行不能当锚点_一律404且文件不变', async () => {
  const ctx = newCtx(); const s = mk(); s.user('API9A 问题'); s.assistant(toolUse('toolu_a9')); const rb = s.brokenResult('toolu_a9', 'API9');
  s.assistant(text('API9AR 回答'), { parent: rb }); put(s); const before = readSession(s.hash, s.sid); const h = s.hash;
  const cases = [
    ['trim', s.sid, { projectHash: h, uuid: randId(), dryRun: true }, '会话里找不到该锚点'],
    ['trim', s.sid, { projectHash: h, uuid: rb, dryRun: true }, '会话里找不到该锚点'], // 坏记录的 uuid 在解析不了的行里,不能当锚点
    ['trim', s.sid, { projectHash: h, fromTimestamp: '2099-01-01T00:00:00Z', dryRun: true }, '会话里找不到该锚点'],
    ['trim-before-tool', s.sid, { projectHash: h, toolUseId: 'toolu_nope', dryRun: true }, '会话里找不到该 tool_use 锚点'],
    ['trim', randId(), { projectHash: h, uuid: randId(), dryRun: true }, '会话不存在'],
  ];
  const bad = [];
  for (const [op, sid, body, msg] of cases) {
    const r = await ctx.post(sid, op, body);
    if (r.status !== 404 || r.json?.code !== 'SESSION_NOT_FOUND' || !String(r.json?.error).includes(msg)) bad.push(`${op} ${JSON.stringify(body).slice(0, 70)}:应为 404 SESSION_NOT_FOUND「${msg}」,实际 ${r.status} ${r.text.slice(0, 120)}`);
  }
  assert.deepEqual(bad, []); assert.equal(readSession(h, s.sid), before); assert.equal(backupsOf(h, s.sid).length, 0); assert.equal(ctx.noUnverified(), 0);
});

test('预览之后记录有变化_提交409_SESSION_CHANGED_文件不改也不留备份', async () => {
  const ctx = newCtx(); const s = mk(); s.user('API10A 问题'); s.assistant(toolUse('toolu_a10')); s.user('API10B 问题二'); s.assistant(text('API10BR'));
  const u3 = s.user('API10C 问题三'); s.assistant(text('API10CR')); put(s);
  const pv = await ctx.post(s.sid, 'trim', { projectHash: s.hash, uuid: u3, dryRun: true }); assert.equal(pv.status, 200, pv.text);
  fs.appendFileSync(sessionPath(s.hash, s.sid), `${JSON.stringify({ type: 'user', uuid: randId(), parentUuid: null, timestamp: '2026-11-20T11:00:00.000Z', message: { role: 'user', content: 'API10X 预览后追加的一条' }, sessionId: s.sid })}\n`);
  const changed = readSession(s.hash, s.sid);
  const sub = await ctx.post(s.sid, 'trim', { projectHash: s.hash, uuid: u3, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken });
  assert.equal(sub.status, 409, sub.text); assert.equal(sub.json.code, 'SESSION_CHANGED');
  assert.equal(readSession(s.hash, s.sid), changed, '文件应保持被外部改过的样子'); assert.equal(backupsOf(s.hash, s.sid).length, 0);
  assert.equal(ctx.noUnverified(), 0);
});

test('令牌伪造_锚点不符_baseVersion不符_提交一律409且文件不改也不留备份', async () => {
  const ctx = newCtx(); const s = mk(); s.user('API11A 问题'); s.assistant(toolUse('toolu_a11')); const u2 = s.user('API11B 问题二'); s.assistant(text('API11BR'));
  const u3 = s.user('API11C 问题三'); s.assistant(text('API11CR')); put(s); const before = readSession(s.hash, s.sid); const h = s.hash;
  const pre = async (anchor) => { const r = await ctx.post(s.sid, 'trim', { projectHash: h, uuid: anchor, dryRun: true }); assert.equal(r.status, 200, r.text); return r.json; };
  const sub = (body) => ctx.post(s.sid, 'trim', { projectHash: h, dryRun: false, ...body });
  const p1 = await pre(u3); const forged = await sub({ uuid: u3, baseVersion: p1.baseVersion, previewToken: 'deadbeef'.repeat(8) });
  assert.equal(forged.status, 409, forged.text); assert.equal(forged.json.code, 'SESSION_PREVIEW_EXPIRED');
  const p2 = await pre(u3); const other = await sub({ uuid: u2, baseVersion: p2.baseVersion, previewToken: p2.previewToken });
  assert.equal(other.status, 409, other.text); assert.equal(other.json.code, 'SESSION_OPERATION_CONFLICT');
  const p3 = await pre(u3); const ver = await sub({ uuid: u3, baseVersion: `x${p3.baseVersion}`, previewToken: p3.previewToken });
  assert.equal(ver.status, 409, ver.text); assert.equal(ver.json.code, 'SESSION_OPERATION_CONFLICT');
  assert.equal(readSession(h, s.sid), before); assert.equal(backupsOf(h, s.sid).length, 0); assert.equal(ctx.noUnverified(), 0);
});

test('没有孤立调用的会话_回滚内容与备份正确且同一令牌重复提交只写一次', async () => {
  const ctx = newCtx(); const bad = []; const s = mk();
  s.user('API12A 问题一'); s.assistant(text('API12AR 回答')); s.user('API12B 问题二'); const a = s.assistant(toolUse('toolu_a12')); const r0 = s.result('toolu_a12', 'API12OUT', a);
  s.assistant(text('API12BR 回答'), { parent: r0 }); const u3 = s.user('API12C 问题三'); s.assistant(text('API12CR 回答'));
  s.title('custom-title', 'API12 自定义名'); s.title('ai-title', 'API12 AI 名'); put(s);
  const r = await run(ctx, bad, '基线', s, 'trim', u3, trimPrefix(s, u3));
  assert.deepEqual(bad, [], bad.join('\n'));
  const after = readSession(s.hash, s.sid);
  const again = await ctx.post(s.sid, 'trim', { projectHash: s.hash, uuid: u3, dryRun: false, baseVersion: r.preview.json.baseVersion, previewToken: r.preview.json.previewToken });
  assert.equal(again.status, 200, again.text); assert.equal(again.json.resultVersion, r.submit.json.resultVersion); assert.equal(again.json.backupRef, r.submit.json.backupRef);
  assert.equal(readSession(s.hash, s.sid), after, '重复提交不应再改文件'); assert.equal(backupsOf(s.hash, s.sid).length, 1, '重复提交不应再写备份');
});
