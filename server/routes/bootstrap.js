// r398 M2: GET / HEAD /api/bootstrap — 首屏 1-RTT 聚合引导接口（四层 Fail-Closed + 5 档同源脱敏）。
import { Router } from 'express';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  getActiveManagedTunnel,
  getRequestAuthDetails,
  hasPassword,
  isLocalReq,
  isManagedTunnelReq,
} from '../services/auth.js';
import { isTauriHost } from '../computer-use/grant-token.js';
import { windowCredentialOk, windowLoginCookieOk } from '../computer-use/window-gate.js';
import {
  evaluateManagedTunnelPolicy,
  hasAnyQueryParam,
  isAbsoluteLocalOnlyEndpoint,
  isTunnelRestrictedLocalOnly,
  isTunnelRestrictedRead,
} from '../services/local-only-gate.js';
import { isSessionIdShape, listProjects } from '../services/session-reader.js';
import { projectsAccessDeniedBody } from './sessions.js';
import { isAccessDenied } from '../utils/access-hint.js';
import {
  isValidProjectHash,
  loadPrefs,
  normalizeBusySendMode,
  normalizeHomeWeatherPrefs,
  normalizeSidebarView,
} from './prefs.js';
import { normalizeSessionSync } from '../session-sync.js';
import { getAvailableModels } from '../services/model-resolver.js';
import { activeProviderModelMeta, applyProviderModelSelection } from './settings.js';
import { computeProviderFingerprint } from '../utils/provider-env.js';
import { listSideBranches } from '../services/side-branches.js';
import { maskProjectsForTunnel } from '../utils/diagnostic-bundle.js';
import { maskHomeInMessage, maskHomePath } from '../services/diagnostics.js';

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function parseJsonStripBom(raw) {
  return JSON.parse(String(raw || '').replace(/^\uFEFF/, ''));
}

function setBootstrapNoStoreHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
}

/**
 * 纯同源权限裁决：确保 /api/bootstrap 在任意访问档位下的暴露面严格 <= 各独立单端点并集。
 */
export function canBootstrapInclude(req, subPath) {
  if (isLocalReq(req)) return true;
  if (isAbsoluteLocalOnlyEndpoint('GET', subPath)) return false;
  if (isTunnelRestrictedRead(req) && isTunnelRestrictedLocalOnly('GET', subPath, { hasQuery: false })) {
    return false;
  }
  if (isManagedTunnelReq(req)) {
    const mt = getActiveManagedTunnel();
    const verdict = evaluateManagedTunnelPolicy(
      mt?.accessProfile || 'lan-parity',
      'GET',
      subPath,
      subPath,
      { hasQuery: false },
    );
    return verdict.allowed === true;
  }
  return true;
}

const AGENT_TASK_TEXT_FIELDS = ['label', 'command', 'summary', 'description', 'promptPreview', 'needs'];
const AGENT_TASK_PATH_FIELDS = ['outputPath', 'cwd', 'path'];

function maskAgentTaskListForTunnel(list, home, platform) {
  return list.map((item) => {
    if (typeof item === 'string') {
      return item ? maskHomeInMessage(item, home, platform) : item;
    }
    if (!item || typeof item !== 'object') return item;
    const copy = { ...item };
    for (const k of AGENT_TASK_PATH_FIELDS) {
      if (typeof copy[k] === 'string' && copy[k]) {
        copy[k] = maskHomePath(copy[k], home, platform);
      }
    }
    for (const k of AGENT_TASK_TEXT_FIELDS) {
      if (typeof copy[k] === 'string' && copy[k]) {
        copy[k] = maskHomeInMessage(copy[k], home, platform);
      }
    }
    return copy;
  });
}

/**
 * 公网受限态对 /api/agents/active 返回的条目执行与 maskProjectsForTunnel 同源的家目录脱敏。
 */
export function maskAgentsActiveForTunnel(payload, { home = homedir(), platform = process.platform } = {}) {
  const rawAgents = Array.isArray(payload?.agents) ? payload.agents : [];
  const maskedAgents = rawAgents.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const next = { ...entry };
    if (typeof next.cwd === 'string' && next.cwd) {
      next.cwd = maskHomePath(next.cwd, home, platform);
    }
    if (typeof next.needs === 'string' && next.needs) {
      next.needs = maskHomeInMessage(next.needs, home, platform);
    }
    if (typeof next.promptPreview === 'string' && next.promptPreview) {
      next.promptPreview = maskHomeInMessage(next.promptPreview, home, platform);
    }
    if (Array.isArray(next.fgTasks)) {
      next.fgTasks = maskAgentTaskListForTunnel(next.fgTasks, home, platform);
    }
    if (Array.isArray(next.movedTasks)) {
      next.movedTasks = maskAgentTaskListForTunnel(next.movedTasks, home, platform);
    }
    if (Array.isArray(next.liveBgTasks)) {
      next.liveBgTasks = maskAgentTaskListForTunnel(next.liveBgTasks, home, platform);
    }
    if (Array.isArray(next.liveSubagents)) {
      next.liveSubagents = maskAgentTaskListForTunnel(next.liveSubagents, home, platform);
    }
    return next;
  });
  const src = isPlainObject(payload?.sources) ? payload.sources : {};
  return {
    agents: maskedAgents,
    sources: {
      chatProcesses: Number.isFinite(src.chatProcesses)
        ? src.chatProcesses
        : maskedAgents.filter((a) => a?.kind === 'chat-process').length,
      cliSessions: Number.isFinite(src.cliSessions)
        ? src.cliSessions
        : maskedAgents.filter((a) => a?.kind === 'cli-session').length,
    },
  };
}

/**
 * 通过既有 Express Router 在进程内纯内存读取同源只读 GET 端点（零网络回环、零外部副作用）。
 */
export function invokeRouterGet(subRouter, subPath, sourceReq = null) {
  return new Promise((resolve, reject) => {
    if (typeof subRouter !== 'function') {
      reject(new Error(`invalid subRouter for ${subPath}`));
      return;
    }
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    const headers = sourceReq?.headers || {};
    const mockReq = {
      method: 'GET',
      url: subPath,
      originalUrl: `/api${subPath}`,
      baseUrl: '/api',
      path: subPath,
      query: {},
      params: {},
      headers,
      socket: sourceReq?.socket || {},
      ip: sourceReq?.ip,
      get(name) { return headers[String(name || '').toLowerCase()]; },
      header(name) { return headers[String(name || '').toLowerCase()]; },
    };
    const respHeaders = new Map();
    const mockRes = {
      statusCode: 200,
      locals: {},
      setHeader(k, v) { respHeaders.set(String(k).toLowerCase(), v); return this; },
      getHeader(k) { return respHeaders.get(String(k).toLowerCase()); },
      removeHeader(k) { respHeaders.delete(String(k).toLowerCase()); },
      set(k, v) { return this.setHeader(k, v); },
      header(k, v) { return this.setHeader(k, v); },
      type(v) { return this.setHeader('content-type', v); },
      status(code) { this.statusCode = Number(code) || 200; return this; },
      json(body) {
        if (this.statusCode >= 400) {
          finish(new Error(body?.error || `HTTP ${this.statusCode}`));
        } else {
          finish(null, body);
        }
        return this;
      },
      send(body) {
        if (this.statusCode >= 400) {
          finish(new Error(typeof body === 'string' ? body : `HTTP ${this.statusCode}`));
        } else {
          finish(null, body);
        }
        return this;
      },
      end(body) {
        if (this.statusCode >= 400) {
          finish(new Error(`HTTP ${this.statusCode}`));
        } else {
          finish(null, body ?? null);
        }
        return this;
      },
    };
    try {
      subRouter(mockReq, mockRes, (err) => {
        if (err) finish(err);
        else finish(new Error(`route not handled: ${subPath}`));
      });
    } catch (err) {
      finish(err);
    }
  });
}

async function readModelSnapshotDefault() {
  const data = await applyProviderModelSelection(await getAvailableModels());
  let defaultEffort = '';
  try {
    const raw = await readFile(join(homedir(), '.claude', 'settings.json'), 'utf-8');
    const s = parseJsonStripBom(raw);
    defaultEffort = typeof s?.env?.CLAUDE_CODE_EFFORT_LEVEL === 'string' ? s.env.CLAUDE_CODE_EFFORT_LEVEL : '';
  } catch { /* settings.json 缺失或不可解析时沿用空默认 */ }
  const modelMeta = await activeProviderModelMeta();
  return {
    model: data.current,
    available: data.models,
    provider: data.provider,
    defaultEffort,
    modelMeta,
  };
}

/**
 * 与 GET /api/provider 同源的只读服务商状态读取（动态按 homedir() 求值，零明文密钥）。
 */
export async function readProviderSnapshotDefault() {
  const home = homedir();
  const settingsPath = join(home, '.claude', 'settings.json');
  const openaiActivePath = join(home, '.claude-gui', 'openai-active.json');
  const anthropicActivePath = join(home, '.claude-gui', 'anthropic-active.json');
  const geminiActivePath = join(home, '.claude-gui', 'gemini-active.json');

  let env = {};
  let apiKeyHelper = '';
  let settingsObj = {};
  try {
    const settings = parseJsonStripBom(await readFile(settingsPath, 'utf-8'));
    if (isPlainObject(settings)) settingsObj = settings;
    if (isPlainObject(settings?.env)) env = settings.env;
    if (typeof settings?.apiKeyHelper === 'string') apiKeyHelper = settings.apiKeyHelper;
  } catch { /* 缺失或损坏时安全回落空配置 */ }

  const baseUrl = String(
    env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_URL
    || process.env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_API_URL || '',
  );
  const model = String(
    env.ANTHROPIC_MODEL || env.CLAUDE_MODEL
    || process.env.ANTHROPIC_MODEL || process.env.CLAUDE_MODEL || '',
  ) || null;
  const hasAuthKey = Boolean(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || apiKeyHelper);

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

  let protocol = 'anthropic';
  try { await readFile(openaiActivePath, 'utf-8'); protocol = 'openai'; } catch {}
  if (protocol === 'anthropic') {
    try { await readFile(geminiActivePath, 'utf-8'); protocol = 'gemini'; } catch {}
  }

  const providerFp = computeProviderFingerprint({
    settingsRaw: settingsObj,
    openaiActivePath,
    anthropicActivePath,
    geminiActivePath,
  });

  return { baseUrl, providerHint, model, protocol, hasAuthKey, providerFp };
}

function buildFilteredPrefs(rawPrefs, req, restricted) {
  const raw = isPlainObject(rawPrefs) ? rawPrefs : {};
  const prefs = {};

  if (canBootstrapInclude(req, '/api/prefs/display-name')) {
    prefs.displayName = typeof raw.displayName === 'string' ? raw.displayName : '';
  }
  if (canBootstrapInclude(req, '/api/prefs/busy-send-mode')) {
    prefs.busySendMode = normalizeBusySendMode(raw.busySendMode);
  }
  if (canBootstrapInclude(req, '/api/prefs/hidden-projects')) {
    prefs.hiddenProjects = Array.isArray(raw.hiddenProjects)
      ? raw.hiddenProjects.filter((x) => typeof x === 'string')
      : [];
  }
  if (canBootstrapInclude(req, '/api/prefs/custom-titles')) {
    prefs.customTitles = isPlainObject(raw.customTitles) ? raw.customTitles : {};
  }
  if (canBootstrapInclude(req, '/api/prefs/auto-titles')) {
    prefs.autoTitles = isPlainObject(raw.autoTitles) ? raw.autoTitles : {};
  }
  if (canBootstrapInclude(req, '/api/prefs/context-1m')) {
    prefs.context1m = isPlainObject(raw.context1m) ? raw.context1m : {};
  }
  if (canBootstrapInclude(req, '/api/prefs/session-sync')) {
    prefs.sessionSync = normalizeSessionSync(raw.sessionSync);
  }
  if (canBootstrapInclude(req, '/api/prefs/sidebar-view')) {
    prefs.sidebarView = normalizeSidebarView(raw.sidebarView);
  }
  if (canBootstrapInclude(req, '/api/prefs/pinned')) {
    const p = isPlainObject(raw.pinned) ? raw.pinned : {};
    prefs.pinned = {
      projects: Array.isArray(p.projects) ? p.projects.filter((x) => isValidProjectHash(x)) : [],
      sessions: Array.isArray(p.sessions)
        ? p.sessions.filter((x) => typeof x === 'string' && isSessionIdShape(x))
        : [],
    };
  }
  if (canBootstrapInclude(req, '/api/prefs/media-lyrics')) {
    prefs.mediaLyricsEnabled = raw.mediaLyricsEnabled !== false;
  }
  if (canBootstrapInclude(req, '/api/prefs/release-notes-seen')) {
    prefs.releaseNotesSeen = typeof raw.releaseNotesSeen === 'string' ? raw.releaseNotesSeen : null;
  }
  if (canBootstrapInclude(req, '/api/prefs/home-weather')) {
    const hw = normalizeHomeWeatherPrefs(raw.homeWeather);
    prefs.homeWeather = restricted
      ? { enabled: hw.enabled, city: '', cityMasked: Boolean(hw.city) }
      : { enabled: hw.enabled, city: hw.city, cityMasked: false };
  }

  return prefs;
}

/**
 * 工厂函数：构建 GET / HEAD /api/bootstrap 聚合引导路由。
 * 支持在单测中注入依赖，运行时默认直连各同源服务。
 */
export function createBootstrapRouter({
  getHealthMeta = () => ({}),
  agentsRouter = null,
  permissionsRouter = null,
  getAuthDetailsFn = getRequestAuthDetails,
  hasPasswordFn = hasPassword,
  isTauriHostFn = isTauriHost,
  windowCredentialOkFn = windowCredentialOk,
  windowLoginCookieOkFn = windowLoginCookieOk,
  isTunnelRestrictedFn = isTunnelRestrictedRead,
  listProjectsFn = listProjects,
  loadPrefsFn = loadPrefs,
  readModelFn = readModelSnapshotDefault,
  readProviderFn = readProviderSnapshotDefault,
  listSideBranchesFn = listSideBranches,
  readAgentsActiveFn = null,
  readPermissionsPendingFn = null,
} = {}) {
  const router = Router();

  router.all('/bootstrap', async (req, res) => {
    setBootstrapNoStoreHeaders(res);
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return res.status(405).json({
        ok: false,
        code: 'METHOD_NOT_ALLOWED',
        error: '仅支持 GET 与 HEAD 请求',
      });
    }

    // 入口公网受限无参双检（与全局 local-only-gate.js 同源）
    const restricted = isTunnelRestrictedFn(req);
    if (restricted && hasAnyQueryParam(req)) {
      if (method === 'HEAD') return res.status(403).end();
      return res.status(403).json({
        ok: false,
        code: 'LOCAL_ONLY',
        error: '该功能仅限电脑本机操作，公网受限访问已拦截',
      });
    }

    // 三重 AND 鉴权判定：任一不通过即严格 Fail-Closed 返回最小公开面
    const d = getAuthDetailsFn(req, { touch: false });
    const tauriHost = Boolean(isTauriHostFn());
    const tauriWindowOk = !tauriHost || !d.isLocal || Boolean(windowCredentialOkFn(req)) || Boolean(windowLoginCookieOkFn(req));
    const tunnelPasswordOk = !d.viaTunnel || Boolean(hasPasswordFn());
    const authedForData = Boolean(d.authed && tauriWindowOk && tunnelPasswordOk);
    const windowRestricted = Boolean(tauriHost && d.isLocal && !tauriWindowOk);

    const hMeta = (typeof getHealthMeta === 'function' ? getHealthMeta() : null) || {};

    if (!authedForData) {
      if (method === 'HEAD') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.status(200).end();
      }
      return res.status(200).json({
        ok: true,
        authed: false,
        windowRestricted,
        auth: {
          required: d.viaTunnel ? true : Boolean(d.required || windowRestricted),
          authed: false,
          isLocal: Boolean(d.isLocal),
          viaTunnel: Boolean(d.viaTunnel),
        },
        health: {
          ok: true,
          version: hMeta.version ?? null,
          localBuild: Boolean(hMeta.localBuild),
          serverEpoch: typeof hMeta.serverEpoch === 'string' ? hMeta.serverEpoch : '',
        },
      });
    }

    if (method === 'HEAD') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(200).end();
    }

    const partialErrors = [];
    const includeProjects = canBootstrapInclude(req, '/api/projects');
    const includeModel = canBootstrapInclude(req, '/api/model');
    const includeProvider = canBootstrapInclude(req, '/api/provider');
    const includeSideBranches = canBootstrapInclude(req, '/api/side-branches');
    const includeAgentsActive = canBootstrapInclude(req, '/api/agents/active');
    const includePermissionsPending = canBootstrapInclude(req, '/api/permissions/pending');

    const [
      projectsResult,
      prefsResult,
      modelResult,
      providerResult,
      sideBranchesResult,
      agentsActiveResult,
      permissionsPendingResult,
    ] = await Promise.all([
      // 1. projects / projectsError
      (async () => {
        if (!includeProjects) return { projects: null, projectsError: null };
        try {
          const list = await listProjectsFn();
          const safeList = Array.isArray(list) ? list : [];
          return {
            projects: restricted ? maskProjectsForTunnel(safeList) : safeList,
            projectsError: null,
          };
        } catch (err) {
          partialErrors.push('projects');
          if (isAccessDenied(err)) {
            return { projects: null, projectsError: projectsAccessDeniedBody() };
          }
          return { projects: null, projectsError: null };
        }
      })(),

      // 2. prefs（单次 loadPrefs 读取，按单端点同源权限裁剪）
      (async () => {
        try {
          const rawPrefs = await loadPrefsFn();
          return buildFilteredPrefs(rawPrefs, req, restricted);
        } catch {
          partialErrors.push('prefs');
          return null;
        }
      })(),

      // 3. model
      (async () => {
        if (!includeModel) return null;
        try {
          return await readModelFn();
        } catch {
          partialErrors.push('model');
          return null;
        }
      })(),

      // 4. provider（readonly-approve 不放行 /api/provider，故严格返 null 且不计 partialErrors）
      (async () => {
        if (!includeProvider) return null;
        try {
          return await readProviderFn();
        } catch {
          partialErrors.push('provider');
          return null;
        }
      })(),

      // 5. sideBranches（统一数组形态）
      (async () => {
        if (!includeSideBranches) return null;
        try {
          const raw = await listSideBranchesFn();
          if (Array.isArray(raw)) return raw;
          if (isPlainObject(raw)) return Object.values(raw).filter(Boolean);
          return [];
        } catch {
          partialErrors.push('sideBranches');
          return null;
        }
      })(),

      // 6. agentsActive（保持 { agents, sources }，受限态脱敏家目录）
      (async () => {
        if (!includeAgentsActive) return null;
        try {
          let data;
          if (typeof readAgentsActiveFn === 'function') {
            data = await readAgentsActiveFn(req);
          } else if (agentsRouter) {
            data = await invokeRouterGet(agentsRouter, '/agents/active', req);
          } else {
            data = { agents: [], sources: { chatProcesses: 0, cliSessions: 0 } };
          }
          if (restricted) {
            return maskAgentsActiveForTunnel(data);
          }
          const agents = Array.isArray(data?.agents) ? data.agents : [];
          const src = isPlainObject(data?.sources) ? data.sources : {};
          return {
            agents,
            sources: {
              chatProcesses: Number.isFinite(src.chatProcesses)
                ? src.chatProcesses
                : agents.filter((a) => a?.kind === 'chat-process').length,
              cliSessions: Number.isFinite(src.cliSessions)
                ? src.cliSessions
                : agents.filter((a) => a?.kind === 'cli-session').length,
            },
          };
        } catch {
          partialErrors.push('agentsActive');
          return null;
        }
      })(),

      // 7. permissionsPending（复用同源 pending 列表）
      (async () => {
        if (!includePermissionsPending) return null;
        try {
          let data;
          if (typeof readPermissionsPendingFn === 'function') {
            data = await readPermissionsPendingFn(req);
          } else if (permissionsRouter) {
            data = await invokeRouterGet(permissionsRouter, '/permissions/pending', req);
          } else {
            data = { items: [] };
          }
          if (Array.isArray(data)) return data;
          return Array.isArray(data?.items) ? data.items : [];
        } catch {
          partialErrors.push('permissionsPending');
          return null;
        }
      })(),
    ]);

    return res.status(200).json({
      ok: true,
      authed: true,
      windowRestricted: false,
      auth: {
        required: Boolean(d.required),
        authed: true,
        isLocal: Boolean(d.isLocal),
        viaTunnel: Boolean(d.viaTunnel),
        accessProfile: d.accessProfile ?? null,
        sessionExpiresAt: typeof d.sessionExpiresAt === 'number' ? d.sessionExpiresAt : null,
      },
      health: {
        ok: true,
        app: hMeta.app || 'claude-gui',
        port: Number.isFinite(Number(hMeta.port)) ? Number(hMeta.port) : null,
        version: hMeta.version ?? null,
        localBuild: Boolean(hMeta.localBuild),
        serverEpoch: typeof hMeta.serverEpoch === 'string' ? hMeta.serverEpoch : '',
        managedByShell: Boolean(hMeta.managedByShell),
        instanceFingerprint: hMeta.instanceFingerprint ?? null,
      },
      projects: projectsResult.projects,
      projectsError: projectsResult.projectsError,
      prefs: prefsResult,
      model: modelResult,
      provider: providerResult,
      sideBranches: sideBranchesResult,
      agentsActive: agentsActiveResult,
      permissionsPending: permissionsPendingResult,
      partialErrors,
    });
  });

  return router;
}
