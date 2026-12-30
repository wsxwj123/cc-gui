// r326: 内置核心运行环境解析、安全锚定、清单校验、子进程环境注入与诊断快照。
// 设计原则：
// 1. 严禁读取任何外部环境变量覆写内置运行时根目录；
// 2. 锚点上移至应用资源根（resourcesRoot），逐级 lstat 检查拒绝符号链与重解析点逃逸；
//    仅非 Windows 的 bin/npm、bin/npx 允许包内相对软链指向 bundled-runtime/lib/node_modules/npm/...；
// 3. manifest.json 读取强限 1 MiB、拒符号链、拒原型污染键（__proto__/constructor/prototype）；
// 4. 运行态回退一致性：若 CGUI_BUNDLED_NODE_FALLBACK=1 或 process.execPath != 内置 Node，
//    node/npm/npx 跳过内置并在诊断与 env-check 如实反映 fallback_system；
// 5. 诊断函数保持纯本地、零子进程、零联网、零写盘，主目录路径脱敏为 ~ 形态。
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { inferResourcesRoot } from './resources-root.js';
import { isPathInsideWith, isWindowsNetworkPath, stripWin32LongPrefix } from './safe-path.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(MODULE_DIR, '..', '..');

export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const TOOLCHAIN_KEYS = Object.freeze(['node', 'uv', 'rg', 'cloudflared', 'gitBash']);
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FALLBACK_REASON_ENUM = new Set([
  'validation_failed',
  'spawn_error',
  'early_exit',
  'timeout',
  'process_not_bundled',
  'fallback_flag',
  'partial_runtime',
  'invalid_runtime',
]);
const ALLOWED_SIGNATURE_MODES = new Set(['none', 'adhoc', 'cert']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const DEVICE_NS_RE = /^[\\/]{2}[.?][\\/]/;
const WIN_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

const TOOL_REL_MAP = Object.freeze({
  node: (win) => (win ? 'bin/node.exe' : 'bin/node'),
  npm: (win) => (win ? 'bin/npm.cmd' : 'bin/npm'),
  npx: (win) => (win ? 'bin/npx.cmd' : 'bin/npx'),
  uv: (win) => (win ? 'bin/uv.exe' : 'bin/uv'),
  uvx: (win) => (win ? 'bin/uvx.exe' : 'bin/uvx'),
  rg: (win) => (win ? 'bin/rg.exe' : 'bin/rg'),
  cloudflared: (win) => (win ? 'bin/cloudflared.exe' : 'bin/cloudflared'),
  git: (win) => (win ? 'git/cmd/git.exe' : null),
  bash: (win) => (win ? 'git/bin/bash.exe' : null),
});

const TOOL_KEY_TO_BIN = Object.freeze({
  node: 'node',
  uv: 'uv',
  rg: 'rg',
  cloudflared: 'cloudflared',
  gitBash: 'bash',
});

function pathModuleFor(platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normCase(p, platform = process.platform) {
  const s = stripWin32LongPrefix(String(p ?? ''));
  return platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s;
}

function sanitizeFallbackReason(raw) {
  const v = typeof raw === 'string' ? raw.trim() : '';
  return FALLBACK_REASON_ENUM.has(v) ? v : 'fallback_flag';
}

function isUnsafeRawPath(p, platform = process.platform) {
  if (typeof p !== 'string' || !p) return true;
  if (CTRL_CHAR_RE.test(p)) return true;
  if (platform === 'win32') {
    if (DEVICE_NS_RE.test(p)) return true;
    if (isWindowsNetworkPath(p, platform)) return true;
  }
  return false;
}

/** 验证清单或锁文件中的正斜杠相对路径（禁绝对、盘符、..、.、空段、控制字符、ADS、保留设备名、尾点空格）。 */
export function isSafeRelativeManifestPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  if (CTRL_CHAR_RE.test(relPath)) return false;
  if (relPath.includes('\\')) return false;
  if (relPath.startsWith('/') || relPath.endsWith('/')) return false;
  if (/^[A-Za-z]:/.test(relPath)) return false;
  const parts = relPath.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (seg.includes(':')) return false;
    if (/[ .]$/.test(seg)) return false;
    if (WIN_RESERVED_NAME_RE.test(seg)) return false;
  }
  return true;
}

/** 解析 JSON 并拒绝任意层级的原型污染键（__proto__/constructor/prototype）。 */
export function parseSafeJsonObject(rawText) {
  if (typeof rawText !== 'string') throw new Error('JSON 内容不是字符串');
  const parsed = JSON.parse(rawText, function reviver(key, value) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new Error(`检测到禁止的原型污染键: ${key}`);
    }
    return value;
  });
  // 二次显式检查字符串层：JSON.parse 的 reviver 在某些引擎下不总能拦截顶层 __proto__ 的特殊定义
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 顶层必须是对象');
  }
  const hasForbiddenKey = /"(?:__proto__|constructor|prototype)"\s*:/.test(rawText);
  if (hasForbiddenKey) {
    throw new Error('检测到禁止的原型污染键');
  }
  return parsed;
}

function lstatSafe(p, lstatFn = fs.lstatSync) {
  try {
    return lstatFn(p);
  } catch {
    return null;
  }
}

function realpathSafe(p, realpathFn = fs.realpathSync) {
  try {
    const raw = realpathFn.native ? realpathFn.native(p) : realpathFn(p);
    return typeof raw === 'string' && raw ? stripWin32LongPrefix(raw) : null;
  } catch {
    return null;
  }
}

/**
 * 从 anchor 向下逐级 lstat 检查 relPath 的每一个路径段及目标本身。
 * - 不允许任何段为符号链（Windows 的 NTFS Junction/reparse point 在 Node lstat 中表现为 isSymbolicLink()）；
 * - allowTerminalRelativeSymlinkRoot 若非空，则仅允许末端为相对符号链，且其 realpath 严格落在指定根内。
 */
export function verifyPathChainFromAnchor(anchorDir, relSegments, {
  platform = process.platform,
  lstatFn = fs.lstatSync,
  realpathFn = fs.realpathSync,
  readlinkFn = fs.readlinkSync,
  allowTerminalRelativeSymlinkRoot = null,
  expectDir = false,
  expectExecutable = false,
} = {}) {
  const pathApi = pathModuleFor(platform);
  if (isUnsafeRawPath(anchorDir, platform)) return { ok: false, reason: 'unsafe_anchor' };
  const anchorReal = realpathSafe(anchorDir, realpathFn);
  if (!anchorReal || isUnsafeRawPath(anchorReal, platform)) return { ok: false, reason: 'anchor_unresolved' };

  let cur = pathApi.resolve(stripWin32LongPrefix(anchorDir));
  const segs = Array.isArray(relSegments) ? relSegments : String(relSegments).split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!seg || seg === '.' || seg === '..' || CTRL_CHAR_RE.test(seg) || seg.includes('/') || seg.includes('\\')) {
      return { ok: false, reason: 'invalid_segment' };
    }
    const isLast = i === segs.length - 1;
    cur = pathApi.join(cur, seg);
    const lst = lstatSafe(cur, lstatFn);
    if (!lst) return { ok: false, reason: 'missing' };

    if (lst.isSymbolicLink()) {
      if (!isLast || !allowTerminalRelativeSymlinkRoot || platform === 'win32') {
        return { ok: false, reason: 'symlink_rejected' };
      }
      let targetLink = '';
      try { targetLink = readlinkFn(cur); } catch { return { ok: false, reason: 'symlink_unreadable' }; }
      if (!targetLink || pathApi.isAbsolute(targetLink) || CTRL_CHAR_RE.test(targetLink)) {
        return { ok: false, reason: 'symlink_not_relative' };
      }
      const allowedRootReal = realpathSafe(allowTerminalRelativeSymlinkRoot, realpathFn);
      const targetReal = realpathSafe(cur, realpathFn);
      if (!allowedRootReal || !targetReal || isUnsafeRawPath(targetReal, platform)) {
        return { ok: false, reason: 'symlink_unresolved' };
      }
      if (!isPathInsideWith(pathApi, targetReal, allowedRootReal) || !isPathInsideWith(pathApi, targetReal, anchorReal)) {
        return { ok: false, reason: 'symlink_escape' };
      }
      const targetSt = lstatSafe(targetReal, lstatFn);
      if (!targetSt || !targetSt.isFile()) return { ok: false, reason: 'not_regular_file' };
      if (targetSt.size <= 0) return { ok: false, reason: 'empty_file' };
      if (expectExecutable && (targetSt.mode & 0o111) === 0) return { ok: false, reason: 'not_executable' };
      return { ok: true, path: targetReal, realPath: targetReal, size: targetSt.size, isSymlinkAllowed: true };
    }

    if (isLast) {
      if (expectDir) {
        if (!lst.isDirectory()) return { ok: false, reason: 'not_directory' };
      } else {
        if (!lst.isFile()) return { ok: false, reason: 'not_regular_file' };
        if (lst.size <= 0) return { ok: false, reason: 'empty_file' };
        if (expectExecutable && platform !== 'win32' && (lst.mode & 0o111) === 0) {
          return { ok: false, reason: 'not_executable' };
        }
      }
    } else if (!lst.isDirectory()) {
      return { ok: false, reason: 'parent_not_directory' };
    }
  }

  const finalReal = realpathSafe(cur, realpathFn);
  if (!finalReal || isUnsafeRawPath(finalReal, platform)) return { ok: false, reason: 'unresolved' };
  if (!isPathInsideWith(pathApi, finalReal, anchorReal)) return { ok: false, reason: 'anchor_escape' };
  return { ok: true, path: finalReal, realPath: finalReal, isSymlinkAllowed: false };
}

/** 安全读取并白名单校验 manifest.json（限 1 MiB、拒符号链、拒原型污染键）。 */
export function readAndValidateManifest(anchorDir, runtimeRelSegs, {
  platform = process.platform,
  lstatFn = fs.lstatSync,
  realpathFn = fs.realpathSync,
  readFileFn = fs.readFileSync,
} = {}) {
  const pathApi = pathModuleFor(platform);
  const segs = [...runtimeRelSegs, 'manifest.json'];
  const check = verifyPathChainFromAnchor(anchorDir, segs, { platform, lstatFn, realpathFn });
  if (!check.ok) return { ok: false, reason: check.reason === 'missing' ? 'manifest_missing' : `manifest_${check.reason}` };

  const st = lstatSafe(check.realPath, lstatFn);
  if (!st || !st.isFile() || st.isSymbolicLink()) return { ok: false, reason: 'manifest_not_regular_file' };
  if (st.size > MAX_MANIFEST_BYTES) return { ok: false, reason: 'manifest_too_large' };

  let buf;
  try {
    buf = readFileFn(check.realPath);
  } catch {
    return { ok: false, reason: 'manifest_unreadable' };
  }
  const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  if (rawBuf.length > MAX_MANIFEST_BYTES) return { ok: false, reason: 'manifest_too_large' };

  let rawObj;
  try {
    rawObj = parseSafeJsonObject(rawBuf.toString('utf8'));
  } catch {
    return { ok: false, reason: 'manifest_invalid_json' };
  }

  const schemaVersion = Object.hasOwn(rawObj, 'schemaVersion') ? rawObj.schemaVersion : null;
  const target = Object.hasOwn(rawObj, 'target') ? rawObj.target : null;
  const generatedAt = Object.hasOwn(rawObj, 'generatedAt') ? rawObj.generatedAt : null;
  const signatureMode = Object.hasOwn(rawObj, 'signatureMode') ? rawObj.signatureMode : null;
  const npmVersion = Object.hasOwn(rawObj, 'npmVersion') && typeof rawObj.npmVersion === 'string' ? rawObj.npmVersion : null;
  const rawTools = Object.hasOwn(rawObj, 'tools') && rawObj.tools && typeof rawObj.tools === 'object' && !Array.isArray(rawObj.tools)
    ? rawObj.tools
    : null;
  const rawFiles = Object.hasOwn(rawObj, 'files') && Array.isArray(rawObj.files) ? rawObj.files : null;

  if (schemaVersion !== 1 || typeof target !== 'string' || !target || !ALLOWED_SIGNATURE_MODES.has(signatureMode) || !rawTools || !rawFiles) {
    return { ok: false, reason: 'manifest_invalid_schema' };
  }
  if (typeof generatedAt !== 'string' || !ISO_UTC_RE.test(generatedAt)) {
    return { ok: false, reason: 'manifest_invalid_timestamp' };
  }

  const tools = Object.create(null);
  for (const key of Object.keys(rawTools)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) return { ok: false, reason: 'manifest_forbidden_key' };
    const t = rawTools[key];
    if (!t || typeof t !== 'object' || Array.isArray(t)) return { ok: false, reason: 'manifest_invalid_tool' };
    const entry = Object.hasOwn(t, 'entry') && typeof t.entry === 'string' ? t.entry : null;
    if (entry !== null && !isSafeRelativeManifestPath(entry)) return { ok: false, reason: 'manifest_invalid_path' };
    tools[key] = {
      version: Object.hasOwn(t, 'version') && typeof t.version === 'string' ? t.version : null,
      license: Object.hasOwn(t, 'license') && typeof t.license === 'string' ? t.license : null,
      emulated: Object.hasOwn(t, 'emulated') ? Boolean(t.emulated) : false,
      entry,
    };
  }

  const files = [];
  for (const f of rawFiles) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return { ok: false, reason: 'manifest_invalid_file' };
    const rel = Object.hasOwn(f, 'path') ? f.path : null;
    const size = Object.hasOwn(f, 'size') ? f.size : null;
    const sha256 = Object.hasOwn(f, 'sha256') ? f.sha256 : null;
    const executable = Object.hasOwn(f, 'executable') ? Boolean(f.executable) : false;
    if (!isSafeRelativeManifestPath(rel) || rel.includes('node_modules/npm/')) {
      return { ok: false, reason: 'manifest_invalid_file_path' };
    }
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
      return { ok: false, reason: 'manifest_invalid_file_size' };
    }
    if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) {
      return { ok: false, reason: 'manifest_invalid_file_hash' };
    }
    files.push({ path: rel, size, sha256, executable });
  }

  return {
    ok: true,
    manifest: {
      schemaVersion,
      target,
      generatedAt,
      signatureMode,
      npmVersion,
      tools,
      files,
    },
    manifestPath: pathApi.resolve(check.realPath),
  };
}

function defaultAnchorAndCandidates({ resourcesDir, repoRoot, platform = process.platform }) {
  const resRoot = resourcesDir !== undefined
    ? resourcesDir
    : (process.resourcesPath || inferResourcesRoot(MODULE_DIR, ['server', 'utils']));
  if (resRoot) {
    return {
      anchorDir: resRoot,
      isPackaged: true,
      candidates: [
        ['_up_', 'vendor', 'bundled-runtime'],
        ['vendor', 'bundled-runtime'],
      ],
    };
  }
  const repo = repoRoot || DEFAULT_REPO_ROOT;
  return {
    anchorDir: repo,
    isPackaged: false,
    candidates: [['vendor', 'bundled-runtime']],
  };
}

function hasPartialMarker(runtimeDir, readdirFn = fs.readdirSync) {
  try {
    const names = readdirFn(runtimeDir);
    return names.includes('.partial');
  } catch {
    return false;
  }
}

/**
 * 探测并校验随包运行时根目录与清单（绝不读取任何外部环境变量覆写目录）。
 */
export function resolveBundledRuntimeInfo({
  resourcesDir = undefined,
  repoRoot = undefined,
  execPath = process.execPath,
  platform = process.platform,
  lstatFn = fs.lstatSync,
  realpathFn = fs.realpathSync,
  readFileFn = fs.readFileSync,
  readdirFn = fs.readdirSync,
} = {}) {
  const pathApi = pathModuleFor(platform);
  const { anchorDir, isPackaged, candidates } = defaultAnchorAndCandidates({ resourcesDir, repoRoot, platform });

  const inspectCandidate = (candAnchor, relSegs, packagedFlag) => {
    const dirPath = pathApi.join(candAnchor, ...relSegs);
    const lst = lstatSafe(dirPath, lstatFn);
    if (!lst) return null;
    const dirCheck = verifyPathChainFromAnchor(candAnchor, relSegs, {
      platform,
      lstatFn,
      realpathFn,
      expectDir: true,
    });
    if (!dirCheck.ok) {
      return {
        available: true,
        valid: false,
        partial: false,
        status: 'invalid',
        reason: dirCheck.reason,
        anchorDir: candAnchor,
        runtimeDir: null,
        runtimeRelSegs: relSegs,
        manifest: null,
        isPackaged: packagedFlag,
      };
    }

    const partial = hasPartialMarker(dirCheck.realPath, readdirFn);
    if (partial) {
      return {
        available: true,
        valid: false,
        partial: true,
        status: 'partial',
        reason: 'partial_runtime',
        anchorDir: candAnchor,
        runtimeDir: dirCheck.realPath,
        runtimeRelSegs: relSegs,
        manifest: null,
        isPackaged: packagedFlag,
      };
    }

    const mRes = readAndValidateManifest(candAnchor, relSegs, { platform, lstatFn, realpathFn, readFileFn });
    if (!mRes.ok) {
      return {
        available: true,
        valid: false,
        partial: false,
        status: 'invalid',
        reason: mRes.reason,
        anchorDir: candAnchor,
        runtimeDir: dirCheck.realPath,
        runtimeRelSegs: relSegs,
        manifest: null,
        isPackaged: packagedFlag,
      };
    }

    return {
      available: true,
      valid: true,
      partial: false,
      status: 'ready',
      reason: null,
      anchorDir: candAnchor,
      runtimeDir: dirCheck.realPath,
      runtimeRelSegs: relSegs,
      manifest: mRes.manifest,
      isPackaged: packagedFlag,
    };
  };

  for (const relSegs of candidates) {
    const found = inspectCandidate(anchorDir, relSegs, isPackaged);
    if (found) return found;
  }

  // r360: 若默认资源根与仓库根均无 bundled-runtime，且调用方未显式覆写目录，
  // 检查当前 Node 进程自身是否正由某个合法 bundled-runtime/bin/node 启动（零环境变量，走同源锚点与清单校验）。
  if (resourcesDir === undefined && repoRoot === undefined && typeof execPath === 'string' && execPath) {
    const cleanExec = stripWin32LongPrefix(execPath);
    const binDir = pathApi.dirname(cleanExec);
    if (normCase(pathApi.basename(binDir), platform) === 'bin') {
      const rtDir = pathApi.dirname(binDir);
      const rtName = pathApi.basename(rtDir);
      const execAnchor = pathApi.dirname(rtDir);
      if (rtName && execAnchor && execAnchor !== rtDir && lstatSafe(pathApi.join(rtDir, 'manifest.json'), lstatFn)) {
        const found = inspectCandidate(execAnchor, [rtName], false);
        if (found) return found;
      }
    }
  }

  return {
    available: false,
    valid: false,
    partial: false,
    status: 'missing',
    reason: 'runtime_missing',
    anchorDir,
    runtimeDir: null,
    runtimeRelSegs: null,
    manifest: null,
    isPackaged,
  };
}

const MAX_UNIX_NPM_WRAPPER_BYTES = 64 * 1024;

/** r360: 校验非 Windows 随包 bin/npm、bin/npx 是否为完好实体 #!/bin/sh 包装脚本（非软链、非解引用残骸）。 */
export function isValidUnixNpmWrapper(filePath, {
  toolName = null,
  lstatFn = fs.lstatSync,
  readFileFn = fs.readFileSync,
} = {}) {
  const lst = lstatSafe(filePath, lstatFn);
  if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > MAX_UNIX_NPM_WRAPPER_BYTES) return false;
  if ((lst.mode & 0o111) === 0) return false;
  let head = '';
  try {
    const raw = readFileFn(filePath);
    head = (Buffer.isBuffer(raw) ? raw.subarray(0, 4096).toString('utf8') : String(raw).slice(0, 4096));
  } catch {
    return false;
  }
  if (/require\s*\(\s*['"]\.\.\/lib\/cli\.js['"]\s*\)/.test(head)) return false;
  if (!/^#!\/bin\/sh(?:\r?\n|$)/.test(head)) return false;
  const expectedName = toolName || path.posix.basename(String(filePath));
  if (expectedName === 'npm' || expectedName === 'npx') {
    return head.includes(`../lib/node_modules/npm/bin/${expectedName}-cli.js`);
  }
  return /\.\.\/lib\/node_modules\/npm\/bin\/(?:npm|npx)-cli\.js/.test(head);
}

function validateSingleBundledTool(info, toolName, {
  platform = process.platform,
  lstatFn = fs.lstatSync,
  realpathFn = fs.realpathSync,
  readlinkFn = fs.readlinkSync,
  readFileFn = fs.readFileSync,
} = {}) {
  const win = platform === 'win32';
  const relFn = Object.hasOwn(TOOL_REL_MAP, toolName) ? TOOL_REL_MAP[toolName] : null;
  if (!relFn || !info?.available || !info.runtimeDir || !info.runtimeRelSegs) return null;
  if (!info.valid || info.partial || !info.manifest) return null;

  const rel = relFn(win);
  if (!rel) return null;
  const relParts = rel.split('/');

  if (!win && (toolName === 'npm' || toolName === 'npx')) {
    const check = verifyPathChainFromAnchor(info.anchorDir, [...info.runtimeRelSegs, ...relParts], {
      platform,
      lstatFn,
      realpathFn,
      readlinkFn,
      expectExecutable: true,
    });
    if (!check.ok || !isValidUnixNpmWrapper(check.realPath, { toolName, lstatFn, readFileFn })) {
      return { ok: false, reason: 'broken_npm_wrapper', path: null };
    }
    const cliCheck = verifyPathChainFromAnchor(
      info.anchorDir,
      [...info.runtimeRelSegs, 'lib', 'node_modules', 'npm', 'bin', `${toolName}-cli.js`],
      { platform, lstatFn, realpathFn },
    );
    if (!cliCheck.ok) {
      return { ok: false, reason: 'broken_npm_wrapper', path: null };
    }
    const meta = Object.hasOwn(info.manifest.tools, 'node') ? info.manifest.tools.node : null;
    return {
      ok: true,
      path: check.realPath,
      version: info.manifest.npmVersion || meta?.version || null,
      license: meta?.license || null,
      emulated: Boolean(meta?.emulated),
      source: 'bundled',
      bundled: true,
    };
  }

  const check = verifyPathChainFromAnchor(info.anchorDir, [...info.runtimeRelSegs, ...relParts], {
    platform,
    lstatFn,
    realpathFn,
    readlinkFn,
    expectExecutable: !win,
  });
  if (!check.ok) return { ok: false, reason: check.reason, path: null };

  const TOOL_MANIFEST_ALIAS = Object.freeze({ bash: 'git', uvx: 'uv' });
  const manifestKey = Object.hasOwn(TOOL_MANIFEST_ALIAS, toolName) ? TOOL_MANIFEST_ALIAS[toolName] : toolName;
  const meta = Object.hasOwn(info.manifest.tools, manifestKey) ? info.manifest.tools[manifestKey] : null;
  const version = meta?.version ?? (toolName === 'npm' || toolName === 'npx' ? info.manifest.npmVersion : null);
  return {
    ok: true,
    path: check.realPath,
    version: version || null,
    license: meta?.license || null,
    emulated: Boolean(meta?.emulated),
    source: 'bundled',
    bundled: true,
  };
}

/**
 * r360: 检查非 Windows 随包 bin/ 目录的健康状态；若 bin/npm 或 bin/npx 存在且受损（如旧装机包解引用残骸），
 * 判定 safeForPathPrepend: false，令 PATH 将其降级至末尾，避免遮蔽系统健康 npx 同时保留无系统 uv 机器上的随包 uvx 兜底。
 */
export function inspectBundledBinDirHealth(info, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32') return { safeForPathPrepend: true, reason: null };
  if (!info?.valid || info.partial || !info.runtimeDir || !info.runtimeRelSegs) {
    return { safeForPathPrepend: false, reason: info?.reason || 'runtime_unavailable' };
  }
  const pathApi = pathModuleFor(platform);
  const lstatFn = opts.lstatFn || fs.lstatSync;
  for (const toolName of ['npm', 'npx']) {
    const p = pathApi.join(info.runtimeDir, 'bin', toolName);
    if (!lstatSafe(p, lstatFn)) continue;
    const chk = validateSingleBundledTool(info, toolName, { ...opts, platform });
    if (!chk?.ok) {
      return { safeForPathPrepend: false, reason: chk?.reason || 'broken_npm_wrapper', brokenTool: toolName };
    }
  }
  return { safeForPathPrepend: true, reason: null };
}

/**
 * r360: Windows 随包 node.exe + {npx,npm}-cli.js 锚定解析（零 cmd.exe，支持含空格与 & 的路径）。
 */
export function resolveBundledNpmCliScript(toolName, opts = {}) {
  if (toolName !== 'npx' && toolName !== 'npm') return null;
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return null;
  const env = opts.env || process.env;
  const execPath = opts.execPath || process.execPath;
  const info = opts._runtimeInfo || resolveBundledRuntimeInfo({ ...opts, platform });
  if (!info.valid || info.partial || !info.runtimeDir || !info.runtimeRelSegs) return null;

  const nodeCheck = validateSingleBundledTool(info, 'node', { ...opts, platform });
  if (!nodeCheck?.ok) return null;
  const fb = isBundledNodeFallbackActive({
    env,
    execPath,
    bundledNodePath: nodeCheck.path,
    platform,
  });
  if (fb.active) return null;

  const cliCheck = verifyPathChainFromAnchor(
    info.anchorDir,
    [...info.runtimeRelSegs, 'bin', 'node_modules', 'npm', 'bin', `${toolName}-cli.js`],
    {
      platform,
      lstatFn: opts.lstatFn || fs.lstatSync,
      realpathFn: opts.realpathFn || fs.realpathSync,
      readlinkFn: opts.readlinkFn || fs.readlinkSync,
    },
  );
  if (!cliCheck.ok) return null;
  return {
    nodePath: nodeCheck.path,
    cliScript: cliCheck.realPath,
    source: 'bundled',
  };
}

/** 判定当前 Node 进程是否处于随包 Node 回退模式（环境变量大小写不敏感读取）。 */
export function isBundledNodeFallbackActive({
  env = process.env,
  execPath = process.execPath,
  bundledNodePath = null,
  platform = process.platform,
} = {}) {
  const fbFlag = readEnvCaseInsensitive(env, 'CGUI_BUNDLED_NODE_FALLBACK', 'win32');
  if (String(fbFlag ?? '') === '1') {
    const fbReason = readEnvCaseInsensitive(env, 'CGUI_BUNDLED_NODE_FALLBACK_REASON', 'win32');
    return { active: true, reason: sanitizeFallbackReason(fbReason) };
  }
  if (bundledNodePath) {
    const curReal = realpathSafe(execPath) || execPath;
    const bundReal = realpathSafe(bundledNodePath) || bundledNodePath;
    if (normCase(curReal, platform) !== normCase(bundReal, platform)) {
      return { active: true, reason: 'process_not_bundled' };
    }
  }
  return { active: false, reason: null };
}

/**
 * 解析受管工具的随包内置路径；若未就绪、校验失败或处于 Node 回退态（针对 node/npm/npx）则返回 null。
 */
export function resolveBundledTool(name, opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const execPath = opts.execPath || process.execPath;
  const info = opts._runtimeInfo || resolveBundledRuntimeInfo({ ...opts, platform });
  if (!info.valid || info.partial) return null;

  if (name === 'node' || name === 'npm' || name === 'npx') {
    const nodeCheck = validateSingleBundledTool(info, 'node', { ...opts, platform });
    if (!nodeCheck?.ok) return null;
    const fb = isBundledNodeFallbackActive({
      env,
      execPath,
      bundledNodePath: nodeCheck.path,
      platform,
    });
    if (fb.active) return null;
    if (name === 'node') return nodeCheck;
  }

  const res = validateSingleBundledTool(info, name, { ...opts, platform });
  return res?.ok ? res : null;
}

/** 剥离单个 Windows PATH 条目的首尾成对引号；拒未闭合/内嵌引号。 */
function stripPairedQuotes(seg, platform) {
  let s = String(seg ?? '').trim();
  if (!s) return null;
  if (platform === 'win32') {
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      s = s.slice(1, -1).trim();
    }
    if (s.includes('"')) return null;
  }
  return s || null;
}

/** 清洗并过滤 PATH 目录列表：丢弃空段、`.`、`..`、相对路径、控制字符、UNC/设备路径及位于 workspaceCwd 内的目录；按大小写不敏感去重。 */
export function filterPathDirs(rawPath, {
  platform = process.platform,
  workspaceCwd = null,
  realpathFn = fs.realpathSync,
} = {}) {
  const pathApi = pathModuleFor(platform);
  const sep = platform === 'win32' ? ';' : ':';
  const items = Array.isArray(rawPath) ? rawPath : String(rawPath ?? '').split(sep);

  let wsReal = null;
  if (typeof workspaceCwd === 'string' && workspaceCwd.trim() && !isUnsafeRawPath(workspaceCwd, platform)) {
    wsReal = realpathSafe(workspaceCwd, realpathFn) || pathApi.resolve(stripWin32LongPrefix(workspaceCwd));
  }

  const seen = new Set();
  const out = [];
  for (const rawItem of items) {
    const item = stripPairedQuotes(rawItem, platform);
    if (!item) continue;
    if (isUnsafeRawPath(item, platform)) continue;
    if (platform === 'win32') {
      if (!DRIVE_ABS_RE.test(item) || item.slice(2).includes(':')) continue;
    } else if (!item.startsWith('/')) {
      continue;
    }
    const segs = item.split(/[\\/]+/).filter(Boolean);
    if (segs.some((s) => s === '.' || s === '..')) continue;

    const resolved = pathApi.resolve(item);
    if (wsReal) {
      const candReal = realpathSafe(resolved, realpathFn) || resolved;
      if (isPathInsideWith(pathApi, candReal, wsReal)) continue;
    }
    const key = normCase(resolved, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

function readEnvPathValue(env, platform) {
  if (!env || typeof env !== 'object') return '';
  if (platform !== 'win32') return typeof env.PATH === 'string' ? env.PATH : '';
  const parts = [];
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === 'path' && typeof env[k] === 'string' && env[k]) {
      parts.push(env[k]);
    }
  }
  return parts.join(';');
}

function readEnvCaseInsensitive(env, keyName, platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, keyName) ? env[keyName] : undefined;
  const target = keyName.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === target) return env[k];
  }
  return undefined;
}

/** 仅从经过过滤的合法绝对 PATH 目录查找系统可执行文件（绝不命中工作区目录）。 */
export function resolveSystemToolFromPath(name, {
  env = process.env,
  platform = process.platform,
  workspaceCwd = null,
  lstatFn = fs.lstatSync,
  statFn = fs.statSync,
  realpathFn = fs.realpathSync,
} = {}) {
  if (typeof name !== 'string' || !name || /[\\/]/.test(name) || CTRL_CHAR_RE.test(name)) return null;
  const pathApi = pathModuleFor(platform);
  const dirs = filterPathDirs(readEnvPathValue(env, platform), { platform, workspaceCwd, realpathFn });
  const wsReal = (typeof workspaceCwd === 'string' && workspaceCwd.trim() && !isUnsafeRawPath(workspaceCwd, platform))
    ? (realpathSafe(workspaceCwd, realpathFn) || pathApi.resolve(stripWin32LongPrefix(workspaceCwd)))
    : null;

  const win = platform === 'win32';
  const candidatesForDir = (dir) => {
    if (!win) return [pathApi.join(dir, name)];
    if (/\.(exe|cmd|bat)$/i.test(name)) return [pathApi.join(dir, name)];
    return [
      pathApi.join(dir, `${name}.exe`),
      pathApi.join(dir, `${name}.cmd`),
      pathApi.join(dir, `${name}.bat`),
    ];
  };

  for (const dir of dirs) {
    for (const cand of candidatesForDir(dir)) {
      try {
        const st = statFn(cand);
        if (!st || !st.isFile()) continue;
        if (!win && (st.mode & 0o111) === 0) continue;
        // 再次确认真实路径不在工作区内，防外部目录内的软链绕回工作区
        const real = realpathSafe(cand, realpathFn) || pathApi.resolve(cand);
        if (isUnsafeRawPath(real, platform)) continue;
        if (wsReal && isPathInsideWith(pathApi, real, wsReal)) continue;
        void lstatFn;
        return { path: pathApi.resolve(cand), source: 'system', bundled: false };
      } catch {
        // 继续探测下一候选
      }
    }
  }
  return null;
}

/** 统一工具解析：随包内置优先 → 过滤后系统 PATH 回退。 */
export function resolveTool(name, opts = {}) {
  const bundled = resolveBundledTool(name, opts);
  if (bundled) {
    return {
      installed: true,
      path: bundled.path,
      version: bundled.version,
      license: bundled.license,
      emulated: bundled.emulated,
      source: 'bundled',
      bundled: true,
    };
  }
  const sys = resolveSystemToolFromPath(name, opts);
  if (sys) {
    return {
      installed: true,
      path: sys.path,
      version: null,
      license: null,
      emulated: false,
      source: 'system',
      bundled: false,
    };
  }
  return {
    installed: false,
    path: null,
    version: null,
    license: null,
    emulated: false,
    source: null,
    bundled: false,
  };
}

/**
 * r360: 返回内置工具目录 PATH 注入计划 { prependDirs, appendDirs, health }：
 * - 正常健康 bin/ 与 Windows git/cmd 归入 prependDirs（置于 PATH 首位）；
 * - 非 Windows 下若 bin/npm 或 bin/npx 受损（如历史解引用残骸），bin/ 降级至 appendDirs（置于 PATH 末尾）。
 */
export function getBundledBinDirPlan(opts = {}) {
  const platform = opts.platform || process.platform;
  const info = opts._runtimeInfo || resolveBundledRuntimeInfo({ ...opts, platform });
  if (!info.valid || info.partial || !info.runtimeDir || !info.runtimeRelSegs) {
    return { prependDirs: [], appendDirs: [], health: { safeForPathPrepend: false, reason: info?.reason || 'runtime_unavailable' } };
  }
  const prependDirs = [];
  const appendDirs = [];
  const binCheck = verifyPathChainFromAnchor(info.anchorDir, [...info.runtimeRelSegs, 'bin'], {
    platform,
    lstatFn: opts.lstatFn || fs.lstatSync,
    realpathFn: opts.realpathFn || fs.realpathSync,
    expectDir: true,
  });
  const health = inspectBundledBinDirHealth(info, { ...opts, platform });
  if (binCheck.ok) {
    if (health.safeForPathPrepend) prependDirs.push(binCheck.realPath);
    else appendDirs.push(binCheck.realPath);
  }
  if (platform === 'win32') {
    const gitCmdCheck = verifyPathChainFromAnchor(info.anchorDir, [...info.runtimeRelSegs, 'git', 'cmd'], {
      platform,
      lstatFn: opts.lstatFn || fs.lstatSync,
      realpathFn: opts.realpathFn || fs.realpathSync,
      expectDir: true,
    });
    if (gitCmdCheck.ok) prependDirs.push(gitCmdCheck.realPath);
  }
  return { prependDirs, appendDirs, health };
}

/** 返回经校验且可安全前置的内置工具目录（保持原字符串数组签名向后兼容）。 */
export function getBundledBinDirs(opts = {}) {
  return getBundledBinDirPlan(opts).prependDirs;
}

/**
 * 统一向子进程环境注入内置工具链 PATH 与 Windows CLAUDE_CODE_GIT_BASH_PATH。
 * 必须在 cleanChildEnv() 内部 stripHostClaudeEnv() 之后调用。
 */
export function applyBundledToolchainEnv(env, {
  settingsEnv = {},
  workspaceCwd = null,
  platform = process.platform,
  resourcesDir = undefined,
  repoRoot = undefined,
  execPath = process.execPath,
  runtimeEnv = env,
  lstatFn = fs.lstatSync,
  realpathFn = fs.realpathSync,
  readFileFn = fs.readFileSync,
  readdirFn = fs.readdirSync,
  readlinkFn = fs.readlinkSync,
} = {}) {
  const pathApi = pathModuleFor(platform);
  const sep = platform === 'win32' ? ';' : ':';
  const info = resolveBundledRuntimeInfo({
    resourcesDir,
    repoRoot,
    execPath,
    platform,
    lstatFn,
    realpathFn,
    readFileFn,
    readdirFn,
  });

  const bundledNodeCheck = validateSingleBundledTool(info, 'node', { platform, lstatFn, realpathFn, readlinkFn, readFileFn });
  const fb = bundledNodeCheck?.ok
    ? isBundledNodeFallbackActive({
      env: runtimeEnv,
      execPath,
      bundledNodePath: bundledNodeCheck.path,
      platform,
    })
    : { active: info.available, reason: info.reason || 'validation_failed' };

  const plan = getBundledBinDirPlan({ platform, _runtimeInfo: info, lstatFn, realpathFn, readFileFn, readlinkFn });
  const headRaw = [];
  if (fb.active && typeof execPath === 'string' && execPath) {
    const nodeDir = pathApi.dirname(stripWin32LongPrefix(execPath));
    headRaw.push(nodeDir);
  }
  headRaw.push(...plan.prependDirs);

  const middleRaw = [];
  const settingsPath = readEnvPathValue(settingsEnv, platform);
  if (settingsPath) middleRaw.push(...settingsPath.split(sep));
  const currentPath = readEnvPathValue(env, platform);
  if (currentPath) middleRaw.push(...currentPath.split(sep));

  // 幂等重排：先从 middle 中剥离所有 prependDirs 与 appendDirs，再按 head -> middle -> append 合并，
  // 防止损坏的旧 bin/ 因已存在于父 PATH 首位而逃逸降级。
  const managedKeys = new Set([...plan.prependDirs, ...plan.appendDirs].map((d) => normCase(d, platform)));
  const filteredMiddle = filterPathDirs(middleRaw, { platform, workspaceCwd, realpathFn })
    .filter((d) => !managedKeys.has(normCase(d, platform)));
  const mergedDirs = filterPathDirs(
    [...headRaw, ...filteredMiddle, ...plan.appendDirs],
    { platform, workspaceCwd, realpathFn },
  );
  if (platform === 'win32') {
    for (const k of Object.keys(env)) {
      const kl = k.toLowerCase();
      if (kl === 'path' || kl === 'claude_code_git_bash_path' || kl === 'nodefaultcurrentdirectoryinexepath') {
        delete env[k];
      }
    }
    env.PATH = mergedDirs.join(sep);
    // 禁止 Windows 从当前工作目录解析可执行文件
    env.NoDefaultCurrentDirectoryInExePath = '1';

    // CLAUDE_CODE_GIT_BASH_PATH: settings.json 非空（去空白后非空）优先，否则回落已校验内置 bash.exe
    const userBash = readEnvCaseInsensitive(settingsEnv, 'CLAUDE_CODE_GIT_BASH_PATH', platform);
    if (typeof userBash === 'string' && userBash.trim().length > 0) {
      env.CLAUDE_CODE_GIT_BASH_PATH = userBash;
    } else {
      const bundledBash = validateSingleBundledTool(info, 'bash', { platform, lstatFn, realpathFn, readlinkFn });
      if (bundledBash?.ok) {
        env.CLAUDE_CODE_GIT_BASH_PATH = bundledBash.path;
      }
    }
  } else {
    env.PATH = mergedDirs.join(sep);
  }
  return env;
}

/** 构造 GET /api/env-check 的 toolchain 5 键快照与顶层 node 溯源信息（零多余子进程）。 */
export function getToolchainEnvSnapshot({
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
  resourcesDir = undefined,
  repoRoot = undefined,
  lstatFn = fs.lstatSync,
  statFn = fs.statSync,
  realpathFn = fs.realpathSync,
  readFileFn = fs.readFileSync,
  readdirFn = fs.readdirSync,
  readlinkFn = fs.readlinkSync,
} = {}) {
  const opts = { env, execPath, platform, resourcesDir, repoRoot, lstatFn, statFn, realpathFn, readFileFn, readdirFn, readlinkFn };
  const info = resolveBundledRuntimeInfo(opts);
  const bundledNodeCheck = validateSingleBundledTool(info, 'node', opts);
  const fb = isBundledNodeFallbackActive({
    env,
    execPath,
    bundledNodePath: bundledNodeCheck?.ok ? bundledNodeCheck.path : null,
    platform,
  });

  const nodeIsBundled = Boolean(info.valid && !info.partial && bundledNodeCheck?.ok && !fb.active);
  const nodeEntry = {
    applicable: true,
    installed: true,
    version: process.version,
    source: nodeIsBundled ? 'bundled' : 'system',
    bundled: nodeIsBundled,
    emulated: nodeIsBundled ? Boolean(bundledNodeCheck.emulated) : false,
    resolvedPath: execPath,
  };

  const makeEntry = (toolKey) => {
    if (toolKey === 'gitBash' && platform !== 'win32') {
      return {
        applicable: false,
        installed: false,
        version: null,
        source: null,
        bundled: false,
        emulated: false,
        resolvedPath: null,
      };
    }
    const binName = TOOL_KEY_TO_BIN[toolKey];
    const hit = resolveTool(binName, { ...opts, _runtimeInfo: info });
    if (!hit.installed) {
      return {
        applicable: true,
        installed: false,
        version: null,
        source: null,
        bundled: false,
        emulated: false,
        resolvedPath: null,
      };
    }
    return {
      applicable: true,
      installed: true,
      version: hit.version || null,
      source: hit.source,
      bundled: hit.bundled,
      emulated: Boolean(hit.emulated),
      resolvedPath: hit.path,
    };
  };

  const gitBundled = platform === 'win32'
    ? resolveBundledTool('git', { ...opts, _runtimeInfo: info })
    : null;
  const uvBundled = resolveBundledTool('uv', { ...opts, _runtimeInfo: info });

  return {
    nodeMeta: {
      bundled: nodeIsBundled,
      source: nodeIsBundled ? 'bundled' : 'system',
      via: nodeIsBundled ? 'bundled' : 'runtime',
    },
    gitBundled,
    uvBundled,
    toolchain: {
      node: nodeEntry,
      uv: makeEntry('uv'),
      rg: makeEntry('rg'),
      cloudflared: makeEntry('cloudflared'),
      gitBash: makeEntry('gitBash'),
    },
  };
}

function redactHome(absPath, home, platform) {
  if (!absPath || typeof absPath !== 'string') return null;
  if (!home || typeof home !== 'string') return absPath;
  const win = platform === 'win32';
  const cleanP = win ? stripWin32LongPrefix(absPath).replace(/\//g, '\\') : absPath;
  const cleanH = win ? stripWin32LongPrefix(home).replace(/\//g, '\\') : home;
  const rootP = pathModuleFor(platform).parse(cleanP).root;
  const rootH = pathModuleFor(platform).parse(cleanH).root;
  const normP = cleanP.length > rootP.length ? cleanP.replace(/[\\/]+$/, '') : cleanP;
  const normH = cleanH.length > rootH.length ? cleanH.replace(/[\\/]+$/, '') : cleanH;
  const sep = win ? '\\' : '/';
  const lowP = win ? normP.toLowerCase() : normP;
  const lowH = win ? normH.toLowerCase() : normH;
  if (lowP === lowH) return '~';
  const prefix = lowH.endsWith(sep) ? lowH : `${lowH}${sep}`;
  if (lowP.startsWith(prefix)) {
    const suffix = normP.slice(normH.length);
    return suffix.startsWith(sep) ? `~${suffix}` : `~${sep}${suffix}`;
  }
  return normP;
}

/**
 * 构造 GET /api/diagnostics/local 的 toolchain 对象（纯本地、零子进程、零联网、零写盘）。
 */
export function getLocalToolchainDiagnostics({
  home = homedir(),
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  resourcesDir = undefined,
  repoRoot = undefined,
  lstatFn = fs.lstatSync,
  realpathFn = fs.realpathSync,
  readFileFn = fs.readFileSync,
  readdirFn = fs.readdirSync,
  readlinkFn = fs.readlinkSync,
} = {}) {
  const opts = { platform, env, execPath, resourcesDir, repoRoot, lstatFn, realpathFn, readFileFn, readdirFn, readlinkFn };
  const info = resolveBundledRuntimeInfo(opts);
  const tools = {};

  const missingOrInvalidTool = (toolKey, status, reason = undefined) => {
    if (toolKey === 'gitBash' && platform !== 'win32') {
      return {
        applicable: false,
        present: false,
        version: null,
        license: null,
        emulated: false,
        valid: true,
        path: null,
        status: 'not_applicable',
      };
    }
    const obj = {
      applicable: true,
      present: false,
      version: null,
      license: null,
      emulated: false,
      valid: false,
      path: null,
      status,
    };
    if (reason) obj.reason = reason;
    return obj;
  };

  if (!info.available) {
    for (const key of TOOLCHAIN_KEYS) tools[key] = missingOrInvalidTool(key, 'missing', 'runtime_missing');
    return {
      available: false,
      target: null,
      status: 'missing',
      tools,
    };
  }

  if (info.partial || !info.valid) {
    const overallStatus = info.partial ? 'partial' : 'invalid';
    const itemStatus = info.partial ? 'missing' : 'invalid';
    const fb = isBundledNodeFallbackActive({ env, execPath, platform });
    for (const key of TOOLCHAIN_KEYS) {
      if (key === 'node' && (info.partial || fb.active)) {
        tools[key] = missingOrInvalidTool(
          key,
          'fallback_system',
          info.partial ? 'partial_runtime' : (fb.reason || info.reason || 'invalid_runtime'),
        );
      } else {
        tools[key] = missingOrInvalidTool(key, itemStatus, info.reason || overallStatus);
      }
    }
    return {
      available: true,
      target: info.manifest?.target || null,
      status: overallStatus,
      tools,
    };
  }

  let hasInvalid = false;
  let hasMissing = false;
  let hasFallbackNode = false;

  for (const key of TOOLCHAIN_KEYS) {
    if (key === 'gitBash' && platform !== 'win32') {
      tools[key] = missingOrInvalidTool(key, 'not_applicable');
      continue;
    }
    const binName = TOOL_KEY_TO_BIN[key];
    const check = validateSingleBundledTool(info, binName, opts);
    if (!check || !check.ok) {
      const reason = check?.reason || 'missing';
      const isMissing = reason === 'missing';
      if (isMissing) hasMissing = true;
      else hasInvalid = true;
      if (key === 'node') {
        hasFallbackNode = true;
        tools[key] = missingOrInvalidTool(key, 'fallback_system', reason);
      } else {
        tools[key] = missingOrInvalidTool(key, isMissing ? 'missing' : 'invalid', reason);
      }
      continue;
    }

    if (key === 'node') {
      const fb = isBundledNodeFallbackActive({
        env,
        execPath,
        bundledNodePath: check.path,
        platform,
      });
      if (fb.active) {
        hasFallbackNode = true;
        tools[key] = {
          applicable: true,
          present: true,
          version: check.version,
          license: check.license,
          emulated: check.emulated,
          valid: true,
          path: redactHome(check.path, home, platform),
          status: 'fallback_system',
          reason: fb.reason,
        };
        continue;
      }
    }

    tools[key] = {
      applicable: true,
      present: true,
      version: check.version,
      license: check.license,
      emulated: check.emulated,
      valid: true,
      path: redactHome(check.path, home, platform),
      status: 'ready',
    };
  }

  let status = 'ready';
  if (hasInvalid && !hasFallbackNode && !hasMissing) status = 'invalid';
  else if (hasInvalid) status = 'partial';
  else if (hasFallbackNode || hasMissing) status = 'partial';

  return {
    available: true,
    target: info.manifest.target,
    status,
    tools,
  };
}
