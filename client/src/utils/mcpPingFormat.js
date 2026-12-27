// /api/mcp/:name/ping 结果格式化纯函数（PingButton 与「添加后自动探测」共用）。
// 零 React / 零 store 依赖，node 可直接 import 做单测。

export function formatPingDetail(d) {
  const data = d && typeof d === 'object' ? d : {};
  const head = `${data.ms ?? 0}ms${data.httpStatus ? ` · HTTP ${data.httpStatus}` : ''}${data.detail ? ' · ' + data.detail : ''}`;
  if (data.status === 'ok') return head;
  const serverMessage = typeof data.serverMessage === 'string' ? data.serverMessage.trim() : '';
  const stderr = typeof data.stderr === 'string' ? data.stderr.trim() : '';
  if (!serverMessage && !stderr) {
    return `${head}\n(未捕获到子进程报错;可能是命令静默挂起或网络超时)`;
  }
  let out = head;
  if (serverMessage) out += `\n\n服务端返回：${serverMessage}`;
  if (stderr) out += `\n\n${stderr}`;
  return out;
}
