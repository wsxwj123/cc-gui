/**
 * r394-bugs-and-tunnel-accel 黑盒验收测试套件（B01–B10）
 *
 * 运行命令：
 *   node --test tests/acceptance/r394-bugs-and-tunnel-accel/01-r394-contracts.test.mjs
 *
 * 约束：
 * - 仅使用 Node 内置标准库（零第三方 npm 包依赖）。
 * - 仅调用公开函数 / HTTP 中间件 / CLI 入口，不导入内部私有层、不断言内部状态。
 * - 所有目标模块均在对应 test(...) 内动态加载（await import / createRequire），
 *   确保尚未新建的模块或导出只在对应测试中显式失败，不阻断其余回归用例执行。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);

function repoPath(...parts) {
  return path.join(REPO_ROOT, ...parts);
}

async function importRepoModule(...parts) {
  return import(pathToFileURL(repoPath(...parts)).href);
}

function makeTempDir(prefix = 'r394-accept-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function createFakeRes() {
  const headers = new Map();
  return {
    headers,
    setHeader(name, value) {
      headers.set(String(name).toLowerCase(), value);
    },
    getHeader(name) {
      return headers.get(String(name).toLowerCase());
    },
  };
}

function httpRequest({ port, path: reqPath, method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function assertRejectedByValidator(fn, sample, label) {
  let returned;
  let thrown = null;
  try {
    returned = fn(sample);
  } catch (err) {
    if (err && (err.code === 'MODULE_NOT_FOUND' || err.code === 'ERR_MODULE_NOT_FOUND')) {
      throw err;
    }
    thrown = err;
  }

  if (thrown) {
    assert.ok(thrown instanceof Error, `${label}(${sample}) 应抛出 Error`);
    return;
  }
  if (typeof returned === 'boolean') {
    assert.fail(`${label}(${sample}) 返回 true/false 需按函数语义显式断言`);
  }
  if (returned && typeof returned === 'object') {
    const invalid =
      returned.valid === false ||
      returned.ok === false ||
      returned.allowed === false ||
      Boolean(returned.error) ||
      Boolean(returned.reason);
    assert.equal(invalid, true, `${label}(${sample}) 应判定为非法，实际返回: ${JSON.stringify(returned)}`);
    return;
  }
  assert.ok(
    returned === null || returned === undefined || returned === '',
    `${label}(${sample}) 应拒绝非法名称，实际返回: ${JSON.stringify(returned)}`,
  );
}

// ---------------------------------------------------------------------------
// B01: 公开构建私有文件保护 (scripts/public-build.cjs)
// ---------------------------------------------------------------------------

function loadPublicBuildModule() {
  const target = repoPath('scripts', 'public-build.cjs');
  const origExit = process.exit;
  process.exit = (code) => {
    throw new Error(`public-build.cjs should not call process.exit when required as a module (code=${code})`);
  };
  try {
    delete require.cache[target];
    return require(target);
  } finally {
    process.exit = origExit;
  }
}

test('T01 [B01 正常+中文空格路径] withStashedLocalFiles 全部恢复成功并清理 stashRoot', async () => {
  const pubBuild = loadPublicBuildModule();
  assert.equal(typeof pubBuild.withStashedLocalFiles, 'function', '应导出 withStashedLocalFiles');
  assert.equal(typeof pubBuild.restoreLocalFiles, 'function', '应导出 restoreLocalFiles');

  const root = makeTempDir('r394-b01-ok-中文 空格-');
  try {
    const stashRoot = path.join(root, 'stash 备份');
    const origDir = path.join(root, 'orig 目录');
    fs.mkdirSync(stashRoot, { recursive: true });
    fs.mkdirSync(origDir, { recursive: true });

    const orig1 = path.join(origDir, 'a.local.env');
    const stash1 = path.join(stashRoot, 'a.local.env');
    const orig2 = path.join(origDir, 'b.local.json');
    const stash2 = path.join(stashRoot, 'b.local.json');

    fs.writeFileSync(stash1, 'SECRET_A=1\n', 'utf8');
    fs.writeFileSync(stash2, '{"local":true}\n', 'utf8');

    let taskRan = false;
    await pubBuild.withStashedLocalFiles({
      stashRoot,
      moved: [
        { orig: orig1, stash: stash1 },
        { orig: orig2, stash: stash2 },
      ],
      runTask: async () => {
        taskRan = true;
        return 'ok';
      },
    });

    assert.equal(taskRan, true);
    assert.equal(fs.readFileSync(orig1, 'utf8'), 'SECRET_A=1\n');
    assert.equal(fs.readFileSync(orig2, 'utf8'), '{"local":true}\n');
    assert.equal(fs.existsSync(stashRoot), false, '全部恢复成功后应删除 stashRoot');
  } finally {
    cleanupDir(root);
  }
});

test('T02 [B01 错误路径+反向] withStashedLocalFiles 恢复部分失败抛 LOCAL_RESTORE_FAILED 并保留 stashRoot', async () => {
  const pubBuild = loadPublicBuildModule();
  assert.equal(typeof pubBuild.withStashedLocalFiles, 'function', '应导出 withStashedLocalFiles');

  const root = makeTempDir('r394-b01-fail-');
  try {
    const stashRoot = path.join(root, 'stash');
    const origDir = path.join(root, 'orig');
    fs.mkdirSync(stashRoot, { recursive: true });
    fs.mkdirSync(origDir, { recursive: true });

    const orig1 = path.join(origDir, 'first.local.txt');
    const stash1 = path.join(stashRoot, 'first.local.txt');
    const orig2 = path.join(origDir, 'second.local.txt');
    const stash2 = path.join(stashRoot, 'second.local.txt');

    fs.writeFileSync(stash1, 'first-content', 'utf8');
    fs.writeFileSync(stash2, 'second-content', 'utf8');

    const fsImpl = {
      ...fs,
      renameSync(from, to) {
        if (to === orig2) {
          const err = new Error('permission denied on second target');
          err.code = 'EACCES';
          throw err;
        }
        return fs.renameSync(from, to);
      },
    };

    let caught = null;
    try {
      await pubBuild.withStashedLocalFiles({
        stashRoot,
        moved: [
          { orig: orig1, stash: stash1 },
          { orig: orig2, stash: stash2 },
        ],
        runTask: async () => {},
        fsImpl,
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof Error, '恢复失败必须抛出 Error');
    assert.equal(caught.code, 'LOCAL_RESTORE_FAILED');
    assert.ok(Array.isArray(caught.failures) && caught.failures.length === 1, 'failures 应包含 1 个失败项');
    assert.equal(fs.existsSync(orig1), true, '第 1 个可恢复文件仍应恢复');
    assert.equal(fs.readFileSync(orig1, 'utf8'), 'first-content');
    assert.equal(fs.existsSync(stashRoot), true, '恢复失败时绝不可删除 stashRoot');
    assert.equal(fs.existsSync(stash2), true, '未恢复的备份文件必须保留在磁盘上');
    assert.equal(fs.readFileSync(stash2, 'utf8'), 'second-content');
  } finally {
    cleanupDir(root);
  }
});

test('T03 [B01 边界] moveFileWithExdevFallback 遇 EXDEV 自动回退拷贝并删除源文件', () => {
  const pubBuild = loadPublicBuildModule();
  assert.equal(typeof pubBuild.moveFileWithExdevFallback, 'function', '应导出 moveFileWithExdevFallback');

  const root = makeTempDir('r394-b01-exdev-');
  try {
    const src = path.join(root, 'src.txt');
    const dst = path.join(root, 'dst.txt');
    fs.writeFileSync(src, 'cross-device-payload', 'utf8');

    const fsImpl = {
      ...fs,
      renameSync() {
        const err = new Error('cross-device link not permitted');
        err.code = 'EXDEV';
        throw err;
      },
    };

    pubBuild.moveFileWithExdevFallback(src, dst, fsImpl);
    assert.equal(fs.existsSync(dst), true, 'EXDEV 回退后目标文件应存在');
    assert.equal(fs.readFileSync(dst, 'utf8'), 'cross-device-payload');
    assert.equal(fs.existsSync(src), false, 'EXDEV 回退拷贝完成后源文件应已删除');
  } finally {
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// B02: 会话附件 30 天过期清理 (server/services/artifact-store.js)
// ---------------------------------------------------------------------------

test('T04 [B02 错误+边界] runLazyExpiredMediaCleanup 部分删除失败时仅移除已删条目', async () => {
  const artifactStore = await importRepoModule('server', 'services', 'artifact-store.js');
  assert.equal(typeof artifactStore.saveSessionArtifactMedia, 'function', '应导出 saveSessionArtifactMedia');
  assert.equal(typeof artifactStore.resolveSessionArtifactDir, 'function', '应导出 resolveSessionArtifactDir');
  assert.equal(typeof artifactStore.runLazyExpiredMediaCleanup, 'function', '应导出 runLazyExpiredMediaCleanup');

  const home = makeTempDir('r394-b02-');
  try {
    const projectHash = 'proj-r394';
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const onePxPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    await artifactStore.saveSessionArtifactMedia(
      projectHash,
      sessionId,
      { fileName: 'expired-ok.png', mimeType: 'image/png', contentBase64: onePxPngBase64 },
      { home },
    );
    await artifactStore.saveSessionArtifactMedia(
      projectHash,
      sessionId,
      { fileName: 'expired-locked.png', mimeType: 'image/png', contentBase64: onePxPngBase64 },
      { home },
    );

    const sessionDir = artifactStore.resolveSessionArtifactDir(projectHash, sessionId, { home });
    const manifestPath = path.join(sessionDir, 'manifest.json');
    const now = Date.parse('2026-12-31T12:00:00Z');
    const expiredMs = now - 40 * 24 * 60 * 60 * 1000;
    const expiredSec = expiredMs / 1000;

    // 会话级过期要求会话内所有活动时间戳早于 30 天
    const rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    rawManifest.updatedAt = expiredMs;
    fs.writeFileSync(manifestPath, JSON.stringify(rawManifest, null, 2), 'utf8');

    const backdateTree = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          backdateTree(full);
        } else {
          fs.utimesSync(full, expiredSec, expiredSec);
        }
      }
      fs.utimesSync(dir, expiredSec, expiredSec);
    };
    backdateTree(sessionDir);

    await artifactStore.runLazyExpiredMediaCleanup({
      home,
      nowMs: now,
      force: true,
      fsOps: {
        async unlinkFile(targetPath) {
          if (path.basename(targetPath) === 'expired-locked.png') {
            const err = new Error('locked by another process');
            err.code = 'EBUSY';
            throw err;
          }
          fs.unlinkSync(targetPath);
        },
      },
    });

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal('expired-ok.png' in manifest.files, false, '已删除的过期文件 A 应从 manifest 移除');
    assert.equal('expired-locked.png' in manifest.files, true, '删除失败仍留在磁盘的过期文件 B 应保留元数据');
  } finally {
    cleanupDir(home);
  }
});

// ---------------------------------------------------------------------------
// B03: 同步原子写盘与托管浏览器运行时激活回滚
// ---------------------------------------------------------------------------

test('T05 [B03 正常+并发重试] atomicWriteJsonSync 自动建目录且 win32 遇短暂 EPERM 重试成功', async () => {
  const atomic = await importRepoModule('server', 'utils', 'atomic-json.js');
  assert.equal(typeof atomic.atomicWriteJsonSync, 'function', '应导出 atomicWriteJsonSync');

  const root = makeTempDir('r394-b03-ok-');
  try {
    const target = path.join(root, '深层 中文', 'config 空格.json');
    let attempts = 0;
    atomic.atomicWriteJsonSync(
      target,
      { hello: '世界', count: 42 },
      {
        platform: 'win32',
        renameImpl(from, to) {
          attempts += 1;
          if (attempts < 3) {
            const err = new Error('transient win32 lock');
            err.code = 'EPERM';
            throw err;
          }
          return fs.renameSync(from, to);
        },
      },
    );

    assert.equal(attempts, 3, 'win32 遇到短暂 EPERM 应重试并最终成功');
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { hello: '世界', count: 42 });
    const leftovers = fs.readdirSync(path.dirname(target)).filter((f) => f.includes('.tmp'));
    assert.deepEqual(leftovers, [], '成功后同目录不应残留 .tmp 文件');
  } finally {
    cleanupDir(root);
  }
});

test('T06 [B03 错误路径] atomicWriteTextSync rename 持久失败不损坏旧文件且清理 .tmp', async () => {
  const atomic = await importRepoModule('server', 'utils', 'atomic-json.js');
  assert.equal(typeof atomic.atomicWriteTextSync, 'function', '应导出 atomicWriteTextSync');

  const root = makeTempDir('r394-b03-err-');
  try {
    const target = path.join(root, 'state.txt');
    fs.writeFileSync(target, 'ORIGINAL-SAFE-CONTENT', 'utf8');

    assert.throws(
      () => {
        atomic.atomicWriteTextSync(target, 'NEW-CORRUPTING-CONTENT', {
          platform: 'linux',
          renameImpl() {
            const err = new Error('access denied');
            err.code = 'EACCES';
            throw err;
          },
        });
      },
      (err) => err instanceof Error && err.code === 'EACCES',
    );

    assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL-SAFE-CONTENT', '失败后原文件内容必须保持完好');
    const leftovers = fs.readdirSync(root).filter((f) => f.includes('.tmp'));
    assert.deepEqual(leftovers, [], '失败后同目录不应残留本次 .tmp 文件');
  } finally {
    cleanupDir(root);
  }
});

test('T07 [B03 回滚] activateStagedRuntime 写 current.json 失败时从 backupDir 完整回滚', async () => {
  const downloader = await importRepoModule('server', 'services', 'managed-browser-downloader.js');
  assert.equal(typeof downloader.activateStagedRuntime, 'function', '应导出 activateStagedRuntime');

  const root = makeTempDir('r394-b03-rollback-');
  try {
    const currentDir = path.join(root, 'current');
    const stageDir = path.join(root, 'stage');
    const backupDir = path.join(root, 'backup');
    const metaPath = path.join(root, 'current.json');

    fs.mkdirSync(currentDir, { recursive: true });
    fs.mkdirSync(stageDir, { recursive: true });
    fs.writeFileSync(path.join(currentDir, 'version.txt'), 'old-v1', 'utf8');
    fs.writeFileSync(path.join(stageDir, 'version.txt'), 'new-v2', 'utf8');

    assert.throws(
      () => {
        downloader.activateStagedRuntime({
          currentDir,
          stageDir,
          backupDir,
          metaPath,
          metaPayload: { version: 'new-v2' },
          writeMetaSync() {
            const err = new Error('no space left on device');
            err.code = 'ENOSPC';
            throw err;
          },
        });
      },
      (err) => err instanceof Error && err.code === 'ENOSPC',
    );

    assert.equal(
      fs.readFileSync(path.join(currentDir, 'version.txt'), 'utf8'),
      'old-v1',
      '激活失败后 currentDir 应回滚为旧版内容',
    );
    const metaTmp = fs.readdirSync(root).filter((f) => f.includes('.tmp'));
    assert.deepEqual(metaTmp, [], '回滚后不应残留 .tmp 元数据文件');

    // 首次安装场景：currentDir 初始不存在，写元数据失败后清理半成品 currentDir
    const firstRoot = makeTempDir('r394-b03-first-');
    try {
      const firstCurrent = path.join(firstRoot, 'current');
      const firstStage = path.join(firstRoot, 'stage');
      const firstBackup = path.join(firstRoot, 'backup');
      const firstMeta = path.join(firstRoot, 'current.json');
      fs.mkdirSync(firstStage, { recursive: true });
      fs.writeFileSync(path.join(firstStage, 'version.txt'), 'init-v1', 'utf8');

      assert.throws(
        () => {
          downloader.activateStagedRuntime({
            currentDir: firstCurrent,
            stageDir: firstStage,
            backupDir: firstBackup,
            metaPath: firstMeta,
            metaPayload: { version: 'init-v1' },
            writeMetaSync() {
              const err = new Error('no space left on device');
              err.code = 'ENOSPC';
              throw err;
            },
          });
        },
        (err) => err instanceof Error && err.code === 'ENOSPC',
      );
      assert.equal(fs.existsSync(firstCurrent), false, '首次安装写元数据失败时应清理半成品 currentDir');
    } finally {
      cleanupDir(firstRoot);
    }
  } finally {
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// B04: Windows 保留设备名统一拦截 (server/utils/win-reserved.js 及公开入口)
// ---------------------------------------------------------------------------

test('T08 [B04 反向+边界] win-reserved 拦截标准保留名与上标数字变体并放行合法名', async () => {
  const winReserved = await importRepoModule('server', 'utils', 'win-reserved.js');
  assert.equal(typeof winReserved.isWindowsReservedDeviceStem, 'function', '应导出 isWindowsReservedDeviceStem');
  assert.equal(typeof winReserved.isWindowsReservedPathSegment, 'function', '应导出 isWindowsReservedPathSegment');

  const blockedStems = ['CON', 'PRN', 'AUX', 'NUL', 'COM0', 'COM9', 'LPT0', 'LPT9', 'COM¹', 'COM²', 'COM³', 'LPT¹', 'lpt²', 'lpt³', 'CONIN$', 'CONOUT$'];
  for (const stem of blockedStems) {
    assert.equal(winReserved.isWindowsReservedDeviceStem(stem), true, `stem=${stem} 应判为保留设备名`);
  }

  const blockedSegments = [
    'COM¹.png',
    'lpt².txt',
    'LPT³',
    'NUL.md',
    'aux.json',
    'CON.txt',
    'CONIN$',
    'CON .txt',
    'COM¹ :stream',
  ];
  for (const seg of blockedSegments) {
    assert.equal(winReserved.isWindowsReservedPathSegment(seg), true, `segment=${seg} 应判为保留非法名`);
  }

  const allowed = ['COM10.txt', 'CONSOLE.js', 'PRINTER.png', 'LPT_helper.md', '中文 文件.png'];
  for (const name of allowed) {
    assert.equal(winReserved.isWindowsReservedPathSegment(name), false, `合法名称 ${name} 应放行`);
  }
});

test('T09 [B04 兼容] 既有 6 个公开校验入口统一拦截上标保留名并放行合法普通名', async () => {
  const [chatLinks, worktreePrefs, artifactStore, downloader, artifactId, skillZip] = await Promise.all([
    importRepoModule('client', 'src', 'utils', 'chatLinks.js'),
    importRepoModule('client', 'src', 'utils', 'worktreePrefs.js'),
    importRepoModule('server', 'services', 'artifact-store.js'),
    importRepoModule('server', 'services', 'managed-browser-downloader.js'),
    importRepoModule('server', 'utils', 'artifact-id.js'),
    importRepoModule('server', 'utils', 'skill-zip.js'),
  ]);

  const badNames = ['COM¹.png', 'lpt².txt', 'LPT³', 'NUL.md'];
  const goodNames = ['COM10.png', 'CONSOLE.ts', 'PRINTER.md'];

  // boolean 返回类入口
  for (const bad of badNames) {
    assert.equal(chatLinks.isWindowsReservedSegmentName(bad), true, `isWindowsReservedSegmentName(${bad})`);
    assert.equal(artifactId.hasWindowsReservedOrAds(bad), true, `hasWindowsReservedOrAds(${bad})`);
    assert.equal(skillZip.isWindowsReservedName(bad), true, `isWindowsReservedName(${bad})`);
  }
  for (const good of goodNames) {
    assert.equal(chatLinks.isWindowsReservedSegmentName(good), false, `isWindowsReservedSegmentName(${good})`);
    assert.equal(artifactId.hasWindowsReservedOrAds(good), false, `hasWindowsReservedOrAds(${good})`);
    assert.equal(skillZip.isWindowsReservedName(good), false, `isWindowsReservedName(${good})`);
  }

  // 非 boolean 校验类入口（抛错或返回无效/null）
  for (const bad of badNames) {
    assertRejectedByValidator(chatLinks.validateDecodedLocalPath, `/tmp/${bad}`, 'validateDecodedLocalPath');
    assertRejectedByValidator(artifactStore.validateMediaFileName, bad, 'validateMediaFileName');
    assertRejectedByValidator(downloader.validateZipEntryName, bad, 'validateZipEntryName');
    assertRejectedByValidator(skillZip.validateEntryPath, `dir/${bad}`, 'validateEntryPath');
  }

  // worktreePrefs.validateWorktreePrefix 仅接受 [A-Za-z0-9._-] 字符集，重点测 ASCII 保留名拦截与合法前缀放行
  for (const badPrefix of ['COM1', 'LPT9', 'NUL.foo']) {
    assertRejectedByValidator(worktreePrefs.validateWorktreePrefix, badPrefix, 'validateWorktreePrefix');
  }
  for (const goodPrefix of ['COM10', 'CONSOLE', 'feature-1']) {
    const res = worktreePrefs.validateWorktreePrefix(goodPrefix);
    const rejected =
      res === null ||
      res === false ||
      (res && typeof res === 'object' && (res.valid === false || res.ok === false || Boolean(res.error)));
    assert.equal(rejected, false, `validateWorktreePrefix(${goodPrefix}) 应放行，实际返回: ${JSON.stringify(res)}`);
  }
});

// ---------------------------------------------------------------------------
// B05: 更新日志跨平台哈希与语义化版本排序 (scripts/gen-release-notes.mjs)
// ---------------------------------------------------------------------------

test('T10 [B05 正常+边界] compareVersions 严格降序排列 SemVer 与多位数预发布标签', async () => {
  const mod = await importRepoModule('scripts', 'gen-release-notes.mjs');
  assert.equal(typeof mod.compareVersions, 'function', '应导出 compareVersions');

  const input = ['0.2.520-rc.2', '0.2.520', '0.2.520-rc.10', '0.2.520-beta.1', '0.2.519'];
  const sorted = [...input].sort(mod.compareVersions);
  assert.deepEqual(sorted, ['0.2.520', '0.2.520-rc.10', '0.2.520-rc.2', '0.2.520-beta.1', '0.2.519']);

  assert.equal(mod.compareVersions('v0.2.520', '0.2.520'), 0, '可选 v 前缀应等价');
  assert.equal(mod.compareVersions('0.2.520+b1', '0.2.520+b2'), 0, '+build 元数据不影响排序应返回 0');
  assert.equal(mod.compareVersions('0.2.520+20261231', '0.2.520'), 0, '带 +build 元数据应与无元数据等价');
  assert.ok(mod.compareVersions('0.2.520', '0.2.520-rc.1') < 0, '正式版应新于预发布版');
  assert.ok(mod.compareVersions('0.2.520-rc.10', '0.2.520-rc.2') < 0, '预发布数值段应按数值比较');
  assert.ok(mod.compareVersions('0.2.520-rc.1', '0.2.520-beta.9') < 0, 'rc 应新于 beta');
  assert.ok(mod.compareVersions('0.2.520-rc.2', '0.2.520-rc.10') > 0, '反对称性检查');
});

test('T11 [B05 幂等+跨平台] generate 对 LF 与 CRLF 产出相同 sha256 且二次运行 skipped: true', async () => {
  const mod = await importRepoModule('scripts', 'gen-release-notes.mjs');
  assert.equal(typeof mod.generate, 'function', '应导出 generate');

  const root = makeTempDir('r394-b05-');
  try {
    const lfText = '# Changelog\n\n## v0.2.520\n- Fixed bug A\n- Added feature B\n';
    const crlfText = lfText.replace(/\n/g, '\r\n');

    const lfFile = path.join(root, 'CHANGELOG-lf.md');
    const crlfFile = path.join(root, 'CHANGELOG-crlf.md');
    const outLf = path.join(root, 'out-lf');
    const outCrlf = path.join(root, 'out-crlf');
    fs.writeFileSync(lfFile, lfText, 'utf8');
    fs.writeFileSync(crlfFile, crlfText, 'utf8');

    await mod.generate({ changelogPath: lfFile, outDir: outLf, force: true });
    await mod.generate({ changelogPath: crlfFile, outDir: outCrlf, force: true });

    const hashLf = JSON.parse(fs.readFileSync(path.join(outLf, '_source-hash.json'), 'utf8')).hash;
    const hashCrlf = JSON.parse(fs.readFileSync(path.join(outCrlf, '_source-hash.json'), 'utf8')).hash;
    assert.ok(typeof hashLf === 'string' && hashLf.length === 64, 'hash 应为 64 位十六进制 SHA-256 字符串');
    assert.equal(hashLf, hashCrlf, 'LF 与 CRLF 的归一化 hash 必须完全一致');

    const secondRun = await mod.generate({ changelogPath: crlfFile, outDir: outLf, force: false });
    assert.equal(secondRun?.skipped, true, '相同内容（仅换行符不同）二次生成应命中缓存 skipped: true');
  } finally {
    cleanupDir(root);
  }
});

// ---------------------------------------------------------------------------
// B06: 随包运行时跨平台离线校验 (scripts/prepare-bundled-runtime.mjs)
// ---------------------------------------------------------------------------

function createSyntheticDarwinArm64Bundle(outDir) {
  const binDir = path.join(outDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  // 最小 Mach-O 64-bit little-endian ARM64 header (magic 0xfeedfacf, cputype 0x0100000c)
  const macho = Buffer.alloc(64);
  macho.writeUInt32LE(0xfeedfacf, 0);
  macho.writeUInt32LE(0x0100000c, 4);
  const nodePath = path.join(binDir, 'node');
  fs.writeFileSync(nodePath, macho, { mode: 0o755 });

  const manifest = {
    schemaVersion: 1,
    target: 'darwin-arm64',
    generatedAt: '2026-12-31T00:00:00.000Z',
    signatureMode: 'adhoc',
    files: [
      {
        path: 'bin/node',
        size: macho.length,
        sha256: sha256Hex(macho),
        executable: true,
      },
    ],
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { nodePath };
}

test('T12 [B06 正常主路径] prepare-bundled-runtime --verify-only 在当前宿主验签合法 darwin-arm64 包退出 0', () => {
  const scriptPath = repoPath('scripts', 'prepare-bundled-runtime.mjs');
  const outDir = makeTempDir('r394-b06-ok-');
  try {
    createSyntheticDarwinArm64Bundle(outDir);
    const res = spawnSync(process.execPath, [scriptPath, '--verify-only', '--out-dir', outDir], {
      encoding: 'utf8',
    });
    assert.equal(
      res.status,
      0,
      `合法 darwin-arm64 目录在 ${process.platform} 离线验包应退出 0；stderr=${res.stderr}`,
    );
  } finally {
    cleanupDir(outDir);
  }
});

test('T13 [B06 错误路径] prepare-bundled-runtime --verify-only 篡改文件/目标不一致/不支持打包均非 0 退出', () => {
  const scriptPath = repoPath('scripts', 'prepare-bundled-runtime.mjs');
  const outDir = makeTempDir('r394-b06-err-');
  try {
    const { nodePath } = createSyntheticDarwinArm64Bundle(outDir);

    // 1. 显式 --platform 与 manifest.target 不一致
    const mismatchRes = spawnSync(
      process.execPath,
      [scriptPath, '--verify-only', '--out-dir', outDir, '--platform', 'win32', '--arch', 'x64'],
      { encoding: 'utf8' },
    );
    assert.notEqual(mismatchRes.status, 0, '平台与 manifest.target 不一致时必须非 0 退出');
    assert.ok((mismatchRes.stderr || mismatchRes.stdout).trim().length > 0, '应输出失败原因');

    // 2. 篡改受管文件字节
    const buf = fs.readFileSync(nodePath);
    buf[buf.length - 1] ^= 0xff;
    fs.writeFileSync(nodePath, buf);
    const tamperRes = spawnSync(process.execPath, [scriptPath, '--verify-only', '--out-dir', outDir], {
      encoding: 'utf8',
    });
    assert.notEqual(tamperRes.status, 0, '受管文件哈希被篡改时必须非 0 退出');

    // 3. 非 --verify-only 打包模式拒绝 linux
    const buildLinuxRes = spawnSync(
      process.execPath,
      [scriptPath, '--out-dir', outDir, '--platform', 'linux'],
      { encoding: 'utf8' },
    );
    assert.notEqual(buildLinuxRes.status, 0, '非 verify-only 模式不支持 linux 应非 0 退出');
  } finally {
    cleanupDir(outDir);
  }
});

// ---------------------------------------------------------------------------
// B07: HTTP Brotli/Gzip 压缩中间件 (server/utils/http-compression.js)
// ---------------------------------------------------------------------------

test('T14 [B07 正常主路径] createHttpCompressionMiddleware 对大 JSON 按协商执行 Brotli 与 Gzip 压缩', async () => {
  const mod = await importRepoModule('server', 'utils', 'http-compression.js');
  assert.equal(typeof mod.createHttpCompressionMiddleware, 'function', '应导出 createHttpCompressionMiddleware');

  const mw = mod.createHttpCompressionMiddleware({ thresholdBytes: 1024 });
  const payload = JSON.stringify({
    items: Array.from({ length: 80 }, (_, i) => ({ id: i, text: 'repeatable-tunnel-accel-payload-' + i })),
  });
  const payloadBuf = Buffer.from(payload, 'utf8');
  assert.ok(payloadBuf.length >= 1024);

  const server = http.createServer((req, res) => {
    mw(req, res, () => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', String(payloadBuf.length));
      res.end(payloadBuf);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();

    const brRes = await httpRequest({ port, path: '/big.json', headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(brRes.statusCode, 200);
    assert.equal(brRes.headers['content-encoding'], 'br');
    assert.equal(brRes.headers['content-length'], undefined, '启用压缩时应移除原未压缩 Content-Length');
    assert.match(String(brRes.headers.vary || ''), /accept-encoding/i);
    assert.deepEqual(zlib.brotliDecompressSync(brRes.body), payloadBuf);
    assert.ok(brRes.body.length < payloadBuf.length * 0.5, 'Brotli 压缩后体积应小于原文 50%');

    const gzRes = await httpRequest({ port, path: '/big.json', headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(gzRes.statusCode, 200);
    assert.equal(gzRes.headers['content-encoding'], 'gzip');
    assert.equal(gzRes.headers['content-length'], undefined, 'Gzip 压缩时应移除原未压缩 Content-Length');
    assert.deepEqual(zlib.gunzipSync(gzRes.body), payloadBuf);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('T15 [B07 反向用例] createHttpCompressionMiddleware 不压缩 SSE 流/小响应/二进制字体/identity/Set-Cookie/q=0', async () => {
  const mod = await importRepoModule('server', 'utils', 'http-compression.js');
  assert.equal(typeof mod.createHttpCompressionMiddleware, 'function', '应导出 createHttpCompressionMiddleware');

  const mw = mod.createHttpCompressionMiddleware({ thresholdBytes: 1024 });
  const fontBuf = Buffer.alloc(2048, 0x77);
  const server = http.createServer((req, res) => {
    mw(req, res, () => {
      if (req.url === '/sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.write('data: first-chunk\n\n');
        setTimeout(() => res.end('data: second-chunk\n\n'), 120);
        return;
      }
      if (req.url === '/small') {
        res.setHeader('Content-Type', 'application/json');
        res.end('{"ok":true}');
        return;
      }
      if (req.url === '/font') {
        res.setHeader('Content-Type', 'font/woff2');
        res.end(fontBuf);
        return;
      }
      if (req.url === '/cookie') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Set-Cookie', 'sid=r394; HttpOnly');
        res.end(JSON.stringify({ pad: 'c'.repeat(2000) }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ pad: 'x'.repeat(2000) }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();

    // SSE：无 Content-Encoding 且首块即时送达
    const sseFirstChunk = await new Promise((resolve, reject) => {
      const start = Date.now();
      const req = http.request(
        { host: '127.0.0.1', port, path: '/sse', headers: { 'Accept-Encoding': 'br, gzip' } },
        (res) => {
          res.once('data', (chunk) => {
            const elapsed = Date.now() - start;
            res.resume();
            resolve({ encoding: res.headers['content-encoding'], text: chunk.toString('utf8'), elapsed });
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(sseFirstChunk.encoding, undefined, 'SSE 流不得设置 Content-Encoding');
    assert.match(sseFirstChunk.text, /first-chunk/);
    assert.ok(sseFirstChunk.elapsed < 100, `SSE 首块应即时到达而非缓冲到流结束，实际 ${sseFirstChunk.elapsed}ms`);

    const smallRes = await httpRequest({ port, path: '/small', headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(smallRes.headers['content-encoding'], undefined, '< 1024B 小响应不应压缩');

    const fontRes = await httpRequest({ port, path: '/font', headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(fontRes.headers['content-encoding'], undefined, 'font/woff2 二进制不应压缩');
    assert.deepEqual(fontRes.body, fontBuf);

    const idRes = await httpRequest({ port, path: '/big', headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(idRes.headers['content-encoding'], undefined, 'Accept-Encoding: identity 不应压缩');

    const cookieRes = await httpRequest({ port, path: '/cookie', headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(cookieRes.headers['content-encoding'], undefined, '带 Set-Cookie 的响应不应压缩');

    const q0Res = await httpRequest({ port, path: '/big', headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0' } });
    assert.equal(q0Res.headers['content-encoding'], undefined, 'Accept-Encoding: br;q=0, gzip;q=0 不应压缩');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('T15b [B07 背压回归] 真实 HTTP 流式 300KB+ 分块响应 br/gzip 背压均完整送达且不挂死', { timeout: 20000 }, async () => {
  const mod = await importRepoModule('server', 'utils', 'http-compression.js');
  assert.equal(typeof mod.createHttpCompressionMiddleware, 'function', '应导出 createHttpCompressionMiddleware');

  const mw = mod.createHttpCompressionMiddleware({ thresholdBytes: 1024 });
  const payload = Buffer.from(
    Array.from({ length: 6000 }, (_, i) => crypto.createHash('sha256').update(`r394-backpressure-${i}`).digest('hex')).join('\n') + '\n',
    'utf8',
  );
  assert.ok(payload.length > 300 * 1024, `测试载荷应大于 300KB，实际 ${payload.length}`);

  const server = http.createServer((req, res) => {
    mw(req, res, () => {
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      let offset = 0;
      const pump = () => {
        while (offset < payload.length) {
          const chunk = payload.subarray(offset, Math.min(offset + 16384, payload.length));
          offset += chunk.length;
          // 模拟 fs.ReadStream.pipe：res.write 返回 false 时等待 res 的 drain 再续写
          if (!res.write(chunk)) { res.once('drain', pump); return; }
        }
        res.end();
      };
      pump();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const fetchStream = (acceptEncoding, { slowStartMs = 0 } = {}) => new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (fn, value) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); fn(value); };
      const req = http.request({ host: '127.0.0.1', port, path: '/stream.js', headers: { 'Accept-Encoding': acceptEncoding } }, (res) => {
        const chunks = [];
        if (slowStartMs > 0) {
          res.pause();
          setTimeout(() => res.resume(), slowStartMs);
        }
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => finish(resolve, { statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', (err) => finish(reject, err));
      });
      timer = setTimeout(() => { req.destroy(); finish(reject, new Error(`Accept-Encoding=${acceptEncoding} 超过 8s 未完成（压缩背压挂死）`)); }, 8000);
      req.on('error', (err) => finish(reject, err));
      req.end();
    });

    const brRes = await fetchStream('br');
    assert.equal(brRes.statusCode, 200);
    assert.equal(brRes.headers['content-encoding'], 'br');
    assert.match(String(brRes.headers.vary || ''), /accept-encoding/i);
    assert.match(String(brRes.headers['cache-control'] || ''), /immutable/i);
    assert.ok(brRes.body.length < payload.length, 'Brotli 响应体应小于明文');
    assert.deepEqual(zlib.brotliDecompressSync(brRes.body), payload, 'Brotli 流式分块解压后应与原文逐字节一致');

    // 慢读客户端让真实 Socket 产生背压（rawWrite 返回 false），验证 drain 桥接不会丢失唤醒或提前唤醒
    const gzRes = await fetchStream('gzip', { slowStartMs: 80 });
    assert.equal(gzRes.statusCode, 200);
    assert.equal(gzRes.headers['content-encoding'], 'gzip');
    assert.ok(gzRes.body.length < payload.length, 'Gzip 响应体应小于明文');
    assert.deepEqual(zlib.gunzipSync(gzRes.body), payload, 'Gzip 流式分块（含 Socket 背压）解压后应与原文逐字节一致');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('T15c [B07 首波背压] 首块写入即触发 startCompression 首波 zlib 背压时 res.write 返回 false 且后续写入完整送达', { timeout: 15000 }, async () => {
  const mod = await importRepoModule('server', 'utils', 'http-compression.js');
  assert.equal(typeof mod.createHttpCompressionMiddleware, 'function', '应导出 createHttpCompressionMiddleware');

  const mw = mod.createHttpCompressionMiddleware({ thresholdBytes: 1024 });
  const payload = Buffer.from(
    Array.from({ length: 6000 }, (_, i) => crypto.createHash('sha256').update(`r394-firstwave-${i}`).digest('hex')).join('\n') + '\n',
    'utf8',
  );
  assert.ok(payload.length > 300 * 1024, `测试载荷应大于 300KB，实际 ${payload.length}`);
  let firstWriteReturn = null;

  const server = http.createServer((req, res) => {
    mw(req, res, () => {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      let offset = 0;
      const pump = () => {
        while (offset < payload.length) {
          const step = offset === 0 ? 65536 : 16384;
          const chunk = payload.subarray(offset, Math.min(offset + step, payload.length));
          offset += chunk.length;
          const ret = res.write(chunk);
          if (firstWriteReturn === null) firstWriteReturn = ret;
          if (!ret) { res.once('drain', pump); return; }
        }
        res.end();
      };
      pump();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const fetchOnce = (ae) => new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; req.destroy(); reject(new Error(`${ae} 超过 8s 未完成`)); } }, 8000);
      const req = http.request({ host: '127.0.0.1', port, path: '/first-wave.js', headers: { 'Accept-Encoding': ae } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { if (settled) return; settled = true; clearTimeout(timer); resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }); });
        res.on('error', (e) => { if (settled) return; settled = true; clearTimeout(timer); reject(e); });
      });
      req.on('error', (e) => { if (settled) return; settled = true; clearTimeout(timer); reject(e); });
      req.end();
    });

    for (const [ae, decompress] of [['br', zlib.brotliDecompressSync], ['gzip', zlib.gunzipSync]]) {
      firstWriteReturn = null;
      const res = await fetchOnce(ae);
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['content-encoding'], ae);
      assert.equal(firstWriteReturn, false, `${ae}: 首块 64KB 写入触发 zlib 背压时 res.write 应返回 false（透传 zlibStream.write 背压）`);
      assert.deepEqual(decompress(res.body), payload, `${ae}: 首波背压经 drain 桥接后解压应与原文逐字节一致`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------------------
// B08: cloudflared HTTP/2 参数与跨平台静态资源缓存头
// ---------------------------------------------------------------------------

test('T16 [B08 正常+反向] buildCloudflaredTunnelArgs 双模式强制 http2 且 named 模式不含密钥', async () => {
  const mod = await importRepoModule('server', 'services', 'cloudflared-tunnel.js');
  assert.equal(typeof mod.buildCloudflaredTunnelArgs, 'function', '应导出 buildCloudflaredTunnelArgs');

  const quickArgs = mod.buildCloudflaredTunnelArgs({
    mode: 'quick',
    localOriginUrl: 'http://127.0.0.1:6677',
  });
  assert.ok(Array.isArray(quickArgs));
  assert.ok(quickArgs.includes('tunnel'));
  assert.equal(quickArgs[quickArgs.indexOf('--protocol') + 1], 'http2');
  assert.ok(quickArgs.includes('--no-autoupdate'));
  assert.equal(quickArgs[quickArgs.indexOf('--url') + 1], 'http://127.0.0.1:6677');

  const secret = 'SUPER_SECRET_CF_TOKEN_12345';
  const namedArgs = mod.buildCloudflaredTunnelArgs({
    mode: 'named',
    localOriginUrl: 'http://127.0.0.1:6677',
    token: secret,
  });
  assert.ok(Array.isArray(namedArgs));
  assert.ok(namedArgs.includes('tunnel'));
  assert.equal(namedArgs[namedArgs.indexOf('--protocol') + 1], 'http2');
  assert.ok(namedArgs.includes('--no-autoupdate'));
  assert.ok(namedArgs.includes('run'));
  assert.equal(
    namedArgs.some((a) => String(a).includes(secret)),
    false,
    'named 模式 argv 中绝不能包含隧道密钥明文',
  );
});

test('T17 [B08 跨平台兼容] applyStaticAssetCacheHeaders 统一处理 POSIX / 与 Windows \\ 路径', async () => {
  const mod = await importRepoModule('server', 'utils', 'static-cache-headers.js');
  assert.equal(typeof mod.applyStaticAssetCacheHeaders, 'function', '应导出 applyStaticAssetCacheHeaders');

  const cases = [
    ['/app/dist/index.html', 'no-cache, no-store, must-revalidate'],
    ['C:\\用户\\项目 dist\\index.html', 'no-cache, no-store, must-revalidate'],
    ['/app/dist/assets/main-abc.js', 'public, max-age=31536000, immutable'],
    ['C:\\app\\dist\\assets\\main-abc.js', 'public, max-age=31536000, immutable'],
    ['/app/dist/fonts/inter.woff2', 'public, max-age=31536000, immutable'],
    ['C:\\app\\dist\\fonts\\inter.woff2', 'public, max-age=31536000, immutable'],
    ['/app/dist/icons/logo.png', 'public, max-age=86400'],
    ['C:\\app\\dist\\icons\\logo.png', 'public, max-age=86400'],
  ];

  for (const [filePath, expected] of cases) {
    const res = createFakeRes();
    mod.applyStaticAssetCacheHeaders(res, filePath);
    assert.equal(res.getHeader('cache-control'), expected, `路径 ${filePath} 缓存头不匹配`);
  }
});

// ---------------------------------------------------------------------------
// B09: 移动/远程首屏快速分页 (client/src/utils/historyPaging.js)
// ---------------------------------------------------------------------------

test('T18 [B09 正常+边界+回归] resolveSessionFetchLimit 移动首屏 40 且不回退、默认与 historyFetchLimit 一致', async () => {
  const paging = await importRepoModule('client', 'src', 'utils', 'historyPaging.js');
  assert.equal(paging.HISTORY_PAGE_SIZE, 120);
  assert.equal(paging.MOBILE_INITIAL_HISTORY_PAGE_SIZE, 40);
  assert.equal(typeof paging.resolveSessionFetchLimit, 'function', '应导出 resolveSessionFetchLimit');

  assert.equal(paging.resolveSessionFetchLimit(0, { compactInitial: true }), 40);
  assert.equal(paging.resolveSessionFetchLimit(undefined, { compactInitial: true }), 40);
  assert.equal(paging.resolveSessionFetchLimit(-5, { compactInitial: true }), 40);
  assert.equal(paging.resolveSessionFetchLimit(40, { compactInitial: true }), 40);
  assert.equal(paging.resolveSessionFetchLimit(80, { compactInitial: true }), 80);
  assert.equal(paging.resolveSessionFetchLimit(160, { compactInitial: true }), 160);
  assert.equal(paging.resolveSessionFetchLimit(2500, { compactInitial: true }), 2000);

  for (const loaded of [0, 40, 120, 160, 2000, 2500]) {
    assert.equal(
      paging.resolveSessionFetchLimit(loaded, { compactInitial: false }),
      paging.historyFetchLimit(loaded),
      `compactInitial=false 时 loaded=${loaded} 应与既有 historyFetchLimit 一致`,
    );
  }
});

// ---------------------------------------------------------------------------
// B10: 托管会话写入识别 & 多端同看免冲突横幅误报
// ---------------------------------------------------------------------------

test('T19 [B10 正常+跨平台+边界] gui-session-writes 识别托管写入并支持 POSIX/Windows/subagents 路径', async () => {
  const mod = await importRepoModule('server', 'utils', 'gui-session-writes.js');
  assert.equal(typeof mod.markGuiManagedSessionWrite, 'function');
  assert.equal(typeof mod.extractSessionIdFromJsonlPath, 'function');
  assert.equal(typeof mod.isGuiManagedSessionFileChange, 'function');
  assert.equal(typeof mod.clearGuiManagedSessionWritesForTest, 'function');

  mod.clearGuiManagedSessionWritesForTest();

  const posixPath = '/home/用户/.claude/projects/hash-1/sess-abc-123.jsonl';
  const winPath = 'C:\\Users\\Alice Smith\\.claude\\projects\\hash-1\\sess-abc-123.jsonl';
  const subagentWinPath = 'C:\\Users\\Alice\\.claude\\projects\\hash-1\\sess-abc-123\\subagents\\agent-1.jsonl';

  assert.equal(mod.extractSessionIdFromJsonlPath(posixPath), 'sess-abc-123');
  assert.equal(mod.extractSessionIdFromJsonlPath(winPath), 'sess-abc-123');
  assert.equal(mod.extractSessionIdFromJsonlPath(subagentWinPath), 'sess-abc-123');

  const t0 = 1_700_000_000_000;
  mod.markGuiManagedSessionWrite('sess-abc-123', t0);

  assert.equal(mod.isGuiManagedSessionFileChange(posixPath, { now: t0 + 1000, graceMs: 12_000 }), true);
  assert.equal(mod.isGuiManagedSessionFileChange(winPath, { now: t0 + 11_999, graceMs: 12_000 }), true);
  assert.equal(mod.isGuiManagedSessionFileChange(subagentWinPath, { now: t0 + 5000, graceMs: 12_000 }), true);

  // 超时且无运行回合 -> 判定为非托管
  assert.equal(
    mod.isGuiManagedSessionFileChange(posixPath, { now: t0 + 15_000, graceMs: 12_000, isTurnRunning: () => false }),
    false,
  );
  // 超时但回合运行中 -> 仍为托管
  assert.equal(
    mod.isGuiManagedSessionFileChange(posixPath, { now: t0 + 15_000, graceMs: 12_000, isTurnRunning: () => true }),
    true,
  );
  // 未登记的外部会话 -> false
  assert.equal(
    mod.isGuiManagedSessionFileChange('/home/u/.claude/projects/h/other-sid.jsonl', { now: t0 + 1000 }),
    false,
  );

  mod.clearGuiManagedSessionWritesForTest();
});

test('T20 [B10 反向+回归] shouldShowSessionConflictNotice 多端纯查看零弹窗且既有 sessionNotices 函数无回归', async () => {
  const notices = await importRepoModule('client', 'src', 'utils', 'sessionNotices.js');
  assert.equal(typeof notices.shouldShowSessionConflictNotice, 'function', '应导出 shouldShowSessionConflictNotice');
  assert.equal(typeof notices.detectProviderMismatch, 'function', '应保留 detectProviderMismatch');
  assert.equal(typeof notices.isExternalSessionWrite, 'function', '应保留 isExternalSessionWrite');

  // 无会话 / 草稿
  assert.deepEqual(notices.shouldShowSessionConflictNotice({ hasSession: false, peerCount: 2 }), {
    show: false,
    reason: null,
  });
  assert.deepEqual(notices.shouldShowSessionConflictNotice({ hasSession: true, isDraft: true, peerCount: 2 }), {
    show: false,
    reason: null,
  });

  // 多设备纯查看 -> 不显示冲突横幅
  assert.deepEqual(
    notices.shouldShowSessionConflictNotice({
      hasSession: true,
      peerCount: 2,
      peerConflictDismissed: false,
      externalWriteDetected: false,
      hasLocalComposerDraft: false,
      hasQueuedMessages: false,
    }),
    { show: false, reason: null },
  );

  // 多设备且本地输入草稿 / 排队消息 -> peer_composing
  assert.deepEqual(
    notices.shouldShowSessionConflictNotice({
      hasSession: true,
      peerCount: 2,
      peerConflictDismissed: false,
      hasLocalComposerDraft: true,
    }),
    { show: true, reason: 'peer_composing' },
  );
  assert.deepEqual(
    notices.shouldShowSessionConflictNotice({
      hasSession: true,
      peerCount: 2,
      peerConflictDismissed: false,
      hasQueuedMessages: true,
    }),
    { show: true, reason: 'peer_composing' },
  );

  // 真实外部写入（单端 / 多端）
  assert.deepEqual(
    notices.shouldShowSessionConflictNotice({
      hasSession: true,
      peerCount: 2,
      externalWriteDetected: true,
    }),
    { show: true, reason: 'peer_and_external_write' },
  );
  assert.deepEqual(
    notices.shouldShowSessionConflictNotice({
      hasSession: true,
      peerCount: 1,
      externalWriteDetected: true,
    }),
    { show: true, reason: 'external_write' },
  );

  // 既有回归断言
  assert.equal(
    notices.isExternalSessionWrite({
      isStreaming: false,
      lastSelfWriteAt: 0,
      now: 20_000,
      prevCount: 2,
      nextCount: 4,
      prevLastId: 'm2',
      nextLastId: 'm4',
    }),
    true,
  );
  assert.equal(
    notices.isExternalSessionWrite({
      isStreaming: true,
      lastSelfWriteAt: 0,
      now: 20_000,
      prevCount: 2,
      nextCount: 4,
      prevLastId: 'm2',
      nextLastId: 'm4',
    }),
    false,
  );
});

// ---------------------------------------------------------------------------
// 相邻回归用例（T21–T22，修改前后均应保持通过）
// ---------------------------------------------------------------------------

test('T21 [回归] 既有异步 atomicWriteJson 与 historyFetchLimit 行为保持不变', async () => {
  const [atomic, paging] = await Promise.all([
    importRepoModule('server', 'utils', 'atomic-json.js'),
    importRepoModule('client', 'src', 'utils', 'historyPaging.js'),
  ]);

  assert.equal(typeof atomic.atomicWriteJson, 'function', '应保留异步 atomicWriteJson');
  const root = makeTempDir('r394-reg-atomic-');
  try {
    const target = path.join(root, 'nested', 'reg.json');
    await atomic.atomicWriteJson(target, { ok: true, n: 7 });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true, n: 7 });
  } finally {
    cleanupDir(root);
  }

  assert.equal(paging.historyFetchLimit(0), 120);
  assert.equal(paging.historyFetchLimit(240), 240);
  assert.equal(paging.historyFetchLimit(2500), 2000);
});

test('T22 [回归] 既有 sessionNotices detectProviderMismatch 与 isExternalSessionWrite 行为保持不变', async () => {
  const notices = await importRepoModule('client', 'src', 'utils', 'sessionNotices.js');
  assert.equal(typeof notices.detectProviderMismatch, 'function', '应保留 detectProviderMismatch');
  assert.equal(typeof notices.isExternalSessionWrite, 'function', '应保留 isExternalSessionWrite');

  // detectProviderMismatch: provider_switched 与 dismissedFp 抑制
  const mismatch = notices.detectProviderMismatch({
    hasHistory: true,
    currentProvider: { providerFp: 'fp-new', label: 'OpenRouter' },
    recordedSessionProvider: { fp: 'fp-old', label: 'Anthropic' },
    dismissedFp: null,
  });
  assert.equal(mismatch.mismatch, true, '切换 Provider 后应检测到不匹配');
  assert.equal(mismatch.reason, 'provider_switched');

  const suppressed = notices.detectProviderMismatch({
    hasHistory: true,
    currentProvider: { providerFp: 'fp-new', label: 'OpenRouter' },
    recordedSessionProvider: { fp: 'fp-old', label: 'Anthropic' },
    dismissedFp: 'fp-new',
  });
  assert.equal(suppressed.mismatch, false, '命中 dismissedFp 时应抑制提醒');

  // isExternalSessionWrite: 流式中 false、无基线 prevCount: 0 -> false、外部新增 true
  assert.equal(
    notices.isExternalSessionWrite({
      isStreaming: true,
      lastSelfWriteAt: 0,
      now: 20_000,
      prevCount: 2,
      nextCount: 4,
      prevLastId: 'm2',
      nextLastId: 'm4',
    }),
    false,
  );
  assert.equal(
    notices.isExternalSessionWrite({
      isStreaming: false,
      lastSelfWriteAt: 0,
      now: 20_000,
      prevCount: 0,
      nextCount: 2,
      prevLastId: null,
      nextLastId: 'm2',
    }),
    false,
  );
  assert.equal(
    notices.isExternalSessionWrite({
      isStreaming: false,
      lastSelfWriteAt: 0,
      now: 20_000,
      prevCount: 2,
      nextCount: 4,
      prevLastId: 'm2',
      nextLastId: 'm4',
    }),
    true,
  );
});
