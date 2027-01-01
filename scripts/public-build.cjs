#!/usr/bin/env node
const fs = require('fs');
const { spawnSync, execFileSync } = require('child_process');
const { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, chmodSync } = fs;
const path = require('path');

const root = path.resolve(__dirname, '..');
const stashRoot = path.join(root, '.cgui-local-disabled');

function moveFileWithExdevFallback(src, dest, fsImpl = fs) {
  try {
    fsImpl.renameSync(src, dest);
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
    fsImpl.copyFileSync(src, dest);
    if (!fsImpl.existsSync(dest)) {
      throw new Error(`cross-device copy verification failed: ${dest}`);
    }
    fsImpl.unlinkSync(src);
  }
}

function walk(dir, matcher, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, matcher, out);
    else if (matcher.test(name)) out.push(full);
  }
  return out;
}

// 列出 server/ 与 client/src/ 下被 git 忽略的源文件(= 不进公开仓库的本地代码,
// 含 *.local.js/jsx 及任何其它 gitignored 源)。一旦被打进 bundle 就是泄漏。
// 不靠 .local 命名约定:凡 git 忽略的都 stash,根治"换个名字就漏"(opus AR8)。
function gitignoredSourceFiles() {
  try {
    const out = execFileSync('git',
      ['ls-files', '--others', '--ignored', '--exclude-standard', '--', 'server', 'client/src'],
      { cwd: root, encoding: 'utf8' });
    return out.split('\n').filter(Boolean).map((p) => path.join(root, p));
  } catch {
    return [];
  }
}

function moveLocalFilesOut(moved) {
  // git 忽略清单(根治)∪ 命名约定兜底(git 不可用时仍拦 .local)
  const set = new Set([
    ...gitignoredSourceFiles(),
    ...walk(path.join(root, 'server', 'routes'), /\.local\.js$/),
    ...walk(path.join(root, 'client', 'src'), /\.local\.jsx$/),
  ]);
  for (const file of set) {
    if (!existsSync(file)) continue;
    const relative = path.relative(root, file);
    const dest = path.join(stashRoot, relative);
    if (existsSync(dest)) {
      throw new Error(`temporary local stash already exists: ${path.relative(root, dest)}`);
    }
    mkdirSync(stashRoot, { recursive: true, mode: 0o700 });
    try { chmodSync(stashRoot, 0o700); } catch {}
    mkdirSync(path.dirname(dest), { recursive: true });
    moveFileWithExdevFallback(file, dest, fs);
    moved.push({ orig: file, stash: dest });
  }
}

function restoreLocalFiles(moved, { fsImpl = fs } = {}) {
  // 逐项尽力恢复：单个失败不中断其余文件恢复，全部失败项汇总后抛出 LOCAL_RESTORE_FAILED，
  // 阻止调用方 finally 提前清空暂存区备份。
  const items = Array.isArray(moved) ? [...moved].reverse() : [];
  const failures = [];
  for (const item of items) {
    const from = item?.stash;
    const to = item?.orig;
    if (!from || !to) continue;
    try {
      if (!fsImpl.existsSync(from)) continue;
      fsImpl.mkdirSync(path.dirname(to), { recursive: true });
      moveFileWithExdevFallback(from, to, fsImpl);
    } catch (e) {
      failures.push({
        orig: to,
        stash: from,
        message: e?.message || String(e),
        code: e?.code || null,
      });
    }
  }
  if (failures.length > 0) {
    console.error('[public-build] ⚠️ 以下本地文件未能自动还原,暂存备份已保留,请手动移回:');
    for (const f of failures) {
      console.error(`  - ${f.stash} → ${f.orig}: ${f.message}`);
    }
    const err = new Error(`Failed to restore ${failures.length} local file(s)`);
    err.code = 'LOCAL_RESTORE_FAILED';
    err.failures = failures;
    throw err;
  }
}

async function withStashedLocalFiles({ stashRoot: rootToClean, moved, runTask, fsImpl = fs } = {}) {
  try {
    return await runTask();
  } finally {
    restoreLocalFiles(moved, { fsImpl });
    if (rootToClean) {
      try { fsImpl.rmSync(rootToClean, { recursive: true, force: true }); } catch {}
    }
  }
}

// macOS 本地构建:若钥匙串里有持久自签证书 LocalCodeSign,用它替代 adhoc 签名。
// adhoc 的 cdhash 每次构建都变,TCC/FDA 授权随之失效;证书签名的 Designated
// Requirement 锚定证书本身,重建后授权存活。CI runner 无此证书 → 自动回落 adhoc。
function localSignEnv() {
  if (process.platform !== 'darwin' || process.env.APPLE_SIGNING_IDENTITY) return {};
  const probe = spawnSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
  if (probe.status === 0 && /"LocalCodeSign"/.test(probe.stdout || '')) {
    console.log('[public-build] 使用持久自签证书 LocalCodeSign 签名(FDA 授权跨 build 存活)');
    return { APPLE_SIGNING_IDENTITY: 'LocalCodeSign' };
  }
  return {};
}

function run(command, args, extraEnv = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, CGUI_PUBLIC_BUILD: '1', ...extraEnv },
  });
  if (result.error) throw result.error;
  if (result.signal) return 1;
  return result.status ?? 1;
}

function verifyNestedCuaDriver(appPath) {
  const codesignBin = existsSync('/usr/bin/codesign') ? '/usr/bin/codesign' : 'codesign';
  const vendorDriver = path.join(root, 'vendor', 'cua-driver', 'CuaDriver.app');
  const nestDriver = path.join(appPath, 'Contents', 'Resources', '_up_', 'vendor', 'cua-driver', 'CuaDriver.app');
  if (!existsSync(vendorDriver) && !existsSync(nestDriver)) return 0;
  if (!existsSync(nestDriver)) {
    console.error('[public-build] 缺少嵌套 CuaDriver.app');
    return 1;
  }
  const verifyNest = spawnSync(codesignBin, ['--verify', '--deep', '--strict', nestDriver], { encoding: 'utf8' });
  if (verifyNest.error || verifyNest.status !== 0) {
    console.error('[public-build] 嵌套 CuaDriver.app 签名校验失败:', verifyNest.stderr || verifyNest.error?.message);
    return 1;
  }
  const infoRes = spawnSync(codesignBin, ['-dv', '--verbose=4', nestDriver], { encoding: 'utf8' });
  if (infoRes.error || infoRes.status !== 0) {
    console.error('[public-build] 读取嵌套 CuaDriver.app 签名信息失败:', infoRes.stderr || infoRes.error?.message);
    return 1;
  }
  const signText = `${infoRes.stdout || ''}\n${infoRes.stderr || ''}`;
  if (!signText.includes('TeamIdentifier=YCK386LBJ7') || !/Authority=Developer ID Application: .*Cua AI, Inc\. \(YCK386LBJ7\)/.test(signText)) {
    console.error('[public-build] 嵌套 CuaDriver.app 签名身份不匹配（须保留 Cua AI, Inc. / YCK386LBJ7）');
    return 1;
  }
  if (existsSync(vendorDriver)) {
    const vEnt = spawnSync(codesignBin, ['-d', '--entitlements', ':-', vendorDriver], { encoding: 'utf8' });
    const nEnt = spawnSync(codesignBin, ['-d', '--entitlements', ':-', nestDriver], { encoding: 'utf8' });
    if (vEnt.error || vEnt.status !== 0 || nEnt.error || nEnt.status !== 0) {
      console.error('[public-build] 读取 CuaDriver.app entitlements 失败');
      return 1;
    }
    if ((vEnt.stdout || '') !== (nEnt.stdout || '')) {
      console.error('[public-build] 嵌套 CuaDriver.app entitlements 与 vendor 原件不一致');
      return 1;
    }
  }
  return 0;
}

function verifyMacBundleAfterBuild() {
  if (process.platform !== 'darwin') return 0;
  const codesignBin = existsSync('/usr/bin/codesign') ? '/usr/bin/codesign' : 'codesign';
  const appPath = path.join(root, 'src-tauri', 'target', 'release', 'bundle', 'macos', 'CC-GUI.app');
  if (!existsSync(appPath)) return 0;
  const codesignCheck = run(codesignBin, ['--verify', '--deep', '--strict', appPath]);
  if (codesignCheck !== 0) return codesignCheck;
  const driverCheck = verifyNestedCuaDriver(appPath);
  if (driverCheck !== 0) return driverCheck;
  const bundledRuntimeDir = path.join(appPath, 'Contents', 'Resources', '_up_', 'vendor', 'bundled-runtime');
  if (!existsSync(bundledRuntimeDir)) {
    console.error(`[public-build] 打包产物缺少随包运行时目录: ${bundledRuntimeDir}`);
    return 1;
  }
  const verifyRes = run('node', ['scripts/prepare-bundled-runtime.mjs', '--verify-only', '--smoke', '--out-dir', bundledRuntimeDir]);
  if (verifyRes !== 0) return verifyRes;
  const bundledNode = path.join(bundledRuntimeDir, 'bin', 'node');
  const serverModules = path.join(appPath, 'Contents', 'Resources', '_up_', 'node_modules');
  if (existsSync(bundledNode) && existsSync(path.join(serverModules, 'node-pty'))) {
    const ptyScript = [
      'const pty = require(process.argv[1]);',
      "const p = pty.spawn('/bin/sh', ['-c', 'echo PTY_OK_R326'], { cols: 80, rows: 24 });",
      "let out = ''; let settled = false;",
      'const done = (code) => { if (settled) return; settled = true; try { p.kill(); } catch {} process.exit(code); };',
      "p.onData((d) => { out += d; if (out.includes('PTY_OK_R326')) setTimeout(() => done(0), 100); });",
      "p.onExit(({ exitCode }) => done(exitCode === 0 && out.includes('PTY_OK_R326') ? 0 : 1));",
      'setTimeout(() => done(1), 10000);',
    ].join(' ');
    const ptySmoke = spawnSync(bundledNode, ['-e', ptyScript, path.join(serverModules, 'node-pty')], {
      stdio: 'inherit',
      timeout: 15000,
    });
    if (ptySmoke.error || ptySmoke.status !== 0) {
      console.error('[public-build] 包内 node-pty 烟测失败');
      return 1;
    }
  }
  return 0;
}

module.exports = {
  moveFileWithExdevFallback,
  restoreLocalFiles,
  withStashedLocalFiles,
};

if (require.main === module) {
  const mode = process.argv[2] || 'build';
  const command = mode === 'tauri'
    ? ['cargo', ['tauri', 'build', ...process.argv.slice(3)]]
    : mode === 'build'
      ? ['npm', ['run', 'build:local']]
      : null;

  if (!command) {
    console.error('usage: node scripts/public-build.cjs [build|tauri]');
    process.exit(2);
  }

  let moved = [];
  let status = 1;
  try {
    moveLocalFilesOut(moved);
    const signEnv = (mode === 'tauri' && command[0] === 'cargo') ? localSignEnv() : {};
    // r326: 正式打包前先确定 APPLE_SIGNING_IDENTITY，再准备并签好随包运行时（严禁打包后再改写已签名字节）。
    if (mode === 'tauri' && process.env.CGUI_SKIP_PREPARE_RUNTIME !== '1') {
      const prepStatus = run('node', ['scripts/prepare-bundled-runtime.mjs'], signEnv);
      if (prepStatus !== 0) {
        status = prepStatus;
      } else {
        status = run(command[0], command[1], signEnv);
      }
    } else {
      status = run(command[0], command[1], signEnv);
    }
  } finally {
    restoreLocalFiles(moved);
    // restoreLocalFiles throws LOCAL_RESTORE_FAILED if any file failed to restore,
    // skipping rmSync(stashRoot) so backup files are never lost.
    try { rmSync(stashRoot, { recursive: true, force: true }); } catch {}
  }

  if (status !== 0) process.exit(status);
  if (mode === 'tauri') {
    const verifyStatus = verifyMacBundleAfterBuild();
    if (verifyStatus !== 0) process.exit(verifyStatus);
    process.env.CGUI_AUDIT_TAURI_BUNDLE = '1';
  }
  process.exit(run('node', ['scripts/audit-public.cjs']));
}
