// 页面流程:会话行 ⋯ 菜单 →「删除会话」→ 确认框(三行逐字)→ 取消 / 删除。
// 只用 data-testid / data-cgui / 文案做锚点。等倒计时(5 秒)结束、DELETE 返回之后再检查列表与磁盘(接口约定 3.3 第 5 条)。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  addProject, makeBase, cleanup, uniqueTag, nameOf, seedPageSession, seedAttachDir, qLabel, exists, snapshot,
} from './helpers/env.mjs';

test.describe.configure({ timeout: 180_000 });

const sessionRows = (page) => page.locator('[data-cgui="session-row"]');
const confirmHost = (page) => page.locator('[data-cgui-confirm]');

async function openApp(page) {
  await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ } });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 60_000 });
}
async function openWorkspace(page, wsName) {
  const pr = page.locator('[data-cgui="project-row"]').filter({ hasText: wsName }).first();
  await expect(pr, `侧栏里应有工作区 ${wsName}`).toBeVisible({ timeout: 30_000 });
  if ((await pr.getAttribute('aria-expanded')) !== 'true') await pr.click();
}
async function clickDeleteOn(page, mark) {
  const row = sessionRows(page).filter({ hasText: mark }).first();
  await expect(row, `侧栏里应有含 ${mark} 的会话行`).toBeVisible({ timeout: 20_000 });
  await row.hover();
  const quickDel = row.locator('[data-testid="session-quick-delete-btn"]').first();
  if (await quickDel.isVisible().catch(() => false)) {
    await quickDel.click();
  } else {
    await row.locator('xpath=..').getByTestId('session-actions-btn').click();
    await page.getByTestId('session-actions-delete').click();
  }
  await expect(confirmHost(page), '点「删除会话」后应出现确认框').toHaveCount(1, { timeout: 5_000 });
}
/** 建工作区目录(登记进应用)+ 两条会话(各带附属目录),返回夹具。 */
async function setup() {
  const tag = uniqueTag();
  const base = makeBase(tag);
  const wsName = `r220-ws-${tag}`;
  const P = path.join(base, wsName);
  fs.mkdirSync(P);
  const hash = nameOf(P);
  const add = await addProject(P);
  expect(add.status, `添加工作区应 200(${add.text.slice(0, 200)})`).toBe(200);
  const a = seedPageSession(hash, P, `${tag}a`);
  const b = seedPageSession(hash, P, `${tag}b`);
  const attachA = seedAttachDir(a.dir, a.sid);
  const attachB = seedAttachDir(b.dir, b.sid);
  return { tag, base, wsName, hash, a, b, attachA, attachB, markA: qLabel(`${tag}a`), markB: qLabel(`${tag}b`) };
}

test('P1 确认框正文逐字三行(第 3 行是新增的子代理/工具输出提示),点「取消」不发 DELETE、列表与磁盘都不变', async ({ page }) => {
  const s = await setup();
  try {
    const deletes = [];
    page.on('request', (r) => { if (r.method() === 'DELETE') deletes.push(r.url()); });
    await openApp(page);
    await openWorkspace(page, s.wsName);
    await clickDeleteOn(page, s.markA);
    const lines = (await confirmHost(page).innerText()).split('\n').map((l) => l.trim()).filter(Boolean);
    const want = [
      '删除该会话的本地历史记录？操作不可恢复。',
      '该会话的会话记录备份(.histbak 等)也会一并删除,删了找不回。',
      '子代理的对话记录和另存的工具输出也会一并删除。',
    ];
    const idx = want.map((w) => lines.indexOf(w));
    expect.soft(idx.every((i) => i >= 0), `三行都应单独成行;确认框实际各行:${JSON.stringify(lines)}`).toBe(true);
    if (idx.every((i) => i >= 0)) expect.soft(idx, '三行按此顺序依次出现').toEqual([...idx].sort((x, y) => x - y));
    expect(await confirmHost(page).getByRole('button', { name: '删除', exact: true }).count(), '确认按钮文案「删除」').toBe(1);

    await confirmHost(page).getByRole('button', { name: '取消', exact: true }).click();
    await expect(confirmHost(page), '点取消后确认框消失').toHaveCount(0, { timeout: 5_000 });
    await page.waitForTimeout(7_000); // 超过 5 秒倒计时,确认确实没有悄悄发出删除
    expect(deletes, '取消后不应发出任何 DELETE 请求').toEqual([]);
    await expect(sessionRows(page).filter({ hasText: s.markA }), '取消后会话仍在列表里').toHaveCount(1);
    expect(exists(s.a.file), '取消后会话记录还在').toBe(true);
    expect(snapshot(s.attachA).length, '取消后附属目录还在(3 个文件 + 若干目录)').toBeGreaterThan(3);
  } finally { cleanup({ base: s.base, hashes: [s.hash] }); }
});

test('P3 点「删除」并等倒计时结束:DELETE 返回 200,会话从列表消失,磁盘上记录与附属目录都没了;同工作区另一条会话不受影响', async ({ page }) => {
  const s = await setup();
  try {
    await openApp(page);
    await openWorkspace(page, s.wsName);
    await clickDeleteOn(page, s.markA);
    const snapB = snapshot(s.attachB);
    const respP = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().includes(`/api/sessions/${s.a.sid}`), { timeout: 60_000 });
    await confirmHost(page).getByRole('button', { name: '删除', exact: true }).click();
    const resp = await respP;
    expect(resp.status(), 'DELETE 应返回 200').toBe(200);
    expect(await resp.json(), '响应体').toEqual({ deleted: true });
    await expect(sessionRows(page).filter({ hasText: s.markA }), 'DELETE 返回后会话不再出现在列表里').toHaveCount(0, { timeout: 20_000 });
    expect(exists(s.a.file), '磁盘上会话记录已删').toBe(false);
    expect(exists(s.attachA), '磁盘上附属目录已删').toBe(false);
    await expect(sessionRows(page).filter({ hasText: s.markB }), '另一条会话仍在列表里').toHaveCount(1);
    expect(exists(s.b.file), '另一条会话的记录还在').toBe(true);
    expect(snapshot(s.attachB), '另一条会话的附属目录原样').toEqual(snapB);
  } finally { cleanup({ base: s.base, hashes: [s.hash] }); }
});
