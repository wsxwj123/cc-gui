// r151l:历史分页的前端纯逻辑 —— 请求窗口大小、静默刷新合并、前插去重、2000 条上限。
// 窗口/游标语义在服务端(server/utils/history-pagination.js);这里只做客户端侧的账。
// 单测:tests/unit/check-r151l-history-page.mjs。
import { isRoundPrompt } from '../../../server/utils/turn-index.js';

/** 首屏与每次「加载更早」取多少条(接口文件 §2)。 */
export const HISTORY_PAGE_SIZE = 120;
/** 移动/远程首屏快速消息窗口大小。 */
export const MOBILE_INITIAL_HISTORY_PAGE_SIZE = 40;
/** 客户端最多保留多少条已加载历史;超过只留最近 N 条并提示。 */
export const HISTORY_LOADED_MAX = 2000;

/**
 * 本次 /messages 请求的 limit:
 * - 首屏/短会话 → 120（compactInitial 为 true 时为 40）;
 * - 静默刷新不得把已加载旧消息刷掉 → 至少等于当前已加载条数;
 * - 上限 2000(再大只会把响应体重新拉回去)。
 */
export function resolveSessionFetchLimit(loaded, { compactInitial = false } = {}) {
  const n = Number.isFinite(loaded) ? Math.floor(loaded) : 0;
  const base = compactInitial ? MOBILE_INITIAL_HISTORY_PAGE_SIZE : HISTORY_PAGE_SIZE;
  return Math.min(HISTORY_LOADED_MAX, Math.max(base, n));
}

export function historyFetchLimit(loaded) {
  return resolveSessionFetchLimit(loaded, { compactInitial: false });
}

/** 消息身份键:uuid 优先;没有 uuid 的合成条目(旧形态)退回 type+时间戳+正文。 */
export function historyMessageKey(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.uuid === 'string' && message.uuid) return `u:${message.uuid}`;
  const ts = typeof message.timestamp === 'string' ? message.timestamp : '';
  const text = typeof message.text === 'string'
    ? message.text
    : (Array.isArray(message.text) ? message.text.join('\n') : '');
  return `${message.type || '?'}|${ts}|${text}`;
}

/**
 * 静默刷新落地:服务端返回的是"最近 N 条"的后缀窗口,文件追加会让窗口右移、
 * 把已加载的最旧几条挤出去。先找 incoming[0] 在当前列表里的位置,把更早的前缀原样保留。
 * 返回 { messages, preservedPrefix }:preservedPrefix = 保留了几条旧前缀(0 = 以服务端为准)。
 * 找不到交集(会话/文件被重写)→ 整份以服务端为准,不复活旧内容。
 */
export function mergeRefreshedMessages(existing, incoming) {
  const base = Array.isArray(existing) ? existing : [];
  const next = Array.isArray(incoming) ? incoming : [];
  if (!next.length) return { messages: [], preservedPrefix: 0 };
  if (!base.length) return { messages: next, preservedPrefix: 0 };
  const firstKey = historyMessageKey(next[0]);
  const idx = firstKey ? base.findIndex((m) => historyMessageKey(m) === firstKey) : -1;
  if (idx > 0) return { messages: [...base.slice(0, idx), ...next], preservedPrefix: idx };
  return { messages: next, preservedPrefix: 0 };
}

/**
 * r364: 白名单式静默对账合并（严格区分增量更新 vs 整份替换，避免重叠无交集双时间线）：
 * - 记录缩短（incomingTotal < existingTotal）→ replace；
 * - 白名单 A（重叠交点，放宽至 idx >= 0）：incoming[0] 稳定键命中 owned[idx]，且坐标完整时
 *   满足 incomingBeforeCursor === existingBeforeCursor + idx → incremental（idx === 0 也归增量不中止 older）；
 * - 白名单 B（末轮接缝同分支精确尾接）：无交集但 existingBeforeCursor + owned.length === respStart、
 *   尾首键不同、且 owned 中最后一个带 uuid 的真实用户提问存在于 incomingTurnIndex 且其 msgIndex < respStart → incremental；
 * - 其余一切情况（断档空洞、重叠区零交集整窗重写、白名单 B 无法验证）→ replace（调用方须同步中止同窗格 older）。
 */
export function reconcileRefreshedMessages(existing, incoming, {
  existingBeforeCursor = null,
  incomingBeforeCursor = null,
  existingTotal = null,
  incomingTotal = null,
  incomingTurnIndex = null,
} = {}) {
  const base = Array.isArray(existing) ? existing : [];
  const next = Array.isArray(incoming) ? incoming : [];
  const respStart = Number.isInteger(incomingBeforeCursor)
    ? incomingBeforeCursor
    : (Number.isInteger(incomingTotal) ? Math.max(0, incomingTotal - next.length) : 0);

  if (!next.length) {
    return { mode: 'replace', messages: [], preservedPrefix: 0, beforeCursor: 0 };
  }
  if (!base.length) {
    return { mode: 'replace', messages: next, preservedPrefix: 0, beforeCursor: respStart };
  }
  if (Number.isInteger(incomingTotal) && Number.isInteger(existingTotal) && incomingTotal < existingTotal) {
    return { mode: 'replace', messages: next, preservedPrefix: 0, beforeCursor: respStart };
  }

  // 白名单 A：重叠交点（放宽至 idx >= 0）
  const firstKey = historyMessageKey(next[0]);
  const idx = firstKey ? base.findIndex((m) => historyMessageKey(m) === firstKey) : -1;
  if (idx >= 0) {
    const coordsComplete = Number.isInteger(existingBeforeCursor) && Number.isInteger(incomingBeforeCursor);
    if (!coordsComplete || incomingBeforeCursor === existingBeforeCursor + idx) {
      if (idx > 0) {
        const beforeCursor = Number.isInteger(existingBeforeCursor)
          ? existingBeforeCursor
          : Math.max(0, respStart - idx);
        return {
          mode: 'incremental',
          messages: [...base.slice(0, idx), ...next],
          preservedPrefix: idx,
          beforeCursor,
        };
      }
      return {
        mode: 'incremental',
        messages: next,
        preservedPrefix: 0,
        beforeCursor: Number.isInteger(existingBeforeCursor) ? existingBeforeCursor : respStart,
      };
    }
  }

  // 白名单 B：末轮接缝同分支精确尾接
  if (
    Number.isInteger(existingBeforeCursor)
    && existingBeforeCursor + base.length === respStart
    && historyMessageKey(base[base.length - 1]) !== firstKey
    && Array.isArray(incomingTurnIndex)
    && incomingTurnIndex.length > 0
  ) {
    let lastPrompt = null;
    for (let i = base.length - 1; i >= 0; i -= 1) {
      const m = base[i];
      if (isRoundPrompt(m) && typeof m.uuid === 'string' && m.uuid) {
        lastPrompt = m;
        break;
      }
    }
    if (lastPrompt) {
      const hit = incomingTurnIndex.find((t) => t && t.uuid === lastPrompt.uuid);
      if (hit && Number.isInteger(hit.msgIndex) && hit.msgIndex < respStart) {
        return {
          mode: 'incremental',
          messages: [...base, ...next],
          preservedPrefix: base.length,
          beforeCursor: existingBeforeCursor,
        };
      }
    }
  }

  return { mode: 'replace', messages: next, preservedPrefix: 0, beforeCursor: respStart };
}

/**
 * 「加载更早」落地:把这一页前插到当前列表,按身份键去重(防与流式/静默刷新重复)。
 * 返回 { messages, addedCount }。
 */
export function prependOlderMessages(existing, older) {
  const base = Array.isArray(existing) ? existing : [];
  const page = Array.isArray(older) ? older : [];
  if (!page.length) return { messages: base, addedCount: 0 };
  const seen = new Set();
  for (const m of base) {
    const k = historyMessageKey(m);
    if (k) seen.add(k);
  }
  const fresh = [];
  for (const m of page) {
    const k = historyMessageKey(m);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    fresh.push(m);
  }
  if (!fresh.length) return { messages: base, addedCount: 0 };
  return { messages: [...fresh, ...base], addedCount: fresh.length };
}

/** 2000 条上限:超出只保留最近 max 条。返回 { messages, dropped }。 */
export function trimRecentMessages(messages, max = HISTORY_LOADED_MAX) {
  const list = Array.isArray(messages) ? messages : [];
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : HISTORY_LOADED_MAX;
  if (list.length <= cap) return { messages: list, dropped: 0 };
  return { messages: list.slice(list.length - cap), dropped: list.length - cap };
}

// 历史请求按窗格分账的格数(分屏最多 6 个窗格)与窗格下标的夹取规则:认不出的下标一律落到 0 号。
// 本文件的请求代号表与 sessionStore.js 的在飞请求表共用这一处 —— 以前各写一份,放宽窗格数时只改一处,
// 多出来的窗格会在另一张表里被并到 0 号。
export const HISTORY_PANE_SLOTS = 6;
export const historyTabIndex = (tab) => (Number.isInteger(tab) && tab >= 0 && tab < HISTORY_PANE_SLOTS ? tab : 0);

/**
 * r151l 判官修正(窄复审①):历史请求代号按 **(sessionId, tab, lane)** 分账。
 *   · lane='refresh'(fetchMessages)/ 'older'(loadOlderMessages)各一条独立递增线 ——
 *     静默刷新不再把在飞的「加载更早」判过期,反之亦然(原来共用一个号会互相作废);
 *   · 记录里带 sessionId:换会话后旧会话的号自然失效;
 *   · 计数器**只增不减**(reset 也 +1,不归零):切走再切回同一会话、关窗再开时,新号必然
 *     大于旧号 —— 若按键归零,切回后第一次请求会和当年在飞的旧号撞上。
 * 返回 { seqs, seq };seqs 是新数组(不原地改 state 里的旧数组)。
 */
export function nextHistoryRequestSeq(seqs, tab, sessionId, lane = 'refresh') {
  const idx = historyTabIndex(tab);
  const arr = Array.isArray(seqs) ? [...seqs] : [];
  const prev = arr[idx] && typeof arr[idx] === 'object' ? arr[idx] : null;
  const key = lane === 'older' ? 'older' : 'refresh';
  const seq = (Number.isFinite(prev?.[key]) ? prev[key] : 0) + 1;
  arr[idx] = {
    sessionId: sessionId || null,
    refresh: Number.isFinite(prev?.refresh) ? prev.refresh : 0,
    older: Number.isFinite(prev?.older) ? prev.older : 0,
    [key]: seq,
  };
  return { seqs: arr, seq };
}

/**
 * 切会话 / 换 pane 会话 / 清空窗格:作废该 tab 的**两条**代号线。
 * sessionId 置 null(在飞响应立即判过期),计数器**递增**而不是原样保留:
 *   · refresh 线:切回同一会话时 fetchMessages 才领新号,递增保证新号大于在飞的旧号;
 *   · older 线:切回时可能**没有新的**「加载更早」请求 —— 若旧号仍等于存储值,
 *     只清 sessionId 的 reset 会被切回后的 refresh 写回(重新写回旧 sessionId)而"复活",
 *     迟到的旧页被当成最新拼回列表(可能造成分页空洞)。递增后旧号必然对不上。
 * 见 tests/unit/check-r151l-history-page.mjs 的 t9。
 */
export function resetHistoryRequestSeq(seqs, tab) {
  const idx = historyTabIndex(tab);
  const arr = Array.isArray(seqs) ? [...seqs] : [];
  const prev = arr[idx] && typeof arr[idx] === 'object' ? arr[idx] : null;
  arr[idx] = {
    sessionId: null,
    refresh: (Number.isFinite(prev?.refresh) ? prev.refresh : 0) + 1,
    older: (Number.isFinite(prev?.older) ? prev.older : 0) + 1,
  };
  return arr;
}

/**
 * 分页账落盘时要继承的 loading / capped:
 * 只有账属于**本次响应的会话**才沿用旧账的在飞标记;账属于别的会话时一律用新值。
 * 侧栏切会话(setSelectedSession)不清理 historyPagingByTab,若不加会话限定,会把 A 的
 * loading:true 抄进 B 的新账,B 的「加载更早」就会永久禁用(loadOlderMessages 见
 * paging.loading 早退,后续刷新也只是把 loading 再抄一遍);capped 同理会把 A 的
 * 2000 条上限漏给 B。
 */
export function resolveHistoryPagingFlags(pagingNow, sessionId, opts = {}) {
  const sameSession = !!pagingNow && typeof pagingNow === 'object'
    && pagingNow.sessionId === sessionId;
  return {
    loading: !!(sameSession && pagingNow.loading),
    capped: !!opts.capped || !!(sameSession && pagingNow.capped),
  };
}

/** 这个响应对应的请求代号是否仍是该 (tab, session, lane) 最新一次(不是 → 丢弃)。 */
export function isHistoryRequestCurrent(seqs, tab, sessionId, lane, seq) {
  const idx = historyTabIndex(tab);
  const rec = Array.isArray(seqs) ? seqs[idx] : null;
  if (!rec || typeof rec !== 'object' || rec.sessionId !== (sessionId || null)) return false;
  const key = lane === 'older' ? 'older' : 'refresh';
  return rec[key] === seq;
}

/** r364: 独立 jump 线递增代号（与 refresh/older 严格三线分离，且保持既有 seqs 形状零破坏）。 */
export function nextHistoryJumpSeq(seqs, tab, sessionId) {
  const idx = historyTabIndex(tab);
  const arr = Array.isArray(seqs) ? [...seqs] : [];
  const prev = arr[idx] && typeof arr[idx] === 'object' ? arr[idx] : null;
  const seq = (Number.isFinite(prev?.seq) ? prev.seq : 0) + 1;
  arr[idx] = { sessionId: sessionId || null, seq };
  return { seqs: arr, seq };
}

export function resetHistoryJumpSeq(seqs, tab) {
  const idx = historyTabIndex(tab);
  const arr = Array.isArray(seqs) ? [...seqs] : [];
  const prev = arr[idx] && typeof arr[idx] === 'object' ? arr[idx] : null;
  arr[idx] = { sessionId: null, seq: (Number.isFinite(prev?.seq) ? prev.seq : 0) + 1 };
  return arr;
}

export function isHistoryJumpCurrent(seqs, tab, sessionId, seq) {
  const idx = historyTabIndex(tab);
  const rec = Array.isArray(seqs) ? seqs[idx] : null;
  return !!rec && rec.sessionId === (sessionId || null) && rec.seq === seq;
}

// r207:本窗格分页账说「左边还有更早的页」(账不属于这个会话时按没有算 —— 不知道窗口时照原来的判法)。
export function pagingHasOlder(paging, sessionId) {
  return !!(sessionId && paging && paging.sessionId === sessionId && paging.hasMore);
}

/**
 * r207:回合结束 peek 只取最后一页(带 limit)时,把页里的回合数换回「整份历史」的口径,与原来拉整份时同一判据
 * (原判据:整份回合数 > 发送开头那份消息里的回合数)。
 *   page / pageHasMore:这一页、它左边还有没有更早的;origin / originHasOlder:发送开头那份消息、它左边还有没有更早的页。
 *   - 页左边没有更早的 = 页就是整份:原样数。
 *   - 发送开头那份左边还有更早的页:整份里早于它的回合让原判据恒成立 → Infinity。
 *   - 发送开头那份就是整份:页的第一条在它里面 → 它前面那段 + 页(= 整份);不在(这一轮新增的超过一页)
 *     → 页里全是新内容,整份至少是「原有回合 + 页里的回合」。
 */
export function persistedTurnCount({ page, pageHasMore, origin, originHasOlder }) {
  const turns = (list) => list.filter((m) => m?.type === 'turn').length;
  const list = Array.isArray(page) ? page : [];
  if (!pageHasMore) return turns(list);
  if (originHasOlder) return Infinity;
  const base = Array.isArray(origin) ? origin : [];
  const firstKey = list.length ? historyMessageKey(list[0]) : null;
  const at = firstKey ? base.findIndex((m) => historyMessageKey(m) === firstKey) : -1;
  return (at >= 0 ? turns(base.slice(0, at)) : turns(base)) + turns(list);
}
