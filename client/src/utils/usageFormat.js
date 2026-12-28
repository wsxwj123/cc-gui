// r325: AI 回复底部紧凑纯文字用量格式化工具（纯函数，支持 Node 单测直调）

/**
 * 紧凑数量格式：
 * - < 1,000：原整数（如 286）
 * - [1,000, 999,950)：k 单位，保留 1 位小数并去 .0（如 1.2k、12k、999.9k）
 * - >= 999,950（含四舍五入进位达 1000k 的边界值）：统一归入 M 单位（如 1M、1.2M）
 */
export function formatCompactCount(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '0';
  if (v < 1_000) return String(Math.round(v));
  if (v < 999_950) {
    const k = Math.round((v / 1_000) * 10) / 10;
    return `${k % 1 === 0 ? Math.trunc(k) : k.toFixed(1)}k`;
  }
  const m = Math.round((v / 1_000_000) * 10) / 10;
  return `${m % 1 === 0 ? Math.trunc(m) : m.toFixed(1)}M`;
}

export function shortUsageModel(model) {
  if (!model || typeof model !== 'string') return '';
  return model.replace(/\[1m\]/ig, '').trim();
}
