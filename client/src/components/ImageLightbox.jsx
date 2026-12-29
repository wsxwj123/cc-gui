import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, ExternalLink, ChevronLeft, ChevronRight, Download, Plus, Minus, RotateCcw } from './Icon.jsx';
import { openExternalUrl } from '../utils/openExternal.js';

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3.0;
const ZOOM_STEP = 0.25;
const DOWNLOAD_REVOKE_DELAY_MS = 30_000;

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

function isRemoteHttpUrl(src) {
  if (typeof src !== 'string' || !/^https?:\/\//i.test(src)) return false;
  try {
    const u = new URL(src);
    return typeof window === 'undefined' || u.origin !== window.location.origin;
  } catch {
    return false;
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
}) {
  const open = !!src;
  const nav = !!(onPrev || onNext); // 这个调用方接了导航吗 —— 方向键是否归本模态所有的唯一判据
  const [zoomScale, setZoomScale] = useState(1);
  const [downloadNotice, setDownloadNotice] = useState('');
  const noticeTimerRef = useRef(0);

  // 切图或关闭时自动复位缩放比例与轻提示
  useEffect(() => {
    setZoomScale(1);
    setDownloadNotice('');
  }, [src, open]);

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
    if (!src) return;
    const fileName = sanitizeDownloadFileName(name, path, src, isSvg);
    const remote = isRemote || isRemoteHttpUrl(src);

    try {
      if (src.startsWith('data:')) {
        const blob = dataUrlToBlob(src);
        if (!blob || blob.size === 0) throw new Error('empty');
        triggerBlobDownload(blob, fileName);
        return;
      }
      if (remote) {
        const resp = await fetch(src, {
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
      const resp = await fetch(src);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      if (!blob || blob.size === 0) throw new Error('empty');
      triggerBlobDownload(blob, fileName);
    } catch {
      if (remote) {
        openExternalUrl(src);
        flashNotice('受跨域限制，已改为在外部浏览器打开保存');
      } else {
        flashNotice('下载图片失败，请稍后重试');
      }
    }
  }, [src, name, path, isSvg, isRemote, flashNotice]);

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

  if (!src) return null;
  const navBtnCls = 'absolute top-1/2 -translate-y-1/2 w-9 h-9 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors';
  const zoomPct = `${Math.round(zoomScale * 100)}%`;

  return createPortal(
    <div
      // 合同(INTERFACE「Markdown、附件和通知」):灯箱是模态对话框 —— role=dialog + aria-modal
      // 是黑盒可观察的身份,也是屏幕阅读器把它当对话框而不是普通图层的唯一依据。
      role="dialog"
      aria-modal="true"
      aria-label={name ? `图片预览 ${name}` : '图片预览'}
      className={`fixed inset-0 z-[200] flex bg-black/80 p-6 ${(actualSize || zoomScale > 1) ? 'overflow-auto' : 'items-center justify-center'}`}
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
        {meta && (
          <div className="px-2.5 py-1.5 rounded-lg bg-white/10 text-white text-[0.8125rem] font-mono" title="图片实际像素">{meta}</div>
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
              if (actualSize && onToggleActualSize) onToggleActualSize();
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
        {onToggleActualSize && (
          <button
            type="button"
            onClick={() => onToggleActualSize()}
            className={`px-2.5 py-1.5 rounded-lg text-[0.8125rem] font-body transition-colors ${actualSize ? 'bg-white/30 text-white' : 'bg-white/10 hover:bg-white/20 text-white'}`}
            title={actualSize ? '恢复自适应缩放' : '按原始像素显示（超出部分可滚动）'}
          >
            {actualSize ? '自适应' : '1:1'}
          </button>
        )}
      </div>

      <div
        className="fixed top-4 right-4 z-10 flex items-center gap-2"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          data-testid="lightbox-download-btn"
          onClick={handleDownload}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[0.8125rem] font-body transition-colors"
          title="下载图片"
        >
          <Download size={13} />
          <span>下载</span>
        </button>
        {path && (
          <button
            type="button"
            onClick={() => {
              fetch('/api/files/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) }).catch(() => {});
            }}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[0.8125rem] font-body transition-colors"
            title="用默认 App 打开"
          >
            <ExternalLink size={13} /> 用默认 App 打开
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
      {/* 点图片本身不关闭;点背景才关。双击在 100% 与 200% 之间切换。 */}
      <img
        src={src}
        alt={name || ''}
        referrerPolicy="no-referrer"
        data-zoom-scale={String(zoomScale)}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={handleDoubleClick}
        style={zoomScale !== 1 ? { transform: `scale(${zoomScale})`, transformOrigin: 'center center' } : undefined}
        className={`transition-transform duration-150 rounded-lg shadow-popover ${
          actualSize
            ? 'shrink-0 max-w-none max-h-none m-auto'
            : 'max-w-[min(92vw,calc(var(--app-w,100vw)-1rem))] max-h-[min(92vh,calc(var(--app-h,100dvh)-1rem))] object-contain m-auto'
        }`}
      />
    </div>,
    document.body,
  );
}
