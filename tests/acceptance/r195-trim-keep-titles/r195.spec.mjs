// r195-trim-keep-titles · 接口用例(行为清单 1–13 + E1;另加 11b 补「回退并压缩时排在摘要之后」)。
// 只依据 .devflow/r195-trim-keep-titles-接口.md:只通过 HTTP 接口 + 会话记录文件观察,没看实现代码。
// r217 起回退改走命令行原生的截断式续接(不改写会话记录):9 / 10 / 11 / 12 / 13 / E1 的期望改成「会话记录原样、标题记录留在原处、只多命令行追加的无编号行」;假命令行(helpers/fake-claude.mjs)跟上续接参数与撤回控制请求。
import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import {
  call, uuid, newSession, rename, listItem, prefTitles, rollback, records, rawLines, appendLines, lastOfType,
  userRec, asstRec, customTitle, aiTitle, tagRec,
} from './helpers/env.mjs';

const U2_PARAMS = (c) => ({ uuid: c.u2 });

// ============================ 复现:截断点之后的标题被一并删掉 ============================

test('1 【复现】回退(trim,按 uuid 锚到第 2 条用户消息)后,列表 customTitle、会话记录最后一条改名、偏好都是「新名」', async ({ request }) => {
  const c = newSession();
  await rename(request, c.sid, '新名');
  await rollback(request, c, 'trim', U2_PARAMS(c));
  expect((await listItem(request, c.hash, c.sid))?.customTitle, '列表 customTitle').toBe('新名');
  expect(lastOfType(records(c.file), 'custom-title')?.customTitle, '会话记录最后一条 custom-title').toBe('新名');
  expect((await prefTitles(request))[c.sid], '偏好里的名字').toBe('新名');
});

test('2 【复现】回退(trim,按 fromTimestamp 锚到第 2 条用户消息的时刻)后,名字仍是「新名」', async ({ request }) => {
  const c = newSession();
  await rename(request, c.sid, '新名');
  await rollback(request, c, 'trim', { fromTimestamp: c.recU2.timestamp });
  expect((await listItem(request, c.hash, c.sid))?.customTitle, '列表 customTitle').toBe('新名');
  expect(lastOfType(records(c.file), 'custom-title')?.customTitle, '会话记录最后一条 custom-title').toBe('新名');
  expect((await prefTitles(request))[c.sid], '偏好里的名字').toBe('新名');
});

test('3 【复现】改名夹在工具调用与工具结果之间,回退到工具调用前(trim-before-tool)后,名字仍是「新名」', async ({ request }) => {
  const toolId = `toolu_${uuid().replace(/-/g, '').slice(0, 20)}`;
  const c = newSession({
    a2: (cc) => asstRec(cc, cc.a2, cc.u2, 4, [{ type: 'text', text: '我先跑个命令' }, { type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'ls' } }]),
  });
  await rename(request, c.sid, '新名'); // 工具还在跑时改的名:夹在工具调用行与工具结果行之间
  const resultId = uuid();
  appendLines(c.file, [
    userRec(c, resultId, c.a2, 5, [{ type: 'tool_result', tool_use_id: toolId, content: 'ok' }]),
    asstRec(c, uuid(), resultId, 6, [{ type: 'text', text: '命令跑完了' }]),
  ]);
  await rollback(request, c, 'trim-before-tool', { toolUseId: toolId });
  expect((await listItem(request, c.hash, c.sid))?.customTitle, '列表 customTitle').toBe('新名');
  expect(lastOfType(records(c.file), 'custom-title')?.customTitle, '会话记录最后一条 custom-title').toBe('新名');
});

test('4 【复现】回退并压缩(compact-segment,after,锚到第 2 条用户消息)后,名字仍是「新名」', async ({ request }) => {
  const c = newSession();
  await rename(request, c.sid, '新名');
  await rollback(request, c, 'compact-segment', { uuid: c.u2, direction: 'after' });
  expect((await listItem(request, c.hash, c.sid))?.customTitle, '列表 customTitle').toBe('新名');
});

/** 在分叉会话 F 的会话文件里找 forkedFrom.messageUuid 等于源会话某条消息编号的那条记录(r222 起分叉换新编号)。 */
const forkCopyOf = (c, fid, srcUuid) => records(`${c.dir}/${fid}.jsonl`).find((r) => r.forkedFrom?.messageUuid === srcUuid);

test('5 【复现】分叉出的会话 F 改名「旧名分支1」后,按 forkedFrom 找到复制来的第 2 条用户消息(新编号)回退,F 的名字仍是「旧名分支1」,源会话 S 不受影响', async ({ request }) => {
  const c = newSession();
  await rename(request, c.sid, '新名');
  const sBefore = fs.readFileSync(c.file, 'utf8');
  const fk = await call(request, 'POST', '/api/fork', { sessionId: c.sid, projectHash: c.hash });
  expect(fk.status, `分叉:${fk.text}`).toBe(200);
  const fid = fk.json?.newSessionId;
  expect(typeof fid, '分叉应返回 newSessionId').toBe('string');
  await rename(request, fid, '旧名分支1');
  const copied = forkCopyOf(c, fid, c.u2);
  expect(copied, 'F 里应有 forkedFrom.messageUuid 等于 S 第 2 条用户消息编号的记录').toBeTruthy();
  expect(copied.uuid, 'F 里这条记录的 uuid 应是新编号,不等于 S 里的编号').not.toBe(c.u2);
  await rollback(request, c, 'trim', { uuid: copied.uuid }, fid);
  expect((await listItem(request, c.hash, fid))?.customTitle, 'F 的 customTitle').toBe('旧名分支1');
  expect(fs.readFileSync(c.file, 'utf8'), 'S 的会话记录应一字不变').toBe(sBefore);
  expect((await listItem(request, c.hash, c.sid))?.customTitle, 'S 的 customTitle').toBe('新名');
});

test('6 【复现】截断点之后把名字清空,回退后列表里没有自定义名(不是「旧名」)', async ({ request }) => {
  const c = newSession();
  await rename(request, c.sid, '新名');
  await rename(request, c.sid, '');
  await rollback(request, c, 'trim', U2_PARAMS(c));
  const item = await listItem(request, c.hash, c.sid);
  expect(item, '会话 S 应仍在列表里(还剩第 1 轮对话)').not.toBeNull();
  expect(item.customTitle || '', '列表 customTitle 应为空').toBe('');
});

test('7 【复现】没有改名记录,截断点之前有 ai-title「旧AI名」、之后有「新AI名」,回退后列表 aiTitle 是「新AI名」', async ({ request }) => {
  const c = newSession({ leading: (cc) => [aiTitle(cc.sid, '旧AI名')], tail: (cc) => [aiTitle(cc.sid, '新AI名')] });
  await rollback(request, c, 'trim', U2_PARAMS(c));
  expect((await listItem(request, c.hash, c.sid))?.aiTitle, '列表 aiTitle').toBe('新AI名');
});

test('8 【复现】截断点之前有 tag「旧标签」、之后有「新标签」,回退后会话记录最后一条 tag 是「新标签」', async ({ request }) => {
  const c = newSession({ leading: (cc) => [customTitle(cc.sid, '旧名'), tagRec(cc.sid, '旧标签')], tail: (cc) => [tagRec(cc.sid, '新标签')] });
  await rename(request, c.sid, '新名');
  await rollback(request, c, 'trim', U2_PARAMS(c));
  expect(lastOfType(records(c.file), 'tag')?.tag, '会话记录最后一条 tag').toBe('新标签');
});

// ============================ 回归 / 守卫 ============================

// r217 起回退改走命令行原生的截断式续接:提交不再改写会话记录(接口 3.1.3 第 7 步),只会被命令行追加无编号的行。
const appendedNumbered = (file, original) => fs.readFileSync(file, 'utf8').slice(original.length).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => typeof r.uuid === 'string' && r.uuid);

test('9 【回归】截断点之后没有任何标题类记录:回退后会话记录不被改写,原有字节原样留在文件开头,之后只多出无编号的行', async ({ request }) => {
  const c = newSession();
  const original = fs.readFileSync(c.file, 'utf8');
  await rollback(request, c, 'trim', U2_PARAMS(c));
  expect(fs.readFileSync(c.file, 'utf8').startsWith(original), '原有字节原样留在文件开头').toBe(true);
  expect(appendedNumbered(c.file, original), '之后新增的行只允许是无编号记录').toEqual([]);
});

test('10 【守卫】回退不删记录:含 "custom-title" 字样的用户消息、last-prompt 记录、被回退消息的 uuid 都仍在文件里', async ({ request }) => {
  const u3 = uuid();
  const c = newSession({
    tail: (cc) => [
      userRec(cc, u3, cc.a2, 5, '第三个问题:MARK-U3 请解释一下 custom-title 是什么'),
      asstRec(cc, uuid(), u3, 6, [{ type: 'text', text: '第三个回答' }]),
      { type: 'last-prompt', lastPrompt: '第三个问题', leafUuid: u3, sessionId: cc.sid },
    ],
  });
  await rename(request, c.sid, '新名');
  const original = fs.readFileSync(c.file, 'utf8');
  await rollback(request, c, 'trim', U2_PARAMS(c));
  const text = fs.readFileSync(c.file, 'utf8');
  const recs = records(c.file);
  expect(text.startsWith(original), '原有字节原样留在文件开头').toBe(true);
  expect(text.includes('MARK-U3'), '含 custom-title 字样的用户消息仍在文件里(回退只记回退点,不删记录)').toBe(true);
  expect(recs.filter((r) => r.type === 'last-prompt').length, 'last-prompt 记录仍在').toBe(1);
  expect(recs.some((r) => r.uuid === u3) && recs.some((r) => r.uuid === c.u2) && recs.some((r) => r.uuid === c.a2), '被回退消息的 uuid 仍在文件里').toBe(true);
  expect(recs.some((r) => r.uuid === c.u1) && recs.some((r) => r.uuid === c.a1), '截断点之前的对话仍在').toBe(true);
});

const TAG_RAW = (sid) => `{"type": "tag", "tag":"\\u65b0\\u6807\\u7b7e", "sessionId":"${sid}", "x":1}`;
const AI_RAW = (sid) => `{"sessionId":"${sid}","aiTitle":"\\u65b0AI\\u540d","type":"ai-title"}`;

/** 准备 11 / 11b 共用的会话:截断点之后依次是 tag、ai-title(手写的非常规格式,方便发现被重新序列化)、改名接口写的「新名」。 */
async function prepareTitledTail(request) {
  const c = newSession({ tail: (cc) => [TAG_RAW(cc.sid), AI_RAW(cc.sid)] });
  await rename(request, c.sid, '新名');
  const all = rawLines(c.file);
  const titlesRaw = all.slice(c.before.length + 2); // 跳过 U2、A2
  expect(titlesRaw.length, '截断点之后应有 3 条标题类行').toBe(3);
  expect(titlesRaw[0]).toBe(TAG_RAW(c.sid));
  expect(titlesRaw[2]).toContain('新名');
  return { c, titlesRaw };
}

test('11 【守卫】回退(trim)后标题类记录与原行逐字节相同、原样留在文件原处(不再接回末尾),先后顺序不变,文件只多出命令行追加的无编号行', async ({ request }) => {
  const { c, titlesRaw } = await prepareTitledTail(request);
  const originalLines = rawLines(c.file);
  await rollback(request, c, 'trim', U2_PARAMS(c));
  const after = rawLines(c.file);
  expect(after.slice(0, originalLines.length), '原有各行(含截断点之后的三条标题类行)逐字节原样、原位置').toEqual(originalLines);
  expect(after.slice(c.before.length + 2, c.before.length + 5), '三条标题类行仍在原处').toEqual(titlesRaw);
  expect(after.slice(originalLines.length).map((l) => JSON.parse(l)).filter((r) => typeof r.uuid === 'string' && r.uuid), '多出的行只允许是无编号记录').toEqual([]);
});

test('11b 【守卫】回退并压缩(compact-segment)后,留下的标题类记录逐字节相同、顺序不变,排在摘要记录之后', async ({ request }) => {
  const { c, titlesRaw } = await prepareTitledTail(request);
  await rollback(request, c, 'compact-segment', { uuid: c.u2, direction: 'after' });
  const lines = rawLines(c.file);
  expect(lines.slice(-3), '最后三行应是原样的三条标题类记录').toEqual(titlesRaw);
  const summary = JSON.parse(lines[lines.length - 4]);
  expect(summary.isCompactSummary, '标题类记录之前一行应是摘要记录').toBe(true);
});

test('12 【回归】回退到第一条用户消息:resultSessionId 为 null(页面转新草稿),原会话记录一字不变、仍在列表里(接口 3.2)', async ({ request }) => {
  const c = newSession({ tail: (cc) => [aiTitle(cc.sid, '新AI名'), tagRec(cc.sid, '新标签')] });
  await rename(request, c.sid, '新名');
  const original = fs.readFileSync(c.file);
  const out = await rollback(request, c, 'trim', { uuid: c.u1 });
  expect(out.resultSessionId).toBeNull();
  expect(fs.readFileSync(c.file).equals(original), '回退第一条不起校验进程、不写回退点,会话记录一字不变').toBe(true);
  const item = await listItem(request, c.hash, c.sid);
  expect(item, '原会话仍在会话列表里').not.toBeNull();
  expect(item.customTitle, '列表 customTitle').toBe('新名');
});

test('13 【守卫】记录里有两个会话编号:回退后原有各行(含末尾依次是「源名2」(G)、「源名分支1」(本会话)两条改名记录)逐字节原样、原位置,列表 customTitle 是「源名分支1」', async ({ request }) => {
  const g = uuid();
  const rawG2 = `{"type":"custom-title","customTitle":"源名2","sessionId":"${g}"}`;
  let rawS1 = '';
  const c = newSession({
    leading: () => [customTitle(g, '源名')],
    tail: (cc) => { rawS1 = `{"type":"custom-title","customTitle":"源名分支1","sessionId":"${cc.sid}"}`; return [rawG2, rawS1]; },
  });
  const originalLines = rawLines(c.file);
  await rollback(request, c, 'trim', U2_PARAMS(c));
  expect(originalLines.slice(-2), '夹具自检:末尾是两条改名记录').toEqual([rawG2, rawS1]);
  expect(rawLines(c.file).slice(0, originalLines.length), '原有各行逐字节原样、原位置').toEqual(originalLines);
  expect((await listItem(request, c.hash, c.sid))?.customTitle, '列表 customTitle').toBe('源名分支1');
});

// ============================ 错误契约 ============================

test('E1 回退(trim)的锚点在会话记录里不存在:uuid 按「本来就不在」预览 200、report.absent 为 true;fromTimestamp 比所有记录都晚预览 404、code 为 SESSION_NOT_FOUND;会话记录都一字不变', async ({ request }) => {
  const c = newSession();
  const before = fs.readFileSync(c.file);
  const r = await call(request, 'POST', `/api/sessions/${c.sid}/trim`, { projectHash: c.hash, dryRun: true, uuid: uuid() });
  expect(r.status, r.text).toBe(200);
  expect(r.json?.changed, 'changed').toBe(false);
  expect(r.json?.report?.absent, 'report.absent').toBe(true);
  const t = await call(request, 'POST', `/api/sessions/${c.sid}/trim`, { projectHash: c.hash, dryRun: true, fromTimestamp: '2099-01-01T00:00:00Z' });
  expect(t.status, t.text).toBe(404);
  expect(t.json?.code).toBe('SESSION_NOT_FOUND');
  expect(fs.readFileSync(c.file).equals(before), '会话记录应一字不变').toBe(true);
});
