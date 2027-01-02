// r151l:历史消息分页的纯逻辑 —— query 校验 + 窗口切割。
// 契约:.devflow/r151l-history-pagination-接口.md §1。
// 路由只负责解析 HTTP、服务只负责构建全量 messages;窗口/游标语义集中在这里,单测直接 import。
// 兼容底线:不传 limit = 全量(逐字旧行为);不传 before = 右端 total。

import { isRoundPrompt } from './turn-index.js';

export { isRoundPrompt };

export const HISTORY_LIMIT_MAX = 2000;

// r168:带 limit 的单页序列化大小上限。截图 / 大工具输出多的会话,120 条就有上百 MB:
// 后端光序列化就停住整个进程,传输与前端解析渲染也按这个量算。窗口从最新往前取,
// 累计到下一条会超过它就停(至少给最新 1 条);按单条消息序列化后的 UTF-8 字节数算 ——
// 中文正文按字符数算会少算到三分之一。
export const HISTORY_PAGE_MAX_BYTES = 8 * 1024 * 1024;

// r364:untilUuid 单次连续扩展读取体积上限（16 MiB）与 anchorUuid 默认窗口条数（120）。
export const HISTORY_UNTIL_MAX_BYTES = 16 * 1024 * 1024;
export const HISTORY_ANCHOR_DEFAULT_LIMIT = 120;
export const HISTORY_TARGET_UUID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// r218:按 HISTORY_PAGE_MAX_BYTES 截断时截断处落在一轮中间,这一页往前补到这一轮的提问,为此可以超过 8MB,
// 但整页不超过这个大小(与 Claude 桌面版正在看的会话最多装 50MB 一致)。不补的后果:最新一轮回复超过 8MB 时
// 这一轮的提问落到页外,页面判「本地这条存盘了没有」只看已加载的这一页,把刚发的消息判成没存盘、画到回复下面。
export const HISTORY_PAGE_ROUND_MAX_BYTES = 50 * 1024 * 1024;

const serializedBytes = (message) => Buffer.byteLength(JSON.stringify(message) ?? '', 'utf8');

/** query 值 → 非负整数;小数/负数/科学计数法/空串/数组一律 null。 */
function toInteger(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * 解析并校验 `limit` / `before` / `untilUuid` / `anchorUuid` / `includeTurnIndex` query。
 * 返回 { ok:true, limit?, before?, untilUuid?, anchorUuid?, includeTurnIndex? } 或 { ok:false, error }。
 * 超界 before(> total)在 sliceMessagesForPage 里按 total 处理,这里只校验形态、范围与互斥规则。
 */
export function parseHistoryPaging(query = {}) {
  const q = query && typeof query === 'object' ? query : {};
  const result = { ok: true, limit: undefined, before: undefined };

  // 拒绝重复同名数组参数
  for (const key of ['limit', 'before', 'untilUuid', 'anchorUuid', 'includeTurnIndex', 'compact']) {
    if (Array.isArray(q[key])) {
      return { ok: false, error: `${key} 不允许重复传参` };
    }
  }

  // Express 的 req.query 里"没传"是 undefined;`?limit`(空值)是 '',按非法处理。
  if (q.limit !== undefined) {
    const n = toInteger(q.limit);
    if (n === null || n < 1 || n > HISTORY_LIMIT_MAX) {
      return { ok: false, error: `limit 必须是 1..${HISTORY_LIMIT_MAX} 的整数` };
    }
    result.limit = n;
  }
  if (q.before !== undefined) {
    const n = toInteger(q.before);
    if (n === null) return { ok: false, error: 'before 必须是非负整数' };
    result.before = n;
  }
  if (q.untilUuid !== undefined) {
    if (typeof q.untilUuid !== 'string' || !HISTORY_TARGET_UUID_RE.test(q.untilUuid)) {
      return { ok: false, error: 'untilUuid 必须是 1..128 位字母/数字/_/- 字符串' };
    }
    result.untilUuid = q.untilUuid;
  }
  if (q.anchorUuid !== undefined) {
    if (typeof q.anchorUuid !== 'string' || !HISTORY_TARGET_UUID_RE.test(q.anchorUuid)) {
      return { ok: false, error: 'anchorUuid 必须是 1..128 位字母/数字/_/- 字符串' };
    }
    result.anchorUuid = q.anchorUuid;
  }
  if (q.includeTurnIndex !== undefined) {
    if (q.includeTurnIndex !== '0' && q.includeTurnIndex !== '1') {
      return { ok: false, error: 'includeTurnIndex 仅接受 "0" 或 "1"' };
    }
    result.includeTurnIndex = q.includeTurnIndex === '1';
  }
  if (q.compact !== undefined) {
    if (q.compact !== '0' && q.compact !== '1') {
      return { ok: false, error: 'compact 仅接受 "0" 或 "1"' };
    }
    result.compact = q.compact === '1';
  }

  // 互斥与组合约束
  if (result.anchorUuid !== undefined && result.before !== undefined) {
    return { ok: false, error: 'anchorUuid 不可与 before 同时传入' };
  }
  if (result.anchorUuid !== undefined && result.untilUuid !== undefined) {
    return { ok: false, error: 'anchorUuid 不可与 untilUuid 同时传入' };
  }
  if (result.untilUuid !== undefined && result.limit === undefined) {
    return { ok: false, error: '传入 untilUuid 时必须同时传入 limit' };
  }
  if (result.anchorUuid !== undefined && result.limit === undefined) {
    result.limit = HISTORY_ANCHOR_DEFAULT_LIMIT;
  }
  return result;
}

function sliceRegularWindow(list, size, end) {
  const total = list.length;
  const countStart = Math.max(0, end - size);
  let start = end;
  let pageBytes = 0;
  let cutItemBytes = 0;
  while (start > countStart) {
    const itemBytes = serializedBytes(list[start - 1]);
    if (start < end && pageBytes + itemBytes > HISTORY_PAGE_MAX_BYTES) {
      cutItemBytes = itemBytes;
      break;
    }
    pageBytes += itemBytes;
    start -= 1;
  }
  if (start > countStart && !isRoundPrompt(list[start])) {
    let probe = start - 1;
    let extendedBytes = pageBytes + cutItemBytes;
    while (extendedBytes <= HISTORY_PAGE_ROUND_MAX_BYTES) {
      if (isRoundPrompt(list[probe])) {
        start = probe;
        pageBytes = extendedBytes;
        break;
      }
      if (probe === countStart) break;
      probe -= 1;
      extendedBytes += serializedBytes(list[probe]);
    }
  }
  return { start, end, total, pageBytes };
}

function findMessageIndexByUuid(list, targetUuid) {
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]?.uuid === targetUuid) return i;
  }
  return -1;
}

function sliceForAnchorUuid(list, anchorUuid, limit) {
  const total = list.length;
  const parsedLimit = toInteger(limit);
  const size = Math.max(1, Math.min(HISTORY_LIMIT_MAX, parsedLimit || HISTORY_ANCHOR_DEFAULT_LIMIT));
  const targetIdx = findMessageIndexByUuid(list, anchorUuid);
  if (targetIdx === -1) {
    const base = sliceRegularWindow(list, size, total);
    const window = base.start === 0 && base.end === total ? list : list.slice(base.start, base.end);
    return {
      messages: window,
      hasMore: base.start > 0,
      beforeCursor: window.length ? base.start : null,
      total,
      anchorFound: false,
      anchorMode: false,
      hasNewer: false,
    };
  }

  // 定位目标所属完整回合 [roundStart, roundEnd)
  let roundStart = targetIdx;
  if (!isRoundPrompt(list[targetIdx])) {
    let probe = targetIdx - 1;
    while (probe >= 0) {
      if (isRoundPrompt(list[probe])) {
        roundStart = probe;
        break;
      }
      probe -= 1;
    }
  }
  let roundEnd = targetIdx + 1;
  while (roundEnd < total && !isRoundPrompt(list[roundEnd])) {
    roundEnd += 1;
  }

  // 优先纳入完整目标回合（单轮放宽至 50 MiB 保完整，绝不产出空窗）
  let start = targetIdx;
  let end = targetIdx + 1;
  let curBytes = serializedBytes(list[targetIdx]);

  // 先尽量把目标回合内 targetIdx 之前的条目（含提问）纳入（上限 50 MiB）
  while (start > roundStart && (end - start) < HISTORY_LIMIT_MAX) {
    const b = serializedBytes(list[start - 1]);
    if (curBytes + b > HISTORY_PAGE_ROUND_MAX_BYTES) break;
    start -= 1;
    curBytes += b;
  }
  // 再尽量把目标回合内 targetIdx 之后的助手回复纳入（上限 50 MiB）
  while (end < roundEnd && (end - start) < HISTORY_LIMIT_MAX) {
    const b = serializedBytes(list[end]);
    if (curBytes + b > HISTORY_PAGE_ROUND_MAX_BYTES) break;
    curBytes += b;
    end += 1;
  }

  // 若目标回合尚在常规 8 MiB 与 limit 预算之内，双向扩展上下文（偏向后侧约 2/3、前侧约 1/3）
  const remainingSlots = Math.max(0, size - (end - start));
  if (remainingSlots > 0 && curBytes < HISTORY_PAGE_MAX_BYTES) {
    const targetAfter = Math.ceil(remainingSlots * (2 / 3));
    const targetBefore = remainingSlots - targetAfter;

    let addedAfter = 0;
    while (end < total && addedAfter < targetAfter && (end - start) < size) {
      const b = serializedBytes(list[end]);
      if (curBytes + b > HISTORY_PAGE_MAX_BYTES) break;
      curBytes += b;
      end += 1;
      addedAfter += 1;
    }
    let addedBefore = 0;
    while (start > 0 && addedBefore < targetBefore && (end - start) < size) {
      const b = serializedBytes(list[start - 1]);
      if (curBytes + b > HISTORY_PAGE_MAX_BYTES) break;
      start -= 1;
      curBytes += b;
      addedBefore += 1;
    }
    // 任一侧碰边界后把未用完配额补给另一侧
    while (end < total && (end - start) < size) {
      const b = serializedBytes(list[end]);
      if (curBytes + b > HISTORY_PAGE_MAX_BYTES) break;
      curBytes += b;
      end += 1;
    }
    while (start > 0 && (end - start) < size) {
      const b = serializedBytes(list[start - 1]);
      if (curBytes + b > HISTORY_PAGE_MAX_BYTES) break;
      start -= 1;
      curBytes += b;
    }
  }

  const window = start === 0 && end === total ? list : list.slice(start, end);
  const reachedTail = end >= total;
  return {
    messages: window,
    hasMore: start > 0,
    beforeCursor: window.length ? start : null,
    total,
    anchorFound: true,
    anchorMode: !reachedTail,
    hasNewer: !reachedTail,
  };
}

function sliceForUntilUuid(list, untilUuid, size, end) {
  const total = list.length;
  const targetIdx = findMessageIndexByUuid(list, untilUuid);
  const base = sliceRegularWindow(list, size, end);

  if (targetIdx === -1) {
    const window = base.start === 0 && base.end === total ? list : list.slice(base.start, base.end);
    return {
      messages: window,
      hasMore: base.start > 0,
      beforeCursor: window.length ? base.start : null,
      total,
      anchorFound: false,
      untilReached: false,
    };
  }
  if (targetIdx >= end || base.start <= targetIdx) {
    const window = base.start === 0 && base.end === total ? list : list.slice(base.start, base.end);
    return {
      messages: window,
      hasMore: base.start > 0,
      beforeCursor: window.length ? base.start : null,
      total,
      anchorFound: true,
      untilReached: true,
    };
  }

  // 目标在 base.start 之前：在 16 MiB 与 2000 条双重上限内往前连续扩展至 targetIdx
  const minStart = Math.max(targetIdx, Math.max(0, end - HISTORY_LIMIT_MAX));
  let start = base.start;
  let curBytes = base.pageBytes;
  while (start > minStart) {
    const itemBytes = serializedBytes(list[start - 1]);
    if (curBytes + itemBytes > HISTORY_UNTIL_MAX_BYTES) break;
    curBytes += itemBytes;
    start -= 1;
  }

  const window = start === 0 && end === total ? list : list.slice(start, end);
  return {
    messages: window,
    hasMore: start > 0,
    beforeCursor: window.length ? start : null,
    total,
    anchorFound: true,
    untilReached: start <= targetIdx,
  };
}

/**
 * 从全量 messages 里切出一页。
 * - 支持常规分页（limit / before）、连续补齐（untilUuid）与历史片段锚点窗（anchorUuid）。
 * - 未传 untilUuid 且未传 anchorUuid 时返回 { messages, hasMore, beforeCursor, total }（逐字兼容既有契约）。
 * 纯函数:不修改入参。
 */
export function sliceMessagesForPage(messages, { limit, before, untilUuid, anchorUuid } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const total = list.length;

  if (typeof anchorUuid === 'string' && anchorUuid) {
    return sliceForAnchorUuid(list, anchorUuid, limit);
  }

  if (limit === undefined || limit === null) {
    return { messages: list, hasMore: false, beforeCursor: 0, total };
  }
  const size = toInteger(limit);
  // 非法 limit 由路由拒绝;这里按全量兜底,保证直接调用纯函数也不会切出畸形窗口。
  if (size === null || size < 1) {
    return { messages: list, hasMore: false, beforeCursor: 0, total };
  }
  const rawEnd = before === undefined || before === null ? total : toInteger(before);
  const end = Math.max(0, Math.min(rawEnd === null ? total : rawEnd, total));

  if (typeof untilUuid === 'string' && untilUuid) {
    return sliceForUntilUuid(list, untilUuid, size, end);
  }

  const base = sliceRegularWindow(list, size, end);
  const window = base.start === 0 && base.end === total ? list : list.slice(base.start, base.end);
  return {
    messages: window,
    hasMore: base.start > 0,
    beforeCursor: window.length ? base.start : null,
    total,
  };
}
