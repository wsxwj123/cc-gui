// 行为清单 1–19、24:HTTP 接口 + 真实命令行层面。用例标题的 T 编号 = 接口文件第 4 节编号。
// 每条用例自带全新的隔离家目录与后端;「另起一例」的子场景各用一个全新家目录与后端。
// 「启动了 / 没启动」一律按标记文件行数判断(每台假服务器启动时往自己的标记文件追加一行进程号)。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { makeEnv, sleep, waitFor, listFiles, localOf, alive, stateOf, writeJson, uniq, IGNORE_LINE } from './helpers/env.mjs';

let env = null;
test.afterEach(async () => { if (env) { await env.stop(); env = null; } });
const q = encodeURIComponent;

/** 建全新环境(若已有则先停掉旧后端)并在家目录下建一个已提交 .mcp.json 的 git 工作区。后端尚未启动。 */
function begin(label, wsOpts = {}) {
  env = makeEnv(label); env.warmUp();
  return env.ws('w', wsOpts);
}
const bytes = (f) => fs.readFileSync(f);
const sameBytes = (a, b, msg) => expect(Buffer.compare(a, b) === 0, msg).toBe(true);
/** 发一回合(新会话或续聊),要求 200 且得到假上游的回复;之后留 1.5 秒让服务器进程有时间出现。 */
async function turn(cwd, extra = {}) {
  const t = await env.chat({ cwd, prompt: `R249B-${crypto.randomUUID()}`, clientTurnId: crypto.randomUUID(), ...extra });
  expect(t.status, `发消息应 200,实际 ${t.status} ${t.text}`).toBe(200);
  expect(t.ok, `回合应正常完成:${t.text}`).toBe(true);
  expect(t.stream, '假上游的回复文字应出现在结果里').toContain('好的');
  await sleep(1500);
  return t;
}
const started = (tag, n = 1) => waitFor(() => env.starts(tag).length >= n, 25_000, 200);
const notStarted = (tag, msg) => expect(env.starts(tag), msg || `服务器 ${tag} 不应启动(标记文件应无新行)`).toEqual([]);
const expectErr = (r, status, code) => {
  expect(r.status, `应 ${status},实际 ${r.status} ${r.text.slice(0, 300)}`).toBe(status);
  expect(r.body && r.body.code, `code 应为 ${code}:${r.text.slice(0, 300)}`).toBe(code);
  expect(typeof r.body.error, 'error 应为非空说明').toBe('string');
  expect(r.body.error.length).toBeGreaterThan(0);
};
const noVia = (srv) => expect(Object.prototype.hasOwnProperty.call(srv, 'via'), `${srv.name} 不应带 via`).toBe(false);
const readLocal = (dir) => JSON.parse(fs.readFileSync(localOf(dir), 'utf8'));
const listOf = (o, k) => (Array.isArray(o[k]) ? o[k] : []);

test('T01 未批准的服务器不启动、会话照常收发;GET 的 mcpjson 列出 a、b 为 pending 且不带 via、unparsable 为空', async () => {
  const w = begin('t01');
  await env.start(); await env.trust(w.dir);
  await turn(w.dir);
  notStarted('a'); notStarted('b');
  const g = await env.mcpGet(w.dir);
  expect(g.status, `GET 应 200,实际 ${g.status} ${g.text.slice(0, 300)}`).toBe(200);
  const { servers, unparsable } = g.body.mcpjson;
  expect(servers).toEqual(expect.arrayContaining([{ name: 'a', state: 'pending' }, { name: 'b', state: 'pending' }]));
  noVia(stateOf(g.body, 'a')); noVia(stateOf(g.body, 'b'));
  expect(unparsable).toEqual([]);
});

test('T02 不在 git 里:工作区是子目录 X/Y 时,X/.mcp.json 的服务器也在名单里、pending、不启动', async () => {
  begin('t02');
  const x = env.ws('x', { servers: ['up'], useGit: false });
  const y = path.join(x.dir, 'Y'); fs.mkdirSync(y);
  await env.start(); await env.trust(y);
  await turn(y);
  notStarted('up');
  const g = await env.mcpGet(y);
  expect(g.status, `GET 应 200,实际 ${g.status} ${g.text.slice(0, 300)}`).toBe(200);
  expect(g.body.mcpjson.servers).toEqual(expect.arrayContaining([{ name: 'up', state: 'pending' }]));
});

test('T03 批准 a:200 approved/local、新建 settings.local.json 只含该键;新会话 a 启动 b 不启动;真实 claude mcp list 与之一致', async () => {
  const w = begin('t03');
  await env.start(); await env.trust(w.dir);
  expect(fs.existsSync(localOf(w.dir)), '先决条件:写入目标原本不存在').toBe(false);
  const r = await env.decide(w.dir, 'a', 'approve');
  expect(r.status, `应 200,实际 ${r.status} ${r.text}`).toBe(200);
  expect(r.body).toEqual({ name: 'a', state: 'approved', via: 'local' });
  expect(JSON.parse(fs.readFileSync(localOf(w.dir), 'utf8')), '新建的文件只含这一个列表键').toEqual({ enabledMcpjsonServers: ['a'] });
  await turn(w.dir);
  expect(await started('a'), 'a 应启动').toBeTruthy();
  notStarted('b');
  const cli = env.cli(['mcp', 'list'], w.dir);
  const lineA = cli.out.split('\n').find((l) => l.startsWith('a:')) || '';
  const lineB = cli.out.split('\n').find((l) => l.startsWith('b:')) || '';
  expect(lineA, `mcp list 里应有 a 那一行:${cli.out}`).not.toBe('');
  expect(lineA, 'a 那一行不应含 Pending approval').not.toContain('Pending approval');
  expect(lineB, `b 那一行应含 Pending approval:${cli.out}`).toContain('Pending approval');
});

test('T04 同一会话:消息1 a 不启动;批准后消息2 a 启动;拒绝后消息3 a 不再启动且消息2 时的 a 进程已退出', async () => {
  const w = begin('t04');
  await env.start(); await env.trust(w.dir);
  const t1 = await turn(w.dir);
  notStarted('a', '消息1:a 不应启动');
  expect(t1.sid, '应拿到会话编号').toBeTruthy();
  expect((await env.decide(w.dir, 'a', 'approve')).status).toBe(200);
  await turn(w.dir, { sessionId: t1.sid });
  expect(await started('a'), '消息2:a 应启动').toBeTruthy();
  expect(env.starts('a').length, '消息2:a 恰启动一次').toBe(1);
  const pid = Number(env.starts('a')[0]);
  expect(Number.isInteger(pid) && pid > 0, `标记里应是进程号,实际 ${env.starts('a')[0]}`).toBe(true);
  expect((await env.decide(w.dir, 'a', 'reject')).status).toBe(200);
  await turn(w.dir, { sessionId: t1.sid });
  expect(env.starts('a').length, '消息3:a 没有再启动').toBe(1);
  expect(await waitFor(() => !alive(pid), 25_000, 250), `消息2 时启动的 a 进程(${pid})应已退出`).toBeTruthy();
});

test('T05 三处已有批准记录照认:用户级、项目级、旧版 ~/.claude.json 条目;三台都启动,via 依次为 user、project、legacy', async () => {
  const w = begin('t05', { servers: ['a', 'b', 'c'] });
  env.userSettings({ enabledMcpjsonServers: ['a'] });
  writeJson(path.join(w.dir, '.claude', 'settings.json'), { enabledMcpjsonServers: ['b'] });
  await env.start(); await env.trust(w.dir);
  env.claudeJsonEdit((o) => { o.projects = o.projects || {}; o.projects[w.dir] = { ...(o.projects[w.dir] || {}), enabledMcpjsonServers: ['c'] }; });
  // 开会话之前先 GET:命令行一开会话就会把旧位置(legacy)的记录搬走,之后 via 会变
  const g = await env.mcpGet(w.dir);
  expect(g.status, `GET 应 200,实际 ${g.status} ${g.text.slice(0, 300)}`).toBe(200);
  expect(['a', 'b', 'c'].map((n) => stateOf(g.body, n))).toEqual([
    { name: 'a', state: 'approved', via: 'user' }, { name: 'b', state: 'approved', via: 'project' }, { name: 'c', state: 'approved', via: 'legacy' },
  ]);
  await turn(w.dir);
  expect(await started('a'), 'a 应启动').toBeTruthy();
  expect(await started('b'), 'b 应启动').toBeTruthy();
  expect(await started('c'), 'c 应启动').toBeTruthy();
});

test('T06 enableAllProjectMcpServers 与本地拒绝:a 启动 b 不启动;GET 中 a 为 approved/project,b 为 rejected/local', async () => {
  const w = begin('t06');
  writeJson(path.join(w.dir, '.claude', 'settings.json'), { enableAllProjectMcpServers: true });
  writeJson(localOf(w.dir), { disabledMcpjsonServers: ['b'] });
  await env.start(); await env.trust(w.dir);
  await turn(w.dir);
  expect(await started('a'), 'a 应启动').toBeTruthy();
  notStarted('b', 'b 被本地拒绝,不应启动');
  const g = await env.mcpGet(w.dir);
  expect(g.status).toBe(200);
  expect(stateOf(g.body, 'a')).toEqual({ name: 'a', state: 'approved', via: 'project' });
  expect(stateOf(g.body, 'b')).toEqual({ name: 'b', state: 'rejected', via: 'local' });
});

test('T07 个人级同名服务器:拒绝 .mcp.json 的 a → 200 rejected/local,写入目标记录正确,个人级那台照启动、.mcp.json 的 a 不启动', async () => {
  const w = begin('t07');
  env.claudeJsonEdit((o) => { o.mcpServers = { a: env.srvTag('personal-a') }; });
  await env.start(); await env.trust(w.dir);
  const r = await env.decide(w.dir, 'a', 'reject');
  expect(r.status, `应 200,实际 ${r.status} ${r.text}`).toBe(200);
  expect(r.body).toEqual({ name: 'a', state: 'rejected', via: 'local' });
  const f = readLocal(w.dir);
  expect(listOf(f, 'disabledMcpjsonServers')).toContain('a');
  expect(listOf(f, 'enabledMcpjsonServers')).not.toContain('a');
  await turn(w.dir);
  expect(await started('personal-a'), '个人级的 a 应启动').toBeTruthy();
  notStarted('a', '.mcp.json 里的 a 不应启动');
});

test('T08 撤销:200 pending 不带 via;两个列表都不含 a;permissions 与 x 原样', async () => {
  const w = begin('t08');
  const original = { permissions: { allow: ['Bash(ls)'] }, x: 1, enabledMcpjsonServers: ['a'] };
  writeJson(localOf(w.dir), original);
  await env.start(); await env.trust(w.dir);
  const r = await env.decide(w.dir, 'a', 'revoke');
  expect(r.status, `应 200,实际 ${r.status} ${r.text}`).toBe(200);
  expect(r.body).toEqual({ name: 'a', state: 'pending' });
  noVia(r.body);
  const f = readLocal(w.dir);
  expect(listOf(f, 'enabledMcpjsonServers')).not.toContain('a');
  expect(listOf(f, 'disabledMcpjsonServers')).not.toContain('a');
  expect(f.permissions).toEqual({ allow: ['Bash(ls)'] });
  expect(f.x).toBe(1);
});

test('T09 仓库子目录批准写主仓根(root-local)、子目录下不出现 .claude;链接工作树里 a 为 approved/root-local 且在其中开会话 a 启动', async () => {
  const r9 = begin('t09', { sub: 'src' });
  await env.start(); await env.trust(r9.sub);
  const r = await env.decide(r9.sub, 'a', 'approve');
  expect(r.status, `应 200,实际 ${r.status} ${r.text}`).toBe(200);
  expect(r.body).toEqual({ name: 'a', state: 'approved', via: 'root-local' });
  expect(JSON.parse(fs.readFileSync(localOf(r9.dir), 'utf8'))).toEqual({ enabledMcpjsonServers: ['a'] });
  expect(fs.existsSync(path.join(r9.sub, '.claude')), '子目录下不应出现 .claude').toBe(false);
  const wtDir = path.join(env.work, `wt-${uniq()}`);
  env.git(r9.dir, ['worktree', 'add', '-q', wtDir, '-b', `r249bwt${uniq()}`]);
  const t = fs.realpathSync(wtDir);
  const g = await env.mcpGet(t);
  expect(g.status, `GET 应 200,实际 ${g.status} ${g.text.slice(0, 300)}`).toBe(200);
  expect(stateOf(g.body, 'a')).toEqual({ name: 'a', state: 'approved', via: 'root-local' });
  await turn(t);
  expect(await started('a'), '在链接工作树里开会话 a 应启动').toBeTruthy();
});

test('T10 名字含点与空格:my.srv x 批准返回 200,开会话后启动', async () => {
  const w = begin('t10', { servers: ['my.srv x'] });
  await env.start(); await env.trust(w.dir);
  const r = await env.decide(w.dir, 'my.srv x', 'approve');
  expect(r.status, `应 200,实际 ${r.status} ${r.text}`).toBe(200);
  expect(r.body).toEqual({ name: 'my.srv x', state: 'approved', via: 'local' });
  await turn(w.dir);
  expect(await started('my.srv x'), 'my.srv x 应启动').toBeTruthy();
});

test('T11 DECIDED_ELSEWHERE:别处已拒绝时批准、别处已批准时拒绝都 409 且 location 为 user;别处只有 enableAll 时拒绝 200', async () => {
  // 子场景一
  let w = begin('t11a');
  env.userSettings({ disabledMcpjsonServers: ['a'] });
  await env.start(); await env.trust(w.dir);
  let r = await env.decide(w.dir, 'a', 'approve');
  expectErr(r, 409, 'DECIDED_ELSEWHERE');
  expect(r.body.location).toBe('user');
  expect(fs.existsSync(localOf(w.dir)), '写入目标不应被新建').toBe(false);
  expect(fs.existsSync(path.join(w.dir, '.claude')), '.claude 目录不应被新建').toBe(false);
  // 子场景二
  await env.stop();
  w = begin('t11b');
  env.userSettings({ enabledMcpjsonServers: ['a'] });
  await env.start(); await env.trust(w.dir);
  r = await env.decide(w.dir, 'a', 'reject');
  expectErr(r, 409, 'DECIDED_ELSEWHERE');
  expect(r.body.location).toBe('user');
  expect(fs.existsSync(localOf(w.dir)), '写入目标不应被新建').toBe(false);
  // 子场景三
  await env.stop();
  w = begin('t11c');
  env.userSettings({ enableAllProjectMcpServers: true });
  await env.start(); await env.trust(w.dir);
  r = await env.decide(w.dir, 'a', 'reject');
  expect(r.status, `应 200,实际 ${r.status} ${r.text}`).toBe(200);
  expect(r.body).toEqual({ name: 'a', state: 'rejected', via: 'local' });
});

test('T12 SETTINGS_PATH_UNSAFE:.claude 是指向别处的符号链接 / settings.local.json 是符号链接,都 409 且不写任何东西', async () => {
  // 子场景一:.claude 是指向另一目录 Z 的符号链接
  let w = begin('t12a');
  const z = path.join(env.home, `zdir-${uniq()}`); fs.mkdirSync(z);
  fs.symlinkSync(z, path.join(w.dir, '.claude'));
  await env.start(); await env.trust(w.dir);
  let r = await env.decide(w.dir, 'a', 'approve');
  expectErr(r, 409, 'SETTINGS_PATH_UNSAFE');
  expect(fs.existsSync(path.join(z, 'settings.local.json')), 'Z 里不应出现 settings.local.json').toBe(false);
  expect(listFiles(z), 'Z 里不应出现任何文件').toEqual([]);
  // 子场景二:settings.local.json 本身是符号链接(指向根内的另一个文件)
  await env.stop();
  w = begin('t12b');
  const target = path.join(w.dir, '.claude', 'target.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '{"x":1}\n');
  fs.symlinkSync(target, localOf(w.dir));
  const targetBefore = bytes(target);
  await env.start(); await env.trust(w.dir);
  r = await env.decide(w.dir, 'a', 'approve');
  expectErr(r, 409, 'SETTINGS_PATH_UNSAFE');
  expect(fs.lstatSync(localOf(w.dir)).isSymbolicLink(), '链接本身应仍是符号链接').toBe(true);
  expect(fs.readlinkSync(localOf(w.dir)), '链接指向应不变').toBe(target);
  sameBytes(bytes(target), targetBefore, '链接指向的文件应逐字节不变');
});

test('T13 SETTINGS_UNREADABLE:内容是数组 / 列表键不是数组 / .claude 是普通文件,三例都 409 且文件逐字节不变', async () => {
  const w1 = begin('t13');
  const w2 = env.ws('w2'); const w3 = env.ws('w3');
  fs.mkdirSync(path.join(w1.dir, '.claude'), { recursive: true });
  fs.writeFileSync(localOf(w1.dir), '[1,2]');
  fs.mkdirSync(path.join(w2.dir, '.claude'), { recursive: true });
  fs.writeFileSync(localOf(w2.dir), '{"enabledMcpjsonServers":"a"}');
  fs.writeFileSync(path.join(w3.dir, '.claude'), 'i am a plain file\n');
  const before = [bytes(localOf(w1.dir)), bytes(localOf(w2.dir)), bytes(path.join(w3.dir, '.claude'))];
  await env.start();
  for (const w of [w1, w2, w3]) await env.trust(w.dir);
  const g = await env.mcpGet(w1.dir);
  expect(stateOf(g.body, 'a'), '内容是 [1,2] 时 GET 里 a 应为 pending').toEqual({ name: 'a', state: 'pending' });
  for (const w of [w1, w2, w3]) expectErr(await env.decide(w.dir, 'a', 'approve'), 409, 'SETTINGS_UNREADABLE');
  sameBytes(bytes(localOf(w1.dir)), before[0], '内容为 [1,2] 的文件应逐字节不变');
  sameBytes(bytes(localOf(w2.dir)), before[1], '列表键不是数组的文件应逐字节不变');
  sameBytes(bytes(path.join(w3.dir, '.claude')), before[2], '普通文件 .claude 应逐字节不变');
});

test('T14 写入目标只读(chmod 444):500 WRITE_FAILED,文件逐字节不变、权限仍只读,GET 里 a 仍为 pending', async () => {
  const w = begin('t14');
  const f = localOf(w.dir);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{"x":1}');
  fs.chmodSync(f, 0o444);
  const before = bytes(f);
  await env.start(); await env.trust(w.dir);
  expectErr(await env.decide(w.dir, 'a', 'approve'), 500, 'WRITE_FAILED');
  sameBytes(bytes(f), before, '文件应逐字节不变');
  expect(fs.statSync(f).mode & 0o777, '权限仍应为只读').toBe(0o444);
  const g = await env.mcpGet(w.dir);
  expect(stateOf(g.body, 'a'), 'a 仍应为 pending').toEqual({ name: 'a', state: 'pending' });
});

test('T15 其余错误:不在名单 404、decision 非法 400、缺 cwd 400、缺 name 400、未信任工作区 403;都不新建不改动文件', async () => {
  const w = begin('t15');
  const u = env.ws('untrusted', { servers: ['u1'] });
  const wBefore = listFiles(w.dir, ['.git']); const uBefore = listFiles(u.dir, ['.git']);
  const homeBefore = listFiles(env.home, ['work', '.claude-gui']);
  await env.start(); await env.trust(w.dir);
  expectErr(await env.decide(w.dir, 'zzz', 'approve'), 404, 'MCP_NOT_IN_MCPJSON');
  expectErr(await env.decide(w.dir, 'a', 'maybe'), 400, 'INVALID_INPUT');
  expectErr(await env.http('PUT', '/api/mcp-workspace/approval', { name: 'a', decision: 'approve' }), 400, 'INVALID_INPUT');
  expectErr(await env.http('PUT', '/api/mcp-workspace/approval', { cwd: w.dir, decision: 'approve' }), 400, 'INVALID_INPUT');
  expectErr(await env.decide(u.dir, 'u1', 'approve'), 403, 'WORKSPACE_NOT_TRUSTED');
  expect(listFiles(w.dir, ['.git']), '已信任工作区里不应新增文件').toEqual(wBefore);
  expect(listFiles(u.dir, ['.git']), '未信任工作区里不应新增文件').toEqual(uBefore);
  expect(listFiles(env.home, ['work', '.claude-gui']).filter((f) => !homeBefore.includes(f) && /ignore|settings\.local/.test(f)), '家目录里不应出现忽略文件或本地设置').toEqual([]);
});

test('T16 pending 与 rejected 不能启用或看工具清单:PUT enabled:true 与 GET tools 都 409 MCP_NOT_APPROVED、不启动;enabled:false 照常 200', async () => {
  const w = begin('t16');
  writeJson(localOf(w.dir), { disabledMcpjsonServers: ['b'] });
  await env.start(); await env.trust(w.dir);
  const g = await env.mcpGet(w.dir);
  expect([stateOf(g.body, 'a').state, stateOf(g.body, 'b').state], '先决条件:a pending、b rejected').toEqual(['pending', 'rejected']);
  expectErr(await env.http('PUT', '/api/mcp-workspace', { cwd: w.dir, name: 'a', enabled: true }), 409, 'MCP_NOT_APPROVED');
  expectErr(await env.http('PUT', '/api/mcp-workspace', { cwd: w.dir, name: 'b', enabled: true }), 409, 'MCP_NOT_APPROVED');
  expectErr(await env.http('GET', `/api/mcp/a/tools?cwd=${q(w.dir)}`), 409, 'MCP_NOT_APPROVED');
  await sleep(1500);
  notStarted('a'); notStarted('b');
  const off = await env.http('PUT', '/api/mcp-workspace', { cwd: w.dir, name: 'a', enabled: false });
  expect(off.status, `enabled:false 应 200,实际 ${off.status} ${off.text.slice(0, 300)}`).toBe(200);
  // 另起一例:a 已批准、b 为 pending。看 a 的工具清单不返回 409,b 没启动
  await env.stop();
  const w2 = begin('t16b');
  writeJson(localOf(w2.dir), { enabledMcpjsonServers: ['a'] });
  await env.start(); await env.trust(w2.dir);
  const g2 = await env.mcpGet(w2.dir);
  expect([stateOf(g2.body, 'a').state, stateOf(g2.body, 'b').state], '先决条件:a approved、b pending').toEqual(['approved', 'pending']);
  const tools = await env.http('GET', `/api/mcp/a/tools?cwd=${q(w2.dir)}`);
  expect(tools.status, `已批准的 a 看工具清单不应 409,实际 ${tools.status} ${tools.text.slice(0, 300)}`).not.toBe(409);
  expect(tools.body && tools.body.code, 'a 的工具清单不应返回 MCP_NOT_APPROVED').not.toBe('MCP_NOT_APPROVED');
  await sleep(1500);
  notStarted('b', '看 a 的工具清单时,同一工作区 pending 的 b 不应启动');
  // 再起一例:.mcp.json 超过 16 MiB(名单读不全),其中有 u;个人级也有一台同名 u(各写自己的标记)
  await env.stop();
  const w3 = begin('t16c', { servers: [] });
  const hugePath = path.join(w3.dir, '.mcp.json');
  fs.writeFileSync(hugePath, JSON.stringify({ mcpServers: { u: env.srv('u') }, pad: 'x'.repeat(16 * 1024 * 1024 + 4096) }));
  expect(fs.statSync(hugePath).size, '先决条件:文件应超过 16 MiB').toBeGreaterThan(16 * 1024 * 1024);
  env.claudeJsonEdit((o) => { o.mcpServers = { ...(o.mcpServers || {}), u: env.srvTag('personal-u') }; });
  await env.start(); await env.trust(w3.dir);
  const g3 = await env.mcpGet(w3.dir);
  expect(g3.status, `GET 应 200,实际 ${g3.status} ${g3.text.slice(0, 300)}`).toBe(200);
  expect(g3.body.mcpjson.unreadable, '先决条件:该文件应列入 unreadable').toEqual([hugePath]);
  expectErr(await env.http('GET', `/api/mcp/u/tools?cwd=${q(w3.dir)}`), 409, 'MCP_NOT_APPROVED');
  expectErr(await env.http('PUT', '/api/mcp-workspace', { cwd: w3.dir, name: 'u', enabled: true }), 409, 'MCP_NOT_APPROVED');
  await sleep(1500);
  notStarted('u', '名单读不全时 .mcp.json 里的 u 不应启动');
  notStarted('personal-u', '名单读不全时个人级的 u 也不应启动');
});

test('T16d 变体:a 已批准、b 为 pending 且启动命令与 a 完全相同:看 a 的工具清单后只启动一个进程(区分「按名单屏蔽」与「按命令区分」)', async () => {
  // a、b 用同一条启动命令、同一个标记文件(env.srv('shared') 两次):若实现按命令区分,会把 a、b 一起放行(2 行)或一起拦下(0 行);
  // 按名单屏蔽则只放行已批准的 a,标记文件恰好 1 行。
  const w = begin('t16d', { servers: [] });
  writeJson(path.join(w.dir, '.mcp.json'), { mcpServers: { a: env.srv('shared'), b: env.srv('shared') } });
  writeJson(localOf(w.dir), { enabledMcpjsonServers: ['a'] });
  await env.start(); await env.trust(w.dir);
  const g = await env.mcpGet(w.dir);
  expect([stateOf(g.body, 'a').state, stateOf(g.body, 'b').state], '先决条件:a approved、b pending').toEqual(['approved', 'pending']);
  const tools = await env.http('GET', `/api/mcp/a/tools?cwd=${q(w.dir)}`);
  expect(tools.status, `已批准的 a 看工具清单不应 409,实际 ${tools.status} ${tools.text.slice(0, 300)}`).not.toBe(409);
  expect(tools.body && tools.body.code, 'a 的工具清单不应返回 MCP_NOT_APPROVED').not.toBe('MCP_NOT_APPROVED');
  expect(await started('shared'), '已批准的 a 看工具清单时应被启动(标记文件至少 1 行)').toBeTruthy();
  await sleep(3000);
  expect(env.starts('shared').length, `a、b 同命令:只应启动已批准的 a 这一个进程(标记文件恰 1 行),实际 ${env.starts('shared').length} 行`).toBe(1);
});

test('T17 解析不了的 .mcp.json 不启动且列入 unparsable;带 BOM 的照常解析;没有 .mcp.json 的列表全空', async () => {
  const bad = begin('t17');
  fs.writeFileSync(path.join(bad.dir, '.mcp.json'), `{"mcpServers":{"bad1":${JSON.stringify(env.srv('bad1'))},}}`);
  const bom = env.ws('bom', { servers: [] });
  fs.writeFileSync(path.join(bom.dir, '.mcp.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ mcpServers: { bom1: env.srv('bom1') } }))]));
  writeJson(localOf(bom.dir), { enabledMcpjsonServers: ['bom1'] });
  const none = env.ws('none', { servers: [] });
  const huge = env.ws('huge', { servers: [] });
  // 第四个工作区:超过 16 MiB 的合法 JSON 普通文件(用无关字段撑大),其中有服务器 big
  const hugePath = path.join(huge.dir, '.mcp.json');
  fs.writeFileSync(hugePath, JSON.stringify({ mcpServers: { big: env.srv('big') }, pad: 'x'.repeat(16 * 1024 * 1024 + 4096) }));
  expect(fs.statSync(hugePath).size, '先决条件:文件应超过 16 MiB').toBeGreaterThan(16 * 1024 * 1024);
  await env.start();
  for (const w of [bad, bom, none, huge]) await env.trust(w.dir);
  await turn(bad.dir);
  notStarted('bad1', '带尾逗号的 .mcp.json 里的服务器不应启动');
  const gBad = await env.mcpGet(bad.dir);
  expect(gBad.status, `GET 应 200,实际 ${gBad.status} ${gBad.text.slice(0, 300)}`).toBe(200);
  expect(gBad.body.mcpjson.servers).toEqual([]);
  expect(gBad.body.mcpjson.unparsable).toEqual([path.join(bad.dir, '.mcp.json')]);
  await turn(bom.dir);
  expect(await started('bom1'), '带 BOM 且已批准的 bom1 应启动').toBeTruthy();
  const gNone = await env.mcpGet(none.dir);
  expect(gNone.status).toBe(200);
  expect(gNone.body.mcpjson.servers).toEqual([]);
  expect(gNone.body.mcpjson.unparsable).toEqual([]);
  expect(gNone.body.mcpjson.unreadable, '没有 .mcp.json 时 unreadable 也应为空').toEqual([]);
  // 个人级 u 在最后才放进 ~/.claude.json,这样前面几个工作区的会话不会碰到它
  env.claudeJsonEdit((o) => { o.mcpServers = { ...(o.mcpServers || {}), u: env.srv('u') }; });
  await turn(huge.dir);
  const gHuge = await env.mcpGet(huge.dir);
  expect(gHuge.status, `GET 应 200,实际 ${gHuge.status} ${gHuge.text.slice(0, 300)}`).toBe(200);
  expect(gHuge.body.mcpjson.unreadable, '超过 16 MiB 的 .mcp.json 应列入 unreadable').toEqual([hugePath]);
  notStarted('big', '超过上限的 .mcp.json 里的 big 不应启动');
  notStarted('u', '名单列不全时个人级的 u 也不应启动');
});

test('T18 /api/context 与后台派发同样不启动未批准的服务器', async () => {
  const w = begin('t18');
  await env.start(); await env.trust(w.dir);
  const sid = env.seedSession(w.dir, 'R249BT18');
  const ctx = await env.http('GET', `/api/context/${sid}?cwd=${q(w.dir)}`);
  expect(ctx.status, `context 应 200,实际 ${ctx.status} ${ctx.text.slice(0, 300)}`).toBe(200);
  const bg = await env.http('POST', '/api/agents/background/dispatch', { cwd: w.dir, prompt: 'R249BT18 后台任务', description: 'R249BT18', name: 'r249b-bg' });
  expect(bg.status >= 200 && bg.status < 300, `后台派发应成功受理,实际 ${bg.status} ${bg.text.slice(0, 300)}`).toBe(true);
  expect(await waitFor(() => env.sessionCalls(w.dir).length >= 1, 30_000, 300), '先决条件:应有命令行在该工作区里被拉起').toBeTruthy();
  await sleep(5000);
  notStarted('a'); notStarted('b');
});

test('T18b 正向对照:已批准的 a 在 /api/context 与后台派发里会启动,未批准的 b 仍不启动(与 T18 成对,证明拦截真的生效)', async () => {
  const w = begin('t18b');
  writeJson(localOf(w.dir), { enabledMcpjsonServers: ['a'] });
  await env.start(); await env.trust(w.dir);
  const sid = env.seedSession(w.dir, 'R249BT18B');
  const g = await env.mcpGet(w.dir);
  expect([stateOf(g.body, 'a').state, stateOf(g.body, 'b').state], '先决条件:a approved、b pending').toEqual(['approved', 'pending']);
  const ctx = await env.http('GET', `/api/context/${sid}?cwd=${q(w.dir)}`);
  expect(ctx.status, `context 应 200,实际 ${ctx.status} ${ctx.text.slice(0, 300)}`).toBe(200);
  expect(await started('a'), '/api/context 之后:已批准的 a 应启动(标记文件至少 1 行)').toBeTruthy();
  await sleep(2000);
  const afterCtx = env.starts('a').length;
  notStarted('b', '/api/context 之后:未批准的 b 不应启动');
  const bg = await env.http('POST', '/api/agents/background/dispatch', { cwd: w.dir, prompt: 'R249BT18B 后台任务', description: 'R249BT18B', name: 'r249b-bg' });
  expect(bg.status >= 200 && bg.status < 300, `后台派发应成功受理,实际 ${bg.status} ${bg.text.slice(0, 300)}`).toBe(true);
  expect(await waitFor(() => env.starts('a').length > afterCtx, 30_000, 300), `后台派发之后:已批准的 a 应再启动一次(派发前 ${afterCtx} 行,现 ${env.starts('a').length} 行)`).toBeTruthy();
  await sleep(2000);
  notStarted('b', '后台派发之后:未批准的 b 仍不应启动');
});

test('T19 全局 git 忽略行:默认写 ~/.config/git/ignore 恰一行且不重复;有 core.excludesFile 时写它;不在 git 里不碰任何忽略文件', async () => {
  const lineCount = (f) => fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.length > 0);
  // 子场景一:默认位置,批准两台后仍只有一行
  let w = begin('t19a');
  const defaultIgnore = () => path.join(env.home, '.config', 'git', 'ignore');
  await env.start(); await env.trust(w.dir);
  expect((await env.decide(w.dir, 'a', 'approve')).status).toBe(200);
  expect(fs.existsSync(defaultIgnore()), '~/.config/git/ignore 应被新建').toBe(true);
  expect(lineCount(defaultIgnore())).toEqual([IGNORE_LINE]);
  expect((await env.decide(w.dir, 'b', 'approve')).status).toBe(200);
  expect(lineCount(defaultIgnore()), '再批准 b 后该行仍只有一行').toEqual([IGNORE_LINE]);
  // 子场景二:~/.gitconfig 指定了 core.excludesFile
  await env.stop();
  w = begin('t19b');
  fs.writeFileSync(path.join(env.home, '.gitconfig'), '[core]\n\texcludesFile = ~/my-ignore\n');
  await env.start(); await env.trust(w.dir);
  expect((await env.decide(w.dir, 'a', 'approve')).status).toBe(200);
  expect(fs.existsSync(path.join(env.home, 'my-ignore')), '~/my-ignore 应被新建').toBe(true);
  expect(lineCount(path.join(env.home, 'my-ignore'))).toEqual([IGNORE_LINE]);
  expect(fs.existsSync(path.join(env.home, '.config', 'git', 'ignore')), '~/.config/git/ignore 不应出现').toBe(false);
  // 子场景三:不在 git 里
  await env.stop();
  begin('t19c');
  const x = env.ws('nogit', { useGit: false });
  await env.start(); await env.trust(x.dir);
  const r = await env.decide(x.dir, 'a', 'approve');
  expect(r.status, `应 200,实际 ${r.status} ${r.text}`).toBe(200);
  expect(r.body).toEqual({ name: 'a', state: 'approved', via: 'local' });
  expect(fs.existsSync(path.join(env.home, '.config')), '家目录下不应出现 .config').toBe(false);
  expect(listFiles(env.home, ['work', '.claude', '.claude-gui']).filter((f) => /ignore/.test(f)), '家目录下不应出现任何忽略文件').toEqual([]);
});

test('T24 与命令行一致:六种状态的服务器,GET 的 state 与真实 claude mcp list 逐台对应', async () => {
  const names = ['s1', 's2', 's3', 's4', 's5', 's6'];
  const w = begin('t24', { servers: names, sub: 'pkg' });
  const S = w.sub; const R = w.dir;
  env.userSettings({ enabledMcpjsonServers: ['s2'] });
  writeJson(localOf(S), { disabledMcpjsonServers: ['s3'] });
  writeJson(localOf(R), { enabledMcpjsonServers: ['s4'] });
  await env.start(); await env.trust(S);
  env.claudeJsonEdit((o) => {
    o.projects = o.projects || {};
    o.projects[S] = { ...(o.projects[S] || {}), enabledMcpjsonServers: ['s5'] };
    o.projects[R] = { ...(o.projects[R] || {}), enabledMcpjsonServers: ['s6'] };
  });
  const g = await env.mcpGet(S);
  expect(g.status, `GET 应 200,实际 ${g.status} ${g.text.slice(0, 300)}`).toBe(200);
  const gotState = names.map((n) => (stateOf(g.body, n) || {}).state);
  // s5 的记录按工作区子目录真实路径存放,命令行只认根的键,所以应为 pending
  expect(gotState, 'GET 的六台状态').toEqual(['pending', 'approved', 'rejected', 'approved', 'pending', 'approved']);
  const cli = env.cli(['mcp', 'list'], S);
  expect(cli.code, `claude mcp list 应退出 0:${cli.err}`).toBe(0);
  // 判据(命令行 2.1.341):pending 的那一行含 Pending approval;rejected 的不出现在列表里;approved 的在列表里且不含 Pending approval
  const lineOf = (n) => cli.out.split('\n').find((l) => l.startsWith(`${n}:`));
  names.forEach((n, i) => {
    const line = lineOf(n);
    if (gotState[i] === 'pending') {
      expect(line, `${n}(pending)应在 mcp list 里:${cli.out}`).toBeDefined();
      expect(line, `${n}(pending)那一行应含 Pending approval`).toContain('Pending approval');
    } else if (gotState[i] === 'rejected') {
      expect(line, `${n}(rejected)不应出现在 mcp list 里:${cli.out}`).toBeUndefined();
    } else {
      expect(line, `${n}(approved)应在 mcp list 里:${cli.out}`).toBeDefined();
      expect(line, `${n}(approved)那一行不应含 Pending approval`).not.toContain('Pending approval');
    }
  });
});
