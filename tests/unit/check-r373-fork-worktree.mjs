#!/usr/bin/env node
// r373-fork-worktree-choice 白盒单测：
// 覆盖方案 §7 全部核心机制与边界：
// 1. rewriteForkEntriesForWorktree（常规改写、移除 relocated、历史纯 relocated 补写 cwd/gitBranch）
// 2. resolveTargetWorktreeProject（POSIX NFC / Win32 长路径同源 / 504 超时）与 isStrictChildPath 跨平台边界
// 3. readSidecarCwd 防软链、剥 UTF-8 BOM 与普通对象校验
// 4. validateForkWorktreeParams（in-place 兼容、冲突选项、原型污染键、非法名与多扩展名 Windows 保留设备名）
// 5. withRepoWorktreeLock（软链同键串行、异常不阻塞后续、空尾自删防泄漏）
// 6. resolveWorktreeTrustPrecheck（外部 Worktree 双重信任 canTrustInPlace、BOM+\r\n .git 指针、prunable 子目录识别）
// 7. executeWorktreeForkTransaction（Phase 2 异常/断连/失败全量 4 步回滚、已有 jsonl 保留目录、committed 后 close 与旁路异常绝不误回滚）
// 8. 端到端路由级白盒验证（防套娃 + 锚定源 HEAD、同名分支 409 WORKTREE_BRANCH_EXISTS、prunable 子目录 409 WORKTREE_PRUNABLE、动态 homedir、公网托管/静态隧道 403 + no-store 与 ?forFork=1&forFork=1 短路）
// 9. 前端 resolveForkAuthMode（viaTunnel 优先于 isLocal 防异常快照、Fail-Closed 与三档分流）
// Run: node tests/unit/check-r373-fork-worktree.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import {
  isStrictChildPath,
  readSidecarCwd,
  resolveProjectDirName,
} from '../../server/utils/safe-path.js';
import {
  rewriteForkEntriesForWorktree,
} from '../../server/services/fork-native.js';
import {
  createManagedWorktree,
  getRepoWorktreeLockCount,
  isValidWorktreeName,
  resolveWorktreeTrustPrecheck,
  withRepoWorktreeLock,
} from '../../server/services/worktree-ops.js';
import {
  _resetTrustStateForTest,
  isTrustedSync,
  isWorkspaceTrusted,
  recordTrustedManagedWorktree,
  revokeTrustedManagedWorktree,
} from '../../server/services/workspace-trust.js';
import {
  clearActiveManagedTunnel,
  setActiveManagedTunnel,
  updateConfig,
} from '../../server/services/auth.js';
import {
  evaluateManagedTunnelPolicy,
  localOnlyAndScopeGateMiddleware,
} from '../../server/services/local-only-gate.js';
import forkRouter, {
  executeWorktreeForkTransaction,
  resolveTargetWorktreeProject,
  validateForkWorktreeParams,
} from '../../server/routes/fork.js';
import worktreeRouter from '../../server/routes/worktree.js';
import {
  canForkByAuth,
  hasValidAbsoluteCwd,
  resolveForkAuthMode,
} from '../../client/src/utils/forkTitle.js';
import { pretrustInProcess } from './helpers/pretrust.mjs';

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err?.message || err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

function listenOnLoopback(app) {
  return new Promise((resolve, reject) => {
    const srv = app.listen(0, '127.0.0.1');
    srv.once('listening', () => resolve({ srv, port: srv.address().port }));
    srv.once('error', reject);
  });
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'r373-unit',
      GIT_AUTHOR_EMAIL: 'r373@unit.local',
      GIT_COMMITTER_NAME: 'r373-unit',
      GIT_COMMITTER_EMAIL: 'r373@unit.local',
    },
  }).trim();
}

function initRepo(dir, { withCommit = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-q', '-b', 'main']);
  if (withCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
    runGit(dir, ['add', 'README.md']);
    runGit(dir, ['commit', '-q', '-m', 'init']);
  }
}

function writeSeedSession(projDir, sid, cwd, { omitCwd = false, addRelocated = false } = {}) {
  fs.mkdirSync(projDir, { recursive: true });
  const u1 = randomUUID();
  const a1 = randomUUID();
  const base = {
    sessionId: sid,
    isSidechain: false,
    userType: 'external',
    version: '2.1.358',
    ...(omitCwd ? {} : { cwd, gitBranch: 'main' }),
  };
  const lines = [
    JSON.stringify({
      ...base,
      type: 'user',
      uuid: u1,
      parentUuid: null,
      timestamp: '2026-12-30T00:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    }),
    JSON.stringify({
      ...base,
      type: 'assistant',
      uuid: a1,
      parentUuid: u1,
      timestamp: '2026-12-30T00:00:02.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] },
    }),
  ];
  if (addRelocated) {
    lines.push(JSON.stringify({ type: 'relocated', sessionId: sid, relocatedCwd: cwd }));
  }
  fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), `${lines.join('\n')}\n`);
  return { u1, a1 };
}

console.log('r373-fork-worktree-choice 白盒单测');

// ── 1. rewriteForkEntriesForWorktree ───────────────────────────────────────
await check('1. rewriteForkEntriesForWorktree：常规改写、移除 relocated 与纯 relocated 迁徙兜底补 cwd', async () => {
  const src1 = [
    { type: 'user', uuid: 'u1', cwd: '/old/repo', gitBranch: 'main', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'a1', cwd: '/old/repo', gitBranch: 'main', message: { role: 'assistant', content: 'yo' } },
    { type: 'relocated', sessionId: 's1', relocatedCwd: '/old/repo' },
    { type: 'custom-title', customTitle: '分支1', sessionId: 's2' },
  ];
  const out1 = rewriteForkEntriesForWorktree(src1, { targetCwd: '/new/wt', targetGitBranch: 'gui/wt-1' });
  assert.equal(out1.some((e) => e.type === 'relocated'), false, '必须移除全部 relocated 记录');
  assert.equal(out1.length, 3);
  assert.equal(out1[0].cwd, '/new/wt');
  assert.equal(out1[0].gitBranch, 'gui/wt-1');
  assert.equal(out1[1].cwd, '/new/wt');
  assert.equal(out1[1].gitBranch, 'gui/wt-1');
  assert.equal(src1[0].cwd, '/old/repo', '不得原地污染输入数组对象');

  // 历史纯 relocated 迁徙会话：剩余记录均无 cwd
  const src2 = [
    { type: 'summary', summary: 'old' },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: 'migrated' } },
    { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: 'reply' } },
    { type: 'relocated', sessionId: 's1', relocatedCwd: '/migrated/from' },
  ];
  const out2 = rewriteForkEntriesForWorktree(src2, { targetCwd: '/new/wt-mig', targetGitBranch: 'gui/mig' });
  assert.equal(out2.some((e) => e.type === 'relocated'), false);
  const userRow = out2.find((e) => e.type === 'user');
  assert.equal(userRow.cwd, '/new/wt-mig', '必须为首条会话记录补写 cwd');
  assert.equal(userRow.gitBranch, 'gui/mig', '同时补写 gitBranch');
});

// ── 2. resolveTargetWorktreeProject & isStrictChildPath ────────────────────
await check('2. resolveTargetWorktreeProject 跨平台四方同源、504 超时与 isStrictChildPath 边界', async () => {
  // POSIX NFC 归一
  const nfd = '/tmp/proj/cafe\u0301';
  const nfc = '/tmp/proj/caf\u00e9';
  const resPosix = await resolveTargetWorktreeProject(nfd, '/tmp/home/.claude/projects', {
    platform: 'darwin',
    resolveProjectDirNameFn: async () => ({ name: '-tmp-proj-caf-', canonical: nfc, timedOut: false }),
  });
  assert.equal(resPosix.targetCwd, nfc);
  assert.equal(resPosix.targetHash, '-tmp-proj-caf-');

  // Win32 长路径前缀剥离 + 同源计算 targetHash
  const seenInputs = [];
  const resWin = await resolveTargetWorktreeProject('C:\\Work\\repo-worktrees\\wt1', 'C:\\Users\\u\\.claude\\projects', {
    platform: 'win32',
    realpathNativeFn: async () => '\\\\?\\C:\\Work\\repo-worktrees\\wt1',
    resolveProjectDirNameFn: async (cwdInput, opts) => {
      seenInputs.push({ cwdInput, platform: opts.platform });
      return { name: cwdInput.replace(/[^A-Za-z0-9]/g, '-'), canonical: cwdInput, timedOut: false };
    },
  });
  assert.equal(resWin.targetCwd, 'C:\\Work\\repo-worktrees\\wt1');
  assert.equal(seenInputs[0].cwdInput, resWin.targetCwd, 'Win32 targetHash 必须由剥前缀后的 targetCwd 同源算出');

  // 超时抛 504 WORKSPACE_TIMEOUT
  await assert.rejects(
    () => resolveTargetWorktreeProject('/slow/wt', '/projects', {
      platform: 'darwin',
      resolveProjectDirNameFn: async () => ({ name: 'x', canonical: '/slow/wt', timedOut: true }),
    }),
    (err) => err?.code === 'WORKSPACE_TIMEOUT' && err?.status === 504,
  );

  // isStrictChildPath 边界
  assert.equal(isStrictChildPath('/a/b/c', '/a/b', 'linux'), true);
  assert.equal(isStrictChildPath('/a/b', '/a/b', 'linux'), false, '同路径不算严格子路径');
  assert.equal(isStrictChildPath('/a/b-evil/c', '/a/b', 'linux'), false, '同前缀兄弟目录必须拒绝');
  assert.equal(isStrictChildPath('\\\\?\\C:\\Proj\\Sub', 'c:/proj', 'win32'), true);
  assert.equal(isStrictChildPath('\\\\?\\C:\\Proj2\\Sub', 'c:/proj', 'win32'), false);
  assert.equal(isStrictChildPath('/a/caf\u00e9/sub', '/a/cafe\u0301', 'darwin'), true, 'macOS NFD/NFC 归一');
});

// ── 3. readSidecarCwd 加固防软链、剥 UTF-8 BOM 与普通对象校验 ──────────────
await check('3. readSidecarCwd 剥 UTF-8 BOM、拒软链与非普通对象/空 cwd', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-sidecar-')));
  try {
    const dirBom = path.join(tmp, 'bom');
    fs.mkdirSync(dirBom);
    fs.writeFileSync(path.join(dirBom, '.cgui-meta.json'), '\uFEFF{"cwd":"/tmp/valid-cwd","addedAt":1234}');
    assert.equal(await readSidecarCwd(dirBom), '/tmp/valid-cwd');

    const dirArr = path.join(tmp, 'arr');
    fs.mkdirSync(dirArr);
    fs.writeFileSync(path.join(dirArr, '.cgui-meta.json'), '["/tmp/bad"]');
    assert.equal(await readSidecarCwd(dirArr), null);

    const dirBlank = path.join(tmp, 'blank');
    fs.mkdirSync(dirBlank);
    fs.writeFileSync(path.join(dirBlank, '.cgui-meta.json'), '{"cwd":"   "}');
    assert.equal(await readSidecarCwd(dirBlank), null);

    if (process.platform !== 'win32') {
      const secret = path.join(tmp, 'outside.json');
      fs.writeFileSync(secret, '{"cwd":"/etc/secret"}');
      const dirSym = path.join(tmp, 'sym');
      fs.mkdirSync(dirSym);
      fs.symlinkSync(secret, path.join(dirSym, '.cgui-meta.json'));
      assert.equal(await readSidecarCwd(dirSym), null, '软链 .cgui-meta.json 必须拒绝');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 4. validateForkWorktreeParams ──────────────────────────────────────────
await check('4. validateForkWorktreeParams 参数校验矩阵（冲突、原型污染、多扩展名 Windows 保留名）', async () => {
  assert.deepEqual(validateForkWorktreeParams({}), { ok: true, forkMode: 'in-place', wtName: null });
  assert.deepEqual(validateForkWorktreeParams({ mode: 'in-place' }), { ok: true, forkMode: 'in-place', wtName: null });
  assert.deepEqual(validateForkWorktreeParams({ mode: 'worktree' }), { ok: true, forkMode: 'worktree', wtName: null });
  assert.deepEqual(validateForkWorktreeParams({ mode: 'worktree', worktree: { name: null } }), { ok: true, forkMode: 'worktree', wtName: null });
  assert.deepEqual(validateForkWorktreeParams({ mode: 'worktree', worktree: { name: 'feat-1.2_ok' } }), { ok: true, forkMode: 'worktree', wtName: 'feat-1.2_ok' });

  assert.equal(validateForkWorktreeParams({ mode: 'branch' }).code, 'INVALID_FORK_MODE');
  assert.equal(validateForkWorktreeParams({ mode: 'in-place', worktree: {} }).code, 'INVALID_WORKTREE_OPTIONS');
  assert.equal(validateForkWorktreeParams({ mode: 'worktree', worktree: [] }).code, 'INVALID_WORKTREE_OPTIONS');
  assert.equal(validateForkWorktreeParams({ mode: 'worktree', worktree: { name: 'ok', base: 'HEAD' } }).code, 'INVALID_WORKTREE_OPTIONS');
  const protoPolluted = JSON.parse('{"mode":"worktree","worktree":{"__proto__":{"polluted":1}}}');
  assert.equal(validateForkWorktreeParams(protoPolluted).code, 'INVALID_WORKTREE_OPTIONS', '原型污染键 __proto__ 必须拒绝');

  const badNames = [
    '', '   ', 'a b', 'a..b', 'trail.', 'foo.lock', 'foo.LOCK',
    'CON', 'con.txt', 'CON.a.b', 'NUL.foo', 'com1.log', 'LPT9.x.y',
    '-leading', '.leading', 123,
  ];
  for (const name of badNames) {
    const r = validateForkWorktreeParams({ mode: 'worktree', worktree: { name } });
    assert.equal(r.ok, false, `非法名 ${JSON.stringify(name)} 应拒绝`);
    assert.equal(r.code, 'INVALID_WORKTREE_NAME', `非法名 ${JSON.stringify(name)} 应返 INVALID_WORKTREE_NAME`);
    if (typeof name === 'string') assert.equal(isValidWorktreeName(name), false);
  }
});

// ── 5. withRepoWorktreeLock ────────────────────────────────────────────────
await check('5. withRepoWorktreeLock 软链同键串行、异常不阻塞后续与空尾自删', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-lock-')));
  try {
    const realRepo = path.join(tmp, 'repo-real');
    fs.mkdirSync(realRepo);
    const aliasRepo = path.join(tmp, 'repo-alias');
    if (process.platform !== 'win32') fs.symlinkSync(realRepo, aliasRepo);
    const lockTargetB = process.platform !== 'win32' ? aliasRepo : realRepo;

    let active = 0;
    let peak = 0;
    const order = [];
    const p1 = withRepoWorktreeLock(realRepo, async () => {
      active += 1;
      peak = Math.max(peak, active);
      order.push('start-1');
      await new Promise((r) => setTimeout(r, 40));
      order.push('fail-1');
      active -= 1;
      throw new Error('boom-1');
    });
    const p2 = withRepoWorktreeLock(lockTargetB, async () => {
      active += 1;
      peak = Math.max(peak, active);
      order.push('start-2');
      await new Promise((r) => setTimeout(r, 20));
      order.push('done-2');
      active -= 1;
      return 'ok-2';
    });

    await assert.rejects(() => p1, /boom-1/);
    assert.equal(await p2, 'ok-2', '前序异常绝不得阻塞后续任务');
    assert.equal(peak, 1, '软链路径与真实路径必须共用同一仓库锁');
    assert.deepEqual(order, ['start-1', 'fail-1', 'start-2', 'done-2']);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getRepoWorktreeLockCount(), 0, '队列排空后必须自删空尾防泄漏');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 6. resolveWorktreeTrustPrecheck（外部 Worktree 双信任、BOM+\r\n、prunable 子目录）──
await check('6. resolveWorktreeTrustPrecheck：外部 Worktree canTrustInPlace、BOM+CRLF 与 prunable 子目录', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-precheck-')));
  try {
    const mainRepo = path.join(tmp, 'main');
    initRepo(mainRepo);
    const extWt = path.join(tmp, 'external-elsewhere', 'ext-wt');
    fs.mkdirSync(path.dirname(extWt), { recursive: true });
    runGit(mainRepo, ['worktree', 'add', '-q', '-b', 'ext/branch', extWt]);

    // 写入 UTF-8 BOM + \r\n 到 .git 指针
    const dotGitPath = path.join(extWt, '.git');
    const origDotGit = fs.readFileSync(dotGitPath, 'utf8').trim();
    fs.writeFileSync(dotGitPath, `\uFEFF${origDotGit}\r\n`);

    // 情况 A：主仓未信任 → canTrustInPlace: true，目标为主仓
    const preA = await resolveWorktreeTrustPrecheck(extWt, {
      checkWorkspacePathFn: null,
      isWorkspaceTrustedFn: async () => false,
      isDirectoryDirectlyTrustedFn: async () => false,
    });
    assert.equal(preA.kind, 'linked_worktree');
    assert.equal(preA.trusted, false);
    assert.equal(preA.rootTrusted, false);
    assert.equal(preA.untrustedTarget, mainRepo);
    assert.equal(preA.canTrustInPlace, true);

    // 情况 B：主仓已信任，但外部非受管 Worktree 自身未直信 → canTrustInPlace: false，目标为外部树
    const preB = await resolveWorktreeTrustPrecheck(extWt, {
      checkWorkspacePathFn: null,
      isWorkspaceTrustedFn: async (d) => path.resolve(d) === path.resolve(mainRepo),
      isDirectoryDirectlyTrustedFn: async () => false,
    });
    assert.equal(preB.kind, 'linked_worktree');
    assert.equal(preB.trusted, false);
    assert.equal(preB.rootTrusted, true);
    assert.equal(preB.untrustedTarget, extWt);
    assert.equal(preB.canTrustInPlace, false, '外部 Worktree 自身未直信时不得原地信任循环');

    // 情况 C：外部移除的受管 Worktree 及其深层子目录均识别为 prunable_candidate
    const managedWt = path.join(`${mainRepo}-worktrees`, 'gone-1');
    fs.mkdirSync(path.dirname(managedWt), { recursive: true });
    runGit(mainRepo, ['worktree', 'add', '-q', '-b', 'gui/gone-1', managedWt]);
    fs.rmSync(managedWt, { recursive: true, force: true });
    const prePrunableSub = await resolveWorktreeTrustPrecheck(path.join(managedWt, 'packages', 'web'), {
      allowMissingLeaf: true,
      checkWorkspacePathFn: null,
      isWorkspaceTrustedFn: async () => true,
    });
    assert.equal(prePrunableSub.kind, 'prunable_candidate');
    assert.equal(prePrunableSub.trusted, true);
    assert.equal(prePrunableSub.candidateRoot, mainRepo);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 7. executeWorktreeForkTransaction 回滚与提交点隔离 ──────────────────────
await check('7. Phase 2 异常/断连 4 步回滚（含已有 jsonl 保留目录）与 committed 后 close/旁路失败不误回滚', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-tx-')));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  try {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const projectsDir = path.join(fakeHome, '.claude', 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const mainRepo = path.join(fakeHome, 'repo');
    initRepo(mainRepo);
    const headSha = runGit(mainRepo, ['rev-parse', 'HEAD']);
    await pretrustInProcess(mainRepo);

    const srcHash = (await resolveProjectDirName(mainRepo, { projectsDir })).name;
    const srcDir = path.join(projectsDir, srcHash);
    const sid = randomUUID();
    writeSeedSession(srcDir, sid, mainRepo);
    const srcFile = path.join(srcDir, `${sid}.jsonl`);

    // 7a: runFork 失败（模拟锚点失败并残留 tmp 文件）→ 4 步回滚清干净工作树、分支、项目目录与临时文件
    const failOutcome = await executeWorktreeForkTransaction({
      mainRoot: mainRepo,
      sourceHeadSha: headSha,
      wtName: 'tx-fail-1',
      realProjectsDir: projectsDir,
      realSrcDir: srcDir,
      srcFile,
      sessionId: sid,
      upToUuid: null,
      forkTitle: 'fail',
      isClientGone: () => false,
      deps: {
        runForkFn: async ({ targetProjectDir }) => {
          const fakeTmp = path.join(targetProjectDir, `.${randomUUID()}.jsonl.forking`);
          fs.writeFileSync(fakeTmp, 'partial');
          return { ok: false, code: 'FORK_ANCHOR_OFF_BRANCH', detail: 'simulated', forkTmpPath: fakeTmp };
        },
      },
    });
    assert.equal(failOutcome.forkFailure?.code, 'FORK_ANCHOR_OFF_BRANCH');
    const wtPath1 = path.join(`${mainRepo}-worktrees`, 'tx-fail-1');
    assert.equal(fs.existsSync(wtPath1), false, '失败后新建工作树必须已清理');
    assert.equal(fs.existsSync(failOutcome.tx.realTargetDir), false, '失败后新建空项目目录必须已删除');
    assert.equal(runGit(mainRepo, ['branch', '--list', 'gui/tx-fail-1']), '', '失败后 gui/* 分支必须已删除');
    assert.equal(isTrustedSync(mainRepo), true, '主仓既有信任不得被误撤');

    // 7b: Phase 2 中途客户端断连（runFork 完成后但提交前断连），且目标目录原先已有其他 .jsonl → 仅删本次新建文件，保留目录和已有 jsonl
    const preExistingWtPath = path.join(`${mainRepo}-worktrees`, 'tx-abort-2');
    const preHash = (await resolveProjectDirName(preExistingWtPath, { projectsDir })).name;
    const preTargetDir = path.join(projectsDir, preHash);
    fs.mkdirSync(preTargetDir, { recursive: true });
    const oldSessionPath = path.join(preTargetDir, `${randomUUID()}.jsonl`);
    fs.writeFileSync(oldSessionPath, '{"type":"user"}\n');

    let gone = false;
    const abortOutcome = await executeWorktreeForkTransaction({
      mainRoot: mainRepo,
      sourceHeadSha: headSha,
      wtName: 'tx-abort-2',
      realProjectsDir: projectsDir,
      realSrcDir: srcDir,
      srcFile,
      sessionId: sid,
      upToUuid: null,
      forkTitle: 'abort',
      isClientGone: () => gone,
      deps: {
        runForkFn: async ({ targetProjectDir }) => {
          const newId = randomUUID();
          const finalPath = path.join(targetProjectDir, `${newId}.jsonl`);
          fs.writeFileSync(finalPath, '{"type":"user"}\n');
          gone = true; // 模拟 runFork 刚完成时连接中断
          return { ok: true, newSessionId: newId, rows: 1, forkTmpPath: null, createdJsonlPath: finalPath };
        },
      },
    });
    assert.equal(abortOutcome.aborted, true);
    assert.equal(fs.existsSync(preExistingWtPath), false, '断连后工作树须彻底回滚');
    assert.equal(fs.existsSync(abortOutcome.tx.createdJsonlPath), false, '本次产出的 jsonl 须删除');
    assert.equal(fs.existsSync(oldSessionPath), true, '目标目录内原有其他会话文件绝不得误删');
    assert.equal(fs.existsSync(path.join(preTargetDir, '.cgui-meta.json')), true, '目录非空时侧车应保留');

    // 7c: committed 提交点之后发生 close / 旁路异常 → 绝不回滚，新树/信任/会话均保留
    let committedCloseFired = false;
    const okOutcome = await executeWorktreeForkTransaction({
      mainRoot: mainRepo,
      sourceHeadSha: headSha,
      wtName: 'tx-commit-3',
      realProjectsDir: projectsDir,
      realSrcDir: srcDir,
      srcFile,
      sessionId: sid,
      upToUuid: null,
      forkTitle: 'commit-ok',
      isClientGone: () => committedCloseFired,
      onCommit: () => {
        // 模拟 res.json() 发完后立刻触发 close
        committedCloseFired = true;
      },
      deps: {
        runForkFn: async ({ targetProjectDir }) => {
          const newId = randomUUID();
          const finalPath = path.join(targetProjectDir, `${newId}.jsonl`);
          fs.writeFileSync(finalPath, '{"type":"user","cwd":"/x"}\n');
          return { ok: true, newSessionId: newId, rows: 1, forkTmpPath: null, createdJsonlPath: finalPath };
        },
        copyTurnMetricsFn: async () => { throw new Error('metrics-down'); },
        unhideProjectInPrefsFn: async () => { throw new Error('prefs-down'); },
      },
    });
    assert.equal(okOutcome.committed, true);
    assert.equal(okOutcome.tx.rolledBack, false, 'committed 后绝不得回滚');
    const wtPath3 = path.join(`${mainRepo}-worktrees`, 'tx-commit-3');
    assert.equal(fs.existsSync(wtPath3), true, 'committed 后新工作树保留');
    assert.equal(isTrustedSync(wtPath3), true, 'committed 后托管信任保留');
    // 清理托管信任撤销验证
    revokeTrustedManagedWorktree(wtPath3, { mainRootReal: mainRepo });
    assert.equal(isTrustedSync(wtPath3), false, 'revokeTrustedManagedWorktree 应撤销派生工作树信任');
    assert.equal(isTrustedSync(mainRepo), true, 'revokeTrustedManagedWorktree 绝不撤销主仓信任');
  } finally {
    process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origProfile;
    _resetTrustStateForTest();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 8. 路由级端到端白盒：防套娃锚定源 HEAD、同名分支 409、prunable、公网受限双链路与 ?forFork=1&forFork=1 ──
await check('8. 路由级白盒：防套娃+源 HEAD、同名分支 409、prunable 子目录、公网受限 403/no-store 与重复参数短路', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-route-')));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  const origTunnel = process.env.CCGUI_TUNNEL;
  try {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    delete process.env.CCGUI_TUNNEL;

    const projectsDir = path.join(fakeHome, '.claude', 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const mainRepo = path.join(fakeHome, 'main-repo');
    initRepo(mainRepo);
    const mainHead = runGit(mainRepo, ['rev-parse', 'HEAD']);
    await pretrustInProcess(mainRepo);

    // 在主仓旁建一棵已有 Worktree，并在其内产生新提交（与主仓 HEAD 不同）
    const wt1 = await createManagedWorktree({
      cwd: mainRepo,
      root: mainRepo,
      name: 'base-wt',
      strictName: true,
      requireHead: true,
      disallowReuseBranch: true,
    });
    fs.writeFileSync(path.join(wt1.path, 'extra.txt'), 'wt1-commit\n');
    runGit(wt1.path, ['add', 'extra.txt']);
    runGit(wt1.path, ['commit', '-q', '-m', 'wt1 ahead']);
    const wt1Head = runGit(wt1.path, ['rev-parse', 'HEAD']);
    assert.notEqual(wt1Head, mainHead);

    // 预建一个未检出本地分支 gui/existing-br
    runGit(mainRepo, ['branch', 'gui/existing-br', mainHead]);

    const wt1Hash = (await resolveProjectDirName(wt1.path, { projectsDir })).name;
    const wt1ProjDir = path.join(projectsDir, wt1Hash);
    const sidWt1 = randomUUID();
    writeSeedSession(wt1ProjDir, sidWt1, wt1.path);

    // 启动本机 Express 应用
    const app = express();
    app.use(express.json());
    app.use('/api', forkRouter);
    app.use('/api', worktreeRouter);
    const { srv, port } = await listenOnLoopback(app);

    try {
      // 8a: 从已有 Worktree 内分叉 → 防套娃（落在主仓同级容器）且 baseHead === wt1Head
      const rNested = await fetch(`http://127.0.0.1:${port}/api/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sidWt1, projectHash: wt1Hash, mode: 'worktree', worktree: { name: 'child-from-wt1' } }),
      });
      const jNested = await rNested.json();
      assert.equal(rNested.status, 200, `防套娃分叉应返 200: ${JSON.stringify(jNested)}`);
      assert.equal(path.dirname(jNested.worktree.path), `${mainRepo}-worktrees`, '新建树须与主仓平级不嵌套');
      assert.equal(jNested.worktree.baseHead, wt1Head, 'baseHead 须锚定源工作树当前 HEAD 而非主仓旧 HEAD');

      // 8b: 同名未检出分支 → 409 WORKTREE_BRANCH_EXISTS
      const rDupBr = await fetch(`http://127.0.0.1:${port}/api/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sidWt1, projectHash: wt1Hash, mode: 'worktree', worktree: { name: 'existing-br' } }),
      });
      const jDupBr = await rDupBr.json();
      assert.equal(rDupBr.status, 409);
      assert.equal(jDupBr.code, 'WORKTREE_BRANCH_EXISTS');

      // 8c: 外部移除 Worktree 后（子目录 cwd）→ 409 WORKTREE_PRUNABLE
      const goneWt = await createManagedWorktree({
        cwd: mainRepo,
        root: mainRepo,
        name: 'gone-sub',
        strictName: true,
        requireHead: true,
        disallowReuseBranch: true,
      });
      const goneSub = path.join(goneWt.path, 'sub', 'dir');
      fs.mkdirSync(goneSub, { recursive: true });
      const goneHash = (await resolveProjectDirName(goneSub, { projectsDir })).name;
      const goneProjDir = path.join(projectsDir, goneHash);
      const sidGone = randomUUID();
      writeSeedSession(goneProjDir, sidGone, goneSub);
      fs.rmSync(goneWt.path, { recursive: true, force: true });

      const rPrune = await fetch(`http://127.0.0.1:${port}/api/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sidGone, projectHash: goneHash, mode: 'worktree' }),
      });
      const jPrune = await rPrune.json();
      assert.equal(rPrune.status, 409);
      assert.equal(jPrune.code, 'WORKTREE_PRUNABLE');

      // 8d: 动态托管策略（standard & readonly-approve）均拒 POST /api/fork 为 TUNNEL_SCOPE_RESTRICTED，readonly-approve 拒 session-summary
      const stdFork = evaluateManagedTunnelPolicy('standard', 'POST', '/api/fork', '/api/fork');
      assert.equal(stdFork.allowed, false);
      assert.equal(stdFork.code, 'TUNNEL_SCOPE_RESTRICTED');
      const roFork = evaluateManagedTunnelPolicy('readonly-approve', 'POST', '/api/fork', '/api/fork');
      assert.equal(roFork.allowed, false);
      assert.equal(roFork.code, 'TUNNEL_SCOPE_RESTRICTED');
      const roSummary = evaluateManagedTunnelPolicy('readonly-approve', 'GET', '/api/worktree/session-summary', '/api/worktree/session-summary');
      assert.equal(roSummary.allowed, false);
      assert.equal(roSummary.code, 'TUNNEL_SCOPE_RESTRICTED');

      // 8e: 静态外置隧道（network.json tunnelHostname + 非本机来源 + 匹配 Host）与动态托管隧道（standard / readonly-approve）
      updateConfig({ tunnelHostname: 'static-tun.example.test' });
      const remoteApp = express();
      remoteApp.use((req, _res, next) => {
        Object.defineProperty(req, 'socket', {
          value: { remoteAddress: '203.0.113.10' },
          configurable: true,
        });
        req.headers.host = 'static-tun.example.test';
        req.headers['x-forwarded-for'] = '198.51.100.7';
        next();
      });
      remoteApp.use(express.json());
      remoteApp.use('/api', forkRouter);
      remoteApp.use('/api', worktreeRouter);
      const { srv: rSrv, port: rPort } = await listenOnLoopback(remoteApp);
      try {
        // 路由级双检 POST /api/fork → 403 LOCAL_ONLY + no-store
        const staticForkRes = await fetch(`http://127.0.0.1:${rPort}/api/fork`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sidWt1, projectHash: wt1Hash }),
        });
        assert.equal(staticForkRes.status, 403);
        assert.match(String(staticForkRes.headers.get('cache-control') || ''), /no-store/i);
        assert.equal((await staticForkRes.json()).code, 'LOCAL_ONLY');

        // 重复参数 ?forFork=1&forFork=1 短路零探盘（即使 cwd 为非法外部路径也不报 400/403）+ no-store
        const dupParamRes = await fetch(
          `http://127.0.0.1:${rPort}/api/worktree/session-summary?cwd=${encodeURIComponent('/etc/shadow')}&forFork=1&forFork=1`,
        );
        assert.equal(dupParamRes.status, 200);
        assert.match(String(dupParamRes.headers.get('cache-control') || ''), /no-store/i);
        const dupJson = await dupParamRes.json();
        assert.deepEqual(dupJson, {
          ok: true,
          isGitRepo: false,
          isWorktree: false,
          canForkWorktree: false,
          forkWorktreeDisabledReason: 'restricted',
          hasHead: null,
          dirtyFileCount: null,
        });

        // 中间件测试：静态外置隧道 POST /api/fork 返 403 LOCAL_ONLY + no-store；动态托管 standard/readonly-approve 返 403 TUNNEL_SCOPE_RESTRICTED + no-store
        const mwApp = express();
        mwApp.use((req, _res, next) => {
          Object.defineProperty(req, 'socket', { value: { remoteAddress: '203.0.113.10' }, configurable: true });
          const simHost = req.headers['x-sim-host'] || 'static-tun.example.test';
          req.headers.host = String(simHost);
          req.headers['x-forwarded-for'] = '198.51.100.7';
          const rawPath = req.path;
          req.normalizedPath = rawPath;
          req.literalPath = rawPath;
          next();
        });
        mwApp.use(localOnlyAndScopeGateMiddleware);
        mwApp.post('/api/fork', (_req, res) => res.json({ reached: true }));
        mwApp.get('/api/worktree/session-summary', (_req, res) => res.json({ reached: true }));
        const { srv: mwSrv, port: mwPort } = await listenOnLoopback(mwApp);
        try {
          const mwRes = await fetch(`http://127.0.0.1:${mwPort}/api/fork`, { method: 'POST' });
          assert.equal(mwRes.status, 403);
          assert.match(String(mwRes.headers.get('cache-control') || ''), /no-store/i);
          assert.equal((await mwRes.json()).code, 'LOCAL_ONLY');

          setActiveManagedTunnel({ hostname: 'mgd-std.example.test', accessProfile: 'standard' });
          const stdRes = await fetch(`http://127.0.0.1:${mwPort}/api/fork`, {
            method: 'POST',
            headers: { 'x-sim-host': 'mgd-std.example.test' },
          });
          assert.equal(stdRes.status, 403);
          assert.match(String(stdRes.headers.get('cache-control') || ''), /no-store/i);
          assert.equal((await stdRes.json()).code, 'TUNNEL_SCOPE_RESTRICTED');

          setActiveManagedTunnel({ hostname: 'mgd-ro.example.test', accessProfile: 'readonly-approve' });
          const roSummaryRes = await fetch(`http://127.0.0.1:${mwPort}/api/worktree/session-summary?forFork=1`, {
            headers: { 'x-sim-host': 'mgd-ro.example.test' },
          });
          assert.equal(roSummaryRes.status, 403);
          assert.match(String(roSummaryRes.headers.get('cache-control') || ''), /no-store/i);
          assert.equal((await roSummaryRes.json()).code, 'TUNNEL_SCOPE_RESTRICTED');
        } finally {
          clearActiveManagedTunnel();
          mwSrv.close();
        }
      } finally {
        clearActiveManagedTunnel();
        rSrv.close();
      }
    } finally {
      srv.close();
    }
  } finally {
    if (origTunnel === undefined) delete process.env.CCGUI_TUNNEL;
    else process.env.CCGUI_TUNNEL = origTunnel;
    process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origProfile;
    _resetTrustStateForTest();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 9. 前端 resolveForkAuthMode 权限矩阵与异常快照防御 ──────────────────────
await check('9. 前端 resolveForkAuthMode：viaTunnel 优先于 isLocal、未解析 Fail-Closed 与三档分流', async () => {
  assert.equal(resolveForkAuthMode(null), 'disabled');
  assert.equal(resolveForkAuthMode({ resolved: false, isLocal: true, viaTunnel: false }), 'disabled');
  assert.equal(resolveForkAuthMode({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'standard' }), 'disabled');
  assert.equal(resolveForkAuthMode({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'readonly-approve' }), 'disabled');
  assert.equal(resolveForkAuthMode({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: null }), 'disabled');
  // 异常快照同时出现 isLocal: true 与 viaTunnel: true：必须先判 viaTunnel 返回 disabled
  assert.equal(resolveForkAuthMode({ resolved: true, isLocal: true, viaTunnel: true, accessProfile: 'standard' }), 'disabled');
  assert.equal(resolveForkAuthMode({ resolved: true, isLocal: true, viaTunnel: true, accessProfile: null }), 'disabled');
  // LAN 与托管 lan-parity 走原位分叉
  assert.equal(resolveForkAuthMode({ resolved: true, isLocal: false, viaTunnel: false, accessProfile: null }), 'in-place-only');
  assert.equal(resolveForkAuthMode({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'lan-parity' }), 'in-place-only');
  // 本机回环走完整探测与二选一
  assert.equal(resolveForkAuthMode({ resolved: true, isLocal: true, viaTunnel: false, accessProfile: null }), 'full');

  assert.equal(canForkByAuth({ resolved: true, isLocal: true, viaTunnel: true, accessProfile: 'standard' }), false);
  assert.equal(canForkByAuth({ resolved: true, isLocal: false, viaTunnel: false }), true);
  assert.equal(hasValidAbsoluteCwd('/Users/demo/repo'), true);
  assert.equal(hasValidAbsoluteCwd('C:\\Users\\demo\\repo'), true);
  assert.equal(hasValidAbsoluteCwd('relative/path'), false);
  assert.equal(hasValidAbsoluteCwd(''), false);
});

// ── 10. 自动命名避撞与 session-summary?forFork=1 2500ms 脏状态超时降级 ──────
await check('10. 同仓并发自动命名避撞与 forFork=1 脏状态 2500ms 超时降级 dirtyFileCount:null', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-degrade-')));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  const origPath = process.env.PATH;
  try {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const repo = path.join(fakeHome, 'slow-status-repo');
    initRepo(repo);
    await pretrustInProcess(repo);

    // 10a: 同仓并发两路自动命名建树串行安全且互不碰撞
    const [wtA, wtB] = await Promise.all([
      withRepoWorktreeLock(repo, () => createManagedWorktree({
        cwd: repo,
        root: repo,
        name: null,
        strictName: true,
        requireHead: true,
        disallowReuseBranch: true,
      })),
      withRepoWorktreeLock(repo, () => createManagedWorktree({
        cwd: repo,
        root: repo,
        name: null,
        strictName: true,
        requireHead: true,
        disallowReuseBranch: true,
      })),
    ]);
    assert.notEqual(wtA.path, wtB.path);
    assert.notEqual(wtA.branch, wtB.branch);

    // 10b: POSIX 下构造 git status 慢 6s 垫片，验证 forFork=1 在 2500ms 内超时降级 dirtyFileCount: null 且不阻断弹窗
    if (process.platform !== 'win32') {
      // 预热运行期信任缓存（模拟会话已打开时的真实稳态），避免冷启 cliVersion + probeNative 耗时混入 2500ms git status 超时基准
      assert.equal(await isWorkspaceTrusted(repo), true, '预热工作区运行期信任缓存应为已信任');

      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const shimDir = path.join(tmp, 'git-shim');
      fs.mkdirSync(shimDir);
      const shimPath = path.join(shimDir, 'git');
      fs.writeFileSync(
        shimPath,
        `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "status" ]; then\n    sleep 6\n    exit 0\n  fi\ndone\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      process.env.PATH = `${shimDir}:${origPath || ''}`;

      const app = express();
      app.use('/api', worktreeRouter);
      const { srv, port } = await listenOnLoopback(app);
      try {
        const t0 = Date.now();
        const r = await fetch(`http://127.0.0.1:${port}/api/worktree/session-summary?cwd=${encodeURIComponent(repo)}&forFork=1`);
        const elapsed = Date.now() - t0;
        const j = await r.json();
        assert.equal(r.status, 200);
        assert.equal(j.isGitRepo, true);
        assert.equal(j.hasHead, true);
        assert.equal(j.canForkWorktree, true);
        assert.equal(j.dirtyFileCount, null, 'git status 超时 2500ms 须降级 dirtyFileCount: null');
        assert.ok(elapsed >= 2000 && elapsed < 3900, `超时降级应在 ~2500ms 完成，实测 ${elapsed}ms`);
      } finally {
        srv.close();
      }
    }
  } finally {
    process.env.PATH = origPath;
    process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origProfile;
    _resetTrustStateForTest();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 11. R1 安全-致命1：单向伪造 .git 指针拦截 ──────────────────────────────
await check('11. R1 致命1：单向伪造 .git 指针文件（无反向 gitdir）必判 untrusted_abnormal 且 POST /api/fork 拒建树', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-oneway-')));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  try {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const projectsDir = path.join(fakeHome, '.claude', 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const victimMain = path.join(fakeHome, 'victim-main');
    initRepo(victimMain);
    await pretrustInProcess(victimMain);

    // 在 victimMain/.git/worktrees/fake-entry 建管理目录但反向 gitdir 指向他处（非 attackerDir/.git）
    const fakeAdminDir = path.join(victimMain, '.git', 'worktrees', 'fake-entry');
    fs.mkdirSync(fakeAdminDir, { recursive: true });
    fs.writeFileSync(path.join(fakeAdminDir, 'gitdir'), `${path.join(fakeHome, 'other-wt', '.git')}\n`);

    const attackerDir = path.join(fakeHome, 'attacker-dir');
    fs.mkdirSync(attackerDir, { recursive: true });
    fs.writeFileSync(path.join(attackerDir, '.git'), `gitdir: ${fakeAdminDir}\n`);

    const pre = await resolveWorktreeTrustPrecheck(attackerDir);
    assert.equal(pre.kind, 'untrusted_abnormal', '单向伪造 .git 必须归类为 untrusted_abnormal');
    assert.equal(pre.candidateRoot, null, '单向伪造 .git 绝不得暴露他仓 candidateRoot');
    assert.equal(pre.trusted, false);
    assert.equal(pre.canTrustInPlace, false);

    // 经 POST /api/fork 发起 worktree 分叉，必须被拒且不在 victimMain 旁建树
    const atkHash = (await resolveProjectDirName(attackerDir, { projectsDir })).name;
    const atkProjDir = path.join(projectsDir, atkHash);
    const sid = randomUUID();
    writeSeedSession(atkProjDir, sid, attackerDir);

    const app = express();
    app.use(express.json());
    app.use('/api', forkRouter);
    const { srv, port } = await listenOnLoopback(app);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, projectHash: atkHash, mode: 'worktree', worktree: { name: 'evil-wt' } }),
      });
      const j = await r.json();
      assert.equal(r.status, 403);
      assert.equal(j.code, 'WORKSPACE_NOT_TRUSTED');
      assert.equal(j.trust?.canTrustInPlace, false);
      assert.equal(JSON.stringify(j).includes(victimMain), false, '响应不得泄露受害主仓路径');
      assert.equal(fs.existsSync(`${victimMain}-worktrees`), false, '绝不得在他仓旁建树');
    } finally {
      srv.close();
    }
  } finally {
    process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origProfile;
    _resetTrustStateForTest();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 12. R1 安全-重要1：$HOME 内 .git 指向未登记越界主仓零探针 + 脱敏拦截 ─────
await check('12. R1 重要1：指向未登记越界主仓时零调 isWorkspaceTrusted、/api/fork 返脱敏 403 FORBIDDEN_WORKSPACE、summary 脱敏', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-oob-root-')));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  try {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const projectsDir = path.join(fakeHome, '.claude', 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });

    // 未登记在 projects 且位于 $HOME 之外的主仓
    const oobMain = path.join(tmp, 'outside-secret-repo');
    initRepo(oobMain);
    // 在 $HOME 内创建其真实双向互指 Worktree
    const inHomeWt = path.join(fakeHome, 'in-home-linked-wt');
    runGit(oobMain, ['worktree', 'add', '-q', '-b', 'ext/oob-wt', inHomeWt]);

    // 1) resolveWorktreeTrustPrecheck 默认自动走真实 checkWorkspacePath（即使替换了 isWorkspaceTrustedFn），绝不调用 isWorkspaceTrustedFn
    let trustProbeCalls = 0;
    const preOob = await resolveWorktreeTrustPrecheck(inHomeWt, {
      isWorkspaceTrustedFn: async () => {
        trustProbeCalls += 1;
        return true;
      },
    });
    assert.equal(trustProbeCalls, 0, 'candidateRoot 越界时绝不得触发 isWorkspaceTrusted/probeNative');
    assert.equal(preOob.kind, 'forbidden_workspace');
    assert.equal(preOob.forbiddenRoot, true);
    assert.equal(preOob.candidateRoot, null);
    assert.equal(preOob.untrustedTarget, null);
    assert.equal(preOob.canTrustInPlace, false);

    // 2) POST /api/fork 返脱敏 403 FORBIDDEN_WORKSPACE，绝不回显越界主仓路径
    const wtHash = (await resolveProjectDirName(inHomeWt, { projectsDir })).name;
    const wtProjDir = path.join(projectsDir, wtHash);
    const sid = randomUUID();
    writeSeedSession(wtProjDir, sid, inHomeWt);

    const app = express();
    app.use(express.json());
    app.use('/api', forkRouter);
    app.use('/api', worktreeRouter);
    const { srv, port } = await listenOnLoopback(app);
    try {
      const rFork = await fetch(`http://127.0.0.1:${port}/api/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, projectHash: wtHash, mode: 'worktree' }),
      });
      const rawForkText = await rFork.text();
      const jFork = JSON.parse(rawForkText);
      assert.equal(rFork.status, 403);
      assert.equal(jFork.code, 'FORBIDDEN_WORKSPACE');
      assert.equal(rawForkText.includes(oobMain), false, 'fork 错误响应不得回显越界主仓路径');

      // 3) GET /api/worktree/session-summary?forFork=1 脱敏不回显越界路径
      const rSum = await fetch(
        `http://127.0.0.1:${port}/api/worktree/session-summary?cwd=${encodeURIComponent(inHomeWt)}&forFork=1`,
      );
      const rawSumText = await rSum.text();
      const jSum = JSON.parse(rawSumText);
      assert.equal(rSum.status, 200);
      assert.equal(jSum.trusted, false);
      assert.equal(jSum.root, null);
      assert.equal(jSum.worktreePath, null);
      assert.equal(jSum.canForkWorktree, false);
      assert.equal(jSum.forkWorktreeDisabledReason, 'untrusted');
      assert.equal(jSum.untrustedTarget, null);
      assert.equal(jSum.canTrustInPlace, false);
      assert.equal(rawSumText.includes(oobMain), false, 'session-summary 响应不得回显越界主仓路径');
    } finally {
      srv.close();
    }
  } finally {
    process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origProfile;
    _resetTrustStateForTest();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 13. R1 安全-重要2 & 建议4：Win32 realpath 超时 504 + 传有效 40 位 base 跳过主仓 HEAD 检查 ──
await check('13. R1 重要2 & 建议4：Win32 resolveTargetWorktreeProject 超时抛 504 + 主仓 orphan 传有效 base SHA 正常建树', async () => {
  // 13a: Windows 下慢 realpathNativeFn 命中 timeoutMs 抛 504 WORKSPACE_TIMEOUT
  await assert.rejects(
    () => resolveTargetWorktreeProject('C:\\Slow\\wt-1', 'C:\\Users\\u\\.claude\\projects', {
      platform: 'win32',
      timeoutMs: 80,
      realpathNativeFn: () => new Promise((resolve) => setTimeout(() => resolve('C:\\Slow\\wt-1'), 600)),
    }),
    (err) => err?.code === 'WORKSPACE_TIMEOUT' && err?.status === 504,
  );

  // 13b: 主仓切 --orphan（无 HEAD），已有独立 Worktree 拥有有效提交，以该 40 位 base SHA 调 createManagedWorktree 仍成功建树
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-orphan-')));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  try {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const repo = path.join(fakeHome, 'orphan-main');
    initRepo(repo, { withCommit: true });
    const validSha = runGit(repo, ['rev-parse', 'HEAD']);
    // 将主仓切换到无提交的 orphan 分支（使主仓 HEAD^{commit} 解析失败）
    runGit(repo, ['checkout', '--orphan', 'empty-orphan']);
    runGit(repo, ['rm', '-rf', '-q', '.']);
    await pretrustInProcess(repo);

    const wt = await createManagedWorktree({
      cwd: repo,
      root: repo,
      name: 'from-valid-sha',
      base: validSha,
      strictName: true,
      requireHead: true,
      disallowReuseBranch: true,
    });
    assert.equal(wt.baseHead, validSha, '已传有效 40 位 base SHA 时不应因主仓 orphan 被误拦');
    assert.equal(fs.existsSync(wt.path), true);
  } finally {
    process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origProfile;
    _resetTrustStateForTest();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 14. R1 Judge-建议1 & 安全-建议3：forFork=1 并行探测总耗时收敛 <=2500ms + DELETE 删前撤信任 ──
await check('14. R1 并行探测（symbolic-ref 与 status 同时慢 6s 总耗时仍 ~2500ms）与 DELETE /api/worktree 撤信任', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-parallel-')));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  const origPath = process.env.PATH;
  try {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const repo = path.join(fakeHome, 'par-repo');
    initRepo(repo);
    await pretrustInProcess(repo);
    assert.equal(await isWorkspaceTrusted(repo), true);

    const app = express();
    app.use(express.json());
    app.use('/api', worktreeRouter);
    const { srv, port } = await listenOnLoopback(app);
    try {
      // 14a: symbolic-ref 与 status 同时慢 6s，Promise.all 并行下总耗时应 ~2500ms（而非串行 5000ms）
      if (process.platform !== 'win32') {
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const shimDir = path.join(tmp, 'git-par-shim');
        fs.mkdirSync(shimDir);
        const shimPath = path.join(shimDir, 'git');
        fs.writeFileSync(
          shimPath,
          `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "status" ] || [ "$a" = "symbolic-ref" ]; then\n    sleep 6\n    exit 0\n  fi\ndone\nexec "${realGit}" "$@"\n`,
          { mode: 0o755 },
        );
        process.env.PATH = `${shimDir}:${origPath || ''}`;
        const t0 = Date.now();
        const r = await fetch(`http://127.0.0.1:${port}/api/worktree/session-summary?cwd=${encodeURIComponent(repo)}&forFork=1`);
        const elapsed = Date.now() - t0;
        const j = await r.json();
        process.env.PATH = origPath;
        assert.equal(r.status, 200);
        assert.equal(j.hasHead, true);
        assert.equal(j.canForkWorktree, true);
        assert.equal(j.dirtyFileCount, null);
        assert.ok(elapsed >= 2000 && elapsed < 3900, `并行探测应在 ~2500ms 内完成（非串行 5000ms），实测 ${elapsed}ms`);
      }

      // 14b: DELETE /api/worktree 删前解析 realWtPath 并撤销托管信任（不误撤主仓）
      const wt = await createManagedWorktree({
        cwd: repo,
        root: repo,
        name: 'del-trust-check',
        strictName: true,
        requireHead: true,
      });
      recordTrustedManagedWorktree(wt.path, repo);
      assert.equal(isTrustedSync(wt.path), true);
      const delRes = await fetch(`http://127.0.0.1:${port}/api/worktree`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd: repo, path: wt.path, force: true, deleteBranch: true }),
      });
      assert.equal(delRes.status, 200);
      assert.equal(fs.existsSync(wt.path), false);
      assert.equal(isTrustedSync(repo), true, 'DELETE /api/worktree 绝不误撤主仓信任');
    } finally {
      srv.close();
    }
  } finally {
    process.env.PATH = origPath;
    process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origProfile;
    _resetTrustStateForTest();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 15. R2-重要1：封死 non_worktree_git 跨仓越界与未信任目标仓借信任 + 合法 submodule 放行 ──
await check('15. R2-重要1：non_worktree_git 越界 .git/.git/modules 零探针脱敏 403、同 $HOME 未信任目标仓双直信拒借、合法 submodule 放行', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r373-r2-nonwt-')));
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  try {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const projectsDir = path.join(fakeHome, '.claude', 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });

    // (a) $HOME 外未登记受害主仓（含 .git 与 .git/modules/sub）
    const outsideVictim = path.join(tmp, 'outside-victim-repo');
    initRepo(outsideVictim);
    const outsideModDir = path.join(outsideVictim, '.git', 'modules', 'sub');
    fs.mkdirSync(outsideModDir, { recursive: true });

    const dirPtrGit = path.join(fakeHome, 'trusted-dir-ptr-git');
    const dirPtrMod = path.join(fakeHome, 'trusted-dir-ptr-mod');
    fs.mkdirSync(dirPtrGit, { recursive: true });
    fs.mkdirSync(dirPtrMod, { recursive: true });
    fs.writeFileSync(path.join(dirPtrGit, '.git'), `gitdir: ${path.join(outsideVictim, '.git')}\n`);
    fs.writeFileSync(path.join(dirPtrMod, '.git'), `gitdir: ${outsideModDir}\n`);

    await pretrustInProcess(dirPtrGit);
    await pretrustInProcess(dirPtrMod);

    const app = express();
    app.use(express.json());
    app.use('/api', forkRouter);
    app.use('/api', worktreeRouter);
    const { srv, port } = await listenOnLoopback(app);
    try {
      for (const [label, atkDir] of [['.git', dirPtrGit], ['.git/modules/sub', dirPtrMod]]) {
        let trustCalls = 0;
        const pre = await resolveWorktreeTrustPrecheck(atkDir, {
          isWorkspaceTrustedFn: async () => { trustCalls += 1; return true; },
          isDirectoryDirectlyTrustedFn: async () => { trustCalls += 1; return true; },
        });
        assert.equal(trustCalls, 0, `越界 ${label} 绝不得调用任何信任探针`);
        assert.equal(pre.kind, 'forbidden_workspace');
        assert.equal(pre.forbiddenRoot, true);
        assert.equal(pre.candidateRoot, null);
        assert.equal(pre.untrustedTarget, null);
        assert.equal(pre.canTrustInPlace, false);

        const h = (await resolveProjectDirName(atkDir, { projectsDir })).name;
        const sid = randomUUID();
        writeSeedSession(path.join(projectsDir, h), sid, atkDir);

        const rFork = await fetch(`http://127.0.0.1:${port}/api/fork`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sid, projectHash: h, mode: 'worktree' }),
        });
        const forkText = await rFork.text();
        assert.equal(rFork.status, 403, `越界 ${label} POST /api/fork 须返 403`);
        assert.equal(JSON.parse(forkText).code, 'FORBIDDEN_WORKSPACE');
        assert.equal(forkText.includes(outsideVictim), false, `越界 ${label} 响应不得泄露受害主仓路径`);

        const rSum = await fetch(
          `http://127.0.0.1:${port}/api/worktree/session-summary?cwd=${encodeURIComponent(atkDir)}&forFork=1`,
        );
        const sumText = await rSum.text();
        const sumJson = JSON.parse(sumText);
        assert.equal(rSum.status, 200);
        assert.equal(sumJson.canForkWorktree, false);
        assert.equal(sumJson.untrustedTarget, null);
        assert.equal(sumJson.canTrustInPlace, false);
        assert.equal(sumText.includes(outsideVictim), false, `越界 ${label} session-summary 不得泄露受害主仓路径`);
      }

      // (b) $HOME 内已信任目录下放单向伪造 .git 指向同 $HOME 下未信任仓库的 .git → 必须拒绝（防跨仓借信任）
      const sameHomeUntrusted = path.join(fakeHome, 'same-home-untrusted-repo');
      initRepo(sameHomeUntrusted);
      const trustedHostDir = path.join(fakeHome, 'trusted-host-dir');
      fs.mkdirSync(trustedHostDir, { recursive: true });
      fs.writeFileSync(path.join(trustedHostDir, '.git'), `gitdir: ${path.join(sameHomeUntrusted, '.git')}\n`);
      // 仅将 trustedHostDir 写入直信（sameHomeUntrusted 未直信）
      const preCross = await resolveWorktreeTrustPrecheck(trustedHostDir, {
        isDirectoryDirectlyTrustedFn: async (d) => path.resolve(d) === path.resolve(trustedHostDir),
      });
      assert.equal(preCross.kind, 'non_worktree_git');
      assert.equal(preCross.trusted, false, '已信任目录指向同 $HOME 未信任仓库必须判 trusted: false');
      assert.equal(preCross.untrustedTarget, null, '跨仓未直信不得泄露目标仓路径');
      assert.equal(preCross.canTrustInPlace, false);

      // 真实路由级验证（仅对 trustedHostDir 写 .claude.json 信任，sameHomeUntrusted 未写信任）
      const claudeJson = path.join(fakeHome, '.claude.json');
      fs.writeFileSync(claudeJson, JSON.stringify({
        projects: { [trustedHostDir]: { hasTrustDialogAccepted: true } },
      }));
      const hCross = (await resolveProjectDirName(trustedHostDir, { projectsDir })).name;
      const sidCross = randomUUID();
      writeSeedSession(path.join(projectsDir, hCross), sidCross, trustedHostDir);
      const rCrossFork = await fetch(`http://127.0.0.1:${port}/api/fork`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sidCross, projectHash: hCross, mode: 'worktree', worktree: { name: 'cross-evil' } }),
      });
      const crossText = await rCrossFork.text();
      assert.equal(rCrossFork.status, 403);
      assert.equal(JSON.parse(crossText).code, 'WORKSPACE_NOT_TRUSTED');
      assert.equal(JSON.parse(crossText).trust?.canTrustInPlace, false);
      assert.equal(crossText.includes(sameHomeUntrusted), false, '跨仓未直信不得在错误体回显未信任目标仓路径');
      assert.equal(fs.existsSync(`${sameHomeUntrusted}-worktrees`), false, '绝不得在未信任目标仓旁建树');

      // (c) 合法 submodule：父仓与 submodule 均在 $HOME 内且父仓已直信（子目录继承直信）→ 正常放行
      const parentRepo = path.join(fakeHome, 'trusted-parent-repo');
      initRepo(parentRepo);
      const subModGitDir = path.join(parentRepo, '.git', 'modules', 'pkg-sub');
      initRepo(subModGitDir, { withCommit: false });
      const subWorkDir = path.join(parentRepo, 'pkg-sub');
      fs.mkdirSync(subWorkDir, { recursive: true });
      fs.writeFileSync(path.join(subWorkDir, '.git'), `gitdir: ${subModGitDir}\n`);
      fs.writeFileSync(claudeJson, JSON.stringify({
        projects: { [parentRepo]: { hasTrustDialogAccepted: true } },
      }));
      const preSub = await resolveWorktreeTrustPrecheck(subWorkDir);
      assert.equal(preSub.kind, 'non_worktree_git');
      assert.equal(preSub.trusted, true, '合法已直信主仓下的 submodule 须正常放行');
      assert.equal(preSub.candidateRoot, subWorkDir);
    } finally {
      srv.close();
    }
  } finally {
    process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origProfile;
    _resetTrustStateForTest();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\ncheck-r373-fork-worktree: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
