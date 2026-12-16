// 行为清单 8、9、11–19:各入口在工作区未信任时的返回(HTTP 接口级)。每条用例自带全新家目录与后端。条目编号 = 接口文件第 4 节编号。
import crypto from 'node:crypto';
import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { makeEnv, listFiles, readFile } from './helpers/env.mjs';

let env = null;
test.afterEach(async () => { if (env) { await env.cleanup(); env = null; } });
const q = encodeURIComponent;
const NOT_TRUSTED = 'WORKSPACE_NOT_TRUSTED';
const noMarkers = (msg = '标记文件不应出现') => expect(env.markersPresent(), msg).toEqual([]);
const noSessionProcs = (...dirs) => expect(env.sessionCalls(...dirs), `不应在工作区 ${dirs.map((d) => (typeof d === 'object' ? d.exact : d)).join(' / ')} 里起任何命令行进程(--version、workspace-trust 探测除外)`).toEqual([]);

test('T08 往未信任工作区 POST /api/chat:403 + trust 五字段,不建会话记录、不写文件、不起进程', async () => {
  env = makeEnv('t08'); env.warmUp();
  const w = env.ws('w8');
  await env.start();
  const projBefore = env.projectsFiles();
  const wsBefore = listFiles(w.dir);
  const prompt = `R249T08-${crypto.randomUUID()}`;
  const r = await env.chat({ cwd: w.dir, prompt, clientTurnId: crypto.randomUUID() });
  expect(r.status, `应 403,实际 ${r.status} ${r.text}`).toBe(403);
  expect(r.body.ok).toBe(false);
  expect(r.body.code).toBe(NOT_TRUSTED);
  expect(typeof r.body.error, 'error 应为非空说明').toBe('string');
  expect(r.body.error.length).toBeGreaterThan(0);
  const t = r.body.trust;
  expect(Object.keys(t).sort(), 'trust 应含五个字段').toEqual(expect.arrayContaining(['directory', 'isHome', 'nativeRequired', 'root', 'rootIsHome']));
  expect(t.directory).toBe(w.dir);
  expect(t.root).toBe(w.dir);
  expect(t.isHome).toBe(false);
  expect(t.rootIsHome).toBe(false);
  expect(typeof t.nativeRequired).toBe('boolean');
  expect(env.projectsFiles(), '不应新增会话记录').toEqual(projBefore);
  expect(listFiles(w.dir), '工作区里不应新增文件').toEqual(wsBefore);
  noMarkers(); noSessionProcs(w.dir);
});

test('T09 被拒的 clientTurnId 信任后原样重发:200 得到回复,会话记录里这条用户消息只有一条', async () => {
  env = makeEnv('t09'); env.warmUp();
  const w = env.ws('w9');
  await env.start();
  const prompt = `R249T09-${crypto.randomUUID()}`;
  const clientTurnId = crypto.randomUUID();
  const first = await env.chat({ cwd: w.dir, prompt, clientTurnId });
  expect(first.status, `先决条件:未信任时应 403,实际 ${first.status}`).toBe(403);
  const tr = await env.trustPost(w.dir, w.dir);
  expect(tr.status, `信任接口应 200:${tr.text}`).toBe(200);
  const again = await env.chat({ cwd: w.dir, prompt, clientTurnId });
  expect(again.status, `同一 clientTurnId 重发应 200,实际 ${again.status} ${again.text}`).toBe(200);
  expect(again.ok, `应得到回复(无错误的 result):${again.text}`).toBe(true);
  expect(again.stream).toContain('好的');
  let count = 0;
  for (const f of env.projectsFiles().filter((x) => x.endsWith('.jsonl'))) {
    for (const line of readFile(`${env.home}/.claude/projects/${f}`).split('\n').filter(Boolean)) {
      let o = null; try { o = JSON.parse(line); } catch { continue; }
      if (o.type !== 'user') continue;
      const c = o.message && o.message.content;
      const txt = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && x.text) || '').join('') : '';
      if (txt.includes(prompt)) count += 1;
    }
  }
  expect(count, '会话记录里该用户消息应恰好一条').toBe(1);
});

test('T11 /api/chat/btw:缺 cwd 返回 400 CHAT_INVALID_CWD;cwd 为未信任工作区返回 403 且标记不出现', async () => {
  env = makeEnv('t11'); env.warmUp();
  const w = env.ws('w11');
  await env.start();
  const sid = env.seedSession(w.dir, 'R249T11');
  const base = { sessionId: sid, prompt: '顺便问一句', question: '顺便问一句', message: '顺便问一句' };
  const noCwd = await env.http('POST', '/api/chat/btw', base);
  expect(noCwd.status, `缺 cwd 应 400,实际 ${noCwd.status} ${noCwd.text}`).toBe(400);
  expect(noCwd.body.code).toBe('CHAT_INVALID_CWD');
  const untrusted = await env.http('POST', '/api/chat/btw', { ...base, cwd: w.dir });
  expect(untrusted.status, `未信任应 403,实际 ${untrusted.status} ${untrusted.text}`).toBe(403);
  expect(untrusted.body.code).toBe(NOT_TRUSTED);
  noMarkers(); noSessionProcs(w.dir);
});

test('T12 /api/agents/background/dispatch:cwd 为未信任工作区返回 403,没有新的命令行进程,标记不出现', async () => {
  env = makeEnv('t12'); env.warmUp();
  const w = env.ws('w12');
  await env.start();
  const r = await env.http('POST', '/api/agents/background/dispatch', { cwd: w.dir, prompt: 'R249T12 后台任务', description: 'R249T12', name: 'r249-bg' });
  expect(r.status, `应 403,实际 ${r.status} ${r.text}`).toBe(403);
  expect(r.body.code).toBe(NOT_TRUSTED);
  noMarkers(); noSessionProcs(w.dir);
});

test('T13 GET /api/context/<会话 id>:未信任工作区返回 200 {available:false, reason:WORKSPACE_NOT_TRUSTED},不起进程', async () => {
  env = makeEnv('t13'); env.warmUp();
  const w = env.ws('w13');
  await env.start();
  const sid = env.seedSession(w.dir, 'R249T13');
  const r = await env.http('GET', `/api/context/${sid}?cwd=${q(w.dir)}`);
  expect(r.status, `应 200,实际 ${r.status} ${r.text}`).toBe(200);
  expect(r.body.available).toBe(false);
  expect(r.body.reason).toBe(NOT_TRUSTED);
  noMarkers(); noSessionProcs(w.dir);
});

test('T14 /api/remote-control:家目录会话 409 RC_HOME_UNSUPPORTED;仅「已用过」算信任的工作区 403 且 nativeRequired 为 true;都不起进程', async () => {
  env = makeEnv('t14'); env.warmUp();
  const legacy = env.ws('w14');
  const sidLegacy = env.seedSession(legacy.dir, 'R249T14-legacy'); // 首次启动之前就有的记录 = 「已用过」
  const sidHome = env.seedSession(env.home, 'R249T14-home');
  await env.start();
  const home = await env.http('POST', '/api/remote-control', { sessionId: sidHome, cwd: env.home });
  expect(home.status, `家目录会话应 409,实际 ${home.status} ${home.text}`).toBe(409);
  expect(home.body.code).toBe('RC_HOME_UNSUPPORTED');
  const legacyR = await env.http('POST', '/api/remote-control', { sessionId: sidLegacy, cwd: legacy.dir });
  expect(legacyR.status, `仅「已用过」应 403,实际 ${legacyR.status} ${legacyR.text}`).toBe(403);
  expect(legacyR.body.code).toBe(NOT_TRUSTED);
  expect(legacyR.body.trust.nativeRequired).toBe(true);
  noSessionProcs(legacy.dir, { exact: env.home });
});

test('T15 /api/mcp-workspace:未信任时 GET 列出 .mcp.json 服务器且 state 为 untrusted、服务器不启动;PUT 返回 403', async () => {
  env = makeEnv('t15'); env.warmUp();
  const w = env.ws('w15');
  await env.start();
  const g = await env.http('GET', `/api/mcp-workspace?cwd=${q(w.dir)}`);
  expect(g.status, `GET 应 200,实际 ${g.status} ${g.text}`).toBe(200);
  const srv = ((g.body.mcpjson || {}).servers || []).find((s) => s.name === 'r249srv');
  expect(srv, `mcpjson.servers 应列出 r249srv:${g.text.slice(0, 300)}`).toBeTruthy();
  expect(srv.state).toBe('untrusted');
  noMarkers('GET 之后服务器标记不应出现');
  const p = await env.http('PUT', '/api/mcp-workspace', { cwd: w.dir, name: 'r249srv', enabled: true });
  expect(p.status, `PUT 应 403,实际 ${p.status} ${p.text}`).toBe(403);
  expect(p.body.code).toBe(NOT_TRUSTED);
  noMarkers('PUT 之后服务器标记仍不应出现'); noSessionProcs(w.dir);
});

test('T16 /api/slash-commands:未信任时只含家目录的命令,不含工作区 .claude/commands 下的命令', async () => {
  env = makeEnv('t16'); env.warmUp();
  const w = env.ws('w16');
  fs.mkdirSync(`${w.dir}/.claude/commands`, { recursive: true });
  fs.writeFileSync(`${w.dir}/.claude/commands/r249wscmd.md`, '---\ndescription: ws cmd\n---\nws body\n');
  fs.mkdirSync(`${env.home}/.claude/commands`, { recursive: true });
  fs.writeFileSync(`${env.home}/.claude/commands/r249homecmd.md`, '---\ndescription: home cmd\n---\nhome body\n');
  await env.start();
  const r = await env.http('GET', `/api/slash-commands?cwd=${q(w.dir)}`);
  expect(r.status, `应 200,实际 ${r.status} ${r.text.slice(0, 200)}`).toBe(200);
  expect(r.text, '应含家目录那条').toContain('r249homecmd');
  expect(r.text, '不应含工作区那条').not.toContain('r249wscmd');
  noMarkers();
});

test('T17 未信任 git 工作区:git/status 返回 trusted:false、dirty:null;worktree 列表 200;fsmonitor 与过滤器标记不出现', async () => {
  env = makeEnv('t17'); env.warmUp();
  const w = env.ws('w17', { git: true });
  await env.start();
  const s = await env.http('GET', `/api/git/status?cwd=${q(w.dir)}`);
  expect(s.status, `git/status 应 200,实际 ${s.status} ${s.text.slice(0, 200)}`).toBe(200);
  expect(s.body.trusted).toBe(false);
  expect(s.body.dirty).toBeNull();
  const wt = await env.http('GET', `/api/worktree?cwd=${q(w.dir)}`);
  expect(wt.status, `worktree 应 200,实际 ${wt.status} ${wt.text.slice(0, 200)}`).toBe(200);
  expect(env.markersPresent().filter((m) => m === 'fsmonitor' || m === 'filter'), 'fsmonitor / 过滤器标记不应出现').toEqual([]);
});

test('T18 未信任 git 工作区:git/init、worktree 新建、file/revert 都返回 403,文件与 worktree 列表不变,标记不出现', async () => {
  env = makeEnv('t18'); env.warmUp();
  const w = env.ws('w18', { git: true });
  const wtList = () => env.git(w.dir, ['-c', 'core.fsmonitor=false', 'worktree', 'list']);
  const content = readFile(w.tracked);
  const listBefore = wtList();
  await env.start();
  const init = await env.http('POST', '/api/git/init', { cwd: w.dir });
  expect(init.status, `git/init 应 403,实际 ${init.status} ${init.text.slice(0, 200)}`).toBe(403);
  expect(init.body.code).toBe(NOT_TRUSTED);
  const add = await env.http('POST', '/api/worktree', { cwd: w.dir, name: 'r249-wt' });
  expect(add.status, `worktree 新建应 403,实际 ${add.status} ${add.text.slice(0, 200)}`).toBe(403);
  expect(add.body.code).toBe(NOT_TRUSTED);
  const rev = await env.http('POST', '/api/file/revert', { file: w.tracked });
  expect(rev.status, `file/revert 应 403,实际 ${rev.status} ${rev.text.slice(0, 200)}`).toBe(403);
  expect(rev.body.code).toBe(NOT_TRUSTED);
  expect(readFile(w.tracked), '被改过的文件内容应不变').toBe(content);
  expect(wtList(), 'git worktree list 输出应不变').toBe(listBefore);
  noMarkers();
});

test('T19 未信任 git 工作区:files/search 照常 200 返回匹配文件,fsmonitor 与过滤器标记不出现', async () => {
  env = makeEnv('t19'); env.warmUp();
  const w = env.ws('w19', { git: true });
  await env.start();
  const r = await env.http('GET', `/api/files/search?cwd=${q(w.dir)}&q=needle`);
  expect(r.status, `应 200,实际 ${r.status} ${r.text.slice(0, 200)}`).toBe(200);
  expect(r.text, '结果里应有该文件').toContain('r249-needle-file.txt');
  expect(env.markersPresent().filter((m) => m === 'fsmonitor' || m === 'filter'), 'fsmonitor / 过滤器标记不应出现').toEqual([]);
});
