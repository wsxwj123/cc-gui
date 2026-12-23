#!/usr/bin/env node
// r250 T5 —— 模型侧 stdio MCP 服务 `ccgui-cu-access`(只暴露 request_access / list_granted)。
// 手写 JSON-RPC 行协议(不引第三方依赖);只通过本机 HTTP(CCGUI_CU_ACCESS_URL + CCGUI_CU_ACCESS_TOKEN)
// 与后端确认卡通道交互。令牌只放请求头,不写日志/不打印。
const URL_BASE = (() => {
  const raw = process.env.CCGUI_CU_ACCESS_URL;
  return typeof raw === 'string' && raw.trim() ? raw.trim().replace(/\/+$/, '') : '';
})();
const TOKEN = typeof process.env.CCGUI_CU_ACCESS_TOKEN === 'string' ? process.env.CCGUI_CU_ACCESS_TOKEN : '';
const REQUEST_TIMEOUT_MS = 630_000;
const QUICK_TIMEOUT_MS = 30_000;

const REQUEST_ACCESS_DESC = '向用户申请电脑操控授权：可申请应用（apps，字符串数组，填应用名按大小写不敏感精确匹配，或 bundle id（macOS）/可执行文件完整路径（Windows），精确匹配）、剪贴板（clipboard）与已登录的浏览器（browserProfile），并必须给出理由 reason（1–500 字）。整屏截图工具 get_desktop_state 只能由用户在电脑操控面板开启「允许读取主屏」后使用，模型不能通过本工具申请整屏，只能请用户到电脑操控面板开启。可用 list_granted 查看当前生效的授权与 screenScope 状态。';
const LIST_GRANTED_DESC = '返回当前会话生效的电脑操控授权（「以后都允许」与「只这个会话」的并集，不含禁止项）：apps（应用）、clipboard（剪贴板）、browserProfile（已登录的浏览器）、disableBrowserTools（是否已禁用内置浏览器工具）、screenScope（整屏读取是否已开启）与 foreground（前台操控是否开启及到期时间）。整屏截图 get_desktop_state 只能在用户于电脑操控面板开启后可用，模型不能申请；这里的 screenScope 反映当前状态。';

const TOOLS = [
  {
    name: 'request_access',
    description: REQUEST_ACCESS_DESC,
    inputSchema: {
      type: 'object',
      properties: {
        apps: { type: 'array', items: { type: 'string' }, description: '应用名（大小写不敏感精确匹配）、bundle id（macOS）或可执行文件完整路径（Windows）' },
        clipboard: { type: 'boolean', description: '申请读写剪贴板' },
        browserProfile: { type: 'boolean', description: '申请使用已登录的浏览器' },
        reason: { type: 'string', description: '向用户说明为什么需要这些权限，1–500 字' },
      },
      required: ['reason'],
    },
  },
  {
    name: 'list_granted',
    description: LIST_GRANTED_DESC,
    inputSchema: { type: 'object', properties: {} },
  },
];

const OK_NO_ITEMS = '至少要申请一个应用、剪贴板或浏览器。';
const OK_BAD_REASON = 'reason 必须是不超过 500 字的文本。';
const OK_DISABLED_REQUEST = '电脑操控已停用，本次申请无效。';
const OK_DISABLED_GRANTED = '电脑操控已停用。';
const OK_BAD_TOKEN = '访问令牌无效。';
const OK_SESSION_GONE = '会话已结束。';
const OK_UNCONFIGURED = '电脑操控授权服务未配置。';

function errResult(text) {
  return { content: [{ type: 'text', text: String(text) }], isError: true };
}

async function backendCall(method, path, body, timeoutMs) {
  if (!URL_BASE || !TOKEN) return { errorText: OK_UNCONFIGURED };
  const headers = { 'X-CGUI-CU-Access': TOKEN };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(`${URL_BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const name = e && typeof e.name === 'string' ? e.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') return { errorText: '请求电脑操控授权超时，后端未响应。' };
    return { errorText: `无法连接电脑操控后端：${e && e.message ? e.message : String(e)}` };
  }
  let text = '';
  try { text = await res.text(); } catch { text = ''; }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { ok: res.ok, status: res.status, json };
}

function mapBackendError(status, json, tool) {
  const code = json && typeof json.code === 'string' ? json.code : '';
  if (status === 401 || code === 'CU_ACCESS_TOKEN_INVALID') return OK_BAD_TOKEN;
  if (code === 'CU_ACCESS_DISABLED') return tool === 'request_access' ? OK_DISABLED_REQUEST : OK_DISABLED_GRANTED;
  if (code === 'CU_SESSION_GONE') return OK_SESSION_GONE;
  if (status === 400) return json && typeof json.error === 'string' && json.error ? json.error : OK_NO_ITEMS;
  if (json && typeof json.error === 'string' && json.error) return json.error;
  return `电脑操控后端错误（HTTP ${status}）。`;
}

async function requestAccess(args) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  let apps = [];
  if (a.apps !== undefined) {
    if (!Array.isArray(a.apps) || a.apps.length > 200 || a.apps.some((x) => typeof x !== 'string')) return errResult(OK_NO_ITEMS);
    apps = a.apps.map((s) => s.trim()).filter(Boolean);
  }
  const clipboard = a.clipboard === true;
  const browserProfile = a.browserProfile === true;
  // 多余字段(如屏幕相关)一律忽略:整屏读取只能由用户在面板开启。
  if (!apps.length && !clipboard && !browserProfile) return errResult(OK_NO_ITEMS);
  const reason = a.reason;
  const len = typeof reason === 'string' ? Array.from(reason).length : -1;
  if (typeof reason !== 'string' || !reason.trim() || len < 1 || len > 500) return errResult(OK_BAD_REASON);
  const r = await backendCall('POST', '/computer-use/access/request', { apps, clipboard, browserProfile, reason }, REQUEST_TIMEOUT_MS);
  if (r.errorText) return errResult(r.errorText);
  if (!r.ok) return errResult(mapBackendError(r.status, r.json, 'request_access'));
  const b = r.json;
  if (!b || typeof b !== 'object' || typeof b.text !== 'string') return errResult('电脑操控后端返回了无法解析的响应。');
  const out = {
    content: [{ type: 'text', text: b.text }],
    structuredContent: {
      granted: Array.isArray(b.granted) ? b.granted : [],
      denied: Array.isArray(b.denied) ? b.denied : [],
    },
  };
  if (b.isError === true) out.isError = true;
  return out;
}

async function listGranted() {
  const r = await backendCall('GET', '/computer-use/access/grants', undefined, QUICK_TIMEOUT_MS);
  if (r.errorText) return errResult(r.errorText);
  if (!r.ok) return errResult(mapBackendError(r.status, r.json, 'list_granted'));
  const b = r.json;
  if (!b || typeof b !== 'object') return errResult('电脑操控后端返回了无法解析的响应。');
  const fg = b.foreground && typeof b.foreground === 'object' ? b.foreground : {};
  const view = {
    apps: Array.isArray(b.apps) ? b.apps : [],
    allApps: b.allApps === true,
    clipboard: b.clipboard === true,
    browserProfile: b.browserProfile === true,
    disableBrowserTools: b.disableBrowserTools === true,
    screenScope: b.screenScope === true,
    foreground: { granted: fg.granted === true, expiresAt: typeof fg.expiresAt === 'string' ? fg.expiresAt : null },
  };
  return {
    content: [{ type: 'text', text: JSON.stringify(view) }],
    structuredContent: view,
  };
}

let buf = '';
let inflight = 0;
let stdinEnded = false;
function writeLine(obj) {
  try { process.stdout.write(`${JSON.stringify(obj)}\n`); } catch { /* 管道已断 */ }
}
function maybeExit() {
  if (stdinEnded && inflight === 0) process.exit(0);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // 通知不回包
  if (method === 'initialize') {
    const proto = params && typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : '2024-11-05';
    writeLine({ jsonrpc: '2.0', id, result: { protocolVersion: proto, capabilities: { tools: {} }, serverInfo: { name: 'ccgui-cu-access', version: '1.0.0' } } });
    return;
  }
  if (method === 'ping') { writeLine({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') { writeLine({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return; }
  if (method === 'tools/call') {
    inflight += 1;
    try {
      const name = params && typeof params === 'object' ? params.name : '';
      const args = params && typeof params === 'object' ? params.arguments : undefined;
      let result;
      if (name === 'request_access') result = await requestAccess(args);
      else if (name === 'list_granted') result = await listGranted(args);
      else result = errResult(`未知工具：${String(name ?? '')}`);
      writeLine({ jsonrpc: '2.0', id, result });
    } catch (e) {
      writeLine({ jsonrpc: '2.0', id, result: errResult(`电脑操控授权工具出错：${e && e.message ? e.message : String(e)}`) });
    } finally {
      inflight -= 1;
      maybeExit();
    }
    return;
  }
  writeLine({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
}

process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    void handleMessage(msg);
  }
});
process.stdin.on('end', () => { stdinEnded = true; maybeExit(); });
process.stdin.on('error', () => { stdinEnded = true; maybeExit(); });
