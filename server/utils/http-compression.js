import { createBrotliCompress, createGzip, constants as zlibConstants } from 'node:zlib';

const SENSITIVE_API_PREFIX_RE = /^\/api\/(?:auth|auth-status|bootstrap|tunnel|onboarding|provider|providers|remote-hosts|web-preview|managed-browser)(?:\/|$)/;
const SENSITIVE_SESSION_PROVIDER_RE = /^\/api\/(?:sessions|drafts)\/[^/]+\/provider(?:\/|$)/;

function normalizeCandidatePath(rawValue) {
  const withoutQuery = String(rawValue || '').split('?')[0].split('#')[0];
  let decoded;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    return null;
  }
  return decoded.replace(/\\+/g, '/').replace(/\/+/g, '/').toLowerCase();
}

export function isSensitiveBreachRequest(req) {
  const candidates = [
    req?.normalizedPath,
    req?.literalPath,
    req?.originalUrl || req?.url || '',
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw) continue;
    const normalized = normalizeCandidatePath(raw);
    if (normalized === null) return true;
    if (SENSITIVE_API_PREFIX_RE.test(normalized) || SENSITIVE_SESSION_PROVIDER_RE.test(normalized)) {
      return true;
    }
  }
  return false;
}

function isCompressibleContentType(rawContentType) {
  if (!rawContentType) return false;
  const mediaType = String(rawContentType).split(';')[0].trim().toLowerCase();
  if (!mediaType || mediaType === 'text/event-stream') return false;
  if (
    mediaType === 'application/json'
    || mediaType.endsWith('+json')
    || mediaType === 'text/html'
    || mediaType === 'text/css'
    || mediaType === 'text/plain'
    || mediaType === 'text/javascript'
    || mediaType === 'application/javascript'
    || mediaType === 'application/x-javascript'
    || mediaType === 'image/svg+xml'
    || mediaType === 'application/xml'
    || mediaType === 'text/xml'
    || mediaType.endsWith('+xml')
  ) {
    return true;
  }
  return false;
}

export function negotiateAcceptEncoding(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return null;
  const weights = new Map();
  let wildcardWeight = null;

  for (const part of headerValue.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(';');
    const token = segments[0].trim().toLowerCase();
    if (!token) continue;

    let q = 1;
    let invalid = false;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i].trim();
      const eqIdx = param.indexOf('=');
      if (eqIdx === -1) continue;
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key !== 'q') continue;
      const parsed = Number(param.slice(eqIdx + 1).trim());
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        invalid = true;
        break;
      }
      q = parsed;
    }
    if (invalid) continue;

    if (token === '*') {
      wildcardWeight = q;
    } else if (token === 'br' || token === 'gzip') {
      weights.set(token, q);
    }
  }

  const brWeight = weights.has('br') ? weights.get('br') : (wildcardWeight ?? 0);
  const gzipWeight = weights.has('gzip') ? weights.get('gzip') : (wildcardWeight ?? 0);

  if (brWeight > 0 && brWeight >= gzipWeight) return 'br';
  if (gzipWeight > 0) return 'gzip';
  return null;
}

function getObjectHeaderCI(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length - 1; i += 2) {
      if (String(headers[i]).toLowerCase() === target) return headers[i + 1];
    }
    return undefined;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return undefined;
}

function deleteObjectHeaderCI(headers, name) {
  if (!headers || typeof headers !== 'object') return;
  const target = name.toLowerCase();
  if (Array.isArray(headers)) {
    for (let i = headers.length - 2; i >= 0; i -= 2) {
      if (String(headers[i]).toLowerCase() === target) {
        headers.splice(i, 2);
      }
    }
    return;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) delete headers[key];
  }
}

function hasVaryAcceptEncoding(value) {
  if (!value) return false;
  const parts = Array.isArray(value) ? value.flatMap((v) => String(v).split(',')) : String(value).split(',');
  return parts.some((p) => p.trim().toLowerCase() === 'accept-encoding' || p.trim() === '*');
}

function appendVaryAcceptEncoding(res, headersObj) {
  const existingObjVary = headersObj ? getObjectHeaderCI(headersObj, 'vary') : undefined;
  const existingResVary = res.getHeader('Vary');
  if (hasVaryAcceptEncoding(existingObjVary) || hasVaryAcceptEncoding(existingResVary)) {
    return;
  }
  if (headersObj && !Array.isArray(headersObj) && existingObjVary !== undefined) {
    const key = Object.keys(headersObj).find((k) => k.toLowerCase() === 'vary');
    if (key) {
      headersObj[key] = existingObjVary ? `${existingObjVary}, Accept-Encoding` : 'Accept-Encoding';
      return;
    }
  }
  if (existingResVary) {
    const base = Array.isArray(existingResVary) ? existingResVary.join(', ') : String(existingResVary);
    res.setHeader('Vary', base ? `${base}, Accept-Encoding` : 'Accept-Encoding');
  } else {
    res.setHeader('Vary', 'Accept-Encoding');
  }
}

function toBuffer(chunk, encoding) {
  if (chunk === undefined || chunk === null) return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8');
}

function hasSetCookieValue(val) {
  if (val === undefined || val === null) return false;
  if (Array.isArray(val)) return val.length > 0;
  return String(val).length > 0;
}

export function createHttpCompressionMiddleware({ thresholdBytes = 1024, shouldSkip = null } = {}) {
  const minBytes = Math.max(0, Number.isFinite(thresholdBytes) ? thresholdBytes : 1024);

  return function httpCompressionMiddleware(req, res, next) {
    if (req.method === 'HEAD') return next();
    if (req.headers?.upgrade) return next();
    if (req.headers?.range) return next();

    if (isSensitiveBreachRequest(req)) return next();
    if (typeof shouldSkip === 'function' && shouldSkip(req)) return next();

    const encoding = negotiateAcceptEncoding(req.headers?.['accept-encoding']);
    if (!encoding) return next();

    const rawWriteHead = res.writeHead.bind(res);
    const rawWrite = res.write.bind(res);
    const rawEnd = res.end.bind(res);

    // state: 'pending' | 'compressing' | 'passthrough'
    let state = 'pending';
    let zlibStream = null;
    let bufferedChunks = [];
    let bufferedBytes = 0;
    let pendingWriteHead = null;
    // r394/r396 背压与断连加固：同一轮 zlib 可写背压只挂一个 drain 桥接；
    // rawWrite 触发真实 Socket 背压期间仅挂一个 onSocketDrain 且不手动 emit drain；
    // 客户端中途断连/销毁时统一摘除所有监听器并清空待写缓冲，防 ERR_STREAM_DESTROYED 与监听器泄漏。
    let zlibDrainBridged = false;
    let socketDrainPending = false;
    let cleanedUp = false;

    const onSocketDrain = () => {
      socketDrainPending = false;
      if (cleanedUp || res.destroyed || res.writableEnded) return;
      if (zlibStream && !zlibStream.destroyed) zlibStream.resume();
    };

    const onZlibDrain = () => {
      zlibDrainBridged = false;
      if (cleanedUp || res.destroyed || res.writableEnded) return;
      // 真实 Socket 正在背压排空（已挂 res.once('drain', onSocketDrain)）：
      // 此时手动 emit('drain') 会提前唤醒 zlibStream，把更多压缩数据灌进尚未排空的 socket；
      // 交由真实 Socket 的 drain 自然触发，它会同时唤醒上游 pipe 与 zlibStream。
      if (socketDrainPending) return;
      res.emit('drain');
    };

    const detachCompressionListeners = () => {
      res.off('close', onResClose);
      res.off('drain', onSocketDrain);
      socketDrainPending = false;
      if (zlibStream) {
        zlibStream.off('drain', onZlibDrain);
      }
      zlibDrainBridged = false;
    };

    const cleanupZlib = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      bufferedChunks = [];
      bufferedBytes = 0;
      detachCompressionListeners();
      if (zlibStream && !zlibStream.destroyed) {
        zlibStream.destroy();
      }
    };

    function onResClose() {
      if (!res.writableEnded) {
        cleanupZlib();
      } else {
        detachCompressionListeners();
      }
    }
    res.on('close', onResClose);

    const getEffectiveHeader = (name, extraHeaders) => {
      if (extraHeaders) {
        const fromExtra = getObjectHeaderCI(extraHeaders, name);
        if (fromExtra !== undefined) return fromExtra;
      }
      return res.getHeader(name);
    };

    const inspectResponse = (statusCode, extraHeaders) => {
      const code = Number(statusCode ?? res.statusCode ?? 200);
      if (code < 200 || code === 204 || code === 205 || code === 206 || code === 304) {
        return { bypass: true, compressible: false };
      }
      if (getEffectiveHeader('content-encoding', extraHeaders)) {
        return { bypass: true, compressible: false };
      }
      const cacheControl = String(getEffectiveHeader('cache-control', extraHeaders) || '').toLowerCase();
      if (cacheControl.includes('no-transform')) {
        return { bypass: true, compressible: false };
      }
      if (hasSetCookieValue(getEffectiveHeader('set-cookie', extraHeaders))) {
        return { bypass: true, compressible: false };
      }
      const contentType = getEffectiveHeader('content-type', extraHeaders);
      const compressible = isCompressibleContentType(contentType);
      return { bypass: !compressible, compressible };
    };

    const cloneHeadersForWriteHead = (headers) => {
      if (!headers || typeof headers !== 'object') return null;
      return Array.isArray(headers) ? [...headers] : { ...headers };
    };

    const flushWriteHeadPassthrough = () => {
      if (!pendingWriteHead) return;
      const { statusCode, statusMessage, headers } = pendingWriteHead;
      pendingWriteHead = null;
      if (statusMessage !== undefined) {
        if (headers !== undefined) rawWriteHead(statusCode, statusMessage, headers);
        else rawWriteHead(statusCode, statusMessage);
      } else if (headers !== undefined) {
        rawWriteHead(statusCode, headers);
      } else {
        rawWriteHead(statusCode);
      }
    };

    const switchToPassthrough = (extraHeaders, shouldVary) => {
      state = 'passthrough';
      res.off('close', onResClose);
      if (shouldVary) {
        appendVaryAcceptEncoding(res, extraHeaders || pendingWriteHead?.headers);
      }
      flushWriteHeadPassthrough();
      const chunksToFlush = bufferedChunks;
      bufferedChunks = [];
      bufferedBytes = 0;
      for (const buf of chunksToFlush) {
        if (res.destroyed || res.writableEnded) break;
        rawWrite(buf);
      }
    };

    const bridgeZlibDrainToRes = () => {
      if (cleanedUp || zlibDrainBridged || !zlibStream || zlibStream.destroyed) return;
      zlibDrainBridged = true;
      zlibStream.once('drain', onZlibDrain);
    };

    const startCompression = () => {
      state = 'compressing';
      if (cleanedUp || res.destroyed || res.writableEnded) {
        bufferedChunks = [];
        bufferedBytes = 0;
        return false;
      }
      const headHeaders = pendingWriteHead?.headers || null;
      res.removeHeader('Content-Length');
      if (headHeaders) {
        deleteObjectHeaderCI(headHeaders, 'content-length');
      }
      appendVaryAcceptEncoding(res, headHeaders);
      res.setHeader('Content-Encoding', encoding);

      zlibStream = encoding === 'br'
        ? createBrotliCompress({
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
          })
        : createGzip({ level: 6 });

      zlibStream.on('data', (compressedChunk) => {
        if (cleanedUp || res.destroyed || res.writableEnded) {
          cleanupZlib();
          return;
        }
        const ok = rawWrite(compressedChunk);
        if (!ok && zlibStream && !zlibStream.destroyed && !socketDrainPending) {
          socketDrainPending = true;
          zlibStream.pause();
          res.once('drain', onSocketDrain);
        }
      });

      zlibStream.on('end', () => {
        detachCompressionListeners();
        if (!res.destroyed && !res.writableEnded) {
          rawEnd();
        }
      });

      zlibStream.on('error', () => {
        cleanupZlib();
        if (!res.destroyed && !res.writableEnded) {
          res.destroy();
        }
      });

      flushWriteHeadPassthrough();
      const chunksToFlush = bufferedChunks;
      bufferedChunks = [];
      bufferedBytes = 0;
      let allAccepted = true;
      for (const buf of chunksToFlush) {
        if (cleanedUp || res.destroyed || !zlibStream || zlibStream.destroyed) {
          allAccepted = false;
          break;
        }
        if (!zlibStream.write(buf)) allAccepted = false;
      }
      return allAccepted;
    };

    res.writeHead = function patchedWriteHead(statusCode, statusMessage, headers) {
      let msg = statusMessage;
      let hdrs = headers;
      if (typeof msg === 'object' && msg !== null) {
        hdrs = msg;
        msg = undefined;
      }

      if (state !== 'pending') {
        if (msg !== undefined) {
          return hdrs !== undefined ? rawWriteHead(statusCode, msg, hdrs) : rawWriteHead(statusCode, msg);
        }
        return hdrs !== undefined ? rawWriteHead(statusCode, hdrs) : rawWriteHead(statusCode);
      }

      const clonedHeaders = cloneHeadersForWriteHead(hdrs);
      const { bypass, compressible } = inspectResponse(statusCode, clonedHeaders);
      if (bypass) {
        state = 'passthrough';
        res.off('close', onResClose);
        if (msg !== undefined) {
          return clonedHeaders !== null ? rawWriteHead(statusCode, msg, clonedHeaders) : rawWriteHead(statusCode, msg);
        }
        return clonedHeaders !== null ? rawWriteHead(statusCode, clonedHeaders) : rawWriteHead(statusCode);
      }

      pendingWriteHead = {
        statusCode,
        statusMessage: msg,
        headers: clonedHeaders !== null ? clonedHeaders : undefined,
      };
      if (compressible) {
        appendVaryAcceptEncoding(res, pendingWriteHead.headers);
      }
      return res;
    };

    res.write = function patchedWrite(chunk, enc, cb) {
      if (state === 'passthrough') {
        return rawWrite(chunk, enc, cb);
      }
      const callback = typeof enc === 'function' ? enc : cb;
      if (cleanedUp || res.destroyed || res.writableEnded) {
        if (typeof callback === 'function') process.nextTick(callback);
        return false;
      }
      if (state === 'compressing') {
        if (!zlibStream || zlibStream.destroyed) {
          if (typeof callback === 'function') process.nextTick(callback);
          return false;
        }
        const buf = toBuffer(chunk, enc);
        if (!buf) {
          if (typeof callback === 'function') callback();
          return true;
        }
        // 背压桥接：上层（fs 流 pipe 等）只监听 res 的 drain 来恢复写入；
        // 这里返回 zlibStream.write 的 false 时必须把 zlibStream 的 drain 转回 res，
        // 否则源流等待一个永不触发的 res drain，响应会写到一半永久停住（大静态资源 br/gzip 挂死）。
        const ok = zlibStream.write(buf, callback);
        if (!ok) bridgeZlibDrainToRes();
        return ok;
      }

      const { bypass, compressible } = inspectResponse(
        pendingWriteHead?.statusCode ?? res.statusCode,
        pendingWriteHead?.headers,
      );
      if (bypass) {
        switchToPassthrough(pendingWriteHead?.headers, compressible);
        return rawWrite(chunk, enc, cb);
      }

      const buf = toBuffer(chunk, enc);
      if (buf && buf.length > 0) {
        bufferedChunks.push(buf);
        bufferedBytes += buf.length;
      }

      let ok = true;
      if (bufferedBytes >= minBytes) {
        // startCompression 首波写入 bufferedChunks 时也可能触发 zlib 背压：同样透传 false 并桥接 drain
        ok = startCompression();
        if (!ok) bridgeZlibDrainToRes();
      }
      if (typeof callback === 'function') {
        process.nextTick(callback);
      }
      return ok;
    };

    res.end = function patchedEnd(chunk, enc, cb) {
      let data = chunk;
      let chunkEnc = enc;
      let callback = cb;
      if (typeof data === 'function') {
        callback = data;
        data = undefined;
        chunkEnc = undefined;
      } else if (typeof chunkEnc === 'function') {
        callback = chunkEnc;
        chunkEnc = undefined;
      }

      if (state === 'passthrough') {
        return rawEnd(data, chunkEnc, callback);
      }
      if (cleanedUp || res.destroyed || res.writableEnded) {
        bufferedChunks = [];
        bufferedBytes = 0;
        return res;
      }
      if (state === 'compressing') {
        if (!zlibStream || zlibStream.destroyed) {
          return res;
        }
        if (typeof callback === 'function') {
          res.once('finish', callback);
        }
        const buf = toBuffer(data, chunkEnc);
        if (buf && buf.length > 0) {
          zlibStream.end(buf);
        } else {
          zlibStream.end();
        }
        return res;
      }

      const { bypass, compressible } = inspectResponse(
        pendingWriteHead?.statusCode ?? res.statusCode,
        pendingWriteHead?.headers,
      );
      const buf = toBuffer(data, chunkEnc);
      if (bypass) {
        switchToPassthrough(pendingWriteHead?.headers, compressible);
        return rawEnd(buf ?? undefined, undefined, callback);
      }

      const totalBytes = bufferedBytes + (buf ? buf.length : 0);
      if (totalBytes < minBytes) {
        switchToPassthrough(pendingWriteHead?.headers, true);
        return rawEnd(buf ?? undefined, undefined, callback);
      }

      if (buf && buf.length > 0) {
        bufferedChunks.push(buf);
        bufferedBytes += buf.length;
      }
      startCompression();
      if (!cleanedUp && zlibStream && !zlibStream.destroyed) {
        if (typeof callback === 'function') {
          res.once('finish', callback);
        }
        zlibStream.end();
      }
      return res;
    };

    next();
  };
}
