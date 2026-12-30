// r250 T5 —— 电脑操控确认卡通道路由:
//   POST /api/computer-use/access/request            模型侧申请(X-CGUI-CU-Access 令牌;挂起等作答)
//   POST /api/computer-use/access/respond/:id        页面作答(批准需 x-cgui-grant-token)
//   GET  /api/computer-use/access/pending            未决申请(刷新恢复卡片)
//   GET  /api/computer-use/access/grants             模型侧 list_granted 的内部读接口
//   DELETE /api/computer-use/session-grants/:sessionId/:itemId 撤销「只这个会话」授权
// 同时导出 installComputerUseAccess():装配 cu-access 的令牌校验/运行时/权限档来源,并注册会话生命周期钩子。
import { Router } from 'express';
import { isDirectLocalReq } from '../services/auth.js';
import { grantTokenMatches, isTauriHost } from '../computer-use/grant-token.js';
import { GRANT_FORBIDDEN_MESSAGE } from '../computer-use/cu-common.js';
import {
  verifyAccessToken, accessTokenRevoked, getRuntimeManager, setSessionGrantsProvider,
} from '../computer-use/cu-session.js';
import { registerSessionRuntimeHooks, getActiveChatProcesses } from './chat.js';
import { ACCESS_ERRORS, CuAccessError, configureCuAccessRuntime, getCuAccessService, normalizeCuSessionKey } from '../computer-use/cu-access.js';

const router = Router();
const recentModes = new Map(); // sidKey → 最近一次看到的权限档(turnStart / modeChange)

function resolveSessionMode(sessionId) {
  const sidKey = normalizeCuSessionKey(sessionId);
  if (!sidKey) return 'default';
  let list = [];
  try { list = getActiveChatProcesses(); } catch { list = []; }
  const mine = (Array.isArray(list) ? list : []).filter((p) => p && normalizeCuSessionKey(p.sessionId) === sidKey && typeof p.guiMode === 'string' && p.guiMode);
  if (mine.length) {
    const usable = mine.filter((p) => p.usable === true);
    const pool = usable.length ? usable : mine;
    const pick = pool[pool.length - 1];
    if (pick && pick.guiMode) return pick.guiMode;
  }
  const cached = recentModes.get(sidKey);
  return typeof cached === 'string' && cached ? cached : 'default';
}

export function hasOtherLiveSlotForSession(sessionId, excludeProcId = null, listProcesses = getActiveChatProcesses) {
  const sidKey = normalizeCuSessionKey(sessionId);
  if (!sidKey) return false;
  let list = [];
  try { list = listProcesses(); } catch { list = []; }
  if (!Array.isArray(list)) return false;
  return list.some((p) => (
    p
    && normalizeCuSessionKey(p.sessionId) === sidKey
    && (excludeProcId == null || p.pid !== excludeProcId)
    && p.pumpEnded !== true
    && p.exitCode === null
  ));
}

export function createCuAccessLifecycleHooks({
  listProcesses = getActiveChatProcesses,
  getService = getCuAccessService,
  modesMap = recentModes,
} = {}) {
  return {
    turnStart(info) {
      if (info?.tag?.automationRunId) return;
      const sidKey = normalizeCuSessionKey(info?.sessionId);
      if (sidKey && typeof info.params?.guiMode === 'string' && info.params.guiMode) {
        modesMap.set(sidKey, info.params.guiMode);
      }
    },
    modeChange({ sessionId, mode } = {}) {
      const sidKey = normalizeCuSessionKey(sessionId);
      if (sidKey && typeof mode === 'string' && mode) modesMap.set(sidKey, mode);
    },
    turnEnd(info) {
      if (info?.tag?.automationRunId) return;
      if (info && (info.outcome === 'stopped' || info.outcome === 'failed') && typeof info.sessionId === 'string' && info.sessionId) {
        if (hasOtherLiveSlotForSession(info.sessionId, info.pid ?? info.runId ?? null, listProcesses)) return;
        try { getService().handleTurnStopped(info.sessionId); } catch { /* ignore */ }
      }
    },
    processEnded(info) {
      if (!info || typeof info.sessionId !== 'string' || !info.sessionId) return;
      if (info.reason === 'exit' || info.reason === 'aborted' || info.reason === 'start_failed') {
        if (hasOtherLiveSlotForSession(info.sessionId, info.procId ?? null, listProcesses)) return;
        try { getService().handleSessionEnded(info.sessionId); } catch { /* ignore */ }
        const sidKey = normalizeCuSessionKey(info.sessionId);
        if (sidKey) modesMap.delete(sidKey);
      }
    },
  };
}

let hooksInstalled = false;
/** 启动时装配(幂等):注入依赖给 cu-access 单例,并挂 processEnded / turnStart / turnEnd / modeChange 钩子。 */
export function installComputerUseAccess() {
  configureCuAccessRuntime({
    verifyToken: (token) => verifyAccessToken(token),
    isTokenRevoked: (token) => accessTokenRevoked(token),
    triggerRestart: (sessionId, opts) => getRuntimeManager().triggerRestart(sessionId, opts),
    restartAll: (opts) => getRuntimeManager().restartAll(opts),
    getSessionMode: (sessionId) => resolveSessionMode(sessionId),
    grantTokenMatches: (token) => grantTokenMatches(token),
  });
  // 「只这个会话」授权保存在 cu-access 单例内存里,接到会话运行时的授权读取(读不到会话清单时返回空摘要)。
  setSessionGrantsProvider((sessionId) => getCuAccessService().getSessionGrantSummary(sessionId));
  if (hooksInstalled) return;
  hooksInstalled = true;
  registerSessionRuntimeHooks(createCuAccessLifecycleHooks());
}

function sendError(res, e) {
  if (e instanceof CuAccessError || (e && typeof e.status === 'number' && typeof e.code === 'string')) {
    return res.status(e.status).json({ ok: false, code: e.code, error: e.error || e.message });
  }
  try { console.error(`[cu-access] route error: ${e && e.message ? e.message : e}`); } catch { /* ignore */ }
  return res.status(500).json({ ok: false, code: 'CU_WRITE_FAILED', error: '电脑操控授权通道内部错误。' });
}

router.post('/computer-use/access/request', async (req, res) => {
  if (!isDirectLocalReq(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '电脑操控授权请求仅限本机调用。' });
  }
  req.setTimeout(0);
  res.setTimeout(0);
  try { req.socket?.setKeepAlive?.(true, 30_000); } catch {}
  const isDisconnected = () => Boolean(
    res.closed || res.destroyed || res.writableEnded || (req.socket ? req.socket.destroyed : false),
  );
  if (isDisconnected()) return;
  const ac = new AbortController();
  const onClose = () => {
    if (res.writableEnded) return;
    ac.abort();
  };
  res.on('close', onClose);
  if (isDisconnected()) {
    res.off('close', onClose);
    return;
  }
  const header = req.headers['x-cgui-cu-access'];
  const token = typeof header === 'string' ? header : '';
  try {
    const out = await getCuAccessService().handleRequest({ token, body: req.body, signal: ac.signal });
    res.off('close', onClose);
    if (isDisconnected()) return;
    res.json(out);
  } catch (e) {
    res.off('close', onClose);
    if (isDisconnected()) return;
    sendError(res, e);
  } finally {
    res.off('close', onClose);
  }
});

router.post('/computer-use/access/respond/:id', async (req, res) => {
  const header = req.headers['x-cgui-grant-token'];
  const grantToken = typeof header === 'string' ? header : '';
  const decision = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body.decision : undefined;
  try {
    const out = await getCuAccessService().respond(req.params.id, decision, { grantToken });
    res.json(out);
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/computer-use/access/pending', (req, res) => {
  // r250 安全修复:原生 Tauri 外壳宿主下待决列表要求面板凭证(普通浏览器页面拿不到凭证)。
  // 可选 query sessionId:非空字符串时只返回该会话的条目;不传保持返回全部(兼容旧验收)。
  if (isTauriHost()) {
    const header = req.headers['x-cgui-grant-token'];
    const credential = typeof header === 'string' ? header : '';
    let ok = false;
    try { ok = grantTokenMatches(credential) === true; } catch { ok = false; }
    if (!ok) return res.status(403).json({ ok: false, code: 'CU_GRANT_FORBIDDEN', error: GRANT_FORBIDDEN_MESSAGE });
  }
  try {
    const sid = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : '';
    res.json({ requests: getCuAccessService().listPending(sid) });
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/computer-use/access/grants', async (req, res) => {
  const header = req.headers['x-cgui-cu-access'];
  const token = typeof header === 'string' ? header : '';
  try {
    const view = await getCuAccessService().handleListGrants({ token });
    res.json(view);
  } catch (e) {
    sendError(res, e);
  }
});

router.delete('/computer-use/session-grants/:sessionId/:itemId', async (req, res) => {
  try {
    const removed = await getCuAccessService().revokeSessionGrantAndRestart(req.params.sessionId, req.params.itemId);
    if (!removed) {
      return res.status(404).json({ ok: false, code: 'CU_ACCESS_NOT_FOUND', error: ACCESS_ERRORS.GRANT_NOT_FOUND });
    }
    res.json({ ok: true });
  } catch (e) {
    sendError(res, e);
  }
});

export default router;
