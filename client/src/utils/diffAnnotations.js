// r329: Diff 行号元信息解析与审查批注格式化（纯函数模块，无 DOM/React 依赖，裸 node 可直接单测）。
import { queueKeyFor } from './steerQueue.js';

const HUNK_RANGE_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

export const MAX_ANNOTATIONS_PER_SESSION = 100;
export const MAX_ANNOTATION_COMMENT_LEN = 2000;
export const MAX_ANNOTATION_SNIPPET_LEN = 4000;

/**
 * 切分 unified diff 原始行。
 * - 先规范化 Windows CRLF (\r\n / \r) 为 \n，防止行尾残留 \r；
 * - 仅前两行识别 ---/+++ 文件头，正文里以 --/++ 开头的代码行（如 SQL 注释）不会被误判为文件头；
 * - 识别 unified diff 的 `\ No newline at end of file` 元信息行（`type: 'meta'`），不计入代码行号。
 */
export function splitDiffLines(diffText) {
  return String(diffText || '').replace(/\r\n?/g, '\n').split('\n').map((text, i) => {
    if (i < 2 && (text.startsWith('+++') || text.startsWith('---'))) return { type: 'file', text };
    if (text.startsWith('@@')) return { type: 'hunk', text };
    if (text.startsWith('\\ ')) return { type: 'meta', text };
    if (text.startsWith('+')) return { type: 'add', text };
    if (text.startsWith('-')) return { type: 'del', text };
    return { type: 'ctx', text };
  });
}

function extractFileLabel(lines) {
  const pick = (prefix) => {
    const line = lines.find((l) => l.type === 'file' && l.text.startsWith(prefix));
    if (!line) return '';
    const p = line.text.slice(4).trim();
    return p === '/dev/null' ? '' : p.replace(/^[ab]\//, '');
  };
  return pick('+++') || pick('---');
}

/**
 * 解析 unified diff 并附带每行精确行号或 hunk 内代码行序号：
 * - 当存在 `@@ -a,b +c,d @@` 时推算真实 `oldLine` / `newLine`；
 * - 当为裸 `@@` 或无行号头（如 `@@ edit #1 @@`）时 `oldLine` / `newLine` 为 null，
 *   绝不虚构不存在的文件绝对行号，仅提供 `hunkLineIndex` 与 `codeIndex`。
 */
export function parseUnifiedDiffWithLines(diffText) {
  const lines = splitDiffLines(diffText).filter((line) => line.text !== '');
  const rows = [];
  let adds = 0;
  let dels = 0;
  let hunkIndex = 0;
  let hunkLineIndex = 0;
  let codeIndex = 0;
  let hasLineNumbers = false;
  let oldCur = null;
  let newCur = null;

  for (const line of lines) {
    if (line.type === 'file' || line.type === 'meta') continue;
    if (line.type === 'hunk') {
      hunkIndex += 1;
      hunkLineIndex = 0;
      const m = line.text.match(HUNK_RANGE_RE);
      let label = '';
      if (m) {
        hasLineNumbers = true;
        oldCur = Number.parseInt(m[1], 10);
        newCur = Number.parseInt(m[3], 10);
        label = (m[5] || '').trim();
      } else {
        hasLineNumbers = false;
        oldCur = null;
        newCur = null;
        const rest = line.text.replace(/^@@.*?@@/, '').trim();
        label = /^@@.*@@/.test(line.text) ? rest : line.text.slice(2).trim();
      }
      // 仅在 @@ 后面带有说明文字时渲染 hunk 标题行，保持 r158 布局合同
      if (label) {
        rows.push({
          type: 'hunk',
          content: label,
          oldLine: null,
          newLine: null,
          codeIndex: null,
          hunkIndex,
          hunkLineIndex: null,
          hasLineNumbers,
        });
      }
      continue;
    }

    codeIndex += 1;
    hunkLineIndex += 1;

    if (line.type === 'add') {
      adds += 1;
      const newLine = hasLineNumbers ? newCur : null;
      if (hasLineNumbers) newCur += 1;
      rows.push({
        type: 'add',
        content: line.text.slice(1),
        oldLine: null,
        newLine,
        codeIndex,
        hunkIndex,
        hunkLineIndex,
        hasLineNumbers,
      });
      continue;
    }

    if (line.type === 'del') {
      dels += 1;
      const oldLine = hasLineNumbers ? oldCur : null;
      if (hasLineNumbers) oldCur += 1;
      rows.push({
        type: 'del',
        content: line.text.slice(1),
        oldLine,
        newLine: null,
        codeIndex,
        hunkIndex,
        hunkLineIndex,
        hasLineNumbers,
      });
      continue;
    }

    const oldLine = hasLineNumbers ? oldCur : null;
    const newLine = hasLineNumbers ? newCur : null;
    if (hasLineNumbers) {
      oldCur += 1;
      newCur += 1;
    }
    rows.push({
      type: 'ctx',
      content: line.text.startsWith(' ') ? line.text.slice(1) : line.text,
      oldLine,
      newLine,
      codeIndex,
      hunkIndex,
      hunkLineIndex,
      hasLineNumbers,
    });
  }

  return { rows, adds, dels, fileLabel: extractFileLabel(lines) };
}

/**
 * 根据被选中的代码行数组产出可读范围标签：
 * - 有真实 newLine：`L12` / `L12-L15`
 * - 仅有真实 oldLine（全删除行）：`旧 L12` / `旧 L12-L15`
 * - 裸 `@@` 无绝对行号：同 hunk 用 hunk 内代码行序号 `变更第 4 行` / `变更第 4-6 行`；
 *   跨多个无号 hunk 退回全局代码行序号，保证起止单调递增。
 */
export function formatLineRangeLabel(selectedRows) {
  const codeRows = (Array.isArray(selectedRows) ? selectedRows : []).filter((r) => r && r.type !== 'hunk');
  if (codeRows.length === 0) return '';

  const newLines = codeRows.map((r) => r.newLine).filter((n) => typeof n === 'number' && Number.isFinite(n));
  if (newLines.length > 0) {
    const min = Math.min(...newLines);
    const max = Math.max(...newLines);
    return min === max ? `L${min}` : `L${min}-L${max}`;
  }

  const oldLines = codeRows.map((r) => r.oldLine).filter((n) => typeof n === 'number' && Number.isFinite(n));
  if (oldLines.length > 0) {
    const min = Math.min(...oldLines);
    const max = Math.max(...oldLines);
    return min === max ? `旧 L${min}` : `旧 L${min}-L${max}`;
  }

  const sameHunk = codeRows.every((r) => r.hunkIndex === codeRows[0].hunkIndex && typeof r.hunkLineIndex === 'number');
  const indices = sameHunk
    ? codeRows.map((r) => r.hunkLineIndex)
    : codeRows.map((r) => r.codeIndex).filter((n) => typeof n === 'number');
  if (indices.length === 0) return '';
  const min = Math.min(...indices);
  const max = Math.max(...indices);
  return min === max ? `变更第 ${min} 行` : `变更第 ${min}-${max} 行`;
}

/**
 * 从 rows 的 [startIdx, endIdx] 区间提取选区快照（跳过 hunk 标题行）。
 */
export function extractSelectionSnapshot(rows, startIdx, endIdx) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  if (typeof startIdx !== 'number' || typeof endIdx !== 'number') return null;
  const lo = Math.max(0, Math.min(startIdx, endIdx));
  const hi = Math.min(rows.length - 1, Math.max(startIdx, endIdx));
  const picked = [];
  for (let i = lo; i <= hi; i += 1) {
    const row = rows[i];
    if (row && row.type !== 'hunk') picked.push({ row, index: i });
  }
  if (picked.length === 0) return null;

  const selectedRows = picked.map((p) => p.row);
  const lineLabel = formatLineRangeLabel(selectedRows);
  const snippet = selectedRows
    .map((r) => `${r.type === 'add' ? '+' : r.type === 'del' ? '-' : ' '}${r.content ?? ''}`)
    .join('\n');

  const firstNew = selectedRows.find((r) => typeof r.newLine === 'number')?.newLine;
  const firstOld = selectedRows.find((r) => typeof r.oldLine === 'number')?.oldLine;
  const startLine = firstNew ?? firstOld ?? selectedRows[0].codeIndex ?? picked[0].index;

  return {
    startRowIndex: picked[0].index,
    endRowIndex: picked[picked.length - 1].index,
    startLine,
    lineCount: picked.length,
    lineLabel,
    snippet,
  };
}

/**
 * 用安全 Markdown 围栏包裹代码片段：自动计算片段内最长连续反引号长度 + 1（至少 3），
 * 防止代码内容包含 ``` 时破坏围栏结构。
 */
export function wrapSafeCodeBlock(code, lang = 'diff') {
  const text = String(code ?? '');
  let maxBackticks = 0;
  const matches = text.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxBackticks) maxBackticks = m.length;
    }
  }
  const fence = '`'.repeat(Math.max(3, maxBackticks + 1));
  const header = lang ? `${fence}${lang}` : fence;
  return `${header}\n${text}\n${fence}`;
}

/**
 * 用安全 Markdown 行内代码反引号包裹路径/短文本：自动计算内部最长连续反引号 + 1，
 * 防止路径包含反引号时破坏标题格式。
 */
export function wrapSafeInlineCode(text) {
  const s = String(text ?? '');
  let maxBackticks = 0;
  const matches = s.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxBackticks) maxBackticks = m.length;
    }
  }
  const ticks = '`'.repeat(maxBackticks + 1);
  const needsPad = s.startsWith('`') || s.endsWith('`') || (s.startsWith(' ') && s.endsWith(' ') && s.trim().length > 0);
  return needsPad ? `${ticks} ${s} ${ticks}` : `${ticks}${s}${ticks}`;
}

function normalizeSortPath(p) {
  return String(p || '').trim().replace(/\\/g, '/').toLowerCase();
}

function numericOrInf(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : Number.POSITIVE_INFINITY;
}

/**
 * 将单条或多条审查批注汇总为结构化 Markdown 提示词：
 * - 自动过滤空批注与无效对象；
 * - 按文件分组并按规范路径稳定排序（未指定文件的条目排在最后）；
 * - 同文件内按行号/行索引升序排列，再按创建时间升序。
 */
export function formatAnnotationsForPrompt(annotations) {
  if (!Array.isArray(annotations) || annotations.length === 0) return '';

  const valid = [];
  for (let idx = 0; idx < annotations.length; idx += 1) {
    const item = annotations[idx];
    if (!item || typeof item !== 'object') continue;
    const comment = String(item.comment ?? '').trim();
    if (!comment) continue;
    valid.push({
      filePath: String(item.filePath ?? '').trim(),
      lineLabel: String(item.lineLabel ?? '').trim(),
      snippet: item.snippet == null ? '' : String(item.snippet),
      comment,
      startLine: numericOrInf(item.startLine),
      startRowIndex: numericOrInf(item.startRowIndex),
      endRowIndex: numericOrInf(item.endRowIndex),
      createdAt: numericOrInf(item.createdAt),
      _order: idx,
    });
  }

  if (valid.length === 0) return '';

  const groupsMap = new Map();
  for (const item of valid) {
    const key = normalizeSortPath(item.filePath);
    if (!groupsMap.has(key)) {
      groupsMap.set(key, { key, displayPath: item.filePath || '(未指定文件)', items: [] });
    }
    groupsMap.get(key).items.push(item);
  }

  const groups = [...groupsMap.values()].sort((a, b) => {
    if (!a.key && b.key) return 1;
    if (a.key && !b.key) return -1;
    return a.key.localeCompare(b.key);
  });

  const sections = ['请根据以下逐行代码审查批注进行修改：'];
  for (const group of groups) {
    group.items.sort((a, b) => (
      (a.startLine - b.startLine)
      || (a.startRowIndex - b.startRowIndex)
      || (a.endRowIndex - b.endRowIndex)
      || (a.createdAt - b.createdAt)
      || (a._order - b._order)
    ));

    const lines = [`### ${wrapSafeInlineCode(group.displayPath)}`];
    group.items.forEach((item, i) => {
      const loc = item.lineLabel ? `**${item.lineLabel}**：` : '';
      lines.push(`${i + 1}. ${loc}${item.comment}`);
      if (item.snippet.trim().length > 0) {
        lines.push(wrapSafeCodeBlock(item.snippet, 'diff'));
      }
    });
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}

/**
 * 规范化单条批注并强制单条文本/代码片段长度上限，防止超大输入撑爆 sessionStorage 配额。
 * @param {object} entry
 * @param {{ requireId?: boolean }} [opts]
 */
export function normalizeAnnotationEntry(entry, { requireId = false } = {}) {
  if (!entry || typeof entry !== 'object') return null;
  if (requireId && (typeof entry.id !== 'string' || !entry.id.trim())) return null;
  const rawComment = String(entry.comment ?? '').trim();
  if (!rawComment) return null;
  const comment = rawComment.length > MAX_ANNOTATION_COMMENT_LEN
    ? rawComment.slice(0, MAX_ANNOTATION_COMMENT_LEN)
    : rawComment;
  const rawSnippet = entry.snippet == null ? '' : String(entry.snippet);
  const snippet = rawSnippet.length > MAX_ANNOTATION_SNIPPET_LEN
    ? `${rawSnippet.slice(0, MAX_ANNOTATION_SNIPPET_LEN)}\n…(已截断)`
    : rawSnippet;
  return {
    ...entry,
    filePath: String(entry.filePath ?? '').trim(),
    lineLabel: String(entry.lineLabel ?? '').trim(),
    snippet,
    comment,
  };
}

/**
 * 裁剪单会话批注列表至上限（保留最新的 MAX_ANNOTATIONS_PER_SESSION 条）并过滤无效项。
 */
export function clampSessionAnnotations(list, maxCount = MAX_ANNOTATIONS_PER_SESSION, opts = undefined) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const cap = Number.isInteger(maxCount) && maxCount > 0 ? maxCount : MAX_ANNOTATIONS_PER_SESSION;
  const normalized = [];
  for (const item of list) {
    const clean = normalizeAnnotationEntry(item, opts);
    if (clean) normalized.push(clean);
  }
  return normalized.length > cap ? normalized.slice(-cap) : normalized;
}

/**
 * 清洗从 sessionStorage 读取的批注列表：过滤缺失 id / comment 的脏项并强制单会话数量与文本上限。
 */
export function sanitizeStoredAnnotations(list) {
  return clampSessionAnnotations(list, MAX_ANNOTATIONS_PER_SESSION, { requireId: true });
}

/**
 * 解析审查面板「回填到输入框」的唯一 targetKey，与 FileExplorerPanel.jsx:463 及 ChatInput.jsx permKey 严格同口径：
 * 1. 仅在当前实际打开的窗格集合 openPanes = paneSessions.slice(0, paneCount) 中查找，忽略已关闭分屏槽残留；
 * 2. 多窗格同开同一 sessionId 时优先命中 activeTabIndex 对应的聚焦窗格，再回落首个同 sessionId 窗格；
 * 3. 单窗格模式下若 selectedSession.sessionId === sessionId，回落 queueKeyFor(selectedSession)；
 * 4. 严禁跨会话静默错填：若面板锁定在会话 A 而主区已打开窗格全是其他会话 B 或在首页，
 *    返回 `{ matched: false, targetKey: null, reason: 'session-not-open' }`，由 UI 提示用户先打开该会话。
 */
export function resolveComposerTargetKey({
  sessionId = null,
  paneSessions = [],
  paneCount = null,
  activeTabIndex = 0,
  selectedSession = null,
} = {}) {
  if (!sessionId) return { matched: false, targetKey: null, reason: 'no-session' };
  const panes = Array.isArray(paneSessions) ? paneSessions : [];
  const visibleCount = Number.isInteger(paneCount) && paneCount > 0
    ? Math.min(paneCount, panes.length)
    : panes.length;
  const openPanes = panes.slice(0, visibleCount);
  const safeIdx = Number.isInteger(activeTabIndex) && activeTabIndex >= 0 && activeTabIndex < openPanes.length
    ? activeTabIndex
    : 0;
  const focusedPane = openPanes[safeIdx] || null;

  if (focusedPane && focusedPane.sessionId === sessionId) {
    return { matched: true, targetKey: queueKeyFor(focusedPane), reason: 'focused-pane' };
  }
  const matchedPane = openPanes.find((p) => p && p.sessionId === sessionId);
  if (matchedPane) {
    return { matched: true, targetKey: queueKeyFor(matchedPane), reason: 'open-pane' };
  }
  if (visibleCount <= 1 && selectedSession && selectedSession.sessionId === sessionId) {
    return { matched: true, targetKey: queueKeyFor(selectedSession), reason: 'selected-session' };
  }
  return { matched: false, targetKey: null, reason: 'session-not-open' };
}
