// r217:会话记录的「当前分支」筛选与原生回退计划(接口 3.0.3、3.0.4、3.0.6 的记录级部分、3.1.4、3.7)。
// 哪些记录属于当前分支,以开发包 getSessionMessages 的返回为准(它与命令行续接用同一套载入逻辑,RESEARCH 9.4);
// 本文件只做纯计算:不读文件、不调开发包,调用方把逐行解析好的记录与开发包结果传进来。导出全部是同步函数。
// records:会话记录逐行解析后的对象数组(解析不了的行可以是 null,一律跳过);位置 = 数组下标。
import { isRefId, ANCHOR_AMBIGUOUS_CODE, ANCHOR_AMBIGUOUS_ERROR } from './message-anchor.js';

const NUMBERED_TYPES = new Set(['user', 'assistant', 'system', 'attachment', 'progress']);
const NOT_PROMPT_PREFIXES = ['[Request interrupted by user', '<local-command-stdout>', '<local-command-stderr>'];

const ERR_BEFORE_COMPACT = { status: 409, code: 'SESSION_REWIND_BEFORE_COMPACT', error: '这条消息在最近一次压缩之前,命令行只能从压缩之后续接,对话保持原样' };
const ERR_VIEW_STALE = { status: 409, code: 'SESSION_VIEW_STALE', error: '会话里有页面还没显示的新内容,请重新打开这个会话后再回退' };
const ERR_AMBIGUOUS = { status: 409, code: ANCHOR_AMBIGUOUS_CODE, error: ANCHOR_AMBIGUOUS_ERROR };
const ERR_NOT_FOUND = { status: 404, code: 'SESSION_NOT_FOUND', error: '会话里找不到该锚点' };
const ERR_TOOL_NOT_FOUND = { status: 404, code: 'SESSION_NOT_FOUND', error: '会话里找不到该 tool_use 锚点' };
const fail = (e) => ({ ok: false, ...e });

// ── 记录形态(接口 3.0.1) ────────────────────────────────────────────────────
export const normUuid = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const isObj = (r) => !!r && typeof r === 'object';
const isNumbered = (r) => isObj(r) && typeof r.uuid === 'string' && r.uuid !== '' && NUMBERED_TYPES.has(r.type);
const isConversation = (r) => isNumbered(r) && (r.type === 'user' || r.type === 'assistant')
  && r.isMeta !== true && r.isSidechain !== true && !r.teamName;
const isCompactBoundary = (r) => isObj(r) && r.type === 'system' && r.subtype === 'compact_boundary';
const isQueuedAttachment = (r) => isNumbered(r) && r.type === 'attachment' && r.attachment?.type === 'queued_command';
export const isDroppedHostRecord = (r) => isNumbered(r) && r.isSidechain !== true
  && Array.isArray(r.droppedPromptUuids) && r.droppedPromptUuids.length > 0;
// 并入编号:attachment.source_uuid,没有(或为空)时取附件自己的 uuid(与开发包把它转成消息时取的编号一致)。
const foldIdOf = (r) => (typeof r.attachment?.source_uuid === 'string' && r.attachment.source_uuid) ? r.attachment.source_uuid : r.uuid;
const isInBranchRecord = (r, inBranch) => {
  const ru = normUuid(r?.uuid);
  const fu = isQueuedAttachment(r) ? normUuid(foldIdOf(r)) : '';
  return (!!ru && inBranch.has(ru)) || (!!fu && inBranch.has(fu));
};

/** 提问行(r217 接口 3.0.1)。r223 起读历史的 mergedUuids 与核对证据(session-reader.js)也用这一份。 */
export function isPromptLine(r) {
  if (!isObj(r) || r.type !== 'user' || r.isMeta === true || r.isCompactSummary === true) return false;
  const content = r.message?.content;
  let text;
  if (typeof content === 'string') {
    if (!content.trim()) return false;
    text = content;
  } else if (Array.isArray(content)) {
    if (!content.some((b) => isObj(b) && b.type !== 'tool_result')) return false;
    text = content.filter((b) => isObj(b) && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
  } else {
    return false;
  }
  const head = text.trim();
  return !NOT_PROMPT_PREFIXES.some((p) => head.startsWith(p));
}

// 一次扫描建好各种索引。同一编号出现多次(命令行续接时的重放)时,位置与记录取第一次出现的。
function indexRecords(records) {
  const list = Array.isArray(records) ? records : [];
  const idx = {
    list,
    segStart: 0,                 // 最后一段的起点:最后一条压缩边界的位置,没有时为 0(整份文件)
    posOf: new Map(),            // 归一化编号 → 第一条带编号记录的位置
    childrenOf: new Map(),       // 归一化 parentUuid → [子记录位置]
    queuedPosOf: new Map(),      // 归一化并入附件 uuid / 并入编号 → 附件位置
    droppedHostsOf: new Map(),   // 归一化被丢弃提问编号 → [宿主记录位置]
    firstPromptPos: -1,          // 文件里第一条提问行的位置
  };
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (isCompactBoundary(r)) idx.segStart = i;
    if (!isNumbered(r)) continue;
    const rk = normUuid(r.uuid);
    if (rk && !idx.posOf.has(rk)) idx.posOf.set(rk, i);
    const pk = normUuid(r.parentUuid);
    if (pk) {
      const kids = idx.childrenOf.get(pk);
      if (kids) kids.push(i); else idx.childrenOf.set(pk, [i]);
    }
    if (isQueuedAttachment(r)) {
      for (const id of [r.uuid, foldIdOf(r)]) {
        const k = normUuid(id);
        if (k && !idx.queuedPosOf.has(k)) idx.queuedPosOf.set(k, i);
      }
    }
    if (isDroppedHostRecord(r)) {
      const uniq = new Set(r.droppedPromptUuids.map(normUuid).filter(Boolean));
      for (const dk of uniq) {
        const hosts = idx.droppedHostsOf.get(dk);
        if (hosts) hosts.push(i); else idx.droppedHostsOf.set(dk, [i]);
      }
    }
    if (idx.firstPromptPos < 0 && isPromptLine(r)) idx.firstPromptPos = i;
  }
  return idx;
}

const recordOf = (idx, uuid) => {
  const k = normUuid(uuid);
  return k && idx.posOf.has(k) ? idx.list[idx.posOf.get(k)] : undefined;
};
const parentOf = (idx, r) => (typeof r?.parentUuid === 'string' && r.parentUuid ? recordOf(idx, r.parentUuid) : undefined);

// 开发包读取失败(接口 3.0.3 第 5 步):不是数组(调用方读取抛错时传 null),或 0 条而最后一段里有普通对话记录。
function sdkFailure(idx, sdkMessages) {
  if (!Array.isArray(sdkMessages)) return 'sdk-unavailable';
  if (sdkMessages.length > 0) return null;
  for (let i = idx.segStart; i < idx.list.length; i++) if (isConversation(idx.list[i])) return 'sdk-empty';
  return null;
}

function sdkUuidSet(sdkMessages) {
  const set = new Set();
  for (const m of sdkMessages) {
    const k = isObj(m) ? normUuid(m.uuid) : '';
    if (k) set.add(k);
  }
  return set;
}

/** 末端编号(接口 3.0.3 第 2 步):开发包列表去掉 system 后最后一条的 uuid;没有时 null。 */
export function leafUuidOf(sdkMessages) {
  if (!Array.isArray(sdkMessages)) return null;
  for (let i = sdkMessages.length - 1; i >= 0; i--) {
    const m = sdkMessages[i];
    if (!isObj(m) || m.type === 'system') continue;
    return typeof m.uuid === 'string' && m.uuid ? m.uuid : null;
  }
  return null;
}

/** 给开发包的 dir(接口 3.0.3 第 1 步):会话记录里最后一条带 cwd 字段的记录的 cwd;没有时 undefined(不给 dir)。 */
export function sdkDirOf(records) {
  const list = Array.isArray(records) ? records : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (isObj(r) && typeof r.cwd === 'string' && r.cwd) return r.cwd;
  }
  return undefined;
}

/** 这个编号(带编号记录的 uuid 或并入编号)第一次出现的位置是否在最后一段之前;文件里没有时 false。供 3.1.4 的 forkAtBeforeLastSegment 用。 */
export function isBeforeLastSegment(records, uuid) {
  const k = normUuid(uuid);
  if (!k) return false;
  const idx = indexRecords(records);
  const pos = idx.posOf.get(k) ?? idx.queuedPosOf.get(k);
  return pos !== undefined && pos < idx.segStart;
}

/** 开发包读取失败的类别(接口 3.0.3 第 5 步,与 branchFilter 同一判据):'sdk-unavailable' / 'sdk-empty' / 没失败 null。 */
export function sdkReadFailureOf(records, sdkMessages) {
  return sdkFailure(indexRecords(records), sdkMessages);
}

/**
 * 不给 dir 读到的开发包结果是否不属于这份记录。开发包不给 dir 时按会话编号在全部项目目录里找,同一编号在别的项目目录里
 * 还有一份(会话被复制进工作树的项目目录接着写)时可能读到那一份。满足其一即判为不属于:
 * ① 结果里有这份记录没有的编号(带编号记录的 uuid、并入附件的 uuid 与并入编号都算有):那一份有这份没有的记录;
 * ② 这份记录里位置最后的一条普通对话记录不在结果里:那一份只到这份的前一段,或与这份分了叉。开发包取当前分支时从位置最
 *    靠后的末端往上走,读的若是这份记录,这条记录总在分支上。
 * 结果不是数组或为空时不判(交给 sdkReadFailureOf)。
 */
export function sdkBranchForeignTo(records, sdkMessages) {
  if (!Array.isArray(sdkMessages) || !sdkMessages.length) return false;
  const idx = indexRecords(records);
  const got = sdkUuidSet(sdkMessages);
  for (const uuid of got) if (!idx.posOf.has(uuid) && !idx.queuedPosOf.has(uuid)) return true;
  for (let i = idx.list.length - 1; i >= 0; i--) {
    if (isConversation(idx.list[i])) {
      const k = normUuid(idx.list[i].uuid);
      return !k || !got.has(k);
    }
  }
  return false;
}

/** 当前分支 L 里有没有提问行(L 中 type 为 user、对应文件记录是提问行);开发包结果不是数组时看文件里有没有提问行。 */
export function branchHasPrompt(records, sdkMessages) {
  const idx = indexRecords(records);
  if (!Array.isArray(sdkMessages)) return idx.firstPromptPos >= 0;
  return sdkMessages.some((m) => isObj(m) && m.type === 'user' && typeof m.uuid === 'string' && isPromptLine(recordOf(idx, m.uuid)));
}

function pointLive(point, idx, sdkMessages) {
  if (!isObj(point) || !isRefId(point.forkAtUuid) || !isRefId(point.leafUuid)) return false;
  if (sdkFailure(idx, sdkMessages)) return false;
  const lf = normUuid(leafUuidOf(sdkMessages));
  const pl = normUuid(point.leafUuid);
  const pf = normUuid(point.forkAtUuid);
  return !!lf && lf === pl && !!pf && idx.posOf.has(pf);
}

/** 回退点的记录级有效性(接口 3.0.6):按开发包求出的末端仍等于记下的 leafUuid,且 forkAtUuid 是文件里某条带编号记录的 uuid。 */
export function isRewindPointLive(point, records, sdkMessages) {
  return pointLive(point, indexRecords(records), sdkMessages);
}

/**
 * 当前分支筛选(接口 3.0.3)。sdkMessages 为 null 表示开发包读取失败;rewindPoint 为文件级已校验过的回退点或 null。
 * 返回 { records:去掉 H 后的记录(顺序不变,无编号记录全部保留;H 为空时就是传入的数组), hiddenUuids:Set, leafUuid }。
 */
export function branchFilter(records, { sdkMessages = null, rewindPoint = null } = {}) {
  const idx = indexRecords(records);
  const hidden = new Set();
  const failure = sdkFailure(idx, sdkMessages);
  if (failure) {
    // 宁可少藏:读不到当前分支就一条不去,回退点也无法判有效、按无效忽略。只记会话号前 8 位与类别。
    // 会话号取自记录内容,标识字符以外的(换行等)一律换成「?」,免得伪造日志行。
    const sid = idx.list.find((r) => isObj(r) && typeof r.sessionId === 'string')?.sessionId || '-';
    console.warn(`[session-branch] sid=${sid.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, '?')} read-failed category=${failure}`);
    return { records: idx.list, hiddenUuids: hidden, leafUuid: null };
  }
  const inBranch = sdkUuidSet(sdkMessages);
  const inU = (r) => isInBranchRecord(r, inBranch);
  const { list, segStart } = idx;
  const hiddenNorm = new Set();

  // 沿 parentUuid 往上能否碰到当前分支上的记录。按编号记住结论,长的废弃分支不重复走;遇到环当作走到头。
  const reaches = new Map();
  const reachesBranch = (startUuid) => {
    const path = [];
    let uuid = normUuid(startUuid);
    let result = false;
    while (uuid) {
      if (reaches.has(uuid)) { result = reaches.get(uuid); break; }
      const r = recordOf(idx, uuid);
      if (!r) break;
      if (inU(r)) { result = true; break; }
      if (path.includes(uuid)) break;
      path.push(uuid);
      uuid = normUuid(r.parentUuid);
    }
    for (const id of path) reaches.set(id, result);
    return result;
  };

  // 只有最后一段里的记录会被去掉;stopAtBranch 为真时,遇到当前分支上的记录就停(它和它的后代都不算)。
  const hideDescendants = (rootUuids, stopAtBranch) => {
    const stack = rootUuids.map(normUuid).filter(Boolean);
    const visited = new Set();
    while (stack.length) {
      const key = stack.pop();
      if (visited.has(key)) continue;
      visited.add(key);
      for (const i of idx.childrenOf.get(key) || []) {
        const child = list[i];
        if (stopAtBranch && inU(child)) continue;
        const ck = normUuid(child.uuid);
        if (i >= segStart) {
          hidden.add(child.uuid);
          if (ck) hiddenNorm.add(ck);
        }
        if (ck) stack.push(ck);
      }
    }
  };

  const sideRoots = [];
  for (let i = segStart; i < list.length; i++) {
    const r = list[i];
    if (!isConversation(r) || inU(r)) continue;
    if (reachesBranch(r.parentUuid)) {
      hidden.add(r.uuid);
      const rk = normUuid(r.uuid);
      if (rk) hiddenNorm.add(rk);
      sideRoots.push(r.uuid);
    }
  }
  hideDescendants(sideRoots, true);
  if (rewindPoint && pointLive(rewindPoint, idx, sdkMessages)) hideDescendants([rewindPoint.forkAtUuid], false);

  const leafUuid = leafUuidOf(sdkMessages);
  if (!hidden.size) return { records: list, hiddenUuids: hidden, leafUuid };
  const kept = list.filter((r, i) => !(i >= segStart && isNumbered(r) && hiddenNorm.has(normUuid(r.uuid))));
  return { records: kept, hiddenUuids: hidden, leafUuid };
}

// 「同一条回复」(接口 3.0.1)里 r 及其往上的部分:沿 parentUuid 往上、message.id 相同的连续 assistant 记录。
// 返回 { first:最早那条, uuids:从 r 往上的编号 }。遇到环即停。
function replyOf(idx, r) {
  const uuids = [r.uuid];
  const seen = new Set([normUuid(r.uuid)]);
  let first = r;
  const msgId = r.message?.id;
  while (msgId) {
    const up = parentOf(idx, first);
    const uk = up ? normUuid(up.uuid) : '';
    if (!up || up.type !== 'assistant' || up.message?.id !== msgId || !uk || seen.has(uk)) break;
    first = up;
    uuids.push(up.uuid);
    seen.add(uk);
  }
  return { first, uuids };
}

// 这些 assistant 记录里有没有 tool_use 在 before(开发包列表的一段)里找不到对应的 tool_result;内容取对应的文件记录。
function hasUnansweredToolUse(idx, replyUuids, before) {
  const toolIds = [];
  for (const u of replyUuids) {
    const content = recordOf(idx, u)?.message?.content;
    if (Array.isArray(content)) for (const b of content) if (isObj(b) && b.type === 'tool_use' && typeof b.id === 'string') toolIds.push(b.id);
  }
  if (!toolIds.length) return false;
  const answered = new Set();
  for (const m of before) {
    const content = m.type === 'user' ? recordOf(idx, m.uuid)?.message?.content : null;
    if (Array.isArray(content)) for (const b of content) if (isObj(b) && b.type === 'tool_result') answered.add(b.tool_use_id);
  }
  return toolIds.some((id) => !answered.has(id));
}

// r361a: fold(queued_command) 与 dropped(droppedPromptUuids 宿主) 共用的父链上溯：
// 跳过不在当前分支的非对话附着行，遇 compact_boundary 按目标所在段决定落点/拒绝，
// 遇未回答 tool_use 的 assistant 回复以 while+seen 持续安全上溯直至合法前序分支节点或链顶转 first。
function resolveNonTurnForkParent(idx, startRecord, startPos, inBranch, L, dStart, { orphanNullAsNotFound = false } = {}) {
  const startParentKey = normUuid(startRecord?.parentUuid);
  if (orphanNullAsNotFound && !startParentKey) return { error: ERR_NOT_FOUND };
  if (startParentKey && !idx.posOf.has(startParentKey)) return { error: ERR_NOT_FOUND };
  const inLastSegment = startPos >= idx.segStart;
  let cur = parentOf(idx, startRecord);
  let nextDStart = dStart;
  const seen = new Set();
  const startKey = normUuid(startRecord?.uuid);
  if (startKey) seen.add(startKey);
  while (cur) {
    const curKey = normUuid(cur.uuid);
    if (!curKey || seen.has(curKey)) return { error: ERR_NOT_FOUND };
    seen.add(curKey);
    if (isCompactBoundary(cur)) {
      const boundaryPos = idx.posOf.get(curKey);
      const isLatestBoundary = boundaryPos !== undefined && boundaryPos >= idx.segStart;
      return (inLastSegment && isLatestBoundary) ? { forkAtUuid: cur.uuid, dStart: nextDStart } : { error: ERR_BEFORE_COMPACT };
    }
    if (isInBranchRecord(cur, inBranch)) {
      if (cur.type === 'assistant') {
        const reply = replyOf(idx, cur);
        if (hasUnansweredToolUse(idx, reply.uuids, L.slice(0, nextDStart))) {
          const starts = reply.uuids
            .map((u) => {
              const uk = normUuid(u);
              return uk ? L.findIndex((m) => normUuid(m.uuid) === uk) : -1;
            })
            .filter((i) => i >= 0);
          if (starts.length) nextDStart = Math.min(nextDStart, ...starts);
          for (const u of reply.uuids) {
            const uk = normUuid(u);
            if (uk) seen.add(uk);
          }
          const nextParentKey = normUuid(reply.first?.parentUuid);
          if (nextParentKey && !idx.posOf.has(nextParentKey)) return { error: ERR_NOT_FOUND };
          cur = parentOf(idx, reply.first);
          continue;
        }
      }
      return { forkAtUuid: cur.uuid, dStart: nextDStart };
    }
    const nextParentKey = normUuid(cur.parentUuid);
    if (nextParentKey && !idx.posOf.has(nextParentKey)) return { error: ERR_NOT_FOUND };
    cur = parentOf(idx, cur);
  }
  return { kind: 'first', forkAtUuid: null, dStart: 0 };
}

/**
 * 原生回退计划(接口 3.0.4,判定按顺序、先命中先返回)。params 为 { uuid }、{ fromTimestamp }、{ toolUseId } 之一;
 * displayed 为读历史返回的消息数组(页面可见性检查用);seenUuids 为数组或 undefined(undefined 时不查可见性)。
 */
export function planNativeRewind({ records, sdkMessages, displayed, params, seenUuids } = {}) {
  const idx = indexRecords(records);
  const L = Array.isArray(sdkMessages) ? sdkMessages.filter((m) => isObj(m) && m.type !== 'system') : [];
  const inBranch = Array.isArray(sdkMessages) ? sdkUuidSet(sdkMessages) : new Set();
  // r361a: 回溯 fold / dropped 父链时，必须仅停留在有效对话分支节点（L 不含 stop_hook_summary 等 system 杂项；
  // compact_boundary 在 resolveNonTurnForkParent 内已优先单独识别），防止 CLI 拒接 --resume-session-at <stop_hook_summary>。
  const inBranchForFork = sdkUuidSet(L);
  const leafUuid = leafUuidOf(sdkMessages);
  const isPromptMsg = (m) => typeof m.uuid === 'string' && isPromptLine(recordOf(idx, m.uuid));
  const p = isObj(params) ? params : {};

  let kind;
  let targetUuid;
  let target = null;   // turn:目标提问行 R;before-tool:含该工具调用的 assistant 记录 X;dropped:打断丢弃宿主行
  let targetPos = -1;  // fold / dropped 宿主记录在 idx.list 的位置
  let fold = null;     // fold:并入附件
  let dStart = -1;     // 丢弃段 D 在 L 里的起点
  let notFound = ERR_NOT_FOUND;

  // ① 目标定位
  if (typeof p.uuid === 'string') {
    const anchorNorm = normUuid(p.uuid);
    if (!anchorNorm) return fail(ERR_NOT_FOUND);
    const anchor = p.uuid.trim();
    targetUuid = anchor;
    const hits = [];
    L.forEach((m, i) => { if (normUuid(m.uuid) === anchorNorm && isPromptMsg(m)) hits.push(i); });
    if (hits.length) {
      // 开发包读取时同一编号只留一条,L 里数不出重复:另数会话记录文件里这个编号的提问行(接口 3.0.4 补充约定)
      let promptLines = 0;
      for (const r of idx.list) if (isObj(r) && normUuid(r.uuid) === anchorNorm && isPromptLine(r)) promptLines++;
      if (hits.length > 1 || promptLines > 1) return fail(ERR_AMBIGUOUS);
      kind = 'turn'; target = recordOf(idx, anchorNorm); targetUuid = target.uuid; dStart = hits[0];
    } else {
      // r223(接口 3.8):命令行把排着的几条合成一个提问时,提问行只用最后一条的编号,其余几条的交付编号记在它的
      // mergedSendUuids。锚点是这样的编号、且那条提问行在 L 中 → 按那条提问行 turn 定位(回退以合批行为单位);
      // 这样的提问行多于一条(按记录行数,与上面数提问行同一口径)→ 歧义。
      const merged = [];
      for (const r of idx.list) {
        if (!isNumbered(r) || !isPromptLine(r) || !Array.isArray(r.mergedSendUuids)) continue;
        if (!r.mergedSendUuids.some((u) => normUuid(u) === anchorNorm)) continue;
        const rk = normUuid(r.uuid);
        const i = rk ? L.findIndex((m) => normUuid(m.uuid) === rk) : -1;
        if (i >= 0) merged.push(i);
      }
      if (merged.length > 1) return fail(ERR_AMBIGUOUS);
      if (merged.length === 1) {
        kind = 'turn'; dStart = merged[0]; target = recordOf(idx, L[dStart].uuid); targetUuid = target.uuid;
      }
    }
    if (!kind) {
      const qPos = idx.queuedPosOf.get(anchorNorm);
      const att = qPos !== undefined ? idx.list[qPos] : null;
      const attKey = att ? normUuid(att.uuid) : '';
      const foldKey = att ? normUuid(foldIdOf(att)) : '';
      const iFold = att ? L.findIndex((m) => m.isQueuedCommand === true && (
        (!!attKey && normUuid(m.uuid) === attKey) || (!!foldKey && normUuid(m.uuid) === foldKey)
      )) : -1;
      if (iFold >= 0) {
        const foldPos = attKey ? idx.posOf.get(attKey) : undefined;
        if (typeof foldPos !== 'number') return fail(ERR_NOT_FOUND);
        if (foldPos < idx.segStart) return fail(ERR_BEFORE_COMPACT);
        kind = 'fold';
        fold = att;
        targetPos = foldPos;
        targetUuid = attKey === anchorNorm ? att.uuid : foldIdOf(att);
        dStart = iFold;
      }
    }
    if (!kind) {
      const hosts = idx.droppedHostsOf.get(anchorNorm) || [];
      if (hosts.length > 1) return fail(ERR_AMBIGUOUS);
      if (hosts.length === 1) {
        const hPos = hosts[0];
        const hostRec = idx.list[hPos];
        const hostKey = normUuid(hostRec.uuid);
        const isCleanHeadBeforePrompt = () => {
          const pKey0 = normUuid(hostRec.parentUuid);
          let cur = parentOf(idx, hostRec);
          const seenUp = new Set([hostKey]);
          let clean = !pKey0 || !!cur;
          while (clean && cur) {
            const ck = normUuid(cur.uuid);
            if (!ck || seenUp.has(ck) || isCompactBoundary(cur) || isConversation(cur) || isDroppedHostRecord(cur)) {
              clean = false;
              break;
            }
            seenUp.add(ck);
            const np = normUuid(cur.parentUuid);
            if (np && !idx.posOf.has(np)) { clean = false; break; }
            cur = parentOf(idx, cur);
          }
          return clean;
        };
        const iDrop = hostKey ? L.findIndex((m) => normUuid(m.uuid) === hostKey) : -1;
        if (iDrop >= 0) {
          if (hPos < idx.segStart) {
            if (idx.firstPromptPos >= 0 ? hPos < idx.firstPromptPos : isCleanHeadBeforePrompt()) {
              kind = 'first'; targetUuid = hostRec.uuid; dStart = 0;
            } else {
              return fail(ERR_BEFORE_COMPACT);
            }
          } else {
            kind = 'dropped'; target = hostRec; targetPos = hPos; targetUuid = hostRec.uuid; dStart = iDrop;
          }
        } else {
          if (hPos >= idx.segStart) return fail(ERR_NOT_FOUND);
          let isHeadOfMain = false;
          if (idx.firstPromptPos < 0) {
            isHeadOfMain = isCleanHeadBeforePrompt();
          }
          if (isHeadOfMain) {
            kind = 'first'; targetUuid = hostRec.uuid; dStart = 0;
          } else {
            return fail(ERR_BEFORE_COMPACT);
          }
        }
      }
    }
    if (!kind) {
      let pos = idx.posOf.get(anchorNorm) ?? idx.queuedPosOf.get(anchorNorm);
      if (pos !== undefined) {
        const hitRec = idx.list[pos];
        if (hitRec && isQueuedAttachment(hitRec)) {
          targetUuid = normUuid(hitRec.uuid) === anchorNorm ? hitRec.uuid : foldIdOf(hitRec);
        } else if (hitRec && typeof hitRec.uuid === 'string') {
          targetUuid = hitRec.uuid;
        }
      }
      if (pos === undefined) {
        // r223:锚点只在不在 L 中的提问行的 mergedSendUuids 里(那条提问行在已回退掉的分支上,或在最近一次压缩之前)
        // → 结果与直接用那条提问行自己的编号作锚点相同;这样的提问行多于一条(按记录行数,与上面同一口径)→ 歧义。
        const carriers = idx.list.filter((r) => isNumbered(r) && isPromptLine(r)
          && Array.isArray(r.mergedSendUuids) && r.mergedSendUuids.some((u) => normUuid(u) === anchorNorm));
        if (carriers.length > 1) return fail(ERR_AMBIGUOUS);
        if (carriers.length === 1) {
          targetUuid = carriers[0].uuid;
          const ck = normUuid(targetUuid);
          pos = ck ? (idx.posOf.get(ck) ?? idx.queuedPosOf.get(ck)) : undefined;
        }
      }
      if (pos === undefined) kind = 'absent';
      else if (pos >= idx.segStart) return fail(ERR_NOT_FOUND);
      else if (pos === idx.firstPromptPos) { kind = 'first'; dStart = 0; }
      else return fail(ERR_BEFORE_COMPACT);
    }
  } else if (typeof p.fromTimestamp === 'string') {
    const from = Date.parse(p.fromTimestamp);
    const notEarlier = (r, m) => { const t = Date.parse(r?.timestamp ?? m?.timestamp); return !Number.isNaN(t) && !Number.isNaN(from) && t >= from; };
    const i = L.findIndex((m) => isPromptMsg(m) && notEarlier(recordOf(idx, m.uuid), m));
    if (i >= 0) {
      kind = 'turn'; target = recordOf(idx, L[i].uuid); targetUuid = target.uuid; dStart = i;
    } else {
      for (let j = 0; j < idx.segStart; j++) {
        const r = idx.list[j];
        if (isNumbered(r) && isPromptLine(r) && notEarlier(r, null)) return fail(ERR_BEFORE_COMPACT);
      }
      return fail(ERR_NOT_FOUND);
    }
  } else if (typeof p.toolUseId === 'string') {
    notFound = ERR_TOOL_NOT_FOUND;
    const hasTool = (r) => isNumbered(r) && r.type === 'assistant' && Array.isArray(r.message?.content)
      && r.message.content.some((b) => isObj(b) && b.type === 'tool_use' && b.id === p.toolUseId);
    const positions = [];
    idx.list.forEach((r, i) => { if (hasTool(r)) positions.push(i); });
    if (!positions.length) return fail(ERR_TOOL_NOT_FOUND);
    // 同一个工具调用出现在多条记录里时,优先取当前分支上的那条
    const xPos = positions.find((i) => inBranch.has(normUuid(idx.list[i].uuid))) ?? positions[0];
    target = idx.list[xPos];
    targetUuid = target.uuid;
    if (inBranch.has(normUuid(target.uuid))) kind = 'before-tool';
    else if (xPos < idx.segStart) return fail(ERR_BEFORE_COMPACT);
    else return fail(ERR_TOOL_NOT_FOUND);
  } else {
    throw new TypeError('planNativeRewind: params 需要 uuid、fromTimestamp 或 toolUseId 之一');
  }

  // ② 回退点 forkAtUuid
  let forkAtUuid = null;
  if (kind === 'turn') {
    let stop = parentOf(idx, target);
    const seen = new Set();
    while (stop && stop.type === 'user' && (stop.isMeta === true || stop.isCompactSummary === true)
      && typeof stop.promptId === 'string' && stop.promptId && stop.promptId === target.promptId
      && !seen.has(normUuid(stop.uuid))) {
      seen.add(normUuid(stop.uuid));
      stop = parentOf(idx, stop);
    }
    if (!stop) { kind = 'first'; dStart = 0; }
    else if (isCompactBoundary(stop)) return fail(ERR_BEFORE_COMPACT);
    else forkAtUuid = stop.uuid;
    // 停下处是一条回复里的记录、回复里有工具调用在 R 之前的当前分支上没有结果:命令行续接时不认这种没完成的回复
    // (按它找不到记录,校验进程回 SESSION_REWIND_MISMATCH)。按 before-tool 的取法退到这条回复之前,整条回复连同
    // 没完成的调用一起丢(用户 2026-11-30 定的「往前多退一步」);只退这一步。
    const reply = forkAtUuid && stop.type === 'assistant' ? replyOf(idx, stop) : null;
    if (reply && hasUnansweredToolUse(idx, reply.uuids, L.slice(0, dStart))) {
      const starts = reply.uuids.map((u) => {
        const uk = normUuid(u);
        return uk ? L.findIndex((m) => normUuid(m.uuid) === uk) : -1;
      }).filter((i) => i >= 0);
      dStart = Math.min(dStart, ...starts);
      if (!(typeof reply.first.parentUuid === 'string' && reply.first.parentUuid)) { kind = 'first'; dStart = 0; forkAtUuid = null; }
      else if (isCompactBoundary(parentOf(idx, reply.first))) return fail(ERR_BEFORE_COMPACT);
      else forkAtUuid = reply.first.parentUuid;
    }
  } else if (kind === 'fold') {
    const res = resolveNonTurnForkParent(idx, fold, targetPos, inBranchForFork, L, dStart, { orphanNullAsNotFound: true });
    if (res.error) return fail(res.error);
    if (res.kind === 'first') { kind = 'first'; forkAtUuid = null; dStart = 0; }
    else { forkAtUuid = res.forkAtUuid; dStart = res.dStart; }
  } else if (kind === 'dropped') {
    const res = resolveNonTurnForkParent(idx, target, targetPos, inBranchForFork, L, dStart, { orphanNullAsNotFound: false });
    if (res.error) return fail(res.error);
    if (res.kind === 'first') { kind = 'first'; forkAtUuid = null; dStart = 0; }
    else { forkAtUuid = res.forkAtUuid; dStart = res.dStart; }
  } else if (kind === 'before-tool') {
    // 整条回复(同一 message.id、沿 parentUuid 相连的 assistant 记录)一起丢:只丢一部分时命令行续接会按 message.id / tool_use_id 接回
    const { first, uuids: replyUuids } = replyOf(idx, target);
    const starts = replyUuids.map((u) => {
      const uk = normUuid(u);
      return uk ? L.findIndex((m) => normUuid(m.uuid) === uk) : -1;
    }).filter((i) => i >= 0);
    const tk = normUuid(target.uuid);
    dStart = starts.length ? Math.min(...starts) : (tk ? L.findIndex((m) => normUuid(m.uuid) === tk) : -1);
    if (!(typeof first.parentUuid === 'string' && first.parentUuid)) { kind = 'first'; dStart = 0; }
    else if (isCompactBoundary(parentOf(idx, first))) return fail(ERR_BEFORE_COMPACT);
    else forkAtUuid = first.parentUuid;
  }
  if (kind !== 'absent') {
    if (!isRefId(targetUuid)) return fail(notFound);
    if (kind !== 'first' && !isRefId(forkAtUuid)) return fail(notFound);
  }

  // ③ 丢弃段与是否交给命令行校验
  const D = kind === 'absent' ? [] : L.slice(Math.max(dStart, 0));
  let validated = false;
  let dropsTurnUuid = null;
  if (kind === 'turn') {
    const tk = normUuid(target.uuid);
    const extra = D.some((m) => m.isQueuedCommand === true || (normUuid(m.uuid) !== tk && m.type === 'user' && isPromptMsg(m)));
    if (!extra) { validated = true; dropsTurnUuid = target.uuid; }
  }

  // ④ 页面可见性(接口 3.0.4 末条):丢弃段里显示为提问或并入消息的,页面都得见过。中断标记、本地命令输出这类
  //    user 记录不是提问行,不查 —— 停回合发生在预览之后,提交的重试器重新预览时页面不可能先看到它们。
  //    并入消息在读历史里是 steered:true 的 user 消息(uuid 为附件自己的编号、steerUuid 为并入编号),开发包的
  //    isQueuedCommand 消息用并入编号:两个编号都拿来与 D、seenUuids 对(页面对读历史里的并入用 uuid,对在途并入用并入编号)。
  if (seenUuids !== undefined && seenUuids !== null && kind !== 'absent') {
    const seen = new Set((Array.isArray(seenUuids) ? seenUuids : []).map(normUuid).filter(Boolean));
    const dropped = new Set(D.map((m) => normUuid(m.uuid)).filter(Boolean));
    for (const m of Array.isArray(displayed) ? displayed : []) {
      if (!isObj(m)) continue;
      const queued = m.isQueuedCommand === true || m.steered === true;
      const ids = (queued && typeof m.steerUuid === 'string' && m.steerUuid ? [m.uuid, m.steerUuid] : [m.uuid])
        .map(normUuid)
        .filter(Boolean);
      if (!ids.some((id) => dropped.has(id))) continue;
      const asked = queued || (m.type === 'user' && isPromptMsg(m));
      if (asked && !ids.some((id) => seen.has(id))) return fail(ERR_VIEW_STALE);
    }
  }

  return { ok: true, kind, targetUuid, forkAtUuid, dropsTurnUuid, validated, droppedEntries: D.length, leafUuid };
}

const REJECTED = { status: 409, code: 'SESSION_REWIND_REJECTED', error: '命令行拒绝了这次回退:要丢弃的部分含有这一轮之外的内容,对话保持原样' };
const MISMATCH = { status: 409, code: 'SESSION_REWIND_MISMATCH', error: '命令行与 CC-GUI 对当前对话的判断不一致,没有回退,对话保持原样' };
const UNSUPPORTED = { status: 409, code: 'SESSION_REWIND_UNSUPPORTED', error: '当前命令行版本不支持原生回退(需要 2.1.318 或更新),请升级命令行,对话保持原样' };
const UNCONFIRMED = { status: 409, code: 'SESSION_REWIND_UNCONFIRMED', error: '命令行没有确认这次回退,对话保持原样,请稍后再试' };

/**
 * 校验进程拒绝的分类(接口 3.1.4,按表格顺序先命中先返回)。返回 { status, code, error },拒绝那一行另带 detail(errors[0] 前 300 字)。
 * MISMATCH 那一行要记的 [history-op] rewind-mismatch 日志由调用方记(这里拿不到会话号)。
 */
export function classifyRewindFailure({ resultErrors, errorText, stderrTail, forkAtBeforeLastSegment } = {}) {
  const errors = Array.isArray(resultErrors) ? resultErrors : [];
  const first = typeof errors[0] === 'string' ? errors[0] : '';
  if (first.startsWith('Resume rejected by --resume-drops-turn:')) return { ...REJECTED, detail: Array.from(first).slice(0, 300).join('') };
  if (first.startsWith('No message found with message.uuid of:')) return forkAtBeforeLastSegment === true ? { ...ERR_BEFORE_COMPACT } : { ...MISMATCH };
  const texts = [...errors.filter((e) => typeof e === 'string'), errorText, stderrTail].filter((t) => typeof t === 'string');
  if (texts.some((t) => t.includes('unknown option') && (t.includes('resume-session-at') || t.includes('resume-drops-turn')))) return { ...UNSUPPORTED };
  return { ...UNCONFIRMED };
}
