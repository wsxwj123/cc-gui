// r331 纯黑盒验收测试公共脚手架（零内部模块导入，不 mock 内部层）
// - 被测 CC-GUI 端口严格限定 6771–6799，硬拒受保护端口 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
// - 全部临时目录、HOME、USERPROFILE、日志、PID 放 /private/var/tmp/cgui-r331-*
// - 提供底层原始 TCP HTTP/1.1 与 WebSocket 探测工具（支持畸形 Host、非 UTF-8 字节、0 字节分块体、多头保留、IPv6 [::1]）
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');

export const TMP_BASE = fs.existsSync('/private/var/tmp')
  ? '/private/var/tmp'
  : fs.realpathSync(os.tmpdir());

export const PORT_MIN = 6771;
export const PORT_MAX = 6799;
export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PROTECTED_PORT_LIST = [6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799];

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

export function assertSafeAppPort(port, label = 'appPort') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁触碰受保护端口 ${n}`);
  assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 必须位于 ${PORT_MIN}-${PORT_MAX}，实际 ${n}`);
  return n;
}

export async function findFreeAppPort() {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const offset = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(offset + i) % candidates.length];
    const free = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (free) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`端口段 ${PORT_MIN}-${PORT_MAX} 无可用空闲端口`);
}

export function releaseAppPort(port) {
  allocatedPorts.delete(Number(port));
}

export async function isIpv6LoopbackAvailable() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(0, '::1', () => s.close(() => resolve(true)));
  });
}

export async function getClosedLocalPort() {
  // 借一个临时高随机端口立即关闭，用于 502 UPSTREAM_UNREACHABLE 验证
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
    if (!PROTECTED_PORTS.has(port) && port >= 1024) return port;
  }
  throw new Error('无法分配未监听的本地高端口');
}

function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R331_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* ignore */ }
  }
}

function unrecordPid(pid) {
  activeChildPids.delete(pid);
}

export function makeRunDir(tag = 'run') {
  const parent = process.env.R331_RUN_ROOT && fs.existsSync(process.env.R331_RUN_ROOT)
    ? process.env.R331_RUN_ROOT
    : TMP_BASE;
  const dir = fs.mkdtempSync(path.join(parent, `cgui-r331-${tag}-`));
  const real = fs.realpathSync(dir);
  fs.mkdirSync(path.join(real, 'home', '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(real, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(real, 'ws', 'src'), { recursive: true });
  fs.mkdirSync(path.join(real, 'bins'), { recursive: true });
  fs.mkdirSync(path.join(real, 'tmp'), { recursive: true });
  return real;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* ignore */ }
}

function installFakeClaude(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  const cliPath = path.join(binDir, 'claude');
  const script = `#!/bin/sh\nif [ "$1" = "--version" ] || [ "$1" = "-v" ]; then\n  echo "2.1.358 (Claude Code)"\n  exit 0\nfi\nexit 0\n`;
  fs.writeFileSync(cliPath, script, 'utf8');
  fs.chmodSync(cliPath, 0o755);
  return binDir;
}

/**
 * 写入隔离测试环境基础配置与演示会话：
 * - 跳过首启开箱向导（prefs.json: onboardingCompleted: true + releaseNotesSeen）
 * - 会话 A（含普通对话 + 可打开的只读历史子代理，供 S15 只读子代理覆盖态验收）
 * - 会话 B（独立对照会话，供 S16 跨会话截图拦截验收）
 */
export function seedIsolatedHome(runDir) {
  const home = path.join(runDir, 'home');
  const wsPath = fs.realpathSync(path.join(runDir, 'ws'));
  const pkgVer = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version;

  fs.writeFileSync(
    path.join(home, '.claude-gui', 'prefs.json'),
    JSON.stringify({ onboardingCompleted: true, releaseNotesSeen: pkgVer }, null, 2) + '\n',
  );
  fs.writeFileSync(
    path.join(home, '.claude-gui', 'permission-guide-shown.flag'),
    new Date().toISOString() + '\n',
  );
  fs.writeFileSync(
    path.join(home, '.claude-gui', 'workspace-trust.json'),
    JSON.stringify({ trusted: [wsPath] }) + '\n',
  );
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ projects: { [wsPath]: { hasTrustDialogAccepted: true } } }, null, 2) + '\n',
  );
  fs.writeFileSync(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify({ model: 'claude-opus-4-6' }) + '\n',
  );
  fs.writeFileSync(
    path.join(wsPath, 'src', 'index.js'),
    'export const demo = "r331-preview-workspace";\n',
  );

  const hash = wsPath.replace(/[^a-zA-Z0-9]/g, '-');
  const pDir = path.join(home, '.claude', 'projects', hash);
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsPath, addedAt: Date.now() }) + '\n');

  const t0 = Date.now() - 180_000;

  // 会话 A：包含 1 条普通对话 + 1 个历史只读子代理（供 S15 子代理覆盖态验证）
  const sidA = '33100000-1111-4222-8333-444444443311';
  const subDirA = path.join(pDir, sidA, 'subagents');
  fs.mkdirSync(subDirA, { recursive: true });
  const subAgentId = 'ag_r331sub1';
  const subBase = {
    isSidechain: true,
    agentId: subAgentId,
    sessionId: sidA,
    cwd: wsPath,
    userType: 'external',
    entrypoint: 'sdk-ts',
    version: '2.1.358',
    gitBranch: '',
  };
  fs.writeFileSync(
    path.join(subDirA, `agent-${subAgentId}.jsonl`),
    [
      { ...subBase, type: 'user', uuid: 'u-sub-r331', parentUuid: null, timestamp: new Date(t0 + 2000).toISOString(), message: { role: 'user', content: '执行只读页面复查' } },
      { ...subBase, type: 'assistant', uuid: 'a-sub-r331', parentUuid: 'u-sub-r331', timestamp: new Date(t0 + 9000).toISOString(), message: { id: 'msg-sub-r331', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'R331_SUBAGENT_READONLY_VIEW_OK：只读子代理报告内容。' }], stop_reason: 'end_turn', usage: { input_tokens: 120, output_tokens: 60 } } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(subDirA, `agent-${subAgentId}.meta.json`),
    JSON.stringify({ agentType: 'code-reviewer', description: '只读页面复查子代理', toolUseId: 'toolu_r331_sub_1' }),
  );

  const baseA = { parentUuid: null, isSidechain: false, userType: 'external', cwd: wsPath, sessionId: sidA, version: '2.1.358', gitBranch: '' };
  const linesA = [
    { type: 'summary', summary: 'R331_SESSION_A 网页预览主会话', leafUuid: 'a-r331-a2' },
    { ...baseA, type: 'user', isMeta: false, uuid: 'u-r331-a1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'R331_SESSION_A 帮我检查本地预览页面' } },
    {
      ...baseA, parentUuid: 'u-r331-a1', type: 'assistant', uuid: 'a-r331-a1', timestamp: new Date(t0 + 1000).toISOString(),
      message: {
        id: 'msg-r331-a1', type: 'message', role: 'assistant', model: 'claude-opus-4-6', stop_reason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'toolu_r331_sub_1', name: 'Agent', input: { description: '只读页面复查子代理', prompt: '执行只读页面复查', subagent_type: 'code-reviewer' } },
        ],
        usage: { input_tokens: 180, output_tokens: 70 },
      },
    },
    {
      ...baseA, parentUuid: 'a-r331-a1', type: 'user', isMeta: false, uuid: 'u-r331-a2', timestamp: new Date(t0 + 10_000).toISOString(),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_r331_sub_1', content: [{ type: 'text', text: 'R331_SUBAGENT_READONLY_VIEW_OK：只读子代理报告内容。' }] }],
      },
    },
    {
      ...baseA, parentUuid: 'u-r331-a2', type: 'assistant', uuid: 'a-r331-a2', timestamp: new Date(t0 + 11_000).toISOString(),
      message: {
        id: 'msg-r331-a2', type: 'message', role: 'assistant', model: 'claude-opus-4-6', stop_reason: 'end_turn',
        content: [{ type: 'text', text: '已就绪，请打开右侧网页预览面板进行页面审查。' }],
        usage: { input_tokens: 200, output_tokens: 50 },
      },
    },
  ];
  fs.writeFileSync(path.join(pDir, `${sidA}.jsonl`), linesA.map((l) => JSON.stringify(l)).join('\n') + '\n');

  // 会话 B：对比会话
  const sidB = '33100000-1111-4222-8333-444444443312';
  const baseB = { parentUuid: null, isSidechain: false, userType: 'external', cwd: wsPath, sessionId: sidB, version: '2.1.358', gitBranch: '' };
  const linesB = [
    { type: 'summary', summary: 'R331_SESSION_B 独立切换对照会话', leafUuid: 'a-r331-b1' },
    { ...baseB, type: 'user', isMeta: false, uuid: 'u-r331-b1', timestamp: new Date(t0 + 20_000).toISOString(), message: { role: 'user', content: 'R331_SESSION_B 对比会话' } },
    {
      ...baseB, parentUuid: 'u-r331-b1', type: 'assistant', uuid: 'a-r331-b1', timestamp: new Date(t0 + 21_000).toISOString(),
      message: {
        id: 'msg-r331-b1', type: 'message', role: 'assistant', model: 'claude-opus-4-6', stop_reason: 'end_turn',
        content: [{ type: 'text', text: '这是会话 B，用于跨会话切换校验。' }],
        usage: { input_tokens: 100, output_tokens: 30 },
      },
    },
  ];
  fs.writeFileSync(path.join(pDir, `${sidB}.jsonl`), linesB.map((l) => JSON.stringify(l)).join('\n') + '\n');

  const fakeBinDir = installFakeClaude(path.join(runDir, 'bins'));
  return { home, wsPath, fakeBinDir, sidA, sidB };
}

function canUseSandboxExec(profilePath) {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync('sandbox-exec', ['-f', profilePath, '/usr/bin/true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动隔离的 CC-GUI server/index.js 实例（仅监听 127.0.0.1:<6771-6799>）
 */
export async function startIsolatedServer(options = {}) {
  const tag = options.tag || 'srv';
  const runDir = options.runDir || makeRunDir(tag);
  const { home, wsPath, fakeBinDir, sidA, sidB } = seedIsolatedHome(runDir);
  const port = assertSafeAppPort(options.port || (await findFreeAppPort()));
  const host = options.host || '127.0.0.1';

  const sbProfile = path.join(runDir, 'sandbox.sb');
  // SBPL 为后匹配胜出：先拦截全部外网，放行本机回环，最后硬拒全部受保护端口
  const denyProtected = PROTECTED_PORT_LIST
    .map((p) => `(deny network-outbound (remote ip "localhost:${p}"))`)
    .join('\n');
  fs.writeFileSync(
    sbProfile,
    [
      '(version 1)',
      '(allow default)',
      '(deny network-outbound (remote ip "*:*"))',
      '(allow network-outbound (remote ip "localhost:*"))',
      denyProtected,
      '(deny process-exec (literal "/usr/bin/security"))',
      '',
    ].join('\n'),
  );

  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (/^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_|CGUI_PROXY_|CGUI_GEMINI_|GEMINI_PROXY_|OPENAI_API_KEY)/.test(k)) {
      delete cleanEnv[k];
    }
  }
  delete cleanEnv.http_proxy;
  delete cleanEnv.https_proxy;
  delete cleanEnv.HTTP_PROXY;
  delete cleanEnv.HTTPS_PROXY;
  delete cleanEnv.ALL_PROXY;
  delete cleanEnv.all_proxy;
  delete cleanEnv.CGUI_TAURI;

  const env = {
    ...cleanEnv,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: path.join(runDir, 'tmp'),
    PATH: `${fakeBinDir}:${cleanEnv.PATH || '/usr/bin:/bin'}`,
    PORT: String(port),
    HOST: host,
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    ANTHROPIC_API_KEY: 'sk-r331-isolated-dummy-key',
    ...(options.extraEnv || {}),
  };

  const stdoutLog = path.join(runDir, 'server.stdout.log');
  const stderrLog = path.join(runDir, 'server.stderr.log');
  const outFd = fs.openSync(stdoutLog, 'a');
  const errFd = fs.openSync(stderrLog, 'a');

  const useSandbox = options.sandbox !== false && canUseSandboxExec(sbProfile);
  const cmd = useSandbox ? 'sandbox-exec' : process.execPath;
  const args = useSandbox ? ['-f', sbProfile, process.execPath, SERVER_ENTRY] : [SERVER_ENTRY];

  const child = spawn(cmd, args, {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', outFd, errFd],
  });
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  recordPid(`cgui-${tag}`, child.pid);

  const baseURL = `http://127.0.0.1:${port}`;
  const localhostBaseURL = `http://localhost:${port}`;
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) break;
    try {
      const res = await httpRequest({ method: 'GET', url: `${baseURL}/api/health`, timeoutMs: 1500 });
      if (res.status === 200) {
        ready = true;
        break;
      }
    } catch { /* retry */ }
    await sleep(200);
  }
  if (!ready) {
    const errTail = fs.existsSync(stderrLog) ? fs.readFileSync(stderrLog, 'utf8').slice(-2000) : '';
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    unrecordPid(child.pid);
    releaseAppPort(port);
    throw new Error(`隔离后端启动失败（port=${port}, exitCode=${child.exitCode}）:\n${errTail}`);
  }

  // 经公开接口关闭首启开箱向导，防止遮罩影响 UI 测试
  await httpRequest({
    method: 'POST',
    url: `${baseURL}/api/onboarding/dismiss`,
    headers: { 'Content-Type': 'application/json', Origin: baseURL },
    body: JSON.stringify({ mode: 'dismiss' }),
    timeoutMs: 3000,
  }).catch(() => {});

  return {
    port,
    host,
    baseURL,
    localhostBaseURL,
    runDir,
    home,
    wsPath,
    sidA,
    sidB,
    pid: child.pid,
    stdoutLog,
    stderrLog,
    async api(method, reqPath, opts = {}) {
      const origin = opts.origin !== undefined ? opts.origin : baseURL;
      const headers = { ...(opts.headers || {}) };
      if (origin !== null && !hasHeader(headers, 'origin')) headers.Origin = origin;
      let body = opts.body;
      if (opts.json !== undefined) {
        body = JSON.stringify(opts.json);
        if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json';
      }
      return httpRequest({
        method,
        url: `${baseURL}${reqPath}`,
        headers,
        body,
        timeoutMs: opts.timeoutMs ?? 10_000,
      });
    },
    async stop({ cleanupDir = true } = {}) {
      // 先尝试经公开接口清理可能存在的预览会话
      await httpRequest({
        method: 'DELETE',
        url: `${baseURL}/api/web-preview/session`,
        headers: { Origin: baseURL },
        timeoutMs: 2000,
      }).catch(() => {});
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        for (let i = 0; i < 20; i += 1) {
          if (child.exitCode !== null) break;
          await sleep(150);
        }
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
      unrecordPid(child.pid);
      releaseAppPort(port);
      if (cleanupDir) rmDirSafe(runDir);
    },
  };
}

function hasHeader(headers, name) {
  const target = name.toLowerCase();
  return Object.keys(headers || {}).some((k) => k.toLowerCase() === target);
}

/**
 * 标准 Node http.request 封装（不跟随重定向，保留原始 headers 与多值 headers）
 */
export function httpRequest({ method = 'GET', url, headers = {}, body = null, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const hostname = u.hostname.replace(/^\[|\]$/g, '');
    const port = u.port ? Number(u.port) : 80;
    const reqHeaders = { ...headers };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
      if (!hasHeader(reqHeaders, 'content-length') && !hasHeader(reqHeaders, 'transfer-encoding')) {
        reqHeaders['Content-Length'] = String(payload.length);
      }
    }
    const req = http.request(
      {
        hostname,
        port,
        path: `${u.pathname}${u.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-json */ }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            buffer: buf,
            text,
            json,
          });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms: ${method} ${url}`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * 底层原始 TCP HTTP/1.1 请求（支持畸形/缺失 Host、0 字节 chunked、原始非 UTF-8 字节、IPv6 [::1]、精确原始响应头与 0 字节 body 检验）
 */
export function rawHttpRequest({
  connectHost = '127.0.0.1',
  connectPort,
  method = 'GET',
  requestTarget = '/',
  headers = [], // Array<[name, value]> 或 Object
  rawBody = null, // Buffer | string | null
  timeoutMs = 15_000,
}) {
  return new Promise((resolve, reject) => {
    const cleanHost = String(connectHost).replace(/^\[|\]$/g, '');
    const sock = net.createConnection({ host: cleanHost, port: Number(connectPort) });
    const chunks = [];
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      done(new Error(`rawHttpRequest timeout after ${timeoutMs}ms: ${method} ${requestTarget}`));
    }, timeoutMs);

    sock.on('error', (err) => {
      if (chunks.length > 0) {
        done(null, parseRawHttpResponse(Buffer.concat(chunks), true));
      } else {
        done(err);
      }
    });

    sock.on('connect', () => {
      const hdrPairs = Array.isArray(headers)
        ? headers
        : Object.entries(headers || {});
      const hasConn = hdrPairs.some(([k]) => String(k).toLowerCase() === 'connection');
      const lines = [`${method} ${requestTarget} HTTP/1.1`];
      for (const [k, v] of hdrPairs) {
        lines.push(`${k}: ${v}`);
      }
      if (!hasConn) lines.push('Connection: close');
      const headBuf = Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
      sock.write(headBuf);
      if (rawBody !== null && rawBody !== undefined) {
        sock.write(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8'));
      }
    });

    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => {
      done(null, parseRawHttpResponse(Buffer.concat(chunks), false));
    });
  });
}

function decodeChunkedBody(buf) {
  const parts = [];
  let offset = 0;
  let complete = false;
  while (offset < buf.length) {
    const lineEnd = buf.indexOf('\r\n', offset);
    if (lineEnd === -1) break;
    const sizeStr = buf.subarray(offset, lineEnd).toString('ascii').split(';')[0].trim();
    const size = parseInt(sizeStr, 16);
    if (!Number.isFinite(size) || size < 0) break;
    offset = lineEnd + 2;
    if (size === 0) {
      complete = true;
      break;
    }
    if (offset + size > buf.length) {
      parts.push(buf.subarray(offset));
      break;
    }
    parts.push(buf.subarray(offset, offset + size));
    offset += size + 2;
  }
  return { decoded: Buffer.concat(parts), complete };
}

function parseRawHttpResponse(raw, aborted) {
  const sep = raw.indexOf('\r\n\r\n');
  if (sep === -1) {
    return {
      aborted,
      raw,
      status: 0,
      statusLine: '',
      headers: {},
      multiHeaders: {},
      rawBody: raw,
      body: raw,
      text: raw.toString('utf8'),
      json: null,
      chunkedComplete: false,
    };
  }
  const headText = raw.subarray(0, sep).toString('latin1');
  const rawBody = raw.subarray(sep + 4);
  const lines = headText.split('\r\n');
  const statusLine = lines[0] || '';
  const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
  const status = m ? Number(m[1]) : 0;
  const headers = {};
  const multiHeaders = {};
  for (let i = 1; i < lines.length; i += 1) {
    const idx = lines[i].indexOf(':');
    if (idx === -1) continue;
    const k = lines[i].slice(0, idx).trim().toLowerCase();
    const v = lines[i].slice(idx + 1).trim();
    if (!multiHeaders[k]) multiHeaders[k] = [];
    multiHeaders[k].push(v);
    headers[k] = headers[k] !== undefined ? `${headers[k]}, ${v}` : v;
  }
  const isChunked = String(headers['transfer-encoding'] || '').toLowerCase().includes('chunked');
  let body = rawBody;
  let chunkedComplete = true;
  if (isChunked && rawBody.length > 0) {
    const dec = decodeChunkedBody(rawBody);
    body = dec.decoded;
    chunkedComplete = dec.complete;
  }
  const text = body.toString('utf8');
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return {
    aborted,
    raw,
    status,
    statusLine,
    headers,
    multiHeaders,
    rawBody,
    body,
    text,
    json,
    chunkedComplete,
  };
}

/**
 * 底层 WebSocket 升级探测：返回是否收到 101，以及响应状态码或连接关闭状态
 */
export function probeWsUpgrade({ connectHost, connectPort, hostHeader, path: reqPath = '/', origin = null, timeoutMs = 4000 }) {
  return new Promise((resolve) => {
    const cleanHost = String(connectHost).replace(/^\[|\]$/g, '');
    const sock = net.createConnection({ host: cleanHost, port: Number(connectPort) });
    const chunks = [];
    let settled = false;
    const finish = (info) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(info);
    };
    const timer = setTimeout(() => finish({ closed: false, timedOut: true, status: 0, head: '' }), timeoutMs);
    sock.on('error', (err) => {
      const raw = Buffer.concat(chunks).toString('latin1');
      const m = raw.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      finish({ closed: true, errorCode: err.code || err.message, status: m ? Number(m[1]) : 0, head: raw.split('\r\n\r\n')[0] || '' });
    });
    sock.on('connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (origin) lines.push(`Origin: ${origin}`);
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    sock.on('data', (c) => {
      chunks.push(c);
      const raw = Buffer.concat(chunks).toString('latin1');
      if (raw.includes('\r\n\r\n')) {
        const head = raw.split('\r\n\r\n')[0];
        const m = head.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        finish({ closed: false, status: m ? Number(m[1]) : 0, head });
      }
    });
    sock.on('end', () => {
      const raw = Buffer.concat(chunks).toString('latin1');
      const m = raw.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      finish({ closed: true, status: m ? Number(m[1]) : 0, head: raw.split('\r\n\r\n')[0] || '' });
    });
  });
}

export function canConnectTcp(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const cleanHost = String(host).replace(/^\[|\]$/g, '');
    const sock = net.createConnection({ host: cleanHost, port: Number(port) });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

export function assertNoStore(res, label = 'response') {
  const cc = String(res.headers?.['cache-control'] || '').toLowerCase();
  assert.ok(cc.includes('no-store'), `${label}: 响应必须含 Cache-Control: no-store，实际 "${cc}"`);
}

export function assertNoCors(res, label = 'response') {
  assert.equal(
    res.headers?.['access-control-allow-origin'],
    undefined,
    `${label}: 不得返回 Access-Control-Allow-Origin`,
  );
  assert.equal(
    res.headers?.['access-control-allow-credentials'],
    undefined,
    `${label}: 不得返回 Access-Control-Allow-Credentials`,
  );
}

export function assertJsonError(res, expectedStatus, expectedCode, label = 'error') {
  assert.equal(res.status, expectedStatus, `${label}: 期望 HTTP ${expectedStatus}，实际 ${res.status}，body=${String(res.text || '').slice(0, 300)}`);
  assertNoStore(res, label);
  const ct = String(res.headers?.['content-type'] || '').toLowerCase();
  assert.ok(ct.includes('application/json'), `${label}: 错误响应须为 application/json，实际 "${ct}"`);
  assert.ok(res.json && typeof res.json === 'object', `${label}: 错误响应须为合法 JSON 对象`);
  assert.equal(res.json.ok, false, `${label}: 错误 JSON 须含 ok: false`);
  if (expectedCode) {
    assert.equal(res.json.code, expectedCode, `${label}: 期望错误码 ${expectedCode}，实际 ${res.json.code}`);
  }
  assert.equal(typeof res.json.error, 'string', `${label}: 错误 JSON 须含中文 error 说明`);
  assert.ok(res.json.error.trim().length > 0, `${label}: error 说明不能为空`);
}

export function parseProxyOrigin(proxyOrigin) {
  const u = new URL(proxyOrigin);
  return {
    url: u,
    hostname: u.hostname, // IPv6 时含方括号，如 [::1]
    connectHost: u.hostname.replace(/^\[|\]$/g, ''),
    port: Number(u.port || 80),
    hostHeader: u.host,
  };
}
