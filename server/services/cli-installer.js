// r327: 托管 Claude Code CLI 安装引擎（免 VPN 国内三镜像自动择优、单趟强验签、
// 真背压流式解包、架构与隔离 --version 自检、单真值原子切换、三态幂等卸载与 SSE 广播）。
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { Agent as UndiciAgent, ProxyAgent, fetch as undiciFetch } from 'undici';
import { atomicWriteJson } from '../utils/atomic-json.js';
import { cleanChildEnv } from '../utils/child-env.js';
import {
  clearClaudeResolverCache,
  execBinaryProbe,
  getClaudeOverride,
  getClaudeOverrideRaw,
  getManagedCliRoot,
  getManagedGuiAnchor,
  isPathInsideManagedCli,
  parseCliVersion,
  resolveClaudeAsync,
  resolveManagedClaude,
  setClaudeOverride,
} from '../utils/claude-resolver.js';
import { ownEmptyDir } from '../utils/own-empty-dir.js';
import { ArchiveError, extractTarGzFileSafely } from '../utils/safe-archive.js';
import { sanitizeErrorText, stripUrlCredentialsAndQuery } from '../utils/cli-url-sanitize.js';
import { taskkillExePath } from '../utils/win-cmd.js';
import { broadcast } from '../broadcast.js';

const execFileP = promisify(execFile);

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

// ── 常量与封闭源注册表 ────────────────────────────────────────────────────────
export const ALLOWED_SOURCES = Object.freeze([
  'auto',
  'npmmirror',
  'tencent',
  'huawei',
  'npmjs',
  'official-native',
]);

export const FORBIDDEN_SOURCE_FIELDS = new Set([
  'url',
  'registry',
  'tarballUrl',
  'downloadUrl',
  'mirrorUrl',
  'channel',
  'mirrorId',
  'customUrl',
  'registryUrl',
  'baseUrl',
  'baseURL',
]);

export const EXACT_VERSION_RE = /^\d+\.\d+\.\d+$/;
export const UPSTREAM_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024; // 500 MiB
export const MAX_EXTRACTED_BYTES = 1024 * 1024 * 1024; // 1024 MiB
export const MAX_ARCHIVE_ENTRIES = 64;
export const PROBE_MAX_BODY_BYTES = 512 * 1024; // 512 KiB
export const METADATA_MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_PROXY_AGENTS = 16;
export const MIN_FREE_DISK_BYTES = 1024n * 1024n * 1024n; // 1 GiB
export const MAX_REDIRECT_HOPS = 5;
export const MAX_SSE_STREAMS = 16;

const ALLOWED_INSTALL_FIELDS = new Set(['source', 'version', 'autoFallback', 'activate']);

export const HEADERS_TIMEOUT_MS = 8_000;
export const PROBE_TIMEOUT_MS = 3_500;
export const PROBE_CACHE_TTL_MS = 30_000;
export const STALL_TIMEOUT_MS = 30_000;
export const TOTAL_JOB_TIMEOUT_MS = 15 * 60 * 1000;
export const SELF_CHECK_TIMEOUT_MS = 15_000;
export const SELF_CHECK_MAX_BYTES = 1024 * 1024;
export const SSE_HEARTBEAT_MS = 15_000;
export const PROGRESS_THROTTLE_MS = 200;
export const ETA_MIN_ELAPSED_MS = 1_000;
export const ETA_MIN_BYTES = 512 * 1024;
export const RETAINED_VERSION_COUNT = 2;

export const CN_ALL_FAILED_REMINDER = '国内镜像暂时不可用，若你有代理/VPN，可切换官方通道下载';

const NPM_MAIN_PKG_ENCODED = '@anthropic-ai%2Fclaude-code';
const WIN_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const BUILTIN_SOURCES = Object.freeze([
  Object.freeze({
    id: 'npmmirror',
    label: '阿里云镜像',
    region: 'cn',
    kind: 'npm',
    registryBase: 'https://registry.npmmirror.com',
    allowedHosts: new Set(['registry.npmmirror.com', 'cdn.npmmirror.com']),
  }),
  Object.freeze({
    id: 'tencent',
    label: '腾讯云镜像',
    region: 'cn',
    kind: 'npm',
    registryBase: 'https://mirrors.cloud.tencent.com/npm',
    allowedHosts: new Set(['mirrors.cloud.tencent.com']),
  }),
  Object.freeze({
    id: 'huawei',
    label: '华为云镜像',
    region: 'cn',
    kind: 'npm',
    registryBase: 'https://repo.huaweicloud.com/repository/npm',
    allowedHosts: new Set(['repo.huaweicloud.com']),
  }),
  Object.freeze({
    id: 'npmjs',
    label: 'npm 官方源',
    region: 'global',
    kind: 'npm',
    registryBase: 'https://registry.npmjs.org',
    allowedHosts: new Set(['registry.npmjs.org']),
  }),
  Object.freeze({
    id: 'official-native',
    label: '官方原生通道',
    region: 'global',
    kind: 'official-native',
    releaseBase: 'https://downloads.claude.ai/claude-code-releases',
    allowedHosts: new Set(['downloads.claude.ai']),
  }),
]);

const SOURCE_BY_ID = new Map(BUILTIN_SOURCES.map((s) => [s.id, s]));
const CN_SOURCE_IDS = ['npmmirror', 'tencent', 'huawei'];

const PLATFORM_MAP = Object.freeze({
  'darwin-arm64': { npmPkg: '@anthropic-ai/claude-code-darwin-arm64', binaryName: 'claude', officialKey: 'darwin-arm64' },
  'darwin-x64': { npmPkg: '@anthropic-ai/claude-code-darwin-x64', binaryName: 'claude', officialKey: 'darwin-x64' },
  'win32-x64': { npmPkg: '@anthropic-ai/claude-code-win32-x64', binaryName: 'claude.exe', officialKey: 'win32-x64' },
  'win32-arm64': { npmPkg: '@anthropic-ai/claude-code-win32-arm64', binaryName: 'claude.exe', officialKey: 'win32-arm64' },
  'linux-x64': { npmPkg: '@anthropic-ai/claude-code-linux-x64', binaryName: 'claude', officialKey: 'linux-x64' },
  'linux-arm64': { npmPkg: '@anthropic-ai/claude-code-linux-arm64', binaryName: 'claude', officialKey: 'linux-arm64' },
  'linux-x64-musl': { npmPkg: '@anthropic-ai/claude-code-linux-x64-musl', binaryName: 'claude', officialKey: 'linux-x64-musl' },
  'linux-arm64-musl': { npmPkg: '@anthropic-ai/claude-code-linux-arm64-musl', binaryName: 'claude', officialKey: 'linux-arm64-musl' },
});

export class InstallerError extends Error {
  constructor(code, message, { status = 500, recoveryHint = null, networkLayer = false, httpStatus = null } = {}) {
    super(message);
    this.name = 'InstallerError';
    this.code = code;
    this.status = status;
    this.recoveryHint = recoveryHint;
    this.networkLayer = networkLayer;
    this.httpStatus = httpStatus;
  }
}

// ── 外部协作钩子（解耦 version-check.js / chat.js，避免循环依赖） ──────────────
let _externalUpdateRunningChecker = () => false;
let _liveProxyDetector = null;
let _beforeManagedUninstallHook = null;

export function setExternalUpdateRunningChecker(fn) {
  _externalUpdateRunningChecker = typeof fn === 'function' ? fn : () => false;
}

export function setLiveProxyDetector(fn) {
  _liveProxyDetector = typeof fn === 'function' ? fn : null;
}

export function setBeforeManagedUninstallHook(fn) {
  _beforeManagedUninstallHook = typeof fn === 'function' ? fn : null;
}

async function resolveLiveProxy() {
  if (_liveProxyDetector) {
    try { return await _liveProxyDetector(); } catch { return null; }
  }
  return null;
}

// ── 平台检测与 Rosetta 2 进程级缓存 ──────────────────────────────────────────
function detectLinuxMusl() {
  if (process.platform !== 'linux') return false;
  try {
    const header = process.report?.getReport?.()?.header;
    if (header && typeof header === 'object') {
      return !header.glibcVersionRuntime;
    }
  } catch {}
  try {
    const libFiles = fs.readdirSync('/lib');
    const hasMusl = libFiles.some((f) => /^ld-musl-.*\.so\.1$/.test(f));
    const hasGlibcLib = libFiles.some((f) => f.startsWith('ld-linux'));
    let hasGlibcLib64 = false;
    try { hasGlibcLib64 = fs.readdirSync('/lib64').some((f) => f.startsWith('ld-linux')); } catch {}
    return hasMusl && !hasGlibcLib && !hasGlibcLib64;
  } catch {
    return false;
  }
}

export function detectPlatformInfo({ platform = process.platform, arch = process.arch, isMusl = null } = {}) {
  const musl = platform === 'linux' ? (typeof isMusl === 'boolean' ? isMusl : detectLinuxMusl()) : false;
  const platformKey = platform === 'linux' && musl ? `${platform}-${arch}-musl` : `${platform}-${arch}`;
  const spec = PLATFORM_MAP[platformKey] || null;
  return {
    platform,
    arch,
    platformKey,
    supported: Boolean(spec),
    npmPkg: spec?.npmPkg || null,
    binaryName: spec?.binaryName || (platform === 'win32' ? 'claude.exe' : 'claude'),
    officialKey: spec?.officialKey || null,
  };
}

let _rosettaCached = null;
export async function detectRosettaWarning() {
  if (!isMac) return false;
  if (_rosettaCached !== null) return _rosettaCached;
  try {
    const { stdout } = await execFileP('/usr/sbin/sysctl', ['-n', 'sysctl.proc_translated'], {
      timeout: 2000,
      shell: false,
    });
    _rosettaCached = String(stdout || '').trim() === '1';
  } catch {
    _rosettaCached = false;
  }
  return _rosettaCached;
}

// ── IPv4 / IPv6 / IPv4-mapped / NAT64 非公网地址严格阻断 ─────────────────────
function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isBlockedIpv4Octets([a, b, c], allowClashTunFakeIp) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return !allowClashTunFakeIp; // 198.18.0.0/15 Clash TUN
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function expandIpv6ToHextets(rawIp) {
  const ip = String(rawIp || '').split('%')[0].toLowerCase().trim();
  if (!ip || ip.includes(':::')) return null;

  let main = ip;
  let embeddedV4 = null;
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    embeddedV4 = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!embeddedV4) return null;
    main = ip.slice(0, lastColon);
    if (main === '') main = '::';
    else if (main.endsWith(':')) main += ':';
  }

  const targetLen = embeddedV4 ? 6 : 8;
  const halves = main.split('::');
  if (halves.length > 2) return null;

  const parseSide = (s) => {
    if (!s) return [];
    const segs = s.split(':');
    const out = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(parseInt(seg, 16));
    }
    return out;
  };

  let hextets;
  if (halves.length === 1) {
    hextets = parseSide(halves[0]);
    if (!hextets || hextets.length !== targetLen) return null;
  } else {
    const left = parseSide(halves[0]);
    const right = parseSide(halves[1]);
    if (!left || !right) return null;
    const missing = targetLen - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...new Array(missing).fill(0), ...right];
  }

  if (embeddedV4) {
    hextets.push((embeddedV4[0] << 8) | embeddedV4[1]);
    hextets.push((embeddedV4[2] << 8) | embeddedV4[3]);
  }
  return hextets.length === 8 ? hextets : null;
}

/**
 * 判断单个 IP 是否属于非公网/受禁范围（fail-closed：非法 IP 字符串一律阻断）。
 * Clash TUN 198.18.0.0/15 仅在目标 hostname 已过精确域名白名单且强制 TLS 校验证书 SAN 时放行。
 */
export function isBlockedIp(rawIp, { allowClashTunFakeIp = false } = {}) {
  if (typeof rawIp !== 'string' || !rawIp.trim()) return true;
  const clean = rawIp.trim().split('%')[0];
  const v = net.isIP(clean);
  if (v === 4) {
    const octets = parseIpv4Octets(clean);
    return !octets || isBlockedIpv4Octets(octets, allowClashTunFakeIp);
  }
  if (v === 6) {
    const h = expandIpv6ToHextets(clean);
    if (!h) return true;
    // :: (unspecified) 与 ::1 (loopback)
    const firstSevenZero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0;
    if (firstSevenZero && (h[7] === 0 || h[7] === 1)) return true;
    // fc00::/7 (ULA)
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local) & fec0::/10 (deprecated site-local)
    if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (multicast)
    if ((h[0] & 0xff00) === 0xff00) return true;
    // NAT64: 64:ff9b::/96 与 64:ff9b:1::/48
    if (h[0] === 0x0064 && h[1] === 0xff9b && ((h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) || h[2] === 0x0001)) {
      return true;
    }
    // Discard-Only: 100::/64；6to4: 2002::/16；Teredo: 2001::/32
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    if (h[0] === 0x2002) return true;
    if (h[0] === 0x2001 && h[1] === 0x0000) return true;
    // IPv4-mapped ::ffff:0:0/96（覆盖 ::ffff:127.0.0.1 及十六进制 ::ffff:7f00:1 等全部形态）
    const firstFiveZero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    if (firstFiveZero && h[5] === 0xffff) {
      const v4 = [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff];
      return isBlockedIpv4Octets(v4, allowClashTunFakeIp);
    }
    // IPv4-compatible ::/96 与 IPv4-translated ::ffff:0:0:0/96
    if (firstFiveZero && h[5] === 0) return true;
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return true;
    return false;
  }
  return true;
}

/** 校验目标 URL 必须为精确白名单内 HTTPS（默认 443、无凭据、非字面 IP）。 */
export function validateTargetUrl(rawUrl, allowedHosts) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new InstallerError('REDIRECT_BLOCKED', '下载地址无效');
  }
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new InstallerError('REDIRECT_BLOCKED', '下载地址格式非法');
  }
  if (u.protocol !== 'https:') {
    throw new InstallerError('REDIRECT_BLOCKED', '仅允许 HTTPS 安全协议，已拦截非 HTTPS 地址');
  }
  if (u.username || u.password) {
    throw new InstallerError('REDIRECT_BLOCKED', '已拦截含账号凭据的下载地址');
  }
  if (u.port && u.port !== '443') {
    throw new InstallerError('REDIRECT_BLOCKED', '已拦截非 443 端口的下载地址');
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || net.isIP(host) !== 0) {
    throw new InstallerError('REDIRECT_BLOCKED', '已拦截字面 IP 地址目标');
  }
  if (!(allowedHosts instanceof Set) || !allowedHosts.has(host)) {
    throw new InstallerError('REDIRECT_BLOCKED', '已拦截不在受信任精确白名单内的域名');
  }
  return { url: u, host };
}

/**
 * 构造兼容 undici@7 `options.all` 的 DNS 解析与 IP 钉住校验钩子：
 * 混合 DNS 只要任一条记录落入非公网/受禁范围即整组拒绝（绝不挑条放行）。
 */
export function createPinnedLookup(allowedHosts, lookupImpl = null) {
  return function safePinnedLookup(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    const cleanHost = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!cleanHost || net.isIP(cleanHost) !== 0 || !(allowedHosts instanceof Set) || !allowedHosts.has(cleanHost)) {
      cb(new InstallerError('REDIRECT_BLOCKED', '连接目标域名不在受信任精确白名单内'));
      return;
    }
    const fn = typeof lookupImpl === 'function' ? lookupImpl : dns.lookup;
    Promise.resolve()
      .then(() => fn(cleanHost, { all: true, verbatim: true }))
      .then((records) => {
        if (!Array.isArray(records) || records.length === 0) {
          cb(new InstallerError('SOURCE_UNREACHABLE', '域名解析无结果', { networkLayer: true }));
          return;
        }
        // 目标 hostname 已过精确域名白名单，且连接器强制 rejectUnauthorized: true，仅此时允许 Clash TUN 198.18.0.0/15
        for (const rec of records) {
          if (!rec || typeof rec.address !== 'string' || isBlockedIp(rec.address, { allowClashTunFakeIp: true })) {
            cb(new InstallerError('REDIRECT_BLOCKED', '目标域名解析包含非公网或受禁地址，已整组拦截'));
            return;
          }
        }
        if (opts && opts.all === true) {
          cb(null, records.map((r) => ({ address: r.address, family: r.family })));
        } else {
          cb(null, records[0].address, records[0].family);
        }
      })
      .catch((err) => {
        if (err instanceof InstallerError) {
          cb(err);
          return;
        }
        cb(new InstallerError('SOURCE_UNREACHABLE', '域名解析失败', { networkLayer: true }));
      });
  };
}

// ── 无代理独立 Agent 与代理 Agent 池 ─────────────────────────────────────────
const _directAgents = new Map(); // sourceId -> UndiciAgent
const _proxyAgents = new Map();  // proxyUrl -> ProxyAgent

/** 连接前显式 DNS 全组 IP 校验（阻断私网/回环/元数据/NAT64/混合 DNS），并与 connect.lookup 形成双重防线。 */
async function assertHostDnsSafe(hostname, allowedHosts, lookupImpl = null) {
  const cleanHost = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!cleanHost || net.isIP(cleanHost) !== 0 || !(allowedHosts instanceof Set) || !allowedHosts.has(cleanHost)) {
    throw new InstallerError('REDIRECT_BLOCKED', '连接目标域名不在受信任精确白名单内');
  }
  const fn = typeof lookupImpl === 'function' ? lookupImpl : dns.lookup;
  let records;
  try {
    records = await fn(cleanHost, { all: true, verbatim: true });
  } catch (err) {
    if (err instanceof InstallerError) throw err;
    throw new InstallerError('SOURCE_UNREACHABLE', '域名解析失败', { networkLayer: true });
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new InstallerError('SOURCE_UNREACHABLE', '域名解析无结果', { networkLayer: true });
  }
  for (const rec of records) {
    if (!rec || typeof rec.address !== 'string' || isBlockedIp(rec.address, { allowClashTunFakeIp: true })) {
      throw new InstallerError('REDIRECT_BLOCKED', '目标域名解析包含非公网或受禁地址，已整组拦截');
    }
  }
}

function createDirectAgent(allowedHosts, lookupImpl = null) {
  // 每次请求独立短连接器（不跨请求复用），确保同一域名 DNS 变更/重绑定时必然重新执行 connect.lookup 全组 IP 校验
  const agent = new UndiciAgent({
    connect: {
      rejectUnauthorized: true,
      lookup: createPinnedLookup(allowedHosts, lookupImpl),
    },
    pipelining: 0,
    connectTimeout: HEADERS_TIMEOUT_MS,
    headersTimeout: HEADERS_TIMEOUT_MS,
    bodyTimeout: 0,
  });
  _directAgents.set(agent, agent);
  return agent;
}

function closeDirectAgent(agent, { forceDestroy = false } = {}) {
  if (!agent) return;
  _directAgents.delete(agent);
  try {
    const p = forceDestroy && typeof agent.destroy === 'function' ? agent.destroy() : agent.close();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {}
}

/** 规范化代理 URI：自动补全缺失的 http:// 前缀，仅允许 http:/https:，非法或不支持协议返回 null。 */
export function normalizeProxyUrl(rawProxyUrl) {
  if (typeof rawProxyUrl !== 'string') return null;
  const trimmed = rawProxyUrl.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let u;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return null;
  return u.toString();
}

function getProxyAgent(rawProxyUrl) {
  const proxyUrl = normalizeProxyUrl(rawProxyUrl);
  if (!proxyUrl) return null;
  let agent = _proxyAgents.get(proxyUrl);
  if (!agent) {
    if (_proxyAgents.size >= MAX_PROXY_AGENTS) {
      const oldestKey = _proxyAgents.keys().next().value;
      const oldest = _proxyAgents.get(oldestKey);
      _proxyAgents.delete(oldestKey);
      try { oldest?.close?.()?.catch?.(() => {}); } catch {}
    }
    agent = new ProxyAgent({
      uri: proxyUrl,
      requestTls: { rejectUnauthorized: true },
      connectTimeout: HEADERS_TIMEOUT_MS,
      headersTimeout: HEADERS_TIMEOUT_MS,
      bodyTimeout: 0,
    });
    _proxyAgents.set(proxyUrl, agent);
  }
  return agent;
}

function extractInstallerErrorFromCause(err) {
  let cur = err;
  for (let i = 0; i < 6 && cur; i += 1) {
    if (cur instanceof InstallerError) return cur;
    if (cur instanceof ArchiveError) return cur;
    cur = cur.cause;
  }
  return null;
}

function linkAbortSignals(outerSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort(outerSignal.reason || new Error('aborted'));
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason || new Error('aborted'));
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  const timer = timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('timeout'));
    }, timeoutMs)
    : null;
  timer?.unref?.();

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    abort: (reason) => {
      try {
        if (!controller.signal.aborted) controller.abort(reason || new Error('aborted'));
      } catch {}
    },
    clearTimer: () => {
      if (timer) clearTimeout(timer);
    },
    cleanup: () => {
      if (timer) clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
    },
  };
}

/**
 * 流式受限读取文本响应体：同时强制字节上限与总/停滞超时，防超大响应 OOM 或响应头到达后无限挂起。
 */
export async function readResponseTextBounded(res, {
  maxBytes = METADATA_MAX_BODY_BYTES,
  timeoutMs = HEADERS_TIMEOUT_MS,
  signal = null,
  abortRequest = null,
} = {}) {
  const clRaw = res?.headers?.get?.('content-length');
  const parsedCl = clRaw ? Number(clRaw) : NaN;
  if (Number.isFinite(parsedCl) && parsedCl > maxBytes) {
    try { await res.body?.cancel(); } catch {}
    try { abortRequest?.(new Error('oversize')); } catch {}
    throw new InstallerError('ARCHIVE_TOO_LARGE', `上游元数据响应超出体积上限 (${maxBytes} bytes)`);
  }

  if (!res?.body || typeof res.body.getReader !== 'function') {
    const text = typeof res?.text === 'function' ? await res.text() : '';
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new InstallerError('ARCHIVE_TOO_LARGE', `上游元数据响应超出体积上限 (${maxBytes} bytes)`);
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let receivedBytes = 0;
  let timedOut = false;
  let aborted = false;
  let timer = null;
  let rejectAbort = null;
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;

  const cancelAndAbort = (reason) => {
    try { reader.cancel(reason).catch(() => {}); } catch {}
    try { abortRequest?.(reason); } catch {}
  };

  let abortPromise = null;
  const onAbort = () => {
    aborted = true;
    cancelAndAbort(new Error('aborted'));
    rejectAbort?.(new InstallerError('CANCELLED', '任务已取消'));
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      throw new InstallerError('CANCELLED', '任务已取消');
    }
    abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    for (;;) {
      const racers = [];
      const readPromise = reader.read();
      racers.push(readPromise);
      if (abortPromise) racers.push(abortPromise);

      if (deadline > 0) {
        const remain = deadline - Date.now();
        if (remain <= 0) {
          timedOut = true;
          cancelAndAbort(new Error('timeout'));
          readPromise.catch(() => {});
          throw new InstallerError('NETWORK_TIMEOUT', '读取上游响应超时', { networkLayer: true });
        }
        if (timer) clearTimeout(timer);
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            cancelAndAbort(new Error('timeout'));
            reject(new InstallerError('NETWORK_TIMEOUT', '读取上游响应超时', { networkLayer: true }));
          }, remain);
        });
        racers.push(timeoutPromise);
      }

      if (racers.length > 1) readPromise.catch(() => {});
      const { done, value } = racers.length > 1 ? await Promise.race(racers) : await readPromise;
      if (timer) { clearTimeout(timer); timer = null; }
      if (timedOut) {
        throw new InstallerError('NETWORK_TIMEOUT', '读取上游响应超时', { networkLayer: true });
      }
      if (aborted || signal?.aborted) {
        throw new InstallerError('CANCELLED', '任务已取消');
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      receivedBytes += buf.length;
      if (receivedBytes > maxBytes) {
        cancelAndAbort(new Error('oversize'));
        throw new InstallerError('ARCHIVE_TOO_LARGE', `上游元数据响应超出体积上限 (${maxBytes} bytes)`);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, receivedBytes).toString('utf8');
  } catch (err) {
    if (err instanceof InstallerError) throw err;
    if (timedOut) throw new InstallerError('NETWORK_TIMEOUT', '读取上游响应超时', { networkLayer: true });
    if (aborted || signal?.aborted) throw new InstallerError('CANCELLED', '任务已取消');
    throw new InstallerError('SOURCE_UNREACHABLE', '读取上游响应流中断', { networkLayer: true });
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * 受控单路 HTTPS 请求（手动逐跳重定向、最多 5 跳、精确白名单、仅 GET/HEAD）。
 * 拿到响应头后立即清除建连/响应头定时器，避免 8s 建连超时误杀 324 MiB 响应体流。
 */
export async function safeFetch(startUrl, {
  method = 'GET',
  sourceId = 'custom',
  allowedHosts,
  headers = {},
  timeoutMs = HEADERS_TIMEOUT_MS,
  signal = null,
  proxyUrl = null,
  fetchImpl = undiciFetch,
  lookupImpl = null,
} = {}) {
  const upperMethod = String(method || 'GET').toUpperCase();
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
    throw new InstallerError('REDIRECT_BLOCKED', '仅允许只读 GET/HEAD 请求');
  }
  let currentUrl = startUrl;
  validateTargetUrl(currentUrl, allowedHosts);

  const ephemeralDirect = !proxyUrl;
  const dispatcher = proxyUrl
    ? getProxyAgent(proxyUrl)
    : createDirectAgent(allowedHosts, lookupImpl);
  if (!dispatcher) {
    throw new InstallerError('SOURCE_UNREACHABLE', '代理地址不受支持或格式非法', { networkLayer: true });
  }

  let handedOff = false;
  let shouldForceDestroy = false;
  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      if (signal?.aborted) {
        throw new InstallerError('CANCELLED', '任务已取消');
      }
      const { host: hopHost } = validateTargetUrl(currentUrl, allowedHosts);
      if (!proxyUrl && fetchImpl === undiciFetch) {
        await assertHostDnsSafe(hopHost, allowedHosts, lookupImpl);
      }
      const linked = linkAbortSignals(signal, timeoutMs);
      let res;
      try {
        res = await fetchImpl(currentUrl, {
          method: upperMethod,
          headers: { 'User-Agent': 'cc-gui-cli-installer', ...headers },
          redirect: 'manual',
          dispatcher,
          signal: linked.signal,
        });
      } catch (err) {
        const timedOut = linked.wasTimedOut();
        shouldForceDestroy = true;
        linked.abort(err);
        linked.cleanup();
        const nested = extractInstallerErrorFromCause(err);
        if (nested) throw nested;
        if (signal?.aborted) throw new InstallerError('CANCELLED', '任务已取消');
        if (timedOut) {
          throw new InstallerError('NETWORK_TIMEOUT', '连接上游响应超时', { networkLayer: true });
        }
        throw new InstallerError('SOURCE_UNREACHABLE', '网络连接失败', { networkLayer: true });
      }
      // 响应头已到达：立刻释放建连超时器，保留外部 cancel signal 与主动 abort 能力
      linked.clearTimer();

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch {}
        linked.cleanup();
        if (!loc || hop >= MAX_REDIRECT_HOPS) {
          shouldForceDestroy = true;
          throw new InstallerError('REDIRECT_BLOCKED', '重定向次数超限或缺少跳转目标');
        }
        let nextUrl;
        try {
          nextUrl = new URL(loc, currentUrl).toString();
        } catch {
          shouldForceDestroy = true;
          throw new InstallerError('REDIRECT_BLOCKED', '重定向地址格式非法');
        }
        validateTargetUrl(nextUrl, allowedHosts);
        currentUrl = nextUrl;
        continue;
      }

      handedOff = true;
      return {
        res,
        finalUrl: currentUrl,
        abortRequest: (reason) => linked.abort(reason),
        cleanupSignal: ({ forceDestroy = false } = {}) => {
          linked.cleanup();
          if (ephemeralDirect) closeDirectAgent(dispatcher, { forceDestroy });
        },
      };
    }
    shouldForceDestroy = true;
    throw new InstallerError('REDIRECT_BLOCKED', '重定向超过 5 跳上限');
  } finally {
    if (ephemeralDirect && !handedOff) {
      closeDirectAgent(dispatcher, { forceDestroy: shouldForceDestroy });
    }
  }
}

/**
 * 直连优先，仅在直连于 8s 建连/响应头内发生网络层失败且本机存在活代理时尝试 1 次代理回退。
 * 遇到 REDIRECT_BLOCKED 或用户取消绝不切代理绕过。
 */
async function safeFetchWithBoundedProxy(startUrl, opts) {
  const { signal = null } = opts;
  try {
    const out = await safeFetch(startUrl, { ...opts, proxyUrl: null });
    return { ...out, viaProxy: false };
  } catch (err) {
    if (signal?.aborted || err?.code === 'CANCELLED') throw err;
    if (err?.code === 'REDIRECT_BLOCKED') throw err;
    if (!err?.networkLayer) throw err;
    const rawProxy = await resolveLiveProxy();
    const proxyUrl = normalizeProxyUrl(rawProxy);
    if (!proxyUrl) throw err;
    const out = await safeFetch(startUrl, { ...opts, proxyUrl });
    return { ...out, viaProxy: true };
  }
}

// ── 托管目录串行互斥锁、根锚定安全校验与无状态巡检 ──────────────────────────
let _managedLockChain = Promise.resolve();
export function withManagedLock(task) {
  const run = _managedLockChain.then(task);
  _managedLockChain = run.then(() => {}, () => {});
  return run;
}

const activeStagingDirs = new Set();

function isInsideRoot(targetReal, rootReal) {
  const norm = (s) => {
    const clean = String(s || '')
      .replace(/^\\\\\?\\UNC\\/i, '\\\\')
      .replace(/^\\\\\?\\/, '');
    return isWin ? path.win32.resolve(clean.replace(/\//g, '\\')).toLowerCase() : path.posix.resolve(clean);
  };
  const sep = isWin ? '\\' : '/';
  const t = norm(targetReal);
  const r = norm(rootReal);
  return t === r || t.startsWith(r + sep);
}

/** 逐级 lstat 核验 `~/.claude-gui` 及其下相对路径段（不存在的段允许，已存在段严禁符号链/重解析点）。 */
async function assertManagedChainSafe(relSegments = [], { mustExist = false } = {}) {
  const anchor = getManagedGuiAnchor();
  let anchorSt;
  try {
    anchorSt = await fsp.lstat(anchor);
  } catch (err) {
    if (err?.code === 'ENOENT' && !mustExist) return null;
    throw new InstallerError('DISK_OR_PERMISSION_ERROR', '无法访问应用托管根目录');
  }
  if (anchorSt.isSymbolicLink() || !anchorSt.isDirectory()) {
    throw new InstallerError('DISK_OR_PERMISSION_ERROR', '应用托管根目录存在非法符号链或非目录');
  }
  const anchorReal = await fsp.realpath(anchor);

  let cur = anchor;
  for (const seg of relSegments) {
    if (typeof seg !== 'string' || !seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || /[\x00-\x1f\x7f]/.test(seg)) {
      throw new InstallerError('DISK_OR_PERMISSION_ERROR', '托管目录路径段非法');
    }
    cur = path.join(cur, seg);
    let st;
    try {
      st = await fsp.lstat(cur);
    } catch (err) {
      if (err?.code === 'ENOENT' && !mustExist) return { path: cur, exists: false, anchorReal };
      throw new InstallerError('DISK_OR_PERMISSION_ERROR', '无法访问托管目录路径');
    }
    if (st.isSymbolicLink()) {
      throw new InstallerError('DISK_OR_PERMISSION_ERROR', '托管目录链包含禁止的符号链或重解析点');
    }
    const curReal = await fsp.realpath(cur);
    if (!isInsideRoot(curReal, anchorReal)) {
      throw new InstallerError('DISK_OR_PERMISSION_ERROR', '托管目录路径越界逃逸');
    }
  }
  return { path: cur, exists: true, anchorReal };
}

async function ensureManagedDirs() {
  const anchor = getManagedGuiAnchor();
  await fsp.mkdir(anchor, { recursive: true, mode: 0o700 });
  await assertManagedChainSafe([], { mustExist: true });

  const cliRoot = getManagedCliRoot();
  await assertManagedChainSafe(['cli']);
  await fsp.mkdir(cliRoot, { recursive: true, mode: 0o700 });
  await assertManagedChainSafe(['cli'], { mustExist: true });

  await assertManagedChainSafe(['cli', 'versions']);
  const versionsDir = path.join(cliRoot, 'versions');
  await fsp.mkdir(versionsDir, { recursive: true, mode: 0o700 });
  await assertManagedChainSafe(['cli', 'versions'], { mustExist: true });

  return { cliRoot, versionsDir };
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function renameDirWithWinRetry(src, dst) {
  const delays = [100, 200, 300, 400, 500];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(src, dst);
      return;
    } catch (err) {
      if (!isWin || attempt >= delays.length || !WIN_RETRY_CODES.has(err?.code)) {
        throw err;
      }
      await sleep(delays[attempt]);
    }
  }
}

async function safeRemoveManagedEntry(relSegments) {
  const info = await assertManagedChainSafe(relSegments);
  if (!info || !info.exists) return { removed: false, busy: false };
  try {
    await fsp.rm(info.path, { recursive: true, force: true });
    return { removed: true, busy: false };
  } catch (err) {
    if (WIN_RETRY_CODES.has(err?.code)) {
      return { removed: false, busy: true };
    }
    throw err;
  }
}

async function listRetainedVersionDirs() {
  try {
    const info = await assertManagedChainSafe(['cli', 'versions'], { mustExist: true });
    const entries = await fsp.readdir(info.path, { withFileTypes: true });
    const dirs = [];
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
      if (ent.name === '.' || ent.name === '..' || ent.name.startsWith('.')) continue;
      const full = path.join(info.path, ent.name);
      let ts = 0;
      try {
        const metaRaw = await fsp.readFile(path.join(full, 'meta.json'), 'utf8');
        const meta = JSON.parse(metaRaw);
        const parsed = Date.parse(meta?.installedAt || '');
        if (Number.isFinite(parsed)) ts = parsed;
      } catch {}
      if (!ts) {
        try { ts = (await fsp.lstat(full)).mtimeMs; } catch {}
      }
      dirs.push({ name: ent.name, full, ts });
    }
    return dirs;
  } catch {
    return [];
  }
}

/** 清理托管目录：保留当前激活版 + 最近 1 个历史版（共 <= 2 版），删除非活跃 .staging-*。 */
async function sweepManagedUnlocked({ cleanOldVersions = true, cleanStaleStaging = true } = {}) {
  const cliRoot = getManagedCliRoot();
  try {
    await assertManagedChainSafe(['cli'], { mustExist: true });
  } catch {
    return;
  }

  if (cleanStaleStaging) {
    let items = [];
    try { items = await fsp.readdir(cliRoot, { withFileTypes: true }); } catch {}
    for (const ent of items) {
      if (!ent.name.startsWith('.staging-')) continue;
      if (activeStagingDirs.has(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;
      try {
        await safeRemoveManagedEntry(['cli', ent.name]);
      } catch {}
    }
  }

  if (cleanOldVersions) {
    const managed = resolveManagedClaude();
    const activeDirName = managed?.dirName || null;
    const dirs = await listRetainedVersionDirs();
    const others = dirs
      .filter((d) => d.name !== activeDirName)
      .sort((a, b) => b.ts - a.ts);
    const keepCount = activeDirName ? Math.max(0, RETAINED_VERSION_COUNT - 1) : 0;
    const toDelete = others.slice(keepCount);
    for (const d of toDelete) {
      try {
        await safeRemoveManagedEntry(['cli', 'versions', d.name]);
      } catch {}
    }
  }
}

export async function sweepManagedCliOnBoot() {
  return withManagedLock(() => sweepManagedUnlocked({ cleanOldVersions: true, cleanStaleStaging: true }));
}

// ── 磁盘空间预检 ──────────────────────────────────────────────────────────────
export async function checkDiskSpaceForManaged({ statfsImpl = fsp.statfs, minBytes = MIN_FREE_DISK_BYTES } = {}) {
  if (typeof statfsImpl !== 'function') return;
  let target = getManagedCliRoot();
  for (let depth = 0; depth < 32; depth += 1) {
    try {
      const st = await statfsImpl(target);
      if (st && st.bavail !== undefined && st.bsize !== undefined) {
        const freeBytes = BigInt(st.bavail) * BigInt(st.bsize);
        if (freeBytes < BigInt(minBytes)) {
          throw new InstallerError(
            'INSUFFICIENT_DISK_SPACE',
            '目标磁盘剩余空间不足 1 GiB，请清理磁盘空间后重试',
            { status: 507, recoveryHint: '请释放至少 1 GiB 可用空间后重试安装' },
          );
        }
      }
      return;
    } catch (err) {
      if (err instanceof InstallerError) throw err;
      if (err?.code === 'ENOENT') {
        const parent = path.dirname(target);
        if (!parent || parent === target) return;
        target = parent;
        continue;
      }
      if (err?.code === 'ENOSYS' || err?.code === 'ENOTSUP') {
        console.warn('[cli-installer] statfs 不受当前文件系统支持，已跳过磁盘空间预检');
        return;
      }
      return;
    }
  }
}

// ── 强完整性 SRI 校验解析 ────────────────────────────────────────────────────
export function parseSriIntegrity(rawIntegrity) {
  if (typeof rawIntegrity !== 'string' || !rawIntegrity.trim()) return [];
  const tokens = rawIntegrity.trim().split(/\s+/);
  const out = [];
  for (const tok of tokens) {
    const m = tok.match(/^(sha512|sha256)-([A-Za-z0-9+/]+={0,2})$/);
    if (!m) continue;
    out.push({ algo: m[1], expectedB64: m[2] });
  }
  return out;
}

// ── Mach-O / PE / ELF 魔数与架构强校验 ───────────────────────────────────────
export async function verifyBinaryArchitecture(binPath, { platform = process.platform, arch = process.arch } = {}) {
  let st;
  try {
    st = await fsp.lstat(binPath);
  } catch {
    throw new InstallerError('BINARY_INVALID', '目标可执行文件不存在');
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size < 64) {
    throw new InstallerError('BINARY_INVALID', '提取的文件不是有效的可执行二进制文件');
  }

  const fh = await fsp.open(binPath, 'r');
  try {
    const head = Buffer.alloc(Math.min(st.size, 4096));
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    if (bytesRead < 64) {
      throw new InstallerError('BINARY_INVALID', '可执行文件头不完整');
    }

    if (platform === 'darwin') {
      const magicBe = head.readUInt32BE(0);
      const wantCpu = arch === 'arm64' ? 0x0100000C : (arch === 'x64' ? 0x01000007 : null);
      if (!wantCpu) throw new InstallerError('UNSUPPORTED_PLATFORM', `不支持的 macOS 架构: ${arch}`, { status: 400 });

      // 64-bit thin Mach-O (LE: CFFAEDFE BE / FEEDFACF LE; BE: FEEDFACF BE)
      if (magicBe === 0xCFFAEDFE) {
        const cpu = head.readUInt32LE(4);
        if (cpu === wantCpu) return { ok: true, size: st.size };
        throw new InstallerError('BINARY_INVALID', 'macOS 二进制 CPU 架构与当前设备不匹配');
      }
      if (magicBe === 0xFEEDFACF) {
        const cpu = head.readUInt32BE(4);
        if (cpu === wantCpu) return { ok: true, size: st.size };
        throw new InstallerError('BINARY_INVALID', 'macOS 二进制 CPU 架构与当前设备不匹配');
      }
      // Fat / Universal Mach-O (32-bit fat: CAFEBABE, 64-bit fat: CAFEBABF)
      if (magicBe === 0xCAFEBABE || magicBe === 0xCAFEBABF) {
        const isFat64 = magicBe === 0xCAFEBABF;
        const nArch = head.readUInt32BE(4);
        const entrySize = isFat64 ? 32 : 20;
        if (nArch === 0 || nArch > 16 || 8 + nArch * entrySize > bytesRead) {
          throw new InstallerError('BINARY_INVALID', 'Universal Mach-O 头部格式异常');
        }
        for (let i = 0; i < nArch; i += 1) {
          const cpu = head.readUInt32BE(8 + i * entrySize);
          if (cpu === wantCpu) return { ok: true, size: st.size };
        }
        throw new InstallerError('BINARY_INVALID', 'Universal Mach-O 不包含当前架构切片');
      }
      throw new InstallerError('BINARY_INVALID', '提取文件不是有效的 macOS Mach-O 64 位二进制');
    }

    if (platform === 'win32') {
      if (head[0] !== 0x4D || head[1] !== 0x5A) {
        throw new InstallerError('BINARY_INVALID', '提取文件不是有效的 Windows PE (MZ) 二进制');
      }
      const eLfanew = head.readUInt32LE(60);
      if (eLfanew < 64 || eLfanew + 6 > st.size) {
        throw new InstallerError('BINARY_INVALID', 'Windows PE 头部偏移越界');
      }
      const peHdr = Buffer.alloc(6);
      const peRead = await fh.read(peHdr, 0, 6, eLfanew);
      if (peRead.bytesRead < 6 || peHdr[0] !== 0x50 || peHdr[1] !== 0x45 || peHdr[2] !== 0 || peHdr[3] !== 0) {
        throw new InstallerError('BINARY_INVALID', 'Windows PE 签名校验失败');
      }
      const machine = peHdr.readUInt16LE(4);
      const wantMachine = arch === 'x64' ? 0x8664 : (arch === 'arm64' ? 0xAA64 : null);
      if (!wantMachine) throw new InstallerError('UNSUPPORTED_PLATFORM', `不支持的 Windows 架构: ${arch}`, { status: 400 });
      if (machine !== wantMachine) {
        throw new InstallerError('BINARY_INVALID', 'Windows PE 架构与当前设备不匹配');
      }
      return { ok: true, size: st.size };
    }

    if (platform === 'linux') {
      if (head[0] !== 0x7F || head[1] !== 0x45 || head[2] !== 0x4C || head[3] !== 0x46) {
        throw new InstallerError('BINARY_INVALID', '提取文件不是有效的 Linux ELF 二进制');
      }
      if (head[4] !== 2) {
        throw new InstallerError('BINARY_INVALID', '提取文件不是 64 位 ELF 二进制');
      }
      const littleEndian = head[5] === 1;
      const bigEndian = head[5] === 2;
      if (!littleEndian && !bigEndian) {
        throw new InstallerError('BINARY_INVALID', 'Linux ELF 字节序非法');
      }
      const eMachine = littleEndian ? head.readUInt16LE(18) : head.readUInt16BE(18);
      const wantMachine = arch === 'x64' ? 0x003E : (arch === 'arm64' ? 0x00B7 : null);
      if (!wantMachine) throw new InstallerError('UNSUPPORTED_PLATFORM', `不支持的 Linux 架构: ${arch}`, { status: 400 });
      if (eMachine !== wantMachine) {
        throw new InstallerError('BINARY_INVALID', 'Linux ELF 架构与当前设备不匹配');
      }
      return { ok: true, size: st.size };
    }

    throw new InstallerError('UNSUPPORTED_PLATFORM', `不支持的操作系统: ${platform}`, { status: 400 });
  } finally {
    try { await fh.close(); } catch {}
  }
}

// ── 隔离 --version 自检（支持 AbortSignal 与异步杀树） ───────────────────────
function killChildProcessTree(child) {
  if (!child || child.pid == null) return null;
  if (isWin) {
    try {
      const killer = spawn(taskkillExePath(), ['/F', '/T', '/PID', String(child.pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => { try { child.kill(); } catch {} });
    } catch {
      try { child.kill(); } catch {}
    }
    return null;
  }
  const sendSig = (sig) => {
    try { process.kill(-child.pid, sig); }
    catch { try { child.kill(sig); } catch {} }
  };
  sendSig('SIGTERM');
  const hard = setTimeout(() => sendSig('SIGKILL'), 300);
  hard.unref?.();
  return hard;
}

export async function runIsolatedSelfCheck(binPath, { signal = null, timeoutMs = SELF_CHECK_TIMEOUT_MS } = {}) {
  if (signal?.aborted) throw new InstallerError('CANCELLED', '任务已取消');
  let cwd;
  try {
    cwd = ownEmptyDir();
  } catch {
    throw new InstallerError('DISK_OR_PERMISSION_ERROR', '隔离自检工作目录不可用');
  }
  const env = {
    ...cleanChildEnv(),
    ...(isWin ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}),
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let timedOut = false;
    let cancelled = false;
    let overflowed = false;
    let outBytes = 0;
    let errBytes = 0;
    let hardKillTimer = null;
    const chunks = [];

    let child;
    try {
      child = spawn(binPath, ['--version'], {
        cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !isWin,
        windowsHide: true,
      });
    } catch {
      reject(new InstallerError('SELF_CHECK_FAILED', '无法启动已下载的 CLI 执行自检'));
      return;
    }

    const clearHardKill = () => {
      exited = true;
      if (hardKillTimer) {
        clearTimeout(hardKillTimer);
        hardKillTimer = null;
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const abortChild = () => {
      if (!exited && !hardKillTimer) {
        hardKillTimer = killChildProcessTree(child);
      }
    };

    const doneOk = (ver) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ver);
    };

    const doneErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      cancelled = true;
      abortChild();
      doneErr(new InstallerError('CANCELLED', '安装任务已取消'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      abortChild();
      doneErr(new InstallerError('SELF_CHECK_FAILED', 'CLI 自检超时，请检查安全软件拦截或重试'));
    }, timeoutMs);
    timer.unref?.();

    child.once('exit', clearHardKill);

    child.stdout?.on('data', (chunk) => {
      if (settled || overflowed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      outBytes += buf.length;
      if (outBytes > SELF_CHECK_MAX_BYTES) {
        overflowed = true;
        abortChild();
        doneErr(new InstallerError('SELF_CHECK_FAILED', 'CLI 自检输出超出安全上限'));
        return;
      }
      chunks.push(buf);
    });

    child.stderr?.on('data', (chunk) => {
      if (settled || overflowed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      errBytes += buf.length;
      if (errBytes > SELF_CHECK_MAX_BYTES) {
        overflowed = true;
        abortChild();
        doneErr(new InstallerError('SELF_CHECK_FAILED', 'CLI 自检错误输出超出安全上限'));
      }
    });

    child.on('error', () => {
      clearHardKill();
      if (cancelled) doneErr(new InstallerError('CANCELLED', '安装任务已取消'));
      else doneErr(new InstallerError('SELF_CHECK_FAILED', 'CLI 自检进程启动失败'));
    });

    child.on('close', (code) => {
      clearHardKill();
      if (cancelled) {
        doneErr(new InstallerError('CANCELLED', '安装任务已取消'));
        return;
      }
      if (timedOut || overflowed) return;
      if (code !== 0) {
        doneErr(new InstallerError('SELF_CHECK_FAILED', 'CLI 自检退出码异常'));
        return;
      }
      const stdout = Buffer.concat(chunks).toString('utf8');
      const m = stdout.match(/(\d+\.\d+\.\d+)/);
      if (!m) {
        doneErr(new InstallerError('SELF_CHECK_FAILED', 'CLI 自检未返回合法版本号'));
        return;
      }
      doneOk(m[1]);
    });
  });
}

// ── 镜像测速（单飞合并 + 30s 内存缓存） ───────────────────────────────────────
let _probeCache = null; // { probedAt, recommendedSource, sources }
let _probeInflight = null;

function buildUnprobedSources() {
  return BUILTIN_SOURCES.map((s) => ({
    id: s.id,
    label: s.label,
    region: s.region,
    reachable: null,
    latencyMs: null,
    latestVersion: null,
    viaProxy: false,
    errorCode: null,
  }));
}

function pickRecommendedSource(sources) {
  const cnReachable = sources
    .filter((s) => s.region === 'cn' && s.reachable === true && Number.isFinite(s.latencyMs))
    .sort((a, b) => a.latencyMs - b.latencyMs);
  if (cnReachable.length > 0) return cnReachable[0].id;
  const npmjs = sources.find((s) => s.id === 'npmjs' && s.reachable === true);
  if (npmjs) return 'npmjs';
  const official = sources.find((s) => s.id === 'official-native' && s.reachable === true);
  if (official) return 'official-native';
  return null;
}

async function probeSingleSource(src, { signal = null, fetchImpl = undiciFetch, lookupImpl = null } = {}) {
  const start = Date.now();
  const url = src.kind === 'official-native'
    ? `${src.releaseBase}/latest`
    : `${src.registryBase}/${NPM_MAIN_PKG_ENCODED}/latest`;
  const headers = src.kind === 'official-native'
    ? { Accept: 'text/plain' }
    : { Accept: 'application/vnd.npm.install-v1+json, application/json' };

  let viaProxy = false;
  let lastCode = 'SOURCE_UNREACHABLE';

  const attempt = async (proxyUrl, timeoutMs) => {
    const attemptStart = Date.now();
    const out = await safeFetch(url, {
      method: 'GET',
      sourceId: src.id,
      allowedHosts: src.allowedHosts,
      headers,
      timeoutMs,
      signal,
      proxyUrl,
      fetchImpl,
      lookupImpl,
    });
    let failed = false;
    try {
      const { res } = out;
      if (!res.ok) {
        try { await res.body?.cancel(); } catch {}
        failed = true;
        throw new InstallerError('SOURCE_UNREACHABLE', `HTTP ${res.status}`);
      }
      const bodyTimeout = Math.max(500, timeoutMs - (Date.now() - attemptStart));
      const text = await readResponseTextBounded(res, {
        maxBytes: PROBE_MAX_BODY_BYTES,
        timeoutMs: bodyTimeout,
        signal,
        abortRequest: out.abortRequest,
      });
      let latestVersion = null;
      if (src.kind === 'official-native') {
        const v = String(text || '').trim();
        if (UPSTREAM_VERSION_RE.test(v) && v.length <= 64) latestVersion = v;
      } else {
        const data = parseJsonNoProto(text);
        const v = String(data?.version || data?.['dist-tags']?.latest || '').trim();
        if (UPSTREAM_VERSION_RE.test(v) && v.length <= 64) latestVersion = v;
      }
      if (!latestVersion) {
        throw new InstallerError('SOURCE_UNREACHABLE', '版本元数据异常');
      }
      return { latestVersion, latencyMs: Math.max(1, Date.now() - start) };
    } catch (err) {
      failed = true;
      out.abortRequest?.(err);
      throw err;
    } finally {
      out.cleanupSignal?.({ forceDestroy: failed });
    }
  };

  try {
    const res = await attempt(null, PROBE_TIMEOUT_MS);
    return {
      id: src.id,
      label: src.label,
      region: src.region,
      reachable: true,
      latencyMs: res.latencyMs,
      latestVersion: res.latestVersion,
      viaProxy: false,
      errorCode: null,
    };
  } catch (err) {
    lastCode = err?.code || 'SOURCE_UNREACHABLE';
    if (!signal?.aborted && err?.networkLayer && lastCode !== 'REDIRECT_BLOCKED' && lastCode !== 'CANCELLED') {
      const proxyUrl = normalizeProxyUrl(await resolveLiveProxy());
      if (proxyUrl) {
        const remaining = Math.max(1200, PROBE_TIMEOUT_MS - (Date.now() - start));
        try {
          const res = await attempt(proxyUrl, Math.min(PROBE_TIMEOUT_MS, remaining));
          viaProxy = true;
          return {
            id: src.id,
            label: src.label,
            region: src.region,
            reachable: true,
            latencyMs: res.latencyMs,
            latestVersion: res.latestVersion,
            viaProxy,
            errorCode: null,
          };
        } catch (err2) {
          lastCode = err2?.code || lastCode;
        }
      }
    }
  }

  return {
    id: src.id,
    label: src.label,
    region: src.region,
    reachable: false,
    latencyMs: null,
    latestVersion: null,
    viaProxy,
    errorCode: lastCode,
  };
}

export function getMirrorsSnapshot() {
  const now = Date.now();
  if (_probeCache && now - _probeCache.ts < PROBE_CACHE_TTL_MS) {
    return {
      ok: true,
      recommendedSource: _probeCache.recommendedSource,
      probedAt: _probeCache.probedAt,
      cached: true,
      sources: _probeCache.sources.map((s) => ({ ...s })),
    };
  }
  return {
    ok: true,
    recommendedSource: _probeCache ? _probeCache.recommendedSource : 'npmmirror',
    probedAt: _probeCache ? _probeCache.probedAt : null,
    cached: false,
    sources: _probeCache ? _probeCache.sources.map((s) => ({ ...s })) : buildUnprobedSources(),
  };
}

export async function probeMirrors({ force = false, fetchImpl = undiciFetch, lookupImpl = dns.lookup } = {}) {
  const now = Date.now();
  if (!force && _probeCache && now - _probeCache.ts < PROBE_CACHE_TTL_MS) {
    return {
      ok: true,
      recommendedSource: _probeCache.recommendedSource,
      probedAt: _probeCache.probedAt,
      cached: true,
      sources: _probeCache.sources.map((s) => ({ ...s })),
    };
  }
  if (_probeInflight) return _probeInflight;

  _probeInflight = (async () => {
    const sources = await Promise.all(
      BUILTIN_SOURCES.map((s) => probeSingleSource(s, { fetchImpl, lookupImpl })),
    );
    const probedAt = new Date().toISOString();
    const recommendedSource = pickRecommendedSource(sources);
    _probeCache = { ts: Date.now(), probedAt, recommendedSource, sources };
    return {
      ok: true,
      recommendedSource,
      probedAt,
      cached: false,
      sources: sources.map((s) => ({ ...s })),
    };
  })();

  try {
    return await _probeInflight;
  } finally {
    _probeInflight = null;
  }
}

// ── 单飞状态机与 SSE 广播器 ───────────────────────────────────────────────────
function createEmptyJob() {
  return {
    jobId: null,
    status: 'idle',
    stage: 'idle',
    source: null,
    resolvedSource: null,
    sourceLabel: null,
    version: null,
    receivedBytes: 0,
    totalBytes: null,
    percent: null,
    speedBps: 0,
    etaSeconds: null,
    attempt: 0,
    fallbackFrom: null,
    activated: false,
    effectiveSource: null,
    errorCode: null,
    error: null,
    recoveryHint: null,
    startedAt: null,
    finishedAt: null,
  };
}

let _currentJob = createEmptyJob();
let _jobStageHistory = []; // 当前运行任务的阶段回放记录（仅运行中供刚建连的 SSE 补发早期 stage）
let _activeAbort = null;
let _inCriticalSection = false;
let _jobTimeoutTimer = null;

// 活跃 SSE 客户端集合：Set<{ res, jobIdFilter, heartbeatTimer }>
const _sseClients = new Set();

export function isCliInstallRunning() {
  return _currentJob.status === 'running';
}

export function getCurrentJobSnapshot() {
  return { ..._currentJob };
}

function removeSseClient(client) {
  if (!_sseClients.has(client)) return;
  _sseClients.delete(client);
  if (client.heartbeatTimer) {
    clearInterval(client.heartbeatTimer);
    client.heartbeatTimer = null;
  }
}

function writeSseFrame(client, eventName, payload) {
  const { res } = client;
  if (!res || res.writableEnded || res.destroyed) {
    removeSseClient(client);
    try { res?.destroy(); } catch {}
    return false;
  }
  try {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    res.write(frame);
    return true;
  } catch {
    removeSseClient(client);
    try { res.destroy(); } catch {}
    return false;
  }
}

function broadcastSse(eventName, payload, { closeAfter = false } = {}) {
  for (const client of [..._sseClients]) {
    if (client.jobIdFilter && payload?.jobId && client.jobIdFilter !== payload.jobId) continue;
    const ok = writeSseFrame(client, eventName, payload);
    if (ok && closeAfter) {
      removeSseClient(client);
      try { client.res.end(); } catch {}
    }
  }
}

export function attachSseStream(req, res, requestedJobId = null) {
  const jobId = typeof requestedJobId === 'string' && requestedJobId.trim() ? requestedJobId.trim() : null;
  if (jobId) {
    if (!_currentJob.jobId || _currentJob.jobId !== jobId) {
      return { ok: false, status: 404, code: 'JOB_NOT_FOUND', error: '未找到对应的安装任务' };
    }
  }

  // 先清理一遍已死连接再做容量校验
  for (const c of [..._sseClients]) {
    if (!c.res || c.res.writableEnded || c.res.destroyed) {
      removeSseClient(c);
    }
  }

  if (_sseClients.size >= MAX_SSE_STREAMS) {
    return {
      ok: false,
      status: 429,
      code: 'TOO_MANY_STREAMS',
      error: '进度监听连接数已达上限，请关闭多余标签页后重试',
    };
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const snap = getCurrentJobSnapshot();
  // 终态或 idle：仅推送一条 snapshot 后立即关流，不计入长连接
  if (snap.status !== 'running') {
    try {
      res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
      res.end();
    } catch {
      try { res.destroy(); } catch {}
    }
    return { ok: true, ended: true };
  }

  const client = {
    res,
    jobIdFilter: jobId,
    heartbeatTimer: null,
  };
  _sseClients.add(client);

  if (!writeSseFrame(client, 'snapshot', snap)) {
    return { ok: true, ended: true };
  }
  // 补发当前运行任务已发生的早期 stage 帧（避免 202 返回到客户端建立 SSE 之间错过 resolving）；
  // 若当前已处于 cancelling，不再把较早的 downloading 等帧覆盖在 cancelling 之上。
  if (snap.stage === 'cancelling') {
    const cancelFrame = _jobStageHistory.find((f) => f.jobId === snap.jobId && f.stage === 'cancelling') || {
      jobId: snap.jobId,
      stage: 'cancelling',
      resolvedSource: snap.resolvedSource,
      sourceLabel: snap.sourceLabel,
      version: snap.version,
      message: '正在取消并清理临时文件…',
    };
    if (!writeSseFrame(client, 'stage', cancelFrame)) {
      return { ok: true, ended: true };
    }
  } else {
    for (const stFrame of _jobStageHistory) {
      if (stFrame.jobId === snap.jobId) {
        if (!writeSseFrame(client, 'stage', stFrame)) {
          return { ok: true, ended: true };
        }
      }
    }
  }

  const cleanup = () => removeSseClient(client);
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);

  client.heartbeatTimer = setInterval(() => {
    if (!client.res || client.res.writableEnded || client.res.destroyed) {
      removeSseClient(client);
      try { client.res?.destroy(); } catch {}
      return;
    }
    try {
      client.res.write(': ping\n\n');
    } catch {
      removeSseClient(client);
      try { client.res.destroy(); } catch {}
    }
  }, SSE_HEARTBEAT_MS);
  client.heartbeatTimer.unref?.();

  return { ok: true, ended: false };
}

export function getActiveSseCount() {
  return _sseClients.size;
}

// ── 下载与单趟哈希 ────────────────────────────────────────────────────────────
async function streamDownloadAndHash(url, destFile, {
  source,
  signal,
  expectedAlgoSet,
  onProgress,
  fetchImpl = undiciFetch,
  lookupImpl = null,
}) {
  const { res, abortRequest, cleanupSignal } = await safeFetchWithBoundedProxy(url, {
    method: 'GET',
    sourceId: source.id,
    allowedHosts: source.allowedHosts,
    timeoutMs: HEADERS_TIMEOUT_MS,
    signal,
    fetchImpl,
    lookupImpl,
  });

  let fh = null;
  let stallTimer = null;
  let failed = false;
  const resetStall = (onStall) => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(onStall, STALL_TIMEOUT_MS);
    stallTimer.unref?.();
  };

  try {
    if (!res.ok || !res.body) {
      try { await res.body?.cancel(); } catch {}
      throw new InstallerError('SOURCE_UNREACHABLE', `下载失败 (HTTP ${res.status})`);
    }
    const clRaw = res.headers.get('content-length');
    const parsedCl = clRaw ? Number(clRaw) : NaN;
    const totalBytes = Number.isFinite(parsedCl) && parsedCl > 0 ? Math.floor(parsedCl) : null;
    if (totalBytes !== null && totalBytes > MAX_ARCHIVE_BYTES) {
      try { await res.body?.cancel(); } catch {}
      abortRequest?.(new Error('oversize'));
      throw new InstallerError('ARCHIVE_TOO_LARGE', '上游归档体积超出 500 MiB 安全上限');
    }

    const hashers = new Map();
    for (const algo of expectedAlgoSet) {
      hashers.set(algo, crypto.createHash(algo));
    }
    if (!hashers.has('sha256')) {
      hashers.set('sha256', crypto.createHash('sha256'));
    }

    fh = await fsp.open(destFile, 'w', 0o600);
    const reader = res.body.getReader();
    let stalled = false;
    let receivedBytes = 0;
    const startedAt = Date.now();
    let lastEmitAt = 0;
    let lastEmitPercent = -1;

    const triggerStall = () => {
      stalled = true;
      try { reader.cancel(new Error('stall')); } catch {}
      try { abortRequest?.(new Error('stall')); } catch {}
    };

    const onAbort = () => {
      try { reader.cancel(new Error('aborted')); } catch {}
      try { abortRequest?.(new Error('aborted')); } catch {}
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        throw new InstallerError('CANCELLED', '任务已取消');
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      for (;;) {
        resetStall(triggerStall);
        const { done, value } = await reader.read();
        if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
        if (stalled) {
          throw new InstallerError('NETWORK_TIMEOUT', '下载停滞超过 30 秒，已自动中止');
        }
        if (signal?.aborted) {
          throw new InstallerError('CANCELLED', '任务已取消');
        }
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        receivedBytes += buf.length;
        if (receivedBytes > MAX_ARCHIVE_BYTES) {
          try { await reader.cancel(); } catch {}
          abortRequest?.(new Error('oversize'));
          throw new InstallerError('ARCHIVE_TOO_LARGE', '下载体积超出 500 MiB 安全上限');
        }

        for (const h of hashers.values()) h.update(buf);

        let offset = 0;
        while (offset < buf.length) {
          const w = await fh.write(buf, offset, buf.length - offset);
          offset += w.bytesWritten;
        }

        const now = Date.now();
        const elapsedMs = Math.max(1, now - startedAt);
        const speedBps = Math.round((receivedBytes * 1000) / elapsedMs);
        const percent = totalBytes !== null
          ? Math.min(100, Math.floor((receivedBytes * 100) / totalBytes))
          : null;
        const etaSeconds = (
          elapsedMs >= ETA_MIN_ELAPSED_MS
          && receivedBytes >= ETA_MIN_BYTES
          && totalBytes !== null
          && totalBytes > receivedBytes
          && speedBps > 1024
        )
          ? Math.max(1, Math.round((totalBytes - receivedBytes) / speedBps))
          : null;

        const percentChanged = percent !== null && percent !== lastEmitPercent;
        if (now - lastEmitAt >= PROGRESS_THROTTLE_MS || percentChanged) {
          lastEmitAt = now;
          if (percent !== null) lastEmitPercent = percent;
          onProgress?.({ receivedBytes, totalBytes, percent, speedBps, etaSeconds });
        }
      }
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    await fh.sync();
    await fh.close();
    fh = null;

    // 最后推一帧收尾进度
    const finalElapsed = Math.max(1, Date.now() - startedAt);
    const finalSpeed = Math.round((receivedBytes * 1000) / finalElapsed);
    onProgress?.({
      receivedBytes,
      totalBytes,
      percent: totalBytes !== null ? Math.min(100, Math.round((receivedBytes * 100) / totalBytes)) : null,
      speedBps: finalSpeed,
      etaSeconds: totalBytes !== null ? 0 : null,
    });

    const digests = {};
    for (const [algo, h] of hashers.entries()) {
      const raw = h.digest();
      digests[algo] = {
        hex: raw.toString('hex'),
        base64: raw.toString('base64'),
      };
    }
    return { receivedBytes, totalBytes, digests };
  } catch (err) {
    failed = true;
    abortRequest?.(err);
    if (err instanceof InstallerError) throw err;
    if (signal?.aborted) throw new InstallerError('CANCELLED', '任务已取消');
    throw new InstallerError('SOURCE_UNREACHABLE', '下载流意外中断', { networkLayer: true });
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (fh) { try { await fh.close(); } catch {} }
    cleanupSignal?.({ forceDestroy: failed });
  }
}

// ── 候选源序列计算（严格渠道隔离与有限回退） ──────────────────────────────────
export async function buildCandidateSourceList(requestedSource, autoFallback) {
  if (requestedSource === 'official-native') {
    // 严格渠道隔离：official-native 绝不跨渠道降级第三方镜像
    return ['official-native'];
  }

  // 按测速结果排序国内三镜像（未测速或不可达按默认顺序保底）
  const snap = getMirrorsSnapshot();
  const byId = new Map(snap.sources.map((s) => [s.id, s]));
  const orderedCn = [...CN_SOURCE_IDS].sort((a, b) => {
    const sa = byId.get(a);
    const sb = byId.get(b);
    const ra = sa?.reachable === true;
    const rb = sb?.reachable === true;
    if (ra && !rb) return -1;
    if (!ra && rb) return 1;
    if (ra && rb) return (sa.latencyMs ?? 99999) - (sb.latencyMs ?? 99999);
    return CN_SOURCE_IDS.indexOf(a) - CN_SOURCE_IDS.indexOf(b);
  });

  const npmjsReachable = byId.get('npmjs')?.reachable === true;
  const hasLiveProxy = Boolean(normalizeProxyUrl(await resolveLiveProxy()));
  const allowNpmjsFallback = npmjsReachable || hasLiveProxy;

  if (requestedSource === 'auto') {
    return allowNpmjsFallback ? [...orderedCn, 'npmjs'] : orderedCn;
  }

  // 显式指定单个 npm 源（npmmirror | tencent | huawei | npmjs）
  if (!autoFallback) {
    return [requestedSource];
  }
  const rest = orderedCn.filter((id) => id !== requestedSource);
  if (requestedSource !== 'npmjs' && allowNpmjsFallback) {
    rest.push('npmjs');
  }
  return [requestedSource, ...rest];
}

// ── 单源完整解析/下载/验签/提取/架构检验/自检流程 ──────────────────────────────
function parseJsonNoProto(text) {
  if (typeof text !== 'string' || /"(?:__proto__|constructor|prototype)"\s*:/.test(text)) {
    throw new InstallerError('ARCHIVE_UNSAFE', '上游元数据包含非法键');
  }
  const obj = JSON.parse(text, (k, v) => {
    if (FORBIDDEN_JSON_KEYS.has(k)) throw new InstallerError('ARCHIVE_UNSAFE', '上游元数据包含非法键');
    return v;
  });
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new InstallerError('SOURCE_UNREACHABLE', '上游元数据格式非法');
  }
  return obj;
}

async function fetchJsonSafe(url, { source, signal, headers = {}, fetchImpl = undiciFetch, lookupImpl = null }) {
  const { res, abortRequest, cleanupSignal } = await safeFetchWithBoundedProxy(url, {
    method: 'GET',
    sourceId: source.id,
    allowedHosts: source.allowedHosts,
    headers,
    timeoutMs: HEADERS_TIMEOUT_MS,
    signal,
    fetchImpl,
    lookupImpl,
  });
  let failed = false;
  try {
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      throw new InstallerError('SOURCE_UNREACHABLE', `上游元数据请求失败 (HTTP ${res.status})`, { httpStatus: res.status });
    }
    const text = await readResponseTextBounded(res, {
      maxBytes: METADATA_MAX_BODY_BYTES,
      timeoutMs: HEADERS_TIMEOUT_MS,
      signal,
      abortRequest,
    });
    return parseJsonNoProto(text);
  } catch (err) {
    failed = true;
    abortRequest?.(err);
    throw err;
  } finally {
    cleanupSignal?.({ forceDestroy: failed });
  }
}

async function fetchTextSafe(url, { source, signal, headers = {}, fetchImpl = undiciFetch, lookupImpl = null }) {
  const { res, abortRequest, cleanupSignal } = await safeFetchWithBoundedProxy(url, {
    method: 'GET',
    sourceId: source.id,
    allowedHosts: source.allowedHosts,
    headers,
    timeoutMs: HEADERS_TIMEOUT_MS,
    signal,
    fetchImpl,
    lookupImpl,
  });
  let failed = false;
  try {
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      throw new InstallerError('SOURCE_UNREACHABLE', `上游请求失败 (HTTP ${res.status})`);
    }
    return await readResponseTextBounded(res, {
      maxBytes: METADATA_MAX_BODY_BYTES,
      timeoutMs: HEADERS_TIMEOUT_MS,
      signal,
      abortRequest,
    });
  } catch (err) {
    failed = true;
    abortRequest?.(err);
    throw err;
  } finally {
    cleanupSignal?.({ forceDestroy: failed });
  }
}

function shouldFallbackToNpmRootMeta(err) {
  if (!err || err.networkLayer === true) return false;
  if (
    err.code === 'NETWORK_TIMEOUT'
    || err.code === 'CANCELLED'
    || err.code === 'REDIRECT_BLOCKED'
    || err.code === 'ARCHIVE_TOO_LARGE'
    || err.code === 'ARCHIVE_UNSAFE'
  ) {
    return false;
  }
  return err.httpStatus === 404 || err.httpStatus === 405 || err.httpStatus === 501;
}

async function executeSingleSourceAttempt({
  source,
  requestedVersion,
  platformInfo,
  stagingDir,
  signal,
  onStage,
  onProgress,
  fetchImpl = undiciFetch,
  lookupImpl = dns.lookup,
}) {
  const payloadDir = path.join(stagingDir, 'payload');
  await fsp.rm(payloadDir, { recursive: true, force: true });
  await fsp.mkdir(payloadDir, { recursive: true, mode: 0o700 });

  onStage('resolving', { resolvedSource: source.id, sourceLabel: source.label, message: `正在从${source.label}解析版本元数据…` });

  let resolvedVersion = requestedVersion || null;
  let integrityRecord = null;
  let sha256Hex = null;
  let binaryBytes = 0;

  if (source.kind === 'npm') {
    if (!resolvedVersion) {
      let latestMeta;
      try {
        latestMeta = await fetchJsonSafe(`${source.registryBase}/${NPM_MAIN_PKG_ENCODED}/latest`, {
          source,
          signal,
          headers: { Accept: 'application/vnd.npm.install-v1+json, application/json' },
          fetchImpl,
          lookupImpl,
        });
      } catch (err) {
        if (!shouldFallbackToNpmRootMeta(err)) throw err;
        // 仅在非网络层/非超时错误（如镜像 HTTP 404/405 不支持 /latest 子路径）时回退读包根元数据
        latestMeta = await fetchJsonSafe(`${source.registryBase}/${NPM_MAIN_PKG_ENCODED}`, {
          source,
          signal,
          headers: { Accept: 'application/vnd.npm.install-v1+json, application/json' },
          fetchImpl,
          lookupImpl,
        });
      }
      const v = String(latestMeta?.version || latestMeta?.['dist-tags']?.latest || '').trim();
      if (!v || v.length > 64 || !UPSTREAM_VERSION_RE.test(v)) {
        throw new InstallerError('ARCHIVE_UNSAFE', '上游返回了非法版本号格式');
      }
      resolvedVersion = v;
    }

    const encodedPlatformPkg = encodeURIComponent(platformInfo.npmPkg);
    let pkgVerMeta;
    try {
      pkgVerMeta = await fetchJsonSafe(`${source.registryBase}/${encodedPlatformPkg}/${encodeURIComponent(resolvedVersion)}`, {
        source,
        signal,
        headers: { Accept: 'application/vnd.npm.install-v1+json, application/json' },
        fetchImpl,
        lookupImpl,
      });
    } catch (err) {
      if (!shouldFallbackToNpmRootMeta(err)) throw err;
      const rootMeta = await fetchJsonSafe(`${source.registryBase}/${encodedPlatformPkg}`, {
        source,
        signal,
        headers: { Accept: 'application/vnd.npm.install-v1+json, application/json' },
        fetchImpl,
        lookupImpl,
      });
      pkgVerMeta = rootMeta?.versions?.[resolvedVersion];
      if (!pkgVerMeta || typeof pkgVerMeta !== 'object') {
        throw new InstallerError('SOURCE_UNREACHABLE', `未找到版本 ${resolvedVersion} 的平台分包元数据`);
      }
    }

    const tarballUrl = pkgVerMeta?.dist?.tarball;
    const rawIntegrity = pkgVerMeta?.dist?.integrity;
    if (typeof tarballUrl !== 'string' || !tarballUrl) {
      throw new InstallerError('SOURCE_UNREACHABLE', '上游分包元数据缺失下载地址');
    }
    validateTargetUrl(tarballUrl, source.allowedHosts);

    const sriList = parseSriIntegrity(rawIntegrity);
    if (sriList.length === 0) {
      throw new InstallerError('INTEGRITY_MISSING', '上游分包元数据缺失强完整性摘要 (SHA-512/SHA-256)');
    }
    integrityRecord = rawIntegrity.trim();

    onStage('downloading', {
      resolvedSource: source.id,
      sourceLabel: source.label,
      version: resolvedVersion,
      message: `正在从${source.label}下载 v${resolvedVersion}…`,
    });

    const downloadTgz = path.join(stagingDir, 'download.tgz');
    await fsp.rm(downloadTgz, { force: true });
    const algoSet = new Set(sriList.map((s) => s.algo));
    const dl = await streamDownloadAndHash(tarballUrl, downloadTgz, {
      source,
      signal,
      expectedAlgoSet: algoSet,
      onProgress,
      fetchImpl,
      lookupImpl,
    });

    onStage('verifying', {
      resolvedSource: source.id,
      sourceLabel: source.label,
      version: resolvedVersion,
      message: '正在校验安装包完整性摘要…',
    });

    // 校验所有支持的强算法（优先 sha512）均须匹配
    for (const sri of sriList) {
      const actualB64 = dl.digests[sri.algo]?.base64 || '';
      const aBuf = Buffer.from(actualB64, 'utf8');
      const eBuf = Buffer.from(sri.expectedB64, 'utf8');
      if (aBuf.length !== eBuf.length || !crypto.timingSafeEqual(aBuf, eBuf)) {
        await fsp.rm(downloadTgz, { force: true }).catch(() => {});
        throw new InstallerError('CHECKSUM_MISMATCH', '下载包完整性摘要不匹配，已拦截并清理残包');
      }
    }
    sha256Hex = dl.digests.sha256.hex;

    onStage('extracting', {
      resolvedSource: source.id,
      sourceLabel: source.label,
      version: resolvedVersion,
      message: '正在流式安全解压可执行文件…',
    });

    const targetBinEntry = `package/${platformInfo.binaryName}`;
    try {
      await extractTarGzFileSafely(downloadTgz, payloadDir, {
        maxExtractedBytes: MAX_EXTRACTED_BYTES,
        maxEntries: MAX_ARCHIVE_ENTRIES,
        allowSymlinks: false,
        allowInternalHardLinks: false,
        allowGnuLongLink: false,
        allowContiguous: false,
        maxPaxBytes: 64 * 1024,
        maxGnuLongNameBytes: 4 * 1024,
        signal,
        fileFilter: (normPath) => {
          if (normPath === targetBinEntry) return platformInfo.binaryName;
          if (normPath === 'package/package.json') return 'package.json';
          return false;
        },
      });
    } catch (err) {
      await fsp.rm(downloadTgz, { force: true }).catch(() => {});
      if (err instanceof ArchiveError) {
        throw new InstallerError(err.code, err.message);
      }
      throw err;
    }

    // 解压完成立刻删除原始压缩包，绝不带入正式目录
    await fsp.rm(downloadTgz, { force: true }).catch(() => {});

    // 核对提取出的 package.json 包名与版本（允许平台分包名或主包名 @anthropic-ai/claude-code，版本号必须显式存在且匹配）
    const pkgJsonPath = path.join(payloadDir, 'package.json');
    try {
      const pkgText = await fsp.readFile(pkgJsonPath, 'utf8');
      const pkgObj = parseJsonNoProto(pkgText);
      const nameValid = pkgObj.name === platformInfo.npmPkg || pkgObj.name === '@anthropic-ai/claude-code';
      const versionValid = typeof pkgObj.version === 'string' && pkgObj.version === resolvedVersion;
      if (!nameValid || !versionValid) {
        throw new InstallerError('BINARY_INVALID', '归档内 package.json 包名或版本号缺失/不匹配');
      }
    } catch (err) {
      if (err instanceof InstallerError) throw err;
      throw new InstallerError('BINARY_INVALID', '归档缺失合法的 package.json 元信息');
    }
  } else {
    // official-native 通道
    if (!resolvedVersion) {
      const rawLatest = await fetchTextSafe(`${source.releaseBase}/latest`, {
        source,
        signal,
        headers: { Accept: 'text/plain' },
        fetchImpl,
        lookupImpl,
      });
      const v = String(rawLatest || '').trim();
      if (!v || v.length > 64 || !UPSTREAM_VERSION_RE.test(v)) {
        throw new InstallerError('ARCHIVE_UNSAFE', '官方原生通道返回了非法版本号格式');
      }
      resolvedVersion = v;
    }

    const manifest = await fetchJsonSafe(`${source.releaseBase}/${encodeURIComponent(resolvedVersion)}/manifest.json`, {
      source,
      signal,
      headers: { Accept: 'application/json' },
      fetchImpl,
      lookupImpl,
    });
    const pEntry = manifest?.platforms?.[platformInfo.officialKey];
    const expectedSha = typeof pEntry?.checksum === 'string'
      ? pEntry.checksum.trim()
      : (typeof pEntry?.sha256 === 'string' ? pEntry.sha256.trim() : '');
    if (!SHA256_HEX_RE.test(expectedSha)) {
      throw new InstallerError('INTEGRITY_MISSING', '官方原生清单缺失 64 位小写 SHA-256 校验摘要');
    }
    const downloadUrl = typeof pEntry?.url === 'string' && pEntry.url.trim()
      ? pEntry.url.trim()
      : `${source.releaseBase}/${encodeURIComponent(resolvedVersion)}/${platformInfo.officialKey}/${platformInfo.binaryName}`;
    validateTargetUrl(downloadUrl, source.allowedHosts);

    onStage('downloading', {
      resolvedSource: source.id,
      sourceLabel: source.label,
      version: resolvedVersion,
      message: `正在从${source.label}下载 v${resolvedVersion}…`,
    });

    const downloadBin = path.join(stagingDir, 'download.bin');
    await fsp.rm(downloadBin, { force: true });
    const dl = await streamDownloadAndHash(downloadUrl, downloadBin, {
      source,
      signal,
      expectedAlgoSet: new Set(['sha256']),
      onProgress,
      fetchImpl,
      lookupImpl,
    });

    onStage('verifying', {
      resolvedSource: source.id,
      sourceLabel: source.label,
      version: resolvedVersion,
      message: '正在校验官方原生文件 SHA-256 摘要…',
    });

    const actualHex = dl.digests.sha256.hex;
    const aBuf = Buffer.from(actualHex, 'utf8');
    const eBuf = Buffer.from(expectedSha, 'utf8');
    if (aBuf.length !== eBuf.length || !crypto.timingSafeEqual(aBuf, eBuf)) {
      await fsp.rm(downloadBin, { force: true }).catch(() => {});
      throw new InstallerError('CHECKSUM_MISMATCH', '官方原生二进制 SHA-256 校验不匹配，已拦截并清理残包');
    }
    sha256Hex = actualHex;
    integrityRecord = `sha256-${dl.digests.sha256.base64}`;

    onStage('extracting', {
      resolvedSource: source.id,
      sourceLabel: source.label,
      version: resolvedVersion,
      message: '正在整理可执行文件…',
    });
    // 同卷原子 rename，免二次拷贝 324 MiB
    await fsp.rename(downloadBin, path.join(payloadDir, platformInfo.binaryName));
  }

  // 校验目标二进制架构与魔数
  const stagedBin = path.join(payloadDir, platformInfo.binaryName);
  const binCheck = await verifyBinaryArchitecture(stagedBin, {
    platform: platformInfo.platform,
    arch: platformInfo.arch,
  });
  binaryBytes = binCheck.size;

  if (!isWin) {
    await fsp.chmod(stagedBin, 0o755);
  }
  if (isMac) {
    try {
      await execFileP('/usr/bin/xattr', ['-d', 'com.apple.quarantine', stagedBin], {
        timeout: 3000,
        shell: false,
      });
    } catch {
      // 文件本身未携带 quarantine 属性时 xattr 返回非零，忽略
    }
  }

  // 写入 payload/meta.json
  const installedAt = new Date().toISOString();
  await atomicWriteJson(path.join(payloadDir, 'meta.json'), {
    version: resolvedVersion,
    platformKey: platformInfo.platformKey,
    binaryName: platformInfo.binaryName,
    source: source.id,
    integrity: integrityRecord,
    sha256: sha256Hex,
    bytes: binaryBytes,
    installedAt,
  });

  onStage('self-checking', {
    resolvedSource: source.id,
    sourceLabel: source.label,
    version: resolvedVersion,
    message: '正在隔离环境中执行 --version 自检…',
  });

  const checkedVer = await runIsolatedSelfCheck(stagedBin, { signal });
  const expectedCoreVer = resolvedVersion.split('-')[0];
  if (checkedVer !== expectedCoreVer) {
    throw new InstallerError('SELF_CHECK_FAILED', 'CLI 自检返回版本号与目标安装版本不一致');
  }
  return {
    version: resolvedVersion,
    checkedVersion: checkedVer,
    source: source.id,
    integrity: integrityRecord,
    sha256: sha256Hex,
    bytes: binaryBytes,
    installedAt,
    payloadDir,
  };
}

// ── 受控错误与恢复建议构造 ────────────────────────────────────────────────────
function buildFailureDetails(err, { requestedSource, allCnFailed }) {
  const code = err?.code || 'SOURCE_UNREACHABLE';
  const safeMsgMap = {
    SOURCE_UNREACHABLE: allCnFailed
      ? CN_ALL_FAILED_REMINDER
      : '所选下载源暂时不可达，请检查网络连接或切换其他安装源',
    NETWORK_TIMEOUT: allCnFailed
      ? CN_ALL_FAILED_REMINDER
      : '下载连接或传输超时，请重试或切换其他安装源',
    REDIRECT_BLOCKED: '上游跳转目标或地址不符合安全策略，已拦截',
    INTEGRITY_MISSING: '上游元数据缺少强完整性校验摘要，已拒绝安装',
    CHECKSUM_MISMATCH: '安装包校验和不匹配，文件可能损坏，已清理残包',
    ARCHIVE_TOO_LARGE: '安装包体积或条目数超出安全上限，已拦截',
    ARCHIVE_UNSAFE: '安装包结构不符合安全规范，已拦截',
    BINARY_INVALID: '提取的可执行文件与当前系统架构不匹配或无效',
    SELF_CHECK_FAILED: '下载的 CLI 在隔离自检中未能正常运行',
    INSUFFICIENT_DISK_SPACE: '目标磁盘剩余空间不足 1 GiB，请清理空间后重试',
    DISK_OR_PERMISSION_ERROR: '托管安装目录不可写或存在权限异常',
    UNSUPPORTED_PLATFORM: '当前系统或 CPU 架构暂不支持一键安装',
  };

  let errorText = safeMsgMap[code] || sanitizeErrorText(err?.message || '安装失败');
  if (allCnFailed && !errorText.includes(CN_ALL_FAILED_REMINDER)) {
    errorText = `${CN_ALL_FAILED_REMINDER}（${errorText}）`;
  }

  let recoveryHint = err?.recoveryHint || null;
  if (!recoveryHint) {
    if (allCnFailed) {
      recoveryHint = `${CN_ALL_FAILED_REMINDER}，或展开下方「改用外部终端安装」按官方指引操作。`;
    } else if (requestedSource === 'official-native') {
      recoveryHint = '官方原生通道直连受限时，可点击改用免 VPN 国内镜像安装，或先开启代理后重试。';
    } else if (code === 'SELF_CHECK_FAILED') {
      recoveryHint = '请检查系统安全软件是否拦截执行，或切换其他安装源重试。';
    } else {
      recoveryHint = '可点击「重试」或切换其他下载源，也可使用下方外部终端安装兜底。';
    }
  }
  return { errorCode: code, error: errorText, recoveryHint };
}

// ── 生效 CLI 归属与状态聚合 ───────────────────────────────────────────────────
export function resolveEffectiveSource(activeHit) {
  if (!activeHit) return null;
  if (activeHit.via === 'managed') return 'managed';
  if (activeHit.via === 'override') return 'override';
  return 'system';
}

function classifyActiveCliMethod(activeHit, effectiveSource) {
  if (!activeHit) return null;
  if (effectiveSource === 'managed') return 'managed';
  if (isWin) {
    return /npm|node_modules|nodejs/i.test(activeHit.path) ? 'npm' : 'native';
  }
  if (/Caskroom|Cellar|\/brew\//i.test(activeHit.path)) return 'brew';
  if (/node_modules|\/npm|\.nvm|\.npm-global|\/lib\/node/.test(activeHit.path)) return 'npm';
  return 'native';
}

async function probeCliVersionQuick(binPath) {
  if (!binPath) return null;
  const r = await execBinaryProbe(binPath, ['--version'], 6000);
  if (!r.ok) return null;
  const tuple = parseCliVersion(r.stdout);
  return tuple ? tuple.join('.') : null;
}

export async function getInstallerStatus() {
  const platformInfo = detectPlatformInfo();
  const [rosettaWarning, activeHit, retainedDirs] = await Promise.all([
    detectRosettaWarning(),
    resolveClaudeAsync({ refresh: true }).catch(() => null),
    listRetainedVersionDirs(),
  ]);
  const managed = resolveManagedClaude();
  const effectiveSource = resolveEffectiveSource(activeHit);

  let activeVersion = null;
  if (activeHit) {
    if (effectiveSource === 'managed' && managed?.version) {
      activeVersion = managed.version;
    } else {
      activeVersion = await probeCliVersionQuick(activeHit.path);
    }
  }

  const activeMethod = classifyActiveCliMethod(activeHit, effectiveSource);

  return {
    ok: true,
    platform: platformInfo.platform,
    arch: platformInfo.arch,
    platformKey: platformInfo.platformKey,
    supported: platformInfo.supported,
    rosettaWarning,
    cliReady: Boolean(activeHit),
    activeCli: {
      installed: Boolean(activeHit),
      version: activeVersion,
      method: activeMethod,
      source: effectiveSource,
      effectiveSource,
      path: activeHit?.path || null,
      managed: effectiveSource === 'managed',
    },
    managed: {
      installed: Boolean(managed),
      version: managed?.version || null,
      path: managed?.path || null,
      source: managed?.source || null,
      preferOverSystem: Boolean(managed?.preferOverSystem),
      installedAt: managed?.installedAt || null,
      active: effectiveSource === 'managed',
      retainedVersions: retainedDirs.length,
    },
    job: getCurrentJobSnapshot(),
  };
}

// ── 启动单飞安装任务 ──────────────────────────────────────────────────────────
export function validateInstallRequestBody(body) {
  if (body === undefined || body === null) {
    return { ok: true, source: 'auto', version: null, autoFallback: true, activate: true };
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: '请求体必须是 JSON 对象' };
  }
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_SOURCE_FIELDS.has(key)) {
      return { ok: false, status: 400, code: 'INVALID_SOURCE', error: '不支持自定义下载地址或冲突源字段' };
    }
    if (!ALLOWED_INSTALL_FIELDS.has(key)) {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: '请求包含不支持的参数字段' };
    }
  }

  const rawSource = body.source === undefined ? 'auto' : body.source;
  if (typeof rawSource !== 'string' || !ALLOWED_SOURCES.includes(rawSource)) {
    return { ok: false, status: 400, code: 'INVALID_SOURCE', error: '安装源不在受信任内置列表中' };
  }

  let version = null;
  if (body.version !== undefined && body.version !== null && body.version !== '') {
    if (typeof body.version !== 'string' || !EXACT_VERSION_RE.test(body.version.trim())) {
      return { ok: false, status: 400, code: 'INVALID_VERSION', error: '版本号必须符合 X.Y.Z 精确语义版本格式' };
    }
    version = body.version.trim();
  }

  let autoFallback = true;
  if (body.autoFallback !== undefined) {
    if (typeof body.autoFallback !== 'boolean') {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'autoFallback 必须是布尔值' };
    }
    autoFallback = body.autoFallback;
  }

  let activate = true;
  if (body.activate !== undefined) {
    if (typeof body.activate !== 'boolean') {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'activate 必须是布尔值' };
    }
    activate = body.activate;
  }

  return { ok: true, source: rawSource, version, autoFallback, activate };
}

export async function startInstall(body = {}, { fetchImpl = undiciFetch, lookupImpl = null, statfsImpl = fsp.statfs } = {}) {
  const parsed = validateInstallRequestBody(body);
  if (!parsed.ok) return parsed;

  const platformInfo = detectPlatformInfo();
  if (!platformInfo.supported) {
    return { ok: false, status: 400, code: 'UNSUPPORTED_PLATFORM', error: `当前平台 ${platformInfo.platformKey} 暂不支持托管一键安装` };
  }

  if (_currentJob.status === 'running') {
    return {
      ok: false,
      status: 409,
      code: 'INSTALL_IN_PROGRESS',
      error: '已有托管 CLI 安装任务正在进行中',
      jobId: _currentJob.jobId,
    };
  }
  if (_externalUpdateRunningChecker()) {
    return {
      ok: false,
      status: 409,
      code: 'UPDATE_IN_PROGRESS',
      error: '已有 CLI 更新任务正在运行中，请等待完成或取消后再安装',
    };
  }

  // 磁盘空间预检（< 1 GiB 返回 507）
  try {
    await checkDiskSpaceForManaged({ statfsImpl });
  } catch (err) {
    return {
      ok: false,
      status: err?.status || 507,
      code: err?.code || 'INSUFFICIENT_DISK_SPACE',
      error: err?.message || '磁盘剩余空间不足 1 GiB',
    };
  }

  // 同步占单飞槽并二次复检既有更新任务（闭合 checkDiskSpaceForManaged await 窗口的并发 TOCTOU）
  if (_currentJob.status === 'running') {
    return {
      ok: false,
      status: 409,
      code: 'INSTALL_IN_PROGRESS',
      error: '已有托管 CLI 安装任务正在进行中',
      jobId: _currentJob.jobId,
    };
  }
  if (_externalUpdateRunningChecker()) {
    return {
      ok: false,
      status: 409,
      code: 'UPDATE_IN_PROGRESS',
      error: '已有 CLI 更新任务正在运行中，请等待完成或取消后再安装',
    };
  }

  const jobId = `cli-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const startedAt = new Date().toISOString();
  _inCriticalSection = false;
  _jobStageHistory = [];
  _activeAbort = new AbortController();
  _currentJob = {
    ...createEmptyJob(),
    jobId,
    status: 'running',
    stage: 'resolving',
    source: parsed.source,
    version: parsed.version,
    startedAt,
  };

  // 总任务时长 15 分钟硬超时
  if (_jobTimeoutTimer) clearTimeout(_jobTimeoutTimer);
  let totalTimedOut = false;
  _jobTimeoutTimer = setTimeout(() => {
    totalTimedOut = true;
    if (!_inCriticalSection && _activeAbort && !_activeAbort.signal.aborted) {
      _activeAbort.abort(new Error('job_timeout'));
    }
  }, TOTAL_JOB_TIMEOUT_MS);
  _jobTimeoutTimer.unref?.();

  // 后台异步执行，接口立即返回 202
  void runInstallBackground({
    jobId,
    requestedSource: parsed.source,
    requestedVersion: parsed.version,
    autoFallback: parsed.autoFallback,
    activate: parsed.activate,
    platformInfo,
    signal: _activeAbort.signal,
    wasTotalTimedOut: () => totalTimedOut,
    fetchImpl,
    lookupImpl,
  });

  return {
    ok: true,
    status: 202,
    jobId,
    job: getCurrentJobSnapshot(),
  };
}

async function runInstallBackground({
  jobId,
  requestedSource,
  requestedVersion,
  autoFallback,
  activate,
  platformInfo,
  signal,
  wasTotalTimedOut,
  fetchImpl,
  lookupImpl,
}) {
  const stagingName = `.staging-${jobId}`;
  activeStagingDirs.add(stagingName);
  let stagingDir = null;
  const triedCnSources = new Set();

  const updateStage = (stage, extra = {}) => {
    if (_currentJob.jobId !== jobId) return;
    if (_currentJob.stage === 'cancelling' && stage !== 'cancelling') return;
    _currentJob.stage = stage;
    if (extra.resolvedSource !== undefined) _currentJob.resolvedSource = extra.resolvedSource;
    if (extra.sourceLabel !== undefined) _currentJob.sourceLabel = extra.sourceLabel;
    if (extra.version !== undefined) _currentJob.version = extra.version;
    const payload = {
      jobId,
      stage,
      resolvedSource: _currentJob.resolvedSource,
      sourceLabel: _currentJob.sourceLabel,
      version: _currentJob.version,
      message: extra.message || '',
    };
    if (_jobStageHistory.length < 32) {
      _jobStageHistory.push(payload);
    }
    broadcastSse('stage', payload);
  };

  const handleProgress = (p) => {
    if (_currentJob.jobId !== jobId || _currentJob.stage === 'cancelling') return;
    _currentJob.receivedBytes = p.receivedBytes;
    _currentJob.totalBytes = p.totalBytes;
    _currentJob.percent = p.percent;
    _currentJob.speedBps = p.speedBps;
    _currentJob.etaSeconds = p.etaSeconds;
    broadcastSse('progress', {
      jobId,
      stage: 'downloading',
      resolvedSource: _currentJob.resolvedSource,
      sourceLabel: _currentJob.sourceLabel,
      version: _currentJob.version,
      receivedBytes: p.receivedBytes,
      totalBytes: p.totalBytes,
      percent: p.percent,
      speedBps: p.speedBps,
      etaSeconds: p.etaSeconds,
    });
  };

  try {
    const { cliRoot, versionsDir } = await ensureManagedDirs();
    stagingDir = path.join(cliRoot, stagingName);
    await fsp.mkdir(stagingDir, { recursive: true, mode: 0o700 });

    const candidates = await buildCandidateSourceList(requestedSource, autoFallback);
    const canProbeNpmjsLast = (
      requestedSource !== 'official-native'
      && requestedSource !== 'npmjs'
      && (requestedSource === 'auto' || autoFallback)
      && !candidates.includes('npmjs')
    );
    let npmjsProbeChecked = false;
    let lastError = null;
    let succeeded = null;

    const safeCleanupStaging = async () => {
      try {
        await safeRemoveManagedEntry(['cli', stagingName]);
      } catch {}
    };

    for (let idx = 0; idx < candidates.length; idx += 1) {
      if (signal.aborted) {
        throw wasTotalTimedOut()
          ? new InstallerError('NETWORK_TIMEOUT', '安装任务总耗时超过 15 分钟上限')
          : new InstallerError('CANCELLED', '任务已取消');
      }
      const srcId = candidates[idx];
      const source = SOURCE_BY_ID.get(srcId);
      if (!source) continue;
      if (source.region === 'cn') triedCnSources.add(source.id);

      _currentJob.attempt = idx + 1;
      _currentJob.resolvedSource = source.id;
      _currentJob.sourceLabel = source.label;
      _currentJob.receivedBytes = 0;
      _currentJob.totalBytes = null;
      _currentJob.percent = null;
      _currentJob.speedBps = 0;
      _currentJob.etaSeconds = null;

      try {
        succeeded = await executeSingleSourceAttempt({
          source,
          requestedVersion,
          platformInfo,
          stagingDir,
          signal,
          onStage: updateStage,
          onProgress: handleProgress,
          fetchImpl,
          lookupImpl,
        });
        break;
      } catch (err) {
        lastError = err;
        if (signal.aborted) {
          throw wasTotalTimedOut()
            ? new InstallerError('NETWORK_TIMEOUT', '安装任务总耗时超过 15 分钟上限')
            : new InstallerError('CANCELLED', '任务已取消');
        }
        // 安全与环境硬错误不静默吞掉；若尚有备选镜像且属于可切源类错误，清理暂存并切下一源
        const nonFallbackCodes = new Set([
          'CANCELLED',
          'INSUFFICIENT_DISK_SPACE',
          'DISK_OR_PERMISSION_ERROR',
          'UNSUPPORTED_PLATFORM',
        ]);
        // 当国内三镜像全败且尚未测速过 npmjs 时，仅在实测 npmjs 可达时才纳入最后兜底（绝不切 official-native）
        if (!nonFallbackCodes.has(err?.code) && idx + 1 >= candidates.length && canProbeNpmjsLast && !npmjsProbeChecked) {
          npmjsProbeChecked = true;
          const snap = getMirrorsSnapshot();
          const npmjsSnap = snap.sources.find((s) => s.id === 'npmjs');
          if (npmjsSnap && npmjsSnap.reachable === null) {
            const npmjsSrc = SOURCE_BY_ID.get('npmjs');
            const probeRes = await probeSingleSource(npmjsSrc, { signal, fetchImpl, lookupImpl }).catch(() => null);
            if (signal.aborted) {
              throw wasTotalTimedOut()
                ? new InstallerError('NETWORK_TIMEOUT', '安装任务总耗时超过 15 分钟上限')
                : new InstallerError('CANCELLED', '任务已取消');
            }
            if (probeRes?.reachable === true) {
              candidates.push('npmjs');
            }
          }
        }
        const hasNext = idx + 1 < candidates.length;
        if (nonFallbackCodes.has(err?.code) || !hasNext) {
          throw err;
        }
        const nextSource = SOURCE_BY_ID.get(candidates[idx + 1]);
        _currentJob.fallbackFrom = source.id;
        broadcastSse('fallback', {
          jobId,
          fromSource: source.id,
          toSource: nextSource.id,
          toSourceLabel: nextSource.label,
          reasonCode: err?.code || 'SOURCE_UNREACHABLE',
          reason: sanitizeErrorText(err?.message || '当前源不可用，正在切换备源'),
        });
        // 清理当前源的暂存文件再试下一源（经根锚定删除，不承诺断点续传）
        await safeCleanupStaging();
        await fsp.mkdir(stagingDir, { recursive: true, mode: 0o700 });
      }
    }

    if (!succeeded) {
      throw lastError || new InstallerError('SOURCE_UNREACHABLE', '所有可用下载源均失败');
    }

    // 进入不可中断激活临界区前做最后一次取消判定
    if (signal.aborted) {
      throw wasTotalTimedOut()
        ? new InstallerError('NETWORK_TIMEOUT', '安装任务总耗时超过 15 分钟上限')
        : new InstallerError('CANCELLED', '任务已取消');
    }

    _inCriticalSection = true;
    updateStage('activating', {
      resolvedSource: succeeded.source,
      sourceLabel: SOURCE_BY_ID.get(succeeded.source)?.label || succeeded.source,
      version: succeeded.version,
      message: '正在原子切换激活版本…',
    });

    let finalBinPath = null;
    let effectiveSource = null;
    let activated = false;

    await withManagedLock(async () => {
      await assertManagedChainSafe(['cli', 'versions'], { mustExist: true });
      const dirName = `${succeeded.version}-${crypto.randomBytes(4).toString('hex')}`;
      const targetVersionDir = path.join(versionsDir, dirName);
      await renameDirWithWinRetry(succeeded.payloadDir, targetVersionDir);

      // 若之前未设置过 preferOverSystem，或本次显式指定 activate，则按 activate 写入
      const prevManaged = resolveManagedClaude();
      const nextPrefer = activate ? true : Boolean(prevManaged?.preferOverSystem);

      const currentPointer = {
        schemaVersion: 1,
        version: succeeded.version,
        dirName,
        platformKey: platformInfo.platformKey,
        binaryName: platformInfo.binaryName,
        source: succeeded.source,
        preferOverSystem: nextPrefer,
        integrity: succeeded.integrity,
        sha256: succeeded.sha256,
        bytes: succeeded.bytes,
        installedAt: succeeded.installedAt,
      };
      await atomicWriteJson(path.join(cliRoot, 'current.json'), currentPointer, { mode: 0o600 });

      // 立即经根锚定删除空暂存外壳并尽力清理超出最近 2 版的陈旧托管目录
      await safeCleanupStaging();
      await sweepManagedUnlocked({ cleanOldVersions: true, cleanStaleStaging: false });

      clearClaudeResolverCache();
      finalBinPath = path.join(targetVersionDir, platformInfo.binaryName);

      // 诚实激活反馈：现场重解析当前实际生效 CLI（不覆盖用户手动外部 override）
      const activeHit = await resolveClaudeAsync({ refresh: true }).catch(() => null);
      effectiveSource = resolveEffectiveSource(activeHit);
      activated = effectiveSource === 'managed';
    });

    try {
      broadcast({
        type: 'cli-installer-changed',
        action: 'installed',
        version: succeeded.version,
        effectiveSource,
        activated,
      });
    } catch {}

    _currentJob.status = 'done';
    _currentJob.stage = 'done';
    _currentJob.version = succeeded.version;
    _currentJob.activated = activated;
    _currentJob.effectiveSource = effectiveSource;
    _currentJob.errorCode = null;
    _currentJob.error = null;
    _currentJob.recoveryHint = null;
    _currentJob.finishedAt = new Date().toISOString();

    broadcastSse('done', {
      jobId,
      status: 'done',
      stage: 'done',
      version: succeeded.version,
      path: finalBinPath,
      source: succeeded.source,
      activated,
      effectiveSource,
    }, { closeAfter: true });
  } catch (err) {
    // 先经根锚定彻底清理暂存目录，再发布 cancelled / error 终态（保证 cancelling 期间保持 status:'running' 直至清净）
    if (stagingDir) {
      try { await safeRemoveManagedEntry(['cli', stagingName]); } catch {}
    }
    const isCancel = err?.code === 'CANCELLED' && !wasTotalTimedOut();
    if (isCancel) {
      _currentJob.status = 'cancelled';
      _currentJob.stage = 'cancelled';
      _currentJob.errorCode = 'CANCELLED';
      _currentJob.error = null;
      _currentJob.recoveryHint = null;
      _currentJob.finishedAt = new Date().toISOString();
      broadcastSse('cancelled', {
        jobId,
        status: 'cancelled',
        stage: 'cancelled',
        cleaned: true,
      }, { closeAfter: true });
    } else {
      const effectiveErr = wasTotalTimedOut()
        ? new InstallerError('NETWORK_TIMEOUT', '安装任务总耗时超过 15 分钟上限')
        : err;
      const coveredAllCn = CN_SOURCE_IDS.every((id) => triedCnSources.has(id));
      const allCnFailed = requestedSource !== 'official-native'
        && (requestedSource === 'auto' || autoFallback)
        && coveredAllCn
        && (effectiveErr?.code === 'SOURCE_UNREACHABLE' || effectiveErr?.code === 'NETWORK_TIMEOUT');
      const details = buildFailureDetails(effectiveErr, { requestedSource, allCnFailed });
      _currentJob.status = 'error';
      _currentJob.stage = 'error';
      _currentJob.errorCode = details.errorCode;
      _currentJob.error = details.error;
      _currentJob.recoveryHint = details.recoveryHint;
      _currentJob.finishedAt = new Date().toISOString();
      broadcastSse('error', {
        jobId,
        status: 'error',
        stage: 'error',
        errorCode: details.errorCode,
        error: details.error,
        recoveryHint: details.recoveryHint,
        cleaned: true,
      }, { closeAfter: true });
    }
  } finally {
    if (_jobTimeoutTimer) {
      clearTimeout(_jobTimeoutTimer);
      _jobTimeoutTimer = null;
    }
    _inCriticalSection = false;
    _activeAbort = null;
    activeStagingDirs.delete(stagingName);
    if (stagingDir) {
      try { await safeRemoveManagedEntry(['cli', stagingName]); } catch {}
    }
  }
}

// ── 幂等取消任务 ──────────────────────────────────────────────────────────────
export function cancelInstall(requestedJobId = null) {
  const jobId = typeof requestedJobId === 'string' && requestedJobId.trim() ? requestedJobId.trim() : null;

  if (jobId) {
    if (!_currentJob.jobId || _currentJob.jobId !== jobId) {
      return { ok: false, status: 404, code: 'JOB_NOT_FOUND', error: '未找到对应的安装任务' };
    }
  }

  if (_currentJob.status !== 'running') {
    return {
      ok: true,
      status: 200,
      cancelled: false,
      state: _currentJob.status,
    };
  }

  if (_inCriticalSection || _currentJob.stage === 'activating') {
    return {
      ok: true,
      status: 200,
      cancelled: false,
      jobId: _currentJob.jobId,
      state: 'activating',
      reason: 'CRITICAL_SECTION',
    };
  }

  if (_currentJob.stage !== 'cancelling') {
    _currentJob.stage = 'cancelling';
    const cancelPayload = {
      jobId: _currentJob.jobId,
      stage: 'cancelling',
      resolvedSource: _currentJob.resolvedSource,
      sourceLabel: _currentJob.sourceLabel,
      version: _currentJob.version,
      message: '正在取消并清理临时文件…',
    };
    if (_jobStageHistory.length < 32) {
      _jobStageHistory.push(cancelPayload);
    }
    broadcastSse('stage', cancelPayload);
    try { _activeAbort?.abort(new Error('user_cancelled')); } catch {}
  }

  return {
    ok: true,
    status: 200,
    cancelled: true,
    jobId: _currentJob.jobId,
    state: 'cancelling',
  };
}

// ── 单真值托管/系统激活切换 ───────────────────────────────────────────────────
async function updateCurrentPreferUnlocked(preferOverSystem) {
  const managed = resolveManagedClaude();
  if (!managed) return null;
  await assertManagedChainSafe(['cli', 'current.json'], { mustExist: true });
  const cliRoot = getManagedCliRoot();
  const nextPointer = {
    schemaVersion: 1,
    version: managed.version,
    dirName: managed.dirName,
    platformKey: managed.platformKey,
    binaryName: managed.binaryName,
    source: managed.source,
    preferOverSystem: Boolean(preferOverSystem),
    integrity: managed.integrity,
    sha256: managed.sha256,
    bytes: managed.bytes,
    installedAt: managed.installedAt,
  };
  await atomicWriteJson(path.join(cliRoot, 'current.json'), nextPointer, { mode: 0o600 });
  return nextPointer;
}

/** 供 PUT /api/claude-active 同步修改托管 preferOverSystem（调用方已持或经锁执行）。 */
export async function syncManagedPreferFromClaudeActive(preferOverSystem, { clearOverride = false } = {}) {
  return withManagedLock(async () => {
    if (_currentJob.status === 'running') {
      throw new InstallerError('INSTALL_IN_PROGRESS', '托管安装任务运行中，请稍后再切换', { status: 409 });
    }
    const updated = await updateCurrentPreferUnlocked(preferOverSystem);
    // 仅当托管版真实存在且成功写入 preferOverSystem 后才清除原 override，防止托管失效时误清用户配置
    if (updated && clearOverride) {
      setClaudeOverride('');
    }
    clearClaudeResolverCache();
    return Boolean(updated);
  });
}

export async function activateManaged({ preferOverSystem = true } = {}) {
  if (typeof preferOverSystem !== 'boolean') {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'preferOverSystem 必须是布尔值' };
  }

  return withManagedLock(async () => {
    if (_currentJob.status === 'running') {
      return { ok: false, status: 409, code: 'INSTALL_IN_PROGRESS', error: '请先等待或取消当前安装任务' };
    }
    const managed = resolveManagedClaude();
    if (preferOverSystem && !managed) {
      return { ok: false, status: 404, code: 'MANAGED_NOT_INSTALLED', error: '本机尚未安装应用托管版 Claude Code CLI' };
    }

    try {
      if (managed) {
        await updateCurrentPreferUnlocked(preferOverSystem);
      }
      if (preferOverSystem) {
        // 启用托管版优先时清除指向其他安装的手动覆盖，绝不向 claude-bin.json 写带版本号托管路径
        setClaudeOverride('');
      }
      clearClaudeResolverCache();
    } catch (err) {
      return {
        ok: false,
        status: err?.status || 500,
        code: err?.code || 'DISK_OR_PERMISSION_ERROR',
        error: err?.message || '更新托管激活状态失败',
      };
    }

    const activeHit = await resolveClaudeAsync({ refresh: true }).catch(() => null);
    const effectiveSource = resolveEffectiveSource(activeHit);
    const activated = effectiveSource === 'managed';
    const activeVer = activeHit
      ? (activated && managed?.version ? managed.version : await probeCliVersionQuick(activeHit.path))
      : null;

    try {
      broadcast({
        type: 'cli-installer-changed',
        action: 'activated',
        preferOverSystem,
        effectiveSource,
        activated,
      });
    } catch {}

    return {
      ok: true,
      status: 200,
      preferOverSystem,
      activated,
      effectiveSource,
      activeCli: {
        installed: Boolean(activeHit),
        version: activeVer,
        method: classifyActiveCliMethod(activeHit, effectiveSource),
        source: effectiveSource,
        path: activeHit?.path || null,
      },
    };
  });
}

// ── 安全卸载托管版 CLI（先摘激活指针再扫 versions/，三态幂等） ────────────────
export async function uninstallManaged() {
  return withManagedLock(async () => {
    if (_currentJob.status === 'running') {
      return { ok: false, status: 409, code: 'INSTALL_IN_PROGRESS', error: '请先等待或取消当前安装任务' };
    }

    // 根锚定安全核验：绝不跟随托管根或 cli/current.json/versions 的符号链删除目录外文件
    try {
      await assertManagedChainSafe(['cli']);
      await assertManagedChainSafe(['cli', 'current.json']);
      await assertManagedChainSafe(['cli', 'versions']);
    } catch (err) {
      return {
        ok: false,
        status: 500,
        code: 'DISK_OR_PERMISSION_ERROR',
        error: err?.message || '托管目录安全校验失败',
      };
    }

    const cliRoot = getManagedCliRoot();
    const currentFile = path.join(cliRoot, 'current.json');
    const versionsDir = path.join(cliRoot, 'versions');

    let hadCurrent = false;
    try {
      const st = await fsp.lstat(currentFile);
      hadCurrent = st.isFile() && !st.isSymbolicLink();
    } catch {}

    let versionEntries = [];
    try {
      const st = await fsp.lstat(versionsDir);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        versionEntries = await fsp.readdir(versionsDir, { withFileTypes: true });
      }
    } catch {}

    const rawOv = getClaudeOverrideRaw();
    let overrideCleared = false;
    if (rawOv.path && isPathInsideManagedCli(rawOv.path)) {
      setClaudeOverride('');
      overrideCleared = true;
    }

    const hadManaged = hadCurrent || versionEntries.length > 0;
    if (!hadManaged) {
      if (overrideCleared) clearClaudeResolverCache();
      const fallbackHit = await resolveClaudeAsync({ refresh: true }).catch(() => null);
      const fallbackVersion = fallbackHit ? await probeCliVersionQuick(fallbackHit.path) : null;
      return {
        ok: true,
        status: 200,
        removed: false,
        pendingCleanup: false,
        overrideCleared,
        fallbackActiveCli: {
          installed: Boolean(fallbackHit),
          path: fallbackHit?.path || null,
          version: fallbackVersion,
        },
      };
    }

    // Windows 卸载前先尽力停掉正在运行的托管常驻 CLI，降低 claude.exe 占用触发 pendingCleanup 的概率
    if (isWin && _beforeManagedUninstallHook) {
      try {
        const curActive = await resolveClaudeAsync({ refresh: false }).catch(() => null);
        if (curActive?.via === 'managed' || (curActive?.path && isPathInsideManagedCli(curActive.path))) {
          await _beforeManagedUninstallHook();
        }
      } catch {}
    }

    // 1. 先原子移除 current.json 并立即清缓存 + 广播，绝不遗留半废激活指针
    if (hadCurrent) {
      try {
        await fsp.unlink(currentFile);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          return {
            ok: false,
            status: 500,
            code: 'DISK_OR_PERMISSION_ERROR',
            error: '无法移除托管激活指针',
          };
        }
      }
    }
    clearClaudeResolverCache();

    // 2. 直接扫描 versions/ 子目录删除（绝不信任并删除 current.json 中可能被篡改的外部路径）
    let pendingCleanup = false;
    for (const ent of versionEntries) {
      if (ent.name === '.' || ent.name === '..') continue;
      const entryPath = path.join(versionsDir, ent.name);
      if (ent.isSymbolicLink()) {
        // 对被恶意塞入 versions/ 的符号链仅移除链接本身，绝不递归解引用目标
        try { await fsp.unlink(entryPath); } catch (err) {
          if (WIN_RETRY_CODES.has(err?.code)) pendingCleanup = true;
        }
        continue;
      }
      try {
        const res = await safeRemoveManagedEntry(['cli', 'versions', ent.name]);
        if (res.busy) pendingCleanup = true;
      } catch (err) {
        if (WIN_RETRY_CODES.has(err?.code)) pendingCleanup = true;
        else {
          return {
            ok: false,
            status: 500,
            code: 'DISK_OR_PERMISSION_ERROR',
            error: '删除托管版本目录失败',
          };
        }
      }
    }

    clearClaudeResolverCache();
    // 卸载托管版后若无在跑安装任务，复位陈旧的 done/error/cancelled 作业态，避免切回面板误显已完成
    if (_currentJob.status !== 'running') {
      _currentJob = createEmptyJob();
      _jobStageHistory = [];
    }
    const fallbackHit = await resolveClaudeAsync({ refresh: true }).catch(() => null);
    const fallbackVersion = fallbackHit ? await probeCliVersionQuick(fallbackHit.path) : null;

    try {
      broadcast({
        type: 'cli-installer-changed',
        action: 'uninstalled',
        pendingCleanup,
      });
    } catch {}

    return {
      ok: true,
      status: 200,
      removed: true,
      pendingCleanup,
      overrideCleared,
      fallbackActiveCli: {
        installed: Boolean(fallbackHit),
        path: fallbackHit?.path || null,
        version: fallbackVersion,
      },
    };
  });
}

// ── 进程退出清理 ──────────────────────────────────────────────────────────────
export function shutdownCliInstaller() {
  try { _activeAbort?.abort(new Error('server_shutdown')); } catch {}
  if (_jobTimeoutTimer) {
    clearTimeout(_jobTimeoutTimer);
    _jobTimeoutTimer = null;
  }
  for (const client of [..._sseClients]) {
    removeSseClient(client);
    try { client.res?.end(); } catch {}
  }
  for (const agent of _directAgents.values()) {
    try { agent.close(); } catch {}
  }
  _directAgents.clear();
  for (const agent of _proxyAgents.values()) {
    try { agent.close(); } catch {}
  }
  _proxyAgents.clear();
}

/** 仅供单测重置进程内存态。 */
export function _resetCliInstallerForTest() {
  shutdownCliInstaller();
  _probeCache = null;
  _probeInflight = null;
  _currentJob = createEmptyJob();
  _jobStageHistory = [];
  _inCriticalSection = false;
  activeStagingDirs.clear();
  _rosettaCached = null;
}

// 供调试/测试检查 URL 清洗无泄露
export { stripUrlCredentialsAndQuery };
