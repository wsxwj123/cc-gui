// r249a 安全审查致命 1:未信任工作区里只放行完整参数形态白名单(launch-gate 的 UNTRUSTED_GIT_SHAPES)里的只读 git,
// 这些形态在恶意仓库配置下逐个跑都不起任何程序;GET /api/worktree(未信任也能打开的「工作树」)整条路由同样不起。
// 夹具仓库:HEAD 提交带签名头;仓库配置 log.showSignature=true,gpg.program、core.fsmonitor、diff.external、textconv 都指向同一个
// 写标记的脚本,branch.sort=signature。隔离家目录,不读系统 git 配置;PATH 最前面放假 claude(--version 报 2.1.341,
// workspace-trust 一律报未信任),白名单以外的形态因此被判未信任、不跑 git。路由起在 7881-7889 里第一个空闲端口。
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

const gate = await import('../../server/services/launch-gate.js');

test('夹具自检:改前的两种写法(log -1 不带 --no-show-signature、git branch 列分支)在这个仓库里确实会起标记脚本', () => {
  for (const a of [['log', '-1', FMT], ['branch', '--format=%(refname:short)']]) {
    clearMark();
    try { execFileSync('git', ['-C', REPO, ...a], { stdio: 'ignore' }); } catch {}
    assert.equal(marked(), true, a.join(' '));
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

async function listenInRange(app) {
  for (let port = 7881; port <= 7889; port++) {
    const srv = http.createServer(app);
    const ok = await new Promise((resolve) => {
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (ok) return srv;
  }
  throw new Error('7881-7889 都被占用');
}

test('未信任工作区打开「工作树」(GET /api/worktree):照常给出最近一次提交与分支下拉,标记脚本一次也没起', async () => {
  const { default: express } = await import('express');
  const { default: worktreeRoutes } = await import('../../server/routes/worktree.js');
  const app = express();
  app.use('/api', worktreeRoutes);
  const srv = await listenInRange(app);
  try {
    clearMark();
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/worktree?cwd=${encodeURIComponent(REPO)}`);
    const d = await r.json();
    assert.equal(r.status, 200, JSON.stringify(d));
    assert.equal(d.trees.length, 1);
    assert.equal(d.trees[0].lastCommit?.sha, SIGNED);
    assert.equal(d.trees[0].lastCommit?.subject, 'signed');
    assert.deepEqual(d.branches, ['feature', 'main']);
    assert.equal(marked(), false, fs.existsSync(MARK) ? fs.readFileSync(MARK, 'utf8') : '');
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});
