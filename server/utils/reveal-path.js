import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const execFileP = promisify(execFile);
const ILLEGAL_PATH_RE = /[\x00-\x1f\x7f"]/;
const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:\\$/;

/**
 * 构造在系统文件管理器中定位/打开目标路径的命令规格（纯函数，便于单测）。
 *
 * - win32: 用 path.win32.resolve 规范反斜杠；盘符根（如 C:\）或 openDirOnly 时直接打开目录，
 *   其余剥离末尾反斜杠并以 `/select,"<target>"` + `windowsVerbatimArguments: true` 传给 explorer，
 *   避免路径含空格或逗号时被 explorer 按逗号拆错或被 Node CRT 规则加错引号。
 * - darwin: `open -R <target>`（openDirOnly 时 `open <target>`）。
 * - linux/其他: `xdg-open <dir>`（文件则取 posix dirname）。
 */
export function buildRevealSpec(
  targetPath,
  { isDir = false, openDirOnly = false, platform = process.platform, timeout = 10000 } = {},
) {
  if (typeof targetPath !== 'string' || targetPath.length === 0 || ILLEGAL_PATH_RE.test(targetPath)) {
    throw new Error('非法路径：目标路径为空或包含控制字符/双引号');
  }
  if (platform !== 'win32' && targetPath.startsWith('-')) {
    throw new Error('非法路径：非 Windows 目标路径不得以 - 开头');
  }

  if (platform === 'win32') {
    const resolved = path.win32.resolve(targetPath);
    if (openDirOnly || WIN_DRIVE_ROOT_RE.test(resolved)) {
      return { cmd: 'explorer', args: [resolved], execOpts: { timeout } };
    }
    const clean = resolved.replace(/\\+$/, '');
    return {
      cmd: 'explorer',
      args: [`/select,"${clean}"`],
      execOpts: { timeout, windowsVerbatimArguments: true },
    };
  }

  if (platform === 'darwin') {
    return {
      cmd: 'open',
      args: openDirOnly ? [targetPath] : ['-R', targetPath],
      execOpts: { timeout },
    };
  }

  return {
    cmd: 'xdg-open',
    args: [isDir || openDirOnly ? targetPath : path.posix.dirname(targetPath)],
    execOpts: { timeout },
  };
}

/**
 * 在系统文件管理器中定位或打开目标路径。
 * Windows 下 explorer.exe 即使成功也常以非零退出码（如 1）结束，仅传播 ENOENT 等 spawn 失败；
 * 非 Windows 平台异常原样向上抛出。
 */
export async function revealInFileManager(
  targetPath,
  { isDir = false, openDirOnly = false, platform = process.platform, timeout = 10000, execImpl = null } = {},
) {
  const { cmd, args, execOpts } = buildRevealSpec(targetPath, { isDir, openDirOnly, platform, timeout });
  const run = execImpl || execFileP;
  try {
    await run(cmd, args, execOpts);
  } catch (err) {
    if (platform === 'win32') {
      const isSpawnError = typeof err?.code === 'string' && !Number.isInteger(err?.status);
      if (!isSpawnError) return;
    }
    throw err;
  }
}
