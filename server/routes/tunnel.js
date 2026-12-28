// r335: 公网加密隧道控制面路由（/api/tunnel/*，全部本机专属 + 路由级 16 KiB 严格 JSON 解析 + no-store）。
import { Router } from 'express';
import { parseSafeJsonObject } from '../utils/bundled-tools.js';
import {
  generateStrongPassword,
  validateStrongPassword,
} from '../utils/tunnel-ssh-guard.js';
import {
  clearTunnelAudit,
  getTunnelAuditSnapshot,
  isLocalReq,
  listActiveTunnelSessions,
  revokeAllTunnelSessions,
  revokeTunnelSession,
  setPassword,
  withNetworkConfigLock,
} from '../services/auth.js';
import {
  deleteNamedTunnelConfig,
  emergencyStopManagedTunnel,
  getTunnelStatusSnapshot,
  saveNamedTunnelConfig,
  startManagedTunnel,
  stopManagedTunnel,
} from '../services/cloudflared-tunnel.js';

const router = Router();
const MAX_JSON_BYTES = 16 * 1024; // 16 KiB

function isJsonContentType(headerVal) {
  if (typeof headerVal !== 'string') return false;
  return headerVal.split(';')[0].trim().toLowerCase() === 'application/json';
}

/** 路由级 16 KiB 严格 JSON 解析器（在 index.js 中对 /api/tunnel 跳过全局 25mb 解析器）。 */
function strictTunnelJsonBody({ allowEmpty = false } = {}) {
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
          code: 'TUNNEL_UNSUPPORTED_MEDIA_TYPE',
          error: '请求头 Content-Type 必须为 application/json',
        });
      }
      if (Number.isFinite(n) && n > MAX_JSON_BYTES) {
        return res.status(413).json({
          ok: false,
          code: 'TUNNEL_PAYLOAD_TOO_LARGE',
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
          code: 'TUNNEL_UNSUPPORTED_MEDIA_TYPE',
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
          code: 'TUNNEL_PAYLOAD_TOO_LARGE',
          error: '请求体超过 16 KiB 上限',
        });
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      if (aborted || res.headersSent) return;
      aborted = true;
      res.status(400).json({ ok: false, code: 'TUNNEL_INVALID_INPUT', error: '读取请求体失败' });
    });

    req.on('end', () => {
      if (aborted || res.headersSent) return;
      if (totalBytes === 0) {
        if (!allowEmpty) {
          if (!isJsonContentType(contentType)) {
            return res.status(415).json({
              ok: false,
              code: 'TUNNEL_UNSUPPORTED_MEDIA_TYPE',
              error: '请求头 Content-Type 必须为 application/json',
            });
          }
          return res.status(400).json({ ok: false, code: 'TUNNEL_INVALID_INPUT', error: '请求体不能为空' });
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
          code: 'TUNNEL_INVALID_INPUT',
          error: '请求体必须是合法的 JSON 对象',
        });
      }
      return next();
    });
  };
}

// 统一响应头与兜底本机守卫
router.use('/tunnel', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isLocalReq(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作' });
  }
  return next();
});

// 1. GET /api/tunnel/status
router.get('/tunnel/status', async (_req, res) => {
  try {
    const snap = await getTunnelStatusSnapshot({ withVersion: true });
    return res.json(snap);
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'TUNNEL_INTERNAL_ERROR', error: err?.message || '读取隧道状态失败' });
  }
});

// 2. POST /api/tunnel/start
const ALLOWED_START_KEYS = new Set(['mode', 'durationMinutes', 'accessProfile']);
const ALLOWED_MODES = new Set(['quick', 'named']);
const ALLOWED_PROFILES = new Set(['lan-parity', 'standard', 'readonly-approve']);

router.post('/tunnel/start', strictTunnelJsonBody({ allowEmpty: true }), async (req, res) => {
  const body = req.body || {};
  for (const k of Object.keys(body)) {
    if (!ALLOWED_START_KEYS.has(k)) {
      return res.status(400).json({ ok: false, code: 'TUNNEL_INVALID_INPUT', error: `不允许的参数：${k}` });
    }
  }

  const mode = body.mode === undefined ? 'quick' : body.mode;
  if (typeof mode !== 'string' || !ALLOWED_MODES.has(mode)) {
    return res.status(400).json({ ok: false, code: 'TUNNEL_INVALID_INPUT', error: 'mode 仅支持 quick 或 named' });
  }

  let durationMinutes = 240;
  if (Object.hasOwn(body, 'durationMinutes') && body.durationMinutes !== undefined) {
    const d = body.durationMinutes;
    if (d === null) {
      durationMinutes = null;
    } else if (typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 525600) {
      durationMinutes = d;
    } else {
      return res.status(400).json({
        ok: false,
        code: 'TUNNEL_INVALID_INPUT',
        error: 'durationMinutes 必须为 1..525600 的正整数或 null（不自动关闭）',
      });
    }
  }

  const accessProfile = body.accessProfile === undefined ? 'lan-parity' : body.accessProfile;
  if (typeof accessProfile !== 'string' || !ALLOWED_PROFILES.has(accessProfile)) {
    return res.status(400).json({
      ok: false,
      code: 'TUNNEL_INVALID_INPUT',
      error: 'accessProfile 仅支持 lan-parity、standard 或 readonly-approve',
    });
  }

  try {
    const result = await startManagedTunnel({ mode, durationMinutes, accessProfile });
    if (!result.ok) {
      return res.status(result.status || 502).json({
        ok: false,
        code: result.code || 'TUNNEL_START_FAILED',
        error: result.error || '启动公网隧道失败',
      });
    }
    return res.json({ ok: true, status: result.status });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      code: 'TUNNEL_START_FAILED',
      error: err?.message || '启动公网隧道失败',
    });
  }
});

// 3. POST /api/tunnel/stop（不接受跳过吊销选项，仅允许空体或 {}）
router.post('/tunnel/stop', strictTunnelJsonBody({ allowEmpty: true }), async (req, res) => {
  if (Object.keys(req.body || {}).length > 0) {
    return res.status(400).json({
      ok: false,
      code: 'TUNNEL_INVALID_INPUT',
      error: '关闭隧道接口不接受额外参数',
    });
  }
  try {
    const result = await stopManagedTunnel();
    if (!result.ok) {
      return res.status(result.status || 409).json({
        ok: false,
        code: result.code || 'TUNNEL_BUSY',
        error: result.error || '关闭隧道失败',
      });
    }
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'TUNNEL_STOP_FAILED', error: err?.message || '关闭隧道失败' });
  }
});

// 4. POST /api/tunnel/emergency-stop（仅允许空体或 {}）
router.post('/tunnel/emergency-stop', strictTunnelJsonBody({ allowEmpty: true }), async (req, res) => {
  if (Object.keys(req.body || {}).length > 0) {
    return res.status(400).json({
      ok: false,
      code: 'TUNNEL_INVALID_INPUT',
      error: '紧急关停接口不接受额外参数',
    });
  }
  try {
    const result = await emergencyStopManagedTunnel();
    return res.json({
      ok: true,
      revokedCount: result.revokedCount,
      disconnectedWs: result.disconnectedWs,
      status: result.status,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'TUNNEL_STOP_FAILED', error: err?.message || '紧急关停失败' });
  }
});

// 5. POST /api/tunnel/password
const ALLOWED_PASSWORD_KEYS = new Set(['password', 'generateRandom', 'revokeExistingSessions']);

router.post('/tunnel/password', strictTunnelJsonBody({ allowEmpty: false }), async (req, res) => {
  const body = req.body || {};
  for (const k of Object.keys(body)) {
    if (!ALLOWED_PASSWORD_KEYS.has(k)) {
      return res.status(400).json({ ok: false, code: 'TUNNEL_INVALID_INPUT', error: `不允许的参数：${k}` });
    }
  }
  const hasPwdProp = Object.hasOwn(body, 'password') && body.password !== undefined;
  const hasGenProp = Object.hasOwn(body, 'generateRandom') && body.generateRandom !== undefined;
  if (hasGenProp && typeof body.generateRandom !== 'boolean') {
    return res.status(400).json({ ok: false, code: 'TUNNEL_INVALID_INPUT', error: 'generateRandom 必须为布尔值' });
  }
  if (Object.hasOwn(body, 'revokeExistingSessions') && body.revokeExistingSessions !== undefined && typeof body.revokeExistingSessions !== 'boolean') {
    return res.status(400).json({ ok: false, code: 'TUNNEL_INVALID_INPUT', error: 'revokeExistingSessions 必须为布尔值' });
  }
  const wantRandom = body.generateRandom === true;
  if (hasPwdProp && wantRandom) {
    return res.status(400).json({
      ok: false,
      code: 'TUNNEL_INVALID_INPUT',
      error: 'password 与 generateRandom: true 不可同时传入',
    });
  }
  if (!hasPwdProp && !wantRandom) {
    return res.status(400).json({
      ok: false,
      code: 'TUNNEL_INVALID_INPUT',
      error: '请提供手动口令 password，或传入 generateRandom: true 生成随机强口令',
    });
  }

  let finalPassword;
  if (wantRandom) {
    finalPassword = generateStrongPassword(12);
  } else {
    if (typeof body.password !== 'string') {
      return res.status(400).json({ ok: false, code: 'TUNNEL_INVALID_INPUT', error: 'password 必须是字符串' });
    }
    const check = validateStrongPassword(body.password);
    if (!check.ok) {
      return res.status(400).json({ ok: false, code: 'TUNNEL_WEAK_PASSWORD', error: check.error });
    }
    finalPassword = body.password;
  }

  const revokeExisting = body.revokeExistingSessions !== undefined ? body.revokeExistingSessions : true;
  try {
    const out = await withNetworkConfigLock(async () => {
      setPassword(finalPassword);
      const revoked = revokeExisting
        ? revokeAllTunnelSessions({ recordAudit: true, detail: '重置公网强口令并吊销旧会话' })
        : { revokedCount: 0, disconnectedWs: 0 };
      return { revokedCount: revoked.revokedCount };
    });
    return res.json({
      ok: true,
      hasStrongPassword: true,
      generatedPassword: wantRandom ? finalPassword : null,
      revokedCount: out.revokedCount,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'TUNNEL_PASSWORD_FAILED', error: err?.message || '设置强口令失败' });
  }
});

// 6. PUT /api/tunnel/named-config & DELETE /api/tunnel/named-config
const ALLOWED_NAMED_CONFIG_KEYS = new Set(['hostname', 'token']);

router.put('/tunnel/named-config', strictTunnelJsonBody({ allowEmpty: false }), async (req, res) => {
  const body = req.body || {};
  for (const k of Object.keys(body)) {
    if (!ALLOWED_NAMED_CONFIG_KEYS.has(k)) {
      return res.status(400).json({ ok: false, code: 'TUNNEL_INVALID_INPUT', error: `不允许的字段：${k}` });
    }
  }
  try {
    const result = await saveNamedTunnelConfig({
      hostname: body.hostname,
      token: Object.hasOwn(body, 'token') ? body.token : undefined,
    });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        ok: false,
        code: result.code || 'TUNNEL_INVALID_INPUT',
        error: result.error,
      });
    }
    return res.json({ ok: true, namedConfig: result.namedConfig });
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'TUNNEL_CONFIG_SAVE_FAILED', error: err?.message || '保存命名隧道配置失败' });
  }
});

router.delete('/tunnel/named-config', async (_req, res) => {
  try {
    const result = await deleteNamedTunnelConfig();
    if (!result.ok) {
      return res.status(result.status || 409).json({
        ok: false,
        code: result.code || 'TUNNEL_ALREADY_RUNNING',
        error: result.error,
      });
    }
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, code: 'TUNNEL_CONFIG_DELETE_FAILED', error: err?.message || '删除命名隧道配置失败' });
  }
});

// 7. GET /api/tunnel/sessions & DELETE /api/tunnel/sessions/:sid
router.get('/tunnel/sessions', (_req, res) => {
  return res.json({ ok: true, sessions: listActiveTunnelSessions() });
});

router.delete('/tunnel/sessions/:sid', (req, res) => {
  const sid = req.params.sid;
  const result = revokeTunnelSession(sid, { recordAudit: true, detail: '管理员手动踢出远端会话' });
  if (!result.found) {
    return res.status(404).json({ ok: false, code: 'TUNNEL_SESSION_NOT_FOUND', error: '指定的远端会话不存在或已失效' });
  }
  return res.json({ ok: true, sid, disconnectedWs: result.disconnectedWs });
});

// 8. GET /api/tunnel/audit & DELETE /api/tunnel/audit
router.get('/tunnel/audit', (_req, res) => {
  return res.json(getTunnelAuditSnapshot());
});

router.delete('/tunnel/audit', (_req, res) => {
  const stats = clearTunnelAudit();
  return res.json({ ok: true, stats });
});

export default router;
