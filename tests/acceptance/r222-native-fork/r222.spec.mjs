// r222-native-fork · 接口用例 R1–R10(R11 在 r195 套件的第 5 条里)。
// 只依据 .devflow/r222-native-fork-接口.md:只通过 POST /api/fork、会话列表接口、读历史接口和会话记录文件观察,没看实现代码。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  forkOf, listItem, historyTokens, threeRounds, newWorkspace, listDir,
  uuid, rand, UUID_RE, userRec, asstRec, customTitleRec, queueRec, writeLines, rawLines, records, lastOfType, HOME,
  ROUND1, ROUND2, ROUND3,
} from './helpers/env.mjs';

const fileOf = (c, nsid) => path.join(c.dir, `${nsid}.jsonl`);
const bytes = (f) => fs.readFileSync(f);
const textOf = (rec) => {
  const ct = rec?.message?.content;
  if (typeof ct === 'string') return ct;
  return Array.isArray(ct) ? ct.filter((b) => b?.type === 'text').map((b) => b.text).join('') : '';
};
const SESSION_EMPTY = { ok: false, code: 'SESSION_EMPTY', error: '会话里还没有可分叉的消息' };

// ============================ 复现 / 回归用例 ============================

test('R1 【复现】整份分叉换新编号:新文件换新 uuid、带 forkedFrom、父子关系连在新编号上、半截行不带进来、权限 0600、源文件逐字节不变', async ({ request }) => {
  const c = threeRounds();
  fs.appendFileSync(c.file, '{"type":"user","mess'); // 末尾写了一半的行,没有换行
  const srcBytes = bytes(c.file);
  const r = await forkOf(request, { sessionId: c.sid, projectHash: c.hash });
  expect(r.status, r.text).toBe(200);
  const nid = r.json?.newSessionId;
  expect(UUID_RE.test(nid), `newSessionId 应是会话编号格式:${nid}`).toBe(true);
  expect(nid, '新编号不等于源编号').not.toBe(c.sid);
  const nf = fileOf(c, nid);
  expect(fs.existsSync(nf), '新文件应在同一会话目录').toBe(true);
  expect((fs.statSync(nf).mode & 0o777).toString(8), '新文件权限').toBe('600');
  const lines = rawLines(nf);
  const parsed = lines.map((l, i) => { try { return JSON.parse(l); } catch { throw new Error(`新文件第 ${i + 1} 行不是完整 JSON:${l.slice(0, 80)}`); } });
  const newUuids = new Set(parsed.map((x) => x.uuid).filter(Boolean));
  expect(newUuids.size, '新文件应有带 uuid 的记录').toBeGreaterThan(0);
  expect([...newUuids].filter((u) => c.sourceUuids.has(u)), '新文件 uuid 与源文件 uuid 的交集').toEqual([]);
  const msgs = parsed.filter((x) => x.type === 'user' || x.type === 'assistant');
  expect(msgs.length, '新文件里的用户 / 助手消息条数').toBe(8);
  for (const m of msgs) {
    expect(m.forkedFrom?.sessionId, `forkedFrom.sessionId(${textOf(m) || m.type})`).toBe(c.sid);
    expect(c.sourceUuids.has(m.forkedFrom?.messageUuid), `forkedFrom.messageUuid 应属于源文件 uuid 集合(${textOf(m) || m.type})`).toBe(true);
  }
  const q2 = msgs.find((m) => m.type === 'user' && textOf(m) === '第二问');
  expect(q2, '新文件里应有「第二问」').toBeTruthy();
  expect(q2.forkedFrom?.messageUuid, '「第二问」的 forkedFrom.messageUuid').toBe(c.q2);
  for (const x of parsed) {
    if (x.parentUuid !== null && x.parentUuid !== undefined) expect(newUuids.has(x.parentUuid), `parentUuid ${x.parentUuid} 应指向新文件里的 uuid`).toBe(true);
  }
  const want = [...ROUND1, ...ROUND2, ...ROUND3];
  expect(await historyTokens(request, c, nid), '新会话历史').toEqual(want);
  expect(await historyTokens(request, c), '源会话历史').toEqual(want);
  expect(bytes(c.file).equals(srcBytes), '源文件逐字节不变').toBe(true);
});

test('R2 【回归】锚点取在一轮中的任一条(Q2 / A2a / T2 / A2b):新会话 = 前两轮完整内容,没有第三轮;锚点 Q3 = 全部三轮;源文件不变', async ({ request }) => {
  const c = threeRounds();
  const srcBytes = bytes(c.file);
  const first2 = [...ROUND1, ...ROUND2];
  for (const [name, anchor] of [['Q2', c.q2], ['A2a', c.a2a], ['T2', c.t2], ['A2b', c.a2b]]) {
    const r = await forkOf(request, { sessionId: c.sid, projectHash: c.hash, upToUuid: anchor });
    expect(r.status, `${name} 分叉:${r.text}`).toBe(200);
    expect(await historyTokens(request, c, r.json.newSessionId), `${name} 为锚点的新会话历史`).toEqual(first2);
  }
  const r3 = await forkOf(request, { sessionId: c.sid, projectHash: c.hash, upToUuid: c.q3 });
  expect(r3.status, `Q3 分叉:${r3.text}`).toBe(200);
  expect(await historyTokens(request, c, r3.json.newSessionId), 'Q3 为锚点的新会话历史').toEqual([...first2, ...ROUND3]);
  expect(bytes(c.file).equals(srcBytes), '源文件逐字节不变').toBe(true);
});

test('R3a 【复现】给标题:去首尾空白、中间换行保留;文件里最后一条改名记录与会话列表 customTitle 都是该值', async ({ request }) => {
  const c = threeRounds();
  const wanted = `r222标题${rand()}${String.fromCharCode(10)}第二行`;
  const r = await forkOf(request, { sessionId: c.sid, projectHash: c.hash, title: `  ${wanted}  ` });
  expect(r.status, r.text).toBe(200);
  const nid = r.json.newSessionId;
  expect(lastOfType(records(fileOf(c, nid)), 'custom-title')?.customTitle, '新文件里最后一条 custom-title').toBe(wanted);
  expect((await listItem(request, c.hash, nid))?.customTitle, '会话列表里的 customTitle').toBe(wanted);
});

test('R3b 【复现】title 是数字 123:400 invalid title,会话目录里的文件与请求前完全相同', async ({ request }) => {
  const c = threeRounds();
  const before = listDir(c.dir);
  const r = await forkOf(request, { sessionId: c.sid, projectHash: c.hash, title: 123 });
  expect(r.status, r.text).toBe(400);
  expect(r.json).toEqual({ error: 'invalid title' });
  expect(listDir(c.dir), '会话目录文件列表').toEqual(before);
});

test('R3c 【复现】不给标题(省略 / null / 全空白):新会话 customTitle 都是「源名 (fork)」', async ({ request }) => {
  const c = threeRounds();
  const variants = [['省略', {}], ['null', { title: null }], ['全空白', { title: '   ' }]];
  for (const [name, extra] of variants) {
    const r = await forkOf(request, { sessionId: c.sid, projectHash: c.hash, ...extra });
    expect(r.status, `${name}:${r.text}`).toBe(200);
    expect((await listItem(request, c.hash, r.json.newSessionId))?.customTitle, `${name} 时新会话的 customTitle`).toBe(`${c.name} (fork)`);
  }
});

/** 同一会话编号在两个工作区各有一份:A(目录名排在后)与 B(目录名排在前)。 */
function twins({ aEmpty = false } = {}) {
  const sid = uuid();
  const a = newWorkspace('r222-z'); a.sid = sid; a.file = path.join(a.dir, `${sid}.jsonl`);
  const b = newWorkspace('r222-a'); b.sid = sid; b.file = path.join(b.dir, `${sid}.jsonl`);
  if (aEmpty) writeLines(a.file, []);
  else {
    const qa = uuid();
    writeLines(a.file, [customTitleRec(sid, `甲名${rand()}`), userRec(a, qa, null, 1, '甲问'), asstRec(a, uuid(), qa, 2, [{ type: 'text', text: '甲答' }])]);
  }
  const qb = uuid();
  writeLines(b.file, [customTitleRec(sid, `乙名${rand()}`), userRec(b, qb, null, 1, '乙问'), asstRec(b, uuid(), qb, 2, [{ type: 'text', text: '乙答' }])]);
  return { a, b };
}

test('R4a 【回归】同编号副本:以 A 的 projectHash 分叉,新文件只出现在 A 的目录,B 目录与 B 的文件不变,新会话含「甲问」不含「乙问」', async ({ request }) => {
  const { a, b } = twins();
  const bList = listDir(b.dir);
  const bBytes = bytes(b.file);
  const r = await forkOf(request, { sessionId: a.sid, projectHash: a.hash });
  expect(r.status, r.text).toBe(200);
  const nid = r.json.newSessionId;
  expect(fs.existsSync(fileOf(a, nid)), '新文件在 A 的目录').toBe(true);
  expect(fs.existsSync(fileOf(b, nid)), 'B 的目录里不应有新文件').toBe(false);
  expect(listDir(b.dir), 'B 目录文件列表').toEqual(bList);
  expect(bytes(b.file).equals(bBytes), 'B 那份字节不变').toBe(true);
  expect(await historyTokens(request, a, nid), '新会话历史').toEqual(['user:甲问', 'assistant:甲答']);
});

test('R4b 【复现】同编号副本:指定的 A 那份是 0 字节:409 SESSION_EMPTY,两个目录都没有新文件,B 不变', async ({ request }) => {
  const { a, b } = twins({ aEmpty: true });
  const aList = listDir(a.dir);
  const bList = listDir(b.dir);
  const bBytes = bytes(b.file);
  const r = await forkOf(request, { sessionId: a.sid, projectHash: a.hash });
  expect(r.status, r.text).toBe(409);
  expect(r.json).toEqual(SESSION_EMPTY);
  expect(listDir(a.dir), 'A 目录文件列表').toEqual(aList);
  expect(listDir(b.dir), 'B 目录文件列表').toEqual(bList);
  expect(bytes(b.file).equals(bBytes), 'B 那份字节不变').toBe(true);
});

test('R5 【复现】源会话只有记账行(改名 + 两条 queue-operation):409 SESSION_EMPTY,没有新文件,源文件不变', async ({ request }) => {
  const c = newWorkspace();
  writeLines(c.file, [customTitleRec(c.sid, `源名${rand()}`), queueRec(c.sid, 'enqueue', 1, '排队中的话'), queueRec(c.sid, 'dequeue', 2)]);
  const srcBytes = bytes(c.file);
  const before = listDir(c.dir);
  const r = await forkOf(request, { sessionId: c.sid, projectHash: c.hash });
  expect(r.status, r.text).toBe(409);
  expect(r.json).toEqual(SESSION_EMPTY);
  expect(listDir(c.dir), '会话目录文件列表').toEqual(before);
  expect(bytes(c.file).equals(srcBytes), '源文件不变').toBe(true);
});

/** 分支夹具:Q1、A1、Q2old、A2old(父 Q2old)、Q2new(父 A1)、A2new(父 Q2new),按此顺序写入。 */
function branched() {
  const c = newWorkspace();
  c.name = `源名${rand()}`;
  c.q1 = uuid(); c.a1 = uuid(); c.q2old = uuid(); c.a2old = uuid(); c.q2new = uuid(); c.a2new = uuid();
  writeLines(c.file, [
    customTitleRec(c.sid, c.name),
    userRec(c, c.q1, null, 1, '第一问'),
    asstRec(c, c.a1, c.q1, 2, [{ type: 'text', text: '第一答' }]),
    userRec(c, c.q2old, c.a1, 3, '旧第二问'),
    asstRec(c, c.a2old, c.q2old, 4, [{ type: 'text', text: '旧第二答' }]),
    userRec(c, c.q2new, c.a1, 5, '新第二问'),
    asstRec(c, c.a2new, c.q2new, 6, [{ type: 'text', text: '新第二答' }]),
  ]);
  return c;
}

test('R6a 【复现】锚点在旧对话上(A2old):409 FORK_ANCHOR_OFF_BRANCH,没有新文件,源文件不变', async ({ request }) => {
  const c = branched();
  const srcBytes = bytes(c.file);
  const before = listDir(c.dir);
  const r = await forkOf(request, { sessionId: c.sid, projectHash: c.hash, upToUuid: c.a2old });
  expect(r.status, r.text).toBe(409);
  expect(r.json).toEqual({ ok: false, code: 'FORK_ANCHOR_OFF_BRANCH', error: '这条消息已被回退或改写，请刷新会话后重试' });
  expect(listDir(c.dir), '会话目录文件列表').toEqual(before);
  expect(bytes(c.file).equals(srcBytes), '源文件不变').toBe(true);
});

test('R6b 【回归】锚点在当前对话上(Q2new):新会话历史 = 第一问 / 第一答 / 新第二问 / 新第二答,不含旧第二问', async ({ request }) => {
  const c = branched();
  const r = await forkOf(request, { sessionId: c.sid, projectHash: c.hash, upToUuid: c.q2new });
  expect(r.status, r.text).toBe(200);
  expect(await historyTokens(request, c, r.json.newSessionId)).toEqual(['user:第一问', 'assistant:第一答', 'user:新第二问', 'assistant:新第二答']);
});

test('R7 【回归】现有错误逐字不变:缺参 / 非法 sessionId / 非法 upToUuid / 非法 projectHash / 会话不存在 / 锚点不存在', async ({ request }) => {
  const c = threeRounds();
  const before = listDir(c.dir);
  const a = await forkOf(request, { projectHash: c.hash });
  expect([a.status, a.json], '只给 projectHash').toEqual([400, { error: 'sessionId and projectHash required' }]);
  const b = await forkOf(request, { sessionId: 'abc', projectHash: c.hash });
  expect([b.status, b.json], 'sessionId 为 abc').toEqual([400, { error: 'invalid sessionId' }]);
  const d = await forkOf(request, { sessionId: c.sid, projectHash: c.hash, upToUuid: 'abc' });
  expect([d.status, d.json], 'upToUuid 为 abc').toEqual([400, { error: 'invalid upToUuid' }]);
  const e = await forkOf(request, { sessionId: c.sid, projectHash: '../x' });
  expect([e.status, e.json], 'projectHash 为 ../x').toEqual([400, { error: 'invalid projectHash' }]);
  const f = await forkOf(request, { sessionId: uuid(), projectHash: c.hash });
  expect([f.status, f.json], '目录里没有的会话编号').toEqual([404, { error: 'session file not found' }]);
  const g = await forkOf(request, { sessionId: c.sid, projectHash: c.hash, upToUuid: uuid() });
  expect([g.status, g.json], '文件里没有的 upToUuid').toEqual([404, { error: 'upToUuid not found in session' }]);
  expect(listDir(c.dir), '会话目录里没有新文件').toEqual(before);
});

test('R8 【回归】同时两路整份分叉:都 200、新编号不同、两个新文件都在、历史都与源相同、没有 .forking 文件、源文件不变', async ({ request }) => {
  const c = threeRounds();
  const srcBytes = bytes(c.file);
  const [x, y] = await Promise.all([
    forkOf(request, { sessionId: c.sid, projectHash: c.hash }),
    forkOf(request, { sessionId: c.sid, projectHash: c.hash }),
  ]);
  expect([x.status, y.status], `${x.text} / ${y.text}`).toEqual([200, 200]);
  const nx = x.json.newSessionId; const ny = y.json.newSessionId;
  expect(nx, '两个新编号不同').not.toBe(ny);
  expect(fs.existsSync(fileOf(c, nx)) && fs.existsSync(fileOf(c, ny)), '两个新文件都在').toBe(true);
  const want = [...ROUND1, ...ROUND2, ...ROUND3];
  expect(await historyTokens(request, c, nx), '第一路新会话历史').toEqual(want);
  expect(await historyTokens(request, c, ny), '第二路新会话历史').toEqual(want);
  expect(listDir(c.dir).filter((n) => n.endsWith('.forking')), '目录里的 .forking 文件').toEqual([]);
  expect(bytes(c.file).equals(srcBytes), '源文件不变').toBe(true);
});

test('R9 【复现】会话目录只读(0555)时整份分叉:500 FORK_WRITE_FAILED 逐字、回复里没有 EACCES 与目录路径,恢复后无残留、源文件不变', async ({ request }) => {
  test.skip(typeof process.getuid === 'function' && process.getuid() === 0, 'root 不受目录权限限制');
  const c = threeRounds();
  const srcBytes = bytes(c.file);
  const before = listDir(c.dir);
  let r;
  fs.chmodSync(c.dir, 0o555);
  try {
    r = await forkOf(request, { sessionId: c.sid, projectHash: c.hash });
  } finally {
    fs.chmodSync(c.dir, 0o755);
  }
  expect(r.status, r.text).toBe(500);
  expect(r.json).toEqual({ ok: false, code: 'FORK_WRITE_FAILED', error: '写入分叉记录时出错' });
  expect(r.text.includes('EACCES'), '回复文本里不应出现 EACCES').toBe(false);
  expect(r.text.includes(c.dir) || r.text.includes(HOME), '回复文本里不应出现会话目录路径').toBe(false);
  expect(listDir(c.dir), '恢复权限后的目录文件列表').toEqual(before);
  expect(bytes(c.file).equals(srcBytes), '源文件不变').toBe(true);
});

test('R10 【复现】每次分叉清理 20 分钟前的 .<会话编号>.jsonl.forking;名字不合格式的、非 forking 的、10 分钟内的都保留且内容不变', async ({ request }) => {
  const c = threeRounds();
  const old = new Date(Date.now() - 20 * 60 * 1000);
  const files = [
    [`.${uuid()}.jsonl.forking`, 'old-uuid-forking', old],
    ['.r222-not-uuid.jsonl.forking', 'not-uuid-forking', old],
    ['notes.txt', 'notes', old],
    [`.${uuid()}.jsonl.forking`, 'fresh-uuid-forking', null],
  ];
  for (const [name, content, when] of files) {
    const p = path.join(c.dir, name);
    fs.writeFileSync(p, content);
    if (when) fs.utimesSync(p, when, when);
  }
  const r = await forkOf(request, { sessionId: c.sid, projectHash: c.hash });
  expect(r.status, r.text).toBe(200);
  expect(fs.existsSync(path.join(c.dir, files[0][0])), '20 分钟前的合格式临时文件应被清掉').toBe(false);
  for (const [name, content] of files.slice(1)) {
    const p = path.join(c.dir, name);
    expect(fs.existsSync(p), `${name} 应保留`).toBe(true);
    expect(fs.readFileSync(p, 'utf8'), `${name} 内容不变`).toBe(content);
  }
});
