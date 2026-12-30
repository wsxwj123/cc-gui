// check-r369-write-overwrite-diff: Write 覆写已有文件三级旧内容回查与安全守卫白盒单元测试（P1-DIFF-WRITE-01）。
// 运行：node tests/unit/check-r369-write-overwrite-diff.mjs
// 覆盖：
//   U1 第一优先：toolUseResult.originalFile 覆写（含空串原文件与缺省 tur.type）
//   U2 第二优先：无 originalFile 同会话连续 Write（含失败写入隔离、本轮二次写不退回快照、跨轮首次写优先本轮备份）
//   U3 create 新建文件不变（即使存在 originalFile / 历史 Write / 原生备份，仍保持全绿新增与 isNewFile=true）
//   U4 单条 user 记录多 tool_result 块精准配对（混杂 Edit+Write / 数组乱序 / 块级 toolUseResult）
//   U5 跨平台 Windows 反斜杠与大小写路径匹配（同步与备份回查，及 Linux 大小写敏感不误合并）
//   U6 安全守卫：超限（>2 MiB）/ 二进制（含 NUL）/ 文件软链 / 目录软链 / 非法备份名 / 目录充当备份拒读 & >200 字符完整内容重算
//   U7 动态 HOME 切换：同一路由实例运行时切换 process.env.HOME 实时命中新 HOME 下的会话与备份
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ORIG_HOME = process.env.HOME;
const ORIG_USERPROFILE = process.env.USERPROFILE;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r369-unit-')));
const homeA = path.join(tmp, 'home-a');
const homeB = path.join(tmp, 'home-b');
const outsideDir = path.join(tmp, 'outside');
for (const d of [
  path.join(homeA, '.claude', 'projects'),
  path.join(homeA, '.claude', 'file-history'),
  path.join(homeB, '.claude', 'projects'),
  path.join(homeB, '.claude', 'file-history'),
  outsideDir,
]) {
  fs.mkdirSync(d, { recursive: true });
}

process.env.HOME = homeA;
process.env.USERPROFILE = homeA;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';

const { default: express } = await import('express');
const {
  default: fileChangesRoutes,
  extractFileChanges,
  hydrateWriteOverwriteDiffs,
  MAX_BACKUP_READ_BYTES,
} = await import('../../server/routes/file-changes.js');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ok  ${name}`);
  } catch (e) {
    results.push(false);
    console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 6).join('\n       ')}`);
  }
}

let seq = 0;
const ts = (n) => `2026-12-30T11:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`;
const promptRec = (uuid, text, cwd, n) => ({
  type: 'user', uuid, cwd, timestamp: ts(n), message: { role: 'user', content: text },
});
const snapRec = (id, backups, n) => ({
  type: 'file-history-snapshot',
  messageId: id,
  snapshot: { messageId: id, trackedFileBackups: backups, timestamp: ts(n) },
});
const assistantTools = (blocks, cwd, n) => ({
  type: 'assistant',
  uuid: `a-${++seq}`,
  cwd,
  timestamp: ts(n),
  message: { model: 'claude-test', content: blocks },
});
const writeBlock = (id, filePath, content) => ({
  type: 'tool_use', id, name: 'Write', input: { file_path: filePath, content },
});
const editBlock = (id, filePath, oldString, newString, extra = {}) => ({
  type: 'tool_use', id, name: 'Edit', input: { file_path: filePath, old_string: oldString, new_string: newString, ...extra },
});
const multiEditBlock = (id, filePath, edits) => ({
  type: 'tool_use', id, name: 'MultiEdit', input: { file_path: filePath, edits },
});
const customToolBlock = (id, name, input = {}) => ({
  type: 'tool_use', id, name, input,
});
const toolResultRec = (blocks, toolUseResult, cwd, n) => ({
  type: 'user',
  uuid: `r-${++seq}`,
  cwd,
  timestamp: ts(n),
  ...(toolUseResult !== undefined ? { toolUseResult } : {}),
  message: { role: 'user', content: blocks },
});
const trBlock = (id, content = 'ok', extra = {}) => ({
  type: 'tool_result', tool_use_id: id, content, ...extra,
});

// 挂载共享 Express 路由用于真实 HTTP 测试与动态 HOME 测试
const app = express();
app.use('/api', fileChangesRoutes);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const port = server.address().port;

function getJson(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: `/api${p}` }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); }
        catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function writeSession(homeDir, projectHash, sid, records) {
  const dir = path.join(homeDir, '.claude', 'projects', projectHash);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

const WS = path.join(homeA, 'ws');
fs.mkdirSync(WS, { recursive: true });

await check('U1 第一优先：originalFile 覆写（含空串原文件与缺省 tur.type）', async () => {
  const f1 = path.join(WS, 'app.js');
  const f2 = path.join(WS, 'empty.txt');
  const f3 = path.join(WS, 'no-type.txt');
  const records = [
    promptRec('u1-1', '改写三个文件', WS, 1),
    assistantTools([writeBlock('tu_1', f1, 'a\nB\nc\nd\n')], WS, 2),
    toolResultRec([trBlock('tu_1')], { type: 'update', filePath: f1, originalFile: 'a\nb\nc\n' }, WS, 3),
    assistantTools([writeBlock('tu_2', f2, 'filled\n')], WS, 4),
    toolResultRec([trBlock('tu_2')], { type: 'update', filePath: f2, originalFile: '' }, WS, 5),
    assistantTools([writeBlock('tu_3', f3, 'new-line')], WS, 6),
    toolResultRec([trBlock('tu_3')], { filePath: f3, originalFile: 'old-line' }, WS, 7),
  ];

  const changes = extractFileChanges(records);
  assert.equal(changes.length, 3);

  assert.equal(changes[0].isNewFile, false);
  assert.equal(changes[0].deletions, 1);
  assert.equal(changes[0].additions, 2);
  assert.match(changes[0].diff, /^-b$/m);
  assert.match(changes[0].diff, /^\+B$/m);
  assert.match(changes[0].diff, /^\+d$/m);
  assert.equal(changes[0].oldPreview, 'a\nb\nc\n');

  assert.equal(changes[1].isNewFile, false);
  assert.equal(Object.hasOwn(changes[1], 'oldPreview'), true);
  assert.equal(changes[1].oldPreview, '');
  assert.equal(changes[1].additions, 1, '空串原文件与 "filled\\n" 比对仅 1 行新增（尾空行作为上下文，区别于 null 新建的 2 行）');
  assert.equal(changes[1].deletions, 0);
  assert.match(changes[1].diff, /^\+filled$/m);

  assert.equal(changes[2].isNewFile, null);
  assert.equal(changes[2].deletions, 1);
  assert.equal(changes[2].additions, 1);
  assert.match(changes[2].diff, /^-old-line$/m);
  assert.match(changes[2].diff, /^\+new-line$/m);
  assert.equal(changes[2].oldPreview, 'old-line');
});

await check('U2 第二优先：无 originalFile 同会话连续 Write、失败写入隔离、本轮二次写与跨轮快照优先级', async () => {
  const sid = 'a3690000-0000-4000-8000-000000000002';
  const f = path.join(WS, 'chain.txt');
  const fhDir = path.join(homeA, '.claude', 'file-history', sid);
  fs.mkdirSync(fhDir, { recursive: true });
  const bTurn1 = '1111111111111111@v1';
  const bTurn2 = '2222222222222222@v1';
  fs.writeFileSync(path.join(fhDir, bTurn1), 'external-v0\nkeep\n', 'utf8');
  fs.writeFileSync(path.join(fhDir, bTurn2), 'edited-between-turns\nkeep\n', 'utf8');

  const records = [
    snapRec('u2-t1', { 'chain.txt': { backupFileName: bTurn1, version: 1, realParentDir: WS } }, 1),
    promptRec('u2-t1', '第一轮连写', WS, 2),
    // 本轮第 1 次 Write（无 originalFile，无前序 Write → 第三优先命中 bTurn1）
    assistantTools([writeBlock('tu_c1', f, 'v1\nkeep\n')], WS, 3),
    toolResultRec([trBlock('tu_c1')], { type: 'update', filePath: f, originalFile: null }, WS, 4),
    // 失败的 Write（is_error=true）：不污染 lastWrittenContentByFile
    assistantTools([writeBlock('tu_c_fail', f, 'CORRUPTED\n')], WS, 5),
    toolResultRec([trBlock('tu_c_fail', 'Permission denied', { is_error: true })], { type: 'update', filePath: f, originalFile: null }, WS, 6),
    // 本轮第 2 次 Write（无 originalFile → 必须对比 v1，而不是退回 bTurn1，也不受失败写污染）
    assistantTools([writeBlock('tu_c2', f, 'v2\nkeep\n')], WS, 7),
    toolResultRec([trBlock('tu_c2')], { type: 'update', filePath: f, originalFile: null }, WS, 8),
    // 第二轮新快照（模拟两轮之间外部把文件改为 edited-between-turns）
    snapRec('u2-t2', { 'chain.txt': { backupFileName: bTurn2, version: 2, realParentDir: WS } }, 10),
    promptRec('u2-t2', '第二轮再写', WS, 11),
    // 第二轮第 1 次 Write（无 originalFile）：同步阶段先算 v2->v3，路由回查升级为 edited-between-turns->v3
    assistantTools([writeBlock('tu_c3', f, 'v3\nkeep\n')], WS, 12),
    toolResultRec([trBlock('tu_c3')], { type: 'update', filePath: f, originalFile: null }, WS, 13),
    // 第二轮第 2 次 Write（无 tool_result，isNewFile=null）：必须对比 v3
    assistantTools([writeBlock('tu_c4', f, 'v4\nkeep\n')], WS, 14),
  ];

  // 先测纯同步结果（验证不读盘也能从前序 Write 算出真实 diff）
  const syncChanges = extractFileChanges(records);
  assert.equal(syncChanges.length, 5);
  assert.equal(syncChanges[0].deletions, 0, '同步阶段首次写无前序内容暂为新建风格');
  assert.match(syncChanges[2].diff, /^-v1$/m, '同步阶段本轮第二次 Write 应对比 v1 而非失败写入');
  assert.doesNotMatch(syncChanges[2].diff, /CORRUPTED/);
  assert.match(syncChanges[3].diff, /^-v2$/m, '同步阶段第二轮首次写回退对比上轮 v2');
  assert.match(syncChanges[4].diff, /^-v3$/m, '无 tool_result 的 isNewFile=null 同样对比前序 v3');

  // 再经异步备份回查
  await hydrateWriteOverwriteDiffs(syncChanges, records, sid);
  assert.match(syncChanges[0].diff, /^-external-v0$/m, '第一轮首次 Write 命中原生备份 bTurn1');
  assert.match(syncChanges[0].diff, /^\+v1$/m);
  assert.match(syncChanges[2].diff, /^-v1$/m, '第一轮第二次 Write 不退回 bTurn1，仍对比 v1');
  assert.doesNotMatch(syncChanges[2].diff, /external-v0/);
  assert.match(syncChanges[3].diff, /^-edited-between-turns$/m, '第二轮首次 Write 升级使用本轮原生备份 bTurn2');
  assert.match(syncChanges[3].diff, /^\+v3$/m);
  assert.match(syncChanges[4].diff, /^-v3$/m, '第二轮第二次 Write 保持对比 v3');

  // 补充验证：同轮 Write → Edit（含 replace_all 与含 $&/$ 字面量）→ Write（无 originalFile）缓存同步
  const fWe = path.join(WS, 'write-edit-write.txt');
  const weRecs = [
    promptRec('u2-we', 'Write 后 Edit 再 Write', WS, 20),
    assistantTools([writeBlock('tu_we_1', fWe, 'tag\nkeep\ntag\ntail\n')], WS, 21),
    toolResultRec([trBlock('tu_we_1')], { type: 'create', filePath: fWe }, WS, 22),
    // 失败 Edit 不得污染缓存
    assistantTools([editBlock('tu_we_fail', fWe, 'keep', 'BROKEN')], WS, 23),
    toolResultRec([trBlock('tu_we_fail', 'err', { is_error: true })], undefined, WS, 24),
    // 成功 replace_all Edit（new_string 含 $& 验证字面替换不展开）
    assistantTools([editBlock('tu_we_ed', fWe, 'tag', 'T_$&', { replace_all: true })], WS, 25),
    toolResultRec([trBlock('tu_we_ed')], undefined, WS, 26),
    // 未命中 old_string 的 Edit 保持原缓存
    assistantTools([editBlock('tu_we_miss', fWe, 'NON_EXISTENT', 'X')], WS, 27),
    toolResultRec([trBlock('tu_we_miss')], undefined, WS, 28),
    // 紧随其后的 Write（无 originalFile）：应对比 'T_$&\nkeep\nT_$&\ntail\n'，仅显示 tail -> tail_v2
    assistantTools([writeBlock('tu_we_2', fWe, 'T_$&\nkeep\nT_$&\ntail_v2\n')], WS, 29),
    toolResultRec([trBlock('tu_we_2')], { type: 'update', filePath: fWe, originalFile: null }, WS, 30),
  ];
  const weChanges = extractFileChanges(weRecs);
  const w2 = weChanges.find((c) => c.toolUseId === 'tu_we_2');
  assert.equal(w2.deletions, 1, `Write→Edit→Write 应仅删除 tail，实际 diff=\n${w2.diff}`);
  assert.equal(w2.additions, 1);
  assert.match(w2.diff, /^-tail$/m);
  assert.match(w2.diff, /^\+tail_v2$/m);
  assert.match(w2.diff, /^ T_\$&$/m);
  assert.doesNotMatch(w2.diff, /BROKEN|^-tag$/m);

  // R2 [重要 2]：跨轮「先 Edit 后 Write」不被轮初原生旧备份覆写
  const sidCross = 'a3690000-0000-4000-8000-00000000002c';
  const fCross = path.join(WS, 'cross-edit-write.txt');
  const fhCross = path.join(homeA, '.claude', 'file-history', sidCross);
  fs.mkdirSync(fhCross, { recursive: true });
  const bCrossSnap2 = '222222222222222c@v1';
  // 第 2 轮轮初快照保存的是 Edit 之前的旧内容（line1-orig）
  fs.writeFileSync(path.join(fhCross, bCrossSnap2), 'line1-orig\nline2-orig\n', 'utf8');
  const crossRecs = [
    promptRec('u2-c-t1', '第 1 轮先 Write', WS, 40),
    assistantTools([writeBlock('tu_cr_w1', fCross, 'line1-orig\nline2-orig\n')], WS, 41),
    toolResultRec([trBlock('tu_cr_w1')], { type: 'create', filePath: fCross }, WS, 42),
    snapRec('u2-c-t2', { 'cross-edit-write.txt': { backupFileName: bCrossSnap2, version: 1, realParentDir: WS } }, 45),
    promptRec('u2-c-t2', '第 2 轮先 Edit 再 Write', WS, 46),
    assistantTools([editBlock('tu_cr_ed', fCross, 'line1-orig', 'line1-edited')], WS, 47),
    toolResultRec([trBlock('tu_cr_ed')], undefined, WS, 48),
    assistantTools([writeBlock('tu_cr_w2', fCross, 'line1-edited\nline2-final\n')], WS, 49),
    toolResultRec([trBlock('tu_cr_w2')], { type: 'update', filePath: fCross, originalFile: null }, WS, 50),
  ];
  const crossChanges = extractFileChanges(crossRecs);
  await hydrateWriteOverwriteDiffs(crossChanges, crossRecs, sidCross);
  const crW2 = crossChanges.find((c) => c.toolUseId === 'tu_cr_w2');
  assert.equal(crW2.deletions, 1, `跨轮先 Edit 后 Write 仅应删除 line2-orig，不得被轮初备份覆写；diff=\n${crW2.diff}`);
  assert.equal(crW2.additions, 1);
  assert.match(crW2.diff, /^-line2-orig$/m);
  assert.match(crW2.diff, /^\+line2-final$/m);
  assert.match(crW2.diff, /^ line1-edited$/m);
  assert.doesNotMatch(crW2.diff, /^-line1-orig$/m);

  // R2 [建议 1]：MultiEdit 原子语义 —— 任一子编辑未命中时整批回滚缓存（不部分提交）
  const fMe = path.join(WS, 'multi-atomic.txt');
  const meRecs = [
    promptRec('u2-me', 'MultiEdit 原子性', WS, 60),
    assistantTools([writeBlock('tu_me_w1', fMe, 'partA\npartB\npartC\n')], WS, 61),
    toolResultRec([trBlock('tu_me_w1')], { type: 'create', filePath: fMe }, WS, 62),
    // 第 1 项命中 partA，第 2 项 MISSING 未命中 -> 原子回滚，缓存仍保持 partA/partB/partC
    assistantTools([multiEditBlock('tu_me_partial', fMe, [
      { old_string: 'partA', new_string: 'PART_A_UNCOMMITTED' },
      { old_string: 'MISSING', new_string: 'X' },
    ])], WS, 63),
    toolResultRec([trBlock('tu_me_partial')], undefined, WS, 64),
    assistantTools([writeBlock('tu_me_w2', fMe, 'partA\npartB_v2\npartC\n')], WS, 65),
    toolResultRec([trBlock('tu_me_w2')], { type: 'update', filePath: fMe, originalFile: null }, WS, 66),
  ];
  const meW2 = extractFileChanges(meRecs).find((c) => c.toolUseId === 'tu_me_w2');
  assert.equal(meW2.deletions, 1, `MultiEdit 部分未命中不得修改缓存，diff=\n${meW2.diff}`);
  assert.equal(meW2.additions, 1);
  assert.match(meW2.diff, /^-partB$/m);
  assert.match(meW2.diff, /^\+partB_v2$/m);
  assert.doesNotMatch(meW2.diff, /PART_A_UNCOMMITTED/);
});

await check('U3 create 新建文件不变：忽略 originalFile、前序 Write 与原生备份', async () => {
  const sid = 'a3690000-0000-4000-8000-000000000003';
  const f = path.join(WS, 'fresh.txt');
  const fhDir = path.join(homeA, '.claude', 'file-history', sid);
  fs.mkdirSync(fhDir, { recursive: true });
  const bName = '3333333333333333@v1';
  fs.writeFileSync(path.join(fhDir, bName), 'stale-backup\n', 'utf8');

  const records = [
    snapRec('u3-1', { 'fresh.txt': { backupFileName: bName, version: 1, realParentDir: WS } }, 1),
    promptRec('u3-1', '写后再重建', WS, 2),
    assistantTools([writeBlock('tu_old', f, 'prev-content\n')], WS, 3),
    toolResultRec([trBlock('tu_old')], { type: 'create', filePath: f }, WS, 4),
    assistantTools([writeBlock('tu_recreate', f, 'brand-new-1\nbrand-new-2')], WS, 5),
    toolResultRec([trBlock('tu_recreate')], { type: 'create', filePath: f, originalFile: 'should-ignore' }, WS, 6),
  ];

  const changes = extractFileChanges(records);
  await hydrateWriteOverwriteDiffs(changes, records, sid);
  assert.equal(changes.length, 2);
  for (const ch of changes) {
    assert.equal(ch.isNewFile, true);
    assert.equal(ch.deletions, 0);
    assert.equal(Object.hasOwn(ch, 'oldPreview'), false, '新建文件不附带 oldPreview');
  }
  assert.equal(changes[1].additions, 2);
  assert.doesNotMatch(changes[1].diff, /prev-content|should-ignore|stale-backup/);
});

await check('U4 单条 user 记录内多个 tool_result 块精准配对', async () => {
  const fA = path.join(WS, 'multi-a.js');
  const fB = path.join(WS, 'multi-b.js');
  const fC = path.join(WS, 'multi-c.js');
  const fD = path.join(WS, 'multi-d.js');

  const records = [
    promptRec('u4-1', '并行工具调用', WS, 1),
    // 4a: Edit 在前，Write 在后，单个 toolUseResult 对象绑定给 Write
    assistantTools([
      editBlock('tu_m_ed', fA, 'e1', 'e2'),
      writeBlock('tu_m_wr', fB, 'new-b'),
    ], WS, 2),
    toolResultRec(
      [trBlock('tu_m_ed'), trBlock('tu_m_wr')],
      { type: 'update', filePath: fB, originalFile: 'old-b' },
      WS, 3,
    ),
    // 4b: 两个 Write + 数组 toolUseResult（故意反序，按 filePath 精准配对）
    assistantTools([
      writeBlock('tu_arr_1', fC, 'new-c'),
      writeBlock('tu_arr_2', fD, 'new-d'),
    ], WS, 4),
    toolResultRec(
      [trBlock('tu_arr_1'), trBlock('tu_arr_2')],
      [
        { type: 'update', filePath: fD, originalFile: 'old-d' },
        { type: 'update', filePath: fC, originalFile: 'old-c' },
      ],
      WS, 5,
    ),
    // 4c: 块级 toolUseResult
    assistantTools([
      writeBlock('tu_blk_1', fC, 'new-c-2'),
      writeBlock('tu_blk_2', fD, 'new-d-2'),
    ], WS, 6),
    toolResultRec(
      [
        trBlock('tu_blk_1', 'ok', { toolUseResult: { type: 'update', originalFile: 'blk-old-c' } }),
        trBlock('tu_blk_2', 'ok', { toolUseResult: { type: 'create' } }),
      ],
      undefined,
      WS, 7,
    ),
  ];

  const changes = extractFileChanges(records);
  const byId = (tid) => changes.find((c) => c.toolUseId === tid);

  assert.equal(byId('tu_m_wr').isNewFile, false);
  assert.match(byId('tu_m_wr').diff, /^-old-b$/m);
  assert.match(byId('tu_m_wr').diff, /^\+new-b$/m);

  assert.match(byId('tu_arr_1').diff, /^-old-c$/m);
  assert.match(byId('tu_arr_1').diff, /^\+new-c$/m);
  assert.match(byId('tu_arr_2').diff, /^-old-d$/m);
  assert.match(byId('tu_arr_2').diff, /^\+new-d$/m);

  assert.match(byId('tu_blk_1').diff, /^-blk-old-c$/m);
  assert.match(byId('tu_blk_1').diff, /^\+new-c-2$/m);
  assert.equal(byId('tu_blk_2').isNewFile, true);
  assert.equal(byId('tu_blk_2').deletions, 0);

  // 4d: [Edit(fileA), Write(fileB)] + 单对象 editTurA(含 originalFile/structuredPatch) 不得错绑给 Write(fileB)
  const fOther = path.join(WS, 'other-file.js');
  const guardRecs1 = [
    promptRec('u4-g1', '防 Edit 结果错绑 Write', WS, 10),
    assistantTools([
      editBlock('tu_g1_ed', fA, 'a1', 'a2'),
      writeBlock('tu_g1_wr', fB, 'b-fresh\n'),
    ], WS, 11),
    toolResultRec(
      [trBlock('tu_g1_ed'), trBlock('tu_g1_wr')],
      { filePath: fA, oldString: 'a1', structuredPatch: [], originalFile: 'LEAK_FROM_EDIT_A\n' },
      WS, 12,
    ),
  ];
  const g1Wr = extractFileChanges(guardRecs1).find((c) => c.toolUseId === 'tu_g1_wr');
  assert.equal(g1Wr.deletions, 0, 'Edit 结果绝不得跨工具绑定到 Write(fileB)');
  assert.doesNotMatch(g1Wr.diff, /LEAK_FROM_EDIT_A/);
  assert.equal(Object.hasOwn(g1Wr, 'oldPreview'), false);

  // 4e: [Edit(fileA), Write(fileB)] + 数组 [editTurA(含 originalFile), writeTurB] 准确各归其位
  const guardRecs2 = [
    promptRec('u4-g2', '数组混杂 Edit 与 Write', WS, 13),
    assistantTools([
      editBlock('tu_g2_ed', fA, 'a1', 'a2'),
      writeBlock('tu_g2_wr', fB, 'b-new\n'),
    ], WS, 14),
    toolResultRec(
      [trBlock('tu_g2_ed'), trBlock('tu_g2_wr')],
      [
        { filePath: fA, oldString: 'a1', structuredPatch: [], originalFile: 'OLD_A_IGNORED\n' },
        { type: 'update', filePath: fB, originalFile: 'b-old\n' },
      ],
      WS, 15,
    ),
  ];
  const g2Wr = extractFileChanges(guardRecs2).find((c) => c.toolUseId === 'tu_g2_wr');
  assert.equal(g2Wr.isNewFile, false);
  assert.match(g2Wr.diff, /^-b-old$/m);
  assert.match(g2Wr.diff, /^\+b-new$/m);
  assert.doesNotMatch(g2Wr.diff, /OLD_A_IGNORED/);

  // 4f: 另一路径带 type:'create' 不得跨路径误标 Write(fileB) 为 isNewFile=true
  const guardRecs3 = [
    promptRec('u4-g3', '防另一路径 create 误标', WS, 16),
    assistantTools([
      editBlock('tu_g3_ed', fA, 'a1', 'a2'),
      writeBlock('tu_g3_wr', fB, 'b-overwrite\n'),
    ], WS, 17),
    toolResultRec(
      [trBlock('tu_g3_ed'), trBlock('tu_g3_wr')],
      { type: 'create', filePath: fOther },
      WS, 18,
    ),
  ];
  const g3Wr = extractFileChanges(guardRecs3).find((c) => c.toolUseId === 'tu_g3_wr');
  assert.equal(g3Wr.isNewFile, null, '不匹配路径的 create 绝不得跨路径回落把 Write(fileB) 标为 isNewFile=true');

  // R2 [重要 1] 4g: [Bash, Write(fileB)] 数组 [{ stdout: 'ok' }, { type: 'update', filePath: fileB, originalFile: 'old-b' }]
  const guardRecs4 = [
    promptRec('u4-g4', '数组含 Bash 与 Write', WS, 19),
    assistantTools([
      customToolBlock('tu_g4_bash', 'Bash', { command: 'echo hi' }),
      writeBlock('tu_g4_wr', fB, 'b-after-bash\n'),
    ], WS, 20),
    toolResultRec(
      [trBlock('tu_g4_bash'), trBlock('tu_g4_wr')],
      [
        { stdout: 'ok' },
        { type: 'update', filePath: fB, originalFile: 'b-before-bash\n' },
      ],
      WS, 21,
    ),
  ];
  const g4Wr = extractFileChanges(guardRecs4).find((c) => c.toolUseId === 'tu_g4_wr');
  assert.equal(g4Wr.isNewFile, false, 'Bash 非 Write 结果不得抢占 Write 槽位');
  assert.match(g4Wr.diff, /^-b-before-bash$/m);
  assert.match(g4Wr.diff, /^\+b-after-bash$/m);

  // R2 [重要 1] 4h: [NonWrite({ type: 'create' }), Write(fileB)] 禁止前序非 Write 槽位越位污染 Write(fileB)
  const guardRecs5 = [
    promptRec('u4-g5', '非 Write 返回 create 与 Write 并列', WS, 22),
    assistantTools([
      customToolBlock('tu_g5_read', 'Read', { file_path: fA }),
      writeBlock('tu_g5_wr', fB, 'b-new-val\n'),
    ], WS, 23),
    toolResultRec(
      [trBlock('tu_g5_read'), trBlock('tu_g5_wr')],
      [
        { type: 'create' },
        { type: 'update', originalFile: 'b-old-val\n' },
      ],
      WS, 24,
    ),
  ];
  const g5Wr = extractFileChanges(guardRecs5).find((c) => c.toolUseId === 'tu_g5_wr');
  assert.equal(g5Wr.isNewFile, false, '非 Write 槽位的 { type: "create" } 必须原地消费，不得误标 Write(fileB)');
  assert.match(g5Wr.diff, /^-b-old-val$/m);
  assert.match(g5Wr.diff, /^\+b-new-val$/m);

  // R2 [重要 1] 4i: 多块单对象无 type 且无 filePath 拒绝盲绑到 Write(fileB)
  const guardRecs6 = [
    promptRec('u4-g6', '多块单对象无 type 拒绝盲绑', WS, 25),
    assistantTools([
      customToolBlock('tu_g6_read', 'Read', { file_path: fA }),
      writeBlock('tu_g6_wr', fB, 'b-only-new\n'),
    ], WS, 26),
    toolResultRec(
      [trBlock('tu_g6_read'), trBlock('tu_g6_wr')],
      { originalFile: 'SHOULD_NOT_BLIND_BIND\n' },
      WS, 27,
    ),
  ];
  const g6Wr = extractFileChanges(guardRecs6).find((c) => c.toolUseId === 'tu_g6_wr');
  assert.equal(g6Wr.deletions, 0, '多块单对象无 type 且无 filePath 绝不得盲绑给 Write');
  assert.doesNotMatch(g6Wr.diff, /SHOULD_NOT_BLIND_BIND/);
});

await check('U5 Windows 反斜杠与大小写路径匹配（同步 + 备份回查 + Linux 大小写隔离）', async () => {
  const sid = 'a3690000-0000-4000-8000-000000000005';
  const winCwd = 'C:\\Users\\Dev\\MyRepo';
  const winFile1 = 'C:\\Users\\Dev\\MyRepo\\Src\\App.tsx';
  const winFile1Alt = 'c:/users/dev/myrepo/src/app.tsx';
  const winFile2 = 'C:\\Users\\Dev\\MyRepo\\Cfg\\Settings.json';
  const winFile3 = 'C:\\Users\\Dev\\MyRepo\\Doc\\Readme.md';

  const fhDir = path.join(homeA, '.claude', 'file-history', sid);
  fs.mkdirSync(fhDir, { recursive: true });
  const bRel = '5555555555555551@v1';
  const bAbs = '5555555555555552@v1';
  fs.writeFileSync(path.join(fhDir, bRel), 'win-rel-old\nshared\n', 'utf8');
  fs.writeFileSync(path.join(fhDir, bAbs), 'win-abs-old\nshared\n', 'utf8');

  const records = [
    snapRec('u5-1', {
      '.\\Cfg\\settings.json': { backupFileName: bRel, version: 1, realParentDir: 'C:\\Users\\Dev\\MyRepo\\Cfg' },
      'c:/users/dev/myrepo/doc/readme.md': { backupFileName: bAbs, version: 1, realParentDir: 'C:\\Users\\Dev\\MyRepo\\Doc' },
    }, 1),
    promptRec('u5-1', 'Windows 路径测试', winCwd, 2),
    // 连续 Write 同一文件但斜杠与大小写不同
    assistantTools([writeBlock('tu_w_1', winFile1, 'line1\noldWin\n')], winCwd, 3),
    toolResultRec([trBlock('tu_w_1')], { type: 'create', filePath: winFile1 }, winCwd, 4),
    assistantTools([writeBlock('tu_w_2', winFile1Alt, 'line1\nnewWin\n')], winCwd, 5),
    toolResultRec([trBlock('tu_w_2')], { type: 'update', filePath: winFile1, originalFile: null }, winCwd, 6),
    // 备份回查：相对反斜杠路径 + 绝对斜杠路径
    assistantTools([
      writeBlock('tu_w_3', winFile2, 'win-rel-new\nshared\n'),
      writeBlock('tu_w_4', winFile3, 'win-abs-new\nshared\n'),
    ], winCwd, 7),
    toolResultRec(
      [trBlock('tu_w_3'), trBlock('tu_w_4')],
      [
        { type: 'update', filePath: winFile2, originalFile: null },
        { type: 'update', filePath: winFile3, originalFile: null },
      ],
      winCwd, 8,
    ),
  ];

  // 即使在 Linux 平台下，Windows 盘符/反斜杠路径依然正确匹配
  for (const plat of ['win32', 'linux']) {
    const ch = extractFileChanges(records, { platform: plat });
    await hydrateWriteOverwriteDiffs(ch, records, sid, { platform: plat });
    const byId = (tid) => ch.find((c) => c.toolUseId === tid);

    assert.equal(byId('tu_w_2').deletions, 1, `${plat}: 连续 Write 跨斜杠大小写匹配`);
    assert.match(byId('tu_w_2').diff, /^-oldWin$/m);
    assert.match(byId('tu_w_2').diff, /^\+newWin$/m);

    assert.match(byId('tu_w_3').diff, /^-win-rel-old$/m, `${plat}: Windows 相对反斜杠 trackingPath 命中`);
    assert.match(byId('tu_w_3').diff, /^\+win-rel-new$/m);

    assert.match(byId('tu_w_4').diff, /^-win-abs-old$/m, `${plat}: Windows 绝对路径大小写混用 trackingPath 命中`);
    assert.match(byId('tu_w_4').diff, /^\+win-abs-new$/m);
  }

  // Linux 下 POSIX 路径保持大小写敏感，不误合并两个不同文件
  const linuxRecs = [
    promptRec('u5-lin', 'Linux 大小写敏感', '/srv/app', 1),
    assistantTools([writeBlock('tu_l1', '/srv/app/Foo.js', 'UPPER')], '/srv/app', 2),
    toolResultRec([trBlock('tu_l1')], { type: 'create', filePath: '/srv/app/Foo.js' }, '/srv/app', 3),
    assistantTools([writeBlock('tu_l2', '/srv/app/foo.js', 'lower')], '/srv/app', 4),
    toolResultRec([trBlock('tu_l2')], { type: 'update', filePath: '/srv/app/foo.js', originalFile: null }, '/srv/app', 5),
  ];
  const linChanges = extractFileChanges(linuxRecs, { platform: 'linux' });
  assert.equal(linChanges[1].deletions, 0, 'Linux 下 Foo.js 与 foo.js 不应误合并');

  // 相对 targetFile 与 macOS /tmp ↔ /private/tmp、/var ↔ /private/var 别名匹配
  const sidMac = 'a3690000-0000-4000-8000-00000000005d';
  const fhMac = path.join(homeA, '.claude', 'file-history', sidMac);
  fs.mkdirSync(fhMac, { recursive: true });
  const bRelTarget = '5555555555555553@v1';
  const bMacTmp = '5555555555555554@v1';
  const bMacVar = '5555555555555555@v1';
  fs.writeFileSync(path.join(fhMac, bRelTarget), 'rel-target-old\nkeep\n', 'utf8');
  fs.writeFileSync(path.join(fhMac, bMacTmp), 'mac-tmp-old\nkeep\n', 'utf8');
  fs.writeFileSync(path.join(fhMac, bMacVar), 'mac-var-old\nkeep\n', 'utf8');

  const macRecs = [
    snapRec('u5-mac', {
      'sub/rel.txt': { backupFileName: bRelTarget, version: 1, realParentDir: '/private/var/ws/sub' },
      '/private/tmp/mac-ws/a.txt': { backupFileName: bMacTmp, version: 1, realParentDir: '/private/tmp/mac-ws' },
      'b.txt': { backupFileName: bMacVar, version: 1, realParentDir: '/private/var/ws' },
    }, 1),
    promptRec('u5-mac', '相对目标与 macOS 别名', '/private/var/ws', 2),
    assistantTools([
      writeBlock('tu_rel_t', './sub/rel.txt', 'rel-target-new\nkeep\n'),
      writeBlock('tu_mac_tmp', '/tmp/mac-ws/a.txt', 'mac-tmp-new\nkeep\n'),
      writeBlock('tu_mac_var', '/var/ws/b.txt', 'mac-var-new\nkeep\n'),
    ], '/private/var/ws', 3),
    toolResultRec(
      [trBlock('tu_rel_t'), trBlock('tu_mac_tmp'), trBlock('tu_mac_var')],
      [
        { type: 'update', filePath: './sub/rel.txt', originalFile: null },
        { type: 'update', filePath: '/tmp/mac-ws/a.txt', originalFile: null },
        { type: 'update', filePath: '/var/ws/b.txt', originalFile: null },
      ],
      '/private/var/ws', 4,
    ),
  ];
  const macChanges = extractFileChanges(macRecs, { platform: 'darwin' });
  await hydrateWriteOverwriteDiffs(macChanges, macRecs, sidMac, { platform: 'darwin' });
  const byMac = (tid) => macChanges.find((c) => c.toolUseId === tid);
  assert.match(byMac('tu_rel_t').diff, /^-rel-target-old$/m, '相对 targetFile 命中相对 trackingPath');
  assert.match(byMac('tu_mac_tmp').diff, /^-mac-tmp-old$/m, 'macOS /tmp 与 /private/tmp 别名对齐');
  assert.match(byMac('tu_mac_var').diff, /^-mac-var-old$/m, 'macOS /var 与 /private/var 别名对齐');

  // R2 [建议 2]：相对 input.file_path 与绝对 tur.filePath / 后续绝对 Write 统一按 headCwd 归一化
  const relAbsRecs = [
    promptRec('u5-ra', '相对与绝对路径混用', '/ws/proj', 1),
    assistantTools([writeBlock('tu_ra_1', './sub/mix.txt', 'v1\nkeep\n')], '/ws/proj', 2),
    toolResultRec(
      [trBlock('tu_ra_1')],
      { type: 'update', filePath: '/ws/proj/sub/mix.txt', originalFile: 'v0\nkeep\n' },
      '/ws/proj', 3,
    ),
    assistantTools([writeBlock('tu_ra_2', '/ws/proj/sub/mix.txt', 'v2\nkeep\n')], '/ws/proj', 4),
    toolResultRec(
      [trBlock('tu_ra_2')],
      { type: 'update', filePath: './sub/mix.txt', originalFile: null },
      '/ws/proj', 5,
    ),
  ];
  const raChanges = extractFileChanges(relAbsRecs, { platform: 'linux' });
  assert.equal(raChanges[0].isNewFile, false, '相对 input.file_path 应按 headCwd 匹配绝对 tur.filePath');
  assert.match(raChanges[0].diff, /^-v0$/m);
  assert.match(raChanges[0].diff, /^\+v1$/m);
  assert.equal(raChanges[1].deletions, 1, '相对 Write 写入缓存后，后续绝对 Write 应命中同一文件键');
  assert.match(raChanges[1].diff, /^-v1$/m);
  assert.match(raChanges[1].diff, /^\+v2$/m);
});

await check('U6 安全守卫：超限 / 二进制 / 文件软链 / 目录软链 / 非法名 / >200 字符完整内容', async () => {
  const sid = 'a3690000-0000-4000-8000-000000000006';
  const fhDir = path.join(homeA, '.claude', 'file-history', sid);
  fs.mkdirSync(fhDir, { recursive: true });

  const secretPath = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(secretPath, 'SECRET_OUTSIDE_CONTENT\n', 'utf8');

  const bBig = '6666666666666661@v1';
  const bBin = '6666666666666662@v1';
  const bSym = '6666666666666663@v1';
  const bDir = '6666666666666664@v1';
  const bLong = '6666666666666665@v1';
  const bBadName = '../outside/secret.txt';

  // 超限 > 2 MiB
  fs.writeFileSync(path.join(fhDir, bBig), Buffer.alloc(MAX_BACKUP_READ_BYTES + 1, 0x61));
  // 含 NUL 疑似二进制
  fs.writeFileSync(path.join(fhDir, bBin), Buffer.from([0x68, 0x69, 0x00, 0x77, 0x6f, 0x72, 0x6c, 0x64]));
  // 文件软链指向外部机密（Windows 非管理员可能报 EPERM，仅跳过文件软链子断言）
  let fileSymCreated = false;
  try {
    fs.symlinkSync(secretPath, path.join(fhDir, bSym));
    fileSymCreated = true;
  } catch (err) {
    if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
  }
  // 用目录充当备份文件
  fs.mkdirSync(path.join(fhDir, bDir));
  // 超过 200 字符的长文本，验证不会误用 preview(200) 截断算 diff
  const longHeader = `${'H'.repeat(240)}\n`;
  fs.writeFileSync(path.join(fhDir, bLong), `${longHeader}old-tail-line\n`, 'utf8');

  const fBig = path.join(WS, 'big.txt');
  const fBin = path.join(WS, 'bin.dat');
  const fSym = path.join(WS, 'sym.txt');
  const fDir = path.join(WS, 'dir.txt');
  const fBad = path.join(WS, 'bad.txt');
  const fLong = path.join(WS, 'long.txt');

  const records = [
    snapRec('u6-1', {
      'big.txt': { backupFileName: bBig, version: 1, realParentDir: WS },
      'bin.dat': { backupFileName: bBin, version: 1, realParentDir: WS },
      'sym.txt': { backupFileName: bSym, version: 1, realParentDir: WS },
      'dir.txt': { backupFileName: bDir, version: 1, realParentDir: WS },
      'bad.txt': { backupFileName: bBadName, version: 1, realParentDir: WS },
      'long.txt': { backupFileName: bLong, version: 1, realParentDir: WS },
    }, 1),
    promptRec('u6-1', '安全守卫矩阵', WS, 2),
    assistantTools([
      writeBlock('tu_big', fBig, 'small-new\n'),
      writeBlock('tu_bin', fBin, 'text-new\n'),
      writeBlock('tu_sym', fSym, 'safe-new\n'),
      writeBlock('tu_dir', fDir, 'dir-new\n'),
      writeBlock('tu_bad', fBad, 'bad-new\n'),
      writeBlock('tu_long', fLong, `${longHeader}new-tail-line\n`),
    ], WS, 3),
    toolResultRec(
      [
        trBlock('tu_big'), trBlock('tu_bin'), trBlock('tu_sym'),
        trBlock('tu_dir'), trBlock('tu_bad'), trBlock('tu_long'),
      ],
      [
        { type: 'update', filePath: fBig, originalFile: null },
        { type: 'update', filePath: fBin, originalFile: null },
        { type: 'update', filePath: fSym, originalFile: null },
        { type: 'update', filePath: fDir, originalFile: null },
        { type: 'update', filePath: fBad, originalFile: null },
        { type: 'update', filePath: fLong, originalFile: null },
      ],
      WS, 4,
    ),
  ];

  const changes = extractFileChanges(records);
  await hydrateWriteOverwriteDiffs(changes, records, sid);
  const byId = (tid) => changes.find((c) => c.toolUseId === tid);

  const rejectIds = ['tu_big', 'tu_bin', 'tu_dir', 'tu_bad'];
  if (fileSymCreated) rejectIds.push('tu_sym');
  for (const tid of rejectIds) {
    const c = byId(tid);
    assert.equal(c.deletions, 0, `${tid} 必须拒读并回退新建风格 diff`);
    assert.equal(Object.hasOwn(c, 'oldPreview'), false, `${tid} 不得写入 oldPreview`);
    assert.doesNotMatch(c.diff, /SECRET_OUTSIDE_CONTENT/, `${tid} 严禁泄露外部文件内容`);
  }

  // 验证长文本（>200 字符）使用完整 newContent 计算 diff，公共 240 字符头部应作为上下文而非被截断
  const cLong = byId('tu_long');
  assert.equal(cLong.deletions, 1);
  assert.equal(cLong.additions, 1);
  assert.match(cLong.diff, /^-old-tail-line$/m);
  assert.match(cLong.diff, /^\+new-tail-line$/m);
  assert.equal(cLong.oldPreview.length, 200);
  assert.equal(cLong.preview.length, 200);

  // 目录级软链：<home>/.claude/file-history/<sidDirSym> -> outsideDir（Windows 使用 junction）
  const sidDirSym = 'a3690000-0000-4000-8000-00000000006d';
  const outsideBackup = '6666666666666669@v1';
  fs.writeFileSync(path.join(outsideDir, outsideBackup), 'DIR_SYMLINK_SECRET\n', 'utf8');
  fs.symlinkSync(
    outsideDir,
    path.join(homeA, '.claude', 'file-history', sidDirSym),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const dirSymRecs = [
    snapRec('u6-ds', { 'ds.txt': { backupFileName: outsideBackup, version: 1, realParentDir: WS } }, 1),
    promptRec('u6-ds', '目录软链拒绝', WS, 2),
    assistantTools([writeBlock('tu_ds', path.join(WS, 'ds.txt'), 'after\n')], WS, 3),
    toolResultRec([trBlock('tu_ds')], { type: 'update', filePath: path.join(WS, 'ds.txt'), originalFile: null }, WS, 4),
  ];
  const dsChanges = extractFileChanges(dirSymRecs);
  await hydrateWriteOverwriteDiffs(dsChanges, dirSymRecs, sidDirSym);
  assert.equal(dsChanges[0].deletions, 0, '目录级软链必须拒读');
  assert.doesNotMatch(dsChanges[0].diff, /DIR_SYMLINK_SECRET/);

  // safeId 拒绝 '.' 与含 ':' 的 sessionId（即使 file-history 根下恰好存在同名备份文件也必须拒读）
  const rootBackup = '666666666666666a@v1';
  fs.writeFileSync(path.join(homeA, '.claude', 'file-history', rootBackup), 'ROOT_DOT_SECRET\n', 'utf8');
  const badSidRecs = [
    snapRec('u6-sid', { 'sid.txt': { backupFileName: rootBackup, version: 1, realParentDir: WS } }, 1),
    promptRec('u6-sid', '非法 sessionId', WS, 2),
    assistantTools([writeBlock('tu_sid', path.join(WS, 'sid.txt'), 'after\n')], WS, 3),
    toolResultRec([trBlock('tu_sid')], { type: 'update', filePath: path.join(WS, 'sid.txt'), originalFile: null }, WS, 4),
  ];
  for (const badSid of ['.', 'a:b']) {
    const cList = extractFileChanges(badSidRecs);
    await hydrateWriteOverwriteDiffs(cList, badSidRecs, badSid);
    assert.equal(cList[0].deletions, 0, `sessionId=${badSid} 必须拒读`);
    assert.doesNotMatch(cList[0].diff, /ROOT_DOT_SECRET/);
    const httpRes = await getJson(`/sessions/${encodeURIComponent(badSid)}/file-changes?projectHash=-r369-bad`);
    assert.equal(httpRes.status, 400, `路由层对 sessionId=${badSid} 必须返回 400`);
  }
});

await check('U7 动态 HOME 切换：同一路由实例实时读新 HOME 下的会话与原生备份', async () => {
  const sid = 'a3690000-0000-4000-8000-000000000007';
  const ph = '-r369-dyn-home';
  const wsA = path.join(homeA, 'repo');
  const wsB = path.join(homeB, 'repo');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  const bA = '7777777777777771@v1';
  const bB = '7777777777777772@v1';
  fs.mkdirSync(path.join(homeA, '.claude', 'file-history', sid), { recursive: true });
  fs.mkdirSync(path.join(homeB, '.claude', 'file-history', sid), { recursive: true });
  fs.writeFileSync(path.join(homeA, '.claude', 'file-history', sid, bA), 'from-home-A-old\ncommon\n', 'utf8');
  fs.writeFileSync(path.join(homeB, '.claude', 'file-history', sid, bB), 'from-home-B-old\ncommon\n', 'utf8');

  writeSession(homeA, ph, sid, [
    snapRec('u7-a', { 'target.txt': { backupFileName: bA, version: 1, realParentDir: wsA } }, 1),
    promptRec('u7-a', 'HOME A', wsA, 2),
    assistantTools([writeBlock('tu_7a', path.join(wsA, 'target.txt'), 'from-home-A-new\ncommon\n')], wsA, 3),
    toolResultRec([trBlock('tu_7a')], { type: 'update', filePath: path.join(wsA, 'target.txt'), originalFile: null }, wsA, 4),
  ]);
  writeSession(homeB, ph, sid, [
    snapRec('u7-b', { 'target.txt': { backupFileName: bB, version: 1, realParentDir: wsB } }, 1),
    promptRec('u7-b', 'HOME B', wsB, 2),
    assistantTools([writeBlock('tu_7b', path.join(wsB, 'target.txt'), 'from-home-B-new\ncommon\n')], wsB, 3),
    toolResultRec([trBlock('tu_7b')], { type: 'update', filePath: path.join(wsB, 'target.txt'), originalFile: null }, wsB, 4),
  ]);

  process.env.HOME = homeA;
  process.env.USERPROFILE = homeA;
  const rA = await getJson(`/sessions/${sid}/file-changes?projectHash=${encodeURIComponent(ph)}`);
  assert.equal(rA.status, 200);
  assert.equal(rA.body.length, 1);
  assert.match(rA.body[0].diff, /^-from-home-A-old$/m);
  assert.match(rA.body[0].diff, /^\+from-home-A-new$/m);

  // 运行时切换 HOME，不重新加载模块
  process.env.HOME = homeB;
  process.env.USERPROFILE = homeB;
  const rB = await getJson(`/sessions/${sid}/file-changes?projectHash=${encodeURIComponent(ph)}`);
  assert.equal(rB.status, 200);
  assert.equal(rB.body.length, 1);
  assert.match(rB.body[0].diff, /^-from-home-B-old$/m);
  assert.match(rB.body[0].diff, /^\+from-home-B-new$/m);
});

await new Promise((resolve) => server.close(resolve));
if (ORIG_HOME !== undefined) process.env.HOME = ORIG_HOME;
if (ORIG_USERPROFILE !== undefined) process.env.USERPROFILE = ORIG_USERPROFILE;
fs.rmSync(tmp, { recursive: true, force: true });

const passed = results.filter(Boolean).length;
console.log(`\ncheck-r369-write-overwrite-diff: ${passed} passed, ${results.length - passed} failed`);
process.exit(passed === results.length ? 0 : 1);
