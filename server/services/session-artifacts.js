// r303: 会话专属 Artifacts 聚合引擎（后端权威聚合 + 三层确定性快照重建 + 安全 403 闭环 + 双约束 UTF-16 LRU）。
// 设计依据：.devflow/r303-artifacts-drawer-PLAN.md §2、§8 与 .devflow/r303-artifacts-drawer-INTERFACE.md §1。
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, readlink, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { RUNTIME_DIR } from '../computer-use/cu-common.js';
import { isManagedBrowserProtectedPath } from '../utils/managed-browser-guard.js';
import {
  artifactBasename,
  contentHashOf,
  DIFF_ARTIFACT_ID,
  extractPreviewFences,
  fileArtifactId,
  hasUnsafeDotSegments,
  hasWindowsReservedOrAds,
  isKnownArtifactId,
  isValidArtifactId,
  normalizeArtifactPathKey,
  PLAN_ARTIFACT_ID,
  sha256Hex,
  stripLocalWinLongPrefix,
  TASK_ARTIFACT_ID,
  writeMediaArtifactId,
} from '../utils/artifact-id.js';
import {
  formatTodosMarkdown,
  rebuildTodosFromTaskCalls,
  TASK_TOOL_NAMES,
} from '../utils/session-todos.js';
import {
  ALLOWED_MEDIA_SPECS,
  readSessionArtifactMetadataBatch,
  runLazyExpiredMediaCleanup,
} from './artifact-store.js';
import { scanJsonlRange } from '../utils/jsonl-parser.js';
import { diffStats, lineDiffWithMeta, unifiedDiff, unifiedDiffWithMeta, unifiedMultiEditDiff } from '../utils/line-diff.js';
import {
  isApprovedPlanToolCall,
  mergeEquivalentPlanToolCall,
  planTextOfToolCall,
} from '../utils/plan.js';
import { readRegularFileCappedBuffer } from '../utils/read-capped.js';
import {
  checkWorkspacePath,
  isPathInside,
  PATH_GATE_TIMEOUT_MS,
  realpathOutcome,
} from '../utils/safe-path.js';
import { branchFilter } from '../utils/session-branch.js';
import { parseWorkflowLaunchText, parseWorkflowTranscriptDir } from '../utils/workflow-progress.js';
import { BACKUP_NAME_RE, readFileHistory } from './file-history-restore.js';
import {
  cwdFromHead,
  dedupReplayedRecords,
  isSessionIdShape,
  readCurrentBranch,
  wellFormedRewindPoint,
} from './session-reader.js';
import { listSubagentTranscripts, readAgentMeta } from './subagent-usage.js';

// ── 常量与配额 ────────────────────────────────────────────────────────────────────
export const PROJECT_HASH_RE = /^[A-Za-z0-9-]+$/;
export const MAX_ARTIFACT_READ_BYTES = 1024 * 1024;           // 单文件 / 单备份读取硬上限：1 MiB
export const MAX_DETAIL_CONTENT_BYTES = 512 * 1024;           // 单版本详情返回上限：512 KiB
export const MAX_ARTIFACTS_RETURN = 200;                      // 单会话返回条目上限（核心优先）
export const MAX_VERSIONS_PER_ARTIFACT = 100;                 // 单制品最多保留最新 100 版
export const MAX_ACTIVE_SUBAGENTS = 64;                       // 单会话最多扫描 64 份活跃子代理转写
export const MAX_SCAN_BYTES = 128 * 1024 * 1024;              // 单会话累计扫描字节上限：128 MiB
export const MAX_CACHED_SESSIONS = 16;                        // 全局 LRU 最多缓存 16 个会话
export const MAX_SESSION_CACHE_BYTES = 16 * 1024 * 1024;      // 单会话正文+diff UTF-16 缓存上限：16 MiB
export const MAX_GLOBAL_CACHE_BYTES = 32 * 1024 * 1024;       // 全局主池 + 层2 UTF-16 总缓存上限：32 MiB
export const MAX_TIER2_CACHE_BYTES = 8 * 1024 * 1024;         // 层 2 盘面逆推缓存子上限：8 MiB
const LIST_LSTAT_CONCURRENCY = 8;                             // 列表实时 lstat 并发上限
const BINARY_SNIFF_BYTES = 4096;

// 与 server/routes/files.js 的 PROTECTED_WRITE_RELPATHS 保持同源（7 份核心凭据配置，POSIX 相对路径小写口径）
export const PROTECTED_HOME_RELPATHS = Object.freeze([
  '.claude-gui/network.json',
  '.claude-gui/tunnel-config.json',
  '.claude-gui/remote-hosts.json',
  '.claude-gui/custom-providers.json',
  '.claude-gui/image-providers.json',
  '.claude-gui/gemini-thought-sigs.json',
  '.claude-gui/gemini-active.json',
  '.claude-gui/openai-active.json',
  '.claude-gui/anthropic-active.json',
  '.claude-gui/active-provider.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/.credentials.json',
  '.claude.json',
]);
const PROTECTED_HOME_RELPATHS_SET = new Set(PROTECTED_HOME_RELPATHS.map((p) => p.toLowerCase()));
const PROTECTED_HOME_DIR_PREFIXES = ['.ssh', '.gnupg', '.aws', '.claude-gui/cu-runtime', '.claude-gui/browser-profiles', '.claude-gui/managed-browser'];

// POST /api/artifacts/export 全来源禁用的任意层级高危隐藏目录子树
export const HIGH_RISK_HIDDEN_DIRS = Object.freeze(new Set([
  '.claude',
  '.claude-gui',
  '.git',
  '.vscode',
  '.idea',
  '.config',
  '.ssh',
  '.gnupg',
  '.aws',
]));

// 任意工作区敏感凭据精确文件名（小写）
const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
]);
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p8', '.p12', '.pfx']);

// r306: 本会话首次成功 Write 新建的 8 种交付文件扩展名白名单
export const DELIVERABLE_FILE_KINDS = new Map([
  // document
  ['.md', { category: 'document', renderKind: 'markdown', language: 'markdown' }],
  ['.mdx', { category: 'document', renderKind: 'markdown', language: 'markdown' }],
  ['.markdown', { category: 'document', renderKind: 'markdown', language: 'markdown' }],
  // preview
  ['.html', { category: 'preview', renderKind: 'html', language: 'html' }],
  ['.htm', { category: 'preview', renderKind: 'html', language: 'html' }],
  ['.svg', { category: 'preview', renderKind: 'svg', language: 'svg' }],
  ['.mmd', { category: 'preview', renderKind: 'mermaid', language: 'mermaid' }],
  ['.mermaid', { category: 'preview', renderKind: 'mermaid', language: 'mermaid' }],
]);

const MARKDOWN_EXTS = Object.freeze(new Set(['.md', '.mdx', '.markdown']));
const WALKTHROUGH_MD_RE = /^walkthrough.*\.md$/i;

function isWalkthroughDeliverableName(repPath) {
  const base = artifactBasename(repPath);
  if (!base || base.startsWith('.')) return false;
  return WALKTHROUGH_MD_RE.test(base);
}

function classifyWriteMediaFile(repPath) {
  const base = artifactBasename(repPath);
  if (!base || base.startsWith('.')) return null;
  const lower = base.toLowerCase();
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === lower.length - 1) return null;
  const ext = lower.slice(dotIdx + 1);
  if (!Object.hasOwn(ALLOWED_MEDIA_SPECS, ext)) return null;
  return ALLOWED_MEDIA_SPECS[ext];
}

function interactiveSubtypeOf(renderKind) {
  if (renderKind === 'html') return 'html';
  if (renderKind === 'svg') return 'svg';
  if (renderKind === 'mermaid') return 'chart';
  return 'react';
}

// 分层项目元文件黑名单（大小写不敏感，仅针对 .md/.mdx/.markdown 剥离末后缀的 stem）
// 全目录排除（任意层级均不收录）
const ANYWHERE_META_STEMS = Object.freeze(new Set([
  'readme',
  'changelog',
  'claude',
  'claude.local',
  'learnings',
  'skill',
]));

// 仅工作区根目录排除（子目录如 docs/security.md、reports/project.md 正常收录）
const ROOT_ONLY_META_STEMS = Object.freeze(new Set([
  'project',
  'security',
  'memory',
  'agents',
  'contributing',
  'code_of_conduct',
  'license',
]));

// 工程维护目录与高危隐藏目录黑名单（小写比对）
const EXCLUDED_MAINTENANCE_DIRS = Object.freeze(new Set([
  '.devflow', '.github', '.gitlab', '.git', '.vscode', '.idea', '.cursor', '.codex',
  'node_modules', 'dist', 'build', 'coverage', 'tests', 'test', '__tests__', 'vendor', 'target',
  '.claude', '.claude-gui', '.ssh', '.gnupg', '.aws', '.config',
]));

const FENCE_SUBTITLE_MAP = Object.freeze({
  html: 'HTML 预览',
  svg: 'SVG 图形',
  mermaid: 'Mermaid 图表',
  jsx: 'React 组件',
});

// ── 错误类（零路径泄露）────────────────────────────────────────────────────────────
export class ArtifactServiceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ArtifactServiceError';
    this.status = status;
    this.code = code;
  }
}

// ── 统一跨平台路径归一化与安全判定函数 ──────────────────────────────────────────────

function normalizePlatformPath(rawPath, { caseInsensitive = false } = {}) {
  const key = normalizeArtifactPathKey(rawPath);
  if (!key) return null;
  return caseInsensitive ? key.toLowerCase() : key;
}

function normalizeLowerSlash(raw) {
  return normalizePlatformPath(raw, { caseInsensitive: true });
}

function expandMacAliases(normPath, platform = process.platform) {
  if (!normPath) return [];
  if (platform !== 'darwin') return [normPath];
  const out = [normPath];
  const add = (p) => { if (p && !out.includes(p)) out.push(p); };
  const low = normPath.toLowerCase();
  if (low.startsWith('/private/var/') || low === '/private/var') {
    add(normPath.slice('/private'.length));
  } else if (low.startsWith('/var/') || low === '/var') {
    add(`/private${normPath}`);
  } else if (low.startsWith('/private/tmp/') || low === '/private/tmp') {
    add(normPath.slice('/private'.length));
  } else if (low.startsWith('/tmp/') || low === '/tmp') {
    add(`/private${normPath}`);
  }
  return out;
}

function isUnderDirWithBoundary(targetNorm, dirNorm) {
  if (!targetNorm || !dirNorm) return false;
  if (targetNorm === dirNorm) return true;
  const prefix = dirNorm.endsWith('/') ? dirNorm : `${dirNorm}/`;
  return targetNorm.startsWith(prefix);
}

function sameAnchorPath(a, b, { platform = process.platform } = {}) {
  const ci = platform !== 'linux';
  const na = normalizePlatformPath(a, { caseInsensitive: ci });
  const nb = normalizePlatformPath(b, { caseInsensitive: ci });
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (platform === 'darwin') {
    return expandMacAliases(na, platform).includes(nb);
  }
  return false;
}

function extractRelativeSegments(targetPath, baseDir, { caseInsensitive = true, platform = process.platform } = {}) {
  const tNorm = normalizePlatformPath(targetPath, { caseInsensitive });
  const bNorm = normalizePlatformPath(baseDir, { caseInsensitive });
  if (!tNorm || !bNorm) return null;
  const tList = expandMacAliases(tNorm, platform);
  const bList = expandMacAliases(bNorm, platform);
  for (const tc of tList) {
    for (const bc of bList) {
      if (isUnderDirWithBoundary(tc, bc)) {
        if (tc === bc) return [];
        const prefix = bc.endsWith('/') ? bc : `${bc}/`;
        return tc.slice(prefix.length).split('/').filter(Boolean);
      }
    }
  }
  return null;
}

const homeRealCache = new Map();
const configDirRealCache = new Map();
const runtimeRealCache = new Map();
const runtimeEstRealCache = new Map();
const runtimeNegCache = new Map();
const RUNTIME_NEG_TTL_MS = 60_000;
const MAX_HOME_REAL_CACHE = 32;

function pushMacSystemAliases(out, raw, { caseInsensitive = true, platform = process.platform } = {}) {
  const baseNorm = normalizePlatformPath(raw, { caseInsensitive });
  if (!baseNorm) return;
  for (const cand of expandMacAliases(baseNorm, platform)) {
    if (cand && !out.includes(cand)) out.push(cand);
  }
}

export function resolveEffConfigDir(effHome, configDirOverride = null, explicitHome = undefined) {
  if (typeof configDirOverride === 'string' && configDirOverride.trim()) {
    return configDirOverride.trim();
  }
  // 仅当未显式传入隔离 home（即使用当前进程默认 homedir）时，遵循环境变量 CLAUDE_CONFIG_DIR
  const usingDefaultHome = explicitHome === undefined || explicitHome === null || explicitHome === '';
  if (usingDefaultHome) {
    const envDir = process.env.CLAUDE_CONFIG_DIR;
    if (typeof envDir === 'string' && envDir.trim() && isAbsolute(envDir.trim())) {
      return envDir.trim();
    }
  }
  return join(effHome, '.claude');
}

function cacheBoundedSet(map, key, val) {
  if (map.size >= MAX_HOME_REAL_CACHE && !map.has(key)) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, val);
}

async function resolveMissingRuntimeParentReal(targetDir) {
  const deadline = Date.now() + PATH_GATE_TIMEOUT_MS;
  let cur = dirname(targetDir);
  const tail = [targetDir.slice(cur.length).replace(/^[/\\]+/, '')];
  for (;;) {
    const rem = deadline - Date.now();
    if (rem <= 0) return { transient: true, estReal: null };
    const pr = await realpathOutcome(cur, { timeoutMs: rem, stuckKind: 'probe' });
    if (pr.real) {
      return { transient: false, estReal: tail.length ? join(pr.real, ...tail.reverse()) : pr.real };
    }
    if (pr.timedOut || pr.error?.code !== 'ENOENT') {
      return { transient: true, estReal: null };
    }
    const parent = dirname(cur);
    if (parent === cur) return { transient: false, estReal: null };
    tail.push(cur.slice(parent.length).replace(/^[/\\]+/, ''));
    cur = parent;
  }
}

export function getCachedHomeReal(homeOverride) {
  const home = typeof homeOverride === 'string' && homeOverride ? homeOverride : homedir();
  return homeRealCache.get(home) || null;
}

export async function ensureHomeRealCached(homeOverride, configDirOverride = null) {
  const home = typeof homeOverride === 'string' && homeOverride ? homeOverride : homedir();
  const effConfigDir = resolveEffConfigDir(home, configDirOverride, homeOverride);
  if (home && !homeRealCache.has(home) && isNativeOsAbsolute(home)) {
    const r = await realpathOutcome(home, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'probe' });
    if (r.real) cacheBoundedSet(homeRealCache, home, r.real);
  }
  if (effConfigDir && !configDirRealCache.has(effConfigDir) && isNativeOsAbsolute(effConfigDir)) {
    const cr = await realpathOutcome(effConfigDir, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'probe' });
    if (cr.real) cacheBoundedSet(configDirRealCache, effConfigDir, cr.real);
  }
  if (typeof RUNTIME_DIR === 'string' && RUNTIME_DIR && !runtimeRealCache.has(RUNTIME_DIR) && isNativeOsAbsolute(RUNTIME_DIR)) {
    const negAt = runtimeNegCache.get(RUNTIME_DIR);
    if (!negAt || Date.now() - negAt >= RUNTIME_NEG_TTL_MS) {
      const rt = await realpathOutcome(RUNTIME_DIR, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'probe' });
      if (rt.real) {
        cacheBoundedSet(runtimeRealCache, RUNTIME_DIR, rt.real);
        runtimeEstRealCache.delete(RUNTIME_DIR);
        runtimeNegCache.delete(RUNTIME_DIR);
      } else if (!rt.timedOut && rt.error?.code === 'ENOENT') {
        const back = await resolveMissingRuntimeParentReal(RUNTIME_DIR);
        if (back.estReal) cacheBoundedSet(runtimeEstRealCache, RUNTIME_DIR, back.estReal);
        if (!back.transient) cacheBoundedSet(runtimeNegCache, RUNTIME_DIR, Date.now());
      }
    }
  }
}

function resolveHomeCandidates(homeOverride, { caseInsensitive = true, platform = process.platform } = {}) {
  const home = typeof homeOverride === 'string' && homeOverride ? homeOverride : homedir();
  const out = [];
  pushMacSystemAliases(out, home, { caseInsensitive, platform });
  const cachedReal = homeRealCache.get(home);
  if (cachedReal) pushMacSystemAliases(out, cachedReal, { caseInsensitive, platform });
  return out;
}

function resolveConfigDirCandidates(homeOverride, configDirOverride = null, { caseInsensitive = true, platform = process.platform } = {}) {
  const effHome = typeof homeOverride === 'string' && homeOverride ? homeOverride : homedir();
  const effConfigDir = resolveEffConfigDir(effHome, configDirOverride, homeOverride);
  const out = [];
  pushMacSystemAliases(out, effConfigDir, { caseInsensitive, platform });
  const cachedReal = configDirRealCache.get(effConfigDir);
  if (cachedReal) pushMacSystemAliases(out, cachedReal, { caseInsensitive, platform });
  // 默认配置目录同时纳入 homeReal/.claude 形态
  if (sameAnchorPath(effConfigDir, join(effHome, '.claude'), { platform })) {
    const homeReal = homeRealCache.get(effHome);
    if (homeReal) pushMacSystemAliases(out, join(homeReal, '.claude'), { caseInsensitive, platform });
  }
  return out;
}

function resolveRuntimeDirCandidates({ platform = process.platform, runtimeDir = RUNTIME_DIR } = {}) {
  const out = [];
  if (typeof runtimeDir === 'string' && runtimeDir) {
    pushMacSystemAliases(out, runtimeDir, { caseInsensitive: true, platform });
    if (runtimeDir === RUNTIME_DIR) {
      const cachedReal = runtimeRealCache.get(RUNTIME_DIR);
      if (cachedReal) pushMacSystemAliases(out, cachedReal, { caseInsensitive: true, platform });
      const cachedEst = runtimeEstRealCache.get(RUNTIME_DIR);
      if (cachedEst) pushMacSystemAliases(out, cachedEst, { caseInsensitive: true, platform });
    }
  }
  return out;
}

function stripWinTrailingDotsSpaces(normPath) {
  return normPath
    .split('/')
    .map((seg, i) => {
      if (seg === '' || seg === '.' || seg === '..' || (i === 0 && /^[a-z]:$/i.test(seg))) return seg;
      return seg.replace(/[. ]+$/g, '');
    })
    .join('/');
}

/**
 * 纯内存零 I/O 判定路径是否命中电脑操控运行目录（消费 ensureHomeRealCached() 预热的真实路径与父级回溯预估路径缓存）。
 * includeAncestors=true 时同时拦截运行目录自身及其祖先目录，防止递归删除清空运行目录。
 */
export function isRuntimeDirPath(
  rawPath,
  {
    includeAncestors = false,
    isWin = process.platform === 'win32',
    platform = null,
    runtimeDir = RUNTIME_DIR,
  } = {},
) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const { path: stripped, isUnsafeNetworkOrDevice } = stripLocalWinLongPrefix(rawPath);
  if (isUnsafeNetworkOrDevice) return true;
  const plat = platform || (isWin ? 'win32' : (process.platform === 'darwin' ? 'darwin' : 'posix'));
  let targetNorm = normalizeLowerSlash(stripped);
  if (!targetNorm) return false;
  if (plat === 'win32') targetNorm = stripWinTrailingDotsSpaces(targetNorm);
  const targetAliases = expandMacAliases(targetNorm, plat);
  const runtimeNorms = resolveRuntimeDirCandidates({ platform: plat, runtimeDir }).map((rt) => (
    plat === 'win32' ? stripWinTrailingDotsSpaces(rt) : rt
  ));
  for (const ta of targetAliases) {
    const taClean = ta.replace(/\/+$/g, '');
    for (const rt of runtimeNorms) {
      const rtClean = rt.replace(/\/+$/g, '');
      if (!rtClean) continue;
      if (ta === rtClean || ta.startsWith(`${rtClean}/`)) return true;
      if (includeAncestors && (ta === '/' || (taClean && rtClean.startsWith(`${taClean}/`)))) return true;
    }
  }
  return false;
}

/**
 * 判断路径是否落入配置目录（含默认 ~/.claude 与外部自定义 CLAUDE_CONFIG_DIR 及其 realpath）内（带目录分隔符边界）。
 */
export function isUnderConfigDir(rawPath, { home, configDir, extraConfigDirReal = null, platform = process.platform } = {}) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const targetNorm = normalizeLowerSlash(rawPath);
  if (!targetNorm) return false;
  const targetAliases = expandMacAliases(targetNorm, platform);
  const cfgCandidates = resolveConfigDirCandidates(home, configDir, { caseInsensitive: true, platform });
  if (typeof extraConfigDirReal === 'string' && extraConfigDirReal) {
    pushMacSystemAliases(cfgCandidates, extraConfigDirReal, { caseInsensitive: true, platform });
  }
  for (const ta of targetAliases) {
    for (const cfg of cfgCandidates) {
      if (isUnderDirWithBoundary(ta, cfg)) return true;
    }
  }
  return false;
}

function isSensitiveBasename(baseLower) {
  if (!baseLower) return false;
  if (SENSITIVE_BASENAMES.has(baseLower)) return true;
  if (baseLower.startsWith('.env.')) return true;
  if (
    baseLower.startsWith('id_rsa')
    || baseLower.startsWith('id_ed25519')
    || baseLower.startsWith('id_dsa')
    || baseLower.startsWith('id_ecdsa')
  ) return true;
  for (const ext of SENSITIVE_EXTS) {
    if (baseLower.endsWith(ext)) return true;
  }
  return false;
}

function isNativeOsAbsolute(p) {
  if (typeof p !== 'string' || !p) return false;
  return process.platform === 'win32'
    ? /^[A-Za-z]:[\\/]/.test(p)
    : p.startsWith('/');
}

/**
 * 全链路统一受保护路径判定（纯内存/词法判定，绝对零同步 FS 调用；会话聚合 / 实时复核 / reveal / export 共用）：
 * 命中以下任一项返回 true：
 * 1. UNC / 网络共享 / 设备路径；
 * 2. Windows NTFS ADS（非盘符冒号）或 DOS 保留设备名（含多扩展名变体）；
 * 3. 电脑操控运行目录（$HOME/.claude-gui/cu-runtime 与纯内存 RUNTIME_DIR 及其异步预热真实路径子树）；
 * 4. $HOME 下 7 份核心凭据文件（PROTECTED_HOME_RELPATHS）或 $HOME/.ssh / .gnupg / .aws / .claude-gui/cu-runtime 整棵子树；
 * 5. 任意工作区敏感凭据文件名（.env / .env.* / *.pem / *.key / *.p12 / *.pfx / id_rsa* / id_ed25519* /
 *    .npmrc / .netrc / .pypirc / .git-credentials / credentials.json / secrets.json|yaml|yml）。
 */
export function isProtectedArtifactPath(rawPath, realPath = null, { home } = {}) {
  const candidates = [];
  if (typeof rawPath === 'string' && rawPath) candidates.push(rawPath);
  if (typeof realPath === 'string' && realPath && realPath !== rawPath) candidates.push(realPath);
  if (candidates.length === 0) return false;

  const homeNorms = resolveHomeCandidates(home);
  const runtimeNorms = resolveRuntimeDirCandidates();

  for (const cand of candidates) {
    if (isManagedBrowserProtectedPath(cand, { home })) return true;
    const { path: stripped, isUnsafeNetworkOrDevice } = stripLocalWinLongPrefix(cand);
    if (isUnsafeNetworkOrDevice) return true;
    if (hasWindowsReservedOrAds(stripped)) return true;

    const baseLower = artifactBasename(stripped).toLowerCase();
    if (isSensitiveBasename(baseLower)) return true;

    const norm = normalizeLowerSlash(stripped);
    if (norm) {
      for (const h of homeNorms) {
        const prefix = h.endsWith('/') ? h : `${h}/`;
        if (norm.startsWith(prefix)) {
          const rel = norm.slice(prefix.length);
          if (PROTECTED_HOME_RELPATHS_SET.has(rel)) return true;
          for (const dirPref of PROTECTED_HOME_DIR_PREFIXES) {
            if (rel === dirPref || rel.startsWith(`${dirPref}/`)) return true;
          }
        }
      }
      for (const rt of runtimeNorms) {
        const rtPref = rt.endsWith('/') ? rt : `${rt}/`;
        if (norm === rt || norm.startsWith(rtPref)) return true;
      }
    }
  }

  return false;
}

/**
 * 判断路径任意目录段是否命中高危隐藏配置目录子树（供 POST /api/artifacts/export 全来源禁用）。
 */
export function hasHighRiskHiddenDirSegment(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const { path: stripped } = stripLocalWinLongPrefix(rawPath);
  const segs = stripped.split(/[/\\]+/).filter(Boolean);
  for (const seg of segs) {
    if (HIGH_RISK_HIDDEN_DIRS.has(seg.toLowerCase())) return true;
  }
  return false;
}

/**
 * r306: Claude 原生计划文件单层直属词法白名单识别：
 * - 仅匹配 <effConfigDir>/plans/ 单层直属非隐藏 .md / .mdx 文件；
 * - 拒绝 UNC / 设备 / ADS / DOS 保留名 / 含 `.` 或 `..` 段 / 子目录 / 点开头隐藏文件；
 * - Linux 下目录前缀严格大小写敏感，macOS / Windows 大小写不敏感；后缀名始终大小写不敏感。
 */
export function isClaudePlanFilePath(rawPath, { home, configDir, platform = process.platform } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  const trimmed = rawPath.trim();
  const { path: stripped, isUnsafeNetworkOrDevice } = stripLocalWinLongPrefix(trimmed);
  if (isUnsafeNetworkOrDevice || !stripped) return false;
  // 非 Windows 平台禁止含反斜杠路径走 Win 风格归一化误识别（如 Linux 下 PLANS\a.md 或 a.md\）
  if (platform !== 'win32' && stripped.includes('\\')) return false;
  if (hasUnsafeDotSegments(stripped) || hasWindowsReservedOrAds(stripped)) return false;

  const ci = platform !== 'linux';
  const targetNorm = normalizePlatformPath(stripped, { caseInsensitive: ci });
  if (!targetNorm) return false;

  const effHome = typeof home === 'string' && home ? home : homedir();
  const effConfigDir = resolveEffConfigDir(effHome, configDir, home);
  const cfgBases = [];
  const pushCfg = (p) => {
    if (!p) return;
    const n = normalizePlatformPath(p, { caseInsensitive: ci });
    if (!n) return;
    const list = expandMacAliases(n, platform);
    for (const item of list) {
      if (!cfgBases.includes(item)) cfgBases.push(item);
    }
  };
  pushCfg(effConfigDir);
  const cachedCfgReal = configDirRealCache.get(effConfigDir);
  if (cachedCfgReal) pushCfg(cachedCfgReal);
  if (sameAnchorPath(effConfigDir, join(effHome, '.claude'), { platform })) {
    const cachedHomeReal = homeRealCache.get(effHome);
    if (cachedHomeReal) pushCfg(join(cachedHomeReal, '.claude'));
  }

  const targetList = expandMacAliases(targetNorm, platform);
  for (const cfgNorm of cfgBases) {
    const plansDirNorm = cfgNorm.endsWith('/') ? `${cfgNorm}plans` : `${cfgNorm}/plans`;
    const prefix = `${plansDirNorm}/`;
    for (const tc of targetList) {
      if (!tc.startsWith(prefix)) continue;
      const rel = tc.slice(prefix.length);
      if (!rel || rel.includes('/') || rel.includes('\\')) return false;
      if (rel.startsWith('.')) return false;
      const relLower = rel.toLowerCase();
      return relLower.endsWith('.md') || relLower.endsWith('.mdx');
    }
  }
  return false;
}

/**
 * r306: 本会话新建落盘交付文件分类与分层项目元文件黑名单过滤。
 */
export function classifyDeliverableFile(repPath, { workspaceCwd, platform = process.platform } = {}) {
  const base = artifactBasename(repPath);
  // 全部 8 种后缀统一排除点开头隐藏文件名
  if (!base || base.startsWith('.')) return null;
  const baseLower = base.toLowerCase();
  const dotIdx = baseLower.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const ext = baseLower.slice(dotIdx);
  const hit = DELIVERABLE_FILE_KINDS.get(ext);
  if (!hit) return null;

  if (MARKDOWN_EXTS.has(ext)) {
    const stemLower = baseLower.slice(0, dotIdx);
    if (ANYWHERE_META_STEMS.has(stemLower)) return null;
    if (ROOT_ONLY_META_STEMS.has(stemLower) && workspaceCwd) {
      const relSegs = extractRelativeSegments(repPath, workspaceCwd, {
        caseInsensitive: platform !== 'linux',
        platform,
      });
      if (relSegs && relSegs.length === 1) return null;
    }
  }
  return hit;
}

/**
 * r306: 工程维护目录与配置高危目录判定（结合 workspaceCwd 相对父目录段，避免误杀 .claude/worktrees/ 内合法交付文档）。
 */
export function isInExcludedMaintenanceDir(repPath, { workspaceCwd, home, configDir, platform = process.platform } = {}) {
  if (typeof repPath !== 'string' || !repPath) return true;
  const effHome = typeof home === 'string' && home ? home : homedir();
  const effConfigDir = resolveEffConfigDir(effHome, configDir, home);
  const targetNorm = normalizeLowerSlash(repPath);
  if (!targetNorm) return true;
  const targetAliases = expandMacAliases(targetNorm, platform);

  // 1. 黑名单根目录拦截：命中 <effConfigDir>/、<home>/.claude/、<home>/.claude-gui/、.ssh/.gnupg/.aws/.config 高危配置根（全平台大小写不敏感，带目录边界）
  const configRoots = [];
  const addRoot = (raw) => {
    const n = normalizeLowerSlash(raw);
    if (!n) return;
    for (const a of expandMacAliases(n, platform)) {
      if (!configRoots.includes(a)) configRoots.push(a);
    }
  };
  for (const cfg of resolveConfigDirCandidates(effHome, effConfigDir, { caseInsensitive: true, platform })) {
    addRoot(cfg);
  }
  for (const h of resolveHomeCandidates(effHome, { caseInsensitive: true, platform })) {
    const base = h.endsWith('/') ? h.slice(0, -1) : h;
    addRoot(`${base}/.claude`);
    addRoot(`${base}/.claude-gui`);
    addRoot(`${base}/.ssh`);
    addRoot(`${base}/.gnupg`);
    addRoot(`${base}/.aws`);
    addRoot(`${base}/.config`);
  }
  for (const ta of targetAliases) {
    for (const root of configRoots) {
      if (isUnderDirWithBoundary(ta, root)) return true;
    }
  }

  // 2. 白名单前缀剥离（相对工作区父目录段检查：Linux 严格大小写敏感且不展开 /private 别名）
  const allowCi = platform !== 'linux';
  if (typeof workspaceCwd === 'string' && workspaceCwd) {
    const relSegs = extractRelativeSegments(repPath, workspaceCwd, { caseInsensitive: allowCi, platform });
    if (relSegs !== null) {
      const parentSegs = relSegs.slice(0, -1);
      return parentSegs.some((seg) => EXCLUDED_MAINTENANCE_DIRS.has(seg.toLowerCase()));
    }
  }

  // 3. 白名单前缀剥离（相对 $HOME 父目录段检查：Linux 严格大小写敏感且不展开 /private 别名）
  for (const h of resolveHomeCandidates(effHome, { caseInsensitive: allowCi, platform })) {
    const relSegs = extractRelativeSegments(repPath, h, { caseInsensitive: allowCi, platform });
    if (relSegs !== null) {
      const parentSegs = relSegs.slice(0, -1);
      return parentSegs.some((seg) => EXCLUDED_MAINTENANCE_DIRS.has(seg.toLowerCase()));
    }
  }

  // 4. 兜底：拆解全路径父目录段（跳过盘符根）
  const { path: stripped } = stripLocalWinLongPrefix(repPath);
  const allSegs = stripped.split(/[/\\]+/).filter(Boolean);
  const parentSegs = allSegs.slice(0, -1);
  for (let i = 0; i < parentSegs.length; i++) {
    const seg = parentSegs[i];
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    if (EXCLUDED_MAINTENANCE_DIRS.has(seg.toLowerCase())) return true;
  }
  return false;
}

// ── CRLF/LF 兼容确定性编辑原语（层 0 与层 2 共同复用）──────────────────────────────

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function replaceFirstLiteral(haystack, needle, replacement) {
  const idx = haystack.indexOf(needle);
  if (idx === -1) return haystack;
  return haystack.slice(0, idx) + replacement + haystack.slice(idx + needle.length);
}

function detectDominantEol(text) {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0A) {
      if (i > 0 && text.charCodeAt(i - 1) === 0x0D) crlf += 1;
      else lf += 1;
    }
  }
  return crlf > lf ? '\r\n' : '\n';
}

function convertEol(str, targetEol) {
  return str.replace(/\r\n/g, '\n').replace(/\n/g, targetEol);
}

/**
 * 确定性单步编辑原语：
 * 1. 严格拒空 `oldStr === ''`；
 * 2. 原样匹配：`replaceAll ? count >= 1 : count === 1`；
 * 3. 仅当原样匹配 0 次且换行风格不一致时，将 oldStr/newStr 转换至目标文档主导换行符再严格匹配；
 * 4. 使用 slice/split 拼接，避免 String.prototype.replace 对 `$&`/`$1` 的副作用。
 */
export function applySingleEdit(text, oldStr, newStr, replaceAll = false) {
  if (typeof text !== 'string' || typeof oldStr !== 'string' || typeof newStr !== 'string') {
    return { ok: false, reason: 'invalid-arg' };
  }
  if (oldStr === '') {
    return { ok: false, reason: 'empty-old' };
  }
  const c1 = countOccurrences(text, oldStr);
  if (replaceAll ? c1 >= 1 : c1 === 1) {
    const next = replaceAll ? text.split(oldStr).join(newStr) : replaceFirstLiteral(text, oldStr, newStr);
    return { ok: true, content: next };
  }
  if (c1 > 1) {
    return { ok: false, reason: 'ambiguous' };
  }

  // c1 === 0 → 仅当换行风格存在差异时执行 CRLF/LF 确定性回退
  const eol = detectDominantEol(text);
  const normOld = convertEol(oldStr, eol);
  if (normOld !== oldStr) {
    const c2 = countOccurrences(text, normOld);
    if (replaceAll ? c2 >= 1 : c2 === 1) {
      const normNew = convertEol(newStr, eol);
      const next = replaceAll ? text.split(normOld).join(normNew) : replaceFirstLiteral(text, normOld, normNew);
      return { ok: true, content: next };
    }
    if (c2 > 1) {
      return { ok: false, reason: 'ambiguous' };
    }
  }

  return { ok: false, reason: 'not-found' };
}

function tryApplyOpForward(baseText, op) {
  if (op.kind === 'edit') {
    return applySingleEdit(baseText, op.oldString, op.newString, op.replaceAll === true);
  }
  if (op.kind === 'multiedit') {
    if (!Array.isArray(op.edits) || op.edits.length === 0) return { ok: false, reason: 'empty-edits' };
    let draft = baseText;
    for (const e of op.edits) {
      const r = applySingleEdit(draft, e.old_string, e.new_string, e.replace_all === true);
      if (!r.ok) return { ok: false, reason: r.reason };
      draft = r.content;
    }
    return { ok: true, content: draft };
  }
  return { ok: false, reason: 'unsupported-op' };
}

function tryApplyOpReverse(curText, rawEdit) {
  if (!rawEdit) return { ok: false, reason: 'no-raw-edit' };
  if (rawEdit.kind === 'edit') {
    if (rawEdit.oldString === '' || rawEdit.newString === '' || rawEdit.replaceAll === true) {
      return { ok: false, reason: 'irreversible' };
    }
    return applySingleEdit(curText, rawEdit.newString, rawEdit.oldString, false);
  }
  if (rawEdit.kind === 'multiedit') {
    const edits = rawEdit.edits;
    if (!Array.isArray(edits) || edits.length === 0) return { ok: false, reason: 'irreversible' };
    let draft = curText;
    for (let i = edits.length - 1; i >= 0; i--) {
      const e = edits[i];
      if (!e || typeof e.old_string !== 'string' || typeof e.new_string !== 'string'
        || e.old_string === '' || e.new_string === '' || e.replace_all === true) {
        return { ok: false, reason: 'irreversible' };
      }
      const r = applySingleEdit(draft, e.new_string, e.old_string, false);
      if (!r.ok) return { ok: false, reason: r.reason };
      draft = r.content;
    }
    return { ok: true, content: draft };
  }
  return { ok: false, reason: 'irreversible' };
}

function isIrreversibleRawEdit(rawEdit) {
  if (!rawEdit) return true;
  if (rawEdit.kind === 'edit') {
    return typeof rawEdit.oldString !== 'string'
      || typeof rawEdit.newString !== 'string'
      || rawEdit.oldString === ''
      || rawEdit.newString === ''
      || rawEdit.replaceAll === true;
  }
  if (rawEdit.kind === 'multiedit') {
    if (!Array.isArray(rawEdit.edits) || rawEdit.edits.length === 0) return true;
    return rawEdit.edits.some((e) => !e
      || typeof e.old_string !== 'string'
      || typeof e.new_string !== 'string'
      || e.old_string === ''
      || e.new_string === ''
      || e.replace_all === true);
  }
  return true;
}

// ── UTF-16 内存计费与双约束 LRU 缓存 ──────────────────────────────────────────────

function utf16Bytes(str) {
  return typeof str === 'string' ? str.length * 2 : 0;
}

function calcRawEditBytes(rawEdit) {
  if (!rawEdit || typeof rawEdit !== 'object') return 0;
  if (rawEdit.kind === 'multiedit' && Array.isArray(rawEdit.edits)) {
    let total = 0;
    for (const e of rawEdit.edits) {
      if (!e || typeof e !== 'object') continue;
      total += utf16Bytes(e.old_string) + utf16Bytes(e.new_string);
    }
    return total;
  }
  return utf16Bytes(rawEdit.oldString) + utf16Bytes(rawEdit.newString);
}

function calcArtifactPayloadBytes(artifact) {
  let bytes = 0;
  for (const v of artifact.versions) {
    bytes += utf16Bytes(v.content) + utf16Bytes(v.diffFromPrev) + calcRawEditBytes(v._rawEdit);
  }
  return bytes;
}

function calcSessionPayloadBytes(artifactsById) {
  let bytes = 0;
  for (const a of artifactsById.values()) {
    bytes += calcArtifactPayloadBytes(a);
  }
  return bytes;
}

function stripSessionPayloads(artifactsById) {
  for (const a of artifactsById.values()) {
    for (const v of a.versions) {
      v.content = null;
      v.diffFromPrev = null;
      v._rawEdit = null;
    }
  }
}

const sessionCache = new Map();       // sessionKey → { sig, index, payloadBytes, payloadEvicted }
const tier2Cache = new Map();         // tier2Key → { byVersion: Map<version, { content, diffFromPrev, additions, deletions }>, bytes }
const inflightBuilds = new Map();     // `${sessionKey}\0${sig}` → Promise<SessionIndex>
let globalMainPayloadBytes = 0;
let globalTier2Bytes = 0;

function evictTier2To(maxTier2Bytes, maxGlobalBytes) {
  while (tier2Cache.size > 0 && (globalTier2Bytes > maxTier2Bytes || (globalMainPayloadBytes + globalTier2Bytes) > maxGlobalBytes)) {
    const oldestKey = tier2Cache.keys().next().value;
    const old = tier2Cache.get(oldestKey);
    tier2Cache.delete(oldestKey);
    globalTier2Bytes = Math.max(0, globalTier2Bytes - (old?.bytes || 0));
  }
}

function enforceGlobalBudget(protectSessionKey = null) {
  // 1. 会话条目数量上限（<= 16）
  while (sessionCache.size > MAX_CACHED_SESSIONS) {
    const oldestKey = sessionCache.keys().next().value;
    const old = sessionCache.get(oldestKey);
    sessionCache.delete(oldestKey);
    globalMainPayloadBytes = Math.max(0, globalMainPayloadBytes - (old?.payloadBytes || 0));
  }

  // 2. 层 2 子上限（<= 8 MiB）
  if (globalTier2Bytes > MAX_TIER2_CACHE_BYTES) {
    evictTier2To(MAX_TIER2_CACHE_BYTES, MAX_GLOBAL_CACHE_BYTES);
  }

  // 3. 全局总上限（<= 32 MiB）：优先淘汰最久未用会话正文+diff（保留轻量元数据索引）
  if (globalMainPayloadBytes + globalTier2Bytes > MAX_GLOBAL_CACHE_BYTES) {
    for (const [k, entry] of sessionCache) {
      if (globalMainPayloadBytes + globalTier2Bytes <= MAX_GLOBAL_CACHE_BYTES) break;
      if (k === protectSessionKey || entry.payloadEvicted || entry.payloadBytes === 0) continue;
      stripSessionPayloads(entry.index.artifactsById);
      globalMainPayloadBytes = Math.max(0, globalMainPayloadBytes - entry.payloadBytes);
      entry.payloadBytes = 0;
      entry.payloadEvicted = true;
    }
  }

  // 4. 若仍超限，淘汰层 2 缓存
  if (globalMainPayloadBytes + globalTier2Bytes > MAX_GLOBAL_CACHE_BYTES) {
    evictTier2To(MAX_TIER2_CACHE_BYTES, MAX_GLOBAL_CACHE_BYTES);
  }

  // 5. 若仍超限，最后淘汰非保护会话整条记录或当前会话正文
  if (globalMainPayloadBytes + globalTier2Bytes > MAX_GLOBAL_CACHE_BYTES) {
    for (const [k, entry] of [...sessionCache]) {
      if (globalMainPayloadBytes + globalTier2Bytes <= MAX_GLOBAL_CACHE_BYTES) break;
      if (k === protectSessionKey) continue;
      sessionCache.delete(k);
      globalMainPayloadBytes = Math.max(0, globalMainPayloadBytes - (entry.payloadBytes || 0));
    }
  }
}

function putSessionCache(sessionKey, sig, index, { forcePayloadEvicted = false } = {}) {
  const prev = sessionCache.get(sessionKey);
  if (prev) {
    globalMainPayloadBytes = Math.max(0, globalMainPayloadBytes - (prev.payloadBytes || 0));
    sessionCache.delete(sessionKey);
  }
  let payloadBytes = calcSessionPayloadBytes(index.artifactsById);
  let payloadEvicted = forcePayloadEvicted === true;
  if (payloadBytes > MAX_SESSION_CACHE_BYTES) {
    // 单会话正文+diff 超 16 MiB：仅缓存轻量元数据索引与不可变 forbiddenArtifactIds
    stripSessionPayloads(index.artifactsById);
    payloadBytes = 0;
    payloadEvicted = true;
  } else if (payloadEvicted && payloadBytes > 0) {
    stripSessionPayloads(index.artifactsById);
    payloadBytes = 0;
  }
  const entry = { sig, index, payloadBytes, payloadEvicted };
  sessionCache.set(sessionKey, entry);
  globalMainPayloadBytes += payloadBytes;
  enforceGlobalBudget(sessionKey);
  return entry;
}

function putTier2Cache(tier2Key, byVersion) {
  const prev = tier2Cache.get(tier2Key);
  if (prev) {
    globalTier2Bytes = Math.max(0, globalTier2Bytes - prev.bytes);
    tier2Cache.delete(tier2Key);
  }
  let bytes = 0;
  for (const item of byVersion.values()) {
    bytes += utf16Bytes(item.content) + utf16Bytes(item.diffFromPrev);
  }
  if (bytes > MAX_TIER2_CACHE_BYTES) return;
  tier2Cache.set(tier2Key, { byVersion, bytes });
  globalTier2Bytes += bytes;
  enforceGlobalBudget(null);
}

export function getArtifactsCacheStats() {
  return {
    cachedSessions: sessionCache.size,
    mainPayloadBytes: globalMainPayloadBytes,
    tier2Entries: tier2Cache.size,
    tier2Bytes: globalTier2Bytes,
    totalBytes: globalMainPayloadBytes + globalTier2Bytes,
    inflightCount: inflightBuilds.size,
  };
}

export function clearArtifactsCache() {
  sessionCache.clear();
  tier2Cache.clear();
  inflightBuilds.clear();
  configDirRealCache.clear();
  globalMainPayloadBytes = 0;
  globalTier2Bytes = 0;
}

// ── 工具辅助 ──────────────────────────────────────────────────────────────────────

function statSig(st) {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs ?? st.mtimeMs}`;
}

function normalizeRecordContent(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return [];
}

function extractToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

function userInputText(record) {
  const c = record?.message?.content;
  if (typeof c === 'string') return c.trim();
  if (Array.isArray(c)) {
    return c
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
  }
  return '';
}

function isRealUserPromptRecord(record) {
  if (!record || record.type !== 'user') return false;
  if (record.isMeta === true || record.isCompactSummary === true || record.isSidechain === true) return false;
  const text = userInputText(record);
  if (!text) return false;
  if (/^(<command-name>|<local-command-|<system-reminder|\[Request interrupted by user)/.test(text)) return false;
  if (text.startsWith('This session is being continued from a previous conversation')) return false;
  return true;
}

function extractWorkflowRunId(toolUseResult, resultText) {
  const tur = toolUseResult && typeof toolUseResult === 'object' ? toolUseResult : null;
  const isWorkflow = tur?.taskType === 'local_workflow';
  const text = typeof resultText === 'string' ? resultText : '';
  const fromText = (!isWorkflow || !tur?.runId) && text.includes('workflows')
    ? parseWorkflowLaunchText(text)
    : null;
  if (!isWorkflow && !fromText?.runId) return null;
  if (typeof tur?.runId === 'string' && tur.runId) return tur.runId;
  if (typeof fromText?.runId === 'string' && fromText.runId) return fromText.runId;
  const dir = tur?.transcriptDir || fromText?.transcriptDir || null;
  return parseWorkflowTranscriptDir(dir)?.runId ?? null;
}

function parseStamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const t = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function pickWorkflowOwner(calls, agentTimestamp) {
  if (!Array.isArray(calls) || calls.length === 0) return null;
  if (calls.length === 1) return calls[0];
  const at = parseStamp(agentTimestamp);
  if (at == null) return calls[0];
  let chosen = null;
  for (const call of calls) {
    const callAt = parseStamp(call.at);
    if (callAt == null) continue;
    if (callAt <= at) chosen = call;
  }
  return chosen || calls[0];
}

function truncateUtf8Safe(text, maxBytes) {
  const buf = Buffer.from(text, 'utf-8');
  if (buf.length <= maxBytes) {
    return { text, byteLength: buf.length, truncated: false, oversized: false };
  }
  let end = maxBytes;
  // 避免在多字节 UTF-8 字符中间切断：续字节满足 (b & 0xc0) === 0x80
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  // 如果当前处于首字节，验证该字符完整长度是否越过 maxBytes
  if (end > 0) {
    let lead = end - 1;
    while (lead > 0 && (buf[lead] & 0xc0) === 0x80) lead -= 1;
    const b0 = buf[lead];
    let charLen = 1;
    if ((b0 & 0xe0) === 0xc0) charLen = 2;
    else if ((b0 & 0xf0) === 0xe0) charLen = 3;
    else if ((b0 & 0xf8) === 0xf0) charLen = 4;
    if (lead + charLen > maxBytes) end = lead;
  }
  return {
    text: buf.subarray(0, end).toString('utf-8'),
    byteLength: buf.length,
    truncated: true,
    oversized: true,
  };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function extractPlanTitle(planText) {
  const lines = String(planText || '').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^#{1,6}\s+(.+)$/.exec(line);
    if (m) {
      const cleaned = m[1].replace(/\s+#+\s*$/, '').trim();
      if (cleaned) return cleaned;
    }
    break;
  }
  return '实施计划';
}

function computeFileSubtitle(filePath, headCwd, home) {
  const normFile = normalizeArtifactPathKey(filePath);
  if (normFile && headCwd) {
    const normCwd = normalizeArtifactPathKey(headCwd);
    if (normCwd) {
      const prefix = normCwd.endsWith('/') ? normCwd : `${normCwd}/`;
      const isWin = /^[a-z]:\//.test(normFile);
      const cmpFile = isWin ? normFile.toLowerCase() : normFile;
      const cmpPref = isWin ? prefix.toLowerCase() : prefix;
      if (cmpFile.startsWith(cmpPref)) {
        return normFile.slice(prefix.length) || artifactBasename(filePath);
      }
    }
  }
  if (normFile && home) {
    const normHome = normalizeArtifactPathKey(home);
    if (normHome) {
      const prefix = normHome.endsWith('/') ? normHome : `${normHome}/`;
      if (normFile.startsWith(prefix)) {
        return `~/${normFile.slice(prefix.length)}`;
      }
    }
  }
  return artifactBasename(filePath);
}

// ── 完整 sessionSig（零内容读捕获新子代理目录/文件诞生与追加）───────────────────────

async function computeSessionSig(mainFilePath, subDir, sessionId) {
  let mainSt;
  try {
    mainSt = await stat(mainFilePath, { bigint: true });
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new ArtifactServiceError(404, 'ARTIFACT_SESSION_NOT_FOUND', '目标会话不存在');
    }
    throw err;
  }
  if (!mainSt.isFile()) {
    throw new ArtifactServiceError(400, 'ARTIFACT_INVALID_PARAM', '目标会话记录不是普通文件');
  }

  const parts = [`main:${statSig(mainSt)}`];

  // 扫描 subagents/ 目录 mtime 与全部 .jsonl / .meta.json 有序清单 + 文件签名
  const collectDirSig = async (label, dirPath) => {
    let dirSt;
    try {
      dirSt = await stat(dirPath, { bigint: true });
    } catch {
      parts.push(`${label}:-`);
      return [];
    }
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      parts.push(`${label}:err`);
      return [];
    }
    const sorted = entries.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const names = [];
    const fileSigs = [];
    for (const e of sorted) {
      if (!e.isFile()) continue;
      if (!e.name.endsWith('.jsonl') && !e.name.endsWith('.meta.json')) continue;
      names.push(e.name);
      try {
        const fst = await stat(join(dirPath, e.name), { bigint: true });
        if (fst.isFile()) fileSigs.push(`${e.name}=${statSig(fst)}`);
      } catch { /* 跳过并发消失文件 */ }
    }
    parts.push(`${label}:${dirSt.mtimeNs ?? dirSt.mtimeMs}:[${names.join(',')}]:[${fileSigs.join(';')}]`);
    return sorted;
  };

  await collectDirSig('sub', subDir);

  // subagents/workflows/ 目录 mtime + 有序 wf_* 子目录名列表 + 各子目录签名
  const wfRoot = join(subDir, 'workflows');
  let wfRootSt = null;
  try {
    wfRootSt = await stat(wfRoot, { bigint: true });
  } catch { /* 无 workflows 目录 */ }
  if (!wfRootSt) {
    parts.push('wf:-');
  } else {
    let wfEntries = [];
    try {
      wfEntries = await readdir(wfRoot, { withFileTypes: true });
    } catch { /* ignore */ }
    const wfDirs = wfEntries
      .filter((e) => e.isDirectory() && e.name.startsWith('wf_'))
      .map((e) => e.name)
      .sort();
    parts.push(`wf:${wfRootSt.mtimeNs ?? wfRootSt.mtimeMs}:[${wfDirs.join(',')}]`);
    for (const wfName of wfDirs) {
      await collectDirSig(`wf/${wfName}`, join(wfRoot, wfName));
    }
  }

  const rp = wellFormedRewindPoint(sessionId);
  parts.push(
    rp
      ? `rp:${rp.targetUuid}:${rp.forkAtUuid}:${rp.leafUuid}:${rp.dropsTurnUuid ?? ''}`
      : 'rp:-',
  );

  return { sig: parts.join('|'), mainSize: Number(mainSt.size) };
}

// ── 实时盘面 lstat + 符号链安全复核（绝不污染静态缓存）────────────────────────────

/**
 * r306: 非计划制品真实路径高危根拦截（堵死 worktree 软链指向 ~/.claude/ 或逃出 headCwd 的穿透）。
 * - 黑名单根目录拦截：全平台大小写不敏感（带目录分隔符边界），非 darwin 不展开 /private 别名；
 * - 白名单 headCwd 前缀剥离：Linux 严格大小写敏感且不展开 /private 别名。
 */
export function isForbiddenRealTargetForNonPlan(cleanPath, realTarget, {
  home,
  configDir,
  headCwd,
  headCwdReal,
  platform = process.platform,
} = {}) {
  if (!realTarget) return false;
  const effHome = typeof home === 'string' && home ? home : homedir();
  const effConfigDir = resolveEffConfigDir(effHome, configDir, home);
  const targetNorm = normalizeLowerSlash(realTarget);
  if (!targetNorm) return true;
  const targetAliases = expandMacAliases(targetNorm, platform);

  // 1. 家目录与配置高危根拦截（全平台大小写不敏感，带目录分隔符边界防 ~/.claude-other 误匹配）
  const forbiddenRoots = [];
  const addRoot = (raw) => {
    const n = normalizeLowerSlash(raw);
    if (!n) return;
    for (const a of expandMacAliases(n, platform)) {
      if (!forbiddenRoots.includes(a)) forbiddenRoots.push(a);
    }
  };
  for (const h of resolveHomeCandidates(effHome, { caseInsensitive: true, platform })) {
    const base = h.endsWith('/') ? h.slice(0, -1) : h;
    addRoot(`${base}/.claude`);
    addRoot(`${base}/.claude-gui`);
    addRoot(`${base}/.ssh`);
    addRoot(`${base}/.gnupg`);
    addRoot(`${base}/.aws`);
    addRoot(`${base}/.config`);
  }
  for (const cfg of resolveConfigDirCandidates(effHome, effConfigDir, { caseInsensitive: true, platform })) {
    addRoot(cfg);
  }
  for (const ta of targetAliases) {
    for (const root of forbiddenRoots) {
      if (isUnderDirWithBoundary(ta, root)) return true;
    }
  }

  // 2. 工作区内/外高危隐藏目录拦截（位于 headCwd 内剥离工作区前缀后查相对段；逃出 headCwd 则查全路径段）
  const cwdBases = [];
  if (typeof headCwd === 'string' && headCwd) cwdBases.push(headCwd);
  if (typeof headCwdReal === 'string' && headCwdReal && headCwdReal !== headCwd) cwdBases.push(headCwdReal);

  const allowCi = platform !== 'linux';
  let relSegsInCwd = null;
  for (const base of cwdBases) {
    const segs = extractRelativeSegments(realTarget, base, { caseInsensitive: allowCi, platform });
    if (segs !== null) {
      relSegsInCwd = segs;
      break;
    }
  }

  if (relSegsInCwd !== null) {
    for (const seg of relSegsInCwd) {
      if (HIGH_RISK_HIDDEN_DIRS.has(seg.toLowerCase())) return true;
    }
    return false;
  }

  return hasHighRiskHiddenDirSegment(realTarget);
}

/**
 * r306: ~/.claude/plans/ 两级目录非符号链锚定 + 单层直属目标校验（兼容外部自定义 CLAUDE_CONFIG_DIR 与 Linux 大小写敏感）。
 */
async function verifyClaudePlanAnchor(filePath, cleanPath, { home, projectsDir, configDir, platform = process.platform } = {}) {
  const effHome = typeof home === 'string' && home ? home : homedir();
  const effConfigDir = resolveEffConfigDir(effHome, configDir, home);
  await ensureHomeRealCached(effHome, effConfigDir);

  if (!isNativeOsAbsolute(cleanPath)) {
    return { existsOnDisk: false, forbiddenNow: false, realPath: null };
  }

  const isDefaultConfigDir = sameAnchorPath(effConfigDir, join(effHome, '.claude'), { platform });

  // 第 1 级：<effConfigDir> 必须为非符号链真实目录
  let cfgLst;
  try {
    cfgLst = await lstat(effConfigDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { existsOnDisk: false, forbiddenNow: false, realPath: null };
    }
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  if (cfgLst.isSymbolicLink() || !cfgLst.isDirectory()) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  const cfgRealRes = await realpathOutcome(effConfigDir, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'gate' });
  if (cfgRealRes.timedOut || !cfgRealRes.real) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  const configDirReal = cfgRealRes.real;
  if (isDefaultConfigDir) {
    let homeReal = homeRealCache.get(effHome) || null;
    if (!homeReal && isNativeOsAbsolute(effHome)) {
      const hr = await realpathOutcome(effHome, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'gate' });
      if (hr.timedOut || !hr.real) {
        return { existsOnDisk: false, forbiddenNow: true, realPath: null };
      }
      homeReal = hr.real;
      cacheBoundedSet(homeRealCache, effHome, homeReal);
    }
    if (!homeReal || !sameAnchorPath(configDirReal, join(homeReal, '.claude'), { platform })) {
      return { existsOnDisk: false, forbiddenNow: true, realPath: null };
    }
  }

  // 第 2 级：<effConfigDir>/plans 必须为非符号链真实目录且 realpath === join(configDirReal, 'plans')
  const plansDir = join(effConfigDir, 'plans');
  let plansLst;
  try {
    plansLst = await lstat(plansDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { existsOnDisk: false, forbiddenNow: false, realPath: null };
    }
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  if (plansLst.isSymbolicLink() || !plansLst.isDirectory()) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  const plansRealRes = await realpathOutcome(plansDir, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'gate' });
  if (plansRealRes.timedOut || !plansRealRes.real) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  const plansReal = plansRealRes.real;
  if (!sameAnchorPath(plansReal, join(configDirReal, 'plans'), { platform })) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }

  // 第 3 级：目标计划文件字面父目录与已验证 plansDir/plansReal 精确一致，且目标非符号链
  const literalParent = dirname(cleanPath);
  if (!sameAnchorPath(literalParent, plansDir, { platform })
    && !sameAnchorPath(literalParent, plansReal, { platform })) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  let targetLst;
  try {
    targetLst = await lstat(cleanPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { existsOnDisk: false, forbiddenNow: false, realPath: null };
    }
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  if (targetLst.isSymbolicLink()) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  if (!targetLst.isFile()) {
    return { existsOnDisk: false, forbiddenNow: false, realPath: null };
  }
  const targetRealRes = await realpathOutcome(cleanPath, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'gate' });
  if (targetRealRes.timedOut || !targetRealRes.real) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  const realTarget = targetRealRes.real;
  if (!sameAnchorPath(dirname(realTarget), plansReal, { platform })) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  if (isProtectedArtifactPath(filePath, realTarget, { home: effHome })) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  if (isDefaultConfigDir) {
    const gate = await checkWorkspacePath(cleanPath, {
      mustExist: true,
      allowUploadDir: false,
      home: effHome,
      projectsDir,
    });
    if (!gate.ok && (gate.status === 403 || gate.status === 504 || gate.code === 'UNRESOLVED')) {
      return { existsOnDisk: false, forbiddenNow: true, realPath: null };
    }
  }
  return { existsOnDisk: true, forbiddenNow: false, realPath: realTarget };
}

/**
 * r306: 单句柄 O_NOFOLLOW + fstat().isFile() + 字节上限读盘，消除校验与读盘间隙 TOCTOU。
 */
async function readArtifactFileNoFollowCapped(realPath, maxBytes = MAX_ARTIFACT_READ_BYTES) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0) | (fsConstants.O_NOFOLLOW || 0);
  let fh = null;
  try {
    fh = await open(realPath, flags);
    const st = await fh.stat();
    if (!st.isFile()) return null;
    if (st.size > maxBytes) return null;
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    while (total <= maxBytes) {
      const toRead = Math.min(chunkBuf.length, (maxBytes + 1) - total);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, null);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      total += bytesRead;
      if (total > maxBytes) return null;
    }
    return Buffer.concat(chunks, total);
  } catch (err) {
    if (err?.code === 'ELOOP' || err?.code === 'EMLINK') {
      throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '检测到符号链接目标，已拒绝读取');
    }
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function resolveCwdRealCached(cwd, cacheMap) {
  if (typeof cwd !== 'string' || !cwd) return null;
  if (cacheMap && cacheMap.has(cwd)) return cacheMap.get(cwd);
  let real = cwd;
  if (isNativeOsAbsolute(cwd)) {
    const r = await realpathOutcome(cwd, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'probe' });
    if (r.real) real = r.real;
  }
  if (cacheMap) cacheMap.set(cwd, real);
  return real;
}

function pickWorkspaceCwd(repPath, events, headCwd, { platform = process.platform } = {}) {
  const allowCi = platform !== 'linux';
  let bestCwd = null;
  let bestLen = -1;
  let firstWriteCwd = null;
  for (const ev of events) {
    const cwd = typeof ev.cwd === 'string' && ev.cwd ? ev.cwd : null;
    if (!cwd) continue;
    if (ev.kind === 'write' && !firstWriteCwd) firstWriteCwd = cwd;
    if (extractRelativeSegments(repPath, cwd, { caseInsensitive: allowCi, platform }) !== null) {
      const norm = normalizePlatformPath(cwd, { caseInsensitive: allowCi });
      const len = norm ? norm.length : 0;
      if (len > bestLen) {
        bestLen = len;
        bestCwd = cwd;
      }
    }
  }
  if (bestCwd) return bestCwd;
  if (firstWriteCwd) return firstWriteCwd;
  return headCwd || null;
}

async function probeDiskFileStatus(filePath, {
  home,
  projectsDir,
  configDir,
  isPlanFile = false,
  headCwd = null,
  headCwdReal = null,
} = {}) {
  const effHome = typeof home === 'string' && home ? home : homedir();
  const effConfigDir = resolveEffConfigDir(effHome, configDir, home);
  await ensureHomeRealCached(effHome, effConfigDir);
  const { path: cleanPath, isUnsafeNetworkOrDevice } = stripLocalWinLongPrefix(filePath);
  if (isUnsafeNetworkOrDevice || isProtectedArtifactPath(filePath, cleanPath, { home: effHome })) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  if (isPlanFile) {
    return verifyClaudePlanAnchor(filePath, cleanPath, {
      home: effHome,
      projectsDir,
      configDir: effConfigDir,
    });
  }
  if (!isNativeOsAbsolute(cleanPath)) {
    return { existsOnDisk: false, forbiddenNow: false, realPath: null };
  }
  const nonPlanCtx = { home: effHome, configDir: effConfigDir, headCwd, headCwdReal };
  let lst;
  try {
    lst = await lstat(cleanPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      // 复核中间父目录是否已被偷换为指向受保护、高危隐藏目录或工作区外目录的符号链（即使目标目录无同名文件也应动态拦截）
      let curDir = dirname(cleanPath);
      const tailSegs = [artifactBasename(cleanPath)];
      for (let depth = 0; depth < 32 && curDir && curDir !== dirname(curDir); depth++) {
        const pr = await realpathOutcome(curDir, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'gate' });
        if (pr.timedOut) {
          return { existsOnDisk: false, forbiddenNow: true, realPath: null };
        }
        if (!pr.real && (pr.error?.code === 'ELOOP' || pr.error?.code === 'EACCES' || pr.error?.code === 'EPERM')) {
          return { existsOnDisk: false, forbiddenNow: true, realPath: null };
        }
        if (pr.real) {
          const virtualTarget = join(pr.real, ...tailSegs);
          if (isProtectedArtifactPath(filePath, virtualTarget, { home: effHome })
            || isForbiddenRealTargetForNonPlan(cleanPath, virtualTarget, nonPlanCtx)) {
            return { existsOnDisk: false, forbiddenNow: true, realPath: null };
          }
          const curKey = normalizeArtifactPathKey(curDir);
          const realKey = normalizeArtifactPathKey(pr.real);
          const isMacSystemAlias = process.platform === 'darwin'
            && curKey
            && realKey
            && (realKey === `/private${curKey}` || curKey === `/private${realKey}`);
          if (curKey && realKey && curKey !== realKey && !isMacSystemAlias) {
            const parentGate = await checkWorkspacePath(curDir, {
              mustExist: true,
              allowUploadDir: false,
              home: effHome,
              projectsDir,
            });
            if (!parentGate.ok && (parentGate.status === 403 || parentGate.status === 504 || parentGate.code === 'UNRESOLVED')) {
              return { existsOnDisk: false, forbiddenNow: true, realPath: null };
            }
          }
          break;
        }
        // 中间父目录悬空符号链对称复核：realpath 无结果时，检查 curDir 本身是否为悬空符号链或符号链环
        let curLst = null;
        try {
          curLst = await lstat(curDir);
        } catch (curErr) {
          if (curErr?.code === 'ELOOP' || curErr?.code === 'EACCES' || curErr?.code === 'EPERM') {
            return { existsOnDisk: false, forbiddenNow: true, realPath: null };
          }
        }
        if (curLst?.isSymbolicLink?.()) {
          const linkTarget = await readlink(curDir).catch(() => null);
          if (!linkTarget) {
            return { existsOnDisk: false, forbiddenNow: true, realPath: null };
          }
          const resolvedDir = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(curDir), linkTarget);
          const virtualTarget = join(resolvedDir, ...tailSegs);
          if (isProtectedArtifactPath(filePath, virtualTarget, { home: effHome })
            || isForbiddenRealTargetForNonPlan(cleanPath, virtualTarget, nonPlanCtx)) {
            return { existsOnDisk: false, forbiddenNow: true, realPath: null };
          }
          const danglingGate = await checkWorkspacePath(resolvedDir, {
            mustExist: false,
            allowUploadDir: false,
            home: effHome,
            projectsDir,
          });
          // 两跳及以上悬空软链返回 400 UNRESOLVED 时一并按 fail-closed 判受限
          if (!danglingGate.ok
            && (danglingGate.status === 403 || danglingGate.status === 504 || danglingGate.code === 'UNRESOLVED')) {
            return { existsOnDisk: false, forbiddenNow: true, realPath: null };
          }
          break;
        }
        tailSegs.unshift(artifactBasename(curDir));
        curDir = dirname(curDir);
      }
      return { existsOnDisk: false, forbiddenNow: false, realPath: null };
    }
    if (err?.code === 'ELOOP' || err?.code === 'EACCES' || err?.code === 'EPERM') {
      return { existsOnDisk: false, forbiddenNow: true, realPath: null };
    }
    return { existsOnDisk: false, forbiddenNow: false, realPath: null };
  }

  if (lst.isSymbolicLink()) {
    const r = await realpathOutcome(cleanPath, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'gate' });
    if (r.timedOut) {
      // 超时 fail-closed → 判受限
      return { existsOnDisk: false, forbiddenNow: true, realPath: null };
    }
    if (!r.real) {
      // 末端互环软链 / 权限受限显式按 fail-closed 判受限
      if (r.error?.code === 'ELOOP' || r.error?.code === 'EACCES' || r.error?.code === 'EPERM') {
        return { existsOnDisk: false, forbiddenNow: true, realPath: null };
      }
      // 悬空符号链或无法解析：读链接目标失败按 fail-closed 判受限，否则复核目标是否受保护或越界
      const linkTarget = await readlink(cleanPath).catch(() => null);
      if (!linkTarget) {
        return { existsOnDisk: false, forbiddenNow: true, realPath: null };
      }
      const resolvedTarget = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(cleanPath), linkTarget);
      if (isProtectedArtifactPath(filePath, resolvedTarget, { home: effHome })
        || isForbiddenRealTargetForNonPlan(cleanPath, resolvedTarget, nonPlanCtx)) {
        return { existsOnDisk: false, forbiddenNow: true, realPath: null };
      }
      const gate = await checkWorkspacePath(resolvedTarget, {
        mustExist: false,
        allowUploadDir: false,
        home: effHome,
        projectsDir,
      });
      if (!gate.ok && (gate.status === 403 || gate.status === 504 || gate.code === 'UNRESOLVED')) {
        return { existsOnDisk: false, forbiddenNow: true, realPath: null };
      }
      return { existsOnDisk: false, forbiddenNow: false, realPath: null };
    }
    if (isProtectedArtifactPath(filePath, r.real, { home: effHome })
      || isForbiddenRealTargetForNonPlan(cleanPath, r.real, nonPlanCtx)) {
      return { existsOnDisk: false, forbiddenNow: true, realPath: null };
    }
    const gate = await checkWorkspacePath(cleanPath, {
      mustExist: true,
      allowUploadDir: false,
      home: effHome,
      projectsDir,
    });
    if (!gate.ok && (gate.status === 403 || gate.status === 504 || gate.code === 'UNRESOLVED')) {
      return { existsOnDisk: false, forbiddenNow: true, realPath: null };
    }
    try {
      const targetSt = await stat(r.real);
      return { existsOnDisk: targetSt.isFile(), forbiddenNow: false, realPath: r.real };
    } catch {
      return { existsOnDisk: false, forbiddenNow: false, realPath: null };
    }
  }

  // 先于 lst.isFile() 复核中间父目录符号链逃逸：即使末端撞名目录/FIFO，只要真实路径落入受保护、高危隐藏或越界目录同样判 forbiddenNow
  const realRes = await realpathOutcome(cleanPath, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'gate' });
  if (realRes.timedOut) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  if (!realRes.real) {
    if (realRes.error?.code === 'ELOOP' || realRes.error?.code === 'EACCES' || realRes.error?.code === 'EPERM') {
      return { existsOnDisk: false, forbiddenNow: true, realPath: null };
    }
    return { existsOnDisk: false, forbiddenNow: false, realPath: null };
  }
  if (isProtectedArtifactPath(filePath, realRes.real, { home: effHome })
    || isForbiddenRealTargetForNonPlan(cleanPath, realRes.real, nonPlanCtx)) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  const gate = await checkWorkspacePath(cleanPath, {
    mustExist: true,
    allowUploadDir: false,
    home: effHome,
    projectsDir,
  });
  if (!gate.ok && (gate.status === 403 || gate.status === 504 || gate.code === 'UNRESOLVED')) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  if (gate.ok && gate.real
    && (isProtectedArtifactPath(filePath, gate.real, { home: effHome })
      || isForbiddenRealTargetForNonPlan(cleanPath, gate.real, nonPlanCtx))) {
    return { existsOnDisk: false, forbiddenNow: true, realPath: null };
  }
  if (!lst.isFile()) {
    return { existsOnDisk: false, forbiddenNow: false, realPath: null };
  }
  return { existsOnDisk: true, forbiddenNow: false, realPath: realRes.real };
}

// ── 层 1 原生备份查找与安全读取 ──────────────────────────────────────────────────

async function loadTier1BackupText({
  fileHistoryMap,
  snapshotIds,
  canonicalFileKey,
  headCwd,
  sessionId,
  configDir,
}) {
  if (!fileHistoryMap || fileHistoryMap.size === 0) return null;
  let matchedEntry = null;
  for (const snapId of snapshotIds) {
    if (!snapId) continue;
    const reg = fileHistoryMap.get(snapId);
    if (!reg) continue;
    for (const [trackingPath, entry] of reg) {
      let cand = null;
      if (isAbsolute(trackingPath) || /^[A-Za-z]:[\\/]/.test(trackingPath)) {
        cand = trackingPath;
      } else if (entry.realParentDir && (isAbsolute(entry.realParentDir) || /^[A-Za-z]:[\\/]/.test(entry.realParentDir))) {
        cand = join(entry.realParentDir, artifactBasename(trackingPath));
      } else if (headCwd) {
        cand = resolve(headCwd, trackingPath);
      }
      if (!cand) continue;
      if (normalizeArtifactPathKey(cand) === canonicalFileKey) {
        matchedEntry = entry;
        break;
      }
      // macOS /var → /private/var 别名兜底（限时异步 realpath，避免挂载盘卡死阻塞事件循环）
      if (isNativeOsAbsolute(cand)) {
        const r = await realpathOutcome(dirname(cand), { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'probe' });
        if (r.real) {
          const realKey = normalizeArtifactPathKey(join(r.real, artifactBasename(cand)));
          if (realKey && realKey === canonicalFileKey) {
            matchedEntry = entry;
            break;
          }
        }
      }
    }
    if (matchedEntry) break;
  }

  if (!matchedEntry || typeof matchedEntry.backupFileName !== 'string') return null;
  if (!BACKUP_NAME_RE.test(matchedEntry.backupFileName)) return null;

  const historySessionDir = join(configDir, 'file-history', sessionId);
  const backupPath = join(historySessionDir, matchedEntry.backupFileName);

  // 安全门禁：lstat 非符号链普通文件 → 限时 realpath 严格落在 file-history/<sid> 内 → 1 MiB 限量读 + NUL 检测
  let lst;
  try {
    lst = await lstat(backupPath);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return null;

  const [dirOutcome, fileOutcome] = await Promise.all([
    realpathOutcome(historySessionDir, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'gate' }),
    realpathOutcome(backupPath, { timeoutMs: PATH_GATE_TIMEOUT_MS, stuckKind: 'gate' }),
  ]);
  if (dirOutcome.timedOut || fileOutcome.timedOut || !dirOutcome.real || !fileOutcome.real) {
    return null;
  }
  if (!isPathInside(fileOutcome.real, dirOutcome.real)) {
    return null;
  }

  let buf;
  try {
    buf = await readRegularFileCappedBuffer(fileOutcome.real, MAX_ARTIFACT_READ_BYTES);
  } catch {
    return null;
  }
  if (buf.subarray(0, Math.min(buf.length, BINARY_SNIFF_BYTES)).includes(0)) {
    return null;
  }
  return buf.toString('utf-8');
}

// ── 核心索引构建（扫描 + 分支过滤 + 子代理筛选 + 三层层0/层1 + plan/fence）──────────────

const KEEP_SCAN_TYPES = new Set([
  'user',
  'assistant',
  'system',
  'attachment',
  'file-history-snapshot',
  'file-history-delta',
]);
const UUID_KEY_BYTES = Buffer.from('"uuid"');

function skipArtifactScanLine(type, rawLine) {
  return !KEEP_SCAN_TYPES.has(type) && rawLine.indexOf(UUID_KEY_BYTES) === -1;
}

async function scanJsonlBudgeted(filePath, maxBytes, signal) {
  const records = [];
  const res = await scanJsonlRange(filePath, {
    start: 0,
    end: maxBytes,
    requireNewline: false,
    skipTypes: skipArtifactScanLine,
    signal,
    onRecord: (rec) => { records.push(rec); },
  });
  return { records, bytesRead: res.endOffset };
}

async function buildSessionIndex({
  sessionId,
  projectHash,
  mainFilePath,
  subDir,
  home,
  projectsDir,
  configDir,
  signal,
  sdkRead,
}) {
  let scanTruncated = false;
  let scannedBytes = 0;

  // 1. 非阻塞扫描主 .jsonl（受 128 MiB 总预算限制）
  let mainSt;
  try {
    mainSt = await stat(mainFilePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new ArtifactServiceError(404, 'ARTIFACT_SESSION_NOT_FOUND', '目标会话不存在');
    }
    throw err;
  }
  if (mainSt.size > MAX_SCAN_BYTES) scanTruncated = true;
  const mainScan = await scanJsonlBudgeted(mainFilePath, MAX_SCAN_BYTES, signal);
  scannedBytes += mainScan.bytesRead;
  const rawRecords = mainScan.records;
  signal?.throwIfAborted?.();

  // 2. 活跃分支过滤 + 重放去重
  const sdkMessages = await readCurrentBranch(sessionId, rawRecords, mainFilePath, sdkRead ? { sdkRead } : undefined);
  const filtered = branchFilter(rawRecords, {
    sdkMessages,
    rewindPoint: wellFormedRewindPoint(sessionId),
  }).records;
  const activeRecords = dedupReplayedRecords(filtered);
  signal?.throwIfAborted?.();

  const fileHistoryMap = readFileHistory(activeRecords);
  const headCwd = cwdFromHead(activeRecords);

  // 3. 预扫主会话活跃分支的 tool_result（过滤失败调用 / Plan 审批 / Workflow runId 归属）
  const mainToolResults = new Map();       // tool_use_id → { isError, content, toolUseResult, timestamp }
  const workflowResultsByRunId = new Map(); // runId → Array<{ toolUseId, at }>
  for (const record of activeRecords) {
    if (record?.type !== 'user') continue;
    for (const item of normalizeRecordContent(record.message?.content)) {
      if (item?.type !== 'tool_result' || !item.tool_use_id) continue;
      const text = extractToolResultText(item.content);
      const entry = {
        toolUseId: item.tool_use_id,
        isError: item.is_error === true,
        content: item.content,
        text,
        toolUseResult: record.toolUseResult,
        timestamp: record.timestamp || null,
      };
      mainToolResults.set(item.tool_use_id, entry);
      const runId = extractWorkflowRunId(record.toolUseResult, text);
      if (runId) {
        if (!workflowResultsByRunId.has(runId)) workflowResultsByRunId.set(runId, []);
        workflowResultsByRunId.get(runId).push({ toolUseId: item.tool_use_id, at: record.timestamp || null });
      }
    }
  }

  // 4. 遍历主会话活跃分支，建立回合、活跃分支子代理调用索引，并采集主会话事件
  const activeToolUseMap = new Map(); // toolUseId → { turnIndex, turnUuid, turnPrompt, callOrder, timestamp }
  const fileEventsByKey = new Map();  // canonicalPathKey → Array<FileEvent>
  const planEvents = [];
  const fenceEvents = [];
  const taskToolCalls = [];
  let lastTaskTimestamp = null;
  let lastTaskTurnIndex = 0;
  let lastTaskTurnUuid = null;
  let lastTaskTurnPrompt = '';

  let turnIndex = 0;
  let turnUuid = null;
  let turnPrompt = '';
  let callOrderInTurn = 0;
  let fenceOrderInTurn = 0;
  let snapshotMessageId = null;

  const pushFileEvent = (ev) => {
    const key = normalizeArtifactPathKey(ev.rawPath);
    if (!key) {
      // UNC / 设备路径：如果能算一个安全标识也无需暴露；直接记录或忽略
      return;
    }
    if (!fileEventsByKey.has(key)) fileEventsByKey.set(key, []);
    fileEventsByKey.get(key).push(ev);
  };

  for (const record of activeRecords) {
    if (!record || typeof record !== 'object') continue;
    if (record.type === 'file-history-snapshot') {
      const mid = record.snapshot?.messageId || record.messageId;
      snapshotMessageId = typeof mid === 'string' && mid ? mid : null;
      continue;
    }
    if (record.type === 'user') {
      if (isRealUserPromptRecord(record)) {
        turnIndex += 1;
        turnUuid = typeof record.uuid === 'string' && record.uuid ? record.uuid : null;
        turnPrompt = userInputText(record).slice(0, 120);
        callOrderInTurn = 0;
        fenceOrderInTurn = 0;
      }
      continue;
    }
    if (record.type !== 'assistant') continue;

    const blocks = normalizeRecordContent(record.message?.content);
    const snapshotIds = [snapshotMessageId, turnUuid].filter(Boolean);
    const turnKey = turnUuid || `turn-${turnIndex}`;
    const recCwd = (typeof record.cwd === 'string' && record.cwd) ? record.cwd : headCwd;

    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use') {
        callOrderInTurn += 1;
        const toolUseId = typeof block.id === 'string' ? block.id : null;
        const name = block.name;
        const input = block.input && typeof block.input === 'object' ? block.input : {};
        const result = toolUseId ? (mainToolResults.get(toolUseId) || null) : null;

        if (toolUseId) {
          activeToolUseMap.set(toolUseId, {
            turnIndex,
            turnUuid,
            turnPrompt,
            callOrder: callOrderInTurn,
            timestamp: record.timestamp || null,
          });
        }

        const tuple = [turnIndex, callOrderInTurn, -1, 0];

        if (name === 'Write' && typeof input.file_path === 'string' && input.file_path) {
          if (result?.isError) continue;
          pushFileEvent({
            kind: 'write',
            rawPath: input.file_path,
            content: typeof input.content === 'string' ? input.content : '',
            cwd: recCwd,
            tuple,
            turnIndex,
            turnUuid,
            turnPrompt,
            timestamp: record.timestamp || null,
            subagent: null,
            snapshotIds,
          });
        } else if (name === 'Edit' && typeof input.file_path === 'string' && input.file_path) {
          if (result?.isError) continue;
          pushFileEvent({
            kind: 'edit',
            rawPath: input.file_path,
            oldString: typeof input.old_string === 'string' ? input.old_string : '',
            newString: typeof input.new_string === 'string' ? input.new_string : '',
            replaceAll: input.replace_all === true,
            cwd: recCwd,
            tuple,
            turnIndex,
            turnUuid,
            turnPrompt,
            timestamp: record.timestamp || null,
            subagent: null,
            snapshotIds,
          });
        } else if (name === 'MultiEdit' && typeof input.file_path === 'string' && input.file_path && Array.isArray(input.edits)) {
          if (result?.isError) continue;
          pushFileEvent({
            kind: 'multiedit',
            rawPath: input.file_path,
            edits: input.edits.map((e) => ({
              old_string: typeof e?.old_string === 'string' ? e.old_string : '',
              new_string: typeof e?.new_string === 'string' ? e.new_string : '',
              replace_all: e?.replace_all === true,
            })),
            cwd: recCwd,
            tuple,
            turnIndex,
            turnUuid,
            turnPrompt,
            timestamp: record.timestamp || null,
            subagent: null,
            snapshotIds,
          });
        } else if (name === 'ExitPlanMode') {
          const toolCall = { name: 'ExitPlanMode', input, result };
          const normalized = planTextOfToolCall(toolCall);
          if (normalized) {
            planEvents.push({
              toolCall,
              normalizedPlanText: normalized,
              tuple,
              turnIndex,
              turnUuid,
              turnPrompt,
              timestamp: record.timestamp || null,
            });
          }
        } else if (TASK_TOOL_NAMES.has(name)) {
          if (result?.isError) continue;
          taskToolCalls.push({
            name,
            input,
            result: result ? { toolUseId, content: result.text || result.content || '', isError: false } : null,
          });
          if (record.timestamp) lastTaskTimestamp = record.timestamp;
          lastTaskTurnIndex = turnIndex;
          lastTaskTurnUuid = turnUuid;
          lastTaskTurnPrompt = turnPrompt;
        }
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        const extracted = extractPreviewFences(block.text, {
          turnKey,
          startOrder: fenceOrderInTurn,
        });
        for (const f of extracted) {
          fenceOrderInTurn = Math.max(fenceOrderInTurn, f.fenceOrderInTurn + 1);
          if (!f.closed || !f.code.trim()) continue;
          callOrderInTurn += 1;
          fenceEvents.push({
            ...f,
            tuple: [turnIndex, callOrderInTurn, -1, 0],
            turnIndex,
            turnUuid,
            turnPrompt,
            timestamp: record.timestamp || null,
            subagent: null,
          });
        }
      }
    }
  }

  // 5. 构建活跃分支 Workflow 调用索引
  const activeWorkflowRunMap = new Map(); // runId → Array<{ toolUseId, turnIndex, turnUuid, turnPrompt, callOrder, at }>
  for (const [runId, calls] of workflowResultsByRunId) {
    const bound = [];
    for (const c of calls) {
      const owner = activeToolUseMap.get(c.toolUseId);
      if (!owner) continue;
      bound.push({
        toolUseId: c.toolUseId,
        turnIndex: owner.turnIndex,
        turnUuid: owner.turnUuid,
        turnPrompt: owner.turnPrompt,
        callOrder: owner.callOrder,
        at: c.at || owner.timestamp,
      });
    }
    if (bound.length) activeWorkflowRunMap.set(runId, bound);
  }

  // 6. 仅加载活跃分支显式引用的子代理转写（严格遵守 64 子代理 / 128 MiB 预算）
  const transcripts = await listSubagentTranscripts(subDir);
  let loadedSubagents = 0;

  for (let fileOrder = 0; fileOrder < transcripts.length; fileOrder++) {
    const file = transcripts[fileOrder];
    signal?.throwIfAborted?.();

    const meta = await readAgentMeta(file.metaPath);
    let owner = null;
    if (file.runId) {
      const wfCalls = activeWorkflowRunMap.get(file.runId);
      if (!wfCalls || wfCalls.length === 0) continue; // 废弃分支工作流子代理直接跳过
      owner = pickWorkflowOwner(wfCalls, null);
    } else {
      if (!meta.toolUseId || !activeToolUseMap.has(meta.toolUseId)) continue; // 废弃分支或孤儿普通子代理直接跳过
      owner = activeToolUseMap.get(meta.toolUseId);
    }
    if (!owner) continue;

    if (loadedSubagents >= MAX_ACTIVE_SUBAGENTS || scannedBytes >= MAX_SCAN_BYTES) {
      scanTruncated = true;
      break;
    }

    const remaining = MAX_SCAN_BYTES - scannedBytes;
    if (Number(file.st.size) > remaining) scanTruncated = true;
    let subScan;
    try {
      subScan = await scanJsonlBudgeted(file.filePath, remaining, signal);
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
        throw err;
      }
      continue;
    }
    scannedBytes += subScan.bytesRead;
    loadedSubagents += 1;

    const subRecords = dedupReplayedRecords(subScan.records);
    // 若是多调用同 runId 工作流子代理，拿到首条记录时间戳后再做一次就近校准
    if (file.runId) {
      const firstTs = subRecords.find((r) => typeof r?.timestamp === 'string' && r.timestamp)?.timestamp ?? null;
      owner = pickWorkflowOwner(activeWorkflowRunMap.get(file.runId), firstTs) || owner;
    }

    const subToolErrors = new Set();
    for (const r of subRecords) {
      if (r?.type !== 'user') continue;
      for (const item of normalizeRecordContent(r.message?.content)) {
        if (item?.type === 'tool_result' && item.tool_use_id && item.is_error === true) {
          subToolErrors.add(item.tool_use_id);
        }
      }
    }

    const subagentName = basename(file.filePath).replace(/^agent-|\.jsonl$/g, '');
    const subHeadCwd = cwdFromHead(subRecords) || headCwd;
    let opOrderInSubagent = 0;
    let subFenceOrder = 0;

    for (const r of subRecords) {
      if (r?.type !== 'assistant') continue;
      const subCwd = (typeof r.cwd === 'string' && r.cwd) ? r.cwd : subHeadCwd;
      for (const block of normalizeRecordContent(r.message?.content)) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_use') {
          const tid = typeof block.id === 'string' ? block.id : null;
          if (tid && subToolErrors.has(tid)) continue;
          const name = block.name;
          const input = block.input && typeof block.input === 'object' ? block.input : {};
          if (name === 'Write' && typeof input.file_path === 'string' && input.file_path) {
            opOrderInSubagent += 1;
            pushFileEvent({
              kind: 'write',
              rawPath: input.file_path,
              content: typeof input.content === 'string' ? input.content : '',
              cwd: subCwd,
              tuple: [owner.turnIndex, owner.callOrder, fileOrder, opOrderInSubagent],
              turnIndex: owner.turnIndex,
              turnUuid: owner.turnUuid,
              turnPrompt: owner.turnPrompt,
              timestamp: r.timestamp || null,
              subagent: subagentName,
              snapshotIds: [],
            });
          } else if (name === 'Edit' && typeof input.file_path === 'string' && input.file_path) {
            opOrderInSubagent += 1;
            pushFileEvent({
              kind: 'edit',
              rawPath: input.file_path,
              oldString: typeof input.old_string === 'string' ? input.old_string : '',
              newString: typeof input.new_string === 'string' ? input.new_string : '',
              replaceAll: input.replace_all === true,
              cwd: subCwd,
              tuple: [owner.turnIndex, owner.callOrder, fileOrder, opOrderInSubagent],
              turnIndex: owner.turnIndex,
              turnUuid: owner.turnUuid,
              turnPrompt: owner.turnPrompt,
              timestamp: r.timestamp || null,
              subagent: subagentName,
              snapshotIds: [],
            });
          } else if (name === 'MultiEdit' && typeof input.file_path === 'string' && input.file_path && Array.isArray(input.edits)) {
            opOrderInSubagent += 1;
            pushFileEvent({
              kind: 'multiedit',
              rawPath: input.file_path,
              edits: input.edits.map((e) => ({
                old_string: typeof e?.old_string === 'string' ? e.old_string : '',
                new_string: typeof e?.new_string === 'string' ? e.new_string : '',
                replace_all: e?.replace_all === true,
              })),
              cwd: subCwd,
              tuple: [owner.turnIndex, owner.callOrder, fileOrder, opOrderInSubagent],
              turnIndex: owner.turnIndex,
              turnUuid: owner.turnUuid,
              turnPrompt: owner.turnPrompt,
              timestamp: r.timestamp || null,
              subagent: subagentName,
              snapshotIds: [],
            });
          }
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          const extracted = extractPreviewFences(block.text, {
            turnKey: `${owner.turnUuid || `turn-${owner.turnIndex}`}:sub:${subagentName}`,
            startOrder: subFenceOrder,
          });
          for (const f of extracted) {
            subFenceOrder = Math.max(subFenceOrder, f.fenceOrderInTurn + 1);
            if (!f.closed || !f.code.trim()) continue;
            opOrderInSubagent += 1;
            fenceEvents.push({
              ...f,
              tuple: [owner.turnIndex, owner.callOrder, fileOrder, opOrderInSubagent],
              turnIndex: owner.turnIndex,
              turnUuid: owner.turnUuid,
              turnPrompt: owner.turnPrompt,
              timestamp: r.timestamp || null,
              subagent: subagentName,
            });
          }
        }
      }
    }
  }

  // 7. 组装三类制品与不可变 forbiddenArtifactIds
  await ensureHomeRealCached(home, configDir);
  const cwdRealCache = new Map();
  const forbiddenSet = new Set();
  const artifactsById = new Map();

  const cmpTuple = (a, b) => (a.tuple[0] - b.tuple[0])
    || (a.tuple[1] - b.tuple[1])
    || (a.tuple[2] - b.tuple[2])
    || (a.tuple[3] - b.tuple[3]);

  // 7A. 落盘文件产物四步顺序：
  //     ① 纯内存受保护凭据预检（恒 403）→ ② 纯内存收录资格过滤（零磁盘 I/O）→
  //     ③ 候选交付物磁盘安全预检（403）→ ④ 三层快照重建（含零拷贝媒体与代码变更聚合）
  const codeDiffFiles = new Map(); // canonicalKey -> latest timestamp
  for (const [canonicalKey, events] of fileEventsByKey) {
    events.sort(cmpTuple);
    // 选代表展示路径：优先最新不含 \\?\ 前缀的路径，否则剥离 \\?\ 后的路径
    let repPath = events[events.length - 1].rawPath;
    for (let i = events.length - 1; i >= 0; i--) {
      const s = stripLocalWinLongPrefix(events[i].rawPath);
      if (!s.isUnsafeNetworkOrDevice) {
        repPath = s.path;
        if (!s.stripped) break;
      }
    }
    const artifactId = fileArtifactId(repPath);
    if (!artifactId) continue;
    const mediaSpec = classifyWriteMediaFile(repPath);
    const mediaId = mediaSpec ? writeMediaArtifactId(repPath) : null;

    // 第 1 步（纯内存安全预检，最高优先级）：受保护凭据直接记入 forbiddenArtifactIds
    if (events.some((e) => isProtectedArtifactPath(e.rawPath, null, { home }))
      || isProtectedArtifactPath(repPath, null, { home })) {
      forbiddenSet.add(artifactId);
      if (mediaId) forbiddenSet.add(mediaId);
      continue;
    }

    // 第 2 步（纯内存收录资格判定，零磁盘 I/O）
    const workspaceCwd = pickWorkspaceCwd(repPath, events, headCwd);
    const isPlanFile = isClaudePlanFilePath(repPath, { home, configDir });
    const excludedMaint = !isPlanFile && isInExcludedMaintenanceDir(repPath, { workspaceCwd, home, configDir });

    // ③ 媒体产物（Write 零拷贝复用 /api/files/inline-media，不含音频与 .svg）
    if (!isPlanFile && mediaSpec && mediaId) {
      if (excludedMaint) continue;
      const writeEvs = events.filter((e) => e.kind === 'write');
      if (writeEvs.length === 0) continue;
      const headCwdReal = await resolveCwdRealCached(workspaceCwd, cwdRealCache);
      const diskProbe = await probeDiskFileStatus(repPath, {
        home,
        projectsDir,
        configDir,
        isPlanFile: false,
        headCwd: workspaceCwd,
        headCwdReal,
      });
      if (diskProbe.forbiddenNow) {
        forbiddenSet.add(mediaId);
        continue;
      }
      const lastEv = writeEvs[writeEvs.length - 1];
      artifactsById.set(mediaId, {
        id: mediaId,
        sourceType: 'file',
        category: 'preview',
        artifactKind: 'media',
        artifactSubtype: mediaSpec.subtype,
        renderKind: mediaSpec.subtype,
        title: artifactBasename(repPath),
        subtitle: computeFileSubtitle(repPath, workspaceCwd, home),
        filePath: repPath,
        mediaUrl: `/api/files/inline-media?path=${encodeURIComponent(repPath)}`,
        mimeType: mediaSpec.mime,
        language: mediaSpec.ext,
        latestVersion: 1,
        versionCount: 1,
        versionsTruncated: false,
        updatedAt: lastEv.timestamp || null,
        versions: [
          {
            version: 1,
            turnIndex: lastEv.turnIndex,
            turnUuid: lastEv.turnUuid,
            turnPrompt: lastEv.turnPrompt,
            timestamp: lastEv.timestamp,
            op: 'write',
            snapshotQuality: 'full',
            content: null,
            contentHash: null,
            byteLength: null,
            oversized: false,
            diffFromPrev: '',
            additions: 0,
            deletions: 0,
            hasDiff: false,
            subagent: lastEv.subagent,
            approved: null,
            _rawEdit: null,
          },
        ],
        _isPlanFile: false,
        _workspaceCwd: workspaceCwd,
        _tailSegStart: 1,
        _staticReconstructableFrom: -1,
        _singleVersionOnly: true,
        _noDiff: true,
      });
      continue;
    }

    let kindMeta;
    let isWalkthrough = false;
    if (isPlanFile) {
      kindMeta = { category: 'plan', renderKind: 'markdown', language: 'markdown' };
    } else {
      kindMeta = classifyDeliverableFile(repPath, { workspaceCwd });
      isWalkthrough = Boolean(kindMeta && kindMeta.category === 'document' && isWalkthroughDeliverableName(repPath));
      if (!kindMeta || excludedMaint || (events[0].kind !== 'write' && !isWalkthrough)) {
        if (!excludedMaint && !hasUnsafeDotSegments(repPath)) {
          let latestTs = null;
          for (let i = events.length - 1; i >= 0; i -= 1) {
            if (events[i].timestamp) { latestTs = events[i].timestamp; break; }
          }
          codeDiffFiles.set(canonicalKey, latestTs);
        }
        continue;
      }
    }

    // 第 3 步（候选交付文件磁盘安全预检）
    const headCwdReal = await resolveCwdRealCached(workspaceCwd, cwdRealCache);
    const diskProbe = await probeDiskFileStatus(repPath, {
      home,
      projectsDir,
      configDir,
      isPlanFile,
      headCwd: workspaceCwd,
      headCwdReal,
    });
    if (diskProbe.forbiddenNow) {
      forbiddenSet.add(artifactId);
      continue;
    }

    // 三层确定性重建（构建期执行层 0 + 层 1；层 2 留待按需详情/diff 触发）
    const builtVersions = [];
    const fileTouchedInTurn = new Set();
    let prevContent = null;
    let prevRawHash = null;

    for (const ev of events) {
      const hadPriorInTurn = fileTouchedInTurn.has(ev.turnIndex);

      if (ev.kind === 'write') {
        const content = ev.content;
        const rawHash = sha256Hex(content);
        fileTouchedInTurn.add(ev.turnIndex);
        // 紧邻去重：与紧邻上一版完整快照完全相同则跳过；回滚至更早版本保留！
        if (builtVersions.length > 0 && builtVersions[builtVersions.length - 1].snapshotQuality === 'full' && prevRawHash === rawHash) {
          continue;
        }
        const diffMeta = prevContent !== null
          ? unifiedDiffWithMeta(repPath, prevContent, content)
          : unifiedDiffWithMeta(repPath, null, content, 'new-file');
        const byteLength = Buffer.byteLength(content, 'utf-8');
        builtVersions.push({
          version: builtVersions.length + 1,
          turnIndex: ev.turnIndex,
          turnUuid: ev.turnUuid,
          turnPrompt: ev.turnPrompt,
          timestamp: ev.timestamp,
          op: 'write',
          snapshotQuality: 'full',
          content,
          contentHash: contentHashOf(content),
          byteLength,
          oversized: byteLength > MAX_DETAIL_CONTENT_BYTES,
          diffFromPrev: diffMeta.diff,
          additions: diffMeta.additions,
          deletions: diffMeta.deletions,
          hasDiff: diffMeta.diff.length > 0,
          subagent: ev.subagent,
          approved: null,
          _rawEdit: null,
        });
        prevContent = content;
        prevRawHash = rawHash;
        continue;
      }

      // Edit / MultiEdit 无变更空操作过滤
      if (ev.kind === 'edit' && ev.oldString === ev.newString) {
        fileTouchedInTurn.add(ev.turnIndex);
        continue;
      }
      if (ev.kind === 'multiedit' && (ev.edits.length === 0 || ev.edits.every((e) => e.old_string === e.new_string))) {
        fileTouchedInTurn.add(ev.turnIndex);
        continue;
      }

      let resolvedContent = null;
      let baseForDiff = prevContent;

      // 层 0：链内正演（含 MultiEdit 原子重放与 CRLF/LF 确定性回退）
      if (prevContent !== null) {
        const r0 = tryApplyOpForward(prevContent, ev);
        if (r0.ok) {
          resolvedContent = r0.content;
        }
      }

      // 层 1：权威基线回溯 —— 严格限定为非子代理且该回合内对该文件的首条修改
      if (resolvedContent === null && !ev.subagent && !hadPriorInTurn) {
        const backupText = await loadTier1BackupText({
          fileHistoryMap,
          snapshotIds: ev.snapshotIds,
          canonicalFileKey: canonicalKey,
          headCwd,
          sessionId,
          configDir,
        });
        if (backupText !== null) {
          const r1 = tryApplyOpForward(backupText, ev);
          if (r1.ok) {
            resolvedContent = r1.content;
            baseForDiff = backupText;
          }
        }
      }

      fileTouchedInTurn.add(ev.turnIndex);

      if (resolvedContent !== null) {
        const rawHash = sha256Hex(resolvedContent);
        if (builtVersions.length > 0 && builtVersions[builtVersions.length - 1].snapshotQuality === 'full' && prevRawHash === rawHash) {
          continue;
        }
        const diffMeta = unifiedDiffWithMeta(repPath, baseForDiff ?? '', resolvedContent);
        const byteLength = Buffer.byteLength(resolvedContent, 'utf-8');
        builtVersions.push({
          version: builtVersions.length + 1,
          turnIndex: ev.turnIndex,
          turnUuid: ev.turnUuid,
          turnPrompt: ev.turnPrompt,
          timestamp: ev.timestamp,
          op: ev.kind,
          snapshotQuality: 'full',
          content: resolvedContent,
          contentHash: contentHashOf(resolvedContent),
          byteLength,
          oversized: byteLength > MAX_DETAIL_CONTENT_BYTES,
          diffFromPrev: diffMeta.diff,
          additions: diffMeta.additions,
          deletions: diffMeta.deletions,
          hasDiff: diffMeta.diff.length > 0,
          subagent: ev.subagent,
          approved: null,
          _rawEdit: null,
        });
        prevContent = resolvedContent;
        prevRawHash = rawHash;
      } else {
        // 层 3 暂存 patch-only（若位于末尾连续断链后缀且静态可逆，列表态再与盘面存在性联动）
        prevContent = null;
        prevRawHash = null;
        const diffMeta = ev.kind === 'multiedit'
          ? unifiedMultiEditDiff(repPath, ev.edits)
          : unifiedDiffWithMeta(repPath, ev.oldString, ev.newString);
        builtVersions.push({
          version: builtVersions.length + 1,
          turnIndex: ev.turnIndex,
          turnUuid: ev.turnUuid,
          turnPrompt: ev.turnPrompt,
          timestamp: ev.timestamp,
          op: ev.kind,
          snapshotQuality: 'patch-only',
          content: null,
          contentHash: null,
          byteLength: null,
          oversized: false,
          diffFromPrev: diffMeta.diff,
          additions: diffMeta.additions,
          deletions: diffMeta.deletions,
          hasDiff: diffMeta.diff.length > 0,
          subagent: ev.subagent,
          approved: null,
          _rawEdit: ev.kind === 'multiedit'
            ? { kind: 'multiedit', edits: ev.edits }
            : { kind: 'edit', oldString: ev.oldString, newString: ev.newString, replaceAll: ev.replaceAll },
        });
      }
    }

    if (builtVersions.length === 0) continue;

    // 静态分析末尾最后断链后缀的可逆范围 [staticReconstructableFrom .. len-1]
    // 绝不跨越最后的 full 版本（包含 Write 或层 1 重建出的 full 版本）
    let lastFullIdx = -1;
    for (let i = builtVersions.length - 1; i >= 0; i--) {
      if (builtVersions[i].snapshotQuality === 'full') {
        lastFullIdx = i;
        break;
      }
    }
    const tailSegStart = lastFullIdx + 1;
    let staticReconstructableFrom = -1; // -1 表示末尾无可逆后缀
    if (tailSegStart < builtVersions.length && !isIrreversibleRawEdit(builtVersions[builtVersions.length - 1]._rawEdit)) {
      let revStart = builtVersions.length - 1;
      while (revStart > tailSegStart && !isIrreversibleRawEdit(builtVersions[revStart - 1]._rawEdit)) {
        revStart -= 1;
      }
      staticReconstructableFrom = revStart;
    }

    // 单制品版本上限 100（保留最新 100 版，保持原真实版本号与 latestVersion）
    const totalVersionCount = builtVersions.length;
    const versionsTruncated = totalVersionCount > MAX_VERSIONS_PER_ARTIFACT;
    const sliceOffset = versionsTruncated ? totalVersionCount - MAX_VERSIONS_PER_ARTIFACT : 0;
    const finalVersions = versionsTruncated ? builtVersions.slice(sliceOffset) : builtVersions;
    const adjustedRevFrom = staticReconstructableFrom >= 0
      ? Math.max(0, staticReconstructableFrom - sliceOffset)
      : -1;
    const adjustedTailStart = Math.max(0, tailSegStart - sliceOffset);

    let updatedAt = null;
    for (let i = finalVersions.length - 1; i >= 0; i--) {
      if (finalVersions[i].timestamp) {
        updatedAt = finalVersions[i].timestamp;
        break;
      }
    }

    const artifactKind = kindMeta.category === 'preview' ? 'interactive_preview' : 'plan_doc';
    const artifactSubtype = kindMeta.category === 'preview'
      ? interactiveSubtypeOf(kindMeta.renderKind)
      : (isPlanFile ? 'plan' : (isWalkthrough ? 'walkthrough' : 'document'));

    artifactsById.set(artifactId, {
      id: artifactId,
      sourceType: 'file',
      category: kindMeta.category,
      artifactKind,
      artifactSubtype,
      renderKind: kindMeta.renderKind,
      title: artifactBasename(repPath),
      subtitle: computeFileSubtitle(repPath, workspaceCwd, home),
      filePath: repPath,
      language: kindMeta.language,
      latestVersion: totalVersionCount,
      versionCount: finalVersions.length,
      versionsTruncated,
      updatedAt,
      versions: finalVersions,
      _isPlanFile: isPlanFile,
      _workspaceCwd: workspaceCwd,
      _tailSegStart: adjustedTailStart,
      _staticReconstructableFrom: adjustedRevFrom,
    });
  }

  // 7A-2. 代码变更薄聚合摘要（diff:session，前端切至「代码变更」按需拉取 /file-changes 完整差异）
  if (codeDiffFiles.size > 0) {
    let diffUpdatedAt = null;
    for (const ts of codeDiffFiles.values()) {
      if (ts && (!diffUpdatedAt || Date.parse(ts) > Date.parse(diffUpdatedAt))) {
        diffUpdatedAt = ts;
      }
    }
    artifactsById.set(DIFF_ARTIFACT_ID, {
      id: DIFF_ARTIFACT_ID,
      sourceType: 'file',
      category: 'document',
      artifactKind: 'code_diff',
      artifactSubtype: 'diff_snapshot',
      renderKind: 'text',
      title: '代码变更',
      subtitle: `涉及 ${codeDiffFiles.size} 个文件`,
      filePath: null,
      language: 'diff',
      changedFileCount: codeDiffFiles.size,
      latestVersion: 1,
      versionCount: 0,
      versionsTruncated: false,
      updatedAt: diffUpdatedAt,
      versions: [],
      _tailSegStart: 0,
      _staticReconstructableFrom: -1,
      _noVersions: true,
      _noDiff: true,
    });
  }

  // 7A-3. 任务清单产物（task:session，复用跨端 session-todos.js 纯算法与既有 JSONL 缓存）
  if (taskToolCalls.length > 0) {
    const rebuiltTodos = rebuildTodosFromTaskCalls(taskToolCalls);
    if (Array.isArray(rebuiltTodos) && rebuiltTodos.length > 0) {
      const mdContent = formatTodosMarkdown(rebuiltTodos);
      const completedCount = rebuiltTodos.filter((t) => t?.status === 'completed').length;
      const byteLength = Buffer.byteLength(mdContent, 'utf-8');
      artifactsById.set(TASK_ARTIFACT_ID, {
        id: TASK_ARTIFACT_ID,
        sourceType: 'plan',
        category: 'plan',
        artifactKind: 'plan_doc',
        artifactSubtype: 'task',
        renderKind: 'markdown',
        title: '任务清单',
        subtitle: `已完成 ${completedCount} / ${rebuiltTodos.length} 项`,
        filePath: null,
        language: 'markdown',
        todos: rebuiltTodos,
        latestVersion: 1,
        versionCount: 1,
        versionsTruncated: false,
        updatedAt: lastTaskTimestamp,
        versions: [
          {
            version: 1,
            turnIndex: lastTaskTurnIndex,
            turnUuid: lastTaskTurnUuid,
            turnPrompt: lastTaskTurnPrompt,
            timestamp: lastTaskTimestamp,
            op: 'plan',
            snapshotQuality: 'full',
            content: mdContent,
            contentHash: contentHashOf(mdContent),
            byteLength,
            oversized: byteLength > MAX_DETAIL_CONTENT_BYTES,
            diffFromPrev: '',
            additions: 0,
            deletions: 0,
            hasDiff: false,
            subagent: null,
            approved: null,
            _rawEdit: null,
          },
        ],
        _tailSegStart: 1,
        _staticReconstructableFrom: -1,
        _singleVersionOnly: true,
        _noDiff: true,
      });
    }
  }

  // 7B. 实施计划书（plan:session，仅紧邻等价折叠，保留回滚版）
  if (planEvents.length > 0) {
    planEvents.sort(cmpTuple);
    const planVersions = [];
    let prevPlanText = null;
    let prevToolCall = null;

    for (const ev of planEvents) {
      if (planVersions.length > 0 && prevPlanText === ev.normalizedPlanText) {
        const merged = mergeEquivalentPlanToolCall(prevToolCall, ev.toolCall);
        prevToolCall = merged;
        planVersions[planVersions.length - 1].approved = isApprovedPlanToolCall(merged);
        continue;
      }
      const content = ev.normalizedPlanText;
      const diffMeta = prevPlanText !== null
        ? unifiedDiffWithMeta('plan.md', prevPlanText, content)
        : unifiedDiffWithMeta('plan.md', null, content, 'plan.md');
      const byteLength = Buffer.byteLength(content, 'utf-8');
      planVersions.push({
        version: planVersions.length + 1,
        turnIndex: ev.turnIndex,
        turnUuid: ev.turnUuid,
        turnPrompt: ev.turnPrompt,
        timestamp: ev.timestamp,
        op: 'plan',
        snapshotQuality: 'full',
        content,
        contentHash: contentHashOf(content),
        byteLength,
        oversized: byteLength > MAX_DETAIL_CONTENT_BYTES,
        diffFromPrev: diffMeta.diff,
        additions: diffMeta.additions,
        deletions: diffMeta.deletions,
        hasDiff: diffMeta.diff.length > 0,
        subagent: null,
        approved: isApprovedPlanToolCall(ev.toolCall),
        _rawEdit: null,
      });
      prevPlanText = content;
      prevToolCall = ev.toolCall;
    }

    if (planVersions.length > 0) {
      const totalVersionCount = planVersions.length;
      const versionsTruncated = totalVersionCount > MAX_VERSIONS_PER_ARTIFACT;
      const finalVersions = versionsTruncated ? planVersions.slice(-MAX_VERSIONS_PER_ARTIFACT) : planVersions;
      const latestPlan = finalVersions[finalVersions.length - 1];
      let updatedAt = null;
      for (let i = finalVersions.length - 1; i >= 0; i--) {
        if (finalVersions[i].timestamp) { updatedAt = finalVersions[i].timestamp; break; }
      }
      artifactsById.set(PLAN_ARTIFACT_ID, {
        id: PLAN_ARTIFACT_ID,
        sourceType: 'plan',
        category: 'plan',
        artifactKind: 'plan_doc',
        artifactSubtype: 'plan',
        renderKind: 'markdown',
        title: extractPlanTitle(latestPlan.content),
        subtitle: '实施计划',
        filePath: null,
        language: 'markdown',
        latestVersion: totalVersionCount,
        versionCount: finalVersions.length,
        versionsTruncated,
        updatedAt,
        versions: finalVersions,
        _tailSegStart: finalVersions.length,
        _staticReconstructableFrom: -1,
      });
    }
  }

  // 7C. 可预览围栏代码块（fence:<langFamily>_<sha256_16>，紧邻去重保留回滚版）
  if (fenceEvents.length > 0) {
    fenceEvents.sort(cmpTuple);
    const fencesById = new Map();
    for (const ev of fenceEvents) {
      if (!fencesById.has(ev.artifactId)) fencesById.set(ev.artifactId, []);
      fencesById.get(ev.artifactId).push(ev);
    }

    for (const [aid, list] of fencesById) {
      const builtVersions = [];
      let prevContent = null;
      let prevHash = null;
      let latestMeta = list[list.length - 1];

      for (const ev of list) {
        const hash = ev.contentHash;
        if (builtVersions.length > 0 && prevHash === hash && prevContent === ev.code) {
          continue;
        }
        const label = `${ev.title || ev.langFamily}.${ev.lang || ev.langFamily}`;
        const diffMeta = prevContent !== null
          ? unifiedDiffWithMeta(label, prevContent, ev.code)
          : unifiedDiffWithMeta(label, null, ev.code, label);
        const byteLength = Buffer.byteLength(ev.code, 'utf-8');
        builtVersions.push({
          version: builtVersions.length + 1,
          turnIndex: ev.turnIndex,
          turnUuid: ev.turnUuid,
          turnPrompt: ev.turnPrompt,
          timestamp: ev.timestamp,
          op: 'fence',
          snapshotQuality: 'full',
          content: ev.code,
          contentHash: hash,
          byteLength,
          oversized: byteLength > MAX_DETAIL_CONTENT_BYTES,
          diffFromPrev: diffMeta.diff,
          additions: diffMeta.additions,
          deletions: diffMeta.deletions,
          hasDiff: diffMeta.diff.length > 0,
          subagent: ev.subagent,
          approved: null,
          _rawEdit: null,
        });
        prevContent = ev.code;
        prevHash = hash;
        latestMeta = ev;
      }

      if (builtVersions.length === 0) continue;
      const totalVersionCount = builtVersions.length;
      const versionsTruncated = totalVersionCount > MAX_VERSIONS_PER_ARTIFACT;
      const finalVersions = versionsTruncated ? builtVersions.slice(-MAX_VERSIONS_PER_ARTIFACT) : builtVersions;
      let updatedAt = null;
      for (let i = finalVersions.length - 1; i >= 0; i--) {
        if (finalVersions[i].timestamp) { updatedAt = finalVersions[i].timestamp; break; }
      }
      artifactsById.set(aid, {
        id: aid,
        sourceType: 'fence',
        category: 'preview',
        artifactKind: 'interactive_preview',
        artifactSubtype: interactiveSubtypeOf(latestMeta.renderKind),
        renderKind: latestMeta.renderKind,
        title: latestMeta.title,
        subtitle: FENCE_SUBTITLE_MAP[latestMeta.langFamily] || latestMeta.langFamily,
        filePath: null,
        language: latestMeta.lang,
        latestVersion: totalVersionCount,
        versionCount: finalVersions.length,
        versionsTruncated,
        updatedAt,
        versions: finalVersions,
        _tailSegStart: finalVersions.length,
        _staticReconstructableFrom: -1,
      });
    }
  }

  // 不可变 ReadonlySet<string>：绝不在构建后写回污染静态缓存
  const immutableForbidden = Object.freeze({
    has: (id) => forbiddenSet.has(id),
    get size() { return forbiddenSet.size; },
    [Symbol.iterator]: () => forbiddenSet.values(),
  });

  return {
    sessionId,
    projectHash,
    scanTruncated,
    artifactsById,
    forbiddenArtifactIds: immutableForbidden,
  };
}

// ── 获取或构建会话索引（缓存命中 + 单飞合并 + 淘汰重算）─────────────────────────────

function validateSessionParams(sessionId, projectHash) {
  if (typeof sessionId !== 'string' || !isSessionIdShape(sessionId)) {
    throw new ArtifactServiceError(400, 'ARTIFACT_INVALID_PARAM', 'sessionId 格式无效');
  }
  if (typeof projectHash !== 'string' || !PROJECT_HASH_RE.test(projectHash)) {
    throw new ArtifactServiceError(400, 'ARTIFACT_INVALID_PARAM', 'projectHash 格式无效');
  }
}

function createAbortError() {
  return Object.assign(new Error('artifact operation aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

function awaitInflightBuild(inflightKey, record, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  record.waiters += 1;
  let settled = false;
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      record.waiters -= 1;
      // 仅当全部等待者均已取消时才中止共享构建，绝不因单个请求断开连带打断同行并发请求
      if (record.waiters <= 0 && !record.done) {
        if (inflightBuilds.get(inflightKey) === record) inflightBuilds.delete(inflightKey);
        record.sharedAc.abort();
      }
      rejectPromise(createAbortError());
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    record.promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.('abort', onAbort);
        record.waiters -= 1;
        resolvePromise(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.('abort', onAbort);
        record.waiters -= 1;
        rejectPromise(err);
      },
    );
  });
}

async function resolveSessionIndex({
  sessionId,
  projectHash,
  needPayload = false,
  signal,
  home,
  projectsDir,
  configDir,
  sdkRead,
}) {
  validateSessionParams(sessionId, projectHash);
  if (signal?.aborted) throw createAbortError();
  const effHome = typeof home === 'string' && home ? home : homedir();
  const effConfigDir = resolveEffConfigDir(effHome, configDir, home);
  await ensureHomeRealCached(effHome, effConfigDir);
  const effProjectsDir = typeof projectsDir === 'string' && projectsDir ? projectsDir : join(effConfigDir, 'projects');
  const mainFilePath = join(effProjectsDir, projectHash, `${sessionId}.jsonl`);
  const subDir = join(effProjectsDir, projectHash, sessionId, 'subagents');

  const { sig } = await computeSessionSig(mainFilePath, subDir, sessionId);
  if (signal?.aborted) throw createAbortError();
  const sessionKey = mainFilePath;

  const hit = sessionCache.get(sessionKey);
  if (hit && hit.sig === sig && (!needPayload || !hit.payloadEvicted)) {
    // 刷新 LRU 位置
    sessionCache.delete(sessionKey);
    sessionCache.set(sessionKey, hit);
    return { index: hit.index, sessionKey, effHome, effProjectsDir, effConfigDir };
  }

  const inflightKey = `${sessionKey}\0${sig}\0${needPayload ? 'full' : 'meta'}`;
  let record = inflightBuilds.get(inflightKey);
  if (!record || record.sharedAc.signal.aborted) {
    const sharedAc = new AbortController();
    record = { sharedAc, waiters: 0, done: false, promise: null };
    const promise = (async () => {
      const built = await buildSessionIndex({
        sessionId,
        projectHash,
        mainFilePath,
        subDir,
        home: effHome,
        projectsDir: effProjectsDir,
        configDir: effConfigDir,
        signal: sharedAc.signal,
        sdkRead,
      });
      // 若本次请求需要正文且单会话自身超过 16 MiB，保留一份局部引用返回给当前请求，
      // 同时以 forcePayloadEvicted: true 仅缓存剥离后的轻量元数据副本，确保后续详情/diff 按需重算完整正文
      const rawBytes = calcSessionPayloadBytes(built.artifactsById);
      if (needPayload && rawBytes > MAX_SESSION_CACHE_BYTES) {
        const metaCopy = new Map();
        for (const [k, a] of built.artifactsById) {
          metaCopy.set(k, {
            ...a,
            versions: a.versions.map((v) => ({ ...v, content: null, diffFromPrev: null, _rawEdit: null })),
          });
        }
        putSessionCache(sessionKey, sig, { ...built, artifactsById: metaCopy }, { forcePayloadEvicted: true });
        return built;
      }
      putSessionCache(sessionKey, sig, built);
      return built;
    })().finally(() => {
      record.done = true;
      if (inflightBuilds.get(inflightKey) === record) inflightBuilds.delete(inflightKey);
    });
    // 防止全部等待者提前取消后共享构建 reject 产生未捕获拒绝
    promise.catch(() => {});
    record.promise = promise;
    inflightBuilds.set(inflightKey, record);
  }

  const index = await awaitInflightBuild(inflightKey, record, signal);
  return { index, sessionKey, effHome, effProjectsDir, effConfigDir };
}

// ── 层 2 盘面按需无歧义逆推 + 正向逐字节严格校验 ──────────────────────────────────

async function resolveTier2ForArtifact(artifact, { sessionKey, home, projectsDir, configDir }) {
  if (artifact.sourceType !== 'file') return new Map();
  const effHome = typeof home === 'string' && home ? home : homedir();
  const effConfigDir = resolveEffConfigDir(effHome, configDir, home);
  await ensureHomeRealCached(effHome, effConfigDir);
  const revFrom = artifact._staticReconstructableFrom;
  const versions = artifact.versions;
  if (revFrom < 0 || revFrom >= versions.length) return new Map();

  const { path: cleanPath, isUnsafeNetworkOrDevice } = stripLocalWinLongPrefix(artifact.filePath);
  if (isUnsafeNetworkOrDevice || isProtectedArtifactPath(artifact.filePath, cleanPath, { home: effHome })) {
    throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该产物路径受安全策略保护，禁止访问');
  }
  if (!isNativeOsAbsolute(cleanPath)) return new Map();

  let targetReal = null;
  if (artifact._isPlanFile === true) {
    const anchor = await verifyClaudePlanAnchor(artifact.filePath, cleanPath, {
      home: effHome,
      projectsDir,
      configDir: effConfigDir,
    });
    if (anchor.forbiddenNow) {
      throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该计划文件路径受安全策略保护，禁止访问');
    }
    if (!anchor.existsOnDisk || !anchor.realPath) return new Map();
    targetReal = anchor.realPath;
  } else {
    const headCwd = artifact._workspaceCwd || null;
    const headCwdReal = await resolveCwdRealCached(headCwd, null);
    // 安全读盘门禁（checkWorkspacePath + !isProtectedArtifactPath + 非计划高危根反穿透）
    const gate = await checkWorkspacePath(cleanPath, {
      mustExist: true,
      requireCanonical: true,
      allowUploadDir: false,
      home: effHome,
      projectsDir,
    });
    if (!gate.ok) {
      if (gate.status === 403 || gate.status === 504) {
        throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该产物路径越界或受安全策略保护，禁止访问');
      }
      return new Map();
    }
    if (isProtectedArtifactPath(artifact.filePath, gate.real, { home: effHome })
      || isForbiddenRealTargetForNonPlan(cleanPath, gate.real, {
        home: effHome,
        configDir: effConfigDir,
        headCwd,
        headCwdReal,
      })) {
      throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该产物路径受安全策略保护，禁止访问');
    }
    targetReal = gate.real;
  }

  let st;
  try {
    st = await lstat(targetReal);
  } catch (err) {
    if (err?.code === 'ELOOP' || err?.code === 'EACCES' || err?.code === 'EPERM') {
      throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该产物路径受安全策略保护，禁止访问');
    }
    return new Map();
  }
  if (st.isSymbolicLink()) {
    throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '检测到符号链接目标，已拒绝读取');
  }
  if (!st.isFile()) return new Map();
  const diskSig = `${st.mtimeMs}:${st.size}`;
  const tier2Key = `${sessionKey}\0${artifact.id}\0${diskSig}`;

  const cached = tier2Cache.get(tier2Key);
  if (cached) {
    tier2Cache.delete(tier2Key);
    tier2Cache.set(tier2Key, cached);
    return cached.byVersion;
  }

  // r306: 单句柄 O_NOFOLLOW + fstat().isFile() + 1 MiB 限量读盘防 TOCTOU
  const buf = await readArtifactFileNoFollowCapped(targetReal, MAX_ARTIFACT_READ_BYTES);
  if (!buf) return new Map();
  if (buf.subarray(0, Math.min(buf.length, BINARY_SNIFF_BYTES)).includes(0)) {
    return new Map();
  }
  const diskText = buf.toString('utf-8');

  // 从末版 N-1 向 revFrom 倒推（绝不越过 _tailSegStart 污染前面任何 full 版本）
  const N = versions.length;
  let cur = diskText;
  const reversedSteps = new Map(); // idx → { before, after }
  let earliestIdx = N;

  for (let i = N - 1; i >= revFrom; i--) {
    const v = versions[i];
    if (v.snapshotQuality === 'full' || isIrreversibleRawEdit(v._rawEdit)) break;
    const rev = tryApplyOpReverse(cur, v._rawEdit);
    if (!rev.ok) break;
    reversedSteps.set(i, { before: rev.content, after: cur });
    cur = rev.content;
    earliestIdx = i;
  }

  // 若末版 N-1 自身失配或不可逆 → 整段降级 patch-only（严禁把未验盘面直接当末版）
  if (reversedSteps.size === 0 || earliestIdx >= N) {
    const empty = new Map();
    putTier2Cache(tier2Key, empty);
    return empty;
  }

  // 正向完整重放 [earliestIdx .. N-1] 并与当前盘面执行逐字节严格相等校验
  let verifyCur = reversedSteps.get(earliestIdx).before;
  const verifiedMap = new Map(); // versionNumber → { content, diffFromPrev, additions, deletions }
  for (let i = earliestIdx; i < N; i++) {
    const v = versions[i];
    const op = v._rawEdit.kind === 'multiedit'
      ? { kind: 'multiedit', edits: v._rawEdit.edits }
      : { kind: 'edit', oldString: v._rawEdit.oldString, newString: v._rawEdit.newString, replaceAll: false };
    const fwd = tryApplyOpForward(verifyCur, op);
    if (!fwd.ok) {
      const empty = new Map();
      putTier2Cache(tier2Key, empty);
      return empty;
    }
    const diffMeta = unifiedDiffWithMeta(artifact.filePath, verifyCur, fwd.content);
    verifiedMap.set(v.version, {
      content: fwd.content,
      diffFromPrev: diffMeta.diff,
      additions: diffMeta.additions,
      deletions: diffMeta.deletions,
    });
    verifyCur = fwd.content;
  }

  if (verifyCur !== diskText) {
    const empty = new Map();
    putTier2Cache(tier2Key, empty);
    return empty;
  }

  putTier2Cache(tier2Key, verifiedMap);
  return verifiedMap;
}

// ── 对外三大服务方法 ──────────────────────────────────────────────────────────────

function sortArtifactsDesc(list) {
  return list.sort((a, b) => {
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : -1;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : -1;
    const na = Number.isFinite(ta) ? ta : -1;
    const nb = Number.isFinite(tb) ? tb : -1;
    if (nb !== na) return nb - na;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * 1.1 获取会话 Artifacts 聚合列表
 */
export async function listSessionArtifacts({
  sessionId,
  projectHash,
  signal,
  home,
  projectsDir,
  configDir,
  sdkRead,
}) {
  const { index, effHome, effProjectsDir, effConfigDir } = await resolveSessionIndex({
    sessionId,
    projectHash,
    needPayload: false,
    signal,
    home,
    projectsDir,
    configDir,
    sdkRead,
  });

  const allArtifacts = [...index.artifactsById.values()];
  const fileArtifacts = allArtifacts.filter((a) => a.sourceType === 'file' && typeof a.filePath === 'string' && a.filePath.length > 0);

  // 对本轮去重 workspaceCwd 单次异步限时解析复用 headCwdReal
  const cwdRealCache = new Map();
  // 8 并发实时 lstat 与动态符号链复核（动态受限仅在当次响应隐藏，绝不污染静态缓存）
  // 并行一次性读取审阅状态、评论计数与归档媒体清单（零 N+1 读盘）
  const [probeResults, metaBatch] = await Promise.all([
    mapLimit(
      fileArtifacts,
      LIST_LSTAT_CONCURRENCY,
      async (a) => {
        const headCwdReal = await resolveCwdRealCached(a._workspaceCwd, cwdRealCache);
        return probeDiskFileStatus(a.filePath, {
          home: effHome,
          projectsDir: effProjectsDir,
          configDir: effConfigDir,
          isPlanFile: a._isPlanFile === true,
          headCwd: a._workspaceCwd || null,
          headCwdReal,
        });
      },
    ),
    readSessionArtifactMetadataBatch(projectHash, sessionId, { home: effHome }),
  ]);
  const probeById = new Map();
  fileArtifacts.forEach((a, i) => {
    probeById.set(a.id, probeResults[i]);
  });

  const { reviewMap, commentCounts, storedMedia } = metaBatch;
  const items = [];
  const seenIds = new Set();

  for (const a of allArtifacts) {
    let existsOnDisk = false;
    if (a.sourceType === 'file' && typeof a.filePath === 'string' && a.filePath.length > 0) {
      const p = probeById.get(a.id);
      if (p?.forbiddenNow) continue; // 当次响应隐藏
      existsOnDisk = p?.existsOnDisk === true;
    }

    const revFrom = a._staticReconstructableFrom;
    const dtoVersions = a.versions.map((v, idx) => {
      let quality = v.snapshotQuality;
      if (quality !== 'full') {
        quality = (a.sourceType === 'file' && existsOnDisk && revFrom >= 0 && idx >= revFrom)
          ? 'reconstructable'
          : 'patch-only';
      }
      const isFull = quality === 'full';
      return {
        version: v.version,
        turnIndex: v.turnIndex,
        turnUuid: v.turnUuid,
        turnPrompt: v.turnPrompt,
        timestamp: v.timestamp,
        op: v.op,
        snapshotQuality: quality,
        contentHash: isFull ? v.contentHash : null,
        byteLength: isFull ? v.byteLength : null,
        additions: v.additions,
        deletions: v.deletions,
        hasDiff: v.hasDiff,
        oversized: isFull ? v.oversized : false,
        subagent: v.subagent,
        approved: v.approved,
      };
    });

    const fallbackKind = a.category === 'preview' ? 'interactive_preview' : 'plan_doc';
    const fallbackSubtype = a.category === 'preview'
      ? interactiveSubtypeOf(a.renderKind)
      : (a.category === 'plan' ? 'plan' : 'document');

    seenIds.add(a.id);
    items.push({
      id: a.id,
      sourceType: a.sourceType,
      category: a.category,
      artifactKind: a.artifactKind || fallbackKind,
      artifactSubtype: a.artifactSubtype || fallbackSubtype,
      reviewState: reviewMap.get(a.id)?.reviewState || 'draft',
      pendingCommentCount: commentCounts.get(a.id) || 0,
      renderKind: a.renderKind,
      title: a.title,
      subtitle: a.subtitle,
      filePath: a.filePath,
      language: a.language,
      ...(a.mediaUrl ? { mediaUrl: a.mediaUrl } : {}),
      ...(a.mimeType ? { mimeType: a.mimeType } : {}),
      ...(typeof a.changedFileCount === 'number' ? { changedFileCount: a.changedFileCount } : {}),
      ...(Array.isArray(a.todos) ? { todos: a.todos } : {}),
      latestVersion: a.latestVersion,
      versionCount: a.versionCount,
      versionsTruncated: a.versionsTruncated,
      updatedAt: a.updatedAt,
      existsOnDisk,
      versions: dtoVersions,
    });
  }

  // 合并 POST .../media 归档媒体条目（filePath 恒为 null，绝不泄露本机真实路径）
  for (const m of storedMedia) {
    if (seenIds.has(m.artifactId)) continue;
    seenIds.add(m.artifactId);
    items.push({
      id: m.artifactId,
      sourceType: 'file',
      category: 'preview',
      artifactKind: 'media',
      artifactSubtype: m.subtype,
      reviewState: reviewMap.get(m.artifactId)?.reviewState || 'draft',
      pendingCommentCount: commentCounts.get(m.artifactId) || 0,
      renderKind: m.subtype,
      title: m.fileName,
      subtitle: m.subtype === 'video' ? '视频' : '图片',
      filePath: null,
      language: m.fileName.slice(m.fileName.lastIndexOf('.') + 1),
      mediaUrl: m.mediaUrl,
      mimeType: m.mimeType,
      sizeBytes: m.sizeBytes,
      latestVersion: 1,
      versionCount: 1,
      versionsTruncated: false,
      updatedAt: m.updatedAt,
      existsOnDisk: true,
      versions: [
        {
          version: 1,
          turnIndex: 0,
          turnUuid: null,
          turnPrompt: '',
          timestamp: m.updatedAt,
          op: 'write',
          snapshotQuality: 'full',
          contentHash: null,
          byteLength: m.sizeBytes,
          additions: 0,
          deletions: 0,
          hasDiff: false,
          oversized: false,
          subagent: null,
          approved: null,
        },
      ],
    });
  }

  sortArtifactsDesc(items);

  let truncated = index.scanTruncated;
  if (items.length > MAX_ARTIFACTS_RETURN) truncated = true;
  const selected = items.slice(0, MAX_ARTIFACTS_RETURN);

  // 非阻塞惰性触发 30 天过期缓存清理（内部 10 分钟节流 + 游标分批）
  void runLazyExpiredMediaCleanup({
    home: effHome,
    projectsDir: effProjectsDir,
    currentSessionId: sessionId,
  }).catch(() => {});

  return {
    ok: true,
    sessionId,
    projectHash,
    totalCount: selected.length,
    truncated,
    artifacts: selected,
  };
}

/**
 * 1.2 获取单个 Artifact 指定版本详情
 */
export async function getSessionArtifactVersion({
  sessionId,
  projectHash,
  artifactId,
  version,
  signal,
  home,
  projectsDir,
  configDir,
  sdkRead,
}) {
  if (!isValidArtifactId(artifactId)) {
    throw new ArtifactServiceError(400, 'ARTIFACT_INVALID_PARAM', 'artifactId 格式无效');
  }
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ArtifactServiceError(400, 'ARTIFACT_INVALID_PARAM', '版本号必须为正整数');
  }

  const { index, sessionKey, effHome, effProjectsDir, effConfigDir } = await resolveSessionIndex({
    sessionId,
    projectHash,
    needPayload: true,
    signal,
    home,
    projectsDir,
    configDir,
    sdkRead,
  });

  // 优先检查静态受保护哈希集合 → 恒定 403 ARTIFACT_FORBIDDEN
  if (index.forbiddenArtifactIds.has(artifactId)) {
    throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该产物属于受保护路径，禁止访问');
  }

  let artifact = index.artifactsById.get(artifactId);
  if (!artifact && artifactId.startsWith('media:')) {
    const metaBatch = await readSessionArtifactMetadataBatch(projectHash, sessionId, { home: effHome });
    const hit = metaBatch.storedMedia.find((m) => m.artifactId === artifactId);
    if (hit) {
      if (version !== 1) {
        throw new ArtifactServiceError(404, 'ARTIFACT_NOT_FOUND', '未找到指定的产物版本');
      }
      return {
        ok: true,
        artifactId: hit.artifactId,
        sourceType: 'file',
        artifactKind: 'media',
        artifactSubtype: hit.subtype,
        renderKind: hit.subtype,
        title: hit.fileName,
        filePath: null,
        mediaUrl: hit.mediaUrl,
        mimeType: hit.mimeType,
        language: hit.fileName.slice(hit.fileName.lastIndexOf('.') + 1),
        version: 1,
        latestVersion: 1,
        turnIndex: 0,
        turnUuid: null,
        timestamp: hit.updatedAt,
        op: 'write',
        snapshotQuality: 'full',
        content: null,
        truncated: false,
        oversized: false,
        byteLength: hit.sizeBytes,
        diffFromPrev: '',
        additions: 0,
        deletions: 0,
        existsOnDisk: true,
        approved: null,
      };
    }
  }
  if (!artifact) {
    throw new ArtifactServiceError(404, 'ARTIFACT_NOT_FOUND', '未找到指定的产物');
  }
  if (artifact._noVersions === true) {
    throw new ArtifactServiceError(404, 'ARTIFACT_NOT_FOUND', '该产物分类不支持版本详情查询');
  }
  if (artifact._singleVersionOnly === true && version !== 1) {
    throw new ArtifactServiceError(404, 'ARTIFACT_NOT_FOUND', '未找到指定的产物版本');
  }

  // 对落盘文件实时 lstat + 动态符号链复核（绝不改写静态缓存）
  let existsOnDisk = false;
  if (artifact.sourceType === 'file' && typeof artifact.filePath === 'string' && artifact.filePath.length > 0) {
    const headCwdReal = await resolveCwdRealCached(artifact._workspaceCwd, null);
    const probe = await probeDiskFileStatus(artifact.filePath, {
      home: effHome,
      projectsDir: effProjectsDir,
      configDir: effConfigDir,
      isPlanFile: artifact._isPlanFile === true,
      headCwd: artifact._workspaceCwd || null,
      headCwdReal,
    });
    if (probe.forbiddenNow) {
      throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该产物当前指向受保护或越界路径，禁止访问');
    }
    existsOnDisk = probe.existsOnDisk;
  }

  const targetVer = artifact.versions.find((v) => v.version === version);
  if (!targetVer) {
    throw new ArtifactServiceError(404, 'ARTIFACT_NOT_FOUND', '未找到指定的产物版本');
  }

  let snapshotQuality = targetVer.snapshotQuality;
  let rawContent = targetVer.content;
  let diffFromPrev = targetVer.diffFromPrev;
  let additions = targetVer.additions;
  let deletions = targetVer.deletions;

  if (snapshotQuality !== 'full') {
    if (artifact.sourceType === 'file' && existsOnDisk && artifact._staticReconstructableFrom >= 0) {
      const tier2Map = await resolveTier2ForArtifact(artifact, {
        sessionKey,
        home: effHome,
        projectsDir: effProjectsDir,
        configDir: effConfigDir,
      });
      const rec = tier2Map.get(version);
      if (rec) {
        snapshotQuality = 'reconstructed';
        rawContent = rec.content;
        diffFromPrev = rec.diffFromPrev;
        additions = rec.additions;
        deletions = rec.deletions;
      } else {
        snapshotQuality = 'patch-only';
        rawContent = null;
      }
    } else {
      snapshotQuality = 'patch-only';
      rawContent = null;
    }
  }

  let content = null;
  let truncated = false;
  let oversized = false;
  let byteLength = null;

  if (rawContent !== null && rawContent !== undefined) {
    const capped = truncateUtf8Safe(rawContent, MAX_DETAIL_CONTENT_BYTES);
    content = capped.text;
    truncated = capped.truncated;
    oversized = capped.oversized;
    byteLength = capped.byteLength;
  }

  return {
    ok: true,
    artifactId: artifact.id,
    sourceType: artifact.sourceType,
    artifactKind: artifact.artifactKind || (artifact.category === 'preview' ? 'interactive_preview' : 'plan_doc'),
    artifactSubtype: artifact.artifactSubtype || (artifact.category === 'preview' ? interactiveSubtypeOf(artifact.renderKind) : (artifact.category === 'plan' ? 'plan' : 'document')),
    renderKind: artifact.renderKind,
    title: artifact.title,
    filePath: artifact.filePath,
    ...(artifact.mediaUrl ? { mediaUrl: artifact.mediaUrl } : {}),
    ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}),
    language: artifact.language,
    version: targetVer.version,
    latestVersion: artifact.latestVersion,
    turnIndex: targetVer.turnIndex,
    turnUuid: targetVer.turnUuid,
    timestamp: targetVer.timestamp,
    op: targetVer.op,
    snapshotQuality,
    content,
    truncated,
    oversized,
    byteLength,
    diffFromPrev: diffFromPrev ?? '',
    additions,
    deletions,
    existsOnDisk,
    approved: targetVer.approved,
  };
}

/**
 * 1.3 获取同一 Artifact 任意两版本之间的差异对比
 */
export async function getSessionArtifactDiff({
  sessionId,
  projectHash,
  artifactId,
  fromVersion,
  toVersion,
  signal,
  home,
  projectsDir,
  configDir,
  sdkRead,
}) {
  if (!isValidArtifactId(artifactId)) {
    throw new ArtifactServiceError(400, 'ARTIFACT_INVALID_PARAM', 'artifactId 格式无效');
  }
  if (!Number.isSafeInteger(fromVersion) || fromVersion < 1 || !Number.isSafeInteger(toVersion) || toVersion < 1) {
    throw new ArtifactServiceError(400, 'ARTIFACT_INVALID_PARAM', '版本号必须为正整数');
  }

  const { index, sessionKey, effHome, effProjectsDir, effConfigDir } = await resolveSessionIndex({
    sessionId,
    projectHash,
    needPayload: true,
    signal,
    home,
    projectsDir,
    configDir,
    sdkRead,
  });

  // 优先检查静态受保护哈希集合 → 恒定 403 ARTIFACT_FORBIDDEN
  if (index.forbiddenArtifactIds.has(artifactId)) {
    throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该产物属于受保护路径，禁止访问');
  }

  const artifact = index.artifactsById.get(artifactId);
  if (!artifact || artifact._noDiff === true || artifact._noVersions === true) {
    throw new ArtifactServiceError(404, 'ARTIFACT_NOT_FOUND', '未找到可对比的产物差异');
  }

  let existsOnDisk = false;
  if (artifact.sourceType === 'file' && typeof artifact.filePath === 'string' && artifact.filePath.length > 0) {
    const headCwdReal = await resolveCwdRealCached(artifact._workspaceCwd, null);
    const probe = await probeDiskFileStatus(artifact.filePath, {
      home: effHome,
      projectsDir: effProjectsDir,
      configDir: effConfigDir,
      isPlanFile: artifact._isPlanFile === true,
      headCwd: artifact._workspaceCwd || null,
      headCwdReal,
    });
    if (probe.forbiddenNow) {
      throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该产物当前指向受保护或越界路径，禁止访问');
    }
    existsOnDisk = probe.existsOnDisk;
  }

  const verFrom = artifact.versions.find((v) => v.version === fromVersion);
  const verTo = artifact.versions.find((v) => v.version === toVersion);
  if (!verFrom || !verTo) {
    throw new ArtifactServiceError(404, 'ARTIFACT_NOT_FOUND', '未找到指定的产物版本');
  }

  if (fromVersion === toVersion) {
    return {
      ok: true,
      artifactId: artifact.id,
      fromVersion,
      toVersion,
      diff: '',
      additions: 0,
      deletions: 0,
      degraded: false,
    };
  }

  let fromContent = verFrom.snapshotQuality === 'full' ? verFrom.content : null;
  let toContent = verTo.snapshotQuality === 'full' ? verTo.content : null;

  // 若任一端缺失完整快照且磁盘存在可逆后缀，按需触发层 2 逆推
  if ((fromContent === null || toContent === null) && artifact.sourceType === 'file' && existsOnDisk && artifact._staticReconstructableFrom >= 0) {
    const tier2Map = await resolveTier2ForArtifact(artifact, {
      sessionKey,
      home: effHome,
      projectsDir: effProjectsDir,
      configDir: effConfigDir,
    });
    if (fromContent === null && tier2Map.has(fromVersion)) {
      fromContent = tier2Map.get(fromVersion).content;
    }
    if (toContent === null && tier2Map.has(toVersion)) {
      toContent = tier2Map.get(toVersion).content;
    }
  }

  if (fromContent !== null && toContent !== null) {
    const label = artifact.filePath || artifact.title || 'artifact';
    const meta = unifiedDiffWithMeta(label, fromContent, toContent);
    return {
      ok: true,
      artifactId: artifact.id,
      fromVersion,
      toVersion,
      diff: meta.diff,
      additions: meta.additions,
      deletions: meta.deletions,
      degraded: meta.degraded,
    };
  }

  // 存在 patch-only：仅允许相邻正向单步（to === from + 1）复用该步编辑 diff
  if (toVersion === fromVersion + 1 && typeof verTo.diffFromPrev === 'string' && verTo.diffFromPrev.length > 0) {
    return {
      ok: true,
      artifactId: artifact.id,
      fromVersion,
      toVersion,
      diff: verTo.diffFromPrev,
      additions: verTo.additions,
      deletions: verTo.deletions,
      degraded: false,
    };
  }

  throw new ArtifactServiceError(
    422,
    'ARTIFACT_DIFF_UNAVAILABLE',
    '所选版本缺少完整快照，无法生成跨版本差异对比',
  );
}

/**
 * 1.4 校验目标 artifactId 是否存在于当前会话（含归档媒体），供 PUT .../review 前置校验。
 */
export async function assertSessionArtifactExists({
  sessionId,
  projectHash,
  artifactId,
  signal,
  home,
  projectsDir,
  configDir,
  sdkRead,
}) {
  if (!isKnownArtifactId(artifactId)) {
    throw new ArtifactServiceError(400, 'ARTIFACT_INVALID_PARAM', 'artifactId 格式无效');
  }
  const { index, effHome, effProjectsDir, effConfigDir } = await resolveSessionIndex({
    sessionId,
    projectHash,
    needPayload: false,
    signal,
    home,
    projectsDir,
    configDir,
    sdkRead,
  });
  if (index.forbiddenArtifactIds.has(artifactId)) {
    throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该产物属于受保护路径，禁止访问');
  }
  const artifact = index.artifactsById.get(artifactId);
  if (artifact) {
    if (artifact.sourceType === 'file' && typeof artifact.filePath === 'string' && artifact.filePath.length > 0) {
      const headCwdReal = await resolveCwdRealCached(artifact._workspaceCwd, null);
      const probe = await probeDiskFileStatus(artifact.filePath, {
        home: effHome,
        projectsDir: effProjectsDir,
        configDir: effConfigDir,
        isPlanFile: artifact._isPlanFile === true,
        headCwd: artifact._workspaceCwd || null,
        headCwdReal,
      });
      if (probe.forbiddenNow) {
        throw new ArtifactServiceError(403, 'ARTIFACT_FORBIDDEN', '该产物当前指向受保护或越界路径，禁止访问');
      }
    }
    return true;
  }
  if (artifactId.startsWith('media:')) {
    const metaBatch = await readSessionArtifactMetadataBatch(projectHash, sessionId, { home: effHome });
    if (metaBatch.storedMedia.some((m) => m.artifactId === artifactId)) {
      return true;
    }
  }
  throw new ArtifactServiceError(404, 'ARTIFACT_NOT_FOUND', '未找到指定的产物');
}
