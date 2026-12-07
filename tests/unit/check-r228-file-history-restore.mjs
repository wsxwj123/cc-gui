// check-r228-file-history-restore:server/services/file-history-restore.js 单测(r228 方案 1.5、1.6、1.7、1.12;接口 3.2.2、3.2.3、3.2.5)。
// node tests/unit/check-r228-file-history-restore.mjs
// 合成会话记录与备份目录(形态照 .devflow/r228-spike/out/E9rule.transcript.jsonl):三轮,覆盖 E9 的六类文件(多轮改的 b、轮间手改的 c、
// 第一轮新建第二轮又改的 n1、第二轮新建的 n2、第二轮才首次改的 k、NotebookEdit 的 nb.ipynb),另有旧写法 isSnapshotUpdate、符号链接、
// 目录变化、工作区外、会话中途换目录(会话工作目录取第一条 cwd)、备份名不合格、备份目录是链接、权限位、写盘失败、检查点列表、
// 删会话连带删备份目录。只用 mkdtemp 临时目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r228-fh-')));
process.env.HOME = tmp; process.env.USERPROFILE = tmp; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
const fh = await import('../../server/services/file-history-restore.js');
const rd = await import('../../server/services/session-reader.js');
const br = await import('../../server/utils/session-branch.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const CONFIG = path.join(tmp, 'home', '.claude');
const SID = 'e2280000-0000-4000-8000-000000000001';
const U1 = 'f2280000-0000-4000-8000-000000000001';
const U2 = 'f2280000-0000-4000-8000-000000000002';
const U3 = 'f2280000-0000-4000-8000-000000000003';
const HIST = path.join(CONFIG, 'file-history', SID);
fs.mkdirSync(HIST, { recursive: true });
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
const BACKUP_MISSING_TEXT = '这一轮没有这个文件的备份（开启原生快照之前的回合、超出命令行保留的最近 100 轮，或备份已被清理），无法单独恢复';

// 一个场景 = 一个工作区 + 一份合成会话记录 + 备份目录里的备份。ts 是各轮的时刻。
function scenario(name, { oldStyle = false } = {}) {
  const ws = path.join(tmp, name, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const at = (f) => path.join(ws, f);
  const backup = (tp, v, content) => {
    const n = `${crypto.createHash('sha256').update(`${name}/${tp}`).digest('hex').slice(0, 16)}@v${v}`;
    fs.writeFileSync(path.join(HIST, n), content);
    return { backupFileName: n, version: v, backupTime: '2026-12-06T05:49:31.248Z', realParentDir: ws };
  };
  const created = (v) => ({ backupFileName: null, version: v, backupTime: '2026-12-06T05:49:31.248Z', realParentDir: ws });
  const snap = (id, backups, extra = {}) => ({ type: 'file-history-snapshot', messageId: id, snapshot: { messageId: id, trackedFileBackups: backups, timestamp: '2026-12-06T05:49:31.183Z' }, isSnapshotUpdate: false, ...extra });
  const delta = (id, tp, b) => ({ type: 'file-history-delta', messageId: crypto.randomUUID(), snapshotMessageId: id, trackingPath: tp, backup: b, timestamp: '2026-12-06T05:49:31.249Z' });
  const user = (uuid, text, parentUuid, ts) => ({ parentUuid, isSidechain: false, type: 'user', message: { role: 'user', content: text }, uuid, timestamp: ts, cwd: ws, sessionId: SID });
  const asst = (uuid, parentUuid) => ({ parentUuid, isSidechain: false, type: 'assistant', message: { role: 'assistant', id: `msg_${uuid}`, content: [{ type: 'text', text: 'ok' }] }, uuid, cwd: ws, sessionId: SID });
  const A1 = crypto.randomUUID(); const A2 = crypto.randomUUID(); const A3 = crypto.randomUUID();
  // 第一轮之前:b0 c0;第一轮改 b、c,新建 n1;轮间手改 c;第二轮改 b,覆写 n1,新建 n2,首次改 k,NotebookEdit nb;第三轮改 c、b。
  const records = [
    snap(U1, {}), user(U1, '第一轮  改 b c\n新建 n1', null, '2026-12-06T05:49:31.177Z'),
    delta(U1, 'b.txt', backup('b.txt', 1, 'b0')), delta(U1, 'c.txt', backup('c.txt', 1, 'c0')), delta(U1, 'n1.txt', created(1)),
    asst(A1, U1),
    snap(U2, { 'b.txt': backup('b.txt', 2, 'b1'), 'c.txt': backup('c.txt', 2, 'c1-hand'), 'n1.txt': backup('n1.txt', 2, 'n1-a') }),
    user(U2, '第二轮', A1, '2026-12-06T05:49:32.000Z'),
    ...(oldStyle
      ? [snap(U2, { 'n2.txt': created(1), 'k.txt': backup('k.txt', 1, 'k0'), 'nb.ipynb': backup('nb.ipynb', 1, '{"cells":["nb0"]}') }, { isSnapshotUpdate: true })]
      : [delta(U2, 'n2.txt', created(1)), delta(U2, 'k.txt', backup('k.txt', 1, 'k0')), delta(U2, 'nb.ipynb', backup('nb.ipynb', 1, '{"cells":["nb0"]}'))]),
    asst(A2, U2),
    snap(U3, { 'b.txt': backup('b.txt', 3, 'b2'), 'c.txt': backup('c.txt', 2, 'c1-hand'), 'n1.txt': backup('n1.txt', 3, 'n1-b'), 'n2.txt': backup('n2.txt', 2, 'n2-a'), 'k.txt': backup('k.txt', 2, 'k1'), 'nb.ipynb': backup('nb.ipynb', 2, '{"cells":["nb1"]}') }),
    user(U3, '第三轮', A2, '2026-12-06T05:49:33.000Z'),
    asst(A3, U3),
  ];
  // 现在的工作区:第三轮之后
  const now = { 'b.txt': 'b3', 'c.txt': 'c3', 'n1.txt': 'n1-b', 'n2.txt': 'n2-a', 'k.txt': 'k1', 'nb.ipynb': '{"cells":["nb1"]}' };
  for (const [f, c] of Object.entries(now)) fs.writeFileSync(at(f), c);
  return { ws, at, records, now };
}
const plan = (s, messageUuid, file, platform = process.platform) => fh.planFileRestore({ records: s.records, sessionId: SID, messageUuid, file, configDir: CONFIG, platform });
async function restore(s, messageUuid, file, { preview = null, platform = process.platform } = {}) {
  const p = await plan(s, messageUuid, file, platform);
  if (!p.ok) return p;
  return fh.applyFileRestore(p.plan, { previewFiles: preview ?? [file], platform });
}


// ── 读取规则(方案 1.5):六类文件逐轮还原,新写法(delta 行)与旧写法(isSnapshotUpdate)结果一致 ──
for (const oldStyle of [false, true]) {
  const tag = oldStyle ? '旧写法 isSnapshotUpdate' : '新写法 delta';
  await check(`读取规则(${tag}):每轮登记的文件集合`, () => {
    const s = scenario(`rule-${oldStyle ? 'old' : 'new'}`, { oldStyle });
    const turns = fh.readFileHistory(s.records);
    assert.deepEqual([...turns.keys()], [U1, U2, U3]);
    assert.deepEqual([...turns.get(U1).keys()].sort(), ['b.txt', 'c.txt', 'n1.txt']);
    assert.deepEqual([...turns.get(U2).keys()].sort(), ['b.txt', 'c.txt', 'k.txt', 'n1.txt', 'n2.txt', 'nb.ipynb']);
    assert.equal(turns.get(U2).get('n2.txt').backupFileName, null);
    assert.equal(turns.get(U2).get('k.txt').version, 1);
    assert.equal(turns.get(U3).size, 6);
  });
  await check(`六类文件还原到第二轮之前(${tag})`, async () => {
    const s = scenario(`six-${oldStyle ? 'old' : 'new'}`, { oldStyle });
    const want = { 'b.txt': ['restored', 'b1'], 'c.txt': ['restored', 'c1-hand'], 'n1.txt': ['restored', 'n1-a'], 'n2.txt': ['deleted', null], 'k.txt': ['restored', 'k0'], 'nb.ipynb': ['restored', '{"cells":["nb0"]}'] };
    for (const [f, [action, content]] of Object.entries(want)) {
      const r = await restore(s, U2, s.at(f));
      assert.deepEqual(r, { ok: true, action }, f);
      assert.equal(read(s.at(f)), content, f);
    }
    assert.deepEqual(fs.readdirSync(s.ws).filter((n) => n.startsWith('.cgui-restore-')), []);
  });
}

await check('还原到第一轮之前:新建的删除、再恢复一次是 already-absent;第一轮还没追踪的文件 404', async () => {
  const s = scenario('before-u1');
  assert.deepEqual(await restore(s, U1, s.at('b.txt')), { ok: true, action: 'restored' });
  assert.equal(read(s.at('b.txt')), 'b0');
  assert.deepEqual(await restore(s, U1, s.at('c.txt')), { ok: true, action: 'restored' });
  assert.equal(read(s.at('c.txt')), 'c0');
  assert.deepEqual(await restore(s, U1, s.at('n1.txt')), { ok: true, action: 'deleted' });
  assert.equal(fs.existsSync(s.at('n1.txt')), false);
  // 文件已不在:预演清单里本来就没有它,仍报 already-absent(验收 R20)
  assert.deepEqual(await restore(s, U1, s.at('n1.txt'), { preview: [] }), { ok: true, action: 'already-absent' });
  for (const f of ['n2.txt', 'k.txt', 'nb.ipynb']) {
    const r = await restore(s, U1, s.at(f));
    assert.deepEqual(r, { ok: false, status: 404, code: 'FILE_BACKUP_MISSING', error: BACKUP_MISSING_TEXT }, f);
    assert.equal(read(s.at(f)), s.now[f], `${f} 不动`);
  }
  // 只动被点的那一个文件
  assert.equal(read(s.at('k.txt')), 'k1');
});

await check('还原到第三轮之前 + 预演清单里没有 → unchanged,不写盘;新建文件还在但不在清单里也不删', async () => {
  const s = scenario('unchanged');
  const before = fs.statSync(s.at('n1.txt')).mtimeMs;
  assert.deepEqual(await restore(s, U3, s.at('n1.txt'), { preview: [] }), { ok: true, action: 'unchanged' });
  assert.equal(fs.statSync(s.at('n1.txt')).mtimeMs, before);
  assert.deepEqual(await restore(s, U2, s.at('n2.txt'), { preview: [s.at('b.txt')] }), { ok: true, action: 'unchanged' });
  assert.equal(read(s.at('n2.txt')), 'n2-a');
  assert.deepEqual(await restore(s, U3, s.at('b.txt')), { ok: true, action: 'restored' });
  assert.equal(read(s.at('b.txt')), 'b2');
  // 清单里写的是同一文件的另一种写法(经过 ..)也认
  assert.deepEqual(await restore(s, U3, s.at('c.txt'), { preview: [`${s.ws}/x/../c.txt`] }), { ok: true, action: 'restored' });
  assert.equal(read(s.at('c.txt')), 'c1-hand');
});

await check('提问没有登记、登记里没有这个文件、参数不合格', async () => {
  const s = scenario('args');
  const U9 = 'f2280000-0000-4000-8000-000000000009';
  assert.equal((await restore(s, U9, s.at('b.txt'))).code, 'FILE_BACKUP_MISSING');
  fs.writeFileSync(s.at('other.txt'), 'o');
  assert.equal((await restore(s, U2, s.at('other.txt'))).code, 'FILE_BACKUP_MISSING');
  const base = { records: s.records, sessionId: SID, messageUuid: U2, file: s.at('b.txt'), configDir: CONFIG };
  for (const bad of [{ sessionId: '../x' }, { sessionId: 5 }, { messageUuid: '../x' }, { messageUuid: 'a'.repeat(129) }, { messageUuid: 7 }, { file: 'b.txt' }, { file: null }, { configDir: '.claude' }]) {
    await assert.rejects(() => fh.planFileRestore({ ...base, ...bad }), TypeError, JSON.stringify(bad));
  }
});

// 给场景补一条第二轮的登记(delta 行);content 为 null = 那一轮新建;name 可指定备份名(测不合格的名字)
function addRow(s, tp, content, { realParentDir = path.dirname(path.join(s.ws, tp)), name = undefined } = {}) {
  let backupFileName = null;
  if (content !== null) {
    backupFileName = name ?? `${crypto.createHash('sha256').update(`extra/${s.ws}/${tp}`).digest('hex').slice(0, 16)}@v1`;
    // 名字是单段文件名(含不合格的)就真的放一份备份,这样不合格的名字只能靠名字检查拦下
    if (backupFileName && !backupFileName.includes('/') && backupFileName !== '.' && backupFileName !== '..') fs.writeFileSync(path.join(HIST, backupFileName), content);
  }
  s.records.splice(s.records.length - 2, 0, { type: 'file-history-delta', messageId: crypto.randomUUID(), snapshotMessageId: U2, trackingPath: tp, backup: { backupFileName, version: 1, backupTime: '2026-12-06T05:49:31.248Z', realParentDir } });
  return backupFileName;
}

await check('目标是链接或目录 → 403,链接指向的文件不动', async () => {
  const s = scenario('links');
  fs.writeFileSync(s.at('victim.txt'), 'victim');
  fs.rmSync(s.at('b.txt'));
  fs.symlinkSync(s.at('victim.txt'), s.at('b.txt'));
  assert.deepEqual(await restore(s, U2, s.at('b.txt')), { ok: false, status: 403, code: 'FILE_RESTORE_REJECTED', error: '这个文件是链接或不是普通文件，不能单独恢复' });
  assert.equal(read(s.at('victim.txt')), 'victim');
  assert.equal(fs.lstatSync(s.at('b.txt')).isSymbolicLink(), true);
  // 新建的文件现在是链接:不删
  fs.rmSync(s.at('n2.txt'));
  fs.symlinkSync(s.at('victim.txt'), s.at('n2.txt'));
  assert.equal((await restore(s, U2, s.at('n2.txt'))).error, '这个文件是链接或不是普通文件，不能单独恢复');
  assert.equal(fs.lstatSync(s.at('n2.txt')).isSymbolicLink(), true);
  fs.rmSync(s.at('k.txt'));
  fs.mkdirSync(s.at('k.txt'));
  assert.equal((await restore(s, U2, s.at('k.txt'))).code, 'FILE_RESTORE_REJECTED');
  assert.equal(fs.statSync(s.at('k.txt')).isDirectory(), true);
});

await check('所在目录已变(目录换成指向别处的链接)→ 403;目录被删 → 403', async () => {
  const s = scenario('dirchg');
  fs.mkdirSync(s.at('sub'));
  fs.mkdirSync(s.at('sub2'));
  addRow(s, 'sub/d.txt', 'd0');
  addRow(s, 'gone/e.txt', 'e0');
  fs.writeFileSync(s.at('sub/d.txt'), 'd1');
  fs.renameSync(s.at('sub'), s.at('sub-old'));
  fs.symlinkSync(s.at('sub2'), s.at('sub'));
  fs.writeFileSync(s.at('sub2/d.txt'), 'other');
  assert.deepEqual(await restore(s, U2, s.at('sub/d.txt')), { ok: false, status: 403, code: 'FILE_RESTORE_REJECTED', error: '这个文件所在的目录已变，不能单独恢复' });
  assert.equal(read(s.at('sub2/d.txt')), 'other');
  assert.equal((await restore(s, U2, s.at('gone/e.txt'))).error, '这个文件所在的目录已变，不能单独恢复');
  assert.equal(fs.existsSync(s.at('gone')), false);
});

await check('工作区外 → 403:工作区外的文件、.. 跳出、经链接目录跳出、工作区本身、记录里没有工作目录', async () => {
  const s = scenario('outside');
  const outDir = path.join(tmp, 'outside', 'out');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'e.txt'), 'out');
  fs.symlinkSync(outDir, s.at('link'));
  addRow(s, 'link/e.txt', 'e0', { realParentDir: outDir });
  addRow(s, '../e2.txt', 'x0');
  const OUT = { ok: false, status: 403, code: 'FILE_RESTORE_REJECTED', error: '这个文件在工作区外，不能单独恢复' };
  for (const f of [path.join(outDir, 'e.txt'), `${s.ws}/../e2.txt`, s.at('link/e.txt'), s.ws, path.join(tmp, 'outside', 'ws-sibling.txt')]) {
    assert.deepEqual(await restore(s, U2, f), OUT, f);
  }
  assert.equal(read(path.join(outDir, 'e.txt')), 'out');
  const noCwd = { ...s, records: s.records.map((r) => { const { cwd, ...rest } = r; return rest; }) };
  assert.deepEqual(await restore(noCwd, U2, s.at('b.txt')), OUT);
  assert.equal(read(s.at('b.txt')), 'b3');
});

// ── 会话中途换目录(接口 3 开头「会话工作目录」、3.2.3;安全审计「重要 1」)──
await check('会话工作目录 = 第一条带 cwd 的记录(cwdFromHead),中途换目录不变;sdkDirOf 是最后一条', () => {
  const recs = [{ type: 'summary' }, null, 'garbage', { cwd: '' }, { cwd: 5 }, { type: 'attachment', cwd: '/ws' }, { type: 'user', cwd: '/ws/sub' }, { type: 'x' }];
  assert.equal(rd.cwdFromHead(recs), '/ws');
  assert.equal(br.sdkDirOf(recs), '/ws/sub');
  assert.equal(rd.cwdFromHead([{ type: 'summary' }, null]), null);
  assert.equal(rd.cwdFromHead([]), null);
});

// 第一条记录的 cwd 是启动目录,模型 `cd sub` 之后的记录 cwd 是子目录;登记以启动目录为基准(a.txt、sub/a.txt、new.txt),都带
// realParentDir。启动目录与子目录里各有一个 a.txt;new.txt 是这一轮在启动目录里新建的,子目录里另有一个没登记的同名 new.txt。
// 另有一条不带 realParentDir 的相对登记 b.txt(子目录里也有一个没登记的 b.txt)和一条绝对路径登记 abs.txt。
// 最后一组(c.txt)验证「相对路径带 realParentDir 时按 realParentDir + 文件名定位」:这条登记的相对路径不以会话工作目录为基准
// (例如那一轮的命令行是在子目录里续接的),只按会话工作目录展开会错配到启动目录里的同名文件。
await check('会话中途换目录:启动目录与子目录里的同名文件各自恢复、新建的删除、互不影响;不带 realParentDir 的按启动目录展开', async () => {
  const ws = path.join(tmp, 'midcd', 'ws');
  const sub = path.join(ws, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  const TURN = 'f2280000-0000-4000-8000-0000000000c1';
  const NEXT = 'f2280000-0000-4000-8000-0000000000c2';
  const T = '2026-12-07T02:00:00.000Z';
  const bk = (tp, content, realParentDir) => {
    const n = `${crypto.createHash('sha256').update(`midcd/${tp}`).digest('hex').slice(0, 16)}@v1`;
    fs.writeFileSync(path.join(HIST, n), content);
    return { backupFileName: n, version: 1, backupTime: T, ...(realParentDir ? { realParentDir } : {}) };
  };
  const delta = (tp, b) => ({ type: 'file-history-delta', messageId: crypto.randomUUID(), snapshotMessageId: TURN, trackingPath: tp, backup: b, timestamp: T });
  const msg = (type, uuid, parentUuid, cwd, text) => ({ parentUuid, isSidechain: false, type, message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] }, uuid, timestamp: T, cwd, sessionId: SID });
  const A1 = crypto.randomUUID(); const A2 = crypto.randomUUID(); const A3 = crypto.randomUUID();
  const records = [
    { type: 'file-history-snapshot', messageId: TURN, snapshot: { messageId: TURN, trackedFileBackups: {}, timestamp: T }, isSnapshotUpdate: false },
    msg('user', TURN, null, ws, '改文件'),
    delta('a.txt', bk('a.txt', 'a0', ws)),
    msg('assistant', A1, TURN, ws, 'cd sub && pwd'),
    msg('assistant', A2, A1, sub, sub), // 换目录之后,后面记录的 cwd 是子目录
    delta('sub/a.txt', bk('sub/a.txt', 'sa0', sub)),
    delta('new.txt', { backupFileName: null, version: 1, backupTime: T, realParentDir: ws }),
    delta('b.txt', bk('b.txt', 'b0', null)),
    delta(path.join(ws, 'abs.txt'), bk('abs.txt', 'abs0', ws)),
    msg('assistant', A3, A2, sub, 'done'),
    { type: 'file-history-snapshot', messageId: NEXT, snapshot: { messageId: NEXT, trackedFileBackups: {}, timestamp: T }, isSnapshotUpdate: false },
    msg('user', NEXT, A3, sub, '下一轮'),
  ];
  // 前提:最后一条带 cwd 的是子目录,第一条是启动目录(这里不调 cwdFromHead,改动前的代码上本条也只因 planFileRestore 而红)
  assert.equal(br.sdkDirOf(records), sub);
  assert.equal(records.find((r) => typeof r?.cwd === 'string' && r.cwd).cwd, ws);
  const at = (f) => path.join(ws, f);
  const now = { 'a.txt': 'a1', 'sub/a.txt': 'sa1', 'new.txt': 'n1', 'sub/new.txt': 'keep', 'b.txt': 'b1', 'sub/b.txt': 'sb', 'abs.txt': 'abs1' };
  for (const [f, c] of Object.entries(now)) fs.writeFileSync(at(f), c);
  const s = { records };
  const preview = ['a.txt', 'sub/a.txt', 'new.txt', 'b.txt', 'abs.txt'].map(at); // 命令行以启动目录展开登记得出的清单
  const pa = await plan(s, TURN, at('a.txt'));
  assert.equal(pa.ok, true, JSON.stringify(pa));
  assert.deepEqual([pa.plan.target, pa.plan.realParentDir], [at('a.txt'), ws]);
  const ps = await plan(s, TURN, at('sub/a.txt'));
  assert.equal(ps.ok, true, JSON.stringify(ps));
  assert.deepEqual([ps.plan.target, ps.plan.realParentDir], [at('sub/a.txt'), sub]);
  assert.notEqual(ps.plan.backupPath, pa.plan.backupPath, '子目录的 a.txt 用它自己的备份');
  // 逐个恢复,每次只动被点的那一个
  const disk = { ...now };
  for (const [f, action, content] of [['a.txt', 'restored', 'a0'], ['sub/a.txt', 'restored', 'sa0'], ['new.txt', 'deleted', null], ['b.txt', 'restored', 'b0'], ['abs.txt', 'restored', 'abs0']]) {
    assert.deepEqual(await restore(s, TURN, at(f), { preview }), { ok: true, action }, f);
    if (content === null) delete disk[f]; else disk[f] = content;
    assert.equal(fs.existsSync(at(f)), content !== null, f);
    for (const [g, c] of Object.entries(disk)) assert.equal(read(at(g)), c, `恢复 ${f} 之后的 ${g}`);
  }
  assert.equal(fs.existsSync(path.join(sub, 'sub')), false, '没有 sub/sub 之类的错路径');
  // 子目录里没登记的同名文件:没有备份,不会被当成启动目录那一份
  for (const f of ['sub/new.txt', 'sub/b.txt']) {
    assert.equal((await restore(s, TURN, at(f), { preview })).code, 'FILE_BACKUP_MISSING', f);
    assert.equal(read(at(f)), now[f], f);
  }
  records.splice(records.length - 3, 0, delta('c.txt', bk('c.txt', 'sc0', sub)));
  fs.writeFileSync(at('sub/c.txt'), 'sc1');
  fs.writeFileSync(at('c.txt'), 'c-root');
  const pc = await plan(s, TURN, at('sub/c.txt'));
  assert.equal(pc.ok, true, JSON.stringify(pc));
  assert.deepEqual([pc.plan.target, pc.plan.realParentDir], [at('sub/c.txt'), sub]);
  assert.deepEqual(await restore(s, TURN, at('sub/c.txt'), { preview: [at('sub/c.txt')] }), { ok: true, action: 'restored' });
  assert.equal(read(at('sub/c.txt')), 'sc0');
  assert.equal((await restore(s, TURN, at('c.txt'), { preview: [at('c.txt')] })).code, 'FILE_BACKUP_MISSING');
  assert.equal(read(at('c.txt')), 'c-root');
});

await check('备份名不合格、备份不在、备份是链接或目录、备份目录是链接 → 404,不读不写', async () => {
  const s = scenario('names');
  const secret = path.join(tmp, 'names', 'secret.txt');
  fs.writeFileSync(secret, 'SECRET');
  // 经 .. 绕回本会话备份目录里一份真实存在的合格备份,也要拦(名字检查不看解析结果)
  fs.writeFileSync(path.join(HIST, 'eeeeeeeeeeeeeeee@v1'), 'x');
  const bad = [`../${SID}/eeeeeeeeeeeeeeee@v1`, '../../names/secret.txt', 'ABCDEF0123456789@v1', '0123456789abcdef@v', '0123456789abcdef@v1/../x', '0123456789abcde@v1', ' 0123456789abcdef@v1', 'notes.txt', ''];
  bad.forEach((name, i) => { fs.writeFileSync(s.at(`bad${i}.txt`), 'now'); addRow(s, `bad${i}.txt`, 'x', { name }); });
  for (let i = 0; i < bad.length; i++) {
    assert.equal((await restore(s, U2, s.at(`bad${i}.txt`))).code, 'FILE_BACKUP_MISSING', bad[i]);
    assert.equal(read(s.at(`bad${i}.txt`)), 'now');
  }
  // 合格的名字但文件不在
  fs.writeFileSync(s.at('miss.txt'), 'now');
  addRow(s, 'miss.txt', 'x', { name: 'aaaaaaaaaaaaaaaa@v1' });
  fs.rmSync(path.join(HIST, 'aaaaaaaaaaaaaaaa@v1'));
  assert.equal((await restore(s, U2, s.at('miss.txt'))).code, 'FILE_BACKUP_MISSING');
  // 备份是指向工作区外文件的链接、备份是目录
  fs.writeFileSync(s.at('lnk.txt'), 'now');
  addRow(s, 'lnk.txt', 'x', { name: 'bbbbbbbbbbbbbbbb@v1' });
  fs.rmSync(path.join(HIST, 'bbbbbbbbbbbbbbbb@v1'));
  fs.symlinkSync(secret, path.join(HIST, 'bbbbbbbbbbbbbbbb@v1'));
  assert.equal((await restore(s, U2, s.at('lnk.txt'))).code, 'FILE_BACKUP_MISSING');
  assert.equal(read(s.at('lnk.txt')), 'now');
  fs.writeFileSync(s.at('dir.txt'), 'now');
  addRow(s, 'dir.txt', 'x', { name: 'cccccccccccccccc@v1' });
  fs.rmSync(path.join(HIST, 'cccccccccccccccc@v1'));
  fs.mkdirSync(path.join(HIST, 'cccccccccccccccc@v1'));
  assert.equal((await restore(s, U2, s.at('dir.txt'))).code, 'FILE_BACKUP_MISSING');
  // 会话的备份目录整个是链接(指向别处的同名备份):真实路径不在 <配置目录>/file-history/<编号>/ 内
  const config2 = path.join(tmp, 'names', 'cfg', '.claude');
  const elsewhere = path.join(tmp, 'names', 'elsewhere');
  fs.mkdirSync(path.join(config2, 'file-history'), { recursive: true });
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'dddddddddddddddd@v1'), 'SECRET2');
  fs.symlinkSync(elsewhere, path.join(config2, 'file-history', SID));
  addRow(s, 'viadir.txt', 'x', { name: 'dddddddddddddddd@v1' });
  fs.writeFileSync(s.at('viadir.txt'), 'now');
  const r = await fh.planFileRestore({ records: s.records, sessionId: SID, messageUuid: U2, file: s.at('viadir.txt'), configDir: config2 });
  assert.equal(r.code, 'FILE_BACKUP_MISSING');
  assert.equal(read(s.at('viadir.txt')), 'now');
});

await check('macOS / Windows 不分大小写,其余平台区分;写回用登记里的文件名', async () => {
  const s = scenario('case');
  for (const platform of ['darwin', 'win32']) {
    const p = await plan(s, U2, s.at('B.TXT'), platform);
    assert.equal(p.ok, true, platform);
    assert.equal(p.plan.target, s.at('b.txt'), platform);
  }
  assert.equal((await plan(s, U2, s.at('B.TXT'), 'linux')).code, 'FILE_BACKUP_MISSING');
  // 预演清单里写的是另一种大小写:macOS 认,linux 不认(linux 下按 unchanged 不写盘)
  const pl = await plan(s, U2, s.at('b.txt'), 'linux');
  assert.deepEqual(await fh.applyFileRestore(pl.plan, { previewFiles: [s.at('B.txt')], platform: 'linux' }), { ok: true, action: 'unchanged' });
  assert.equal(read(s.at('b.txt')), 'b3');
  assert.deepEqual(await restore(s, U2, s.at('B.TXT'), { preview: [s.at('b.TXT')], platform: 'darwin' }), { ok: true, action: 'restored' });
  assert.equal(read(s.at('b.txt')), 'b1');
  assert.ok(fs.readdirSync(s.ws).includes('b.txt'));
});

await check('权限位:目标在时沿用目标的,不在时用备份的;写盘失败 → 500 只报类别,不留临时文件', async () => {
  const s = scenario('mode');
  fs.chmodSync(s.at('b.txt'), 0o640);
  assert.deepEqual(await restore(s, U2, s.at('b.txt')), { ok: true, action: 'restored' });
  assert.equal(fs.statSync(s.at('b.txt')).mode & 0o777, 0o640);
  const kPlan = await plan(s, U2, s.at('k.txt'));
  fs.chmodSync(kPlan.plan.backupPath, 0o600);
  fs.rmSync(s.at('k.txt'));
  assert.deepEqual(await fh.applyFileRestore(kPlan.plan, { previewFiles: [s.at('k.txt')] }), { ok: true, action: 'restored' });
  assert.equal(fs.statSync(s.at('k.txt')).mode & 0o777, 0o600);
  assert.equal(read(s.at('k.txt')), 'k0');
  if (typeof process.getuid === 'function' && process.getuid() === 0) return; // root 不受目录权限限制,下面几条测不出
  fs.chmodSync(s.ws, 0o555);
  try {
    const fail = { ok: false, status: 500, code: 'FILE_RESTORE_FAILED', error: '恢复没有完成：没有权限' };
    assert.deepEqual(await restore(s, U2, s.at('c.txt')), fail);
    assert.deepEqual(await restore(s, U2, s.at('n2.txt')), fail);
  } finally {
    fs.chmodSync(s.ws, 0o755);
  }
  assert.equal(read(s.at('c.txt')), 'c3');
  assert.equal(read(s.at('n2.txt')), 'n2-a');
  assert.deepEqual(fs.readdirSync(s.ws).filter((n) => n.startsWith('.cgui-restore-')), []);
  // 备份读不出来(没有读权限)
  const cPlan = await plan(s, U2, s.at('c.txt'));
  fs.chmodSync(cPlan.plan.backupPath, 0o000);
  try {
    assert.equal((await fh.applyFileRestore(cPlan.plan, { previewFiles: [s.at('c.txt')] })).error, '恢复没有完成：没有权限');
  } finally {
    fs.chmodSync(cPlan.plan.backupPath, 0o644);
  }
  assert.equal(read(s.at('c.txt')), 'c3');
});

await check('检查点列表:最新在前、只列有快照行的提问、标签 80 字、条数上限', () => {
  const s = scenario('list');
  const rows = s.records;
  assert.deepEqual(fh.listFileCheckpoints(rows), [
    { messageUuid: U3, ts: Date.parse('2026-12-06T05:49:33.000Z'), label: '第三轮' },
    { messageUuid: U2, ts: Date.parse('2026-12-06T05:49:32.000Z'), label: '第二轮' },
    { messageUuid: U1, ts: Date.parse('2026-12-06T05:49:31.177Z'), label: '第一轮 改 b c 新建 n1' },
  ]);
  assert.deepEqual(fh.listFileCheckpoints(rows, { limit: 2 }).map((c) => c.messageUuid), [U3, U2]);
  assert.deepEqual(fh.listFileCheckpoints(rows, { limit: 0 }), []);
  const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
  const snapOf = (id) => ({ type: 'file-history-snapshot', messageId: id, snapshot: { messageId: id, trackedFileBackups: {} }, isSnapshotUpdate: false });
  const long = '长'.repeat(120);
  const emoji = String.fromCodePoint(0x1F600).repeat(100);
  const extra = [
    snapOf(ids[0]), { type: 'user', uuid: ids[0], isSidechain: false, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] } },
    snapOf(ids[1]), { type: 'user', uuid: ids[1], isMeta: true, message: { content: '元信息' } },
    snapOf(ids[2]), { type: 'user', uuid: ids[2], isSidechain: true, message: { content: '子代理' } },
    { type: 'user', uuid: ids[3], message: { content: '没有快照行' } },
    snapOf(ids[4]), { type: 'user', uuid: ids[4], message: { content: [{ type: 'text', text: long }, { type: 'image', source: {} }] } },
    { type: 'user', uuid: ids[4], message: { content: '同编号第二次出现' } },
    snapOf(ids[5]), { type: 'user', uuid: ids[5], timestamp: 'bad', message: { content: emoji } },
    null, 'garbage',
  ];
  const list = fh.listFileCheckpoints([...rows, ...extra]);
  assert.deepEqual(list.map((c) => c.messageUuid), [ids[5], ids[4], U3, U2, U1]);
  assert.equal(list[1].label, '长'.repeat(80));
  assert.equal(list[0].ts, null);
  assert.equal(Array.from(list[0].label).length, 80);
  assert.deepEqual(fh.listFileCheckpoints(null), []);
});

await check('删会话连带删备份目录:三个条件都满足才删,只删这一个目录', async () => {
  const cfg = path.join(tmp, 'rm', '.claude');
  const sid = 'e2280000-0000-4000-8000-0000000000aa';
  const other = 'e2280000-0000-4000-8000-0000000000bb';
  const dir = path.join(cfg, 'file-history', sid);
  const mk = () => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, '0123456789abcdef@v1'), 'x'); };
  mk();
  fs.mkdirSync(path.join(cfg, 'file-history', other), { recursive: true });
  const none = async () => 'none';
  // ① 别的项目目录里还有同编号的会话记录
  fs.mkdirSync(path.join(cfg, 'projects', '-other-ws'), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'projects', '-other-ws', `${sid}.jsonl`), '{}\n');
  assert.deepEqual(await fh.removeNativeBackupDir(sid, { configDir: cfg, registration: none }), { removed: false, reason: 'transcript-elsewhere' });
  fs.rmSync(path.join(cfg, 'projects', '-other-ws', `${sid}.jsonl`));
  fs.writeFileSync(path.join(cfg, 'projects', 'stray-file'), 'x'); // projects 下的普通文件不影响
  // ② 有存活进程在用这个编号(live / unverified),或查不清
  for (const verdict of ['live', 'unverified']) {
    assert.deepEqual(await fh.removeNativeBackupDir(sid, { configDir: cfg, registration: async () => verdict }), { removed: false, reason: 'in-use' }, verdict);
  }
  assert.deepEqual(await fh.removeNativeBackupDir(sid, { configDir: cfg, registration: async () => { throw new Error('boom'); } }), { removed: false, reason: 'check-failed' });
  // 不注入时走真实的进程登记:本进程登记在用这个编号
  const regDir = path.join(cfg, 'sessions');
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(path.join(regDir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, startedAt: Date.now() }));
  assert.deepEqual(await fh.removeNativeBackupDir(sid, { configDir: cfg }), { removed: false, reason: 'in-use' });
  fs.rmSync(path.join(regDir, `${process.pid}.json`));
  assert.equal(fs.existsSync(path.join(dir, '0123456789abcdef@v1')), true);
  // ③ 是链接或不是目录:不删,链接指向的目录也不动
  const target = path.join(tmp, 'rm', 'linked');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep'), 'k');
  fs.renameSync(dir, `${dir}-moved`);
  fs.symlinkSync(target, dir);
  assert.deepEqual(await fh.removeNativeBackupDir(sid, { configDir: cfg, registration: none }), { removed: false, reason: 'not-a-directory' });
  assert.equal(read(path.join(target, 'keep')), 'k');
  fs.unlinkSync(dir);
  fs.writeFileSync(dir, 'file');
  assert.equal((await fh.removeNativeBackupDir(sid, { configDir: cfg, registration: none })).reason, 'not-a-directory');
  fs.unlinkSync(dir);
  assert.deepEqual(await fh.removeNativeBackupDir(sid, { configDir: cfg, registration: none }), { removed: false, reason: 'absent' });
  // 都满足:删掉,别的会话的目录不动;不注入登记也能删
  fs.renameSync(`${dir}-moved`, dir);
  assert.deepEqual(await fh.removeNativeBackupDir(sid, { configDir: cfg }), { removed: true, reason: 'removed' });
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.existsSync(path.join(cfg, 'file-history', other)), true);
  // 配置目录里还没有 projects 目录也能判
  const bare = path.join(tmp, 'rm-bare', '.claude');
  fs.mkdirSync(path.join(bare, 'file-history', sid), { recursive: true });
  assert.deepEqual(await fh.removeNativeBackupDir(sid, { configDir: bare, registration: none }), { removed: true, reason: 'removed' });
  for (const [s2, c2] of [['../x', cfg], ['', cfg], [sid, 'rel/.claude'], [sid, undefined]]) {
    await assert.rejects(() => fh.removeNativeBackupDir(s2, { configDir: c2 }), TypeError, `${s2} ${c2}`);
  }
});

const passed = results.filter(Boolean).length;
console.log(`\ncheck-r228-file-history-restore: ${passed} passed, ${results.length - passed} failed`);
fs.rmSync(tmp, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
process.exit(passed === results.length ? 0 : 1);
