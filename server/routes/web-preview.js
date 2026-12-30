// r331: 本地网页预览控制路由（/api/web-preview/session POST/DELETE, /api/web-preview/status GET）
// 严格执行契约 §1.1–§1.3 确定性校验顺序：
// 1. 本机回环与父源冻结（403 PREVIEW_LOCAL_ONLY）
// 2. 媒体类型 application/json 与禁压缩体（415 PREVIEW_UNSUPPORTED_MEDIA_TYPE）
// 3. 路由级 8 KiB 请求体上限（413 PREVIEW_PAYLOAD_TOO_LARGE）
// 4. 严格 UTF-8 解码与 JSON 纯对象解析（400 PREVIEW_INVALID_INPUT）
// 5–7. URL 协议/authority/回环白名单/端口/受保护端口（web-preview-guard）
// 8. localhost 实时 DNS 全回环核验（403 PREVIEW_DNS_NOT_LOOPBACK）
// 9. 跨主机回环物理隔离 + 先绑新后关旧（503 PREVIEW_ISOLATION_UNAVAILABLE）

import net from 'node:net';
import { Router } from 'express';
import { isLocalReq } from '../services/auth.js';
import { getProxyPort as getOpenAIProxyPort } from '../services/openai-proxy.js';
import { getAnthropicProxyPort } from '../services/anthropic-proxy.js';
import { getGeminiProxyPort } from '../services/gemini-proxy.js';
import { getActiveManagedBrowserDebugPorts } from '../services/managed-browser-controller.js';
import {
  BUILTIN_DEV_PORT_CATALOG,
  readBrowserPrefs,
  registerBrowserPrefsChangedHook,
  registerDynamicProtectedPortsProvider,
  registerPreviewProxyOriginChecker,
} from '../utils/browser-prefs.js';
import { createMemorySwr } from '../utils/memory-swr.js';
import {
  MAX_JSON_BODY_BYTES,
  STATIC_PROTECTED_PORTS,
  deriveFrozenParentOrigin,
  validatePreviewUrl,
} from '../utils/web-preview-guard.js';
import {
  createOrReplacePreviewSession,
  destroyPreviewSession,
  getPreviewProxyPort,
  getPreviewStatus,
  isActivePreviewProxyOrigin,
  resolveAndVerifyTargetLoopback,
} from '../services/web-preview-proxy.js';
import {
  createLocalFilePreviewSession,
  destroyLocalFilePreviewSession,
  getActiveLocalFilePreviewPorts,
  isActiveLocalFilePreviewOrigin,
} from '../services/local-file-preview.js';

const router = Router();
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

function isJsonMediaType(contentType) {
  if (typeof contentType !== 'string' || !contentType.trim()) return false;
  return contentType.split(';')[0].trim().toLowerCase() === 'application/json';
}

function hasUnsupportedContentEncoding(req) {
  const raw = req.headers?.['content-encoding'];
  if (raw === undefined || raw === null) return false;
  const val = String(raw).trim().toLowerCase();
  return val !== '' && val !== 'identity';
}

function isPlainJsonObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function collectDynamicProtectedPorts(req, parentPort) {
  const ports = [];
  const pushPort = (v) => {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) ports.push(n);
  };
  pushPort(process.env.PORT);
  pushPort(process.env.CGUI_PORT);
  pushPort(req.socket?.localPort);
  pushPort(parentPort);
  try { pushPort(getOpenAIProxyPort()); } catch {}
  try { pushPort(getAnthropicProxyPort()); } catch {}
  try { pushPort(getGeminiProxyPort()); } catch {}
  try { pushPort(getPreviewProxyPort()); } catch {}
  try {
    for (const lfPort of getActiveLocalFilePreviewPorts()) pushPort(lfPort);
  } catch {}
  try {
    for (const mbPort of getActiveManagedBrowserDebugPorts()) pushPort(mbPort);
  } catch {}
  return ports;
}

function sendJsonError(res, status, code, error) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (status === 413 || status === 415 || status === 429) {
    res.setHeader('Connection', 'close');
  }
  return res.status(status).json({ ok: false, code, error });
}

const PROXY_MARKER_HEADERS = [
  'cf-connecting-ip',
  'cf-ray',
  'cf-visitor',
  'cf-ipcountry',
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
];

function hasEdgeProxyMarkerHeaders(req) {
  const headers = req?.headers || {};
  return PROXY_MARKER_HEADERS.some((h) => headers[h] !== undefined);
}

/**
 * 路由首道门禁：前置拦活跃预览代理源 Origin + Sec-Fetch-Site 白名单 + isLocalReq + 禁边缘代理标记头 + 推导并冻结回环 parentOrigin。
 */
function requireLocalAndParentOrigin(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.headers?.origin && (isActivePreviewProxyOrigin(req.headers.origin) || isActiveLocalFilePreviewOrigin(req.headers.origin))) {
    return sendJsonError(res, 403, 'PREVIEW_LOCAL_ONLY', '本地网页预览接口拒绝来自预览隔离代理源的嵌套访问');
  }
  const rawSfs = req.headers?.['sec-fetch-site'];
  if (rawSfs !== undefined) {
    const sfs = typeof rawSfs === 'string' ? rawSfs.trim().toLowerCase() : '';
    if (sfs !== 'same-origin' && sfs !== 'none') {
      return sendJsonError(res, 403, 'PREVIEW_LOCAL_ONLY', '本地网页预览接口拒绝跨站请求');
    }
  }
  if (!isLocalReq(req) || hasEdgeProxyMarkerHeaders(req)) {
    return sendJsonError(res, 403, 'PREVIEW_LOCAL_ONLY', '本地网页预览仅限电脑本机回环访问，远程或隧道访问已拦截');
  }
  const parent = deriveFrozenParentOrigin(req.headers);
  if (!parent.ok) {
    return sendJsonError(res, 403, 'PREVIEW_LOCAL_ONLY', parent.error);
  }
  req.previewParent = parent;
  return next();
}

/**
 * 路由级严格 8 KiB JSON 请求体读取中间件（支持非 UTF-8 兜底统一 JSON 与 DELETE 0 字节 chunked 放行）。
 */
function readStrictPreviewJsonBody({ allowEmpty = false } = {}) {
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const contentType = req.headers?.['content-type'];
    const declaredLenRaw = req.headers?.['content-length'];
    const declaredLen = declaredLenRaw !== undefined ? Number(declaredLenRaw) : Number.NaN;
    const isChunked = typeof req.headers?.['transfer-encoding'] === 'string'
      && req.headers['transfer-encoding'].trim() !== '';

    if (hasUnsupportedContentEncoding(req)) {
      return sendJsonError(res, 415, 'PREVIEW_UNSUPPORTED_MEDIA_TYPE', '不支持压缩请求体，请发送纯 UTF-8 application/json');
    }

    // POST 强制要求 Content-Type: application/json；DELETE 仅在存在非空请求体时要求
    if (!allowEmpty) {
      if (!isJsonMediaType(contentType)) {
        return sendJsonError(res, 415, 'PREVIEW_UNSUPPORTED_MEDIA_TYPE', '请求头 Content-Type 必须为 application/json');
      }
    } else if (Number.isFinite(declaredLen) && declaredLen > 0 && !isJsonMediaType(contentType)) {
      return sendJsonError(res, 415, 'PREVIEW_UNSUPPORTED_MEDIA_TYPE', '携带请求体时 Content-Type 必须为 application/json');
    }

    if (Number.isFinite(declaredLen) && declaredLen > MAX_JSON_BODY_BYTES) {
      return sendJsonError(res, 413, 'PREVIEW_PAYLOAD_TOO_LARGE', '请求体超过 8 KiB 上限');
    }

    // 若明确无体且允许空体，直接放行
    if (allowEmpty && !isChunked && (!Number.isFinite(declaredLen) || declaredLen === 0) && req.readableEnded) {
      req.body = {};
      return next();
    }

    const chunks = [];
    let totalBytes = 0;
    let finished = false;

    req.on('data', (chunk) => {
      if (finished) return;
      if (chunk.length > 0 && allowEmpty && totalBytes === 0 && !isJsonMediaType(contentType)) {
        finished = true;
        req.pause();
        sendJsonError(res, 415, 'PREVIEW_UNSUPPORTED_MEDIA_TYPE', '携带请求体时 Content-Type 必须为 application/json');
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        finished = true;
        req.pause();
        sendJsonError(res, 413, 'PREVIEW_PAYLOAD_TOO_LARGE', '请求体超过 8 KiB 上限');
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      if (finished || res.headersSent) return;
      finished = true;
      sendJsonError(res, 400, 'PREVIEW_INVALID_INPUT', '读取请求体失败');
    });

    req.on('end', () => {
      if (finished || res.headersSent) return;
      finished = true;
      if (totalBytes === 0) {
        if (allowEmpty) {
          req.body = {};
          return next();
        }
        return sendJsonError(res, 400, 'PREVIEW_INVALID_INPUT', '请求体不能为空');
      }
      const rawBuf = Buffer.concat(chunks);
      let text;
      try {
        text = strictUtf8Decoder.decode(rawBuf);
      } catch {
        return sendJsonError(res, 400, 'PREVIEW_INVALID_INPUT', '请求体不是合法的 UTF-8 编码');
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return sendJsonError(res, 400, 'PREVIEW_INVALID_INPUT', '请求体不是合法的 JSON 格式');
      }
      if (!isPlainJsonObject(parsed)) {
        return sendJsonError(res, 400, 'PREVIEW_INVALID_INPUT', '请求体必须为 JSON 对象');
      }
      req.body = parsed;
      return next();
    });
  };
}

// POST /api/web-preview/session
router.post(
  '/web-preview/session',
  requireLocalAndParentOrigin,
  readStrictPreviewJsonBody({ allowEmpty: false }),
  async (req, res) => {
    const parent = req.previewParent;
    const dynamicProtectedPorts = collectDynamicProtectedPorts(req, parent.parentPort);

    // 第 4–7 步：URL 格式、协议/authority/回环白名单、端口范围、受保护端口
    const verdict = validatePreviewUrl(req.body.url, { dynamicProtectedPorts });
    if (!verdict.ok) {
      return sendJsonError(res, verdict.status, verdict.code, verdict.error);
    }

    // 第 8 步：localhost 实时 DNS 全回环核验
    const dnsVerdict = await resolveAndVerifyTargetLoopback(verdict.hostname);
    if (!dnsVerdict.ok) {
      return sendJsonError(res, dnsVerdict.status, dnsVerdict.code, dnsVerdict.error);
    }

    // 第 9 步：跨主机物理隔离与先绑新后关旧
    const created = await createOrReplacePreviewSession({
      target: verdict,
      targetResolvedIps: dnsVerdict.ips,
      parentOrigin: parent.parentOrigin,
      parentHostname: parent.parentHostname,
      parentPort: parent.parentPort,
      dynamicProtectedPorts,
    });
    if (!created.ok) {
      return sendJsonError(res, created.status, created.code, created.error);
    }

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.status(200).json(created);
  },
);

// DELETE /api/web-preview/session
router.delete(
  '/web-preview/session',
  requireLocalAndParentOrigin,
  readStrictPreviewJsonBody({ allowEmpty: true }),
  async (req, res) => {
    const body = req.body || {};
    let sessionId = null;
    if (Object.hasOwn(body, 'sessionId')) {
      if (typeof body.sessionId !== 'string' || body.sessionId.trim() === '') {
        return sendJsonError(res, 400, 'PREVIEW_INVALID_INPUT', 'sessionId 必须为非空且非纯空白字符串');
      }
      sessionId = body.sessionId;
    }
    const result = await destroyPreviewSession({ sessionId });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.status(200).json(result);
  },
);

// GET /api/web-preview/status
router.get('/web-preview/status', requireLocalAndParentOrigin, (req, res) => {
  const rawParam = req.query?.sessionId;
  let sessionIdParam;
  if (Array.isArray(rawParam)) {
    sessionIdParam = '__DUPLICATE__';
  } else if (typeof rawParam === 'string' && rawParam.trim() !== '') {
    sessionIdParam = rawParam;
  }
  const statusPayload = getPreviewStatus({ sessionIdParam });
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.status(200).json(statusPayload);
});

// r347: POST /api/web-preview/local-file — 启动已登记工作区本地 HTML 只读隔离预览会话
router.post(
  '/web-preview/local-file',
  requireLocalAndParentOrigin,
  readStrictPreviewJsonBody({ allowEmpty: false }),
  async (req, res) => {
    const created = await createLocalFilePreviewSession({
      filePath: req.body?.filePath,
      workspaceRoot: req.body?.workspaceRoot,
    });
    if (!created.ok) {
      return sendJsonError(res, created.status, created.code, created.error);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.status(200).json(created);
  },
);

// r347: DELETE /api/web-preview/local-file — 按显式 sessionId 精准释放本地 HTML 隔离预览会话
router.delete(
  '/web-preview/local-file',
  requireLocalAndParentOrigin,
  readStrictPreviewJsonBody({ allowEmpty: false }),
  async (req, res) => {
    const rawId = req.body?.sessionId;
    if (typeof rawId !== 'string' || rawId.trim() === '') {
      return sendJsonError(res, 400, 'PREVIEW_INVALID_INPUT', 'DELETE /api/web-preview/local-file 必须提供非空字符串 sessionId');
    }
    const result = await destroyLocalFilePreviewSession(rawId.trim());
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.status(200).json(result);
  },
);

// r362: 本机活跃开发服务双栈（127.0.0.1 + ::1）探活 + 2s SWR single-flight 缓存
const DEV_SERVER_PROBE_TIMEOUT_MS = 200;
const DEV_SERVER_MAX_CANDIDATES = 16;
const devServersSwr = createMemorySwr({ ttlMs: 2000, maxEntries: 4 });

registerBrowserPrefsChangedHook(() => {
  devServersSwr.invalidate();
});

registerPreviewProxyOriginChecker((origin) => (
  isActivePreviewProxyOrigin(origin) || isActiveLocalFilePreviewOrigin(origin)
));

registerDynamicProtectedPortsProvider(() => {
  const ports = [];
  const push = (v) => {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) ports.push(n);
  };
  try { push(getOpenAIProxyPort()); } catch {}
  try { push(getAnthropicProxyPort()); } catch {}
  try { push(getGeminiProxyPort()); } catch {}
  try { push(getPreviewProxyPort()); } catch {}
  try {
    for (const p of getActiveLocalFilePreviewPorts()) push(p);
  } catch {}
  try {
    for (const p of getActiveManagedBrowserDebugPorts()) push(p);
  } catch {}
  return ports;
});

/**
 * 双栈并发探活单个回环端口：
 * - 若 127.0.0.1 连通 → 返回 `http://localhost:<port>`；
 * - 若仅 ::1 连通 → 返回 `http://[::1]:<port>`（直走 local-direct，不依赖系统 IPv6 localhost 解析）。
 */
export async function probeLoopbackDevServerPort(port, label, timeoutMs = DEV_SERVER_PROBE_TIMEOUT_MS) {
  let v4Socket = null;
  let v6Socket = null;
  let v4Done = false;
  let v6Done = false;
  let v4Alive = false;
  let v6Alive = false;

  const cleanupSocket = (s) => {
    if (!s) return;
    try { s.removeAllListeners(); } catch {}
    try { s.destroy(); } catch {}
  };

  return await new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSocket(v4Socket);
      cleanupSocket(v6Socket);
      v4Socket = null;
      v6Socket = null;
      resolve(result);
    };

    const evaluate = () => {
      if (v4Alive) {
        done({ port, url: `http://localhost:${port}`, label, alive: true });
        return;
      }
      if (v4Done && v6Done) {
        if (v6Alive) {
          done({ port, url: `http://[::1]:${port}`, label, alive: true });
        } else {
          done(null);
        }
      }
    };

    const timer = setTimeout(() => {
      v4Done = true;
      v6Done = true;
      evaluate();
    }, timeoutMs);
    timer.unref?.();

    try {
      v4Socket = net.createConnection({ host: '127.0.0.1', port });
      v4Socket.once('connect', () => {
        v4Alive = true;
        v4Done = true;
        cleanupSocket(v4Socket);
        v4Socket = null;
        evaluate();
      });
      v4Socket.once('error', () => {
        v4Done = true;
        cleanupSocket(v4Socket);
        v4Socket = null;
        evaluate();
      });
      v4Socket.once('close', () => {
        v4Done = true;
        v4Socket = null;
        evaluate();
      });
    } catch {
      v4Done = true;
    }

    try {
      v6Socket = net.createConnection({ host: '::1', port });
      v6Socket.once('connect', () => {
        v6Alive = true;
        v6Done = true;
        cleanupSocket(v6Socket);
        v6Socket = null;
        evaluate();
      });
      v6Socket.once('error', () => {
        v6Done = true;
        cleanupSocket(v6Socket);
        v6Socket = null;
        evaluate();
      });
      v6Socket.once('close', () => {
        v6Done = true;
        v6Socket = null;
        evaluate();
      });
    } catch {
      v6Done = true;
    }

    evaluate();
  });
}

export function buildDevServerCandidates(userQuickPorts = [], protectedPortsSet = new Set()) {
  const candidates = [];
  const seen = new Set();
  const push = (item) => {
    if (candidates.length >= DEV_SERVER_MAX_CANDIDATES) return;
    const port = Number(item?.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return;
    if (protectedPortsSet.has(port) || seen.has(port)) return;
    seen.add(port);
    const label = typeof item?.label === 'string' && item.label.trim() ? item.label.trim() : `Port ${port}`;
    candidates.push({ port, label });
  };
  if (Array.isArray(userQuickPorts)) {
    for (const item of userQuickPorts) push(item);
  }
  for (const item of BUILTIN_DEV_PORT_CATALOG) push(item);
  return candidates;
}

export function invalidateDevServersCache() {
  devServersSwr.invalidate();
}

// GET /api/web-preview/dev-servers
router.get('/web-preview/dev-servers', requireLocalAndParentOrigin, async (req, res) => {
  const parent = req.previewParent;
  const dynamicProtectedPorts = collectDynamicProtectedPorts(req, parent.parentPort);
  const protectedSet = new Set([...STATIC_PROTECTED_PORTS, ...dynamicProtectedPorts]);

  const { value: servers } = await devServersSwr.get('dev-servers', async () => {
    const prefs = await readBrowserPrefs({
      appPort: parent.parentPort,
      extraProtectedPorts: dynamicProtectedPorts,
    });
    const candidates = buildDevServerCandidates(prefs.quickPorts, protectedSet);
    const probed = await Promise.all(
      candidates.map((c) => probeLoopbackDevServerPort(c.port, c.label, DEV_SERVER_PROBE_TIMEOUT_MS)),
    );
    return probed.filter(Boolean);
  });

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.status(200).json({ ok: true, servers: Array.isArray(servers) ? servers : [] });
});

export default router;
