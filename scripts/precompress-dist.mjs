// r398 M1: 构建期文本静态资源预压缩（默认仅生成 .br q11，CGUI_PRECOMPRESS_GZIP=1 时同步生成 .gz l9）。
// 零第三方依赖，跳过符号链接、根 index.html、已压缩资源与 <1024 B 小文件，原子写盘且仅保留严格缩小产物。
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, gzip, constants as zlibConstants } from 'node:zlib';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const PRECOMPRESS_MIN_BYTES = 1024;
export const PRECOMPRESS_TEXT_EXTS = Object.freeze(new Set(['.js', '.css', '.svg', '.html']));
export const PRECOMPRESS_SKIP_EXTS = Object.freeze(new Set([
  '.woff2', '.woff', '.ttf', '.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.ico', '.br', '.gz',
]));

let tmpSeq = 0;

async function atomicRename(tmpPath, targetPath) {
  const maxAttempts = process.platform === 'win32' ? 6 : 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fs.rename(tmpPath, targetPath);
      return;
    } catch (err) {
      const retryable = err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES';
      if (!retryable || attempt === maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, 20 * attempt));
    }
  }
}

async function atomicWriteFile(targetPath, data) {
  tmpSeq += 1;
  const tmpPath = `${targetPath}.tmp-${process.pid}-${tmpSeq}`;
  try {
    await fs.writeFile(tmpPath, data);
    await atomicRename(tmpPath, targetPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function removeIfExists(filePath) {
  try {
    const lst = await fs.lstat(filePath);
    if (lst.isFile() || lst.isSymbolicLink()) {
      await fs.unlink(filePath);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

async function collectCandidateFiles(rootDir, currentDir = rootDir, out = []) {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const fullPath = path.join(currentDir, ent.name);
    let lst;
    try {
      lst = await fs.lstat(fullPath);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      await collectCandidateFiles(rootDir, fullPath, out);
      continue;
    }
    if (!lst.isFile()) continue;
    const relPosix = path.relative(rootDir, fullPath).replace(/\\/g, '/');
    out.push({ fullPath, relPosix, size: lst.size });
  }
  return out;
}

/**
 * 对构建输出目录执行预压缩。
 * @param {string} distDir 构建输出根目录（通常为 client/dist）
 * @param {object} [options]
 * @param {boolean} [options.gzip] 是否同时生成 .gz（默认读 CGUI_PRECOMPRESS_GZIP === '1'）
 * @param {number} [options.minBytes] 最小预压原文件字节数（默认 1024）
 * @param {number} [options.brotliQuality] Brotli 压缩质量（默认 11）
 * @param {number} [options.gzipLevel] Gzip 压缩级别（默认 9）
 * @param {number} [options.concurrency] 并行压缩数
 */
export async function precompressDist(distDir, options = {}) {
  const resolvedDist = path.resolve(distDir);
  const enableGzip = options.gzip !== undefined
    ? Boolean(options.gzip)
    : process.env.CGUI_PRECOMPRESS_GZIP === '1';
  const minBytes = Number.isInteger(options.minBytes) && options.minBytes >= 0
    ? options.minBytes
    : PRECOMPRESS_MIN_BYTES;
  const brotliQuality = Number.isInteger(options.brotliQuality) ? options.brotliQuality : 11;
  const gzipLevel = Number.isInteger(options.gzipLevel) ? options.gzipLevel : 9;
  const cpuCount = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : (os.cpus()?.length || 2);
  const concurrency = Math.max(1, Math.min(options.concurrency || 4, cpuCount));

  const summary = {
    distDir: resolvedDist,
    enableGzip,
    scanned: 0,
    brotliWritten: 0,
    gzipWritten: 0,
    skipped: 0,
    bytesRaw: 0,
    bytesBrotli: 0,
    bytesGzip: 0,
  };

  let rootStat;
  try {
    rootStat = await fs.lstat(resolvedDist);
  } catch (err) {
    if (err?.code === 'ENOENT') return summary;
    throw err;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return summary;

  const allFiles = await collectCandidateFiles(resolvedDist);
  const jobs = [];

  for (const item of allFiles) {
    const ext = path.extname(item.relPosix).toLowerCase();
    if (ext === '.br' || ext === '.gz') continue;

    summary.scanned += 1;
    const isRootIndex = item.relPosix.toLowerCase() === 'index.html';
    if (
      isRootIndex
      || PRECOMPRESS_SKIP_EXTS.has(ext)
      || !PRECOMPRESS_TEXT_EXTS.has(ext)
      || item.size < minBytes
    ) {
      summary.skipped += 1;
      await removeIfExists(`${item.fullPath}.br`);
      await removeIfExists(`${item.fullPath}.gz`);
      continue;
    }

    jobs.push(item);
  }

  let cursor = 0;
  async function worker() {
    for (;;) {
      const idx = cursor;
      cursor += 1;
      if (idx >= jobs.length) return;
      const item = jobs[idx];
      const raw = await fs.readFile(item.fullPath);
      if (raw.length < minBytes) {
        summary.skipped += 1;
        await removeIfExists(`${item.fullPath}.br`);
        await removeIfExists(`${item.fullPath}.gz`);
        continue;
      }

      summary.bytesRaw += raw.length;
      const brTarget = `${item.fullPath}.br`;
      const gzTarget = `${item.fullPath}.gz`;

      const brBuf = await brotliCompressAsync(raw, {
        params: {
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_QUALITY]: brotliQuality,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      });
      if (brBuf.length > 0 && brBuf.length < raw.length) {
        await atomicWriteFile(brTarget, brBuf);
        summary.brotliWritten += 1;
        summary.bytesBrotli += brBuf.length;
      } else {
        await removeIfExists(brTarget);
      }

      if (enableGzip) {
        const gzBuf = await gzipAsync(raw, { level: gzipLevel });
        if (gzBuf.length > 0 && gzBuf.length < raw.length) {
          await atomicWriteFile(gzTarget, gzBuf);
          summary.gzipWritten += 1;
          summary.bytesGzip += gzBuf.length;
        } else {
          await removeIfExists(gzTarget);
        }
      } else {
        await removeIfExists(gzTarget);
      }
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(concurrency, Math.max(1, jobs.length)); i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  return summary;
}

export function isDirectCliInvocation(
  argv1,
  metaUrl,
  { platform = process.platform, realpath = realpathSync } = {},
) {
  if (typeof argv1 !== 'string' || !argv1 || typeof metaUrl !== 'string' || !metaUrl) {
    return false;
  }
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  let scriptPath;
  try {
    if (metaUrl.startsWith('file:')) {
      try {
        scriptPath = fileURLToPath(metaUrl, { windows: platform === 'win32' });
      } catch {
        scriptPath = fileURLToPath(metaUrl);
      }
      if (platform === 'win32' && /^\/[a-zA-Z]:[\\/]/.test(scriptPath)) {
        scriptPath = scriptPath.slice(1).replace(/\//g, '\\');
      }
    } else {
      scriptPath = metaUrl;
    }
  } catch {
    return false;
  }
  const resolveCanonical = (raw) => {
    const resolved = pathMod.resolve(raw);
    try {
      const real = typeof realpath === 'function' ? realpath(resolved) : resolved;
      return typeof real === 'string' && real ? pathMod.resolve(real) : resolved;
    } catch {
      return resolved;
    }
  };
  const left = resolveCanonical(argv1);
  const right = resolveCanonical(scriptPath);
  if (platform === 'win32') {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

if (isDirectCliInvocation(process.argv[1], import.meta.url)) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const targetDir = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(repoRoot, 'client', 'dist');
  precompressDist(targetDir)
    .then((res) => {
      const kb = (n) => `${(n / 1024).toFixed(1)} KiB`;
      console.log(
        `[precompress-dist] scanned=${res.scanned} br=${res.brotliWritten} (${kb(res.bytesBrotli)}) `
        + `gz=${res.gzipWritten}${res.enableGzip ? ` (${kb(res.bytesGzip)})` : ' (disabled)'} raw=${kb(res.bytesRaw)}`,
      );
    })
    .catch((err) => {
      console.error('[precompress-dist] failed:', err?.message || err);
      process.exit(1);
    });
}
