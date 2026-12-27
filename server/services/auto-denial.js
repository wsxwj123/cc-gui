// r316: Auto Mode 拦截策略、精准参数指纹、一次性放行令牌、权威续跑票据与防死循环熔断账本。
// 纯逻辑与内存状态表模块，严禁 import routes/chat.js、routes/permissions.js 或 routes/settings.js 以防循环依赖。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isDangerousCommand, isNarrowConfirmCommand } from '../utils/perm-shared.js';
import { buildAlwaysAllowUpdates, formatPermissionRule, isPathInsideDirs, isSafeAlwaysAllowRule } from '../utils/permission-rules.js';

const DEFAULT_FS = {
  readFileSync: fs.readFileSync,
  realpathSync: fs.realpathSync.native,
  statSync: fs.statSync,
};

const WRITE_CONFIG_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const PROTECTED_SETTINGS_RE = /^settings(\..+)?\.json$/i;

export const MAX_AUTO_CONTINUE_CHAIN = 3;
export const TOKEN_TTL_MS = 5 * 60 * 1000;
export const MAX_TOKENS_PER_SESSION = 16;

export const NO_ALWAYS_REASONS = Object.freeze({
  unchecked: '当前通道未执行自动模式安全检查，仅支持本次放行',
  suppressed: '安全策略限制该操作写入永久规则，仅支持本次放行',
  dangerous: '危险或破坏性命令禁止写入永久放行规则，仅支持本次放行',
  protectedConfig: '修改 Claude 受保护配置文件禁止写入永久放行规则，仅支持本次放行',
  outOfWorkspace: '涉及工作目录之外的路径禁止写入永久放行规则，仅支持本次放行',
  classifyAllShell: '已开启全量 Shell 审查（或配置文件无法解析），Shell 永久规则在自动档下不生效，仅支持本次放行',
  noSafeRule: '该工具调用无法生成安全精确的权限规则，仅支持本次放行',
});

export const CIRCUIT_BREAKER_MESSAGES = Object.freeze({
  same_fingerprint: '同一操作在自动续跑后仍被拦截（可能受硬性安全策略或拒绝规则限制），已停止自动续跑，请手动调整指令或检查权限规则。',
  max_chain_depth: '本会话已连续自动续跑 3 次仍触发拦截，为防死循环已暂停自动续跑，请手动发送消息继续。',
});

// ── 规范化 JSON 与工具调用指纹 ──────────────────────────────────────────────

/** RFC 8785 / JSON.stringify 语义的确定性序列化（键按码点升序，省略对象中 undefined/function/symbol，数组中折成 null）。 */
export function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (t === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined || typeof v === 'function' || typeof v === 'symbol' ? 'null' : canonicalJson(v))).join(',')}]`;
  }
  if (t === 'object') {
    const parts = [];
    for (const k of Object.keys(value).sort()) {
      const v = value[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

/** 仅对 Bash / PowerShell 白名单剥离纯说明字段 description，严格保留 command/timeout/run_in_background/dangerouslyDisableSandbox 等全部执行参数。 */
export function normalizeToolInputForFingerprint(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return {};
  if (SHELL_TOOLS.has(toolName)) {
    const copy = { ...toolInput };
    delete copy.description;
    return copy;
  }
  return toolInput;
}

/** 计算精准工具调用 SHA-256 指纹。 */
export function toolCallFingerprint(toolName, toolInput) {
  const payload = `${String(toolName || '')}\0${canonicalJson(normalizeToolInputForFingerprint(toolName, toolInput))}`;
  return createHash('sha256').update(payload).digest('hex');
}

// ── 统一禁持久化安全守卫 ───────────────────────────────────────────────────

function realpathNearest(p, pathApi, realpathFn) {
  const tail = [];
  for (let cur = p; ;) {
    try {
      const r = realpathFn(cur);
      return tail.length ? pathApi.join(r, ...tail.reverse()) : r;
    } catch {}
    const parent = pathApi.dirname(cur);
    if (parent === cur) return p;
    tail.push(pathApi.basename(cur));
    cur = parent;
  }
}

function expandTildePath(raw, home, pathApi) {
  if (typeof raw !== 'string') return raw;
  if (raw === '~') return home || raw;
  if (/^~[/\\]/.test(raw)) return home ? pathApi.join(home, raw.slice(2)) : raw;
  return raw;
}

function makeFold(pathApi, platform) {
  const ci = pathApi.sep === '\\' || platform === 'win32' || platform === 'darwin';
  return (s) => (ci ? String(s).toLowerCase() : String(s));
}

function mergeFsApi(fsApi) {
  if (!fsApi || typeof fsApi !== 'object') return DEFAULT_FS;
  return {
    readFileSync: fsApi.readFileSync || DEFAULT_FS.readFileSync,
    realpathSync: fsApi.realpathSync || DEFAULT_FS.realpathSync,
    statSync: fsApi.statSync || DEFAULT_FS.statSync,
  };
}

const TOOL_PATH_KEYS = ['file_path', 'notebook_path', 'path'];

/** 提取 toolInput 中全部非空字符串路径字段，避免 file_path: "" 短路跳过 notebook_path/path。 */
function extractNonEmptyToolPaths(toolInput, keys = TOOL_PATH_KEYS) {
  if (!toolInput || typeof toolInput !== 'object') return [];
  const out = [];
  for (const key of keys) {
    const val = toolInput[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      out.push(val.trim());
    }
  }
  return out;
}

/**
 * 写文件类工具目标是否为受保护 Claude 配置文件（.claude/settings*.json 或 <home>/.claude.json）。
 * 跨平台解析软链并按 win32/darwin 大小写折叠；检查全部非空路径字段；相对路径缺合法绝对 cwd 时保守视为受保护。
 */
export function isProtectedConfigWrite(
  toolName,
  toolInput,
  { cwd = null, home = homedir(), pathApi = path, fsApi = null, platform = process.platform } = {},
) {
  if (!WRITE_CONFIG_TOOLS.has(toolName)) return false;
  const paths = extractNonEmptyToolPaths(toolInput, TOOL_PATH_KEYS);
  if (!paths.length) return false;
  const base = typeof cwd === 'string' && pathApi.isAbsolute(cwd) ? cwd : null;
  const io = mergeFsApi(fsApi);
  const fold = makeFold(pathApi, platform);

  const homeTargets = [];
  if (typeof home === 'string' && home) {
    const hAbs = pathApi.resolve(home);
    const hReal = realpathNearest(hAbs, pathApi, io.realpathSync);
    homeTargets.push(fold(pathApi.join(hAbs, '.claude.json')), fold(pathApi.join(hReal, '.claude.json')));
  }

  for (const raw of paths) {
    const expanded = expandTildePath(raw, home, pathApi);
    if (!pathApi.isAbsolute(expanded) && !base) return true;
    const given = base ? pathApi.resolve(base, expanded) : pathApi.resolve(expanded);
    const resolved = realpathNearest(given, pathApi, io.realpathSync);
    for (const cand of [given, resolved]) {
      const baseName = pathApi.basename(cand);
      const parentName = fold(pathApi.basename(pathApi.dirname(cand)));
      if (parentName === '.claude' && PROTECTED_SETTINGS_RE.test(baseName)) return true;
      const folded = fold(cand);
      if (homeTargets.includes(folded)) return true;
    }
  }
  return false;
}

/**
 * 三层合并（user → project → local）判定 autoMode.classifyAllShell 是否生效。
 * 任一存在的文件读盘失败或 JSON 损坏时 Fail-Closed 返回 { active: true, corrupted: true }；解析前剥离 UTF-8 BOM。
 */
export function isClassifyAllShellEnabled({ cwd = null, home = homedir(), pathApi = path, fsApi = null } = {}) {
  const io = mergeFsApi(fsApi);
  const files = [];
  if (typeof home === 'string' && home) files.push(pathApi.join(home, '.claude', 'settings.json'));
  if (typeof cwd === 'string' && cwd) {
    files.push(pathApi.join(cwd, '.claude', 'settings.json'));
    files.push(pathApi.join(cwd, '.claude', 'settings.local.json'));
  }
  let effective = false;
  for (const file of files) {
    let raw;
    try {
      raw = io.readFileSync(file, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      return { active: true, corrupted: true };
    }
    let parsed;
    try {
      parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    } catch {
      return { active: true, corrupted: true };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { active: true, corrupted: true };
    }
    if (typeof parsed.autoMode?.classifyAllShell === 'boolean') {
      effective = parsed.autoMode.classifyAllShell;
    }
  }
  return { active: effective === true, corrupted: false };
}

function isInputPathOutsideWorkspace(toolInput, { cwd, home, workspaceDirs, pathApi, fsApi, platform }) {
  if (!Array.isArray(workspaceDirs)) return false;
  const paths = extractNonEmptyToolPaths(toolInput, TOOL_PATH_KEYS);
  if (!paths.length) return false;
  const base = typeof cwd === 'string' && pathApi.isAbsolute(cwd) ? cwd : null;
  for (const raw of paths) {
    const expanded = expandTildePath(raw, home, pathApi);
    if (!pathApi.isAbsolute(expanded) && !base) return true;
    if (!workspaceDirs.length) return true;
    if (!isPathInsideDirs(expanded, workspaceDirs, { cwd: base, pathApi, fsApi, platform })) return true;
  }
  return false;
}

/**
 * 统一禁持久化守卫（7 级优先级），同时供 canUseTool 与 auto_denial 事后拦截卡调用。
 * workspaceDirs 为 null/undefined 时仅按 blockedPath 判越界（供非 auto 档 canUseTool 复用 CLI 权威边界）；
 * 传入数组时额外检查 toolInput 路径（含 ../ 相对路径）是否落在目录集合外。
 */
export function evaluateNoAlwaysGuards({
  toolName,
  toolInput,
  cwd = null,
  home = homedir(),
  workspaceDirs = null,
  blockedPath = null,
  protectedFile = null,
  suppressAlwaysAllowRule = false,
  autoModeUnchecked = false,
  mode = null,
  suggestions = [],
  pathApi = path,
  fsApi = null,
  platform = process.platform,
} = {}) {
  const io = mergeFsApi(fsApi);
  const alwaysUpdates = buildAlwaysAllowUpdates(toolName, toolInput, suggestions, {
    cwd,
    home,
    pathApi,
    fsApi: io,
    platform,
  });
  const alwaysRules = alwaysUpdates.flatMap((u) => u.rules.map(formatPermissionRule)).filter(Boolean);

  const blocked = (noAlwaysReason) => ({
    noAlways: true,
    noAlwaysReason,
    alwaysUpdates: [],
    alwaysRules: [],
  });

  if (autoModeUnchecked === true) return blocked(NO_ALWAYS_REASONS.unchecked);
  if (suppressAlwaysAllowRule === true) return blocked(NO_ALWAYS_REASONS.suppressed);
  if (isDangerousCommand(toolName, toolInput) || isNarrowConfirmCommand(toolName, toolInput)) {
    return blocked(NO_ALWAYS_REASONS.dangerous);
  }
  if (Boolean(protectedFile) || isProtectedConfigWrite(toolName, toolInput, { cwd, home, pathApi, fsApi: io, platform })) {
    return blocked(NO_ALWAYS_REASONS.protectedConfig);
  }
  if (
    Boolean(blockedPath)
    || isInputPathOutsideWorkspace(toolInput, { cwd, home, workspaceDirs, pathApi, fsApi: io, platform })
  ) {
    return blocked(NO_ALWAYS_REASONS.outOfWorkspace);
  }
  if (mode === 'auto' && SHELL_TOOLS.has(toolName) && isClassifyAllShellEnabled({ cwd, home, pathApi, fsApi: io }).active) {
    return blocked(NO_ALWAYS_REASONS.classifyAllShell);
  }
  if (!alwaysRules.length || !alwaysRules.every((r) => isSafeAlwaysAllowRule(r, { cwd, home, pathApi, fsApi: io, platform }))) {
    return blocked(NO_ALWAYS_REASONS.noSafeRule);
  }

  return {
    noAlways: false,
    noAlwaysReason: null,
    alwaysUpdates,
    alwaysRules,
  };
}

// ── 会话键、清场代际号、一次性精准令牌、续跑票据与熔断账本 ────────────────────

const tokensBySession = new Map();      // sidKey -> Array<{ denialId, fp, expiresAt, remaining }>
const ticketsBySession = new Map();     // sidKey -> Map<denialId, { sessionId, denialId, fp, prompt, expiresAt }>
const chainBySession = new Map();       // sidKey -> { chainDepth, lastAutoContinuedFp }
const cleanupGenBySession = new Map();  // sidKey -> number（单调递增）
let globalCleanupGen = 0;

/** 规范化 sessionId：必须为非空非纯空白字符串，小写归一；非法直接返回 null。 */
export function normalizeSessionKey(sessionId) {
  if (typeof sessionId !== 'string') return null;
  const trimmed = sessionId.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function bumpSessionCleanupGen(sidKey) {
  if (!sidKey) return;
  cleanupGenBySession.set(sidKey, (cleanupGenBySession.get(sidKey) || 0) + 1);
}

/** 读取某会话当前的清场代际号（含全局清场代际，用于异步写盘/热更新窗口复核）。 */
export function getAutoDenialSessionGen(sessionId) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return `${globalCleanupGen}:0`;
  return `${globalCleanupGen}:${cleanupGenBySession.get(sidKey) || 0}`;
}

function pruneExpiredTokens(list, now) {
  if (!Array.isArray(list) || !list.length) return [];
  return list.filter((t) => t && t.remaining > 0 && t.expiresAt > now);
}

/** 签发一次性精准 PreToolUse 放行令牌。 */
export function grantOneTimeAutoAllow(
  sessionId,
  toolName,
  toolInput,
  { denialId = null, now = Date.now(), ttlMs = TOKEN_TTL_MS } = {},
) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return { ok: false, fp: null };
  const fp = toolCallFingerprint(toolName, toolInput);
  const existing = pruneExpiredTokens(tokensBySession.get(sidKey), now);
  existing.push({
    denialId: typeof denialId === 'string' && denialId ? denialId : null,
    fp,
    expiresAt: now + Math.max(1000, Number(ttlMs) || TOKEN_TTL_MS),
    remaining: 1,
  });
  while (existing.length > MAX_TOKENS_PER_SESSION) existing.shift();
  tokensBySession.set(sidKey, existing);
  return { ok: true, fp };
}

/** 消费一次性精准放行令牌（命中即焚）。 */
export function consumeOneTimeAutoAllow(sessionId, toolName, toolInput, { now = Date.now() } = {}) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return { matched: false, fp: null };
  const raw = tokensBySession.get(sidKey);
  if (!raw || !raw.length) return { matched: false, fp: null };
  const list = pruneExpiredTokens(raw, now);
  const fp = toolCallFingerprint(toolName, toolInput);
  const idx = list.findIndex((t) => t.fp === fp && t.remaining > 0);
  if (idx < 0) {
    if (list.length) tokensBySession.set(sidKey, list);
    else tokensBySession.delete(sidKey);
    return { matched: false, fp };
  }
  const hit = list[idx];
  hit.remaining -= 1;
  if (hit.remaining <= 0) list.splice(idx, 1);
  if (list.length) tokensBySession.set(sidKey, list);
  else tokensBySession.delete(sidKey);
  return { matched: true, fp, denialId: hit.denialId };
}

/** 按 denialId 精准吊销对应令牌（续跑回合结算/启动前异常回收）。 */
export function revokeAutoAllowByDenialId(sessionId, denialId) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey || typeof denialId !== 'string' || !denialId) return 0;
  const list = tokensBySession.get(sidKey);
  if (!list || !list.length) return 0;
  const kept = list.filter((t) => t.denialId !== denialId);
  const removed = list.length - kept.length;
  if (kept.length) tokensBySession.set(sidKey, kept);
  else tokensBySession.delete(sidKey);
  return removed;
}

/** 吊销某会话全部一次性令牌，并推进该会话清场代际号。 */
export function revokeAutoAllowForSession(sessionId) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return 0;
  bumpSessionCleanupGen(sidKey);
  const list = tokensBySession.get(sidKey);
  tokensBySession.delete(sidKey);
  return Array.isArray(list) ? list.length : 0;
}

function sanitizeIdentifier(value, fallback, maxLen = 64) {
  const clean = String(value || '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, maxLen);
  return clean || fallback;
}

/** 构造服务端权威纯文本续跑指令（仅含清洗后的工具名与调用编号，严禁拼接 toolInput / decisionReason 原文）。 */
export function buildAutoContinuePrompt({ toolName, toolUseId, mode = 'auto' } = {}) {
  const safeTool = sanitizeIdentifier(toolName, 'tool', 64);
  const safeId = sanitizeIdentifier(toolUseId, 'unknown', 64);
  const safeMode = sanitizeIdentifier(mode, 'auto', 32);
  return `用户已在自动模式（${safeMode}）下明确批准放行刚才被拦截的 ${safeTool} 调用（tool_use_id: ${safeId}）。请直接重试该精确操作并继续完成剩余任务。`;
}

/** 检查当前会话针对目标指纹是否命中防死循环熔断。 */
export function checkContinuationCircuitBreaker(sessionId, fp) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return { blocked: false, reason: null, message: null };
  const state = chainBySession.get(sidKey);
  if (!state) return { blocked: false, reason: null, message: null };
  if (fp && state.lastAutoContinuedFp && state.lastAutoContinuedFp === fp) {
    return { blocked: true, reason: 'same_fingerprint', message: CIRCUIT_BREAKER_MESSAGES.same_fingerprint };
  }
  if ((state.chainDepth | 0) >= MAX_AUTO_CONTINUE_CHAIN) {
    return { blocked: true, reason: 'max_chain_depth', message: CIRCUIT_BREAKER_MESSAGES.max_chain_depth };
  }
  return { blocked: false, reason: null, message: null };
}

/** 签发绑定服务端权威 prompt 的一次性续跑票据（先复核熔断上限）。 */
export function issueContinuationTicket(
  sessionId,
  { denialId, fp, toolName, toolUseId, mode = 'auto', now = Date.now(), ttlMs = TOKEN_TTL_MS } = {},
) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey || typeof denialId !== 'string' || !denialId.trim()) {
    return { ok: false, code: 'INVALID_CONTINUATION_TICKET', error: '会话标识或拦截编号无效' };
  }
  const cb = checkContinuationCircuitBreaker(sidKey, fp);
  if (cb.blocked) {
    return { ok: false, code: 'AUTO_CONTINUE_CIRCUIT_OPEN', reason: cb.reason, error: cb.message };
  }
  const prompt = buildAutoContinuePrompt({ toolName, toolUseId, mode });
  const expiresAt = now + Math.max(1000, Number(ttlMs) || TOKEN_TTL_MS);
  const ticket = {
    sessionId: String(sessionId).trim(),
    denialId: denialId.trim(),
    fp: fp || null,
    prompt,
    expiresAt,
  };
  let map = ticketsBySession.get(sidKey);
  if (!map) {
    map = new Map();
    ticketsBySession.set(sidKey, map);
  }
  // 清理该会话已过期票据
  for (const [k, v] of map) {
    if (!v || v.expiresAt <= now) map.delete(k);
  }
  map.set(ticket.denialId, ticket);
  return { ok: true, ticket };
}

/** 只读预检续跑票据（不删除、不递增 chainDepth，用于忙碌检查前的入口合法性校验，避免 409 busy 焚票）。 */
export function peekContinuationTicket(sessionId, denialId, { now = Date.now() } = {}) {
  const sidKey = normalizeSessionKey(sessionId);
  const did = typeof denialId === 'string' ? denialId.trim() : '';
  if (!sidKey || !did) return { ok: false };
  const map = ticketsBySession.get(sidKey);
  if (!map) return { ok: false };
  const ticket = map.get(did);
  if (!ticket || ticket.expiresAt <= now) return { ok: false };
  const cb = checkContinuationCircuitBreaker(sidKey, ticket.fp);
  if (cb.blocked) return { ok: false, circuitOpen: true, reason: cb.reason, error: cb.message };
  return { ok: true, prompt: ticket.prompt, fp: ticket.fp, denialId: ticket.denialId };
}

/** 核销续跑票据（一次性即删，并推进本会话连跑深度与最近指纹）。 */
export function consumeContinuationTicket(sessionId, denialId, { now = Date.now() } = {}) {
  const sidKey = normalizeSessionKey(sessionId);
  const did = typeof denialId === 'string' ? denialId.trim() : '';
  if (!sidKey || !did) return { ok: false };
  const map = ticketsBySession.get(sidKey);
  if (!map) return { ok: false };
  const ticket = map.get(did);
  if (!ticket) return { ok: false };
  map.delete(did);
  if (!map.size) ticketsBySession.delete(sidKey);
  if (ticket.expiresAt <= now) return { ok: false };
  const cb = checkContinuationCircuitBreaker(sidKey, ticket.fp);
  if (cb.blocked) return { ok: false, circuitOpen: true, reason: cb.reason, error: cb.message };
  const prev = chainBySession.get(sidKey) || { chainDepth: 0, lastAutoContinuedFp: null };
  chainBySession.set(sidKey, {
    chainDepth: (prev.chainDepth | 0) + 1,
    lastAutoContinuedFp: ticket.fp || null,
  });
  return { ok: true, prompt: ticket.prompt, fp: ticket.fp, denialId: ticket.denialId };
}

/** 作废某会话全部未核销续跑票据。 */
export function revokeContinuationTicketsForSession(sessionId) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return 0;
  const map = ticketsBySession.get(sidKey);
  ticketsBySession.delete(sidKey);
  return map ? map.size : 0;
}

/** 重置某会话连续自动续跑熔断计数，并推进清场代际号。 */
export function resetContinuationChain(sessionId) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return;
  bumpSessionCleanupGen(sidKey);
  chainBySession.delete(sidKey);
}

/** 全局清空全部令牌、未核销票据与熔断账本（如切换 provider），并递增全局清场代际号。 */
export function revokeAllAutoDenialState() {
  globalCleanupGen += 1;
  tokensBySession.clear();
  ticketsBySession.clear();
  chainBySession.clear();
}

/** 只读检查某会话当前熔断账本（供测试与诊断）。 */
export function getContinuationChainState(sessionId) {
  const sidKey = normalizeSessionKey(sessionId);
  if (!sidKey) return { chainDepth: 0, lastAutoContinuedFp: null };
  const st = chainBySession.get(sidKey);
  return st ? { chainDepth: st.chainDepth | 0, lastAutoContinuedFp: st.lastAutoContinuedFp || null } : { chainDepth: 0, lastAutoContinuedFp: null };
}
