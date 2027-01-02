// r343/r361b: AI 消息流内联媒体预览组件集：
// - 正文内联媒体（缺失/不可读静默降级普通文件链接或脱敏标签、415/LOCAL_ONLY/敏感 ~/ 完全静默）
// - 折叠工作行末紧凑缩略条（Container Query 3/1 + 互斥 +{N} + Portal 视口安全悬停浮层 + 点击直开全组灯箱）
// - 终态自然比例动态贴宽画廊（无断层三段不放大小图、交付 settle 压制 Read 图、终态上下去重）
// - 跨回合强隔离（turnScopeKey 同步重置）与两段 uuid 替换单次消费灯箱交接事务 + 引用计数 blob: 池
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Check,
  CornerLeftUp,
  ExternalLink,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Music,
  PanelRight,
  ShieldAlert,
} from './Icon.jsx';
import { ImageLightbox, copyImageToClipboardSync } from './ImageLightbox.jsx';
import { ChatWorkspaceContext, MarkdownLink, showChatLinkNotice } from './ChatLinkPopover.jsx';
import { getLockedPanelScope } from './PanelScopeContext.jsx';
import { useStore } from '../stores/sessionStore.js';
import { focusedComposerKey } from '../utils/steerQueue.js';
import {
  createLinkEventNonce,
  normalizePathKeyForCompare,
  parentDirOfPath,
} from '../utils/chatLinks.js';
import { openExternalUrl } from '../utils/openExternal.js';
import { copyText } from '../utils/clipboard.js';
import { useRevealFile } from '../hooks/useRevealFile.js';
import { resolveImageSrc, oversizedImageDataNote } from '../utils/markdownImages.js';
import { buildStaticSvgDataUrl } from '../utils/svgSanitize.js';
import {
  ADAPTIVE_ROW_HEIGHT_DEFAULT,
  DEFAULT_VISIBLE_GALLERY_ITEMS,
  REMOTE_BUBBLE_THUMB_WIDTH,
  acquireInlineMediaBlob,
  appendInlineMediaThumbParams,
  appendMediaVersionParam,
  collectMarkdownBodyMediaCandidates,
  collectMarkdownInlineMediaKeys,
  computeAdaptiveImageCardSize,
  extractTurnGalleryItems,
  extractWorkGroupMediaItems,
  getCachedNaturalDim,
  invalidateInlineMediaCache,
  isPathStrictlyInside,
  isThumbnailableImagePath,
  isUuidString,
  normalizeMediaDedupeKey,
  parseChatMediaTarget,
  peekProbeInlineMediaCache,
  probeInlineMedia,
  releaseInlineMediaBlob,
  resolveGalleryRowHeight,
  resolveTurnWorkGroups,
  safeMediaBasename,
  setCachedNaturalDim,
  shouldDisplayReadMediaCandidate,
  shouldTriggerLiveMediaInvalidation,
  stripInlineMediaThumbParams,
  subscribeInlineMediaKey,
  syncInlineMediaAuthScope,
} from '../utils/chatInlineMedia.js';

// ── 会话 UUID 与子代理流键透传上下文（主会话 / 支线 / 子智能体均提供标准 UUID，绝不混入 agent:...） ──
export const MediaSessionIdContext = createContext(null);
export const SubagentStreamKeyContext = createContext('');

export function pickUuidSessionId(...candidates) {
  for (const c of candidates) {
    if (isUuidString(c)) return c.trim();
  }
  return '';
}

// r352 M14 通道 ②：监听 WS /api/files/watch 项目文件变动，定向失效对应媒体缓存
let mediaWatchListenerInstalled = false;
function ensureMediaWatchListener() {
  if (mediaWatchListenerInstalled || typeof window === 'undefined') return;
  mediaWatchListenerInstalled = true;
  window.addEventListener('cgui:project-file-change', (ev) => {
    const root = ev?.detail?.root || '';
    const paths = Array.isArray(ev?.detail?.paths) ? ev.detail.paths : [];
    if (paths.length > 0) {
      invalidateInlineMediaCache(paths, root);
    }
  });
}

// ── r361b: 两段 uuid 替换灯箱交接引擎（16 项活跃 LRU + 单次消费共享事务 + released 幂等护栏） ──
const MAX_ACTIVE_LIGHTBOX_RECORDS = 16;
const MAX_PENDING_LIGHTBOX_TRANSFERS = 16;
const LIGHTBOX_TRANSFER_TTL_MS = 10_000;

let lightboxStateVersionSeq = 0;
let lightboxTransferTokenSeq = 0;
// transferKey -> { stateVersion, scope: 'turn'|'group', groupKey, toolCallIds, activeKey, activeDedupeKey, activeSnapshot }
const activeLightboxByTurn = new Map();
// targetKey -> sharedTx
const pendingLightboxTransfers = new Map();
// 按创建顺序追踪活跃事务集合（用于 16 笔上限淘汰）
const activeTransferTransactions = new Set();

function releaseTransferTx(tx) {
  if (!tx || tx.released) return;
  tx.released = true;
  if (tx.acquiredStreamUrl) {
    releaseInlineMediaBlob(tx.acquiredStreamUrl, { authScopeKey: tx.acquiredAuthScope });
    tx.acquiredStreamUrl = '';
  }
}

function removeTransferTxKeys(tx) {
  if (!tx) return;
  for (const k of tx.targetKeys) {
    if (pendingLightboxTransfers.get(k) === tx) {
      pendingLightboxTransfers.delete(k);
    }
  }
  activeTransferTransactions.delete(tx);
}

function destroyTransferTx(tx) {
  if (!tx) return;
  tx.consumed = true;
  removeTransferTxKeys(tx);
  releaseTransferTx(tx);
}

function pruneExpiredLightboxTransfers(now = Date.now()) {
  for (const tx of Array.from(activeTransferTransactions)) {
    if (tx.consumed || tx.expiresAt <= now) {
      destroyTransferTx(tx);
    }
  }
}

function recordActiveLightboxState(transferKey, payload) {
  if (typeof transferKey !== 'string' || !transferKey || !payload) return;
  lightboxStateVersionSeq += 1;
  activeLightboxByTurn.delete(transferKey);
  activeLightboxByTurn.set(transferKey, {
    ...payload,
    stateVersion: lightboxStateVersionSeq,
  });
  while (activeLightboxByTurn.size > MAX_ACTIVE_LIGHTBOX_RECORDS) {
    activeLightboxByTurn.delete(activeLightboxByTurn.keys().next().value);
  }
}

/** 仅由用户显式关闭灯箱（点关闭钮/按 Esc/点遮罩）调用；组件自然 unmount 严禁调用！ */
function clearActiveLightboxByUserClose(transferKey) {
  if (typeof transferKey !== 'string' || !transferKey) return;
  activeLightboxByTurn.delete(transferKey);
  const targetTx = pendingLightboxTransfers.get(transferKey);
  if (targetTx) destroyTransferTx(targetTx);
  for (const tx of Array.from(activeTransferTransactions)) {
    if (tx.sourceKey === transferKey || tx.targetKeys.includes(transferKey)) {
      destroyTransferTx(tx);
    }
  }
}

/**
 * 在两段 uuid 替换前由 App.jsx 同步调用：
 * 1. `streaming` → `[finalTurnUuid, ...streamOwnUuids, ...resultAssistantUuids]`；
 * 2. `chat-assistant-<ms>` → `local.srcUuids`（在 `localTurnTakenOver` 过滤掉本地副本前）。
 */
export function transferActiveLightboxToTurns(sourceKey, rawTargetKeys = []) {
  if (typeof sourceKey !== 'string' || !sourceKey) return false;
  const now = Date.now();
  pruneExpiredLightboxTransfers(now);

  const uniqueTargets = [];
  const seen = new Set([sourceKey]);
  for (const k of Array.isArray(rawTargetKeys) ? rawTargetKeys : []) {
    if (typeof k === 'string' && k && !seen.has(k)) {
      seen.add(k);
      uniqueTargets.push(k);
    }
  }
  if (uniqueTargets.length === 0) return false;

  // 情形 ①：sourceKey 当前在实时活跃表中处于打开状态
  const activeRec = activeLightboxByTurn.get(sourceKey);
  if (activeRec) {
    const needTargets = uniqueTargets.filter((tk) => {
      const ex = pendingLightboxTransfers.get(tk);
      return !(ex && !ex.consumed && ex.sourceKey === sourceKey && ex.stateVersion === activeRec.stateVersion);
    });
    if (needTargets.length === 0) return false;

    // 覆盖旧未消费事务前先清理释放旧组全部别名键，防止悬空键与引用计数泄漏
    for (const tk of needTargets) {
      const oldTx = pendingLightboxTransfers.get(tk);
      if (oldTx && !oldTx.consumed) {
        destroyTransferTx(oldTx);
      }
    }

    const snap = activeRec.activeSnapshot || null;
    const tx = {
      transferToken: ++lightboxTransferTokenSeq,
      sourceKey,
      stateVersion: activeRec.stateVersion,
      targetKeys: [...needTargets],
      consumed: false,
      released: false,
      scope: activeRec.scope,
      groupKey: activeRec.groupKey || null,
      toolCallIds: Array.isArray(activeRec.toolCallIds) ? [...activeRec.toolCallIds] : [],
      activeKey: activeRec.activeKey || '',
      activeDedupeKey: activeRec.activeDedupeKey || '',
      activeSnapshot: snap ? { ...snap } : null,
      snapshotItems: Array.isArray(activeRec.snapshotItems) ? activeRec.snapshotItems.map((it) => ({ ...it })) : [],
      acquiredStreamUrl: '',
      acquiredAuthScope: snap?.authScopeKey || undefined,
      expiresAt: now + LIGHTBOX_TRANSFER_TTL_MS,
    };

    // 确认存在需写入目标后再对本地位图执行单次 acquire（整笔事务仅持有 1 份共享计数）
    if (snap && snap.srcKind === 'local' && snap.streamUrl && !snap.isSvg) {
      const streamUrl = snap.streamUrl;
      const authScopeKey = tx.acquiredAuthScope;
      void acquireInlineMediaBlob(streamUrl, {
        isSvg: false,
        authScopeKey,
      }).then((res) => {
        if (!res?.ok || !res.isObjectUrl) return;
        if (tx.released) {
          releaseInlineMediaBlob(streamUrl, { authScopeKey });
          return;
        }
        tx.acquiredStreamUrl = streamUrl;
      });
    }

    activeTransferTransactions.add(tx);
    for (const tk of needTargets) {
      pendingLightboxTransfers.set(tk, tx);
    }

    while (activeTransferTransactions.size > MAX_PENDING_LIGHTBOX_TRANSFERS) {
      const oldest = activeTransferTransactions.values().next().value;
      if (!oldest) break;
      destroyTransferTx(oldest);
    }
    return true;
  }

  // 情形 ②：极速二次接管时 sourceKey 尚未挂载认领，但其上仍挂有未消费 pending 事务 → 并入同一别名组（零重复 acquire）
  const pendingOnSource = pendingLightboxTransfers.get(sourceKey);
  if (pendingOnSource && !pendingOnSource.consumed && pendingOnSource.expiresAt > now) {
    let mergedAny = false;
    for (const tk of uniqueTargets) {
      const oldTx = pendingLightboxTransfers.get(tk);
      if (oldTx === pendingOnSource) continue;
      if (oldTx && !oldTx.consumed) {
        destroyTransferTx(oldTx);
      }
      pendingOnSource.targetKeys.push(tk);
      pendingLightboxTransfers.set(tk, pendingOnSource);
      mergedAny = true;
    }
    return mergedAny;
  }

  // 情形 ③：用户已手动关闭灯箱 → 不建不并，绝不诈尸
  return false;
}

function claimPendingLightboxTransfer(targetKey) {
  if (typeof targetKey !== 'string' || !targetKey) return null;
  pruneExpiredLightboxTransfers(Date.now());
  const tx = pendingLightboxTransfers.get(targetKey);
  if (!tx || tx.consumed) return null;
  tx.consumed = true;
  removeTransferTxKeys(tx);
  return tx;
}

// ── 通用图片工具函数 ──────────────────────────────────────────────────────────
function dataUrlToFile(dataUrl, fileName) {
  try {
    const comma = String(dataUrl || '').indexOf(',');
    if (comma < 0) return null;
    const header = dataUrl.slice(5, comma);
    const payload = dataUrl.slice(comma + 1);
    const mime = (header.split(';')[0] || 'image/png').trim();
    let bytes;
    if (/;base64\b/i.test(header)) {
      const bin = atob(payload.replace(/\s+/g, ''));
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(payload));
    }
    const ext = mime.includes('svg') ? 'svg' : (mime.includes('jpeg') ? 'jpg' : (mime.split('/')[1] || 'png'));
    const safeName = fileName && /\.[A-Za-z0-9]{1,6}$/.test(fileName) ? fileName : `${fileName || 'image'}.${ext}`;
    return new File([bytes], safeName, { type: mime });
  } catch {
    return null;
  }
}

function isCrossOriginUrl(src) {
  if (!src || typeof src !== 'string') return false;
  const trimmed = src.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return false;
  if (typeof window === 'undefined' || !window.location?.href) return true;
  try {
    const resolved = new URL(trimmed, window.location.href);
    return resolved.origin !== window.location.origin;
  } catch {
    return true;
  }
}

async function quoteMediaToActiveComposer({ src, name, path, isSvg = false, isRemote = false }) {
  const readActiveTabIndex = (st) => (Number.isInteger(st?.activeTabIndex) ? st.activeTabIndex : 0);
  const dispatchQuoteFill = (payload, targetKey, targetTabIndex) => {
    if (!targetKey) {
      showChatLinkNotice('当前输入框已锁定或不可编辑，无法引用', 'warn');
      return;
    }
    let handledRes = null;
    const detail = {
      ...payload,
      targetKey,
      requireEditable: true,
      onHandled: (res) => { handledRes = res || { ok: false }; },
    };
    if (Number.isInteger(targetTabIndex)) detail.targetTabIndex = targetTabIndex;
    window.dispatchEvent(new CustomEvent('cgui:composer-fill', { detail }));
    if (handledRes?.ok) {
      showChatLinkNotice('已引用到输入框', 'info');
    } else {
      showChatLinkNotice('当前输入框已锁定或不可编辑，无法引用', 'warn');
    }
  };
  if (path) {
    const stNow = useStore.getState();
    const targetKey = focusedComposerKey(stNow);
    const targetTabIndex = readActiveTabIndex(stNow);
    const label = safeMediaBasename(path) || name || '图片';
    dispatchQuoteFill({
      chips: [{
        kind: 'file-ref',
        filePath: path,
        title: label,
        label,
      }],
      appendChips: true,
    }, targetKey, targetTabIndex);
    return;
  }
  if (!src) {
    showChatLinkNotice('当前图片暂不支持直接引用到输入框', 'warn');
    return;
  }
  let file = null;
  if (src.startsWith('data:')) {
    file = dataUrlToFile(src, name || (isSvg ? 'image.svg' : 'image.png'));
  } else {
    try {
      const useRemoteSafe = Boolean(isRemote || isCrossOriginUrl(src));
      const resp = await fetch(
        src,
        useRemoteSafe ? { mode: 'cors', referrerPolicy: 'no-referrer', credentials: 'omit' } : undefined,
      );
      if (resp.ok) {
        const blob = await resp.blob();
        const ext = (blob.type || '').includes('svg') ? 'svg' : ((blob.type || '').split('/')[1] || 'png');
        const fname = name && /\.[A-Za-z0-9]{1,6}$/.test(name) ? name : `${name || 'image'}.${ext}`;
        file = new File([blob], fname, { type: blob.type || 'image/png' });
      }
    } catch {}
  }
  if (!file) {
    showChatLinkNotice('当前图片暂不支持直接引用到输入框', 'warn');
    return;
  }
  const latestState = useStore.getState();
  const latestTargetKey = focusedComposerKey(latestState);
  const latestTabIndex = readActiveTabIndex(latestState);
  dispatchQuoteFill({ uploadFiles: [file] }, latestTargetKey, latestTabIndex);
}

// ── 引用计数共享 blob:/SVG 加载 Hook ────────────────────────────────────────────
function useAcquiredInlineMedia(streamUrl, { isSvg = false, enabled = true, authScopeKey = undefined } = {}) {
  const [state, setState] = useState({ status: enabled && streamUrl ? 'loading' : 'idle', src: '' });

  useEffect(() => {
    if (!enabled || !streamUrl) {
      setState({ status: 'idle', src: '' });
      return undefined;
    }
    let cancelled = false;
    let acquired = false;
    const ac = new AbortController();
    setState((prev) => (prev.status === 'ok' && prev.src ? prev : { status: 'loading', src: '' }));

    acquireInlineMediaBlob(streamUrl, {
      isSvg,
      signal: ac.signal,
      authScopeKey,
    }).then((res) => {
      if (cancelled) {
        if (res?.ok && !isSvg) {
          releaseInlineMediaBlob(streamUrl, { authScopeKey });
        }
        return;
      }
      if (res?.ok && res.src) {
        if (!isSvg) acquired = true;
        setState({ status: 'ok', src: res.src });
      } else {
        setState({ status: 'failed', src: '' });
      }
    });

    return () => {
      cancelled = true;
      ac.abort();
      if (acquired) {
        acquired = false;
        releaseInlineMediaBlob(streamUrl, { authScopeKey });
      }
    };
  }, [streamUrl, isSvg, enabled, authScopeKey]);

  return state;
}

// ── r361b: 公网受限模式下白名单交付工具 MEDIA_FORBIDDEN 极简脱敏条（纯本机已废除灰条） ──
function RestrictedDeliveryRedactedCard({ displayName: propDisplayName = '', mediaKind = 'image' }) {
  const displayName = propDisplayName || '媒体文件';
  const KindIcon = mediaKind === 'video' ? Film : (mediaKind === 'audio' ? Music : ImageIcon);
  return (
    <div
      data-testid="out-of-workspace-media-card"
      data-restricted="1"
      className="rounded-lg border border-canvas-deep bg-canvas-warm/80 px-3 py-2 text-[length:var(--fs-meta)] font-body text-ink-soft flex items-center gap-2 max-w-full min-w-0"
    >
      <KindIcon size={14} className="text-accent shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="font-mono text-ink truncate" title={displayName}>
          {displayName}
        </div>
        <div className="text-[length:var(--fs-meta)] text-ink-faint truncate">
          工作区外媒体产物（远程受限模式已脱敏）
        </div>
      </div>
    </div>
  );
}

const DEFAULT_CHAT_INLINE_MEDIA_CTX = Object.freeze({
  enabled: false,
  workspaceRoot: '',
  sessionId: '',
  authScopeKey: 'default',
  isTurnActive: false,
  shouldProbe: false,
  canQuote: false,
  isRestricted: true,
  useRemoteThumb: false,
  promotedMediaKeys: new Set(),
  groupMediaByKey: new Map(),
  onQuoteToComposer: null,
  registerBodyImage: null,
  unregisterBodyImage: null,
  reportBodyDeliveryStatus: null,
  openLightboxByKey: null,
  openGroupLightbox: null,
});

export const ChatInlineMediaContext = createContext(DEFAULT_CHAT_INLINE_MEDIA_CTX);

// ── 公共动作：点击「在右侧文件面板打开」（含他项目锁定保护、跨根标记与本机 sessionId 透传） ──
export function openInlineMediaInFilePanel({ path, workspaceRoot = '', sessionId = '' }) {
  if (!path) return;
  const locked = getLockedPanelScope();
  if (locked && locked.projectPath) {
    const lockedKey = normalizePathKeyForCompare(locked.projectPath);
    const currentWsKey = normalizePathKeyForCompare(workspaceRoot);
    const insideLocked = isPathStrictlyInside(path, locked.projectPath);
    if (!insideLocked && (!currentWsKey || lockedKey !== currentWsKey)) {
      showChatLinkNotice('右侧面板已锁定到其他工作区，请先解锁后再打开该文件', 'warn');
      return;
    }
  }
  const insideCurrentWs = Boolean(workspaceRoot && isPathStrictlyInside(path, workspaceRoot));
  const effSid = isUuidString(sessionId) ? sessionId.trim() : '';
  const detail = {
    path,
    projectPath: workspaceRoot || '',
    mediaScope: 'inline',
    inlineWithin: workspaceRoot || '',
    inlineSessionId: effSid,
    outsideWorkspace: !insideCurrentWs,
    nonce: createLinkEventNonce(),
    ts: Date.now(),
  };
  if (typeof window !== 'undefined') {
    window.__cguiPendingFileSelect = detail;
    window.dispatchEvent(new CustomEvent('cgui:open-panel', {
      detail: { id: 'files', panel: 'files', forceOpen: true },
    }));
    window.dispatchEvent(new CustomEvent('cgui:files-select', { detail }));
  }
}

// ── 公共 Hook：外层 .chat-turn-block + [data-chat-scroll] 统一视口懒探测（守住 32 轮零提前探测） ──
const REVEAL_ROOT_MARGIN_PX = 400;

function useTurnViewportReveal(isActive, hasUnprobed) {
  const [sentinelEl, setSentinelEl] = useState(null);
  const [revealed, setRevealed] = useState(() => Boolean(isActive));

  useEffect(() => {
    if (isActive && !revealed) {
      setRevealed(true);
    }
  }, [isActive, revealed]);

  useEffect(() => {
    if (revealed || !hasUnprobed || !sentinelEl) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      setRevealed(true);
      return undefined;
    }
    const rootEl = sentinelEl.closest?.('[data-chat-scroll]') || null;
    const targetEl = sentinelEl.closest?.('.chat-turn-block') || sentinelEl;
    let done = false;
    let rafId = 0;
    let armRafId = 0;
    let io = null;
    let listenersBound = false;

    const triggerReveal = () => {
      if (done) return;
      done = true;
      setRevealed(true);
    };

    const checkRect = () => {
      rafId = 0;
      if (done) return;
      const rect = targetEl.getBoundingClientRect();
      // 跳过尚未完成布局或零高/零宽的节点与滚动容器，防止全部屏外块塌缩在顶部一次性误触发
      if (rect.width <= 0 || rect.height <= 0) return;
      const rootRect = rootEl
        ? rootEl.getBoundingClientRect()
        : { top: 0, bottom: window.innerHeight || 0, height: window.innerHeight || 0 };
      if ((rootRect.height ?? (rootRect.bottom - rootRect.top)) <= 0) return;
      if (rect.bottom >= rootRect.top - REVEAL_ROOT_MARGIN_PX && rect.top <= rootRect.bottom + REVEAL_ROOT_MARGIN_PX) {
        triggerReveal();
      }
    };

    const scheduleCheck = () => {
      if (done || rafId) return;
      rafId = window.requestAnimationFrame(checkRect);
    };

    const scrollTarget = rootEl || window;

    // 延后 1 帧再挂接 IntersectionObserver 与首轮位置探测，等待父级 SessionDetail 同帧 rAF 将
    // 刚打开的长会话 scrollTop 落到底部，彻底避免 scrollTop=0 首帧把顶部屏外轮次一并误触发。
    armRafId = window.requestAnimationFrame(() => {
      armRafId = 0;
      if (done) return;
      io = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => (
            entry.isIntersecting
            && entry.boundingClientRect.width > 0
            && entry.boundingClientRect.height > 0
            && (!entry.rootBounds || entry.rootBounds.height > 0)
          ))) {
            io?.disconnect();
            triggerReveal();
          }
        },
        { root: rootEl, rootMargin: `${REVEAL_ROOT_MARGIN_PX}px 0px` },
      );
      io.observe(targetEl);

      scheduleCheck();
      scrollTarget.addEventListener('scroll', scheduleCheck, { passive: true });
      targetEl.addEventListener('contentvisibilityautostatechange', scheduleCheck);
      listenersBound = true;
    });

    return () => {
      done = true;
      if (armRafId) window.cancelAnimationFrame(armRafId);
      if (rafId) window.cancelAnimationFrame(rafId);
      io?.disconnect();
      if (listenersBound) {
        scrollTarget.removeEventListener('scroll', scheduleCheck);
        targetEl.removeEventListener('contentvisibilityautostatechange', scheduleCheck);
      }
    };
  }, [revealed, hasUnprobed, sentinelEl]);

  return { sentinelRef: setSentinelEl, revealed };
}

// ── 公共子组件：视频与音频原生播放器（限宽 + var(--app-h) 限高禁裸 vh + 绝不自动播放） ──
const MEDIA_ERROR_RETRY_DELAYS = [500, 1500];

function InlineMediaVideo({ streamUrl, fileName, path, workspaceRoot, sessionId = '', inMarkdown = true, isRestricted = false }) {
  const videoRef = useRef(null);
  const disposedRef = useRef(false);
  const retryTimerRef = useRef(0);
  const [retryCount, setRetryCount] = useState(0);
  const [audioOnlyWebm, setAudioOnlyWebm] = useState(false);
  const {
    canReveal: showRevealBtn,
    revealing,
    triggerReveal,
  } = useRevealFile(path, {
    enabled: Boolean(path && !isRestricted),
    onError: (msg) => showChatLinkNotice(msg || '定位文件失败', 'warn'),
  });

  const isWebm = /\.webm$/i.test(fileName || path || '');

  const handleReveal = useCallback((e) => {
    e.stopPropagation();
    void triggerReveal();
  }, [triggerReveal]);

  useEffect(() => {
    disposedRef.current = false;
    setAudioOnlyWebm(false);
    return () => {
      disposedRef.current = true;
      clearTimeout(retryTimerRef.current);
      const el = videoRef.current;
      if (el) {
        el.onerror = null;
        try { el.pause(); } catch {}
        try { el.removeAttribute('src'); } catch {}
        try { el.load(); } catch {}
      }
    };
  }, [streamUrl]);

  const handleLoadedMetadata = useCallback((ev) => {
    if (disposedRef.current) return;
    const el = ev.currentTarget;
    if (isWebm && el.videoWidth === 0 && el.videoHeight === 0) {
      setAudioOnlyWebm(true);
    }
  }, [isWebm]);

  const handleError = useCallback((ev) => {
    if (disposedRef.current) return;
    const el = ev.currentTarget;
    if (!el || !el.getAttribute('src')) return;
    if (retryCount < MEDIA_ERROR_RETRY_DELAYS.length) {
      const delay = MEDIA_ERROR_RETRY_DELAYS[retryCount];
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = setTimeout(() => {
        if (disposedRef.current) return;
        setRetryCount((n) => n + 1);
      }, delay);
    }
  }, [retryCount]);

  return (
    <span
      data-testid="inline-media-video"
      data-audio-only-webm={audioOnlyWebm ? '1' : undefined}
      className={`block ${inMarkdown ? 'my-2' : ''} rounded-lg border border-canvas-deep bg-canvas-warm/70 overflow-hidden max-w-[min(100%,40rem)] w-full`}
    >
      <span className="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-canvas-deep/60 text-[length:var(--fs-meta)] text-ink-soft min-w-0">
        <span className="flex items-center gap-1.5 min-w-0">
          {audioOnlyWebm ? <Music size={14} className="text-accent shrink-0" /> : <Film size={14} className="text-accent shrink-0" />}
          <span className="truncate font-mono" title={isRestricted ? fileName : (path || fileName)}>{fileName}</span>
        </span>
        {path && !isRestricted && (
          <span className="inline-flex items-center gap-1 shrink-0">
            {showRevealBtn && (
              <button
                type="button"
                data-testid="inline-media-reveal-btn"
                disabled={revealing}
                onClick={(e) => void handleReveal(e)}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] text-ink-muted hover:text-accent hover:bg-canvas-deep/60 disabled:opacity-40 transition-colors shrink-0"
                title="打开所在路径"
                aria-label="打开所在路径"
              >
                <FolderOpen size={14} />
                <span>打开所在路径</span>
              </button>
            )}
            <button
              type="button"
              data-testid="inline-media-open-file"
              onClick={(e) => {
                e.stopPropagation();
                openInlineMediaInFilePanel({ path, workspaceRoot, sessionId });
              }}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] text-ink-muted hover:text-accent hover:bg-canvas-deep/60 transition-colors shrink-0"
              title="在右侧文件面板打开"
            >
              <PanelRight size={14} />
              <span>在右侧文件面板打开</span>
            </button>
          </span>
        )}
      </span>
      <span className={audioOnlyWebm ? 'block px-2.5 py-2' : 'bg-black/90 flex items-center justify-center'}>
        <video
          key={`${streamUrl}#${retryCount}`}
          ref={videoRef}
          src={streamUrl}
          controls
          preload="metadata"
          playsInline
          onLoadedMetadata={handleLoadedMetadata}
          onError={handleError}
          className={
            audioOnlyWebm
              ? 'w-full h-12 max-h-14 block rounded'
              : 'max-h-[min(calc(var(--app-h)*0.48),360px)] max-w-full w-auto h-auto mx-auto block'
          }
        />
      </span>
    </span>
  );
}

function InlineMediaAudio({ streamUrl, fileName, path, workspaceRoot, sessionId = '', inMarkdown = true, isRestricted = false }) {
  const audioRef = useRef(null);
  const disposedRef = useRef(false);
  const retryTimerRef = useRef(0);
  const [retryCount, setRetryCount] = useState(0);
  const {
    canReveal: showRevealBtn,
    revealing,
    triggerReveal,
  } = useRevealFile(path, {
    enabled: Boolean(path && !isRestricted),
    onError: (msg) => showChatLinkNotice(msg || '定位文件失败', 'warn'),
  });

  const handleReveal = useCallback((e) => {
    e.stopPropagation();
    void triggerReveal();
  }, [triggerReveal]);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      clearTimeout(retryTimerRef.current);
      const el = audioRef.current;
      if (el) {
        el.onerror = null;
        try { el.pause(); } catch {}
        try { el.removeAttribute('src'); } catch {}
        try { el.load(); } catch {}
      }
    };
  }, [streamUrl]);

  const handleError = useCallback((ev) => {
    if (disposedRef.current) return;
    const el = ev.currentTarget;
    if (!el || !el.getAttribute('src')) return;
    if (retryCount < MEDIA_ERROR_RETRY_DELAYS.length) {
      const delay = MEDIA_ERROR_RETRY_DELAYS[retryCount];
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = setTimeout(() => {
        if (disposedRef.current) return;
        setRetryCount((n) => n + 1);
      }, delay);
    }
  }, [retryCount]);

  return (
    <span
      data-testid="inline-media-audio"
      className={`block ${inMarkdown ? 'my-2' : ''} rounded-lg border border-canvas-deep bg-canvas-warm/70 px-2.5 py-2 space-y-1.5 max-w-lg w-full`}
    >
      <span className="flex items-center justify-between gap-2 text-[length:var(--fs-meta)] text-ink-soft min-w-0">
        <span className="flex items-center gap-1.5 min-w-0">
          <Music size={14} className="text-accent shrink-0" />
          <span className="truncate font-mono" title={isRestricted ? fileName : (path || fileName)}>{fileName}</span>
        </span>
        {path && !isRestricted && (
          <span className="inline-flex items-center gap-1 shrink-0">
            {showRevealBtn && (
              <button
                type="button"
                data-testid="inline-media-reveal-btn"
                disabled={revealing}
                onClick={(e) => void handleReveal(e)}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] text-ink-muted hover:text-accent hover:bg-canvas-deep/60 disabled:opacity-40 transition-colors shrink-0"
                title="打开所在路径"
                aria-label="打开所在路径"
              >
                <FolderOpen size={14} />
                <span>打开所在路径</span>
              </button>
            )}
            <button
              type="button"
              data-testid="inline-media-open-file"
              onClick={(e) => {
                e.stopPropagation();
                openInlineMediaInFilePanel({ path, workspaceRoot, sessionId });
              }}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] text-ink-muted hover:text-accent hover:bg-canvas-deep/60 transition-colors shrink-0"
              title="在右侧文件面板打开"
            >
              <PanelRight size={14} />
              <span>在右侧文件面板打开</span>
            </button>
          </span>
        )}
      </span>
      <audio
        key={`${streamUrl}#${retryCount}`}
        ref={audioRef}
        src={streamUrl}
        controls
        preload="metadata"
        onError={handleError}
        className="w-full max-w-full block h-9"
      />
    </span>
  );
}

// ── 远程外链防外带安全占位卡 ────────────────────────────────────────────────────────
function RemoteMediaBlockedCard({ target, alt, onConfirmImage }) {
  const [copied, setCopied] = useState(false);
  const isAv = target.remoteKind === 'av';

  const handleCopy = async () => {
    const ok = await copyText(target.url);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <span
      data-testid="remote-media-blocked"
      data-remote-kind={target.remoteKind}
      className="block my-2 rounded-lg border border-canvas-deep bg-canvas-warm/80 px-3 py-2 text-[length:var(--fs-ui)] font-body text-ink-soft max-w-full"
    >
      <span className="flex items-start gap-2 min-w-0">
        <ShieldAlert size={14} className="text-amber-600 shrink-0 mt-0.5" />
        <span className="block flex-1 min-w-0 space-y-1">
          <span className="flex items-center flex-wrap gap-x-2 gap-y-0.5">
            <span className="font-medium text-ink">
              {isAv ? '已阻止自动加载远程音视频外链' : '已阻止自动加载远程图片'}
            </span>
            {alt && <span className="text-[length:var(--fs-meta)] text-ink-muted truncate max-w-[240px]">({alt})</span>}
          </span>
          <span className="block text-[length:var(--fs-meta)] font-mono text-ink-muted truncate" title={`${target.displayOrigin}${target.displayPath}`}>
            来源：{target.displayOrigin}{target.displayPath}
          </span>
          <span className="block text-[length:var(--fs-meta)] text-ink-faint">
            {isAv
              ? '为防止外部媒体外带隐私或 Referer，外链音视频不在消息流内联播放，可复制链接或在外部浏览器打开。'
              : '默认阻断外链请求以防止提示词注入外带信息；确认来源可信后再加载（不携带 Referer）。'}
          </span>
          <span className="flex items-center flex-wrap gap-2 pt-1">
            {!isAv && onConfirmImage && (
              <button
                type="button"
                data-testid="remote-media-load-btn"
                onClick={() => onConfirmImage(target.url)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-accent-muted bg-accent-subtle/50 text-accent hover:bg-accent-subtle text-[length:var(--fs-meta)] font-medium transition-colors"
              >
                <ImageIcon size={14} />
                <span>加载此图片</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas text-ink-muted hover:text-ink text-[length:var(--fs-meta)] transition-colors"
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              <span>{copied ? '已复制' : '复制链接'}</span>
            </button>
            {isAv && (
              <a
                href={target.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  e.preventDefault();
                  openExternalUrl(target.url);
                }}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas text-ink-muted hover:text-accent text-[length:var(--fs-meta)] transition-colors"
              >
                <ExternalLink size={14} />
                <span>在外部浏览器打开</span>
              </a>
            )}
          </span>
        </span>
      </span>
    </span>
  );
}

// ── 辅助：根据 fit 模式返回 <img> class ──────────────────────────────────────────
function adaptiveImgClassForFit(fit) {
  switch (fit) {
    case 'exact':
      return 'w-full h-full object-contain block cursor-zoom-in';
    case 'cover-top':
      return 'w-full h-full object-cover object-top block cursor-zoom-in';
    case 'cover-center':
      return 'w-full h-full object-cover object-center block cursor-zoom-in';
    case 'natural-contain':
    case 'contain':
      return 'max-w-full max-h-full w-auto h-auto object-contain block cursor-zoom-in';
    default:
      return 'max-w-full max-h-full w-auto h-auto object-contain block cursor-zoom-in';
  }
}

// ── 卡片紧凑纯图标底栏（适配最小 112px 宽竖图零溢出） ────────────────────────────
function ImageCardFooterBar({
  fileName,
  path,
  workspaceRoot,
  sessionId = '',
  src,
  originalSrc = '',
  isSvg = false,
  usedFallback = false,
  canQuote = true,
  isRestricted = false,
  onQuoteToComposer = null,
}) {
  const [copiedImg, setCopiedImg] = useState(false);
  const showOpenBtn = Boolean(path && !usedFallback && !isRestricted);
  const {
    canReveal: showRevealBtn,
    revealing,
    triggerReveal,
  } = useRevealFile(path, {
    enabled: Boolean(!isRestricted && !usedFallback),
    onError: (msg) => showChatLinkNotice(msg || '定位文件失败', 'warn'),
  });
  const label = fileName || '图片';
  const titleText = isRestricted ? label : (path || label);

  const handleReveal = (e) => {
    e.stopPropagation();
    void triggerReveal();
  };

  const handleCardCopy = (e) => {
    e.stopPropagation();
    copyImageToClipboardSync({
      src: originalSrc || src,
      isSvg,
      isRemote: false,
      onSuccess: () => { setCopiedImg(true); setTimeout(() => setCopiedImg(false), 1600); },
      onFallbackSvg: () => { setCopiedImg(true); setTimeout(() => setCopiedImg(false), 1600); },
      onError: (msg) => showChatLinkNotice(msg || '复制图片失败', 'warn'),
    });
  };

  return (
    <span className="flex items-center justify-between gap-1 px-1 py-1 border-t border-canvas-deep/60 bg-canvas-warm/80 text-[length:var(--fs-meta)] text-ink-soft min-w-0">
      <span className="min-w-[24px] flex-1 truncate font-mono" title={titleText}>
        {label}
      </span>
      <span className="inline-flex items-center gap-0 shrink-0">
        <button
          type="button"
          data-testid="inline-media-copy-btn"
          onClick={handleCardCopy}
          title="复制图片"
          aria-label="复制图片"
          className="w-4 h-4 inline-flex items-center justify-center rounded text-ink-muted hover:text-ink hover:bg-canvas-deep/60 transition-colors shrink-0"
        >
          {copiedImg ? <Check size={12} className="text-success" /> : <Copy size={12} />}
        </button>
        {onQuoteToComposer && (
          <button
            type="button"
            data-testid="inline-media-quote-btn"
            disabled={!canQuote || isRestricted}
            onClick={(e) => {
              e.stopPropagation();
              if (!canQuote || isRestricted) return;
              onQuoteToComposer({
                src,
                name: label,
                path: usedFallback ? '' : path,
                isSvg,
                isRemote: false,
              });
            }}
            title={!canQuote || isRestricted ? '当前会话只读或已归档，不可引用' : '引用到输入框'}
            aria-label="引用到输入框"
            className="w-4 h-4 inline-flex items-center justify-center rounded text-ink-muted hover:text-accent hover:bg-canvas-deep/60 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0"
          >
            <CornerLeftUp size={12} />
          </button>
        )}
        {showOpenBtn && (
          <button
            type="button"
            data-testid="inline-media-open-file"
            onClick={(e) => {
              e.stopPropagation();
              openInlineMediaInFilePanel({ path, workspaceRoot, sessionId });
            }}
            title="在右侧文件面板打开"
            aria-label="在右侧文件面板打开"
            className="w-4 h-4 inline-flex items-center justify-center rounded text-ink-muted hover:text-accent hover:bg-canvas-deep/60 transition-colors shrink-0"
          >
            <PanelRight size={12} />
          </button>
        )}
        {showRevealBtn && (
          <button
            type="button"
            data-testid="inline-media-reveal-btn"
            disabled={revealing}
            onClick={handleReveal}
            title="打开所在路径"
            aria-label="打开所在路径"
            className="w-4 h-4 inline-flex items-center justify-center rounded text-ink-muted hover:text-accent hover:bg-canvas-deep/60 disabled:opacity-40 transition-colors shrink-0"
          >
            <FolderOpen size={12} />
          </button>
        )}
      </span>
    </span>
  );
}

// ── 本地图片卡片（走引用计数 blob: 池 + 三段自然比例贴宽 + 同名覆写刷新） ────────────
function LoadedLocalImageCard({
  streamUrl,
  dedupeKey = '',
  probeVer = '',
  isSvg,
  fileName,
  path,
  workspaceRoot,
  sessionId = '',
  authScopeKey = 'default',
  alt,
  title,
  fallbackSrc = '',
  single = false,
  inMarkdown = true,
  rowH = ADAPTIVE_ROW_HEIGHT_DEFAULT,
  dimCacheKey = '',
  onNaturalDim = null,
  lightboxKey,
  onSrcReady,
  onOpenLightbox,
  canQuote = true,
  isRestricted = false,
  useRemoteThumb = false,
  onQuoteToComposer = null,
}) {
  const [verNonce, setVerNonce] = useState(probeVer || '');
  const effDimKey = dimCacheKey || dedupeKey || streamUrl;
  const [dim, setDim] = useState(() => getCachedNaturalDim(effDimKey));

  useEffect(() => {
    if (probeVer) setVerNonce(probeVer);
  }, [probeVer]);

  useEffect(() => {
    if (!dedupeKey) return undefined;
    let alive = true;
    return subscribeInlineMediaKey(dedupeKey, () => {
      probeInlineMedia(streamUrl, { authScopeKey }).then((res) => {
        if (!alive || res?.aborted) return;
        if (res?.ok) setVerNonce(res.ver || String(Date.now()));
      });
    });
  }, [dedupeKey, streamUrl, authScopeKey]);

  const originalUrl = stripInlineMediaThumbParams(
    verNonce ? appendMediaVersionParam(streamUrl, verNonce) : streamUrl,
  );
  const shouldUseThumb = Boolean(useRemoteThumb && !isSvg && isThumbnailableImagePath(path || fileName));
  const displayUrl = shouldUseThumb
    ? appendInlineMediaThumbParams(originalUrl, REMOTE_BUBBLE_THUMB_WIDTH)
    : originalUrl;
  const blobState = useAcquiredInlineMedia(displayUrl, { isSvg, enabled: true, authScopeKey });

  const resolvedSrc = blobState.status === 'ok'
    ? blobState.src
    : (blobState.status === 'failed' && fallbackSrc ? fallbackSrc : '');
  const usedFallback = blobState.status === 'failed' && Boolean(fallbackSrc);

  useEffect(() => {
    if (resolvedSrc) {
      onSrcReady?.(lightboxKey, {
        src: resolvedSrc,
        streamUrl: usedFallback ? '' : originalUrl,
        hasThumbPreview: Boolean(shouldUseThumb && !usedFallback),
        srcKind: usedFallback ? 'data' : 'local',
        dataUrl: usedFallback ? resolvedSrc : (isSvg ? resolvedSrc : ''),
        dedupeKey: dedupeKey || '',
        name: fileName || alt || '图片',
        path: usedFallback ? '' : path,
        isSvg,
        isRemote: false,
        authScopeKey,
      });
    } else if (blobState.status === 'failed') {
      onSrcReady?.(lightboxKey, null);
    }
    return () => {
      onSrcReady?.(lightboxKey, null);
    };
  }, [resolvedSrc, usedFallback, originalUrl, shouldUseThumb, dedupeKey, fileName, alt, path, isSvg, authScopeKey, lightboxKey, blobState.status, onSrcReady]);

  const handleImgLoad = useCallback((e) => {
    const nw = e.currentTarget?.naturalWidth || 0;
    const nh = e.currentTarget?.naturalHeight || 0;
    if (nw > 0 && nh > 0) {
      setCachedNaturalDim(effDimKey, nw, nh);
      setDim((prev) => (prev && prev.nw === nw && prev.nh === nh ? prev : { nw, nh }));
      onNaturalDim?.(lightboxKey, nw, nh);
    }
  }, [effDimKey, lightboxKey, onNaturalDim]);

  if (blobState.status === 'failed' && !fallbackSrc) return null;

  const sizing = !single
    ? computeAdaptiveImageCardSize(dim?.nw, dim?.nh, { rowH })
    : null;

  if (!resolvedSrc) {
    return (
      <span
        className={`block rounded-lg border border-canvas-deep/70 bg-canvas-warm/50 animate-pulse ${
          single ? `h-40 w-64 max-w-full ${inMarkdown ? 'my-2' : ''}` : ''
        }`}
        style={!single ? { width: `${sizing.cardW}px`, maxWidth: '100%', aspectRatio: `${sizing.cardW} / ${sizing.boxH}` } : undefined}
        aria-hidden="true"
      />
    );
  }

  return (
    <span
      data-testid="inline-media-image"
      data-media-name={fileName || alt || undefined}
      data-media-ver={verNonce || undefined}
      data-media-fit={sizing ? sizing.fit : 'single'}
      style={!single ? { width: `${sizing.cardW}px`, maxWidth: '100%' } : undefined}
      className={`group/media overflow-hidden rounded-lg border border-canvas-deep bg-canvas-warm/40 ${
        single ? `inline-flex flex-col w-fit min-w-[140px] max-w-full ${inMarkdown ? 'my-2' : ''} align-top` : 'flex flex-col shrink-0'
      }`}
    >
      <span
        data-testid="inline-media-image-box"
        className={
          single
            ? 'flex items-center justify-center p-1 bg-canvas-warm/50'
            : 'w-full flex items-center justify-center overflow-hidden bg-canvas-warm/60'
        }
        style={!single ? { aspectRatio: `${sizing.cardW} / ${sizing.boxH}` } : undefined}
      >
        <img
          src={resolvedSrc}
          alt={alt || fileName || ''}
          title={title || (isRestricted ? (fileName || alt || '') : (path || fileName)) || undefined}
          onLoad={handleImgLoad}
          onClick={() => onOpenLightbox?.(lightboxKey)}
          className={
            single
              ? 'block w-auto h-auto max-w-full max-h-[360px] object-contain cursor-zoom-in'
              : adaptiveImgClassForFit(sizing.fit)
          }
        />
      </span>
      <ImageCardFooterBar
        fileName={fileName || alt || '图片'}
        path={path}
        workspaceRoot={workspaceRoot}
        sessionId={sessionId}
        src={resolvedSrc}
        originalSrc={shouldUseThumb && !usedFallback ? originalUrl : ''}
        isSvg={isSvg}
        usedFallback={usedFallback}
        canQuote={canQuote}
        isRestricted={isRestricted}
        onQuoteToComposer={onQuoteToComposer}
      />
    </span>
  );
}

// ── 内存图片卡片（支持三段自然比例贴宽 + 单图贴框） ────────────────────────────
function MemoryImageCard({
  item,
  single = false,
  rowH = ADAPTIVE_ROW_HEIGHT_DEFAULT,
  onNaturalDim = null,
  onOpenLightbox,
  canQuote = true,
  isRestricted = false,
  onQuoteToComposer = null,
}) {
  const [dim, setDim] = useState(() => getCachedNaturalDim(item.key));

  const handleLoad = useCallback((e) => {
    const nw = e.currentTarget?.naturalWidth || 0;
    const nh = e.currentTarget?.naturalHeight || 0;
    if (nw > 0 && nh > 0) {
      setCachedNaturalDim(item.key, nw, nh);
      setDim((prev) => (prev && prev.nw === nw && prev.nh === nh ? prev : { nw, nh }));
      onNaturalDim?.(item.key, nw, nh);
    }
  }, [item.key, onNaturalDim]);

  const sizing = !single ? computeAdaptiveImageCardSize(dim?.nw, dim?.nh, { rowH }) : null;

  return (
    <div
      data-testid="inline-media-image"
      data-media-name={item.name}
      data-media-fit={sizing ? sizing.fit : 'single'}
      style={!single ? { width: `${sizing.cardW}px`, maxWidth: '100%' } : undefined}
      className={`relative overflow-hidden rounded-lg border border-canvas-deep bg-canvas-warm/40 flex flex-col ${
        single ? 'inline-flex w-fit min-w-[140px] max-w-full' : 'shrink-0'
      }`}
    >
      <div
        data-testid="inline-media-image-box"
        className={
          single
            ? 'flex items-center justify-center p-1 bg-canvas-warm/50'
            : 'w-full flex items-center justify-center overflow-hidden bg-canvas-warm/60'
        }
        style={!single ? { aspectRatio: `${sizing.cardW} / ${sizing.boxH}` } : undefined}
      >
        <img
          src={item.src}
          alt={item.name}
          onLoad={handleLoad}
          onClick={() => onOpenLightbox?.(item.key)}
          className={
            single
              ? 'block w-auto h-auto max-w-full max-h-[360px] object-contain cursor-zoom-in'
              : adaptiveImgClassForFit(sizing.fit)
          }
        />
      </div>
      <ImageCardFooterBar
        fileName={item.name}
        path=""
        workspaceRoot=""
        src={item.src}
        isSvg={item.isSvg}
        usedFallback={false}
        canQuote={canQuote}
        isRestricted={isRestricted}
        onQuoteToComposer={onQuoteToComposer}
      />
    </div>
  );
}

// ── 正文缺失/不可读图片静默降级为普通文件链接或纯文本脱敏标签 ────────────────────────
function MarkdownInlineMediaFallback({ target, basePath, workspaceRoot, isRestricted }) {
  const safeName = safeMediaBasename(target.path) || target.fileName || '媒体文件';
  const insideWs = Boolean(!isRestricted && workspaceRoot && isPathStrictlyInside(target.path, workspaceRoot));
  if (insideWs) {
    return (
      <MarkdownLink
        href={target.path}
        basePath={basePath}
        foldedLabel={safeName}
      >
        {safeName}
      </MarkdownLink>
    );
  }
  const KindIcon = target.mediaKind === 'video' ? Film : (target.mediaKind === 'audio' ? Music : ImageIcon);
  return (
    <span
      data-testid="inline-media-fallback-label"
      title={safeName}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-canvas-warm/70 border border-canvas-deep/60 text-[length:var(--fs-meta)] font-mono text-ink-soft align-baseline max-w-full"
    >
      <KindIcon size={12} className="shrink-0 text-ink-muted" />
      <span className="truncate">{safeName}</span>
    </span>
  );
}

// ── 来源 1：正文内联媒体渲染器（MarkdownRenderer.jsx 的 img 槽委托目标） ────────────────
export function MarkdownInlineMedia({ src, alt, title, width, height, basePath, isStreaming = false }) {
  const ctx = useContext(ChatInlineMediaContext);

  // 未启用聊天媒体上下文（文件预览/产物抽屉/SSR 单测）：严格保持原 MarkdownRenderer <img> 0 字节变动
  if (!ctx?.enabled) {
    const resolved = resolveImageSrc(src, basePath);
    const oversized = oversizedImageDataNote(resolved);
    if (oversized) {
      return (
        <div className="my-3 rounded border border-canvas-deep bg-canvas-warm px-3 py-2 text-[length:var(--fs-ui)] text-ink-muted flex items-center gap-1.5">
          <ImageIcon size={14} className="shrink-0 text-ink-faint" />
          <span>{alt || '图片'} — {oversized}</span>
        </div>
      );
    }
    const nw = Number(width);
    const nh = Number(height);
    const ratioStyle = Number.isFinite(nw) && nw > 0 && Number.isFinite(nh) && nh > 0
      ? { aspectRatio: `${nw} / ${nh}` }
      : undefined;
    return (
      <img
        src={resolved}
        alt={alt || ''}
        title={title}
        width={Number.isFinite(nw) && nw > 0 ? nw : undefined}
        height={Number.isFinite(nh) && nh > 0 ? nh : undefined}
        style={ratioStyle}
        loading="lazy"
        className="block max-w-full max-h-[360px] w-auto h-auto object-contain my-3 rounded border border-canvas-deep bg-canvas-warm/40"
      />
    );
  }

  return (
    <MarkdownChatInlineMediaInner
      src={src}
      alt={alt}
      title={title}
      basePath={basePath}
      isStreaming={isStreaming}
      ctx={ctx}
    />
  );
}

function MarkdownChatInlineMediaInner({ src, alt, title, basePath, isStreaming, ctx }) {
  const baseDir = basePath ? parentDirOfPath(basePath) : '';
  const target = useMemo(
    () => parseChatMediaTarget(src, {
      workspaceRoot: ctx.workspaceRoot,
      baseDir,
      sessionId: ctx.sessionId,
      isRestricted: ctx.isRestricted,
    }),
    [src, ctx.workspaceRoot, baseDir, ctx.sessionId, ctx.isRestricted],
  );

  const [confirmedUrl, setConfirmedUrl] = useState('');
  const [remoteLoadState, setRemoteLoadState] = useState('idle'); // 'idle' | 'ok' | 'failed'
  const instanceKeyRef = useRef(`body-${Math.random().toString(36).slice(2, 10)}`);
  const lightboxKey = target.kind === 'local'
    ? `body:${target.dedupeKey}`
    : `${instanceKeyRef.current}:${target.kind}`;
  const deliveryCandKey = target.kind === 'local'
    ? `body-local:${target.dedupeKey}`
    : (target.kind === 'remote' ? `body-remote:${target.url}` : `${instanceKeyRef.current}:data`);

  const isLocal = target.kind === 'local';
  const currentStreamUrl = isLocal ? target.streamUrl : '';
  const cachedProbe = isLocal ? peekProbeInlineMediaCache(currentStreamUrl, { authScopeKey: ctx.authScopeKey }) : null;
  const shouldProbe = Boolean(ctx.shouldProbe || isStreaming);

  const [probeState, setProbeState] = useState(() => ({
    url: currentStreamUrl,
    status: cachedProbe ? (cachedProbe.ok ? 'ok' : 'failed') : 'idle',
    httpStatus: cachedProbe?.status || 0,
    code: cachedProbe?.code || '',
    ver: cachedProbe?.ver || '',
  }));

  const effectiveProbe = !isLocal
    ? { status: 'idle', httpStatus: 0, code: '', ver: '' }
    : (cachedProbe && (cachedProbe.ok || !ctx.isTurnActive)
      ? {
        status: cachedProbe.ok ? 'ok' : 'failed',
        httpStatus: cachedProbe.status || 0,
        code: cachedProbe.code || '',
        ver: cachedProbe.ver || '',
      }
      : (probeState.url === currentStreamUrl ? probeState : { status: 'idle', httpStatus: 0, code: '', ver: '' }));

  useEffect(() => {
    if (!isLocal) return undefined;
    const hit = peekProbeInlineMediaCache(currentStreamUrl, { authScopeKey: ctx.authScopeKey });
    if (hit && (hit.ok || !ctx.isTurnActive)) {
      setProbeState({
        url: currentStreamUrl,
        status: hit.ok ? 'ok' : 'failed',
        httpStatus: hit.status || 0,
        code: hit.code || '',
        ver: hit.ver || '',
      });
      return undefined;
    }
    setProbeState({ url: currentStreamUrl, status: 'idle', httpStatus: 0, code: '', ver: '' });
    if (!shouldProbe) return undefined;

    let cancelled = false;
    const ac = new AbortController();
    probeInlineMedia(currentStreamUrl, {
      signal: ac.signal,
      cacheFailure: !ctx.isTurnActive,
      authScopeKey: ctx.authScopeKey,
    }).then((res) => {
      if (cancelled || res?.aborted) return;
      setProbeState({
        url: currentStreamUrl,
        status: res?.ok ? 'ok' : 'failed',
        httpStatus: res?.status || 0,
        code: res?.code || '',
        ver: res?.ver || '',
      });
    });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [isLocal, currentStreamUrl, shouldProbe, ctx.isTurnActive, ctx.authScopeKey]);

  const dataImageSrc = useMemo(() => {
    if (target.kind !== 'data-image' || target.oversized) return '';
    if (target.src) return target.src;
    if (target.isSvg && target.rawSvg) return buildStaticSvgDataUrl(target.rawSvg) || '';
    return '';
  }, [target]);

  const remoteConfirmed = target.kind === 'remote' && target.remoteKind === 'image' && confirmedUrl === target.url;

  // 向宿主统一交付 settle 表上报状态（卸载 cleanup 自动将残留 pending 置 suppressed 防死锁）
  useEffect(() => {
    const report = ctx.reportBodyDeliveryStatus;
    if (!report) return undefined;

    if (target.kind === 'blocked' || target.kind === 'unsupported') {
      return undefined;
    }
    if (target.kind === 'data-image') {
      if (!target.oversized && dataImageSrc) {
        report(deliveryCandKey, 'ok', null);
      } else {
        report(deliveryCandKey, 'suppressed', null);
      }
    } else if (target.kind === 'remote') {
      if (!remoteConfirmed) {
        report(deliveryCandKey, 'suppressed', null);
      } else if (remoteLoadState === 'ok') {
        report(deliveryCandKey, 'ok', null);
      } else if (remoteLoadState === 'failed') {
        report(deliveryCandKey, 'failed', null);
      } else {
        report(deliveryCandKey, 'pending', null);
      }
    } else if (isLocal) {
      if (effectiveProbe.status === 'ok') {
        report(deliveryCandKey, 'ok', target.dedupeKey);
      } else if (effectiveProbe.status === 'failed') {
        report(deliveryCandKey, 'failed', null);
      } else {
        report(deliveryCandKey, 'pending', null);
      }
    }

    return () => {
      report(deliveryCandKey, 'unmounted', null);
    };
  }, [ctx.reportBodyDeliveryStatus, deliveryCandKey, target, dataImageSrc, remoteConfirmed, remoteLoadState, isLocal, effectiveProbe.status]);

  // 卸载时从本回合灯箱序列注销
  useEffect(() => () => {
    ctx.unregisterBodyImage?.(lightboxKey);
  }, [ctx, lightboxKey]);

  const handleSrcReady = useCallback((key, info) => {
    if (info) ctx.registerBodyImage?.(key, info);
    else ctx.unregisterBodyImage?.(key);
  }, [ctx]);

  useEffect(() => {
    if (target.kind === 'data-image' && !target.oversized && dataImageSrc) {
      ctx.registerBodyImage?.(lightboxKey, {
        src: dataImageSrc,
        srcKind: 'data',
        dataUrl: dataImageSrc,
        dedupeKey: lightboxKey,
        name: alt || '图片',
        path: '',
        isSvg: Boolean(target.isSvg),
        isRemote: false,
      });
      return;
    }
    if (remoteConfirmed) {
      ctx.registerBodyImage?.(lightboxKey, {
        src: target.url,
        srcKind: 'remote',
        dataUrl: target.url,
        dedupeKey: target.url,
        name: alt || target.displayPath.split('/').pop() || 'remote-image',
        path: '',
        isSvg: false,
        isRemote: true,
      });
      return;
    }
    if (!isLocal) {
      ctx.unregisterBodyImage?.(lightboxKey);
    }
  }, [target, dataImageSrc, remoteConfirmed, isLocal, alt, lightboxKey, ctx]);

  if (target.kind === 'blocked' || target.kind === 'unsupported') {
    return null;
  }

  if (target.kind === 'data-image') {
    if (target.oversized) {
      return (
        <span className="inline-flex items-center gap-1.5 my-3 rounded border border-canvas-deep bg-canvas-warm px-3 py-2 text-[length:var(--fs-ui)] text-ink-muted">
          <ImageIcon size={14} className="shrink-0 text-ink-faint" />
          <span>{alt || '图片'} — {target.note}</span>
        </span>
      );
    }
    if (!dataImageSrc) return null;
    return (
      <span
        data-testid="inline-media-image"
        className="inline-block max-w-full my-2 overflow-hidden rounded-lg border border-canvas-deep bg-canvas-warm/40"
      >
        <img
          src={dataImageSrc}
          alt={alt || ''}
          title={title}
          onClick={() => ctx.openLightboxByKey?.(lightboxKey)}
          className="block max-w-full max-h-[360px] w-auto h-auto object-contain cursor-zoom-in"
        />
      </span>
    );
  }

  if (target.kind === 'remote') {
    if (remoteConfirmed) {
      return (
        <span
          data-testid="inline-media-image"
          className="inline-block max-w-full my-2 overflow-hidden rounded-lg border border-canvas-deep bg-canvas-warm/40"
        >
          <img
            src={target.url}
            alt={alt || ''}
            title={title || target.displayOrigin}
            referrerPolicy="no-referrer"
            loading="lazy"
            onLoad={() => setRemoteLoadState('ok')}
            onError={() => setRemoteLoadState('failed')}
            onClick={() => ctx.openLightboxByKey?.(lightboxKey)}
            className="block max-w-full max-h-[360px] w-auto h-auto object-contain cursor-zoom-in"
          />
        </span>
      );
    }
    return (
      <RemoteMediaBlockedCard
        target={target}
        alt={alt}
        onConfirmImage={target.remoteKind === 'image' ? (u) => { setRemoteLoadState('idle'); setConfirmedUrl(u); } : null}
      />
    );
  }

  if (effectiveProbe.status === 'idle') {
    return null;
  }

  if (effectiveProbe.status !== 'ok') {
    // 415 格式伪装与 403 LOCAL_ONLY 敏感拒绝：全场景完全静默零展示，绝不退回文件链接
    if (
      effectiveProbe.httpStatus === 415
      || effectiveProbe.code === 'MEDIA_CONTENT_MISMATCH'
      || effectiveProbe.code === 'LOCAL_ONLY'
    ) {
      return null;
    }
    return (
      <MarkdownInlineMediaFallback
        target={target}
        basePath={basePath}
        workspaceRoot={ctx.workspaceRoot}
        isRestricted={ctx.isRestricted}
      />
    );
  }

  if (target.mediaKind === 'image') {
    return (
      <LoadedLocalImageCard
        streamUrl={target.streamUrl}
        dedupeKey={target.dedupeKey}
        probeVer={effectiveProbe.ver}
        isSvg={target.isSvg}
        fileName={target.fileName}
        path={target.path}
        workspaceRoot={target.workspaceRoot}
        sessionId={ctx.sessionId}
        authScopeKey={ctx.authScopeKey}
        alt={alt}
        title={title}
        single
        lightboxKey={lightboxKey}
        onSrcReady={handleSrcReady}
        onOpenLightbox={ctx.openLightboxByKey}
        canQuote={ctx.canQuote !== false}
        isRestricted={Boolean(ctx.isRestricted)}
        useRemoteThumb={Boolean(ctx.useRemoteThumb)}
        onQuoteToComposer={ctx.onQuoteToComposer}
      />
    );
  }

  if (target.mediaKind === 'video') {
    return (
      <InlineMediaVideo
        streamUrl={target.streamUrl}
        fileName={target.fileName}
        path={target.path}
        workspaceRoot={target.workspaceRoot}
        sessionId={ctx.sessionId}
        isRestricted={Boolean(ctx.isRestricted)}
      />
    );
  }

  if (target.mediaKind === 'audio') {
    return (
      <InlineMediaAudio
        streamUrl={target.streamUrl}
        fileName={target.fileName}
        path={target.path}
        workspaceRoot={target.workspaceRoot}
        sessionId={ctx.sessionId}
        isRestricted={Boolean(ctx.isRestricted)}
      />
    );
  }

  return null;
}

// ── r361b: 折叠工作行末紧凑缩略图条（Container Query 3/1 + 互斥 +{N} + Portal 150ms 悬停浮层） ──
const HOVER_PREVIEW_DELAY_MS = 150;
const HOVER_PREVIEW_MAX_W = 280;
const HOVER_PREVIEW_MAX_H = 220;

function computeViewportSafeHoverPos(anchorRect) {
  if (!anchorRect || typeof window === 'undefined') return { top: 12, left: 12 };
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 720;
  const pad = 8;
  const popW = Math.min(HOVER_PREVIEW_MAX_W, Math.max(120, vw - pad * 2));
  const popH = Math.min(HOVER_PREVIEW_MAX_H, Math.max(120, vh - pad * 2));
  // 默认弹出在缩略图正上方并向右对齐；上方空间不足则翻转到正下方
  let top = anchorRect.top - popH - 8;
  if (top < pad) {
    top = Math.min(vh - popH - pad, anchorRect.bottom + 8);
  }
  top = Math.max(pad, Math.min(vh - popH - pad, top));
  let left = anchorRect.right - popW;
  if (left < pad) left = anchorRect.left;
  left = Math.max(pad, Math.min(vw - popW - pad, left));
  return { top: Math.round(top), left: Math.round(left), maxW: popW, maxH: popH };
}

function WorkGroupThumbItem({
  item,
  wideOnly = false,
  authScopeKey,
  useRemoteThumb = false,
  onClick,
  onHoverStart,
  onHoverEnd,
  onReadySrc,
}) {
  const isLocal = item.kind === 'local';
  const originalUrl = isLocal
    ? stripInlineMediaThumbParams(item.probeVer ? appendMediaVersionParam(item.streamUrl, item.probeVer) : item.streamUrl)
    : '';
  const shouldUseThumb = Boolean(isLocal && useRemoteThumb && !item.isSvg && isThumbnailableImagePath(item.path || item.name));
  const displayUrl = shouldUseThumb
    ? appendInlineMediaThumbParams(originalUrl, REMOTE_BUBBLE_THUMB_WIDTH)
    : originalUrl;
  const blobState = useAcquiredInlineMedia(displayUrl, {
    isSvg: Boolean(item.isSvg),
    enabled: isLocal,
    authScopeKey,
  });

  const src = isLocal
    ? (blobState.status === 'ok' ? blobState.src : (blobState.status === 'failed' && item.fallbackSrc ? item.fallbackSrc : ''))
    : item.src;

  useEffect(() => {
    if (src) {
      onReadySrc?.(item.key, {
        key: item.key,
        src,
        streamUrl: isLocal && blobState.status === 'ok' ? originalUrl : '',
        hasThumbPreview: Boolean(shouldUseThumb && blobState.status === 'ok'),
        srcKind: isLocal && blobState.status === 'ok' ? 'local' : 'data',
        dataUrl: (!isLocal || item.isSvg || blobState.status === 'failed') ? src : '',
        dedupeKey: item.dedupeKey || item.key,
        name: item.name,
        path: isLocal && blobState.status === 'ok' ? item.path : '',
        isSvg: Boolean(item.isSvg),
        isRemote: false,
        authScopeKey,
      });
    }
  }, [src, isLocal, blobState.status, originalUrl, shouldUseThumb, item, authScopeKey, onReadySrc]);

  if (!src) {
    return (
      <span
        className={`h-6 w-6 rounded border border-canvas-deep/70 bg-canvas-warm/70 animate-pulse shrink-0 ${
          wideOnly ? 'cgui-wg-thumb-wide-only' : 'inline-flex'
        }`}
        aria-hidden="true"
      />
    );
  }

  return (
    <button
      type="button"
      data-testid="wg-media-thumb"
      data-media-name={item.name}
      onClick={(e) => {
        e.stopPropagation();
        onHoverEnd?.();
        onClick?.(item.key);
      }}
      onMouseEnter={(e) => onHoverStart?.(e.currentTarget, { src, name: item.name })}
      onMouseLeave={() => onHoverEnd?.()}
      onFocus={(e) => onHoverStart?.(e.currentTarget, { src, name: item.name })}
      onBlur={() => onHoverEnd?.()}
      title={item.name}
      aria-label={`预览图片 ${item.name}`}
      className={`${wideOnly ? 'cgui-wg-thumb-wide-only' : 'inline-flex'} items-center justify-center h-6 min-w-6 max-w-11 w-8 rounded border border-canvas-deep/80 bg-canvas-warm overflow-hidden shrink-0 hover:border-accent transition-colors cursor-zoom-in p-0`}
    >
      <img
        src={src}
        alt={item.name}
        className="w-full h-full object-cover block pointer-events-none"
      />
    </button>
  );
}

/** 隐藏挂载的完整分组加载探针，确保点开灯箱时不可见的前序图片也能无缝提供已就绪列表。 */
function WorkGroupHiddenLoader({ item, authScopeKey, useRemoteThumb = false, onReadySrc }) {
  const isLocal = item.kind === 'local';
  const originalUrl = isLocal
    ? stripInlineMediaThumbParams(item.probeVer ? appendMediaVersionParam(item.streamUrl, item.probeVer) : item.streamUrl)
    : '';
  const shouldUseThumb = Boolean(isLocal && useRemoteThumb && !item.isSvg && isThumbnailableImagePath(item.path || item.name));
  const displayUrl = shouldUseThumb
    ? appendInlineMediaThumbParams(originalUrl, REMOTE_BUBBLE_THUMB_WIDTH)
    : originalUrl;
  const blobState = useAcquiredInlineMedia(displayUrl, {
    isSvg: Boolean(item.isSvg),
    enabled: isLocal,
    authScopeKey,
  });
  const src = isLocal
    ? (blobState.status === 'ok' ? blobState.src : (blobState.status === 'failed' && item.fallbackSrc ? item.fallbackSrc : ''))
    : item.src;

  useEffect(() => {
    if (src) {
      onReadySrc?.(item.key, {
        key: item.key,
        src,
        streamUrl: isLocal && blobState.status === 'ok' ? originalUrl : '',
        hasThumbPreview: Boolean(shouldUseThumb && blobState.status === 'ok'),
        srcKind: isLocal && blobState.status === 'ok' ? 'local' : 'data',
        dataUrl: (!isLocal || item.isSvg || blobState.status === 'failed') ? src : '',
        dedupeKey: item.dedupeKey || item.key,
        name: item.name,
        path: isLocal && blobState.status === 'ok' ? item.path : '',
        isSvg: Boolean(item.isSvg),
        isRemote: false,
        authScopeKey,
      });
    }
  }, [src, isLocal, blobState.status, originalUrl, shouldUseThumb, item, authScopeKey, onReadySrc]);

  return null;
}

export function WorkGroupMediaStrip({ groupKey, expanded = false }) {
  const ctx = useContext(ChatInlineMediaContext);
  const groupInfo = ctx?.enabled ? ctx.groupMediaByKey?.get(String(groupKey)) : null;
  const candidates = groupInfo?.items || [];
  const toolCallIds = groupInfo?.toolCallIds || [];

  const localCandidates = useMemo(
    () => candidates.filter((c) => c.itemType === 'local'),
    [candidates],
  );
  const localSig = useMemo(
    () => localCandidates.map((c) => `${c.streamUrl}|${c.toolCallId || ''}`).join('\n'),
    [localCandidates],
  );

  const [probeMap, setProbeMap] = useState({});
  const readySrcMapRef = useRef(new Map());
  const hoverTimerRef = useRef(0);
  const [hoverPreview, setHoverPreview] = useState(null); // { src, name, top, left, maxW, maxH }

  const cancelHover = useCallback(() => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = 0;
    }
    setHoverPreview(null);
  }, []);

  useEffect(() => {
    if (expanded) cancelHover();
  }, [expanded, cancelHover]);

  useEffect(() => () => {
    cancelHover();
  }, [cancelHover]);

  // 订阅缓存失效通知，保证同名覆写刷新；严守视口懒门控：未入视口前绝不因项目文件监听事件提前发探测请求
  useEffect(() => {
    if (!ctx?.enabled || !ctx.shouldProbe || localCandidates.length === 0) return undefined;
    let alive = true;
    const unsubs = [];
    for (const c of localCandidates) {
      if (!c.dedupeKey) continue;
      unsubs.push(subscribeInlineMediaKey(c.dedupeKey, () => {
        probeInlineMedia(c.streamUrl, {
          cacheFailure: !ctx.isTurnActive,
          authScopeKey: ctx.authScopeKey,
        }).then((res) => {
          if (!alive || res?.aborted) return;
          setProbeMap((prev) => ({ ...prev, [c.streamUrl]: toProbeEntry(res) }));
        });
      }));
    }
    return () => {
      alive = false;
      for (const u of unsubs) u();
    };
  }, [ctx?.enabled, ctx?.shouldProbe, ctx?.isTurnActive, ctx?.authScopeKey, localSig, localCandidates]);

  // 统一遵守宿主 shouldProbe 视口懒门控（32 轮长会话屏外零提前探测）
  useEffect(() => {
    if (!ctx?.enabled || localCandidates.length === 0) return undefined;
    const cachedUpdates = {};
    let hasCached = false;
    const toProbe = [];
    for (const c of localCandidates) {
      const hit = peekProbeInlineMediaCache(c.streamUrl, { authScopeKey: ctx.authScopeKey });
      if (hit && (hit.ok || !ctx.isTurnActive)) {
        const entry = toProbeEntry(hit);
        cachedUpdates[c.streamUrl] = entry;
        hasCached = true;
      } else {
        toProbe.push(c);
      }
    }
    if (hasCached) {
      setProbeMap((prev) => ({ ...prev, ...cachedUpdates }));
    }
    if (toProbe.length === 0 || !ctx.shouldProbe) return undefined;

    let cancelled = false;
    const ac = new AbortController();
    for (const c of toProbe) {
      probeInlineMedia(c.streamUrl, {
        signal: ac.signal,
        cacheFailure: !ctx.isTurnActive,
        authScopeKey: ctx.authScopeKey,
      }).then((res) => {
        if (cancelled || res?.aborted) return;
        const entry = toProbeEntry(res);
        setProbeMap((prev) => {
          const cur = prev[c.streamUrl];
          if (cur && cur.status === entry.status && cur.ver === entry.ver && cur.code === entry.code) return prev;
          return { ...prev, [c.streamUrl]: entry };
        });
      });
    }
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [ctx?.enabled, ctx?.shouldProbe, ctx?.isTurnActive, ctx?.authScopeKey, localSig, localCandidates]);

  // 整理本工作组全部已就绪图片（含 Read 过程图与交付图），终态按 promotedMediaKeys 扣除已提升项
  const readyItems = useMemo(() => {
    if (!ctx?.enabled || candidates.length === 0) return [];
    const promoted = ctx.isTurnActive ? null : ctx.promotedMediaKeys;
    const out = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      if (c.itemType === 'memory-image') {
        const memKey = `mem:${c.fingerprint}`;
        if (promoted && promoted.has(memKey)) continue;
        const src = c.src || (c.isSvg && c.rawSvg ? buildStaticSvgDataUrl(c.rawSvg) : null);
        if (!src) continue;
        out.push({
          key: `wg:${groupKey}:mem:${c.fingerprint}`,
          dedupeKey: memKey,
          kind: 'memory-image',
          src,
          isSvg: Boolean(c.isSvg),
          name: `过程图片 ${i + 1}`,
          path: '',
        });
        continue;
      }
      if (promoted && c.dedupeKey && promoted.has(c.dedupeKey)) continue;
      const cached = peekProbeInlineMediaCache(c.streamUrl, { authScopeKey: ctx.authScopeKey });
      const probe = probeMap[c.streamUrl] || (cached ? toProbeEntry(cached) : null);
      if (probe?.status === 'ok') {
        const fbSrc = c.fallbackImage
          ? (c.fallbackImage.src || (c.fallbackImage.isSvg && c.fallbackImage.rawSvg ? buildStaticSvgDataUrl(c.fallbackImage.rawSvg) : ''))
          : '';
        out.push({
          key: `wg:${groupKey}:loc:${c.dedupeKey}`,
          dedupeKey: c.dedupeKey,
          kind: 'local',
          streamUrl: c.streamUrl,
          probeVer: probe.ver || '',
          isSvg: Boolean(c.isSvg),
          name: safeMediaBasename(c.path) || c.fileName || `过程图片 ${i + 1}`,
          path: c.path,
          fallbackSrc: fbSrc,
        });
      } else if (probe?.status === 'failed' && c.fallbackImage) {
        if (probe.httpStatus === 415 || probe.code === 'MEDIA_CONTENT_MISMATCH' || probe.code === 'LOCAL_ONLY') {
          continue;
        }
        const fb = c.fallbackImage;
        const memKey = `mem:${fb.fingerprint}`;
        if (promoted && promoted.has(memKey)) continue;
        const src = fb.src || (fb.isSvg && fb.rawSvg ? buildStaticSvgDataUrl(fb.rawSvg) : null);
        if (src) {
          out.push({
            key: `wg:${groupKey}:fb:${fb.fingerprint}`,
            dedupeKey: c.dedupeKey || memKey,
            kind: 'memory-image',
            src,
            isSvg: Boolean(fb.isSvg),
            name: safeMediaBasename(c.path) || c.fileName || `过程图片 ${i + 1}`,
            path: '',
          });
        }
      }
    }
    return out;
  }, [ctx?.enabled, ctx?.isTurnActive, ctx?.promotedMediaKeys, ctx?.authScopeKey, candidates, probeMap, groupKey]);

  const handleReadySrc = useCallback((k, info) => {
    readySrcMapRef.current.set(k, info);
  }, []);

  const handleHoverStart = useCallback((anchorEl, info) => {
    if (!anchorEl || !info?.src) return;
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = 0;
      const rect = anchorEl.getBoundingClientRect();
      const pos = computeViewportSafeHoverPos(rect);
      setHoverPreview({ src: info.src, name: info.name, ...pos });
    }, HOVER_PREVIEW_DELAY_MS);
  }, []);

  const buildLightboxSequence = useCallback(() => {
    return readyItems.map((it) => {
      const cached = readySrcMapRef.current.get(it.key);
      if (cached && cached.src) return cached;
      if (it.kind === 'memory-image') {
        return {
          key: it.key,
          src: it.src,
          srcKind: 'data',
          dataUrl: it.src,
          dedupeKey: it.dedupeKey,
          name: it.name,
          path: '',
          isSvg: Boolean(it.isSvg),
          isRemote: false,
          authScopeKey: ctx.authScopeKey,
        };
      }
      const effUrl = it.probeVer ? appendMediaVersionParam(it.streamUrl, it.probeVer) : it.streamUrl;
      return {
        key: it.key,
        src: '',
        streamUrl: effUrl,
        srcKind: 'local',
        dataUrl: '',
        dedupeKey: it.dedupeKey,
        name: it.name,
        path: it.path,
        isSvg: Boolean(it.isSvg),
        isRemote: false,
        authScopeKey: ctx.authScopeKey,
      };
    });
  }, [readyItems, ctx?.authScopeKey]);

  const handleOpenGroup = useCallback((targetKey) => {
    cancelHover();
    const seq = buildLightboxSequence();
    if (seq.length === 0) return;
    const chosenKey = targetKey || seq[seq.length - 1].key;
    ctx.openGroupLightbox?.(String(groupKey), toolCallIds, seq, chosenKey);
  }, [cancelHover, buildLightboxSequence, ctx, groupKey, toolCallIds]);

  // 上报本组已就绪完整列表给宿主，以便两段交接后精准认领
  useEffect(() => {
    ctx.registerGroupReadyList?.(String(groupKey), toolCallIds, buildLightboxSequence);
    return () => {
      ctx.unregisterGroupReadyList?.(String(groupKey));
    };
  }, [ctx, groupKey, toolCallIds, buildLightboxSequence]);

  if (!ctx?.enabled || expanded || readyItems.length === 0) return null;

  const total = readyItems.length;
  const visibleTail = readyItems.slice(-3);
  const hiddenHead = readyItems.slice(0, Math.max(0, total - 3));
  const overflowWide = Math.max(0, total - 3);
  const overflowNarrow = Math.max(0, total - 1);

  return (
    <div
      data-testid="wg-media-strip"
      data-wg-media-count={String(total)}
      className="shrink-0 inline-flex items-center gap-1 pl-1"
      onClick={(e) => e.stopPropagation()}
    >
      {hiddenHead.map((it) => (
        <WorkGroupHiddenLoader
          key={it.key}
          item={it}
          authScopeKey={ctx.authScopeKey}
          useRemoteThumb={Boolean(ctx.useRemoteThumb)}
          onReadySrc={handleReadySrc}
        />
      ))}
      {overflowWide > 0 && (
        <button
          type="button"
          data-testid="wg-media-overflow-wide"
          onClick={(e) => {
            e.stopPropagation();
            handleOpenGroup(readyItems[0].key);
          }}
          title={`查看全部 ${total} 张过程图片`}
          aria-label={`还有 ${overflowWide} 张过程图片，共 ${total} 张`}
          className="cgui-wg-overflow-wide items-center justify-center h-6 px-1.5 rounded border border-canvas-deep/80 bg-canvas-warm/90 hover:bg-canvas-deep/60 text-[length:var(--fs-meta)] font-mono text-ink-soft hover:text-ink tabular-nums shrink-0 transition-colors cursor-zoom-in"
        >
          +{overflowWide}
        </button>
      )}
      {overflowNarrow > 0 && (
        <button
          type="button"
          data-testid="wg-media-overflow-narrow"
          onClick={(e) => {
            e.stopPropagation();
            handleOpenGroup(readyItems[0].key);
          }}
          title={`查看全部 ${total} 张过程图片`}
          aria-label={`还有 ${overflowNarrow} 张过程图片，共 ${total} 张`}
          className="cgui-wg-overflow-narrow items-center justify-center h-6 px-1.5 rounded border border-canvas-deep/80 bg-canvas-warm/90 hover:bg-canvas-deep/60 text-[length:var(--fs-meta)] font-mono text-ink-soft hover:text-ink tabular-nums shrink-0 transition-colors cursor-zoom-in"
        >
          +{overflowNarrow}
        </button>
      )}
      {visibleTail.map((it, idx) => {
        const isNewest = idx === visibleTail.length - 1;
        return (
          <WorkGroupThumbItem
            key={it.key}
            item={it}
            wideOnly={!isNewest}
            authScopeKey={ctx.authScopeKey}
            useRemoteThumb={Boolean(ctx.useRemoteThumb)}
            onClick={handleOpenGroup}
            onHoverStart={handleHoverStart}
            onHoverEnd={cancelHover}
            onReadySrc={handleReadySrc}
          />
        );
      })}
      {hoverPreview && typeof document !== 'undefined' && createPortal(
        <div
          data-testid="wg-media-hover-preview"
          style={{
            position: 'fixed',
            top: `${hoverPreview.top}px`,
            left: `${hoverPreview.left}px`,
            maxWidth: `${hoverPreview.maxW}px`,
            maxHeight: `${hoverPreview.maxH}px`,
          }}
          className="z-50 pointer-events-none rounded-lg border border-canvas-deep bg-canvas shadow-panel p-1.5 flex flex-col gap-1 overflow-hidden"
        >
          <img
            src={hoverPreview.src}
            alt={hoverPreview.name}
            style={{ maxWidth: `${hoverPreview.maxW - 12}px`, maxHeight: `${hoverPreview.maxH - 34}px` }}
            className="w-auto h-auto object-contain rounded block mx-auto"
          />
          <span className="text-[length:var(--fs-meta)] font-mono text-ink-soft truncate px-0.5">
            {hoverPreview.name}
          </span>
        </div>,
        document.body,
      )}
    </div>
  );
}

// ── 来源 2 + 来源 3：终态底部「内联媒体画廊」（自然比例动态贴宽 + 交付 settle 压制 Read） ──
function toProbeEntry(res) {
  if (!res) return null;
  return {
    status: res.ok ? 'ok' : 'failed',
    httpStatus: res.status || 0,
    code: res.code || '',
    lastModifiedMs: res.lastModifiedMs ?? null,
    clockOffsetMs: res.clockOffsetMs ?? 0,
    ver: res.ver || '',
  };
}

export function ChatInlineMediaGallery({
  turn,
  fullText = '',
  sessionId = '',
  authScopeKey = 'default',
  shouldProbe = false,
  isLive = false,
  isLiveOrRecent = false,
  userAttachmentPaths = null,
  bodyDeliverySettled = true,
  hasValidBodyDelivery = false,
  canQuote = true,
  isRestricted = false,
  useRemoteThumb = false,
  onQuoteToComposer = null,
  onGalleryImagesChange,
  onPromotedKeysChange,
  onOpenLightbox,
}) {
  ensureMediaWatchListener();
  const wsCtx = useContext(ChatWorkspaceContext);
  const workspaceRoot = wsCtx?.workspaceRoot || '';

  const bodyMediaKeys = useMemo(
    () => collectMarkdownInlineMediaKeys(fullText, { workspaceRoot, sessionId, isRestricted }),
    [fullText, workspaceRoot, sessionId, isRestricted],
  );
  const candidates = useMemo(
    () => extractTurnGalleryItems(turn, {
      workspaceRoot,
      sessionId,
      isRestricted,
      bodyMediaKeys,
      userAttachmentPaths,
    }),
    [turn, workspaceRoot, sessionId, isRestricted, bodyMediaKeys, userAttachmentPaths],
  );

  const localCandidates = useMemo(
    () => candidates.filter((c) => c.itemType === 'local'),
    [candidates],
  );
  const localSignature = useMemo(
    () => localCandidates.map((c) => `${c.streamUrl}|${c.toolCallId || ''}`).join('\n'),
    [localCandidates],
  );

  // 通道 ③：仅对 SSE/WS 增量写入回合（isLiveOrRecent === true），按 (turnUuid, toolUseId, dedupeKey) 500 LRU 去重触发一次定向失效重探
  useEffect(() => {
    if (!isLiveOrRecent || localCandidates.length === 0) return;
    const toInvalidate = [];
    for (const c of localCandidates) {
      if (c.fromReadTool || c.priority > 3) continue;
      if (shouldTriggerLiveMediaInvalidation(turn?.uuid || '', c.toolCallId || '', c.dedupeKey)) {
        toInvalidate.push(c.dedupeKey);
      }
    }
    if (toInvalidate.length > 0) {
      invalidateInlineMediaCache(toInvalidate, workspaceRoot);
    }
  }, [isLiveOrRecent, localSignature, turn?.uuid, workspaceRoot, localCandidates]);

  const [probeMap, setProbeMap] = useState(() => {
    const init = {};
    for (const c of localCandidates) {
      const hit = peekProbeInlineMediaCache(c.streamUrl, { authScopeKey });
      if (hit) init[c.streamUrl] = toProbeEntry(hit);
    }
    return init;
  });

  // 严守视口懒门控：未入视口（!shouldProbe）时绝不因项目文件监听事件提前发探测请求
  useEffect(() => {
    if (!shouldProbe || localCandidates.length === 0) return undefined;
    let alive = true;
    const unsubs = [];
    for (const c of localCandidates) {
      if (!c.dedupeKey) continue;
      unsubs.push(subscribeInlineMediaKey(c.dedupeKey, () => {
        probeInlineMedia(c.streamUrl, { authScopeKey }).then((res) => {
          if (!alive || res?.aborted) return;
          const entry = toProbeEntry(res);
          setProbeMap((prev) => ({ ...prev, [c.streamUrl]: entry }));
        });
      }));
    }
    return () => {
      alive = false;
      for (const u of unsubs) u();
    };
  }, [shouldProbe, localSignature, localCandidates, authScopeKey]);

  useEffect(() => {
    if (localCandidates.length === 0) return undefined;
    const cachedUpdates = {};
    let hasCachedUpdate = false;
    const toProbe = [];
    for (const c of localCandidates) {
      const hit = peekProbeInlineMediaCache(c.streamUrl, { authScopeKey });
      if (hit) {
        const entry = toProbeEntry(hit);
        const cur = probeMap[c.streamUrl];
        if (!cur || cur.status !== entry.status || cur.ver !== entry.ver || cur.code !== entry.code) {
          cachedUpdates[c.streamUrl] = entry;
          hasCachedUpdate = true;
        }
      } else {
        toProbe.push(c);
      }
    }
    if (hasCachedUpdate) {
      setProbeMap((prev) => ({ ...prev, ...cachedUpdates }));
    }
    if (toProbe.length === 0 || !shouldProbe) return undefined;

    let cancelled = false;
    const ac = new AbortController();
    const delayMs = isLive ? 250 : 0;

    const run = () => {
      for (const c of toProbe) {
        probeInlineMedia(c.streamUrl, { signal: ac.signal, authScopeKey }).then((res) => {
          if (cancelled || res?.aborted) return;
          const entry = toProbeEntry(res);
          setProbeMap((prev) => {
            const cur = prev[c.streamUrl];
            if (cur && cur.status === entry.status && cur.ver === entry.ver && cur.code === entry.code) return prev;
            return { ...prev, [c.streamUrl]: entry };
          });
        });
      }
    };

    const timer = delayMs > 0 ? setTimeout(run, delayMs) : 0;
    if (delayMs === 0) run();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      ac.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localSignature, shouldProbe, isLive, authScopeKey]);

  const [expanded, setExpanded] = useState(false);

  // 交付图 settle 结算门控：有任意工具交付候选或正文交付候选时，待其全部 settle 再决定压制或放出 Read 图（零闪现）
  const deliveryVerdict = useMemo(() => {
    let anyToolDeliveryCandidate = false;
    let anyToolDeliveryPending = false;
    let anyToolDeliveryValid = false;

    for (const c of candidates) {
      if (c.fromReadTool) continue;
      anyToolDeliveryCandidate = true;
      if (c.itemType === 'memory-image') {
        const src = c.src || (c.isSvg && c.rawSvg ? buildStaticSvgDataUrl(c.rawSvg) : null);
        if (src) anyToolDeliveryValid = true;
        continue;
      }
      const cached = peekProbeInlineMediaCache(c.streamUrl, { authScopeKey });
      const probe = probeMap[c.streamUrl] || (cached ? toProbeEntry(cached) : null);
      if (!probe) {
        anyToolDeliveryPending = true;
      } else if (probe.status === 'ok') {
        anyToolDeliveryValid = true;
      } else if (probe.status === 'failed' && c.fallbackImage) {
        if (probe.httpStatus === 415 || probe.code === 'MEDIA_CONTENT_MISMATCH' || probe.code === 'LOCAL_ONLY') {
          continue;
        }
        const fb = c.fallbackImage;
        const src = fb.src || (fb.isSvg && fb.rawSvg ? buildStaticSvgDataUrl(fb.rawSvg) : null);
        if (src) anyToolDeliveryValid = true;
      }
    }

    const hasValidDelivery = Boolean(hasValidBodyDelivery || anyToolDeliveryValid);
    const pendingDelivery = Boolean(!bodyDeliverySettled || (anyToolDeliveryCandidate && anyToolDeliveryPending));
    const allowReadInGallery = !hasValidDelivery && !pendingDelivery;
    return { allowReadInGallery };
  }, [candidates, probeMap, authScopeKey, bodyDeliverySettled, hasValidBodyDelivery]);

  // 收敛有效展示条目：废除 Bash 与本机灰条，仅公网受限态 5 白名单交付工具 MEDIA_FORBIDDEN 保留极简脱敏条
  const resolvedItems = useMemo(() => {
    const out = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      if (c.fromReadTool && !deliveryVerdict.allowReadInGallery) continue;

      if (c.itemType === 'memory-image') {
        const src = c.src || (c.isSvg && c.rawSvg ? buildStaticSvgDataUrl(c.rawSvg) : null);
        if (!src) continue;
        out.push({
          key: `gal-mem:${c.fingerprint}`,
          promotedKey: `mem:${c.fingerprint}`,
          kind: 'memory-image',
          mediaKind: 'image',
          src,
          isSvg: Boolean(c.isSvg),
          name: `生成图片 ${i + 1}`,
        });
        continue;
      }
      const cached = peekProbeInlineMediaCache(c.streamUrl, { authScopeKey });
      const probe = probeMap[c.streamUrl] || (cached ? toProbeEntry(cached) : null);
      if (probe?.status === 'ok') {
        if (c.fromReadTool) {
          const okFresh = shouldDisplayReadMediaCandidate({
            probeResult: { ok: true, lastModifiedMs: probe.lastModifiedMs, clockOffsetMs: probe.clockOffsetMs },
            turnStartedAtMs: c.turnStartedAtMs,
            turnStartedSource: c.turnStartedSource,
            turnHasWriteOrGenTool: c.turnHasWriteOrGenTool,
          });
          if (!okFresh) continue;
        }
        const fbSrc = c.fallbackImage
          ? (c.fallbackImage.src || (c.fallbackImage.isSvg && c.fallbackImage.rawSvg ? buildStaticSvgDataUrl(c.fallbackImage.rawSvg) : ''))
          : '';
        out.push({
          key: `gal-loc:${c.dedupeKey}`,
          promotedKey: c.dedupeKey,
          kind: 'local',
          mediaKind: c.mediaKind,
          isSvg: c.isSvg,
          streamUrl: c.streamUrl,
          dedupeKey: c.dedupeKey,
          probeVer: probe.ver || '',
          path: c.path,
          fileName: c.fileName,
          workspaceRoot: c.workspaceRoot,
          fallbackSrc: fbSrc || '',
        });
      } else if (probe?.status === 'failed' && c.fallbackImage) {
        if (probe.httpStatus === 415 || probe.code === 'MEDIA_CONTENT_MISMATCH' || probe.code === 'LOCAL_ONLY') {
          continue;
        }
        const fb = c.fallbackImage;
        const src = fb.src || (fb.isSvg && fb.rawSvg ? buildStaticSvgDataUrl(fb.rawSvg) : null);
        if (src) {
          out.push({
            key: `gal-fb:${fb.fingerprint}`,
            promotedKey: c.dedupeKey || `mem:${fb.fingerprint}`,
            kind: 'memory-image',
            mediaKind: 'image',
            src,
            isSvg: Boolean(fb.isSvg),
            name: safeMediaBasename(c.path) || c.fileName || `生成图片 ${i + 1}`,
          });
        }
      } else if (
        probe?.status === 'failed'
        && isRestricted
        && c.isWhitelistDeliveryTool === true
        && !c.fromBashHeuristic
        && !c.fromReadTool
        && !c.fallbackImage
        && probe.code === 'MEDIA_FORBIDDEN'
      ) {
        out.push({
          key: `gal-oow:${c.dedupeKey}`,
          promotedKey: c.dedupeKey,
          kind: 'oow-card',
          mediaKind: c.mediaKind,
          path: c.path,
        });
      }
    }
    return out;
  }, [candidates, probeMap, authScopeKey, deliveryVerdict.allowReadInGallery, isRestricted]);

  // 通知宿主本画廊已提升展示的键（用于终态隐藏折叠工作行末重复缩略图）
  useEffect(() => {
    const keys = [];
    for (const it of resolvedItems) {
      if (it.promotedKey) keys.push(it.promotedKey);
    }
    onPromotedKeysChange?.(keys);
  }, [resolvedItems, onPromotedKeysChange]);

  useEffect(() => () => {
    onPromotedKeysChange?.([]);
  }, [onPromotedKeysChange]);

  const visibleItems = useMemo(
    () => (expanded ? resolvedItems : resolvedItems.slice(0, DEFAULT_VISIBLE_GALLERY_ITEMS)),
    [expanded, resolvedItems],
  );

  // 追踪每张可见图的自然像素尺寸以计算全竖图 224px / 常规 200px 目标行高
  const [dimsByKey, setDimsByKey] = useState({});
  const handleNaturalDim = useCallback((key, nw, nh) => {
    setDimsByKey((prev) => {
      const cur = prev[key];
      if (cur && cur.nw === nw && cur.nh === nh) return prev;
      return { ...prev, [key]: { nw, nh } };
    });
  }, []);

  const loadedLocalSrcRef = useRef(new Map());
  const [srcRev, setSrcRev] = useState(0);
  const handleLocalSrcReady = useCallback((key, info) => {
    const map = loadedLocalSrcRef.current;
    if (!info) {
      if (map.has(key)) {
        map.delete(key);
        setSrcRev((n) => n + 1);
      }
      return;
    }
    const prev = map.get(key);
    if (prev && prev.src === info.src && prev.path === info.path) return;
    map.set(key, info);
    setSrcRev((n) => n + 1);
  }, []);

  useEffect(() => {
    const imgs = [];
    for (const item of visibleItems) {
      if (item.kind === 'oow-card' || item.mediaKind !== 'image') continue;
      if (item.kind === 'memory-image') {
        imgs.push({
          key: item.key,
          src: item.src,
          srcKind: 'data',
          dataUrl: item.src,
          dedupeKey: item.promotedKey || item.key,
          name: item.name,
          path: '',
          isSvg: item.isSvg,
          isRemote: false,
          authScopeKey,
        });
      } else {
        const loaded = loadedLocalSrcRef.current.get(item.key);
        if (loaded?.src) {
          imgs.push({ key: item.key, ...loaded });
        }
      }
    }
    onGalleryImagesChange?.(imgs);
  }, [visibleItems, srcRev, authScopeKey, onGalleryImagesChange]);

  useEffect(() => () => {
    onGalleryImagesChange?.([]);
  }, [onGalleryImagesChange]);

  if (candidates.length === 0 || resolvedItems.length === 0) return null;

  const hiddenCount = Math.max(0, resolvedItems.length - DEFAULT_VISIBLE_GALLERY_ITEMS);
  const imageItems = visibleItems.filter((it) => it.kind !== 'oow-card' && it.mediaKind === 'image');
  const avItems = visibleItems.filter((it) => it.kind !== 'oow-card' && it.mediaKind !== 'image');
  const oowItems = visibleItems.filter((it) => it.kind === 'oow-card');
  const singleImage = imageItems.length === 1;

  const imageRowH = singleImage
    ? ADAPTIVE_ROW_HEIGHT_DEFAULT
    : resolveGalleryRowHeight(imageItems.map((it) => dimsByKey[it.key] || getCachedNaturalDim(it.dedupeKey || it.key)));

  return (
    <div
      data-testid="chat-inline-media-gallery"
      className="mt-2.5 space-y-2 max-w-full"
    >
      {imageItems.length > 0 && (
        <div
          data-testid="chat-inline-media-grid"
          data-row-height={String(imageRowH)}
          className="flex flex-wrap items-start gap-2 max-w-full"
        >
          {imageItems.map((item) => (
            item.kind === 'memory-image' ? (
              <MemoryImageCard
                key={item.key}
                item={item}
                single={singleImage}
                rowH={imageRowH}
                onNaturalDim={handleNaturalDim}
                onOpenLightbox={onOpenLightbox}
                canQuote={canQuote}
                isRestricted={isRestricted}
                onQuoteToComposer={onQuoteToComposer}
              />
            ) : (
              <LoadedLocalImageCard
                key={item.key}
                streamUrl={item.streamUrl}
                dedupeKey={item.dedupeKey}
                probeVer={item.probeVer}
                isSvg={item.isSvg}
                fileName={item.fileName}
                path={item.path}
                workspaceRoot={item.workspaceRoot}
                sessionId={sessionId}
                authScopeKey={authScopeKey}
                fallbackSrc={item.fallbackSrc}
                single={singleImage}
                inMarkdown={false}
                rowH={imageRowH}
                dimCacheKey={item.dedupeKey || item.key}
                onNaturalDim={handleNaturalDim}
                lightboxKey={item.key}
                onSrcReady={handleLocalSrcReady}
                onOpenLightbox={onOpenLightbox}
                canQuote={canQuote}
                isRestricted={isRestricted}
                useRemoteThumb={useRemoteThumb}
                onQuoteToComposer={onQuoteToComposer}
              />
            )
          ))}
        </div>
      )}

      {avItems.map((item) => (
        item.mediaKind === 'video' ? (
          <InlineMediaVideo
            key={item.key}
            streamUrl={item.streamUrl}
            fileName={item.fileName}
            path={item.path}
            workspaceRoot={item.workspaceRoot}
            sessionId={sessionId}
            inMarkdown={false}
            isRestricted={isRestricted}
          />
        ) : (
          <InlineMediaAudio
            key={item.key}
            streamUrl={item.streamUrl}
            fileName={item.fileName}
            path={item.path}
            workspaceRoot={item.workspaceRoot}
            sessionId={sessionId}
            inMarkdown={false}
            isRestricted={isRestricted}
          />
        )
      ))}

      {oowItems.map((item) => (
        <RestrictedDeliveryRedactedCard
          key={item.key}
          displayName={safeMediaBasename(item.path)}
          mediaKind={item.mediaKind}
        />
      ))}

      {hiddenCount > 0 && (
        <div>
          <button
            type="button"
            data-testid="chat-inline-media-expand"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-canvas-deep bg-canvas-warm hover:bg-canvas-deep/50 text-[length:var(--fs-meta)] text-ink-soft hover:text-ink font-body transition-colors"
          >
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            <span>{expanded ? '收起多余媒体' : `展开其余 ${hiddenCount} 个媒体`}</span>
          </button>
        </div>
      )}
    </div>
  );
}

// ── 灯箱图片解析器：复用引用计数池平滑渲染本地图/托底快照，远程缩略图秒显并无缝切原图 ──
function ManagedTurnLightbox({
  activeImg,
  fallbackSnapshot = null,
  counter = '',
  canQuote = true,
  isRestricted = false,
  onQuoteToComposer = null,
  onPrev = null,
  onNext = null,
  onClose,
}) {
  const effective = activeImg || fallbackSnapshot;
  const originalUrl = effective?.streamUrl ? stripInlineMediaThumbParams(effective.streamUrl) : '';
  const wantFullOriginal = Boolean(
    effective
    && effective.hasThumbPreview
    && effective.srcKind === 'local'
    && originalUrl
    && !effective.isSvg,
  );
  const needLocalAcquire = Boolean(
    effective
    && !effective.src
    && effective.srcKind === 'local'
    && originalUrl,
  );
  const acquireUrl = (wantFullOriginal || needLocalAcquire) ? originalUrl : '';
  const acquired = useAcquiredInlineMedia(acquireUrl, {
    isSvg: Boolean(effective?.isSvg),
    enabled: Boolean(acquireUrl),
    authScopeKey: effective?.authScopeKey,
  });

  if (!effective) return null;

  if (wantFullOriginal) {
    const previewSrc = effective.src || '';
    const fullSrc = acquired.status === 'ok'
      ? acquired.src
      : (acquired.status === 'failed' ? previewSrc : '');
    if (!fullSrc && !previewSrc) return null;
    return (
      <ImageLightbox
        src={fullSrc}
        previewSrc={previewSrc}
        originalSrc={originalUrl}
        name={effective.name || '图片'}
        path={effective.path || ''}
        isSvg={false}
        isRemote={Boolean(effective.isRemote)}
        canQuote={canQuote}
        isRestricted={isRestricted}
        onQuoteToComposer={onQuoteToComposer}
        counter={counter}
        onPrev={onPrev}
        onNext={onNext}
        onClose={onClose}
      />
    );
  }

  const resolvedSrc = effective.src
    || (effective.srcKind === 'data' || effective.srcKind === 'remote' ? effective.dataUrl : acquired.src)
    || '';

  if (!resolvedSrc) return null;

  return (
    <ImageLightbox
      src={resolvedSrc}
      name={effective.name || '图片'}
      path={effective.path || ''}
      isSvg={Boolean(effective.isSvg)}
      isRemote={Boolean(effective.isRemote)}
      canQuote={canQuote}
      isRestricted={isRestricted}
      onQuoteToComposer={onQuoteToComposer}
      counter={counter}
      onPrev={onPrev}
      onNext={onNext}
      onClose={onClose}
    />
  );
}

// ── 回合级内部作用域（由 turnScopeKey 驱动同步重建重置，零跨回合首帧残影） ──────────
function TurnInlineMediaScopeInner({
  turn,
  fullText,
  isLive,
  isTurnActive,
  isLiveOrRecent,
  userAttachmentPaths,
  isReadOnly,
  workspaceRoot,
  effSessionId,
  authScopeKey,
  isRestricted,
  useRemoteThumb,
  canQuote,
  lightboxTransferKey,
  children,
}) {
  const [bodyImages, setBodyImages] = useState([]);
  const [galleryImages, setGalleryImages] = useState([]);
  const [galleryPromotedKeys, setGalleryPromotedKeys] = useState([]);

  // 正文交付 settle 状态表（key -> { status: 'pending'|'ok'|'failed'|'suppressed', dedupeKey }）
  const bodyExpectedCandidates = useMemo(
    () => collectMarkdownBodyMediaCandidates(fullText, {
      workspaceRoot,
      sessionId: effSessionId,
      isRestricted,
    }),
    [fullText, workspaceRoot, effSessionId, isRestricted],
  );
  const [bodyDeliveryMap, setBodyDeliveryMap] = useState({});
  const mountedBodyKeysRef = useRef(new Set());

  const reportBodyDeliveryStatus = useCallback((candKey, status, dedupeKey) => {
    if (!candKey) return;
    if (status === 'unmounted') {
      mountedBodyKeysRef.current.delete(candKey);
      setBodyDeliveryMap((prev) => {
        const cur = prev[candKey];
        if (!cur || cur.status !== 'pending') return prev;
        return { ...prev, [candKey]: { status: 'suppressed', dedupeKey: null } };
      });
      return;
    }
    mountedBodyKeysRef.current.add(candKey);
    setBodyDeliveryMap((prev) => {
      const cur = prev[candKey];
      if (cur && cur.status === status && cur.dedupeKey === dedupeKey) return prev;
      return { ...prev, [candKey]: { status, dedupeKey: dedupeKey || null } };
    });
  }, []);

  // 终态微任务防死锁核对：任何静态扫描到的正文候选若未发生实际组件挂载，自动置 suppressed
  useEffect(() => {
    if (isTurnActive || bodyExpectedCandidates.length === 0) return undefined;
    let alive = true;
    const id = setTimeout(() => {
      if (!alive) return;
      setBodyDeliveryMap((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const c of bodyExpectedCandidates) {
          if (!mountedBodyKeysRef.current.has(c.candidateKey) && (!next[c.candidateKey] || next[c.candidateKey].status === 'pending')) {
            next[c.candidateKey] = { status: 'suppressed', dedupeKey: null };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 0);
    return () => {
      alive = false;
      clearTimeout(id);
    };
  }, [isTurnActive, bodyExpectedCandidates]);

  const bodyDeliverySummary = useMemo(() => {
    let anyPending = false;
    let anyValid = false;
    const okKeys = new Set();
    for (const c of bodyExpectedCandidates) {
      const rec = bodyDeliveryMap[c.candidateKey];
      if (!rec || rec.status === 'pending') {
        anyPending = true;
      } else if (rec.status === 'ok') {
        anyValid = true;
        if (rec.dedupeKey) okKeys.add(rec.dedupeKey);
      }
    }
    // 也纳入运行时通过其他路径上报的 ok 正文图
    for (const rec of Object.values(bodyDeliveryMap)) {
      if (rec?.status === 'ok') {
        anyValid = true;
        if (rec.dedupeKey) okKeys.add(rec.dedupeKey);
      }
    }
    return {
      settled: !anyPending,
      hasValid: anyValid,
      okKeys,
    };
  }, [bodyExpectedCandidates, bodyDeliveryMap]);

  // 与 TurnBubble 共用公共 resolveTurnWorkGroups(turn) 派生全部工作组图片候选
  const workGroups = useMemo(() => resolveTurnWorkGroups(turn), [turn]);
  const groupMediaByKey = useMemo(() => {
    const map = new Map();
    for (const g of workGroups) {
      const items = extractWorkGroupMediaItems(g.items, {
        workspaceRoot,
        sessionId: effSessionId,
        isRestricted,
        userAttachmentPaths,
      });
      map.set(g.groupKey, { groupKey: g.groupKey, toolCallIds: g.toolCallIds, items });
    }
    return map;
  }, [workGroups, workspaceRoot, effSessionId, isRestricted, userAttachmentPaths]);

  // 统一视口懒探测：将正文、画廊与全部工作组未探测项合并计入 hasAnyUnprobedMedia
  const galleryLocalCandidates = useMemo(() => {
    const bodyKeys = collectMarkdownInlineMediaKeys(fullText, { workspaceRoot, sessionId: effSessionId, isRestricted });
    return extractTurnGalleryItems(turn, {
      workspaceRoot,
      sessionId: effSessionId,
      isRestricted,
      bodyMediaKeys: bodyKeys,
      userAttachmentPaths,
    }).filter((c) => c.itemType === 'local');
  }, [turn, fullText, workspaceRoot, effSessionId, isRestricted, userAttachmentPaths]);

  const hasAnyUnprobedMedia = useMemo(() => {
    for (const c of bodyExpectedCandidates) {
      if (c.kind === 'local' && c.streamUrl && !peekProbeInlineMediaCache(c.streamUrl, { authScopeKey })) return true;
    }
    for (const c of galleryLocalCandidates) {
      if (c.streamUrl && !peekProbeInlineMediaCache(c.streamUrl, { authScopeKey })) return true;
    }
    for (const g of groupMediaByKey.values()) {
      for (const it of g.items) {
        if (it.itemType === 'local' && it.streamUrl && !peekProbeInlineMediaCache(it.streamUrl, { authScopeKey })) return true;
      }
    }
    return false;
  }, [bodyExpectedCandidates, galleryLocalCandidates, groupMediaByKey, authScopeKey]);

  const { sentinelRef, revealed } = useTurnViewportReveal(isTurnActive, hasAnyUnprobedMedia);

  // 终态已提升媒体键（正文有效展示 + 底部终态画廊已提升）→ 扣除行末重复缩略图
  const promotedMediaKeys = useMemo(() => {
    if (isTurnActive) return new Set();
    const set = new Set();
    for (const k of bodyDeliverySummary.okKeys) set.add(k);
    for (const img of bodyImages) {
      if (img?.dedupeKey) set.add(normalizeMediaDedupeKey(img.dedupeKey));
    }
    for (const k of galleryPromotedKeys) {
      set.add(k.startsWith('mem:') ? k : normalizeMediaDedupeKey(k));
    }
    return set;
  }, [isTurnActive, bodyDeliverySummary.okKeys, bodyImages, galleryPromotedKeys]);

  // 双作用域灯箱状态：scope: 'turn' | 'group'，以及交接托底快照
  // lightboxState = null | { scope: 'turn'|'group', groupKey?, toolCallIds?, items?, activeKey, activeDedupeKey, fallbackSnapshot?, pendingReleaseTx? }
  const [lightboxState, setLightboxState] = useState(null);
  const groupReadyGettersRef = useRef(new Map()); // groupKey -> { toolCallIds, getList }

  const registerGroupReadyList = useCallback((gKey, toolCallIds, getList) => {
    groupReadyGettersRef.current.set(String(gKey), { toolCallIds: toolCallIds || [], getList });
  }, []);

  const unregisterGroupReadyList = useCallback((gKey) => {
    groupReadyGettersRef.current.delete(String(gKey));
  }, []);

  const handleQuoteToComposer = useCallback((info) => {
    if (!canQuote) return;
    void quoteMediaToActiveComposer(info);
  }, [canQuote]);

  const registerBodyImage = useCallback((key, info) => {
    setBodyImages((prev) => {
      const idx = prev.findIndex((x) => x.key === key);
      if (idx >= 0) {
        const cur = prev[idx];
        if (cur.src === info.src && cur.path === info.path && cur.name === info.name) return prev;
        const next = prev.slice();
        next[idx] = { key, ...info };
        return next;
      }
      return [...prev, { key, ...info }];
    });
  }, []);

  const unregisterBodyImage = useCallback((key) => {
    setBodyImages((prev) => {
      if (!prev.some((x) => x.key === key)) return prev;
      return prev.filter((x) => x.key !== key);
    });
  }, []);

  const allTurnLightboxImages = useMemo(() => {
    const out = [];
    const seen = new Set();
    for (const img of bodyImages) {
      if (!img?.src || seen.has(img.key)) continue;
      seen.add(img.key);
      out.push(img);
    }
    for (const img of galleryImages) {
      if (!img?.src || seen.has(img.key)) continue;
      seen.add(img.key);
      out.push(img);
    }
    return out;
  }, [bodyImages, galleryImages]);

  // 根据当前 lightboxState 解析实时有效列表与当前项
  const resolvedLightbox = useMemo(() => {
    if (!lightboxState) return { list: [], idx: -1, active: null, fallback: null };
    if (lightboxState.scope === 'turn') {
      const list = allTurnLightboxImages;
      let idx = list.findIndex((x) => x.key === lightboxState.activeKey);
      if (idx < 0 && lightboxState.activeDedupeKey) {
        idx = list.findIndex((x) => x.dedupeKey && x.dedupeKey === lightboxState.activeDedupeKey);
      }
      if (idx >= 0) return { list, idx, active: list[idx], fallback: null };
      if (lightboxState.fallbackSnapshot) {
        return { list: [lightboxState.fallbackSnapshot], idx: 0, active: null, fallback: lightboxState.fallbackSnapshot };
      }
      return { list, idx: -1, active: null, fallback: null };
    }
    // scope === 'group'：优先按 toolCallIds 交集匹配最新工作组列表，退而按 groupKey，最后回落打开时的静态快照列表
    let matchedGetter = null;
    const targetIds = lightboxState.toolCallIds || [];
    if (targetIds.length > 0) {
      const idSet = new Set(targetIds);
      for (const [, entry] of groupReadyGettersRef.current.entries()) {
        if (entry.toolCallIds.some((id) => idSet.has(id))) {
          matchedGetter = entry;
          break;
        }
      }
    }
    if (!matchedGetter && lightboxState.groupKey != null) {
      matchedGetter = groupReadyGettersRef.current.get(String(lightboxState.groupKey)) || null;
    }
    const dynamicList = matchedGetter ? matchedGetter.getList() : [];
    const list = dynamicList.length > 0 ? dynamicList : (lightboxState.items || []);
    let idx = list.findIndex((x) => x.key === lightboxState.activeKey);
    if (idx < 0 && lightboxState.activeDedupeKey) {
      idx = list.findIndex((x) => x.dedupeKey && x.dedupeKey === lightboxState.activeDedupeKey);
    }
    if (idx >= 0) return { list, idx, active: list[idx], fallback: null };
    if (lightboxState.fallbackSnapshot) {
      return { list: [lightboxState.fallbackSnapshot], idx: 0, active: null, fallback: lightboxState.fallbackSnapshot };
    }
    return { list, idx: -1, active: null, fallback: null };
  }, [lightboxState, allTurnLightboxImages]);

  // 实时同步当前灯箱状态到模块级活跃表（供 App.jsx 两段 uuid 替换前快照移交）
  const syncLightboxRecord = useCallback((nextState, resolvedList, resolvedIdx) => {
    if (!lightboxTransferKey || !nextState) return;
    const curItem = (resolvedIdx >= 0 && resolvedList[resolvedIdx]) ? resolvedList[resolvedIdx] : nextState.fallbackSnapshot;
    if (!curItem) return;
    const serializeItem = (it) => ({
      key: it.key || nextState.activeKey,
      src: it.srcKind === 'local' ? '' : (it.src || it.dataUrl || ''),
      streamUrl: stripInlineMediaThumbParams(it.streamUrl || ''),
      hasThumbPreview: Boolean(it.hasThumbPreview),
      srcKind: it.srcKind || (it.streamUrl ? 'local' : 'data'),
      dataUrl: it.dataUrl || (it.srcKind !== 'local' ? it.src : ''),
      dedupeKey: it.dedupeKey || '',
      name: it.name || '图片',
      path: it.path || '',
      isSvg: Boolean(it.isSvg),
      isRemote: Boolean(it.isRemote),
      authScopeKey: it.authScopeKey || authScopeKey,
    });
    recordActiveLightboxState(lightboxTransferKey, {
      scope: nextState.scope,
      groupKey: nextState.groupKey || null,
      toolCallIds: nextState.toolCallIds || [],
      activeKey: curItem.key || nextState.activeKey,
      activeDedupeKey: curItem.dedupeKey || nextState.activeDedupeKey || '',
      activeSnapshot: serializeItem(curItem),
      snapshotItems: Array.isArray(resolvedList) ? resolvedList.map(serializeItem) : [],
    });
  }, [lightboxTransferKey, authScopeKey]);

  // 同步认领来自流式/本地副本的灯箱移交事务（useLayoutEffect 确保首帧零闪烁）
  const pendingTxRef = useRef(null);
  useLayoutEffect(() => {
    if (!lightboxTransferKey) return;
    const tx = claimPendingLightboxTransfer(lightboxTransferKey);
    if (!tx) return;
    pendingTxRef.current = tx;
    const nextState = {
      scope: tx.scope || 'turn',
      groupKey: tx.groupKey || null,
      toolCallIds: tx.toolCallIds || [],
      items: (Array.isArray(tx.snapshotItems) && tx.snapshotItems.length > 0)
        ? tx.snapshotItems
        : (tx.activeSnapshot ? [tx.activeSnapshot] : []),
      activeKey: tx.activeKey || '',
      activeDedupeKey: tx.activeDedupeKey || '',
      fallbackSnapshot: tx.activeSnapshot || null,
    };
    setLightboxState(nextState);
    // 立即续写进新 lightboxTransferKey 的活跃表，保障紧随其后的第 2 次 uuid 替换无断层
    recordActiveLightboxState(lightboxTransferKey, {
      scope: nextState.scope,
      groupKey: nextState.groupKey,
      toolCallIds: nextState.toolCallIds,
      activeKey: nextState.activeKey,
      activeDedupeKey: nextState.activeDedupeKey,
      activeSnapshot: tx.activeSnapshot,
      snapshotItems: tx.snapshotItems || [],
    });
  }, [lightboxTransferKey]);

  // 一旦新目标列表就绪或经过一个安全节拍，释放交接事务持有的那 1 份共享计数（绝不泄漏）
  useEffect(() => {
    const tx = pendingTxRef.current;
    if (!tx || tx.released) return undefined;
    if (resolvedLightbox.active) {
      pendingTxRef.current = null;
      releaseTransferTx(tx);
      return undefined;
    }
    const timer = setTimeout(() => {
      if (pendingTxRef.current === tx) {
        pendingTxRef.current = null;
      }
      releaseTransferTx(tx);
    }, 1500);
    return () => clearTimeout(timer);
  }, [resolvedLightbox.active]);

  useEffect(() => () => {
    if (pendingTxRef.current) {
      releaseTransferTx(pendingTxRef.current);
      pendingTxRef.current = null;
    }
  }, []);

  // 打开灯箱或翻页时同步刷新活跃表
  useEffect(() => {
    if (lightboxState && (resolvedLightbox.active || resolvedLightbox.fallback)) {
      syncLightboxRecord(lightboxState, resolvedLightbox.list, resolvedLightbox.idx);
    }
  }, [lightboxState, resolvedLightbox.active, resolvedLightbox.fallback, resolvedLightbox.list, resolvedLightbox.idx, syncLightboxRecord]);

  const openLightboxByKey = useCallback((key) => {
    if (!key) return;
    const found = allTurnLightboxImages.find((x) => x.key === key);
    const nextState = {
      scope: 'turn',
      groupKey: null,
      toolCallIds: [],
      items: null,
      activeKey: key,
      activeDedupeKey: found?.dedupeKey || '',
      fallbackSnapshot: null,
    };
    setLightboxState(nextState);
    if (found) {
      syncLightboxRecord(nextState, allTurnLightboxImages, allTurnLightboxImages.indexOf(found));
    }
  }, [allTurnLightboxImages, syncLightboxRecord]);

  const openGroupLightbox = useCallback((gKey, toolCallIds, seq, targetKey) => {
    if (!Array.isArray(seq) || seq.length === 0) return;
    const idx = Math.max(0, seq.findIndex((x) => x.key === targetKey));
    const cur = seq[idx];
    const nextState = {
      scope: 'group',
      groupKey: String(gKey),
      toolCallIds: Array.isArray(toolCallIds) ? [...toolCallIds] : [],
      items: seq,
      activeKey: cur.key,
      activeDedupeKey: cur.dedupeKey || '',
      fallbackSnapshot: null,
    };
    setLightboxState(nextState);
    syncLightboxRecord(nextState, seq, idx);
  }, [syncLightboxRecord]);

  const handleCloseLightbox = useCallback(() => {
    setLightboxState(null);
    if (pendingTxRef.current) {
      releaseTransferTx(pendingTxRef.current);
      pendingTxRef.current = null;
    }
    clearActiveLightboxByUserClose(lightboxTransferKey);
  }, [lightboxTransferKey]);

  const handleLightboxNav = useCallback((delta) => {
    setLightboxState((prev) => {
      if (!prev) return null;
      const { list, idx } = resolvedLightbox;
      if (!list.length) return prev;
      const baseIdx = idx >= 0 ? idx : 0;
      const nextIdx = ((baseIdx + delta) % list.length + list.length) % list.length;
      const target = list[nextIdx];
      return {
        ...prev,
        activeKey: target.key,
        activeDedupeKey: target.dedupeKey || '',
        fallbackSnapshot: null,
      };
    });
  }, [resolvedLightbox]);

  const ctxValue = useMemo(
    () => ({
      enabled: true,
      workspaceRoot,
      sessionId: effSessionId,
      authScopeKey,
      isTurnActive,
      shouldProbe: revealed,
      canQuote,
      isRestricted,
      useRemoteThumb,
      promotedMediaKeys,
      groupMediaByKey,
      onQuoteToComposer: handleQuoteToComposer,
      registerBodyImage,
      unregisterBodyImage,
      reportBodyDeliveryStatus,
      openLightboxByKey,
      openGroupLightbox,
      registerGroupReadyList,
      unregisterGroupReadyList,
    }),
    [
      workspaceRoot,
      effSessionId,
      authScopeKey,
      isTurnActive,
      revealed,
      canQuote,
      isRestricted,
      useRemoteThumb,
      promotedMediaKeys,
      groupMediaByKey,
      handleQuoteToComposer,
      registerBodyImage,
      unregisterBodyImage,
      reportBodyDeliveryStatus,
      openLightboxByKey,
      openGroupLightbox,
      registerGroupReadyList,
      unregisterGroupReadyList,
    ],
  );

  // 流式生成期与断线重接运行期（isTurnActive === true）绝不渲染底部终态大图画廊
  const galleryEl = isTurnActive ? null : (
    <ChatInlineMediaGallery
      turn={turn}
      fullText={fullText}
      sessionId={effSessionId}
      authScopeKey={authScopeKey}
      shouldProbe={revealed}
      isLive={isLive}
      isLiveOrRecent={isLiveOrRecent}
      userAttachmentPaths={userAttachmentPaths}
      bodyDeliverySettled={bodyDeliverySummary.settled}
      hasValidBodyDelivery={bodyDeliverySummary.hasValid}
      canQuote={canQuote}
      isRestricted={isRestricted}
      useRemoteThumb={useRemoteThumb}
      onQuoteToComposer={handleQuoteToComposer}
      onGalleryImagesChange={setGalleryImages}
      onPromotedKeysChange={setGalleryPromotedKeys}
      onOpenLightbox={openLightboxByKey}
    />
  );

  const hasMultiple = resolvedLightbox.list.length > 1;
  const counter = (resolvedLightbox.active || resolvedLightbox.fallback)
    ? `${Math.max(1, resolvedLightbox.idx + 1)} / ${Math.max(1, resolvedLightbox.list.length)}`
    : '';

  return (
    <ChatInlineMediaContext.Provider value={ctxValue}>
      {!revealed && hasAnyUnprobedMedia && (
        <span ref={sentinelRef} className="block h-0 overflow-hidden" aria-hidden="true" />
      )}
      {typeof children === 'function'
        ? children({ gallery: galleryEl })
        : (
          <>
            {children}
            {galleryEl}
          </>
        )}
      <ManagedTurnLightbox
        activeImg={resolvedLightbox.active}
        fallbackSnapshot={resolvedLightbox.fallback}
        counter={counter}
        canQuote={canQuote}
        isRestricted={isRestricted}
        onQuoteToComposer={handleQuoteToComposer}
        onPrev={hasMultiple ? () => handleLightboxNav(-1) : null}
        onNext={hasMultiple ? () => handleLightboxNav(1) : null}
        onClose={handleCloseLightbox}
      />
    </ChatInlineMediaContext.Provider>
  );
}

// ── 同回合统一媒体作用域与全屏灯箱宿主（供 TurnBubble 与 MessageBubble 助手回复共用） ──
export function TurnInlineMediaHost({
  turn,
  fullText = '',
  isLive = false,
  isLiveTurn = false,
  isLiveOrRecent = false,
  userAttachmentPaths = null,
  isReadOnly = false,
  sessionId = '',
  lightboxTransferKey = '',
  subagentStreamKey = '',
  children,
}) {
  const wsCtx = useContext(ChatWorkspaceContext);
  const ctxSessionId = useContext(MediaSessionIdContext);
  const workspaceRoot = wsCtx?.workspaceRoot || '';
  const remoteAuth = useStore((s) => s.remoteAuth);
  const authResolved = Boolean(remoteAuth?.resolved);
  const authIsLocal = remoteAuth?.isLocal === true;
  const authViaTunnel = Boolean(remoteAuth?.viaTunnel);
  const authProfile = remoteAuth?.accessProfile ?? '';
  // 响应式 Fail-Closed：/api/auth-status 未落定或非本机时一律受限
  const isRestricted = !authResolved || !authIsLocal;
  // 非本机远程已落定时，对话位图气泡自动启用按需缩略图（SVG 保持原图直通）
  const useRemoteThumb = Boolean(authResolved && !authIsLocal);
  const authScopeKey = `${authResolved ? '1' : '0'}:${authIsLocal ? '1' : '0'}:${authViaTunnel ? '1' : '0'}:${authProfile}`;

  useLayoutEffect(() => {
    syncInlineMediaAuthScope(authScopeKey);
  }, [authScopeKey]);

  const canQuote = !isReadOnly && !isRestricted;
  const effSessionId = isRestricted ? '' : pickUuidSessionId(sessionId, turn?.sessionId, ctxSessionId);
  const isTurnActive = Boolean(isLive || isLiveTurn);

  // 不可变跨回合隔离键：绝不拼接可变的 ownerKey（防草稿升格真实 UUID 时意外销毁状态）
  const rawUuid = typeof turn?.uuid === 'string' ? turn.uuid : '';
  const isStreamingSentinel = rawUuid === 'streaming' || rawUuid.startsWith('streaming-');
  const turnScopeKey = isStreamingSentinel
    ? (turn?._streamRunId != null
      ? `${rawUuid}:${turn._streamRunId}`
      : (subagentStreamKey ? `streaming-subagent:${subagentStreamKey}` : `${rawUuid}:0`))
    : (rawUuid || 'turn-static');

  const effTransferKey = lightboxTransferKey || rawUuid || turnScopeKey;

  return (
    <TurnInlineMediaScopeInner
      key={turnScopeKey}
      turn={turn}
      fullText={fullText}
      isLive={isLive}
      isTurnActive={isTurnActive}
      isLiveOrRecent={isLiveOrRecent}
      userAttachmentPaths={userAttachmentPaths}
      isReadOnly={isReadOnly}
      workspaceRoot={workspaceRoot}
      effSessionId={effSessionId}
      authScopeKey={authScopeKey}
      isRestricted={isRestricted}
      useRemoteThumb={useRemoteThumb}
      canQuote={canQuote}
      lightboxTransferKey={effTransferKey}
    >
      {children}
    </TurnInlineMediaScopeInner>
  );
}
