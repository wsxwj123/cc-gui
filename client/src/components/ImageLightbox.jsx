import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, ExternalLink, FolderOpen, ChevronLeft, ChevronRight, Download, Plus, Minus, RotateCcw, Copy, Check, CornerLeftUp } from './Icon.jsx';
import { useStore } from '../stores/sessionStore.js';
import { openExternalUrl } from '../utils/openExternal.js';
import { copyText } from '../utils/clipboard.js';
import { buildStaticSvgDataUrl } from '../utils/svgSanitize.js';
import { isRevealAllowed, isTempUploadAttachmentPath } from '../utils/revealFile.js';
import { useRevealFile } from '../hooks/useRevealFile.js';

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3.0;
const ZOOM_STEP = 0.25;
const DOWNLOAD_REVOKE_DELAY_MS = 30_000;
const MAX_COPY_IMAGE_EDGE = 4096;
const DEFAULT_SVG_RASTER_EDGE = 1024;

function decodeDataUrlText(dataUrl) {
  const comma = String(dataUrl || '').indexOf(',');
  if (comma < 0) return '';
  const header = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  if (/;base64\b/i.test(header)) {
    try {
      const bin = atob(payload.replace(/\s+/g, ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    } catch { return ''; }
  }
  try { return decodeURIComponent(payload); } catch { return ''; }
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

/**
 * r352 M14: 将图片（含超大 8K 位图与先经 buildStaticSvgDataUrl 清洗防外联 taint 的 SVG）
 * 统一限制在最大边长 4096px 等比离屏 Canvas 转 PNG Blob，并在导出后立即归零释放显存。
 */
export async function renderImageToSafePngBlob(src, { isSvg = false, isRemote = false } = {}) {
  const useRemoteSafe = Boolean(isRemote || isCrossOriginUrl(src));
  let loadSrc = src;
  let ownedBlobUrl = '';
  let sanitizedSvgText = '';

  try {
    if (isSvg) {
      let rawSvg = '';
      if (typeof src === 'string' && src.startsWith('data:image/svg+xml')) {
        rawSvg = decodeDataUrlText(src);
      } else if (typeof src === 'string' && src) {
        const resp = await fetch(src, useRemoteSafe ? { mode: 'cors', referrerPolicy: 'no-referrer', credentials: 'omit' } : undefined);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        rawSvg = await resp.text();
      }
      const cleanDataUrl = buildStaticSvgDataUrl(rawSvg);
      if (!cleanDataUrl) throw new Error('svg-sanitize-failed');
      sanitizedSvgText = decodeDataUrlText(cleanDataUrl);
      loadSrc = cleanDataUrl;
    } else if (typeof src === 'string' && !src.startsWith('data:') && !src.startsWith('blob:')) {
      const resp = await fetch(src, useRemoteSafe ? { mode: 'cors', referrerPolicy: 'no-referrer', credentials: 'omit' } : undefined);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const fetchedBlob = await resp.blob();
      ownedBlobUrl = URL.createObjectURL(fetchedBlob);
      loadSrc = ownedBlobUrl;
    }

    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.decoding = 'async';
      if (useRemoteSafe && !ownedBlobUrl && !String(loadSrc).startsWith('data:')) {
        el.crossOrigin = 'anonymous';
        el.referrerPolicy = 'no-referrer';
      }
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('image-load-failed'));
      // 0x0 SVG 载入前预限最大尺寸防渲染爆显存
      if (isSvg) {
        el.width = DEFAULT_SVG_RASTER_EDGE;
        el.height = DEFAULT_SVG_RASTER_EDGE;
      }
      el.src = loadSrc;
    });

    let w = img.naturalWidth || img.width || 0;
    let h = img.naturalHeight || img.height || 0;
    if (isSvg && (w <= 0 || h <= 0)) {
      w = DEFAULT_SVG_RASTER_EDGE;
      h = DEFAULT_SVG_RASTER_EDGE;
    }
    if (w <= 0 || h <= 0) throw new Error('empty-dimensions');

    const maxSide = Math.max(w, h);
    const scale = maxSide > MAX_COPY_IMAGE_EDGE ? (MAX_COPY_IMAGE_EDGE / maxSide) : 1;
    const outW = Math.max(1, Math.round(w * scale));
    const outH = Math.max(1, Math.round(h * scale));

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no-canvas-ctx');
      ctx.drawImage(img, 0, 0, outW, outH);
      const pngBlob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b && b.size > 0 ? resolve(b) : reject(new Error('toBlob-empty'))), 'image/png');
      });
      return { blob: pngBlob, sanitizedSvgText };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    if (ownedBlobUrl) {
      try { URL.revokeObjectURL(ownedBlobUrl); } catch {}
    }
  }
}

/**
 * WebKit 同步手势栈复制图片：必须在 click 事件同步调用栈内直接调 navigator.clipboard.write([new ClipboardItem(...)])。
 */
export function copyImageToClipboardSync({ src, isSvg = false, isRemote = false, onSuccess, onFallbackSvg, onError }) {
  if (!src) {
    onError?.('无可用图片');
    return;
  }
  const canClipboardItem = typeof navigator !== 'undefined'
    && navigator.clipboard
    && typeof navigator.clipboard.write === 'function'
    && typeof ClipboardItem === 'function';

  if (canClipboardItem) {
    let fallbackSvgText = '';
    const pngPromise = renderImageToSafePngBlob(src, { isSvg, isRemote }).then((res) => {
      fallbackSvgText = res.sanitizedSvgText || '';
      return res.blob;
    });
    try {
      const item = new ClipboardItem({ 'image/png': pngPromise });
      navigator.clipboard.write([item]).then(
        () => onSuccess?.(),
        async () => {
          if (isSvg) {
            const svgTxt = fallbackSvgText || (src.startsWith('data:image/svg+xml') ? decodeDataUrlText(buildStaticSvgDataUrl(decodeDataUrlText(src)) || '') : '');
            if (svgTxt && await copyText(svgTxt)) {
              onFallbackSvg?.();
              return;
            }
          }
          onError?.('复制图片失败');
        },
      );
      return;
    } catch {
      // 某些 WebView 构造 ClipboardItem 失败时降级
    }
  }

  // 降级：SVG 复制静态清洗后的源码
  if (isSvg) {
    void (async () => {
      try {
        let raw = '';
        if (src.startsWith('data:image/svg+xml')) raw = decodeDataUrlText(src);
        else {
          const useRemoteSafe = Boolean(isRemote || isCrossOriginUrl(src));
          const resp = await fetch(
            src,
            useRemoteSafe ? { mode: 'cors', referrerPolicy: 'no-referrer', credentials: 'omit' } : undefined,
          );
          if (resp.ok) raw = await resp.text();
        }
        const cleanUrl = buildStaticSvgDataUrl(raw);
        const cleanTxt = cleanUrl ? decodeDataUrlText(cleanUrl) : '';
        if (cleanTxt && await copyText(cleanTxt)) {
          onFallbackSvg?.();
          return;
        }
      } catch {}
      onError?.('当前环境不支持复制图片');
    })();
  } else {
    onError?.('当前环境不支持复制图片');
  }
}

function clampZoom(v) {
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, v)) * 100) / 100;
}

function sanitizeDownloadFileName(name, filePath, src, isSvg) {
  const raw = (typeof name === 'string' && name.trim())
    || (typeof filePath === 'string' && filePath.trim())
    || '';
  const tail = raw.split(/[/\\]+/).filter(Boolean).pop() || '';
  const cleaned = tail.replace(/[\x00-\x1f:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
  if (cleaned && /\.[A-Za-z0-9]{1,8}$/.test(cleaned)) {
    return cleaned;
  }
  let ext = isSvg ? 'svg' : 'png';
  if (typeof src === 'string') {
    const dm = /^data:image\/([a-z0-9+.-]+)/i.exec(src);
    if (dm) {
      const m = dm[1].toLowerCase();
      ext = m === 'svg+xml' ? 'svg' : (m === 'jpeg' ? 'jpg' : m);
    }
  }
  const base = cleaned || 'image';
  return `${base}.${ext}`;
}

function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const header = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const isBase64 = /;base64\b/i.test(header);
  const mime = (header.split(';')[0] || 'application/octet-stream').trim();
  if (isBase64) {
    const bin = atob(payload.replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  const decoded = decodeURIComponent(payload);
  return new Blob([decoded], { type: `${mime};charset=utf-8` });
}

function triggerBlobDownload(blob, fileName) {
  const dlUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = dlUrl;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    document.body.removeChild(a);
    // 独立 30 秒延时释放：完全脱离原组件与灯箱生命周期，防止切会话同步 revoke 导致 WKWebView 异步下载中断或 0 字节
    setTimeout(() => {
      try { URL.revokeObjectURL(dlUrl); } catch {}
    }, DOWNLOAD_REVOKE_DELAY_MS);
  }
}

// #7 全屏图片放大预览。portal 到 body(逃 transform 包含块,同 ArtifactPreview 全屏范式)。
// src 为空 → 不渲染。Esc 关闭(capture + stopImmediatePropagation,防误触上层 Esc:
// 中断会话/关面板);点背景关闭;锁 body 滚动。内置"用默认 App 打开"按钮(有 path 时)。
//
// r95 左右切图:onPrev / onNext / counter 三个可选 prop。
// r94 像素尺寸与 1:1:meta / actualSize / onToggleActualSize。
// r343 缩放控制(50%-300% / 双击 / Ctrl+滚轮)与独立 Blob 30s 延时释放安全下载。
export function ImageLightbox({
  src,
  previewSrc = '',
  originalSrc = '',
  name,
  path,
  onClose,
  onPrev,
  onNext,
  counter,
  meta,
  actualSize,
  onToggleActualSize,
  isSvg = false,
  isRemote = false,
  onQuoteToComposer = null,
  canQuote = true,
  isRestricted = false,
  onReveal = null,
  allowReveal = true,
}) {
  const displaySrc = src || previewSrc || '';
  const actionSrc = src || originalSrc || previewSrc || '';
  const resetKey = originalSrc || src || previewSrc || '';
  const open = !!displaySrc;
  const nav = !!(onPrev || onNext); // 这个调用方接了导航吗 —— 方向键是否归本模态所有的唯一判据
  const remoteAuth = useStore((s) => s.remoteAuth);
  const effectiveRestricted = Boolean(isRestricted || !isRevealAllowed(remoteAuth));
  const blockedTempUpload = !onReveal && isTempUploadAttachmentPath(path);
  const [zoomScale, setZoomScale] = useState(1);
  const [localActualSize, setLocalActualSize] = useState(false);
  const [naturalDim, setNaturalDim] = useState(null);
  const [fullLoaded, setFullLoaded] = useState(false);
  const [copiedImg, setCopiedImg] = useState(false);
  const [downloadNotice, setDownloadNotice] = useState('');
  const noticeTimerRef = useRef(0);

  const effectiveActualSize = actualSize !== undefined ? Boolean(actualSize) : localActualSize;
  const toggleActualSize = onToggleActualSize || (() => setLocalActualSize((v) => !v));

  // 切图或关闭时自动复位缩放比例、像素尺寸与轻提示（同图从缩略图预览无缝切原图时保持用户缩放）
  useEffect(() => {
    setZoomScale(1);
    setLocalActualSize(false);
    setNaturalDim(null);
    setFullLoaded(false);
    setCopiedImg(false);
    setDownloadNotice('');
  }, [resetKey, open]);

  useEffect(() => () => {
    clearTimeout(noticeTimerRef.current);
  }, []);

  const flashNotice = useCallback((msg) => {
    clearTimeout(noticeTimerRef.current);
    setDownloadNotice(msg);
    noticeTimerRef.current = setTimeout(() => setDownloadNotice(''), 3500);
  }, []);

  // 滚动锁单独一个 effect,依赖【只有 open】:与键盘 effect 合在一起的话,切一张图就
  // cleanup + 重跑一遍,第二次捕获到的 prev 已经是 'hidden' → 关闭后 body 永久锁死。
  useEffect(() => {
    if (!open) return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopImmediatePropagation(); e.preventDefault(); onClose(); return; }
      if (!nav) return; // 没接导航的调用方一个键都不碰:输入框/问答卡的左右键照旧
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        // 与 Esc 同口径:模态开着的时候方向键归它,不漏给面板外的全局快捷键。
        e.stopImmediatePropagation();
        e.preventDefault();
        if (e.key === 'ArrowLeft') onPrev?.();
        else onNext?.();
      }
    };
    window.addEventListener('keydown', onKey, true); // capture:先于冒泡阶段的其他 Esc 处理
    return () => { window.removeEventListener('keydown', onKey, true); };
  }, [open, nav, onClose, onPrev, onNext]);

  const handleDownload = useCallback(async (e) => {
    e.stopPropagation();
    const targetSrc = actionSrc;
    if (!targetSrc) return;
    const fileName = sanitizeDownloadFileName(name, path, targetSrc, isSvg);
    const remote = Boolean(isRemote || isCrossOriginUrl(targetSrc));

    try {
      if (targetSrc.startsWith('data:')) {
        const blob = dataUrlToBlob(targetSrc);
        if (!blob || blob.size === 0) throw new Error('empty');
        triggerBlobDownload(blob, fileName);
        return;
      }
      if (remote) {
        const resp = await fetch(targetSrc, {
          mode: 'cors',
          referrerPolicy: 'no-referrer',
          credentials: 'omit',
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        if (!blob || blob.size === 0) throw new Error('empty');
        triggerBlobDownload(blob, fileName);
        return;
      }
      // blob: 或同源 /api/files/inline-media / /api/files/read 均转为独立下载专用 Blob + 30s 延时释放
      const resp = await fetch(targetSrc);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      if (!blob || blob.size === 0) throw new Error('empty');
      triggerBlobDownload(blob, fileName);
    } catch {
      if (remote) {
        let opened = false;
        try {
          const u = new URL(String(targetSrc).trim(), window.location.href);
          if (u.protocol === 'http:' || u.protocol === 'https:') {
            openExternalUrl(u.href);
            opened = true;
          }
        } catch {}
        flashNotice(opened ? '受跨域限制，已改为在外部浏览器打开保存' : '下载图片失败，请稍后重试');
      } else {
        flashNotice('下载图片失败，请稍后重试');
      }
    }
  }, [actionSrc, name, path, isSvg, isRemote, flashNotice]);

  const handleWheel = useCallback((e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    const delta = e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
    setZoomScale((prev) => clampZoom(prev + delta));
  }, []);

  const handleDoubleClick = useCallback((e) => {
    e.stopPropagation();
    setZoomScale((prev) => (prev === 1 ? 2 : 1));
  }, []);

  const {
    canReveal,
    revealing,
    triggerReveal,
  } = useRevealFile(path, {
    enabled: open && !effectiveRestricted && !blockedTempUpload,
    allowReveal,
    customReveal: onReveal,
    onSuccess: () => flashNotice('已在文件管理器中定位文件'),
    onError: (msg) => flashNotice(msg || '定位文件失败'),
  });

  const handleReveal = useCallback((e) => {
    e.stopPropagation();
    void triggerReveal();
  }, [triggerReveal]);

  if (!displaySrc) return null;
  const navBtnCls = 'absolute top-1/2 -translate-y-1/2 w-9 h-9 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors';
  const zoomPct = `${Math.round(zoomScale * 100)}%`;
  const effectiveMeta = meta || (naturalDim ? `${naturalDim.w} × ${naturalDim.h}` : '');

  const handleCopyImage = (e) => {
    e.stopPropagation();
    copyImageToClipboardSync({
      src: actionSrc,
      isSvg,
      isRemote: Boolean(isRemote || isCrossOriginUrl(actionSrc)),
      onSuccess: () => {
        setCopiedImg(true);
        flashNotice('已复制图片到剪贴板');
        setTimeout(() => setCopiedImg(false), 1800);
      },
      onFallbackSvg: () => {
        setCopiedImg(true);
        flashNotice('已复制清洗后的 SVG 源码');
        setTimeout(() => setCopiedImg(false), 1800);
      },
      onError: (msg) => flashNotice(msg || '复制图片失败'),
    });
  };

  const safePreviewBackdrop = (
    typeof previewSrc === 'string'
    && (previewSrc.startsWith('blob:') || previewSrc.startsWith('data:image/'))
    && !/["'\\\r\n)]/.test(previewSrc)
  ) ? previewSrc : '';

  return createPortal(
    <div
      // 合同(INTERFACE「Markdown、附件和通知」):灯箱是模态对话框 —— role=dialog + aria-modal
      // 是黑盒可观察的身份,也是屏幕阅读器把它当对话框而不是普通图层的唯一依据。
      role="dialog"
      aria-modal="true"
      aria-label={name ? `图片预览 ${name}` : '图片预览'}
      className={`fixed inset-0 z-[200] flex bg-black/80 p-6 ${(effectiveActualSize || zoomScale > 1) ? 'overflow-auto' : 'items-center justify-center'}`}
      onClick={onClose}
      onWheel={handleWheel}
    >
      <div
        className="fixed top-4 left-4 z-10 flex items-center flex-wrap gap-2"
        onClick={(e) => e.stopPropagation()}
      >
        {counter && (
          <div className="px-2.5 py-1.5 rounded-lg bg-white/10 text-white text-[0.8125rem] font-body">{counter}</div>
        )}
        {effectiveMeta && (
          <div data-testid="lightbox-pixel-meta" className="px-2.5 py-1.5 rounded-lg bg-white/10 text-white text-[0.8125rem] font-mono" title="图片原始像素尺寸">{effectiveMeta}</div>
        )}
        <div className="inline-flex items-center rounded-lg bg-white/10 text-white overflow-hidden">
          <button
            type="button"
            data-testid="lightbox-zoom-out"
            disabled={zoomScale <= ZOOM_MIN}
            onClick={() => setZoomScale((z) => clampZoom(z - ZOOM_STEP))}
            className="px-2 py-1.5 hover:bg-white/20 disabled:opacity-40 disabled:hover:bg-transparent transition-colors flex items-center justify-center"
            title="缩小"
            aria-label="缩小"
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            data-testid="lightbox-zoom-reset"
            onClick={() => {
              setZoomScale(1);
              if (effectiveActualSize) toggleActualSize();
            }}
            className="px-2 py-1.5 hover:bg-white/20 text-[0.75rem] font-mono min-w-[46px] text-center transition-colors inline-flex items-center justify-center gap-1"
            title="重置缩放至 100%"
          >
            <span>{zoomPct}</span>
          </button>
          <button
            type="button"
            data-testid="lightbox-zoom-in"
            disabled={zoomScale >= ZOOM_MAX}
            onClick={() => setZoomScale((z) => clampZoom(z + ZOOM_STEP))}
            className="px-2 py-1.5 hover:bg-white/20 disabled:opacity-40 disabled:hover:bg-transparent transition-colors flex items-center justify-center"
            title="放大"
            aria-label="放大"
          >
            <Plus size={14} />
          </button>
        </div>
        <button
          type="button"
          data-testid="lightbox-actual-size-btn"
          aria-pressed={effectiveActualSize}
          onClick={() => {
            setZoomScale(1);
            toggleActualSize();
          }}
          className={`px-2.5 py-1.5 rounded-lg text-[0.8125rem] font-body transition-colors ${effectiveActualSize ? 'bg-white/30 text-white' : 'bg-white/10 hover:bg-white/20 text-white'}`}
          title={effectiveActualSize ? '恢复自适应缩放' : '按 1:1 原始像素显示（超出部分可滚动）'}
        >
          {effectiveActualSize ? '自适应' : '1:1'}
        </button>
      </div>

      <div
        className="fixed top-4 right-4 z-10 flex items-center gap-2"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          data-testid="lightbox-copy-image-btn"
          onClick={handleCopyImage}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[0.8125rem] font-body transition-colors"
          title="复制图片到剪贴板"
        >
          {copiedImg ? <Check size={14} /> : <Copy size={14} />}
          <span>{copiedImg ? '已复制' : '复制图片'}</span>
        </button>
        {onQuoteToComposer && (
          <button
            type="button"
            data-testid="lightbox-quote-btn"
            disabled={!canQuote || isRestricted}
            onClick={(e) => {
              e.stopPropagation();
              if (!canQuote || isRestricted) return;
              onQuoteToComposer({ src: actionSrc, name, path, isSvg, isRemote });
              flashNotice('已引用到输入框');
            }}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 disabled:opacity-40 disabled:cursor-not-allowed text-white text-[0.8125rem] font-body transition-colors"
            title={!canQuote || isRestricted ? '当前会话只读或已归档，不可引用' : '引用到输入框（不自动发送）'}
          >
            <CornerLeftUp size={14} />
            <span>引用到输入框</span>
          </button>
        )}
        <button
          type="button"
          data-testid="lightbox-download-btn"
          onClick={handleDownload}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[0.8125rem] font-body transition-colors"
          title="下载图片"
        >
          <Download size={14} />
          <span>下载</span>
        </button>
        {path && !isRestricted && (
          <button
            type="button"
            onClick={() => {
              fetch('/api/files/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) }).catch(() => {});
            }}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[0.8125rem] font-body transition-colors"
            title="用默认 App 打开"
          >
            <ExternalLink size={14} /> 用默认 App 打开
          </button>
        )}
        {canReveal && (
          <button
            type="button"
            data-testid="lightbox-reveal-btn"
            disabled={revealing}
            onClick={handleReveal}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 disabled:opacity-40 text-white text-[0.8125rem] font-body transition-colors"
            title="打开所在路径"
            aria-label="打开所在路径"
          >
            <FolderOpen size={14} />
            <span>打开所在路径</span>
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          className="w-9 h-9 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors"
          title="关闭 (Esc)"
          aria-label="关闭"
        >
          <X size={16} />
        </button>
      </div>

      {downloadNotice && (
        <div
          role="status"
          onClick={(e) => e.stopPropagation()}
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-20 px-3.5 py-2 rounded-lg bg-black/85 border border-white/15 text-white text-[0.8125rem] font-body shadow-popover flex items-center gap-2"
        >
          <RotateCcw size={13} className="shrink-0 opacity-80" />
          <span>{downloadNotice}</span>
        </div>
      )}

      {/* 翻页按钮(触屏/无键盘的兜底)。到头那侧调用方传 null → 直接不渲染,"没有按钮"
          就是"按不动了"的可视化。onClick 必须先吃掉冒泡,否则会落到遮罩的 onClose 上。 */}
      {onPrev && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onPrev(); }}
          className={`${navBtnCls} left-4 z-10`}
          title="上一张 (←)"
          aria-label="上一张"
        >
          <ChevronLeft size={18} />
        </button>
      )}
      {onNext && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onNext(); }}
          className={`${navBtnCls} right-4 z-10`}
          title="下一张 (→)"
          aria-label="下一张"
        >
          <ChevronRight size={18} />
        </button>
      )}
      {/* 点图片本身不关闭;点背景才关。双击在 100% 与 200% 之间切换。
          远程缩略图打开灯箱时：原图就绪前通过背景层秒显已缓存缩略图，主 <img> 始终只解码原图，避免 naturalWidth 与尺寸标牌先报缩略图尺寸。 */}
      {safePreviewBackdrop && !fullLoaded && (
        <div
          aria-hidden="true"
          data-testid="lightbox-thumb-backdrop"
          onClick={(e) => e.stopPropagation()}
          style={{
            backgroundImage: `url("${safePreviewBackdrop}")`,
            backgroundPosition: 'center',
            backgroundRepeat: 'no-repeat',
            backgroundSize: 'contain',
          }}
          className="pointer-events-none fixed inset-6 m-auto max-w-[calc(var(--app-w,100%)*0.92)] max-h-[calc(var(--app-h,100%)*0.92)] rounded-lg"
        />
      )}
      <img
        src={src || undefined}
        alt={name || ''}
        referrerPolicy="no-referrer"
        data-image-variant={src ? 'original' : 'loading-original'}
        data-zoom-scale={String(zoomScale)}
        data-actual-size={effectiveActualSize ? '1' : '0'}
        onLoad={(e) => {
          const nw = e.currentTarget.naturalWidth;
          const nh = e.currentTarget.naturalHeight;
          if (nw > 0 && nh > 0) {
            setNaturalDim({ w: nw, h: nh });
            setFullLoaded(true);
          }
        }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={handleDoubleClick}
        style={zoomScale !== 1 ? { transform: `scale(${zoomScale})`, transformOrigin: 'center center' } : undefined}
        className={`relative z-[1] transition-transform duration-150 rounded-lg shadow-popover ${
          !fullLoaded && safePreviewBackdrop ? 'opacity-0' : 'opacity-100'
        } ${
          effectiveActualSize
            ? 'shrink-0 max-w-none max-h-none m-auto'
            : 'max-w-[calc(var(--app-w,100%)*0.92)] max-h-[calc(var(--app-h,100%)*0.92)] object-contain m-auto'
        }`}
      />
    </div>,
    document.body,
  );
}
