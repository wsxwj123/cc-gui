#!/usr/bin/env node
// r311-memory-limit-and-git-root 黑盒验收测试
// 通过隔离 HOME 启动独立 Express 挂载 server/routes/memory.js，经真实 HTTP API 校验：
// 1. Git 子目录与 Linked Worktree 自动记忆对齐主仓库根目录（R219-2）；
// 2. MEMORY.md 超 200 行 / 25,000 字节返回截断告警元数据（indexStats）；
// 3. 安全边界（R219-1 不新建登记、不越界跳到 $HOME 外未登记主仓）与非 git 目录回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r311-acc-')));
const ISOLATED_HOME = path.join(TMP, 'home');
const OUTSIDE_DIR = path.join(TMP, 'outside');
const PROJECTS_DIR = path.join(ISOLATED_HOME, '.claude', 'projects');

fs.mkdirSync(PROJECTS_DIR, { recursive: true });
fs.mkdirSync(OUTSIDE_DIR, { recursive: true });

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

const legacyHash = (p) => p.replace(/[^A-Za-z0-9]/g, '-');

// 启动挂在隔离 HOME 下的真实 memory router HTTP 服务（零触碰 6677 与真实 ~/.claude）
let srvProc = null;
let baseUrl = '';

async function startHarness() {
  const memoryRoutesUrl = pathToFileURL(path.join(repoRoot, 'server/routes/memory.js')).href;
  const script = `
    import express from 'express';
    import memoryRoutes from ${JSON.stringify(memoryRoutesUrl)};
    const app = express();
    app.use(express.json());
    app.use('/api', memoryRoutes);
    const server = app.listen(0, '127.0.0.1', () => {
      console.log('READY:' + server.address().port);
    });
    process.on('SIGTERM', () => server.close(() => process.exit(0)));
  `;
  srvProc = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoRoot,
    env: { ...process.env, HOME: ISOLATED_HOME, USERPROFILE: ISOLATED_HOME },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => reject(new Error('harness start timeout: ' + errBuf)), 8000);
    srvProc.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      const m = buf.match(/READY:(\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    srvProc.stderr.on('data', (c) => { errBuf += c.toString('utf8'); });
    srvProc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`harness exited ${code}: ${errBuf}`)); });
  });
  baseUrl = `http://127.0.0.1:${port}/api`;
}

async function api(method, urlPath, body) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

test.before(async () => {
  await startHarness();
});

test.after(async () => {
  if (srvProc && srvProc.exitCode === null && srvProc.signalCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { srvProc.kill('SIGKILL'); } catch {}
        resolve();
      }, 2000);
      srvProc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        srvProc.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('新行为1: Git 子目录与 Linked Worktree 自动记忆读写对齐主仓根目录（R219-2）', async () => {
  const repo = path.join(ISOLATED_HOME, 'ws', 'main-repo');
  const sub = path.join(repo, 'packages', 'web');
  const wt = path.join(ISOLATED_HOME, 'ws', 'main-repo-wt');
  fs.mkdirSync(sub, { recursive: true });
  git(repo, ['init']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['worktree', 'add', '-b', 'wt-branch', wt]);

  // 仅主仓根目录在 ~/.claude/projects 下有登记与自动记忆（对齐 CLI 行为）
  const mainProjDir = path.join(PROJECTS_DIR, legacyHash(repo));
  const mainMemDir = path.join(mainProjDir, 'memory');
  fs.mkdirSync(mainMemDir, { recursive: true });
  fs.writeFileSync(path.join(mainMemDir, 'MEMORY.md'), '- [主仓记忆](main_rule.md) — 来自主仓\n');
  fs.writeFileSync(path.join(mainMemDir, 'main_rule.md'), '---\nname: 主仓规则\ndescription: 跨子目录共享\n---\n内容\n');

  // 1) 从子目录查询应命中主仓根目录的记忆
  const rSub = await api('GET', `/memory/entries?cwd=${encodeURIComponent(sub)}`);
  assert.equal(rSub.status, 200);
  assert.equal(rSub.body.dir, mainMemDir, '子目录应解析至主仓根的 memory 目录');
  assert.equal(rSub.body.entries.length, 1);
  assert.equal(rSub.body.entries[0].file, 'main_rule.md');
  assert.equal(rSub.body.memoryRoot, repo, '应回传实际记忆归属根路径');

  // 2) 从 linked worktree 查询同样命中主仓根目录的记忆
  const rWt = await api('GET', `/memory/entries?cwd=${encodeURIComponent(wt)}`);
  assert.equal(rWt.status, 200);
  assert.equal(rWt.body.dir, mainMemDir, 'linked worktree 应解析至主仓根的 memory 目录');
  assert.equal(rWt.body.entries.length, 1);
  assert.equal(rWt.body.entries[0].file, 'main_rule.md');
  assert.equal(rWt.body.memoryRoot, repo);

  // 3) 从 worktree 写入新条目并从子目录读取，落盘在主仓根且不为 worktree/sub 新建 projects 登记目录
  const putWt = await api('PUT', '/memory/entries/from_wt.md', {
    cwd: wt,
    content: '---\nname: 来自工作树\ndescription: 同步到主仓\n---\nbody\n',
  });
  assert.equal(putWt.status, 200);
  assert.equal(fs.existsSync(path.join(mainMemDir, 'from_wt.md')), true);
  assert.equal(fs.existsSync(path.join(PROJECTS_DIR, legacyHash(wt))), false, '不应为 worktree 新建孤立登记目录');
  assert.equal(fs.existsSync(path.join(PROJECTS_DIR, legacyHash(sub))), false, '不应为子目录新建孤立登记目录');

  const getSub = await api('GET', `/memory/entries/from_wt.md?cwd=${encodeURIComponent(sub)}`);
  assert.equal(getSub.status, 200);
  assert.match(getSub.body.content, /来自工作树/);
});

test('新行为2: MEMORY.md 索引行数/字节统计与超 200 行或 25,000 字节截断告警（indexStats）', async () => {
  const dirOk = path.join(ISOLATED_HOME, 'ws', 'mem-limit-test');
  fs.mkdirSync(dirOk, { recursive: true });
  const memDir = path.join(PROJECTS_DIR, legacyHash(dirOk), 'memory');
  fs.mkdirSync(memDir, { recursive: true });

  // A) 刚好 200 行且 < 25,000 字节 → 不截断
  const lines200 = Array.from({ length: 200 }, (_, i) => `- [item${i}](f${i}.md)`).join('\n') + '\n';
  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), lines200, 'utf8');
  let r = await api('GET', `/memory/entries?cwd=${encodeURIComponent(dirOk)}`);
  assert.equal(r.status, 200);
  assert.ok(r.body.indexStats, '响应应包含 indexStats');
  assert.equal(r.body.indexStats.exists, true);
  assert.equal(r.body.indexStats.lines, 200);
  assert.equal(r.body.indexStats.lineLimit, 200);
  assert.equal(r.body.indexStats.byteLimit, 25_000);
  assert.equal(r.body.indexStats.overLineLimit, false);
  assert.equal(r.body.indexStats.overByteLimit, false);
  assert.equal(r.body.indexStats.truncated, false);

  // B) 201 行（< 25,000 字节）→ 超行截断告警
  const lines201 = Array.from({ length: 201 }, (_, i) => `- [item${i}](f${i}.md)`).join('\n') + '\n';
  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), lines201, 'utf8');
  r = await api('GET', `/memory/entries?cwd=${encodeURIComponent(dirOk)}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.indexStats.lines, 201);
  assert.equal(r.body.indexStats.overLineLimit, true);
  assert.equal(r.body.indexStats.overByteLimit, false);
  assert.equal(r.body.indexStats.truncated, true);

  // C) 仅 20 行但 UTF-8 超过 25,000 字节（例如 26,000 字节中文）→ 超字节截断告警
  const bigLines = Array.from({ length: 20 }, (_, i) => `- [条${i}](b${i}.md) ${'测'.repeat(450)}`).join('\n') + '\n';
  const expectedBytes = Buffer.byteLength(bigLines, 'utf8');
  assert.ok(expectedBytes > 25_600);
  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), bigLines, 'utf8');
  r = await api('GET', `/memory/entries?cwd=${encodeURIComponent(dirOk)}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.indexStats.lines, 20);
  assert.equal(r.body.indexStats.bytes, expectedBytes);
  assert.equal(r.body.indexStats.overLineLimit, false);
  assert.equal(r.body.indexStats.overByteLimit, true);
  assert.equal(r.body.indexStats.truncated, true);
});

test('回归与安全: 未登记目录不新建登记（R219-1）、指向 $HOME 外未登记主仓的 worktree 不越界泄露外部记忆', async () => {
  // 1) 未登记普通目录 PUT 拒 403 且不建目录
  const unreg = path.join(ISOLATED_HOME, 'ws', 'unregistered-plain');
  fs.mkdirSync(unreg, { recursive: true });
  const putUnreg = await api('PUT', '/memory/entries/a.md', { cwd: unreg, content: 'x' });
  assert.equal(putUnreg.status, 403);
  assert.equal(fs.existsSync(path.join(PROJECTS_DIR, legacyHash(unreg))), false);

  // 2) $HOME 外有一个未登记 git 主仓，即使在 $HOME 内创建它的 linked worktree，也不能跨出安全边界读取未登记外部主仓的记忆
  const outRepo = path.join(OUTSIDE_DIR, 'secret-repo');
  const inHomeWt = path.join(ISOLATED_HOME, 'ws', 'wt-of-outside');
  fs.mkdirSync(outRepo, { recursive: true });
  git(outRepo, ['init']);
  fs.writeFileSync(path.join(outRepo, 'a.txt'), 'secret\n');
  git(outRepo, ['add', 'a.txt']);
  git(outRepo, ['commit', '-m', 'init']);
  git(outRepo, ['worktree', 'add', '-b', 'wt-out', inHomeWt]);

  // 故意只在 projects/<outsideHash>/memory 里放文件（但未在 .cgui-meta.json 登记为合法外部工作区）
  const outMemDir = path.join(PROJECTS_DIR, legacyHash(outRepo), 'memory');
  fs.mkdirSync(outMemDir, { recursive: true });
  fs.writeFileSync(path.join(outMemDir, 'leak.md'), '---\nname: 外部机密\ndescription: 不应泄露\n---\nsecret\n');

  const rLeak = await api('GET', `/memory/entries?cwd=${encodeURIComponent(inHomeWt)}`);
  assert.equal(rLeak.status, 200);
  assert.equal(rLeak.body.entries.length, 0, '指向 $HOME 外未登记主仓的 worktree 不得读出外部主仓记忆');
  assert.notEqual(rLeak.body.dir, outMemDir, 'dir 不得跳到 $HOME 外未登记主仓');
});
