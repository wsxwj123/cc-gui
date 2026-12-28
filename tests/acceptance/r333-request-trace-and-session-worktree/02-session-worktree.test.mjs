// r333 纯黑盒验收（二）：会话级 Git Worktree 强化与安全边界（T07–T17）
// 覆盖：POST /api/worktree（创建/自动命名/重名复用 vs 409 已检出/防套娃/空仓与非 Git/名称白名单与 Windows 保留设备名）、
//       GET /api/worktree/session-summary（全态/子目录/submodule 不误判/未信任零 Git 派生与异常 .git fail-closed/
//       prunable 与符号链接祖先/mergeGuidance 状态机与 UNSAFE_BRANCH_NAME+Bidi+弯单引号拦截）、
//       DELETE /api/worktree（正常/脏树/force/deleteBranch/非法路径/活跃进程子目录占用与同前缀兄弟隔离）、
//       会话列表 isWorktree/worktreeBranch 扩展与零 Git 派生。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  runGit,
  initGitRepo,
  pretrustDir,
  seedSession,
  waitFor,
  sleep,
} from './lib.mjs';

const srv = await startIsolatedServer({ tag: 'worktree', wrapGit: true });

after(async () => {
  await srv.stop();
});

const q = (v) => encodeURIComponent(v);

test('T07 [Worktree·POST 创建与分支复用] 自动冲突安全命名、目录冲突 409、分支已检出 409 与未检出分支复用保留历史', async () => {
  const repo = initGitRepo(path.join(srv.workDir, 't07-repo'));
  pretrustDir(srv.home, repo);

  // 1) 缺省 / "" / null 均走自动命名 /^wt-\d{8}-\d{6}-[0-9a-f]{4}$/
  for (const nameInput of [undefined, '', null]) {
    const body = nameInput === undefined ? { cwd: repo } : { cwd: repo, name: nameInput };
    const r = await srv.api('POST', '/api/worktree', body);
    assert.equal(r.status, 200, `自动命名(${String(nameInput)})应返 200，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.ok, true);
    const baseName = path.basename(String(r.json?.path || ''));
    assert.match(baseName, /^wt-\d{8}-\d{6}-[0-9a-f]{4}$/, `自动命名不合规范: ${baseName}`);
    assert.equal(r.json?.branch, `gui/${baseName}`);
    assert.equal(r.json?.root, repo);
    assert.equal(r.json?.reusedBranch, false);
    assert.match(String(r.json?.baseHead || ''), /^[0-9a-f]{40}$/);
    assert.ok(typeof r.json?.projectHash === 'string' && r.json.projectHash.length > 0);
    assert.equal(fs.existsSync(r.json.path), true);
  }

  // 2) 自定义名创建 + 目标目录已存在 409 WORKTREE_ALREADY_EXISTS（绝不删除已有目录）
  const c1 = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'feat-alpha' });
  assert.equal(c1.status, 200);
  const sentinel = path.join(c1.json.path, 'keep-me.txt');
  fs.writeFileSync(sentinel, 'preserve');
  const dupDir = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'feat-alpha' });
  assert.equal(dupDir.status, 409, `同名目录冲突应返 409，实际 ${dupDir.status}: ${dupDir.text}`);
  assert.equal(dupDir.json?.code, 'WORKTREE_ALREADY_EXISTS');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'preserve', '目录冲突绝不得删除或覆写已有目录');

  // 3) 目标分支 gui/inuse-b 已被另一外部工作树检出 → 409 WORKTREE_BRANCH_IN_USE
  const externalHolder = path.join(srv.workDir, 't07-external-holder');
  runGit(repo, ['worktree', 'add', '-q', '-b', 'gui/inuse-b', externalHolder]);
  const inUse = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'inuse-b' });
  assert.equal(inUse.status, 409, `分支已被另一工作树检出应返 409，实际 ${inUse.status}: ${inUse.text}`);
  assert.equal(inUse.json?.code, 'WORKTREE_BRANCH_IN_USE');

  // 4) 已有未检出分支 gui/reuse-old（指向旧提交），同时传 base="main" 不覆写旧历史，baseHead 返回旧提交实测 HEAD
  const oldSha = runGit(repo, ['rev-parse', 'HEAD']).stdout;
  runGit(repo, ['branch', 'gui/reuse-old', oldSha]);
  fs.writeFileSync(path.join(repo, 'main-advance.txt'), 'new commit on main\n');
  runGit(repo, ['add', 'main-advance.txt']);
  runGit(repo, ['commit', '-q', '-m', 'advance main']);
  const newMainSha = runGit(repo, ['rev-parse', 'HEAD']).stdout;
  assert.notEqual(newMainSha, oldSha);

  // 即使分支可复用，非法 base 仍须前置拦截
  const badBase = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'reuse-old', base: '--evil-flag' });
  assert.equal(badBase.status, 400);
  assert.equal(badBase.json?.code, 'INVALID_BASE_REF');
  const missingBase = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'reuse-old', base: 'nonexistent-ref-xyz' });
  assert.equal(missingBase.status, 400);
  assert.equal(missingBase.json?.code, 'BASE_REF_NOT_FOUND');

  // 合法 base + 已有未检出分支 → 复用旧分支且不重写提交历史
  const reused = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'reuse-old', base: 'main' });
  assert.equal(reused.status, 200, `复用已有未检出分支应返 200，实际 ${reused.status}: ${reused.text}`);
  assert.equal(reused.json?.reusedBranch, true);
  assert.equal(reused.json?.baseHead, oldSha, '复用分支的 baseHead 须为该分支检出后的实测 HEAD SHA');
  assert.equal(runGit(reused.json.path, ['rev-parse', 'HEAD']).stdout, oldSha, '绝不得重写已有旧分支的提交历史');
});

test('T08 [Worktree·防套娃与仓库前置校验] 派生树内再建自动归拢主仓平级兄弟、无提交 NO_GIT_HEAD、非 Git NOT_GIT_REPO', async () => {
  const repo = initGitRepo(path.join(srv.workDir, 't08-main'));
  pretrustDir(srv.home, repo);

  const first = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'wt-parent' });
  assert.equal(first.status, 200);
  const subDir = path.join(first.json.path, 'nested', 'dir');
  fs.mkdirSync(subDir, { recursive: true });

  // 在派生 Worktree 内部子目录发起创建 → 自动归拢至主仓旁侧受管容器建兄弟树，绝不套娃
  const sibling = await srv.api('POST', '/api/worktree', { cwd: subDir, name: 'wt-sibling' });
  assert.equal(sibling.status, 200, `在派生树子目录建树应自动归拢主仓，实际 ${sibling.status}: ${sibling.text}`);
  assert.equal(sibling.json?.root, repo, '防套娃归拢后 root 应为主仓根目录');
  assert.equal(path.dirname(sibling.json.path), path.dirname(first.json.path), '兄弟 Worktree 应位于主仓旁同一受管容器内');
  assert.equal(sibling.json.path.startsWith(`${first.json.path}${path.sep}`), false, '严禁在旧 Worktree 内部嵌套创建子 Worktree');

  // 无提交空 Git 仓 → 400 NO_GIT_HEAD
  const emptyRepo = initGitRepo(path.join(srv.workDir, 't08-empty-git'), { withCommit: false });
  pretrustDir(srv.home, emptyRepo);
  const rEmpty = await srv.api('POST', '/api/worktree', { cwd: emptyRepo, name: 'wt-empty' });
  assert.equal(rEmpty.status, 400, `无提交仓库应返 400，实际 ${rEmpty.status}: ${rEmpty.text}`);
  assert.equal(rEmpty.json?.code, 'NO_GIT_HEAD');

  // 非 Git 目录 → 400 NOT_GIT_REPO
  const plainDir = path.join(srv.workDir, 't08-plain-dir');
  fs.mkdirSync(plainDir, { recursive: true });
  pretrustDir(srv.home, plainDir);
  const rPlain = await srv.api('POST', '/api/worktree', { cwd: plainDir, name: 'wt-plain' });
  assert.equal(rPlain.status, 400, `非 Git 目录应返 400，实际 ${rPlain.status}: ${rPlain.text}`);
  assert.equal(rPlain.json?.code, 'NOT_GIT_REPO');
});

test('T09 [Worktree·名称白名单与 Windows 保留设备名] 空白不裁剪、非法语法与 CON/PRN/AUX/NUL/COM1-9/LPT1-9 全部 400 拒绝', async () => {
  const repo = initGitRepo(path.join(srv.workDir, 't09-names'));
  pretrustDir(srv.home, repo);

  const invalidNames = [
    '   ',
    ' leading-space',
    'trailing-space ',
    '-leading-dash',
    '.leading-dot',
    'a/b',
    'a\\b',
    'a..b',
    'enddot.',
    'bad.lock',
    'BAD.LOCK',
    'has\u0000nul',
    'has\nnewline',
    'a'.repeat(65),
    12345,
    'CON',
    'con.txt',
    'PRN',
    'prn.dev',
    'AUX',
    'aux.1',
    'NUL',
    'nul.json',
    'COM1',
    'com9.foo',
    'LPT1',
    'lpt9.bar',
  ];

  const beforeList = runGit(repo, ['worktree', 'list', '--porcelain']).stdout;
  for (const badName of invalidNames) {
    const r = await srv.api('POST', '/api/worktree', { cwd: repo, name: badName });
    assert.equal(r.status, 400, `非法名称 ${JSON.stringify(badName)} 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'INVALID_WORKTREE_NAME', `非法名称 ${JSON.stringify(badName)} 错误码须为 INVALID_WORKTREE_NAME`);
    assert.match(String(r.json?.error || ''), /[\u4e00-\u9fa5]/);
  }
  assert.equal(runGit(repo, ['worktree', 'list', '--porcelain']).stdout, beforeList, '被拒名称不得创建任何工作树');

  // 合法边界名正常放行（含类似保留名但非保留的 CON1）
  for (const okName of ['feature_1.2-ok', 'CON1']) {
    const r = await srv.api('POST', '/api/worktree', { cwd: repo, name: okName });
    assert.equal(r.status, 200, `合法名称 ${okName} 应放行 200，实际 ${r.status}: ${r.text}`);
  }
});

test('T10 [Worktree·session-summary 全态与 Submodule 区分] 非 Git/主仓/受管树/子目录/外部树/Submodule 与脏文件 50 条上限', async () => {
  // 1) 非 Git 目录
  const nonGit = path.join(srv.workDir, 't10-nongit');
  fs.mkdirSync(nonGit, { recursive: true });
  pretrustDir(srv.home, nonGit);
  const sNonGit = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(nonGit)}`);
  assert.equal(sNonGit.status, 200);
  assert.deepEqual(sNonGit.json, { ok: true, isGitRepo: false, isWorktree: false });

  // 2) 主仓
  const repo = initGitRepo(path.join(srv.workDir, 't10-main'));
  pretrustDir(srv.home, repo);
  const sMain = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(repo)}`);
  assert.equal(sMain.status, 200);
  assert.equal(sMain.json?.ok, true);
  assert.equal(sMain.json?.isGitRepo, true);
  assert.equal(sMain.json?.isWorktree, false);
  assert.equal(sMain.json?.trusted, true);
  assert.equal(sMain.json?.root, repo);
  assert.equal(sMain.json?.branch, 'main');

  // 3) 受管 Worktree（领先 1 提交 + 修改/重命名/未跟踪 + 内部子目录查询）
  const created = await srv.api('POST', '/api/worktree', { cwd: repo, name: 't10-managed' });
  assert.equal(created.status, 200);
  const wtPath = created.json.path;
  fs.writeFileSync(path.join(wtPath, 'committed.txt'), 'ahead 1\n');
  runGit(wtPath, ['add', 'committed.txt']);
  runGit(wtPath, ['commit', '-q', '-m', 'ahead commit']);
  const wtHead = runGit(wtPath, ['rev-parse', 'HEAD']).stdout;

  // 重命名 + 未跟踪，验证 dirtyFiles 与 dirtyFileCount 同口径（不含重命名旧路径占位项）
  runGit(wtPath, ['mv', 'README.md', 'README-renamed.md']);
  fs.writeFileSync(path.join(wtPath, 'draft.txt'), 'untracked\n');
  const subDir = path.join(wtPath, 'packages', 'app');
  fs.mkdirSync(subDir, { recursive: true });

  for (const probeDir of [wtPath, subDir]) {
    const sWt = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(probeDir)}`);
    assert.equal(sWt.status, 200, `查询 ${probeDir} 应 200，实际 ${sWt.status}: ${sWt.text}`);
    assert.equal(sWt.json?.isGitRepo, true);
    assert.equal(sWt.json?.isWorktree, true);
    assert.equal(sWt.json?.trusted, true);
    assert.equal(sWt.json?.isManaged, true);
    assert.equal(sWt.json?.prunable, false);
    assert.equal(sWt.json?.root, repo);
    assert.equal(sWt.json?.worktreePath, wtPath);
    assert.equal(sWt.json?.branch, 'gui/t10-managed');
    assert.equal(sWt.json?.headSha, wtHead);
    assert.equal(sWt.json?.mainBranch, 'main');
    assert.equal(sWt.json?.mainDirtyCount, 0);
    assert.equal(sWt.json?.aheadCount, 1);
    assert.equal(sWt.json?.behindCount, 0);
    assert.equal(sWt.json?.hasActiveProcess, false);
    assert.equal(sWt.json?.dirtyFileCount, 2, '重命名+未跟踪合计应为 2 项');
    assert.equal(sWt.json?.dirtyFiles?.length, 2, 'dirtyFiles 不应含重命名旧路径占位');
    for (const df of sWt.json.dirtyFiles) {
      assert.deepEqual(Object.keys(df).sort(), ['file', 'status']);
      assert.notEqual(df.file, 'README.md', '重命名旧路径不得作为独立条目出现');
    }
  }

  // 超过 50 个脏文件时 dirtyFiles 封顶 50 且 dirtyFileCount 保留真实总数
  for (let i = 0; i < 55; i += 1) {
    fs.writeFileSync(path.join(wtPath, `extra-${String(i).padStart(2, '0')}.txt`), 'x');
  }
  const sCap = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(wtPath)}`);
  assert.equal(sCap.status, 200);
  assert.ok(sCap.json.dirtyFileCount >= 57);
  assert.equal(sCap.json.dirtyFiles.length, 50, 'dirtyFiles 最多返回前 50 条');

  // 4) 非受管外部 Worktree（主仓与外部树均已信任 → isWorktree: true, isManaged: false）
  const extWt = path.join(srv.workDir, 't10-external-wt');
  runGit(repo, ['worktree', 'add', '-q', '-b', 'custom/ext', extWt]);
  pretrustDir(srv.home, extWt);
  const sExt = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(extWt)}`);
  assert.equal(sExt.status, 200);
  assert.equal(sExt.json?.isWorktree, true);
  assert.equal(sExt.json?.trusted, true);
  assert.equal(sExt.json?.isManaged, false);

  // 5) Git Submodule（.git 亦是文件）→ 严格返 isWorktree: false，绝不误判为独立 Worktree
  const subSrc = initGitRepo(path.join(srv.workDir, 't10-sub-src'));
  const subHost = initGitRepo(path.join(srv.workDir, 't10-sub-host'));
  runGit(subHost, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'vendor/submod']);
  runGit(subHost, ['commit', '-q', '-m', 'add submodule']);
  const submodDir = path.join(subHost, 'vendor', 'submod');
  pretrustDir(srv.home, subHost);
  pretrustDir(srv.home, submodDir);
  const sSub = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(submodDir)}`);
  assert.equal(sSub.status, 200, `Submodule 查询应 200，实际 ${sSub.status}: ${sSub.text}`);
  assert.equal(sSub.json?.isGitRepo, true);
  assert.equal(sSub.json?.isWorktree, false, 'Git Submodule 绝不得误判为独立 Worktree');
});

test('T11 [Worktree·零 Git 派生与信任/异常 .git fail-closed] 未信任零 Git 子进程、软链/畸形/伪造 .git 拒绝借用外层信任', async () => {
  // 1) 未信任普通主仓：summary / POST / DELETE 均不派生任何 git 子进程
  const untrustedMain = initGitRepo(path.join(srv.workDir, 't11-untrusted-main'));
  srv.clearGitCalls();
  const sU1 = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(untrustedMain)}`);
  assert.equal(sU1.status, 200);
  assert.equal(sU1.json?.isGitRepo, true);
  assert.equal(sU1.json?.isWorktree, false);
  assert.equal(sU1.json?.trusted, false);
  assert.equal(sU1.json?.root, null);
  assert.equal(sU1.json?.branch, null);
  const pU1 = await srv.api('POST', '/api/worktree', { cwd: untrustedMain, name: 'no-git' });
  assert.equal(pU1.status, 403);
  assert.equal(pU1.json?.code, 'WORKSPACE_NOT_TRUSTED');
  const dU1 = await srv.api('DELETE', '/api/worktree', { cwd: untrustedMain, path: untrustedMain });
  assert.equal(dU1.status, 403);
  assert.equal(dU1.json?.code, 'WORKSPACE_NOT_TRUSTED');
  assert.deepEqual(srv.readGitCalls(), [], '未信任主仓三接口绝不得派生任何 Git 子进程');

  // 2) 未信任主仓下的受管容器 Worktree（即使尝试单方面写该 Worktree 目录为信任，主仓未信任仍须拒绝）
  const managedContainer = `${untrustedMain}-worktrees`;
  const untrustedManagedWt = path.join(managedContainer, 'wt-untrusted');
  runGit(untrustedMain, ['worktree', 'add', '-q', '-b', 'gui/wt-untrusted', untrustedManagedWt]);
  pretrustDir(srv.home, untrustedManagedWt); // 主仓仍未信任
  srv.clearGitCalls();
  const sU2 = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(untrustedManagedWt)}`);
  assert.equal(sU2.status, 200);
  assert.equal(sU2.json?.isGitRepo, true);
  assert.equal(sU2.json?.isWorktree, true);
  assert.equal(sU2.json?.trusted, false, '主仓未信任时受管 Worktree 一律视为未信任');
  assert.equal(sU2.json?.isManaged, false);
  assert.equal(sU2.json?.root, null);
  assert.equal(sU2.json?.branch, null);
  const pU2 = await srv.api('POST', '/api/worktree', { cwd: untrustedManagedWt, name: 'x2' });
  assert.equal(pU2.status, 403);
  assert.equal(pU2.json?.code, 'WORKSPACE_NOT_TRUSTED');
  assert.deepEqual(srv.readGitCalls(), [], '未信任受管 Worktree 绝不得派生任何 Git 子进程');

  // 3) 非受管外部 Worktree：仅信任主仓不信任外部树 → 仍视为未信任且零 Git 派生
  const trustedMain = initGitRepo(path.join(srv.workDir, 't11-trusted-main'));
  pretrustDir(srv.home, trustedMain);
  const extUntrusted = path.join(srv.workDir, 't11-ext-untrusted');
  runGit(trustedMain, ['worktree', 'add', '-q', '-b', 'ext/untrusted', extUntrusted]);
  srv.clearGitCalls();
  const sExtU = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(extUntrusted)}`);
  assert.equal(sExtU.status, 200);
  assert.equal(sExtU.json?.isWorktree, true);
  assert.equal(sExtU.json?.trusted, false, '非受管外部 Worktree 须主仓与自身双信任');
  assert.deepEqual(srv.readGitCalls(), [], '未双信任的外部 Worktree 绝不得派生任何 Git 子进程');

  // 4) 已信任主仓的受管 Worktree（未单独把 Worktree 写进信任列表）→ 继承主仓信任
  const inheritedWt = path.join(`${trustedMain}-worktrees`, 'wt-inherited');
  runGit(trustedMain, ['worktree', 'add', '-q', '-b', 'gui/wt-inherited', inheritedWt]);
  const sInh = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(inheritedWt)}`);
  assert.equal(sInh.status, 200);
  assert.equal(sInh.json?.isWorktree, true);
  assert.equal(sInh.json?.trusted, true, '受管双向互指 Worktree 应继承主仓信任');
  assert.equal(sInh.json?.isManaged, true);

  // 5) 异常 .git fail-closed：位于已信任父目录内，软链 .git 与畸形 .git 均须按未信任阻断且零 Git 派生
  const trustedParent = path.join(srv.workDir, 't11-trusted-parent');
  fs.mkdirSync(trustedParent, { recursive: true });
  pretrustDir(srv.home, trustedParent);

  const symlinkCase = path.join(trustedParent, 'symlink-git');
  fs.mkdirSync(symlinkCase, { recursive: true });
  fs.symlinkSync(path.join(trustedMain, '.git'), path.join(symlinkCase, '.git'));

  const malformedCase = path.join(trustedParent, 'malformed-git');
  fs.mkdirSync(malformedCase, { recursive: true });
  fs.writeFileSync(path.join(malformedCase, '.git'), 'gitdir: /nonexistent/forged/evil/path\n');

  const forgedManaged = path.join(`${trustedMain}-worktrees`, 'forged-wt');
  fs.mkdirSync(forgedManaged, { recursive: true });
  fs.writeFileSync(path.join(forgedManaged, '.git'), `gitdir: ${path.join(trustedMain, '.git', 'worktrees', 'forged-wt')}\n`);

  srv.clearGitCalls();
  for (const badDir of [symlinkCase, malformedCase, forgedManaged]) {
    const sr = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(badDir)}`);
    assert.equal(sr.status, 200);
    assert.equal(sr.json?.trusted, false, `异常/伪造 .git (${path.basename(badDir)}) 须 fail-closed 返回 trusted:false`);
    const pr = await srv.api('POST', '/api/worktree', { cwd: badDir, name: 'should-block' });
    assert.equal(pr.status, 403, `异常/伪造 .git (${path.basename(badDir)}) POST 应返 403 WORKSPACE_NOT_TRUSTED`);
    assert.equal(pr.json?.code, 'WORKSPACE_NOT_TRUSTED');
  }
  assert.deepEqual(srv.readGitCalls(), [], '异常/软链/伪造 .git 预检失败时绝不得派生任何 Git 子进程');
});

test('T12 [Worktree·prunable 遗留目录与符号链接祖先] 已删受管树查询回退值、未信任零派生与 DELETE 清理', async () => {
  const repo = initGitRepo(path.join(srv.workDir, 't12-prunable'));
  pretrustDir(srv.home, repo);

  const created = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'wt-gone' });
  assert.equal(created.status, 200);
  const wtPath = created.json.path;
  // 模拟被外部直接 rm -rf 删除叶目录（未 prune）
  fs.rmSync(wtPath, { recursive: true, force: true });
  assert.equal(fs.existsSync(wtPath), false);

  // macOS 上同时覆盖 /var/... 符号链接祖先路径与真实路径 /private/var/...
  const probePaths = [wtPath];
  if (process.platform === 'darwin' && wtPath.startsWith('/private/var/')) {
    probePaths.push(wtPath.replace(/^\/private/, ''));
  }

  for (const p of probePaths) {
    const s = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(p)}`);
    assert.equal(s.status, 200, `prunable 查询 (${p}) 应返 200，实际 ${s.status}: ${s.text}`);
    assert.equal(s.json?.isGitRepo, true);
    assert.equal(s.json?.isWorktree, true);
    assert.equal(s.json?.trusted, true);
    assert.equal(s.json?.prunable, true);
    assert.equal(s.json?.dirtyFileCount, 0);
    assert.deepEqual(s.json?.dirtyFiles, []);
    assert.equal(s.json?.aheadCount, 0);
    assert.equal(s.json?.behindCount, 0);
    assert.equal(s.json?.hasActiveProcess, false);
    assert.equal(s.json?.mergeGuidance?.canAutoMerge, false);
    assert.ok(s.json?.mergeGuidance?.blockers?.includes('WORKTREE_PRUNABLE'));
    assert.deepEqual(s.json?.mergeGuidance?.warnings, []);
    assert.deepEqual(s.json?.mergeGuidance?.commands, []);
  }

  // 通过符号链接祖先路径（若存在）清理 prunable 记录
  const deleteTarget = probePaths[probePaths.length - 1];
  const del = await srv.api('DELETE', '/api/worktree', { cwd: repo, path: deleteTarget });
  assert.equal(del.status, 200, `清理 prunable 记录应返 200，实际 ${del.status}: ${del.text}`);
  assert.equal(del.json?.ok, true);

  const afterDel = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(wtPath)}`);
  assert.equal(afterDel.status, 200);
  assert.equal(afterDel.json?.isGitRepo, false);
  assert.equal(afterDel.json?.isWorktree, false);

  // 未信任主仓下的已删受管目录 → 零 Git 派生直接返 trusted:false
  const untrustedRepo = initGitRepo(path.join(srv.workDir, 't12-untrusted-prunable'));
  const uWt = path.join(`${untrustedRepo}-worktrees`, 'wt-u-gone');
  runGit(untrustedRepo, ['worktree', 'add', '-q', '-b', 'gui/wt-u-gone', uWt]);
  fs.rmSync(uWt, { recursive: true, force: true });
  srv.clearGitCalls();
  const sU = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(uWt)}`);
  assert.equal(sU.status, 200);
  assert.equal(sU.json?.trusted, false);
  assert.deepEqual(srv.readGitCalls(), [], '未信任主仓的已删受管路径查询绝不得派生 Git 子进程');
});

test('T13 [Worktree·mergeGuidance 状态机] canAutoMerge === (blockers.length === 0) 与 warnings 严格分离', async () => {
  const repo = initGitRepo(path.join(srv.workDir, 't13-guidance'));
  pretrustDir(srv.home, repo);

  const created = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'wt-state' });
  assert.equal(created.status, 200);
  const wtPath = created.json.path;

  const assertInvariant = (mg, label) => {
    assert.ok(mg && typeof mg === 'object', `${label}: 缺少 mergeGuidance`);
    assert.equal(mg.canAutoMerge, mg.blockers.length === 0, `${label}: 恒等不变量 canAutoMerge === (blockers.length === 0)`);
    for (const cmd of mg.commands || []) {
      assert.equal(/\bgit\s+push\b|reset\s+--hard|clean\s+-fd|--force\b/i.test(cmd), false, `${label}: 严禁生成危险或推送命令: ${cmd}`);
    }
  };

  // 1) 无领先提交 → NO_AHEAD_COMMITS
  let s = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(wtPath)}`);
  assert.equal(s.status, 200, `session-summary 应返 200，实际 ${s.status}: ${s.text}`);
  assertInvariant(s.json.mergeGuidance, '无领先提交');
  assert.ok(s.json.mergeGuidance.blockers.includes('NO_AHEAD_COMMITS'));

  // 2) 领先 1 提交 + 落后主仓 1 提交 + 工作树脏（主仓干净）→ canAutoMerge: true, blockers: [], warnings 含两项
  fs.writeFileSync(path.join(wtPath, 'wt-commit.txt'), 'wt ahead\n');
  runGit(wtPath, ['add', 'wt-commit.txt']);
  runGit(wtPath, ['commit', '-q', '-m', 'wt ahead']);

  fs.writeFileSync(path.join(repo, 'main-commit.txt'), 'main ahead\n');
  runGit(repo, ['add', 'main-commit.txt']);
  runGit(repo, ['commit', '-q', '-m', 'main ahead']);

  fs.writeFileSync(path.join(wtPath, 'wt-dirty.txt'), 'dirty\n');

  s = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(wtPath)}`);
  assert.equal(s.status, 200);
  assertInvariant(s.json.mergeGuidance, '领先+落后+脏树');
  assert.equal(s.json.aheadCount, 1);
  assert.equal(s.json.behindCount, 1);
  assert.deepEqual(s.json.mergeGuidance.blockers, []);
  assert.equal(s.json.mergeGuidance.canAutoMerge, true);
  assert.ok(s.json.mergeGuidance.warnings.includes('WORKTREE_DIRTY'));
  assert.ok(s.json.mergeGuidance.warnings.includes('WORKTREE_BEHIND_MAIN'));
  assert.ok(s.json.mergeGuidance.commands.length >= 1, '满足可合并条件时应提供本地合并命令');

  // 3) 主仓脏 → MAIN_DIRTY
  fs.writeFileSync(path.join(repo, 'main-dirty.txt'), 'main dirty\n');
  s = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(wtPath)}`);
  assert.equal(s.status, 200);
  assertInvariant(s.json.mergeGuidance, '主仓脏');
  assert.ok(s.json.mainDirtyCount > 0);
  assert.ok(s.json.mergeGuidance.blockers.includes('MAIN_DIRTY'));
  fs.rmSync(path.join(repo, 'main-dirty.txt'));

  // 4) Worktree 分离头指针 → DETACHED_HEAD + ahead/behind null + commands []
  runGit(wtPath, ['checkout', '-q', '--detach']);
  s = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(wtPath)}`);
  assert.equal(s.status, 200);
  assertInvariant(s.json.mergeGuidance, 'Worktree 分离头');
  assert.equal(s.json.branch, null);
  assert.equal(s.json.aheadCount, null);
  assert.equal(s.json.behindCount, null);
  assert.ok(s.json.mergeGuidance.blockers.includes('DETACHED_HEAD'));
  assert.deepEqual(s.json.mergeGuidance.commands, []);

  // 恢复 Worktree 分支并让主仓分离头指针 → MAIN_DETACHED_HEAD
  runGit(wtPath, ['checkout', '-q', 'gui/wt-state']);
  runGit(repo, ['checkout', '-q', '--detach']);
  s = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(wtPath)}`);
  assert.equal(s.status, 200);
  assertInvariant(s.json.mergeGuidance, '主仓分离头');
  assert.equal(s.json.mainBranch, null);
  assert.equal(s.json.aheadCount, null);
  assert.equal(s.json.behindCount, null);
  assert.ok(s.json.mergeGuidance.blockers.includes('MAIN_DETACHED_HEAD'));
  assert.deepEqual(s.json.mergeGuidance.commands, []);
});

test('T14 [Worktree·Shell 注入防护] 单引号安全转义与 UNSAFE_BRANCH_NAME / Bidi / 弯单引号阻断命令生成', async () => {
  // 1) 含 ASCII 单引号的合法路径 → POSIX 单引号内 '\'' 安全转义，无双引号展开
  const quotedRepo = initGitRepo(path.join(srv.workDir, "t14-it's-repo"));
  pretrustDir(srv.home, quotedRepo);
  const c1 = await srv.api('POST', '/api/worktree', { cwd: quotedRepo, name: 'wt-safe' });
  assert.equal(c1.status, 200);
  fs.writeFileSync(path.join(c1.json.path, 'a.txt'), '1\n');
  runGit(c1.json.path, ['add', 'a.txt']);
  runGit(c1.json.path, ['commit', '-q', '-m', 'ahead']);

  const sQuoted = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(c1.json.path)}`);
  assert.equal(sQuoted.status, 200);
  assert.equal(sQuoted.json?.mergeGuidance?.canAutoMerge, true);
  assert.ok(sQuoted.json.mergeGuidance.commands.length >= 1);
  const joinedCmds = sQuoted.json.mergeGuidance.commands.join('\n');
  if (process.platform !== 'win32') {
    assert.ok(joinedCmds.includes("it'\\''s-repo"), `POSIX 单引号转义应包含 '\\''，实际: ${joinedCmds}`);
  }
  assert.equal(joinedCmds.includes('"'), false, '合并命令绝不使用会展开变量的双引号');

  // 2) 弯单引号（\u2019）与 Unicode 双向控制符（\u202e）→ 推入 UNSAFE_BRANCH_NAME、canAutoMerge: false、commands: []
  const repo = initGitRepo(path.join(srv.workDir, 't14-unsafe'));
  pretrustDir(srv.home, repo);

  const wtCurly = path.join(srv.workDir, 't14-wt-curly');
  runGit(repo, ['worktree', 'add', '-q', '-b', 'gui/feat-\u2019quote', wtCurly]);
  pretrustDir(srv.home, wtCurly);
  fs.writeFileSync(path.join(wtCurly, 'c.txt'), '1\n');
  runGit(wtCurly, ['add', 'c.txt']);
  runGit(wtCurly, ['commit', '-q', '-m', 'ahead']);

  const wtBidi = path.join(srv.workDir, 't14-wt-\u202ebidi');
  runGit(repo, ['worktree', 'add', '-q', '-b', 'gui/feat-bidi', wtBidi]);
  pretrustDir(srv.home, wtBidi);
  fs.writeFileSync(path.join(wtBidi, 'b.txt'), '1\n');
  runGit(wtBidi, ['add', 'b.txt']);
  runGit(wtBidi, ['commit', '-q', '-m', 'ahead']);

  for (const [label, dir] of [['弯单引号分支', wtCurly], ['Bidi 双向符路径', wtBidi]]) {
    const sr = await srv.api('GET', `/api/worktree/session-summary?cwd=${q(dir)}`);
    assert.equal(sr.status, 200, `${label} 查询应 200，实际 ${sr.status}: ${sr.text}`);
    const mg = sr.json?.mergeGuidance;
    assert.ok(mg?.blockers?.includes('UNSAFE_BRANCH_NAME'), `${label} 必须推入 UNSAFE_BRANCH_NAME，实际 blockers=${JSON.stringify(mg?.blockers)}`);
    assert.equal(mg.canAutoMerge, false, `${label} canAutoMerge 恒为 false`);
    assert.deepEqual(mg.commands, [], `${label} 必须拒绝生成命令 (commands: [])`);
    assert.ok(
      Array.isArray(mg.steps) && mg.steps.some((line) => /[\u4e00-\u9fa5]/.test(line)),
      `${label} 应在 steps 中给出中文人工排查说明`,
    );
  }
});

test('T15 [Worktree·DELETE 清理与非法路径门禁] 默认保留分支、脏树 409、force+deleteBranch、禁删主仓与 INVALID_PATH', async () => {
  const repo = initGitRepo(path.join(srv.workDir, 't15-delete'));
  pretrustDir(srv.home, repo);

  // 1) 干净树默认删除：保留本地分支
  const cClean = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'wt-clean' });
  assert.equal(cClean.status, 200);
  const dClean = await srv.api('DELETE', '/api/worktree', { cwd: repo, path: cClean.json.path });
  assert.equal(dClean.status, 200, `干净 Worktree 清理应 200，实际 ${dClean.status}: ${dClean.text}`);
  assert.equal(dClean.json?.ok, true);
  assert.equal(dClean.json?.branch, 'gui/wt-clean');
  assert.equal(dClean.json?.branchDeleted, false, '默认须保留本地分支');
  assert.equal(fs.existsSync(cClean.json.path), false);
  assert.equal(runGit(repo, ['branch', '--list', 'gui/wt-clean']).stdout.includes('gui/wt-clean'), true);

  // 2) 脏树未带 force → 409 WORKTREE_DIRTY；带 force + deleteBranch → 200 且分支一并删除
  const cDirty = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'wt-dirty' });
  assert.equal(cDirty.status, 200);
  fs.writeFileSync(path.join(cDirty.json.path, 'unsaved.txt'), 'wip\n');

  const dDirtyRefuse = await srv.api('DELETE', '/api/worktree', { cwd: repo, path: cDirty.json.path });
  assert.equal(dDirtyRefuse.status, 409, `脏树未带 force 应返 409，实际 ${dDirtyRefuse.status}: ${dDirtyRefuse.text}`);
  assert.equal(dDirtyRefuse.json?.code, 'WORKTREE_DIRTY');
  assert.ok(Number.isInteger(dDirtyRefuse.json?.dirtyFileCount) && dDirtyRefuse.json.dirtyFileCount >= 1);
  assert.equal(fs.existsSync(cDirty.json.path), true, '拦截后工作树目录不得被删');

  const dDirtyForce = await srv.api('DELETE', '/api/worktree', {
    cwd: repo,
    path: cDirty.json.path,
    force: true,
    deleteBranch: true,
  });
  assert.equal(dDirtyForce.status, 200);
  assert.equal(dDirtyForce.json?.ok, true);
  assert.equal(dDirtyForce.json?.branchDeleted, true);
  assert.equal(dDirtyForce.json?.branchError, null);
  assert.equal(fs.existsSync(cDirty.json.path), false);
  assert.equal(runGit(repo, ['branch', '--list', 'gui/wt-dirty']).stdout, '', '显式 deleteBranch:true 应删除本地分支');

  // 3) 保护拦截：主工作树 400 CANNOT_REMOVE_MAIN；非本仓工作树 400 NOT_REPO_WORKTREE
  const dMain = await srv.api('DELETE', '/api/worktree', { cwd: repo, path: repo });
  assert.equal(dMain.status, 400);
  assert.equal(dMain.json?.code, 'CANNOT_REMOVE_MAIN');

  const unrelated = path.join(srv.workDir, 't15-unrelated');
  fs.mkdirSync(unrelated, { recursive: true });
  const dUnrel = await srv.api('DELETE', '/api/worktree', { cwd: repo, path: unrelated });
  assert.equal(dUnrel.status, 400);
  assert.equal(dUnrel.json?.code, 'NOT_REPO_WORKTREE');

  // 4) 非法 path 形态全部 400 INVALID_PATH
  const badPaths = [
    undefined,
    '',
    123,
    path.join(repo, '..', 'escape'),
    `${repo}/./sub`,
    `${repo}\u0000evil`,
    '\\\\server\\share\\wt',
    '\\\\.\\C:\\wt',
  ];
  for (const bp of badPaths) {
    const r = await srv.api('DELETE', '/api/worktree', bp === undefined ? { cwd: repo } : { cwd: repo, path: bp });
    assert.equal(r.status, 400, `非法 path ${JSON.stringify(bp)} 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'INVALID_PATH', `非法 path ${JSON.stringify(bp)} 错误码须为 INVALID_PATH`);
  }
});

test('T16 [Worktree·活跃进程子目录占用拦截] 子目录活跃会话挡 DELETE 409 WORKTREE_IN_USE，同前缀兄弟树不误伤', async () => {
  const releaseFile = path.join(srv.tmpDir, 't16-release.flag');
  const srvChat = await startIsolatedServer({
    tag: 'worktree-busy',
    fakeClaude: true,
    extraEnv: { R333_HOLD_RELEASE_FILE: releaseFile },
  });
  let streamAbort = null;
  try {
    const repo = initGitRepo(path.join(srvChat.workDir, 't16-repo'));
    pretrustDir(srvChat.home, repo);

    const w1 = await srvChat.api('POST', '/api/worktree', { cwd: repo, name: 'wt-1' });
    const w10 = await srvChat.api('POST', '/api/worktree', { cwd: repo, name: 'wt-10' });
    assert.equal(w1.status, 200);
    assert.equal(w10.status, 200);

    const w1Sub = path.join(w1.json.path, 'apps', 'subpkg');
    fs.mkdirSync(w1Sub, { recursive: true });
    pretrustDir(srvChat.home, w1.json.path);

    // 在 wt-1 的深层子目录拉起一个保持运行态的假 claude 会话
    const chatRes = await srvChat.api('POST', '/api/chat', {
      cwd: w1Sub,
      prompt: 'R333_HOLD active subdirectory session',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assert.equal(chatRes.status, 200, `启动活跃会话应返 200，实际 ${chatRes.status}: ${chatRes.text}`);
    assert.ok(chatRes.json?.pid, '应返回会话进程标识 pid');

    // 读取流直至收到 R333_HOLDING 确认子进程真正运行在 wt-1/apps/subpkg 中
    streamAbort = new AbortController();
    let buf = '';
    const streamRes = await fetch(`${srvChat.baseURL}/api/chat/${encodeURIComponent(chatRes.json.pid)}/stream`, {
      signal: streamAbort.signal,
    });
    const reader = streamRes.body.getReader();
    const dec = new TextDecoder();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader.read(),
        sleep(200).then(() => ({ value: null, done: false })),
      ]);
      if (value) buf += dec.decode(value, { stream: true });
      if (buf.includes('R333_HOLDING')) break;
      if (done) break;
    }
    assert.ok(buf.includes('R333_HOLDING'), `假 claude 进程应已进入活跃运行态，实际流片段: ${buf.slice(0, 300)}`);

    // 1) wt-1 应报告 hasActiveProcess: true 与 ACTIVE_SESSION_RUNNING，且 DELETE 返 409 WORKTREE_IN_USE
    const s1 = await srvChat.api('GET', `/api/worktree/session-summary?cwd=${q(w1.json.path)}`);
    assert.equal(s1.status, 200);
    assert.equal(s1.json?.hasActiveProcess, true, '子目录运行中的会话必须标记 hasActiveProcess: true');
    assert.ok(s1.json?.mergeGuidance?.blockers?.includes('ACTIVE_SESSION_RUNNING'));
    assert.equal(s1.json?.mergeGuidance?.canAutoMerge, false);

    const delBusy = await srvChat.api('DELETE', '/api/worktree', { cwd: repo, path: w1.json.path, force: true });
    assert.equal(delBusy.status, 409, `活跃占用时即使 force:true 也须返 409，实际 ${delBusy.status}: ${delBusy.text}`);
    assert.equal(delBusy.json?.code, 'WORKTREE_IN_USE');
    assert.equal(fs.existsSync(w1.json.path), true, '409 拦截后 wt-1 目录必须完好保留');

    // 2) 同前缀兄弟目录 wt-10 绝不得被误命中，可正常清理
    const s10 = await srvChat.api('GET', `/api/worktree/session-summary?cwd=${q(w10.json.path)}`);
    assert.equal(s10.status, 200);
    assert.equal(s10.json?.hasActiveProcess, false, 'wt-1 占用绝不得误伤同前缀兄弟 wt-10');
    const del10 = await srvChat.api('DELETE', '/api/worktree', { cwd: repo, path: w10.json.path });
    assert.equal(del10.status, 200, `未占用的同前缀兄弟 wt-10 应可正常清理，实际 ${del10.status}: ${del10.text}`);

    // 3) 释放假会话后等待进程退出，再次 DELETE wt-1 成功
    fs.writeFileSync(releaseFile, 'release\n');
    const released = await waitFor(async () => {
      const check = await srvChat.api('GET', `/api/worktree/session-summary?cwd=${q(w1.json.path)}`);
      return check.json?.hasActiveProcess === false;
    }, 10_000, 150);
    assert.equal(released, true, '会话结束后 hasActiveProcess 应恢复 false');

    const delAfter = await srvChat.api('DELETE', '/api/worktree', { cwd: repo, path: w1.json.path });
    assert.equal(delAfter.status, 200, `会话结束后清理 wt-1 应 200，实际 ${delAfter.status}: ${delAfter.text}`);
  } finally {
    try { streamAbort?.abort(); } catch { /* 忽略 */ }
    try { fs.rmSync(releaseFile, { force: true }); } catch { /* 忽略 */ }
    await srvChat.stop();
  }
});

test('T17 [Worktree·会话列表标识扩展] isWorktree/worktreeBranch 准确回退且加载列表零 Git 子进程派生', async () => {
  const repo = initGitRepo(path.join(srv.workDir, 't17-sessions'));
  pretrustDir(srv.home, repo);

  const wt = await srv.api('POST', '/api/worktree', { cwd: repo, name: 'wt-list-badge' });
  assert.equal(wt.status, 200);

  // 1) 主仓会话
  const mainSess = seedSession(srv.home, repo, { title: 'T17 主仓会话', gitBranch: 'main' });
  // 2) 受管 Worktree 会话（不写 gitBranch，验证按托管命名回退 gui/wt-list-badge）
  const wtSess = seedSession(srv.home, wt.json.path, { title: 'T17 受管工作树会话', gitBranch: '' });
  // 3) 非受管外部已删目录会话（不臆测分支名）
  const extMissing = path.join(srv.workDir, 't17-ext-gone-wt');
  const extSess = seedSession(srv.home, extMissing, { title: 'T17 非受管缺失目录会话', gitBranch: '' });

  // 清空 git 观测日志，查询会话列表接口并断言零 Git 派生
  srv.clearGitCalls();

  const mainList = await srv.api('GET', `/api/projects/${q(mainSess.projectHash)}/sessions`);
  assert.equal(mainList.status, 200, `获取主仓会话列表应 200，实际 ${mainList.status}`);
  const wtList = await srv.api('GET', `/api/projects/${q(wtSess.projectHash)}/sessions`);
  assert.equal(wtList.status, 200, `获取 Worktree 会话列表应 200，实际 ${wtList.status}`);
  const extList = await srv.api('GET', `/api/projects/${q(extSess.projectHash)}/sessions`);
  assert.equal(extList.status, 200);

  // 若聚合接口 GET /api/sessions 存在亦一并校验
  const allList = await srv.api('GET', '/api/sessions');
  assert.deepEqual(srv.readGitCalls(), [], '会话列表加载绝不得触发额外 Git 子进程');

  const findRow = (listJson, sid) => {
    const arr = Array.isArray(listJson) ? listJson : (listJson?.sessions || []);
    return arr.find((x) => x && (x.sessionId === sid || x.id === sid));
  };

  const rMain = findRow(mainList.json, mainSess.sessionId);
  assert.ok(rMain, '应找到主仓会话');
  assert.strictEqual(rMain.isWorktree, false, '普通主仓会话 isWorktree 应为 false');
  assert.strictEqual(rMain.worktreeBranch, null, '普通主仓会话 worktreeBranch 应为 null');

  const rWt = findRow(wtList.json, wtSess.sessionId);
  assert.ok(rWt, '应找到受管 Worktree 会话');
  assert.strictEqual(rWt.isWorktree, true, '受管 Worktree 会话 isWorktree 应为 true');
  assert.equal(rWt.worktreeBranch, 'gui/wt-list-badge', '受管工作树会话未写分支时应按托管命名规则回退分支名');

  const rExt = findRow(extList.json, extSess.sessionId);
  assert.ok(rExt, '应找到非受管缺失目录会话');
  assert.strictEqual(rExt.worktreeBranch, null, '非受管缺失目录会话不应臆测 worktreeBranch');

  if (allList.status === 200) {
    const rAllWt = findRow(allList.json, wtSess.sessionId);
    if (rAllWt) {
      assert.strictEqual(rAllWt.isWorktree, true);
      assert.equal(rAllWt.worktreeBranch, 'gui/wt-list-badge');
    }
  }
});
