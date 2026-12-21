// r249b:工作区 .mcp.json 名单与批准判定(server/services/mcpjson-approval.js 的读取与判定部分;接口第 1 节)。
// 只读临时目录里的夹具,不起命令行、不做信任探测(mcpjsonStatus 一律传入信任判定 info)。
// 用 node:test 写;直接 `node tests/unit/check-r249b-mcpjson-judge.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249b-judge-')));
process.env.HOME = path.join(ROOT, 'home');
process.env.USERPROFILE = process.env.HOME;
delete process.env.CLAUDE_CONFIG_DIR;
fs.mkdirSync(path.join(process.env.HOME, '.claude'), { recursive: true });
const M = await import('../../server/services/mcpjson-approval.js');

const HOME = process.env.HOME;
const ENV = { HOME };
const write = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v)); };
const mcp = (...names) => ({ mcpServers: Object.fromEntries(names.map((n) => [n, { command: 'node', args: [] }])) });
let seq = 0;
const mkdir = (name) => { const d = path.join(ROOT, 'work', `${name}-${seq += 1}`); fs.mkdirSync(d, { recursive: true }); return d; };

test('parseMcpjson:去 BOM;不合法、顶层或 mcpServers 不是对象 → null;没有 mcpServers → {}', () => {
  assert.deepEqual(Object.keys(M.parseMcpjson(`\uFEFF${JSON.stringify(mcp('a'))}`)), ['a']);
  assert.equal(M.parseMcpjson('{"mcpServers":{"a":{}},}'), null); // 尾逗号
  assert.equal(M.parseMcpjson('// c\n{}'), null); // 注释
  assert.equal(M.parseMcpjson('[1]'), null);
  assert.equal(M.parseMcpjson('{"mcpServers":[]}'), null);
  assert.equal(M.parseMcpjson(''), null);
  assert.deepEqual(M.parseMcpjson('{"x":1}'), {});
});

test('readMcpjsonList:逐级向上、就近优先、同名只算一台;解析不了的记真实路径;不存在的不算', async () => {
  const x = mkdir('x');
  const y = path.join(x, 'Y', 'Z');
  fs.mkdirSync(y, { recursive: true });
  write(path.join(x, '.mcp.json'), mcp('up', 'dup'));
  write(path.join(x, 'Y', '.mcp.json'), '{"mcpServers":{"bad":{}},}');
  write(path.join(y, '.mcp.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(mcp('near', 'dup', 'my.srv x')))]));
  const r = await M.readMcpjsonList(y);
  assert.deepEqual(r.names.slice(0, 4), ['near', 'dup', 'my.srv x', 'up']);
  assert.equal(r.names.filter((n) => n === 'dup').length, 1);
  assert.ok(r.unparsable.includes(path.join(x, 'Y', '.mcp.json')));
  assert.ok(!r.names.includes('bad'));
  const none = mkdir('none');
  const n = await M.readMcpjsonList(none);
  assert.ok(!n.unparsable.some((f) => f.startsWith(none)));
});

test('readMcpjsonList:.mcp.json 是目录 → 按没有处理;超过上限、读取出错(权限不足)→ 列在 unreadable,不算 unparsable', async () => {
  const d = mkdir('dirjson');
  fs.mkdirSync(path.join(d, '.mcp.json'));
  const rd = await M.readMcpjsonList(d);
  assert.ok(!rd.unparsable.includes(path.join(d, '.mcp.json')) && !rd.unreadable.includes(path.join(d, '.mcp.json')));
  const big = mkdir('big');
  const fd = fs.openSync(path.join(big, '.mcp.json'), 'w');
  fs.ftruncateSync(fd, M.MCPJSON_LIST_MAX_BYTES + 1); fs.closeSync(fd);
  const r = await M.readMcpjsonList(big);
  assert.ok(r.unreadable.includes(path.join(big, '.mcp.json')));
  assert.ok(!r.unparsable.includes(path.join(big, '.mcp.json')));
  if (process.getuid?.() !== 0) {
    const locked = mkdir('locked');
    write(path.join(locked, '.mcp.json'), { mcpServers: { hidden: {} } });
    fs.chmodSync(path.join(locked, '.mcp.json'), 0o000);
    try {
      const rl = await M.readMcpjsonList(locked);
      assert.deepEqual([rl.unreadable.includes(path.join(locked, '.mcp.json')), rl.names.includes('hidden'), rl.unparsable.includes(path.join(locked, '.mcp.json'))], [true, false, false]);
    } finally { fs.chmodSync(path.join(locked, '.mcp.json'), 0o644); }
  }
});

test('readMcpjsonList:命名管道(含指向它的链接)、字符设备、不是有效 UTF-8(含 UTF-16 BOM)→ unreadable;目录(含指向目录的链接)仍按没有;有效 UTF-8 而 JSON 坏 → unparsable', async () => {
  const listOf = (d) => Promise.race([M.readMcpjsonList(d), new Promise((_, rej) => setTimeout(() => rej(new Error(`读名单阻塞:${d}`)), 5000).unref())]);
  const verdict = async (d, real) => { const r = await listOf(d); return [r.unreadable.includes(real), r.unparsable.includes(real)]; };
  if (process.platform !== 'win32') {
    const fifo = mkdir('fifo');
    const pipe = path.join(fifo, '.mcp.json');
    execFileSync('mkfifo', [pipe]);
    const viaLink = mkdir('fifo-link');
    fs.symlinkSync(pipe, path.join(viaLink, '.mcp.json'));
    const dev = mkdir('chardev');
    fs.symlinkSync('/dev/null', path.join(dev, '.mcp.json'));
    assert.deepEqual(await verdict(fifo, pipe), [true, false], '命名管道');
    assert.deepEqual(await verdict(viaLink, pipe), [true, false], '指向命名管道的链接');
    assert.deepEqual(await verdict(dev, '/dev/null'), [true, false], '字符设备');
    const dirLink = mkdir('dir-link');
    fs.mkdirSync(path.join(dirLink, 'real-dir'));
    fs.symlinkSync(path.join(dirLink, 'real-dir'), path.join(dirLink, '.mcp.json'));
    assert.deepEqual(await verdict(dirLink, path.join(dirLink, 'real-dir')), [false, false], '指向目录的链接按没有');
  }
  const body = JSON.stringify(mcp('u16'));
  const cases = [
    ['utf16le', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')])],
    ['utf16be', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(body, 'utf16le').swap16()])],
    ['badutf8', Buffer.concat([Buffer.from('{"mcpServers":{"a'), Buffer.from([0xc3, 0x28]), Buffer.from('":{},"ok":{}}}')])],
  ];
  for (const [label, bytes] of cases) {
    const d = mkdir(label);
    write(path.join(d, '.mcp.json'), bytes);
    const r = await listOf(d);
    assert.deepEqual([r.unreadable.includes(path.join(d, '.mcp.json')), r.unparsable.includes(path.join(d, '.mcp.json')), r.names.includes('u16') || r.names.includes('ok')], [true, false, false], label);
  }
  // 有效 UTF-8(多字节字符、UTF-8 BOM)照常列名字;有效 UTF-8 而 JSON 坏的仍归 unparsable
  const ok = mkdir('utf8ok');
  write(path.join(ok, '.mcp.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(mcp('名字 ü')))]));
  const rOk = await listOf(ok);
  assert.deepEqual([rOk.names.includes('名字 ü'), rOk.unreadable.includes(path.join(ok, '.mcp.json'))], [true, false]);
  const broken = mkdir('utf8broken');
  write(path.join(broken, '.mcp.json'), '{"mcpServers":{"名字":{}},}');
  assert.deepEqual(await verdict(broken, path.join(broken, '.mcp.json')), [false, true]);
});

test('recordsOf:列表键不是数组、顶层不是对象 → null;enableAll 只认 true', () => {
  assert.equal(M.recordsOf([1, 2]), null);
  assert.equal(M.recordsOf({ enabledMcpjsonServers: 'a' }), null);
  assert.equal(M.recordsOf({ disabledMcpjsonServers: {} }), null);
  const r = M.recordsOf({ enabledMcpjsonServers: ['a', 1], enableAllProjectMcpServers: 'true' });
  assert.deepEqual([...r.enabled], ['a']);
  assert.equal(r.all, false);
});

test('projectEntry:精确键;Windows 不分大小写、分隔符统一;其他平台不放宽', () => {
  const p = { '/r/W': { x: 1 }, 'C:/Users/Me/Proj': { y: 2 } };
  assert.deepEqual(M.projectEntry(p, '/r/W', 'darwin'), { x: 1 });
  assert.equal(M.projectEntry(p, '/r/w', 'darwin'), undefined);
  assert.deepEqual(M.projectEntry(p, 'c:\\users\\me\\proj', 'win32'), { y: 2 });
  assert.equal(M.projectEntry({ ['__proto__']: 1 }, 'toString', 'darwin'), undefined);
});

test('readLocations + stateFrom:顺序 user、project、local、root-local、legacy;拒绝优先;enableAll;读不出的按无记录', async () => {
  const root = mkdir('repo');
  const ws = path.join(root, 'pkg');
  fs.mkdirSync(ws);
  write(path.join(HOME, '.claude', 'settings.json'), { enabledMcpjsonServers: ['s2'], disabledMcpjsonServers: ['s7'] });
  write(path.join(ws, '.claude', 'settings.local.json'), { disabledMcpjsonServers: ['s3'] });
  write(path.join(root, '.claude', 'settings.local.json'), { enabledMcpjsonServers: ['s4', 's7'] });
  write(path.join(root, '.claude', 'settings.json'), { enabledMcpjsonServers: ['s1'] }); // 主仓根的共享设置不算
  write(path.join(HOME, '.claude.json'), { projects: { [ws]: { enabledMcpjsonServers: ['s5'] }, [root]: { enabledMcpjsonServers: ['s6'] } } });
  const loc = await M.readLocations(ws, root, { env: ENV, home: HOME });
  assert.equal(loc.target, 'root-local');
  assert.deepEqual(loc.list.map(([l]) => l), ['user', 'project', 'local', 'root-local', 'legacy']);
  const st = (n) => M.stateFrom(n, loc.list);
  assert.deepEqual(st('s1'), { state: 'pending' });
  assert.deepEqual(st('s2'), { state: 'approved', via: 'user' });
  assert.deepEqual(st('s3'), { state: 'rejected', via: 'local' });
  assert.deepEqual(st('s4'), { state: 'approved', via: 'root-local' });
  assert.deepEqual(st('s5'), { state: 'pending' }); // 按子目录记的旧位置条目命令行不读,不算
  assert.deepEqual(st('s6'), { state: 'approved', via: 'legacy' });
  assert.deepEqual(st('s7'), { state: 'rejected', via: 'user' }); // 拒绝压过别处的批准
  // 根就是工作区:那份本地设置记为 local,不单列 root-local;legacy 只一条
  const same = await M.readLocations(root, root, { env: ENV, home: HOME });
  assert.equal(same.target, 'local');
  assert.deepEqual(same.list.map(([l]) => l), ['user', 'project', 'local', 'legacy']);
  assert.deepEqual(M.stateFrom('s4', same.list), { state: 'approved', via: 'local' });
  // enableAll(工作区共享设置)+ 本地拒绝;坏的本地设置按无记录
  const w = mkdir('w');
  write(path.join(w, '.claude', 'settings.json'), { enableAllProjectMcpServers: true });
  write(path.join(w, '.claude', 'settings.local.json'), '{"disabledMcpjsonServers":["b"],}');
  fs.rmSync(path.join(HOME, '.claude', 'settings.json'));
  const l2 = await M.readLocations(w, w, { env: ENV, home: HOME });
  assert.deepEqual(M.stateFrom('a', l2.list), { state: 'approved', via: 'project' });
  assert.deepEqual(M.stateFrom('b', l2.list), { state: 'approved', via: 'project' });
  // CLAUDE_CONFIG_DIR 为相对路径:个人设置按读不出
  write(path.join(HOME, '.claude', 'settings.json'), { enabledMcpjsonServers: ['z'] });
  const rel = await M.readLocations(w, w, { env: { CLAUDE_CONFIG_DIR: 'rel/dir' }, home: HOME });
  assert.equal(rel.list[0][1], null);
});

test('mcpjsonStatus:已信任按设置判定、pending 不带 via;未信任 state 一律 untrusted', async () => {
  const w = mkdir('status');
  write(path.join(w, '.mcp.json'), mcp('a', 'b'));
  write(path.join(w, '.claude', 'settings.local.json'), { enabledMcpjsonServers: ['a'] });
  const trusted = await M.mcpjsonStatus(w, { info: { trusted: true, directory: w, root: w, inGit: true }, env: ENV, home: HOME });
  assert.equal(trusted.target, 'local');
  // r249-14:servers 条目形状保持 {name,state,via?} 不变(既有验收套件按精确结构断言),命令信息另放 commands。
  assert.deepEqual(trusted.servers.filter((s) => s.name === 'a' || s.name === 'b'), [
    { name: 'a', state: 'approved', via: 'local' },
    { name: 'b', state: 'pending' },
  ]);
  assert.ok(!Object.hasOwn(trusted.servers.find((s) => s.name === 'b'), 'via'));
  assert.deepEqual(trusted.commands, { a: { command: 'node', args: [] }, b: { command: 'node', args: [] } });
  const un = await M.mcpjsonStatus(w, { info: { trusted: false, directory: w, root: w } });
  assert.deepEqual(un.servers.filter((s) => s.name === 'a' || s.name === 'b'), [{ name: 'a', state: 'untrusted' }, { name: 'b', state: 'untrusted' }]);
  assert.equal(un.trusted, false);
  assert.ok(!Object.hasOwn(un, 'commands'), '未信任分支输出形状不变');
});

test('r249-14:mcpjsonStatus.commands 按名字给 command 与 args(就近定义生效;畸形值不带出;无命令的不列)', async () => {
  const parent = mkdir('cmd-parent');
  const w = path.join(parent, 'child');
  fs.mkdirSync(w, { recursive: true });
  write(path.join(parent, '.mcp.json'), { mcpServers: {
    up: { command: 'parent-cmd', args: ['-p'] },
  } });
  write(path.join(w, '.mcp.json'), `{"mcpServers":{
    "up":{"command":"npx","args":["-y","pkg","--flag","has space"]},
    "http":{"type":"http","url":"https://x.invalid/mcp"},
    "weird":{"command":42,"args":"not-array"},
    "mixed":{"command":"node","args":["a",7,null,"b"]},
    "nulled":null,
    "__proto__":{"command":"proto-cmd","args":[]}
  }}`);
  const st = await M.mcpjsonStatus(w, { info: { trusted: true, directory: w, root: w, inGit: true }, env: ENV, home: HOME });
  assert.deepEqual(st.servers.filter((s) => ['up', 'http', 'weird', 'mixed', 'nulled'].includes(s.name)), [
    { name: 'up', state: 'pending' }, { name: 'http', state: 'pending' }, { name: 'weird', state: 'pending' }, { name: 'mixed', state: 'pending' }, { name: 'nulled', state: 'pending' },
  ], 'servers 条目不多带键');
  assert.deepEqual(st.commands.up, { command: 'npx', args: ['-y', 'pkg', '--flag', 'has space'] }, '同名以最近一份 .mcp.json 为准');
  assert.deepEqual(st.commands.http, { url: 'https://x.invalid/mcp' }, 'r262(R249-27): http/sse 型服务器在 commands 带出 url');
  assert.ok(!Object.hasOwn(st.commands, 'weird'), '非字符串 command 与非数组 args 不列');
  assert.ok(!Object.hasOwn(st.commands, 'nulled'), '定义不是对象不列');
  assert.deepEqual(st.commands.mixed, { command: 'node', args: ['a', 'b'] }, 'args 只保留字符串项');
  assert.ok(Object.hasOwn(st.commands, '__proto__'), '名字为 __proto__ 的按自有属性保存');
  assert.deepEqual(Object.getOwnPropertyDescriptor(st.commands, '__proto__').value, { command: 'proto-cmd', args: [] });
  assert.equal(Object.getPrototypeOf(st.commands), Object.prototype, '不得改写 commands 原型');
});

test('isMcpjsonNotApproved:名单读不全 → 任何名字都回 unreadable;pending、rejected、判定出错 → not-approved;已批准、不在名单、未信任、路径不合规 → false', async () => {
  // 路径门禁只放行家目录内的路径:夹具工作区建在隔离家目录里
  const w = path.join(HOME, 'ws', 'deny');
  write(path.join(w, '.mcp.json'), mcp('a', 'b', 'c'));
  write(path.join(w, '.claude', 'settings.local.json'), { enabledMcpjsonServers: ['a'], disabledMcpjsonServers: ['b'] });
  const trusted = async (p) => ({ trusted: true, directory: p, root: p, inGit: false });
  const judge = (name, trustOf = trusted, cwd = w) => M.isMcpjsonNotApproved(cwd, name, { trustOf });
  assert.deepEqual([await judge('a'), await judge('b'), await judge('c'), await judge('zzz')], [false, 'not-approved', 'not-approved', false]);
  assert.equal(await judge('c', async (p) => ({ trusted: false, directory: p, root: p })), false, '未信任交给后续检查回 403');
  assert.equal(await judge('c', async () => { throw new Error('probe failed'); }), false, '信任判定出错按未信任');
  assert.equal(await judge('a', async () => ({ trusted: true, get directory() { throw new Error('boom'); } })), 'not-approved', '判定出错按未批准');
  assert.equal(await judge('c', trusted, 'relative/dir'), false, '路径不合规交给后续检查');
  // 上级目录里有一份超过上限的 .mcp.json:已批准的 a、名单外的个人级名字都不放行
  const big = path.join(HOME, 'ws', 'deny-big');
  const sub = path.join(big, 'sub');
  write(path.join(sub, '.mcp.json'), mcp('a'));
  write(path.join(sub, '.claude', 'settings.local.json'), { enabledMcpjsonServers: ['a'] });
  const fd = fs.openSync(path.join(big, '.mcp.json'), 'w');
  fs.ftruncateSync(fd, M.MCPJSON_LIST_MAX_BYTES + 1); fs.closeSync(fd);
  assert.deepEqual([await judge('a', trusted, sub), await judge('personal-u', trusted, sub)], ['unreadable', 'unreadable']);
  assert.deepEqual([M.notApprovedBody('unreadable').code, M.notApprovedBody('not-approved').code], ['MCP_NOT_APPROVED', 'MCP_NOT_APPROVED']);
  assert.match(M.notApprovedBody('unreadable').error, /无法完整读取/);
  assert.match(M.notApprovedBody('not-approved').error, /未批准或已拒绝/);
});
