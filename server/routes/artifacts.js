// r303 / r375: 会话专属 Artifacts 聚合、审阅评论、媒体归档与全来源安全导出路由。
// 静态段路由（/comments、/media、/storage）严格注册在动态段（/:artifactId/...）之前。
import express, { Router } from 'express';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath as realpathPromise, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { isAuthorized, isLocalReq } from '../services/auth.js';
import {
  acquireMediaUploadSlot,
  ARTIFACT_PROJECT_HASH_RE,
  ArtifactStoreError,
  clearSessionArtifactMediaStorage,
  getSessionArtifactComments,
  MAX_MEDIA_CONCURRENT_UPLOADS,
  openStoredMediaForRead,
  sanitizeLogToken,
  saveArtifactReviewState,
  saveSessionArtifactComments,
  saveSessionArtifactMedia,
  validateReviewPayload,
} from '../services/artifact-store.js';
import {
  hasArtifactExportAnyQuery,
  isRemoteSensitiveHomePath,
  isTunnelRestrictedReq,
  rejectTunnelRestrictedReadQuery,
  sendSensitiveLocalOnly,
} from '../services/local-only-gate.js';
import {
  ArtifactServiceError,
  assertSessionArtifactExists,
  ensureHomeRealCached,
  getSessionArtifactDiff,
  getSessionArtifactVersion,
  hasHighRiskHiddenDirSegment,
  isProtectedArtifactPath,
  isUnderConfigDir,
  listSessionArtifacts,
  resolveEffConfigDir,
} from '../services/session-artifacts.js';
import {
  hasUnsafeDotSegments,
  hasWindowsReservedOrAds,
  isKnownArtifactId,
  stripLocalWinLongPrefix,
} from '../utils/artifact-id.js';
import {
  buildFileValidators,
  matchesIfNoneMatch,
  matchesIfRange,
  parseByteRange,
} from '../utils/byte-range.js';
import {
  getOrCreateThumbnail,
  isThumbCandidateExt,
  isThumbSourceSizeEligible,
  parseThumbQueryParams,
  peekThumbnailCache,
} from '../services/image-thumbnail.js';
import {
  isPathInside,
  PATH_GATE_TIMEOUT_MS,
  realpathOutcome,
} from '../utils/safe-path.js';
import { isSessionIdShape } from '../services/session-reader.js';

export const MAX_EXPORT_BYTES = 1024 * 1024; // 1 MiB
export const EXPORT_SAFE_EXTS = Object.freeze(new Set([
  'md', 'txt', 'html', 'svg', 'mmd', 'jsx', 'tsx', 'json', 'csv', 'css', 'yaml', 'yml',
]));

const POS_INT_RE = /^[1-9]\d*$/;
const ILLEGAL_PATH_CTRL_RE = /[\x00-\x1f\x7f"]/;
const MAX_SANITIZED_FILENAME_LEN = 120;
const WIN_SHORT_CLAUDE_SEG_RE = /^claude~\d+$/i;

function parsePositiveInt(val) {
  if (typeof val !== 'string' || !POS_INT_RE.test(val)) return null;
  const n = Number(val);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function validateRouteSessionQuery(req, res, { allowDiffParams = false, allowMediaThumbParams = false } = {}) {
  const m = String(req?.method || 'GET').toUpperCase();
  if ((m === 'GET' || m === 'HEAD') && rejectTunnelRestrictedReadQuery(req, res, { allowDiffParams, allowMediaThumbParams })) {
    return null;
  }
  const { projectHash } = req.query;
  if (typeof projectHash !== 'string' || !ARTIFACT_PROJECT_HASH_RE.test(projectHash)) {
    res.setHeader('Cache-Control', 'no-store');
    if (m === 'HEAD') {
      res.status(400).end();
      return null;
    }
    res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: '缺少或非法的必填参数 projectHash' });
    return null;
  }
  const sessionId = req.params.sessionId;
  if (typeof sessionId !== 'string' || !isSessionIdShape(sessionId)) {
    res.setHeader('Cache-Control', 'no-store');
    if (m === 'HEAD') {
      res.status(400).end();
      return null;
    }
    res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: 'sessionId 格式无效' });
    return null;
  }
  return { sessionId, projectHash };
}

function rejectTunnelRestrictedWrite(req, res) {
  if (!isTunnelRestrictedReq(req)) return false;
  res.setHeader('Cache-Control', 'no-store');
  res.status(403).json({
    ok: false,
    code: 'LOCAL_ONLY',
    error: '该操作仅限电脑本机执行，公网受限访问已拦截',
  });
  return true;
}

function sendArtifactError(req, res, err, fallbackCode, fallbackMsg, reqSignal = null) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
    if (req?.aborted || reqSignal?.aborted) return;
  }
  res.setHeader('Cache-Control', 'no-store');
  const isHead = String(req?.method || 'GET').toUpperCase() === 'HEAD';
  if (err instanceof ArtifactStoreError) {
    if (err.headers && typeof err.headers === 'object') {
      for (const [k, v] of Object.entries(err.headers)) {
        res.setHeader(k, v);
      }
    }
    if (isHead) return res.status(err.status).end();
    return res.status(err.status).json({
      ok: false,
      code: err.code,
      error: err.message,
      ...(err.extra && typeof err.extra === 'object' ? err.extra : {}),
    });
  }
  if (err instanceof ArtifactServiceError) {
    if (isHead) return res.status(err.status).end();
    return res.status(err.status).json({
      ok: false,
      code: err.code,
      error: err.message,
    });
  }
  // r243 零路径回显原则：500 统一固定中文错误与稳定错误码，仅后台记录脱敏错误类型
  console.error(`[artifacts] ${fallbackCode}:`, sanitizeLogToken(err?.code || err?.name || 'Error'));
  if (isHead) return res.status(500).end();
  return res.status(500).json({
    ok: false,
    code: fallbackCode,
    error: fallbackMsg,
  });
}

function extractRawMediaSegment(req) {
  const rawUrl = typeof req.originalUrl === 'string' ? req.originalUrl : (req.url || '');
  const pathOnly = rawUrl.split('?')[0];
  const marker = '/artifacts/media/';
  const idx = pathOnly.toLowerCase().indexOf(marker);
  if (idx < 0) return '';
  let seg = pathOnly.slice(idx + marker.length);
  if (seg.endsWith('/')) seg = seg.slice(0, -1);
  return seg;
}

function hasProtectedClaudeShortNameSegment(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const { path: stripped } = stripLocalWinLongPrefix(rawPath);
  const segs = stripped.split(/[/\\]+/).filter(Boolean);
  for (const seg of segs) {
    const clean = seg.replace(/[. ]+$/, '');
    if (WIN_SHORT_CLAUDE_SEG_RE.test(clean)) return true;
  }
  return false;
}

async function resolveDeepestExistingAncestorReal(targetPath, { timeoutMs, realpathOf }) {
  let cur = targetPath;
  for (let i = 0; i < 64; i += 1) {
    const out = await realpathOutcome(cur, { timeoutMs, realpathOf, stuckKind: 'gate' });
    if (out.timedOut) return { timedOut: true, real: null, error: null };
    if (out.real) return { timedOut: false, real: out.real, error: null };
    if (out.error && out.error.code !== 'ENOENT' && out.error.code !== 'ENOTDIR') {
      return { timedOut: false, real: null, error: out.error };
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) return { timedOut: false, real: null, error: out.error || null };
    cur = parent;
  }
  return { timedOut: false, real: null, error: null };
}

/**
 * 纯白名单扩展名定型（按小写归一化比对）：
 * - 允许直接保留白名单后缀（保留原始大小写如 `.MD` / `.HTML`）；
 * - 无扩展名或非白名单后缀（含可执行后缀 `.sh`/`.command`/`.bat`/`.ps1`/`.js`/`.py` 等）一律强制追加 `.txt`。
 */
export function enforceExportFileName(baseName) {
  const ext = extname(baseName);
  const extLower = ext.length > 1 ? ext.slice(1).toLowerCase() : '';
  if (!extLower || !EXPORT_SAFE_EXTS.has(extLower)) {
    return `${baseName}.txt`;
  }
  return baseName;
}

/**
 * 未传 targetPath 时的建议文件名清洗：
 * 去除路径分隔符、`<>:"/\|?*`、控制字符，剥离前导 `.` 与尾空格/点号，
 * 命中 Windows 保留设备名加前缀 `artifact_`，再按小写白名单定型。
 */
export function sanitizeDefaultExportFileName(rawName) {
  let s = typeof rawName === 'string' ? rawName.trim() : '';
  s = s.replace(/[/\\<>:"|?*\x00-\x1f\x7f]/g, '_');
  s = s.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '');
  if (!s) s = 'artifact.txt';
  if (s.length > MAX_SANITIZED_FILENAME_LEN) {
    const ext = extname(s);
    const keepExt = ext.length > 1 && ext.length <= 12 ? ext : '';
    const stemMax = Math.max(1, MAX_SANITIZED_FILENAME_LEN - keepExt.length);
    s = s.slice(0, stemMax) + keepExt;
  }
  if (hasWindowsReservedOrAds(s)) {
    s = `artifact_${s}`;
  }
  return enforceExportFileName(s);
}

function runJsonParser(parser, req, res) {
  return new Promise((resolve, reject) => {
    parser(req, res, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export function mapScopedBodyError(err, kind) {
  if (!err || typeof err.type !== 'string' || !(err.status >= 400 && err.status < 500)) {
    return null;
  }
  if (err.type === 'entity.too.large' || err.status === 413) {
    if (kind === 'comments') {
      return new ArtifactStoreError(413, 'ARTIFACT_COMMENTS_TOO_LARGE', '评论请求体超过 2 MiB 上限');
    }
    if (kind === 'media') {
      return new ArtifactStoreError(413, 'ARTIFACT_QUOTA_EXCEEDED', '媒体上传请求体超过 24 MiB 上限');
    }
    return new ArtifactStoreError(413, 'ARTIFACT_QUOTA_EXCEEDED', '审阅请求体超过 2 MiB 上限');
  }
  if (err.type === 'entity.parse.failed') {
    return new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '请求 JSON 格式错误');
  }
  if (err.type === 'encoding.unsupported' || err.type === 'charset.unsupported' || err.status === 415) {
    return new ArtifactStoreError(415, 'ARTIFACT_INVALID_PARAM', '不支持的请求内容编码或字符集');
  }
  return new ArtifactStoreError(400, 'ARTIFACT_INVALID_PARAM', '请求体无法解析或格式不合法');
}

const ARTIFACT_MEDIA_POST_PATH_RE = /^\/api\/sessions\/[^/]+\/artifacts\/media$/i;
const ARTIFACT_COMMENTS_PUT_PATH_RE = /^\/api\/sessions\/[^/]+\/artifacts\/comments$/i;
const ARTIFACT_REVIEW_PUT_PATH_RE = /^\/api\/sessions\/[^/]+\/artifacts\/[^/]+\/review$/i;
const ARTIFACT_ENCODED_POST_SEG_RE = /^\/api\/sessions\/[^/]+\/artifacts\/[^/]*%/i;
const ARTIFACT_ENCODED_PUT_SEG_RE = /^\/api\/sessions\/[^/]+\/artifacts\/(?:[^/]*%|[^/]+\/[^/]*%)/i;

/**
 * 判断请求是否应跳过 server/index.js 全局 25mb JSON 解析器，交由产物路由级严格解析器处理。
 * 对 POST 与 PUT 对称拦截关键段百分号编码变体（如 %6dedia / %63omments / %72eview），防止回落全局 25mb 解析器。
 */
export function isArtifactRouteScopedJsonParserPath(req) {
  const m = String(req?.method || '').toUpperCase();
  if (m !== 'POST' && m !== 'PUT') return false;
  const rawUrl = typeof req.originalUrl === 'string' ? req.originalUrl : (req.url || '');
  const rawPathOnly = rawUrl.split('?')[0];
  const rawCollapsed = rawPathOnly.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  const candidates = [
    req.normalizedPath || '',
    req.literalPath || '',
    (req.path || '').toLowerCase().replace(/\/+$/, ''),
    rawCollapsed.toLowerCase(),
  ].filter(Boolean);

  if (m === 'POST') {
    for (const c of candidates) {
      if (ARTIFACT_MEDIA_POST_PATH_RE.test(c)) return true;
    }
    if (ARTIFACT_ENCODED_POST_SEG_RE.test(rawCollapsed)) return true;
    return false;
  }
  for (const c of candidates) {
    if (ARTIFACT_COMMENTS_PUT_PATH_RE.test(c) || ARTIFACT_REVIEW_PUT_PATH_RE.test(c)) return true;
  }
  if (ARTIFACT_ENCODED_PUT_SEG_RE.test(rawCollapsed)) return true;
  return false;
}

export function createArtifactsRouter({
  realpathOf = realpathPromise,
  realpathTimeoutMs = PATH_GATE_TIMEOUT_MS,
  getHome = homedir,
  getConfigDir = null,
  mediaLimits = {},
  maxConcurrentMediaUploads = MAX_MEDIA_CONCURRENT_UPLOADS,
} = {}) {
  const router = Router();
  const mediaJsonParser = express.json({ limit: '24mb' });
  const metaJsonParser = express.json({ limit: '2mb' });

  const resolveConfigDir = (home) => {
    if (typeof getConfigDir === 'function') {
      const injected = getConfigDir(home);
      if (typeof injected === 'string' && injected.trim()) return injected.trim();
    }
    return resolveEffConfigDir(home, null, getHome === homedir ? undefined : home);
  };

  // ── 静态段优先（必须注册在 /:artifactId/... 之前） ─────────────────────────

  // 1.1 GET/HEAD /api/sessions/:sessionId/artifacts?projectHash=...
  router.get('/sessions/:sessionId/artifacts', async (req, res) => {
    const parsed = validateRouteSessionQuery(req, res);
    if (!parsed) return;

    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);
    try {
      const home = getHome();
      const configDir = resolveConfigDir(home);
      const data = await listSessionArtifacts({
        sessionId: parsed.sessionId,
        projectHash: parsed.projectHash,
        signal: ac.signal,
        home,
        configDir,
      });
      res.json(data);
    } catch (err) {
      sendArtifactError(req, res, err, 'ARTIFACT_LOAD_FAILED', '读取会话产物列表失败，请稍后重试', ac.signal);
    } finally {
      res.off('close', onClose);
    }
  });

  // 1.2 GET/HEAD /api/sessions/:sessionId/artifacts/comments?projectHash=...
  router.get('/sessions/:sessionId/artifacts/comments', async (req, res) => {
    const parsed = validateRouteSessionQuery(req, res);
    if (!parsed) return;
    try {
      const home = getHome();
      const data = await getSessionArtifactComments(parsed.projectHash, parsed.sessionId, { home });
      res.setHeader('Cache-Control', 'no-store');
      return res.json(data);
    } catch (err) {
      return sendArtifactError(req, res, err, 'ARTIFACT_STORE_FAILED', '读取产物评论草稿失败，请稍后重试');
    }
  });

  // 1.3 PUT /api/sessions/:sessionId/artifacts/comments?projectHash=...（2 MiB 局部解析 + 乐观锁）
  router.put('/sessions/:sessionId/artifacts/comments', async (req, res) => {
    if (rejectTunnelRestrictedWrite(req, res)) return;
    const parsed = validateRouteSessionQuery(req, res);
    if (!parsed) return;
    try {
      await runJsonParser(metaJsonParser, req, res);
    } catch (err) {
      const mapped = mapScopedBodyError(err, 'comments');
      if (mapped) return sendArtifactError(req, res, mapped, 'ARTIFACT_INVALID_PARAM', '评论请求体格式错误');
      return sendArtifactError(req, res, err, 'ARTIFACT_STORE_FAILED', '解析评论请求失败');
    }
    try {
      const home = getHome();
      const data = await saveSessionArtifactComments(parsed.projectHash, parsed.sessionId, req.body, { home });
      res.setHeader('Cache-Control', 'no-store');
      return res.json(data);
    } catch (err) {
      return sendArtifactError(req, res, err, 'ARTIFACT_STORE_FAILED', '保存产物评论草稿失败，请稍后重试');
    }
  });

  // 1.4 POST /api/sessions/:sessionId/artifacts/media?projectHash=...
  // 固定管道顺序：1.鉴权(上游) → 2.isTunnelRestrictedReq 双检 → 3.sessionId/projectHash 预检 →
  // 4.并发槽位(上限2, 429) → 5.局部 24mb 解析 → 6.脱敏映射 → 7.Base64/魔数校验 → 8.原子落盘
  router.post('/sessions/:sessionId/artifacts/media', async (req, res) => {
    if (rejectTunnelRestrictedWrite(req, res)) return;
    const parsed = validateRouteSessionQuery(req, res);
    if (!parsed) return;

    let releaseSlot = null;
    try {
      releaseSlot = acquireMediaUploadSlot(res, { maxConcurrent: maxConcurrentMediaUploads });
    } catch (err) {
      return sendArtifactError(req, res, err, 'ARTIFACT_UPLOAD_BUSY', '当前并发上传的媒体任务过多，请稍后重试');
    }

    try {
      try {
        await runJsonParser(mediaJsonParser, req, res);
      } catch (err) {
        const mapped = mapScopedBodyError(err, 'media');
        if (mapped) return sendArtifactError(req, res, mapped, 'ARTIFACT_INVALID_PARAM', '媒体请求体格式错误');
        return sendArtifactError(req, res, err, 'ARTIFACT_STORE_FAILED', '解析媒体请求失败');
      }

      const home = getHome();
      const result = await saveSessionArtifactMedia(parsed.projectHash, parsed.sessionId, req.body, {
        home,
        limits: mediaLimits,
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.json(result);
    } catch (err) {
      if (err instanceof ArtifactStoreError && (err.status === 400 || err.status === 403)) {
        const safeName = sanitizeLogToken(req.body?.fileName, 48);
        console.warn(`[artifacts/media] rejected status=${err.status} code=${err.code} name="${safeName}"`);
      }
      return sendArtifactError(req, res, err, 'ARTIFACT_STORE_FAILED', '归档媒体产物失败，请稍后重试');
    } finally {
      if (releaseSlot) releaseSlot();
    }
  });

  // 1.5 GET/HEAD /api/sessions/:sessionId/artifacts/media/:fileName?projectHash=...[&thumb=1&w=...]
  router.get('/sessions/:sessionId/artifacts/media/:fileName', async (req, res) => {
    const parsed = validateRouteSessionQuery(req, res, { allowMediaThumbParams: true });
    if (!parsed) return;

    const isHead = req.method === 'HEAD';
    const thumbParam = parseThumbQueryParams(req);
    if (!thumbParam.ok) {
      res.setHeader('Cache-Control', 'no-store');
      if (isHead) return res.status(400).end();
      return res.status(400).json({
        ok: false,
        code: 'ARTIFACT_INVALID_PARAM',
        error: thumbParam.error,
      });
    }

    const home = getHome();
    let opened = null;
    try {
      const rawEncodedSegment = extractRawMediaSegment(req);
      opened = await openStoredMediaForRead(parsed.projectHash, parsed.sessionId, req.params.fileName, {
        rawEncodedSegment,
        home,
      });
    } catch (err) {
      return sendArtifactError(req, res, err, 'ARTIFACT_LOAD_FAILED', '读取媒体产物失败，请稍后重试');
    }

    const { fh, stat: st, size, spec, fileNameLower, headerValid } = opened;
    let handedOff = false;

    try {
      // 文件头魔数复核不符：降级 application/octet-stream、忽略 thumb 与 Range 返 200 并叠加三项隔离头
      if (!headerValid) {
        const applyDegradedHeaders = () => {
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
          res.setHeader('Content-Disposition', 'attachment');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Content-Length', String(size));
        };
        if (isHead || size === 0) {
          applyDegradedHeaders();
          return res.status(200).end();
        }
        let stream;
        try {
          stream = fh.createReadStream({ start: 0, end: size - 1, autoClose: true });
          handedOff = true;
        } catch (streamErr) {
          return sendArtifactError(req, res, streamErr, 'ARTIFACT_LOAD_FAILED', '读取媒体产物失败，请稍后重试');
        }
        applyDegradedHeaders();
        res.status(200);
        const cleanup = () => {
          stream.destroy();
          fh.close().catch(() => {});
        };
        res.once('close', cleanup);
        stream.on('error', () => {
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        });
        stream.pipe(res);
        return;
      }

      // 正常媒体响应：private 协商缓存 + 304 + 按需缩略图
      const validators = buildFileValidators(st);
      const defaultVariant = (thumbParam.requested || spec.subtype === 'image') ? 'original' : null;
      const mediaCachePath = join(home, '.claude-gui', 'artifacts', parsed.projectHash, parsed.sessionId, fileNameLower);

      const applyNormalHeaders = ({
        contentType = spec.mime,
        etag = validators.etag,
        variant = defaultVariant,
        allowRanges = spec.rangeSupport,
      } = {}) => {
        res.setHeader('Content-Type', contentType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
        res.removeHeader('Pragma');
        res.setHeader('ETag', etag);
        res.setHeader('Last-Modified', validators.lastModified);
        if (allowRanges) {
          res.setHeader('Accept-Ranges', 'bytes');
        }
        if (variant) {
          res.setHeader('X-CGUI-Image-Variant', variant);
        }
      };

      const hasRangeHeader = req.headers.range !== undefined;
      const ifRangeOk = !hasRangeHeader || matchesIfRange(req.headers['if-range'], validators);
      const parsedRange = hasRangeHeader
        ? (ifRangeOk ? parseByteRange(req.headers.range, size) : { kind: 'ignore' })
        : { kind: 'none' };

      if (spec.rangeSupport && parsedRange.kind === 'unsatisfiable') {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Range', `bytes */${size}`);
        res.setHeader('Accept-Ranges', 'bytes');
        return res.status(416).end();
      }

      const isPartial = spec.rangeSupport && parsedRange.kind === 'partial';
      const hasValidRange = parsedRange.kind === 'partial';

      if (isPartial) {
        if (isHead) {
          applyNormalHeaders({ etag: validators.etag, variant: defaultVariant, allowRanges: true });
          res.setHeader('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${size}`);
          res.setHeader('Content-Length', String(parsedRange.length));
          return res.status(206).end();
        }
        let stream;
        try {
          stream = fh.createReadStream({ start: parsedRange.start, end: parsedRange.end, autoClose: true });
          handedOff = true;
        } catch (streamErr) {
          return sendArtifactError(req, res, streamErr, 'ARTIFACT_LOAD_FAILED', '读取媒体产物失败，请稍后重试');
        }
        applyNormalHeaders({ etag: validators.etag, variant: defaultVariant, allowRanges: true });
        res.setHeader('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${size}`);
        res.setHeader('Content-Length', String(parsedRange.length));
        res.status(206);
        const cleanup = () => {
          stream.destroy();
          fh.close().catch(() => {});
        };
        res.once('close', cleanup);
        stream.on('error', () => {
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        });
        stream.pipe(res);
        return;
      }

      // 缩略图分支：仅对无有效 Range、平台支持位图且大小在 (64 KiB, 25 MiB] 内的图片生效
      const canTryThumb = thumbParam.requested
        && !hasValidRange
        && spec.subtype === 'image'
        && isThumbCandidateExt(spec.ext)
        && isThumbSourceSizeEligible(size);

      if (canTryThumb) {
        const cached = peekThumbnailCache(mediaCachePath, st, thumbParam.width);
        if (cached?.kind === 'thumb') {
          applyNormalHeaders({
            contentType: cached.contentType,
            etag: cached.etag,
            variant: 'thumb',
            allowRanges: false,
          });
          if (matchesIfNoneMatch(req.headers['if-none-match'], cached.etag)) {
            return res.status(304).end();
          }
          res.setHeader('Content-Length', String(cached.buffer.length));
          if (isHead) {
            return res.status(200).end();
          }
          return res.status(200).end(cached.buffer);
        }

        if (isHead) {
          // HEAD + thumb=1 冷态不启动外部转码，即时返回原图元信息
          applyNormalHeaders({ etag: validators.etag, variant: 'original', allowRanges: false });
          if (matchesIfNoneMatch(req.headers['if-none-match'], validators.etag)) {
            return res.status(304).end();
          }
          res.setHeader('Content-Length', String(size));
          return res.status(200).end();
        }

        if (!cached) {
          if (req.destroyed || res.destroyed || res.writableEnded) {
            return undefined;
          }
          const thumbRes = await getOrCreateThumbnail({
            realPath: mediaCachePath,
            fh,
            stat: st,
            ext: spec.ext,
            totalSize: size,
            width: thumbParam.width,
          });
          if (req.destroyed || res.destroyed || res.writableEnded) {
            return undefined;
          }
          if (thumbRes.kind === 'thumb') {
            applyNormalHeaders({
              contentType: thumbRes.contentType,
              etag: thumbRes.etag,
              variant: 'thumb',
              allowRanges: false,
            });
            if (matchesIfNoneMatch(req.headers['if-none-match'], thumbRes.etag)) {
              return res.status(304).end();
            }
            res.setHeader('Content-Length', String(thumbRes.buffer.length));
            return res.status(200).end(thumbRes.buffer);
          }
        }
      }

      // 原图 / 确定直通原图 / 缩略图回退原图路径：304 协商校验
      if (!hasValidRange && matchesIfNoneMatch(req.headers['if-none-match'], validators.etag)) {
        applyNormalHeaders({ etag: validators.etag, variant: defaultVariant });
        return res.status(304).end();
      }

      if (isHead || size === 0) {
        applyNormalHeaders({ etag: validators.etag, variant: defaultVariant });
        res.setHeader('Content-Length', String(size));
        return res.status(200).end();
      }
      let stream;
      try {
        stream = fh.createReadStream({ start: 0, end: size - 1, autoClose: true });
        handedOff = true;
      } catch (streamErr) {
        return sendArtifactError(req, res, streamErr, 'ARTIFACT_LOAD_FAILED', '读取媒体产物失败，请稍后重试');
      }
      applyNormalHeaders({ etag: validators.etag, variant: defaultVariant });
      res.setHeader('Content-Length', String(size));
      res.status(200);
      const cleanup = () => {
        stream.destroy();
        fh.close().catch(() => {});
      };
      res.once('close', cleanup);
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
      stream.pipe(res);
    } finally {
      if (!handedOff) {
        await fh.close().catch(() => {});
      }
    }
  });

  // 多段嵌套路径访问 /media/a/b.png 一律拦截为 403 ARTIFACT_FORBIDDEN
  router.get(/^\/sessions\/[^/]+\/artifacts\/media\/.+$/, (_req, res) => {
    return res.status(403).json({
      ok: false,
      code: 'ARTIFACT_FORBIDDEN',
      error: '媒体文件名禁止包含路径分隔符',
    });
  });

  // 1.6 DELETE /api/sessions/:sessionId/artifacts/storage?projectHash=...
  router.delete('/sessions/:sessionId/artifacts/storage', async (req, res) => {
    if (rejectTunnelRestrictedWrite(req, res)) return;
    const parsed = validateRouteSessionQuery(req, res);
    if (!parsed) return;
    try {
      const home = getHome();
      const result = await clearSessionArtifactMediaStorage(parsed.projectHash, parsed.sessionId, { home });
      res.setHeader('Cache-Control', 'no-store');
      return res.json(result);
    } catch (err) {
      return sendArtifactError(req, res, err, 'ARTIFACT_STORE_FAILED', '清理会话缓存媒体失败，请稍后重试');
    }
  });

  // ── 动态段 /:artifactId/... ────────────────────────────────────────────────

  // 1.7 PUT /api/sessions/:sessionId/artifacts/:artifactId/review?projectHash=...（2 MiB 局部解析）
  router.put('/sessions/:sessionId/artifacts/:artifactId/review', async (req, res) => {
    if (rejectTunnelRestrictedWrite(req, res)) return;
    const parsed = validateRouteSessionQuery(req, res);
    if (!parsed) return;
    const artifactId = req.params.artifactId;
    if (!isKnownArtifactId(artifactId)) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: 'artifactId 格式无效' });
    }
    try {
      await runJsonParser(metaJsonParser, req, res);
    } catch (err) {
      const mapped = mapScopedBodyError(err, 'review');
      if (mapped) return sendArtifactError(req, res, mapped, 'ARTIFACT_INVALID_PARAM', '审阅请求体格式错误');
      return sendArtifactError(req, res, err, 'ARTIFACT_STORE_FAILED', '解析审阅请求失败');
    }

    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);
    try {
      const reviewState = validateReviewPayload(req.body);
      const home = getHome();
      const configDir = resolveConfigDir(home);
      await assertSessionArtifactExists({
        sessionId: parsed.sessionId,
        projectHash: parsed.projectHash,
        artifactId,
        signal: ac.signal,
        home,
        configDir,
      });
      const result = await saveArtifactReviewState(parsed.projectHash, parsed.sessionId, artifactId, reviewState, { home });
      res.setHeader('Cache-Control', 'no-store');
      return res.json(result);
    } catch (err) {
      return sendArtifactError(req, res, err, 'ARTIFACT_STORE_FAILED', '更新产物审阅状态失败，请稍后重试', ac.signal);
    } finally {
      res.off('close', onClose);
    }
  });

  // 1.8 GET/HEAD /api/sessions/:sessionId/artifacts/:artifactId/versions/:version?projectHash=...
  router.get('/sessions/:sessionId/artifacts/:artifactId/versions/:version', async (req, res) => {
    const parsed = validateRouteSessionQuery(req, res);
    if (!parsed) return;
    const version = parsePositiveInt(req.params.version);
    if (version === null) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: '版本号必须为正整数' });
    }

    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);
    try {
      const home = getHome();
      const configDir = resolveConfigDir(home);
      const data = await getSessionArtifactVersion({
        sessionId: parsed.sessionId,
        projectHash: parsed.projectHash,
        artifactId: req.params.artifactId,
        version,
        signal: ac.signal,
        home,
        configDir,
      });
      res.json(data);
    } catch (err) {
      sendArtifactError(req, res, err, 'ARTIFACT_LOAD_FAILED', '读取产物版本详情失败，请稍后重试', ac.signal);
    } finally {
      res.off('close', onClose);
    }
  });

  // 1.9 GET/HEAD /api/sessions/:sessionId/artifacts/:artifactId/diff?projectHash=...&from=vA&to=vB
  router.get('/sessions/:sessionId/artifacts/:artifactId/diff', async (req, res) => {
    const parsed = validateRouteSessionQuery(req, res, { allowDiffParams: true });
    if (!parsed) return;
    const { from, to } = req.query;
    const fromVersion = parsePositiveInt(from);
    const toVersion = parsePositiveInt(to);
    if (fromVersion === null || toVersion === null) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: 'from 与 to 必须为正整数版本号' });
    }

    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);
    try {
      const home = getHome();
      const configDir = resolveConfigDir(home);
      const data = await getSessionArtifactDiff({
        sessionId: parsed.sessionId,
        projectHash: parsed.projectHash,
        artifactId: req.params.artifactId,
        fromVersion,
        toVersion,
        signal: ac.signal,
        home,
        configDir,
      });
      res.json(data);
    } catch (err) {
      sendArtifactError(req, res, err, 'ARTIFACT_LOAD_FAILED', '计算产物版本差异失败，请稍后重试', ac.signal);
    } finally {
      res.off('close', onClose);
    }
  });

  // 1.10 POST /api/artifacts/export { content, fileName?, targetPath? }
  // 全来源（含本机与局域网）统一强制安全闭环 + 远程受限双检 + 拒绝任意 query + .claude/.claude-gui 双向真实路径护卫
  router.post('/artifacts/export', async (req, res) => {
    if (rejectTunnelRestrictedWrite(req, res)) return;
    if (hasArtifactExportAnyQuery(req)) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: '导出接口不允许携带任何查询参数' });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '请求体格式无效' });
    }
    const { content, fileName, targetPath } = body;
    if (typeof content !== 'string') {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '缺少有效的文本内容 content' });
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_EXPORT_BYTES) {
      return res.status(413).json({ ok: false, code: 'ARTIFACT_EXPORT_TOO_LARGE', error: '导出内容超过 1 MiB 上限' });
    }
    if (targetPath !== undefined && targetPath !== null && typeof targetPath !== 'string') {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: 'targetPath 必须为字符串' });
    }
    if (fileName !== undefined && fileName !== null && typeof fileName !== 'string') {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: 'fileName 必须为字符串' });
    }

    const home = getHome();
    const configDir = resolveConfigDir(home);
    await ensureHomeRealCached(home, configDir);
    let extraConfigDirReal = null;
    if (configDir && isAbsolute(configDir)) {
      const liveCfgOutcome = await realpathOutcome(configDir, {
        timeoutMs: realpathTimeoutMs,
        realpathOf,
        stuckKind: 'gate',
      });
      if (liveCfgOutcome.timedOut) {
        return res.status(504).json({ ok: false, code: 'ARTIFACT_EXPORT_TIMEOUT', error: '解析配置目录超时，请稍后重试' });
      }
      if (liveCfgOutcome.real) {
        extraConfigDirReal = liveCfgOutcome.real;
      } else if (
        liveCfgOutcome.error
        && liveCfgOutcome.error.code !== 'ENOENT'
        && liveCfgOutcome.error.code !== 'ENOTDIR'
      ) {
        return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '配置目录状态异常，已拒绝导出' });
      }
    }

    // r375 导出双护：同时解析 ~/.claude 与 ~/.claude-gui 真实路径（防 8.3 短名、UNC 与父目录软链映射）
    const protectedRootsReal = [];
    for (const dirPath of [join(home, '.claude'), join(home, '.claude-gui')]) {
      const out = await realpathOutcome(dirPath, {
        timeoutMs: realpathTimeoutMs,
        realpathOf,
        stuckKind: 'gate',
      });
      if (out.timedOut) {
        return res.status(504).json({ ok: false, code: 'ARTIFACT_EXPORT_TIMEOUT', error: '解析受保护配置目录超时，请稍后重试' });
      }
      if (out.real) {
        protectedRootsReal.push(out.real);
      } else if (out.error && out.error.code !== 'ENOENT' && out.error.code !== 'ENOTDIR') {
        return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '受保护配置目录状态异常，已拒绝导出' });
      }
    }
    const isUnderProtectedRealRoots = (candidate) => {
      if (!candidate) return false;
      for (const rootReal of protectedRootsReal) {
        if (isPathInside(candidate, rootReal)) return true;
      }
      return false;
    };

    const hasTargetPath = typeof targetPath === 'string' && targetPath.length > 0;
    let finalTarget;
    let finalRealTarget;

    try {
      if (hasTargetPath) {
        const rawTp = targetPath.trim();
        if (!rawTp || ILLEGAL_PATH_CTRL_RE.test(rawTp)) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径包含非法字符' });
        }
        if (!isLocalReq(req) && await isRemoteSensitiveHomePath(rawTp, null, { home })) {
          return sendSensitiveLocalOnly(req, res, 'POST /api/artifacts/export (sensitive dir)');
        }
        const stripped = stripLocalWinLongPrefix(rawTp);
        if (stripped.isUnsafeNetworkOrDevice) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止导出到网络共享或设备路径' });
        }
        if (hasUnsafeDotSegments(stripped.path)) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径不允许包含相对路径段' });
        }
        if (hasWindowsReservedOrAds(stripped.path) || hasProtectedClaudeShortNameSegment(stripped.path)) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '目标路径命中系统保留名或受保护目录短名' });
        }
        if (!isAbsolute(stripped.path) || /[/\\]$/.test(stripped.path)) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径必须为绝对文件路径' });
        }

        const rawParentDir = dirname(stripped.path);
        const rawBase = basename(stripped.path);
        if (!rawBase || rawBase === rawParentDir) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标文件名无效' });
        }
        if (rawBase.startsWith('.')) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止导出为隐藏点文件' });
        }

        const finalBase = enforceExportFileName(rawBase);
        if (hasWindowsReservedOrAds(finalBase)) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '目标文件名命中系统保留名' });
        }
        finalTarget = join(rawParentDir, finalBase);

        // 对字面路径与最深已存在祖先提前双检受保护配置目录
        if (
          hasHighRiskHiddenDirSegment(finalTarget)
          || isUnderConfigDir(finalTarget, { home, configDir, extraConfigDirReal })
          || isProtectedArtifactPath(finalTarget, null, { home })
          || isUnderProtectedRealRoots(finalTarget)
        ) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止导出到受保护或高危配置目录' });
        }

        const ancestorCheck = await resolveDeepestExistingAncestorReal(rawParentDir, {
          timeoutMs: realpathTimeoutMs,
          realpathOf,
        });
        if (ancestorCheck.timedOut) {
          return res.status(504).json({ ok: false, code: 'ARTIFACT_EXPORT_TIMEOUT', error: '解析导出祖先目录超时，请稍后重试' });
        }
        if (ancestorCheck.real && (
          hasHighRiskHiddenDirSegment(ancestorCheck.real)
          || isUnderConfigDir(ancestorCheck.real, { home, configDir, extraConfigDirReal })
          || isProtectedArtifactPath(ancestorCheck.real, null, { home })
          || isUnderProtectedRealRoots(ancestorCheck.real)
        )) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止导出到受保护配置目录子树' });
        }

        // 传入 targetPath 时，直接父目录必须已存在（不自动静默递归建目录），并限时取真实路径
        const parentOutcome = await realpathOutcome(rawParentDir, {
          timeoutMs: realpathTimeoutMs,
          realpathOf,
          stuckKind: 'gate',
        });
        if (parentOutcome.timedOut) {
          return res.status(504).json({ ok: false, code: 'ARTIFACT_EXPORT_TIMEOUT', error: '解析导出目标目录超时，请稍后重试' });
        }
        if (!parentOutcome.real) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标文件的直接父目录不存在或无法访问' });
        }
        let parentSt;
        try {
          parentSt = await stat(parentOutcome.real);
        } catch {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标文件的直接父目录不可用' });
        }
        if (!parentSt.isDirectory()) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径的父级不是目录' });
        }

        const rawRealTarget = join(parentOutcome.real, rawBase);
        finalRealTarget = join(parentOutcome.real, finalBase);
        if (rawRealTarget !== finalRealTarget) {
          let rawSt = null;
          try {
            rawSt = await lstat(rawRealTarget);
          } catch (e) {
            if (e?.code !== 'ENOENT') {
              return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径状态不可访问' });
            }
          }
          if (rawSt) {
            if (rawSt.isSymbolicLink()) {
              return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止导出到符号链接目标' });
            }
            if (!rawSt.isFile()) {
              return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径已存在且不是普通文件' });
            }
          }
        }
      } else {
        const finalBase = sanitizeDefaultExportFileName(fileName);
        const downloadsDir = join(home, 'Downloads');
        await mkdir(downloadsDir, { recursive: true });
        const dirOutcome = await realpathOutcome(downloadsDir, {
          timeoutMs: realpathTimeoutMs,
          realpathOf,
          stuckKind: 'gate',
        });
        if (dirOutcome.timedOut) {
          return res.status(504).json({ ok: false, code: 'ARTIFACT_EXPORT_TIMEOUT', error: '解析下载目录超时，请稍后重试' });
        }
        if (!dirOutcome.real) {
          return res.status(500).json({ ok: false, code: 'ARTIFACT_EXPORT_FAILED', error: '无法解析下载目录' });
        }
        finalTarget = join(downloadsDir, finalBase);
        finalRealTarget = join(dirOutcome.real, finalBase);
      }

      if (!isLocalReq(req)) {
        if (await isRemoteSensitiveHomePath(finalTarget, finalRealTarget, { home })) {
          return sendSensitiveLocalOnly(req, res, 'POST /api/artifacts/export (sensitive dir)');
        }
        const homeOutcome = await realpathOutcome(home, {
          timeoutMs: realpathTimeoutMs,
          realpathOf,
          stuckKind: 'gate',
        });
        if (homeOutcome.timedOut) {
          return res.status(504).json({ ok: false, code: 'ARTIFACT_EXPORT_TIMEOUT', error: '解析家目录超时，请稍后重试' });
        }
        const inHome = isPathInside(finalRealTarget, home)
          || (!!homeOutcome.real && isPathInside(finalRealTarget, homeOutcome.real));
        if (!inHome) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '远程请求仅允许导出到家目录内' });
        }
      }

      if (
        hasHighRiskHiddenDirSegment(finalTarget)
        || hasHighRiskHiddenDirSegment(finalRealTarget)
        || hasProtectedClaudeShortNameSegment(finalRealTarget)
        || isUnderConfigDir(finalTarget, { home, configDir, extraConfigDirReal })
        || isUnderConfigDir(finalRealTarget, { home, configDir, extraConfigDirReal })
        || isProtectedArtifactPath(finalTarget, finalRealTarget, { home })
        || isUnderProtectedRealRoots(finalTarget)
        || isUnderProtectedRealRoots(finalRealTarget)
      ) {
        return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '目标路径受安全策略保护，禁止导出覆盖' });
      }

      let existingSt = null;
      try {
        existingSt = await lstat(finalRealTarget);
      } catch (e) {
        if (e?.code !== 'ENOENT') {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径状态不可访问' });
        }
      }
      if (existingSt) {
        if (existingSt.isSymbolicLink()) {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '禁止覆盖符号链接目标' });
        }
        if (!existingSt.isFile()) {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径已存在且不是普通文件' });
        }
      }

      const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0);
      let fh = null;
      try {
        fh = await open(finalRealTarget, flags, 0o644);
        await fh.writeFile(content, 'utf-8');
      } catch (err) {
        if (err?.code === 'ELOOP' || err?.code === 'EMLINK') {
          return res.status(403).json({ ok: false, code: 'ARTIFACT_EXPORT_FORBIDDEN', error: '检测到符号链接目标，已拒绝写入' });
        }
        if (err?.code === 'EISDIR' || err?.code === 'ENOTDIR') {
          return res.status(400).json({ ok: false, code: 'ARTIFACT_EXPORT_INVALID_PARAM', error: '目标路径不是可写入的普通文件' });
        }
        console.error('[artifacts/export] write failed:', sanitizeLogToken(err?.code || err?.name || 'Error'));
        return res.status(500).json({ ok: false, code: 'ARTIFACT_EXPORT_FAILED', error: '导出写入文件失败，请稍后重试' });
      } finally {
        if (fh) await fh.close().catch(() => {});
      }

      return res.json({ ok: true, path: finalRealTarget });
    } catch (err) {
      return sendArtifactError(req, res, err, 'ARTIFACT_EXPORT_FAILED', '导出产物失败，请稍后重试');
    }
  });

  return router;
}

// Body Error Handler（对齐 automationsBodyErrorHandler / xsessionBodyErrorHandler 鉴权优先模式）
const ARTIFACTS_EXPORT_URL_RE = /^\/api\/artifacts\/export(?:\?|$)/i;
const FILES_REVEAL_URL_RE = /^\/api\/files\/reveal(?:\?|$)/i;
const ARTIFACTS_MEDIA_URL_RE = /^\/api\/sessions\/[^/]+\/artifacts\/media\/?(?:\?|$)/i;
const ARTIFACTS_COMMENTS_URL_RE = /^\/api\/sessions\/[^/]+\/artifacts\/comments\/?(?:\?|$)/i;
const ARTIFACTS_REVIEW_URL_RE = /^\/api\/sessions\/[^/]+\/artifacts\/[^/]+\/review\/?(?:\?|$)/i;

export function artifactsBodyErrorHandler(err, req, res, next) {
  const url = req.originalUrl || '';
  const isExport = ARTIFACTS_EXPORT_URL_RE.test(url);
  const isReveal = FILES_REVEAL_URL_RE.test(url);
  const isMedia = ARTIFACTS_MEDIA_URL_RE.test(url);
  const isComments = ARTIFACTS_COMMENTS_URL_RE.test(url);
  const isReview = ARTIFACTS_REVIEW_URL_RE.test(url);
  const isBodyError = typeof err?.type === 'string' && err.status >= 400 && err.status < 500;
  if ((!isExport && !isReveal && !isMedia && !isComments && !isReview) || !isBodyError || res.headersSent || !isAuthorized(req)) {
    return next(err);
  }
  if (err.type === 'entity.too.large' || err.status === 413) {
    if (isComments) {
      return res.status(413).json({ ok: false, code: 'ARTIFACT_COMMENTS_TOO_LARGE', error: '评论请求体超过上限' });
    }
    if (isMedia || isReview) {
      return res.status(413).json({ ok: false, code: 'ARTIFACT_QUOTA_EXCEEDED', error: '产物请求体超过上限' });
    }
    return res.status(413).json({
      ok: false,
      code: isExport ? 'ARTIFACT_EXPORT_TOO_LARGE' : 'FILE_REVEAL_INVALID_PATH',
      error: isExport ? '导出内容超过上限' : '请求体过大',
    });
  }
  if (err.type === 'entity.parse.failed') {
    if (isMedia || isComments || isReview) {
      return res.status(400).json({ ok: false, code: 'ARTIFACT_INVALID_PARAM', error: '请求 JSON 格式错误' });
    }
    return res.status(400).json({
      ok: false,
      code: isExport ? 'ARTIFACT_EXPORT_INVALID_PARAM' : 'FILE_REVEAL_INVALID_PATH',
      error: '请求 JSON 格式错误',
    });
  }
  return next(err);
}

export default createArtifactsRouter();
