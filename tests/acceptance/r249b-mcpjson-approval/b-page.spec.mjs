// 行为清单 20–23:页面上的提示行与 MCP 面板的批准按钮。用例标题的 T 编号 = 接口文件第 4 节编号。
// 操作只通过页面上的文字与按钮;夹具(工作区、会话记录、信任)走已有接口与磁盘。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { makeEnv, sleep } from './helpers/env.mjs';
import {
  boot, addProjects, openSessionBySearch, openToolsTab, pageText, compact, hintPending, HINT_UNPARSABLE,
  setPanes, focusPane, paneText, serverRow, rowBtn,
} from './helpers/ui.mjs';

let env = null;
test.afterEach(async () => { if (env) { await env.stop(); env = null; } });
const markOf = (t) => `R249B${t}${crypto.randomBytes(3).toString('hex')}`;
const HINT_KEY = '服务器未经批准';

/** 全新环境 + 一个已信任、已有一条会话记录的 git 工作区(a、b 都是 pending)。 */
async function setup(label, wsOpts = {}) {
  env = makeEnv(label); env.warmUp();
  const w = env.ws('w', wsOpts);
  const mark = markOf(label);
  env.seedSession(w.dir, mark);
  await env.start(); await env.trust(w.dir);
  await addProjects(env, w.dir);
  return { w, mark };
}

test('T20 打开 W 里的会话(a、b 都未批准):输入框上方出现「有 2 个 MCP 服务器未经批准」提示行', async ({ page }) => {
  const { mark } = await setup('t20');
  await boot(page);
  await openSessionBySearch(page, mark);
  await expect.poll(() => pageText(page), { timeout: 30_000, message: '应出现 2 个未批准的提示行' }).toContain(compact(hintPending(2)));
});

test('T21 MCP 面板:a 点「批准」变「已批准」且提示行变为 1 个;b 点「拒绝」变「已拒绝」且提示行消失;全程不刷新页面', async ({ page }) => {
  const { mark } = await setup('t21');
  await boot(page);
  await openSessionBySearch(page, mark);
  await openToolsTab(page, 'MCP 服务器');
  await expect(serverRow(page, 'a'), 'a 行应显示「未批准」').toContainText('未批准', { timeout: 30_000 });
  await expect(serverRow(page, 'b'), 'b 行应显示「未批准」').toContainText('未批准');
  await expect.poll(() => pageText(page), { timeout: 15_000, message: '先决条件:提示行应为 2 个' }).toContain(compact(hintPending(2)));
  await page.evaluate(() => { window.__r249bNoReload = 1; });
  await rowBtn(page, 'a', '批准').click();
  await expect(serverRow(page, 'a'), 'a 行应变为「已批准」').toContainText('已批准', { timeout: 15_000 });
  await expect(serverRow(page, 'a')).not.toContainText('未批准');
  await expect.poll(() => pageText(page), { timeout: 15_000, message: '提示行应变为 1 个' }).toContain(compact(hintPending(1)));
  expect(await pageText(page), '提示行不应再写 2 个').not.toContain(compact(hintPending(2)));
  await rowBtn(page, 'b', '拒绝').click();
  await expect(serverRow(page, 'b'), 'b 行应变为「已拒绝」').toContainText('已拒绝', { timeout: 15_000 });
  await expect.poll(async () => (await pageText(page)).includes(HINT_KEY), { timeout: 15_000, message: '提示行应消失' }).toBe(false);
  expect(await page.evaluate(() => window.__r249bNoReload), '页面不应被刷新').toBe(1);
});

test('T22 .mcp.json 解析不了的工作区:打开其中的会话,提示行含「无法解析」', async ({ page }) => {
  env = makeEnv('t22'); env.warmUp();
  const w = env.ws('bad', { servers: [] });
  fs.writeFileSync(path.join(w.dir, '.mcp.json'), `{"mcpServers":{"bad1":${JSON.stringify(env.srv('bad1'))},}}`);
  const mark = markOf('t22');
  env.seedSession(w.dir, mark);
  await env.start(); await env.trust(w.dir);
  await addProjects(env, w.dir);
  await boot(page);
  await openSessionBySearch(page, mark);
  await expect.poll(() => pageText(page), { timeout: 30_000, message: '应出现「无法解析」提示行' }).toContain(compact(HINT_UNPARSABLE));
});

test('T23 分屏两格:只有 W 那一格出现提示行,没有 .mcp.json 的工作区那一格没有', async ({ page }) => {
  env = makeEnv('t23'); env.warmUp();
  const w = env.ws('w');
  const plain = env.ws('plain', { servers: [] });
  const markW = markOf('t23w'); const markP = markOf('t23p');
  env.seedSession(w.dir, markW); env.seedSession(plain.dir, markP);
  await env.start(); await env.trust(w.dir); await env.trust(plain.dir);
  await addProjects(env, w.dir, plain.dir);
  await boot(page);
  await setPanes(page, 2);
  await focusPane(page, 0); await openSessionBySearch(page, markW);
  await focusPane(page, 1); await openSessionBySearch(page, markP);
  await expect.poll(() => paneText(page, 0), { timeout: 30_000, message: '第 1 格应显示 W 的会话' }).toContain(markW);
  await expect.poll(() => paneText(page, 1), { timeout: 30_000, message: '第 2 格应显示另一个工作区的会话' }).toContain(markP);
  await expect.poll(() => paneText(page, 0), { timeout: 30_000, message: 'W 那一格应出现提示行' }).toContain(compact(hintPending(2)));
  await sleep(1500);
  expect(await paneText(page, 1), '没有 .mcp.json 的那一格不应出现提示行').not.toContain(HINT_KEY);
  expect(await paneText(page, 1)).not.toContain('无法解析');
});
