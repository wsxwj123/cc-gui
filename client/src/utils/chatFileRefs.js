// r352 M11: AI 回复正文行内代码（`...`）真实文件路径识别、工作区 LRU 文件索引与四级确定性消歧。
// 零改动 CLI System Prompt；纯 JS 核心（无 React/Node 依赖），裸 node 可直接单测。
import {
  parseLineFragment,
  stripTrailingColonLineRange,
  validateDecodedLocalPath,
} from './chatLinks.js';

export const WORKSPACE_INDEX_LRU_MAX = 12;
export const WORKSPACE_INDEX_FETCH_LIMIT = 10000;
const WS_REFRESH_DEBOUNCE_MS = 3000;

const CODE_OPERATOR_RE = /[${}()[\]=<>|&;*?"'`]/;
const PROTOCOL_HEAD_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const FORBIDDEN_SCHEME_HEAD_RE = /^(?:javascript|vbscript|data|blob|mailto|tel|sms|about|chrome|edge):/i;
const PURE_NUMBER_OR_VERSION_RE = /^v?\d+(?:\.\d+)*$/i;
const DOT_ONLY_RE = /^\.{1,2}\/?$/;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:\//;

function normalizePosixSlashes(p) {
  if (typeof p !== 'string') return '';
  let s = p;
  if (s.startsWith('\\\\?\\UNC\\') || s.startsWith('//?/UNC/')) {
    s = '//' + s.slice(8);
  } else if (s.startsWith('\\\\?\\') || s.startsWith('//?/')) {
    s = s.slice(4);
  }
  return s.replace(/\\/g, '/');
}

export function normalizeWorkspaceRootForPrefix(workspaceRoot) {
  if (typeof workspaceRoot !== 'string') return '';
  const trimmed = workspaceRoot.trim();
  if (!trimmed) return '';
  const posix = normalizePosixSlashes(trimmed);
  if (posix === '/') return '/';
  if (/^[A-Za-z]:\/+$/.test(posix)) return `${posix[0]}:/`;
  return posix.replace(/\/+$/, '');
}

export function workspaceRootKey(workspaceRoot) {
  const norm = normalizeWorkspaceRootForPrefix(workspaceRoot);
  if (!norm) return '';
  return norm.toLowerCase();
}

function isWindowsPathStyle(p) {
  return typeof p === 'string' && (p.includes('\\') || /^[A-Za-z]:(?:\/|$)/.test(p));
}

function splitTailLineFragmentForCode(pathStr) {
  const lastSlash = pathStr.lastIndexOf('/');
  const prefix = pathStr.slice(0, lastSlash + 1);
  const tail = pathStr.slice(lastSlash + 1);
  const lastHash = tail.lastIndexOf('#');
  if (lastHash >= 0) {
    const frag = tail.slice(lastHash);
    const parsed = parseLineFragment(frag);
    if (parsed) {
      return {
        path: prefix + tail.slice(0, lastHash),
        startLine: parsed.startLine,
        endLine: parsed.endLine,
        hasLineFragment: true,
      };
    }
  }
  return {
    path: pathStr,
    startLine: null,
    endLine: null,
    hasLineFragment: false,
  };
}

/**
 * 同步零分配快筛：
 * 1. 先剥离规范化含空格 workspaceRoot（剥尾斜杠、特判根 `/`、折叠比对按 prefixLen 切片保留原样大小写）；
 * 2. 再对剩余路径执行禁空白、禁代码操作符、禁 `-`/`@` 开头、禁协议头、禁纯数字/版本号/IP、禁孤立 `./`/`../`；
 * 3. 剥离合法尾部 `#L` 或冒号行号并执行安全复检。
 * 未通过快筛直接返回 null（保持原生 <code>，零订阅、零组件挂载）。
 */
export function quickPrecheckInlineFileRef(rawText, workspaceRoot = '') {
  if (typeof rawText !== 'string') return null;
  if (!rawText || rawText.length > 512) return null;
  if (/[\r\n\t]/.test(rawText)) return null;
  const trimmed = rawText.trim();
  if (!trimmed || trimmed !== rawText) return null;

  // 第一步：必须在禁空白之前剥离含空格工作区前缀，并保留原始大小写
  const normRaw = normalizePosixSlashes(trimmed);
  const normRoot = normalizeWorkspaceRootForPrefix(workspaceRoot);
  let working = normRaw;
  let matchedWorkspacePrefix = false;

  if (normRoot) {
    const prefixWithSlash = normRoot === '/' ? '/' : `${normRoot}/`;
    const foldedRaw = normRaw.toLowerCase();
    const foldedPrefix = prefixWithSlash.toLowerCase();
    if (foldedRaw.startsWith(foldedPrefix) && normRaw.length > prefixWithSlash.length) {
      working = normRaw.slice(prefixWithSlash.length);
      matchedWorkspacePrefix = true;
    }
  }

  // 第二步：严格词法过滤
  if (!working || /\s/.test(working)) return null;
  if (CODE_OPERATOR_RE.test(working)) return null;
  if (working.startsWith('-') || working.startsWith('@')) return null;
  if (PROTOCOL_HEAD_RE.test(working) || FORBIDDEN_SCHEME_HEAD_RE.test(working)) return null;
  if (working.startsWith('//') || working.startsWith('\\\\')) return null;
  if (DOT_ONLY_RE.test(working)) return null;

  // 剥离尾部行号（#L 优先；若已有 #L 严禁再剥冒号）
  const hashSplit = splitTailLineFragmentForCode(working);
  let cleanPath = hashSplit.path;
  let startLine = hashSplit.startLine;
  let endLine = hashSplit.endLine;
  let hasLineFragment = hashSplit.hasLineFragment;

  if (!hasLineFragment) {
    const colonSplit = stripTrailingColonLineRange(cleanPath);
    if (colonSplit.matched) {
      cleanPath = colonSplit.path;
      startLine = colonSplit.startLine;
      endLine = colonSplit.endLine;
      hasLineFragment = true;
    }
  }

  // 剥离可选前导 `./`
  let hadDotSlash = false;
  if (cleanPath.startsWith('./')) {
    cleanPath = cleanPath.slice(2);
    hadDotSlash = true;
  }
  if (!cleanPath || cleanPath.endsWith('/') || DOT_ONLY_RE.test(cleanPath)) return null;

  // 禁纯数字、版本号与 IP（0, 200, 403, v0.2.509, 127.0.0.1 等）
  if (PURE_NUMBER_OR_VERSION_RE.test(cleanPath)) return null;

  // 禁路径穿越段
  const segs = cleanPath.split('/');
  if (segs.some((s) => s === '..')) return null;

  // 统一安全复检（拦截 ADS/非法冒号、保留设备名、UNC 等）
  const check = validateDecodedLocalPath(cleanPath);
  if (!check.ok) return null;

  const isAbsolute = !matchedWorkspacePrefix && (cleanPath.startsWith('/') || WIN_DRIVE_ABS_RE.test(cleanPath));
  return {
    rawText: trimmed,
    candidatePath: cleanPath,
    isAbsolute,
    matchedWorkspacePrefix,
    hadDotSlash,
    hasSlash: cleanPath.includes('/'),
    hasDot: cleanPath.includes('.'),
    startLine,
    endLine,
    hasLineFragment,
  };
}

/**
 * 构建工作区文件索引内存条目（纯函数，单测可直接调用构造测试索引）。
 */
export function buildWorkspaceFileIndexEntry(workspaceRoot, files = [], truncated = false) {
  const root = normalizeWorkspaceRootForPrefix(workspaceRoot);
  const rootKey = workspaceRootKey(root);
  const relPathExactMap = new Map();
  const relPathLowerMap = new Map();
  const basenameMap = new Map();
  const cleanFiles = [];

  for (const raw of Array.isArray(files) ? files : []) {
    if (typeof raw !== 'string') continue;
    const rel = normalizePosixSlashes(raw).replace(/^\.\//, '').replace(/^\/+/, '');
    if (!rel || rel.endsWith('/')) continue;
    if (relPathExactMap.has(rel)) continue;
    cleanFiles.push(rel);
    relPathExactMap.set(rel, rel);

    const lowerRel = rel.toLowerCase();
    const prevLower = relPathLowerMap.get(lowerRel);
    if (prevLower === undefined) relPathLowerMap.set(lowerRel, rel);
    else relPathLowerMap.set(lowerRel, null); // 大小写冲突标记为歧义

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

  const sortedSig = `${truncated ? '1' : '0'}:${cleanFiles.length}:${cleanFiles.slice(0, 64).join('|')}:${cleanFiles.slice(-16).join('|')}`;
  return {
    root,
    rootKey,
    status: 'ready',
    files: cleanFiles,
    relPathExactMap,
    relPathLowerMap,
    basenameMap,
    truncated: Boolean(truncated),
    pathSetSig: sortedSig,
    fetchedAt: Date.now(),
  };
}

/**
 * 四级确定性消歧：
 * ① 精确相对路径命中工作区索引或本轮工具触达文件；
 * ② 无斜杠短名优先匹配本轮工具触达文件（改过 'written' 优先于读过 'read'，须唯一）；
 * ③ 仅当 !indexEntry.truncated 时，查工作区全局唯一短名（matches.length === 1）；
 * ④ 重名歧义或未命中 → 返回 null（保持普通行内代码）。
 */
export function resolveInlineFileRef(prechecked, indexEntry = null, turnTouchedFiles = null) {
  if (!prechecked || !prechecked.candidatePath) return null;
  if (prechecked.isAbsolute && !prechecked.matchedWorkspacePrefix) return null;

  const cand = prechecked.candidatePath;
  const candLower = cand.toLowerCase();
  const touched = Array.isArray(turnTouchedFiles) ? turnTouchedFiles : [];
  const winFold = Boolean(
    isWindowsPathStyle(prechecked.rawText)
    || isWindowsPathStyle(indexEntry?.root || ''),
  );

  const pack = (relPath, tier) => ({
    relPath,
    startLine: prechecked.startLine,
    endLine: prechecked.endLine,
    hasLineFragment: prechecked.hasLineFragment,
    tier,
  });

  const hasExplicitPath = Boolean(prechecked.hasSlash || prechecked.hadDotSlash || prechecked.matchedWorkspacePrefix);

  // ① 精确路径匹配（仅当带显式路径分隔符、./ 或工作区绝对前缀；无斜杠短名严格进入 ②→③ 消歧防根目录同名抢占或截断误判）
  if (hasExplicitPath) {
    if (indexEntry?.status === 'ready') {
      const exact = indexEntry.relPathExactMap.get(cand);
      if (exact) return pack(exact, 1);
      if (winFold) {
        const folded = indexEntry.relPathLowerMap.get(candLower);
        if (folded) return pack(folded, 1);
      }
    }
    if (touched.length > 0) {
      const exactTouched = touched.find((t) => (
        t?.relPath === cand || (winFold && t?.relPath?.toLowerCase() === candLower)
      ));
      if (exactTouched) return pack(exactTouched.relPath, 1);
    }
    return null;
  }

  // ② 无斜杠短名 → 本轮工具触达文件（改过优先于读过）
  if (touched.length > 0) {
    const matches = touched.filter((t) => (
      t && (t.basename === cand || (winFold && t.basenameLower === candLower))
    ));
    if (matches.length > 0) {
      const written = matches.filter((t) => t.kind === 'written');
      if (written.length === 1) return pack(written[0].relPath, 2);
      if (written.length > 1) return null; // 同轮改了多个同名文件，保守不猜
      if (matches.length === 1) return pack(matches[0].relPath, 2);
      return null; // 同轮读了多个同名文件，存在歧义
    }
  }

  // ③ 工作区全局唯一短名（截断态严格禁用！）
  if (indexEntry?.status === 'ready' && indexEntry.truncated !== true) {
    const candidates = indexEntry.basenameMap.get(candLower);
    if (Array.isArray(candidates) && candidates.length > 0) {
      if (winFold) {
        if (candidates.length === 1) return pack(candidates[0], 3);
        return null;
      }
      // POSIX 大小写敏感精确比对文件名，且全局唯一
      const exactNameMatches = candidates.filter((rel) => {
        const idx = rel.lastIndexOf('/');
        const base = idx >= 0 ? rel.slice(idx + 1) : rel;
        return base === cand;
      });
      if (exactNameMatches.length === 1) return pack(exactNameMatches[0], 3);
    }
  }

  return null;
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

// ── 12 项 LRU 工作区文件索引管理器（保护活跃分屏工作区 + WS 3s 防抖 + 公网 403 静默降级） ──
const indexLru = new Map(); // rootKey -> entry
const inFlightFetches = new Map(); // rootKey -> Promise
const listenersByRootKey = new Map(); // rootKey -> Set<fn>
const wsDebounceTimers = new Map(); // rootKey -> timerId
let protectedRootKeys = new Set();
let wsListenerInstalled = false;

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
    const changedRoot = ev?.detail?.root || '';
    const changedKey = workspaceRootKey(changedRoot);
    if (!changedKey) return;
    for (const [k, entry] of indexLru.entries()) {
      if (k === changedKey || k.startsWith(`${changedKey}/`) || changedKey.startsWith(`${k}/`)) {
        const oldTimer = wsDebounceTimers.get(k);
        if (oldTimer) clearTimeout(oldTimer);
        wsDebounceTimers.set(k, setTimeout(() => {
          wsDebounceTimers.delete(k);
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
  const normRoot = normalizeWorkspaceRootForPrefix(workspaceRoot);
  const key = workspaceRootKey(normRoot);
  if (!key) return Promise.resolve(null);
  // 公网受限模式下 $HOME 下路径脱敏为 ~/...，非绝对路径直接静默降级不发请求避免 400
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(normRoot)) return Promise.resolve(null);
  installWsFileChangeListener();

  const existing = indexLru.get(key);
  if (!force && existing && (existing.status === 'ready' || existing.status === 'failed')) {
    touchLru(key, existing);
    return Promise.resolve(existing);
  }
  if (inFlightFetches.has(key)) {
    return inFlightFetches.get(key);
  }

  if (!existing) {
    touchLru(key, {
      root: normRoot,
      rootKey: key,
      status: 'loading',
      files: [],
      relPathExactMap: new Map(),
      relPathLowerMap: new Map(),
      basenameMap: new Map(),
      truncated: false,
      pathSetSig: '',
      fetchedAt: 0,
    });
  }

  const doFetch = fetchFn || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) return Promise.resolve(indexLru.get(key) || null);

  const p = doFetch(`/api/files/search?cwd=${encodeURIComponent(normRoot)}&limit=${WORKSPACE_INDEX_FETCH_LIMIT}`, {
    cache: 'no-store',
  })
    .then(async (r) => {
      if (!r || !r.ok) {
        const failed = {
          root: normRoot,
          rootKey: key,
          status: 'failed',
          files: [],
          relPathExactMap: new Map(),
          relPathLowerMap: new Map(),
          basenameMap: new Map(),
          truncated: false,
          pathSetSig: 'failed',
          fetchedAt: Date.now(),
        };
        const prev = indexLru.get(key);
        touchLru(key, failed);
        if (!prev || prev.status !== 'failed') notifyRootListeners(key);
        return failed;
      }
      const d = await r.json().catch(() => null);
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
      const failed = {
        root: normRoot,
        rootKey: key,
        status: 'failed',
        files: [],
        relPathExactMap: new Map(),
        relPathLowerMap: new Map(),
        basenameMap: new Map(),
        truncated: false,
        pathSetSig: 'failed',
        fetchedAt: Date.now(),
      };
      const prev = indexLru.get(key);
      touchLru(key, failed);
      if (!prev || prev.status !== 'failed') notifyRootListeners(key);
      return failed;
    })
    .finally(() => {
      inFlightFetches.delete(key);
    });

  inFlightFetches.set(key, p);
  return p;
}

export function subscribeWorkspaceFileIndex(workspaceRoot, listener) {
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

/**
 * 防长对话扇出快判：
 * 对无 `/` 且无 `.` 的纯单标识符，仅当命中本轮工具文件、工作区已就绪索引 basenameMap，或索引仍在首拉中时才挂载订阅组件。
 */
export function shouldMountInlineFileRefSubscriber(prechecked, workspaceRoot, turnTouchedFiles = null) {
  if (!prechecked) return false;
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
export function _resetWorkspaceFileIndexForTest() {
  for (const t of wsDebounceTimers.values()) clearTimeout(t);
  wsDebounceTimers.clear();
  indexLru.clear();
  inFlightFetches.clear();
  listenersByRootKey.clear();
  protectedRootKeys = new Set();
}

export function _injectWorkspaceFileIndexForTest(workspaceRoot, entry) {
  const key = workspaceRootKey(workspaceRoot);
  if (!key) return;
  touchLru(key, entry);
  notifyRootListeners(key);
}
