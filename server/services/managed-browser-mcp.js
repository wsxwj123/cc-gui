#!/usr/bin/env node
// r331b (选项 A): 独立受控工作浏览器 stdio MCP 服务（封闭 9 工具、回环直连绕代理、X-CGUI-MB-Token、绝不记录 mb_type 输入）。
import fs from 'node:fs';
import http from 'node:http';
import readline from 'node:readline';

const PORT = Number(process.env.CCGUI_MB_PORT || '6677');
const TEXT_ONLY = process.argv.includes('--text-only');

function loadTokenFromEphemeralFile() {
  const filePath = process.env.CCGUI_MB_TOKEN_FILE;
  if (!filePath || typeof filePath !== 'string') return '';
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    return raw;
  } catch {
    return '';
  }
}

let MB_TOKEN = loadTokenFromEphemeralFile() || String(process.env.CCGUI_MB_TOKEN || '');

export const MB_MCP_TOOL_NAMES = Object.freeze([
  'mb_status',
  'mb_tabs',
  'mb_open_tab',
  'mb_navigate',
  'mb_snapshot',
  'mb_click',
  'mb_type',
  'mb_scroll',
  'mb_screenshot',
]);

const TOOL_SPECS = [
  {
    name: 'mb_status',
    description: '获取专属隔离工作浏览器的运行状态与标签页数量（不含调试端口）。',
    inputSchema: { type: 'object', properties: { profileId: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'mb_tabs',
    description: '列出专属隔离工作浏览器当前所有标签页（清洗后标题与 URL）。',
    inputSchema: { type: 'object', properties: { profileId: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'mb_open_tab',
    description: '在专属隔离工作浏览器中新建标签页并打开目标 http/https 页面。',
    inputSchema: {
      type: 'object',
      properties: { profileId: { type: 'string' }, url: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'mb_navigate',
    description: '在专属隔离工作浏览器指定标签页导航到 http/https URL。',
    inputSchema: {
      type: 'object',
      properties: { profileId: { type: 'string' }, tabId: { type: 'string' }, url: { type: 'string' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'mb_snapshot',
    description: '获取当前页面清洗后的只读文本与可交互元素摘要（敏感控件已脱敏）。',
    inputSchema: {
      type: 'object',
      properties: { profileId: { type: 'string' }, tabId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'mb_click',
    description: '按 CSS 选择器点击专属隔离工作浏览器页面中的元素。',
    inputSchema: {
      type: 'object',
      properties: { profileId: { type: 'string' }, tabId: { type: 'string' }, selector: { type: 'string' } },
      required: ['selector'],
      additionalProperties: false,
    },
  },
  {
    name: 'mb_type',
    description: '向专属隔离工作浏览器指定输入框键入文本（输入内容绝不记录日志）。',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string' },
        tabId: { type: 'string' },
        selector: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['selector', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'mb_scroll',
    description: '滚动专属隔离工作浏览器当前页面。',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string' },
        tabId: { type: 'string' },
        deltaX: { type: 'number' },
        deltaY: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mb_screenshot',
    description: '获取专属隔离工作浏览器当前页面节流缩略图（JPEG）。',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string' },
        tabId: { type: 'string' },
        maxWidth: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
];

function callInternalTool(toolName, args) {
  return new Promise((resolve, reject) => {
    if (!MB_MCP_TOOL_NAMES.includes(toolName)) {
      reject(new Error(`未知工具: ${toolName}`));
      return;
    }
    const payload = Buffer.from(JSON.stringify(args && typeof args === 'object' ? args : {}), 'utf8');
    // 回环直连：强制 hostname 127.0.0.1 + agent: false 绕过任何 HTTP_PROXY/HTTPS_PROXY
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: `/internal/managed-browser-mcp/${encodeURIComponent(toolName)}`,
      method: 'POST',
      agent: false,
      timeout: 20_000,
      headers: {
        Host: `127.0.0.1:${PORT}`,
        'Content-Type': 'application/json',
        'Content-Length': String(payload.length),
        'X-CGUI-MB-Token': MB_TOKEN,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        if (res.statusCode >= 200 && res.statusCode < 300 && json?.ok) {
          resolve(json);
        } else {
          reject(new Error(json?.error || `HTTP ${res.statusCode}`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('内部通道调用超时')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function sendJsonRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(msg) {
  const { id, method, params } = msg || {};
  if (method === 'ccgui/handshake' && typeof params?.token === 'string') {
    MB_TOKEN = params.token;
    if (id !== undefined) sendJsonRpc({ jsonrpc: '2.0', id, result: { ok: true } });
    return;
  }
  if (method === 'initialize') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'ccgui-managed-browser', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized') return;
  if (method === 'tools/list') {
    sendJsonRpc({ jsonrpc: '2.0', id, result: { tools: TOOL_SPECS } });
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      const data = await callInternalTool(name, args);
      if (name === 'mb_screenshot' && data.imageBase64) {
        if (TEXT_ONLY) {
          sendJsonRpc({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `截图成功（当前模型为纯文本模式，已省略图片块；tabId=${data.tabId || ''}）` }],
            },
          });
          return;
        }
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              { type: 'image', data: data.imageBase64, mimeType: 'image/jpeg' },
              { type: 'text', text: JSON.stringify({ tabId: data.tabId, throttled: Boolean(data.throttled) }) },
            ],
          },
        });
        return;
      }
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data) }] },
      });
    } catch (err) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: String(err?.message || err) }],
        },
      });
    }
    return;
  }
  if (id !== undefined) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

const isDirectMain = process.argv[1] && process.argv[1].endsWith('managed-browser-mcp.js');
if (isDirectMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const s = line.trim();
    if (!s) return;
    let parsed;
    try { parsed = JSON.parse(s); } catch { return; }
    void handleRequest(parsed);
  });
}
