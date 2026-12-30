// r343: AI 消息流内联媒体预览组件集（图片、视频、音频、远程防外带占位卡、底部内联媒体画廊与同回合灯箱宿主）。
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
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
  ShieldAlert,
} from './Icon.jsx';
import { ImageLightbox, copyImageToClipboardSync } from './ImageLightbox.jsx';
import { ChatWorkspaceContext, showChatLinkNotice } from './ChatLinkPopover.jsx';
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
import { resolveImageSrc, oversizedImageDataNote } from '../utils/markdownImages.js';
import { buildStaticSvgDataUrl } from '../utils/svgSanitize.js';
import {
  DEFAULT_VISIBLE_GALLERY_ITEMS,
  appendMediaVersionParam,
  collectMarkdownInlineMediaKeys,
  extractTurnGalleryItems,
  invalidateInlineMediaCache,
  isPathStrictlyInside,
  loadInlineMediaBlob,
  peekProbeInlineMediaCache,
  probeInlineMedia,
  parseChatMediaTarget,
  safeMediaBasename,
  shouldDisplayReadMediaCandidate,
  shouldTriggerLiveMediaInvalidation,
  subscribeInlineMediaKey,
} from '../utils/chatInlineMedia.js';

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

// ── r352 M14: 工作区外 P1–P3 确定性媒体安全兜底卡（仅安全只读 reveal/复制路径；公网受限父层纵深脱敏仅传 basename） ──
function OutOfWorkspaceMediaCard({ displayName: propDisplayName = '', path = '', mediaKind = 'image', isRestricted = false }) {
  const displayName = propDisplayName || safeMediaBasename(path) || '媒体文件';
  const [copied, setCopied] = useState(false);
  const [revealing, setRevealing] = useState(false);

  const handleReveal = async (e) => {
    e.stopPropagation();
    if (isRestricted || revealing || !path) return;
    setRevealing(true);
    try {
      const r = await fetch('/api/files/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        showChatLinkNotice(d.error || `无法打开文件所在目录 (HTTP ${r.status})`, 'warn');
      }
    } catch {
      showChatLinkNotice('无法连接本地服务打开文件夹', 'error');
    } finally {
      setRevealing(false);
    }
  };

  const handleCopyPath = async (e) => {
    e.stopPropagation();
    if (isRestricted || !path) return;
    if (await copyText(path)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const KindIcon = mediaKind === 'video' ? Film : (mediaKind === 'audio' ? Music : ImageIcon);

  return (
    <div
      data-testid="out-of-workspace-media-card"
      data-restricted={isRestricted ? '1' : '0'}
      className="rounded-lg border border-canvas-deep bg-canvas-warm/80 px-3 py-2 text-[length:var(--fs-meta)] font-body text-ink-soft flex items-center justify-between gap-2.5 max-w-full min-w-0"
    >
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <KindIcon size={14} className="text-accent shrink-0" />
        <div className="min-w-0 flex-1">
          <div
            className="font-mono text-ink truncate"
            title={isRestricted ? displayName : path}
          >
            {displayName}
          </div>
          <div className="text-[length:var(--fs-meta)] text-ink-faint truncate">
            {isRestricted ? '工作区外媒体产物（远程受限模式已脱敏）' : '工作区外媒体产物（不在预览白名单目录）'}
          </div>
        </div>
      </div>
      {!isRestricted && (
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="oow-media-reveal-btn"
            disabled={revealing}
            onClick={handleReveal}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft hover:text-ink text-[length:var(--fs-meta)] transition-colors disabled:opacity-45"
          >
            <FolderOpen size={14} />
            <span>在文件夹中显示</span>
          </button>
          <button
            type="button"
            data-testid="oow-media-copy-path-btn"
            onClick={handleCopyPath}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas hover:bg-canvas-warm text-ink-soft hover:text-ink text-[length:var(--fs-meta)] transition-colors"
          >
            {copied ? <Check size={14} className="text-success" /> : <Copy size={14} />}
            <span>{copied ? '已复制' : '复制路径'}</span>
          </button>
        </div>
      )}
    </div>
  );
}

const DEFAULT_CHAT_INLINE_MEDIA_CTX = Object.freeze({
  enabled: false,
  workspaceRoot: '',
  registerBodyImage: null,
  unregisterBodyImage: null,
  openLightboxByKey: null,
});

export const ChatInlineMediaContext = createContext(DEFAULT_CHAT_INLINE_MEDIA_CTX);

// ── 公共动作：点击「在右侧文件面板打开」（含他项目锁定保护与跨根媒体标记） ──────────────
export function openInlineMediaInFilePanel({ path, workspaceRoot = '' }) {
  if (!path) return;
  const locked = getLockedPanelScope();
  if (locked && locked.projectPath) {
    const lockedKey = normalizePathKeyForCompare(locked.projectPath);
    const currentWsKey = normalizePathKeyForCompare(workspaceRoot);
    const insideLocked = isPathStrictlyInside(path, locked.projectPath);
    // 面板锁定在项目 B 时，用户在项目 A 对话中点击任意媒体（含生图保存目录/上传目录）均不破坏锁定
    if (!insideLocked && (!currentWsKey || lockedKey !== currentWsKey)) {
      showChatLinkNotice('右侧面板已锁定到其他工作区，请先解锁后再打开该文件', 'warn');
      return;
    }
  }
  const insideCurrentWs = Boolean(workspaceRoot && isPathStrictlyInside(path, workspaceRoot));
  const detail = {
    path,
    projectPath: workspaceRoot || '',
    mediaScope: 'inline',
    inlineWithin: workspaceRoot || '',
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

// ── 公共 Hook：外层 .chat-turn-block + [data-chat-scroll] 双引擎一致视口懒探测 ──────────
const REVEAL_ROOT_MARGIN_PX = 400;

function useTurnViewportReveal(isLive, active) {
  const [sentinelEl, setSentinelEl] = useState(null);
  const [revealed, setRevealed] = useState(() => Boolean(isLive));

  useEffect(() => {
    if (isLive && !revealed) {
      setRevealed(true);
    }
  }, [isLive, revealed]);

  useEffect(() => {
    if (revealed || !active || !sentinelEl) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      setRevealed(true);
      return undefined;
    }
    const rootEl = sentinelEl.closest?.('[data-chat-scroll]') || null;
    const targetEl = sentinelEl.closest?.('.chat-turn-block') || sentinelEl;
    let done = false;
    let rafId = 0;

    const triggerReveal = () => {
      if (done) return;
      done = true;
      setRevealed(true);
    };

    const checkRect = () => {
      rafId = 0;
      if (done) return;
      const rect = targetEl.getBoundingClientRect();
      // 跳过尚未布局或隐藏的零盒（仅在容器有有效高度时判定）
      if (rect.width === 0 && rect.height === 0) return;
      const rootRect = rootEl
        ? rootEl.getBoundingClientRect()
        : { top: 0, bottom: window.innerHeight || 0 };
      if (rect.bottom >= rootRect.top - REVEAL_ROOT_MARGIN_PX && rect.top <= rootRect.bottom + REVEAL_ROOT_MARGIN_PX) {
        triggerReveal();
      }
    };

    const scheduleCheck = () => {
      if (done || rafId) return;
      rafId = window.requestAnimationFrame(checkRect);
    };

    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          io.disconnect();
          triggerReveal();
        }
      },
      { root: rootEl, rootMargin: `${REVEAL_ROOT_MARGIN_PX}px 0px` },
    );
    io.observe(targetEl);

    // 节点初次挂载或从哨兵切换为画廊后立即兜底校验一次，并监听 scroll / contentvisibilityautostatechange
    scheduleCheck();
    const scrollTarget = rootEl || window;
    scrollTarget.addEventListener('scroll', scheduleCheck, { passive: true });
    targetEl.addEventListener('contentvisibilityautostatechange', scheduleCheck);

    return () => {
      done = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      io.disconnect();
      scrollTarget.removeEventListener('scroll', scheduleCheck);
      targetEl.removeEventListener('contentvisibilityautostatechange', scheduleCheck);
    };
  }, [revealed, active, sentinelEl]);

  return { sentinelRef: setSentinelEl, revealed };
}

// ── 公共子组件：视频与音频原生播放器（绝不自动播放、纯音频 WebM 紧凑适配、卸载零假报错）──
const MEDIA_ERROR_RETRY_DELAYS = [500, 1500];

function InlineMediaVideo({ streamUrl, fileName, path, workspaceRoot }) {
  const videoRef = useRef(null);
  const disposedRef = useRef(false);
  const retryTimerRef = useRef(0);
  const [retryCount, setRetryCount] = useState(0);
  const [audioOnlyWebm, setAudioOnlyWebm] = useState(false);

  const isWebm = /\.webm$/i.test(fileName || path || '');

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
      className="block my-2 rounded-lg border border-canvas-deep bg-canvas-warm/70 overflow-hidden max-w-full"
    >
      <span className="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-canvas-deep/60 text-[0.75rem] text-ink-soft min-w-0">
        <span className="flex items-center gap-1.5 min-w-0">
          {audioOnlyWebm ? <Music size={12} className="text-accent shrink-0" /> : <Film size={12} className="text-accent shrink-0" />}
          <span className="truncate font-mono" title={path || fileName}>{fileName}</span>
        </span>
        {path && (
          <button
            type="button"
            data-testid="inline-media-open-file"
            onClick={(e) => {
              e.stopPropagation();
              openInlineMediaInFilePanel({ path, workspaceRoot });
            }}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[0.75rem] text-ink-muted hover:text-accent hover:bg-canvas-deep/60 transition-colors shrink-0"
            title="在右侧文件面板打开"
          >
            <FolderOpen size={11} />
            <span>在右侧文件面板打开</span>
          </button>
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
              : 'w-full max-w-full max-h-[360px] block'
          }
        />
      </span>
    </span>
  );
}

function InlineMediaAudio({ streamUrl, fileName, path, workspaceRoot }) {
  const audioRef = useRef(null);
  const disposedRef = useRef(false);
  const retryTimerRef = useRef(0);
  const [retryCount, setRetryCount] = useState(0);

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
      className="block my-2 rounded-lg border border-canvas-deep bg-canvas-warm/70 px-2.5 py-2 space-y-1.5 max-w-full"
    >
      <span className="flex items-center justify-between gap-2 text-[0.75rem] text-ink-soft min-w-0">
        <span className="flex items-center gap-1.5 min-w-0">
          <Music size={12} className="text-accent shrink-0" />
          <span className="truncate font-mono" title={path || fileName}>{fileName}</span>
        </span>
        {path && (
          <button
            type="button"
            data-testid="inline-media-open-file"
            onClick={(e) => {
              e.stopPropagation();
              openInlineMediaInFilePanel({ path, workspaceRoot });
            }}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[0.75rem] text-ink-muted hover:text-accent hover:bg-canvas-deep/60 transition-colors shrink-0"
            title="在右侧文件面板打开"
          >
            <FolderOpen size={11} />
            <span>在右侧文件面板打开</span>
          </button>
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
      className="block my-2 rounded-lg border border-canvas-deep bg-canvas-warm/80 px-3 py-2 text-[0.8rem] font-body text-ink-soft max-w-full"
    >
      <span className="flex items-start gap-2 min-w-0">
        <ShieldAlert size={14} className="text-amber-600 shrink-0 mt-0.5" />
        <span className="block flex-1 min-w-0 space-y-1">
          <span className="flex items-center flex-wrap gap-x-2 gap-y-0.5">
            <span className="font-medium text-ink">
              {isAv ? '已阻止自动加载远程音视频外链' : '已阻止自动加载远程图片'}
            </span>
            {alt && <span className="text-[0.75rem] text-ink-muted truncate max-w-[240px]">({alt})</span>}
          </span>
          <span className="block text-[0.75rem] font-mono text-ink-muted truncate" title={`${target.displayOrigin}${target.displayPath}`}>
            来源：{target.displayOrigin}{target.displayPath}
          </span>
          <span className="block text-[0.75rem] text-ink-faint">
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
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-accent-muted bg-accent-subtle/50 text-accent hover:bg-accent-subtle text-[0.75rem] font-medium transition-colors"
              >
                <ImageIcon size={12} />
                <span>加载此图片</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas text-ink-muted hover:text-ink text-[0.75rem] transition-colors"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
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
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-canvas-deep bg-canvas text-ink-muted hover:text-accent text-[0.75rem] transition-colors"
              >
                <ExternalLink size={12} />
                <span>在外部浏览器打开</span>
              </a>
            )}
          </span>
        </span>
      </span>
    </span>
  );
}

// ── 本地/内存图片卡片（走 4 槽 loadInlineMediaBlob，防 429 丢图 + SVG 安全清洗 + 同名覆写刷新） ──
function LoadedLocalImageCard({
  streamUrl,
  dedupeKey = '',
  probeVer = '',
  isSvg,
  fileName,
  path,
  workspaceRoot,
  alt,
  title,
  fallbackSrc = '',
  single = false,
  lightboxKey,
  onSrcReady,
  onOpenLightbox,
  canQuote = true,
  isRestricted = false,
  onQuoteToComposer = null,
}) {
  const [state, setState] = useState({ status: 'loading', src: '', usedFallback: false });
  const [verNonce, setVerNonce] = useState(probeVer || '');
  const [copiedImg, setCopiedImg] = useState(false);

  useEffect(() => {
    if (probeVer) setVerNonce(probeVer);
  }, [probeVer]);

  // 订阅该 dedupeKey 的定向缓存失效通知，重探拿最新 ver 驱动 <img> 立显新帧
  useEffect(() => {
    if (!dedupeKey) return undefined;
    let alive = true;
    return subscribeInlineMediaKey(dedupeKey, () => {
      probeInlineMedia(streamUrl).then((res) => {
        if (!alive || res?.aborted) return;
        if (res?.ok) setVerNonce(res.ver || String(Date.now()));
      });
    });
  }, [dedupeKey, streamUrl]);

  const effectiveUrl = verNonce ? appendMediaVersionParam(streamUrl, verNonce) : streamUrl;

  useEffect(() => {
    let cancelled = false;
    let ownedObjectUrl = '';
    const ac = new AbortController();

    setState((prev) => (prev.status === 'ok' ? prev : { status: 'loading', src: '', usedFallback: false }));
    loadInlineMediaBlob(effectiveUrl, { isSvg, signal: ac.signal }).then((res) => {
      if (cancelled) {
        if (res?.isObjectUrl && res.src) {
          try { URL.revokeObjectURL(res.src); } catch {}
        }
        return;
      }
      if (res?.ok && res.src) {
        if (res.isObjectUrl) ownedObjectUrl = res.src;
        setState({ status: 'ok', src: res.src, usedFallback: false });
        onSrcReady?.(lightboxKey, {
          src: res.src,
          name: fileName || alt || '图片',
          path,
          isSvg,
          isRemote: false,
        });
      } else if (fallbackSrc) {
        setState({ status: 'ok', src: fallbackSrc, usedFallback: true });
        onSrcReady?.(lightboxKey, {
          src: fallbackSrc,
          name: fileName || alt || '图片',
          path: '',
          isSvg,
          isRemote: false,
        });
      } else {
        setState({ status: 'failed', src: '', usedFallback: false });
        onSrcReady?.(lightboxKey, null);
      }
    });

    return () => {
      cancelled = true;
      ac.abort();
      if (ownedObjectUrl) {
        try { URL.revokeObjectURL(ownedObjectUrl); } catch {}
      }
      onSrcReady?.(lightboxKey, null);
    };
  }, [effectiveUrl, isSvg, fallbackSrc, fileName, alt, path, lightboxKey, onSrcReady]);

  if (state.status === 'failed') return null;
  if (state.status === 'loading') {
    return (
      <span
        className={`block rounded-lg border border-canvas-deep/70 bg-canvas-warm/50 animate-pulse ${
          single ? 'h-40 w-64 max-w-full my-2' : 'aspect-[4/3] w-full'
        }`}
        aria-hidden="true"
      />
    );
  }

  const showOpenBtn = Boolean(path && !state.usedFallback);
  const handleCardCopy = (e) => {
    e.stopPropagation();
    copyImageToClipboardSync({
      src: state.src,
      isSvg,
      isRemote: false,
      onSuccess: () => { setCopiedImg(true); setTimeout(() => setCopiedImg(false), 1600); },
      onFallbackSvg: () => { setCopiedImg(true); setTimeout(() => setCopiedImg(false), 1600); },
      onError: (msg) => showChatLinkNotice(msg || '复制图片失败', 'warn'),
    });
  };

  return (
    <span
      data-testid="inline-media-image"
      data-media-name={fileName || alt || undefined}
      data-media-ver={verNonce || undefined}
      className={`group/media overflow-hidden rounded-lg border border-canvas-deep bg-canvas-warm/40 ${
        single ? 'inline-flex flex-col min-w-[200px] max-w-full my-2 align-top' : 'flex flex-col w-full'
      }`}
    >
      <span
        className={
          single
            ? 'flex items-center justify-center p-1.5 min-w-[96px] min-h-[48px]'
            : 'flex items-center justify-center w-full h-44 bg-canvas-warm/60 p-1'
        }
      >
        <img
          src={state.src}
          alt={alt || fileName || ''}
          title={title || fileName || undefined}
          onClick={() => onOpenLightbox?.(lightboxKey)}
          className={
            single
              ? 'block max-w-full max-h-[360px] w-auto h-auto object-contain cursor-zoom-in'
              : 'block max-w-full max-h-full w-auto h-auto object-contain cursor-zoom-in'
          }
        />
      </span>
      <span className="flex items-center justify-between gap-1.5 px-2 py-1 border-t border-canvas-deep/60 bg-canvas-warm/80 text-[length:var(--fs-meta)] text-ink-soft min-w-0">
        <span className="truncate font-mono max-w-[140px]" title={isRestricted ? (fileName || alt || '图片') : (path || fileName)}>
          {fileName || alt || '图片'}
        </span>
        <span className="inline-flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-testid="inline-media-copy-btn"
            onClick={handleCardCopy}
            title="复制图片"
            aria-label="复制图片"
            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] text-ink-muted hover:text-ink hover:bg-canvas-deep/60 transition-colors shrink-0"
          >
            {copiedImg ? <Check size={14} className="text-success" /> : <Copy size={14} />}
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
                  src: state.src,
                  name: fileName || alt || '图片',
                  path: state.usedFallback ? '' : path,
                  isSvg,
                  isRemote: false,
                });
              }}
              title={!canQuote || isRestricted ? '当前会话只读或已归档，不可引用' : '引用到输入框'}
              aria-label="引用到输入框"
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] text-ink-muted hover:text-accent hover:bg-canvas-deep/60 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0"
            >
              <CornerLeftUp size={14} />
            </button>
          )}
          {showOpenBtn && (
            <button
              type="button"
              data-testid="inline-media-open-file"
              onClick={(e) => {
                e.stopPropagation();
                openInlineMediaInFilePanel({ path, workspaceRoot });
              }}
              title="在右侧文件面板打开"
              aria-label="在右侧文件面板打开"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[length:var(--fs-meta)] text-ink-muted hover:text-accent hover:bg-canvas-deep/60 transition-colors shrink-0"
            >
              <FolderOpen size={14} />
              <span>打开</span>
            </button>
          )}
        </span>
      </span>
    </span>
  );
}

// ── 来源 1：正文内联媒体渲染器（MarkdownRenderer.jsx 的 img 槽委托目标） ────────────────
export function MarkdownInlineMedia({ src, alt, title, width, height, basePath, isStreaming = false }) {
  const ctx = useContext(ChatInlineMediaContext);

  // 未启用聊天媒体上下文（文件预览/产物抽屉/SSR 单测）：严格保持原 MarkdownRenderer <img> 0 字节变动！
  if (!ctx?.enabled) {
    const resolved = resolveImageSrc(src, basePath);
    const oversized = oversizedImageDataNote(resolved);
    if (oversized) {
      return (
        <div className="my-3 rounded border border-canvas-deep bg-canvas-warm px-3 py-2 text-[0.8125rem] text-ink-muted flex items-center gap-1.5">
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
    () => parseChatMediaTarget(src, { workspaceRoot: ctx.workspaceRoot, baseDir }),
    [src, ctx.workspaceRoot, baseDir],
  );

  // 远程图片单次确认态严格绑定精确 URL，URL 变更自动恢复阻断
  const [confirmedUrl, setConfirmedUrl] = useState('');
  const instanceKeyRef = useRef(`body-${Math.random().toString(36).slice(2, 10)}`);
  const lightboxKey = target.kind === 'local'
    ? `body:${target.dedupeKey}`
    : `${instanceKeyRef.current}:${target.kind}`;

  const isLocal = target.kind === 'local';
  const currentStreamUrl = isLocal ? target.streamUrl : '';
  const cachedProbe = isLocal ? peekProbeInlineMediaCache(currentStreamUrl) : null;
  const { sentinelRef, revealed } = useTurnViewportReveal(isStreaming, isLocal && !cachedProbe);
  const [probeState, setProbeState] = useState(() => ({
    url: currentStreamUrl,
    status: cachedProbe ? (cachedProbe.ok ? 'ok' : 'failed') : 'idle',
  }));
  const effectiveProbeStatus = !isLocal
    ? 'idle'
    : (cachedProbe
      ? (cachedProbe.ok ? 'ok' : 'failed')
      : (probeState.url === currentStreamUrl ? probeState.status : 'idle'));

  useEffect(() => {
    if (!isLocal) return undefined;
    const hit = peekProbeInlineMediaCache(currentStreamUrl);
    if (hit) {
      setProbeState({ url: currentStreamUrl, status: hit.ok ? 'ok' : 'failed' });
      return undefined;
    }
    setProbeState({ url: currentStreamUrl, status: 'idle' });
    if (!revealed) {
      return undefined;
    }
    let cancelled = false;
    const ac = new AbortController();
    probeInlineMedia(currentStreamUrl, { signal: ac.signal }).then((res) => {
      if (cancelled || res?.aborted) return;
      setProbeState({ url: currentStreamUrl, status: res?.ok ? 'ok' : 'failed' });
    });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [isLocal, currentStreamUrl, revealed]);

  // 卸载时从本回合灯箱序列注销
  useEffect(() => () => {
    ctx.unregisterBodyImage?.(lightboxKey);
  }, [ctx, lightboxKey]);

  const handleSrcReady = useCallback((key, info) => {
    if (info) ctx.registerBodyImage?.(key, info);
    else ctx.unregisterBodyImage?.(key);
  }, [ctx]);

  // data-image / 远程确认图片注册到灯箱序列
  const dataImageSrc = useMemo(() => {
    if (target.kind !== 'data-image' || target.oversized) return '';
    if (target.src) return target.src;
    if (target.isSvg && target.rawSvg) return buildStaticSvgDataUrl(target.rawSvg) || '';
    return '';
  }, [target]);

  const remoteConfirmed = target.kind === 'remote' && target.remoteKind === 'image' && confirmedUrl === target.url;

  useEffect(() => {
    if (target.kind === 'data-image' && !target.oversized && dataImageSrc) {
      ctx.registerBodyImage?.(lightboxKey, {
        src: dataImageSrc,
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
        <span className="inline-flex items-center gap-1.5 my-3 rounded border border-canvas-deep bg-canvas-warm px-3 py-2 text-[0.8125rem] text-ink-muted">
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
        onConfirmImage={target.remoteKind === 'image' ? (u) => setConfirmedUrl(u) : null}
      />
    );
  }

  // 本地媒体：未进入视口先挂零高哨兵；探测失败静默返回 null
  if (!revealed && effectiveProbeStatus === 'idle') {
    return <span ref={sentinelRef} className="block h-0 overflow-hidden" aria-hidden="true" />;
  }
  if (effectiveProbeStatus !== 'ok') {
    return null;
  }

  if (target.mediaKind === 'image') {
    return (
      <LoadedLocalImageCard
        streamUrl={target.streamUrl}
        dedupeKey={target.dedupeKey}
        probeVer={cachedProbe?.ver || ''}
        isSvg={target.isSvg}
        fileName={target.fileName}
        path={target.path}
        workspaceRoot={target.workspaceRoot}
        alt={alt}
        title={title}
        single
        lightboxKey={lightboxKey}
        onSrcReady={handleSrcReady}
        onOpenLightbox={ctx.openLightboxByKey}
        canQuote={ctx.canQuote !== false}
        isRestricted={Boolean(ctx.isRestricted)}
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
      />
    );
  }

  return null;
}

// ── 来源 2 + 来源 3：底部「内联媒体画廊」 ────────────────────────────────────────────
function toProbeEntry(res) {
  if (!res) return null;
  return {
    status: res.ok ? 'ok' : 'failed',
    code: res.code || '',
    lastModifiedMs: res.lastModifiedMs ?? null,
    clockOffsetMs: res.clockOffsetMs ?? 0,
    ver: res.ver || '',
  };
}

export function ChatInlineMediaGallery({
  turn,
  fullText = '',
  isLive = false,
  isLiveOrRecent = false,
  userAttachmentPaths = null,
  canQuote = true,
  isRestricted = false,
  onQuoteToComposer = null,
  onGalleryImagesChange,
  onOpenLightbox,
}) {
  ensureMediaWatchListener();
  const wsCtx = useContext(ChatWorkspaceContext);
  const workspaceRoot = wsCtx?.workspaceRoot || '';

  const bodyMediaKeys = useMemo(
    () => collectMarkdownInlineMediaKeys(fullText, { workspaceRoot }),
    [fullText, workspaceRoot],
  );
  const candidates = useMemo(
    () => extractTurnGalleryItems(turn, { workspaceRoot, bodyMediaKeys, userAttachmentPaths }),
    [turn, workspaceRoot, bodyMediaKeys, userAttachmentPaths],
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

  const hasUnprobedLocal = useMemo(
    () => localCandidates.some((c) => !peekProbeInlineMediaCache(c.streamUrl)),
    [localCandidates],
  );

  // 持久化 revealed 标志：防流式首工具探测全败卸载哨兵后，后续工具新出图死锁不探测
  const { sentinelRef, revealed } = useTurnViewportReveal(isLive, hasUnprobedLocal);

  // streamUrl -> { status: 'ok' | 'failed', code, lastModifiedMs, clockOffsetMs, ver }
  const [probeMap, setProbeMap] = useState(() => {
    const init = {};
    for (const c of localCandidates) {
      const hit = peekProbeInlineMediaCache(c.streamUrl);
      if (hit) init[c.streamUrl] = toProbeEntry(hit);
    }
    return init;
  });

  // 订阅各候选 dedupeKey 的定向缓存失效，精准重探对应项
  useEffect(() => {
    if (localCandidates.length === 0) return undefined;
    let alive = true;
    const unsubs = [];
    for (const c of localCandidates) {
      if (!c.dedupeKey) continue;
      unsubs.push(subscribeInlineMediaKey(c.dedupeKey, () => {
        probeInlineMedia(c.streamUrl).then((res) => {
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
  }, [localSignature, localCandidates]);

  useEffect(() => {
    if (localCandidates.length === 0) return undefined;
    const cachedUpdates = {};
    let hasCachedUpdate = false;
    const toProbe = [];
    for (const c of localCandidates) {
      const hit = peekProbeInlineMediaCache(c.streamUrl);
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
    if (toProbe.length === 0 || !revealed) return undefined;

    let cancelled = false;
    const ac = new AbortController();
    const delayMs = isLive ? 250 : 0;

    const run = () => {
      for (const c of toProbe) {
        probeInlineMedia(c.streamUrl, { signal: ac.signal }).then((res) => {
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
    // 刻意按 localSignature、revealed、isLive 触发，不因 probeMap 自身变更重复抖动
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localSignature, revealed, isLive]);

  const [expanded, setExpanded] = useState(false);

  // 收敛有效展示条目（修复首帧失败缓存读取 + Read 15min 新鲜窗 + P1–P3 MEDIA_FORBIDDEN 安全兜底卡）
  const resolvedItems = useMemo(() => {
    const out = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      if (c.itemType === 'memory-image') {
        const src = c.src || (c.isSvg && c.rawSvg ? buildStaticSvgDataUrl(c.rawSvg) : null);
        if (!src) continue;
        out.push({
          key: `gal-mem:${c.fingerprint}`,
          kind: 'memory-image',
          mediaKind: 'image',
          src,
          isSvg: Boolean(c.isSvg),
          name: `生成图片 ${i + 1}`,
        });
        continue;
      }
      const cached = peekProbeInlineMediaCache(c.streamUrl);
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
        const fb = c.fallbackImage;
        const src = fb.src || (fb.isSvg && fb.rawSvg ? buildStaticSvgDataUrl(fb.rawSvg) : null);
        if (src) {
          out.push({
            key: `gal-fb:${fb.fingerprint}`,
            kind: 'memory-image',
            mediaKind: 'image',
            src,
            isSvg: Boolean(fb.isSvg),
            name: safeMediaBasename(c.path) || c.fileName || `生成图片 ${i + 1}`,
          });
        }
      } else if (probe?.status === 'failed' && !c.fallbackImage && !c.fromReadTool && c.priority <= 3 && probe.code === 'MEDIA_FORBIDDEN') {
        out.push({
          key: `gal-oow:${c.dedupeKey}`,
          kind: 'oow-card',
          mediaKind: c.mediaKind,
          path: c.path,
        });
      }
    }
    return out;
  }, [candidates, probeMap]);

  const visibleItems = useMemo(
    () => (expanded ? resolvedItems : resolvedItems.slice(0, DEFAULT_VISIBLE_GALLERY_ITEMS)),
    [expanded, resolvedItems],
  );

  // 收集当前可见且已就绪的画廊图片（按展示顺序）供同回合灯箱使用，收起时隐藏项立即注销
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
          name: item.name,
          path: '',
          isSvg: item.isSvg,
          isRemote: false,
        });
      } else {
        const loaded = loadedLocalSrcRef.current.get(item.key);
        if (loaded?.src) {
          imgs.push({ key: item.key, ...loaded });
        }
      }
    }
    onGalleryImagesChange?.(imgs);
  }, [visibleItems, srcRev, onGalleryImagesChange]);

  useEffect(() => () => {
    onGalleryImagesChange?.([]);
  }, [onGalleryImagesChange]);

  if (candidates.length === 0) return null;

  // 未进入视口且存在待探测本地候选：挂载零高度无间距哨兵
  if (!revealed && hasUnprobedLocal && resolvedItems.length === 0) {
    return <div ref={sentinelRef} className="h-0 overflow-hidden" aria-hidden="true" />;
  }

  if (resolvedItems.length === 0) return null;

  const hiddenCount = Math.max(0, resolvedItems.length - DEFAULT_VISIBLE_GALLERY_ITEMS);
  const imageItems = visibleItems.filter((it) => it.kind !== 'oow-card' && it.mediaKind === 'image');
  const avItems = visibleItems.filter((it) => it.kind !== 'oow-card' && it.mediaKind !== 'image');
  const oowItems = visibleItems.filter((it) => it.kind === 'oow-card');
  const singleImage = imageItems.length === 1;

  return (
    <div
      ref={sentinelRef}
      data-testid="chat-inline-media-gallery"
      className="mt-2.5 space-y-2 max-w-full"
    >
      {imageItems.length > 0 && (
        <div
          className={
            singleImage
              ? 'flex flex-wrap items-start gap-2'
              : 'grid grid-cols-2 sm:grid-cols-3 gap-2 max-w-full'
          }
        >
          {imageItems.map((item) => (
            item.kind === 'memory-image' ? (
              <div
                key={item.key}
                data-testid="inline-media-image"
                className={`relative overflow-hidden rounded-lg border border-canvas-deep bg-canvas-warm/40 flex flex-col ${
                  singleImage ? 'inline-flex max-w-full' : 'w-full'
                }`}
              >
                <img
                  src={item.src}
                  alt={item.name}
                  onClick={() => onOpenLightbox?.(item.key)}
                  className={
                    singleImage
                      ? 'block max-w-full max-h-[360px] w-auto h-auto object-contain cursor-zoom-in'
                      : 'block w-full h-44 object-contain bg-canvas-warm/60 cursor-zoom-in'
                  }
                />
                <div className="flex items-center justify-between gap-1.5 px-2 py-1 border-t border-canvas-deep/60 bg-canvas-warm/80 text-[length:var(--fs-meta)] text-ink-soft min-w-0">
                  <span className="truncate font-mono max-w-[140px]">{item.name}</span>
                  <span className="inline-flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      data-testid="inline-media-copy-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        copyImageToClipboardSync({
                          src: item.src,
                          isSvg: item.isSvg,
                          isRemote: false,
                          onSuccess: () => showChatLinkNotice('已复制图片到剪贴板', 'info'),
                          onFallbackSvg: () => showChatLinkNotice('已复制清洗后的 SVG 源码', 'info'),
                          onError: (msg) => showChatLinkNotice(msg || '复制图片失败', 'warn'),
                        });
                      }}
                      title="复制图片"
                      aria-label="复制图片"
                      className="inline-flex items-center px-1.5 py-0.5 rounded text-ink-muted hover:text-ink hover:bg-canvas-deep/60 transition-colors"
                    >
                      <Copy size={14} />
                    </button>
                    {onQuoteToComposer && (
                      <button
                        type="button"
                        data-testid="inline-media-quote-btn"
                        disabled={!canQuote || isRestricted}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!canQuote || isRestricted) return;
                          onQuoteToComposer({ src: item.src, name: item.name, path: '', isSvg: item.isSvg, isRemote: false });
                        }}
                        title={!canQuote || isRestricted ? '当前会话只读或已归档，不可引用' : '引用到输入框'}
                        aria-label="引用到输入框"
                        className="inline-flex items-center px-1.5 py-0.5 rounded text-ink-muted hover:text-accent hover:bg-canvas-deep/60 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                      >
                        <CornerLeftUp size={14} />
                      </button>
                    )}
                  </span>
                </div>
              </div>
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
                fallbackSrc={item.fallbackSrc}
                single={singleImage}
                lightboxKey={item.key}
                onSrcReady={handleLocalSrcReady}
                onOpenLightbox={onOpenLightbox}
                canQuote={canQuote}
                isRestricted={isRestricted}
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
          />
        ) : (
          <InlineMediaAudio
            key={item.key}
            streamUrl={item.streamUrl}
            fileName={item.fileName}
            path={item.path}
            workspaceRoot={item.workspaceRoot}
          />
        )
      ))}

      {oowItems.map((item) => (
        <OutOfWorkspaceMediaCard
          key={item.key}
          displayName={safeMediaBasename(item.path)}
          path={isRestricted ? '' : item.path}
          mediaKind={item.mediaKind}
          isRestricted={isRestricted}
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

// ── 同回合统一媒体作用域与全屏灯箱宿主（供 TurnBubble 与 MessageBubble 助手回复共用） ──
export function TurnInlineMediaHost({
  turn,
  fullText = '',
  isLive = false,
  isLiveOrRecent = false,
  userAttachmentPaths = null,
  isReadOnly = false,
  children,
}) {
  const wsCtx = useContext(ChatWorkspaceContext);
  const workspaceRoot = wsCtx?.workspaceRoot || '';
  const remoteAuth = useStore((s) => s.remoteAuth);
  // 响应式 Fail-Closed：/api/auth-status 未落定或非本机时一律受限，落定本机后自动响应式解锁
  const isRestricted = !remoteAuth?.resolved || remoteAuth?.isLocal !== true;
  const canQuote = !isReadOnly && !isRestricted;

  const [bodyImages, setBodyImages] = useState([]);
  const [galleryImages, setGalleryImages] = useState([]);
  const [activeLightboxKey, setActiveLightboxKey] = useState(null);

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

  const allLightboxImages = useMemo(() => {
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

  const openLightboxByKey = useCallback((key) => {
    if (!key) return;
    setActiveLightboxKey(key);
  }, []);

  const ctxValue = useMemo(
    () => ({
      enabled: true,
      workspaceRoot,
      canQuote,
      isRestricted,
      onQuoteToComposer: handleQuoteToComposer,
      registerBodyImage,
      unregisterBodyImage,
      openLightboxByKey,
    }),
    [workspaceRoot, canQuote, isRestricted, handleQuoteToComposer, registerBodyImage, unregisterBodyImage, openLightboxByKey],
  );

  const activeIdx = activeLightboxKey
    ? allLightboxImages.findIndex((img) => img.key === activeLightboxKey)
    : -1;
  const activeImg = activeIdx >= 0 ? allLightboxImages[activeIdx] : null;
  const hasMultiple = allLightboxImages.length > 1;

  const galleryEl = (
    <ChatInlineMediaGallery
      turn={turn}
      fullText={fullText}
      isLive={isLive}
      isLiveOrRecent={isLiveOrRecent}
      userAttachmentPaths={userAttachmentPaths}
      canQuote={canQuote}
      isRestricted={isRestricted}
      onQuoteToComposer={handleQuoteToComposer}
      onGalleryImagesChange={setGalleryImages}
      onOpenLightbox={openLightboxByKey}
    />
  );

  return (
    <ChatInlineMediaContext.Provider value={ctxValue}>
      {typeof children === 'function'
        ? children({ gallery: galleryEl })
        : (
          <>
            {children}
            {galleryEl}
          </>
        )}
      <ImageLightbox
        src={activeImg?.src || ''}
        name={activeImg?.name || ''}
        path={activeImg?.path || ''}
        isSvg={Boolean(activeImg?.isSvg)}
        isRemote={Boolean(activeImg?.isRemote)}
        canQuote={canQuote}
        isRestricted={isRestricted}
        onQuoteToComposer={handleQuoteToComposer}
        counter={activeImg ? `${activeIdx + 1} / ${allLightboxImages.length}` : ''}
        onPrev={activeImg && hasMultiple && activeIdx > 0 ? () => setActiveLightboxKey(allLightboxImages[activeIdx - 1].key) : null}
        onNext={activeImg && hasMultiple && activeIdx < allLightboxImages.length - 1 ? () => setActiveLightboxKey(allLightboxImages[activeIdx + 1].key) : null}
        onClose={() => setActiveLightboxKey(null)}
      />
    </ChatInlineMediaContext.Provider>
  );
}
