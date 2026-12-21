// r249b 工作区 .mcp.json 服务器逐个批准:页面里的共用部分。判定与写入都在服务端(GET /api/mcp-workspace 的 mcpjson、
// PUT /api/mcp-workspace/approval);这里放提示行文案、面板字样,以及「批准状态变了」的页面内通知(面板写入后,同一页面各窗格的提示行随即重读)。
const listeners = new Set();

/** 订阅批准状态变化,参数为发生变化的工作区 cwd。返回取消订阅函数。 */
export function onMcpjsonChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function notifyMcpjsonChanged(cwd) {
  for (const fn of listeners) { try { fn(cwd); } catch { /* 订阅方自己的错误不影响别人 */ } }
}

export const MCPJSON_STATE_LABEL = { pending: '未批准', approved: '已批准', rejected: '已拒绝' };
export const MCPJSON_VIA_LABEL = { user: '个人设置', project: '工作区共享设置', local: '工作区本地设置', 'root-local': '仓库根本地设置', legacy: '命令行配置' };
export const MCPJSON_DECISION_LABEL = { approve: '批准', reject: '拒绝', revoke: '撤销' };
/** 批准条目里的命令行:command 与 args 中的非空字符串用单个空格连接;缺失时回落显示去空白后的 url;都没有时为空串。 */
export function mcpjsonCommandLine(a) {
  const cmd = typeof a?.command === 'string' ? a.command.trim() : '';
  const args = Array.isArray(a?.args) ? a.args.filter((x) => typeof x === 'string' && x !== '') : [];
  const line = [cmd, ...args].filter(Boolean).join(' ');
  if (line) return line;
  return typeof a?.url === 'string' ? a.url.trim() : '';
}

/** 各状态下的按钮;决定来自写入目标以外的位置时不给「撤销」(撤销只删写入目标里的记录)。 */
export function mcpjsonDecisions(state, elsewhere) {
  const all = state === 'pending' ? ['approve', 'reject'] : state === 'approved' ? ['reject', 'revoke'] : state === 'rejected' ? ['approve', 'revoke'] : [];
  return elsewhere ? all.filter((d) => d !== 'revoke') : all;
}

/**
 * 提示行文案(接口第 1 节):有 N 台 pending 用第一句,有解析不了的 .mcp.json 用第二句,有超过上限或读取出错的用第三句,
 * 几种都有时接成一行;都没有为空串。
 * 未信任的工作区(mcpjson 缺失或 state 为 untrusted)不出这一行。
 */
export function mcpjsonHintText(mcpjson) {
  if (!mcpjson || typeof mcpjson !== 'object') return '';
  const servers = Array.isArray(mcpjson.servers) ? mcpjson.servers : [];
  if (servers.some((s) => s?.state === 'untrusted')) return '';
  const pending = servers.filter((s) => s?.state === 'pending').length;
  const parts = [];
  if (pending > 0) parts.push(`工作区 .mcp.json 中有 ${pending} 个 MCP 服务器未经批准，未启动。可在 MCP 面板中批准，下一条消息起生效。`);
  if (Array.isArray(mcpjson.unparsable) && mcpjson.unparsable.length > 0) parts.push('工作区 .mcp.json 无法解析，其中的 MCP 服务器未启动。');
  if (Array.isArray(mcpjson.unreadable) && mcpjson.unreadable.length > 0) parts.push('工作区 .mcp.json 无法完整读取，本会话不启动任何 MCP 服务器。');
  return parts.join(' ');
}

/** 读一个工作区的提示行文案;工作区未信任、请求失败 → 空串(不拦界面)。 */
export async function fetchMcpjsonHint(cwd) {
  if (!cwd) return '';
  try {
    const r = await fetch(`/api/mcp-workspace?cwd=${encodeURIComponent(cwd)}`);
    const d = await r.json().catch(() => null);
    if (!r.ok || !d || d.workspaceTrusted === false) return '';
    return mcpjsonHintText(d.mcpjson);
  } catch { return ''; }
}
