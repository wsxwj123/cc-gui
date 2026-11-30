// r215-rollback-pairing · 接口黑盒:合成会话记录 + 隔离后端,只依据接口约定。
// r217 起回退改走命令行原生的截断式续接(不再改写会话记录):原「截断后配对放行 / 坏行保留 / 同一令牌重复提交只写一次备份」类用例随旧做法删除
// (配对问题由命令行读当前分支时处理,见 resume.test.mjs);这里保留 400 / 404 / 409 的错误契约类用例,期望按接口 3.1 改写。
// 用 bash run.sh 运行(它起隔离后端并导出 R215_ROOT)。每个用例一条独立会话(会话号与目录各自随机)。
// 注意:本文件的用例不得走到「提交成功」(那会起校验进程 = 命令行);提交只用到会在起进程之前就被拒的情形。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WS, newCtx, randId, readSession, writeSession, sessionPath, backupsOf } from './helpers/env.mjs';
import { Sess, toolUse, text } from './helpers/sessions.mjs';
import { rewindPointFile } from './helpers/flow.mjs';

function mk() { const s = new Sess(WS, null); s.hash = `r215-api-${s.sid.slice(0, 8)}`; return s; }
function put(s) { writeSession(s.hash, s.sid, s.toText()); return s; }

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
    // r217 新增的两项校验(接口 3.1.1)
    seenUuids不是数组: T({ projectHash: h, uuid: u2, dryRun: true, seenUuids: 'abc' }), probe不是布尔: T({ projectHash: h, uuid: u2, dryRun: true, probe: 'yes' }),
  };
  const bad = [];
  for (const [name, [op, sid, body]] of Object.entries(reqs)) {
    const r = await ctx.post(sid, op, body);
    if (r.status !== 400 || r.json?.code !== 'SESSION_INVALID_INPUT' || r.json?.ok !== false || typeof r.json?.error !== 'string' || /\n\s+at /.test(r.text)) bad.push(`${name}:应为 400 SESSION_INVALID_INPUT 信封(无堆栈),实际 ${r.status} ${r.text.slice(0, 140)}`);
  }
  assert.deepEqual(bad, []);
  assert.equal(readSession(h, s.sid), before, '会话文件不应改变'); assert.equal(backupsOf(h, s.sid).length, 0, '不应写备份'); assert.equal(fs.existsSync(sessionPath(h, ghost)), false);
  assert.equal(fs.existsSync(rewindPointFile(s.sid)), false, '被拒的请求不应写回退点');
  assert.equal(ctx.noUnverified(), 0);
});

test('锚点找不到_会话不存在_时间与工具锚点落空_404;编号在记录里哪里都没有_按「本来就不在」200且文件不变', async () => {
  const ctx = newCtx(); const s = mk(); s.user('API9A 问题'); s.assistant(toolUse('toolu_a9')); const rb = s.brokenResult('toolu_a9', 'API9');
  s.assistant(text('API9AR 回答'), { parent: rb }); put(s); const before = readSession(s.hash, s.sid); const h = s.hash;
  const cases404 = [
    ['trim', s.sid, { projectHash: h, fromTimestamp: '2099-01-01T00:00:00Z', dryRun: true }, '会话里找不到该锚点'],
    // 接口 3.1.4 对 404 只写「会话里找不到该锚点」,没说工具锚点是否仍用带 tool_use 字样的旧文案:这里只认共同前缀
    ['trim-before-tool', s.sid, { projectHash: h, toolUseId: 'toolu_nope', dryRun: true }, '会话里找不到该'],
    ['trim', randId(), { projectHash: h, uuid: randId(), dryRun: true }, '会话不存在'],
  ];
  const bad = [];
  for (const [op, sid, body, msg] of cases404) {
    const r = await ctx.post(sid, op, body);
    if (r.status !== 404 || r.json?.code !== 'SESSION_NOT_FOUND' || !String(r.json?.error).includes(msg)) bad.push(`${op} ${JSON.stringify(body).slice(0, 70)}:应为 404 SESSION_NOT_FOUND「${msg}」,实际 ${r.status} ${r.text.slice(0, 120)}`);
  }
  // 接口 3.0.4:编号在会话里哪里都没有(坏记录的 uuid 在解析不了的行里,也不算有)→ absent,预览 200、changed:false、report.absent:true
  for (const [name, uuid] of [['随机编号', randId()], ['坏记录的编号', rb]]) {
    const r = await ctx.post(s.sid, 'trim', { projectHash: h, uuid, dryRun: true });
    if (r.status !== 200 || r.json?.ok !== true || r.json?.changed !== false || r.json?.report?.absent !== true || r.json?.report?.target !== 'absent') bad.push(`${name}:应为 200、changed:false、report.absent:true,实际 ${r.status} ${r.text.slice(0, 160)}`);
  }
  assert.deepEqual(bad, []); assert.equal(readSession(h, s.sid), before); assert.equal(backupsOf(h, s.sid).length, 0); assert.equal(fs.existsSync(rewindPointFile(s.sid)), false); assert.equal(ctx.noUnverified(), 0);
});

test('预览之后当前分支有新提问_提交409_SESSION_CHANGED_文件不改也不留备份与回退点', async () => {
  const ctx = newCtx(); const s = mk(); s.user('API10A 问题'); s.assistant(toolUse('toolu_a10')); s.user('API10B 问题二'); s.assistant(text('API10BR'));
  const u3 = s.user('API10C 问题三'); const a3 = s.assistant(text('API10CR')); put(s);
  const pv = await ctx.post(s.sid, 'trim', { projectHash: s.hash, uuid: u3, dryRun: true }); assert.equal(pv.status, 200, pv.text);
  // 预览后在当前分支末端接上一条新提问(命令行追加的形态:parentUuid 接在末端回复之后)→ 要丢弃的部分多了一轮,计划变了
  fs.appendFileSync(sessionPath(s.hash, s.sid), `${JSON.stringify({ type: 'user', uuid: randId(), parentUuid: a3, isSidechain: false, timestamp: '2026-11-20T11:00:00.000Z', message: { role: 'user', content: 'API10X 预览后追加的一条' }, sessionId: s.sid, cwd: WS, version: '2.1.331' })}\n`);
  const changed = readSession(s.hash, s.sid);
  const sub = await ctx.post(s.sid, 'trim', { projectHash: s.hash, uuid: u3, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken });
  assert.equal(sub.status, 409, sub.text); assert.equal(sub.json.code, 'SESSION_CHANGED');
  assert.equal(sub.json.error, '会话在预览后发生了变化,请重新预览再提交');
  assert.equal(readSession(s.hash, s.sid), changed, '文件应保持被外部改过的样子'); assert.equal(backupsOf(s.hash, s.sid).length, 0);
  assert.equal(fs.existsSync(rewindPointFile(s.sid)), false, '没有回退成功就不应有回退点');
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
  assert.equal(readSession(h, s.sid), before); assert.equal(backupsOf(h, s.sid).length, 0); assert.equal(fs.existsSync(rewindPointFile(s.sid)), false); assert.equal(ctx.noUnverified(), 0);
});
