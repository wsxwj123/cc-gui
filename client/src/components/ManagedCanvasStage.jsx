// r338: 受管 Chrome 无头实时互动画布舞台（/ws/managed-browser）
// 特性：一次性票据首帧认证、24B CGBF 帧流解码、覆写旧槽补 frame_ack、卸载关闭在途 ImageBitmap、
// 隐藏/切本地自动 pause、双向坐标精确映射、透明 textarea 中文 IME/粘贴零双输、12 项白名单 commands、
// 1A 悬停/划选 24×24px + 按钮与 #1..#N 徽章 DOM transform 零重渲跟随滚动/缩放。
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Loader2, Plus } from './Icon.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import { mbCreateCanvasTicket } from '../utils/managedBrowserApi.js';

const PRESET_VIEWPORTS = Object.freeze({
  desktop: { width: 1280, height: 800, mobile: false },
  tablet: { width: 768, height: 1024, mobile: false },
  mobile: { width: 375, height: 667, mobile: true },
});

function parseCgbfPacket(arrayBuf) {
  if (!(arrayBuf instanceof ArrayBuffer) || arrayBuf.byteLength < 26) return null;
  const view = new DataView(arrayBuf);
  if (
    view.getUint8(0) !== 0x43
    || view.getUint8(1) !== 0x47
    || view.getUint8(2) !== 0x42
    || view.getUint8(3) !== 0x46
  ) {
    return null;
  }
  const seq = view.getUint32(4, true);
  const deviceWidth = view.getUint16(8, true);
  const deviceHeight = view.getUint16(10, true);
  const scrollOffsetX = view.getFloat32(12, true);
  const scrollOffsetY = view.getFloat32(16, true);
  const pageScaleFactor = view.getFloat32(20, true) || 1;
  const jpegBytes = new Uint8Array(arrayBuf, 24);
  return {
    seq,
    deviceWidth,
    deviceHeight,
    scrollOffsetX,
    scrollOffsetY,
    pageScaleFactor,
    jpegBlob: new Blob([jpegBytes], { type: 'image/jpeg' }),
  };
}

function modifiersBitmask(e) {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

function mouseButtonName(btn) {
  if (btn === 0) return 'left';
  if (btn === 1) return 'middle';
  if (btn === 2) return 'right';
  return 'none';
}

function buildCanvasWsUrl(wsPath = '/ws/managed-browser') {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${wsPath}`;
}

export const ManagedCanvasStage = forwardRef(function ManagedCanvasStage({
  profileId = 'default',
  activeTabId = null,
  statusState = 'idle',
  displayMode = 'embedded',
  viewportPreset = 'auto',
  isVisible = true,
  annotationMode = false,
  visualAnnotationActive = false,
  visualCanvasOverlay = null,
  visualToolbar = null,
  annotations = [],
  onWsEvent = null,
  onViewportDrifted = null,
  onOpenCommentForHit = null,
  onEditAnnotation = null,
  onError = null,
  children = null,
}, ref) {
  const stageRef = useRef(null);
  const canvasRef = useRef(null);
  const imeInputRef = useRef(null);
  const badgeElsRef = useRef(new Map());

  const wsRef = useRef(null);
  const wsGenRef = useRef(0);
  const wsReadyRef = useRef(false);
  const mountedRef = useRef(true);
  const reconnectTimerRef = useRef(null);

  const pendingFrameRef = useRef(null);
  const decodingRef = useRef(false);
  const lastFrameHeaderRef = useRef(null);
  const sentViewportRef = useRef({ width: 800, height: 600, dpr: 1, mobile: false });
  const viewportResizeTimerRef = useRef(null);

  const dragStartRef = useRef(null);
  const lastInspectAtRef = useRef(0);
  const inspectSeqRef = useRef(0);
  const latestElementInspectSeqRef = useRef(0);
  const trailingInspectTimerRef = useRef(null);
  const pendingInspectPointRef = useRef(null);
  const pendingInspectKindRef = useRef(new Map());
  const pendingInspectResolveRef = useRef(new Map());
  const captureReqSeqRef = useRef(0);
  const pendingCaptureRef = useRef(new Map());
  const composingRef = useRef(false);
  const lastCompEndAtRef = useRef(0);
  const onViewportDriftedRef = useRef(onViewportDrifted);
  onViewportDriftedRef.current = onViewportDrifted;
  const visualAnnotationActiveRef = useRef(visualAnnotationActive);
  visualAnnotationActiveRef.current = visualAnnotationActive;

  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  const displayModeRef = useRef(displayMode);
  displayModeRef.current = displayMode;
  const annotationModeRef = useRef(annotationMode);
  annotationModeRef.current = annotationMode;
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  const onWsEventRef = useRef(onWsEvent);
  onWsEventRef.current = onWsEvent;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const [connected, setConnected] = useState(false);
  const [hasFirstFrame, setHasFirstFrame] = useState(false);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [canvasCssSize, setCanvasCssSize] = useState({ width: 0, height: 0 });
  const [hoverHit, setHoverHit] = useState(null);
  const [hoverBoxCss, setHoverBoxCss] = useState(null);
  const hoverHitRef = useRef(null);
  hoverHitRef.current = hoverHit;
  const viewportPresetRef = useRef(viewportPreset);
  viewportPresetRef.current = viewportPreset;
  const stageSizeRef = useRef(stageSize);
  stageSizeRef.current = stageSize;

  const sendWsJson = useCallback((obj) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }, []);

  const clearTrailingInspect = useCallback(() => {
    if (trailingInspectTimerRef.current) {
      clearTimeout(trailingInspectTimerRef.current);
      trailingInspectTimerRef.current = null;
    }
    pendingInspectPointRef.current = null;
  }, []);

  const dispatchElementInspect = useCallback((pt) => {
    if (!mountedRef.current || !wsReadyRef.current || !annotationModeRef.current || displayModeRef.current !== 'embedded') return;
    lastInspectAtRef.current = Date.now();
    const seq = ++inspectSeqRef.current;
    latestElementInspectSeqRef.current = seq;
    pendingInspectKindRef.current.set(seq, 'element');
    sendWsJson({ type: 'inspect', seq, x: pt.x, y: pt.y });
  }, [sendWsJson]);

  const computeTargetViewport = useCallback((preset, contW, contH) => {
    const dpr = Math.max(1, Math.min(2, Number(window.devicePixelRatio) || 1));
    if (preset && PRESET_VIEWPORTS[preset]) {
      const p = PRESET_VIEWPORTS[preset];
      return { width: p.width, height: p.height, dpr, mobile: p.mobile };
    }
    const w = Math.max(320, Math.min(2560, Math.round(contW || 800)));
    const h = Math.max(240, Math.min(2000, Math.round(contH || 600)));
    return { width: w, height: h, dpr, mobile: false };
  }, []);

  const syncViewportToServer = useCallback((vp) => {
    if (!wsReadyRef.current || displayModeRef.current !== 'embedded') return;
    sentViewportRef.current = vp;
    sendWsJson({
      type: 'viewport',
      width: vp.width,
      height: vp.height,
      dpr: vp.dpr,
      mobile: Boolean(vp.mobile),
    });
  }, [sendWsJson]);

  const computeCanvasDrawGeometry = useCallback((devW, devH, contW, contH) => {
    const safeContW = Math.max(1, contW || 1);
    const safeContH = Math.max(1, contH || 1);
    const safeDevW = Math.max(1, devW || 800);
    const safeDevH = Math.max(1, devH || 600);
    const scale = Math.min(safeContW / safeDevW, safeContH / safeDevH, 1);
    const drawW = Math.max(1, Math.round(safeDevW * scale));
    const drawH = Math.max(1, Math.round(safeDevH * scale));
    return { drawW, drawH };
  }, []);

  // 仅在帧头变化或评论列表变更时经 DOM transform 原地更新全部 #1..#N 徽章，零 React 整树重渲
  const repositionBadges = useCallback(() => {
    const stageEl = stageRef.current;
    const canvasEl = canvasRef.current;
    const hdr = lastFrameHeaderRef.current;
    const list = annotationsRef.current || [];
    if (!stageEl || !canvasEl || !hdr || hdr.deviceWidth <= 0 || hdr.deviceHeight <= 0) return;

    const sr = stageEl.getBoundingClientRect();
    const cr = canvasEl.getBoundingClientRect();
    if (cr.width <= 0 || cr.height <= 0) return;

    const offX = cr.left - sr.left;
    const offY = cr.top - sr.top;
    const scaleX = cr.width / hdr.deviceWidth;
    const scaleY = cr.height / hdr.deviceHeight;
    const psf = hdr.pageScaleFactor || 1;
    const scrollX = hdr.scrollOffsetX || 0;
    const scrollY = hdr.scrollOffsetY || 0;

    for (const item of list) {
      const el = badgeElsRef.current.get(item.id);
      if (!el) continue;
      if (!Number.isFinite(item.docX) || !Number.isFinite(item.docY)) {
        el.style.display = 'none';
        continue;
      }
      const vx = item.isFixed ? item.docX * psf : (item.docX - scrollX) * psf;
      const vy = item.isFixed ? item.docY * psf : (item.docY - scrollY) * psf;
      if (vx < 0 || vx > hdr.deviceWidth || vy < 0 || vy > hdr.deviceHeight) {
        el.style.display = 'none';
        continue;
      }
      const px = Math.round(Math.max(4, Math.min(sr.width - 24, offX + vx * scaleX)));
      const py = Math.round(Math.max(4, Math.min(sr.height - 24, offY + vy * scaleY)));
      el.style.display = 'inline-flex';
      el.style.transform = `translate3d(${px}px, ${py}px, 0)`;
    }
  }, []);

  const mapLogicRectToStageCss = useCallback((rect) => {
    const stageEl = stageRef.current;
    const canvasEl = canvasRef.current;
    const hdr = lastFrameHeaderRef.current;
    if (!stageEl || !canvasEl || !rect) return null;
    const sr = stageEl.getBoundingClientRect();
    const cr = canvasEl.getBoundingClientRect();
    const devW = hdr?.deviceWidth || sentViewportRef.current.width || 800;
    const devH = hdr?.deviceHeight || sentViewportRef.current.height || 600;
    if (cr.width <= 0 || cr.height <= 0 || devW <= 0 || devH <= 0) return null;
    const scaleX = cr.width / devW;
    const scaleY = cr.height / devH;
    const offX = cr.left - sr.left;
    const offY = cr.top - sr.top;
    return {
      left: offX + rect.left * scaleX,
      top: offY + rect.top * scaleY,
      width: Math.max(4, rect.width * scaleX),
      height: Math.max(4, rect.height * scaleY),
      stageW: sr.width,
      stageH: sr.height,
    };
  }, []);

  const clientToLogic = useCallback((clientX, clientY) => {
    const canvasEl = canvasRef.current;
    if (!canvasEl) return null;
    const cr = canvasEl.getBoundingClientRect();
    if (cr.width <= 0 || cr.height <= 0) return null;
    const hdr = lastFrameHeaderRef.current;
    const devW = hdr?.deviceWidth || sentViewportRef.current.width || 800;
    const devH = hdr?.deviceHeight || sentViewportRef.current.height || 600;
    return {
      x: Math.max(0, Math.min(devW, ((clientX - cr.left) / cr.width) * devW)),
      y: Math.max(0, Math.min(devH, ((clientY - cr.top) / cr.height) * devH)),
    };
  }, []);

  // 解码并绘制单槽队列中的最新帧（卸载/断连自动 close 在途 ImageBitmap 杜绝纹理泄漏）
  const drainPendingFrame = useCallback(() => {
    if (decodingRef.current) return;
    const next = pendingFrameRef.current;
    if (!next) return;
    pendingFrameRef.current = null;
    decodingRef.current = true;
    const genAtStart = wsGenRef.current;

    const decodePromise = typeof createImageBitmap === 'function'
      ? createImageBitmap(next.jpegBlob)
      : new Promise((resolve, reject) => {
        const objUrl = URL.createObjectURL(next.jpegBlob);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(objUrl); resolve(img); };
        img.onerror = (err) => { URL.revokeObjectURL(objUrl); reject(err); };
        img.src = objUrl;
      });

    decodePromise.then((bmp) => {
      if (!mountedRef.current || wsGenRef.current !== genAtStart) {
        try { bmp?.close?.(); } catch { /* ignore */ }
        return;
      }
      const canvas = canvasRef.current;
      if (canvas) {
        const bw = bmp.width || next.deviceWidth;
        const bh = bmp.height || next.deviceHeight;
        if (canvas.width !== bw || canvas.height !== bh) {
          canvas.width = bw;
          canvas.height = bh;
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bmp, 0, 0, bw, bh);
        }
      }
      try { bmp?.close?.(); } catch { /* ignore */ }

      const prevHdr = lastFrameHeaderRef.current;
      const hdrChanged = !prevHdr
        || prevHdr.deviceWidth !== next.deviceWidth
        || prevHdr.deviceHeight !== next.deviceHeight
        || prevHdr.scrollOffsetX !== next.scrollOffsetX
        || prevHdr.scrollOffsetY !== next.scrollOffsetY
        || prevHdr.pageScaleFactor !== next.pageScaleFactor;
      if (prevHdr) {
        const scrollDelta = Math.abs((next.scrollOffsetX || 0) - (prevHdr.scrollOffsetX || 0))
          + Math.abs((next.scrollOffsetY || 0) - (prevHdr.scrollOffsetY || 0));
        const widthRatioDelta = prevHdr.deviceWidth > 0
          ? Math.abs(next.deviceWidth - prevHdr.deviceWidth) / prevHdr.deviceWidth
          : 0;
        const scaleChanged = Math.abs((next.pageScaleFactor || 1) - (prevHdr.pageScaleFactor || 1)) > 0.02;
        if (scrollDelta > 2 || widthRatioDelta > 0.15 || scaleChanged) {
          onViewportDriftedRef.current?.();
        }
      }
      lastFrameHeaderRef.current = {
        seq: next.seq,
        deviceWidth: next.deviceWidth,
        deviceHeight: next.deviceHeight,
        scrollOffsetX: next.scrollOffsetX,
        scrollOffsetY: next.scrollOffsetY,
        pageScaleFactor: next.pageScaleFactor,
      };
      if (!hasFirstFrame) setHasFirstFrame(true);

      const stageEl = stageRef.current;
      if (stageEl) {
        const sr = stageEl.getBoundingClientRect();
        const geom = computeCanvasDrawGeometry(next.deviceWidth, next.deviceHeight, sr.width, sr.height);
        setCanvasCssSize((prev) => (
          prev.width === geom.drawW && prev.height === geom.drawH
            ? prev
            : { width: geom.drawW, height: geom.drawH }
        ));
      }
      if (hdrChanged) {
        requestAnimationFrame(() => {
          if (mountedRef.current) repositionBadges();
        });
      }
      sendWsJson({ type: 'frame_ack', seq: next.seq });
    }).catch(() => {
      if (mountedRef.current && wsGenRef.current === genAtStart) {
        sendWsJson({ type: 'frame_ack', seq: next.seq });
      }
    }).finally(() => {
      decodingRef.current = false;
      if (mountedRef.current && pendingFrameRef.current) {
        drainPendingFrame();
      }
    });
  }, [computeCanvasDrawGeometry, hasFirstFrame, repositionBadges, sendWsJson]);

  // 舞台容器尺寸监听
  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const w = Math.floor(r.width);
      const h = Math.floor(r.height);
      if (w <= 0 || h <= 0) return;
      setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      const hdr = lastFrameHeaderRef.current;
      if (hdr) {
        const geom = computeCanvasDrawGeometry(hdr.deviceWidth, hdr.deviceHeight, w, h);
        setCanvasCssSize({ width: geom.drawW, height: geom.drawH });
        requestAnimationFrame(() => { if (mountedRef.current) repositionBadges(); });
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [computeCanvasDrawGeometry, repositionBadges]);

  // 视口档位或容器尺寸变更时同步服务端视口（防抖 160ms）
  useEffect(() => {
    if (!connected || displayMode !== 'embedded') return undefined;
    if (viewportResizeTimerRef.current) clearTimeout(viewportResizeTimerRef.current);
    viewportResizeTimerRef.current = setTimeout(() => {
      viewportResizeTimerRef.current = null;
      const vp = computeTargetViewport(viewportPreset, stageSize.width, stageSize.height);
      syncViewportToServer(vp);
    }, 160);
    return () => {
      if (viewportResizeTimerRef.current) {
        clearTimeout(viewportResizeTimerRef.current);
        viewportResizeTimerRef.current = null;
      }
    };
  }, [connected, displayMode, viewportPreset, stageSize.width, stageSize.height, computeTargetViewport, syncViewportToServer]);

  // 标注列表或画布显示尺寸变化时重算徽章位置
  useEffect(() => {
    requestAnimationFrame(() => {
      if (mountedRef.current) repositionBadges();
    });
  }, [annotations, canvasCssSize.width, canvasCssSize.height, repositionBadges]);

  // 退出标注模式或切页时清理悬停框
  useEffect(() => {
    if (!annotationMode) {
      setHoverHit(null);
      setHoverBoxCss(null);
    }
  }, [annotationMode, activeTabId]);

  // document.hidden / 切本地直连（!isVisible）自动 pause/resume 节能
  useEffect(() => {
    const syncPauseState = () => {
      if (!wsReadyRef.current) return;
      const shouldPause = document.hidden || !isVisibleRef.current || displayModeRef.current !== 'embedded';
      sendWsJson({ type: shouldPause ? 'pause' : 'resume' });
    };
    syncPauseState();
    document.addEventListener('visibilitychange', syncPauseState);
    return () => document.removeEventListener('visibilitychange', syncPauseState);
  }, [isVisible, displayMode, connected, sendWsJson]);

  const computeTargetViewportRef = useRef(computeTargetViewport);
  computeTargetViewportRef.current = computeTargetViewport;
  const syncViewportToServerRef = useRef(syncViewportToServer);
  syncViewportToServerRef.current = syncViewportToServer;
  const mapLogicRectToStageCssRef = useRef(mapLogicRectToStageCss);
  mapLogicRectToStageCssRef.current = mapLogicRectToStageCss;
  const drainPendingFrameRef = useRef(drainPendingFrame);
  drainPendingFrameRef.current = drainPendingFrame;
  const clearTrailingInspectRef = useRef(clearTrailingInspect);
  clearTrailingInspectRef.current = clearTrailingInspect;

  // 建立与维护 /ws/managed-browser 连接（仅当 statusState === 'running' 或 'switching' 时保活）
  const shouldConnect = statusState === 'running' || statusState === 'switching';
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      wsGenRef.current += 1;
      clearTrailingInspectRef.current?.();
      pendingInspectKindRef.current.clear();
      for (const [, p] of pendingInspectResolveRef.current) {
        clearTimeout(p.timer);
        p.resolve(null);
      }
      pendingInspectResolveRef.current.clear();
      for (const [, p] of pendingCaptureRef.current) {
        clearTimeout(p.timer);
        p.resolve({ ok: false, failClosedAll: true, code: 'WS_UNMOUNTED' });
      }
      pendingCaptureRef.current.clear();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (viewportResizeTimerRef.current) clearTimeout(viewportResizeTimerRef.current);
      pendingFrameRef.current = null;
      const cur = wsRef.current;
      wsRef.current = null;
      wsReadyRef.current = false;
      try { cur?.close(1000, 'unmount'); } catch { /* ignore */ }
    };
  }, []);

  useEffect(() => {
    if (!shouldConnect) {
      wsGenRef.current += 1;
      clearTrailingInspectRef.current?.();
      pendingInspectKindRef.current.clear();
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      const cur = wsRef.current;
      wsRef.current = null;
      wsReadyRef.current = false;
      pendingFrameRef.current = null;
      if (cur) {
        try { cur.close(1000, 'browser idle'); } catch { /* ignore */ }
      }
      setConnected(false);
      setHasFirstFrame(false);
      return undefined;
    }

    // 已经连上且正常通信中（如 switching 态保活）时不重建连接
    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return undefined;
    }
    if (statusState !== 'running') return undefined;

    let cancelled = false;
    const myGen = ++wsGenRef.current;

    const connectNow = async () => {
      try {
        const tkRes = await mbCreateCanvasTicket(profileId);
        if (cancelled || !mountedRef.current || wsGenRef.current !== myGen) return;
        const ws = new WebSocket(buildCanvasWsUrl(tkRes.wsPath || '/ws/managed-browser'));
        ws.binaryType = 'arraybuffer';
        wsRef.current = ws;
        wsReadyRef.current = false;

        ws.onopen = () => {
          if (wsRef.current !== ws) {
            try { ws.close(); } catch { /* ignore */ }
            return;
          }
          ws.send(JSON.stringify({ type: 'auth', ticket: tkRes.ticket }));
        };

        ws.onmessage = (evt) => {
          if (wsRef.current !== ws || !mountedRef.current) return;
          if (evt.data instanceof ArrayBuffer) {
            const parsed = parseCgbfPacket(evt.data);
            if (!parsed) return;
            // 单槽覆写保护：若待解码槽已有旧帧，覆写前立即补发旧帧 frame_ack 防死锁
            if (pendingFrameRef.current) {
              sendWsJson({ type: 'frame_ack', seq: pendingFrameRef.current.seq });
            }
            pendingFrameRef.current = parsed;
            drainPendingFrameRef.current?.();
            return;
          }
          let msg = null;
          try { msg = JSON.parse(String(evt.data)); } catch { return; }
          if (!msg || typeof msg.type !== 'string') return;

          if (msg.type === 'ready') {
            wsReadyRef.current = true;
            setConnected(true);
            const sr = stageRef.current?.getBoundingClientRect();
            const vp = computeTargetViewportRef.current(
              viewportPresetRef.current,
              sr?.width || stageSizeRef.current.width,
              sr?.height || stageSizeRef.current.height,
            );
            if (msg.mode === 'embedded' && isVisibleRef.current && !document.hidden) {
              syncViewportToServerRef.current?.(vp);
            } else if (!isVisibleRef.current || document.hidden) {
              sendWsJson({ type: 'pause' });
            }
            onWsEventRef.current?.(msg);
            return;
          }

          if (msg.type === 'capture_annotated_base_result') {
            const seqKey = msg.seq;
            const pending = pendingCaptureRef.current.get(seqKey);
            if (pending) {
              clearTimeout(pending.timer);
              pendingCaptureRef.current.delete(seqKey);
              pending.resolve(msg);
            }
            return;
          }

          if (msg.type === 'inspect_result') {
            pendingInspectKindRef.current.delete(msg.seq);
            const promiseEntry = pendingInspectResolveRef.current.get(msg.seq);
            if (promiseEntry) {
              clearTimeout(promiseEntry.timer);
              pendingInspectResolveRef.current.delete(msg.seq);
              promiseEntry.resolve(msg.hit || null);
              return;
            }
            if (visualAnnotationActiveRef.current) return;
            if (!annotationModeRef.current && msg.kind === 'element') return;
            if (msg.kind === 'element' && typeof msg.seq === 'number' && msg.seq < latestElementInspectSeqRef.current) {
              return;
            }
            if (!msg.hit) {
              if (msg.kind === 'element') {
                setHoverHit(null);
                setHoverBoxCss(null);
              }
              return;
            }
            const css = mapLogicRectToStageCssRef.current?.(msg.hit.rect);
            if (css) {
              setHoverHit({ ...msg.hit, kind: msg.kind });
              setHoverBoxCss(css);
            }
            return;
          }

          if (msg.type === 'tab_switched' || msg.type === 'navigation' || msg.type === 'mode_switching' || msg.type === 'mode_switched' || msg.type === 'mode_switch_failed') {
            if (msg.type === 'tab_switched' || msg.type === 'navigation') {
              onViewportDriftedRef.current?.();
            }
            if (msg.type === 'tab_switched' || msg.type === 'mode_switching') {
              setHoverHit(null);
              setHoverBoxCss(null);
            }
            if (msg.type === 'mode_switched' && msg.mode === 'embedded' && isVisibleRef.current && !document.hidden) {
              const sr = stageRef.current?.getBoundingClientRect();
              const vp = computeTargetViewportRef.current(
                viewportPresetRef.current,
                sr?.width || stageSizeRef.current.width,
                sr?.height || stageSizeRef.current.height,
              );
              setTimeout(() => {
                if (mountedRef.current && wsReadyRef.current) syncViewportToServerRef.current?.(vp);
              }, 80);
            }
            onWsEventRef.current?.(msg);
            return;
          }

          if (msg.type === 'error') {
            if (msg.code && msg.code !== 'MB_RATE_LIMITED') {
              onErrorRef.current?.(msg.error || `画布错误 (${msg.code})`);
            }
          }
        };

        ws.onclose = (ev) => {
          if (wsRef.current === ws) {
            wsRef.current = null;
            wsReadyRef.current = false;
            pendingFrameRef.current = null;
            pendingInspectKindRef.current.clear();
            setConnected(false);
          }
          if (!mountedRef.current || wsGenRef.current !== myGen) return;
          if (ev.code === 4410) {
            setHasFirstFrame(false);
            onWsEventRef.current?.({ type: 'closed', code: ev.code });
            return;
          }
          if (ev.code === 4409 || ev.code === 4401 || ev.code === 1000) return;
          // 意外断链短退避重连
          reconnectTimerRef.current = setTimeout(() => {
            reconnectTimerRef.current = null;
            if (mountedRef.current && wsGenRef.current === myGen) void connectNow();
          }, 800);
        };

        ws.onerror = () => {};
      } catch (err) {
        if (!cancelled && mountedRef.current && wsGenRef.current === myGen) {
          if (err?.code !== 'MB_BROWSER_NOT_RUNNING' && err?.code !== 'MB_MODE_SWITCH_IN_PROGRESS') {
            onErrorRef.current?.(err?.message || '建立实时画布连接失败');
          }
        }
      }
    };

    void connectNow();
    return () => {
      cancelled = true;
    };
  }, [shouldConnect, statusState, profileId, sendWsJson]);

  useImperativeHandle(ref, () => ({
    focusInput: () => imeInputRef.current?.focus({ preventScroll: true }),
    pause: () => sendWsJson({ type: 'pause' }),
    resume: () => sendWsJson({ type: 'resume' }),
    clearHover: () => { setHoverHit(null); setHoverBoxCss(null); },
    getFrameHeader: () => lastFrameHeaderRef.current,
    captureAnnotatedBase: () => new Promise((resolve) => {
      if (!wsReadyRef.current || displayModeRef.current !== 'embedded') {
        resolve({ failClosedAll: true, code: 'WS_NOT_READY' });
        return;
      }
      const seq = ++captureReqSeqRef.current;
      const timer = setTimeout(() => {
        pendingCaptureRef.current.delete(seq);
        resolve({ failClosedAll: true, code: 'CAPTURE_CLIENT_TIMEOUT' });
      }, 1800);
      pendingCaptureRef.current.set(seq, { resolve, timer });
      const sent = sendWsJson({ type: 'capture_annotated_base', seq });
      if (!sent) {
        clearTimeout(timer);
        pendingCaptureRef.current.delete(seq);
        resolve({ failClosedAll: true, code: 'WS_SEND_FAILED' });
      }
    }),
    inspectAtClientPoint: (clientX, clientY) => new Promise((resolve) => {
      if (!wsReadyRef.current || displayModeRef.current !== 'embedded') {
        resolve(null);
        return;
      }
      const pt = clientToLogic(clientX, clientY);
      if (!pt) { resolve(null); return; }
      const seq = ++inspectSeqRef.current;
      const hdr = lastFrameHeaderRef.current;
      const devW = hdr?.deviceWidth || sentViewportRef.current.width || 800;
      const devH = hdr?.deviceHeight || sentViewportRef.current.height || 600;
      const timer = setTimeout(() => {
        pendingInspectResolveRef.current.delete(seq);
        resolve(null);
      }, 1200);
      pendingInspectResolveRef.current.set(seq, {
        timer,
        resolve: (hit) => {
          if (!hit) { resolve(null); return; }
          const r = hit.rect;
          const normRect = r && devW > 0 && devH > 0 ? {
            x: Math.max(0, Math.min(1, r.left / devW)),
            y: Math.max(0, Math.min(1, r.top / devH)),
            w: Math.max(0.01, Math.min(1, r.width / devW)),
            h: Math.max(0.01, Math.min(1, r.height / devH)),
          } : null;
          resolve({ hit, normRect });
        },
      });
      const sent = sendWsJson({ type: 'inspect', seq, x: pt.x, y: pt.y });
      if (!sent) {
        clearTimeout(timer);
        pendingInspectResolveRef.current.delete(seq);
        resolve(null);
      }
    }),
  }), [sendWsJson, clientToLogic]);

  // ── 画布键鼠、滚轮、拖拽划选与透明 textarea 中文 IME/粘贴代理 ────────────────

  const handleCanvasMouseDown = useCallback((e) => {
    if (displayMode !== 'embedded' || !wsReadyRef.current) return;
    e.preventDefault();
    imeInputRef.current?.focus({ preventScroll: true });
    const pt = clientToLogic(e.clientX, e.clientY);
    if (!pt) return;
    dragStartRef.current = { x: pt.x, y: pt.y, clientX: e.clientX, clientY: e.clientY, button: e.button };
    sendWsJson({
      type: 'mouse',
      action: 'down',
      x: pt.x,
      y: pt.y,
      button: mouseButtonName(e.button),
      clickCount: Math.max(1, Math.min(3, e.detail || 1)),
      modifiers: modifiersBitmask(e),
    });
  }, [clientToLogic, displayMode, sendWsJson]);

  const handleCanvasMouseMove = useCallback((e) => {
    if (displayMode !== 'embedded' || !wsReadyRef.current) return;
    const pt = clientToLogic(e.clientX, e.clientY);
    if (!pt) return;
    const isDragging = Boolean(dragStartRef.current);
    sendWsJson({
      type: 'mouse',
      action: 'move',
      x: pt.x,
      y: pt.y,
      button: isDragging ? mouseButtonName(dragStartRef.current.button) : 'none',
      modifiers: modifiersBitmask(e),
    });
    if (annotationMode && !isDragging) {
      const curHit = hoverHitRef.current;
      const curRect = curHit?.rect;
      if (curRect && (
        pt.x < curRect.left
        || pt.x > curRect.left + curRect.width
        || pt.y < curRect.top
        || pt.y > curRect.top + curRect.height
      )) {
        setHoverHit(null);
        setHoverBoxCss(null);
      }
      const now = Date.now();
      const elapsed = now - lastInspectAtRef.current;
      if (elapsed >= 60) {
        clearTrailingInspect();
        dispatchElementInspect(pt);
      } else {
        pendingInspectPointRef.current = pt;
        if (!trailingInspectTimerRef.current) {
          trailingInspectTimerRef.current = setTimeout(() => {
            trailingInspectTimerRef.current = null;
            const latestPt = pendingInspectPointRef.current;
            pendingInspectPointRef.current = null;
            if (latestPt) dispatchElementInspect(latestPt);
          }, Math.max(10, 60 - elapsed));
        }
      }
    }
  }, [annotationMode, clearTrailingInspect, clientToLogic, dispatchElementInspect, displayMode, sendWsJson]);

  const handleCanvasMouseUp = useCallback((e) => {
    if (displayMode !== 'embedded' || !wsReadyRef.current) return;
    const pt = clientToLogic(e.clientX, e.clientY);
    const dragStart = dragStartRef.current;
    dragStartRef.current = null;
    if (!pt) return;
    sendWsJson({
      type: 'mouse',
      action: 'up',
      x: pt.x,
      y: pt.y,
      button: mouseButtonName(e.button),
      clickCount: Math.max(1, Math.min(3, e.detail || 1)),
      modifiers: modifiersBitmask(e),
    });
    imeInputRef.current?.focus({ preventScroll: true });
    if (annotationMode && dragStart && Math.hypot(e.clientX - dragStart.clientX, e.clientY - dragStart.clientY) >= 6) {
      setTimeout(() => {
        if (!mountedRef.current || !wsReadyRef.current || !annotationModeRef.current) return;
        const seq = ++inspectSeqRef.current;
        pendingInspectKindRef.current.set(seq, 'selection');
        sendWsJson({ type: 'inspect_selection', seq });
      }, 80);
    }
  }, [annotationMode, clientToLogic, displayMode, sendWsJson]);

  const handleCanvasWheel = useCallback((e) => {
    if (displayMode !== 'embedded' || !wsReadyRef.current) return;
    const pt = clientToLogic(e.clientX, e.clientY);
    if (!pt) return;
    e.preventDefault();
    const clampDelta = (v) => Math.max(-2000, Math.min(2000, Number(v) || 0));
    const dx = clampDelta(e.deltaX);
    const dy = clampDelta(e.deltaY);
    if (Math.abs(dx) > 0 || Math.abs(dy) > 0) {
      onViewportDriftedRef.current?.();
    }
    sendWsJson({
      type: 'mouse',
      action: 'wheel',
      x: pt.x,
      y: pt.y,
      deltaX: dx,
      deltaY: dy,
      modifiers: modifiersBitmask(e),
    });
  }, [clientToLogic, displayMode, sendWsJson]);

  const handleImeKeyDown = useCallback((e) => {
    if (displayMode !== 'embedded' || !wsReadyRef.current) return;
    // 中文 IME 组字态与 WebKit compositionend 残留 229 Enter 严格拦截，走 compositionend 单通道 text
    if (isImeReactKeydown(e) || composingRef.current) return;
    if (Date.now() - lastCompEndAtRef.current < 40 && e.key === 'Enter') {
      e.preventDefault();
      return;
    }

    const mod = e.metaKey || e.ctrlKey;
    const lowerKey = String(e.key || '').toLowerCase();
    // Cmd/Ctrl+V 留给 onPaste 单通道发送 text，严禁同时发 key(v) 导致双贴
    if (mod && !e.altKey && lowerKey === 'v') {
      return;
    }

    let commands;
    if (mod && !e.altKey) {
      if (lowerKey === 'a') commands = ['SelectAll'];
      else if (lowerKey === 'c') commands = ['Copy'];
      else if (lowerKey === 'x') commands = ['Cut'];
      else if (lowerKey === 'z') commands = [e.shiftKey ? 'Redo' : 'Undo'];
      else if (lowerKey === 'y') commands = ['Redo'];
    } else if (e.key === 'Backspace') {
      commands = ['DeleteBackward'];
    } else if (e.key === 'Delete') {
      commands = ['DeleteForward'];
    }

    const modifiers = modifiersBitmask(e);
    const isPrintableSingle = !mod && !e.altKey && typeof e.key === 'string' && e.key.length === 1;
    if (isPrintableSingle || commands || ['Enter', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      e.preventDefault();
      sendWsJson({
        type: 'key',
        action: 'down',
        key: String(e.key).slice(0, 32),
        code: String(e.code || '').slice(0, 32),
        keyCode: Number.isInteger(e.keyCode) ? Math.max(0, Math.min(255, e.keyCode)) : 0,
        ...(isPrintableSingle ? { text: e.key } : {}),
        modifiers,
        ...(commands ? { commands } : {}),
      });
    }
  }, [displayMode, sendWsJson]);

  const handleImeKeyUp = useCallback((e) => {
    if (displayMode !== 'embedded' || !wsReadyRef.current) return;
    if (isImeReactKeydown(e) || composingRef.current) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && String(e.key || '').toLowerCase() === 'v') return;
    if (typeof e.key === 'string' && e.key.length >= 1 && e.key.length <= 32) {
      sendWsJson({
        type: 'key',
        action: 'up',
        key: e.key,
        code: String(e.code || '').slice(0, 32),
        keyCode: Number.isInteger(e.keyCode) ? Math.max(0, Math.min(255, e.keyCode)) : 0,
        modifiers: modifiersBitmask(e),
      });
    }
  }, [displayMode, sendWsJson]);

  const handleImeCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const handleImeCompositionEnd = useCallback((e) => {
    composingRef.current = false;
    lastCompEndAtRef.current = Date.now();
    const raw = String(e.data || e.currentTarget?.value || '');
    if (e.currentTarget) e.currentTarget.value = '';
    if (raw && displayMode === 'embedded' && wsReadyRef.current) {
      sendWsJson({ type: 'text', text: raw.slice(0, 2000) });
    }
  }, [displayMode, sendWsJson]);

  const handleImePaste = useCallback((e) => {
    if (displayMode !== 'embedded' || !wsReadyRef.current) return;
    e.preventDefault();
    const text = String(e.clipboardData?.getData('text/plain') || '');
    if (e.currentTarget) e.currentTarget.value = '';
    if (text) {
      sendWsJson({ type: 'text', text: text.slice(0, 2000) });
    }
  }, [displayMode, sendWsJson]);

  const handleImeInput = useCallback((e) => {
    if (composingRef.current) return;
    const val = String(e.currentTarget?.value || '');
    if (e.currentTarget) e.currentTarget.value = '';
    if (Date.now() - lastCompEndAtRef.current < 40) return;
    if (val && displayMode === 'embedded' && wsReadyRef.current) {
      sendWsJson({ type: 'text', text: val.slice(0, 2000) });
    }
  }, [displayMode, sendWsJson]);

  // 24×24px + 按钮精准贴边定位（夹紧在舞台可视范围内）
  const plusBtnPos = useMemo(() => {
    if (!hoverBoxCss) return null;
    const left = Math.round(Math.max(4, Math.min((hoverBoxCss.stageW || 300) - 28, hoverBoxCss.left + hoverBoxCss.width - 12)));
    const top = Math.round(Math.max(4, Math.min((hoverBoxCss.stageH || 300) - 28, hoverBoxCss.top - 12)));
    return { left, top };
  }, [hoverBoxCss]);

  return (
    <div
      ref={stageRef}
      data-testid="managed-canvas-stage"
      className="flex-1 min-h-0 min-w-0 relative overflow-hidden bg-canvas-warm/40 flex items-center justify-center select-none"
      onMouseLeave={() => {
        dragStartRef.current = null;
      }}
    >
      {/* 透明键盘与中文 IME / 粘贴单通道代理 */}
      <textarea
        ref={imeInputRef}
        data-testid="mb-canvas-ime-proxy"
        aria-label="实时画布键盘与中文输入代理"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        tabIndex={0}
        onKeyDown={handleImeKeyDown}
        onKeyUp={handleImeKeyUp}
        onCompositionStart={handleImeCompositionStart}
        onCompositionEnd={handleImeCompositionEnd}
        onPaste={handleImePaste}
        onInput={handleImeInput}
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: 2,
          height: 2,
          fontSize: 16,
          opacity: 0,
          pointerEvents: 'none',
          userSelect: 'text',
          WebkitUserSelect: 'text',
          border: 0,
          padding: 0,
          margin: 0,
        }}
      />

      {displayMode === 'embedded' && (
        <>
          <div
            className="relative"
            onWheel={handleCanvasWheel}
            style={
              canvasCssSize.width > 0 && canvasCssSize.height > 0
                ? { width: canvasCssSize.width, height: canvasCssSize.height }
                : { width: '100%', height: '100%' }
            }
          >
            <canvas
              ref={canvasRef}
              data-testid="mb-live-canvas"
              onMouseDown={handleCanvasMouseDown}
              onMouseMove={handleCanvasMouseMove}
              onMouseUp={handleCanvasMouseUp}
              onContextMenu={(e) => e.preventDefault()}
              style={{ width: '100%', height: '100%', display: 'block' }}
              className="bg-white shadow-sm cursor-default"
            />
            {visualCanvasOverlay}
          </div>
          {visualToolbar}

          {(!connected || !hasFirstFrame) && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-canvas/75 text-xs text-ink-muted pointer-events-none">
              <Loader2 size={18} className="animate-spin text-accent" />
              <span>{statusState === 'switching' ? '正在切换浏览器显示模式…' : '正在连接实时互动画布…'}</span>
            </div>
          )}

          {/* 1A 悬停/划选高亮框与醒目 24×24px 主题色圆角 + 按钮（仅旧非可视化态保留） */}
          {!visualAnnotationActive && annotationMode && hoverHit && hoverBoxCss && (
            <>
              <div
                data-testid="mb-canvas-hover-box"
                style={{
                  position: 'absolute',
                  left: hoverBoxCss.left,
                  top: hoverBoxCss.top,
                  width: hoverBoxCss.width,
                  height: hoverBoxCss.height,
                  pointerEvents: 'none',
                  zIndex: 15,
                }}
                className="border-2 border-accent bg-accent/12 rounded-[3px]"
              />
              {plusBtnPos && (
                <button
                  type="button"
                  data-testid="mb-canvas-hover-plus"
                  aria-label="对此元素添加评论"
                  title={`评论 ${hoverHit.elementLabel || hoverHit.selector || '元素'}`}
                  style={{
                    position: 'absolute',
                    left: plusBtnPos.left,
                    top: plusBtnPos.top,
                    width: 24,
                    height: 24,
                    zIndex: 20,
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    clearTrailingInspect();
                    const pickedHit = hoverHit;
                    const pickedAnchor = {
                      left: hoverBoxCss.left,
                      top: hoverBoxCss.top,
                      width: hoverBoxCss.width,
                      height: hoverBoxCss.height,
                      stageW: hoverBoxCss.stageW,
                      stageH: hoverBoxCss.stageH,
                    };
                    setHoverHit(null);
                    setHoverBoxCss(null);
                    onOpenCommentForHit?.(pickedHit, pickedAnchor);
                  }}
                  className="inline-flex items-center justify-center rounded-full bg-accent text-on-accent shadow-md hover:scale-110 transition-transform"
                >
                  <Plus size={14} />
                </button>
              )}
            </>
          )}

          {/* 已添加 1A 评论 #1..#N 徽章（退出标注模式保留，帧头变化时由 DOM transform 直接更新） */}
          {annotations.map((item, idx) => (
            <button
              key={item.id}
              ref={(el) => {
                if (el) badgeElsRef.current.set(item.id, el);
                else badgeElsRef.current.delete(item.id);
              }}
              type="button"
              data-testid="mb-canvas-annotation-badge"
              data-annotation-id={item.id}
              title={`#${idx + 1} ${item.comment}`}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const elRect = e.currentTarget.getBoundingClientRect();
                const sr = stageRef.current?.getBoundingClientRect();
                onEditAnnotation?.(item, sr ? {
                  left: elRect.left - sr.left,
                  top: elRect.top - sr.top,
                  width: 22,
                  height: 22,
                  stageW: sr.width,
                  stageH: sr.height,
                } : null);
              }}
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                display: 'none',
                zIndex: 18,
              }}
              className="min-w-[22px] h-[22px] px-1 rounded-full bg-accent text-on-accent text-[0.6875rem] font-mono font-semibold shadow-md items-center justify-center hover:scale-110 transition-transform"
            >
              #{idx + 1}
            </button>
          ))}
        </>
      )}

      {children}
    </div>
  );
});
