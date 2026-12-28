// r321 / r333: 诊断路由（local、doctor 及内存有界脱敏模型 API 请求追踪日志查询/清空/导出）。
import { Router } from 'express';
import { runLocalDiagnostics, runClaudeDoctor } from '../services/diagnostics.js';
import { isPlainObject } from '../utils/permission-rule-validate.js';
import {
  requestTraceStore,
  MAX_TRACE_ENTRIES,
  VALID_PROTOCOLS,
  VALID_STATUSES,
} from '../utils/request-trace.js';

const router = Router();

function parseTraceFilterQuery(query) {
  const q = query && typeof query === 'object' ? query : {};
  let protocol = null;
  if (Object.hasOwn(q, 'protocol')) {
    const raw = q.protocol;
    if (typeof raw !== 'string' || !VALID_PROTOCOLS.has(raw)) {
      return { ok: false, code: 'INVALID_FILTER', error: 'protocol 参数非法，仅支持 openai、anthropic 或 gemini' };
    }
    protocol = raw;
  }

  let status = null;
  if (Object.hasOwn(q, 'status')) {
    const raw = q.status;
    if (typeof raw !== 'string' || !VALID_STATUSES.has(raw)) {
      return { ok: false, code: 'INVALID_FILTER', error: 'status 参数非法，仅支持 ok、error 或 aborted' };
    }
    status = raw;
  }

  let limit = MAX_TRACE_ENTRIES;
  if (Object.hasOwn(q, 'limit')) {
    const raw = q.limit;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
      return { ok: false, code: 'INVALID_FILTER', error: `limit 参数非法，须为 1 至 ${MAX_TRACE_ENTRIES} 之间的整数` };
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TRACE_ENTRIES) {
      return { ok: false, code: 'INVALID_FILTER', error: `limit 参数超出范围，须在 1 至 ${MAX_TRACE_ENTRIES} 之间` };
    }
    limit = parsed;
  }

  return { ok: true, filters: { protocol, status, limit } };
}

function formatLocalExportTimestamp(d = new Date()) {
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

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

router.get('/diagnostics/request-traces', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const parsed = parseTraceFilterQuery(req.query);
  if (!parsed.ok) {
    return res.status(400).json({ code: parsed.code, error: parsed.error });
  }
  const result = requestTraceStore.query(parsed.filters);
  return res.status(200).json({
    ok: true,
    capacity: result.capacity,
    totalStored: result.totalStored,
    filteredCount: result.filteredCount,
    traces: result.traces,
  });
});

router.delete('/diagnostics/request-traces', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const cleared = requestTraceStore.clear();
  return res.status(200).json({ ok: true, cleared });
});

router.get('/diagnostics/request-traces/export', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const parsed = parseTraceFilterQuery(req.query);
  if (!parsed.ok) {
    return res.status(400).json({ code: parsed.code, error: parsed.error });
  }
  const result = requestTraceStore.query(parsed.filters);
  const filename = `cc-gui-request-traces-${formatLocalExportTimestamp(new Date())}.json`;
  const payload = {
    schemaVersion: 1,
    exportedAt: Date.now(),
    redacted: true,
    capacity: result.capacity,
    count: result.traces.length,
    filters: parsed.filters,
    traces: result.traces,
  };
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(200).send(JSON.stringify(payload, null, 2));
});

export default router;
