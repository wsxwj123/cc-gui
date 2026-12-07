// r228 文件改动面板的「恢复」、设置「回滚点占用」、停用的旧接口、删除会话、发消息不再建影子快照、没有 git 的电脑。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  mk, turn, twoTurns, pickMenu, MENU, waitDialog, clickBtn, linesOf, expectSeen, api, trackRequests, sleep, claudeDir, encodeProjectDir, seedSession,
  seedLegacy, legacyDir, listDir, disk, FOUR, AFTER_TWO, RESTORED, rEdit, write, composer, sendPrompt, TXT,
} from './helpers/kit.mjs';

async function openReview(page) {
  if (!(await page.locator('[data-cgui="panel-dock"] button[title="文件审查"]').first().isVisible().catch(() => false))) {
    await page.locator('[data-testid="panel-dock-toggle"]').click();
  }
  await page.locator('[data-cgui="panel-dock"] button[title="文件审查"]').first().click();
  await expect(page.getByText('文件审查').first()).toBeVisible({ timeout: 15_000 });
}
/** 面板里 name 这一行右侧的恢复按钮(名字在 title 上,基线是「恢复到 git HEAD」)。 */
const restoreBtn = (page, name) => page.locator('div').filter({ hasText: new RegExp(`^${name.replace('.', '\\.')}`) }).filter({ has: page.getByTitle(/恢复/) }).last().getByTitle(/恢复/).first();

test('R22 文件改动面板_不归git管的文件_确认后恢复到这一轮之前_闪字提示', async ({ page }) => {
  const w = await mk(page, 'r22', { files: { 'a.txt': 'orig-a\n', 'd.txt': 'orig-d\n' } });
  await turn(page, w, [...rEdit(w.abs('a.txt'), 'orig-a', 'new-a'), ...rEdit(w.abs('d.txt'), 'orig-d', 'new-d')]);
  const reqs = trackRequests(page);
  await openReview(page);
  await restoreBtn(page, 'a.txt').click();
  const d = await waitDialog(page, '恢复这个文件');
  const lines = await linesOf(d);
  expect(lines[0]).toBe('恢复这个文件？');
  expect(lines, '路径行').toContain(w.abs('a.txt'));
  expect(lines, 'git 说明行').toContain('· 归 git 管：恢复到最近一次提交，丢失全部未提交修改');
  expect(lines, '非 git 说明行').toContain('· 不归 git 管：恢复到这一轮之前，这一轮新建的文件会被删除');
  await expect(d.getByRole('button', { name: '确定', exact: true })).toBeVisible();
  await expect(d.getByRole('button', { name: '取消', exact: true })).toBeVisible();
  await clickBtn(d, '确定');
  await expectSeen(page, '已恢复到这一轮之前', '恢复成功闪字');
  expect(disk(w, ['a.txt', 'd.txt']), '只恢复 a.txt,d.txt 不动').toEqual({ 'a.txt': 'orig-a\n', 'd.txt': 'new-d\n' });
  expect(reqs.filter((r) => r.method === 'POST' && /\/restore-file$/.test(r.path)).length, '走新的 restore-file 接口').toBe(1);
});

test('R23 文件改动面板_归git管的文件_仍用git恢复到最近一次提交_不走原生备份', async ({ page }) => {
  const w = await mk(page, 'r23', { files: { 'a.txt': 'orig-a\n' }, git: true });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: w.cwd });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: w.cwd });
  await turn(page, w, rEdit(w.abs('a.txt'), 'orig-a', 'new-a'));
  const reqs = trackRequests(page);
  await openReview(page);
  await restoreBtn(page, 'a.txt').click();
  const d = await waitDialog(page, '恢复这个文件');
  await clickBtn(d, '确定');
  await expectSeen(page, '已恢复到 git HEAD', 'git 恢复闪字');
  expect(fs.readFileSync(w.abs('a.txt'), 'utf8'), '恢复到最近一次提交').toBe('orig-a\n');
  expect(reqs.filter((r) => /\/restore-file$/.test(r.path)).length, '归 git 管时不应调用 restore-file').toBe(0);
});

const squash = (s) => String(s).replace(/\s+/g, '');
async function openGeneral(page) {
  const probe = page.locator('[data-cgui="panel-dock"] button').filter({ hasText: /^通用$/ }).first();
  if (!(await probe.isVisible().catch(() => false))) await page.locator('[data-testid="panel-dock-toggle"]').click();
  await probe.click();
  await expect(page.getByText('回滚点占用').first()).toBeVisible({ timeout: 20_000 });
}

test('R24 设置回滚点占用_说明文字改为停用前的旧快照_不再新建_不会自动删除', async ({ page }) => {
  const w = await mk(page, 'r24', { files: { 'a.txt': 'orig-a\n' } });
  seedLegacy(w.sid);
  await openGeneral(page);
  // 外层标题先出现,说明正文要等占用统计返回后才渲染(之前只有转圈):先轮询等到说明文字出现(新旧两种写法都算「出现」,内容对不对由下面的断言判),再取 body
  const explained = async () => { const t = squash(await page.locator('body').innerText()); return t.includes(squash('删了有什么影响')) || t.includes(squash('系统会把当前工作目录快照一份存到本机的回滚点目录')); };
  await expect.poll(explained, { message: '设置「回滚点占用」的说明文字应渲染出来', timeout: 25_000, intervals: [200, 300, 500] }).toBe(true);
  const body = squash(await page.locator('body').innerText());
  for (const frag of [
    '这是什么：停用前每次发消息前存下的整目录快照，存在 ~/.claude/gui/checkpoints',
    '现在文件还原改用命令行自己的备份，不再新建这类快照，旧快照也不会自动删除。',
    '删了有什么影响：只是没法再用它们恢复，不影响当前对话、已有文件和命令行自己的备份。',
  ]) expect(body, `说明文字应含「${frag}」`).toContain(squash(frag));
  expect(body, '旧说明(每次发消息前系统会存快照)应已改掉').not.toContain(squash('系统会把当前工作目录快照一份存到本机的回滚点目录'));
  expect(body, '仍列出旧快照并保留清理入口').toContain('一键清理');
  expect(body, '仍列出这个会话的旧快照').toContain(w.sid);
});

test('R25 停用的旧接口统一返回410_保留的统计与按会话删除照常可用', async ({ page }) => {
  const sid = crypto.randomUUID();
  seedLegacy(sid, 4096);
  const GONE = { ok: false, code: 'CHECKPOINT_RETIRED', error: '文件快照已改用命令行自己的备份，这个接口已停用' };
  for (const [method, url, body] of [
    ['POST', '/api/checkpoints', { sessionId: sid, cwd: '/tmp' }],
    ['GET', `/api/checkpoints?sessionId=${sid}`],
    ['GET', `/api/checkpoints/${sid}`],
    ['POST', `/api/checkpoints/${sid}/restore`, { sha: 'abc1234' }],
    ['DELETE', `/api/checkpoints/${sid}/abc1234`],
  ]) {
    const r = await api(method, url, body);
    expect([r.status, r.json], `${method} ${url}:${r.text}`).toEqual([410, GONE]);
  }
  expect(listDir(legacyDir(sid)), '410 的请求不得动旧快照目录').not.toBeNull();
  const stats = await api('GET', '/api/checkpoints-stats');
  expect(stats.status, stats.text).toBe(200);
  const mine = (stats.json.sessions || []).find((s) => s.sessionId === sid);
  expect(mine, '只要目录有占用就列出(即使没有 meta.json)').toBeTruthy();
  expect(mine.count, '读不到 meta.json 时 count 为 null').toBeNull();
  expect(mine.bytes, '占用字节').toBeGreaterThanOrEqual(4096);
  const del = await api('DELETE', `/api/checkpoints/${sid}`);
  expect(del.status, del.text).toBe(200);
  expect(listDir(legacyDir(sid)), '按会话删除后目录没了').toBeNull();
});

const delSession = (w) => api('DELETE', `/api/sessions/${w.sid}?projectHash=${encodeURIComponent(w.hash)}`);

test('R26 删除会话_连带删原生备份目录与旧影子快照', async ({ page }) => {
  const { w } = await twoTurns(page, 'r26');
  seedLegacy(w.sid);
  expect((listDir(w.historyDir) || []).length, '前置:这个会话已有原生备份').toBeGreaterThan(0);
  const r = await delSession(w);
  expect(r.status, r.text).toBe(200);
  await expect.poll(() => fs.existsSync(w.jsonl), { message: '会话记录应已删除', timeout: 20_000 }).toBe(false);
  await expect.poll(() => listDir(w.historyDir), { message: '原生备份目录应一并删除', timeout: 20_000 }).toBeNull();
  expect(listDir(legacyDir(w.sid)), '旧影子快照照旧一并删除').toBeNull();
});

test('R27 删除会话_同编号在另一个工作区目录还有会话时_原生备份保留', async ({ page }) => {
  const { w } = await twoTurns(page, 'r27');
  const other = seedSession(`r27other-${Date.now().toString(36)}`);
  const otherProj = path.join(claudeDir(), 'projects', encodeProjectDir(other.cwd));
  fs.mkdirSync(otherProj, { recursive: true });
  const twin = path.join(otherProj, `${w.sid}.jsonl`);
  fs.copyFileSync(w.jsonl, twin);
  const before = listDir(w.historyDir);
  expect((before || []).length, '前置:原生备份存在').toBeGreaterThan(0);
  const r = await delSession(w);
  expect(r.status, r.text).toBe(200);
  await expect.poll(() => fs.existsSync(w.jsonl), { message: '本工作区的会话记录应已删除', timeout: 20_000 }).toBe(false);
  await page.waitForTimeout(2000);
  expect(fs.existsSync(twin), '另一工作区同编号的会话记录不动').toBe(true);
  expect(listDir(w.historyDir), '同编号的会话还在,原生备份一份都不能少').toEqual(before);
});

test('R28 发消息不再建影子快照_不请求旧接口_旧快照不被自动删除_原生备份照常生成', async ({ page }) => {
  const staleSid = crypto.randomUUID();
  const stale = seedLegacy(staleSid, 1024);
  const old = new Date('2020-01-01T00:00:00Z');
  for (const p of [path.join(stale, 'objects', 'blob'), path.join(stale, 'objects'), stale]) fs.utimesSync(p, old, old);
  const w = await mk(page, 'r28', { files: { 'a.txt': 'orig-a\n' } });
  const reqs = trackRequests(page);
  await turn(page, w, rEdit(w.abs('a.txt'), 'orig-a', 'new-a'));
  expect(reqs.filter((r) => r.path.startsWith('/api/checkpoints')).map((r) => `${r.method} ${r.path}`), '发消息前不再调用任何 /api/checkpoints 接口').toEqual([]);
  expect(listDir(legacyDir(w.sid)), '没有为这个会话新建影子快照').toBeNull();
  expect(listDir(stale), '旧快照不被自动删除').toEqual(['objects']);
  expect((listDir(w.historyDir) || []).length, '命令行自己的备份已生成').toBeGreaterThan(0);
  expect(await page.getByText('是否为这个会话保存快照').count(), '大目录询问不再出现').toBe(0);
});

test('R29 @nogit 电脑上没有git程序_只还原文件照样成功_旧快照照样列出与删除', async ({ page }) => {
  const { w, t1 } = await twoTurns(page, 'r29');
  seedLegacy(w.sid);
  await pickMenu(page, t1.mark, MENU.filesOnly);
  const d = await waitDialog(page, '无 git 时的只还原文件');
  expect(await linesOf(d), '无 git 时清单照样列出').toContain('会被还原的文件（4 个）：');
  await clickBtn(d, '还原');
  await expectSeen(page, '已把 4 个文件还原到这条消息发送前的状态。', '成功提示');
  expect(disk(w, Object.keys(AFTER_TWO)), '无 git 时文件照样还原').toEqual(RESTORED);
  const stats = await api('GET', '/api/checkpoints-stats');
  expect((stats.json.sessions || []).some((s) => s.sessionId === w.sid), '无 git 时旧快照照样列出').toBe(true);
  const del = await api('DELETE', `/api/checkpoints/${w.sid}`);
  expect(del.status, '无 git 时旧快照照样能删').toBe(200);
  expect(listDir(legacyDir(w.sid)), '目录已删').toBeNull();
});
