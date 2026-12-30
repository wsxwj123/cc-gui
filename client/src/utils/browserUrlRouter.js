// r338: 零 Node 依赖纯前端 URL 安全校验、尾随根点/全形态 IP/6to4 分类与双引擎智能分流器。
// 严格遵循契约 §1.2、§4.2、§5：前后端判定规则同构，后端返回任意 403 一律原地报错绝不回落另一引擎。
import { STATIC_PROTECTED_PORTS, utf8ByteLength } from '../../../server/utils/web-preview-guard.js';
import { getBrowserDynamicProtectedPorts } from './webPreviewStorage.js';

export const MAX_BROWSER_URL_BYTES = 2048;
export const OPEN_BROWSER_MODES = Object.freeze(['auto', 'local', 'managed', 'window']);
const OPEN_BROWSER_MODE_SET = new Set(OPEN_BROWSER_MODES);
const STRICT_LOCAL_DIRECT_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
export const BIDI_ZERO_WIDTH_RE = /[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069\ufeff]/;
export const CTRL_OR_BIDI_RE = /[\x00-\x1f\x7f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069\ufeff]/;

export const METADATA_RESERVED_DOMAINS = Object.freeze([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

export function isMetadataReservedDomainClient(rawHostname) {
  if (typeof rawHostname !== 'string' || !rawHostname) return false;
  const host = rawHostname.trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  for (const domain of METADATA_RESERVED_DOMAINS) {
    if (host === domain || host.endsWith(`.${domain}`)) return true;
  }
  return false;
}

export const SEARCH_ENGINE_TEMPLATES = Object.freeze({
  bing: 'https://www.bing.com/search?q=',
  google: 'https://www.google.com/search?q=',
  duckduckgo: 'https://duckduckgo.com/?q=',
  baidu: 'https://www.baidu.com/s?wd=',
});

export function buildSearchUrl(query, engine = 'bing') {
  const tpl = Object.prototype.hasOwnProperty.call(SEARCH_ENGINE_TEMPLATES, engine)
    ? SEARCH_ENGINE_TEMPLATES[engine]
    : SEARCH_ENGINE_TEMPLATES.bing;
  return `${tpl}${encodeURIComponent(String(query || ''))}`;
}

// 静态文件名后缀排除表（仅无路径且无端口时生效；不含 .io/.ai/.dev/.app/.sh/.co 等合法常见网站 TLD）
const STATIC_FILENAME_EXTS = new Set([
  'md', 'txt', 'json', 'jsx', 'tsx', 'mjs', 'cjs', 'yml', 'yaml', 'toml',
  'env', 'lock', 'log', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg',
  'zip', 'tar', 'gz', 'py', 'rs', 'go', 'java', 'cpp', 'hpp', 'css', 'scss',
  'html', 'htm', 'xml', 'csv', 'sql', 'ini', 'cfg',
]);

const FORBIDDEN_PSEUDO_SCHEME_RE = /^(?:javascript|vbscript|data|blob|file|about|chrome|edge|view-source|mailto|tel|ftp|ftps|ws|wss|chrome-extension):/i;

export function isValidOpenBrowserMode(mode) {
  return typeof mode === 'string' && OPEN_BROWSER_MODE_SET.has(mode);
}

/** 判定当前前端页面是否运行在电脑本机回环源（排除公网隧道或局域网 IP 远程访问）。 */
export function isLocalBrowserClient() {
  if (typeof window === 'undefined') return true;
  if (window.__cguiRemoteAuth?.viaTunnel) return false;
  const host = String(window.location?.hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

export function parseIpv4FlexibleClient(rawHost) {
  if (typeof rawHost !== 'string' || !rawHost) return null;
  let host = rawHost.trim().toLowerCase();
  if (!host || host.startsWith('.') || host.includes('..')) return null;
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host || !/^[0-9a-fx.]+$/.test(host)) return null;
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!part) return null;
    let val;
    if (/^0x[0-9a-f]+$/.test(part)) val = Number.parseInt(part.slice(2), 16);
    else if (/^0[0-7]+$/.test(part)) val = Number.parseInt(part, 8);
    else if (/^[0-9]+$/.test(part)) {
      if (part.length > 1 && part.startsWith('0')) return null;
      val = Number.parseInt(part, 10);
    } else return null;
    if (!Number.isFinite(val) || val < 0) return null;
    nums.push(val);
  }
  let combined = 0;
  for (let i = 0; i < nums.length - 1; i += 1) {
    if (nums[i] > 255) return null;
    combined = (combined * 256) + nums[i];
  }
  const remBytes = 4 - (nums.length - 1);
  const maxLast = 256 ** remBytes - 1;
  const last = nums[nums.length - 1];
  if (last > maxLast) return null;
  const u32 = (combined * (256 ** remBytes)) + last;
  if (u32 < 0 || u32 > 0xffffffff) return null;
  return [(u32 >>> 24) & 0xff, (u32 >>> 16) & 0xff, (u32 >>> 8) & 0xff, u32 & 0xff];
}

export function parseIpv6GroupsClient(rawHost) {
  if (typeof rawHost !== 'string' || !rawHost) return null;
  let s = rawHost.trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zoneIdx = s.indexOf('%');
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  if (!s.includes(':')) return null;

  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4FlexibleClient(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = s.split('::');
  if (dblParts.length > 2) return null;
  const left = dblParts[0] ? dblParts[0].split(':') : [];
  const right = dblParts.length === 2 && dblParts[1] ? dblParts[1].split(':') : [];
  const parseHexGroup = (g) => (/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : null);
  const leftNums = left.map(parseHexGroup);
  const rightNums = right.map(parseHexGroup);
  if (leftNums.some((n) => n === null) || rightNums.some((n) => n === null)) return null;

  if (dblParts.length === 1) {
    return leftNums.length === 8 ? leftNums : null;
  }
  const missing = 8 - (leftNums.length + rightNums.length);
  if (missing < 1) return null;
  return [...leftNums, ...Array(missing).fill(0), ...rightNums];
}

function classifyIpv4BytesClient(bytes) {
  const [a, b, c, d] = bytes;
  if (a === 127) return 'loopback';
  if (a === 0) return 'unspecified';
  if (a === 169 && b === 254) return 'metadata';
  if (a === 100 && b === 100 && c === 100 && d === 200) return 'metadata';
  if (a === 198 && (b === 18 || b === 19)) return 'benchmark';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
  if (a >= 224) return 'reserved';
  return 'public';
}

export function classifyIpAddressClient(rawIp) {
  if (typeof rawIp !== 'string' || !rawIp) return null;
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '');
  const v4 = parseIpv4FlexibleClient(cleaned);
  if (v4) return classifyIpv4BytesClient(v4);

  const g = parseIpv6GroupsClient(cleaned);
  if (!g) return null;

  // 严格判定顺序：先全零 :: 与 ::1 → 再链路本地/云元数据 → 再按 IPv6 嵌 IPv4 前缀精确提取复判（6to4 取 bit 16..47）
  if (g.every((x) => x === 0)) return 'unspecified';
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return 'loopback';
  if ((g[0] & 0xffc0) === 0xfe80) return 'metadata';
  if (
    g[0] === 0xfd00 && g[1] === 0x0ec2
    && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254
  ) {
    return 'metadata';
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return classifyIpv4BytesClient([g[6] >>> 8, g[6] & 0xff, g[7] >>> 8, g[7] & 0xff]);
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return classifyIpv4BytesClient([g[6] >>> 8, g[6] & 0xff, g[7] >>> 8, g[7] & 0xff]);
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return classifyIpv4BytesClient([g[6] >>> 8, g[6] & 0xff, g[7] >>> 8, g[7] & 0xff]);
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return classifyIpv4BytesClient([g[6] >>> 8, g[6] & 0xff, g[7] >>> 8, g[7] & 0xff]);
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return 'metadata';
  if (g[0] === 0x2001 && g[1] === 0x0000) {
    const inv6 = (~g[6]) & 0xffff;
    const inv7 = (~g[7]) & 0xffff;
    const embedded = classifyIpv4BytesClient([inv6 >>> 8, inv6 & 0xff, inv7 >>> 8, inv7 & 0xff]);
    return embedded === 'loopback' || embedded === 'unspecified' ? embedded : 'metadata';
  }
  if (g[0] === 0x2002) {
    return classifyIpv4BytesClient([g[1] >>> 8, g[1] & 0xff, g[2] >>> 8, g[2] & 0xff]);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return 'private';
  if ((g[0] & 0xff00) === 0xff00) return 'reserved';
  return 'public';
}

/** 地址栏裸域/裸本地地址智能补全协议（仅剥首尾 0x20，含控制符或 BiDi/零宽原样交给校验器拦截）。 */
export function normalizeUnifiedBrowserInput(rawInput) {
  const s = String(rawInput ?? '').replace(/^ +| +$/g, '');
  if (!s) return '';
  if (CTRL_CHAR_RE.test(s) || BIDI_ZERO_WIDTH_RE.test(s)) return s;
  if (s === 'about:blank') return 'about:blank';
  // 1) 已有显式 scheme:// 前缀（含 http://、https://、file://、chrome://、ftp:// 等）原样交由安全校验器判定
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    return s;
  }
  // 2) 显式危险或非白名单伪协议（javascript:、data:、file:、chrome: 等）原样交由安全校验器拦截
  if (/^(?:javascript|data|vbscript|blob|about|mailto|tel|chrome|edge|view-source|file|ws|wss|ftp):/i.test(s)) {
    return s;
  }
  // 3) 裸写本地回环（含 localhost. / *.localhost / 127.0.0.1 / [::1]）或含点域名+端口（如 app.localhost:3000、example.com:8080）补全 http://
  if (/^(?:(?:[a-zA-Z0-9-]+\.)*localhost\.?|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#]|$)/i.test(s)) {
    return `http://${s}`;
  }
  if (/^(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+\.?|\[[0-9a-fA-F:]+\]):\d{1,5}(?:[/?#]|$)/.test(s)) {
    return `http://${s}`;
  }
  // 4) 其他未知 scheme: 形态原样交由安全校验器拦截，避免误把未知协议改写为 https://
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    return s;
  }
  return `https://${s}`;
}

export function buildClientProtectedPortSet(extraPorts = []) {
  const set = new Set(STATIC_PROTECTED_PORTS);
  try {
    if (typeof window !== 'undefined' && window.location?.port) {
      const wp = Number(window.location.port);
      if (Number.isInteger(wp) && wp >= 1 && wp <= 65535) set.add(wp);
    }
  } catch {}
  for (const p of [...getBrowserDynamicProtectedPorts(), ...(Array.isArray(extraPorts) ? extraPorts : [])]) {
    const n = Number(p);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) set.add(n);
  }
  return set;
}

/**
 * 统一 URL 安全校验与双引擎路由分类：
 * - 返回 `{ ok: true, engine: 'local-direct' | 'managed-canvas' | 'managed-window', normalizedUrl, isLocalDirect, port, hostname }`
 * - 或 `{ ok: false, code, error }`
 */
export function classifyBrowserUrl(rawUrl, {
  mode = 'auto',
  allowAboutBlank = true,
  dynamicProtectedPorts = [],
} = {}) {
  if (!isValidOpenBrowserMode(mode)) {
    return { ok: false, code: 'MB_INVALID_INPUT', error: `不支持的浏览器打开模式: ${String(mode)}` };
  }
  if (typeof rawUrl !== 'string') {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: '目标 URL 必须为字符串' };
  }
  // 仅剥首尾普通空格 0x20，防止 .trim() 吞掉 \t/\n/\r/\uFEFF 逃逸控制字符校验
  const s = rawUrl.replace(/^ +| +$/g, '');
  if (!s || utf8ByteLength(s) > MAX_BROWSER_URL_BYTES || CTRL_CHAR_RE.test(s) || BIDI_ZERO_WIDTH_RE.test(s)) {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: '目标地址为空、超过 2048 字节上限或包含控制字符' };
  }

  if (s === 'about:blank') {
    if (!allowAboutBlank) {
      return { ok: false, code: 'MB_URL_FORBIDDEN', error: '不允许打开 about:blank' };
    }
    if (mode === 'local') {
      return { ok: false, code: 'PREVIEW_URL_FORBIDDEN', error: '本地直连模式仅允许打开本机 http:// 开发服务' };
    }
    return {
      ok: true,
      engine: mode === 'window' ? 'managed-window' : 'managed-canvas',
      normalizedUrl: 'about:blank',
      isLocalDirect: false,
      port: null,
      hostname: '',
    };
  }

  if (s.includes('\\')) {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: '目标地址不得包含反斜杠' };
  }

  const schemeMatch = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)/);
  if (!schemeMatch) {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: '已拦截：不允许使用该协议，仅支持 http:// 或 https:// 网址' };
  }
  const rawScheme = schemeMatch[1].toLowerCase();
  if (rawScheme !== 'http' && rawScheme !== 'https') {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: `禁止打开非白名单协议: ${rawScheme}:` };
  }
  const rawAuthority = schemeMatch[2];
  if (!rawAuthority || rawAuthority.includes('@')) {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: '目标地址不得包含认证凭据 (@)' };
  }

  const isBracketedIpv6 = rawAuthority.startsWith('[');
  const rawHostPort = isBracketedIpv6
    ? rawAuthority.slice(rawAuthority.indexOf(']') + 1)
    : rawAuthority;
  const colonIdx = rawHostPort.lastIndexOf(':');
  if (colonIdx >= 0) {
    const portStr = rawHostPort.slice(colonIdx + 1);
    if (portStr === '' || !/^\d+$/.test(portStr) || Number(portStr) === 0 || Number(portStr) > 65535) {
      return { ok: false, code: 'MB_URL_FORBIDDEN', error: '目标端口号不合法（禁止端口 0）' };
    }
  }

  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: '目标地址语法无效' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: '已拦截：不允许使用非 http:// 或 https:// 协议' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: '目标地址不得包含用户名或密码' };
  }

  const defaultPort = parsed.protocol === 'https:' ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: '目标端口超出有效范围' };
  }

  let rawHostToken = rawAuthority;
  if (isBracketedIpv6) {
    const endIdx = rawAuthority.indexOf(']');
    if (endIdx < 0) return { ok: false, code: 'MB_URL_FORBIDDEN', error: 'IPv6 主机缺少闭合括号' };
    rawHostToken = rawAuthority.slice(0, endIdx + 1).toLowerCase();
  } else if (colonIdx >= 0) {
    rawHostToken = rawAuthority.slice(0, colonIdx).toLowerCase();
  } else {
    rawHostToken = rawAuthority.toLowerCase();
  }

  let cleanRawHost = isBracketedIpv6 ? rawHostToken.slice(1, -1) : rawHostToken;
  let cleanNormHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!isBracketedIpv6) {
    if (!cleanRawHost || cleanRawHost.startsWith('.') || cleanRawHost.includes('..')) {
      return { ok: false, code: 'MB_URL_FORBIDDEN', error: '主机名格式无效（禁止连续点或空标签）' };
    }
    if (cleanRawHost.endsWith('.')) cleanRawHost = cleanRawHost.slice(0, -1);
    if (!cleanRawHost || cleanRawHost.endsWith('.')) {
      return { ok: false, code: 'MB_URL_FORBIDDEN', error: '主机名不能为空' };
    }
    if (!cleanNormHost || cleanNormHost.startsWith('.') || cleanNormHost.includes('..')) {
      return { ok: false, code: 'MB_URL_FORBIDDEN', error: '主机名格式无效（禁止连续点或空标签）' };
    }
    if (cleanNormHost.endsWith('.')) cleanNormHost = cleanNormHost.slice(0, -1);
    if (!cleanNormHost || cleanNormHost.endsWith('.')) {
      return { ok: false, code: 'MB_URL_FORBIDDEN', error: '主机名不能为空' };
    }
  } else if (!cleanNormHost) {
    return { ok: false, code: 'MB_URL_FORBIDDEN', error: '主机名不能为空' };
  }

  const protectedPorts = buildClientProtectedPortSet(dynamicProtectedPorts);

  if (isMetadataReservedDomainClient(cleanRawHost) || isMetadataReservedDomainClient(cleanNormHost)) {
    return { ok: false, code: 'MB_TARGET_FORBIDDEN', error: '禁止访问云元数据保留域名' };
  }

  const isLocalhostDomain = cleanNormHost === 'localhost' || cleanNormHost.endsWith('.localhost');
  const ipKind = isLocalhostDomain
    ? 'loopback'
    : (classifyIpAddressClient(cleanRawHost) || classifyIpAddressClient(cleanNormHost));

  if (ipKind === 'unspecified' || ipKind === 'metadata') {
    return { ok: false, code: 'MB_TARGET_FORBIDDEN', error: '禁止访问未指定网段或云元数据地址' };
  }
  if (ipKind === 'loopback') {
    if (protectedPorts.has(port)) {
      return { ok: false, code: 'MB_TARGET_FORBIDDEN', error: `端口 ${port} 为受保护的应用或内置代理端口，禁止访问` };
    }
    if (port < 1024 && port !== defaultPort) {
      return { ok: false, code: 'MB_TARGET_FORBIDDEN', error: `回环地址端口 ${port} 属于受限特权端口，禁止访问` };
    }
  }

  // 严格字面量本地直连回环明文地址判定（http://localhost / 127.0.0.1 / [::1]，端口 80 或 1024..65535 且非受保护端口）
  const isStrictLocalDirect = parsed.protocol === 'http:'
    && STRICT_LOCAL_DIRECT_HOSTS.has(rawHostToken)
    && !protectedPorts.has(port)
    && (port === 80 || (port >= 1024 && port <= 65535));

  if (mode === 'local') {
    if (!isStrictLocalDirect) {
      return {
        ok: false,
        code: 'PREVIEW_URL_FORBIDDEN',
        error: '本地直连模式仅支持本机 http://localhost、127.0.0.1 或 [::1] 开发服务地址',
      };
    }
    return {
      ok: true,
      engine: 'local-direct',
      normalizedUrl: parsed.href,
      isLocalDirect: true,
      port,
      hostname: cleanNormHost,
    };
  }

  if (mode === 'auto' && isStrictLocalDirect) {
    return {
      ok: true,
      engine: 'local-direct',
      normalizedUrl: parsed.href,
      isLocalDirect: true,
      port,
      hostname: cleanNormHost,
    };
  }

  return {
    ok: true,
    engine: mode === 'window' ? 'managed-window' : 'managed-canvas',
    normalizedUrl: parsed.href,
    isLocalDirect: isStrictLocalDirect,
    port,
    hostname: cleanNormHost,
  };
}

/**
 * r362: Omnibox 9 级确定性输入解析器（前后端安全收口同构）：
 * - 返回 `{ kind: 'empty' }`
 * - 或 `{ kind: 'blocked', code, error }`（恶意/受禁向量绝不降级给搜索引擎）
 * - 或 `{ kind: 'url', url, engine, isLocalDirect, port, hostname }`
 * - 或 `{ kind: 'search', query, url }`
 */
export function resolveOmniboxInput(rawInput, {
  searchEngine = 'bing',
  mode = 'auto',
  dynamicProtectedPorts = [],
} = {}) {
  if (typeof rawInput !== 'string') return { kind: 'empty' };

  // 1) 仅剥首尾普通空格 0x20，为空忽略
  const s = rawInput.replace(/^ +| +$/g, '');
  if (!s) return { kind: 'empty' };

  // 2) 剥 0x20 后的原串含任意 ASCII 控制符或 BiDi/零宽字符 → 立即拦截
  if (CTRL_CHAR_RE.test(s) || BIDI_ZERO_WIDTH_RE.test(s)) {
    return { kind: 'blocked', code: 'MB_URL_FORBIDDEN', error: '地址包含非法控制字符或隐藏方向字符，已拦截' };
  }

  // 3) Windows 盘符（C:\ 或 C:/）或 UNC 路径（\\server\share）→ 立即拦截
  if (/^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s)) {
    return { kind: 'blocked', code: 'MB_URL_FORBIDDEN', error: '禁止直接访问本机文件路径或网络共享路径' };
  }

  const finalizeCandidate = (candidateUrl) => {
    const verdict = classifyBrowserUrl(candidateUrl, {
      mode,
      allowAboutBlank: false,
      dynamicProtectedPorts,
    });
    if (!verdict.ok) {
      return { kind: 'blocked', code: verdict.code, error: verdict.error };
    }
    return {
      kind: 'url',
      url: verdict.normalizedUrl,
      engine: verdict.engine,
      isLocalDirect: verdict.isLocalDirect,
      port: verdict.port,
      hostname: verdict.hostname,
    };
  };

  // 4) 显式协议与伪协议
  if (/^https?:\/\//i.test(s)) {
    return finalizeCandidate(s);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) || FORBIDDEN_PSEUDO_SCHEME_RE.test(s)) {
    return { kind: 'blocked', code: 'MB_URL_FORBIDDEN', error: '仅允许访问 http:// 或 https:// 网址，已拦截非白名单协议' };
  }

  // 5) 纯端口简写（:5173、:0、:99999、:6677）
  const purePortMatch = s.match(/^:(\d+)$/);
  if (purePortMatch) {
    const portNum = Number(purePortMatch[1]);
    if (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) {
      return { kind: 'blocked', code: 'MB_URL_FORBIDDEN', error: '端口号必须在 1..65535 之间（禁止端口 0）' };
    }
    return finalizeCandidate(`http://localhost:${portNum}`);
  }

  // 6) 含任意空白字符的自然语言 → 搜索引擎
  if (/\s/.test(s)) {
    return { kind: 'search', query: s, url: buildSearchUrl(s, searchEngine) };
  }

  // 7) 无空白的回环 / IP / 带端口内网主机（先按首个 [/?#] 拆分 authorityPart 与 suffixPart）
  const splitIdx = s.search(/[/?#]/);
  const authorityPart = splitIdx >= 0 ? s.slice(0, splitIdx) : s;
  const suffixPart = splitIdx >= 0 ? s.slice(splitIdx) : '';
  const hasSuffix = Boolean(suffixPart);

  // 7(ii) 方括号 IPv6（[::1]、[::1]:5173/a、[::ffff:a9fe:a9fe]）
  if (authorityPart.startsWith('[')) {
    const bracketPortMatch = authorityPart.match(/^\[[^\]]*\]:(\d+)$/);
    if (bracketPortMatch) {
      const p = Number(bracketPortMatch[1]);
      if (!Number.isInteger(p) || p <= 0 || p > 65535) {
        return { kind: 'blocked', code: 'MB_URL_FORBIDDEN', error: '目标端口号不合法（禁止端口 0 或越界端口）' };
      }
    }
    return finalizeCandidate(`http://${s}`);
  }

  const hostPortMatch = authorityPart.match(/^([^:]+):(\d+)$/);
  const hostPart = hostPortMatch ? hostPortMatch[1] : authorityPart;
  const portStr = hostPortMatch ? hostPortMatch[2] : '';
  const hasPort = Boolean(portStr);
  const lowerHost = hostPart.toLowerCase();

  const assertPortInRange = () => {
    if (!hasPort) return null;
    const p = Number(portStr);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) {
      return { kind: 'blocked', code: 'MB_URL_FORBIDDEN', error: '目标端口号不合法（禁止端口 0 或越界端口）' };
    }
    return null;
  };

  // 7(i) 裸回环（localhost / localhost. / *.localhost / 127.0.0.1）
  if (
    lowerHost === 'localhost'
    || lowerHost === 'localhost.'
    || /^(?:[a-z0-9-]+\.)+localhost\.?$/.test(lowerHost)
    || lowerHost === '127.0.0.1'
  ) {
    const portErr = assertPortInRange();
    if (portErr) return portErr;
    return finalizeCandidate(`http://${s}`);
  }

  // 7(iii) 收紧后的 IPv4 判定（防止 0.5 / 0.2.511 / 1.5 / 3.14.15 / 2026 被误判为 IP，同时封堵 169.254.169.254?a=1 / 0.5:8080 / 0.0 / 127.1）
  const v4Bytes = parseIpv4FlexibleClient(hostPart);
  if (v4Bytes !== null) {
    const segs = hostPart.replace(/\.$/, '').split('.');
    const isFourPart = segs.length === 4;
    const hasHexOrOctal = segs.some((seg) => /^0x/i.test(seg) || /^0[0-7]+$/.test(seg));
    const isTwoOrThreePart = segs.length === 2 || segs.length === 3;
    const v4Kind = classifyIpv4BytesClient(v4Bytes);
    const isBlockedShortDecimal = isTwoOrThreePart && (
      v4Kind === 'loopback'
      || v4Kind === 'metadata'
      || (v4Kind === 'unspecified' && v4Bytes[0] === 0 && v4Bytes[1] === 0 && v4Bytes[2] === 0 && v4Bytes[3] === 0)
    );
    if (isFourPart || hasHexOrOctal || hasPort || hasSuffix || isBlockedShortDecimal) {
      const portErr = assertPortInRange();
      if (portErr) return portErr;
      return finalizeCandidate(`http://${s}`);
    }
  }

  // 7(iv) 带显式数字端口的主机（如 dev-box:8080、example.com:8080/api）
  if (hasPort && /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.?$/.test(hostPart)) {
    const portErr = assertPortInRange();
    if (portErr) return portErr;
    return finalizeCandidate(`http://${s}`);
  }

  // 8) 无空白、含点号的合法域名（排除含冒号的搜索语法如 site:github.com）
  if (!authorityPart.includes(':') && hostPart.includes('.') && /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+\.?$/.test(hostPart)) {
    const strippedHost = lowerHost.replace(/\.+$/, '');
    if (isMetadataReservedDomainClient(strippedHost)) {
      return { kind: 'blocked', code: 'MB_TARGET_FORBIDDEN', error: '禁止访问云元数据保留域名' };
    }
    if (/(?:\.local|\.localhost|\.internal|\.lan)$/.test(strippedHost)) {
      return finalizeCandidate(`http://${s}`);
    }
    const labels = strippedHost.split('.');
    const tld = labels[labels.length - 1];
    if (!hasSuffix && !hasPort && STATIC_FILENAME_EXTS.has(tld)) {
      return { kind: 'search', query: s, url: buildSearchUrl(s, searchEngine) };
    }
    if (/^(?:[a-z]{2,24}|xn--[a-z0-9-]{2,59})$/.test(tld)) {
      return finalizeCandidate(`https://${s}`);
    }
  }

  // 9) 其余全部兜底走搜索引擎
  return { kind: 'search', query: s, url: buildSearchUrl(s, searchEngine) };
}
