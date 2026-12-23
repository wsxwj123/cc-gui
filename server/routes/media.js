// 跨平台系统媒体桥接 HTTP 路由（状态探测、媒体控制、唤起白名单应用、同步歌词查询）。
// 所有路由挂在 server/index.js 的 authMiddleware 之后，且本路由内置局部 no-store 防缓存中间件，
// 确保独立挂载测试时同样携带 Cache-Control: no-store, no-cache, must-revalidate。
import { Router } from 'express';
import { createMediaService } from '../services/media/index.js';
import { createLyricsService, DISABLED_LYRICS_RESPONSE } from '../services/media/lyrics.js';
import { readMediaLyricsEnabledSync, registerMediaLyricsDisabledHook } from './prefs.js';
import { isAuthorized } from '../services/auth.js';

const MAX_TITLE_RAW_LEN = 400;
const MAX_TITLE_TRIM_LEN = 200;
const MAX_META_LEN = 200;
const MAX_DURATION_MS = 86_400_000;
const POSITIVE_NUM_RE = /^\d+(?:\.\d+)?$/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isStringOrUndefined(v) {
  return v === undefined || typeof v === 'string';
}

export function createMediaRouter(deps = {}) {
  const router = Router();
  const mediaService = deps.mediaService || createMediaService();
  const isLyricsEnabled = deps.isLyricsEnabled || readMediaLyricsEnabledSync;
  const lyricsService = deps.lyricsService || createLyricsService({ isEnabled: isLyricsEnabled });
  if (typeof deps.registerDisableHook === 'function' && typeof lyricsService.onDisabled === 'function') {
    deps.registerDisableHook(() => lyricsService.onDisabled());
  }

  // 路由级防缓存中间件（与 server/index.js 全局中间件双重保险，独立挂载单测也满足契约）
  router.use('/media', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  // GET /api/media/status?refresh=1
  router.get('/media/status', async (req, res) => {
    const refresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
    const data = await mediaService.getStatus({ refresh });
    res.json(data);
  });

  // POST /api/media/control { action }
  router.post('/media/control', async (req, res) => {
    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_ACTION',
        error: 'action 必须是 toggle / play / pause / next / prev 之一',
      });
    }
    const result = await mediaService.control(req.body.action);
    res.status(result.status).json(result.body);
  });

  // POST /api/media/open { app }
  router.post('/media/open', async (req, res) => {
    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_APP',
        error: 'app 必须是 auto / netease / qqmusic / kugou / kuwo / spotify / apple-music / soda 之一',
      });
    }
    const result = await mediaService.openApp(req.body.app);
    res.status(result.status).json(result.body);
  });

  // GET /api/media/lyrics?title=...&artist=...&album=...&durationMs=...
  router.get('/media/lyrics', async (req, res) => {
    // 最高优先级：联网歌词开关关闭时硬短路，零外发请求、不计限流
    if (!isLyricsEnabled()) {
      return res.json({
        ...DISABLED_LYRICS_RESPONSE,
        lines: [],
      });
    }

    const q = req.query || {};
    const { title, artist, album, durationMs: rawDuration } = q;

    // 统一拒绝重复参数数组与 qs 嵌套对象
    if (
      !isStringOrUndefined(title)
      || !isStringOrUndefined(artist)
      || !isStringOrUndefined(album)
      || !isStringOrUndefined(rawDuration)
    ) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_QUERY',
        error: '查询参数必须为单个字符串',
      });
    }

    if (typeof title !== 'string' || title.length > MAX_TITLE_RAW_LEN) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_QUERY',
        error: 'title 必须为非空字符串且原始长度不超过 400 字符',
      });
    }
    const trimmedTitle = title.trim();
    if (trimmedTitle.length < 1 || trimmedTitle.length > MAX_TITLE_TRIM_LEN) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_QUERY',
        error: 'title 去除首尾空白后长度须在 1 到 200 字符之间',
      });
    }

    if (typeof artist === 'string' && artist.length > MAX_META_LEN) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_QUERY',
        error: 'artist 长度不能超过 200 字符',
      });
    }
    if (typeof album === 'string' && album.length > MAX_META_LEN) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_QUERY',
        error: 'album 长度不能超过 200 字符',
      });
    }

    let durationMs = 0;
    if (typeof rawDuration === 'string' && rawDuration !== '') {
      if (!POSITIVE_NUM_RE.test(rawDuration)) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_QUERY',
          error: 'durationMs 必须为非负有限数字',
        });
      }
      const parsed = Number(rawDuration);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_DURATION_MS) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_QUERY',
          error: 'durationMs 超出合法范围（0..86400000）',
        });
      }
      durationMs = parsed;
    }

    const result = await lyricsService.getLyrics({
      title: trimmedTitle,
      artist: typeof artist === 'string' ? artist.trim() : '',
      album: typeof album === 'string' ? album.trim() : '',
      durationMs,
    });

    if (result?.rateLimited) {
      return res.status(429).json({
        ok: false,
        code: 'RATE_LIMITED',
        error: '歌词查询过于频繁，请稍后再试',
        retryAfterMs: result.retryAfterMs,
      });
    }

    res.json(result);
  });

  return router;
}

const MEDIA_CONTROL_RE = /^\/api\/media\/control\/?$/i;
const MEDIA_OPEN_RE = /^\/api\/media\/open\/?$/i;
const MEDIA_LYRICS_PREF_RE = /^\/api\/prefs\/media-lyrics\/?$/i;

/**
 * 接管 express.json() 对 null / 原始 JSON 字面量 / 畸形 JSON 抛出的 400 解析异常：
 * 因 express.json() 挂载早于 /api 的 no-store 中间件与路由，必须在此统一补齐防缓存头与
 * 契约错误码（且仍先校验鉴权，避免未授权远程请求绕过 401；路径先经 decodeURIComponent 规范化防编码绕过）。
 */
export function createMediaBodyErrorHandler({ checkAuthorized = isAuthorized } = {}) {
  return function mediaBodyErrorHandlerImpl(err, req, res, next) {
    const isParseError = err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400);
    if (!isParseError || res.headersSent) return next(err);

    const rawPath = String(req.originalUrl || req.url || '').split('?')[0];
    let decodedPath = rawPath;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      decodedPath = rawPath;
    }

    const isControl = req.method === 'POST' && MEDIA_CONTROL_RE.test(decodedPath);
    const isOpen = req.method === 'POST' && MEDIA_OPEN_RE.test(decodedPath);
    const isLyricsPref = req.method === 'PUT' && MEDIA_LYRICS_PREF_RE.test(decodedPath);
    if (!isControl && !isOpen && !isLyricsPref) return next(err);

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');

    if (!checkAuthorized(req)) {
      return res.status(401).json({ error: 'unauthorized', authRequired: true });
    }
    if (isControl) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_ACTION',
        error: 'action 必须是 toggle / play / pause / next / prev 之一',
      });
    }
    if (isOpen) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_APP',
        error: 'app 必须是 auto / netease / qqmusic / kugou / kuwo / spotify / apple-music / soda 之一',
      });
    }
    return res.status(400).json({
      ok: false,
      code: 'INVALID_INPUT',
      error: 'enabled 必须是布尔值',
    });
  };
}

export const mediaBodyErrorHandler = createMediaBodyErrorHandler();

export default createMediaRouter({ registerDisableHook: registerMediaLyricsDisabledHook });
