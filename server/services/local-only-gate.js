// r335: 集中式全站路径规范化、绝对 LOCAL_ONLY 远端隔离、动态托管隧道分级策略与四大敏感目录拦截。
import os from 'node:os';
import path from 'node:path';
import {
  getActiveManagedTunnel,
  isAnyTunnelReq,
  isLocalReq,
  isManagedTunnelReq,
  recordAuditEvent,
} from './auth.js';
import { normalizeRequestPath, pathHasDotDotSegment } from '../utils/tunnel-ssh-guard.js';
import {
  PATH_GATE_TIMEOUT_MS,
  REALPATH_TIMED_OUT,
  realpathNative,
  realpathWithinLimit,
  stripWin32LongPrefix,
} from '../utils/safe-path.js';
import { stripLocalWinLongPrefix } from '../utils/artifact-id.js';

// ── 1. 绝对本机专属清单（!isLocalReq 一律 403 LOCAL_ONLY） ────────────────────
const LOCAL_ONLY_ANY_METHOD_PREFIXES = [
  '/api/tunnel',
  '/api/remote-hosts',
  '/api/network',
  '/api/computer-use',
  '/api/media',
  '/api/web-preview',
  '/api/bots',
  '/api/remote-control',
  '/api/managed-browser',
  '/api/prefs/browser',
];

// 本机系统交互（打开外部程序/访达/系统设置/目录选择器/截屏）任意 HTTP 方法一律硬隔离
const LOCAL_ONLY_ANY_METHOD_EXACT = new Set([
  '/api/file/open',
  '/api/files/open',
  '/api/files/reveal',
  '/api/reveal-path',
  '/api/settings/reveal',
  '/api/image/reveal',
  '/api/worktree/reveal',
  '/api/system/open-fda-settings',
  '/api/open-url',
  '/api/pick-directory',
  '/api/projects/probe-dir',
  '/api/screenshot',
]);

const SESSION_BACKUP_REVEAL_RE = /^\/api\/sessions\/[^/]+\/backups\/[^/]+\/reveal$/;
const SESSION_PROVIDER_RE = /^\/api\/sessions\/.+\/provider(?:\/|$)/i;
const SESSION_PROVIDER_RESET_RE = /^\/api\/sessions\/provider-bindings\/reset(?:\/|$)/i;

/**
 * r376: 双轨/三轨 OR 判定请求是否命中会话级服务商绑定或损坏重置端点（大小写不敏感、容忍重复斜杠/尾斜杠与任意查询参数）。
 */
export function isSessionProviderEndpoint(req) {
  const candidates = [];
  if (typeof req?.normalizedPath === 'string' && req.normalizedPath) candidates.push(req.normalizedPath);
  if (typeof req?.literalPath === 'string' && req.literalPath) candidates.push(req.literalPath);
  const raw = typeof req?.path === 'string' && req.path ? req.path : (req?.originalUrl || req?.url || '');
  if (typeof raw === 'string' && raw) candidates.push(raw);
  for (const c of candidates) {
    const p = normalizeGatePath(c);
    if (p && (SESSION_PROVIDER_RE.test(p) || SESSION_PROVIDER_RESET_RE.test(p))) return true;
  }
  return false;
}

function matchPrefix(normPath, prefix) {
  return normPath === prefix || normPath.startsWith(`${prefix}/`);
}

/** 门禁匹配前统一路径规范化：剥查询串、折叠重复斜杠、小写化、去尾斜杠（保留根 `/`）。 */
export function normalizeGatePath(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const qIdx = raw.indexOf('?');
  const pathOnly = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  let p = pathOnly.replace(/\/{2,}/g, '/').toLowerCase();
  if (p.length > 1) p = p.replace(/\/+$/, '') || '/';
  return p;
}

/** 统一非空查询参数判定（彻底封死 qs 解析器差异如 ?force[]=1 / ?fresh= / ?a）。 */
export function hasAnyQueryParam(req) {
  if (!req) return false;
  const rawUrl = typeof req.originalUrl === 'string'
    ? req.originalUrl
    : (typeof req.url === 'string' ? req.url : '');
  const qIdx = rawUrl.indexOf('?');
  if (qIdx >= 0) {
    const hashIdx = rawUrl.indexOf('#', qIdx + 1);
    const rawQuery = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
    if (rawQuery.length > 0) {
      try {
        if (new URLSearchParams(rawQuery).size > 0) return true;
      } catch {
        return true;
      }
    }
  }
  if (req.query && typeof req.query === 'object' && Object.keys(req.query).length > 0) {
    return true;
  }
  return false;
}

const ARTIFACT_READ_SINGLE_HASH_KEYS = Object.freeze(new Set(['projectHash']));
const ARTIFACT_READ_DIFF_KEYS = Object.freeze(new Set(['projectHash', 'from', 'to']));
const ARTIFACT_READ_MEDIA_KEYS = Object.freeze(new Set(['projectHash', 'thumb', 'w']));
const EMPTY_QUERY_KEYS = Object.freeze(new Set());

const ARTIFACT_READ_SINGLE_HASH_PATTERNS = [
  /^\/api\/sessions\/[^/]+\/artifacts$/,
  /^\/api\/sessions\/[^/]+\/artifacts\/comments$/,
  /^\/api\/sessions\/[^/]+\/artifacts\/[^/]+\/versions\/[^/]+$/,
  /^\/api\/sessions\/[^/]+\/file-changes$/,
  /^\/api\/sessions\/[^/]+\/tool-payload\/[^/]+$/,
];
const ARTIFACT_READ_MEDIA_PATTERN = /^\/api\/sessions\/[^/]+\/artifacts\/media\/[^/]+$/;
const ARTIFACT_READ_DIFF_PATTERN = /^\/api\/sessions\/[^/]+\/artifacts\/[^/]+\/diff$/;
const ARTIFACT_WRITE_RESTRICTED_PATTERNS = [
  { method: 'PUT', re: /^\/api\/sessions\/[^/]+\/artifacts\/comments$/ },
  { method: 'PUT', re: /^\/api\/sessions\/[^/]+\/artifacts\/[^/]+\/review$/ },
  { method: 'POST', re: /^\/api\/sessions\/[^/]+\/artifacts\/media$/ },
  { method: 'DELETE', re: /^\/api\/sessions\/[^/]+\/artifacts\/storage$/ },
  { method: 'POST', re: /^\/api\/artifacts\/export$/ },
];

/**
 * r375: 精确原始 query 串单值白名单校验（静/动态受限公网双链路共用）。
 * 拦截空段（?projectHash=a&）、裸键（?projectHash）、重复键、未列入参数、编码键名与嵌套键（不解码直接比对）。
 */
export function validateStrictRawQuery(rawUrlOrReq, allowedKeys, { allowEmpty = true } = {}) {
  const rawUrl = typeof rawUrlOrReq === 'string'
    ? rawUrlOrReq
    : (typeof rawUrlOrReq?.originalUrl === 'string' ? rawUrlOrReq.originalUrl : (rawUrlOrReq?.url || ''));
  const queryObj = (rawUrlOrReq && typeof rawUrlOrReq === 'object') ? rawUrlOrReq.query : null;

  const qIdx = rawUrl.indexOf('?');
  if (qIdx < 0) {
    if (queryObj && typeof queryObj === 'object' && Object.keys(queryObj).length > 0) {
      for (const k of Object.keys(queryObj)) {
        if (!allowedKeys || !allowedKeys.has(k) || typeof queryObj[k] !== 'string') {
          return { ok: false, reason: 'query_obj_mismatch' };
        }
      }
      if (!allowedKeys || allowedKeys.size === 0) return { ok: false, reason: 'disallowed_query' };
      return { ok: true };
    }
    return allowEmpty ? { ok: true } : { ok: false, reason: 'missing_query' };
  }

  const hashIdx = rawUrl.indexOf('#', qIdx + 1);
  const rawQuery = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
  if (rawQuery.length === 0) {
    return { ok: false, reason: 'empty_segment' };
  }
  if (!allowedKeys || allowedKeys.size === 0) {
    return { ok: false, reason: 'disallowed_query' };
  }

  const parts = rawQuery.split('&');
  const seen = new Set();
  for (const seg of parts) {
    if (!seg) return { ok: false, reason: 'empty_segment' };
    const eqIdx = seg.indexOf('=');
    if (eqIdx <= 0) return { ok: false, reason: 'bare_key' };
    const rawKey = seg.slice(0, eqIdx);
    if (!allowedKeys.has(rawKey)) return { ok: false, reason: 'unknown_or_encoded_key' };
    if (seen.has(rawKey)) return { ok: false, reason: 'duplicate_key' };
    seen.add(rawKey);
    if (queryObj && Object.prototype.hasOwnProperty.call(queryObj, rawKey) && typeof queryObj[rawKey] !== 'string') {
      return { ok: false, reason: 'non_string_query' };
    }
  }
  if (queryObj && typeof queryObj === 'object') {
    for (const k of Object.keys(queryObj)) {
      if (!allowedKeys.has(k) || typeof queryObj[k] !== 'string') {
        return { ok: false, reason: 'query_obj_mismatch' };
      }
    }
  }
  return { ok: true };
}

/**
 * 解析产物与 file-changes 只读 GET/HEAD 路径对应的精确允许查询键集合；不匹配返回 null。
 */
export function resolveArtifactReadAllowedQueryKeys(method, rawPath) {
  const m = String(method || 'GET').toUpperCase();
  if (m !== 'GET' && m !== 'HEAD') return null;
  const p = normalizeGatePath(rawPath);
  if (!p) return null;
  if (ARTIFACT_READ_DIFF_PATTERN.test(p)) return ARTIFACT_READ_DIFF_KEYS;
  if (ARTIFACT_READ_MEDIA_PATTERN.test(p)) return ARTIFACT_READ_MEDIA_KEYS;
  for (const re of ARTIFACT_READ_SINGLE_HASH_PATTERNS) {
    if (re.test(p)) return ARTIFACT_READ_SINGLE_HASH_KEYS;
  }
  return null;
}

/**
 * 判断是否命中公网受限态下禁止执行的产物写/清理/导出操作。
 */
export function isRestrictedArtifactWriteEndpoint(method, rawPath) {
  const m = String(method || 'GET').toUpperCase();
  const p = normalizeGatePath(rawPath);
  if (!p) return false;
  for (const rule of ARTIFACT_WRITE_RESTRICTED_PATTERNS) {
    if (rule.method === m && rule.re.test(p)) return true;
  }
  return false;
}

/**
 * 统一检验受限公网访问下的产物与 file-changes 只读 GET/HEAD 精确 query 白名单。
 * 返回 { ok: true } 或 { ok: false, reason }。
 */
export function checkStrictArtifactReadQuery(method, normPath, literalPath, rawUrlOrReq) {
  const allowedNorm = resolveArtifactReadAllowedQueryKeys(method, normPath);
  const allowedLit = literalPath && literalPath !== normPath
    ? resolveArtifactReadAllowedQueryKeys(method, literalPath)
    : null;
  if (!allowedNorm && !allowedLit) return { ok: true };
  if (allowedNorm) {
    const v = validateStrictRawQuery(rawUrlOrReq, allowedNorm, { allowEmpty: true });
    if (!v.ok) return v;
  }
  if (allowedLit) {
    const v = validateStrictRawQuery(rawUrlOrReq, allowedLit, { allowEmpty: true });
    if (!v.ok) return v;
  }
  return { ok: true };
}

export function hasArtifactExportAnyQuery(rawUrlOrReq) {
  return !validateStrictRawQuery(rawUrlOrReq, EMPTY_QUERY_KEYS, { allowEmpty: true }).ok;
}

/**
 * r375 [S1]: 路由级公网受限只读 GET/HEAD 查询参数精确白名单双检（与全局中间件同源，消除独立挂载单点风险）。
 * 违规时写入 403 LOCAL_ONLY 响应并返回 true。
 */
export function rejectTunnelRestrictedReadQuery(req, res, { allowDiffParams = false, allowMediaThumbParams = false } = {}) {
  if (!isTunnelRestrictedReq(req)) return false;
  const allowed = allowDiffParams
    ? ARTIFACT_READ_DIFF_KEYS
    : (allowMediaThumbParams ? ARTIFACT_READ_MEDIA_KEYS : ARTIFACT_READ_SINGLE_HASH_KEYS);
  const v = validateStrictRawQuery(req, allowed, { allowEmpty: true });
  if (v.ok) return false;
  res.setHeader('Cache-Control', 'no-store');
  if (String(req?.method || 'GET').toUpperCase() === 'HEAD') {
    res.status(403).end();
    return true;
  }
  res.status(403).json({
    ok: false,
    code: 'LOCAL_ONLY',
    error: '公网受限访问仅允许携带受限白名单查询参数',
  });
  return true;
}

/**
 * r366: 校验公网受限只读 GET /api/subsession-proposals 的原始查询串：
 * 仅允许空查询（交路由返 400）或单一非重复纯字符串参数 parentSessionId；
 * 出现任意额外键、重复 parentSessionId 或嵌套键（如 parentSessionId[a]）一律拒绝（403 LOCAL_ONLY）。
 */
export function isValidTunnelRestrictedSubsessionProposalQuery(req) {
  if (!req) return false;
  const rawUrl = typeof req.originalUrl === 'string'
    ? req.originalUrl
    : (typeof req.url === 'string' ? req.url : '');
  const qIdx = rawUrl.indexOf('?');
  if (qIdx >= 0) {
    const hashIdx = rawUrl.indexOf('#', qIdx + 1);
    const rawQuery = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
    if (rawQuery.length > 0) {
      let params;
      try {
        params = new URLSearchParams(rawQuery);
      } catch {
        return false;
      }
      let seenParent = 0;
      for (const [k] of params.entries()) {
        if (k !== 'parentSessionId') return false;
        seenParent += 1;
        if (seenParent > 1) return false;
      }
    }
  }
  if (req.query && typeof req.query === 'object') {
    const keys = Object.keys(req.query);
    for (const k of keys) {
      if (k !== 'parentSessionId') return false;
      const v = req.query[k];
      if (typeof v !== 'string') return false;
    }
  }
  return true;
}

function collapseRawReqPath(raw) {
  return normalizeGatePath(raw);
}

/**
 * 双轨/三轨 OR 前缀匹配（纵深防御）：同时检查 `req.normalizedPath`、`req.literalPath` 与折叠多斜杠后的小写 `req.path`，
 * 任一命中 `prefix`（精确相等或 `${prefix}/` 子路径）即为 true，杜绝任意路径变体绕过 `/api` 前置守卫。
 */
export function matchesApiPrefix(req, prefix = '/api') {
  const pref = String(prefix || '/api').toLowerCase().replace(/\/+$/, '') || '/';
  const np = typeof req?.normalizedPath === 'string' ? req.normalizedPath : '';
  if (np && matchPrefix(np, pref)) return true;
  const lp = typeof req?.literalPath === 'string' ? req.literalPath : '';
  if (lp && matchPrefix(lp, pref)) return true;
  const rp = collapseRawReqPath(req?.path || req?.originalUrl || '');
  if (rp && matchPrefix(rp, pref)) return true;
  return false;
}

/** 判定 (method, normPath) 是否属于对全部非本机来源硬隔离的绝对 LOCAL_ONLY 端点。 */
export function isAbsoluteLocalOnlyEndpoint(method, rawPath) {
  const m = String(method || 'GET').toUpperCase();
  const isRead = m === 'GET' || m === 'HEAD';
  const normPath = normalizeGatePath(rawPath);
  if (!normPath) return false;

  for (const pref of LOCAL_ONLY_ANY_METHOD_PREFIXES) {
    if (matchPrefix(normPath, pref)) return true;
  }
  if (
    LOCAL_ONLY_ANY_METHOD_EXACT.has(normPath)
    || SESSION_BACKUP_REVEAL_RE.test(normPath)
    || SESSION_PROVIDER_RE.test(normPath)
    || SESSION_PROVIDER_RESET_RE.test(normPath)
  ) {
    return true;
  }

  if (m === 'POST') {
    if (
      normPath === '/api/restart'
      || normPath === '/api/permissions/request'
      || normPath === '/api/claude-install'
      || normPath === '/api/env-check/install'
      || normPath === '/api/download-update'
      || normPath === '/api/diagnostics/doctor'
      || normPath === '/api/skins/import'
      || normPath === '/api/skins/import-dir'
      || normPath === '/api/skins/import-inline'
      || normPath === '/api/control-feed/refresh'
      || normPath === '/api/control-feed/dismiss'
      || matchPrefix(normPath, '/api/claude-update')
      || matchPrefix(normPath, '/api/update-cleanup')
    ) {
      return true;
    }
  }
  if (m === 'PUT') {
    if (
      normPath === '/api/claude-update-channel'
      || normPath === '/api/claude-active'
      || normPath === '/api/prefs/control-feed'
    ) {
      return true;
    }
  }
  if (isRead && (
    normPath === '/api/diagnostics/local'
    || normPath === '/api/diagnostics/bundle'
    || matchPrefix(normPath, '/api/diagnostics/request-traces')
    || matchPrefix(normPath, '/api/diagnostics/traces')
    || matchPrefix(normPath, '/api/request-traces')
  )) {
    return true;
  }
  if (m === 'DELETE' && (
    matchPrefix(normPath, '/api/diagnostics/request-traces')
    || matchPrefix(normPath, '/api/diagnostics/traces')
    || matchPrefix(normPath, '/api/request-traces')
    || matchPrefix(normPath, '/api/skins')
  )) {
    return true;
  }
  return false;
}

const MCP_PING_RE = /^\/api\/mcp\/[^/]+\/ping$/;

// r353: 公网受限态全方法 403 LOCAL_ONLY 前缀封口清单（段边界匹配）：
// - 生图双前缀（/api/image-providers、/api/image）覆盖全部既有与未来读写/模型/出图/预览端点
// - 归档聚合、市场目录、官方技能、环境检查、进程管理、本地诊断与请求追踪全部隔离至本机
const TUNNEL_RESTRICTED_LOCAL_ONLY_PREFIXES = [
  '/api/image-providers',
  '/api/image',
  '/api/sessions/archived',
  '/api/sessions/batch-archive',
  '/api/sessions/batch-delete',
  '/api/mcp/registry-search',
  '/api/plugins/available',
  '/api/skills/official',
  '/api/env-check',
  '/api/processes',
  '/api/diagnostics/local',
  '/api/diagnostics/request-traces',
  '/api/diagnostics/traces',
  '/api/request-traces',
];

// r353/r377: 公网受限态默认拒绝任意非空查询参数的只读端点（无参走受限脱敏/零外联路径，带参一律 403 LOCAL_ONLY）
const TUNNEL_RESTRICTED_NO_QUERY_EXACT = new Set([
  '/api/provider-quota',
  '/api/mcp',
  '/api/about',
  '/api/control-feed',
  '/api/prefs/control-feed',
  '/api/bootstrap',
]);

/**
 * r353/r360: 判定 (method, rawPath, { hasQuery }) 是否在公网受限访问态下强制拦截为 403 LOCAL_ONLY。
 */
export function isTunnelRestrictedLocalOnly(method, rawPath, { hasQuery = false } = {}) {
  const m = String(method || 'GET').toUpperCase();
  const isRead = m === 'GET' || m === 'HEAD';
  const p = normalizeGatePath(rawPath);
  if (!p) return false;
  if (!isRead && (matchPrefix(p, '/api/mcp') || matchPrefix(p, '/api/mcp-workspace'))) {
    return true;
  }
  if (m === 'DELETE' && matchPrefix(p, '/api/automations')) {
    return true;
  }
  for (const pref of TUNNEL_RESTRICTED_LOCAL_ONLY_PREFIXES) {
    if (matchPrefix(p, pref)) return true;
  }
  if (MCP_PING_RE.test(p)) return true;
  if (hasQuery && TUNNEL_RESTRICTED_NO_QUERY_EXACT.has(p)) return true;
  return false;
}

/**
 * r349 M2: 判定 (method, normPath) 是否为公网受限态下强制锁定 403 LOCAL_ONLY 的只读敏感端点
 * （保留签名兼容既有单测，内部委托 isTunnelRestrictedLocalOnly）。
 */
export function isTunnelRestrictedLocalOnlyRead(method, normPath) {
  const m = String(method || 'GET').toUpperCase();
  if (m !== 'GET' && m !== 'HEAD') return false;
  return isTunnelRestrictedLocalOnly(m, normPath, { hasQuery: false });
}

/**
 * r349 M2: 判断当前请求是否处于公网受限访问态（非本机，且为非 lan-parity 动态托管隧道或静态外置隧道）。
 * 用于驱动 GET /api/settings、MCP 读接口、工作区路径与关于目录的跨端点脱敏与掩码。
 */
export function isTunnelRestrictedRead(req) {
  if (isLocalReq(req)) return false;
  if (isManagedTunnelReq(req)) {
    const mt = getActiveManagedTunnel();
    return !mt || mt.accessProfile !== 'lan-parity';
  }
  if (isAnyTunnelReq(req)) return true;
  return false;
}

/** r361a: 语义化别名（判定来源与受限隧道档位，不区分 HTTP Method），供写路由入口执行公网受限双检。 */
export const isTunnelRestrictedReq = isTunnelRestrictedRead;

// ── 2. 动态托管隧道分级访问策略（lan-parity / standard / readonly-approve） ───
// standard 档非只读接口采用严格 Fail-Closed 显式白名单：
// 仅放行契约 §1.3 规定的常规会话交互、排队/中止/转向、单次审批、附件上传与非配置类会话重命名/置顶；
// 其余一切 POST/PUT/PATCH/DELETE（含钩子、插件、自定义 Provider、模型/缓存/记忆/信任/回滚/进程/偏好配置等）一律 403 TUNNEL_SCOPE_RESTRICTED。
const STANDARD_ALLOWED_NON_READ_EXACT = new Set([
  'POST:/api/login',
  'POST:/api/logout',
  'POST:/api/chat',
  'POST:/api/chat/steer',
  'POST:/api/chat/queue',
  'POST:/api/chat/queue/withdraw',
  'POST:/api/chat/queue/promote',
  'POST:/api/chat/queue/status',
  'POST:/api/chat/title',
  'POST:/api/chat/btw',
  'POST:/api/side-branches',
  'POST:/api/subagents/followup',
  'POST:/api/upload',
  'POST:/api/upload/check',
  'PUT:/api/prefs/custom-titles',
  'PUT:/api/prefs/pinned',
]);

const CHAT_STOP_RE = /^\/api\/chat\/[^/]+\/(?:stop|stop-task|stop-workflow-agent)$/;
const SESSION_ATTACHMENTS_RE = /^\/api\/sessions\/[^/]+\/attachments$/;
const SIDE_BRANCH_PATCH_RE = /^\/api\/side-branches\/[^/]+$/;
const SIDE_BRANCH_SUMMARIZE_RE = /^\/api\/side-branches\/[^/]+\/summarize$/;

const READONLY_APPROVE_READ_EXACT = new Set([
  '/api/health',
  '/api/auth-status',
  '/api/bootstrap',
  '/api/about',
  '/api/model',
  '/api/slash-commands',
  '/api/subscription-usage',
  '/api/provider-quota',
  '/api/files/list',
  '/api/files/read',
  '/api/files/inline-media',
  '/api/files/search',
  '/api/permissions/pending',
  '/api/agents/active',
  '/api/prefs/display-name',
  '/api/prefs/busy-send-mode',
  '/api/prefs/input-predict',
  '/api/control-feed',
  '/api/prefs/control-feed',
]);

const READONLY_APPROVE_READ_PREFIXES = [
  '/api/sessions',
  '/api/side-branches',
  '/api/projects',
  '/api/search',
  '/api/file-changes',
  '/api/checkpoints',
  '/api/usage',
  '/api/artifacts',
];

const CHAT_STREAM_RE = /^\/api\/chat\/[^/]+\/stream$/;
const PERM_RESPOND_RE = /^\/api\/permissions\/respond\/[^/]+$/;

/**
 * 单路径策略判定内部实现。
 */
function evaluateSingleManagedTunnelPath(profile, m, isRead, rawTargetPath, { hasQuery = false } = {}) {
  const targetPath = normalizeGatePath(rawTargetPath);
  // 基础认证与健康检查永远放行
  if (
    (isRead && (targetPath === '/api/health' || targetPath === '/api/auth-status'))
    || (m === 'POST' && (targetPath === '/api/login' || targetPath === '/api/logout'))
  ) {
    return { allowed: true };
  }

  // 非 /api 的静态前端资源由外层处理，这里只约束 /api 与 /api/*
  if (!matchPrefix(targetPath, '/api')) {
    return { allowed: true };
  }

  if (profile === 'lan-parity') {
    return { allowed: true };
  }

  if (profile === 'standard') {
    if (matchPrefix(targetPath, '/api/subsession-proposals')) {
      if (m === 'GET' && targetPath === '/api/subsession-proposals') return { allowed: true };
      return {
        allowed: false,
        code: 'LOCAL_ONLY',
        error: '该功能仅限电脑本机操作，远程访问已拦截',
      };
    }
    if (matchPrefix(targetPath, '/api/projects/probe-dir') || isTunnelRestrictedLocalOnly(m, targetPath, { hasQuery })) {
      return {
        allowed: false,
        code: 'LOCAL_ONLY',
        error: '该功能仅限电脑本机操作，远程访问已拦截',
      };
    }
    if (isRead || m === 'OPTIONS') {
      return { allowed: true };
    }
    if (STANDARD_ALLOWED_NON_READ_EXACT.has(`${m}:${targetPath}`)) {
      return { allowed: true };
    }
    if (
      (m === 'POST' && (PERM_RESPOND_RE.test(targetPath) || CHAT_STOP_RE.test(targetPath) || SESSION_ATTACHMENTS_RE.test(targetPath) || SIDE_BRANCH_SUMMARIZE_RE.test(targetPath)))
      || (m === 'PATCH' && SIDE_BRANCH_PATCH_RE.test(targetPath))
    ) {
      return { allowed: true };
    }
    return {
      allowed: false,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式（standard）仅允许对话交互、单次审批与只读浏览，禁止执行此修改操作',
    };
  }

  if (profile === 'readonly-approve') {
    if (matchPrefix(targetPath, '/api/subsession-proposals')) {
      if (m === 'GET' && targetPath === '/api/subsession-proposals') return { allowed: true };
      return {
        allowed: false,
        code: 'LOCAL_ONLY',
        error: '该功能仅限电脑本机操作，远程访问已拦截',
      };
    }
    if (matchPrefix(targetPath, '/api/projects/probe-dir') || isTunnelRestrictedLocalOnly(m, targetPath, { hasQuery })) {
      return {
        allowed: false,
        code: 'LOCAL_ONLY',
        error: '该功能仅限电脑本机操作，远程访问已拦截',
      };
    }
    if (isRead) {
      if (READONLY_APPROVE_READ_EXACT.has(targetPath)) return { allowed: true };
      for (const pref of READONLY_APPROVE_READ_PREFIXES) {
        if (matchPrefix(targetPath, pref)) return { allowed: true };
      }
      if (CHAT_STREAM_RE.test(targetPath)) return { allowed: true };
    }
    if (m === 'POST' && PERM_RESPOND_RE.test(targetPath)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式（仅只读观摩 + 审批）不允许执行此操作',
    };
  }

  // 未知策略 Fail-Closed
  return {
    allowed: false,
    code: 'TUNNEL_SCOPE_RESTRICTED',
    error: '当前公网访问模式禁止此操作',
  };
}

/**
 * 纯策略判定（供中间件与白盒单测共用）：
 * 对受限正向白名单（standard / readonly-approve）实行双轨 AND 放行：
 * `normPath` 与 `literalPath` 均须通过白名单且均不得含 `..` 段（并与上游 `hasDotDotSegment` 构成双保险），彻底封堵 `%2e%2e` / `%3f` 截断穿透。
 */
export function evaluateManagedTunnelPolicy(
  accessProfile,
  method,
  rawNormPath,
  rawLiteralPath = rawNormPath,
  { hasDotDotSegment = false, hasQuery = false, rawUrl = null, query = null } = {},
) {
  const m = String(method || 'GET').toUpperCase();
  const isRead = m === 'GET' || m === 'HEAD';
  const profile = accessProfile || 'lan-parity';
  const rawLit = typeof rawLiteralPath === 'string' && rawLiteralPath ? rawLiteralPath : rawNormPath;
  const normPath = normalizeGatePath(rawNormPath);
  const lit = normalizeGatePath(rawLit);

  if (profile === 'lan-parity') {
    return { allowed: true };
  }

  // 受限白名单档位严禁携带任何 '..' 相对路径段（无论上游标记、normPath 还是 literalPath）
  if (
    (matchPrefix(normPath, '/api') || matchPrefix(lit, '/api'))
    && (hasDotDotSegment === true || pathHasDotDotSegment(rawNormPath) || pathHasDotDotSegment(rawLit) || pathHasDotDotSegment(normPath) || pathHasDotDotSegment(lit))
  ) {
    return {
      allowed: false,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式禁止包含相对路径跳转的 API 请求',
    };
  }

  const vNorm = evaluateSingleManagedTunnelPath(profile, m, isRead, normPath, { hasQuery });
  if (!vNorm.allowed) return vNorm;
  if (lit !== normPath) {
    const vLit = evaluateSingleManagedTunnelPath(profile, m, isRead, lit, { hasQuery });
    if (!vLit.allowed) return vLit;
  }

  // r375: 全部产物及 file-changes 只读 GET/HEAD 端点执行精确原始 query 白名单校验
  if (isRead && (rawUrl !== null || query !== null)) {
    const urlStr = typeof rawUrl === 'string' ? rawUrl : (typeof rawNormPath === 'string' ? rawNormPath : '');
    const qCheck = checkStrictArtifactReadQuery(m, normPath, lit, { originalUrl: urlStr, query });
    if (!qCheck.ok) {
      return {
        allowed: false,
        code: 'TUNNEL_SCOPE_RESTRICTED',
        error: '当前公网访问模式仅允许携带受限白名单查询参数',
      };
    }
  }
  return { allowed: true };
}

// ── 3. Body 级细粒度策略守卫（位于 express.json() 之后，路由入口首位） ──────

const STANDARD_SAFE_PERMISSION_MODES = new Set([undefined, null, '', 'default', 'plan']);

/** 纯判定：在动态托管 standard 档下，把任何非安全历史/活会话 permissionMode 强制收紧为 'default'。 */
export function resolveStandardSafePermissionMode(accessProfile, mode) {
  if (accessProfile !== 'standard') return mode;
  if (STANDARD_SAFE_PERMISSION_MODES.has(mode)) return mode || 'default';
  return 'default';
}

/** 请求级封装：当请求来自活跃动态托管隧道 standard 档时，禁止继承非安全 permissionMode。 */
export function clampStandardPermissionMode(req, mode) {
  if (!isManagedTunnelReq(req)) return mode;
  const mt = getActiveManagedTunnel();
  if (!mt) return mode;
  return resolveStandardSafePermissionMode(mt.accessProfile, mode);
}

/** 判断当前请求是否处于活跃动态托管隧道的 standard 档（供内部回合透传守卫标记）。 */
export function isStandardManagedTunnelReq(req) {
  if (!isManagedTunnelReq(req)) return false;
  const mt = getActiveManagedTunnel();
  return Boolean(mt && mt.accessProfile === 'standard');
}

/** 纯判定：目标活跃会话槽在指定公网策略下是否允许继续注入/执行（standard 档禁高权限槽，覆盖 guiMode/permissionMode/effectiveMode/sdkMode）。 */
export function isActiveSlotAllowedUnderScope(accessProfile, slot) {
  if (accessProfile !== 'standard' || !slot) return true;
  for (const m of [slot.guiMode, slot.permissionMode, slot.effectiveMode, slot.sdkMode]) {
    if (!STANDARD_SAFE_PERMISSION_MODES.has(m)) return false;
  }
  return true;
}

/**
 * 检查动态托管 standard 档请求是否试图向活跃的高权限会话槽（bypassPermissions/auto/dontAsk/acceptEdits）
 * 注入消息（steer / queue / promote）。命中直接返回 403 TUNNEL_SCOPE_RESTRICTED 并写审计。
 */
export function checkActiveSlotStandardScope(req, res, slot) {
  if (!isManagedTunnelReq(req) || !slot) return true;
  const mt = getActiveManagedTunnel();
  if (!mt) return true;
  if (mt.accessProfile === 'readonly-approve') {
    res.setHeader('Cache-Control', 'no-store');
    recordAuditEvent({ event: 'scope_restricted', source: 'tunnel', req, detail: `${req.method} ${req.normalizedPath || req.originalUrl}` });
    res.status(403).json({
      ok: false,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式（只读观摩 + 审批）不允许向会话发送消息',
    });
    return false;
  }
  if (!isActiveSlotAllowedUnderScope(mt.accessProfile, slot)) {
    res.setHeader('Cache-Control', 'no-store');
    recordAuditEvent({
      event: 'scope_restricted',
      source: 'tunnel',
      req,
      detail: `禁止在 standard 模式下向高权限活跃会话注入消息 (guiMode=${String(slot.guiMode || '')}, permissionMode=${String(slot.permissionMode || '')})`,
    });
    res.status(403).json({
      ok: false,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式（standard）禁止向高权限活跃会话注入或继续执行消息',
    });
    return false;
  }
  return true;
}

/** 判定当前审批请求是否受动态托管受限策略（standard / readonly-approve）约束，需将 ExitPlanMode 获批后模式钳制为 default。 */
export function shouldClampPlanExitToDefault(req) {
  if (!isManagedTunnelReq(req)) return false;
  const mt = getActiveManagedTunnel();
  if (!mt) return false;
  return mt.accessProfile === 'standard' || mt.accessProfile === 'readonly-approve';
}

/** 纯判定：ExitPlanMode 获批后的目标权限档（受限时钳制 'default'，否则沿用 'acceptEdits'）。 */
export function resolveExitPlanApprovedMode(clampToDefault) {
  return clampToDefault === true ? 'default' : 'acceptEdits';
}

/** 清理登录失败限速表：先清过期，满额时优先淘汰未锁定/已解锁 IP；全锁定则淘汰最快到期条目，防随机 IP 泛洪挤出活跃锁定。 */
export function pruneLoginFailsMap(map, {
  now = Date.now(),
  maxEntries = 1024,
  idleTtlMs = 15 * 60_000,
} = {}) {
  for (const [k, r] of map.entries()) {
    const expired = !(r.until > now) && (now - (r.lastFailAt || 0) >= idleTtlMs);
    if (expired) map.delete(k);
  }
  if (map.size >= maxEntries) {
    for (const [k, r] of map.entries()) {
      if (map.size < maxEntries) break;
      if (!(r.until > now)) map.delete(k);
    }
  }
  while (map.size >= maxEntries) {
    let earliestKey;
    let earliestUntil = Infinity;
    for (const [k, r] of map.entries()) {
      const u = Number.isFinite(r?.until) ? r.until : 0;
      if (earliestKey === undefined || u < earliestUntil) {
        earliestUntil = u;
        earliestKey = k;
      }
    }
    if (earliestKey === undefined) break;
    map.delete(earliestKey);
  }
}

const SIDE_BRANCH_PROMOTE_RE = /^\/api\/side-branches\/[^/]+\/promote$/;

/**
 * r345 / r365: 集中执行公网托管隧道对支线会话 4 类写操作（create / patch / summarize / promote）的分级策略：
 * - lan-parity：与本机一致；
 * - readonly-approve：仅放行 GET/HEAD，4 类写操作（create / patch / summarize / promote）一律 403 TUNNEL_SCOPE_RESTRICTED；
 * - standard：
 *   - promote：禁止升格（403 TUNNEL_SCOPE_RESTRICTED）；
 *   - create：入口前置放行；解析后显式传 noTools: false 拒 403，省略 noTools 返回 forceNoTools: true；
 *   - patch：入口前置放行；解析与锁内显式传 noTools: false 一律拒 403；
 *   - summarize：放行。
 */
export function enforceSideBranchTunnelPolicy(
  req,
  { action = null, currentBranch = null, patchBody = null, createBody = null } = {},
) {
  if (!isManagedTunnelReq(req)) return { allowed: true };
  const mt = getActiveManagedTunnel();
  const profile = mt?.accessProfile || 'lan-parity';
  if (profile === 'lan-parity') return { allowed: true };
  const m = String(req?.method || 'GET').toUpperCase();
  const normPath = normalizeGatePath(req?.normalizedPath || req?.path || req?.originalUrl || '');
  const resolvedAction = action || (
    SIDE_BRANCH_PROMOTE_RE.test(normPath)
      ? 'promote'
      : (patchBody ? 'patch' : (createBody ? 'create' : null))
  );

  if (profile === 'readonly-approve') {
    if (!resolvedAction && (m === 'GET' || m === 'HEAD')) return { allowed: true };
    recordAuditEvent({
      event: 'scope_restricted',
      source: 'tunnel',
      req,
      detail: `readonly-approve 禁止支线写操作 ${resolvedAction || m} ${normPath}`,
    });
    return {
      allowed: false,
      status: 403,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式（仅只读观摩 + 审批）不允许执行支线修改操作',
    };
  }

  if (profile === 'standard') {
    if (resolvedAction === 'promote' || SIDE_BRANCH_PROMOTE_RE.test(normPath)) {
      recordAuditEvent({
        event: 'scope_restricted',
        source: 'tunnel',
        req,
        detail: `standard 模式禁止将支线升格为独立主会话 ${normPath}`,
      });
      return {
        allowed: false,
        status: 403,
        code: 'TUNNEL_SCOPE_RESTRICTED',
        error: '当前公网访问模式（standard）禁止将支线升格为独立主会话',
      };
    }

    if (resolvedAction === 'create') {
      if (createBody && typeof createBody === 'object') {
        if (createBody.noTools === false) {
          recordAuditEvent({
            event: 'scope_restricted',
            source: 'tunnel',
            req,
            detail: 'standard 模式禁止显式传入 noTools: false 创建完整工具支线',
          });
          return {
            allowed: false,
            status: 403,
            code: 'TUNNEL_SCOPE_RESTRICTED',
            error: '当前公网访问模式（standard）创建支线仅允许「仅对话（零工具）」模式，禁止开启完整工具',
          };
        }
        if (createBody.noTools === undefined) {
          return { allowed: true, forceNoTools: true };
        }
      }
      return { allowed: true };
    }

    if (resolvedAction === 'patch') {
      if (patchBody && typeof patchBody === 'object' && patchBody.noTools === false) {
        const sidHint = String(currentBranch?.sessionId || '').slice(0, 12);
        recordAuditEvent({
          event: 'scope_restricted',
          source: 'tunnel',
          req,
          detail: `standard 模式禁止将支线 ${sidHint || '(unknown)'} 的 noTools 设为 false`,
        });
        return {
          allowed: false,
          status: 403,
          code: 'TUNNEL_SCOPE_RESTRICTED',
          error: '当前公网访问模式（standard）禁止将支线从「仅对话（零工具）」放宽为完整工具',
        };
      }
      return { allowed: true };
    }

    if (resolvedAction === 'summarize') {
      return { allowed: true };
    }

    if (resolvedAction === null) {
      if (patchBody?.noTools === false) {
        recordAuditEvent({
          event: 'scope_restricted',
          source: 'tunnel',
          req,
          detail: `standard 模式禁止将支线 ${String(currentBranch?.sessionId || '').slice(0, 12)} 的 noTools 设为 false`,
        });
        return {
          allowed: false,
          status: 403,
          code: 'TUNNEL_SCOPE_RESTRICTED',
          error: '当前公网访问模式（standard）禁止将支线从「仅对话（零工具）」放宽为完整工具',
        };
      }
      return { allowed: true };
    }

    recordAuditEvent({
      event: 'scope_restricted',
      source: 'tunnel',
      req,
      detail: `standard 模式拒绝未声明的支线写操作 action=${String(resolvedAction).slice(0, 32)}`,
    });
    return {
      allowed: false,
      status: 403,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式（standard）禁止此支线操作',
    };
  }

  return {
    allowed: false,
    status: 403,
    code: 'TUNNEL_SCOPE_RESTRICTED',
    error: '当前公网访问模式禁止此操作',
  };
}

/** 检查 POST /api/chat、/chat/queue、/chat/queue/promote、/chat/steer、/subagents/followup 的 permissionMode 提权。 */
export function checkChatScopeBody(req, res) {
  if (!isManagedTunnelReq(req)) return true;
  const mt = getActiveManagedTunnel();
  if (!mt) return true;
  if (mt.accessProfile === 'readonly-approve') {
    res.setHeader('Cache-Control', 'no-store');
    recordAuditEvent({ event: 'scope_restricted', source: 'tunnel', req, detail: `${req.method} ${req.normalizedPath || req.originalUrl}` });
    res.status(403).json({
      ok: false,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式（只读观摩 + 审批）不允许发送对话消息',
    });
    return false;
  }
  if (mt.accessProfile === 'standard') {
    const pm = req.body?.permissionMode;
    if (!STANDARD_SAFE_PERMISSION_MODES.has(pm)) {
      res.setHeader('Cache-Control', 'no-store');
      recordAuditEvent({
        event: 'scope_restricted',
        source: 'tunnel',
        req,
        detail: `禁止在 standard 模式下指定放宽权限档位 permissionMode=${String(pm).slice(0, 32)}`,
      });
      res.status(403).json({
        ok: false,
        code: 'TUNNEL_SCOPE_RESTRICTED',
        error: '当前公网访问模式（standard）禁止放宽会话权限档位',
      });
      return false;
    }
  }
  return true;
}

function hasNonEmptyUpdatedPermissions(val) {
  if (val === undefined || val === null) return false;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  if (typeof val === 'string') return val.trim().length > 0;
  return Boolean(val);
}

// readonly-approve 模式下 updatedInput 仅允许 AskUserQuestion 问答类安全字段，禁止借此篡改 Bash/Write/Edit 等工具入参
const READONLY_SAFE_UPDATED_INPUT_KEYS = new Set(['questions', 'answers', 'annotations']);

export function isReadonlySafeUpdatedInput(val) {
  if (val === undefined || val === null) return true;
  if (typeof val !== 'object' || Array.isArray(val)) return false;
  const keys = Object.keys(val);
  for (const k of keys) {
    if (!READONLY_SAFE_UPDATED_INPUT_KEYS.has(k)) return false;
  }
  return true;
}

/** 检查 POST /api/permissions/respond/:id 的审批持久化规则写入、子代理越权字段与只读档入参篡改。 */
export function checkPermissionRespondScopeBody(req, res) {
  if (!isManagedTunnelReq(req)) return true;
  const mt = getActiveManagedTunnel();
  if (!mt) return true;
  const body = req.body || {};
  if (mt.accessProfile === 'standard') {
    const blocked = body.always === true
      || body.authorizeDir === 'permanent'
      || hasNonEmptyUpdatedPermissions(body.updatedPermissions)
      || body.sessionBypassSubagent === true;
    if (blocked) {
      res.setHeader('Cache-Control', 'no-store');
      recordAuditEvent({
        event: 'scope_restricted',
        source: 'tunnel',
        req,
        detail: body.sessionBypassSubagent === true
          ? '禁止在 standard 模式下启用子代理本会话免询问'
          : '禁止在 standard 模式下经公网写入永久审批规则',
      });
      res.status(403).json({
        ok: false,
        code: 'TUNNEL_SCOPE_RESTRICTED',
        error: body.sessionBypassSubagent === true
          ? '当前公网访问模式（standard）仅允许单次审批，禁止启用子代理本会话免询问'
          : '当前公网访问模式（standard）仅允许单次审批，禁止持久化写入权限规则',
      });
      return false;
    }
  } else if (mt.accessProfile === 'readonly-approve') {
    const hasAuthDir = body.authorizeDir !== undefined && body.authorizeDir !== null && body.authorizeDir !== '';
    const unsafeUpdatedInput = !isReadonlySafeUpdatedInput(body.updatedInput);
    const hasSubagentModelOverride = body.subagentModel !== undefined;
    const blocked = body.always === true
      || hasAuthDir
      || hasNonEmptyUpdatedPermissions(body.updatedPermissions)
      || unsafeUpdatedInput
      || body.sessionBypassSubagent === true
      || hasSubagentModelOverride;
    if (blocked) {
      res.setHeader('Cache-Control', 'no-store');
      recordAuditEvent({
        event: 'scope_restricted',
        source: 'tunnel',
        req,
        detail: unsafeUpdatedInput
          ? '禁止在 readonly-approve 模式下经 updatedInput 修改工具入参'
          : (hasSubagentModelOverride || body.sessionBypassSubagent === true
            ? '禁止在 readonly-approve 模式下修改子代理模型或开启免询问'
            : '禁止在 readonly-approve 模式下持久化审批或扩展目录授权'),
      });
      res.status(403).json({
        ok: false,
        code: 'TUNNEL_SCOPE_RESTRICTED',
        error: unsafeUpdatedInput
          ? '当前公网访问模式（只读观摩 + 审批）禁止篡改工具执行入参，仅允许单次放行/拒绝或问答回复'
          : (hasSubagentModelOverride || body.sessionBypassSubagent === true
            ? '当前公网访问模式（只读观摩 + 审批）仅允许单次批准或无意见拒绝，禁止修改子代理模型或开启免询问'
            : '当前公网访问模式（只读观摩 + 审批）仅允许单次放行/拒绝，禁止持久化规则或授权目录'),
      });
      return false;
    }
  }
  return true;
}

/**
 * r344: 仅对 kind === 'subagent_spawn' 卡片在 nonce 校验通过后调用。
 * 动态托管隧道 readonly-approve 模式下禁止携带非空或非字符串 reason（防向主会话注入指令），
 * 零影响 PlanReviewCard 取消与 AskQuestionCard 跳过等既有卡片的默认 reason。
 */
export function checkSubagentReadonlyReasonScope(req, res) {
  if (!isManagedTunnelReq(req)) return true;
  const mt = getActiveManagedTunnel();
  if (!mt || mt.accessProfile !== 'readonly-approve') return true;
  const reason = req.body?.reason;
  const forbidden = (typeof reason === 'string' && reason.trim().length > 0)
    || (reason !== undefined && reason !== null && typeof reason !== 'string');
  if (forbidden) {
    res.setHeader('Cache-Control', 'no-store');
    recordAuditEvent({
      event: 'scope_restricted',
      source: 'tunnel',
      req,
      detail: '禁止在 readonly-approve 模式下经子代理审批 reason 注入拒绝修改意见',
    });
    res.status(403).json({
      ok: false,
      code: 'TUNNEL_SCOPE_RESTRICTED',
      error: '当前公网访问模式（只读观摩 + 审批）禁止在子代理审批中附带拒绝修改意见',
    });
    return false;
  }
  return true;
}

// ── 4. 应用级 Express 中间件 ─────────────────────────────────────────────────

/** 挂载在所有门禁最前：强制校验原始 request-target 并写入 req.normalizedPath 与 req.literalPath（单次逐段解码）。 */
export function pathNormalizationMiddleware(req, res, next) {
  const rawTarget = typeof req.originalUrl === 'string' ? req.originalUrl : req.url;
  const parsed = normalizeRequestPath(rawTarget);
  if (!parsed.ok) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(400).json({ ok: false, code: parsed.code, error: parsed.error });
  }
  req.normalizedPath = parsed.normPath;
  req.literalPath = parsed.literalPath;
  req.hasDotDotSegment = parsed.hasDotDotSegment;
  return next();
}

/** 挂载在 authMiddleware 之后：执行绝对 LOCAL_ONLY（双轨 OR 拦截）、公网终端隔离与动态托管分级策略（双轨 AND 放行）。 */
export function localOnlyAndScopeGateMiddleware(req, res, next) {
  if (isLocalReq(req)) return next();

  let normPath = req.normalizedPath;
  let literalPath = req.literalPath;
  if (!normPath || !literalPath) {
    const parsed = normalizeRequestPath(req.originalUrl || req.url);
    normPath = normPath || parsed.normPath || '/';
    literalPath = literalPath || parsed.literalPath || normPath;
  }
  const rawNormPath = normPath;
  const rawLiteralPath = literalPath;
  normPath = normalizeGatePath(rawNormPath) || '/';
  literalPath = normalizeGatePath(rawLiteralPath) || normPath;
  const source = isAnyTunnelReq(req) ? 'tunnel' : 'lan';
  const hasQuery = hasAnyQueryParam(req);

  // 黑名单 / 绝对 LOCAL_ONLY 路由：双轨 OR 拦截（normalizedPath 或 literalPath 任一命中即拒 403）
  if (
    isAbsoluteLocalOnlyEndpoint(req.method, normPath)
    || (literalPath !== normPath && isAbsoluteLocalOnlyEndpoint(req.method, literalPath))
  ) {
    const isBrowserPrefs = matchPrefix(normPath, '/api/prefs/browser') || matchPrefix(literalPath, '/api/prefs/browser');
    if (isBrowserPrefs) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }
    recordAuditEvent({
      event: 'local_only_blocked',
      source,
      req,
      detail: `${req.method} ${normPath}`,
    });
    const isWebPreview = matchPrefix(normPath, '/api/web-preview') || matchPrefix(literalPath, '/api/web-preview');
    const isMb = matchPrefix(normPath, '/api/managed-browser') || matchPrefix(literalPath, '/api/managed-browser');
    return res.status(403).json({
      ok: false,
      code: isWebPreview ? 'PREVIEW_LOCAL_ONLY' : (isMb ? 'MB_LOCAL_ONLY' : 'LOCAL_ONLY'),
      error: isWebPreview
        ? '本地网页预览仅限电脑本机回环访问，远程或隧道访问已拦截'
        : '该功能仅限电脑本机操作，远程访问已拦截',
    });
  }

  if (isAnyTunnelReq(req) && (matchPrefix(normPath, '/api/terminal') || matchPrefix(literalPath, '/api/terminal'))) {
    res.setHeader('Cache-Control', 'no-store');
    recordAuditEvent({
      event: 'local_only_blocked',
      source: 'tunnel',
      req,
      detail: `${req.method} ${normPath}`,
    });
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '公网隧道访问不支持内置终端，仅限电脑本机使用',
    });
  }

  if (isTunnelRestrictedRead(req) && (
    matchPrefix(normPath, '/api/subsession-proposals')
    || matchPrefix(literalPath, '/api/subsession-proposals')
  )) {
    const methodUp = String(req.method || '').toUpperCase();
    const validSubsessionRead = methodUp === 'GET'
      && req.hasDotDotSegment !== true
      && normPath === '/api/subsession-proposals'
      && literalPath === '/api/subsession-proposals'
      && isValidTunnelRestrictedSubsessionProposalQuery(req);
    if (!validSubsessionRead) {
      res.setHeader('Cache-Control', 'no-store');
      recordAuditEvent({
        event: 'local_only_blocked',
        source: 'tunnel',
        req,
        detail: `${req.method} ${normPath}`,
      });
      return res.status(403).json({
        ok: false,
        code: 'LOCAL_ONLY',
        error: '该功能仅限电脑本机操作，公网受限访问已拦截',
      });
    }
  }

  if (isTunnelRestrictedRead(req) && (
    isTunnelRestrictedLocalOnly(req.method, normPath, { hasQuery })
    || (literalPath !== normPath && isTunnelRestrictedLocalOnly(req.method, literalPath, { hasQuery }))
  )) {
    res.setHeader('Cache-Control', 'no-store');
    recordAuditEvent({
      event: 'local_only_blocked',
      source: 'tunnel',
      req,
      detail: `${req.method} ${normPath}`,
    });
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，公网受限访问已拦截',
    });
  }

  if (isManagedTunnelReq(req)) {
    const mt = getActiveManagedTunnel();
    const verdict = evaluateManagedTunnelPolicy(
      mt?.accessProfile || 'lan-parity',
      req.method,
      rawNormPath,
      rawLiteralPath,
      {
        hasDotDotSegment: req.hasDotDotSegment === true,
        hasQuery,
        rawUrl: typeof req.originalUrl === 'string' ? req.originalUrl : req.url,
        query: req.query,
      },
    );
    if (!verdict.allowed) {
      res.setHeader('Cache-Control', 'no-store');
      recordAuditEvent({
        event: 'scope_restricted',
        source: 'tunnel',
        req,
        detail: `${req.method} ${normPath} (${mt?.accessProfile || 'unknown'})`,
      });
      return res.status(403).json({
        ok: false,
        code: verdict.code,
        error: verdict.error,
      });
    }
  } else if (isTunnelRestrictedRead(req)) {
    // 静态外置隧道：POST /api/fork 与写/清理/导出及非白名单只读 query 均拦 403 LOCAL_ONLY
    const isStaticForkWrite = String(req.method || '').toUpperCase() === 'POST'
      && (normPath === '/api/fork' || literalPath === '/api/fork');
    const blockedWrite = isStaticForkWrite
      || isRestrictedArtifactWriteEndpoint(req.method, normPath)
      || (literalPath !== normPath && isRestrictedArtifactWriteEndpoint(req.method, literalPath));
    const qCheck = blockedWrite
      ? { ok: false, reason: isStaticForkWrite ? 'fork_restricted' : 'restricted_write' }
      : checkStrictArtifactReadQuery(req.method, normPath, literalPath, req);
    if (blockedWrite || !qCheck.ok) {
      res.setHeader('Cache-Control', 'no-store');
      recordAuditEvent({
        event: 'local_only_blocked',
        source: 'tunnel',
        req,
        detail: `${req.method} ${normPath} (${qCheck.reason || 'restricted'})`,
      });
      return res.status(403).json({
        ok: false,
        code: 'LOCAL_ONLY',
        error: blockedWrite
          ? '该功能仅限电脑本机操作，公网受限访问已拦截'
          : '公网受限访问仅允许携带受限白名单查询参数',
      });
    }
  }

  return next();
}

// ── 5. 四大敏感目录整目录隔离（非本机直访拦截 + 列/搜剪枝） ──────────────────

export const REMOTE_SENSITIVE_HOME_DIRS = Object.freeze(['.claude-gui', '.ssh', '.gnupg', '.aws']);
const REMOTE_SENSITIVE_HOME_DIR_SET = new Set(REMOTE_SENSITIVE_HOME_DIRS);

function expandMacAliases(p, platform) {
  if (!p) return [];
  const out = [p];
  if (platform !== 'darwin') return out;
  const low = p.toLowerCase();
  if (low === '/private/var' || low.startsWith('/private/var/')) out.push(p.slice('/private'.length));
  else if (low === '/var' || low.startsWith('/var/')) out.push(`/private${p}`);
  else if (low === '/private/tmp' || low.startsWith('/private/tmp/')) out.push(p.slice('/private'.length));
  else if (low === '/tmp' || low.startsWith('/tmp/')) out.push(`/private${p}`);
  return out;
}

function normalizeForSensitiveMatch(rawPath, platform) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  const stripped = stripLocalWinLongPrefix(rawPath).path;
  const clean = platform === 'win32' ? stripWin32LongPrefix(stripped) : stripped;
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pMod.resolve(clean).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const segs = resolved.split('/').map((seg, i) => {
    if (seg === '' || seg === '.' || seg === '..' || (i === 0 && /^[A-Za-z]:$/.test(seg))) return seg;
    return platform === 'win32' ? seg.replace(/[. ]+$/g, '') : seg;
  });
  const joined = segs.join('/') || '/';
  return platform === 'linux' ? joined : joined.toLowerCase();
}

function matchSensitiveAgainstHomeRoots(candidateNorm, homeRootsNorm, platform) {
  if (!candidateNorm) return false;
  const candAliases = expandMacAliases(candidateNorm, platform);
  for (const cand of candAliases) {
    for (const root of homeRootsNorm) {
      const prefix = root.endsWith('/') ? root : `${root}/`;
      if (!cand.startsWith(prefix)) continue;
      const rel = cand.slice(prefix.length);
      if (!rel) continue;
      const firstSeg = rel.split('/')[0].toLowerCase();
      if (REMOTE_SENSITIVE_HOME_DIR_SET.has(firstSeg)) return true;
    }
  }
  return false;
}

async function resolveBestEffortPath(rawPath, {
  platform = process.platform,
  realpathFn = realpathNative,
  timeoutMs = PATH_GATE_TIMEOUT_MS,
} = {}) {
  const pMod = platform === 'win32' ? path.win32 : path.posix;
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const base = platform === 'win32' ? stripWin32LongPrefix(stripLocalWinLongPrefix(rawPath).path) : rawPath;
  let cur = pMod.resolve(base);
  const tail = [];
  for (;;) {
    const rem = deadline - Date.now();
    if (rem <= 0) return REALPATH_TIMED_OUT;
    const res = await realpathWithinLimit(realpathFn, cur, rem);
    if (res === REALPATH_TIMED_OUT) return REALPATH_TIMED_OUT;
    if (typeof res === 'string' && res) {
      const realBase = platform === 'win32' ? stripWin32LongPrefix(res) : res;
      return tail.length ? pMod.join(realBase, ...tail.reverse()) : realBase;
    }
    const parent = pMod.dirname(cur);
    if (parent === cur) return base;
    tail.push(cur.slice(parent.length).replace(/^[/\\]+/, ''));
    cur = parent;
  }
}

/**
 * 判断目标路径（含不存在路径的最近已存在真实父目录、软链与大小写别名）是否落入
 * ~/.claude-gui/、~/.ssh/、~/.gnupg/、~/.aws/ 四个敏感目录子树。
 * 超时按 Fail-Closed 返回 true。
 */
export async function isRemoteSensitiveHomePath(rawPath, resolvedPath = null, {
  home = os.homedir(),
  platform = process.platform,
  realpathFn = realpathNative,
  timeoutMs = PATH_GATE_TIMEOUT_MS,
} = {}) {
  const candidates = [];
  if (typeof rawPath === 'string' && rawPath) candidates.push(rawPath);
  if (typeof resolvedPath === 'string' && resolvedPath && resolvedPath !== rawPath) candidates.push(resolvedPath);
  if (candidates.length === 0) return false;

  const homeRoots = [];
  const pushHomeRoot = (h) => {
    const n = normalizeForSensitiveMatch(h, platform);
    if (!n) return;
    for (const a of expandMacAliases(n, platform)) {
      if (a && !homeRoots.includes(a)) homeRoots.push(a);
    }
  };
  pushHomeRoot(home);
  const homeReal = await realpathWithinLimit(realpathFn, home, timeoutMs);
  if (homeReal === REALPATH_TIMED_OUT) return true;
  if (typeof homeReal === 'string' && homeReal) pushHomeRoot(homeReal);

  for (const cand of candidates) {
    const lexNorm = normalizeForSensitiveMatch(cand, platform);
    if (matchSensitiveAgainstHomeRoots(lexNorm, homeRoots, platform)) return true;

    const bestReal = await resolveBestEffortPath(cand, { platform, realpathFn, timeoutMs });
    if (bestReal === REALPATH_TIMED_OUT) return true;
    if (typeof bestReal === 'string' && bestReal) {
      const realNorm = normalizeForSensitiveMatch(bestReal, platform);
      if (matchSensitiveAgainstHomeRoots(realNorm, homeRoots, platform)) return true;
    }
  }
  return false;
}

/** 同步词法快速判定（用于无需 I/O 的热路径或预剪枝，后续对软链再配合 isRemoteSensitiveHomePath）。 */
export function isRemoteSensitiveHomePathLexical(rawPath, { home = os.homedir(), homeReal = null, platform = process.platform } = {}) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const homeRoots = [];
  const pushHomeRoot = (h) => {
    const n = normalizeForSensitiveMatch(h, platform);
    if (!n) return;
    for (const a of expandMacAliases(n, platform)) {
      if (a && !homeRoots.includes(a)) homeRoots.push(a);
    }
  };
  pushHomeRoot(home);
  if (homeReal) pushHomeRoot(homeReal);
  const lexNorm = normalizeForSensitiveMatch(rawPath, platform);
  return matchSensitiveAgainstHomeRoots(lexNorm, homeRoots, platform);
}

/** 统一输出非本机访问敏感目录的 403 LOCAL_ONLY 响应并写审计。 */
export function sendSensitiveLocalOnly(req, res, detail = '敏感目录访问拦截') {
  res.setHeader('Cache-Control', 'no-store');
  if (!res.getHeader('X-CGUI-Error-Code')) {
    res.setHeader('X-CGUI-Error-Code', 'LOCAL_ONLY');
  }
  recordAuditEvent({
    event: 'local_only_blocked',
    source: isAnyTunnelReq(req) ? 'tunnel' : 'lan',
    req,
    detail,
  });
  if (req?.method === 'HEAD') {
    return res.status(403).end();
  }
  return res.status(403).json({
    ok: false,
    code: 'LOCAL_ONLY',
    error: '敏感配置与密钥目录仅限电脑本机访问',
  });
}
