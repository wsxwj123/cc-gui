// 电脑操控授权的「面板凭证」(r154;r250 安全修复后只给原生 Tauri 外壳)。
//
// 进程启动时生成一次,**只放内存**:不进日志、环境变量、任何 HTTP 响应。两种宿主形态:
//   - 原生 Tauri 外壳(CGUI_TAURI=1):后端把凭证经原子写入落到 ~/.claude-gui/cu-runtime/panel-token
//     (0600),外壳进程读该文件后经 Tauri 原生命令 cu_grant_token() 交给页面;**不**经 WebSocket 下发,
//     因此普通浏览器页面(包括模型自带的浏览器工具打开的页面)拿不到凭证,无法批准确认卡或改授权。
//   - 非 Tauri 宿主(开发/测试/旧验收自起后端):保留原行为,经 WebSocket 在连接建立后对该连接单发。
// 面板发授权类请求时放进请求头 X-CGUI-Grant-Token 回传。
//
// 威胁模型(与 routes/permissions.js 的 r26-H1 nonce 同口径):防**盲打**——不知道凭证的本机脚本、
// 模型照旧文档敲出的 curl、来自其他网站域名或**本机别的端口**的网页(r155 起 WS 握手的来源校验要求
// 来源站点 = 访问地址的站点,主机名与端口都比,这类网页握手即被拒,拿不到凭证)。**不防**:①主动连 WS 的
// 本机进程(不带 Origin 的客户端放行,但 Tauri 宿主下 WS 不下发凭证);②直接改 grants.json 的进程
// (由 forbidden-apps.js 的底线缓解);③本机上把请求原样转给后台的代理(其他项目的开发服务器代理、
// Jupyter 代理等):经过它的网页与后台同站,非 Tauri 宿主下仍能连 WS 拿到凭证,而同一条 WS 本就能开
// 内置终端;Tauri 宿主下面板凭证不经此路径;④后台读文件接口(/api/files/read?raw=1)同源下发的
// 内容,r156 起的现状:`X-Content-Type-Options: nosniff` 全部类型都带,`Content-Security-Policy: sandbox`
// 除 PDF 外都带,浏览器直接打开其中带脚本的 SVG 也不运行脚本(Chromium、WebKit、macOS WKWebView 实测);
// PDF 为保证预览不带 sandbox(只带 nosniff),扩展名 .pdf 而内容是 HTML/SVG 的文件在 Chromium 新版与 WKWebView 里实测
// 其中脚本不运行;带内置脚本的 PDF(试了自动打开链接、提交表单两种动作)实测没有借此向本机发出请求。
// 另有 K3(services/auth.js 的 checkNoOriginFetchSite):不带 Origin、浏览器自报 Sec-Fetch-Site 为
// same-site/cross-site 的 /api/* 请求(他站/他端口的导航、嵌入、图片加载)一律 403;
// 浏览器只对回环地址与 https(隧道域名)发该头,手输地址/书签/别的应用点开的链接报 none 按设计不拦,经局域网
// IP 的明文 HTTP、老浏览器不发该头,K3 不生效,只剩 sandbox 这道内容防线。残余:WebKit 的 PDF 插件加载请求、
// 以及点击带 download 属性的链接时浏览器补发的第二次请求,在 macOS 的 WKWebView 里实测不带 Sec-Fetch-Site
// (只能触发读不到结果的 GET,或把响应存成下载文件,不会作为页面运行);浏览器版里用户亲手对聊天附件 SVG 图选"在新标签页打开"时,脚本以
// 页面来源运行(blob: 地址,响应头管不到);Windows 真机与 Firefox 未测。
// 与 H1 nonce 不同:nonce 绑定单个待决请求、随请求生灭;凭证要在面板整个生命周期可用,按进程常驻。
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { chmodSync, closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { RUNTIME_DIR, ensureSafeDir } from './cu-common.js';

const GRANT_TOKEN = randomBytes(32).toString('hex');
const GRANT_TOKEN_DIGEST = createHash('sha256').update(GRANT_TOKEN).digest();
// r366 M5: 独立内存级提案访问令牌（与电脑操控 GRANT_TOKEN 完全隔离，仅面向非 Tauri 非受限浏览器含 LAN 下发，绝不泄露 GRANT_TOKEN）。
const PROPOSAL_TOKEN = randomBytes(32).toString('hex');
const PROPOSAL_TOKEN_DIGEST = createHash('sha256').update(PROPOSAL_TOKEN).digest();

export function getGrantToken() {
  return GRANT_TOKEN;
}

export function getProposalToken() {
  return PROPOSAL_TOKEN;
}

/** 定长比较:两边各取 SHA-256 再 timingSafeEqual,长度不同也不会提前返回。 */
export function grantTokenMatches(presented) {
  if (typeof presented !== 'string' || presented.length === 0) return false;
  const digest = createHash('sha256').update(presented).digest();
  return timingSafeEqual(digest, GRANT_TOKEN_DIGEST);
}

/** 定长比较独立提案令牌（用于非 Tauri 含 LAN 非受限浏览器，绝不能替代桌面操控 GRANT_TOKEN）。 */
export function proposalTokenMatches(presented) {
  if (typeof presented !== 'string' || presented.length === 0) return false;
  const digest = createHash('sha256').update(presented).digest();
  return timingSafeEqual(digest, PROPOSAL_TOKEN_DIGEST);
}

/** 当前后端是否由原生 Tauri 外壳启动(lib.rs spawn_backend 设置 CGUI_TAURI=1)。 */
export function isTauriHost(env = process.env) {
  return Boolean(env && env.CGUI_TAURI === '1');
}

/**
 * 把面板凭证写入 <runtimeDir>/panel-token(内容 `${token}\n`),供原生外壳经 IPC 交给页面。
 * 目录按 ensureSafeDir 校验;同目录临时文件 0600 写满、fsync、chmod 后 rename 原子替换。
 * 不在模块加载时写盘;失败抛错(错误信息不含 token 内容)。
 */
export function publishGrantTokenFile({ runtimeDir = RUNTIME_DIR, token = GRANT_TOKEN } = {}) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) {
    throw new Error('面板凭证格式无效，无法写入凭证文件。');
  }
  ensureSafeDir(runtimeDir, 0o700);
  const target = join(runtimeDir, 'panel-token');
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    const fd = openSync(tmp, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* 未创建 */ }
    throw new Error(`写面板凭证文件失败：${e && e.message ? e.message : e}`);
  }
}

/**
 * 删除 <runtimeDir>/panel-token(后端退出清理,缩短凭证文件在盘上的停留时间)。
 * 文件不存在或删除失败都不抛;只返回是否确实删掉。
 */
export function removeGrantTokenFile({ runtimeDir = RUNTIME_DIR } = {}) {
  try { unlinkSync(join(runtimeDir, 'panel-token')); return true; } catch { return false; }
}
