// r234-title-native · 起标题改用命令行原生能力。只依据接口文件的行为清单与错误契约,经 HTTP 接口 + 真实命令行(沙箱内)+ 本机假上游观测。
// 用例名前缀 T<n> 与接口文件「行为清单」第 n 条对应(T0 = 错误契约里的空 firstUser)。
// 「起标题请求」= 假上游收到的没有工具定义的请求(主回合请求带工具定义);按首条消息里的唯一标记归到各自的用例。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HAIKU, MAIN_MODEL, TMP, api, rid, startUpstream, upstream, titleReqs, mainReqs, mark, newCtx, seedOld, records, aiTitles, chat, waitReply, sendAndWait, waitAiTitle, postTitle, listItem, sleep } from './helpers.mjs';

let up;
before(async () => { up = await startUpstream(); });
after(async () => { if (up) await up.stop(); });
test.beforeEach(() => { upstream.titleMode = 'ok'; });
const dump = (label, extra) => { if (process.env.R234_DEBUG) { for (const r of upstream.records) console.log(`[dump ${label}] #${r.n} main=${r.isMain} model=${r.model} mode=${r.mode} body=${r.text.slice(0, 400).replace(/\s+/g, ' ')}`); if (extra) console.log(`[dump ${label}] ${JSON.stringify(extra)}`); } };
const LONG1 = '请帮我整理一下这份季度销售数据并指出异常波动的月份';
const LONG2 = '另外再补充一个关于同比增长率的分析问题请一并回答';
const tagOf = (p) => `R234M${p}${rid().slice(0, 6)}`;
/** 老会话:先写一份没有标题的记录(首条真实用户消息 first),再发一条消息让会话进程在运行。返回 ctx 与标记。 */
async function oldSession(p, first, tagFirst = true) {
  const ctx = newCtx(p); const m = tagOf(p);
  seedOld(ctx, tagFirst ? `${m} ${first}` : first);
  await sendAndWait(ctx, `${m}B ${LONG2}`, `${m}B`);
  return { ctx, m, first: tagFirst ? `${m} ${first}` : first };
}
const noNewTitleReq = (m, w, why) => assert.equal(titleReqs(m, w).length, 0, `${why}:上游不应收到起标题请求,实际 ${titleReqs(m, w).length} 次`);

test('T0 请求体里firstUser为空串_返回200且title为空串_不向上游发请求', async () => {
  const ctx = newCtx('t0'); const w = mark();
  const r = await postTitle(ctx, '');
  assert.equal(r.status, 200); assert.deepEqual(r.json, { title: '' });
  assert.equal(upstream.records.filter((x) => x.n > w).length, 0, '不应有任何上游请求');
});

test('T1 新会话_首条消息超过10字_会话记录出现ai-title_侧栏显示该标题_上游起标题请求不超过1次', { timeout: 120000 }, async () => {
  const ctx = newCtx('t1', true); const m = tagOf('1'); const w = mark();
  await sendAndWait(ctx, `${m} ${LONG1}`, m);
  const titles = await waitAiTitle(ctx);
  await sleep(1500);
  const item = await listItem(ctx);
  dump('T1', item);
  assert.ok(titles.length >= 1 && titles[0].length > 0, `会话记录应出现非空的 ai-title,实际 ${JSON.stringify(titles)}`);
  assert.equal(new Set(aiTitles(ctx)).size, 1, `会话记录里的 ai-title 应是同一个标题(命令行自己会把同一标题再追加一遍,不要求只有一行),实际 ${JSON.stringify(aiTitles(ctx))}`);
  assert.equal(item?.aiTitle, titles[0], `侧栏列表项的 aiTitle 应等于记录里的标题,实际 ${JSON.stringify(item)}`);
  assert.ok(titleReqs(m, w).length <= 1, `上游收到的起标题请求应不超过 1 次,实际 ${titleReqs(m, w).length}`);
});

test('T2 新会话已有命令行写的标题_POST带sessionId_返回该标题且source为jsonl_上游没有新的起标题请求', { timeout: 120000 }, async () => {
  const ctx = newCtx('t2', true); const m = tagOf('2');
  await sendAndWait(ctx, `${m} ${LONG1}`, m);
  const titles = await waitAiTitle(ctx); await sleep(1000);
  assert.ok(titles.length >= 1 && new Set(titles).size === 1, `前置:命令行应已写入同一个 ai-title,实际 ${JSON.stringify(titles)}`);
  const w = mark();
  const r = await postTitle(ctx, `${m} ${LONG1}`);
  await sleep(800);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { title: titles[0], source: 'jsonl' });
  noNewTitleReq(m, w, 'POST 之后');
});

test('T15 新会话命令行已写好ai-title_POST起标题带sessionId_从请求到返回耗时小于1秒', { timeout: 120000 }, async () => {
  const ctx = newCtx('t15', true); const m = tagOf('15');
  await sendAndWait(ctx, `${m} ${LONG1}`, m);
  const titles = await waitAiTitle(ctx); await sleep(1000);
  assert.ok(titles.length >= 1 && new Set(titles).size === 1, `前置:命令行应已写入同一个 ai-title,实际 ${JSON.stringify(titles)}`);
  const r = await postTitle(ctx, `${m} ${LONG1}`);
  assert.equal(r.json?.title, titles[0], `应返回已有标题,实际 ${r.text}`);
  assert.ok(r.ms < 1000, `耗时应小于 1000ms,实际 ${r.ms}ms`);
});

test('T3 老会话没有标题_发超过10字的消息后POST起标题_返回非空标题且source为native_记录追加1行ai-title_上游收到1次起标题请求', { timeout: 120000 }, async () => {
  const { ctx, m, first } = await oldSession('3', LONG1); const w = mark();
  const r = await postTitle(ctx, first);
  dump('T3');
  assert.equal(r.status, 200);
  assert.equal(r.json?.source, 'native', `source 应为 native,实际 ${r.text}`);
  assert.ok(typeof r.json?.title === 'string' && r.json.title.length > 0, `title 应非空,实际 ${r.text}`);
  assert.ok(aiTitles(ctx).length >= 1 && aiTitles(ctx).every((t) => t === r.json.title), `会话记录应追加 ai-title,内容都等于返回的标题 ${r.json.title},实际 ${JSON.stringify(aiTitles(ctx))}`);
  assert.equal(titleReqs(m, w).length, 1, `上游应收到 1 次起标题请求,实际 ${titleReqs(m, w).length}`);
});

test('T4 同一老会话紧接着再POST同样请求_返回同一标题_上游没有新的起标题请求', { timeout: 120000 }, async () => {
  const { ctx, m, first } = await oldSession('4', LONG1);
  const r1 = await postTitle(ctx, first);
  assert.ok(r1.json?.title, `前置:第一次应拿到非空标题,实际 ${r1.text}`);
  const w = mark();
  const r2 = await postTitle(ctx, first); await sleep(800);
  assert.equal(r2.status, 200);
  assert.equal(r2.json?.title, r1.json.title, '两次应返回同一标题');
  assert.deepEqual([...new Set(aiTitles(ctx))], [r1.json.title], `会话记录里的 ai-title 应只有同一个标题,实际 ${JSON.stringify(aiTitles(ctx))}`);
  noNewTitleReq(m, w, '第二次 POST');
});

test('T5 老会话首条消息是「继续」_POST返回空标题_上游没有起标题请求_会话记录没有ai-title', { timeout: 120000 }, async () => {
  const ctx = newCtx('t5'); const m = tagOf('5');
  seedOld(ctx, '继续');
  await sendAndWait(ctx, `${m}B ${LONG2}`, `${m}B`);
  const w = mark();
  const r = await postTitle(ctx, `${m}B ${LONG2}`); await sleep(800);
  assert.equal(r.status, 200); assert.deepEqual(r.json, { title: '' });
  assert.equal(upstream.records.filter((x) => !x.isMain && x.n > w).length, 0, '上游不应收到任何起标题请求');
  assert.deepEqual(aiTitles(ctx), [], '会话记录不应有 ai-title');
});

test('T6 老会话随后发了很长的新消息再POST_标题素材仍是首条消息而不是新消息', { timeout: 120000 }, async () => {
  const { ctx, m } = await oldSession('6', LONG1);
  const newMsg = `${m}C R234NEWLONG ${LONG2}${LONG2}${LONG2}`;
  await sendAndWait(ctx, newMsg, `${m}C`);
  const w = mark();
  const r = await postTitle(ctx, newMsg);
  const reqs = titleReqs(m, w);
  assert.equal(r.status, 200);
  assert.equal(reqs.length, 1, `上游应收到 1 次起标题请求,实际 ${reqs.length}`);
  assert.ok(reqs[0].text.includes(`${m} ${LONG1}`), '起标题请求的素材应含首条消息');
  assert.ok(!reqs[0].text.includes('R234NEWLONG'), '起标题请求的素材不应含后来发的新消息');
});

test('T7 上游起标题请求返回500_POST在15秒内返回空标题_10分钟内再POST立即返回空且上游没有新的起标题请求', { timeout: 90000 }, async () => {
  const { ctx, m, first } = await oldSession('7', LONG1);
  upstream.titleMode = '500';
  const r1 = await postTitle(ctx, first);
  assert.equal(r1.status, 200); assert.deepEqual(r1.json, { title: '' });
  assert.ok(r1.ms <= 15500, `第一次应在 15 秒内返回,实际 ${r1.ms}ms`);
  await sleep(1500);
  const n1 = titleReqs(m).length; assert.ok(n1 >= 1, `前置:第一次应已向上游发过起标题请求,实际 ${n1}`);
  const r2 = await postTitle(ctx, first); await sleep(1000);
  assert.deepEqual(r2.json, { title: '' });
  assert.ok(r2.ms < 2000, `第二次应立即返回,实际 ${r2.ms}ms`);
  assert.equal(titleReqs(m).length, n1, `第二次不应再向上游发起标题请求(之前 ${n1} 次)`);
});

for (const [mode, label] of [['empty', '空内容'], ['nonjson', '非JSON']]) {
  test(`T8 上游起标题请求返回${label}_POST返回空标题_会话记录没有ai-title_侧栏仍显示首条消息文字`, { timeout: 90000 }, async () => {
    const { ctx, first } = await oldSession('8', LONG1);
    upstream.titleMode = mode;
    const r = await postTitle(ctx, first);
    const item = await listItem(ctx);
    assert.equal(r.status, 200); assert.deepEqual(r.json, { title: '' });
    assert.ok(r.ms <= 15500, `应在 15 秒内返回,实际 ${r.ms}ms`);
    assert.deepEqual(aiTitles(ctx), [], '会话记录不应有 ai-title');
    assert.ok(item && !item.aiTitle, `侧栏列表项不应有 aiTitle,实际 ${JSON.stringify(item)}`);
    assert.ok(JSON.stringify(item).includes(first), `侧栏列表项应仍显示首条消息文字,实际 ${JSON.stringify(item)}`);
  });
}

test('T9 起标题失败后同一会话继续发消息_回合照常结束_回复正常落盘', { timeout: 120000 }, async () => {
  const { ctx, m, first } = await oldSession('9', LONG1);
  upstream.titleMode = '500';
  const r = await postTitle(ctx, first);
  assert.equal(r.status, 200, `起标题接口本身应 200,实际 ${r.status}`);
  const send = await chat(ctx, `${m}C ${LONG2}`);
  assert.equal(send.status, 200, `起标题失败后发消息应 200,实际 ${send.status} ${send.text.slice(0, 200)}`);
  assert.equal(await waitReply(ctx, `${m}C`), true, '60 秒内应收到该条消息的正常回复 R234REPLY');
  assert.equal(mainReqs(`${m}C`).length >= 1, true, '上游应收到这条消息的主请求');
});

test('T10 没有在运行的会话进程_POST返回空标题_不向上游发起标题请求_系统临时目录下没有出现cgui-title子目录', { timeout: 120000 }, async () => {
  const ctx = newCtx('t10'); const m = tagOf('10');
  seedOld(ctx, `${m} ${LONG1}`);
  await sendAndWait(ctx, `${m}B ${LONG2}`, `${m}B`, { keepAlive: false });
  await sleep(5000); // 等会话进程退出
  const titleDir = path.join(TMP, 'cgui-title');
  const seen = new Set();
  const scan = () => { try { for (const f of fs.readdirSync(titleDir)) seen.add(f); } catch { /* 目录不存在 */ } try { for (const f of fs.readdirSync(TMP)) if (f.includes('cgui-title')) seen.add(`@${f}`); } catch { /* 忽略 */ } };
  scan(); const before = new Set(seen); seen.clear();
  const timer = setInterval(scan, 10); const w = mark();
  const r = await postTitle(ctx, `${m} ${LONG1}`);
  clearInterval(timer); scan(); await sleep(500);
  assert.equal(r.status, 200); assert.deepEqual(r.json, { title: '' });
  assert.deepEqual([...seen].filter((x) => !before.has(x)), [], '临时目录下不应新出现 cgui-title 子目录');
  noNewTitleReq(m, w, '没有会话进程');
  assert.deepEqual(aiTitles(ctx), [], '会话记录不应有 ai-title');
});

test('T11 设了ANTHROPIC_DEFAULT_HAIKU_MODEL_老会话补标题那次请求用该模型_主回合用会话模型', { timeout: 120000 }, async () => {
  const { ctx, m, first } = await oldSession('11', LONG1); const w = mark();
  const r = await postTitle(ctx, first);
  assert.ok(r.json?.title, `前置:应拿到标题,实际 ${r.text}`);
  const t = titleReqs(m, w);
  assert.ok(t.length >= 1, '上游应收到起标题请求');
  assert.deepEqual([...new Set(t.map((x) => x.model))], [HAIKU], '起标题请求应使用 ANTHROPIC_DEFAULT_HAIKU_MODEL');
  const mains = mainReqs(`${m}B`);
  assert.ok(mains.length >= 1, '上游应收到主请求');
  assert.deepEqual([...new Set(mains.map((x) => x.model))], [MAIN_MODEL], '主回合应使用会话模型');
});

test('T12 用户已手动改名_再POST起标题_侧栏标题仍是手改的名字', { timeout: 120000 }, async () => {
  const { ctx, first } = await oldSession('12', LONG1);
  const name = `手改名${rid().slice(0, 6)}`;
  const rn = await api('PUT', '/api/prefs/custom-titles', { sessionId: ctx.sid, title: name });
  assert.equal(rn.status, 200, `前置:改名应 200,实际 ${rn.status} ${rn.text}`);
  const r = await postTitle(ctx, first);
  const item = await listItem(ctx);
  assert.equal(r.status, 200);
  assert.equal(item?.customTitle, name, `侧栏列表项的 customTitle 应仍是手改名,实际 ${JSON.stringify(item)}`);
});
