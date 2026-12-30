// r352/r354 M2: AI 回复正文文件引用统一安全引擎（反引号、句中裸路径、句中裸 file://）。
// 核心能力（纯 JS，无 React/Node 依赖，裸 node 可直接单测）：
// 1. 窗格级单源 LRU 工作区文件索引 + 单调 authEpoch 异步回写隔离（Fail-Closed）；
// 2. 统一前缀 Trie（前 500 条高优先含空格加速表 + 完整无空格/中文路径 + 唯一短名）与本轮触达 Trie；
// 3. 互斥优先级裁决表 P0 -> P8（首条命中即停）；
// 4. 单趟 O(L) 线性扫描状态机（边界采集与裁决分离 + SKIP_OVERLONG 含空格延续 + 中文邻接/平衡括号保护）。
import {
  FORBIDDEN_URI_SCHEMES,
  determinePathSourceKind,
  isPathWithinRoot,
  normalizeAbsoluteLexicalPath,
  parseLocalPathInput,
  stripTrailingForwardSlashes,
  stripTrailingSlashes,
  validateDecodedLocalPath,
} from './chatLinks.js';

export const WORKSPACE_INDEX_LRU_MAX = 12;
export const WORKSPACE_INDEX_FETCH_LIMIT = 10000;
export const BARE_SPACED_INDEX_LIMIT = 500;
const MAX_OVERFLOW_SPACED_FIRST_WORDS = 8192;
export const MAX_CANDIDATE_LEN = 512;
export const MAX_BLOCK_SCAN_CHARS = 16384;
export const MAX_BLOCK_LINK_MATCHES = 64;

const WS_REFRESH_DEBOUNCE_MS = 3000;

export const FILE_EXT_RE = /^[a-z0-9][a-z0-9_-]{0,11}$/i;
export const HARD_CODE_OPERATOR_RE = /[${}=<>|&;*?"'`]/;

export const CONVENTIONAL_EXTLESS_FILES = Object.freeze(new Set([
  'makefile', 'dockerfile', 'license', 'licence', 'readme', 'changelog',
  'gemfile', 'procfile', 'rakefile', 'vagrantfile', 'justfile', 'jenkinsfile',
  'brewfile', 'podfile', 'cartfile', 'fastfile', 'cmakelists', 'kbuild',
  'build', 'workspace', 'authors', 'contributors', 'notice', 'copying',
  'codeowners',
]));

const PROTOCOL_HEAD_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SCHEME_COLON_HEAD_RE = /^([A-Za-z][A-Za-z0-9+.-]*):/;

function hasForbiddenSchemePrefix(str) {
  const m = SCHEME_COLON_HEAD_RE.exec(str);
  if (!m) return false;
  const scheme = m[1].toLowerCase();
  return scheme === 'mailto' || FORBIDDEN_URI_SCHEMES.has(scheme);
}
const PURE_NUMBER_OR_VERSION_RE = /^v?\d+(?:\.\d+)*$/i;
const DOT_ONLY_RE = /^\.{1,2}[\\/]?$/;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const RAW_ENCODED_SEP_RE = /%2f|%5c/i;
const CJK_PUNCT_SET = new Set([
  '、', '，', '。', '；', '：', '！', '？', '（', '）', '【', '】',
  '《', '》', '「', '」', '『', '』', '“', '”', '‘', '’', '—', '…', '·',
]);
const TRAILING_ASCII_PUNCT_SET = new Set(['.', ',', ';', '!', '?', ':']);
const HARD_ASCII_STOP_SET = new Set(['<', '>', '"', "'", '`', '|', ';', '{', '}']);

// 稳定常量空订阅/空快照（供无条件 useSyncExternalStore 受限态/无工作区时复用）
export const NOOP_SUBSCRIBE = () => () => {};
export const EMPTY_INDEX_SNAPSHOT = Object.freeze({
  root: '',
  rootKey: '',
  status: 'idle',
  files: Object.freeze([]),
  relPathExactMap: new Map(),
  relPathLowerMap: new Map(),
  basenameMap: new Map(),
  bareSpacedExactSet: new Set(),
  bareSpacedLowerSet: new Set(),
  overflowSpacedFirstWords: new Set(),
  pathTrie: null,
  basenameTrie: null,
  truncated: false,
  pathSetSig: '',
  fetchedAt: 0,
});
export const getEmptyWorkspaceIndexSnapshot = () => EMPTY_INDEX_SNAPSHOT;

const _utf8Decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { fatal: false }) : null;

/**
 * 解码 Git `core.quotepath=true` 输出的 C-style 引号路径（如 `"\350\265\204\346\226\231/\346\212\245\345\221\212.md"`）
 * 并统一执行 Unicode NFC 规范化（消除 macOS APFS NFD 与正文 NFC 的码点差异）。
 */
export function unquoteGitPath(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw;
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    const inner = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next >= '0' && next <= '7' && i + 3 < inner.length
          && inner[i + 2] >= '0' && inner[i + 2] <= '7'
          && inner[i + 3] >= '0' && inner[i + 3] <= '7') {
          bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        const escMap = { n: 10, r: 13, t: 9, '\\': 92, '"': 34, a: 7, b: 8, f: 12, v: 11 };
        if (Object.prototype.hasOwnProperty.call(escMap, next)) {
          bytes.push(escMap[next]);
          i += 1;
          continue;
        }
      }
      const code = inner.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else {
        const encoded = new TextEncoder().encode(ch);
        for (const b of encoded) bytes.push(b);
      }
    }
    if (_utf8Decoder) {
      try { s = _utf8Decoder.decode(new Uint8Array(bytes)); } catch {}
    }
  }
  return typeof s.normalize === 'function' ? s.normalize('NFC') : s;
}

function normalizePosixSlashes(p) {
  if (typeof p !== 'string') return '';
  let s = p;
  if (s.startsWith('\\\\?\\UNC\\') || s.startsWith('//?/UNC/')) {
    s = '//' + s.slice(8);
  } else if (s.startsWith('\\\\?\\') || s.startsWith('//?/')) {
    s = s.slice(4);
  }
  const unified = s.replace(/\\/g, '/');
  return typeof unified.normalize === 'function' ? unified.normalize('NFC') : unified;
}

export function normalizeWorkspaceRootForPrefix(workspaceRoot) {
  if (typeof workspaceRoot !== 'string') return '';
  const trimmed = workspaceRoot.trim();
  if (!trimmed) return '';
  const posix = normalizePosixSlashes(trimmed);
  if (posix === '/') return '/';
  if (/^[A-Za-z]:\/+$/.test(posix)) return `${posix[0]}:/`;
  return stripTrailingForwardSlashes(posix);
}

export function workspaceRootKey(workspaceRoot) {
  const norm = normalizeWorkspaceRootForPrefix(workspaceRoot);
  if (!norm) return '';
  return norm.toLowerCase();
}

function isWindowsPathStyle(p) {
  return typeof p === 'string' && (p.includes('\\') || /^[A-Za-z]:(?:\/|$)/.test(p));
}

function isCjkCode(code) {
  return (code >= 0x4E00 && code <= 0x9FFF)
    || (code >= 0x3400 && code <= 0x4DBF)
    || (code >= 0xF900 && code <= 0xFAFF);
}

function isAsciiAlphaNum(code) {
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122);
}

function isHardStopChar(ch) {
  if (!ch) return true;
  if (ch === '\n' || ch === '\r' || ch === '\t') return true;
  if (HARD_ASCII_STOP_SET.has(ch) || CJK_PUNCT_SET.has(ch)) return true;
  return false;
}

function isPathWordPrevBlocker(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (isAsciiAlphaNum(code)) return true;
  return ch === '/' || ch === '\\' || ch === '.' || ch === '_' || ch === '-' || ch === '@';
}

function isPathContinuationChar(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (isAsciiAlphaNum(code)) return true;
  return ch === '_' || ch === '-' || ch === '/' || ch === '\\' || ch === '.';
}

/**
 * 扩展名校验（统一反引号与裸路径：1..12 字符 `[a-z0-9][a-z0-9_-]{0,11}`，排除纯数字版本号）。
 */
export function hasValidFileExt(pathStr) {
  if (typeof pathStr !== 'string' || !pathStr) return false;
  const clean = stripTrailingSlashes(pathStr);
  const lastSlash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const base = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean;
  if (!base) return false;
  if (PURE_NUMBER_OR_VERSION_RE.test(base)) return false;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  const ext = base.slice(dot + 1);
  if (!FILE_EXT_RE.test(ext)) return false;
  // 若末段是纯数字+点号（如 `1.2.3`、`v1.2`）或纯数字小数（如 `3.14`），不视作文件扩展名
  const stem = base.slice(0, dot);
  if (/^\d+$/.test(ext) && /^v?\d+(?:\.\d+)*$/i.test(stem)) return false;
  return true;
}

/**
 * 括号平衡与非代码调用校验：
 * - 允许成对平衡的 `Screenshot (1).png`、`app/(auth)/page.tsx`、`pages/[id].tsx`；
 * - 拦截空括号 `foo()` / `arr[]`、不平衡括号、以及位于末段末尾且无后续扩展名的函数调用/数组下标（如 `foo(1)`、`arr[0]`）。
 */
export function hasValidPathBrackets(pathStr) {
  if (typeof pathStr !== 'string' || !pathStr) return false;
  if (!pathStr.includes('(') && !pathStr.includes(')') && !pathStr.includes('[') && !pathStr.includes(']')) {
    return true;
  }
  const segs = pathStr.split(/[\\/]/);
  for (let sIdx = 0; sIdx < segs.length; sIdx += 1) {
    const seg = segs[sIdx];
    const stack = [];
    for (let i = 0; i < seg.length; i += 1) {
      const ch = seg[i];
      if (ch === '(' || ch === '[') {
        stack.push({ ch, pos: i });
      } else if (ch === ')' || ch === ']') {
        if (stack.length === 0) return false;
        const top = stack.pop();
        if ((ch === ')' && top.ch !== '(') || (ch === ']' && top.ch !== '[')) return false;
        // 拦截空括号 `()` / `[]`
        if (i === top.pos + 1) return false;
      }
    }
    if (stack.length !== 0) return false;
    // 末段以 `)` 或 `]` 结尾（如 `foo(x)` / `arr[0]`，非目录段且无扩展名）一律判定为代码表达式
    const isLastSeg = sIdx === segs.length - 1;
    if (isLastSeg && (seg.endsWith(')') || seg.endsWith(']'))) {
      return false;
    }
  }
  return true;
}

/**
 * 规范化相对路径词法段（折叠 `.` 与 `..`）；若任何 `..` 越出工作区根目录则返回 `{ ok: false, escaped: true }`。
 */
function normalizeRelativeLexicalPath(relPath) {
  if (typeof relPath !== 'string') return { ok: false, escaped: false, normalized: '' };
  const unified = relPath.replace(/\\/g, '/');
  const trailingSlash = unified.length > 1 && unified.endsWith('/');
  const parts = unified.split('/');
  const stack = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) {
        return { ok: false, escaped: true, normalized: '' };
      }
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  if (stack.length === 0) {
    return { ok: false, escaped: false, normalized: '' };
  }
  let normalized = stack.join('/');
  if (trailingSlash) normalized += '/';
  return { ok: true, escaped: false, normalized };
}

// ── 轻量前缀 Trie（字符级小写索引，O(L) 无正则拼接）──────────────────────────
function createTrieNode() {
  return { children: null, values: null };
}

function trieInsert(root, key, value) {
  if (!key || key.length > MAX_CANDIDATE_LEN) return;
  let cur = root;
  const lower = key.toLowerCase();
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i];
    if (!cur.children) cur.children = new Map();
    let next = cur.children.get(ch);
    if (!next) {
      next = createTrieNode();
      cur.children.set(ch, next);
    }
    cur = next;
  }
  if (!cur.values) cur.values = [];
  if (!cur.values.includes(value)) cur.values.push(value);
}

/**
 * 从 `text[start]` 开始在 Trie 中查找所有最长命中长度（支持可选前导 `./` 或 `.\` 跳过）。
 * 返回最长命中的 `{ endOffset, key }` 或 null。
 */
function trieMatchLongest(root, text, start) {
  if (!root || !root.children) return null;
  let cur = root;
  let best = null;
  const maxEnd = Math.min(text.length, start + MAX_CANDIDATE_LEN);
  for (let i = start; i < maxEnd; i += 1) {
    const ch = text[i] === '\\' ? '/' : text[i].toLowerCase();
    const next = cur.children?.get(ch);
    if (!next) break;
    cur = next;
    if (cur.values && cur.values.length > 0) {
      best = { endOffset: i + 1, values: cur.values };
    }
  }
  return best;
}

const touchedTrieCache = new WeakMap();

function getTouchedTrie(turnTouchedFiles) {
  if (!Array.isArray(turnTouchedFiles) || turnTouchedFiles.length === 0) return null;
  let cached = touchedTrieCache.get(turnTouchedFiles);
  if (cached) return cached;
  const pathTrie = createTrieNode();
  const baseCount = new Map();
  for (const item of turnTouchedFiles) {
    if (!item || typeof item.relPath !== 'string' || !item.relPath) continue;
    trieInsert(pathTrie, item.relPath, item.relPath);
    if (item.basenameLower) {
      const list = baseCount.get(item.basenameLower) || [];
      list.push(item);
      baseCount.set(item.basenameLower, list);
    }
  }
  const basenameTrie = createTrieNode();
  for (const list of baseCount.values()) {
    const written = list.filter((it) => it.kind === 'written');
    const uniqueItem = written.length === 1 ? written[0] : (written.length === 0 && list.length === 1 ? list[0] : null);
    if (uniqueItem && uniqueItem.basename) {
      trieInsert(basenameTrie, uniqueItem.basename, uniqueItem.relPath);
    }
  }
  cached = { pathTrie, basenameTrie };
  touchedTrieCache.set(turnTouchedFiles, cached);
  return cached;
}

/**
 * 构建工作区文件索引内存条目（纯函数，单测可直接调用构造测试索引）：
 * - `relPathExactMap` / `relPathLowerMap`：全量精确路径；
 * - `basenameMap`：全量短名索引；
 * - `bareSpacedExactSet` / `bareSpacedLowerSet`：按浅路径深度优先 + 字典序选取前 500 条含空格路径；
 * - `pathTrie` / `basenameTrie`：供单趟 O(L) 裸文本扫描器快速定位含空格/中文/唯一短名边界。
 */
export function buildWorkspaceFileIndexEntry(workspaceRoot, files = [], truncated = false) {
  const root = normalizeWorkspaceRootForPrefix(workspaceRoot);
  const rootKey = workspaceRootKey(root);
  const relPathExactMap = new Map();
  const relPathLowerMap = new Map();
  const basenameMap = new Map();
  const cleanFiles = [];
  const spacedFiles = [];

  for (const raw of Array.isArray(files) ? files : []) {
    if (typeof raw !== 'string') continue;
    const rel = normalizePosixSlashes(unquoteGitPath(raw)).replace(/^\.\//, '').replace(/^\/+/, '');
    if (!rel || rel.endsWith('/')) continue;
    if (relPathExactMap.has(rel)) continue;
    cleanFiles.push(rel);
    relPathExactMap.set(rel, rel);
    if (/\s/.test(rel)) spacedFiles.push(rel);

    const lowerRel = rel.toLowerCase();
    const prevLower = relPathLowerMap.get(lowerRel);
    if (prevLower === undefined) relPathLowerMap.set(lowerRel, rel);
    else relPathLowerMap.set(lowerRel, null);

    const lastSlash = rel.lastIndexOf('/');
    const base = lastSlash >= 0 ? rel.slice(lastSlash + 1) : rel;
    if (base) {
      const baseLower = base.toLowerCase();
      let arr = basenameMap.get(baseLower);
      if (!arr) {
        arr = [];
        basenameMap.set(baseLower, arr);
      }
      arr.push(rel);
    }
  }

  // 浅路径深度优先（`/` 数量升序）+ 字典序选取前 500 条含空格路径作为裸文本加速表
  spacedFiles.sort((a, b) => {
    const da = (a.match(/\//g) || []).length;
    const db = (b.match(/\//g) || []).length;
    if (da !== db) return da - db;
    return a < b ? -1 : (a > b ? 1 : 0);
  });
  const topSpaced = spacedFiles.slice(0, BARE_SPACED_INDEX_LIMIT);
  const bareSpacedExactSet = new Set(topSpaced);
  const bareSpacedLowerSet = new Set(topSpaced.map((p) => p.toLowerCase()));

  // 记录超出前 500 条上限的含空格短名首词（小写有界 Set），仅对真实超限含空格首词启用无斜杠前瞻，
  // 避免英文正文普通词（Open / See / Please）误吞后方合法唯一短名。
  const overflowSpacedFirstWords = new Set();
  if (spacedFiles.length > BARE_SPACED_INDEX_LIMIT) {
    for (let idx = BARE_SPACED_INDEX_LIMIT; idx < spacedFiles.length; idx += 1) {
      if (overflowSpacedFirstWords.size >= MAX_OVERFLOW_SPACED_FIRST_WORDS) break;
      const rel = spacedFiles[idx];
      const lastSlash = rel.lastIndexOf('/');
      const base = lastSlash >= 0 ? rel.slice(lastSlash + 1) : rel;
      const baseSpace = base.indexOf(' ');
      if (baseSpace > 0) {
        const bw = base.slice(0, baseSpace).toLowerCase();
        if (bw) overflowSpacedFirstWords.add(bw);
      }
    }
  }

  const pathTrie = createTrieNode();
  for (const rel of cleanFiles) {
    if (/\s/.test(rel)) {
      if (bareSpacedExactSet.has(rel)) trieInsert(pathTrie, rel, rel);
    } else {
      // 无空格显式路径（含中文/无扩展名/多段）全量建入 pathTrie 以便精准边界截停
      if (rel.includes('/')) trieInsert(pathTrie, rel, rel);
    }
  }

  const basenameTrie = createTrieNode();
  if (!truncated) {
    for (const arr of basenameMap.values()) {
      if (arr.length !== 1) continue;
      const rel = arr[0];
      const lastSlash = rel.lastIndexOf('/');
      const base = lastSlash >= 0 ? rel.slice(lastSlash + 1) : rel;
      if (!base || !hasValidFileExt(base)) continue;
      // 含空格唯一短名须同时位于前 500 条高优先加速表内才进入裸文本 Trie
      if (/\s/.test(rel) && !bareSpacedExactSet.has(rel)) continue;
      trieInsert(basenameTrie, base, rel);
    }
  }

  const sortedSig = `${truncated ? '1' : '0'}:${cleanFiles.length}:${cleanFiles.slice(0, 64).join('|')}:${cleanFiles.slice(-16).join('|')}`;
  return {
    root,
    rootKey,
    status: 'ready',
    files: cleanFiles,
    relPathExactMap,
    relPathLowerMap,
    basenameMap,
    bareSpacedExactSet,
    bareSpacedLowerSet,
    overflowSpacedFirstWords,
    pathTrie,
    basenameTrie,
    truncated: Boolean(truncated),
    pathSetSig: sortedSig,
    fetchedAt: Date.now(),
  };
}

function lookupExactRelPath(indexEntry, relPath, winFold) {
  if (!indexEntry || indexEntry.status !== 'ready') return null;
  const exact = indexEntry.relPathExactMap?.get(relPath);
  if (exact) return exact;
  if (winFold) {
    const folded = indexEntry.relPathLowerMap?.get(relPath.toLowerCase());
    if (folded) return folded;
  }
  return null;
}

function inBareSpacedSet(indexEntry, relPath, winFold) {
  if (!indexEntry) return false;
  if (indexEntry.bareSpacedExactSet?.has(relPath)) return true;
  if (winFold && indexEntry.bareSpacedLowerSet?.has(relPath.toLowerCase())) return true;
  return false;
}

function lookupUniqueBasename(indexEntry, baseName, winFold) {
  if (!indexEntry || indexEntry.status !== 'ready' || indexEntry.truncated === true) return null;
  const candidates = indexEntry.basenameMap?.get(baseName.toLowerCase());
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (winFold) {
    return candidates.length === 1 ? candidates[0] : null;
  }
  const exactNameMatches = candidates.filter((rel) => {
    const idx = rel.lastIndexOf('/');
    const base = idx >= 0 ? rel.slice(idx + 1) : rel;
    return base === baseName;
  });
  return exactNameMatches.length === 1 ? exactNameMatches[0] : null;
}

function matchTouchedFile(touched, relPath, hasExplicitPath, winFold, allowConventionalExtless) {
  if (!Array.isArray(touched) || touched.length === 0) return null;
  const lower = relPath.toLowerCase();
  if (hasExplicitPath) {
    const hit = touched.find((t) => (
      t && (t.relPath === relPath || (winFold && t.relPath?.toLowerCase() === lower))
    ));
    return hit ? hit.relPath : null;
  }
  // 无斜杠短名：裸文本要求具备合法扩展名；反引号额外允许惯例无扩展名文件
  if (!hasValidFileExt(relPath) && !(allowConventionalExtless && CONVENTIONAL_EXTLESS_FILES.has(lower))) {
    return null;
  }
  const matches = touched.filter((t) => (
    t && (t.basename === relPath || (winFold && t.basenameLower === lower))
  ));
  if (matches.length === 0) return null;
  const written = matches.filter((t) => t.kind === 'written');
  if (written.length === 1) return written[0].relPath;
  if (written.length > 1) return null;
  return matches.length === 1 ? matches[0].relPath : null;
}

/**
 * 严格按 P0 -> P8 首条命中即停的互斥优先级统一裁决器（反引号、句中裸路径、句中裸 file:// 共用）。
 */
export function evaluateFileRefCandidate(rawCandidate, {
  workspaceRoot = '',
  indexEntry = null,
  turnTouchedFiles = null,
  isRestricted = false,
  entryKind = 'bare', // 'code' | 'bare' | 'bare-uri'
  isCommandShape = false,
} = {}) {
  const reject = (rule, reason) => ({ accepted: false, rule, reason });

  // ── P0：受限/无工作区、超长、危险协议、编码分隔符、保留名、ADS、非法行号、越界绝对/相对路径 ──
  if (isRestricted || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    return reject('P0', 'restricted-or-no-workspace');
  }
  if (typeof rawCandidate !== 'string') return reject('P0', 'invalid');
  const trimmed = rawCandidate.trim();
  if (!trimmed || trimmed !== rawCandidate || trimmed.length > MAX_CANDIDATE_LEN) {
    return reject('P0', 'empty-or-overlong');
  }
  if (/[\r\n\t\x00-\x1F\x7F]/.test(trimmed)) {
    return reject('P0', 'control-char');
  }
  if (isCommandShape) {
    return reject('P0', 'command-shape');
  }

  const normRoot = normalizeWorkspaceRootForPrefix(workspaceRoot);
  if (!normRoot) return reject('P0', 'invalid-workspace');
  const winFold = isWindowsPathStyle(trimmed) || isWindowsPathStyle(workspaceRoot);

  // 三类来源优先级：file:// 最高优先归 'raw-uri'（即使出现在反引号内）
  const sourceKind = determinePathSourceKind(trimmed, 'fs-literal');
  let relPath = '';
  let hasExplicitPath = false;
  let startLine = null;
  let endLine = null;
  let hasLineFragment = false;

  if (sourceKind === 'raw-uri') {
    const parsedUri = parseLocalPathInput(trimmed, 'raw-uri', { allowReversedHashLine: false });
    if (!parsedUri.ok) {
      return reject('P0', parsedUri.reason || 'invalid-file-uri');
    }
    if (parsedUri.docFragment) {
      return reject('P0', 'invalid-doc-fragment');
    }
    const uriCheck = validateDecodedLocalPath(parsedUri.decodedPath);
    if (!uriCheck.ok) {
      return reject('P0', uriCheck.reason || 'invalid-file-uri');
    }
    if (!isPathWithinRoot(parsedUri.decodedPath, workspaceRoot)) {
      return reject('P0', 'outside-workspace');
    }
    const targetNorm = normalizeAbsoluteLexicalPath(parsedUri.decodedPath);
    const rootNorm = normalizeAbsoluteLexicalPath(workspaceRoot);
    if (!targetNorm.ok || !rootNorm.ok) return reject('P0', 'outside-workspace');
    const prefix = rootNorm.noTrail.endsWith('/') ? rootNorm.noTrail : `${rootNorm.noTrail}/`;
    const targetStr = targetNorm.noTrail;
    const sameCaseMatch = winFold
      ? targetStr.toLowerCase().startsWith(prefix.toLowerCase())
      : targetStr.startsWith(prefix);
    if (!sameCaseMatch || targetStr.length <= prefix.length) {
      return reject('P0', 'outside-workspace');
    }
    relPath = targetStr.slice(prefix.length);
    hasExplicitPath = true;
    startLine = parsedUri.startLine;
    endLine = parsedUri.endLine;
    hasLineFragment = parsedUri.hasLineFragment;
  } else {
    // 拦截其他协议与双斜杠 UNC
    if (PROTOCOL_HEAD_RE.test(trimmed) || hasForbiddenSchemePrefix(trimmed)) {
      return reject('P0', 'forbidden-protocol');
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('\\\\') || trimmed.startsWith('\\')) {
      return reject('P0', 'network-or-device');
    }
    if (DOT_ONLY_RE.test(trimmed)) {
      return reject('P0', 'dot-only');
    }
    // 原始串编码分隔符前置检查
    if (RAW_ENCODED_SEP_RE.test(trimmed)) {
      return reject('P0', 'encoded-separator');
    }

    // 4 步流水线（'fs-literal' 严格 0 次解码，提取字面行号并校验非法 #L 与冒号行号）
    const parsed = parseLocalPathInput(trimmed, 'fs-literal', { allowReversedHashLine: false });
    if (!parsed.ok) {
      return reject('P0', parsed.reason || 'parse-failed');
    }
    startLine = parsed.startLine;
    endLine = parsed.endLine;
    hasLineFragment = parsed.hasLineFragment;

    let cleanPath = parsed.decodedPath;
    // 裸文本与反引号入口严拒未知 #fragment（如 src/a.ts#notaline），
    // 仅当完整原串字面命中工作区真实文件名（如 docs/note#L8.md）时保留字面路径
    if (parsed.docFragment) {
      const literalCandidate = `${parsed.decodedPath}${parsed.docFragment}`;
      let literalRel = '';
      if (literalCandidate.startsWith('/') || WIN_DRIVE_ABS_RE.test(literalCandidate)) {
        const tNorm = normalizeAbsoluteLexicalPath(literalCandidate);
        const rNorm = normalizeAbsoluteLexicalPath(workspaceRoot);
        if (tNorm.ok && rNorm.ok && isPathWithinRoot(tNorm.noTrail, workspaceRoot)) {
          const pfx = rNorm.noTrail.endsWith('/') ? rNorm.noTrail : `${rNorm.noTrail}/`;
          const inside = winFold
            ? tNorm.noTrail.toLowerCase().startsWith(pfx.toLowerCase())
            : tNorm.noTrail.startsWith(pfx);
          if (inside && tNorm.noTrail.length > pfx.length) {
            literalRel = tNorm.noTrail.slice(pfx.length);
          }
        }
      } else {
        const relNorm = normalizeRelativeLexicalPath(literalCandidate);
        if (relNorm.ok) literalRel = relNorm.normalized;
      }
      const literalExists = Boolean(
        literalRel
        && (
          Boolean(lookupExactRelPath(indexEntry, literalRel, winFold))
          || Boolean(matchTouchedFile(turnTouchedFiles, literalRel, true, winFold, true))
        ),
      );
      if (!literalExists) {
        return reject('P0', 'invalid-doc-fragment');
      }
      cleanPath = literalCandidate;
    }
    if (!cleanPath || cleanPath.endsWith('/')) {
      return reject('P0', 'empty-or-dir');
    }

    // 先检查并剥离绝对路径前缀（严格分隔符边界 + 词法 `..` 越界校验）
    const isAbs = cleanPath.startsWith('/') || WIN_DRIVE_ABS_RE.test(cleanPath);
    if (isAbs) {
      const targetNorm = normalizeAbsoluteLexicalPath(cleanPath);
      const rootNorm = normalizeAbsoluteLexicalPath(workspaceRoot);
      if (!targetNorm.ok || !rootNorm.ok || !isPathWithinRoot(targetNorm.noTrail, workspaceRoot)) {
        return reject('P0', 'outside-workspace');
      }
      const prefix = rootNorm.noTrail.endsWith('/') ? rootNorm.noTrail : `${rootNorm.noTrail}/`;
      const targetStr = targetNorm.noTrail;
      const inside = winFold
        ? targetStr.toLowerCase().startsWith(prefix.toLowerCase())
        : targetStr.startsWith(prefix);
      if (!inside || targetStr.length <= prefix.length) {
        return reject('P0', 'outside-workspace');
      }
      relPath = targetStr.slice(prefix.length);
      hasExplicitPath = true;
    } else {
      const hadDotSlash = cleanPath.startsWith('./') || cleanPath.startsWith('../');
      const hadSlash = cleanPath.includes('/');
      const normRel = normalizeRelativeLexicalPath(cleanPath);
      if (!normRel.ok) {
        return reject('P0', normRel.escaped ? 'outside-workspace' : 'invalid-relative');
      }
      relPath = normRel.normalized;
      hasExplicitPath = hadSlash || hadDotSlash;
    }

    if (!relPath || relPath.endsWith('/') || DOT_ONLY_RE.test(relPath)) {
      return reject('P0', 'empty-or-dir');
    }
    if (relPath.startsWith('-') || relPath.startsWith('@')) {
      return reject('P0', 'flag-or-scope');
    }
    if (HARD_CODE_OPERATOR_RE.test(relPath)) {
      return reject('P0', 'code-operator');
    }
    if (!hasValidPathBrackets(relPath)) {
      return reject('P0', 'unbalanced-or-call-brackets');
    }
    if (PURE_NUMBER_OR_VERSION_RE.test(relPath)) {
      return reject('P0', 'number-or-version');
    }
    const postCheck = validateDecodedLocalPath(relPath);
    if (!postCheck.ok) {
      return reject('P0', postCheck.reason);
    }
  }

  const hasSpace = /\s/.test(relPath);
  const pack = (resolvedRel, rule) => ({
    accepted: true,
    rule,
    relPath: resolvedRel,
    startLine,
    endLine,
    hasLineFragment,
    sourceKind,
  });

  // ── P1：本轮触达文件（完整路径不受 500 条含空格限制；无斜杠具扩展名唯一短名优先于工作区同名拒绝）──
  const touchedMatch = matchTouchedFile(
    turnTouchedFiles,
    relPath,
    hasExplicitPath,
    winFold,
    entryKind === 'code',
  );
  if (touchedMatch) {
    return pack(touchedMatch, 'P1');
  }

  // ── P2：显式含路径分隔符精确命中索引（完整与截断已收录均适用）──
  if (hasExplicitPath && indexEntry?.status === 'ready') {
    const exact = lookupExactRelPath(indexEntry, relPath, winFold);
    if (exact) {
      if (!hasSpace) {
        return pack(exact, 'P2');
      }
      if (entryKind === 'code') {
        return pack(exact, 'P2');
      }
      if (inBareSpacedSet(indexEntry, exact, winFold)) {
        return pack(exact, 'P2');
      }
    }
  }

  // ── P3：索引未就绪或截断时，无路径分隔符短名一律拒绝 ──
  const indexIncomplete = !indexEntry || indexEntry.status !== 'ready' || indexEntry.truncated === true;
  if (indexIncomplete && !hasExplicitPath) {
    return reject('P3', 'truncated-short-name');
  }

  // ── P4：完整索引就绪，无路径分隔符且全局唯一短名 ──
  if (!indexIncomplete && !hasExplicitPath) {
    const uniqueRel = lookupUniqueBasename(indexEntry, relPath, winFold);
    if (uniqueRel) {
      if (entryKind === 'code') {
        const allowCodeShort = hasValidFileExt(relPath)
          || CONVENTIONAL_EXTLESS_FILES.has(relPath.toLowerCase());
        if (allowCodeShort) {
          return pack(uniqueRel, 'P4');
        }
      } else {
        // 裸文本要求末段匹配 FILE_EXT_RE，且若 uniqueRel 或短名含空格必须位于前 500 条加速表内
        const uniqueHasSpace = hasSpace || /\s/.test(uniqueRel);
        if (hasValidFileExt(relPath) && (!uniqueHasSpace || inBareSpacedSet(indexEntry, uniqueRel, winFold))) {
          return pack(uniqueRel, 'P4');
        }
      }
    }
  }

  // ── P5：索引未就绪或截断时，无空格且具合法扩展名的显式路径降级放行 ──
  if (indexIncomplete && hasExplicitPath && !hasSpace && hasValidFileExt(relPath)) {
    return pack(relPath, 'P5');
  }

  // ── P6：含内部空格且未命中 P1/P2/P4 → 整体拒绝（绝不截断成无空格前缀）──
  if (hasSpace) {
    return reject('P6', 'unindexed-spaced');
  }

  // ── P7：末段不匹配 FILE_EXT_RE（如虚构 a/b、UI/UX、裸文本 Makefile）──
  if (!hasValidFileExt(relPath)) {
    return reject('P7', 'no-valid-ext');
  }

  // ── P8：其余未命中项（完整索引中不存在的虚构路径、同名未触达等）──
  return reject('P8', 'not-found');
}

// ── 兼容封装：反引号快筛与四级消歧导出（保留既有导出签名供单测/调用方无缝衔接）──
export function quickPrecheckInlineFileRef(rawText, workspaceRoot = '') {
  if (typeof rawText !== 'string') return null;
  if (!rawText || rawText.length > MAX_CANDIDATE_LEN) return null;
  if (/[\r\n\t\x00-\x1F\x7F]/.test(rawText)) return null;
  const trimmed = rawText.trim();
  if (!trimmed || trimmed !== rawText) return null;

  const sourceKind = determinePathSourceKind(trimmed, 'fs-literal');
  if (sourceKind === 'raw-uri') {
    const parsedUri = parseLocalPathInput(trimmed, 'raw-uri', { allowReversedHashLine: false });
    if (!parsedUri.ok || parsedUri.docFragment) return null;
    const uriCheck = validateDecodedLocalPath(parsedUri.decodedPath);
    if (!uriCheck.ok) return null;
    if (workspaceRoot && !isPathWithinRoot(parsedUri.decodedPath, workspaceRoot)) return null;
    let rel = parsedUri.decodedPath;
    let matchedWorkspacePrefix = false;
    if (workspaceRoot) {
      const targetNorm = normalizeAbsoluteLexicalPath(parsedUri.decodedPath);
      const rootNorm = normalizeAbsoluteLexicalPath(workspaceRoot);
      if (targetNorm.ok && rootNorm.ok) {
        const prefix = rootNorm.noTrail.endsWith('/') ? rootNorm.noTrail : `${rootNorm.noTrail}/`;
        if (targetNorm.noTrail.toLowerCase().startsWith(prefix.toLowerCase())) {
          rel = targetNorm.noTrail.slice(prefix.length);
          matchedWorkspacePrefix = true;
        }
      }
    }
    return {
      rawText: trimmed,
      candidatePath: rel,
      isAbsolute: !matchedWorkspacePrefix,
      matchedWorkspacePrefix,
      hadDotSlash: false,
      hasSlash: rel.includes('/'),
      hasDot: rel.includes('.'),
      startLine: parsedUri.startLine,
      endLine: parsedUri.endLine,
      hasLineFragment: parsedUri.hasLineFragment,
      sourceKind,
    };
  }

  if (PROTOCOL_HEAD_RE.test(trimmed) || hasForbiddenSchemePrefix(trimmed)) return null;
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\') || trimmed.startsWith('\\')) return null;
  if (DOT_ONLY_RE.test(trimmed)) return null;
  if (RAW_ENCODED_SEP_RE.test(trimmed)) return null;

  const parsed = parseLocalPathInput(trimmed, 'fs-literal');
  if (!parsed.ok) return null;
  let working = parsed.decodedPath;
  let matchedWorkspacePrefix = false;
  const normRoot = normalizeWorkspaceRootForPrefix(workspaceRoot);
  if (normRoot) {
    const prefixWithSlash = normRoot === '/' ? '/' : `${normRoot}/`;
    if (working.toLowerCase().startsWith(prefixWithSlash.toLowerCase()) && working.length > prefixWithSlash.length) {
      working = working.slice(prefixWithSlash.length);
      matchedWorkspacePrefix = true;
    }
  }

  let hadDotSlash = false;
  if (working.startsWith('./')) {
    working = working.slice(2);
    hadDotSlash = true;
  }
  if (!working || working.endsWith('/') || DOT_ONLY_RE.test(working)) return null;
  if (working.startsWith('-') || working.startsWith('@')) return null;
  if (HARD_CODE_OPERATOR_RE.test(working)) return null;
  if (!hasValidPathBrackets(working)) return null;
  if (PURE_NUMBER_OR_VERSION_RE.test(working)) return null;

  const isAbsolute = !matchedWorkspacePrefix && (working.startsWith('/') || WIN_DRIVE_ABS_RE.test(working));
  if (!isAbsolute) {
    const normRel = normalizeRelativeLexicalPath(working);
    if (!normRel.ok) return null;
    working = normRel.normalized;
  }
  // 通用命令行结构拦截：首段带扩展名后跟空格参数（如 `./test.sh a.ts`）
  const firstSpace = working.indexOf(' ');
  if (firstSpace > 0) {
    const firstSeg = working.slice(0, firstSpace);
    if (hasValidFileExt(firstSeg)) return null;
  }
  const check = validateDecodedLocalPath(working);
  if (!check.ok) return null;

  return {
    rawText: trimmed,
    candidatePath: working,
    isAbsolute,
    matchedWorkspacePrefix,
    hadDotSlash,
    hasSlash: working.includes('/'),
    hasDot: working.includes('.'),
    startLine: parsed.startLine,
    endLine: parsed.endLine,
    hasLineFragment: parsed.hasLineFragment,
    sourceKind,
  };
}

export function resolveInlineFileRef(prechecked, indexEntry = null, turnTouchedFiles = null) {
  if (!prechecked || !prechecked.rawText) return null;
  const wsRoot = indexEntry?.root || '/';
  const res = evaluateFileRefCandidate(prechecked.rawText, {
    workspaceRoot: wsRoot,
    indexEntry,
    turnTouchedFiles,
    isRestricted: false,
    entryKind: 'code',
  });
  if (!res.accepted) return null;
  const tierMap = { P1: 1, P2: 1, P4: 3, P5: 4 };
  let tier = tierMap[res.rule] || 1;
  if (res.rule === 'P1' && !prechecked.hasSlash && !prechecked.hadDotSlash && !prechecked.matchedWorkspacePrefix) {
    tier = 2;
  }
  return {
    relPath: res.relPath,
    startLine: res.startLine,
    endLine: res.endLine,
    hasLineFragment: res.hasLineFragment,
    tier,
    rule: res.rule,
    sourceKind: res.sourceKind,
  };
}

// ── 单趟 O(L) 裸文本扫描状态机（边界采集与放行分离 + SKIP_OVERLONG 含空格延续）────────

function scanOptionalLineSuffix(text, pos) {
  const len = text.length;
  if (pos >= len) return pos;
  const ch = text[pos];
  // 匹配 `#L...` / `#10-20` 或非法 `#L0`
  if (ch === '#') {
    let j = pos + 1;
    while (j < len && /[A-Za-z0-9_-]/.test(text[j])) j += 1;
    if (j > pos + 1) return j;
    return pos;
  }
  // 匹配 `:42`、`:10-20`、`:10-5`、`:0`、`:stream`、`:Zone.Identifier`（确保 ADS 与非法行号被整段纳入候选）
  if (ch === ':' && pos + 1 < len && /[A-Za-z0-9._-]/.test(text[pos + 1])) {
    let j = pos + 1;
    while (j < len && /[A-Za-z0-9._:-]/.test(text[j])) j += 1;
    // 剥掉末尾孤立 `.` / `-` / `:`
    while (j > pos + 1 && (text[j - 1] === '.' || text[j - 1] === '-' || text[j - 1] === ':')) j -= 1;
    return j;
  }
  return pos;
}

/**
 * 扫描单个无空白 token（平衡 `()`/`[]`，遇硬终结符或未配对右括号截停）。
 */
function scanNoSpacePathToken(text, start, { stopOnCjk = false, maxEnd = text.length } = {}) {
  const len = Math.min(text.length, maxEnd);
  let i = start;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (i < len) {
    const ch = text[i];
    if (ch === ' ' || isHardStopChar(ch)) break;
    if (stopOnCjk && isCjkCode(ch.charCodeAt(0))) break;
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth === 0) break;
      bracketDepth -= 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  return i;
}

function stripTrailingBarePunct(text, start, end) {
  let e = end;
  while (e > start && TRAILING_ASCII_PUNCT_SET.has(text[e - 1])) {
    e -= 1;
  }
  return e;
}

/**
 * 判断从 `pos` 开始的单个空格之后是否紧跟合法文件尾段（用于未收录含空格前瞻与 SKIP_OVERLONG 持续跳过）。
 * 采用「单段上限 maxSegmentLen = 512 × 最多 maxSegments = 6 段」严格线性预算：
 * - 不因中间长词截断总距离而漏吞后续文件尾段；
 * - 遇到自身超 512 字符的超长中间段时推进至该词真实终点并交由调用方无缝转入 SKIP_OVERLONG，保证 O(L) 且零二次点亮。
 */
function probeSpacedTailEnd(text, pos, { maxSegments = 6, maxSegmentLen = MAX_CANDIDATE_LEN, allowSlash = false } = {}) {
  const len = text.length;
  let cur = pos;
  let bestValidEnd = -1;

  for (let step = 0; step < maxSegments; step += 1) {
    if (cur >= len || text[cur] !== ' ') break;
    // 连续双空格或硬终结符为硬边界
    if (cur + 1 >= len || text[cur + 1] === ' ' || isHardStopChar(text[cur + 1])) break;
    const tokStart = cur + 1;
    // 中文句词不视作未收录含空格文件尾段（真实索引中文含空格文件已由 pathTrie 优先精确命中）
    if (isCjkCode(text.charCodeAt(tokStart))) break;

    const segLimit = Math.min(len, tokStart + maxSegmentLen + 2);
    let tokEnd = scanNoSpacePathToken(text, tokStart, { stopOnCjk: true, maxEnd: segLimit });
    if (tokEnd <= tokStart) break;

    // 单段自身超 512 字符：推进至该超长非空白词末端，交由外层 skipOverlongCandidate 持续推进防二次点亮
    if (tokEnd - tokStart > maxSegmentLen) {
      while (tokEnd < len && text[tokEnd] !== ' ' && !isHardStopChar(text[tokEnd]) && !isCjkCode(text.charCodeAt(tokEnd))) {
        tokEnd += 1;
      }
      return tokEnd;
    }

    const cleanEnd = stripTrailingBarePunct(text, tokStart, tokEnd);
    const token = text.slice(tokStart, cleanEnd);
    if (!token) break;
    if (!allowSlash && (token.includes('/') || token.includes('\\'))) break;

    const parsedTail = parseLocalPathInput(token, 'fs-literal');
    const tailBase = parsedTail.ok ? parsedTail.decodedPath : token;
    cur = cleanEnd;
    if (hasValidFileExt(tailBase) && hasValidPathBrackets(tailBase)) {
      bestValidEnd = cleanEnd;
      break;
    }
    // 仅允许普通单词、`(1)` 或 `[1]` 这类短中段继续向下探寻扩展名尾段
    const midRe = allowSlash ? /^[A-Za-z0-9._/\\()[\]-]+$/ : /^[A-Za-z0-9._()[\]-]+$/;
    if (!midRe.test(token)) break;
  }
  return bestValidEnd;
}

/**
 * SKIP_OVERLONG 持续推进状态（I05 闭环）：
 * 一旦候选超 512 字符，绝不在首个空白提前停止，而是沿用一致的单空格 + 合法尾段前瞻持续跳过，
 * 直至完整超长候选结束于真正硬终结边界，杜绝 `dir/×128 + x + " notes.md"` 二次点亮尾段 `notes.md`。
 */
function skipOverlongCandidate(text, start, currentPos) {
  const len = text.length;
  let i = currentPos;
  while (i < len) {
    // 先跳过当前无空白续接字符直到空白或硬终结符
    while (i < len && text[i] !== ' ' && !isHardStopChar(text[i]) && !isCjkCode(text.charCodeAt(i))) {
      i += 1;
    }
    // 若在单空格停下，探查后方是否紧跟合法含空格/含斜杠文件尾段（或另一超长中段）
    if (i < len && text[i] === ' ') {
      const spacedEnd = probeSpacedTailEnd(text, i, { maxSegments: 6, maxSegmentLen: MAX_CANDIDATE_LEN, allowSlash: true });
      if (spacedEnd > i) {
        i = spacedEnd;
        continue;
      }
    }
    break;
  }
  return Math.max(i, start + 1);
}

/**
 * 检测从 `text[start]` 是否命中当前工作区绝对路径前缀（兼容 POSIX `/` 与 Windows `\` 及大小写折叠）。
 * 返回匹配的前缀长度（含末尾分隔符），未命中返回 0。
 */
function matchWorkspaceRootPrefixAt(text, start, normRoot, winFold) {
  if (!normRoot) return 0;
  const prefix = normRoot === '/' ? '/' : `${normRoot}/`;
  const pLen = prefix.length;
  if (start + pLen >= text.length) return 0;
  for (let k = 0; k < pLen; k += 1) {
    const tc = text[start + k] === '\\' ? '/' : text[start + k];
    const pc = prefix[k];
    if (winFold ? tc.toLowerCase() !== pc.toLowerCase() : tc !== pc) {
      return 0;
    }
  }
  return pLen;
}

/**
 * 单趟 O(L) 正文裸路径扫描器（供 HAST 阶段按最外层块级预算纯函数调用）。
 * 返回冻结结构 `{ segments, matchCount }`。
 */
export function scanBareFileRefs(text, {
  workspaceRoot = '',
  indexEntry = null,
  turnTouchedFiles = null,
  isRestricted = false,
} = {}, { maxMatches = MAX_BLOCK_LINK_MATCHES } = {}) {
  if (typeof text !== 'string' || !text) {
    return Object.freeze({ segments: Object.freeze([]), matchCount: 0 });
  }
  if (isRestricted || !workspaceRoot || maxMatches <= 0) {
    return Object.freeze({
      segments: Object.freeze([Object.freeze({ kind: 'text', text })]),
      matchCount: 0,
    });
  }

  const len = text.length;
  const normRoot = normalizeWorkspaceRootForPrefix(workspaceRoot);
  const winFold = isWindowsPathStyle(workspaceRoot);
  const touchedTries = getTouchedTrie(turnTouchedFiles);
  const indexPathTrie = indexEntry?.pathTrie || null;
  const indexBaseTrie = indexEntry?.basenameTrie || null;

  const segments = [];
  let plainStart = 0;
  let matchCount = 0;
  let i = 0;

  const flushPlain = (end) => {
    if (end > plainStart) {
      segments.push(Object.freeze({ kind: 'text', text: text.slice(plainStart, end) }));
    }
  };

  const emitAccepted = (candStart, candEnd, res) => {
    flushPlain(candStart);
    segments.push(Object.freeze({
      kind: 'file',
      rawText: text.slice(candStart, candEnd),
      relPath: res.relPath,
      startLine: res.startLine,
      endLine: res.endLine,
      hasLineFragment: res.hasLineFragment,
      sourceKind: res.sourceKind,
      rule: res.rule,
      startOffset: candStart,
      endOffset: candEnd,
      isTrailingUnclosed: candEnd === len,
    }));
    matchCount += 1;
    plainStart = candEnd;
  };

  while (i < len && matchCount < maxMatches) {
    const ch = text[i];

    // 1. 连续空白一次跳过
    if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
      i += 1;
      while (i < len && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t')) i += 1;
      continue;
    }

    // 2. 硬终结标点直接步进
    if (isHardStopChar(ch)) {
      i += 1;
      continue;
    }

    // 3. 命令替换 $(...) 与模板插值 ${...}：整段跳过绝不点亮内部文件名（如 `$(cat a.ts)`）
    if (ch === '$' && i + 1 < len && (text[i + 1] === '(' || text[i + 1] === '{')) {
      const openCh = text[i + 1];
      const closeCh = openCh === '(' ? ')' : '}';
      let depth = 1;
      let j = i + 2;
      while (j < len && depth > 0 && j - i <= MAX_CANDIDATE_LEN) {
        if (text[j] === openCh) depth += 1;
        else if (text[j] === closeCh) depth -= 1;
        j += 1;
      }
      if (j - i > MAX_CANDIDATE_LEN) {
        i = skipOverlongCandidate(text, i, j);
      } else {
        i = j;
      }
      continue;
    }

    const prevCh = i > 0 ? text[i - 1] : '';

    // 4. 句中裸 file:// 或其它协议 URL（整体采集并裁决/跳过）
    if (!prevCh || !isAsciiAlphaNum(prevCh.charCodeAt(0))) {
      if ((ch === 'f' || ch === 'F') && /^file:\/\//i.test(text.slice(i, i + 7))) {
        const rawEnd = scanNoSpacePathToken(text, i, { stopOnCjk: true, maxEnd: i + MAX_CANDIDATE_LEN + 2 });
        if (rawEnd - i > MAX_CANDIDATE_LEN) {
          i = skipOverlongCandidate(text, i, rawEnd);
          continue;
        }
        const candEnd = stripTrailingBarePunct(text, i, rawEnd);
        const rawUri = text.slice(i, candEnd);
        const res = evaluateFileRefCandidate(rawUri, {
          workspaceRoot, indexEntry, turnTouchedFiles, isRestricted, entryKind: 'bare-uri',
        });
        if (res.accepted) emitAccepted(i, candEnd, res);
        i = Math.max(candEnd, i + 1);
        continue;
      }

      // 其它协议 URL（http://, https://, javascript:, data:, mailto: 等）整串跳过
      if (isAsciiAlphaNum(ch.charCodeAt(0))) {
        const headSlice = text.slice(i, Math.min(len, i + 20));
        if (PROTOCOL_HEAD_RE.test(headSlice) || hasForbiddenSchemePrefix(headSlice)) {
          const urlEnd = scanNoSpacePathToken(text, i, { stopOnCjk: true, maxEnd: i + MAX_CANDIDATE_LEN + 2 });
          if (urlEnd - i > MAX_CANDIDATE_LEN) {
            i = skipOverlongCandidate(text, i, urlEnd);
          } else {
            i = Math.max(urlEnd, i + 1);
          }
          continue;
        }
      }
    }

    // 5. 工作区绝对路径前缀（兼容工作区路径自身含空格如 `/Users/.../claude gui/...`）
    if (!isPathWordPrevBlocker(prevCh)) {
      const wsPrefixLen = matchWorkspaceRootPrefixAt(text, i, normRoot, winFold);
      if (wsPrefixLen > 0) {
        const relStart = i + wsPrefixLen;
        let candEnd = -1;
        // 优先经 touchedTrie / indexPathTrie 在工作区根后做精确最长匹配（自然命中含空格与中文路径）
        const tHit = touchedTries ? trieMatchLongest(touchedTries.pathTrie, text, relStart) : null;
        const iHit = trieMatchLongest(indexPathTrie, text, relStart);
        const bestHit = (tHit && (!iHit || tHit.endOffset >= iHit.endOffset)) ? tHit : iHit;
        if (bestHit && !isPathContinuationChar(text[bestHit.endOffset] || '')) {
          candEnd = scanOptionalLineSuffix(text, bestHit.endOffset);
        }
        if (candEnd < 0) {
          const tokEnd = scanNoSpacePathToken(text, relStart, { stopOnCjk: false, maxEnd: i + MAX_CANDIDATE_LEN + 2 });
          if (tokEnd - i > MAX_CANDIDATE_LEN) {
            i = skipOverlongCandidate(text, i, tokEnd);
            continue;
          }
          candEnd = stripTrailingBarePunct(text, i, tokEnd);
          // 未收录含空格前瞻（含截断态 `/ws/my notes.md`、`/ws/my src/App.jsx` 以及 Windows 反斜杠工作区带点目录
          // 如 `C:\ws\..\outside\my.dir name\src\App.jsx`、`C:\ws\my.dir name\src\App.jsx` 整段吞并防二次点亮）
          const relSlice = text.slice(relStart, candEnd);
          const relHasExt = hasValidFileExt(relSlice);
          const isWinBackslashAbs = text.slice(i, candEnd).includes('\\');
          if (candEnd < len && text[candEnd] === ' ' && (!relHasExt || isWinBackslashAbs)) {
            const spacedEnd = probeSpacedTailEnd(text, candEnd, { allowSlash: true });
            if (spacedEnd > candEnd && (!relHasExt || text.slice(candEnd, spacedEnd).includes('\\'))) {
              if (spacedEnd - i > MAX_CANDIDATE_LEN) {
                i = skipOverlongCandidate(text, i, spacedEnd);
                continue;
              }
              candEnd = spacedEnd;
            }
          }
        }
        const rawAbs = text.slice(i, candEnd);
        const res = evaluateFileRefCandidate(rawAbs, {
          workspaceRoot, indexEntry, turnTouchedFiles, isRestricted, entryKind: 'bare',
        });
        if (res.accepted) emitAccepted(i, candEnd, res);
        i = Math.max(candEnd, i + 1);
        continue;
      }
    }

    // 6. 外围包裹左括号：如 `(见 docs/a.md)`、`(docs/a.md)`，除非直接命中 Trie 目录/文件名，否则当作外围标点跳过 1 字符
    if ((ch === '(' || ch === '[') && !isPathWordPrevBlocker(prevCh)) {
      const hitAtBracket = trieMatchLongest(indexPathTrie, text, i)
        || (touchedTries ? trieMatchLongest(touchedTries.pathTrie, text, i) : null);
      if (!hitAtBracket) {
        i += 1;
        continue;
      }
    }

    // 7. Trie 最长前缀匹配（本轮触达 Trie + 完整/含空格路径 Trie + 唯一短名 Trie）
    if (!isPathWordPrevBlocker(prevCh)) {
      let trieStart = i;
      if (text[i] === '.' && (text[i + 1] === '/' || text[i + 1] === '\\')) trieStart = i + 2;

      const hits = [];
      if (touchedTries) {
        const h1 = trieMatchLongest(touchedTries.pathTrie, text, trieStart);
        if (h1) hits.push(h1);
        if (trieStart === i) {
          const h2 = trieMatchLongest(touchedTries.basenameTrie, text, trieStart);
          if (h2) hits.push(h2);
        }
      }
      const h3 = trieMatchLongest(indexPathTrie, text, trieStart);
      if (h3) hits.push(h3);
      if (trieStart === i) {
        const h4 = trieMatchLongest(indexBaseTrie, text, trieStart);
        if (h4) hits.push(h4);
      }

      let bestTrieHit = null;
      for (const h of hits) {
        if (!bestTrieHit || h.endOffset > bestTrieHit.endOffset) bestTrieHit = h;
      }

      if (bestTrieHit) {
        const afterCh = text[bestTrieHit.endOffset] || '';
        // 仅当紧随其后不是字母/数字/`_`/`-`/`/`/`\`/`.`（防截断更长路径词）时采用 Trie 边界
        if (!isPathContinuationChar(afterCh)) {
          let candEnd = scanOptionalLineSuffix(text, bestTrieHit.endOffset);
          // 命令行结构前瞻（如 `./test.sh a.ts:5` / `.\scripts\run.bat src\App.jsx` 虽脚本在索引里，后跟空格 ASCII 参数也必须整体拒）
          let isCommandShape = false;
          if (text[i] === '.' && (text[i + 1] === '/' || text[i + 1] === '\\') && candEnd < len && text[candEnd] === ' ') {
            const argStart = candEnd + 1;
            if (argStart < len && !isHardStopChar(text[argStart]) && !isCjkCode(text.charCodeAt(argStart)) && text[argStart] !== ' ') {
              const argEnd = scanNoSpacePathToken(text, argStart, { stopOnCjk: true, maxEnd: i + MAX_CANDIDATE_LEN + 2 });
              if (argEnd > argStart) {
                const fullCmd = text.slice(i, argEnd);
                const fullRel = fullCmd.replace(/\\/g, '/').replace(/^\.\//, '');
                const fullInIndex = Boolean(lookupExactRelPath(indexEntry, fullRel, winFold));
                if (!fullInIndex) {
                  candEnd = argEnd;
                  isCommandShape = true;
                }
              }
            }
          }
          const rawCand = text.slice(i, candEnd);
          const res = evaluateFileRefCandidate(rawCand, {
            workspaceRoot, indexEntry, turnTouchedFiles, isRestricted, entryKind: 'bare', isCommandShape,
          });
          if (res.accepted) emitAccepted(i, candEnd, res);
          i = Math.max(candEnd, i + 1);
          continue;
        }
      }
    }

    // 8. 通用候选采集 + 未收录含空格前瞻 + SKIP_OVERLONG（覆盖截断态降级 P5、越界/非法 P0、第 501 条含空格 P6 等）
    const chCode = ch.charCodeAt(0);
    if (isCjkCode(chCode)) {
      // 中文字符且未命中 Trie：步进 1 进入下一潜在路径起点（保障 `请打开docs/a.md和docs/b.md`）
      i += 1;
      continue;
    }

    if (!isPathWordPrevBlocker(prevCh) && (ch === '/' || ch === '\\' || ch === '.' || isAsciiAlphaNum(chCode) || ch === '_')) {
      const rawEnd = scanNoSpacePathToken(text, i, { stopOnCjk: true, maxEnd: i + MAX_CANDIDATE_LEN + 2 });
      if (rawEnd - i > MAX_CANDIDATE_LEN) {
        i = skipOverlongCandidate(text, i, rawEnd);
        continue;
      }

      let candEnd = stripTrailingBarePunct(text, i, rawEnd);
      const tokenStr = text.slice(i, candEnd);

      // 孤立 `/`、`\` 或 `.`（例如 `packages/a/index.ts / packages/b/index.ts` 中间的 `/`）绝非路径起点，直接步进 1，严禁触发含空格前瞻吞掉后续路径
      if (!tokenStr || tokenStr === '/' || tokenStr === '\\' || tokenStr === '.') {
        i = Math.max(rawEnd, i + 1);
        continue;
      }

      // 判定是否为潜在路径/文件名/命令候选（减少普通英文词开销）
      const looksSlashOrDot = tokenStr.includes('/') || tokenStr.includes('\\') || tokenStr.includes('.') || tokenStr.includes(':');
      let isCommandShape = false;

      // 命令结构前瞻：`./script.ext <ascii-arg>` / `.\script.ext <ascii-arg>`（如 `./test.sh a.ts:5`）
      if ((tokenStr.startsWith('./') || tokenStr.startsWith('.\\')) && hasValidFileExt(tokenStr) && candEnd < len && text[candEnd] === ' ') {
        const argStart = candEnd + 1;
        if (argStart < len && !isHardStopChar(text[argStart]) && !isCjkCode(text.charCodeAt(argStart)) && text[argStart] !== ' ') {
          const argEnd = scanNoSpacePathToken(text, argStart, { stopOnCjk: true, maxEnd: i + MAX_CANDIDATE_LEN + 2 });
          if (argEnd > argStart) {
            candEnd = argEnd;
            isCommandShape = true;
          }
        }
      } else if (candEnd < len && text[candEnd] === ' ') {
        // 未收录含空格前瞻（含 UNC/设备路径、Windows 盘符与反斜杠越界相对路径整体吞并防二次点亮；
        // 普通无斜杠英文词仅当命中超限含空格首词集合时才触发，恢复英文正文中唯一短名正常点亮）
        const isAbsStart = tokenStr.startsWith('/') || tokenStr.startsWith('\\') || WIN_DRIVE_ABS_RE.test(tokenStr);
        const isEscapingRel = !isAbsStart
          && (
            tokenStr.startsWith('../')
            || tokenStr.startsWith('..\\')
            || tokenStr.includes('/..')
            || tokenStr.includes('\\..')
          )
          && !normalizeRelativeLexicalPath(tokenStr).ok;
        const isBackslashPath = tokenStr.startsWith('\\')
          || (WIN_DRIVE_ABS_RE.test(tokenStr) && tokenStr.includes('\\'))
          || (isEscapingRel && tokenStr.includes('\\'));
        const tokenRelNoDot = tokenStr.replace(/\\/g, '/').replace(/^\.\//, '');
        const tokenSlashIdx = tokenRelNoDot.lastIndexOf('/');
        const tokenLower = tokenRelNoDot.toLowerCase();
        const tokenBaseLower = tokenSlashIdx >= 0 ? tokenLower.slice(tokenSlashIdx + 1) : tokenLower;
        const tokenInIndex = Boolean(
          lookupExactRelPath(indexEntry, tokenRelNoDot, winFold)
          || (tokenSlashIdx < 0 && lookupUniqueBasename(indexEntry, tokenRelNoDot, winFold)),
        );
        const isOverflowSpacedFirstWord = Boolean(
          !tokenInIndex
          && indexEntry?.overflowSpacedFirstWords?.size
          && (
            indexEntry.overflowSpacedFirstWords.has(tokenLower)
            || indexEntry.overflowSpacedFirstWords.has(tokenBaseLower)
          ),
        );
        const tokenHasExt = hasValidFileExt(tokenStr);

        if (isOverflowSpacedFirstWord || (!tokenHasExt && (looksSlashOrDot || isAbsStart || isEscapingRel))) {
          const spacedEnd = probeSpacedTailEnd(text, candEnd, {
            allowSlash: isAbsStart || isEscapingRel,
          });
          if (spacedEnd > candEnd) {
            if (spacedEnd - i > MAX_CANDIDATE_LEN) {
              i = skipOverlongCandidate(text, i, spacedEnd);
              continue;
            }
            candEnd = spacedEnd;
          }
        } else if (isBackslashPath) {
          // 反斜杠开头的 UNC / 设备路径、带反斜杠 Windows 盘符路径或反斜杠越界相对路径（如 `\\server.local\my.share`、
          // `C:\outside\my.dir`、`a\..\..\my.dir`），即使前段形似带扩展名，仍探查后方是否紧跟带 `\` 的续接尾段并整体吞并；
          // 若后方仅是独立 POSIX 路径（不含 `\`）则不误吞
          const spacedEnd = probeSpacedTailEnd(text, candEnd, {
            allowSlash: true,
          });
          if (spacedEnd > candEnd && text.slice(candEnd, spacedEnd).includes('\\')) {
            if (spacedEnd - i > MAX_CANDIDATE_LEN) {
              i = skipOverlongCandidate(text, i, spacedEnd);
              continue;
            }
            candEnd = spacedEnd;
          }
        }
      }

      if (looksSlashOrDot || candEnd > rawEnd || isCommandShape) {
        const rawCand = text.slice(i, candEnd);
        const res = evaluateFileRefCandidate(rawCand, {
          workspaceRoot, indexEntry, turnTouchedFiles, isRestricted, entryKind: 'bare', isCommandShape,
        });
        if (res.accepted) emitAccepted(i, candEnd, res);
        i = Math.max(candEnd, i + 1);
        continue;
      }

      // 纯普通 ASCII 单词（不含 `/`、`\`、`.`、`:`、也无含空格尾段）：一次跳过整词，保障 O(L)
      i = Math.max(rawEnd, i + 1);
      continue;
    }

    // 其余单个非路径符号：步进 1
    i += 1;
  }

  flushPlain(len);
  return Object.freeze({
    segments: Object.freeze(segments),
    matchCount,
  });
}

/**
 * 格式化文件链接悬停提示（干净工作区相对路径 + 可选行号区间）。
 */
export function formatFileLinkHoverTitle(relPath, startLine = null, endLine = null) {
  if (!relPath) return '';
  if (Number.isInteger(startLine) && startLine >= 1) {
    if (Number.isInteger(endLine) && endLine > startLine) {
      return `${relPath}:${startLine}-${endLine}`;
    }
    return `${relPath}:${startLine}`;
  }
  return relPath;
}

// ── 12 项 LRU 工作区文件索引管理器 + 单调 authEpoch 异步回写隔离（Fail-Closed）────────
const indexLru = new Map(); // rootKey -> entry
const inFlightFetches = new Map(); // rootKey -> Promise
const abortControllers = new Map(); // rootKey -> AbortController
const listenersByRootKey = new Map(); // rootKey -> Set<fn>
const wsDebounceTimers = new Map(); // rootKey -> timerId
let protectedRootKeys = new Set();
let wsListenerInstalled = false;

let authEpoch = 0;
let lastAuthSig = null;
let currentLocalAllowed = false;

function buildAuthSig(remoteAuth) {
  const resolved = Boolean(remoteAuth?.resolved);
  const isLocal = remoteAuth?.isLocal === true;
  const viaTunnel = Boolean(remoteAuth?.viaTunnel);
  const accessProfile = remoteAuth?.accessProfile ?? null;
  return {
    allowed: resolved && isLocal,
    sig: JSON.stringify([resolved, isLocal, viaTunnel, accessProfile]),
  };
}

function abortAllInFlightAndClearCache() {
  for (const t of wsDebounceTimers.values()) clearTimeout(t);
  wsDebounceTimers.clear();
  for (const ac of abortControllers.values()) {
    try { ac.abort(); } catch {}
  }
  abortControllers.clear();
  inFlightFetches.clear();
  indexLru.clear();
}

/**
 * 同步全局认证状态至工作区索引管理器：
 * 凡 remoteAuth 核心字段（resolved / isLocal / viaTunnel / accessProfile）变更，
 * 立即递增单调 authEpoch、中止全部在途请求、清空 indexLru 并通知订阅者。
 */
export function syncWorkspaceIndexAuthState(remoteAuth) {
  const { allowed, sig } = buildAuthSig(remoteAuth);
  if (lastAuthSig === null) {
    lastAuthSig = sig;
    currentLocalAllowed = allowed;
    if (!allowed) abortAllInFlightAndClearCache();
    return authEpoch;
  }
  if (sig === lastAuthSig) return authEpoch;
  authEpoch += 1;
  lastAuthSig = sig;
  currentLocalAllowed = allowed;
  abortAllInFlightAndClearCache();
  for (const key of Array.from(listenersByRootKey.keys())) {
    notifyRootListeners(key);
  }
  return authEpoch;
}

export function getWorkspaceAuthEpoch() {
  return authEpoch;
}

export function isWorkspaceIndexLocalAllowed() {
  return currentLocalAllowed;
}

function touchLru(key, entry) {
  indexLru.delete(key);
  indexLru.set(key, entry);
  if (indexLru.size <= WORKSPACE_INDEX_LRU_MAX) return;
  for (const k of indexLru.keys()) {
    if (indexLru.size <= WORKSPACE_INDEX_LRU_MAX) break;
    if (k === key || protectedRootKeys.has(k)) continue;
    const sub = listenersByRootKey.get(k);
    if (sub && sub.size > 0) continue;
    indexLru.delete(k);
  }
}

function notifyRootListeners(key) {
  const subs = listenersByRootKey.get(key);
  if (!subs || subs.size === 0) return;
  for (const fn of Array.from(subs)) {
    try { fn(); } catch {}
  }
}

function installWsFileChangeListener() {
  if (wsListenerInstalled || typeof window === 'undefined') return;
  wsListenerInstalled = true;
  window.addEventListener('cgui:project-file-change', (ev) => {
    if (!currentLocalAllowed) return;
    const changedRoot = ev?.detail?.root || '';
    const changedKey = workspaceRootKey(changedRoot);
    if (!changedKey) return;
    for (const [k, entry] of indexLru.entries()) {
      if (k === changedKey || k.startsWith(`${changedKey}/`) || changedKey.startsWith(`${k}/`)) {
        const oldTimer = wsDebounceTimers.get(k);
        if (oldTimer) clearTimeout(oldTimer);
        wsDebounceTimers.set(k, setTimeout(() => {
          wsDebounceTimers.delete(k);
          if (!currentLocalAllowed) return;
          void refreshWorkspaceFileIndex(entry.root, { force: true });
        }, WS_REFRESH_DEBOUNCE_MS));
      }
    }
  });
}

export function setActiveWorkspaceRoots(roots = []) {
  const next = new Set();
  for (const r of Array.isArray(roots) ? roots : []) {
    const k = workspaceRootKey(r);
    if (k) next.add(k);
  }
  protectedRootKeys = next;
}

export function getWorkspaceFileIndexSnapshot(workspaceRoot) {
  const key = workspaceRootKey(workspaceRoot);
  if (!key) return null;
  return indexLru.get(key) || null;
}

export function refreshWorkspaceFileIndex(workspaceRoot, { force = false, fetchFn = null } = {}) {
  // Fail-Closed：未确认本机身份或处于公网受限态时零请求、立即返回空快照
  if (!currentLocalAllowed) return Promise.resolve(EMPTY_INDEX_SNAPSHOT);

  const normRoot = normalizeWorkspaceRootForPrefix(workspaceRoot);
  const key = workspaceRootKey(normRoot);
  if (!key) return Promise.resolve(EMPTY_INDEX_SNAPSHOT);
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(normRoot)) return Promise.resolve(EMPTY_INDEX_SNAPSHOT);
  installWsFileChangeListener();

  const existing = indexLru.get(key);
  if (!force && existing && (existing.status === 'ready' || existing.status === 'failed')) {
    touchLru(key, existing);
    return Promise.resolve(existing);
  }
  if (inFlightFetches.has(key)) {
    return inFlightFetches.get(key);
  }

  const reqEpoch = authEpoch;
  if (!existing) {
    touchLru(key, {
      ...EMPTY_INDEX_SNAPSHOT,
      root: normRoot,
      rootKey: key,
      status: 'loading',
    });
  }

  const doFetch = fetchFn || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) return Promise.resolve(indexLru.get(key) || EMPTY_INDEX_SNAPSHOT);

  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  if (ac) abortControllers.set(key, ac);

  const p = doFetch(`/api/files/search?cwd=${encodeURIComponent(normRoot)}&limit=${WORKSPACE_INDEX_FETCH_LIMIT}`, {
    cache: 'no-store',
    ...(ac ? { signal: ac.signal } : {}),
  })
    .then(async (r) => {
      // 响应返回后第 1 次版本隔离核验：旧 epoch 或已切受限态则无条件丢弃
      if (reqEpoch !== authEpoch || !currentLocalAllowed) return null;
      if (!r || !r.ok) {
        const failed = {
          ...EMPTY_INDEX_SNAPSHOT,
          root: normRoot,
          rootKey: key,
          status: 'failed',
          pathSetSig: 'failed',
          fetchedAt: Date.now(),
        };
        const prev = indexLru.get(key);
        touchLru(key, failed);
        if (!prev || prev.status !== 'failed') notifyRootListeners(key);
        return failed;
      }
      const d = await r.json().catch(() => null);
      // JSON 解析完成后第 2 次版本隔离核验：防微任务期间发生状态切换
      if (reqEpoch !== authEpoch || !currentLocalAllowed) return null;
      const next = buildWorkspaceFileIndexEntry(
        normRoot,
        Array.isArray(d?.files) ? d.files : [],
        Boolean(d?.truncated),
      );
      const prev = indexLru.get(key);
      touchLru(key, next);
      if (!prev || prev.status !== 'ready' || prev.pathSetSig !== next.pathSetSig) {
        notifyRootListeners(key);
      }
      return next;
    })
    .catch(() => {
      if (reqEpoch !== authEpoch || !currentLocalAllowed) return null;
      const failed = {
        ...EMPTY_INDEX_SNAPSHOT,
        root: normRoot,
        rootKey: key,
        status: 'failed',
        pathSetSig: 'failed',
        fetchedAt: Date.now(),
      };
      const prev = indexLru.get(key);
      touchLru(key, failed);
      if (!prev || prev.status !== 'failed') notifyRootListeners(key);
      return failed;
    })
    .finally(() => {
      if (inFlightFetches.get(key) === p) inFlightFetches.delete(key);
      if (ac && abortControllers.get(key) === ac) abortControllers.delete(key);
    });

  inFlightFetches.set(key, p);
  return p;
}

export function subscribeWorkspaceFileIndex(workspaceRoot, listener) {
  if (!currentLocalAllowed) return () => {};
  const key = workspaceRootKey(workspaceRoot);
  if (!key || typeof listener !== 'function') return () => {};
  installWsFileChangeListener();
  let subs = listenersByRootKey.get(key);
  if (!subs) {
    subs = new Set();
    listenersByRootKey.set(key, subs);
  }
  subs.add(listener);
  void refreshWorkspaceFileIndex(workspaceRoot);
  return () => {
    const cur = listenersByRootKey.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) listenersByRootKey.delete(key);
  };
}

export function shouldMountInlineFileRefSubscriber(prechecked, workspaceRoot, turnTouchedFiles = null) {
  if (!prechecked || !currentLocalAllowed) return false;
  if (prechecked.isAbsolute && !prechecked.matchedWorkspacePrefix) return false;
  if (prechecked.hasSlash || prechecked.hasDot) return true;
  const candLower = prechecked.candidatePath.toLowerCase();
  if (Array.isArray(turnTouchedFiles) && turnTouchedFiles.some((t) => t?.basenameLower === candLower)) {
    return true;
  }
  const snap = getWorkspaceFileIndexSnapshot(workspaceRoot);
  if (!snap || snap.status === 'idle' || snap.status === 'loading') return true;
  if (snap.status === 'ready') {
    return snap.basenameMap.has(candLower);
  }
  return false;
}

/** 测试辅助：清理/注入缓存 */
export function _resetWorkspaceFileIndexForTest({ allowLocal = false } = {}) {
  abortAllInFlightAndClearCache();
  listenersByRootKey.clear();
  protectedRootKeys = new Set();
  authEpoch = 0;
  lastAuthSig = null;
  currentLocalAllowed = Boolean(allowLocal);
}

export function _injectWorkspaceFileIndexForTest(workspaceRoot, entry) {
  const key = workspaceRootKey(workspaceRoot);
  if (!key) return;
  touchLru(key, entry);
  notifyRootListeners(key);
}
