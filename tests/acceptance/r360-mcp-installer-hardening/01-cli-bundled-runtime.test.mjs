// r360-mcp-installer-hardening 纯黑盒验收 · 随包运行时准备与验核 CLI（T01–T04，对应行为 1–4）
// 仅通过对外 CLI scripts/prepare-bundled-runtime.mjs 参数与产出目录/退出码/stderr 验证，零内部模块导入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  IS_WIN,
  assertNotLoaderFailure,
  buildFullOfflineRuntimeFixture,
  makeTempDir,
  readJsonSafe,
  rmDirSafe,
  runPrepareCli,
  sha256Hex,
  snapshotTree,
  writeJson,
} from './helpers/r360-harness.mjs';

function prepareCopiedRuntime(tmpDir) {
  const { cacheDir, lockFile } = buildFullOfflineRuntimeFixture(tmpDir);
  const outDir = path.join(tmpDir, 'prepared-runtime');
  const prep = runPrepareCli([
    '--offline',
    '--lock-file', lockFile,
    '--cache-dir', cacheDir,
    '--out-dir', outDir,
  ]);
  assert.equal(prep.status, 0, `离线准备随包运行时失败 (exit=${prep.status}):\n${prep.combined}`);
  assertNotLoaderFailure(prep.combined, 'prepare-runtime');

  // 模拟 Tauri 打包的普通解引用文件复制，并放入含 "type": "module" 的上级目录
  const esmParent = path.join(tmpDir, 'esm-app-root');
  fs.mkdirSync(esmParent, { recursive: true });
  writeJson(path.join(esmParent, 'package.json'), { name: 'r360-esm-host', type: 'module' });
  const copiedDir = path.join(esmParent, 'runtime');
  fs.cpSync(outDir, copiedDir, { recursive: true, dereference: true });

  return { cacheDir, lockFile, outDir, esmParent, copiedDir };
}

test('T01 [行为1·随包入口普通拷贝与ESM极简PATH可执行] 拷贝至type=module上级目录并在PATH=/usr/bin:/bin运行全部入口与本地命令包', (t) => {
  if (IS_WIN) {
    t.skip('行为 1 面向 macOS/POSIX 非符号链入口与 PATH=/usr/bin:/bin 极简环境');
    return;
  }
  const tmp = makeTempDir('t01');
  try {
    const { copiedDir } = prepareCopiedRuntime(tmp);
    const binDir = path.join(copiedDir, 'bin');
    const minimalEnv = {
      PATH: '/usr/bin:/bin',
      HOME: path.join(tmp, 'home'),
      TMPDIR: tmp,
    };
    fs.mkdirSync(minimalEnv.HOME, { recursive: true });

    const versionChecks = [
      ['node', /v?22\.14\.0/],
      ['npm', /10\.9\.2/],
      ['npx', /10\.9\.2/],
      ['uv', /uv\s+0\.6\.10/i],
      ['uvx', /uvx\s+0\.6\.10/i],
    ];

    for (const [tool, expectedRe] of versionChecks) {
      const exe = path.join(binDir, tool);
      assert.equal(fs.existsSync(exe), true, `缺少随包入口 bin/${tool}`);
      const res = spawnSync(exe, ['--version'], {
        cwd: copiedDir,
        env: minimalEnv,
        encoding: 'utf8',
        timeout: 15_000,
      });
      const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
      assert.equal(
        res.status,
        0,
        `极简 PATH 与 ESM 上级目录下执行 bin/${tool} --version 须返回 0，实际 exit=${res.status}:\n${combined}`,
      );
      assert.equal(/ES module scope|require is not defined|No such file or directory/i.test(combined), false, `bin/${tool} 出现 ESM/找不到node 报错:\n${combined}`);
      assert.match(res.stdout || '', expectedRe, `bin/${tool} --version 输出版本不符: ${combined}`);
    }

    // 经 bin/npx 运行一个含 #!/usr/bin/env node 的本地命令包，验证随包 bin 已前置到子进程 PATH
    const localPkgDir = path.join(tmp, 'local-env-node-pkg');
    fs.mkdirSync(localPkgDir, { recursive: true });
    writeJson(path.join(localPkgDir, 'package.json'), {
      name: 'r360-local-pkg',
      version: '1.0.0',
      bin: { 'r360-hello': './cli.cjs' },
    });
    const cliFile = path.join(localPkgDir, 'cli.cjs');
    fs.writeFileSync(cliFile, '#!/usr/bin/env node\nconsole.log("R360_LOCAL_PKG_OK:" + process.version);\n', { mode: 0o755 });
    fs.chmodSync(cliFile, 0o755);

    const npxRun = spawnSync(path.join(binDir, 'npx'), [localPkgDir], {
      cwd: copiedDir,
      env: minimalEnv,
      encoding: 'utf8',
      timeout: 15_000,
    });
    const npxCombined = `${npxRun.stdout || ''}\n${npxRun.stderr || ''}`;
    assert.equal(npxRun.status, 0, `经 bin/npx 运行 #!/usr/bin/env node 本地包须退出 0，实际 exit=${npxRun.status}:\n${npxCombined}`);
    assert.match(npxRun.stdout || '', /R360_LOCAL_PKG_OK:v\d+\./, `本地命令包未输出预期内容: ${npxCombined}`);
  } finally {
    rmDirSafe(tmp);
  }
});

test('T02 [行为2·静态严检正向与零corepack] --verify-only 零写盘通过完好目录，bin/npm与bin/npx非符号链且无corepack', (t) => {
  if (IS_WIN) {
    t.skip('行为 2 检查非 Windows 随包入口普通文件形态与移除 bin/corepack');
    return;
  }
  const tmp = makeTempDir('t02');
  try {
    const { lockFile, outDir, copiedDir } = prepareCopiedRuntime(tmp);

    // 确认原始准备产物与拷贝产物中 bin/npm、bin/npx 均为普通可执行文件（严禁符号链），且不含 bin/corepack
    for (const dir of [outDir, copiedDir]) {
      const binDir = path.join(dir, 'bin');
      assert.equal(fs.existsSync(path.join(binDir, 'corepack')), false, `${dir}/bin 不得保留无用入口 corepack`);
      for (const name of ['node', 'npm', 'npx', 'uv', 'uvx', 'rg', 'cloudflared']) {
        const p = path.join(binDir, name);
        assert.equal(fs.existsSync(p), true, `${dir}/bin 缺少必需入口 ${name}`);
        const st = fs.lstatSync(p);
        assert.equal(st.isSymbolicLink(), false, `非 Windows 随包 bin/${name} 严禁为符号链`);
        assert.equal(st.isFile(), true, `bin/${name} 必须为普通文件`);
        assert.notEqual(st.mode & 0o111, 0, `bin/${name} 必须具备可执行权限`);
      }
    }

    const beforeSnap = snapshotTree(copiedDir);
    const verifyRes = runPrepareCli(['--verify-only', '--lock-file', lockFile, '--out-dir', copiedDir]);
    assertNotLoaderFailure(verifyRes.combined, 'T02 verify-only');
    assert.equal(verifyRes.status, 0, `完好拷贝目录执行 --verify-only 须退出 0，实际 exit=${verifyRes.status}:\n${verifyRes.combined}`);
    assert.deepEqual(snapshotTree(copiedDir), beforeSnap, '--verify-only 必须保持零写盘只读契约');
  } finally {
    rmDirSafe(tmp);
  }
});

test('T03 [行为3·静态严检负向拦截] 拒绝bin/npx符号链、解引用坏残骸与被篡改的底层npx-cli.js', (t) => {
  if (IS_WIN) {
    t.skip('行为 3 面向非 Windows bin/npx 符号链与解引用残骸检测');
    return;
  }
  const tmp = makeTempDir('t03');
  try {
    const { lockFile, copiedDir } = prepareCopiedRuntime(tmp);

    // 突变 1：bin/npx 替换为符号链
    const mutSymlink = path.join(tmp, 'mut-symlink');
    fs.cpSync(copiedDir, mutSymlink, { recursive: true });
    const symNpx = path.join(mutSymlink, 'bin', 'npx');
    fs.unlinkSync(symNpx);
    fs.symlinkSync('../lib/node_modules/npm/bin/npx-cli.js', symNpx);

    const resSym = runPrepareCli(['--verify-only', '--lock-file', lockFile, '--out-dir', mutSymlink]);
    assertNotLoaderFailure(resSym.combined, 'T03 symlink');
    assert.notEqual(resSym.status, 0, `bin/npx 为符号链时 --verify-only 必须返回非零退出码:\n${resSym.combined}`);
    assert.ok(resSym.stderr.trim().length > 0, '失败时必须在 stderr 输出明确校验失败原因');
    assert.match(resSym.combined, /(symlink|link|npx|符号链|链接)/i, `未体现符号链拒绝原因:\n${resSym.combined}`);

    // 突变 2：将 lib/node_modules/npm/bin/npx-cli.js 直接拷贝覆盖 bin/npx（模拟解引用残骸）
    const mutDeref = path.join(tmp, 'mut-deref');
    fs.cpSync(copiedDir, mutDeref, { recursive: true });
    const rawNpxCli = fs.readFileSync(path.join(mutDeref, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'));
    fs.writeFileSync(path.join(mutDeref, 'bin', 'npx'), rawNpxCli, { mode: 0o755 });
    // 即使有人同步刷新了 manifest 中 bin/npx 的大小和哈希，静态检查也必须识别出它是解引用残骸而非合法包装入口
    const derefManifestPath = path.join(mutDeref, 'manifest.json');
    const derefManifest = readJsonSafe(derefManifestPath);
    if (derefManifest && Array.isArray(derefManifest.files)) {
      const entry = derefManifest.files.find((f) => f.path === 'bin/npx');
      if (entry) {
        entry.size = rawNpxCli.length;
        entry.sha256 = sha256Hex(rawNpxCli);
        writeJson(derefManifestPath, derefManifest);
      }
    }

    const resDeref = runPrepareCli(['--verify-only', '--lock-file', lockFile, '--out-dir', mutDeref]);
    assertNotLoaderFailure(resDeref.combined, 'T03 deref');
    assert.notEqual(resDeref.status, 0, `bin/npx 为解引用坏残骸时 --verify-only 必须返回非零退出码:\n${resDeref.combined}`);
    assert.ok(resDeref.stderr.trim().length > 0, '解引用坏残骸失败必须在 stderr 输出明确原因');
    assert.match(resDeref.combined, /(npx|wrapper|deref|env node|sha|hash|checksum|残骸|解引用|入口|校验)/i, `未体现解引用残骸失败原因:\n${resDeref.combined}`);

    // 突变 3：篡改底层 lib/node_modules/npm/bin/npx-cli.js 内容
    const mutTamper = path.join(tmp, 'mut-tamper');
    fs.cpSync(copiedDir, mutTamper, { recursive: true });
    const targetCli = path.join(mutTamper, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    fs.appendFileSync(targetCli, '\n// tampered-by-r360-test\n', 'utf8');

    const resTamper = runPrepareCli(['--verify-only', '--lock-file', lockFile, '--out-dir', mutTamper]);
    assertNotLoaderFailure(resTamper.combined, 'T03 tamper');
    assert.notEqual(resTamper.status, 0, `底层 npx-cli.js 被篡改时 --verify-only 必须返回非零退出码:\n${resTamper.combined}`);
    assert.ok(resTamper.stderr.trim().length > 0, '底层脚本篡改失败必须在 stderr 输出明确原因');
    assert.match(resTamper.combined, /(npx-cli\.js|sha|hash|size|mismatch|tamper|校验|哈希|大小)/i, `未体现底层入口校验失败原因:\n${resTamper.combined}`);
  } finally {
    rmDirSafe(tmp);
  }
});

test('T04 [行为4·--verify-only --smoke实跑烟测] 完好目录烟测通过且极简PATH下任一入口非零退出即阻断', (t) => {
  if (IS_WIN) {
    t.skip('行为 4 极简 PATH=/usr/bin:/bin 烟测用例面向 macOS/POSIX 打包产物');
    return;
  }
  const tmp = makeTempDir('t04');
  try {
    const { lockFile, copiedDir } = prepareCopiedRuntime(tmp);

    // 正向：静态校验 + 极简 PATH 下 node/npm/npx/uv/uvx --version 全部通过
    const okRes = runPrepareCli(['--verify-only', '--smoke', '--lock-file', lockFile, '--out-dir', copiedDir]);
    assertNotLoaderFailure(okRes.combined, 'T04 smoke ok');
    assert.equal(okRes.status, 0, `完好打包目录执行 --verify-only --smoke 须退出 0，实际 exit=${okRes.status}:\n${okRes.combined}`);

    // 负向：把 bin/uvx 改为静态哈希一致但运行返回非零的脚本，验证 --smoke 真实执行并拦截
    const badSmokeDir = path.join(tmp, 'bad-smoke');
    fs.cpSync(copiedDir, badSmokeDir, { recursive: true });
    const badUvx = Buffer.from('#!/bin/sh\necho "uvx broken in smoke" >&2\nexit 17\n', 'utf8');
    fs.writeFileSync(path.join(badSmokeDir, 'bin', 'uvx'), badUvx, { mode: 0o755 });
    const mPath = path.join(badSmokeDir, 'manifest.json');
    const m = readJsonSafe(mPath);
    assert.ok(m && Array.isArray(m.files), '缺少 manifest.json');
    const uvxFile = m.files.find((f) => f.path === 'bin/uvx');
    if (uvxFile) {
      uvxFile.size = badUvx.length;
      uvxFile.sha256 = sha256Hex(badUvx);
      writeJson(mPath, m);
    }

    const staticOnly = runPrepareCli(['--verify-only', '--lock-file', lockFile, '--out-dir', badSmokeDir]);
    assert.equal(staticOnly.status, 0, `先决条件：仅静态校验不应执行二进制，应返 0:\n${staticOnly.combined}`);

    const smokeFail = runPrepareCli(['--verify-only', '--smoke', '--lock-file', lockFile, '--out-dir', badSmokeDir]);
    assertNotLoaderFailure(smokeFail.combined, 'T04 smoke fail');
    assert.notEqual(smokeFail.status, 0, `bin/uvx 烟测退出非零时 --verify-only --smoke 必须失败:\n${smokeFail.combined}`);
    assert.ok(smokeFail.stderr.trim().length > 0, '烟测失败须在 stderr 输出具体失败原因');
    assert.match(smokeFail.combined, /(uvx|smoke|version|exit|烟测|失败)/i, `烟测失败输出未体现故障入口:\n${smokeFail.combined}`);
  } finally {
    rmDirSafe(tmp);
  }
});
