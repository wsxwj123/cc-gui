// r318: 插件 Git URL 规范化、白名单校验、比特级 SSRF/双栈 DNS 守卫与跨平台路径包含校验。
// 纯 Node 内置模块实现（无第三方依赖、无外部路由依赖），可供路由与单测直接导入。
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';

export const MAX_PLUGIN_GIT_URL_LEN = 512;
export const STRICT_PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const CONTROL_OR_FORMAT_RE = /[\x00-\x1f\x7f\p{Cf}]/u;
// 注意：刻意不含 `[` 与 `]`，允许 `https://[IPv6]` 字面量进入主机校验后精确命中 BLOCKED_HOST；
// 路径段、#ref 与 git@ 主机仍由各自严格白名单禁止 `[` 与 `]`。
const SHELL_OR_CMD_META_RE = /[\s"'`$&|;<>^*?!\\{}()%]/;
const FORBIDDEN_SCHEME_RE = /^(?:file|http|ssh|git|ftp|ftps|data|javascript|ext|fd):/i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const LOCAL_PATH_PREFIX_RE = /^(?:\/|\.\.?\/|~\/|\\)/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const PATH_SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;
const PORT_RE = /^[1-9]\d{0,4}$/;
const ASCII_FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const ASCII_SINGLE_LABEL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NON_ASCII_HOST_RE = /[^\x20-\x7e]/;

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.goog',
  'instance-data',
]);
const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
];

// IPv4 受限 CIDR（不含 198.18.0.0/15，后者由 allowClashFakeIp 控制）
const BLOCKED_IPV4_CIDRS = [
  [0x00000000, 8],  // 0.0.0.0/8
  [0x0a000000, 8],  // 10.0.0.0/8
  [0x64400000, 10], // 100.64.0.0/10 (CGNAT + 100.100.100.200)
  [0x7f000000, 8],  // 127.0.0.0/8
  [0xa9fe0000, 16], // 169.254.0.0/16 (Link-Local + Cloud Metadata)
  [0xac100000, 12], // 172.16.0.0/12
  [0xc0000000, 24], // 192.0.0.0/24
  [0xc0000200, 24], // 192.0.2.0/24
  [0xc0586300, 24], // 192.88.99.0/24 (6to4 Relay Anycast)
  [0xc0a80000, 16], // 192.168.0.0/16
  [0xc6336400, 24], // 198.51.100.0/24
  [0xcb007100, 24], // 203.0.113.0/24
  [0xe0000000, 4],  // 224.0.0.0/4 (Multicast)
  [0xf0000000, 4],  // 240.0.0.0/4 (Reserved + Broadcast)
];

const IPV4_198_18_BASE = 0xc6120000; // 198.18.0.0/15
const IPV4_198_18_PREFIX = 15;

export class PluginGitUrlError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'PluginGitUrlError';
    this.code = code;
    this.status = status;
  }
}

export function isStrictPluginIdentifier(value) {
  return typeof value === 'string' && STRICT_PLUGIN_ID_RE.test(value);
}

/** 剥离 Windows 长路径前缀 `\\?\` / `\\?\UNC\`。 */
export function stripWin32LongPrefix(p) {
  if (typeof p !== 'string') return '';
  if (/^\\\\\?\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`;
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

/**
 * 跨平台严格子树包含校验：要求 targetPath 严格位于 baseDir 内部（非自身、非上级、非跨盘）。
 * 调用方应先对两边做 realpath 消除符号链接与 junction。
 */
export function isStrictlyInsideDir(baseDir, targetPath, { platform = process.platform } = {}) {
  if (typeof baseDir !== 'string' || typeof targetPath !== 'string' || !baseDir || !targetPath) {
    return false;
  }
  const isWin = platform === 'win32';
  const pathApi = isWin ? path.win32 : path.posix;
  const normBase = isWin
    ? pathApi.resolve(stripWin32LongPrefix(baseDir)).toLowerCase()
    : pathApi.resolve(baseDir);
  const normTarget = isWin
    ? pathApi.resolve(stripWin32LongPrefix(targetPath)).toLowerCase()
    : pathApi.resolve(targetPath);
  const rel = pathApi.relative(normBase, normTarget);
  return Boolean(
    rel
    && rel !== '.'
    && rel !== '..'
    && !rel.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(rel),
  );
}

/** 严格解析标准点分十进制 IPv4（不含前导零）为 uint32，非法返回 null。 */
export function parseIpv4ToUint32(ip) {
  if (typeof ip !== 'string' || !ip) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

function isIpv4Uint32InCidr(u32, base, prefixLen) {
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return ((u32 & mask) >>> 0) === ((base & mask) >>> 0);
}

export function isIpv4In198_18(ip) {
  if (typeof ip !== 'string' || !ip) return false;
  const clean = ip.split('%')[0];
  const u32 = parseIpv4ToUint32(clean);
  return u32 !== null && isIpv4Uint32InCidr(u32, IPV4_198_18_BASE, IPV4_198_18_PREFIX);
}

function isBlockedIpv4Uint32(u32, { allowClashFakeIp = false } = {}) {
  for (const [base, prefix] of BLOCKED_IPV4_CIDRS) {
    if (isIpv4Uint32InCidr(u32, base, prefix)) return true;
  }
  if (!allowClashFakeIp && isIpv4Uint32InCidr(u32, IPV4_198_18_BASE, IPV4_198_18_PREFIX)) {
    return true;
  }
  return false;
}

/** 解析任意合法 IPv6 字符串（不含 %zone）为 128-bit BigInt，非法返回 null。 */
export function parseIpv6ToBigInt(ip) {
  if (typeof ip !== 'string' || !ip || ip.includes('%')) return null;
  if (net.isIP(ip) !== 6) return null;
  const lower = ip.toLowerCase();
  const dblIdx = lower.indexOf('::');
  if (dblIdx !== -1 && lower.indexOf('::', dblIdx + 2) !== -1) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(':');
    const groups = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4ToUint32(tok);
        if (v4 === null) return null;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  let groups;
  if (dblIdx !== -1) {
    const left = parseSide(lower.slice(0, dblIdx));
    const right = parseSide(lower.slice(dblIdx + 2));
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    groups = parseSide(lower);
    if (!groups || groups.length !== 8) return null;
  }

  let acc = 0n;
  for (const g of groups) {
    acc = (acc << 16n) | BigInt(g);
  }
  return acc;
}

function isBlockedIpv6BigInt(v) {
  // ::/128, ::1/128, ::/96 (含 IPv4-compatible ::127.0.0.1)
  if ((v >> 32n) === 0n) return true;
  // 64:ff9b:1::/48 (RFC 8215 局部 NAT64 整段直拒)
  if ((v >> 80n) === 0x0064ff9b0001n) return true;
  // 2001::/23 (IETF 协议保留，含 Teredo 2001::/32 与 Benchmarking 2001:2::/48)
  if ((v >> 105n) === (0x2001n << 7n)) return true;
  // 2001:db8::/32 (文档段)
  if ((v >> 96n) === 0x20010db8n) return true;
  // fc00::/7 (ULA)
  if ((v >> 121n) === 0x7en) return true;
  // fe80::/10 (链路本地全段 fe80::–febf::)
  if ((v >> 118n) === 0x3fan) return true;
  // fec0::/10 (废弃站点本地)
  if ((v >> 118n) === 0x3fbn) return true;
  // ff00::/8 (组播)
  if ((v >> 120n) === 0xffn) return true;
  // 100::/64 (RFC 6666 丢弃前缀)
  if ((v >> 64n) === 0x0100000000000000n) return true;

  // 内嵌 IPv4 提取：均硬编码 allowClashFakeIp: false
  // ::ffff:0:0/96 (IPv4-mapped)
  if ((v >> 32n) === 0xffffn) {
    return isBlockedIpv4Uint32(Number(v & 0xffffffffn), { allowClashFakeIp: false });
  }
  // ::ffff:0:0:0/96 (IPv4-translated, RFC 2765)
  if ((v >> 32n) === 0xffff0000n) {
    return isBlockedIpv4Uint32(Number(v & 0xffffffffn), { allowClashFakeIp: false });
  }
  // 64:ff9b::/96 (Well-known NAT64, RFC 6052)
  if ((v >> 32n) === 0x0064ff9b0000000000000000n) {
    return isBlockedIpv4Uint32(Number(v & 0xffffffffn), { allowClashFakeIp: false });
  }
  // 2002::/16 (6to4)
  if ((v >> 112n) === 0x2002n) {
    return isBlockedIpv4Uint32(Number((v >> 80n) & 0xffffffffn), { allowClashFakeIp: false });
  }
  return false;
}

/**
 * 比特级 IP 阻断判定（剥离 %zone，任意无法解析的输入 fail-closed 返回 true）。
 */
export function isBlockedIp(ip, { allowClashFakeIp = false } = {}) {
  if (typeof ip !== 'string' || !ip) return true;
  const clean = ip.split('%')[0];
  const ver = net.isIP(clean);
  if (ver === 4) {
    const u32 = parseIpv4ToUint32(clean);
    return u32 === null ? true : isBlockedIpv4Uint32(u32, { allowClashFakeIp });
  }
  if (ver === 6) {
    const v6 = parseIpv6ToBigInt(clean);
    return v6 === null ? true : isBlockedIpv6BigInt(v6);
  }
  return true;
}

function isBlockedHostname(bareLower) {
  if (!bareLower) return true;
  if (BLOCKED_EXACT_HOSTS.has(bareLower)) return true;
  return BLOCKED_HOST_SUFFIXES.some((sfx) => bareLower.endsWith(sfx));
}

function stripLeadingZerosIpv4(rawHost) {
  const parts = rawHost.split('.');
  if (parts.length !== 4) return null;
  if (!parts.every((p) => /^\d{1,4}$/.test(p))) return null;
  const nums = parts.map((p) => Number(p.replace(/^0+(?=\d)/, '')));
  if (!nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return null;
  return nums.join('.');
}

function validateHostToken(rawHost, { allowIpv6Brackets }) {
  // 1. 非 ASCII 主机前置拦截（在 new URL Punycode 转换之前）
  if (!rawHost || NON_ASCII_HOST_RE.test(rawHost)) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库主机名包含非法或非 ASCII 字符');
  }
  if (rawHost.startsWith('-')) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库主机名不能以 - 开头');
  }

  // 2. [IPv6] 分支
  if (rawHost.includes('[') || rawHost.includes(']')) {
    if (!allowIpv6Brackets || !rawHost.startsWith('[') || !rawHost.endsWith(']')) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库地址包含非法的方括号或主机格式');
    }
    let normalizedBracketHost;
    try {
      normalizedBracketHost = new URL(`https://${rawHost}`).hostname;
    } catch {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, 'IPv6 主机格式不合法');
    }
    if (!normalizedBracketHost.startsWith('[') || !normalizedBracketHost.endsWith(']')) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, 'IPv6 主机格式不合法');
    }
    const inner = normalizedBracketHost.slice(1, -1);
    if (net.isIP(inner) !== 6) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, 'IPv6 主机格式不合法');
    }
    if (isBlockedIp(inner, { allowClashFakeIp: false })) {
      throw new PluginGitUrlError('BLOCKED_HOST', 400, '不允许连接本机、内网、链路本地或保留 IPv6 地址');
    }
    return { host: inner, isIp: true, isIpv6: true };
  }

  // 3. WHATWG IPv4 归一化与双义数值变体拦截
  let whatwgHost = null;
  try {
    whatwgHost = new URL(`https://${rawHost}`).hostname;
  } catch {
    // 若原始主机形似带前导零的四段数字 IPv4（如 0192.168.1.1），检查去前导零十进制是否命中受限段
    const decFallback = stripLeadingZerosIpv4(rawHost);
    if (decFallback && isBlockedIp(decFallback, { allowClashFakeIp: false })) {
      throw new PluginGitUrlError('BLOCKED_HOST', 400, '不允许连接本机、内网、链路本地或保留 IPv4 地址');
    }
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库主机名格式不合法');
  }

  if (net.isIP(whatwgHost) === 4) {
    if (isBlockedIp(whatwgHost, { allowClashFakeIp: false })) {
      throw new PluginGitUrlError('BLOCKED_HOST', 400, '不允许连接本机、内网、链路本地或保留 IPv4 地址');
    }
    if (rawHost.toLowerCase() !== whatwgHost) {
      const decNoZero = stripLeadingZerosIpv4(rawHost);
      if (decNoZero && isBlockedIp(decNoZero, { allowClashFakeIp: false })) {
        throw new PluginGitUrlError('BLOCKED_HOST', 400, '不允许连接本机、内网、链路本地或保留 IPv4 地址');
      }
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仅允许标准点分十进制公网 IPv4 地址');
    }
    return { host: whatwgHost, isIp: true, isIpv6: false };
  }

  // 4. 保留 / 云元数据域名表优先拦截（在尾随点与 FQDN 校验之前）
  const bare = rawHost.toLowerCase().replace(/\.+$/, '');
  if (isBlockedHostname(bare)) {
    throw new PluginGitUrlError('BLOCKED_HOST', 400, '不允许连接本机、内网或云元数据保留主机名');
  }

  // 5. 尾随点与纯 ASCII 域名校验（HTTPS 要求多段 FQDN 且末段 TLD 禁全数字；
  //    git@ SSH 允许单标签主机名进入后续双栈 DNS fail-closed 校验，防虚构 ~/.ssh/config 别名误归语法错）。
  if (rawHost.endsWith('.')) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库域名不能以点号结尾');
  }
  const lower = rawHost.toLowerCase();
  if (!allowIpv6Brackets && !lower.includes('.')) {
    if (!ASCII_SINGLE_LABEL_HOST_RE.test(lower) || !/[a-z]/.test(lower)) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库主机名必须是合法的公网域名或 IP');
    }
    return { host: lower, isIp: false, isIpv6: false };
  }
  if (!ASCII_FQDN_RE.test(lower)) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库主机名必须是合法的公网域名或 IP');
  }
  const tld = lower.slice(lower.lastIndexOf('.') + 1);
  if (!/[a-z]/.test(tld)) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库域名顶级域不能为纯数字');
  }
  return { host: lower, isIp: false, isIpv6: false };
}

function validateRepoSegments(rawPath, { ensureGitSuffix }) {
  if (!rawPath || rawPath.startsWith('/')) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库路径格式不合法');
  }
  const trimmedPath = rawPath.replace(/\/+$/, '');
  if (!trimmedPath) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库路径缺少所有者与仓库名');
  }
  const segments = trimmedPath.split('/');
  if (segments.length < 2 || segments.length > 6) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库路径必须包含 2 到 6 段（例如 owner/repo）');
  }
  for (const seg of segments) {
    if (!PATH_SEG_RE.test(seg)) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库路径段包含非法字符或以非字母数字开头');
    }
  }
  const last = segments[segments.length - 1];
  if (/\.json$/i.test(last)) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '不支持指向 .json 文件，请输入 Git 仓库地址');
  }
  if (ensureGitSuffix) {
    segments[segments.length - 1] = /\.git$/i.test(last)
      ? last.replace(/\.git$/i, '.git')
      : `${last}.git`;
  }
  return segments;
}

/**
 * 同步纯函数：规范化并严格校验插件 Git 仓库地址（不做 DNS 查询）。
 * @returns {{ protocol: 'https'|'ssh', host: string, port: number|null, repoPath: string, normalizedUrl: string, ref: string|null, canonicalSpec: string }}
 */
export function normalizePluginGitUrl(rawInput) {
  if (typeof rawInput !== 'string') {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库地址必须是字符串');
  }
  // 仅修剪首尾普通空格，保留 \r/\n/\t/零宽字符以便前置硬闸明确拦截
  const input = rawInput.replace(/^ +| +$/g, '');
  if (!input) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '请输入 Git 仓库地址');
  }
  if (input.length > MAX_PLUGIN_GIT_URL_LEN) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, `仓库地址长度不能超过 ${MAX_PLUGIN_GIT_URL_LEN} 字符`);
  }
  if (CONTROL_OR_FORMAT_RE.test(input)) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库地址包含控制字符或零宽字符');
  }
  if (input.startsWith('-')) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库地址不能以 - 开头');
  }
  if (input.includes('?')) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库地址不允许包含查询参数 ?');
  }
  if (SHELL_OR_CMD_META_RE.test(input)) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库地址包含空白或不允许的特殊字符');
  }
  if (LOCAL_PATH_PREFIX_RE.test(input) || WINDOWS_DRIVE_RE.test(input)) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '不支持本地路径，仅支持公网 https:// 或 git@ 仓库地址');
  }
  if (FORBIDDEN_SCHEME_RE.test(input)) {
    throw new PluginGitUrlError('INVALID_GIT_URL', 400, '不支持该协议，仅支持公网 https:// 或 git@ SSH 仓库地址');
  }

  // 拆离 #ref
  let basePart = input;
  let ref = null;
  const hashIdx = input.indexOf('#');
  if (hashIdx !== -1) {
    if (input.indexOf('#', hashIdx + 1) !== -1) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库地址只能包含一个 #ref 分段');
    }
    basePart = input.slice(0, hashIdx);
    ref = input.slice(hashIdx + 1);
    if (
      !ref
      || !REF_RE.test(ref)
      || ref.includes('..')
      || ref.includes('@{')
      || ref.includes('//')
      || ref.endsWith('.')
      || ref.endsWith('/')
      || /\.lock$/i.test(ref)
    ) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, '分支 / 标签 / 提交引用 (#ref) 格式不合法');
    }
  }

  // 分支 A: https://
  if (/^https:\/\//i.test(basePart)) {
    const afterProto = basePart.slice(8);
    const slashIdx = afterProto.indexOf('/');
    if (slashIdx <= 0) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, 'HTTPS 仓库地址缺少路径（需要 https://host/owner/repo）');
    }
    const rawAuthority = afterProto.slice(0, slashIdx);
    const rawPath = afterProto.slice(slashIdx + 1);
    if (rawAuthority.includes('@')) {
      throw new PluginGitUrlError(
        'EMBEDDED_CREDENTIALS',
        400,
        '禁止在仓库 URL 中内嵌用户名、密码或令牌，请改用 SSH 密钥或系统 Git 凭据管理器',
      );
    }
    const authMatch = rawAuthority.match(/^(\[[^\]]+\]|[^:]+)(?::(.*))?$/);
    if (!authMatch) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, 'HTTPS 仓库主机或端口格式不合法');
    }
    const rawHost = authMatch[1];
    const rawPort = authMatch[2];
    let port = null;
    if (rawPort !== undefined) {
      if (!PORT_RE.test(rawPort)) {
        throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库端口号不合法（仅允许 1–65535，禁止 :0 或前导零）');
      }
      const n = Number(rawPort);
      if (n < 1 || n > 65535) {
        throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仓库端口号超出有效范围（1–65535）');
      }
      port = n === 443 ? null : n;
    }

    const h = validateHostToken(rawHost, { allowIpv6Brackets: true });

    let parsedUrl;
    try {
      parsedUrl = new URL(basePart);
    } catch {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, 'HTTPS 仓库地址格式不合法');
    }
    if (
      parsedUrl.protocol !== 'https:'
      || parsedUrl.username !== ''
      || parsedUrl.password !== ''
      || parsedUrl.search !== ''
    ) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, 'HTTPS 仓库地址包含不支持的协议、凭据或查询参数');
    }

    const segments = validateRepoSegments(rawPath, { ensureGitSuffix: true });
    const repoPath = segments.join('/');
    const hostForUrl = h.isIpv6 ? `[${h.host}]` : h.host;
    const normalizedUrl = `https://${hostForUrl}${port ? `:${port}` : ''}/${repoPath}`;
    const canonicalSpec = ref ? `${normalizedUrl}#${ref}` : normalizedUrl;
    return {
      protocol: 'https',
      host: h.host,
      port,
      repoPath,
      normalizedUrl,
      ref,
      canonicalSpec,
    };
  }

  // 分支 B: git@<host>:<owner>/<repo>
  if (basePart.startsWith('git@')) {
    const scpMatch = basePart.match(/^git@([^:/\s@]+):([A-Za-z0-9][A-Za-z0-9._/-]*)$/);
    if (!scpMatch) {
      throw new PluginGitUrlError('INVALID_GIT_URL', 400, 'SSH 仓库地址格式不合法（需为 git@host:owner/repo.git）');
    }
    const rawHost = scpMatch[1];
    const rawPath = scpMatch[2];
    const h = validateHostToken(rawHost, { allowIpv6Brackets: false });
    const segments = validateRepoSegments(rawPath, { ensureGitSuffix: false });
    const repoPath = segments.join('/');
    const normalizedUrl = `git@${h.host}:${repoPath}`;
    const canonicalSpec = ref ? `${normalizedUrl}#${ref}` : normalizedUrl;
    return {
      protocol: 'ssh',
      host: h.host,
      port: null,
      repoPath,
      normalizedUrl,
      ref,
      canonicalSpec,
    };
  }

  throw new PluginGitUrlError('INVALID_GIT_URL', 400, '仅支持公网 https:// 或 git@host:owner/repo 格式的 Git 仓库地址');
}

async function lookupWithTimeout(lookup, host, timeoutMs) {
  let timer = null;
  const req = Promise.resolve().then(() => lookup(host, { all: true, verbatim: true }));
  req.catch(() => {});
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('DNS lookup timeout')), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([req, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 完整安全校验：先同步规范化，再对域名执行双栈 DNS 解析校验（fail-closed）。
 */
export async function assertSafePluginGitUrl(rawInput, { lookup = dns.lookup, timeoutMs = 5000 } = {}) {
  const parsed = normalizePluginGitUrl(rawInput);
  if (net.isIP(parsed.host) !== 0) {
    return {
      ...parsed,
      fakeIpDetected: false,
      resolvedRecords: [{ address: parsed.host, family: net.isIP(parsed.host) === 6 ? 6 : 4 }],
    };
  }
  let records;
  try {
    records = await lookupWithTimeout(lookup, parsed.host, timeoutMs);
  } catch {
    throw new PluginGitUrlError(
      'DNS_FAILED',
      400,
      `无法解析仓库主机名「${parsed.host}」（若使用了 ~/.ssh/config 自定义别名，请改用公网域名或 HTTPS 地址）`,
    );
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new PluginGitUrlError('DNS_FAILED', 400, `无法解析仓库主机名「${parsed.host}」`);
  }
  // 无点单标签主机（仅 git@ SSH 别名可能到达此处）：绝不放行任何解析结果
  // （防 Clash Fake-IP 或企业 DNS search suffix 补全导致走 ~/.ssh/config 别名/ProxyCommand 绕过）。
  if (!parsed.host.includes('.')) {
    throw new PluginGitUrlError(
      'BLOCKED_HOST',
      400,
      `SSH 仓库主机「${parsed.host}」必须为完整公网域名（FQDN），禁止使用无点单标签别名`,
    );
  }
  const addresses = records.map((r) => (typeof r === 'string' ? r : r?.address));
  if (addresses.some((addr) => typeof addr !== 'string' || !addr)) {
    throw new PluginGitUrlError('BLOCKED_HOST', 400, '目标域名 DNS 解析结果异常，已拒绝连接');
  }
  const resolvedRecords = addresses.map((address) => ({
    address,
    family: net.isIP(address) === 6 ? 6 : 4,
  }));
  if (addresses.every((addr) => !isBlockedIp(addr, { allowClashFakeIp: false }))) {
    return { ...parsed, fakeIpDetected: false, resolvedRecords };
  }
  if (addresses.every((addr) => isIpv4In198_18(addr))) {
    return { ...parsed, fakeIpDetected: true, resolvedRecords };
  }
  throw new PluginGitUrlError('BLOCKED_HOST', 400, '目标域名解析到本机、内网、链路本地或保留地址，已拒绝连接');
}

// ── 共用插件错误与终端控制序列脱敏纯函数（供 mcp.js 与 chat.js 共享唯一脱敏水位） ──────────────
export const PLUGIN_ERROR_FIELD_LIMIT = 4096;
const PLUGIN_SECRET_KEY_SUFFIXES = new Set([
  'auth', 'authorization', 'credential', 'credentials', 'token', 'key', 'secret', 'password',
  'passwd', 'pwd', 'apikey', 'accesskey',
]);
// 全小写/全大写连写(monkey/donkey…)以 `key` 结尾却不是密钥;连写兜底的白名单。
const PLUGIN_NOT_SECRET_WORDS = new Set(['monkey', 'donkey', 'turkey', 'hockey', 'jockey', 'whiskey']);

export function stripPluginAnsi(value) {
  let text = String(value ?? '');
  // String controls first: OSC may end in BEL or ST; DCS/SOS/PM/APC end in ST.
  // 否定字符类同时排除起始 C1 字节 (\x90\x98\x9D-\x9F)，彻底阻断连续 C1 字符引发的二次回溯。
  text = text.replace(/(?:\x1B\]|\x9D)[^\x07\x1B\x90\x98\x9C-\x9F]{0,8192}(?:\x07|\x1B\\|\x9C)/g, '');
  text = text.replace(/(?:\x1B[P^_X]|[\x90\x98\x9E\x9F])[^\x1B\x90\x98\x9C-\x9F]{0,8192}(?:\x1B\\|\x9C)/g, '');
  // CSI has both the 7-bit ESC [ and single-byte C1 forms.
  text = text.replace(/(?:\x1B\[|\x9B)[0-?]*[ -/]*[@-~]/g, '');
  text = text.replace(/\x1B[@-_]/g, '');
  return text.replace(/[\x80-\x9F]/g, '');
}

export function isPluginSensitiveKey(key) {
  const raw = String(key || '').replace(/[\x00-\x1F\x7F\p{Cf}\u034F\u180B-\u180F\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu, '');
  const words = raw
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z\d]+/)
    .filter(Boolean);
  if (words.length > 0 && PLUGIN_SECRET_KEY_SUFFIXES.has(words.at(-1).toLowerCase())) return true;
  const flat = raw.replace(/[^a-z\d]/gi, '').toLowerCase();
  if (PLUGIN_NOT_SECRET_WORDS.has(flat)) return false;
  return /(?:token|key|secret|password|passwd|credential)s?$/.test(flat);
}

export function sanitizePluginErrorText(value, limit = PLUGIN_ERROR_FIELD_LIMIT) {
  const effectiveLimit = Math.max(0, Math.min(Number(limit) || PLUGIN_ERROR_FIELD_LIMIT, PLUGIN_ERROR_FIELD_LIMIT));
  const inputCap = Math.max(effectiveLimit * 4, 32768);
  let text = stripPluginAnsi(String(value ?? '').slice(0, inputCap));
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Default_Ignorable_Code_Point}\p{Cf}\u034f\u180b-\u180f\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu, '');
  text = text.replace(/(?<![a-z\d+.-])([a-z][a-z\d+.-]{0,31}:\/\/)([^/\s"'<>]{1,512})@/gi, '$1[REDACTED]@');
  text = text.replace(/\b((?:Proxy-)?Authorization\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]');
  text = text.replace(/\b(Bearer|Basic)\s+(?:"[^"]*"|'[^']*'|[^\s"',;}\]]+)/gi, '$1 [REDACTED]');
  text = text.replace(
    /\b(?:sk-ant-[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16})\b/g,
    '[REDACTED]',
  );
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,16384}?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    '[REDACTED_PRIVATE_KEY]',
  );
  text = text.replace(
    /(https?:\/\/hooks\.slack\.com\/services\/)[A-Za-z0-9/_-]+/gi,
    '$1[REDACTED]',
  );
  text = text.replace(
    /(https?:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/)[A-Za-z0-9_-]+/gi,
    '$1[REDACTED]',
  );
  text = text.replace(/([?&])([^=&#\s]{1,128})=([^&#\s]{0,512})/g, (match, marker, key) => (
    isPluginSensitiveKey(key) ? `${marker}${key}=[REDACTED]` : match
  ));
  // 拆分为带引号键名与词首锚定无引号键名两分支，消除可选引号组在超长字母串上的 O(N^2) 回溯
  text = text.replace(/(["'])([A-Za-z][A-Za-z\d_.-]{0,127})\1([ \t]{0,16}[:=][ \t]{0,16})(["'])([^\r\n"']{0,512})\4/g,
    (match, keyQuote, key, separator, valueQuote) => (
      isPluginSensitiveKey(key)
        ? `${keyQuote}${key}${keyQuote}${separator}${valueQuote}[REDACTED]${valueQuote}`
        : match
    ));
  text = text.replace(/(?<![A-Za-z\d_.-])([A-Za-z][A-Za-z\d_.-]{0,127})([ \t]{0,16}[:=][ \t]{0,16})(["'])([^\r\n"']{0,512})\3/g,
    (match, key, separator, valueQuote) => (
      isPluginSensitiveKey(key)
        ? `${key}${separator}${valueQuote}[REDACTED]${valueQuote}`
        : match
    ));
  text = text.replace(/(?<![A-Za-z\d_.-])([A-Za-z][A-Za-z\d_.-]{0,127})([ \t]{0,16}[:=][ \t]{0,16})(?!\[REDACTED\])([^\r\n,;&}\]]{1,512})/g,
    (match, key, separator) => (
      isPluginSensitiveKey(key) ? `${key}${separator}[REDACTED]` : match
    ));
  return text.trim().slice(0, Math.max(0, Math.min(Number(limit) || PLUGIN_ERROR_FIELD_LIMIT, PLUGIN_ERROR_FIELD_LIMIT)));
}

export function sanitizePluginPublicValue(value, key = '') {
  if (isPluginSensitiveKey(key)) return '[REDACTED]';
  if (typeof value === 'string') return sanitizePluginErrorText(value);
  if (Array.isArray(value)) return value.map((entry) => sanitizePluginPublicValue(entry));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [
    String(childKey).slice(0, 128),
    sanitizePluginPublicValue(childValue, childKey),
  ]));
}
