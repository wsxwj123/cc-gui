// r329: Diff 行号元信息解析与审查批注格式化（纯函数模块，无 DOM/React 依赖，裸 node 可直接单测）。

const HUNK_RANGE_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

/**
 * 切分 unified diff 原始行。
 * 保持与原 DiffViewer.parseDiffLines 一致：仅前两行识别 ---/+++ 文件头，
 * 正文里以 --/++ 开头的代码行（如 SQL 注释）不会被误判为文件头。
 */
export function splitDiffLines(diffText) {
  return String(diffText || '').split('\n').map((text, i) => {
    if (i < 2 && (text.startsWith('+++') || text.startsWith('---'))) return { type: 'file', text };
    if (text.startsWith('@@')) return { type: 'hunk', text };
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
    if (line.type === 'file') continue;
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

    const lines = [`### \`${group.displayPath}\``];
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
