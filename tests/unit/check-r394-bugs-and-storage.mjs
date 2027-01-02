#!/usr/bin/env node
// r394 白盒单测：覆盖 BUG-A..BUG-G 与 B3 关键边界（零第三方依赖，纯 Node 运行）。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  extractWindowsDeviceStem,
  isWindowsReservedDeviceStem,
  isWindowsReservedPathSegment,
} from '../../server/utils/win-reserved.js';
import { isSessionIdShape, SESSION_ID_SHAPE } from '../../server/utils/session-id-shape.js';
import { atomicWriteJsonSync, atomicWriteTextSync } from '../../server/utils/atomic-json.js';
import { activateStagedRuntime } from '../../server/services/managed-browser-downloader.js';
import {
  saveSessionArtifactMedia,
  runLazyExpiredMediaCleanup,
  resolveSessionArtifactDir,
} from '../../server/services/artifact-store.js';
import { compareVersions, generate } from '../../scripts/gen-release-notes.mjs';
import { integrateExtractedTool } from '../../scripts/prepare-bundled-runtime.mjs';

const require = createRequire(import.meta.url);
const {
  moveFileWithExdevFallback,
  restoreLocalFiles,
  withStashedLocalFiles,
} = require('../../scripts/public-build.cjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function withTmp(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTmpAsync(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`✓ ${name}`);
}

// 1. BUG-D: win-reserved.js
assert.equal(extractWindowsDeviceStem('COM¹ :stream'), 'COM¹');
assert.equal(extractWindowsDeviceStem('CON .txt'), 'CON');
assert.equal(extractWindowsDeviceStem('NUL. .'), 'NUL');
assert.equal(isWindowsReservedDeviceStem('COM¹'), true);
assert.equal(isWindowsReservedDeviceStem('CONIN$'), true);
assert.equal(isWindowsReservedDeviceStem('CONIN$', { includeConsoleHandles: false }), false);
assert.equal(isWindowsReservedPathSegment('lpt².txt'), true);
assert.equal(isWindowsReservedPathSegment('COM10.txt'), false);
assert.equal(isWindowsReservedPathSegment('CONSOLE.js'), false);
assert.equal(isWindowsReservedPathSegment('PRINTER.png'), false);
ok('win-reserved: four-step extraction, superscript digits, console handles');

// 2. BUG-B: session-id-shape.js + artifact-store partial cleanup
assert.equal(SESSION_ID_SHAPE.test('11111111-2222-4333-8444-555555555555'), true);
assert.equal(isSessionIdShape('11111111-2222-4333-8444-555555555555'), true);
assert.equal(isSessionIdShape('../evil'), false);
ok('session-id-shape: pure zero-dep validation');

await withTmpAsync('r394-wb-b2-', async (tmp) => {
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const projHash = 'proj-r394-wb';
  const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ).toString('base64');

  const rA = await saveSessionArtifactMedia(projHash, sid, {
    fileName: 'alpha.png', mimeType: 'image/png', contentBase64: png1x1,
  }, { home });
  const rB = await saveSessionArtifactMedia(projHash, sid, {
    fileName: 'beta.png', mimeType: 'image/png', contentBase64: png1x1,
  }, { home });

  const sessDir = resolveSessionArtifactDir(projHash, sid, { home });
  const oldMs = Date.now() - 35 * 24 * 60 * 60 * 1000;
  const oldDate = new Date(oldMs);
  for (const name of fs.readdirSync(sessDir)) {
    fs.utimesSync(path.join(sessDir, name), oldDate, oldDate);
  }
  const mPath = path.join(sessDir, 'manifest.json');
  const mDoc = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  mDoc.updatedAt = oldMs;
  fs.writeFileSync(mPath, JSON.stringify(mDoc));
  fs.utimesSync(mPath, oldDate, oldDate);

  const fileA = path.basename(rA.relativePath || rA.storedName || Object.keys(mDoc.files)[0]);
  const fileB = path.basename(rB.relativePath || rB.storedName || Object.keys(mDoc.files)[1]);

  await runLazyExpiredMediaCleanup({
    home,
    force: true,
    nowMs: Date.now(),
    fsOps: {
      unlinkFile: async (p) => {
        if (path.basename(p) === fileB) {
          const e = new Error('locked');
          e.code = 'EBUSY';
          throw e;
        }
        await fs.promises.unlink(p);
      },
    },
  });
  const after = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  assert.equal(Object.hasOwn(after.files, fileA), false, 'deleted fileA must be removed');
  assert.equal(Object.hasOwn(after.files, fileB), true, 'locked fileB must remain in manifest');
});
ok('artifact-store: partial cleanup preserves surviving manifest entry');

// 3. BUG-C & B3: atomicWriteTextSync / atomicWriteJsonSync / activateStagedRuntime (first install)
withTmp('r394-wb-b3-', (tmp) => {
  const target = path.join(tmp, '中文 目录', 'cfg.json');
  atomicWriteJsonSync(target, { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true });

  let attempts = 0;
  atomicWriteTextSync(target, 'new-val', {
    platform: 'win32',
    retryDelayMs: 1,
    renameImpl: (s, d) => {
      attempts += 1;
      if (attempts < 2) {
        const e = new Error('busy');
        e.code = 'EPERM';
        throw e;
      }
      fs.renameSync(s, d);
    },
  });
  assert.equal(attempts, 2);
  assert.equal(fs.readFileSync(target, 'utf8'), 'new-val');

  // first-install rollback when meta write fails
  const currentDir = path.join(tmp, 'current');
  const stageDir = path.join(tmp, 'stage');
  const backupDir = path.join(tmp, '.old');
  fs.mkdirSync(stageDir);
  fs.writeFileSync(path.join(stageDir, 'bin'), 'data');
  assert.throws(() => activateStagedRuntime({
    currentDir,
    stageDir,
    backupDir,
    metaPath: path.join(tmp, 'current.json'),
    metaPayload: { version: '1' },
    writeMetaSync: () => { throw new Error('disk full'); },
  }), /disk full/);
  assert.equal(fs.existsSync(currentDir), false, 'half-installed currentDir must be removed');
});
ok('atomic-json + managed-browser-downloader: sync atomic write & first-install rollback');

// 4. BUG-A: public-build.cjs
await withTmpAsync('r394-wb-ba-', async (tmp) => {
  const stashRoot = path.join(tmp, 'stash');
  const origDir = path.join(tmp, 'orig');
  fs.mkdirSync(stashRoot, { recursive: true });
  fs.mkdirSync(origDir, { recursive: true });
  const s1 = path.join(stashRoot, 'a.local.js');
  const o1 = path.join(origDir, 'a.local.js');
  fs.writeFileSync(s1, 'secret-a');
  let errCaught = null;
  try {
    await withStashedLocalFiles({
      stashRoot,
      moved: [{ orig: o1, stash: s1 }],
      runTask: async () => 'done',
      fsImpl: {
        ...fs,
        renameSync: () => { throw new Error('boom'); },
      },
    });
  } catch (e) {
    errCaught = e;
  }
  assert.equal(errCaught?.code, 'LOCAL_RESTORE_FAILED');
  assert.equal(fs.existsSync(s1), true, 'stash file must remain when restore fails');

  // EXDEV fallback
  const exSrc = path.join(tmp, 'ex-src');
  const exDst = path.join(tmp, 'ex-dst');
  fs.writeFileSync(exSrc, 'exdev-payload');
  moveFileWithExdevFallback(exSrc, exDst, {
    ...fs,
    renameSync: () => {
      const e = new Error('cross device');
      e.code = 'EXDEV';
      throw e;
    },
  });
  assert.equal(fs.existsSync(exSrc), false);
  assert.equal(fs.readFileSync(exDst, 'utf8'), 'exdev-payload');
  restoreLocalFiles([{ orig: o1, stash: s1 }]);
  assert.equal(fs.readFileSync(o1, 'utf8'), 'secret-a');
});
ok('public-build: LOCAL_RESTORE_FAILED preserves stash & EXDEV fallback works');

// 5. BUG-E & BUG-F: gen-release-notes.mjs
assert.equal(compareVersions('0.2.520', '0.2.520-rc.1') < 0, true);
assert.equal(compareVersions('0.2.520-rc.10', '0.2.520-rc.2') < 0, true);
assert.equal(compareVersions('0.2.520+build.1', '0.2.520+build.2'), 0);
assert.equal(compareVersions('custom-b', 'custom-a') < 0, true);

withTmp('r394-wb-be-', (tmp) => {
  const lf = path.join(tmp, 'lf.md');
  const crlf = path.join(tmp, 'crlf.md');
  const outLf = path.join(tmp, 'out-lf');
  const outCrlf = path.join(tmp, 'out-crlf');
  fs.writeFileSync(lf, '## 0.2.520\n### Fixed\n- item\n');
  fs.writeFileSync(crlf, '## 0.2.520\r\n### Fixed\r\n- item\r\n');
  generate({ changelogPath: lf, outDir: outLf, force: true });
  generate({ changelogPath: crlf, outDir: outCrlf, force: true });
  const hLf = JSON.parse(fs.readFileSync(path.join(outLf, '_source-hash.json'), 'utf8')).hash;
  const hCrlf = JSON.parse(fs.readFileSync(path.join(outCrlf, '_source-hash.json'), 'utf8')).hash;
  assert.equal(hLf, hCrlf);
  assert.equal(generate({ changelogPath: crlf, outDir: outCrlf }).skipped, true);
});
ok('gen-release-notes: SemVer sorting & LF/CRLF hash normalization');

// 6. BUG-G: prepare-bundled-runtime.mjs --verify-only --smoke cross-OS message
withTmp('r394-wb-bg-', (tmp) => {
  const dir = path.join(tmp, 'rt');
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  // 测试桩用可执行的 #!/bin/sh 脚本（detectBinaryArch 识别为 script，macOS 同内核 --smoke 可真实运行；
  // 32 字节空壳 Mach-O 在本机 macOS 上 spawn 会 ENOEXEC，仅在 Linux 等跨 OS 跳过冒烟时才碰巧通过）
  const stub = Buffer.from('#!/bin/sh\necho v25.9.0\n');
  const nodePath = path.join(dir, 'bin', 'node');
  fs.writeFileSync(nodePath, stub, { mode: 0o755 });
  const sha = crypto.createHash('sha256').update(stub).digest('hex');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    target: 'darwin-arm64',
    generatedAt: '2026-12-31T00:00:00.000Z',
    signatureMode: 'none',
    files: [{ path: 'bin/node', size: stub.length, sha256: sha, executable: true }],
  }));
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--smoke', '--out-dir', dir],
    { encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  if (process.platform !== 'darwin') {
    assert.match(res.stdout, /跳过/);
  }
  const rogueDir = path.join(dir, 'fake-node_modules');
  fs.mkdirSync(rogueDir, { recursive: true });
  fs.writeFileSync(path.join(rogueDir, 'npm-rogue.txt'), 'rogue');
  const rogueRes = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', dir],
    { encoding: 'utf8' },
  );
  assert.notEqual(rogueRes.status, 0, 'fake-node_modules/npm-rogue.txt must be rejected by --verify-only');
});
ok('prepare-bundled-runtime: cross-OS verify-only, smoke skip & boundary check for node_modules/npm');

// 8. r394 审查修正：Windows node-dist 只拷受管运行文件；verify-only 放行 PortableGit 整树但仍拒未登记 bin 文件
withTmp('r394-win-node-dist-', (tmp) => {
  const extracted = path.join(tmp, 'extracted');
  const root = path.join(extracted, 'node-v22.24.0-win-x64');
  fs.mkdirSync(path.join(root, 'node_modules', 'npm', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node.exe'), 'MZ');
  fs.writeFileSync(path.join(root, 'npm.cmd'), '@echo off\r\n');
  fs.writeFileSync(path.join(root, 'npx.cmd'), '@echo off\r\n');
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'), '# changelog');
  fs.writeFileSync(path.join(root, 'README.md'), '# readme');
  fs.writeFileSync(path.join(root, 'corepack.cmd'), '@echo off\r\n');
  fs.writeFileSync(path.join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js'), '// cli');
  const stage = path.join(tmp, 'stage');
  fs.mkdirSync(stage, { recursive: true });
  integrateExtractedTool(extracted, stage, {
    name: 'node',
    layout: { mode: 'node-dist' },
    requiredFiles: ['bin/node.exe', 'bin/npm.cmd', 'bin/npx.cmd'],
  }, 'win32');
  const stageFiles = [];
  (function walk(dir, rel = '') {
    for (const n of fs.readdirSync(dir)) {
      const full = path.join(dir, n);
      const r = rel ? `${rel}/${n}` : n;
      if (fs.lstatSync(full).isDirectory()) walk(full, r); else stageFiles.push(r);
    }
  })(stage);
  assert.deepEqual(stageFiles.sort(), ['bin/node.exe', 'bin/node_modules/npm/bin/npm-cli.js', 'bin/npm.cmd', 'bin/npx.cmd']);
});
ok('prepare-bundled-runtime: win32 node-dist copies only managed runtime entries (no CHANGELOG/corepack extras)');

withTmp('r394-win-verify-', (tmp) => {
  const dir = path.join(tmp, 'rt');
  const mkPe = (machine) => {
    const b = Buffer.alloc(128);
    b.write('MZ', 0, 'ascii');
    b.writeUInt32LE(64, 0x3c);
    b.write('PE\0\0', 64, 'ascii');
    b.writeUInt16LE(machine, 68);
    return b;
  };
  const pe = mkPe(0x8664);
  const entries = [
    ['bin/node.exe', pe, true],
    ['bin/npm.cmd', Buffer.from('@echo off\r\n'), true],
    ['bin/npx.cmd', Buffer.from('@echo off\r\n'), true],
    ['git/cmd/git.exe', pe, true],
    ['git/bin/bash.exe', pe, true],
  ];
  const manifestFiles = [];
  for (const [rel, buf, executable] of entries) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buf);
    if (executable) fs.chmodSync(full, 0o755);
    manifestFiles.push({ path: rel, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), executable });
  }
  fs.mkdirSync(path.join(dir, 'git', 'usr', 'share'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'git', 'usr', 'share', 'git-doc.txt'), 'portable git extra');
  fs.writeFileSync(path.join(dir, 'git', 'README.md'), 'portable git readme');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    target: 'win32-x64',
    generatedAt: '2026-12-31T00:00:00.000Z',
    signatureMode: 'none',
    files: manifestFiles,
  }));
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', dir], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  fs.writeFileSync(path.join(dir, 'bin', 'CHANGELOG.md'), 'extra');
  const badRes = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', dir], { encoding: 'utf8' });
  assert.notEqual(badRes.status, 0, 'bin/CHANGELOG.md 未登记应被 --verify-only 拒绝');
  fs.rmSync(path.join(dir, 'bin', 'CHANGELOG.md'));

  // 伪造普通文件冒充 node_modules/npm 必须被拒绝
  fs.mkdirSync(path.join(dir, 'evil', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evil', 'node_modules', 'npm'), 'not-a-dir');
  const fakeNpmFileRes = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', dir], { encoding: 'utf8' });
  assert.notEqual(fakeNpmFileRes.status, 0, '冒充 node_modules/npm 的普通文件应被 --verify-only 拒绝');
  fs.rmSync(path.join(dir, 'evil'), { recursive: true, force: true });
});
ok('prepare-bundled-runtime: win32 verify-only allows PortableGit tree extras but rejects unregistered bin/spoofed files');

withTmp('r394-win-verify-nogit-', (tmp) => {
  const dir = path.join(tmp, 'rt');
  const mkPe = (machine) => {
    const b = Buffer.alloc(128);
    b.write('MZ', 0, 'ascii');
    b.writeUInt32LE(64, 0x3c);
    b.write('PE\0\0', 64, 'ascii');
    b.writeUInt16LE(machine, 68);
    return b;
  };
  const pe = mkPe(0x8664);
  const fullNode = path.join(dir, 'bin', 'node.exe');
  fs.mkdirSync(path.dirname(fullNode), { recursive: true });
  fs.writeFileSync(fullNode, pe);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    target: 'win32-x64',
    generatedAt: '2026-12-31T00:00:00.000Z',
    signatureMode: 'none',
    files: [{ path: 'bin/node.exe', size: pe.length, sha256: crypto.createHash('sha256').update(pe).digest('hex'), executable: true }],
  }));
  // 清单未声明 git 时，顶层 git 普通文件或 git/ 目录均必须被拒绝
  fs.writeFileSync(path.join(dir, 'git'), 'rogue-git-file');
  const fileRes = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', dir], { encoding: 'utf8' });
  assert.notEqual(fileRes.status, 0, '顶层普通文件 git 应被 --verify-only 拒绝');
  fs.rmSync(path.join(dir, 'git'));
  fs.mkdirSync(path.join(dir, 'git'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'git', 'rogue.txt'), 'rogue');
  const dirRes = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', dir], { encoding: 'utf8' });
  assert.notEqual(dirRes.status, 0, '清单未声明 git 时的 git/ 目录应被 --verify-only 拒绝');
});
ok('prepare-bundled-runtime: win32 verify-only rejects spoofed git file or undeclared git/ tree');

console.log(`\nALL ${passed} WHITEBOX CHECKS PASSED`);
