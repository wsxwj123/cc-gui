// r327 黑盒验收公共脚手架（零内部模块导入，不 mock 内部业务层）
// 1. 独占端口段 6771–6799，硬拒 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
// 2. 全部临时目录、HOME、USERPROFILE、日志、TLS 证书与 PID 文件置于 /private/var/tmp/cgui-r327-*
// 3. 受控本地 HTTPS / HTTP 降级 / CONNECT 代理桩，模拟 3 家国内源 + npmjs + official-native
// 4. 支持原生 http.request 伪造 Host/Origin/Sec-Fetch-Site、SSE 事件读取与隔离重启
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTestCA } from './tls-ca.mjs';
import {
  buildValidNpmTarball,
  getStubClaudeBinary,
  sha1Hex,
  sha256Hex,
  sha512Integrity,
} from './tar-fixtures.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const PRELOAD_PATH = path.join(__dirname, 'offline-net-preload.mjs');

export const TMP_BASE = fs.existsSync('/private/var/tmp')
  ? '/private/var/tmp'
  : fs.realpathSync(os.tmpdir());
export const PORT_MIN = 6771;
export const PORT_MAX = 6799;
export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);

export const ALL_PROTECTED_ENDPOINTS = [
  ['GET', '/api/cli-installer/status'],
  ['GET', '/api/cli-installer/stream'],
  ['POST', '/api/cli-installer/probe'],
  ['POST', '/api/cli-installer/install'],
  ['POST', '/api/cli-installer/cancel'],
  ['POST', '/api/cli-installer/activate'],
  ['DELETE', '/api/cli-installer/managed'],
  ['POST', '/api/onboarding/dismiss'],
  ['POST', '/api/onboarding/launch-official-login'],
];

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const uniq = (prefix = '') => `${prefix}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

process.on('exit', () => {
  for (const pid of activeChildPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

export function getLanIPv4() {
  const ifs = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifs)) {
    if (!/^(en|eth|wlan)\d/i.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
}

export function makeRunDir(tag = 'run') {
  const parent = process.env.R327_RUN_ROOT && fs.existsSync(process.env.R327_RUN_ROOT)
    ? process.env.R327_RUN_ROOT
    : TMP_BASE;
  const dir = fs.mkdtempSync(path.join(parent, `cgui-r327-${tag}-`));
  const real = fs.realpathSync(dir);
  fs.mkdirSync(path.join(real, 'home', '.claude'), { recursive: true });
  fs.mkdirSync(path.join(real, 'home', '.claude-gui'), { recursive: true });
  fs.mkdirSync(path.join(real, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(real, 'bins'), { recursive: true });
  return real;
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* ignore */ }
}

export function assertSafePort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁触碰受保护端口 ${n}`);
  assert.ok(n >= PORT_MIN && n <= PORT_MAX, `${label}: 必须位于 ${PORT_MIN}-${PORT_MAX}，实际 ${n}`);
  return n;
}

export async function findFreePort() {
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
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) {
      allocatedPorts.add(port);
      return port;
    }
  }
  throw new Error(`端口段 ${PORT_MIN}-${PORT_MAX} 无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R327_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* ignore */ }
  }
}

function removePid(pid) {
  activeChildPids.delete(pid);
}

const OFFICIAL_NATIVE_HOSTS = new Set([
  'downloads.claude.ai',
  'storage.googleapis.com',
  'claude.ai',
  'releases.claude.ai',
  'install.claude.ai',
  'cdn.claude.ai',
]);

// 与 CLI 安装器无关的既有服务端后台模型定价/目录刷新端点（仅精确 host + GET 路径匹配，不放宽任意未知域名）
const BACKGROUND_PRICING_ENDPOINTS = [
  ['platform.claude.com', /^\/docs\//i],
  ['developers.openai.com', /^\/api\/docs\/pricing/i],
  ['api-docs.deepseek.com', /^\/zh-cn\/quick_start\/pricing/i],
  ['ai.google.dev', /^\/gemini-api\/docs\/pricing/i],
  ['docs.bigmodel.cn', /^\/cn\/guide\/start\/pricing/i],
  ['docs.x.ai', /^\/developers\/pricing/i],
  ['platform.minimaxi.com', /^\/docs\/guides\/pricing/i],
  ['platform.stepfun.com', /^\/docs\/zh\/guides\/pricing/i],
  ['docs.volcengine.com', /^\/api\/doc\/getDocDetail/i],
  ['console.groq.com', /^\/docs\/models/i],
  ['www.together.ai', /^\/pricing/i],
  ['docs.perplexity.ai', /^\/docs\/getting-started\/pricing/i],
  ['docs.fireworks.ai', /^\/serverless\/pricing/i],
  ['docs.z.ai', /^\/guides\/overview\/pricing/i],
  ['api.cerebras.ai', /^\/public\/v1\/models/i],
  ['api.302.ai', /^\/dashboard\/prices/i],
  ['openrouter.ai', /^\/api\/v1\/models/i],
];

export function isBackgroundPricingRequest(method, rawHost, rawPath) {
  if (String(method || '').toUpperCase() !== 'GET') return false;
  const h = String(rawHost || '').toLowerCase().replace(/:\d+$/, '').trim();
  const p = String(rawPath || '/');
  for (const [exactHost, pathRe] of BACKGROUND_PRICING_ENDPOINTS) {
    if (h === exactHost && pathRe.test(p)) return true;
  }
  return false;
}

export function classifyChannel(rawHost) {
  const h = String(rawHost || '').toLowerCase().replace(/:\d+$/, '').trim();
  if (
    h === 'registry.npmmirror.com' ||
    h === 'cdn.npmmirror.com' ||
    h.endsWith('.npmmirror.com') ||
    h === 'registry.npm.taobao.org' ||
    h === 'cdn.npm.taobao.org'
  ) {
    return 'npmmirror';
  }
  if (h === 'mirrors.cloud.tencent.com' || h === 'mirrors.tencent.com') return 'tencent';
  if (h === 'mirrors.huaweicloud.com' || h === 'repo.huaweicloud.com') return 'huawei';
  if (h === 'registry.npmjs.org' || h.endsWith('.npmjs.org')) return 'npmjs';
  if (OFFICIAL_NATIVE_HOSTS.has(h)) return 'official-native';
  return 'other';
}

function defaultChannelConfig(binDir) {
  const tar = buildValidNpmTarball(binDir, { version: '2.1.358' });
  const bin = getStubClaudeBinary(binDir, '2.1.358');
  return {
    npmmirror: { status: 200, latencyMs: 15, version: '2.1.358', tarball: tar, binary: bin },
    tencent: { status: 200, latencyMs: 40, version: '2.1.358', tarball: tar, binary: bin },
    huawei: { status: 200, latencyMs: 65, version: '2.1.358', tarball: tar, binary: bin },
    npmjs: { status: 503, latencyMs: 10, version: '2.1.358', tarball: tar, binary: bin },
    'official-native': { status: 503, latencyMs: 10, version: '2.1.358', tarball: tar, binary: bin },
  };
}

/**
 * 启动纯离线可控 HTTPS 源桩 + HTTP 降级记录桩 + 可选 CONNECT 代理桩。
 */
export async function createMirrorStub(runDir) {
  const binDir = path.join(runDir, 'bins');
  const tlsDir = path.join(runDir, 'tls');
  const ca = createTestCA(tlsDir);
  const httpsPort = await findFreePort();
  const httpPort = await findFreePort();
  const proxyPort = await findFreePort();
  const rulesFile = path.join(runDir, 'preload-rules.json');
  const netLogFile = path.join(runDir, 'preload-net.jsonl');

  const state = {
    channels: defaultChannelConfig(binDir),
    requests: [],
    backgroundRequests: [],
    httpDowngradeHits: [],
    proxyHits: [],
    dnsHosts: {},
    diskFreeBytes: null,
  };

  function syncRulesFile() {
    fs.writeFileSync(rulesFile, JSON.stringify({
      dnsHosts: state.dnsHosts,
      diskFreeBytes: state.diskFreeBytes,
    }));
  }
  syncRulesFile();

  function clearLogs() {
    state.requests.length = 0;
    state.backgroundRequests.length = 0;
    state.httpDowngradeHits.length = 0;
    state.proxyHits.length = 0;
    try { fs.writeFileSync(netLogFile, ''); } catch { /* ignore */ }
  }

  function readNetLogs() {
    try {
      const txt = fs.readFileSync(netLogFile, 'utf8').trim();
      if (!txt) return [];
      return txt.split('\n').map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function writeTarballResponse(res, buf, cfg) {
    let payload = Buffer.from(buf);
    if (cfg.tamperByte && payload.length > 10) {
      const idx = Math.min(payload.length - 5, 20);
      payload[idx] = payload[idx] ^ 0xff;
    }
    const headers = { 'content-type': 'application/octet-stream' };
    if (!cfg.omitContentLength) headers['content-length'] = String(payload.length);
    res.writeHead(cfg.tarStatus || 200, headers);

    const chunkBytes = cfg.chunkBytes || 0;
    const chunkIntervalMs = cfg.chunkIntervalMs || 0;
    const stallAfterBytes = typeof cfg.stallAfterBytes === 'number' ? cfg.stallAfterBytes : null;

    if (stallAfterBytes !== null) {
      const head = payload.subarray(0, Math.min(payload.length, stallAfterBytes));
      if (head.length) res.write(head);
      // 保持连接静默停滞，交由客户端 30s 超时或取消关闭
      const keep = setTimeout(() => { try { res.end(); } catch {} }, 90_000);
      res.once('close', () => clearTimeout(keep));
      return;
    }

    if (chunkBytes > 0 && chunkIntervalMs > 0) {
      let aborted = false;
      res.once('close', () => { aborted = true; });
      for (let off = 0; off < payload.length; off += chunkBytes) {
        if (aborted || res.destroyed) return;
        res.write(payload.subarray(off, Math.min(payload.length, off + chunkBytes)));
        if (off + chunkBytes < payload.length) await sleep(chunkIntervalMs);
      }
      if (!aborted && !res.destroyed) res.end();
      return;
    }
    res.end(payload);
  }

  const httpsServer = https.createServer({
    key: ca.defaultKey,
    cert: ca.defaultCert,
    SNICallback: ca.sniCallback,
  }, async (req, res) => {
    const rawHost = String(req.headers.host || 'localhost');
    const host = rawHost.toLowerCase().replace(/:\d+$/, '');
    const channel = classifyChannel(host);
    const reqPath = req.url || '/';
    if (isBackgroundPricingRequest(req.method, host, reqPath)) {
      state.backgroundRequests.push({ at: Date.now(), channel, host, method: req.method, path: reqPath });
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'background pricing request ignored by r327 stub' }));
      return;
    }
    state.requests.push({ at: Date.now(), channel, host, method: req.method, path: reqPath, headers: { ...req.headers } });

    const cfg = state.channels[channel] || { status: 404, latencyMs: 5 };
    if (cfg.latencyMs > 0) await sleep(cfg.latencyMs);

    // 显式重定向链（用于测试 302 降级/非 443/凭据/越白名单/6 跳）
    if (cfg.redirectTo) {
      res.writeHead(302, { location: cfg.redirectTo, 'content-length': '0' });
      res.end();
      return;
    }
    if (reqPath.startsWith('/__hop/')) {
      const n = Number(reqPath.split('/')[2] || '1');
      if (n < (cfg.redirectHops || 6)) {
        res.writeHead(302, { location: `https://${host}/__hop/${n + 1}` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(cfg.tarball || Buffer.alloc(0));
      return;
    }
    if (cfg.redirectHops && cfg.redirectHops > 0 && reqPath.endsWith('.tgz')) {
      res.writeHead(302, { location: `https://${host}/__hop/1` });
      res.end();
      return;
    }

    if (cfg.dropConnection) {
      req.socket.destroy();
      return;
    }
    if (cfg.hangForever) {
      const keep = setTimeout(() => { try { res.end(); } catch {} }, 90_000);
      res.once('close', () => clearTimeout(keep));
      return;
    }
    if (cfg.status && cfg.status >= 400) {
      const body = typeof cfg.errorBody === 'string'
        ? cfg.errorBody
        : JSON.stringify({ error: cfg.errorBody || `upstream error ${cfg.status}` });
      res.writeHead(cfg.status, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }

    const version = cfg.version || '2.1.358';
    const tarBuf = cfg.tarball || buildValidNpmTarball(binDir, { version });
    const binBuf = cfg.binary || getStubClaudeBinary(binDir, version);

    // 二进制/压缩包直下
    if (reqPath.endsWith('.tgz') || reqPath.endsWith('.tar.gz')) {
      await writeTarballResponse(res, tarBuf, cfg);
      return;
    }
    if (/sha256|checksums/i.test(reqPath)) {
      if (cfg.omitSha256) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version, platform: `${process.platform}-${process.arch}` }));
        return;
      }
      const hex = cfg.sha256 || sha256Hex(binBuf);
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`${hex}  claude\n`);
      return;
    }
    if (channel === 'official-native' && (reqPath.endsWith('/claude') || reqPath.includes('/releases/') && !reqPath.includes('manifest') && !reqPath.includes('latest'))) {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': String(binBuf.length) });
        res.end();
        return;
      }
      await writeTarballResponse(res, binBuf, cfg);
      return;
    }
    if (channel === 'official-native') {
      if (/\/latest$/.test(reqPath)) {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(version);
        return;
      }
      const platKey = `${process.platform}-${process.arch}`;
      const manifest = {
        version,
        buildDate: new Date().toISOString(),
        platforms: {
          [platKey]: {
            binary: 'claude',
            size: binBuf.length,
            ...(cfg.omitSha256 ? {} : { checksum: cfg.sha256 || sha256Hex(binBuf) }),
          },
        },
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(manifest));
      return;
    }

    // npm 源元数据（同时兼容 /pkg、/pkg/latest、/@scope%2fname）
    const decoded = decodeURIComponent(reqPath);
    const isPlatPkg = decoded.includes(`${process.platform}-${process.arch}`);
    const pkgName = isPlatPkg
      ? `@anthropic-ai/claude-code-${process.platform}-${process.arch}`
      : '@anthropic-ai/claude-code';
    const integrity = cfg.integrity !== undefined ? cfg.integrity : sha512Integrity(tarBuf);
    const shasum = sha1Hex(tarBuf);
    const tarPath = isPlatPkg
      ? `/${pkgName}/-/claude-code-${process.platform}-${process.arch}-${version}.tgz`
      : `/${pkgName}/-/claude-code-${version}.tgz`;
    const tarballUrl = cfg.tarballUrl || `https://${host}${tarPath}`;
    const dist = cfg.omitIntegrity
      ? { tarball: tarballUrl }
      : { tarball: tarballUrl, integrity, shasum };
    const verObj = {
      name: pkgName,
      version,
      bin: { claude: 'claude' },
      optionalDependencies: isPlatPkg ? undefined : {
        [`@anthropic-ai/claude-code-${process.platform}-${process.arch}`]: version,
      },
      dist,
    };

    const isLatestEndpoint = /\/latest(\?.*)?$/.test(decoded) || /\/\d+\.\d+\.\d+(\?.*)?$/.test(decoded);
    const payload = isLatestEndpoint
      ? verObj
      : {
          name: pkgName,
          'dist-tags': { latest: version },
          versions: { [version]: verObj },
          version,
          dist,
        };

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });

  // HTTP 80 端口降级记录桩（绝不提供合法内容）
  const httpServer = http.createServer((req, res) => {
    state.httpDowngradeHits.push({ at: Date.now(), host: req.headers.host, url: req.url, method: req.method });
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('downgrade blocked by test stub');
  });

  // 可选本地 HTTP CONNECT 代理桩（记录 proxy-authorization，绝不泄露到公网）
  const proxyServer = http.createServer((req, res) => {
    state.proxyHits.push({ at: Date.now(), method: req.method, url: req.url, auth: req.headers['proxy-authorization'] || null });
    res.writeHead(405);
    res.end('CONNECT only');
  });
  proxyServer.on('connect', (req, clientSock, head) => {
    state.proxyHits.push({ at: Date.now(), method: 'CONNECT', url: req.url, auth: req.headers['proxy-authorization'] || null });
    const targetPort = Number(String(req.url || '').split(':').pop() || '443');
    if (PROTECTED_PORTS.has(targetPort)) {
      clientSock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = net.connect({ host: '127.0.0.1', port: httpsPort }, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSock);
      clientSock.pipe(upstream);
    });
    upstream.on('error', () => { try { clientSock.destroy(); } catch {} });
    clientSock.on('error', () => { try { upstream.destroy(); } catch {} });
  });

  await Promise.all([
    new Promise((r, j) => { httpsServer.once('error', j); httpsServer.listen(httpsPort, '127.0.0.1', r); }),
    new Promise((r, j) => { httpServer.once('error', j); httpServer.listen(httpPort, '127.0.0.1', r); }),
    new Promise((r, j) => { proxyServer.once('error', j); proxyServer.listen(proxyPort, '127.0.0.1', r); }),
  ]);

  return {
    binDir,
    caCertPath: ca.caCertPath,
    httpsPort,
    httpPort,
    proxyPort,
    rulesFile,
    netLogFile,
    state,
    clearLogs,
    readNetLogs,
    setChannel(name, patch) {
      state.channels[name] = { ...(state.channels[name] || {}), ...patch };
    },
    resetChannels() {
      state.channels = defaultChannelConfig(binDir);
      state.dnsHosts = {};
      state.diskFreeBytes = null;
      syncRulesFile();
      clearLogs();
    },
    setDnsHosts(map) {
      state.dnsHosts = { ...map };
      syncRulesFile();
    },
    setDiskFreeBytes(bytes) {
      state.diskFreeBytes = bytes;
      syncRulesFile();
    },
    hitsFor(channel) {
      return state.requests.filter((r) => r.channel === channel);
    },
    async close() {
      httpsServer.closeAllConnections?.();
      httpServer.closeAllConnections?.();
      proxyServer.closeAllConnections?.();
      await Promise.allSettled([
        new Promise((r) => httpsServer.close(r)),
        new Promise((r) => httpServer.close(r)),
        new Promise((r) => proxyServer.close(r)),
      ]);
      releasePort(httpsPort);
      releasePort(httpPort);
      releasePort(proxyPort);
    },
  };
}

function maybeCreateSandboxProfile(runDir, allowPorts) {
  if (process.platform !== 'darwin') return null;
  try {
    execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const lines = ['(version 1)', '(allow default)', '(deny network-outbound (remote ip "*:*"))'];
  // macOS Seatbelt 端口 deny 规则须置于 allow 之前，避免编译器误杀允许端口段内的部分端口
  for (const p of PROTECTED_PORTS) {
    lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
  }
  for (const p of allowPorts) {
    if (!PROTECTED_PORTS.has(Number(p))) {
      lines.push(`(allow network-outbound (remote ip "localhost:${p}"))`);
    }
  }
  const profile = path.join(runDir, `sandbox-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.sb`);
  fs.writeFileSync(profile, `${lines.join('\n')}\n`);
  return profile;
}

/** 在隔离目录生成真实可执行的假系统 claude */
export function installFakeSystemClaude(binDir, version = '2.1.300') {
  fs.mkdirSync(binDir, { recursive: true });
  const buf = getStubClaudeBinary(binDir, version);
  const p = path.join(binDir, 'claude');
  fs.writeFileSync(p, buf);
  fs.chmodSync(p, 0o755);
  return p;
}

/** 截获 macOS open / Linux x-terminal-emulator，避免弹出真实终端窗口并记录启动脚本 */
export function installFakeOpenInterceptor(binDir, captureDir) {
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(captureDir, { recursive: true });
  const qCaptureDir = `'${String(captureDir).replace(/'/g, "'\\''")}'`;
  const openScript = [
    '#!/bin/sh',
    `CAP_DIR=${qCaptureDir}`,
    'OUT="$CAP_DIR/args-$$.txt"',
    'idx=0',
    'for a in "$@"; do',
    '  printf "%s\\n" "$a" >> "$OUT"',
    '  if [ -f "$a" ]; then',
    '    idx=$((idx + 1))',
    '    cp "$a" "$CAP_DIR/script-$$-$idx.txt" 2>/dev/null || true',
    '  fi',
    'done',
    'exit 0',
    '',
  ].join('\n');
  for (const name of ['open', 'x-terminal-emulator', 'gnome-terminal', 'xdg-open']) {
    const f = path.join(binDir, name);
    fs.writeFileSync(f, openScript, 'utf8');
    fs.chmodSync(f, 0o755);
  }
  return captureDir;
}

/** 注入假 df 脚本，配合 rulesFile.diskFreeBytes 模拟低磁盘空间（覆盖 CLI 检测分支） */
export function installFakeDfShim(binDir, rulesFile) {
  fs.mkdirSync(binDir, { recursive: true });
  const script = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs");',
    `const rf = ${JSON.stringify(rulesFile)};`,
    'let free = null;',
    'try { const r = JSON.parse(fs.readFileSync(rf, "utf8")); if (typeof r.diskFreeBytes === "number") free = r.diskFreeBytes; } catch {}',
    'if (free === null) {',
    '  const { spawnSync } = require("node:child_process");',
    '  const res = spawnSync("/bin/df", process.argv.slice(2), { stdio: "inherit" });',
    '  process.exit(res.status ?? 0);',
    '}',
    'const kb = Math.floor(free / 1024);',
    'console.log("Filesystem 1024-blocks Used Available Capacity Mounted on");',
    'console.log(`/dev/disk9 104857600 ${Math.max(0, 104857600 - kb)} ${kb} 99% /`);',
    '',
  ].join('\n');
  const f = path.join(binDir, 'df');
  fs.writeFileSync(f, script, 'utf8');
  fs.chmodSync(f, 0o755);
  return f;
}

/** 使用 node:http 发出原始 HTTP 请求（允许伪造 Host / Origin / Sec-Fetch-Site 与非 JSON 请求体） */
export function rawRequest(baseOrOpts, method, urlPath, { body, headers = {}, host: targetHost, timeoutMs = 15_000 } = {}) {
  const u = typeof baseOrOpts === 'string' ? new URL(baseOrOpts) : null;
  const connectHost = targetHost || u?.hostname || '127.0.0.1';
  const port = Number(u?.port || baseOrOpts.port);
  return new Promise((resolve, reject) => {
    const hasBody = body !== undefined;
    const rawBody = !hasBody ? undefined : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    const reqHeaders = { Connection: 'close', ...headers };
    if (hasBody && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (rawBody !== undefined) {
      reqHeaders['Content-Length'] = Buffer.byteLength(rawBody);
    }
    const req = http.request({
      host: connectHost,
      port,
      path: urlPath,
      method,
      headers: reqHeaders,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.once('timeout', () => { req.destroy(new Error(`rawRequest timeout ${method} ${urlPath}`)); });
    req.once('error', reject);
    if (rawBody !== undefined) req.write(rawBody);
    req.end();
  });
}

/** 标准 SSE 客户端：按 event/data 帧解析并支持等待特定事件或自然关闭 */
export function openSse(baseURL, urlPath, headers = {}) {
  const u = new URL(baseURL);
  const events = [];
  const comments = [];
  const waiters = [];
  let closed = false;
  let closeResolve;
  const closedPromise = new Promise((r) => { closeResolve = r; });
  let status = null;
  let resHeaders = null;
  let headerResolve;
  let headerReject;
  const headersPromise = new Promise((res, rej) => { headerResolve = res; headerReject = rej; });

  const req = http.request({
    host: u.hostname,
    port: Number(u.port),
    path: urlPath,
    method: 'GET',
    headers: { Accept: 'text/event-stream', Connection: 'keep-alive', ...headers },
  }, (res) => {
    status = res.statusCode;
    resHeaders = res.headers;
    headerResolve({ status, headers: resHeaders });

    let buf = '';
    let curEvent = 'message';
    let curData = [];

    const flushFrame = () => {
      if (curData.length === 0) { curEvent = 'message'; return; }
      const raw = curData.join('\n');
      let data = raw;
      try { data = JSON.parse(raw); } catch { /* plain text */ }
      const item = { event: curEvent, data, raw, at: Date.now() };
      events.push(item);
      curEvent = 'message';
      curData = [];
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].pred(item)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(item);
        }
      }
    };

    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        let line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          flushFrame();
        } else if (line.startsWith(':')) {
          comments.push(line);
        } else if (line.startsWith('event:')) {
          curEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          curData.push(line.slice(5).trimStart());
        }
      }
    });
    res.on('end', () => {
      if (buf.length > 0 && buf.startsWith('data:')) curData.push(buf.slice(5).trimStart());
      flushFrame();
      closed = true;
      for (const w of waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error(`SSE 连接已关闭，未等到目标事件（已收 ${events.length} 帧）`));
      }
      closeResolve();
    });
    res.on('error', () => {
      closed = true;
      closeResolve();
    });
  });

  req.once('error', (err) => {
    headerReject(err);
    closed = true;
    closeResolve();
  });
  req.end();

  return {
    events,
    comments,
    headersPromise,
    closedPromise,
    isClosed: () => closed,
    waitForEvent(nameOrPred, timeoutMs = 20_000) {
      const pred = typeof nameOrPred === 'function' ? nameOrPred : (e) => e.event === nameOrPred;
      const existing = events.find(pred);
      if (existing) return Promise.resolve(existing);
      if (closed) return Promise.reject(new Error(`SSE 已关闭且未收到事件（已收: ${events.map((e) => e.event).join(',')}）`));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error(`等待 SSE 事件超时 (${timeoutMs}ms)，已收: ${events.map((e) => e.event).join(',')}`));
        }, timeoutMs);
        waiters.push({ pred, resolve, reject, timer });
      });
    },
    waitForClose(timeoutMs = 10_000) {
      if (closed) return Promise.resolve(true);
      return Promise.race([
        closedPromise.then(() => true),
        sleep(timeoutMs).then(() => false),
      ]);
    },
    close() {
      try { req.destroy(); } catch { /* ignore */ }
      closed = true;
      closeResolve();
    },
  };
}

/**
 * 启动完全隔离的真实 server/index.js 子进程（端口 6771–6799）。
 */
export async function startIsolatedServer({
  tag = 'srv',
  existingRunDir = null,
  stub = null,
  host = '127.0.0.1',
  extraEnv = {},
  fakePathDirs = [],
  includeSystemPath = true,
  withDfShim = false,
} = {}) {
  const ownsDir = !existingRunDir;
  const runDir = existingRunDir || makeRunDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const port = await findFreePort();
  const oaProxyPort = await findFreePort();
  const anProxyPort = await findFreePort();
  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');

  const pathParts = [...fakePathDirs];
  if (withDfShim && stub) {
    const dfDir = path.join(runDir, 'df-shim');
    installFakeDfShim(dfDir, stub.rulesFile);
    pathParts.push(dfDir);
  }
  if (includeSystemPath) {
    pathParts.push('/usr/bin', '/bin', '/usr/sbin', '/sbin');
  } else {
    // 最小系统工具目录（剔除用户级 claude CLI 所在路径，避免污染空 CLI 场景）
    pathParts.push('/usr/bin', '/bin');
  }

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|host|port|tunnel_hostname|node_tls_reject_unauthorized|node_extra_ca_certs)/i.test(k)) {
      delete env[k];
    }
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PATH: pathParts.join(path.delimiter),
    PORT: String(port),
    HOST: host,
    OPENAI_PROXY_PORT: String(oaProxyPort),
    ANTHROPIC_PROXY_PORT: String(anProxyPort),
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    ...extraEnv,
  });

  const nodeArgs = [];
  const allowPorts = [port, oaProxyPort, anProxyPort];
  if (stub) {
    env.NODE_EXTRA_CA_CERTS = stub.caCertPath;
    env.R327_HTTPS_STUB_PORT = String(stub.httpsPort);
    env.R327_HTTP_STUB_PORT = String(stub.httpPort);
    env.R327_RULES_FILE = stub.rulesFile;
    env.R327_NET_LOG_FILE = stub.netLogFile;
    allowPorts.push(stub.httpsPort, stub.httpPort, stub.proxyPort);
    nodeArgs.push('--import', pathToFileURL(PRELOAD_PATH).href);
  }
  nodeArgs.push(SERVER_ENTRY);

  const sbProfile = maybeCreateSandboxProfile(runDir, allowPorts);
  const cmd = sbProfile ? '/usr/bin/sandbox-exec' : process.execPath;
  const args = sbProfile ? ['-f', sbProfile, process.execPath, ...nodeArgs] : nodeArgs;

  const child = spawn(cmd, args, {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
  });
  recordPid(`server-${port}`, child.pid);

  const baseURL = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const r = await rawRequest(baseURL, 'GET', '/api/health', { timeoutMs: 1000 });
      if (r.status === 200) { ready = true; break; }
    } catch { /* retry */ }
    await sleep(120);
  }
  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-1500); } catch { /* ignore */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    removePid(child.pid);
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    releasePort(port);
    releasePort(oaProxyPort);
    releasePort(anProxyPort);
    if (ownsDir) rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (:${port}): ${tail}`);
  }

  const isChildExited = () => child.exitCode !== null || child.signalCode !== null;
  let resourcesReleased = false;
  function releaseResources(cleanupDir) {
    if (!resourcesReleased) {
      resourcesReleased = true;
      removePid(child.pid);
      try { fs.closeSync(logFd); } catch { /* ignore */ }
      releasePort(port);
      releasePort(oaProxyPort);
      releasePort(anProxyPort);
    }
    if (cleanupDir) rmDirSafe(runDir);
  }

  return {
    runDir,
    home,
    tmpDir,
    port,
    oaProxyPort,
    anProxyPort,
    baseURL,
    logPath,
    pid: child.pid,
    api(method, urlPath, body, opts = {}) {
      return rawRequest(baseURL, method, urlPath, { body, ...opts });
    },
    sse(urlPath, headers = {}) {
      return openSse(baseURL, urlPath, headers);
    },
    readLogs() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
    },
    async killNow({ cleanupDir = false } = {}) {
      if (!isChildExited()) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        const end = Date.now() + 3000;
        while (!isChildExited() && Date.now() < end) await sleep(40);
      }
      releaseResources(cleanupDir);
    },
    async stop({ cleanupDir = ownsDir } = {}) {
      if (!isChildExited()) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        const end = Date.now() + 3000;
        while (!isChildExited() && Date.now() < end) await sleep(60);
        if (!isChildExited()) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
      releaseResources(cleanupDir);
    },
  };
}

/** 递归收集目录中匹配正则的文件路径 */
export function findFilesRecursive(rootDir, pred) {
  const hits = [];
  if (!rootDir || !fs.existsSync(rootDir)) return hits;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (pred(full, e)) hits.push(full);
      if (e.isDirectory() && !e.isSymbolicLink()) walk(full);
    }
  };
  walk(rootDir);
  return hits;
}
