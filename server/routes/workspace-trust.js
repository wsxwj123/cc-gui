// r249a 信任接口:GET /api/workspace-trust?cwd= 读判定;POST /api/workspace-trust {cwd, expectRoot} 写信任。
// 路径不过门禁一律 400,code 沿用 checkWorkspacePath 的码(INVALID / NOT_FOUND / OUTSIDE …)。
// POST 与其他写接口同鉴权(挂在 authMiddleware 之后),另加同源校验:带 Sec-Fetch-Site 时只认 same-origin / none。
import { Router } from 'express';
import { checkWorkspacePath } from '../utils/safe-path.js';
import { trustOf, trustWorkspace, TrustError } from '../services/workspace-trust.js';

const router = Router();
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

async function pathGate(cwd) {
  const g = await checkWorkspacePath(cwd, { label: 'cwd' });
  if (g.ok) return g;
  return { ok: false, body: { ok: false, code: g.code, error: g.message || 'invalid cwd' } };
}

router.get('/workspace-trust', async (req, res) => {
  const g = await pathGate(typeof req.query.cwd === 'string' ? req.query.cwd : undefined);
  if (!g.ok) return res.status(400).json(g.body);
  try {
    res.json({ ok: true, ...(await trustOf(g.real)) });
  } catch {
    res.status(400).json({ ok: false, code: 'UNRESOLVED', error: '路径无法解析' });
  }
});

router.post('/workspace-trust', async (req, res) => {
  const sfs = req.headers['sec-fetch-site'];
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
    return res.status(403).json({ ok: false, code: 'CROSS_ORIGIN', error: '只接受本页面发起的信任请求' });
  }
  const body = isPlainObject(req.body) ? req.body : {};
  const g = await pathGate(body.cwd);
  if (!g.ok) return res.status(400).json(g.body);
  try {
    res.json({ ok: true, ...(await trustWorkspace(g.real, body.expectRoot)) });
  } catch (e) {
    if (e instanceof TrustError) return res.status(e.status).json({ ok: false, code: e.code, error: e.message });
    console.warn(`[workspace-trust] 信任写入失败 err=${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
    res.status(500).json({ ok: false, code: 'WRITE_FAILED', error: '写入信任记录失败,原文件未改动。' });
  }
});

export default router;
