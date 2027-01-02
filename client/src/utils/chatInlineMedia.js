// r343: 聊天内联媒体纯函数集（零 React/DOM 依赖，可供 Node 单测与浏览器共同执行）。
// 覆盖 19 类媒体分类、双平台路径安全解析与站内 /api 阻断、正文独立行预处理、
// 来源 2 图像块中段采样去重、来源 3 引号感知复合命令分词与合并去重、
// 以及 4 槽 HEAD 探测队列（256 项 30s LRU）与 4 槽 GET 并发加载池（429 有界退避防丢图）。
import {
  IMAGE_DATA_MAX_CHARS,
  mapLinesOutsideFences,
  oversizedImageDataNote,
  preprocessImages,
} from './markdownImages.js';
import { buildStaticSvgDataUrl } from './svgSanitize.js';
import { extractToolResultImages } from './toolResult.js';
import { isValidRetryUserMessage } from './messageAnchor.js';
import { groupCoworkBlocks } from './streamStatus.js';
import { isWindowsReservedPathSegment } from '../../../server/utils/win-reserved.js';

export const IMAGE_MEDIA_EXTS = Object.freeze(new Set([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'svg',
]));
// r398 M4: 远程气泡支持按需缩略图的位图扩展名（SVG、GIF、AVIF 与音视频始终直通原图）
export const THUMBNAILABLE_IMAGE_EXTS = Object.freeze(new Set([
  'png', 'jpg', 'jpeg', 'webp', 'bmp',
]));
export const REMOTE_BUBBLE_THUMB_WIDTH = 640;
export const VIDEO_MEDIA_EXTS = Object.freeze(new Set([
  'mp4', 'webm', 'mov', 'm4v', 'ogv',
]));
export const AUDIO_MEDIA_EXTS = Object.freeze(new Set([
  'mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac',
]));
export const INLINE_MEDIA_EXTS = Object.freeze(new Set([
  ...IMAGE_MEDIA_EXTS,
  ...VIDEO_MEDIA_EXTS,
  ...AUDIO_MEDIA_EXTS,
]));

export const MAX_GALLERY_ITEMS = 12;
export const DEFAULT_VISIBLE_GALLERY_ITEMS = 6;
export const MAX_TOOL_IMAGE_SINGLE_CHARS = 8_000_000;
export const MAX_TOOL_IMAGE_TOTAL_CHARS = 24_000_000;
export const MAX_TOOL_TEXT_SCAN_CHARS = 64_000;
export const SVG_MAX_BYTES = 2 * 1024 * 1024;
export const INLINE_MEDIA_MAX_PATH_LEN = 4096;
export const READ_MEDIA_FRESH_WINDOW_MS = 15 * 60 * 1000;
export const MAX_READ_MEMORY_IMAGES_PER_TURN = 4;

// r352 M14: 保留纯搜索/规划/待办类工具忽略；Read 走 P3.5 新鲜窗口，Agent/Task/Skill 走高置信（禁 P5）
export const NON_GENERATING_TOOLS = Object.freeze(new Set([
  'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch',
  'AskUserQuestion', 'ExitPlanMode', 'TodoWrite',
  'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet',
  'Workflow',
]));

export const EXPLICIT_DELIVERY_TOOLS = Object.freeze(new Set([
  'SendUserFile', 'present_files',
]));

export const SESSION_MEDIA_WHITELIST_TOOLS = Object.freeze(new Set([
  'Write', 'Edit', 'MultiEdit', 'SendUserFile', 'present_files',
]));

export const HIGH_CONFIDENCE_ONLY_TOOLS = Object.freeze(new Set([
  'Agent', 'Task', 'Skill',
]));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuidString(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

const SENSITIVE_HOME_TOP_SET = new Set([
  '.ssh', '.gnupg', '.aws', '.claude', '.claude-gui', '.claude.json',
]);

// 严格仅用于前端 Bash 命令与 stdout 提取层的未展开 Shell/模板占位符与通配符拦截
// （绝不用于后端，绝不用于结构化工具如 Write/SendUserFile，避免误伤真实 price_$100.png 与 Windows {GUID} 目录）
const SHELL_VAR_DOLLAR_RE = /\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/;
const SHELL_VAR_BRACE_RE = /\$\{[^}\r\n]*\}/;
const SHELL_SUBCMD_RE = /\$\([^)\r\n]*\)/;
const SHELL_BACKTICK_RE = /`[^`\r\n]+`/;
const WIN_PERCENT_VAR_RE = /%[A-Za-z_][A-Za-z0-9_]*%/;
const WIN_DELAYED_VAR_RE = /![A-Za-z_][A-Za-z0-9_]*!/;
const TEMPLATE_BRACE_RE = /\{[^{}\r\n]+\}/;
const GLOB_WILDCARD_RE = /[*?]/;
const LEADING_TILDE_RE = /^~[\\/]/;

export function hasUnexpandedShellPlaceholder(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s) return false;
  if (LEADING_TILDE_RE.test(s)) return true;
  if (SHELL_VAR_BRACE_RE.test(s)) return true;
  if (SHELL_SUBCMD_RE.test(s)) return true;
  if (SHELL_VAR_DOLLAR_RE.test(s)) return true;
  if (SHELL_BACKTICK_RE.test(s)) return true;
  if (WIN_PERCENT_VAR_RE.test(s)) return true;
  if (WIN_DELAYED_VAR_RE.test(s)) return true;
  if (TEMPLATE_BRACE_RE.test(s)) return true;
  if (GLOB_WILDCARD_RE.test(s)) return true;
  return false;
}

/**
 * 判定原始目标是否命中 6 类敏感家目录字面 `~/` / `~\` 路径变形（含 `./`、`..` 折叠与大小写变形）。
 * 供公网受限模式前端静默抑制且零网络请求。
 */
export function isSensitiveTildeMediaPath(raw) {
  if (typeof raw !== 'string') return false;
  let s = raw.trim();
  if (s.startsWith('<') && s.endsWith('>') && s.length >= 2) s = s.slice(1, -1).trim();
  if (!LEADING_TILDE_RE.test(s)) return false;
  const rest = s.slice(2).replace(/\\/g, '/');
  const segs = rest.split('/');
  const stack = [];
  let leadingUp = 0;
  for (const seg of segs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
      else leadingUp += 1;
    } else {
      stack.push(seg);
    }
  }
  if (stack.length === 0) return false;
  if (leadingUp === 0) {
    return SENSITIVE_HOME_TOP_SET.has(stack[0].toLowerCase());
  }
  // 兼容 ~/../<user>/.ssh/id.png 等向上一级再重新进入同级家目录的折叠变形
  if (leadingUp === 1 && stack.length >= 2) {
    return SENSITIVE_HOME_TOP_SET.has(stack[1].toLowerCase());
  }
  return false;
}

const UPLOAD_DIR_SEGMENT_RE = /(?:^|\/)\.claude-gui\/uploads(?:\/|$)/i;

const ALLOWED_TOOL_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
  'image/svg+xml',
]);

const CTRL_RE = /[\x00-\x1f\x7f]/;
const DOUBLE_SLASH_OR_DEVICE_RE = /^(?:[/\\]{2}|[/\\]{2}[.?][/\\]|[/\\]\?\?[/\\]|[/\\]device[/\\])/i;
const ENCODED_SEP_RE = /%2f|%5c/i;
const POSIX_ADS_RE = /::\$[A-Za-z0-9_]+|:\$DATA\b/i;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const SCHEME_PREFIX_RE = /^([A-Za-z][A-Za-z0-9+.-]*):/;

export function mediaExtOfPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return '';
  const cleaned = filePath.split(/[?#]/)[0];
  const base = cleaned.split(/[/\\]/).pop() || '';
  if (!base || base === '.' || base === '..') return '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

export function mediaKindOfExt(ext) {
  const e = String(ext || '').toLowerCase();
  if (IMAGE_MEDIA_EXTS.has(e)) return 'image';
  if (VIDEO_MEDIA_EXTS.has(e)) return 'video';
  if (AUDIO_MEDIA_EXTS.has(e)) return 'audio';
  return null;
}

export function mediaKindOfPath(filePath) {
  return mediaKindOfExt(mediaExtOfPath(filePath));
}

export function isSvgPath(filePath) {
  return mediaExtOfPath(filePath) === 'svg';
}

export function isThumbnailableImagePath(filePath) {
  return THUMBNAILABLE_IMAGE_EXTS.has(mediaExtOfPath(filePath));
}

export function fileBaseName(filePath) {
  if (typeof filePath !== 'string' || !filePath) return '';
  const parts = filePath.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || filePath;
}

/** 跨平台安全脱敏文件名（绝不泄露父目录绝对路径，绝不 mutate 原对象）。 */
export function safeMediaBasename(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  const parts = rawPath.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

/** 判断路径是否属于用户上传目录（/.claude-gui/uploads/）或本轮用户上传原图集合。 */
export function isUserUploadedMediaPath(rawOrAbsPath, userAttachmentKeys = null, workspaceRoot = '') {
  if (typeof rawOrAbsPath !== 'string' || !rawOrAbsPath.trim()) return false;
  const posix = rawOrAbsPath.trim().replace(/\\/g, '/');
  if (UPLOAD_DIR_SEGMENT_RE.test(posix)) return true;
  if (userAttachmentKeys && userAttachmentKeys.size > 0) {
    const k = normalizeMediaDedupeKey(rawOrAbsPath, { workspaceRoot });
    if (k && userAttachmentKeys.has(k)) return true;
    const rawKey = normalizeMediaDedupeKey(rawOrAbsPath);
    if (rawKey && userAttachmentKeys.has(rawKey)) return true;
  }
  return false;
}

/**
 * r352 M14: 单趟 O(N) 预计算每个助手回合关联的用户附件路径集合（兼容主提问 + 中途 steered 并入 + 流式态）。
 */
export function buildTurnUserAttachmentsMap(messages, workspaceRoot = '') {
  const byTurnUuid = new Map();
  let activePaths = new Set();

  const collectFromMsg = (msg, targetSet) => {
    const atts = Array.isArray(msg?.attachments) ? msg.attachments : [];
    for (const att of atts) {
      const p = typeof att === 'string' ? att : (att?.path || att?.filePath || '');
      if (typeof p === 'string' && p.trim()) {
        const k = normalizeMediaDedupeKey(p, { workspaceRoot });
        if (k) targetSet.add(k);
        targetSet.add(p.trim());
      }
    }
  };

  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    if (isValidRetryUserMessage(m)) {
      if (m.steered === true) {
        collectFromMsg(m, activePaths);
      } else {
        activePaths = new Set();
        collectFromMsg(m, activePaths);
      }
      continue;
    }
    if (m.type === 'turn' && typeof m.uuid === 'string' && m.uuid) {
      byTurnUuid.set(m.uuid, new Set(activePaths));
    }
  }

  return {
    byTurnUuid,
    latestActivePaths: new Set(activePaths),
  };
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

/**
 * r352 M14: 严格隔离宿主机服务端时钟域（'server'）与直播客户端固化时钟域（'client'）。
 * 严禁在此处调用动态 Date.now()，避免长时间停留后重渲导致新鲜窗口漂移。
 */
export function resolveTurnTimeAnchor(turn) {
  if (!turn || typeof turn !== 'object') {
    return { turnStartedAtMs: null, turnStartedSource: null };
  }
  const serverMs = parseTimestampMs(turn.timestamp);
  if (serverMs !== null) {
    return { turnStartedAtMs: serverMs, turnStartedSource: 'server' };
  }
  const clientMs = parseTimestampMs(turn.startedAt);
  if (clientMs !== null) {
    return { turnStartedAtMs: clientMs, turnStartedSource: 'client' };
  }
  return { turnStartedAtMs: null, turnStartedSource: null };
}

/**
 * r352 M14: Read 读媒体 15 分钟新鲜窗口判定（严格隔离 server / client 时钟域）：
 * - server 时钟域直接比对 Last-Modified >= turnStartedAtMs - 15min，绝不叠加 clockOffsetMs；
 * - client 时钟域对齐 alignedTurnStartMs = turnStartedAtMs + clockOffsetMs；
 * - 200 OK 缺 Last-Modified（或回合缺有效时间锚）时，仅当同回合含写盘/生图工具保守展示，否则隐藏防旧图刷屏。
 */
export function shouldDisplayReadMediaCandidate({
  probeResult,
  turnStartedAtMs = null,
  turnStartedSource = null,
  turnHasWriteOrGenTool = false,
} = {}) {
  if (!probeResult || !probeResult.ok) return false;
  const lastModMs = probeResult.lastModifiedMs;
  if (Number.isFinite(lastModMs) && Number.isFinite(turnStartedAtMs)) {
    if (turnStartedSource === 'server') {
      return lastModMs >= turnStartedAtMs - READ_MEDIA_FRESH_WINDOW_MS;
    }
    const offset = Number.isFinite(probeResult.clockOffsetMs) ? probeResult.clockOffsetMs : 0;
    const alignedStart = turnStartedAtMs + offset;
    return lastModMs >= alignedStart - READ_MEDIA_FRESH_WINDOW_MS;
  }
  return Boolean(turnHasWriteOrGenTool);
}

/** 5 步逐段 Windows 保留设备名检测（双平台一致，与后端 inline-media-policy 同源）。 */
export function hasReservedWindowsDeviceName(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  const segs = rawPath.split(/[/\\]+/);
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (!seg || seg === '.' || seg === '..') continue;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    if (isWindowsReservedPathSegment(seg)) return true;
  }
  return false;
}

/** 跨平台 ADS / 冒号检测：Windows 盘符后全拦 `:`；POSIX 仅拦显式 NTFS ADS。 */
export function hasDisallowedAdsOrColon(rawPath, isWinPath = false) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  if (isWinPath || WIN_DRIVE_ABS_RE.test(rawPath)) {
    const rest = /^[A-Za-z]:/.test(rawPath) ? rawPath.slice(2) : rawPath;
    return rest.includes(':');
  }
  return POSIX_ADS_RE.test(rawPath);
}

function hasTrailingDirIntent(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  let i = rawPath.length - 1;
  const last = rawPath[i];
  if (last !== '/' && last !== '\\' && last !== '.') return false;
  let sawSlash = false;
  while (i >= 0) {
    const ch = rawPath[i];
    if (ch === '/' || ch === '\\') {
      sawSlash = true;
      i -= 1;
      continue;
    }
    if (ch === '.') {
      if (i > 0 && (rawPath[i - 1] === '/' || rawPath[i - 1] === '\\')) {
        sawSlash = true;
        i -= 1;
        continue;
      }
      return sawSlash;
    }
    break;
  }
  return sawSlash;
}

/** 精确段界路径折叠（保护 `..foo.png`，不越过根或盘符根）。返回 `{ ok, path, escaped }`。 */
function collapseAbsolutePath(absPath) {
  const unified = String(absPath || '').replace(/\\/g, '/');
  const winMatch = /^([A-Za-z]:)\/(.*)$/.exec(unified);
  let prefix = '/';
  let rest = '';
  if (winMatch) {
    prefix = `${winMatch[1]}/`;
    rest = winMatch[2];
  } else if (unified.startsWith('/')) {
    prefix = '/';
    rest = unified.slice(1);
  } else {
    return { ok: false, path: '' };
  }
  const stack = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return { ok: true, path: `${prefix}${stack.join('/')}` };
}

/** 判断绝对路径 `child` 是否严格位于绝对路径 `parent` 之内（精确段界，保护 `..foo.png`）。 */
export function isPathStrictlyInside(child, parent) {
  if (!child || !parent) return false;
  const c = collapseAbsolutePath(child);
  const p = collapseAbsolutePath(parent);
  if (!c.ok || !p.ok) return false;
  const isWin = WIN_DRIVE_ABS_RE.test(p.path) || WIN_DRIVE_ABS_RE.test(c.path);
  const normC = (isWin ? c.path.toLowerCase() : c.path).replace(/\/+$/, '') || (isWin ? c.path.slice(0, 3).toLowerCase() : '/');
  const normP = (isWin ? p.path.toLowerCase() : p.path).replace(/\/+$/, '') || (isWin ? p.path.slice(0, 3).toLowerCase() : '/');
  if (normC === normP) return true;
  const prefix = normP.endsWith('/') ? normP : `${normP}/`;
  return normC.startsWith(prefix);
}

/** 构造同源安全媒体流 URL（仅合法 UUID 格式才透传 sessionId，受限态由调用方传空串）。 */
export function buildInlineMediaUrl(absPath, withinRoot = '', sessionId = '') {
  let url = `/api/files/inline-media?path=${encodeURIComponent(absPath)}`;
  if (withinRoot) url += `&within=${encodeURIComponent(withinRoot)}`;
  if (isUuidString(sessionId)) url += `&sessionId=${encodeURIComponent(sessionId.trim())}`;
  return url;
}

/** 剥离同源媒体 URL 上的缩略图参数（thumb / w），还原不含缩略图查询键的原图 URL。 */
export function stripInlineMediaThumbParams(streamUrl) {
  if (typeof streamUrl !== 'string' || !streamUrl) return '';
  const qIdx = streamUrl.indexOf('?');
  if (qIdx < 0) return streamUrl;
  const base = streamUrl.slice(0, qIdx);
  const hashIdx = streamUrl.indexOf('#', qIdx + 1);
  const rawQuery = hashIdx >= 0 ? streamUrl.slice(qIdx + 1, hashIdx) : streamUrl.slice(qIdx + 1);
  const hash = hashIdx >= 0 ? streamUrl.slice(hashIdx) : '';
  const params = new URLSearchParams(rawQuery);
  params.delete('thumb');
  params.delete('w');
  const nextQ = params.toString();
  return `${base}${nextQ ? `?${nextQ}` : ''}${hash}`;
}

/** 为远程位图气泡追加按需缩略图查询参数（thumb=1&w=<width>）。 */
export function appendInlineMediaThumbParams(streamUrl, width = REMOTE_BUBBLE_THUMB_WIDTH) {
  if (typeof streamUrl !== 'string' || !streamUrl) return '';
  if (!streamUrl.includes('/api/files/inline-media') && !streamUrl.includes('/artifacts/media/')) {
    return streamUrl;
  }
  const stripped = stripInlineMediaThumbParams(streamUrl);
  const hashIdx = stripped.indexOf('#');
  const beforeHash = hashIdx >= 0 ? stripped.slice(0, hashIdx) : stripped;
  const hash = hashIdx >= 0 ? stripped.slice(hashIdx) : '';
  const sep = beforeHash.includes('?') ? '&' : '?';
  return `${beforeHash}${sep}thumb=1&w=${encodeURIComponent(String(width))}${hash}`;
}

/** 跨平台路径去重键（统一斜杠、折叠 `.`/`..`、macOS /private/tmp↔/tmp & /private/var↔/var 与 Windows 大小写归一）。 */
export function normalizeMediaDedupeKey(rawPath, { workspaceRoot = '' } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let p = rawPath.trim();
  if (/^file:\/\//i.test(p)) {
    const parsed = parseChatMediaTarget(p, { workspaceRoot });
    if (parsed.kind === 'local') p = parsed.path;
  }
  const isAbs = p.startsWith('/') || WIN_DRIVE_ABS_RE.test(p);
  if (!isAbs && workspaceRoot) {
    const rootUni = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    p = `${rootUni}/${p.replace(/\\/g, '/')}`;
  }
  const collapsed = collapseAbsolutePath(p);
  if (!collapsed.ok) return p.replace(/\\/g, '/');
  let out = collapsed.path.replace(/\/+$/, '') || collapsed.path;
  const isWin = WIN_DRIVE_ABS_RE.test(out);
  if (isWin) return out.toLowerCase();
  if (out === '/private/tmp' || out.startsWith('/private/tmp/')) {
    out = out.slice('/private'.length);
  } else if (out === '/private/var' || out.startsWith('/private/var/')) {
    out = out.slice('/private'.length);
  }
  return out;
}

function decodeBase64ToUtf8(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  if (!clean) return null;
  try {
    if (typeof globalThis.Buffer !== 'undefined') {
      return globalThis.Buffer.from(clean, 'base64').toString('utf8');
    }
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '::' || h === '0.0.0.0' || h === '0:0:0:0:0:0:0:0' || h === '0:0:0:0:0:0:0:1') return true;
  if (/^127(?:\.\d+){3}$/.test(h)) return true;
  if (/^::ffff:(?:127\.|7f[0-9a-f]{2}:|0\.0\.0\.0$|0:0$)/i.test(h)) return true;
  return false;
}

/** 纯路径段栈折叠（先折叠连续斜杠并统一反斜杠，绝不调用 new URL(raw, base) 以杜绝 //api 协议相对绕过）。 */
function foldPathnameLexical(raw) {
  const unified = String(raw || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const segs = unified.split('/');
  const stack = [];
  for (const seg of segs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return `/${stack.join('/')}`;
}

/** 检测规范化后的路径是否为站内 `/api` 或 `/api/...` 接口路径（含连续斜杠、`.`/`..` 折叠与编码变体）。 */
function isInternalApiPathname(rawPathname) {
  if (typeof rawPathname !== 'string' || !rawPathname) return false;
  const collapsed = foldPathnameLexical(rawPathname);
  if (/^\/api(?:\/|$)/i.test(collapsed)) return true;
  let decoded;
  try {
    decoded = decodeURIComponent(collapsed);
  } catch {
    return true; // 非法百分号编码按 fail-closed 拦截
  }
  if (/^\/api(?:\/|$)/i.test(foldPathnameLexical(decoded))) return true;
  let rawDecoded;
  try {
    rawDecoded = decodeURIComponent(rawPathname);
  } catch {
    return true;
  }
  return /^\/api(?:\/|$)/i.test(foldPathnameLexical(rawDecoded));
}

/** 逐段安全解码 URL 编码段（先拦截 %2f/%5c 编码分隔符，非法编码 strict 时报错、非 strict 保留原段）。 */
function decodePathSegments(rawPath, { strict = false } = {}) {
  if (ENCODED_SEP_RE.test(rawPath)) {
    return { ok: false, reason: 'encoded-separator' };
  }
  const sep = rawPath.includes('\\') && !rawPath.includes('/') ? '\\' : '/';
  const parts = rawPath.split(/([/\\])/);
  const out = [];
  for (const part of parts) {
    if (part === '/' || part === '\\' || part === '') {
      out.push(part);
      continue;
    }
    if (ENCODED_SEP_RE.test(part)) {
      return { ok: false, reason: 'encoded-separator' };
    }
    if (part.includes('%')) {
      try {
        const dec = decodeURIComponent(part);
        if (dec.includes('/') || dec.includes('\\') || CTRL_RE.test(dec)) {
          return { ok: false, reason: 'encoded-separator' };
        }
        out.push(dec);
      } catch {
        if (strict) return { ok: false, reason: 'invalid-encoding' };
        out.push(part);
      }
    } else {
      out.push(part);
    }
  }
  const joined = out.join('');
  return { ok: true, path: sep === '\\' ? joined : joined };
}

function parseFileUriToLocalPath(rawUri) {
  if (!/^file:\/\//i.test(rawUri)) {
    return { ok: false, reason: 'invalid-file-uri' };
  }
  // 拒绝四斜杠 UNC file:////host/share
  if (/^file:\/\/\/\//i.test(rawUri)) {
    return { ok: false, reason: 'network-or-device' };
  }
  const afterScheme = rawUri.slice('file://'.length);
  const slashIdx = afterScheme.indexOf('/');
  if (slashIdx < 0) {
    return { ok: false, reason: 'empty-file-path' };
  }
  const authority = afterScheme.slice(0, slashIdx);
  if (authority) {
    if (authority.includes('@')) return { ok: false, reason: 'file-userinfo' };
    if (authority.includes(':')) return { ok: false, reason: 'file-port' };
    if (authority.toLowerCase() !== 'localhost') {
      return { ok: false, reason: 'file-non-local-host' };
    }
  }
  let rawPathPart = afterScheme.slice(slashIdx);
  // 剥去查询串与片段
  const qIdx = rawPathPart.search(/[?#]/);
  if (qIdx >= 0) rawPathPart = rawPathPart.slice(0, qIdx);
  if (!rawPathPart || /^\/+$/.test(rawPathPart)) {
    return { ok: false, reason: 'empty-file-path' };
  }
  if (ENCODED_SEP_RE.test(rawPathPart)) {
    return { ok: false, reason: 'encoded-separator' };
  }
  const decoded = decodePathSegments(rawPathPart, { strict: true });
  if (!decoded.ok) return decoded;
  let local = decoded.path;
  // Windows file:///C:/path 或 file:///C%3A/path
  if (/^\/[A-Za-z]:(?:\/|$)/.test(local)) {
    local = local.slice(1);
  }
  if (!local || /^\/+$/.test(local)) {
    return { ok: false, reason: 'empty-file-path' };
  }
  return { ok: true, path: local };
}

/**
 * 解析 AI 回复正文或候选中的媒体目标。
 * - 彻底拒绝站内 `/api/...`（含折叠路径与同源/回环完整 URL），绝不误杀外域图床；
 * - 远程 `http(s)://` 区分 `remoteKind: 'image' | 'av'`，默认零外联；
 * - `data:image/*` 校验白名单与 300k 字符上限，SVG 经清洗失败返回 blocked；
 * - 本地路径（`file://`/绝对/相对）执行双平台安全校验与 19 类白名单过滤。
 */
export function parseChatMediaTarget(rawSrc, {
  workspaceRoot = '',
  baseDir = '',
  sessionId = '',
  isRestricted = false,
  currentOrigin = (typeof window !== 'undefined' && window.location?.origin) ? window.location.origin : '',
  sanitizeSvg = buildStaticSvgDataUrl,
} = {}) {
  if (typeof rawSrc !== 'string') return { kind: 'blocked', reason: 'invalid' };
  let s = rawSrc.trim();
  if (s.startsWith('<') && s.endsWith('>') && s.length >= 2) {
    s = s.slice(1, -1).trim();
  }
  if (!s || CTRL_RE.test(s)) {
    return { kind: 'blocked', reason: 'invalid' };
  }

  // 步骤 1：内联 data: URI 优先于 INLINE_MEDIA_MAX_PATH_LEN(4096) 处理，
  // 由 IMAGE_DATA_MAX_CHARS(300_000) 与 SVG 体积上限统一管控，避免合法内联 base64 图被 4096 静默拦截。
  if (/^data:/i.test(s)) {
    const oversized = oversizedImageDataNote(s);
    const rasterPrefix = /^data:image\/(png|jpeg|jpg|webp|gif|bmp|avif);base64,/i.exec(s);
    if (rasterPrefix) {
      if (oversized) return { kind: 'data-image', oversized: true, note: oversized };
      const b64Body = s.slice(rasterPrefix[0].length);
      if (!b64Body || !/^[A-Za-z0-9+/=\s]+$/.test(b64Body)) {
        return { kind: 'blocked', reason: 'unsafe-data-uri' };
      }
      return {
        kind: 'data-image',
        mediaKind: 'image',
        isSvg: false,
        mime: `image/${rasterPrefix[1].toLowerCase() === 'jpg' ? 'jpeg' : rasterPrefix[1].toLowerCase()}`,
        src: s,
      };
    }
    const svgMatch = /^data:image\/svg\+xml\b([^,]*),([\s\S]*)$/i.exec(s);
    if (svgMatch) {
      if (oversized) return { kind: 'data-image', oversized: true, note: oversized };
      const params = svgMatch[1] || '';
      const payload = svgMatch[2] || '';
      let rawSvg = null;
      if (/;base64\b/i.test(params)) {
        rawSvg = decodeBase64ToUtf8(payload);
      } else {
        try { rawSvg = decodeURIComponent(payload); } catch { rawSvg = null; }
      }
      if (!rawSvg || !rawSvg.trim() || rawSvg.length > SVG_MAX_BYTES) {
        return { kind: 'blocked', reason: 'invalid-svg' };
      }
      // 浏览器或传入了自定义清洗器时立即清洗；裸 Node 无 DOMParser 时标记由视图层清洗
      const hasDomParser = typeof DOMParser === 'function' || sanitizeSvg !== buildStaticSvgDataUrl;
      if (hasDomParser) {
        const cleanUrl = sanitizeSvg(rawSvg);
        if (!cleanUrl) return { kind: 'blocked', reason: 'invalid-svg' };
        return {
          kind: 'data-image',
          mediaKind: 'image',
          isSvg: true,
          mime: 'image/svg+xml',
          src: cleanUrl,
        };
      }
      if (!/<svg(?=[\s>/])/i.test(rawSvg)) {
        return { kind: 'blocked', reason: 'invalid-svg' };
      }
      return {
        kind: 'data-image',
        mediaKind: 'image',
        isSvg: true,
        mime: 'image/svg+xml',
        rawSvg,
        src: null,
      };
    }
    return { kind: 'blocked', reason: 'unsafe-data-uri' };
  }

  // 非 data: 路径/URL 保持 4096 字符上限
  if (s.length > INLINE_MEDIA_MAX_PATH_LEN) {
    return { kind: 'blocked', reason: 'invalid' };
  }

  // 步骤 2a：无协议单斜杠开头路径若折叠/解码后命中 `/api` 或 `/api/...`，一律硬拒
  if (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')) {
    const pathOnly = s.split(/[?#]/)[0];
    if (isInternalApiPathname(pathOnly)) {
      return { kind: 'blocked', reason: 'internal-api-url' };
    }
  }

  // 步骤 2b & 4：远程 http(s)://（同源或回环 /api/... 硬拒；外域图床/媒体正常走远程防外带确认）
  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { return { kind: 'blocked', reason: 'invalid-url' }; }
    const sameOrigin = Boolean(currentOrigin && u.origin === currentOrigin);
    if ((sameOrigin || isLoopbackHost(u.hostname)) && isInternalApiPathname(u.pathname)) {
      return { kind: 'blocked', reason: 'internal-api-url' };
    }
    const pathKind = mediaKindOfPath(u.pathname);
    const remoteKind = (pathKind === 'video' || pathKind === 'audio') ? 'av' : 'image';
    return {
      kind: 'remote',
      remoteKind,
      mediaKind: remoteKind === 'av' ? pathKind : 'image',
      url: u.href,
      displayOrigin: u.origin,
      displayPath: u.pathname || '/',
    };
  }

  // 步骤 5：危险协议与协议相对
  if (DOUBLE_SLASH_OR_DEVICE_RE.test(s)) {
    return { kind: 'blocked', reason: 'network-or-device' };
  }
  const schemeMatch = SCHEME_PREFIX_RE.exec(s);
  if (schemeMatch && !WIN_DRIVE_ABS_RE.test(s)) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'file') {
      return { kind: 'blocked', reason: 'unsafe-scheme' };
    }
  }

  // 步骤 5b：公网受限模式对字面 `~/` / `~\` 命中 6 类敏感目录前缀直接静默阻断（零网络请求）
  if (isRestricted && isSensitiveTildeMediaPath(s)) {
    return { kind: 'blocked', reason: 'sensitive-tilde' };
  }

  // 步骤 6：本地媒体路径
  let localRaw = '';
  if (/^file:/i.test(s)) {
    const f = parseFileUriToLocalPath(s);
    if (!f.ok) return { kind: 'blocked', reason: f.reason };
    localRaw = f.path;
  } else {
    if (ENCODED_SEP_RE.test(s)) {
      return { kind: 'blocked', reason: 'encoded-separator' };
    }
    const decoded = decodePathSegments(s, { strict: false });
    if (!decoded.ok) return { kind: 'blocked', reason: decoded.reason };
    localRaw = decoded.path;
  }

  if (!localRaw || CTRL_RE.test(localRaw)) {
    return { kind: 'blocked', reason: 'control-char' };
  }
  if (DOUBLE_SLASH_OR_DEVICE_RE.test(localRaw)) {
    return { kind: 'blocked', reason: 'network-or-device' };
  }
  if (hasReservedWindowsDeviceName(localRaw)) {
    return { kind: 'blocked', reason: 'reserved-device-name' };
  }
  const isWinContext = WIN_DRIVE_ABS_RE.test(localRaw)
    || WIN_DRIVE_ABS_RE.test(workspaceRoot || '')
    || WIN_DRIVE_ABS_RE.test(baseDir || '');
  if (hasDisallowedAdsOrColon(localRaw, isWinContext)) {
    return { kind: 'blocked', reason: 'ads-or-colon' };
  }
  if (hasTrailingDirIntent(localRaw)) {
    return { kind: 'blocked', reason: 'dir-path' };
  }

  const isWinAbs = WIN_DRIVE_ABS_RE.test(localRaw);
  const isPosixAbs = localRaw.startsWith('/');
  let absPath = '';

  if (isWinAbs || isPosixAbs) {
    // 含 `..` 且提供 workspaceRoot 时，防止相对段从 workspace 内越界（保留后端权威裁决，前端先折叠规范化）
    const col = collapseAbsolutePath(localRaw);
    if (!col.ok) return { kind: 'blocked', reason: 'invalid' };
    absPath = col.path;
  } else {
    // 相对路径必须有工作区或基目录，且不能通过 .. 逃逸出 workspaceRoot
    const anchor = (baseDir || workspaceRoot || '').trim();
    if (!anchor) return { kind: 'blocked', reason: 'no-workspace' };
    const anchorCol = collapseAbsolutePath(anchor);
    if (!anchorCol.ok) return { kind: 'blocked', reason: 'no-workspace' };
    const wsCol = workspaceRoot ? collapseAbsolutePath(workspaceRoot) : anchorCol;
    const joined = `${anchorCol.path.replace(/\/+$/, '')}/${localRaw.replace(/\\/g, '/')}`;
    const col = collapseAbsolutePath(joined);
    if (!col.ok) return { kind: 'blocked', reason: 'invalid' };
    if (wsCol.ok && !isPathStrictlyInside(col.path, wsCol.path)) {
      return { kind: 'blocked', reason: 'outside-workspace' };
    }
    absPath = col.path;
  }

  if (hasReservedWindowsDeviceName(absPath) || hasDisallowedAdsOrColon(absPath, isWinContext)) {
    return { kind: 'blocked', reason: 'reserved-device-name' };
  }

  const mediaKind = mediaKindOfPath(absPath);
  if (!mediaKind) {
    return { kind: 'unsupported', path: absPath };
  }

  const withinRoot = typeof workspaceRoot === 'string' && workspaceRoot.trim() ? workspaceRoot.trim() : '';
  const effSessionId = !isRestricted && isUuidString(sessionId) ? sessionId.trim() : '';
  return {
    kind: 'local',
    mediaKind,
    isSvg: isSvgPath(absPath),
    path: absPath,
    fileName: fileBaseName(absPath),
    workspaceRoot: withinRoot,
    streamUrl: buildInlineMediaUrl(absPath, withinRoot, effSessionId),
    dedupeKey: normalizeMediaDedupeKey(absPath),
  };
}

// ── 来源 1：聊天流正文独立行扩展预处理 & 正文内联媒体去重键收集 ─────────────────────

/**
 * 聊天流专属增量正文预处理（叠加在 preprocessImages 之后）：
 * - 把非代码区的独立行 `file://` 本地媒体 URI 与独立行绝对视频/音频路径转为 `![](...)`；
 * - 围栏代码块、缩进代码块、含反引号/标点正文行全免疫；流式末行不转换以防闪烁。
 */
export function preprocessChatInlineMedia(md, isStreaming = false) {
  const text = String(md ?? '');
  if (!text) return text;
  if (!text.includes('/') && !text.includes('\\') && !/file:/i.test(text)) return text;

  const lastNl = text.lastIndexOf('\n');
  const split = isStreaming && lastNl >= 0;
  const head = split ? text.slice(0, lastNl) : text;
  const tail = split ? text.slice(lastNl) : '';

  const processed = mapLinesOutsideFences(head, (line) => {
    const t = line.trim();
    if (!t || t.length > 1024 || /[<>"')\]`]/.test(t)) return line;
    if (/^(!\[|\[|#{1,6}\s|>)/.test(t)) return line;

    const lead = line.slice(0, line.indexOf(t));
    // 1) file:// 独立行（支持 19 类全媒体）
    if (/^file:\/\//i.test(t)) {
      if (/\s/.test(t)) return line;
      const ext = mediaExtOfPath(t);
      if (INLINE_MEDIA_EXTS.has(ext)) {
        return `${lead}![](${t})`;
      }
      return line;
    }

    // 2) 绝对路径独立行（音视频；图片已由 preprocessImages.embedBareImagePaths 覆盖，补齐 avif/音视频）
    if ((t.startsWith('/') || WIN_DRIVE_ABS_RE.test(t)) && !/\s/.test(t)) {
      const kind = mediaKindOfPath(t);
      if (kind === 'video' || kind === 'audio') {
        return `${lead}![](${t})`;
      }
    }
    return line;
  });

  return processed + tail;
}

/** 静态单趟提取 AI 正文中已内联呈现的本地媒体去重键集合（跳过围栏、缩进块与行内代码）。 */
export function collectMarkdownInlineMediaKeys(fullText, { workspaceRoot = '', baseDir = '', sessionId = '', isRestricted = false } = {}) {
  const keys = new Set();
  const cands = collectMarkdownBodyMediaCandidates(fullText, { workspaceRoot, baseDir, sessionId, isRestricted });
  for (const c of cands) {
    if (c.kind === 'local' && c.dedupeKey) keys.add(c.dedupeKey);
  }
  return keys;
}

/**
 * r361b: 提取正文中全部将渲染为 MarkdownInlineMedia 的交付候选列表（与 MarkdownRenderer 渲染口径严格一致：
 * 跳过围栏代码块、缩进代码块与行内反引号；跳过 blocked / unsupported / 超限 data: / 公网敏感 `~/`）。
 * 供 TurnInlineMediaHost 建立交付 settle 状态表（等待结算后再决定压制或释放 Read 自查图）。
 */
export function collectMarkdownBodyMediaCandidates(fullText, {
  workspaceRoot = '',
  baseDir = '',
  sessionId = '',
  isRestricted = false,
} = {}) {
  const list = [];
  if (typeof fullText !== 'string' || !fullText) return list;
  const prepared = preprocessChatInlineMedia(preprocessImages(fullText, false), false);
  let seq = 0;
  const scanPlain = (chunk) => {
    const re = /!\[[^\]]*\]\((<[^>\n]+>|[^)\s\n]+)(?:\s+["'][^"'\n]*["'])?\)/g;
    let m;
    while ((m = re.exec(chunk)) !== null) {
      const rawTarget = m[1];
      const parsed = parseChatMediaTarget(rawTarget, { workspaceRoot, baseDir, sessionId, isRestricted });
      if (parsed.kind === 'local' && parsed.dedupeKey) {
        list.push({
          candidateKey: `body-local:${parsed.dedupeKey}`,
          kind: 'local',
          mediaKind: parsed.mediaKind,
          dedupeKey: parsed.dedupeKey,
          streamUrl: parsed.streamUrl,
        });
      } else if (parsed.kind === 'data-image' && !parsed.oversized) {
        list.push({
          candidateKey: `body-data:${seq += 1}`,
          kind: 'data-image',
          mediaKind: 'image',
        });
      } else if (parsed.kind === 'remote' && parsed.remoteKind === 'image') {
        list.push({
          candidateKey: `body-remote:${parsed.url}`,
          kind: 'remote',
          mediaKind: 'image',
          url: parsed.url,
        });
      }
    }
  };
  mapLinesOutsideFences(prepared, (line) => {
    let i = 0;
    let plainStart = 0;
    while (i < line.length) {
      if (line[i] !== '`') { i += 1; continue; }
      let run = 0;
      while (i + run < line.length && line[i + run] === '`') run += 1;
      let j = i + run;
      let close = -1;
      while (j < line.length) {
        if (line[j] !== '`') { j += 1; continue; }
        let r2 = 0;
        while (j + r2 < line.length && line[j + r2] === '`') r2 += 1;
        if (r2 === run) { close = j; break; }
        j += r2;
      }
      if (close < 0) break;
      scanPlain(line.slice(plainStart, i));
      i = close + run;
      plainStart = i;
    }
    scanPlain(line.slice(plainStart));
    return line;
  });
  return list;
}

// ── 来源 2：工具调用直接返回的图像内容块（中段采样去重指纹） ─────────────────────────

export function imageBlockFingerprint(mime, data) {
  const s = String(data || '');
  const len = s.length;
  const q1 = len >> 2;
  const q2 = len >> 1;
  const q3 = (len * 3) >> 2;
  return `${mime}:${len}:${s.slice(0, 64)}:${s.slice(q1, q1 + 32)}:${s.slice(q2, q2 + 32)}:${s.slice(q3, q3 + 32)}:${s.slice(-64)}`;
}

function normalizeToolImageBlock(img, sanitizeSvg) {
  if (!img || typeof img !== 'object') return null;
  let mime = String(img.mime || img.mimeType || img.media_type || '').trim().toLowerCase();
  let data = String(img.data || '').trim();
  if (!data) return null;

  const dm = /^data:([\w.+-]+\/[\w.+-]+)(;base64)?,([\s\S]*)$/i.exec(data);
  let isBase64 = true;
  if (dm) {
    mime = dm[1].toLowerCase();
    isBase64 = Boolean(dm[2]);
    data = dm[3];
  }
  if (!mime) mime = 'image/png';
  if (mime === 'image/jpg') mime = 'image/jpeg';
  if (!ALLOWED_TOOL_IMAGE_MIMES.has(mime)) return null;

  if (mime === 'image/svg+xml') {
    const rawSvg = isBase64 ? decodeBase64ToUtf8(data) : (() => {
      try { return decodeURIComponent(data); } catch { return data; }
    })();
    if (!rawSvg || rawSvg.length > SVG_MAX_BYTES) return null;
    const hasDomParser = typeof DOMParser === 'function' || sanitizeSvg !== buildStaticSvgDataUrl;
    if (hasDomParser) {
      const cleanUrl = sanitizeSvg(rawSvg);
      if (!cleanUrl) return null;
      return {
        mime,
        isSvg: true,
        src: cleanUrl,
        rawSvg: null,
        charSize: rawSvg.length,
        fingerprint: imageBlockFingerprint(mime, rawSvg),
      };
    }
    if (!/<svg(?=[\s>/])/i.test(rawSvg)) return null;
    return {
      mime,
      isSvg: true,
      src: null,
      rawSvg,
      charSize: rawSvg.length,
      fingerprint: imageBlockFingerprint(mime, rawSvg),
    };
  }

  const cleanB64 = data.replace(/\s+/g, '');
  if (!cleanB64 || cleanB64.length > MAX_TOOL_IMAGE_SINGLE_CHARS) return null;
  return {
    mime,
    isSvg: false,
    src: `data:${mime};base64,${cleanB64}`,
    rawSvg: null,
    charSize: cleanB64.length,
    fingerprint: imageBlockFingerprint(mime, cleanB64),
  };
}

// ── 来源 3：引号感知复合命令分词器、工具媒体提取与合并去重 ────────────────────────────

const SHELL_WRAPPER_CMDS = new Set(['env', 'time', 'nice', 'command', 'nohup', 'sudo']);
const READONLY_OR_DELETE_CMDS = new Set([
  'ls', 'dir', 'find', 'fd', 'tree', 'du', 'df',
  'cat', 'head', 'tail', 'less', 'more', 'stat', 'file', 'wc',
  'ffprobe', 'mediainfo', 'identify',
  'md5', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'shasum', 'cksum',
  'rm', 'rmdir', 'del', 'erase',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'echo', 'printf', 'pwd', 'which', 'whereis', 'type', 'test', '[', 'true', 'false',
]);
const GIT_READONLY_SUBCMDS = new Set([
  'status', 'diff', 'log', 'show', 'ls-files', 'branch', 'tag', 'rev-parse', 'describe', 'shortlog', 'blame',
]);
const INPUT_OPTION_FLAGS = new Set(['-i', '--input', '-in', '--src', '--source']);
const OUTPUT_OPTION_FLAGS = new Set([
  '-o', '--output', '--out', '--save', '--save-to', '--write-media', '-out', '--out-file', '--output-file',
]);
const NULL_DEVICES = new Set(['/dev/null', 'nul', 'nul:']);

function isNullDeviceTarget(tok) {
  if (!tok) return true;
  if (tok.startsWith('&')) return true;
  return NULL_DEVICES.has(tok.toLowerCase());
}

/**
 * 线性 O(N) 引号感知复合命令分词器（双平台转义规则，保留 Windows 反斜杠路径）。
 * 返回子命令数组，每项 `{ tokens: Array<{ text, quoted, op? }>, hasFileRedirect, redirectTargets }`。
 */
export function splitShellCommands(cmd) {
  const input = String(cmd || '').slice(0, MAX_TOOL_TEXT_SCAN_CHARS);
  const commands = [];
  let curTokens = [];
  let buf = '';
  let inToken = false;
  let tokQuoted = false;
  let quote = ''; // '' | "'" | '"'

  const flushTok = () => {
    if (inToken || buf.length > 0) {
      curTokens.push({ text: buf, quoted: tokQuoted, op: false });
      buf = '';
      inToken = false;
      tokQuoted = false;
    }
  };
  const flushCmd = () => {
    flushTok();
    if (curTokens.length > 0) {
      commands.push(curTokens);
      curTokens = [];
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = i + 1 < input.length ? input[i + 1] : '';

    if (quote === "'") {
      // 单引号内零转义
      if (ch === "'") {
        quote = '';
      } else {
        buf += ch;
      }
      continue;
    }

    if (quote === '"') {
      // 双引号内仅 \" 与 \\ 生效，保留其余 Windows 反斜杠路径（如 "C:\repo\out.mp4"）
      if (ch === '\\' && (next === '"' || next === '\\')) {
        buf += next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = '';
      } else {
        buf += ch;
      }
      continue;
    }

    // 引号外
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      tokQuoted = true;
      continue;
    }

    if (ch === '\\') {
      // 引号外仅在 \ 后紧跟空白、引号或壳元字符时视作转义；否则保留反斜杠（兼容 Windows 路径）
      if (next && /[\s'";&|<>\n]/.test(next)) {
        if (next !== '\n') {
          buf += next;
          inToken = true;
        }
        i += 1;
        continue;
      }
      buf += ch;
      inToken = true;
      continue;
    }

    if (ch === '\n' || ch === '\r') {
      flushCmd();
      continue;
    }

    if (ch === ';') {
      flushCmd();
      continue;
    }

    if (ch === '&') {
      if (next === '&') {
        flushCmd();
        i += 1;
        continue;
      }
      // 保留重定向里的 &1 / &2（紧跟 > 之后），否则单 & 拆命令
      if (curTokens.length > 0 && curTokens[curTokens.length - 1].op && curTokens[curTokens.length - 1].text.includes('>')) {
        buf += ch;
        inToken = true;
        continue;
      }
      flushCmd();
      continue;
    }

    if (ch === '|') {
      flushCmd();
      if (next === '|') i += 1;
      continue;
    }

    if (ch === '>') {
      // 处理 fd 前缀如 `2>&1`、`1>`、`2>>`
      const isFdPrefix = !tokQuoted && /^\d+$/.test(buf);
      const fd = isFdPrefix ? buf : '';
      if (isFdPrefix) {
        buf = '';
        inToken = false;
      } else {
        flushTok();
      }
      if (next === '>') {
        curTokens.push({ text: `${fd}>>`, quoted: false, op: true });
        i += 1;
      } else if (next === '&') {
        curTokens.push({ text: `${fd}>&`, quoted: false, op: true });
        i += 1;
      } else {
        curTokens.push({ text: `${fd}>`, quoted: false, op: true });
      }
      continue;
    }

    if (ch === '<') {
      flushTok();
      if (next === '<') {
        curTokens.push({ text: '<<', quoted: false, op: true });
        i += 1;
      } else {
        curTokens.push({ text: '<', quoted: false, op: true });
      }
      continue;
    }

    if (/\s/.test(ch)) {
      flushTok();
      continue;
    }

    buf += ch;
    inToken = true;
  }
  flushCmd();

  return commands.map((tokens) => {
    const redirectTargets = [];
    let hasFileRedirect = false;
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (!t.op) continue;
      if (t.text.endsWith('>&')) continue; // fd 重定向如 2>&1
      if (t.text.endsWith('>') || t.text.endsWith('>>')) {
        const targetTok = tokens[i + 1];
        const target = targetTok && !targetTok.op ? targetTok.text : '';
        if (target && !isNullDeviceTarget(target)) {
          hasFileRedirect = true;
          redirectTargets.push(target);
        }
      }
    }
    return { tokens, hasFileRedirect, redirectTargets };
  });
}

function getMainCommandInfo(subCmd) {
  const { tokens } = subCmd;
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (t.op) {
      // 跳过重定向符及紧跟的目标
      idx += 2;
      continue;
    }
    // 跳过前置 KEY=VAL 环境变量
    if (!t.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.text)) {
      idx += 1;
      continue;
    }
    const base = t.text.split(/[/\\]/).pop()?.toLowerCase() || '';
    if (SHELL_WRAPPER_CMDS.has(base)) {
      idx += 1;
      // 跳过 wrapper 选项如 env -u FOO / nice -n 10
      while (idx < tokens.length && !tokens[idx].op && tokens[idx].text.startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    // 取下一个非选项参数（供 git 子命令判定）
    let subArg = '';
    for (let j = idx + 1; j < tokens.length; j += 1) {
      if (tokens[j].op) { j += 1; continue; }
      if (tokens[j].text.startsWith('-')) continue;
      subArg = tokens[j].text.toLowerCase();
      break;
    }
    return { prog: base, subArg, progIdx: idx };
  }
  return { prog: '', subArg: '', progIdx: -1 };
}

function isSubCommandReadonlyOrDelete(subCmd) {
  // 凡含文件输出重定向（> / >> 至非空设备）均视为写入子命令、绝不跳过
  if (subCmd.hasFileRedirect) return false;
  const { prog, subArg } = getMainCommandInfo(subCmd);
  if (!prog) return true;
  if (READONLY_OR_DELETE_CMDS.has(prog)) return true;
  if (prog === 'git' && GIT_READONLY_SUBCMDS.has(subArg)) return true;
  return false;
}

const SCRIPT_SAVE_LITERAL_RE = /(?:savefig|\.save|imwrite|write_videofile|write_audiofile|screenshot|to_file|export)\s*\(\s*(?:[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*)?['"]([^'"\n]{1,512})['"]/gi;

/**
 * 分析 Bash 命令字符串：
 * - 若所有子命令均为只读/删除检查且无文件重定向 → `{ skipAll: true, outputs: [], inputs: [] }`；
 * - 否则返回明确输出位 `outputs` 与 `-i` 等输入排除 `inputs`。
 */
export function analyzeBashCommand(cmd) {
  const subs = splitShellCommands(cmd);
  if (subs.length === 0) return { skipAll: true, outputs: [], inputs: [] };

  const allReadonly = subs.every((s) => isSubCommandReadonlyOrDelete(s));
  if (allReadonly) {
    return { skipAll: true, outputs: [], inputs: [] };
  }

  const outputs = [];
  const inputs = [];

  for (const sub of subs) {
    if (isSubCommandReadonlyOrDelete(sub)) continue;
    const { tokens, redirectTargets } = sub;
    const { prog, progIdx } = getMainCommandInfo(sub);
    for (const rt of redirectTargets) {
      outputs.push(rt);
    }

    const inputIdxSet = new Set();
    const outputIdxSet = new Set();
    const redirIdxSet = new Set();

    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t.op) {
        redirIdxSet.add(i);
        if (i + 1 < tokens.length && !tokens[i + 1].op) redirIdxSet.add(i + 1);
        continue;
      }
      const txt = t.text;
      // --input=val / --output=val
      const eqIdx = txt.indexOf('=');
      if (!t.quoted && eqIdx > 0 && txt.startsWith('-')) {
        const flag = txt.slice(0, eqIdx);
        const val = txt.slice(eqIdx + 1);
        if (INPUT_OPTION_FLAGS.has(flag) && val) inputs.push(val);
        else if (OUTPUT_OPTION_FLAGS.has(flag) && val) outputs.push(val);
        continue;
      }
      if (!t.quoted && INPUT_OPTION_FLAGS.has(txt) && i + 1 < tokens.length && !tokens[i + 1].op) {
        inputs.push(tokens[i + 1].text);
        inputIdxSet.add(i + 1);
        continue;
      }
      if (!t.quoted && OUTPUT_OPTION_FLAGS.has(txt) && i + 1 < tokens.length && !tokens[i + 1].op) {
        outputs.push(tokens[i + 1].text);
        outputIdxSet.add(i + 1);
        continue;
      }
    }

    // ffmpeg 末位非选项输出参数（排除 -i 输入、重定向与选项值）
    if (prog === 'ffmpeg' || prog === 'ffmpeg.exe') {
      for (let i = tokens.length - 1; i > progIdx; i -= 1) {
        if (redirIdxSet.has(i) || inputIdxSet.has(i) || outputIdxSet.has(i)) continue;
        const tok = tokens[i];
        if (tok.op) continue;
        if (!tok.quoted && tok.text.startsWith('-')) continue;
        // 若前一个是带值选项且并非布尔开关（如 -y / -n / -vn / -an），跳过非媒体参数
        if (mediaKindOfPath(tok.text)) {
          outputs.push(tok.text);
          break;
        }
      }
    }

    // cp / mv / copy / move 末位非选项目标参数（前置非选项源文件排除进 inputs）
    if (prog === 'cp' || prog === 'mv' || prog === 'copy' || prog === 'move') {
      const positional = [];
      for (let i = progIdx + 1; i < tokens.length; i += 1) {
        if (redirIdxSet.has(i)) continue;
        const tok = tokens[i];
        if (tok.op) continue;
        if (!tok.quoted && tok.text.startsWith('-')) continue;
        positional.push(tok.text);
      }
      if (positional.length >= 2) {
        const dest = positional[positional.length - 1];
        for (let i = 0; i < positional.length - 1; i += 1) {
          inputs.push(positional[i]);
        }
        if (mediaKindOfPath(dest)) {
          outputs.push(dest);
        }
      }
    }
  }

  // 脚本字面量提取（savefig / .save / imwrite / write_videofile / screenshot 等）
  const clipped = String(cmd || '').slice(0, MAX_TOOL_TEXT_SCAN_CHARS);
  let m;
  SCRIPT_SAVE_LITERAL_RE.lastIndex = 0;
  while ((m = SCRIPT_SAVE_LITERAL_RE.exec(clipped)) !== null) {
    if (m[1] && mediaKindOfPath(m[1]) && !hasUnexpandedShellPlaceholder(m[1])) {
      outputs.push(m[1]);
    }
  }

  // r361b: 前端 Bash 提取层彻底过滤未展开 Shell/模板占位符与通配符（$var/${...}/$(...)/`...`/%VAR%/!VAR!/{...}/*/?/~/）
  const filteredOutputs = outputs.filter((o) => !hasUnexpandedShellPlaceholder(o));
  return { skipAll: false, outputs: filteredOutputs, inputs };
}

const JSON_MEDIA_PATH_KEYS = new Set([
  'path', 'filepath', 'file_path', 'outputpath', 'output_path',
  'savedpath', 'saved_path', 'savepath', 'save_path',
  'imagepath', 'image_path', 'videopath', 'video_path',
  'audiopath', 'audio_path', 'mediapath', 'media_path',
  'file', 'output', 'out_path', 'outpath', 'dest', 'destination',
  'files', 'paths', 'outputs', 'images', 'videos', 'audios', 'media',
]);

const TOOL_INPUT_OUTPUT_KEYS = new Set([
  'output', 'output_path', 'outputPath', 'save_path', 'savePath', 'out_path', 'outPath',
  'file_path', 'filePath', 'dest', 'destination', 'target_path', 'targetPath',
]);

function extractPathsFromStructuredJson(text) {
  const s = String(text || '').trim().slice(0, MAX_TOOL_TEXT_SCAN_CHARS);
  if (!s || (!s.startsWith('{') && !s.startsWith('['))) return [];
  let obj;
  try { obj = JSON.parse(s); } catch { return []; }
  const found = [];
  let visited = 0;
  const walk = (node, depth, keyMatched) => {
    if (depth > 6 || visited >= 500 || node == null) return;
    visited += 1;
    if (typeof node === 'string') {
      if (keyMatched && node.length <= INLINE_MEDIA_MAX_PATH_LEN && mediaKindOfPath(node)) {
        found.push(node);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (visited >= 500) break;
        walk(item, depth + 1, keyMatched);
      }
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (visited >= 500) break;
        const matched = JSON_MEDIA_PATH_KEYS.has(k.toLowerCase());
        walk(v, depth + 1, matched);
      }
    }
  };
  walk(obj, 0, false);
  return found;
}

// 英文动词要求前非路径/标识符边界且后接冒号或空白（避免把 exported-diagram.svg 等文件名拆成 -diagram.svg）；
// 中文动词允许后接可选冒号或空白（如「已保存至/path/a.png」「已保存至 /path/a.png」）。
const GENERATE_SEMANTIC_PREFIX_RE = /(?:(?:^|(?<=[\s,;:!?()[\]{}<>"'`，。；！？]))(?:saved(?:\s+(?:[A-Za-z0-9_-]+\s+){0,3}(?:to|as))?|wrote(?:\s+(?:[A-Za-z0-9_-]+\s+){0,2}to)?|written\s+to|generated(?:\s+(?:[A-Za-z0-9_-]+\s+){0,2}(?:at|to))?|exported(?:\s+(?:[A-Za-z0-9_-]+\s+){0,2}to)?|rendered(?:\s+(?:[A-Za-z0-9_-]+\s+){0,2}to)?|created(?:\s+(?:[A-Za-z0-9_-]+\s+){0,2}at)?|output(?:\s+to)?)(?:\s*[:：]\s*|\s+)|(?:已保存(?:至|到)?|保存(?:至|到)|生成(?:至|到)|输出(?:至|到)|写入(?:至|到)?|导出(?:至|到))\s*[:：]?\s*)/gi;

const MEDIA_EXT_PATTERN = '(?:png|jpe?g|webp|gif|bmp|avif|svg|mp4|webm|mov|m4v|ogv|mp3|wav|m4a|ogg|flac|aac)';
const MEDIA_EXT_BOUNDARY_RE = new RegExp(`\\.${MEDIA_EXT_PATTERN}(?=$|[\\s,.;:!?\\)\\]\\}>，。；！？])`, 'i');
const QUOTED_MEDIA_PATH_RE = new RegExp(`["'\`]([^"'\\\`\\n\\r]{1,512}\\.${MEDIA_EXT_PATTERN})["'\`]`, 'gi');

const TRAILING_PUNCT_CHARS = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}']);

function stripTrailingPunct(s) {
  const str = String(s || '');
  let end = str.length;
  while (end > 0 && TRAILING_PUNCT_CHARS.has(str[end - 1])) {
    end -= 1;
  }
  return end === str.length ? str : str.slice(0, end);
}

/** 严格 O(N) 线性提取 rest 开头媒体路径（优先无空格 token，若含空格中文/UNIX/Windows 路径则在首个句段边界内截到媒体扩展名，限长 <= INLINE_MEDIA_MAX_PATH_LEN）。 */
function extractLeadingMediaToken(rest) {
  const maxScan = Math.min(rest.length, INLINE_MEDIA_MAX_PATH_LEN + 16);
  let end = 0;
  while (end < maxScan) {
    const ch = rest[end];
    if (
      ch <= ' '
      || ch === '"' || ch === "'" || ch === '`'
      || ch === '(' || ch === ')' || ch === '<' || ch === '>'
      || ch === '[' || ch === ']'
      || ch === '，' || ch === '。' || ch === '；' || ch === '！' || ch === '？'
    ) {
      break;
    }
    end += 1;
  }
  if (end > 0 && end <= INLINE_MEDIA_MAX_PATH_LEN) {
    const firstTok = stripTrailingPunct(rest.slice(0, end));
    if (firstTok && mediaKindOfPath(firstTok)) return firstTok;
  }

  // 支持无引号的含空格路径（如 /tmp/.../工作区 R352 链路/media/out.png 或 C:\My Dir\out.png）
  let segEnd = 0;
  while (segEnd < maxScan) {
    const ch = rest[segEnd];
    if (
      ch === '\n' || ch === '\r'
      || ch === '"' || ch === "'" || ch === '`'
      || ch === '(' || ch === ')' || ch === '<' || ch === '>'
      || ch === '[' || ch === ']'
      || ch === '，' || ch === '。' || ch === '；' || ch === '！' || ch === '？'
      || ch === ';'
    ) {
      break;
    }
    if (ch === ',' && segEnd + 1 < maxScan && rest[segEnd + 1] === ' ') break;
    segEnd += 1;
  }
  if (segEnd === 0 || segEnd > INLINE_MEDIA_MAX_PATH_LEN) return '';
  const seg = rest.slice(0, segEnd);
  const extMatch = MEDIA_EXT_BOUNDARY_RE.exec(seg);
  if (!extMatch) return '';
  const cand = stripTrailingPunct(seg.slice(0, extMatch.index + extMatch[0].length).trim());
  if (!cand || cand.length > INLINE_MEDIA_MAX_PATH_LEN) return '';
  // 含空格路径要求显式路径特征（绝对路径 / 盘符 / 相对 ./ 或含斜杠）
  if (/\s/.test(cand) && !cand.startsWith('/') && !WIN_DRIVE_ABS_RE.test(cand) && !cand.includes('/') && !cand.includes('\\')) {
    return '';
  }
  return mediaKindOfPath(cand) ? cand : '';
}

function extractPathsFromOutputText(rawText, { filterShellPlaceholders = false } = {}) {
  const text = String(rawText || '').slice(0, MAX_TOOL_TEXT_SCAN_CHARS);
  if (!text) return { p4: [], p5: [] };
  const p4 = [];
  const p5 = [];
  const accept = (cand) => Boolean(cand && mediaKindOfPath(cand) && (!filterShellPlaceholders || !hasUnexpandedShellPlaceholder(cand)));

  // P4：紧跟生成语义词后的媒体路径（支持引号含空格与裸路径，严格线性扫描防 ReDoS）
  const lines = text.split('\n');
  for (const line of lines) {
    if (!line) continue;
    GENERATE_SEMANTIC_PREFIX_RE.lastIndex = 0;
    let m;
    while ((m = GENERATE_SEMANTIC_PREFIX_RE.exec(line)) !== null) {
      const rest = line.slice(m.index + m[0].length).trimStart();
      if (!rest) continue;
      if (rest[0] === '"' || rest[0] === "'" || rest[0] === '`') {
        const q = rest[0];
        const end = rest.indexOf(q, 1);
        if (end > 1 && end - 1 <= INLINE_MEDIA_MAX_PATH_LEN) {
          const cand = rest.slice(1, end).trim();
          if (accept(cand)) p4.push(cand);
        }
      } else {
        const cand = extractLeadingMediaToken(rest);
        if (accept(cand)) p4.push(cand);
      }
    }

    // P5：独立行媒体路径
    const trimmed = line.trim();
    if (trimmed && trimmed.length <= 512 && !/[<>"')\]]/.test(trimmed)) {
      const unquoted = (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))
        ? trimmed.slice(1, -1).trim()
        : trimmed;
      if (
        unquoted
        && (unquoted.startsWith('/') || WIN_DRIVE_ABS_RE.test(unquoted) || /^file:\/\//i.test(unquoted) || /^\.\.?[/\\]/.test(unquoted))
        && accept(unquoted)
      ) {
        p5.push(unquoted);
      }
    }

    // P5：引号内媒体路径
    QUOTED_MEDIA_PATH_RE.lastIndex = 0;
    let qm;
    while ((qm = QUOTED_MEDIA_PATH_RE.exec(line)) !== null) {
      const cand = qm[1].trim();
      if (accept(cand)) p5.push(cand);
    }
  }

  return { p4, p5 };
}

function collectTurnToolCalls(turn) {
  const seen = new Set();
  const list = [];
  const push = (tc) => {
    if (!tc || typeof tc !== 'object') return;
    const id = tc.id || '';
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    list.push(tc);
  };
  if (Array.isArray(turn?.blocks)) {
    for (const b of turn.blocks) {
      if (b && b.type === 'tool_use' && b.toolCall) push(b.toolCall);
    }
  }
  if (Array.isArray(turn?.toolCalls)) {
    for (const tc of turn.toolCalls) push(tc);
  }
  return list;
}

/**
 * 综合提取单回合工具调用产出的底部画廊候选条目（来源 2 + 来源 3）：
 * - 跳过未完成、失败、中断与 NON_GENERATING_TOOLS；
 * - 同 toolCall.id 的来源 2 图像块与来源 3 落盘图片路径先按序绑定合并；
 * - 统一扣除正文已内联展示的 `bodyMediaKeys`；
 * - 按高置信 P1→P5 排序去重，并严格截断至 `MAX_GALLERY_ITEMS = 12`。
 * 返回条目数组，每项类型：
 *   - `{ itemType: 'local', mediaKind, isSvg, path, fileName, workspaceRoot, streamUrl, dedupeKey, priority, toolCallId, fallbackImage? }`
 *   - `{ itemType: 'memory-image', mediaKind: 'image', isSvg, mime, src, rawSvg, fingerprint, toolCallId }`
 */
export function extractTurnGalleryItems(turn, {
  workspaceRoot = '',
  sessionId = '',
  isRestricted = false,
  bodyMediaKeys = null,
  userAttachmentPaths = null,
  turnStartedAtMs = undefined,
  turnStartedSource = undefined,
  sanitizeSvg = buildStaticSvgDataUrl,
} = {}) {
  const toolCalls = collectTurnToolCalls(turn);
  if (toolCalls.length === 0) return [];
  const effSessionId = !isRestricted && isUuidString(sessionId) ? sessionId.trim() : '';

  const bodyKeys = bodyMediaKeys instanceof Set ? bodyMediaKeys : new Set();
  const userAttachmentKeys = new Set();
  if (userAttachmentPaths) {
    for (const raw of userAttachmentPaths) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const k = normalizeMediaDedupeKey(raw, { workspaceRoot });
      if (k) userAttachmentKeys.add(k);
      const rawK = normalizeMediaDedupeKey(raw);
      if (rawK) userAttachmentKeys.add(rawK);
    }
  }

  const timeAnchor = (turnStartedAtMs !== undefined || turnStartedSource !== undefined)
    ? {
      turnStartedAtMs: Number.isFinite(turnStartedAtMs) ? turnStartedAtMs : null,
      turnStartedSource: turnStartedSource || null,
    }
    : resolveTurnTimeAnchor(turn);

  // 检测本回合是否包含真实写盘/生图/投递工具（用于 Read 缺 Last-Modified 头的保守展示策略）
  let turnHasWriteOrGenTool = false;
  for (const tc of toolCalls) {
    const n = String(tc?.name || '');
    if (!n || NON_GENERATING_TOOLS.has(n) || n === 'Read') continue;
    if (!tc.result || tc.result.isError === true || tc.result.interrupted === true) continue;
    if (n === 'Bash') {
      const analyzed = analyzeBashCommand(typeof tc.input?.command === 'string' ? tc.input.command : '');
      if (!analyzed.skipAll) {
        turnHasWriteOrGenTool = true;
        break;
      }
    } else {
      turnHasWriteOrGenTool = true;
      break;
    }
  }

  const localCandidates = [];
  const memoryCandidates = [];

  let totalToolImageChars = 0;
  let totalToolImages = 0;
  let readMemoryImagesCount = 0;
  const seenImageFingerprints = new Set();

  for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx += 1) {
    const tc = toolCalls[tcIdx];
    const name = String(tc?.name || '');
    if (!name || NON_GENERATING_TOOLS.has(name)) continue;
    const res = tc.result;
    if (!res || res.isError === true || res.interrupted === true) continue;
    const toolCallId = tc.id || `tc-${tcIdx}`;

    const isReadTool = name === 'Read';
    const isExplicitDelivery = EXPLICIT_DELIVERY_TOOLS.has(name);
    const isHighConfOnly = HIGH_CONFIDENCE_ONLY_TOOLS.has(name);
    const isBashTool = name === 'Bash';
    const isWhitelistDeliveryTool = SESSION_MEDIA_WHITELIST_TOOLS.has(name);

    // Read 工具先检查是否读取了用户本轮上传原图或 UPLOAD_DIR，命中则整条跳过防重复回贴
    if (isReadTool) {
      const readFp = tc.input?.file_path || tc.input?.path || '';
      if (typeof readFp === 'string' && readFp.trim() && isUserUploadedMediaPath(readFp, userAttachmentKeys, workspaceRoot)) {
        continue;
      }
    }

    // 1) 提取来源 2（图像块）
    const rawImages = Array.isArray(res.images) && res.images.length > 0
      ? res.images
      : extractToolResultImages(res.content);
    const tcMemoryImages = [];
    for (const img of rawImages || []) {
      if (totalToolImages >= MAX_GALLERY_ITEMS) break;
      if (isReadTool && readMemoryImagesCount >= MAX_READ_MEMORY_IMAGES_PER_TURN) break;
      const norm = normalizeToolImageBlock(img, sanitizeSvg);
      if (!norm) continue;
      if (seenImageFingerprints.has(norm.fingerprint)) continue;
      if (totalToolImageChars + norm.charSize > MAX_TOOL_IMAGE_TOTAL_CHARS) continue;
      seenImageFingerprints.add(norm.fingerprint);
      totalToolImageChars += norm.charSize;
      totalToolImages += 1;
      if (isReadTool) readMemoryImagesCount += 1;
      tcMemoryImages.push({
        itemType: 'memory-image',
        mediaKind: 'image',
        isSvg: norm.isSvg,
        mime: norm.mime,
        src: norm.src,
        rawSvg: norm.rawSvg,
        fingerprint: norm.fingerprint,
        toolCallId,
        fromReadTool: isReadTool,
        order: tcIdx,
      });
    }

    // 2) 提取来源 3（本地路径候选，附带优先级 P1..P5）
    const tcRawPaths = []; // { raw, priority }
    const inputExcludeKeys = new Set();
    let skipStdout = false;
    let allowP5 = true;

    const addCand = (raw, priority) => {
      if (typeof raw !== 'string' || !raw.trim()) return;
      tcRawPaths.push({ raw: raw.trim(), priority });
    };

    if (isExplicitDelivery) {
      // P1: 显式文件投递工具（SendUserFile / present_files）
      skipStdout = true;
      allowP5 = false;
      const inp = tc.input && typeof tc.input === 'object' ? tc.input : {};
      const pushAny = (val) => {
        if (typeof val === 'string' && mediaKindOfPath(val)) addCand(val, 1);
        else if (Array.isArray(val)) {
          for (const it of val) {
            if (typeof it === 'string' && mediaKindOfPath(it)) addCand(it, 1);
            else if (it && typeof it === 'object') {
              const p = it.path || it.file_path || it.file;
              if (typeof p === 'string' && mediaKindOfPath(p)) addCand(p, 1);
            }
          }
        }
      };
      pushAny(inp.files);
      pushAny(inp.paths);
      pushAny(inp.file);
      pushAny(inp.path);
      pushAny(inp.file_path);
      if (typeof res.content === 'string' && res.content) {
        for (const jp of extractPathsFromStructuredJson(res.content)) {
          addCand(jp, 1);
        }
      }
    } else if (isReadTool) {
      // P3.5: Read 读媒体（受 15 分钟新鲜窗口与排除用户上传原图约束，不扫 stdout）
      skipStdout = true;
      allowP5 = false;
      const fp = tc.input?.file_path || tc.input?.path;
      if (typeof fp === 'string' && mediaKindOfPath(fp)) {
        addCand(fp, 3.5);
      }
    } else if (isHighConfOnly) {
      // Agent / Task / Skill：仅 P2 结构化 JSON + P4 明确生成语义词，严禁 P5 散落日志路径弱匹配
      allowP5 = false;
      const resText = typeof res.content === 'string' ? res.content : '';
      for (const jp of extractPathsFromStructuredJson(resText)) {
        addCand(jp, 2);
      }
    } else if (name === 'Write' || name === 'Edit' || name === 'MultiEdit') {
      skipStdout = true;
      allowP5 = false;
      const fp = tc.input?.file_path || tc.input?.path;
      if (typeof fp === 'string' && mediaKindOfPath(fp)) {
        addCand(fp, 1);
      }
    } else if (isBashTool) {
      // r361b: 关闭 Bash P5 自由文本泛扫，仅保留明确输出位、结构化 JSON 与 P4 明确生成语义，并全面拦截未展开占位符
      allowP5 = false;
      const cmd = typeof tc.input?.command === 'string' ? tc.input.command : '';
      const analyzed = analyzeBashCommand(cmd);
      if (analyzed.skipAll) {
        skipStdout = true;
      } else {
        for (const inp of analyzed.inputs) {
          const parsedInp = parseChatMediaTarget(inp, { workspaceRoot, sessionId: effSessionId, isRestricted });
          if (parsedInp.kind === 'local' && parsedInp.dedupeKey) {
            inputExcludeKeys.add(parsedInp.dedupeKey);
          } else {
            const k = normalizeMediaDedupeKey(inp, { workspaceRoot });
            if (k) inputExcludeKeys.add(k);
          }
        }
        for (const outp of analyzed.outputs) {
          if (!hasUnexpandedShellPlaceholder(outp)) addCand(outp, 3);
        }
      }
    } else {
      // MCP / 生图 / 自定义工具：P2（input 显式输出参数 + result 结构化 JSON）
      if (tc.input && typeof tc.input === 'object') {
        for (const [k, v] of Object.entries(tc.input)) {
          if (TOOL_INPUT_OUTPUT_KEYS.has(k) && typeof v === 'string' && mediaKindOfPath(v)) {
            addCand(v, 2);
          }
        }
      }
      const resText = typeof res.content === 'string' ? res.content : '';
      for (const jp of extractPathsFromStructuredJson(resText)) {
        addCand(jp, 2);
      }
    }

    if (!skipStdout && typeof res.content === 'string' && res.content) {
      if (isBashTool) {
        for (const jp of extractPathsFromStructuredJson(res.content)) {
          if (!hasUnexpandedShellPlaceholder(jp)) addCand(jp, 2);
        }
      }
      const { p4, p5 } = extractPathsFromOutputText(res.content, { filterShellPlaceholders: isBashTool });
      for (const p of p4) addCand(p, 4);
      if (allowP5) {
        for (const p of p5) addCand(p, 5);
      }
    }

    // 解析并按本工具内部去重（保留最高置信度）
    const tcLocalByKey = new Map();
    for (const { raw, priority } of tcRawPaths) {
      if (isBashTool && hasUnexpandedShellPlaceholder(raw)) continue;
      const parsed = parseChatMediaTarget(raw, { workspaceRoot, sessionId: effSessionId, isRestricted });
      if (parsed.kind !== 'local') continue;
      if (inputExcludeKeys.has(parsed.dedupeKey)) continue;
      if (isReadTool && isUserUploadedMediaPath(parsed.path, userAttachmentKeys, workspaceRoot)) continue;
      const prev = tcLocalByKey.get(parsed.dedupeKey);
      if (!prev || priority < prev.priority) {
        tcLocalByKey.set(parsed.dedupeKey, {
          itemType: 'local',
          mediaKind: parsed.mediaKind,
          isSvg: parsed.isSvg,
          path: parsed.path,
          fileName: parsed.fileName,
          workspaceRoot: parsed.workspaceRoot,
          streamUrl: parsed.streamUrl,
          dedupeKey: parsed.dedupeKey,
          priority,
          toolName: name,
          fromReadTool: isReadTool,
          fromBashHeuristic: isBashTool,
          isWhitelistDeliveryTool,
          isDeliveryCandidate: !isReadTool,
          turnHasWriteOrGenTool,
          turnStartedAtMs: timeAnchor.turnStartedAtMs,
          turnStartedSource: timeAnchor.turnStartedSource,
          toolCallId,
          order: tcIdx,
          fallbackImage: null,
        });
      }
    }
    const tcLocalList = [...tcLocalByKey.values()].sort((a, b) => a.priority - b.priority);

    // 3) 同工具调用来源 2 / 来源 3 先按序绑定合并（在扣减正文前执行，确保命中正文时联合条目整体扣除）
    const localImages = tcLocalList.filter((item) => item.mediaKind === 'image');
    const pairedCount = Math.min(localImages.length, tcMemoryImages.length);
    for (let i = 0; i < pairedCount; i += 1) {
      localImages[i].fallbackImage = tcMemoryImages[i];
    }
    for (const item of tcLocalList) {
      localCandidates.push(item);
    }
    for (let i = pairedCount; i < tcMemoryImages.length; i += 1) {
      memoryCandidates.push(tcMemoryImages[i]);
    }
  }

  // 4) 统一扣除正文 bodyMediaKeys（联合条目若落盘路径已在正文展示，整条连同绑定内存图一并扣除）
  const dedupedLocal = new Map();
  for (const item of localCandidates) {
    if (bodyKeys.has(item.dedupeKey)) continue;
    const prev = dedupedLocal.get(item.dedupeKey);
    if (!prev) {
      dedupedLocal.set(item.dedupeKey, item);
    } else {
      if (item.priority < prev.priority) {
        if (!item.fallbackImage && prev.fallbackImage) item.fallbackImage = prev.fallbackImage;
        dedupedLocal.set(item.dedupeKey, item);
      } else if (!prev.fallbackImage && item.fallbackImage) {
        prev.fallbackImage = item.fallbackImage;
      }
    }
  }

  const sortedLocal = [...dedupedLocal.values()].sort((a, b) => (
    a.priority !== b.priority ? a.priority - b.priority : a.order - b.order
  ));

  // 统一 12 项上限：先保留高置信确定性本地候选（P1–P3.5），紧随独立内存图，剩余名额分配给 P4–P5
  const highConfidenceLocal = sortedLocal.filter((item) => item.priority <= 3.5);
  const lowConfidenceLocal = sortedLocal.filter((item) => item.priority > 3.5);
  const combined = [...highConfidenceLocal, ...memoryCandidates, ...lowConfidenceLocal];
  const merged = [];
  for (const item of combined) {
    if (merged.length >= MAX_GALLERY_ITEMS) break;
    merged.push(item);
  }
  return merged;
}

// ── r361b: 公共工作组分组纯函数与折叠行末缩略图提取（TurnInlineMediaHost 与 TurnBubble 单源共用） ──

/**
 * 与 TurnBubble CoworkBlocks 严格同源的工作组切分纯函数：
 * 返回每个 `kind === 'group'` 工作组的 `{ groupKey, segKey, items, toolCallIds }`。
 */
export function resolveTurnWorkGroups(turn) {
  const list = Array.isArray(turn?.blocks) ? turn.blocks : [];
  if (list.length === 0) return [];
  const segs = groupCoworkBlocks(list);
  const groups = [];
  for (const seg of segs) {
    if (seg.kind !== 'group') continue;
    const toolCallIds = [];
    for (const b of seg.items) {
      if (b?.type === 'tool_use' && b.toolCall?.id) {
        toolCallIds.push(b.toolCall.id);
      }
    }
    groups.push({
      groupKey: String(seg.key),
      segKey: seg.key,
      items: seg.items,
      toolCallIds,
    });
  }
  return groups;
}

/**
 * 提取单个工作组内**已完成且非错/非中断**工具产出的图片候选列表（不含音视频，按产出先后保序去重）。
 */
export function extractWorkGroupMediaItems(groupItems, {
  workspaceRoot = '',
  sessionId = '',
  isRestricted = false,
  userAttachmentPaths = null,
  turnStartedAtMs = undefined,
  turnStartedSource = undefined,
  sanitizeSvg = buildStaticSvgDataUrl,
} = {}) {
  if (!Array.isArray(groupItems) || groupItems.length === 0) return [];
  const completedBlocks = [];
  for (const b of groupItems) {
    if (!b || b.type !== 'tool_use' || !b.toolCall) continue;
    const res = b.toolCall.result;
    if (!res || res.isError === true || res.interrupted === true) continue;
    completedBlocks.push(b);
  }
  if (completedBlocks.length === 0) return [];
  // 复用 extractTurnGalleryItems 全部安全/去重/绑定规则，但不过滤正文 bodyMediaKeys（由行末条终态按 promotedMediaKeys 动态扣除）
  const rawItems = extractTurnGalleryItems(
    { blocks: completedBlocks },
    {
      workspaceRoot,
      sessionId,
      isRestricted,
      bodyMediaKeys: null,
      userAttachmentPaths,
      turnStartedAtMs,
      turnStartedSource,
      sanitizeSvg,
    },
  );
  // 折叠行末缩略条仅展示图片（不含音视频），按工具产出先后顺序排序以便最新 N 张准确取尾
  const imagesOnly = rawItems.filter((it) => it && it.mediaKind === 'image');
  imagesOnly.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return imagesOnly;
}

// ── r361b: 无断层三段不放大自然比例贴宽公式与 512 项 LRU 尺寸缓存 ───────────────────

export const ADAPTIVE_ROW_HEIGHT_DEFAULT = 200;
export const ADAPTIVE_ROW_HEIGHT_PORTRAIT = 224;
export const ADAPTIVE_MIN_RATIO = 0.56;
export const ADAPTIVE_MAX_RATIO = 2.20;
export const ADAPTIVE_MIN_CARD_WIDTH = 112;
export const ADAPTIVE_MAX_CARD_WIDTH = 440;
export const ADAPTIVE_MIN_BOX_HEIGHT = 96;
export const NATURAL_DIM_CACHE_MAX = 512;

const naturalDimCache = new Map(); // key -> { nw, nh }

export function getCachedNaturalDim(key) {
  if (!key || !naturalDimCache.has(key)) return null;
  const hit = naturalDimCache.get(key);
  naturalDimCache.delete(key);
  naturalDimCache.set(key, hit);
  return hit;
}

export function setCachedNaturalDim(key, nw, nh) {
  if (!key || !Number.isFinite(nw) || !Number.isFinite(nh) || nw <= 0 || nh <= 0) return;
  naturalDimCache.delete(key);
  naturalDimCache.set(key, { nw: Math.round(nw), nh: Math.round(nh) });
  while (naturalDimCache.size > NATURAL_DIM_CACHE_MAX) {
    naturalDimCache.delete(naturalDimCache.keys().next().value);
  }
}

/** 根据同组已加载可见图片的自然尺寸判定多图目标行高：全竖图（rawRatio < 0.85）取 224px，否则 200px。 */
export function resolveGalleryRowHeight(dimsList) {
  if (!Array.isArray(dimsList) || dimsList.length === 0) return ADAPTIVE_ROW_HEIGHT_DEFAULT;
  let validCount = 0;
  for (const d of dimsList) {
    if (!d || !Number.isFinite(d.nw) || !Number.isFinite(d.nh) || d.nw <= 0 || d.nh <= 0) continue;
    validCount += 1;
    if ((d.nw / d.nh) >= 0.85) return ADAPTIVE_ROW_HEIGHT_DEFAULT;
  }
  return validCount > 0 ? ADAPTIVE_ROW_HEIGHT_PORTRAIT : ADAPTIVE_ROW_HEIGHT_DEFAULT;
}

/**
 * 无断层三段不放大自然比例贴宽尺寸公式：
 * - 加载前缺失自然尺寸：中性占位 200×150 防折行抖动；
 * - 段 1（中小图原尺寸不放大）：nw <= targetW && nh <= rowH → cardW = clamp(nw, 112, 440), boxH = clamp(nh, 96, rowH), fit='natural-contain'；
 * - 段 2（单边超盒短边不足极端细条）：超宽细条收敛 boxH = clamp(round(cardW / rawRatio), 96, rowH)，高瘦细条收敛 cardW = clamp(round(rowH * rawRatio), 112, targetW)，fit='contain'；
 * - 段 3（常规高清图 & 双边足量极端高清图）：cardW = targetW, boxH = rowH，常规 fit='exact'，极端竖图 fit='cover-top'，极端横图 fit='cover-center'。
 */
export function computeAdaptiveImageCardSize(nw, nh, { rowH = ADAPTIVE_ROW_HEIGHT_DEFAULT } = {}) {
  const effRowH = Number.isFinite(rowH) && rowH > 0 ? rowH : ADAPTIVE_ROW_HEIGHT_DEFAULT;
  if (!Number.isFinite(nw) || !Number.isFinite(nh) || nw <= 0 || nh <= 0) {
    return { cardW: 200, boxH: 150, fit: 'loading', rawRatio: 4 / 3 };
  }
  const rawRatio = nw / nh;
  const clampedRatio = Math.max(ADAPTIVE_MIN_RATIO, Math.min(ADAPTIVE_MAX_RATIO, rawRatio));
  const targetW = Math.max(ADAPTIVE_MIN_CARD_WIDTH, Math.min(ADAPTIVE_MAX_CARD_WIDTH, Math.round(effRowH * clampedRatio)));

  // 段 1：中小图原尺寸不放大
  if (nw <= targetW && nh <= effRowH) {
    const cardW = Math.max(ADAPTIVE_MIN_CARD_WIDTH, Math.min(ADAPTIVE_MAX_CARD_WIDTH, Math.round(nw)));
    const boxH = Math.max(ADAPTIVE_MIN_BOX_HEIGHT, Math.min(effRowH, Math.round(nh)));
    return { cardW, boxH, fit: 'natural-contain', rawRatio };
  }

  // 段 2：单边超盒短边不足极端细条（严禁 object-cover 放大短边）
  const isExtremeRatio = rawRatio < ADAPTIVE_MIN_RATIO || rawRatio > ADAPTIVE_MAX_RATIO;
  if (isExtremeRatio && ((nw > targetW && nh < effRowH) || (nh > effRowH && nw < targetW))) {
    if (nw > targetW && nh < effRowH) {
      const cardW = targetW;
      const boxH = Math.max(ADAPTIVE_MIN_BOX_HEIGHT, Math.min(effRowH, Math.round(cardW / rawRatio)));
      return { cardW, boxH, fit: 'contain', rawRatio };
    }
    const cardW = Math.max(ADAPTIVE_MIN_CARD_WIDTH, Math.min(targetW, Math.round(effRowH * rawRatio)));
    const boxH = effRowH;
    return { cardW, boxH, fit: 'contain', rawRatio };
  }

  // 段 3：常规高清图与双边足量极端高清图
  if (!isExtremeRatio) {
    return { cardW: targetW, boxH: effRowH, fit: 'exact', rawRatio };
  }
  return {
    cardW: targetW,
    boxH: effRowH,
    fit: rawRatio < ADAPTIVE_MIN_RATIO ? 'cover-top' : 'cover-center',
    rawRatio,
  };
}

// ── 前端 4 槽 HEAD 探测队列（200 项 30s LRU + 按 dedupeKey 精准订阅失效）与 4 槽 GET 并发加载池 ──

const PROBE_CONCURRENCY = 4;
export const PROBE_CACHE_MAX = 200;
const PROBE_CACHE_TTL_MS = 30_000;

const BLOB_CONCURRENCY = 4;
export const SVG_CACHE_MAX = 200;
export const LIVE_INVALIDATE_DEDUPE_MAX = 500;
export const BLOB_REVOKE_GRACE_MS = 3000;
const RETRY_DELAYS_MS = [250, 700, 1500];
const MAX_RETRY_AFTER_MS = 3000;

let currentAuthScopeKey = 'default';
const probeCache = new Map(); // `${scopeKey}\0${streamUrl}` -> { at, result }
let probeInFlightByFetch = new WeakMap(); // fetchFn -> Map<`${scopeKey}\0${streamUrl}`, { controller, promise, subscribers, settled }>
const activeProbeControllers = new Set();
const svgDataUrlCache = new Map(); // `${scopeKey}\0${streamUrl}` -> dataUrl
// 引用计数 blob 池：`${scopeKey}\0${streamUrl}` -> { refCount, status, promise, controller, src, isSvg, isObjectUrl, revokeTimer, scopeKey }
const blobRefPool = new Map();
const keyListeners = new Map(); // dedupeKey -> Set<fn>
const keyVersionMap = new Map(); // dedupeKey -> number
const liveInvalidateSeen = new Map(); // `${turnUuid}\0${toolUseId}\0${dedupeKey}` -> true (500 LRU)

function scopedCacheKey(streamUrl, scopeOverride) {
  const scope = typeof scopeOverride === 'string' && scopeOverride ? scopeOverride : currentAuthScopeKey;
  return `${scope}\0${streamUrl}`;
}

function streamUrlFromScopedKey(scopedKey) {
  const idx = String(scopedKey || '').indexOf('\0');
  return idx >= 0 ? scopedKey.slice(idx + 1) : String(scopedKey || '');
}

function revokeAllBlobPoolEntriesSync(onlyScope = null) {
  for (const [k, entry] of Array.from(blobRefPool.entries())) {
    if (onlyScope && entry.scopeKey !== onlyScope) continue;
    if (entry.revokeTimer) {
      clearTimeout(entry.revokeTimer);
      entry.revokeTimer = null;
    }
    if (entry.controller) {
      try { entry.controller.abort(); } catch {}
    }
    if (entry.isObjectUrl && entry.src) {
      try { URL.revokeObjectURL(entry.src); } catch {}
    }
    blobRefPool.delete(k);
  }
}

let pageUnloadCleanupInstalled = false;
function ensurePageUnloadBlobCleanup() {
  if (pageUnloadCleanupInstalled || typeof window === 'undefined') return;
  pageUnloadCleanupInstalled = true;
  const cleanup = () => revokeAllBlobPoolEntriesSync(null);
  window.addEventListener('pagehide', cleanup);
  window.addEventListener('beforeunload', cleanup);
}

export function getInlineMediaAuthScope() {
  return currentAuthScopeKey;
}

/**
 * r361b: 按 remoteAuth 鉴权域同步隔离全部内存缓存：切域立即清空 probe/SVG 缓存、中止在途探测并同步吊销全部 blob: URL。
 */
export function syncInlineMediaAuthScope(nextScopeKey) {
  const next = typeof nextScopeKey === 'string' && nextScopeKey ? nextScopeKey : 'default';
  if (next === currentAuthScopeKey) return false;
  currentAuthScopeKey = next;
  probeCache.clear();
  svgDataUrlCache.clear();
  for (const ctrl of Array.from(activeProbeControllers)) {
    try { ctrl.abort(); } catch {}
  }
  activeProbeControllers.clear();
  probeInFlightByFetch = new WeakMap();
  revokeAllBlobPoolEntriesSync(null);
  return true;
}

export function appendMediaVersionParam(streamUrl, ver) {
  if (typeof streamUrl !== 'string' || !streamUrl || !ver) return streamUrl || '';
  const sep = streamUrl.includes('?') ? '&' : '?';
  return `${streamUrl}${sep}_v=${encodeURIComponent(String(ver))}`;
}

function dedupeKeyFromStreamUrl(streamUrl) {
  if (typeof streamUrl !== 'string' || !streamUrl) return '';
  const qIdx = streamUrl.indexOf('?');
  if (qIdx < 0) return normalizeMediaDedupeKey(streamUrl);
  try {
    const params = new URLSearchParams(streamUrl.slice(qIdx + 1));
    const p = params.get('path');
    if (p) return normalizeMediaDedupeKey(p);
  } catch {}
  return '';
}

export function subscribeInlineMediaKey(dedupeKey, listener) {
  if (!dedupeKey || typeof listener !== 'function') return () => {};
  let subs = keyListeners.get(dedupeKey);
  if (!subs) {
    subs = new Set();
    keyListeners.set(dedupeKey, subs);
  }
  subs.add(listener);
  return () => {
    const cur = keyListeners.get(dedupeKey);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) keyListeners.delete(dedupeKey);
  };
}

export function getInlineMediaKeyVersion(dedupeKey) {
  return keyVersionMap.get(dedupeKey) || 0;
}

/**
 * r352 M14: 按路径 / dedupeKey / streamUrl 定向失效 probeCache 与 svgDataUrlCache，
 * 仅通知订阅该 dedupeKey 的卡片重探与刷新（零整屏重渲）。
 */
export function invalidateInlineMediaCache(keysOrPaths = [], workspaceRoot = '') {
  const targetKeys = new Set();
  const list = Array.isArray(keysOrPaths) ? keysOrPaths : [keysOrPaths];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const trimmed = item.trim();
    const kFromUrl = trimmed.includes('/api/files/inline-media')
      ? dedupeKeyFromStreamUrl(trimmed)
      : normalizeMediaDedupeKey(trimmed, { workspaceRoot });
    if (kFromUrl) targetKeys.add(kFromUrl);
    const kRaw = normalizeMediaDedupeKey(trimmed);
    if (kRaw) targetKeys.add(kRaw);
  }
  if (targetKeys.size === 0) return 0;

  for (const scopedKey of Array.from(probeCache.keys())) {
    const k = dedupeKeyFromStreamUrl(streamUrlFromScopedKey(scopedKey));
    if (k && targetKeys.has(k)) probeCache.delete(scopedKey);
  }
  for (const scopedKey of Array.from(svgDataUrlCache.keys())) {
    const k = dedupeKeyFromStreamUrl(streamUrlFromScopedKey(scopedKey));
    if (k && targetKeys.has(k)) svgDataUrlCache.delete(scopedKey);
  }
  for (const [scopedKey, entry] of Array.from(blobRefPool.entries())) {
    const k = dedupeKeyFromStreamUrl(streamUrlFromScopedKey(scopedKey));
    if (k && targetKeys.has(k) && entry.refCount <= 0) {
      if (entry.revokeTimer) { clearTimeout(entry.revokeTimer); entry.revokeTimer = null; }
      if (entry.isObjectUrl && entry.src) { try { URL.revokeObjectURL(entry.src); } catch {} }
      blobRefPool.delete(scopedKey);
    }
  }

  let notified = 0;
  for (const k of targetKeys) {
    const nextVer = (keyVersionMap.get(k) || 0) + 1;
    keyVersionMap.set(k, nextVer);
    const subs = keyListeners.get(k);
    if (subs && subs.size > 0) {
      for (const fn of Array.from(subs)) {
        try { fn(nextVer); notified += 1; } catch {}
      }
    }
  }
  return notified;
}

/**
 * 通道 ③ 增量回合去重门控（仅限 isLiveOrRecent === true 回合调用）：
 * 按 (turnUuid, toolUseId, dedupeKey) 做 500 项 LRU 去重，支持同回合连续覆写同名图且免疫历史水合风暴。
 */
export function shouldTriggerLiveMediaInvalidation(turnUuid, toolUseId, dedupeKey) {
  if (!dedupeKey) return false;
  const sig = `${turnUuid || ''}\0${toolUseId || ''}\0${dedupeKey}`;
  if (liveInvalidateSeen.has(sig)) return false;
  liveInvalidateSeen.set(sig, true);
  while (liveInvalidateSeen.size > LIVE_INVALIDATE_DEDUPE_MAX) {
    liveInvalidateSeen.delete(liveInvalidateSeen.keys().next().value);
  }
  return true;
}

function getProbeInFlightMap(fetchFn) {
  let m = probeInFlightByFetch.get(fetchFn);
  if (!m) {
    m = new Map();
    probeInFlightByFetch.set(fetchFn, m);
  }
  return m;
}

function createConcurrencyPool(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < limit && queue.length > 0) {
      const task = queue.shift();
      if (task.signal?.aborted) {
        task.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        continue;
      }
      active += 1;
      Promise.resolve()
        .then(() => task.run())
        .then(task.resolve, task.reject)
        .finally(() => {
          active -= 1;
          next();
        });
    }
  };
  return (run, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    queue.push({ run, resolve, reject, signal });
    next();
  });
}

const probePool = createConcurrencyPool(PROBE_CONCURRENCY);
const blobPool = createConcurrencyPool(BLOB_CONCURRENCY);

function parseRetryAfterMs(headerVal, attemptIdx) {
  const fallback = RETRY_DELAYS_MS[Math.min(attemptIdx, RETRY_DELAYS_MS.length - 1)];
  if (!headerVal) return fallback;
  const sec = Number(String(headerVal).trim());
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(Math.max(Math.round(sec * 1000), 50), MAX_RETRY_AFTER_MS);
  }
  return fallback;
}

function waitWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function getCachedProbe(streamUrl, scopeOverride) {
  const key = scopedCacheKey(streamUrl, scopeOverride);
  const hit = probeCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= PROBE_CACHE_TTL_MS) {
    probeCache.delete(key);
    return null;
  }
  probeCache.delete(key);
  probeCache.set(key, hit);
  return hit.result;
}

function setCachedProbe(streamUrl, result, scopeOverride) {
  const key = scopedCacheKey(streamUrl, scopeOverride);
  probeCache.delete(key);
  probeCache.set(key, { at: Date.now(), result });
  while (probeCache.size > PROBE_CACHE_MAX) {
    probeCache.delete(probeCache.keys().next().value);
  }
}

export function peekProbeInlineMediaCache(streamUrl, { authScopeKey } = {}) {
  return getCachedProbe(streamUrl, authScopeKey);
}

/**
 * 静默 HEAD 存在性探测（4 槽 FIFO 队列 + 200 项 30s 内存 LRU + 429 有界退避重试 + 引用计数共享 + 鉴权域隔离）。
 * 流式活跃期传 `cacheFailure: false` 时，非 200 探测结果不入缓存，避免瞬态失败污染终态。
 */
export async function probeInlineMedia(streamUrl, {
  signal,
  fetchFn = globalThis.fetch,
  cacheFailure = true,
  authScopeKey = undefined,
} = {}) {
  if (typeof streamUrl !== 'string' || !streamUrl) {
    return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH' };
  }
  if (signal?.aborted) {
    return { ok: false, aborted: true, status: 0, code: 'ABORTED' };
  }
  const scope = typeof authScopeKey === 'string' && authScopeKey ? authScopeKey : currentAuthScopeKey;
  const cached = getCachedProbe(streamUrl, scope);
  if (cached && (cached.ok || cacheFailure)) return cached;

  const flightKey = scopedCacheKey(streamUrl, scope);
  const inFlightMap = typeof fetchFn === 'function' ? getProbeInFlightMap(fetchFn) : null;
  let entry = inFlightMap?.get(flightKey) || null;

  if (!entry) {
    const controller = new AbortController();
    const innerSignal = controller.signal;
    activeProbeControllers.add(controller);
    const runProbe = async () => {
      for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
        if (innerSignal.aborted) {
          return { ok: false, aborted: true, status: 0, code: 'ABORTED' };
        }
        const resp = await probePool(() => fetchFn(streamUrl, { method: 'HEAD', signal: innerSignal }), innerSignal);
        if (resp.status === 429 && attempt < RETRY_DELAYS_MS.length) {
          const delayMs = parseRetryAfterMs(resp.headers?.get?.('Retry-After'), attempt);
          await waitWithAbort(delayMs, innerSignal);
          continue;
        }
        const receivedAtClientMs = Date.now();
        const etag = resp.headers?.get?.('ETag') || '';
        const lastModified = resp.headers?.get?.('Last-Modified') || '';
        const dateHeader = resp.headers?.get?.('Date') || '';
        const parsedLastMod = lastModified ? Date.parse(lastModified) : NaN;
        const parsedDate = dateHeader ? Date.parse(dateHeader) : NaN;
        const lastModifiedMs = Number.isFinite(parsedLastMod) ? parsedLastMod : null;
        const clockOffsetMs = Number.isFinite(parsedDate) ? (parsedDate - receivedAtClientMs) : 0;
        const ver = etag || lastModified || String(receivedAtClientMs);
        const result = resp.ok
          ? {
            ok: true,
            status: resp.status,
            mediaKind: resp.headers?.get?.('X-CGUI-Media-Kind') || '',
            contentType: resp.headers?.get?.('Content-Type') || '',
            etag,
            lastModified,
            lastModifiedMs,
            clockOffsetMs,
            ver,
          }
          : {
            ok: false,
            status: resp.status,
            code: resp.headers?.get?.('X-CGUI-Error-Code') || '',
          };
        if (!innerSignal.aborted && resp.status !== 429 && (resp.ok || entry?.allowCacheFailure)) {
          if (scope === currentAuthScopeKey) {
            setCachedProbe(streamUrl, result, scope);
          }
        }
        return result;
      }
      return { ok: false, status: 429, code: 'MEDIA_READ_BUSY' };
    };

    entry = { controller, promise: null, subscribers: 0, settled: false, allowCacheFailure: Boolean(cacheFailure) };
    const promise = runProbe().catch((err) => {
      if (innerSignal.aborted || err?.name === 'AbortError') {
        return { ok: false, aborted: true, status: 0, code: 'ABORTED' };
      }
      return { ok: false, status: 0, code: 'NETWORK_ERROR' };
    });
    entry.promise = promise;
    inFlightMap?.set(flightKey, entry);
    promise.finally(() => {
      entry.settled = true;
      activeProbeControllers.delete(controller);
      if (inFlightMap?.get(flightKey) === entry) inFlightMap.delete(flightKey);
    });
  } else if (cacheFailure) {
    entry.allowCacheFailure = true;
  }

  entry.subscribers += 1;
  let released = false;
  const detach = (fromAbort) => {
    if (released) return;
    released = true;
    entry.subscribers = Math.max(0, entry.subscribers - 1);
    if (fromAbort && entry.subscribers === 0 && !entry.settled) {
      entry.controller.abort();
      if (inFlightMap?.get(flightKey) === entry) inFlightMap.delete(flightKey);
    }
  };

  if (!signal) {
    try {
      return await entry.promise;
    } finally {
      detach(false);
    }
  }

  return new Promise((resolve) => {
    const onAbort = () => {
      detach(true);
      resolve({ ok: false, aborted: true, status: 0, code: 'ABORTED' });
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then((res) => {
      signal.removeEventListener('abort', onAbort);
      if (!released) {
        detach(false);
        resolve(res);
      }
    });
  });
}

function getCachedSvgDataUrl(streamUrl, scopeOverride) {
  const key = scopedCacheKey(streamUrl, scopeOverride);
  const hit = svgDataUrlCache.get(key);
  if (!hit) return null;
  svgDataUrlCache.delete(key);
  svgDataUrlCache.set(key, hit);
  return hit;
}

function setCachedSvgDataUrl(streamUrl, dataUrl, scopeOverride) {
  const key = scopedCacheKey(streamUrl, scopeOverride);
  svgDataUrlCache.delete(key);
  svgDataUrlCache.set(key, dataUrl);
  while (svgDataUrlCache.size > SVG_CACHE_MAX) {
    svgDataUrlCache.delete(svgDataUrlCache.keys().next().value);
  }
}

/**
 * r361b: 引用计数 blob: URL 池（并发单飞复用 + 归 0 后 3000ms 短宽限延迟回收防交接破图 + 切域/卸载立即同步 revoke）。
 * SVG 走清洗后非同源 data: URL（永不建 blob: URL）。
 */
export function releaseInlineMediaBlob(streamUrl, { authScopeKey = undefined, graceMs = BLOB_REVOKE_GRACE_MS } = {}) {
  if (typeof streamUrl !== 'string' || !streamUrl) return;
  const scope = typeof authScopeKey === 'string' && authScopeKey ? authScopeKey : currentAuthScopeKey;
  const key = scopedCacheKey(streamUrl, scope);
  const entry = blobRefPool.get(key);
  if (!entry) return;
  entry.refCount = Math.max(0, entry.refCount - 1);
  if (entry.refCount > 0) return;

  if (entry.status === 'loading') {
    if (entry.controller) {
      try { entry.controller.abort(); } catch {}
    }
    blobRefPool.delete(key);
    return;
  }

  if (entry.status !== 'ready' || !entry.isObjectUrl || !entry.src) {
    blobRefPool.delete(key);
    return;
  }

  if (entry.scopeKey !== currentAuthScopeKey || !(graceMs > 0)) {
    if (entry.revokeTimer) { clearTimeout(entry.revokeTimer); entry.revokeTimer = null; }
    try { URL.revokeObjectURL(entry.src); } catch {}
    blobRefPool.delete(key);
    return;
  }

  if (!entry.revokeTimer) {
    entry.revokeTimer = setTimeout(() => {
      entry.revokeTimer = null;
      const cur = blobRefPool.get(key);
      if (cur === entry && cur.refCount <= 0) {
        if (cur.isObjectUrl && cur.src) {
          try { URL.revokeObjectURL(cur.src); } catch {}
        }
        blobRefPool.delete(key);
      }
    }, graceMs);
  }
}

export async function acquireInlineMediaBlob(streamUrl, {
  isSvg = false,
  signal,
  fetchFn = globalThis.fetch,
  sanitizeSvg = buildStaticSvgDataUrl,
  createObjectURLFn = (blob) => URL.createObjectURL(blob),
  authScopeKey = undefined,
} = {}) {
  ensurePageUnloadBlobCleanup();
  if (typeof streamUrl !== 'string' || !streamUrl) {
    return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH' };
  }
  if (signal?.aborted) {
    return { ok: false, aborted: true, status: 0, code: 'ABORTED' };
  }
  const scope = typeof authScopeKey === 'string' && authScopeKey ? authScopeKey : currentAuthScopeKey;
  if (isSvg) {
    const cached = getCachedSvgDataUrl(streamUrl, scope);
    if (cached) {
      return { ok: true, src: cached, isSvg: true, isObjectUrl: false };
    }
  }

  const key = scopedCacheKey(streamUrl, scope);
  let entry = blobRefPool.get(key);
  if (entry && entry.status === 'ready' && entry.isObjectUrl && entry.src) {
    if (entry.revokeTimer) {
      clearTimeout(entry.revokeTimer);
      entry.revokeTimer = null;
    }
    entry.refCount += 1;
    return { ok: true, src: entry.src, isSvg: entry.isSvg, isObjectUrl: entry.isObjectUrl };
  }

  if (!entry || entry.status === 'failed') {
    const controller = new AbortController();
    entry = {
      refCount: 0,
      status: 'loading',
      promise: null,
      controller,
      src: '',
      isSvg: Boolean(isSvg),
      isObjectUrl: false,
      revokeTimer: null,
      scopeKey: scope,
    };
    blobRefPool.set(key, entry);
    entry.promise = loadInlineMediaBlob(streamUrl, {
      isSvg,
      signal: controller.signal,
      fetchFn,
      sanitizeSvg,
      createObjectURLFn,
      authScopeKey: scope,
    }).then((res) => {
      // 如果在途期间已切域或池条已被替换，立即撤销孤儿 blob URL
      if (blobRefPool.get(key) !== entry || scope !== currentAuthScopeKey) {
        if (res?.isObjectUrl && res.src) {
          try { URL.revokeObjectURL(res.src); } catch {}
        }
        return { ok: false, aborted: true, status: 0, code: 'ABORTED' };
      }
      if (res?.ok && res.src) {
        entry.status = 'ready';
        entry.src = res.src;
        entry.isSvg = Boolean(res.isSvg);
        entry.isObjectUrl = Boolean(res.isObjectUrl);
        entry.controller = null;
        if (entry.isSvg || !entry.isObjectUrl) {
          // SVG / 非 objectURL 仅利用 blobRefPool 做并发单飞去重，成品唯一驻留受 200 LRU 与失效钩子管控的 svgDataUrlCache
          blobRefPool.delete(key);
        } else if (entry.refCount <= 0) {
          // 全部等待方均在加载完成前取消/释放：位图立即排入宽限或回收
          releaseInlineMediaBlob(streamUrl, { authScopeKey: scope, graceMs: 0 });
        }
        return res;
      }
      entry.status = 'failed';
      entry.controller = null;
      blobRefPool.delete(key);
      return res || { ok: false, status: 0, code: 'NETWORK_ERROR' };
    });
  }

  entry.refCount += 1;
  let detached = false;
  const onAbort = () => {
    if (detached) return;
    detached = true;
    releaseInlineMediaBlob(streamUrl, { authScopeKey: scope });
  };

  if (!signal) {
    const res = await entry.promise;
    if (!res?.ok) {
      if (!detached) {
        detached = true;
        releaseInlineMediaBlob(streamUrl, { authScopeKey: scope });
      }
    }
    return res;
  }

  return new Promise((resolve) => {
    if (signal.aborted) {
      onAbort();
      resolve({ ok: false, aborted: true, status: 0, code: 'ABORTED' });
      return;
    }
    const abortHandler = () => {
      onAbort();
      resolve({ ok: false, aborted: true, status: 0, code: 'ABORTED' });
    };
    signal.addEventListener('abort', abortHandler, { once: true });
    entry.promise.then((res) => {
      signal.removeEventListener('abort', abortHandler);
      if (detached) return;
      if (!res?.ok) {
        detached = true;
        releaseInlineMediaBlob(streamUrl, { authScopeKey: scope });
      }
      resolve(res);
    });
  });
}

/**
 * 前端 4 槽并发 GET 加载池（供图片与 SVG 使用，自动处理 429 Retry-After / 有界退避重试）。
 * - 普通位图：转 objectURL 返回（由调用方卸载时 revokeObjectURL）；
 * - SVG：拉取文本经 buildStaticSvgDataUrl 清洗，返非同源 data: URL（永不建同源 blob:），入 200 项内存 LRU。
 */
export async function loadInlineMediaBlob(streamUrl, {
  isSvg = false,
  signal,
  fetchFn = globalThis.fetch,
  sanitizeSvg = buildStaticSvgDataUrl,
  createObjectURLFn = (blob) => URL.createObjectURL(blob),
  authScopeKey = undefined,
} = {}) {
  if (typeof streamUrl !== 'string' || !streamUrl) {
    return { ok: false, status: 400, code: 'MEDIA_INVALID_PATH' };
  }
  const scope = typeof authScopeKey === 'string' && authScopeKey ? authScopeKey : currentAuthScopeKey;
  if (isSvg) {
    const cached = getCachedSvgDataUrl(streamUrl, scope);
    if (cached) {
      return { ok: true, src: cached, isSvg: true, isObjectUrl: false };
    }
  }

  try {
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (signal?.aborted) {
        return { ok: false, aborted: true, status: 0, code: 'ABORTED' };
      }
      const res = await blobPool(async () => {
        const resp = await fetchFn(streamUrl, { method: 'GET', signal });
        if (resp.status === 429) {
          // 排干/取消 body 释放底层连接
          try { await resp.body?.cancel?.(); } catch {}
          return { retry429: true, retryAfter: resp.headers?.get?.('Retry-After') || '' };
        }
        if (!resp.ok) {
          try { await resp.body?.cancel?.(); } catch {}
          return { ok: false, status: resp.status, code: resp.headers?.get?.('X-CGUI-Error-Code') || '' };
        }
        if (isSvg) {
          const text = await resp.text();
          if (!text || text.length > SVG_MAX_BYTES) {
            return { ok: false, status: 415, code: 'MEDIA_CONTENT_MISMATCH' };
          }
          const cleanUrl = sanitizeSvg(text);
          if (!cleanUrl) {
            return { ok: false, status: 415, code: 'MEDIA_CONTENT_MISMATCH' };
          }
          if (scope === currentAuthScopeKey) {
            setCachedSvgDataUrl(streamUrl, cleanUrl, scope);
          }
          return { ok: true, src: cleanUrl, isSvg: true, isObjectUrl: false };
        }
        const blob = await resp.blob();
        if (!blob || blob.size === 0) {
          return { ok: false, status: 415, code: 'MEDIA_CONTENT_MISMATCH' };
        }
        const objUrl = createObjectURLFn(blob);
        return { ok: true, src: objUrl, isSvg: false, isObjectUrl: true };
      }, signal);

      if (res?.retry429) {
        if (attempt < RETRY_DELAYS_MS.length) {
          const delayMs = parseRetryAfterMs(res.retryAfter, attempt);
          await waitWithAbort(delayMs, signal);
          continue;
        }
        return { ok: false, status: 429, code: 'MEDIA_READ_BUSY' };
      }
      return res;
    }
    return { ok: false, status: 429, code: 'MEDIA_READ_BUSY' };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      return { ok: false, aborted: true, status: 0, code: 'ABORTED' };
    }
    return { ok: false, status: 0, code: 'NETWORK_ERROR' };
  }
}

export function clearInlineMediaCaches() {
  probeCache.clear();
  for (const ctrl of Array.from(activeProbeControllers)) {
    try { ctrl.abort(); } catch {}
  }
  activeProbeControllers.clear();
  probeInFlightByFetch = new WeakMap();
  svgDataUrlCache.clear();
  revokeAllBlobPoolEntriesSync(null);
  naturalDimCache.clear();
  keyListeners.clear();
  keyVersionMap.clear();
  liveInvalidateSeen.clear();
}
