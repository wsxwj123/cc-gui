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

/** 规范化并入消息编号（去首尾空白 + 小写）。 */
function normalizeSteerUuid(uuid) {
  return typeof uuid === 'string' ? uuid.trim().toLowerCase() : '';
}

/** 拍摄 legacy 非 partial 思考/工具游标快照（零延迟，用于并入切口过滤前段旧内容）。 */
export function snapshotLegacyOffset({ thinking = '', toolCalls = [] } = {}) {
  const thinkingSnapshot = typeof thinking === 'string' ? thinking : '';
  const list = Array.isArray(toolCalls) ? toolCalls : [];
  return {
    thinkingSnapshot,
    thinkingLen: thinkingSnapshot.length,
    toolIds: new Set(list.map((t) => t?.id).filter(Boolean).map(String)),
    toolCount: list.length,
  };
}

/**
 * 写入并入预锚点（发送 POST /api/chat/steer 或 promote 之前由 store 同步认领触发，或作为兜底）。
 * 绝不覆写已登记的预锚点或已被 SSE 吸收点冻结的锚点，防止晚到的 HTTP 200 把切口推到并入后新增块之后。
 * @returns {boolean} 是否实际写入
 */
export function recordProvisionalSteerAnchor(state, uuid, cursor) {
  const key = normalizeSteerUuid(uuid);
  if (!key || !state?.anchors || !state?.offsets) return false;
  if (state.frozen?.has(key) || Object.hasOwn(state.anchors, key)) return false;
  const blocksLen = Number.isInteger(cursor?.blocksLen) && cursor.blocksLen >= 0 ? cursor.blocksLen : 0;
  state.anchors[key] = blocksLen;
  state.offsets[key] = snapshotLegacyOffset(cursor);
  return true;
}

/**
 * 在 SSE 同一有序流内收到 system/status(user_message_uuids) 吸收信号时，按当前流闭包精确光标
 * 落定并冻结并入切口（严格早于并入后首个 message_start / assistant 事件）。
 * 仅对已知并入条目生效，绝不污染主回合提问 uuid；已冻结条目幂等不覆写。
 * @returns {boolean} 是否实际更新并冻结
 */
export function freezeSteerAnchorAtStreamPoint(state, uuid, cursor, { knownSteerIds = null } = {}) {
  const key = normalizeSteerUuid(uuid);
  if (!key || !state?.anchors || !state?.offsets || !state?.frozen) return false;
  if (state.frozen.has(key)) return false;
  const isKnown = Object.hasOwn(state.anchors, key) || Boolean(knownSteerIds && knownSteerIds.has(key));
  if (!isKnown) return false;
  const blocksLen = Number.isInteger(cursor?.blocksLen) && cursor.blocksLen >= 0 ? cursor.blocksLen : 0;
  state.anchors[key] = blocksLen;
  state.offsets[key] = snapshotLegacyOffset(cursor);
  state.frozen.add(key);
  return true;
}

/**
 * 深克隆 legacy 偏移映射（返回无原型对象并独立复制 toolIds Set），供直播快照存/取隔离使用。
 */
export function cloneSteerLegacyOffsets(src) {
  const out = Object.create(null);
  if (!src || typeof src !== 'object') return out;
  for (const k of Object.keys(src)) {
    const v = src[k];
    if (!v || typeof v !== 'object') continue;
    const snap = typeof v.thinkingSnapshot === 'string' ? v.thinkingSnapshot : '';
    out[k] = {
      thinkingSnapshot: snap,
      thinkingLen: Number.isInteger(v.thinkingLen) ? v.thinkingLen : snap.length,
      toolIds: new Set(v.toolIds instanceof Set ? v.toolIds : (Array.isArray(v.toolIds) ? v.toolIds : [])),
      toolCount: Number.isInteger(v.toolCount) ? v.toolCount : 0,
    };
  }
  return out;
}

/**
 * 并入请求明确未进入 steering 态时清理未冻结预锚点；已被吸收冻结的锚点保留不动。
 * @returns {boolean} 是否实际清理
 */
export function clearUnfrozenSteerAnchor(state, uuid) {
  const key = normalizeSteerUuid(uuid);
  if (!key || !state?.anchors || !state?.offsets) return false;
  if (state.frozen?.has(key)) return false;
  let removed = false;
  if (Object.hasOwn(state.anchors, key)) { delete state.anchors[key]; removed = true; }
  if (Object.hasOwn(state.offsets, key)) { delete state.offsets[key]; removed = true; }
  return removed;
}
