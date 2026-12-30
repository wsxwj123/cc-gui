// r366: 子会话提案对外 HTTP 路由：
// - GET  /api/subsession-proposals?parentSessionId=<uuid>
// - PATCH /api/subsession-proposals/:id
// - POST /api/subsession-proposals/:id/start
// - POST /api/subsession-proposals/:id/handle-here
// - POST /api/subsession-proposals/:id/dismiss
import express, { Router } from 'express';
import { grantTokenMatches, isTauriHost, proposalTokenMatches } from '../computer-use/grant-token.js';
import {
  evaluateSubsessionProposalAccess,
  isLocalReq,
  isTauriDesktopOrigin,
} from '../services/auth.js';
import {
  isTunnelRestrictedRead,
  isValidTunnelRestrictedSubsessionProposalQuery,
  matchesApiPrefix,
} from '../services/local-only-gate.js';
import {
  ProposalError,
  dismissProposalById,
  handleProposalHereById,
  listProposalsForParent,
  patchProposalById,
  startProposalById,
} from '../services/subsession-proposals.js';

const router = Router();
const proposalJsonParser = express.json({ limit: '512kb', strict: false });

let runtimeOriginDeps = {
  isAllowedHost: () => true,
  checkOrigin: () => ({ ok: true }),
};

export function configureSubsessionProposalsRouter({ isAllowedHost, checkOrigin } = {}) {
  runtimeOriginDeps = {
    isAllowedHost: typeof isAllowedHost === 'function' ? isAllowedHost : (() => true),
    checkOrigin: typeof checkOrigin === 'function' ? checkOrigin : (() => ({ ok: true })),
  };
}

function sendProposalError(res, err) {
  res.setHeader('Cache-Control', 'no-store');
  if (err instanceof ProposalError) {
    return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
  }
  console.warn(`[subsession-proposals] 路由未预期异常: ${err?.code || err?.name || 'Error'}`);
  return res.status(500).json({ ok: false, code: 'STORAGE_IO_FAILED', error: '子会话提案服务内部错误' });
}

function isCanonicalProposalPath(p) {
  if (typeof p !== 'string' || !p) return false;
  const clean = p.split('?')[0];
  return clean === '/api/subsession-proposals' || clean.startsWith('/api/subsession-proposals/');
}

function applyTauriCorsIfEligible(req, res) {
  if (!isTauriHost() || !isLocalReq(req)) return;
  if (req?.hasDotDotSegment === true) return;
  if (!isCanonicalProposalPath(req?.normalizedPath) || !isCanonicalProposalPath(req?.literalPath)) return;
  const origin = req?.headers?.origin;
  if (!isTauriDesktopOrigin(origin)) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  // 严格不下发 Access-Control-Allow-Credentials
}

function accessGuard({ isWrite }) {
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    applyTauriCorsIfEligible(req, res);

    const restricted = isTunnelRestrictedRead(req);
    if (restricted) {
      const methodUp = String(req.method || '').toUpperCase();
      if (isWrite || methodUp !== 'GET' || !isValidTunnelRestrictedSubsessionProposalQuery(req)) {
        return res.status(403).json({
          ok: false,
          code: 'LOCAL_ONLY',
          error: '该功能仅限电脑本机操作，公网受限访问已拦截',
        });
      }
    }

    const tauriActive = isTauriHost();
    const verdict = evaluateSubsessionProposalAccess(req, {
      isWrite,
      isTauri: tauriActive,
      isAllowedHost: runtimeOriginDeps.isAllowedHost,
      checkOrigin: runtimeOriginDeps.checkOrigin,
      isTunnelRestricted: () => restricted,
      // r366 M5: Tauri 桌面宿主仅认原生 GRANT_TOKEN；非 Tauri 宿主同时认独立 PROPOSAL_TOKEN（供 LAN 非受限浏览器）或 GRANT_TOKEN（本机）
      grantTokenOk: (tok) => (tauriActive
        ? grantTokenMatches(tok)
        : (grantTokenMatches(tok) || proposalTokenMatches(tok))),
    });
    if (!verdict.ok) {
      const desktopHostRequired = tauriActive && verdict.code === 'PROPOSAL_ORIGIN_DENIED';
      return res.status(verdict.status).json({
        ok: false,
        code: verdict.code,
        error: verdict.error,
        ...(desktopHostRequired ? { desktopHostRequired: true } : {}),
      });
    }
    req._proposalAccessDomain = verdict;
    return next();
  };
}

// 1. GET /api/subsession-proposals?parentSessionId=<uuid>
router.get('/subsession-proposals', accessGuard({ isWrite: false }), async (req, res) => {
  try {
    const rawParent = req.query?.parentSessionId;
    if (typeof rawParent !== 'string' || !rawParent) {
      throw new ProposalError(400, 'PROPOSAL_INVALID_INPUT', '必须提供合法的 parentSessionId');
    }
    const restricted = req._proposalAccessDomain?.restricted === true;
    const proposals = await listProposalsForParent(rawParent, { restricted });
    return res.json({ ok: true, proposals });
  } catch (err) {
    return sendProposalError(res, err);
  }
});

// 2. PATCH /api/subsession-proposals/:id
router.patch('/subsession-proposals/:id', accessGuard({ isWrite: true }), proposalJsonParser, async (req, res) => {
  try {
    const proposal = await patchProposalById(req.params.id, req.body);
    return res.json({ ok: true, proposal });
  } catch (err) {
    return sendProposalError(res, err);
  }
});

// 3. POST /api/subsession-proposals/:id/start
router.post('/subsession-proposals/:id/start', accessGuard({ isWrite: true }), proposalJsonParser, async (req, res) => {
  try {
    const data = await startProposalById(req.params.id, req.body);
    return res.json({ ok: true, ...data });
  } catch (err) {
    return sendProposalError(res, err);
  }
});

// 4. POST /api/subsession-proposals/:id/handle-here
router.post('/subsession-proposals/:id/handle-here', accessGuard({ isWrite: true }), proposalJsonParser, async (req, res) => {
  try {
    const data = await handleProposalHereById(req.params.id, req.body);
    return res.json({ ok: true, ...data });
  } catch (err) {
    return sendProposalError(res, err);
  }
});

// 5. POST /api/subsession-proposals/:id/dismiss
router.post('/subsession-proposals/:id/dismiss', accessGuard({ isWrite: true }), proposalJsonParser, async (req, res) => {
  try {
    const proposal = await dismissProposalById(req.params.id, req.body);
    return res.json({ ok: true, proposal });
  } catch (err) {
    return sendProposalError(res, err);
  }
});

// r366 F3: 兜底拦截未匹配的 /api/subsession-proposals* 子路径与非法方法，先过 accessGuard 防止 window-gate 放行后穿透至静态 SPA fallback
router.use('/subsession-proposals', accessGuard({ isWrite: true }), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const methodUp = String(req.method || '').toUpperCase();
  const isKnownCollection = req.path === '/' || req.path === '';
  if (isKnownCollection && methodUp !== 'GET') {
    return res.status(405).json({ ok: false, code: 'PROPOSAL_INVALID_INPUT', error: '该子会话提案路径不支持当前 HTTP 方法' });
  }
  return res.status(404).json({ ok: false, code: 'PROPOSAL_NOT_FOUND', error: '子会话提案接口路径不存在' });
});

// 路由专属 JSON 解析错误处理（挂在 router 之后、全局错误处理器之前）
export function subsessionProposalsBodyErrorHandler(err, req, res, next) {
  if (!err || !matchesApiPrefix(req, '/api/subsession-proposals')) return next(err);
  res.setHeader('Cache-Control', 'no-store');
  applyTauriCorsIfEligible(req, res);
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, code: 'PROPOSAL_STORAGE_FULL', error: '请求体过大' });
  }
  if (err.status === 400 || err instanceof SyntaxError || err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, code: 'PROPOSAL_INVALID_INPUT', error: '请求体必须是合法 JSON' });
  }
  return next(err);
}

export default router;
