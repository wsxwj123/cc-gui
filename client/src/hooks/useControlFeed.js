// r377: 总控推送更新与每日金句共享 Hook 及版本合并纯函数。
// 零第三方依赖，纯内存订阅同步，支持 WebSocket control-feed:updated 轻量广播联动。
import { useCallback, useEffect, useSyncExternalStore } from 'react';

const APP_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)/;
const EXT_URL_FORBIDDEN_RE = /[\s\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const MAX_EXTERNAL_URL_LEN = 2048;

/** 统一前端公网/隧道 Fail-Closed 判定（未解析态、任意隧道态或非本机均视为受限）。 */
export function isControlFeedRestricted(remoteAuth) {
  return remoteAuth?.resolved !== true
    || remoteAuth.viaTunnel === true
    || remoteAuth.isLocal !== true;
}

/** 前端外链纵深校验：仅放行无空白/控制/Bidi、无凭据、空或 443 端口、≤2048 字符的 https:// 链接。 */
export function isSafeExternalHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length < 1 || rawUrl.length > MAX_EXTERNAL_URL_LEN) {
    return false;
  }
  if ([...rawUrl].length > MAX_EXTERNAL_URL_LEN) return false;
  if (EXT_URL_FORBIDDEN_RE.test(rawUrl) || rawUrl.includes('\\')) return false;
  if (!/^https:\/\//i.test(rawUrl)) return false;

  const afterScheme = rawUrl.slice('https://'.length);
  let authEnd = afterScheme.length;
  for (let i = 0; i < afterScheme.length; i += 1) {
    const ch = afterScheme[i];
    if (ch === '/' || ch === '?' || ch === '#') {
      authEnd = i;
      break;
    }
  }
  const authority = afterScheme.slice(0, authEnd);
  if (!authority || authority.includes('@')) return false;

  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx <= 1) return false;
    const rest = authority.slice(closeIdx + 1);
    if (rest && rest !== ':443') return false;
  } else {
    const colonIdx = authority.indexOf(':');
    if (colonIdx !== -1) {
      if (authority.indexOf(':', colonIdx + 1) !== -1) return false;
      if (authority.slice(colonIdx + 1) !== '443') return false;
    }
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.port !== '' && parsed.port !== '443') return false;
  if (!parsed.hostname || parsed.hostname.startsWith('.') || parsed.hostname.endsWith('.')) return false;
  return true;
}

export function extractSemver(raw) {
  if (typeof raw !== 'string') return null;
  const m = APP_SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`;
}

export function compareSemver(a, b) {
  const sa = extractSemver(a);
  const sb = extractSemver(b);
  if (!sa || !sb) return NaN;
  const pa = sa.split('.').map(Number);
  const pb = sb.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

export function semverGt(a, b) {
  return compareSemver(a, b) > 0;
}

/**
 * 合并远程推送 release 与 GET /api/version-check 探测结果的纯函数（可直接在 Node 单测中验证）。
 * 严格遵循：
 *  1. 取 maxVersion = max(feedRelease?.version, versionCheckLatest) 作为升级目标；
 *  2. 若 maxVersion === feedRelease.version，叠加分级徽标与亮点；
 *  3. 若 versionCheckLatest 更高但 feedRelease 为激活的 security（或 urgent），仍保留安全警示并引导升至 maxVersion；
 *  4. 任意激活的 security 级均常驻置顶至升级完成；major 级按 release:<version> 去重；
 *  5. localBuild !== false（含 true 与未知态/请求失败）时保守隐藏公开包一键覆盖升级按钮。
 */
export function mergeGuiUpdateWithFeed({
  guiInfo = null,
  updateNotice = null,
  feedRelease = null,
  dismissedReleases = [],
} = {}) {
  const curVer = extractSemver(guiInfo?.currentVersion || '');
  const localBuildKnownFalse = guiInfo?.localBuild === false;
  const canPublicOneClick = localBuildKnownFalse;

  // version-check 侧最高版本（localBuild === true 时公开包不报常规 hasUpdate，但仍可比较版本号用于外链展示）
  const vcCandidateRaw = guiInfo?.hasUpdate && guiInfo?.latestVersion
    ? guiInfo.latestVersion
    : (updateNotice?.gui || null);
  const vcVer = extractSemver(vcCandidateRaw);
  const vcActive = Boolean(vcVer && (!curVer || semverGt(vcVer, curVer)));

  // 推送侧 release（服务端已按 curVer 激活；若前端拿到了更高本机版本，再保守校验一次）
  const feedVer = feedRelease && typeof feedRelease.version === 'string'
    ? extractSemver(feedRelease.version)
    : null;
  const feedActive = Boolean(feedRelease && feedVer && (!curVer || semverGt(feedVer, curVer)));
  const activeFeed = feedActive ? feedRelease : null;

  let maxVersion = null;
  if (activeFeed && vcActive) {
    maxVersion = semverGt(vcVer, feedVer) ? vcVer : feedVer;
  } else if (activeFeed) {
    maxVersion = feedVer;
  } else if (vcActive) {
    maxVersion = vcVer;
  }

  const hasUpdate = Boolean(maxVersion);
  const isFeedSecurity = Boolean(activeFeed && activeFeed.level === 'security');
  const isFeedUrgent = Boolean(isFeedSecurity && activeFeed.urgent === true);
  const versionCheckIsHigher = Boolean(activeFeed && vcActive && semverGt(vcVer, feedVer));
  const feedMatchesTarget = Boolean(activeFeed && maxVersion === feedVer);

  let effectiveLevel = null;
  if (isFeedSecurity) {
    effectiveLevel = 'security';
  } else if (feedMatchesTarget && activeFeed) {
    effectiveLevel = activeFeed.level;
  } else if (vcActive) {
    effectiveLevel = 'minor';
  }

  const dismissedSet = new Set(Array.isArray(dismissedReleases) ? dismissedReleases : []);
  const releaseDismissKey = activeFeed ? `release:${activeFeed.version}` : '';
  const isMajorDismissed = Boolean(releaseDismissKey && dismissedSet.has(releaseDismissKey));

  const showSecurityBanner = Boolean(isFeedSecurity && hasUpdate);
  const showMajorCard = Boolean(
    !showSecurityBanner
    && activeFeed?.level === 'major'
    && !isMajorDismissed,
  );
  const showMinorHint = Boolean(
    !showSecurityBanner
    && !showMajorCard
    && activeFeed?.level === 'minor',
  );

  // 合并展示信息：若 version-check 更高且保留安全警示，优先引导升至 maxVersion，同时保留安全说明与亮点；
  // 所有外链候选（含 guiInfo?.htmlUrl 回落）均过前端纵深安全校验
  const safeFeedUrl = isSafeExternalHttpsUrl(activeFeed?.url) ? activeFeed.url : '';
  const safeGuiHtmlUrl = isSafeExternalHttpsUrl(guiInfo?.htmlUrl) ? guiInfo.htmlUrl : '';
  const releaseUrl = (feedMatchesTarget ? safeFeedUrl : '')
    || (versionCheckIsHigher ? (safeGuiHtmlUrl || safeFeedUrl) : '')
    || safeFeedUrl
    || safeGuiHtmlUrl
    || '';

  return {
    hasUpdate,
    currentVersion: curVer,
    maxVersion,
    feedVersion: activeFeed ? feedVer : null,
    versionCheckVersion: vcActive ? vcVer : null,
    versionCheckIsHigher,
    feedMatchesTarget,
    effectiveLevel,
    isFeedSecurity,
    isFeedUrgent,
    minSafeVersion: isFeedSecurity && activeFeed?.minSafeVersion ? activeFeed.minSafeVersion : null,
    title: activeFeed?.title || '',
    summary: activeFeed?.summary || '',
    highlights: Array.isArray(activeFeed?.highlights) ? activeFeed.highlights.slice(0, 5) : [],
    releaseUrl,
    releaseDismissKey,
    canPublicOneClick,
    showSecurityBanner,
    showMajorCard,
    showMinorHint,
  };
}

// ── 模块级共享状态（useSyncExternalStore，全应用共享单次拉取与即时同步） ──

const listeners = new Set();
let state = Object.freeze({
  feed: null,
  loaded: false,
  refreshing: false,
  error: '',
});
let loadPromise = null;
let globalListenersAttached = false;
let refCount = 0;

function emit() {
  for (const fn of listeners) {
    try { fn(); } catch {}
  }
}

function setState(patch) {
  state = Object.freeze({ ...state, ...patch });
  emit();
}

function subscribe(fn) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function getSnapshot() {
  return state;
}

export function applyControlFeedSnapshot(data) {
  if (!data || typeof data !== 'object' || data.ok !== true) return;
  setState({ feed: data, loaded: true, error: '' });
}

export async function loadControlFeed() {
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const res = await fetch('/api/control-feed', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      if (data && data.ok === true) {
        setState({ feed: data, loaded: true, error: '' });
        return data;
      }
      return null;
    } catch {
      return null;
    } finally {
      loadPromise = null;
    }
  })();
  return loadPromise;
}

export async function refreshControlFeedNow() {
  setState({ refreshing: true, error: '' });
  try {
    const res = await fetch('/api/control-feed/refresh', {
      method: 'POST',
      cache: 'no-store',
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true) {
      const errMsg = data?.error || `刷新失败 (HTTP ${res.status})`;
      setState({ refreshing: false, error: errMsg });
      return { ok: false, code: data?.code || 'REFRESH_FAILED', error: errMsg };
    }
    setState({ feed: data, loaded: true, refreshing: false, error: '' });
    return { ok: true, data };
  } catch {
    const errMsg = '刷新失败，请检查网络连接后重试';
    setState({ refreshing: false, error: errMsg });
    return { ok: false, code: 'NETWORK_ERROR', error: errMsg };
  }
}

export async function dismissControlFeedItem(id) {
  if (typeof id !== 'string' || !id) return { ok: false, error: '无效的已读标识' };
  try {
    const res = await fetch('/api/control-feed/dismiss', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ id }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true) {
      return { ok: false, code: data?.code || 'DISMISS_FAILED', error: data?.error || '操作失败' };
    }
    // 立即在本地同步 dismissed，再重新拉取过滤后的摘要（切出下一条公告或兜底金句）
    if (state.feed) {
      setState({
        feed: {
          ...state.feed,
          dismissed: data.dismissed || state.feed.dismissed,
        },
      });
    }
    await loadControlFeed();
    return { ok: true, dismissed: data.dismissed };
  } catch {
    return { ok: false, code: 'NETWORK_ERROR', error: '操作失败，请重试' };
  }
}

function onWsUpdated() {
  void loadControlFeed();
}

function onVisibilityChange() {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    void loadControlFeed();
  }
}

function attachGlobalEvents() {
  if (globalListenersAttached || typeof window === 'undefined') return;
  globalListenersAttached = true;
  window.addEventListener('cgui:control-feed-updated', onWsUpdated);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
}

function detachGlobalEvents() {
  if (!globalListenersAttached || typeof window === 'undefined') return;
  globalListenersAttached = false;
  window.removeEventListener('cgui:control-feed-updated', onWsUpdated);
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }
}

export function useControlFeed({ autoFetch = true } = {}) {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    refCount += 1;
    attachGlobalEvents();
    if (autoFetch && !state.loaded) {
      void loadControlFeed();
    }
    return () => {
      refCount = Math.max(0, refCount - 1);
      if (refCount === 0) detachGlobalEvents();
    };
  }, [autoFetch]);

  const reload = useCallback(() => loadControlFeed(), []);
  const refresh = useCallback(() => refreshControlFeedNow(), []);
  const dismiss = useCallback((id) => dismissControlFeedItem(id), []);

  return {
    feed: snap.feed,
    loaded: snap.loaded,
    refreshing: snap.refreshing,
    error: snap.error,
    reload,
    refresh,
    dismiss,
  };
}
