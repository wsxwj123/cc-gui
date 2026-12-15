// r235-btw-native 验收:旁问接口 POST /api/chat/btw。真实命令行(沙箱内,继承自隔离后端)+ 本机假上游,只走公开接口。
// 编号 Bnn 对应接口文件「行为清单」第 nn 条;E1 对应「错误契约」第一条。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startUpstream } from './upstream.mjs';
import { UPORT, api, btw, runMain, sendMain, seededSession, newSession, sleep, isDone, sampleCli, cliProcs, settledSnapshot, snapshotProjects, transcriptText, findTranscript, PROJECTS } from './lib.mjs';

let up;
before(async () => { up = await startUpstream(UPORT); });
after(async () => { if (up) await up.stop(); });

const isResult = (e) => e && e.type === 'result';
/** 起一个「已发过一轮并空闲」的会话:旧记录 + 一轮真实主回合。返回 { s, turn, main }。 */
async function idleSession(tag, model) {
  const s = seededSession(tag, model);
  const turn = await runMain(s, `MQ1${tag} 第一轮提问`);
  const main = up.mains(`MQ1${tag}`).at(-1);
  assert.ok(main && /^MAINREPLY\d+$/.test(main.reply), `前置:假上游应收到第一轮主请求并回正文,实际 ${JSON.stringify(main && main.reply)}`);
  await sleep(1000);
  return { s, turn, main };
}
const ask = (s, question, extra = {}, opts = {}) => btw({ question, sessionId: s.sid, cwd: s.cwd, model: s.model, ...extra }, opts);
const sideOf = (tag) => { const r = up.sides(tag); assert.equal(r.length >= 1, true, `假上游应收到含 ${tag} 的旁问请求,实际 0 个`); return r.at(-1); };
const mainFinished = (turn) => { const r = turn.stream.events.map((e) => e.ev).filter(isResult).at(-1); return r; };

test('B01 空闲会话旁问_200且流以done结束_delta拼起来等于假上游对旁问请求的回复', { timeout: 120000 }, async () => {
  const { s } = await idleSession('B01');
  const r = await ask(s, '1+1 等于几 QB01');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.match(r.contentType, /^application\/x-ndjson/);
  const side = sideOf('QB01');
  assert.match(side.reply, /^旁问回答BTWOK\d+$/);
  assert.equal(side.nativeMark, true, `空闲会话的旁问应由会话进程(命令行原生旁问)发出,最后一条用户消息应含「${'This is a side question'}」;实际是 ${JSON.stringify(side.lastText.slice(-120))}`);
  assert.equal(r.reply, side.reply);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.lines.at(-1), { done: true });
  assert.equal(r.lines.filter((l) => l.done === true).length, 1);
});

test('B02 空闲会话旁问_假上游收到的消息含第一轮用户消息与助手回复_最后一条用户消息含旁问问题', { timeout: 120000 }, async () => {
  const { s, main } = await idleSession('B02');
  const r = await ask(s, '1+1 等于几 QB02');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  const side = sideOf('QB02');
  const flatTexts = side.texts.map((t) => `${t.role}:${t.text}`);
  const iQ1 = flatTexts.findIndex((t) => t.startsWith('user:') && t.includes('MQ1B02 第一轮提问'));
  const iA1 = flatTexts.findIndex((t, i) => i > iQ1 && t.startsWith('assistant:') && t.includes(main.reply));
  assert.ok(iQ1 >= 0, `旁问请求里应有第一轮用户消息,实际 ${JSON.stringify(flatTexts.map((t) => t.slice(0, 40)))}`);
  assert.ok(iA1 > iQ1, '第一轮助手回复应排在第一轮用户消息之后');
  const lastUser = side.texts.filter((t) => t.role === 'user').at(-1);
  assert.ok(lastUser.text.includes('QB02'), '最后一条用户消息应含旁问问题');
  assert.equal(side.nativeMark, true, '旁问请求应由会话进程发出(最后一条用户消息带 This is a side question)');
  assert.ok(side.texts.at(-1).role === 'user' && side.texts.at(-1).text.includes('QB02'), '旁问问题应在整个消息列表的最末');
});

test('B03 空闲会话旁问_记录文件内容与个数不变_事件流没有新增result_也没有新的助手内容', { timeout: 120000 }, async () => {
  const { s, turn } = await idleSession('B03');
  const before = await settledSnapshot();
  const resultsBefore = turn.stream.count('result'); const evBefore = turn.stream.events.length;
  const r = await ask(s, '1+1 等于几 QB03');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  await sleep(2500);
  const after = await settledSnapshot();
  assert.deepEqual(after, before, '旁问前后 projects 下每个文件的内容哈希与文件个数应完全一致');
  assert.equal(turn.stream.count('result'), resultsBefore, '会话事件流上不应新增 result');
  const added = turn.stream.events.slice(evBefore).map((e) => e.ev && e.ev.type).filter((t) => ['result', 'assistant', 'stream_event', 'user', 'done', 'error'].includes(t));
  assert.deepEqual(added, [], '旁问不应让会话事件流上出现助手/结果/结束/错误事件(会话仍空闲)');
});

test('B04 空闲会话旁问期间_命令行进程数量不变_没有新起进程', { timeout: 120000 }, async () => {
  const { s } = await idleSession('B04');
  const base = cliProcs().length;
  assert.ok(base >= 1, `前置:空闲会话应有 1 个以上命令行进程,实际 ${base}`);
  const { value: r, max } = await sampleCli(() => ask(s, '1+1 等于几 QB04'));
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(max, base, `旁问期间命令行进程数最大值应等于旁问前的 ${base}`);
  assert.equal(sideOf('QB04').nativeMark, true, '旁问应由已在运行的会话进程直接给出(请求最后一条用户消息带 This is a side question)');
  assert.equal(cliProcs().length, base, '旁问之后命令行进程数应不变');
});

test('B05 主回合进行中第3秒旁问_主回合结束前返回正文_主回合最终完整无错误_旁问看得到进行中的用户消息', { timeout: 150000 }, async () => {
  const s = seededSession('B05');
  const t0 = Date.now();
  const turn = await sendMain(s, 'SLOW10 QB05主 请慢慢回答');
  await sleep(3000 - (Date.now() - t0));
  const r = await ask(s, '1+1 等于几 QB05');
  const doneWhenBtwReturned = turn.stream.events.some((e) => isDone(e.ev));
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.reply, sideOf('QB05').reply);
  assert.equal(doneWhenBtwReturned, false, '旁问返回时主回合还应在进行中');
  assert.equal(sideOf('QB05').nativeMark, true, '主回合进行中的旁问应由该会话进程直接给出(请求最后一条用户消息带 This is a side question)');
  assert.ok(Date.now() - t0 < 9000, `旁问应在主回合约 10 秒答完之前返回,实际 ${Date.now() - t0}ms`);
  const sideTexts = sideOf('QB05').texts.map((t) => t.text).join('\n');
  assert.ok(sideTexts.includes('SLOW10 QB05主'), '旁问看到的对话应包含正在进行的那一回合已发出的用户消息');
  assert.ok(await turn.stream.waitFor(isDone, 40_000), `主回合应正常结束:${turn.stream.summary()}`);
  const res = mainFinished(turn);
  assert.ok(res && res.is_error === false && res.subtype === 'success', `主回合 result 应成功,实际 ${JSON.stringify(res).slice(0, 300)}`);
  await sleep(1500);
  const tr = transcriptText(s.sid);
  for (let i = 0; i < 10; i += 1) assert.ok(tr.includes(`[S${i}]`), `主回合记录里应有完整回复,缺段 [S${i}]`);
  assert.equal(turn.stream.has((e) => e && e.type === 'error'), false, '主回合事件流不应出现 error 事件');
});

test('B06 主回合停在运行7秒的Bash工具调用上旁问_200并返回正文_工具结束后主回合正常完成', { timeout: 150000 }, async () => {
  const s = seededSession('B06');
  const turn = await sendMain(s, 'BASH7 QB06主 请执行命令');
  const t0 = Date.now();
  while (Date.now() - t0 < 20_000 && !up.mains('BASH7 QB06主').some((m) => m.reply === 'tool:Bash')) await sleep(100);
  assert.ok(up.mains('BASH7 QB06主').some((m) => m.reply === 'tool:Bash'), '前置:主回合应已发出 Bash 调用');
  await sleep(1000);
  const r = await ask(s, '1+1 等于几 QB06');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.reply, sideOf('QB06').reply);
  assert.equal(turn.stream.events.some((e) => isDone(e.ev)), false, '旁问返回时主回合应仍卡在工具调用上');
  assert.equal(sideOf('QB06').nativeMark, true, '工具调用期间的旁问应由该会话进程直接给出(请求最后一条用户消息带 This is a side question)');
  assert.ok(await turn.stream.waitFor(isDone, 40_000), `主回合应在工具结束后完成:${turn.stream.summary()}`);
  const res = mainFinished(turn);
  assert.ok(res && res.is_error === false, `主回合 result 应成功,实际 ${JSON.stringify(res).slice(0, 300)}`);
  assert.ok(up.mains('BASH7 QB06主').some((m) => m.toolResultTurn && m.reply === 'BASH7FINAL'), '工具结束后主回合应带着工具结果继续向上游发请求并得到正文');
  await sleep(1500);
  assert.ok(transcriptText(s.sid).includes('BASH7DONE'), '记录里应有 Bash 的输出 BASH7DONE');
});

test('B07 旁问带history_「问1」「答1」依序排在本次问题之前_不带history时没有旧旁问内容', { timeout: 120000 }, async () => {
  const { s } = await idleSession('B07');
  const r1 = await ask(s, '继续问 QB07a', { history: [{ q: '问1', a: '答1' }] });
  assert.equal(r1.status, 200, r1.text.slice(0, 300));
  const joined = sideOf('QB07a').texts.map((t) => t.text).join('\n');
  const iQ = joined.indexOf('问1'); const iA = joined.indexOf('答1', iQ); const iNow = joined.lastIndexOf('QB07a');
  assert.ok(iQ >= 0 && iA > iQ && iNow > iA, `「问1」「答1」应依序出现在本次问题之前,实际位置 问1=${iQ} 答1=${iA} 本次=${iNow}`);
  const r2 = await ask(s, '再问 QB07b');
  assert.equal(r2.status, 200, r2.text.slice(0, 300));
  const joined2 = sideOf('QB07b').texts.map((t) => t.text).join('\n');
  assert.equal(joined2.includes('问1'), false, '不带 history 时不应出现「问1」');
  assert.equal(joined2.includes('答1'), false, '不带 history 时不应出现「答1」');
});

test('B08 假上游对旁问先回529两次_第三次成功_最终200并返回正文且耗时在几秒内', { timeout: 120000 }, async () => {
  const { s } = await idleSession('B08');
  const r = await ask(s, 'R529B08 1+1 等于几 QB08');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.deepEqual(up.sides('QB08').map((x) => x.status), [529, 529, 200], '假上游应依次收到 3 次旁问请求:529、529、200');
  assert.equal(r.reply, up.sides('QB08').at(-1).reply);
  assert.deepEqual(r.lines.at(-1), { done: true });
  assert.ok(r.ms < 20_000, `耗时应在几秒内,实际 ${r.ms}ms`);
});

test('B09 假上游对旁问回500且声明不重试_非200的JSON错误含API error与500_之后同会话旁问正常_主会话可继续发消息', { timeout: 150000 }, async () => {
  const { s } = await idleSession('B09');
  const r = await ask(s, 'E500 1+1 等于几 QB09');
  assert.notEqual(r.status, 200, '上游 500 且没有任何回答文本时不得返回 200 加空流');
  assert.match(r.contentType, /^application\/json/);
  assert.deepEqual(r.deltas, [], '不得把错误文本当成正常回答(不应有 delta)');
  assert.equal(typeof r.json?.error, 'string', `响应应是 {error} 的 JSON,实际 ${r.text.slice(0, 300)}`);
  assert.match(r.json.error, /API error/i);
  assert.match(r.json.error, /500/);
  const ok = await ask(s, '再问一次 QB09ok');
  assert.equal(ok.status, 200, ok.text.slice(0, 300));
  assert.equal(ok.reply, sideOf('QB09ok').reply);
  const turn = await runMain(s, 'MQ2B09 第二轮');
  assert.ok(mainFinished(turn) && mainFinished(turn).is_error === false, '旁问失败之后主会话应仍能继续发消息并成功');
});

test('B10 假上游让旁问挂起_客户端2秒后断开_上游很快看到连接被关_之后旁问正常_主会话可继续发消息', { timeout: 150000 }, async () => {
  const { s } = await idleSession('B10');
  const t0 = Date.now();
  const r = await ask(s, 'HANG 1+1 等于几 QB10', {}, { abortAfterMs: 2000 });
  const abortAt = t0 + 2000;
  assert.equal(r.aborted, true, '前置:这次请求应由客户端在 2 秒时主动断开');
  const reqs = up.sides('QB10');
  assert.ok(reqs.length >= 1, '前置:假上游应收到过旁问请求');
  for (let i = 0; i < 80 && !reqs.every((x) => x.abortedAt); i += 1) await sleep(100);
  assert.deepEqual(reqs.map((x) => x.abortedAt > 0), reqs.map(() => true), '假上游应看到每个挂起的旁问请求连接被关闭');
  const lateBy = Math.max(...reqs.map((x) => x.abortedAt)) - abortAt;
  assert.ok(lateBy < 5000, `连接应在客户端断开后很快关闭,实际晚了 ${lateBy}ms`);
  const ok = await ask(s, '再问一次 QB10ok');
  assert.equal(ok.status, 200, ok.text.slice(0, 300));
  assert.equal(ok.reply, sideOf('QB10ok').reply);
  const turn = await runMain(s, 'MQ2B10 第二轮');
  assert.ok(mainFinished(turn) && mainFinished(turn).is_error === false, '断开旁问之后主会话应仍能继续发消息并成功');
});

test('B11 会话没有在运行的进程(只有记录文件)旁问_200并返回正文_上游请求含该会话历史_记录文件不变', { timeout: 120000 }, async () => {
  const s = seededSession('B11');
  const before = await settledSnapshot();
  const procsBefore = cliProcs().length;
  const r = await ask(s, '1+1 等于几 QB11');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  const side = sideOf('QB11');
  assert.equal(r.reply, side.reply);
  const joined = side.texts.map((t) => `${t.role}:${t.text}`).join('\n');
  assert.ok(joined.includes('user:SEEDQB11 旧的第一句'), '旁问请求应包含该会话记录里的用户消息');
  assert.ok(joined.includes('assistant:SEEDAB11 旧的第一句回复'), '旁问请求应包含该会话记录里的助手回复');
  await sleep(1500);
  assert.deepEqual(await settledSnapshot(), before, '旁问前后记录文件内容与个数应不变');
  assert.equal(cliProcs().length, procsBefore, '旁问结束后不应留下命令行进程');
});

test('B12 草稿旁问(不传sessionId)_200并返回正文_上游请求里没有任何已有会话的历史', { timeout: 120000 }, async () => {
  const { s } = await idleSession('B12');
  const draft = newSession('B12draft');
  const r = await btw({ question: '1+1 等于几 QB12', cwd: draft.cwd, model: draft.model });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  const side = sideOf('QB12');
  assert.equal(r.reply, side.reply);
  const joined = side.texts.map((t) => t.text).join('\n');
  assert.equal(/SEEDQ|SEEDA|MQ1B12|MAINREPLY/.test(joined), false, `草稿旁问不应带任何已有会话的历史,实际含 ${(joined.match(/SEEDQ\w*|SEEDA\w*|MQ1B12|MAINREPLY\d*/) || [''])[0]}`);
  assert.equal(side.texts.filter((t) => t.role === 'user').length, 1, '草稿旁问请求里应只有 1 条用户消息(本次问题)');
});

test('B13 自定义模型名的会话旁问_旁问请求使用与主回合相同的模型名', { timeout: 120000 }, async () => {
  const model = 'r235-custom-model-x';
  const { s, main } = await idleSession('B13', model);
  assert.equal(main.model, model, '前置:主回合发往上游的模型名应是自定义名');
  const r = await ask(s, '1+1 等于几 QB13');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(sideOf('QB13').model, main.model, '旁问请求的模型名应与主回合相同');
});

test('E1 非法请求_空问题与非法sessionId与以减号开头的sessionId与cwd不是目录_均为400且不起进程不访问上游', { timeout: 60000 }, async () => {
  const notDir = `${PROJECTS}-r235-not-a-dir.txt`;
  fs.writeFileSync(notDir, 'x');
  const okCwd = newSession('E1').cwd;
  const cases = [
    ['question 为空', { question: '', cwd: okCwd }, 'question is required'],
    ['sessionId 含非法字符', { question: 'QE1 问', sessionId: 'a b/../c;d', cwd: okCwd }, null],
    ['sessionId 以减号开头', { question: 'QE1 问', sessionId: '-abc', cwd: okCwd }, null],
    ['cwd 是文件不是目录', { question: 'QE1 问', sessionId: '11111111-1111-4111-8111-111111111111', cwd: notDir }, null],
  ];
  const upBefore = up.records.length; const procsBefore = cliProcs().length;
  const bad = [];
  for (const [name, body, exact] of cases) {
    const r = await api('POST', '/api/chat/btw', body);
    if (r.status !== 400) bad.push(`${name}:应 400,实际 ${r.status} ${r.text.slice(0, 120)}`);
    else if (typeof r.json?.error !== 'string' || !r.json.error) bad.push(`${name}:应带 {error} 文案,实际 ${r.text.slice(0, 120)}`);
    else if (exact && r.json.error !== exact) bad.push(`${name}:error 应为 ${exact},实际 ${r.json.error}`);
  }
  assert.deepEqual(bad, []);
  await sleep(500);
  assert.equal(up.records.length, upBefore, '非法请求不应访问上游');
  assert.equal(cliProcs().length, procsBefore, '非法请求不应起命令行进程');
});
