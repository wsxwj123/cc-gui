// r398 M1: 预压缩静态资源直传中间件 + 最前置全路径安全门卫（零第三方依赖）。
// 挂载于 httpCompressionMiddleware 之后、express.static(clientDist) 之前：
// 1. 最前置统一安全门卫（早于 HEAD/Range/no-transform/Accept-Encoding）：
//    - 拒未解码 %2e/%2f/%5c/%00、畸形百分号编码、.. 路径段、反斜杠、控制字符/空字节；
//    - 拒直接访问 .br/.gz（不区分大小写）返回 404；
//    - 逐段 lstat + realpath 双边界校验封堵目录级与文件级软链逃逸，绝不 next() 落入 express.static 或 SPA fallback；
// 2. 可协商文本静态资源（.js/.css/.svg/.html，排除 / 与 /index.html）任何回退均补齐 Vary: Accept-Encoding；
// 3. 伴生预压文件经 lstat + realpath + openRegularFileHandle + dev/ino 核对 + 严格体积与 mtimeNs 判据直传，
//    提前写入 Content-Encoding 令 httpCompressionMiddleware 自动 passthrough 避免二次压缩。
import fs from 'node:fs/promises';
import path from 'node:path';
import { negotiateAcceptEncoding } from './http-compression.js';
import { applyStaticAssetCacheHeaders } from './static-cache-headers.js';
import { openRegularFileHandle } from './byte-range.js';
import { isPathInside } from './safe-path.js';

const NEGOTIABLE_MIME_BY_EXT = Object.freeze({
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
});

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;
const COMP_EXT_RE = /\.(?:br|gz)$/i;
const WIN_TRAILING_DOT_OR_SPACE_RE = /[. ]$/;
const NO_TRANSFORM_RE = /(?:^|,)\s*no-transform(?:\s*=|\s*,|\s*$)/i;

function stripQueryAndFragment(rawTarget) {
  const s = String(rawTarget || '');
  const qIdx = s.indexOf('?');
  return qIdx >= 0 ? s.slice(0, qIdx) : s;
}

function appendVaryAcceptEncoding(res) {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', 'Accept-Encoding');
    return;
  }
  const parts = Array.isArray(existing)
    ? existing.flatMap((v) => String(v).split(','))
    : String(existing).split(',');
  const has = parts.some((p) => {
    const t = p.trim().toLowerCase();
    return t === 'accept-encoding' || t === '*';
  });
  if (!has) {
    const base = Array.isArray(existing) ? existing.join(', ') : String(existing);
    res.setHeader('Vary', base ? `${base}, Accept-Encoding` : 'Accept-Encoding');
  }
}

function hasNoTransformDirective(value) {
  if (!value) return false;
  if (Array.isArray(value)) return value.some((v) => NO_TRANSFORM_RE.test(String(v)));
  return NO_TRANSFORM_RE.test(String(value));
}

function appendNoTransformCacheControl(res) {
  const ensureToken = (val) => {
    if (Array.isArray(val)) {
      return hasNoTransformDirective(val) ? val : [...val, 'no-transform'];
    }
    const s = String(val || '').trim();
    if (!s) return 'no-transform';
    return hasNoTransformDirective(s) ? s : `${s}, no-transform`;
  };
  res.setHeader('Cache-Control', ensureToken(res.getHeader('Cache-Control')));
  const rawSetHeader = res.setHeader.bind(res);
  res.setHeader = function patchedSetHeaderNoTransform(name, value) {
    if (typeof name === 'string' && name.toLowerCase() === 'cache-control') {
      return rawSetHeader(name, ensureToken(value));
    }
    return rawSetHeader(name, value);
  };
}

function stripWeakTag(tag) {
  const t = String(tag || '').trim();
  if (t.startsWith('W/') || t.startsWith('w/')) return t.slice(2).trim();
  return t;
}

/**
 * RFC 9110 §13.1.2 If-None-Match 弱比较（支持单个强/弱 ETag、逗号多值与 `*`）。
 */
export function matchesWeakIfNoneMatch(headerValue, currentEtag) {
  if (!headerValue || typeof headerValue !== 'string' || !currentEtag) return false;
  const raw = headerValue.trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const target = stripWeakTag(currentEtag);
  if (!target) return false;

  // 线性扫描逗号分隔引号 ETag（支持引号内部逗号）
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === ',')) i += 1;
    if (i >= len) break;
    const start = i;
    let inQuotes = false;
    while (i < len) {
      const ch = raw[i];
      if (ch === '"' && (i === start || raw[i - 1] !== '\\')) {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        break;
      }
      i += 1;
    }
    const token = raw.slice(start, i).trim();
    if (token === '*') return true;
    if (token && stripWeakTag(token) === target) return true;
  }
  return false;
}

/**
 * 校验静态请求路径语法并解码为安全的相对 POSIX 段数组。
 * 返回：
 * - { ok: true, segments: string[], decodedPath: string }
 * - { ok: false, status: 400 | 403, code: string }
 */
export function validateAndDecodeStaticPath(req) {
  const rawTarget = typeof req?.originalUrl === 'string' && req.originalUrl
    ? req.originalUrl
    : (typeof req?.url === 'string' ? req.url : '');
  if (!rawTarget || !rawTarget.startsWith('/') || rawTarget.includes('#')) {
    return { ok: false, status: 400, code: 'INVALID_STATIC_PATH' };
  }
  const rawPath = stripQueryAndFragment(rawTarget);

  if (CTRL_CHAR_RE.test(rawPath) || rawPath.includes('\\')) {
    return { ok: false, status: 400, code: 'INVALID_STATIC_PATH' };
  }
  if (ENCODED_TRAVERSAL_RE.test(rawPath)) {
    return { ok: false, status: 403, code: 'STATIC_PATH_FORBIDDEN' };
  }

  // 双轨检查上游注入的 literalPath / normalizedPath / hasDotDotSegment
  if (req?.hasDotDotSegment === true) {
    return { ok: false, status: 403, code: 'STATIC_PATH_FORBIDDEN' };
  }
  for (const extra of [req?.literalPath, req?.normalizedPath]) {
    if (typeof extra !== 'string' || !extra) continue;
    if (CTRL_CHAR_RE.test(extra) || extra.includes('\\')) {
      return { ok: false, status: 400, code: 'INVALID_STATIC_PATH' };
    }
    if (ENCODED_TRAVERSAL_RE.test(extra)) {
      return { ok: false, status: 403, code: 'STATIC_PATH_FORBIDDEN' };
    }
    for (const seg of extra.split('/')) {
      if (seg === '..') return { ok: false, status: 403, code: 'STATIC_PATH_FORBIDDEN' };
    }
  }

  const rawSegs = rawPath.split('/');
  const segments = [];
  for (const rawSeg of rawSegs) {
    if (!rawSeg) continue;
    let decoded;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return { ok: false, status: 400, code: 'INVALID_STATIC_PATH' };
    }
    if (CTRL_CHAR_RE.test(decoded) || decoded.includes('\\') || decoded.includes('/')) {
      return { ok: false, status: 400, code: 'INVALID_STATIC_PATH' };
    }
    if (decoded === '..' || decoded === '.') {
      return { ok: false, status: 403, code: 'STATIC_PATH_FORBIDDEN' };
    }
    segments.push(decoded);
  }

  const decodedPath = segments.length ? `/${segments.join('/')}` : '/';
  const hasTrailingSlash = rawPath.length > 1 && rawPath.endsWith('/');

  // 非 /api 静态路径额外拦截 Windows NTFS ADS（含 ':'）及 NTFS 自动剥离的尾随点/尾随空格，
  // 杜绝 `.js.br.` / `.js.br%20` / `.js.br::$DATA` 绕过伴生文件 404 门禁。
  if (!isApiDecodedPath(decodedPath)) {
    for (const seg of segments) {
      if (seg.includes(':') || WIN_TRAILING_DOT_OR_SPACE_RE.test(seg)) {
        return { ok: false, status: 404, code: 'NOT_FOUND' };
      }
    }
  }

  return { ok: true, segments, decodedPath, hasTrailingSlash };
}

function isApiDecodedPath(decodedPath) {
  const lower = decodedPath.toLowerCase();
  return lower === '/api' || lower.startsWith('/api/');
}

function sendStaticReject(res, status, code, error) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json({ ok: false, code, error });
}

export function createPrecompressedStaticMiddleware(clientDist, options = {}) {
  const configuredDist = path.resolve(clientDist);
  const platform = options.platform || process.platform;
  const minBytes = BigInt(
    Number.isInteger(options.minBytes) && options.minBytes >= 0 ? options.minBytes : 1024,
  );
  let cachedRealDist = null;
  let cachedRealDistInFlight = null;

  async function resolveRealDist() {
    if (cachedRealDist) return cachedRealDist;
    if (!cachedRealDistInFlight) {
      cachedRealDistInFlight = fs.realpath(configuredDist)
        .then((real) => {
          cachedRealDist = real;
          return real;
        })
        .finally(() => {
          cachedRealDistInFlight = null;
        });
    }
    return cachedRealDistInFlight;
  }

  return async function precompressedStaticMiddleware(req, res, next) {
    // ── 第一步：最前置统一安全门卫（早于 HEAD/Range/no-transform/Accept-Encoding） ──
    const checked = validateAndDecodeStaticPath(req);
    if (!checked.ok) {
      return sendStaticReject(res, checked.status, checked.code, '非法静态资源路径');
    }

    const { segments, decodedPath, hasTrailingSlash } = checked;

    // 合法 /api 或 /api/* 放行交给下游 API 404 JSON 处理
    if (isApiDecodedPath(decodedPath)) {
      return next();
    }

    // SPA 入口 / 与 /index.html 不走预压缩直传
    const lowerPath = decodedPath.toLowerCase();
    if (lowerPath === '/' || lowerPath === '/index.html') {
      return next();
    }

    // 禁止裸暴露内部预压缩伴生文件（含大写 .BR/.GZ）
    if (COMP_EXT_RE.test(decodedPath)) {
      return sendStaticReject(res, 404, 'NOT_FOUND', 'Not found');
    }

    let realDist;
    try {
      realDist = await resolveRealDist();
    } catch {
      return next();
    }

    // 逐段 lstat 检查目录级与文件级符号链接，严防任意祖先目录软链逃逸
    let cursor = realDist;
    let origLstat = null;
    for (let i = 0; i < segments.length; i += 1) {
      cursor = path.resolve(cursor, segments[i]);
      if (!isPathInside(cursor, realDist)) {
        return sendStaticReject(res, 403, 'STATIC_PATH_FORBIDDEN', '禁止访问发布目录外路径');
      }
      let lst;
      try {
        lst = await fs.lstat(cursor, { bigint: true });
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          // 虚拟前端 SPA 路由（此前全部已存在祖先均非符号链接），安全放行交后续 SPA fallback
          return next();
        }
        return sendStaticReject(res, 403, 'STATIC_PATH_FORBIDDEN', '禁止访问目标静态路径');
      }
      if (lst.isSymbolicLink()) {
        return sendStaticReject(res, 403, 'STATIC_SYMLINK_FORBIDDEN', '禁止经符号链接访问静态资源');
      }
      if (i === segments.length - 1) {
        origLstat = lst;
      }
    }

    if (!origLstat) {
      return next();
    }
    if (origLstat.isDirectory()) {
      return next();
    }
    if (!origLstat.isFile()) {
      return sendStaticReject(res, 403, 'STATIC_NOT_REGULAR', '目标不是普通静态文件');
    }

    let realOrig;
    try {
      realOrig = await fs.realpath(cursor);
    } catch {
      return sendStaticReject(res, 403, 'STATIC_PATH_FORBIDDEN', '静态资源路径解析失败');
    }
    if (!isPathInside(realOrig, realDist)) {
      return sendStaticReject(res, 403, 'STATIC_PATH_FORBIDDEN', '禁止访问发布目录外路径');
    }
    // 双保险：realpath 解析后的最终真实路径同样严禁裸暴露 .br/.gz 伴生文件（防 Windows NTFS 别名绕过）
    if (COMP_EXT_RE.test(realOrig)) {
      return sendStaticReject(res, 404, 'NOT_FOUND', 'Not found');
    }

    // 普通文件带尾随斜杠时不走预压直传，统一回退 express.static 保持 br 与 identity 行为一致
    if (hasTrailingSlash) {
      return next();
    }

    // ── 第二步：可协商文本静态资源绕过判断与 Vary: Accept-Encoding 补齐 ──
    const ext = path.extname(realOrig).toLowerCase();
    const mimeType = NEGOTIABLE_MIME_BY_EXT[ext];
    if (!mimeType) {
      return next();
    }

    // 所有可协商静态文本资源无论直传还是回退 express.static，均统一携带 Vary: Accept-Encoding
    appendVaryAcceptEncoding(res);

    const reqNoTransform = hasNoTransformDirective(req.headers?.['cache-control']);
    const resNoTransform = hasNoTransformDirective(res.getHeader('Cache-Control'));
    if (reqNoTransform || resNoTransform) {
      // 阻止外层 httpCompressionMiddleware 对回退原文执行二次动态压缩
      appendNoTransformCacheControl(res);
      return next();
    }

    if (req.method !== 'GET') {
      return next();
    }
    if (req.headers?.range) {
      return next();
    }

    const enc = negotiateAcceptEncoding(req.headers?.['accept-encoding']);
    if (!enc) {
      return next();
    }

    // ── 第三步：预压伴生文件双锁校验（lstat + realpath + openRegularFileHandle + dev/ino + 体积/mtime） ──
    const compSuffix = enc === 'br' ? '.br' : '.gz';
    const compCand = `${realOrig}${compSuffix}`;

    let compLstat;
    try {
      compLstat = await fs.lstat(compCand, { bigint: true });
    } catch {
      return next();
    }
    if (compLstat.isSymbolicLink() || !compLstat.isFile()) {
      return next();
    }

    let realComp;
    try {
      realComp = await fs.realpath(compCand);
    } catch {
      return next();
    }
    if (!isPathInside(realComp, realDist)) {
      return next();
    }

    const origOpen = await openRegularFileHandle(realOrig, { platform });
    if (!origOpen.ok) {
      return next();
    }
    const compOpen = await openRegularFileHandle(realComp, { platform });
    if (!compOpen.ok) {
      await origOpen.fh.close().catch(() => {});
      return next();
    }

    try {
      const origStat = origOpen.stat;
      const compStat = compOpen.stat;

      // dev/ino 核对防 TOCTOU 替换
      if (
        origStat.dev !== origLstat.dev
        || origStat.ino !== origLstat.ino
        || compStat.dev !== compLstat.dev
        || compStat.ino !== compLstat.ino
      ) {
        await origOpen.fh.close().catch(() => {});
        await compOpen.fh.close().catch(() => {});
        return next();
      }

      // 严格回退判据：小文件 / 伴生文件不缩小 / 伴生文件严格早于原文件
      if (
        origStat.size < minBytes
        || compStat.size <= 0n
        || compStat.size >= origStat.size
        || compStat.mtimeNs < origStat.mtimeNs
      ) {
        await origOpen.fh.close().catch(() => {});
        await compOpen.fh.close().catch(() => {});
        return next();
      }

      await origOpen.fh.close().catch(() => {});

      // ── 第四步：编码绑定 ETag 304 协商与防二次压缩流式直传 ──
      const etag = `W/"${origStat.size.toString(16)}-${origStat.mtimeNs.toString(16)}-${enc}"`;
      const lastModified = new Date(Number(origStat.mtimeNs / 1_000_000n)).toUTCString();

      res.setHeader('Content-Type', mimeType);
      res.setHeader('ETag', etag);
      res.setHeader('Last-Modified', lastModified);
      applyStaticAssetCacheHeaders(res, realOrig, { rootDir: realDist });

      if (matchesWeakIfNoneMatch(req.headers?.['if-none-match'], etag)) {
        await compOpen.fh.close().catch(() => {});
        res.status(304).end();
        return undefined;
      }

      // 提前写入 Content-Encoding，触发 httpCompressionMiddleware 自动 passthrough 跳过二次压缩
      res.setHeader('Content-Encoding', enc);
      res.setHeader('Content-Length', String(compStat.size));

      const stream = compOpen.fh.createReadStream({ autoClose: true });
      const cleanupStream = () => {
        if (!stream.destroyed) stream.destroy();
      };
      res.once('close', cleanupStream);
      stream.once('error', () => {
        res.off('close', cleanupStream);
        if (!res.headersSent) {
          res.status(500).end();
        } else if (!res.destroyed && !res.writableEnded) {
          res.destroy();
        }
      });
      stream.once('end', () => {
        res.off('close', cleanupStream);
      });
      stream.pipe(res);
      return undefined;
    } catch {
      await origOpen.fh.close().catch(() => {});
      await compOpen.fh.close().catch(() => {});
      if (!res.headersSent) return next();
      return undefined;
    }
  };
}
