#!/usr/bin/env node
// r326: 构建期内置核心运行环境准备与校验 CLI。
// 零第三方依赖，仅使用 Node 内置模块与系统受信任工具（/usr/bin/tar、固定路径 7z.exe、codesign）。
// 严格执行：
//   - 锁文件校验（version=1、固定 semver、64-hex 小写 SHA-256、全 HTTPS 无 user:pass@、GPLv2/MSYS2 必带源码与书面要约）
//   - 下载手动重定向逐跳校验（最多 5 跳、相对 Location 归一、禁降级/禁凭据、流式 maxBytes + SHA-256）
//   - 归档安全预检与解压限额（.tar.gz/.tar.xz、纯 Node 流式 .zip、受信任绝对路径 7z l -slt 且禁跑 SFX）
//   - 同盘临时目录五步原子流水线（解压 -> 签名/烟测 -> 生成清单 -> 原子 rename 替换）
//   - --only 写入 .partial 并移除旧清单；--verify-only 零网络零修改严格校验
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_LOCK_FILE = path.join(REPO_ROOT, 'vendor', 'bundled-runtime.lock.json');
const DEFAULT_CACHE_DIR = path.join(REPO_ROOT, 'vendor', '.runtime-cache');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'vendor', 'bundled-runtime');
const ENTITLEMENTS_NODE_PLIST = path.join(REPO_ROOT, 'src-tauri', 'entitlements-node.plist');

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const DOWNLOAD_RETRIES = 4;
const EXTRACT_TIMEOUT_MS = 180_000;
const MAX_SYMLINK_DEPTH = 8;

const SHA256_RE = /^[0-9a-f]{64}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const SAFE_IDENT_RE = /^[a-z0-9-]+$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const ALLOWED_SIGNATURE_MODES = new Set(['none', 'adhoc', 'cert']);

const TRIPLE_TO_TARGET = Object.freeze({
  'aarch64-apple-darwin': { platform: 'darwin', arch: 'arm64' },
  'x86_64-apple-darwin': { platform: 'darwin', arch: 'x64' },
  'x86_64-pc-windows-msvc': { platform: 'win32', arch: 'x64' },
  'aarch64-pc-windows-msvc': { platform: 'win32', arch: 'arm64' },
});

const MAC_SYSTEM_SYMLINK_ROOTS = new Set(['/var', '/tmp', '/etc']);

function fail(message, code = 1) {
  process.stderr.write(`✗ ${message}\n`);
  process.exit(code);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class FatalContractError extends Error {
  constructor(message) {
    super(message);
    this.fatal = true;
  }
}

function parseSafeJsonObject(rawText, label) {
  if (typeof rawText !== 'string') throw new FatalContractError(`${label} 内容不是字符串`);
  if (/"(?:__proto__|constructor|prototype)"\s*:/.test(rawText)) {
    throw new FatalContractError(`${label} 含有禁止的原型污染键 (__proto__/constructor/prototype)`);
  }
  let obj;
  try {
    obj = JSON.parse(rawText, (key, value) => {
      if (FORBIDDEN_JSON_KEYS.has(key)) {
        throw new FatalContractError(`${label} 含有禁止的原型污染键: ${key}`);
      }
      return value;
    });
  } catch (err) {
    if (err instanceof FatalContractError) throw err;
    throw new FatalContractError(`${label} JSON 解析失败: ${err.message}`);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new FatalContractError(`${label} 顶层必须是 JSON 对象`);
  }
  return obj;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      hash.update(chunk.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel) return false;
  if (CTRL_CHAR_RE.test(rel)) return false;
  if (rel.includes('\\')) return false;
  if (rel.startsWith('/') || rel.endsWith('/')) return false;
  if (/^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (seg.includes(':')) return false;
    if (/[ .]$/.test(seg)) return false;
    if (WIN_RESERVED_RE.test(seg)) return false;
  }
  return true;
}

function redactUrlForError(rawUrl) {
  const s = String(rawUrl ?? '');
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return s.replace(/\/\/[^/@\s]+@/, '//***@').split(/[?#]/)[0];
  }
}

function assertSafeHttpsUrl(rawUrl, label) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new FatalContractError(`${label} 必须是非空 HTTPS URL`);
  }
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new FatalContractError(`${label} 不是合法 URL: ${redactUrlForError(rawUrl)}`);
  }
  if (u.protocol !== 'https:') {
    throw new FatalContractError(`${label} 仅允许 https:// 协议，拒绝: ${u.protocol}`);
  }
  if (u.username || u.password) {
    throw new FatalContractError(`${label} 不得包含账号凭据 (user:pass@)`);
  }
  return u;
}

function assertNoSymlinkChain(targetPath, label) {
  const abs = path.resolve(targetPath);
  const parsed = path.parse(abs);
  let cur = parsed.root;
  const rest = abs.slice(parsed.root.length).split(path.sep).filter(Boolean);
  for (const seg of rest) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw new FatalContractError(`${label} 父目录链校验失败 (${cur}): ${err.message}`);
    }
    if (st.isSymbolicLink()) {
      if (process.platform === 'darwin' && MAC_SYSTEM_SYMLINK_ROOTS.has(cur)) continue;
      throw new FatalContractError(`${label} 路径或父目录链包含符号链/重解析点: ${cur}`);
    }
  }
}

function parseCliArgs(argv) {
  const opts = {
    platform: process.platform,
    arch: process.arch,
    targetTriple: null,
    only: null,
    mirrorFirst: false,
    verifyOnly: false,
    offline: false,
    force: false,
    cacheDir: DEFAULT_CACHE_DIR,
    outDir: DEFAULT_OUT_DIR,
    lockFile: DEFAULT_LOCK_FILE,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new FatalContractError(`参数 ${arg} 缺少取值`);
      i += 1;
      return argv[i];
    };
    if (arg === '--platform') {
      opts.platform = nextVal();
    } else if (arg === '--arch') {
      opts.arch = nextVal();
    } else if (arg === '--target-triple') {
      opts.targetTriple = nextVal();
    } else if (arg === '--only') {
      const raw = nextVal();
      const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
      if (list.length === 0) throw new FatalContractError('--only 至少需要一个工具标识');
      for (const name of list) {
        if (!SAFE_IDENT_RE.test(name)) {
          throw new FatalContractError(`--only 包含非法工具标识: ${name}`);
        }
      }
      opts.only = list;
    } else if (arg === '--mirror-first') {
      opts.mirrorFirst = true;
    } else if (arg === '--verify-only') {
      opts.verifyOnly = true;
    } else if (arg === '--offline') {
      opts.offline = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--cache-dir') {
      opts.cacheDir = path.resolve(nextVal());
    } else if (arg === '--out-dir') {
      opts.outDir = path.resolve(nextVal());
    } else if (arg === '--lock-file') {
      opts.lockFile = path.resolve(nextVal());
    } else {
      throw new FatalContractError(`未知或禁止的 CLI 参数: ${arg}`);
    }
  }
  if (opts.targetTriple) {
    const mapped = TRIPLE_TO_TARGET[opts.targetTriple];
    if (!mapped) throw new FatalContractError(`不支持的 --target-triple: ${opts.targetTriple}`);
    opts.platform = mapped.platform;
    opts.arch = mapped.arch;
  }
  if (!['darwin', 'win32'].includes(opts.platform)) {
    throw new FatalContractError(`不支持的 --platform: ${opts.platform}`);
  }
  if (!['arm64', 'x64'].includes(opts.arch)) {
    throw new FatalContractError(`不支持的 --arch: ${opts.arch}`);
  }
  opts.target = `${opts.platform}-${opts.arch}`;
  if (!SAFE_IDENT_RE.test(opts.target)) {
    throw new FatalContractError(`非法目标标识: ${opts.target}`);
  }
  return opts;
}

function desiredSignatureMode(platform) {
  if (platform !== 'darwin') return 'none';
  const id = String(process.env.APPLE_SIGNING_IDENTITY ?? '').trim();
  if (!id) return 'none';
  if (id === '-') return 'adhoc';
  return 'cert';
}

function inferArchiveType(rawType, urlStr) {
  if (typeof rawType === 'string' && rawType.trim()) {
    const t = rawType.trim().toLowerCase();
    if (['tar.gz', 'tgz', 'tar.xz', 'zip', '7z.exe', 'raw'].includes(t)) {
      return t === 'tgz' ? 'tar.gz' : t;
    }
    throw new FatalContractError(`不支持的归档类型 archiveType: ${rawType}`);
  }
  const pathname = new URL(urlStr).pathname.toLowerCase();
  if (pathname.endsWith('.tar.gz') || pathname.endsWith('.tgz')) return 'tar.gz';
  if (pathname.endsWith('.tar.xz')) return 'tar.xz';
  if (pathname.endsWith('.zip')) return 'zip';
  if (pathname.endsWith('.7z.exe')) return '7z.exe';
  return 'raw';
}

function loadAndValidateLock(lockFile, targetKey) {
  assertNoSymlinkChain(lockFile, '锁文件');
  let st;
  try {
    st = fs.lstatSync(lockFile);
  } catch (err) {
    throw new FatalContractError(`无法读取锁文件 ${lockFile}: ${err.message}`);
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new FatalContractError(`锁文件必须是普通文件且非符号链: ${lockFile}`);
  }
  if (st.size > MAX_MANIFEST_BYTES) {
    throw new FatalContractError(`锁文件超出 1 MiB 限制: ${st.size} bytes`);
  }
  const lock = parseSafeJsonObject(fs.readFileSync(lockFile, 'utf8'), '锁文件');
  if (lock.version !== 1) {
    throw new FatalContractError(`锁文件 version 必须为 1，实际: ${String(lock.version)}`);
  }
  if (!lock.targets || typeof lock.targets !== 'object' || Array.isArray(lock.targets)) {
    throw new FatalContractError('锁文件缺少 targets 对象');
  }
  if (!Object.hasOwn(lock.targets, targetKey)) {
    throw new FatalContractError(`锁文件不包含目标平台配置: ${targetKey}`);
  }
  const rawTools = lock.targets[targetKey];
  if (!rawTools || typeof rawTools !== 'object' || Array.isArray(rawTools)) {
    throw new FatalContractError(`锁文件 targets.${targetKey} 必须是对象`);
  }
  const tools = {};
  for (const name of Object.keys(rawTools)) {
    if (!SAFE_IDENT_RE.test(name)) {
      throw new FatalContractError(`锁文件包含非法工具标识: ${name}`);
    }
    const e = rawTools[name];
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      throw new FatalContractError(`锁文件工具 ${name} 必须是对象`);
    }
    if (typeof e.version !== 'string' || !SEMVER_RE.test(e.version) || /latest/i.test(e.version)) {
      throw new FatalContractError(`工具 ${name} 必须声明固定语义化版本号 (禁止 latest 等浮动标签)，实际: ${String(e.version)}`);
    }
    if (typeof e.license !== 'string' || !e.license.trim()) {
      throw new FatalContractError(`工具 ${name} 缺少 SPDX license 标识`);
    }
    if (/gpl|msys/i.test(e.license)) {
      if (typeof e.sourceUrl !== 'string' || !e.sourceUrl.trim()) {
        throw new FatalContractError(`GPLv2/MSYS2 组件 ${name} 缺少 sourceUrl 源码地址`);
      }
      assertSafeHttpsUrl(e.sourceUrl, `工具 ${name} sourceUrl`);
      if (typeof e.writtenOffer !== 'string' || !e.writtenOffer.trim()) {
        throw new FatalContractError(`GPLv2/MSYS2 组件 ${name} 缺少 writtenOffer 书面源码要约`);
      }
    } else if (e.sourceUrl !== undefined && e.sourceUrl !== null) {
      assertSafeHttpsUrl(e.sourceUrl, `工具 ${name} sourceUrl`);
    }

    assertSafeHttpsUrl(e.url, `工具 ${name} 官方 url`);
    const mirrors = Array.isArray(e.mirrors) ? e.mirrors : [];
    for (let idx = 0; idx < mirrors.length; idx += 1) {
      assertSafeHttpsUrl(mirrors[idx], `工具 ${name} 备用镜像 mirrors[${idx}]`);
    }
    if (typeof e.sha256 !== 'string' || !SHA256_RE.test(e.sha256)) {
      throw new FatalContractError(`工具 ${name} sha256 必须为 64 位小写十六进制字符串`);
    }

    const archiveType = inferArchiveType(e.archiveType, e.url);
    const maxBytes = e.maxBytes ?? e.maxArchiveBytes ?? 150 * 1024 * 1024;
    const maxExtractedBytes = e.maxExtractedBytes ?? e.maxUnpackedBytes ?? 500 * 1024 * 1024;
    const maxEntries = e.maxEntries ?? 20_000;
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new FatalContractError(`工具 ${name} maxBytes 必须为正整数`);
    }
    if (!Number.isInteger(maxExtractedBytes) || maxExtractedBytes <= 0) {
      throw new FatalContractError(`工具 ${name} maxExtractedBytes 必须为正整数`);
    }
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new FatalContractError(`工具 ${name} maxEntries 必须为正整数`);
    }

    const requiredFiles = Array.isArray(e.requiredFiles) ? e.requiredFiles : [];
    for (const rf of requiredFiles) {
      if (!isSafeRelativePath(rf)) {
        throw new FatalContractError(`工具 ${name} requiredFiles 含非法路径: ${rf}`);
      }
    }
    tools[name] = {
      name,
      version: e.version,
      license: e.license,
      sourceUrl: e.sourceUrl || null,
      writtenOffer: e.writtenOffer || null,
      url: e.url,
      mirrors,
      sha256: e.sha256,
      archiveType,
      maxBytes,
      maxExtractedBytes,
      maxEntries,
      requiredFiles,
      emulated: Boolean(e.emulated),
      allowInternalHardLinks: e.allowInternalHardLinks === true,
      layout: e.layout && typeof e.layout === 'object' ? e.layout : null,
      npmVersion: typeof e.npmVersion === 'string' ? e.npmVersion : null,
    };
  }
  return { version: 1, target: targetKey, tools };
}

// ── 下载与离线缓存 ──────────────────────────────────────────────────────────

async function fetchWithManualRedirects(startUrl) {
  let currentUrl = startUrl;
  assertSafeHttpsUrl(currentUrl, '下载请求 URL');
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const res = await fetch(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      headers: { 'User-Agent': 'cc-gui-prepare-bundled-runtime' },
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new FatalContractError(`重定向响应 (HTTP ${res.status}) 缺少 Location 头`);
      }
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new FatalContractError(`重定向超过 ${MAX_REDIRECT_HOPS} 跳上限`);
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new FatalContractError(`重定向 Location 非法: ${redactUrlForError(location)}`);
      }
      assertSafeHttpsUrl(nextUrl, `重定向目标 (第 ${hop + 1} 跳)`);
      // 丢弃跳转体避免句柄泄露
      try { await res.body?.cancel(); } catch {}
      currentUrl = nextUrl;
      continue;
    }
    if (!res.ok || !res.body) {
      let safeTarget = (() => {
        try {
          const u = new URL(currentUrl);
          return `${u.origin}${u.pathname}`;
        } catch {
          return currentUrl;
        }
      })();
      throw new Error(`HTTP ${res.status} (${safeTarget})`);
    }
    return { res, finalUrl: currentUrl };
  }
  throw new FatalContractError(`重定向超过 ${MAX_REDIRECT_HOPS} 跳上限`);
}

async function downloadToFileWithLimit(url, destPath, maxBytes, expectedSha256) {
  const partPath = `${destPath}.part-${process.pid}-${Date.now()}`;
  const destDir = path.dirname(destPath);
  const hadDestDir = fs.existsSync(destDir);
  try {
    const { res } = await fetchWithManualRedirects(url);
    const clHeader = res.headers.get('content-length');
    if (clHeader) {
      const declared = Number(clHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        try { await res.body.cancel(); } catch {}
        throw new FatalContractError(`归档体积超出 maxBytes 上限 (${declared} > ${maxBytes})`);
      }
    }
    const hash = crypto.createHash('sha256');
    let received = 0;
    const limiter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        if (received > maxBytes) {
          cb(new FatalContractError(`归档体积超出 maxBytes 上限 (${received} > ${maxBytes})`));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    fs.mkdirSync(destDir, { recursive: true });
    await pipeline(Readable.fromWeb(res.body), limiter, fs.createWriteStream(partPath));
    const actualSha = hash.digest('hex');
    if (actualSha !== expectedSha256) {
      throw new FatalContractError(`SHA-256 校验失败: 期望 ${expectedSha256}，实际 ${actualSha}`);
    }
    renameWithRetry(partPath, destPath);
    return destPath;
  } catch (err) {
    try { fs.rmSync(partPath, { force: true }); } catch {}
    // F5: 仅删除本次未落盘替换的临时 partPath，严禁删除可能已存在的完好缓存 destPath。
    if (!hadDestDir) {
      try {
        if (fs.existsSync(destDir) && fs.readdirSync(destDir).length === 0) fs.rmdirSync(destDir);
      } catch {}
    }
    throw err;
  }
}

function safeCacheCandidates(cacheDir, target, tool) {
  const urlBase = path.basename(new URL(tool.url).pathname);
  const ext = tool.archiveType === 'raw' ? path.extname(urlBase) : `.${tool.archiveType}`;
  const candidates = [];
  if (urlBase && !urlBase.includes('..') && !urlBase.includes('/') && !urlBase.includes('\\') && !CTRL_CHAR_RE.test(urlBase)) {
    candidates.push(path.join(cacheDir, urlBase));
    candidates.push(path.join(cacheDir, target, `${tool.name}-${tool.version}-${urlBase}`));
  }
  if (SAFE_IDENT_RE.test(tool.name) && ext && !ext.includes('..')) {
    candidates.push(path.join(cacheDir, `${tool.name}${ext}`));
    candidates.push(path.join(cacheDir, target, `${tool.name}-${tool.version}${ext}`));
  }
  return candidates;
}

function resolveOfflineCacheFile(cacheDir, target, tool) {
  if (!SAFE_IDENT_RE.test(target) || !SAFE_IDENT_RE.test(tool.name)) {
    throw new FatalContractError(`离线缓存标识非法: target=${target} tool=${tool.name}`);
  }
  assertNoSymlinkChain(cacheDir, '缓存目录');
  if (!fs.existsSync(cacheDir)) {
    throw new FatalContractError(`离线缓存目录不存在，缺失 ${tool.name} 归档: ${cacheDir}`);
  }
  const cacheReal = fs.realpathSync(cacheDir);
  for (const cand of safeCacheCandidates(cacheDir, target, tool)) {
    let lst;
    try {
      lst = fs.lstatSync(cand);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) {
      throw new FatalContractError(`离线缓存文件不得为符号链: ${cand}`);
    }
    if (!lst.isFile()) continue;
    const candReal = fs.realpathSync(cand);
    const rel = path.relative(cacheReal, candReal);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new FatalContractError(`离线缓存文件越界逃逸: ${cand}`);
    }
    if (lst.size > tool.maxBytes) {
      throw new FatalContractError(`离线缓存归档超出 maxBytes 上限 (${lst.size} > ${tool.maxBytes}): ${cand}`);
    }
    const actualSha = sha256File(candReal);
    if (actualSha !== tool.sha256) {
      throw new FatalContractError(`离线缓存 SHA-256 不匹配: 期望 ${tool.sha256}，实际 ${actualSha}`);
    }
    return candReal;
  }
  throw new FatalContractError(`离线缓存缺失工具 ${tool.name} 的归档文件`);
}

async function acquireArchive(opts, tool) {
  if (opts.offline) {
    return resolveOfflineCacheFile(opts.cacheDir, opts.target, tool);
  }
  assertNoSymlinkChain(opts.cacheDir, '缓存目录');
  fs.mkdirSync(opts.cacheDir, { recursive: true });
  const cacheReal = fs.realpathSync(opts.cacheDir);
  const urlBase = path.basename(new URL(tool.url).pathname) || `${tool.name}.${tool.archiveType}`;
  const cleanBase = urlBase.replace(/[^A-Za-z0-9._-]/g, '_');
  const destDir = path.join(cacheReal, opts.target);
  const destPath = path.join(destDir, `${tool.name}-${tool.version}-${cleanBase}`);

  if (!opts.force) {
    try {
      const existing = resolveOfflineCacheFile(opts.cacheDir, opts.target, tool);
      return existing;
    } catch (err) {
      // 未命中时继续下载；但符号链等安全错误直接抛出
      if (/符号链|越界|非法/.test(err.message)) throw err;
    }
  }

  const urls = opts.mirrorFirst ? [...tool.mirrors, tool.url] : [tool.url, ...tool.mirrors];
  let lastErr;
  // 多源模式先快速逐源尝试一遍（坏镜像立即回退官方源，不在 503 镜像上空耗指数退避），
  // 若全部源均失败且非致命契约错误，再按轮次指数退避重试。
  for (let round = 1; round <= DOWNLOAD_RETRIES; round += 1) {
    for (const url of urls) {
      try {
        return await downloadToFileWithLimit(url, destPath, tool.maxBytes, tool.sha256);
      } catch (err) {
        lastErr = err;
        // 对安全契约拒绝（协议降级、凭据、超5跳、SHA-256不符、超maxBytes）不再切换回退源隐藏问题
        if (err?.fatal) throw err;
      }
    }
    if (round < DOWNLOAD_RETRIES) {
      const delayMs = 1500 * (2 ** (round - 1));
      await sleep(delayMs);
    }
  }
  throw lastErr || new Error(`下载工具 ${tool.name} 失败`);
}

// ── 通用归档路径与碰撞校验器 ────────────────────────────────────────────────

function createArchiveValidator(tool) {
  const seenLower = new Map(); // lowerPath -> 'file' | 'dir' | 'symlink'
  const fileKeys = new Set();
  const dirKeys = new Set();
  const symlinks = []; // { normPath, linkname }
  const hardlinks = []; // { normPath, linkname }
  let entryCount = 0;

  function validateRawPath(rawName, { allowTrailingSlash = false } = {}) {
    if (typeof rawName !== 'string' || !rawName) {
      throw new FatalContractError(`归档包含空路径条目`);
    }
    if (CTRL_CHAR_RE.test(rawName)) {
      throw new FatalContractError(`归档路径包含控制字符`);
    }
    if (rawName.startsWith('/') || rawName.startsWith('\\')) {
      throw new FatalContractError(`归档路径禁止绝对路径: ${rawName}`);
    }
    if (/^[A-Za-z]:/.test(rawName)) {
      throw new FatalContractError(`归档路径禁止盘符路径: ${rawName}`);
    }
    let normalized = rawName.replace(/\\/g, '/');
    let trailingSlash = false;
    if (normalized.endsWith('/')) {
      if (!allowTrailingSlash) {
        throw new FatalContractError(`归档文件路径非法尾斜杠: ${rawName}`);
      }
      trailingSlash = true;
      normalized = normalized.slice(0, -1);
      if (!normalized || normalized.endsWith('/')) {
        throw new FatalContractError(`归档目录路径非法: ${rawName}`);
      }
    }
    const parts = normalized.split('/');
    for (const seg of parts) {
      if (!seg) throw new FatalContractError(`归档路径含空段: ${rawName}`);
      if (seg === '.' || seg === '..') {
        throw new FatalContractError(`归档路径禁止 . 或 .. 段: ${rawName}`);
      }
      if (seg.includes(':')) {
        throw new FatalContractError(`归档路径禁止 NTFS 备用数据流 (ADS) / 冒号: ${rawName}`);
      }
      if (/[ .]$/.test(seg)) {
        throw new FatalContractError(`归档路径禁止尾部点或空格: ${rawName}`);
      }
      if (WIN_RESERVED_RE.test(seg)) {
        throw new FatalContractError(`归档路径禁止 Windows 保留设备名: ${rawName}`);
      }
    }
    return { normPath: parts.join('/'), parts, trailingSlash };
  }

  function registerEntry(rawName, kind, linkname = '') {
    const { normPath, parts } = validateRawPath(rawName, { allowTrailingSlash: kind === 'dir' });
    const lowerKey = normPath.toLowerCase();

    if (kind === 'file' || kind === 'symlink' || kind === 'hardlink') {
      entryCount += 1;
      if (entryCount > tool.maxEntries) {
        throw new FatalContractError(`归档条目数超出 maxEntries 上限 (${entryCount} > ${tool.maxEntries})`);
      }
    }

    // 大小写不敏感碰撞
    if (seenLower.has(lowerKey)) {
      throw new FatalContractError(`归档存在大小写不敏感路径碰撞: ${normPath}`);
    }
    // 前缀碰撞：新条目任意父前缀不得是已登记文件；若新条目是文件，不得是已登记目录
    for (let i = 1; i < parts.length; i += 1) {
      const prefixLower = parts.slice(0, i).join('/').toLowerCase();
      if (fileKeys.has(prefixLower)) {
        throw new FatalContractError(`归档存在文件-目录前缀碰撞: ${normPath}`);
      }
      if (!dirKeys.has(prefixLower)) {
        dirKeys.add(prefixLower);
      }
    }
    if (kind === 'file' || kind === 'symlink' || kind === 'hardlink') {
      if (dirKeys.has(lowerKey)) {
        throw new FatalContractError(`归档存在文件-目录前缀碰撞: ${normPath}`);
      }
      fileKeys.add(lowerKey);
    } else if (kind === 'dir') {
      if (fileKeys.has(lowerKey)) {
        throw new FatalContractError(`归档存在文件-目录前缀碰撞: ${normPath}`);
      }
      dirKeys.add(lowerKey);
    }
    seenLower.set(lowerKey, kind);

    if (kind === 'symlink') {
      if (!linkname || CTRL_CHAR_RE.test(linkname) || linkname.startsWith('/') || linkname.startsWith('\\') || /^[A-Za-z]:/.test(linkname)) {
        throw new FatalContractError(`归档符号链目标非法或指向根目录外: ${normPath} -> ${linkname}`);
      }
      symlinks.push({ normPath, linkname: linkname.replace(/\\/g, '/') });
    } else if (kind === 'hardlink') {
      if (!tool.allowInternalHardLinks) {
        throw new FatalContractError(`归档包含默认禁止的硬链接: ${normPath} -> ${linkname}`);
      }
      const targetCheck = validateRawPath(linkname, { allowTrailingSlash: false });
      hardlinks.push({ normPath, linkname: targetCheck.normPath });
    }
    return normPath;
  }

  function validateSymlinkTargets() {
    const linkMap = new Map();
    for (const s of symlinks) linkMap.set(s.normPath.toLowerCase(), s.linkname);

    const resolveVirtual = (startPath, depth = 0, visiting = new Set()) => {
      if (depth > MAX_SYMLINK_DEPTH) {
        throw new FatalContractError(`归档存在符号链环路或跳数超限 (>${MAX_SYMLINK_DEPTH}): ${startPath}`);
      }
      const parts = startPath.split('/');
      let acc = [];
      for (let i = 0; i < parts.length; i += 1) {
        const seg = parts[i];
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          if (acc.length === 0) {
            throw new FatalContractError(`归档符号链越界逃逸出解压根: ${startPath}`);
          }
          acc.pop();
          continue;
        }
        acc.push(seg);
        const curKey = acc.join('/').toLowerCase();
        if (linkMap.has(curKey)) {
          if (visiting.has(curKey)) {
            throw new FatalContractError(`归档存在符号链环路: ${curKey}`);
          }
          const nextVisiting = new Set(visiting);
          nextVisiting.add(curKey);
          const rawTarget = linkMap.get(curKey);
          if (rawTarget.startsWith('/') || /^[A-Za-z]:/.test(rawTarget)) {
            throw new FatalContractError(`归档符号链指向解压根外: ${curKey} -> ${rawTarget}`);
          }
          const parentParts = acc.slice(0, -1);
          const combined = [...parentParts, ...rawTarget.split('/')];
          // 先检查 combined 自身是否逃逸
          const resolvedMid = [];
          for (const cp of combined) {
            if (!cp || cp === '.') continue;
            if (cp === '..') {
              if (resolvedMid.length === 0) {
                throw new FatalContractError(`归档链式符号链越界逃逸: ${curKey} -> ${rawTarget}`);
              }
              resolvedMid.pop();
            } else {
              resolvedMid.push(cp);
            }
          }
          const restParts = parts.slice(i + 1);
          const expanded = [...resolvedMid, ...restParts].join('/');
          return resolveVirtual(expanded, depth + 1, nextVisiting);
        }
      }
      return acc.join('/');
    };

    for (const s of symlinks) {
      const parentParts = s.normPath.split('/').slice(0, -1);
      const targetCombined = [...parentParts, ...s.linkname.split('/')].join('/');
      resolveVirtual(targetCombined, 0, new Set([s.normPath.toLowerCase()]));
    }
    // 校验所有普通文件与目录路径穿过已登记符号链后是否发生链式越界（如 a/b -> ../.., 再写 a/b/outside）
    for (const [lowerKey, kind] of seenLower.entries()) {
      if (kind === 'symlink') continue;
      resolveVirtual(lowerKey, 0, new Set());
    }
  }

  return { registerEntry, validateSymlinkTargets, hardlinks, symlinks };
}

// ── TAR（.tar.gz / .tar.xz）安全预检与流式提取 ──────────────────────────────

export function parseTarOctal(buf) {
  if (!buf || buf.length === 0) return 0;
  if ((buf[0] & 0x80) !== 0) {
    // GNU base-256 整数（最高位为 1）；bit 6 为 1 表示负数编码，一律拒绝
    if ((buf[0] & 0x40) !== 0) {
      throw new FatalContractError('TAR 头 GNU base-256 字段不支持负数编码');
    }
    let val = BigInt(buf[0] & 0x3f);
    for (let i = 1; i < buf.length; i += 1) {
      val = (val << 8n) | BigInt(buf[i]);
    }
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new FatalContractError(`TAR 头 GNU base-256 数值超出安全整数上限: ${val.toString()}`);
    }
    return Number(val);
  }
  const s = buf.toString('ascii').replace(/\0.*$/, '').trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) {
    throw new FatalContractError(`TAR 头八进制数值字段非法: ${s}`);
  }
  const n = parseInt(s, 8);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new FatalContractError(`TAR 头数值字段非法或溢出: ${s}`);
  }
  return n;
}

// F3: 纯 Buffer UTF-8 字节偏移解析 PAX 扩展头（避免多字节字符按 UTF-16 长度错位）
export function parsePaxRecords(dataBuf) {
  const buf = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos); // ' '
    if (sp < 0) {
      throw new FatalContractError('PAX 记录格式畸形: 缺少长度分隔空格');
    }
    const lenStr = buf.subarray(pos, sp).toString('ascii');
    const len = Number(lenStr);
    if (!Number.isInteger(len) || len <= 0 || pos + len > buf.length) {
      throw new FatalContractError(`PAX 记录长度非法或越界: ${lenStr}`);
    }
    let recEnd = pos + len;
    if (recEnd > sp + 1 && buf[recEnd - 1] === 0x0a) recEnd -= 1; // 去末尾 '\n'
    const rec = buf.subarray(sp + 1, recEnd);
    const eq = rec.indexOf(0x3d); // '='
    if (eq > 0) {
      const k = rec.subarray(0, eq).toString('utf8');
      const v = rec.subarray(eq + 1).toString('utf8');
      if (!FORBIDDEN_JSON_KEYS.has(k)) out[k] = v;
    }
    pos += len;
  }
  return out;
}

export function extractTarBufferSafely(tarStream, destDir, tool) {
  return new Promise((resolve, reject) => {
    const validator = createArchiveValidator(tool);
    const pendingEntries = []; // { normPath, mode, kind, linkname, size }
    let buf = Buffer.alloc(0);
    let state = 'header'; // 'header' | 'skip' | 'file' | 'meta' | 'done'
    let remaining = 0;
    let pad = 0;
    let metaChunks = [];
    let metaType = '';
    let globalPax = {};
    let nextPax = {};
    let gnuLongName = null;
    let gnuLongLink = null;
    let currentWriteFd = null;
    let totalExtracted = 0;
    let totalMetaBytes = 0;
    let trailingZeroBytes = 0;
    let sawEof = false;
    let failed = false;
    const MAX_TOTAL_META_BYTES = 4 * 1024 * 1024;
    const MAX_TRAILING_ZERO_BYTES = 64 * 1024;

    const closeCurrentFd = () => {
      if (typeof currentWriteFd === 'number') {
        try { fs.closeSync(currentWriteFd); } catch {}
        currentWriteFd = null;
      }
    };

    const abortWith = (err) => {
      if (failed) return;
      failed = true;
      closeCurrentFd();
      try { tarStream.destroy(); } catch {}
      reject(err);
    };

    const finishSuccess = () => {
      if (failed) return;
      try {
        closeCurrentFd();
        if (!sawEof) {
          throw new FatalContractError(`TAR 归档截断或不完整: 缺少 EOF 全零结束块 (state=${state}, remaining=${remaining}, buf=${buf.length})`);
        }
        validator.validateSymlinkTargets();
        // 全部路径、碰撞、符号链验证通过后，再创建符号链与硬链接
        for (const s of validator.symlinks) {
          const full = path.join(destDir, ...s.normPath.split('/'));
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.symlinkSync(s.linkname, full);
        }
        for (const h of validator.hardlinks) {
          const dst = path.join(destDir, ...h.normPath.split('/'));
          const src = path.join(destDir, ...h.linkname.split('/'));
          let srcSt;
          try {
            srcSt = fs.lstatSync(src);
          } catch {
            throw new FatalContractError(`硬链接源不存在: ${h.linkname}`);
          }
          if (srcSt.isSymbolicLink() || !srcSt.isFile()) {
            throw new FatalContractError(`硬链接源必须是普通文件且非符号链: ${h.linkname}`);
          }
          totalExtracted += srcSt.size;
          if (totalExtracted > tool.maxExtractedBytes) {
            throw new FatalContractError(`硬链接实体拷贝后总字节超出 maxExtractedBytes 上限 (${totalExtracted} > ${tool.maxExtractedBytes})`);
          }
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
        resolve(pendingEntries);
      } catch (err) {
        reject(err);
      }
    };

    const processAvailable = () => {
      while (!failed && state !== 'done') {
        if (state === 'header') {
          if (buf.length < 512) return;
          const hdr = buf.subarray(0, 512);
          buf = buf.subarray(512);
          // 全零块表示 EOF
          if (hdr.every((b) => b === 0)) {
            sawEof = true;
            state = 'done';
            continue;
          }
          const rawNameField = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
          const prefixField = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
          const magic = hdr.subarray(257, 263).toString('ascii');
          const baseName = (magic.startsWith('ustar') && prefixField) ? `${prefixField}/${rawNameField}` : rawNameField;
          const rawLinkField = hdr.subarray(157, 257).toString('utf8').replace(/\0.*$/, '');
          const mode = parseTarOctal(hdr.subarray(100, 108)) & 0o777;
          const hdrSize = parseTarOctal(hdr.subarray(124, 136));
          const typeflag = String.fromCharCode(hdr[156]);
          const hdrPad = (512 - (hdrSize % 512)) % 512;

          if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L' || typeflag === 'K') {
            totalMetaBytes += hdrSize;
            if (hdrSize > 1024 * 1024 || totalMetaBytes > MAX_TOTAL_META_BYTES) {
              abortWith(new FatalContractError(`TAR 扩展元数据块超出安全上限: ${hdrSize} (累计 ${totalMetaBytes})`));
              return;
            }
            metaType = typeflag;
            metaChunks = [];
            remaining = hdrSize;
            pad = hdrPad;
            state = 'meta';
            continue;
          }

          const pax = { ...globalPax, ...nextPax };
          nextPax = {};
          if (pax['GNU.sparse.major'] || pax['GNU.sparse.name'] || pax['GNU.sparse.size'] || typeflag === 'S') {
            abortWith(new FatalContractError('归档包含禁止的稀疏文件 (sparse)'));
            return;
          }
          if (pax['SCHILY.filetype'] && pax['SCHILY.filetype'] === 'socket') {
            abortWith(new FatalContractError('归档包含禁止的 Unix socket'));
            return;
          }

          // F3: 解析 pax.size 覆盖 ustar 头 size
          let size = hdrSize;
          if (pax.size !== undefined) {
            const pSize = Number(pax.size);
            if (!Number.isSafeInteger(pSize) || pSize < 0) {
              abortWith(new FatalContractError(`PAX size 字段非法: ${pax.size}`));
              return;
            }
            size = pSize;
          }
          const dataPad = (512 - (size % 512)) % 512;

          const fullName = pax.path ?? gnuLongName ?? baseName;
          const fullLink = pax.linkpath ?? gnuLongLink ?? rawLinkField;
          gnuLongName = null;
          gnuLongLink = null;

          if (typeflag === '5') {
            if (size !== 0) {
              abortWith(new FatalContractError(`TAR 目录条目不得携带非零数据体 (${size}): ${fullName}`));
              return;
            }
            const normPath = validator.registerEntry(fullName, 'dir');
            fs.mkdirSync(path.join(destDir, ...normPath.split('/')), { recursive: true });
            pendingEntries.push({ normPath, kind: 'dir', mode: mode || 0o755, size: 0 });
            remaining = 0;
            pad = 0;
            state = 'header';
          } else if (typeflag === '2') {
            if (size !== 0) {
              abortWith(new FatalContractError(`TAR 符号链条目不得携带非零数据体 (${size}): ${fullName}`));
              return;
            }
            const normPath = validator.registerEntry(fullName, 'symlink', fullLink);
            pendingEntries.push({ normPath, kind: 'symlink', mode: 0o777, size: 0, linkname: fullLink });
            remaining = 0;
            pad = 0;
            state = 'header';
          } else if (typeflag === '1') {
            if (size !== 0) {
              abortWith(new FatalContractError(`TAR 硬链接条目不得携带非零数据体 (${size}): ${fullName}`));
              return;
            }
            const normPath = validator.registerEntry(fullName, 'hardlink', fullLink);
            pendingEntries.push({ normPath, kind: 'hardlink', mode, size: 0, linkname: fullLink });
            remaining = 0;
            pad = 0;
            state = 'header';
          } else if (typeflag === '0' || typeflag === '\0' || typeflag === '7') {
            if (totalExtracted + size > tool.maxExtractedBytes) {
              abortWith(new FatalContractError(`归档解压总字节超出 maxExtractedBytes 上限 (${totalExtracted + size} > ${tool.maxExtractedBytes})`));
              return;
            }
            const normPath = validator.registerEntry(fullName, 'file');
            const fullPath = path.join(destDir, ...normPath.split('/'));
            fs.mkdirSync(path.dirname(fullPath), { recursive: true });
            currentWriteFd = fs.openSync(fullPath, 'w', mode || 0o644);
            pendingEntries.push({ normPath, kind: 'file', mode: mode || 0o644, size });
            remaining = size;
            pad = dataPad;
            state = 'file';
          } else if (typeflag === '3' || typeflag === '4') {
            abortWith(new FatalContractError(`归档包含禁止的设备节点 (typeflag=${typeflag}): ${fullName}`));
            return;
          } else if (typeflag === '6') {
            abortWith(new FatalContractError(`归档包含禁止的 FIFO 命名管道: ${fullName}`));
            return;
          } else {
            abortWith(new FatalContractError(`归档包含不支持或危险的特殊文件类型 (typeflag=${typeflag}): ${fullName}`));
            return;
          }
        } else if (state === 'meta') {
          if (remaining > 0) {
            const take = Math.min(remaining, buf.length);
            if (take === 0) return;
            metaChunks.push(buf.subarray(0, take));
            buf = buf.subarray(take);
            remaining -= take;
            continue;
          }
          if (pad > 0) {
            const take = Math.min(pad, buf.length);
            if (take === 0) return;
            buf = buf.subarray(take);
            pad -= take;
            continue;
          }
          const combined = Buffer.concat(metaChunks);
          if (metaType === 'x') nextPax = { ...nextPax, ...parsePaxRecords(combined) };
          else if (metaType === 'g') globalPax = { ...globalPax, ...parsePaxRecords(combined) };
          else if (metaType === 'L') gnuLongName = combined.toString('utf8').replace(/\0.*$/, '');
          else if (metaType === 'K') gnuLongLink = combined.toString('utf8').replace(/\0.*$/, '');
          state = 'header';
        } else if (state === 'file') {
          if (remaining > 0) {
            const take = Math.min(remaining, buf.length);
            if (take === 0) return;
            const slice = buf.subarray(0, take);
            buf = buf.subarray(take);
            remaining -= take;
            totalExtracted += slice.length;
            if (totalExtracted > tool.maxExtractedBytes) {
              closeCurrentFd();
              abortWith(new FatalContractError(`归档解压实际字节超出 maxExtractedBytes 上限 (${totalExtracted} > ${tool.maxExtractedBytes})`));
              return;
            }
            fs.writeSync(currentWriteFd, slice);
            continue;
          }
          closeCurrentFd();
          if (pad > 0) {
            const take = Math.min(pad, buf.length);
            if (take === 0) return;
            buf = buf.subarray(take);
            pad -= take;
            continue;
          }
          state = 'header';
        } else if (state === 'skip') {
          if (remaining > 0) {
            const take = Math.min(remaining, buf.length);
            if (take === 0) return;
            buf = buf.subarray(take);
            remaining -= take;
            continue;
          }
          if (pad > 0) {
            const take = Math.min(pad, buf.length);
            if (take === 0) return;
            buf = buf.subarray(take);
            pad -= take;
            continue;
          }
          state = 'header';
        }
      }
    };

    tarStream.on('data', (chunk) => {
      if (failed) return;
      if (state === 'done') {
        trailingZeroBytes += chunk.length;
        if (!chunk.every((b) => b === 0) || trailingZeroBytes > MAX_TRAILING_ZERO_BYTES) {
          abortWith(new FatalContractError('TAR EOF 之后存在非法非零数据或尾随零字节超限'));
          return;
        }
        return;
      }
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      try {
        processAvailable();
        if (state === 'done' && buf.length > 0) {
          trailingZeroBytes += buf.length;
          if (!buf.every((b) => b === 0) || trailingZeroBytes > MAX_TRAILING_ZERO_BYTES) {
            abortWith(new FatalContractError('TAR EOF 之后存在非法非零数据或尾随零字节超限'));
            return;
          }
          buf = Buffer.alloc(0);
        }
      } catch (err) {
        abortWith(err);
      }
    });
    tarStream.on('error', (err) => abortWith(new FatalContractError(`归档流解压失败: ${err.message}`)));
    tarStream.on('end', () => {
      if (failed) return;
      try {
        processAvailable();
        closeCurrentFd();
        finishSuccess();
      } catch (err) {
        abortWith(err);
      }
    });
  });
}

async function extractTarGz(archivePath, destDir, tool) {
  const fileStream = fs.createReadStream(archivePath);
  const gunzip = zlib.createGunzip();
  fileStream.on('error', (e) => gunzip.destroy(e));
  fileStream.pipe(gunzip);
  return extractTarBufferSafely(gunzip, destDir, tool);
}

// F2: 仅信任受控目录下的 xz 实链，或通过 /usr/bin/tar 流式转出无压缩 PAX 流统一走 extractTarBufferSafely
function findTrustedXz() {
  const allowedRealPrefixes = ['/usr/bin/', '/opt/homebrew/Cellar/', '/usr/local/Cellar/'];
  for (const cand of ['/usr/bin/xz', '/opt/homebrew/bin/xz', '/usr/local/bin/xz']) {
    try {
      const real = fs.realpathSync(cand);
      if (!allowedRealPrefixes.some((p) => real.startsWith(p))) continue;
      assertNoSymlinkChain(real, 'xz 解压工具');
      const st = fs.lstatSync(real);
      if (st.isFile() && !st.isSymbolicLink()) return real;
    } catch {}
  }
  return null;
}

async function extractTarXz(archivePath, destDir, tool) {
  const xzBin = findTrustedXz();
  let cmd = xzBin;
  let args = ['-dc', '--', archivePath];
  if (!cmd) {
    const tarBin = fs.existsSync('/usr/bin/tar') ? '/usr/bin/tar' : null;
    if (!tarBin) throw new FatalContractError('缺少系统受信任 xz 或 /usr/bin/tar，无法流式解压 .tar.xz');
    // bsdtar 只读流式转出未压缩 PAX 流，统一喂入 extractTarBufferSafely 做全套头校验与实时字节止损
    cmd = tarBin;
    args = ['-cf', '-', '--format', 'pax', `@${archivePath}`];
  }
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const MAX_STDERR_BYTES = 64 * 1024;
  let stderrBytes = 0;
  const stderrChunks = [];
  child.stderr.on('data', (c) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return;
    const take = c.subarray(0, MAX_STDERR_BYTES - stderrBytes);
    stderrChunks.push(take);
    stderrBytes += take.length;
  });
  // spawn 后立即绑定 close/error Promise，避免在 await 流后才挂监听器导致竞态挂死
  const closePromise = new Promise((resolve) => {
    let settled = false;
    const done = (info) => { if (!settled) { settled = true; resolve(info); } };
    child.once('error', (err) => done({ error: err, code: null }));
    child.once('close', (code, signal) => done({ error: null, code, signal }));
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch {}
    try { child.stdout.destroy(new FatalContractError(`.tar.xz 流式解压超时 (${EXTRACT_TIMEOUT_MS}ms)`)); } catch {}
  }, EXTRACT_TIMEOUT_MS);
  if (timer.unref) timer.unref();
  try {
    const res = await extractTarBufferSafely(child.stdout, destDir, tool);
    const exitInfo = await closePromise;
    if (timedOut) {
      throw new FatalContractError(`.tar.xz 流式解压超时 (${EXTRACT_TIMEOUT_MS}ms)`);
    }
    if (exitInfo.error || exitInfo.code !== 0) {
      const errText = Buffer.concat(stderrChunks).toString('utf8').trim();
      throw new FatalContractError(`.tar.xz 流式解压失败 (exit=${exitInfo.code}): ${exitInfo.error?.message || errText}`);
    }
    return res;
  } catch (err) {
    try { child.kill('SIGKILL'); } catch {}
    await Promise.race([closePromise, sleep(2000)]);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ── ZIP（跨平台纯 Node 流式读取与实际解压字节止损） ────────────────────────

function readZipCentralDirectory(fd, fileSize) {
  const tailLen = Math.min(fileSize, 65557);
  const tail = Buffer.alloc(tailLen);
  fs.readSync(fd, tail, 0, tailLen, fileSize - tailLen);
  let eocdOffset = -1;
  for (let i = tailLen - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tailLen) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new FatalContractError('ZIP 归档缺少合法尾对齐的中央目录结束记录 (EOCD)');
  const totalEntries = tail.readUInt16LE(eocdOffset + 10);
  const cdSize = tail.readUInt32LE(eocdOffset + 12);
  const cdOffset = tail.readUInt32LE(eocdOffset + 16);
  // F3: 拒绝 ZIP64 哨兵值
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new FatalContractError('不支持 ZIP64 哨兵值归档');
  }
  if (cdOffset + cdSize > fileSize) throw new FatalContractError('ZIP 中央目录边界非法');

  const cd = Buffer.alloc(cdSize);
  fs.readSync(fd, cd, 0, cdSize, cdOffset);
  const entries = [];
  let pos = 0;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) {
      throw new FatalContractError('ZIP 中央目录头损坏');
    }
    const flags = cd.readUInt16LE(pos + 8);
    const method = cd.readUInt16LE(pos + 10);
    const compSize = cd.readUInt32LE(pos + 20);
    const uncompSize = cd.readUInt32LE(pos + 24);
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    const extAttr = cd.readUInt32LE(pos + 38);
    const localOffset = cd.readUInt32LE(pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cd.length) {
      throw new FatalContractError('ZIP 中央目录条目长度越界');
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new FatalContractError('ZIP 条目含不支持的 ZIP64 哨兵值');
    }
    const rawName = cd.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    entries.push({ flags, method, compSize, extAttr, localOffset, rawName });
    pos = nextPos;
  }
  return entries;
}

export async function extractZipSafely(archivePath, destDir, tool) {
  const st = fs.statSync(archivePath);
  const fd = fs.openSync(archivePath, 'r');
  try {
    const entries = readZipCentralDirectory(fd, st.size);
    const validator = createArchiveValidator(tool);
    let totalExtracted = 0;

    for (const e of entries) {
      if ((e.flags & 0x01) !== 0) {
        throw new FatalContractError(`ZIP 禁止加密条目: ${e.rawName}`);
      }
      if (e.method !== 0 && e.method !== 8) {
        throw new FatalContractError(`ZIP 不支持的压缩方式 (${e.method}): ${e.rawName}`);
      }
      // 低 16 位 Windows 属性：拒 FILE_ATTRIBUTE_REPARSE_POINT (0x0400)
      if ((e.extAttr & 0x0400) !== 0) {
        throw new FatalContractError(`ZIP 条目包含 Windows 重解析点属性: ${e.rawName}`);
      }
      // 高 16 位 Unix S_IFMT：仅放行 0 / 0o100000 (普通文件) / 0o040000 (目录)
      const unixType = (e.extAttr >>> 16) & 0o170000;
      if (unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000) {
        throw new FatalContractError(`ZIP 条目包含非法 Unix 特殊文件位 (0o${unixType.toString(8)}): ${e.rawName}`);
      }
      // F3: 同时识别 Windows 目录属性位 0x0010
      const isWinDir = (e.extAttr & 0x0010) !== 0;
      const isDir = e.rawName.endsWith('/') || e.rawName.endsWith('\\') || unixType === 0o040000 || isWinDir;
      const normPath = validator.registerEntry(e.rawName, isDir ? 'dir' : 'file');
      const targetPath = path.join(destDir, ...normPath.split('/'));
      // 提取前复核目标父目录链无符号链/重解析点
      assertNoSymlinkChain(path.dirname(targetPath), 'ZIP 解压父目录');
      if (isDir) {
        fs.mkdirSync(targetPath, { recursive: true });
        continue;
      }

      if (e.localOffset + 30 > st.size) {
        throw new FatalContractError(`ZIP Local File Header 偏移越界: ${e.rawName}`);
      }
      const lfh = Buffer.alloc(30);
      fs.readSync(fd, lfh, 0, 30, e.localOffset);
      if (lfh.readUInt32LE(0) !== 0x04034b50) {
        throw new FatalContractError(`ZIP Local File Header 损坏: ${e.rawName}`);
      }
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      const dataStart = e.localOffset + 30 + lfhNameLen + lfhExtraLen;
      const dataEnd = dataStart + e.compSize;
      if (dataEnd > st.size) {
        throw new FatalContractError(`ZIP 压缩数据边界非法: ${e.rawName}`);
      }

      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const unixMode = ((e.extAttr >>> 16) & 0o777) || 0o644;
      // F3: 空文件不提前创建未关闭的 inStream，同时拒绝 compSize=0 && method=8（防 dataEnd-1 越界）
      if (e.compSize === 0 && e.method === 8) {
        throw new FatalContractError(`ZIP DEFLATE 条目压缩长度非法为 0: ${e.rawName}`);
      }
      if (e.compSize === 0 && e.method === 0) {
        fs.writeFileSync(targetPath, Buffer.alloc(0), { mode: unixMode });
        continue;
      }
      const inStream = fs.createReadStream(archivePath, { start: dataStart, end: Math.max(dataStart, dataEnd - 1) });
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          totalExtracted += chunk.length;
          if (totalExtracted > tool.maxExtractedBytes) {
            cb(new FatalContractError(`ZIP 实际解压字节超出 maxExtractedBytes 上限 (${totalExtracted} > ${tool.maxExtractedBytes})`));
            return;
          }
          cb(null, chunk);
        },
      });
      const outStream = fs.createWriteStream(targetPath, { mode: unixMode });
      if (e.method === 0) {
        await pipeline(inStream, counter, outStream);
      } else {
        const inflate = zlib.createInflateRaw();
        await pipeline(inStream, inflate, counter, outStream);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

// ── PortableGit .7z.exe（仅限受信任静态 7z，禁执行 SFX） ────────────────────

function findTrustedSevenZip() {
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\7-Zip\\7z.exe',
        'C:\\Program Files (x86)\\7-Zip\\7z.exe',
      ]
    : [];
  for (const p of candidates) {
    try {
      assertNoSymlinkChain(p, '7z 解压工具');
      const st = fs.lstatSync(p);
      if (st.isFile() && !st.isSymbolicLink()) return p;
    } catch {}
  }
  return null;
}

export function extract7zSfxSafely(archivePath, destDir, tool, {
  sevenZipPath = null,
  spawnSyncFn = spawnSync,
} = {}) {
  const sevenZip = sevenZipPath || findTrustedSevenZip();
  if (!sevenZip) {
    throw new FatalContractError('缺少受信任的静态解压工具 7z（C:\\Program Files\\7-Zip\\7z.exe），严禁直接执行自解压 .exe');
  }
  const listRes = spawnSyncFn(
    sevenZip,
    ['l', '-slt', '-sccUTF-8', '-p', '--', archivePath],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: EXTRACT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (listRes.error || listRes.status !== 0) {
    throw new FatalContractError(`7z 预检失败: ${listRes.error?.message || listRes.stderr}`);
  }
  const validator = createArchiveValidator(tool);
  // R2: 用整行正则定位分隔线，缺失分隔线或解析出 0 条有效条目立即 fail-closed 拒收，严禁跳过预检执行 7z x
  const stdoutText = String(listRes.stdout || '');
  const sepMatch = /^-{10,}\r?$/m.exec(stdoutText);
  if (!sepMatch) {
    throw new FatalContractError('7z 预检输出缺少条目分隔线，拒绝执行解压');
  }
  const bodyAfterSep = stdoutText.slice(sepMatch.index + sepMatch[0].length);
  const blocks = bodyAfterSep.split(/\r?\n\r?\n/);
  let declaredTotal = 0;
  let parsedEntryCount = 0;
  for (const block of blocks) {
    const fields = {};
    for (const line of block.split(/\r?\n/)) {
      const eq = line.indexOf(' = ');
      if (eq > 0) fields[line.slice(0, eq).trim()] = line.slice(eq + 3);
    }
    if (!fields.Path) continue;
    parsedEntryCount += 1;
    if (fields.Encrypted === '+') {
      throw new FatalContractError(`7z 条目禁止加密: ${fields.Path}`);
    }
    if (fields['Alternate Stream'] && fields['Alternate Stream'] !== '-') {
      throw new FatalContractError(`7z 条目含 NTFS 备用数据流 (ADS): ${fields.Path}`);
    }
    const attrs = String(fields.Attributes || '');
    if (attrs.includes('L') || attrs.includes('l') || fields['Symbolic Link']) {
      throw new FatalContractError(`7z 条目含禁止的符号链或重解析点: ${fields.Path}`);
    }
    if (fields['Hard Link']) {
      validator.registerEntry(fields.Path, 'hardlink', fields['Hard Link']);
      if (validator.hardlinks.length > tool.maxEntries) {
        throw new FatalContractError(`7z 硬链接条目超出 maxEntries 上限`);
      }
      continue;
    }
    const isDir = attrs.startsWith('D') || fields.Folder === '+';
    validator.registerEntry(fields.Path, isDir ? 'dir' : 'file');
    if (!isDir && fields.Size) {
      declaredTotal += Number(fields.Size) || 0;
      if (declaredTotal > tool.maxExtractedBytes) {
        throw new FatalContractError(`7z 解压声明总字节超出 maxExtractedBytes 上限`);
      }
    }
  }
  if (parsedEntryCount === 0) {
    throw new FatalContractError('7z 预检未解析出任何有效条目，拒绝执行解压');
  }
  const extRes = spawnSyncFn(
    sevenZip,
    ['x', '-y', '-sccUTF-8', '-p', `-o${destDir}`, '--', archivePath],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: EXTRACT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (extRes.error || extRes.status !== 0) {
    throw new FatalContractError(`7z 解压失败: ${extRes.error?.message || extRes.stderr}`);
  }
  // 先复核无越界符号链，再做硬链接白名单普通文件实体拷贝
  checkNoEscapingSymlinks(destDir, fs.realpathSync(destDir));
  for (const h of validator.hardlinks) {
    const dst = path.join(destDir, ...h.normPath.split('/'));
    const src = path.join(destDir, ...h.linkname.split('/'));
    let srcSt;
    try { srcSt = fs.lstatSync(src); } catch {
      throw new FatalContractError(`7z 硬链接源不存在: ${h.linkname}`);
    }
    if (srcSt.isSymbolicLink() || !srcSt.isFile()) {
      throw new FatalContractError(`7z 硬链接源必须是普通文件且非符号链: ${h.linkname}`);
    }
    fs.rmSync(dst, { force: true });
    fs.copyFileSync(src, dst);
  }
  const actualTotal = sumDirBytes(destDir);
  if (actualTotal > tool.maxExtractedBytes) {
    throw new FatalContractError(`7z 解压实际总字节超出 maxExtractedBytes 上限 (${actualTotal} > ${tool.maxExtractedBytes})`);
  }
  for (const reqRel of [['cmd', 'git.exe'], ['bin', 'bash.exe']]) {
    const p = path.join(destDir, ...reqRel);
    let lst;
    try { lst = fs.lstatSync(p); } catch {
      throw new FatalContractError(`PortableGit 归档缺少必需文件: ${reqRel.join('/')}`);
    }
    if (!lst.isFile() || lst.isSymbolicLink()) {
      throw new FatalContractError(`PortableGit 必需文件必须是普通文件且非符号链: ${reqRel.join('/')}`);
    }
  }
}

function sumDirBytes(dir) {
  let total = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) total += sumDirBytes(full);
    else if (ent.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

// ── 架构校验、签名与组装 ────────────────────────────────────────────────────

function detectBinaryArch(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(64);
    const n = fs.readSync(fd, buf, 0, 64, 0);
    if (n < 4) return { kind: 'unknown' };
    // Shebang 脚本（如 npm/npx 包装或本地测试桩脚本）
    if (buf[0] === 0x23 && buf[1] === 0x21) return { kind: 'script' };
    // PE (MZ)
    if (buf[0] === 0x4d && buf[1] === 0x5a && n >= 64) {
      const peOff = buf.readUInt32LE(0x3c);
      const peBuf = Buffer.alloc(6);
      fs.readSync(fd, peBuf, 0, 6, peOff);
      if (peBuf.toString('ascii', 0, 4) === 'PE\0\0') {
        const machine = peBuf.readUInt16LE(4);
        if (machine === 0x8664) return { kind: 'pe', arch: 'x64' };
        if (machine === 0xaa64) return { kind: 'pe', arch: 'arm64' };
      }
      return { kind: 'pe', arch: 'unknown' };
    }
    // Mach-O 64 LE / BE / FAT
    const magicLE = buf.readUInt32LE(0);
    const magicBE = buf.readUInt32BE(0);
    if (magicLE === 0xfeedfacf && n >= 8) {
      const cpu = buf.readUInt32LE(4);
      if (cpu === 0x0100000c) return { kind: 'macho', arch: 'arm64' };
      if (cpu === 0x01000007) return { kind: 'macho', arch: 'x64' };
      return { kind: 'macho', arch: 'unknown' };
    }
    if (magicBE === 0xcafebabe && n >= 8) {
      // 区分 Java .class 与 Mach-O FAT：nfat_arch 须在 1..32 范围内并校验各 slice cputype
      const nfat = buf.readUInt32BE(4);
      if (nfat > 0 && nfat <= 32) {
        const archSet = new Set();
        for (let i = 0; i < nfat; i += 1) {
          const sliceOff = 8 + i * 20;
          const fatArch = Buffer.alloc(4);
          const got = fs.readSync(fd, fatArch, 0, 4, sliceOff);
          if (got !== 4) return { kind: 'other' };
          const cpu = fatArch.readUInt32BE(0);
          if (cpu === 0x0100000c) archSet.add('arm64');
          else if (cpu === 0x01000007) archSet.add('x64');
        }
        const arches = [...archSet];
        if (arches.length > 0) return { kind: 'macho', arch: arches.length > 1 ? 'universal' : arches[0], arches };
      }
      return { kind: 'other' };
    }
    return { kind: 'other' };
  } catch {
    return { kind: 'unknown' };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function verifyBinaryArch(filePath, targetPlatform, targetArch, emulated, {
  archiveType = 'tar.gz',
  relPath = '',
} = {}) {
  const info = detectBinaryArch(filePath);
  // F6: raw 原生二进制严格要求 Mach-O/PE 且架构匹配；other/unknown（ELF/HTML/垃圾文件）一律硬拒
  if (archiveType === 'raw') {
    if (info.kind !== 'macho' && info.kind !== 'pe') {
      throw new FatalContractError(`raw 原生二进制魔数非法 (${info.kind}): ${filePath}`);
    }
  } else if (info.kind === 'script') {
    return info;
  } else if (info.kind === 'other' || info.kind === 'unknown') {
    // 仅允许非 raw 归档中的 .cmd / .js 合法无 NUL 文本入口脚本
    if (/\.(cmd|js)$/i.test(relPath || filePath)) {
      const sample = fs.readFileSync(filePath).subarray(0, 4096);
      if (!sample.includes(0x00)) return { kind: 'text-script' };
    }
    throw new FatalContractError(`二进制魔数未知或不受支持 (${info.kind}): ${filePath}`);
  }
  if (targetPlatform === 'darwin') {
    if (info.kind !== 'macho') {
      throw new FatalContractError(`目标为 ${targetPlatform}-${targetArch} 但文件不是 Mach-O: ${filePath}`);
    }
    if (!emulated && info.arch !== 'universal' && info.arch !== targetArch) {
      throw new FatalContractError(`Mach-O 架构不匹配: 期望 ${targetArch}，实际 ${info.arch} (${filePath})`);
    }
  } else if (targetPlatform === 'win32') {
    if (info.kind !== 'pe') {
      throw new FatalContractError(`目标为 ${targetPlatform}-${targetArch} 但文件不是 PE: ${filePath}`);
    }
    if (emulated) {
      if (!(targetArch === 'arm64' && (info.arch === 'x64' || info.arch === 'arm64'))) {
        throw new FatalContractError(`PE 模拟运行仅允许 win32-arm64 加载 x64/arm64 二进制，实际 ${targetArch}/${info.arch}`);
      }
    } else if (info.arch !== targetArch) {
      throw new FatalContractError(`PE 架构不匹配: 期望 ${targetArch}，实际 ${info.arch} (${filePath})`);
    }
  }
  return info;
}

function singleTopDir(dir) {
  const names = fs.readdirSync(dir);
  if (names.length === 1) {
    const only = path.join(dir, names[0]);
    if (fs.lstatSync(only).isDirectory()) return only;
  }
  return dir;
}

function copyTree(src, dst) {
  const lst = fs.lstatSync(src);
  if (lst.isSymbolicLink()) {
    const linkTarget = fs.readlinkSync(src);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.symlinkSync(linkTarget, dst);
    return;
  }
  if (lst.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      copyTree(path.join(src, name), path.join(dst, name));
    }
    return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  fs.chmodSync(dst, lst.mode & 0o777);
}

function integrateExtractedTool(extractedDir, stageDir, tool, targetPlatform) {
  const win = targetPlatform === 'win32';
  const layout = tool.layout;

  if (layout && layout.mode === 'git') {
    const dst = path.join(stageDir, 'git');
    copyTree(extractedDir, dst);
    // M6: 提取 PortableGit 内自带 LICENSE.txt 与 MSYS2 版权/版本声明
    const licDst = path.join(stageDir, 'licenses');
    fs.mkdirSync(licDst, { recursive: true });
    for (const rel of ['LICENSE.txt', 'etc/package-versions.txt', 'ReleaseNotes.html']) {
      const src = path.join(dst, ...rel.split('/'));
      if (fs.existsSync(src) && fs.lstatSync(src).isFile()) {
        fs.copyFileSync(src, path.join(licDst, `git-${path.basename(rel)}`));
      }
    }
    return;
  }

  if (layout && layout.mode === 'node-dist') {
    const root = singleTopDir(extractedDir);
    if (win) {
      copyTree(root, path.join(stageDir, 'bin'));
    } else {
      for (const sub of ['bin', 'lib']) {
        const p = path.join(root, sub);
        if (fs.existsSync(p)) copyTree(p, path.join(stageDir, sub));
      }
    }
    const lic = path.join(root, 'LICENSE');
    if (fs.existsSync(lic)) {
      fs.mkdirSync(path.join(stageDir, 'licenses'), { recursive: true });
      fs.copyFileSync(lic, path.join(stageDir, 'licenses', 'node-LICENSE'));
    }
    return;
  }

  if (layout && layout.mode === 'flat-bin') {
    const root = singleTopDir(extractedDir);
    const binDir = path.join(stageDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const fname of layout.binaries || []) {
      const src = path.join(root, fname);
      if (!fs.existsSync(src)) throw new FatalContractError(`工具 ${tool.name} 归档内缺失预期二进制: ${fname}`);
      const dst = path.join(binDir, path.basename(fname));
      fs.copyFileSync(src, dst);
      if (!win) fs.chmodSync(dst, 0o755);
    }
    for (const lfile of layout.licenses || []) {
      const src = path.join(root, lfile);
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(path.join(stageDir, 'licenses'), { recursive: true });
      fs.copyFileSync(src, path.join(stageDir, 'licenses', `${tool.name}-${path.basename(lfile)}`));
    }
    if (tool.name === 'cloudflared') {
      const licDst = path.join(stageDir, 'licenses');
      fs.mkdirSync(licDst, { recursive: true });
      const noticePath = path.join(licDst, 'cloudflared-APACHE-2.0-NOTICE.txt');
      if (!fs.existsSync(noticePath)) {
        fs.writeFileSync(
          noticePath,
          `cloudflared ${tool.version}\nLicensed under the Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0).\nCopyright Cloudflare, Inc.\n`,
          'utf8',
        );
      }
    }
    return;
  }

  // 默认：保留归档内相对结构（适用于已按 bin/...、licenses/... 组织好的归档）
  copyTree(extractedDir, stageDir);
}

function signMacBinaries(stageDir, targetPlatform, signedMode) {
  if (targetPlatform !== 'darwin' || process.platform !== 'darwin' || signedMode === 'none') return;
  const identity = signedMode === 'adhoc' ? '-' : String(process.env.APPLE_SIGNING_IDENTITY).trim();
  const isDeveloperId = identity.startsWith('Developer ID Application:');
  const binDir = path.join(stageDir, 'bin');
  if (!fs.existsSync(binDir)) return;

  for (const name of fs.readdirSync(binDir)) {
    const full = path.join(binDir, name);
    const lst = fs.lstatSync(full);
    if (lst.isSymbolicLink() || !lst.isFile()) continue;
    const archInfo = detectBinaryArch(full);
    if (archInfo.kind !== 'macho') continue;

    const args = ['--force', '--options', 'runtime'];
    if (name === 'node') {
      // M7: macOS 签 node 时 entitlements-node.plist 缺失直接硬失败，绝不静默跳过
      if (!fs.existsSync(ENTITLEMENTS_NODE_PLIST)) {
        throw new FatalContractError(`缺少必需的 Node entitlements 文件: ${ENTITLEMENTS_NODE_PLIST}`);
      }
      args.push('--entitlements', ENTITLEMENTS_NODE_PLIST);
    }
    if (isDeveloperId) args.push('--timestamp');
    args.push('--sign', identity, full);

    const codesignBin = fs.existsSync('/usr/bin/codesign') ? '/usr/bin/codesign' : 'codesign';
    const signRes = spawnSync(codesignBin, args, { encoding: 'utf8', timeout: 30_000 });
    if (signRes.error || signRes.status !== 0) {
      throw new FatalContractError(`codesign 签名失败 (${name}): ${signRes.error?.message || signRes.stderr}`);
    }
    const verRes = spawnSync(codesignBin, ['--verify', '--strict', full], { encoding: 'utf8', timeout: 15_000 });
    if (verRes.error || verRes.status !== 0) {
      throw new FatalContractError(`codesign 校验失败 (${name}): ${verRes.error?.message || verRes.stderr}`);
    }
  }
}

export function runPostSignSmokeTests(stageDir, tools, target) {
  const hostTarget = `${process.platform}-${process.arch}`;
  if (target !== hostTarget) return;
  const stageBinDir = path.join(stageDir, 'bin');
  const sep = process.platform === 'win32' ? ';' : ':';
  const env = {
    ...process.env,
    UV_NO_PROGRESS: '1',
    NO_UPDATE_NOTIFIER: '1',
    DISABLE_AUTOUPDATER: '1',
  };
  let existingPath = '';
  if (process.platform === 'win32') {
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === 'path') {
        if (typeof env[k] === 'string' && env[k]) existingPath = existingPath ? `${existingPath};${env[k]}` : env[k];
        delete env[k];
      }
    }
  } else {
    existingPath = env.PATH || '';
  }
  env.PATH = existingPath ? `${stageBinDir}${sep}${existingPath}` : stageBinDir;
  // M7: 遍历每个工具的全部可执行 bin/ 入口（涵盖 uv、uvx、rg、cloudflared、node、npm、npx 等）
  for (const tool of Object.values(tools)) {
    const entries = tool.requiredFiles.filter((f) => f.startsWith('bin/') && !f.endsWith('.cmd') && !f.endsWith('.js'));
    for (const entry of entries) {
      const full = path.join(stageDir, ...entry.split('/'));
      if (!fs.existsSync(full)) continue;
      const res = spawnSync(full, ['--version'], { encoding: 'utf8', timeout: 10_000, env, windowsHide: true });
      if (res.error || res.status !== 0) {
        throw new FatalContractError(`签后烟测失败 (${entry} --version, exit=${res.status}): ${res.error?.message || res.stderr}`);
      }
    }
  }
}

function isAllowedNpmRelativeSymlink(stageReal, relPath, fullPath, targetPlatform) {
  if (targetPlatform === 'win32') return null;
  if (relPath !== 'bin/npm' && relPath !== 'bin/npx') return null;
  const linkRaw = fs.readlinkSync(fullPath);
  if (!linkRaw || path.isAbsolute(linkRaw) || CTRL_CHAR_RE.test(linkRaw)) {
    throw new FatalContractError(`npm/npx 符号链必须为相对路径: ${relPath} -> ${linkRaw}`);
  }
  const npmBinReal = fs.realpathSync(path.join(stageReal, 'lib', 'node_modules', 'npm', 'bin'));
  const targetReal = fs.realpathSync(fullPath);
  const relToNpmBin = path.relative(npmBinReal, targetReal);
  const relToStage = path.relative(stageReal, targetReal);
  if (!relToNpmBin || relToNpmBin.startsWith('..') || path.isAbsolute(relToNpmBin) || relToStage.startsWith('..') || path.isAbsolute(relToStage)) {
    throw new FatalContractError(`npm/npx 符号链越界逃逸: ${relPath} -> ${targetReal}`);
  }
  const targetSt = fs.lstatSync(targetReal);
  if (!targetSt.isFile() || (targetSt.mode & 0o111) === 0) {
    throw new FatalContractError(`npm/npx 符号链目标必须为可执行普通文件: ${relPath} -> ${targetReal}`);
  }
  return { name: path.basename(targetReal), size: targetSt.size, sha256: sha256File(targetReal) };
}

function writeThirdPartyNotices(stageDir, tools) {
  const licDir = path.join(stageDir, 'licenses');
  fs.mkdirSync(licDir, { recursive: true });
  const lines = [
    '# Third-Party Runtime Notices',
    '',
    'This bundle includes the following third-party runtime components:',
    '',
  ];
  for (const tool of Object.values(tools)) {
    lines.push(`## ${tool.name} ${tool.version}`);
    lines.push(`- License: ${tool.license}`);
    if (tool.emulated) lines.push('- Architecture: emulated (amd64 on arm64)');
    if (tool.sourceUrl) lines.push(`- Source URL: ${tool.sourceUrl}`);
    if (tool.writtenOffer) lines.push(`- Written Source Offer: ${tool.writtenOffer}`);
    lines.push('');
  }
  fs.writeFileSync(path.join(licDir, 'THIRD_PARTY_RUNTIME_NOTICES.md'), lines.join('\n'), 'utf8');
}

export function collectManagedFiles(stageDir, tools, targetPlatform = process.platform) {
  const stageReal = fs.realpathSync(stageDir);
  const managedPaths = new Set();
  const npmEntries = {};

  for (const tool of Object.values(tools)) {
    for (const rf of tool.requiredFiles) {
      if (rf.includes('node_modules/npm/')) continue;
      managedPaths.add(rf);
    }
  }
  const licDir = path.join(stageReal, 'licenses');
  if (fs.existsSync(licDir) && !fs.lstatSync(licDir).isSymbolicLink()) {
    for (const n of fs.readdirSync(licDir)) {
      const full = path.join(licDir, n);
      const lst = fs.lstatSync(full);
      if (lst.isFile() && !lst.isSymbolicLink()) {
        managedPaths.add(`licenses/${n}`);
      }
    }
  }

  const files = [];
  for (const rel of [...managedPaths].sort()) {
    if (!isSafeRelativePath(rel) || rel.includes('node_modules/npm/')) continue;
    const full = path.join(stageReal, ...rel.split('/'));
    const lst = fs.lstatSync(full);
    if (lst.isSymbolicLink()) {
      // F1: macOS/Linux 官方 Node 包 bin/npm、bin/npx 为指向 ../lib/node_modules/npm/bin/ 的包内相对软链；
      // 校验实体目标安全并记录哈希至 manifest.tools.node.npmEntries，不写入 manifest.files（保持不含 node_modules/npm/ 契约）。
      const npmMeta = isAllowedNpmRelativeSymlink(stageReal, rel, full, targetPlatform);
      if (npmMeta) {
        npmEntries[path.basename(rel)] = npmMeta;
        continue;
      }
      throw new FatalContractError(`受管文件必须是普通文件且非符号链: ${rel}`);
    }
    if (!lst.isFile()) {
      throw new FatalContractError(`受管文件必须是普通文件: ${rel}`);
    }
    const executable = rel.startsWith('bin/') || rel.endsWith('.exe');
    if (process.platform !== 'win32' && targetPlatform !== 'win32' && executable && (lst.mode & 0o111) === 0 && !rel.endsWith('.js')) {
      throw new FatalContractError(`可执行入口缺少执行权限位: ${rel}`);
    }
    files.push({
      path: rel,
      size: lst.size,
      sha256: sha256File(full),
      executable: executable && !rel.endsWith('.js'),
    });
  }
  return { files, npmEntries };
}

function computeLockTargetSha256(tools) {
  const ordered = {};
  for (const k of Object.keys(tools).sort()) ordered[k] = tools[k];
  return sha256Buffer(Buffer.from(JSON.stringify(ordered), 'utf8'));
}

function buildManifest(stageDir, target, tools, signatureMode, targetPlatform) {
  const { files, npmEntries } = collectManagedFiles(stageDir, tools, targetPlatform);
  const manifestTools = {};
  let npmVersion = null;
  for (const tool of Object.values(tools)) {
    const entry = tool.requiredFiles.find((f) => f.startsWith('bin/') || f.startsWith('git/cmd/')) || tool.requiredFiles[0] || null;
    const tObj = {
      version: tool.version,
      license: tool.license,
      emulated: tool.emulated,
      entry,
    };
    if (tool.name === 'node' && Object.keys(npmEntries).length > 0) {
      tObj.npmEntries = npmEntries;
    }
    manifestTools[tool.name] = tObj;
    if (tool.npmVersion) npmVersion = tool.npmVersion;
  }
  return {
    schemaVersion: 1,
    target,
    generatedAt: new Date().toISOString(),
    signatureMode,
    lockTargetSha256: computeLockTargetSha256(tools),
    ...(npmVersion ? { npmVersion } : {}),
    tools: manifestTools,
    files,
  };
}

function checkNoEscapingSymlinks(rootDir, rootReal) {
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        let target;
        try {
          target = fs.realpathSync(full);
        } catch {
          throw new FatalContractError(`输出目录包含悬空或不可解析符号链: ${full}`);
        }
        const rel = path.relative(rootReal, target);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new FatalContractError(`输出目录包含越界符号链: ${full} -> ${target}`);
        }
      } else if (ent.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(rootDir);
}

// ── --verify-only（零网络、零写盘） ──────────────────────────────────────────

function verifyOnly(opts) {
  assertNoSymlinkChain(opts.outDir, '输出目录');
  if (!fs.existsSync(opts.outDir)) {
    throw new FatalContractError(`输出目录不存在: ${opts.outDir}`);
  }
  const outReal = fs.realpathSync(opts.outDir);

  const entries = fs.readdirSync(opts.outDir);
  if (entries.includes('.partial')) {
    throw new FatalContractError(`输出目录包含部分产物标记 (.partial)，禁止通过 --verify-only`);
  }

  const manifestPath = path.join(opts.outDir, 'manifest.json');
  let mst;
  try {
    mst = fs.lstatSync(manifestPath);
  } catch {
    throw new FatalContractError(`随包清单缺失: ${manifestPath}`);
  }
  if (mst.isSymbolicLink() || !mst.isFile()) {
    throw new FatalContractError(`随包清单必须是普通文件且非符号链: ${manifestPath}`);
  }
  if (mst.size > MAX_MANIFEST_BYTES) {
    throw new FatalContractError(`随包清单超出 1 MiB 限制 (${mst.size} > ${MAX_MANIFEST_BYTES})`);
  }

  const manifest = parseSafeJsonObject(fs.readFileSync(manifestPath, 'utf8'), '随包清单 manifest.json');
  if (manifest.schemaVersion !== 1) {
    throw new FatalContractError(`清单 schemaVersion 必须为 1`);
  }
  if (typeof manifest.target !== 'string' || !manifest.target) {
    throw new FatalContractError(`清单缺少合法 target`);
  }
  if (typeof manifest.generatedAt !== 'string' || !ISO_UTC_RE.test(manifest.generatedAt)) {
    throw new FatalContractError(`清单 generatedAt 须为 ISO-8601 UTC`);
  }
  if (!ALLOWED_SIGNATURE_MODES.has(manifest.signatureMode)) {
    throw new FatalContractError(`清单 signatureMode 非法: ${String(manifest.signatureMode)}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new FatalContractError(`清单 files 数组缺失或为空`);
  }

  // F1: 若清单记录了 node.npmEntries（macOS/Linux bin/npm、bin/npx 相对软链），独立验核其指向与实体哈希
  const nodeMeta = manifest.tools && typeof manifest.tools === 'object' ? manifest.tools.node : null;
  if (nodeMeta && nodeMeta.npmEntries && typeof nodeMeta.npmEntries === 'object' && !Array.isArray(nodeMeta.npmEntries)) {
    assertNoSymlinkChain(path.join(outReal, 'lib', 'node_modules', 'npm', 'bin'), 'npm bin 目录');
    for (const [entryName, expected] of Object.entries(nodeMeta.npmEntries)) {
      if (entryName !== 'npm' && entryName !== 'npx') {
        throw new FatalContractError(`清单 npmEntries 含非法入口名: ${entryName}`);
      }
      if (
        !expected
        || typeof expected !== 'object'
        || Array.isArray(expected)
        || typeof expected.sha256 !== 'string'
        || !SHA256_RE.test(expected.sha256)
        || !Number.isInteger(expected.size)
        || expected.size < 0
      ) {
        throw new FatalContractError(`清单 npmEntries.${entryName} 格式非法`);
      }
      const linkPath = path.join(outReal, 'bin', entryName);
      const checked = isAllowedNpmRelativeSymlink(outReal, `bin/${entryName}`, linkPath, manifest.target.startsWith('win32-') ? 'win32' : 'darwin');
      if (
        !checked
        || checked.size !== expected.size
        || checked.sha256 !== expected.sha256
        || (expected.name !== undefined && checked.name !== expected.name)
      ) {
        throw new FatalContractError(`npm 入口符号链实体校验失败: bin/${entryName}`);
      }
    }
  }

  for (const f of manifest.files) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      throw new FatalContractError('清单 files 条目必须是对象');
    }
    if (!isSafeRelativePath(f.path)) {
      throw new FatalContractError(`清单包含非法文件路径: ${String(f.path)}`);
    }
    if (f.path.includes('node_modules/npm/')) {
      throw new FatalContractError(`清单不得包含 node_modules/npm 附属小文件: ${f.path}`);
    }
    if (typeof f.sha256 !== 'string' || !SHA256_RE.test(f.sha256)) {
      throw new FatalContractError(`清单文件 sha256 非法: ${f.path}`);
    }
    const full = path.join(outReal, ...f.path.split('/'));
    let fst;
    try {
      fst = fs.lstatSync(full);
    } catch {
      throw new FatalContractError(`受管文件缺失: ${f.path}`);
    }
    if (fst.isSymbolicLink() || !fst.isFile()) {
      throw new FatalContractError(`受管文件不得为符号链且须为普通文件: ${f.path}`);
    }
    if (fst.size !== f.size) {
      throw new FatalContractError(`受管文件大小不符 (${f.path}): 期望 ${f.size}，实际 ${fst.size}`);
    }
    const actualSha = sha256File(full);
    if (actualSha !== f.sha256) {
      throw new FatalContractError(`受管文件 SHA-256 不符 (${f.path}): 期望 ${f.sha256}，实际 ${actualSha}`);
    }
    if (process.platform !== 'win32' && f.executable && (fst.mode & 0o111) === 0) {
      throw new FatalContractError(`受管可执行文件缺失执行权限位: ${f.path}`);
    }
  }

  checkNoEscapingSymlinks(outReal, outReal);
  process.stdout.write(`✓ verify-only 通过: ${opts.outDir} (${manifest.files.length} 个受管文件, signatureMode=${manifest.signatureMode})\n`);
}

function readExistingManifestMeta(outDir) {
  const mPath = path.join(outDir, 'manifest.json');
  try {
    const st = fs.lstatSync(mPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_MANIFEST_BYTES) return null;
    const obj = parseSafeJsonObject(fs.readFileSync(mPath, 'utf8'), '现有 manifest.json');
    return {
      signatureMode: obj.signatureMode || null,
      target: obj.target || null,
      lockTargetSha256: obj.lockTargetSha256 || null,
    };
  } catch {
    return null;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetry(src, dst, renameFn = fs.renameSync) {
  const retryable = new Set(['EPERM', 'EACCES', 'EBUSY']);
  let lastErr;
  for (let i = 0; i < 5; i += 1) {
    try {
      renameFn(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (!retryable.has(err?.code) || i === 4) throw err;
      sleepSync(50 + i * 25);
    }
  }
  throw lastErr;
}

// F5: backupDir 独立于 tmpRoot，换入失败且回滚失败时保留 backupDir 并打印明确恢复路径，严禁被 finally 误删。
export function atomicSwapDir(stageDir, outDir, renameFn = fs.renameSync) {
  const backupDir = `${outDir}.bak-${process.pid}-${Date.now()}`;
  const hadOld = fs.existsSync(outDir);
  if (hadOld) renameWithRetry(outDir, backupDir, renameFn);
  try {
    renameWithRetry(stageDir, outDir, renameFn);
  } catch (err) {
    if (hadOld && fs.existsSync(backupDir)) {
      try {
        renameWithRetry(backupDir, outDir, renameFn);
      } catch (rollbackErr) {
        throw new FatalContractError(
          `原子替换失败 (${err.message})，且回滚失败 (${rollbackErr.message})；既有完好目录保留在: ${backupDir}`,
        );
      }
    }
    throw err;
  }
  if (hadOld && fs.existsSync(backupDir)) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.verifyOnly) {
    verifyOnly(opts);
    return;
  }

  const lock = loadAndValidateLock(opts.lockFile, opts.target);
  const targetSigMode = desiredSignatureMode(opts.platform);

  // 检查输出目录父链不含符号链
  assertNoSymlinkChain(opts.outDir, '输出目录');

  let selectedToolNames = Object.keys(lock.tools);
  const isPartial = Boolean(opts.only);
  if (opts.only) {
    for (const n of opts.only) {
      if (!Object.hasOwn(lock.tools, n)) {
        throw new FatalContractError(`未知工具标识（不在锁文件 ${opts.target} 中）: ${n}`);
      }
    }
    selectedToolNames = opts.only;
  }

  // 完整模式且非 --force：若现有产物有效且签名模式与锁摘要均一致，快速跳过
  const targetLockSha = computeLockTargetSha256(lock.tools);
  if (!isPartial && !opts.force && fs.existsSync(opts.outDir)) {
    const existing = readExistingManifestMeta(opts.outDir);
    if (
      existing
      && existing.target === opts.target
      && existing.signatureMode === targetSigMode
      && existing.lockTargetSha256 === targetLockSha
    ) {
      try {
        verifyOnly(opts);
        return;
      } catch {
        // 既有产物损坏，重新组装
      }
    }
  }

  const selectedTools = {};
  for (const name of selectedToolNames) selectedTools[name] = lock.tools[name];

  const parentDir = path.dirname(opts.outDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const tmpRoot = fs.mkdtempSync(path.join(parentDir, `.bundled-runtime-tmp-${process.pid}-`));
  try {
    const stageDir = path.join(tmpRoot, 'stage');
    fs.mkdirSync(stageDir, { recursive: true });

    // ① 下载/离线取缓存 & 安全解压组装
    for (const tool of Object.values(selectedTools)) {
      const archivePath = await acquireArchive(opts, tool);
      const extractDir = path.join(tmpRoot, `extract-${tool.name}`);
      fs.mkdirSync(extractDir, { recursive: true });
      if (tool.archiveType === 'tar.gz') {
        await extractTarGz(archivePath, extractDir, tool);
      } else if (tool.archiveType === 'tar.xz') {
        await extractTarXz(archivePath, extractDir, tool);
      } else if (tool.archiveType === 'zip') {
        await extractZipSafely(archivePath, extractDir, tool);
      } else if (tool.archiveType === '7z.exe') {
        extract7zSfxSafely(archivePath, extractDir, tool);
      } else if (tool.archiveType === 'raw') {
        const binName = opts.platform === 'win32' ? `${tool.name}.exe` : tool.name;
        const dst = path.join(extractDir, 'bin', binName);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(archivePath, dst);
        if (opts.platform !== 'win32') fs.chmodSync(dst, 0o755);
        if (tool.name === 'cloudflared') {
          const licDir = path.join(extractDir, 'licenses');
          fs.mkdirSync(licDir, { recursive: true });
          fs.writeFileSync(
            path.join(licDir, 'cloudflared-APACHE-2.0-NOTICE.txt'),
            `cloudflared ${tool.version}\nLicensed under the Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0).\nCopyright Cloudflare, Inc.\n`,
            'utf8',
          );
        }
      }
      integrateExtractedTool(extractDir, stageDir, tool, opts.platform);

      // 必需文件与二进制架构校验
      for (const rf of tool.requiredFiles) {
        const full = path.join(stageDir, ...rf.split('/'));
        if (!fs.existsSync(full)) {
          throw new FatalContractError(`工具 ${tool.name} 缺少必需产出文件: ${rf}`);
        }
        const lst = fs.lstatSync(full);
        if (lst.isFile() && !lst.isSymbolicLink() && (rf.startsWith('bin/') || rf.endsWith('.exe'))) {
          verifyBinaryArch(full, opts.platform, opts.arch, tool.emulated, {
            archiveType: tool.archiveType,
            relPath: rf,
          });
        }
      }
    }

    // --only 模式：严禁生成或保留完整生产 manifest.json，写入 .partial 标记
    if (isPartial) {
      fs.mkdirSync(opts.outDir, { recursive: true });
      const oldManifest = path.join(opts.outDir, 'manifest.json');
      try { fs.rmSync(oldManifest, { force: true }); } catch {}
      copyTree(stageDir, opts.outDir);
      fs.writeFileSync(
        path.join(opts.outDir, '.partial'),
        JSON.stringify({ target: opts.target, tools: selectedToolNames, generatedAt: new Date().toISOString() }, null, 2),
        'utf8',
      );
      process.stdout.write(`✓ --only 部分产物已就绪 (${selectedToolNames.join(',')}), 已写入 .partial 标记\n`);
      return;
    }

    // M6: 生成 THIRD_PARTY_RUNTIME_NOTICES.md（含全组件许可与 GPLv2 书面源码要约）
    writeThirdPartyNotices(stageDir, selectedTools);

    // ② macOS 签名与签后验核 + 烟测
    signMacBinaries(stageDir, opts.platform, targetSigMode);
    runPostSignSmokeTests(stageDir, selectedTools, opts.target);

    // ③ 生成 manifest.json 前复核 stageDir 无越界符号链
    checkNoEscapingSymlinks(stageDir, fs.realpathSync(stageDir));
    const manifest = buildManifest(stageDir, opts.target, selectedTools, targetSigMode, opts.platform);
    fs.writeFileSync(path.join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    // ④ 同盘原子替换（backupDir 独立于 tmpRoot）
    atomicSwapDir(stageDir, opts.outDir);
    process.stdout.write(`✓ 已准备内置运行时 (${opts.target}, signatureMode=${targetSigMode}) -> ${opts.outDir}\n`);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

export function isDirectCliEntry(argv1, metaUrl, platform = process.platform, realpathFn = fs.realpathSync) {
  if (!argv1 || !metaUrl) return false;
  const resolveSafe = (p) => {
    try {
      const real = realpathFn.native ? realpathFn.native(p) : realpathFn(p);
      return typeof real === 'string' && real ? real : path.resolve(p);
    } catch {
      return path.resolve(p);
    }
  };
  let metaPath;
  try {
    metaPath = fileURLToPath(metaUrl, { windows: platform === 'win32' });
  } catch {
    metaPath = fileURLToPath(metaUrl);
  }
  let a = resolveSafe(argv1);
  let b = resolveSafe(metaPath);
  if (platform === 'win32') {
    a = a.replace(/\//g, '\\').toLowerCase();
    b = b.replace(/\//g, '\\').toLowerCase();
  }
  return a === b;
}

if (isDirectCliEntry(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    fail(err?.message || String(err), 1);
  });
}
