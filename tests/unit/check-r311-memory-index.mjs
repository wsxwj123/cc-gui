#!/usr/bin/env node
// r311 白盒单测:
// 1. computeMemoryIndexStats 边界与 UTF-8 多字节统计校验
// 2. alignedToGitRoot 显式真假流转（符号链接非 git 为 false、子目录对齐主仓为 true、历史回退子目录为 false）
// 3. findGitRoot 在子模块（.git/modules/<name>）与 --separate-git-dir 下不跳出工作树，且超时/abort 不被吞错
// Run: node tests/unit/check-r311-memory-index.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r311-unit-')));
const ISOLATED_HOME = path.join(TMP, 'home');
const PROJECTS = path.join(ISOLATED_HOME, '.claude', 'projects');
fs.mkdirSync(PROJECTS, { recursive: true });
fs.mkdirSync(path.join(ISOLATED_HOME, '.claude-gui'), { recursive: true });

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) {
  if (/^ANTHROPIC_/.test(k) || /^(https?|all)_proxy$/i.test(k) || k === 'CLAUDE_CONFIG_DIR') delete process.env[k];
}

const { default: express } = await import('express');
const {
  default: memoryRoutes,
  MEMORY_INDEX_MAX_LINES,
  MEMORY_INDEX_MAX_BYTES,
  computeMemoryIndexStats,
} = await import('../../server/routes/memory.js');
const { findGitRoot } = await import('../../server/services/worktree-ops.js');
const { projectDirNameOf } = await import('../../server/utils/safe-path.js');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: ISOLATED_HOME,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

const app = express();
app.use(express.json());
app.use('/api', memoryRoutes);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const port = server.address().port;
async function api(method, p, body) {
  const res = await fetch(`http://127.0.0.1:${port}/api${p}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ok  ${name}`);
  } catch (e) {
    results.push(false);
    console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`);
  }
}

try {
  await check('常量契约: 200 行 / 25,000 字节', () => {
    assert.equal(MEMORY_INDEX_MAX_LINES, 200);
    assert.equal(MEMORY_INDEX_MAX_BYTES, 25_000);
  });

  await check('文件不存在(exists=false): 即使传非空串也归零且不截断', () => {
    assert.deepEqual(computeMemoryIndexStats('', false), {
      exists: false,
      lines: 0,
      bytes: 0,
      lineLimit: 200,
      byteLimit: 25_000,
      overLineLimit: false,
      overByteLimit: false,
      truncated: false,
    });
    assert.deepEqual(computeMemoryIndexStats('a\nb\n', false), {
      exists: false,
      lines: 0,
      bytes: 0,
      lineLimit: 200,
      byteLimit: 25_000,
      overLineLimit: false,
      overByteLimit: false,
      truncated: false,
    });
  });

  await check('空文件(exists=true, 空串): lines=0, bytes=0, truncated=false', () => {
    assert.deepEqual(computeMemoryIndexStats('', true), {
      exists: true,
      lines: 0,
      bytes: 0,
      lineLimit: 200,
      byteLimit: 25_000,
      overLineLimit: false,
      overByteLimit: false,
      truncated: false,
    });
  });

  await check('换行边界: 无尾换行、单尾换行、双尾换行、仅单个换行符、CRLF', () => {
    assert.equal(computeMemoryIndexStats('a\nb', true).lines, 2);
    assert.equal(computeMemoryIndexStats('a\nb\n', true).lines, 2);
    assert.equal(computeMemoryIndexStats('a\nb\n\n', true).lines, 3);

    const singleLf = computeMemoryIndexStats('\n', true);
    assert.equal(singleLf.lines, 1);
    assert.equal(singleLf.bytes, 1);

    const singleCrlf = computeMemoryIndexStats('\r\n', true);
    assert.equal(singleCrlf.lines, 1);
    assert.equal(singleCrlf.bytes, 2);

    const crlfNoTrail = computeMemoryIndexStats('a\r\nb', true);
    assert.equal(crlfNoTrail.lines, 2);
    assert.equal(crlfNoTrail.bytes, 4);

    const crlfTrail = computeMemoryIndexStats('a\r\nb\r\n', true);
    assert.equal(crlfTrail.lines, 2);
    assert.equal(crlfTrail.bytes, 6);

    const crlfDoubleTrail = computeMemoryIndexStats('a\r\nb\r\n\r\n', true);
    assert.equal(crlfDoubleTrail.lines, 3);
    assert.equal(crlfDoubleTrail.bytes, 8);
  });

  await check('行数边界: 200 行不超限、201 行超行限', () => {
    const s200 = `${Array.from({ length: 200 }, (_, i) => `l${i}`).join('\n')}\n`;
    const r200 = computeMemoryIndexStats(s200, true);
    assert.equal(r200.lines, 200);
    assert.equal(r200.overLineLimit, false);
    assert.equal(r200.overByteLimit, false);
    assert.equal(r200.truncated, false);

    const s201 = `${Array.from({ length: 201 }, (_, i) => `l${i}`).join('\n')}\n`;
    const r201 = computeMemoryIndexStats(s201, true);
    assert.equal(r201.lines, 201);
    assert.equal(r201.overLineLimit, true);
    assert.equal(r201.overByteLimit, false);
    assert.equal(r201.truncated, true);
  });

  await check('字节边界: 25,000 字节不超限、25,001 字节超字节限', () => {
    const exact = 'a'.repeat(25_000);
    const rExact = computeMemoryIndexStats(exact, true);
    assert.equal(rExact.lines, 1);
    assert.equal(rExact.bytes, 25_000);
    assert.equal(rExact.overLineLimit, false);
    assert.equal(rExact.overByteLimit, false);
    assert.equal(rExact.truncated, false);

    const over = 'a'.repeat(25_001);
    const rOver = computeMemoryIndexStats(over, true);
    assert.equal(rOver.lines, 1);
    assert.equal(rOver.bytes, 25_001);
    assert.equal(rOver.overLineLimit, false);
    assert.equal(rOver.overByteLimit, true);
    assert.equal(rOver.truncated, true);
  });

  await check('多字节 UTF-8 中文: 字符数 < 25,000 但字节数 > 25,000 时正确判超字节限', () => {
    const okZh = '中'.repeat(8333);
    assert.equal(okZh.length, 8333);
    const rOk = computeMemoryIndexStats(okZh, true);
    assert.equal(rOk.bytes, 24_999);
    assert.equal(rOk.overByteLimit, false);
    assert.equal(rOk.truncated, false);

    const overZh = '中'.repeat(8334);
    const rOver = computeMemoryIndexStats(overZh, true);
    assert.equal(rOver.bytes, 25_002);
    assert.equal(rOver.lines, 1);
    assert.equal(rOver.overLineLimit, false);
    assert.equal(rOver.overByteLimit, true);
    assert.equal(rOver.truncated, true);
  });

  await check('同时超行且超字节: 两项布尔值均为 true', () => {
    const both = `${Array.from({ length: 201 }, () => '测'.repeat(50)).join('\n')}\n`;
    const r = computeMemoryIndexStats(both, true);
    assert.equal(r.lines, 201);
    assert.ok(r.bytes > 25_000);
    assert.equal(r.overLineLimit, true);
    assert.equal(r.overByteLimit, true);
    assert.equal(r.truncated, true);
  });

  await check('alignedToGitRoot 流转: 非 git 符号链接为 false、子目录对齐主仓为 true、历史回退子目录为 false', async () => {
    // 1) 非 git 符号链接: memoryRoot 为真实路径(与 cwd 文本不同),但 alignedToGitRoot 必须为 false
    const plainReal = path.join(ISOLATED_HOME, 'ws', 'plain-real');
    const plainLink = path.join(ISOLATED_HOME, 'ws', 'plain-link');
    fs.mkdirSync(plainReal, { recursive: true });
    fs.symlinkSync(plainReal, plainLink);
    fs.mkdirSync(path.join(PROJECTS, projectDirNameOf(plainReal), 'memory'), { recursive: true });
    const rLink = await api('GET', `/memory/entries?cwd=${encodeURIComponent(plainLink)}`);
    assert.equal(rLink.status, 200);
    assert.equal(rLink.body.memoryRoot, plainReal);
    assert.equal(rLink.body.alignedToGitRoot, false, '非 git 符号链接不应误报 alignedToGitRoot');

    // 2) git 子目录对齐已登记主仓: alignedToGitRoot=true; 主仓根自身: alignedToGitRoot=false
    const mainRepo = path.join(ISOLATED_HOME, 'ws', 'git-main');
    const subDir = path.join(mainRepo, 'packages', 'app');
    fs.mkdirSync(subDir, { recursive: true });
    git(mainRepo, ['init']);
    fs.writeFileSync(path.join(mainRepo, 'a.txt'), 'a\n');
    git(mainRepo, ['add', 'a.txt']);
    git(mainRepo, ['commit', '-m', 'init']);
    const mainMem = path.join(PROJECTS, projectDirNameOf(mainRepo), 'memory');
    fs.mkdirSync(mainMem, { recursive: true });
    fs.writeFileSync(path.join(mainMem, 'rule.md'), '---\nname: 主仓\ndescription: d\n---\nbody\n');

    const rSub = await api('GET', `/memory/entries?cwd=${encodeURIComponent(subDir)}`);
    assert.equal(rSub.status, 200);
    assert.equal(rSub.body.memoryRoot, mainRepo);
    assert.equal(rSub.body.alignedToGitRoot, true);
    assert.equal(rSub.body.entries.length, 1);

    const rMain = await api('GET', `/memory/entries?cwd=${encodeURIComponent(mainRepo)}`);
    assert.equal(rMain.status, 200);
    assert.equal(rMain.body.memoryRoot, mainRepo);
    assert.equal(rMain.body.alignedToGitRoot, false);

    // 3) 主仓未登记但子目录旧版已登记 → 回退子目录, alignedToGitRoot 必须为 false
    const legacyRepo = path.join(ISOLATED_HOME, 'ws', 'legacy-main');
    const legacySub = path.join(legacyRepo, 'legacy-sub');
    fs.mkdirSync(legacySub, { recursive: true });
    git(legacyRepo, ['init']);
    fs.writeFileSync(path.join(legacyRepo, 'a.txt'), 'a\n');
    git(legacyRepo, ['add', 'a.txt']);
    git(legacyRepo, ['commit', '-m', 'init']);
    const legacySubMem = path.join(PROJECTS, projectDirNameOf(legacySub), 'memory');
    fs.mkdirSync(legacySubMem, { recursive: true });
    fs.writeFileSync(path.join(legacySubMem, 'sub.md'), '---\nname: 旧子目录\ndescription: d\n---\nbody\n');

    const rLegacy = await api('GET', `/memory/entries?cwd=${encodeURIComponent(legacySub)}`);
    assert.equal(rLegacy.status, 200);
    assert.equal(rLegacy.body.dir, legacySubMem);
    assert.equal(rLegacy.body.memoryRoot, legacySub);
    assert.equal(rLegacy.body.alignedToGitRoot, false, '历史回退子目录时 alignedToGitRoot 必须为 false');
    assert.equal(rLegacy.body.entries.length, 1);
  });

  await check('findGitRoot: 子模块(.git/modules/<name>)与 --separate-git-dir 不跳到非工作树目录', async () => {
    const superRepo = path.join(TMP, 'super-repo');
    fs.mkdirSync(superRepo, { recursive: true });
    git(superRepo, ['init']);

    // 构造真实子模块 gitdir 布局: <super>/.git/modules/mod-a
    const subModDir = path.join(superRepo, 'deps', 'mod-a');
    const subModNested = path.join(subModDir, 'src');
    const modGitDir = path.join(superRepo, '.git', 'modules', 'mod-a');
    fs.mkdirSync(subModNested, { recursive: true });
    fs.mkdirSync(path.dirname(modGitDir), { recursive: true });
    git(TMP, ['init', `--separate-git-dir=${modGitDir}`, subModDir]);

    assert.equal(await findGitRoot(subModDir), subModDir, '子模块根目录不应跳到 .git/modules');
    assert.equal(await findGitRoot(subModNested), subModDir, '子模块子目录应归属到子模块根目录而非 .git/modules');

    // 独立 --separate-git-dir（目录名非 .git）
    const sepWork = path.join(TMP, 'sep-work');
    const sepNested = path.join(sepWork, 'lib');
    const sepGitDir = path.join(TMP, 'custom-gitdir');
    fs.mkdirSync(sepNested, { recursive: true });
    git(TMP, ['init', `--separate-git-dir=${sepGitDir}`, sepWork]);

    assert.equal(await findGitRoot(sepWork), sepWork, 'separate-git-dir 不应跳到 gitdir 父目录');
    assert.equal(await findGitRoot(sepNested), sepWork);
  });

  await check('findGitRoot: 已 abort 的 signal 立即抛出 AbortError 不吞错', async () => {
    const repo = path.join(ISOLATED_HOME, 'ws', 'abort-repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init']);
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => findGitRoot(repo, { signal: ac.signal }),
      (e) => e?.code === 'ABORT_ERR' || e?.name === 'AbortError',
    );
  });

  if (process.platform !== 'win32') {
    await check('findGitRoot: git 子进程超时与运行中 abort 均重新抛出,不静默降级为 cwd', async () => {
      const repo = path.join(ISOLATED_HOME, 'ws', 'slow-git-repo');
      fs.mkdirSync(repo, { recursive: true });
      git(repo, ['init']);

      const fakeBin = path.join(TMP, 'fake-slow-git');
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.writeFileSync(path.join(fakeBin, 'git'), '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
      const origPath = process.env.PATH;
      process.env.PATH = `${fakeBin}${path.delimiter}${origPath || ''}`;
      try {
        // 1) 内部 timeoutMs 触发 SIGTERM → err.killed === true, 必须抛错
        await assert.rejects(
          () => findGitRoot(repo, { timeoutMs: 120 }),
          (e) => Boolean(e?.killed || e?.code === 'ABORT_ERR' || e?.name === 'AbortError'),
        );
        // 2) 运行中 AbortController 取消 → 必须抛 AbortError
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 80);
        try {
          await assert.rejects(
            () => findGitRoot(repo, { signal: ac.signal, timeoutMs: 5000 }),
            (e) => Boolean(e?.code === 'ABORT_ERR' || e?.name === 'AbortError' || e?.killed),
          );
        } finally {
          clearTimeout(timer);
        }
      } finally {
        process.env.PATH = origPath;
      }
    });
  }
} finally {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  fs.rmSync(TMP, { recursive: true, force: true });
}

const failed = results.filter((x) => !x).length;
console.log(`\ncheck-r311-memory-index: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
