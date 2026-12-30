// r360-mcp-installer-hardening 纯黑盒验收公共脚手架（零项目内部模块导入，零内部层 Mock）
// 端口硬隔离：动态探测 6801–6859，硬拒受保护端口 {6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}
// 临时目录隔离：统一位于 /private/var/tmp/cgui-r360-*（非 macOS 回落 os.tmpdir()）
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(SUITE_DIR, '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const PREPARE_CLI = path.join(WORKTREE, 'scripts', 'prepare-bundled-runtime.mjs');
export const FAKE_CLAUDE_SCRIPT = path.join(__dirname, 'fake-claude.mjs');
export const FAKE_CF_SCRIPT = path.join(__dirname, 'fake-cloudflared.mjs');
export const STDIO_MCP_SCRIPT = path.join(__dirname, 'stdio-mcp-server.mjs');

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';
export const HOST_TARGET = `${process.platform}-${process.arch}`;

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
export const PORT_MIN = 6861;
export const PORT_MAX = 6899;

const allocatedPorts = new Set();
const activeChildPids = new Set();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

process.on('exit', () => {
  for (const pid of activeChildPids) {
    if (!IS_WIN) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
});

export function recordPid(name, pid) {
  if (!pid) return;
  activeChildPids.add(pid);
  const pf = process.env.R360_PIDFILE;
  if (pf) {
    try { fs.appendFileSync(pf, `${name} ${pid}\n`); } catch { /* ignore */ }
  }
}

export function assertNotProtectedPort(port, label = 'port') {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 非法端口 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 硬拒绝受保护端口 ${n}`);
  return n;
}

export async function findFreePort(host = '127.0.0.1') {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!PROTECTED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
  }
  const start = candidates.length ? Math.floor(Math.random() * candidates.length) : 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const port = candidates[(start + i) % candidates.length];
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
  throw new Error(`端口段 ${PORT_MIN}–${PORT_MAX} 无可用空闲端口`);
}

export function releasePort(port) {
  allocatedPorts.delete(Number(port));
}

export function makeTempDir(tag = 'run') {
  const rootEnv = process.env.R360_RUN_ROOT;
  const base = (rootEnv && fs.existsSync(rootEnv))
    ? rootEnv
    : (fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir()));
  return fs.realpathSync(fs.mkdtempSync(path.join(base, `cgui-r360-${tag}-`)));
}

export function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch { /* ignore */ }
}

export function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  return filePath;
}

export function readJsonSafe(filePath, fallback = null) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

export function snapshotTree(rootDir) {
  const map = new Map();
  if (!fs.existsSync(rootDir)) return map;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (ent.isSymbolicLink()) {
        map.set(rel, `symlink:${fs.readlinkSync(full)}`);
      } else if (ent.isDirectory()) {
        map.set(rel, 'dir');
        walk(full);
      } else {
        const st = fs.lstatSync(full);
        const hash = sha256Hex(fs.readFileSync(full));
        map.set(rel, `file:${st.size}:${(st.mode & 0o111) !== 0}:${hash}`);
      }
    }
  };
  walk(rootDir);
  return new Map([...map.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

/** 克隆或拷贝当前宿主 node 二进制（及 macOS Homebrew 动态链接的 ../lib/libnode*.dylib）到隔离随包目录 */
export function cloneNodeBinary(destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const src = fs.realpathSync(process.execPath);
  const copyOne = (from, to, execMode = false) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (IS_MAC) {
      const r = spawnSync('/bin/cp', ['-c', from, to], { stdio: 'ignore' });
      if (r.status === 0 && fs.existsSync(to)) {
        if (execMode) fs.chmodSync(to, 0o755);
        return;
      }
    }
    fs.copyFileSync(from, to);
    if (execMode && !IS_WIN) fs.chmodSync(to, 0o755);
  };
  copyOne(src, destPath, true);
  // 若宿主 node 动态链接 @rpath/libnode.*.dylib（如 Homebrew Node），一并克隆到相对 ../lib 目录
  const srcLibDir = path.resolve(path.dirname(src), '..', 'lib');
  if (fs.existsSync(srcLibDir)) {
    const destLibDir = path.resolve(path.dirname(destPath), '..', 'lib');
    for (const ent of fs.readdirSync(srcLibDir)) {
      if (/^libnode.*\.(dylib|so(\.\d+)*)$/i.test(ent)) {
        copyOne(path.join(srcLibDir, ent), path.join(destLibDir, ent), false);
      }
    }
  }
  return destPath;
}

// ============================================================================
// POSIX ustar tar.gz 夹具构造器与随包运行时 CLI 调用器（供 T01–T04）
// ============================================================================

function buildUstarHeader({ name, mode = 0o755, size = 0, typeflag = '0', linkname = '' }) {
  const buf = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, 'utf8');
  if (nameBuf.length > 100) throw new Error(`ustar name > 100 bytes: ${name}`);
  nameBuf.copy(buf, 0);
  buf.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'ascii');
  buf.write('0000000\0', 108, 'ascii');
  buf.write('0000000\0', 116, 'ascii');
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  buf.write('00000000000\0', 136, 'ascii');
  buf.fill(0x20, 148, 156);
  buf.write(typeflag, 156, 'ascii');
  if (linkname) {
    const linkBuf = Buffer.from(linkname, 'utf8');
    if (linkBuf.length > 100) throw new Error(`ustar linkname > 100 bytes: ${linkname}`);
    linkBuf.copy(buf, 157);
  }
  buf.write('ustar\0', 257, 'ascii');
  buf.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += buf[i];
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return buf;
}

export function buildTarGz(entries) {
  const chunks = [];
  for (const e of entries) {
    const typeflag = e.typeflag || '0';
    const data = (typeflag === '0' || typeflag === '7') ? Buffer.from(e.content ?? '') : Buffer.alloc(0);
    chunks.push(buildUstarHeader({
      name: e.name,
      mode: e.mode ?? (typeflag === '5' ? 0o755 : typeflag === '2' ? 0o777 : 0o755),
      size: data.length,
      typeflag,
      linkname: e.linkname || '',
    }));
    if (data.length > 0) {
      chunks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

export function assertNotLoaderFailure(output, label = '') {
  const bad = /(ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module|SyntaxError:)/i;
  assert.equal(bad.test(output), false, `${label}: CLI 出现模块或语法加载失败:\n${output.slice(0, 1200)}`);
}

export function runPrepareCli(args = [], { env = {}, cwd = WORKTREE, timeoutMs = 30_000 } = {}) {
  assert.equal(fs.existsSync(PREPARE_CLI), true, `缺少对外 CLI 入口: ${PREPARE_CLI}`);
  const mergedEnv = { ...process.env };
  for (const k of Object.keys(mergedEnv)) {
    if (/^(http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy)$/i.test(k)) delete mergedEnv[k];
  }
  Object.assign(mergedEnv, env);
  const res = spawnSync(process.execPath, [PREPARE_CLI, ...args], {
    cwd,
    env: mergedEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    status: res.status,
    signal: res.signal,
    error: res.error || null,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    combined: `${res.stdout || ''}\n${res.stderr || ''}`,
  };
}

/**
 * 构造一套完整的 POSIX 离线归档 + 锁文件夹具（结构对齐官方 Node/uv/rg/cloudflared 发行包）：
 * - node 归档包含 bin/node、符号链 bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js、
 *   符号链 bin/npx -> ../lib/node_modules/npm/bin/npx-cli.js、符号链 bin/corepack、
 *   CJS 形态 npm-cli.js / npx-cli.js（含 require，解引用拷贝至 ESM 目录直接跑会触发 CJS/ESM 冲突或找不到 node）
 */
export function buildFullOfflineRuntimeFixture(tmpDir) {
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const realNode = fs.realpathSync(process.execPath);

  const nodeWrapper = Buffer.from(
    `#!/bin/sh\nif [ "$1" = "--version" ] || [ "$1" = "-v" ]; then echo "v22.14.0"; exit 0; fi\nexec "${realNode}" "$@"\n`,
    'utf8',
  );

  // CJS npm-cli.js：必须由 node 在 CJS 作用域运行，若被直接解引用拷贝到 ESM 目录下会报错
  const npmCliJs = Buffer.from([
    '#!/usr/bin/env node',
    "const path = require('node:path');",
    "const args = process.argv.slice(2);",
    "if (args.includes('--version') || args.includes('-v')) {",
    "  console.log('10.9.2');",
    "  process.exit(0);",
    '}',
    "console.log('npm-ok:' + path.basename(__dirname));",
    '',
  ].join('\n'), 'utf8');

  // CJS npx-cli.js：支持 --version，以及直接执行本地命令包（验证子进程 #!/usr/bin/env node 能命中随包 bin/node）
  const npxCliJs = Buffer.from([
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { spawnSync } = require('node:child_process');",
    "const args = process.argv.slice(2);",
    "if (args.includes('--version') || args.includes('-v')) {",
    "  console.log('10.9.2');",
    "  process.exit(0);",
    '}',
    "const target = args.find((a) => !a.startsWith('-'));",
    "if (!target) { console.error('npx: missing command'); process.exit(1); }",
    "const pkgDir = path.resolve(target);",
    "const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));",
    "const binRel = typeof pkgJson.bin === 'string' ? pkgJson.bin : Object.values(pkgJson.bin || {})[0];",
    "const binPath = path.resolve(pkgDir, binRel);",
    "const r = spawnSync(binPath, args.slice(args.indexOf(target) + 1), { stdio: 'inherit', env: process.env });",
    'if (r.error) { console.error(r.error.message); process.exit(1); }',
    'process.exit(r.status ?? 1);',
    '',
  ].join('\n'), 'utf8');

  const nodeArchive = buildTarGz([
    { name: 'bin/node', content: nodeWrapper, mode: 0o755 },
    { name: 'lib/node_modules/npm/package.json', content: Buffer.from('{"name":"npm","version":"10.9.2"}\n'), mode: 0o644 },
    { name: 'lib/node_modules/npm/bin/npm-cli.js', content: npmCliJs, mode: 0o755 },
    { name: 'lib/node_modules/npm/bin/npx-cli.js', content: npxCliJs, mode: 0o755 },
    { name: 'lib/node_modules/corepack/dist/corepack.js', content: Buffer.from('#!/usr/bin/env node\nconsole.log("corepack");\n'), mode: 0o755 },
    { name: 'bin/npm', typeflag: '2', linkname: '../lib/node_modules/npm/bin/npm-cli.js' },
    { name: 'bin/npx', typeflag: '2', linkname: '../lib/node_modules/npm/bin/npx-cli.js' },
    { name: 'bin/corepack', typeflag: '2', linkname: '../lib/node_modules/corepack/dist/corepack.js' },
    { name: 'licenses/node-LICENSE', content: Buffer.from('MIT License\n'), mode: 0o644 },
  ]);

  const uvArchive = buildTarGz([
    { name: 'bin/uv', content: Buffer.from('#!/bin/sh\necho "uv 0.6.10"\n'), mode: 0o755 },
    { name: 'bin/uvx', content: Buffer.from('#!/bin/sh\necho "uvx 0.6.10"\n'), mode: 0o755 },
    { name: 'licenses/uv-LICENSE', content: Buffer.from('MIT/Apache-2.0\n'), mode: 0o644 },
  ]);

  const rgArchive = buildTarGz([
    { name: 'bin/rg', content: Buffer.from('#!/bin/sh\necho "ripgrep 14.1.1"\n'), mode: 0o755 },
    { name: 'licenses/rg-LICENSE', content: Buffer.from('MIT License\n'), mode: 0o644 },
  ]);

  const cfArchive = buildTarGz([
    { name: 'bin/cloudflared', content: Buffer.from('#!/bin/sh\necho "cloudflared version 2026.2.1"\n'), mode: 0o755 },
    { name: 'licenses/cloudflared-LICENSE', content: Buffer.from('Apache-2.0\n'), mode: 0o644 },
  ]);

  fs.writeFileSync(path.join(cacheDir, 'node.tar.gz'), nodeArchive);
  fs.writeFileSync(path.join(cacheDir, 'uv.tar.gz'), uvArchive);
  fs.writeFileSync(path.join(cacheDir, 'rg.tar.gz'), rgArchive);
  fs.writeFileSync(path.join(cacheDir, 'cloudflared.tar.gz'), cfArchive);

  const lockFile = writeJson(path.join(tmpDir, 'runtime.lock.json'), {
    version: 1,
    targets: {
      [HOST_TARGET]: {
        node: {
          version: '22.14.0',
          license: 'MIT',
          url: 'https://127.0.0.1:1/node.tar.gz',
          mirrors: [],
          sha256: sha256Hex(nodeArchive),
          archiveType: 'tar.gz',
          maxBytes: 50 * 1024 * 1024,
          maxExtractedBytes: 100 * 1024 * 1024,
          maxEntries: 500,
          requiredFiles: [
            'bin/node',
            'bin/npm',
            'bin/npx',
            'lib/node_modules/npm/bin/npm-cli.js',
            'lib/node_modules/npm/bin/npx-cli.js',
            'licenses/node-LICENSE',
          ],
          emulated: false,
        },
        uv: {
          version: '0.6.10',
          license: 'MIT',
          url: 'https://127.0.0.1:1/uv.tar.gz',
          mirrors: [],
          sha256: sha256Hex(uvArchive),
          archiveType: 'tar.gz',
          maxBytes: 50 * 1024 * 1024,
          maxExtractedBytes: 100 * 1024 * 1024,
          maxEntries: 500,
          requiredFiles: ['bin/uv', 'bin/uvx', 'licenses/uv-LICENSE'],
          emulated: false,
        },
        rg: {
          version: '14.1.1',
          license: 'MIT',
          url: 'https://127.0.0.1:1/rg.tar.gz',
          mirrors: [],
          sha256: sha256Hex(rgArchive),
          archiveType: 'tar.gz',
          maxBytes: 50 * 1024 * 1024,
          maxExtractedBytes: 100 * 1024 * 1024,
          maxEntries: 500,
          requiredFiles: ['bin/rg', 'licenses/rg-LICENSE'],
          emulated: false,
        },
        cloudflared: {
          version: '2026.2.1',
          license: 'Apache-2.0',
          url: 'https://127.0.0.1:1/cloudflared.tar.gz',
          mirrors: [],
          sha256: sha256Hex(cfArchive),
          archiveType: 'tar.gz',
          maxBytes: 50 * 1024 * 1024,
          maxExtractedBytes: 100 * 1024 * 1024,
          maxEntries: 500,
          requiredFiles: ['bin/cloudflared', 'licenses/cloudflared-LICENSE'],
          emulated: false,
        },
      },
    },
  });

  return { cacheDir, lockFile };
}

// ============================================================================
// 本地探测桩：HTTP 服务、非 HTTP 二进制服务、普通 Web 站点、真实 HTTP 代理
// ============================================================================

export async function startLocalHttpStub(handler, { port = 0 } = {}) {
  if (port !== 0) assertNotProtectedPort(port, 'localHttpStub');
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch { /* non-JSON */ }
      const rec = { method: req.method, url: req.url, headers: { ...req.headers }, raw, body };
      requests.push(rec);
      handler(req, res, rec);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const actualPort = server.address().port;
  return {
    port: actualPort,
    base: `http://127.0.0.1:${actualPort}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

/** 启动非 HTTP 二进制 TCP 端口监听（用于行为 17 验证代理扫描绝不误认非 HTTP 服务） */
export async function startBinaryTcpServer(port) {
  assertNotProtectedPort(port, 'binaryTcpServer');
  const server = net.createServer((sock) => {
    try { sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0xff, 0xfe, 0x10, 0x20])); } catch { /* ignore */ }
    sock.on('data', () => {
      try { sock.end(Buffer.from([0x00, 0xff, 0xde, 0xad])); } catch { /* ignore */ }
    });
    sock.on('error', () => {});
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    close: async () => {
      await new Promise((r) => server.close(() => r()));
    },
  };
}

/** 启动普通本地 HTTP Web 站点（拒绝 CONNECT，GET 返回普通 HTML 网页，绝非代理） */
export async function startPlainWebServer(port) {
  assertNotProtectedPort(port, 'plainWebServer');
  const server = http.createServer((req, res) => {
    if (req.method === 'CONNECT') {
      res.writeHead(405, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end('Method Not Allowed');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
    res.end('<!doctype html><html><body><h1>Plain Local Web App</h1></body></html>');
  });
  server.on('connect', (_req, sock) => {
    try {
      sock.write('HTTP/1.1 405 Method Not Allowed\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nMethod Not Allowed');
      sock.end();
    } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

/** 启动可控本地 HTTP 代理（支持 CONNECT 与绝对 URL 代理请求，可校验可选 Proxy-Authorization） */
export async function startLocalHttpProxy({ port = 0, requiredAuth = null } = {}) {
  if (port !== 0) assertNotProtectedPort(port, 'localHttpProxy');
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    if (requiredAuth) {
      const expected = `Basic ${Buffer.from(requiredAuth).toString('base64')}`;
      if (req.headers['proxy-authorization'] !== expected) {
        res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="r360-proxy"', Connection: 'close' });
        res.end('Proxy Authentication Required');
        return;
      }
    }
    // 标准代理绝对 URL 请求返回 200（对本地端口则透明转发，对外网探测返回 200 离线代理响应）
    if (/^https?:\/\//i.test(req.url || '')) {
      try {
        const target = new URL(req.url);
        if (['127.0.0.1', 'localhost'].includes(target.hostname) && !PROTECTED_PORTS.has(Number(target.port))) {
          const up = http.request({
            host: target.hostname,
            port: Number(target.port || 80),
            method: req.method,
            path: `${target.pathname}${target.search}`,
            headers: { ...req.headers, host: target.host },
          }, (upRes) => {
            res.writeHead(upRes.statusCode || 200, { ...upRes.headers, Via: '1.1 r360-proxy' });
            upRes.pipe(res);
          });
          up.on('error', () => {
            if (!res.headersSent) res.writeHead(502, { Via: '1.1 r360-proxy' });
            res.end('Bad Gateway');
          });
          req.pipe(up);
          return;
        }
      } catch { /* fallback */ }
      res.writeHead(200, { 'Content-Type': 'text/plain', Via: '1.1 r360-proxy', Connection: 'close' });
      res.end('r360-proxy-ok');
      return;
    }
    // 非代理相对路径返回 400（真实代理拒绝直接当作普通站点访问）
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Proxy-Agent': 'r360-proxy', Connection: 'close' });
    res.end('Proxy requests only');
  });

  server.on('connect', (req, clientSocket, head) => {
    hits.push({ method: 'CONNECT', url: req.url, headers: { ...req.headers } });
    if (requiredAuth) {
      const expected = `Basic ${Buffer.from(requiredAuth).toString('base64')}`;
      if (req.headers['proxy-authorization'] !== expected) {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="r360-proxy"\r\nConnection: close\r\n\r\n');
        clientSocket.end();
        return;
      }
    }
    const [host, rawPort] = String(req.url || '').split(':');
    const targetPort = Number(rawPort || 443);
    if (['127.0.0.1', 'localhost'].includes(host) && Number.isInteger(targetPort) && !PROTECTED_PORTS.has(targetPort)) {
      const up = net.connect(targetPort, host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: r360-proxy\r\n\r\n');
        if (head && head.length) up.write(head);
        up.pipe(clientSocket);
        clientSocket.pipe(up);
      });
      up.on('error', () => {
        try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); clientSocket.end(); } catch { /* ignore */ }
      });
      clientSocket.on('error', () => up.destroy());
      return;
    }
    clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: r360-proxy\r\n\r\n');
    clientSocket.on('error', () => {});
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const actualPort = server.address().port;
  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    hits,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

export async function isPortFree(port) {
  if (PROTECTED_PORTS.has(port)) return false;
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

// ============================================================================
// 原始 HTTP / 隧道边缘代理工具（用于 T25 公网受限门禁验收）
// ============================================================================

export function tunnelHeaders(hostname, {
  cfIp = '203.0.113.60',
  visitorScheme = 'https',
  origin = `https://${hostname}`,
  cookie = null,
  extra = {},
} = {}) {
  const h = {
    Host: hostname,
    'CF-Ray': `r360-${crypto.randomBytes(4).toString('hex')}-HKG`,
    'CF-Connecting-IP': cfIp,
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  };
  if (visitorScheme !== null) h['CF-Visitor'] = JSON.stringify({ scheme: visitorScheme });
  if (origin !== null) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  return { ...h, ...extra };
}

export function httpRaw(port, {
  target = '127.0.0.1',
  method = 'GET',
  path: reqPath = '/',
  body,
  headers = {},
  timeoutMs = 20_000,
} = {}) {
  assertNotProtectedPort(port, 'httpRaw 目标端口');
  const payload = body === undefined
    ? null
    : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const reqHeaders = { Connection: 'close', ...headers };
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payload.length);
    }
    if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    const req = http.request({ host: target, port, agent: false, method, path: reqPath, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
      });
      res.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy(new Error(`HTTP ${method} ${reqPath} 超时`));
        reject(new Error(`HTTP ${method} ${reqPath} 超时`));
      }
    }, timeoutMs);
    req.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    if (payload !== null) req.end(payload);
    else req.end();
  });
}

export function parseAuthCookie(headers) {
  const raw = headers?.['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const line = list.find((c) => /cgui_token=|cgui_session=|session=/i.test(c)) || list[0] || '';
  if (!line) return null;
  const first = line.split(';')[0] || '';
  return first.includes('=') ? first.trim() : null;
}

export async function startTunnelEdgeProxy(serverPort, tunnelHost, { cfIp = '203.0.113.60', cookie } = {}) {
  assertNotProtectedPort(serverPort, 'edge proxy upstream');
  const proxyPort = await findFreePort('127.0.0.1');
  const activeSockets = new Set();
  let closing = false;
  const track = (s) => {
    if (!s) return;
    activeSockets.add(s);
    const rm = () => activeSockets.delete(s);
    s.once('close', rm);
    s.once('error', rm);
  };

  const server = http.createServer((req, res) => {
    if (closing) { if (!res.headersSent) res.writeHead(503); res.end(); return; }
    const fwdHeaders = { ...req.headers };
    fwdHeaders.host = tunnelHost;
    fwdHeaders['cf-ray'] = `r360-edge-${crypto.randomBytes(3).toString('hex')}-HKG`;
    fwdHeaders['cf-connecting-ip'] = cfIp;
    fwdHeaders['cf-visitor'] = JSON.stringify({ scheme: 'https' });
    if (fwdHeaders.origin) fwdHeaders.origin = `https://${tunnelHost}`;
    if (fwdHeaders.referer) fwdHeaders.referer = `https://${tunnelHost}/`;
    if (cookie) fwdHeaders.cookie = fwdHeaders.cookie ? `${cookie}; ${fwdHeaders.cookie}` : cookie;
    const up = http.request({ host: '127.0.0.1', port: serverPort, method: req.method, path: req.url, headers: fwdHeaders }, (upRes) => {
      const respHeaders = { ...upRes.headers };
      delete respHeaders['content-security-policy'];
      res.writeHead(upRes.statusCode || 502, respHeaders);
      upRes.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.on('aborted', () => up.destroy());
    req.pipe(up);
  });
  server.on('connection', (s) => { if (closing) s.destroy(); else track(s); });
  server.on('upgrade', (req, clientSocket, head) => {
    if (closing) { clientSocket.destroy(); return; }
    track(clientSocket);
    const upSocket = net.connect(serverPort, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      const hdrs = { ...req.headers, host: tunnelHost, origin: `https://${tunnelHost}` };
      hdrs['cf-ray'] = `r360-ws-${crypto.randomBytes(3).toString('hex')}-HKG`;
      hdrs['cf-connecting-ip'] = cfIp;
      hdrs['cf-visitor'] = JSON.stringify({ scheme: 'https' });
      if (cookie) hdrs.cookie = hdrs.cookie ? `${cookie}; ${hdrs.cookie}` : cookie;
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      }
      upSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upSocket.write(head);
      upSocket.pipe(clientSocket);
      clientSocket.pipe(upSocket);
    });
    track(upSocket);
    upSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upSocket.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(proxyPort, '127.0.0.1', resolve);
  });
  return {
    port: proxyPort,
    base: `http://127.0.0.1:${proxyPort}`,
    async close() {
      closing = true;
      for (const s of [...activeSockets]) { try { s.destroy(); } catch { /* ignore */ } }
      activeSockets.clear();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
      releasePort(proxyPort);
    },
  };
}

// ============================================================================
// 隔离后端启动器（支持自定义 Node 入口、自定义 PATH、macOS sandbox-exec 端口隔离）
// ============================================================================

function shellSingleQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

export function writeToolShim(dir, baseName, targetScript, shimEnv = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    const envLines = Object.entries(shimEnv)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `set "${k}=${String(v)}"`);
    fs.writeFileSync(cmdPath, `@echo off\r\n${envLines.join('\r\n')}\r\n"${process.execPath}" "${targetScript}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const dest = path.join(dir, baseName);
  const lines = ['#!/bin/sh'];
  for (const [k, v] of Object.entries(shimEnv)) {
    if (v === undefined || v === null || v === '') continue;
    lines.push(`export ${k}=${shellSingleQuote(v)}`);
  }
  lines.push(`exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(targetScript)} "$@"`);
  fs.writeFileSync(dest, `${lines.join('\n')}\n`, { mode: 0o755 });
  fs.chmodSync(dest, 0o755);
  return dest;
}

/** 写入空系统代理 scutil 桩（防止宿主机系统代理干扰隔离测试进程） */
function writeEmptyScutilShim(dir) {
  if (!IS_MAC) return null;
  const dest = path.join(dir, 'scutil');
  fs.writeFileSync(dest, '#!/bin/sh\necho "<dictionary> {"\necho "}"\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(dest, 0o755);
  return dest;
}

let sandboxAvailableCache = null;
let sandboxFileTestExistenceCache = null;
function isSandboxExecAvailable() {
  if (!IS_MAC || !fs.existsSync('/usr/bin/sandbox-exec')) return false;
  if (sandboxAvailableCache !== null) return sandboxAvailableCache;
  try {
    const r = spawnSync('/usr/bin/sandbox-exec', [
      '-p', '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))',
      process.execPath, '-e', 'process.exit(0)',
    ], { stdio: 'ignore', timeout: 5000 });
    sandboxAvailableCache = r.status === 0;
  } catch {
    sandboxAvailableCache = false;
  }
  return sandboxAvailableCache;
}

function supportsSandboxFileTestExistence() {
  if (!isSandboxExecAvailable()) return false;
  if (sandboxFileTestExistenceCache !== null) return sandboxFileTestExistenceCache;
  try {
    const r = spawnSync('/usr/bin/sandbox-exec', [
      '-p', '(version 1)(allow default)(deny file-test-existence (with errno ENOENT) (literal "/__r360_nonexistent__"))',
      process.execPath, '-e', 'process.exit(0)',
    ], { stdio: 'ignore', timeout: 5000 });
    sandboxFileTestExistenceCache = r.status === 0;
  } catch {
    sandboxFileTestExistenceCache = false;
  }
  return sandboxFileTestExistenceCache;
}

function escapeSandboxLiteral(p) {
  return String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isPathInside(target, root) {
  if (!target || !root) return false;
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function collectHostUvPaths(excludeRoots = []) {
  const realExcludes = [];
  for (const r of excludeRoots) {
    if (!r) continue;
    realExcludes.push(path.resolve(r));
    try { realExcludes.push(fs.realpathSync(r)); } catch { /* ignore */ }
  }
  const hostHome = os.homedir();
  const dirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/opt/local/bin',
    '/usr/bin',
  ];
  if (hostHome) {
    dirs.push(
      path.join(hostHome, '.local', 'bin'),
      path.join(hostHome, '.cargo', 'bin'),
      path.join(hostHome, '.pyenv', 'shims'),
      path.join(hostHome, '.asdf', 'shims'),
      path.join(hostHome, '.mise', 'shims'),
    );
  }
  const targets = new Set();
  const maybeAdd = (p) => {
    if (!p || !path.isAbsolute(p)) return;
    if (realExcludes.some((ex) => isPathInside(p, ex))) return;
    targets.add(p);
  };
  for (const dir of dirs) {
    for (const bin of ['uv', 'uvx']) {
      const full = path.join(dir, bin);
      maybeAdd(full);
      try {
        maybeAdd(fs.realpathSync(full));
      } catch { /* not present on host */ }
    }
  }
  return [...targets];
}

function createSandboxProfile(runDir, allowPorts, { isolateNetwork = true, hideHostUv = false, excludeUvRoots = [] } = {}) {
  if (!isSandboxExecAvailable()) return null;
  if (!isolateNetwork && !hideHostUv) return null;
  const lines = ['(version 1)', '(allow default)'];
  if (isolateNetwork) {
    lines.push('(deny network-outbound (remote ip "*:*"))');
    for (const p of PROTECTED_PORTS) {
      lines.push(`(deny network-outbound (remote ip "*:${p}"))`);
    }
    for (const p of allowPorts) {
      const n = Number(p);
      if (Number.isInteger(n) && n > 0 && !PROTECTED_PORTS.has(n)) {
        lines.push(`(allow network-outbound (remote ip "localhost:${n}"))`);
      }
    }
  }
  if (hideHostUv) {
    const hasFileTestExistence = supportsSandboxFileTestExistence();
    const uvPaths = collectHostUvPaths([
      runDir,
      '/private/var/tmp',
      os.tmpdir(),
      process.env.R360_RUN_ROOT || '',
      ...excludeUvRoots,
    ]);
    for (const uvPath of uvPaths) {
      const lit = escapeSandboxLiteral(uvPath);
      if (hasFileTestExistence) {
        lines.push(`(deny file-test-existence (with errno ENOENT) (literal "${lit}"))`);
      }
      lines.push(`(deny file-read-metadata (with errno ENOENT) (literal "${lit}"))`);
      lines.push(`(deny file-read* (with errno ENOENT) (literal "${lit}"))`);
      lines.push(`(deny process-exec (with errno ENOENT) (literal "${lit}"))`);
    }
  }
  const profile = path.join(runDir, `sandbox-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.sb`);
  fs.writeFileSync(profile, `${lines.join('\n')}\n`, 'utf8');
  return profile;
}

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 80) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve().then(() => fn()).catch(() => null);
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

export async function startIsolatedServer({
  tag = 'srv',
  nodeExecPath = process.execPath,
  enableFakeCloudflared = true,
  initialSettings = null,
  initialMcpServers = null,
  initialPrefs = null,
  cliConfig = null,
  extraPathDirs = [],
  includeSystemPath = true,
  isolateNetwork = false,
  hideHostUv = false,
  sandboxAllowPorts = [],
  extraEnv = {},
  mockEmptyScutil = false,
} = {}) {
  const runDir = makeTempDir(tag);
  const home = path.join(runDir, 'home');
  const tmpDir = path.join(runDir, 'tmp');
  const ctl = path.join(runDir, 'ctl');
  const fakebin = path.join(runDir, 'fakebin');
  const wsRoot = path.join(runDir, 'workspaces');
  const cfStatePath = path.join(ctl, 'fake-cf-state.json');

  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(ctl, { recursive: true });
  fs.mkdirSync(fakebin, { recursive: true });
  fs.mkdirSync(wsRoot, { recursive: true });

  let pkgVer = '0.0.0';
  try { pkgVer = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version || pkgVer; } catch { /* ignore */ }
  writeJson(path.join(home, '.claude-gui', 'prefs.json'), { releaseNotesSeen: pkgVer, ...(initialPrefs || {}) });
  fs.writeFileSync(path.join(home, '.claude-gui', 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  writeJson(path.join(home, '.claude', 'settings.json'), initialSettings || { model: 'claude-sonnet-4-6', env: {} });
  writeJson(path.join(home, '.claude.json'), {
    hasCompletedOnboarding: true,
    mcpServers: initialMcpServers || {},
    projects: {},
  });
  if (cliConfig) writeJson(path.join(ctl, 'config.json'), cliConfig);

  const cliShim = writeToolShim(fakebin, 'claude', FAKE_CLAUDE_SCRIPT, {
    R360_CTL_DIR: ctl,
    ...(process.env.R360_PIDFILE ? { R360_PIDFILE: process.env.R360_PIDFILE } : {}),
  });
  writeJson(path.join(home, '.claude-gui', 'claude-bin.json'), { path: cliShim });

  if (enableFakeCloudflared) {
    writeJson(cfStatePath, { mode: 'quick-ok' });
    writeToolShim(fakebin, 'cloudflared', FAKE_CF_SCRIPT, {
      R360_FAKE_CF_STATE: cfStatePath,
      ...(process.env.R360_PIDFILE ? { R360_PIDFILE: process.env.R360_PIDFILE } : {}),
    });
  }
  if (mockEmptyScutil) {
    writeEmptyScutilShim(fakebin);
  }

  const port = await findFreePort();
  const oaPort = await findFreePort();
  const anPort = await findFreePort();
  const gmPort = await findFreePort();
  const logPath = path.join(runDir, `server-${port}.log`);
  const logFd = fs.openSync(logPath, 'a');

  const env = { ...process.env };
  const inheritedPath = env.PATH || env.Path || '';
  for (const k of Object.keys(env)) {
    if (/^(path|anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|npm_config_|uv_|pip_|cgui_|ccgui_|openai_api_key|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port|tunnel_hostname|tunnel_token)/i.test(k)) {
      delete env[k];
    }
  }

  const pathParts = [...extraPathDirs, fakebin];
  if (includeSystemPath) {
    pathParts.push(inheritedPath || '/usr/bin:/bin');
  } else {
    pathParts.push('/usr/bin', '/bin');
  }

  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CU_TEST_HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PATH: pathParts.filter(Boolean).join(path.delimiter),
    PORT: String(port),
    HOST: '127.0.0.1',
    OPENAI_PROXY_PORT: String(oaPort),
    ANTHROPIC_PROXY_PORT: String(anPort),
    CGUI_GEMINI_PROXY_PORT: String(gmPort),
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
    CGUI_NO_OPEN: '1',
    DISABLE_AUTOUPDATER: '1',
    R360_CTL_DIR: ctl,
    ...extraEnv,
  });

  const sbAllow = [port, oaPort, anPort, gmPort, ...sandboxAllowPorts];
  const sbProfile = (isolateNetwork || hideHostUv)
    ? createSandboxProfile(runDir, sbAllow, {
      isolateNetwork,
      hideHostUv,
      excludeUvRoots: [...extraPathDirs, path.dirname(nodeExecPath)],
    })
    : null;
  const cmd = sbProfile ? '/usr/bin/sandbox-exec' : nodeExecPath;
  const args = sbProfile ? ['-f', sbProfile, nodeExecPath, SERVER_ENTRY] : [SERVER_ENTRY];

  const child = spawn(cmd, args, {
    cwd: WORKTREE,
    env,
    stdio: ['ignore', logFd, logFd],
    detached: !IS_WIN,
    windowsHide: true,
  });
  recordPid(`server-${tag}`, child.pid);
  const base = `http://127.0.0.1:${port}`;

  const ready = await waitFor(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return null;
    const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    if (child.exitCode !== null || child.signalCode !== null) return null;
    return true;
  }, 25_000, 120);

  if (!ready) {
    let tail = '';
    try { tail = fs.readFileSync(logPath, 'utf8').slice(-1800); } catch { /* ignore */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    for (const p of [port, oaPort, anPort, gmPort]) releasePort(p);
    rmDirSafe(runDir);
    throw new Error(`隔离后端启动失败 (port=${port}, exit=${child.exitCode}):\n${tail}`);
  }

  await fetch(`${base}/api/onboarding/dismiss`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'dismiss' }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => {});

  return {
    runDir,
    home,
    tmpDir,
    ctl,
    fakebin,
    wsRoot,
    port,
    base,
    claudeJsonPath: path.join(home, '.claude.json'),
    sandboxApplied: Boolean(sbProfile),

    readServerLog() {
      try { return fs.readFileSync(logPath, 'utf8'); } catch { return ''; }
    },
    readClaudeJson() {
      return readJsonSafe(path.join(home, '.claude.json'), {});
    },
    readCliLog() {
      const f = path.join(ctl, 'cli.jsonl');
      if (!fs.existsSync(f)) return [];
      return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    },
    clearCliLog() {
      try { fs.writeFileSync(path.join(ctl, 'cli.jsonl'), ''); } catch { /* ignore */ }
    },
    setCliConfig(patch) {
      const f = path.join(ctl, 'config.json');
      const cur = readJsonSafe(f, {}) || {};
      writeJson(f, { ...cur, ...patch });
    },
    async api(method, urlPath, body, { headers = {}, timeoutMs = 55_000 } = {}) {
      const reqHeaders = { ...headers };
      if (body !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        reqHeaders['content-type'] = 'application/json';
      }
      const res = await fetch(`${base}${urlPath}`, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const text = buf.toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch { /* non-JSON */ }
      return { status: res.status, headers: res.headers, buf, json, text };
    },
    async startTunnelAndLogin(accessProfile, slug, password = 'R360!TunnelGate#2026', cfIp = '203.0.113.60') {
      await this.api('POST', '/api/tunnel/password', { password, revokeExistingSessions: true });
      await this.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
      writeJson(cfStatePath, { mode: 'quick-ok', slug });
      const st = await this.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile });
      assert.equal(st.status, 200, `启动 ${accessProfile} 隧道应返 200: ${st.text}`);
      const hostname = st.json?.status?.hostname;
      assert.ok(hostname, `隧道启动须返回 hostname: ${st.text}`);
      const lg = await httpRaw(port, {
        method: 'POST',
        path: '/api/login',
        headers: tunnelHeaders(hostname, { cfIp }),
        body: { password },
      });
      assert.equal(lg.status, 200, `隧道登录应返 200: ${lg.text}`);
      const cookie = parseAuthCookie(lg.headers);
      assert.ok(cookie, '隧道登录须返回会话 Cookie');
      return {
        hostname,
        cookie,
        cfIp,
        headers: (extra = {}) => tunnelHeaders(hostname, { cfIp, cookie, extra }),
      };
    },
    async stop() {
      if (child.exitCode === null) {
        if (!IS_WIN) {
          try { process.kill(-child.pid, 'SIGTERM'); } catch { /* ignore */ }
        }
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        const end = Date.now() + 4500;
        while (child.exitCode === null && Date.now() < end) await sleep(60);
        if (child.exitCode === null) {
          if (!IS_WIN) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
          }
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
      activeChildPids.delete(child.pid);
      try { fs.closeSync(logFd); } catch { /* ignore */ }
      for (const p of [port, oaPort, anPort, gmPort]) releasePort(p);
      rmDirSafe(runDir);
    },
  };
}
