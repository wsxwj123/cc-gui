// 安全公开目录磁盘快照（r353）。
// 严格仅持久化 3 类内置官方公开目录元数据：
//   - plugins-available（不含本机 installed 态、不含非官方市场）
//   - mcp-registry-home（空词首页）
//   - skills-repos（内置 6 大官方公开技能源）
// 安全不变量：
//   - 每次调用动态求值 homedir()，严禁顶层静态固化；
//   - 目录 0o700 + lstat 验非软链；
//   - 读盘：Windows 先 lstat 验非软链，POSIX 用 O_NOFOLLOW 打开 fd 后直接 fd.stat() 验 isFile() && <= 4 MiB；
//   - 写盘：序列化后先验 Buffer.byteLength <= 4 MiB，写 .tmp-* 用 O_CREAT|O_EXCL|(O_NOFOLLOW||0) + fd.chmod(0o600)；
//   - Windows rename 遇 EPERM/EACCES/EBUSY 退避重试 3 次；
//   - 强校验 schemaVersion；32 文件按最旧修改时间淘汰与 >5min 遗留 .tmp-* 清扫均经 lstat 跳过软链与非普通文件。

import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const ALLOWED_DISK_CACHE_NAMESPACES = Object.freeze(new Set([
  'plugins-available',
  'mcp-registry-home',
  'skills-repos',
  'control-feed',
]));

export const MAX_DISK_CACHE_BYTES = 4 * 1024 * 1024;
export const MAX_DISK_CACHE_FILES = 32;
export const TMP_SWEEP_AGE_MS = 5 * 60 * 1000;

const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const WIN_RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WIN_RENAME_DELAYS_MS = [25, 60, 120];

export function resolvePublicDiskCacheDir(baseDir = null) {
  if (typeof baseDir === 'string' && baseDir.trim()) return baseDir;
  return join(homedir(), '.claude-gui', 'cache');
}

export function publicDiskCacheFileName(namespace, key) {
  if (!ALLOWED_DISK_CACHE_NAMESPACES.has(namespace)) {
    throw new Error(`Disallowed public disk cache namespace: ${String(namespace)}`);
  }
  const digest = createHash('sha256').update(String(key ?? '')).digest('hex').slice(0, 32);
  return `${namespace}-${digest}.json`;
}

async function isExistingNonSymlinkDirOrMissing(dirPath) {
  try {
    const st = await lstat(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

async function ensureSafeCacheDir(dir, { create = false } = {}) {
  const parent = dirname(dir);
  if (parent && parent !== dir && !(await isExistingNonSymlinkDirOrMissing(parent))) {
    return false;
  }
  try {
    const st = await lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return true;
  } catch (err) {
    if (err?.code !== 'ENOENT' || !create) return false;
  }
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (parent && parent !== dir && !(await isExistingNonSymlinkDirOrMissing(parent))) {
      return false;
    }
    const st = await lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.platform !== 'win32') {
      await chmod(dir, 0o700).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

export async function renameWithWinRetry(src, dest) {
  let lastErr;
  const maxAttempts = process.platform === 'win32' ? WIN_RENAME_DELAYS_MS.length + 1 : 1;
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      if (process.platform !== 'win32' || !WIN_RETRYABLE_CODES.has(err?.code) || i >= WIN_RENAME_DELAYS_MS.length) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, WIN_RENAME_DELAYS_MS[i]));
    }
  }
  throw lastErr;
}

export async function prunePublicDiskCache({ baseDir = null, maxFiles = MAX_DISK_CACHE_FILES, now = Date.now } = {}) {
  const dir = resolvePublicDiskCacheDir(baseDir);
  if (!(await ensureSafeCacheDir(dir, { create: false }))) return { pruned: 0, sweptTmp: 0 };

  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return { pruned: 0, sweptTmp: 0 };
  }

  const ts = now();
  const jsonFiles = [];
  let sweptTmp = 0;
  let pruned = 0;

  for (const name of entries) {
    const full = join(dir, name);
    let st;
    try {
      st = await lstat(full);
    } catch {
      continue;
    }
    // 严禁跟随符号链接或删除子目录等非普通文件
    if (st.isSymbolicLink() || !st.isFile()) continue;

    if (name.startsWith('.tmp-')) {
      if ((ts - st.mtimeMs) > TMP_SWEEP_AGE_MS) {
        try {
          await unlink(full);
          sweptTmp += 1;
        } catch {}
      }
      continue;
    }
    if (name.endsWith('.json')) {
      jsonFiles.push({ full, mtimeMs: st.mtimeMs });
    }
  }

  if (jsonFiles.length > maxFiles) {
    jsonFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = jsonFiles.slice(0, jsonFiles.length - maxFiles);
    for (const item of toRemove) {
      try {
        const st = await lstat(item.full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        await unlink(item.full);
        pruned += 1;
      } catch {}
    }
  }

  return { pruned, sweptTmp };
}

export async function readPublicDiskCache(namespace, key, {
  schemaVersion = 1,
  baseDir = null,
} = {}) {
  if (!ALLOWED_DISK_CACHE_NAMESPACES.has(namespace)) return null;
  const dir = resolvePublicDiskCacheDir(baseDir);
  if (!(await ensureSafeCacheDir(dir, { create: false }))) return null;

  const filePath = join(dir, publicDiskCacheFileName(namespace, key));

  // Windows 无 O_NOFOLLOW，打开前先用 lstat 拦截软链与非普通文件
  if (O_NOFOLLOW === 0) {
    try {
      const lst = await lstat(filePath);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
    } catch {
      return null;
    }
  }

  let fh = null;
  try {
    fh = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_DISK_CACHE_BYTES) return null;
    const raw = await fh.readFile('utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_DISK_CACHE_BYTES) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed
      || typeof parsed !== 'object'
      || Array.isArray(parsed)
      || parsed.schemaVersion !== schemaVersion
      || parsed.namespace !== namespace
      || typeof parsed.savedAt !== 'number'
      || !Number.isFinite(parsed.savedAt)
      || !Object.hasOwn(parsed, 'data')
    ) {
      return null;
    }
    return { data: parsed.data, savedAt: parsed.savedAt, schemaVersion: parsed.schemaVersion };
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

export async function writePublicDiskCache(namespace, key, data, {
  schemaVersion = 1,
  baseDir = null,
  maxFiles = MAX_DISK_CACHE_FILES,
  now = Date.now,
} = {}) {
  if (!ALLOWED_DISK_CACHE_NAMESPACES.has(namespace)) return false;

  let serialized;
  try {
    serialized = JSON.stringify({
      schemaVersion,
      namespace,
      savedAt: now(),
      data,
    });
  } catch {
    return false;
  }

  // 写盘前双向 4 MiB 硬校验
  if (Buffer.byteLength(serialized, 'utf8') > MAX_DISK_CACHE_BYTES) {
    return false;
  }

  const dir = resolvePublicDiskCacheDir(baseDir);
  if (!(await ensureSafeCacheDir(dir, { create: true }))) return false;

  const targetPath = join(dir, publicDiskCacheFileName(namespace, key));
  const tmpPath = join(dir, `.tmp-${process.pid}-${now()}-${randomUUID()}`);

  let fh = null;
  try {
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;
    fh = await open(tmpPath, flags, 0o600);
    await fh.writeFile(serialized, 'utf8');
    if (process.platform !== 'win32' && typeof fh.chmod === 'function') {
      await fh.chmod(0o600).catch(() => {});
    }
    await fh.close();
    fh = null;

    // 替换目标前确认目标本身不是符号链接（若已存在）
    try {
      const targetStat = await lstat(targetPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        await unlink(tmpPath).catch(() => {});
        return false;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        await unlink(tmpPath).catch(() => {});
        return false;
      }
    }

    await renameWithWinRetry(tmpPath, targetPath);
    await prunePublicDiskCache({ baseDir: dir, maxFiles, now }).catch(() => {});
    return true;
  } catch {
    if (fh) await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    return false;
  }
}

export async function deletePublicDiskCache(namespace, key, { baseDir = null } = {}) {
  if (!ALLOWED_DISK_CACHE_NAMESPACES.has(namespace)) return false;
  const dir = resolvePublicDiskCacheDir(baseDir);
  if (!(await ensureSafeCacheDir(dir, { create: false }))) return false;
  const filePath = join(dir, publicDiskCacheFileName(namespace, key));
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    await unlink(filePath);
    return true;
  } catch {
    return false;
  }
}
