#!/usr/bin/env node
// R356-05 / B9: 同卷极速原子目录替换与失败自动原位回滚工具（供装机脚本复用）。
// 用法: node scripts/atomic-swap-dir.mjs --src <dir> --dst <dir> --backup <dir>
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function parseCliArgs(argv) {
  const opts = { src: '', dst: '', backup: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--src' && i + 1 < argv.length) opts.src = path.resolve(argv[++i]);
    else if (arg.startsWith('--src=')) opts.src = path.resolve(arg.slice('--src='.length));
    else if (arg === '--dst' && i + 1 < argv.length) opts.dst = path.resolve(argv[++i]);
    else if (arg.startsWith('--dst=')) opts.dst = path.resolve(arg.slice('--dst='.length));
    else if (arg === '--backup' && i + 1 < argv.length) opts.backup = path.resolve(argv[++i]);
    else if (arg.startsWith('--backup=')) opts.backup = path.resolve(arg.slice('--backup='.length));
    else throw new Error(`未知参数: ${arg}`);
  }
  if (!opts.src || !opts.dst || !opts.backup) {
    throw new Error('必须同时提供 --src <dir> --dst <dir> --backup <dir>');
  }
  return opts;
}

function pathsOverlap(a, b) {
  const normA = process.platform === 'win32' ? a.toLowerCase() : a;
  const normB = process.platform === 'win32' ? b.toLowerCase() : b;
  if (normA === normB) return true;
  return normA.startsWith(`${normB}${path.sep}`) || normB.startsWith(`${normA}${path.sep}`);
}

function copyDirPreservingMetadata(srcDir, dstDir) {
  fs.mkdirSync(path.dirname(dstDir), { recursive: true });
  if (process.platform === 'darwin') {
    // macOS 优先 ditto：完整保留 .app 符号链、扩展属性与代码签名
    const res = spawnSync('ditto', [srcDir, dstDir], { encoding: 'utf8' });
    if (res.status === 0) return;
    fs.rmSync(dstDir, { recursive: true, force: true });
    throw new Error(`ditto 复制失败 (exit=${res.status}): ${(res.stderr || '').trim()}`);
  }
  fs.cpSync(srcDir, dstDir, { recursive: true, verbatimSymlinks: true });
}

function moveDirAcrossOrSameVolume(fromDir, toDir) {
  const toParent = path.dirname(toDir);
  fs.mkdirSync(toParent, { recursive: true });
  const sameDev = fs.lstatSync(fromDir).dev === fs.statSync(toParent).dev;
  if (sameDev) {
    fs.renameSync(fromDir, toDir);
    return 'rename';
  }
  copyDirPreservingMetadata(fromDir, toDir);
  fs.rmSync(fromDir, { recursive: true, force: true });
  return 'copy-remove';
}

function main() {
  const { src, dst, backup } = parseCliArgs(process.argv.slice(2));

  if (pathsOverlap(src, dst) || pathsOverlap(src, backup) || pathsOverlap(dst, backup)) {
    throw new Error(`路径互相重叠或嵌套，拒绝操作: src=${src}, dst=${dst}, backup=${backup}`);
  }

  // 1) 前置强校验：源目录必须存在且为目录，失败时绝不触碰目标目录与备份目录
  let srcStat;
  try {
    srcStat = fs.statSync(src);
  } catch {
    throw new Error(`源目录不存在: ${src}`);
  }
  if (!srcStat.isDirectory()) {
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
    copyDirPreservingMetadata(src, stageDir);

    // 3) 若目标已存在，先腾挪已有旧备份（仅成功落位后再清理），再将原 dst 备份到 backup
    if (fs.existsSync(dst)) {
      if (fs.existsSync(backup)) {
        oldBackupStash = path.join(backupParent, `.atomic-swap-oldbk-${process.pid}-${Date.now()}`);
        fs.renameSync(backup, oldBackupStash);
      }
      backupMode = moveDirAcrossOrSameVolume(dst, backup);
      backedUp = true;
    }

    // 4) 同卷毫秒级 renameSync 完成最终原子落位
    fs.renameSync(stageDir, dst);

    // 5) 成功后清理先前滞留的旧备份
    if (oldBackupStash && fs.existsSync(oldBackupStash)) {
      fs.rmSync(oldBackupStash, { recursive: true, force: true });
    }

    console.log(`[atomic-swap-dir] OK dst=${dst} backup=${backedUp ? backup : 'none'} backupMode=${backupMode}`);
  } catch (err) {
    // 任一步失败：先清理半成品 stageDir / dst，再无条件恢复原 dst 与原备份
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    if (backedUp) {
      try { fs.rmSync(dst, { recursive: true, force: true }); } catch { /* ignore */ }
      try {
        if (fs.existsSync(backup)) {
          moveDirAcrossOrSameVolume(backup, dst);
        }
      } catch (rollbackErr) {
        console.error(`[atomic-swap-dir] ROLLBACK ERROR: ${rollbackErr?.message || rollbackErr}`);
      }
    }
    if (oldBackupStash && fs.existsSync(oldBackupStash) && !fs.existsSync(backup)) {
      try { fs.renameSync(oldBackupStash, backup); } catch { /* ignore */ }
    }
    throw err;
  }
}

try {
  main();
} catch (err) {
  console.error(`[atomic-swap-dir] ERROR: ${err?.message || err}`);
  process.exit(1);
}
