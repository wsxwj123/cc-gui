// r363: 零依赖叶模块 —— 已永久删除会话 10s 幂等保护集
// 供 sessionStore / sessionDelete / App / useWebSocket 共享，避免 ESM 静态循环导入。

export const RECENTLY_DELETED_TTL_MS = 10_000;
export const RECENTLY_DELETED_MAX = 512;

const recentlyDeletedIds = new Map(); // sessionIdLower -> timestamp

function normSid(sid) {
  return typeof sid === 'string' ? sid.trim().toLowerCase() : '';
}

function pruneExpiredRecentlyDeleted(now) {
  for (const [k, ts] of recentlyDeletedIds.entries()) {
    if (now - ts > RECENTLY_DELETED_TTL_MS) {
      recentlyDeletedIds.delete(k);
    }
  }
}

export function isRecentlyDeleted(sessionId, now = Date.now()) {
  const key = normSid(sessionId);
  if (!key) return false;
  pruneExpiredRecentlyDeleted(now);
  const ts = recentlyDeletedIds.get(key);
  return typeof ts === 'number' && (now - ts) <= RECENTLY_DELETED_TTL_MS;
}

export function markSessionsRecentlyDeleted(sessionIds, now = Date.now()) {
  const list = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
  pruneExpiredRecentlyDeleted(now);
  let count = 0;
  for (const raw of list) {
    const key = normSid(raw);
    if (!key) continue;
    recentlyDeletedIds.delete(key);
    recentlyDeletedIds.set(key, now);
    count += 1;
  }
  while (recentlyDeletedIds.size > RECENTLY_DELETED_MAX) {
    const oldest = recentlyDeletedIds.keys().next().value;
    if (oldest === undefined) break;
    recentlyDeletedIds.delete(oldest);
  }
  return count;
}

export function clearRecentlyDeletedForTest() {
  recentlyDeletedIds.clear();
}
