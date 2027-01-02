// r349 M6: 回复末尾「更改文件审查条」与「本轮产物条」共享纯函数模块（无 React/Node 依赖，裸 node 可直接单测）。
// 职责：
//   1. normalizeWorkspaceRelPath(filePath, cwd)：跨平台共享路径规范化（保留 Windows UNC //server/share 前缀、
//      保留 / 与 C:/ 根路径尾斜杠、严格分隔边界剥离 cwd 杜绝 /proj 误剥 /proj-2、工作区外保留规范绝对 POSIX 路径）；
//   2. extractTurnChangedFiles(turn, cwd)：从本轮成功写盘的 Edit/MultiEdit/Write 提取并归并更改文件与 +X/-Y 统计，
//      中途中止或后续工具报错但前面已有成功写盘的回合仍完整保留；
//   3. extractTurnArtifacts(turn, cwd, excludedKeys)：与 session-artifacts.js 同口径提取本轮交付类产物，
//      并经同一路径规范化函数与 r343 内联媒体画廊共享去重（工作区 .svg 绝不重复）。

const WIN_DRIVE_RE = /^[A-Za-z]:(?:\/|$)/;
const WRITE_TOOL_NAMES = new Set(['Edit', 'MultiEdit', 'Write']);

// 与 server/services/session-artifacts.js DELIVERABLE_FILE_KINDS 保持 100% 同口径
const DELIVERABLE_EXTS = new Set([
  '.md',
  '.mdx',
  '.markdown',
  '.html',
  '.htm',
  '.svg',
  '.mmd',
  '.mermaid',
]);

// 项目元文件（仅排除 Markdown 元文档，不误排真实报告）
const MARKDOWN_EXTS = new Set(['.md', '.mdx', '.markdown']);
const META_DOC_STEMS = new Set([
  'readme',
  'changelog',
  'changes',
  'history',
  'license',
  'licence',
  'contributing',
  'code_of_conduct',
  'security',
  'claude',
  'agents',
  'learnings',
]);

function normalizeSinglePosixPath(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  // 剥 Windows 扩展长路径前缀 \\?\ 或 \\?\UNC\
  if (s.startsWith('\\\\?\\UNC\\') || s.startsWith('//?/UNC/')) {
    s = '//' + s.slice(8);
  } else if (s.startsWith('\\\\?\\') || s.startsWith('//?/')) {
    s = s.slice(4);
  }
  const hasUncPrefix = s.startsWith('\\\\') || s.startsWith('//');
  let posix = s.replace(/\\/g, '/');

  if (hasUncPrefix) {
    // 保留双斜杠 UNC 前缀 //server/share，仅折叠其后的连续斜杠
    const body = posix.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
    posix = '//' + body;
  } else {
    posix = posix.replace(/\/{2,}/g, '/');
  }

  // 仅剥除末尾多余的斜杠：保留 POSIX 根 "/"、Windows 盘符根 "C:/" 与 UNC 根 "//"
  if (posix === '/') return '/';
  if (/^[A-Za-z]:\/+$/.test(posix)) return `${posix[0]}:/`;
  if (hasUncPrefix && posix === '//') return '//';
  return posix.replace(/\/+$/, '');
}

export function isWindowsStylePath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  return rawPath.includes('\\') || WIN_DRIVE_RE.test(rawPath) || rawPath.startsWith('//');
}

/**
 * 跨平台路径规范化与工作区相对路径剥离：
 * - 反斜杠统一转为 `/`；
 * - 保留 `//server/share` Windows UNC 前缀，以及 `/`、`C:/` 根路径尾斜杠；
 * - 仅当 `normPath` 在目录边界上严格位于 `normCwd` 之下（`prefix = normCwd.endsWith('/') ? normCwd : normCwd + '/'`）
 *   时才剥离 `prefix`，杜绝 `/proj` 误剥 `/proj-2/a.js`；
 * - 工作区之外的文件保留规范化后的绝对 POSIX 路径。
 */
export function normalizeWorkspaceRelPath(filePath, cwd = '') {
  const normPath = normalizeSinglePosixPath(filePath);
  if (!normPath) return '';
  const normCwd = normalizeSinglePosixPath(cwd);
  if (!normCwd) return normPath;

  const prefix = normCwd.endsWith('/') ? normCwd : `${normCwd}/`;
  const ignoreCase = isWindowsStylePath(filePath) || isWindowsStylePath(cwd);

  if (ignoreCase) {
    if (normPath.toLowerCase().startsWith(prefix.toLowerCase())) {
      const rel = normPath.slice(prefix.length);
      return rel || normPath;
    }
    return normPath;
  }

  if (normPath.startsWith(prefix)) {
    const rel = normPath.slice(prefix.length);
    return rel || normPath;
  }
  return normPath;
}

/**
 * 跨平台归并 / 去重键：Windows 路径统一转小写，POSIX 路径保持大小写敏感。
 */
export function pathDedupeKey(filePath, cwd = '') {
  const rel = normalizeWorkspaceRelPath(filePath, cwd);
  if (!rel) return '';
  const ignoreCase = isWindowsStylePath(filePath) || isWindowsStylePath(cwd);
  return ignoreCase ? rel.toLowerCase() : rel;
}

export function splitFileDisplayParts(relOrAbsPath) {
  const norm = String(relOrAbsPath || '');
  const idx = norm.lastIndexOf('/');
  if (idx < 0) return { fileName: norm, dirPath: '' };
  return {
    fileName: norm.slice(idx + 1) || norm,
    dirPath: norm.slice(0, idx),
  };
}

function extOfLower(filePath) {
  const { fileName } = splitFileDisplayParts(normalizeSinglePosixPath(filePath));
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0) return '';
  return fileName.slice(dot).toLowerCase();
}

function stemOfLower(filePath) {
  const { fileName } = splitFileDisplayParts(normalizeSinglePosixPath(filePath));
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  return stem.toLowerCase();
}

function countLines(str) {
  if (str == null || str === '') return 0;
  const s = String(str);
  const parts = s.split('\n');
  // 末尾换行不计多一行
  return parts.length > 1 && parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
}

function calcEditStats(oldStr, newStr) {
  const oldLines = oldStr == null || oldStr === '' ? [] : String(oldStr).split('\n');
  const newLines = newStr == null || newStr === '' ? [] : String(newStr).split('\n');
  // 剥离共同前后缀以给出准确净增删行数，空输入退化全量计数（与 unifiedDiff / line-diff 口径一致）
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld -= 1;
    endNew -= 1;
  }
  const deletions = Math.max(0, endOld - start + 1);
  const additions = Math.max(0, endNew - start + 1);
  return { additions, deletions };
}

function collectTurnToolCalls(turn) {
  if (!turn || typeof turn !== 'object') return [];
  const out = [];
  const seenIds = new Set();
  const pushCall = (tc) => {
    if (!tc || typeof tc !== 'object') return;
    if (tc.id) {
      if (seenIds.has(tc.id)) return;
      seenIds.add(tc.id);
    }
    out.push(tc);
  };
  if (Array.isArray(turn.blocks)) {
    for (const blk of turn.blocks) {
      if (blk && blk.type === 'tool_use' && blk.toolCall) {
        pushCall(blk.toolCall);
      }
    }
  }
  if (Array.isArray(turn.toolCalls)) {
    for (const tc of turn.toolCalls) {
      pushCall(tc);
    }
  }
  return out;
}

/**
 * 判断一次写盘工具调用是否已成功落盘：
 * - 明确报错（isError: true）或本工具本身被中断（interrupted: true）不计入；
 * - 若历史记录已落盘且存在 result（非错误）则计入；
 * - 即使本回合后续被中止或后续工具报错，前面已完成且无错误的写盘仍保留。
 */
function isSuccessfulWriteCall(tc) {
  if (!tc || !WRITE_TOOL_NAMES.has(tc.name)) return false;
  if (!tc.input || typeof tc.input !== 'object') return false;
  const filePath = tc.input.file_path || tc.input.path;
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  if (!tc.result) return false;
  if (tc.result.isError === true || tc.result.interrupted === true) return false;
  return true;
}

/**
 * 从单轮对话提取所有成功写盘更改的文件清单（按跨平台规范路径归并）。
 */
export function extractTurnChangedFiles(turn, cwd = '') {
  const calls = collectTurnToolCalls(turn);
  if (calls.length === 0) return [];

  const byKey = new Map();
  const order = [];

  for (const tc of calls) {
    if (!isSuccessfulWriteCall(tc)) continue;
    const rawPath = String(tc.input.file_path || tc.input.path).trim();
    const relPath = normalizeWorkspaceRelPath(rawPath, cwd);
    const key = pathDedupeKey(rawPath, cwd);
    if (!key) continue;

    let add = 0;
    let del = 0;
    let opKind = 'edit';
    // r398 M3: 远程 compact=1 输入截断态跳过残缺片段假行数统计，仍保留更改文件条目
    const isInputTruncated = Boolean(
      tc._inputTruncated === true
      || (tc._truncated === true && typeof tc.input?._preview === 'string'),
    );

    if (tc.name === 'Write') {
      opKind = 'write';
      if (!isInputTruncated) {
        add = countLines(tc.input.content ?? '');
        del = 0;
      }
    } else if (tc.name === 'MultiEdit' && Array.isArray(tc.input.edits)) {
      opKind = 'edit';
      if (!isInputTruncated) {
        for (const ed of tc.input.edits) {
          if (!ed || typeof ed !== 'object') continue;
          const st = calcEditStats(ed.old_string ?? '', ed.new_string ?? '');
          add += st.additions;
          del += st.deletions;
        }
      }
    } else if (tc.name === 'Edit') {
      opKind = 'edit';
      if (!isInputTruncated) {
        const st = calcEditStats(tc.input.old_string ?? '', tc.input.new_string ?? '');
        add = st.additions;
        del = st.deletions;
      }
    }

    let rec = byKey.get(key);
    if (!rec) {
      const { fileName, dirPath } = splitFileDisplayParts(relPath);
      rec = {
        key,
        filePath: rawPath,
        normPath: normalizeSinglePosixPath(rawPath),
        relPath,
        fileName,
        dirPath,
        additions: 0,
        deletions: 0,
        editCount: 0,
        lastOp: opKind,
      };
      byKey.set(key, rec);
      order.push(rec);
    }
    rec.additions += add;
    rec.deletions += del;
    rec.editCount += 1;
    rec.lastOp = opKind;
    if (isInputTruncated) {
      rec.statsTruncated = true;
    }
  }

  return order;
}

/**
 * 从单轮对话提取交付产物清单（与 session-artifacts.js DELIVERABLE_FILE_KINDS 同口径），
 * 并跳过所有已由 r343 内联媒体画廊展示的路径（如工作区 .svg / 图片 / 音视频）。
 */
export function extractTurnArtifacts(turn, cwd = '', excludedKeys = null) {
  const calls = collectTurnToolCalls(turn);
  if (calls.length === 0) return [];

  const skipSet = new Set();
  if (excludedKeys) {
    for (const raw of excludedKeys) {
      const k = pathDedupeKey(raw, cwd);
      if (k) skipSet.add(k);
      const norm = normalizeSinglePosixPath(raw);
      if (norm) skipSet.add(isWindowsStylePath(raw) ? norm.toLowerCase() : norm);
    }
  }

  const byKey = new Map();
  const order = [];

  for (const tc of calls) {
    if (!isSuccessfulWriteCall(tc)) continue;
    // 产物条收录成功 Write / Edit 的交付类文档/预览文件（以 Write 为主）
    if (tc.name !== 'Write') continue;
    const rawPath = String(tc.input.file_path || tc.input.path).trim();
    const ext = extOfLower(rawPath);
    if (!DELIVERABLE_EXTS.has(ext)) continue;
    if (MARKDOWN_EXTS.has(ext) && META_DOC_STEMS.has(stemOfLower(rawPath))) continue;

    const relPath = normalizeWorkspaceRelPath(rawPath, cwd);
    const key = pathDedupeKey(rawPath, cwd);
    const normAbs = normalizeSinglePosixPath(rawPath);
    const absKey = isWindowsStylePath(rawPath) ? normAbs.toLowerCase() : normAbs;
    if (!key) continue;
    if (skipSet.has(key) || skipSet.has(absKey)) continue;

    if (!byKey.has(key)) {
      const { fileName, dirPath } = splitFileDisplayParts(relPath);
      const item = {
        key,
        filePath: rawPath,
        normPath: normAbs,
        relPath,
        fileName,
        dirPath,
        ext,
      };
      byKey.set(key, item);
      order.push(item);
    }
  }

  return order;
}

const READ_TOOL_NAMES = new Set(['Read', 'Glob', 'Grep']);

function extractResultTextLines(result) {
  if (!result) return [];
  const raw = typeof result === 'string'
    ? result
    : (typeof result.content === 'string'
      ? result.content
      : (Array.isArray(result.content)
        ? result.content.map((b) => (typeof b === 'string' ? b : (b?.text || ''))).join('\n')
        : ''));
  if (!raw) return [];
  return raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 400);
}

/**
 * r352 M11: 提取单轮对话中工具触达的文件集合（写优先于读），供正文反引号短名消歧使用。
 * - Edit / MultiEdit / Write → kind: 'written'
 * - Read / Glob / Grep → kind: 'read'
 * 返回按工作区相对路径规范化后的数组：[{ key, relPath, filePath, basename, basenameLower, kind }]
 */
export function extractTurnTouchedFiles(turn, cwd = '') {
  const calls = collectTurnToolCalls(turn);
  if (calls.length === 0) return [];

  const byKey = new Map();
  const order = [];
  const normCwd = normalizeSinglePosixPath(cwd);

  const addCandidate = (rawPath, kind) => {
    if (typeof rawPath !== 'string') return;
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.length > 512) return;
    // 跳过明显目录尾斜杠
    if (trimmed.endsWith('/') || trimmed.endsWith('\\')) return;
    const norm = normalizeSinglePosixPath(trimmed);
    if (!norm) return;
    // 若给出了 cwd，且 rawPath 是绝对路径但不在 cwd 内，则忽略
    const isAbs = norm.startsWith('/') || WIN_DRIVE_RE.test(norm) || norm.startsWith('//');
    let relPath = normalizeWorkspaceRelPath(trimmed, cwd);
    if (normCwd && isAbs) {
      const prefix = normCwd.endsWith('/') ? normCwd : `${normCwd}/`;
      const ignoreCase = isWindowsStylePath(trimmed) || isWindowsStylePath(cwd);
      const inside = ignoreCase
        ? norm.toLowerCase().startsWith(prefix.toLowerCase())
        : norm.startsWith(prefix);
      if (!inside) return;
    }
    relPath = relPath.replace(/^\.\//, '');
    if (!relPath || relPath === '.' || relPath === '..') return;
    const key = pathDedupeKey(relPath, '');
    if (!key) return;
    const existing = byKey.get(key);
    if (existing) {
      if (kind === 'written') existing.kind = 'written';
      return;
    }
    const { fileName } = splitFileDisplayParts(relPath);
    if (!fileName) return;
    const rec = {
      key,
      relPath,
      filePath: trimmed,
      basename: fileName,
      basenameLower: fileName.toLowerCase(),
      kind,
    };
    byKey.set(key, rec);
    order.push(rec);
  };

  for (const tc of calls) {
    if (!tc || !tc.name) continue;
    const isWrite = WRITE_TOOL_NAMES.has(tc.name);
    const isRead = READ_TOOL_NAMES.has(tc.name);
    if (!isWrite && !isRead) continue;
    if (tc.result?.isError === true || tc.result?.interrupted === true) continue;
    const inp = tc.input && typeof tc.input === 'object' ? tc.input : {};

    if (isWrite) {
      const p = inp.file_path || inp.path;
      if (typeof p === 'string' && p.trim()) addCandidate(p, 'written');
      continue;
    }

    if (tc.name === 'Read') {
      const p = inp.file_path || inp.path;
      if (typeof p === 'string' && p.trim()) addCandidate(p, 'read');
      continue;
    }

    if (tc.name === 'Glob') {
      for (const line of extractResultTextLines(tc.result)) {
        if (/\s/.test(line) && !line.startsWith(normCwd)) continue;
        if (/^(?:No files|Found\s+\d+|Error)/i.test(line)) continue;
        addCandidate(line, 'read');
      }
      continue;
    }

    if (tc.name === 'Grep') {
      const p = inp.path;
      if (typeof p === 'string' && p.trim() && /\.[A-Za-z0-9_-]{1,12}$/.test(p.trim())) {
        addCandidate(p, 'read');
      }
      for (const line of extractResultTextLines(tc.result)) {
        if (/^(?:No matches|Found\s+\d+|Error)/i.test(line)) continue;
        // Grep 常见格式：file/path.js:123:code 或纯 file/path.js
        const m = /^([^:\s][^:]*?)(?::\d+:[\s\S]*)?$/.exec(line);
        if (m && m[1] && !m[1].endsWith('/')) {
          addCandidate(m[1], 'read');
        }
      }
    }
  }

  return order;
}
