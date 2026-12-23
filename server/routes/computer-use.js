// r250 T6 —— 电脑操控的 GUI 侧管理端点(INTERFACE §3)。
//   GET  /api/computer-use/status          状态(驱动/锁/权限/运行时;已删字段不再出现)
//   POST /api/computer-use/enable          启用/卸载 {enabled:boolean};仅传 thirdPartyLoad 时写该开关
//   POST /api/computer-use/doctor          环境自检(check_permissions;变化时才重启运行时)
//   POST /api/computer-use/runtime/restart-all  总是重启全部运行时
//   GET  /api/computer-use/runtime         运行时列表(含 manifestPath/policyPath/lastRestartReason)
//   GET  /api/computer-use/grants          授权视图(v2;前台按当前时间实算)
//   POST /api/computer-use/grants          授权写入(扩权需 x-cgui-grant-token;等重启完成再返回)
//   GET  /api/computer-use/apps            已安装应用列表(添加应用候选)
//   GET  /api/computer-use/app-info        单个应用身份校验
//   POST /api/computer-use/open-settings   打开系统设置(缺授权提示里的按钮)
// 确认卡通道与会话级授权撤销在 routes/computer-use-access.js(T5);这里不重复注册。
import { Router } from 'express';
import { realpathSync } from 'fs';
import { delimiter, dirname, isAbsolute, join, sep } from 'path';
import { CuControlError, getComputerUseControl } from '../computer-use/cu-control.js';
import { grantTokenMatches, isTauriHost } from '../computer-use/grant-token.js';
import { GRANT_FORBIDDEN_MESSAGE } from '../computer-use/cu-common.js';

const router = Router();

// r250 安全修复:仅原生 Tauri 外壳宿主下,启停/自检/重启类管理端点要求面板凭证
// (普通浏览器页面拿不到凭证)。非 Tauri 宿主(开发/测试/旧验收自起后端)保持原行为。
function tauriGrantDenied(req, res) {
  if (!isTauriHost()) return false;
  const header = req.headers['x-cgui-grant-token'];
  const credential = typeof header === 'string' ? header : '';
  let ok = false;
  try { ok = grantTokenMatches(credential) === true; } catch { ok = false; }
  if (ok) return false;
  res.status(403).json({ ok: false, code: 'CU_GRANT_FORBIDDEN', error: GRANT_FORBIDDEN_MESSAGE });
  return true;
}

function sendError(res, e) {
  if (e instanceof CuControlError || (e && typeof e.status === 'number' && typeof e.code === 'string')) {
    return res.status(e.status).json({ ok: false, code: e.code, error: e.error || e.message });
  }
  try { console.error(`[cu-route] ${e && e.message ? e.message : e}`); } catch { /* ignore */ }
  return res.status(500).json({ ok: false, code: 'CU_WRITE_FAILED', error: '电脑操控处理失败。' });
}

function wrap(handler) {
  return async (req, res) => {
    try { await handler(req, res); } catch (e) { sendError(res, e); }
  };
}

// r151q 第 15 项:稳定 node 路径(纯函数,旧单测仍引用;管理端点已不再返回 nodePath)。
const VERSION_SEGMENT = /^v?\d+\.\d+(?:\.\d+)?(?:[._+-][0-9A-Za-z.]+)?$/;
const inVersionedDir = (p) => dirname(p).split(sep).some((seg) => VERSION_SEGMENT.test(seg));
export function stableNodePath(execPath, envPath, platform = process.platform) {
  if (platform === 'win32' || typeof execPath !== 'string' || !isAbsolute(execPath) || !inVersionedDir(execPath)) return execPath;
  let real;
  try { real = realpathSync(execPath); } catch { return execPath; }
  for (const dir of String(envPath || '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, 'node');
    if (inVersionedDir(candidate)) continue;
    try { if (realpathSync(candidate) === real) return candidate; } catch { /* 不存在 / 断链:看下一个 */ }
  }
  return execPath;
}

router.get('/computer-use/status', wrap(async (req, res) => {
  res.json(await getComputerUseControl().status());
}));

router.post('/computer-use/enable', wrap(async (req, res) => {
  if (tauriGrantDenied(req, res)) return;
  res.json(await getComputerUseControl().enable(req.body));
}));

router.post('/computer-use/doctor', wrap(async (req, res) => {
  if (tauriGrantDenied(req, res)) return;
  res.json(await getComputerUseControl().doctor());
}));

router.post('/computer-use/runtime/restart-all', wrap(async (req, res) => {
  if (tauriGrantDenied(req, res)) return;
  res.json(await getComputerUseControl().restartAll());
}));

router.get('/computer-use/runtime', wrap(async (req, res) => {
  res.json(await getComputerUseControl().runtime());
}));

router.get('/computer-use/state', wrap(async (req, res) => {
  res.json(getComputerUseControl().getState());
}));

router.get('/computer-use/grants', wrap(async (req, res) => {
  res.json(await getComputerUseControl().getGrants());
}));

router.post('/computer-use/grants', wrap(async (req, res) => {
  // 只认单值字符串头;Node 会把同名头用 ", " 拼成一个字符串,拼出的值不会等于凭证。
  const header = req.headers['x-cgui-grant-token'];
  const credential = typeof header === 'string' ? header : '';
  res.json(await getComputerUseControl().updateGrants(req.body, { credential }));
}));

router.get('/computer-use/apps', wrap(async (req, res) => {
  const refresh = req.query.refresh === '1' || req.query.noCache === '1';
  res.json(await getComputerUseControl().listApps({ refresh }));
}));

router.post('/computer-use/pick-app', wrap(async (req, res) => {
  if (tauriGrantDenied(req, res)) return;
  res.json(await getComputerUseControl().pickApp());
}));

router.get('/computer-use/app-info', wrap(async (req, res) => {
  const { bundleId } = req.query;
  if (typeof bundleId !== 'string' || bundleId.length === 0 || bundleId.length > 200) {
    return res.status(400).json({ ok: false, code: 'CU_INVALID_ARGUMENT', error: 'bundleId 必须是非空字符串。' });
  }
  res.json(await getComputerUseControl().appInfo(bundleId));
}));

router.post('/computer-use/open-settings', wrap(async (req, res) => {
  const pane = req.body && typeof req.body === 'object' ? req.body.pane : undefined;
  res.json(await getComputerUseControl().openSettings({ pane: pane === 'screenRecording' ? 'screenRecording' : 'accessibility' }));
}));

export default router;
