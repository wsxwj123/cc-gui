// r347-visual-canvas-annotations 纯黑盒验收核心脚手架（零内部模块导入，不 mock 内部层）
// 隔离纪律：
//   1. 严格独占槽位 2 端口段 6741–6769，硬拒受保护端口 {6677, 6689, 6710, 8788, 8789, 8798, 8799}
//   2. mkdtempSync 隔离临时 HOME / USERPROFILE / TMPDIR，绝不读写宿主机真实 ~/.claude 或 ~/.claude-gui
//   3. 受控假 CLI 严格遵循 2.1.358 协议（initialize / set_permission_mode 完整回执 + 完整保留多模态消息 .jsonl 落盘）
//   4. 工作区信任文件 ~/.claude-gui/workspace-trust.json 写入 ccGui 数组，种子会话追加 custom-title
//   5. 所有子进程记录 PID 并仅按自身 PID 树精准清理
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const FAKE_CF_SCRIPT = path.join(SUITE_DIR, 'fake-cloudflared.mjs');
const CU_PRELOAD = path.join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export const PORT_MIN = 6741;
export const PORT_MAX = 6769;

export const HOST_HOME = process.env.R347_HOST_HOME || os.homedir();
export const WIN_SDK_FAKE_CLI_SKIP = process.platform === 'win32'
  ? 'Windows SDK spawn 仅接受原生 .exe，禁止以 .cmd 假 CLI 写入 claude-bin.json'
  : false;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
export const encodeProjectDir = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, '-');

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

export function assertSafePort(port, label = 'port', { requireRange = true } = {}) {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 端口应为合法正整数，实际 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁触碰受保护端口 ${n}`);
  if (requireRange) {
    assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 端口必须在槽位 2 区间 ${PORT_MIN}–${PORT_MAX} 内，实际 ${n}`);
  }
  return n;
}

export async function findFreePort(host = '127.0.0.1') {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const offset = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(offset + i) % candidates.length];
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, host, () => s.close(() => resolve(true)));
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`槽位 2 端口段 ${PORT_MIN}–${PORT_MAX} 内无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 60) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await Promise.resolve().then(() => fn()).catch(() => null);
    if (val) return val;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R347_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* ignore */ }
  }
}

function removePid(pid) {
  activeChildPids.delete(pid);
}

function shellSingleQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function writeExecShim(destPath, scriptPath, shimEnv = {}) {
  const lines = ['#!/bin/sh'];
  for (const [k, v] of Object.entries(shimEnv || {})) {
    if (v === undefined || v === null || v === '') continue;
    lines.push(`export ${k}=${shellSingleQuote(v)}`);
  }
  lines.push(`exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(scriptPath)} "$@"`);
  fs.writeFileSync(destPath, `${lines.join('\n')}\n`, { mode: 0o755 });
  fs.chmodSync(destPath, 0o755);
  return destPath;
}

function maybeCreateSandboxProfile(runDir, { useSandbox = false } = {}) {
  if (process.platform !== 'darwin') return null;
  // 默认不套用 sandbox-exec，避免 macOS XNU 内核禁止嵌套 Seatbelt 沙箱导致真实 Chrome（严禁 --no-sandbox）子进程崩溃；
  // 仍保持槽位 2 端口段 6741–6769 隔离、受保护端口硬拒、独立 mktemp HOME、NO_PROXY 与宿主敏感环境变量剥离。
  if (!useSandbox) return null;
  try {
    execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const lines = ['(version 1)', '(allow default)'];
  for (const p of PROTECTED_PORTS) {
    lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
  }
  const file = path.join(runDir, 'deny-protected-ports.sb');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* ignore */ }
}

export function assertNoStoreJson(res, label = 'response') {
  const ct = String(res.headers?.['content-type'] || '').toLowerCase();
  const cc = String(res.headers?.['cache-control'] || '').toLowerCase();
  assert.ok(ct.includes('application/json'), `${label}: Content-Type 应含 application/json，实际 "${ct}"`);
  assert.ok(cc.includes('no-store'), `${label}: Cache-Control 应含 no-store，实际 "${cc}"`);
}

export function assertErrorJson(res, status, code, label = 'error') {
  assert.equal(res.status, status, `${label}: 期望 HTTP ${status}，实际 ${res.status} (${String(res.text || '').slice(0, 260)})`);
  assertNoStoreJson(res, label);
  assert.equal(res.json?.ok, false, `${label}: ok 必须为 false`);
  if (code) {
    assert.equal(res.json?.code, code, `${label}: 期望 code=${code}，实际 ${res.json?.code} (${res.json?.error || ''})`);
  }
  assert.equal(typeof res.json?.error, 'string', `${label}: error 应为非空字符串`);
  assert.ok(res.json.error.length > 0, `${label}: error 不能为空`);
}

/** 校验本地 HTML 预览静态端口统一安全头（§2.4）。 */
export function assertLocalPreviewSecurityHeaders(headers, label = 'local-preview') {
  const cc = String(headers?.['cache-control'] || '').toLowerCase();
  const xcto = String(headers?.['x-content-type-options'] || '').toLowerCase();
  const ref = String(headers?.['referrer-policy'] || '').toLowerCase();
  const dns = String(headers?.['x-dns-prefetch-control'] || '').toLowerCase();
  const csp = String(headers?.['content-security-policy'] || '');
  assert.ok(cc.includes('no-store'), `${label}: Cache-Control 须含 no-store，实际 "${cc}"`);
  assert.equal(xcto, 'nosniff', `${label}: X-Content-Type-Options 须为 nosniff，实际 "${xcto}"`);
  assert.equal(ref, 'no-referrer', `${label}: Referrer-Policy 须为 no-referrer，实际 "${ref}"`);
  assert.equal(dns, 'off', `${label}: X-DNS-Prefetch-Control 须为 off，实际 "${dns}"`);
  assert.ok(csp.length > 0, `${label}: 必须下发 Content-Security-Policy`);
  assert.match(csp, /form-action\s+[^;]*'self'/i, `${label}: CSP 须含 form-action 'self'，实际 "${csp}"`);
  assert.match(csp, /object-src\s+[^;]*'none'/i, `${label}: CSP 须含 object-src 'none'，实际 "${csp}"`);
  assert.ok(!/https?:\/\/\*/i.test(csp), `${label}: CSP 不得放行通配外网源，实际 "${csp}"`);
}

/** 受控假 Claude CLI（2.1.358 协议，完整回执 initialize / set_permission_mode，原样持久化用户多模态 content 与助手回复）。 */
function generateFakeCliSource() {
  return `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const CTL = process.env.R347_CTL_DIR;
const LOG_FILE = path.join(CTL, 'cli.jsonl');
const CFG_FILE = path.join(CTL, 'config.json');
const argv = process.argv.slice(2);

const readJson = (f, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
};
const appendLog = (obj) => {
  try {
    fs.mkdirSync(CTL, { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify({ t: Date.now(), pid: process.pid, ...obj }) + '\\n');
  } catch {}
};
const argOf = (flag) => {
  const i = argv.indexOf(flag);
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1];
  const pref = argv.find((a) => a.startsWith(flag + '='));
  return pref ? pref.slice(flag.length + 1) : undefined;
};
const cfg = () => readJson(CFG_FILE, {});
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (argv[0] === 'workspace-trust') {
  let cwd = process.cwd();
  try { cwd = fs.realpathSync(cwd); } catch {}
  out({ trusted: true, directory: cwd, sandbox_limits_files: false, may_renew_sign_in: true, logout_may_start: true });
  process.exit(0);
}
if (argv.includes('--version') || argv.includes('-v')) {
  console.log(cfg().version || '2.1.358 (Claude Code)');
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: claude [options]');
  process.exit(0);
}
if (['mcp', 'plugin', 'config', 'doctor', 'update', 'auth', 'setup-token'].includes(argv[0]) && !argv.includes('--input-format')) {
  process.exit(0);
}

const interactive = argv.includes('--input-format');
let sid = argOf('--session-id') || argOf('--resume') || crypto.randomUUID();
let curMode = argOf('--permission-mode') || 'default';
const MODEL = argOf('--model') || 'claude-sonnet-4-6';
const homeDir = process.env.HOME || process.env.USERPROFILE || '.';
const usage = { input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

appendLog({ kind: 'session_start', sid, cwd: process.cwd(), interactive, mode: curMode, model: MODEL });

if (!interactive) {
  if (argOf('-p') !== undefined) {
    out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL, tools: [], mcp_servers: [], permissionMode: curMode, uuid: crypto.randomUUID() });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, uuid: crypto.randomUUID(), result: 'R347_PRINT_OK', duration_ms: 5, num_turns: 1, total_cost_usd: 0, usage });
  }
  process.exit(0);
}

function transcriptPath() {
  const proj = path.join(homeDir, '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(proj, { recursive: true });
  return path.join(proj, sid + '.jsonl');
}

function appendTranscriptTurn(rawContent, replyText, incomingUuid) {
  try {
    const f = transcriptPath();
    const uUuid = incomingUuid || crypto.randomUUID();
    const aUuid = crypto.randomUUID();
    const base = { isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', cwd: process.cwd(), sessionId: sid, version: '2.1.358', gitBranch: '', timestamp: new Date().toISOString() };
    if (!fs.existsSync(f)) {
      fs.appendFileSync(f, JSON.stringify({ type: 'summary', summary: 'R347 Session', leafUuid: aUuid }) + '\\n');
    }
    fs.appendFileSync(f, JSON.stringify({ ...base, type: 'user', uuid: uUuid, parentUuid: null, message: { role: 'user', content: rawContent } }) + '\\n');
    fs.appendFileSync(f, JSON.stringify({
      ...base,
      type: 'assistant',
      uuid: aUuid,
      parentUuid: uUuid,
      message: {
        id: 'msg_r347_' + crypto.randomBytes(4).toString('hex'),
        type: 'message',
        role: 'assistant',
        model: MODEL,
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: replyText }],
        usage,
      },
    }) + '\\n');
  } catch {}
}

function handleUserTurn(msgObj) {
  const rawContent = msgObj.message && msgObj.message.content;
  const text = typeof rawContent === 'string'
    ? rawContent
    : (Array.isArray(rawContent) ? rawContent.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('') : '');
  const imageCount = Array.isArray(rawContent) ? rawContent.filter((b) => b && b.type === 'image').length : 0;

  appendLog({ kind: 'user_msg', sid, textLen: String(text).length, imageCount, textPreview: String(text).slice(0, 400) });

  out({
    type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: MODEL,
    tools: ['Read', 'Write', 'Edit', 'Bash'], mcp_servers: [], permissionMode: curMode,
    capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'], uuid: crypto.randomUUID(),
  });

  const replyText = cfg().replyPrefix
    ? String(cfg().replyPrefix) + ' ' + String(text).slice(0, 80)
    : ('R347_ACK(images=' + imageCount + '): ' + String(text).slice(0, 80));

  appendTranscriptTurn(rawContent, replyText, msgObj.uuid);

  out({
    type: 'assistant',
    session_id: sid,
    uuid: crypto.randomUUID(),
    parent_tool_use_id: null,
    message: {
      id: 'msg_r347_' + crypto.randomBytes(4).toString('hex'),
      type: 'message', role: 'assistant', model: MODEL,
      content: [{ type: 'text', text: replyText }],
      stop_reason: 'end_turn', usage,
    },
  });

  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sid,
    uuid: crypto.randomUUID(),
    result: replyText,
    duration_ms: 10,
    num_turns: 1,
    total_cost_usd: 0,
    usage,
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.type === 'control_request') {
    const req = msg.request || {};
    if (req.subtype === 'initialize') {
      appendLog({ kind: 'initialize', sid });
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            commands: [],
            output_style: 'default',
            available_output_styles: ['default'],
            claude_code_version: String(cfg().version || '2.1.358').split(' ')[0],
            current_permission_mode: curMode,
            settings_applied: true,
            mcp_servers_applied: true,
          },
        },
      });
      return;
    }
    if (req.subtype === 'set_permission_mode') {
      curMode = req.mode || curMode;
      appendLog({ kind: 'set_permission_mode', sid, mode: curMode });
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: { mode: curMode, permission_mode: curMode },
        },
      });
      return;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }

  if (msg.type === 'user') {
    handleUserTurn(msg);
  }
});
rl.on('close', () => process.exit(0));
`;
}

/** 通过 node:http 发原始 HTTP 请求（完整保留自定义 Host / Origin / Cookie / Content-Encoding / 原始路径）。 */
export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 20_000,
  requireRange = true,
} = {}) {
  assertSafePort(port, 'httpRaw 目标端口', { requireRange });
  const payload = body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));

  return new Promise((resolve, reject) => {
    let settled = false;
    const reqHeaders = { Connection: 'close', ...headers };
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payload.length);
    }
    const req = http.request({
      host: target,
      port,
      agent: false,
      method,
      path: reqPath,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json, body: json });
      });
      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error(`httpRaw 超时 (${timeoutMs}ms): ${method} ${reqPath}`);
      req.destroy(err);
      reject(err);
    }, timeoutMs);
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** 原始 TCP HTTP 请求（不经 URL 规范化，用于精准测试 %2e/%2f/%5c/%00/反斜杠/伪造 Host）。 */
export function rawTcpHttp(port, {
  method = 'GET',
  rawTarget = '/',
  hostHeader = null,
  headers = {},
  timeoutMs = 8_000,
  requireRange = false,
} = {}) {
  assertSafePort(port, 'rawTcpHttp 端口', { requireRange });
  return new Promise((resolve, reject) => {
    const lines = [
      `${method} ${rawTarget} HTTP/1.1`,
      `Host: ${hostHeader ?? `127.0.0.1:${port}`}`,
      'Connection: close',
    ];
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined && v !== null) lines.push(`${k}: ${v}`);
    }
    const rawReq = `${lines.join('\r\n')}\r\n\r\n`;
    let settled = false;
    const chunks = [];
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(rawReq);
    });
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      const raw = buf.toString('latin1');
      const sep = raw.indexOf('\r\n\r\n');
      const head = sep >= 0 ? raw.slice(0, sep) : raw;
      const bodyBuf = sep >= 0 ? buf.subarray(sep + 4) : Buffer.alloc(0);
      const headLines = head.split('\r\n');
      const m = (headLines[0] || '').match(/^HTTP\/\d\.\d\s+(\d{3})/);
      const status = m ? Number(m[1]) : 0;
      const outHeaders = {};
      for (const hl of headLines.slice(1)) {
        const idx = hl.indexOf(':');
        if (idx > 0) {
          outHeaders[hl.slice(0, idx).trim().toLowerCase()] = hl.slice(idx + 1).trim();
        }
      }
      const text = bodyBuf.toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch { /* ignore */ }
      resolve({ status, headers: outHeaders, buf: bodyBuf, text, json });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      reject(new Error(`rawTcpHttp 超时 (${timeoutMs}ms): ${method} ${rawTarget}`));
    }, timeoutMs);
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', finish);
    sock.on('close', finish);
    sock.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** 解析 24 字节 CGBF 实时画面二进制帧头。 */
export function parseCgbfFrame(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  assert.ok(buf.length > 26, `CGBF 帧长度过短: ${buf.length}`);
  const magic = buf.subarray(0, 4).toString('ascii');
  assert.equal(magic, 'CGBF', `CGBF 魔数错误: ${JSON.stringify(magic)}`);
  return {
    magic,
    seq: buf.readUInt32LE(4),
    deviceWidth: buf.readUInt16LE(8),
    deviceHeight: buf.readUInt16LE(10),
    scrollOffsetX: buf.readFloatLE(12),
    scrollOffsetY: buf.readFloatLE(16),
    pageScaleFactor: buf.readFloatLE(20),
    jpeg: buf.subarray(24),
    byteLength: buf.length,
  };
}

/** 连接实时互动画布 WebSocket（/ws/managed-browser）。 */
export function connectCanvasWs(port, {
  wsPath = '/ws/managed-browser',
  origin = undefined,
  headers = {},
  timeoutMs = 10_000,
} = {}) {
  assertSafePort(port, 'connectCanvasWs 端口', { requireRange: true });
  return new Promise((resolve, reject) => {
    const wsHeaders = { ...headers };
    if (origin !== undefined && origin !== null) wsHeaders.Origin = origin;
    const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, {
      headers: wsHeaders,
      perMessageDeflate: false,
    });
    const jsonMessages = [];
    const binaryFrames = [];
    const jsonWaiters = [];
    const frameWaiters = [];
    let closedInfo = null;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch { /* ignore */ }
      reject(new Error(`connectCanvasWs 打开超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    const resolveWaiters = (waiters, item) => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (!w.pred || w.pred(item)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(item);
        }
      }
    };

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        binaryFrames.push(buf);
        resolveWaiters(frameWaiters, buf);
      } else {
        let msg = null;
        try { msg = JSON.parse(String(data)); } catch { msg = { _raw: String(data) }; }
        jsonMessages.push(msg);
        resolveWaiters(jsonWaiters, msg);
      }
    });
    ws.on('close', (code, reasonBuf) => {
      closedInfo = { code, reason: String(reasonBuf || '') };
      for (const w of jsonWaiters.splice(0)) { clearTimeout(w.timer); w.reject(new Error(`WS closed ${code}`)); }
      for (const w of frameWaiters.splice(0)) { clearTimeout(w.timer); w.reject(new Error(`WS closed ${code}`)); }
    });
    ws.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    ws.on('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let jsonCursor = 0;
      let frameCursor = 0;
      resolve({
        ws,
        jsonMessages,
        binaryFrames,
        get closed() { return closedInfo; },
        sendJson(obj) { ws.send(JSON.stringify(obj)); },
        nextJson(pred = null, waitMs = 10_000) {
          while (jsonCursor < jsonMessages.length) {
            const item = jsonMessages[jsonCursor++];
            if (!pred || pred(item)) return Promise.resolve(item);
          }
          if (closedInfo) return Promise.reject(new Error(`WS closed ${closedInfo.code}`));
          return new Promise((resMsg, rejMsg) => {
            const w = {
              pred: (item) => {
                jsonCursor = jsonMessages.length;
                return !pred || pred(item);
              },
              resolve: resMsg,
              reject: rejMsg,
              timer: setTimeout(() => {
                const idx = jsonWaiters.indexOf(w);
                if (idx >= 0) jsonWaiters.splice(idx, 1);
                rejMsg(new Error(`等待 WS JSON 消息超时 (${waitMs}ms)，末尾消息: ${JSON.stringify(jsonMessages.slice(-4))}`));
              }, waitMs),
            };
            jsonWaiters.push(w);
          });
        },
        nextFrame(pred = null, waitMs = 12_000) {
          while (frameCursor < binaryFrames.length) {
            const item = binaryFrames[frameCursor++];
            if (!pred || pred(item)) return Promise.resolve(item);
          }
          if (closedInfo) return Promise.reject(new Error(`WS closed ${closedInfo.code}`));
          return new Promise((resF, rejF) => {
            const w = {
              pred: (item) => {
                frameCursor = binaryFrames.length;
                return !pred || pred(item);
              },
              resolve: resF,
              reject: rejF,
              timer: setTimeout(() => {
                const idx = frameWaiters.indexOf(w);
                if (idx >= 0) frameWaiters.splice(idx, 1);
                rejF(new Error(`等待 WS 画面帧超时 (${waitMs}ms)`));
              }, waitMs),
            };
            frameWaiters.push(w);
          });
        },
        close() { try { ws.close(); } catch { /* ignore */ } },
        terminate() { try { ws.terminate(); } catch { /* ignore */ } },
      });
    });
  });
}

/** 构造模拟 Cloudflare 边缘隧道请求头。 */
export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.47',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r347-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': ua,
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  return { ...h, ...extra };
}

export function parseAuthSetCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return { raw: '', pair: null };
  const first = (line.split(';')[0] || '').trim();
  return { raw: line, pair: first || null };
}

export async function tunnelLogin(port, hostname, password, opts = {}) {
  const res = await httpRaw(port, {
    method: 'POST',
    path: '/api/login',
    body: { password },
    headers: { 'Content-Type': 'application/json', ...tunnelHeaders(hostname, opts) },
  });
  return { ...res, cookie: parseAuthSetCookie(res.headers) };
}

export async function setStrongTunnelPassword(inst, password = 'R347!TunnelPass#2026') {
  const r = await inst.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
  assert.equal(r.status, 200, `设置隧道强口令应返 200，实际 ${r.status}: ${r.text}`);
  assert.equal(r.body?.ok, true);
  return password;
}

/** 本地透明边缘转发器（用于 Playwright 模拟经公网托管隧道访问，端口严格 6741–6769）。 */
export async function startTunnelEdgeProxy(srvPort, getMeta) {
  assertSafePort(srvPort, 'edgeProxy 目标端口', { requireRange: true });
  const port = await findFreePort('127.0.0.1');
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const meta = typeof getMeta === 'function' ? getMeta() : getMeta;
    const hostname = meta.hostname;
    const fwdHeaders = { ...req.headers };
    fwdHeaders.host = hostname;
    fwdHeaders['cf-ray'] = `r347-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
    fwdHeaders['cf-connecting-ip'] = meta.cfIp || '203.0.113.88';
    fwdHeaders['cf-visitor'] = JSON.stringify({ scheme: meta.scheme || 'https' });
    if (fwdHeaders.origin) fwdHeaders.origin = `https://${hostname}`;
    if (fwdHeaders.referer) fwdHeaders.referer = fwdHeaders.referer.replace(/^https?:\/\/[^/]+/, `https://${hostname}`);
    delete fwdHeaders['accept-encoding'];

    const up = http.request({
      host: '127.0.0.1',
      port: srvPort,
      method: req.method,
      path: req.url,
      headers: fwdHeaders,
    }, (upRes) => {
      const outHeaders = { ...upRes.headers };
      if (outHeaders['set-cookie']) {
        const list = Array.isArray(outHeaders['set-cookie']) ? outHeaders['set-cookie'] : [outHeaders['set-cookie']];
        outHeaders['set-cookie'] = list.map((c) => c.replace(/;\s*Secure\b/gi, ''));
      }
      res.writeHead(upRes.statusCode || 502, outHeaders);
      upRes.pipe(res);
    });
    up.on('error', () => {
      try { res.writeHead(502); res.end('edge proxy error'); } catch { /* ignore */ }
    });
    req.pipe(up);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    const meta = typeof getMeta === 'function' ? getMeta() : getMeta;
    const hostname = meta.hostname;
    const upstream = net.connect(srvPort, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const hdrs = { ...req.headers };
      hdrs.host = hostname;
      hdrs['cf-ray'] = `r347-edge-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
      hdrs['cf-connecting-ip'] = meta.cfIp || '203.0.113.88';
      hdrs['cf-visitor'] = JSON.stringify({ scheme: meta.scheme || 'https' });
      hdrs.origin = `https://${hostname}`;
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) lines.push(`${k}: ${v}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(clientSocket);
    sockets.add(upstream);
    const drop = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
      try { upstream.destroy(); } catch { /* ignore */ }
      try { clientSocket.destroy(); } catch { /* ignore */ }
    };
    upstream.on('error', drop);
    clientSocket.on('error', drop);
    upstream.on('close', drop);
    clientSocket.on('close', drop);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    port,
    baseURL: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      releasePort(port);
    },
  };
}

/** 启动完全隔离的真实 server/index.js 子进程（端口严格 6741–6769）。 */
export async function createIsolatedServer(tag, {
  existingRunDir = null,
  cliConfig = {},
  extraEnv = {},
  enableFileWatcher = false,
  enableFakeCloudflared = true,
  workspaceName = 'r347-project',
  useSandbox = false,
} = {}) {
  const ownsDir = !existingRunDir;
  const rootEnv = process.env.R347_RUN_ROOT;
  const baseTmp = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  const runDir = existingRunDir || fs.realpathSync(fs.mkdtempSync(path.join(baseTmp, `cgui-r347-${tag}-`)));
  const home = path.join(runDir, 'h');
  const tmpDir = path.join(runDir, 't');
  const ctl = path.join(runDir, 'c');
  const binDir = path.join(runDir, 'b');
  const ws = path.join(home, 'ws', workspaceName);
  const outsideDir = path.join(runDir, 'outside');
  const guiDir = path.join(home, '.claude-gui');
  const prefsPath = path.join(guiDir, 'prefs.json');
  const settingsPath = path.join(home, '.claude', 'settings.json');

  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(guiDir, 'cu-runtime'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(ctl, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const realIsoHome = fs.realpathSync(home);
  const realHostHome = HOST_HOME && fs.existsSync(HOST_HOME) ? fs.realpathSync(HOST_HOME) : HOST_HOME;
  assert.notEqual(realIsoHome, realHostHome, '隔离测试 HOME 严禁等于宿主机真实 HOME');

  if (ownsDir) {
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
      hasCompletedOnboarding: true,
      mcpServers: {},
      projects: { [ws]: { hasTrustDialogAccepted: true } },
    }, null, 2));
    // 工作区信任文件写 ccGui 数组（跨套件硬约定）
    fs.writeFileSync(
      path.join(guiDir, 'workspace-trust.json'),
      JSON.stringify({ ccGui: [ws] }, null, 2) + '\n',
    );
    fs.writeFileSync(settingsPath, JSON.stringify({ model: 'claude-sonnet-4-6', env: {} }, null, 2));
    let ver = '0.0.0';
    try { ver = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || ver; } catch {}
    fs.writeFileSync(prefsPath, `${JSON.stringify({ releaseNotesSeen: ver })}\n`, 'utf8');
    fs.writeFileSync(path.join(guiDir, 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
    fs.writeFileSync(path.join(guiDir, 'network.json'), `${JSON.stringify({ host: '127.0.0.1' })}\n`, { mode: 0o600 });

    // 注册默认项目工作区元数据
    const projDir = path.join(home, '.claude', 'projects', encodeProjectDir(ws));
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), JSON.stringify({ cwd: ws, addedAt: Date.now() }) + '\n');

    if (process.platform !== 'win32') {
      const fakeCliMjs = path.join(binDir, 'fake-claude.mjs');
      fs.writeFileSync(fakeCliMjs, generateFakeCliSource(), 'utf8');
      const cliShim = writeExecShim(path.join(binDir, 'claude'), fakeCliMjs, { R347_CTL_DIR: ctl });
      fs.writeFileSync(path.join(guiDir, 'claude-bin.json'), JSON.stringify({ path: cliShim }, null, 2));
      fs.writeFileSync(path.join(ctl, 'config.json'), JSON.stringify({
        version: '2.1.358 (Claude Code)',
        ...cliConfig,
      }, null, 2));
    }
  }

  const cfStatePath = path.join(runDir, 'fake-cf-state.json');
  const cfPidsPath = path.join(runDir, 'fake-cf-pids.log');
  if (!fs.existsSync(cfStatePath)) fs.writeFileSync(cfStatePath, JSON.stringify({ slug: `r347-${tag}` }));
  if (!fs.existsSync(cfPidsPath)) fs.writeFileSync(cfPidsPath, '');
  if (enableFakeCloudflared && process.platform !== 'win32') {
    writeExecShim(path.join(binDir, 'cloudflared'), FAKE_CF_SCRIPT, {
      R347_FAKE_CF_STATE: cfStatePath,
      R347_FAKE_CF_PIDS: cfPidsPath,
      ...(process.env.R347_PIDFILE ? { R347_PIDFILE: process.env.R347_PIDFILE } : {}),
    });
  }

  const port = await findFreePort();
  const oaProxyPort = await findFreePort();
  const anProxyPort = await findFreePort();
  const gmProxyPort = await findFreePort();

  const env = { ...process.env };
  const inheritedPath = env.PATH || '/usr/bin:/bin';
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|node_extra_ca_certs|cgui_|ccgui_|cua_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token)/i.test(k)) {
      delete env[k];
    }
  }
  Object.assign(env, {
    PATH: `${binDir}:${inheritedPath}`,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CU_TEST_HOME: home,
    CLAUDE_CONFIG_DIR: '',
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    OPENAI_PROXY_PORT: String(oaProxyPort),
    ANTHROPIC_PROXY_PORT: String(anProxyPort),
    CGUI_GEMINI_PROXY_PORT: String(gmProxyPort),
    CGUI_NO_OPEN: '1',
    CGUI_OPEN_BROWSER: '0',
    CGUI_DISABLE_FILE_WATCHER: enableFileWatcher ? '0' : '1',
    DISABLE_AUTOUPDATER: '1',
    ANTHROPIC_API_KEY: 'sk-r347-dummy-key',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    R347_CTL_DIR: ctl,
    ...extraEnv,
  });

  const nodeArgs = fs.existsSync(CU_PRELOAD)
    ? ['--import', pathToFileURL(CU_PRELOAD).href, SERVER_ENTRY]
    : [SERVER_ENTRY];
  const sbProfile = maybeCreateSandboxProfile(runDir, { useSandbox });
  const cmd = sbProfile ? '/usr/bin/sandbox-exec' : process.execPath;
  const args = sbProfile ? ['-f', sbProfile, process.execPath, ...nodeArgs] : nodeArgs;

  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');
  const child = spawn(cmd, args, {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
  });
  recordPid(`server-${port}`, child.pid);

  const baseURL = `http://127.0.0.1:${port}`;
  const ready = await waitFor(async () => {
    if (child.exitCode !== null) return null;
    try {
      const r = await httpRaw(port, { method: 'GET', path: '/api/health', timeoutMs: 1200 });
      return r.status === 200 ? true : null;
    } catch { return null; }
  }, 25_000, 120);

  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-2000); } catch {}
    try { child.kill('SIGKILL'); } catch {}
    removePid(child.pid);
    try { fs.closeSync(logFd); } catch {}
    releasePort(port);
    releasePort(oaProxyPort);
    releasePort(anProxyPort);
    releasePort(gmProxyPort);
    if (ownsDir) rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (:${port}, exit=${child.exitCode}): ${tail}`);
  }

  const inst = {
    runDir,
    home,
    tmpDir,
    ctl,
    ws,
    workspaceName,
    outsideDir,
    guiDir,
    prefsPath,
    settingsPath,
    port,
    oaProxyPort,
    anProxyPort,
    gmProxyPort,
    baseURL,
    pid: child.pid,

    writeWsFile(relPath, content) {
      const full = path.join(ws, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (Buffer.isBuffer(content)) fs.writeFileSync(full, content);
      else fs.writeFileSync(full, String(content), 'utf8');
      return full;
    },

    writeOutsideFile(relPath, content) {
      const full = path.join(outsideDir, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (Buffer.isBuffer(content)) fs.writeFileSync(full, content);
      else fs.writeFileSync(full, String(content), 'utf8');
      return full;
    },

    setFakeCfState(next) {
      fs.writeFileSync(cfStatePath, JSON.stringify(next || {}, null, 2));
    },

    readCliLogs() {
      const f = path.join(ctl, 'cli.jsonl');
      if (!fs.existsSync(f)) return [];
      return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    },

    readLogs() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
    },

    /** 注册额外工作区并更新 workspace-trust.json（ccGui 数组）与 .claude.json。 */
    async registerWorkspace(wsPath) {
      const real = fs.realpathSync(wsPath);
      const projDir = path.join(home, '.claude', 'projects', encodeProjectDir(real));
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), JSON.stringify({ cwd: real, addedAt: Date.now() }) + '\n');
      const trustFile = path.join(guiDir, 'workspace-trust.json');
      const trustObj = fs.existsSync(trustFile) ? JSON.parse(fs.readFileSync(trustFile, 'utf8')) : { ccGui: [] };
      const list = Array.isArray(trustObj.ccGui) ? trustObj.ccGui : [];
      if (!list.includes(real)) list.push(real);
      fs.writeFileSync(trustFile, JSON.stringify({ ccGui: list }, null, 2) + '\n');
      const cjPath = path.join(home, '.claude.json');
      const cj = fs.existsSync(cjPath) ? JSON.parse(fs.readFileSync(cjPath, 'utf8')) : { projects: {} };
      cj.projects = cj.projects || {};
      cj.projects[real] = { hasTrustDialogAccepted: true };
      fs.writeFileSync(cjPath, JSON.stringify(cj, null, 2));
      await inst.api('POST', '/api/projects', { cwd: real, path: real }).catch(() => {});
      return real;
    },

    /** 在隔离 HOME 中预置会话 .jsonl（按约定追加 custom-title 记录）。 */
    seedSession(sid, title, {
      cwd = ws,
      userContent = title,
      assistantBlocks = null,
      toolCalls = null,
      replyText = `历史消息 ${title}`,
      extraTurns = [],
      model = 'claude-sonnet-4-6',
    } = {}) {
      const projDir = path.join(home, '.claude', 'projects', encodeProjectDir(cwd));
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), JSON.stringify({ cwd, addedAt: Date.now() }) + '\n');
      const uId = `u-${sid}`;
      const aId = `a-${sid}`;
      const baseRec = { sessionId: sid, cwd, version: '2.1.358', userType: 'external', isSidechain: false };
      const lines = [
        { type: 'summary', summary: title, leafUuid: aId },
        { type: 'custom-title', customTitle: title, sessionId: sid },
        {
          ...baseRec,
          parentUuid: null,
          type: 'user',
          uuid: uId,
          timestamp: new Date(Date.now() - 90_000).toISOString(),
          message: { role: 'user', content: userContent },
        },
      ];
      let firstTurnParent = uId;
      if (Array.isArray(toolCalls) && toolCalls.length > 0) {
        for (let i = 0; i < toolCalls.length; i += 1) {
          const tc = toolCalls[i];
          const toolUseId = tc.id || `toolu_${sid.replace(/-/g, '').slice(-8)}_${i}`;
          const tuUuid = `a-${sid}-tu-${i}`;
          const trUuid = `u-${sid}-tr-${i}`;
          lines.push({
            ...baseRec,
            parentUuid: firstTurnParent,
            type: 'assistant',
            uuid: tuUuid,
            timestamp: new Date(Date.now() - 88_000 + i * 1000).toISOString(),
            message: {
              id: `msg-${sid}-tu-${i}`,
              type: 'message',
              role: 'assistant',
              model,
              stop_reason: 'tool_use',
              content: [{
                type: 'tool_use',
                id: toolUseId,
                name: tc.name || 'Edit',
                input: tc.input || {},
              }],
              usage: { input_tokens: 10, output_tokens: 8 },
            },
          });
          lines.push({
            ...baseRec,
            parentUuid: tuUuid,
            type: 'user',
            uuid: trUuid,
            timestamp: new Date(Date.now() - 87_500 + i * 1000).toISOString(),
            message: {
              role: 'user',
              content: [{
                type: 'tool_result',
                tool_use_id: toolUseId,
                content: tc.result ?? 'File edited successfully.',
                is_error: false,
              }],
            },
          });
          firstTurnParent = trUuid;
        }
      }
      lines.push({
        ...baseRec,
        parentUuid: firstTurnParent,
        type: 'assistant',
        uuid: aId,
        timestamp: new Date(Date.now() - 85_000).toISOString(),
        message: {
          id: `msg-${sid}`,
          type: 'message',
          role: 'assistant',
          model,
          stop_reason: 'end_turn',
          content: assistantBlocks || [{ type: 'text', text: replyText }],
          usage: { input_tokens: 10, output_tokens: 8 },
        },
      });
      let prevUuid = aId;
      for (let i = 0; i < extraTurns.length; i += 1) {
        const t = extraTurns[i];
        const tu = `u-${sid}-${i}`;
        const ta = `a-${sid}-${i}`;
        lines.push({
          ...baseRec,
          parentUuid: prevUuid,
          type: 'user',
          uuid: tu,
          timestamp: new Date(Date.now() - 60_000 + i * 5000).toISOString(),
          message: { role: 'user', content: t.userContent },
        });
        lines.push({
          ...baseRec,
          parentUuid: tu,
          type: 'assistant',
          uuid: ta,
          timestamp: new Date(Date.now() - 58_000 + i * 5000).toISOString(),
          message: {
            id: `msg-${sid}-${i}`,
            type: 'message',
            role: 'assistant',
            model,
            stop_reason: 'end_turn',
            content: t.assistantBlocks || [{ type: 'text', text: t.replyText || 'ACK' }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        });
        prevUuid = ta;
      }
      fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      return { sid, title, cwd, projDir };
    },

    api(method, reqPath, body, { headers = {}, timeoutMs = 25_000 } = {}) {
      return httpRaw(port, {
        method,
        path: reqPath,
        body,
        timeoutMs,
        headers: {
          ...(body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
            ? { 'Content-Type': 'application/json' }
            : {}),
          ...headers,
        },
      });
    },

    async issueCanvasTicket(origin = baseURL) {
      const headers = origin ? { Origin: origin } : {};
      const r = await inst.api('POST', '/api/managed-browser/canvas/ticket', { profileId: 'default' }, { headers });
      assert.equal(r.status, 200, `签发画布票据须返 200，实际 ${r.status}: ${r.text}`);
      assert.ok(typeof r.json?.ticket === 'string' && r.json.ticket.length === 64);
      return r.json.ticket;
    },

    async stop({ cleanupDir = ownsDir } = {}) {
      await inst.api('POST', '/api/managed-browser/close', { profileId: 'default' }).catch(() => {});
      await inst.api('POST', '/api/tunnel/stop').catch(() => {});
      if (child.exitCode === null && child.signalCode === null) {
        const kids = spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' });
        for (const c of String(kids.stdout || '').split('\n').filter(Boolean)) {
          try { process.kill(Number(c), 'SIGTERM'); } catch {}
        }
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch {}
            resolve();
          }, 4_500);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
        });
      }
      const cliPids = new Set(inst.readCliLogs().map((r) => r.pid).filter(Boolean));
      for (const p of cliPids) { try { process.kill(p, 'SIGKILL'); } catch {} }
      try {
        const cfLines = fs.readFileSync(cfPidsPath, 'utf8').split('\n').filter(Boolean);
        for (const line of cfLines) {
          const p = Number(line.trim().split(/\s+/).pop());
          if (Number.isInteger(p) && p > 1) { try { process.kill(p, 'SIGKILL'); } catch {} }
        }
      } catch {}
      removePid(child.pid);
      try { fs.closeSync(logFd); } catch {}
      releasePort(port);
      releasePort(oaProxyPort);
      releasePort(anProxyPort);
      releasePort(gmProxyPort);
      if (cleanupDir) rmDirSafe(runDir);
    },
  };

  return inst;
}
