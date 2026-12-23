// 共享行级 LCS diff 与 unified diff 构造（从 routes/file-changes.js 抽离，前后端/多服务共用）。
// 保持与原 file-changes.js 逐字节一致的降级阈值（m * n > 4_000_000）与输出格式。

export const MAX_LCS_CELLS = 4_000_000;

/**
 * 行级 diff (LCS) 并返回是否因超阈值降级。
 * @param {string|null|undefined} oldStr
 * @param {string|null|undefined} newStr
 * @returns {{ ops: Array<[' '|'+'|'-', string]>, degraded: boolean }}
 */
export function lineDiffWithMeta(oldStr, newStr) {
  const a = oldStr == null ? [] : String(oldStr).split('\n');
  const b = newStr == null ? [] : String(newStr).split('\n');
  const m = a.length;
  const n = b.length;
  // 大文件保护：LCS dp 表 O(m×n) 内存（2000×2000≈32MB）。超阈值降级为整段删+整段增，
  // 避免会话里多个大文件 Edit 把 server 撑爆 OOM。
  if (m * n > MAX_LCS_CELLS) {
    return {
      ops: [...a.map((l) => ['-', l]), ...b.map((l) => ['+', l])],
      degraded: true,
    };
  }
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) { ops.push([' ', a[i]]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', a[i]]); i++; }
    else { ops.push(['+', b[j]]); j++; }
  }
  while (i < m) { ops.push(['-', a[i]]); i++; }
  while (j < n) { ops.push(['+', b[j]]); j++; }
  return { ops, degraded: false };
}

/**
 * 行级 diff (LCS)：只标真正变化的行，相同行作为上下文（' ' 前缀）。
 */
export function lineDiff(oldStr, newStr) {
  return lineDiffWithMeta(oldStr, newStr).ops;
}

/**
 * 构造单段 unified diff 字符串（与原 file-changes.js 逐字节一致）。
 */
export function unifiedDiff(filePath, oldStr, newStr, label = 'change') {
  const file = String(filePath || label).replace(/^[/\\]+/, '');
  const ops = lineDiff(oldStr, newStr);
  return [
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@',
    ...ops.map(([sign, line]) => `${sign}${line}`),
  ].join('\n');
}

/**
 * 构造单段 unified diff 并附带统计与降级标记。
 */
export function unifiedDiffWithMeta(filePath, oldStr, newStr, label = 'change') {
  const file = String(filePath || label).replace(/^[/\\]+/, '');
  const { ops, degraded } = lineDiffWithMeta(oldStr, newStr);
  const diff = [
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@',
    ...ops.map(([sign, line]) => `${sign}${line}`),
  ].join('\n');
  const { additions, deletions } = diffStats(diff);
  return { diff, additions, deletions, degraded };
}

/**
 * 构造 MultiEdit 降级时的分段拼接 unified diff（每段附 `@@ edit #k @@` 段落头）。
 * @param {string} filePath
 * @param {Array<{ old_string?: string, new_string?: string }>} edits
 * @param {string} [label]
 */
export function unifiedMultiEditDiff(filePath, edits, label = 'multiedit') {
  const file = String(filePath || label).replace(/^[/\\]+/, '');
  const lines = [`--- a/${file}`, `+++ b/${file}`];
  const list = Array.isArray(edits) ? edits : [];
  let degraded = false;
  list.forEach((edit, idx) => {
    lines.push(`@@ edit #${idx + 1} @@`);
    const res = lineDiffWithMeta(edit?.old_string ?? '', edit?.new_string ?? '');
    if (res.degraded) degraded = true;
    for (const [sign, line] of res.ops) {
      lines.push(`${sign}${line}`);
    }
  });
  const diff = lines.join('\n');
  const { additions, deletions } = diffStats(diff);
  return { diff, additions, deletions, degraded };
}

/**
 * 统计 unified diff 增删行数（仅跳过前两行 ---/+++ 文件头，正文里以 --/++ 开头的行照常计入）。
 */
export function diffStats(diff) {
  const lines = String(diff || '').split('\n');
  let additions = 0;
  let deletions = 0;
  lines.forEach((line, i) => {
    if (i < 2 && (line.startsWith('+++') || line.startsWith('---'))) return;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  });
  return { additions, deletions };
}
