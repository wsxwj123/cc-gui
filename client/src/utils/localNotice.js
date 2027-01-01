// r178:「本地提示」与「只活在本地的条目」判定。
//
// 本地提示 = 页面自己画的回合类条目,命令行不把它写进会话文件(没有历史孪生):
//   'error'  流里报错的本地 ❌ 块、发送失败的 ❌ 块;
//   'empty'  provider 什么都没回时的 ⚠️ 提示;
//   'budget' 花费上限提示;
//   'stall'  r178c:静默超时结束了本回合时的提示(服务端事件带 ended:true;只提示、不结束
//            的那种不打标,回合结束即过期,照旧被清);
//   'done'   r178c:「会话已清空」完成提示(/compact 的完成提示已并入压缩分隔线 CompactDivider,不再进本地列表)。
// 打标字段 localNotice。这类条目不得带 srcUuids / roundStartTs(localTurnTakenOver 会据此把它
// 当成已被历史接管而藏掉)。
//
// 收尾 / 文件监听 / 兜底去重三处「整轮已存盘 → 整清本地副本」都按 isLocalOnlyEntry 保留,
// 留到同一会话发下一条消息(由发送入口撤掉)或切会话 / 刷新为止。

export const LOCAL_NOTICE_KINDS = ['error', 'empty', 'budget', 'stall', 'done'];

export function isLocalNotice(m) {
  return !!m && m.type === 'turn' && LOCAL_NOTICE_KINDS.includes(m.localNotice);
}

// 只活在本地、永远没有历史孪生的条目:旁问、自动拒绝提示、模式提示、自动续跑熔断提示、本地提示。
export function isLocalOnlyEntry(m) {
  if (!m) return false;
  return m.type === 'btw' || m.type === 'denial' || m.type === 'mode-mismatch' || m.type === 'denial-circuit-open' || isLocalNotice(m);
}

// r246:命令行在用户停止时写进会话记录的打断标记 —— 用户类型的记录,文字以 `[Request interrupted` 开头
// (`[Request interrupted by user]`;工具执行中被停是 `[Request interrupted by user for tool use]`;子代理会话的变体同前缀)。
// 它不是用户提问:对话区画成被停那一轮下方的一行灰色提示(INTERRUPT_NOTICE_TEXT),不挂回退 / 分叉;认最后一条提问、
// 认轮次时跳过它。只认文字【开头】:用户真打出这段字样(写在正文中间)的提问照常是提问。
export const INTERRUPT_NOTICE_TEXT = '已打断 · 请发送接下来要做的事';
const INTERRUPT_MARKER_RE = /^\s*\[Request interrupted/;
const entryText = (m) => (Array.isArray(m?.text) ? m.text.join('') : (typeof m?.text === 'string' ? m.text : ''));
export function isInterruptMarker(m) {
  return !!m && m.type === 'user' && INTERRUPT_MARKER_RE.test(entryText(m));
}

// 同一会话新起一轮时撤掉上一轮遗留的本地提示(只撤归属本会话的;其它会话的不动)。
// ownerKeys:一个键或键数组(本会话的队列键与真实 sessionId —— 本地提示的 ownerKey 取
// streamSid || 队列键,draft 升级前后两种形态都可能出现)。空键忽略;没有有效键时什么都不撤。
// 返回原数组表示没有可撤的。
export function dropLocalNoticesOf(list, ownerKeys) {
  const keys = (Array.isArray(ownerKeys) ? ownerKeys : [ownerKeys]).filter(Boolean);
  if (!Array.isArray(list) || !list.length || !keys.length) return list;
  const next = list.filter((m) => !(isLocalNotice(m) && keys.includes(m.ownerKey)));
  return next.length === list.length ? list : next;
}

// ── r246(A4):本地提示按会话暂存 ─────────────────────────────────────────────────────────────
// 切会话的 effect 为防串会话清掉本地条目,本地提示又没有历史孪生,切回后就看不出那一轮为什么失败。与 r118 用户气泡暂存
// (localUserStash.js)同构:模块级 Map(分屏两个窗格是 SessionDetail 的两个实例,组件 state 正是被清的那份),键严格等于
// queueKeyFor(session)。只在内存里,刷新页面后不保留。撤销点(调用方):同一会话新起一轮、/clear 归档旧会话、回退裁掉记录
// 时清除;草稿拿到真编号时改键。
const NOTICE_STASH_KEYS = 8;      // 只留最近 8 个会话键(Map 保插入序 = 天然 LRU)
const NOTICE_STASH_PER_KEY = 10;  // 每个会话键最多 10 条,超出丢最旧的
const noticeStash = new Map();

/** 存入:只收本地提示;按 uuid 合并(同一会话反复切走只留一份,同 uuid 以新到的为准)。 */
export function stashLocalNotices(key, entries) {
  const add = (Array.isArray(entries) ? entries : []).filter(isLocalNotice);
  if (!key || !add.length) return;
  const byUuid = new Map((noticeStash.get(key) || []).map((m) => [m.uuid, m]));
  for (const m of add) { byUuid.delete(m.uuid); byUuid.set(m.uuid, m); }
  noticeStash.delete(key);          // 重新插入,刷新它的 LRU 位置
  noticeStash.set(key, [...byUuid.values()].slice(-NOTICE_STASH_PER_KEY));
  while (noticeStash.size > NOTICE_STASH_KEYS) noticeStash.delete(noticeStash.keys().next().value);
}

/** 取出某会话的暂存。不清掉:分屏两个窗格看同一会话时各自都要拿得到;补回按 uuid 去重,反复调用结果不变。 */
export function stashedLocalNotices(key) {
  return (key && noticeStash.get(key)) || [];
}

/** 清除(一个键或键数组;空键忽略)。 */
export function dropStashedLocalNotices(keys) {
  for (const k of (Array.isArray(keys) ? keys : [keys])) if (k) noticeStash.delete(k);
}

/** 改键:草稿拿到真编号时,草稿键下的暂存并到真编号下(条目的 ownerKey 同步改挂)。 */
export function migrateLocalNoticeStash(fromKey, toKey) {
  if (!fromKey || !toKey || fromKey === toKey) return;
  const entries = noticeStash.get(fromKey);
  noticeStash.delete(fromKey);
  if (entries?.length) stashLocalNotices(toKey, entries.map((m) => (m.ownerKey === fromKey ? { ...m, ownerKey: toKey } : m)));
}

/**
 * 切回时该补回的暂存提示:当前列表里还没有同 uuid 的,且历史里没有晚于提示时刻的用户提问(打断标记不算提问)——
 * 历史里已有更晚的提问,说明之后已有新一轮,旧提示再补就画在新一轮之后了。提示时刻取不到的不补(判不准就不画)。
 * messages 必须是这个会话已经读到的历史:里面没有提问时一律放行(/clear 之后的空记录本来就没有提问),所以历史还没读到时
 * 调用方先不调,不能拿占位的空数组来判(App.jsx 的补回 effect 以窗格历史归属本会话 messagesOwned 为准)。
 */
export function restorableLocalNotices(stashed, messages, present = []) {
  const have = new Set((Array.isArray(present) ? present : []).map((m) => m?.uuid).filter(Boolean));
  let latestPromptTs = null;
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (m?.type !== 'user' || isInterruptMarker(m)) continue;
    const t = Date.parse(m.timestamp);
    if (Number.isFinite(t) && (latestPromptTs === null || t > latestPromptTs)) latestPromptTs = t;
  }
  return (Array.isArray(stashed) ? stashed : []).filter((m) => {
    if (!m?.uuid || have.has(m.uuid)) return false;
    const t = Date.parse(m.timestamp);
    return Number.isFinite(t) && (latestPromptTs === null || latestPromptTs <= t);
  });
}

// ── r395: 自动挡拒绝与连续拒绝熔断提示按所属历史回合锚定归位 ──────────────────────────────────
const denialIdentityKey = (entry) => entry?.uuid || entry?.id || '';

function normalizeOwnerKeys(ownerKeys) {
  if (!ownerKeys) return null;
  const arr = (Array.isArray(ownerKeys) ? ownerKeys : [ownerKeys]).filter(Boolean);
  return arr.length ? arr : null;
}

export function isTurnScopedDenialEntry(entry) {
  return !!entry && (entry.type === 'denial' || entry.type === 'denial-circuit-open');
}

export function anchorTurnDenials(chatList, persistedMessages, sinceMs = null, options = {}) {
  if (!Array.isArray(chatList) || !chatList.length) return chatList;
  const safeOpts = options && typeof options === 'object' ? options : {};
  const {
    fallbackToLatestTurn = false,
    dropOrphanIfNoTurn = false,
    ownerKeys = null,
  } = safeOpts;
  const hasOwnerFilter = safeOpts.ownerKeys !== undefined && safeOpts.ownerKeys !== null;
  const keys = hasOwnerFilter ? normalizeOwnerKeys(ownerKeys) : null;
  const history = Array.isArray(persistedMessages) ? persistedMessages : [];
  const sinceNum = sinceMs !== null && sinceMs !== undefined && Number.isFinite(Number(sinceMs))
    ? Number(sinceMs)
    : null;

  let latestTurnUuid = '';
  let latestSinceUuid = '';
  for (const h of history) {
    if (h?.type !== 'turn' || !h.uuid) continue;
    latestTurnUuid = h.uuid;
    if (sinceNum !== null) {
      const t = Date.parse(h.timestamp);
      if (Number.isFinite(t) && t >= sinceNum) {
        latestSinceUuid = h.uuid;
      }
    }
  }

  const findAnchorByToolUseId = (toolUseId) => {
    if (!toolUseId) return '';
    for (let i = 0; i < history.length; i += 1) {
      const h = history[i];
      if (h?.type !== 'turn' || !Array.isArray(h.toolCalls)) continue;
      const matched = h.toolCalls.some((tc) => tc?.id === toolUseId || tc?.toolUseId === toolUseId);
      if (!matched) continue;
      let lastUuid = h.uuid || '';
      for (let j = i + 1; j < history.length && history[j]?.type === 'turn'; j += 1) {
        if (history[j].uuid) lastUuid = history[j].uuid;
      }
      if (lastUuid) return lastUuid;
    }
    return '';
  };

  let changed = false;
  const next = [];
  for (const entry of chatList) {
    if (!isTurnScopedDenialEntry(entry) || (typeof entry.anchorUuid === 'string' && entry.anchorUuid.length > 0)) {
      next.push(entry);
      continue;
    }
    if (hasOwnerFilter && (!keys || typeof entry.ownerKey !== 'string' || !entry.ownerKey || !keys.includes(entry.ownerKey))) {
      next.push(entry);
      continue;
    }
    const rawKey = String(denialIdentityKey(entry));
    const toolUseId = (typeof entry.toolUseId === 'string' && entry.toolUseId)
      ? entry.toolUseId
      : (rawKey.startsWith('denied-') ? rawKey.slice('denied-'.length) : '');

    let anchor = findAnchorByToolUseId(toolUseId);
    if (!anchor && sinceNum !== null) {
      anchor = latestSinceUuid;
    }
    if (!anchor && fallbackToLatestTurn) {
      anchor = latestTurnUuid;
    }
    if (anchor) {
      changed = true;
      next.push({ ...entry, anchorUuid: anchor });
    } else if (fallbackToLatestTurn && dropOrphanIfNoTurn) {
      changed = true;
    } else {
      next.push(entry);
    }
  }
  return changed ? next : chatList;
}

export function placeAnchoredDenials(historyList, chatList, options = {}) {
  const placed = new Set();
  if (!Array.isArray(historyList) || !Array.isArray(chatList) || !chatList.length) {
    return { list: historyList, placed };
  }
  const safeOpts = options && typeof options === 'object' ? options : {};
  const hasOwnerFilter = safeOpts.ownerKeys !== undefined && safeOpts.ownerKeys !== null;
  const keys = hasOwnerFilter ? normalizeOwnerKeys(safeOpts.ownerKeys) : null;
  if (hasOwnerFilter && !keys) return { list: historyList, placed };

  const byAnchor = new Map();
  for (const entry of chatList) {
    if (!isTurnScopedDenialEntry(entry) || typeof entry.anchorUuid !== 'string' || !entry.anchorUuid) continue;
    if (hasOwnerFilter && (typeof entry.ownerKey !== 'string' || !entry.ownerKey || !keys.includes(entry.ownerKey))) {
      continue;
    }
    let bucket = byAnchor.get(entry.anchorUuid);
    if (!bucket) {
      bucket = [];
      byAnchor.set(entry.anchorUuid, bucket);
    }
    bucket.push(entry);
  }
  if (!byAnchor.size) return { list: historyList, placed };

  let inserted = false;
  const list = [];
  for (const h of historyList) {
    list.push(h);
    const bucket = h?.uuid ? byAnchor.get(h.uuid) : null;
    if (!bucket) continue;
    inserted = true;
    for (const d of bucket) {
      list.push(d);
      const key = denialIdentityKey(d);
      if (key) placed.add(key);
    }
  }
  return inserted ? { list, placed } : { list: historyList, placed };
}

export function shouldRenderTrailingLiveEntry(entry, { placedSet = null, mergedSet = null } = {}) {
  if (!entry) return false;
  if (entry.type === 'btw') return false;
  const key = denialIdentityKey(entry);
  if (key && placedSet && placedSet.has(key)) return false;
  if (key && mergedSet && mergedSet.has(key)) return false;
  if (isTurnScopedDenialEntry(entry) && typeof entry.anchorUuid === 'string' && entry.anchorUuid.length > 0) return false;
  return true;
}

export function pruneRewoundDenials(chatList, persistedMessages, { isPagingTruncated = false, ownerKeys = null } = {}) {
  if (!Array.isArray(chatList) || !chatList.length || isPagingTruncated === true) return chatList;
  const hasOwnerFilter = ownerKeys !== null && ownerKeys !== undefined;
  const keys = hasOwnerFilter ? normalizeOwnerKeys(ownerKeys) : null;
  const validUuids = new Set();
  for (const h of (Array.isArray(persistedMessages) ? persistedMessages : [])) {
    if (h?.uuid) validUuids.add(h.uuid);
  }
  let changed = false;
  const next = chatList.filter((entry) => {
    if (!isTurnScopedDenialEntry(entry) || typeof entry.anchorUuid !== 'string' || !entry.anchorUuid) return true;
    if (hasOwnerFilter && (!keys || typeof entry.ownerKey !== 'string' || !entry.ownerKey || !keys.includes(entry.ownerKey))) return true;
    if (validUuids.has(entry.anchorUuid)) return true;
    changed = true;
    return false;
  });
  return changed ? next : chatList;
}

