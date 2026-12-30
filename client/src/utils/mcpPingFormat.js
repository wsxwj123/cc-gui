// /api/mcp/:name/ping 结果格式化纯函数（PingButton 与「添加后自动探测」共用）。
// 零 React / 零 store 依赖，node 可直接 import 做单测。

export function formatPingDetail(d) {
  const data = d && typeof d === 'object' ? d : {};
  const errMsg = typeof data.error === 'string' ? data.error.trim() : '';
  if (!data.status && errMsg) {
    return errMsg;
  }
  const head = `${data.ms ?? 0}ms${data.httpStatus ? ` · HTTP ${data.httpStatus}` : ''}${data.detail ? ' · ' + data.detail : ''}`;
  if (data.status === 'ok') {
    if (data.viaMirror === true) {
      return `${head} · 已自动通过国内镜像完成首次依赖拉取并连通`;
    }
    return head;
  }
  if (data.status === 'needs-auth' || data.needsAuth === true) {
    return `${head}\n需要完成浏览器 OAuth 授权登录。`;
  }
  if (data.status === 'unknown') {
    return `${head}\n当前工作目录尚未信任或无法自动确认连通性，请检查配置后手动测试。`;
  }
  const serverMessage = typeof data.serverMessage === 'string' ? data.serverMessage.trim() : '';
  const stderr = typeof data.stderr === 'string' ? data.stderr.trim() : '';
  const proxyLine = typeof data.proxyUsed === 'string' && data.proxyUsed.trim()
    ? `\n代理：${data.proxyUsed.trim()}`
    : '';
  if (!serverMessage && !stderr) {
    if (errMsg) return `${head}${proxyLine}\n\n${errMsg}`;
    return `${head}${proxyLine}\n(未捕获到子进程报错;可能是命令静默挂起或网络超时)`;
  }
  let out = `${head}${proxyLine}`;
  if (serverMessage) out += `\n\n服务端返回：${serverMessage}`;
  if (stderr) out += `\n\n${stderr}`;
  return out;
}
