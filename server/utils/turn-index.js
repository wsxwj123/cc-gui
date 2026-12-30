// r364: 前后端共享纯逻辑（零 Node 依赖、零 Buffer 全局引用，原生兼容 Node / Vite / Tauri / ESLint）。
// 职责：
//   1. 单源用户提问回合判定 isRoundPrompt（行首锚定系统标签，不误杀正文中间提及标签的提问）；
//   2. 全会话轻量回合索引 buildTurnIndex（1000 轮 / 512 KiB 含 JSON 开销硬上限，先剥早轮 reply 不置截断，
//      仍超限再裁头留尾并置 turnIndexTruncated: true）；
//   3. 结构化单源内存体积估算 estimateValueBytes（按 UTF-16 str.length * 2 计堆占用，depth <= 16、
//      nodes <= 200_000、WeakSet 判环，超预算或触顶 Fail-Safe 返回 budgetBytes + 1）。

import { parseAttachmentPrompt, ATTACHMENT_DEFAULT_TEXT } from './attachment-prompt-format.js';

export const TURN_INDEX_MAX_ITEMS = 1000;
export const TURN_INDEX_MAX_BYTES = 512 * 1024;
export const TURN_INDEX_TEXT_MAX_LEN = 120;
export const TURN_INDEX_REPLY_MAX_LEN = 160;

export const ESTIMATE_MAX_DEPTH = 16;
export const ESTIMATE_MAX_NODES = 200_000;

const INTERRUPT_MARKER_RE = /^\s*\[Request interrupted/;
const SYSTEM_TAG_HEAD_RE = /^\s*<(?:local-command-(?:caveat|stdout|stderr)|command-(?:name|message|args)|task-notification|agent-message|cgui-tool-retry)\b/;
const NON_WHITESPACE_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const CTX_ENVELOPE_START = '<<<CGUI_CTX_V1>>>';
const CTX_ENVELOPE_END = '<<<END_CGUI_CTX_V1>>>';

/** 剔除非空白 ASCII 控制字符（0x00–0x08、0x0B–0x0C、0x0E–0x1F、0x7F），保留常规空白（\t/\n/\r/空格）。 */
export function stripNonWhitespaceControlChars(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw.replace(NON_WHITESPACE_CTRL_RE, '');
}

/** 剥离用户消息中的 CGUI_CTX_V1 结构化上下文信封，避免绝对路径或内部元数据泄漏至 turnIndex / 搜索摘要。 */
export function stripContextEnvelope(raw) {
  if (typeof raw !== 'string' || !raw || !raw.includes(CTX_ENVELOPE_START)) return raw || '';
  let out = raw;
  let guard = 0;
  while (guard < 8) {
    guard += 1;
    const startIdx = out.indexOf(CTX_ENVELOPE_START);
    if (startIdx === -1) break;
    const endIdx = out.indexOf(CTX_ENVELOPE_END, startIdx + CTX_ENVELOPE_START.length);
    if (endIdx === -1) {
      out = out.slice(0, startIdx);
      break;
    }
    const afterEnd = endIdx + CTX_ENVELOPE_END.length;
    out = `${out.slice(0, startIdx)}\n${out.slice(afterEnd)}`;
  }
  return out;
}

const ATTACHMENT_TRUNCATED_HEAD = '\n\n附件:\n@';

/** 剥离用户消息中的上下文信封与 parseAttachmentPrompt 附件路径段（兼容被截断的前 200 字符画像串）。 */
export function stripLegacyPromptArtifacts(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  let cleaned = stripContextEnvelope(raw);
  const parsed = parseAttachmentPrompt(cleaned);
  if (parsed) {
    const body = String(parsed.text || '').trim();
    cleaned = body === ATTACHMENT_DEFAULT_TEXT ? '' : body;
  } else {
    const truncAt = cleaned.indexOf(ATTACHMENT_TRUNCATED_HEAD);
    if (truncAt >= 0) {
      const body = cleaned.slice(0, truncAt).trim();
      cleaned = body === ATTACHMENT_DEFAULT_TEXT ? '' : body;
    }
  }
  return cleaned;
}

/** 安全提取任意消息对象中的纯文本（兼容 string 与混合内容块数组）。 */
export function extractMessagePlainText(message) {
  if (!message || typeof message !== 'object') return '';
  const raw = message.text !== undefined ? message.text : message.content;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const parts = [];
    for (let i = 0; i < raw.length; i += 1) {
      const item = raw[i];
      if (typeof item === 'string') {
        if (item) parts.push(item);
      } else if (item && typeof item === 'object') {
        if (item.type === 'text' || item.type === undefined) {
          const t = typeof item.text === 'string'
            ? item.text
            : (typeof item.content === 'string' ? item.content : '');
          if (t) parts.push(t);
        }
      }
    }
    return parts.join('\n');
  }
  return '';
}

/**
 * 单源真实用户提问回合判定（服务端分页、服务端 turnIndex、前端刻度条与留存副本共用）。
 * 排除：非 user、并入消息(steered)、协同转述(fromCoordinator)、元消息(isMeta)、
 * 压缩摘要(isCompactSummary)、行首打断标记([Request interrupted…])、
 * 行首锚定协议系统标签(<local-command-*> / <command-*> / <task-notification> / <agent-message> / <cgui-tool-retry>)。
 * 正文中间提及上述标签的人工提问不被误杀；纯图/附件提问合法放行。
 */
export function isRoundPrompt(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.type !== 'user') return false;
  if (
    message.steered === true
    || message.fromCoordinator === true
    || message.isMeta === true
    || message.isCompactSummary === true
  ) {
    return false;
  }
  const text = extractMessagePlainText(message);
  if (INTERRUPT_MARKER_RE.test(text)) return false;
  if (SYSTEM_TAG_HEAD_RE.test(text)) return false;
  return true;
}

/** 纯 JS 精确计算字符串 UTF-8 编码字节数（零 Buffer / TextEncoder 依赖）。 */
export function utf8ByteLength(str) {
  if (typeof str !== 'string' || str.length === 0) return 0;
  let bytes = 0;
  const len = str.length;
  for (let i = 0; i < len; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** 将多行/多空白文本归一化为单行、剔除非空白 ASCII 控制符并截断至 maxLen 字符（不劈断 UTF-16 代理对）。 */
export function normalizeSingleLine(raw, maxLen) {
  if (typeof raw !== 'string' || !raw) return '';
  const sanitized = stripNonWhitespaceControlChars(raw);
  const collapsed = sanitized.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const cap = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 120;
  if (collapsed.length <= cap) return collapsed;
  let end = cap;
  if (end > 0) {
    const lastCode = collapsed.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return collapsed.slice(0, Math.max(0, end));
}

function normalizeTimestamp(ts) {
  if (typeof ts === 'string' && ts.trim()) return ts.trim();
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    try { return new Date(ts).toISOString(); } catch { return null; }
  }
  return null;
}

/** 提取某用户提问后首段非空助手正文摘要（不泄 thinking，最多 maxLen 字符，无回复返回 ''）。 */
function extractFirstAssistantReply(messages, userMsgIndex, maxLen = TURN_INDEX_REPLY_MAX_LEN) {
  for (let i = userMsgIndex + 1; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    if (isRoundPrompt(m)) break;
    if (m.type !== 'turn') continue;

    // 优先从 blocks 按序取文本块（严禁取 thinking 块）
    if (Array.isArray(m.blocks) && m.blocks.length > 0) {
      const parts = [];
      for (let j = 0; j < m.blocks.length; j += 1) {
        const b = m.blocks[j];
        if (!b || b.type !== 'text') continue;
        const s = typeof b.content === 'string'
          ? b.content
          : (typeof b.text === 'string' ? b.text : '');
        if (s && s.trim()) parts.push(s);
      }
      if (parts.length > 0) {
        const summary = normalizeSingleLine(parts.join(' '), maxLen);
        if (summary) return summary;
      }
    }

    // 回退至平铺 text（string 或 string 数组）
    if (typeof m.text === 'string' && m.text.trim()) {
      const summary = normalizeSingleLine(m.text, maxLen);
      if (summary) return summary;
    } else if (Array.isArray(m.text) && m.text.length > 0) {
      const parts = [];
      for (let j = 0; j < m.text.length; j += 1) {
        const s = m.text[j];
        if (typeof s === 'string' && s.trim()) parts.push(s);
      }
      if (parts.length > 0) {
        const summary = normalizeSingleLine(parts.join(' '), maxLen);
        if (summary) return summary;
      }
    }
  }
  return '';
}

/**
 * 构建全会话轻量回合索引：
 *   返回 { turnIndex, turnIndexTotal, turnIndexTruncated }
 *   每项结构：{ turnIndex, msgIndex, uuid, ts, text, reply }
 * 约束：
 *   1. 超过 maxItems（默认 1000）先裁头留尾并置 turnIndexTruncated = true；
 *   2. JSON.stringify(turnIndex) 的 UTF-8 字节超过 maxBytes（默认 512 KiB）时：
 *      - 先从最早轮次向新方向逐批剥离 reply 为 ''（仅剥 reply 不置 turnIndexTruncated）；
 *      - 若全剥 reply 后仍超限，则从头部丢弃最早轮次、保留最新轮次直至 <= maxBytes，并置 turnIndexTruncated = true。
 */
export function buildTurnIndex(finalMessages, {
  maxItems = TURN_INDEX_MAX_ITEMS,
  maxBytes = TURN_INDEX_MAX_BYTES,
  textMaxLen = TURN_INDEX_TEXT_MAX_LEN,
  replyMaxLen = TURN_INDEX_REPLY_MAX_LEN,
} = {}) {
  const list = Array.isArray(finalMessages) ? finalMessages : [];
  const capItems = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : TURN_INDEX_MAX_ITEMS;
  const capBytes = Number.isFinite(maxBytes) && maxBytes >= 2 ? Math.floor(maxBytes) : TURN_INDEX_MAX_BYTES;

  const all = [];
  for (let msgIndex = 0; msgIndex < list.length; msgIndex += 1) {
    const m = list[msgIndex];
    if (!isRoundPrompt(m)) continue;
    const uuid = typeof m.uuid === 'string' && m.uuid ? m.uuid : '';
    if (!uuid) continue;

    let title = '';
    if (typeof m.displayText === 'string') {
      // r364: 存在 displayText 时严格优先采信；为空串（纯图片/附件消息）直接回落占位文案，绝不回退读含 @路径/信封的 m.text
      title = normalizeSingleLine(stripContextEnvelope(m.displayText), textMaxLen);
    } else {
      title = normalizeSingleLine(stripLegacyPromptArtifacts(extractMessagePlainText(m)), textMaxLen);
    }
    if (!title) {
      title = '[图片/附件]';
    }

    const reply = extractFirstAssistantReply(list, msgIndex, replyMaxLen);
    all.push({
      turnIndex: all.length,
      msgIndex,
      uuid,
      ts: normalizeTimestamp(m.timestamp),
      text: title,
      reply,
    });
  }

  const turnIndexTotal = all.length;
  let turnIndexTruncated = false;
  let items = all;

  if (items.length > capItems) {
    items = items.slice(items.length - capItems);
    turnIndexTruncated = true;
  }

  if (items.length === 0) {
    return { turnIndex: items, turnIndexTotal, turnIndexTruncated };
  }

  // 精确逐项统计 JSON UTF-8 序列化字节（含 [ ] 与逗号）
  const itemBytes = new Array(items.length);
  let totalBytes = 2 + Math.max(0, items.length - 1);
  for (let i = 0; i < items.length; i += 1) {
    const b = utf8ByteLength(JSON.stringify(items[i]));
    itemBytes[i] = b;
    totalBytes += b;
  }

  // 阶段 1：优先从最早轮次向新方向剥离 reply 为 ''（不置 turnIndexTruncated）
  if (totalBytes > capBytes) {
    for (let i = 0; i < items.length && totalBytes > capBytes; i += 1) {
      if (!items[i].reply) continue;
      const oldBytes = itemBytes[i];
      items[i] = { ...items[i], reply: '' };
      const newBytes = utf8ByteLength(JSON.stringify(items[i]));
      itemBytes[i] = newBytes;
      totalBytes -= (oldBytes - newBytes);
    }
  }

  // 阶段 2：全剥 reply 仍超限 → 从头部丢弃最早轮次，保留最新轮次，置 turnIndexTruncated = true
  if (totalBytes > capBytes) {
    let head = 0;
    while (head < items.length && totalBytes > capBytes) {
      totalBytes -= itemBytes[head];
      head += 1;
      if (head < items.length) {
        totalBytes -= 1; // 少一个逗号
      }
    }
    if (head > 0) {
      items = items.slice(head);
      turnIndexTruncated = true;
    }
  }

  return {
    turnIndex: items,
    turnIndexTotal,
    turnIndexTruncated,
  };
}

/**
 * 结构化单源内存体积估算（按 UTF-16 str.length * 2 计堆占用，零 TextEncoder 拷贝）：
 * - 对含 blocks 的 turn 消息跳过平铺冗余的 text/thinking/toolCalls，避免双算共享底层引用；
 * - 递归深度上限 ESTIMATE_MAX_DEPTH (16)、总节点上限 ESTIMATE_MAX_NODES (200_000)、WeakSet 判环；
 * - 超出 budgetBytes 或触达深度/节点封顶一律 Fail-Safe 返回 budgetBytes + 1（有限预算时）。
 */
export function estimateValueBytes(val, budgetBytes = Infinity, {
  maxDepth = ESTIMATE_MAX_DEPTH,
  maxNodes = ESTIMATE_MAX_NODES,
} = {}) {
  const hasBudget = Number.isFinite(budgetBytes) && budgetBytes >= 0;
  const failSafe = () => (hasBudget ? budgetBytes + 1 : Number.MAX_SAFE_INTEGER);
  const seen = new WeakSet();
  let total = 0;
  let nodes = 0;
  let tripped = false;

  const add = (n) => {
    total += n;
    if (hasBudget && total > budgetBytes) {
      tripped = true;
    }
  };

  const walk = (v, depth) => {
    if (tripped) return;
    nodes += 1;
    if (nodes > maxNodes || depth > maxDepth) {
      tripped = true;
      return;
    }
    if (v === null || v === undefined) {
      add(8);
      return;
    }
    const t = typeof v;
    if (t === 'string') {
      add(v.length * 2);
      return;
    }
    if (t === 'number' || t === 'boolean') {
      add(8);
      return;
    }
    if (t === 'bigint') {
      add(16);
      return;
    }
    if (t !== 'object') {
      add(8);
      return;
    }
    if (seen.has(v)) return;
    seen.add(v);

    if (Array.isArray(v)) {
      add(32);
      for (let i = 0; i < v.length; i += 1) {
        walk(v[i], depth + 1);
        if (tripped) return;
      }
      return;
    }

    if (ArrayBuffer.isView(v)) {
      add(v.byteLength || 0);
      return;
    }
    if (v instanceof ArrayBuffer) {
      add(v.byteLength || 0);
      return;
    }

    add(48);
    // turn 消息带有 blocks 时，平铺的 text/thinking/toolCalls 与 blocks 共享底层字符串与对象引用，单源累加避免重复计费
    const skipFlatTurnDupes = v.type === 'turn' && Array.isArray(v.blocks) && v.blocks.length > 0;
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (skipFlatTurnDupes && (k === 'text' || k === 'thinking' || k === 'toolCalls')) {
        continue;
      }
      add(k.length * 2 + 16);
      if (tripped) return;
      walk(v[k], depth + 1);
      if (tripped) return;
    }
  };

  walk(val, 0);
  if (tripped) return failSafe();
  return total;
}
