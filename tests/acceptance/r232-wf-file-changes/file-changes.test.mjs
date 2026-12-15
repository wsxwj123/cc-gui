// r232 验收:GET /api/sessions/<会话编号>/file-changes?projectHash=<工作区目录名>
// 只经 HTTP 接口取结果;夹具(会话记录)建在 run.sh 建的隔离家目录里。
// 每个用例自建独立的工作区目录名与会话编号,互不依赖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const BASE = process.env.R232_BASE;
const HOME = process.env.R232_HOME;
if (!BASE || !HOME) {
  throw new Error('缺 R232_BASE / R232_HOME:请用 run.sh 运行');
}

// ---------- 夹具工具 ----------
const T0 = Date.parse('2026-01-01T10:00:00.000Z');
const ts = (sec) => new Date(T0 + sec * 1000).toISOString();

function mkSession(tag) {
  const sid = crypto.randomUUID();
  const hash = `-r232-${tag}`;
  const projDir = path.join(HOME, '.claude', 'projects', hash);
  const ws = path.join(HOME, 'work', `r232-${tag}`);
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  let n = 0;
  return {
    sid, hash, projDir, ws,
    mainFile: path.join(projDir, `${sid}.jsonl`),
    subDir: path.join(projDir, sid, 'subagents'),
    wfDir: (run) => path.join(projDir, sid, 'subagents', 'workflows', run),
    nextId: () => `toolu_${tag}_${++n}`,
  };
}

function writeLines(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  fs.writeFileSync(file, text);
}

const promptLine = (text, t) => ({
  type: 'user', uuid: crypto.randomUUID(), parentUuid: null, timestamp: ts(t),
  message: { role: 'user', content: text },
});

function toolLines(s, name, input, t, { side = false, create = null } = {}) {
  const id = s.nextId();
  const call = {
    type: 'assistant', uuid: crypto.randomUUID(), timestamp: ts(t),
    message: { model: 'test-model', content: [{ type: 'tool_use', id, name, input }] },
  };
  const res = {
    type: 'user', uuid: crypto.randomUUID(), timestamp: ts(t + 0.5),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
  };
  if (create) res.toolUseResult = { type: 'create', filePath: create };
  if (side) { call.isSidechain = true; res.isSidechain = true; }
  return [call, res];
}

const editLines = (s, file, oldS, newS, t, opts) =>
  toolLines(s, 'Edit', { file_path: file, old_string: oldS, new_string: newS }, t, opts);
const writeFileLines = (s, file, content, t, opts) =>
  toolLines(s, 'Write', { file_path: file, content }, t, { ...opts, create: file });

/** 主对话:每轮 {prompt, t(提问时间), file(主对话改的文件)};主对话的改动在提问后 1 秒 */
function writeMain(s, rounds) {
  const lines = [];
  for (const r of rounds) {
    lines.push(promptLine(r.prompt, r.t));
    lines.push(...editLines(s, r.file, 'main-old', 'main-new', r.t + 1));
  }
  writeLines(s.mainFile, lines);
}

const defaultMain = (s) => writeMain(s, [{ prompt: '第一轮提问', t: 0, file: path.join(s.ws, 'main.txt') }]);

async function getChanges(s, { query = `projectHash=${encodeURIComponent(s.hash)}` } = {}) {
  const url = `${BASE}/api/sessions/${s.sid}/file-changes${query ? `?${query}` : ''}`;
  const r = await fetch(url);
  const body = await r.json();
  return { status: r.status, body };
}

async function ok(s) {
  const { status, body } = await getChanges(s);
  assert.equal(status, 200, `状态应为 200,实际 ${status}:${JSON.stringify(body)}`);
  assert.ok(Array.isArray(body), `返回应为数组,实际 ${JSON.stringify(body)}`);
  return body;
}

function mustFind(list, file, what) {
  const hit = list.find((e) => e.file === file);
  assert.ok(hit, `${what}:返回里没有 file 为 ${file} 的条目;现有 file 列表:${JSON.stringify(list.map((e) => e.file))}`);
  return hit;
}

// ---------- 行为清单 ----------

test('C1 工作流子代理用 Edit 改文件', async () => {
  const s = mkSession('c1');
  defaultMain(s);
  const f = path.join(s.ws, 'wf1.txt');
  writeLines(path.join(s.wfDir('wf_r1'), 'agent-aw1.jsonl'), editLines(s, f, 'wf-old-line', 'wf-new-line', 3, { side: true }));
  const list = await ok(s);
  const e = mustFind(list, f, '工作流子代理的 Edit 条目');
  assert.equal(e.subagent, 'aw1');
  assert.equal(e.messageUuid, null);
  assert.equal(e.type, 'edit');
  assert.equal(e.additions, 1);
  assert.equal(e.deletions, 1);
  assert.ok(typeof e.id === 'string' && e.id.startsWith('agent-aw1.jsonl:'), `id 应以 agent-aw1.jsonl: 开头,实际 ${e.id}`);
});

test('C2 工作流子代理 Write 新建文件与直属子代理同样处理', async () => {
  const s = mkSession('c2');
  defaultMain(s);
  const wfFile = path.join(s.ws, 'wf-new.txt');
  const topFile = path.join(s.ws, 'top-new.txt');
  const content = 'alpha\nbeta\n';
  writeLines(path.join(s.wfDir('wf_r1'), 'agent-aw2.jsonl'), writeFileLines(s, wfFile, content, 3, { side: true }));
  writeLines(path.join(s.subDir, 'agent-at2.jsonl'), writeFileLines(s, topFile, content, 3, { side: true }));
  const list = await ok(s);
  const top = mustFind(list, topFile, '直属子代理的 Write 条目');
  const wf = mustFind(list, wfFile, '工作流子代理的 Write 条目');
  assert.equal(top.subagent, 'at2');
  assert.equal(wf.subagent, 'aw2');
  assert.equal(wf.type, top.type);
  assert.equal(wf.additions, top.additions);
  assert.equal(wf.deletions, top.deletions);
});

test('C3 两次运行三个子代理各自出条目且 id 全局互不相同', async () => {
  const s = mkSession('c3');
  defaultMain(s);
  const plan = [
    ['wf_r1', 'aw1', 'a.txt'],
    ['wf_r1', 'aw3', 'b.txt'],
    ['wf_r2', 'aw4', 'c.txt'],
  ];
  plan.forEach(([run, agent, name], i) => {
    writeLines(path.join(s.wfDir(run), `agent-${agent}.jsonl`),
      editLines(s, path.join(s.ws, name), 'x-old', 'x-new', 3 + i, { side: true }));
  });
  const list = await ok(s);
  for (const [, agent, name] of plan) {
    const e = mustFind(list, path.join(s.ws, name), `子代理 ${agent} 的条目`);
    assert.equal(e.subagent, agent);
    assert.ok(e.id.startsWith(`agent-${agent}.jsonl:`), `id 应以 agent-${agent}.jsonl: 开头,实际 ${e.id}`);
  }
  const ids = list.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, `id 有重复:${JSON.stringify(ids)}`);
});

test('C4 工作流子代理与直属子代理同一时刻的改动回合归属相同', async () => {
  const s = mkSession('c4');
  const m1 = path.join(s.ws, 'm1.txt');
  const m2 = path.join(s.ws, 'm2.txt');
  writeMain(s, [
    { prompt: '第一轮提问', t: 0, file: m1 },
    { prompt: '第二轮提问', t: 10, file: m2 },
  ]);
  const files = {
    t1: path.join(s.ws, 'at1-r1.txt'), w1: path.join(s.ws, 'aw1-r1.txt'),
    t2: path.join(s.ws, 'at1-r2.txt'), w2: path.join(s.ws, 'aw1-r2.txt'),
  };
  writeLines(path.join(s.subDir, 'agent-at1.jsonl'), [
    ...editLines(s, files.t1, 'o', 'n', 2, { side: true }),
    ...editLines(s, files.t2, 'o', 'n', 12, { side: true }),
  ]);
  writeLines(path.join(s.wfDir('wf_r1'), 'agent-aw1.jsonl'), [
    ...editLines(s, files.w1, 'o', 'n', 2, { side: true }),
    ...editLines(s, files.w2, 'o', 'n', 12, { side: true }),
  ]);
  const list = await ok(s);
  const main1 = mustFind(list, m1, '第一轮主对话条目');
  const main2 = mustFind(list, m2, '第二轮主对话条目');
  assert.notEqual(main1.turnIndex, main2.turnIndex, '前提:两轮主对话改动的 turnIndex 应不同');
  const t1 = mustFind(list, files.t1, '第一轮直属子代理条目');
  const w1 = mustFind(list, files.w1, '第一轮工作流子代理条目');
  const t2 = mustFind(list, files.t2, '第二轮直属子代理条目');
  const w2 = mustFind(list, files.w2, '第二轮工作流子代理条目');
  for (const [a, b, label] of [[t1, w1, '第一轮'], [t2, w2, '第二轮']]) {
    assert.equal(b.turnIndex, a.turnIndex, `${label}:turnIndex`);
    assert.equal(b.turnPrompt, a.turnPrompt, `${label}:turnPrompt`);
    assert.equal(b.turnTs, a.turnTs, `${label}:turnTs`);
  }
  assert.equal(w2.turnIndex, main2.turnIndex, '第二轮工作流子代理的 turnIndex 应等于第二轮主对话改动的 turnIndex');
  assert.equal(t2.turnIndex, main2.turnIndex, '第二轮直属子代理的 turnIndex 应等于第二轮主对话改动的 turnIndex');
});

test('C5 直属子代理的条目照旧', async () => {
  const s = mkSession('c5');
  defaultMain(s);
  const f = path.join(s.ws, 'at1.txt');
  writeLines(path.join(s.subDir, 'agent-at1.jsonl'), editLines(s, f, 'old', 'new', 3, { side: true }));
  const list = await ok(s);
  const hits = list.filter((e) => e.file === f);
  assert.equal(hits.length, 1, `file 为 ${f} 的条目应恰好 1 条,实际 ${hits.length}`);
  assert.equal(hits[0].subagent, 'at1');
  assert.equal(hits[0].messageUuid, null);
  assert.ok(hits[0].id.startsWith('agent-at1.jsonl:'), `id 应以 agent-at1.jsonl: 开头,实际 ${hits[0].id}`);
});

test('C6 主对话条目照旧且全部排在子代理条目之前', async () => {
  const s = mkSession('c6');
  const mainF = path.join(s.ws, 'main-only.txt');
  writeMain(s, [{ prompt: '第一轮提问', t: 0, file: mainF }]);
  // 子代理改动的时间早于主对话改动,用来区分"按位置分组"与"按时间排序"
  const subF = path.join(s.ws, 'sub-early.txt');
  const wfF = path.join(s.ws, 'wf-early.txt');
  writeLines(path.join(s.subDir, 'agent-at1.jsonl'), editLines(s, subF, 'o', 'n', 0.2, { side: true }));
  writeLines(path.join(s.wfDir('wf_r1'), 'agent-aw1.jsonl'), editLines(s, wfF, 'o', 'n', 0.3, { side: true }));
  const list = await ok(s);
  const mainEntries = list.filter((e) => e.file === mainF);
  assert.equal(mainEntries.length, 1, '主对话条目应恰好 1 条');
  const m = mainEntries[0];
  assert.equal(Object.hasOwn(m, 'subagent'), false, '主对话条目不应有 subagent 键');
  assert.ok(!String(m.id).startsWith('agent-'), `主对话条目 id 不应以 agent- 开头,实际 ${m.id}`);
  const lastMain = Math.max(...list.map((e, i) => (Object.hasOwn(e, 'subagent') ? -1 : i)));
  const firstSub = list.findIndex((e) => Object.hasOwn(e, 'subagent'));
  assert.ok(firstSub !== -1, '应至少有一条子代理条目');
  assert.ok(lastMain < firstSub, `主对话条目应全部在子代理条目之前:最后一条主对话在 ${lastMain},第一条子代理在 ${firstSub}`);
});

test('C7 工作流目录里的 journal.jsonl 不产生条目,meta.json 有无不影响子代理条目', async () => {
  for (const withMeta of [true, false]) {
    const s = mkSession(withMeta ? 'c7m' : 'c7n');
    defaultMain(s);
    const jf = path.join(s.ws, 'journal-edit.txt');
    const af = path.join(s.ws, 'wf1.txt');
    const dir = s.wfDir('wf_r1');
    writeLines(path.join(dir, 'journal.jsonl'), editLines(s, jf, 'jo', 'jn', 3, { side: true }));
    writeLines(path.join(dir, 'agent-aw1.jsonl'), editLines(s, af, 'o', 'n', 4, { side: true }));
    if (withMeta) fs.writeFileSync(path.join(dir, 'agent-aw1.meta.json'), JSON.stringify({ agentType: 'general-purpose' }));
    const list = await ok(s);
    const label = withMeta ? '有 meta.json' : '没有 meta.json';
    assert.equal(list.some((e) => e.file === jf), false, `${label}:journal.jsonl 里的改动不应出现在返回里`);
    const e = mustFind(list, af, `${label}:aw1 的条目`);
    assert.equal(e.subagent, 'aw1', `${label}:subagent`);
  }
});

test('C8 工作流子代理记录首行不是 JSON 时跳过该行,其余改动照常返回', async () => {
  const s = mkSession('c8');
  defaultMain(s);
  const f = path.join(s.ws, 'wf5.txt');
  writeLines(path.join(s.wfDir('wf_r1'), 'agent-aw5.jsonl'), [
    'this is not json {{{',
    ...editLines(s, f, 'o', 'n', 3, { side: true }),
  ]);
  const list = await ok(s);
  const e = mustFind(list, f, '坏行之后的 Edit 条目');
  assert.equal(e.subagent, 'aw5');
});

test('C8 workflows 目录为空时只返回主对话与直属子代理的条目', async () => {
  const s = mkSession('c8e');
  const mainF = path.join(s.ws, 'main.txt');
  const subF = path.join(s.ws, 'at1.txt');
  writeMain(s, [{ prompt: '第一轮提问', t: 0, file: mainF }]);
  writeLines(path.join(s.subDir, 'agent-at1.jsonl'), editLines(s, subF, 'o', 'n', 3, { side: true }));
  fs.mkdirSync(path.join(s.subDir, 'workflows'), { recursive: true });
  const list = await ok(s);
  assert.deepEqual(list.map((e) => e.file), [mainF, subF]);
});

test('C9 缺 projectHash 返回 400 projectHash required', async () => {
  const s = mkSession('c9');
  defaultMain(s);
  const { status, body } = await getChanges(s, { query: '' });
  assert.equal(status, 400);
  assert.deepEqual(body, { error: 'projectHash required' });
});

test('C10 projectHash 含斜杠、反斜杠或 .. 返回 400 invalid id', async () => {
  const s = mkSession('c10');
  defaultMain(s);
  for (const bad of ['a/b', 'a\\b', '..', 'x..y']) {
    const { status, body } = await getChanges(s, { query: `projectHash=${encodeURIComponent(bad)}` });
    assert.equal(status, 400, `projectHash=${JSON.stringify(bad)} 应返回 400,实际 ${status}`);
    assert.deepEqual(body, { error: 'invalid id' }, `projectHash=${JSON.stringify(bad)}`);
  }
});

test('C11 没有 subagents 目录或 subagents 下没有 workflows 时只返回主对话条目', async () => {
  const a = mkSession('c11a');
  const aMain = path.join(a.ws, 'main.txt');
  writeMain(a, [{ prompt: '第一轮提问', t: 0, file: aMain }]);
  assert.deepEqual((await ok(a)).map((e) => e.file), [aMain], '没有 subagents 目录');

  const b = mkSession('c11b');
  const bMain = path.join(b.ws, 'main.txt');
  const bSub = path.join(b.ws, 'at1.txt');
  writeMain(b, [{ prompt: '第一轮提问', t: 0, file: bMain }]);
  writeLines(path.join(b.subDir, 'agent-at1.jsonl'), editLines(b, bSub, 'o', 'n', 3, { side: true }));
  assert.deepEqual((await ok(b)).map((e) => e.file), [bMain, bSub], '有 subagents 但没有 workflows');
});
