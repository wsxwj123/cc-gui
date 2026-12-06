// check-r228-file-changes-uuid:GET /api/sessions/:sessionId/file-changes 的每条改动带 messageUuid(r228 接口 3.2.4、方案 T4)。
// node tests/unit/check-r228-file-changes-uuid.mjs
// 合成会话记录,行的先后照 .devflow/r228-spike/out/E9rule.transcript.jsonl(提问行 → 快照行 → 助手记录 → file-history-delta → 工具结果)。
//   C1 普通一轮:Edit、MultiEdit、Write、NotebookEdit 带这一轮的编号;第二轮换成第二轮的编号;旧写法 isSnapshotUpdate 的更新行不改归属
//   C2 并入消息:两条提问之间没有单独的快照行,改动归到之前最近那一行(回合划分照旧)
//   C3 子代理:恒为 null,子代理记录里即使有快照行也不认(经路由)
//   C4 Bash:恒为 null(键在、值为 null)
//   C5 没有快照行:null;快照行之前的改动、最近一行取不到编号时也是 null(不退回更早的一行)
//   另:其余字段与不认快照行时逐字相同;编号与 file-history-restore.js 的 readFileHistory 取法一致(单文件恢复按它查登记)。
// 临时 HOME;端口 6900–6990;不起命令行、不连网。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r228-fcu-')));
process.env.HOME = tmp; process.env.USERPROFILE = tmp; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
const { default: express } = await import('express');
const { default: fileChangesRoutes, extractFileChanges } = await import('../../server/routes/file-changes.js');
const { readFileHistory } = await import('../../server/services/file-history-restore.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}

const WS = path.join(tmp, 'ws');
const at = (f) => path.join(WS, f);
const SID = 'e2280000-0000-4000-8000-0000000000f1';
const PH = '-r228-fcu-ws';
const U1 = 'f2280000-0000-4000-8000-0000000000a1';
const U2 = 'f2280000-0000-4000-8000-0000000000a2';
const U3 = 'f2280000-0000-4000-8000-0000000000a3';
const M3 = 'f2280000-0000-4000-8000-0000000000b3'; // 并入第三轮的消息:没有自己的快照行
const U9 = 'f2280000-0000-4000-8000-0000000000c9'; // 只出现在子代理记录里的快照行
const T = (n) => `2026-12-06T06:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`;

let seq = 0;
const prompt = (uuid, text, n) => ({ type: 'user', uuid, parentUuid: null, timestamp: T(n), message: { role: 'user', content: text } });
const snap = (id, n, { update = false } = {}) => ({
  type: 'file-history-snapshot', messageId: id, snapshot: { messageId: id, trackedFileBackups: {}, timestamp: T(n) }, isSnapshotUpdate: update,
});
const tool = (name, input, n) => {
  seq += 1;
  return { type: 'assistant', uuid: `a-${seq}`, timestamp: T(n), message: { model: 'claude-test', content: [{ type: 'tool_use', id: `toolu_${seq}`, name, input }] } };
};
const result = (rec, n, toolUseResult) => ({
  type: 'user', uuid: `r-${++seq}`, timestamp: T(n), ...(toolUseResult ? { toolUseResult } : {}),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: rec.message.content[0].id, content: 'ok' }] },
});
const delta = (id, tp) => ({ type: 'file-history-delta', snapshotMessageId: id, trackingPath: tp, backup: { backupFileName: null, version: 1, realParentDir: WS } });
const edit = (f, n) => tool('Edit', { file_path: at(f), old_string: `orig-${f}`, new_string: `new-${f}` }, n);

// 主会话记录:三轮。第一轮四种写文件工具 + 一条 Bash;第二轮有一行旧写法的更新行;第三轮中途并入一条消息。
const t1Edit = edit('a.txt', 3);
const t1Multi = tool('MultiEdit', { file_path: at('b.txt'), edits: [{ old_string: 'b1', new_string: 'B1' }, { old_string: 'b2', new_string: 'B2' }] }, 5);
const t1Write = tool('Write', { file_path: at('n1.txt'), content: 'n1\n' }, 7);
const t1Nb = tool('NotebookEdit', { notebook_path: at('nb.ipynb'), cell_id: 'c1', new_source: 'print(1)', edit_mode: 'replace' }, 9);
const t1Bash = tool('Bash', { command: 'rm -f old.log && touch made-by-bash.txt' }, 11);
const t2Edit = edit('a.txt', 22);
const t2Write = tool('Write', { file_path: at('n2.txt'), content: 'n2\n' }, 26);
const t3Edit = edit('c.txt', 33);
const t3MergedEdit = edit('d.txt', 37);
const t3Bash = tool('Bash', { command: 'mv d.txt d2.txt' }, 39);
const MAIN = [
  { type: 'queue-operation', operation: 'enqueue', timestamp: T(0) },
  prompt(U1, '第一轮:改 a、b,新建 n1,改 nb', 1),
  { type: 'attachment', timestamp: T(1) },
  snap(U1, 2),
  t1Edit, delta(U1, 'a.txt'), result(t1Edit, 4),
  t1Multi, delta(U1, 'b.txt'), result(t1Multi, 6),
  t1Write, delta(U1, 'n1.txt'), result(t1Write, 8, { type: 'create', filePath: at('n1.txt') }),
  t1Nb, delta(U1, 'nb.ipynb'), result(t1Nb, 10),
  t1Bash, result(t1Bash, 12),
  prompt(U2, '第二轮:再改 a,新建 n2', 20),
  snap(U2, 21),
  t2Edit, result(t2Edit, 23),
  snap(U2, 24, { update: true }), // 旧版命令行把本轮新追踪的文件写成一行更新行,编号仍是本轮
  t2Write, result(t2Write, 27, { type: 'create', filePath: at('n2.txt') }),
  prompt(U3, '第三轮:改 c', 30),
  snap(U3, 31),
  t3Edit, delta(U3, 'c.txt'), result(t3Edit, 34),
  prompt(M3, '顺便把 d 也改了', 35), // 回合中途并入的消息:命令行不为它单独写快照行
  t3MergedEdit, delta(U3, 'd.txt'), result(t3MergedEdit, 38),
  t3Bash, result(t3Bash, 40),
];
const uuidsOf = (list, file) => list.filter((c) => c.file === file).map((c) => c.messageUuid);

await check('C1 普通一轮:Edit、MultiEdit(每段一条)、Write、NotebookEdit 带所属那一轮的编号;更新行不改归属', async () => {
  const list = extractFileChanges(MAIN);
  assert.deepEqual(uuidsOf(list, at('a.txt')), [U1, U2], 'a.txt:第一轮的 Edit 归第一轮,第二轮的 Edit 归第二轮');
  assert.deepEqual(uuidsOf(list, at('b.txt')), [U1, U1], 'MultiEdit 两段都归第一轮');
  assert.deepEqual(uuidsOf(list, at('n1.txt')), [U1], 'Write');
  assert.deepEqual(uuidsOf(list, at('nb.ipynb')), [U1], 'NotebookEdit');
  assert.deepEqual(uuidsOf(list, at('n2.txt')), [U2], '更新行之后的改动仍归第二轮');
  for (const c of list) assert.ok(Object.hasOwn(c, 'messageUuid'), `每条都带 messageUuid 键:${c.id}`);
});

await check('C2 并入消息:两条提问之间没有快照行,改动归到之前最近那一行;回合划分照旧', async () => {
  const list = extractFileChanges(MAIN);
  const c = list.find((x) => x.file === at('c.txt'));
  const d = list.find((x) => x.file === at('d.txt'));
  assert.equal(c.messageUuid, U3);
  assert.equal(d.messageUuid, U3, '并入消息之后的改动归第三轮的快照行');
  assert.equal(d.turnIndex, c.turnIndex + 1, '回合编号照旧按真用户输入递增(并入消息仍算新的一段)');
  assert.equal(d.turnPrompt, '顺便把 d 也改了');
});

await check('C4 Bash:恒为 null,即使前面有快照行', async () => {
  const bash = extractFileChanges(MAIN).filter((x) => x.type === 'bash');
  assert.equal(bash.length, 2, '两条会改文件的 Bash');
  for (const b of bash) {
    assert.ok(Object.hasOwn(b, 'messageUuid'), 'Bash 条目也带这个键');
    assert.equal(b.messageUuid, null);
  }
});

await check('C5 没有快照行:null;快照行之前的改动、最近一行取不到编号时也是 null', async () => {
  const noSnap = MAIN.filter((r) => r.type !== 'file-history-snapshot');
  const list = extractFileChanges(noSnap);
  assert.ok(list.length > 0);
  for (const c of list) assert.equal(c.messageUuid, null, `没有快照行的会话(开启原生快照之前的回合):${c.id}`);
  const early = edit('early.txt', 50);
  const late = edit('late.txt', 56);
  const list2 = extractFileChanges([
    prompt(U1, '先有改动后有快照行', 49), early, result(early, 51),
    snap(U1, 52), edit('mid.txt', 53),
    prompt(U2, '这一轮的快照行坏了', 54),
    { type: 'file-history-snapshot', snapshot: { trackedFileBackups: {} }, isSnapshotUpdate: false },
    late, result(late, 57),
  ]);
  assert.deepEqual(list2.map((x) => [path.basename(x.file), x.messageUuid]), [['early.txt', null], ['mid.txt', U1], ['late.txt', null]],
    '快照行之前的改动为 null;最近一行取不到编号时为 null,不退回上一轮');
});

await check('其余字段不变:去掉 messageUuid 后,与不认快照行时的结果逐字相同', async () => {
  const strip = (list) => list.map(({ messageUuid, ...rest }) => rest);
  assert.deepEqual(strip(extractFileChanges(MAIN)), strip(extractFileChanges(MAIN.filter((r) => r.type !== 'file-history-snapshot'))));
  const withId = extractFileChanges(MAIN).find((x) => x.file === at('n1.txt'));
  assert.equal(withId.isNewFile, true, 'Write 的 isNewFile 照旧按工具结果回填');
  assert.equal(withId.turnIndex, 1);
});

await check('编号取法与 readFileHistory 一致:非 null 的编号都能在那一轮的登记里找到', async () => {
  const turns = readFileHistory(MAIN);
  const ids = [...new Set(extractFileChanges(MAIN).map((c) => c.messageUuid).filter(Boolean))];
  assert.deepEqual(ids, [U1, U2, U3]);
  for (const id of ids) assert.ok(turns.has(id), `readFileHistory 里有 ${id}`);
  // 只有 snapshot.messageId(行上没有)或只有行上的 messageId 时,两边取到同一个编号
  for (const line of [{ type: 'file-history-snapshot', snapshot: { messageId: U2, trackedFileBackups: {} } }, { type: 'file-history-snapshot', messageId: U3, snapshot: { trackedFileBackups: {} } }]) {
    const e = edit('x.txt', 59);
    const [c] = extractFileChanges([line, e]);
    assert.ok(readFileHistory([line]).has(c.messageUuid), `取到 ${c.messageUuid}`);
  }
});

// ---------- 经路由:主会话 + 子代理 ----------
const projDir = path.join(tmp, '.claude', 'projects', PH);
fs.mkdirSync(path.join(projDir, SID, 'subagents'), { recursive: true });
const toJsonl = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';
fs.writeFileSync(path.join(projDir, `${SID}.jsonl`), toJsonl(MAIN));
const subEdit = edit('s.txt', 24);
const subWrite = tool('Write', { file_path: at('s2.txt'), content: 's2\n' }, 25);
fs.writeFileSync(path.join(projDir, SID, 'subagents', 'agent-x1.jsonl'), toJsonl([
  prompt('sub-p1', '子代理的任务', 23), snap(U9, 23), subEdit, result(subEdit, 24), subWrite, result(subWrite, 25),
]));

const app = express();
app.use('/api', fileChangesRoutes);
let server = null;
let port = 0;
for (let i = 0; i < 40 && !server; i++) {
  const p = 6900 + Math.floor(Math.random() * 91); // 6900–6990
  try {
    server = await new Promise((resolve, reject) => { const s = app.listen(p, '127.0.0.1', () => resolve(s)); s.once('error', reject); });
    port = p;
  } catch { server = null; }
}
assert.ok(server, '6900–6990 没有空闲端口');
function get(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: `/api${p}` }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

await check('C3 子代理(经路由):子代理条目恒为 null,子代理记录里的快照行不认;主会话条目照常带编号', async () => {
  const r = await get(`/sessions/${SID}/file-changes?projectHash=${encodeURIComponent(PH)}`);
  assert.equal(r.status, 200);
  const sub = r.body.filter((c) => c.subagent);
  assert.deepEqual(sub.map((c) => [path.basename(c.file), c.subagent, c.messageUuid]), [['s.txt', 'x1', null], ['s2.txt', 'x1', null]]);
  for (const c of sub) assert.ok(Object.hasOwn(c, 'messageUuid'));
  assert.equal(sub[0].turnIndex, 2, '子代理改动照旧按时间归入主时间线的第二轮');
  const main = r.body.filter((c) => !c.subagent);
  assert.deepEqual(main, JSON.parse(JSON.stringify(extractFileChanges(MAIN))), '主会话条目与直接提取的结果相同');
  assert.deepEqual(uuidsOf(main, at('a.txt')), [U1, U2]);
});

await new Promise((resolve) => server.close(resolve));
const passed = results.filter(Boolean).length;
console.log(`\ncheck-r228-file-changes-uuid: ${passed} passed, ${results.length - passed} failed`);
fs.rmSync(tmp, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
process.exit(passed === results.length ? 0 : 1);
