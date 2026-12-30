#!/usr/bin/env node
// R356-05 / B9: 同卷极速原子目录替换与失败自动原位回滚工具（供装机脚本复用）。
// 用法: node scripts/atomic-swap-dir.mjs --src <dir> --dst <dir> --backup <dir>
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WIN_RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function requireNonEmptyValue(flag, raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${flag} 必须提供非空路径`);
  }
  return raw.trim();
}

function parseCliArgs(argv) {
  const opts = { src: '', dst: '', backup: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--src') {
      if (i + 1 >= argv.length) throw new Error('--src 缺少路径参数');
      opts.src = path.resolve(requireNonEmptyValue('--src', argv[++i]));
    } else if (arg.startsWith('--src=')) {
      opts.src = path.resolve(requireNonEmptyValue('--src', arg.slice('--src='.length)));
    } else if (arg === '--dst') {
      if (i + 1 >= argv.length) throw new Error('--dst 缺少路径参数');
      opts.dst = path.resolve(requireNonEmptyValue('--dst', argv[++i]));
    } else if (arg.startsWith('--dst=')) {
      opts.dst = path.resolve(requireNonEmptyValue('--dst', arg.slice('--dst='.length)));
    } else if (arg === '--backup') {
      if (i + 1 >= argv.length) throw new Error('--backup 缺少路径参数');
      opts.backup = path.resolve(requireNonEmptyValue('--backup', argv[++i]));
    } else if (arg.startsWith('--backup=')) {
      opts.backup = path.resolve(requireNonEmptyValue('--backup', arg.slice('--backup='.length)));
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!opts.src || !opts.dst || !opts.backup) {
    throw new Error('必须同时提供 --src <dir> --dst <dir> --backup <dir>');
  }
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

export function pathsOverlap(a, b) {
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

function copyEntryPreservingMetadata(srcPath, dstPath) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  const srcLstat = fs.lstatSync(srcPath);
  if (srcLstat.isSymbolicLink()) {
    const linkTarget = fs.readlinkSync(srcPath);
    try {
      fs.symlinkSync(linkTarget, dstPath);
      return;
    } catch (err) {
      try { fs.rmSync(dstPath, { recursive: true, force: true }); } catch { /* ignore */ }
      throw err;
    }
  }
  if (process.platform === 'darwin') {
    // macOS 优先 ditto：完整保留 .app 符号链、扩展属性与代码签名
    const res = spawnSync('ditto', [srcPath, dstPath], { encoding: 'utf8' });
    if (res.status === 0) return;
    try { fs.rmSync(dstPath, { recursive: true, force: true }); } catch { /* ignore */ }
    throw new Error(`ditto 复制失败 (exit=${res.status}): ${(res.stderr || '').trim()}`);
  }
  try {
    fs.cpSync(srcPath, dstPath, { recursive: true, verbatimSymlinks: true });
  } catch (err) {
    try { fs.rmSync(dstPath, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function moveEntryAcrossOrSameVolume(fromPath, toPath, { onBackupReady } = {}) {
  const toParent = path.dirname(toPath);
  fs.mkdirSync(toParent, { recursive: true });
  const sameDev = fs.lstatSync(fromPath).dev === fs.statSync(toParent).dev;
  if (sameDev) {
    try {
      renameWithRetry(fromPath, toPath);
      onBackupReady?.();
      return 'rename';
    } catch (err) {
      if (err?.code !== 'EXDEV') throw err;
    }
  }
  copyEntryPreservingMetadata(fromPath, toPath);
  // 跨卷复制完成即刻通知外层标记备份就绪：后续 rmSync(fromPath) 若失败或半残，可从完整备份自动回滚恢复
  onBackupReady?.();
  fs.rmSync(fromPath, { recursive: true, force: true });
  return 'copy-remove';
}

function main() {
  const { src, dst, backup } = parseCliArgs(process.argv.slice(2));

  for (const [label, val] of [['--src', src], ['--dst', dst], ['--backup', backup]]) {
    if (isFilesystemRoot(val) || isFilesystemRoot(canonicalizePath(val))) {
      throw new Error(`安全拒绝：${label} (${val}) 不得为文件系统根目录`);
    }
  }

  if (pathsOverlap(src, dst) || pathsOverlap(src, backup) || pathsOverlap(dst, backup)) {
    throw new Error(`路径互相重叠或嵌套，拒绝操作: src=${src}, dst=${dst}, backup=${backup}`);
  }

  // 1) 前置强校验：使用 lstatSync 拒绝不存在、软链或非目录的 --src，绝不触碰 dst/backup
  let srcLstat;
  try {
    srcLstat = fs.lstatSync(src);
  } catch {
    throw new Error(`源目录不存在: ${src}`);
  }
  if (srcLstat.isSymbolicLink()) {
    throw new Error(`安全拒绝：源路径不得为符号链接: ${src}`);
  }
  if (!srcLstat.isDirectory()) {
    throw new Error(`源路径不是目录: ${src}`);
  }

  const dstParent = path.dirname(dst);
  const backupParent = path.dirname(backup);
  fs.mkdirSync(dstParent, { recursive: true });
  fs.mkdirSync(backupParent, { recursive: true });

  // 2) 先将源目录完整复制到与 dst 同父目录（同卷）的临时暂存目录；此阶段失败零触碰原 dst
  const stageDir = path.join(dstParent, `.atomic-swap-stage-${process.pid}-${Date.now()}`);
  let oldBackupStash = null;
  let backedUp = false;
  let backupMode = 'none';

  try {
    copyEntryPreservingMetadata(src, stageDir);

    // 3) 若目标存在（含悬空软链），先腾挪已有旧备份（仅成功落位后再清理），再将原 dst 备份到 backup
    if (existsIncludingSymlink(dst)) {
      if (existsIncludingSymlink(backup)) {
        oldBackupStash = path.join(backupParent, `.atomic-swap-oldbk-${process.pid}-${Date.now()}`);
        moveEntryAcrossOrSameVolume(backup, oldBackupStash);
      }
      backupMode = moveEntryAcrossOrSameVolume(dst, backup, {
        onBackupReady: () => { backedUp = true; },
      });
    }

    // 4) 同卷毫秒级 rename 完成最终原子落位（遇 EXDEV 自动降级跨卷复制）
    try {
      renameWithRetry(stageDir, dst);
    } catch (err) {
      if (err?.code === 'EXDEV') {
        copyEntryPreservingMetadata(stageDir, dst);
        fs.rmSync(stageDir, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  } catch (err) {
    // 任一步失败：清理半成品 stageDir / dst，并无条件从完整 backup 原位回滚 dst，同时恢复 oldBackupStash
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    if (backedUp) {
      try { fs.rmSync(dst, { recursive: true, force: true }); } catch { /* ignore */ }
      try {
        if (existsIncludingSymlink(backup)) {
          moveEntryAcrossOrSameVolume(backup, dst);
        }
      } catch (rollbackErr) {
        console.error(`[atomic-swap-dir] ROLLBACK ERROR: ${rollbackErr?.message || rollbackErr}`);
      }
    }
    if (oldBackupStash && existsIncludingSymlink(oldBackupStash)) {
      try {
        if (!existsIncludingSymlink(backup)) {
          moveEntryAcrossOrSameVolume(oldBackupStash, backup);
        } else {
          fs.rmSync(oldBackupStash, { recursive: true, force: true });
        }
      } catch { /* ignore */ }
    }
    throw err;
  }

  // 5) 提交后独立清理先前滞留的旧备份：失败仅告警，绝不回滚已成功落位的 dst
  if (oldBackupStash && existsIncludingSymlink(oldBackupStash)) {
    try {
      fs.rmSync(oldBackupStash, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (cleanupErr) {
      console.error(`[atomic-swap-dir] WARNING: 旧备份暂存清理失败 (${oldBackupStash}): ${cleanupErr?.message || cleanupErr}`);
    }
  }

  console.log(`[atomic-swap-dir] OK dst=${dst} backup=${backedUp ? backup : 'none'} backupMode=${backupMode}`);
}

function canonicalEntryPath(p) {
  let resolved;
  try {
    resolved = fs.realpathSync.native(path.resolve(p));
  } catch {
    resolved = path.resolve(p);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const isMainEntry = Boolean(
  process.argv[1] && canonicalEntryPath(process.argv[1]) === canonicalEntryPath(fileURLToPath(import.meta.url)),
);
if (isMainEntry) {
  try {
    main();
  } catch (err) {
    console.error(`[atomic-swap-dir] ERROR: ${err?.message || err}`);
    process.exit(1);
  }
}
