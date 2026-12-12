// 行为 7 / 8:子代理列表(API + 页面)。
import { test, expect } from '@playwright/test';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOME, mkWorkspace, getAgents, put, md, uniq, fakeHistory } from './helpers/lib.mjs';
import { boot, openDockPanel, openSessionBySearch, rowInfo, hasBtn, bodyText } from './helpers/ui.mjs';

test('T07 子代理列表:四类来源、frontmatter 的 name 决定名字、只有个人的可编辑;页面只有个人显示编辑 / 删除', async ({ page }) => {
  const ws = mkWorkspace('t07');
  const id = uniq('f');
  const fileName = `file-${id}`; const fmName = `fm-named-${id}`;
  put(path.join(HOME, '.claude', 'agents', `${fileName}.md`), md({ name: fmName, description: 'R229 name differs from file' }, 'You are differently named.'));
  const r = await getAgents({ cwd: ws });
  expect.soft(r.status).toBe(200);
  const agents = r.body.agents || [];
  const src = new Set(agents.map((a) => a.source));
  for (const s of ['other', 'user', 'project', 'plugin']) expect.soft(src.has(s), `应有 source=${s} 的条目(实得 ${JSON.stringify([...src])})`).toBe(true);
  const fm = agents.find((a) => a.name === fmName);
  expect.soft(fm && fm.source, 'frontmatter name 与文件名不同的个人子代理:按 frontmatter 的 name 取名且 source=user').toBe('user');
  expect.soft(agents.some((a) => a.name === fileName), '不应再用文件名当名字').toBe(false);
  for (const a of agents) expect.soft(a.editable, `${a.name}(${a.source})的 editable`).toBe(a.source === 'user');
  const all = agents.map((a) => a.name);
  const pick = (s) => agents.find((a) => a.source === s);
  const mark = `R229H${id}`; fakeHistory(ws, mark);
  const pageResp = page.waitForResponse((x) => /\/api\/agents(\?|$)/.test(x.url().replace(/^https?:\/\/[^/]+/, '')), { timeout: 40_000 }).catch(() => null);
  await boot(page);
  await openSessionBySearch(page, mark);
  await openDockPanel(page, '自定义 Agent');
  const got = await pageResp;
  expect.soft(got, '页面应请求 /api/agents').toBeTruthy();
  const rows = {};
  for (const s of ['other', 'user', 'project', 'plugin']) { const a = pick(s); if (a) rows[s] = await rowInfo(page, a.name, all); }
  expect.soft(Object.keys(rows).length, '页面应能对到四类来源的行').toBe(4);
  const label = { other: '内置或其他', user: '个人', project: '工作区', plugin: '插件' };
  for (const s of Object.keys(rows)) {
    expect.soft(rows[s].found, `页面应列出 ${s} 来源的 ${pick(s).name}`).toBe(true);
    expect.soft(rows[s].text, `${s} 的行应显示来源标签「${label[s]}」`).toContain(label[s]);
    const editable = s === 'user';
    expect.soft(hasBtn(rows[s], /编辑/), `${s} 的行${editable ? '应' : '不应'}有编辑入口`).toBe(editable);
    expect.soft(hasBtn(rows[s], /删除/), `${s} 的行${editable ? '应' : '不应'}有删除入口`).toBe(editable);
  }
});

test('T08 个人子代理缺 description、命令行不加载:列表里仍有且 loaded=false,页面显示「命令行未加载」且点它能打开编辑区', async ({ page }) => {
  const ws = mkWorkspace('t08');
  const id = uniq('b');
  const name = `broken-${id}`;
  put(path.join(HOME, '.claude', 'agents', `${name}.md`), `---\nname: ${name}\n---\n\nBROKEN-BODY-${id}\n`);
  // 前置:真命令行确认它确实没被加载(夹具有效性)
  const cli = spawnSync(process.env.R229_CLAUDE_REAL, ['agents'], { cwd: ws, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, HOME, USERPROFILE: HOME, DISABLE_AUTOUPDATER: '1' } });
  expect(`${cli.stdout}${cli.stderr}`, '前置:真命令行 `claude agents` 不应加载缺 description 的子代理(夹具无效就换写坏方式)').not.toContain(name);
  const r = await getAgents({ cwd: ws });
  expect.soft(r.status).toBe(200);
  const a = (r.body.agents || []).find((x) => x.name === name);
  expect.soft(!!a, '列表里仍应有这一条').toBe(true);
  expect.soft(a && a.loaded, 'loaded 应为 false').toBe(false);
  expect.soft(a && a.source).toBe('user');
  await boot(page);
  await openDockPanel(page, '自定义 Agent');
  const info = await rowInfo(page, name, (r.body.agents || []).map((x) => x.name));
  expect.soft(info.found, '页面应列出这一条').toBe(true);
  expect.soft(info.text, '这一行应显示「命令行未加载」').toContain('命令行未加载');
  await expect(page.getByText('命令行未加载').first(), '页面应有可点的「命令行未加载」').toBeVisible({ timeout: 10_000 });
  await page.getByText('命令行未加载').first().click();
  const probe = () => page.evaluate((mark) => [...document.querySelectorAll('textarea,input')].filter((e) => e.getClientRects().length).some((e) => (e.value || '').includes(mark)), `BROKEN-BODY-${id}`);
  await expect.poll(probe, { message: '点「命令行未加载」后应打开编辑区(可见输入框里含该子代理的正文)', timeout: 10_000 }).toBe(true);
  void bodyText;
});
