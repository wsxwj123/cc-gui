// r212 设置 →「存储清理」:删除前写明其中有几份 .jsonl.bak。每个用例开头 wipeBackups() 再造自己的夹具(目录 r212-dyn-*),用例互不依赖。
// 只通过 HTTP 接口(GET /api/history-backups)与页面(data-testid 锚点 + 文案)观测;磁盘只用来核对「删了什么、没删什么」。
// 文案逐字取自接口文件第一节:标签「含 .jsonl.bak」;确认框第三行「其中 N 份是 .jsonl.bak(旧版本留下的,也可能是手动做的备份),会一并删除。」
import { test, expect } from '@playwright/test';
import { wipeBackups, dynDir, putFile, putSession, hb, bakPlain, sidOf, tok, exists, backupNamesOf, listBackups } from './helpers/common.mjs';
import { openApp, openStorageSection, tid, confirmHost, confirmButtons } from '../r209-histbak-retention/helpers/ui.mjs';

const H = 3_600_000;
const base = () => Math.floor(Date.now() / 1000) * 1000;
const put = (dir, name, size, mtimeMs) => putFile(dir, name, { size, mtimeMs });
const ROW = '[data-testid="histbak-row"]';
const rowOf = (page, sid) => page.locator(`${ROW}[data-session-id="${sid}"]`);
const LINE2 = '直接删除,不进废纸篓,删了找不回;不影响会话记录本身。';
const noticeLine = (n) => `其中 ${n} 份是 .jsonl.bak(旧版本留下的,也可能是手动做的备份),会一并删除。`;
const [A, B, C] = [61, 62, 63].map(sidOf);

/** 夹具一(有 .jsonl.bak):A = 2 份新备份 + 1 份 .jsonl.bak(共 2048 B);B = 1 份新备份 + 1 份 .jsonl.bak(共 2048 B);C = 1 份新备份(512 B)。 */
function seedWithPlainBak() {
  wipeBackups();
  const b = base(); const d = dynDir('n1');
  for (const s of [A, B, C]) putSession(d, s);
  put(d, hb(A, b - 3 * H, tok('a')), 1024, b); put(d, hb(A, b - 2 * H, tok('b')), 512, b); put(d, bakPlain(A), 512, b - 10 * H);
  put(d, hb(B, b - 4 * H, tok('a')), 1024, b); put(d, bakPlain(B), 1024, b - 10 * H);
  put(d, hb(C, b - H, tok('a')), 512, b);
  return d;
}
/** 夹具二(没有 .jsonl.bak):A = 2 份新备份(1536 B);B = 1 份新备份(512 B)。 */
function seedWithoutPlainBak() {
  wipeBackups();
  const b = base(); const d = dynDir('n2');
  for (const s of [A, B]) putSession(d, s);
  put(d, hb(A, b - 3 * H, tok('a')), 1024, b); put(d, hb(A, b - 2 * H, tok('b')), 512, b);
  put(d, hb(B, b - H, tok('a')), 512, b);
  return d;
}
/** 确认框正文各行:去掉各按钮上的文字。 */
async function dialogLines(page) {
  const host = confirmHost(page);
  await expect(host).toHaveCount(1);
  const buttonTexts = new Set((await host.getByRole('button').allInnerTexts()).map((t) => t.trim()));
  return (await host.innerText()).split('\n').map((l) => l.trim()).filter((l) => l && !buttonTexts.has(l));
}
const trackDeletes = (page) => {
  const deletes = [];
  page.on('request', (r) => { if (r.method() === 'DELETE' && r.url().includes('/api/history-backups')) deletes.push(new URL(r.url()).pathname); });
  return deletes;
};

test('B1 列表接口:每个会话带 plainBakCount(A、B 为 1,C 为 0,A 的 count 含它为 3),顶层 plainBakCount 为合计 2', async () => {
  seedWithPlainBak();
  const res = await listBackups();
  expect(res.status, res.text.slice(0, 300)).toBe(200);
  expect(res.json.ok).toBe(true);
  const by = (sid) => res.json.sessions.find((s) => s.sessionId === sid);
  expect(res.json.sessions.length, '列出 A、B、C 三个会话').toBe(3);
  expect(by(A).plainBakCount, '会话 A 的 plainBakCount').toBe(1);
  expect(by(B).plainBakCount, '会话 B 的 plainBakCount').toBe(1);
  expect(by(C).plainBakCount, '会话 C 的 plainBakCount').toBe(0);
  expect(by(A).count, 'A 的 count 已含 .jsonl.bak:2 份新备份 + 1 份').toBe(3);
  expect(res.json.plainBakCount, '顶层 plainBakCount = 各会话之和').toBe(2);
  expect(res.json.totalCount, '总份数口径不变').toBe(6);
});

test('B2 行标签:A、B 两行显示「含 .jsonl.bak」且与标题同一行,C 行没有;各行份数与大小格式不变', async ({ page }) => {
  seedWithPlainBak();
  await openApp(page);
  await openStorageSection(page);
  await expect(rowOf(page, A)).toBeVisible();
  for (const sid of [A, B]) {
    const tag = rowOf(page, sid).getByTestId('histbak-plain-bak');
    await expect(tag, `会话 ${sid.slice(-2)} 行应有标签`).toHaveText('含 .jsonl.bak');
    const tagBox = await tag.boundingBox(); const titleBox = await rowOf(page, sid).getByTestId('histbak-title').boundingBox();
    expect(tagBox.y < titleBox.y + titleBox.height && tagBox.y + tagBox.height > titleBox.y, '标签与标题在同一行(纵向范围有重叠)').toBe(true);
  }
  await expect(rowOf(page, C).getByTestId('histbak-plain-bak'), 'C 行没有标签').toHaveCount(0);
  await expect(page.getByTestId('histbak-plain-bak'), '整页只有 A、B 两个标签').toHaveCount(2);
  await expect(rowOf(page, A).getByTestId('histbak-size')).toHaveText('3 份 · 2.0 KB');
  await expect(rowOf(page, B).getByTestId('histbak-size')).toHaveText('2 份 · 2.0 KB');
  await expect(rowOf(page, C).getByTestId('histbak-size')).toHaveText('1 份 · 512 B');
});

test('B3 按会话删除 A:确认框多一行「其中 1 份是 .jsonl.bak…」;取消一份不删;确认后 A 的 3 份(含 .jsonl.bak)全删,B、C 不动', async ({ page }) => {
  const d = seedWithPlainBak();
  const deletes = trackDeletes(page);
  await openApp(page);
  await openStorageSection(page);
  await expect(rowOf(page, A)).toBeVisible();
  await rowOf(page, A).getByTestId('histbak-delete-one').click();
  expect(await dialogLines(page), '确认框:原来两行 + 第三行').toEqual(['删除这个会话的 3 份备份(共 2.0 KB)？', LINE2, noticeLine(1)]);
  await confirmButtons(page).cancel.click();
  await expect(confirmHost(page)).toHaveCount(0);
  expect(deletes, '点取消不发任何删除请求').toEqual([]);
  expect(backupNamesOf(d, A).length, '取消后 A 的备份一份不少').toBe(3);
  await rowOf(page, A).getByTestId('histbak-delete-one').click();
  await confirmButtons(page).confirm.click();
  await expect(rowOf(page, A)).toHaveCount(0);
  expect(backupNamesOf(d, A), 'A 的 3 份备份(含 .jsonl.bak)全部删除').toEqual([]);
  expect(backupNamesOf(d, B).length, 'B 的备份不动(新备份 + .jsonl.bak)').toBe(2);
  expect(backupNamesOf(d, C).length, 'C 的备份不动').toBe(1);
  expect(exists(`${d}/${A}.jsonl`), '会话记录本身还在').toBe(true);
});

test('B4 全部清理:确认框多一行「其中 2 份是 .jsonl.bak…」;确认后列出的备份全部删除', async ({ page }) => {
  const d = seedWithPlainBak();
  const deletes = trackDeletes(page);
  await openApp(page);
  await openStorageSection(page);
  await expect(rowOf(page, A)).toBeVisible();
  await tid(page, 'histbak-delete-all').click();
  expect(await dialogLines(page), '确认框:原来两行 + 第三行(合计 2 份)').toEqual(['删除全部 6 份会话记录备份(共 4.5 KB)？', LINE2, noticeLine(2)]);
  await confirmButtons(page).cancel.click();
  await expect(confirmHost(page)).toHaveCount(0);
  expect(deletes, '点取消不发任何删除请求').toEqual([]);
  expect(backupNamesOf(d, A).length + backupNamesOf(d, B).length + backupNamesOf(d, C).length, '取消后 6 份一份不少').toBe(6);
  await tid(page, 'histbak-delete-all').click();
  await confirmButtons(page).confirm.click();
  await expect(tid(page, 'histbak-empty')).toHaveText('没有会话记录备份');
  expect(deletes).toEqual(['/api/history-backups/all']);
  for (const s of [A, B, C]) expect(backupNamesOf(d, s), `会话 ${s.slice(-2)} 的备份全部删除`).toEqual([]);
  const after = await listBackups();
  expect(after.json.sessions, '列表里已没有任何会话行').toEqual([]);
  expect(after.json.totalCount).toBe(0);
});

test('B5 回归:没有 .jsonl.bak 时没有行标签,按会话删除与全部清理的确认框都只有原来两行', async ({ page }) => {
  const d = seedWithoutPlainBak();
  await openApp(page);
  await openStorageSection(page);
  await expect(rowOf(page, A)).toBeVisible();
  await expect(rowOf(page, B)).toBeVisible();
  await expect(page.getByTestId('histbak-plain-bak'), '整页没有「含 .jsonl.bak」标签').toHaveCount(0);
  await rowOf(page, A).getByTestId('histbak-delete-one').click();
  expect(await dialogLines(page), '按会话删除:只有原来两行').toEqual(['删除这个会话的 2 份备份(共 1.5 KB)？', LINE2]);
  await confirmButtons(page).cancel.click();
  await expect(confirmHost(page)).toHaveCount(0);
  await tid(page, 'histbak-delete-all').click();
  expect(await dialogLines(page), '全部清理:只有原来两行').toEqual(['删除全部 3 份会话记录备份(共 2.0 KB)？', LINE2]);
  await confirmButtons(page).cancel.click();
  await expect(confirmHost(page)).toHaveCount(0);
  expect(backupNamesOf(d, A).length + backupNamesOf(d, B).length, '只看确认框、一律取消:3 份备份都还在').toBe(3);
});
