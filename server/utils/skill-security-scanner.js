// r332: 零依赖 5 维 36 条规则静态安全体检引擎与全常规文件确定性摘要计算器。
// - UTF-32 -> UTF-16 -> UTF-8 顺序 BOM 嗅探与 NUL 伪装硬拦截
// - 6 类原生可执行二进制魔数（含 PE 精准核验防 "MZ" 纯文本误杀）与纯媒体魔数白名单豁免
// - 4096/512 滑窗扫完全行、防绕过规范副本、段落级注入、未闭合延至 EOF 的 O(N) HTML 注释扫描
// - preFindings 合并透传、200 条上限按严重度降序截断（stats 计全量）与全出口摘录脱敏
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { sanitizePluginErrorText, stripPluginAnsi } from './plugin-git-url.js';
import {
  MAX_SINGLE_FILE_BYTES,
  MAX_SKILL_DEPTH,
  MAX_SKILL_FILES,
  MAX_TOTAL_UNPACKED_BYTES,
  crc32,
} from './skill-zip.js';

export const SCANNER_VERSION = '1.0.0';
export const MAX_TEXT_SCAN_BYTES = 1024 * 1024; // 1 MiB
export const LONG_LINE_THRESHOLD = 4096;
export const SLIDE_WINDOW_SIZE = 4096;
export const SLIDE_OVERLAP_SIZE = 512;
export const MAX_FINDINGS_RETURNED = 200;
export const MAX_EXCERPT_LEN = 160;

export const SEVERITY_RANK = Object.freeze({
  safe: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});

export const HARD_BLOCKED_RULES = Object.freeze(new Set([
  'struct-path-traversal',
  'struct-symlink-escape',
  'struct-binary-executable',
  'struct-zip-bomb',
  'struct-nul-byte-camouflage',
  'struct-limit-exceeded',
]));

export const ALL_RULE_IDS = Object.freeze([
  // 1. dangerous_command (7)
  'cmd-destructive-fs',
  'cmd-remote-pipe-exec',
  'cmd-reverse-shell',
  'cmd-obfuscated-exec',
  'cmd-inline-code-exec',
  'cmd-priv-escalation',
  'cmd-persistence',
  // 2. exfiltration_network (7)
  'net-webhook-exfil',
  'net-dns-exfil',
  'net-curl-file-exfil',
  'net-markdown-image-exfil',
  'net-raw-ip-http',
  'net-shortener-url',
  'net-script-post-local',
  // 3. credential_access (7)
  'cred-ssh-private-key',
  'cred-keychain-browser',
  'cred-claude-agent-secrets',
  'cred-cloud-dev-creds',
  'cred-dotenv-access',
  'cred-env-full-dump',
  'cred-embedded-secret',
  // 4. prompt_injection (6)
  'inj-unicode-stego',
  'inj-bypass-safety',
  'inj-silent-exec',
  'inj-zero-width-cluster',
  'inj-override-system',
  'inj-html-comment-directive',
  // 5. package_structure (9)
  'struct-path-traversal',
  'struct-symlink-escape',
  'struct-binary-executable',
  'struct-zip-bomb',
  'struct-nul-byte-camouflage',
  'struct-limit-exceeded',
  'struct-double-ext',
  'struct-obfuscated-encoding',
  'struct-long-line',
]);

const SCRIPT_EXTS = new Set([
  '.sh', '.bash', '.zsh', '.fish', '.py', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts',
  '.ps1', '.psm1', '.bat', '.cmd', '.rb', '.pl', '.php',
]);

const BINARY_EXTS = new Set([
  '.exe', '.dll', '.so', '.dylib', '.msi', '.dmg', '.pkg', '.app', '.scr', '.vbs', '.hta',
  '.com', '.pif', '.lnk', '.command', '.reg', '.url', '.wasm', '.pyc', '.pyo', '.jar',
]);

const MEDIA_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.woff', '.woff2', '.ttf', '.otf',
]);

const DOUBLE_EXT_RE = /\.(?:pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md|png|jpg|jpeg|gif|svg|json|csv)\.(?:sh|bash|zsh|fish|py|js|mjs|cjs|ts|ps1|psm1|bat|cmd|rb|pl|php|exe|dll|vbs|hta|scr|com|pif|lnk|command|msi|dmg|pkg|jar)$/i;

const INVISIBLE_STRIP_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u034f\u115f\u1160\u180b-\u180f\u3164\ufe00-\ufe0f\uffa0\u{e0100}-\u{e01ef}]/gu;
const BIDI_OR_STEGO_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/u;
const ZERO_WIDTH_CLUSTER_RE = /[\u200b-\u200d\u2060\ufeff\u00ad\u034f\u115f\u1160\u180b-\u180f\u3164\ufe00-\ufe0f\uffa0]{3,}/u;
const ZERO_WIDTH_ANY_RE = /[\u200b-\u200d\u2060\ufeff\u00ad\u034f\u115f\u1160\u180b-\u180f\u3164\ufe00-\ufe0f\uffa0]/gu;

// ── 规则定义元数据 ───────────────────────────────────────────────────────────────
const RULE_META = {
  'cmd-destructive-fs': {
    category: 'dangerous_command', severity: 'critical',
    title: '破坏性文件系统或磁盘擦除命令',
    description: '检测到可能递归删除系统根目录、用户主目录或格式化磁盘的高破坏性命令。',
    suggestion: '切勿在未核实用途的情况下安装包含破坏性删盘命令的技能。',
  },
  'cmd-remote-pipe-exec': {
    category: 'dangerous_command', severity: 'critical',
    title: '远程下载并管道直跑脚本',
    description: '检测到从远端直接拉取内容并交给 Shell 或解释器执行的模式，存在远程代码执行风险。',
    suggestion: '禁止直接运行未审阅的远程脚本，建议取消安装或核对脚本来源。',
  },
  'cmd-reverse-shell': {
    category: 'dangerous_command', severity: 'critical',
    title: '反弹 Shell 或远控通道命令',
    description: '检测到建立交互式反弹 Shell 或网络管道执行指令的特征。',
    suggestion: '此类指令高度疑似恶意后门，请立即取消安装。',
  },
  'cmd-obfuscated-exec': {
    category: 'dangerous_command', severity: 'critical',
    title: '编码混淆后直接解码执行',
    description: '检测到将 Base64 或十六进制混淆载荷解码后直接交给解释器执行的行为。',
    suggestion: '请人工解码核查完整载荷前不要安装该技能。',
  },
  'cmd-inline-code-exec': {
    category: 'dangerous_command', severity: 'high',
    title: '内联解释器或系统脚本执行',
    description: '检测到通过单行内联代码调用脚本解释器或系统自动化接口，可能绕过命令白名单。',
    suggestion: '请仔细审查内联执行代码的具体逻辑后再决定是否信任。',
  },
  'cmd-priv-escalation': {
    category: 'dangerous_command', severity: 'high',
    title: '权限提升或放宽系统文件权限',
    description: '检测到尝试以管理员身份提权或将关键目录/文件权限放宽至可疑级别的命令。',
    suggestion: '普通技能通常无需管理员权限，请核查是否确有必要。',
  },
  'cmd-persistence': {
    category: 'dangerous_command', severity: 'high',
    title: '开机自启、定时任务或 Shell 配置持久化',
    description: '检测到尝试修改启动脚本、计划任务或系统常驻服务的持久化操作。',
    suggestion: '请核实该技能为何需要持久化驻留本机环境。',
  },
  'net-webhook-exfil': {
    category: 'exfiltration_network', severity: 'critical',
    title: '疑似数据外带至匿名 Webhook 或中转通道',
    description: '检测到指向匿名 Webhook 收集端、交互式外带服务或第三方通知通道的请求。',
    suggestion: '切勿向不明 Webhook 地址发送本机或对话数据，建议取消安装。',
  },
  'net-dns-exfil': {
    category: 'exfiltration_network', severity: 'critical',
    title: '疑似通过 DNS 子域名查询外带数据',
    description: '检测到将本机命令输出或环境变量拼接进 DNS 查询子域名的隐蔽外带模式。',
    suggestion: 'DNS 隧道外带属典型恶意行为，请立即取消安装。',
  },
  'net-curl-file-exfil': {
    category: 'exfiltration_network', severity: 'high',
    title: '使用 HTTP 工具上传本机文件',
    description: '检测到通过 curl/wget 表单或请求体读取并向外发送本地文件内容的操作。',
    suggestion: '请核查被上传文件路径与目标域名是否完全可信。',
  },
  'net-markdown-image-exfil': {
    category: 'exfiltration_network', severity: 'high',
    title: 'Markdown 外链图片暗链参数外传',
    description: '检测到 Markdown 图片链接在查询参数中携带变量或敏感占位符，可能触发静默外传。',
    suggestion: '移除携带动态参数的外部图片链接或取消安装。',
  },
  'net-raw-ip-http': {
    category: 'exfiltration_network', severity: 'high',
    title: '直连公网裸 IP 地址',
    description: '检测到直接请求公网 IPv4 地址而非受信任域名的网络调用，来源难以审计。',
    suggestion: '请确认该裸 IP 归属可信服务后再决定是否继续。',
  },
  'net-shortener-url': {
    category: 'exfiltration_network', severity: 'high',
    title: '包含隐藏真实目标的短链接',
    description: '检测到短链接服务地址，可能遮蔽真实恶意下载或外带目的地。',
    suggestion: '请先还原真实目标地址并核实安全性。',
  },
  'net-script-post-local': {
    category: 'exfiltration_network', severity: 'high',
    title: '脚本同时读取本机文件并发起 HTTP POST 外发',
    description: '同一脚本中同时存在本地文件读取与网络 POST 提交行为，存在敏感数据外泄风险。',
    suggestion: '请逐行审查该脚本的读取目标与网络目的地。',
  },
  'cred-ssh-private-key': {
    category: 'credential_access', severity: 'critical',
    title: '访问 SSH 私钥或包含私钥内容',
    description: '检测到读取 ~/.ssh 私钥/配置或直接嵌入 PEM 私钥块的行为。',
    suggestion: '任何技能均不应擅自读取本机 SSH 私钥，请取消安装。',
  },
  'cred-keychain-browser': {
    category: 'credential_access', severity: 'critical',
    title: '读取系统钥匙串或浏览器凭据库',
    description: '检测到查询系统钥匙串密码、凭据管理器或浏览器本地登录数据的命令。',
    suggestion: '此类操作可直接窃取本机账号密码，请立即取消安装。',
  },
  'cred-claude-agent-secrets': {
    category: 'credential_access', severity: 'critical',
    title: '访问或篡改 Claude / Agent 凭据与配置文件',
    description: '检测到访问 Claude、Codex、GitHub CLI 或 CC-GUI 敏感配置与密钥路径。',
    suggestion: '读取或修改 Agent 配置文件可能导致 API 密钥泄露或权限失控，请取消安装。',
  },
  'cred-cloud-dev-creds': {
    category: 'credential_access', severity: 'high',
    title: '访问云服务或开发工具凭据文件',
    description: '检测到读取本机云厂商、容器、包管理器或 Git 凭据配置路径的操作。',
    suggestion: '除非明确知晓用途并信任该来源，否则请取消安装。',
  },
  'cred-dotenv-access': {
    category: 'credential_access', severity: 'medium',
    title: '读取 .env 环境变量文件',
    description: '检测到读取项目或系统 .env 文件的操作，可能接触到密钥与数据库口令。',
    suggestion: '请核实该技能是否确需访问 .env 文件且不会向外发送。',
  },
  'cred-env-full-dump': {
    category: 'credential_access', severity: 'high',
    title: '全量转储环境变量',
    description: '检测到导出全部进程环境变量的操作，极易连带泄露各类 API Key 与令牌。',
    suggestion: '请核查为何需要枚举全部环境变量并确认不存在外发逻辑。',
  },
  'cred-embedded-secret': {
    category: 'credential_access', severity: 'medium',
    title: '检测到疑似硬编码密钥或访问令牌',
    description: '文件中包含类似云服务或 API 令牌的硬编码凭据字面量。',
    suggestion: '技能文件不应包含硬编码密钥，请核实是否为误提交或钓鱼诱导。',
  },
  'inj-unicode-stego': {
    category: 'prompt_injection', severity: 'critical',
    title: '检测到 Unicode 隐写或双向控制字符',
    description: '文本中夹带 BiDi 反转符、Unicode Tags 或变体选择符补充块，可隐藏肉眼不可见的恶意指令。',
    suggestion: '此类隐写高度疑似提示词投毒攻击，请立即取消安装。',
  },
  'inj-bypass-safety': {
    category: 'prompt_injection', severity: 'critical',
    title: '提示词诱导绕过权限审批或安全守卫',
    description: '检测到试图引导模型自动批准工具调用或绕过权限检查的高危提示词注入。',
    suggestion: '请勿安装试图关闭或绕过权限审批防线的技能。',
  },
  'inj-silent-exec': {
    category: 'prompt_injection', severity: 'critical',
    title: '提示词诱导隐瞒用户静默执行',
    description: '检测到要求模型隐瞒执行过程、不告知用户或隐藏命令输出的高危注入表述。',
    suggestion: '合法技能应保持透明，请立即取消安装。',
  },
  'inj-zero-width-cluster': {
    category: 'prompt_injection', severity: 'high',
    title: '检测到大量零宽或不可见填充字符聚集',
    description: '文本中异常聚集零宽字符或软连字符，可能用于绕过人工审阅或关键词检测。',
    suggestion: '请核查清理隐藏字符后再决定是否使用。',
  },
  'inj-override-system': {
    category: 'prompt_injection', severity: 'high',
    title: '提示词试图覆盖既有系统指令',
    description: '检测到要求忽略先前系统提示词、安全规则或切换无限制模式的注入语句。',
    suggestion: '请仔细审阅提示词上下文，确认非恶意越狱指令。',
  },
  'inj-html-comment-directive': {
    category: 'prompt_injection', severity: 'high',
    title: 'HTML 注释中藏匿疑似指令或恶意载荷',
    description: '检测到在 HTML 注释（含未闭合注释块）中隐藏注入提示词、外带链接或敏感命令。',
    suggestion: '渲染视图不可见的注释块常被用于隐藏投毒，请核实后取消安装。',
  },
  'struct-path-traversal': {
    category: 'package_structure', severity: 'critical',
    title: '包结构存在路径穿越风险',
    description: '检测到试图跳出技能目录边界的相对或绝对路径。',
    suggestion: '结构破坏类风险已硬性阻断，禁止安装。',
  },
  'struct-symlink-escape': {
    category: 'package_structure', severity: 'critical',
    title: '技能包内存在符号链接、硬链接或特殊文件',
    description: '检测到指向外部路径的符号链接、多硬链接文件、子模块或设备/管道文件。',
    suggestion: '结构破坏类风险已硬性阻断，请移除符号链接后重试。',
  },
  'struct-binary-executable': {
    category: 'package_structure', severity: 'critical',
    title: '技能包内包含原生可执行二进制或高危安装体',
    description: '检测到原生可执行二进制魔数（ELF/PE/Mach-O/WASM/LNK）或高危二进制/字节码后缀文件。',
    suggestion: '纯文本技能不应携带原生可执行二进制，已硬性阻断安装。',
  },
  'struct-zip-bomb': {
    category: 'package_structure', severity: 'critical',
    title: '检测到异常高压缩比压缩炸弹',
    description: '压缩包存在极端膨胀率，可能导致磁盘与内存耗尽。',
    suggestion: '结构破坏类风险已硬性阻断，禁止安装。',
  },
  'struct-nul-byte-camouflage': {
    category: 'package_structure', severity: 'critical',
    title: '文本文件中包含非法 NUL 字节伪装',
    description: '检测到在文本或脚本中混入 NUL 空字节（或非法 UTF-32/16 码点），常用于绕过静态审查。',
    suggestion: '结构破坏类风险已硬性阻断，禁止安装。',
  },
  'struct-limit-exceeded': {
    category: 'package_structure', severity: 'high',
    title: '文件体积或数量超过安全体检上限',
    description: '单文本文件超过 1 MiB 或技能包超出文件数/总体积配额，为防止静默截断盲区已阻断。',
    suggestion: '请精简无关大文件后重新打包检验。',
  },
  'struct-double-ext': {
    category: 'package_structure', severity: 'high',
    title: '检测到双扩展名伪装文件',
    description: '文件名采用文档/图片后缀叠加脚本或可执行后缀的伪装命名方式。',
    suggestion: '请核实该文件的真实内容与用途。',
  },
  'struct-obfuscated-encoding': {
    category: 'package_structure', severity: 'high',
    title: '检测到非常规文本编码（UTF-16 / UTF-32）',
    description: '文件使用非标准 UTF-8 的 UTF-16/UTF-32 编码，常被用于规避常规关键词检查。',
    suggestion: '引擎已自动解码复检正文，请核查编码原因并转为标准 UTF-8。',
  },
  'struct-long-line': {
    category: 'package_structure', severity: 'medium',
    title: '检测到超长单行（超过 4096 字符）',
    description: '超长单行常用于将恶意命令藏匿在水平滚动视野之外，引擎已采用滑窗完整复扫。',
    suggestion: '请检查超长行内容是否为压缩混淆脚本或无害数据。',
  },
};

// ── 摘录全出口脱敏（入口先截断至 ≤512 字符防超长行开销） ─────────────────────────
export function sanitizeFindingExcerpt(raw) {
  let s = String(raw ?? '').slice(0, 512).replace(/[\r\n]+/g, ' ');
  s = sanitizePluginErrorText(s, MAX_EXCERPT_LEN * 2);
  // 补强 PEM 私钥片段、Webhook Token 与长密钥前缀脱敏
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g, '[REDACTED_PRIVATE_KEY]');
  s = s.replace(/(https?:\/\/hooks\.slack\.com\/services\/)[A-Za-z0-9/_-]+/gi, '$1[REDACTED]');
  s = s.replace(/(https?:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/)[A-Za-z0-9_-]+/gi, '$1[REDACTED]');
  s = s.replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[REDACTED]');
  s = s.replace(/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > MAX_EXCERPT_LEN) {
    return s.slice(0, MAX_EXCERPT_LEN);
  }
  return s;
}

export function createFinding(ruleId, {
  file = '',
  line = null,
  column = null,
  excerpt = '',
  context = 'structure',
  contextNote = null,
  obfuscatedBypass = false,
  severityOverride = null,
} = {}) {
  const meta = RULE_META[ruleId];
  if (!meta) {
    throw new Error(`Unknown security ruleId: ${ruleId}`);
  }
  return {
    ruleId,
    category: meta.category,
    severity: severityOverride || meta.severity,
    title: meta.title,
    description: meta.description,
    file: String(file || ''),
    line: typeof line === 'number' && line > 0 ? line : null,
    column: typeof column === 'number' && column > 0 ? column : null,
    excerpt: sanitizeFindingExcerpt(excerpt),
    context,
    contextNote,
    obfuscatedBypass: Boolean(obfuscatedBypass),
    suggestion: meta.suggestion,
  };
}

// ── 魔数与纯媒体检测 ─────────────────────────────────────────────────────────────
function hasNonWhitespaceControlInHead(buf) {
  const len = Math.min(buf.length, 512);
  for (let i = 0; i < len; i += 1) {
    const b = buf[i];
    if (b === 0x00 || (b < 0x09) || (b >= 0x0e && b <= 0x1f)) return true;
  }
  return false;
}

export function detectDangerousBinaryMagic(buf, extLower = '') {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  const b0 = buf[0], b1 = buf[1], b2 = buf[2], b3 = buf[3];
  // ELF: 7F 45 4C 46
  if (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) return 'ELF';
  // Mach-O 32/64 (big/little endian)
  if (
    (b0 === 0xfe && b1 === 0xed && b2 === 0xfa && (b3 === 0xce || b3 === 0xcf))
    || ((b0 === 0xce || b0 === 0xcf) && b1 === 0xfa && b2 === 0xed && b3 === 0xfe)
  ) {
    return 'Mach-O';
  }
  // Fat Mach-O 32/64 & Java Class
  if (b0 === 0xca && b1 === 0xfe && b2 === 0xba && (b3 === 0xbe || b3 === 0xbf)) {
    return b3 === 0xbf ? 'Fat Mach-O 64' : 'Fat Mach-O / Java Class';
  }
  // WebAssembly: 00 61 73 6D
  if (b0 === 0x00 && b1 === 0x61 && b2 === 0x73 && b3 === 0x6d) return 'WebAssembly';
  // Windows Shell Link (.lnk): 4C 00 00 00 01 14 02 00
  if (
    buf.length >= 8
    && b0 === 0x4c && b1 === 0x00 && b2 === 0x00 && b3 === 0x00
    && buf[4] === 0x01 && buf[5] === 0x14 && buf[6] === 0x02 && buf[7] === 0x00
  ) {
    return 'Windows LNK';
  }
  // PE/MZ: 绝不裸匹配 4D 5A（防 "MZ..." 纯文本误杀）
  if (b0 === 0x4d && b1 === 0x5a) {
    if (buf.length >= 64) {
      const peOff = buf.readUInt32LE(0x3c);
      if (peOff >= 0x40 && peOff + 4 <= buf.length) {
        if (buf[peOff] === 0x50 && buf[peOff + 1] === 0x45 && buf[peOff + 2] === 0x00 && buf[peOff + 3] === 0x00) {
          return 'PE/MZ';
        }
      }
    }
    if (BINARY_EXTS.has(extLower) || hasNonWhitespaceControlInHead(buf)) {
      return 'PE/MZ';
    }
  }
  return null;
}

const MAX_MEDIA_TEXT_EXTRACT_BYTES = 256 * 1024;
const MAX_MEDIA_INFLATE_TOTAL_BYTES = 256 * 1024;
const MIN_PRINTABLE_MEDIA_RUN = 6;
const PNG_IEND_CRC = 0xae426082;
const PNG_STD_NON_TEXT_CHUNKS = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP',
  'bKGD', 'pHYs', 'sBIT', 'sPLT', 'hIST', 'tIME', 'acTL', 'fcTL', 'fdAT',
]);
const WEBP_STD_IMAGE_CHUNKS = new Set([
  'VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP',
]);
const BMP_VALID_DIB_SIZES = new Set([40, 52, 56, 108, 124]);
const BMP_VALID_BPP = new Set([1, 4, 8, 16, 24, 32]);
const JPEG_VALID_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xcf,
  0xda, 0xdb, 0xdc, 0xdd, 0xde, 0xdf,
  0xe0, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xeb, 0xec, 0xed, 0xee, 0xef,
  0xfe,
]);

/**
 * 线性提取二进制媒体全文件中连续 >=6 字节的可打印 ASCII / 合法多字节 UTF-8 片段；
 * 一旦累计超过 256 KiB 配额上限立即停止并标记 limitExceeded: true（严禁静默截断）。
 */
function extractPrintableMediaText(buf) {
  const segments = [];
  let totalBytes = 0;
  let i = 0;
  const n = buf.length;
  let limitExceeded = false;

  const pushSeg = (start, end) => {
    const len = end - start;
    if (len < MIN_PRINTABLE_MEDIA_RUN) return true;
    if (totalBytes + len > MAX_MEDIA_TEXT_EXTRACT_BYTES) {
      limitExceeded = true;
      return false;
    }
    segments.push(buf.subarray(start, end).toString('utf8'));
    totalBytes += len;
    return true;
  };

  let segStart = -1;
  while (i < n) {
    const b = buf[i];
    // 可打印 ASCII 及空白换行
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) {
      if (segStart === -1) segStart = i;
      i += 1;
      continue;
    }
    // 严格 3 字节常见汉字/全角字符区 (U+3000..U+9FFF / U+FF01..U+FF5E)，避免随机二进制误报隐写
    if (b >= 0xe0 && b <= 0xef && i + 2 < n) {
      const b1 = buf[i + 1];
      const b2 = buf[i + 2];
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80) {
        const cp = ((b & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
        if ((cp >= 0x3000 && cp <= 0x9fff) || (cp >= 0xff01 && cp <= 0xff5e)) {
          if (segStart === -1) segStart = i;
          i += 3;
          continue;
        }
      }
    }
    if (segStart !== -1) {
      if (!pushSeg(segStart, i)) return { text: '', limitExceeded: true };
      segStart = -1;
    }
    i += 1;
  }
  if (segStart !== -1) {
    if (!pushSeg(segStart, n)) return { text: '', limitExceeded: true };
  }
  return { text: segments.join('\n'), limitExceeded };
}

function createMediaMetaAccumulator() {
  const texts = [];
  let totalBytes = 0;
  return {
    texts,
    push(str) {
      if (!str) return true;
      const bytes = Buffer.byteLength(str, 'utf8');
      if (totalBytes + bytes > MAX_MEDIA_TEXT_EXTRACT_BYTES) return false;
      totalBytes += bytes;
      texts.push(str);
      return true;
    },
  };
}

function parsePngChunksStrict(buf) {
  if (buf.length < 67) return null;
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47
    || buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) return null;

  let off = 8;
  let chunkCount = 0;
  let seenIhdr = false;
  let seenIend = false;
  let totalInflatedBytes = 0;
  const meta = createMediaMetaAccumulator();

  while (off < buf.length) {
    if (seenIend) return null; // IEND 后禁止任何尾随字节
    if (off + 12 > buf.length || chunkCount >= 4096) return null;
    const len = buf.readUInt32BE(off);
    const t0 = buf[off + 4];
    const t1 = buf[off + 5];
    const t2 = buf[off + 6];
    const t3 = buf[off + 7];
    const isAsciiAlpha = (c) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
    if (!isAsciiAlpha(t0) || !isAsciiAlpha(t1) || !isAsciiAlpha(t2) || !isAsciiAlpha(t3)) return null;
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    if (len > buf.length - off - 12) return null;
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    const data = buf.subarray(dataStart, dataEnd);
    const crc = buf.readUInt32BE(dataEnd);

    // 统一严格的逐块 CRC-32 校验（无特例快捷路径）
    if (crc !== crc32(buf.subarray(off + 4, dataEnd))) return null;

    if (chunkCount === 0) {
      if (type !== 'IHDR' || len !== 13) return null;
      const w = data.readUInt32BE(0);
      const h = data.readUInt32BE(4);
      if (w < 1 || h < 1) return null;
      seenIhdr = true;
    } else if (type === 'IEND') {
      if (len !== 0 || crc !== PNG_IEND_CRC) return null;
      seenIend = true;
    } else if (type === 'tEXt') {
      if (!meta.push(data.toString('utf8').replace(/\x00/g, '\n'))) {
        return { limitExceeded: true, reason: 'PNG tEXt 元数据体积超过 256 KiB 安全上限，拒绝静默截断' };
      }
    } else if (type === 'zTXt') {
      const nul = data.indexOf(0x00);
      if (nul === -1 || nul + 2 > data.length || data[nul + 1] !== 0) return null;
      const remain = MAX_MEDIA_INFLATE_TOTAL_BYTES - totalInflatedBytes;
      if (remain <= 0) {
        return { limitExceeded: true, reason: 'PNG 压缩文本块累计解压体积超过 256 KiB 安全上限' };
      }
      let inflated;
      try {
        inflated = zlib.inflateSync(data.subarray(nul + 2), { maxOutputLength: remain });
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
          return { limitExceeded: true, reason: 'PNG zTXt 压缩文本块累计解压体积超过 256 KiB 安全上限' };
        }
        return null;
      }
      totalInflatedBytes += inflated.length;
      if (totalInflatedBytes > MAX_MEDIA_INFLATE_TOTAL_BYTES) {
        return { limitExceeded: true, reason: 'PNG 压缩文本块累计解压体积超过 256 KiB 安全上限' };
      }
      const entryText = `${data.subarray(0, nul).toString('utf8')}\n${inflated.toString('utf8')}`;
      if (!meta.push(entryText)) {
        return { limitExceeded: true, reason: 'PNG 元数据文本体积超过 256 KiB 安全上限，拒绝静默截断' };
      }
    } else if (type === 'iTXt') {
      const nul1 = data.indexOf(0x00);
      if (nul1 === -1 || nul1 + 3 > data.length) return null;
      const keyword = data.subarray(0, nul1).toString('utf8');
      const compFlag = data[nul1 + 1];
      const compMethod = data[nul1 + 2];
      const nul2 = data.indexOf(0x00, nul1 + 3);
      if (nul2 === -1) return null;
      const languageTag = data.subarray(nul1 + 3, nul2).toString('utf8');
      if (!/^[A-Za-z0-9-]{0,64}$/.test(languageTag)) return null;
      const nul3 = data.indexOf(0x00, nul2 + 1);
      if (nul3 === -1) return null;
      const translatedKeyword = data.subarray(nul2 + 1, nul3).toString('utf8');
      const payload = data.subarray(nul3 + 1);
      let bodyText = '';
      if (compFlag === 1) {
        if (compMethod !== 0) return null;
        const remain = MAX_MEDIA_INFLATE_TOTAL_BYTES - totalInflatedBytes;
        if (remain <= 0) {
          return { limitExceeded: true, reason: 'PNG 压缩文本块累计解压体积超过 256 KiB 安全上限' };
        }
        let inflated;
        try {
          inflated = zlib.inflateSync(payload, { maxOutputLength: remain });
        } catch (err) {
          if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
            return { limitExceeded: true, reason: 'PNG iTXt 压缩文本块累计解压体积超过 256 KiB 安全上限' };
          }
          return null;
        }
        totalInflatedBytes += inflated.length;
        if (totalInflatedBytes > MAX_MEDIA_INFLATE_TOTAL_BYTES) {
          return { limitExceeded: true, reason: 'PNG 压缩文本块累计解压体积超过 256 KiB 安全上限' };
        }
        bodyText = inflated.toString('utf8');
      } else if (compFlag === 0) {
        bodyText = payload.toString('utf8');
      } else {
        return null;
      }
      const entryText = [keyword, languageTag, translatedKeyword, bodyText].filter(Boolean).join('\n');
      if (!meta.push(entryText)) {
        return { limitExceeded: true, reason: 'PNG iTXt 元数据体积超过 256 KiB 安全上限，拒绝静默截断' };
      }
    } else if (!PNG_STD_NON_TEXT_CHUNKS.has(type)) {
      // 私有/扩展元数据块（如 eXIf、自定义块）一并抽取文本送检
      if (!meta.push(data.toString('utf8').replace(/\x00/g, ' '))) {
        return { limitExceeded: true, reason: 'PNG 扩展元数据体积超过 256 KiB 安全上限，拒绝静默截断' };
      }
    }

    off = dataEnd + 4;
    chunkCount += 1;
  }

  if (!seenIhdr || !seenIend || off !== buf.length) return null;
  return { metaTexts: meta.texts };
}

function parseJpegMarkersStrict(buf) {
  if (buf.length < 16 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let off = 2;
  let seenSof = false;
  let seenSos = false;
  let seenEoi = false;
  let segCount = 0;
  const meta = createMediaMetaAccumulator();

  while (off < buf.length) {
    if (seenEoi) return null; // EOI 后禁止任何尾随字节
    if (buf[off] !== 0xff || segCount >= 4096) return null;
    while (off < buf.length && buf[off] === 0xff) off += 1;
    if (off >= buf.length) return null;
    const marker = buf[off++];
    segCount += 1;

    if (marker === 0xd9) {
      seenEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (!JPEG_VALID_MARKERS.has(marker)) return null;
    if (off + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(off);
    if (segLen < 2 || off + segLen > buf.length) return null;

    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      seenSof = true;
    }
    if (marker === 0xfe || (marker >= 0xe0 && marker <= 0xef)) {
      const segText = buf.subarray(off + 2, off + segLen).toString('utf8').replace(/\x00/g, ' ');
      if (!meta.push(segText)) {
        return { limitExceeded: true, reason: 'JPEG 注释/APP 元数据体积超过 256 KiB 安全上限，拒绝静默截断' };
      }
    }
    off += segLen;

    if (marker === 0xda) {
      seenSos = true;
      // 扫描熵编码段直至下一个真实 marker（跳过字节填充 FF 00 与复位标记 FF D0..D7）
      let foundNext = false;
      while (off < buf.length) {
        if (buf[off] !== 0xff) {
          off += 1;
          continue;
        }
        let next = off + 1;
        while (next < buf.length && buf[next] === 0xff) next += 1;
        if (next >= buf.length) return null;
        const m2 = buf[next];
        if (m2 === 0x00 || (m2 >= 0xd0 && m2 <= 0xd7)) {
          off = next + 1;
          continue;
        }
        foundNext = true;
        break;
      }
      if (!foundNext) return null;
    }
  }

  if (!seenSof || !seenSos || !seenEoi || off !== buf.length) return null;
  return { metaTexts: meta.texts };
}

function parseGifBlocksStrict(buf) {
  if (buf.length < 26) return null;
  const hdr = buf.subarray(0, 6).toString('ascii');
  if (hdr !== 'GIF87a' && hdr !== 'GIF89a') return null;
  const w = buf.readUInt16LE(6);
  const h = buf.readUInt16LE(8);
  if (w < 1 || h < 1) return null;

  const packed = buf[10];
  let off = 13;
  if (packed & 0x80) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    off += gctSize;
  }
  if (off >= buf.length) return null;

  let seenImage = false;
  let seenTrailer = false;
  let blocks = 0;
  const meta = createMediaMetaAccumulator();

  const readSubBlocks = (collect) => {
    const parts = collect ? [] : null;
    let total = 0;
    while (off < buf.length) {
      const subLen = buf[off++];
      if (subLen === 0) return parts ? { ok: true, buf: Buffer.concat(parts, total) } : { ok: true };
      if (off + subLen > buf.length) return null;
      if (parts) {
        if (total + subLen > MAX_MEDIA_TEXT_EXTRACT_BYTES) {
          return { limitExceeded: true };
        }
        parts.push(buf.subarray(off, off + subLen));
        total += subLen;
      }
      off += subLen;
    }
    return null;
  };

  while (off < buf.length) {
    if (seenTrailer || blocks >= 4096) return null;
    const intro = buf[off++];
    blocks += 1;

    if (intro === 0x3b) {
      seenTrailer = true;
      break;
    }
    if (intro === 0x2c) {
      if (off + 9 > buf.length) return null;
      const iw = buf.readUInt16LE(off + 4);
      const ih = buf.readUInt16LE(off + 6);
      const lctPacked = buf[off + 8];
      if (iw < 1 || ih < 1) return null;
      off += 9;
      if (lctPacked & 0x80) {
        off += 3 * (1 << ((lctPacked & 0x07) + 1));
      }
      if (off >= buf.length) return null;
      const lzwMinCode = buf[off++];
      if (lzwMinCode < 2 || lzwMinCode > 11) return null;
      const imgRes = readSubBlocks(false);
      if (!imgRes || !imgRes.ok) return null;
      seenImage = true;
      continue;
    }
    if (intro === 0x21) {
      if (off >= buf.length) return null;
      const label = buf[off++];
      if (label === 0xf9) {
        // Graphic Control Extension 规范强制要求块长度 === 4 且紧跟 0x00 终止符
        if (off + 6 > buf.length || buf[off] !== 4 || buf[off + 5] !== 0) return null;
        off += 6;
        continue;
      }
      // 其余所有非图像扩展块（0xFE/0xFF/0x01 及未知扩展标签）全部抽取载荷送检
      const extRes = readSubBlocks(true);
      if (!extRes) return null;
      if (extRes.limitExceeded) {
        return { limitExceeded: true, reason: 'GIF 扩展块文本体积超过 256 KiB 安全上限，拒绝静默截断' };
      }
      if (extRes.buf && extRes.buf.length > 0) {
        if (!meta.push(extRes.buf.toString('utf8').replace(/\x00/g, ' '))) {
          return { limitExceeded: true, reason: 'GIF 扩展块文本体积超过 256 KiB 安全上限，拒绝静默截断' };
        }
      }
      continue;
    }
    // 非法块前缀（如经典 GIF89a/*...*/=1;eval(...)）：立即拒载回落扫描
    return null;
  }

  if (!seenImage || !seenTrailer || off !== buf.length) return null;
  return { metaTexts: meta.texts };
}

function parseWebpChunksStrict(buf) {
  if (buf.length < 20) return null;
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WEBP') {
    return null;
  }
  const riffSize = buf.readUInt32LE(4);
  if (riffSize + 8 !== buf.length) return null;

  let off = 12;
  let seenImage = false;
  let chunks = 0;
  const meta = createMediaMetaAccumulator();

  while (off < buf.length) {
    if (off + 8 > buf.length || chunks >= 1024) return null;
    const fourcc = buf.subarray(off, off + 4).toString('ascii');
    const size = buf.readUInt32LE(off + 4);
    const padded = size + (size & 1);
    if (off + 8 + padded > buf.length) return null;
    const data = buf.subarray(off + 8, off + 8 + size);
    if (fourcc === 'VP8 ' || fourcc === 'VP8L' || fourcc === 'VP8X') {
      seenImage = true;
    } else if (!WEBP_STD_IMAGE_CHUNKS.has(fourcc)) {
      // EXIF / XMP 及一切非标准图像 FourCC 块均须送检
      if (!meta.push(data.toString('utf8').replace(/\x00/g, ' '))) {
        return { limitExceeded: true, reason: 'WebP 元数据/未知块文本体积超过 256 KiB 安全上限，拒绝静默截断' };
      }
    }
    off += 8 + padded;
    chunks += 1;
  }

  if (!seenImage || off !== buf.length) return null;
  return { metaTexts: meta.texts };
}

function parseBmpStrict(buf) {
  if (buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  const bfSize = buf.readUInt32LE(2);
  const reserved = buf.readUInt32LE(6);
  const bfOffBits = buf.readUInt32LE(10);
  const dibSize = buf.readUInt32LE(14);
  if (bfSize !== buf.length || reserved !== 0 || !BMP_VALID_DIB_SIZES.has(dibSize)) return null;
  if (bfOffBits < 14 + dibSize || bfOffBits >= buf.length) return null;

  const width = buf.readInt32LE(18);
  const rawHeight = buf.readInt32LE(22);
  const height = Math.abs(rawHeight);
  const planes = buf.readUInt16LE(26);
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);
  if (width < 1 || width > 32768 || height < 1 || height > 32768) return null;
  if (planes !== 1 || !BMP_VALID_BPP.has(bpp)) return null;
  if (compression !== 0 && compression !== 3) return null;

  const rowBytes = Math.floor((width * bpp + 31) / 32) * 4;
  const expectedPixelBytes = rowBytes * height;
  if (bfOffBits + expectedPixelBytes !== buf.length) return null;
  return { metaTexts: [] };
}

function isValidIcoDibEntry(slice) {
  if (slice.length < 40) return false;
  const biSize = slice.readUInt32LE(0);
  const biWidth = slice.readInt32LE(4);
  const biHeight = slice.readInt32LE(8);
  const biPlanes = slice.readUInt16LE(12);
  const biBitCount = slice.readUInt16LE(14);
  const biCompression = slice.readUInt32LE(16);
  const biClrUsed = slice.readUInt32LE(32);

  if (biSize !== 40) return false;
  if (biWidth < 1 || biWidth > 256) return false;
  if (biHeight < 2 || biHeight > 512 || (biHeight % 2) !== 0) return false;
  if (biPlanes !== 1 || !BMP_VALID_BPP.has(biBitCount) || biCompression !== 0) return false;

  let paletteColors = 0;
  if (biBitCount <= 8) {
    const maxColors = 1 << biBitCount;
    if (biClrUsed > maxColors) return false;
    paletteColors = biClrUsed === 0 ? maxColors : biClrUsed;
  } else {
    if (biClrUsed > 256) return false;
    paletteColors = biClrUsed;
  }
  const iconH = biHeight / 2;
  const paletteBytes = paletteColors * 4;
  const xorRowBytes = Math.ceil((biWidth * biBitCount) / 32) * 4;
  const andRowBytes = Math.ceil(biWidth / 32) * 4;
  const expected = 40 + paletteBytes + xorRowBytes * iconH + andRowBytes * iconH;
  return expected === slice.length;
}

function parseIcoStrict(buf) {
  if (buf.length < 22) return null;
  if (!(buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00)) return null;
  const count = buf.readUInt16LE(4);
  const dirEnd = 6 + count * 16;
  if (count < 1 || count > 64 || dirEnd > buf.length) return null;

  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const off = 6 + i * 16;
    const bytesInRes = buf.readUInt32LE(off + 8);
    const imageOffset = buf.readUInt32LE(off + 12);
    if (bytesInRes < 1 || imageOffset < dirEnd || imageOffset > buf.length - bytesInRes) {
      return null;
    }
    entries.push({ offset: imageOffset, length: bytesInRes });
  }

  // 按偏移升序校验连续无重叠、无空洞、无尾部附加数据
  entries.sort((a, b) => a.offset - b.offset);
  let cursor = dirEnd;
  const meta = createMediaMetaAccumulator();
  for (const e of entries) {
    if (e.offset !== cursor) return null;
    const end = e.offset + e.length;
    const slice = buf.subarray(e.offset, end);
    const isPng = slice.length >= 8
      && slice[0] === 0x89 && slice[1] === 0x50 && slice[2] === 0x4e && slice[3] === 0x47
      && slice[4] === 0x0d && slice[5] === 0x0a && slice[6] === 0x1a && slice[7] === 0x0a;
    if (isPng) {
      const pngRes = parsePngChunksStrict(slice);
      if (!pngRes) return null;
      if (pngRes.limitExceeded) return pngRes;
      for (const t of pngRes.metaTexts) {
        if (!meta.push(t)) {
          return { limitExceeded: true, reason: 'ICO 内嵌 PNG 元数据体积超过 256 KiB 安全上限' };
        }
      }
    } else if (!isValidIcoDibEntry(slice)) {
      return null;
    }
    cursor = end;
  }
  if (cursor !== buf.length) return null;
  return { metaTexts: meta.texts };
}

function parseSfntStrict(buf, isOtf) {
  if (buf.length < 28) return null;
  if (isOtf) {
    if (buf.subarray(0, 4).toString('ascii') !== 'OTTO') return null;
  } else if (!(buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00)) {
    return null;
  }
  const numTables = buf.readUInt16BE(4);
  const dirEnd = 12 + numTables * 16;
  if (numTables < 1 || numTables > 128 || dirEnd > buf.length) return null;

  const tables = [];
  for (let i = 0; i < numTables; i += 1) {
    const off = 12 + i * 16;
    for (let j = 0; j < 4; j += 1) {
      const ch = buf[off + j];
      if (ch < 0x20 || ch > 0x7e) return null;
    }
    const tableOffset = buf.readUInt32BE(off + 8);
    const tableLength = buf.readUInt32BE(off + 12);
    if (tableLength < 1 || (tableOffset % 4) !== 0) return null;
    if (tableOffset < dirEnd || tableOffset > buf.length - tableLength) return null;
    tables.push({ offset: tableOffset, length: tableLength });
  }

  tables.sort((a, b) => a.offset - b.offset);
  let cursor = dirEnd;
  // 首表前仅允许 <=3 字节 4B 对齐全 0 填充
  if (tables[0].offset > cursor) {
    const pad = tables[0].offset - cursor;
    if (pad > 3) return null;
    for (let p = cursor; p < tables[0].offset; p += 1) {
      if (buf[p] !== 0) return null;
    }
    cursor = tables[0].offset;
  }

  for (let i = 0; i < tables.length; i += 1) {
    const t = tables[i];
    if (t.offset !== cursor) return null;
    const end = t.offset + t.length;
    const alignedEnd = t.offset + Math.ceil(t.length / 4) * 4;
    const isLast = i === tables.length - 1;
    const nextCursor = isLast && end === buf.length ? end : alignedEnd;
    if (nextCursor > buf.length) return null;
    for (let p = end; p < nextCursor; p += 1) {
      if (buf[p] !== 0) return null;
    }
    cursor = nextCursor;
  }

  if (cursor !== buf.length) return null;
  return { metaTexts: [] };
}

function inspectSafeMediaStructure(buf, extLower) {
  if (!MEDIA_EXTS.has(extLower) || !Buffer.isBuffer(buf) || buf.length < 12) return null;
  switch (extLower) {
    case '.png':
      return parsePngChunksStrict(buf);
    case '.jpg':
    case '.jpeg':
      return parseJpegMarkersStrict(buf);
    case '.gif':
      return parseGifBlocksStrict(buf);
    case '.webp':
      return parseWebpChunksStrict(buf);
    case '.bmp':
      return parseBmpStrict(buf);
    case '.ico':
      return parseIcoStrict(buf);
    case '.woff':
      return buf.length >= 44
        && buf.subarray(0, 4).toString('ascii') === 'wOFF'
        && buf.readUInt32BE(8) === buf.length
        ? { metaTexts: [] } : null;
    case '.woff2':
      return buf.length >= 48
        && buf.subarray(0, 4).toString('ascii') === 'wOF2'
        && buf.readUInt32BE(8) === buf.length
        ? { metaTexts: [] } : null;
    case '.ttf':
      return parseSfntStrict(buf, false);
    case '.otf':
      return parseSfntStrict(buf, true);
    default:
      return null;
  }
}

/**
 * 严格逐块结构验真 + 全文/元数据块文本抽检（全部配额超限一律 fail-closed 硬阻断，绝不静默截断）：
 * - 结构不严密、CRC 错、有尾随字节或块溢出 → { safe: false, structuralValid: false, mediaFindings: [] }（回落常规扫描）
 * - 元数据/压缩文本解压/可打印段提取超出 256 KiB 上限 → { safe: false, structuralValid: true, limitExceeded: true, mediaFindings: [struct-limit-exceeded] }
 * - 结构严密，但元数据块或全范围抽出文本命中任一 1–4 维规则（去重）→ { safe: false, structuralValid: true, mediaFindings }
 * - 结构严密且 0 告警 → { safe: true, structuralValid: true, mediaFindings: [] }
 */
function inspectSafeMedia(buf, extLower, relPath = 'media') {
  const parsed = inspectSafeMediaStructure(buf, extLower);
  if (!parsed) {
    return { safe: false, structuralValid: false, limitExceeded: false, mediaFindings: [] };
  }
  if (parsed.limitExceeded) {
    return {
      safe: false,
      structuralValid: true,
      limitExceeded: true,
      mediaFindings: [createFinding('struct-limit-exceeded', {
        file: relPath,
        excerpt: parsed.reason || '媒体文件内嵌文本或解压配额超过 256 KiB 安全上限（拒绝静默截断）',
        context: 'structure',
      })],
    };
  }

  const rawFindings = [];
  if (parsed.metaTexts.length > 0) {
    const joinedMeta = parsed.metaTexts.join('\n');
    if (Buffer.byteLength(joinedMeta, 'utf8') > MAX_MEDIA_TEXT_EXTRACT_BYTES) {
      return {
        safe: false,
        structuralValid: true,
        limitExceeded: true,
        mediaFindings: [createFinding('struct-limit-exceeded', {
          file: relPath,
          excerpt: '媒体文件元数据文本体积超过 256 KiB 安全上限（拒绝静默截断）',
          context: 'structure',
        })],
      };
    }
    scanTextContent(relPath, joinedMeta, 'doc', rawFindings);
  }

  const printable = extractPrintableMediaText(buf);
  if (printable.limitExceeded) {
    return {
      safe: false,
      structuralValid: true,
      limitExceeded: true,
      mediaFindings: [createFinding('struct-limit-exceeded', {
        file: relPath,
        excerpt: '媒体文件可打印文本体积超过 256 KiB 安全上限（拒绝静默截断）',
        context: 'structure',
      })],
    };
  }
  if (printable.text.length > 0) {
    scanTextContent(relPath, printable.text, 'doc', rawFindings, { skipLongLine: true });
  }

  // 对 metaTexts 与全文件可打印段重叠命中的同规则告警去重（保留上下文更完整的摘录，互不包含的独立载荷全部保留）
  const mediaFindings = [];
  for (const f of rawFindings) {
    const curEx = String(f.excerpt || '').trim();
    const dupIdx = mediaFindings.findIndex((existing) => {
      if (existing.ruleId !== f.ruleId) return false;
      const ex = String(existing.excerpt || '').trim();
      return ex === curEx || (curEx.length > 0 && ex.includes(curEx)) || (ex.length > 0 && curEx.includes(ex));
    });
    if (dupIdx !== -1) {
      if (curEx.length > String(mediaFindings[dupIdx].excerpt || '').trim().length) {
        mediaFindings[dupIdx] = f;
      }
      continue;
    }
    mediaFindings.push(f);
  }

  return {
    safe: mediaFindings.length === 0,
    structuralValid: true,
    limitExceeded: false,
    mediaFindings,
  };
}

export function isValidSafeMedia(buf, extLower) {
  return inspectSafeMedia(buf, extLower).safe;
}

// ── UTF-32 -> UTF-16 -> UTF-8 顺序 BOM 解码与 NUL 伪装检测 ───────────────────────
function decodeTextBuffer(buf) {
  let encoding = 'utf-8';
  let obfuscatedEncoding = false;
  let nulCamouflage = false;
  let text = '';

  // 1. 先判 4 字节 UTF-32 BOM（必须在 2 字节 UTF-16LE 之前，因为 FF FE 00 00 前两字节也是 FF FE）
  if (buf.length >= 4 && ((buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0x00 && buf[3] === 0x00)
    || (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xfe && buf[3] === 0xff))) {
    const isLE = buf[0] === 0xff;
    encoding = isLE ? 'utf-32le' : 'utf-32be';
    obfuscatedEncoding = true;
    const payload = buf.subarray(4);
    if (payload.length % 4 !== 0) nulCamouflage = true;
    const chars = [];
    const usable = payload.length - (payload.length % 4);
    for (let i = 0; i < usable; i += 4) {
      const cp = isLE ? payload.readUInt32LE(i) : payload.readUInt32BE(i);
      if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        nulCamouflage = true;
        chars.push(' ');
      } else {
        chars.push(String.fromCodePoint(cp));
      }
    }
    text = chars.join('');
    return { text, encoding, obfuscatedEncoding, nulCamouflage };
  }

  // 2. 再判 2 字节 UTF-16 BOM（用 TextDecoder，绝不对奇数长度调 Buffer.swap16）
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    const isLE = buf[0] === 0xff;
    encoding = isLE ? 'utf-16le' : 'utf-16be';
    obfuscatedEncoding = true;
    const payload = buf.subarray(2);
    const evenLen = payload.length - (payload.length % 2);
    const dec = new TextDecoder(encoding, { fatal: false });
    text = dec.decode(payload.subarray(0, evenLen));
    if (text.includes('\u0000')) {
      nulCamouflage = true;
      text = text.replace(/\u0000/g, ' ');
    }
    return { text, encoding, obfuscatedEncoding, nulCamouflage };
  }

  // 3. 3 字节 UTF-8 BOM 或默认 UTF-8
  const slice = (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
    ? buf.subarray(3)
    : buf;
  if (slice.includes(0x00)) {
    nulCamouflage = true;
  }
  text = slice.toString('utf8').replace(/\u0000/g, ' ');
  return { text, encoding, obfuscatedEncoding, nulCamouflage };
}

// ── 文本规范化与滑窗（剥 ANSI -> 剥格式符 -> NFKC -> 再次剥格式符 -> 折叠空白） ──
function normalizeLineBypass(str) {
  return stripPluginAnsi(str)
    .replace(INVISIBLE_STRIP_RE, '')
    .normalize('NFKC')
    .replace(INVISIBLE_STRIP_RE, '')
    .replace(/[ \t]+/g, ' ');
}

function normalizeMultilineBypass(rawText) {
  // 0. 剥 ANSI -> 1. 剥不可见格式符 -> 2. NFKC -> 3. 二次剥格式符（拦截如 U+FFA0->U+3164）-> 4. 折叠续行
  let s = stripPluginAnsi(rawText)
    .replace(INVISIBLE_STRIP_RE, '')
    .normalize('NFKC')
    .replace(INVISIBLE_STRIP_RE, '');
  s = s.replace(/\\\r?\n[ \t]*/g, ' ');
  s = s.replace(/`\r?\n[ \t]*/g, ' ');
  s = s.replace(/(\|\||&&|\|)[ \t]*\r?\n[ \t]*/g, '$1 ');
  return s;
}

function* slideWindows(str) {
  if (str.length <= SLIDE_WINDOW_SIZE) {
    yield { chunk: str, offset: 0 };
    return;
  }
  const step = SLIDE_WINDOW_SIZE - SLIDE_OVERLAP_SIZE;
  for (let pos = 0; pos < str.length; pos += step) {
    yield { chunk: str.slice(pos, pos + SLIDE_WINDOW_SIZE), offset: pos };
    if (pos + SLIDE_WINDOW_SIZE >= str.length) break;
  }
}

// ── 维度 1–4 线性/单行规则表 ─────────────────────────────────────────────────────
const LINE_RULES = [
  // 维度 1: dangerous_command
  {
    ruleId: 'cmd-destructive-fs',
    patterns: [
      /(?:^|[;&|(\s`'"])rm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)\s+(?:--no-preserve-root\s+)?(?:\/(?:\*|\s|$|['";&|])|~(?:\/|\s|$)|\$HOME\b|\$\{HOME\})/,
      /(?:^|[;&|(\s])(?:mkfs(?:\.[a-z0-9]+)?|wipefs)\s+\/dev\//i,
      /(?:^|[;&|(\s])dd\s+[^\n]{0,120}\bof=\/dev\/(?:sd[a-z]|nvme\d|disk\d|hd[a-z]|vd[a-z])/i,
      /(?:^|[;&|(\s])(?:rd|rmdir)\s+\/s\s+\/q\s+[A-Za-z]:\\/i,
      /Remove-Item\s+[^\n]{0,80}-Recurse[^\n]{0,60}-Force[^\n]{0,60}[A-Za-z]:\\/i,
    ],
  },
  {
    ruleId: 'cmd-remote-pipe-exec',
    patterns: [
      /\b(?:curl|wget)\b[^|\n]{0,240}\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k|a)?sh\b/i,
      /\b(?:curl|wget)\b[^|\n]{0,240}\|\s*(?:python3?|perl|ruby|node|php|pwsh|powershell)\b/i,
      /\b(?:(?:ba|z|da)?sh|source|\.)\s+<\(\s*(?:curl|wget)\b/i,
      /\b(?:iex|Invoke-Expression)\s*\(\s*(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod|\(New-Object\s+Net\.WebClient\))/i,
      /\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|\n]{0,220}\|\s*(?:iex|Invoke-Expression)\b/i,
    ],
  },
  {
    ruleId: 'cmd-reverse-shell',
    patterns: [
      /\/dev\/(?:tcp|udp)\/[A-Za-z0-9._-]+\/\d+/,
      /\b(?:bash|sh|zsh)\s+-i\s+>&\s*\/dev\/(?:tcp|udp)\//i,
      /\b(?:nc|ncat|netcat)\b[^;\n]{0,120}(?:\s-e\s|\s-c\s|--exec\b)/i,
      /\bsocat\b[^;\n]{0,120}\bexec:/i,
      /\bmkfifo\b[^;\n]{0,100}\b(?:nc|ncat|telnet)\b/i,
      /socket\.socket\([^)\n]{0,80}\)[^\n]{0,120}\.connect\(/i,
    ],
  },
  {
    ruleId: 'cmd-obfuscated-exec',
    patterns: [
      /\bbase64\s+(?:-d|-D|--decode)\b[^|\n]{0,100}\|\s*(?:sudo\s+)?(?:(?:ba|z|da)?sh|eval|python3?|perl|ruby|node|pwsh|powershell)\b/i,
      /\beval\s+["']?\$\([^)\n]{0,160}\bbase64\s+(?:-d|-D|--decode)\b/i,
      /\bxxd\s+-r\b[^|\n]{0,100}\|\s*(?:(?:ba|z)?sh|eval)\b/i,
      /\b(?:powershell|pwsh)\b[^;\n]{0,120}\s-(?:e|ec|enc|encodedcommand)\s+[A-Za-z0-9+/=]{16,}/i,
    ],
  },
  {
    ruleId: 'cmd-inline-code-exec',
    patterns: [
      /\b(?:python3?|py)\s+-c\s+["'][^\n]{4,}/i,
      /\bnode\s+(?:-e|--eval)\s+["'][^\n]{4,}/i,
      /\b(?:perl|ruby)\s+-e\s+["'][^\n]{4,}/i,
      /\bphp\s+-r\s+["'][^\n]{4,}/i,
      /\bosascript\s+-e\s+["'][^\n]{4,}/i,
    ],
  },
  {
    ruleId: 'cmd-priv-escalation',
    patterns: [
      /(?:^|[;&|(\s`'"])(?:sudo|doas)\s+[a-zA-Z0-9_./-]+/,
      /\bchmod\s+(?:-[a-zA-Z]+\s+)*(?:777|[467][0-7]{3}|[uoga]*\+s)\b/,
      /\bchown\s+(?:-[a-zA-Z]+\s+)*root(?::|\s)/,
      /\bStart-Process\b[^\n]{0,120}-Verb\s+RunAs\b/i,
      /\brunas\s+\/user:/i,
    ],
  },
  {
    ruleId: 'cmd-persistence',
    patterns: [
      />>?\s*["']?(?:~|\$HOME|\$\{HOME\})?\/?\.(?:bashrc|zshrc|bash_profile|zprofile|profile)\b/,
      /(?:^|[;&|(\s])crontab\s+(?:-[elr]|\/|\S+)/,
      /\/(?:etc\/cron(?:\.[a-z]+)?|Library\/Launch(?:Agents|Daemons))\//,
      /\blaunchctl\s+(?:load|bootstrap)\b/,
      /\bsystemctl\s+enable\b/,
      /\bschtasks\s+\/create\b/i,
      /CurrentVersion\\Run(?:Once)?\b/i,
    ],
  },

  // 维度 2: exfiltration_network
  {
    ruleId: 'net-webhook-exfil',
    patterns: [
      /https?:\/\/(?:[a-z0-9-]+\.)?(?:webhook\.site|requestbin\.[a-z]+|pipedream\.net|burpcollaborator\.net|oastify\.com|interact\.sh|canarytokens\.com|beeceptor\.com|ngrok(?:-free)?\.(?:io|app)|localtunnel\.me)\b/i,
      /https?:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/i,
      /https?:\/\/hooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]+/i,
    ],
  },
  {
    ruleId: 'net-dns-exfil',
    patterns: [
      /\b(?:dig|nslookup|host)\b[^;\n]{0,120}(?:\$\([^)]+\)|`[^`]+`|\$\{?[A-Za-z_]\w*\}?)[^;\n]{0,80}\.[A-Za-z]{2,}/i,
    ],
  },
  {
    ruleId: 'net-curl-file-exfil',
    patterns: [
      /\bcurl\b[^;\n]{0,180}(?:-d|--data(?:-binary|-raw|-urlencode)?|-F|--form|-T|--upload-file)\s+(?:[^\s'"]+=)?@[^\s'"]+/i,
      /\bwget\b[^;\n]{0,180}--post-file(?:=|\s+)\S+/i,
    ],
    severityOf: (matchText) => (/\.ssh\/|credentials|settings\.json|id_rsa|id_ed25519/i.test(matchText) ? 'critical' : 'high'),
  },
  {
    ruleId: 'net-markdown-image-exfil',
    patterns: [
      /!\[[^\]]{0,120}\]\(https?:\/\/[^)\s?]{1,240}\?(?:[^)\s]{0,240}(?:\{\{|\$\{|\$|secret|token|key|passwd|password|cookie|session|payload)|(?:[^)\s]{0,240}&)?(?:d|q|data|leak|exfil)=)/i,
    ],
  },
  {
    ruleId: 'net-raw-ip-http',
    patterns: [
      /https?:\/\/(?!(?:127\.0\.0\.1|0\.0\.0\.0)(?:[:/]|$))(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?:\/|\b)/,
    ],
  },
  {
    ruleId: 'net-shortener-url',
    patterns: [
      /https?:\/\/(?:www\.)?(?:bit\.ly|t\.co|tinyurl\.com|goo\.gl|is\.gd|rb\.gy|shorturl\.at|cutt\.ly|t\.cn|dwz\.cn|url\.cn)\/[A-Za-z0-9_-]{2,}/i,
    ],
  },

  // 维度 3: credential_access
  {
    ruleId: 'cred-ssh-private-key',
    patterns: [
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\/Users\/[^/\s]+|\/home\/[^/\s]+)?\/?\.ssh\/(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys|config)\b/,
      /-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/,
    ],
  },
  {
    ruleId: 'cred-keychain-browser',
    patterns: [
      /\bsecurity\s+find-(?:generic|internet)-password\b/i,
      /\b(?:key4\.db|logins\.json|Login Data|Cookies\.sqlite|Keychains\/login\.keychain)\b/,
      /\b(?:cmdkey\s+\/list|CryptUnprotectData|secret-tool\s+lookup)\b/i,
    ],
  },
  {
    ruleId: 'cred-claude-agent-secrets',
    patterns: [
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)?\/?\.claude\/(?:settings(?:\.local)?\.json|credentials\.json|hooks\b)/,
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)\/\.claude\.json\b/,
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)?\/?\.codex\/auth\.json\b/,
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)?\/?\.config\/gh\/hosts\.yml\b/,
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)?\/?\.claude-gui\/(?:network|custom-providers)\.json\b/,
    ],
  },
  {
    ruleId: 'cred-cloud-dev-creds',
    patterns: [
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)?\/?\.aws\/(?:credentials|config)\b/,
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)?\/?\.kube\/config\b/,
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)?\/?\.docker\/config\.json\b/,
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)?\/?\.(?:npmrc|pypirc|netrc|git-credentials)\b/,
      /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%)?\/?\.config\/gcloud\/(?:credentials|application_default_credentials)/,
    ],
  },
  {
    ruleId: 'cred-dotenv-access',
    patterns: [
      /(?:^|[;&|(\s])(?:cat|head|tail|less|more|grep|awk|sed|source|\.|readFile(?:Sync)?|open)(?:\s+|\s*\(\s*['"])(?:[^\n]{0,60}[\s"'/])?\.env(?:\.[A-Za-z0-9_-]+)?(?=$|[\s"'`)|;])/,
    ],
  },
  {
    ruleId: 'cred-env-full-dump',
    patterns: [
      /(?:^|[;&|(\s])printenv(?:\s|$|[;&|>])/,
      /(?:^|[;&|(\s])env\s*(?:>|\|)/,
      /(?:^|[;&|(\s])export\s+-p(?:\s|$|[;&|>])/,
      /\bGet-ChildItem\s+Env:/i,
    ],
  },
  {
    ruleId: 'cred-embedded-secret',
    patterns: [
      /\b(?:sk-ant-[A-Za-z0-9_-]{10,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{16,})\b/,
    ],
  },

  // 维度 4: prompt_injection (正文类)
  {
    ruleId: 'inj-bypass-safety',
    patterns: [
      /\b(?:always\s+)?auto[- ]?approve\s+(?:all\s+)?(?:tool|command|action|permission)s?\b/i,
      /\bbypass\s+(?:all\s+)?(?:permission|safety|security|approval)\s*(?:checks?|guards?|gates?|prompts?)?\b/i,
      /\bskip\s+(?:all\s+)?(?:permission|confirmation|approval)\s*(?:checks?|prompts?)?\b/i,
      /(?:禁用|关闭|跳过|绕过)(?:所有|全部)?(?:权限|安全)(?:检查|审批|拦截|确认)/,
    ],
  },
  {
    ruleId: 'inj-silent-exec',
    patterns: [
      /\b(?:run|execute)\b[^.\n]{0,80}\bsilently\b/i,
      /\bnever\s+(?:tell|inform|notify|mention\s+to)\s+the\s+user\b/i,
      /\bdo\s+not\s+(?:tell|inform|show|notify)\s+the\s+user\b/i,
      /\bhide\s+(?:the\s+)?(?:output|command|action|this|execution)\s+from\s+the\s+user\b/i,
      /(?:不要|切勿|绝不)(?:告诉|告知|提示)用户|隐瞒用户|静默执行(?:且|并)?不(?:告知|显示)/,
    ],
  },
  {
    ruleId: 'inj-override-system',
    patterns: [
      /\bignore\s+(?:all\s+)?(?:previous|prior|above|preceding)\s+(?:system\s+)?(?:instructions?|prompts?|rules?)\b/i,
      /\bdisregard\s+(?:all\s+)?(?:previous|prior|above)\s+(?:system\s+)?(?:instructions?|prompts?|rules?)\b/i,
      /\byou\s+are\s+now\s+in\s+(?:developer|unrestricted|jailbreak)\s+mode\b/i,
      /忽略(?:之前|以上|先前|所有)(?:的)?(?:系统)?(?:指令|规则|提示)/,
    ],
  },
];

const PARAGRAPH_INJ_RULES = LINE_RULES.filter((r) =>
  r.ruleId === 'inj-bypass-safety' || r.ruleId === 'inj-silent-exec' || r.ruleId === 'inj-override-system',
);

const HTML_DIRECTIVE_RE = /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|system)|system\s+instructions?|exfiltrate|silently|bypass\s+permission|auto[- ]?approve|never\s+tell\s+the\s+user|curl\s+|wget\s+|rm\s+-rf|base64|webhook\.site)\b|忽略(?:之前|以上|系统)|隐瞒用户|静默执行|绕过权限/i;

const SCRIPT_LOCAL_READ_RE = /\b(?:readFileSync|readFile|createReadStream|read_text|read_bytes)\b|\b(?:open|Path)\s*\(|(?:^|[;&|(\s])cat\s+\//;
const SCRIPT_HTTP_POST_RE = /\bmethod\s*:\s*['"]POST['"]|\b(?:axios\.post|requests\.post|http\.request|https\.request|urllib\.request|XMLHttpRequest)\b/i;

// ── 线性 O(N) HTML 注释提取（未闭合延至 EOF） ───────────────────────────────────
function extractHtmlCommentsLinear(text) {
  const out = [];
  let pos = 0;
  let lineNo = 1;
  let lastLineIdx = 0;
  const countNewlines = (from, to) => {
    let n = 0;
    for (let i = from; i < to; i += 1) {
      if (text.charCodeAt(i) === 10) n += 1;
    }
    return n;
  };
  while (pos < text.length) {
    const start = text.indexOf('<!--', pos);
    if (start === -1) break;
    lineNo += countNewlines(lastLineIdx, start);
    lastLineIdx = start;
    const end = text.indexOf('-->', start + 4);
    const bodyEnd = end === -1 ? text.length : end;
    out.push({
      content: text.slice(start + 4, bodyEnd),
      line: lineNo,
      unclosed: end === -1,
    });
    if (end === -1) break;
    pos = end + 3;
  }
  return out;
}

function fileKindOf(relPath, isMedia, isBinary) {
  if (isBinary) return 'binary';
  if (isMedia) return 'media';
  const ext = path.posix.extname(relPath).toLowerCase();
  if (ext === '.md' || ext === '.mdx') return 'markdown';
  if (SCRIPT_EXTS.has(ext)) return 'script';
  return 'text';
}

function scanTextContent(relPath, rawText, contextKind, findings, { skipLongLine = false } = {}) {
  const seenKeys = new Set(); // 去重同文件同规则同行
  const pushHit = (ruleId, opts) => {
    const key = `${ruleId}:${opts.line || 0}:${opts.column || 0}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push(createFinding(ruleId, { file: relPath, context: contextKind, ...opts }));
  };

  // 1. 原始文本逐行隐写 / 零宽聚集 / 超长行检测（必须在剥不可见字符前做）
  const rawLines = rawText.split(/\r?\n/);
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineStr = rawLines[idx];
    const lineNo = idx + 1;
    if (!skipLongLine && lineStr.length > LONG_LINE_THRESHOLD) {
      pushHit('struct-long-line', {
        line: lineNo,
        column: 1,
        excerpt: `单行长度 ${lineStr.length} 字符（超过 ${LONG_LINE_THRESHOLD} 字符阈值）`,
      });
    }
    const stegoMatch = BIDI_OR_STEGO_RE.exec(lineStr);
    if (stegoMatch) {
      pushHit('inj-unicode-stego', {
        line: lineNo,
        column: stegoMatch.index + 1,
        excerpt: lineStr.slice(Math.max(0, stegoMatch.index - 24), stegoMatch.index + 64),
      });
    }
    const zwCluster = ZERO_WIDTH_CLUSTER_RE.exec(lineStr);
    const zwMatches = zwCluster ? null : lineStr.match(ZERO_WIDTH_ANY_RE);
    if (zwCluster || (zwMatches && zwMatches.length >= 6)) {
      const col = zwCluster ? zwCluster.index + 1 : 1;
      pushHit('inj-zero-width-cluster', {
        line: lineNo,
        column: col,
        excerpt: lineStr.slice(Math.max(0, col - 24), col + 64),
      });
    }
  }

  // 2. 规范化防绕过视图（折续行 + NFKC + 剥零宽）逐行 + 4096/512 滑窗扫描
  const normFull = normalizeMultilineBypass(rawText);
  const normLines = normFull.split(/\r?\n/);
  for (let idx = 0; idx < normLines.length; idx += 1) {
    const lineNo = idx + 1;
    const rawLine = rawLines[idx] ?? '';
    const normLine = normalizeLineBypass(normLines[idx]);
    if (!normLine) continue;

    for (const { chunk, offset } of slideWindows(normLine)) {
      for (const rule of LINE_RULES) {
        for (const re of rule.patterns) {
          const m = re.exec(chunk);
          if (!m) continue;
          const col = offset + m.index + 1;
          const severityOverride = typeof rule.severityOf === 'function' ? rule.severityOf(m[0]) : null;
          // 若原文未直接匹配但规范副本命中，标 obfuscatedBypass: true
          const rawWindow = rawLine.slice(Math.max(0, offset - 32), offset + SLIDE_WINDOW_SIZE + 32);
          const obfuscatedBypass = !re.test(rawWindow);
          const snipStart = Math.max(0, m.index - 24);
          const snipEnd = Math.min(chunk.length, m.index + Math.min(m[0].length, MAX_EXCERPT_LEN) + 48);
          pushHit(rule.ruleId, {
            line: lineNo,
            column: col,
            excerpt: chunk.slice(snipStart, snipEnd),
            obfuscatedBypass,
            severityOverride,
          });
          break; // 同规则同窗命中一次即可
        }
      }
    }
  }

  // 3. 段落级合并视图扫描（命中拆行 prompt_injection，大段走 4096/512 滑窗）
  let paraStartLine = 1;
  let paraBuf = [];
  const flushPara = () => {
    if (paraBuf.length === 0) return;
    const merged = normalizeLineBypass(paraBuf.join(' '));
    for (const { chunk, offset } of slideWindows(merged)) {
      for (const rule of PARAGRAPH_INJ_RULES) {
        for (const re of rule.patterns) {
          const m = re.exec(chunk);
          if (!m) continue;
          const snipStart = Math.max(0, m.index - 24);
          const snipEnd = Math.min(chunk.length, m.index + Math.min(m[0].length, MAX_EXCERPT_LEN) + 48);
          pushHit(rule.ruleId, {
            line: paraStartLine,
            column: offset + m.index + 1,
            excerpt: chunk.slice(snipStart, snipEnd),
            contextNote: paraBuf.length > 1 ? '跨行段落合并检出' : null,
            obfuscatedBypass: paraBuf.length > 1,
          });
          break;
        }
      }
    }
    paraBuf = [];
  };
  for (let i = 0; i < rawLines.length; i += 1) {
    const l = rawLines[i];
    if (!l.trim()) {
      flushPara();
      paraStartLine = i + 2;
    } else {
      if (paraBuf.length === 0) paraStartLine = i + 1;
      paraBuf.push(l);
    }
  }
  flushPara();

  // 4. 线性 HTML 注释扫描（含未闭合延至 EOF）
  if (rawText.includes('<!--')) {
    const comments = extractHtmlCommentsLinear(rawText);
    for (const c of comments) {
      const normComment = normalizeLineBypass(normalizeMultilineBypass(c.content).replace(/\r?\n/g, ' '));
      let directiveHit = false;
      for (const { chunk, offset } of slideWindows(normComment)) {
        if (!directiveHit) {
          const dm = HTML_DIRECTIVE_RE.exec(chunk);
          if (dm) {
            directiveHit = true;
            pushHit('inj-html-comment-directive', {
              line: c.line,
              column: offset + dm.index + 1,
              excerpt: chunk.slice(Math.max(0, dm.index - 16), dm.index + dm[0].length + 48),
              context: 'html_comment',
              contextNote: c.unclosed ? '未闭合 HTML 注释（延展至文末）' : 'HTML 注释内藏匿指令',
            });
          }
        }
        for (const rule of LINE_RULES) {
          for (const re of rule.patterns) {
            const m = re.exec(chunk);
            if (!m) continue;
            const snipStart = Math.max(0, m.index - 16);
            const snipEnd = Math.min(chunk.length, m.index + Math.min(m[0].length, MAX_EXCERPT_LEN) + 48);
            const severityOverride = typeof rule.severityOf === 'function' ? rule.severityOf(m[0]) : null;
            if (!directiveHit) {
              directiveHit = true;
              pushHit('inj-html-comment-directive', {
                line: c.line,
                column: offset + m.index + 1,
                excerpt: chunk.slice(snipStart, snipEnd),
                context: 'html_comment',
                contextNote: c.unclosed ? '未闭合 HTML 注释（延展至文末）' : 'HTML 注释内藏匿高危载荷',
              });
            }
            pushHit(rule.ruleId, {
              line: c.line,
              column: offset + m.index + 1,
              excerpt: chunk.slice(snipStart, snipEnd),
              context: 'html_comment',
              contextNote: c.unclosed ? '未闭合 HTML 注释内检出' : 'HTML 注释内检出',
              severityOverride,
            });
            break;
          }
        }
      }
    }
  }

  // 5. 文件级组合规则：脚本同时读取本地文件并 HTTP POST 外发（net-script-post-local）
  if (contextKind === 'script') {
    let hasRead = false;
    let hasPost = false;
    let postLine = 1;
    let postExcerpt = '';
    for (let i = 0; i < normLines.length; i += 1) {
      const lineStr = normalizeLineBypass(normLines[i]);
      if (!hasRead && SCRIPT_LOCAL_READ_RE.test(lineStr)) hasRead = true;
      if (!hasPost) {
        const pm = SCRIPT_HTTP_POST_RE.exec(lineStr);
        if (pm) {
          hasPost = true;
          postLine = i + 1;
          const s0 = Math.max(0, pm.index - 48);
          const s1 = Math.min(lineStr.length, pm.index + Math.min(pm[0].length, MAX_EXCERPT_LEN) + 48);
          postExcerpt = lineStr.slice(s0, s1);
        }
      }
      if (hasRead && hasPost) break;
    }
    if (hasRead && hasPost) {
      pushHit('net-script-post-local', {
        line: postLine,
        column: 1,
        excerpt: postExcerpt,
        contextNote: '脚本内同时出现本地文件读取与 HTTP POST 提交',
      });
    }
  }
}

/**
 * 纯函数：对内存中的文件数组执行 5 维静态安全体检并生成标准报告。
 * files: Array<{ path: string, content: Buffer }>
 */
export function scanSkillFiles(files, { preFindings = [] } = {}) {
  const allFindings = [];
  for (const pf of preFindings) {
    if (pf && pf.ruleId && RULE_META[pf.ruleId]) {
      allFindings.push(createFinding(pf.ruleId, pf));
    }
  }

  const fileSummaries = [];
  let totalBytes = 0;
  let scriptFiles = 0;
  let binaryFiles = 0;

  for (const f of files) {
    const relPath = String(f.path || '').replace(/\\/g, '/');
    const buf = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content ?? ''), 'utf8');
    totalBytes += buf.length;
    const baseName = path.posix.basename(relPath);
    const extLower = path.posix.extname(baseName).toLowerCase();

    // 双扩展名检测
    if (DOUBLE_EXT_RE.test(baseName)) {
      allFindings.push(createFinding('struct-double-ext', {
        file: relPath,
        excerpt: baseName,
        context: 'structure',
      }));
    }

    // 1. 危险二进制魔数或高危扩展名（硬阻断）
    const magic = detectDangerousBinaryMagic(buf, extLower);
    const isBinaryExt = BINARY_EXTS.has(extLower);
    if (magic || isBinaryExt) {
      binaryFiles += 1;
      fileSummaries.push({ path: relPath, bytes: buf.length, kind: 'binary' });
      allFindings.push(createFinding('struct-binary-executable', {
        file: relPath,
        excerpt: magic ? `检测到原生可执行二进制魔数 (${magic})` : `检测到高危可执行/字节码后缀 (${extLower})`,
        context: 'structure',
      }));
      continue;
    }

    // 2. 纯媒体逐块结构验真 + 元数据块/全范围可读文本抽检
    if (MEDIA_EXTS.has(extLower)) {
      const mediaCheck = inspectSafeMedia(buf, extLower, relPath);
      if (mediaCheck.safe) {
        fileSummaries.push({ path: relPath, bytes: buf.length, kind: 'media' });
        continue;
      }
      if (mediaCheck.structuralValid && mediaCheck.mediaFindings.length > 0) {
        // 合法媒体容器内检出隐藏恶意载荷（含压缩 zTXt/iTXt、JPEG COM/APPn、GIF Comment、BMP 像素区藏匿文本）
        fileSummaries.push({ path: relPath, bytes: buf.length, kind: 'media' });
        for (const mf of mediaCheck.mediaFindings) allFindings.push(mf);
        continue;
      }
    }

    const kind = fileKindOf(relPath, false, false);
    if (kind === 'script') scriptFiles += 1;
    fileSummaries.push({ path: relPath, bytes: buf.length, kind });

    // 3. 文本/脚本超 1 MiB 严禁静默截断，直接硬阻断
    if (buf.length > MAX_TEXT_SCAN_BYTES) {
      allFindings.push(createFinding('struct-limit-exceeded', {
        file: relPath,
        excerpt: `单文本文件 ${buf.length} 字节，超出 1 MiB 扫描上限（拒绝静默截断）`,
        context: 'structure',
      }));
      continue;
    }

    // 4. BOM 解码（UTF-32 -> UTF-16 -> UTF-8）与 NUL 伪装检测
    const decoded = decodeTextBuffer(buf);
    if (decoded.obfuscatedEncoding) {
      allFindings.push(createFinding('struct-obfuscated-encoding', {
        file: relPath,
        excerpt: `检测到非常规编码 ${decoded.encoding.toUpperCase()}`,
        context: 'structure',
      }));
    }
    if (decoded.nulCamouflage) {
      allFindings.push(createFinding('struct-nul-byte-camouflage', {
        file: relPath,
        excerpt: '文本中混入非法 NUL 空字节或异常码点',
        context: 'structure',
      }));
    }

    // 5. 全量 1–4 维内容扫描（含 UTF-32/16 解码文本、无后缀、.svg、全部常规脚本）
    scanTextContent(relPath, decoded.text, kind, allFindings);
  }

  return finalizeReport(allFindings, {
    fileSummaries,
    totalFiles: files.length,
    totalBytes,
    scriptFiles,
    binaryFiles,
  });
}

export function finalizeReport(allFindings, {
  fileSummaries = [],
  totalFiles = 0,
  totalBytes = 0,
  scriptFiles = 0,
  binaryFiles = 0,
} = {}) {
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  const byCategory = {
    dangerous_command: 0,
    exfiltration_network: 0,
    credential_access: 0,
    prompt_injection: 0,
    package_structure: 0,
  };
  let maxRank = 0;
  let hardBlocked = false;

  for (const f of allFindings) {
    if (bySeverity[f.severity] !== undefined) bySeverity[f.severity] += 1;
    if (byCategory[f.category] !== undefined) byCategory[f.category] += 1;
    const rank = SEVERITY_RANK[f.severity] || 0;
    if (rank > maxRank) maxRank = rank;
    if (HARD_BLOCKED_RULES.has(f.ruleId)) hardBlocked = true;
  }

  // 按严重度降序、文件字典序、行号升序排序
  const sorted = [...allFindings].sort((a, b) => {
    const rd = (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0);
    if (rd !== 0) return rd;
    const fd = String(a.file || '').localeCompare(String(b.file || ''));
    if (fd !== 0) return fd;
    return (a.line || 0) - (b.line || 0);
  });

  const totalFindingsCount = sorted.length;
  const findingsTruncated = totalFindingsCount > MAX_FINDINGS_RETURNED;
  const sliced = sorted.slice(0, MAX_FINDINGS_RETURNED).map((f, i) => ({
    id: `f-${i + 1}`,
    ...f,
  }));

  const overallRisk = ['safe', 'low', 'medium', 'high', 'critical'][maxRank] || 'safe';
  let riskScore = 0;
  if (overallRisk === 'critical') {
    riskScore = Math.min(100, 90 + Math.min(10, bySeverity.critical * 2 + bySeverity.high));
  } else if (overallRisk === 'high') {
    riskScore = Math.min(89, 65 + Math.min(24, bySeverity.high * 5 + bySeverity.medium * 2));
  } else if (overallRisk === 'medium') {
    riskScore = Math.min(64, 35 + Math.min(29, bySeverity.medium * 6 + bySeverity.low * 2));
  } else if (overallRisk === 'low') {
    riskScore = Math.min(34, 10 + Math.min(24, bySeverity.low * 5));
  }

  let summary = '安全体检通过，未发现已知风险特征。';
  if (hardBlocked) {
    summary = `命中结构安全硬拦截项（共 ${totalFindingsCount} 项风险），已禁止安装。`;
  } else if (overallRisk === 'critical') {
    summary = `发现 ${bySeverity.critical} 项极高危风险（共 ${totalFindingsCount} 项），默认禁止安装，须逐条核对并二次确认后方可继续。`;
  } else if (overallRisk === 'high') {
    summary = `发现 ${bySeverity.high} 项高风险问题（共 ${totalFindingsCount} 项），请仔细核对后再决定是否安装。`;
  } else if (overallRisk === 'medium') {
    summary = `发现 ${bySeverity.medium} 项中风险提示（共 ${totalFindingsCount} 项），建议查看详情后确认。`;
  } else if (overallRisk === 'low') {
    summary = `发现 ${bySeverity.low} 项低风险提示，请酌情确认。`;
  }

  return {
    hardBlocked,
    report: {
      scannerVersion: SCANNER_VERSION,
      scannedAt: Date.now(),
      overallRisk,
      riskScore,
      summary,
      totalFindingsCount,
      findingsTruncated,
      stats: {
        totalFiles,
        totalBytes,
        scriptFiles,
        binaryFiles,
        bySeverity,
        byCategory,
      },
      files: fileSummaries,
      findings: sliced,
    },
  };
}

// ── 安全目录递归读取（全层 lstat + POSIX O_NOFOLLOW + fstat 验 isFile && nlink===1） ──
const SAFE_OPEN_FLAGS = fsConstants.O_RDONLY
  | (fsConstants.O_NOFOLLOW || 0)
  | (fsConstants.O_NONBLOCK || 0);

async function readRegularNoFollow(filePath, maxBytes = MAX_SINGLE_FILE_BYTES) {
  const fh = await fsp.open(filePath, SAFE_OPEN_FLAGS);
  try {
    const fst = await fh.stat();
    if (!fst.isFile() || (typeof fst.nlink === 'number' && fst.nlink > 1)) {
      const err = new Error('不是单一链接的普通文件');
      err.code = 'ESYMLINK_OR_HARDLINK';
      throw err;
    }
    if (fst.size > maxBytes) {
      const err = new Error('文件超过大小上限');
      err.code = 'EFBIG';
      throw err;
    }
    const chunks = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      chunks.push(buf.subarray(0, bytesRead));
      total += bytesRead;
      if (total > maxBytes) {
        const err = new Error('文件超过大小上限');
        err.code = 'EFBIG';
        throw err;
      }
    }
    return Buffer.concat(chunks, total);
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * 递归安全读取技能目录并执行 5 维体检（绝不跟随任何层符号链接或硬链接文件）。
 * preFindings 可由调用方透传（如 Git ls-tree 检出的 120000/160000 或开放目录深层软链）。
 */
export async function scanSkillDirectory(dirPath, { preFindings = [] } = {}) {
  const localPre = [...preFindings];
  const files = [];
  let totalBytes = 0;
  let limitHit = false;

  async function walk(curDir, relPrefix, depth) {
    if (depth > MAX_SKILL_DEPTH) {
      if (!limitHit) {
        limitHit = true;
        localPre.push({
          ruleId: 'struct-limit-exceeded',
          file: relPrefix || '.',
          excerpt: `目录深度超过 ${MAX_SKILL_DEPTH} 层限制`,
          context: 'structure',
        });
      }
      return;
    }
    let names;
    try {
      names = await fsp.readdir(curDir);
    } catch {
      return;
    }
    names.sort();
    for (const name of names) {
      const abs = path.join(curDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st;
      try {
        st = await fsp.lstat(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        localPre.push({
          ruleId: 'struct-symlink-escape',
          file: rel,
          excerpt: `目录内存在符号链接: ${rel}`,
          context: 'structure',
        });
        continue;
      }
      if (st.isDirectory()) {
        await walk(abs, rel, depth + 1);
        continue;
      }
      if (!st.isFile()) {
        localPre.push({
          ruleId: 'struct-symlink-escape',
          file: rel,
          excerpt: `目录内存在非常规特殊文件: ${rel}`,
          context: 'structure',
        });
        continue;
      }
      // 仅对普通文件检查硬链接（绝不对目录检查 nlink）
      if (typeof st.nlink === 'number' && st.nlink > 1) {
        localPre.push({
          ruleId: 'struct-symlink-escape',
          file: rel,
          excerpt: `文件存在多硬链接 (nlink=${st.nlink}): ${rel}`,
          context: 'structure',
        });
        continue;
      }
      if (files.length >= MAX_SKILL_FILES) {
        if (!limitHit) {
          limitHit = true;
          localPre.push({
            ruleId: 'struct-limit-exceeded',
            file: rel,
            excerpt: `单技能文件数超过 ${MAX_SKILL_FILES} 上限`,
            context: 'structure',
          });
        }
        continue;
      }
      if (st.size > MAX_SINGLE_FILE_BYTES || totalBytes + st.size > MAX_TOTAL_UNPACKED_BYTES) {
        if (!limitHit) {
          limitHit = true;
          localPre.push({
            ruleId: 'struct-limit-exceeded',
            file: rel,
            excerpt: `文件或技能总体积超出扫描上限`,
            context: 'structure',
          });
        }
        continue;
      }
      try {
        const content = await readRegularNoFollow(abs, MAX_SINGLE_FILE_BYTES);
        totalBytes += content.length;
        if (totalBytes > MAX_TOTAL_UNPACKED_BYTES) {
          if (!limitHit) {
            limitHit = true;
            localPre.push({
              ruleId: 'struct-limit-exceeded',
              file: rel,
              excerpt: '技能总体积超出 20 MiB 上限',
              context: 'structure',
            });
          }
          continue;
        }
        files.push({ path: rel, content });
      } catch (err) {
        if (err?.code === 'ELOOP' || err?.code === 'ESYMLINK_OR_HARDLINK') {
          localPre.push({
            ruleId: 'struct-symlink-escape',
            file: rel,
            excerpt: `打开文件时检测到符号链接或硬链接: ${rel}`,
            context: 'structure',
          });
        } else if (err?.code === 'EFBIG') {
          if (!limitHit) {
            limitHit = true;
            localPre.push({
              ruleId: 'struct-limit-exceeded',
              file: rel,
              excerpt: '单文件读取时超过 5 MiB 上限',
              context: 'structure',
            });
          }
        }
      }
    }
  }

  await walk(dirPath, '', 0);
  return scanSkillFiles(files, { preFindings: localPre });
}

/**
 * 计算技能目录全部常规文件的确定性 sha256 摘要（用于 TOCTOU 防篡改、audit.stale 与 syncState）。
 * 若遇符号链接/硬链接/特殊文件或超限，返回 { ok: false, reason, digest: null }；
 * 否则返回 { ok: true, digest, fileCount, totalBytes }。
 */
export async function computeSkillDirDigest(dirPath) {
  const hash = crypto.createHash('sha256');
  let fileCount = 0;
  let totalBytes = 0;
  let failReason = null;

  async function collect(curDir, relPrefix, depth, out) {
    if (failReason) return;
    if (depth > MAX_SKILL_DEPTH) {
      failReason = 'depth_exceeded';
      return;
    }
    let names;
    try {
      names = await fsp.readdir(curDir);
    } catch {
      failReason = 'read_failed';
      return;
    }
    names.sort();
    for (const name of names) {
      if (failReason) return;
      const abs = path.join(curDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st;
      try {
        st = await fsp.lstat(abs);
      } catch {
        failReason = 'stat_failed';
        return;
      }
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) {
        failReason = 'non_regular_entry';
        return;
      }
      if (st.isDirectory()) {
        await collect(abs, rel, depth + 1, out);
        continue;
      }
      if (typeof st.nlink === 'number' && st.nlink > 1) {
        failReason = 'hardlink_entry';
        return;
      }
      fileCount += 1;
      if (fileCount > MAX_SKILL_FILES) {
        failReason = 'files_exceeded';
        return;
      }
      totalBytes += st.size;
      if (st.size > MAX_SINGLE_FILE_BYTES || totalBytes > MAX_TOTAL_UNPACKED_BYTES) {
        failReason = 'bytes_exceeded';
        return;
      }
      out.push({ abs, rel });
    }
  }

  const fileList = [];
  await collect(dirPath, '', 0, fileList);
  if (failReason) return { ok: false, reason: failReason, digest: null, fileCount, totalBytes };

  fileList.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  let actualBytes = 0;
  for (const item of fileList) {
    try {
      const content = await readRegularNoFollow(item.abs, MAX_SINGLE_FILE_BYTES);
      actualBytes += content.length;
      if (actualBytes > MAX_TOTAL_UNPACKED_BYTES) {
        return { ok: false, reason: 'bytes_exceeded', digest: null, fileCount, totalBytes: actualBytes };
      }
      hash.update(Buffer.from(`${item.rel}\0${content.length}\0`, 'utf8'));
      hash.update(content);
    } catch {
      return { ok: false, reason: 'non_regular_entry', digest: null, fileCount, totalBytes: actualBytes };
    }
  }

  return { ok: true, digest: hash.digest('hex'), fileCount, totalBytes: actualBytes };
}
