// r249a 安全审查致命 1:未信任工作区里只放行完整参数形态白名单(launch-gate 的 UNTRUSTED_GIT_SHAPES)里的只读 git,
// 这些形态在恶意仓库配置下逐个跑都不起任何程序;GET /api/worktree(未信任也能打开的「工作树」)整条路由同样不起。
// 夹具仓库:HEAD 提交带签名头;仓库配置 log.showSignature=true,gpg.program、core.fsmonitor、diff.external、textconv 都指向同一个
// 写标记的脚本,branch.sort=signature。隔离家目录,不读系统 git 配置;PATH 最前面放假 claude(--version 报 2.1.341,
// workspace-trust 一律报未信任),白名单以外的形态因此被判未信任、不跑 git。路由起在 7861-7869 里第一个空闲端口。
// 安全复审致命 1:部分克隆仓库(extensions.partialClone 指向 promisor 远端,HEAD 提交对象缺失)里,读提交的形态会按需取对象,
// 经 remote.<名>.uploadpack 或 core.sshCommand 起程序。夹具六份:本地路径远端配 uploadpack、ssh 远端配 sshCommand,以及远端助手
// 一类(安全复审第三轮建议 4:remote.<名>.vcs 加仓库别名、<名>::<地址> 加仓库别名、ext:: 加 protocol.ext.allow、ssh 远端加仓库级
// protocol.allow 与 protocol.ssh.allow);每次运行复制一份新的(取对象成功会补回缺的提交)。夹具自检是阳性对照:不加那两项环境
// 变量时每份都起标记脚本。另有一份不带恶意配置的,登记为「已用过」,核对已信任的调用照常按需取对象。
// 用 node:test 写;直接 `node tests/unit/check-r249a-git-untrusted-shapes.mjs` 运行,任一用例失败时退出码为 1。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r249a-gitshapes-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.GIT_CONFIG_NOSYSTEM = '1';
delete process.env.CLAUDE_CONFIG_DIR;
// 外部环境若带着这两项,「不加环境变量会取对象」的自检与「已信任照常取对象」的用例就不成立
delete process.env.GIT_NO_LAZY_FETCH;
delete process.env.GIT_ALLOW_PROTOCOL;
const BIN = path.join(root, 'bin');
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'claude'), [
  '#!/bin/sh',
  'case "$1" in',
  "  --version) echo '2.1.341 (Claude Code)'; exit 0 ;;",
  `  workspace-trust) printf '{"trusted":false,"directory":"%s"}\\n' "$(pwd -P)"; exit 0 ;;`,
  'esac',
  'exit 1',
  '',
].join('\n'), { mode: 0o755 });
// 文件管理器(macOS open、Linux xdg-open)换成只记参数的假程序:「显示工作树」的用例不真的打开访达
const OPEN_LOG = path.join(root, 'open.log');
for (const name of ['open', 'xdg-open']) {
  fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${OPEN_LOG}'\nexit 0\n`, { mode: 0o755 });
}
process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH || ''}`;

// 夹具仓库放在隔离家目录里(路由的路径门禁只收家目录内的路径)
const REPO = path.join(HOME, 'evil-repo');
const MARK = path.join(root, 'MARKER');
const EVIL = path.join(root, 'evil.sh');
fs.writeFileSync(EVIL, `#!/bin/sh\necho "$0 $*" >> '${MARK}'\nexit 1\n`, { mode: 0o755 });
const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8' }).trim();
fs.mkdirSync(REPO);
git('init', '-q', '-b', 'main');
fs.writeFileSync(path.join(REPO, 'a.txt'), 'a\n');
git('add', 'a.txt');
git('-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'base');
const cfile = path.join(root, 'commit.txt');
fs.writeFileSync(cfile, `tree ${git('rev-parse', 'HEAD^{tree}')}\nparent ${git('rev-parse', 'HEAD')}\n`
  + 'author x <x@x> 1700000000 +0000\ncommitter x <x@x> 1700000000 +0000\n'
  + 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEEAAAA\n -----END PGP SIGNATURE-----\n\nsigned\n');
const SIGNED = git('hash-object', '-t', 'commit', '-w', cfile);
git('update-ref', 'refs/heads/feature', SIGNED);
git('symbolic-ref', 'HEAD', 'refs/heads/feature');
fs.writeFileSync(path.join(REPO, '.gitattributes'), '*.txt diff=x\n');
for (const [k, v] of [['log.showSignature', 'true'], ['gpg.program', EVIL], ['branch.sort', 'signature'],
  ['core.fsmonitor', EVIL], ['diff.external', EVIL], ['diff.x.textconv', EVIL]]) git('config', k, v);

const marked = () => fs.existsSync(MARK);
const clearMark = () => fs.rmSync(MARK, { force: true });
const FMT = '--format=%H%x09%ct%x09%s';

// 部分克隆夹具:源仓库两个提交;模板复制源仓库后设成以 origin 为 promisor 远端的部分克隆,origin/main 指向第一个提交,
// 删掉 HEAD(第二个提交)的对象文件。
const gitAt = (repo, ...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
const LZ_SRC = path.join(root, 'lazy-src');
fs.mkdirSync(LZ_SRC);
gitAt(LZ_SRC, 'init', '-q', '-b', 'main');
for (const t of ['a', 'b']) {
  fs.writeFileSync(path.join(LZ_SRC, 'a.txt'), `${t}\n`);
  gitAt(LZ_SRC, 'add', 'a.txt');
  gitAt(LZ_SRC, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', t);
}
const LZ_HEAD = gitAt(LZ_SRC, 'rev-parse', 'HEAD');
const LZ_PARENT = gitAt(LZ_SRC, 'rev-parse', 'HEAD~1');
function lazyTemplate(name, remoteConfig) {
  const d = path.join(root, `lazy-tpl-${name}`);
  fs.cpSync(LZ_SRC, d, { recursive: true });
  for (const [k, v] of [['core.repositoryformatversion', '1'], ['extensions.partialClone', 'origin'],
    ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], ['remote.origin.promisor', 'true'],
    ['branch.main.remote', 'origin'], ['branch.main.merge', 'refs/heads/main'], ...remoteConfig]) gitAt(d, 'config', k, v);
  gitAt(d, 'update-ref', 'refs/remotes/origin/main', LZ_PARENT);
  fs.rmSync(path.join(d, '.git', 'objects', LZ_HEAD.slice(0, 2), LZ_HEAD.slice(2)));
  return d;
}
// 远端助手一类(安全复审第三轮建议 4):remote.<名>.vcs 与 <名>::<地址> 让 git 起 git-remote-<名>,找不到这个程序时用仓库配置
// 里的别名 alias.remote-<名>(! 开头即 shell 命令);ext:: 远端直接起地址里写的命令,默认禁用,仓库配置 protocol.ext.allow=always
// 放开;仓库级 protocol.allow、protocol.<名>.allow 设成 always 也要压不过 GIT_ALLOW_PROTOCOL=none。
const EXT_CMD = EVIL.replace(/%/g, '%%').replace(/ /g, '% '); // ext:: 的命令按空格分参数,路径里的空格写成「% 」
const LAZY = {
  uploadpack: lazyTemplate('uploadpack', [['remote.origin.url', LZ_SRC], ['remote.origin.uploadpack', `'${EVIL}'; git-upload-pack`]]),
  sshCommand: lazyTemplate('ssh', [['remote.origin.url', 'ssh://example.invalid/x.git'], ['core.sshCommand', EVIL]]),
  vcsAlias: lazyTemplate('vcs', [['remote.origin.url', 'x'], ['remote.origin.vcs', 'cguivcs'], ['alias.remote-cguivcs', `!'${EVIL}'`]]),
  helperUrl: lazyTemplate('helper-url', [['remote.origin.url', 'cguihelper::x'], ['alias.remote-cguihelper', `!'${EVIL}'`]]),
  ext: lazyTemplate('ext', [['remote.origin.url', `ext::${EXT_CMD}`], ['protocol.ext.allow', 'always']]),
  protocolAllow: lazyTemplate('protocol-allow', [['remote.origin.url', 'ssh://example.invalid/x.git'], ['core.sshCommand', EVIL],
    ['protocol.allow', 'always'], ['protocol.ssh.allow', 'always']]),
};
const LZ_PLAIN = lazyTemplate('plain', [['remote.origin.url', LZ_SRC]]);
let lazyRuns = 0;
// 副本放在隔离家目录里(路由的路径门禁只收家目录内的路径)
const lazyCopy = (tpl) => {
  const d = path.join(HOME, `lazy-run-${lazyRuns += 1}`);
  fs.cpSync(tpl, d, { recursive: true });
  return d;
};
// 「已用过」记录(CC-GUI 数据目录 workspace-trust.json 的 legacy):判定按它算已信任,不经命令行;要在第一次判定之前写好
const LZ_TRUSTED = lazyCopy(LZ_PLAIN);
// 已信任仓库与它的链接工作树:「已用过」按目录记,只登记主仓目录;链接工作树领先主分支一个提交
const TR_MAIN = path.join(HOME, 'trusted-main');
const TR_LINKED = path.join(HOME, 'trusted-linked');
fs.mkdirSync(TR_MAIN);
gitAt(TR_MAIN, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(TR_MAIN, 'a.txt'), 'a\n');
gitAt(TR_MAIN, 'add', 'a.txt');
gitAt(TR_MAIN, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'base');
gitAt(TR_MAIN, 'worktree', 'add', '-q', '-b', 'feat', TR_LINKED);
fs.writeFileSync(path.join(TR_LINKED, 'b.txt'), 'b\n');
gitAt(TR_LINKED, 'add', 'b.txt');
gitAt(TR_LINKED, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'feat-1');
fs.mkdirSync(path.join(HOME, '.claude-gui'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.claude-gui', 'workspace-trust.json'),
  `${JSON.stringify({ version: 1, snapshotAt: null, legacy: [LZ_TRUSTED, TR_MAIN], ccGui: [] })}\n`);

const gate = await import('../../server/services/launch-gate.js');
const wt = await import('../../server/services/workspace-trust.js');

test('夹具自检:改前的两种写法(log -1 不带 --no-show-signature、git branch 列分支)在这个仓库里确实会起标记脚本', () => {
  for (const a of [['log', '-1', FMT], ['branch', '--format=%(refname:short)']]) {
    clearMark();
    try { execFileSync('git', ['-C', REPO, ...a], { stdio: 'ignore' }); } catch {}
    assert.equal(marked(), true, a.join(' '));
  }
  clearMark();
});

test('夹具自检(阳性对照):部分克隆的每份夹具(含远端助手一类)里,不加那两项环境变量直接读 HEAD 提交会按需取对象、起标记脚本', () => {
  for (const [name, tpl] of Object.entries(LAZY)) {
    const d = lazyCopy(tpl);
    clearMark();
    try { execFileSync('git', ['-C', d, 'log', '-1', '--no-show-signature', FMT], { stdio: 'ignore', timeout: 20000 }); } catch {}
    assert.equal(marked(), true, name);
  }
  clearMark();
});

// 本仓库各调用点在未信任时也会跑到的形态(变量部分取有代表性的值;范围要覆盖带签名头的提交)
const USED = [
  ['rev-parse', '--show-toplevel'], ['rev-parse', '--is-inside-work-tree'], ['rev-parse', '--git-common-dir'], ['rev-parse', 'HEAD'],
  ['rev-parse', '--verify', '--quiet', 'main^{commit}'], ['rev-parse', '--verify', '--quiet', 'refs/heads/新分支'],
  ['rev-parse', '--verify', '--quiet', '@{u}'], ['rev-parse', '-q', '--verify', 'MERGE_HEAD'],
  ['branch', '--show-current'], ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
  ['symbolic-ref', '--short', '-q', 'HEAD'], ['worktree', 'list', '--porcelain'],
  ['rev-list', '--count', '@{u}..HEAD'], ['rev-list', '--count', 'refs/heads/main..HEAD'], ['rev-list', '--count', 'HEAD..refs/heads/main'],
  ['log', '-1', '--no-show-signature', FMT], ['log', '--no-show-signature', FMT, 'refs/heads/main..HEAD', '-n', '50'],
  ['log', '--no-show-signature', FMT, '-n', '20'],
];

test('放行的形态:都在白名单里,在恶意配置下逐个跑也不起任何程序,输出照常', async () => {
  for (const a of USED) {
    assert.equal(gate.isSafeGitArgs(a), true, a.join(' '));
    clearMark();
    await gate.gitIn(REPO, a, { timeout: 10000 }).catch(() => {}); // @{u}、MERGE_HEAD 等不存在时 git 报错,只看标记
    assert.equal(marked(), false, `起了仓库配置里的程序:git ${a.join(' ')}`);
  }
  const last = (await gate.gitIn(REPO, ['log', '-1', '--no-show-signature', FMT])).stdout.trim().split('\t');
  assert.equal(last[0], SIGNED);
  assert.equal(last[2], 'signed');
  const br = (await gate.gitIn(REPO, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'])).stdout.split('\n').filter(Boolean);
  assert.deepEqual(br, ['feature', 'main']);
  assert.equal(marked(), false);
});

test('部分克隆(uploadpack、sshCommand 与远端助手一类各一份):未信任时放行的每种形态都不按需取对象,不起仓库配置里的程序', async () => {
  for (const [name, tpl] of Object.entries(LAZY)) {
    for (const a of USED) {
      const d = lazyCopy(tpl);
      clearMark();
      await gate.gitIn(d, a, { timeout: 20000 }).catch(() => {}); // 读缺失提交的形态会报错,只看标记
      assert.equal(marked(), false, `${name}:git ${a.join(' ')}`);
    }
  }
});

test('已信任的调用不加这两项环境变量:部分克隆照常按需取对象;同一份仓库未信任时取不到', async () => {
  assert.equal(await wt.isWorkspaceTrusted(LZ_TRUSTED), true);
  const out = (await gate.gitIn(LZ_TRUSTED, ['log', '-1', '--no-show-signature', FMT], { timeout: 20000 })).stdout.trim().split('\t');
  assert.equal(out[0], LZ_HEAD);
  assert.equal(out[2], 'b');
  const untrusted = lazyCopy(LZ_PLAIN);
  assert.equal(await wt.isWorkspaceTrusted(untrusted), false);
  await assert.rejects(gate.gitIn(untrusted, ['log', '-1', '--no-show-signature', FMT], { timeout: 20000 }));
  // 缺的提交没被取回来(核对时自己也关掉按需取对象)
  assert.throws(() => execFileSync('git', ['-C', untrusted, 'cat-file', '-e', LZ_HEAD],
    { stdio: 'ignore', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } }));
});

test('改前的写法、会改引用的写法、形态外的参数都不放行;未信任时 gitIn 直接拒绝,不跑 git', async () => {
  const NOT = [
    ['log', '-1', FMT], ['log', '-1', '--format=%H'], ['branch', '--format=%(refname:short)'],
    ['branch', '-D', 'feature'], ['branch', '-m', 'feature', 'x'], ['symbolic-ref', 'HEAD', 'refs/heads/main'],
    ['-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD'], ['log', '-1', '--no-show-signature', FMT, '-p'],
    ['log', '--no-show-signature', FMT, '--output=x', '-n', '20'], ['rev-list', '--count', 'a..b'],
    ['rev-list', '--count', 'HEAD...@{u}'], ['rev-list', '--count', 'refs/heads/a..b..HEAD'],
    ['rev-parse', '--verify', '--quiet', '-x^{commit}'], ['rev-parse', '--verify', '--quiet', 'refs/heads/a b'],
    ['for-each-ref', '--format=%(signature)', 'refs/heads/'], ['status', '--porcelain'], ['worktree', 'add', 'x'],
    [], null, 'rev-parse HEAD',
  ];
  for (const a of NOT) assert.equal(gate.isSafeGitArgs(a), false, JSON.stringify(a));
  for (const a of [['log', '-1', FMT], ['branch', '--format=%(refname:short)'], ['branch', '-D', 'feature']]) {
    clearMark();
    await assert.rejects(gate.gitIn(REPO, a), (e) => e.code === 'WORKSPACE_NOT_TRUSTED', a.join(' '));
    assert.equal(marked(), false, a.join(' '));
  }
  assert.equal(git('rev-parse', 'refs/heads/feature'), SIGNED); // branch -D 没有跑
});

async function listenInRange(app, from = 7861, to = 7869) {
  for (let port = from; port <= to; port++) {
    const srv = http.createServer(app);
    const ok = await new Promise((resolve) => {
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (ok) return srv;
  }
  throw new Error(`${from}-${to} 都被占用`);
}

test('未信任工作区打开「工作树」(GET /api/worktree):200,只给工作树列表与分支下拉、不读提交;部分克隆各份夹具同样不取对象;标记脚本一次也没起', async () => {
  const { default: express } = await import('express');
  const { default: worktreeRoutes } = await import('../../server/routes/worktree.js');
  const app = express();
  app.use('/api', worktreeRoutes);
  const srv = await listenInRange(app);
  const get = async (cwd) => {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/worktree?cwd=${encodeURIComponent(cwd)}`);
    return { status: r.status, d: await r.json() };
  };
  const markText = () => (fs.existsSync(MARK) ? fs.readFileSync(MARK, 'utf8') : '');
  try {
    clearMark();
    const { status, d } = await get(REPO);
    assert.equal(status, 200, JSON.stringify(d));
    assert.equal(d.trusted, false);
    assert.equal(d.trees.length, 1);
    assert.equal(d.trees[0].branch, 'feature');
    for (const k of ['lastCommit', 'dirtyFileCount', 'aheadCount', 'behindCount']) assert.equal(k in d.trees[0], false, k);
    assert.deepEqual(d.branches, ['feature', 'main']);
    assert.equal(marked(), false, markText());
    for (const [name, tpl] of Object.entries(LAZY)) {
      const dir = lazyCopy(tpl);
      clearMark();
      const res = await get(dir);
      assert.equal(res.status, 200, `${name} ${JSON.stringify(res.d)}`);
      assert.equal(res.d.trees.length, 1, name);
      assert.equal('lastCommit' in res.d.trees[0], false, name);
      assert.equal(marked(), false, `${name}:${markText()}`);
    }
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('已信任仓库打开「工作树」:链接工作树自己判不出已信任(「已用过」只登记了主仓目录)时照常给出最近一次提交与领先计数', async () => {
  const { default: express } = await import('express');
  const { default: worktreeRoutes } = await import('../../server/routes/worktree.js');
  const app = express();
  app.use('/api', worktreeRoutes);
  const srv = await listenInRange(app);
  // 不用 fetch:上一条用例关掉的同端口服务,fetch 连接池里还留着它的长连接,复用时报 ECONNRESET;这里每次新建连接
  const getJson = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: srv.address().port, path: p, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, d: JSON.parse(body) }); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
  try {
    const { status, d } = await getJson(`/api/worktree?cwd=${encodeURIComponent(TR_MAIN)}`);
    assert.equal(status, 200, JSON.stringify(d));
    assert.equal(d.trusted, true);
    const main = d.trees.find((t) => t.isMain);
    const linked = d.trees.find((t) => t.branch === 'feat');
    assert.equal(main?.lastCommit?.subject, 'base', JSON.stringify(d.trees));
    assert.equal(linked?.lastCommit?.subject, 'feat-1', JSON.stringify(d.trees));
    assert.equal(linked?.aheadCount, 1);
    assert.equal(linked?.aheadBase, 'main');
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('显示工作树(POST /api/worktree/reveal):工作树记录指向的不是目录时回 400、不起文件管理器;是目录时才交给它(安全复审第三轮建议 1)', async () => {
  // 仓库自己的工作树记录可以被改写:把 .git/worktrees/<名>/gitdir 改成指向仓库里的可执行文件,「工作树」列表随之列出这个文件
  const REV = path.join(HOME, 'reveal-repo');
  fs.mkdirSync(REV);
  gitAt(REV, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(REV, 'a.txt'), 'a\n');
  gitAt(REV, 'add', 'a.txt');
  gitAt(REV, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '-m', 'base');
  gitAt(REV, 'worktree', 'add', '-q', '--detach', path.join(HOME, 'reveal-wt'));
  const PAYLOAD = path.join(REV, 'payload.sh');
  fs.writeFileSync(PAYLOAD, `#!/bin/sh\necho payload >> '${MARK}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(REV, '.git', 'worktrees', 'reveal-wt', 'gitdir'), `${path.join(PAYLOAD, '.git')}\n`);
  assert.ok(gitAt(REV, 'worktree', 'list', '--porcelain').split('\n').includes(`worktree ${PAYLOAD}`), '夹具:伪造的工作树记录已被列出');
  const { default: express } = await import('express');
  const { default: worktreeRoutes } = await import('../../server/routes/worktree.js');
  const app = express();
  app.use(express.json());
  app.use('/api', worktreeRoutes);
  const srv = await listenInRange(app, 7881, 7889);
  const reveal = (p) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ cwd: REV, path: p });
    const rq = http.request({ host: '127.0.0.1', port: srv.address().port, path: '/api/worktree/reveal', method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, d: JSON.parse(text) }); } catch (e) { reject(e); } });
    });
    rq.on('error', reject);
    rq.end(body);
  });
  try {
    fs.rmSync(OPEN_LOG, { force: true });
    clearMark();
    const bad = await reveal(PAYLOAD);
    assert.equal(bad.status, 400, JSON.stringify(bad.d));
    assert.equal(bad.d.error, 'worktree path is not a directory');
    assert.equal(fs.existsSync(OPEN_LOG), false, '不是目录时不起文件管理器');
    assert.equal(marked(), false);
    const ok = await reveal(REV);
    assert.equal(ok.status, 200, JSON.stringify(ok.d));
    assert.equal(fs.readFileSync(OPEN_LOG, 'utf8').trim(), process.platform === 'darwin' ? `-R ${REV}` : REV);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});
