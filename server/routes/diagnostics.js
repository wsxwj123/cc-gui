// r321: 诊断路由（GET /api/diagnostics/local 纯本地只读诊断 + POST /api/diagnostics/doctor 按需 CLI 诊断）。
import { Router } from 'express';
import { runLocalDiagnostics, runClaudeDoctor } from '../services/diagnostics.js';
import { isPlainObject } from '../utils/permission-rule-validate.js';

const router = Router();

router.get('/diagnostics/local', async (req, res) => {
  try {
    const hasCwd = Object.hasOwn(req.query || {}, 'cwd');
    const rawCwd = hasCwd ? req.query.cwd : undefined;
    const result = await runLocalDiagnostics({ cwd: rawCwd });
    if (!result.ok) {
      return res.status(result.status).json({ code: result.code, error: result.error });
    }
    return res.status(200).json(result.body);
  } catch (err) {
    console.warn('[diagnostics] local error:', err?.code || err?.name || 'Error');
    return res.status(500).json({ code: 'DIAGNOSTICS_ERROR', error: '本地诊断执行失败' });
  }
});

router.post('/diagnostics/doctor', async (req, res) => {
  try {
    const body = req.body;
    // 无 body 时 express.json 给 {}；显式数组/null/标量一律 400 INVALID_INPUT
    if (body !== undefined && !isPlainObject(body)) {
      return res.status(400).json({ code: 'INVALID_INPUT', error: '请求体必须是 JSON 对象' });
    }
    const hasCwd = body && Object.hasOwn(body, 'cwd') && body.cwd !== undefined;
    const result = await runClaudeDoctor({ cwd: hasCwd ? body.cwd : undefined });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.warn('[diagnostics] doctor error:', err?.code || err?.name || 'Error');
    return res.status(500).json({ code: 'DOCTOR_ERROR', error: '运行 claude doctor 失败' });
  }
});

export default router;
