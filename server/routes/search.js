// r364: 跨会话全文检索（mtime 降序 + 无滤态 2s 分桶目录缓存 + rg -l -0 --no-follow 初筛 + 共用流式解析 + 有界并发队列）。
import { Router } from 'express';
import { spawn } from 'node:child_process';
import { readdir, readFile, lstat, realpath, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { parsePrefsJson } from '../utils/prefs-json.js';
import { resolveTool } from '../utils/bundled-tools.js';
import { forEachLineNL, openRegularStream } from '../utils/jsonl-parser.js';
import { isPathWithinRoot } from '../utils/safe-path.js';
import { taskkillExePath } from '../utils/win-cmd.js';
import { getCachedEntry } from '../services/session-index.js';
import {
  stripLegacyPromptArtifacts,
  stripNonWhitespaceControlChars,
} from '../utils/turn-index.js';
import {
  normalizeRelKey,
  normalizeContent,
  isLocalCommandEcho,
  reconstructCommandPrompt,
} from '../services/session-reader.js';

const router = Router();

export const SEARCH_DEFAULT_LIMIT = 60;
export const SEARCH_MAX_LIMIT = 100;
export const SEARCH_MAX_QUERY_LEN = 256;
export const SEARCH_PER_SESSION_MAX_HITS = 5;
export const SEARCH_MAX_CONCURRENT = 2;
export const SEARCH_MAX_QUEUE = 16;
export const SEARCH_TIMEOUT_MS = 10_000;
export const SEARCH_DIR_CACHE_TTL_MS = 2000;

const SNIPPET_RADIUS = 80;
const FIRST_BATCH_SIZE = 16;
const NEXT_BATCH_SIZE = 64;
const MAX_BATCH_ARGS_BYTES = 12 * 1024;
const STREAM_CONCURRENCY = 4;
const LARGE_LINE_THRESHOLD = 64 * 1024;
const SLIDING_WINDOW_THRESHOLD = 256 * 1024;
const SLIDING_WINDOW_CHUNK = 64 * 1024;
const TITLE_LINE_MAX_CHARS = 64 * 1024;
const LONG_DATA_PAYLOAD_MIN_CHARS = 1024;
const RG_STDERR_KEEP_BYTES = 4096;

// 拒绝除 \t (0x09)、\n (0x0A)、\r (0x0D) 外的全部 ASCII 控制字符（防止 \v/\f 被 trim() 剥离绕过）
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const SLASH_CMD_WITH_ARGS_RE = /^\/\S+\s+/;

const POSIX_RG_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR'];
const WIN_RG_ENV_CANONICAL = [
  'SystemRoot',
  'windir',
  'SystemDrive',
  'ComSpec',
  'PATH',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
];

function getProjectsDir() {
  return join(homedir(), '.claude', 'projects');
}

function getPrefsPath() {
  return join(homedir(), '.claude-gui', 'prefs.json');
}

function safeProjectId(s) {
  if (typeof s !== 'string' || !s) return false;
  if (s === '.' || s === '..' || s.startsWith('.')) return false;
  if (s.includes('/') || s.includes('\\') || s.includes('..') || s.includes('\0')) return false;
  if (CONTROL_CHAR_RE.test(s) || /[\t\r\n]/.test(s)) return false;
  return true;
}

function normalizeProjectKey(name, platform = process.platform) {
  const s = String(name || '');
  // 对齐 server/utils/safe-path.js sameProjectDirName：macOS(APFS) 与 Windows(NTFS) 目录名大小写不敏感
  return (platform === 'win32' || platform === 'darwin') ? s.toLowerCase() : s;
}

function isoFromMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  try { return new Date(ms).toISOString(); } catch { return null; }
}

function makeSnippet(text, idx, q) {
  const start = Math.max(0, idx - SNIPPET_RADIUS);
  const end = Math.min(text.length, idx + q.length + SNIPPET_RADIUS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return prefix + stripNonWhitespaceControlChars(text.slice(start, end)).replace(/\s+/g, ' ').trim() + suffix;
}

/** 构造 rg 最小白名单子进程环境（显式剥离 RIPGREP_CONFIG_PATH、代理、密钥与 CLAUDE_* / CGUI_*）。 */
export function buildRgChildEnv(baseEnv = process.env, platform = process.platform) {
  const src = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
  const out = {};
  if (platform === 'win32') {
    const byLower = new Map();
    for (const [k, v] of Object.entries(src)) {
      if (typeof v !== 'string' || !v) continue;
      const kl = k.toLowerCase();
      if (!byLower.has(kl)) byLower.set(kl, v);
    }
    for (const canon of WIN_RG_ENV_CANONICAL) {
      const val = byLower.get(canon.toLowerCase());
      if (val !== undefined) out[canon] = val;
    }
    out.NoDefaultCurrentDirectoryInExePath = '1';
  } else {
    for (const k of POSIX_RG_ENV_KEYS) {
      if (typeof src[k] === 'string' && src[k]) out[k] = src[k];
    }
  }
  return out;
}

/**
 * 严格读取 ~/.claude-gui/prefs.json 中的 hiddenProjects：
 * - ENOENT 或顶层纯对象且 hiddenProjects === undefined → 视为空隐藏集（不阻断搜索）；
 * - 文件不可读、JSON 损坏、顶层非纯非数组对象（含 null/数组）、或 hiddenProjects 非纯字符串数组 → Fail-Closed 抛 SEARCH_PREFS_UNAVAILABLE。
 */
export async function loadHiddenProjectsStrict(prefsFilePath = getPrefsPath(), platform = process.platform) {
  let raw;
  try {
    raw = await readFile(prefsFilePath, 'utf-8');
  } catch (err) {
    if (err?.code === 'ENOENT') return new Set();
    throw Object.assign(new Error('prefs read failed'), { code: 'SEARCH_PREFS_UNAVAILABLE' });
  }
  let parsed;
  try {
    parsed = parsePrefsJson(raw);
  } catch {
    throw Object.assign(new Error('prefs parse failed'), { code: 'SEARCH_PREFS_UNAVAILABLE' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('prefs invalid root'), { code: 'SEARCH_PREFS_UNAVAILABLE' });
  }
  if (parsed.hiddenProjects === undefined) {
    return new Set();
  }
  if (!Array.isArray(parsed.hiddenProjects) || !parsed.hiddenProjects.every((x) => typeof x === 'string')) {
    throw Object.assign(new Error('prefs invalid hiddenProjects'), { code: 'SEARCH_PREFS_UNAVAILABLE' });
  }
  const set = new Set();
  for (const h of parsed.hiddenProjects) {
    set.add(normalizeProjectKey(h, platform));
  }
  return set;
}

/**
 * JSON 前驱与转义安全线性跳过超长（> 1024 字符）的 `"data"` base64 载荷段：
 * - 仅当 `"data"` 开引号前的首个非空白字符为 `{` 或 `,`、冒号后首个非空白字符为未转义 `"` 时才按字符串值扫描；
 * - 正确处理 `\\` 与 `\"` 至真闭合引号；短 `"data"` 字段（<= 1024 字符）完整保留。
 */
export function stripLongJsonDataPayloads(line, minPayloadLen = LONG_DATA_PAYLOAD_MIN_CHARS) {
  if (typeof line !== 'string' || line.length <= minPayloadLen) return line;
  const len = line.length;
  let pos = 0;
  let cursor = 0;
  let chunks = null;

  while (pos < len) {
    const keyPos = line.indexOf('"data"', pos);
    if (keyPos === -1) break;

    // 校验前驱：keyPos 左侧首个非空白字符必须是 '{' 或 ','
    let p = keyPos - 1;
    while (p >= 0 && (line.charCodeAt(p) === 32 || line.charCodeAt(p) === 9 || line.charCodeAt(p) === 13 || line.charCodeAt(p) === 10)) {
      p -= 1;
    }
    if (p < 0 || (line.charCodeAt(p) !== 0x7b && line.charCodeAt(p) !== 0x2c)) {
      pos = keyPos + 6;
      continue;
    }

    // 校验冒号
    let c = keyPos + 6;
    while (c < len && (line.charCodeAt(c) === 32 || line.charCodeAt(c) === 9)) c += 1;
    if (c >= len || line.charCodeAt(c) !== 0x3a) {
      pos = keyPos + 6;
      continue;
    }
    c += 1;
    while (c < len && (line.charCodeAt(c) === 32 || line.charCodeAt(c) === 9)) c += 1;
    if (c >= len || line.charCodeAt(c) !== 0x22) {
      pos = c;
      continue;
    }

    // 线性扫描 JSON 字符串值至真闭合引号（跳过 \\ 与 \"）
    const valStart = c;
    let j = valStart + 1;
    while (j < len) {
      const ch = line.charCodeAt(j);
      if (ch === 0x5c) {
        j += 2;
        continue;
      }
      if (ch === 0x22) break;
      j += 1;
    }
    if (j >= len) {
      // 未闭合的异常超长尾段：若是超长载荷则截去
      if (len - (valStart + 1) > minPayloadLen) {
        if (!chunks) chunks = [];
        chunks.push(line.slice(cursor, valStart + 1));
        cursor = len;
      }
      break;
    }
    const valLen = j - (valStart + 1);
    if (valLen > minPayloadLen) {
      if (!chunks) chunks = [];
      chunks.push(line.slice(cursor, valStart + 1));
      cursor = j; // 保留闭合引号
    }
    pos = j + 1;
  }

  if (!chunks) return line;
  if (cursor < len) chunks.push(line.slice(cursor));
  return chunks.join('');
}

/**
 * 纯 indexOf 预筛（禁 RegExp）：
 * - 行长 <= 64 KiB 直接小写检索；
 * - 行长 > 64 KiB 先做转义安全跳过 > 1024 字符 `"data"` 段；
 * - 跳过后若仍 > 256 KiB，采用固定 64 KiB 块长 + (maxNeedleLen - 1) 字符重叠滑窗逐块检索，彻底消灭巨行堆峰。
 */
export function lineMatchesQueryPrefilter(line, needlesLower) {
  if (!line || !Array.isArray(needlesLower) || needlesLower.length === 0) return false;
  let target = line;
  if (target.length > LARGE_LINE_THRESHOLD) {
    target = stripLongJsonDataPayloads(target);
  }
  if (target.length <= SLIDING_WINDOW_THRESHOLD) {
    const lo = target.toLowerCase();
    for (let i = 0; i < needlesLower.length; i += 1) {
      if (lo.indexOf(needlesLower[i]) !== -1) return true;
    }
    return false;
  }
  let maxNeedleLen = 1;
  for (let i = 0; i < needlesLower.length; i += 1) {
    if (needlesLower[i].length > maxNeedleLen) maxNeedleLen = needlesLower[i].length;
  }
  const overlap = Math.max(0, maxNeedleLen - 1);
  const step = Math.max(1, SLIDING_WINDOW_CHUNK - overlap);
  for (let off = 0; off < target.length; off += step) {
    const slice = target.slice(off, off + SLIDING_WINDOW_CHUNK).toLowerCase();
    for (let i = 0; i < needlesLower.length; i += 1) {
      if (slice.indexOf(needlesLower[i]) !== -1) return true;
    }
    if (off + SLIDING_WINDOW_CHUNK >= target.length) break;
  }
  return false;
}

/** 提取对话记录中的纯文本（跳过 image 块，不丢同条正文）。 */
function extractSearchableContent(obj) {
  if (typeof obj.text === 'string' && obj.text) return obj.text;
  const content = obj.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (let i = 0; i < content.length; i += 1) {
      const b = content[i];
      if (typeof b === 'string') {
        if (b) parts.push(b);
      } else if (b && typeof b === 'object') {
        if (b.type === 'image') continue;
        if ((b.type === 'text' || b.type === undefined) && typeof b.text === 'string' && b.text) {
          parts.push(b.text);
        }
      }
    }
    return parts.join('\n');
  }
  return '';
}

/**
 * 推导 rg 初筛字面量：
 * - 仅当 q 匹配 `/^\/\S+\s+/`（斜杠后至少 1 个非空白字符再跟空白，如 `"/compact auth"`）时，
 *   以首段 token 做宽初筛（如 `"/compact"`），再交由流式解析经 reconstructCommandPrompt 精确匹配完整 q；
 * - 其余情况（含 `"/ foo"`、以 `-` 开头、含引号/反斜杠/正则元字符）按 JSON 字符串转义后的纯字面量检索。
 */
export function resolveRgSearchPattern(q) {
  if (SLASH_CMD_WITH_ARGS_RE.test(q)) {
    const wsIdx = q.search(/\s/);
    const firstTok = wsIdx > 0 ? q.slice(0, wsIdx) : q;
    return {
      rgPattern: JSON.stringify(firstTok).slice(1, -1),
      slashPrefixLower: firstTok.toLowerCase(),
    };
  }
  return {
    rgPattern: JSON.stringify(q).slice(1, -1),
    slashPrefixLower: '',
  };
}

/**
 * 共用单文件流式扫描器（复用 openRegularStream + forEachLineNL，禁 RegExp）：
 * - 全程追踪最后生效 customTitle / aiTitle（后写覆盖、空串清空）；
 * - 满 5 条正文后自动切入轻量标题模式（前置 line.length <= 64 KiB）继续扫至 EOF；
 * - 兼容 obj.type === 'summary' -> matchSource: 'prompt', role: 'user'，与首问去重；
 * - 兼容斜杠命令经 reconstructCommandPrompt 重建匹配；
 * - 定稿：若最后生效标题命中，按「1 条标题 + 前 4 条正文/摘要 = 5 条」，否则最多 5 条。
 */
export async function scanSessionFileForSearch(cand, q, signal) {
  if (signal?.aborted) return [];
  const qLower = q.toLowerCase();
  const escapedQLower = JSON.stringify(q).slice(1, -1).toLowerCase();
  const { slashPrefixLower } = resolveRgSearchPattern(q);
  const needlesLower = [qLower];
  if (escapedQLower !== qLower) needlesLower.push(escapedQLower);
  if (slashPrefixLower && !needlesLower.includes(slashPrefixLower)) needlesLower.push(slashPrefixLower);

  let stream;
  try {
    stream = await openRegularStream(cand.filePath);
  } catch {
    return [];
  }
  if (!stream) return [];

  stream.on('error', () => {});
  if (signal?.aborted) {
    stream.destroy();
    return [];
  }

  let aborted = false;
  const onAbort = () => {
    aborted = true;
    try { stream.destroy(); } catch {}
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  let latestCustomTitle = '';
  let latestAiTitle = '';
  let sawRealUser = false;
  let firstUserMatchedInContent = false;
  let summaryPromptHit = null;
  const contentHits = [];
  const fallbackIso = isoFromMs(cand.mtimeMs);

  try {
    await forEachLineNL(stream, (line) => {
      if (aborted) return false;
      if (!line) return undefined;

      // 轻量标题追踪（所有行始终执行，前置 <= 64 KiB 防讨论 "custom-title" 的巨行误解析）
      if (line.length <= TITLE_LINE_MAX_CHARS && (line.includes('"custom-title"') || line.includes('"ai-title"'))) {
        try {
          const tObj = JSON.parse(line);
          if (tObj?.type === 'custom-title' && typeof tObj.customTitle === 'string') {
            latestCustomTitle = tObj.customTitle.trim();
            return undefined;
          }
          if (tObj?.type === 'ai-title' && typeof tObj.aiTitle === 'string') {
            latestAiTitle = tObj.aiTitle.trim();
            return undefined;
          }
        } catch {
          // 非标题 JSON 行，继续按普通行处理
        }
      }

      // 已收满 5 条正文后自动切轻量标题模式继续扫至 EOF，不再做正文预筛与解析
      if (contentHits.length >= SEARCH_PER_SESSION_MAX_HITS) return undefined;

      // 若尚未识别开场首条用户记录，需留意普通用户行（仅在预筛命中时才 parse）
      if (!lineMatchesQueryPrefilter(line, needlesLower)) {
        // 为避免在开场非命中行漏判 sawRealUser，仅当行很短且包含 "type":"user" 时推进标记成本极低，
        // 若需保持开场 bare 命令精确，检查是否已过开场真实用户
        if (!sawRealUser && line.length <= TITLE_LINE_MAX_CHARS && line.includes('"user"')) {
          try {
            const uObj = JSON.parse(line);
            if (uObj?.type === 'user' && !uObj.isMeta && !uObj.isCompactSummary) {
              const rawText = normalizeContent(uObj.message?.content)
                .filter((c) => c?.type === 'text' && typeof c.text === 'string')
                .map((c) => c.text)
                .join('\n')
                .trim();
              const cmd = reconstructCommandPrompt(rawText, { bareToName: true });
              if ((cmd || (rawText && !isLocalCommandEcho(rawText)))) {
                sawRealUser = true;
              }
            }
          } catch {}
        }
        return undefined;
      }

      let obj;
      try { obj = JSON.parse(line); } catch { return undefined; }
      if (!obj || typeof obj !== 'object') return undefined;

      // 跳过已在上方处理的标题行（防超过 64KiB 的异常标题行漏网）
      if (obj.type === 'custom-title' || obj.type === 'ai-title') return undefined;

      // 续聊摘要行映射为 matchSource: 'prompt', role: 'user'
      if (obj.type === 'summary' && typeof obj.summary === 'string') {
        const cleanSummary = stripNonWhitespaceControlChars(stripLegacyPromptArtifacts(obj.summary));
        const sIdx = cleanSummary.toLowerCase().indexOf(qLower);
        if (sIdx !== -1 && !summaryPromptHit) {
          summaryPromptHit = {
            projectHash: cand.projectHash,
            sessionId: cand.sessionId,
            role: 'user',
            timestamp: obj.timestamp || obj.created_at || fallbackIso,
            snippet: makeSnippet(cleanSummary, sIdx, q),
            matchSource: 'prompt',
            mtimeMs: cand.mtimeMs,
          };
        }
        return undefined;
      }

      if (obj.isMeta || obj.isCompactSummary) return undefined;
      if (obj.type !== 'user' && obj.type !== 'assistant') return undefined;

      const rawText = extractSearchableContent(obj);
      if (!rawText) return undefined;

      let searchText = rawText;
      let isOpeningUser = false;
      if (obj.type === 'user') {
        const trimmedRaw = rawText.trim();
        const cmdPrompt = reconstructCommandPrompt(trimmedRaw, { bareToName: !sawRealUser });
        if (cmdPrompt) {
          searchText = cmdPrompt;
          if (!sawRealUser) {
            sawRealUser = true;
            isOpeningUser = true;
          }
        } else if (isLocalCommandEcho(trimmedRaw)) {
          return undefined;
        } else if (trimmedRaw) {
          if (!sawRealUser) {
            sawRealUser = true;
            isOpeningUser = true;
          }
        }
        // r364: 用户消息匹配与摘录前统一剥离 CGUI_CTX_V1 信封、附件 @绝对路径 段与非空白控制符，杜绝绝对路径泄露
        searchText = stripNonWhitespaceControlChars(stripLegacyPromptArtifacts(searchText));
      } else {
        searchText = stripNonWhitespaceControlChars(searchText);
      }
      if (!searchText.trim()) return undefined;

      const tIdx = searchText.toLowerCase().indexOf(qLower);
      if (tIdx === -1) return undefined;

      if (isOpeningUser) firstUserMatchedInContent = true;
      contentHits.push({
        projectHash: cand.projectHash,
        sessionId: cand.sessionId,
        role: obj.type || obj.role || 'unknown',
        timestamp: obj.timestamp || obj.created_at || null,
        snippet: makeSnippet(searchText, tIdx, q),
        matchSource: 'content',
        mtimeMs: cand.mtimeMs,
      });
      return undefined;
    });
  } catch {
    return [];
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try { stream.destroy(); } catch {}
  }

  if (aborted) return [];

  // 定稿：最后生效标题优先占 1 额（customTitle 覆盖 aiTitle，空串代表清空）
  const effectiveTitle = stripNonWhitespaceControlChars(latestCustomTitle || latestAiTitle || '');
  let titleHit = null;
  if (effectiveTitle) {
    const titleIdx = effectiveTitle.toLowerCase().indexOf(qLower);
    if (titleIdx !== -1) {
      titleHit = {
        projectHash: cand.projectHash,
        sessionId: cand.sessionId,
        role: 'title',
        timestamp: fallbackIso,
        snippet: makeSnippet(effectiveTitle, titleIdx, q),
        matchSource: 'title',
        mtimeMs: cand.mtimeMs,
      };
    }
  }

  const others = [...contentHits];
  if (summaryPromptHit && !firstUserMatchedInContent) {
    // 最多 1 条 prompt；若正文未命中首问则附续聊摘要
    others.push(summaryPromptHit);
  }

  if (titleHit) {
    return [titleHit, ...others.slice(0, SEARCH_PER_SESSION_MAX_HITS - 1)];
  }
  return others.slice(0, SEARCH_PER_SESSION_MAX_HITS);
}

/** 阶段一：只读消费 session-index 内存画像（不扫盘、不提前插队进最终 hits）。 */
function collectStage1MetaHits(cand, q, qLower) {
  const prof = getCachedEntry(cand.filePath, cand.st);
  if (!prof) return null;

  const fallbackIso = isoFromMs(cand.mtimeMs);
  const effectiveTitle = stripNonWhitespaceControlChars(
    (typeof prof.customTitle === 'string' && prof.customTitle.trim())
    || (typeof prof.aiTitle === 'string' && prof.aiTitle.trim())
    || '',
  );

  let titleHit = null;
  if (effectiveTitle) {
    const idx = effectiveTitle.toLowerCase().indexOf(qLower);
    if (idx !== -1) {
      titleHit = {
        projectHash: cand.projectHash,
        sessionId: cand.sessionId,
        role: 'title',
        timestamp: fallbackIso,
        snippet: makeSnippet(effectiveTitle, idx, q),
        matchSource: 'title',
        mtimeMs: cand.mtimeMs,
      };
    }
  }

  let promptHit = null;
  const rawPromptText = (typeof prof.firstUserText200 === 'string' && prof.firstUserText200)
    || (typeof prof.continuationPrompt200 === 'string' && prof.continuationPrompt200)
    || '';
  const promptText = stripNonWhitespaceControlChars(stripLegacyPromptArtifacts(rawPromptText));
  if (promptText) {
    const idx = promptText.toLowerCase().indexOf(qLower);
    if (idx !== -1) {
      promptHit = {
        projectHash: cand.projectHash,
        sessionId: cand.sessionId,
        role: 'user',
        timestamp: prof.firstUserTs || fallbackIso,
        snippet: makeSnippet(promptText, idx, q),
        matchSource: 'prompt',
        mtimeMs: cand.mtimeMs,
      };
    }
  }

  if (!titleHit && !promptHit) return null;
  const list = [];
  if (titleHit) list.push(titleHit);
  if (promptHit) list.push(promptHit);
  return list.slice(0, SEARCH_PER_SESSION_MAX_HITS);
}

// ── 无滤态 2s 分桶候选目录缓存（顶层绑定动态 projectsDir 绝对路径，绝不缓存隐藏滤态）──────────
let dirCacheState = {
  rootKey: '',
  rootReal: '',
  rootMtimeMs: -1,
  rootCtimeMs: -1,
  rootMode: -1,
  rootCachedAt: 0,
  projectNames: [],
  byProject: new Map(), // projectName -> { mtimeMs, cachedAt, files: Cand[] }
};

function resetDirCache(rootKey = '') {
  dirCacheState = {
    rootKey,
    rootReal: '',
    rootMtimeMs: -1,
    rootCtimeMs: -1,
    rootMode: -1,
    rootCachedAt: 0,
    projectNames: [],
    byProject: new Map(),
  };
}

async function enumerateSearchCandidates({
  projectsRoot,
  hiddenSet,
  filterProjectHash,
  signal,
  platform = process.platform,
}) {
  if (dirCacheState.rootKey !== projectsRoot) {
    resetDirCache(projectsRoot);
  }

  let rootSt;
  try {
    rootSt = await lstat(projectsRoot);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      resetDirCache(projectsRoot);
      return { rootReal: '', candidates: [] };
    }
    throw err;
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw Object.assign(new Error('projects root invalid'), { code: 'ENOTDIR' });
  }

  // 实时复核目录读与穿透权限（chmod 000 只改 ctime/mode 不改 mtime，防 2s 缓存掩盖 EACCES）
  try {
    await access(projectsRoot, fsConstants.R_OK | fsConstants.X_OK);
  } catch (err) {
    resetDirCache(projectsRoot);
    throw err;
  }

  let rootReal;
  try {
    rootReal = await realpath(projectsRoot);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      resetDirCache(projectsRoot);
      return { rootReal: '', candidates: [] };
    }
    throw err;
  }

  const now = Date.now();
  let targetProjectNames;

  if (filterProjectHash) {
    // 隐藏项目与不存在目录在调用前或此处直接 200 [] 早退
    if (hiddenSet.has(normalizeProjectKey(filterProjectHash, platform))) {
      return { rootReal, candidates: [] };
    }
    targetProjectNames = [filterProjectHash];
  } else {
    const rootFresh = dirCacheState.rootReal === rootReal
      && dirCacheState.rootMtimeMs === rootSt.mtimeMs
      && dirCacheState.rootCtimeMs === rootSt.ctimeMs
      && dirCacheState.rootMode === rootSt.mode
      && (now - dirCacheState.rootCachedAt) < SEARCH_DIR_CACHE_TTL_MS;
    if (!rootFresh) {
      let entries;
      try {
        entries = await readdir(projectsRoot, { withFileTypes: true });
      } catch (err) {
        if (err?.code === 'ENOENT') {
          resetDirCache(projectsRoot);
          return { rootReal: '', candidates: [] };
        }
        throw err;
      }
      const names = [];
      for (const e of entries) {
        if (!e.name || e.name.startsWith('.')) continue;
        if (!safeProjectId(e.name)) continue;
        // 拒绝符号链接项目目录
        if (e.isSymbolicLink?.() || !e.isDirectory()) continue;
        names.push(e.name);
      }
      dirCacheState.rootReal = rootReal;
      dirCacheState.rootMtimeMs = rootSt.mtimeMs;
      dirCacheState.rootCtimeMs = rootSt.ctimeMs;
      dirCacheState.rootMode = rootSt.mode;
      dirCacheState.rootCachedAt = now;
      dirCacheState.projectNames = names;
      // 清理已消失的子目录桶
      const nameSet = new Set(names);
      for (const k of [...dirCacheState.byProject.keys()]) {
        if (!nameSet.has(k)) dirCacheState.byProject.delete(k);
      }
    }
    // 始终在请求级应用最新 hiddenProjects 过滤（绝不缓存隐藏滤态）
    targetProjectNames = dirCacheState.projectNames.filter(
      (name) => !hiddenSet.has(normalizeProjectKey(name, platform)),
    );
  }

  const candidates = [];
  for (const dirName of targetProjectNames) {
    if (signal?.aborted) return { rootReal, candidates: [] };
    const projPath = join(rootReal, dirName);
    let projSt;
    try {
      projSt = await lstat(projPath);
    } catch {
      dirCacheState.byProject.delete(dirName);
      continue;
    }
    if (projSt.isSymbolicLink() || !projSt.isDirectory()) {
      dirCacheState.byProject.delete(dirName);
      continue;
    }
    if (!isPathWithinRoot(rootReal, projPath, platform)) continue;

    // 经 realpath 解析磁盘真实目录名并再次以规范化口径核验不在 hiddenSet 中，彻底封堵大小写/别名绕过
    let projReal;
    try {
      projReal = await realpath(projPath);
    } catch {
      dirCacheState.byProject.delete(dirName);
      continue;
    }
    if (!isPathWithinRoot(rootReal, projReal, platform)) {
      dirCacheState.byProject.delete(dirName);
      continue;
    }
    const actualDirName = basename(projReal);
    if (
      !safeProjectId(actualDirName)
      || hiddenSet.has(normalizeProjectKey(actualDirName, platform))
      || hiddenSet.has(normalizeProjectKey(dirName, platform))
    ) {
      continue;
    }

    const bucketKey = actualDirName;
    const bucket = dirCacheState.byProject.get(bucketKey);
    const bucketFresh = bucket
      && bucket.mtimeMs === projSt.mtimeMs
      && (now - bucket.cachedAt) < SEARCH_DIR_CACHE_TTL_MS;

    // 2s 目录桶仅缓存 .jsonl 文件名清单（父目录 mtime 未变跳过 readdir）；
    // 单个候选文件始终实时轻量 lstat 复核非软链与最新 mtimeMs/size，避免 2s 内已有文件追加写丢新 mtime 或软链 TOCTOU。
    let jsonlNames;
    if (bucketFresh) {
      jsonlNames = bucket.fileNames;
    } else {
      let names;
      try {
        names = await readdir(projReal);
      } catch {
        continue;
      }
      jsonlNames = [];
      for (const file of names) {
        if (file.endsWith('.jsonl')) jsonlNames.push(file);
      }
      dirCacheState.byProject.set(bucketKey, {
        mtimeMs: projSt.mtimeMs,
        cachedAt: now,
        fileNames: jsonlNames,
      });
    }

    const dirCandidates = new Array(jsonlNames.length);
    await runPool(
      jsonlNames.map((file, idx) => ({ file, idx })),
      16,
      signal,
      async ({ file, idx }) => {
        const filePath = join(projReal, file);
        let st;
        try {
          st = await lstat(filePath);
        } catch {
          return;
        }
        // 双层 lstat 拒软链与非普通文件
        if (st.isSymbolicLink() || !st.isFile()) return;
        if (!isPathWithinRoot(rootReal, filePath, platform)) return;
        const relPath = `${actualDirName}/${file}`;
        dirCandidates[idx] = {
          projectHash: actualDirName,
          sessionId: file.slice(0, -'.jsonl'.length),
          filePath,
          relPath,
          normRel: normalizeRelKey(relPath, { platform }),
          st,
          mtimeMs: st.mtimeMs,
        };
      },
    );
    for (let i = 0; i < dirCandidates.length; i += 1) {
      if (dirCandidates[i]) candidates.push(dirCandidates[i]);
    }
  }

  // 严格按 mtimeMs 降序排列，同时间戳按 normRel 稳定排序
  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.normRel < b.normRel ? -1 : (a.normRel > b.normRel ? 1 : 0)));
  return { rootReal, candidates };
}

/** 按首批 16、后续每批 64 且单批相对路径参数总字节 <= 12 KiB 切批。 */
function buildSearchBatches(candidates) {
  const batches = [];
  let i = 0;
  let batchIdx = 0;
  while (i < candidates.length) {
    const maxCount = batchIdx === 0 ? FIRST_BATCH_SIZE : NEXT_BATCH_SIZE;
    const batch = [];
    let argBytes = 0;
    while (i < candidates.length && batch.length < maxCount) {
      const c = candidates[i];
      const len = Buffer.byteLength(c.relPath, 'utf8') + 1;
      if (batch.length > 0 && argBytes + len > MAX_BATCH_ARGS_BYTES) break;
      batch.push(c);
      argBytes += len;
      i += 1;
    }
    batches.push(batch);
    batchIdx += 1;
  }
  return batches;
}

function killChildProcess(child, platform = process.platform) {
  if (!child || child.killed) return;
  const pid = child.pid;
  if (platform === 'win32' && Number.isSafeInteger(pid) && pid > 0) {
    try {
      const killer = spawn(taskkillExePath(process.env), ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {});
      killer.unref?.();
    } catch {}
    try { child.kill(); } catch {}
    return;
  }
  try { child.kill('SIGTERM'); } catch {}
  const t = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch {}
  }, 200);
  t.unref?.();
  const clearKillTimer = () => clearTimeout(t);
  child.once?.('exit', clearKillTimer);
  child.once?.('close', clearKillTimer);
}

/**
 * 运行单批 `rg -l -0 --no-follow` 文件级初筛：
 * - 固定 shell:false、windowsHide:true、最小白名单环境、`--` 隔离关键词；
 * - 按 0x00 切分 stdout 并经 normalizeRelKey 回查白名单；持续排空 stderr（最多留 4 KiB 内部日志）；
 * - 退出码 0 采信命中、1 判零命中；spawn 报错 / 非主动取消信号异常 / 退出码 >= 2 一律置 fallbackRemaining: true。
 */
export function runRgBatch({
  rgPath,
  cwd,
  rgPattern,
  batch,
  signal,
  platform = process.platform,
  spawnFn = spawn,
  baseEnv = process.env,
}) {
  if (signal?.aborted) {
    return Promise.resolve({ matchedNormRels: new Set(), fallbackRemaining: false, aborted: true });
  }
  const candByNormRel = new Map();
  const relArgs = [];
  for (const c of batch) {
    candByNormRel.set(c.normRel, c);
    relArgs.push(c.relPath);
  }

  const args = [
    '-l',
    '-0',
    '--no-follow',
    '--fixed-strings',
    '--ignore-case',
    '--text',
    '--no-config',
    '--no-ignore',
    '--threads',
    '2',
    '--',
    rgPattern,
    ...relArgs,
  ];

  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    let aborted = false;
    const matchedNormRels = new Set();
    let stdoutTail = Buffer.alloc(0);
    let stderrBytes = 0;

    const done = (result) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      killChildProcess(child, platform);
      done({ matchedNormRels, fallbackRemaining: false, aborted: true });
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      child = spawnFn(rgPath, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        env: buildRgChildEnv(baseEnv, platform),
      });
    } catch {
      done({ matchedNormRels, fallbackRemaining: true, aborted: false });
      return;
    }

    const consumePathBuf = (buf) => {
      if (!buf.length) return;
      const rawRel = buf.toString('utf8');
      const norm = normalizeRelKey(rawRel, { platform });
      if (candByNormRel.has(norm)) {
        matchedNormRels.add(norm);
      }
    };

    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      const buf = stdoutTail.length ? Buffer.concat([stdoutTail, chunk]) : chunk;
      let start = 0;
      for (;;) {
        const nul = buf.indexOf(0x00, start);
        if (nul === -1) break;
        consumePathBuf(buf.subarray(start, nul));
        start = nul + 1;
      }
      stdoutTail = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
    });

    // 持续排空 stderr 防止管道写满死锁，留首 4 KiB 仅内部消费绝不外泄
    child.stderr?.on('data', (chunk) => {
      if (stderrBytes < RG_STDERR_KEEP_BYTES) {
        stderrBytes += chunk.length;
      }
    });

    child.on('error', () => {
      done({ matchedNormRels, fallbackRemaining: !aborted, aborted });
    });

    child.on('close', (code, termSignal) => {
      if (stdoutTail.length) {
        consumePathBuf(stdoutTail);
        stdoutTail = Buffer.alloc(0);
      }
      if (aborted) {
        done({ matchedNormRels, fallbackRemaining: false, aborted: true });
        return;
      }
      // 0 = 正常命中，1 = 正常零命中；其余退出码 (>= 2) 或异常信号一律触发剩余文件流式降级
      const cleanExit = termSignal == null && (code === 0 || code === 1);
      done({
        matchedNormRels,
        fallbackRemaining: !cleanExit,
        aborted: false,
      });
    });
  });
}

async function runPool(items, concurrency, signal, worker) {
  let cursor = 0;
  const count = Math.min(concurrency, items.length);
  const runners = Array.from({ length: count }, async () => {
    while (cursor < items.length && !signal?.aborted) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

// ── 有界并发槽（上限 2）+ 有界 FIFO 队列（上限 16）──────────────────────────────────────
let runtimeHooks = {
  resolveToolFn: resolveTool,
  spawnFn: spawn,
  maxConcurrent: SEARCH_MAX_CONCURRENT,
  maxQueue: SEARCH_MAX_QUEUE,
  timeoutMs: SEARCH_TIMEOUT_MS,
  platform: process.platform,
};

let activeSearches = 0;
const searchWaitQueue = []; // { grant, abort, settled }

function drainSearchQueue() {
  while (activeSearches < runtimeHooks.maxConcurrent && searchWaitQueue.length > 0) {
    const next = searchWaitQueue.shift();
    if (!next || next.settled) continue;
    next.settled = true;
    activeSearches += 1;
    next.grant();
  }
}

function acquireSearchSlot(signal) {
  if (signal?.aborted) return Promise.resolve({ status: 'aborted' });
  if (activeSearches < runtimeHooks.maxConcurrent) {
    activeSearches += 1;
    return Promise.resolve({ status: 'acquired' });
  }
  if (searchWaitQueue.length >= runtimeHooks.maxQueue) {
    return Promise.resolve({ status: 'full' });
  }
  return new Promise((resolve) => {
    const waiter = {
      settled: false,
      grant: () => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        resolve({ status: 'acquired' });
      },
    };
    const onAbort = () => {
      if (waiter.settled) return;
      waiter.settled = true;
      const idx = searchWaitQueue.indexOf(waiter);
      if (idx !== -1) searchWaitQueue.splice(idx, 1);
      resolve({ status: 'aborted' });
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    searchWaitQueue.push(waiter);
  });
}

function releaseSearchSlot() {
  activeSearches = Math.max(0, activeSearches - 1);
  drainSearchQueue();
}

export function _resetSearchStateForTest() {
  resetDirCache('');
  activeSearches = 0;
  while (searchWaitQueue.length > 0) {
    const w = searchWaitQueue.shift();
    if (w && !w.settled) w.settled = true;
  }
  runtimeHooks = {
    resolveToolFn: resolveTool,
    spawnFn: spawn,
    maxConcurrent: SEARCH_MAX_CONCURRENT,
    maxQueue: SEARCH_MAX_QUEUE,
    timeoutMs: SEARCH_TIMEOUT_MS,
    platform: process.platform,
  };
}

export function _setSearchRuntimeHooksForTest(overrides = {}) {
  runtimeHooks = { ...runtimeHooks, ...overrides };
}

/**
 * GET /api/search?q=...&projectHash=...&limit=...
 * 严格按 5 步流水线执行：
 *   1. 400 参数校验（先对原始 rawQ 校验超长与控制字符再 trim）
 *   2. 缺省 q / 短查询 (< 2) 零读盘早退
 *   3. prefs.json 校验（Fail-Closed 500 SEARCH_PREFS_UNAVAILABLE）与指定隐藏项目早退
 *   4. 并发槽（上限 2）+ 有界 FIFO 排队（上限 16，队满快速降级 200 truncated:true）+ 10s 总超时
 *   5. 候选枚举（mtime 降序）+ 阶段一暂存 + 阶段二分批 rg -l -0 --no-follow + 共用流式扫描权威覆盖归并
 */
router.get('/search', async (req, res) => {
  // ── 步骤 1：400 参数校验 ────────────────────────────────────────────────────
  for (const val of Object.values(req.query || {})) {
    if (Array.isArray(val)) {
      return res.status(400).json({ ok: false, code: 'SEARCH_INVALID_QUERY', error: '不允许重复的查询参数' });
    }
  }

  let q = '';
  if (req.query.q !== undefined) {
    if (typeof req.query.q !== 'string') {
      return res.status(400).json({ ok: false, code: 'SEARCH_INVALID_QUERY', error: '搜索关键词必须为字符串' });
    }
    const rawQ = req.query.q;
    if (rawQ.length > SEARCH_MAX_QUERY_LEN || CONTROL_CHAR_RE.test(rawQ)) {
      return res.status(400).json({
        ok: false,
        code: 'SEARCH_INVALID_QUERY',
        error: `搜索关键词不得超过 ${SEARCH_MAX_QUERY_LEN} 字符且不得包含非法控制字符`,
      });
    }
    q = rawQ.trim();
  }

  let filterProjectHash = null;
  if (req.query.projectHash !== undefined) {
    if (!safeProjectId(req.query.projectHash)) {
      return res.status(400).json({ ok: false, code: 'SEARCH_INVALID_QUERY', error: 'projectHash 参数非法' });
    }
    filterProjectHash = req.query.projectHash;
  }

  let limit = SEARCH_DEFAULT_LIMIT;
  if (req.query.limit !== undefined) {
    const rawLimit = req.query.limit;
    if (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit)) {
      return res.status(400).json({ ok: false, code: 'SEARCH_INVALID_QUERY', error: `limit 必须是 1..${SEARCH_MAX_LIMIT} 的整数` });
    }
    const n = Number(rawLimit);
    if (!Number.isSafeInteger(n) || n < 1 || n > SEARCH_MAX_LIMIT) {
      return res.status(400).json({ ok: false, code: 'SEARCH_INVALID_QUERY', error: `limit 必须是 1..${SEARCH_MAX_LIMIT} 的整数` });
    }
    limit = n;
  }

  // ── 步骤 2：缺省 q 或短查询 (< 2) 零读盘早退 ─────────────────────────────────
  if (!q || q.length < 2) {
    return res.json({ q, hits: [], truncated: false });
  }

  // ── 步骤 3：prefs.json 实时校验与隐藏项目早退 ────────────────────────────────
  const platform = runtimeHooks.platform || process.platform;
  let hiddenSet;
  try {
    hiddenSet = await loadHiddenProjectsStrict(getPrefsPath(), platform);
  } catch (err) {
    if (err?.code === 'SEARCH_PREFS_UNAVAILABLE') {
      return res.status(500).json({
        ok: false,
        code: 'SEARCH_PREFS_UNAVAILABLE',
        error: '隐藏工作区配置不可用',
      });
    }
    return res.status(500).json({ ok: false, code: 'SEARCH_FAILED', error: '搜索前置检查失败' });
  }

  if (filterProjectHash && hiddenSet.has(normalizeProjectKey(filterProjectHash, platform))) {
    return res.json({ q, hits: [], truncated: false });
  }

  // ── 步骤 4：并发槽 + FIFO 排队 + 10s 总超时 + 断连取消 ───────────────────────
  const stopCtrl = new AbortController();
  let disconnected = false;
  let timedOut = false;

  const onResponseClose = () => {
    if (!res.writableFinished) {
      disconnected = true;
      stopCtrl.abort();
    }
  };
  res.on('close', onResponseClose);
  if (res.destroyed) onResponseClose();
  if (disconnected) return;

  const timer = setTimeout(() => {
    timedOut = true;
    stopCtrl.abort();
  }, runtimeHooks.timeoutMs);
  timer.unref?.();

  let slotAcquired = false;
  const hits = [];
  let truncated = false;

  try {
    const slot = await acquireSearchSlot(stopCtrl.signal);
    if (disconnected) return;
    if (slot.status === 'full') {
      return res.json({ q, hits: [], truncated: true });
    }
    if (slot.status === 'aborted') {
      if (timedOut) return res.json({ q, hits: [], truncated: true });
      return;
    }
    slotAcquired = true;

    // ── 步骤 5：候选枚举与两阶段检索 ─────────────────────────────────────────
    const projectsRoot = getProjectsDir();
    const { rootReal, candidates } = await enumerateSearchCandidates({
      projectsRoot,
      hiddenSet,
      filterProjectHash,
      signal: stopCtrl.signal,
      platform,
    });
    if (disconnected) return;
    if (timedOut) return res.json({ q, hits: [], truncated: true });
    if (!candidates.length) {
      return res.json({ q, hits: [], truncated: false });
    }

    const qLower = q.toLowerCase();
    // 阶段一：按 sessionKey 暂存内存画像命中（不提前插队进最终 hits）
    const metaHitsBySession = new Map();
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      const stage1 = collectStage1MetaHits(cand, q, qLower);
      if (stage1 && stage1.length > 0) {
        metaHitsBySession.set(cand.normRel, stage1);
      }
    }

    const rgInfo = runtimeHooks.resolveToolFn('rg', { platform });
    const rawRgPath = rgInfo?.installed && typeof rgInfo.path === 'string' && rgInfo.path ? rgInfo.path : null;
    // Windows 下仅接受 .exe 原生可执行文件，避开 .cmd/.bat 垫片
    const rgPath = rawRgPath && (platform !== 'win32' || /\.exe$/i.test(rawRgPath)) ? rawRgPath : null;
    const { rgPattern } = resolveRgSearchPattern(q);
    const batches = buildSearchBatches(candidates);

    for (let bIdx = 0; bIdx < batches.length; bIdx += 1) {
      if (stopCtrl.signal.aborted) break;
      const batch = batches[bIdx];

      let toStreamScan;
      if (!rgPath) {
        toStreamScan = batch;
      } else {
        const rgRes = await runRgBatch({
          rgPath,
          cwd: rootReal,
          rgPattern,
          batch,
          signal: stopCtrl.signal,
          platform,
          spawnFn: runtimeHooks.spawnFn,
        });
        if (stopCtrl.signal.aborted) break;
        if (rgRes.fallbackRemaining) {
          // 退出码 >= 2 / 信号异常 / spawn 失败：本批全部文件（含未命中剩余文件）一律走流式扫描
          toStreamScan = batch;
        } else {
          toStreamScan = batch.filter((c) => rgRes.matchedNormRels.has(c.normRel));
        }
      }

      // 并行流式扫描本批命中文件（并发度 4）
      const scannedByNormRel = new Map();
      if (toStreamScan.length > 0) {
        await runPool(toStreamScan, STREAM_CONCURRENCY, stopCtrl.signal, async (cand) => {
          const fileHits = await scanSessionFileForSearch(cand, q, stopCtrl.signal);
          scannedByNormRel.set(cand.normRel, fileHits);
        });
      }
      if (stopCtrl.signal.aborted) break;

      // 批内严格按 mtimeMs 降序归并（阶段二流式权威覆盖阶段一；未扫的阶段一命中实时 lstat 复验）
      for (let i = 0; i < batch.length; i += 1) {
        if (stopCtrl.signal.aborted) break;
        const cand = batch[i];
        let sessionHits = null;

        if (scannedByNormRel.has(cand.normRel)) {
          sessionHits = scannedByNormRel.get(cand.normRel);
        } else if (metaHitsBySession.has(cand.normRel)) {
          let curSt = null;
          try { curSt = await lstat(cand.filePath); } catch { curSt = null; }
          if (!curSt || curSt.isSymbolicLink() || !curSt.isFile()) {
            sessionHits = null;
          } else if (curSt.size !== cand.st.size || curSt.mtimeMs !== cand.st.mtimeMs) {
            // 文件已变更：废弃旧阶段一结果并实时流式重扫
            sessionHits = await scanSessionFileForSearch(
              { ...cand, st: curSt, mtimeMs: curSt.mtimeMs },
              q,
              stopCtrl.signal,
            );
          } else {
            sessionHits = metaHitsBySession.get(cand.normRel);
          }
        }

        if (sessionHits && sessionHits.length > 0) {
          const capped = sessionHits.slice(0, SEARCH_PER_SESSION_MAX_HITS);
          for (let j = 0; j < capped.length; j += 1) {
            hits.push(capped[j]);
          }
        }
      }

      // 整批归并完毕后再判 limit，保证批内 mtime 顺序完整不被提前打乱
      if (hits.length >= limit) {
        if (hits.length > limit) {
          hits.length = limit;
          truncated = true;
        } else if (bIdx + 1 < batches.length) {
          truncated = true;
        }
        break;
      }
    }

    if (disconnected) return;
    if (timedOut) truncated = true;
    return res.json({ q, hits, truncated });
  } catch {
    if (disconnected) return;
    if (timedOut) {
      return res.json({ q, hits, truncated: true });
    }
    // 脱敏 500：严禁透传绝对路径或 rg stderr
    return res.status(500).json({ ok: false, code: 'SEARCH_FAILED', error: '搜索会话目录失败' });
  } finally {
    clearTimeout(timer);
    res.off('close', onResponseClose);
    if (slotAcquired) releaseSearchSlot();
  }
});

export default router;
