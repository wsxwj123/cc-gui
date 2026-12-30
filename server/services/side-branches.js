// r345: 支线会话（Side Branch Sessions）持久化存储、前缀平衡扫描、权限上限、防套娃归平与跨会话自动汇报核心服务。
// 所有持久化写盘走 atomicWriteJson/atomicWriteText（0600 原子写 + 0700 目录），满足 check-q8-atomic-write 守卫。
import { chmod, lstat, mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { broadcast } from '../broadcast.js';
import { atomicWriteJson, atomicWriteText } from '../utils/atomic-json.js';
import { parseJsonl } from '../utils/jsonl-parser.js';
import { SESSION_UUID_RE } from '../utils/safe-path.js';
import { permissionClass } from './xsession-policy.js';
import { isRealUserQuestion } from './fork-native.js';
import { normalizeSessionSync } from '../session-sync.js';
import { readXsEnabledSync, loadPrefs, setSessionSyncPermissionBridge, updatePrefs } from '../routes/prefs.js';
import {
  closeIdleSessionSlots,
  getConfirmedSessionMode,
  readLastTurnAssistantText,
  recordConfirmedSessionMode,
  registerSessionRuntimeHooks,
  retireRunningPermissiveSlots,
} from '../routes/chat.js';
import { findSessionFile, readSessionTitles, setSideBranchPresenceChecker } from './session-reader.js';
import {
  hasSentTargetInTurn,
  sendSideBranchReport,
} from './xsession.js';

export const SIDE_BRANCH_LIMIT_PER_PARENT = 20;
export const SIDE_BRANCH_LIMIT_TOTAL = 2000;
const STORE_VERSION = 1;
const CORRUPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MISSING_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_MIN_INTERVAL_MS = 10 * 60 * 1000;
const SINGLE_BRANCH_COOLDOWN_MS = 10_000;
const FALLBACK_JSONL_DELAY_MS = 150;
const REPORT_MAX_BYTES = 16 * 1024;
const POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORKABLE_TYPES = new Set(['user', 'assistant', 'attachment', 'system', 'progress']);
const PROJECT_HASH_RE = /^(?!\.+$)[A-Za-z0-9._-]{1,300}$/;

const PUBLIC_NOTIFY_STATES = new Set(['delivered', 'queued', 'card', 'skipped', 'failed']);

export class SideBranchStorageError extends Error {
  constructor(message, cause = null) {
    super(message);
    this.name = 'SideBranchStorageError';
    this.code = 'STORAGE_WRITE_FAILED';
    this.status = 500;
    this.cause = cause;
  }
}

function currentHomeKey() {
  return path.resolve(homedir());
}

function guiDataDir(homeKey = currentHomeKey()) {
  return path.join(homeKey, '.claude-gui');
}

function storeFilePath(homeKey = currentHomeKey()) {
  return path.join(guiDataDir(homeKey), 'side-branches.json');
}

const cacheByHome = new Map(); // homeKey -> { loaded: boolean, branches: Object.create(null), lastSweepAt: number }
const queuesByHome = new Map(); // homeKey -> Promise
const inFlightNotifyTurnKeys = new Set();
const sideBranchCooldownInFlight = new Set(); // branchIdLower
// r345 R6: 常驻权威档位记录（不依赖 xsEnabled），以及父会话收紧的零 await 同步内存屏障
const RESIDENT_MODE_MAX = 2048;
const residentConfirmedModeBySid = new Map(); // sidLower -> mode
const pendingTightenByParentByHome = new Map(); // homeKey -> Map<parentIdLower, { count, mode }>
const tightenedBranchBarrierByHome = new Map(); // homeKey -> Map<branchIdLower, mode>
// r345: 跨文件因果一致性临时叠加（messages.json 原子落盘前同步置入，recordNotifyOutcome 落盘或异常退出时按 token 清除）
const pendingNotifyStatusByHome = new Map(); // homeKey -> Map<branchSidLower, { token, status }>
// 记录支线 notifyParent 从 false 切为 true 的时刻：防止在已产出 result 的 4s 去抖窗口内打开开关时追溯补发上一回合。
const notifyEnabledAtBySid = new Map();

function getCacheEntry(homeKey = currentHomeKey()) {
  let entry = cacheByHome.get(homeKey);
  if (!entry) {
    entry = { loaded: false, branches: Object.create(null), lastSweepAt: 0 };
    cacheByHome.set(homeKey, entry);
  }
  return entry;
}

function withSideBranchesQueue(fn, homeKey = currentHomeKey()) {
  const prev = queuesByHome.get(homeKey) || Promise.resolve();
  const next = prev.then(fn, fn);
  queuesByHome.set(homeKey, next.catch(() => {}));
  return next;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cleanNotifyStatus(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!PUBLIC_NOTIFY_STATES.has(raw.state)) return null;
  const at = typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at)) ? raw.at : new Date().toISOString();
  return {
    state: raw.state,
    reason: typeof raw.reason === 'string' ? raw.reason : null,
    messageId: typeof raw.messageId === 'string' && raw.messageId ? raw.messageId : null,
    at,
  };
}

function normalizeStoredRecord(rawKey, raw) {
  if (POISON_KEYS.has(rawKey)) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sid = typeof raw.sessionId === 'string' ? raw.sessionId.toLowerCase() : '';
  const pid = typeof raw.parentSessionId === 'string' ? raw.parentSessionId.toLowerCase() : '';
  const fsid = typeof raw.forkedFromSessionId === 'string' ? raw.forkedFromSessionId.toLowerCase() : pid;
  const ph = typeof raw.projectHash === 'string' ? raw.projectHash : '';
  const pphRaw = typeof raw.parentProjectHash === 'string' ? raw.parentProjectHash : '';
  const pph = PROJECT_HASH_RE.test(pphRaw) ? pphRaw : ph;
  if (!SESSION_UUID_RE.test(sid) || !SESSION_UUID_RE.test(pid) || !SESSION_UUID_RE.test(fsid)) return null;
  if (!PROJECT_HASH_RE.test(ph)) return null;
  const forkedAtUuid = typeof raw.forkedAtUuid === 'string' && SESSION_UUID_RE.test(raw.forkedAtUuid)
    ? raw.forkedAtUuid
    : null;
  const parentPermissionMode = typeof raw.parentPermissionMode === 'string' && permissionClass(raw.parentPermissionMode)
    ? raw.parentPermissionMode
    : 'default';
  const maxPermissionClass = raw.maxPermissionClass === 'permissive' ? 'permissive' : 'guarded';
  const nowIso = new Date().toISOString();
  const createdAt = typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt)) ? raw.createdAt : nowIso;
  const updatedAt = typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt)) ? raw.updatedAt : createdAt;
  const missingSince = typeof raw.missingSince === 'number' && Number.isFinite(raw.missingSince) ? raw.missingSince : null;
  const lastNotifiedAt = typeof raw.lastNotifiedAt === 'number' && Number.isFinite(raw.lastNotifiedAt) ? raw.lastNotifiedAt : null;
  const lastNotifiedTurnKey = typeof raw.lastNotifiedTurnKey === 'string' && raw.lastNotifiedTurnKey ? raw.lastNotifiedTurnKey : null;
  return {
    sessionId: sid,
    parentSessionId: pid,
    forkedFromSessionId: fsid,
    projectHash: ph,
    parentProjectHash: pph,
    forkedAtUuid,
    parentPermissionMode,
    maxPermissionClass,
    notifyParent: raw.notifyParent === true,
    noTools: raw.noTools === true,
    createdAt,
    updatedAt,
    lastNotifyStatus: cleanNotifyStatus(raw.lastNotifyStatus),
    lastNotifiedTurnKey,
    lastNotifiedAt,
    missingSince,
  };
}

/** r366: 跨 Worktree 统一辅助——取子支线自身 projectHash。 */
export function resolveBranchProjectHash(rec) {
  return typeof rec?.projectHash === 'string' ? rec.projectHash : '';
}

/** r366: 跨 Worktree 统一辅助——取所属母会话 projectHash（兼容旧记录无 parentProjectHash）。 */
export function resolveParentProjectHash(rec) {
  if (typeof rec?.parentProjectHash === 'string' && rec.parentProjectHash) return rec.parentProjectHash;
  return typeof rec?.projectHash === 'string' ? rec.projectHash : '';
}

/** r366: 跨 Worktree 统一辅助——判断支线是否归属指定母会话（可选限定母 projectHash）。 */
export function isBranchOfParent(rec, parentSessionId, parentProjectHash = null) {
  if (!rec || typeof parentSessionId !== 'string' || !parentSessionId) return false;
  if (String(rec.parentSessionId || '').toLowerCase() !== parentSessionId.toLowerCase()) return false;
  if (parentProjectHash && resolveParentProjectHash(rec) !== parentProjectHash) return false;
  return true;
}

/** 严格公开投影白名单：仅导出对外契约字段，剔除内部幂等/冷却/缺失清理记账字段。 */
export function publicBranchMeta(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const projectHash = resolveBranchProjectHash(rec);
  const parentProjectHash = resolveParentProjectHash(rec);
  return {
    sessionId: rec.sessionId,
    parentSessionId: rec.parentSessionId,
    forkedFromSessionId: rec.forkedFromSessionId,
    projectHash,
    parentProjectHash,
    forkedAtUuid: rec.forkedAtUuid ?? null,
    parentPermissionMode: rec.parentPermissionMode || 'default',
    maxPermissionClass: rec.maxPermissionClass === 'permissive' ? 'permissive' : 'guarded',
    notifyParent: rec.notifyParent === true,
    noTools: rec.noTools === true,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    lastNotifyStatus: cleanNotifyStatus(rec.lastNotifyStatus),
  };
}

/**
 * 标题校验与清洗（严格顺序）：
 * 1. null / undefined 视作省略（title: null，回退默认命名）；
 * 2. 非字符串或原始码点长度 > 200 立即返回 { ok: false }（路由返 400）；
 * 3. 清洗控制字符与行/段分隔符后 trim()，空串回退 title: null。
 */
export function sanitizeBranchTitle(raw) {
  if (raw === undefined || raw === null) return { ok: true, title: null };
  if (typeof raw !== 'string') return { ok: false, title: null };
  let cpCount = 0;
  for (const _ of raw) { // eslint-disable-line no-unused-vars
    cpCount += 1;
    if (cpCount > 200) return { ok: false, title: null };
  }
  const cleaned = raw.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  return { ok: true, title: cleaned || null };
}

function getHomeMap(store, homeKey) {
  let m = store.get(homeKey);
  if (!m) {
    m = new Map();
    store.set(homeKey, m);
  }
  return m;
}

function recordResidentMode(sessionId, mode) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) return;
  if (typeof mode !== 'string' || !permissionClass(mode)) return;
  const key = sessionId.toLowerCase();
  residentConfirmedModeBySid.delete(key);
  if (residentConfirmedModeBySid.size >= RESIDENT_MODE_MAX) {
    const oldest = residentConfirmedModeBySid.keys().next().value;
    if (oldest !== undefined) residentConfirmedModeBySid.delete(oldest);
  }
  residentConfirmedModeBySid.set(key, mode);
}

/** r345 R6: 不依赖 xsEnabled 的常驻权威档位（chat 活槽/确认切档 > 常驻 turnStart/modeChange 记录）。 */
export function getResidentAuthoritativeMode(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) return null;
  return getConfirmedSessionMode(sessionId) ?? residentConfirmedModeBySid.get(sessionId.toLowerCase()) ?? null;
}

export function setPendingNotifyStatus(sessionId, status, token, homeKey = currentHomeKey()) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) return;
  const cleaned = cleanNotifyStatus(status);
  if (!cleaned) return;
  const map = getHomeMap(pendingNotifyStatusByHome, homeKey);
  map.set(sessionId.toLowerCase(), { token, status: cleaned });
}

export function clearPendingNotifyStatus(sessionId, token, homeKey = currentHomeKey()) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) return;
  const map = pendingNotifyStatusByHome.get(homeKey);
  if (!map) return;
  const key = sessionId.toLowerCase();
  if (map.get(key)?.token === token) map.delete(key);
  if (map.size === 0) pendingNotifyStatusByHome.delete(homeKey);
}

function applyBarrierToRecord(rec, homeKey = currentHomeKey()) {
  if (!rec) return null;
  const sid = typeof rec.sessionId === 'string' ? rec.sessionId.toLowerCase() : '';
  const pid = typeof rec.parentSessionId === 'string' ? rec.parentSessionId.toLowerCase() : '';
  const brBarriers = tightenedBranchBarrierByHome.get(homeKey);
  const parentPending = pendingTightenByParentByHome.get(homeKey);
  const brMode = sid ? brBarriers?.get(sid) : undefined;
  const pEntry = pid ? parentPending?.get(pid) : undefined;
  const pAuthMode = pid ? getResidentAuthoritativeMode(pid) : null;
  const tightMode = brMode
    || (pEntry && pEntry.count > 0 ? pEntry.mode : null)
    || (pAuthMode && permissionClass(pAuthMode) === 'guarded' ? pAuthMode : null);
  const pendingNotify = sid ? pendingNotifyStatusByHome.get(homeKey)?.get(sid)?.status : null;
  const out = {
    ...rec,
    lastNotifyStatus: pendingNotify ? { ...pendingNotify } : (rec.lastNotifyStatus ? { ...rec.lastNotifyStatus } : null),
  };
  if (tightMode) {
    out.maxPermissionClass = 'guarded';
    if (permissionClass(out.parentPermissionMode) === 'permissive') {
      out.parentPermissionMode = tightMode;
    }
  }
  return out;
}

/** 权限上限校验：非放任档（guarded）支线（含同步收紧内存屏障与父会话常驻权威档位）禁止提升至放任档（permissive）。 */
export function checkBranchPermissionCeiling(branch, effectiveMode) {
  if (!branch) return { ok: true };
  if (permissionClass(effectiveMode) !== 'permissive') return { ok: true };
  const effectiveBranch = applyBarrierToRecord(branch);
  if (effectiveBranch?.maxPermissionClass === 'guarded') {
    return {
      ok: false,
      status: 403,
      code: 'SIDE_BRANCH_PERMISSION_EXCEEDED',
      error: '支线会话的权限档位不能超越所属主会话的权限类别',
    };
  }
  return { ok: true };
}

/**
 * 防套娃单层扁平上溯并检测环路：
 * 返回 { rootId, hops, cycle, chain }（全部小写）。
 */
export function resolveRootParent(sourceSid, branchesMap) {
  const start = String(sourceSid || '').toLowerCase();
  if (!start) return { rootId: '', hops: 0, cycle: false, chain: [] };
  const visited = new Set([start]);
  const chain = [start];
  let cur = start;
  let hops = 0;
  while (branchesMap && Object.prototype.hasOwnProperty.call(branchesMap, cur)) {
    const rec = branchesMap[cur];
    const nextParent = typeof rec?.parentSessionId === 'string' ? rec.parentSessionId.toLowerCase() : '';
    if (!nextParent) break;
    if (visited.has(nextParent)) {
      return { rootId: cur, hops, cycle: true, chain };
    }
    visited.add(nextParent);
    chain.push(nextParent);
    cur = nextParent;
    hops += 1;
  }
  return { rootId: cur, hops, cycle: false, chain };
}

const SUMMARY_INVISIBLE = '\\u00ad\\u034f\\u0600-\\u0605\\u061c\\u06dd\\u070f\\u0890\\u0891\\u08e2\\u115f\\u1160\\u17b4\\u17b5'
  + '\\u180b-\\u180f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff0-\\ufffb'
  + '\\u{110bd}\\u{110cd}\\u{13430}-\\u{1343f}\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{16fe4}\\u{e0000}-\\u{e0fff}'
  + '\\u0300-\\u0344\\u0346-\\u036f\\u0483-\\u0489\\u0591-\\u05bd\\u05bf\\u05c1\\u05c2\\u05c4\\u05c5\\u05c7\\u0610-\\u061a'
  + '\\u064b-\\u065f\\u0670\\u06d6-\\u06dc\\u06df-\\u06e4\\u06e7\\u06e8\\u06ea-\\u06ed\\u1ab0-\\u1aff\\u1dc0-\\u1dff\\u20d0-\\u20ff'
  + '\\u3099\\u309a\\ufe20-\\ufe2f\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f\\u2028\\u2029';
const SUMMARY_FILL = `[\\s${SUMMARY_INVISIBLE}\\p{Cf}\\p{M}]*`;
// 固定汉字锚点（锚点字符与 SUMMARY_FILL 互斥），避免前置类小于号 + 贪婪空白造成的 O(n^2) ReDoS 回溯。
const SUMMARY_TAG_NAME_RE = new RegExp(
  `支${SUMMARY_FILL}线${SUMMARY_FILL}对${SUMMARY_FILL}话`,
  'gu',
);
const SUMMARY_LT_CPS = new Set([0x003c, 0xff1c, 0xfe64, 0x2329, 0x27e8, 0x3008, 0x2039, 0x02c2, 0x1438, 0x276c, 0x276e, 0x2770, 0x29fc, 0x226e, 0x227a, 0x22d6]);
const SUMMARY_GT_CPS = new Set([0x003e, 0xff1e, 0xfe65, 0x232a, 0x27e9, 0x3009, 0x203a, 0x02c3, 0x1433, 0x276d, 0x276f, 0x2771, 0x29fd, 0x226f, 0x227b, 0x22d7]);

const isAsciiWordCp = (cp) => (
  (cp >= 0x41 && cp <= 0x5a)
  || (cp >= 0x61 && cp <= 0x7a)
  || (cp >= 0x30 && cp <= 0x39)
  || cp === 0x5f
  || cp === 0x2d
  || cp === 0x017f
  || cp === 0x212a
);

const safeErrorCode = (e) => String(e?.cause?.code || e?.code || e?.name || 'ERR');

/**
 * 线性 O(n) 单次扫描中和支线转写中的 `<支线对话>` 与 `</支线对话>` 及其空白/全角/同形/零宽/格式字符变体（严格幂等）。
 * 维护单调推进的 cursor 与 lastLtEnd，每个码点最多检查一次，彻底消除 ReDoS。
 */
export function neutralizeSummaryTranscript(text) {
  const src = String(text ?? '');
  if (!src) return '';
  const insertAfter = new Set();
  let cursor = 0;
  let lastLtEnd = -1;

  for (const m of src.matchAll(SUMMARY_TAG_NAME_RE)) {
    const nameStart = m.index;
    while (cursor < nameStart) {
      const cp = src.codePointAt(cursor);
      const step = cp > 0xffff ? 2 : 1;
      if (SUMMARY_LT_CPS.has(cp)) {
        lastLtEnd = cursor + step;
      } else if (SUMMARY_GT_CPS.has(cp) || isAsciiWordCp(cp)) {
        lastLtEnd = -1;
      }
      cursor += step;
    }
    if (lastLtEnd >= 0 && src[lastLtEnd] !== '\\') {
      insertAfter.add(lastLtEnd);
    }
    cursor = nameStart + m[0].length;
  }

  if (insertAfter.size === 0) return src;
  const cuts = [...insertAfter].sort((a, b) => a - b);
  let out = '';
  let from = 0;
  for (const at of cuts) {
    out += `${src.slice(from, at)}\\`;
    from = at;
  }
  return out + src.slice(from);
}

const isConvRecord = (r) => (
  Boolean(r)
  && (r.type === 'user' || r.type === 'assistant')
  && r.isSidechain !== true
  && r.isMeta !== true
  && !r.teamName
);

/**
 * 统一前缀平衡安全截断扫描算法：
 * 1. 沿活跃叶节点的 parentUuid/logicalParentUuid 构建唯一活跃消息链 chain（跳过废弃旧分支与侧链）；
 * 2. 若传 explicitUpToUuid：全文件缺失返 ANCHOR_NOT_FOUND，不在活跃链返 FORK_ANCHOR_OFF_BRANCH；
 * 3. 从 0..limitIdx 维护未闭合 tool_use 集合 openToolUses，记录最靠后满足 openToolUses.size === 0 的可分叉节点；
 * 4. 末端闭合则精确采用（未传锚点走整份，传了走 exactCutoff:true）；未闭合则回退至 lastBalancedUuid（exactCutoff:true, trimmedInFlightTurn:true）。
 */
export function findSafeBranchAnchor(records, explicitUpToUuid = null) {
  const list = Array.isArray(records) ? records.filter((r) => r && typeof r === 'object' && !Array.isArray(r)) : [];
  if (list.length === 0) return { ok: false, errorCode: 'SESSION_EMPTY' };

  const byUuid = new Map();
  const byUuidLower = new Map();
  let activeLeaf = null;

  for (const r of list) {
    if (typeof r.uuid === 'string' && r.uuid) {
      if (!byUuid.has(r.uuid)) byUuid.set(r.uuid, r);
      const low = r.uuid.toLowerCase();
      if (!byUuidLower.has(low)) byUuidLower.set(low, r);
    }
    if (isConvRecord(r) && typeof r.uuid === 'string' && r.uuid) {
      activeLeaf = r;
    }
  }

  if (!activeLeaf) return { ok: false, errorCode: 'SESSION_EMPTY' };

  // 沿活跃叶节点向上回溯唯一活跃链（支持 compact_boundary 的 logicalParentUuid）
  const revChain = [];
  const seen = new Set();
  for (let cur = activeLeaf; cur && typeof cur.uuid === 'string' && !seen.has(cur.uuid); ) {
    seen.add(cur.uuid);
    revChain.push(cur);
    const nextId = typeof cur.parentUuid === 'string' && cur.parentUuid
      ? cur.parentUuid
      : (typeof cur.logicalParentUuid === 'string' && cur.logicalParentUuid ? cur.logicalParentUuid : null);
    if (!nextId) break;
    cur = byUuid.get(nextId) || byUuidLower.get(nextId.toLowerCase()) || null;
  }
  const chain = revChain.reverse();

  let limitIdx = chain.length - 1;
  if (explicitUpToUuid !== null && explicitUpToUuid !== undefined) {
    const targetRaw = String(explicitUpToUuid);
    const targetLow = targetRaw.toLowerCase();
    const targetRec = byUuid.get(targetRaw) || byUuidLower.get(targetLow) || null;
    if (!targetRec) {
      return { ok: false, errorCode: 'ANCHOR_NOT_FOUND' };
    }
    const idx = chain.findIndex((r) => typeof r.uuid === 'string' && r.uuid.toLowerCase() === targetLow);
    if (idx < 0) {
      return { ok: false, errorCode: 'FORK_ANCHOR_OFF_BRANCH' };
    }
    limitIdx = idx;
  }

  const openToolUses = new Set();
  let lastBalancedUuid = null;
  let hasConvMessage = false;

  for (let i = 0; i <= limitIdx; i += 1) {
    const r = chain[i];
    if (r.type === 'assistant') {
      hasConvMessage = true;
      const content = r.message?.content;
      if (Array.isArray(content)) {
        for (const blk of content) {
          if (blk && blk.type === 'tool_use' && typeof blk.id === 'string' && blk.id) {
            openToolUses.add(blk.id);
          }
        }
      }
    } else if (r.type === 'user') {
      hasConvMessage = true;
      const content = r.message?.content;
      if (Array.isArray(content)) {
        for (const blk of content) {
          if (blk && blk.type === 'tool_result' && typeof blk.tool_use_id === 'string' && blk.tool_use_id) {
            openToolUses.delete(blk.tool_use_id);
          }
        }
      }
    }
    if (openToolUses.size === 0 && hasConvMessage && FORKABLE_TYPES.has(r.type) && typeof r.uuid === 'string' && r.uuid) {
      lastBalancedUuid = r.uuid;
    }
  }

  if (!hasConvMessage) return { ok: false, errorCode: 'SESSION_EMPTY' };

  if (openToolUses.size === 0) {
    const leafUuid = chain[limitIdx]?.uuid ?? null;
    if (explicitUpToUuid !== null && explicitUpToUuid !== undefined) {
      return {
        ok: true,
        upToUuid: leafUuid,
        anchorUuid: leafUuid,
        exactCutoff: true,
        trimmedInFlightTurn: false,
      };
    }
    return {
      ok: true,
      upToUuid: null,
      anchorUuid: leafUuid,
      exactCutoff: false,
      trimmedInFlightTurn: false,
    };
  }

  if (!lastBalancedUuid) {
    return { ok: false, errorCode: 'SESSION_EMPTY' };
  }
  return {
    ok: true,
    upToUuid: lastBalancedUuid,
    anchorUuid: lastBalancedUuid,
    exactCutoff: true,
    trimmedInFlightTurn: true,
  };
}

/**
 * 槽已回收时的回退提取：仅在最后一条真实用户输入记录（isRealUserQuestion）之后提取末条助手文本，
 * 若无有效文本则返回空串，绝不跨回合捞取上一轮旧助手回复。
 */
export function extractLastTurnAssistantTextFromRecords(records, maxBytes = REPORT_MAX_BYTES) {
  const list = Array.isArray(records) ? records.filter((r) => r && typeof r === 'object') : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (isRealUserQuestion(list[i]) && list[i].isSidechain !== true) {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) return '';
  for (let i = list.length - 1; i > lastUserIdx; i -= 1) {
    const r = list[i];
    if (r.type !== 'assistant' || r.isSidechain === true) continue;
    const content = r.message?.content;
    let text = '';
    if (typeof content === 'string') {
      text = content.trim();
    } else if (Array.isArray(content)) {
      text = content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim())
        .map((b) => b.text)
        .join('\n')
        .trim();
    }
    if (text) return truncateUtf8ByCodePoints(text, maxBytes);
  }
  return '';
}

export function truncateUtf8ByCodePoints(text, maxBytes) {
  const s = String(text ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let bytes = 0;
  let out = '';
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

/** 确保 ~/.claude-gui/empty-mcp.json（0600 静态空 MCP 配置文件）存在，返回绝对路径。 */
export async function ensureEmptyMcpConfigFile() {
  const homeKey = currentHomeKey();
  const target = path.join(guiDataDir(homeKey), 'empty-mcp.json');
  const expected = '{"mcpServers":{}}\n';
  try {
    const cur = await readFile(target, 'utf8');
    if (cur === expected) return target;
  } catch { /* 不存在或需重建 */ }
  await atomicWriteText(target, expected, { mode: 0o600, dirMode: 0o700 });
  return target;
}

async function cleanupOldCorruptBackups(dir) {
  let names;
  try { names = await readdir(dir); } catch { return; }
  const cutoff = Date.now() - CORRUPT_RETENTION_MS;
  for (const name of names) {
    if (!name.startsWith('side-branches.json.corrupt-')) continue;
    const full = path.join(dir, name);
    try {
      const st = await lstat(full);
      if (st.isFile() && st.mtimeMs < cutoff) await unlink(full);
    } catch { /* best-effort */ }
  }
}

async function persistBranchesUnlocked(branches, homeKey) {
  const filePath = storeFilePath(homeKey);
  const plain = {};
  for (const k of Object.keys(branches)) {
    if (POISON_KEYS.has(k)) continue;
    plain[k] = branches[k];
  }
  try {
    await atomicWriteJson(filePath, { version: STORE_VERSION, branches: plain }, { mode: 0o600, dirMode: 0o700 });
  } catch (err) {
    throw new SideBranchStorageError('支线元数据写入失败', err);
  }
}

function parseBranchesJsonStrict(rawText) {
  const cleaned = rawText.replace(/^\uFEFF/, '');
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('root is not object');
  }
  if (parsed.branches !== undefined && (!parsed.branches || typeof parsed.branches !== 'object' || Array.isArray(parsed.branches))) {
    throw new SyntaxError('branches field is not object');
  }
  const map = Object.create(null);
  const rawBranches = parsed.branches || {};
  for (const key of Object.keys(rawBranches)) {
    if (POISON_KEYS.has(key)) continue;
    const norm = normalizeStoredRecord(key, rawBranches[key]);
    if (norm) map[norm.sessionId] = norm;
  }
  return map;
}

async function quarantineCorruptFile(filePath, rawBuf) {
  const dir = path.dirname(filePath);
  const backupPath = path.join(dir, `side-branches.json.corrupt-${Date.now()}`);
  let quarantined = false;
  try {
    await rename(filePath, backupPath);
    quarantined = true;
  } catch {
    try {
      const payload = Buffer.isBuffer(rawBuf) ? rawBuf : await readFile(filePath).catch(() => Buffer.from(String(rawBuf ?? ''), 'utf8'));
      await atomicWriteText(backupPath, payload, { mode: 0o600, dirMode: 0o700 });
      quarantined = true;
    } catch (e) {
      console.warn(`[side-branches] 损坏文件隔离失败 code=${e?.code || e?.name || 'ERR'}`);
    }
  }
  if (quarantined && process.platform !== 'win32') {
    await chmod(backupPath, 0o600).catch(() => {});
  }
  return quarantined ? backupPath : null;
}

async function loadUnlocked(homeKey) {
  const entry = getCacheEntry(homeKey);
  if (entry.loaded) return entry;

  const dir = guiDataDir(homeKey);
  const filePath = storeFilePath(homeKey);
  await cleanupOldCorruptBackups(dir).catch(() => {});

  let rawBuf;
  try {
    rawBuf = await readFile(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      entry.branches = Object.create(null);
      entry.loaded = true;
      return entry;
    }
    throw new SideBranchStorageError('支线元数据读取失败', err);
  }

  try {
    entry.branches = parseBranchesJsonStrict(rawBuf.toString('utf8'));
    entry.loaded = true;
    return entry;
  } catch {
    // 锁内 100ms 二次重读确认，避免瞬时外部半写误判
    await sleep(100);
    let secondBuf;
    try {
      secondBuf = await readFile(filePath);
    } catch (err2) {
      if (err2?.code === 'ENOENT') {
        entry.branches = Object.create(null);
        entry.loaded = true;
        return entry;
      }
      throw new SideBranchStorageError('支线元数据二次读取失败', err2);
    }
    try {
      entry.branches = parseBranchesJsonStrict(secondBuf.toString('utf8'));
      entry.loaded = true;
      return entry;
    } catch {
      const quarantined = await quarantineCorruptFile(filePath, secondBuf);
      if (!quarantined) {
        throw new SideBranchStorageError('损坏的支线元数据隔离失败，已中止重建以保护现场');
      }
      const empty = Object.create(null);
      await persistBranchesUnlocked(empty, homeKey);
      entry.branches = empty;
      entry.loaded = true;
      console.warn('[side-branches] 检测到损坏的持久化文件，已按 0600 隔离留存并重建空表');
      return entry;
    }
  }
}

/** 启动预热加载（可指定 swallowReadError: true 避免不可读文件阻断服务启动）。 */
export async function loadSideBranches({ swallowReadError = false } = {}) {
  const homeKey = currentHomeKey();
  try {
    return await withSideBranchesQueue(() => loadUnlocked(homeKey), homeKey);
  } catch (err) {
    if (swallowReadError) {
      console.warn(`[side-branches] 启动预热读取失败（将在请求时重试，绝不覆写原文件）: ${safeErrorCode(err)}`);
      return null;
    }
    throw err;
  }
}

/** 业务路径兜底加载：已加载时零磁盘 I/O，未加载时进串行队列加载；不可读时抛 500 STORAGE_WRITE_FAILED。 */
export async function ensureSideBranchesLoaded() {
  const homeKey = currentHomeKey();
  const entry = getCacheEntry(homeKey);
  if (entry.loaded) return entry;
  return withSideBranchesQueue(() => loadUnlocked(homeKey), homeKey);
}

/** 当前 HOME 支线缓存是否已加载完成。 */
export function isSideBranchesLoadedSync() {
  const entry = cacheByHome.get(currentHomeKey());
  return Boolean(entry && entry.loaded);
}

/** 同步读取当前 HOME 内存缓存的单条支线快照（未加载时抛 SideBranchStorageError 保证 Fail-Closed）。 */
export function getSideBranchSync(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) return null;
  const homeKey = currentHomeKey();
  const entry = cacheByHome.get(homeKey);
  if (!entry || !entry.loaded) {
    throw new SideBranchStorageError('支线元数据尚未就绪');
  }
  const rec = entry.branches[sessionId.toLowerCase()];
  return rec ? applyBarrierToRecord(rec, homeKey) : null;
}

/** 同步热路径判定（供 session-reader listSessions 零 I/O 豁免 < 3 行过滤）。 */
export function hasSideBranchSync(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const entry = cacheByHome.get(currentHomeKey());
  if (!entry || !entry.loaded) return false;
  return Object.prototype.hasOwnProperty.call(entry.branches, sessionId.toLowerCase());
}

/** 同步读取当前 HOME 缓存的指定父会话已登记支线数（须在 ensureSideBranchesLoaded 之后调用）。 */
export function countBranchesForParentSync(parentSessionId) {
  const pid = String(parentSessionId || '').toLowerCase();
  const entry = getCacheEntry(currentHomeKey());
  let count = 0;
  for (const k of Object.keys(entry.branches)) {
    if (entry.branches[k]?.parentSessionId === pid) count += 1;
  }
  return count;
}

/** 同步读取当前 HOME 缓存的全机已登记支线总数（须在 ensureSideBranchesLoaded 之后调用）。 */
export function totalBranchCountSync() {
  const entry = getCacheEntry(currentHomeKey());
  return Object.keys(entry.branches).length;
}

/** 同步获取内存只读快照（须在 ensureSideBranchesLoaded 之后调用）。 */
export function getBranchesSnapshotSync() {
  const entry = getCacheEntry(currentHomeKey());
  return entry.branches;
}

export async function getSideBranchAsync(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) return null;
  const homeKey = currentHomeKey();
  const entry = await ensureSideBranchesLoaded();
  const rec = entry.branches[sessionId.toLowerCase()];
  return rec ? applyBarrierToRecord(rec, homeKey) : null;
}

export async function listSideBranches({ projectHash = null, parentSessionId = null } = {}) {
  const homeKey = currentHomeKey();
  const entry = await ensureSideBranchesLoaded();
  const targetParent = parentSessionId ? String(parentSessionId).toLowerCase() : null;
  const out = {};
  for (const sid of Object.keys(entry.branches)) {
    const rec = entry.branches[sid];
    if (!rec) continue;
    if (projectHash && resolveBranchProjectHash(rec) !== projectHash && resolveParentProjectHash(rec) !== projectHash) continue;
    if (targetParent && !isBranchOfParent(rec, targetParent)) continue;
    out[sid] = publicBranchMeta(applyBarrierToRecord(rec, homeKey));
  }
  return out;
}

export async function registerSideBranch(record, { prepare } = {}) {
  const homeKey = currentHomeKey();
  const outcome = await withSideBranchesQueue(async () => {
    const entry = await loadUnlocked(homeKey);
    let candidate = record;
    if (typeof prepare === 'function') {
      const prep = await prepare({
        draft: { ...record },
        branches: entry.branches,
        pendingTightenByParent: pendingTightenByParentByHome.get(homeKey) || null,
        tightenedBranchBarriers: tightenedBranchBarrierByHome.get(homeKey) || null,
      });
      if (prep?.reject) {
        return {
          rejected: true,
          status: prep.status || 500,
          code: prep.code || 'STORAGE_WRITE_FAILED',
          error: prep.error || '支线元数据校验未通过',
          clientGone: prep.clientGone === true,
        };
      }
      if (prep?.patch && typeof prep.patch === 'object') {
        candidate = { ...record, ...prep.patch };
      }
    }
    const norm = normalizeStoredRecord(candidate?.sessionId, candidate);
    if (!norm) throw new Error('invalid side branch record');
    const nextBranches = Object.assign(Object.create(null), entry.branches);
    nextBranches[norm.sessionId] = norm;
    await persistBranchesUnlocked(nextBranches, homeKey);
    entry.branches = nextBranches;
    return { rejected: false, norm };
  }, homeKey);
  if (outcome?.rejected) return outcome;
  const pub = publicBranchMeta(outcome.norm);
  broadcast({ type: 'side-branches:delta', op: 'upsert', branch: pub });
  return pub;
}

export async function updateSideBranch(sessionId, mutatorOrPatch, { broadcastDelta = true } = {}) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) return null;
  const sid = sessionId.toLowerCase();
  const homeKey = currentHomeKey();
  const updated = await withSideBranchesQueue(async () => {
    const entry = await loadUnlocked(homeKey);
    const cur = entry.branches[sid];
    if (!cur) return null;
    const draft = { ...cur, lastNotifyStatus: cur.lastNotifyStatus ? { ...cur.lastNotifyStatus } : null };
    if (typeof mutatorOrPatch === 'function') {
      const res = mutatorOrPatch(draft);
      if (res === false) return { unchanged: true, rec: cur };
    } else if (mutatorOrPatch && typeof mutatorOrPatch === 'object') {
      if (typeof mutatorOrPatch.notifyParent === 'boolean') draft.notifyParent = mutatorOrPatch.notifyParent;
      if (typeof mutatorOrPatch.noTools === 'boolean') draft.noTools = mutatorOrPatch.noTools;
      if (typeof mutatorOrPatch.parentPermissionMode === 'string') draft.parentPermissionMode = mutatorOrPatch.parentPermissionMode;
      if (mutatorOrPatch.maxPermissionClass === 'guarded' || mutatorOrPatch.maxPermissionClass === 'permissive') {
        draft.maxPermissionClass = mutatorOrPatch.maxPermissionClass;
      }
      if ('lastNotifyStatus' in mutatorOrPatch) draft.lastNotifyStatus = cleanNotifyStatus(mutatorOrPatch.lastNotifyStatus);
      if ('lastNotifiedTurnKey' in mutatorOrPatch) draft.lastNotifiedTurnKey = mutatorOrPatch.lastNotifiedTurnKey;
      if ('lastNotifiedAt' in mutatorOrPatch) draft.lastNotifiedAt = mutatorOrPatch.lastNotifiedAt;
      if ('missingSince' in mutatorOrPatch) draft.missingSince = mutatorOrPatch.missingSince;
    }
    draft.updatedAt = new Date().toISOString();
    const norm = normalizeStoredRecord(sid, draft);
    const nextBranches = Object.assign(Object.create(null), entry.branches);
    nextBranches[sid] = norm;
    await persistBranchesUnlocked(nextBranches, homeKey);
    entry.branches = nextBranches;
    if (cur.notifyParent !== true && norm.notifyParent === true) {
      notifyEnabledAtBySid.set(sid, Date.now());
    } else if (norm.notifyParent !== true) {
      notifyEnabledAtBySid.delete(sid);
    }
    return { unchanged: false, rec: norm };
  }, homeKey);

  if (!updated) return null;
  const pub = publicBranchMeta(applyBarrierToRecord(updated.rec, homeKey));
  if (!updated.unchanged && broadcastDelta) {
    broadcast({ type: 'side-branches:delta', op: 'upsert', branch: pub });
  }
  return pub;
}

export async function removeSideBranch(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) return false;
  const sid = sessionId.toLowerCase();
  const homeKey = currentHomeKey();
  const removed = await withSideBranchesQueue(async () => {
    const entry = await loadUnlocked(homeKey);
    if (!Object.prototype.hasOwnProperty.call(entry.branches, sid)) return false;
    const nextBranches = Object.assign(Object.create(null), entry.branches);
    delete nextBranches[sid];
    await persistBranchesUnlocked(nextBranches, homeKey);
    entry.branches = nextBranches;
    return true;
  }, homeKey);
  if (removed) {
    notifyEnabledAtBySid.delete(sid);
    broadcast({ type: 'side-branches:delta', op: 'remove', sessionId: sid });
  }
  return removed;
}

/**
 * r365: 将指定支线升格为独立主会话（单向锁序 withSideBranchesQueue -> withPrefsQueue）：
 * 1. 锁内校验存在、projectHash 一致与 probeFile 逐级路径探测；
 * 2. 若原 maxPermissionClass === 'guarded'，单次 updatePrefs(..., { rebuildCorrupt: false }) 原子固化受限档位（失败中止返 500）；
 * 3. 写 side-branches.json 移除映射（失败不污染内存屏障）；
 * 4. 仅清理该 sid 的收紧屏障与 notifyEnabledAtBySid；
 * 5. 锁外严格按先后顺序广播：先 session-sync（若固化），再 side-branches:delta { op: 'remove', sessionId }。
 */
export async function promoteSideBranch(sessionId, {
  projectHash,
  probeFile,
  persistGuardedMode = null,
} = {}) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) {
    return { ok: false, status: 400, code: 'SIDE_BRANCH_INVALID_INPUT', error: 'sessionId 必须为合法会话 UUID' };
  }
  if (typeof projectHash !== 'string' || !PROJECT_HASH_RE.test(projectHash)) {
    return { ok: false, status: 400, code: 'SIDE_BRANCH_INVALID_INPUT', error: 'projectHash 参数格式不合法' };
  }

  const sid = sessionId.toLowerCase();
  const homeKey = currentHomeKey();

  const defaultPersistGuardedMode = async (targetSid, fallbackGuardedMode) => {
    let synced = null;
    await updatePrefs((p) => {
      const maps = normalizeSessionSync(p.sessionSync);
      let curVal = maps.permissionModes[targetSid];
      let curKey = targetSid;
      if (curVal === undefined) {
        for (const k of Object.keys(maps.permissionModes)) {
          if (k.toLowerCase() === targetSid) {
            curVal = maps.permissionModes[k];
            curKey = k;
            break;
          }
        }
      }
      if (typeof curVal !== 'string' || !curVal || permissionClass(curVal) !== 'guarded') {
        if (curKey !== targetSid) delete maps.permissionModes[curKey];
        maps.permissionModes[targetSid] = fallbackGuardedMode;
        p.sessionSync = maps;
      } else if (curKey !== targetSid) {
        delete maps.permissionModes[curKey];
        maps.permissionModes[targetSid] = curVal;
        p.sessionSync = maps;
      }
      synced = maps;
    }, { rebuildCorrupt: false });
    return synced;
  };

  let outcome;
  try {
    outcome = await withSideBranchesQueue(async () => {
      const entry = await loadUnlocked(homeKey);
      const rawCur = entry.branches[sid];
      if (!rawCur) {
        return { ok: false, status: 404, code: 'SIDE_BRANCH_NOT_FOUND', error: '目标支线会话不存在或已升格' };
      }
      const cur = applyBarrierToRecord(rawCur, homeKey);
      if (cur.projectHash !== projectHash) {
        return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: '目标支线会话与工作区不匹配' };
      }

      const probe = typeof probeFile === 'function'
        ? await probeFile(sid, projectHash)
        : { status: 'enoent' };
      if (probe?.status === 'io-error') {
        return { ok: false, status: 500, code: 'STORAGE_WRITE_FAILED', error: '检查支线会话文件状态失败' };
      }
      if (probe?.status !== 'exists') {
        return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: '支线会话文件不存在或不可访问' };
      }

      let syncedSessionSync = null;
      if (cur.maxPermissionClass === 'guarded') {
        const fallbackGuardedMode = permissionClass(cur.parentPermissionMode) === 'guarded'
          ? cur.parentPermissionMode
          : 'default';
        try {
          const persister = typeof persistGuardedMode === 'function'
            ? persistGuardedMode
            : defaultPersistGuardedMode;
          syncedSessionSync = await persister(sid, fallbackGuardedMode, cur) || null;
        } catch (err) {
          console.warn(`[side-branches] 升格前固化受限权限失败 sid=${sid.slice(0, 12)}: ${safeErrorCode(err)}`);
          return { ok: false, status: 500, code: 'STORAGE_WRITE_FAILED', error: '固化受限权限配置失败，已中止升格' };
        }
      }

      const nextBranches = Object.assign(Object.create(null), entry.branches);
      delete nextBranches[sid];
      await persistBranchesUnlocked(nextBranches, homeKey);
      entry.branches = nextBranches;

      tightenedBranchBarrierByHome.get(homeKey)?.delete(sid);
      notifyEnabledAtBySid.delete(sid);

      return {
        ok: true,
        sessionId: sid,
        previousParentSessionId: cur.parentSessionId,
        previousNoTools: cur.noTools === true,
        syncedSessionSync,
      };
    }, homeKey);
  } catch (err) {
    return {
      ok: false,
      status: 500,
      code: err instanceof SideBranchStorageError ? err.code : 'STORAGE_WRITE_FAILED',
      error: '支线升格写入失败',
    };
  }

  if (!outcome?.ok) return outcome;
  if (outcome.syncedSessionSync) {
    broadcast({ type: 'session-sync', ...outcome.syncedSessionSync });
  }
  broadcast({ type: 'side-branches:delta', op: 'remove', sessionId: outcome.sessionId });
  return outcome;
}

/**
 * 统一解绑语义：彻底移除全部 parentSessionId === parentSid 的映射条目（支线历史 .jsonl 完好保留，升格为普通独立顶层会话），
 * 并广播 side-branches:delta detach 事件。支持 excludeSessionIds 跳过正在回滚的未提交子会话。
 */
export async function detachChildrenOf(parentSessionId, { excludeSessionIds = null } = {}) {
  if (typeof parentSessionId !== 'string' || !SESSION_UUID_RE.test(parentSessionId)) return [];
  const pid = parentSessionId.toLowerCase();
  const excludeSet = excludeSessionIds
    ? new Set([...excludeSessionIds].map((x) => String(x || '').toLowerCase()).filter(Boolean))
    : null;
  const homeKey = currentHomeKey();
  const detachedIds = await withSideBranchesQueue(async () => {
    const entry = await loadUnlocked(homeKey);
    const ids = [];
    for (const sid of Object.keys(entry.branches)) {
      if (excludeSet && excludeSet.has(sid)) continue;
      if (isBranchOfParent(entry.branches[sid], pid)) ids.push(sid);
    }
    if (ids.length === 0) return [];
    const nextBranches = Object.assign(Object.create(null), entry.branches);
    for (const sid of ids) delete nextBranches[sid];
    await persistBranchesUnlocked(nextBranches, homeKey);
    entry.branches = nextBranches;
    return ids;
  }, homeKey);
  if (detachedIds.length > 0) {
    for (const sid of detachedIds) notifyEnabledAtBySid.delete(sid);
    broadcast({ type: 'side-branches:delta', op: 'detach', parentSessionId: pid, detachedIds });
  }
  return detachedIds;
}

/** 后台惰性巡检：仅 ENOENT 记 missingSince，满 7 天清理，复现清零（并发 <= 3，>= 10 分钟限流）。 */
export async function sweepMissingSideBranches({ force = false } = {}) {
  const homeKey = currentHomeKey();
  const entry = getCacheEntry(homeKey);
  const now = Date.now();
  if (!force && now - entry.lastSweepAt < SWEEP_MIN_INTERVAL_MS) return;
  entry.lastSweepAt = now;

  let snapshot;
  try {
    await ensureSideBranchesLoaded();
    snapshot = Object.values(entry.branches).map((r) => ({
      sessionId: r.sessionId,
      projectHash: r.projectHash,
      missingSince: r.missingSince,
    }));
  } catch {
    return;
  }
  if (snapshot.length === 0) return;

  const projectsDir = path.join(homeKey, '.claude', 'projects');
  const results = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < snapshot.length) {
      const item = snapshot[cursor++];
      const projDir = path.join(projectsDir, item.projectHash);
      const file = path.join(projDir, `${item.sessionId}.jsonl`);
      try {
        const dirSt = await lstat(projDir);
        if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
          // 软链或非常规父目录绝不穿透探测，也不标记缺失或清除既有标记
          continue;
        }
        const st = await lstat(file);
        if (st.isSymbolicLink() || !st.isFile()) {
          // 软链或非常规文件绝不标记删除，也不清除既有缺失标记
          continue;
        }
        if (item.missingSince !== null) results.push({ sid: item.sessionId, op: 'clear' });
      } catch (e) {
        if (e?.code === 'ENOENT') {
          if (item.missingSince === null) {
            results.push({ sid: item.sessionId, op: 'mark', at: now });
          } else if (now - item.missingSince >= MISSING_RETENTION_MS) {
            results.push({ sid: item.sessionId, op: 'delete' });
          }
        }
        // EACCES / EBUSY 等非 ENOENT I/O 错误一律跳过，绝不标记缺失或删除映射
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, snapshot.length) }, worker));
  if (results.length === 0) return;

  const removedIds = [];
  await withSideBranchesQueue(async () => {
    const curEntry = await loadUnlocked(homeKey);
    const nextBranches = Object.assign(Object.create(null), curEntry.branches);
    let dirty = false;
    for (const r of results) {
      const cur = nextBranches[r.sid];
      if (!cur) continue;
      if (r.op === 'delete') {
        delete nextBranches[r.sid];
        removedIds.push(r.sid);
        dirty = true;
      } else if (r.op === 'mark' && cur.missingSince === null) {
        nextBranches[r.sid] = { ...cur, missingSince: r.at };
        dirty = true;
      } else if (r.op === 'clear' && cur.missingSince !== null) {
        nextBranches[r.sid] = { ...cur, missingSince: null };
        dirty = true;
      }
    }
    if (dirty) {
      await persistBranchesUnlocked(nextBranches, homeKey);
      curEntry.branches = nextBranches;
    }
  }, homeKey).catch(() => {});

  for (const sid of removedIds) {
    broadcast({ type: 'side-branches:delta', op: 'remove', sessionId: sid });
  }
}

async function hasArchivedSidecar(jsonlFile) {
  if (!jsonlFile) return false;
  try {
    const st = await lstat(`${jsonlFile}.archived`);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

async function resolveSessionDisplayTitle(sessionId, projectHash) {
  try {
    const prefs = await loadPrefs();
    const custom = prefs?.customTitles?.[sessionId] || prefs?.customTitles?.[sessionId.toLowerCase()];
    if (typeof custom === 'string' && custom.trim()) return custom.trim();
    const autoT = prefs?.autoTitles?.[sessionId] || prefs?.autoTitles?.[sessionId.toLowerCase()];
    if (typeof autoT === 'string' && autoT.trim()) return autoT.trim();
  } catch { /* 忽略 */ }
  try {
    const file = await findSessionFile(sessionId, { projectHash, strictProjectHash: true, rejectSymlink: true });
    if (file) {
      const t = await readSessionTitles(file);
      if (t.customTitle) return t.customTitle;
      if (t.aiTitle) return t.aiTitle;
    }
  } catch { /* 忽略 */ }
  return null;
}

// ── M3 运行时钩子：父会话收紧联动 + 回合完成跨会话自动汇报（9 重安全铁闸） ─────────

export async function onSideBranchModeChange({ sessionId, mode } = {}) {
  if (typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId)) return;
  const newClass = permissionClass(mode);
  if (!newClass) return;
  recordResidentMode(sessionId, mode);
  if (newClass !== 'guarded') return;

  const pid = sessionId.toLowerCase();
  const homeKey = currentHomeKey();

  // r345 R6: 零 await 同步阶段立即挂上内存收紧屏障，并立刻关闭/退休已知宽权限槽，阻断磁盘 I/O 窗口内越权竞态
  const parentPendingMap = getHomeMap(pendingTightenByParentByHome, homeKey);
  const prevPending = parentPendingMap.get(pid);
  parentPendingMap.set(pid, { count: (prevPending?.count || 0) + 1, mode });

  const brBarriers = getHomeMap(tightenedBranchBarrierByHome, homeKey);
  const cachedEntry = cacheByHome.get(homeKey);
  const syncBarrieredIds = [];
  if (cachedEntry?.loaded) {
    for (const sid of Object.keys(cachedEntry.branches)) {
      const rec = cachedEntry.branches[sid];
      if (!rec || rec.parentSessionId !== pid) continue;
      if (rec.maxPermissionClass === 'permissive' || rec.parentPermissionMode !== mode) {
        brBarriers.set(sid, mode);
        syncBarrieredIds.push(sid);
        try { closeIdleSessionSlots(rec.sessionId); } catch {}
        try { retireRunningPermissiveSlots(rec.sessionId); } catch {}
      }
    }
  }

  let tightenedChildren = [];
  let syncedMapsAfterTighten = null;
  let persistedOk = false;
  try {
    tightenedChildren = await withSideBranchesQueue(async () => {
      const entry = await loadUnlocked(homeKey);
      const changed = [];
      const nextBranches = Object.assign(Object.create(null), entry.branches);
      const nowIso = new Date().toISOString();
      for (const sid of Object.keys(nextBranches)) {
        const rec = nextBranches[sid];
        if (!rec || rec.parentSessionId !== pid) continue;
        if (rec.maxPermissionClass === 'permissive' || rec.parentPermissionMode !== mode) {
          brBarriers.set(sid, mode);
          const nextRec = {
            ...rec,
            parentPermissionMode: mode,
            maxPermissionClass: 'guarded',
            updatedAt: nowIso,
          };
          nextBranches[sid] = nextRec;
          changed.push(nextRec);
        }
      }
      if (changed.length > 0) {
        await persistBranchesUnlocked(nextBranches, homeKey);
        entry.branches = nextBranches;
        // r365: 单向锁序（withSideBranchesQueue -> withPrefsQueue）单次批量降写受影响支线 prefs，外层 try/catch 防阻断
        try {
          await updatePrefs((p) => {
            const maps = normalizeSessionSync(p.sessionSync);
            let dirty = false;
            for (const child of changed) {
              const cid = child.sessionId;
              let curVal = maps.permissionModes[cid];
              let curKey = cid;
              if (curVal === undefined) {
                for (const k of Object.keys(maps.permissionModes)) {
                  if (k.toLowerCase() === cid) {
                    curVal = maps.permissionModes[k];
                    curKey = k;
                    break;
                  }
                }
              }
              if (typeof curVal === 'string' && curVal && permissionClass(curVal) === 'permissive') {
                if (curKey !== cid) delete maps.permissionModes[curKey];
                maps.permissionModes[cid] = mode;
                dirty = true;
              }
            }
            if (dirty) {
              p.sessionSync = maps;
              syncedMapsAfterTighten = maps;
            }
          }, { rebuildCorrupt: false });
        } catch (prefErr) {
          console.warn(`[side-branches] 父会话收紧批量降写支线 prefs 失败: ${safeErrorCode(prefErr)}`);
        }
      }
      return changed;
    }, homeKey);
    persistedOk = true;
  } catch (e) {
    // 持久化失败时保留 tightenedBranchBarrier 保守收紧态，防止异常放开越权窗口
    console.warn(`[side-branches] 父会话收紧联动更新支线失败: ${safeErrorCode(e)}`);
    return;
  } finally {
    const curPending = parentPendingMap.get(pid);
    if (curPending) {
      if (curPending.count <= 1) parentPendingMap.delete(pid);
      else parentPendingMap.set(pid, { ...curPending, count: curPending.count - 1 });
    }
    if (persistedOk) {
      const curLoaded = cacheByHome.get(homeKey);
      for (const sid of syncBarrieredIds) {
        if (curLoaded?.branches?.[sid]?.maxPermissionClass === 'guarded') brBarriers.delete(sid);
      }
      for (const child of tightenedChildren) {
        if (curLoaded?.branches?.[child.sessionId]?.maxPermissionClass === 'guarded') brBarriers.delete(child.sessionId);
      }
    }
  }

  if (syncedMapsAfterTighten) {
    broadcast({ type: 'session-sync', ...syncedMapsAfterTighten });
  }
  for (const child of tightenedChildren) {
    try { closeIdleSessionSlots(child.sessionId); } catch {}
    try { retireRunningPermissiveSlots(child.sessionId); } catch {}
    broadcast({ type: 'side-branches:delta', op: 'upsert', branch: publicBranchMeta(child) });
  }
}

export function onSideBranchTurnStart(info) {
  const mode = info?.params?.guiMode;
  if (typeof info?.sessionId === 'string' && typeof mode === 'string' && permissionClass(mode)) {
    recordResidentMode(info.sessionId, mode);
    if (permissionClass(mode) === 'guarded') {
      return onSideBranchModeChange({ sessionId: info.sessionId, mode });
    }
  }
  return undefined;
}

export async function onSideBranchTurnEnd(info) {
  // 闸 4 & 闸 9：排除自动化回合，仅有效完成（completed）触发
  if (!info || info.tag?.automationRunId) return;
  if (info.outcome !== 'completed') return;
  if (typeof info.sessionId !== 'string' || !SESSION_UUID_RE.test(info.sessionId)) return;

  // 闸 4：幂等键构造（无可靠标识时保守跳过，杜绝 undefined:0 碰撞）
  const turnKey = info.runId
    ? `${info.runId}:${info.turnEpoch | 0}`
    : (info.pid && info.startedAt ? `pid:${info.pid}:${info.turnEpoch | 0}:${info.startedAt}` : null);
  if (!turnKey) return;

  const dedupKey = `${info.sessionId.toLowerCase()}|${turnKey}`;
  if (inFlightNotifyTurnKeys.has(dedupKey)) return;
  inFlightNotifyTurnKeys.add(dedupKey);

  try {
    let branch;
    try {
      branch = await getSideBranchAsync(info.sessionId);
    } catch {
      return;
    }
    if (!branch || branch.notifyParent !== true) return;
    if (branch.lastNotifiedTurnKey === turnKey) return;
    // 防追溯补发：若本回合 CLI 产出 result 时 notifyParent 仍为关、在 4s 空闲去抖窗口内才被开启，则跳过本回合，仅对之后新回合生效
    const enabledAt = notifyEnabledAtBySid.get(branch.sessionId);
    if (typeof enabledAt === 'number' && typeof info.resultAt === 'number' && enabledAt > info.resultAt) {
      return;
    }

    const recordNotifyOutcome = async ({ state, reason, messageId, deliveredSuccess }) => {
      const at = new Date().toISOString();
      await updateSideBranch(branch.sessionId, (draft) => {
        draft.lastNotifiedTurnKey = turnKey;
        draft.lastNotifyStatus = { state, reason: reason ?? null, messageId: messageId ?? null, at };
        // 闸 8：仅实际投递入箱成功时更新冷却戳，所有跳过/失败态绝不刷冷却戳
        if (deliveredSuccess) draft.lastNotifiedAt = Date.now();
      }).catch(() => {});
    };

    // 闸 1：跨会话总开关关闭时立即跳过（不扣扇入配额、不刷冷却戳）
    if (!readXsEnabledSync()) {
      await recordNotifyOutcome({ state: 'skipped', reason: 'XS_DISABLED', messageId: null, deliveredSuccess: false });
      return;
    }

    // 闸 2：二次复核最新支线偏好与父会话存在/归档态（防 TOCTOU）
    const fresh = await getSideBranchAsync(info.sessionId);
    if (!fresh || fresh.notifyParent !== true) return;
    if (fresh.lastNotifiedTurnKey === turnKey) return;
    branch = fresh;

    const parentProjectHash = resolveParentProjectHash(branch);
    const parentFile = await findSessionFile(branch.parentSessionId, {
      projectHash: parentProjectHash,
      strictProjectHash: true,
      rejectSymlink: true,
    });
    if (!parentFile) {
      await recordNotifyOutcome({ state: 'skipped', reason: 'PARENT_DELETED', messageId: null, deliveredSuccess: false });
      return;
    }
    if (await hasArchivedSidecar(parentFile)) {
      await recordNotifyOutcome({ state: 'skipped', reason: 'PARENT_ARCHIVED', messageId: null, deliveredSuccess: false });
      return;
    }

    // 闸 3：同回合内已主动通过跨会话工具向同一父会话发送过消息 -> 跳过防双发（不扣冷却/配额）
    if (info.runId && hasSentTargetInTurn(info.runId, info.turnEpoch, branch.parentSessionId)) {
      await recordNotifyOutcome({ state: 'skipped', reason: 'SAME_TURN_ALREADY_SENT', messageId: null, deliveredSuccess: false });
      return;
    }

    // 闸 7：正文提取（优先本回合事件窗；槽命中空回复绝不回退 .jsonl；槽已回收才延迟 150ms 仅读末条真实 user 后助手文本）
    const slotRead = readLastTurnAssistantText({
      pid: info.pid,
      runId: info.runId,
      turnEpoch: info.turnEpoch,
      maxBytes: REPORT_MAX_BYTES,
    });
    let replyText = '';
    if (slotRead.foundSlot) {
      replyText = String(slotRead.text || '').trim();
    } else {
      await sleep(FALLBACK_JSONL_DELAY_MS);
      const branchFile = await findSessionFile(branch.sessionId, {
        projectHash: branch.projectHash,
        strictProjectHash: true,
        rejectSymlink: true,
      });
      if (branchFile) {
        try {
          const recs = await parseJsonl(branchFile, { regularOnly: true });
          replyText = extractLastTurnAssistantTextFromRecords(recs, REPORT_MAX_BYTES);
        } catch {
          replyText = '';
        }
      }
    }
    if (!replyText) {
      await recordNotifyOutcome({ state: 'skipped', reason: 'EMPTY_REPLY', messageId: null, deliveredSuccess: false });
      return;
    }

    // 闸 8：跨过异步读取/等待后，在零 await 同步临界区内复查最新 notifyParent、turnKey、在途集合与 10s 冷却窗
    let latest;
    try {
      latest = getSideBranchSync(branch.sessionId);
    } catch {
      return;
    }
    if (!latest || latest.notifyParent !== true) return;
    if (latest.lastNotifiedTurnKey === turnKey) return;
    if (sideBranchCooldownInFlight.has(latest.sessionId)) {
      await recordNotifyOutcome({ state: 'skipped', reason: 'COOLDOWN', messageId: null, deliveredSuccess: false });
      return;
    }
    if (typeof latest.lastNotifiedAt === 'number' && Date.now() - latest.lastNotifiedAt < SINGLE_BRANCH_COOLDOWN_MS) {
      await recordNotifyOutcome({ state: 'skipped', reason: 'COOLDOWN', messageId: null, deliveredSuccess: false });
      return;
    }
    branch = latest;
    const pendingToken = Symbol('notify-status');
    const homeKeyForTurn = currentHomeKey();
    sideBranchCooldownInFlight.add(latest.sessionId);
    try {
      const [branchTitle, parentTitle] = await Promise.all([
        resolveSessionDisplayTitle(branch.sessionId, resolveBranchProjectHash(branch)),
        resolveSessionDisplayTitle(branch.parentSessionId, resolveParentProjectHash(branch)),
      ]);

      const reportRes = await sendSideBranchReport({
        branch,
        runId: info.runId || null,
        pid: info.pid || null,
        turnEpoch: info.turnEpoch | 0,
        text: replyText,
        branchTitle: branchTitle || '支线会话',
        parentTitle: parentTitle || null,
        parentProjectDir: info.cwd || null,
        onPreparedOutcome: (prepared) => {
          setPendingNotifyStatus(branch.sessionId, prepared, pendingToken, homeKeyForTurn);
        },
        onPreparedRollback: () => {
          clearPendingNotifyStatus(branch.sessionId, pendingToken, homeKeyForTurn);
        },
      });

      const deliveredSuccess = reportRes.state === 'delivered' || reportRes.state === 'queued' || reportRes.state === 'card';
      if (!deliveredSuccess) {
        clearPendingNotifyStatus(branch.sessionId, pendingToken, homeKeyForTurn);
      }
      await recordNotifyOutcome({
        state: reportRes.state,
        reason: reportRes.reason ?? null,
        messageId: reportRes.messageId ?? null,
        deliveredSuccess,
      });
    } finally {
      clearPendingNotifyStatus(branch.sessionId, pendingToken, homeKeyForTurn);
      sideBranchCooldownInFlight.delete(branch.sessionId);
    }
  } catch (e) {
    console.warn(`[side-branches] 自动汇报处理异常 sid=${String(info?.sessionId || '').slice(0, 12)}: ${safeErrorCode(e)}`);
  } finally {
    inFlightNotifyTurnKeys.delete(dedupKey);
  }
}

let unhookRuntime = null;
let sweepTimer = null;

/** 启动时挂载支线运行时钩子（turnStart + turnEnd + modeChange）与低频惰性巡检。 */
export function installSideBranchRuntime() {
  if (!unhookRuntime) {
    unhookRuntime = registerSessionRuntimeHooks({
      turnStart: (info) => { void onSideBranchTurnStart(info); },
      turnEnd: (info) => { void onSideBranchTurnEnd(info); },
      modeChange: (payload) => onSideBranchModeChange(payload),
    });
  }
  if (!sweepTimer) {
    sweepMissingSideBranches({ force: true }).catch(() => {});
    sweepTimer = setInterval(() => {
      sweepMissingSideBranches().catch(() => {});
    }, SWEEP_MIN_INTERVAL_MS);
    sweepTimer.unref?.();
  }
}

export function _resetSideBranchesCacheForTest() {
  cacheByHome.clear();
  queuesByHome.clear();
  inFlightNotifyTurnKeys.clear();
  notifyEnabledAtBySid.clear();
  sideBranchCooldownInFlight.clear();
  residentConfirmedModeBySid.clear();
  pendingTightenByParentByHome.clear();
  tightenedBranchBarrierByHome.clear();
  pendingNotifyStatusByHome.clear();
}

// 顶层自动向 prefs.js 与 session-reader.js 注入支线能力（两者均保持零反向依赖，根除 ESM 循环导入 TDZ）。
setSideBranchPresenceChecker(hasSideBranchSync);
setSessionSyncPermissionBridge({
  checkBranchPermissionCeiling,
  getSideBranchAsync,
  listSideBranches,
  onSideBranchModeChange,
  recordConfirmedSessionMode,
});
