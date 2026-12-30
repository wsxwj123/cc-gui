// r363 M1: SDK 流式与历史过程文本清洗、思考估算量格式化、子任务用量格式化及工作组摘要回退纯函数。

const PROGRESS_CTRL_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/**
 * 清洗过程进度/摘要纯文本：剥离控制符与 Bidi 覆盖符，折叠空白并按码点截断。
 */
export function sanitizeProgressText(raw, maxLen = 120) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(PROGRESS_CTRL_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const limit = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 120;
  const chars = Array.from(cleaned);
  return chars.length > limit ? `${chars.slice(0, limit).join('').trimEnd()}…` : cleaned;
}

/**
 * 格式化当前思考块的近似估算 token 提示（仅接受有限正数；非计费精确值）。
 * 例：420 → "约 420 tokens"，1200 → "约 1.2k tokens"。
 */
export function formatThinkingTokensHint(estimatedTokens) {
  if (typeof estimatedTokens !== 'number' || !Number.isFinite(estimatedTokens) || estimatedTokens <= 0) {
    return '';
  }
  const n = Math.round(estimatedTokens);
  if (n <= 0) return '';
  if (n >= 1000) {
    const k = n / 1000;
    const formatted = k >= 10 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '');
    return `约 ${formatted}k tokens`;
  }
  return `约 ${n} tokens`;
}

/**
 * 格式化 task_progress.usage（tool_uses / duration_ms / total_tokens）为紧凑中文元信息。
 * 例：{ tool_uses: 3, duration_ms: 12000 } → "3 次工具 · 12s"。
 */
export function formatTaskProgressUsage(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const parts = [];
  const toolUses = usage.tool_uses;
  if (typeof toolUses === 'number' && Number.isFinite(toolUses) && toolUses > 0) {
    parts.push(`${Math.floor(toolUses)} 次工具`);
  }
  const durationMs = usage.duration_ms;
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    const totalSec = Math.max(1, Math.round(durationMs / 1000));
    if (totalSec < 60) {
      parts.push(`${totalSec}s`);
    } else {
      const m = Math.floor(totalSec / 60);
      const s = totalSec % 60;
      parts.push(s > 0 ? `${m}m${s}s` : `${m}m`);
    }
  }
  if (parts.length === 0) {
    const totalTokens = usage.total_tokens;
    if (typeof totalTokens === 'number' && Number.isFinite(totalTokens) && totalTokens > 0) {
      const t = Math.round(totalTokens);
      if (t >= 1000) {
        parts.push(`${(t / 1000).toFixed(1).replace(/\.0$/, '')}k tokens`);
      } else {
        parts.push(`${t} tokens`);
      }
    }
  }
  return parts.join(' · ');
}

/**
 * 解析工作组折叠头行的自然语言摘要：
 * 倒序匹配组内工具调用 id，优先级：实时 liveToolSummariesMap → 历史 historyToolSummariesMap → 空串（由调用方回退既有动作化摘要）。
 */
export function resolveWorkGroupSummary(items, liveToolSummariesMap = null, historyToolSummariesMap = null) {
  const list = Array.isArray(items) ? items : [];
  const liveMap = liveToolSummariesMap && typeof liveToolSummariesMap === 'object' ? liveToolSummariesMap : null;
  const histMap = historyToolSummariesMap && typeof historyToolSummariesMap === 'object' ? historyToolSummariesMap : null;
  if (!liveMap && !histMap) return '';
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const b = list[i];
    const id = b?.type === 'tool_use' && b.toolCall && typeof b.toolCall.id === 'string' ? b.toolCall.id : '';
    if (!id) continue;
    const raw = (liveMap && Object.prototype.hasOwnProperty.call(liveMap, id) ? liveMap[id] : '')
      || (histMap && Object.prototype.hasOwnProperty.call(histMap, id) ? histMap[id] : '');
    if (raw) {
      const clean = sanitizeProgressText(raw, 120);
      if (clean) return clean;
    }
  }
  return '';
}
