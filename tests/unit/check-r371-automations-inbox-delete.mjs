#!/usr/bin/env node
// r371: 自动化收件箱单条删除、清空已归档、工作树安全清理与公网受限门禁白盒单测
// node tests/unit/check-r371-automations-inbox-delete.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  parseRawQueryStrict,
  validateAutoId,
  parseStrictQueryBool,
  rejectNonEmptyDeleteBody,
  precheckRunWorkspaceTrust,
  evaluateAndDisposeRunWorktree,
  disposeRunWorktreeForEndpoint,
  hasOtherStaticWorktreeRef,
  clearManagedWorktreePointersForPath,
} from '../../server/routes/automations.js';
import { isTrustedSync } from '../../server/services/workspace-trust.js';
import { readTasksState, mutateTasksState } from '../../server/services/automations-store.js';
import {
  isTunnelRestrictedLocalOnly,
  evaluateManagedTunnelPolicy,
} from '../../server/services/local-only-gate.js';
import {
  normalizeWorktreePathKey,
  findWorktreeMetadataEntry,
  removePrunableWorktreeMetadata,
  verifyManagedBranchesMerged,
  createManagedWorktree,
  isSafeManagedBranchRefName,
  isUnsafeNetworkOrDevicePath,
} from '../../server/services/worktree-ops.js';
import {
  withWorktreePathLock,
  beginWorktreeDisposing,
  endWorktreeDisposing,
  isWorktreePathDisposing,
  registerActiveWorktreePath,
  unregisterActiveWorktreePath,
  isWorktreePathInActiveRun,
  _getWorktreeCoordinationStateForTest,
  _resetRunnerStateForTest,
} from '../../server/services/automations-runner.js';
import { isRunActive } from '../../server/services/automations-scheduler.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_DIR = join(ROOT, 'client');
const requireCjs = createRequire(import.meta.url);

// 最小浏览器全局替身（用于 esbuild 打包后在 Node 跑前端纯函数与 Zustand store 实测）
{
  const mem = new Map();
  const storage = {
    get length() { return mem.size; },
    key: (i) => [...mem.keys()][i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => mem.clear(),
  };
  const noop = () => {};
  globalThis.window = globalThis;
  Object.assign(globalThis, {
    localStorage: storage,
    sessionStorage: storage,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    location: { href: 'http://127.0.0.1:6999/', origin: 'http://127.0.0.1:6999', protocol: 'http:', host: '127.0.0.1:6999', hostname: '127.0.0.1', port: '6999', pathname: '/' },
    document: {
      hidden: false,
      visibilityState: 'visible',
      hasFocus: () => true,
      addEventListener: noop,
      removeEventListener: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  });
}

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${err?.stack || err?.message || err}`);
  }
}

function assertInvalidInput(fn, msg) {
  assert.throws(fn, (err) => err?.status === 400 && err?.code === 'AUTO_INVALID_INPUT', msg);
}

function gitSync(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

async function loadFrontendBundle() {
  const esbuild = requireCjs(join(CLIENT_DIR, 'node_modules/esbuild'));
  requireCjs(join(CLIENT_DIR, 'node_modules/react-dom/server'));
  const work = fs.mkdtempSync(join(tmpdir(), 'cgui-r371-fe-'));
  const entry = join(work, 'entry.jsx');
  const src = (p) => JSON.stringify(join(CLIENT_DIR, 'src', p));
  fs.writeFileSync(entry, [
    "import React from 'react';",
    "import { renderToStaticMarkup } from 'react-dom/server';",
    `export * as automationStore from ${src('stores/automationStore.js')};`,
    `export * as sessionStore from ${src('stores/sessionStore.js')};`,
    `export * as automationsPanel from ${src('components/AutomationsPanel.jsx')};`,
    `import { AutomationsPanel } from ${src('components/AutomationsPanel.jsx')};`,
    'export const renderAutomationsPanel = (props) => renderToStaticMarkup(React.createElement(AutomationsPanel, props));',
  ].join('\n'));
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    outfile: join(work, 'bundle.cjs'),
    jsx: 'automatic',
    nodePaths: [join(CLIENT_DIR, 'node_modules')],
    logLevel: 'silent',
    loader: { '.js': 'jsx', '.css': 'empty', '.svg': 'empty', '.png': 'empty' },
  });
  const mod = requireCjs(join(work, 'bundle.cjs'));
  return { ...mod, cleanup: () => fs.rmSync(work, { recursive: true, force: true }) };
}

// 1. 原始查询串单源无原型 Map 解析器与请求体/ID/布尔强校验
await check('1. 原始查询串单源无原型 Map 扫描器拦截原型污染/空段/无=/嵌套/重复/未知键/坏编码，+ 保持字面', () => {
  const allowSingle = new Set(['worktreePolicy', 'deleteBranch']);
  const allowBatch = new Set(['scope', 'taskId', 'keepWorktrees']);

  const empty1 = parseRawQueryStrict('/api/automations/runs/r1', allowSingle);
  assert.equal(Object.getPrototypeOf(empty1), null);
  assert.equal(Object.keys(empty1).length, 0);

  const empty2 = parseRawQueryStrict('/api/automations/runs/r1?', allowSingle);
  assert.equal(Object.getPrototypeOf(empty2), null);
  assert.equal(Object.keys(empty2).length, 0);

  const okBatch = parseRawQueryStrict('/api/automations/runs?scope=archived&taskId=a+b&keepWorktrees=1', allowBatch);
  assert.equal(okBatch.scope, 'archived');
  assert.equal(okBatch.taskId, 'a+b', '+ 不得被转成空格');
  assert.equal(okBatch.keepWorktrees, '1');

  for (const badUrl of [
    '/api/automations/runs?__proto__=x',
    '/api/automations/runs?%5F%5Fproto%5F%5F=x',
    '/api/automations/runs?constructor=1',
    '/api/automations/runs?prototype=1',
    '/api/automations/runs?scope=archived&',
    '/api/automations/runs?&scope=archived',
    '/api/automations/runs?scope=archived&&keepWorktrees=1',
    '/api/automations/runs?scope',
    '/api/automations/runs?=archived',
    '/api/automations/runs?a[b]=1',
    '/api/automations/runs?a%5Bb%5D=1',
    '/api/automations/runs?scope=archived&scope=archived',
    '/api/automations/runs?scope=archived&unknown=1',
    '/api/automations/runs?scope=%ZZ',
  ]) {
    assertInvalidInput(() => parseRawQueryStrict(badUrl, allowBatch), `应拒收非法查询串: ${badUrl}`);
  }

  // ID 与布尔校验
  assert.equal(validateAutoId('run-abc_123', 'runId'), 'run-abc_123');
  for (const badId of ['', ' ', ' abc', 'abc ', '.', '..', 'a/b', 'a\\b', 'a\x00b', 'a'.repeat(129)]) {
    assertInvalidInput(() => validateAutoId(badId, 'runId'), `应拒收非法 ID: ${JSON.stringify(badId)}`);
  }

  assert.equal(parseStrictQueryBool(undefined, true, 'deleteBranch'), true);
  assert.equal(parseStrictQueryBool('true', false, 'deleteBranch'), true);
  assert.equal(parseStrictQueryBool('1', false, 'deleteBranch'), true);
  assert.equal(parseStrictQueryBool('false', true, 'deleteBranch'), false);
  assert.equal(parseStrictQueryBool('0', true, 'deleteBranch'), false);
  for (const badBool of ['', 'yes', 'no', '2', 'TRUE']) {
    assertInvalidInput(() => parseStrictQueryBool(badBool, true, 'deleteBranch'), `应拒收非法布尔: ${badBool}`);
  }

  // 请求体与 Content-Length 拒收规则
  assert.doesNotThrow(() => rejectNonEmptyDeleteBody({ headers: {} }));
  assert.doesNotThrow(() => rejectNonEmptyDeleteBody({ headers: { 'content-length': '0' } }));
  assert.doesNotThrow(() => rejectNonEmptyDeleteBody({ headers: { 'content-length': ' 00 ' } }));
  for (const badReq of [
    { headers: { 'content-length': '2' } },
    { headers: { 'content-length': 'abc' } },
    { headers: { 'content-length': '-0' } },
    { headers: { 'content-length': ['0', '0'] } },
    { headers: { 'transfer-encoding': 'chunked' } },
    { headers: {}, rawHeaders: ['Content-Length', '0', 'Content-Length', '0'] },
    { headers: {}, body: { scope: 'archived' } },
    { headers: {}, body: 'x' },
    { headers: {}, body: [], jsonBodyBytes: 2 },
    { headers: {}, body: {}, jsonBodyBytes: 2 },
  ]) {
    assertInvalidInput(() => rejectNonEmptyDeleteBody(badReq), '应拒收非空体或非法 Content-Length');
  }
});

// 2. 公网受限门禁与 standard POST 既有契约兼容
await check('2. local-only-gate：DELETE /api/automations* 全变体封口 LOCAL_ONLY，standard POST 仍返 TUNNEL_SCOPE_RESTRICTED', () => {
  for (const p of [
    '/api/automations/runs',
    '/api/automations/runs/r1',
    '/api/automations/runs/r1/worktree',
    '/api/automations/t1',
    '//API/Automations/Runs/r1/',
  ]) {
    assert.equal(isTunnelRestrictedLocalOnly('DELETE', p), true, `DELETE ${p} 必须命中 LOCAL_ONLY`);
    assert.equal(evaluateManagedTunnelPolicy('standard', 'DELETE', p).code, 'LOCAL_ONLY');
    assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'DELETE', p).code, 'LOCAL_ONLY');
    assert.equal(evaluateManagedTunnelPolicy('lan-parity', 'DELETE', p).allowed, true);
  }
  assert.equal(isTunnelRestrictedLocalOnly('POST', '/api/automations'), false);
  const postVerdict = evaluateManagedTunnelPolicy('standard', 'POST', '/api/automations');
  assert.equal(postVerdict.allowed, false);
  assert.equal(postVerdict.code, 'TUNNEL_SCOPE_RESTRICTED');
  assert.equal(isRunActive('non-existent-run-id'), false);
});

// 3. 纯 FS 信任前置（未信任目录 / .git 软链 / 未信任 gitdir / 无 .git 时零 git 子进程）
await check('3. precheckRunWorkspaceTrust：未信任目录/.git 软链/未信任 gitdir/无 .git 均零 git 子进程', async () => {
  const work = await fsp.mkdtemp(join(tmpdir(), 'cgui-r371-precheck-'));
  try {
    const trustedSet = new Set();
    const trustGateFn = async (dir) => {
      const key = normalizeWorktreePathKey(await fsp.realpath(dir));
      return trustedSet.has(key)
        ? null
        : { status: 403, body: { ok: false, code: 'WORKSPACE_NOT_TRUSTED', error: 'not trusted' } };
    };

    let gitCalls = 0;
    const countingFindGitRoot = async (cwd) => {
      gitCalls += 1;
      return cwd;
    };

    // 3.1 不存在的 cwd -> cwd_unavailable，0 git
    const rMissing = await precheckRunWorkspaceTrust(join(work, 'missing'), {
      trustGateFn,
      findGitRootFn: countingFindGitRoot,
    });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.kind, 'cwd_unavailable');
    assert.equal(gitCalls, 0);

    // 3.2 未信任目录 -> workspace_not_trusted，0 git
    const untrustedDir = join(work, 'untrusted');
    await fsp.mkdir(untrustedDir);
    const rUntrusted = await precheckRunWorkspaceTrust(untrustedDir, {
      trustGateFn,
      findGitRootFn: countingFindGitRoot,
    });
    assert.equal(rUntrusted.ok, false);
    assert.equal(rUntrusted.kind, 'workspace_not_trusted');
    assert.equal(gitCalls, 0);

    // 3.3 .git 为软链 -> worktree_untrusted，0 git
    const symlinkRepo = join(work, 'symlink-git');
    const fakeGitTarget = join(work, 'fake-git-dir');
    await fsp.mkdir(symlinkRepo);
    await fsp.mkdir(fakeGitTarget);
    await fsp.symlink(fakeGitTarget, join(symlinkRepo, '.git'));
    trustedSet.add(normalizeWorktreePathKey(await fsp.realpath(symlinkRepo)));
    const rSym = await precheckRunWorkspaceTrust(symlinkRepo, {
      trustGateFn,
      findGitRootFn: countingFindGitRoot,
    });
    assert.equal(rSym.ok, false);
    assert.equal(rSym.kind, 'worktree_untrusted');
    assert.equal(gitCalls, 0);

    // 3.4 .git 为 gitdir: 普通文件但指向未信任目录 -> worktree_untrusted，0 git
    const gitdirFileRepo = join(work, 'gitdir-file');
    const extGitDir = join(work, 'ext-gitdir');
    await fsp.mkdir(gitdirFileRepo);
    await fsp.mkdir(extGitDir);
    await fsp.writeFile(join(gitdirFileRepo, '.git'), `gitdir: ${extGitDir}\n`, 'utf8');
    trustedSet.add(normalizeWorktreePathKey(await fsp.realpath(gitdirFileRepo)));
    const rGitdir = await precheckRunWorkspaceTrust(gitdirFileRepo, {
      trustGateFn,
      findGitRootFn: countingFindGitRoot,
    });
    assert.equal(rGitdir.ok, false);
    assert.equal(rGitdir.kind, 'worktree_untrusted');
    assert.equal(gitCalls, 0);

    // 3.5 无 .git 候选根 -> no_git_root，0 git
    const plainDir = join(work, 'plain-no-git');
    await fsp.mkdir(plainDir);
    trustedSet.add(normalizeWorktreePathKey(await fsp.realpath(plainDir)));
    const rNoGit = await precheckRunWorkspaceTrust(plainDir, {
      trustGateFn,
      findGitRootFn: countingFindGitRoot,
    });
    assert.equal(rNoGit.ok, false);
    assert.equal(rNoGit.kind, 'no_git_root');
    assert.equal(gitCalls, 0);

    // 3.6 子目录已信任但父仓未信任 -> workspace_not_trusted，0 git
    const parentRepo = join(work, 'parent-untrusted-repo');
    const childSub = join(parentRepo, 'sub');
    await fsp.mkdir(join(parentRepo, '.git'), { recursive: true });
    await fsp.mkdir(childSub, { recursive: true });
    trustedSet.add(normalizeWorktreePathKey(await fsp.realpath(childSub)));
    const rParentUntrusted = await precheckRunWorkspaceTrust(childSub, {
      trustGateFn,
      findGitRootFn: countingFindGitRoot,
    });
    assert.equal(rParentUntrusted.ok, false);
    assert.equal(rParentUntrusted.kind, 'workspace_not_trusted');
    assert.equal(gitCalls, 0);

    // 3.7 合法已信任仓库 -> ok: true，此时才调用 findGitRoot（1 次）
    trustedSet.add(normalizeWorktreePathKey(await fsp.realpath(parentRepo)));
    const rOk = await precheckRunWorkspaceTrust(childSub, {
      trustGateFn,
      findGitRootFn: async () => {
        gitCalls += 1;
        return parentRepo;
      },
    });
    assert.equal(rOk.ok, true);
    assert.equal(gitCalls, 1);
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
});

// 3b. 工作树 <wtPath>/.git 软链与篡改 gitdir 双向指针拦截（全程零 git 子进程且信任表零污染）
await check('3b. evaluateAndDisposeRunWorktree：<wtPath>/.git 软链或伪造 gitdir 均零 git 子进程拦截且不污染信任表', async () => {
  const work = await fsp.mkdtemp(join(tmpdir(), 'cgui-r371-wtgit-'));
  try {
    const mainRepo = join(work, 'main-repo');
    const evilRepo = join(work, 'evil-repo');
    await fsp.mkdir(mainRepo);
    await fsp.mkdir(evilRepo);
    gitSync(mainRepo, ['init']);
    await fsp.writeFile(join(mainRepo, 'a.txt'), 'main\n');
    gitSync(mainRepo, ['add', '.']);
    gitSync(mainRepo, ['commit', '-m', 'init main']);

    gitSync(evilRepo, ['init']);
    await fsp.writeFile(join(evilRepo, 'e.txt'), 'evil\n');
    gitSync(evilRepo, ['add', '.']);
    gitSync(evilRepo, ['commit', '-m', 'init evil']);

    const mainReal = await fsp.realpath(mainRepo);
    const evilReal = await fsp.realpath(evilRepo);
    const container = join(path.dirname(mainReal), `${path.basename(mainReal)}-worktrees`);
    await fsp.mkdir(container, { recursive: true });

    // 建两棵真实受管工作树，随后篡改其内部 .git
    const wtSym = join(container, 'auto-audit-sym');
    const wtFakeGitdir = join(container, 'auto-audit-gitdir');
    gitSync(mainReal, ['worktree', 'add', '-b', 'gui/auto-audit-sym', '--', wtSym, 'HEAD']);
    gitSync(mainReal, ['worktree', 'add', '-b', 'gui/auto-audit-gitdir', '--', wtFakeGitdir, 'HEAD']);

    // 夹具 1：受管工作树目录本身是普通目录，但内部 <wtPath>/.git 被替换为指向未信任仓库 .git 的软链
    await fsp.rm(join(wtSym, '.git'), { force: true });
    await fsp.symlink(join(evilReal, '.git'), join(wtSym, '.git'));

    // 夹具 2：受管工作树目录本身是普通目录，但内部 <wtPath>/.git 被篡改为指向未信任仓库的 gitdir: 普通文件
    const evilWtMeta = join(evilReal, '.git', 'worktrees', 'fake-wt');
    await fsp.mkdir(evilWtMeta, { recursive: true });
    await fsp.writeFile(join(evilWtMeta, 'gitdir'), `${join(wtFakeGitdir, '.git')}\n`, 'utf8');
    await fsp.writeFile(join(wtFakeGitdir, '.git'), `gitdir: ${evilWtMeta}\n`, 'utf8');

    const trustedMainKey = normalizeWorktreePathKey(mainReal);
    let gitCalls = 0;
    let internalTrustCalls = 0;
    const sharedDeps = {
      trustGateFn: async (dir) => {
        const k = normalizeWorktreePathKey(await fsp.realpath(dir));
        return k === trustedMainKey
          ? null
          : { status: 403, body: { ok: false, code: 'WORKSPACE_NOT_TRUSTED', error: 'untrusted' } };
      },
      findGitRootFn: async (cwd) => { gitCalls += 1; return cwd; },
      isManagedWorktreeTrustedForInternalFn: async () => { internalTrustCalls += 1; return { trusted: true }; },
      listWorktreesFn: async () => { gitCalls += 1; return []; },
      inspectWorktreeChangesFn: async () => { gitCalls += 1; return { dirtyFileCount: 0, aheadCommitCount: 0 }; },
      verifyManagedBranchesMergedFn: async () => { gitCalls += 1; return { status: 'ok', verifiedBranches: [] }; },
      removeManagedWorktreeFn: async () => { gitCalls += 1; return { ok: true }; },
    };

    for (const [label, wtPath, branch] of [
      ['.git 软链', wtSym, 'gui/auto-audit-sym'],
      ['伪造 gitdir: 文件', wtFakeGitdir, 'gui/auto-audit-gitdir'],
    ]) {
      const fakeRun = {
        id: `run-${branch}`,
        cwd: mainReal,
        worktree: { path: wtPath, branch, baseHead: 'a'.repeat(40), status: 'retained' },
      };

      // force_clean -> 403 AUTO_WORKTREE_UNTRUSTED
      await assert.rejects(
        () => evaluateAndDisposeRunWorktree({ run: fakeRun, policy: 'force_clean', deps: sharedDeps }),
        (err) => err?.status === 403 && err?.code === 'AUTO_WORKTREE_UNTRUSTED',
        `${label}: force_clean 必须拒返 403 AUTO_WORKTREE_UNTRUSTED`,
      );

      // block -> untrusted (null, null)
      const blockRes = await evaluateAndDisposeRunWorktree({ run: fakeRun, policy: 'block', deps: sharedDeps });
      assert.equal(blockRes.action, 'block', `${label}: block 必须阻断`);
      assert.equal(blockRes.reason, 'untrusted', `${label}: block 原因须为 untrusted`);
      assert.equal(blockRes.dirtyFileCount, null);
      assert.equal(blockRes.aheadCommitCount, null);

      assert.equal(gitCalls, 0, `${label}: 拦截时全程必须零 git 子进程`);
      assert.equal(internalTrustCalls, 0, `${label}: 绝不得进入 isManagedWorktreeTrustedForInternal 污染信任表`);
      assert.equal(isTrustedSync(wtPath), false, `${label}: managedWorktreeInternal 信任表必须保持未污染`);
    }

    // 夹具 3：普通 .git 文件指向不存在路径（损坏 gitfile）→ block 返 unverifiable，force_clean 返 403 AUTO_WORKTREE_UNTRUSTED，均零 git 且不污染信任表
    const wtBroken = join(container, 'auto-audit-broken');
    gitSync(mainReal, ['worktree', 'add', '-b', 'gui/auto-audit-broken', '--', wtBroken, 'HEAD']);
    await fsp.writeFile(join(wtBroken, '.git'), 'gitdir: /nonexistent/broken-gitdir-audit\n', 'utf8');
    const brokenRun = {
      id: 'run-broken-gitfile',
      cwd: mainReal,
      worktree: { path: wtBroken, branch: 'gui/auto-audit-broken', baseHead: 'a'.repeat(40), status: 'retained' },
    };
    const brokenBlock = await evaluateAndDisposeRunWorktree({ run: brokenRun, policy: 'block', deps: sharedDeps });
    assert.equal(brokenBlock.action, 'block');
    assert.equal(brokenBlock.reason, 'unverifiable');
    assert.equal(brokenBlock.dirtyFileCount, null);
    assert.equal(brokenBlock.aheadCommitCount, null);
    await assert.rejects(
      () => evaluateAndDisposeRunWorktree({ run: brokenRun, policy: 'force_clean', deps: sharedDeps }),
      (err) => err?.status === 403 && err?.code === 'AUTO_WORKTREE_UNTRUSTED',
    );
    assert.equal(gitCalls, 0);
    assert.equal(internalTrustCalls, 0);
    assert.equal(isTrustedSync(wtBroken), false);

    // 夹具 4：DELETE /runs/:runId/worktree 核心（disposeRunWorktreeForEndpoint）对悬空软链与伪造 .git 零 git 子进程拒 403 AUTO_WORKTREE_UNTRUSTED
    const wtDangling = join(container, 'auto-audit-dangling');
    await fsp.symlink(join(work, 'never-exists-target'), wtDangling);
    for (const [label, targetWt] of [
      ['悬空软链工作树', wtDangling],
      ['工作树 .git 软链', wtSym],
      ['工作树伪造 gitdir: 文件', wtFakeGitdir],
    ]) {
      await assert.rejects(
        () => disposeRunWorktreeForEndpoint({
          hit: {
            id: `ep-${label}`,
            taskId: 't-audit',
            cwd: mainReal,
            worktree: { path: targetWt, branch: 'gui/auto-audit-sym', status: 'retained' },
          },
          force: true,
          deleteBranch: true,
          deps: {
            ...sharedDeps,
            dirtyFilesFn: async () => { gitCalls += 1; return []; },
            isTaskRunningFn: () => false,
            isWorktreePathInActiveRunFn: async () => false,
          },
        }),
        (err) => err?.status === 403 && err?.code === 'AUTO_WORKTREE_UNTRUSTED',
        `DELETE /runs/:runId/worktree (${label}) 必须拒返 403 AUTO_WORKTREE_UNTRUSTED`,
      );
      assert.equal(gitCalls, 0, `DELETE /runs/:runId/worktree (${label}) 必须零 git 子进程`);
      assert.equal(internalTrustCalls, 0, `DELETE /runs/:runId/worktree (${label}) 不得污染信任表`);
      assert.equal(isTrustedSync(targetWt), false);
    }

    // 补强分支名与 Windows 长路径校验断言
    for (const badBranch of [
      'gui/auto-x@{0}',
      'gui/auto-a//b',
      'gui/auto-a/.b',
      'gui/auto-a.lock/b',
      'gui/auto-a]b',
    ]) {
      assert.equal(isSafeManagedBranchRefName(badBranch, 'gui/auto-'), false, `必须拒绝非法分支名: ${badBranch}`);
    }
    assert.equal(isSafeManagedBranchRefName('gui/auto-task1-ok_2', 'gui/auto-'), true);

    assert.equal(isUnsafeNetworkOrDevicePath('\\\\?\\C:\\repo\\.git', 'win32'), false, 'win32 必须放行合法长路径盘符 \\\\?\\C:\\...');
    assert.equal(isUnsafeNetworkOrDevicePath('\\\\server\\share', 'win32'), true, 'win32 必须拦截 UNC \\\\server\\share');
    assert.equal(isUnsafeNetworkOrDevicePath('//server/share', 'win32'), true, 'win32 必须拦截 //server/share');
    assert.equal(isUnsafeNetworkOrDevicePath('\\\\?\\UNC\\server\\share', 'win32'), true, 'win32 必须拦截 \\\\?\\UNC\\...');
    assert.equal(isUnsafeNetworkOrDevicePath('\\\\.\\PhysicalDrive0', 'win32'), true, 'win32 必须拦截设备路径 \\\\.\\PhysicalDrive0');
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
});

// 4. 真实 Git 仓库：受管分支合入核验（含 0/0 兜底）+ 定向清元数据不误扫同仓他树 + 并发锁/引用计数
await check('4. worktree-ops & runner 并发协调：受管分支合入核验、定向清元数据不误扫同仓他树、锁回收与 runId 引用计数', async () => {
  const work = await fsp.mkdtemp(join(tmpdir(), 'cgui-r371-git-'));
  try {
    const repo = join(work, 'repo');
    await fsp.mkdir(repo);
    gitSync(repo, ['init']);
    await fsp.writeFile(join(repo, 'README.md'), 'init\n');
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'init']);
    const repoReal = await fsp.realpath(repo);

    // 建 2 棵受管工作树（直接使用真实 git worktree add，规避测试进程 trustCache 依赖）
    const container = join(path.dirname(repoReal), `${path.basename(repoReal)}-worktrees`);
    await fsp.mkdir(container, { recursive: true });
    const wtA = join(container, 'auto-task1-runA');
    const wtB = join(container, 'auto-task1-runB');
    gitSync(repoReal, ['worktree', 'add', '-b', 'gui/auto-task1-runA', '--', wtA, 'HEAD']);
    gitSync(repoReal, ['worktree', 'add', '-b', 'gui/auto-task1-runB', '--', wtB, 'HEAD']);

    // 在 wtB 上提交一个未合入主仓的新提交
    await fsp.writeFile(join(wtB, 'unmerged.txt'), 'unmerged\n');
    gitSync(wtB, ['add', '.']);
    gitSync(wtB, ['commit', '-m', 'unmerged work']);

    const realGitIn = async (cwd, args) => ({ stdout: gitSync(cwd, args), stderr: '' });
    const realGitInAsync = async (cwd, args) => {
      try {
        return { stdout: gitSync(cwd, args), stderr: '' };
      } catch (e) {
        const err = new Error(e.message);
        err.code = e.status;
        err.status = e.status;
        err.stderr = e.stderr;
        throw err;
      }
    };
    void realGitIn;

    // 已合入分支通过，不存在分支跳过，非受管前缀忽略
    const okRes = await verifyManagedBranchesMerged(
      repoReal,
      ['gui/auto-task1-runA', 'gui/auto-missing-branch', 'feature/user-branch'],
      { gitInFn: realGitInAsync },
    );
    assert.equal(okRes.status, 'ok');
    assert.deepEqual(okRes.verifiedBranches, ['gui/auto-task1-runA']);

    // 未合入分支精确报 dirty_or_ahead 且 aheadVsHead === 1
    const unmergedRes = await verifyManagedBranchesMerged(
      repoReal,
      ['gui/auto-task1-runB'],
      { gitInFn: realGitInAsync },
    );
    assert.equal(unmergedRes.status, 'dirty_or_ahead');
    assert.equal(unmergedRes.aheadVsHead, 1);

    // 极端 rev-list 返回 0 时兜底为 1（绝不示 0/0）
    const floorRes = await verifyManagedBranchesMerged(repoReal, ['gui/auto-floor'], {
      gitInFn: async (_cwd, args) => {
        if (args[0] === 'show-ref') return { stdout: '' };
        if (args[0] === 'merge-base') {
          const e = new Error('not ancestor');
          e.code = 1;
          throw e;
        }
        if (args[0] === 'rev-list') return { stdout: '0\n' };
        return { stdout: '' };
      },
    });
    assert.equal(floorRes.status, 'dirty_or_ahead');
    assert.equal(floorRes.aheadVsHead, 1, 'rev-list 异常返回 0 时须兜底为 1，绝不出现 0/0');

    // 定向移除 wtA 的 prunable 元数据，验证同仓 wtB 元数据完好不被误扫
    await fsp.rm(wtA, { recursive: true, force: true });
    await fsp.rm(wtB, { recursive: true, force: true });
    const metaA = await findWorktreeMetadataEntry(repoReal, wtA);
    const metaB = await findWorktreeMetadataEntry(repoReal, wtB);
    assert.ok(metaA && metaB, '双 prunable 元数据条目均应可定位');
    const rmRes = await removePrunableWorktreeMetadata(repoReal, wtA);
    assert.equal(rmRes.removed, true);
    assert.equal(await findWorktreeMetadataEntry(repoReal, wtA), null, '目标 wtA 元数据应被精准移除');
    assert.ok(await findWorktreeMetadataEntry(repoReal, wtB), '同仓他树 wtB 元数据不得被误扫');

    // 路径锁串行化 + 尾节点回收 + disposing 计数 + runId 引用计数不误抹他 Run
    _resetRunnerStateForTest();
    const order = [];
    await Promise.all([
      withWorktreePathLock('/tmp/k1', async () => {
        order.push('a-start');
        await new Promise((r) => setTimeout(r, 25));
        order.push('a-end');
      }),
      withWorktreePathLock('/tmp/k1', async () => {
        order.push('b-start');
        order.push('b-end');
      }),
    ]);
    assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);
    assert.deepEqual(_getWorktreeCoordinationStateForTest().lockKeys, [], '尾节点完成后锁键必须回收');

    beginWorktreeDisposing('/tmp/k1');
    assert.equal(isWorktreePathDisposing('/tmp/k1'), true);
    endWorktreeDisposing('/tmp/k1');
    assert.equal(isWorktreePathDisposing('/tmp/k1'), false);

    registerActiveWorktreePath('/tmp/k-shared', 'run-1');
    registerActiveWorktreePath('/tmp/k-shared', 'run-2');
    unregisterActiveWorktreePath('/tmp/k-shared', 'run-1');
    assert.equal(await isWorktreePathInActiveRun('/tmp/k-shared'), true, '撤回 run-1 不得误抹 run-2 活跃占用');
    unregisterActiveWorktreePath('/tmp/k-shared', 'run-2');
    assert.equal(await isWorktreePathInActiveRun('/tmp/k-shared'), false);
    _resetRunnerStateForTest();
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
    void createManagedWorktree;
  }
});

// 4b. 静态共享判定口径：同任务 reuse 最后一条不误判 shared + 跨任务仍判 shared + 清树同步清空任务托管指针
await check('4b. 静态共享口径与任务托管指针清理：同任务 reuse 最后一条不误判 shared，跨任务仍判 shared，清树后清空任务指针', async () => {
  const wtPath = '/tmp/repo-worktrees/auto-taskA-reuse';
  const normKey = normalizeWorktreePathKey(wtPath);
  const keyMap = new Map([[wtPath, normKey]]);

  const runsOnlyLast = [
    { id: 'r-last', taskId: 'task-A', worktree: { path: wtPath, status: 'retained' } },
  ];
  const runsTwo = [
    { id: 'r-1', taskId: 'task-A', worktree: { path: wtPath, status: 'retained' } },
    { id: 'r-2', taskId: 'task-A', worktree: { path: wtPath, status: 'retained' } },
  ];
  const tasksSameOnly = [
    { id: 'task-A', managedWorktreePath: wtPath, managedWorktreeBranch: 'gui/auto-taskA-reuse', managedWorktreeBaseHead: 'a'.repeat(40) },
  ];
  const tasksCross = [
    ...tasksSameOnly,
    { id: 'task-B', managedWorktreePath: wtPath, managedWorktreeBranch: 'gui/auto-taskA-reuse', managedWorktreeBaseHead: 'a'.repeat(40) },
  ];

  // 同任务有 2 条 Run 时删其中 1 条：因另一条 Run 仍在 → 判 shared
  assert.equal(
    hasOtherStaticWorktreeRef(runsTwo, tasksSameOnly, keyMap, normKey, new Set(['r-1']), new Set(['task-A'])),
    true,
    '存在其他未删 retained Run 时必须判 shared',
  );
  // 同任务仅剩最后 1 条 Run 时：排除自身 taskId 的 managedWorktreePath → 不误判 shared
  assert.equal(
    hasOtherStaticWorktreeRef(runsOnlyLast, tasksSameOnly, keyMap, normKey, new Set(['r-last']), new Set(['task-A'])),
    false,
    '同任务 reuse 最后一条 Run 不得因自身 managedWorktreePath 误判 shared',
  );
  // 跨任务（t.id !== run.taskId）持有同路径 managedWorktreePath → 仍判 shared
  assert.equal(
    hasOtherStaticWorktreeRef(runsOnlyLast, tasksCross, keyMap, normKey, new Set(['r-last']), new Set(['task-A'])),
    true,
    '其他不同存活任务持有同 managedWorktreePath 时仍须判 shared',
  );

  // 隔离临时 HOME 实测 clearManagedWorktreePointersForPath 精确清空目标路径任务指针且不影响无关任务
  const origHome = process.env.HOME;
  const fakeHome = await fsp.mkdtemp(join(tmpdir(), 'cgui-r371-home-'));
  try {
    process.env.HOME = fakeHome;
    const realWt = join(fakeHome, 'repo-worktrees', 'auto-tA-reuse');
    const otherWt = join(fakeHome, 'repo-worktrees', 'auto-tC-reuse');
    await mutateTasksState((state) => {
      state.tasks = [
        {
          id: 'task-A',
          name: 'Reuse A',
          managedWorktreePath: realWt,
          managedWorktreeBranch: 'gui/auto-tA-reuse',
          managedWorktreeBaseHead: '1'.repeat(40),
        },
        {
          id: 'task-C',
          name: 'Reuse C',
          managedWorktreePath: otherWt,
          managedWorktreeBranch: 'gui/auto-tC-reuse',
          managedWorktreeBaseHead: '2'.repeat(40),
        },
      ];
      return { changed: true };
    });

    const cleared = await clearManagedWorktreePointersForPath(realWt);
    assert.equal(cleared, true, '命中目标路径时应返回 true');
    const after = await readTasksState();
    const tA = after.tasks.find((t) => t.id === 'task-A');
    const tC = after.tasks.find((t) => t.id === 'task-C');
    assert.equal(tA.managedWorktreePath, null, '目标任务 managedWorktreePath 必须清空');
    assert.equal(tA.managedWorktreeBranch, null, '目标任务 managedWorktreeBranch 必须清空');
    assert.equal(tA.managedWorktreeBaseHead, null, '目标任务 managedWorktreeBaseHead 必须清空');
    assert.equal(tC.managedWorktreePath, otherWt, '无关任务托管指针不得被修改');
  } finally {
    process.env.HOME = origHome;
    await fsp.rm(fakeHome, { recursive: true, force: true });
  }
});

// 5. 前端 9 态 isAutomationDeleteRestricted、四分支 409 弹窗规格与 automationStore 双路幂等/超大批/防抖切页取消
const fe = await loadFrontendBundle();
try {
  await check('5. 前端 9 态 isAutomationDeleteRestricted 真值表 + 409 四分支弹窗规格', () => {
    const { isAutomationDeleteRestricted, buildRetainedWorktreeDialogSpec } = fe.automationsPanel;

    // 9 态真值表（含静态外置隧道与异常 isLocal:true && viaTunnel:true）
    assert.equal(isAutomationDeleteRestricted(null), true, '态 1: null 须 Fail-Closed');
    assert.equal(isAutomationDeleteRestricted({ resolved: false, isLocal: true, viaTunnel: false, accessProfile: null }), true, '态 2: 未解析态须 Fail-Closed');
    assert.equal(isAutomationDeleteRestricted({ resolved: true, isLocal: true, viaTunnel: false, accessProfile: null }), false, '态 3: 本机放行');
    assert.equal(isAutomationDeleteRestricted({ resolved: true, isLocal: false, viaTunnel: false, accessProfile: null }), false, '态 4: 局域网直连放行');
    assert.equal(isAutomationDeleteRestricted({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'lan-parity' }), false, '态 5: 动态托管 lan-parity 放行');
    assert.equal(isAutomationDeleteRestricted({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'standard' }), true, '态 6: 动态托管 standard 受限');
    assert.equal(isAutomationDeleteRestricted({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'readonly-approve' }), true, '态 7: 动态托管 readonly-approve 受限');
    assert.equal(isAutomationDeleteRestricted({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: null }), true, '态 8: 静态外置隧道受限');
    assert.equal(isAutomationDeleteRestricted({ resolved: true, isLocal: true, viaTunnel: true, accessProfile: 'standard' }), true, '态 9: 异常 isLocal&&viaTunnel 快照须按隧道优先拦截');
    assert.equal(isAutomationDeleteRestricted({ resolved: true, isLocal: false, viaTunnel: undefined, accessProfile: null }), true, '残缺非本机快照须 Fail-Closed');

    // 四分支弹窗规格
    const sDirty = buildRetainedWorktreeDialogSpec({ reason: 'dirty_or_ahead', dirtyFileCount: 2, aheadCommitCount: 1 });
    assert.ok(sDirty.message.includes('2') && sDirty.message.includes('1'));
    assert.ok(sDirty.checkbox?.label.includes('受管分支'));

    const sGoneUnmerged = buildRetainedWorktreeDialogSpec({ reason: 'dirty_or_ahead', dirtyFileCount: null, aheadCommitCount: 3 });
    assert.ok(sGoneUnmerged.message.includes('不存在') && sGoneUnmerged.message.includes('3'));
    assert.ok(sGoneUnmerged.checkbox?.label.includes('受管分支'));

    const sAutoFail = buildRetainedWorktreeDialogSpec({ reason: 'auto_clean_failed', dirtyFileCount: null, aheadCommitCount: null });
    assert.equal(sAutoFail.message.includes('0 个'), false, 'auto_clean_failed 绝不得示 0 改动');
    assert.ok(sAutoFail.checkbox);

    const sUnverifiable = buildRetainedWorktreeDialogSpec({ reason: 'unverifiable', dirtyFileCount: null, aheadCommitCount: null });
    assert.equal(sUnverifiable.message.includes('0 个'), false, 'unverifiable 绝不得示 0 改动');
    assert.ok(sUnverifiable.checkbox);

    const sUntrusted = buildRetainedWorktreeDialogSpec({ reason: 'untrusted', dirtyFileCount: null, aheadCommitCount: null });
    assert.equal(sUntrusted.checkbox, null, 'untrusted 必须隐藏强清复选框');
  });

  await check('6. automationStore.applyDeletedRunIds：双路幂等、超 512 / 超 4096 批次去重、旧在途 GET 防复活与切页取消防抖', async () => {
    const {
      useAutomationStore,
      setAutomationStoreAdapters,
      _getAutomationStoreInternalForTest,
    } = fe.automationStore;

    useAutomationStore.getState().reset();
    const fetchedUrls = [];
    let resolveInFlightGet = null;
    setAutomationStoreAdapters({
      fetch: async (url) => {
        fetchedUrls.push(String(url));
        if (String(url).includes('filter=all') && resolveInFlightGet === null) {
          return new Promise((resolve) => {
            resolveInFlightGet = () => resolve({
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                runs: [{ id: 'r-del-1', status: 'succeeded', archived: false, read: true, startedAt: '2026-12-30T01:00:00.000Z' }],
                total: 1,
                summary: { unreadCount: 0, runningCount: 0, enabledCount: 0, totalTasks: 1, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
              }),
            });
          });
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            runs: [],
            total: 0,
            summary: { unreadCount: 0, runningCount: 0, enabledCount: 0, totalTasks: 1, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
          }),
        };
      },
    });

    // 6.1 发起在途 GET，随后 applyDeletedRunIds 作废旧 GET，防止已删卡片复活
    useAutomationStore.setState({
      runsFilter: 'all',
      runs: [
        { id: 'r-del-1', status: 'succeeded', archived: false, read: true, startedAt: '2026-12-30T01:00:00.000Z' },
        { id: 'r-keep-1', status: 'succeeded', archived: false, read: true, startedAt: '2026-12-30T00:00:00.000Z' },
      ],
      runsTotal: 2,
    });
    const staleGetPromise = useAutomationStore.getState().fetchRuns('all', { silent: true });
    const seqBeforeDel = _getAutomationStoreInternalForTest().runsReqSeq;

    const first = useAutomationStore.getState().applyDeletedRunIds(
      ['r-del-1'],
      { unreadCount: 0, runningCount: 0, enabledCount: 0, totalTasks: 1, maxConcurrentRuns: 2, retainedWorktreeCount: 0 },
      'single',
    );
    assert.equal(first.applied, 1);
    assert.equal(first.removedHere, 1);
    assert.equal(useAutomationStore.getState().runs.length, 1);
    assert.equal(useAutomationStore.getState().runsTotal, 1);
    const seqAfterDel = _getAutomationStoreInternalForTest().runsReqSeq;
    assert.equal(seqAfterDel, seqBeforeDel + 1, '首次删除必须递增 _runsReqSeq 作废旧在途查询');

    // WS 回声重放同一 ID：不双扣、不递增 _runsReqSeq、不触发刷新
    const echo = useAutomationStore.getState().applyDeletedRunIds(
      ['r-del-1'],
      { unreadCount: 0, runningCount: 0, enabledCount: 0, totalTasks: 1, maxConcurrentRuns: 3, retainedWorktreeCount: 0 },
      'single',
    );
    assert.equal(echo.applied, 0);
    assert.equal(useAutomationStore.getState().runsTotal, 1, 'WS 回声不得双扣 runsTotal');
    assert.equal(_getAutomationStoreInternalForTest().runsReqSeq, seqAfterDel, '已处理回声不得递增 _runsReqSeq');
    assert.equal(useAutomationStore.getState().summary.maxConcurrentRuns, 3, '回声仍应刷新 summary');

    // 放行旧在途 GET：必须被作废，不得复活 r-del-1
    resolveInFlightGet();
    await staleGetPromise;
    assert.equal(useAutomationStore.getState().runs.some((r) => r.id === 'r-del-1'), false, '晚到旧 GET 不得复活已删卡片');

    // 6.2 超 512 批量（600 条）动态扩容去重 + 超 4096 批量（4500 条）批次指纹去重
    const batch600 = Array.from({ length: 600 }, (_, i) => `b600-${i}`);
    const r600First = useAutomationStore.getState().applyDeletedRunIds(batch600, null, 'archived');
    assert.equal(r600First.applied, 600);
    assert.ok(_getAutomationStoreInternalForTest().handledDeletedSize >= 600, '容量须动态扩容容纳 >512 条');
    const r600Echo = useAutomationStore.getState().applyDeletedRunIds(batch600, null, 'archived');
    assert.equal(r600Echo.applied, 0, '600 条 WS 回声必须完全去重');

    const batch4500 = Array.from({ length: 4500 }, (_, i) => `b4500-${i}`);
    const r4500First = useAutomationStore.getState().applyDeletedRunIds(batch4500, null, 'archived');
    assert.equal(r4500First.applied, 4500);
    assert.ok(_getAutomationStoreInternalForTest().handledDeletedSize <= 4096, '单 ID 表须受 4096 上界保护防 OOM');
    const r4500Echo = useAutomationStore.getState().applyDeletedRunIds(batch4500, null, 'archived');
    assert.equal(r4500Echo.applied, 0, '超 4096 批量须经批次指纹完全去重');

    // 6.3 跨视图删除触发 150ms 防抖刷新，切页立即取消防抖定时器
    fetchedUrls.length = 0;
    useAutomationStore.setState({ runsFilter: 'all', runs: [], runsTotal: 0 });
    const crossView = useAutomationStore.getState().applyDeletedRunIds(['other-view-id-1'], null, 'single');
    assert.equal(crossView.scheduledRefresh, true);
    assert.equal(_getAutomationStoreInternalForTest().hasPendingDeletedRefresh, true);
    useAutomationStore.getState().setRunsFilter('archived');
    assert.equal(_getAutomationStoreInternalForTest().hasPendingDeletedRefresh, false, '切页必须立即取消挂起防抖定时器');
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(fetchedUrls.length, 0, '已取消的防抖刷新不得在切页后发出旧视图请求');

    setAutomationStoreAdapters(null);
    useAutomationStore.getState().reset();
  });

  await check('7. 前端网络异常兜底：deleteRun / clearArchivedRuns 捕获 fetch reject 返 NETWORK_ERROR，且删除处理器含 finally 释放忙态', async () => {
    const { useAutomationStore, setAutomationStoreAdapters } = fe.automationStore;
    useAutomationStore.getState().reset();
    setAutomationStoreAdapters({
      fetch: async () => { throw new TypeError('Failed to fetch'); },
    });

    const delRes = await useAutomationStore.getState().deleteRun('r-net-err');
    assert.equal(delRes.ok, false);
    assert.equal(delRes.status, 0);
    assert.equal(delRes.code, 'NETWORK_ERROR');
    assert.ok(typeof delRes.error === 'string' && delRes.error.length > 0);

    const clearRes = await useAutomationStore.getState().clearArchivedRuns();
    assert.equal(clearRes.ok, false);
    assert.equal(clearRes.status, 0);
    assert.equal(clearRes.code, 'NETWORK_ERROR');
    assert.ok(typeof clearRes.error === 'string' && clearRes.error.length > 0);

    // 核验 AutomationsPanel 的 handleDeleteRun / handleClearArchived 均采用 try/finally 复位忙态
    const panelSrc = fs.readFileSync(join(CLIENT_DIR, 'src/components/AutomationsPanel.jsx'), 'utf8');
    const delFnMatch = panelSrc.match(/const handleDeleteRun = async[\s\S]*?const handleClearArchived = async/);
    assert.ok(delFnMatch, '应存在 handleDeleteRun 定义');
    assert.ok(
      delFnMatch[0].includes('finally {') && delFnMatch[0].includes('setBusy(key, false)'),
      'handleDeleteRun 必须在 finally 中复位 setBusy(key, false)',
    );
    const clearFnMatch = panelSrc.match(/const handleClearArchived = async[\s\S]*?\/\/ ── 表单子视图/);
    assert.ok(clearFnMatch, '应存在 handleClearArchived 定义');
    assert.ok(
      clearFnMatch[0].includes('finally {') && clearFnMatch[0].includes("setBusy('clearArchived', false)"),
      "handleClearArchived 必须在 finally 中复位 setBusy('clearArchived', false)",
    );

    setAutomationStoreAdapters(null);
    useAutomationStore.getState().reset();
  });

  await check('8. AutomationsPanel SSR：未解析态下 run-clean-worktree-* 与删除控件彻底 Fail-Closed 隐藏，本机已解析态正常展示', () => {
    const { useAutomationStore } = fe.automationStore;
    const { useStore } = fe.sessionStore;
    const { renderAutomationsPanel } = fe;

    const seedPatch = {
      tasks: [],
      runs: [
        {
          id: 'r-ssr-wt',
          taskId: 't-ssr',
          taskName: 'SSR 门禁测试',
          cwd: '/repo',
          effectiveCwd: '/repo-worktrees/auto-ssr-1',
          trigger: 'manual',
          status: 'succeeded',
          phase: 'done',
          sessionId: null,
          executionEnv: 'worktree',
          permissionMode: 'default',
          headlessDenyCount: 0,
          worktree: { path: '/repo-worktrees/auto-ssr-1', branch: 'gui/auto-ssr-1', status: 'retained', dirtyFileCount: 1, aheadCommitCount: 0 },
          read: true,
          archived: false,
          startedAt: '2026-12-30T01:00:00.000Z',
        },
      ],
      runsFilter: 'all',
      summary: { unreadCount: 0, runningCount: 0, enabledCount: 0, totalTasks: 0, maxConcurrentRuns: 2, retainedWorktreeCount: 1 },
      settings: { maxConcurrentRuns: 2 },
    };
    const prevAutoInit = { ...useAutomationStore.getInitialState() };
    const prevRemoteAuth = useStore.getState().remoteAuth;
    const prevInitialRemoteAuth = useStore.getInitialState().remoteAuth;

    try {
      Object.assign(useAutomationStore.getInitialState(), seedPatch);
      useAutomationStore.setState(seedPatch);

      // 1) 未解析态（resolved: false）→ Fail-Closed 隐藏 run-clean-worktree-* 与 run-delete-*
      const unresolved = { resolved: false, isLocal: true, viaTunnel: false, accessProfile: null };
      useStore.getInitialState().remoteAuth = unresolved;
      useStore.setState({ remoteAuth: unresolved });
      const htmlUnresolved = renderAutomationsPanel({});
      assert.equal(htmlUnresolved.includes('data-testid="run-clean-worktree-r-ssr-wt"'), false, '未解析态不得渲染 run-clean-worktree-*');
      assert.equal(htmlUnresolved.includes('data-testid="run-delete-r-ssr-wt"'), false, '未解析态不得渲染 run-delete-*');

      // 2) 本机已解析态（resolved: true, isLocal: true）→ 正常展示
      const localResolved = { resolved: true, isLocal: true, viaTunnel: false, accessProfile: null };
      useStore.getInitialState().remoteAuth = localResolved;
      useStore.setState({ remoteAuth: localResolved });
      const htmlLocal = renderAutomationsPanel({});
      assert.equal(htmlLocal.includes('data-testid="run-clean-worktree-r-ssr-wt"'), true, '本机已解析态应展示 run-clean-worktree-*');
      assert.equal(htmlLocal.includes('data-testid="run-delete-r-ssr-wt"'), true, '本机已解析态应展示 run-delete-*');
    } finally {
      Object.assign(useAutomationStore.getInitialState(), prevAutoInit);
      useAutomationStore.getState().reset();
      useStore.getInitialState().remoteAuth = prevInitialRemoteAuth;
      useStore.setState({ remoteAuth: prevRemoteAuth });
    }
  });
} finally {
  fe.cleanup();
}

console.log(`\ncheck-r371-automations-inbox-delete: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
