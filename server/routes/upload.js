import { Router } from 'express';
import { writeFile, mkdir, readdir, stat, unlink } from 'fs/promises';
import { createWriteStream, existsSync } from 'fs';
import { pipeline } from 'stream/promises';
import { dirname, extname, join, resolve } from 'path';
import { randomUUID } from 'crypto';
import { UPLOAD_DIR } from '../utils/safe-path.js';

const router = Router();

// C5:上传附件落 tmp/cgui-attachments 后从无清理,长期反复拖图会无限堆积。
// 定期清掉 7 天前的旧附件(够久,不会误删当前会话仍在引用的缩略图),启动跑一次 + 每 6h。
const UPLOAD_TTL_MS = 7 * 24 * 3600 * 1000;
async function sweepOldUploads() {
  try {
    const dir = UPLOAD_DIR;
    const files = await readdir(dir);
    const now = Date.now();
    for (const f of files) {
      const p = join(dir, f);
      try { const s = await stat(p); if (now - s.mtimeMs > UPLOAD_TTL_MS) await unlink(p); } catch {}
    }
  } catch {}
}
sweepOldUploads();
setInterval(sweepOldUploads, 6 * 3600 * 1000).unref();

const MIME_TYPES = {
  'image/png': { ext: 'png', kind: 'image' },
  'image/jpeg': { ext: 'jpg', kind: 'image' },
  'image/gif': { ext: 'gif', kind: 'image' },
  'image/webp': { ext: 'webp', kind: 'image' },
  'image/heic': { ext: 'heic', kind: 'image' },
  'text/plain': { ext: 'txt', kind: 'text' },
  'text/markdown': { ext: 'md', kind: 'text' },
  'text/csv': { ext: 'csv', kind: 'text' },
  'text/tab-separated-values': { ext: 'tsv', kind: 'text' },
  'text/html': { ext: 'html', kind: 'text' },
  'text/css': { ext: 'css', kind: 'text' },
  'text/xml': { ext: 'xml', kind: 'text' },
  'application/json': { ext: 'json', kind: 'text' },
  'application/x-ndjson': { ext: 'jsonl', kind: 'text' },
  'application/xml': { ext: 'xml', kind: 'text' },
  'application/javascript': { ext: 'js', kind: 'text' },
  'application/yaml': { ext: 'yaml', kind: 'text' },
  'application/x-yaml': { ext: 'yaml', kind: 'text' },
  'application/pdf': { ext: 'pdf', kind: 'file' },
  'application/msword': { ext: 'doc', kind: 'file' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { ext: 'docx', kind: 'file' },
  'application/vnd.ms-excel': { ext: 'xls', kind: 'file' },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { ext: 'xlsx', kind: 'file' },
  'application/vnd.ms-powerpoint': { ext: 'ppt', kind: 'file' },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': { ext: 'pptx', kind: 'file' },
};

const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'log', 'json', 'jsonl',
  'js', 'jsx', 'ts', 'tsx', 'css', 'html', 'htm', 'xml',
  'yaml', 'yml', 'toml', 'ini', 'env', 'sh', 'bash', 'zsh',
  'py', 'rb', 'go', 'rs', 'java', 'c', 'cc', 'cpp', 'h', 'hpp',
  'sql',
]);
const FILE_EXTS = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx']);

function resolveUploadType(mime, name) {
  const ext = extname(name || '').slice(1).toLowerCase();
  const mapped = MIME_TYPES[mime];
  if (mapped) {
    if (mapped.kind === 'text' && TEXT_EXTS.has(ext)) return { ...mapped, ext };
    return mapped;
  }
  if (mime && mime.startsWith('text/')) {
    return { ext: TEXT_EXTS.has(ext) ? ext : 'txt', kind: 'text' };
  }
  if ((mime === 'application/octet-stream' || !mime) && TEXT_EXTS.has(ext)) {
    return { ext, kind: 'text' };
  }
  if ((mime === 'application/octet-stream' || !mime) && FILE_EXTS.has(ext)) {
    return { ext, kind: 'file' };
  }
  return null;
};

// Per-process upload root. tmpdir() is /tmp on macOS — Claude CLI can read it
// (project cwd is unrelated; absolute paths in prompts work fine).
// UPLOAD_DIR 从 utils/safe-path.js 引用,只留那一处定义(r193):上传接口返回的路径要和
// 发送时读图、/api/files/raw 判定用的上传目录逐字同一个写法。

/**
 * POST /api/upload
 * Body: { dataUrl: "data:image/png;base64,...", name?: "screenshot.png" }
 * Returns: { path: "/tmp/cgui-attachments/<uuid>.png", url: same, bytes }
 *
 * Express's default JSON limit is 100kb — bumped to 25mb on the route below.
 */
// CN-3:大文件上传报 "entity too large" 根因——前端把文件转 base64 dataUrl 塞进 JSON,
// base64 膨胀 ~33%,撞上全局 `express.json({limit:'25mb'})`(且全量进内存)。修:非 JSON 请求
// 走**原始字节流式上传**——前端直接把 File 当 body 发(Content-Type 非 json),express.json 不解析、
// 不受 25mb 限,这里流式写盘(低内存),仅设一个宽松硬上限防撑爆磁盘。JSON dataUrl 老路保留兼容粘贴。
function parseMultipartSingleFile(rawBuf, contentTypeHeader) {
  const m = String(contentTypeHeader || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m) return null;
  const boundary = `--${m[1] || m[2]}`;
  const bBuf = Buffer.from(boundary, 'latin1');
  const sepBuf = Buffer.from('\r\n\r\n', 'latin1');
  let offset = rawBuf.indexOf(bBuf);
  while (offset >= 0) {
    const partStart = offset + bBuf.length;
    if (rawBuf.subarray(partStart, partStart + 2).toString('latin1') === '--') break;
    const next = rawBuf.indexOf(bBuf, partStart);
    if (next < 0) break;
    const part = rawBuf.subarray(partStart + 2, next - 2);
    const hEnd = part.indexOf(sepBuf);
    if (hEnd >= 0) {
      const head = part.subarray(0, hEnd).toString('utf8');
      const fnMatch = head.match(/filename="([^"]+)"/i);
      if (fnMatch) {
        const ctMatch = head.match(/content-type:\s*([^\r\n;]+)/i);
        return {
          filename: fnMatch[1],
          mime: (ctMatch ? ctMatch[1] : 'application/octet-stream').trim().toLowerCase(),
          data: part.subarray(hEnd + 4),
        };
      }
    }
    offset = next;
  }
  return null;
}

const RAW_MAX = 500 * 1024 * 1024; // 500MB 硬上限
const MULTIPART_MAX = 25 * 1024 * 1024; // 25MB multipart 单文件上限
router.post('/upload', async (req, res) => {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (ct.startsWith('multipart/form-data')) {
    try {
      const chunks = [];
      let bytes = 0;
      let tooLarge = false;
      await new Promise((resolveP, rejectP) => {
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          req.removeListener('data', onData);
          req.removeListener('end', onEnd);
          req.removeListener('error', onError);
          req.removeListener('aborted', onAborted);
          req.removeListener('close', onClose);
          if (err) {
            chunks.length = 0;
            rejectP(err);
          } else {
            resolveP();
          }
        };
        const onData = (c) => {
          if (tooLarge) return;
          bytes += c.length;
          if (bytes > MULTIPART_MAX) {
            tooLarge = true;
            chunks.length = 0;
            req.pause();
            finish(Object.assign(new Error('file too large (>25MB)'), { statusCode: 413 }));
            return;
          }
          chunks.push(c);
        };
        const onEnd = () => finish(null);
        const onError = (err) => finish(err);
        const onAborted = () => finish(Object.assign(new Error('upload aborted'), { aborted: true }));
        const onClose = () => {
          if (!req.complete) finish(Object.assign(new Error('upload closed prematurely'), { aborted: true }));
        };
        req.on('data', onData);
        req.once('end', onEnd);
        req.once('error', onError);
        req.once('aborted', onAborted);
        req.once('close', onClose);
      });
      const parsed = parseMultipartSingleFile(Buffer.concat(chunks), req.headers['content-type']);
      if (!parsed) return res.status(400).json({ error: 'multipart file field required' });
      const uploadType = resolveUploadType(parsed.mime, parsed.filename);
      if (!uploadType) return res.status(415).json({ error: `unsupported mime: ${parsed.mime || '(none)'}` });
      await mkdir(UPLOAD_DIR, { recursive: true });
      const filename = `${randomUUID()}.${uploadType.ext}`;
      const fullPath = join(UPLOAD_DIR, filename);
      await writeFile(fullPath, parsed.data);
      return res.json({ path: fullPath, url: fullPath, bytes: parsed.data.length, mime: parsed.mime, kind: uploadType.kind });
    } catch (err) {
      if (err?.aborted || res.destroyed || res.writableEnded) return undefined;
      const tooBig = err?.statusCode === 413 || /too large/i.test(err.message || '');
      if (tooBig && !res.headersSent) {
        res.setHeader('Connection', 'close');
      }
      return res.status(tooBig ? 413 : 500).json({ error: tooBig ? 'file too large (>25MB)' : '上传失败' });
    }
  }
  if (!ct.includes('application/json')) {
    try {
      const name = decodeURIComponent(String(req.headers['x-upload-name'] || 'file'));
      const mime = (ct.split(';')[0] || '').trim() || 'application/octet-stream';
      const uploadType = resolveUploadType(mime, name);
      if (!uploadType) return res.status(415).json({ error: `unsupported mime: ${mime || '(none)'}` });
      await mkdir(UPLOAD_DIR, { recursive: true });
      const filename = `${randomUUID()}.${uploadType.ext}`;
      const fullPath = join(UPLOAD_DIR, filename);
      let bytes = 0, aborted = false;
      req.on('data', (c) => {
        bytes += c.length;
        if (bytes > RAW_MAX && !aborted) { aborted = true; req.destroy(new Error('file too large (>500MB)')); }
      });
      await pipeline(req, createWriteStream(fullPath));
      return res.json({ path: fullPath, url: fullPath, bytes, mime, kind: uploadType.kind });
    } catch (err) {
      const tooBig = /too large/i.test(err.message || '');
      return res.status(tooBig ? 413 : 500).json({ error: err.message || '上传失败' });
    }
  }
  try {
    const dataUrl = req.body?.dataUrl;
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
      return res.status(400).json({ error: 'dataUrl (base64) required' });
    }
    // Header can carry params (`text/plain;charset=utf-8;base64`) or be empty
    // (`data:;base64,...` for unknown-type files), so split on the first comma
    // and parse the header rather than demand a strict shape.
    const match = dataUrl.match(/^data:([^,]*),(.+)$/);
    if (!match) return res.status(400).json({ error: 'invalid data URL' });
    const header = match[1];
    const isBase64 = /;base64$/i.test(header);
    const mime = header.replace(/;base64$/i, '').split(';')[0].trim().toLowerCase();
    const uploadType = resolveUploadType(mime, req.body?.name);
    if (!uploadType) return res.status(415).json({ error: `unsupported mime: ${mime || '(none)'}` });
    const buf = isBase64
      ? Buffer.from(match[2], 'base64')
      : Buffer.from(decodeURIComponent(match[2]), 'utf8');
    if (buf.length > 24 * 1024 * 1024) {
      return res.status(413).json({ error: 'file too large (>24MB)' });
    }
    await mkdir(UPLOAD_DIR, { recursive: true });
    const filename = `${randomUUID()}.${uploadType.ext}`;
    const fullPath = join(UPLOAD_DIR, filename);
    await writeFile(fullPath, buf);
    res.json({ path: fullPath, url: fullPath, bytes: buf.length, mime, kind: uploadType.kind });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// r63-根因C:回滚重发前查附件本体是否还在(上传目录 7 天 TTL + macOS 自身清 /var/folders),
// 前端据 missing 如实提示"文件已被清理"。只回答 UPLOAD_DIR(cgui-attachments)内的路径 ——
// 该目录是本路由唯一写入位置;目录外一律不判存在性,不当任意路径探针。
router.post('/upload/check', (req, res) => {
  const paths = (Array.isArray(req.body?.paths) ? req.body.paths : [])
    .filter((p) => typeof p === 'string' && p)
    .slice(0, 64);
  const missing = paths.filter((p) => {
    const full = resolve(p);
    if (dirname(full) !== UPLOAD_DIR) return false; // 目录外不判,宁可漏报不误报
    try { return !existsSync(full); } catch { return false; }
  });
  res.json({ missing });
});

export default router;
