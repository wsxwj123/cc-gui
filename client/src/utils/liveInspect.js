// r361a (P0-THINK-01): 实时过程可展开条目提取与上方 WorkGroup/legacy 防双份渲染判定（纯函数，零 React/DOM 依赖）。
import { groupCoworkBlocks } from './streamStatus.js';
import { tailBlockFp } from './reattachTail.js';

function extractGroupItems(blocks) {
  const segs = groupCoworkBlocks(Array.isArray(blocks) ? blocks : []);
  const items = [];
  for (const seg of segs) {
    if (seg?.kind === 'group' && Array.isArray(seg.items)) {
      for (const it of seg.items) items.push(it);
    }
  }
  return items;
}

function dedupeWithHistory(items, historyIndex) {
  if (!historyIndex || !items.length) return items;
  const fps = historyIndex.fps instanceof Set ? historyIndex.fps : null;
  const toolIds = historyIndex.toolIds instanceof Set ? historyIndex.toolIds : null;
  if (!fps && !toolIds) return items;
  const out = [];
  for (const b of items) {
    if (!b) continue;
    if (b.type === 'thinking') {
      const k = tailBlockFp('thinking', b.content);
      if (k && fps?.has(k)) continue;
      out.push(b);
      continue;
    }
    if (b.type === 'tool_use' && b.toolCall) {
      const tid = b.toolCall.id != null && b.toolCall.id !== '' ? String(b.toolCall.id) : '';
      if (tid && toolIds?.has(tid)) continue;
      out.push(b);
      continue;
    }
    out.push(b);
  }
  return out;
}

/**
 * 判断上方实时气泡末段是否已渲染可点击展开的工作过程（WorkGroup 或无并入 legacy 思考/工具），
 * 为 true 时底部独立 StreamingStatusLine 不再展开第二份重复面板。
 */
export function hasRenderedLiveWorkGroup({
  liveSteerSegments = null,
  streamingBlocks = [],
  streamingThinking = '',
  streamingToolCalls = [],
  chatMode = false,
} = {}) {
  if (chatMode) return false;
  if (Array.isArray(liveSteerSegments) && liveSteerSegments.length > 0) {
    const lastBlocks = liveSteerSegments[liveSteerSegments.length - 1]?.blocks || [];
    return groupCoworkBlocks(lastBlocks).some((s) => s.kind === 'group');
  }
  if (Array.isArray(streamingBlocks) && streamingBlocks.length > 0) {
    return groupCoworkBlocks(streamingBlocks).some((s) => s.kind === 'group');
  }
  const hasLegacyThinking = typeof streamingThinking === 'string' && streamingThinking.trim().length > 0;
  const hasLegacyTools = Array.isArray(streamingToolCalls) && streamingToolCalls.some(Boolean);
  return hasLegacyThinking || hasLegacyTools;
}

/**
 * 收集底部 StreamingStatusLine 可展开展示的思考与工具调用条目：
 * - segBlocks !== null（存在并入切段）：仅从末段 segBlocks 提取，若为空则回退至严格非空的 legacySlice；
 * - segBlocks === null（无并入切段或重接兜底）：从 blocks 提取，若为空则回退至非空 legacy thinking/toolCalls；
 * - 传入 historyIndex 时按 thinking 指纹与当前活跃轮次 toolCall.id 双去重。
 */
export function collectInspectableLiveItems({
  blocks = [],
  thinking = '',
  toolCalls = [],
  segBlocks = null,
  legacySlice = null,
  historyIndex = null,
} = {}) {
  let items = [];
  if (segBlocks !== null) {
    items = extractGroupItems(segBlocks);
    if (items.length === 0 && legacySlice && typeof legacySlice === 'object') {
      if (typeof legacySlice.thinking === 'string' && legacySlice.thinking.trim()) {
        items.push({ type: 'thinking', content: legacySlice.thinking });
      }
      if (Array.isArray(legacySlice.toolCalls)) {
        for (const tc of legacySlice.toolCalls) {
          if (tc) items.push({ type: 'tool_use', toolCall: tc });
        }
      }
    }
  } else {
    items = extractGroupItems(blocks);
    if (items.length === 0) {
      if (typeof thinking === 'string' && thinking.trim()) {
        items.push({ type: 'thinking', content: thinking });
      }
      if (Array.isArray(toolCalls)) {
        for (const tc of toolCalls) {
          if (tc) items.push({ type: 'tool_use', toolCall: tc });
        }
      }
    }
  }
  return dedupeWithHistory(items, historyIndex);
}
