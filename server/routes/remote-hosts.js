// r335: 远程主机 SSH 管理路由（/api/remote-hosts/*，全部本机专属 + 路由级 16 KiB 严格 JSON 解析 + no-store）。
import { Router } from 'express';
import { parseSafeJsonObject } from '../utils/bundled-tools.js';
import { isLocalReq } from '../services/auth.js';
import {
  createRemoteHost,
  deleteRemoteHost,
  listAvailableSshKeys,
  listRemoteHosts,
  probeRemoteHost,
  updateRemoteHost,
} from '../services/remote-hosts.js';

const router = Router();
const MAX_JSON_BYTES = 16 * 1024; // 16 KiB

function isJsonContentType(headerVal) {
  if (typeof headerVal !== 'string') return false;
  return headerVal.split(';')[0].trim().toLowerCase() === 'application/json';
}

function strictSshJsonBody({ allowEmpty = false } = {}) {
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isLocalReq(req)) {
      return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作' });
    }
    const contentType = req.headers['content-type'];
    const declaredLen = req.headers['content-length'];
    if (declaredLen !== undefined) {
      const n = Number(declaredLen);
      if (Number.isFinite(n) && n > 0 && !isJsonContentType(contentType)) {
        return res.status(415).json({
          ok: false,
          code: 'SSH_UNSUPPORTED_MEDIA_TYPE',
          error: '请求头 Content-Type 必须为 application/json',
        });
      }
      if (Number.isFinite(n) && n > MAX_JSON_BYTES) {
        return res.status(413).json({
          ok: false,
          code: 'SSH_PAYLOAD_TOO_LARGE',
          error: '请求体超过 16 KiB 上限',
        });
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      if (totalBytes === 0 && chunk.length > 0 && !isJsonContentType(contentType)) {
        aborted = true;
        req.pause();
        res.status(415).json({
          ok: false,
          code: 'SSH_UNSUPPORTED_MEDIA_TYPE',
          error: '请求头 Content-Type 必须为 application/json',
        });
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > MAX_JSON_BYTES) {
        aborted = true;
        req.pause();
        res.status(413).json({
          ok: false,
          code: 'SSH_PAYLOAD_TOO_LARGE',
          error: '请求体超过 16 KiB 上限',
        });
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      if (aborted || res.headersSent) return;
      aborted = true;
      res.status(400).json({ ok: false, code: 'SSH_INVALID_INPUT', error: '读取请求体失败' });
    });

    req.on('end', () => {
      if (aborted || res.headersSent) return;
      if (totalBytes === 0) {
        if (!allowEmpty) {
          if (!isJsonContentType(contentType)) {
            return res.status(415).json({
              ok: false,
              code: 'SSH_UNSUPPORTED_MEDIA_TYPE',
              error: '请求头 Content-Type 必须为 application/json',
            });
          }
          return res.status(400).json({ ok: false, code: 'SSH_INVALID_INPUT', error: '请求体不能为空' });
        }
        req.body = {};
        return next();
      }
      const rawText = Buffer.concat(chunks).toString('utf8');
      try {
        req.body = parseSafeJsonObject(rawText);
      } catch {
        return res.status(400).json({
          ok: false,
          code: 'SSH_INVALID_INPUT',
          error: '请求体必须是合法的 JSON 对象',
        });
      }
      return next();
    });
  };
}

// 统一响应头与本机兜底门禁
router.use('/remote-hosts', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isLocalReq(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作' });
  }
  return next();
});

// 1. GET /api/remote-hosts
router.get('/remote-hosts', (_req, res) => {
  const result = listRemoteHosts();
  if (!result.ok) {
    return res.status(result.status || 409).json({
      ok: false,
      code: result.code || 'SSH_CONFIG_CORRUPTED',
      error: result.error,
    });
  }
  return res.json(result);
});

// 2. GET /api/remote-hosts/ssh-keys
router.get('/remote-hosts/ssh-keys', (_req, res) => {
  return res.json(listAvailableSshKeys());
});

// 3. POST /api/remote-hosts
router.post('/remote-hosts', strictSshJsonBody({ allowEmpty: false }), async (req, res) => {
  try {
    const result = await createRemoteHost(req.body);
    if (!result.ok) {
      return res.status(result.status || 400).json({
        ok: false,
        code: result.code || 'SSH_INVALID_INPUT',
        error: result.error,
      });
    }
    return res.status(201).json({ ok: true, host: result.host });
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'SSH_SAVE_FAILED', error: err?.message || '保存远程主机失败' });
  }
});

// 4. PUT /api/remote-hosts/:id
router.put('/remote-hosts/:id', strictSshJsonBody({ allowEmpty: false }), async (req, res) => {
  try {
    const result = await updateRemoteHost(req.params.id, req.body);
    if (!result.ok) {
      return res.status(result.status || 400).json({
        ok: false,
        code: result.code || 'SSH_INVALID_INPUT',
        error: result.error,
      });
    }
    return res.json({ ok: true, host: result.host });
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'SSH_SAVE_FAILED', error: err?.message || '更新远程主机失败' });
  }
});

// 5. DELETE /api/remote-hosts/:id
router.delete('/remote-hosts/:id', async (req, res) => {
  try {
    const result = await deleteRemoteHost(req.params.id);
    if (!result.ok) {
      return res.status(result.status || 404).json({
        ok: false,
        code: result.code || 'SSH_HOST_NOT_FOUND',
        error: result.error,
      });
    }
    return res.json({ ok: true, id: result.id });
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'SSH_DELETE_FAILED', error: err?.message || '删除远程主机失败' });
  }
});

// 6. POST /api/remote-hosts/:id/probe（允许空体或 {}）
router.post('/remote-hosts/:id/probe', strictSshJsonBody({ allowEmpty: true }), async (req, res) => {
  if (Object.keys(req.body || {}).length > 0) {
    return res.status(400).json({
      ok: false,
      code: 'SSH_INVALID_INPUT',
      error: '探测接口不接受额外参数',
    });
  }
  try {
    const result = await probeRemoteHost(req.params.id);
    if (!result.ok) {
      return res.status(result.status || 400).json({
        ok: false,
        code: result.code || 'SSH_PROBE_FAILED',
        error: result.error,
      });
    }
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'SSH_PROBE_FAILED', error: err?.message || '执行 SSH 探测失败' });
  }
});

export default router;
