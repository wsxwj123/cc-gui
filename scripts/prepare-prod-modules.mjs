#!/usr/bin/env node
// R356-05 / B9: 基于 package-lock.json 生产依赖传递闭包的 node_modules 安全投影（零误删、剥离 devDependencies、不伤原 node_modules）。
// 用法: node scripts/prepare-prod-modules.mjs --out <dir> [--root <dir>] [--verify]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseCliArgs(argv) {
  const opts = { out: '', root: DEFAULT_ROOT, verify: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && i + 1 < argv.length) {
      opts.out = path.resolve(argv[++i]);
    } else if (arg.startsWith('--out=')) {
      opts.out = path.resolve(arg.slice('--out='.length));
    } else if (arg === '--root' && i + 1 < argv.length) {
      opts.root = path.resolve(argv[++i]);
    } else if (arg.startsWith('--root=')) {
      opts.root = path.resolve(arg.slice('--root='.length));
    } else if (arg === '--verify') {
      opts.verify = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!opts.out) throw new Error('必须指定 --out <dir>');
  return opts;
}

// 遵循 npm hoisting 解析规则：从当前包位置逐级向上查找 node_modules/<depName>
function resolveLockKey(fromKey, depName, packages) {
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
  if (parts[0].startsWith('@') && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

function computeProdClosure(rootDir, pkg, lock) {
  const packages = lock.packages;
  if (!packages || typeof packages !== 'object') {
    throw new Error('package-lock.json 缺少 lockfileVersion 2/3 的 packages 图');
  }

  const visitedKeys = new Set();
  const selectedKeys = new Set();
  const queue = [];

  const enqueueDep = (fromKey, depName, { optional }) => {
    const resolvedKey = resolveLockKey(fromKey, depName, packages);
    if (!resolvedKey) {
      if (optional) return;
      // 兜底检查磁盘（极端情况如手工补丁包）
      const fallbackDisk = path.join(rootDir, 'node_modules', ...depName.split('/'));
      if (fs.existsSync(fallbackDisk)) {
        const key = `node_modules/${depName}`;
        if (!visitedKeys.has(key)) {
          visitedKeys.add(key);
          queue.push({ key, optional: false });
        }
        return;
      }
      throw new Error(`生产依赖 ${depName}（来自 ${fromKey || '<root>'}）在 package-lock.json 中无法解析`);
    }
    if (!visitedKeys.has(resolvedKey)) {
      visitedKeys.add(resolvedKey);
      queue.push({ key: resolvedKey, optional });
    }
  };

  for (const dep of Object.keys(pkg.dependencies || {})) {
    enqueueDep('', dep, { optional: false });
  }
  for (const dep of Object.keys(pkg.optionalDependencies || {})) {
    enqueueDep('', dep, { optional: true });
  }

  while (queue.length > 0) {
    const { key, optional } = queue.shift();
    const diskPath = path.join(rootDir, ...key.split('/'));
    if (!fs.existsSync(diskPath)) {
      if (optional || packages[key]?.optional) continue;
      throw new Error(`生产依赖目录缺失，请先安装依赖: ${diskPath}`);
    }

    selectedKeys.add(key);
    const meta = packages[key] || {};

    for (const dep of Object.keys(meta.dependencies || {})) {
      enqueueDep(key, dep, { optional: false });
    }
    for (const dep of Object.keys(meta.optionalDependencies || {})) {
      enqueueDep(key, dep, { optional: true });
    }
    for (const dep of Object.keys(meta.peerDependencies || {})) {
      const peerMeta = meta.peerDependenciesMeta?.[dep];
      const peerOptional = Boolean(peerMeta?.optional);
      const resolvedPeer = resolveLockKey(key, dep, packages);
      if (resolvedPeer && fs.existsSync(path.join(rootDir, ...resolvedPeer.split('/')))) {
        enqueueDep(key, dep, { optional: peerOptional });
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
    // clonefile 失败（例如非 APFS 分区或特殊文件）时清理半成品回退标准拷贝
    fs.rmSync(dstDir, { recursive: true, force: true });
  }
  fs.cpSync(srcDir, dstDir, { recursive: true, verbatimSymlinks: true });
}

function resolvePackageEntry(pkgDir) {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));

  const tryPaths = [];
  const collectExports = (exp) => {
    if (!exp) return;
    if (typeof exp === 'string') {
      tryPaths.push(exp);
      return;
    }
    if (typeof exp === 'object') {
      const rootExp = Object.prototype.hasOwnProperty.call(exp, '.') ? exp['.'] : exp;
      if (typeof rootExp === 'string') {
        tryPaths.push(rootExp);
      } else if (rootExp && typeof rootExp === 'object') {
        for (const k of ['import', 'node', 'default', 'require']) {
          if (typeof rootExp[k] === 'string') tryPaths.push(rootExp[k]);
          else if (rootExp[k] && typeof rootExp[k] === 'object') {
            for (const sub of ['default', 'import', 'require']) {
              if (typeof rootExp[k][sub] === 'string') tryPaths.push(rootExp[k][sub]);
            }
          }
        }
      }
    }
  };

  collectExports(pkg.exports);
  if (typeof pkg.module === 'string') tryPaths.push(pkg.module);
  if (typeof pkg.main === 'string') tryPaths.push(pkg.main);
  tryPaths.push('index.js');

  for (const rel of tryPaths) {
    if (rel.includes('*')) continue;
    const candidate = path.resolve(pkgDir, rel);
    for (const full of [candidate, `${candidate}.js`, `${candidate}.mjs`, `${candidate}.cjs`, path.join(candidate, 'index.js')]) {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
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
    if (!k || !meta?.dev) continue;
    const topName = extractTopLevelPkgName(k);
    if (topName && !topLevelSet.has(topName)) devOnlyTopNames.add(topName);
  }

  for (const devPkg of devOnlyTopNames) {
    const p = path.join(outDir, ...devPkg.split('/'));
    if (fs.existsSync(p)) {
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
  const rootModules = path.resolve(opts.root, 'node_modules');
  const outDir = path.resolve(opts.out);

  if (outDir === rootModules || outDir.startsWith(`${rootModules}${path.sep}`)) {
    throw new Error(`安全拒绝：--out (${outDir}) 不得指向或位于原 node_modules (${rootModules}) 内部`);
  }
  if (!fs.existsSync(rootModules)) {
    throw new Error(`主仓 node_modules 不存在: ${rootModules}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(opts.root, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(opts.root, 'package-lock.json'), 'utf8'));

  const t0 = Date.now();
  const { topLevelPackages } = computeProdClosure(opts.root, pkg, lock);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const sameVolumeDarwin = process.platform === 'darwin'
    && fs.statSync(rootModules).dev === fs.statSync(outDir).dev;

  for (const pkgName of topLevelPackages) {
    const srcPkgDir = path.join(rootModules, ...pkgName.split('/'));
    const dstPkgDir = path.join(outDir, ...pkgName.split('/'));
    if (!fs.existsSync(srcPkgDir)) {
      throw new Error(`生产闭包包在磁盘上缺失: ${srcPkgDir}`);
    }
    copyPackageDir(srcPkgDir, dstPkgDir, { sameVolumeDarwin });
  }

  if (opts.verify) {
    verifyProjection(outDir, pkg, lock, new Set(topLevelPackages));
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
