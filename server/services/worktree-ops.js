// r300: 共享 Git Worktree 服务层（从 routes/worktree.js 抽取，供 worktree 路由与自动化引擎共同复用）。
// 全部仓库命令经 services/launch-gate.js 的 gitIn 执行，参数统一使用 '--' 隔断，严禁拼接 shell。
import path, { join, dirname, basename, resolve as pathResolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { mkdir, stat, lstat, realpath, rm, open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  isPathInside,
  isPathInsideWith,
  checkWorkspacePath,
  resolveProjectDirName,
  stripWin32LongPrefix,
  isWindowsNetworkPath,
  realpathNative,
} from '../utils/safe-path.js';
import { gitIn } from './launch-gate.js';
import { isWorkspaceTrusted, isDirectoryDirectlyTrusted, recordTrustedManagedWorktree } from './workspace-trust.js';

export const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

const WORKTREE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_DEVICES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);
const DOT_GIT_FILE_MAX_BYTES = 8 * 1024;
const SMALL_FILE_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0) | (fsConstants.O_NOFOLLOW || 0);
const UNSAFE_BRANCH_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\u2018-\u201b\ufeff\s~^:?*[\\`$"';|&<>()!{}]/;
const UNSAFE_PATH_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\r\n\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\u2018-\u201b\ufeff]/;
const CMD_SPECIAL_CHARS_RE = /[&|<>^%]/;
const PATH_BUSY_ERR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const PATH_BUSY_MSG_RE = /Permission denied|Device or resource busy|Directory not empty|Unlink of file .* failed|Resource temporarily unavailable|being used by another process/i;

/**
 * 严格校验显式传入的 Worktree 名称（不做 trim）：
 * 仅允许 [A-Za-z0-9][A-Za-z0-9._-]{0,63}，拒绝 '..'、尾点、'.lock' 与 Windows 保留设备名及其 '.*' 变体。
 */
export function isValidWorktreeName(name) {
  if (typeof name !== 'string' || !WORKTREE_NAME_RE.test(name)) return false;
  if (name.includes('..')) return false;
  if (name.endsWith('.')) return false;
  if (/\.lock$/i.test(name)) return false;
  const stem = name.split('.')[0].toUpperCase();
  if (WINDOWS_RESERVED_DEVICES.has(stem)) return false;
  return true;
}

/**
 * 按服务端本地时间生成冲突安全 Worktree 名称：wt-YYYYMMDD-HHmmss-<4位随机hex>。
 */
export function generateWorktreeName(now = new Date()) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const y = now.getFullYear();
  const m = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const mm = pad2(now.getMinutes());
  const ss = pad2(now.getSeconds());
  const rand = randomBytes(2).toString('hex');
  return `wt-${y}${m}${d}-${hh}${mm}${ss}-${rand}`;
}

export function isUnsafeNetworkOrDevicePath(p, platform = process.platform) {
  if (typeof p !== 'string' || !p) return true;
  if (p.includes('\0')) return true;
  if (platform === 'win32') {
    if (isUnsafeWinNetworkPath(p, platform)) return true;
    // 放行 Windows 合法本地盘符长路径前缀 \\?\C:\...，拦截其余 \\ 与 // 形态
    return (/^\\\\/.test(p) || /^\/\//.test(p)) && !/^\\\\\?\\[A-Za-z]:[\\/]/i.test(p);
  }
  return /^\\\\/.test(p) || /^\/\//.test(p);
}

/**
 * 对可能叶目录已不存在的路径执行「最近存在祖先 realpath + 拼接缺失尾段 + normPath」规范化。
 * 彻底消除 macOS /var <-> /private/var、/tmp <-> /private/tmp 等软链祖先失配。
 */
export async function canonicalizePathWithMissingTail(
  p,
  { platform = process.platform, realpathFn = null } = {},
) {
  if (typeof p !== 'string' || !p) return '';
  if (isUnsafeNetworkOrDevicePath(p, platform)) return '';
  const segs = p.split(/[\\/]+/);
  if (segs.some((seg) => seg === '.' || seg === '..')) return '';
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const rawResolved = platform === 'win32'
    ? pathMod.resolve(stripWin32LongPrefix(p).replace(/\//g, '\\'))
    : pathMod.resolve(p.replace(/\\/g, '/'));
  const rp = realpathFn || (platform === 'win32' ? realpathNative : realpath);

  const missingTail = [];
  let cur = rawResolved;
  let realBase = null;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const resolved = await rp(cur);
      realBase = platform === 'win32' ? stripWin32LongPrefix(resolved) : resolved;
      break;
    } catch {
      const parent = pathMod.dirname(cur);
      if (parent === cur) break;
      const base = pathMod.basename(cur);
      if (base) missingTail.unshift(base);
      cur = parent;
    }
  }
  const combined = realBase
    ? (missingTail.length ? pathMod.join(realBase, ...missingTail) : realBase)
    : rawResolved;
  return normPath(combined, platform);
}

/**
 * 目录边界判定：candidateCwd 是否等于 wtPath 或位于其任意子目录下（杜绝 wt-1 误命中 wt-10）。
 */
export async function isSameOrSubWorktreePath(
  candidateCwd,
  wtPath,
  { platform = process.platform, realpathFn = null } = {},
) {
  if (typeof candidateCwd !== 'string' || !candidateCwd || typeof wtPath !== 'string' || !wtPath) return false;
  if (isUnsafeNetworkOrDevicePath(candidateCwd, platform) || isUnsafeNetworkOrDevicePath(wtPath, platform)) {
    return false;
  }
  const [normCand, normWt] = await Promise.all([
    canonicalizePathWithMissingTail(candidateCwd, { platform, realpathFn }),
    canonicalizePathWithMissingTail(wtPath, { platform, realpathFn }),
  ]);
  if (!normCand || !normWt) return false;
  if (normCand === normWt) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = normWt.endsWith(sep) ? normWt : `${normWt}${sep}`;
  return normCand.startsWith(prefix);
}

async function readSmallRegularFile(filePath, maxBytes = DOT_GIT_FILE_MAX_BYTES, { lstatFn = lstat } = {}) {
  // 显式 lstat 拒绝符号链接（兼容 Windows 无 O_NOFOLLOW 语义），再以 O_NONBLOCK | O_NOFOLLOW 打开并用 fh.stat() 二次复核
  let preSt;
  try {
    preSt = await lstatFn(filePath);
  } catch {
    return null;
  }
  if (preSt.isSymbolicLink() || !preSt.isFile() || preSt.size > maxBytes) return null;
  let fh;
  try {
    fh = await open(filePath, SMALL_FILE_OPEN_FLAGS);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    const chunks = [];
    let total = 0;
    for (let want = st.size + 1; total <= maxBytes; want = 4096) {
      const buf = Buffer.allocUnsafe(Math.min(want, maxBytes + 1 - total));
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      chunks.push(buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) return null;
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * r333 / r371: 纯 FS 双向互指详检（零 git 子进程）：
 * - 校验 wtEntryDir/.git 为普通文件（拒软链）且 gitdir 指向 expectedMainRoot/.git/worktrees/<id>，
 *   并且该 worktree 管理目录下的反向 gitdir 文件（经 lstat 拒软链）回指 wtEntryDir/.git；
 * - 精确区分 `untrusted`（软链/目录/指向外部或他仓目标/反向指针异常）与 `broken_gitfile`（.git 缺失或普通 gitfile 指向 ENOENT 损坏目标）。
 */
export async function inspectWorktreeBidirectionalPointer(
  wtEntryDir,
  expectedMainRoot,
  { platform = process.platform, realpathFn = null, lstatFn = lstat } = {},
) {
  if (typeof wtEntryDir !== 'string' || !wtEntryDir || typeof expectedMainRoot !== 'string' || !expectedMainRoot) {
    return { ok: false, kind: 'untrusted' };
  }
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const rp = realpathFn || (platform === 'win32' ? realpathNative : realpath);
  const safeReal = async (target) => {
    const res = await rp(target);
    return platform === 'win32' ? stripWin32LongPrefix(res) : res;
  };
  try {
    const dotGit = pathMod.join(wtEntryDir, '.git');
    let dotGitSt;
    try {
      dotGitSt = await lstatFn(dotGit);
    } catch (err) {
      return { ok: false, kind: err?.code === 'ENOENT' ? 'broken_gitfile' : 'untrusted' };
    }
    if (dotGitSt.isSymbolicLink() || !dotGitSt.isFile() || dotGitSt.size > DOT_GIT_FILE_MAX_BYTES) {
      return { ok: false, kind: 'untrusted' };
    }
    const content = await readSmallRegularFile(dotGit, DOT_GIT_FILE_MAX_BYTES, { lstatFn });
    if (content === null) return { ok: false, kind: 'untrusted' };
    const firstLine = content.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0];
    const m = /^gitdir:\s*(.+)$/.exec(firstLine);
    if (!m || !m[1].trim()) return { ok: false, kind: 'broken_gitfile' };
    const rawTarget = m[1].trim();
    if (isUnsafeNetworkOrDevicePath(rawTarget, platform)) {
      return { ok: false, kind: 'untrusted' };
    }

    const resolvedGitDir = pathMod.resolve(wtEntryDir, rawTarget);
    let gitDirStat;
    try {
      gitDirStat = await lstatFn(resolvedGitDir);
    } catch (err) {
      return { ok: false, kind: err?.code === 'ENOENT' ? 'broken_gitfile' : 'untrusted' };
    }
    if (gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) return { ok: false, kind: 'untrusted' };
    const realGitDir = await safeReal(resolvedGitDir);

    const parentName = pathMod.basename(pathMod.dirname(realGitDir)).toLowerCase();
    const grandParentName = pathMod.basename(pathMod.dirname(pathMod.dirname(realGitDir))).toLowerCase();
    if (parentName !== 'worktrees' || grandParentName !== '.git') return { ok: false, kind: 'untrusted' };

    const mainDotGit = pathMod.dirname(pathMod.dirname(realGitDir));
    const mainDotGitStat = await lstatFn(mainDotGit);
    if (mainDotGitStat.isSymbolicLink() || !mainDotGitStat.isDirectory()) return { ok: false, kind: 'untrusted' };
    const realMainFromPtr = await safeReal(pathMod.dirname(mainDotGit));
    const realExpectedMain = await safeReal(expectedMainRoot);
    if (normPath(realMainFromPtr, platform) !== normPath(realExpectedMain, platform)) {
      return { ok: false, kind: 'untrusted' };
    }

    const backPtrFile = pathMod.join(realGitDir, 'gitdir');
    const backContent = await readSmallRegularFile(backPtrFile, DOT_GIT_FILE_MAX_BYTES, { lstatFn });
    if (backContent === null) return { ok: false, kind: 'untrusted' };
    const rawBackPtr = backContent.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0].trim();
    if (!rawBackPtr) return { ok: false, kind: 'untrusted' };
    const resolvedBackPtr = pathMod.resolve(realGitDir, rawBackPtr);
    const [normBack, normDotGit] = await Promise.all([
      canonicalizePathWithMissingTail(resolvedBackPtr, { platform, realpathFn: rp }),
      canonicalizePathWithMissingTail(dotGit, { platform, realpathFn: rp }),
    ]);
    return Boolean(normBack && normDotGit && normBack === normDotGit)
      ? { ok: true }
      : { ok: false, kind: 'untrusted' };
  } catch {
    return { ok: false, kind: 'untrusted' };
  }
}

/**
 * r333: 纯 FS 双向互指校验（零 git 子进程）：
 * 校验 wtEntryDir/.git 为普通文件且 gitdir 指向 expectedMainRoot/.git/worktrees/<id>，
 * 并且该 worktree 管理目录下的反向 gitdir 文件（经 lstat 拒软链）回指 wtEntryDir/.git。
 */
export async function verifyWorktreeBidirectionalPointer(
  wtEntryDir,
  expectedMainRoot,
  opts = {},
) {
  const res = await inspectWorktreeBidirectionalPointer(wtEntryDir, expectedMainRoot, opts);
  return res.ok === true;
}

/**
 * 统一纯 FS 前置信任门禁（全程零 gitIn 派生）：
 * - 精准识别 main_repo / linked_worktree / non_worktree_git(submodule) / prunable_candidate / not_git / untrusted_abnormal；
 * - 读 .git 及反向 gitdir 指针前必经 lstat 确认为普通文件（拒软链）且 <= 8 KiB，遇任何异常立即 fail-closed 停止上溯；
 * - 受管且双向互指 Worktree 统一以所属主仓信任为准（主仓未信任则无论 cwd 状态一律拒绝）；
 * - 非受管外部 Worktree 须自身与主仓双双已信任。
 */
export async function resolveWorktreeTrustPrecheck(
  cwd,
  {
    allowMissingLeaf = false,
    platform = process.platform,
    isWorkspaceTrustedFn = isWorkspaceTrusted,
    isDirectoryDirectlyTrustedFn = null,
    checkWorkspacePathFn = undefined,
    realpathFn = null,
  } = {},
) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const rp = realpathFn || (platform === 'win32' ? realpathNative : realpath);
  const safeReal = async (target) => {
    const res = await rp(target);
    return platform === 'win32' ? stripWin32LongPrefix(res) : res;
  };
  const failClosed = (worktreeRoot = null, isWorktree = false) => ({
    kind: 'untrusted_abnormal',
    isGitRepo: true,
    isWorktree,
    trusted: false,
    rootTrusted: false,
    candidateRoot: null,
    worktreeRoot,
    bidirectionalVerified: false,
    inManagedContainer: false,
    untrustedTarget: worktreeRoot || (typeof cwd === 'string' && cwd ? cwd : null),
    canTrustInPlace: false,
  });

  if (typeof cwd !== 'string' || !cwd || isUnsafeNetworkOrDevicePath(cwd, platform)) {
    return failClosed(null, false);
  }

  let cwdExists = false;
  let realStart = null;
  try {
    await lstat(cwd);
    realStart = await safeReal(cwd);
    cwdExists = true;
  } catch (err) {
    if (!allowMissingLeaf || err?.code !== 'ENOENT') {
      return {
        kind: 'not_git',
        isGitRepo: false,
        isWorktree: false,
        trusted: false,
        rootTrusted: false,
        candidateRoot: null,
        worktreeRoot: null,
        bidirectionalVerified: false,
        inManagedContainer: false,
        untrustedTarget: null,
        canTrustInPlace: false,
      };
    }
  }

  let kind = 'not_git';
  let candidateRoot = null;
  let worktreeRoot = null;
  let nonWorktreeGitDir = null;
  let nonWorktreeTargetRoot = null;
  let bidirectionalVerified = false;
  let inManagedContainer = false;

  if (cwdExists && realStart) {
    let dir = realStart;
    for (let i = 0; i < 24 && dir; i += 1) {
      const dotGit = pathMod.join(dir, '.git');
      let st = null;
      try {
        st = await lstat(dotGit);
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          const parent = pathMod.dirname(dir);
          if (parent === dir) break;
          dir = parent;
          continue;
        }
        return failClosed(dir, false);
      }

      // 找到 .git 项即停止上溯，遇异常一律 fail-closed
      if (st.isSymbolicLink()) return failClosed(dir, false);
      if (st.isDirectory()) {
        kind = 'main_repo';
        candidateRoot = dir;
        worktreeRoot = dir;
        break;
      }
      if (st.isFile()) {
        const content = await readSmallRegularFile(dotGit, DOT_GIT_FILE_MAX_BYTES);
        if (content === null) return failClosed(dir, false);
        const firstLine = content.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0];
        const m = /^gitdir:\s*(.+)$/.exec(firstLine);
        if (!m || !m[1].trim()) return failClosed(dir, false);
        const rawTarget = m[1].trim();
        if (isUnsafeNetworkOrDevicePath(rawTarget, platform)) {
          return failClosed(dir, false);
        }
        const resolvedGitDir = pathMod.resolve(dir, rawTarget);
        let gitDirStat;
        try {
          gitDirStat = await lstat(resolvedGitDir);
        } catch {
          return failClosed(dir, false);
        }
        if (gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
          return failClosed(dir, false);
        }
        let realGitDir;
        try {
          realGitDir = await safeReal(resolvedGitDir);
        } catch {
          return failClosed(dir, false);
        }

        const parentName = pathMod.basename(pathMod.dirname(realGitDir)).toLowerCase();
        const grandParentName = pathMod.basename(pathMod.dirname(pathMod.dirname(realGitDir))).toLowerCase();
        if (parentName === 'worktrees' && grandParentName === '.git') {
          const mainDotGit = pathMod.dirname(pathMod.dirname(realGitDir));
          const mainRoot = pathMod.dirname(mainDotGit);
          let mainDotGitStat;
          try {
            mainDotGitStat = await lstat(mainDotGit);
          } catch {
            return failClosed(dir, true);
          }
          if (mainDotGitStat.isSymbolicLink() || !mainDotGitStat.isDirectory()) {
            return failClosed(dir, true);
          }

          // 双向指针校验（反向 gitdir 必须为普通文件且非软链；单向伪造 .git 绝不得归类为 linked_worktree）
          const backPtrFile = pathMod.join(realGitDir, 'gitdir');
          const backContent = await readSmallRegularFile(backPtrFile, DOT_GIT_FILE_MAX_BYTES);
          if (backContent !== null) {
            const rawBackPtr = backContent.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0].trim();
            if (rawBackPtr) {
              const resolvedBackPtr = pathMod.resolve(realGitDir, rawBackPtr);
              const [normBack, normDotGit] = await Promise.all([
                canonicalizePathWithMissingTail(resolvedBackPtr, { platform, realpathFn: rp }),
                canonicalizePathWithMissingTail(dotGit, { platform, realpathFn: rp }),
              ]);
              bidirectionalVerified = Boolean(normBack && normDotGit && normBack === normDotGit);
            }
          }
          if (!bidirectionalVerified) {
            return failClosed(dir, true);
          }

          const container = worktreeContainerFor(mainRoot, platform);
          const normDirParent = normPath(pathMod.dirname(dir), platform);
          const normContainer = normPath(container, platform);
          inManagedContainer = Boolean(normDirParent && normContainer && normDirParent === normContainer);

          kind = 'linked_worktree';
          candidateRoot = mainRoot;
          worktreeRoot = dir;
          break;
        }

        // Submodule 或 --separate-git-dir：非 Worktree 仓库；记录指向的 realGitDir 并提取目标仓库根
        kind = 'non_worktree_git';
        candidateRoot = dir;
        worktreeRoot = dir;
        nonWorktreeGitDir = realGitDir;
        {
          let curGit = realGitDir;
          let resolvedTarget = realGitDir;
          for (let depth = 0; depth < 32 && curGit; depth += 1) {
            if (pathMod.basename(curGit).toLowerCase() === '.git') {
              const parentGit = pathMod.dirname(curGit);
              resolvedTarget = parentGit && parentGit !== curGit ? parentGit : realGitDir;
              break;
            }
            const parentGit = pathMod.dirname(curGit);
            if (parentGit === curGit) break;
            curGit = parentGit;
          }
          nonWorktreeTargetRoot = resolvedTarget;
        }
        break;
      }

      // FIFO / socket / 设备文件等异常类型
      return failClosed(dir, false);
    }
  }

  // 缺失叶目录 prunable_candidate 检查：仅当目标路径本身不存在（!cwdExists）才允许进入，
  // 向上枚举（支持被外部移除的 Worktree 根及其子目录路径），同时确保命中条目的 worktree 根目录本身也已不存在（绝不误判已存在的普通非 Git 目录）。
  if (kind === 'not_git' && allowMissingLeaf && !cwdExists) {
    const canonTarget = await canonicalizePathWithMissingTail(cwd, { platform, realpathFn: rp });
    if (canonTarget) {
      let cur = canonTarget;
      for (let depth = 0; depth < 32 && cur; depth += 1) {
        const parentDir = pathMod.dirname(cur);
        if (parentDir === cur) break;
        const parentBase = pathMod.basename(parentDir);
        const m = /^(.+)-worktrees$/i.exec(parentBase);
        if (m && m[1]) {
          // 若 cur 自身仍存在于磁盘（说明是既有非 Git 目录下的不存在子路径），不可判为 prunable_candidate
          let entryMissing = false;
          try {
            await lstat(cur);
          } catch (e) {
            entryMissing = e?.code === 'ENOENT';
          }
          if (entryMissing) {
            const candidateMain = pathMod.join(pathMod.dirname(parentDir), m[1]);
            try {
              const [parentSt, mainSt, dotGitSt] = await Promise.all([
                lstat(parentDir),
                lstat(candidateMain),
                lstat(pathMod.join(candidateMain, '.git')),
              ]);
              if (
                !parentSt.isSymbolicLink() && parentSt.isDirectory()
                && !mainSt.isSymbolicLink() && mainSt.isDirectory()
                && !dotGitSt.isSymbolicLink() && dotGitSt.isDirectory()
              ) {
                const realMain = await safeReal(candidateMain);
                kind = 'prunable_candidate';
                candidateRoot = realMain;
                worktreeRoot = cur;
                inManagedContainer = true;
                break;
              }
            } catch { /* 非有效主仓，继续向上 */ }
          }
        }
        cur = parentDir;
      }
    }
  }

  if (kind === 'not_git') {
    return {
      kind: 'not_git',
      isGitRepo: false,
      isWorktree: false,
      trusted: false,
      rootTrusted: false,
      candidateRoot: null,
      worktreeRoot: null,
      bidirectionalVerified: false,
      inManagedContainer: false,
      untrustedTarget: null,
      canTrustInPlace: false,
    };
  }

  // Step A.5（R1 安全-重要 1 + R2-重要 1 + R2-建议 3）：在调用任何信任判定或探针之前，强制校验工作区边界。
  // 默认始终使用真实 checkWorkspacePath，仅当调用方显式传入 checkWorkspacePathFn: null 时跳过。
  // 对 non_worktree_git 除校验 candidateRoot 外，同步校验 realGitDir 与提取出的目标仓库根，彻底封死单向 .git 越界旁路。
  const effectiveCheckPathFn = checkWorkspacePathFn === undefined ? checkWorkspacePath : checkWorkspacePathFn;
  if (typeof effectiveCheckPathFn === 'function') {
    const rawTargets = [candidateRoot];
    if (kind === 'non_worktree_git') {
      if (nonWorktreeGitDir) rawTargets.push(nonWorktreeGitDir);
      if (nonWorktreeTargetRoot) rawTargets.push(nonWorktreeTargetRoot);
    }
    const seenGateKeys = new Set();
    for (const target of rawTargets) {
      if (!target) continue;
      const k = normPath(target, platform);
      if (k && seenGateKeys.has(k)) continue;
      if (k) seenGateKeys.add(k);
      const rootGate = await effectiveCheckPathFn(target, {
        requireCanonical: true,
        legacy: false,
        mustExist: true,
        platform,
      });
      if (!rootGate?.ok) {
        return {
          kind: 'forbidden_workspace',
          isGitRepo: true,
          isWorktree: kind === 'linked_worktree' || kind === 'prunable_candidate',
          trusted: false,
          rootTrusted: false,
          forbiddenRoot: true,
          forbiddenCode: rootGate?.code === 'TIMEOUT' ? 'WORKSPACE_TIMEOUT' : 'FORBIDDEN_WORKSPACE',
          candidateRoot: null,
          worktreeRoot: null,
          bidirectionalVerified: false,
          inManagedContainer: false,
          untrustedTarget: null,
          canTrustInPlace: false,
        };
      }
    }
  }

  // Step B：统一三接口的信任语义，并同步返回 untrustedTarget 与 canTrustInPlace（防外部 Worktree 死循环解锁）
  const directFn = isDirectoryDirectlyTrustedFn
    || (isWorkspaceTrustedFn === isWorkspaceTrusted ? isDirectoryDirectlyTrusted : isWorkspaceTrustedFn);
  let trusted = false;
  let rootTrusted = false;
  let untrustedTarget = null;
  let canTrustInPlace = false;
  if (kind === 'non_worktree_git') {
    // 文件型 .git 且不属于合法双向互指受管 Worktree（Submodule / --separate-git-dir / 伪造 .git 指针）：
    // 1. 严禁调用会跟随 .git 指针跳转的 isWorkspaceTrusted，强制改用纯只读目录祖先直信校验；
    // 2. dir 自身直信通过后，若 .git 指向其他仓库根（nonWorktreeTargetRoot !== dir），须同步校验目标仓库根也已直信，
    //    杜绝 $HOME 内已信任目录借单向 .git 指向同 $HOME 下未信任仓库；失败时 untrustedTarget 置 null 防泄露跨仓路径。
    const dirTrusted = candidateRoot ? Boolean(await directFn(candidateRoot)) : false;
    if (!dirTrusted) {
      trusted = false;
      rootTrusted = false;
      untrustedTarget = candidateRoot || worktreeRoot || null;
      canTrustInPlace = false;
    } else if (
      nonWorktreeTargetRoot
      && normPath(nonWorktreeTargetRoot, platform) !== normPath(candidateRoot, platform)
    ) {
      const targetTrusted = Boolean(await directFn(nonWorktreeTargetRoot));
      trusted = targetTrusted;
      rootTrusted = targetTrusted;
      if (!trusted) {
        untrustedTarget = null;
        canTrustInPlace = false;
      }
    } else {
      trusted = true;
      rootTrusted = true;
    }
  } else {
    rootTrusted = candidateRoot ? Boolean(await isWorkspaceTrustedFn(candidateRoot)) : false;
    if (kind === 'prunable_candidate') {
      trusted = rootTrusted;
      if (!trusted) {
        untrustedTarget = candidateRoot;
        canTrustInPlace = Boolean(candidateRoot);
      }
    } else if (kind === 'linked_worktree' && bidirectionalVerified && inManagedContainer) {
      trusted = rootTrusted;
      if (trusted && worktreeRoot && candidateRoot && isWorkspaceTrustedFn === isWorkspaceTrusted) {
        recordTrustedManagedWorktree(worktreeRoot, candidateRoot, platform);
      }
      if (!trusted) {
        untrustedTarget = candidateRoot;
        canTrustInPlace = Boolean(candidateRoot);
      }
    } else if (kind === 'linked_worktree') {
      if (!rootTrusted) {
        trusted = false;
        untrustedTarget = candidateRoot;
        canTrustInPlace = Boolean(candidateRoot);
      } else {
        const wtTrusted = worktreeRoot ? Boolean(await directFn(worktreeRoot)) : false;
        trusted = wtTrusted;
        if (!trusted) {
          // 主仓已信任但外部非受管 Worktree 自身未直信：不可原地单步信任解锁，返回明确指引
          untrustedTarget = worktreeRoot || candidateRoot;
          canTrustInPlace = false;
        }
      }
    } else {
      // main_repo（.git 为目录，无 .git 文件指针跳转风险）
      trusted = rootTrusted;
      if (!trusted) {
        untrustedTarget = candidateRoot;
        canTrustInPlace = Boolean(candidateRoot);
      }
    }
  }

  return {
    kind,
    isGitRepo: true,
    isWorktree: kind === 'linked_worktree' || kind === 'prunable_candidate',
    trusted,
    rootTrusted,
    candidateRoot,
    worktreeRoot,
    bidirectionalVerified,
    inManagedContainer,
    untrustedTarget,
    canTrustInPlace,
  };
}

/**
 * 平台安全单引号转义（POSIX '\'''，Windows PowerShell '' 并纵深双写 Unicode 弯单引号）。
 */
export function quoteShellArg(str, platform = process.platform) {
  const s = String(str ?? '');
  if (platform === 'win32') {
    return `'${s.replace(/['\u2018-\u201b]/g, (ch) => `${ch}${ch}`)}'`;
  }
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function isSafeBranchNameForShell(branch) {
  if (typeof branch !== 'string' || branch.length === 0 || branch.length > 128) return false;
  if (branch.startsWith('-') || branch.includes('..')) return false;
  return !UNSAFE_BRANCH_CHARS_RE.test(branch);
}

export function isSafePathForShell(p) {
  if (typeof p !== 'string' || p.length === 0) return false;
  return !UNSAFE_PATH_CHARS_RE.test(p);
}

/**
 * 构造会话级 Worktree 合并指引与安全本地命令（严禁包含 git push / reset --hard / clean -fd）。
 */
export function buildMergeGuidance({
  prunable = false,
  hasActiveProcess = false,
  root = null,
  worktreePath = null,
  branch = null,
  mainBranch = null,
  mainDirtyCount = 0,
  dirtyFileCount = 0,
  aheadCount = 0,
  behindCount = 0,
  platform = process.platform,
} = {}) {
  if (prunable) {
    return {
      canAutoMerge: false,
      blockers: ['WORKTREE_PRUNABLE'],
      warnings: [],
      steps: ['该工作树目录已被外部删除（处于 prunable 状态），请先执行安全清理移除残留元数据记录。'],
      commands: [],
    };
  }

  const blockers = [];
  const warnings = [];
  if (hasActiveProcess) blockers.push('ACTIVE_SESSION_RUNNING');
  if (!branch) blockers.push('DETACHED_HEAD');
  if (!mainBranch) blockers.push('MAIN_DETACHED_HEAD');
  if (mainDirtyCount > 0) blockers.push('MAIN_DIRTY');
  if (branch && mainBranch && aheadCount === 0) blockers.push('NO_AHEAD_COMMITS');

  const missingRoot = typeof root !== 'string' || !root.trim();

  const hasUnsafeBranchOrPath = (
    missingRoot
    || (branch !== null && !isSafeBranchNameForShell(branch))
    || (mainBranch !== null && !isSafeBranchNameForShell(mainBranch))
    || (!missingRoot && !isSafePathForShell(root))
    || (worktreePath !== null && !isSafePathForShell(worktreePath))
  );
  if (hasUnsafeBranchOrPath) {
    blockers.push('UNSAFE_BRANCH_NAME');
  }

  if (dirtyFileCount > 0) warnings.push('WORKTREE_DIRTY');
  if (typeof behindCount === 'number' && behindCount > 0) warnings.push('WORKTREE_BEHIND_MAIN');

  const canAutoMerge = blockers.length === 0;
  const steps = [];
  const commands = [];

  if (missingRoot) {
    steps.push('未能解析该工作树对应的主仓库根路径，已拒绝自动合并与命令生成，请在终端中人工核查仓库位置。');
  } else if (hasUnsafeBranchOrPath) {
    steps.push('检测到分支名或仓库路径包含异常特殊字符、控制符、双向控制符或弯单引号，已拒绝自动合并与命令生成，请在终端中人工核查分支与路径。');
  } else if (!branch || !mainBranch) {
    steps.push(!branch
      ? '当前工作树处于分离头指针（detached HEAD），请先切换到具名本地分支后再合并。'
      : '主工作树处于分离头指针（detached HEAD），请先在主仓切换到目标分支后再合并。');
  } else {
    if (dirtyFileCount > 0) {
      steps.push(`当前工作树存在 ${dirtyFileCount} 个未提交改动；本地合并仅包含已提交改动，建议先勾选提交后再合并。`);
    }
    if (mainDirtyCount > 0) {
      steps.push(`主工作树存在 ${mainDirtyCount} 个未提交改动，请先在主仓提交或暂存后再执行合并。`);
    }
    if (typeof behindCount === 'number' && behindCount > 0) {
      steps.push(`当前分支落后主分支 ${mainBranch} 共 ${behindCount} 个提交，合并时请注意可能出现的冲突。`);
    }
    if (aheadCount === 0) {
      steps.push(`当前分支相对主分支 ${mainBranch} 暂无领先提交，无需合并。`);
    } else {
      steps.push(`确认已提交所需改动后，可在主仓本地将 ${branch} 合并至 ${mainBranch}（纯本地合并，不自动推送远端）。`);
    }
    if (platform === 'win32') {
      steps.push('以下命令仅适用于 Windows PowerShell，不适用于 cmd.exe。');
      if (CMD_SPECIAL_CHARS_RE.test(String(root || '')) || CMD_SPECIAL_CHARS_RE.test(String(branch || ''))) {
        steps.push('注意：路径或分支名包含 & | < > ^ % 字符，切勿粘贴至 cmd.exe 执行。');
      }
    }
    commands.push(`git -C ${quoteShellArg(root, platform)} merge --no-ff -- ${quoteShellArg(branch, platform)}`);
  }

  return {
    canAutoMerge,
    blockers,
    warnings,
    steps,
    commands,
  };
}

export function isPathBusyError(err) {
  if (!err) return false;
  if (typeof err.code === 'string' && PATH_BUSY_ERR_CODES.has(err.code)) return true;
  const text = `${err.stderr || ''}\n${err.message || ''}`;
  return PATH_BUSY_MSG_RE.test(text);
}

/**
 * 统一路径归一，用于跨平台（含 Windows 盘符大小写、正反斜杠与尾斜杠）路径比较。
 */
export function normPath(p, platform = process.platform) {
  const raw = String(p ?? '');
  if (!raw) return '';
  if (platform === 'win32') {
    const stripped = stripWin32LongPrefix(raw);
    return path.win32.resolve(stripped.replace(/\//g, '\\')).toLowerCase();
  }
  return path.posix.resolve(raw.replace(/\\/g, '/'));
}

export function isUnsafeWinNetworkPath(p, platform = process.platform) {
  if (platform !== 'win32' || typeof p !== 'string') return false;
  const stripped = stripWin32LongPrefix(p);
  if (isWindowsNetworkPath(stripped, platform)) return true;
  return /^\\\\\?\\/i.test(p) && !/^[A-Za-z]:[\\/]/.test(stripped);
}

/**
 * 跨平台工作树路径等价判定：先拦截 Windows 网络共享/非盘符设备形态，再比词法 normPath，不等时对双方做 realpath 后二次比对。
 * Windows 网络共享/非盘符设备形态绝不进入词法比对或调用 realpathFn（防词法误碰撞、防外连与凭据泄露），直接返回 false。
 */
export async function sameWorktreePath(a, b, { platform = process.platform, realpathFn = realpath } = {}) {
  if (isUnsafeWinNetworkPath(a, platform) || isUnsafeWinNetworkPath(b, platform)) return false;
  const na = normPath(a, platform);
  const nb = normPath(b, platform);
  if (!na || !nb) return false;
  if (na === nb) return true;
  let ra = a;
  let rb = b;
  try { ra = await realpathFn(a); } catch {}
  try { rb = await realpathFn(b); } catch {}
  return normPath(ra, platform) === normPath(rb, platform);
}

/**
 * 词法校验路径是否严格位于 `<mainRoot父>/<mainRoot名>-worktrees/auto-*` 直接子目录下（目录已不存在时使用）。
 */
export function isLexicalAutoWorktreePath(mainRoot, wtPath, platform = process.platform) {
  if (typeof mainRoot !== 'string' || !mainRoot || typeof wtPath !== 'string' || !wtPath) return false;
  if (wtPath.includes('\0')) return false;
  if (wtPath.split(/[\\/]+/).some((seg) => seg === '.' || seg === '..')) return false;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const container = worktreeContainerFor(mainRoot, platform);
  const normTarget = normPath(wtPath, platform);
  const normParent = normPath(pathMod.dirname(wtPath), platform);
  const normContainer = normPath(container, platform);
  const normPrefix = normPath(pathMod.join(container, 'auto-'), platform);
  const base = pathMod.basename(wtPath);
  return Boolean(
    normTarget
    && normParent === normContainer
    && normTarget.startsWith(normPrefix)
    && base.length > 5
    && /^auto-[a-zA-Z0-9_-]+$/i.test(base),
  );
}

/**
 * 跨平台工作树内部规范化键（用于路径锁、引用去重与主仓分桶；API 仍返回原展示路径）：
 * 折叠冗余分隔符、去除非根尾斜杠、Windows 剥 `\\?\` 并统一 `/` 与小写。
 */
export function normalizeWorktreePathKey(p, platform = process.platform) {
  if (typeof p !== 'string') return '';
  let raw = p.trim();
  if (!raw) return '';
  if (platform === 'win32') {
    raw = stripWin32LongPrefix(raw).replace(/\\/g, '/');
    if (raw.startsWith('//')) {
      raw = `//${raw.slice(2).replace(/\/{2,}/g, '/')}`;
    } else {
      raw = raw.replace(/\/{2,}/g, '/');
    }
    if (/^[a-zA-Z]:\/+$/.test(raw)) return `${raw[0].toLowerCase()}:/`;
    if (raw !== '/' && raw !== '//') raw = raw.replace(/\/+$/, '');
    return raw.toLowerCase();
  }
  raw = raw.replace(/\/{2,}/g, '/');
  if (raw !== '/') raw = raw.replace(/\/+$/, '');
  return raw;
}

/**
 * 异步规范化工作树锁键：经最近存在祖先 realpath 消除 macOS /var <-> /private/var 等软链失配，再转跨平台规范化键。
 */
export async function canonicalWorktreeLockKey(p, { platform = process.platform, realpathFn = null } = {}) {
  if (typeof p !== 'string' || !p.trim()) return '';
  if (isUnsafeNetworkOrDevicePath(p, platform)) return normalizeWorktreePathKey(p, platform);
  const canon = await canonicalizePathWithMissingTail(p, { platform, realpathFn });
  return normalizeWorktreePathKey(canon || p, platform);
}

// r373: 不可重入按主仓真实路径串行队列（空尾自动删键防泄漏，前序异常不阻塞后续）
const repoWorktreeLocks = new Map();

export function getRepoWorktreeLockCount() {
  return repoWorktreeLocks.size;
}

/**
 * 按所属主仓库真实路径串行执行 Worktree 写/删操作（不可重入，严禁在 fn 内二次调用同仓锁或与 fork-native 队列嵌套）。
 */
export async function withRepoWorktreeLock(mainRoot, fn, { platform = process.platform, realpathFn = null } = {}) {
  let keySource = typeof mainRoot === 'string' ? mainRoot : '';
  if (keySource && !isUnsafeNetworkOrDevicePath(keySource, platform)) {
    const rp = realpathFn || (platform === 'win32' ? realpathNative : realpath);
    try {
      keySource = await rp(keySource);
    } catch { /* 回退词法路径 */ }
  }
  const key = normPath(stripWin32LongPrefix(keySource), platform) || '__default__';
  const prev = repoWorktreeLocks.get(key) || Promise.resolve();
  const run = prev.then(() => fn(), () => fn());
  const tail = run.catch(() => {});
  repoWorktreeLocks.set(key, tail);
  tail.finally(() => {
    if (repoWorktreeLocks.get(key) === tail) repoWorktreeLocks.delete(key);
  });
  return run;
}

// r333 / r373: 放行位于 $HOME 外且主仓已在工作区白名单登记的受管兄弟 Worktree（<trustedMain>-worktrees/<name> 或其子目录），
// 严防软链逃逸与非受管目录越界，并强制验证 .git 双向互指（绝不放行伪造 .git 借道）。
export async function allowManagedSiblingOutsideHome(
  rawPath,
  {
    mustExist = false,
    platform = process.platform,
    home = homedir(),
    checkPathFn = checkWorkspacePath,
    realpathFn = realpathNative,
    lstatFn = lstat,
  } = {},
) {
  if (
    typeof rawPath !== 'string'
    || !rawPath
    || isUnsafeNetworkOrDevicePath(rawPath, platform)
    || rawPath.split(/[\\/]+/).some((seg) => seg === '.' || seg === '..')
  ) {
    return null;
  }
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const cleanReal = (p) => (platform === 'win32' ? stripWin32LongPrefix(p) : p);
  const strippedInput = platform === 'win32' ? stripWin32LongPrefix(rawPath) : rawPath;
  if (!pathMod.isAbsolute(strippedInput)) return null;
  // Windows 显式要求盘符绝对路径，拒绝 `\ext\repo-worktrees\wt-1` 驱动器相对根路径
  if (platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(strippedInput)) return null;

  const lexical = platform === 'win32'
    ? pathMod.resolve(strippedInput.replace(/\//g, '\\'))
    : pathMod.resolve(strippedInput.replace(/\\/g, '/'));

  let targetExists = false;
  let realTarget = null;
  try {
    const st = await lstatFn(lexical);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    realTarget = cleanReal(await realpathFn(lexical));
    // 非缺失叶目标要求词法路径与真实路径一致（防直接调用传入外部软链逃逸）
    if (normPath(lexical, platform) !== normPath(realTarget, platform)) return null;
    targetExists = true;
  } catch (err) {
    if (mustExist || err?.code !== 'ENOENT') return null;
  }

  const canonTarget = targetExists
    ? normPath(realTarget, platform)
    : await canonicalizePathWithMissingTail(lexical, { platform, realpathFn });
  if (!canonTarget) return null;

  // 枚举路径上全部匹配的 *-worktrees 祖先段（防受管树内部含 *-worktrees 子目录时只判首个而误拒）
  const basePath = targetExists ? realTarget : lexical;
  const candidates = [];
  let cur = basePath;
  for (let depth = 0; depth < 32 && cur; depth += 1) {
    const parent = pathMod.dirname(cur);
    if (parent === cur) break;
    const parentBase = pathMod.basename(parent);
    const m = /^(.+)-worktrees$/i.exec(parentBase);
    if (m && m[1]) {
      candidates.push({ containerDir: parent, wtEntryDir: cur, mainName: m[1] });
    }
    cur = parent;
  }
  if (candidates.length === 0) return null;

  let homeReal = cleanReal(home);
  try { homeReal = cleanReal(await realpathFn(home)); } catch {}

  for (const { containerDir, wtEntryDir, mainName } of candidates) {
    // 缺失路径（prunable 根或其子目录）要求对应的 wtEntryDir 本身也已不存在（绝不放行既有非 Worktree 目录下的缺失子路径）
    if (!targetExists && normPath(wtEntryDir, platform) !== normPath(lexical, platform)) {
      let wtEntryMissing = false;
      try {
        await lstatFn(wtEntryDir);
      } catch (e) {
        wtEntryMissing = e?.code === 'ENOENT';
      }
      if (!wtEntryMissing) continue;
    }

    const candidateMain = pathMod.join(pathMod.dirname(containerDir), mainName);
    let realContainer;
    let realMain;
    try {
      const [contSt, mainSt, dotGitSt] = await Promise.all([
        lstatFn(containerDir),
        lstatFn(candidateMain),
        lstatFn(pathMod.join(candidateMain, '.git')),
      ]);
      if (
        contSt.isSymbolicLink() || !contSt.isDirectory()
        || mainSt.isSymbolicLink() || !mainSt.isDirectory()
        || dotGitSt.isSymbolicLink() || !dotGitSt.isDirectory()
      ) {
        continue;
      }
      [realContainer, realMain] = await Promise.all([
        realpathFn(containerDir).then(cleanReal),
        realpathFn(candidateMain).then(cleanReal),
      ]);
    } catch {
      continue;
    }

    // 主仓必须在 $HOME 之外且本身已通过标准工作区白名单门禁
    if (isPathInsideWith(pathMod, realMain, cleanReal(home)) || isPathInsideWith(pathMod, realMain, homeReal)) {
      continue;
    }
    const mainGate = await checkPathFn(realMain, { requireCanonical: true, legacy: false, mustExist: true, platform, home });
    if (!mainGate?.ok) continue;

    if (targetExists) {
      try {
        const wtSt = await lstatFn(wtEntryDir);
        if (wtSt.isSymbolicLink() || !wtSt.isDirectory()) continue;
        const realWtEntry = cleanReal(await realpathFn(wtEntryDir));
        if (!isPathInsideWith(pathMod, realWtEntry, realContainer) || normPath(realWtEntry, platform) === normPath(realContainer, platform)) {
          continue;
        }
        if (!isPathInsideWith(pathMod, realTarget, realWtEntry)) continue;
        // 必须通过纯 FS 双向互指校验（wtEntryDir/.git -> realMain/.git/worktrees/<id> 且反向 gitdir 回指）
        const biOk = await verifyWorktreeBidirectionalPointer(realWtEntry, realMain, { platform, realpathFn, lstatFn });
        if (!biOk) continue;
      } catch {
        continue;
      }
      return { ok: true, lexical, real: realTarget };
    }

    if (
      normPath(lexical, platform) === canonTarget
      && isPathInsideWith(pathMod, canonTarget, normPath(realContainer, platform))
      && canonTarget !== normPath(realContainer, platform)
    ) {
      return { ok: true, lexical, real: canonTarget };
    }
  }

  return null;
}

/**
 * r371: 在 `<rootReal>/.git/worktrees` 下纯 FS 定向查找与目标工作树路径匹配的元数据目录条目（绝不跟随软链）。
 * 返回 `{ entryName, entryDir, branch }` 或 `null`。
 */
export async function findWorktreeMetadataEntry(
  rootReal,
  wtPath,
  { platform = process.platform, realpathFn = null, lstatFn = lstat } = {},
) {
  if (typeof rootReal !== 'string' || !rootReal || typeof wtPath !== 'string' || !wtPath) return null;
  if (isUnsafeNetworkOrDevicePath(rootReal, platform) || isUnsafeNetworkOrDevicePath(wtPath, platform)) return null;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const rp = realpathFn || (platform === 'win32' ? realpathNative : realpath);
  const targetCanon = await canonicalizePathWithMissingTail(wtPath, { platform, realpathFn: rp });
  if (!targetCanon) return null;

  const dotGitDir = pathMod.join(rootReal, '.git');
  const worktreesDir = pathMod.join(dotGitDir, 'worktrees');
  try {
    const [dotGitSt, wtDirSt] = await Promise.all([lstatFn(dotGitDir), lstatFn(worktreesDir)]);
    if (dotGitSt.isSymbolicLink() || !dotGitSt.isDirectory()) return null;
    if (wtDirSt.isSymbolicLink() || !wtDirSt.isDirectory()) return null;
  } catch {
    return null;
  }

  let entries;
  try {
    entries = await readdir(worktreesDir);
  } catch {
    return null;
  }

  const normTargetKey = normalizeWorktreePathKey(targetCanon, platform);
  for (const entryName of entries) {
    if (!entryName || entryName === '.' || entryName === '..' || entryName.includes('/') || entryName.includes('\\')) {
      continue;
    }
    const entryDir = pathMod.join(worktreesDir, entryName);
    let entrySt;
    try {
      entrySt = await lstatFn(entryDir);
    } catch {
      continue;
    }
    if (entrySt.isSymbolicLink() || !entrySt.isDirectory()) continue;

    const gitdirContent = await readSmallRegularFile(pathMod.join(entryDir, 'gitdir'), DOT_GIT_FILE_MAX_BYTES, { lstatFn });
    if (gitdirContent === null) continue;
    const rawPtr = gitdirContent.split(/\r?\n/, 1)[0].trim();
    if (!rawPtr || isUnsafeNetworkOrDevicePath(rawPtr, platform)) continue;

    const resolvedDotGit = pathMod.resolve(entryDir, rawPtr);
    if (pathMod.basename(resolvedDotGit).toLowerCase() !== '.git') continue;
    const candidateWtDir = pathMod.dirname(resolvedDotGit);
    const candidateCanon = await canonicalizePathWithMissingTail(candidateWtDir, { platform, realpathFn: rp });
    if (!candidateCanon) continue;
    if (normalizeWorktreePathKey(candidateCanon, platform) !== normTargetKey) continue;

    let branch = null;
    const headContent = await readSmallRegularFile(pathMod.join(entryDir, 'HEAD'), DOT_GIT_FILE_MAX_BYTES, { lstatFn });
    if (headContent !== null) {
      const headLine = headContent.split(/\r?\n/, 1)[0].trim();
      const m = /^ref:\s*refs\/heads\/(.+)$/.exec(headLine);
      if (m && m[1]) branch = m[1].trim();
    }
    return { entryName, entryDir, branch };
  }
  return null;
}

/**
 * r371: 定向移除目标工作树在 `<rootReal>/.git/worktrees/<entryName>` 下的残留元数据目录，
 * 避免全局 `git worktree prune` 误扫同仓其他 prunable 工作树。
 */
export async function removePrunableWorktreeMetadata(
  rootReal,
  wtPath,
  { platform = process.platform, realpathFn = null, lstatFn = lstat } = {},
) {
  const hit = await findWorktreeMetadataEntry(rootReal, wtPath, { platform, realpathFn, lstatFn });
  if (!hit) return { found: false, removed: false, entryName: null, branch: null };

  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const worktreesDir = pathMod.join(rootReal, '.git', 'worktrees');
  const normParent = normalizeWorktreePathKey(pathMod.dirname(hit.entryDir), platform);
  const normContainer = normalizeWorktreePathKey(worktreesDir, platform);
  if (!normParent || normParent !== normContainer) {
    throw makeOpError('AUTO_WORKTREE_CLEAN_FAILED', 500, 'target worktree metadata outside .git/worktrees');
  }
  const st = await lstatFn(hit.entryDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw makeOpError('AUTO_WORKTREE_CLEAN_FAILED', 500, 'target worktree metadata entry is not a regular directory');
  }
  await rm(hit.entryDir, { recursive: true, force: false });
  return { found: true, removed: true, entryName: hit.entryName, branch: hit.branch };
}

export function isSafeManagedBranchRefName(branch, allowedPrefix = 'gui/auto-') {
  if (typeof branch !== 'string' || !branch) return false;
  if (allowedPrefix && !branch.startsWith(allowedPrefix)) return false;
  if (branch.length <= (allowedPrefix ? allowedPrefix.length : 0) || branch.length > 200) return false;
  if (
    branch.startsWith('-')
    || branch.includes('..')
    || branch.includes('@{')
    || branch.includes('//')
    || branch.includes('/.')
    || branch.includes('.lock/')
    || branch.endsWith('.')
    || branch.endsWith('/')
    || branch.endsWith('.lock')
  ) {
    return false;
  }
  return !/[\x00-\x1f\x7f\s~^:?*[\]\\]/.test(branch);
}

function isGitExitCode(err, code) {
  if (!err || err.killed || err.signal) return false;
  return err.code === code || err.status === code;
}

/**
 * r371: 检查主仓中是否存在指定本地分支（`git -C rootReal show-ref --verify --quiet refs/heads/<branch>`，超时 5000ms）。
 * 返回 `'exists' | 'missing' | 'unverifiable'`。
 */
export async function checkManagedBranchExists(rootReal, branch, {
  allowedBranchPrefix = 'gui/auto-',
  signal,
  timeoutMs = 5000,
  gitInFn = gitIn,
} = {}) {
  if (!isSafeManagedBranchRefName(branch, allowedBranchPrefix)) return 'unverifiable';
  const cLocaleEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  try {
    await gitInFn(rootReal, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
      timeout: timeoutMs,
      signal,
      env: cLocaleEnv,
    });
    return 'exists';
  } catch (err) {
    if (isGitExitCode(err, 1)) return 'missing';
    return 'unverifiable';
  }
}

/**
 * r371: 校验去重后的受管分支集合是否全部已合入主仓当前 HEAD（超时 5000ms）：
 * - 对每条受管前缀分支执行 `show-ref --verify --quiet refs/heads/<branch>`（退出码 1 跳过；其余非零/超时归 `unverifiable`）；
 * - 存在则执行 `merge-base --is-ancestor refs/heads/<branch> HEAD`：
 *   - 0 放行；
 *   - 1 归 `dirty_or_ahead`，并跑 `rev-list --count HEAD..refs/heads/<branch>`（失败归 `unverifiable`，0 兜底 1 绝不示 0/0）；
 *   - 其余非零/超时归 `unverifiable`。
 */
export async function verifyManagedBranchesMerged(rootReal, branches, {
  allowedBranchPrefix = 'gui/auto-',
  signal,
  timeoutMs = 5000,
  gitInFn = gitIn,
} = {}) {
  const deduped = [];
  const seen = new Set();
  for (const b of Array.isArray(branches) ? branches : []) {
    if (typeof b !== 'string' || !b) continue;
    if (allowedBranchPrefix && !b.startsWith(allowedBranchPrefix)) continue;
    if (seen.has(b)) continue;
    seen.add(b);
    deduped.push(b);
  }

  const verifiedBranches = [];
  let hasUnmerged = false;
  let maxAheadVsHead = 0;
  const cLocaleEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };

  for (const branch of deduped) {
    if (!isSafeManagedBranchRefName(branch, allowedBranchPrefix)) {
      return { status: 'unverifiable', aheadVsHead: null, verifiedBranches: [] };
    }
    const existsState = await checkManagedBranchExists(rootReal, branch, {
      allowedBranchPrefix,
      signal,
      timeoutMs,
      gitInFn,
    });
    if (existsState === 'missing') continue;
    if (existsState !== 'exists') {
      return { status: 'unverifiable', aheadVsHead: null, verifiedBranches: [] };
    }

    try {
      await gitInFn(rootReal, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, 'HEAD'], {
        timeout: timeoutMs,
        signal,
        env: cLocaleEnv,
      });
      verifiedBranches.push(branch);
    } catch (err) {
      if (!isGitExitCode(err, 1)) {
        return { status: 'unverifiable', aheadVsHead: null, verifiedBranches: [] };
      }
      try {
        const cnt = await gitInFn(rootReal, ['rev-list', '--count', `HEAD..refs/heads/${branch}`], {
          timeout: timeoutMs,
          signal,
          env: cLocaleEnv,
        });
        const parsed = Number.parseInt(String(cnt?.stdout || '').trim(), 10);
        if (!Number.isInteger(parsed) || parsed < 0) {
          return { status: 'unverifiable', aheadVsHead: null, verifiedBranches: [] };
        }
        const ahead = parsed > 0 ? parsed : 1;
        if (ahead > maxAheadVsHead) maxAheadVsHead = ahead;
        hasUnmerged = true;
      } catch {
        return { status: 'unverifiable', aheadVsHead: null, verifiedBranches: [] };
      }
    }
  }

  if (hasUnmerged) {
    return { status: 'dirty_or_ahead', aheadVsHead: Math.max(1, maxAheadVsHead), verifiedBranches };
  }
  return { status: 'ok', aheadVsHead: 0, verifiedBranches };
}

/**
 * r371: 删除已通过前置校验的受管分支列表（safe=true 用 `-d`，false 用 `-D`）。
 */
export async function deleteManagedBranches(rootReal, branches, {
  safe = true,
  allowedBranchPrefix = 'gui/auto-',
  mainBranch: givenMainBranch = null,
  signal,
  timeoutMs = 10_000,
  gitInFn = gitIn,
} = {}) {
  const cLocaleEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  let mainBranch = givenMainBranch;
  if (mainBranch === null) {
    try {
      const sym = await gitInFn(rootReal, ['symbolic-ref', '--short', '-q', 'HEAD'], {
        timeout: Math.min(timeoutMs, 5000),
        signal,
        env: cLocaleEnv,
      });
      mainBranch = String(sym?.stdout || '').trim() || null;
    } catch {
      mainBranch = null;
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const b of Array.isArray(branches) ? branches : []) {
    if (typeof b !== 'string' || !b) continue;
    if (allowedBranchPrefix && !b.startsWith(allowedBranchPrefix)) continue;
    if (!isSafeManagedBranchRefName(b, allowedBranchPrefix)) continue;
    if (seen.has(b)) continue;
    seen.add(b);
    deduped.push(b);
  }

  const deletedBranches = [];
  const errors = [];
  const flag = safe ? '-d' : '-D';

  for (const b of deduped) {
    if (mainBranch && b === mainBranch) {
      errors.push({ branch: b, error: 'refusing to delete main worktree checked-out branch' });
      continue;
    }
    try {
      await gitInFn(rootReal, ['branch', flag, '--', b], {
        timeout: timeoutMs,
        signal,
        env: cLocaleEnv,
      });
      deletedBranches.push(b);
    } catch (err) {
      errors.push({ branch: b, error: err?.stderr || err?.message || 'branch delete failed' });
    }
  }

  return { deletedBranches, errors };
}

/**
 * 清理主仓已丢失目录的 prunable 工作树元数据记录。
 */
export async function pruneWorktrees(root, { signal, timeoutMs = 10_000 } = {}) {
  await gitIn(root, ['worktree', 'prune'], { timeout: timeoutMs, signal });
}

/**
 * base ref 白名单：字符集收紧 + 拒首字符 '-'（防止 Git 选项注入）。
 */
export const isValidBaseRef = (s) =>
  typeof s === 'string' && s.length > 0 && !s.startsWith('-') && /^[A-Za-z0-9._/-]+$/.test(s);

/**
 * 严格校验 40 位十六进制提交 SHA。
 */
export const isValidCommitSha = (s) => typeof s === 'string' && COMMIT_SHA_RE.test(s);

/**
 * 向上查找所在仓库主工作树根；在 linked worktree 内调用时通过 --git-common-dir 归一至主仓根。
 * 子模块（.git/modules/<name>）与 --separate-git-dir 下 common-dir 末段并非 .git，直接返回当前工作树顶层目录。
 */
export async function findGitRoot(start, { signal, timeoutMs = 5000, killTreeOnTimeout = false } = {}) {
  let cwd = start;
  for (let i = 0; i < 24 && cwd; i += 1) {
    if (signal?.aborted) throw Object.assign(new Error('操作已中止'), { code: 'ABORT_ERR', name: 'AbortError' });
    let hasDotGit = false;
    try {
      await stat(join(cwd, '.git'));
      hasDotGit = true;
    } catch {}
    if (hasDotGit) {
      if (signal?.aborted) throw Object.assign(new Error('操作已中止'), { code: 'ABORT_ERR', name: 'AbortError' });
      try {
        const { stdout } = await gitIn(cwd, ['rev-parse', '--git-common-dir'], { timeout: timeoutMs, signal, killTreeOnTimeout });
        const rawCommonDir = stdout.trim();
        if (rawCommonDir) {
          const commonDir = pathResolve(cwd, rawCommonDir);
          if (basename(commonDir).toLowerCase() === '.git') return dirname(commonDir);
        }
        return cwd;
      } catch (err) {
        if (signal?.aborted || err?.code === 'ABORT_ERR' || err?.name === 'AbortError' || err?.killed) throw err;
        return cwd;
      }
    }
    const parent = dirname(cwd);
    if (parent === cwd) break;
    cwd = parent;
  }
  return null;
}

/**
 * 校验仓库是否存在至少一个提交（HEAD^{commit} 可解析）。
 */
export async function hasGitHead(root, { signal, timeoutMs = 5000, killTreeOnTimeout = false } = {}) {
  try {
    const { stdout } = await gitIn(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { timeout: timeoutMs, signal, killTreeOnTimeout });
    return isValidCommitSha(stdout.trim());
  } catch {
    return false;
  }
}

/**
 * 校验可选基线 ref 是否存在并解析为有效提交。
 */
export async function verifyBaseRef(root, baseRef, { signal, timeoutMs = 5000, killTreeOnTimeout = false } = {}) {
  if (!isValidBaseRef(baseRef)) return { ok: false, reason: 'invalid_syntax' };
  try {
    const { stdout } = await gitIn(
      root,
      ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`],
      { timeout: timeoutMs, signal, killTreeOnTimeout },
    );
    const sha = stdout.trim();
    if (!isValidCommitSha(sha)) return { ok: false, reason: 'not_found' };
    return { ok: true, sha };
  } catch {
    return { ok: false, reason: 'not_found' };
  }
}

/**
 * 解析主仓的 `worktree list --porcelain` 输出。
 */
export async function listWorktrees(root, { signal, timeoutMs = 10_000, platform = process.platform, killTreeOnTimeout = false } = {}) {
  const out = await gitIn(root, ['worktree', 'list', '--porcelain'], { timeout: timeoutMs, signal, killTreeOnTimeout });
  const trees = [];
  let cur = null;
  for (const rawLine of out.stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('worktree ')) {
      if (cur) trees.push(cur);
      cur = { path: line.slice(9), branch: null, head: null };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice(5);
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    } else if (cur && line.startsWith('prunable')) {
      cur.prunable = true;
    }
  }
  if (cur) trees.push(cur);
  for (const t of trees) t.isMain = await sameWorktreePath(t.path, root, { platform });
  return trees;
}

/**
 * 工作树脏文件清单（porcelain -z 解析；不含 gitignored 文件）。
 */
export async function dirtyFiles(wtPath, { signal, timeoutMs = 10_000, killTreeOnTimeout = false } = {}) {
  const out = await gitIn(wtPath, ['status', '--porcelain=v1', '-z'], {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    signal,
    killTreeOnTimeout,
  });
  const tokens = out.stdout.split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tk = tokens[i];
    if (tk.length < 4) continue;
    const status = tk.slice(0, 2);
    files.push({ file: tk.slice(3), status: status.trim() });
    if (status.includes('R') || status.includes('C')) {
      i += 1;
      const from = tokens[i];
      if (from && status.includes('R')) files.push({ file: from, status: 'D', origin: true });
    }
  }
  return files;
}

/**
 * 托管工作树容器目录：`<主仓父目录>/<主仓名>-worktrees`。
 */
export function worktreeContainerFor(root, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  return pathMod.resolve(root, '..', `${pathMod.basename(root)}-worktrees`);
}

function makeOpError(code, status, message, extra = {}) {
  return Object.assign(new Error(message), { code, status, ...extra });
}

/**
 * 在 `<主仓父目录>/<主仓名>-worktrees/<name>` 创建托管 Worktree，分支为 `gui/<name>`。
 * 支持 AbortSignal 与默认 30s 超时；取消或失败时尽力清理半成品目录。
 */
export async function createManagedWorktree({
  cwd,
  root: givenRoot = null,
  name,
  base = null,
  recreateFromHead = false,
  strictName = false,
  disallowReuseBranch = false,
  signal,
  timeoutMs = 30_000,
  requireHead = false,
  killTreeOnTimeout = false,
} = {}) {
  const root = givenRoot || await findGitRoot(cwd, { signal, timeoutMs: Math.min(timeoutMs, 5000), killTreeOnTimeout });
  if (!root) {
    throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, 'not inside a git repo', { reason: 'not_git_repo' });
  }

  let validatedBase = null;
  if (base !== null && base !== undefined && base !== '') {
    const raw = String(base);
    if (!isValidBaseRef(raw)) {
      throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, `基线引用格式不合法: ${raw}`, { reason: 'invalid_base' });
    }
    const check = await verifyBaseRef(root, raw, { signal, timeoutMs: Math.min(timeoutMs, 5000), killTreeOnTimeout });
    if (!check.ok) {
      throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, `未找到基线引用: ${raw}`, { reason: 'base_not_found' });
    }
    validatedBase = raw;
  }

  // 已显式传入并核验通过 40 位提交 SHA（如已有独立 Worktree 锚定自身 HEAD）时跳过主仓 HEAD 检查，避免主仓 --orphan 误拦截
  if (requireHead && !(validatedBase && isValidCommitSha(validatedBase))) {
    const hasHead = await hasGitHead(root, { signal, timeoutMs: Math.min(timeoutMs, 5000), killTreeOnTimeout });
    if (!hasHead) {
      throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, '仓库尚无提交记录，请先创建至少一个提交', { reason: 'no_head' });
    }
  }

  const container = worktreeContainerFor(root);
  if (isPathInside(root, homedir()) && !isPathInside(container, homedir())) {
    throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, 'worktree container would fall outside $HOME', { reason: 'outside_home' });
  }

  let safeName;
  if (strictName) {
    const isAutoNaming = name === undefined || name === null || (!disallowReuseBranch && name === '');
    if (isAutoNaming) {
      if (disallowReuseBranch) {
        // r373: 最多 8 次同时避撞目标目录（lstat ENOENT）与 refs/heads/gui/<picked> 分支
        let chosen = null;
        for (let i = 0; i < 8; i += 1) {
          const picked = generateWorktreeName();
          let dirFree = false;
          try {
            await lstat(join(container, picked));
          } catch (e) {
            dirFree = e?.code === 'ENOENT';
          }
          if (!dirFree) continue;
          let refTaken = false;
          try {
            await gitIn(root, ['rev-parse', '--verify', '--quiet', `refs/heads/gui/${picked}`], {
              timeout: Math.min(timeoutMs, 5000),
              signal,
              killTreeOnTimeout,
            });
            refTaken = true;
          } catch {}
          if (!refTaken) {
            chosen = picked;
            break;
          }
        }
        if (!chosen) {
          throw makeOpError('WORKTREE_BRANCH_EXISTS', 409, '自动生成分支名称冲突，请稍后重试或手动指定名称', {
            reason: 'branch_exists',
          });
        }
        safeName = chosen;
      } else {
        // 自动命名：冲突安全，极低概率撞目录时最多重试 5 次
        let picked = generateWorktreeName();
        for (let i = 0; i < 5; i += 1) {
          try {
            await lstat(join(container, picked));
            picked = generateWorktreeName();
          } catch (e) {
            if (e?.code === 'ENOENT') break;
            break;
          }
        }
        safeName = picked;
      }
    } else {
      if (!isValidWorktreeName(name)) {
        throw makeOpError('INVALID_WORKTREE_NAME', 400, '工作树名称不合法：仅允许字母、数字、点、下划线与连字符，不得含空格、相对段或系统保留设备名', {
          reason: 'invalid_name',
        });
      }
      safeName = name;
    }
  } else {
    safeName = String(name || `session-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '-');
    if (!/[a-zA-Z0-9]/.test(safeName)) safeName = `session-${Date.now()}`;
  }

  await mkdir(container, { recursive: true });
  const target = join(container, safeName);
  const branch = `gui/${safeName}`;

  // F1: 建树前先用 lstat 检查目标是否已存在；已存在直接 409 拒返，绝不进入回滚删目录。
  let targetExistedBefore = false;
  try {
    await lstat(target);
    targetExistedBefore = true;
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      throw makeOpError('AUTO_WORKTREE_CREATE_FAILED', 500, 'failed to inspect worktree target', { reason: 'lstat_failed' });
    }
  }
  if (targetExistedBefore) {
    throw makeOpError('AUTO_WORKTREE_ALREADY_EXISTS', 409, `目标工作树目录已存在: ${safeName}`, {
      reason: 'target_exists',
    });
  }

  let branchExists = false;
  try {
    await gitIn(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
      timeout: Math.min(timeoutMs, 5000),
      signal,
      killTreeOnTimeout,
    });
    branchExists = true;
  } catch {}

  if (branchExists && !recreateFromHead) {
    const trees = await listWorktrees(root, { signal, timeoutMs: Math.min(timeoutMs, 10_000), killTreeOnTimeout });
    const inUse = trees.some((t) => !t.prunable && t.branch === branch);
    if (inUse) {
      throw makeOpError('WORKTREE_BRANCH_IN_USE', 409, `目标本地分支 ${branch} 已被其他工作树检出，请更换名称`, {
        reason: 'branch_in_use',
      });
    }
    if (disallowReuseBranch) {
      throw makeOpError('WORKTREE_BRANCH_EXISTS', 409, `目标本地分支 ${branch} 已存在，请更换其他名称`, {
        reason: 'branch_exists',
      });
    }
  }

  // 代码致命 #3: reuse 目录丢失重建时，先清理残留 prunable 并删除未被活跃工作树占用的受管旧分支，确保严格从当前 HEAD 重建。
  if (recreateFromHead && branchExists) {
    if (!branch.startsWith('gui/auto-')) {
      throw makeOpError('AUTO_WORKTREE_CREATE_FAILED', 409, `refusing to recreate non-managed branch: ${branch}`, {
        reason: 'unmanaged_branch',
      });
    }
    try { await gitIn(root, ['worktree', 'prune'], { timeout: 5000, signal, killTreeOnTimeout }); } catch {}
    const trees = await listWorktrees(root, { signal, timeoutMs: Math.min(timeoutMs, 10_000), killTreeOnTimeout });
    const inUse = trees.some((t) => !t.prunable && t.branch === branch);
    if (inUse) {
      throw makeOpError('AUTO_WORKTREE_CREATE_FAILED', 409, `managed branch still checked out: ${branch}`, {
        reason: 'branch_in_use',
      });
    }
    await gitIn(root, ['branch', '-D', '--', branch], { timeout: Math.min(timeoutMs, 10_000), signal, killTreeOnTimeout });
    branchExists = false;
  }

  const addArgs = recreateFromHead
    ? ['worktree', 'add', '-b', branch, '--', target, 'HEAD']
    : (branchExists
      ? ['worktree', 'add', '--', target, branch]
      : ['worktree', 'add', '-b', branch, '--', target, ...(validatedBase ? [validatedBase] : [])]);

  try {
    await gitIn(root, addArgs, { timeout: timeoutMs, signal, killTreeOnTimeout });
  } catch (err) {
    // 仅在新建前目标不存在、且目标严格位于 container 直接子目录且非符号链接时清理本次半成品
    if (!targetExistedBefore) {
      const isDirectChild = normPath(dirname(target)) === normPath(container);
      let isSymlink = false;
      let existsNow = false;
      try {
        const st = await lstat(target);
        existsNow = true;
        isSymlink = st.isSymbolicLink();
      } catch {}
      if (isDirectChild && !isSymlink) {
        if (existsNow) {
          try { await gitIn(root, ['worktree', 'remove', '--force', '--', target], { timeout: 5000, killTreeOnTimeout }); } catch {}
          try { await rm(target, { recursive: true, force: true }); } catch {}
        }
        try { await gitIn(root, ['worktree', 'prune'], { timeout: 5000, killTreeOnTimeout }); } catch {}
      }
      if (!branchExists) {
        try { await gitIn(root, ['branch', '-D', '--', branch], { timeout: 5000, killTreeOnTimeout }); } catch {}
      }
    }
    throw err;
  }

  let baseHead = null;
  try {
    const rev = await gitIn(target, ['rev-parse', 'HEAD'], { timeout: 5000, signal, killTreeOnTimeout });
    const sha = rev.stdout.trim();
    if (isValidCommitSha(sha)) baseHead = sha;
  } catch {}

  const projectHash = (await resolveProjectDirName(target)).name;
  return {
    path: target,
    branch,
    root,
    reusedBranch: branchExists,
    base: validatedBase,
    baseHead,
    projectHash,
  };
}

/**
 * 统计托管工作树的脏文件数与相对 baseHead 的领先提交数。
 * 使用 baseHead 前强制校验 40 位十六进制 SHA。
 */
export async function inspectWorktreeChanges(root, wtPath, baseHead, { signal, timeoutMs = 10_000 } = {}) {
  if (!isValidCommitSha(baseHead)) {
    throw makeOpError('AUTO_INVALID_INPUT', 400, 'invalid baseHead sha');
  }
  const files = await dirtyFiles(wtPath, { signal, timeoutMs });
  const dirtyFileCount = files.filter((f) => !f.origin).length;

  let aheadCommitCount = 0;
  const headRes = await gitIn(wtPath, ['rev-parse', 'HEAD'], { timeout: Math.min(timeoutMs, 5000), signal });
  const curHead = headRes.stdout.trim();
  if (!isValidCommitSha(curHead)) {
    throw makeOpError('AUTO_WORKTREE_INSPECT_FAILED', 500, 'invalid worktree HEAD sha');
  }
  if (curHead.toLowerCase() !== baseHead.toLowerCase()) {
    const cnt = await gitIn(root, ['rev-list', '--count', `${baseHead}..${curHead}`], {
      timeout: timeoutMs,
      signal,
    });
    const parsed = Number.parseInt(cnt.stdout.trim(), 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw makeOpError('AUTO_WORKTREE_INSPECT_FAILED', 500, 'invalid ahead commit count');
    }
    aheadCommitCount = parsed;
  }

  return { dirtyFileCount, aheadCommitCount, dirtyFiles: files };
}

/**
 * 移除托管 Worktree，并可选删除对应本地分支（分支名仅从 porcelain 列表解析，不信外部传参）。
 */
export async function removeManagedWorktree({
  cwd,
  root: givenRoot = null,
  wtPath,
  force = false,
  deleteBranch = false,
  safeDeleteBranch = false,
  allowedBranchPrefix = null,
  branchesToDelete = null,
  listedEntry = null,
  mainBranch: givenMainBranch = null,
  signal,
  timeoutMs = 15_000,
  killTreeOnTimeout = false,
} = {}) {
  const root = givenRoot || await findGitRoot(cwd, { signal, timeoutMs: 5000, killTreeOnTimeout });
  if (!root) {
    throw makeOpError('AUTO_WORKTREE_UNAVAILABLE', 400, 'not inside a git repo');
  }
  if (await sameWorktreePath(wtPath, root)) {
    throw makeOpError('AUTO_INVALID_INPUT', 400, 'refusing to remove main worktree');
  }

  let listed = listedEntry;
  let mainBranch = givenMainBranch;
  if (!listed || mainBranch === null) {
    try {
      const trees = await listWorktrees(root, { signal, timeoutMs: Math.min(timeoutMs, 10_000), killTreeOnTimeout });
      if (mainBranch === null) mainBranch = trees.find((t) => t.isMain)?.branch || null;
      if (!listed) {
        const canonWt = await canonicalizePathWithMissingTail(wtPath);
        for (const t of trees) {
          const canonT = await canonicalizePathWithMissingTail(t.path);
          if ((canonWt && canonT && canonWt === canonT) || await sameWorktreePath(t.path, wtPath)) {
            listed = t;
            break;
          }
        }
      }
    } catch {}
  }

  const branch = listed?.branch || null;
  const targetPath = listed?.path || wtPath;
  const cLocaleEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };

  let dirExists = false;
  try {
    await stat(targetPath);
    dirExists = true;
  } catch {}

  try {
    if (listed && listed.prunable && !dirExists) {
      await gitIn(root, ['worktree', 'prune'], { timeout: Math.min(timeoutMs, 10_000), signal, env: cLocaleEnv, killTreeOnTimeout });
    } else if (listed || dirExists) {
      const args = ['worktree', 'remove', ...(force ? ['--force'] : []), '--', targetPath];
      await gitIn(root, args, { timeout: timeoutMs, signal, env: cLocaleEnv, killTreeOnTimeout });
    } else if (deleteBranch) {
      // 目录与注册条目已不在，幂等 prune 以解除潜在残留引用锁定，保障后续删分支成功
      try {
        await gitIn(root, ['worktree', 'prune'], { timeout: Math.min(timeoutMs, 5000), signal, env: cLocaleEnv, killTreeOnTimeout });
      } catch {}
    }
  } catch (err) {
    if (isPathBusyError(err)) {
      throw makeOpError(
        'WORKTREE_PATH_BUSY',
        409,
        '工作树目录正被外部程序（如终端、编辑器或文件管理器）占用，请关闭占用该目录的程序后重试',
      );
    }
    throw err;
  }

  let branchDeleted = false;
  let branchError = null;
  if (deleteBranch) {
    const targets = Array.isArray(branchesToDelete)
      ? [...new Set(branchesToDelete.filter((b) => typeof b === 'string' && b))]
      : (branch ? [branch] : []);
    const flag = safeDeleteBranch ? '-d' : '-D';
    for (const targetBranch of targets) {
      if (mainBranch && targetBranch === mainBranch) {
        branchError = `拒绝删除主工作树当前所在分支: ${targetBranch}`;
      } else if (typeof allowedBranchPrefix === 'string' && allowedBranchPrefix && !targetBranch.startsWith(allowedBranchPrefix)) {
        branchError = `refusing to delete branch outside allowed prefix: ${targetBranch}`;
      } else if (!isSafeManagedBranchRefName(targetBranch, typeof allowedBranchPrefix === 'string' ? allowedBranchPrefix : '')) {
        branchError = `refusing to delete unsafe branch ref: ${targetBranch}`;
      } else {
        try {
          await gitIn(root, ['branch', flag, '--', targetBranch], { timeout: Math.min(timeoutMs, 10_000), signal, env: cLocaleEnv, killTreeOnTimeout });
          branchDeleted = true;
        } catch (e) {
          const msg = String(e?.stderr || e?.message || '');
          if (!/branch\s+['`"]?[^'\s`"]+['`"]?\s+not found/i.test(msg)) {
            branchError = msg;
          }
        }
      }
    }
  }

  return { ok: true, branch, branchDeleted, branchError };
}

// commit/merge 都要求仓库提交身份；环境未配置时兜底。
export const gitIdentityEnv = () => ({
  ...process.env,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'claude-gui',
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'gui@claude',
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'claude-gui',
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'gui@claude',
});

/**
 * 将 wtPath 检出的分支合并进主工作树当前分支（原样从 routes/worktree.js 抽取共用）。
 */
export async function mergeWorktreeIntoMain(root, wtPath) {
  const fail = (msg, statusCode) => { const e = new Error(msg); e.statusCode = statusCode; return e; };
  const trees = await listWorktrees(root, { timeoutMs: 10_000 });
  let hit = null;
  for (const t of trees) {
    if (await sameWorktreePath(t.path, wtPath)) {
      hit = t;
      break;
    }
  }
  const branch = hit?.branch || null;
  if (!branch) throw fail('该工作树处于 detached HEAD,没有可合并的分支', 400);

  let targetBranch;
  try {
    const sym = await gitIn(root, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 4000 });
    targetBranch = sym.stdout.trim();
  } catch {
    throw fail('主工作树处于 detached HEAD,无法确定合并目标分支', 400);
  }
  if (!targetBranch) throw fail('主工作树处于 detached HEAD,无法确定合并目标分支', 400);

  const st = await gitIn(root, ['status', '--porcelain'], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
  if (st.stdout.trim()) throw fail('主工作树有未提交改动,先提交或暂存后再合并', 409);

  let warning = null;
  try {
    const wst = await gitIn(wtPath, ['status', '--porcelain'], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    const n = wst.stdout.trim() ? wst.stdout.trim().split('\n').length : 0;
    if (n > 0) warning = `该工作树还有 ${n} 个未提交文件,本次合并不包含它们`;
  } catch {}

  let mergedCommits = 0;
  try {
    const c = await gitIn(root, ['rev-list', '--count', `HEAD..refs/heads/${branch}`], { timeout: 10_000 });
    mergedCommits = Number.parseInt(c.stdout.trim(), 10) || 0;
  } catch {}

  try {
    await gitIn(root, ['merge', '-m', `Merge branch '${branch}' (cc-gui)`, `refs/heads/${branch}`], {
      timeout: 30_000,
      env: gitIdentityEnv(),
    });
  } catch (err) {
    let conflicts = [];
    try {
      const d = await gitIn(root, ['diff', '--name-only', '--diff-filter=U'], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
      conflicts = d.stdout.split('\n').filter(Boolean);
    } catch {}
    try { await gitIn(root, ['merge', '--abort'], { timeout: 15_000 }); } catch {}
    const aborted = await gitIn(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { timeout: 4000 })
      .then(() => false, () => true);
    return {
      ok: false,
      branch,
      targetBranch,
      conflicts,
      error: conflicts.length
        ? (aborted ? '合并冲突,已自动取消合并' : '合并冲突且自动取消失败,主工作树处于合并中状态,请手动执行 git merge --abort')
        : (err.stderr || err.message),
    };
  }

  let sha = null;
  try { sha = (await gitIn(root, ['rev-parse', 'HEAD'], { timeout: 4000 })).stdout.trim(); } catch {}
  return { ok: true, branch, targetBranch, mergedCommits, sha, warning };
}
