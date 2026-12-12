// 行为 1 / 2 / 11(有会话部分):需要运行中的会话进程(命令行连假上游)。本文件排在无会话用例之后。
import { test, expect } from '@playwright/test';
import { MCP_LOG, mkWorkspace, getCommands, getTools, runTurn, lines, waitFor, uniq } from './helpers/lib.mjs';
import { boot, openSessionBySearch, typeInComposer } from './helpers/ui.mjs';

const DOT = '/mcp__r229_dot__dot_prompt';
const SPACE = '/mcp__r229_space__space_prompt';
const find = (b, name) => (b.commands || []).find((c) => c.name === name);

/** 起一个会话并等到 MCP 提示命令出现(服务器是异步连上的)。返回 { ws, sid, mark, cmds }。 */
async function startSession(tag) {
  const ws = mkWorkspace(tag, { approveMcp: true });
  const mark = `R229${uniq(tag)}`;
  const turn = await runTurn(null, ws, `${mark} 你好`);
  expect(turn.ok, `前置:第一回合应正常结束(应答 ${turn.status} ${turn.text} ${turn.stream || ''})`).toBe(true);
  const sid = turn.sid;
  let cmds = null;
  await waitFor(async () => { cmds = await getCommands({ cwd: ws, sessionId: sid, refresh: 1 }); return find(cmds.body || {}, DOT) && find(cmds.body, SPACE); }, 25_000, 1000);
  return { ws, sid, mark, cmds };
}

test('T01 有会话进程时读命令列表:五类来源齐全、夹具里的命令都在、每条有说明;页面输入「/」后条目与来源标签可见', async ({ page }) => {
  const { ws, sid, mark, cmds } = await startSession('t01');
  const b = cmds.body || {};
  expect.soft(cmds.status).toBe(200);
  const sources = new Set((b.commands || []).map((c) => c.source));
  for (const s of ['builtin', 'user', 'project', 'plugin', 'mcp']) expect.soft(sources.has(s), `应含 source=${s}(实得 ${JSON.stringify([...sources])})`).toBe(true);
  const want = [['/u-cmd', 'user'], ['/u-skill', 'user'], ['/p-cmd', 'project'], ['/p-skill', 'project'], ['/r229plug:pl-cmd', 'plugin'], ['/r229plug:pl-skill', 'plugin'], [DOT, 'mcp'], [SPACE, 'mcp'], ['/mcp__r229-stdio__ustdio_prompt', 'mcp'], ['/mcp__r229-http__http_prompt', 'mcp']];
  for (const [n, s] of want) { const c = find(b, n); expect.soft(c && c.source, `${n} 应在且 source=${s}`).toBe(s); }
  const empty = (b.commands || []).filter((c) => !c.desc || !String(c.desc).trim()).map((c) => c.name);
  expect.soft(empty, '每条 desc 应非空').toEqual([]);
  expect.soft(b.native && b.native.origin, '有会话进程时 origin 应是 session').toBe('session');
  // 页面:打开这个会话,逐条输入后看来源标签
  await boot(page);
  await openSessionBySearch(page, mark);
  const label = { builtin: '内置', user: '个人', project: '工作区', plugin: '插件', mcp: 'MCP' };
  for (const [n, s] of [['/compact', 'builtin'], ['/u-cmd', 'user'], ['/p-cmd', 'project'], ['/r229plug:pl-cmd', 'plugin'], [DOT, 'mcp']]) {
    await typeInComposer(page, n);
    const ok = await expect.poll(() => page.evaluate(({ n, l }) => {
      const vis = (e) => e.getClientRects().length > 0;
      const leaf = [...document.querySelectorAll('body *')].filter(vis).find((e) => e.children.length === 0 && (e.textContent || '').trim() === n);
      if (!leaf) return 'no-leaf';
      let row = leaf;
      for (let i = 0; i < 4 && row; i += 1, row = row.parentElement) if (row && (row.innerText || '').includes(l) && (row.innerText || '').length < 600) return 'ok';
      return 'no-label';
    }, { n, l: label[s] }), { message: `菜单里 ${n} 一行应显示来源标签「${label[s]}」`, timeout: 12_000 }).toBe('ok').then(() => true, () => false);
    expect.soft(ok, `${n} 应带来源标签「${label[s]}」`).toBe(true);
  }
  void ws; void sid;
});

for (const [kind, cmd, tag] of [['名字带「.」', DOT, 'dot'], ['名字带空格', SPACE, 'space']]) {
  test(`T02 把 MCP 提示命令原样作为消息发出(服务器${kind}):对应夹具服务器收到 prompts/get`, async () => {
    const { ws, sid, cmds } = await startSession(`t02${tag}`);
    const c = find(cmds.body || {}, cmd);
    expect(c && c.source, `前置:命令列表里应有 ${cmd}`).toBe('mcp');
    const base = lines(MCP_LOG).length;
    const turn = await runTurn(sid, ws, c.name);
    expect(turn.status, `发送应被接受(${turn.text})`).toBe(200);
    const hit = await waitFor(() => lines(MCP_LOG).slice(base).some((l) => new RegExp(`\\s${tag}\\s+pid=\\d+\\s+req prompts/get`).test(l)), 20_000, 500);
    expect(hit, `夹具服务器 ${tag} 应收到 prompts/get(新记录 ${JSON.stringify(lines(MCP_LOG).slice(base).slice(-6))})`).toBeTruthy();
  });
}

test('T11b 在工作区发过消息后带 sessionId 查插件带的 MCP 服务器:connected、列出工具、origin=session', async () => {
  const { ws, sid } = await startSession('t11b');
  let r = null;
  await waitFor(async () => { r = await getTools('plugin:r229plug:plug-stdio', { cwd: ws, sessionId: sid, refresh: 1 }); return r.body && r.body.status === 'connected'; }, 25_000, 1000);
  expect.soft(r.status).toBe(200);
  expect.soft(r.body.status, `status(error=${r.body.error})`).toBe('connected');
  expect.soft((r.body.tools || []).map((t) => t.name).sort(), '应列出插件夹具服务器的工具').toEqual(['plstdio_echo', 'plstdio_ping', 'plstdio_wipe']);
  expect.soft(r.body.native && r.body.native.origin).toBe('session');
});
