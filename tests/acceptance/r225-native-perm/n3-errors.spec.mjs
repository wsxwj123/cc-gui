// r225 错误契约两行:前端断开后删除确认卡重新出现;删除确认卡收到不带 userConfirmed 的应答返回 409。
import { test, expect } from '@playwright/test';
import { scene, startTurn, awaitResults, expectAnyCard, rememberOptions, allowCurrent, waitCard, currentCard, pendingItems, respondRaw, useCleanup, sleep } from './helpers/kit.mjs';
import { openSession } from './helpers/ui.mjs';

useCleanup();
const bash = (command) => ({ name: 'Bash', input: { command, description: 'r225' } });

test('E1 接受编辑_删除确认卡等待中刷新页面_卡重新出现无始终允许_点允许后文件被删', async ({ page }) => {
  const w = await scene(page, 'e1', { mode: 'acceptEdits', files: { 'victim.txt': 'bye' } });
  await startTurn(page, [bash('rm victim.txt')]);
  await expectAnyCard(page, '刷新前的 rm 卡');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 40_000 });
  let k = await waitCard(page, 12_000);
  if (!k) { await openSession(page, w).catch(() => {}); k = await waitCard(page, 30_000); }
  expect(k === 'normal' || k === 'outside', `刷新页面后卡应重新出现,实际:${k === null ? '没有任何卡' : k}`).toBe(true);
  const { loc } = await currentCard(page);
  const opts = await rememberOptions(loc);
  expect(opts.some((o) => o.includes('始终允许')) || (await loc.innerText()).includes('始终允许'), '重新出现的卡上仍不应有「始终允许」').toBe(false);
  expect(w.exists('victim.txt'), '点允许之前文件应仍在').toBe(true);
  await allowCurrent(page);
  await awaitResults(page, w.t0, 1);
  expect(w.exists('victim.txt'), '点「允许」后文件应被删除').toBe(false);
});

test('E2 接受编辑_删除确认卡收到不带userConfirmed的应答_回409卡保留文件仍在_界面点允许后删除', async ({ page }) => {
  const w = await scene(page, 'e2', { mode: 'acceptEdits', files: { 'victim.txt': 'bye' } });
  await startTurn(page, [bash('rm victim.txt')]);
  await expectAnyCard(page, 'rm 卡');
  const item = (await pendingItems()).find((i) => i.toolName === 'Bash' && String(i.toolInput && i.toolInput.command).includes('rm victim.txt'));
  expect(item, '待处理列表里应有这条 rm 调用').toBeTruthy();
  const r = await respondRaw(item, { decision: 'allow' });
  expect(r.status, `不带 userConfirmed 的 allow 应答应回 409(应答原文:${r.text.slice(0, 200)})`).toBe(409);
  await sleep(1500);
  expect(w.exists('victim.txt'), '409 之后文件应仍在').toBe(true);
  const kindAfter = (await currentCard(page)).kind;
  expect(kindAfter === 'normal' || kindAfter === 'outside', `409 之后卡应保留,实际:${kindAfter}`).toBe(true);
  expect((await pendingItems()).some((i) => i.id === item.id), '409 之后待处理项应保留').toBe(true);
  await allowCurrent(page);
  await awaitResults(page, w.t0, 1);
  expect(w.exists('victim.txt'), '之后在界面点「允许」,文件应被删除').toBe(false);
});
