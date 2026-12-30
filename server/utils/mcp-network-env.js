// r360: MCP 子进程网络环境统一构建、代理探活/清理/脱敏、NO_PROXY 保护、企业私服防覆盖与封闭国内主镜像回退。
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { stripShellRuntimeEnv } from './child-env.js';
import { applyBundledToolchainEnv } from './bundled-tools.js';
import { classifyMcpRuntime } from './builtin-mcp-servers.js';
import {
  detectLocalProxy,
  isLoopbackProxyHost,
  probeHttpProxyProtocol,
  probeTcp,
} from '../routes/version-check.js';

// 封闭单一国内主镜像白名单（严禁外部请求字段注入，不声明未使用的悬空备选）
export const CN_MIRROR_NPM_REGISTRY = 'https://registry.npmmirror.com';
export const CN_MIRROR_UV_INDEX = 'https://pypi.tuna.tsinghua.edu.cn/simple';
export const CN_MIRROR_UV_PYTHON = 'https://registry.npmmirror.com/-/binary/python-build-standalone';

const ALL_PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'npm_config_proxy', 'npm_config_https_proxy'];
const NPM_HTTP_PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'npm_config_proxy', 'npm_config_https_proxy'];
const LOOPBACK_NO_PROXY_DEFAULTS = ['127.0.0.1', 'localhost', '::1'];
const ANSI_RE = /\x1B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

export function getEnvCI(env, targetKey) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.hasOwn(env, targetKey) && env[targetKey] !== undefined) return env[targetKey];
  const lower = String(targetKey).toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower && env[k] !== undefined) return env[k];
  }
  return undefined;
}

export function deleteEnvCI(env, targetKey) {
  if (!env || typeof env !== 'object') return;
  const lower = String(targetKey).toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) delete env[k];
  }
}

export function setEnvNormalized(env, key, value, { platform = process.platform, pairedLower = false } = {}) {
  deleteEnvCI(env, key);
  if (value === undefined || value === null || value === '') return;
  const strVal = String(value);
  if (platform === 'win32') {
    env[key] = strVal;
    return;
  }
  if (pairedLower) {
    env[key.toUpperCase()] = strVal;
    env[key.toLowerCase()] = strVal;
  } else {
    env[key] = strVal;
  }
}

export function parseProxyUrlLoose(raw) {
  const s = String(raw ?? '').trim();
  if (!s || /[\r\n\0]/.test(s)) return null;
  const candidates = /^[a-z][a-z\d+.-]*:\/\//i.test(s) ? [s] : [`http://${s}`];
  for (const cand of candidates) {
    try {
      const u = new URL(cand);
      if (u.hostname) return u;
    } catch { /* try next */ }
  }
  return null;
}

export function isSocksProtocol(urlObj) {
  return Boolean(urlObj && /^socks(?:4|4a|5|5h)?:$/i.test(urlObj.protocol));
}

export function isHttpProxyProtocol(urlObj) {
  return Boolean(urlObj && /^https?:$/i.test(urlObj.protocol));
}

function defaultPortForProtocol(protocol) {
  const p = String(protocol || '').toLowerCase();
  if (p === 'https:') return 443;
  if (p.startsWith('socks')) return 1080;
  return 80;
}

/**
 * 规范化代理 URL：若无 scheme 则补全 `http://`（完整保留原始 userinfo 与 host:port），
 * 防止后续 new ProxyAgent(url) 因裸 `host:port` 抛 Invalid URL。
 */
export function normalizeProxyUrlString(rawVal, parsedUrl = null) {
  const s = String(rawVal ?? '').trim();
  const u = parsedUrl || parseProxyUrlLoose(s);
  if (!u) return null;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(s)) return s;
  return `${u.protocol}//${s}`;
}

/**
 * 遮罩代理地址中的用户名/密码，仅在含凭据时输出 `<protocol>//***@<host>`；
 * 无凭据代理原样返回 `<protocol>//<host>`；解析失败安全兜底返回 null。
 */
export function maskProxyUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const u = parseProxyUrlLoose(rawUrl);
    if (!u) return null;
    if (u.username || u.password) {
      return `${u.protocol}//***@${u.host}`;
    }
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

/**
 * 仅对含用户名或密码的代理 URL 提取待脱敏凭据串（按长度降序）；
 * 无凭据普通代理（如 http://127.0.0.1:7897）绝不纳入脱敏集合，防止误伤正常诊断信息。
 */
export function extractProxySecrets(urls = []) {
  const list = Array.isArray(urls) ? urls : [urls];
  const out = new Set();
  const addMin = (s, minLen = 4) => {
    if (typeof s === 'string' && s.length >= minLen) out.add(s);
  };
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const u = parseProxyUrlLoose(raw);
    if (!u || (!u.username && !u.password)) continue;
    addMin(raw.trim(), 4);
    addMin(u.href, 4);
    addMin(u.href.replace(/\/$/, ''), 4);
    const decUser = safeDecodeURIComponent(u.username);
    const decPass = safeDecodeURIComponent(u.password);
    if (u.username || u.password) {
      addMin(`${u.username}:${u.password}`, 4);
      addMin(`${decUser}:${decPass}`, 4);
    }
    addMin(u.username, 4);
    addMin(decUser, 4);
    addMin(u.password, 4);
    addMin(decPass, 4);
    if (decPass) {
      try { addMin(encodeURIComponent(decPass), 4); } catch {}
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** 收集环境对象中全部代理变量值，提取其中含凭据代理的脱敏列表。 */
export function extractProxySecretsFromEnv(...envs) {
  const urls = [];
  for (const e of envs) {
    if (!e || typeof e !== 'object') continue;
    for (const key of ALL_PROXY_ENV_KEYS) {
      const val = getEnvCI(e, key);
      if (typeof val === 'string' && val.trim()) urls.push(val.trim());
    }
  }
  return extractProxySecrets(urls);
}

export function mergeLoopbackNoProxy(existingRaw) {
  const items = String(existingRaw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const lowerSet = new Set(items.map((s) => s.toLowerCase()));
  for (const d of LOOPBACK_NO_PROXY_DEFAULTS) {
    if (!lowerSet.has(d.toLowerCase())) {
      items.push(d);
      lowerSet.add(d.toLowerCase());
    }
  }
  return items.join(',');
}

const MAX_CONFIG_FILE_BYTES = 64 * 1024;

function readTextSafe(filePath, readFileFn = fs.readFileSync) {
  if (!filePath) return '';
  try {
    if (readFileFn === fs.readFileSync) {
      const lst = fs.lstatSync(filePath);
      if (lst.isSymbolicLink() || !lst.isFile()) return '';
      const fd = fs.openSync(filePath, 'r');
      try {
        const len = Math.min(Math.max(0, Number(lst.size) || 0), MAX_CONFIG_FILE_BYTES);
        if (len === 0) return '';
        const buf = Buffer.allocUnsafe(len);
        const bytesRead = fs.readSync(fd, buf, 0, len, 0);
        return buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
    }
    const raw = readFileFn(filePath, 'utf8');
    const str = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
    return str.slice(0, MAX_CONFIG_FILE_BYTES);
  } catch {
    return '';
  }
}

function resolveUvConfigPath(env, { home = homedir(), platform = process.platform } = {}) {
  const explicit = getEnvCI(env, 'UV_CONFIG_FILE');
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  if (platform === 'win32') {
    const appData = getEnvCI(env, 'APPDATA') || path.win32.join(home, 'AppData', 'Roaming');
    return path.win32.join(appData, 'uv', 'uv.toml');
  }
  const xdg = getEnvCI(env, 'XDG_CONFIG_HOME') || path.join(home, '.config');
  return path.join(xdg, 'uv', 'uv.toml');
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && inDouble) { i += 1; continue; }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

/**
 * 检测是否存在自定义 npm 源（env 任意大小写 npm_config_registry 或 ~/.npmrc / NPM_CONFIG_USERCONFIG 非官方源）。
 */
export function hasCustomNpmRegistry(env = {}, { home = homedir(), readFileFn = fs.readFileSync } = {}) {
  const envReg = getEnvCI(env, 'npm_config_registry');
  if (typeof envReg === 'string' && envReg.trim()) return true;
  const npmrcPath = getEnvCI(env, 'NPM_CONFIG_USERCONFIG') || path.join(home, '.npmrc');
  const text = readTextSafe(npmrcPath, readFileFn);
  if (!text) return false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const m = line.match(/^registry\s*=\s*(.+)$/i);
    if (!m) continue;
    const val = m[1].trim().replace(/^["']|["']$/g, '').trim();
    if (!val) continue;
    try {
      const u = new URL(val);
      if (u.hostname.toLowerCase() !== 'registry.npmjs.org') return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * 检测是否存在自定义 uv PyPI 源（env 或 uv.toml 的 default-index / index-url / [[index]]）。
 * 一旦命中即视为企业私有源环境，整体跳过 UV_DEFAULT_INDEX 与 UV_PYTHON_INSTALL_MIRROR 注入。
 */
export function hasCustomUvIndex(env = {}, { home = homedir(), platform = process.platform, readFileFn = fs.readFileSync } = {}) {
  for (const k of ['UV_DEFAULT_INDEX', 'UV_INDEX_URL', 'UV_INDEX', 'PIP_INDEX_URL']) {
    const v = getEnvCI(env, k);
    if (typeof v === 'string' && v.trim()) return true;
  }
  const uvToml = readTextSafe(resolveUvConfigPath(env, { home, platform }), readFileFn);
  if (!uvToml) return false;
  for (const rawLine of uvToml.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (/^(?:default-index|index-url)\s*=\s*\S/.test(line) || /^\[\[index\]\](?:\s|$)/.test(line)) {
      return true;
    }
  }
  return false;
}

export function hasCustomUvPythonMirror(env = {}, { home = homedir(), platform = process.platform, readFileFn = fs.readFileSync } = {}) {
  const v = getEnvCI(env, 'UV_PYTHON_INSTALL_MIRROR');
  if (typeof v === 'string' && v.trim()) return true;
  const uvToml = readTextSafe(resolveUvConfigPath(env, { home, platform }), readFileFn);
  if (!uvToml) return false;
  for (const rawLine of uvToml.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (/^python-install-mirror\s*=\s*\S/.test(line)) return true;
  }
  return false;
}

/**
 * 判别 MCP 失败输出属于终局错误（绝不盲目重试国内镜像）还是可镜像重试的网络/源故障。
 */
export function classifyMcpFailure(text) {
  const clean = String(text || '').replace(ANSI_RE, '');
  if (!clean.trim()) return 'unknown';
  // 终局错误优先拦截
  if (
    /\b(?:401|403)\b|unauthorized|forbidden|invalid[_ -]?api[_ -]?key|missing required environment variables|api[_ -]?key[^\r\n]{0,40}(?:required|missing|invalid)/i.test(clean)
    || /\b404\b|\bE404\b|not in this registry|package [^\r\n]{0,80}not found|no matching distribution found|was not found in the package registry/i.test(clean)
    || /\bENOENT\b|command not found|not recognized as an internal or external command|missing required argument|invalid argument|unknown option/i.test(clean)
  ) {
    return 'terminal';
  }
  if (
    /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|EPROTO|ESOCKETTIMEDOUT)\b|timed?\s*out|timeout|握手超时|fetch failed|network(?:\s+error|\s+is\s+unreachable)?|socket hang up|\b(?:TLS|SSL)\b|handshake|certificate|connection (?:reset|refused|failed|timed?\s*out)|failed to fetch|failed to download|error sending request|\b(?:502|503|504)\b|bad gateway|service unavailable|gateway timeout|registry[^\r\n]{0,60}(?:unavailable|error|failed)/i.test(clean)
  ) {
    return 'network_or_registry';
  }
  return 'unknown';
}

async function isProxyAlive(rawUrl, { isAllProxy = false, probeHttp = probeHttpProxyProtocol, probeTcpFn = probeTcp } = {}) {
  const u = parseProxyUrlLoose(rawUrl);
  if (!u) return false;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port) || defaultPortForProtocol(u.protocol);
  if (!port || port > 65535) return false;
  if (!isLoopbackProxyHost(host)) return true;
  if (isAllProxy || isSocksProtocol(u)) {
    return probeTcpFn(host, port, 500).catch(() => false);
  }
  return probeHttp(host, port, { timeoutMs: 500, requireProxySignal: false }).catch(() => false);
}

/**
 * 统一构造 MCP 子进程网络与工具链环境：
 * - mergeExtraEnv=false（默认，供 claude CLI 子命令）：extraEnv 仅参与私服检测与凭据收集，不并入 CLI 环境；
 * - mergeExtraEnv=true（供直连派生 MCP 子进程）：先归一化合入 extraEnv，再执行死代理清理、代理注入、NO_PROXY 与镜像注入。
 */
export async function buildMcpNetworkEnv({
  baseEnv = process.env,
  extraEnv = null,
  mergeExtraEnv = false,
  command = '',
  args = [],
  mirrorProfile = 'none',
  forceRefreshProxy = false,
  platform = process.platform,
  home = homedir(),
  detectProxy = detectLocalProxy,
  probeHttp = probeHttpProxyProtocol,
  probeTcpFn = probeTcp,
  applyToolchain = applyBundledToolchainEnv,
  readFileFn = fs.readFileSync,
} = {}) {
  const env = stripShellRuntimeEnv(baseEnv);
  if (mergeExtraEnv && extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {
    for (const [k, v] of Object.entries(extraEnv)) {
      const key = String(k || '').trim();
      if (!key || v === undefined || v === null) continue;
      deleteEnvCI(env, key);
      env[key] = String(v);
    }
  }

  // 合并只读视图供私服检测与凭据收集
  const effectiveCheckEnv = { ...env };
  if (!mergeExtraEnv && extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {
    for (const [k, v] of Object.entries(extraEnv)) {
      const key = String(k || '').trim();
      if (!key || v === undefined || v === null) continue;
      deleteEnvCI(effectiveCheckEnv, key);
      effectiveCheckEnv[key] = String(v);
    }
  }

  // 确保健康随包 bin/ 在 PATH 首位、损坏旧随包 bin/ 降级至 PATH 末尾
  if (typeof applyToolchain === 'function') {
    applyToolchain(env, { platform, runtimeEnv: baseEnv });
  }

  const { runtime } = classifyMcpRuntime(command, args);
  const isNodePkgRuntime = runtime === 'npx' || runtime === 'npm';
  const isUvPkgRuntime = runtime === 'uvx' || runtime === 'uv';

  const seenProxyUrls = [];
  for (const src of [baseEnv, extraEnv, env]) {
    if (!src || typeof src !== 'object') continue;
    for (const k of ALL_PROXY_ENV_KEYS) {
      const val = getEnvCI(src, k);
      if (typeof val === 'string' && val.trim()) seenProxyUrls.push(val.trim());
    }
  }

  // 逐一探活继承的代理变量：回环不可达与非法 URL 立即清除；npx/npm 剥离 HTTP 代理键上的 socks*
  for (const key of ALL_PROXY_ENV_KEYS) {
    const val = getEnvCI(env, key);
    if (!val || typeof val !== 'string' || !val.trim()) {
      deleteEnvCI(env, key);
      continue;
    }
    const u = parseProxyUrlLoose(val);
    if (!u) {
      deleteEnvCI(env, key);
      continue;
    }
    if (isNodePkgRuntime && NPM_HTTP_PROXY_KEYS.includes(key) && isSocksProtocol(u)) {
      deleteEnvCI(env, key);
      continue;
    }
    const alive = await isProxyAlive(val, {
      isAllProxy: key === 'ALL_PROXY',
      probeHttp,
      probeTcpFn,
    });
    if (!alive) {
      deleteEnvCI(env, key);
      continue;
    }
    const pairedLower = key === 'HTTP_PROXY' || key === 'HTTPS_PROXY' || key === 'ALL_PROXY';
    const normalizedProxy = normalizeProxyUrlString(val, u);
    if (!normalizedProxy) {
      deleteEnvCI(env, key);
      continue;
    }
    setEnvNormalized(env, key, normalizedProxy, { platform, pairedLower });
  }

  // 若尚无可用 HTTP(S) 代理（npx/npm 即便有 ALL_PROXY=socks* 仍允许探测本机 HTTP 代理），自动探测系统/常见端口
  let aliveHttps = getEnvCI(env, 'HTTPS_PROXY') || null;
  let aliveHttp = getEnvCI(env, 'HTTP_PROXY') || null;
  let aliveAll = getEnvCI(env, 'ALL_PROXY') || null;
  const aliveNpmHttps = getEnvCI(env, 'npm_config_https_proxy') || null;
  const aliveNpmHttp = getEnvCI(env, 'npm_config_proxy') || null;
  const needDetectHttp = isNodePkgRuntime
    ? (!aliveHttps && !aliveHttp && !aliveNpmHttps && !aliveNpmHttp)
    : (!aliveHttps && !aliveHttp && !aliveAll);

  if (needDetectHttp && typeof detectProxy === 'function') {
    const detected = await detectProxy({ baseEnv: {}, forceRefresh: forceRefreshProxy }).catch(() => null);
    if (typeof detected === 'string' && detected.trim()) {
      seenProxyUrls.push(detected.trim());
      const du = parseProxyUrlLoose(detected);
      if (du && isHttpProxyProtocol(du)) {
        const ok = await isProxyAlive(detected, { isAllProxy: false, probeHttp, probeTcpFn });
        if (ok) {
          const normalizedDetected = normalizeProxyUrlString(detected, du);
          if (normalizedDetected) {
            setEnvNormalized(env, 'HTTP_PROXY', normalizedDetected, { platform, pairedLower: true });
            setEnvNormalized(env, 'HTTPS_PROXY', normalizedDetected, { platform, pairedLower: true });
            aliveHttp = normalizedDetected;
            aliveHttps = normalizedDetected;
          }
        }
      }
    }
  }

  const activeHttpProxy = isNodePkgRuntime
    ? (aliveHttps || aliveHttp || aliveNpmHttps || aliveNpmHttp || null)
    : (aliveHttps || aliveHttp || null);
  const activeProxy = isNodePkgRuntime ? activeHttpProxy : (activeHttpProxy || aliveAll || null);
  const hadLiveProxy = Boolean(activeProxy);
  const proxyUsed = activeProxy ? maskProxyUrl(activeProxy) : null;

  // 计算 canMirrorFallback 与阶段 2 封闭国内主镜像注入（严守私服保护，绝不写磁盘配置）
  let canMirrorFallback = false;
  let mirrorApplied = false;
  let mirrorSkippedReason = null;

  if (hadLiveProxy) {
    mirrorSkippedReason = 'live_proxy';
  } else if (isNodePkgRuntime) {
    if (hasCustomNpmRegistry(effectiveCheckEnv, { home, readFileFn })) {
      mirrorSkippedReason = 'custom_npm_registry';
    } else {
      canMirrorFallback = true;
      // npx/npm 无 HTTP 代理进入镜像回退路径时，清除残留 ALL_PROXY 避免与直连镜像源矛盾
      deleteEnvCI(env, 'ALL_PROXY');
      aliveAll = null;
      if (mirrorProfile === 'cn') {
        deleteEnvCI(env, 'npm_config_registry');
        env.npm_config_registry = CN_MIRROR_NPM_REGISTRY;
        mirrorApplied = true;
      }
    }
  } else if (isUvPkgRuntime) {
    if (hasCustomUvIndex(effectiveCheckEnv, { home, platform, readFileFn })) {
      // 命中企业私有 PyPI 源时，整体跳过 UV_DEFAULT_INDEX 与 UV_PYTHON_INSTALL_MIRROR
      mirrorSkippedReason = 'custom_uv_index';
    } else {
      canMirrorFallback = true;
      const hasCustomPy = hasCustomUvPythonMirror(effectiveCheckEnv, { home, platform, readFileFn });
      if (mirrorProfile === 'cn') {
        setEnvNormalized(env, 'UV_DEFAULT_INDEX', CN_MIRROR_UV_INDEX, { platform });
        if (!hasCustomPy) {
          setEnvNormalized(env, 'UV_PYTHON_INSTALL_MIRROR', CN_MIRROR_UV_PYTHON, { platform });
        }
        mirrorApplied = true;
      }
    }
  } else {
    mirrorSkippedReason = 'non_package_runtime';
  }

  // 只要子进程仍含任意代理变量，强制保护本地回环 NO_PROXY / no_proxy
  const hasAnyProxyVar = Boolean(
    activeHttpProxy
    || aliveAll
    || getEnvCI(env, 'npm_config_proxy')
    || getEnvCI(env, 'npm_config_https_proxy'),
  );
  if (hasAnyProxyVar) {
    const mergedNoProxy = mergeLoopbackNoProxy(getEnvCI(env, 'NO_PROXY'));
    setEnvNormalized(env, 'NO_PROXY', mergedNoProxy, { platform, pairedLower: true });
  }

  return {
    env,
    runtime,
    proxyUsed,
    hadLiveProxy,
    canMirrorFallback,
    proxySecrets: extractProxySecrets(seenProxyUrls),
    mirrorApplied,
    mirrorSkippedReason,
  };
}
