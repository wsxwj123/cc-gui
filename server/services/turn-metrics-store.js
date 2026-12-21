// 旁路测速指标安全持久化（零外部依赖）。
// 落盘位置：~/.claude-gui/turn-metrics/<lowercase-sessionId>.json（动态解析 homedir()，
// 支持 CGUI_TURN_METRICS_DIR 测试隔离覆写）。
// 安全门禁：仅标准 UUID、目录 0700、文件 0600、随机后缀专属临时文件 open('wx') + sync + rename 原子写、
// 读与 fork 前 lstat 拒软链/FIFO 且限制 <= 512KB、单会话 500 步与全局 500 文件单飞白名单淘汰。

import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { mkdir, lstat, open, rename, unlink, chmod, readdir } from 'node:fs/promises';
import { isSessionUuid } from '../utils/safe-path.js';

export const METRICS_VERSION = 1;
export const MAX_STEPS_PER_SESSION = 500;
export const MAX_SESSION_FILES = 500;
export const MAX_METRICS_FILE_BYTES = 512 * 1024;
export const PRUNE_INTERVAL_MS = 30_000;
export const STALE_TMP_MS = 10 * 60 * 1000;

export const METRICS_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
export const METRICS_TMP_RE = /^\.tm-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]{12}\.tmp$/;

/** @type {Map<string, Promise<unknown>>} */
const sessionQueues = new Map();
/** @type {Map<string, { inFlight: Promise<void> | null, lastPruneAt: number, knownFileCount: number | null }>} */
const dirPruneState = new Map();

export function metricsDir() {
  const override = process.env.CGUI_TURN_METRICS_DIR;
  return (typeof override === 'string' && override.trim())
    ? override.trim()
    : join(homedir(), '.claude-gui', 'turn-metrics');
}

function normalizeSid(sessionId) {
  if (!isSessionUuid(sessionId)) return null;
  return sessionId.toLowerCase();
}

function getDirState(dir) {
  let state = dirPruneState.get(dir);
  if (!state) {
    state = { inFlight: null, lastPruneAt: 0, knownFileCount: null };
    dirPruneState.set(dir, state);
  }
  return state;
}

function enqueueSession(sid, fn) {
  const prev = sessionQueues.get(sid) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  sessionQueues.set(sid, run);
  const cleanup = () => {
    if (sessionQueues.get(sid) === run) sessionQueues.delete(sid);
  };
  run.then(cleanup, cleanup);
  return run;
}

function uniqueNonEmptyStrings(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item === 'string' && item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function hasOverlap(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) return false;
  const set = new Set(a);
  for (const x of b) {
    if (set.has(x)) return true;
  }
  return false;
}

function sanitizeStepRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const msgId = (typeof raw.msgId === 'string' && raw.msgId) ? raw.msgId : null;
  const uuids = uniqueNonEmptyStrings(raw.uuids);
  if (!msgId && uuids.length === 0) return null;
  const out = Number(raw.out ?? raw.outputTokens);
  if (!Number.isFinite(out) || out <= 0) return null;
  const atRaw = Number(raw.at);
  const at = Number.isFinite(atRaw) ? Math.round(atRaw) : Date.now();
  const ttftRaw = raw.ttft !== undefined ? raw.ttft : raw.ttftMs;
  const streamRaw = raw.stream !== undefined ? raw.stream : raw.streamingMs;
  const durRaw = raw.dur !== undefined ? raw.dur : raw.durationMs;
  const ttft = (ttftRaw != null && Number.isFinite(Number(ttftRaw)) && Number(ttftRaw) >= 0) ? Math.round(Number(ttftRaw)) : null;
  const stream = (streamRaw != null && Number.isFinite(Number(streamRaw)) && Number(streamRaw) >= 0) ? Math.round(Number(streamRaw)) : null;
  const dur = (durRaw != null && Number.isFinite(Number(durRaw)) && Number(durRaw) > 0) ? Math.round(Number(durRaw)) : null;
  const nonStream = Boolean(raw.nonStream !== undefined ? raw.nonStream : raw.nonStreaming);
  return { msgId, uuids, at, out, ttft, stream, dur, nonStream };
}

function mergeStepIntoMap(stepsMap, rawStep) {
  const entry = sanitizeStepRecord(rawStep);
  if (!entry) return;
  const { msgId, uuids } = entry;
  const firstUuid = uuids[0] || null;
  if (!msgId && !firstUuid) return;

  const mergeEntry = (existing, incoming) => ({
    msgId: incoming.msgId || existing.msgId || null,
    uuids: uniqueNonEmptyStrings([...(existing.uuids || []), ...(incoming.uuids || [])]),
    at: incoming.at,
    out: incoming.out,
    ttft: incoming.ttft,
    stream: incoming.stream,
    dur: incoming.dur,
    nonStream: incoming.nonStream,
  });

  if (msgId) {
    const existing = stepsMap[msgId];
    if (!existing) {
      stepsMap[msgId] = entry;
      return;
    }
    const existingUuids = uniqueNonEmptyStrings(existing.uuids);
    const sameStep = hasOverlap(existingUuids, uuids)
      || ((existingUuids.length === 0 || uuids.length === 0) && existing.at === entry.at);
    if (sameStep) {
      stepsMap[msgId] = mergeEntry(existing, entry);
      return;
    }
    if (firstUuid) {
      const uuidKey = `uuid:${firstUuid}`;
      const existingByUuid = stepsMap[uuidKey];
      stepsMap[uuidKey] = existingByUuid ? mergeEntry(existingByUuid, entry) : entry;
    }
    return;
  }

  const uuidKey = `uuid:${firstUuid}`;
  const existingByUuid = stepsMap[uuidKey];
  stepsMap[uuidKey] = existingByUuid ? mergeEntry(existingByUuid, entry) : entry;
}

function trimStepsMap(stepsMap) {
  const entries = Object.entries(stepsMap);
  if (entries.length <= MAX_STEPS_PER_SESSION) return stepsMap;
  entries.sort((a, b) => (Number(a[1]?.at) || 0) - (Number(b[1]?.at) || 0));
  const kept = entries.slice(entries.length - MAX_STEPS_PER_SESSION);
  const next = Object.create(null);
  for (const [k, v] of kept) next[k] = v;
  return next;
}

async function ensureMetricsDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    const err = new Error('metrics directory is not a real directory');
    err.code = 'ENOTDIR';
    throw err;
  }
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => {});
  }
}

async function readValidatedMetricsFile(dir, sid) {
  let dirSt;
  try {
    dirSt = await lstat(dir);
  } catch {
    return null;
  }
  if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return null;

  const finalPath = join(dir, `${sid}.json`);
  let st;
  try {
    st = await lstat(finalPath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_METRICS_FILE_BYTES) return null;

  let fh = null;
  let text;
  try {
    fh = await open(finalPath, 'r');
    const fhStat = await fh.stat();
    if (!fhStat.isFile() || fhStat.size > MAX_METRICS_FILE_BYTES) return null;
    text = await fh.readFile('utf8');
  } catch {
    return null;
  } finally {
    if (fh) { try { await fh.close(); } catch {} }
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    parsed.v !== METRICS_VERSION ||
    !parsed.steps ||
    typeof parsed.steps !== 'object' ||
    Array.isArray(parsed.steps)
  ) {
    return null;
  }
  return parsed;
}

async function renameWithRetry(tmpPath, finalPath) {
  const maxAttempts = process.platform === 'win32' ? 5 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await rename(tmpPath, finalPath);
      return;
    } catch (err) {
      const retryable = process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY');
      if (!retryable || attempt === maxAttempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

async function writeMetricsAtomic(dir, sid, payload) {
  await ensureMetricsDir(dir);
  const finalPath = join(dir, `${sid}.json`);
  const tmpPath = join(dir, `.tm-${sid}-${randomBytes(6).toString('hex')}.tmp`);
  const json = JSON.stringify(payload);
  let fh = null;
  try {
    fh = await open(tmpPath, 'wx', 0o600);
    if (process.platform !== 'win32') {
      await fh.chmod(0o600).catch(() => {});
    }
    await fh.writeFile(json, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    await renameWithRetry(tmpPath, finalPath);
  } catch (err) {
    if (fh) { try { await fh.close(); } catch {} }
    try { await unlink(tmpPath); } catch {}
    throw err;
  }
}

async function runDirPrune(dir, state) {
  let dirSt;
  try {
    dirSt = await lstat(dir);
  } catch {
    return;
  }
  if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return;

  let names;
  try {
    names = await readdir(dir);
  } catch {
    return;
  }

  const now = Date.now();
  const validFiles = [];
  for (const name of names) {
    if (METRICS_FILE_RE.test(name)) {
      const p = join(dir, name);
      try {
        const st = await lstat(p);
        if (st.isFile() && !st.isSymbolicLink()) {
          validFiles.push({ path: p, mtimeMs: st.mtimeMs });
        }
      } catch {}
    } else if (METRICS_TMP_RE.test(name)) {
      const p = join(dir, name);
      try {
        const st = await lstat(p);
        if (st.isFile() && !st.isSymbolicLink() && now - st.mtimeMs > STALE_TMP_MS) {
          await unlink(p).catch(() => {});
        }
      } catch {}
    }
  }

  let remaining = validFiles.length;
  if (validFiles.length > MAX_SESSION_FILES) {
    validFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toDelete = validFiles.slice(0, validFiles.length - MAX_SESSION_FILES);
    for (const f of toDelete) {
      try {
        await unlink(f.path);
        remaining -= 1;
      } catch {}
    }
  }

  state.knownFileCount = remaining;
  state.lastPruneAt = Date.now();
}

async function maybePruneDir(dir, createdNewFile) {
  if (!createdNewFile) return;
  const state = getDirState(dir);
  if (state.knownFileCount != null) state.knownFileCount += 1;
  const now = Date.now();
  const shouldPrune = state.knownFileCount == null
    || state.knownFileCount > MAX_SESSION_FILES
    || (now - state.lastPruneAt >= PRUNE_INTERVAL_MS);
  if (!shouldPrune) return;

  if (state.inFlight) {
    await state.inFlight.catch(() => {});
    if (state.knownFileCount != null && state.knownFileCount <= MAX_SESSION_FILES) return;
  }
  const job = runDirPrune(dir, state).finally(() => {
    if (state.inFlight === job) state.inFlight = null;
  });
  state.inFlight = job;
  await job;
}

/**
 * 追加并原子落盘某会话的调用步测速记录。
 */
export async function appendTurnMetrics(sessionId, newSteps) {
  const sid = normalizeSid(sessionId);
  if (!sid || !Array.isArray(newSteps) || newSteps.length === 0) return false;
  const sanitized = newSteps.map(sanitizeStepRecord).filter(Boolean);
  if (sanitized.length === 0) return false;

  const dir = metricsDir();
  return enqueueSession(sid, async () => {
    const finalPath = join(dir, `${sid}.json`);
    let existedBefore = false;
    try {
      const st = await lstat(finalPath);
      if (st.isSymbolicLink() || !st.isFile()) return false;
      existedBefore = true;
    } catch {
      existedBefore = false;
    }

    const existing = existedBefore ? await readValidatedMetricsFile(dir, sid) : null;
    const stepsMap = Object.create(null);
    if (existing?.steps) {
      for (const [k, v] of Object.entries(existing.steps)) {
        const clean = sanitizeStepRecord(v);
        if (clean) stepsMap[k] = clean;
      }
    }
    for (const s of sanitized) {
      mergeStepIntoMap(stepsMap, s);
    }
    const trimmed = trimStepsMap(stepsMap);
    const payload = {
      v: METRICS_VERSION,
      sessionId: sid,
      updatedAt: Date.now(),
      steps: trimmed,
    };
    await writeMetricsAtomic(dir, sid, payload);
    if (!existedBefore) {
      await maybePruneDir(dir, true).catch(() => {});
    }
    return true;
  });
}

/**
 * 读取并构建单会话的只读查找索引（byUuid + byUniqueMsgId）。
 * 非法 ID / 软链 / 超 512KB / 损坏 JSON 均静默返回 null。
 */
export async function loadTurnMetrics(sessionId) {
  const sid = normalizeSid(sessionId);
  if (!sid) return null;
  const parsed = await readValidatedMetricsFile(metricsDir(), sid);
  if (!parsed) return null;

  const entries = Object.entries(parsed.steps);
  const byUuid = new Map();
  const msgIdCount = new Map();
  const normalizedEntries = [];

  for (const [key, raw] of entries) {
    const step = sanitizeStepRecord(raw);
    if (!step) continue;
    normalizedEntries.push([key, step]);
    for (const u of step.uuids) {
      if (!byUuid.has(u)) byUuid.set(u, { key, step });
    }
    if (step.msgId) {
      msgIdCount.set(step.msgId, (msgIdCount.get(step.msgId) || 0) + 1);
    }
  }

  const byUniqueMsgId = new Map();
  for (const [key, step] of normalizedEntries) {
    if (step.msgId && msgIdCount.get(step.msgId) === 1) {
      byUniqueMsgId.set(step.msgId, { key, step });
    }
  }

  return {
    sessionId: sid,
    byUuid,
    byUniqueMsgId,
    stepCount: normalizedEntries.length,
  };
}

/**
 * 删除会话对应的旁路指标文件（串行队列 + lstat 拒软链）。
 */
export async function deleteTurnMetrics(sessionId) {
  const sid = normalizeSid(sessionId);
  if (!sid) return false;
  const dir = metricsDir();
  return enqueueSession(sid, async () => {
    let dirSt;
    try {
      dirSt = await lstat(dir);
    } catch {
      return false;
    }
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return false;

    const finalPath = join(dir, `${sid}.json`);
    let st;
    try {
      st = await lstat(finalPath);
    } catch {
      return false;
    }
    if (!st.isFile() || st.isSymbolicLink()) return false;
    await unlink(finalPath);
    const state = dirPruneState.get(dir);
    if (state && state.knownFileCount != null) {
      state.knownFileCount = Math.max(0, state.knownFileCount - 1);
    }
    return true;
  });
}

/**
 * 分叉会话时安全拷贝源会话旁路指标到新会话（经 lstat + 512KB 门禁与原子写）。
 */
export async function copyTurnMetrics(srcSessionId, dstSessionId) {
  const srcSid = normalizeSid(srcSessionId);
  const dstSid = normalizeSid(dstSessionId);
  if (!srcSid || !dstSid || srcSid === dstSid) return false;
  const dir = metricsDir();
  const parsed = await readValidatedMetricsFile(dir, srcSid);
  if (!parsed) return false;

  const stepsMap = Object.create(null);
  for (const [k, v] of Object.entries(parsed.steps)) {
    const clean = sanitizeStepRecord(v);
    if (clean) stepsMap[k] = clean;
  }
  if (Object.keys(stepsMap).length === 0) return false;
  const trimmed = trimStepsMap(stepsMap);

  return enqueueSession(dstSid, async () => {
    const finalPath = join(dir, `${dstSid}.json`);
    let existedBefore = false;
    try {
      const st = await lstat(finalPath);
      if (st.isSymbolicLink() || !st.isFile()) return false;
      existedBefore = true;
    } catch {
      existedBefore = false;
    }
    const payload = {
      v: METRICS_VERSION,
      sessionId: dstSid,
      updatedAt: Date.now(),
      steps: trimmed,
    };
    await writeMetricsAtomic(dir, dstSid, payload);
    if (!existedBefore) {
      await maybePruneDir(dir, true).catch(() => {});
    }
    return true;
  });
}

/** 仅供单元测试检查队列是否干净释放。 */
export function sessionQueueSizeForTest() {
  return sessionQueues.size;
}

export function resetDirPruneStateForTest() {
  dirPruneState.clear();
}
