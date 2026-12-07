// r228 后端接口(INTERFACE 3.2):rewind-files、file-checkpoints、restore-file、file-changes 的契约。
// 场景仍由页面发消息造出(真命令行 + 假上游),断言只看 HTTP 应答与磁盘。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  mk, turn, turnWithText, twoTurns, api, rewind, restoreFile, previewHashOf, records, disk, ALL, FOUR, AFTER_TWO, RESTORED, rEdit, write, bash,
  stopBtn, uniq, wsRoot,
  SUB_FILES, SUB_NAMES, SUB_AFTER, SUB_ORIG, subSteps, cwdsOf, mkOffline, runCliTurn,
} from './helpers/kit.mjs';

const abs = (w, names) => names.map((n) => w.abs(n)).sort();
const norm = (s) => String(s).replace(/（/g, '(').replace(/）/g, ')').replace(/，/g, ',');
const MISSING_MSG = '这一轮没有这个文件的备份（开启原生快照之前的回合、超出命令行保留的最近 100 轮，或备份已被清理），无法单独恢复';

test('R13 预演_返回会改的文件清单与previewHash_且不改动任何文件', async ({ page }) => {
  const { w, t1 } = await twoTurns(page, 'r13');
  const r = await rewind(w, t1.uuid, { dryRun: true });
  expect(r.status, r.text).toBe(200);
  expect(r.json.ok).toBe(true);
  expect(r.json.canRewind, '开启后的回合应能还原').toBe(true);
  expect([...r.json.files].sort(), '清单 = 写文件、改文件工具改过的四个(绝对路径),不含 Bash 动的').toEqual(abs(w, FOUR));
  expect(r.json.previewHash, '16 位小写十六进制').toMatch(/^[0-9a-f]{16}$/);
  expect(r.json.previewHash, '清单按字符串排序、换行连接、sha256 取前 16 位').toBe(previewHashOf(r.json.files));
  expect(Number.isInteger(r.json.insertions) && r.json.insertions >= 0, `insertions 应是非负整数:${r.json.insertions}`).toBe(true);
  expect(Number.isInteger(r.json.deletions) && r.json.deletions >= 0, `deletions 应是非负整数:${r.json.deletions}`).toBe(true);
  expect(disk(w, ALL), '预演不得动文件').toEqual(AFTER_TWO);
});

test('R14 预演_老回合没有原生备份_返回canRewind为false与固定错误码', async ({ page }) => {
  const w = await mk(page, 'r14', { files: { 'a.txt': 'orig-a\n' } });
  await turn(page, w, rEdit(w.abs('a.txt'), 'orig-a', 'new-a'));
  // 前置状态的独立证明:会话记录里 u0 没有任何 file-history-snapshot(命令行从未为它记过备份),而 T1 有
  const snaps = records(w).filter((x) => x.type === 'file-history-snapshot').map((x) => x.messageId);
  expect(snaps.includes(`${w.sid}-u0`), '前置:老回合 u0 不应有备份快照记录').toBe(false);
  expect(snaps.length, '前置:开启之后的回合应有快照记录').toBeGreaterThan(0);
  const r = await rewind(w, `${w.sid}-u0`, { dryRun: true });
  expect(r.status, r.text).toBe(200);
  expect(r.json).toEqual({ ok: true, canRewind: false, code: 'FILE_CHECKPOINT_MISSING', error: '这一轮没有文件备份' });
  const real = await rewind(w, `${w.sid}-u0`, { dryRun: false, expectedHash: previewHashOf([]) });
  expect(real.status, '真还原遇到没有备份:409,code 同预演').toBe(409);
  expect(real.json.code).toBe('FILE_CHECKPOINT_MISSING');
  expect(disk(w, ['a.txt']), '老回合不得动文件').toEqual({ 'a.txt': 'new-a\n' });
});

test('R15 rewind-files_入参错误与找不到_返回具体状态码_code_中文句子_且文件不动', async ({ page }) => {
  const { w, t1 } = await twoTurns(page, 'r15');
  const asst = records(w).find((r) => r.type === 'assistant' && r.uuid);
  const base = { projectHash: w.hash, messageUuid: t1.uuid };
  const url = `/api/sessions/${w.sid}/rewind-files`;
  const bad = async (label, body, msg, u = url) => {
    const r = await api('POST', u, body);
    expect(r.status, `${label}:状态码(${r.text})`).toBe(400);
    expect(r.json && r.json.ok, `${label}:ok`).toBe(false);
    expect(r.json && r.json.code, `${label}:code`).toBe('SESSION_INVALID_INPUT');
    if (msg) expect(norm(r.json.error), `${label}:error`).toBe(norm(msg));
  };
  const DRY = 'dryRun 必须是布尔值(true=只预演,false=还原)';
  const HASH = 'expectedHash 必须是预演返回的 previewHash';
  await bad('dryRun 是字符串', { ...base, dryRun: 'true' }, DRY);
  await bad('缺 dryRun', base, DRY);
  await bad('真还原缺 expectedHash', { ...base, dryRun: false }, HASH);
  await bad('expectedHash 含大写', { ...base, dryRun: false, expectedHash: 'ABCDEF0123456789' }, HASH);
  await bad('expectedHash 太短', { ...base, dryRun: false, expectedHash: 'abc123' }, HASH);
  await bad('sessionId 形态不对', { ...base, dryRun: true }, null, '/api/sessions/not-a-session/rewind-files');
  await bad('messageUuid 形态不对', { ...base, messageUuid: '../../etc/passwd', dryRun: true }, null);
  await bad('projectHash 不合法', { ...base, projectHash: '../x', dryRun: true }, null);
  const noSession = await api('POST', `/api/sessions/${crypto.randomUUID()}/rewind-files`, { ...base, dryRun: true });
  expect([noSession.status, noSession.json && noSession.json.code, noSession.json && noSession.json.error], '会话不存在').toEqual([404, 'SESSION_NOT_FOUND', '会话不存在']);
  const MSG404 = '这条消息不在当前对话里，或不是用户提问';
  const unknownMsg = await api('POST', url, { ...base, messageUuid: crypto.randomUUID(), dryRun: true });
  expect([unknownMsg.status, unknownMsg.json && unknownMsg.json.code, unknownMsg.json && unknownMsg.json.error], '消息不存在').toEqual([404, 'MESSAGE_NOT_FOUND', MSG404]);
  const assistantMsg = await api('POST', url, { ...base, messageUuid: asst.uuid, dryRun: true });
  expect([assistantMsg.status, assistantMsg.json && assistantMsg.json.code, assistantMsg.json && assistantMsg.json.error], '不是用户提问').toEqual([404, 'MESSAGE_NOT_FOUND', MSG404]);
  expect(disk(w, ALL), '所有错误请求之后文件都没动').toEqual(AFTER_TWO);
});

test('R16 真还原_清单变了返回409且不动文件_清单一致才还原_再还原一次仍成功不出错', async ({ page }) => {
  const { w, t1 } = await twoTurns(page, 'r16');
  const pv = await rewind(w, t1.uuid, { dryRun: true });
  expect(pv.status, pv.text).toBe(200);
  const stale = await rewind(w, t1.uuid, { dryRun: false, expectedHash: '0000000000000000' });
  expect(stale.status, stale.text).toBe(409);
  expect(stale.json.code).toBe('FILE_REWIND_CHANGED');
  expect(stale.json.error).toBe('要还原的文件在确认之后有变化，请重新确认');
  expect([...stale.json.files].sort(), '409 带上新清单').toEqual(abs(w, FOUR));
  expect(stale.json.previewHash, '409 带上新的 previewHash').toBe(pv.json.previewHash);
  expect(disk(w, ALL), '409 时文件不动').toEqual(AFTER_TWO);
  const ok = await rewind(w, t1.uuid, { dryRun: false, expectedHash: pv.json.previewHash });
  expect(ok.status, ok.text).toBe(200);
  expect(ok.json.ok).toBe(true);
  expect(ok.json.restored).toBe(true);
  expect(ok.json.skippedLinks, '没有链接被跳过').toBe(0);
  expect([...ok.json.files].sort(), 'files = 执行前预演的清单').toEqual(abs(w, FOUR));
  expect(disk(w, ALL), '还原结果').toEqual(RESTORED);
  const pv2 = await rewind(w, t1.uuid, { dryRun: true });
  const again = await rewind(w, t1.uuid, { dryRun: false, expectedHash: pv2.json.previewHash || previewHashOf([]) });
  expect([again.status, again.json && again.json.ok], `重复还原:${again.text}`).toEqual([200, true]);
  expect(disk(w, ALL), '重复还原之后磁盘仍是还原后的状态').toEqual(RESTORED);
});

test('R17 回合在跑_预演可以_真还原409_SESSION_RUNNING且文件不动', async ({ page }) => {
  const w = await mk(page, 'r17', { files: { 'a.txt': 'orig-a\n' } });
  const t1 = await turn(page, w, rEdit(w.abs('a.txt'), 'orig-a', 'new-a'));
  await turn(page, w, [write(w.abs('w2.txt'), 'two\n'), bash('sleep 45')], { wait: false });
  await expect.poll(() => fs.existsSync(w.abs('w2.txt')), { message: '回合应已跑起来', timeout: 60_000 }).toBe(true);
  await expect(stopBtn(page)).toHaveCount(1);
  const pv = await rewind(w, t1.uuid, { dryRun: true });
  expect([pv.status, pv.json && pv.json.canRewind], `回合在跑时预演也可以:${pv.text}`).toEqual([200, true]);
  const real = await rewind(w, t1.uuid, { dryRun: false, expectedHash: pv.json.previewHash });
  expect([real.status, real.json.code, real.json.error]).toEqual([409, 'SESSION_RUNNING', '会话正在回复，请先停止再还原文件']);
  expect(disk(w, ['a.txt', 'w2.txt']), '409 时文件不动').toEqual({ 'a.txt': 'new-a\n', 'w2.txt': 'two\n' });
  await stopBtn(page).first().click().catch(() => {});
});

test('R18 file-checkpoints_最新在前_提问前80字压掉连续空白_老回合不列_会话不存在404', async ({ page }) => {
  const w = await mk(page, 'r18', { files: { 'a.txt': 'orig-a\n' } });
  const longText = (m) => `${m}   前面有  多个空格\n\n换行之后   ${'字'.repeat(120)}`;
  const t1 = await turnWithText(page, w, rEdit(w.abs('a.txt'), 'orig-a', 'new-a'), longText);
  const t2 = await turn(page, w, []);
  const r = await api('GET', `/api/sessions/${w.sid}/file-checkpoints?projectHash=${w.hash}`);
  expect(r.status, r.text).toBe(200);
  expect(r.json.ok).toBe(true);
  expect(r.json.entries.map((e) => e.messageUuid), '只有 T1、T2,最新在前;seed 的老回合没有备份不列').toEqual([t2.uuid, t1.uuid]);
  expect(r.json.entries[1].label, '压掉连续空白后取前 80 个字').toBe(t1.text.replace(/\s+/g, ' ').trim().slice(0, 80));
  expect(r.json.entries[0].label).toBe(t2.text);
  for (const e of r.json.entries) expect(Math.abs(e.ts - Date.now()) < 15 * 60_000 && Number.isInteger(e.ts), `ts 应是最近的毫秒时间戳:${e.ts}`).toBe(true);
  expect(r.json.entries[0].ts, 'T2 晚于 T1').toBeGreaterThanOrEqual(r.json.entries[1].ts);
  const none = await api('GET', `/api/sessions/${crypto.randomUUID()}/file-checkpoints?projectHash=${w.hash}`);
  expect([none.status, none.json && none.json.code, none.json && none.json.error]).toEqual([404, 'SESSION_NOT_FOUND', '会话不存在']);
});

test('R19 restore-file_恢复单个文件到这一轮之前_其他文件不动_file-changes带messageUuid', async ({ page }) => {
  const { w, t1, t2 } = await twoTurns(page, 'r19');
  const fc = await api('GET', `/api/sessions/${w.sid}/file-changes?projectHash=${w.hash}`);
  expect(fc.status, fc.text).toBe(200);
  const items = Array.isArray(fc.json) ? fc.json : (fc.json.changes || fc.json.items || []);
  const uuidOf = (name) => items.filter((c) => c.file === w.abs(name)).map((c) => c.messageUuid);
  expect(uuidOf('a.txt'), 'T1 的 Edit 条目带 T1 的编号').toEqual([t1.uuid]);
  expect(uuidOf('n1.txt'), 'T1 的 Write 条目带 T1 的编号').toEqual([t1.uuid]);
  expect(uuidOf('d.txt'), 'T2 的 Edit 条目带 T2 的编号').toEqual([t2.uuid]);
  const r = await restoreFile(w, t1.uuid, w.abs('a.txt'));
  expect([r.status, r.json], r.text).toEqual([200, { ok: true, action: 'restored' }]);
  expect(disk(w, ALL), '只有 a.txt 变回去,其余(含 d.txt、n1.txt、w2.txt)一个都不动').toEqual({ ...AFTER_TWO, 'a.txt': 'orig-a\n' });
});

test('R20 restore-file_这一轮新建的文件_删除_再来一次返回already-absent', async ({ page }) => {
  const { w, t1 } = await twoTurns(page, 'r20');
  const r1 = await restoreFile(w, t1.uuid, w.abs('n1.txt'));
  expect([r1.status, r1.json], r1.text).toEqual([200, { ok: true, action: 'deleted' }]);
  expect(disk(w, ALL), '只删 n1.txt').toEqual({ ...AFTER_TWO, 'n1.txt': null });
  const r2 = await restoreFile(w, t1.uuid, w.abs('n1.txt'));
  expect([r2.status, r2.json], r2.text).toEqual([200, { ok: true, action: 'already-absent' }]);
  expect(disk(w, ALL), '第二次不再改动').toEqual({ ...AFTER_TWO, 'n1.txt': null });
});

test('R21 restore-file_拒绝场景_相对路径400_Bash动的文件404_工作区外403_符号链接403_都不改任何文件', async ({ page }) => {
  const outDir = path.join(wsRoot(), uniq('outside'));
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(fs.realpathSync(outDir), 'out.txt');
  fs.writeFileSync(outFile, 'orig-out\n');
  const w = await mk(page, 'r21', { files: { 'a.txt': 'orig-a\n', 'd.txt': 'orig-d\n', 'c.txt': 'orig-c\n' } });
  const t1 = await turn(page, w, [...rEdit(w.abs('a.txt'), 'orig-a', 'new-a'), ...rEdit(outFile, 'orig-out', 'new-out'),
    bash('echo bash-new > bashnew.txt'), bash('echo bash-more >> c.txt')]);
  const fail = (r, status, code, error, label) => {
    expect([r.status, r.json && r.json.ok, r.json && r.json.code, r.json && r.json.error], `${label}:${r.text}`).toEqual([status, false, code, error]);
  };
  fail(await restoreFile(w, t1.uuid, 'a.txt'), 400, 'SESSION_INVALID_INPUT', 'file 必须是绝对路径', '相对路径');
  fail(await restoreFile(w, t1.uuid, w.abs('bashnew.txt')), 404, 'FILE_BACKUP_MISSING', MISSING_MSG, 'Bash 新建的文件');
  fail(await restoreFile(w, t1.uuid, w.abs('c.txt')), 404, 'FILE_BACKUP_MISSING', MISSING_MSG, 'Bash 追加过、模型没写改过的文件');
  fail(await restoreFile(w, t1.uuid, w.abs('d.txt')), 404, 'FILE_BACKUP_MISSING', MISSING_MSG, '这一轮没碰过的文件');
  fail(await restoreFile(w, t1.uuid, outFile), 403, 'FILE_RESTORE_REJECTED', '这个文件在工作区外，不能单独恢复', '工作区外的文件');
  expect(fs.readFileSync(outFile, 'utf8'), '工作区外的文件没被动').toBe('new-out\n');
  fs.rmSync(w.abs('a.txt'));
  fs.symlinkSync(w.abs('d.txt'), w.abs('a.txt'));
  fail(await restoreFile(w, t1.uuid, w.abs('a.txt')), 403, 'FILE_RESTORE_REJECTED', '这个文件是链接或不是普通文件，不能单独恢复', '符号链接');
  expect(fs.lstatSync(w.abs('a.txt')).isSymbolicLink(), 'a.txt 仍是链接,没被替换').toBe(true);
  expect(fs.readFileSync(w.abs('d.txt'), 'utf8'), '顺着链接不得写到链接指向的文件').toBe('orig-d\n');
  expect(disk(w, ['bashnew.txt', 'c.txt']), 'Bash 动过的文件没被动').toEqual({ 'bashnew.txt': 'bash-new\n', 'c.txt': 'orig-c\nbash-more\n' });
});

// R31–R33(会话中途换目录,INTERFACE 第 3 节开头「会话工作目录」):模型先 Bash `cd sub && pwd`,之后会话记录里的 cwd 变成子目录,
// 但会话工作目录仍是启动目录;备份登记里的路径以启动目录为基准。三条都要证明:启动目录与子目录里的同名文件分得清、没有 sub/sub 之类的错路径。
test('R31 会话中途换目录_单个文件恢复_启动目录与子目录里的同名文件各自恢复_新建的删除_互不影响', async ({ page }) => {
  const w = await mk(page, 'r31', { files: SUB_FILES });
  const t1 = await turn(page, w, subSteps(w));
  // 前置:场景真的成立 —— 三个文件已改,会话记录里 cwd 先是启动目录、之后变成了子目录
  expect(disk(w, SUB_NAMES), '前置:这一轮改完之后的磁盘').toEqual(SUB_AFTER);
  const cwds = cwdsOf(w);
  expect(cwds[0], '前置:第一条带 cwd 的记录是启动目录').toBe(w.cwd);
  expect(cwds, '前置:换目录之后记录里的 cwd 是子目录').toContain(path.join(w.cwd, 'sub'));
  const r1 = await restoreFile(w, t1.uuid, w.abs('a.txt'));
  expect([r1.status, r1.json], `启动目录里的 a.txt:${r1.text}`).toEqual([200, { ok: true, action: 'restored' }]);
  expect(disk(w, SUB_NAMES), '只有启动目录的 a.txt 回到这一轮之前,同名的 sub/a.txt 与 new.txt 不动').toEqual({ ...SUB_AFTER, 'a.txt': 'orig-root\n' });
  const r2 = await restoreFile(w, t1.uuid, w.abs('sub/a.txt'));
  expect([r2.status, r2.json], `子目录里的 sub/a.txt:${r2.text}`).toEqual([200, { ok: true, action: 'restored' }]);
  expect(disk(w, SUB_NAMES), 'sub/a.txt 回到这一轮之前,new.txt 不动').toEqual({ 'a.txt': 'orig-root\n', 'sub/a.txt': 'orig-sub\n', 'new.txt': 'new-file\n' });
  const r3 = await restoreFile(w, t1.uuid, w.abs('new.txt'));
  expect([r3.status, r3.json], `启动目录里新建的 new.txt:${r3.text}`).toEqual([200, { ok: true, action: 'deleted' }]);
  expect(disk(w, SUB_NAMES), '三个文件都回到这一轮之前').toEqual(SUB_ORIG);
});

test('R32 会话中途换目录_后端没有这个会话的命令行进程_整轮还原的预演清单与还原结果与没换过目录时相同', async () => {
  const w = mkOffline('r32', SUB_FILES);
  // 会话由直接起的真实命令行跑出来(相当于在终端里跑的);跑完进程已退出,后端从未收到过这个会话的聊天请求,所以没有它的常驻进程
  const t1 = await runCliTurn(w, subSteps(w));
  expect(disk(w, SUB_NAMES), '前置:这一轮改完之后的磁盘').toEqual(SUB_AFTER);
  const cwds = cwdsOf(w);
  expect(cwds[0], '前置:第一条带 cwd 的记录是启动目录').toBe(w.cwd);
  expect(cwds, '前置:换目录之后记录里的 cwd 是子目录').toContain(path.join(w.cwd, 'sub'));
  expect(records(w).some((r) => r.type === 'file-history-snapshot' && r.messageId === t1.uuid), '前置:命令行为这条提问记了备份(提问编号 = 我们填的 uuid)').toBe(true);
  const expectFiles = abs(w, SUB_NAMES);
  const pv = await rewind(w, t1.uuid, { dryRun: true });
  expect(pv.status, pv.text).toBe(200);
  expect(pv.json.canRewind, '有备份').toBe(true);
  expect([...pv.json.files].sort(), '清单恰好是这一轮改过的三个文件的绝对路径(启动目录下的 a.txt、sub/a.txt、new.txt),没有 sub/sub 之类的错路径').toEqual(expectFiles);
  expect(pv.json.previewHash).toBe(previewHashOf(pv.json.files));
  expect(disk(w, SUB_NAMES), '预演不得动文件').toEqual(SUB_AFTER);
  const ok = await rewind(w, t1.uuid, { dryRun: false, expectedHash: pv.json.previewHash });
  expect(ok.status, ok.text).toBe(200);
  expect(ok.json.ok).toBe(true);
  expect(ok.json.restored).toBe(true);
  expect(ok.json.skippedLinks, '没有链接被跳过').toBe(0);
  expect([...ok.json.files].sort(), 'files = 执行前预演的清单').toEqual(expectFiles);
  expect(disk(w, SUB_NAMES), '三个文件回到这一轮之前,新建的 new.txt 不存在').toEqual(SUB_ORIG);
});
