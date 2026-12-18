// r249a 信任模块单测:写命令行配置(锁、临时文件 + rename、链接保留、不是 JSON、不存在)、expectRoot 不符、版本门槛与 git 安全子命令。
// 家目录指向临时目录(在导入被测模块之前设好),不碰真实 ~/.claude.json。
// 用 node:test 写;直接 `node tests/unit/check-r249a-workspace-trust.mjs` 运行,任一用例失败时退出码为 1(与其他 check-*.mjs 一致)。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249a-unit-')));
process.env.HOME = path.join(root, 'home');
process.env.USERPROFILE = process.env.HOME;
delete process.env.CLAUDE_CONFIG_DIR;
fs.mkdirSync(process.env.HOME, { recursive: true });
// PATH 最前面放一个假 claude,全程不碰真实命令行(本文件里的假命令行脚本只能在 macOS、Linux 上运行):遇 --version 按模式文件
// 输出(ok:2.1.341;fail:非零退出;garbage:认不出的输出;模式文件不存在:2.1.318,低于门槛,不调 workspace-trust 子命令),
// 其余参数一律失败退出。每次收到的参数逐行记进 FAKE_LOG。
const BIN = path.join(root, 'bin');
fs.mkdirSync(BIN);
const FAKE_LOG = path.join(root, 'fake-claude.log');
const FAKE_MODE = path.join(root, 'fake-claude.mode');
fs.writeFileSync(path.join(BIN, 'claude'), [
  '#!/bin/sh',
  `printf '%s\\n' "$*" >> '${FAKE_LOG}'`,
  'if [ "$1" = "--version" ]; then',
  `  case "$(cat '${FAKE_MODE}' 2>/dev/null)" in`,
  "    ok) echo '2.1.341 (Claude Code)' ;;",
  '    fail) exit 1 ;;',
  "    garbage) echo 'not a version' ;;",
  "    *) echo '2.1.318 (Claude Code)' ;;",
  '  esac',
  '  exit 0',
  'fi',
  'exit 1',
  '',
].join('\n'), { mode: 0o755 });
process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH || ''}`;
const wt = await import('../../server/services/workspace-trust.js');
const gate = await import('../../server/services/launch-gate.js');

let seq = 0;
function freshConfig(content) {
  const dir = path.join(root, `cfg-${seq += 1}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '.claude.json');
  if (content !== undefined) fs.writeFileSync(file, content);
  return { dir, file };
}
const setRoot = (r) => (obj) => wt.setTrustEntry(obj, r);

test('只设 projects[根].hasTrustDialogAccepted,其余内容解析后不变;不留临时文件', async () => {
  const before = { keep: [1, { a: '中文' }], projects: { '/other': { hasTrustDialogAccepted: false, x: 1 }, '/w': { allowedTools: ['Read'] } } };
  const { dir, file } = freshConfig(JSON.stringify(before));
  assert.equal(await wt.updateClaudeConfig(setRoot('/w'), { configPath: file }), true);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.projects['/w'], { allowedTools: ['Read'], hasTrustDialogAccepted: true });
  assert.deepEqual(after.projects['/other'], before.projects['/other']);
  assert.deepEqual(after.keep, before.keep);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.claude.json'], '锁目录与临时文件都应已清掉');
  assert.equal(await wt.updateClaudeConfig(setRoot('/w'), { configPath: file }), false, '已是 true 时不再写');
});

test('配置不存在或为空 → 新建,只含这一条目', async () => {
  const a = freshConfig();
  await wt.updateClaudeConfig(setRoot('/r'), { configPath: a.file });
  assert.deepEqual(JSON.parse(fs.readFileSync(a.file, 'utf8')), { projects: { '/r': { hasTrustDialogAccepted: true } } });
  const b = freshConfig('   \n');
  await wt.updateClaudeConfig(setRoot('/r'), { configPath: b.file });
  assert.deepEqual(JSON.parse(fs.readFileSync(b.file, 'utf8')), { projects: { '/r': { hasTrustDialogAccepted: true } } });
});

test('不是 JSON 对象、projects 或条目不是对象 → CONFIG_UNREADABLE,文件逐字节不变', async () => {
  for (const content of ['{ not json,,', '[1,2]', '"str"', JSON.stringify({ projects: [] }), JSON.stringify({ projects: { '/r': 'x' } })]) {
    const { file } = freshConfig(content);
    await assert.rejects(wt.updateClaudeConfig(setRoot('/r'), { configPath: file }), (e) => e.code === 'CONFIG_UNREADABLE' && e.status === 409);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
    assert.equal(fs.existsSync(`${file}.lock`), false, '出错也要放锁');
  }
});

test('带 UTF-8 BOM 照常解析', async () => {
  const { file } = freshConfig(`${String.fromCharCode(0xFEFF)}${JSON.stringify({ a: 1 })}`);
  await wt.updateClaudeConfig(setRoot('/r'), { configPath: file });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1, projects: { '/r': { hasTrustDialogAccepted: true } } });
});

test('配置是符号链接:写到目标文件,链接保留;锁按链接路径命名', async () => {
  const { dir, file } = freshConfig();
  const target = path.join(dir, 'real-config.json');
  fs.writeFileSync(target, JSON.stringify({ a: 1 }));
  fs.symlinkSync(target, file);
  await wt.updateClaudeConfig(setRoot('/r'), { configPath: file });
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(file), target);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')).projects, { '/r': { hasTrustDialogAccepted: true } });
});

test('锁:被占时等到放锁后写入;陈旧锁(修改时间超过 10 秒)清掉后写入', async () => {
  const a = freshConfig('{}');
  fs.mkdirSync(`${a.file}.lock`);
  const t0 = Date.now();
  setTimeout(() => fs.rmdirSync(`${a.file}.lock`), 300);
  await wt.updateClaudeConfig(setRoot('/r'), { configPath: a.file });
  assert.ok(Date.now() - t0 >= 250, '应等到锁被放掉');
  assert.equal(JSON.parse(fs.readFileSync(a.file, 'utf8')).projects['/r'].hasTrustDialogAccepted, true);
  const b = freshConfig('{}');
  fs.mkdirSync(`${b.file}.lock`);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${b.file}.lock`, old, old);
  await wt.updateClaudeConfig(setRoot('/r'), { configPath: b.file });
  assert.equal(JSON.parse(fs.readFileSync(b.file, 'utf8')).projects['/r'].hasTrustDialogAccepted, true);
});

test('锁一直新鲜:约 5 秒后 CONFIG_LOCKED,文件不变', async () => {
  const { file } = freshConfig('{"a":1}');
  fs.mkdirSync(`${file}.lock`);
  const keep = setInterval(() => { const n = new Date(); try { fs.utimesSync(`${file}.lock`, n, n); } catch { /* 已删 */ } }, 500);
  const t0 = Date.now();
  try {
    await assert.rejects(wt.updateClaudeConfig(setRoot('/r'), { configPath: file }), (e) => e.code === 'CONFIG_LOCKED' && e.status === 423);
  } finally { clearInterval(keep); }
  assert.ok(Date.now() - t0 >= 4500 && Date.now() - t0 < 9000);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
});

test('trustWorkspace:expectRoot 与重算的根不同 → TRUST_SCOPE_CHANGED,配置不变', async () => {
  const { file } = freshConfig('{"a":1}');
  const ws = path.join(root, 'ws-scope');
  fs.mkdirSync(ws);
  await assert.rejects(wt.trustWorkspace(ws, path.join(ws, 'not-root'), { configPath: file }), (e) => e.code === 'TRUST_SCOPE_CHANGED' && e.status === 409);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
});

test('trustWorkspace:配置不是 JSON 时先拒绝(不跑子命令)', async () => {
  const { file } = freshConfig('nope');
  const ws = path.join(root, 'ws-bad');
  fs.mkdirSync(ws);
  await assert.rejects(wt.trustWorkspace(ws, ws, { configPath: file }), (e) => e.code === 'CONFIG_UNREADABLE');
  assert.equal(fs.readFileSync(file, 'utf8'), 'nope');
});

test('写 CC-GUI 信任记录落盘失败:先撤掉这一次加进内存的记录再报 WRITE_FAILED;原来就有的记录不撤(裁判建议 1)', async () => {
  // 假 claude 报 2.1.318(低于门槛):信任只记在 CC-GUI 自己这里。落盘失败用另一个家目录模拟:它的 .claude-gui 是普通文件,
  // 记录文件的上级目录建不出来
  const goodHome = process.env.HOME;
  const badHome = path.join(root, 'home-unwritable');
  fs.mkdirSync(badHome);
  fs.writeFileSync(path.join(badHome, '.claude-gui'), 'not a directory');
  const useHome = (h) => { process.env.HOME = h; process.env.USERPROFILE = h; };
  const { file } = freshConfig('{"a":1}');
  const wsA = path.join(root, 'ws-record-new');
  const wsB = path.join(root, 'ws-record-kept');
  fs.mkdirSync(wsA);
  fs.mkdirSync(wsB);
  try {
    // 新记录落盘失败:内存里也撤掉,仍按未信任
    wt._resetTrustStateForTest();
    useHome(badHome);
    await assert.rejects(wt.trustWorkspace(wsA, wsA, { configPath: file }), (e) => e.code === 'WRITE_FAILED' && e.status === 500);
    const a = await wt.trustOf(wsA, { fresh: true });
    assert.equal(a.trusted, false);
    assert.equal(a.source, null);
    assert.equal(await wt.isWorkspaceTrusted(wsA), false);
    assert.throws(() => gate.assertCliCwd(wsA), (e) => e.code === 'WORKSPACE_NOT_TRUSTED');
    // 原来就有的记录:先正常写进去,再在落盘失败时重写一次 → 报 WRITE_FAILED,记录仍在
    wt._resetTrustStateForTest();
    useHome(goodHome);
    assert.equal((await wt.trustWorkspace(wsB, wsB, { configPath: file })).source, 'cc-gui');
    useHome(badHome);
    await assert.rejects(wt.trustWorkspace(wsB, wsB, { configPath: file }), (e) => e.code === 'WRITE_FAILED');
    const b = await wt.trustOf(wsB, { fresh: true });
    assert.equal(b.trusted, true);
    assert.equal(b.source, 'cc-gui');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}', '版本低于门槛时不写命令行配置');
  } finally {
    useHome(goodHome);
    wt._resetTrustStateForTest();
  }
});

test('版本解析与门槛', () => {
  assert.deepEqual(wt.parseCliVersion('2.1.341 (Claude Code)'), [2, 1, 341]);
  assert.equal(wt.parseCliVersion('garbage'), null);
  assert.equal(wt.versionAtLeast([2, 1, 341]), true);
  assert.equal(wt.versionAtLeast([2, 1, 318]), false);
  assert.equal(wt.versionAtLeast([2, 2, 0]), true);
  assert.equal(wt.versionAtLeast([3, 0, 0]), true);
  assert.equal(wt.versionAtLeast(null), false);
});

test('命令行版本:取不到(出错、输出认不出)只缓存几秒,取到的照旧缓存 60 秒(裁判建议 2)', async () => {
  assert.ok(wt.VERSION_FAIL_TTL_MS > 0 && wt.VERSION_FAIL_TTL_MS <= 10_000, '取不到的只缓存几秒');
  assert.equal(wt.VERSION_TTL_MS, 60_000);
  // 时间由用例拨动;每次取版本都会在假 claude 的参数记录里留一行 --version
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const versionCalls = () => (fs.existsSync(FAKE_LOG) ? fs.readFileSync(FAKE_LOG, 'utf8').split('\n').filter((l) => l === '--version').length : 0);
  try {
    // 超时与出错走同一个分支(execFile 报错 → 输出为 null),这里用出错与认不出两种
    for (const mode of ['fail', 'garbage']) {
      wt._resetTrustStateForTest();
      fs.writeFileSync(FAKE_MODE, mode);
      const c0 = versionCalls();
      assert.equal(await wt.cliVersion(), null, mode);
      assert.equal(versionCalls(), c0 + 1, mode);
      now += wt.VERSION_FAIL_TTL_MS - 1;
      assert.equal(await wt.cliVersion(), null, mode);
      assert.equal(versionCalls(), c0 + 1, `${mode}:几秒之内复用,不重取`);
      now += 1;
      fs.writeFileSync(FAKE_MODE, 'ok');
      assert.deepEqual(await wt.cliVersion(), [2, 1, 341], `${mode}:过了几秒重取`);
      assert.equal(versionCalls(), c0 + 2, mode);
    }
    // 取到的:60 秒内复用(这期间命令行坏了也不重取),满 60 秒才重取
    fs.writeFileSync(FAKE_MODE, 'fail');
    const c1 = versionCalls();
    now += wt.VERSION_TTL_MS - 1;
    assert.deepEqual(await wt.cliVersion(), [2, 1, 341]);
    assert.equal(versionCalls(), c1);
    now += 1;
    assert.equal(await wt.cliVersion(), null);
    assert.equal(versionCalls(), c1 + 1);
  } finally {
    Date.now = realNow;
    fs.rmSync(FAKE_MODE, { force: true });
    wt._resetTrustStateForTest();
  }
});

test('claudeConfigPath:CLAUDE_CONFIG_DIR 优先', () => {
  assert.equal(wt.claudeConfigPath({ CLAUDE_CONFIG_DIR: '/x/cfg' }, '/h'), path.join('/x/cfg', '.claude.json'));
  assert.equal(wt.claudeConfigPath({}, '/h'), path.join('/h', '.claude.json'));
});

test('git 安全子命令判定', () => {
  for (const a of [['rev-parse', 'HEAD'], ['branch', '--show-current'], ['symbolic-ref', '--short', '-q', 'HEAD'], ['log', '-1', '--no-show-signature', '--format=%H%x09%ct%x09%s'], ['rev-list', '--count', 'refs/heads/main..HEAD'], ['worktree', 'list', '--porcelain'], ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']]) {
    assert.equal(gate.isSafeGitArgs(a), true, a.join(' '));
  }
  for (const a of [['status', '--porcelain'], ['diff'], ['ls-files'], ['checkout', 'HEAD', '--', 'x'], ['add', '-A'], ['worktree', 'add', 'x'], ['log', '-p'], ['log', '--stat'], ['init'], [], null,
    // 安全审查致命 1 后按完整形态放行:不带 --no-show-signature 的 log、列分支的 branch、前置 -c、会改引用的写法都不收
    ['log', '-1', '--format=%H'], ['branch', '--format=%(refname:short)'], ['-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD'],
    ['rev-list', '--count', 'a..b'], ['branch', '-D', 'x'], ['symbolic-ref', 'HEAD', 'refs/heads/x']]) {
    assert.equal(gate.isSafeGitArgs(a), false, String(a));
  }
});

test('起命令行的统一检查:未信任目录抛 WORKSPACE_NOT_TRUSTED,CC-GUI 自有目录放行', () => {
  const ws = path.join(root, 'ws-untrusted');
  fs.mkdirSync(ws);
  assert.throws(() => gate.assertCliCwd(ws), (e) => e.code === 'WORKSPACE_NOT_TRUSTED' && e.status === 403 && e.body.trust.nativeRequired === false);
  assert.throws(() => gate.cliSpawnOptions({ cwd: ws }), (e) => e.code === 'WORKSPACE_NOT_TRUSTED');
  const own = gate.cliSpawnOptions({});
  assert.equal(gate.isOwnDir(own.cwd), true, '没给 cwd 时放到 CC-GUI 自有空目录');
  assert.doesNotThrow(() => gate.assertCliCwd(own.cwd));
});

test('自有目录只认 ~/.claude-gui 之下(安全复审建议 2):整理摘要、官方能力查询的工作目录建在这里且为 0700;系统临时目录里的旧固定名字不算', async () => {
  const { ownDir } = await import('../../server/utils/own-empty-dir.js');
  for (const name of ['compact', 'official-query']) {
    const d = ownDir(name);
    assert.equal(d, path.join(os.homedir(), '.claude-gui', name));
    assert.equal(fs.lstatSync(d).isDirectory(), true, name);
    if (process.platform !== 'win32') assert.equal(fs.statSync(d).mode & 0o777, 0o700, name);
    assert.equal(gate.isOwnDir(d), true, name);
    assert.doesNotThrow(() => gate.assertCliCwd(path.join(d)));
  }
  // 系统临时目录换成用例自己的目录,在里面预先建好以前的两个固定名字(模拟别的本机用户抢先建好)
  const saved = Object.fromEntries(['TMPDIR', 'TMP', 'TEMP'].map((k) => [k, process.env[k]]));
  const shared = path.join(root, 'shared-tmp');
  for (const k of Object.keys(saved)) process.env[k] = shared;
  try {
    for (const name of ['cgui-compact', 'cgui-official-query']) {
      const d = path.join(os.tmpdir(), name);
      assert.ok(d.startsWith(shared), d);
      fs.mkdirSync(path.join(d, 'x'), { recursive: true });
      assert.equal(gate.isOwnDir(d), false, name);
      assert.equal(gate.isOwnDir(path.join(d, 'x')), false, name);
      assert.throws(() => gate.assertCliCwd(path.join(d, 'x')), (e) => e.code === 'WORKSPACE_NOT_TRUSTED', name);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('自有目录只认 CC-GUI 自己建的几个目录(native-catalog、compact、official-query)及其子目录;~/.claude-gui 本身、皮肤目录不算(安全复审第三轮建议 2)', async () => {
  const { ownDir, ownEmptyDir } = await import('../../server/utils/own-empty-dir.js');
  const base = path.join(os.homedir(), '.claude-gui');
  // 第三方皮肤包解压在 ~/.claude-gui/skins/<名>,里面可以带工作区设置
  const skin = path.join(base, 'skins', 'some-pack');
  fs.mkdirSync(path.join(skin, '.claude'), { recursive: true });
  assert.equal(gate.isOwnDir(skin), false, '皮肤目录');
  assert.throws(() => gate.assertCliCwd(skin), (e) => e.code === 'WORKSPACE_NOT_TRUSTED', '皮肤目录');
  assert.equal(gate.isOwnDir(base), false, '~/.claude-gui 本身');
  assert.throws(() => gate.assertCliCwd(base), (e) => e.code === 'WORKSPACE_NOT_TRUSTED', '~/.claude-gui 本身');
  // 整理摘要每次调用在 compact 下面建 <pid>-<uuid> 子目录,在那里起命令行
  const sub = path.join(ownDir('compact'), `${process.pid}-sub`);
  fs.mkdirSync(sub);
  assert.equal(gate.isOwnDir(sub), true, '自有目录的子目录');
  assert.doesNotThrow(() => gate.assertCliCwd(sub));
  assert.equal(gate.isOwnDir(ownEmptyDir()), true, '自有空目录(原生清单的中立目录)');
  // 名字只是开头相同的兄弟目录不算
  const sibling = path.join(base, 'compact-x');
  fs.mkdirSync(sibling);
  assert.equal(gate.isOwnDir(sibling), false, '名字开头相同的兄弟目录');
});

test('取锁报 ENOENT(锁的上级目录不存在或反复消失):建好上级目录后同样先过超时判断与等待(安全复审建议 3)', async () => {
  // 上级目录不存在:建好后照常写入,不留锁
  const missing = path.join(root, `cfg-missing-${seq += 1}`, 'sub', '.claude.json');
  assert.equal(await wt.updateClaudeConfig(setRoot('/m'), { configPath: missing }), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(missing, 'utf8')), { projects: { '/m': { hasTrustDialogAccepted: true } } });
  assert.equal(fs.existsSync(`${missing}.lock`), false);
  // 取锁一直报 ENOENT(模拟上级目录每次刚建好就被删掉):5 秒后回 CONFIG_LOCKED,期间每轮都等,不空转。
  // 只拦前 500 次:改前的写法不等也不判超时,500 次后放行、写入成功,用例据此失败而不是挂住
  const { file } = freshConfig('{}');
  const lockPath = `${file}.lock`;
  const fsp = fs.promises;
  const orig = fsp.mkdir;
  let tries = 0;
  fsp.mkdir = async function mkdirStub(p, ...rest) {
    if (p === lockPath && tries < 500) {
      tries += 1;
      throw Object.assign(new Error('ENOENT(模拟)'), { code: 'ENOENT' });
    }
    return orig.call(this, p, ...rest);
  };
  const t0 = Date.now();
  try {
    await assert.rejects(wt.updateClaudeConfig(setRoot('/x'), { configPath: file }), (e) => e.code === 'CONFIG_LOCKED' && e.status === 423);
  } finally {
    fsp.mkdir = orig;
  }
  const ms = Date.now() - t0;
  assert.ok(ms >= wt.LOCK_WAIT_MS - 100 && ms < wt.LOCK_WAIT_MS + 3000, `用时 ${ms} 毫秒`);
  assert.ok(tries <= Math.ceil(wt.LOCK_WAIT_MS / wt.LOCK_RETRY_MS) + 5, `取锁试了 ${tries} 次`);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
});

test('快照:登记过的工作目录按真实路径收录,家目录不收', async () => {
  const home = path.join(root, 'snap-home');
  const projects = path.join(home, '.claude', 'projects');
  const a = path.join(root, 'snap-a');
  fs.mkdirSync(a, { recursive: true });
  for (const [name, cwd] of [['p-a', a], ['p-home', home]]) {
    fs.mkdirSync(path.join(projects, name), { recursive: true });
    fs.writeFileSync(path.join(projects, name, 's.jsonl'), `${JSON.stringify({ type: 'user', cwd, sessionId: 's' })}\n`);
  }
  assert.deepEqual(await wt.snapshotLegacy({ home, projectsDir: projects }), [fs.realpathSync(a)]);
});

test('开发包会话:不分设置来源与 strict,工作目录未信任一律拒绝;CC-GUI 自有目录放行(主会话定稿补充第 1 条)', () => {
  assert.equal(gate.queryNeedsTrust, undefined, '按设置来源放行的旧判定已删除');
  const ws = path.join(root, 'ws-q');
  fs.mkdirSync(ws);
  let called = null;
  const impl = (p) => { called = p; };
  for (const options of [{}, { settingSources: ['user', 'project', 'local'] }, { settingSources: ['user'], strictMcpConfig: true }, { settingSources: [], strictMcpConfig: true, mcpServers: {} }]) {
    assert.throws(() => gate.cliQuery({ prompt: 'x', options: { ...options, cwd: ws } }, impl), (e) => e.code === 'WORKSPACE_NOT_TRUSTED' && e.status === 403, JSON.stringify(options));
  }
  assert.equal(called, null, '被拒时不调开发包');
  // 不给 cwd:落到 CC-GUI 自有空目录(属自有目录,放行)
  gate.cliQuery({ prompt: 'x', options: { settingSources: [], strictMcpConfig: true } }, impl);
  assert.equal(called.options.cwd, gate.ownEmptyDir());
  assert.equal(gate.isOwnDir(called.options.cwd), true);
  // 子进程方式同一规则
  assert.throws(() => gate.cliSpawnOptions({ cwd: ws }), (e) => e.code === 'WORKSPACE_NOT_TRUSTED');
  assert.equal(gate.cliSpawnOptions({}).cwd, gate.ownEmptyDir());
});
