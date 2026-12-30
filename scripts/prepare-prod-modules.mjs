#!/usr/bin/env node
// R356-05 / B9: 基于 package-lock.json 生产依赖传递闭包的 node_modules 安全投影（零误删、剥离 devDependencies、不伤原 node_modules）。
// 用法: node scripts/prepare-prod-modules.mjs --out <dir> [--root <dir>] [--verify]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function requireNonEmptyValue(flag, raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${flag} 必须提供非空路径`);
  }
  return raw.trim();
}

function parseCliArgs(argv) {
  const opts = { out: '', root: DEFAULT_ROOT, verify: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      if (i + 1 >= argv.length) throw new Error('--out 缺少路径参数');
      opts.out = path.resolve(requireNonEmptyValue('--out', argv[++i]));
    } else if (arg.startsWith('--out=')) {
      opts.out = path.resolve(requireNonEmptyValue('--out', arg.slice('--out='.length)));
    } else if (arg === '--root') {
      if (i + 1 >= argv.length) throw new Error('--root 缺少路径参数');
      opts.root = path.resolve(requireNonEmptyValue('--root', argv[++i]));
    } else if (arg.startsWith('--root=')) {
      opts.root = path.resolve(requireNonEmptyValue('--root', arg.slice('--root='.length)));
    } else if (arg === '--verify') {
      opts.verify = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!opts.out) throw new Error('必须指定 --out <dir>');
  return opts;
}

function normalizeComparePath(p) {
  const resolved = path.resolve(p);
  const root = path.parse(resolved).root;
  let norm = resolved;
  while (norm.length > root.length && (norm.endsWith('/') || norm.endsWith('\\'))) {
    norm = norm.slice(0, -1);
  }
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function canonicalizePath(targetPath) {
  const abs = path.resolve(targetPath);
  const tail = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isFilesystemRoot(p) {
  const resolved = path.resolve(p);
  const root = path.parse(resolved).root;
  return normalizeComparePath(resolved) === normalizeComparePath(root);
}

function isWithinOrEqual(parentDir, childPath) {
  const p = normalizeComparePath(parentDir);
  const c = normalizeComparePath(childPath);
  if (p === c) return true;
  const pRoot = normalizeComparePath(path.parse(path.resolve(parentDir)).root);
  if (p === pRoot) {
    const cRoot = normalizeComparePath(path.parse(path.resolve(childPath)).root);
    return pRoot === cRoot;
  }
  return c.startsWith(`${p}${path.sep}`);
}

function pathsOverlap(a, b) {
  const ca = canonicalizePath(a);
  const cb = canonicalizePath(b);
  return isWithinOrEqual(ca, cb) || isWithinOrEqual(cb, ca);
}

function existsIncludingSymlink(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function assertSafePackageKey(rootDir, rootModulesReal, lockKey) {
  if (typeof lockKey !== 'string' || !lockKey.startsWith('node_modules/')) {
    throw new Error(`非法依赖键（须以 node_modules/ 开头）: ${String(lockKey)}`);
  }
  const parts = lockKey.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\0'))) {
    throw new Error(`非法依赖键路径段（禁止越界）: ${lockKey}`);
  }
  const abs = path.resolve(rootDir, ...parts);
  const rootModulesAbs = path.resolve(rootDir, 'node_modules');
  if (!isWithinOrEqual(rootModulesAbs, abs) || normalizeComparePath(abs) === normalizeComparePath(rootModulesAbs)) {
    throw new Error(`依赖键路径越出 node_modules: ${lockKey}`);
  }
  if (existsIncludingSymlink(abs)) {
    let real;
    try {
      real = fs.realpathSync.native(abs);
    } catch {
      throw new Error(`依赖包路径存在悬空软链或不可访问: ${abs}`);
    }
    const rootReal = canonicalizePath(rootDir);
    if (!isWithinOrEqual(rootReal, real) && !isWithinOrEqual(rootModulesReal, real)) {
      throw new Error(`安全拒绝：依赖包软链指向仓库外部 (${abs} -> ${real})`);
    }
  }
  return abs;
}

function assertSafeTopPkgName(pkgName) {
  if (typeof pkgName !== 'string' || !pkgName.trim()) {
    throw new Error(`非法包名: ${String(pkgName)}`);
  }
  const parts = pkgName.split('/');
  if (parts.length > 2 || parts.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\0'))) {
    throw new Error(`非法包名路径段: ${pkgName}`);
  }
  if (parts.length === 2 && !parts[0].startsWith('@')) {
    throw new Error(`非作用域包名不得包含路径分隔符: ${pkgName}`);
  }
  return parts;
}

// 遵循 npm hoisting 解析规则：从当前包位置逐级向上查找 node_modules/<depName>
function resolveLockKey(fromKey, depName, packages) {
  assertSafeTopPkgName(depName);
  let cursor = fromKey;
  while (cursor) {
    const candidate = `${cursor}/node_modules/${depName}`;
    if (Object.prototype.hasOwnProperty.call(packages, candidate)) return candidate;
    const idx = cursor.lastIndexOf('/node_modules/');
    if (idx === -1) break;
    cursor = cursor.slice(0, idx);
  }
  const topCandidate = `node_modules/${depName}`;
  if (Object.prototype.hasOwnProperty.call(packages, topCandidate)) return topCandidate;
  return null;
}

function extractTopLevelPkgName(lockKey) {
  const prefix = 'node_modules/';
  if (!lockKey.startsWith(prefix)) return null;
  const rest = lockKey.slice(prefix.length);
  const parts = rest.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\\'))) {
    throw new Error(`非法 lockKey: ${lockKey}`);
  }
  if (parts[0].startsWith('@') && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

const WIN_RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* short fallback */ }
  }
}

function renameWithRetry(fromPath, toPath) {
  const maxAttempts = process.platform === 'win32' ? 5 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (err) {
      if (process.platform === 'win32' && WIN_RETRYABLE_CODES.has(err?.code) && attempt < maxAttempts) {
        sleepSync(50 * attempt);
        continue;
      }
      throw err;
    }
  }
}

function readDiskMeta(diskPath) {
  const pkgJsonPath = path.join(diskPath, 'package.json');
  try {
    return JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  } catch {
    return {};
  }
}

function computeProdClosure(rootDir, rootModulesReal, pkg, lock) {
  const packages = lock.packages;
  if (!packages || typeof packages !== 'object') {
    throw new Error('package-lock.json 缺少 lockfileVersion 2/3 的 packages 图');
  }

  // key -> seenAsRequired (boolean)：允许从 optional 升级为 required 重新入队，防止先 optional 跳过后被必选引用吞错
  const visitedRequiredState = new Map();
  const selectedKeys = new Set();
  const queue = [];

  const enqueueKey = (key, optional) => {
    const required = !optional;
    const prev = visitedRequiredState.get(key);
    if (prev === true) return;
    if (prev === false && !required) return;
    visitedRequiredState.set(key, required);
    queue.push({ key, optional });
  };

  const enqueueDep = (fromKey, depName, { optional }) => {
    const resolvedKey = resolveLockKey(fromKey, depName, packages);
    if (!resolvedKey) {
      if (optional) return;
      // 兜底检查磁盘（极端情况如手工补丁包）
      const segs = assertSafeTopPkgName(depName);
      const fallbackDisk = path.join(rootDir, 'node_modules', ...segs);
      if (fs.existsSync(fallbackDisk)) {
        enqueueKey(`node_modules/${depName}`, false);
        return;
      }
      throw new Error(`生产依赖 ${depName}（来自 ${fromKey || '<root>'}）在 package-lock.json 中无法解析`);
    }
    enqueueKey(resolvedKey, optional);
  };

  for (const dep of Object.keys(pkg.dependencies || {})) {
    enqueueDep('', dep, { optional: false });
  }
  for (const dep of Object.keys(pkg.optionalDependencies || {})) {
    enqueueDep('', dep, { optional: true });
  }

  while (queue.length > 0) {
    const { key, optional } = queue.shift();
    const diskPath = assertSafePackageKey(rootDir, rootModulesReal, key);
    if (!fs.existsSync(diskPath)) {
      if (optional || (packages[key]?.optional && visitedRequiredState.get(key) !== true)) continue;
      throw new Error(`生产依赖目录缺失，请先安装依赖: ${diskPath}`);
    }

    selectedKeys.add(key);
    const lockMeta = packages[key];
    // 当 lockfile 无此条目（走 fallbackDisk）时，主动读磁盘 package.json 补全间接依赖
    const meta = lockMeta || readDiskMeta(diskPath);

    const parentIsOptional = Boolean(optional || (lockMeta?.optional && visitedRequiredState.get(key) !== true));
    for (const dep of Object.keys(meta.dependencies || {})) {
      const resolvedChild = resolveLockKey(key, dep, packages);
      // 已安装 optionalDependencies 的子依赖若在 lockfile 中也标 optional: true，透传可选上下文防误报缺失
      const childOptional = Boolean(parentIsOptional && resolvedChild && packages[resolvedChild]?.optional);
      enqueueDep(key, dep, { optional: childOptional });
    }
    for (const dep of Object.keys(meta.optionalDependencies || {})) {
      enqueueDep(key, dep, { optional: true });
    }
    for (const dep of Object.keys(meta.peerDependencies || {})) {
      const peerMeta = meta.peerDependenciesMeta?.[dep];
      const peerOptional = Boolean(peerMeta?.optional);
      const resolvedPeer = resolveLockKey(key, dep, packages);
      if (peerOptional) {
        if (!resolvedPeer) continue;
        // 过滤标记 dev 或 devOptional 的可选 peer，避免将 devDependencies 带入生产闭包
        if (packages[resolvedPeer]?.dev || packages[resolvedPeer]?.devOptional) continue;
        const peerDisk = assertSafePackageKey(rootDir, rootModulesReal, resolvedPeer);
        if (fs.existsSync(peerDisk)) {
          enqueueKey(resolvedPeer, true);
        }
      } else {
        if (!resolvedPeer) {
          const segs = assertSafeTopPkgName(dep);
          const fallbackPeer = path.join(rootDir, 'node_modules', ...segs);
          if (fs.existsSync(fallbackPeer)) {
            enqueueKey(`node_modules/${dep}`, false);
            continue;
          }
          throw new Error(`生产包 ${key} 缺少必选 peerDependency: ${dep}`);
        }
        const peerDisk = assertSafePackageKey(rootDir, rootModulesReal, resolvedPeer);
        if (!fs.existsSync(peerDisk)) {
          throw new Error(`生产包 ${key} 的必选 peerDependency 在磁盘缺失: ${dep} (${peerDisk})`);
        }
        enqueueKey(resolvedPeer, false);
      }
    }
  }

  const topLevelPackages = new Set();
  for (const key of selectedKeys) {
    const topName = extractTopLevelPkgName(key);
    if (topName) topLevelPackages.add(topName);
  }

  return {
    selectedKeys,
    topLevelPackages: [...topLevelPackages].sort(),
  };
}

function copyPackageDir(srcDir, dstDir, { sameVolumeDarwin }) {
  fs.mkdirSync(path.dirname(dstDir), { recursive: true });
  if (sameVolumeDarwin) {
    // macOS APFS 同卷优先 clonefile 零拷贝极速投影，完全写时复制不伤源目录
    const res = spawnSync('cp', ['-cR', srcDir, dstDir], { stdio: 'ignore' });
    if (res.status === 0) return;
    fs.rmSync(dstDir, { recursive: true, force: true });
  }
  try {
    fs.cpSync(srcDir, dstDir, { recursive: true, verbatimSymlinks: true });
  } catch (err) {
    try { fs.rmSync(dstDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function collectExportTargetsRecursive(exp, out, { preferRoot = true } = {}) {
  if (!exp) return;
  if (typeof exp === 'string') {
    out.push(exp);
    return;
  }
  if (Array.isArray(exp)) {
    for (const item of exp) collectExportTargetsRecursive(item, out, { preferRoot: false });
    return;
  }
  if (typeof exp === 'object') {
    const keys = Object.keys(exp);
    if (preferRoot && Object.prototype.hasOwnProperty.call(exp, '.')) {
      collectExportTargetsRecursive(exp['.'], out, { preferRoot: false });
      return;
    }
    const conditionOrder = ['import', 'node', 'default', 'require'];
    const subpathKeys = [];
    const otherConditionKeys = [];
    for (const k of keys) {
      if (k.startsWith('.')) subpathKeys.push(k);
      else if (!conditionOrder.includes(k)) otherConditionKeys.push(k);
    }
    for (const k of conditionOrder) {
      if (Object.prototype.hasOwnProperty.call(exp, k)) {
        collectExportTargetsRecursive(exp[k], out, { preferRoot: false });
      }
    }
    for (const k of otherConditionKeys) {
      collectExportTargetsRecursive(exp[k], out, { preferRoot: false });
    }
    // 兼容仅有子路径导出（无 '.' 根入口）的包
    if (out.length === 0 && subpathKeys.length > 0) {
      for (const k of subpathKeys) {
        if (k.includes('*')) continue;
        collectExportTargetsRecursive(exp[k], out, { preferRoot: false });
      }
    }
  }
}

function resolvePackageEntry(pkgDir) {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  const pkgReal = canonicalizePath(pkgDir);

  const tryPaths = [];
  collectExportTargetsRecursive(pkg.exports, tryPaths, { preferRoot: true });
  if (typeof pkg.module === 'string') tryPaths.push(pkg.module);
  if (typeof pkg.main === 'string') tryPaths.push(pkg.main);
  tryPaths.push('index.js');

  for (const rel of tryPaths) {
    if (typeof rel !== 'string' || !rel || rel.includes('*')) continue;
    const candidate = path.resolve(pkgDir, rel);
    for (const full of [candidate, `${candidate}.js`, `${candidate}.mjs`, `${candidate}.cjs`, path.join(candidate, 'index.js')]) {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const fullReal = fs.realpathSync.native(full);
        if (!isWithinOrEqual(pkgReal, fullReal)) {
          throw new Error(`包入口越出包目录边界: ${full} -> ${fullReal}`);
        }
        fs.accessSync(full, fs.constants.R_OK);
        return full;
      }
    }
  }
  throw new Error(`无法定位或读取生产包入口文件: ${pkgDir}`);
}

function verifyProjection(outDir, pkg, lock, topLevelSet) {
  const packages = lock.packages || {};
  const devOnlyTopNames = new Set();

  for (const dep of Object.keys(pkg.devDependencies || {})) {
    if (!topLevelSet.has(dep)) devOnlyTopNames.add(dep);
  }
  for (const [k, meta] of Object.entries(packages)) {
    if (!k || (!meta?.dev && !meta?.devOptional)) continue;
    const topName = extractTopLevelPkgName(k);
    if (topName && !topLevelSet.has(topName)) devOnlyTopNames.add(topName);
  }

  for (const devPkg of devOnlyTopNames) {
    const p = path.join(outDir, ...devPkg.split('/'));
    if (existsIncludingSymlink(p)) {
      throw new Error(`校验失败：目标目录仍包含纯 devDependency: ${devPkg}`);
    }
  }

  for (const prodDep of Object.keys(pkg.dependencies || {})) {
    const depDir = path.join(outDir, ...prodDep.split('/'));
    if (!fs.existsSync(depDir)) {
      throw new Error(`校验失败：目标目录缺少生产依赖: ${prodDep}`);
    }
    const pkgJson = path.join(depDir, 'package.json');
    fs.accessSync(pkgJson, fs.constants.R_OK);
    resolvePackageEntry(depDir);
  }
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const rootDir = path.resolve(opts.root);
  const rootModules = path.resolve(rootDir, 'node_modules');
  const outDir = path.resolve(opts.out);

  // 路径防线：拒绝文件系统根、拒绝软链目标、拒绝与 root / rootModules 相等或互为父子（含软链解引用与 Windows 大小写归一）
  if (isFilesystemRoot(outDir) || isFilesystemRoot(canonicalizePath(outDir))) {
    throw new Error(`安全拒绝：--out (${outDir}) 不得为文件系统根目录`);
  }
  if (existsIncludingSymlink(outDir) && fs.lstatSync(outDir).isSymbolicLink()) {
    throw new Error(`安全拒绝：--out (${outDir}) 不得为符号链接`);
  }
  if (pathsOverlap(outDir, rootDir) || pathsOverlap(outDir, rootModules)) {
    throw new Error(`安全拒绝：--out (${outDir}) 与项目根目录 (${rootDir}) 或原 node_modules (${rootModules}) 重叠或互为父子`);
  }
  if (!fs.existsSync(rootModules)) {
    throw new Error(`主仓 node_modules 不存在: ${rootModules}`);
  }

  const rootModulesReal = fs.realpathSync.native(rootModules);
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(rootDir, 'package-lock.json'), 'utf8'));

  const t0 = Date.now();
  const { topLevelPackages } = computeProdClosure(rootDir, rootModulesReal, pkg, lock);

  // 先投影至与 outDir 同父目录（同卷）的临时暂存目录，校验通过后再原子落位，绝不先删毁原目标
  const outParent = path.dirname(outDir);
  fs.mkdirSync(outParent, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(outParent, '.prod-modules-stage-'));
  const sameVolumeDarwin = process.platform === 'darwin'
    && fs.statSync(rootModules).dev === fs.statSync(stageDir).dev;
  let oldOutStash = null;

  try {
    for (const pkgName of topLevelPackages) {
      const segs = assertSafeTopPkgName(pkgName);
      const srcPkgDir = assertSafePackageKey(rootDir, rootModulesReal, `node_modules/${pkgName}`);
      const dstPkgDir = path.join(stageDir, ...segs);
      if (!fs.existsSync(srcPkgDir)) {
        throw new Error(`生产闭包包在磁盘上缺失: ${srcPkgDir}`);
      }
      copyPackageDir(srcPkgDir, dstPkgDir, { sameVolumeDarwin });
    }

    if (opts.verify) {
      verifyProjection(stageDir, pkg, lock, new Set(topLevelPackages));
    }

    if (existsIncludingSymlink(outDir)) {
      oldOutStash = path.join(outParent, `.prod-modules-old-${process.pid}-${Date.now()}`);
      renameWithRetry(outDir, oldOutStash);
    }

    renameWithRetry(stageDir, outDir);
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    if (oldOutStash && existsIncludingSymlink(oldOutStash) && !existsIncludingSymlink(outDir)) {
      try { renameWithRetry(oldOutStash, outDir); } catch { /* ignore */ }
    }
    throw err;
  }

  // 提交后独立清理旧目标暂存目录：失败仅告警，绝不回滚已成功落位的 outDir
  if (oldOutStash && existsIncludingSymlink(oldOutStash)) {
    try {
      fs.rmSync(oldOutStash, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (cleanupErr) {
      console.error(`[prepare-prod-modules] WARNING: 旧目标暂存清理失败 (${oldOutStash}): ${cleanupErr?.message || cleanupErr}`);
    }
  }

  const elapsedMs = Date.now() - t0;
  console.log(
    `[prepare-prod-modules] OK packages=${topLevelPackages.length} mode=${sameVolumeDarwin ? 'clonefile' : 'copy'} verified=${opts.verify} ms=${elapsedMs}`,
  );
}

try {
  main();
} catch (err) {
  console.error(`[prepare-prod-modules] ERROR: ${err?.message || err}`);
  process.exit(1);
}
