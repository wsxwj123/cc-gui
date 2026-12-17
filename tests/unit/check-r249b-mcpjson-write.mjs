// r249b:PUT /api/mcp-workspace/approval 的写入(server/services/mcpjson-approval.js 的 decideMcpjson;接口 3.1、主会话定稿补充第 8、9 条)。
// 两项没有验收用例、由本单测覆盖:读后到 rename 前文件被改、重做 3 次仍冲突 → SETTINGS_BUSY;只用 rename 写、硬链接的原文件不受影响。
// 另测:冲突一次后重做成功、目录不可写 → WRITE_FAILED 且文件不变、DECIDED_ELSEWHERE、全局 git 忽略行(读配置用替身,不起 git)。
// 信任判定用替身(opts.trustOf),不起命令行。用 node:test 写;直接 `node tests/unit/check-r249b-mcpjson-write.mjs` 运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249b-write-')));
const HOME = path.join(ROOT, 'home');
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
const M = await import('../../server/services/mcpjson-approval.js');

const write = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); };
const readJ = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
let seq = 0;
/** 家目录下的工作区(路径门禁只认家目录内的路径),.mcp.json 里有 a、b。 */
function ws(opts = {}) {
  const d = path.join(HOME, 'work', `w${seq += 1}`);
  write(path.join(d, '.mcp.json'), { mcpServers: { a: { command: 'node' }, b: { command: 'node' } } });
  return { dir: d, local: path.join(d, '.claude', 'settings.local.json'), ...opts };
}
const noIgnore = { readConfig: async () => { throw new Error('不应读全局配置'); }, home: HOME };
const run = (w, name, decision, extra = {}) => M.decideMcpjson({ cwd: w.dir, name, decision }, {
  trustOf: async (cwd) => ({ trusted: true, directory: fs.realpathSync(cwd), root: w.root || fs.realpathSync(cwd), inGit: !!w.inGit }),
  env: { HOME }, home: HOME, ignore: noIgnore, ...extra,
});
const rejects = async (p, code, status) => {
  await assert.rejects(p, (e) => { assert.equal(e.code, code); assert.equal(e.status, status); assert.equal(e.body.code, code); return true; });
};

test('新建写入目标:只含这一个列表键;返回 approved/local;不在 git 里不碰忽略文件', async () => {
  const w = ws();
  assert.deepEqual(await run(w, 'a', 'approve'), { name: 'a', state: 'approved', via: 'local' });
  assert.deepEqual(readJ(w.local), { enabledMcpjsonServers: ['a'] });
  assert.deepEqual(await run(w, 'a', 'reject'), { name: 'a', state: 'rejected', via: 'local' });
  assert.deepEqual(readJ(w.local), { enabledMcpjsonServers: [], disabledMcpjsonServers: ['a'] });
  assert.deepEqual(await run(w, 'a', 'revoke'), { name: 'a', state: 'pending' });
  assert.equal(fs.existsSync(path.join(HOME, '.config')), false);
});

test('只用 rename 写:硬链接的原文件逐字节不变,写入目标换成新文件', async () => {
  const w = ws();
  const original = '{"permissions":{"allow":["Bash(ls)"]},"x":1}\n';
  write(w.local, original);
  const twin = path.join(w.dir, 'twin.json');
  fs.linkSync(w.local, twin);
  const inoBefore = fs.statSync(twin).ino;
  assert.equal((await run(w, 'a', 'approve')).state, 'approved');
  assert.equal(fs.readFileSync(twin, 'utf8'), original);
  assert.equal(fs.statSync(twin).ino, inoBefore);
  assert.notEqual(fs.statSync(w.local).ino, inoBefore);
  assert.deepEqual(readJ(w.local), { permissions: { allow: ['Bash(ls)'] }, x: 1, enabledMcpjsonServers: ['a'] });
});

test('读后到 rename 前文件被改:重做 3 次仍冲突 → SETTINGS_BUSY,文件留在别人写的内容,临时文件不留', async () => {
  const w = ws();
  write(w.local, '{"x":0}');
  let calls = 0;
  await rejects(run(w, 'a', 'approve', { beforeRename: async () => { calls += 1; fs.writeFileSync(w.local, JSON.stringify({ x: calls, pad: 'y'.repeat(calls) })); } }), 'SETTINGS_BUSY', 409);
  assert.equal(calls, M.MAX_REDO + 1);
  assert.deepEqual(readJ(w.local), { x: calls, pad: 'y'.repeat(calls) });
  assert.deepEqual(fs.readdirSync(path.dirname(w.local)).filter((f) => f.endsWith('.tmp')), []);
});

test('冲突一次后重做:按别人改过的内容再改,两边的改动都在', async () => {
  const w = ws();
  write(w.local, '{"x":0}');
  let calls = 0;
  const r = await run(w, 'b', 'reject', { beforeRename: async () => { calls += 1; if (calls === 1) fs.writeFileSync(w.local, '{"x":0,"other":true}'); } });
  assert.deepEqual(r, { name: 'b', state: 'rejected', via: 'local' });
  assert.equal(calls, 2);
  assert.deepEqual(readJ(w.local), { x: 0, other: true, disabledMcpjsonServers: ['b'] });
});

test('目录不可写(文件本身可写):WRITE_FAILED,文件逐字节不变', { skip: process.getuid?.() === 0 }, async () => {
  const w = ws();
  write(w.local, '{"x":1}');
  const before = fs.readFileSync(w.local);
  fs.chmodSync(path.dirname(w.local), 0o555);
  try {
    await rejects(run(w, 'a', 'approve'), 'WRITE_FAILED', 500);
    assert.equal(Buffer.compare(fs.readFileSync(w.local), before), 0);
  } finally { fs.chmodSync(path.dirname(w.local), 0o755); }
});

test('新建 .claude 后写入失败:新建的目录清掉,不留任何东西', { skip: process.getuid?.() === 0 }, async () => {
  const w = ws();
  const blocked = path.join(HOME, 'work', `ro${seq += 1}`);
  write(path.join(blocked, '.mcp.json'), { mcpServers: { a: {} } });
  fs.chmodSync(blocked, 0o555);
  try {
    await rejects(run({ ...w, dir: blocked }, 'a', 'approve'), 'WRITE_FAILED', 500);
    assert.equal(fs.existsSync(path.join(blocked, '.claude')), false);
  } finally { fs.chmodSync(blocked, 0o755); }
});

test('DECIDED_ELSEWHERE:批准看别处的拒绝、拒绝看别处的批准列表(enableAll 不算);撤销不报', async () => {
  const w = ws();
  write(path.join(w.dir, '.claude', 'settings.json'), { disabledMcpjsonServers: ['a'], enabledMcpjsonServers: ['b'], enableAllProjectMcpServers: true });
  await assert.rejects(run(w, 'a', 'approve'), (e) => e.code === 'DECIDED_ELSEWHERE' && e.status === 409 && e.body.location === 'project');
  await assert.rejects(run(w, 'b', 'reject'), (e) => e.code === 'DECIDED_ELSEWHERE' && e.body.location === 'project');
  assert.equal(fs.existsSync(w.local), false);
  assert.deepEqual(await run(w, 'a', 'revoke'), { name: 'a', state: 'rejected', via: 'project' });
  // 仓库子目录:根的本地设置是写入目标,工作区自己的本地设置算别处
  const root = ws();
  const sub = path.join(root.dir, 'pkg');
  write(path.join(sub, '.claude', 'settings.local.json'), { disabledMcpjsonServers: ['a'] });
  await assert.rejects(run({ dir: sub, root: root.dir }, 'a', 'approve'), (e) => e.body.location === 'local');
  assert.deepEqual(await run({ dir: sub, root: root.dir }, 'b', 'approve'), { name: 'b', state: 'approved', via: 'root-local' });
  assert.deepEqual(readJ(root.local), { enabledMcpjsonServers: ['b'] });
});

test('其余错误:INVALID_INPUT、MCP_NOT_IN_MCPJSON、未信任 403、路径不安全与读不出', async () => {
  const w = ws();
  await rejects(run(w, 'a', 'maybe'), 'INVALID_INPUT', 400);
  await rejects(M.decideMcpjson({ name: 'a', decision: 'approve' }), 'INVALID_INPUT', 400);
  await rejects(run(w, 'zzz', 'approve'), 'MCP_NOT_IN_MCPJSON', 404);
  await rejects(M.decideMcpjson({ cwd: w.dir, name: 'a', decision: 'approve' }, { trustOf: async (c) => ({ trusted: false, directory: c, root: c }) }), 'WORKSPACE_NOT_TRUSTED', 403);
  const z = path.join(HOME, `z${seq += 1}`); fs.mkdirSync(z);
  fs.symlinkSync(z, path.join(w.dir, '.claude'));
  await rejects(run(w, 'a', 'approve'), 'SETTINGS_PATH_UNSAFE', 409);
  assert.deepEqual(fs.readdirSync(z), []);
  const w2 = ws();
  write(path.join(w2.dir, '.claude', 'real.json'), '{}');
  fs.symlinkSync(path.join(w2.dir, '.claude', 'real.json'), w2.local);
  await rejects(run(w2, 'a', 'approve'), 'SETTINGS_PATH_UNSAFE', 409);
  const w3 = ws();
  write(w3.local, '[1,2]');
  await rejects(run(w3, 'a', 'approve'), 'SETTINGS_UNREADABLE', 409);
  assert.equal(fs.readFileSync(w3.local, 'utf8'), '[1,2]');
});

test('全局 git 忽略行:默认 ~/.config/git/ignore、只追加一次;core.excludesFile 的 ~/ 展开;相对路径不写;根在 git 里才写', async () => {
  const h = path.join(ROOT, `ig${seq += 1}`); fs.mkdirSync(h);
  const unset = { home: h, readConfig: async () => null };
  assert.deepEqual(await M.ensureGlobalIgnoreLine(unset), { file: path.join(h, '.config', 'git', 'ignore'), appended: true });
  assert.deepEqual(await M.ensureGlobalIgnoreLine(unset), { file: path.join(h, '.config', 'git', 'ignore'), appended: false });
  assert.equal(fs.readFileSync(path.join(h, '.config', 'git', 'ignore'), 'utf8'), `${M.IGNORE_LINE}\n`);
  write(path.join(h, 'my-ignore'), 'node_modules');
  assert.equal((await M.ensureGlobalIgnoreLine({ home: h, readConfig: async () => '~/my-ignore' })).appended, true);
  assert.equal(fs.readFileSync(path.join(h, 'my-ignore'), 'utf8'), `node_modules\n${M.IGNORE_LINE}\n`);
  assert.deepEqual(await M.ensureGlobalIgnoreLine({ home: h, readConfig: async () => 'rel/ignore' }), { file: null, appended: false });
  const w = ws({ inGit: true });
  const h2 = path.join(ROOT, `ig${seq += 1}`); fs.mkdirSync(h2);
  await run(w, 'a', 'approve', { ignore: { home: h2, readConfig: async () => null } });
  assert.equal(fs.readFileSync(path.join(h2, '.config', 'git', 'ignore'), 'utf8'), `${M.IGNORE_LINE}\n`);
  // 读全局配置出错:批准照样成功,不写忽略文件
  const h3 = path.join(ROOT, `ig${seq += 1}`); fs.mkdirSync(h3);
  assert.equal((await run(w, 'b', 'approve', { ignore: { home: h3, readConfig: async () => { throw new Error('git 不可用'); } } })).state, 'approved');
  assert.deepEqual(fs.readdirSync(h3), []);
});
