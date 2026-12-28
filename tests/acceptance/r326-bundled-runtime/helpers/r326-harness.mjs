// r326-bundled-runtime 黑盒验收公共脚手架（零项目内部模块导入）
// 1. 隔离后端严格限定在端口段 6741–6769（严禁触碰 6677/6689/6710/8788/8789/8798/8799）
// 2. 所有临时目录、归档、证书与日志统一落在 /private/var/tmp/cgui-r326-*
// 3. 纯 Node.js 手写 POSIX ustar tar / zip 夹具构造器，可精确构造各类恶意归档
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(__dirname, '..');
export const WORKTREE = path.resolve(__dirname, '..', '..', '..', '..');
export const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
export const PREPARE_CLI = path.join(WORKTREE, 'scripts', 'prepare-bundled-runtime.mjs');

export const TMP_BASE = fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : os.tmpdir();
export const PORT_MIN = 6741;
export const PORT_MAX = 6769;
const RESERVED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const allocatedPorts = new Set();
const activeChildren = new Set();

export const EXPECTED_TOOLCHAIN_KEYS = ['node', 'uv', 'rg', 'cloudflared', 'gitBash'];
export const HOST_TARGET = `${process.platform}-${process.arch}`;
export const IS_WIN = process.platform === 'win32';

process.on('exit', () => {
  for (const pid of activeChildren) {
    try {
      if (!IS_WIN) process.kill(-pid, 'SIGKILL');
      else process.kill(pid, 'SIGKILL');
    } catch {}
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
});

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function makeTempDir(tag) {
  const dir = fs.mkdtempSync(path.join(TMP_BASE, `cgui-r326-${tag}-`));
  return fs.realpathSync(dir);
}

export function removeDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    try {
      const stack = [dir];
      while (stack.length) {
        const cur = stack.pop();
        try { fs.chmodSync(cur, 0o700); } catch {}
        let entries = [];
        try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch {}
        for (const e of entries) {
          const full = path.join(cur, e.name);
          if (e.isSymbolicLink()) continue;
          if (e.isDirectory()) stack.push(full);
          else { try { fs.chmodSync(full, 0o600); } catch {} }
        }
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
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

export function assertPrepareCliExists() {
  assert.equal(
    fs.existsSync(PREPARE_CLI),
    true,
    `缺少对外 CLI 入口 scripts/prepare-bundled-runtime.mjs（预期路径: ${PREPARE_CLI}）`,
  );
}

/** 防止因脚本缺失（MODULE_NOT_FOUND）或语法错误导致负向用例假通过 */
export function assertNotLoaderFailure(output, label = '') {
  const bad = /(ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module|SyntaxError:)/i;
  assert.equal(
    bad.test(output),
    false,
    `${label} CLI 出现模块缺失或语法错误而非业务契约报错:\n${output.slice(0, 1200)}`,
  );
}

function buildPrepareCliEnv(env = {}) {
  const baseEnv = { ...process.env };
  for (const k of Object.keys(baseEnv)) {
    if (/^(http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy)$/i.test(k)) {
      delete baseEnv[k];
    }
  }
  return { ...baseEnv, ...env };
}

export function runPrepareCli(args = [], { env = {}, cwd = WORKTREE, timeoutMs = 20_000 } = {}) {
  assertPrepareCliExists();
  const mergedEnv = buildPrepareCliEnv(env);
  const res = spawnSync(process.execPath, [PREPARE_CLI, ...args], {
    cwd,
    env: mergedEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  return {
    status: res.status,
    signal: res.signal,
    error: res.error || null,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    combined,
  };
}

/** 异步执行 prepare CLI，避免阻塞父进程事件循环导致同进程夹具服务器死锁 */
export async function runPrepareCliAsync(args = [], { env = {}, cwd = WORKTREE, timeoutMs = 20_000 } = {}) {
  assertPrepareCliExists();
  const mergedEnv = buildPrepareCliEnv(env);
  return new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;
    let spawnError = null;
    let timer = null;
    let forceCloseTimer = null;

    const child = spawn(process.execPath, [PREPARE_CLI, ...args], {
      cwd,
      env: mergedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !IS_WIN,
      windowsHide: true,
    });

    if (child.pid) activeChildren.add(child.pid);

    const killGroup = (sig) => {
      if (!child.pid) return;
      if (!IS_WIN) {
        try { process.kill(-child.pid, sig); } catch {}
      }
      try { child.kill(sig); } catch {}
    };

    const finish = (status, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      if (child.pid) activeChildren.delete(child.pid);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      resolve({
        status: status ?? null,
        signal: signal ?? null,
        error: spawnError,
        stdout,
        stderr,
        combined: `${stdout}\n${stderr}`,
      });
    };

    child.stdout?.on('data', (chunk) => stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr?.on('data', (chunk) => stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));

    child.once('error', (err) => {
      spawnError = err;
      finish(null, null);
    });

    child.once('close', (code, signal) => {
      finish(code, signal || (timedOut ? 'SIGKILL' : null));
    });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        const err = new Error(`prepare CLI timed out after ${timeoutMs}ms`);
        err.code = 'ETIMEDOUT';
        spawnError = spawnError || err;
        killGroup('SIGKILL');
        forceCloseTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null, 'SIGKILL');
        }, 1_000);
      }, timeoutMs);
    }
  });
}

/** 构造可执行的占位工具脚本（macOS 用 sh，避免依赖真实下载二进制） */
export function makeStubToolScript(name, version = '1.0.0') {
  return Buffer.from(`#!/bin/sh\necho "${name} ${version}"\n`, 'utf8');
}

/**
 * 集中定义测试夹具锁文件结构（对应接口文档 1.1 节语义）。
 * 如正式实现使用不同内部键名，只需在此处集中对齐。
 */
export function makeLockFile({
  target = HOST_TARGET,
  tools = {},
  version = 1,
} = {}) {
  return {
    version,
    targets: {
      [target]: tools,
    },
  };
}

export function makeToolEntry({
  version = '1.2.3',
  license = 'MIT',
  sourceUrl = undefined,
  writtenOffer = undefined,
  url = 'https://127.0.0.1:443/fixture.tar.gz',
  mirrors = [],
  sha256,
  archiveType = 'tar.gz',
  maxBytes = 50 * 1024 * 1024,
  maxExtractedBytes = 100 * 1024 * 1024,
  maxEntries = 500,
  requiredFiles = [],
  emulated = false,
  ...extra
} = {}) {
  const entry = {
    version,
    license,
    url,
    mirrors,
    sha256,
    archiveType,
    maxBytes,
    maxExtractedBytes,
    maxEntries,
    requiredFiles,
    emulated,
    ...extra,
  };
  if (sourceUrl !== undefined) entry.sourceUrl = sourceUrl;
  if (writtenOffer !== undefined) entry.writtenOffer = writtenOffer;
  return entry;
}

/** 集中定义清单夹具结构（对应接口文档 1.2 节语义） */
export function makeManifest({
  target = HOST_TARGET,
  signatureMode = 'none',
  tools = {},
  files = [],
  schemaVersion = 1,
  generatedAt = new Date().toISOString(),
  npmVersion = '10.9.0',
  ...extra
} = {}) {
  return {
    schemaVersion,
    target,
    generatedAt,
    signatureMode,
    npmVersion,
    tools,
    files,
    ...extra,
  };
}

export function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
  return filePath;
}

/** 查找目录内 JSON 清单文件（优先 manifest.json） */
export function findManifestPath(outDir) {
  const preferred = path.join(outDir, 'manifest.json');
  if (fs.existsSync(preferred)) return preferred;
  const fallback = path.join(outDir, 'runtime-manifest.json');
  if (fs.existsSync(fallback)) return fallback;
  return null;
}

/** 查找目录内是否存在部分产物标记文件 */
export function findPartialMarker(outDir) {
  if (!fs.existsSync(outDir)) return null;
  for (const name of fs.readdirSync(outDir)) {
    if (/partial/i.test(name)) return path.join(outDir, name);
  }
  return null;
}

/** 生成 POSIX ustar 512 字节头 */
function buildUstarHeader({ name, mode = 0o755, size = 0, typeflag = '0', linkname = '' }) {
  const buf = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, 'utf8');
  if (nameBuf.length > 100) {
    throw new Error(`ustar fixture name exceeds 100 bytes: ${name}`);
  }
  nameBuf.copy(buf, 0);
  buf.write(mode.toString(8).padStart(7, '0') + '\0', 100, 'ascii');
  buf.write('0000000\0', 108, 'ascii'); // uid
  buf.write('0000000\0', 116, 'ascii'); // gid
  buf.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  buf.write('00000000000\0', 136, 'ascii'); // mtime
  buf.fill(0x20, 148, 156); // checksum placeholder spaces
  buf.write(typeflag, 156, 'ascii');
  if (linkname) {
    const linkBuf = Buffer.from(linkname, 'utf8');
    if (linkBuf.length > 100) throw new Error(`ustar linkname exceeds 100 bytes: ${linkname}`);
    linkBuf.copy(buf, 157);
  }
  buf.write('ustar\0', 257, 'ascii');
  buf.write('00', 263, 'ascii');
  // 设备号留空（0）
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return buf;
}

/**
 * 纯 Node 构造 tar.gz 归档字节流，支持任意恶意路径、符号链、硬链接、设备节点、FIFO。
 * entries: [{ name, content?, mode?, typeflag?, linkname? }]
 */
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
  chunks.push(Buffer.alloc(1024, 0)); // EOF 两个空块
  return zlib.gzipSync(Buffer.concat(chunks));
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 构造可伪造头声明 uncompressedSize 的 DEFLATE .zip 文件（用于测试流式实际字节止损）
 */
export function buildZipWithSpoofedSize({ name, content, spoofedUncompressedSize = null }) {
  const nameBuf = Buffer.from(name, 'utf8');
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const comp = zlib.deflateRawSync(raw);
  const crc = crc32(raw);
  const declaredSize = spoofedUncompressedSize ?? raw.length;

  // Local file header (30 + nameBuf.length)
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4); // version needed
  lfh.writeUInt16LE(0, 6); // flags
  lfh.writeUInt16LE(8, 8); // deflate
  lfh.writeUInt16LE(0, 10);
  lfh.writeUInt16LE(0, 12);
  lfh.writeUInt32LE(crc, 14);
  lfh.writeUInt32LE(comp.length, 18);
  lfh.writeUInt32LE(declaredSize, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);

  const localPart = Buffer.concat([lfh, nameBuf, comp]);

  // Central directory header (46 + nameBuf.length)
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(0, 8);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt16LE(0, 12);
  cdh.writeUInt16LE(0, 14);
  cdh.writeUInt32LE(crc, 16);
  cdh.writeUInt32LE(comp.length, 20);
  cdh.writeUInt32LE(declaredSize, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt16LE(0, 30);
  cdh.writeUInt16LE(0, 32);
  cdh.writeUInt16LE(0, 34);
  cdh.writeUInt16LE(0, 36);
  cdh.writeUInt32LE(0, 38);
  cdh.writeUInt32LE(0, 42); // offset = 0

  const cdPart = Buffer.concat([cdh, nameBuf]);

  // End of central directory (22)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdPart.length, 12);
  eocd.writeUInt32LE(localPart.length, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localPart, cdPart, eocd]);
}

/** 生成临时自签名 CA 与 127.0.0.1 叶子 TLS 证书 */
export function generateSelfSignedCert(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const caKey = path.join(dir, 'ca.key');
  const caCert = path.join(dir, 'ca.pem');
  const srvKey = path.join(dir, 'server.key');
  const srvCsr = path.join(dir, 'server.csr');
  const srvCert = path.join(dir, 'server.pem');
  const extCfg = path.join(dir, 'ext.cnf');

  fs.writeFileSync(extCfg, 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n', 'utf8');

  const execOssl = (args) => {
    const r = spawnSync('openssl', args, { encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`openssl failed: ${args.join(' ')}\n${r.stderr}`);
  };
  execOssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '1', '-subj', '/CN=cgui-r326-test-ca']);
  execOssl(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', srvKey, '-out', srvCsr, '-subj', '/CN=127.0.0.1']);
  execOssl(['x509', '-req', '-in', srvCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', srvCert, '-days', '1', '-extfile', extCfg]);

  return {
    caCert,
    key: fs.readFileSync(srvKey),
    cert: fs.readFileSync(srvCert),
  };
}

export async function startFixtureHttpServer(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise((resolve) => srv.close(() => resolve())),
  };
}

export async function startFixtureHttpsServer(tls, handler) {
  const srv = https.createServer({ key: tls.key, cert: tls.cert }, handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    url: `https://127.0.0.1:${port}`,
    port,
    close: () => new Promise((resolve) => srv.close(() => resolve())),
  };
}

export async function findFreePort() {
  const candidates = [];
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (!RESERVED_PORTS.has(p) && !allocatedPorts.has(p)) candidates.push(p);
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

function buildFakeCliScript(ctlDir) {
  return `import fs from 'node:fs';
import path from 'node:path';
const ctl = ${JSON.stringify(ctlDir)};
fs.mkdirSync(ctl, { recursive: true });
fs.appendFileSync(path.join(ctl, 'cli.jsonl'), JSON.stringify({ t: Date.now(), pid: process.pid, argv: process.argv.slice(2) }) + '\\n');
if (process.argv.includes('--version')) {
  process.stdout.write('2.1.358 (Claude Code)\\n');
  process.exit(0);
}
process.exit(0);
`;
}

export async function waitFor(fn, timeoutMs = 15_000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await Promise.resolve().then(() => fn()).catch(() => null);
    if (val) return val;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

/** 启动隔离后端实例（端口严格在 6741–6769，临时 HOME 与 TMPDIR，退出时按自身 PID 清理） */
export async function createIsolatedServer(tag, {
  extraEnv = {},
  customPath = undefined,
  stripPathToNodeOnly = false,
  workspaceName = 'proj',
  initialSettings = { env: {} },
  noFakeCli = false,
} = {}) {
  const root = makeTempDir(tag);
  const home = path.join(root, 'h');
  const tmpDir = path.join(root, 't');
  const ctl = path.join(root, 'c');
  const binDir = path.join(root, 'b');
  const ws = path.join(home, 'ws', workspaceName);

  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(ctl, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  writeJson(path.join(home, '.claude.json'), {
    hasCompletedOnboarding: true,
    mcpServers: {},
    projects: { [ws]: { hasTrustDialogAccepted: true } },
  });
  writeJson(path.join(home, '.claude', 'settings.json'), initialSettings);

  if (!noFakeCli) {
    const fakeMjs = path.join(binDir, 'fake-claude.mjs');
    fs.writeFileSync(fakeMjs, buildFakeCliScript(ctl), 'utf8');
    if (IS_WIN) {
      const cmdPath = path.join(binDir, 'claude.cmd');
      fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${fakeMjs}" %*\r\n`, 'utf8');
      writeJson(path.join(home, '.claude-gui', 'claude-bin.json'), { path: cmdPath });
    } else {
      const shPath = path.join(binDir, 'claude');
      fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeMjs}" "$@"\n`, { mode: 0o755 });
      fs.chmodSync(shPath, 0o755);
      writeJson(path.join(home, '.claude-gui', 'claude-bin.json'), { path: shPath });
    }
  } else {
    writeJson(path.join(home, '.claude-gui', 'claude-bin.json'), {
      path: path.join(binDir, 'nonexistent-claude-bin'),
    });
  }

  let port = null;
  let child = null;
  let stdout = '';
  let stderr = '';
  let base = '';
  let ready = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    port = await findFreePort();
    stdout = '';
    stderr = '';
    const env = { ...process.env };
    const inheritedPath = env.PATH || env.Path || '';
    for (const k of Object.keys(env)) {
      if (/^(path|anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy|cgui_|ccgui_|cua_|openai_|github_token|gh_token|bundled_runtime)/i.test(k)) {
        delete env[k];
      }
    }
    let effectivePath = inheritedPath;
    if (customPath !== undefined) {
      effectivePath = customPath;
    } else if (stripPathToNodeOnly) {
      effectivePath = path.dirname(process.execPath);
    } else if (!noFakeCli) {
      effectivePath = `${binDir}${path.delimiter}${inheritedPath}`;
    }

    Object.assign(env, {
      PATH: effectivePath,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      TMPDIR: tmpDir,
      TEMP: tmpDir,
      TMP: tmpDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      CGUI_NO_OPEN: '1',
      CGUI_OPEN_BROWSER: '0',
      CGUI_DISABLE_FILE_WATCHER: '1',
      DISABLE_AUTOUPDATER: '1',
      ...extraEnv,
    });

    child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: WORKTREE,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !IS_WIN,
      windowsHide: true,
    });
    activeChildren.add(child.pid);
    child.once('exit', () => activeChildren.delete(child.pid));
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    base = `http://127.0.0.1:${port}`;
    ready = await waitFor(async () => {
      if (child.exitCode !== null) return null;
      try {
        const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
        return r.ok ? true : null;
      } catch {
        return null;
      }
    }, 20_000, 100);
    if (ready) break;
    try { child.kill('SIGKILL'); } catch {}
    await new Promise((r) => child.once('exit', r));
    allocatedPorts.delete(port);
    if (!/EADDRINUSE/i.test(stderr) && attempt >= 1) break;
  }

  if (!ready) {
    removeDirSafe(root);
    throw new Error(`隔离后端启动失败 (port=${port}, exit=${child?.exitCode}):\n${stderr.slice(-800)}`);
  }

  return {
    root,
    home,
    tmpDir,
    ctl,
    binDir,
    ws,
    port,
    base,
    child,
    getStdout: () => stdout,
    getStderr: () => stderr,
    readCliLogs() {
      const f = path.join(ctl, 'cli.jsonl');
      if (!fs.existsSync(f)) return [];
      return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
    clearCliLogs() {
      try { fs.unlinkSync(path.join(ctl, 'cli.jsonl')); } catch {}
    },
    async api(method, urlPath, { timeoutMs = 15_000 } = {}) {
      const res = await fetch(`${base}${urlPath}`, {
        method,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch {}
      return { status: res.status, body, text, headers: res.headers };
    },
    async stop() {
      const killGroup = (sig) => {
        if (!child.pid) return;
        if (!IS_WIN) {
          try { process.kill(-child.pid, sig); } catch {}
        }
        try { child.kill(sig); } catch {}
      };
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            killGroup('SIGKILL');
            resolve();
          }, 4_000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          killGroup('SIGTERM');
        });
      } else {
        killGroup('SIGKILL');
      }
      allocatedPorts.delete(port);
      removeDirSafe(root);
    },
  };
}
