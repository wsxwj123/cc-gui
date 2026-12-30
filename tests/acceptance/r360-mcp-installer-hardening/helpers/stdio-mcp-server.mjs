#!/usr/bin/env node
// r360 纯黑盒本地标准 stdio MCP JSON-RPC 2.0 测试服务器（零项目源码导入）
// 支持按环境变量记录观测到的子进程环境、验证回环直连、模拟网络故障/终局错误或正常响应 MCP 握手与 tools/list。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const argv = process.argv.slice(2);
const env = process.env;

function collectObservedEnv() {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (/(proxy|registry|mirror|index|python|uv_|npm_config|pip_|zotero|r360_|path$)/i.test(k)) {
      out[k] = v;
    }
  }
  return out;
}

const DOMESTIC_MIRROR_RE = /(npmmirror\.com|taobao\.org|mirrors\.cloud\.tencent\.com|mirrors\.huaweicloud\.com|mirrors\.aliyun\.com|pypi\.tuna\.tsinghua\.edu\.cn|mirrors\.ustc\.edu\.cn|mirrors\.bfsu\.edu\.cn|mirror\.sjtu\.edu\.cn|ghproxy|registry\.npmmirror)/i;

function hasDomesticMirrorInEnv() {
  for (const [k, v] of Object.entries(env)) {
    if (!v || typeof v !== 'string') continue;
    if (/(registry|index|mirror|python)/i.test(k) && DOMESTIC_MIRROR_RE.test(v)) {
      return { key: k, value: v };
    }
  }
  return null;
}

const logFile = env.R360_OBSERVE_FILE || '';
if (logFile) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `${JSON.stringify({
      t: Date.now(),
      pid: process.pid,
      argv,
      toolKind: env.R360_TOOL_KIND || 'node',
      mirrorDetected: hasDomesticMirrorInEnv(),
      env: collectObservedEnv(),
    })}\n`);
  } catch { /* ignore */ }
}

const failMode = env.R360_FAIL_MODE || '';

if (failMode === 'echo-proxy-env') {
  const lines = [];
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    if (env[k]) {
      lines.push(`${k}=${env[k]}`);
      try {
        const u = new URL(env[k]);
        if (u.username || u.password) {
          lines.push(`decoded=${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`);
        }
      } catch { /* ignore */ }
    }
  }
  process.stderr.write(`Simulated MCP startup error with proxy env: ${lines.join(' ; ')}\n`);
  process.exit(1);
}

if (failMode === 'network-until-mirror') {
  const mirrorHit = hasDomesticMirrorInEnv();
  if (!mirrorHit) {
    const kind = env.R360_TOOL_KIND || 'npx';
    if (kind === 'uvx') {
      process.stderr.write('error: Failed to fetch: `https://pypi.org/simple/r360-demo/`\n  Caused by: request failed after 3 retries: connect ETIMEDOUT\n');
    } else {
      process.stderr.write('npm error code ETIMEDOUT\nnpm error network request to https://registry.npmjs.org/r360-demo failed, reason: connect ETIMEDOUT\n');
    }
    process.exit(1);
  }
}

if (failMode === 'always-network-fail') {
  const kind = env.R360_TOOL_KIND || 'npx';
  if (kind === 'uvx') {
    process.stderr.write('error: Failed to fetch from custom index: connect ETIMEDOUT\n');
  } else {
    process.stderr.write('npm error code ETIMEDOUT\nnpm error network request failed, reason: connect ETIMEDOUT\n');
  }
  process.exit(1);
}

if (failMode === 'terminal-401') {
  process.stderr.write('npm error code E401\nnpm error 401 Unauthorized - GET https://registry.npmjs.org/@private/pkg - invalid token\n');
  process.exit(1);
}

if (failMode === 'terminal-403') {
  process.stderr.write('npm error code E403\nnpm error 403 Forbidden - GET https://registry.npmjs.org/@private/pkg - access denied\n');
  process.exit(1);
}

if (failMode === 'terminal-404') {
  process.stderr.write("npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/nonexistent-r360-pkg - Not found\nnpm error 404  'nonexistent-r360-pkg@*' is not in this registry.\n");
  process.exit(1);
}

if (failMode === 'terminal-bad-arg') {
  process.stderr.write("error: unknown option '--invalid-r360-flag'\nUsage: mcp-server [options]\n");
  process.exit(2);
}

const loopbackUrl = env.R360_FETCH_LOOPBACK_URL || '';
if (loopbackUrl) {
  await new Promise((resolve, reject) => {
    const req = http.get(loopbackUrl, { timeout: 4000 }, (res) => {
      res.resume();
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve();
      else reject(new Error(`loopback probe HTTP ${res.statusCode}`));
    });
    req.once('timeout', () => { req.destroy(new Error('loopback probe timeout')); });
    req.once('error', reject);
  }).catch((err) => {
    process.stderr.write(`Loopback probe failed: ${err.message}\n`);
    process.exit(1);
  });
}

const serverName = env.R360_SERVER_NAME || 'r360-stdio-mcp';
const toolName = env.R360_TOOL_NAME || 'r360_ping_tool';
const toolDesc = env.R360_TOOL_DESC || 'R360 test MCP tool';

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;
  if (method === 'initialize') {
    sendJson({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: serverName, version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    sendJson({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: toolName,
            description: toolDesc,
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    });
    return;
  }
  if (method === 'ping') {
    sendJson({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  sendJson({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  for (;;) {
    // 兼容 Content-Length 帧与换行分隔 JSON-RPC 帧
    const clMatch = buf.match(/^Content-Length:\s*(\d+)\r?\n\r?\n/i);
    if (clMatch) {
      const len = Number(clMatch[1]);
      const headerLen = clMatch[0].length;
      if (Buffer.byteLength(buf.slice(headerLen), 'utf8') < len) break;
      const bodyStr = buf.slice(headerLen, headerLen + len);
      buf = buf.slice(headerLen + len);
      try { handleMessage(JSON.parse(bodyStr)); } catch { /* ignore */ }
      continue;
    }
    const nl = buf.indexOf('\n');
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try { handleMessage(JSON.parse(line)); } catch { /* ignore */ }
  }
});
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
