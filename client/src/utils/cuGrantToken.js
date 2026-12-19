// r154:电脑操控「面板凭证」。非 Tauri 宿主(开发/测试/旧验收自起后端)在 WS 握手通过后对该连接单发
// {type:'cu:grant-token', token};原生 Tauri 外壳宿主(r250 安全修复起)不经 WS 下发,由后端写入
// ~/.claude-gui/cu-runtime/panel-token,页面经原生命令 cu_grant_token() 读取(见 loadCuGrantTokenFromTauri)。
// 面板发授权类写入(正向意图)时放进请求头回传。
// 只放内存(模块级变量):不写 localStorage / sessionStorage —— 凭证落到持久存储,
// 任何能读浏览器存储的东西都能拿去盲打授权接口。服务重启后 WS 重连或外壳重新读取会覆盖。

let grantToken = '';

export function setCuGrantToken(token) {
  if (typeof token !== 'string' || !token) return; // 非字符串 / 空串忽略,不清掉已有值
  grantToken = token;
}

export function getCuGrantToken() {
  return grantToken;
}

// 仅在原生 Tauri 外壳的页面里读面板凭证(普通浏览器页面没有 __TAURI_INTERNALS__,立即返回空串)。
// 不静态 import pickDirectory:旧单测在 node 里直接 import 本模块。
export async function loadCuGrantTokenFromTauri() {
  if (!(typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window)) return '';
  try {
    const core = await import('@tauri-apps/api/core');
    const token = await core.invoke('cu_grant_token');
    if (typeof token === 'string' && /^[0-9a-fA-F]{64}$/.test(token)) {
      setCuGrantToken(token);
      return token;
    }
  } catch { /* 非 Tauri 环境或原生命令失败:静默 */ }
  return '';
}
