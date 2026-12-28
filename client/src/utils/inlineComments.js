// r329b: 文件浏览器与产物抽屉统一 1A 行内评论纯函数模块（无 DOM/React 依赖，裸 node 可直接单测）。
import {
  wrapSafeCodeBlock,
  wrapSafeInlineCode,
  resolveComposerTargetKey,
} from './diffAnnotations.js';
import { queueKeyFor, HOME_DRAFT_KEY } from './steerQueue.js';

export const MAX_INLINE_COMMENTS_PER_SESSION = 100;
export const MAX_INLINE_COMMENT_LEN = 2000;
export const MAX_INLINE_SNIPPET_LEN = 4000;
export const MAX_COMMENTABLE_CODE_LINES = 4000;

// 使用无原型对象存储扩展名映射，防御 __proto__ / constructor / toString 等原型键查询。
const EXT_TO_FENCE_LANG = Object.freeze(Object.assign(Object.create(null), {
  js: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  ts: 'ts',
  tsx: 'ts',
  mts: 'ts',
  cts: 'ts',
  md: 'md',
  markdown: 'md',
  py: 'py',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'html',
  htm: 'html',
  sh: 'sh',
  bash: 'sh',
  zsh: 'sh',
  yml: 'yaml',
  yaml: 'yaml',
  sql: 'sql',
  rs: 'rust',
  go: 'go',
  java: 'java',
  xml: 'xml',
  svg: 'xml',
}));

/**
 * 按文件或产物路径/名称的扩展名映射 Markdown 围栏语言。
 * - 兼容 Windows 反斜杠路径与大写扩展名；
 * - 对无扩展名或以点开头且无扩展名（如 .gitignore）返回空串；
 * - 防御 __proto__ / constructor 等原型链键。
 */
export function fenceLangForFile(filePathOrName) {
  if (typeof filePathOrName !== 'string' || !filePathOrName.trim()) return '';
  const base = filePathOrName.trim().split(/[/\\]+/).filter(Boolean).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  const ext = base.slice(dot + 1).toLowerCase();
  return Object.hasOwn(EXT_TO_FENCE_LANG, ext) ? EXT_TO_FENCE_LANG[ext] : '';
}

function normalizePathForCompare(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const unified = p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const isWin = /^[A-Za-z]:/.test(unified) || p.includes('\\');
  return isWin ? unified.toLowerCase() : unified;
}

/**
 * 将磁盘绝对路径裁剪为相对工作区的可读路径（统一 `/` 分隔，兼容 Windows 盘符与大小写）。
 * 若无 rootPath 或目标不在 rootPath 内，则返回统一 `/` 后的清洗路径。
 */
export function normalizeDisplayPath(filePath, rootPath = '') {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  const cleanTarget = filePath.trim().replace(/\\/g, '/');
  if (typeof rootPath === 'string' && rootPath.trim()) {
    const normRoot = normalizePathForCompare(rootPath);
    const normTarget = normalizePathForCompare(filePath);
    if (normRoot && normTarget) {
      const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
      if (normTarget.startsWith(prefix)) {
        const rootCleanLen = rootPath.trim().replace(/\\/g, '/').replace(/\/+$/, '').length;
        const rel = cleanTarget.slice(rootCleanLen).replace(/^\/+/, '');
        if (rel) return rel;
      }
    }
  }
  return cleanTarget;
}

/**
 * 格式化代码行范围标签：单行 `L3`，多行 `L3-L5`，无行号时返回 `选段`。
 */
export function formatCodeLineRangeLabel(startLine, endLine = startLine) {
  const s = Number.isInteger(startLine) && startLine > 0 ? startLine : null;
  const e = Number.isInteger(endLine) && endLine > 0 ? endLine : s;
  if (!s) return '选段';
  const lo = Math.min(s, e);
  const hi = Math.max(s, e);
  return lo === hi ? `L${lo}` : `L${lo}-L${hi}`;
}

function safePositiveInt(v) {
  return Number.isInteger(v) && v > 0 ? v : null;
}

/**
 * 规范化并清洗单条行内评论：
 * - 显式拷贝白名单字段构造新对象，彻底阻断 `__proto__` / `constructor` 等原型污染；
 * - 过滤非对象、数组、空评论与缺失有效 id（当 requireId 为 true）的非法项；
 * - 评论截断上限 2000 字符，代码/文本片段规范换行为 `\n` 并截断上限 4000 字符。
 */
export function normalizeInlineComment(entry, { requireId = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (requireId && !rawId) return null;

  const rawComment = typeof entry.comment === 'string'
    ? entry.comment.trim()
    : String(entry.comment ?? '').trim();
  if (!rawComment) return null;
  const comment = rawComment.length > MAX_INLINE_COMMENT_LEN
    ? rawComment.slice(0, MAX_INLINE_COMMENT_LEN)
    : rawComment;

  const rawSnippet = entry.snippet == null ? '' : String(entry.snippet).replace(/\r\n?/g, '\n');
  const snippet = rawSnippet.length > MAX_INLINE_SNIPPET_LEN
    ? `${rawSnippet.slice(0, MAX_INLINE_SNIPPET_LEN)}\n…(已截断)`
    : rawSnippet;

  const rawStart = safePositiveInt(entry.startLine);
  const rawEnd = safePositiveInt(entry.endLine);
  let startLine = rawStart;
  let endLine = rawEnd ?? rawStart;
  if (startLine && endLine && endLine < startLine) {
    const tmp = startLine;
    startLine = endLine;
    endLine = tmp;
  }

  const rawLineLabel = typeof entry.lineLabel === 'string' ? entry.lineLabel.trim() : '';
  const lineLabel = rawLineLabel || formatCodeLineRangeLabel(startLine, endLine);
  const sourceType = entry.sourceType === 'artifact' ? 'artifact' : 'file';
  const filePath = typeof entry.filePath === 'string' ? entry.filePath.trim() : '';
  const displayName = typeof entry.displayName === 'string' ? entry.displayName.trim() : '';
  const targetId = typeof entry.targetId === 'string' ? entry.targetId.trim() : '';
  const createdAt = typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
    ? entry.createdAt
    : 0;

  return {
    id: rawId,
    sourceType,
    targetId,
    filePath,
    displayName,
    lineLabel,
    startLine,
    endLine,
    snippet,
    comment,
    createdAt,
  };
}

/**
 * 清洗并裁剪单会话评论队列（最多保留最新 MAX_INLINE_COMMENTS_PER_SESSION = 100 条）。
 */
export function clampInlineComments(list, maxCount = MAX_INLINE_COMMENTS_PER_SESSION, opts = undefined) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const cap = Number.isInteger(maxCount) && maxCount > 0 ? maxCount : MAX_INLINE_COMMENTS_PER_SESSION;
  const out = [];
  for (const item of list) {
    const clean = normalizeInlineComment(item, opts);
    if (clean) out.push(clean);
  }
  return out.length > cap ? out.slice(-cap) : out;
}

/**
 * 清洗从 sessionStorage 恢复的评论列表（强制具备合法非空 id）。
 */
export function sanitizeStoredInlineComments(list) {
  return clampInlineComments(list, MAX_INLINE_COMMENTS_PER_SESSION, { requireId: true });
}

function resolveTargetLabel(item) {
  const path = normalizeDisplayPath(item.filePath || '');
  if (path) return path;
  if (item.displayName) return item.displayName;
  return '(未指定目标)';
}

function normalizeSortTarget(item) {
  return resolveTargetLabel(item).replace(/\\/g, '/').toLowerCase();
}

function numericOrInf(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : Number.POSITIVE_INFINITY;
}

/**
 * 格式化单条评论（供旁配「直接填入」立即追加至聊天输入框，不入攒批队列）。
 * 严格使用 wrapSafeInlineCode 与 wrapSafeCodeBlock 防止路径或代码内反引号破坏 Markdown 结构。
 */
export function formatSingleInlineComment(entry) {
  const clean = normalizeInlineComment(entry);
  if (!clean) return '';
  const target = resolveTargetLabel(clean);
  const loc = clean.lineLabel || '选段';
  const lang = fenceLangForFile(clean.filePath || clean.displayName);
  const lines = [`关于 ${wrapSafeInlineCode(target)} **${loc}**：${clean.comment}`];
  if (clean.snippet.trim().length > 0) {
    lines.push(wrapSafeCodeBlock(clean.snippet, lang));
  }
  return lines.join('\n');
}

/**
 * 格式化多条攒批评论（供顶部汇总栏「回填到输入框」打包追加）。
 * - 自动过滤非法与空评论项；
 * - 按规范目标路径分组并稳定字典序排序（未指定目标排在最后）；
 * - 同目标内按行号升序（选段排在具名行号之后）、创建时间升序排列。
 */
export function formatInlineCommentsForPrompt(comments) {
  if (!Array.isArray(comments) || comments.length === 0) return '';

  const valid = [];
  for (let i = 0; i < comments.length; i += 1) {
    const clean = normalizeInlineComment(comments[i]);
    if (clean) valid.push({ ...clean, _order: i });
  }
  if (valid.length === 0) return '';

  const groupsMap = new Map();
  for (const item of valid) {
    const hasTarget = Boolean(item.filePath || item.displayName);
    const key = hasTarget ? normalizeSortTarget(item) : '';
    const displayTarget = resolveTargetLabel(item);
    if (!groupsMap.has(key)) {
      groupsMap.set(key, { key, displayTarget, lang: fenceLangForFile(item.filePath || item.displayName), items: [] });
    }
    groupsMap.get(key).items.push(item);
  }

  const groups = [...groupsMap.values()].sort((a, b) => {
    if (!a.key && b.key) return 1;
    if (a.key && !b.key) return -1;
    return a.key.localeCompare(b.key);
  });

  const sections = ['请根据以下行内评论进行修改或回复：'];
  for (const group of groups) {
    group.items.sort((a, b) => (
      (numericOrInf(a.startLine) - numericOrInf(b.startLine))
      || (numericOrInf(a.endLine) - numericOrInf(b.endLine))
      || (a.createdAt - b.createdAt)
      || (a._order - b._order)
    ));

    const lines = [`### ${wrapSafeInlineCode(group.displayTarget)}`];
    group.items.forEach((item, idx) => {
      const loc = item.lineLabel ? `**${item.lineLabel}**：` : '';
      lines.push(`${idx + 1}. ${loc}${item.comment}`);
      if (item.snippet.trim().length > 0) {
        const lang = fenceLangForFile(item.filePath || item.displayName) || group.lang;
        lines.push(wrapSafeCodeBlock(item.snippet, lang));
      }
    });
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}

/**
 * 计算会话隔离存储键：真会话用 sessionId，草稿会话用 queueKeyFor(activeSession)，首页落 HOME_DRAFT_KEY。
 */
export function inlineCommentSessionKey({ sessionId = null, activeSession = null } = {}) {
  if (typeof sessionId === 'string' && sessionId.trim()) return sessionId.trim();
  if (activeSession && typeof activeSession === 'object') {
    if (activeSession.sessionId) return activeSession.sessionId;
    if (activeSession.projectHash || activeSession.draftId) return queueKeyFor(activeSession);
  }
  return HOME_DRAFT_KEY;
}

/**
 * 解析文件/产物行内评论回填到聊天输入框的唯一 targetKey：
 * - 当存在明确 sessionId 时，复用 diffAnnotations.resolveComposerTargetKey 严格校验对应会话在主区打开，
 *   绝不跨会话静默错填；
 * - 无 sessionId 且未锁定面板时，精确路由到当前聚焦窗格（草稿/会话）或首页 HOME_DRAFT_KEY；
 * - 已锁定面板但对应会话未在主区任何活跃窗格打开时，返回 `{ matched: false, targetKey: null, reason: 'session-not-open' }`。
 */
export function resolveInlineComposerTarget({
  sessionId = null,
  activeSession = null,
  isLocked = false,
  paneSessions = [],
  paneCount = null,
  activeTabIndex = 0,
  selectedSession = null,
} = {}) {
  const targetSid = (typeof sessionId === 'string' && sessionId.trim())
    ? sessionId.trim()
    : (activeSession?.sessionId || null);

  if (targetSid) {
    return resolveComposerTargetKey({
      sessionId: targetSid,
      paneSessions,
      paneCount,
      activeTabIndex,
      selectedSession,
    });
  }

  const panes = Array.isArray(paneSessions) ? paneSessions : [];
  const visibleCount = Number.isInteger(paneCount) && paneCount > 0
    ? Math.min(paneCount, panes.length)
    : panes.length;
  const openPanes = panes.slice(0, visibleCount);
  const safeIdx = Number.isInteger(activeTabIndex) && activeTabIndex >= 0 && activeTabIndex < openPanes.length
    ? activeTabIndex
    : 0;
  const focusedPane = openPanes[safeIdx] || null;

  if (isLocked) {
    if (activeSession?.draftId) {
      const targetKey = queueKeyFor(activeSession);
      const matched = openPanes.find((p) => p && queueKeyFor(p) === targetKey);
      if (matched) return { matched: true, targetKey, reason: 'locked-draft-pane' };
      return { matched: false, targetKey: null, reason: 'session-not-open' };
    }
    if (!focusedPane) return { matched: true, targetKey: HOME_DRAFT_KEY, reason: 'home-draft' };
    return { matched: false, targetKey: null, reason: 'session-not-open' };
  }

  if (focusedPane) {
    return { matched: true, targetKey: queueKeyFor(focusedPane), reason: 'focused-pane' };
  }
  return { matched: true, targetKey: HOME_DRAFT_KEY, reason: 'home-draft' };
}
