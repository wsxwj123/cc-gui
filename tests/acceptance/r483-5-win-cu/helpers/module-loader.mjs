import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(HERE, '..');
export const WORKTREE = process.env.R483_WORKTREE || path.resolve(SUITE_DIR, '..', '..', '..');

const moduleCache = new Map();

/**
 * 动态加载工作树中的公开导出模块（兼容 CJS 与 ESM）。
 * 若模块尚不存在，抛出原始模块解析错误，仅影响依赖该模块的用例。
 */
export async function loadModule(relPath) {
  if (moduleCache.has(relPath)) return moduleCache.get(relPath);
  const abs = path.join(WORKTREE, relPath);
  const mod = await import(pathToFileURL(abs).href);
  const merged = (mod.default && typeof mod.default === 'object')
    ? { ...mod.default, ...mod }
    : { ...mod };
  moduleCache.set(relPath, merged);
  return merged;
}

/**
 * 断言公开导出函数存在，缺失时给出明确契约失败信息。
 */
export function requireExport(mod, name, modulePath) {
  const val = mod?.[name];
  if (val === undefined) {
    throw new Error(`公开导出缺失: ${modulePath} 未导出 ${name}`);
  }
  return val;
}

/**
 * 在套件隔离临时目录下创建一次性子目录，返回路径及清理函数。
 */
export function makeTempDir(prefix = 'r483-') {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR)
    ? process.env.TMPDIR
    : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, prefix));
  return {
    dir,
    cleanup() {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}
