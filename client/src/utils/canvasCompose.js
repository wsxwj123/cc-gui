// r347: 可视化画布脱敏遮蔽、局部裁图、整页合成高清大图、单调代次防竞态与 multipart 上传工具
import { CONTEXT_CHIP_LIMITS } from './contextChips.js';

const canvasRecomposeGenMap = new Map(); // "${key}\0${groupKey}" -> number

function recomposeGenKey(key, groupKey) {
  return `${String(key || '')}\0${String(groupKey || '')}`;
}

/** 递增并返回指定 (key, groupKey) 的单调重合成代次号，供异步重合成结果提交前校验防旧图覆写残影。 */
export function bumpCanvasRecomposeGen(key, groupKey) {
  if (!key || !groupKey) return 0;
  const k = recomposeGenKey(key, groupKey);
  const next = (canvasRecomposeGenMap.get(k) || 0) + 1;
  canvasRecomposeGenMap.set(k, next);
  return next;
}

/** 校验给定代次号是否仍为该 (key, groupKey) 的最新有效代次。 */
export function isLatestCanvasRecomposeGen(key, groupKey, gen) {
  if (!key || !groupKey || !Number.isInteger(gen) || gen <= 0) return false;
  return canvasRecomposeGenMap.get(recomposeGenKey(key, groupKey)) === gen;
}

/** 清理单个组或整个会话键下的代次记录（删除组或清空会话时同步令全部在途旧任务失效并防 Map 泄漏）。 */
export function clearCanvasRecomposeGen(key, groupKey = null) {
  if (!key) return;
  if (groupKey) {
    canvasRecomposeGenMap.delete(recomposeGenKey(key, groupKey));
    return;
  }
  const prefix = `${String(key)}\0`;
  for (const k of [...canvasRecomposeGenMap.keys()]) {
    if (k.startsWith(prefix)) canvasRecomposeGenMap.delete(k);
  }
}

/**
 * 带单调代次校验的异步画布重合成调度器（供 sessionStore 与 useVisualAnnotationSession 共用及单测直测）：
 * 连续删卡/更新导致旧重合成任务晚于新任务完成时，自动 revoke 过期 objectUrl 并拒绝覆写最新快照。
 */
export function runGuardedCanvasRecompose({
  key,
  groupKey,
  cleanBaseBlob,
  nextItems,
  composeFn = composeAnnotatedImage,
  isStillValid = () => true,
  onApply,
  revokeUrl = (url) => {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  },
}) {
  const gen = bumpCanvasRecomposeGen(key, groupKey);
  return Promise.resolve()
    .then(() => composeFn(cleanBaseBlob, nextItems))
    .then((composed) => {
      if (!composed) return { applied: false, stale: false, gen };
      if (!isLatestCanvasRecomposeGen(key, groupKey, gen) || !isStillValid()) {
        if (composed.objectUrl) revokeUrl(composed.objectUrl);
        return { applied: false, stale: true, gen };
      }
      onApply?.(composed, gen);
      return { applied: true, stale: false, gen };
    })
    .catch(() => ({ applied: false, stale: false, gen }));
}

const MASK_FILL_COLOR = '#1e293b';
const MASK_LABEL_TEXT = '[敏感区域已遮蔽]';
const MASK_TEXT_COLOR = '#cbd5e1';

/**
 * 严格校验 capture_annotated_base_result 的几何与位图尺寸是否合法（任何非正值或 failClosedAll 一律 fail-closed）。
 * 导出纯函数便于单测验证。
 */
export function computeVisualToBitmapTransform(captureResult) {
  if (!captureResult || captureResult.failClosedAll === true) return null;
  const vw = Number(captureResult.viewportWidth);
  const vh = Number(captureResult.viewportHeight);
  const bw = Number(captureResult.bitmapWidth);
  const bh = Number(captureResult.bitmapHeight);
  if (!(Number.isFinite(vw) && vw > 0 && Number.isFinite(vh) && vh > 0 && Number.isFinite(bw) && bw > 0 && Number.isFinite(bh) && bh > 0)) {
    return null;
  }
  return {
    viewportWidth: vw,
    viewportHeight: vh,
    bitmapWidth: bw,
    bitmapHeight: bh,
    scaleX: bw / vw,
    scaleY: bh / vh,
  };
}

/** 将单个视觉视口 DIP 矩形换算至位图像素坐标并裁剪到 [0, bitmapWidth] × [0, bitmapHeight]。 */
export function mapVisualRectToBitmap(rect, transform) {
  if (!rect || !transform) return null;
  const left = Number(rect.left);
  const top = Number(rect.top);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  const x1 = Math.max(0, Math.floor(left * transform.scaleX));
  const y1 = Math.max(0, Math.floor(top * transform.scaleY));
  const x2 = Math.min(transform.bitmapWidth, Math.ceil((left + width) * transform.scaleX));
  const y2 = Math.min(transform.bitmapHeight, Math.ceil((top + height) * transform.scaleY));
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function canvasToBlob(canvas, mimeType = 'image/png', quality = 0.9) {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob || null), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

async function decodeImageFromBlob(blob) {
  if (!blob) return null;
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close?.() };
    } catch { /* fallback to HTMLImageElement */ }
  }
  const url = URL.createObjectURL(blob);
  return await new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      close: () => URL.revokeObjectURL(url),
    });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

function base64ToBlob(base64, mimeType = 'image/jpeg') {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

/**
 * 将同帧原子截帧 capture_annotated_base_result 渲染为已完成 100% 不透明实心纯色敏感遮蔽的 cleanBaseBlob。
 * 任何尺寸非法、failClosedAll 或解码失败均 fail-closed 返回 null。
 */
export async function buildMaskedBaseFromCapture(captureResult) {
  const tf = computeVisualToBitmapTransform(captureResult);
  if (!tf || typeof captureResult.imageBase64 !== 'string' || !captureResult.imageBase64) {
    return null;
  }
  const rawBlob = base64ToBlob(captureResult.imageBase64, captureResult.mimeType || 'image/jpeg');
  const decoded = await decodeImageFromBlob(rawBlob);
  if (!decoded || !(decoded.width > 0 && decoded.height > 0)) return null;

  try {
    // 复核实际解码宽高与服务端回报一致（若轻微差异按实际像素兜底，严禁非正）
    const bw = decoded.width;
    const bh = decoded.height;
    const realTf = {
      viewportWidth: tf.viewportWidth,
      viewportHeight: tf.viewportHeight,
      bitmapWidth: bw,
      bitmapHeight: bh,
      scaleX: bw / tf.viewportWidth,
      scaleY: bh / tf.viewportHeight,
    };

    const canvas = document.createElement('canvas');
    canvas.width = bw;
    canvas.height = bh;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.drawImage(decoded.source, 0, 0, bw, bh);

    // 100% 不透明实心纯色覆写全部敏感区域（零半透明、零泄露）
    const rects = Array.isArray(captureResult.sensitiveRects) ? captureResult.sensitiveRects : [];
    ctx.save();
    ctx.globalAlpha = 1;
    for (const r of rects) {
      const box = mapVisualRectToBitmap(r, realTf);
      if (!box) continue;
      ctx.fillStyle = MASK_FILL_COLOR;
      ctx.fillRect(box.x, box.y, box.w, box.h);
      if (box.w >= 72 && box.h >= 20) {
        ctx.fillStyle = MASK_TEXT_COLOR;
        ctx.font = `${Math.max(11, Math.min(14, Math.floor(box.h * 0.45)))}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(MASK_LABEL_TEXT, box.x + box.w / 2, box.y + box.h / 2, box.w - 8);
      }
    }
    ctx.restore();

    const cleanBaseBlob = await canvasToBlob(canvas, 'image/png');
    if (!cleanBaseBlob) return null;
    return {
      cleanBaseBlob,
      cleanBaseWidth: bw,
      cleanBaseHeight: bh,
      viewportWidth: realTf.viewportWidth,
      viewportHeight: realTf.viewportHeight,
    };
  } catch {
    return null;
  } finally {
    decoded.close?.();
  }
}

/**
 * 从同源 HTMLImageElement 构造 cleanBaseBlob（图片预览宿主使用；静态 .svg 遇 SecurityError taint 优雅降级返回 { tainted: true }）。
 */
export async function buildCleanBaseFromImageElement(imgEl) {
  if (!imgEl || !imgEl.complete || !(imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0)) {
    return { ok: false, tainted: false };
  }
  const natW = imgEl.naturalWidth;
  const natH = imgEl.naturalHeight;
  const longEdge = Math.max(natW, natH);
  const scale = longEdge > CONTEXT_CHIP_LIMITS.MAX_COMPOSITE_LONG_EDGE
    ? CONTEXT_CHIP_LIMITS.MAX_COMPOSITE_LONG_EDGE / longEdge
    : 1;
  const w = Math.max(1, Math.round(natW * scale));
  const h = Math.max(1, Math.round(natH * scale));

  try {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { ok: false, tainted: false };
    ctx.drawImage(imgEl, 0, 0, w, h);
    // 主动触发像素可读性探测，静态 SVG 跨源 taint 立即在此捕获
    ctx.getImageData(0, 0, 1, 1);
    const blob = await canvasToBlob(canvas, 'image/png');
    if (!blob) return { ok: false, tainted: true };
    return {
      ok: true,
      tainted: false,
      cleanBaseBlob: blob,
      cleanBaseWidth: w,
      cleanBaseHeight: h,
      viewportWidth: w,
      viewportHeight: h,
    };
  } catch {
    return { ok: false, tainted: true };
  }
}

/**
 * 从已脱敏 cleanBaseBlob 裁出局部缩略图（长边 <= 320px、<= 120 KiB，normRect 为 [0..1] 归一化坐标）。
 */
export async function cropRegionFromBaseBlob(cleanBaseBlob, normRect) {
  if (!cleanBaseBlob || !normRect) return null;
  const decoded = await decodeImageFromBlob(cleanBaseBlob);
  if (!decoded || !(decoded.width > 0 && decoded.height > 0)) return null;
  try {
    const bw = decoded.width;
    const bh = decoded.height;
    const sx = Math.max(0, Math.floor((normRect.x || 0) * bw));
    const sy = Math.max(0, Math.floor((normRect.y || 0) * bh));
    const sw = Math.max(2, Math.min(bw - sx, Math.ceil((normRect.w || 0) * bw)));
    const sh = Math.max(2, Math.min(bh - sy, Math.ceil((normRect.h || 0) * bh)));
    const maxEdge = Math.max(sw, sh);
    const scale = maxEdge > CONTEXT_CHIP_LIMITS.MAX_CROP_LONG_EDGE
      ? CONTEXT_CHIP_LIMITS.MAX_CROP_LONG_EDGE / maxEdge
      : 1;
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));

    const canvas = document.createElement('canvas');
    canvas.width = dw;
    canvas.height = dh;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(decoded.source, sx, sy, sw, sh, 0, 0, dw, dh);

    let blob = await canvasToBlob(canvas, 'image/png');
    if (blob && blob.size > CONTEXT_CHIP_LIMITS.MAX_CROP_BYTES) {
      blob = await canvasToBlob(canvas, 'image/jpeg', 0.82);
    }
    if (!blob || blob.size > CONTEXT_CHIP_LIMITS.MAX_CROP_BYTES) {
      blob = await canvasToBlob(canvas, 'image/jpeg', 0.6);
    }
    if (!blob) return null;
    const previewUrl = URL.createObjectURL(blob);
    return { blob, previewUrl, width: dw, height: dh };
  } catch {
    return null;
  } finally {
    decoded.close?.();
  }
}

/**
 * 在已脱敏 cleanBaseBlob 上按 1:1 矢量重绘全部剩余标注项，生成整页合成高清大图（长边 <= 2048px、<= 4 MiB）。
 * itemsSnapshot 中坐标均为相对底图的归一化 [0..1] 坐标，彻底免疫缩放与画布卸载重绘残影。
 */
export async function composeAnnotatedImage(cleanBaseBlob, itemsSnapshot = []) {
  if (!cleanBaseBlob || !Array.isArray(itemsSnapshot) || itemsSnapshot.length === 0) return null;
  const decoded = await decodeImageFromBlob(cleanBaseBlob);
  if (!decoded || !(decoded.width > 0 && decoded.height > 0)) return null;

  try {
    const longEdge = Math.max(decoded.width, decoded.height);
    const scale = longEdge > CONTEXT_CHIP_LIMITS.MAX_COMPOSITE_LONG_EDGE
      ? CONTEXT_CHIP_LIMITS.MAX_COMPOSITE_LONG_EDGE / longEdge
      : 1;
    const w = Math.max(1, Math.round(decoded.width * scale));
    const h = Math.max(1, Math.round(decoded.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.drawImage(decoded.source, 0, 0, w, h);

    const strokeW = Math.max(2, Math.round(Math.min(w, h) * 0.0045));
    const badgeR = Math.max(11, Math.min(18, Math.round(Math.min(w, h) * 0.022)));

    const drawBadge = (bx, by, num) => {
      const cx = Math.max(badgeR + 2, Math.min(w - badgeR - 2, bx));
      const cy = Math.max(badgeR + 2, Math.min(h - badgeR - 2, by));
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, badgeR, 0, Math.PI * 2);
      ctx.fillStyle = '#2563eb';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = `700 ${Math.round(badgeR * 1.05)}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(num), cx, cy + 0.5);
      ctx.restore();
    };

    for (const item of itemsSnapshot) {
      if (!item) continue;
      const num = item.badgeIndex || 1;
      if (item.toolType === 'brush' && Array.isArray(item.points) && item.points.length >= 2) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(item.points[0].x * w, item.points[0].y * h);
        for (let i = 1; i < item.points.length; i += 1) {
          ctx.lineTo(item.points[i].x * w, item.points[i].y * h);
        }
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = strokeW * 1.3;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
        ctx.restore();
        const first = item.points[0];
        drawBadge(first.x * w, first.y * h - badgeR * 0.6, num);
      } else if (item.toolType === 'text' && item.normRect) {
        const tx = item.normRect.x * w;
        const ty = item.normRect.y * h;
        const label = String(item.canvasLabel || item.note || '').trim();
        ctx.save();
        const fontSize = Math.max(14, Math.round(Math.min(w, h) * 0.028));
        ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
        const textW = label ? ctx.measureText(label).width : 20;
        const padX = 10;
        const padY = 6;
        const boxW = Math.min(w - 16, textW + padX * 2);
        const boxH = fontSize + padY * 2;
        const rx = Math.max(6, Math.min(w - boxW - 6, tx));
        const ry = Math.max(6, Math.min(h - boxH - 6, ty));
        ctx.fillStyle = 'rgba(37, 99, 235, 0.92)';
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(rx, ry, boxW, boxH, 6) : ctx.rect(rx, ry, boxW, boxH);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, rx + padX, ry + boxH / 2, boxW - padX * 2);
        ctx.restore();
        drawBadge(rx, ry, num);
      } else if (item.normRect) {
        const rx = item.normRect.x * w;
        const ry = item.normRect.y * h;
        const rw = Math.max(4, item.normRect.w * w);
        const rh = Math.max(4, item.normRect.h * h);
        ctx.save();
        ctx.fillStyle = 'rgba(37, 99, 235, 0.12)';
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = strokeW;
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.restore();
        drawBadge(rx, ry, num);
      }
    }

    let blob = await canvasToBlob(canvas, 'image/png');
    if (blob && blob.size > CONTEXT_CHIP_LIMITS.MAX_COMPOSITE_BYTES) {
      blob = await canvasToBlob(canvas, 'image/jpeg', 0.85);
    }
    if (blob && blob.size > CONTEXT_CHIP_LIMITS.MAX_COMPOSITE_BYTES) {
      blob = await canvasToBlob(canvas, 'image/jpeg', 0.65);
    }
    if (!blob) return null;
    const objectUrl = URL.createObjectURL(blob);
    return { blob, objectUrl, width: w, height: h };
  } catch {
    return null;
  } finally {
    decoded.close?.();
  }
}

/** 经标准 RFC 7578 multipart/form-data 上传标注图片至现有 POST /api/upload（显式 Uint8Array 编码，兼顾 WebKit/Chromium 全内核完整流传输）。 */
export async function uploadAnnotatedBlob(blob, filename = 'annotation.png') {
  if (!blob) return null;
  const safeName = String(filename || 'annotation.png').replace(/[^A-Za-z0-9._-]/g, '_');
  const mime = blob.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  const ext = mime === 'image/jpeg' ? 'jpg' : 'png';
  const finalName = safeName.endsWith(`.${ext}`) ? safeName : `${safeName.replace(/\.[^.]+$/, '')}.${ext}`;
  const fileBytes = new Uint8Array(await blob.arrayBuffer());
  const boundary = `----cguiAnno${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const enc = new TextEncoder();
  const preamble = enc.encode(
    `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="file"; filename="${finalName}"\r\n`
    + `Content-Type: ${mime}\r\n\r\n`,
  );
  const epilogue = enc.encode(`\r\n--${boundary}--\r\n`);
  const payload = new Uint8Array(preamble.length + fileBytes.length + epilogue.length);
  payload.set(preamble, 0);
  payload.set(fileBytes, preamble.length);
  payload.set(epilogue, preamble.length + fileBytes.length);
  const res = await fetch('/api/upload', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: payload,
    credentials: 'same-origin',
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(errText || `Upload failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  return {
    path: data.path,
    url: data.url || data.path,
    name: finalName,
    kind: 'image',
    mime: data.mime || mime,
    bytes: Number.isFinite(data.bytes) ? data.bytes : blob.size,
  };
}
