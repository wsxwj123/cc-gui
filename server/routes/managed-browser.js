// r331b: 受管工作浏览器全部 35 个对外端点（/api/managed-browser/*）+ 独立内部 MCP 通道（/internal/managed-browser-mcp/:tool）。
import { Router } from 'express';
import { hasCfMarkerHeaders, isDirectLocalReq } from '../services/auth.js';
import { matchesApiPrefix } from '../services/local-only-gate.js';
import { grantTokenMatches, isTauriHost } from '../computer-use/grant-token.js';
import { disableBrowserToolsGranted, readGrants } from '../computer-use/cu-grants.js';
import {
  ManagedBrowserError,
  assertAnnotationId,
  assertProfileId,
  assertTabId,
  formatAnnotationsPrompt,
  isPlainObject,
  parseSafeJson,
  sanitizeAnnotationFields,
  validateUrlSyntax,
} from '../utils/managed-browser-guard.js';
import {
  detectBrowsers,
  scanImportSources,
} from '../services/managed-browser-detect.js';
import {
  applyImport,
  deleteImportedData,
  isSqliteHistoryImportSupported,
  previewImport,
  readImportedData,
} from '../services/managed-browser-import.js';
import {
  attachProgressSse,
  cancelRuntimeDownload,
  deleteManagedRuntime,
  getRuntimeProgressSnapshot,
  startRuntimeDownload,
} from '../services/managed-browser-downloader.js';
import {
  assertProfileNotInTransition,
  clearManagedBrowserData,
  closeManagedBrowser,
  focusManagedBrowser,
  generateHandoff,
  getActiveInstanceForProfile,
  getManagedBrowserSettings,
  getManagedBrowserStatus,
  isAnyManagedBrowserRunning,
  isProfileRunning,
  launchManagedBrowser,
  switchManagedBrowserMode,
  updateManagedBrowserSettings,
  verifyManagedBrowserMcpToken,
} from '../services/managed-browser-controller.js';
import { issueCanvasTicket } from '../services/managed-browser-canvas-ws.js';
import { isActivePreviewProxyOrigin } from '../services/web-preview-proxy.js';
import { isActiveLocalFilePreviewOrigin } from '../services/local-file-preview.js';

const DEFAULT_BODY_LIMIT = 8 * 1024;           // 8 KiB
const ANNOTATIONS_POST_LIMIT = 12 * 1024;      // 12 KiB
const ANNOTATIONS_FORMAT_LIMIT = 34 * 1024;    // 34 KiB
const mbStrictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

// 7 个低敏免桌面管理凭证端点（其余 28 个受保护端点在 isTauriHost() 下强制单值 x-cgui-grant-token 头）
const TAURI_EXEMPT_ENDPOINTS = new Set([
  'GET:/api/managed-browser/status',
  'GET:/api/managed-browser/browsers',
  'GET:/api/managed-browser/import/sources',
  'GET:/api/managed-browser/settings',
  'GET:/api/managed-browser/runtime/progress',
  'POST:/api/managed-browser/runtime/cancel',
  'POST:/api/managed-browser/close',
]);

function countHeaderOccurrences(rawHeaders, lowerName) {
  if (!Array.isArray(rawHeaders)) return 0;
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i] || '').toLowerCase() === lowerName) count += 1;
  }
  return count;
}

function hasValidSingleGrantHeader(req) {
  // 严禁读取 URL 查询参数或 Cookie；拒绝重复同名请求头
  if (countHeaderOccurrences(req.rawHeaders, 'x-cgui-grant-token') !== 1) return false;
  const val = req.headers?.['x-cgui-grant-token'];
  if (typeof val !== 'string' || !val) return false;
  try {
    return grantTokenMatches(val) === true;
  } catch {
    return false;
  }
}

/**
 * 挂载在 Host/CORS 之后、K3 与 installWindowGate 之前：
 * 为全部 /api/managed-browser/* 端点设置 no-store、强制本机回环 + Sec-Fetch-Site，
 * 并在原生桌面宿主下精确执行 28 受保护 / 7 免凭证门禁。
 */
export function managedBrowserPreGate(req, res, next) {
  if (!matchesApiPrefix(req, '/api/managed-browser')) return next();

  res.setHeader('Cache-Control', 'no-store');

  // 0) 严禁活跃本地预览隔离代理源（含本地静态 HTML 预览源）访问任意受管浏览器接口（阻断 proxied-same-origin 豁免）
  if (req.headers?.origin && (isActivePreviewProxyOrigin(req.headers.origin) || isActiveLocalFilePreviewOrigin(req.headers.origin))) {
    return res.status(403).json({
      ok: false,
      code: 'MB_LOCAL_ONLY',
      error: '受管工作浏览器接口拒绝来自本地预览隔离代理源的访问',
    });
  }

  // 1) Sec-Fetch-Site 跨站防护（存在时仅允许 same-origin 或 none）
  const rawSfs = req.headers?.['sec-fetch-site'];
  if (rawSfs !== undefined) {
    const sfs = typeof rawSfs === 'string' ? rawSfs.trim().toLowerCase() : '';
    if (sfs !== 'same-origin' && sfs !== 'none') {
      return res.status(403).json({
        ok: false,
        code: 'MB_LOCAL_ONLY',
        error: '工作浏览器接口拒绝跨站请求',
      });
    }
  }

  // 2) 本机回环直连专属门禁（严禁非回环 / 公网隧道 / 任意反向代理转发头与边缘标记头）
  if (!isDirectLocalReq(req) || hasCfMarkerHeaders(req)) {
    return res.status(403).json({
      ok: false,
      code: 'MB_LOCAL_ONLY',
      error: '工作浏览器接口仅限本机回环访问',
    });
  }

  // 3) 原生桌面宿主管理凭证门禁（28 受保护 + 7 免凭证，Fail-Closed）
  if (isTauriHost()) {
    const method = String(req.method || 'GET').toUpperCase();
    const normPath = String(req.normalizedPath || req.path || '').toLowerCase().replace(/\/+$/, '') || '/';
    const literalPath = String(req.literalPath || normPath).toLowerCase().replace(/\/+$/, '') || '/';
    const exempt = req.hasDotDotSegment !== true
      && TAURI_EXEMPT_ENDPOINTS.has(`${method}:${normPath}`)
      && TAURI_EXEMPT_ENDPOINTS.has(`${method}:${literalPath}`);
    if (!exempt && !hasValidSingleGrantHeader(req)) {
      return res.status(403).json({
        ok: false,
        code: 'MB_GRANT_FORBIDDEN',
        error: '原生桌面宿主下该操作必须携带有效的 x-cgui-grant-token 请求头',
      });
    }
  }

  req._mbGateVerified = true;
  return next();
}

/** 严格路由级 JSON 解析中间件（按端点限 8 KiB / 12 KiB / 34 KiB，校验 media type、Content-Encoding、UTF-8 与纯对象）。 */
function strictJsonBody(limitBytes, { requireJsonContentType = false } = {}) {
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') {
      req.body = {};
      return next();
    }

    const rawCe = req.headers?.['content-encoding'];
    if (rawCe !== undefined && rawCe !== null) {
      const ce = String(rawCe).trim().toLowerCase();
      if (ce !== '' && ce !== 'identity') {
        res.setHeader('Connection', 'close');
        return res.status(415).json({
          ok: false,
          code: 'MB_UNSUPPORTED_MEDIA_TYPE',
          error: '不支持压缩请求体，请发送纯 UTF-8 application/json',
        });
      }
    }

    const rawCt = String(req.headers?.['content-type'] || '');
    const mediaType = rawCt.split(';')[0].trim().toLowerCase();
    if (requireJsonContentType && mediaType !== 'application/json') {
      res.setHeader('Connection', 'close');
      return res.status(415).json({
        ok: false,
        code: 'MB_UNSUPPORTED_MEDIA_TYPE',
        error: 'Content-Type 必须为 application/json',
      });
    }

    const declaredLen = req.headers?.['content-length'] !== undefined ? Number(req.headers['content-length']) : Number.NaN;
    if (Number.isFinite(declaredLen) && declaredLen > limitBytes) {
      res.setHeader('Connection', 'close');
      return res.status(413).json({
        ok: false,
        code: 'MB_PAYLOAD_TOO_LARGE',
        error: `请求体超过大小上限 (${limitBytes} 字节)`,
      });
    }

    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > limitBytes) {
        aborted = true;
        req.pause();
        res.setHeader('Connection', 'close');
        res.status(413).json({
          ok: false,
          code: 'MB_PAYLOAD_TOO_LARGE',
          error: `请求体超过大小上限 (${limitBytes} 字节)`,
        });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      if (aborted || res.headersSent) return;
      aborted = true;
      res.status(400).json({ ok: false, code: 'MB_INVALID_INPUT', error: '读取请求体失败' });
    });

    req.on('end', () => {
      if (aborted || res.headersSent) return;
      if (total === 0) {
        req.body = {};
        return next();
      }

      if (mediaType !== 'application/json') {
        res.setHeader('Connection', 'close');
        return res.status(415).json({
          ok: false,
          code: 'MB_UNSUPPORTED_MEDIA_TYPE',
          error: '携带请求体时 Content-Type 必须为 application/json',
        });
      }

      let text;
      try {
        text = mbStrictUtf8Decoder.decode(Buffer.concat(chunks));
      } catch {
        return res.status(400).json({
          ok: false,
          code: 'MB_INVALID_INPUT',
          error: '请求体必须为合法 UTF-8 编码',
        });
      }

      let parsed;
      try {
        parsed = parseSafeJson(text);
      } catch {
        return res.status(400).json({
          ok: false,
          code: 'MB_INVALID_INPUT',
          error: '请求体 JSON 格式无效',
        });
      }

      if (!isPlainObject(parsed)) {
        return res.status(400).json({
          ok: false,
          code: 'MB_INVALID_INPUT',
          error: '请求体必须为 JSON 纯对象',
        });
      }
      req.body = parsed;
      req.jsonBodyBytes = total;
      return next();
    });
  };
}

function sendMbError(res, err) {
  if (res.headersSent) return;
  res.setHeader('Cache-Control', 'no-store');
  if (err instanceof ManagedBrowserError) {
    const body = { ok: false, code: err.code, error: err.error };
    if (err.rolledBack !== undefined) body.rolledBack = err.rolledBack;
    if (err.restarted !== undefined) body.restarted = err.restarted;
    return res.status(err.status).json(body);
  }
  return res.status(500).json({
    ok: false,
    code: 'MB_LAUNCH_FAILED',
    error: err?.message || '工作浏览器处理失败',
  });
}

function wrap(fn) {
  return async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      await fn(req, res);
    } catch (err) {
      sendMbError(res, err);
    }
  };
}

// ── 对外 /api/managed-browser/* 路由（全部 35 个端点）──────────────────────────

const router = Router();
const json8k = strictJsonBody(DEFAULT_BODY_LIMIT);
const json8kStrict = strictJsonBody(DEFAULT_BODY_LIMIT, { requireJsonContentType: true });
const json12k = strictJsonBody(ANNOTATIONS_POST_LIMIT);
const json34k = strictJsonBody(ANNOTATIONS_FORMAT_LIMIT);

// §2 状态、内核与设置
router.get('/managed-browser/status', wrap(async (req, res) => {
  const profileId = assertProfileId(req.query.profileId);
  const progress = getRuntimeProgressSnapshot();
  const sqliteSupported = await isSqliteHistoryImportSupported();
  const data = await getManagedBrowserStatus({
    profileId,
    runtimeState: progress.state,
    sqliteHistoryImport: sqliteSupported,
  });
  res.json(data);
}));

router.get('/managed-browser/browsers', wrap(async (_req, res) => {
  const detected = await detectBrowsers();
  res.json({
    ok: true,
    browsers: detected.browsers,
    needsDownload: detected.needsDownload,
  });
}));

router.get('/managed-browser/settings', wrap(async (_req, res) => {
  res.json(getManagedBrowserSettings());
}));

router.post('/managed-browser/settings', json8k, wrap(async (req, res) => {
  res.json(await updateManagedBrowserSettings(req.body));
}));

// r362: 清理受管浏览器会话数据（运行态在线清 cookies/cache、拒清 history 409；空闲态两阶段白名单磁盘清理；空体亦强制校验 Content-Type）
router.post('/managed-browser/data/clear', json8kStrict, wrap(async (req, res) => {
  res.json(await clearManagedBrowserData(req.body));
}));

// §3 受管浏览器按锁下载
router.post('/managed-browser/runtime/download', json8k, wrap(async (req, res) => {
  const source = req.body.source === undefined ? 'auto' : req.body.source;
  const result = await startRuntimeDownload({ source, body: req.body });
  res.status(202).json(result);
}));

router.get('/managed-browser/runtime/progress', wrap(async (req, res) => {
  const accept = String(req.headers.accept || '').toLowerCase();
  if (accept.includes('text/event-stream')) {
    attachProgressSse(req, res);
    return;
  }
  res.json(getRuntimeProgressSnapshot());
}));

router.post('/managed-browser/runtime/cancel', json8k, wrap(async (_req, res) => {
  res.json(cancelRuntimeDownload());
}));

router.delete('/managed-browser/runtime', wrap(async (_req, res) => {
  res.json(deleteManagedRuntime({ isBrowserRunning: isAnyManagedBrowserRunning() }));
}));

// §4 本机浏览器白名单资料导入
router.get('/managed-browser/import/sources', wrap(async (_req, res) => {
  const sources = scanImportSources();
  res.json({ ok: true, sources });
}));

router.post('/managed-browser/import/preview', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const result = await previewImport({
    sourceId: req.body.sourceId,
    targetRunning: isProfileRunning(profileId),
  });
  res.json(result);
}));

router.post('/managed-browser/import/apply', json8k, wrap(async (req, res) => {
  const result = await applyImport({
    sourceId: req.body.sourceId,
    profileId: req.body.profileId,
    items: req.body.items,
    restartIfRunning: req.body.restartIfRunning === true,
    isProfileRunning: (pid) => isProfileRunning(pid),
    closeProfile: (pid) => closeManagedBrowser(pid),
    relaunchProfile: (pid) => launchManagedBrowser({ profileId: pid }),
  });
  res.json(result);
}));

router.get('/managed-browser/imported', wrap(async (req, res) => {
  const profileId = assertProfileId(req.query.profileId);
  res.json(readImportedData(profileId));
}));

router.delete('/managed-browser/imported', wrap(async (req, res) => {
  const profileId = assertProfileId(req.query.profileId);
  const kind = req.query.kind === undefined ? 'all' : String(req.query.kind);
  res.json(await deleteImportedData({ profileId, kind }));
}));

// §5 专属隔离工作浏览器控制
router.post('/managed-browser/launch', json8k, wrap(async (req, res) => {
  res.json(await launchManagedBrowser(req.body));
}));

router.post('/managed-browser/switch-mode', json8k, wrap(async (req, res) => {
  res.json(await switchManagedBrowserMode(req.body));
}));

router.post('/managed-browser/canvas/ticket', json8k, wrap(async (req, res) => {
  const origin = typeof req.headers?.origin === 'string' ? req.headers.origin : '';
  res.json(issueCanvasTicket({
    profileId: req.body?.profileId,
    origin,
  }));
}));

router.post('/managed-browser/focus', json8k, wrap(async (req, res) => {
  res.json(await focusManagedBrowser(req.body.profileId));
}));

router.post('/managed-browser/close', json8k, wrap(async (req, res) => {
  res.json(await closeManagedBrowser(req.body.profileId));
}));

router.get('/managed-browser/tabs', wrap(async (req, res) => {
  const profileId = assertProfileId(req.query.profileId);
  assertProfileNotInTransition(profileId);
  if (!isProfileRunning(profileId)) {
    return res.json({ ok: true, running: false, tabs: [] });
  }
  const inst = getActiveInstanceForProfile(profileId);
  const tabs = await inst.listTabs();
  return res.json({ ok: true, running: true, tabs });
}));

router.post('/managed-browser/tabs/new', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  if (req.body.url !== undefined && req.body.url !== null && req.body.url !== '') {
    const syn = validateUrlSyntax(req.body.url);
    if (!syn.ok) throw new ManagedBrowserError(syn.status, syn.code, syn.error);
  }
  const inst = getActiveInstanceForProfile(profileId);
  res.json(await inst.openNewTab(req.body.url));
}));

router.post('/managed-browser/tabs/activate', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const tabId = assertTabId(req.body.tabId);
  const inst = getActiveInstanceForProfile(profileId);
  res.json(await inst.activateTab(tabId));
}));

router.post('/managed-browser/tabs/close', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const tabId = assertTabId(req.body.tabId);
  const inst = getActiveInstanceForProfile(profileId);
  res.json(await inst.closeTab(tabId));
}));

router.post('/managed-browser/tabs/back', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const tabId = assertTabId(req.body.tabId, { optional: true });
  const inst = getActiveInstanceForProfile(profileId);
  res.json(await inst.navigateHistory(tabId, 'back'));
}));

router.post('/managed-browser/tabs/forward', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const tabId = assertTabId(req.body.tabId, { optional: true });
  const inst = getActiveInstanceForProfile(profileId);
  res.json(await inst.navigateHistory(tabId, 'forward'));
}));

router.post('/managed-browser/tabs/reload', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const tabId = assertTabId(req.body.tabId, { optional: true });
  const inst = getActiveInstanceForProfile(profileId);
  res.json(await inst.reloadTab(tabId));
}));

router.post('/managed-browser/navigate', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const tabId = assertTabId(req.body.tabId, { optional: true });
  const syn = validateUrlSyntax(req.body.url);
  if (!syn.ok) throw new ManagedBrowserError(syn.status, syn.code, syn.error);
  const inst = getActiveInstanceForProfile(profileId);
  res.json(await inst.navigateTab(tabId, req.body.url));
}));

router.get('/managed-browser/screenshot', wrap(async (req, res) => {
  const profileId = assertProfileId(req.query.profileId);
  const tabId = req.query.tabId !== undefined && req.query.tabId !== '' ? assertTabId(String(req.query.tabId)) : null;
  let maxWidth = 960;
  if (req.query.maxWidth !== undefined) {
    const rawW = String(req.query.maxWidth);
    if (!/^\d+$/.test(rawW)) {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'maxWidth 须为 240..1280 之间的整数');
    }
    maxWidth = Number(rawW);
    if (maxWidth < 240 || maxWidth > 1280) {
      throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'maxWidth 须为 240..1280 之间的整数');
    }
  }
  const inst = getActiveInstanceForProfile(profileId);
  const { buf, throttled } = await inst.captureScreenshot(tabId, maxWidth);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  if (throttled) res.setHeader('X-Screenshot-Throttled', '1');
  res.status(200).send(buf);
}));

// §6 1A 统一评论交互与 AI 联动
router.post('/managed-browser/annotations/capture', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const tabId = assertTabId(req.body.tabId, { optional: true });
  if (req.body.mode !== 'selection' && req.body.mode !== 'element') {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'mode 须为 selection 或 element');
  }
  const inst = getActiveInstanceForProfile(profileId);
  res.json(await inst.captureAnnotation(tabId, req.body.mode));
}));

router.post('/managed-browser/annotations/format', json34k, wrap(async (req, res) => {
  const formatted = formatAnnotationsPrompt({
    items: req.body.items,
    headerNote: req.body.headerNote,
  });
  res.json({ ok: true, ...formatted });
}));

router.get('/managed-browser/annotations/events', wrap(async (req, res) => {
  const profileId = assertProfileId(req.query.profileId);
  const tabId = req.query.tabId !== undefined && req.query.tabId !== '' ? assertTabId(String(req.query.tabId)) : null;
  const inst = getActiveInstanceForProfile(profileId);
  inst.attachAnnotationSse(req, res, tabId);
}));

router.post('/managed-browser/annotations/mode', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const tabId = assertTabId(req.body.tabId, { optional: true });
  if (typeof req.body.active !== 'boolean') {
    throw new ManagedBrowserError(400, 'MB_INVALID_INPUT', 'active 必须为布尔值');
  }
  const inst = getActiveInstanceForProfile(profileId);
  res.json(await inst.setAnnotationMode(tabId, req.body.active));
}));

router.get('/managed-browser/annotations', wrap(async (req, res) => {
  const profileId = assertProfileId(req.query.profileId);
  const tabId = req.query.tabId !== undefined && req.query.tabId !== '' ? assertTabId(String(req.query.tabId)) : null;
  const inst = getActiveInstanceForProfile(profileId);
  res.json(inst.getAnnotations(tabId));
}));

router.post('/managed-browser/annotations', json12k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const tabId = assertTabId(req.body.tabId, { optional: true });
  sanitizeAnnotationFields(req.body, { requireComment: true });
  const inst = getActiveInstanceForProfile(profileId);
  const created = inst.addAnnotation(tabId, req.body);
  res.status(201).json(created);
}));

router.patch('/managed-browser/annotations/:id', json8k, wrap(async (req, res) => {
  const profileId = assertProfileId(req.body.profileId);
  const tabId = assertTabId(req.body.tabId, { optional: true });
  const annId = assertAnnotationId(req.params.id);
  const inst = getActiveInstanceForProfile(profileId);
  res.json(inst.patchAnnotation(tabId, annId, req.body.comment));
}));

router.delete('/managed-browser/annotations/:id', wrap(async (req, res) => {
  const profileId = assertProfileId(req.query.profileId);
  const tabId = req.query.tabId !== undefined && req.query.tabId !== '' ? assertTabId(String(req.query.tabId)) : null;
  const annId = assertAnnotationId(req.params.id);
  const inst = getActiveInstanceForProfile(profileId);
  res.json(inst.deleteAnnotation(tabId, annId));
}));

router.delete('/managed-browser/annotations', wrap(async (req, res) => {
  const profileId = assertProfileId(req.query.profileId);
  const tabId = req.query.tabId !== undefined && req.query.tabId !== '' ? assertTabId(String(req.query.tabId)) : null;
  const inst = getActiveInstanceForProfile(profileId);
  res.json(inst.clearAnnotations(tabId));
}));

router.post('/managed-browser/handoff', json8k, wrap(async (req, res) => {
  res.json(await generateHandoff(req.body));
}));

// ── 选项 A 独立内部 MCP 通道（挂载在 25mb jsonParser / window-gate / authMiddleware 之前，5 重独立门禁）──

const LOOPBACK_HOST_HDR_RE = /^(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;

export const managedBrowserInternalMcpRouter = Router();

managedBrowserInternalMcpRouter.post('/internal/managed-browser-mcp/:tool', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  // 1) 本机回环直连套接字校验
  if (!isDirectLocalReq(req) || hasCfMarkerHeaders(req)) {
    return res.status(403).json({ ok: false, code: 'MB_LOCAL_ONLY', error: '内部 MCP 通道仅限本机回环' });
  }
  // 2) Host 仅限回环字面量（127.0.0.1:<port> / [::1]:<port>）
  const rawHost = String(req.headers?.host || '').trim().toLowerCase();
  if (!LOOPBACK_HOST_HDR_RE.test(rawHost)) {
    return res.status(403).json({ ok: false, code: 'MB_LOCAL_ONLY', error: '内部 MCP 通道 Host 必须为回环字面量' });
  }
  // 3) 硬拒任何携带 Origin 或 Sec-Fetch-Site 的浏览器源请求
  if (req.headers?.origin !== undefined || req.headers?.['sec-fetch-site'] !== undefined) {
    return res.status(403).json({ ok: false, code: 'MB_LOCAL_ONLY', error: '内部 MCP 通道拒绝浏览器源请求' });
  }
  // 4) 仅认单值会话级内存令牌 X-CGUI-MB-Token，硬拒仅持 x-cgui-grant-token 的请求
  if (countHeaderOccurrences(req.rawHeaders, 'x-cgui-mb-token') !== 1) {
    return res.status(403).json({ ok: false, code: 'MB_GRANT_FORBIDDEN', error: '缺少有效的内部 MCP 会话令牌' });
  }
  const verified = verifyManagedBrowserMcpToken(req.headers['x-cgui-mb-token']);
  if (!verified) {
    return res.status(403).json({ ok: false, code: 'MB_GRANT_FORBIDDEN', error: '内部 MCP 会话令牌无效或已吊销' });
  }
  req.mbMcpSession = verified;
  return next();
}, json8k, wrap(async (req, res) => {
  // 每次调用实时复检 disableBrowserTools 与 aiBridgeEnabled
  let cuGrants = null;
  try { cuGrants = readGrants(); } catch { cuGrants = null; }
  if (disableBrowserToolsGranted(cuGrants)) {
    throw new ManagedBrowserError(409, 'MB_BROWSER_TOOLS_DISABLED', '已开启「禁用内置浏览器工具」');
  }
  if (!getManagedBrowserSettings().aiBridgeEnabled) {
    throw new ManagedBrowserError(409, 'MB_AI_BRIDGE_UNAVAILABLE', '独立受控 AI 桥接已关闭');
  }

  const tool = String(req.params.tool || '');
  const body = req.body || {};
  const profileId = assertProfileId(body.profileId);

  if (tool === 'mb_status') {
    assertProfileNotInTransition(profileId);
    const running = isProfileRunning(profileId);
    const inst = running ? getActiveInstanceForProfile(profileId) : null;
    return res.json({
      ok: true,
      running,
      profileId,
      tabCount: inst ? inst.tabs.size : 0,
    });
  }
  const inst = getActiveInstanceForProfile(profileId);
  if (tool === 'mb_tabs') {
    return res.json({ ok: true, tabs: await inst.listTabs() });
  }
  if (tool === 'mb_open_tab') {
    return res.json(await inst.openNewTab(body.url));
  }
  if (tool === 'mb_navigate') {
    return res.json(await inst.navigateTab(body.tabId, body.url));
  }
  if (tool === 'mb_snapshot') {
    return res.json(await inst.mcpSnapshot(body.tabId));
  }
  if (tool === 'mb_click') {
    return res.json(await inst.mcpClick(body.tabId, body.selector));
  }
  if (tool === 'mb_type') {
    return res.json(await inst.mcpType(body.tabId, body.selector, body.text));
  }
  if (tool === 'mb_scroll') {
    return res.json(await inst.mcpScroll(body.tabId, body.deltaX, body.deltaY));
  }
  if (tool === 'mb_screenshot') {
    const maxW = body.maxWidth === undefined ? 960 : Number(body.maxWidth);
    const clampedW = Number.isInteger(maxW) && maxW >= 240 && maxW <= 1280 ? maxW : 960;
    const { buf, throttled, tabId } = await inst.captureScreenshot(body.tabId, clampedW);
    return res.json({ ok: true, tabId, throttled, imageBase64: buf.toString('base64') });
  }
  throw new ManagedBrowserError(404, 'MB_INVALID_INPUT', `未知受控浏览器工具: ${tool}`);
}));

export default router;
