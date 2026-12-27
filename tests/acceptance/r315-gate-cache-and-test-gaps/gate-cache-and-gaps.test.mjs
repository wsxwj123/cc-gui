// r315-gate-cache-and-test-gaps 黑盒验收测试：
// 1. R243-5: 路径门禁 registeredRecordOnDisk 进程内有界缓存（命中降 IO、原地改写/增删立即失效、空值不缓存、有界淘汰、不污染注入 lstatOf 单测）；
// 2. R217-7: r2528-batch6-20260911/run.sh --collect 与受保护端口拒绝守卫；
// 3. 既有路径门禁核心回归（家目录内放行、未登记外部拒、链接越界拒）。
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const safePath = await import(pathToFileURL(path.join(ROOT, 'server', 'utils', 'safe-path.js')).href);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('r315 R243-5 门禁登记缓存与 R217-7/R222-2 测试缺口加固', () => {
  const tmpDirs = [];
  after(async () => {
    safePath.clearRegisteredRecordCache?.();
    for (const d of tmpDirs) {
      try {
        await fs.promises.rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  });

  function mkWorkspaceFixture(prefix) {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tmpDirs.push(tmp);
    const home = path.join(tmp, 'home');
    const projectsDir = path.join(home, '.claude', 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    return { tmp, home, projectsDir };
  }

  it('T1 (R243-5): 重复门禁校验同一已登记工作区命中登记记录缓存，clearRegisteredRecordCache 可重置', async () => {
    assert.equal(typeof safePath.clearRegisteredRecordCache, 'function', '须导出 clearRegisteredRecordCache()');
    assert.equal(typeof safePath.getRegisteredRecordCacheStats, 'function', '须导出 getRegisteredRecordCacheStats()');

    safePath.clearRegisteredRecordCache();
    const { tmp, home, projectsDir } = mkWorkspaceFixture('r315-cache-hit-');
    const ws = path.join(tmp, 'ext-ws');
    const sub = path.join(ws, 'src');
    fs.mkdirSync(sub, { recursive: true });
    const regDir = path.join(projectsDir, safePath.projectDirNameOf(ws));
    fs.mkdirSync(regDir, { recursive: true });
    // 构造不含 .cgui-meta.json、含多份 .jsonl 的旧登记目录（R243-5 核心慢路径）
    for (let i = 0; i < 8; i++) {
      fs.writeFileSync(
        path.join(regDir, `s${i}.jsonl`),
        `${JSON.stringify({ type: 'user', cwd: ws, sessionId: `s${i}` })}\n`,
      );
    }

    const r1 = await safePath.checkWorkspacePath(sub, { home, projectsDir });
    assert.equal(r1.ok, true);
    const afterFirst = safePath.getRegisteredRecordCacheStats();
    assert.equal(afterFirst.misses >= 1, true, `首次校验应记为 miss: ${JSON.stringify(afterFirst)}`);
    assert.equal(afterFirst.size >= 1, true, `首次校验后应缓存登记记录: ${JSON.stringify(afterFirst)}`);

    const r2 = await safePath.checkWorkspacePath(sub, { home, projectsDir });
    assert.equal(r2.ok, true);
    const afterSecond = safePath.getRegisteredRecordCacheStats();
    assert.equal(afterSecond.hits, afterFirst.hits + 1, `第二次重复校验必须命中缓存: before=${JSON.stringify(afterFirst)} after=${JSON.stringify(afterSecond)}`);
    assert.equal(afterSecond.misses, afterFirst.misses, '命中缓存不应增加 miss');

    safePath.clearRegisteredRecordCache();
    assert.equal(safePath.getRegisteredRecordCacheStats().size, 0, 'clearRegisteredRecordCache 后缓存应清空');
  });

  it('T2 (R243-5): .cgui-meta.json 原地覆写、删除以及新 .jsonl 写入立即使缓存失效，空/无效登记不缓存', async () => {
    assert.equal(typeof safePath.clearRegisteredRecordCache, 'function');
    assert.equal(typeof safePath.getRegisteredRecordCacheStats, 'function');
    safePath.clearRegisteredRecordCache();

    const { tmp, home, projectsDir } = mkWorkspaceFixture('r315-cache-inv-');
    const realTarget = path.join(tmp, 'target');
    const linkWs = path.join(tmp, 'link-ws');
    fs.mkdirSync(realTarget, { recursive: true });
    fs.symlinkSync(realTarget, linkWs, process.platform === 'win32' ? 'junction' : 'dir');
    await sleep(50);

    const regDir = path.join(projectsDir, safePath.projectDirNameOf(linkWs));
    fs.mkdirSync(regDir, { recursive: true });

    // 空目录（无 sidecar 也无 jsonl）：必须拒绝且不得缓存空结果
    const emptyRes = await safePath.checkWorkspacePath(linkWs, { home, projectsDir });
    assert.equal(emptyRes.ok, false);
    assert.equal(safePath.getRegisteredRecordCacheStats().size, 0, '无效/空登记记录绝不可写入缓存');

    // 写入合法 .cgui-meta.json 后立即可放行并入缓存
    const metaPath = path.join(regDir, '.cgui-meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ cwd: linkWs, addedAt: Date.now() }));
    const ok1 = await safePath.checkWorkspacePath(linkWs, { home, projectsDir });
    assert.equal(ok1.ok, true, `写入 sidecar 后应立即放行: ${JSON.stringify(ok1)}`);
    const s1 = safePath.getRegisteredRecordCacheStats();
    const ok2 = await safePath.checkWorkspacePath(linkWs, { home, projectsDir });
    assert.equal(ok2.ok, true);
    assert.equal(safePath.getRegisteredRecordCacheStats().hits, s1.hits + 1);

    // 原地覆写 .cgui-meta.json 为不匹配的 cwd（不改父目录 mtime）：必须立即失效并拒绝！
    await sleep(50);
    fs.writeFileSync(metaPath, JSON.stringify({ cwd: path.join(tmp, 'other-ws-xxxx'), addedAt: Date.now() }));
    const deniedAfterOverwrite = await safePath.checkWorkspacePath(linkWs, { home, projectsDir });
    assert.equal(deniedAfterOverwrite.ok, false, '原地覆写 sidecar 后必须立即失效，不可返回陈旧放行结果');
    assert.equal(deniedAfterOverwrite.status, 403);

    // 恢复合法 sidecar 后再删掉 sidecar：必须立即失效并拒绝
    await sleep(50);
    fs.writeFileSync(metaPath, JSON.stringify({ cwd: linkWs, addedAt: Date.now() }));
    assert.equal((await safePath.checkWorkspacePath(linkWs, { home, projectsDir })).ok, true);
    fs.unlinkSync(metaPath);
    const deniedAfterDelete = await safePath.checkWorkspacePath(linkWs, { home, projectsDir });
    assert.equal(deniedAfterDelete.ok, false, '删除 sidecar 后必须立即失效');

    // 在纯 jsonl 登记下新增 sidecar 覆盖为不匹配 cwd：必须立即失效并拒绝
    fs.writeFileSync(path.join(regDir, 'a.jsonl'), `${JSON.stringify({ type: 'user', cwd: linkWs })}\n`);
    assert.equal((await safePath.checkWorkspacePath(linkWs, { home, projectsDir })).ok, true);
    await sleep(50);
    fs.writeFileSync(metaPath, JSON.stringify({ cwd: path.join(tmp, 'hijack'), addedAt: Date.now() }));
    const deniedAfterNewSidecar = await safePath.checkWorkspacePath(linkWs, { home, projectsDir });
    assert.equal(deniedAfterNewSidecar.ok, false, '纯 jsonl 缓存后新出现不匹配 sidecar 必须立即失效');
  });

  it('T3 (R243-5): 缓存受有界上限约束且对自定义注入 lstatOf 保持零副作用', async () => {
    assert.equal(typeof safePath.clearRegisteredRecordCache, 'function');
    assert.equal(typeof safePath.getRegisteredRecordCacheStats, 'function');
    safePath.clearRegisteredRecordCache();

    const stats = safePath.getRegisteredRecordCacheStats();
    assert.equal(typeof stats.maxSize, 'number');
    assert.ok(stats.maxSize >= 64 && stats.maxSize <= 2048, `缓存须有合理有界上限，实际=${stats.maxSize}`);

    const { tmp, home, projectsDir } = mkWorkspaceFixture('r315-cache-lstat-');
    const ws = path.join(tmp, 'ws-inject');
    fs.mkdirSync(ws, { recursive: true });
    const regDir = path.join(projectsDir, safePath.projectDirNameOf(ws));
    fs.mkdirSync(regDir, { recursive: true });
    fs.writeFileSync(path.join(regDir, '.cgui-meta.json'), JSON.stringify({ cwd: ws, addedAt: Date.now() }));

    // 传入自定义 lstatOf 时不应污染/命中默认缓存
    const customLstat = (p, o) => fs.promises.lstat(p, o);
    const r = await safePath.checkWorkspacePath(ws, { home, projectsDir, lstatOf: customLstat });
    assert.equal(r.ok, true);
    assert.equal(safePath.getRegisteredRecordCacheStats().size, 0, '注入自定义 lstatOf 时不得读写进程内登记缓存');
  });

  it('T4 (R217-7): r2528-batch6-20260911/run.sh 存在且支持 --collect 并硬拒受保护端口', () => {
    const runSh = path.join(ROOT, 'tests', 'acceptance', 'r2528-batch6-20260911', 'run.sh');
    assert.equal(fs.existsSync(runSh), true, 'r2528-batch6-20260911/run.sh 必须存在');
    if (process.platform !== 'win32') {
      const out = execFileSync('bash', [runSh, '--collect'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
      assert.match(out, /R25-05/, '--collect 输出应列出 R25-05 用例');
      assert.match(out, /R28-02/, '--collect 输出应列出 R28-02 用例');

      // 硬拒受保护端口 6677 及其前导零变形 06677
      for (const badPort of ['6677', '06677']) {
        assert.throws(
          () => execFileSync('bash', [runSh], {
            cwd: ROOT,
            env: { ...process.env, R2528_PORT: badPort },
            encoding: 'utf8',
            stdio: 'pipe',
          }),
          (err) => {
            assert.equal(err.status, 1, `R2528_PORT=${badPort} 须以退出码 1 拒绝，实际=${err.status}`);
            assert.match(
              `${err.stderr || ''}\n${err.message || ''}`,
              /6677|拒绝/,
              `R2528_PORT=${badPort} 错误信息须说明拒绝受保护端口`,
            );
            return true;
          },
          `R2528_PORT=${badPort} 必须被硬拒`,
        );
      }
    }
  });

  it('T5（回归）: checkWorkspacePath 对家目录内普通目录放行、对未登记外部目录拒 403', async () => {
    const { tmp, home, projectsDir } = mkWorkspaceFixture('r315-reg-');
    const inside = path.join(home, 'ok-dir');
    const outside = path.join(tmp, 'unreg-dir');
    fs.mkdirSync(inside, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const okRes = await safePath.checkWorkspacePath(inside, { home, projectsDir });
    assert.equal(okRes.ok, true);
    const denyRes = await safePath.checkWorkspacePath(outside, { home, projectsDir });
    assert.equal(denyRes.ok, false);
    assert.equal(denyRes.status, 403);
    assert.equal(denyRes.code, 'OUTSIDE');
  });
});
