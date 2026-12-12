// 行为 3 / 4 / 5 / 6:没有会话进程时读命令列表与子代理列表。本文件排在最前,期间后端里没有任何会话进程。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, UPSTREAM_LOG, MCP_LOG, HOOK_LOG, APIKEY_LOG, mkWorkspace, getCommands, getAgents, getTools, getPlugin, sha, lines, listTree, sleep, put, md, uniq } from './helpers/lib.mjs';

const names = (b) => (b.commands || []).map((c) => c.name);
const bySource = (b, s) => (b.commands || []).filter((c) => c.source === s);

test('T03 无会话读命令列表:有四类来源、没有 MCP 条目,设置 / 钩子标记 / 取密钥标记 / MCP 启动记录都没有新增', async () => {
  const ws = mkWorkspace('t03', { apiKeyHelper: true });
  const files = { 个人设置: path.join(HOME, '.claude', 'settings.json'), 工作区设置: path.join(ws, '.claude', 'settings.json'), 工作区本地设置: path.join(ws, '.claude', 'settings.local.json') };
  const before = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, sha(f)]));
  const counts = { 钩子标记: lines(HOOK_LOG).length, 取密钥标记: lines(APIKEY_LOG).length, MCP启动记录: lines(MCP_LOG).length };
  const r = await getCommands({ cwd: ws });
  await sleep(2500);
  expect(r.status).toBe(200);
  const sources = new Set((r.body.commands || []).map((c) => c.source));
  for (const s of ['builtin', 'user', 'project', 'plugin']) expect.soft(sources.has(s), `commands 应含 source=${s} 的条目(实得来源 ${JSON.stringify([...sources])})`).toBe(true);
  expect.soft(sources.has('mcp'), '不带 sessionId 不应有 source=mcp').toBe(false);
  for (const [k, f] of Object.entries(files)) expect.soft(sha(f), `${k}不应被改动`).toBe(before[k]);
  for (const [k, f] of [['钩子标记', HOOK_LOG], ['取密钥标记', APIKEY_LOG], ['MCP启动记录', MCP_LOG]]) {
    expect.soft(lines(f).length, `${k}不应新增(新增:${JSON.stringify(lines(f).slice(counts[k]))})`).toBe(counts[k]);
  }
});

test('T05 配置不变连续读两次命令列表:第二次 1 秒内返回、origin 为 cache', async () => {
  const ws = mkWorkspace('t05');
  const r1 = await getCommands({ cwd: ws });
  expect(r1.status).toBe(200);
  expect(r1.body.native, '200 响应应带 native').toBeTruthy();
  const r2 = await getCommands({ cwd: ws });
  expect(r2.status).toBe(200);
  expect(r2.ms, `第二次应在 1 秒内返回(实际 ${r2.ms} 毫秒)`).toBeLessThan(1000);
  expect(r2.body.native && r2.body.native.origin).toBe('cache');
});

// 只数对话请求(POST /v1/messages,不含 /v1/messages/count_tokens):假上游日志行形如「requests POST /v1/messages stream=...」
const chatRequests = () => lines(UPSTREAM_LOG).filter((l) => /requests POST \/v1\/messages(\s|$)/.test(l)).length;

test('T06 读四个列表不发对话请求、不新增会话记录、不在工作区写文件', async () => {
  const ws = mkWorkspace('t06', { approveMcp: true });
  const projects = path.join(HOME, '.claude', 'projects');
  await sleep(1000);
  const before = { up: chatRequests(), sessions: listTree(projects), wsFiles: listTree(ws) };
  const rs = {
    commands: await getCommands({ cwd: ws }),
    agents: await getAgents({ cwd: ws }),
    tools: await getTools('r229-stdio', { cwd: ws }),
    plugin: await getPlugin('r229plug'),
  };
  await sleep(2000);
  for (const [k, r] of Object.entries(rs)) expect.soft(r.status, `${k} 应返回 200(否则本条验证不成立)`).toBe(200);
  expect.soft(chatRequests() - before.up, '假上游新收到的对话请求数(POST /v1/messages,不含 count_tokens)').toBe(0);
  expect.soft(listTree(projects), '会话记录目录不应新增文件').toEqual(before.sessions);
  expect.soft(listTree(ws), '工作区文件列表不应变').toEqual(before.wsFiles);
});

test('T04 新建个人技能 / 工作区命令 / 个人子代理文件后不重启再读:新条目出现(返回 stale 时 3 秒后再读也出现)', async () => {
  const ws = mkWorkspace('t04');
  const id = uniq('n');
  expect((await getCommands({ cwd: ws })).status).toBe(200);
  expect((await getAgents({ cwd: ws })).status).toBe(200);
  put(path.join(HOME, '.claude', 'skills', `u-new-${id}`, 'SKILL.md'), md({ name: `u-new-${id}`, description: 'R229 new user skill' }));
  put(path.join(ws, '.claude', 'commands', `p-new-${id}.md`), md({ description: 'R229 new project command' }));
  put(path.join(HOME, '.claude', 'agents', `a-new-${id}.md`), md({ name: `a-new-${id}`, description: 'R229 new user agent' }, 'You are new.'));
  let c = await getCommands({ cwd: ws });
  let a = await getAgents({ cwd: ws });
  if (c.body && c.body.native && c.body.native.stale === true) { await sleep(3200); c = await getCommands({ cwd: ws }); }
  if (a.body && a.body.native && a.body.native.stale === true) { await sleep(3200); a = await getAgents({ cwd: ws }); }
  expect.soft(names(c.body), '命令列表应含新建的个人技能').toContain(`/u-new-${id}`);
  expect.soft(names(c.body), '命令列表应含新建的工作区命令').toContain(`/p-new-${id}`);
  expect.soft((a.body.agents || []).map((x) => x.name), '子代理列表应含新建的个人子代理').toContain(`a-new-${id}`);
});
void fs; void bySource;
