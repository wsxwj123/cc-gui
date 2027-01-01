// 用户消息「本地乐观气泡」与「历史回显」只画一份。
//
// 正常路径:流式期间 streamHistCutoff 把历史里那条藏起来;回合结束/落盘对账把本地气泡清掉。
// 但流式状态可能卡住(SSE 没收到 done、reattach/切窗格时序),对账 effect 因
// streamingRef.current 直接跳过 → 本地气泡一直留在列表末尾,而历史里其实早已落盘并继续
// 往后推进。表现:自己刚发的那句话反复出现在「最新消息」位置,切会话再回来就恢复。
//
// 这里给渲染层一道兜底:如果历史里能找到同一句话(文本归一化后相等),且那条历史之后
// 已经有其它内容(回合已推进),就把对应的本地副本隐藏 —— 历史那份仍在,不会少画。
// 只处理 user 类型;同一句话真的连发两次时,第二次的本地气泡时间戳晚于历史末条用户消息,
// 不会被误伤。
const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const squash = (text) => String(text || '').replace(/\s+/g, '');
const COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;
const CLEAR_CMD_RE = /^\/clear(?:\s|$)/i;

const parseTs = (m) => {
  const t = Date.parse(m?.timestamp);
  return Number.isFinite(t) ? t : null;
};

const defaultTextOf = (m) => (typeof m?.text === 'string' ? m.text : '');

const isControlCommandText = (text) => COMPACT_CMD_RE.test(text) || CLEAR_CMD_RE.test(text);

export function isControlUserBubbleSettled(entry, historyMessages, textOf) {
  if (entry?.type !== 'user') return false;
  const getText = typeof textOf === 'function' ? textOf : defaultTextOf;
  const text = normalize(getText(entry));
  const isCompact = COMPACT_CMD_RE.test(text);
  const isClear = CLEAR_CMD_RE.test(text);
  if (!isCompact && !isClear) return false;

  const entryTs = parseTs(entry);
  if (entryTs == null) return false;
  const history = Array.isArray(historyMessages) ? historyMessages : [];
  if (!history.length) return false;

  for (let i = 0; i < history.length; i += 1) {
    const m = history[i];
    if (!m) continue;
    const mTs = parseTs(m);
    if (mTs == null) continue;
    // /compact（含带参）在严格 >= entryTs 的非直播 compact 分隔线出现时结清（零提前容差）
    if (isCompact && m.type === 'compact' && !m._live && mTs >= entryTs) {
      return true;
    }
    // /compact 与 /clear 在出现时间严格晚于气泡的非并入普通用户消息时结清
    if (m.type === 'user' && !m.steered && mTs > entryTs) {
      return true;
    }
  }
  return false;
}

export function dropSettledControlUserBubbles(
  localEntries,
  historyMessages,
  { ownerKeys = undefined, textOf = null, settledByNewTurn = false } = {},
) {
  if (!Array.isArray(localEntries) || !localEntries.length) return localEntries;
  const getText = typeof textOf === 'function' ? textOf : defaultTextOf;
  const hasOwnerFilter = ownerKeys !== undefined && ownerKeys !== null;
  const ownerArr = hasOwnerFilter
    ? (Array.isArray(ownerKeys) ? ownerKeys : [ownerKeys]).filter((k) => typeof k === 'string' && k)
    : null;
  const ownerSet = ownerArr && ownerArr.length ? new Set(ownerArr) : null;

  let changed = false;
  const next = localEntries.filter((entry) => {
    if (entry?.type !== 'user') return true;
    const text = normalize(getText(entry));
    if (!isControlCommandText(text)) return true;
    if (hasOwnerFilter && (!ownerSet || typeof entry.ownerKey !== 'string' || !entry.ownerKey || !ownerSet.has(entry.ownerKey))) {
      return true;
    }
    const settled = settledByNewTurn === true
      || isControlUserBubbleSettled(entry, historyMessages, getText);
    if (settled) {
      changed = true;
      return false;
    }
    return true;
  });
  return changed ? next : localEntries;
}

export function hasSettledRoundCompact(historyMessages, sinceTs) {
  if (!Number.isFinite(sinceTs) || sinceTs <= 0) return false;
  const history = Array.isArray(historyMessages) ? historyMessages : [];
  for (let i = 0; i < history.length; i += 1) {
    const m = history[i];
    if (m?.type !== 'compact' || m._live) continue;
    const ts = parseTs(m);
    if (ts != null && ts >= sinceTs) return true;
  }
  return false;
}

export function dropStaleUserEchoes(localEntries, historyMessages, textOf) {
  const local = Array.isArray(localEntries) ? localEntries : [];
  const history = Array.isArray(historyMessages) ? historyMessages : [];
  if (!local.length || !history.length) return local;
  const getText = typeof textOf === 'function' ? textOf : defaultTextOf;
  const stale = new Set();
  for (const entry of local) {
    if (entry?.type !== 'user') continue;
    if (isControlUserBubbleSettled(entry, history, getText)) {
      stale.add(entry);
      continue;
    }
    const text = normalize(getText(entry));
    const textSquashed = squash(getText(entry));
    if (!text) continue;
    let hitAt = -1;
    let hitIdx = -1;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const m = history[i];
      if (m?.type !== 'user') continue;
      if (normalize(getText(m)) !== text && squash(getText(m)) !== textSquashed) continue;
      hitAt = parseTs(m);
      hitIdx = i;
      break;
    }
    if (hitIdx < 0) continue;
    // 历史里这句话之后已有内容(回复/下一条),说明本回合已推进:本地这份是残留。
    const advanced = hitIdx < history.length - 1;
    if (!advanced) continue;
    // 双保险:本地气泡必须不晚于历史那条(同文本连发时,后发的那条要保留)。
    const entryTs = parseTs(entry);
    if (entryTs != null && hitAt != null && entryTs > hitAt + 1500) continue;
    stale.add(entry);
  }
  return stale.size ? local.filter((m) => !stale.has(m)) : local;
}

