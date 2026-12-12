// 行为 7 / 8:子代理列表(API + 页面)。
import { test, expect } from '@playwright/test';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOME, mkWorkspace, getAgents, put, md, uniq, fakeHistory } from './helpers/lib.mjs';
import { boot, openDockPanel, openSessionBySearch, rowInfo, hasBtn, bodyText } from './helpers/ui.mjs';

/** 前置检查用:真命令行实际加载了哪些子代理(`claude agents` 管的是后台会话,不列子代理,改走 stream-json 的 initialize 取 agents)。 */
function cliLoadedAgents(ws) {
  const req = JSON.stringify({ type: 'control_request', request_id: 'r229-init', request: { subtype: 'initialize' } });
  const cli = spawnSync(process.env.R229_CLAUDE_REAL, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--settings', JSON.stringify({ disableAllHooks: true })], { cwd: ws, input: `${req}\n`, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, HOME, USERPROFILE: HOME, DISABLE_AUTOUPDATER: '1' } });
  for (const l of String(cli.stdout || '').split('\n')) {
    let d; try { d = JSON.parse(l); } catch { continue; }
    const ag = d && d.type === 'control_response' && d.response && d.response.response && d.response.response.agents;
    if (Array.isArray(ag)) return ag.map((a) => a.name);
  }
  return null;
}

test('T07 子代理列表:四类来源、frontmatter 的 name 决定名字、只有个人的可编辑;页面只有个人显示编辑 / 删除', async ({ page }) => {
  const ws = mkWorkspace('t07');
  const id = uniq('f');
  const fileName = `file-${id}`; const fmName = `fm-named-${id}`;
  put(path.join(HOME, '.claude', 'agents', `${fileName}.md`), md({ name: fmName, description: 'R229 name differs from file' }, 'You are differently named.'));
  // 子目录里的个人子代理:只能查看,不可编辑(接口文件第二节 editable 说明)
  const subName = `nested-named-${id}`;
  put(path.join(HOME, '.claude', 'agents', `sub-${id}`, `nested-file-${id}.md`), md({ name: subName, description: 'R229 agent in a subdirectory' }, 'You live in a subdirectory.'));
  // 前置:真命令行确认子目录里写法正确的子代理是否被加载(决定下面断言严格还是宽松)
  const cliNames7 = cliLoadedAgents(ws);
  expect(cliNames7 && cliNames7.includes(fmName), '前置:真命令行应能取到子代理清单,并含个人目录里写法正确的子代理(夹具有效性)').toBe(true);
  const subLoaded = cliNames7.includes(subName);
  test.info().annotations.push({ type: 'cli-loads-subdir-agent', description: String(subLoaded) });
  const r = await getAgents({ cwd: ws });
  expect.soft(r.status).toBe(200);
  const agents = r.body.agents || [];
  const sub = agents.find((a) => a.name === subName);
  if (subLoaded) {
    expect.soft(!!sub, `真命令行加载了子目录里的子代理 ${subName},列表里应有这一条`).toBe(true);
    expect.soft(sub && sub.source, '子目录子代理的 source').toBe('user');
    expect.soft(sub && sub.editable, '子目录子代理只能查看:editable 应为 false').toBe(false);
  } else {
    expect.soft(!sub || sub.editable !== true, '真命令行不加载子目录子代理:列表里如果有这一条,editable 不是 true').toBe(true);
  }
  const src = new Set(agents.map((a) => a.source));
  for (const s of ['other', 'user', 'project', 'plugin']) expect.soft(src.has(s), `应有 source=${s} 的条目(实得 ${JSON.stringify([...src])})`).toBe(true);
  const fm = agents.find((a) => a.name === fmName);
  expect.soft(fm && fm.source, 'frontmatter name 与文件名不同的个人子代理:按 frontmatter 的 name 取名且 source=user').toBe('user');
  expect.soft(agents.some((a) => a.name === fileName), '不应再用文件名当名字').toBe(false);
  for (const a of agents) { if (a.name === subName) continue; expect.soft(a.editable, `${a.name}(${a.source})的 editable`).toBe(a.source === 'user'); }
  const all = agents.map((a) => a.name);
  const pick = (s) => agents.find((a) => a.source === s && a.name !== subName);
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
  if (sub && subLoaded) {
    await expect.poll(async () => (await rowInfo(page, subName, all)).found, { message: `页面应列出子目录子代理 ${subName}`, timeout: 10_000 }).toBe(true);
    const subRow = await rowInfo(page, subName, all);
    expect.soft(hasBtn(subRow, /编辑/), '子目录子代理的行不应有编辑入口').toBe(false);
    expect.soft(hasBtn(subRow, /删除/), '子目录子代理的行不应有删除入口').toBe(false);
  }
});

test('T08 个人子代理缺 description、命令行不加载:列表里仍有且 loaded=false,页面显示「命令行未加载」且点它能打开编辑区', async ({ page }) => {
  const ws = mkWorkspace('t08');
  const id = uniq('b');
  const name = `broken-${id}`;
  put(path.join(HOME, '.claude', 'agents', `${name}.md`), `---\nname: ${name}\n---\n\nBROKEN-BODY-${id}\n`);
  // 前置:真命令行确认它确实没被加载(夹具有效性)
  const cliNames8 = cliLoadedAgents(ws);
  expect(cliNames8 && cliNames8.length > 0, '前置:真命令行应能取到子代理清单(非空)').toBe(true);
  expect(cliNames8, '前置:真命令行不应加载缺 description 的子代理(夹具无效就换写坏方式)').not.toContain(name);
  const r = await getAgents({ cwd: ws });
  expect.soft(r.status).toBe(200);
  const a = (r.body.agents || []).find((x) => x.name === name);
  expect.soft(!!a, '列表里仍应有这一条').toBe(true);
  expect.soft(a && a.loaded, 'loaded 应为 false').toBe(false);
  expect.soft(a && a.source).toBe('user');
  await boot(page);
  await openDockPanel(page, '自定义 Agent');
  const others = (r.body.agents || []).map((x) => x.name);
  // 打开面板后页面才去取 /api/agents:轮询到这一行出现再取行内容,不抢在列表返回之前
  await expect.poll(async () => (await rowInfo(page, name, others)).found, { message: '页面应列出这一条(等页面对 /api/agents 的请求返回)', timeout: 30_000 }).toBe(true);
  const info = await rowInfo(page, name, others);
  expect.soft(info.found, '页面应列出这一条').toBe(true);
  expect.soft(info.text, '这一行应显示「命令行未加载」').toContain('命令行未加载');
  await expect(page.getByText('命令行未加载').first(), '页面应有可点的「命令行未加载」').toBeVisible({ timeout: 10_000 });
  await page.getByText('命令行未加载').first().click();
  const probe = () => page.evaluate((mark) => [...document.querySelectorAll('textarea,input')].filter((e) => e.getClientRects().length).some((e) => (e.value || '').includes(mark)), `BROKEN-BODY-${id}`);
  await expect.poll(probe, { message: '点「命令行未加载」后应打开编辑区(可见输入框里含该子代理的正文)', timeout: 10_000 }).toBe(true);
  void bodyText;
});
