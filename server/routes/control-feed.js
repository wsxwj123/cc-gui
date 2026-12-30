// r377: 总控推送更新与每日金句本地 HTTP 路由。
// 覆盖 4 条路径：
//   - GET /api/control-feed（本机与公网受限只读；受限态禁 query 且省略外部链接）
//   - GET / PUT /api/prefs/control-feed（读支持受限脱敏；写仅本机 403 LOCAL_ONLY）
//   - POST /api/control-feed/refresh（仅本机 403 LOCAL_ONLY）
//   - POST /api/control-feed/dismiss（仅本机 403 LOCAL_ONLY）
// 全部响应恒带 Cache-Control: no-store，不支持的 HTTP 方法显式返回 405 + Cache-Control: no-store；
// 跳过全局 25mb JSON 解析器，确保严格遵循 401 -> 403 LOCAL_ONLY -> 405 -> 400 INVALID_INPUT 优先序。
import { Router } from 'express';
import { isLocalReq } from '../services/auth.js';
import {
  hasAnyQueryParam,
  isTunnelRestrictedRead,
  isTunnelRestrictedReq,
} from '../services/local-only-gate.js';
import {
  ControlFeedRouteError,
  dismissControlFeedItem,
  getControlFeedPrefsView,
  getControlFeedSummary,
  refreshControlFeed,
  updateControlFeedPrefs,
} from '../services/control-feed.js';
import {
  hasPrototypePollutionKey,
  isPlainObject,
} from '../utils/control-feed-schema.js';

const router = Router();
const CONTROL_FEED_JSON_BODY_LIMIT = 16 * 1024;
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

function setNoStore(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

function isJsonMediaType(contentType) {
  if (typeof contentType !== 'string' || !contentType.trim()) return false;
  return contentType.split(';')[0].trim().toLowerCase() === 'application/json';
}

function requireLocalOnlyWrite(req, res, next) {
  setNoStore(res);
  if (!isLocalReq(req) || isTunnelRestrictedReq(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，远程访问已拦截',
    });
  }
  return next();
}

function readStrictControlFeedJsonBody(req, res, next) {
  setNoStore(res);
  const contentType = req.headers?.['content-type'];
  if (!isJsonMediaType(contentType)) {
    return res.status(400).json({
      ok: false,
      code: 'INVALID_INPUT',
      error: 'Content-Type 必须为 application/json',
    });
  }
  const rawCe = req.headers?.['content-encoding'];
  if (rawCe !== undefined && rawCe !== null) {
    const ce = String(rawCe).trim().toLowerCase();
    if (ce !== '' && ce !== 'identity') {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_INPUT',
        error: '不支持压缩请求体',
      });
    }
  }
  const declaredLen = req.headers?.['content-length'] !== undefined ? Number(req.headers['content-length']) : Number.NaN;
  if (Number.isFinite(declaredLen) && declaredLen > CONTROL_FEED_JSON_BODY_LIMIT) {
    res.setHeader('Connection', 'close');
    return res.status(400).json({
      ok: false,
      code: 'INVALID_INPUT',
      error: '请求体超过允许大小上限',
    });
  }

  const chunks = [];
  let total = 0;
  let finished = false;

  const onData = (chunk) => {
    if (finished) return;
    total += chunk.length;
    if (total > CONTROL_FEED_JSON_BODY_LIMIT) {
      finished = true;
      chunks.length = 0;
      req.off('data', onData);
      req.pause();
      res.setHeader('Connection', 'close');
      res.once('finish', () => {
        try { req.destroy(); } catch {}
      });
      res.status(400).json({
        ok: false,
        code: 'INVALID_INPUT',
        error: '请求体超过允许大小上限',
      });
      return;
    }
    chunks.push(chunk);
  };
  req.on('data', onData);

  req.on('error', () => {
    if (finished || res.headersSent) return;
    finished = true;
    res.status(400).json({
      ok: false,
      code: 'INVALID_INPUT',
      error: '读取请求体失败',
    });
  });

  req.on('end', () => {
    if (finished || res.headersSent) return;
    finished = true;
    if (total === 0) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_INPUT',
        error: '请求体不能为空',
      });
    }
    let text;
    try {
      text = utf8FatalDecoder.decode(Buffer.concat(chunks));
    } catch {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_INPUT',
        error: '请求体必须为合法 UTF-8 编码',
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_INPUT',
        error: '请求体必须为合法 JSON 对象',
      });
    }
    if (!isPlainObject(parsed) || hasPrototypePollutionKey(parsed)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_INPUT',
        error: '请求体必须为合法 JSON 对象',
      });
    }
    req.body = parsed;
    return next();
  });
}

function methodNotAllowed(allowedMethods) {
  const allowHeader = allowedMethods.join(', ');
  return (_req, res) => {
    setNoStore(res);
    res.setHeader('Allow', allowHeader);
    return res.status(405).json({
      ok: false,
      code: 'METHOD_NOT_ALLOWED',
      error: `不支持该 HTTP 方法，仅允许：${allowHeader}`,
    });
  };
}

// ── 1. GET /api/control-feed ────────────────────────────────────────────────

router.get('/control-feed', (req, res) => {
  setNoStore(res);
  const restricted = isTunnelRestrictedRead(req);
  if (restricted && hasAnyQueryParam(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '公网受限模式下禁止附带查询参数',
    });
  }
  return res.json(getControlFeedSummary({ redacted: restricted }));
});
router.all('/control-feed', methodNotAllowed(['GET']));

// ── 2. GET / PUT /api/prefs/control-feed ────────────────────────────────────

router.get('/prefs/control-feed', (req, res) => {
  setNoStore(res);
  const restricted = isTunnelRestrictedRead(req);
  if (restricted && hasAnyQueryParam(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '公网受限模式下禁止附带查询参数',
    });
  }
  return res.json(getControlFeedPrefsView({ redacted: restricted }));
});

router.put('/prefs/control-feed', requireLocalOnlyWrite, readStrictControlFeedJsonBody, async (req, res) => {
  setNoStore(res);
  try {
    const saved = await updateControlFeedPrefs(req.body);
    return res.json(saved);
  } catch (err) {
    if (err instanceof ControlFeedRouteError) {
      return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
    }
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存配置失败，请重试' });
  }
});
router.all('/prefs/control-feed', methodNotAllowed(['GET', 'PUT']));

// ── 3. POST /api/control-feed/refresh ───────────────────────────────────────

router.post('/control-feed/refresh', requireLocalOnlyWrite, async (_req, res) => {
  setNoStore(res);
  try {
    const summary = await refreshControlFeed();
    return res.json(summary);
  } catch (err) {
    if (err instanceof ControlFeedRouteError) {
      return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
    }
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '刷新失败，请重试' });
  }
});
router.all('/control-feed/refresh', methodNotAllowed(['POST']));

// ── 4. POST /api/control-feed/dismiss ───────────────────────────────────────

router.post('/control-feed/dismiss', requireLocalOnlyWrite, readStrictControlFeedJsonBody, async (req, res) => {
  setNoStore(res);
  try {
    const body = req.body;
    const keys = Object.keys(body);
    if (keys.length !== 1 || !Object.hasOwn(body, 'id') || typeof body.id !== 'string') {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_INPUT',
        error: '请求体必须仅包含字符串字段 id',
      });
    }
    const result = await dismissControlFeedItem(body.id);
    return res.json(result);
  } catch (err) {
    if (err instanceof ControlFeedRouteError) {
      return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
    }
    return res.status(500).json({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '保存已读状态失败，请重试' });
  }
});
router.all('/control-feed/dismiss', methodNotAllowed(['POST']));

export default router;
