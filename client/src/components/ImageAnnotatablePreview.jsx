// r347: 文件浏览器 / 产物图片预览统一标注容器（Host 2：位图 .png/.jpg/.webp/.gif/.avif 完整支持，静态 .svg 遇 taint 平滑降级，含磁盘变更热刷新）
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, AlertCircle } from './Icon.jsx';
import { useVisualAnnotationSession } from '../hooks/useVisualAnnotationSession.js';
import { FloatingAnnotationToolbar } from './FloatingAnnotationToolbar.jsx';
import { VisualAnnotationCanvas } from './VisualAnnotationCanvas.jsx';
import { buildCleanBaseFromImageElement } from '../utils/canvasCompose.js';
import { loadInlineMediaBlob } from '../utils/chatInlineMedia.js';
import { normalizePathForCompare } from '../utils/contextChips.js';

export function ImageAnnotatablePreview({
  src,
  filePath = '',
  name = '',
  isSvg = false,
  isInlineMedia = false,
  annotateOpen = false,
  onAnnotateOpenChange = null,
}) {
  const [cacheBust, setCacheBust] = useState(0);
  const [refreshPending, setRefreshPending] = useState(false);
  const [inlineState, setInlineState] = useState({ status: isInlineMedia ? 'loading' : 'ok', resolvedSrc: isInlineMedia ? '' : src });
  const imgRef = useRef(null);
  const refreshTimerRef = useRef(null);

  // 内联媒体（含 SVG 清洗）走既有 loadInlineMediaBlob；普通工作区图片带 cacheBust
  useEffect(() => {
    if (!isInlineMedia) {
      const sep = src.includes('?') ? '&' : '?';
      setInlineState({ status: 'ok', resolvedSrc: cacheBust > 0 ? `${src}${sep}_r347t=${cacheBust}` : src });
      return undefined;
    }
    let cancelled = false;
    let ownedUrl = '';
    const ac = new AbortController();
    setInlineState({ status: 'loading', resolvedSrc: '' });
    loadInlineMediaBlob(src, { isSvg, signal: ac.signal }).then((res) => {
      if (cancelled) {
        if (res?.isObjectUrl && res.src) { try { URL.revokeObjectURL(res.src); } catch {} }
        return;
      }
      if (res?.ok && res.src) {
        if (res.isObjectUrl) ownedUrl = res.src;
        setInlineState({ status: 'ok', resolvedSrc: res.src });
      } else {
        setInlineState({ status: 'error', resolvedSrc: '' });
      }
    });
    return () => {
      cancelled = true;
      ac.abort();
      if (ownedUrl) { try { URL.revokeObjectURL(ownedUrl); } catch {} }
    };
  }, [src, isInlineMedia, isSvg, cacheBust]);

  const groupKey = `img:${normalizePathForCompare(filePath || src)}`;

  const captureBaseFn = useCallback(async () => {
    const imgEl = imgRef.current;
    if (!imgEl) return null;
    const res = await buildCleanBaseFromImageElement(imgEl);
    if (res.tainted) return { tainted: true };
    if (!res.ok) return null;
    return res;
  }, []);

  const session = useVisualAnnotationSession({
    groupKey,
    hostType: 'image',
    filePath,
    pageTitle: name,
    captureBaseFn,
  });

  // 双向同步外部顶栏「标注」按钮状态
  useEffect(() => {
    if (annotateOpen && !session.toolbarOpen) {
      session.openToolbar();
    } else if (!annotateOpen && session.toolbarOpen) {
      session.closeToolbar();
    }
  }, [annotateOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleCloseToolbar = useCallback(() => {
    session.closeToolbar();
    onAnnotateOpenChange?.(false);
  }, [session, onAnnotateOpenChange]);

  // 当通过 Esc 第 5 级收起工具条时，同步告知顶栏开关状态
  const prevToolbarOpenRef = useRef(session.toolbarOpen);
  useEffect(() => {
    if (prevToolbarOpenRef.current && !session.toolbarOpen) {
      onAnnotateOpenChange?.(false);
    }
    prevToolbarOpenRef.current = session.toolbarOpen;
  }, [session.toolbarOpen, onAnnotateOpenChange]);

  // 监听磁盘文件变更（cgui:project-file-change）：无未发标注防抖 350ms 自动刷新，有未发标注弹提示条
  const itemsLenRef = useRef(session.items.length);
  itemsLenRef.current = session.items.length;

  useEffect(() => {
    if (!filePath) return undefined;
    const stripPrivate = (p) => String(p || '').replace(/^\/private(?=\/(?:var|tmp)\/)/i, '');
    const targetNorm = stripPrivate(normalizePathForCompare(filePath));
    const onProjectFileChange = (ev) => {
      const detail = ev?.detail || {};
      const paths = [];
      if (typeof detail.path === 'string') paths.push(detail.path);
      if (Array.isArray(detail.paths)) paths.push(...detail.paths);
      const hit = paths.some((p) => typeof p === 'string' && stripPrivate(normalizePathForCompare(p)) === targetNorm);
      if (!hit) return;

      if (itemsLenRef.current > 0) {
        setRefreshPending(true);
      } else {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = setTimeout(() => {
          setCacheBust((n) => n + 1);
        }, 350);
      }
    };
    window.addEventListener('cgui:project-file-change', onProjectFileChange);
    return () => {
      window.removeEventListener('cgui:project-file-change', onProjectFileChange);
      clearTimeout(refreshTimerRef.current);
    };
  }, [filePath]);

  const handleConfirmRefresh = useCallback(() => {
    setRefreshPending(false);
    session.clearAll();
    setCacheBust((n) => n + 1);
  }, [session]);

  if (inlineState.status === 'loading') {
    return (
      <div className="p-6 flex items-center justify-center text-[0.75rem] text-ink-faint gap-1.5">
        <Loader2 size={12} className="animate-spin" />
        <span>正在加载图片…</span>
      </div>
    );
  }
  if (inlineState.status === 'error' || !inlineState.resolvedSrc) {
    return (
      <div className="p-6 flex items-center justify-center text-[0.75rem] text-red-600 gap-1.5">
        <AlertCircle size={12} />
        <span>无法加载图片预览</span>
      </div>
    );
  }

  return (
    <div className="relative w-full min-h-[260px] h-full flex items-center justify-center p-3 pb-14 select-none">
      {/* 内容盒精确包裹 <img> 与矢量标注层，保证归一化坐标与真实原图 1:1 严丝合缝 */}
      <div className="relative inline-block max-w-full">
        <img
          ref={imgRef}
          src={inlineState.resolvedSrc}
          alt={name}
          draggable={false}
          className="block max-w-full max-h-[460px] object-contain rounded border border-canvas-deep"
        />
        <VisualAnnotationCanvas
          session={session}
          refreshPending={refreshPending}
          onConfirmRefresh={handleConfirmRefresh}
        />
      </div>

      <FloatingAnnotationToolbar
        open={session.toolbarOpen}
        supportsElementSelect={false}
        activeTool={session.activeTool}
        itemCount={session.items.length}
        onSelectTool={session.selectTool}
        onClear={session.clearAll}
        onSend={session.sendAnnotations}
        onClose={handleCloseToolbar}
      />
    </div>
  );
}
