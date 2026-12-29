// r209 历史操作之后的清理 + 删除会话时连带删备份。后端 A(自动清理被推迟到约 24.8 天后,用例期间不会自己动手)。
// 静态会话(h1/h2/d1/u1)在后端起来前由 run.sh 写好;备份文件由各用例开头自己造(先 wipeMainBackups,用例之间互不依赖)。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { STATIC } from './helpers/fixtures.mjs';
import { api, wipeMainBackups, dynDir, putFile, hb, hbOld, bakTs, bakPlain, sidOf, tok, backupNamesOf, names, exists, DAY } from './helpers/common.mjs';
import { openApp, openSession, openWorkspaceGroup, rollbackOnly, sessionRows, confirmHost, TRIM_FAILED } from './helpers/ui.mjs';

const H = 3_600_000;
const mk = (dir, name, mtimeMs) => putFile(dir, name, { size: 200, mtimeMs });

test('H1 回退成功(200)后:不写新备份(backupRef 为 null)、不清理任何旧备份、邻居不受影响,会话记录没被截短', async ({ page }) => {
  // r217 改法乙:回退改走命令行原生续接,不再改写会话记录,也不再写备份(接口 3.1.3 的 backupRef:null);
  //   旧期望「写了 1 份 .histbak、同会话合计只剩 3 份、能按 backupRef 取到、右下角有「在访达中显示」」不再成立。
  wipeMainBackups();
  const c = STATIC.h1; const now = Date.now();
  const old = { b1: hb(c.sid, now - H, tok('a')), b2: hbOld(c.sid, now - 2 * H), b3: bakTs(c.sid, now - 3 * H), b4: hb(c.sid, now - 4 * H, tok('b')), b5: hb(c.sid, now - 20 * DAY, tok('c')) };
  for (const n of Object.values(old)) mk(c.dir, n, now);
  mk(c.dir, bakPlain(c.sid), now - 30 * DAY);
  const other = sidOf(91); const otherNames = [1, 2, 3, 4, 5].map((i) => hb(other, now - i * H, tok('d')));
  for (const n of otherNames) mk(c.dir, n, now);
  const elseDir = dynDir('h1-else'); const elseNames = [1, 2, 3, 4].map((i) => hb(c.sid, now - i * H, tok('e')));
  for (const n of elseNames) mk(elseDir, n, now);

  await openSession(page, c);
  const before = names(c.dir);
  const respP = page.waitForResponse((r) => new RegExp(`/api/sessions/${c.sid}/trim(\\?|$)`).test(r.url()) && r.request().method() === 'POST' && !/"dryRun"\s*:\s*true/.test(r.request().postData() || ''), { timeout: 30_000 });
  await rollbackOnly(page, c.targetText);
  const resp = await respP;
  expect(resp.status(), '回退应成功(200)').toBe(200);
  const body = await resp.json();
  expect(body.backupRef, '回退不写备份:响应里的 backupRef 应恰为 null').toBeNull();

  const group = backupNamesOf(c.dir, c.sid).filter((n) => n !== bakPlain(c.sid));
  expect([...group].sort(), `该会话的备份一份不多一份不少(没有新写的 .histbak、旧的也不清理,含已满 14 天的那份);实际:${JSON.stringify(group)}`).toEqual(Object.values(old).sort());
  expect(names(c.dir).sort(), '同目录的文件名列表(含别的会话的备份)与点回退之前完全相同').toEqual([...before].sort());
  expect(exists(path.join(c.dir, bakPlain(c.sid))), '古早 .jsonl.bak 不动').toBe(true);
  expect(names(c.dir).filter((n) => n.startsWith(other)).sort(), '同目录别的会话的备份一份不少').toEqual([...otherNames].sort());
  expect(names(elseDir).sort(), '别的目录里同编号的备份一份不少').toEqual([...elseNames].sort());
  expect(exists(c.file), '会话记录本身还在').toBe(true);
  expect(fs.readFileSync(c.file, 'utf8'), '会话记录没有被截短:被回退的那一轮的回复原文还在文件里').toContain('R209 回复二。');
  await expect(page.getByText(/在访达中显示/), '没有备份,右下角不应出现「在访达中显示」').toHaveCount(0);
});

test('H2 回退失败(页面没显示过的新提问):409 SESSION_VIEW_STALE,黄字带原因,磁盘上该会话的备份一份不多一份不少、会话记录不被改写', async ({ page }) => {
  // r217 改:旧触发方式(把目标消息从会话文件里删掉)在新接口下是「本来就不在」(3.0.4 absent),回退会成功,不再失败;
  //   换成「页面打开会话之后,记录末尾多了一条页面没显示过的提问」,预览应得 409 SESSION_VIEW_STALE(3.0.4 页面可见性)。
  //   守的东西不变:失败的回退不写备份、不清理旧备份。
  wipeMainBackups();
  const c = STATIC.h2; const now = Date.now();
  for (let i = 1; i <= 5; i += 1) mk(c.dir, hb(c.sid, now - i * H, tok('a')), now);
  await openSession(page, c);
  // 页面已显示完整链(最后一条是 a-h2-4);此后往记录末尾追加一条页面没显示过的提问,接在当前链末端
  const strangerText = 'R209H2 页面没显示过的新提问';
  const stranger = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: c.workspace, sessionId: c.sid, version: '2.1.322', gitBranch: '', parentUuid: 'a-h2-4', type: 'user', isMeta: false, message: { role: 'user', content: strangerText }, uuid: 'u-h2-stale-5', timestamp: '2026-11-19T09:05:00.000Z', permissionMode: 'default', promptSource: 'sdk' };
  const base = fs.readFileSync(c.file, 'utf8');
  const withStranger = `${base.endsWith('\n') ? base : `${base}\n`}${JSON.stringify(stranger)}\n`;
  fs.writeFileSync(c.file, withStranger);
  const before = names(c.dir);
  const previewP = page.waitForResponse((r) => new RegExp(`/api/sessions/${c.sid}/trim(\\?|$)`).test(r.url()) && r.request().method() === 'POST' && /"dryRun"\s*:\s*true/.test(r.request().postData() || ''), { timeout: 30_000 });
  await rollbackOnly(page, c.targetText);
  const preview = await previewP;
  expect(preview.status(), `预览应 409(页面没显示过的新提问在被丢弃的范围内);实际 ${preview.status()}`).toBe(409);
  const pb = await preview.json();
  expect(pb.code, '预览的错误码').toBe('SESSION_VIEW_STALE');
  expect(pb.error, '预览的错误文案').toBe('会话里有页面还没显示的新内容,请重新打开这个会话后再回退');
  await expect(page.locator('body'), `点回退后应出现黄字「${TRIM_FAILED}」`).toContainText(TRIM_FAILED, { timeout: 30_000 });
  await expect(page.locator('body'), '黄字完整前缀').toContainText('会话记录裁剪失败，会话记录没有改动，原定的重发没有发出。', { timeout: 5_000 });
  await expect(page.locator('body'), '黄字后接 SESSION_VIEW_STALE 的原因句').toContainText('原因：会话里有页面还没显示的新内容，请重新打开这个会话后再回退。', { timeout: 5_000 });
  expect(names(c.dir), '失败的回退不写新备份、也不清理旧备份:目录列表应与点之前完全相同').toEqual(before);
  expect(fs.readFileSync(c.file, 'utf8').startsWith(withStranger), '会话记录除命令行追加的行外不变:追加之后的原文逐字保留(只允许其后多出行)').toBe(true);
});

test('D1 删除会话(200 {deleted:true}):该会话三种形态备份全删,古早.bak、别的会话、别的目录的备份不受影响', async () => {
  wipeMainBackups();
  const c = STATIC.d1; const now = Date.now();
  const mine = [hb(c.sid, now - H, tok('a')), hb(c.sid, now - 20 * DAY, tok('b')), hbOld(c.sid, now - 2 * H), bakTs(c.sid, now - 3 * H)];
  for (const n of mine) mk(c.dir, n, now);
  mk(c.dir, bakPlain(c.sid), now - 30 * DAY);
  const other = sidOf(92); const otherN = [hb(other, now - H, tok('a')), bakTs(other, now - 2 * H)];
  for (const n of otherN) mk(c.dir, n, now);
  const elseDir = dynDir('d1-else'); const elseN = hb(c.sid, now - H, tok('c')); mk(elseDir, elseN, now);

  const res = await api('DELETE', `/api/sessions/${c.sid}?projectHash=${encodeURIComponent(c.projectHash)}`);
  expect(res.status, `删除会话应 200(${res.text.slice(0, 200)})`).toBe(200);
  expect(res.json, '响应体仍是 {deleted:true}').toEqual({ deleted: true });
  expect(exists(c.file), '会话记录本身已删').toBe(false);
  expect(backupNamesOf(c.dir, c.sid).filter((n) => n !== bakPlain(c.sid)), '该会话的三种形态备份应全部删除(不论新旧)').toEqual([]);
  expect(exists(path.join(c.dir, bakPlain(c.sid))), '古早 .jsonl.bak 不连带删除').toBe(true);
  expect(names(c.dir).filter((n) => n.startsWith(other)).sort(), '别的会话的备份不动').toEqual([...otherN].sort());
  expect(names(elseDir), '别的目录里同编号的备份不动').toEqual([elseN]);
});

test('D2 删除不存在的会话(404):它的备份一份不删', async () => {
  wipeMainBackups();
  const dir = dynDir('d2'); const ghost = sidOf(93); const now = Date.now();
  const bk = [hb(ghost, now - H, tok('a')), hbOld(ghost, now - 2 * H), bakTs(ghost, now - 3 * H)];
  for (const n of bk) mk(dir, n, now);
  const res = await api('DELETE', `/api/sessions/${ghost}?projectHash=${encodeURIComponent('r209-dyn-d2')}`);
  expect(res.status, `会话记录不存在应 404(${res.text.slice(0, 200)})`).toBe(404);
  expect(names(dir).sort(), '404 时不删任何备份').toEqual([...bk].sort());
});

test('D3 删除会话的确认框:原文不变,另起一行写明备份一并删除、删了找不回', async ({ page }) => {
  const c = STATIC.u1;
  await openApp(page);
  await openWorkspaceGroup(page, c);
  const row = sessionRows(page).filter({ hasText: c.marker }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.hover();
  const quickDel = row.locator('[data-testid="session-quick-delete-btn"]').first();
  if (await quickDel.isVisible().catch(() => false)) {
    await quickDel.click();
  } else {
    await row.locator('xpath=..').getByTestId('session-actions-btn').click();
    await page.getByTestId('session-actions-delete').click();
  }
  await expect(confirmHost(page), '点「删除会话」后应出现确认框').toHaveCount(1, { timeout: 5_000 });
  const text = await confirmHost(page).innerText();
  expect(text, '原有文字不变').toContain('删除该会话的本地历史记录');
  expect(text.split('\n').map((l) => l.trim()), '追加的一行(单独成行)').toContain('该会话的会话记录备份(.histbak 等)也会一并删除,删了找不回。');
  await page.keyboard.press('Escape');
  await expect(confirmHost(page), 'Esc 取消后确认框消失').toHaveCount(0, { timeout: 5_000 });
  expect(exists(c.file), '取消后会话记录还在').toBe(true);
});
