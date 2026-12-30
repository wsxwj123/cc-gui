import { Router } from 'express';
import { updateClaudeConfig, workspaceTrustGate } from '../services/workspace-trust.js';
import { gitIn, gitInitNewEmptyDir } from '../services/launch-gate.js';
import { readFile, writeFile, mkdir, copyFile, unlink, readdir, rename, chmod, stat as statAsync, lstat as lstatAsync, rm as rmAsync } from 'fs/promises';
import { existsSync, realpathSync } from 'fs';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import path, { join, isAbsolute, dirname } from 'path';
import { homedir } from 'os';
import { randomUUID } from 'crypto';
import { computeProviderFingerprint, normalizeProviderBase } from '../utils/provider-env.js';
import { checkWorkspacePath, checkFileInsideDir, isPathInside, resolveProjectDirName, statWithin, isWindowsNetworkPath, stripWin32LongPrefix, realpathNative, realpathWithinLimit } from '../utils/safe-path.js';
import { isLocalReq } from '../services/auth.js';
import { isRemoteSensitiveHomePath, isTunnelRestrictedRead } from '../services/local-only-gate.js';
import { maskHomePath, maskHomeInMessage } from '../services/diagnostics.js';
import { redactSettingsForTunnel } from '../utils/diagnostic-bundle.js';
import { classifyGitInitError } from './git.js';
import { parseAvatar, sanitizeAvatar, AVATAR_FILE_RE } from '../utils/avatar.js';
import { createConnection } from 'node:net';
import { startOpenAIProxy, setOpenAIUpstream, getProxyPort, resolveConfiguredOpenAIProxyPort } from '../services/openai-proxy.js';
import { startAnthropicProxy, setAnthropicUpstream, getAnthropicProxyPort, resolveConfiguredAnthropicProxyPort } from '../services/anthropic-proxy.js';
import { cancelAllPredicts } from '../services/input-predict.js';
import {
  startGeminiProxy, setGeminiUpstream, getGeminiProxyPort, resolveConfiguredGeminiProxyPort,
  fetchGeminiWithAuthFallback, invalidateGeminiAuthCache,
} from '../services/gemini-proxy.js';
import {
  hasQueryOrHashInBaseURL, normalizeGeminiBaseURL, validateGeminiBareModel,
  buildGeminiEndpointURL, buildGeminiRequestHeaders, isOpenAIEndingBaseURL,
} from '../utils/gemini-compat.js';
import { finalizeMessage, readCapped } from '../utils/upstream-errors.js';
import {
  ApiKeyPool, MAX_BACKUP_KEYS, KEY_POOL_STRATEGIES,
  cleanPoolKey, cleanKeyLabel, isValidKeySlotId, sha256Hex, computePoolCredHash,
  maskApiKey, normalizeEndpointOrigin,
} from '../utils/api-key-pool.js';
import { isOfficialAnthropic, isClaudeModel, readClaudeSettingsForWrite } from '../services/model-resolver.js';
import { applyCatalogPrefill, catalogPrefillEntry } from '../utils/model-capabilities.js';
import { resolveFetchTarget, KEY_URL_MISMATCH_MSG, KEY_URL_MISMATCH_TEST_MSG } from '../utils/fetch-target.js';
import { fetchFollowSameOriginOnce, redirectRefusedMessage } from '../utils/probe-fetch.js';
import { stripBaseURL } from '../utils/image-url.js';
import { redactKey } from '../utils/image-protocols.js';
import { updatePrefs, loadPrefs, readThirdPartyAutoSync, unhideProjectInPrefs } from './prefs.js';
import { broadcast } from '../broadcast.js';
import {
  buildAutoAuditStatus, isUnusableAuditor, normalizeAuditModelName, hasAnyTier, auditModelOverrideEntry,
} from '../services/auto-audit.js';
import {
  SNAPSHOT_ENV_KEY, TOOL_SEARCH_ENV_KEY, PROMPT_CACHE_MODES,
  normalizePromptCacheMode, resolvePromptCacheOn, applyPromptCacheEnv, cliSupportsSnapshotFlag,
  MCP_NONBLOCKING_ENV_KEY, promptCacheMemoEquals, snapshotFlagOn,
} from '../utils/prompt-cache-env.js';
import { resolveClaude, resolveSdkClaude } from '../utils/claude-resolver.js';
import { readOfficialModels } from '../utils/cli-official.js';
import { checkQuotaConfig, sameHostURL, classifyProviderQuota } from '../services/provider-quota.js';

// r353: 自定义 Provider 变更通知钩子（依赖反转供 routes/provider-quota.js 注册清槽/清在途，避免循环导入）
const customProviderChangedHooks = new Set();
export function registerCustomProviderChangedHook(fn) {
  if (typeof fn !== 'function') return () => {};
  customProviderChangedHooks.add(fn);
  return () => { customProviderChangedHooks.delete(fn); };
}
function notifyCustomProviderChanged(providerId) {
  for (const hook of [...customProviderChangedHooks]) {
    try { hook(providerId); } catch {}
  }
}
// r126:GUI 配置 json 的守卫读写 —— 读不出(半写 / 损坏)就不许写、首读先备份、修好即恢复(BRIEF-r126)。
import { readJsonGuarded, assertWritable, corruptWarning, isConfigGuardError, sendConfigGuardError } from '../utils/guarded-json.js';
import { revealInFileManager } from '../utils/reveal-path.js';
import { atomicWriteJson } from '../utils/atomic-json.js';
import { withSettingsWriteLock } from '../utils/settings-lock.js';
import { isSafeAlwaysAllowRule } from '../utils/permission-rules.js';
import { requestTraceStore } from '../utils/request-trace.js';

const PLACEHOLDER_PROXY_TOKENS = new Set([
  'sk-openai-proxy',
  'sk-anthropic-proxy',
  'sk-cgui-anthropic-proxy',
  'sk-gemini-proxy',
]);
const SENSITIVE_ENV_KEY_RE = /(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|PASSWORD|TOKEN)$/i;

let customProviderSecrets = [];
let customProviderLabels = [];
let settingsEnvSecrets = [];
let ccSwitchSecrets = [];

function addSecretIfValid(out, val) {
  if (typeof val !== 'string') return;
  const trimmed = val.trim();
  if (trimmed.length < 4 || PLACEHOLDER_PROXY_TOKENS.has(trimmed)) return;
  out.add(trimmed);
}

function extractSecretsFromEnvObj(envObj, out) {
  if (!envObj || typeof envObj !== 'object' || Array.isArray(envObj)) return;
  for (const [k, v] of Object.entries(envObj)) {
    if (SENSITIVE_ENV_KEY_RE.test(k)) addSecretIfValid(out, v);
  }
}

function refreshConfiguredProviderSecrets(list) {
  const outSecrets = new Set();
  const outLabels = new Set();
  for (const p of (Array.isArray(list) ? list : [])) {
    if (!p || typeof p !== 'object') continue;
    addSecretIfValid(outSecrets, p.apiKey);
    addSecretIfValid(outSecrets, p.authToken);
    addSecretIfValid(outSecrets, p.quotaKey);
    if (Array.isArray(p.apiKeys)) {
      for (const slot of p.apiKeys) {
        if (!slot || typeof slot !== 'object') continue;
        addSecretIfValid(outSecrets, slot.key);
        addSecretIfValid(outLabels, slot.label);
      }
    }
  }
  customProviderSecrets = Array.from(outSecrets);
  customProviderLabels = Array.from(outLabels);
}

function refreshSettingsEnvSecrets(settingsObj) {
  const out = new Set();
  if (settingsObj && typeof settingsObj === 'object' && !Array.isArray(settingsObj)) {
    extractSecretsFromEnvObj(settingsObj.env, out);
  }
  settingsEnvSecrets = Array.from(out);
}

function extractCcSwitchConfigSecrets(rawConfig, out) {
  let d;
  try { d = JSON.parse(rawConfig); } catch { return; }
  if (!d || typeof d !== 'object') return;
  extractSecretsFromEnvObj(d.env, out);
  addSecretIfValid(out, d.apiKey);
  addSecretIfValid(out, d.api_key);
  addSecretIfValid(out, d.authToken);
  addSecretIfValid(out, d.auth_token);
  if (d.options && typeof d.options === 'object') {
    addSecretIfValid(out, d.options.apiKey);
    addSecretIfValid(out, d.options.api_key);
    addSecretIfValid(out, d.options.authToken);
    addSecretIfValid(out, d.options.auth_token);
  }
}

requestTraceStore.registerSecretProvider('configured-providers', () => [
  ...customProviderSecrets,
  ...settingsEnvSecrets,
  ...ccSwitchSecrets,
], { kind: 'secret' });
requestTraceStore.registerSecretProvider('configured-provider-labels', () => customProviderLabels, { kind: 'label' });

let defaultWarmupPromise = null;

/**
 * r333: 主动只读异步预热全池敏感凭据与密钥备注快照（零写盘、失败静默降级）。
 * 覆盖：custom-providers.json（含停用备用 Key 与备注 label）、settings.json（兼容 CLAUDE_CONFIG_DIR）env 凭据、cc-switch.db 服务商密钥。
 * 默认无参调用复用单飞 Promise，防止模块微任务与 server/index.js 启动链重复起 sqlite3。
 */
export async function warmupTraceSecrets(opts = null) {
  const isDefaultCall = !opts || (opts.customProvidersPath === undefined && opts.settingsPath === undefined && opts.ccSwitchDbPath === undefined);
  if (isDefaultCall && defaultWarmupPromise) return defaultWarmupPromise;

  const customProvidersPath = opts?.customProvidersPath ?? CUSTOM_PROVIDERS_PATH;
  const settingsPath = opts?.settingsPath ?? resolveSettingsPath();
  const ccSwitchDbPath = opts?.ccSwitchDbPath ?? CC_SWITCH_DB;

  const task = (async () => {
    await Promise.all([
      // 1. custom-providers.json（纯只读，不触发写盘或损坏备份）
      (async () => {
        try {
          const raw = await readFile(customProvidersPath, 'utf-8');
          const parsed = JSON.parse(String(raw || '').replace(/^\uFEFF/, ''));
          if (Array.isArray(parsed)) refreshConfiguredProviderSecrets(parsed);
        } catch { /* ENOENT / 解析失败静默跳过 */ }
      })(),
      // 2. settings.json env 凭据（按 resolveSettingsPath 兼容 CLAUDE_CONFIG_DIR）
      (async () => {
        try {
          const raw = await readFile(settingsPath, 'utf-8');
          const parsed = JSON.parse(String(raw || '').replace(/^\uFEFF/, ''));
          refreshSettingsEnvSecrets(parsed);
        } catch { /* ENOENT / 解析失败静默跳过 */ }
      })(),
      // 3. cc-switch.db 服务商密钥（仅数据库文件存在时只读查询）
      (async () => {
        try {
          if (!existsSync(ccSwitchDbPath)) return;
          const { stdout } = await execFileP(
            'sqlite3',
            ['-json', '-readonly', ccSwitchDbPath, 'SELECT settings_config FROM providers'],
            { timeout: 5000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
          );
          const rows = stdout.trim() ? JSON.parse(stdout.trim()) : [];
          const out = new Set();
          for (const row of (Array.isArray(rows) ? rows : [])) {
            if (typeof row?.settings_config === 'string') {
              extractCcSwitchConfigSecrets(row.settings_config, out);
            }
          }
          ccSwitchSecrets = Array.from(out);
        } catch { /* 无 sqlite3 / 锁 / 表不存在时静默跳过 */ }
      })(),
    ]);
    return {
      customCount: customProviderSecrets.length,
      labelCount: customProviderLabels.length,
      settingsCount: settingsEnvSecrets.length,
      ccSwitchCount: ccSwitchSecrets.length,
    };
  })();

  if (isDefaultCall) {
    defaultWarmupPromise = task;
    task.finally(() => { if (defaultWarmupPromise === task) defaultWarmupPromise = null; });
  }
  return task;
}
import {
  PERMISSION_RULE_LISTS,
  MAX_RULES_PER_LIST,
  isPlainObject,
  hasProtoPollutionKey,
  isValidRuleList,
  validatePermissionRule,
  validatePermissionsPatch,
} from '../utils/permission-rule-validate.js';
import { resolveEffectiveConfigDir } from '../services/diagnostics.js';
import { revokeAllAutoDenialState } from '../services/auto-denial.js';
import { dropAllAutoDenials } from './permissions.js';

const execFileP = promisify(execFile);
const CC_SWITCH_DB = join(homedir(), '.cc-switch', 'cc-switch.db');
// r126:写路由 catch 的统一出口 —— 配置守卫错误回 409 { error, code:'CONFIG_CORRUPT', file, backup },其余照旧 500。
const sendRouteError = (res, err) => (isConfigGuardError(err) ? sendConfigGuardError(res, err) : res.status(500).json({ error: err.message }));

const router = Router();
const SETTINGS_PATH = join(homedir(), '.claude', 'settings.json');
const parseJsonStripBom = (raw) => JSON.parse(String(raw || '').replace(/^\uFEFF/, ''));

export function resolveSettingsPath(env = process.env, home = homedir(), platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return pathApi.join(resolveEffectiveConfigDir(env, home, platform), 'settings.json');
}

export function enqueueSettingsWrite(fn) {
  return withSettingsWriteLock(fn);
}

/**
 * 写盘前严格读取 settings.json：
 * - 仅 ENOENT 按空对象 {} 处理；
 * - 其余读取失败（EACCES / EISDIR / ELOOP / ENOTDIR 等）抛 409 CONFIG_UNREADABLE；
 * - 空文件、非法 JSON 或顶层非纯对象抛 409 CONFIG_CORRUPT，原文件逐字节不动。
 */
export async function readSettingsFileForWrite(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf-8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { existed: false, data: {} };
    const e = new Error('settings.json 无法读取，拒绝写入以免覆盖，请检查文件权限或路径状态');
    e.status = 409;
    e.code = 'CONFIG_UNREADABLE';
    throw e;
  }
  const stripped = String(raw || '').replace(/^\uFEFF/, '');
  if (!stripped.trim()) {
    const e = new Error('settings.json 为空或已损坏，拒绝写入以免覆盖，请先手动修复');
    e.status = 409;
    e.code = 'CONFIG_CORRUPT';
    throw e;
  }
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    const e = new Error('settings.json JSON 语法损坏，拒绝写入以免覆盖，请先手动修复');
    e.status = 409;
    e.code = 'CONFIG_CORRUPT';
    throw e;
  }
  if (!isPlainObject(parsed)) {
    const e = new Error('settings.json 顶层不是 JSON 对象，拒绝写入以免覆盖，请先手动修复');
    e.status = 409;
    e.code = 'CONFIG_CORRUPT';
    throw e;
  }
  return { existed: true, data: parsed };
}

export { withSettingsWriteLock };

/**
 * r316: 在全局串行写锁下，将精确权限规则去重追加写入用户级 settings.json 的 permissions.allow。
 * 写盘前逐条执行安全底线校验（拒绝宽泛/畸形/受保护路径规则）；
 * 文件不存在时安全初始化新建；存在但 JSON 损坏时抛 409 SETTINGS_CORRUPTED（原文件逐字节不变，读盘前剥离 UTF-8 BOM）；
 * 零增量（规则已全部存在）时短路返回，不写盘也不置位自写标记；
 * 存在且有增量时滚动备份并复用 atomicWriteJson 原子落盘，随后触发自写权限通知豁免无谓冷启。
 */
export async function appendUserAllowRules(
  ruleStrings,
  { settingsPath = SETTINGS_PATH, onSelfPermWrite = null, home = homedir(), cwd = null } = {},
) {
  const normalized = Array.isArray(ruleStrings)
    ? [...new Set(ruleStrings.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim()))]
    : [];
  if (!normalized.length) return { rules: [], added: [] };
  for (const rule of normalized) {
    if (!isSafeAlwaysAllowRule(rule, { home, cwd })) {
      const err = new Error(`拒绝写入不安全或格式非法的永久权限规则：${rule}`);
      err.status = 409;
      err.code = 'ALWAYS_ALLOW_SUPPRESSED';
      throw err;
    }
  }
  return withSettingsWriteLock(async () => {
    let existed = false;
    let data = {};
    try {
      const raw = await readFile(settingsPath, 'utf-8');
      existed = true;
      let parsed;
      try {
        parsed = parseJsonStripBom(raw);
      } catch {
        const err = new Error('settings.json 已损坏（非法 JSON），拒绝写入永久权限规则，请先手动修复');
        err.status = 409;
        err.code = 'SETTINGS_CORRUPTED';
        throw err;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const err = new Error('settings.json 已损坏（非法 JSON），拒绝写入永久权限规则，请先手动修复');
        err.status = 409;
        err.code = 'SETTINGS_CORRUPTED';
        throw err;
      }
      data = parsed;
    } catch (err) {
      if (err?.code === 'SETTINGS_CORRUPTED') throw err;
      if (err?.code !== 'ENOENT') throw err;
      existed = false;
      data = {};
    }
    const perms = (data.permissions && typeof data.permissions === 'object' && !Array.isArray(data.permissions))
      ? { ...data.permissions }
      : {};
    const existingAllow = Array.isArray(perms.allow) ? perms.allow.filter((r) => typeof r === 'string') : [];
    const allowSet = new Set(existingAllow);
    const added = [];
    for (const rule of normalized) {
      if (!allowSet.has(rule)) {
        allowSet.add(rule);
        existingAllow.push(rule);
        added.push(rule);
      }
    }
    if (existed && added.length === 0) {
      return { rules: normalized, added: [], allow: existingAllow };
    }
    perms.allow = existingAllow;
    const next = { ...data, permissions: perms };
    if (existed && settingsPath === SETTINGS_PATH) {
      await backupSettings(new Date().toISOString().replace(/[:.]/g, '-'));
    }
    await atomicWriteJson(settingsPath, next);
    if (settingsPath === SETTINGS_PATH && typeof onSelfPermWrite === 'function') {
      try { onSelfPermWrite(); } catch {}
    }
    return { rules: normalized, added, allow: existingAllow };
  });
}

// BK-8:每次 provider 切换都会备份 settings.json 到 .${ts}.bak。备份后清理旧的,
// 只保留最近 KEEP 个,避免频繁切 provider 在 ~/.claude/ 无限堆积 .bak 文件。
// CQ批次4:用户反馈 5 个还是太多(切换频繁),降到 3 个——回退基本只会用到最近一两份。
// 2026-12-04:用户定「程序生成与手工备份一律只留最近 2 份」,降到 2 个(下次切换供应商时先新备份一份,再删到只剩最近 2 份)。
const SETTINGS_BAK_KEEP = 2;
async function backupSettings(ts) {
  await copyFile(SETTINGS_PATH, `${SETTINGS_PATH}.${ts}.bak`).catch(() => {});
  try {
    const dir = join(homedir(), '.claude');
    const baks = (await readdir(dir))
      .filter((f) => f.startsWith('settings.json.') && f.endsWith('.bak'))
      .sort(); // 时间戳前缀字典序 = 时间序
    for (const old of baks.slice(0, Math.max(0, baks.length - SETTINGS_BAK_KEEP))) {
      await unlink(join(dir, old)).catch(() => {});
    }
  } catch {}
}
// r78:provider 头像里"上传/抓取落地"那一形态的文件目录。目录常量与删除口放在
// 本文件 —— provider 记录的生死归这里管(删 provider / 换头像都要顺手清文件);
// HTTP 路由在 routes/avatars.js 单向 import 本文件,不成环。
export const AVATAR_DIR = join(homedir(), '.claude-gui', 'avatars');
/** 文件名 → 绝对路径;名字非白名单或算出的路径不在目录内(防穿越)则 null。 */
export function avatarFilePath(name) {
  if (typeof name !== 'string' || !AVATAR_FILE_RE.test(name)) return null;
  const full = join(AVATAR_DIR, name);
  return isPathInside(full, AVATAR_DIR) ? full : null;
}
/**
 * 入库前的头像校验:合法返回原值,否则 null(= 不写 / 清除)。
 * file 形态再核实文件真在库里 —— 否则前端可以把任意串当文件名塞进字段。
 */
function acceptAvatar(v) {
  const av = sanitizeAvatar(v);
  if (!av) return null;
  const parsed = parseAvatar(av);
  if (parsed.kind === 'file') {
    const full = avatarFilePath(parsed.value);
    if (!full || !existsSync(full)) return null;
  }
  return av;
}

/** 删掉某个 avatar 值对应的文件(只对 file 形态有意义,best-effort)。 */
export async function deleteAvatarFile(avatar) {
  const parsed = parseAvatar(avatar);
  if (parsed?.kind !== 'file') return;
  const full = avatarFilePath(parsed.value);
  if (full) await unlink(full).catch(() => {});
}

const PROJECTS_DIR = join(homedir(), '.claude', 'projects');
// Remembers which OpenAI-format provider is active so the proxy upstream can be
// re-established after a server restart (only the provider id — never the key).
const OPENAI_ACTIVE_PATH = join(homedir(), '.claude-gui', 'openai-active.json');
// Marks an active Anthropic-format third-party provider routed through the local
// anthropic passthrough proxy (so the subscription OAuth token can't poison it).
// Stores only id/name/baseURL/model — never the token (re-read on restart).
const ANTHROPIC_ACTIVE_PATH = join(homedir(), '.claude-gui', 'anthropic-active.json');
// r328b: Marks an active native Gemini provider routed through gemini-proxy (8790).
const GEMINI_ACTIVE_PATH = join(homedir(), '.claude-gui', 'gemini-active.json');
const isValidProviderType = (t) => t === 'openai' || t === 'anthropic' || t === 'gemini';
const GEMINI_QUERY_HASH_ERR = 'Gemini 原生协议 baseURL 不得包含查询参数（?）或片段（#），API Key 只能通过请求头发送';
const GEMINI_OPENAI_SUFFIX_HINT = '注意：Base URL 以 /openai 结尾，Gemini 原生协议通常应去掉 /openai 后缀（例如 https://generativelanguage.googleapis.com/v1beta）。';
const GEMINI_MODELS_MAX_PAGES = 5;
const GEMINI_MODELS_PAGE_MAX_BYTES = 2 * 1024 * 1024;
const GEMINI_MODELS_TOTAL_TIMEOUT_MS = 15_000;
const activePathForType = (t) => (t === 'openai' ? OPENAI_ACTIVE_PATH : (t === 'gemini' ? GEMINI_ACTIVE_PATH : ANTHROPIC_ACTIVE_PATH));
const clearUpstreamForType = (t) => {
  if (t === 'openai') setOpenAIUpstream(null);
  else if (t === 'gemini') setGeminiUpstream(null);
  else setAnthropicUpstream(null);
};

// isOfficialAnthropic(官方端点判据)/ isClaudeModel(claude 家族模型名判据)现由
// services/model-resolver.js 单一持有 —— 本文件的 provider 切换、model-resolver 的读取
// 自愈、PUT /api/model 的写入拒绝是同一条"外部模型名残留"防线的三层,判据必须同源,
// 各留一份副本迟早会漂。语义与调用处一字未改(见文件头 import)。

const PROVIDER_ENV_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'CLAUDE_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
  'ANTHROPIC_REASONING_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  // A(#50085): only the third-party switch paths re-set this to '0'. Listing it
  // here means every switch first strips it, so switching back to official/native
  // claude never leaves a stale CLAUDE_CODE_ATTRIBUTION_HEADER=0 behind.
  'CLAUDE_CODE_ATTRIBUTION_HEADER',
]);

function mergeProviderEnv(currentEnv = {}, providerEnv = {}) {
  const env = { ...currentEnv };
  for (const key of PROVIDER_ENV_KEYS) delete env[key];
  for (const [key, value] of Object.entries(providerEnv || {})) {
    if (PROVIDER_ENV_KEYS.has(key) && value != null && value !== '') env[key] = value;
  }
  return env;
}

// 只给读路径(GET 展示)用:读不出当 {}。r145 F1:要写回 settings.json 的路径一律改用
// readClaudeSettingsForWrite —— 存在但读不出 / 解析失败时抛 409、不写,不能把 {} 写回去冲掉 hooks 等。
async function readCurrentSettings() {
  try { return parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8')); }
  catch { return {}; }
}
// 全新机器(从未跑过 claude)没有 ~/.claude.json,终端交互式 claude 会进"首次引导向导"
// 强制官方 OAuth 登录——墙内直接撞地区屏蔽"不支持某些国家"(用户新机实报;cc-switch 无此
// 问题正是因为它写了这个标记)。第三方 provider 本就无需登录 → 切换成功后补
// hasCompletedOnboarding=true 跳过向导,终端 claude 直接用 settings env 凭证工作。
// 读-合-写只动这一个键;文件损坏(非 ENOENT)时不动,宁可保留用户数据。
// 仅第三方路径调用,官方订阅路径不写(登录流程由 CLI 自己管)。
async function ensureOnboardingFlag() {
  // r249a:写命令行配置统一走 updateClaudeConfig(与命令行同一把锁、锁内重读、临时文件 + rename);读不出时抛错 → 不写。
  try {
    await updateClaudeConfig((cur) => {
      if (cur.hasCompletedOnboarding === true) return false;
      cur.hasCompletedOnboarding = true;
      return true;
    });
  } catch {}
}
// Remembers the LAST provider switched via the GUI (claude or openai). CC Switch's
// own is_current flag never reflects a GUI switch (we only write settings.json,
// not its db), so GET /providers reads this marker to mark the right row current —
// otherwise the picker reverts to the stale db value every time it remounts.
const ACTIVE_PROVIDER_PATH = join(homedir(), '.claude-gui', 'active-provider.json');

// r126:带原因的读取。文件损坏时 id 为 null(与此前一致),另给 warning(结构化,GET /providers 的 warnings[] 用);
// 首读即在同目录留一份 .corrupt-<时间戳> 备份(guarded-json 按内容只备份一次)。
export async function readActiveProviderIdDetailed() {
  const r = await readJsonGuarded(ACTIVE_PROVIDER_PATH);
  const id = typeof r.value?.id === 'string' ? r.value.id : null;
  return { id, warning: corruptWarning(r) };
}
export async function readActiveProviderId() {
  try { return (await readActiveProviderIdDetailed()).id; } catch { return null; }
}

// r126:文件损坏 / 读不出时拒绝覆盖(抛 ConfigGuardError → 路由回 409);其余写失败仍如前静默。
async function writeActiveProviderId(id) {
  await assertWritable(ACTIVE_PROVIDER_PATH);
  try {
    await mkdir(join(homedir(), '.claude-gui'), { recursive: true });
    await writeFile(ACTIVE_PROVIDER_PATH, JSON.stringify({ id }));
  } catch {}
}

// ── 前缀缓存 env(r89 静态系统提示快照 + 关 ToolSearch;r90 MCP 阻塞连接)──────
// 语义与改动点见 utils/prompt-cache-env.js。三态偏好与 ENABLE_TOOL_SEARCH 备忘存
// prefs.json 的 promptCache 字段(服务端持有:provider 切换发生在服务端,localStorage 够不着)。
// 每条 provider 切换路径在写 settings.json 之前调 applyProviderPromptCache(env, thirdParty),
// 由它按类别写入/移除三个 env 键 —— 与 CLAUDE_CODE_ATTRIBUTION_HEADER 同一条通道。
async function readPromptCachePref() {
  try {
    const p = (await loadPrefs())?.promptCache;
    return {
      mode: normalizePromptCacheMode(p?.mode),
      memo: (p?.memo && typeof p.memo === 'object') ? p.memo : null,
    };
  } catch { return { mode: 'auto', memo: null }; }
}

async function applyProviderPromptCache(env, thirdParty) {
  const { mode, memo } = await readPromptCachePref();
  return applyPromptCacheWithMemo(env, resolvePromptCacheOn(mode, thirdParty), mode, memo);
}

// 「按开关改 env + 记账用户原值」的共用体。五条 provider 切换路径经
// applyProviderPromptCache 调它,r100 的启动重应用直接调它 —— 两条路径逐字同一段逻辑,
// 备忘记账不能省:漏记则用户原来的 ENABLE_TOOL_SEARCH / MCP_CONNECTION_NONBLOCKING
// 在切回官方时还不回去(applyPromptCacheEnv 的还原分支要求有备忘)。
async function applyPromptCacheWithMemo(env, on, mode, memo) {
  const nextMemo = applyPromptCacheEnv(env, on, memo);
  // 备忘无变化就不写 prefs(provider 切换很频繁,别每次都改 prefs.json)。
  if (!promptCacheMemoEquals(nextMemo, memo)) {
    await updatePrefs((prefs) => {
      prefs.promptCache = { ...(prefs.promptCache || {}), mode, memo: nextMemo };
    }).catch(() => {});
  }
  return env;
}

// settings.json 里三个键的实际取值(缺键 = null)。面板显示与 r100 的幂等比较共用。
function promptCacheKeys(env) {
  return {
    carvedSlate: env?.[SNAPSHOT_ENV_KEY] ?? null,
    toolSearch: env?.[TOOL_SEARCH_ENV_KEY] ?? null,
    mcpNonblocking: env?.[MCP_NONBLOCKING_ENV_KEY] ?? null,
  };
}
const PROMPT_CACHE_KEY_FIELDS = ['carvedSlate', 'toolSearch', 'mcpNonblocking'];

// 第三方判据必须与五条切换路径同源:用 isOfficialAnthropic 而不是"有没有 BASE_URL"。
// 二者在 baseURL=https://api.anthropic.com 的自定义 provider 上会打架 —— 切换时判官方
// (不写两个键),端点若按"有 BASE_URL"判第三方,mode=auto 就会把 CARVED_SLATE=1 +
// ENABLE_TOOL_SEARCH=false 写进官方配置,并把用户原来的 ENABLE_TOOL_SEARCH 冲掉。
function isThirdPartyEnv(env) {
  const base = env?.ANTHROPIC_BASE_URL || '';
  return !!base && !isOfficialAnthropic(base);
}

// r100:对**当前已激活**的 provider 重新应用一次缓存 env(服务启动时调一次)。
// r89 只在 provider 切换路径写这三个键 —— 升级前就切好第三方的用户升级后不会再切一次,
// settings.json 里始终没有这三个键,前缀每轮在系统提示动态段处断开(实测命中率停在 20–30%)。
// 幂等是硬要求:三个键已是目标值就不写文件、不备份 —— settings.json 的 mtime 进
// chatCompatKey,每次启动改 mtime = 每次启动强制冷启常驻进程。
// 只在「该开」时动手(第三方 + 偏好 auto/on):官方渠道或偏好 off 一律不写,启动重应用
// 是补写遗漏,不是清理用户配置。
export async function reapplyPromptCacheForActiveProvider({ reason = 'boot' } = {}) {
  return withSettingsWriteLock(async () => {
    let cur;
    try { cur = parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8')); }
    catch (e) { return { changed: false, reason: e?.code === 'ENOENT' ? 'no-settings' : 'unreadable' }; }
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return { changed: false, reason: 'unreadable' };
    const env = { ...(cur.env || {}) };
    const thirdParty = isThirdPartyEnv(env);
    const before = promptCacheKeys(env);
    const { mode, memo } = await readPromptCachePref();
    if (!resolvePromptCacheOn(mode, thirdParty)) {
      return { changed: false, thirdParty, keys: before, reason: 'not-applicable' };
    }
    await applyPromptCacheWithMemo(env, true, mode, memo);
    const keys = promptCacheKeys(env);
    if (PROMPT_CACHE_KEY_FIELDS.every((k) => before[k] === keys[k])) {
      return { changed: false, thirdParty, keys, reason: 'already-applied' };
    }
    // 与五条切换路径、PUT 同口径:直写 settings.json 前先备份(BK-8 的滚动 3 份)。
    await backupSettings(new Date().toISOString().replace(/[:.]/g, '-'));
    await atomicWriteJson(SETTINGS_PATH, { ...cur, env });
    return { changed: true, thirdParty, keys, reason };
  });
}

// GET/PUT 的公共响应体。cliSnapshotSupported=false 时前端要说明"当前 claude 版本不支持
// 系统提示快照,仅关闭 ToolSearch 生效"(chat.js 同样按这个探测结果决定加不加 flag)。
function promptCacheState(env, mode) {
  const thirdParty = isThirdPartyEnv(env);
  return {
    mode: normalizePromptCacheMode(mode), thirdParty,
    on: resolvePromptCacheOn(mode, thirdParty),
    snapshotEnv: env[SNAPSHOT_ENV_KEY] ?? null,
    toolSearchEnv: env[TOOL_SEARCH_ENV_KEY] ?? null,
    mcpNonblockingEnv: env[MCP_NONBLOCKING_ENV_KEY] ?? null,
    // r100:面板直接显示 settings.json 的实际取值 —— 偏好(mode/on)是"应该是什么",
    // actual 是"现在是什么"。二者不符 = 这台机器上还没写进去(升级后没再切过 provider)。
    actual: promptCacheKeys(env),
    // 只作面板提示用;真正决定加不加 flag 的就是这个函数(chat.js spawn 处调的是同一个),
    // 入参也用同一个 resolveSdkClaude —— 显示"支持"而实际不加(或反过来)是最难查的那类不一致。
    cliSnapshotSupported: snapshotFlagOn(resolveSdkClaude(), true),
    // r106:不支持时的可行动指引按平台不同(Windows npm 装的要看包内 claude.exe 在不在),
    // 前端据此决定多说一句。navigator 在 Tauri WebView 里不可靠,一律用后端 process.platform。
    platform: process.platform,
  };
}

// GET /api/prompt-cache → { mode, on, thirdParty, snapshotEnv, toolSearchEnv, mcpNonblockingEnv,
//                            cliSnapshotSupported }
router.get('/prompt-cache', async (_req, res) => {
  const cur = await readCurrentSettings();
  const env = cur.env || {};
  res.json(promptCacheState(env, (await readPromptCachePref()).mode));
});

// PUT /api/prompt-cache { mode:'auto'|'on'|'off' } —— 存偏好并立刻按当前 provider 类别
// 应用到 settings.json(不必等下次切 provider)。settings.json mtime 变化会让常驻进程
// 在下一条消息重开,新 env 随之生效。
router.put('/prompt-cache', async (req, res) => {
  const mode = req.body?.mode;
  if (!PROMPT_CACHE_MODES.includes(mode)) return res.status(400).json({ error: 'mode 必须是 auto/on/off' });
  try {
    const out = await withSettingsWriteLock(async () => {
      // r145 F1:settings.json 损坏 / 读不出 → 409,偏好也不改(先于 updatePrefs)。
      const cur = await readClaudeSettingsForWrite();
      const env = { ...(cur.env || {}) };
      const { memo } = await readPromptCachePref();
      const nextMemo = applyPromptCacheEnv(env, resolvePromptCacheOn(mode, isThirdPartyEnv(env)), memo);
      await updatePrefs((prefs) => { prefs.promptCache = { mode, memo: nextMemo }; });
      // 与五条 provider 切换路径同口径:直写 settings.json 前先备份(BK-8 的滚动 3 份)。
      await backupSettings(new Date().toISOString().replace(/[:.]/g, '-'));
      await atomicWriteJson(SETTINGS_PATH, { ...cur, env });
      return promptCacheState(env, mode);
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    sendRouteError(res, err);
  }
});

// GUI-managed custom providers (Option A: isolated from cc-switch.db). Each:
// { id, name, type:'openai'|'anthropic', baseURL, apiKey, models[] }. apiKey is
// stored plaintext here (same trust level as cc-switch's own db) and NEVER
// returned by any GET — only used server-side at switch time.
const CUSTOM_PROVIDERS_PATH = join(homedir(), '.claude-gui', 'custom-providers.json');

// r16-4:可选的额度查询密钥 quotaKey。与 apiKey 同等对待 —— trim + 长度上限,只在
// 服务端使用,任何 GET 都只下发 hasQuotaKey 布尔,绝不回传明文。缺该字段 = 未配置。
const MAX_KEY_LEN = 4096;
// r16-4b(判官建议2):超长不再静默截断。截断后的密钥只会永远 401、且不给用户任何线索,
// 比明确报错更糟。返回 null = "提供了但非法",调用方回 400 并说明;'' = 未提供/空。
const cleanKey = (v) => {
  if (typeof v !== 'string') return '';
  const t = v.trim();
  return t.length > MAX_KEY_LEN ? null : t;
};

// r10-9:思考强度按模型自适应的数据层。存储形态(custom-providers.json)的 models 条目
// 兼容 string | {id, reasoning?:boolean, efforts?:string[]};读入口统一 normalize 成
// models: string[](全部既有消费点零改动)+ modelMeta: {[id]:{reasoning?,efforts?}},
// 写入口 denormalize 回混合条目落盘。全默认(reasoning≠false 且 efforts 全档/缺省)不留条目。
// r15-2:五档,不含 minimal —— 依据是本机 CLI 2.1.235 的 `claude --help`,`--effort` 只接受
// low/medium/high/xhigh/max(没有 minimal,也没有 none)。此前这里与 client 的 EFFORT_ORDER
// 各带一个 minimal,而真正下发的两处(chat.js VALID_EFFORTS / ChatInput EFFORT_LEVELS)都
// 没有:minimal 算得出来、显示不了、也传不过去。将来 CLI 支持了再一起加回。
export const EFFORT_LEVEL_IDS = ['low', 'medium', 'high', 'xhigh', 'max'];
export function normalizeProviderModels(rawModels) {
  const ids = [];
  const meta = {};
  for (const m of Array.isArray(rawModels) ? rawModels : []) {
    if (typeof m === 'string') { if (m.trim()) ids.push(m.trim()); continue; }
    if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id.trim()) continue;
    const id = m.id.trim();
    ids.push(id);
    const entry = {};
    if (m.reasoning === false) entry.reasoning = false;
    if (Array.isArray(m.efforts)) {
      const eff = [...new Set(m.efforts.filter((e) => EFFORT_LEVEL_IDS.includes(e)))];
      // 全选 = 等于不声明;空数组视为未声明(锁死全部档位应使用 reasoning:false 表达)
      if (eff.length && eff.length < EFFORT_LEVEL_IDS.length) entry.efforts = eff;
    }
    // r11-⑩:来源标记透传。'catalog'=目录自动预填(可被新目录/用户编辑覆盖);
    // 'user'=用户显式声明(含"回到全默认"的空声明墓碑条目——它有 source 键故被保留,
    // 用于压住目录预填);历史无 source 条目视同用户声明(它们全是手动配置的)。
    // r105:'table-variant'=变体 id 回退到基名命中的预填,与 'catalog' 同属机器所有,
    // 必须一并透传 —— 掉了 source 会让它变成"历史无 source 条目"=用户声明,从此不再刷新。
    // viaId(命中的基名)只对 table-variant 有意义,用于 UI 说明档位来源。
    if (m.source === 'catalog' || m.source === 'user' || m.source === 'table-variant') entry.source = m.source;
    if (entry.source === 'table-variant' && typeof m.viaId === 'string' && m.viaId.trim()) entry.viaId = m.viaId.trim();
    if (Object.keys(entry).length) meta[id] = entry;
  }
  return { ids, meta: Object.keys(meta).length ? meta : null };
}
export function denormalizeProviderModels(ids, meta) {
  const list = Array.isArray(ids) ? ids : [];
  if (!meta || typeof meta !== 'object') return list;
  return list.map((id) => (meta[id] ? { id, ...meta[id] } : id));
}
// 输入校验(POST/PUT 的 body.modelMeta):只留 models 内的 id,结构过 normalize 同一套规则。
export function sanitizeModelMeta(input, models) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const allowed = new Set(models || []);
  const { meta } = normalizeProviderModels(
    Object.entries(input)
      .filter(([id]) => allowed.has(id))
      .map(([id, v]) => ({ id, ...(v && typeof v === 'object' ? v : {}) })),
  );
  return meta;
}

// r125:带原因的读取。文件不存在 = 正常的空(warning 为 null);读不到 / 不是合法 JSON(半写、损坏)/
// 顶层不是数组 → 仍回空列表让调用方继续,但把原因交出去 —— 此前这些情况静默当成 [],自定义 provider
// 会从列表里"消失"而官方还在,用户看不出是文件坏了(TEST-PLAN P3-4 旁证)。原因文本不含文件内容。
// r126:改走 guarded-json —— 损坏时首读即备份(<原名>.corrupt-<时间戳>,同内容只一份)、原文件不动,并多给一个
// 结构化的 corruptWarning({ kind:'config-corrupt', file, message, backup })供 GET /providers 的 warnings[];
// warning 字符串(r125 契约)保留:损坏时为 corruptWarning.message(点名文件与备份路径)。
export async function readCustomProvidersDetailed() {
  const r = await readJsonGuarded(CUSTOM_PROVIDERS_PATH);
  if (r.missing) return { list: [], warning: null, corruptWarning: null };
  if (r.unreadable) return { list: [], warning: `custom-providers.json 读取失败：${r.error || '未知错误'}`, corruptWarning: null };
  if (r.corrupt) {
    const cw = corruptWarning(r);
    return { list: [], warning: cw.message, corruptWarning: cw };
  }
  const d = r.value;
  if (!Array.isArray(d)) return { list: [], warning: `custom-providers.json 顶层不是数组，自定义 provider 暂时读不到（${CUSTOM_PROVIDERS_PATH}）`, corruptWarning: null };
  // r10-9:读侧统一 normalize —— 下游一律拿到 string[] 的 models + 可选 modelMeta。
  const list = d.map((p) => {
    if (!p || !Array.isArray(p.models)) return p;
    const { ids, meta } = normalizeProviderModels(p.models);
    const next = { ...p, models: ids };
    if (meta) next.modelMeta = meta; else delete next.modelMeta;
    return next;
  });
  refreshConfiguredProviderSecrets(list);
  return { list, warning: null, corruptWarning: null };
}

// 既有调用方的形态不变(失败 = []),只是不再静默:同一原因只记一行日志,恢复后复位。
let lastCustomProvidersWarning = '';
export async function readCustomProviders() {
  const { list, warning } = await readCustomProvidersDetailed();
  if (warning) {
    if (warning !== lastCustomProvidersWarning) {
      lastCustomProvidersWarning = warning;
      console.warn(`[providers] ${warning}`);
    }
  } else {
    lastCustomProvidersWarning = '';
  }
  return list;
}

// 原子写 + 串行队列:并发 create/edit/delete 各自读-改-写,半截 writeFile 或互相
// 覆盖会丢 provider 条目。tmp 名带 uuid + rename 落地,写操作挂同一条 Promise 链
// (与 sessions.js writeJsonlAtomic 同模式,单文件只需一条链)。
// r26-H3:mode 0600 —— 文件里有明文 apiKey/quotaKey,默认 0644 等于同机其他用户可读
// (与 image.js atomicWriteProviders 同口径)。tmp 新建即 0600,rename 后权限跟随。
// r328: 内存 ApiKeyPool 注册表（与两路代理共享同一实例，使查询/重置端点与运行时故障态完全同步）
const customKeyPools = new Map();
function getOrCreateCustomPool(p) {
  if (!p || !p.id) return new ApiKeyPool({ primaryKey: p?.apiKey || '', apiKeys: p?.apiKeys || [], strategy: p?.keyPoolStrategy || 'failover' });
  const existing = customKeyPools.get(p.id);
  if (existing) return existing;
  const created = new ApiKeyPool({
    primaryKey: p.apiKey || '',
    apiKeys: Array.isArray(p.apiKeys) ? p.apiKeys : [],
    strategy: p.keyPoolStrategy || 'failover',
  });
  customKeyPools.set(p.id, created);
  return created;
}
function syncCustomPool(p) {
  if (!p || !p.id) return null;
  const existing = customKeyPools.get(p.id);
  if (existing) {
    existing.updateConfig({
      primaryKey: p.apiKey || '',
      apiKeys: Array.isArray(p.apiKeys) ? p.apiKeys : [],
      strategy: p.keyPoolStrategy || 'failover',
    });
    return existing;
  }
  return getOrCreateCustomPool(p);
}
function keyPoolFieldsOut(p) {
  const pool = getOrCreateCustomPool(p);
  return {
    keyMask: maskApiKey(p.apiKey || ''),
    keyPoolStrategy: p.keyPoolStrategy === 'round_robin' ? 'round_robin' : 'failover',
    keyPoolCount: pool.getEnabledCount(),
    ...(p.providerKind === 'ollama' ? { providerKind: 'ollama' } : {}),
    keyPool: pool.getSnapshot(),
  };
}
function validateProviderKeyPoolInput({ rawApiKey, rawApiKeys, rawStrategy, rawProviderKind, prev = null }) {
  let providerKind = prev?.providerKind === 'ollama' ? 'ollama' : undefined;
  if (rawProviderKind !== undefined) {
    if (rawProviderKind === null || rawProviderKind === '') {
      providerKind = undefined;
    } else if (rawProviderKind === 'ollama') {
      providerKind = 'ollama';
    } else {
      return { ok: false, status: 400, error: 'providerKind 仅支持 "ollama" 或省略' };
    }
  }

  let keyPoolStrategy = prev?.keyPoolStrategy === 'round_robin' ? 'round_robin' : 'failover';
  if (rawStrategy !== undefined && rawStrategy !== null && rawStrategy !== '') {
    if (typeof rawStrategy !== 'string' || !KEY_POOL_STRATEGIES.has(rawStrategy)) {
      return { ok: false, status: 400, error: 'keyPoolStrategy 必须是 failover 或 round_robin' };
    }
    keyPoolStrategy = rawStrategy;
  }

  let primaryKey = prev?.apiKey || '';
  let keptPrimary = Boolean(prev?.apiKey);
  if (!prev) {
    const res = cleanPoolKey(rawApiKey);
    if (!res.ok) return { ok: false, status: 400, error: res.error };
    primaryKey = res.value;
    keptPrimary = false;
  } else if (rawApiKey !== undefined) {
    if (typeof rawApiKey !== 'string') return { ok: false, status: 400, error: 'apiKey 必须是字符串' };
    if (rawApiKey.trim() === '') {
      primaryKey = prev.apiKey || '';
      keptPrimary = Boolean(prev.apiKey);
    } else {
      const res = cleanPoolKey(rawApiKey);
      if (!res.ok) return { ok: false, status: 400, error: res.error };
      primaryKey = res.value;
      keptPrimary = false;
    }
  }

  let nextApiKeys = Array.isArray(prev?.apiKeys) ? prev.apiKeys.map((k) => ({ ...k })) : [];
  let keptAnyBackup = Boolean(prev && nextApiKeys.some((k) => k && k.key));
  const hasExplicitApiKeys = rawApiKeys !== undefined;

  if (hasExplicitApiKeys) {
    // 先验类型与数量上限（停用槽位计入 19 上限），再做哈希与去重
    if (!Array.isArray(rawApiKeys)) {
      return { ok: false, status: 400, error: 'apiKeys 必须是数组' };
    }
    if (rawApiKeys.length > MAX_BACKUP_KEYS) {
      return { ok: false, status: 400, error: `备用 API Key 数量超过上限（最多 ${MAX_BACKUP_KEYS} 枚，含主 Key 总上限 20 枚）` };
    }
    const prevById = new Map((prev?.apiKeys || []).map((k) => [k.id, k]));
    const seenIds = new Set();
    nextApiKeys = [];
    keptAnyBackup = false;

    for (let i = 0; i < rawApiKeys.length; i += 1) {
      const item = rawApiKeys[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, status: 400, error: `备用密钥第 ${i + 1} 项格式非法` };
      }
      if (!isValidKeySlotId(item.id)) {
        return { ok: false, status: 400, error: `备用密钥第 ${i + 1} 项 id 非法（须为 1–64 位字母/数字/_/- 且不得为 primary）` };
      }
      if (seenIds.has(item.id)) {
        return { ok: false, status: 400, error: `备用密钥存在重复 id：${item.id}` };
      }
      seenIds.add(item.id);

      const labelRes = cleanKeyLabel(item.label);
      if (!labelRes.ok) return { ok: false, status: 400, error: labelRes.error };

      if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
        return { ok: false, status: 400, error: '备用密钥 enabled 必须是布尔值' };
      }
      const enabled = item.enabled !== false;

      let keyVal = '';
      if (item.key === undefined || item.key === null || (typeof item.key === 'string' && item.key.trim() === '')) {
        const prevSlot = prevById.get(item.id);
        if (!prevSlot || !prevSlot.key) {
          return { ok: false, status: 400, error: `备用密钥「${item.id}」缺少 key，且原配置中不存在该 id` };
        }
        keyVal = prevSlot.key;
        keptAnyBackup = true;
      } else {
        const kr = cleanPoolKey(item.key);
        if (!kr.ok) return { ok: false, status: 400, error: kr.error };
        if (!kr.value) {
          const prevSlot = prevById.get(item.id);
          if (!prevSlot || !prevSlot.key) {
            return { ok: false, status: 400, error: `备用密钥「${item.id}」缺少有效 key` };
          }
          keyVal = prevSlot.key;
          keptAnyBackup = true;
        } else {
          keyVal = kr.value;
        }
      }

      const outSlot = { id: item.id, key: keyVal, enabled };
      if (labelRes.value) outSlot.label = labelRes.value;
      nextApiKeys.push(outSlot);
    }
  }

  // 全量回填完成后再执行 SHA-256 去重（覆盖主 Key 与全部备用槽位；报错绝不回显任何原文）
  const seenHashes = new Set();
  if (primaryKey) {
    seenHashes.add(sha256Hex(primaryKey, 64));
  }
  for (const slot of nextApiKeys) {
    if (!slot.key) continue;
    const h = sha256Hex(slot.key, 64);
    if (seenHashes.has(h)) {
      return { ok: false, status: 400, error: '密钥池中存在重复的 API Key（含主 Key 与备用 Key），请移除重复项' };
    }
    seenHashes.add(h);
  }

  return {
    ok: true,
    primaryKey,
    apiKeys: nextApiKeys,
    hasExplicitApiKeys,
    keyPoolStrategy,
    providerKind,
    keptPrimary,
    keptAnyBackup,
  };
}

let _customProvidersQueue = Promise.resolve();
async function writeCustomProviders(list) {
  // r10-9:写侧 denormalize —— modelMeta 并回 models 混合条目落盘(存储形态见 normalize 注释)。
  const wire = (Array.isArray(list) ? list : []).map((p) => {
    if (!p || !p.modelMeta) return p;
    const { modelMeta, ...rest } = p;
    return { ...rest, models: denormalizeProviderModels(p.models, modelMeta) };
  });
  const run = _customProvidersQueue.catch(() => {}).then(async () => {
    // r126:落盘前最后一道闸 —— 文件此刻损坏 / 读不出就拒绝(抛 ConfigGuardError → 409),绝不用内存里的
    // 空列表覆盖它。放在队列里紧贴 rename,前面的读-改与这里之间文件被改坏也拦得住。
    await assertWritable(CUSTOM_PROVIDERS_PATH);
    await atomicWriteJson(CUSTOM_PROVIDERS_PATH, wire, { mode: 0o600 });
    refreshConfiguredProviderSecrets(list);
  });
  _customProvidersQueue = run;
  return run;
}

// r26-H3:旧版本落盘的 custom-providers.json 可能是 0644 —— 启动时 best-effort 收 0600。
// 只在真实服务端入口(server/index.js)调用,不在模块加载期跑:单测 import 本模块
// 不应触碰真实 ~/.claude-gui 文件。Windows 无 POSIX 权限位语义,跳过。
export async function ensureCustomProvidersMode() {
  if (process.platform === 'win32') return;
  try { await chmod(CUSTOM_PROVIDERS_PATH, 0o600); } catch { /* ENOENT(还没建过)等忽略 */ }
}

// BB6: validate a tierModels input against the provider's model list. Returns a
// cleaned { haiku?, sonnet?, opus?, fable? } keeping only ids present in `models`, or null
// when nothing valid remains (caller then omits the field → switch回退 chosen).
function sanitizeTierModels(input, models) {
  if (!input || typeof input !== 'object') return null;
  const allowed = new Set(models || []);
  const out = {};
  for (const tier of ['haiku', 'sonnet', 'opus', 'fable']) {
    const v = input[tier];
    if (typeof v === 'string' && allowed.has(v.trim())) out[tier] = v.trim();
  }
  return Object.keys(out).length ? out : null;
}

// R3: 用户自填的每模型单价 modelPrices —— { [modelId]: {in,out,cacheRead,cacheWrite} | {plan:true} },
// 单位【人民币元 / 每百万 token】。内置价表算不准中转站(服务商自定价)和套餐包月,只有用户
// 知道实付多少;前端计价层(client/src/utils/pricing.js)拿它盖过所有内置来源。
// 校验口径与 contextWindow 同族:数字必须有限且 >= 0;上界 PRICE_MAX 挡住笔误/垃圾数据;
// 条目数与 model id 长度都封顶,免得一次 PUT 把配置文件撑爆。全空条目删键,一条不剩返回 null。
// model id **不要求**在 models[] 内:上游/中转返回的真实 id 常与列表里填的不一致,而计价
// 认的是消息里的真实 id。
const PRICE_MAX = 1_000_000;   // ¥100万/百万 token,任何真实定价都远在其下
const PRICE_MAX_ENTRIES = 200;
const PRICE_MAX_ID_LEN = 200;
export function sanitizeModelPrices(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const num = (v) => {
    const x = typeof v === 'string' ? Number(v.trim() || NaN) : v;
    return typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= PRICE_MAX ? x : null;
  };
  const out = {};
  for (const [rawId, rawVal] of Object.entries(input)) {
    if (Object.keys(out).length >= PRICE_MAX_ENTRIES) break;
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || id.length > PRICE_MAX_ID_LEN) continue;
    if (!rawVal || typeof rawVal !== 'object') continue;
    if (rawVal.plan === true) { out[id] = { plan: true }; continue; }  // 套餐档:价格字段无意义,不存
    const e = {};
    for (const k of ['in', 'out', 'cacheRead', 'cacheWrite']) {
      const n = num(rawVal[k]);
      if (n !== null) e[k] = n;
    }
    // in/out 都没有 = 用户没填价(只填缓存价无法计价)→ 删键,回落内置表。
    if (e.in === undefined && e.out === undefined) continue;
    out[id] = e;
  }
  return Object.keys(out).length ? out : null;
}

// K4: 一次性导入 cc-switch 后,GUI 不再读 cc-switch.db。该 flag 文件存在 = 已导入,
// GET /providers 仅返回 customProviders;再次"重新导入"会按 ccSwitchSource id 去重补差。
const CCSWITCH_IMPORTED_FLAG = join(homedir(), '.claude-gui', 'ccswitch-imported.flag');
async function isCCSwitchImported() {
  try { await readFile(CCSWITCH_IMPORTED_FLAG, 'utf-8'); return true; } catch { return false; }
}
async function markCCSwitchImported() {
  await mkdir(join(homedir(), '.claude-gui'), { recursive: true });
  await writeFile(CCSWITCH_IMPORTED_FLAG, new Date().toISOString());
}

// 内置官方 provider 合成行(用户实报:一次性导入后官方条目从列表消失,只能手工加 custom 顶替)。
// 根因:import-from-ccswitch 跳过 category='official'(OAuth 订阅无 key 可导),导入后 GET
// /providers 又不再读 cc-switch.db → 两头都没有官方行。没装过 cc-switch 的机器同理从来就没有。
// 官方订阅不需要任何存储配置——切它就是"清掉路由/鉴权 env、回到 OAuth 登录",逻辑全在
// /provider/switch 的 official 分支里现算。所以这里只在【拿到的行里确实没有 official】时补一条
// 纯响应层的合成行:不落盘、不写 cc-switch.db,settings_config 给 '{}'(official 分支只读
// id/name,env 从当前 settings.json 现算,不碰 snapshot)。
const BUILTIN_OFFICIAL_ID = 'builtin-official';
function withBuiltinOfficial(rows) {
  if (rows.some((r) => r.category === 'official')) return rows; // db 里已有真官方行,不重复
  return [...rows, { id: BUILTIN_OFFICIAL_ID, name: 'Claude 官方', category: 'official', is_current: 0, settings_config: '{}' }];
}

// 用户实报「点 Claude 官方 → provider 不存在」的根因是两端口径不对称:
// GET /providers 在【已导入】时不读 cc-switch.db(rows=[])→ 补合成行,列表里官方的 id
// 恒为 builtin-official;而 POST /provider/switch 不看 imported 直接读 db,db 里若有真官方行
// (装过 cc-switch 的机器都有)withBuiltinOfficial 就不补合成行 → find(builtin-official) 落空
// → 穿到 openai/custom 查找 → 404。这里回落到 db 的真官方行,并【保留请求的 id】:
// 触发本回落 ⇔ 列表展示的就是合成 id,写 activeProviderId 必须用同一个 id,否则切完
// isCurrent 对不上(列表不高亮)。official 分支只读 id/name,行为与合成行一致。
export function findClaudeProviderRow(rows, id) {
  const hit = rows.find((r) => r.id === id);
  if (hit) return hit;
  if (id !== BUILTIN_OFFICIAL_ID) return undefined;
  const official = rows.find((r) => r.category === 'official');
  return official ? { ...official, id: BUILTIN_OFFICIAL_ID } : undefined;
}

// Per-provider chosen model lists (the user's multi-select out of an OpenAI
// provider's auto-fetched catalogue). Shape: { [providerId]: [modelId, ...] }.
const PROVIDER_MODELS_PATH = join(homedir(), '.claude-gui', 'provider-models.json');

// r126:带原因的读取(损坏 → {} + 结构化 warning + 首读备份);既有调用方仍用只回 map 的 readProviderModels。
async function readProviderModelsDetailed() {
  const r = await readJsonGuarded(PROVIDER_MODELS_PATH);
  const d = r.value;
  return { map: d && typeof d === 'object' && !Array.isArray(d) ? d : {}, warning: corruptWarning(r) };
}
async function readProviderModels() {
  try { return (await readProviderModelsDetailed()).map; } catch { return {}; }
}

// r126:文件损坏 / 读不出时拒绝覆盖(抛 ConfigGuardError → 路由回 409)。
async function writeProviderModels(map) {
  await assertWritable(PROVIDER_MODELS_PATH);
  await mkdir(join(homedir(), '.claude-gui'), { recursive: true });
  await writeFile(PROVIDER_MODELS_PATH, JSON.stringify(map, null, 2));
}

// r125:把"每 provider 的模型选择"(provider-models.json)套到 GET /api/model 的 available 上。
// 口径与 GET /providers 里 openaiProviders 的 models(有选择 → 选择,没有 → 全部)一致,并扩到官方
// (键 builtin-official)与导入的 claude 格式行(键 = 其 id):
//  - 该 provider 有选择 → available 只留选择里的模型 + 当前默认模型(正在用的不能被挤掉,否则触发
//    "模型不可用"回落)+ CLI 别名行(sonnet/opus/haiku/fable 由 CLI 解析,不是目录条目);选择里
//    env 没枚举到的 id 补成行(source:'provider-selection'),否则前端下拉看不到刚勾的新模型;
//  - 没有任何选择 → 原样返回,逐字不变(P2-3);
//  - 自定义 provider 不套:它的 models 白名单本身就是 available(PUT custom-providers 已同步快照)。
// 任何读盘/解析失败都回落为原样返回 —— 这条路径只做"收窄",绝不能让 /api/model 整体失败。
export async function applyProviderModelSelection(data) {
  try {
    if (!data || !Array.isArray(data.models)) return data;
    const sel = await readProviderModels();
    if (!Object.keys(sel).length) return data;
    const activeId = await readActiveProviderId();
    if (activeId && (await readCustomProviders()).some((p) => p.id === activeId)) return data;
    let key = null;
    if (activeId && activeId !== BUILTIN_OFFICIAL_ID && Array.isArray(sel[activeId]) && sel[activeId].length) key = activeId;
    else if (data.provider === 'Anthropic') key = BUILTIN_OFFICIAL_ID;
    const chosen = key ? sel[key] : null;
    if (!Array.isArray(chosen) || !chosen.length) return data;
    const bare = (m) => String(m || '').replace(/\[1m\]/i, '');
    const keep = new Set(chosen.map(bare));
    const models = data.models.filter((m) => keep.has(bare(m.id))
      || m.source === 'cli-alias'
      || (data.current && m.id === data.current));
    for (const id of chosen) {
      if (!models.some((m) => bare(m.id) === bare(id))) {
        models.push({ id, name: id.replace(/\[1m\]/i, ''), tier: '', context1m: /\[1m\]/i.test(id), source: 'provider-selection' });
      }
    }
    return { ...data, models, selectionKey: key };
  } catch { return data; }
}

// B 方案: per-provider「默认模型 + 档位映射」覆盖层,对【所有】provider 生效
// (含 cc-switch 只读组 / openai marker 组),它们不在 custom-providers.json 里够不着
// CustomProviderForm。Shape: { [providerId]: { defaultModel?, tierModels?{haiku,sonnet,opus,fable} } }。
// 无文件 / 无该 id 条目 = 行为完全不变(向后兼容硬要求)。从不写 cc-switch.db。
const PROVIDER_OVERRIDES_PATH = join(homedir(), '.claude-gui', 'provider-overrides.json');

const overridesMapOf = (d) => (d && typeof d === 'object' && !Array.isArray(d) ? d : {});
async function readProviderOverrides() {
  try {
    // r151a 复审:与写入守卫同口径剥 UTF-8 BOM(否则带 BOM 的文件在只读路径上被当成空表,覆盖设置被静默忽略)。
    return overridesMapOf(JSON.parse((await readFile(PROVIDER_OVERRIDES_PATH, 'utf-8')).replace(/^\uFEFF/, '')));
  } catch { return {}; }
}
// 写路由专用:写入守卫 + 读取合成一次(r151a 复审建议 2)。损坏 / 读不出 → 抛 ConfigGuardError(调用方回 500
// STORAGE_WRITE_FAILED,守卫已留 .corrupt-<时间戳> 备份);可写 → 直接用守卫读到的那份值,不再读第二次 ——
// 守卫剥 BOM、第二次读不剥时,带 BOM 的文件会被当成空表整份写回,其它 provider 的设置全丢。
async function readProviderOverridesForWrite() {
  return overridesMapOf((await assertWritable(PROVIDER_OVERRIDES_PATH)).value);
}


// 覆盖层 tierModels 怎么压 provider 自带的(两条切换路径与审核状态共用这一个口径):
// 按 models[] 校验后非空 → 整体替换;是空对象 {} → 全部档跟随所选模型(r151a 清掉审核模型时写出,
// 用来压住 provider 自带的档位;既有写入点从不写空对象);缺键 / 校验后一个不剩 → undefined = 沿用自带。
function overrideTierModels(ovTm, models) {
  const tm = sanitizeTierModels(ovTm, models);
  if (tm) return tm;
  if (ovTm && typeof ovTm === 'object' && !Array.isArray(ovTm) && Object.keys(ovTm).length === 0) return null;
  return undefined;
}

// 把某 provider 的 override 合并进将传给 upstream 切换函数的 `up` 对象:
// override.defaultModel / override.tierModels 优先于 provider 自带值(custom-providers.json
// 里的同名字段),override 缺省该字段则保留 provider 自带。两者都按 models[] 校验。
async function applyProviderOverride(up) {
  const ov = (await readProviderOverrides())[up.id];
  if (!ov || typeof ov !== 'object') return up;
  const models = up.models || [];
  const out = { ...up };
  if (typeof ov.defaultModel === 'string' && models.includes(ov.defaultModel)) {
    out.defaultModel = ov.defaultModel;
  }
  const tm = overrideTierModels(ov.tierModels, models);
  if (tm !== undefined) out.tierModels = tm;
  return out;
}

// Resolve an OpenAI-format provider's REAL upstream {baseURL, apiKey} by id —
// from cc-switch (codex/opencode) or the GUI custom store. Used to fetch its
// /v1/models directly (NOT through the loopback proxy).
async function resolveOpenAIUpstreamById(id) {
  const oaRows = await ccSwitchQuery(
    "SELECT id, settings_config FROM providers WHERE app_type IN ('codex','opencode')"
  );
  const hit = oaRows.find((r) => r.id === id);
  if (hit) {
    const p = parseOpenAIProvider(hit.settings_config);
    if (p) return { baseURL: p.baseURL, apiKey: p.apiKey };
  }
  const custom = (await readCustomProviders()).find((p) => p.id === id && p.type === 'openai');
  if (custom) return { baseURL: custom.baseURL, apiKey: custom.apiKey };
  return null;
}


// GET /api/settings — read current settings
// ── 项目级 hooks(<项目>/.claude/settings.json 的 hooks 字段)──────────────
// 场景:技能自带 hook 但只想在某个项目里生效 → 写项目级而非全局。cwd 必须过
// 路径门禁(r243:按真实路径在家目录内或已登记工作区内;被拒 400 path outside $HOME,网络形态 400,超时 504);
// .claude/settings.json 写的是会执行命令的钩子配置,拼出后再按真实路径查一次,须在工作目录真实路径内(.claude 是指向外部的
// 链接时 400 链接越界文案),读写按这个真实路径进行。PUT 读-合-写只动 hooks 键,不整文件覆盖(项目 settings.json 里手写的
// 权限/env 等其它字段不能丢)。
async function projectHooksFile(rawCwd) {
  const g = await checkWorkspacePath(rawCwd, { legacy: true, mustExist: false });
  if (!g.ok) return { status: g.status, error: g.message };
  const f = await checkFileInsideDir(join(g.real, '.claude', 'settings.json'), g.real, { legacy: true });
  return f.ok ? { file: f.real } : { status: f.status, error: f.message };
}
router.get('/project-hooks', async (req, res) => {
  try {
    const target = await projectHooksFile(String(req.query.cwd || ''));
    if (!target.file) return res.status(target.status).json({ error: target.error });
    const { file } = target;
    if (!(await statAsync(file).catch(() => null))) return res.json({ hooks: {}, exists: false });
    const data = JSON.parse(await readFile(file, 'utf-8'));
    res.json({ hooks: data.hooks || {}, exists: true });
  } catch (e) {
    res.status(e instanceof SyntaxError ? 500 : 400).json({ error: e instanceof SyntaxError ? '项目 settings.json 不是合法 JSON,请先手动修复' : '读取项目 settings.json 失败' });
  }
});
router.put('/project-hooks', async (req, res) => {
  try {
    const target = await projectHooksFile(String(req.body?.cwd || ''));
    if (!target.file) return res.status(target.status).json({ error: target.error });
    const hooks = req.body?.hooks;
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return res.status(400).json({ error: 'hooks 必须是对象' });
    const { file } = target;
    const dir = dirname(file);
    let data = {};
    if (await statAsync(file).catch(() => null)) {
      try { data = JSON.parse(await readFile(file, 'utf-8')); }
      catch { return res.status(500).json({ error: '项目 settings.json 已损坏(非法 JSON),拒绝写入以免覆盖,请先手动修复' }); }
    }
    if (Object.keys(hooks).length) data.hooks = hooks; else delete data.hooks;
    await mkdir(dir, { recursive: true });
    await writeFile(file, JSON.stringify(data, null, 2));
    res.json({ ok: true });
  } catch { res.status(400).json({ error: '写入项目 settings.json 失败' }); }
});

// 全局 hooks 窄端点:HooksTab 保存不再走整文件 PUT /settings(那是"面板打开时快照"的
// 读-改-写,面板开着期间切 provider/装插件/终端改配置的字段会被旧快照带回=丢更新)。
// GET 每次现读磁盘;PUT 现读-合-写只动 hooks 键,其它字段永不触碰。
router.get('/global-hooks', async (_req, res) => {
  try {
    if (!existsSync(SETTINGS_PATH)) return res.json({ hooks: {} });
    const data = parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8'));
    res.json({ hooks: data.hooks || {} });
  } catch (e) { res.status(500).json({ error: 'settings.json 不是合法 JSON: ' + e.message }); }
});
router.put('/global-hooks', async (req, res) => {
  try {
    const hooks = req.body?.hooks;
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return res.status(400).json({ error: 'hooks 必须是对象' });
    const result = await withSettingsWriteLock(async () => {
      let data = {};
      if (existsSync(SETTINGS_PATH)) {
        try { data = parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8')); }
        catch { return { status: 500, body: { error: 'settings.json 已损坏(非法 JSON),拒绝写入以免覆盖,请先手动修复' } }; }
      }
      if (Object.keys(hooks).length) data.hooks = hooks; else delete data.hooks;
      await atomicWriteJson(SETTINGS_PATH, data);
      return { status: 200, body: { ok: true } };
    });
    res.status(result.status).json(result.body);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// env 补丁端点:环境变量编辑全是单键操作(改/增/删一个变量),客户端若整包发快照 env,
// 面板开着期间 provider 切换写的 env(BASE_URL/TOKEN/档位映射)会被旧快照顶掉。此端点
// 现读磁盘、只对指定键 set/del,env 其它键与顶层其它字段零触碰。返回整份最新 settings
// 供面板刷新快照(与 PUT /settings 响应同构)。
router.put('/settings-env', async (req, res) => {
  try {
    const set = (req.body?.set && typeof req.body.set === 'object' && !Array.isArray(req.body.set)) ? req.body.set : {};
    const del = Array.isArray(req.body?.del) ? req.body.del : [];
    if (!Object.keys(set).length && !del.length) return res.status(400).json({ error: 'set/del 至少一项' });
    const result = await withSettingsWriteLock(async () => {
      let data = {};
      if (existsSync(SETTINGS_PATH)) {
        try { data = parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8')); }
        catch { return { status: 500, body: { error: 'settings.json 已损坏(非法 JSON),拒绝写入以免覆盖,请先手动修复' } }; }
      }
      const env = { ...(data.env || {}) };
      for (const [k, v] of Object.entries(set)) env[String(k)] = String(v);
      for (const k of del) delete env[String(k)];
      // SSRF 守卫(与 provider 创建/切换同口径,环回放行):env 面板可直写
      // ANTHROPIC_BASE_URL,绕过 provider 表单的校验 → 在此兜底挡内网地址。
      for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_URL']) {
        if (env[k]) {
          try { await assertPublicBaseURL(env[k]); } catch (e) { return { status: e.status || 400, body: { error: e.message } }; }
        }
      }
      if (Object.keys(env).length) data.env = env; else delete data.env;
      await atomicWriteJson(SETTINGS_PATH, data);
      refreshSettingsEnvSecrets(data);
      return { status: 200, body: data };
    });
    if (result.status === 200) {
      try { cancelAllPredicts({ resetCircuit: true, clearCache: true }); } catch {}
    }
    res.status(result.status).json(result.body);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/settings', async (req, res) => {
  try {
    const raw = await readFile(resolveSettingsPath(), 'utf-8');
    const parsed = parseJsonStripBom(raw);
    // Strip the bogus `_addProject` field that a prior buggy version of the
    // GUI may have written into settings.json. It's never meant to live here.
    delete parsed._addProject;
    if (isTunnelRestrictedRead(req)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.json(redactSettingsForTunnel(parsed));
    }
    res.json(parsed);
  } catch (err) {
    if (err.code === 'ENOENT') {
      res.json(isTunnelRestrictedRead(req) ? { redactedForTunnel: true } : {});
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});

// r321: POST /api/settings/permissions/validate — 纯无副作用校验单条权限规则
router.post('/settings/permissions/validate', (req, res) => {
  const body = req.body;
  if (!isPlainObject(body)) {
    return res.status(400).json({ code: 'INVALID_INPUT', error: '请求体必须是 JSON 对象' });
  }
  const { list, rule } = body;
  if (!isValidRuleList(list)) {
    return res.status(400).json({ code: 'INVALID_RULE_LIST', error: 'list 必须是 allow、ask 或 deny' });
  }
  return res.status(200).json(validatePermissionRule(rule, list));
});

// r321: PUT /api/settings/permissions — 原子单步 CRUD 或整组写入 permissions（不调 noteSelfPermissionWrite，使常驻会话自动热刷新）
router.put('/settings/permissions', async (req, res) => {
  try {
    const body = req.body;
    if (!isPlainObject(body)) {
      return res.status(400).json({ code: 'INVALID_INPUT', error: '请求体必须是 JSON 对象' });
    }
    const hasOp = Object.hasOwn(body, 'op') && body.op !== undefined;
    const hasPermissions = Object.hasOwn(body, 'permissions') && body.permissions !== undefined;
    if ((!hasOp && !hasPermissions) || (hasOp && hasPermissions)) {
      return res.status(400).json({ code: 'INVALID_INPUT', error: '必须且仅能指定 op 或 permissions 之一' });
    }

    const settingsPath = resolveSettingsPath();

    if (hasOp) {
      const { op, list, rule, prevRule } = body;
      if (op !== 'add' && op !== 'remove' && op !== 'update') {
        return res.status(400).json({ code: 'INVALID_OP', error: 'op 仅支持 add、remove 或 update' });
      }
      if (!isValidRuleList(list)) {
        return res.status(400).json({ code: 'INVALID_RULE_LIST', error: 'list 必须是 allow、ask 或 deny' });
      }

      let singleValidation = null;
      if (op === 'add') {
        singleValidation = validatePermissionRule(rule, list);
        if (!singleValidation.valid) {
          return res.status(400).json({ code: singleValidation.code, error: singleValidation.error });
        }
      } else if (op === 'remove') {
        if (typeof rule !== 'string') {
          return res.status(400).json({ code: 'INVALID_RULE_TYPE', error: '权限规则必须是字符串' });
        }
        if (rule.length === 0 || rule !== rule.trim()) {
          return res.status(400).json({ code: 'EMPTY_OR_UNTRIMMED_RULE', error: '规则不能为空且不能包含首尾空白' });
        }
      } else if (op === 'update') {
        if (typeof prevRule !== 'string' || prevRule.length === 0 || prevRule !== prevRule.trim()) {
          return res.status(400).json({ code: 'INVALID_PREV_RULE', error: 'prevRule 必须是非空且无首尾空白的字符串' });
        }
        singleValidation = validatePermissionRule(rule, list);
        if (!singleValidation.valid) {
          return res.status(400).json({ code: singleValidation.code, error: singleValidation.error });
        }
      }

      const result = await enqueueSettingsWrite(async () => {
        const { data: current } = await readSettingsFileForWrite(settingsPath);
        const perms = isPlainObject(current.permissions) ? { ...current.permissions } : {};
        const curList = Array.isArray(perms[list]) ? [...perms[list]] : [];
        const warnings = singleValidation
          ? singleValidation.warnings.map((w) => ({ code: w.code, message: w.message, list, rule }))
          : [];

        if (op === 'add') {
          if (curList.includes(rule)) {
            return { status: 200, body: { ok: true, permissions: perms, warnings } };
          }
          if (curList.length >= MAX_RULES_PER_LIST) {
            return {
              status: 400,
              body: { code: 'RULE_LIST_TOO_LARGE', error: `permissions.${list} 规则数量不能超过 ${MAX_RULES_PER_LIST} 条` },
            };
          }
          perms[list] = [...curList, rule];
          await atomicWriteJson(settingsPath, { ...current, permissions: perms });
          return { status: 200, body: { ok: true, permissions: perms, warnings } };
        }

        if (op === 'remove') {
          if (!curList.includes(rule)) {
            return { status: 200, body: { ok: true, removed: false, permissions: perms, warnings: [] } };
          }
          const nextList = curList.filter((item) => item !== rule);
          if (nextList.length > 0) perms[list] = nextList;
          else delete perms[list];
          const nextDoc = { ...current };
          if (Object.keys(perms).length > 0) nextDoc.permissions = perms;
          else delete nextDoc.permissions;
          await atomicWriteJson(settingsPath, nextDoc);
          return {
            status: 200,
            body: { ok: true, removed: true, permissions: Object.keys(perms).length > 0 ? perms : {}, warnings: [] },
          };
        }

        // op === 'update'
        const idx = curList.indexOf(prevRule);
        if (idx === -1) {
          return { status: 404, body: { code: 'RULE_NOT_FOUND', error: '要修改的原规则不存在' } };
        }
        const replaced = [...curList];
        replaced[idx] = rule;
        const deduped = [];
        const seen = new Set();
        for (const item of replaced) {
          if (typeof item === 'string') {
            if (seen.has(item)) continue;
            seen.add(item);
          }
          deduped.push(item);
        }
        if (deduped.length > MAX_RULES_PER_LIST) {
          return {
            status: 400,
            body: { code: 'RULE_LIST_TOO_LARGE', error: `permissions.${list} 规则数量不能超过 ${MAX_RULES_PER_LIST} 条` },
          };
        }
        perms[list] = deduped;
        await atomicWriteJson(settingsPath, { ...current, permissions: perms });
        return { status: 200, body: { ok: true, permissions: perms, warnings } };
      });
      return res.status(result.status).json(result.body);
    }

    // 整组模式：{ permissions }
    const nextPermsInput = body.permissions;
    if (!isPlainObject(nextPermsInput) || hasProtoPollutionKey(nextPermsInput)) {
      return res.status(400).json({ code: 'INVALID_PERMISSIONS_OBJECT', error: 'permissions 必须是普通对象且不能包含非法键' });
    }

    const result = await enqueueSettingsWrite(async () => {
      const { data: current } = await readSettingsFileForWrite(settingsPath);
      const patchCheck = validatePermissionsPatch(nextPermsInput, current.permissions);
      if (!patchCheck.valid) {
        return { status: 400, body: { code: patchCheck.code, error: patchCheck.error } };
      }

      const perms = isPlainObject(current.permissions) ? { ...current.permissions } : {};
      for (const list of PERMISSION_RULE_LISTS) {
        if (!Object.hasOwn(nextPermsInput, list)) continue;
        const deduped = [...new Set(nextPermsInput[list])];
        if (deduped.length > 0) perms[list] = deduped;
        else delete perms[list];
      }
      const nextDoc = { ...current };
      if (Object.keys(perms).length > 0) nextDoc.permissions = perms;
      else delete nextDoc.permissions;
      await atomicWriteJson(settingsPath, nextDoc);
      return {
        status: 200,
        body: {
          ok: true,
          permissions: Object.keys(perms).length > 0 ? perms : {},
          warnings: patchCheck.warnings,
        },
      };
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    if (err?.status === 409 && (err?.code === 'CONFIG_CORRUPT' || err?.code === 'CONFIG_UNREADABLE')) {
      return res.status(409).json({ code: err.code, error: err.message });
    }
    console.warn('[settings] PUT /settings/permissions error:', err?.code || err?.name || 'Error');
    return res.status(500).json({ code: 'SETTINGS_WRITE_ERROR', error: '保存权限规则失败' });
  }
});

// 合并/替换语义(纯函数,供单测):
// - 补丁模式(默认):浅合并进磁盘现值,body 顶层 null 键 = 删除该配置项。设置页各
//   tab(权限/Hooks/会话开关)每次只发改动的那一项,靠合并保住其余键。
// - 替换模式(replace=true):body 即完整新内容,不与磁盘合并——原始 JSON 编辑器发的
//   是整份全文,合并会把用户删掉的顶层键(hooks 等)用磁盘旧值复活,表现为"一保存就
//   恢复原样"。null 键同样删除(与补丁语义一致,避免写字面 null 进文件)。
export function computeUpdatedSettings(current, body, replace = false) {
  const updated = replace ? { ...body } : { ...current, ...body };
  for (const k of Object.keys(body)) { if (body[k] === null) delete updated[k]; }
  return updated;
}

// POST /api/settings/reveal — 在系统文件管理器中定位 settings.json(macOS/Win 高亮该
// 文件,Linux 打开所在目录)。路径服务端写死、零入参;远程/手机访问时作用在服务器本机
// (与 /worktree/reveal 同预期)。文件不存在时回落打开 ~/.claude 目录。
router.post('/settings/reveal', async (_req, res) => {
  try {
    const hasFile = existsSync(SETTINGS_PATH);
    if (hasFile) {
      await revealInFileManager(SETTINGS_PATH, { isDir: false, openDirOnly: false });
    } else {
      await revealInFileManager(dirname(SETTINGS_PATH), { isDir: true, openDirOnly: true });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 导入项目时的 git 三态判定(纯函数,输入是两次 `git rev-parse` 的失败对象)。
 * 旧实现只跑 `rev-parse HEAD` 且裸 catch:git 没装 / TCC 拒读 / dubious ownership /
 * 超时统统被归成"不是 git 仓库",而"仓库存在但零提交"也报同一句话 —— 用户拿到的
 * 是一条误导且没有出路的提示(Bug7)。
 *   headErr   = `rev-parse HEAD` 的错误(成功传 null)→ 判"有没有提交"
 *   insideErr = `rev-parse --is-inside-work-tree` 的错误(成功传 null)→ 判"在不在仓库里"
 * 只有 git 明确说 "not a git repository" 才算 notRepo(口径同 git.js 的 /git/status,
 * git 2.50 输出本地化,双语正则必需);其余失败一律 gitCheckFailed,不冒称"不是仓库"。
 * @returns {{gitState:'ok'|'repoNoCommit'|'notRepo'|'gitCheckFailed', gitCheckReason?:string, gitCheckDetail?:string}}
 */
export function classifyGitProbe({ headErr = null, insideErr = null } = {}) {
  if (!headErr) return { gitState: 'ok' };
  // HEAD 探测超时时"零提交"这个结论并不成立(第二条命令碰巧成功也只说明在仓库里)。
  // 宣称"仓库没有任何提交"会引导用户去做一次把全部未提交改动打成一个 commit 的写操作,
  // 基于误判的写操作不做 —— 归到 gitCheckFailed。零提交的真实形态是 code 128,不受影响。
  if (headErr.killed) return { gitState: 'gitCheckFailed', gitCheckReason: 'timeout' };
  if (!insideErr) return { gitState: 'repoNoCommit' };
  const msg = String(insideErr.stderr || insideErr.message || '');
  if (/not a git repository|不是.*git\s*仓库/i.test(msg)) return { gitState: 'notRepo' };
  if (insideErr.code === 'ENOENT') return { gitState: 'gitCheckFailed', gitCheckReason: 'gitMissing' };
  if (insideErr.killed) return { gitState: 'gitCheckFailed', gitCheckReason: 'timeout' };
  if (/dubious ownership|可疑所有权/i.test(msg)) return { gitState: 'gitCheckFailed', gitCheckReason: 'ownership' };
  return {
    gitState: 'gitCheckFailed',
    gitCheckReason: 'other',
    gitCheckDetail: msg.split('\n')[0].slice(0, 160) || undefined,
  };
}

/**
 * 跑上面那两条探测命令并归类。路由与单测共用同一个函数(测试复刻路由代码会漂移)。
 * 第二条只在 HEAD 失败时跑 —— 正常仓库仍然只有一次 git 调用。
 */
export async function probeGitState(dir) {
  let headErr = null, insideErr = null;
  try {
    await gitIn(dir, ['rev-parse', 'HEAD'], { timeout: 4000 });
  } catch (err) { headErr = err; }
  if (headErr) {
    try {
      await gitIn(dir, ['rev-parse', '--is-inside-work-tree'], { timeout: 4000 });
    } catch (err) { insideErr = err; }
  }
  return classifyGitProbe({ headErr, insideErr });
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * r329c: 跨平台工作区输入路径校验与归一化（纯函数，支持单测传入 platform / home）。
 * 1. 最先拦截空串、控制字符 / NUL 与 `..` 路径段；
 * 2. 在任何文件系统探测之前拦截 UNC 网络共享路径与设备路径（`\\host\share`、`//host/share`、`\\?\`、`\\.\`）；
 * 3. Windows 下强制要求带盘符绝对路径（拒绝无盘符 `/foo` 与盘相对 `C:foo`）；
 * 4. 命中根目录 / 盘根（如 `/`、`C:\`）时原样返回 `root`，避免把 `C:\` 剥离末尾斜杠退化为相对路径 `C:`。
 */
export function expandProjectInputPath(rawPath, { home = homedir(), platform = process.platform } = {}) {
  if (typeof rawPath !== 'string') return { ok: false, error: '工作区路径不能为空' };
  if (CONTROL_CHAR_RE.test(rawPath)) {
    return { ok: false, error: '工作区路径包含非法控制字符' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, error: '工作区路径不能为空' };
  if (trimmed.split(/[/\\]+/).includes('..')) {
    return { ok: false, error: '工作区路径不得包含上级目录跳转（..）' };
  }
  if (isWindowsNetworkPath(trimmed, platform) || /^\\\\[?.]\\/.test(trimmed)) {
    return { ok: false, error: '不支持网络共享路径或设备路径' };
  }

  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const absPath = trimmed === '~'
    ? home
    : /^~[/\\]/.test(trimmed)
      ? pathApi.join(home, trimmed.slice(2))
      : trimmed;

  if (typeof absPath !== 'string' || !absPath || CONTROL_CHAR_RE.test(absPath)) {
    return { ok: false, error: '工作区路径无效' };
  }
  if (absPath.split(/[/\\]+/).includes('..')) {
    return { ok: false, error: '工作区路径不得包含上级目录跳转（..）' };
  }
  if (isWindowsNetworkPath(absPath, platform) || /^\\\\[?.]\\/.test(absPath)) {
    return { ok: false, error: '不支持网络共享路径或设备路径' };
  }

  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(absPath)) {
      return { ok: false, error: '工作区路径必须是带盘符的绝对路径或 ~/ 开头' };
    }
  } else if (!pathApi.isAbsolute(absPath)) {
    return { ok: false, error: '工作区路径必须是绝对路径或 ~/ 开头' };
  }

  const normalized = pathApi.normalize(absPath);
  const root = pathApi.parse(normalized).root;
  if (normalized === root) {
    return { ok: true, clean: root };
  }
  let clean = normalized.replace(/[/\\]+$/, '') || root || normalized;
  if (platform === 'win32' && /^[A-Za-z]:$/.test(clean)) {
    clean = `${clean}\\`;
  }
  return { ok: true, clean };
}

function normalizePathForCompare(p, platform = process.platform) {
  if (typeof p !== 'string' || !p) return '';
  const stripped = platform === 'win32' ? stripWin32LongPrefix(p) : p;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const norm = pathApi.resolve(stripped);
  const root = pathApi.parse(norm).root;
  const trimmed = norm === root ? root : (norm.replace(/[/\\]+$/, '') || root);
  return platform === 'linux' ? trimmed : trimmed.toLowerCase();
}

function addMacAliasVariants(set, normPath, platform) {
  if (!normPath) return;
  set.add(normPath);
  if (platform !== 'darwin') return;
  if (normPath === '/private/var' || normPath.startsWith('/private/var/')) {
    set.add(normPath.slice('/private'.length));
  } else if (normPath === '/var' || normPath.startsWith('/var/')) {
    set.add(`/private${normPath}`);
  } else if (normPath === '/private/tmp' || normPath.startsWith('/private/tmp/')) {
    set.add(normPath.slice('/private'.length));
  } else if (normPath === '/tmp' || normPath.startsWith('/tmp/')) {
    set.add(`/private${normPath}`);
  }
}

/**
 * 判断真实路径是否属于禁止自动执行 `git init` 的高危根目录或用户家目录。
 */
export function isForbiddenGitInitDir(targetPath, {
  home = homedir(),
  platform = process.platform,
  realpathSyncFn = (p) => { try { return realpathSync.native(p); } catch { return null; } },
} = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return true;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const candidates = new Set();
  const pushTarget = (v) => addMacAliasVariants(candidates, normalizePathForCompare(v, platform), platform);
  pushTarget(targetPath);
  const realTarget = realpathSyncFn(targetPath);
  if (realTarget) pushTarget(realTarget);

  for (const c of candidates) {
    const root = normalizePathForCompare(pathApi.parse(c).root, platform);
    if (c === root) return true;
  }

  const homeCandidates = new Set();
  const pushHome = (v) => addMacAliasVariants(homeCandidates, normalizePathForCompare(v, platform), platform);
  pushHome(home);
  const realHome = realpathSyncFn(home);
  if (realHome) pushHome(realHome);

  for (const c of candidates) {
    if (homeCandidates.has(c)) return true;
  }
  return false;
}

/**
 * 将 `git init` 失败分类为固定脱敏中文提示（绝不泄露 stderr / err.message / 宿主机路径）。
 */
function formatSafeGitInitError(err) {
  if (err?.code === 'WORKSPACE_NOT_TRUSTED') {
    return '该工作区尚未信任，已跳过初始化 Git 仓库。';
  }
  const cls = classifyGitInitError(err);
  if (cls.code === 'git-missing') return cls.error;
  if (cls.code === 'no-disk-access') return cls.error;
  if (cls.code === 'git-init-timeout') return cls.error;
  return '初始化 Git 仓库失败，请稍后在侧栏重试。';
}

async function lstatWithinLocal(targetPath, timeoutMs = 2000) {
  let timer;
  const timedOutToken = Symbol('lstat-timed-out');
  const pending = Promise.resolve().then(() => lstatAsync(targetPath));
  pending.catch(() => {});
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timedOutToken), timeoutMs);
  });
  try {
    const result = await Promise.race([
      pending.then((stat) => ({ stat }), (error) => ({ error })),
      timeoutPromise,
    ]);
    if (result === timedOutToken) return { timedOut: true };
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function readdirWithin(dir, timeoutMs = 3000) {
  let timer;
  const timedOutToken = Symbol('readdir-timed-out');
  const pending = Promise.resolve().then(() => readdir(dir));
  // 吞掉超时后的滞后 reject，防止 unhandledRejection
  pending.catch(() => {});
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timedOutToken), timeoutMs);
  });
  try {
    const result = await Promise.race([
      pending.then((entries) => ({ entries }), (error) => ({ error })),
      timeoutPromise,
    ]);
    if (result === timedOutToken) return { timedOut: true };
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 向上查找不存在路径的最近存在祖先目录，用于判定新建子目录是否已处于父级 Git 仓库内；
 * 每步先做 lstat 识别中间段悬空符号链接，防止跳过失效软链返回错误默认值。
 */
async function findNearestExistingAncestorDir(cleanPath, { maxDepth = 64, timeoutMs = 2000 } = {}) {
  let cur = dirname(cleanPath);
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (!cur || cur === cleanPath) break;
    const lst = await lstatWithinLocal(cur, timeoutMs);
    if (lst.timedOut) return { timedOut: true };
    const st = await statWithin(cur, { timeoutMs });
    if (st.timedOut) return { timedOut: true };
    if (lst.stat?.isSymbolicLink() && st.error?.code === 'ENOENT') {
      return { danglingSymlink: true };
    }
    if (st.stat) {
      if (st.stat.isDirectory()) return { dir: cur };
      return { notDir: true };
    }
    if (st.error?.code !== 'ENOENT') {
      return { error: st.error };
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return { dir: null };
}

/**
 * r329c: 只读探测目标工作区目录状态（仅限本机回环访问，拦截敏感配置目录，报错全脱敏）。
 * 采用 statWithin / lstat / 限时 readdir 防失效挂载盘阻塞，并识别悬空软链、父级 Git 仓库祖先与高危目录。
 */
router.get('/projects/probe-dir', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!isLocalReq(req)) {
      return res.status(403).json({
        code: 'LOCAL_ONLY',
        error: '该功能仅限电脑本机操作，远程访问已拦截',
      });
    }
    const rawPath = typeof req.query?.path === 'string' ? req.query.path : '';
    const expanded = expandProjectInputPath(rawPath);
    if (!expanded.ok) {
      return res.status(400).json({ error: expanded.error });
    }
    const clean = expanded.clean;
    if (await isRemoteSensitiveHomePath(clean)) {
      return res.status(403).json({
        code: 'SENSITIVE_DIR_FORBIDDEN',
        error: '敏感配置与密钥目录禁止探测',
      });
    }
    const st = await statWithin(clean, { timeoutMs: 3000 });
    if (st.timedOut) {
      return res.status(504).json({ error: '探测目录超时，请稍后重试' });
    }
    if (st.error) {
      if (st.error.code === 'ENOENT') {
        // 先判 lstat：识别目标自身是否为悬空符号链接，拒绝误判为可新建的不存在目录
        const lst = await lstatWithinLocal(clean, 2000);
        if (lst.timedOut) {
          return res.status(504).json({ error: '探测目录超时，请稍后重试' });
        }
        if (lst.stat?.isSymbolicLink()) {
          return res.status(400).json({ error: '目标路径是失效的符号链接，无法作为工作区' });
        }
        // 向上探测最近存在的祖先目录（含中间段悬空软链与权限/不可达 fail-closed）
        const anc = await findNearestExistingAncestorDir(clean);
        if (anc.timedOut) {
          return res.status(504).json({ error: '探测目录超时，请稍后重试' });
        }
        if (anc.danglingSymlink) {
          return res.status(400).json({ error: '上级路径包含失效的符号链接，无法作为工作区' });
        }
        if (anc.notDir) {
          return res.status(400).json({ error: '上级路径不是目录' });
        }
        if (anc.error) {
          if (anc.error.code === 'EACCES' || anc.error.code === 'EPERM') {
            return res.status(403).json({ error: '无权访问上级目录' });
          }
          return res.status(400).json({ error: '无法访问上级目录' });
        }
        if (!anc.dir) {
          return res.status(400).json({ error: '无法定位有效的上级目录' });
        }
        if (await isRemoteSensitiveHomePath(anc.dir)) {
          return res.status(403).json({
            code: 'SENSITIVE_DIR_FORBIDDEN',
            error: '敏感配置与密钥目录禁止探测',
          });
        }
        const parentGit = await probeGitState(anc.dir);
        const inParentRepo = parentGit.gitState === 'ok' || parentGit.gitState === 'repoNoCommit';
        if (inParentRepo) {
          return res.json({
            exists: false,
            isEmpty: true,
            isGitRepo: true,
            gitState: parentGit.gitState,
            defaultInitGit: false,
          });
        }
        return res.json({
          exists: false,
          isEmpty: true,
          isGitRepo: false,
          defaultInitGit: !isForbiddenGitInitDir(clean),
        });
      }
      if (st.error.code === 'ENOTDIR') {
        return res.status(400).json({ error: '路径不是目录' });
      }
      if (st.error.code === 'EACCES' || st.error.code === 'EPERM') {
        return res.status(403).json({ error: '无权访问该目录' });
      }
      return res.status(400).json({ error: '无法访问该路径' });
    }
    if (!st.stat?.isDirectory()) {
      return res.status(400).json({ error: '路径不是目录' });
    }

    const rd = await readdirWithin(clean, 3000);
    if (rd.timedOut) {
      return res.status(504).json({ error: '读取目录内容超时，请稍后重试' });
    }
    if (rd.error) {
      if (rd.error.code === 'EACCES' || rd.error.code === 'EPERM') {
        return res.status(403).json({ error: '无权读取该目录内容' });
      }
      return res.status(500).json({ error: '读取目录内容失败' });
    }

    const isEmpty = rd.entries.length === 0;
    const gitProbe = await probeGitState(clean);
    const isGitRepo = gitProbe.gitState === 'ok' || gitProbe.gitState === 'repoNoCommit';
    const defaultInitGit = !isGitRepo && isEmpty && !isForbiddenGitInitDir(clean);
    return res.json({
      exists: true,
      isEmpty,
      isGitRepo,
      gitState: gitProbe.gitState,
      defaultInitGit,
    });
  } catch {
    return res.status(500).json({ error: '探测目录失败' });
  }
});

// PUT /api/settings — update settings.
// SPECIAL KEY: `_addProject` is NOT a real settings field; it's a request to
// register a new project root by creating its hashed dir under
// ~/.claude/projects/. Without this branch the field was being written
// verbatim into settings.json (polluting it) AND the project was never
// actually visible to listProjects, so users would add a folder and watch it
// vanish on every refresh.
// SPECIAL KEY: `_replace` — 原始 JSON 编辑器整份保存标记,见 computeUpdatedSettings。
router.put('/settings', async (req, res) => {
  try {
    const body = { ...(req.body || {}) };
    const addPath = typeof body._addProject === 'string' ? body._addProject.trim() : null;
    const createDir = body._createDir === true;
    const initGit = body._initGit === true;
    const replace = body._replace === true;
    delete body._addProject;
    delete body._createDir;
    delete body._initGit;
    delete body._replace;

    let addedHash = null;
    let addedPath = null;
    let noGitHead = false;
    let gitProbe = { gitState: 'ok' };
    let createdNewDir = false;
    if (addPath) {
      const expanded = expandProjectInputPath(addPath);
      if (!expanded.ok) {
        return res.status(400).json({ error: expanded.error });
      }
      const clean = expanded.clean;
      // 采用异步限时 statWithin 替代同步 existsSync，防失效挂载盘阻塞；并补齐悬空软链超时/敏感目录拦截与原子创建判定。
      const stClean = await statWithin(clean, { timeoutMs: 3000 });
      if (stClean.timedOut) {
        return res.status(504).json({ error: '读取工作区路径超时，请稍后重试' });
      }
      if (stClean.error) {
        if (stClean.error.code === 'ENOENT') {
          const lst = await lstatWithinLocal(clean, 2000);
          if (lst.timedOut) {
            return res.status(504).json({ error: '读取工作区路径超时，请稍后重试' });
          }
          if (lst.stat?.isSymbolicLink()) {
            return res.status(400).json({ error: '目标路径是失效的符号链接，无法作为工作区' });
          }
          if (!createDir) {
            return res.json({ needsCreate: true, addedPath: clean });
          }
          if (await isRemoteSensitiveHomePath(clean)) {
            return res.status(403).json({
              code: 'SENSITIVE_DIR_FORBIDDEN',
              error: '敏感配置与密钥目录禁止新建工作区子目录',
            });
          }
          try {
            const firstCreated = await mkdir(clean, { recursive: true });
            createdNewDir = typeof firstCreated === 'string' && firstCreated.length > 0;
          } catch {
            return res.status(500).json({ error: '新建文件夹失败，请检查目录权限或路径是否有效' });
          }
        } else if (stClean.error.code === 'ENOTDIR') {
          return res.status(400).json({ error: '路径不是目录' });
        } else if (stClean.error.code === 'EACCES' || stClean.error.code === 'EPERM') {
          return res.status(403).json({ error: '无权访问该目录' });
        } else {
          return res.status(400).json({ error: '无法访问该路径' });
        }
      } else if (!stClean.stat?.isDirectory()) {
        return res.status(400).json({ error: '路径不是目录' });
      }
      // r219:会话目录名按命令行的规则(真实路径、macOS 上 NFC、超长截断加校验码,projects 下已有只差大小写的目录时用它的
      // 拼写),登记 cwd 与 addedPath 存真实路径 —— 与命令行写进会话记录的 cwd 逐字相同。Windows 上照旧按输入只做替换。
      // 取真实路径 5 秒还没返回(卡住的网络盘、外接硬盘唤醒)就 504,不建目录、不写文件。
      const resolvedDir = await resolveProjectDirName(clean, { timeoutMs: 5000, projectsDir: PROJECTS_DIR });
      if (resolvedDir.timedOut) {
        return res.status(504).json({ error: '读取工作区路径超时,请稍后重试' });
      }
      addedPath = resolvedDir.canonical;
      addedHash = resolvedDir.name;
      // A6:导入时探测 git 状态(三态见 classifyGitProbe),只作标记随响应返回,不阻断
      // 导入(链路里既有的 rev-parse 检测都在使用时:worktree/git/checkpoints)。
      gitProbe = await probeGitState(addedPath);
      // 兼容旧前端 bundle(打包版前端与服务端可能不同版):noGitHead 语义不变。
      noGitHead = gitProbe.gitState !== 'ok';
      const projectDir = join(PROJECTS_DIR, addedHash);
      try {
        await mkdir(projectDir, { recursive: true });
      } catch (err) {
        // If mkdir fails for any other reason, surface it — registering a
        // project that can't be created is a hard error.
        return res.status(500).json({ error: 'mkdir projects/<hash> failed: ' + err.message });
      }
      // Persist the REAL absolute path in a sidecar. The hash is lossy
      // (Unicode → dashes), so neither decode nor a colliding sibling dir can
      // recover it. session-reader reads this to (a) report the correct cwd
      // for sending the first message, and (b) filter out sessions belonging
      // to a DIFFERENT real path that the CLI collapsed into the same dir.
      try {
        await writeFile(
          join(projectDir, '.cgui-meta.json'),
          JSON.stringify({ cwd: addedPath, addedAt: Date.now() }, null, 2) + '\n',
        );
      } catch { /* best-effort — sidecar is an optimization, not required */ }
      // Un-hide server-side: an explicitly added folder MUST be visible, even if
      // its (lossy) hash was hidden before or collides with a hidden sibling.
      // Relying on the client to un-hide fails if it runs a stale bundle or the
      // persist races a reload — the folder then re-hides on next fetch.
      // r151e ⑥:走偏好模块的写队列 + 严格读 + 原子写(之前在这里直接 readFile / writeFile prefs.json)。
      // 偏好文件读不出 / 写不进只记日志,添加项目照旧成功。
      try {
        await unhideProjectInPrefs(addedHash);
      } catch (e) {
        console.warn(`[settings] 添加项目时未能把它移出隐藏列表(偏好文件读不出或写不进):${e?.code || e?.message || e}`);
      }
    }

    const hasPermissionsField = Object.hasOwn(body, 'permissions');
    if (hasPermissionsField) {
      if (!isPlainObject(body.permissions) || hasProtoPollutionKey(body.permissions)) {
        return res.status(400).json({ code: 'INVALID_PERMISSIONS_OBJECT', error: 'permissions 必须是普通对象且不能包含非法键' });
      }
    }

    const settingsPath = resolveSettingsPath();
    const writeRes = await enqueueSettingsWrite(async () => {
      const { data: current } = await readSettingsFileForWrite(settingsPath);
      if (hasPermissionsField) {
        const patchCheck = validatePermissionsPatch(body.permissions, current.permissions);
        if (!patchCheck.valid) {
          return { status: 400, body: { code: patchCheck.code, error: patchCheck.error } };
        }
      }
      // Also scrub any pre-existing `_addProject` pollution from earlier bug.
      delete current._addProject;
      const updated = computeUpdatedSettings(current, body, replace);
      // 原始配置里 model 字段与 env.ANTHROPIC_MODEL 表达同一意图(默认模型),但 env 在
      // model-resolver 里优先级更高。用户只在 JSON 改 model、不改 env 时,env 会覆盖
      // model → "改默认模型看起来没生效"(改 sonnet 顶栏仍 haiku)。官方端点下两者不一致
      // 时以 model 为准对齐 env(与顶栏选模型同时写两者的行为一致)。第三方 provider
      // (base_url 非官方)下 env.ANTHROPIC_MODEL 是上游真实模型,不动。
      {
        const base = String(updated.env?.ANTHROPIC_BASE_URL || '');
        const official = !base || /\/\/api\.anthropic\.com/.test(base);
        if (official && updated.model && updated.env?.ANTHROPIC_MODEL && updated.env.ANTHROPIC_MODEL !== updated.model) {
          updated.env.ANTHROPIC_MODEL = updated.model;
        }
      }
      // SSRF 守卫(同口径,环回放行):整包 JSON 编辑可写入任意 ANTHROPIC_BASE_URL。
      for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_URL']) {
        if (updated.env?.[k]) {
          try { await assertPublicBaseURL(updated.env[k]); } catch (e) { return { status: e.status || 400, body: { error: e.message } }; }
        }
      }
      await atomicWriteJson(settingsPath, updated);
      refreshSettingsEnvSecrets(updated);
      return {
        status: 200,
        body: {
          ...updated,
          ...(addedHash ? {
            addedHash,
            addedPath,
            noGitHead,
            ...gitProbe,
          } : {}),
        },
      };
    });

    // r329c: 必须在 settings.json 写盘成功之后再执行 _initGit，严禁直接调 execFileP('git', ...)：
    // - 按真实路径硬拒绝文件系统根、用户家目录与四大敏感目录子树；
    // - 门禁/预检通过后、紧邻真正执行 `git init` 前再以异步 lstat 核验 `.git` 严格 ENOENT 并钉住父目录真实路径；
    // - 仅当 `gitInitAttempted && !gitInitialized && !hadDotGitBefore` 且双重核验父目录 realpath 未变 + `.git` 为非软链普通目录时才清理半残 `.git`；
    // - 将 `probeGitState` 移至 `if (gitInitialized)` 独立块，杜绝初始化成功后探测偶发异常误删刚建好的 `.git`。
    if (writeRes.status === 200 && addedHash && addedPath && initGit && gitProbe.gitState === 'notRepo') {
      let gitInitialized = false;
      let gitInitError = null;
      const forbidden = isForbiddenGitInitDir(addedPath) || (await isRemoteSensitiveHomePath(addedPath));
      if (forbidden) {
        gitInitError = '该目录为系统根目录、家目录或敏感配置目录，已跳过初始化 Git 仓库。';
      } else {
        const dotGitPath = join(addedPath, '.git');
        let gitInitAttempted = false;
        let hadDotGitBefore = true;
        let expectedParentReal = null;
        try {
          if (!createdNewDir) {
            const trustDeny = await workspaceTrustGate(addedPath);
            if (trustDeny) {
              throw Object.assign(new Error('workspace not trusted'), { code: 'WORKSPACE_NOT_TRUSTED' });
            }
          }
          const resolvedParent = await realpathWithinLimit(realpathNative, addedPath, 2000);
          if (typeof resolvedParent !== 'string' || !resolvedParent) {
            throw Object.assign(new Error('realpath unavailable'), { code: 'ENOENT' });
          }
          expectedParentReal = normalizePathForCompare(resolvedParent);
          const preLst = await lstatWithinLocal(dotGitPath, 2000);
          if (preLst.timedOut) {
            throw Object.assign(new Error('lstat timed out'), { killed: true });
          }
          hadDotGitBefore = preLst.error?.code !== 'ENOENT';
          gitInitAttempted = true;
          if (createdNewDir) {
            await gitInitNewEmptyDir(addedPath, { timeout: 8000 });
          } else {
            await gitIn(addedPath, ['init'], { timeout: 8000 });
          }
          gitInitialized = true;
        } catch (err) {
          const isPrecheckReject = err?.code === 'ENOTEMPTY' || err?.code === 'ENOTDIR' || err?.code === 'EPERM' || err?.code === 'EINVAL';
          if (gitInitAttempted && !gitInitialized && !hadDotGitBefore && !isPrecheckReject && expectedParentReal) {
            const curParent = await realpathWithinLimit(realpathNative, addedPath, 2000);
            const curParentNorm = typeof curParent === 'string' && curParent
              ? normalizePathForCompare(curParent)
              : '';
            if (curParentNorm && curParentNorm === expectedParentReal) {
              const postLst = await lstatWithinLocal(dotGitPath, 2000);
              if (postLst.stat?.isDirectory() && !postLst.stat?.isSymbolicLink()) {
                await rmAsync(dotGitPath, { recursive: true, force: true }).catch(() => {});
              }
            }
          }
          gitInitError = formatSafeGitInitError(err);
        }
        if (gitInitialized) {
          try {
            gitProbe = await probeGitState(addedPath);
            noGitHead = gitProbe.gitState !== 'ok';
          } catch {
            // git init 已成功，后续状态复检失败不回滚刚建好的仓库，也不与 gitInitialized 冲突
          }
        }
      }
      writeRes.body = {
        ...writeRes.body,
        noGitHead,
        ...gitProbe,
        ...(gitInitialized ? { gitInitialized: true } : {}),
        ...(gitInitError ? { gitInitError } : {}),
      };
    }

    if (writeRes.status === 200) {
      try { cancelAllPredicts({ resetCircuit: true, clearCache: true }); } catch {}
    }

    res.status(writeRes.status).json(writeRes.body);
  } catch (err) {
    if (err?.status === 409 && (err?.code === 'CONFIG_CORRUPT' || err?.code === 'CONFIG_UNREADABLE')) {
      return res.status(409).json({ code: err.code, error: err.message });
    }
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/provider
 * Inspect settings.json (or process env) for an ANTHROPIC_BASE_URL +
 * ANTHROPIC_MODEL that would indicate a `cc switch`-style provider redirect.
 * The Claude CLI lies about the upstream model in its stream-json output
 * (it always says "claude-sonnet-X-X" because the CLI itself is Claude-shaped),
 * but `ANTHROPIC_MODEL` env tells us the REAL backend model the proxy will
 * forward to. Pricing should follow the backend, not the facade.
 *
 * Returns: { baseUrl, providerHint, model } where:
 *   providerHint ∈ 'anthropic' | 'deepseek' | 'mimo' | 'openrouter'
 *                | 'siliconflow' | 'bedrock' | 'vertex' | 'unknown'
 *   model        — the resolved upstream model (env-set, else null)
 */
router.get('/provider', async (_req, res) => {
  try {
    if (geminiRestorePromise) await geminiRestorePromise.catch(() => {});
    let env = {};
    let apiKeyHelper = '';
    let settingsObj = {};
    try {
      const settings = parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8'));
      if (settings && typeof settings === 'object') settingsObj = settings;
      if (settings && settings.env && typeof settings.env === 'object') env = settings.env;
      if (typeof settings?.apiKeyHelper === 'string') apiKeyHelper = settings.apiKeyHelper;
    } catch {}
    // env vars on settings.json win over process.env (cc switch writes there).
    const baseUrl = String(
      env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_URL ||
      process.env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_API_URL || ''
    );
    const model = String(
      env.ANTHROPIC_MODEL || env.CLAUDE_MODEL ||
      process.env.ANTHROPIC_MODEL || process.env.CLAUDE_MODEL || ''
    ) || null;

    // 计费口径判据(只回布尔,绝不回令牌本身):官方订阅切换时 /provider/switch 的
    // official 分支会显式删掉 ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY 回到 OAuth 登录,
    // 所以「providerHint=anthropic 且这两个 key 都没有」= 包月订阅,前端据此对 Claude 系
    // 模型只显示用量不显示价格(第三方模型照常显示,那是另外真金白银付的)。
    // apiKeyHelper 也算有 key:它是 CLI 现取 API key 的钩子,配了它就是按量付费,
    // 漏判会把付费用户的价格藏掉(失败方向必须是"不多藏")。
    // 不看 process.env:server/index.js 启动时 stripInheritedProviderEnv() 已把
    // ANTHROPIC_AUTH_TOKEN/API_KEY 从本进程 env 删掉,写在这里是死代码,徒增误解。
    const hasAuthKey = !!(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || apiKeyHelper);

    const u = baseUrl.toLowerCase();
    let providerHint = 'anthropic';
    if (!u || u.includes('anthropic.com')) providerHint = 'anthropic';
    else if (u.includes('deepseek')) providerHint = 'deepseek';
    else if (u.includes('mimo') || u.includes('xiaomi')) providerHint = 'mimo';
    else if (u.includes('openrouter')) providerHint = 'openrouter';
    else if (u.includes('siliconflow')) providerHint = 'siliconflow';
    else if (u.includes('bedrock') || u.includes('amazonaws')) providerHint = 'bedrock';
    else if (u.includes('vertex') || u.includes('googleapis')) providerHint = 'vertex';
    else providerHint = 'unknown';

    // protocol: 'openai' only when we're routing through the embedded
    // Anthropic→OpenAI proxy (codex-local etc). Every claude-format provider —
    // official subscription AND relays like mimo/deepseek/openrouter — is
    // 'anthropic' protocol: the CLI talks the Anthropic wire format and
    // `--effort` is transmitted. The OpenAI proxy can't map --effort, so it's
    // the only case where reasoning effort is meaningless.
    let protocol = 'anthropic';
    try { await readFile(OPENAI_ACTIVE_PATH, 'utf-8'); protocol = 'openai'; } catch {}
    if (protocol === 'anthropic') {
      try { await readFile(GEMINI_ACTIVE_PATH, 'utf-8'); protocol = 'gemini'; } catch {}
    }

    // r319: 统一调用 provider-env.js 的非敏感只读指纹算法（兼容 BOM、URL 清洗与本地回环代理上游），
    // 与 WS provider-change 严格同口径且绝不返回明文 Token / Key。
    const providerFp = computeProviderFingerprint({
      settingsRaw: settingsObj,
      openaiActivePath: OPENAI_ACTIVE_PATH,
      anthropicActivePath: ANTHROPIC_ACTIVE_PATH,
      geminiActivePath: GEMINI_ACTIVE_PATH,
    });

    res.json({ baseUrl, providerHint, model, protocol, hasAuthKey, providerFp });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── CC Switch provider integration ──────────────────────────────
// CC Switch stores ONE full settings.json snapshot per provider in a SQLite db
// (~/.cc-switch/cc-switch.db, table `providers`). We READ it (never write it) to
// list the user's claude providers and switch by overwriting ~/.claude/settings.json
// with the chosen snapshot — same semantics as the CC Switch desktop app, so the
// phone gets a one-tap switch. The CLI reads settings.json on its next spawn.

// Read-only query through the system `sqlite3` CLI (no new npm dependency, and
// -readonly guarantees we can't mutate the user's CC Switch db).
// r125:带原因的形态 —— GET /providers 要把"cc-switch 库为什么没读到"写进 warning(P3-3),
// 其余调用方仍用下面只回 rows 的 ccSwitchQuery(失败 = [],行为不变)。
// 库文件不存在时直接短路:不必起 sqlite3 子进程(每次 GET /providers 都要跑一遍)。原因文本只含
// 库路径与 sqlite 的错误短语,不含任何配置内容。
function describeCcSwitchError(err) {
  if (err?.code === 'ENOENT') return 'sqlite3 命令不可用';
  const text = String(err?.stderr || err?.message || err || '').split('\n').find((l) => l.trim()) || '未知错误';
  if (/not a database/i.test(text)) return `cc-switch 数据库文件损坏或不是 SQLite 文件（${CC_SWITCH_DB}）`;
  if (/unable to open database/i.test(text)) return `cc-switch 数据库无法打开（${CC_SWITCH_DB}）`;
  if (/locked|busy/i.test(text)) return `cc-switch 数据库被占用（${CC_SWITCH_DB}）`;
  if (/no such table/i.test(text)) return `cc-switch 数据库里没有 providers 表（${CC_SWITCH_DB}）`;
  if (err?.killed || /ETIMEDOUT|timed out/i.test(text)) return `读取 cc-switch 数据库超时（${CC_SWITCH_DB}）`;
  return `读取 cc-switch 数据库失败：${text.replace(/^Error:\s*/i, '').slice(0, 160)}`;
}
async function ccSwitchQueryDetailed(sql) {
  // r126:missing 标记区分"未安装"(不算用户可见警告)与"读取出错 / 损坏"(要显示)。
  if (!existsSync(CC_SWITCH_DB)) return { rows: [], error: `未找到 cc-switch 数据库（${CC_SWITCH_DB}）`, missing: true };
  try {
    const { stdout } = await execFileP('sqlite3', ['-json', '-readonly', CC_SWITCH_DB, sql], {
      timeout: 5000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    });
    const t = stdout.trim();
    return { rows: t ? JSON.parse(t) : [], error: null };
  } catch (err) {
    return { rows: [], error: describeCcSwitchError(err) };
  }
}
async function ccSwitchQuery(sql) {
  return (await ccSwitchQueryDetailed(sql)).rows;
}

// Parse an OpenAI-format (app_type=codex/opencode) provider's settings_config.
// Returns { baseURL, apiKey, models[] } or null if it isn't usable.
function parseOpenAIProvider(settingsConfig) {
  let d;
  try { d = JSON.parse(settingsConfig); } catch { return null; }
  const o = d?.options || {};
  const baseURL = o.baseURL || o.base_url;
  const apiKey = o.apiKey || o.api_key;
  if (!baseURL || !apiKey) return null;
  const models = d.models && typeof d.models === 'object' ? Object.keys(d.models) : [];
  return { baseURL, apiKey, models };
}

// GET /api/providers — list the user's providers from CC Switch.
// `claude` providers are Anthropic-native; `openai` providers (codex/opencode
// app_type) are OpenAI-compatible and routed through the embedded translation
// proxy on switch. NEVER returns settings_config / API keys.
router.get('/providers', async (req, res) => {
  // r125(P3-3):逐段兜底,局部失败降级而不是整体 500 —— cc-switch 库读不到 / 某份 json 半写或损坏时,
  // 仍返回内置官方 + 读得到的部分,并在 warning 里说明哪部分没读到(前端只记日志,不当成加载失败)。
  // 只有内置官方行都拼不出来(下面 try 里真正抛出)才 500;500 体里也带上已收集的 warning。
  const restricted = isTunnelRestrictedRead(req);
  const home = homedir();
  const maskWarningText = (s) => (restricted && typeof s === 'string' ? maskHomeInMessage(s, home) : s);
  const maskWarningItem = (it) => {
    if (!restricted || !it || typeof it !== 'object') return it;
    return {
      ...it,
      ...(typeof it.file === 'string' ? { file: maskHomePath(it.file, home) } : {}),
      ...(typeof it.message === 'string' ? { message: maskHomeInMessage(it.message, home) } : {}),
      ...(typeof it.backup === 'string' ? { backup: maskHomePath(it.backup, home) } : {}),
    };
  };
  const warnings = [];
  // r126:结构化警告 warnings[](INTERFACE-r126 §B1):{ kind, file, message, backup },kind ∈
  // config-corrupt(某份 GUI 配置 json 损坏,首读已备份)| ccswitch-error(cc-switch 库读取出错 / 损坏)|
  // ccswitch-missing(未安装,不算用户可见警告)。上面的 warning 字符串(r125 契约)原样保留、二者并存。
  const warningItems = [];
  const guard = async (label, fn, fallback) => {
    try { return await fn(); } catch (err) { warnings.push(`${label}：${err?.message || err}`); return fallback; }
  };
  const ccSwitchWarning = (q, message) => ({ kind: q.missing ? 'ccswitch-missing' : 'ccswitch-error', file: CC_SWITCH_DB, message, backup: null });
  try {
    // K4: 一次性导入后停止读 cc-switch.db,GUI 自己管 customProviders 即可。
    const imported = await guard('导入标记读取失败', () => isCCSwitchImported(), false);
    let dbRows = [];
    let oaRows = [];
    if (!imported) {
      const q1 = await ccSwitchQueryDetailed(
        "SELECT id, name, category, is_current, settings_config FROM providers WHERE app_type='claude' ORDER BY sort_index"
      );
      dbRows = q1.rows;
      if (q1.error) {
        warnings.push(`cc-switch 导入项未读到：${q1.error}`);
        warningItems.push(ccSwitchWarning(q1, `cc-switch 导入项未读到：${q1.error}`));
      } else {
        // 同一个库:第一条查询失败就不再查第二条(免得同一原因重复报、重复等超时)。
        const q2 = await ccSwitchQueryDetailed(
          "SELECT id, name, app_type, settings_config FROM providers WHERE app_type IN ('codex','opencode') ORDER BY sort_index"
        );
        oaRows = q2.rows;
        if (q2.error) {
          warnings.push(`cc-switch 的 OpenAI 格式导入项未读到：${q2.error}`);
          warningItems.push(ccSwitchWarning(q2, `cc-switch 的 OpenAI 格式导入项未读到：${q2.error}`));
        }
      }
    }
    const rows = withBuiltinOfficial(dbRows);
    // A GUI switch is authoritative over the db's stale is_current; fall back to
    // the db flag only when the GUI hasn't switched anything yet.
    // r126:active-provider.json / provider-models.json 损坏 → 该段按空处理照旧,但原因进 warning 与 warnings[]。
    const activeRead = await guard('当前 provider 标记读取失败', () => readActiveProviderIdDetailed(), { id: null, warning: null });
    if (activeRead.warning) { warnings.push(activeRead.warning.message); warningItems.push(activeRead.warning); }
    const activeId = activeRead.id;
    const isCur = (id, dbCurrent) => (activeId != null ? id === activeId : dbCurrent);
    // User's multi-select overrides the cc-switch static models list (when set).
    const selRead = await guard('模型选择存储读取失败', () => readProviderModelsDetailed(), { map: {}, warning: null });
    if (selRead.warning) { warnings.push(selRead.warning.message); warningItems.push(selRead.warning); }
    const sel = selRead.map;
    const openai = [];
    for (const r of oaRows) {
      const p = parseOpenAIProvider(r.settings_config);
      if (p) openai.push({ id: r.id, name: r.name, appType: r.app_type, format: 'openai', models: sel[r.id]?.length ? sel[r.id] : p.models, isCurrent: isCur(r.id, false) });
    }
    // GUI custom providers (never expose apiKey — only whether one is stored).
    // 半写 / 损坏的 custom-providers.json:自定义项这一段为空,原因进 warning(不再静默)。
    const customRead = await readCustomProvidersDetailed();
    if (customRead.warning) warnings.push(customRead.warning);
    if (customRead.corruptWarning) warningItems.push(customRead.corruptWarning);
    const customProviders = customRead.list.filter((p) => p && typeof p === 'object').map((p) => ({
      id: p.id, name: p.name, type: p.type, baseURL: p.baseURL,
      models: p.models || [], defaultModel: p.defaultModel || '', tierModels: p.tierModels || null,
      // R3: 计价层(pricing.js setUserPrices)与编辑表单预填都读这里。apiKey 永不下发,
      // 边界不变 —— 只多了两个用户自己填的配置字段。
      // contextWindow 原先没回显 → 表单预填恒空 → 每次「更新」都把已存的窗口清掉(PUT 收到
      // null 即删)。补上它顺带修掉这条:同一处遗漏,modelPrices 不补一样会被清空。
      contextWindow: p.contextWindow || null, modelPrices: p.modelPrices || null,
      // r15-2【数据丢失必修】modelMeta 原先不在这里下发,而 Provider 编辑器读的正是本接口
      // (App.jsx load()→setCustomProviders→editing)→ setModelCaps(editing.modelMeta?…:{})
      // 恒开成空 → 保存时恒发 body.modelMeta={} → PUT 见 {}!==undefined → sanitize 返回 null
      // → delete list[idx].modelMeta。于是"改个名字/换个 key"就把用户手配的思考声明静默清空
      // (catalog 条目随后被预填补回,source:'user'/历史无 source 的用户声明永久丢失)。
      // 下发预填版而非裸值:顺带让存量 provider 在编辑器里看得见目录判定(那行"目录预填,
      // 可修改"的小字此前永远显示不出来)。预填是纯函数、不写盘,用户声明永不被覆盖。
      modelMeta: applyCatalogPrefill(p.models, p.modelMeta || null, p.type),
      // r78:头像。**必须在这里下发** —— Provider 编辑器预填读的正是本接口,不下发
      // 就恒空 → 保存时发 avatar:'' → PUT 判成清除 → 用户"改个名字"把头像静默清掉
      // (contextWindow / modelPrices / modelMeta 三个字段栽过同一个坑,见上方注释)。
      avatar: p.avatar || '',
      // 自定义额度端点四键(表单回填;Provider 编辑器读的正是本接口)。不下发就恒空 →
      // 保存时发空串 → PUT 判成清除 → 用户"改个名字"把额度接口静默清掉
      // (contextWindow / modelPrices / modelMeta / avatar 四个字段栽过同一个坑)。
      ...quotaFieldsOut(p),
      ...keyPoolFieldsOut(p),
      hasKey: !!p.apiKey, hasQuotaKey: !!p.quotaKey, isCustom: true, isCurrent: isCur(p.id, false),
    }));
    // B 方案: claude 只读组的 models[] 从其 snapshot.env 的 _MODEL 值提取(切换/导入路径
    // 同口径),否则档位下拉无选项。official 不给 models(它有真四档,不走 override)。
    const claudeProviders = rows.map((r) => {
      let models = [];
      if (r.category !== 'official') {
        try {
          const env = JSON.parse(r.settings_config)?.env || {};
          models = [...new Set(Object.entries(env)
            .filter(([k, v]) => /_MODEL$/.test(k) && typeof v === 'string' && v)
            .map(([, v]) => v))];
        } catch {}
      }
      return {
        id: r.id, name: r.name, appType: 'claude', format: 'claude',
        category: r.category || null, models,
        isCurrent: isCur(r.id, r.is_current === 1),
      };
    });
    const overrides = await guard('override 存储读取失败', () => readProviderOverrides(), {});
    const safeWarningItems = warningItems.map(maskWarningItem);
    const safeWarnings = warnings.map(maskWarningText);
    const payload = {
      // rows 含合成的内置官方行 → available 恒 true(官方订阅任何时候都可切回),口径与列表一致。
      available: rows.length > 0 || openai.length > 0 || customProviders.length > 0,
      providers: claudeProviders,
      openaiProviders: openai,
      customProviders,
      // 回显所有 override(前端编辑器初始化用);无文件 = {}。
      overrides,
      // r126:结构化警告,恒为数组(全部正常时为 [])。
      warnings: safeWarningItems,
    };
    // 有任一来源没读到才带 warning(字符串,多条用「；」连接);全部正常不带该字段,响应形状与此前一致。
    if (safeWarnings.length) payload.warning = safeWarnings.join('；');
    res.json(payload);
  } catch (err) {
    const safeWarningItems = warningItems.map(maskWarningItem);
    const safeWarnings = warnings.map(maskWarningText);
    res.status(500).json({ error: maskWarningText(err.message), warnings: safeWarningItems, ...(safeWarnings.length ? { warning: safeWarnings.join('；') } : {}) });
  }
});

// POST /api/provider/switch { id } — overwrite ~/.claude/settings.json with the
// chosen provider's snapshot. Timestamped backup first so it's reversible. We
// never write the CC Switch db (so its own is_current may lag — GUI reads the
// live settings.json via GET /provider, which is authoritative).
//
// r145 F3:切换 / 保存后自动重切 / 删除 provider 走同一条串行队列(同一进程内一次只跑一个)。
// 代理上游是进程内单一变量,settings.json 是另一份状态,中间隔着多次 await:两次切换交错时上游以
// "后设置"为准、settings.json 以"后写入"为准,可分属两家(界面显示 B,对话却发往 A 并用 A 的密钥)。
// 写法同 writeCustomProviders 的队列:前一个失败不阻塞后一个;fn 自己兜底错误、不 reject。
let _providerOpQueue = Promise.resolve();
function serializeProviderOp(fn) {
  const run = _providerOpQueue.catch(() => {}).then(fn);
  _providerOpQueue = run;
  return run;
}
// 路由层只负责排队;实现在 handleProviderSwitch —— reapplyIfActive 已在队列里,直接调实现(不经路由层),免重入死锁。
// r151a:切换成功后广播一次 {type:'auto-audit', status}(INTERFACE Y.3.3);放在路由层,重切(reapply)不重复广播。
// 应答先扣住、广播发完再放行:调用方拿到应答时这次切换的广播已经发出(之后才连上的 WS 不会收到它);
// 在队列里算完再放行下一个切换,广播出去的状态不会和下一次切换交错。
router.post('/provider/switch', (req, res) => serializeProviderOp(async () => {
  const sendJson = res.json.bind(res);
  let held = null;
  res.json = (body) => { held = { body }; return res; };
  try {
    await handleProviderSwitch(req, res);
  } finally {
    res.json = sendJson;
    if (held) {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        // r316: 切换 provider 后立即全局吊销未消费单次放行授权、未核销续跑票据并撤除挂起的事后拦截卡。
        try { revokeAllAutoDenialState(); } catch {}
        try { dropAllAutoDenials('服务商已切换'); } catch {}
        await broadcastAutoAuditStatus();
      }
      sendJson(held.body);
    }
  }
}));
async function handleProviderSwitch(req, res) {
  let switchSucceeded = false;
  const origStatus = typeof res.status === 'function' ? res.status.bind(res) : null;
  const origJson = typeof res.json === 'function' ? res.json.bind(res) : null;
  let capturedStatus = 200;
  if (origStatus) {
    res.status = (code) => {
      capturedStatus = code;
      return origStatus(code);
    };
  }
  if (origJson) {
    res.json = (body) => {
      const code = Number.isInteger(res._status) && res._status > 0
        ? res._status
        : (Number.isInteger(res.statusCode) && res.statusCode > 0 ? res.statusCode : capturedStatus);
      if (code >= 200 && code < 300 && body?.ok === true) {
        switchSucceeded = true;
      }
      return origJson(body);
    };
  }
  try {
    return await handleProviderSwitchInner(req, res);
  } finally {
    if (origStatus) res.status = origStatus;
    if (origJson) res.json = origJson;
    if (switchSucceeded) {
      // r372 M4: 统一在 handleProviderSwitch 收尾取消在途预测并复位熔断与缓存，
      // 自动覆盖 POST /provider/switch 及 PUT /custom-providers/:id、PUT /provider-overrides/:id 经 rerunSwitchIfActive 的全部路径。
      try { cancelAllPredicts({ resetCircuit: true, clearCache: true }); } catch {}
      // r376: 全局切换至第三方服务商时同步吊销可能残留的官方隔离路由
      if (req?.body?.id && req.body.id !== BUILTIN_OFFICIAL_ID) {
        try { notifyCustomProviderChanged(BUILTIN_OFFICIAL_ID); } catch {}
      }
    }
  }
}
async function handleProviderSwitchInner(req, res) {
  try {
    const { id, model } = req.body || {};
    if (!id || typeof id !== 'string') return res.status(400).json({ error: 'id required' });
    // r126:active-provider.json 损坏时在**任何副作用之前**拒绝(409):切换路径先改写 settings.json 再写
    // 这个标记,若到最后一步才拦,CLI 已切走而 GUI 标记没跟上。writeActiveProviderId 里还有同一道闸兜底。
    await assertWritable(ACTIVE_PROVIDER_PATH);
    // r145 F1:settings.json 存在但读不出 / 解析失败 → 同样在任何副作用之前 409(各写点读盘时还有同一道闸兜底)。
    await readClaudeSettingsForWrite();

    // Read ALL claude providers and match in JS — user input never touches SQL.
    // withBuiltinOfficial:db 无官方行时补合成行,使其 id 命中下面【现成的】official 分支。
    const dbRows = await ccSwitchQuery(
      "SELECT id, name, category, settings_config FROM providers WHERE app_type='claude'"
    );
    const rows = withBuiltinOfficial(dbRows);
    const hit = findClaudeProviderRow(rows, id);

    // Not a claude provider? Try the OpenAI-format set (routed via proxy).
    if (!hit) {
      const oaRows = await ccSwitchQuery(
        "SELECT id, name, settings_config FROM providers WHERE app_type IN ('codex','opencode')"
      );
      const oaHit = oaRows.find((r) => r.id === id);
      if (oaHit) {
        const parsed = parseOpenAIProvider(oaHit.settings_config);
        if (!parsed) return res.status(500).json({ error: 'provider 配置缺少 baseURL/apiKey' });
        // Use the user's multi-select model list (which may add ids cc-switch's
        // static settings_config lacks, e.g. gpt-5.5) over the raw db list — same
        // precedence GET /providers uses — so ModelSelector offers all of them.
        const sel = await readProviderModels();
        const models = sel[oaHit.id]?.length ? sel[oaHit.id] : parsed.models;
        const up = await applyProviderOverride({ id: oaHit.id, name: oaHit.name, baseURL: parsed.baseURL, apiKey: parsed.apiKey, models });
        return switchToOpenAIUpstream(up, model, res);
      }
      // GUI custom providers (stored outside cc-switch).
      const custom = (await readCustomProviders()).find((p) => p.id === id);
      if (custom) return switchToCustomProvider(custom, model, res);
      // 503 判据用 dbRows(rows 恒含合成官方行,拿它判会把"db 读不到"误报成 404)。
      if (dbRows.length === 0) return res.status(503).json({ error: 'CC Switch 数据库不可用' });
      return res.status(404).json({ error: 'provider 不存在' });
    }

    let snapshot;
    try { snapshot = JSON.parse(hit.settings_config); }
    catch { return res.status(500).json({ error: 'provider 配置解析失败' }); }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      return res.status(500).json({ error: 'provider 配置非法' });
    }

    // cc-switch marks the official Anthropic subscription with category='official'.
    // Its stored settings_config can carry a STALE third-party env — cc-switch's
    // "common config" leaks deepseek's baseURL+token+models into every provider,
    // but cc-switch IGNORES them for official providers (uses the OAuth login). If
    // we applied that env literally the user's "Claude Official" would wrongly route
    // to deepseek. So for official: strip routing/auth env (use OAuth) and any
    // NON-claude model overrides, then write directly (no proxy).
    if (hit.category === 'official') {
      await withSettingsWriteLock(async () => {
        const current = await readClaudeSettingsForWrite();
        const env = { ...(current.env || {}) };
        for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_ATTRIBUTION_HEADER']) delete env[k];
        for (const k of Object.keys(env)) {
          if (/_MODEL$/.test(k) && !isClaudeModel(env[k])) { delete env[k]; delete env[k + '_NAME']; }
        }
        // 主对话模型 env.ANTHROPIC_MODEL 取值顺序(切回官方):
        //   1. 请求里显式选的 Claude 模型;
        //   2. env 里本来就有、且不是 haiku 的 Claude 模型(保留用户已钉的选择);
        //   3. 顶层 `model` 是 Claude 且不是 haiku → 用它(用户的全局默认,如 opus);
        //   4. 都没有 → 官方默认 sonnet。
        // haiku 防线(用户报"官方默认变 haiku"):env 被钉成 haiku、或顶层 `model` 是
        // haiku(含别名 "haiku")时都不采用 —— 顶层 `model` 是 cc 给子代理写的默认档,
        // 直接拿来当主对话模型会让官方主 chat 变 haiku,所以只在非 haiku 时才兜底。
        if (model && isClaudeModel(model)) {
          env.ANTHROPIC_MODEL = model;
        } else if (!isClaudeModel(env.ANTHROPIC_MODEL) || /haiku/i.test(env.ANTHROPIC_MODEL || '')) {
          const fallback = isClaudeModel(current.model) && !/haiku/i.test(current.model) ? current.model : 'claude-sonnet-4-6';
          env.ANTHROPIC_MODEL = fallback;
        }
        // r89:官方渠道下按类别关掉前缀缓存 env(并把 ENABLE_TOOL_SEARCH 还给用户原值)。
        await applyProviderPromptCache(env, false);
        const next = { ...current, env };
        // `next.model`(子代理默认档,官方下 cc 用 haiku)保持原样,不影响主 chat。
        const curModel = current.model;
        if (model && isClaudeModel(model)) next.model = model;
        else if (isClaudeModel(curModel)) next.model = curModel;
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        await backupSettings(ts);
        await atomicWriteJson(SETTINGS_PATH, next);
        refreshSettingsEnvSecrets(next);
      });
      await writeActiveProviderId(hit.id);
      await unlink(OPENAI_ACTIVE_PATH).catch(() => {});
      await unlink(ANTHROPIC_ACTIVE_PATH).catch(() => {});
      await unlink(GEMINI_ACTIVE_PATH).catch(() => {});
      setGeminiUpstream(null);
      // r10-10:切官方成功后预检订阅登录态(读钥匙串/credentials 的既有函数,只判空)。
      // 空 → 附 warning 不阻断:切换本身已生效,发消息才会撞 Not logged in,提前给指引。
      const oauthTok = await readClaudeOAuthToken().catch(() => '');
      return res.json(withOauthWarning({ ok: true, name: hit.name, via: 'official' }, oauthTok));
    }

    // Third-party Anthropic-format provider (deepseek/mimo/relay): route through
    // the local passthrough proxy so a logged-in subscription's OAuth token can't
    // override the provider's own key (the "every provider 401s with ...6gAA" bug).
    // Official Anthropic stays direct so the subscription itself keeps working.
    const snapBase = snapshot.env?.ANTHROPIC_BASE_URL || snapshot.env?.ANTHROPIC_API_URL || '';
    const snapTok = snapshot.env?.ANTHROPIC_AUTH_TOKEN || snapshot.env?.ANTHROPIC_API_KEY || '';
    if (!isOfficialAnthropic(snapBase) && snapTok) {
      const snapModels = [...new Set(Object.entries(snapshot.env || {})
        .filter(([k, v]) => /_MODEL$/.test(k) && typeof v === 'string' && v)
        .map(([, v]) => v))];
      const up = await applyProviderOverride(
        { id: hit.id, name: hit.name, baseURL: snapBase, authToken: snapTok, snapshot, models: snapModels },
      );
      return switchToAnthropicUpstream(up, model, res);
    }

    // Back up the current settings.json (timestamped) before overwriting.
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    // SSRF 守卫(同口径):snapshot.env 的 ANTHROPIC_BASE_URL 将直写 settings 由 CLI 直连。
    if (snapBase) {
      try { await assertPublicBaseURL(snapBase); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    }
    await withSettingsWriteLock(async () => {
      const current = await readClaudeSettingsForWrite(); // 先读:损坏就 409,连备份都不滚
      await backupSettings(ts);

      const env = mergeProviderEnv(current.env, snapshot.env || {});
      // r89:这条是"claude 格式 provider 直写"路径(官方端点,或非官方但没带 token)。
      // 按 baseURL 判类别:非官方端点才算第三方。
      await applyProviderPromptCache(env, !!(snapBase && !isOfficialAnthropic(snapBase)));
      const next = { ...current, env };
      if (snapshot.model) next.model = snapshot.model;
      await atomicWriteJson(SETTINGS_PATH, next);
      refreshSettingsEnvSecrets(next);
    });
    await ensureOnboardingFlag(); // 非官方分支同样无需登录:跳过终端首次向导
    await writeActiveProviderId(hit.id);
    await unlink(ANTHROPIC_ACTIVE_PATH).catch(() => {});
    // Switching to a NATIVE claude provider means we're off the OpenAI proxy.
    // Drop the openai-active marker, else restoreOpenAIProvider() on the next
    // server boot would clobber this settings.json back to the proxy — the model
    // would silently revert to the old gpt-* after any restart.
    await unlink(OPENAI_ACTIVE_PATH).catch(() => {});
    await unlink(GEMINI_ACTIVE_PATH).catch(() => {});
    setGeminiUpstream(null);
    res.json({ ok: true, name: hit.name });
  } catch (err) {
    sendRouteError(res, err);
  }
}

// BB6: per-provider 档位映射。把子代理/标题/compact 用的 tier alias(haiku/sonnet/
// opus/fable)分别映射到该 provider 的真实模型(简单任务用便宜的,难的用强的)。
// fable 档:CLI 2.1.201 起 ANTHROPIC_DEFAULT_FABLE_MODEL 为原生第四档(agent .md 可写
// model: fable,与 opus 是独立槽位,借 opus 档注入语义是错的)。
// tierModels = { haiku?, sonnet?, opus?, fable? }(每值须 ∈ provider models[],写入时已校验)。
// 缺档回退到 chosen → 维持现 BA1 行为(全档=选中模型),向后兼容。
function resolveTierModels(tierModels, chosen) {
  const tm = (tierModels && typeof tierModels === 'object') ? tierModels : {};
  return {
    haiku:  tm.haiku  || chosen,
    sonnet: tm.sonnet || chosen,
    opus:   tm.opus   || chosen,
    fable:  tm.fable  || chosen,
  };
}

// 常驻 daemon 端口。本机装了 launchd 常驻代理(com.wsxwj.anthropic-proxy)时,它跑
// 的是本仓库同一份 anthropic-proxy / openai-proxy 代码,并自己 watch settings.json 与
// ~/.claude-gui/ 解析上游。把它的端口写进 settings.json 的好处:GUI 关掉之后,共用同一份
// settings.json 的 bot(telegram/微信)仍能转发,不再 ECONNREFUSED。
// 探测不通就回落 GUI 进程内端口 —— 公开版(没这个 daemon)、daemon 未装、daemon 挂掉
// 三种场景统一走这条回落路径,行为与探测前完全一致。
const DAEMON_ANTHROPIC_PORT = 8799;
const DAEMON_OPENAI_PORT = 8798;

// 纯 TCP 连通性探测:能建连即 true,超时/拒绝/异常一律 false,绝不抛。
// 不发送也不读取任何数据(自然不碰 token/key)。
// ponytail: 只判端口在听,不校验对端身份;回环 + 固定端口下够用,要更严就得给代理加健康端点。
export function probeTcpPort(port, { host = '127.0.0.1', timeout = 200 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const sock = createConnection({ host, port, timeout });
      sock.on('connect', () => { sock.destroy(); done(true); });
      sock.on('error', () => { sock.destroy(); done(false); });
      sock.on('timeout', () => { sock.destroy(); done(false); });
    } catch { done(false); }
  });
}

// 写进 settings.json 的代理端口:常驻 daemon 在听就用它,否则用 GUI 进程内代理端口。
export async function pickProxyPort(daemonPort, inProcessPort) {
  return (await probeTcpPort(daemonPort)) ? daemonPort : inProcessPort;
}

// Switch to an OpenAI-compatible provider. Unlike claude providers (whose
// settings_config IS a settings.json), these need the embedded proxy: we point
// the CLI's ANTHROPIC_BASE_URL at the loopback proxy and feed it the real
// upstream. We PRESERVE the current settings.json (hooks/plugins/permissions —
// notably the PreToolUse permission bridge) and only override the env keys.
// Normalized OpenAI-upstream switch — used by both cc-switch openai providers
// and GUI custom providers (type=openai). `up` = { id, name, baseURL, apiKey, models }.
async function switchToOpenAIUpstream(up, requestedModel, res) {
  // SSRF 守卫(与 fetch-models/test 同口径,环回放行):切换后代理会带 apiKey 直连
  // 该 baseURL,创建/编辑之外的切换路径(cc-switch 导入数据)也要挡内网。
  try { await assertPublicBaseURL(up.baseURL); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const models = up.models || [];
  const model = (requestedModel && models.includes(requestedModel))
    ? requestedModel
    : (models[0] || requestedModel);
  if (!model) return res.status(400).json({ error: 'provider 未配置任何模型,需手动指定 model' });

  // Start the proxy (idempotent, fixed port). It is pointed at this upstream only
  // after settings.json is written (r145 F3, see below).
  let port = getProxyPort();
  if (!port) port = await startOpenAIProxy();
  if (!port || port <= 0) {
    return res.status(503).json({ error: 'OpenAI 兼容代理启动失败' });
  }

  const targetPort = resolveConfiguredOpenAIProxyPort() !== null
    ? port
    : await pickProxyPort(DAEMON_OPENAI_PORT, port);

  // Start from the live settings.json inside the write lock so concurrent writes
  // (e.g. permissions.allow / hooks) are never clobbered by a stale snapshot.
  await withSettingsWriteLock(async () => {
    const current = await readClaudeSettingsForWrite();
    const env = { ...(current.env || {}) };
    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${targetPort}`;
    // The CLI must send *some* token; the proxy ignores it and injects the real
    // upstream key itself, so we never expose the real key to the CLI env file
    // beyond what cc-switch already stores.
    env.ANTHROPIC_AUTH_TOKEN = 'sk-openai-proxy';
    env.ANTHROPIC_MODEL = model;
    // Route subagent aliases (haiku/sonnet/opus/fable) to the provider's tier models so
    // Task subagents work under the OpenAI backend too. BB6: per-tier mapping when
    // configured, else all four = model (current BA1 behavior).
    {
      const t = resolveTierModels(up.tierModels, model);
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = t.haiku;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = t.sonnet;
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = t.opus;
      env.ANTHROPIC_DEFAULT_FABLE_MODEL = t.fable;
    }
    delete env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME;
    delete env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME;
    delete env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME;
    delete env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME;
    // A(#50085/#68900): third-party gateways keyed on the full request body get 0%
    // cache hits because CC prepends a per-request `cch=` nonce to the system prompt.
    // api.anthropic.com strips it; relays don't → set =0 to omit it. OpenAI proxy is
    // always a third-party path, so always set it here.
    env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
    // r89:openai 网关路径恒为第三方 → 按偏好写入静态系统提示快照 + 关 ToolSearch 的 env。
    await applyProviderPromptCache(env, true);

    const next = { ...current, env };
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    await backupSettings(ts);
    await atomicWriteJson(SETTINGS_PATH, next);
    refreshSettingsEnvSecrets(next);
  });
  // r145 F3:settings.json 落盘成功之后才切上游 —— 写盘失败时上游保持切换前的值(此前先切上游再写盘,
  // 写失败接口回 500,对话却已发往新的那家)。与上面的 writeFile 之间没有 await,不存在可观察的中间态。
  // r151m:models + defaultModel 供代理做 claude 名兜底映射(hook/bot 硬编码 claude 名时
  // 换成当前 provider 的真实模型),不再只靠 ANTHROPIC_MODEL 环境变量。
  const oaPool = up.pool instanceof ApiKeyPool
    ? up.pool
    : new ApiKeyPool({ primaryKey: up.apiKey || '', apiKeys: up.apiKeys || [], strategy: up.keyPoolStrategy || 'failover' });
  setOpenAIUpstream({
    baseURL: up.baseURL,
    providerName: up.name,
    apiKey: up.apiKey,
    apiKeys: up.apiKeys || [],
    keyPoolStrategy: up.keyPoolStrategy || 'failover',
    providerKind: up.providerKind,
    contextWindow: up.contextWindow,
    modelWindows: up.modelWindows,
    pool: oaPool,
    model,
    models: up.models,
    defaultModel: model,
  });
  await ensureOnboardingFlag(); // 第三方无需登录:跳过终端首次向导(新机地区屏蔽根治)
  try {
    await mkdir(join(homedir(), '.claude-gui'), { recursive: true });
    const marker = {
      providerId: up.id,
      name: up.name,
      baseURL: normalizeProviderBase(up.baseURL).base,
      credHash: computePoolCredHash(oaPool.getEnabledSlots().map((s) => s.key)),
      model,
      models,
    };
    if (up.defaultModel && models.includes(up.defaultModel)) marker.defaultModel = up.defaultModel;
    await writeFile(OPENAI_ACTIVE_PATH, JSON.stringify(marker));
  } catch {}
  await unlink(ANTHROPIC_ACTIVE_PATH).catch(() => {}); // off the anthropic proxy
  await unlink(GEMINI_ACTIVE_PATH).catch(() => {}); // off the gemini proxy
  setGeminiUpstream(null);
  await writeActiveProviderId(up.id);
  try {
    const providerFp = computeProviderFingerprint({
      settingsPath: SETTINGS_PATH,
      openaiActivePath: OPENAI_ACTIVE_PATH,
      anthropicActivePath: ANTHROPIC_ACTIVE_PATH,
      geminiActivePath: GEMINI_ACTIVE_PATH,
    });
    broadcast({ type: 'provider-change', path: SETTINGS_PATH, providerFp });
  } catch {}
  res.json({ ok: true, name: up.name, model, via: 'openai-proxy' });
}

// Switch to an Anthropic-format third-party provider VIA the passthrough proxy.
// Mirrors switchToOpenAIUpstream but no format translation: the proxy just swaps
// the (poisoned) OAuth auth header for the provider's real token and forwards.
// `up` = { id, name, baseURL, authToken, snapshot?, models? }.
async function switchToAnthropicUpstream(up, requestedModel, res) {
  // SSRF 守卫(同 switchToOpenAIUpstream):passthrough 代理带 authToken 直连该 baseURL。
  try { await assertPublicBaseURL(up.baseURL); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  let port = getAnthropicProxyPort();
  if (!port) port = await startAnthropicProxy();
  if (!port) return res.status(500).json({ error: 'anthropic 代理启动失败(端口占用)' });
  // 上游在 settings.json 落盘成功之后才切(r145 F3,见下方写盘处)。

  // Preserve the current settings base (hooks/MCP/plugins/permissions) and only
  // import provider env/model aliases from the provider snapshot, then redirect
  // BASE_URL to the loopback proxy.
  // AUTH_TOKEN is left as-is — the CLI's value is ignored (OAuth overrides it and
  // the proxy strips both), the proxy injects the real token from its upstream.
  const snapshot = (up.snapshot && typeof up.snapshot === 'object') ? up.snapshot : {};
  const proxyTargetPort = resolveConfiguredAnthropicProxyPort() !== null
    ? port
    : await pickProxyPort(DAEMON_ANTHROPIC_PORT, port);
  const { chosen, activeModel } = await withSettingsWriteLock(async () => {
    const current = await readClaudeSettingsForWrite();
    let env;
    if (up.clearTierAliases === true) {
      env = { ...(current.env || {}) };
      delete env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
      delete env.ANTHROPIC_DEFAULT_SONNET_MODEL;
      delete env.ANTHROPIC_DEFAULT_OPUS_MODEL;
      delete env.ANTHROPIC_DEFAULT_FABLE_MODEL;
    } else {
      env = mergeProviderEnv(current.env, snapshot.env || {});
    }
    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${proxyTargetPort}`;
    // 全新机器(从未 /login、无 OAuth、无旧 token)修复:CLI 手里必须有【某个】凭证才会发请求,
    // 否则直接报 "Invalid API key · Please run /login"(用户新机实报)。代理无条件用上游真实
    // 密钥覆盖鉴权头,CLI 侧值无所谓 → 缺失时写占位 token(与 switchToOpenAIUpstream 758 行
    // 的 'sk-openai-proxy' 同构);已有真 token(cc-switch snapshot 带的)保持不动。
    if (!env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY) env.ANTHROPIC_AUTH_TOKEN = 'sk-cgui-anthropic-proxy';
    // Pick the active model: explicit request (if valid) > the snapshot's existing
    // ANTHROPIC_MODEL (if it belongs to THIS provider) > the provider's first model.
    // Without this, clicking a custom provider row (no model arg) would inherit the
    // PREVIOUS provider's stale ANTHROPIC_MODEL.
    const models = up.models || [];
    const nextChosen = (requestedModel && (!models.length || models.includes(requestedModel)))
      ? requestedModel
      : (models.includes(env.ANTHROPIC_MODEL) ? env.ANTHROPIC_MODEL : (models[0] || env.ANTHROPIC_MODEL));
    if (nextChosen) env.ANTHROPIC_MODEL = nextChosen; else delete env.ANTHROPIC_MODEL;
    // BA1:子代理/标题/compact 等内部调用走 tier alias(haiku/sonnet/opus/fable),claude CLI
    // 会把 alias 本地展开成【官方 id】(如 claude-sonnet-4-6)再发给上游;第三方 anthropic
    // 中转没有该 id → 报 "<model> is not a model ... may not exist or no access",还连带
    // 让 bot 的 --resume 失败丢上下文。把四个 DEFAULT_*_MODEL 指向真实选中模型,alias 即
    // 重定向到第三方真实模型(与 switchToOpenAIUpstream 同构)。chosen 缺失时清掉,避免
    // 沿用上一个 provider 的陈旧值。仅 anthropic 第三方路径受影响,官方/openai 不动。
    if (nextChosen) {
      // BB6: per-tier mapping when configured, else all tiers = chosen (BA1 behavior).
      const t = resolveTierModels(up.tierModels, nextChosen);
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = t.haiku;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = t.sonnet;
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = t.opus;
      env.ANTHROPIC_DEFAULT_FABLE_MODEL = t.fable;
    } else {
      delete env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
      delete env.ANTHROPIC_DEFAULT_SONNET_MODEL;
      delete env.ANTHROPIC_DEFAULT_OPUS_MODEL;
      delete env.ANTHROPIC_DEFAULT_FABLE_MODEL;
    }
    // A(#50085/#68900): this path is always a third-party anthropic relay (routed
    // through the loopback passthrough proxy), never api.anthropic.com — so strip the
    // per-request `cch=` nonce that otherwise breaks gateway prompt caching.
    env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
    // r89:anthropic 中转路径恒为第三方 → 同上。
    await applyProviderPromptCache(env, true);
    const next = { ...current, env };
    if (snapshot.model) next.model = snapshot.model;
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    await backupSettings(ts);
    await atomicWriteJson(SETTINGS_PATH, next);
    refreshSettingsEnvSecrets(next);
    return { chosen: nextChosen, activeModel: env.ANTHROPIC_MODEL || null };
  });
  // r145 F3:落盘成功之后才切上游(同 switchToOpenAIUpstream):写盘失败时上游保持切换前的值。
  // r151m:同上,anthropic 透传路径也带 models + model/defaultModel(映射目标 = chosen);
  // model 与 defaultModel 同值分开传,与 openai 路径同口径。
  const anPool = up.pool instanceof ApiKeyPool
    ? up.pool
    : new ApiKeyPool({ primaryKey: up.authToken || '', apiKeys: up.apiKeys || [], strategy: up.keyPoolStrategy || 'failover' });
  setAnthropicUpstream({
    baseURL: up.baseURL,
    providerName: up.name,
    authToken: up.authToken,
    apiKeys: up.apiKeys || [],
    keyPoolStrategy: up.keyPoolStrategy || 'failover',
    pool: anPool,
    models: up.models,
    model: chosen,
    defaultModel: chosen,
  });
  await ensureOnboardingFlag(); // 第三方无需登录:跳过终端首次向导(新机地区屏蔽根治)
  try {
    await mkdir(join(homedir(), '.claude-gui'), { recursive: true });
    const marker = {
      providerId: up.id, name: up.name, baseURL: up.baseURL,
      credHash: computePoolCredHash(anPool.getEnabledSlots().map((s) => s.key)),
      model: activeModel, models: up.models || [],
    };
    if (up.defaultModel && (up.models || []).includes(up.defaultModel)) marker.defaultModel = up.defaultModel;
    await writeFile(ANTHROPIC_ACTIVE_PATH, JSON.stringify(marker));
  } catch {}
  await unlink(OPENAI_ACTIVE_PATH).catch(() => {}); // off the openai proxy
  await unlink(GEMINI_ACTIVE_PATH).catch(() => {}); // off the gemini proxy
  setGeminiUpstream(null);
  await writeActiveProviderId(up.id);
  try {
    const providerFp = computeProviderFingerprint({
      settingsPath: SETTINGS_PATH,
      openaiActivePath: OPENAI_ACTIVE_PATH,
      anthropicActivePath: ANTHROPIC_ACTIVE_PATH,
      geminiActivePath: GEMINI_ACTIVE_PATH,
    });
    broadcast({ type: 'provider-change', path: SETTINGS_PATH, providerFp });
  } catch {}
  res.json({ ok: true, name: up.name, model: activeModel, via: 'anthropic-proxy' });
}

// r328b: Switch to a native Gemini provider routed through the embedded gemini-proxy (8790).
async function switchToGeminiUpstream(up, requestedModel, res) {
  if (hasQueryOrHashInBaseURL(up.baseURL)) {
    return res.status(400).json({ error: GEMINI_QUERY_HASH_ERR });
  }
  try { await assertPublicBaseURL(up.baseURL); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const models = up.models || [];
  const model = (requestedModel && models.includes(requestedModel))
    ? requestedModel
    : (models[0] || requestedModel);
  if (!model) return res.status(400).json({ error: 'provider 未配置任何模型,需手动指定 model' });

  let port = getGeminiProxyPort();
  if (!port) port = await startGeminiProxy();
  if (!port || port <= 0) {
    return res.status(503).json({ error: 'Gemini 原生代理启动失败' });
  }

  await withSettingsWriteLock(async () => {
    const current = await readClaudeSettingsForWrite();
    const env = { ...(current.env || {}) };
    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
    env.ANTHROPIC_AUTH_TOKEN = 'sk-gemini-proxy';
    env.ANTHROPIC_MODEL = model;
    {
      const t = resolveTierModels(up.tierModels, model);
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = t.haiku;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = t.sonnet;
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = t.opus;
      env.ANTHROPIC_DEFAULT_FABLE_MODEL = t.fable;
    }
    delete env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME;
    delete env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME;
    delete env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME;
    delete env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME;
    env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
    await applyProviderPromptCache(env, true);
    const next = { ...current, env };
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    await backupSettings(ts);
    await atomicWriteJson(SETTINGS_PATH, next);
    refreshSettingsEnvSecrets(next);
  });

  const gmPool = up.pool instanceof ApiKeyPool
    ? up.pool
    : new ApiKeyPool({ primaryKey: up.apiKey || '', apiKeys: up.apiKeys || [], strategy: up.keyPoolStrategy || 'failover' });
  setGeminiUpstream({
    baseURL: up.baseURL,
    providerName: up.name,
    apiKey: up.apiKey,
    apiKeys: up.apiKeys || [],
    keyPoolStrategy: up.keyPoolStrategy || 'failover',
    contextWindow: up.contextWindow,
    modelWindows: up.modelWindows,
    pool: gmPool,
    model,
    models: up.models,
    defaultModel: model,
  });
  await ensureOnboardingFlag();
  try {
    await mkdir(join(homedir(), '.claude-gui'), { recursive: true });
    const marker = {
      providerId: up.id,
      name: up.name,
      baseURL: normalizeProviderBase(up.baseURL).base,
      credHash: computePoolCredHash(gmPool.getEnabledSlots().map((s) => s.key)),
      model,
      models,
    };
    if (up.defaultModel && models.includes(up.defaultModel)) marker.defaultModel = up.defaultModel;
    await atomicWriteJson(GEMINI_ACTIVE_PATH, marker, { mode: 0o600 });
  } catch {}
  await unlink(OPENAI_ACTIVE_PATH).catch(() => {});
  setOpenAIUpstream(null);
  await unlink(ANTHROPIC_ACTIVE_PATH).catch(() => {});
  setAnthropicUpstream(null);
  await writeActiveProviderId(up.id);
  try {
    const providerFp = computeProviderFingerprint({
      settingsPath: SETTINGS_PATH,
      openaiActivePath: OPENAI_ACTIVE_PATH,
      anthropicActivePath: ANTHROPIC_ACTIVE_PATH,
      geminiActivePath: GEMINI_ACTIVE_PATH,
    });
    broadcast({ type: 'provider-change', path: SETTINGS_PATH, providerFp });
  } catch {}
  res.json({ ok: true, name: up.name, model, via: 'gemini-proxy' });
}

// Switch to a GUI custom provider. openai → proxy (reuse upstream switch);
// anthropic → point the CLI straight at the upstream, no proxy.
async function switchToCustomProvider(p, requestedModel, res) {
  // B 方案: provider-overrides.json 优先于 custom-providers.json 自带的 defaultModel/
  // tierModels(统一规则:override ≥ provider 自带)。无 override 条目 = 用 p 原值,行为不变。
  const ov = (await readProviderOverrides())[p.id];
  if (ov && typeof ov === 'object') {
    const models = p.models || [];
    if (typeof ov.defaultModel === 'string' && models.includes(ov.defaultModel)) p = { ...p, defaultModel: ov.defaultModel };
    const tm = overrideTierModels(ov.tierModels, models);
    if (tm !== undefined) p = { ...p, tierModels: tm };
  }
  // AZ8: GUI 主动切 provider 且未显式带 model 时,优先用该 provider 的 defaultModel
  // (仍须在 models[] 内才生效),否则下游回退 models[0]。defaultModel 一并透传给
  // marker 文件,供 model-resolver 兜底用 oa.defaultModel || oa.models[0]。
  const defModel = (typeof p.defaultModel === 'string' && (p.models || []).includes(p.defaultModel))
    ? p.defaultModel : '';
  const effModel = requestedModel || defModel || undefined;
  const pool = getOrCreateCustomPool(p);
  if (p.type === 'openai') {
    return switchToOpenAIUpstream(
      {
        id: p.id, name: p.name, baseURL: p.baseURL, apiKey: p.apiKey,
        apiKeys: p.apiKeys || [], keyPoolStrategy: p.keyPoolStrategy || 'failover',
        providerKind: p.providerKind, contextWindow: p.contextWindow, modelWindows: p.modelWindows,
        pool, models: p.models || [], defaultModel: defModel, tierModels: p.tierModels,
      },
      effModel, res,
    );
  }
  if (p.type === 'gemini') {
    return switchToGeminiUpstream(
      {
        id: p.id, name: p.name, baseURL: p.baseURL, apiKey: p.apiKey,
        apiKeys: p.apiKeys || [], keyPoolStrategy: p.keyPoolStrategy || 'failover',
        contextWindow: p.contextWindow, modelWindows: p.modelWindows,
        pool, models: p.models || [], defaultModel: defModel, tierModels: p.tierModels,
      },
      effModel, res,
    );
  }
  const models = p.models || [];
  if (!isOfficialAnthropic(p.baseURL)) {
    return switchToAnthropicUpstream(
      {
        id: p.id, name: p.name, baseURL: p.baseURL, authToken: p.apiKey,
        apiKeys: p.apiKeys || [], keyPoolStrategy: p.keyPoolStrategy || 'failover',
        pool, clearTierAliases: true, models, defaultModel: defModel, tierModels: p.tierModels,
      },
      effModel, res,
    );
  }
  // official-anthropic custom upstream (rare) — direct, uses the CLI OAuth.
  // SSRF 守卫(同口径):该分支把 baseURL 直写 settings.env 由 CLI 直连,不过代理。
  try { await assertPublicBaseURL(p.baseURL); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const model = (effModel && models.includes(effModel))
    ? effModel : (defModel || models[0] || effModel || '');
  await withSettingsWriteLock(async () => {
    const current = await readClaudeSettingsForWrite();
    const env = { ...(current.env || {}) };
    env.ANTHROPIC_BASE_URL = p.baseURL;
    env.ANTHROPIC_AUTH_TOKEN = p.apiKey;
    if (model) env.ANTHROPIC_MODEL = model; else delete env.ANTHROPIC_MODEL;
    // Drop proxy-era subagent overrides so aliases resolve against THIS upstream.
    delete env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    delete env.ANTHROPIC_DEFAULT_SONNET_MODEL;
    delete env.ANTHROPIC_DEFAULT_OPUS_MODEL;
    delete env.ANTHROPIC_DEFAULT_FABLE_MODEL;
    delete env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME;
    delete env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME;
    delete env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME;
    delete env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME;
    // Official-anthropic direct (uses CLI OAuth) → the API strips the nonce itself,
    // so drop any stale attribution-header override left by a prior third-party switch.
    delete env.CLAUDE_CODE_ATTRIBUTION_HEADER;
    // r89:官方端点直连 → 按类别关掉前缀缓存 env(并还原用户的 ENABLE_TOOL_SEARCH)。
    await applyProviderPromptCache(env, false);
    const next = { ...current, env };
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    await backupSettings(ts);
    await atomicWriteJson(SETTINGS_PATH, next);
    refreshSettingsEnvSecrets(next);
  });
  await unlink(OPENAI_ACTIVE_PATH).catch(() => {}); // off the proxy
  await unlink(GEMINI_ACTIVE_PATH).catch(() => {});
  setGeminiUpstream(null);
  await writeActiveProviderId(p.id);
  res.json({ ok: true, name: p.name, model: model || null });
}

// GET /api/providers/import-status — { imported, ccSwitchAvailable, ccSwitchCount }
router.get('/providers/import-status', async (_req, res) => {
  const imported = await isCCSwitchImported();
  const rows = await ccSwitchQuery("SELECT id FROM providers WHERE app_type IN ('claude','codex','opencode')");
  res.json({ imported, ccSwitchAvailable: rows.length > 0, ccSwitchCount: rows.length });
});

// POST /api/providers/import-from-ccswitch — 一次性把 cc-switch.db 全部 provider 导入到
// custom-providers.json(含 key,server 侧从不返回 key 给前端)。之后 GET /providers 不再
// 读 cc-switch.db。重复触发时按 ccSwitchSource 去重,仅补差,不覆盖已编辑的条目。
router.post('/providers/import-from-ccswitch', async (_req, res) => {
  try {
    const claudeRows = await ccSwitchQuery(
      "SELECT id, name, category, settings_config FROM providers WHERE app_type='claude'"
    );
    const oaRows = await ccSwitchQuery(
      "SELECT id, name, settings_config FROM providers WHERE app_type IN ('codex','opencode')"
    );
    const list = await readCustomProviders();
    const seen = new Set(list.map((p) => p.ccSwitchSource).filter(Boolean));
    let added = 0;
    let skippedInvalid = 0; // baseURL 不过 SSRF 校验被跳过的条数,随响应带回
    // claude-format providers(第三方 anthropic 兼容):env.ANTHROPIC_BASE_URL/TOKEN + _MODEL 列表
    for (const r of claudeRows) {
      if (seen.has(r.id)) continue;
      if (r.category === 'official') continue; // OAuth 订阅不需要 key,不导入
      let snap; try { snap = JSON.parse(r.settings_config); } catch { continue; }
      const env = snap?.env || {};
      const baseURL = env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_URL;
      const apiKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
      if (!baseURL || !apiKey) continue;
      // 导入的 baseURL 与手写 POST 同口径过 SSRF 校验:不过就跳过,不与 apiKey 一起落盘。
      try { await assertPublicBaseURL(String(baseURL)); } catch { skippedInvalid++; continue; }
      const models = [...new Set(Object.entries(env)
        .filter(([k, v]) => /_MODEL$/.test(k) && typeof v === 'string' && v)
        .map(([, v]) => v))];
      list.push({
        id: randomUUID(),
        name: r.name,
        type: 'anthropic',
        baseURL: String(baseURL).replace(/\/+$/, ''),
        apiKey: String(apiKey),
        models,
        ccSwitchSource: r.id,
      });
      added++;
    }
    // openai-format(codex/opencode)providers
    for (const r of oaRows) {
      if (seen.has(r.id)) continue;
      const p = parseOpenAIProvider(r.settings_config);
      if (!p) continue;
      try { await assertPublicBaseURL(String(p.baseURL)); } catch { skippedInvalid++; continue; }
      list.push({
        id: randomUUID(),
        name: r.name,
        type: 'openai',
        baseURL: String(p.baseURL).replace(/\/+$/, ''),
        apiKey: String(p.apiKey),
        models: p.models || [],
        ccSwitchSource: r.id,
      });
      added++;
    }
    await writeCustomProviders(list);
    await markCCSwitchImported();
    res.json({ ok: true, added, skippedInvalid, total: list.length });
  } catch (err) { sendRouteError(res, err); }
});

// ── 自定义额度查询端点(INTERFACE-20260913-quota-endpoint §B) ────────────────────
// 四个键是**非敏感**的(不含密钥)→ GET 直接下发,表单持有全值。语义与 quotaKey
// **刻意不对称**(§B.4,最容易抄错的一处):quotaKey 是"缺失=保留 / 空串=清除"
// (前端从不持有明文);这四键是**整体覆盖** —— undefined = 保留(兼容旧前端),
// '' / null = 四键**一起**从落盘条目删掉(清 quotaURL 必须连带删另三个,否则留下
// 孤儿路径),非空 = 四键一起写入。
const QUOTA_FIELD_KEYS = ['quotaURL', 'quotaPath', 'quotaAuth', 'quotaCurrency'];

/** 下发形态(表单回填用)。未配置的条目四键给空值,前端据此判"未配置",不显示幻觉值。 */
function quotaFieldsOut(p) {
  return {
    quotaURL: p.quotaURL || '', quotaPath: p.quotaPath || '',
    quotaAuth: p.quotaAuth || 'bearer', quotaCurrency: p.quotaCurrency || '',
  };
}

/**
 * 写入四键。undefined = 不动;'' / null = 四键全删;非空 = 校验(§B.3 文案)→ SSRF
 * 守卫 → 整体写入。quotaAuth/quotaCurrency 取缺省值时**不落盘该键**(保持文件干净,
 * 与 modelPrices/modelMeta 的既有做法一致)。
 * 抛 { status, message }:调用点照既有 `{ error: '<人话>' }` 形态回,不新造错误形状。
 */
async function applyQuotaFields(entry, body) {
  const raw = body?.quotaURL;
  if (raw === undefined) return; // 旧前端:保留原值,不动
  if (raw === null || (typeof raw === 'string' && !raw.trim())) {
    for (const k of QUOTA_FIELD_KEYS) delete entry[k];
    return;
  }
  const cfg = checkQuotaConfig(body);
  if (cfg.error) { const e = new Error(cfg.error); e.status = 400; throw e; }
  // SSRF 守卫(与探测路径同一道):存下来的地址 server 会带着 key 去打,写入端必须挡内网。
  await assertQuotaPublicURL(cfg.url);
  entry.quotaURL = cfg.url;
  entry.quotaPath = cfg.path;
  if (cfg.auth !== 'bearer') entry.quotaAuth = cfg.auth; else delete entry.quotaAuth;
  if (cfg.currency) entry.quotaCurrency = cfg.currency; else delete entry.quotaCurrency;
}

// GET /api/custom-providers — list custom providers (never returns apiKey).
router.get('/custom-providers', async (_req, res) => {
  const list = await readCustomProviders();
  res.json({
    providers: list.map((p) => {
      const qMeta = classifyProviderQuota(p);
      return {
        id: p.id, name: p.name, type: p.type, baseURL: p.baseURL,
        models: p.models || [], defaultModel: p.defaultModel || '',
        tierModels: p.tierModels || null, hasKey: !!p.apiKey, hasQuotaKey: !!p.quotaKey,
        contextWindow: p.contextWindow || null, modelPrices: p.modelPrices || null,
        modelMeta: p.modelMeta || null, // r10-9:每模型思考能力声明
        avatar: p.avatar || '', // r78:头像(两个下发口必须齐,漏一个 = 那个消费者看不到头像)
        quotaCategory: qMeta.category,
        consoleUrl: qMeta.consoleUrl || null,
        ...quotaFieldsOut(p), // 自定义额度端点四键(同上:两个下发口必须齐)
        ...keyPoolFieldsOut(p), // r328:脱敏密钥池明细与策略
      };
    }),
  });
});

// r328: 独立池观测与手动恢复端点（纯脱敏，不回传明文密钥）
router.get('/custom-providers/:id/key-pool', async (req, res) => {
  try {
    const list = await readCustomProviders();
    const p = list.find((item) => item && item.id === req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    const pool = getOrCreateCustomPool(p);
    res.json({
      id: p.id,
      keyPoolStrategy: p.keyPoolStrategy === 'round_robin' ? 'round_robin' : 'failover',
      keyPoolCount: pool.getEnabledCount(),
      keyPool: pool.getSnapshot(),
    });
  } catch (err) { sendRouteError(res, err); }
});

router.post('/custom-providers/:id/key-pool/reset', async (req, res) => {
  try {
    const list = await readCustomProviders();
    const p = list.find((item) => item && item.id === req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    const pool = getOrCreateCustomPool(p);
    const keyId = typeof req.body?.keyId === 'string' && req.body.keyId.trim() ? req.body.keyId.trim() : null;
    pool.reset(keyId);
    res.json({
      ok: true,
      id: p.id,
      keyPoolStrategy: p.keyPoolStrategy === 'round_robin' ? 'round_robin' : 'failover',
      keyPoolCount: pool.getEnabledCount(),
      keyPool: pool.getSnapshot(),
    });
  } catch (err) { sendRouteError(res, err); }
});

// POST /api/custom-providers { name, type, baseURL, apiKey, models } — add one.
router.post('/custom-providers', async (req, res) => {
  try {
    const { name, type, baseURL, apiKey, quotaKey, models, defaultModel } = req.body || {};
    if (!name || typeof name !== 'string') return res.status(400).json({ error: 'name 必填' });
    if (!isValidProviderType(type)) return res.status(400).json({ error: 'type 必须是 openai、anthropic 或 gemini' });
    if (type === 'gemini' && hasQueryOrHashInBaseURL(baseURL)) return res.status(400).json({ error: GEMINI_QUERY_HASH_ERR });
    let url; try { url = new URL(baseURL); } catch { return res.status(400).json({ error: 'baseURL 非法' }); }
    if (!/^https?:$/.test(url.protocol)) return res.status(400).json({ error: 'baseURL 必须是 http(s)' });
    // SSRF 守卫与 fetch-models/test 同口径(本机环回中转放行):创建时挡下内网地址,
    // 否则切换后 server 会带 apiKey 直连它。
    try { await assertPublicBaseURL(baseURL); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    const poolCheck = validateProviderKeyPoolInput({
      rawApiKey: apiKey,
      rawApiKeys: req.body?.apiKeys,
      rawStrategy: req.body?.keyPoolStrategy,
      rawProviderKind: req.body?.providerKind,
      prev: null,
    });
    if (!poolCheck.ok) return res.status(poolCheck.status).json({ error: poolCheck.error });
    const cleanModels = Array.isArray(models) ? models.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim()) : [];
    const entry = {
      id: randomUUID(),
      name: name.trim(),
      type,
      baseURL: baseURL.trim().replace(/\/+$/, ''),
      apiKey: poolCheck.primaryKey,
      models: cleanModels,
    };
    if (poolCheck.hasExplicitApiKeys || poolCheck.apiKeys.length > 0) {
      entry.apiKeys = poolCheck.apiKeys;
    }
    if (req.body?.keyPoolStrategy !== undefined && req.body?.keyPoolStrategy !== null && req.body?.keyPoolStrategy !== '') {
      entry.keyPoolStrategy = poolCheck.keyPoolStrategy;
    }
    if (poolCheck.providerKind === 'ollama') {
      entry.providerKind = 'ollama';
    }
    // r16-4:额度查询密钥(可选)。没填就不写这个键 —— 缺该字段 = 未配置,存量条目零影响。
    const qkNew = cleanKey(quotaKey);
    if (qkNew === null) return res.status(400).json({ error: `额度查询密钥过长（上限 ${MAX_KEY_LEN} 字符）` });
    if (qkNew) entry.quotaKey = qkNew;
    // 自定义额度端点四键(可选)。未填 quotaURL → 四键都不写 = 未配置,走自动识别通道。
    try { await applyQuotaFields(entry, req.body); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    // AZ8: 可选的 per-provider 默认模型。只接受属于该 provider models[] 的 id;非法/不在
    // 列表内则不写(向后兼容:无此字段时切换/解析回退 models[0])。
    if (typeof defaultModel === 'string' && cleanModels.includes(defaultModel.trim())) {
      entry.defaultModel = defaultModel.trim();
    }
    // BB6: 可选 tierModels。每档只接受属于 models[] 的 id;非法/缺省不写(回退 chosen)。
    {
      const tm = sanitizeTierModels(req.body?.tierModels, cleanModels);
      if (tm) entry.tierModels = tm;
    }
    // 上下文窗口(token,可选):自动压缩窗口联动用(chat.js resolveAutoCompactWindow)。
    {
      const cwNum = Number(req.body?.contextWindow);
      if (Number.isFinite(cwNum) && cwNum >= 1000 && cwNum <= 10_000_000) entry.contextWindow = Math.floor(cwNum);
    }
    // R3: 每模型单价(可选,CNY/百万 token)。非法条目逐条丢弃,一条不剩则不写此键。
    {
      const mp = sanitizeModelPrices(req.body?.modelPrices);
      if (mp) entry.modelPrices = mp;
    }
    // r10-9: 每模型思考能力(可选)。只留 models 内的 id;全默认不写(向后兼容)。
    // r11-⑩:随后对未声明的模型套目录预填(source:'catalog';用户声明永不覆盖)。
    // r15-2:带上 provider 协议(type)—— 少数模型两种协议档位不同(见数据表 byProto)。
    {
      const mm = applyCatalogPrefill(cleanModels, sanitizeModelMeta(req.body?.modelMeta, cleanModels), type);
      if (mm) entry.modelMeta = mm;
    }
    // r78: 头像(可选)。非法/空不写这个键 = 未设置,渲染按名字回落。
    {
      const av = acceptAvatar(req.body?.avatar);
      if (av) entry.avatar = av;
    }
    // r126:文件损坏时先拒(409),不让"空列表 + 新项"走到落盘(writeCustomProviders 里还有一道同样的闸)。
    await assertWritable(CUSTOM_PROVIDERS_PATH);
    const list = await readCustomProviders();
    // 幂等查重(用户新机实报:添加成功但后续 switch 失败被误报"保存失败"→重试 N 次
    // = N 条重复条目)。同 type+name+baseURL 视为同一 provider,返回已存在的 id 而非
    // 再 push;想建同名同址不同 key 的场景走"编辑"更新 key 即可。
    const dup = list.find((p) => p.type === entry.type && p.name === entry.name && p.baseURL === entry.baseURL);
    if (dup) return res.json({ ok: true, id: dup.id, existed: true });
    list.push(entry);
    await writeCustomProviders(list);
    syncCustomPool(entry);
    notifyCustomProviderChanged(entry.id);
    res.json({ ok: true, id: entry.id });
  } catch (err) { sendRouteError(res, err); }
});

// PUT /api/custom-providers/:id { name, type, baseURL, apiKey?, models } — edit one.
// The id is preserved (keeps active-provider / provider-models links intact). The
// apiKey is optional: omit it (or send blank) to KEEP the stored key — the client
// never receives the key, so a blank field must not wipe it.
router.put('/custom-providers/:id', async (req, res) => {
  try {
    // r126:文件损坏时先拒(409)—— 放在 404 判定之前:损坏读成 [] 会把"文件坏了"误报成"not found"。
    await assertWritable(CUSTOM_PROVIDERS_PATH);
    const list = await readCustomProviders();
    const idx = list.findIndex((p) => p.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'not found' });
    const { name, type, baseURL, apiKey, quotaKey, models, defaultModel, tierModels, contextWindow, modelPrices } = req.body || {};
    if (!name || typeof name !== 'string') return res.status(400).json({ error: 'name 必填' });
    if (!isValidProviderType(type)) return res.status(400).json({ error: 'type 必须是 openai、anthropic 或 gemini' });
    let url; try { url = new URL(baseURL); } catch { return res.status(400).json({ error: 'baseURL 非法' }); }
    if (!/^https?:$/.test(url.protocol)) return res.status(400).json({ error: 'baseURL 必须是 http(s)' });
    const prev = list[idx];
    const finalType = type;
    const nextBaseURL = baseURL.trim().replace(/\/+$/, '');
    if (finalType === 'gemini' && (hasQueryOrHashInBaseURL(baseURL) || hasQueryOrHashInBaseURL(nextBaseURL))) {
      return res.status(400).json({ error: GEMINI_QUERY_HASH_ERR });
    }
    const poolCheck = validateProviderKeyPoolInput({
      rawApiKey: apiKey,
      rawApiKeys: req.body?.apiKeys,
      rawStrategy: req.body?.keyPoolStrategy,
      rawProviderKind: req.body?.providerKind,
      prev,
    });
    if (!poolCheck.ok) return res.status(poolCheck.status).json({ error: poolCheck.error });

    // r328: Origin 换源与协议降级守卫先于 SSRF/HTTPS 硬拒执行，确保用户先看到 409 明文风险警告；确认后仍必过 assertPublicBaseURL。
    const prevOrigin = normalizeEndpointOrigin(prev.baseURL);
    const nextOrigin = normalizeEndpointOrigin(nextBaseURL);
    const originChanged = Boolean(prevOrigin && nextOrigin && prevOrigin.origin !== nextOrigin.origin);
    if (originChanged && (poolCheck.keptPrimary || poolCheck.keptAnyBackup) && req.body?.confirmEndpointChange !== true) {
      const protocolDowngrade = prevOrigin.protocol === 'https:' && nextOrigin.protocol === 'http:';
      return res.status(409).json({
        error: protocolDowngrade
          ? '端点已从 HTTPS 降级为 HTTP（存在明文传输密钥风险），且仍保留旧密钥。请重新填写新密钥或确认变更后重试。'
          : '端点来源（协议/主机/端口）已变更，且仍保留旧密钥。请重新填写新密钥或确认变更后重试。',
        code: 'ENDPOINT_CHANGE_KEYS_CONFIRM',
        protocolDowngrade,
      });
    }

    // SSRF 守卫(同创建路径):编辑可把 baseURL 改指向内网或公网明文 http,而存储 apiKey 保留 → 必须挡。
    try { await assertPublicBaseURL(baseURL); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }

    // 上下文窗口(token,可选):自动压缩窗口联动用。传 null/'' 清除;传合法数字更新;不传保留。
    const cwNum = Number(contextWindow);
    if (contextWindow === null || contextWindow === '') delete prev.contextWindow;
    else if (Number.isFinite(cwNum) && cwNum >= 1000 && cwNum <= 10_000_000) prev.contextWindow = Math.floor(cwNum);
    // R3: 每模型单价。显式传入则整体覆盖(传 null/空对象/全非法 = 清空);不传则保留旧值。
    if (modelPrices !== undefined) {
      const mp = sanitizeModelPrices(modelPrices);
      if (mp) prev.modelPrices = mp; else delete prev.modelPrices;
    }
    const nextModels = Array.isArray(models)
      ? models.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim())
      : (prev.models || []);
    list[idx] = {
      ...prev,
      id: prev.id, // never change the id
      name: name.trim(),
      type,
      baseURL: nextBaseURL,
      apiKey: poolCheck.primaryKey,
      models: nextModels,
    };
    if (poolCheck.hasExplicitApiKeys) {
      if (poolCheck.apiKeys.length > 0) list[idx].apiKeys = poolCheck.apiKeys;
      else delete list[idx].apiKeys;
    }
    if (req.body?.keyPoolStrategy !== undefined) {
      if (poolCheck.keyPoolStrategy === 'round_robin') list[idx].keyPoolStrategy = 'round_robin';
      else delete list[idx].keyPoolStrategy;
    }
    if (req.body?.providerKind !== undefined) {
      if (poolCheck.providerKind === 'ollama') list[idx].providerKind = 'ollama';
      else delete list[idx].providerKind;
    }
    // r26-H4①:baseURL 变更 = 端点换源,旧 quotaKey 与新端点不再同源 —— 保留它会把
    // 额度查询密钥发去错配/攻击者端点(与 fetch-models「用存储 key 时 baseURL 强制取
    // 存储值」的同源闸同语义)。本次保存未显式给新 quotaKey 时一律清掉并打标,前端据
    // quotaKeyCleared 提示「端点已变更,额度查询密钥已清除,请重新确认」。
    const baseChanged = list[idx].baseURL !== prev.baseURL;
    let quotaKeyCleared = false;
    // r16-4:额度查询密钥。**不传 = 保留**(表单留空 = 不修改,客户端从不持有明文,
    // 与 apiKey 同语义);显式传空串 = 清除(表单的「清除」按钮,否则填错了删不掉)。
    if (quotaKey !== undefined) {
      const qk = cleanKey(quotaKey);
      if (qk === null) return res.status(400).json({ error: `额度查询密钥过长（上限 ${MAX_KEY_LEN} 字符）` });
      if (qk) list[idx].quotaKey = qk; else delete list[idx].quotaKey;
    } else if (baseChanged && list[idx].quotaKey) {
      delete list[idx].quotaKey;
      quotaKeyCleared = true;
    }
    // 自定义额度端点四键:undefined = 保留 / '' = 四键全删 / 非空 = 整体写入。
    try { await applyQuotaFields(list[idx], req.body); }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    // 同源闸②(与上面那道 baseURL 闸同一根因,只是**持久化**版本 —— 一次污染长期静默
    // 外发):新额度地址的 host 既不是旧额度地址的 host、也不是 baseURL 的 host 时,已存
    // quotaKey 与新地址不再同源,留着它等于把这个密钥存到"往后每次探测都会发去"的地址上。
    // 本次保存显式给了新 quotaKey 的 = 用户重新配对,不清(与上面那道闸同语义)。
    if (quotaKey === undefined && list[idx].quotaKey && list[idx].quotaURL
      && !sameHostURL(list[idx].quotaURL, prev.quotaURL)
      && !sameHostURL(list[idx].quotaURL, list[idx].baseURL)) {
      delete list[idx].quotaKey;
      quotaKeyCleared = true;
    }
    // AZ8: 默认模型。显式传入(且在 models[] 内)则更新;传 null/'' 则清除;不传则保留旧值。
    // 同时校验:旧 defaultModel 若已不在新 models[] 内,自动清除(避免指向被删模型)。
    if (defaultModel === null || defaultModel === '') {
      delete list[idx].defaultModel;
    } else if (typeof defaultModel === 'string' && nextModels.includes(defaultModel.trim())) {
      list[idx].defaultModel = defaultModel.trim();
    } else if (list[idx].defaultModel && !nextModels.includes(list[idx].defaultModel)) {
      delete list[idx].defaultModel;
    }
    // BB6: tierModels。显式传入则按 nextModels 校验覆盖(传 null/空对象 = 清除);不传则保留
    // 旧值,但清理其中已不在 nextModels 的档(避免切换写出指向被删模型的 id → 子代理 404)。
    if (tierModels !== undefined) {
      const tm = sanitizeTierModels(tierModels, nextModels);
      if (tm) list[idx].tierModels = tm; else delete list[idx].tierModels;
    } else if (list[idx].tierModels) {
      for (const tier of Object.keys(list[idx].tierModels)) {
        if (!nextModels.includes(list[idx].tierModels[tier])) delete list[idx].tierModels[tier];
      }
      if (!Object.keys(list[idx].tierModels).length) delete list[idx].tierModels;
    }
    // r10-9: modelMeta。显式传入则按 nextModels 校验覆盖(传 null/空 = 清除);不传保留旧值,
    // 但剔除已不在 nextModels 的模型条目(同 tierModels 的防悬空语义)。
    if (req.body?.modelMeta !== undefined) {
      const mm = sanitizeModelMeta(req.body.modelMeta, nextModels);
      if (mm) list[idx].modelMeta = mm; else delete list[idx].modelMeta;
    } else if (list[idx].modelMeta) {
      for (const mid of Object.keys(list[idx].modelMeta)) {
        if (!nextModels.includes(mid)) delete list[idx].modelMeta[mid];
      }
      if (!Object.keys(list[idx].modelMeta).length) delete list[idx].modelMeta;
    }
    // r78:头像。传 null/'' = 清除;传合法值 = 覆盖;**不传 = 保留**(上面 {...prev}
    // 已带过来)。换头像/清除时把旧的上传文件删掉,否则目录只涨不减。
    if (req.body?.avatar !== undefined) {
      const prevAvatar = prev.avatar;
      const av = acceptAvatar(req.body.avatar);
      if (av) list[idx].avatar = av; else delete list[idx].avatar;
      if (prevAvatar && prevAvatar !== list[idx].avatar) await deleteAvatarFile(prevAvatar);
    }
    // r11-⑩:编辑保存后对未声明模型套目录预填(source:'catalog');source:'user'/
    // 历史无 source 条目永不覆盖。两分支(显式传入/保留旧值)统一走同一预填口。
    {
      const merged = applyCatalogPrefill(nextModels, list[idx].modelMeta || null, type);
      if (merged) list[idx].modelMeta = merged; else delete list[idx].modelMeta;
    }
    await writeCustomProviders(list);
    syncCustomPool(list[idx]);
    notifyCustomProviderChanged(prev.id);
    // r328b + R4 盲审建议：修改涉及 Gemini 时失效旧/新地址认证缓存；若切换协议且为当前活跃 Provider，
    // 停用旧代理槽位并清理旧 marker，随后的 reapplyIfActive 会重跑切换至新目标代理、更新 settings.json 与 providerFp。
    if (prev.type === 'gemini' || type === 'gemini') {
      invalidateGeminiAuthCache(prev.baseURL);
      invalidateGeminiAuthCache(nextBaseURL);
    }
    if (prev.type !== type) {
      const oldPath = activePathForType(prev.type);
      try {
        const oldActive = JSON.parse(await readFile(oldPath, 'utf-8'));
        if (oldActive?.providerId === prev.id) {
          clearUpstreamForType(prev.type);
          await unlink(oldPath).catch(() => {});
        }
      } catch { /* no old marker — nothing to clear */ }
    }
    // If this provider is the active one, refresh its model snapshot so the
    // ModelSelector reflects the edit immediately (no re-switch needed).
    await syncActiveProviderSnapshot(
      activePathForType(type),
      prev.id, list[idx].models, list[idx].defaultModel,
    );
    // 快照只管 UI 显示;CLI 认的是 settings.json 的 env,得重跑 switch 才写。
    // 少了这一步,用户在编辑表单里改默认模型/档位映射保存后毫无反应(#13)。
    const reapplied = await reapplyIfActive(prev.id);
    res.json({ ok: true, id: prev.id, reapplied, ...(quotaKeyCleared ? { quotaKeyCleared: true } : {}) });
  } catch (err) { sendRouteError(res, err); }
});

// DELETE /api/custom-providers/:id — remove one.
// r145 F3:与切换同一队列 —— 正在进行的切换还没写 active 标记时删掉它的目标,"删的是不是在用的"会判错,
// 切换随后把 active 写成一个已删除的 provider。
router.delete('/custom-providers/:id', (req, res) => serializeProviderOp(async () => {
  try {
    // r126:同 PUT —— 损坏先拒 409,不误报 404。
    await assertWritable(CUSTOM_PROVIDERS_PATH);
    const list = await readCustomProviders();
    const next = list.filter((p) => p.id !== req.params.id);
    if (next.length === list.length) return res.status(404).json({ error: 'not found' });
    await writeCustomProviders(next);
    customKeyPools.delete(req.params.id);
    notifyCustomProviderChanged(req.params.id);
    // r328: 若删除的是当前活跃代理 Provider，同步清空内存 upstream 与对应 active marker，防止已删密钥驻留内存
    let hitActiveProxy = false;
    try {
      const oaActive = JSON.parse(await readFile(OPENAI_ACTIVE_PATH, 'utf-8'));
      if (oaActive?.providerId === req.params.id) {
        setOpenAIUpstream(null);
        await unlink(OPENAI_ACTIVE_PATH).catch(() => {});
        hitActiveProxy = true;
      }
    } catch {}
    try {
      const anActive = JSON.parse(await readFile(ANTHROPIC_ACTIVE_PATH, 'utf-8'));
      if (anActive?.providerId === req.params.id) {
        setAnthropicUpstream(null);
        await unlink(ANTHROPIC_ACTIVE_PATH).catch(() => {});
        hitActiveProxy = true;
      }
    } catch {}
    const deletedRec = list.find((p) => p.id === req.params.id);
    if (deletedRec?.type === 'gemini') invalidateGeminiAuthCache(deletedRec.baseURL);
    try {
      const gmActive = JSON.parse(await readFile(GEMINI_ACTIVE_PATH, 'utf-8'));
      if (gmActive?.providerId === req.params.id) {
        setGeminiUpstream(null);
        await unlink(GEMINI_ACTIVE_PATH).catch(() => {});
        hitActiveProxy = true;
      }
    } catch {}
    // r78:顺手清掉它的头像文件(上传形态才有文件)。删了 provider 还留着图 = 目录只涨不减。
    await deleteAvatarFile(deletedRec?.avatar);
    const wasActiveId = (await readActiveProviderId()) === req.params.id;
    if (wasActiveId) await unlink(ACTIVE_PROVIDER_PATH).catch(() => {});
    if (hitActiveProxy || wasActiveId) {
      try { cancelAllPredicts({ resetCircuit: true, clearCache: true }); } catch {}
    }
    res.json({ ok: true });
  } catch (err) { sendRouteError(res, err); }
}));

// B 方案: 按 provider id 解析其 models[](与 GET /providers 同口径),供
// PUT /provider-overrides/:id 校验 defaultModel/tierModels。覆盖三组:
// cc-switch claude(snapshot.env 的 _MODEL)/ openai(multi-select 优先,否则 parsed)
// / custom(custom-providers.json)。找不到返回 null。
async function resolveProviderModelsById(id) {
  const info = await resolveProviderInfoById(id);
  return info ? info.models : null;
}
// 同口径的完整形态(r151a 审核模型要用):{ models, official, tierModels(provider 自带的,只有自定义 provider 有) }。
// official 与切换路径同判据:cc-switch 官方行;claude 行的 snapshot 地址是官方端点;自定义 anthropic 的地址是官方端点。
async function resolveProviderInfoById(id) {
  const imported = await isCCSwitchImported();
  if (!imported) {
    const claudeRows = await ccSwitchQuery(
      "SELECT id, category, settings_config FROM providers WHERE app_type='claude'"
    );
    const c = claudeRows.find((r) => r.id === id);
    if (c) {
      if (c.category === 'official') return { models: [], official: true, tierModels: null };
      try {
        const env = JSON.parse(c.settings_config)?.env || {};
        const models = [...new Set(Object.entries(env)
          .filter(([k, v]) => /_MODEL$/.test(k) && typeof v === 'string' && v)
          .map(([, v]) => v))];
        return { models, official: isOfficialAnthropic(env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_URL || ''), tierModels: null };
      } catch { return { models: [], official: false, tierModels: null }; }
    }
    const oaRows = await ccSwitchQuery(
      "SELECT id, settings_config FROM providers WHERE app_type IN ('codex','opencode')"
    );
    const o = oaRows.find((r) => r.id === id);
    if (o) {
      const sel = await readProviderModels();
      if (sel[id]?.length) return { models: sel[id], official: false, tierModels: null };
      const p = parseOpenAIProvider(o.settings_config);
      return { models: p ? p.models : [], official: false, tierModels: null };
    }
  }
  const custom = (await readCustomProviders()).find((p) => p.id === id);
  if (custom) {
    const sel = await readProviderModels();
    const official = custom.type === 'anthropic' && isOfficialAnthropic(custom.baseURL);
    const tierModels = custom.tierModels && typeof custom.tierModels === 'object' ? custom.tierModels : null;
    if (custom.type === 'openai' && sel[id]?.length) return { models: sel[id], official, tierModels };
    return { models: custom.models || [], official, tierModels };
  }
  return null;
}

// provider 配置改完后,若它正是【当前激活】的那个,透明重跑一次 switch。
// 存在的理由:CLI 只认 settings.json 的 env(ANTHROPIC_MODEL / ANTHROPIC_DEFAULT_*_MODEL),
// 而这些 env 只在 switch 里生成 —— 光把新配置写进 custom-providers.json /
// provider-overrides.json 对 CLI 是不可见的,用户得手动再切一次 provider 才生效。
// 返回是否真的重写了 settings.json,前端据此提示"已生效"还是"切回该 provider 后生效"。
// 副作用(有意为之):settings.json mtime 变 → chat.js 的 chatCompatKey 变 → 下一条消息
// 不复用常驻 CLI 进程(冷启一次)。新模型必须生效,这个代价是必要的。
// 不传 model:让 switch 按 provider 自己的 defaultModel 重算(它已校验在 models[] 内,
// 拿不到就回落 models[0]),绝不会写出列表外的模型。
// 无递归风险:switch 从不写 custom-providers.json(全部 5 个写入点都是路由处理器)。
// 排队版:自己不在切换队列里的调用方用它(PUT /custom-providers/:id)。
async function reapplyIfActive(id) {
  // r145 F3:"是不是当前在用"的判断与重切同在切换队列里 —— 在队列外判断会读到旧的 active(正在进行的
  // 切换还没写标记),就把用户刚切走的 provider 又切回来。
  return serializeProviderOp(async () => {
    try { return (await rerunSwitchIfActive(id)).ok; } catch { return false; }
  });
}

// 不排队版:调用方必须【已在】切换队列里(审核模型、provider-overrides 的读改写都在队列里做),在队列里再排队会死锁。
// 返回 { active, ok }:active = 它是不是当前在用的 provider;ok = 重跑切换是否成功(settings.json 已写)。
// 直接调实现函数 handleProviderSwitch,不经路由层(那层也排队)。
async function rerunSwitchIfActive(id) {
  if ((await readActiveProviderId()) !== id) return { active: false, ok: false };
  // _status 初始 0(不是 200):handler 异步抛错、根本没碰过 res 时,下面的 catch 吞掉异常,
  // 初值 200 会把"什么都没发生"报成 reapplied:true —— 前端据此显示"已生效",而 settings.json
  // 里还是旧映射。json() 补默认 200 是照 express 语义(成功路径只调 res.json,不调 res.status)。
  const fakeRes = {
    _status: 0, _body: null,
    status(s) { this._status = s; return this; },
    json(b) { if (!this._status) this._status = 200; this._body = b; return this; },
  };
  // 不传 model:让 switch 按 provider 自己的 defaultModel 重算(已校验在 models[] 内),绝不写出列表外的模型。
  const fakeReq = { body: { id }, headers: { 'Content-Type': 'application/json' } };
  // 复用 /provider/switch 的实现:它已正确处理 anthropic / openai / custom 三类。
  await handleProviderSwitch(fakeReq, fakeRes).catch(() => {});
  return { active: true, ok: fakeRes._status >= 200 && fakeRes._status < 300 };
}

// GET /api/provider-overrides — 回显全部 override(无文件 = {})。
router.get('/provider-overrides', async (_req, res) => {
  res.json(await readProviderOverrides());
});

// PUT /api/provider-overrides/:id { defaultModel?, tierModels? } — 写该 provider 的
// override。defaultModel/tierModels 均按其 models[] 校验;两者皆空 = 删除该条目。
// 从不写 cc-switch.db。
// r151a 审查建议 2:整段读改写放进切换串行队列(与审核模型接口、切换 / 重切互斥,并发写不再互相覆盖);
// 队列里重切调不排队的 rerunSwitchIfActive(再排队会死锁)。
router.put('/provider-overrides/:id', (req, res) => serializeProviderOp(async () => {
  try {
    const id = req.params.id;
    const models = await resolveProviderModelsById(id);
    if (models == null) return res.status(404).json({ error: 'provider 不存在' });
    const { defaultModel, tierModels } = req.body || {};
    const entry = {};
    if (typeof defaultModel === 'string' && models.includes(defaultModel)) {
      entry.defaultModel = defaultModel;
    }
    const tm = sanitizeTierModels(tierModels, models);
    if (tm) entry.tierModels = tm;

    // r151a 审查建议 1:覆盖层损坏 / 读不出时不许按空表整份写回(同审核模型接口)。
    let map;
    try { map = await readProviderOverridesForWrite(); } catch {
      return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存失败，请重试' });
    }
    if (Object.keys(entry).length) map[id] = entry;
    else delete map[id]; // 空 = 清除,恢复无 override 的原始行为
    await writeProviderOverridesAtomic(map);   // r151a 复审建议 4:与审核模型接口同一个原子写(临时文件 + 改名)
    notifyCustomProviderChanged(id);
    // BG9:overrides 写入 .claude-gui/provider-overrides.json,但 CLI 只读 settings.json
    // 的 env(ANTHROPIC_DEFAULT_*_MODEL)。所以**用户在 GUI 改完档位映射,仍要去重新点
    // 一次 provider 切换才生效**——很反直觉(用户问"是不是要重启 GUI")。这里若该 provider
    // 正是当前激活的,自动透明重跑一次 switch 把新的 tierModels 注入 settings.json,
    // 让映射立刻生效。若不是激活的就只持久化,等下次切到它再生效。reapplied 字段告诉
    // 前端是否已重写 settings,以提示"立刻生效"或"切回该 provider 后生效"。
    // 清空 override 同样要 reapply:否则旧档位映射还留在 settings.json 里(原来带
    // `Object.keys(entry).length` 条件,清空时静默不生效)。
    let reapplied = false;
    try { reapplied = (await rerunSwitchIfActive(id)).ok; } catch { /* 同 reapplyIfActive:重切失败按"没生效"回 */ }
    res.json({ ok: true, id, override: map[id] || null, reapplied });
  } catch (err) { res.status(500).json({ error: err.message }); }
}));

// ── r151a 功能 Y:审核模型 = 当前 provider 的 sonnet 档(INTERFACE Y.3.1)─────────────
// 切换时实际生效的档位映射:覆盖层的(口径见 overrideTierModels),否则 provider 自带的。
function effectiveTierModels(ovEntry, info) {
  const ovTm = ovEntry && typeof ovEntry === 'object' ? ovEntry.tierModels : undefined;
  const o = overrideTierModels(ovTm, info.models);
  if (o !== undefined) return o;
  return info.tierModels;
}

// GET /api/auto-audit/status 的应答。只读:任何读取失败都按"认不出当前 provider"降级,不抛。
// official 与服务端门控同判据(settings.json 的 env.ANTHROPIC_BASE_URL 过 isOfficialAnthropic,读不出 = 官方);
// providerId = active-provider.json 记的那个,要求它还存在、且官方 / 第三方与 settings.json 一致,否则 null。
export async function computeAutoAuditStatus() {
  const enabled = readThirdPartyAutoSync();
  let official = true;
  let settingsSonnet = null;
  let providerId = null;
  let models = [];
  let sonnetTierSet = false;
  try {
    let settings = {};
    let readable = true;
    try { settings = parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8')); } catch (e) { readable = e?.code === 'ENOENT'; settings = {}; }
    const env = settings && typeof settings === 'object' && settings.env && typeof settings.env === 'object' ? settings.env : {};
    official = isOfficialAnthropic(env.ANTHROPIC_BASE_URL || '');
    settingsSonnet = typeof env.ANTHROPIC_DEFAULT_SONNET_MODEL === 'string' ? env.ANTHROPIC_DEFAULT_SONNET_MODEL : null;
    const activeId = readable && settings && typeof settings === 'object' && !Array.isArray(settings) ? await readActiveProviderId() : null;
    if (activeId === BUILTIN_OFFICIAL_ID) {
      if (official) providerId = activeId;
    } else if (activeId) {
      const info = await resolveProviderInfoById(activeId);
      if (info && info.official === official) {
        providerId = activeId;
        if (!official) {
          models = Array.isArray(info.models) ? info.models : [];
          const eff = effectiveTierModels((await readProviderOverrides())[activeId], { ...info, models });
          sonnetTierSet = !!(eff && typeof eff.sonnet === 'string' && eff.sonnet);
        }
      }
    }
  } catch {
    providerId = null; models = []; sonnetTierSet = false;
  }
  return buildAutoAuditStatus({ official, enabled, providerId, models, settingsSonnet, sonnetTierSet });
}

async function broadcastAutoAuditStatus() {
  try { broadcast({ type: 'auto-audit', status: await computeAutoAuditStatus() }); } catch { /* 广播失败不影响主流程 */ }
}

router.get('/auto-audit/status', async (_req, res) => {
  res.json(await computeAutoAuditStatus());
});

// 覆盖层原子写(临时文件 + 改名):失败时原文件不变、进程中途被杀也不留半截文件。两个写路由共用(审核模型、provider-overrides)。
async function writeProviderOverridesAtomic(map) {
  await mkdir(join(homedir(), '.claude-gui'), { recursive: true });
  const tmp = `${PROVIDER_OVERRIDES_PATH}.tmp.${process.pid}.${Date.now()}`;
  try {
    await writeFile(tmp, JSON.stringify(map, null, 2));
    await rename(tmp, PROVIDER_OVERRIDES_PATH);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

// PUT /api/auto-audit/model { providerId, model } —— 只改该 provider 的 sonnet 档,其它档与默认模型覆盖不变。
// 整段(校验 → 读改写覆盖层 → 重切)在切换队列里跑:与切换 / 重切互斥,读改写不会被交错覆盖。
const auditModelError = (res, status, code, error) => res.status(status).json({ ok: false, code, error });
router.put('/auto-audit/model', (req, res) => serializeProviderOp(async () => {
  try {
    const body = req.body;
    const isObj = !!body && typeof body === 'object' && !Array.isArray(body);
    if (!isObj || typeof body.providerId !== 'string' || !body.providerId || typeof body.model !== 'string') {
      return auditModelError(res, 400, 'INVALID_INPUT', 'providerId 与 model 必须是字符串');
    }
    const { providerId } = body;
    const info = providerId === BUILTIN_OFFICIAL_ID
      ? { models: [], official: true, tierModels: null }
      : await resolveProviderInfoById(providerId);
    if (!info) return auditModelError(res, 404, 'PROVIDER_NOT_FOUND', 'provider 不存在');
    if (info.official) return auditModelError(res, 400, 'OFFICIAL_PROVIDER', '官方端点不使用此设置');
    const models = Array.isArray(info.models) ? info.models.filter((m) => typeof m === 'string' && m) : [];
    if (!models.length) return auditModelError(res, 409, 'PROVIDER_MODELS_UNAVAILABLE', '取不到该 provider 的模型列表');
    const model = normalizeAuditModelName(body.model);
    if (model && !models.includes(model)) return auditModelError(res, 400, 'MODEL_NOT_IN_PROVIDER', '该模型不在此 provider 的模型列表里');
    if (model && isUnusableAuditor(model)) return auditModelError(res, 400, 'MODEL_UNUSABLE_AS_AUDITOR', '该型号不能用作审核模型（CLI 限制）');

    // 审查建议 1:覆盖层损坏 / 读不出时不许按空表整份写回(会丢掉其它 provider 的覆盖设置)。assertWritable 同时留
    // .corrupt-<时间戳> 备份;命中回约定里的 500 STORAGE_WRITE_FAILED,已有数据不变。
    let map;
    try { map = await readProviderOverridesForWrite(); } catch {
      return auditModelError(res, 500, 'STORAGE_WRITE_FAILED', '保存失败，请重试');
    }
    const prev = map[providerId];
    const eff = effectiveTierModels(prev, { ...info, models });
    const entry = auditModelOverrideEntry(prev, eff, hasAnyTier(info.tierModels), model);
    if (Object.keys(entry).length) map[providerId] = entry;
    else delete map[providerId];
    try { await writeProviderOverridesAtomic(map); } catch {
      return auditModelError(res, 500, 'STORAGE_WRITE_FAILED', '保存失败，请重试');
    }
    // r376 (R2-重要2): tierModels.sonnet 落盘变更同步推进 providerRevision 并吊销已绑定该服务商的旧隔离路由与槽位
    notifyCustomProviderChanged(providerId);
    const r = await rerunSwitchIfActive(providerId);
    const status = await computeAutoAuditStatus();
    broadcast({ type: 'auto-audit', status });
    return res.json({
      ok: true, providerId, auditModel: model || null,
      reapplied: r.active && r.ok, warning: r.active && !r.ok ? 'APPLY_FAILED' : null,
    });
  } catch {
    if (!res.headersSent) auditModelError(res, 500, 'STORAGE_WRITE_FAILED', '保存失败，请重试');
  }
}));

// Live-fetch a provider's model catalogue via GET {baseURL}/v1/models. Tries the
// Anthropic header style first (x-api-key) then OpenAI (Bearer) — some relays
// accept only one. Returns deduped model ids. Single-user local tool, so an
// arbitrary baseURL is the user's own choice (no SSRF guard).
// 对单个 models URL 发请求,按协议轮询 header。
// R28:anthropic 专用头(x-api-key / anthropic-version)只发给 **Claude 协议**的上游。
// 旧实现无条件先发一组 anthropic 头,再把 Bearer 兜底 —— 对 openai 形态的第三方 provider
// 等于每次拉目录都注入一次 Claude 专用参数(实测协议桩能收到 anthropic-version);
// 而这类 provider 可能对未知头直接报错,也违背"非官方分支不注入 Claude 专用参数"。
// 返回 { ids } (200,可能空数组) 或 { status, body }(非 200);超时抛错。
async function tryFetchModels(url, apiKey, { protocol = 'anthropic', fetchImpl } = {}) {
  // Always send a real User-Agent + Accept: Node fetch's default UA is "node",
  // which some relays behind a WAF (e.g. Cloudflare) answer with a 403 challenge.
  const common = { 'User-Agent': 'claude-gui', Accept: 'application/json' };
  const anthropicSet = { ...common, 'x-api-key': apiKey || '', 'anthropic-version': '2023-06-01' };
  const openaiSet = { ...common, Authorization: `Bearer ${apiKey || ''}` };
  // 协议说了算:openai 只发 Bearer(不注 anthropic 头);anthropic 先发自己的头再兜底 Bearer
  // (很多中转只实现一种鉴权,兜底保住旧行为)。
  const headerSets = protocol === 'openai' ? [openaiSet] : [anthropicSet, openaiSet];
  let lastStatus = 0, lastBody = '', lastErr = '';
  for (const headers of headerSets) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    // r181:不让底层自动跟随重定向(跨主机会把 x-api-key 带走、跳过内网守卫);同源最多跟 1 跳。
    // r257(R181-1):同源第二跳前经 beforeHop 重跑内网守卫,防 DNS 重绑定。
    let got;
    try {
      got = await fetchFollowSameOriginOnce(
        url,
        { headers, signal: ctrl.signal },
        { ...(fetchImpl ? { fetchImpl } : {}), beforeHop: (u) => assertPublicBaseURL(u) },
      );
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError') throw new Error('拉取超时(10s)');
      if (e?.status === 400) throw e;
      // r17-5:原先这里直接 continue,把网络异常整条吃掉 —— 外层 status 保持 0,
      // 用户只看到「返回 错误」四个字,连"域名解析不了"还是"连接被拒"都分不出来。
      // undici 把真实成因放在 e.cause(如 getaddrinfo ENOTFOUND / ECONNREFUSED),
      // e.message 只有笼统的 "fetch failed",所以两个都要取。
      const cause = e?.cause?.code || e?.cause?.message || '';
      lastErr = [e?.message, cause].filter(Boolean).join(' — ').slice(0, 200);
      continue;
    }
    clearTimeout(timer);
    // 跳转被拒:结束本候选,不换头重试(换头只会再得到同样的 3xx,白多一次带 Key 的请求)。
    if (got.refused) return { status: got.refused.status, body: '', err: '', redirect: got.refused };
    const r = got.response;
    if (r.ok) {
      const data = await r.json().catch(() => null);
      const arr = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
      // 顺带抓每个模型的上下文窗口(kimi coding 端点/OpenRouter 等返回 context_length;
      // DeepSeek/通义/智谱等不返回=空,由 chat.js 的模型名规则表兜底)。自动压缩联动用。
      const ids = []; const windows = {};
      for (const m of arr) {
        const id = typeof m === 'string' ? m : m?.id;
        if (!id || ids.includes(id)) continue;
        ids.push(id);
        const w = Number(m?.context_length ?? m?.context_window ?? m?.max_context_tokens ?? m?.max_input_tokens);
        if (Number.isFinite(w) && w >= 1000) windows[id] = Math.floor(w);
      }
      return { ids, windows: Object.keys(windows).length ? windows : null };
    }
    lastStatus = r.status;
    lastBody = (await r.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 160);
  }
  return { status: lastStatus, body: lastBody, err: lastErr };
}

// SSRF 守卫:provider baseURL 用户可填任意 URL,server 会带【存储的 apiKey】主动
// fetch 并把上游响应反射回来 → 攻击者把 baseURL 指向内网/云元数据(169.254.169.254)
// 探测,或指向自己的服务器把用户 provider 密钥骗出。解析主机名后拒绝环回/私网/链路本地。
// export:mcp.js 的 ping 对 MCP server URL 也用同一口径。
// r22-⑤:allowLoopback 默认 true —— 现有调用点(provider 切换/拉模型/额度查询/MCP ping)
// 校验的都是【用户自己填的】地址,接本机中转是刻意支持的场景,默认行为一个字不改。
// 只有"第三方回什么就是什么"的值(如上游返回的图片链接)才传 false。
// r26-J15:公网强制 https —— http 会把 apiKey/quotaKey 明文发出,仅回环豁免(本机中转
// 是合法场景)。回环判定:字面回环(127.x/::1/localhost)直接豁免;其余先看 DNS,
// 解析得出且【全部】回环才豁免;解析失败无法证明回环 → http 一律拒(fail-closed,
// 明文密钥不能赌;r17-3 的"解析失败放行"只对 https 成立)。
// ⚠️ 残余风险(本轮刻意不闭合,见 PLAN-r26 J15):DNS 答单在【本守卫解析】与【fetch 实际
// 连接】之间可被重答(DNS rebinding TOCTOU)—— 守卫时解析到公网 IP、连接时换成内网 IP
// 的窗口仍在。彻底闭合需自定义 lookup 把解析结果钉进连接 agent,成本高;单用户本机工具
// 的攻击面里,能控制用户 DNS 答单的攻击者已有更大得手面,故记为后续 backlog:连接钉 IP。
export async function assertPublicBaseURL(baseURL, { allowLoopback = true } = {}) {
  let url;
  try { url = new URL(baseURL); }
  catch { const e = new Error('baseURL 非法'); e.status = 400; throw e; }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // 环回放行:本机中转(one-api / new-api / claude 自带的回环代理)是合法场景,
  // server 打环回只到达用户自己机器,不构成内网探测面;且编辑态强制 baseURL 与存储
  // key 同源,环回也骗不出已存密钥。私网/链路本地(真 SSRF 目标)仍拒绝。
  const isLoopback = (ip) => /^127\./.test(ip) || ip === '::1' || /^::ffff:127\./i.test(ip);
  const { lookup } = await import('dns/promises');
  // r26-J15:http 分支先行 —— 证明不了回环就拒,不落到下面 https 的"解析失败放行"。
  if (url.protocol === 'http:') {
    if (allowLoopback && (isLoopback(host) || host === 'localhost')) return;
    let addrs = null;
    try { addrs = await lookup(host, { all: true }); } catch { addrs = null; }
    if (allowLoopback && addrs?.length && addrs.every((a) => isLoopback(a.address))) return;
    const e = new Error('公网 baseURL 必须使用 https（http 仅允许本机回环地址，防明文密钥外泄）');
    e.status = 400; throw e;
  }
  if (url.protocol !== 'https:') {
    const e = new Error('baseURL 必须是 http(s)'); e.status = 400; throw e;
  }
  let addrs;
  try { addrs = await lookup(host, { all: true }); }
  catch {
    // r17-3:解析失败【放行】,不再 400。用户实测:换一台没装 TUN 代理的 Mac,切换
    // kimi/deepseek/xiaomi 全部报「无法解析 baseURL 主机名」—— 而切换 provider 是纯
    // 本地操作(只写 settings.json),不该卡在一次 DNS 上。
    //
    // 安全性:解析不了的主机名,后续请求必然也发不出去 → 构不成 SSRF 面;真正的攻击
    // 会用【能解析且指向内网】的域名,那条路径下面照样拦。所以"解析失败就拒绝"既没
    // 挡住攻击、又把没网/DNS 慢的正常用户挡在门外。(仅 https;http 上面已 fail-closed。)
    return;
  }
  if (allowLoopback && addrs.length && addrs.every((a) => isLoopback(a.address))) return;
  // ⚠️ 198.18.0.0/15 刻意【不】算私网:它是 RFC2544 基准测试网段,而 Clash TUN 增强模式
  // 拿它做 fake-IP,本机所有走代理的域名都解析成 198.18.x.x。把它算私网会让装了 TUN
  // 代理的用户连 provider 都切不了。真实内网不会用这个段。
  const isPrivate = (ip) => {
    if (/^127\.|^0\.|^10\.|^169\.254\.|^192\.168\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::' || l.startsWith('fe80:') || l.startsWith('fc') || l.startsWith('fd')) return true;
    if (l.startsWith('::ffff:')) return isPrivate(l.slice(7)); // IPv4-mapped
    return false;
  };
  if (addrs.some((a) => isPrivate(a.address))) {
    const e = new Error('baseURL 指向内网/环回地址,已拒绝(SSRF 防护)'); e.status = 400; throw e;
  }
}

// INTERFACE-quota-endpoint §B.3:自定义额度接口的 SSRF 守卫 = **同一道 assertPublicBaseURL**
// (环回放行 / 私网拒 / https 解析失败放行、http 公网拒 —— 口径一个字不改),只把它那两条
// 通用文案换成额度接口专用文案(用户看到的得是"额度查询接口",不是"baseURL")。
// 薄包装而非改函数本身:assertPublicBaseURL 有 6 处既有调用点。
export async function assertQuotaPublicURL(quotaURL, opts) {
  try {
    await assertPublicBaseURL(quotaURL, opts);
  } catch (e) {
    const msg = String(e?.message || '');
    const https = msg.includes('必须使用 https');
    const blocked = msg.includes('指向内网');
    const err = new Error(
      https ? '额度查询接口：公网地址必须使用 https（http 仅允许本机回环地址，防明文密钥外泄）'
        : blocked ? '额度查询接口指向内网/环回地址，已拒绝（SSRF 防护）'
          : '额度查询接口必须是 http(s) 地址',
    );
    err.status = e?.status || 400;
    err.kind = https ? 'https' : blocked ? 'blocked' : 'shape'; // 调用方可按档换文案(如 quota-test)
    throw err;
  }
}

// export 仅为复用:生图 provider(routes/image.js)的 openai/chat 协议与文本 provider
// 的 baseURL 语义相同,拉模型走同一条探测链路。
// 边界(r181):重定向处理统一在 server/utils/probe-fetch.js(同源最多跟 1 跳、跨源拒绝)。
// probeUpstreamModels / tryFetchModels 共 3 处调用:文本拉模型(custom-providers/fetch-models)、
// 按已保存条目或当前 Provider 拉模型(provider/fetch-models)、生图拉模型(image-providers/fetch-models);
// 测试连接(testProviderConnection)另有 1 处。改候选地址、请求头轮询、超时、窗口大小解析之前,
// 要把这几个入口的验收全部回归。
function collectProviderSecrets(providerRec, extraKey) {
  const out = [];
  if (typeof extraKey === 'string' && extraKey) out.push(extraKey);
  if (providerRec) {
    try {
      for (const s of getOrCreateCustomPool(providerRec).getAllSecrets()) {
        if (s) out.push(s);
      }
    } catch {}
  }
  return [...new Set(out)];
}

async function probeGeminiUpstreamModels(baseURL, apiKey, { fetchImpl, secrets } = {}) {
  const allSecrets = [...new Set([...(Array.isArray(secrets) ? secrets : []), ...(typeof apiKey === 'string' && apiKey ? [apiKey] : [])])];
  if (hasQueryOrHashInBaseURL(baseURL)) {
    const e = new Error(GEMINI_QUERY_HASH_ERR); e.status = 400; throw e;
  }
  await assertPublicBaseURL(baseURL);
  const normBase = normalizeGeminiBaseURL(baseURL);
  const deadlineAt = Date.now() + GEMINI_MODELS_TOTAL_TIMEOUT_MS;
  const ids = [];
  const windows = {};
  const seenTokens = new Set();
  let pageToken = '';

  for (let page = 0; page < GEMINI_MODELS_MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ pageSize: '1000' });
    if (pageToken) params.set('pageToken', pageToken);
    const url = `${normBase}/models?${params.toString()}`;
    const remMs = deadlineAt - Date.now();
    if (remMs <= 50) throw new Error('拉取模型超时(15s)');
    const res = await fetchGeminiWithAuthFallback({
      url,
      method: 'GET',
      headers: buildGeminiRequestHeaders({ stream: false, authMode: 'x-goog-api-key', apiKey }),
      baseURL,
      apiKey: apiKey || '',
      timeoutMs: Math.min(10000, remMs),
      deadlineAt,
      followSameOrigin: true,
      ...(fetchImpl ? { fetchImpl } : {}),
      beforeHop: (u) => assertPublicBaseURL(u),
    });
    if (res.networkError) {
      if (res.networkError?.name === 'AbortError' || res.networkError?.name === 'TimeoutError' || typeof res.networkError?.upstreamHeadersTimeoutMs === 'number') {
        throw new Error('拉取模型超时(15s)');
      }
      if (res.networkError?.status === 400) throw res.networkError;
      throw new Error(finalizeMessage(`连不上 ${url}:${res.networkError?.message || ''}`, allSecrets));
    }
    if (res.fallbackNetworkError) {
      if (res.fallbackNetworkError?.name === 'AbortError' || res.fallbackNetworkError?.name === 'TimeoutError' || typeof res.fallbackNetworkError?.upstreamHeadersTimeoutMs === 'number') {
        throw new Error('拉取模型超时(15s)');
      }
      const f = res.primaryFailure;
      throw new Error(finalizeMessage(`上游 ${url} 返回 ${f.status}:${f.errText}`, allSecrets));
    }
    if (res.refused) {
      throw Object.assign(new Error(redirectRefusedMessage(res.refused)), { type: 'redirect' });
    }
    if (!res.response || !res.response.ok) {
      const f = res.failure || res.primaryFailure;
      const bodyRaw = String(f?.errText || '');
      if (f?.status === 401 || f?.status === 403) {
        throw new Error(finalizeMessage(`上游 ${url} 返回 ${f.status}(鉴权失败):请检查 API Key${bodyRaw ? `。${bodyRaw}` : ''}`, allSecrets));
      }
      const suffix = f?.status === 404 && isOpenAIEndingBaseURL(baseURL) ? `\n${GEMINI_OPENAI_SUFFIX_HINT}` : '';
      throw new Error(finalizeMessage(`拉取 Gemini 原生模型列表失败（${url} 返回 ${f?.status || '错误'}）${bodyRaw ? `：${bodyRaw}` : ''}${suffix}`, allSecrets));
    }
    const cap = await readCapped(res.response.body, GEMINI_MODELS_PAGE_MAX_BYTES);
    if (cap.overflow) throw new Error('Gemini /models 单页响应超过 2 MiB 上限');
    const data = JSON.parse(cap.buf.toString('utf8'));
    const arr = Array.isArray(data?.models) ? data.models : [];
    for (const m of arr) {
      if (!m || typeof m !== 'object') continue;
      if (Array.isArray(m.supportedGenerationMethods) && !m.supportedGenerationMethods.includes('generateContent')) {
        continue;
      }
      const rawName = typeof m.name === 'string' ? m.name.trim() : '';
      const id = rawName.replace(/^models\//, '');
      if (!id || ids.includes(id)) continue;
      ids.push(id);
      const w = Number(m.inputTokenLimit);
      if (Number.isFinite(w) && w >= 1000) windows[id] = Math.floor(w);
    }
    const nextTok = typeof data?.nextPageToken === 'string' ? data.nextPageToken.trim() : '';
    if (!nextTok || seenTokens.has(nextTok)) break;
    seenTokens.add(nextTok);
    pageToken = nextTok;
  }
  return { ids, windows: Object.keys(windows).length ? windows : null };
}

export async function probeUpstreamModels(baseURL, apiKey, { protocol = 'anthropic', fetchImpl, secrets } = {}) {
  if (protocol === 'gemini') {
    return probeGeminiUpstreamModels(baseURL, apiKey, { fetchImpl, secrets });
  }
  // SSRF 守卫放在这里 = 所有调用点(fetch-models 请求值 / provider/fetch-models 存储
  // baseURL / active provider settings.json baseURL)一次全覆盖,不漏 sibling caller。
  await assertPublicBaseURL(baseURL);
  const b = baseURL.trim().replace(/\/+$/, '');
  // 候选 URL,按命中率排序。多数 provider 走第一个就够;anthropic 中转(只 forward
  // /v1/messages、不实现 /v1/models)回退到「同源 OpenAI 端点」拉(BR-3 调研:DeepSeek
  // 的 https://api.deepseek.com/v1/models 是标准的;anthropic 端点 .../anthropic 没有
  // models 接口)。OpenRouter 的 models 在 /api/v1/models(免 key)。
  const candidates = [];
  candidates.push(/\/v\d+$/.test(b) ? `${b}/models` : `${b}/v1/models`);
  const anthropicRelay = b.match(/^(https?:\/\/.+?)\/anthropic$/);
  if (anthropicRelay) candidates.push(`${anthropicRelay[1]}/v1/models`);
  try {
    if (/(^|\.)openrouter\.ai$/i.test(new URL(b).host)) candidates.push('https://openrouter.ai/api/v1/models');
  } catch {}

  let lastStatus = 0, lastBody = '', lastUrl = '', lastErr = '', redirected = null;
  for (const url of [...new Set(candidates)]) {
    const res = await tryFetchModels(url, apiKey, { protocol, ...(fetchImpl ? { fetchImpl } : {}) }); // 超时与守卫 400 直接向上抛
    if (res.ids) return res;                       // {ids, windows} 200(空数组也算成功,由前端提示手填)
    lastStatus = res.status; lastBody = res.body; lastUrl = url; lastErr = res.err || lastErr;
    if (res.redirect) redirected = res.redirect;   // r181:有候选的跳转被拒(requestUrl 就是该候选地址)
  }
  // 区分鉴权失败 vs 没有 models 接口,后者明确引导手填(anthropic 中转常见)。
  if (lastStatus === 401 || lastStatus === 403) {
    throw new Error(`上游 ${lastUrl} 返回 ${lastStatus}(鉴权失败):请检查 API Key${lastBody ? `。${lastBody}` : ''}`);
  }
  // r181:候选的跳转被拒不能被说成「未提供模型列表接口」。结构化标记 type:'redirect' —— 生图路由凭它
  // 归类,文本路由凭它给前端 code;按条目拉模型的路由只读 message。不带 .status(保持现有的状态码分流)。
  if (redirected) {
    throw Object.assign(new Error(redirectRefusedMessage(redirected)), { type: 'redirect' });
  }
  // r17-5:网络层就没通(status 0)时,别说成"该 provider 未提供模型列表接口" —— 那是
  // 误导:根本没到达对方。把真实成因(DNS/连接/TLS)原样给出来。
  if (!lastStatus) {
    throw new Error(
      `连不上 ${lastUrl}${lastErr ? `:${lastErr}` : ''}。`
      + `\n这是网络层失败(请求没能到达对方),常见原因:本机 DNS 解析不了该域名、需要代理才能访问、`
      + `或防火墙拦截。可先在终端验证:curl -sS -o /dev/null -w '%{http_code}' ${lastUrl}`,
    );
  }
  throw new Error(
    `该 provider 未提供模型列表接口(${lastUrl} 返回 ${lastStatus})。`
    + `很多 Anthropic 协议中转只支持 /v1/messages、没有模型列表,这是正常的 —— 请在「模型」框手动填模型名`
    + `(如 opus/sonnet/haiku、deepseek-v4-pro、glm-5.2 等)再保存。${lastBody ? `\n上游:${lastBody}` : ''}`,
  );
}

// r10-9:当前激活 provider 的每模型思考能力声明(GET /api/model 附带,前端强度选择器
// 按当前模型自适应)。非 custom provider(官方/导入未激活)返回 null = 全档可用(现状)。
export async function activeProviderModelMeta() {
  try {
    const id = await readActiveProviderId();
    if (!id) return null;
    const p = (await readCustomProviders()).find((x) => x.id === id);
    if (!p) return null;
    // r15:读侧兜底预填。预填原先只跑在 POST/PUT 两处,存量 provider(写盘早于预填功能
    // 上线、之后没再编辑过)的 modelMeta 恒空 → 前端 effortCapsFor 一律判"全档可用",
    // 整套自适应对老用户零生效。这里只改返回值、绝不写回 custom-providers.json
    // (用户数据只读);用户手动声明由 applyCatalogPrefill 内部保证永不被覆盖。
    return applyCatalogPrefill(p.models, p.modelMeta || null, p.type);
  } catch { return null; }
}

// r10-10:切官方响应的登录态预检注入(纯函数,export 仅为可单测)。token 空 → 附
// warning:'oauth-missing'(不阻断切换);非空 → 原样返回,绝不把 token 值放进响应。
export function withOauthWarning(payload, token) {
  return token ? payload : { ...payload, warning: 'oauth-missing' };
}

// r10-10:GET /api/official-auth-status — 订阅登录态查询(读 token 只判空,不回传值)。
router.get('/official-auth-status', async (_req, res) => {
  const tok = await readClaudeOAuthToken().catch(() => '');
  res.json({ loggedIn: !!tok });
});

// Read the local Claude Code subscription OAuth token. macOS stores it in the
// login keychain; some setups use ~/.claude/.credentials.json. Returns the
// accessToken or '' (non-macOS, logged out, or unreadable) so callers can fall
// back to the tier aliases.
export async function readClaudeOAuthToken() {
  try {
    const { stdout } = await execFileP('security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 5000 });
    const tok = JSON.parse(stdout).claudeAiOauth?.accessToken;
    if (tok) return tok;
  } catch { /* not macOS / not logged in — fall through */ }
  try {
    const raw = await readFile(join(homedir(), '.claude', '.credentials.json'), 'utf-8');
    return JSON.parse(raw).claudeAiOauth?.accessToken || '';
  } catch { return ''; }
}

// POST /api/custom-providers/fetch-models { type, baseURL, apiKey, id? } — used by the
// add-provider form (client supplies the key being entered).
// 带 id(编辑态)且条目存在时,取值规则见 server/utils/fetch-target.js(r179 / r181)。
//  - 借已保存的 Key(请求里 Key 不是非空字符串;编辑表单的 key 框留空 =「不修改」):地址用已保存的值,
//    发出去的地址恒为已保存原值;协议请求优先、没带才用已保存的(r181);请求里带了地址且与已保存的不同(去首尾空白、
//    去结尾斜杠后比较)→ 400 + STORED_KEY_URL_MISMATCH,不发上游请求 —— 否则 {id, baseURL:攻击者
//    地址} 会让 server 把该 provider 的真实密钥发去攻击者端点。
//  - 自带 Key:地址、协议先用请求里的,没带才用已保存的。
//  - 不带 id / 条目不存在:按新建态,用请求里的值(现状)。
// 窗口数据只在实际探测的就是已保存地址时才写进已保存条目;报错正文返回前把 Key 打码。
router.post('/custom-providers/fetch-models', async (req, res) => {
  let secretsForRedact = [];
  try {
    const body = req.body || {};
    const s = body.id ? (await readCustomProviders()).find((p) => p.id === body.id) || null : null;
    const t = resolveFetchTarget(
      s && { baseURL: s.baseURL, apiKey: s.apiKey, protocol: s.type },
      { baseURL: body.baseURL, apiKey: body.apiKey, protocol: body.type },
      stripBaseURL, // 与 PUT/POST 保存时同口径(trim + 去末尾斜杠)
    );
    if (t.reject) return res.status(400).json({ error: KEY_URL_MISMATCH_MSG, code: 'STORED_KEY_URL_MISMATCH' });
    const { baseURL, apiKey } = t;
    const type = t.protocol; // 变量名必须叫 type(check-model-capabilities t5 按源码钉 catalogPrefillEntry(mid, type))
    // r181/r328b:校验最终用的协议,不认识的不发请求。
    if (!isValidProviderType(type)) return res.status(400).json({ error: 'type 必须是 openai、anthropic 或 gemini' });
    if (type === 'gemini' && hasQueryOrHashInBaseURL(baseURL)) return res.status(400).json({ error: GEMINI_QUERY_HASH_ERR });
    secretsForRedact = collectProviderSecrets(s, apiKey);
    let base; try { base = new URL(baseURL); } catch { return res.status(400).json({ error: 'baseURL 非法' }); }
    if (!/^https?:$/.test(base.protocol)) return res.status(400).json({ error: 'baseURL 必须是 http(s)' });
    // SSRF 守卫已在 probeUpstreamModels 内(覆盖全部调用点),此处不再重复。
    const probed = await probeUpstreamModels(baseURL, apiKey, { protocol: type, secrets: secretsForRedact });
    // 实抓到窗口、是已存 provider、且探测的就是已保存地址 → 持久化 modelWindows(自动压缩联动的
    // 最权威数据源)。打的是表单里还没保存的新地址时不写(用户可能取消编辑)。
    if (s && t.sameAsStored && probed.windows) persistModelWindows(s.id, probed.windows);
    // r11-⑩:附目录预填(表单拉到列表即见预填,保存路径再兜一遍;用户声明由前端合并时优先)。
    const catalogMeta = {};
    for (const mid of probed.ids || []) {
      const pre = catalogPrefillEntry(mid, type);
      if (pre) catalogMeta[mid] = pre;
    }
    res.json({ models: probed.ids, windows: probed.windows || undefined, catalogMeta: Object.keys(catalogMeta).length ? catalogMeta : undefined });
  } catch (err) {
    // r179/r328b: 统一先经 4 阶段全池脱敏再截断，绝不泄漏主备/停用密钥。
    res.status(err.status || 502).json({
      error: finalizeMessage(err.message, secretsForRedact),
      // r181:跳转被拒 → 前端凭它不拼「常见原因 / 这很正常」那段说明。
      ...(err.type === 'redirect' ? { code: 'UPSTREAM_REDIRECT' } : {}),
    });
  }
});

// 给指定 model 发一个最小请求,验证 provider「鉴权 + 该模型可达」。openai 兼容打
const PROBE_MAX_TOKENS = 8;
// /chat/completions、anthropic 兼容打 /v1/messages,max_tokens 取一个很小的值把成本/耗时压到最低;
// 不用 1:部分中转站(apimart 等)校验 max_tokens 必须 >2,报 invalid_request 会被误判成"连接失败"(用户实报)。
async function testProviderConnection({ type, baseURL, apiKey, model, secrets }) {
  if (type === 'gemini') {
    const allSecrets = [...new Set([...(Array.isArray(secrets) ? secrets : []), ...(typeof apiKey === 'string' && apiKey ? [apiKey] : [])])];
    if (hasQueryOrHashInBaseURL(baseURL)) return { ok: false, status: 400, error: GEMINI_QUERY_HASH_ERR };
    const mv = validateGeminiBareModel(model);
    if (!mv.ok) return { ok: false, status: 400, error: mv.error };
    await assertPublicBaseURL(baseURL);
    const url = buildGeminiEndpointURL(baseURL, mv.bareModel, 'generateContent');
    const bodyStr = JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
      generationConfig: { maxOutputTokens: PROBE_MAX_TOKENS },
    });
    const res = await fetchGeminiWithAuthFallback({
      url,
      method: 'POST',
      headers: buildGeminiRequestHeaders({ stream: false, authMode: 'x-goog-api-key', apiKey: apiKey || '' }),
      body: bodyStr,
      baseURL,
      apiKey: apiKey || '',
      timeoutMs: 20000,
      deadlineAt: Date.now() + 20000,
      followSameOrigin: true,
      beforeHop: (u) => assertPublicBaseURL(u),
    });
    if (res.refused) return { ok: false, status: res.refused.status, error: redirectRefusedMessage(res.refused) };
    if (res.networkError) {
      const e = res.networkError;
      return { ok: false, error: (e.name === 'AbortError' || e.name === 'TimeoutError' || typeof e.upstreamHeadersTimeoutMs === 'number') ? '请求超时(20s,可能是网络/代理或端点不可达)' : finalizeMessage(e.message, allSecrets) };
    }
    if (res.fallbackNetworkError) {
      const e = res.fallbackNetworkError;
      if (e.name === 'AbortError' || e.name === 'TimeoutError' || typeof e.upstreamHeadersTimeoutMs === 'number') {
        return { ok: false, error: '请求超时(20s,可能是网络/代理或端点不可达)' };
      }
      const f = res.primaryFailure;
      return { ok: false, status: f.status, error: finalizeMessage(f.errText || `HTTP ${f.status}`, allSecrets) };
    }
    if (res.response && res.response.ok) {
      await res.response.body?.cancel?.().catch(() => {});
      return { ok: true, status: res.response.status };
    }
    const f = res.failure || res.primaryFailure;
    let text = String(f?.errText || '') || `HTTP ${f?.status || '错误'}`;
    if (f?.status === 404 && isOpenAIEndingBaseURL(baseURL)) text += `。${GEMINI_OPENAI_SUFFIX_HINT}`;
    return { ok: false, status: f?.status, error: finalizeMessage(text, allSecrets) };
  }
  // SSRF 守卫根因覆盖:test 端点不经 probeUpstreamModels,单独在此兜一次。
  await assertPublicBaseURL(baseURL);
  const b = String(baseURL).trim().replace(/\/+$/, '');
  const hasVer = /\/v\d+$/.test(b);
  let url, headers, body;
  if (type === 'anthropic') {
    url = hasVer ? `${b}/messages` : `${b}/v1/messages`;
    headers = { 'content-type': 'application/json', 'x-api-key': apiKey || '', 'anthropic-version': '2023-06-01', 'User-Agent': 'claude-gui' };
    body = { model, max_tokens: PROBE_MAX_TOKENS, messages: [{ role: 'user', content: 'ping' }] };
  } else {
    url = hasVer ? `${b}/chat/completions` : `${b}/v1/chat/completions`;
    headers = { 'content-type': 'application/json', Authorization: `Bearer ${apiKey || ''}`, 'User-Agent': 'claude-gui' };
    body = { model, max_tokens: PROBE_MAX_TOKENS, messages: [{ role: 'user', content: 'ping' }] };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    // r181:同源最多跟 1 跳(POST 只跟 307 / 308,请求体是字符串可原样重发),跨源一律拒绝。
    // r257(R181-1):同源第二跳前经 beforeHop 重跑内网守卫。
    const got = await fetchFollowSameOriginOnce(
      url,
      { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal },
      { beforeHop: (u) => assertPublicBaseURL(u) },
    );
    clearTimeout(timer);
    if (got.refused) return { ok: false, status: got.refused.status, error: redirectRefusedMessage(got.refused) };
    const r = got.response;
    if (r.ok) return { ok: true, status: r.status };
    const text = (await r.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
    return { ok: false, status: r.status, error: text || `HTTP ${r.status}` };
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, error: e.name === 'AbortError' ? '请求超时(20s,可能是网络/代理或端点不可达)' : e.message };
  }
}

// POST /api/custom-providers/test { type, baseURL, apiKey, model, id? }
// 编辑态前端不持有 key(apiKey 留空)。r181:取值与拉模型同一条规则(server/utils/fetch-target.js):
// 借已保存的 Key 时地址恒为已保存原值,请求里的地址与已保存的不同 → 400,不发请求;协议请求优先,
// 没带才用已保存的。报错正文返回前把 Key 打码。
router.post('/custom-providers/test', async (req, res) => {
  let secretsForRedact = [];
  try {
    const b = req.body || {};
    const s = b.id ? (await readCustomProviders()).find((p) => p.id === b.id) || null : null;
    const t = resolveFetchTarget(
      s && { baseURL: s.baseURL, apiKey: s.apiKey, protocol: s.type },
      { baseURL: b.baseURL, apiKey: b.apiKey, protocol: b.type },
      stripBaseURL, // 与 PUT/POST 保存时同口径(trim + 去末尾斜杠)
    );
    if (t.reject) return res.status(400).json({ ok: false, code: 'STORED_KEY_URL_MISMATCH', error: KEY_URL_MISMATCH_TEST_MSG });
    const { baseURL, apiKey } = t;
    const type = t.protocol;
    if (!isValidProviderType(type)) return res.status(400).json({ ok: false, error: 'type 必须是 openai、anthropic 或 gemini' });
    if (type === 'gemini' && hasQueryOrHashInBaseURL(baseURL)) return res.status(400).json({ ok: false, error: GEMINI_QUERY_HASH_ERR });
    secretsForRedact = collectProviderSecrets(s, apiKey);
    if (!baseURL) return res.status(400).json({ ok: false, error: '缺少 Base URL' });
    if (!b.model) return res.status(400).json({ ok: false, error: '请先在「模型」框填一个模型 ID 再测试' });
    if (type === 'gemini') {
      const mv = validateGeminiBareModel(b.model);
      if (!mv.ok) {
        return res
          .status(400)
          .set({ 'x-should-retry': 'false', 'x-cgui-error-category': 'bad_request' })
          .json({ ok: false, type: 'error', error: { type: 'invalid_request_error', message: mv.error } });
      }
    }
    try { const u = new URL(baseURL); if (!/^https?:$/.test(u.protocol)) throw 0; }
    catch { return res.status(400).json({ ok: false, error: 'Base URL 必须是 http(s)' }); }
    // SSRF 守卫在 testProviderConnection 内(根因覆盖),此处不再重复。
    const out = await testProviderConnection({ type, baseURL, apiKey, model: b.model, secrets: secretsForRedact });
    if (out.error) out.error = finalizeMessage(out.error, secretsForRedact); // 上游正文回显 Key 时先全池脱敏再截断
    res.json(out);
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: finalizeMessage(err.message, secretsForRedact) });
  }
});

// ── R28 目录端点 ────────────────────────────────────────────────────────────
// POST /api/provider/fetch-models { id? } — 目录查询的合同形态:
//   * 省略 id = 请求开始时的当前 provider;给 id = 那个明确 provider。
//   * 成功/失败都带 source/status/fetchedAt/accountScope;拉不到目录是**可观察状态**,
//     一律 HTTP 200 + 稳定 code/note(只有"非法 id"400、"provider 不存在"404 用错误信封)。
//   * 官方分支走 CLI 自己的支持目录(见 utils/cli-official.js),不再由 GUI 拿 OAuth token
//     直打 api.anthropic.com;非官方分支沿用实际上游读取,**且按协议只注入对应头**
//     (openai 形态不注 anthropic-version,见 tryFetchModels)。
export const MODELS_SOURCE_UPSTREAM = 'provider-upstream';

function modelsEnvelope({ models = [], status, source, code, note, accountScope }) {
  return {
    ok: status === 'available',
    models,
    windows: undefined,
    source,
    status,
    fetchedAt: new Date().toISOString(),
    accountScope: accountScope || { kind: 'provider', scopeId: 'unidentified' },
    ...(code ? { code } : {}),
    ...(note ? { note } : {}),
  };
}

/** 官方分支:CLI 支持目录。拿不到就如实报 code/note,绝不当成"目录本来就空"。 */
async function officialCatalogEnvelope() {
  const r = await readOfficialModels();
  if (!r.ok) {
    return modelsEnvelope({
      status: 'unavailable',
      source: 'official-cli',
      code: r.code,
      note: `官方目录不可用(${r.code}):${r.message || 'CLI 未返回目录'};可手输具体 id 如 claude-opus-4-8`,
    });
  }
  const rows = r.value.models;
  const ids = rows.map((m) => m.value);
  if (!ids.length) {
    return modelsEnvelope({
      models: [], status: 'unavailable', source: 'official-cli', accountScope: r.value.scope,
      code: 'CLI_RESPONSE_INVALID', note: 'CLI 返回了空目录(不是"官网目录确实为空"的证明)',
    });
  }
  // 全是别名行 = CLI 只给 tier 别名(其 resolvedModel 指向当前 provider 的模型),
  // 不是新鲜完整的官网目录 → status 不冒称 available(合同:不伪称固定 aliases 为完整目录)。
  const allAliased = rows.every((m) => m.aliased);
  return modelsEnvelope({
    models: ids,
    status: allAliased ? 'stale' : 'available',
    source: 'official-cli',
    accountScope: r.value.scope,
    note: allAliased
      ? `CLI 返回的是别名目录(${ids.join(' / ')}),解析结果见 resolvedModel;完整官网目录需在官方 provider 下查询`
      : `来自 CLI 支持目录(${ids.length} 项)`,
  });
}

/** 判断 URL 是否指向本机回环地址（不按端口号硬编码）。 */
function isLoopbackBaseURL(baseURL) {
  if (typeof baseURL !== 'string' || !baseURL.trim()) return false;
  try {
    const host = new URL(baseURL.trim()).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return /127\.0\.0\.1|localhost/i.test(baseURL);
  }
}

/** 安全读取 *-active.json 里的 providerId（文件不存在或损坏时返回 null）。 */
async function readActiveMarkerProviderId(filePath) {
  try {
    const data = JSON.parse(await readFile(filePath, 'utf-8'));
    return typeof data?.providerId === 'string' && data.providerId.trim() ? data.providerId.trim() : null;
  } catch {
    return null;
  }
}

/** 按 id 找 provider 的读取目标:官方 / 某协议的上游 / 找不到。 */
async function resolveModelCatalogTarget(id) {
  const imported = await isCCSwitchImported();
  const rows = withBuiltinOfficial(imported ? [] : await ccSwitchQuery(
    "SELECT id, name, category, settings_config FROM providers WHERE app_type='claude' ORDER BY sort_index"
  ));
  const hit = rows.find((r) => r.id === id);
  if (hit) {
    if (hit.id === BUILTIN_OFFICIAL_ID || hit.category === 'official') return { kind: 'official' };
    try {
      const env = JSON.parse(hit.settings_config)?.env || {};
      const baseURL = env.ANTHROPIC_BASE_URL || '';
      const apiKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '';
      // 直连官方的配置(category 不是 official 但 base 指官方)也走官方分支。
      if (!baseURL || /api\.anthropic\.com/.test(baseURL)) return { kind: 'official' };
      if (isLoopbackBaseURL(baseURL)) return { kind: 'proxy' };
      return { kind: 'upstream', protocol: 'anthropic', baseURL, apiKey };
    } catch { return { kind: 'proxy' }; }
  }
  const custom = (await readCustomProviders()).find((p) => p.id === id);
  if (custom) {
    return {
      kind: 'upstream',
      protocol: isValidProviderType(custom.type) ? custom.type : 'anthropic',
      baseURL: custom.baseURL,
      apiKey: custom.apiKey || '',
    };
  }
  const up = await resolveOpenAIUpstreamById(id); // cc-switch codex/opencode
  if (up) return { kind: 'upstream', protocol: 'openai', baseURL: up.baseURL, apiKey: up.apiKey };
  return null;
}

/**
 * r304: settings.json 的 ANTHROPIC_BASE_URL 指向本机回环代理时，反查当前活跃 provider
 * 的真实上游（先 active-provider.json，再兜底 openai-active.json / anthropic-active.json）。
 * 只有反查到真实上游（kind === 'upstream'）才放行，孤立未知回环地址仍回落 proxy。
 */
async function resolveLoopbackActiveTarget() {
  const candidates = [];
  const activeId = await readActiveProviderId();
  if (activeId) candidates.push(activeId);
  for (const markerPath of [OPENAI_ACTIVE_PATH, ANTHROPIC_ACTIVE_PATH, GEMINI_ACTIVE_PATH]) {
    const pid = await readActiveMarkerProviderId(markerPath);
    if (pid) candidates.push(pid);
  }
  const tried = new Set();
  for (const candidateId of candidates) {
    if (tried.has(candidateId)) continue;
    tried.add(candidateId);
    const resolved = await resolveModelCatalogTarget(candidateId);
    if (resolved && resolved.kind === 'upstream') {
      return { target: resolved, activeId: candidateId };
    }
  }
  return { target: { kind: 'proxy' }, activeId: null };
}

router.post('/provider/fetch-models', async (req, res) => {
  try {
    const body = req.body || {};
    if (body.id !== undefined && typeof body.id !== 'string') {
      return res.status(400).json({ ok: false, code: 'MODELS_INVALID_INPUT', error: 'id 必须是 provider 标识字符串' });
    }
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (typeof body.id === 'string' && !id) {
      return res.status(400).json({ ok: false, code: 'MODELS_INVALID_INPUT', error: 'id 不能为空字符串' });
    }

    let target = null;
    let resolvedActiveId = id;
    let env = {};
    if (id) {
      target = await resolveModelCatalogTarget(id);
      if (!target) return res.status(404).json({ ok: false, code: 'MODELS_PROVIDER_NOT_FOUND', error: 'provider 不存在' });
    } else {
      try { env = (parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8')).env) || {}; } catch {}
      const base = env.ANTHROPIC_BASE_URL || '';
      if (!base) target = { kind: 'official' };
      else if (isLoopbackBaseURL(base)) {
        const resolved = await resolveLoopbackActiveTarget();
        target = resolved.target;
        resolvedActiveId = resolved.activeId || '';
      } else {
        target = { kind: 'upstream', protocol: 'anthropic', baseURL: base, apiKey: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '' };
      }
    }

    if (target.kind === 'official') return res.json(await officialCatalogEnvelope());
    if (target.kind === 'proxy') {
      // 回环代理是 GUI 自己的中转:它的上游模型属于 provider 配置,不在这里二次探测。
      return res.json(modelsEnvelope({
        models: [], status: 'unavailable', source: MODELS_SOURCE_UPSTREAM,
        code: 'MODELS_PROXY_UNSUPPORTED', note: '该 provider 经本机回环代理,模型以 provider 配置为准',
      }));
    }

    let secretsForRedact = [];
    const ownerId = resolvedActiveId || id;
    const ownerRec = ownerId ? ((await readCustomProviders()).find((p) => p.id === ownerId) || null) : null;
    secretsForRedact = collectProviderSecrets(ownerRec, target.apiKey);

    let probed;
    try {
      probed = await probeUpstreamModels(target.baseURL, target.apiKey, { protocol: target.protocol, secrets: secretsForRedact });
    } catch (e) {
      const status = e?.status === 400 ? 400 : 200;
      // r181/r328b:报错会拼上游正文,统一先全池脱敏再截断。
      const msg = finalizeMessage(e.message, secretsForRedact);
      if (status === 400) return res.status(400).json({ ok: false, code: 'MODELS_INVALID_INPUT', error: msg });
      // 网络层/渠道失败:200 + 稳定 code(可重试的读取,不冒充"目录为空")。
      const code = /超时|timeout/i.test(e.message) ? 'MODELS_TIMEOUT' : 'MODELS_UNAVAILABLE';
      return res.json(modelsEnvelope({
        models: [], status: 'unavailable', source: MODELS_SOURCE_UPSTREAM,
        code, note: `目录读取失败(${code}):${msg}`,
      }));
    }
    if (probed.windows) {
      if (resolvedActiveId) persistModelWindows(resolvedActiveId, probed.windows);
      else {
        // 当前激活 provider(env base 直连)也持久化窗口:id 从 active-provider.json 反查。
        try {
          const activeId = await readActiveProviderId(); // r126:走守卫读取(损坏 → null,不再各处裸 JSON.parse)
          if (activeId) persistModelWindows(activeId, probed.windows);
        } catch {}
      }
    }
    res.json(modelsEnvelope({
      models: probed.ids, status: 'available', source: MODELS_SOURCE_UPSTREAM,
      note: probed.ids.length ? `上游共 ${probed.ids.length} 个模型` : '上游返回了空目录',
    }));
  } catch (err) {
    res.status(500).json({ ok: false, code: 'MODELS_QUERY_FAILED', error: finalizeMessage(err.message, []) });
  }
});

// 把实抓的 per-模型窗口 merge 进 provider 条目(best-effort,失败不影响模型列表返回)。
async function persistModelWindows(providerId, windows) {
  try {
    const list = await readCustomProviders();
    const idx = list.findIndex((p) => p.id === providerId);
    if (idx === -1) return;
    list[idx].modelWindows = { ...(list[idx].modelWindows || {}), ...windows };
    await writeCustomProviders(list);
  } catch { /* 窗口持久化失败不阻塞主流程 */ }
}

// GET /api/provider-models — the user's per-provider model selections.
router.get('/provider-models', async (_req, res) => {
  res.json({ selections: await readProviderModels() });
});

// Keep the ACTIVE provider's *-active.json snapshot in sync when its model list
// is edited elsewhere (the multi-select OR the custom-provider edit form).
// getAvailableModels resolves the ModelSelector from THIS snapshot — a switch-time
// copy — so without this, editing the active provider's models would not show up
// in the picker until a manual re-switch. `activePath` is openai-active.json or
// anthropic-active.json. Best-effort: any failure (not the active provider /
// unreadable) is a no-op.
async function syncActiveProviderSnapshot(activePath, providerId, models, defaultModel) {
  try {
    const active = JSON.parse(await readFile(activePath, 'utf-8'));
    if (active?.providerId !== providerId) return;
    active.models = Array.isArray(models) ? models : [];
    // AZ8: 同步 marker 的 defaultModel(仅当仍在 models[] 内);否则清除,避免兜底解析
    // 指向被删除的模型。
    if (defaultModel && active.models.includes(defaultModel)) active.defaultModel = defaultModel;
    else delete active.defaultModel;
    // If the active model is no longer in the kept list (de-selected, or the list
    // was emptied), repoint it to the first kept model — or CLEAR it when none
    // remain (deselect-all) — and keep settings.json's ANTHROPIC_MODEL in sync so
    // the CLI doesn't keep sending a model the user just removed.
    if (!active.models.includes(active.model)) {
      active.model = active.models[0] || '';
      try {
        await withSettingsWriteLock(async () => {
          const cur = parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8'));
          if (cur?.env) {
            if (active.model) {
              cur.env.ANTHROPIC_MODEL = active.model;
              // The proxy subagent aliases only exist on the openai-proxy path; only
              // rewrite them when already present (anthropic switch deletes them).
              if (cur.env.ANTHROPIC_DEFAULT_SONNET_MODEL) {
                cur.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = active.model;
                cur.env.ANTHROPIC_DEFAULT_SONNET_MODEL = active.model;
                cur.env.ANTHROPIC_DEFAULT_OPUS_MODEL = active.model;
                cur.env.ANTHROPIC_DEFAULT_FABLE_MODEL = active.model;
              }
            } else {
              delete cur.env.ANTHROPIC_MODEL; // no models left — don't pin a stale one
            }
            await atomicWriteJson(SETTINGS_PATH, cur);
          }
        });
      } catch { /* settings write failed — snapshot still updated below */ }
    }
    await writeFile(activePath, JSON.stringify(active));
  } catch { /* not the active provider, or unreadable — nothing to sync */ }
}

// PUT /api/provider-models/:id { models } — set the chosen models for a provider.
router.put('/provider-models/:id', async (req, res) => {
  try {
    const models = Array.isArray(req.body?.models)
      ? req.body.models.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim())
      : [];
    const map = await readProviderModels();
    if (models.length) map[req.params.id] = [...new Set(models)];
    else delete map[req.params.id];
    await writeProviderModels(map);
    notifyCustomProviderChanged(req.params.id);
    // Multi-select is for OpenAI-format providers (cc-switch codex/opencode).
    await syncActiveProviderSnapshot(OPENAI_ACTIVE_PATH, req.params.id, map[req.params.id] || []);
    try { cancelAllPredicts({ resetCircuit: true, clearCache: true }); } catch {}
    res.json({ ok: true, models: map[req.params.id] || [] });
  } catch (err) { sendRouteError(res, err); }
});

// Called once on server boot: if an OpenAI-format provider was active before a
// restart, re-establish the proxy upstream so the CLI's ANTHROPIC_BASE_URL
// (still pointing at the fixed proxy port in settings.json) keeps working.
export async function restoreOpenAIProvider() {
  let active;
  try { active = JSON.parse(await readFile(OPENAI_ACTIVE_PATH, 'utf-8')); } catch { return; }
  if (!active?.providerId) return;
  // Only restore if settings.json actually still points at the proxy — the user
  // may have switched back to a claude provider since.
  let settingsModel = '';
  try {
    const cur = parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8'));
    if (!String(cur?.env?.ANTHROPIC_BASE_URL || '').includes('127.0.0.1')) return;
    settingsModel = String(cur?.env?.ANTHROPIC_MODEL || '');
  } catch { return; }
  const oaRows = await ccSwitchQuery(
    "SELECT id, name, settings_config FROM providers WHERE app_type IN ('codex','opencode')"
  );
  const hit = oaRows.find((r) => r.id === active.providerId);
  let upstream = hit ? parseOpenAIProvider(hit.settings_config) : null;
  // Custom openai providers live outside cc-switch — check the GUI store too.
  let customRec = null;
  if (!upstream) {
    customRec = (await readCustomProviders()).find((p) => p.id === active.providerId && p.type === 'openai') || null;
    if (customRec) upstream = { baseURL: customRec.baseURL, apiKey: customRec.apiKey };
  }
  if (!upstream) return;
  await startOpenAIProxy();
  const target = settingsModel || active.model || active.defaultModel || (active.models || [])[0] || '';
  const pool = customRec ? getOrCreateCustomPool(customRec) : null;
  setOpenAIUpstream({
    baseURL: upstream.baseURL,
    providerName: customRec?.name || hit?.name || active.name,
    apiKey: upstream.apiKey,
    apiKeys: customRec?.apiKeys || [],
    keyPoolStrategy: customRec?.keyPoolStrategy || 'failover',
    providerKind: customRec?.providerKind,
    contextWindow: customRec?.contextWindow,
    modelWindows: customRec?.modelWindows,
    ...(pool ? { pool } : {}),
    model: target,
    defaultModel: target,
    models: active.models,
  });
}

// Boot-time twin of restoreOpenAIProvider for the Anthropic passthrough proxy.
// The token is never persisted, so re-read it from cc-switch.db / custom store.
export async function restoreAnthropicProvider() {
  let active;
  try { active = JSON.parse(await readFile(ANTHROPIC_ACTIVE_PATH, 'utf-8')); } catch { return; }
  if (!active?.providerId) return;
  // Only restore if settings.json still points at the loopback proxy.
  let settingsModel = '';
  try {
    const cur = parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8'));
    if (!String(cur?.env?.ANTHROPIC_BASE_URL || '').includes('127.0.0.1')) return;
    settingsModel = String(cur?.env?.ANTHROPIC_MODEL || '');
  } catch { return; }
  let baseURL = active.baseURL || '';
  let authToken = '';
  const rows = await ccSwitchQuery("SELECT id, settings_config FROM providers WHERE app_type='claude'");
  const hit = rows.find((r) => r.id === active.providerId);
  if (hit) {
    try {
      const snap = JSON.parse(hit.settings_config);
      authToken = snap.env?.ANTHROPIC_AUTH_TOKEN || snap.env?.ANTHROPIC_API_KEY || '';
      baseURL = baseURL || snap.env?.ANTHROPIC_BASE_URL || '';
    } catch {}
  }
  let customAnRec = null;
  if (!authToken) {
    customAnRec = (await readCustomProviders()).find((p) => p.id === active.providerId && p.type === 'anthropic') || null;
    if (customAnRec) { authToken = customAnRec.apiKey; baseURL = baseURL || customAnRec.baseURL; }
  }
  const hasAnyAnKey = Boolean(authToken || customAnRec?.apiKeys?.some((k) => k && k.enabled !== false && k.key));
  if (!baseURL || !hasAnyAnKey) return;
  await startAnthropicProxy();
  const target = settingsModel || active.model || active.defaultModel || (active.models || [])[0] || '';
  const anPool = customAnRec ? getOrCreateCustomPool(customAnRec) : null;
  setAnthropicUpstream({
    baseURL,
    providerName: customAnRec?.name || active.name,
    authToken,
    apiKeys: customAnRec?.apiKeys || [],
    keyPoolStrategy: customAnRec?.keyPoolStrategy || 'failover',
    ...(anPool ? { pool: anPool } : {}),
    models: active.models,
    model: target,
    defaultModel: target,
  });
}

// r328b: Boot-time twin of restoreOpenAIProvider for the native Gemini proxy (8790).
let geminiRestorePromise = null;
export function restoreGeminiProvider() {
  if (!geminiRestorePromise) {
    geminiRestorePromise = (async () => {
      let active;
      try { active = JSON.parse(await readFile(GEMINI_ACTIVE_PATH, 'utf-8')); } catch { return; }
      if (!active?.providerId) return;
      let settingsModel = '';
      try {
        const cur = parseJsonStripBom(await readFile(SETTINGS_PATH, 'utf-8'));
        if (!String(cur?.env?.ANTHROPIC_BASE_URL || '').includes('127.0.0.1')) return;
        settingsModel = String(cur?.env?.ANTHROPIC_MODEL || '');
      } catch { return; }
      const customRec = (await readCustomProviders()).find((p) => p.id === active.providerId && p.type === 'gemini') || null;
      if (!customRec || !customRec.baseURL || hasQueryOrHashInBaseURL(customRec.baseURL)) return;
      try { await assertPublicBaseURL(customRec.baseURL); } catch { return; }
      const hasAnyKey = Boolean(customRec.apiKey || customRec.apiKeys?.some((k) => k && k.enabled !== false && k.key));
      if (!hasAnyKey) return;
      const boundPort = await startGeminiProxy();
      if (!boundPort || boundPort <= 0) return;
      // 若重启后代理端口发生变化（例如首选端口被占用回退临时端口或覆写端口变更），同步更新 settings.json 指向实际监听端口。
      const expectedBase = `http://127.0.0.1:${boundPort}`;
      let stillActive = false;
      try {
        await withSettingsWriteLock(async () => {
          const cur = await readClaudeSettingsForWrite();
          if (cur?.env?.ANTHROPIC_AUTH_TOKEN !== 'sk-gemini-proxy') return;
          let latestActive;
          try { latestActive = JSON.parse(await readFile(GEMINI_ACTIVE_PATH, 'utf-8')); } catch { return; }
          if (!latestActive?.providerId || latestActive.providerId !== active.providerId) return;
          const curBase = String(cur?.env?.ANTHROPIC_BASE_URL || '').replace(/\/+$/, '');
          if (curBase.startsWith('http://127.0.0.1:') && curBase !== expectedBase) {
            const next = { ...cur, env: { ...(cur.env || {}), ANTHROPIC_BASE_URL: expectedBase } };
            await atomicWriteJson(SETTINGS_PATH, next);
          }
          settingsModel = String(cur?.env?.ANTHROPIC_MODEL || '');
          stillActive = true;
        });
      } catch {}
      if (!stillActive) return;
      const target = settingsModel || active.model || active.defaultModel || (active.models || [])[0] || '';
      const gmPool = getOrCreateCustomPool(customRec);
      setGeminiUpstream({
        baseURL: customRec.baseURL,
        providerName: customRec.name || active.name,
        apiKey: customRec.apiKey,
        apiKeys: customRec.apiKeys || [],
        keyPoolStrategy: customRec.keyPoolStrategy || 'failover',
        contextWindow: customRec.contextWindow,
        modelWindows: customRec.modelWindows,
        pool: gmPool,
        model: target,
        defaultModel: target,
        models: active.models,
      });
    })().finally(() => { geminiRestorePromise = null; });
  }
  return geminiRestorePromise;
}

// 模块加载时主动只读异步预热全池凭据快照（消除冷启动脱敏盲区，不写盘、失败静默）
queueMicrotask(() => {
  void warmupTraceSecrets().catch(() => {});
});

export default router;
