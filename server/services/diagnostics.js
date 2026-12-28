// r321: 诊断服务（纯本地只读诊断 + 按需 claude doctor 健康与连通性检查）。
// 严格遵守：
// 1. 本地诊断绝不起子进程、绝不联网、绝不修改或删除任何用户文件、绝不回显除 CLAUDE_CONFIG_DIR 外的任何环境变量；
// 2. 所有文件/目录访问严格过符号链接根锚定 + O_NOFOLLOW 非阻塞限量读 + 路径与内容脱敏；
// 3. claude doctor 无 cwd 锁在 ownDir('doctor-runs') 私有空临时目录跑完即删；带 cwd 必过路径门禁、信任门禁与非法 CLAUDE_CONFIG_DIR 409 防护。
import fsp from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { checkWorkspacePath } from '../utils/safe-path.js';
import { isWorkspaceTrusted } from './workspace-trust.js';
import { resolveClaude, claudeExecSpec } from '../utils/claude-resolver.js';
import { cleanChildEnv } from '../utils/child-env.js';
import { ownDir } from '../utils/own-empty-dir.js';
import { taskkillExePath } from '../utils/win-cmd.js';
import { isPlainObject } from '../utils/permission-rule-validate.js';
import { getLocalToolchainDiagnostics } from '../utils/bundled-tools.js';

export const AGENT_SKILL_MAX_BYTES = 256 * 1024; // 256 KB
export const SETTINGS_SCAN_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
export const DOCTOR_MAX_BYTES = 256 * 1024; // 262,144 B
export const DOCTOR_DEFAULT_TIMEOUT_MS = 25_000;
export const DOCTOR_MIN_TIMEOUT_MS = 1_000;
export const DOCTOR_MAX_TIMEOUT_MS = 30_000;
export const DOCTOR_MAX_CONCURRENCY = 2;
export const SCAN_MAX_ITEMS = 500;
export const AGENTS_MAX_DEPTH = 3;
export const MAX_MATCHER_LENGTH = 512;

// Claude Code CLI 2.1.358 合法的 35 个 Hook 事件表
export const VALID_HOOK_EVENTS = Object.freeze(new Set([
  'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PostToolBatch',
  'Notification', 'UserPromptSubmit', 'UserPromptExpansion',
  'SessionStart', 'SessionEnd', 'Stop', 'StopFailure', 'Interrupt',
  'SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact',
  'PreModelSwitch', 'PostModelSwitch', 'PermissionRequest', 'PermissionDenied',
  'Setup', 'TeammateIdle', 'TaskCreated', 'TaskCompleted',
  'Elicitation', 'ElicitationResult', 'ConfigChange',
  'WorktreeCreate', 'WorktreeRemove', 'InstructionsLoaded',
  'CwdChanged', 'FileChanged', 'DirectoryAdded', 'MessageDisplay',
  'PreSkillShellCommand',
]));

const VALID_HOOK_TYPES = new Set(['command', 'prompt', 'agent', 'http', 'mcp_tool']);
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const BIDI_CHARS_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g;
const ALL_CTRL_RE = /[\x00-\x1f\x7f]/g;
const NON_NEWLINE_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

// ── 文本安全清洗与 UTF-8 截断 ─────────────────────────────────────────────

function sliceCodePointsSafe(str, maxLen) {
  if (!str || str.length <= maxLen) return str;
  let end = maxLen;
  if (end > 0 && /[\uD800-\uDBFF]/.test(str[end - 1])) end -= 1;
  return str.slice(0, end);
}

export function cleanText(input, maxLen = 256) {
  if (typeof input !== 'string') return '';
  const cleaned = input
    .replace(ANSI_ESCAPE_RE, '')
    .replace(BIDI_CHARS_RE, '')
    .replace(ALL_CTRL_RE, ' ');
  return sliceCodePointsSafe(cleaned, maxLen);
}

/** 按 UTF-8 字节上限在合法码点边界截断，绝不劈裂多字节字符或代理对。 */
export function truncateUtf8Bytes(str, maxBytes = DOCTOR_MAX_BYTES) {
  if (typeof str !== 'string') return { text: '', truncated: false };
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return { text: str, truncated: false };
  // 二分定位最大字符索引，再校正代理对边界
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let probe = mid;
    if (probe > 0 && /[\uD800-\uDBFF]/.test(str[probe - 1])) probe -= 1;
    if (Buffer.byteLength(str.slice(0, probe), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = lo;
  if (end > 0 && /[\uD800-\uDBFF]/.test(str[end - 1])) end -= 1;
  while (end > 0 && Buffer.byteLength(str.slice(0, end), 'utf8') > maxBytes) {
    end -= 1;
    if (end > 0 && /[\uD800-\uDBFF]/.test(str[end - 1])) end -= 1;
  }
  return { text: str.slice(0, end), truncated: true };
}

// ── 跨平台路径原语 ────────────────────────────────────────────────────────

export function stripWin32Prefix(p) {
  if (typeof p !== 'string') return '';
  if (/^\\\\\?\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`;
  if (/^\\\\\?\\/.test(p)) return p.slice(4);
  return p;
}

/**
 * 严格绝对路径判定（跨平台）：
 * - 非空、无首尾空白、不含任何 ASCII 控制字符（\x00-\x1f, \x7f）
 * - win32: 拒绝 \\?\ / \\.\ 设备命名空间与裸 /foo，仅允许盘符绝对路径（C:\... 或 C:/...，后续不含 ? * :）
 *          或标准 UNC（\\host\share，非 \\\，后续不含 ? * : /，host 非空无空白非 . / ..，share trim 非空非 . / ..）
 * - posix: 以 / 开头
 */
export function isStrictAbsolutePath(p, platform = process.platform) {
  if (typeof p !== 'string' || p.length === 0) return false;
  if (p !== p.trim()) return false;
  if (/[\x00-\x1f\x7f]/.test(p)) return false;

  if (platform === 'win32') {
    if (/^[\\/]{2}[.?][\\/]/.test(p)) return false;
    if (/^[A-Za-z]:[/\\]/.test(p)) {
      return !/[?*:]/.test(p.slice(2));
    }
    if (p.startsWith('\\\\') && !p.startsWith('\\\\\\')) {
      const uncRest = p.slice(2);
      if (/[?*:/]/.test(uncRest)) return false;
      const parts = uncRest.split('\\');
      if (parts.length < 2) return false;
      const [host, share] = parts;
      if (!host || /\s/.test(host) || host === '.' || host === '..') return false;
      const shareTrim = typeof share === 'string' ? share.trim() : '';
      if (!shareTrim || shareTrim === '.' || shareTrim === '..' || share !== shareTrim) return false;
      return true;
    }
    return false;
  }

  return p.startsWith('/');
}

export function isStrictlyInsideDir(baseDir, targetPath, { platform = process.platform } = {}) {
  if (typeof baseDir !== 'string' || typeof targetPath !== 'string' || !baseDir || !targetPath) return false;
  if (platform === 'win32') {
    const normBase = path.win32.resolve(stripWin32Prefix(baseDir).replace(/\//g, '\\')).toLowerCase();
    const normTarget = path.win32.resolve(stripWin32Prefix(targetPath).replace(/\//g, '\\')).toLowerCase();
    const rel = path.win32.relative(normBase, normTarget);
    return rel !== '' && rel !== '.' && rel !== '..' && !rel.startsWith('..\\') && !path.win32.isAbsolute(rel);
  }
  const normBase = path.posix.resolve(baseDir);
  const normTarget = path.posix.resolve(targetPath);
  const rel = path.posix.relative(normBase, normTarget);
  return rel !== '' && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel);
}

export function maskHomePath(absPath, home = homedir(), platform = process.platform) {
  if (typeof absPath !== 'string' || !absPath) return '';
  if (typeof home !== 'string' || !home) return cleanText(absPath, 1024);

  if (platform === 'win32') {
    const cleanP = stripWin32Prefix(absPath).replace(/\//g, '\\');
    const cleanH = stripWin32Prefix(home).replace(/\//g, '\\');
    const rootP = path.win32.parse(cleanP).root;
    const rootH = path.win32.parse(cleanH).root;
    const normP = cleanP.length > rootP.length ? cleanP.replace(/\\+$/, '') : cleanP;
    const normH = cleanH.length > rootH.length ? cleanH.replace(/\\+$/, '') : cleanH;
    const lowP = normP.toLowerCase();
    const lowH = normH.toLowerCase();
    if (lowP === lowH) return '~';
    const prefix = lowH.endsWith('\\') ? lowH : `${lowH}\\`;
    if (lowP.startsWith(prefix)) {
      const suffix = normP.slice(normH.length);
      const out = suffix.startsWith('\\') ? `~${suffix}` : `~\\${suffix}`;
      return cleanText(out, 1024);
    }
    return cleanText(normP, 1024);
  }

  const normP = absPath.length > 1 ? absPath.replace(/\/+$/, '') : absPath;
  const normH = home.length > 1 ? home.replace(/\/+$/, '') : home;
  if (normP === normH) return '~';
  const prefix = normH.endsWith('/') ? normH : `${normH}/`;
  if (normP.startsWith(prefix)) {
    const suffix = normP.slice(normH.length);
    const out = suffix.startsWith('/') ? `~${suffix}` : `~/${suffix}`;
    return cleanText(out, 1024);
  }
  return cleanText(normP, 1024);
}

export function findEnvKeyEntries(obj, keyName, platform = process.platform) {
  if (!obj || typeof obj !== 'object') return [];
  if (platform !== 'win32') {
    return Object.hasOwn(obj, keyName) ? [[keyName, obj[keyName]]] : [];
  }
  const target = String(keyName).toUpperCase();
  const out = [];
  for (const k of Object.keys(obj)) {
    if (k.toUpperCase() === target) out.push([k, obj[k]]);
  }
  return out;
}

export function resolveEffectiveConfigDir(env = process.env, home = homedir(), platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const entries = findEnvKeyEntries(env, 'CLAUDE_CONFIG_DIR', platform);
  const nonEmpty = entries.filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (nonEmpty.length > 0 && nonEmpty.every(([, v]) => isStrictAbsolutePath(v, platform))) {
    const exact = nonEmpty.find(([k]) => k === 'CLAUDE_CONFIG_DIR');
    return exact ? exact[1] : nonEmpty[0][1];
  }
  return pathApi.join(home, '.claude');
}

function normalizeDirKey(p, platform = process.platform) {
  if (platform === 'win32') {
    const cleaned = path.win32.resolve(stripWin32Prefix(p).replace(/\//g, '\\'));
    const root = path.win32.parse(cleaned).root;
    return (cleaned.length > root.length ? cleaned.replace(/\\+$/, '') : cleaned).toLowerCase();
  }
  const cleaned = path.posix.resolve(p);
  return cleaned.length > 1 ? cleaned.replace(/\/+$/, '') : cleaned;
}

// ── 防 TOCTOU 非阻塞限量只读打开 ──────────────────────────────────────────

async function readRegularFileSafe(entryPath, realAnchor, maxBytes, { platform = process.platform } = {}) {
  let lst;
  try {
    lst = await fsp.lstat(entryPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { missing: true };
    return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '无法读取文件状态或权限不足' } };
  }

  let openPath = entryPath;
  if (lst.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = await fsp.realpath(entryPath);
    } catch {
      return { error: { reasonCode: 'BROKEN_SYMLINK', severity: 'error', reason: '符号链接目标不存在或存在循环引用' } };
    }
    if (!isStrictlyInsideDir(realAnchor, realTarget, { platform })) {
      return { error: { reasonCode: 'SYMLINK_OUTSIDE_ROOT', severity: 'error', reason: '符号链接指向所属配置目录之外，出于安全策略已跳过' } };
    }
    let targetStat;
    try {
      targetStat = await fsp.lstat(realTarget);
    } catch {
      return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '符号链接目标无法访问' } };
    }
    if (!targetStat.isFile()) {
      return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '符号链接目标不是普通文件' } };
    }
    openPath = realTarget;
  } else if (!lst.isFile()) {
    return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '目标不是普通文件（可能是目录、管道或设备文件）' } };
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  let fh = null;
  try {
    fh = await fsp.open(openPath, openFlags);
    const fst = await fh.stat();
    if (!fst.isFile()) {
      return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '目标不是普通文件' } };
    }
    if (fst.size > maxBytes) {
      return { error: { reasonCode: 'FILE_TOO_LARGE', severity: 'error', reason: `文件体积超过 ${Math.round(maxBytes / 1024)} KB 上限` } };
    }
    const bufCap = Math.min(Math.max(fst.size + 1, 4096), maxBytes + 1);
    const buf = Buffer.allocUnsafe(bufCap);
    let total = 0;
    while (total < bufCap) {
      const toRead = Math.min(65536, bufCap - total);
      const { bytesRead } = await fh.read(buf, total, toRead, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) {
      return { error: { reasonCode: 'FILE_TOO_LARGE', severity: 'error', reason: `文件体积超过 ${Math.round(maxBytes / 1024)} KB 上限` } };
    }
    const slice = buf.subarray(0, total);
    if (slice.includes(0x00)) {
      return { error: { reasonCode: 'INVALID_ENCODING', severity: 'error', reason: '文件包含 NUL 字节，疑似二进制或损坏文件' } };
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(slice);
    } catch {
      return { error: { reasonCode: 'INVALID_ENCODING', severity: 'error', reason: '文件不是合法的 UTF-8 编码' } };
    }
    return { ok: true, text };
  } catch (err) {
    if (err?.code === 'ENOENT') return { missing: true };
    if (err?.code === 'ELOOP') {
      return { error: { reasonCode: 'SYMLINK_OUTSIDE_ROOT', severity: 'error', reason: '打开文件时检测到符号链接变更，出于安全策略已跳过' } };
    }
    return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '文件不可读或权限不足' } };
  } finally {
    if (fh) { try { await fh.close(); } catch {} }
  }
}

// ── 1.2 CLAUDE_CONFIG_DIR 检测 ───────────────────────────────────────────

function configDirFixHint(source, platform) {
  if (source === 'settings_env') {
    return '请打开 ~/.claude/settings.json（或 settings.local.json），将 env.CLAUDE_CONFIG_DIR 改为展开后的绝对路径或删除该项。';
  }
  if (platform === 'win32') {
    return '请在系统环境变量或启动脚本中将 CLAUDE_CONFIG_DIR 设为完整盘符绝对路径（如 C:\\Users\\你的用户名\\.claude），不要使用 ~ 或相对路径。';
  }
  return '请在 shell 启动脚本（如 ~/.zshrc 或 ~/.bashrc）中将 CLAUDE_CONFIG_DIR 设为展开后的绝对路径（如 "$HOME/.claude"），不要在引号内写字面 ~。';
}

function sanitizeSuggestedPath(p, platform) {
  if (typeof p !== 'string' || !p) return null;
  const cleaned = p
    .replace(ANSI_ESCAPE_RE, '')
    .replace(BIDI_CHARS_RE, '')
    .replace(ALL_CTRL_RE, '');
  if (cleaned.length > 1024) return null;
  return isStrictAbsolutePath(cleaned, platform) ? cleaned : null;
}

function classifyConfigDirValue(val, source, { home, platform }) {
  if (val === undefined || val === null || val === '') return null;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const fixHint = configDirFixHint(source, platform);

  if (typeof val !== 'string') {
    let rawStr;
    try {
      rawStr = typeof val === 'object' ? JSON.stringify(val) : String(val);
    } catch {
      rawStr = '[object]';
    }
    return {
      source,
      code: 'INVALID_CONFIG_DIR_TYPE',
      severity: 'error',
      rawValue: cleanText(rawStr, 256),
      suggestedPath: null,
      message: 'CLAUDE_CONFIG_DIR 配置值不是字符串类型，会导致 CLI 无法识别配置目录',
      fixHint,
    };
  }

  const rawValue = cleanText(val, 256);
  const trimmed = val.trim();

  if (trimmed === '') {
    return {
      source,
      code: 'WHITESPACE_CONFIG_DIR',
      severity: 'warning',
      rawValue,
      suggestedPath: null,
      message: 'CLAUDE_CONFIG_DIR 仅包含空白字符，已自动回落默认配置目录',
      fixHint,
    };
  }

  if (trimmed === '~' || /^~[/\\]/.test(trimmed)) {
    const rest = trimmed === '~' ? '' : trimmed.slice(2);
    const expanded = rest ? pathApi.join(home, rest) : home;
    const suggestedPath = sanitizeSuggestedPath(expanded, platform);
    return {
      source,
      code: 'UNEXPANDED_TILDE',
      severity: 'error',
      rawValue,
      suggestedPath,
      message: 'CLAUDE_CONFIG_DIR 包含未展开的 ~，CLI 不会自动展开，容易在工作区误建字面「~」目录',
      fixHint,
    };
  }

  if (/^~[^/\\]+/.test(trimmed)) {
    return {
      source,
      code: 'UNEXPANDED_TILDE_USER',
      severity: 'error',
      rawValue,
      suggestedPath: null,
      message: 'CLAUDE_CONFIG_DIR 包含未展开的 ~user 写法，CLI 不会自动展开',
      fixHint,
    };
  }

  if (val !== trimmed) {
    const suggestedPath = sanitizeSuggestedPath(trimmed, platform);
    return {
      source,
      code: 'WHITESPACE_CONFIG_DIR',
      severity: 'error',
      rawValue,
      suggestedPath,
      message: 'CLAUDE_CONFIG_DIR 包含首尾空白字符，可能导致 CLI 读取错误目录',
      fixHint,
    };
  }

  if (!isStrictAbsolutePath(val, platform)) {
    return {
      source,
      code: 'RELATIVE_CONFIG_DIR',
      severity: 'warning',
      rawValue,
      suggestedPath: null,
      message: 'CLAUDE_CONFIG_DIR 不是合法的绝对路径，可能随工作目录漂移或不可访问',
      fixHint,
    };
  }

  return null;
}

export async function inspectClaudeConfigDir({
  env = process.env,
  home = homedir(),
  platform = process.platform,
} = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const issues = [];
  const procEntries = findEnvKeyEntries(env, 'CLAUDE_CONFIG_DIR', platform);
  for (const [, rawVal] of procEntries) {
    const procIssue = classifyConfigDirValue(rawVal, 'process_env', { home, platform });
    if (procIssue) issues.push(procIssue);
  }

  const nonEmptyProc = procEntries.filter(([, v]) => v !== undefined && v !== null && v !== '');
  const hasNonEmptyProcessVal = nonEmptyProc.length > 0;
  const processDirValid = hasNonEmptyProcessVal
    && nonEmptyProc.every(([, v]) => typeof v === 'string' && isStrictAbsolutePath(v, platform));
  const usingFallbackDefault = hasNonEmptyProcessVal && !processDirValid;

  const effectiveAbsDir = resolveEffectiveConfigDir(env, home, platform);
  const defaultDir = pathApi.join(home, '.claude');

  const candidateDirs = [defaultDir];
  if (processDirValid && normalizeDirKey(effectiveAbsDir, platform) !== normalizeDirKey(defaultDir, platform)) {
    candidateDirs.push(effectiveAbsDir);
  }

  const seenDirs = new Set();
  for (const dir of candidateDirs) {
    let realAnchor;
    try {
      realAnchor = await fsp.realpath(dir);
    } catch {
      continue;
    }
    const key = normalizeDirKey(realAnchor, platform);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);

    for (const fileName of ['settings.json', 'settings.local.json']) {
      const fullPath = pathApi.join(realAnchor, fileName);
      const readRes = await readRegularFileSafe(fullPath, realAnchor, SETTINGS_SCAN_MAX_BYTES, { platform });
      if (!readRes.ok) continue;
      let parsed;
      try {
        parsed = JSON.parse(readRes.text.replace(/^\uFEFF/, ''));
      } catch {
        continue;
      }
      if (!isPlainObject(parsed) || !isPlainObject(parsed.env)) continue;
      const settingsEntries = findEnvKeyEntries(parsed.env, 'CLAUDE_CONFIG_DIR', platform);
      for (const [, sVal] of settingsEntries) {
        const settingsIssue = classifyConfigDirValue(sVal, 'settings_env', { home, platform });
        if (settingsIssue) issues.push(settingsIssue);
      }
    }
  }

  let status = 'ok';
  if (issues.some((i) => i.severity === 'error')) status = 'error';
  else if (issues.length > 0) status = 'warning';

  return {
    status,
    effectiveDir: maskHomePath(effectiveAbsDir, home, platform),
    effectiveAbsDir,
    usingFallbackDefault,
    issues,
  };
}

// ── 1.3 Frontmatter 线性校验器与 Agent/Skill/Hook 只读扫描 ────────────────

function validateAgentName(name) {
  if (/[/\\]/.test(name) || /[\x00-\x1f\x7f]/.test(name)) {
    return { ok: false, reasonCode: 'INVALID_NAME', severity: 'error', reason: 'Agent 名称包含路径分隔符或控制字符' };
  }
  if (/\s/.test(name)) {
    return { ok: false, reasonCode: 'AGENT_NAME_WHITESPACE', severity: 'warning', reason: 'Agent 名称包含内部空白字符，建议改用连字符或下划线' };
  }
  return { ok: true };
}

function scanFlowCollectionLine(line, state) {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (state.quote === '"') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') state.quote = null;
      continue;
    }
    if (state.quote === "'") {
      if (ch === "'" && line[i + 1] === "'") { i += 1; continue; }
      if (ch === "'") state.quote = null;
      continue;
    }
    if (ch === '#') break;
    if (ch === '"' || ch === "'") {
      state.quote = ch;
      continue;
    }
    if (ch === '[' || ch === '{') {
      state.depth += 1;
    } else if (ch === ']' || ch === '}') {
      state.depth -= 1;
      if (state.depth < 0) return false;
    }
  }
  return true;
}

function parseQuotedScalar(valTrim) {
  const q = valTrim[0];
  let endIdx = -1;
  let inner = '';
  for (let i = 1; i < valTrim.length; i += 1) {
    const ch = valTrim[i];
    if (q === '"') {
      if (ch === '\\') {
        if (i + 1 >= valTrim.length) return { ok: false };
        inner += valTrim[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') {
        endIdx = i;
        break;
      }
      inner += ch;
    } else {
      if (ch === "'" && valTrim[i + 1] === "'") {
        inner += "'";
        i += 1;
        continue;
      }
      if (ch === "'") {
        endIdx = i;
        break;
      }
      inner += ch;
    }
  }
  if (endIdx === -1) return { ok: false };
  const trailing = valTrim.slice(endIdx + 1).trim();
  if (trailing !== '' && !trailing.startsWith('#')) return { ok: false };
  return { ok: true, value: inner.trim() };
}

export function validateMarkdownFrontmatter(text, { kind = 'agent' } = {}) {
  if (typeof text !== 'string') {
    return { ok: false, reasonCode: 'MISSING_FRONTMATTER', severity: 'error', reason: '文件内容无效' };
  }
  const normalized = text.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines.length === 0 || !/^---\s*$/.test(lines[0])) {
    return { ok: false, reasonCode: 'MISSING_FRONTMATTER', severity: 'error', reason: '缺少顶格 --- 开头的 frontmatter' };
  }

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---\s*$/.test(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return { ok: false, reasonCode: 'UNCLOSED_FRONTMATTER', severity: 'error', reason: 'frontmatter 缺少顶格 --- 闭合行' };
  }

  const fmLines = lines.slice(1, closeIdx);
  const topFields = new Map();
  let validKeyCount = 0;
  let currentTopKey = null;
  let blockKey = null;
  let blockLines = [];
  const flowState = { depth: 0, quote: null, key: null, lines: [] };

  const flushBlock = () => {
    if (blockKey !== null) {
      topFields.set(blockKey, blockLines.join('\n').trim());
      blockKey = null;
      blockLines = [];
    }
  };

  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i];
    const trimmed = line.trim();

    if (flowState.depth > 0) {
      if (!scanFlowCollectionLine(line, flowState)) {
        return { ok: false, reasonCode: 'INVALID_FRONTMATTER_YAML', severity: 'error', reason: 'frontmatter 流式集合括号不匹配' };
      }
      if (flowState.key) {
        flowState.lines.push(trimmed);
      }
      if (flowState.depth === 0) {
        if (flowState.key) {
          topFields.set(flowState.key, flowState.lines.join('\n').trim());
        }
        flowState.key = null;
        flowState.lines = [];
      }
      continue;
    }

    if (blockKey !== null) {
      if (trimmed === '' || /^[ \t]+/.test(line)) {
        blockLines.push(line);
        continue;
      }
      flushBlock();
    }

    if (trimmed === '' || trimmed.startsWith('#')) continue;

    // 缩进行：仅在已进入某个顶层键后合法，绝不冒充顶层必填字段
    if (/^[ \t]+/.test(line)) {
      if (!currentTopKey) {
        return { ok: false, reasonCode: 'INVALID_FRONTMATTER_YAML', severity: 'error', reason: 'frontmatter 存在意外缩进行' };
      }
      continue;
    }

    // 顶层行：支持顶层列表项紧跟在某顶层键后（如 tools:\n- Read）
    if (/^-\s+/.test(line) && currentTopKey) {
      continue;
    }

    const m = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(line);
    if (!m) {
      return { ok: false, reasonCode: 'INVALID_FRONTMATTER_YAML', severity: 'error', reason: 'frontmatter 存在无效的顶层行（缺少键值分隔符 :）' };
    }

    const key = m[1];
    const rawVal = m[2];
    const valTrim = rawVal.trim();
    validKeyCount += 1;
    currentTopKey = key;

    if (valTrim === '' || valTrim.startsWith('#')) {
      topFields.set(key, '');
      continue;
    }

    // 多行块标量 | / > / |- / >+ 等
    if (/^[|>][+-]?\d*(?:\s+#.*)?$/.test(valTrim)) {
      blockKey = key;
      blockLines = [];
      continue;
    }

    // 引号标量
    if (valTrim[0] === '"' || valTrim[0] === "'") {
      const parsedQ = parseQuotedScalar(valTrim);
      if (!parsedQ.ok) {
        return { ok: false, reasonCode: 'INVALID_FRONTMATTER_YAML', severity: 'error', reason: `frontmatter 字段 ${key} 引号未正确闭合或尾随非法内容` };
      }
      topFields.set(key, parsedQ.value);
      continue;
    }

    // 流式数组/对象（多行采用数组收集、闭合时单次 join，严格 O(N) 避免 O(N^2) 字符串拷贝）
    if (valTrim[0] === '[' || valTrim[0] === '{') {
      flowState.depth = 0;
      flowState.quote = null;
      flowState.key = null;
      flowState.lines = [];
      if (!scanFlowCollectionLine(valTrim, flowState)) {
        return { ok: false, reasonCode: 'INVALID_FRONTMATTER_YAML', severity: 'error', reason: `frontmatter 字段 ${key} 流式集合格式错误` };
      }
      if (flowState.depth > 0) {
        flowState.key = key;
        flowState.lines = [valTrim];
      } else {
        topFields.set(key, valTrim);
      }
      continue;
    }

    // 普通未引号标量：O(N) 线性扫描剥离首个前导空白后的 # 注释，杜绝回溯 ReDoS，且不误伤字面 [v2] 或引号
    let unquoted = valTrim;
    for (let j = 1; j < valTrim.length; j += 1) {
      if (valTrim[j] === '#' && /\s/.test(valTrim[j - 1])) {
        unquoted = valTrim.slice(0, j).trim();
        break;
      }
    }
    topFields.set(key, unquoted);
  }

  flushBlock();
  if (flowState.depth > 0 || flowState.quote !== null) {
    return { ok: false, reasonCode: 'INVALID_FRONTMATTER_YAML', severity: 'error', reason: 'frontmatter 流式集合或引号未闭合' };
  }
  if (validKeyCount === 0) {
    return { ok: false, reasonCode: 'INVALID_FRONTMATTER_YAML', severity: 'error', reason: 'frontmatter 内容为空或缺少有效键值对' };
  }

  const name = (topFields.get('name') || '').trim();
  const description = (topFields.get('description') || '').trim();
  if (!name || !description) {
    return {
      ok: false,
      reasonCode: 'MISSING_REQUIRED_FIELD',
      severity: 'error',
      reason: !name ? 'frontmatter 缺少顶层非空 name 字段' : 'frontmatter 缺少顶层非空 description 字段',
    };
  }

  if (kind === 'agent') {
    const nameRes = validateAgentName(name);
    if (!nameRes.ok) return nameRes;
  }

  return { ok: true, fields: { name, description } };
}

function makeBrokenItem(scope, absPath, { reasonCode, severity = 'error', reason, ...extra }, { home, platform }) {
  return {
    scope,
    displayPath: maskHomePath(absPath, home, platform),
    reasonCode,
    severity,
    reason: cleanText(reason, 300),
    ...extra,
  };
}

export async function resolveSafeSubdir(dirPath, realAnchor, { platform = process.platform } = {}) {
  let lst;
  try {
    lst = await fsp.lstat(dirPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { missing: true };
    return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '目录无法访问或权限不足' } };
  }
  if (lst.isSymbolicLink()) {
    let realDir;
    try {
      realDir = await fsp.realpath(dirPath);
    } catch {
      return { error: { reasonCode: 'BROKEN_SYMLINK', severity: 'error', reason: '目录符号链接已损坏或存在循环引用' } };
    }
    if (!isStrictlyInsideDir(realAnchor, realDir, { platform })) {
      return { error: { reasonCode: 'SYMLINK_OUTSIDE_ROOT', severity: 'error', reason: '目录符号链接指向所属配置目录之外，出于安全策略已跳过' } };
    }
    let targetStat;
    try {
      targetStat = await fsp.lstat(realDir);
    } catch {
      return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '目录符号链接目标不可访问' } };
    }
    if (!targetStat.isDirectory()) {
      return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '目标不是目录' } };
    }
    return { ok: true, realDir };
  }
  if (!lst.isDirectory()) {
    return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '配置目录路径不是目录' } };
  }
  let realDir;
  try {
    realDir = await fsp.realpath(dirPath);
  } catch {
    return { error: { reasonCode: 'UNREADABLE', severity: 'error', reason: '无法解析目录真实路径' } };
  }
  if (!isStrictlyInsideDir(realAnchor, realDir, { platform })) {
    return { error: { reasonCode: 'SYMLINK_OUTSIDE_ROOT', severity: 'error', reason: '目录真实路径越出所属配置目录，出于安全策略已跳过' } };
  }
  return { ok: true, realDir };
}

function cmpCodePoint(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

async function scanAgentsDir(scope, displayAnchorPath, realAnchor, out, { home, platform }) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const fsAgentsDir = pathApi.join(realAnchor, 'agents');
  const dispAgentsDir = pathApi.join(displayAnchorPath, 'agents');
  const rootCheck = await resolveSafeSubdir(fsAgentsDir, realAnchor, { platform });
  if (rootCheck.missing) return;
  if (rootCheck.error) {
    out.agents.push(makeBrokenItem(scope, dispAgentsDir, rootCheck.error, { home, platform }));
    return;
  }

  const visitedDirs = new Set([normalizeDirKey(rootCheck.realDir, platform)]);
  let scannedCount = 0;

  const walk = async (curRealDir, curDisplayDir, depth) => {
    let entries;
    try {
      entries = await fsp.readdir(curRealDir, { withFileTypes: true });
    } catch {
      out.agents.push(makeBrokenItem(scope, curDisplayDir, { reasonCode: 'UNREADABLE', severity: 'error', reason: 'agents 目录不可读' }, { home, platform }));
      return;
    }
    entries.sort(cmpCodePoint);

    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      scannedCount += 1;
      if (scannedCount > SCAN_MAX_ITEMS) {
        out.truncated = true;
        return;
      }

      const fsPath = pathApi.join(curRealDir, ent.name);
      const dispPath = pathApi.join(curDisplayDir, ent.name);
      if (ent.isSymbolicLink()) {
        let realTarget;
        try {
          realTarget = await fsp.realpath(fsPath);
        } catch {
          out.agents.push(makeBrokenItem(scope, dispPath, { reasonCode: 'BROKEN_SYMLINK', severity: 'error', reason: '符号链接目标不存在或存在循环引用' }, { home, platform }));
          continue;
        }
        if (!isStrictlyInsideDir(realAnchor, realTarget, { platform })) {
          out.agents.push(makeBrokenItem(scope, dispPath, { reasonCode: 'SYMLINK_OUTSIDE_ROOT', severity: 'error', reason: '符号链接指向所属配置目录之外，出于安全策略已跳过' }, { home, platform }));
          continue;
        }
        let targetStat;
        try {
          targetStat = await fsp.lstat(realTarget);
        } catch {
          out.agents.push(makeBrokenItem(scope, dispPath, { reasonCode: 'UNREADABLE', severity: 'error', reason: '符号链接目标不可访问' }, { home, platform }));
          continue;
        }
        if (targetStat.isDirectory()) {
          const dKey = normalizeDirKey(realTarget, platform);
          if (visitedDirs.has(dKey) || depth >= AGENTS_MAX_DEPTH) continue;
          visitedDirs.add(dKey);
          await walk(realTarget, dispPath, depth + 1);
          if (out.truncated) return;
          continue;
        }
        if (!targetStat.isFile()) {
          out.agents.push(makeBrokenItem(scope, dispPath, { reasonCode: 'UNREADABLE', severity: 'error', reason: '符号链接目标不是普通文件' }, { home, platform }));
          continue;
        }
        await checkAgentFile(scope, realTarget, dispPath, ent.name, depth, realAnchor, out, { home, platform });
        continue;
      }

      if (ent.isDirectory()) {
        if (depth >= AGENTS_MAX_DEPTH) continue;
        let realSub;
        try {
          realSub = await fsp.realpath(fsPath);
        } catch {
          out.agents.push(makeBrokenItem(scope, dispPath, { reasonCode: 'UNREADABLE', severity: 'error', reason: '子目录无法解析' }, { home, platform }));
          continue;
        }
        if (!isStrictlyInsideDir(realAnchor, realSub, { platform })) {
          out.agents.push(makeBrokenItem(scope, dispPath, { reasonCode: 'SYMLINK_OUTSIDE_ROOT', severity: 'error', reason: '子目录解析路径越出所属配置目录' }, { home, platform }));
          continue;
        }
        const dKey = normalizeDirKey(realSub, platform);
        if (visitedDirs.has(dKey)) continue;
        visitedDirs.add(dKey);
        await walk(realSub, dispPath, depth + 1);
        if (out.truncated) return;
        continue;
      }

      await checkAgentFile(scope, fsPath, dispPath, ent.name, depth, realAnchor, out, { home, platform });
    }
  };

  await walk(rootCheck.realDir, dispAgentsDir, 1);
}

async function checkAgentFile(scope, fsPath, displayPath, name, depth, realAnchor, out, { home, platform }) {
  const lower = name.toLowerCase();
  const isMd = lower.endsWith('.md');
  const isTopJson = depth === 1 && lower.endsWith('.json');
  if (!isMd && !isTopJson) return;

  const readRes = await readRegularFileSafe(fsPath, realAnchor, AGENT_SKILL_MAX_BYTES, { platform });
  if (readRes.missing) return;
  if (readRes.error) {
    out.agents.push(makeBrokenItem(scope, displayPath, readRes.error, { home, platform }));
    return;
  }

  if (isMd) {
    const fmRes = validateMarkdownFrontmatter(readRes.text, { kind: 'agent' });
    if (!fmRes.ok) {
      out.agents.push(makeBrokenItem(scope, displayPath, fmRes, { home, platform }));
    }
    return;
  }

  // 顶层 .json agent
  let parsed;
  try {
    parsed = JSON.parse(readRes.text.replace(/^\uFEFF/, ''));
  } catch {
    out.agents.push(makeBrokenItem(scope, displayPath, { reasonCode: 'INVALID_JSON', severity: 'error', reason: 'Agent JSON 文件语法无效' }, { home, platform }));
    return;
  }
  if (!isPlainObject(parsed)) {
    out.agents.push(makeBrokenItem(scope, displayPath, { reasonCode: 'INVALID_JSON', severity: 'error', reason: 'Agent JSON 顶层必须是对象' }, { home, platform }));
    return;
  }
  const agentName = typeof parsed.name === 'string' ? parsed.name.trim() : '';
  const agentDesc = typeof parsed.description === 'string' ? parsed.description.trim() : '';
  if (!agentName || !agentDesc) {
    out.agents.push(makeBrokenItem(scope, displayPath, {
      reasonCode: 'MISSING_REQUIRED_FIELD',
      severity: 'error',
      reason: !agentName ? 'Agent JSON 缺少非空 name 字段' : 'Agent JSON 缺少非空 description 字段',
    }, { home, platform }));
    return;
  }
  const nameRes = validateAgentName(agentName);
  if (!nameRes.ok) {
    out.agents.push(makeBrokenItem(scope, displayPath, nameRes, { home, platform }));
  }
}

async function scanSkillsDir(scope, displayAnchorPath, realAnchor, out, { home, platform }) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const fsSkillsDir = pathApi.join(realAnchor, 'skills');
  const dispSkillsDir = pathApi.join(displayAnchorPath, 'skills');
  const rootCheck = await resolveSafeSubdir(fsSkillsDir, realAnchor, { platform });
  if (rootCheck.missing) return;
  if (rootCheck.error) {
    out.skills.push(makeBrokenItem(scope, dispSkillsDir, rootCheck.error, { home, platform }));
    return;
  }

  let entries;
  try {
    entries = await fsp.readdir(rootCheck.realDir, { withFileTypes: true });
  } catch {
    out.skills.push(makeBrokenItem(scope, dispSkillsDir, { reasonCode: 'UNREADABLE', severity: 'error', reason: 'skills 目录不可读' }, { home, platform }));
    return;
  }
  entries.sort(cmpCodePoint);

  let scannedCount = 0;
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.name.startsWith('_') || ent.name === 'node_modules') continue;
    scannedCount += 1;
    if (scannedCount > SCAN_MAX_ITEMS) {
      out.truncated = true;
      break;
    }

    const fsEntryPath = pathApi.join(rootCheck.realDir, ent.name);
    const dispEntryPath = pathApi.join(dispSkillsDir, ent.name);
    let skillRealDir = null;

    if (ent.isSymbolicLink()) {
      let realTarget;
      try {
        realTarget = await fsp.realpath(fsEntryPath);
      } catch {
        out.skills.push(makeBrokenItem(scope, dispEntryPath, { reasonCode: 'BROKEN_SYMLINK', severity: 'error', reason: '技能符号链接已损坏或存在循环引用' }, { home, platform }));
        continue;
      }
      if (!isStrictlyInsideDir(realAnchor, realTarget, { platform })) {
        out.skills.push(makeBrokenItem(scope, dispEntryPath, { reasonCode: 'SYMLINK_OUTSIDE_ROOT', severity: 'error', reason: '技能符号链接指向所属配置目录之外，出于安全策略已跳过' }, { home, platform }));
        continue;
      }
      let targetStat;
      try {
        targetStat = await fsp.lstat(realTarget);
      } catch {
        out.skills.push(makeBrokenItem(scope, dispEntryPath, { reasonCode: 'UNREADABLE', severity: 'error', reason: '技能符号链接目标不可访问' }, { home, platform }));
        continue;
      }
      if (!targetStat.isDirectory()) continue;
      skillRealDir = realTarget;
    } else if (ent.isDirectory()) {
      let realSub;
      try {
        realSub = await fsp.realpath(fsEntryPath);
      } catch {
        out.skills.push(makeBrokenItem(scope, dispEntryPath, { reasonCode: 'UNREADABLE', severity: 'error', reason: '技能子目录无法解析真实路径' }, { home, platform }));
        continue;
      }
      if (!isStrictlyInsideDir(realAnchor, realSub, { platform })) {
        out.skills.push(makeBrokenItem(scope, dispEntryPath, { reasonCode: 'SYMLINK_OUTSIDE_ROOT', severity: 'error', reason: '技能子目录真实路径越出所属配置目录，出于安全策略已跳过' }, { home, platform }));
        continue;
      }
      skillRealDir = realSub;
    } else {
      // 跳过 skills/ 下的顶层普通文件（如 README.md / LICENSE）
      continue;
    }

    // 定位 SKILL.md 或 skill.md（基于已校验真实目录，兼容大小写敏感与不敏感系统）
    let subNames;
    try {
      subNames = await fsp.readdir(skillRealDir);
    } catch {
      out.skills.push(makeBrokenItem(scope, dispEntryPath, { reasonCode: 'UNREADABLE', severity: 'error', reason: '技能子目录不可读' }, { home, platform }));
      continue;
    }
    const skillMdName = subNames.find((n) => n === 'SKILL.md') || subNames.find((n) => n === 'skill.md');
    if (!skillMdName) {
      out.skills.push(makeBrokenItem(scope, dispEntryPath, { reasonCode: 'MISSING_SKILL_MD', severity: 'warning', reason: '技能目录缺少 SKILL.md 文件' }, { home, platform }));
      continue;
    }
    const fsSkillMdPath = pathApi.join(skillRealDir, skillMdName);
    const dispSkillMdPath = pathApi.join(dispEntryPath, skillMdName);
    const readRes = await readRegularFileSafe(fsSkillMdPath, realAnchor, AGENT_SKILL_MAX_BYTES, { platform });
    if (readRes.missing) {
      out.skills.push(makeBrokenItem(scope, dispEntryPath, { reasonCode: 'MISSING_SKILL_MD', severity: 'warning', reason: '技能目录缺少 SKILL.md 文件' }, { home, platform }));
      continue;
    }
    if (readRes.error) {
      out.skills.push(makeBrokenItem(scope, dispSkillMdPath, readRes.error, { home, platform }));
      continue;
    }
    const fmRes = validateMarkdownFrontmatter(readRes.text, { kind: 'skill' });
    if (!fmRes.ok) {
      out.skills.push(makeBrokenItem(scope, dispSkillMdPath, fmRes, { home, platform }));
    }
  }
}

async function scanHooksFile(scope, fsFilePath, displayFilePath, realAnchor, out, { home, platform }) {
  const readRes = await readRegularFileSafe(fsFilePath, realAnchor, SETTINGS_SCAN_MAX_BYTES, { platform });
  if (readRes.missing) return;
  if (readRes.error) {
    out.hooks.push(makeBrokenItem(scope, displayFilePath, readRes.error, { home, platform }));
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(readRes.text.replace(/^\uFEFF/, ''));
  } catch {
    out.hooks.push(makeBrokenItem(scope, displayFilePath, { reasonCode: 'INVALID_JSON', severity: 'error', reason: '设置文件 JSON 语法损坏' }, { home, platform }));
    return;
  }
  if (!isPlainObject(parsed)) {
    out.hooks.push(makeBrokenItem(scope, displayFilePath, { reasonCode: 'INVALID_JSON', severity: 'error', reason: '设置文件顶层必须是 JSON 对象' }, { home, platform }));
    return;
  }
  if (!Object.hasOwn(parsed, 'hooks') || parsed.hooks === undefined) return;
  if (!isPlainObject(parsed.hooks)) {
    out.hooks.push(makeBrokenItem(scope, displayFilePath, { reasonCode: 'INVALID_HOOKS_CONTAINER', severity: 'error', reason: 'hooks 配置必须是普通对象' }, { home, platform }));
    return;
  }
  const filePath = displayFilePath;

  // 单文件内事件键 + 分组 + hook 项共享 500 检查单元上限
  let units = 0;
  const consumeUnit = () => {
    units += 1;
    if (units > SCAN_MAX_ITEMS) {
      out.truncated = true;
      return false;
    }
    return true;
  };

  for (const [event, groups] of Object.entries(parsed.hooks)) {
    if (!consumeUnit()) return;
    const cleanEvent = cleanText(event, 80);

    if (!VALID_HOOK_EVENTS.has(event)) {
      out.hooks.push(makeBrokenItem(scope, filePath, {
        reasonCode: 'UNKNOWN_HOOK_EVENT',
        severity: 'error',
        reason: `未知的 Hook 事件名称「${cleanEvent}」`,
        event: cleanEvent,
      }, { home, platform }));
      continue;
    }

    if (!Array.isArray(groups)) {
      out.hooks.push(makeBrokenItem(scope, filePath, {
        reasonCode: 'INVALID_HOOK_GROUP',
        severity: 'error',
        reason: `Hook 事件「${cleanEvent}」的配置值必须是数组`,
        event: cleanEvent,
      }, { home, platform }));
      continue;
    }

    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
      if (!consumeUnit()) return;
      const group = groups[groupIndex];
      if (!isPlainObject(group)) {
        out.hooks.push(makeBrokenItem(scope, filePath, {
          reasonCode: 'INVALID_HOOK_GROUP',
          severity: 'error',
          reason: `Hook 事件「${cleanEvent}」第 ${groupIndex + 1} 项分组必须是对象`,
          event: cleanEvent,
          groupIndex,
        }, { home, platform }));
        continue;
      }

      const matcherSummary = typeof group.matcher === 'string' ? cleanText(group.matcher, 80) : undefined;
      if (group.matcher !== undefined) {
        if (typeof group.matcher !== 'string') {
          out.hooks.push(makeBrokenItem(scope, filePath, {
            reasonCode: 'INVALID_MATCHER_REGEX',
            severity: 'error',
            reason: `Hook 分组 matcher 必须是字符串`,
            event: cleanEvent,
            groupIndex,
          }, { home, platform }));
        } else if (group.matcher !== '' && group.matcher !== '*') {
          if (group.matcher.length > MAX_MATCHER_LENGTH) {
            out.hooks.push(makeBrokenItem(scope, filePath, {
              reasonCode: 'INVALID_MATCHER_REGEX',
              severity: 'error',
              reason: `Hook matcher 正则长度超过 ${MAX_MATCHER_LENGTH} 个字符`,
              event: cleanEvent,
              groupIndex,
              matcherSummary,
            }, { home, platform }));
          } else {
            try {
              new RegExp(group.matcher);
            } catch {
              out.hooks.push(makeBrokenItem(scope, filePath, {
                reasonCode: 'INVALID_MATCHER_REGEX',
                severity: 'error',
                reason: 'Hook matcher 不是合法的正则表达式',
                event: cleanEvent,
                groupIndex,
                matcherSummary,
              }, { home, platform }));
            }
          }
        }
      }

      if (!Array.isArray(group.hooks) || group.hooks.length === 0) {
        out.hooks.push(makeBrokenItem(scope, filePath, {
          reasonCode: 'INVALID_HOOK_GROUP',
          severity: 'error',
          reason: `Hook 分组缺少非空 hooks 数组`,
          event: cleanEvent,
          groupIndex,
          ...(matcherSummary !== undefined ? { matcherSummary } : {}),
        }, { home, platform }));
        continue;
      }

      for (let hookIndex = 0; hookIndex < group.hooks.length; hookIndex += 1) {
        if (!consumeUnit()) return;
        const entry = group.hooks[hookIndex];
        const loc = {
          event: cleanEvent,
          groupIndex,
          hookIndex,
          ...(matcherSummary !== undefined ? { matcherSummary } : {}),
        };

        if (!isPlainObject(entry)) {
          out.hooks.push(makeBrokenItem(scope, filePath, {
            reasonCode: 'INVALID_HOOK_ENTRY',
            severity: 'error',
            reason: '单条 Hook 项必须是对象',
            ...loc,
          }, { home, platform }));
          continue;
        }

        if (typeof entry.type !== 'string' || !VALID_HOOK_TYPES.has(entry.type)) {
          out.hooks.push(makeBrokenItem(scope, filePath, {
            reasonCode: 'INVALID_HOOK_TYPE',
            severity: 'error',
            reason: 'Hook type 必须是 command、prompt、agent、http 或 mcp_tool',
            ...loc,
          }, { home, platform }));
          continue;
        }

        if (entry.type === 'command') {
          if (typeof entry.command !== 'string' || entry.command.trim() === '') {
            out.hooks.push(makeBrokenItem(scope, filePath, {
              reasonCode: 'EMPTY_HOOK_COMMAND',
              severity: 'error',
              reason: 'command 类型 Hook 缺少非空 command 字段',
              ...loc,
            }, { home, platform }));
          }
        } else if (entry.type === 'prompt' || entry.type === 'agent') {
          if (typeof entry.prompt !== 'string' || entry.prompt.trim() === '') {
            out.hooks.push(makeBrokenItem(scope, filePath, {
              reasonCode: 'EMPTY_HOOK_PROMPT',
              severity: 'error',
              reason: `${entry.type} 类型 Hook 缺少非空 prompt 字段`,
              ...loc,
            }, { home, platform }));
          }
        } else if (entry.type === 'http') {
          let validUrl = false;
          if (typeof entry.url === 'string' && entry.url.trim()) {
            try {
              const u = new URL(entry.url.trim());
              validUrl = u.protocol === 'http:' || u.protocol === 'https:';
            } catch {
              validUrl = false;
            }
          }
          if (!validUrl) {
            out.hooks.push(makeBrokenItem(scope, filePath, {
              reasonCode: 'INVALID_HOOK_URL',
              severity: 'error',
              reason: 'http 类型 Hook 缺少合法的 http:// 或 https:// URL',
              ...loc,
            }, { home, platform }));
          }
        } else if (entry.type === 'mcp_tool') {
          const srvOk = typeof entry.server === 'string' && entry.server.trim() !== '';
          const toolOk = typeof entry.tool === 'string' && entry.tool.trim() !== '';
          if (!srvOk || !toolOk) {
            out.hooks.push(makeBrokenItem(scope, filePath, {
              reasonCode: 'INVALID_HOOK_MCP_TOOL',
              severity: 'error',
              reason: 'mcp_tool 类型 Hook 缺少非空 server 或 tool 字段',
              ...loc,
            }, { home, platform }));
          }
        }

        if (entry.timeout !== undefined) {
          if (typeof entry.timeout !== 'number' || !Number.isFinite(entry.timeout) || entry.timeout <= 0) {
            out.hooks.push(makeBrokenItem(scope, filePath, {
              reasonCode: 'INVALID_HOOK_TIMEOUT',
              severity: 'error',
              reason: 'Hook timeout 必须是大于 0 的有限数字',
              ...loc,
            }, { home, platform }));
          }
        }
      }
    }
  }
}

async function scanScopeRoot(scope, displayAnchorPath, realAnchor, out, { home, platform }) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  await scanAgentsDir(scope, displayAnchorPath, realAnchor, out, { home, platform });
  await scanSkillsDir(scope, displayAnchorPath, realAnchor, out, { home, platform });
  for (const fileName of ['settings.json', 'settings.local.json']) {
    await scanHooksFile(
      scope,
      pathApi.join(realAnchor, fileName),
      pathApi.join(displayAnchorPath, fileName),
      realAnchor,
      out,
      { home, platform },
    );
  }
}

export async function scanBrokenConfigs({
  env = process.env,
  home = homedir(),
  realCwd = null,
  platform = process.platform,
} = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const out = {
    total: 0,
    errorCount: 0,
    warningCount: 0,
    truncated: false,
    agents: [],
    skills: [],
    hooks: [],
  };

  const userDir = resolveEffectiveConfigDir(env, home, platform);
  let userRealAnchor = null;
  try {
    userRealAnchor = await fsp.realpath(userDir);
  } catch {
    userRealAnchor = null;
  }

  if (userRealAnchor) {
    await scanScopeRoot('user', userDir, userRealAnchor, out, { home, platform });
  }

  if (typeof realCwd === 'string' && realCwd) {
    const dotClaude = pathApi.join(realCwd, '.claude');
    let dotStat = null;
    try {
      dotStat = await fsp.lstat(dotClaude);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        out.hooks.push(makeBrokenItem('project', dotClaude, {
          reasonCode: 'UNREADABLE',
          severity: 'error',
          reason: '项目 .claude 配置目录不可访问',
        }, { home, platform }));
      }
    }

    if (dotStat) {
      let projAnchor = null;
      if (dotStat.isSymbolicLink()) {
        let realDot;
        try {
          realDot = await fsp.realpath(dotClaude);
        } catch {
          out.hooks.push(makeBrokenItem('project', dotClaude, {
            reasonCode: 'BROKEN_SYMLINK',
            severity: 'error',
            reason: '项目 .claude 符号链接已损坏或存在循环引用',
          }, { home, platform }));
          realDot = null;
        }
        if (realDot) {
          if (!isStrictlyInsideDir(realCwd, realDot, { platform })) {
            out.hooks.push(makeBrokenItem('project', dotClaude, {
              reasonCode: 'SYMLINK_OUTSIDE_ROOT',
              severity: 'error',
              reason: '项目 .claude 符号链接指向工作区之外，出于安全策略已跳过',
            }, { home, platform }));
          } else {
            let tStat = null;
            try { tStat = await fsp.lstat(realDot); } catch {}
            if (tStat?.isDirectory()) projAnchor = realDot;
            else {
              out.hooks.push(makeBrokenItem('project', dotClaude, {
                reasonCode: 'UNREADABLE',
                severity: 'error',
                reason: '项目 .claude 符号链接目标不是目录',
              }, { home, platform }));
            }
          }
        }
      } else if (!dotStat.isDirectory()) {
        out.hooks.push(makeBrokenItem('project', dotClaude, {
          reasonCode: 'UNREADABLE',
          severity: 'error',
          reason: '项目 .claude 不是目录（疑似普通文件占用）',
        }, { home, platform }));
      } else {
        try {
          projAnchor = await fsp.realpath(dotClaude);
        } catch {
          out.hooks.push(makeBrokenItem('project', dotClaude, {
            reasonCode: 'UNREADABLE',
            severity: 'error',
            reason: '项目 .claude 目录无法解析真实路径',
          }, { home, platform }));
        }
        if (projAnchor && !isStrictlyInsideDir(realCwd, projAnchor, { platform })) {
          out.hooks.push(makeBrokenItem('project', dotClaude, {
            reasonCode: 'SYMLINK_OUTSIDE_ROOT',
            severity: 'error',
            reason: '项目 .claude 目录真实路径越出工作区，出于安全策略已跳过',
          }, { home, platform }));
          projAnchor = null;
        }
      }

      if (projAnchor) {
        const dupWithUser = userRealAnchor
          && normalizeDirKey(projAnchor, platform) === normalizeDirKey(userRealAnchor, platform);
        if (!dupWithUser) {
          await scanScopeRoot('project', dotClaude, projAnchor, out, { home, platform });
        }
      }
    }
  }

  const all = [...out.agents, ...out.skills, ...out.hooks];
  out.total = all.length;
  out.errorCount = all.filter((item) => item.severity === 'error').length;
  out.warningCount = all.filter((item) => item.severity === 'warning').length;
  return out;
}

// ── 统一工作区路径校验 ───────────────────────────────────────────────────

export async function validateOptionalCwd(rawCwd, { home = homedir(), platform = process.platform } = {}) {
  if (rawCwd === undefined) return { ok: true, realCwd: null };
  if (typeof rawCwd !== 'string' || rawCwd.trim() === '' || rawCwd !== rawCwd.trim() || !isStrictAbsolutePath(rawCwd, platform)) {
    return { ok: false, status: 400, code: 'INVALID_CWD', error: '工作区路径必须是合法的绝对路径' };
  }
  const gate = await checkWorkspacePath(rawCwd, { label: 'cwd', mustExist: true, home, platform });
  if (!gate.ok) {
    if (gate.code === 'NOT_FOUND') {
      return { ok: false, status: 404, code: 'WORKSPACE_NOT_FOUND', error: '指定的工作区目录不存在' };
    }
    if (gate.code === 'TIMEOUT') {
      return { ok: false, status: 504, code: 'WORKSPACE_TIMEOUT', error: '解析工作区路径超时，请稍后重试' };
    }
    if (gate.code === 'OUTSIDE' || gate.code === 'LINK_OUTSIDE' || gate.code === 'NETWORK') {
      return { ok: false, status: 403, code: 'FORBIDDEN_WORKSPACE', error: '工作区路径超出允许访问的范围' };
    }
    return { ok: false, status: 400, code: 'INVALID_CWD', error: '工作区路径不合法或无法解析' };
  }
  // 必须是目录
  try {
    const st = await fsp.stat(gate.real);
    if (!st.isDirectory()) {
      return { ok: false, status: 400, code: 'INVALID_CWD', error: '指定的工作区路径不是目录' };
    }
  } catch {
    return { ok: false, status: 404, code: 'WORKSPACE_NOT_FOUND', error: '指定的工作区目录不存在' };
  }
  return { ok: true, realCwd: gate.real };
}

export async function runLocalDiagnostics({
  cwd,
  env = process.env,
  home = homedir(),
  platform = process.platform,
} = {}) {
  const cwdCheck = await validateOptionalCwd(cwd, { home, platform });
  if (!cwdCheck.ok) return cwdCheck;

  const configDirFull = await inspectClaudeConfigDir({ env, home, platform });
  const broken = await scanBrokenConfigs({ env, home, realCwd: cwdCheck.realCwd, platform });
  const toolchain = getLocalToolchainDiagnostics({ home, platform, env });

  return {
    ok: true,
    status: 200,
    body: {
      ok: true,
      scannedAt: Date.now(),
      configDir: {
        status: configDirFull.status,
        effectiveDir: configDirFull.effectiveDir,
        usingFallbackDefault: configDirFull.usingFallbackDefault,
        issues: configDirFull.issues,
      },
      broken,
      toolchain,
    },
  };
}

// ── 1.4 claude doctor 脱敏、解析与隔离执行 ────────────────────────────────

const CREDENTIAL_ENV_NAMES = 'ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|GITHUB_TOKEN|GH_TOKEN';

export function sanitizeDoctorText(text) {
  if (typeof text !== 'string' || !text) return '';
  let s = text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(BIDI_CHARS_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(NON_NEWLINE_CTRL_RE, '');

  // URL 内嵌 user:pass@（单字符类，不跨空白/换行、无截断上界泄露）
  s = s.replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s:/?#@]+:[^\s/?#@]+@/gi, '$1***@');
  // URL 查询敏感参数（不跨行、无截断上界）
  s = s.replace(/([?&](?:api[_-]?key|access[_-]?token|key|token|secret)=)[^&\s"'<>]+/gi, '$1***');
  // 常见令牌前缀（sk-* / ghp_* / gho_* / ghu_* / ghs_* / ghr_* / github_pat_* / AIza* / AKIA* / ASIA*，无上界截断泄露）
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
  s = s.replace(/\b(gh[pousr])_[A-Za-z0-9]{12,}/g, '$1_***');
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{12,}/g, 'github_pat_***');
  s = s.replace(/\bAIza[A-Za-z0-9_-]{16,}/g, 'AIza***');
  s = s.replace(/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '$1***');
  // Authorization Bearer / Basic（仅水平空白，严禁跨行吞节标题；无长度上界防止长 JWT 尾部泄露）
  s = s.replace(/\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***');
  // x-api-key（明文与 JSON 引号形式，仅水平空白，禁止跨行）
  s = s.replace(/(["']?x-api-key["']?[ \t]*[:=][ \t]*["']?)[^\s"',;}\]]+/gi, '$1***');
  // 常见凭据环境变量赋值与 JSON 键值形式（仅水平空白，禁止跨行）
  s = s.replace(
    new RegExp(`(["']?(?:${CREDENTIAL_ENV_NAMES})["']?[ \\t]*[:=][ \\t]*["']?)[^\\s"',;}\\]]+`, 'gi'),
    '$1***',
  );
  return s;
}

const SECTION_MAP = new Map([
  ['diagnostics', 'diagnostics'],
  ['connectivity', 'connectivity'],
  ['invalid settings', 'invalidSettings'],
  ['rule warnings', 'ruleWarnings'],
  ['warnings', 'warnings'],
  ['remote control', 'remoteControl'],
  ['machine', 'machine'],
]);

function stripTreePrefix(line) {
  return line.replace(/^[\s│├└─•*>-]+/, '').trim();
}

function parseConnectivityLines(lines) {
  const cleanLines = lines.map(stripTreePrefix).filter(Boolean);
  const primary = cleanLines.find((l) => /^API\b/i.test(l)) || cleanLines[0] || '';
  let host = null;
  let httpStatus = null;
  let latencyMs = null;
  let status = 'unknown';

  const hostMatch = /^API\s*\(([^)]+)\)/i.exec(primary);
  if (hostMatch) host = hostMatch[1].trim() || null;

  const httpMatch = /answered\s+HTTP\s+(\d{3})(?:\s+in\s+(\d+(?:\.\d+)?)\s*(ms|s)\b)?/i.exec(primary);
  if (httpMatch) {
    httpStatus = Number(httpMatch[1]);
    if (httpMatch[2]) {
      const val = Number(httpMatch[2]);
      const unit = (httpMatch[3] || 'ms').toLowerCase();
      if (Number.isFinite(val)) latencyMs = Math.round(unit === 's' ? val * 1000 : val);
    }
    status = httpStatus >= 200 && httpStatus < 400 ? 'ok' : 'http_error';
  } else if (/no\s+answer\s+in\b|timed?\s*out|timeout/i.test(primary)) {
    status = 'timeout';
    const latMatch = /in\s+(\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(primary);
    if (latMatch) {
      const val = Number(latMatch[1]);
      if (Number.isFinite(val)) latencyMs = Math.round(latMatch[2].toLowerCase() === 's' ? val * 1000 : val);
    }
  } else if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|unreachable|connection\s+refused|network\s+error|failed\s+to\s+connect|fetch\s+failed/i.test(primary)) {
    status = 'unreachable';
  } else if (/not\s+tested|skipped|offline/i.test(primary)) {
    status = 'not_tested';
  } else if (!primary) {
    status = 'unknown';
  }

  return {
    status,
    host,
    httpStatus,
    latencyMs,
    summary: primary || null,
    lines: cleanLines,
  };
}

export function parseDoctorOutput(rawStdout, rawStderr = '', { truncated = false } = {}) {
  const sanitizedStdout = sanitizeDoctorText(rawStdout || '');
  const sanitizedStderr = sanitizeDoctorText(rawStderr || '');
  const capped = truncateUtf8Bytes(sanitizedStdout, DOCTOR_MAX_BYTES);
  const rawOutput = capped.text;
  const finalTruncated = Boolean(truncated || capped.truncated);

  const stderrTrim = sanitizedStderr.trim();
  const stderrSummary = stderrTrim ? sliceCodePointsSafe(stderrTrim, 1024) : null;

  const hasValidReport = /claude[ \t]+code[ \t]+doctor/i.test(rawOutput)
    || /^[ \t]*Diagnostics[ \t]*$/im.test(rawOutput)
    || /^[ \t]*Connectivity[ \t]*$/im.test(rawOutput)
    || /Currently[ \t]+running[ \t]*:/i.test(rawOutput);

  const sections = {
    diagnostics: [],
    connectivity: [],
    invalidSettings: [],
    ruleWarnings: [],
    warnings: [],
    remoteControl: [],
    machine: [],
  };

  let curSection = null;
  for (const rawLine of rawOutput.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const isIndentedOrTree = /^[\s│├└]/.test(rawLine);
    const key = SECTION_MAP.get(trimmed.replace(/:$/, '').toLowerCase());
    if (!isIndentedOrTree && key) {
      curSection = key;
      continue;
    }
    if (curSection) {
      sections[curSection].push(rawLine);
    } else if (/^API\s*\([^)]+\)\s*:/i.test(stripTreePrefix(rawLine))) {
      sections.connectivity.push(rawLine);
    }
  }

  const summary = { running: null, platform: null, search: null, autoUpdates: null };
  for (const line of sections.diagnostics) {
    const item = stripTreePrefix(line);
    const kv = /^([^:]+):\s*(.+)$/.exec(item);
    if (!kv) continue;
    const k = kv[1].trim().toLowerCase();
    const v = kv[2].trim();
    if (k === 'currently running') summary.running = v;
    else if (k === 'platform') summary.platform = v;
    else if (k === 'search') summary.search = v;
    else if (k === 'auto-updates') summary.autoUpdates = v;
  }

  return {
    hasValidReport,
    truncated: finalTruncated,
    stderrSummary,
    summary,
    connectivity: parseConnectivityLines(sections.connectivity),
    invalidSettings: sections.invalidSettings.map(stripTreePrefix).filter(Boolean),
    ruleWarnings: sections.ruleWarnings.map(stripTreePrefix).filter(Boolean),
    warnings: sections.warnings.map(stripTreePrefix).filter(Boolean),
    remoteControl: sections.remoteControl.map(stripTreePrefix).filter(Boolean),
    machine: sections.machine.map(stripTreePrefix).filter(Boolean),
    rawOutput,
  };
}

function decodeUtf8TrimTail(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  let end = buf.length;
  // 从末尾最多回退 3 字节检查是否被截断在多字节 UTF-8 序列中间
  let cont = 0;
  while (end > 0 && cont < 3 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    cont += 1;
  }
  if (end > 0) {
    const lead = buf[end - 1];
    let expected = 1;
    if ((lead & 0xe0) === 0xc0) expected = 2;
    else if ((lead & 0xf0) === 0xe0) expected = 3;
    else if ((lead & 0xf8) === 0xf0) expected = 4;
    if (expected > 1 && 1 + cont < expected) {
      return buf.subarray(0, end - 1).toString('utf8');
    }
  }
  return buf.toString('utf8');
}

function resolveDoctorTimeoutMs(env = process.env) {
  const raw = env?.CGUI_DOCTOR_TIMEOUT_MS;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isInteger(n) && n >= DOCTOR_MIN_TIMEOUT_MS && n <= DOCTOR_MAX_TIMEOUT_MS) {
      return n;
    }
  }
  return DOCTOR_DEFAULT_TIMEOUT_MS;
}

export function killDoctorTree(pid, platform = process.platform, { spawnFn = spawn, env = process.env } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (platform === 'win32') {
    try {
      const killer = spawnFn(taskkillExePath(env), ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer?.on?.('error', () => {});
      killer?.unref?.();
    } catch {}
    return;
  }
  // POSIX: detached:true 启动，向负 pid 进程组发 SIGTERM 并在 150ms 后 SIGKILL 兜底，确保孙进程一并终止
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  try { process.kill(pid, 'SIGTERM'); } catch {}
  const t = setTimeout(() => {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }, 150);
  t.unref?.();
}

/**
 * 构造并清洗 claude doctor 子进程环境变量：
 * - 支持传入自定义 env（env !== process.env 时与 baseCleanEnv 一致合并）；
 * - 跨平台处理 Windows 环境变量名大小写不敏感（剔除全部 CLAUDE_CONFIG_DIR 变体，任一非空非法值置 configDirSanitized=true；
 *   仅空串维持 false；仅存在合法绝对路径时以规范键 CLAUDE_CONFIG_DIR 保留）。
 */
export function prepareDoctorChildEnv({
  env = process.env,
  platform = process.platform,
  baseCleanEnv = cleanChildEnv(),
} = {}) {
  const childEnv = { ...(baseCleanEnv && typeof baseCleanEnv === 'object' ? baseCleanEnv : {}) };
  if (env && typeof env === 'object' && env !== process.env) {
    // 同步调用方注入的 CLAUDE_CONFIG_DIR 变体（先清空 baseCleanEnv 中所有大小写变体，避免进程环境污染注入 env）
    for (const [k] of findEnvKeyEntries(childEnv, 'CLAUDE_CONFIG_DIR', platform)) {
      delete childEnv[k];
    }
    for (const [k, v] of findEnvKeyEntries(env, 'CLAUDE_CONFIG_DIR', platform)) {
      if (v !== undefined) childEnv[k] = v;
    }
  }

  const matched = findEnvKeyEntries(childEnv, 'CLAUDE_CONFIG_DIR', platform);
  for (const [k] of matched) delete childEnv[k];

  let configDirSanitized = false;
  const nonEmpty = matched.filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (nonEmpty.length > 0) {
    const hasInvalid = nonEmpty.some(([, v]) => typeof v !== 'string' || !isStrictAbsolutePath(v, platform));
    if (hasInvalid) {
      configDirSanitized = true;
    } else {
      const exact = nonEmpty.find(([k]) => k === 'CLAUDE_CONFIG_DIR');
      childEnv.CLAUDE_CONFIG_DIR = exact ? exact[1] : nonEmpty[0][1];
    }
  }
  return { childEnv, configDirSanitized };
}

export function maskHomeInMessage(msg, home, platform = process.platform) {
  if (typeof msg !== 'string' || !msg) return '';
  if (typeof home !== 'string' || !home) return msg;
  const cleanHome = platform === 'win32'
    ? stripWin32Prefix(home).replace(/[/\\]+$/, '')
    : (home.length > 1 ? home.replace(/\/+$/, '') : home);
  if (!cleanHome) return msg;
  let pattern = cleanHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (platform === 'win32') {
    pattern = pattern.replace(/(?:\\\\|\/)+/g, '[\\\\/]');
  }
  const re = new RegExp(pattern, platform === 'win32' ? 'gi' : 'g');
  return msg.replace(re, '~');
}

const doctorInFlight = new Map(); // runKey -> Promise<{ status, body }>

export async function runClaudeDoctor({
  cwd,
  env = process.env,
  home = homedir(),
  platform = process.platform,
} = {}) {
  const cli = resolveClaude();
  if (!cli?.path) {
    return {
      status: 503,
      body: { code: 'CLI_UNAVAILABLE', error: '未找到可用的 Claude Code CLI，请先在环境检查中安装' },
    };
  }

  let realCwd = null;
  if (cwd !== undefined) {
    const cwdCheck = await validateOptionalCwd(cwd, { home, platform });
    if (!cwdCheck.ok) {
      return { status: cwdCheck.status, body: { code: cwdCheck.code, error: cwdCheck.error } };
    }
    realCwd = cwdCheck.realCwd;

    const trusted = await isWorkspaceTrusted(realCwd, { platform });
    if (!trusted) {
      return {
        status: 403,
        body: { code: 'UNTRUSTED_WORKSPACE', error: '目标工作区尚未信任，拒绝在此目录运行 claude doctor' },
      };
    }

    const cfgCheck = await inspectClaudeConfigDir({ env, home, platform });
    if (cfgCheck.issues.length > 0) {
      return {
        status: 409,
        body: {
          code: 'UNSAFE_CLAUDE_CONFIG_DIR',
          error: '检测到非法 CLAUDE_CONFIG_DIR 配置，为防止 claude doctor 在工作区创建异常字面目录，已拒绝带工作区执行；请先修复 CLAUDE_CONFIG_DIR 或取消勾选工作区后重试',
          issues: cfgCheck.issues,
        },
      };
    }
  }

  const runKey = realCwd ? normalizeDirKey(realCwd, platform) : '__neutral__';
  if (doctorInFlight.has(runKey)) {
    return doctorInFlight.get(runKey);
  }
  if (doctorInFlight.size >= DOCTOR_MAX_CONCURRENCY) {
    return {
      status: 429,
      body: { code: 'DOCTOR_BUSY', error: '当前已有多个 claude doctor 诊断正在执行，请稍后再试' },
    };
  }

  const job = (async () => {
    let tmpDir = null;
    const startedAt = Date.now();
    try {
      let runCwd = realCwd;
      if (!runCwd) {
        const base = ownDir('doctor-runs');
        tmpDir = await fsp.mkdtemp(path.join(base, 'run-'));
        if (platform !== 'win32') {
          try { await fsp.chmod(tmpDir, 0o700); } catch {}
        }
        runCwd = tmpDir;
      }

      const { childEnv, configDirSanitized } = prepareDoctorChildEnv({ env, platform });

      const timeoutMs = resolveDoctorTimeoutMs(env);
      const spec = claudeExecSpec(cli.path, ['doctor'], platform);

      const execRes = await new Promise((resolve) => {
        let settled = false;
        let timedOut = false;
        let totalBytes = 0;
        let capTruncated = false;
        const outChunks = [];
        const errChunks = [];

        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };

        let child;
        try {
          child = spawn(spec.file, spec.args, {
            cwd: runCwd,
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            detached: platform !== 'win32',
            ...spec.opts,
          });
        } catch (err) {
          finish({ spawnError: err });
          return;
        }

        const collect = (chunks) => (chunk) => {
          if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(String(chunk), 'utf8');
          if (totalBytes >= DOCTOR_MAX_BYTES) {
            capTruncated = true;
            return;
          }
          const remain = DOCTOR_MAX_BYTES - totalBytes;
          if (chunk.length > remain) {
            chunks.push(chunk.subarray(0, remain));
            totalBytes = DOCTOR_MAX_BYTES;
            capTruncated = true;
          } else {
            chunks.push(chunk);
            totalBytes += chunk.length;
          }
        };

        child.stdout?.on('data', collect(outChunks));
        child.stderr?.on('data', collect(errChunks));

        const timer = setTimeout(() => {
          timedOut = true;
          killDoctorTree(child.pid, platform, { env });
          finish({
            timedOut: true,
            exitCode: null,
            signal: 'SIGKILL',
            stdout: decodeUtf8TrimTail(Buffer.concat(outChunks)),
            stderr: decodeUtf8TrimTail(Buffer.concat(errChunks)),
            truncated: capTruncated,
          });
        }, timeoutMs);
        timer.unref?.();

        child.once('error', (err) => {
          finish({ spawnError: err });
        });
        child.once('close', (code, signal) => {
          if (timedOut) return;
          finish({
            timedOut: false,
            exitCode: Number.isInteger(code) ? code : null,
            signal: signal || null,
            stdout: decodeUtf8TrimTail(Buffer.concat(outChunks)),
            stderr: decodeUtf8TrimTail(Buffer.concat(errChunks)),
            truncated: capTruncated,
          });
        });
      });

      const durationMs = Math.max(0, Date.now() - startedAt);

      if (execRes.spawnError) {
        if (execRes.spawnError.code === 'ENOENT') {
          return { status: 503, body: { code: 'CLI_UNAVAILABLE', error: '无法启动 Claude Code CLI（可执行文件不存在）' } };
        }
        const safeSpawnErr = cleanText(
          maskHomeInMessage(sanitizeDoctorText(String(execRes.spawnError.message || '启动 claude doctor 失败')), home, platform),
          300,
        ) || '启动 claude doctor 失败';
        return {
          status: 502,
          body: {
            code: 'DOCTOR_FAILED',
            error: safeSpawnErr,
            exitCode: null,
            signal: null,
            rawOutput: '',
            truncated: false,
            durationMs,
          },
        };
      }

      if (execRes.timedOut) {
        return {
          status: 504,
          body: {
            code: 'DOCTOR_TIMEOUT',
            error: `claude doctor 执行超时（超过 ${Math.round(resolveDoctorTimeoutMs(env) / 1000)} 秒），已中止子进程`,
            durationMs,
          },
        };
      }

      const parsed = parseDoctorOutput(execRes.stdout, execRes.stderr, { truncated: execRes.truncated });
      const failed = (execRes.exitCode !== 0 || execRes.signal !== null) && !parsed.hasValidReport;
      if (failed) {
        const combinedRaw = parsed.rawOutput || parsed.stderrSummary || '';
        const errMsg = parsed.stderrSummary
          || (parsed.rawOutput ? sliceCodePointsSafe(parsed.rawOutput.trim().split('\n')[0] || '', 300) : '')
          || `claude doctor 异常退出（exitCode=${execRes.exitCode ?? 'null'}）`;
        return {
          status: 502,
          body: {
            code: 'DOCTOR_FAILED',
            error: errMsg,
            exitCode: execRes.exitCode,
            signal: execRes.signal,
            rawOutput: combinedRaw,
            truncated: parsed.truncated,
            durationMs,
          },
        };
      }

      return {
        status: 200,
        body: {
          ok: true,
          exitCode: execRes.exitCode ?? 0,
          durationMs,
          truncated: parsed.truncated,
          configDirSanitized,
          stderrSummary: parsed.stderrSummary,
          summary: parsed.summary,
          connectivity: parsed.connectivity,
          invalidSettings: parsed.invalidSettings,
          ruleWarnings: parsed.ruleWarnings,
          warnings: parsed.warnings,
          remoteControl: parsed.remoteControl,
          machine: parsed.machine,
          rawOutput: parsed.rawOutput,
        },
      };
    } finally {
      if (tmpDir) {
        await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
      }
    }
  })();

  doctorInFlight.set(runKey, job);
  try {
    return await job;
  } finally {
    if (doctorInFlight.get(runKey) === job) doctorInFlight.delete(runKey);
  }
}
