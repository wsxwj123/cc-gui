// r250 安全修复(第 2 轮):原生桌面宿主(CGUI_TAURI=1)下的「窗口凭证门」。
//
// 为什么需要:模型浏览器打开 http://127.0.0.1:<port> 后,页面与本机后端同源,而同源下
// 既能看到主界面又能从右侧竖轨点开内置终端(term-open 走 /ws,缺省 cwd=HOME 起登录 shell),
// 读出 ~/.claude-gui/cu-runtime/panel-token 并调用审批接口自批。根因是后端把「原生桌面窗口」
// 与「本机普通浏览器页面」混为一谈(回环一律免密)。这里在桌面宿主下要求本机回环的 /api/* 与
// /ws 握手携带只有原生窗口能取得的窗口凭证(与面板凭证同一枚 token):
//   - 请求头 x-cgui-grant-token、Cookie cgui_wt 或查询参数 wt 任一命中 grantTokenMatches
//     (原生窗口只写 Cookie 与请求头;查询参数 wt 仅作测试与诊断备用,客户端不把凭证放进 URL);
//   - 有密码时用户本人经密码登录的本机浏览器带有效登录 Cookie(cgui_token)也放行;
//   - 密码登录页需要的 /api/login、/api/auth-status、健康检查 /api/health,以及桌面外壳复用时探测
//     本机构建是否带本地 bot 路由用的 /api/bots/available(只返回几个布尔值)放行;
//   - 非 /api 路径(静态页面)放行:模型浏览器可加载页面外壳,但所有 API 与 WS 被拒。
// 远程请求(非回环,走既有密码闸)与非 Tauri 宿主(开发/测试/旧验收自起后端)不启用此门。
import { hasPassword, isLocalReq, parseCookies, verifyToken } from '../services/auth.js';
import { grantTokenMatches, isTauriHost } from './grant-token.js';

export const WINDOW_FORBIDDEN_CODE = 'CU_WINDOW_FORBIDDEN';
export const WINDOW_FORBIDDEN_MESSAGE = '本机浏览器访问受限：请使用 CC-GUI 桌面窗口。';

const WINDOW_COOKIE_NAME = 'cgui_wt';

// 密码登录页在 API 层真正需要的端点:登录页只调 GET /api/auth-status 判定是否锁定、POST /api/login 提交密码;
// /api/health 供外壳健康/版本探测,/api/bots/available 供外壳判断已有后端是否带本地 bot 路由(只返回 available/telegram/wechat
// 三个布尔值,路由只在带 bots.local.js 的本机构建里存在),始终放行。其余一律不放行(保守取最小)。
const AUTH_EXEMPT_API_PATHS = new Set(['/api/login', '/api/auth-status', '/api/health', '/api/bots/available', '/api/bootstrap']);

function normalizePathname(pathname) {
  if (typeof pathname !== 'string' || !pathname) return '';
  let p = pathname.replace(/\/{2,}/g, '/').toLowerCase();
  if (p.length > 1 && p.endsWith('/')) p = p.replace(/\/+$/, '') || '/';
  return p;
}

/** 登录页与桌面外壳探测所需的最小 API 放行路径(含 /api/health、/api/bots/available)。参数为完整请求路径(如 /api/login)。 */
export function isAuthExemptPath(pathname) {
  return AUTH_EXEMPT_API_PATHS.has(normalizePathname(pathname));
}

function isApiPath(pathname) {
  const p = normalizePathname(pathname);
  return p === '/api' || p.startsWith('/api/');
}

function queryParam(req, name) {
  const raw = req?.originalUrl || req?.url;
  if (typeof raw !== 'string' || !raw) return '';
  try {
    return new URL(raw, 'http://localhost').searchParams.get(name) || '';
  } catch {
    return '';
  }
}

/**
 * 请求携带的窗口凭证是否有效:依次看请求头 x-cgui-grant-token、Cookie cgui_wt、查询参数 wt(测试/诊断备用通道)。
 * 任何一步异常按不通过处理;比对走 grantTokenMatches(定长常量时间)。
 */
export function windowCredentialOk(req) {
  try {
    const header = req?.headers?.['x-cgui-grant-token'];
    const candidates = [];
    if (typeof header === 'string' && header) candidates.push(header);
    try {
      const cookie = parseCookies(req)[WINDOW_COOKIE_NAME];
      if (typeof cookie === 'string' && cookie) candidates.push(cookie);
    } catch { /* 畸形 Cookie:不影响其余候选 */ }
    const q = queryParam(req, 'wt');
    if (q) candidates.push(q);
    for (const candidate of candidates) {
      try {
        if (grantTokenMatches(candidate) === true) return true;
      } catch { /* 单个候选异常按不匹配 */ }
    }
  } catch { /* 任何意外都按不通过 */ }
  return false;
}

/** 有密码且请求带有效登录 Cookie(cgui_token):用户本人经密码登录的本机浏览器照常放行。 */
export function windowLoginCookieOk(req) {
  try {
    if (!hasPassword()) return false;
    return verifyToken(parseCookies(req).cgui_token) === true;
  } catch {
    return false;
  }
}

/**
 * 挂到 express 上(须在所有 /api 路由与静态资源之前)。仅 isTauriHost() 且 isLocalReq(req) 生效。
 * 双轨 OR 校验 req.normalizedPath 与折叠多斜杠后的 req.path：任一命中 /api 即受控，且须所有命中的候选路径均属豁免白名单才放行。
 */
export function installWindowGate(app) {
  app.use((req, res, next) => {
    try {
      if (req._mbGateVerified === true) return next();
      if (!isTauriHost() || !isLocalReq(req)) return next();
      const candidates = [];
      if (typeof req.normalizedPath === 'string' && req.normalizedPath) candidates.push(req.normalizedPath);
      if (typeof req.literalPath === 'string' && req.literalPath) candidates.push(req.literalPath);
      if (typeof req.path === 'string' && req.path) candidates.push(req.path);
      const apiHits = candidates.filter((p) => isApiPath(p));
      if (apiHits.length === 0) return next();
      // r366: /api/subsession-proposals 自带比 window-gate 更严格的三域门禁（仅认原生 X-CGUI-Grant-Token 头、
      // 禁 Cookie/query 降级）且需对外返回契约错误码 PROPOSAL_ORIGIN_DENIED，此处放行由其自身门禁裁决。
      if (req.hasDotDotSegment !== true && apiHits.every((p) => {
        const np = normalizePathname(p);
        return np === '/api/subsession-proposals' || np.startsWith('/api/subsession-proposals/');
      })) {
        return next();
      }
      if (req.hasDotDotSegment !== true && apiHits.every((p) => isAuthExemptPath(p))) return next();
      if (windowCredentialOk(req)) return next();
      if (windowLoginCookieOk(req)) return next();
      return res.status(403).json({
        ok: false,
        code: WINDOW_FORBIDDEN_CODE,
        error: WINDOW_FORBIDDEN_MESSAGE,
      });
    } catch {
      return res.status(403).json({
        ok: false,
        code: WINDOW_FORBIDDEN_CODE,
        error: WINDOW_FORBIDDEN_MESSAGE,
      });
    }
  });
}
