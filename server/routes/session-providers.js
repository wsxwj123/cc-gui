// r376: 会话级服务商隔离 HTTP 路由（全部绝对仅限本机访问，双检 !isLocalReq，静态 /reset 严格注册在动态 :sessionId 之前）。
import express, { Router } from 'express';
import { isLocalReq } from '../services/auth.js';
import {
  getSessionProviderBinding,
  setSessionProviderBinding,
  resetSessionProviderStore,
  isSessionProviderError,
  SessionProviderError,
} from '../services/session-providers.js';

const router = Router();
const routeJsonParser = express.json({ limit: '16kb', strict: true });

function rejectIfNotLocal(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (isLocalReq(req)) return false;
  if (String(req.method || 'GET').toUpperCase() === 'HEAD') {
    res.status(403).end();
    return true;
  }
  res.status(403).json({
    ok: false,
    code: 'LOCAL_ONLY',
    error: '会话服务商绑定接口仅限本机访问',
  });
  return true;
}

function parseDraftQueryParam(raw) {
  if (raw === undefined) return false;
  if (typeof raw !== 'string') {
    throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', 'draft 查询参数必须为 true 或 false');
  }
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1') return true;
  if (lower === 'false' || lower === '0' || lower === '') return false;
  throw new SessionProviderError(400, 'INVALID_PROVIDER_BINDING', 'draft 查询参数必须为 true 或 false');
}

function sendError(res, err) {
  res.setHeader('Cache-Control', 'no-store');
  if (isSessionProviderError(err)) {
    return res.status(err.status).json({
      ok: false,
      code: err.code,
      error: err.message,
    });
  }
  return res.status(500).json({
    ok: false,
    code: 'INTERNAL_ERROR',
    error: '会话服务商绑定处理失败',
  });
}

// 拦截含 .. 穿越或多段编码斜杠的畸形 /api/sessions/<bad>/provider 路径，防止穿透到 SPA fallback 返回 200 HTML
router.use((req, res, next) => {
  const literal = typeof req.literalPath === 'string' ? req.literalPath : '';
  const orig = typeof req.originalUrl === 'string' ? req.originalUrl.split('?')[0] : '';
  const target = literal || orig;
  const multiOrDotDotProvider = /^\/api\/sessions\/.+\/provider(?:\/|$)/i.test(target)
    && (req.hasDotDotSegment === true || !/^\/api\/sessions\/[^/]+\/provider\/?$/i.test(target));
  if (!multiOrDotDotProvider) return next();
  if (rejectIfNotLocal(req, res)) return;
  res.setHeader('Cache-Control', 'no-store');
  return res.status(400).json({
    ok: false,
    code: 'INVALID_PROVIDER_BINDING',
    error: '会话编号格式不合法',
  });
});

// 静态路由严格注册在动态 :sessionId 之前
router.post('/sessions/provider-bindings/reset', (req, res, next) => {
  if (rejectIfNotLocal(req, res)) return;
  routeJsonParser(req, res, (parseErr) => {
    if (parseErr) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(400).json({
        ok: false,
        code: 'INVALID_PROVIDER_BINDING',
        error: '请求体必须是合法 JSON 对象',
      });
    }
    return next();
  });
}, async (req, res) => {
  try {
    const out = await resetSessionProviderStore({
      confirmReset: req.body?.confirmReset,
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(out);
  } catch (err) {
    return sendError(res, err);
  }
});

router.get('/sessions/:sessionId/provider', async (req, res) => {
  if (rejectIfNotLocal(req, res)) return;
  try {
    const draft = parseDraftQueryParam(req.query?.draft);
    const out = await getSessionProviderBinding(req.params.sessionId, { draft });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(out);
  } catch (err) {
    return sendError(res, err);
  }
});

router.put('/sessions/:sessionId/provider', (req, res, next) => {
  if (rejectIfNotLocal(req, res)) return;
  routeJsonParser(req, res, (parseErr) => {
    if (parseErr) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(400).json({
        ok: false,
        code: 'INVALID_PROVIDER_BINDING',
        error: '请求体必须是合法 JSON 对象',
      });
    }
    return next();
  });
}, async (req, res) => {
  try {
    const out = await setSessionProviderBinding(req.params.sessionId, req.body);
    res.setHeader('Cache-Control', 'no-store');
    return res.json(out);
  } catch (err) {
    return sendError(res, err);
  }
});

export function sessionProvidersBodyErrorHandler(err, req, res, next) {
  if (!err || res.headersSent) return next(err);
  const np = typeof req?.normalizedPath === 'string' ? req.normalizedPath : (req?.path || '');
  const isTarget = /^\/api\/sessions\/[^/]+\/provider(?:\/|$)/i.test(np)
    || /^\/api\/sessions\/provider-bindings\/reset(?:\/|$)/i.test(np);
  if (!isTarget) return next(err);
  if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400)) {
    res.setHeader('Cache-Control', 'no-store');
    if (!isLocalReq(req)) {
      if (String(req.method || 'GET').toUpperCase() === 'HEAD') return res.status(403).end();
      return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '会话服务商绑定接口仅限本机访问' });
    }
    return res.status(400).json({ ok: false, code: 'INVALID_PROVIDER_BINDING', error: '请求体必须是合法 JSON 对象' });
  }
  return next(err);
}

export default router;
