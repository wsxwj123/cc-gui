const MAX_TRACKED_SESSIONS = 512;
const DEFAULT_GRACE_MS = 12_000;

const managedWrites = new Map();

export function extractSessionIdFromJsonlPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const normalized = filePath.replace(/\\/g, '/');
  if (!normalized.toLowerCase().endsWith('.jsonl')) return null;

  const subMatch = normalized.match(/(?:^|\/)projects\/[^/]+\/([^/]+)\/subagents\/[^/]+\.jsonl$/i);
  if (subMatch && subMatch[1]) {
    return subMatch[1];
  }

  const directMatch = normalized.match(/(?:^|\/)projects\/[^/]+\/([^/]+)\.jsonl$/i);
  if (directMatch && directMatch[1]) {
    return directMatch[1];
  }

  return null;
}

export function markGuiManagedSessionWrite(sessionId, now = Date.now()) {
  if (!sessionId || typeof sessionId !== 'string') return;
  const sid = sessionId.trim();
  if (!sid) return;
  const ts = Number.isFinite(now) ? now : Date.now();

  if (managedWrites.has(sid)) {
    managedWrites.delete(sid);
  }
  managedWrites.set(sid, ts);

  while (managedWrites.size > MAX_TRACKED_SESSIONS) {
    const oldestKey = managedWrites.keys().next().value;
    if (oldestKey === undefined) break;
    managedWrites.delete(oldestKey);
  }
}

export function isGuiManagedSessionFileChange(
  filePath,
  { now = Date.now(), graceMs = DEFAULT_GRACE_MS, isTurnRunning = null } = {},
) {
  const sid = extractSessionIdFromJsonlPath(filePath);
  if (!sid) return false;

  if (typeof isTurnRunning === 'function') {
    try {
      if (isTurnRunning(sid)) return true;
    } catch { /* ignore external predicate failure */ }
  }

  const lastWriteAt = managedWrites.get(sid);
  if (lastWriteAt === undefined) return false;
  const currentNow = Number.isFinite(now) ? now : Date.now();
  const windowMs = Number.isFinite(graceMs) ? Math.max(0, graceMs) : DEFAULT_GRACE_MS;
  return (currentNow - lastWriteAt) >= 0 && (currentNow - lastWriteAt) <= windowMs;
}

export function clearGuiManagedSessionWritesForTest() {
  managedWrites.clear();
}
