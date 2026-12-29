// r347: 全站结构化折叠上下文芯片单源常量、声明式 CHIP_KIND_SPEC 注册表、颜色色块白名单与路径/配额纯函数（零 React 依赖）

export const CONTEXT_CHIP_LIMITS = Object.freeze({
  MAX_CHIPS_PER_MESSAGE: 20,
  MAX_COMPOSITES_PER_MESSAGE: 6,
  MAX_GROUP_ID_BYTES: 24,
  MAX_META_JSON_BYTES: 32 * 1024,
  MAX_ENVELOPE_TOTAL_BYTES: 32 * 1024,
  MAX_SINGLE_SKELETON_BYTES: 1000,
  MAX_NOTE_CHARS: 2000,
  MAX_SNIPPET_CHARS: 4000,
  MAX_COMPUTED_STYLES: 17,
  MAX_DOM_FALLBACK_NODES: 30_000,
  MAX_CROP_LONG_EDGE: 320,
  MAX_CROP_BYTES: 120 * 1024,
  MAX_COMPOSITE_LONG_EDGE: 2048,
  MAX_COMPOSITE_BYTES: 4 * 1024 * 1024,
  MAX_SVG_XML_BYTES: 512 * 1024,
  MAX_SVG_CANVAS_EDGE: 640,
  MAX_SVG_USE_DEPTH: 2,
  MAX_SVG_USE_TOTAL: 32,
  MAX_SVG_EXPANDED_NODES: 2000,
  MAX_DRAFT_MIRROR_BYTES: 64 * 1024,
  MAX_CANVAS_SNAPSHOT_LRU: 6,
  MAX_TOTAL_ATTACHMENTS: 20,
  MAX_TOTAL_ATTACHMENT_BYTES: 20 * 1024 * 1024,
});

export const COMPUTED_STYLE_WHITELIST = Object.freeze([
  'display',
  'position',
  'width',
  'height',
  'color',
  'background-color',
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'padding',
  'margin',
  'border',
  'border-radius',
  'opacity',
  'fill',
  'stroke',
]);

// 声明式 7 类上下文芯片注册表
export const CHIP_KIND_SPEC = Object.freeze({
  element: Object.freeze({
    kind: 'element',
    label: '元素',
    shortLabel: '元素',
    icon: 'MousePointer2',
    supportsCrop: true,
    supportsStyles: true,
  }),
  canvas: Object.freeze({
    kind: 'canvas',
    label: '画布标注',
    shortLabel: '标注',
    icon: 'Pencil',
    supportsCrop: true,
    supportsStyles: false,
  }),
  'code-comment': Object.freeze({
    kind: 'code-comment',
    label: '代码评论',
    shortLabel: '代码',
    icon: 'Code2',
    supportsCrop: false,
    supportsStyles: false,
  }),
  'doc-comment': Object.freeze({
    kind: 'doc-comment',
    label: '文档评论',
    shortLabel: '文档',
    icon: 'FileText',
    supportsCrop: false,
    supportsStyles: false,
  }),
  'file-ref': Object.freeze({
    kind: 'file-ref',
    label: '文件引用',
    shortLabel: '文件',
    icon: 'AtSign',
    supportsCrop: false,
    supportsStyles: false,
  }),
  terminal: Object.freeze({
    kind: 'terminal',
    label: '终端输出',
    shortLabel: '终端',
    icon: 'Terminal',
    supportsCrop: false,
    supportsStyles: false,
  }),
  'preview-error': Object.freeze({
    kind: 'preview-error',
    label: '预览报错',
    shortLabel: '报错',
    icon: 'AlertTriangle',
    supportsCrop: false,
    supportsStyles: false,
  }),
});

export const VALID_CHIP_KINDS = new Set(Object.keys(CHIP_KIND_SPEC));

// 合法安全 CSS 颜色白名单（用于 Computed styles 迷你色块渲染，杜绝 CSS 注入）
const SAFE_COLOR_RE = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\(\s*\d{1,3}(?:\.\d+)?\s*(?:,\s*\d{1,3}(?:\.\d+)?\s*){2}(?:,\s*(?:0|1|0?\.\d+)\s*)?\)|rgba?\(\s*\d{1,3}(?:\.\d+)?\s+\d{1,3}(?:\.\d+)?\s+\d{1,3}(?:\.\d+)?(?:\s*\/\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\)|hsla?\(\s*\d{1,3}(?:\.\d+)?(?:deg|rad|turn)?[\s,]+\d{1,3}(?:\.\d+)?%[\s,]+\d{1,3}(?:\.\d+)?%(?:\s*[,/]\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\))$/i;

export function extractSafeColorSwatch(cssProp, cssValue) {
  if (typeof cssValue !== 'string') return null;
  const prop = String(cssProp || '').toLowerCase();
  if (prop !== 'color' && prop !== 'background-color' && prop !== 'fill' && prop !== 'stroke' && prop !== 'border-color' && prop !== 'border') {
    return null;
  }
  const trimmed = cssValue.trim();
  if (!trimmed || trimmed === 'transparent' || trimmed === 'none' || trimmed === 'rgba(0, 0, 0, 0)') {
    return null;
  }
  if (SAFE_COLOR_RE.test(trimmed)) return trimmed;
  // 处理简写 border: "1px solid rgb(37, 99, 235)" 中的颜色子串
  if (prop === 'border') {
    const match = trimmed.match(/(#[0-9a-f]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\))/i);
    if (match && SAFE_COLOR_RE.test(match[1].trim())) {
      const candidate = match[1].trim();
      if (candidate !== 'rgba(0, 0, 0, 0)') return candidate;
    }
  }
  return null;
}

/** 跨平台取文件名（按 / 或 \ 切分，兼容 Windows 反斜杠路径）。 */
export function basenameCrossPlatform(p) {
  if (typeof p !== 'string' || !p) return '';
  const cleaned = p.replace(/[/\\]+$/, '');
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] || cleaned;
}

/** 跨平台取父目录路径。 */
export function dirnameCrossPlatform(p) {
  if (typeof p !== 'string' || !p) return '';
  const cleaned = p.replace(/[/\\]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  if (idx < 0) return '';
  if (idx === 0) return '/';
  return cleaned.slice(0, idx);
}

/** 跨平台路径比较键（统一斜杠，Windows 盘符路径大小写不敏感，兼容 macOS /private/var 与 /private/tmp 归一）。 */
export function normalizePathForCompare(p) {
  if (typeof p !== 'string' || !p) return '';
  let s = p.trim();
  if (/^\\\\\?\\[A-Za-z]:/.test(s)) s = s.slice(4);
  s = s.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (s.startsWith('/private/var/') || s.startsWith('/private/tmp/')) {
    s = s.slice('/private'.length);
  }
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, '');
  if (/^[A-Za-z]:\//.test(s) || /^[A-Za-z]:$/.test(s)) {
    return s.toLowerCase();
  }
  return s;
}

export function utf8ByteLength(str) {
  const s = String(str || '');
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(s).length;
  }
  if (typeof globalThis !== 'undefined' && typeof globalThis.Buffer !== 'undefined') {
    return globalThis.Buffer.byteLength(s, 'utf8');
  }
  return s.length;
}

/**
 * 按 Unicode 码点步进（for..of 杜绝劈裂 UTF-16 代理对），按 JSON.stringify + HTML 尖括号转义后的真实 UTF-8 字节截断。
 */
export function truncateByEscapedUtf8Bytes(str, maxBytes) {
  const raw = sanitizeLoneSurrogates(String(str || ''));
  if (maxBytes <= 0) return '';
  const escapedByteLen = (s) => utf8ByteLength(jsonEscapeSafe(s));
  if (escapedByteLen(raw) <= maxBytes) return raw;
  let out = '';
  let used = 2; // JSON 双引号
  for (const ch of raw) {
    const piece = jsonEscapeChar(ch);
    const b = utf8ByteLength(piece);
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out;
}

export function sanitizeLoneSurrogates(str) {
  if (typeof str !== 'string' || !str) return '';
  let hasLone = false;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const nxt = str.charCodeAt(i + 1);
      if (nxt >= 0xdc00 && nxt <= 0xdfff) i += 1;
      else { hasLone = true; break; }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      hasLone = true; break;
    }
  }
  if (!hasLone) return str;
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const nxt = str.charCodeAt(i + 1);
      if (nxt >= 0xdc00 && nxt <= 0xdfff) {
        out += str[i] + str[i + 1];
        i += 1;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      // 跳过孤立低代理
    } else {
      out += str[i];
    }
  }
  return out;
}

function jsonEscapeChar(ch) {
  const s = JSON.stringify(ch).slice(1, -1);
  return s
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function jsonEscapeSafe(val) {
  return JSON.stringify(val)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function createContextChipId(prefix = 'chip') {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function sanitizeChipStyles(rawStyles) {
  if (!Array.isArray(rawStyles)) return [];
  const allowed = new Set(COMPUTED_STYLE_WHITELIST);
  const out = [];
  for (let i = 0; i < rawStyles.length && out.length < CONTEXT_CHIP_LIMITS.MAX_COMPUTED_STYLES; i += 1) {
    const it = rawStyles[i];
    if (!it || typeof it !== 'object') continue;
    const prop = String(it.prop || '').trim().toLowerCase();
    const value = sanitizeLoneSurrogates(String(it.value || '').replace(/[\r\n]+/g, ' ').trim()).slice(0, 80);
    if (prop && value && allowed.has(prop)) {
      out.push({ prop, value });
    }
  }
  return out;
}

export function normalizeContextChip(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = VALID_CHIP_KINDS.has(raw.kind) ? raw.kind : 'file-ref';
  const spec = CHIP_KIND_SPEC[kind];
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : createContextChipId(kind);
  const badgeIndex = Number.isInteger(raw.badgeIndex) && raw.badgeIndex > 0 ? raw.badgeIndex : null;
  const title = sanitizeLoneSurrogates(String(raw.title || raw.elementLabel || raw.label || basenameCrossPlatform(raw.filePath || '') || spec.label).replace(/[\r\n]+/g, ' ').trim()).slice(0, 120);
  const subtitle = sanitizeLoneSurrogates(String(raw.subtitle || '').replace(/[\r\n]+/g, ' ').trim()).slice(0, 160);
  const note = sanitizeLoneSurrogates(String(raw.note || '')).slice(0, CONTEXT_CHIP_LIMITS.MAX_NOTE_CHARS);
  const snippet = sanitizeLoneSurrogates(String(raw.snippet || '')).slice(0, CONTEXT_CHIP_LIMITS.MAX_SNIPPET_CHARS);
  const sensitive = raw.sensitive === true;
  const tagName = typeof raw.tagName === 'string' ? raw.tagName.trim().toLowerCase().slice(0, 32) : '';
  const selector = sensitive
    ? (tagName || 'element')
    : sanitizeLoneSurrogates(String(raw.selector || '').replace(/[\r\n]+/g, ' ').trim()).slice(0, 160);
  const computedStyles = sensitive ? [] : sanitizeChipStyles(raw.computedStyles);

  return {
    id,
    kind,
    badgeIndex,
    groupKey: typeof raw.groupKey === 'string' && raw.groupKey.trim() ? raw.groupKey.trim() : null,
    restoredGroupId: typeof raw.restoredGroupId === 'string' && raw.restoredGroupId.trim()
      ? raw.restoredGroupId.trim().slice(0, CONTEXT_CHIP_LIMITS.MAX_GROUP_ID_BYTES)
      : null,
    restoredCompositeAttachment: raw.restoredCompositeAttachment && typeof raw.restoredCompositeAttachment === 'object'
      ? raw.restoredCompositeAttachment
      : null,
    title: title || spec.label,
    subtitle,
    note,
    snippet,
    tagName,
    selector,
    elementLabel: sensitive ? (tagName || 'element') : sanitizeLoneSurrogates(String(raw.elementLabel || title || '').trim()).slice(0, 100),
    computedStyles,
    sensitive,
    toolType: typeof raw.toolType === 'string' ? raw.toolType : null, // 'select' | 'brush' | 'rect' | 'text'
    canvasLabel: sanitizeLoneSurrogates(String(raw.canvasLabel || '')).slice(0, 200),
    filePath: typeof raw.filePath === 'string' ? raw.filePath : '',
    lineLabel: typeof raw.lineLabel === 'string' ? raw.lineLabel.slice(0, 48) : '',
    startLine: Number.isInteger(raw.startLine) && raw.startLine > 0 ? raw.startLine : null,
    endLine: Number.isInteger(raw.endLine) && raw.endLine > 0 ? raw.endLine : null,
    blockId: typeof raw.blockId === 'string' ? raw.blockId.slice(0, 80) : '',
    url: typeof raw.url === 'string' ? raw.url.slice(0, 512) : '',
    pageTitle: sanitizeLoneSurrogates(String(raw.pageTitle || '')).slice(0, 120),
    // 局部裁图（仅非敏感项允许）：previewUrl 用于即时渲染缩略图，cropBlob 待发送上传，cropAttachment 为已上传落盘引用
    cropPreviewUrl: sensitive ? '' : (typeof raw.cropPreviewUrl === 'string' ? raw.cropPreviewUrl : ''),
    cropBlob: sensitive ? null : (raw.cropBlob || null),
    cropAttachment: sensitive ? null : (raw.cropAttachment && typeof raw.cropAttachment === 'object' ? raw.cropAttachment : null),
    sourceCommentId: typeof raw.sourceCommentId === 'string' ? raw.sourceCommentId : null,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
  };
}

/** 计算给定画布组在全局 20 芯片上限下允许保留的最大标注数量。 */
export function getAvailableCanvasQuota(allChips, groupKey) {
  const list = Array.isArray(allChips) ? allChips : [];
  const otherCount = list.filter((c) => !groupKey || c?.groupKey !== groupKey).length;
  return Math.max(0, CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE - otherCount);
}

/** Send 防空发判据：正文非空 || 任意芯片 note 非空 || 存在任意非空画布 T 文字标注 label || 存在非空内容的功能性上下文芯片（终端/报错/文件引用）。 */
export function canSendAnnotatedMessage({ text = '', chips = [] } = {}) {
  if (typeof text === 'string' && text.trim().length > 0) return true;
  if (!Array.isArray(chips) || chips.length === 0) return false;
  for (const c of chips) {
    if (!c) continue;
    if (typeof c.note === 'string' && c.note.trim().length > 0) return true;
    if ((c.toolType === 'text' || c.kind === 'canvas-text') && typeof c.canvasLabel === 'string' && c.canvasLabel.trim().length > 0) {
      return true;
    }
    if ((c.kind === 'terminal' || c.kind === 'preview-error') && typeof c.snippet === 'string' && c.snippet.trim().length > 0) {
      return true;
    }
    if (c.kind === 'file-ref' && typeof c.filePath === 'string' && c.filePath.trim().length > 0) {
      return true;
    }
  }
  return false;
}

/** 提取可写入 localStorage 的轻量文本镜像（严禁存入 Blob / base64 大图，严格 <= 64 KiB）。 */
export function serializeDraftChipsMirror(chips) {
  if (!Array.isArray(chips) || chips.length === 0) return '[]';
  const slim = chips.slice(0, CONTEXT_CHIP_LIMITS.MAX_CHIPS_PER_MESSAGE).map((c) => ({
    id: c.id,
    kind: c.kind,
    badgeIndex: c.badgeIndex,
    groupKey: null, // 刷新后画布不复存在，降级为独立静态芯片
    restoredGroupId: c.restoredGroupId || null,
    restoredCompositeAttachment: c.restoredCompositeAttachment ? {
      path: c.restoredCompositeAttachment.path,
      name: c.restoredCompositeAttachment.name,
      kind: c.restoredCompositeAttachment.kind || 'image',
      mime: c.restoredCompositeAttachment.mime || 'image/png',
    } : null,
    title: c.title,
    subtitle: c.subtitle,
    note: String(c.note || '').slice(0, 600),
    snippet: String(c.snippet || '').slice(0, 600),
    tagName: c.tagName,
    selector: c.selector,
    elementLabel: c.elementLabel,
    computedStyles: c.computedStyles || [],
    sensitive: Boolean(c.sensitive),
    toolType: c.toolType || null,
    canvasLabel: c.canvasLabel || '',
    filePath: c.filePath || '',
    lineLabel: c.lineLabel || '',
    startLine: c.startLine || null,
    endLine: c.endLine || null,
    blockId: c.blockId || '',
    url: c.url || '',
    pageTitle: c.pageTitle || '',
    cropAttachment: c.cropAttachment ? {
      path: c.cropAttachment.path,
      name: c.cropAttachment.name,
      kind: c.cropAttachment.kind || 'image',
      mime: c.cropAttachment.mime || 'image/png',
    } : null,
    createdAt: c.createdAt,
  }));
  let json = JSON.stringify(slim);
  while (utf8ByteLength(json) > CONTEXT_CHIP_LIMITS.MAX_DRAFT_MIRROR_BYTES && slim.length > 0) {
    slim.pop();
    json = JSON.stringify(slim);
  }
  return json;
}

/**
 * B03 5 级单层 Esc 退场仲裁（画布会话侧）：
 * 严格遵循 级别 1(IME，由调用方前置判断) > 级别 2(画布就地气泡 / T 文字框) > 级别 3(芯片预览浮层避让) > 级别 4(当前激活工具) > 级别 5(底部悬浮工具条)。
 * 返回 'close-text' | 'close-bubble' | 'deactivate-tool' | 'close-toolbar' | null。
 */
export function resolveCanvasEscAction({
  hasModalDialog = false,
  hasPendingText = false,
  hasActiveBubble = false,
  hasChipPopover = false,
  hasActiveTool = false,
  toolbarOpen = false,
} = {}) {
  if (hasModalDialog) return null;
  // 级别 2：优先关闭画布就地 T 文字输入框或批注气泡（绝不因芯片浮层并存而死锁）
  if (hasPendingText) return 'close-text';
  if (hasActiveBubble) return 'close-bubble';
  // 级别 3：若芯片预览浮层打开，避让交由芯片浮层关闭，不穿透退出画布工具
  if (hasChipPopover) return null;
  // 级别 4：退出当前激活工具回纯浏览态
  if (hasActiveTool) return 'deactivate-tool';
  // 级别 5：收起底部悬浮工具条（不穿透关闭右侧面板）
  if (toolbarOpen) return 'close-toolbar';
  return null;
}

/**
 * B03 5 级单层 Esc 退场仲裁（芯片预览浮层侧）：
 * 仅在无模态弹窗且无更高优先级（级别 2）画布气泡 / T 文字框时消费 Esc 关闭芯片浮层。
 */
export function shouldChipPopoverHandleEsc({
  hasModalDialog = false,
  hasCanvasBubbleOrText = false,
  hasActiveChip = false,
} = {}) {
  if (!hasActiveChip || hasModalDialog || hasCanvasBubbleOrText) return false;
  return true;
}
