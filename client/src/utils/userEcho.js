// 用户消息「本地乐观气泡」与「历史回显」只画一份。
//
// 正常路径:流式期间 streamHistCutoff 把历史里那条藏起来;回合结束/落盘对账把本地气泡清掉。
// 但流式状态可能卡住、跨端时钟存在偏移、或切回时历史末条已落盘该 user 而 AI 尚未产出正文/命令,
// 若渲染层等待「历史之后已有其它内容」才去重,就会在 AI 开口前短暂渲染两个相同用户气泡。
//
// 这里统一渲染层与对账层的去重原语:
//   1. 一等主键 messageUuid 精确对接(无视位置是否在末尾、文本形态差异与跨端时钟偏差);
//   2. 归一化 / 压缩空白同文本 + 连发防误删时间窗兜底(排除 steered 并入消息与已被主键认领的历史项);
//   3. /compact 与 /clear 控制命令继续走严格零提前容差结清。
export const normalizeUserEchoText = (text) => String(text || '').replace(/\s+/g, ' ').trim();
export const squashUserEchoText = (text) => String(text || '').replace(/\s+/g, '');

export function userEchoMessageUuids(m) {
  if (!m || typeof m !== 'object') return [];
  const out = [];
  const push = (v) => {
    if (typeof v !== 'string') return;
    const s = v.trim().toLowerCase();
    if (s && !s.startsWith('chat-') && !out.includes(s)) out.push(s);
  };
  push(m.messageUuid);
  push(m.uuid);
  if (Array.isArray(m.mergedUuids)) {
    for (let i = 0; i < m.mergedUuids.length; i += 1) {
      push(m.mergedUuids[i]);
    }
  }
  return out;
}

export function isSameSessionSelection(prev, curr) {
  if (!prev || !curr || typeof prev !== 'object' || typeof curr !== 'object') return false;
  const prevPh = typeof prev.projectHash === 'string' ? prev.projectHash.trim() : '';
  const currPh = typeof curr.projectHash === 'string' ? curr.projectHash.trim() : '';
  if (!prevPh || prevPh !== currPh) return false;
  if (Boolean(prev.sideBranchDraft) !== Boolean(curr.sideBranchDraft)) return false;
  const prevSid = typeof prev.sessionId === 'string' ? prev.sessionId.trim().toLowerCase() : '';
  const currSid = typeof curr.sessionId === 'string' ? curr.sessionId.trim().toLowerCase() : '';
  if (prevSid && currSid) {
    return prevSid === currSid;
  }
  if (!prevSid && !currSid) {
    const prevDraft = typeof prev.draftId === 'string' ? prev.draftId.trim() : '';
    const currDraft = typeof curr.draftId === 'string' ? curr.draftId.trim() : '';
    return !!prevDraft && prevDraft === currDraft;
  }
  return false;
}

const normalize = normalizeUserEchoText;
const squash = squashUserEchoText;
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

  // 按历史下标懒缓存有效 UUID 与归一化/压缩空白文本，避免多条 remaining 重复分配
  const histUuidsCache = new Array(history.length);
  const histNormCache = new Array(history.length);
  const histSquashCache = new Array(history.length);
  const getHistUuids = (idx) => {
    let ids = histUuidsCache[idx];
    if (ids === undefined) {
      ids = userEchoMessageUuids(history[idx]);
      histUuidsCache[idx] = ids;
    }
    return ids;
  };
  const getHistNorm = (idx) => {
    let val = histNormCache[idx];
    if (val === undefined) {
      val = normalize(getText(history[idx]));
      histNormCache[idx] = val;
    }
    return val;
  };
  const getHistSquash = (idx) => {
    let val = histSquashCache[idx];
    if (val === undefined) {
      val = squash(getText(history[idx]));
      histSquashCache[idx] = val;
    }
    return val;
  };

  // 第一轮：一等主键 messageUuid / 非 chat- 真实 uuid / mergedUuids 精确匹配，
  // 无视历史位置、文本差异与跨端时钟偏差；排除 steered 与全线口径对齐。
  const histIdxByUuid = new Map();
  for (let i = 0; i < history.length; i += 1) {
    const m = history[i];
    if (m?.type !== 'user' || m.steered) continue;
    const ids = getHistUuids(i);
    for (let j = 0; j < ids.length; j += 1) {
      const id = ids[j];
      let list = histIdxByUuid.get(id);
      if (!list) {
        list = [];
        histIdxByUuid.set(id, list);
      }
      list.push(i);
    }
  }

  const claimedHistoryIndices = new Set();
  const remaining = [];
  for (const entry of local) {
    if (entry?.type !== 'user') continue;
    if (isControlUserBubbleSettled(entry, history, getText)) {
      stale.add(entry);
      continue;
    }
    const entryUuids = userEchoMessageUuids(entry);
    let matchedByUuid = false;
    for (let j = 0; j < entryUuids.length; j += 1) {
      const indices = histIdxByUuid.get(entryUuids[j]);
      if (indices && indices.length) {
        matchedByUuid = true;
        for (let k = 0; k < indices.length; k += 1) {
          claimedHistoryIndices.add(indices[k]);
        }
      }
    }
    if (matchedByUuid) {
      stale.add(entry);
      continue;
    }
    remaining.push({ entry, hasRealUuid: entryUuids.length > 0 });
  }

  // 第二轮：同文本归一化/压缩空白 + 连发防误删时间窗兜底
  // （排除 steered、第一轮已认领的历史下标，且禁止拿异 UUID 旧历史误杀带真实 UUID 的新气泡）
  for (let r = 0; r < remaining.length; r += 1) {
    const { entry, hasRealUuid } = remaining[r];
    const entryRaw = getText(entry);
    const text = normalize(entryRaw);
    const textSquashed = squash(entryRaw);
    if (!text) continue;
    let hitAt = null;
    let hitIdx = -1;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (claimedHistoryIndices.has(i)) continue;
      const m = history[i];
      if (m?.type !== 'user' || m.steered) continue;
      if (hasRealUuid && getHistUuids(i).length > 0) continue;
      if (getHistNorm(i) !== text && (!textSquashed || getHistSquash(i) !== textSquashed)) continue;
      hitAt = parseTs(m);
      hitIdx = i;
      break;
    }
    if (hitIdx < 0) continue;
    // 连发防误删时间守卫：同一句话二次连发时，后发本地气泡明显晚于历史记录则保留。
    const entryTs = parseTs(entry);
    if (entryTs != null && hitAt != null && entryTs > hitAt + 1500) continue;
    stale.add(entry);
  }
  return stale.size ? local.filter((m) => !stale.has(m)) : local;
}

