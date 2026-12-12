// 行为 9 / 10 / 11(无会话部分):MCP 工具清单。
import { test, expect } from '@playwright/test';
import { MCP_LOG, mkWorkspace, getTools, http, lines, sleep, fakeHistory, uniq } from './helpers/lib.mjs';
import { boot, openToolsTab, openSessionBySearch, rowInfo, hasBtn, bodyText } from './helpers/ui.mjs';

const started = (ls) => ls.map((l) => /\s(\S+)\s+pid=\d+\s+started$/.exec(l)).filter(Boolean).map((m) => m[1]);
const flag = (tools, name, k) => { const t = (tools || []).find((x) => x.name === name); return t ? t[k] : undefined; };

test('T09a 无会话查个人 http 与工作区 stdio 夹具服务器:connected、origin=probe、工具名与只读 / 破坏性标记', async () => {
  const ws = mkWorkspace('t09a', { approveMcp: true });
  for (const [server, ping, wipe, echo] of [['r229-http', 'http_ping', 'http_wipe', 'http_echo'], ['r229-proj-stdio', 'pstdio_ping', 'pstdio_wipe', 'pstdio_echo']]) {
    const r = await getTools(server, { cwd: ws });
    expect.soft(r.status, `${server} 应返回 200`).toBe(200);
    expect.soft(r.body.status, `${server} 的 status(error=${r.body.error})`).toBe('connected');
    expect.soft(r.body.native && r.body.native.origin, `${server} 的 origin`).toBe('probe');
    expect.soft((r.body.tools || []).map((t) => t.name).sort(), `${server} 的工具名`).toEqual([echo, ping, wipe].sort());
    expect.soft(flag(r.body.tools, ping, 'readOnly'), `${ping} 应带只读标记`).toBe(true);
    expect.soft(flag(r.body.tools, wipe, 'destructive'), `${wipe} 应带破坏性标记`).toBe(true);
    expect.soft(flag(r.body.tools, echo, 'destructive') === true, `${echo} 不应带破坏性标记`).toBe(false);
  }
});

test('T09b 用 PUT 停用一个工具后不带 refresh 再查:它仍在清单里且 enabled=false(缓存命中也一样)', async () => {
  const ws = mkWorkspace('t09b');
  const first = await getTools('r229-http', { cwd: ws });
  expect(first.status).toBe(200);
  try {
    const put = await http('PUT', '/api/mcp/r229-http/tools', { disabled: ['http_echo'] });
    expect(put.status, `PUT 应成功(正文 ${put.text.slice(0, 200)})`).toBe(200);
    const r = await getTools('r229-http', { cwd: ws });
    expect.soft(r.status).toBe(200);
    const echo = (r.body.tools || []).find((t) => t.name === 'http_echo');
    expect.soft(!!echo, '被停用的工具仍应在清单里').toBe(true);
    expect.soft(echo && echo.enabled, '被停用的工具 enabled 应为 false').toBe(false);
    expect.soft((r.body.tools || []).filter((t) => t.name !== 'http_echo').every((t) => t.enabled === true), '其余工具仍启用').toBe(true);
  } finally {
    await http('PUT', '/api/mcp/r229-http/tools', { disabled: [] });
  }
});

test('T09c 查看一个 stdio 服务器期间,别的 stdio 夹具服务器没有新的启动记录', async () => {
  const ws = mkWorkspace('t09c', { approveMcp: true });
  await sleep(500);
  const base = lines(MCP_LOG).length;
  const rHttp = await getTools('r229-http', { cwd: ws, refresh: 1 });
  expect.soft(rHttp.status).toBe(200);
  expect.soft(started(lines(MCP_LOG).slice(base)), '查看 http 服务器时不应启动任何 stdio 夹具').toEqual([]);
  const mid = lines(MCP_LOG).length;
  const rStdio = await getTools('r229-proj-stdio', { cwd: ws, refresh: 1 });
  expect.soft(rStdio.status).toBe(200);
  await sleep(1500);
  const tags = started(lines(MCP_LOG).slice(mid));
  expect.soft(tags.length > 0, `被查看的 stdio 服务器应被拉起一次(新记录 ${JSON.stringify(tags)})`).toBe(true);
  expect.soft(tags.filter((t) => t !== 'pstdio'), '除被查看的 pstdio 外,没有其他 stdio 夹具被启动').toEqual([]);
});

for (const [server, kind] of [['r229-dead-stdio', 'stdio 命令不存在'], ['r229-dead-http', 'http 端口无人监听']]) {
  test(`T10 ${kind}的服务器:200、failed、tools=null、error 非空;页面显示这段原因而不是空清单(${server})`, async ({ page }) => {
    const ws = mkWorkspace('t10');
    const r = await getTools(server, { cwd: ws });
    expect.soft(r.status, '连不上不算接口错误').toBe(200);
    expect.soft(r.body.status).toBe('failed');
    expect.soft(r.body.tools).toBeNull();
    expect.soft(typeof r.body.error === 'string' && r.body.error.trim().length > 0, `error 应非空(实得 ${JSON.stringify(r.body.error)})`).toBe(true);
    if (server !== 'r229-dead-stdio') return;   // 页面只验一个:两个的显示路径相同
    const mark = `R229H${uniq('d')}`; fakeHistory(ws, mark);
    await boot(page);
    await openSessionBySearch(page, mark);
    await openToolsTab(page, 'MCP 服务器');
    const toolsReqs = [];   // 点「编辑」之前就开始记录页面发往这个服务器工具清单的请求
    page.on('request', (q) => { if (q.url().includes(`/api/mcp/${encodeURIComponent(server)}/tools`)) toolsReqs.push(q.url()); });
    const info = await rowInfo(page, server);
    expect(info.found, `MCP 面板应列出 ${server}`).toBe(true);
    const edit = page.locator(`xpath=//*[normalize-space(text())="${server}"]/ancestor::*[.//button[@title="编辑" or contains(@aria-label,"编辑")]][1]//button[@title="编辑" or contains(@aria-label,"编辑")]`).first();
    if (await edit.count()) await edit.click(); else await page.getByText(server, { exact: true }).first().click();
    const viewBtn = page.getByRole('button', { name: /查看工具/ }).first();
    await expect(viewBtn, '编辑表单里应有含「查看工具」字样的按钮').toBeVisible({ timeout: 15_000 });
    await sleep(2000);
    expect(toolsReqs, '只打开编辑表单、没点「查看工具」时,页面不应请求 /api/mcp/:name/tools').toEqual([]);
    const resp = page.waitForResponse((x) => x.url().includes(`/api/mcp/${encodeURIComponent(server)}/tools`), { timeout: 30_000 }).catch(() => null);
    await viewBtn.click();
    const got = await resp;
    expect(got, '点「查看工具」后页面应请求 /api/mcp/:name/tools').toBeTruthy();
    const body = await got.json();
    expect.soft(body.status).toBe('failed');
    const reason = String(body.error || '').trim();
    await expect.poll(async () => (await bodyText(page)).includes(reason.slice(0, 60)), { message: `页面应显示失败原因原文「${reason.slice(0, 60)}」`, timeout: 10_000 }).toBe(true);
    expect.soft(await bodyText(page), '不应显示空清单').not.toMatch(/暂无工具|没有工具|无工具|0 个工具/);
    void hasBtn;
  });
}

test('T11a 无会话进程的工作区查插件带的 MCP 服务器:200、needs-session;页面显示「在这个工作区发一条消息后可查看」', async ({ page }) => {
  const ws = mkWorkspace('t11a');
  const r = await getTools('plugin:r229plug:plug-stdio', { cwd: ws });
  expect.soft(r.status).toBe(200);
  expect.soft(r.body.status).toBe('needs-session');
  const mark = `R229H${uniq('n')}`; fakeHistory(ws, mark);
  await boot(page);
  await openSessionBySearch(page, mark);
  await openToolsTab(page, 'MCP 服务器');
  const server = 'plugin:r229plug:plug-stdio';
  await expect(page.getByText(/plug-stdio/).first(), 'MCP 面板应列出插件带的服务器').toBeVisible({ timeout: 20_000 });
  const toolsReqs = [];   // 点「编辑」之前就开始记录页面发往这个服务器工具清单的请求
  page.on('request', (q) => { if (q.url().includes('/tools') && q.url().includes('plug-stdio')) toolsReqs.push(q.url()); });
  const edit = page.locator(`xpath=//*[contains(normalize-space(text()),"plug-stdio")]/ancestor::*[.//button[@title="编辑" or contains(@aria-label,"编辑")]][1]//button[@title="编辑" or contains(@aria-label,"编辑")]`).first();
  if (await edit.count()) await edit.click(); else await page.getByText(/plug-stdio/).first().click();
  const viewBtn = page.getByRole('button', { name: /查看工具/ }).first();
  await expect(viewBtn, '编辑表单里应有含「查看工具」字样的按钮').toBeVisible({ timeout: 15_000 });
  await sleep(2000);
  expect.soft(toolsReqs, '只打开编辑表单、没点「查看工具」时,页面不应请求这个服务器的工具清单').toEqual([]);
  const resp = page.waitForResponse((x) => x.url().includes('/tools') && x.url().includes('plug-stdio'), { timeout: 30_000 }).catch(() => null);
  await viewBtn.click();
  const got = await resp;
  expect.soft(got && (await got.json()).status, `页面请求 ${server} 的返回状态`).toBe('needs-session');
  await expect.poll(async () => (await bodyText(page)).includes('在这个工作区发一条消息后可查看'), { message: '页面应显示「在这个工作区发一条消息后可查看」', timeout: 10_000 }).toBe(true);
});
