// Codex 式回合标记波形：指针中心 18px，48px 外恢复 6px。
export function turnWaveWidth(distance) {
  return 6 + 12 * Math.max(0, 1 - distance / 48) ** 2;
}

// ── r11-④(鱼眼版):等距紧凑布局 + 指针鱼眼变形 + 单容器解算 ──────────
// 根因(实证):157 回合时按文档比例分布的刻度间距≈4px < 每刻度 12px 热区,压盖致悬停
// 命中错邻居。重做(对齐 dsh 效果):
//  · 布局:全部回合等距紧凑、整簇垂直居中、簇高限 60%（r27,超高时在限高内压缩间距,
//    上下各留 ≥20% 不顶标题行/输入框）,恒全量渲染;
//  · 鱼眼:pointermove 时指针附近间距局部拉开(中心×factor,高斯衰减 ±3 根内明显),
//    再全簇重归一化 —— 总高/簇边界不变;
//  · 命中:tooltip/点击/键盘步进全部在变形后坐标上二分解最近回合(所见即所得)。

/** 等距紧凑布局:count 个回合在 height 内等距分布,整簇垂直居中;
 *  r27:簇高限 60%（上限内间距不足才压缩）——回合再多也不压满整列,
 *  上下各留 ≥20%,不再顶标题行/输入框;首尾恒在 [0, height] 内。返回 px 数组。 */
export const SCRUBBER_MAX_CLUSTER_RATIO = 0.6;
export function layoutCompactPositions(count, height, preferredGap = 8) {
  if (!Number.isFinite(height) || height <= 0 || count <= 0) return [];
  if (count === 1) return [height / 2];
  const maxClusterH = height * SCRUBBER_MAX_CLUSTER_RATIO;
  const gap = Math.min(preferredGap, maxClusterH / (count - 1));
  const clusterH = gap * (count - 1);
  const start = (height - clusterH) / 2;
  return Array.from({ length: count }, (_, i) => start + i * gap);
}

/**
 * 鱼眼变形(纯函数):指针附近的间距 ×factor(高斯权重,sigma 缺省=3×平均间距,
 * ≈±3 根内明显),随后按总高重归一化(远处按比例压缩补偿)。
 * 不变量:总高/簇边界不变(首尾坐标钉死)、序号单调性守恒、pointerY 为空时原样返回。
 */
export function distortPositions(base, pointerY, { factor = 3, sigma } = {}) {
  const n = base?.length || 0;
  if (n < 2 || pointerY == null) return base || [];
  const total = base[n - 1] - base[0];
  if (!(total > 0)) return base;
  const s = sigma || (total / (n - 1)) * 3;
  const s2 = 2 * s * s;
  const gaps = new Array(n - 1);
  let sum = 0;
  for (let i = 0; i < n - 1; i++) {
    const mid = (base[i] + base[i + 1]) / 2;
    const d = mid - pointerY;
    const w = 1 + (factor - 1) * Math.exp(-(d * d) / s2);
    gaps[i] = (base[i + 1] - base[i]) * w;
    sum += gaps[i];
  }
  const scale = total / sum; // 重归一化:总高守恒,远处间距按比例压缩补偿
  const out = new Array(n);
  out[0] = base[0];
  for (let i = 0; i < n - 1; i++) out[i + 1] = out[i] + gaps[i] * scale;
  out[n - 1] = base[n - 1]; // 数值兜底:簇端逐字钉死
  return out;
}

/**
 * r11-⑬→p5-1:指针纵坐标归一化到【布局像素】坐标系——无量纲比例法。
 * 0.2.293 真机(WKWebView 大字体档)回归证明 ⑬ 的比值法
 * `(clientY-rect.top)*(clientHeight/rect.height)` 依赖「clientHeight 与 rect.height
 * 的缩放语义关系」这一跨 API 引擎假设(WebKit 与 Chromium 对 zoom 下两 API 的
 * 缩放口径不一致)→ 归一化出界:命中错位+鱼眼中心跑出条外(全线条距离>衰减半径,
 * 视觉=鱼眼消失)。
 * 修法:fraction = (clientY - rect.top) / rect.height —— 分子分母取自【同一次
 * getBoundingClientRect 的同一坐标系】(CSSOM 规定 client 坐标与 rect 同空间),
 * 任何内核任何 zoom 下恒等于指针在条内的真实相对位置(0~1 夹紧);
 * localY = fraction × targetHeight(调用方传自家布局态 box.height,不再查任何
 * 每事件 DOM API)。引擎无关性由数学保证,不再依赖任何跨 API 缩放假设。
 * rect.height<=0(未布局)兜底不除,退回视觉差值夹紧。
 */
export function normalizePointerY(clientY, rect, targetHeight) {
  const th = (Number.isFinite(targetHeight) && targetHeight > 0) ? targetHeight : 0;
  const rh = rect?.height;
  if (!(Number.isFinite(rh) && rh > 0)) {
    const raw = clientY - (rect?.top || 0); // 未布局兜底:不除
    return Math.max(0, Math.min(th, raw));
  }
  const fraction = Math.max(0, Math.min(1, (clientY - (rect.top || 0)) / rh));
  return fraction * th;
}

/** positions(px,升序,可含 null 洞)→ 可二分的紧凑索引 {fracs, idxs}。 */
export function buildTurnIndex(positions) {
  const fracs = [];
  const idxs = [];
  (positions || []).forEach((p, i) => {
    if (typeof p === 'number' && Number.isFinite(p)) { fracs.push(p); idxs.push(i); }
  });
  return { fracs, idxs };
}

/** 二分解最近回合:y(与 positions 同单位)→ 原数组索引;空集返回 -1;平票取更早回合。 */
export function nearestTurnIndex(index, frac) {
  const fracs = index?.fracs || [];
  const idxs = index?.idxs || [];
  if (!fracs.length) return -1;
  let lo = 0;
  let hi = fracs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (fracs[mid] < frac) lo = mid + 1; else hi = mid;
  }
  if (lo > 0 && Math.abs(fracs[lo - 1] - frac) <= Math.abs(fracs[lo] - frac)) lo -= 1;
  return idxs[lo];
}

/**
 * r14-3:指针 → 刻度坐标系换算(第四版,真机实测定案)。
 * 真机取证(computer-use 在 WKWebView 里两点悬停实测):鼠标 250→高亮 296,
 * 鼠标 450→高亮 530,偏差随位置线性增大,比值 1.17≈zoom(1.2)。
 * 结论(此前三版全错在这):**两个内核对 zoom 的坐标口径不同,且是"混合"的**——
 *   · getBoundingClientRect:WebKit 返回【布局坐标】(未缩放),Chromium 返回【视觉坐标】;
 *   · MouseEvent.clientY :两个内核都返回【视觉坐标】。
 * 所以只标定 rect 空间(p2-14)在 WebKit 下必然差一个 zoom;只用 rect 比值(p5-1)、
 * 或直接用 offsetY(p2-12,也是视觉像素)同样错。
 * 通用解:把两边都换算到布局空间 —— 指针除以 zoom;探针原点按"探针实测跨度 vs 已知
 * 布局跨度"的比例折算(Chromium 跨度=100×zoom → 折算 1/zoom;WebKit 跨度=100 → 折算 1)。
 *   localY = clientY / zoom − originRectTop × (span / spanRect)
 * 两内核代入均得真值(Chromium 实测 103.3 与本式一致)。
 */
export function pointerLocalY(e, height, cal) {
  const h = (Number.isFinite(height) && height > 0) ? height : 0;
  const clientY = e?.clientY;
  if (!Number.isFinite(clientY)) return 0;
  const zoom = (Number.isFinite(cal?.zoom) && cal.zoom > 0) ? cal.zoom : 1;
  const spanRect = cal?.spanRect;
  const span = cal?.span;
  if (Number.isFinite(spanRect) && spanRect > 0 && Number.isFinite(span) && span > 0 && Number.isFinite(cal?.originRectTop)) {
    const rectToLayout = span / spanRect;            // rect 单位 → 布局 px
    const y = (clientY / zoom) - cal.originRectTop * rectToLayout;
    return Math.max(0, Math.min(h, y));
  }
  const rect = e?.currentTarget?.getBoundingClientRect?.();
  return normalizePointerY(clientY, rect, h);
}

/** 由两枚探针的 client 矩形 + 当前 zoom 推出换算参数。probe0 在布局 y=0,probeN 在布局 y=span。 */
export function calibrateFromProbes(rect0, rectN, span, zoom = 1) {
  if (!rect0 || !rectN || !(span > 0)) return null;
  const spanRect = rectN.top - rect0.top;
  if (!(spanRect > 0)) return null;
  return { originRectTop: rect0.top, spanRect, span, zoom: (zoom > 0 ? zoom : 1) };
}

// ── r341: Antigravity 风格分层折叠刻度纯函数引擎 ─────────────────────
// 短会话（<= shortThreshold）全部展开为独立圆点；
// 长会话围绕当前焦点 focusIndex 展开近邻窗口（边界自动向另一侧补足），
// 焦点窗口之外的远端回合自适应聚合为若干竖向圆角短线条带（band），
// 既不溢出屏幕又能一键跳回并展开任意历史区域。

export const LAYERED_SCRUBBER_DEFAULTS = Object.freeze({
  shortThreshold: 18,
  nearRadius: 7,
  groupSize: 8,
  maxBandsPerSide: 6,
  minBandTurns: 3,
});

function buildBandsForRange(start, end, groupSize, maxBands) {
  const span = end - start + 1;
  if (span <= 0) return [];
  const baseSize = Math.max(3, Math.floor(groupSize) || LAYERED_SCRUBBER_DEFAULTS.groupSize);
  const cap = Math.max(1, Math.floor(maxBands) || LAYERED_SCRUBBER_DEFAULTS.maxBandsPerSide);
  const bandCount = Math.min(cap, Math.max(1, Math.ceil(span / baseSize)));
  const baseLen = Math.floor(span / bandCount);
  let remainder = span % bandCount;
  const bands = [];
  let cursor = start;
  for (let i = 0; i < bandCount; i += 1) {
    const len = baseLen + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder -= 1;
    const startIndex = cursor;
    const endIndex = cursor + len - 1;
    bands.push({
      kind: 'band',
      key: `band-${startIndex}-${endIndex}`,
      startIndex,
      endIndex,
      count: len,
    });
    cursor = endIndex + 1;
  }
  return bands;
}

/**
 * 构建分层折叠刻度节点序列（纯函数）。
 * 返回：{ items, focusIndex, dotStart, dotEnd, hasTopFold, hasBottomFold }
 * - items 中元素按原始回合索引严格升序、无重叠且完整覆盖 [0, total - 1]；
 * - 短会话（total <= shortThreshold）：全部为 kind: 'dot'，零 band；
 * - 长会话（total > shortThreshold）：焦点附近约 nearRadius*2+1 轮展开为 dot（触边界向另一侧补足），
 *   远端剩余回合折叠为若干 kind: 'band'（单侧仅余 < minBandTurns 轮时直接并入 dot 避免碎组）。
 */
export function buildLayeredScrubberItems({
  total,
  focusIndex,
  shortThreshold = LAYERED_SCRUBBER_DEFAULTS.shortThreshold,
  nearRadius = LAYERED_SCRUBBER_DEFAULTS.nearRadius,
  groupSize = LAYERED_SCRUBBER_DEFAULTS.groupSize,
  maxBandsPerSide = LAYERED_SCRUBBER_DEFAULTS.maxBandsPerSide,
  minBandTurns = LAYERED_SCRUBBER_DEFAULTS.minBandTurns,
} = {}) {
  const n = Number.isFinite(total) ? Math.floor(total) : 0;
  if (n <= 0) {
    return { items: [], focusIndex: 0, dotStart: 0, dotEnd: -1, hasTopFold: false, hasBottomFold: false };
  }
  const safeFocus = Math.max(0, Math.min(n - 1, Number.isFinite(focusIndex) ? Math.floor(focusIndex) : n - 1));
  const threshold = Math.max(2, Math.floor(shortThreshold) || LAYERED_SCRUBBER_DEFAULTS.shortThreshold);

  if (n <= threshold) {
    const items = Array.from({ length: n }, (_, index) => ({
      kind: 'dot',
      key: `dot-${index}`,
      index,
      isActive: index === safeFocus,
    }));
    return { items, focusIndex: safeFocus, dotStart: 0, dotEnd: n - 1, hasTopFold: false, hasBottomFold: false };
  }

  const radius = Math.max(1, Math.floor(nearRadius) || LAYERED_SCRUBBER_DEFAULTS.nearRadius);
  const windowSize = Math.min(n, radius * 2 + 1);
  let dotStart = safeFocus - radius;
  let dotEnd = safeFocus + radius;
  if (dotStart < 0) {
    dotStart = 0;
    dotEnd = Math.min(n - 1, windowSize - 1);
  } else if (dotEnd > n - 1) {
    dotEnd = n - 1;
    dotStart = Math.max(0, n - windowSize);
  }

  const minBand = Math.max(1, Math.floor(minBandTurns) || LAYERED_SCRUBBER_DEFAULTS.minBandTurns);
  // 单侧仅剩极少回合（< minBand）且另一侧或总长允许时，直接并入圆点区，避免出现 1-2 轮的碎片条带。
  if (dotStart > 0 && dotStart < minBand) dotStart = 0;
  const tailCount = n - 1 - dotEnd;
  if (tailCount > 0 && tailCount < minBand) dotEnd = n - 1;

  const topBands = dotStart > 0
    ? buildBandsForRange(0, dotStart - 1, groupSize, maxBandsPerSide)
    : [];
  const bottomBands = dotEnd < n - 1
    ? buildBandsForRange(dotEnd + 1, n - 1, groupSize, maxBandsPerSide)
    : [];

  const items = [];
  for (let i = 0; i < topBands.length; i += 1) {
    items.push({ ...topBands[i], side: 'top', sidePos: i, sideTotal: topBands.length });
  }
  for (let idx = dotStart; idx <= dotEnd; idx += 1) {
    items.push({
      kind: 'dot',
      key: `dot-${idx}`,
      index: idx,
      isActive: idx === safeFocus,
    });
  }
  for (let i = 0; i < bottomBands.length; i += 1) {
    items.push({ ...bottomBands[i], side: 'bottom', sidePos: i, sideTotal: bottomBands.length });
  }

  return {
    items,
    focusIndex: safeFocus,
    dotStart,
    dotEnd,
    hasTopFold: topBands.length > 0,
    hasBottomFold: bottomBands.length > 0,
  };
}

/** 根据容器高度计算分层刻度布局档位，保证最坏节点组合下总高度严格不超过容器高度。 */
export function resolveLayeredLayoutConfig(containerHeight) {
  const h = Number.isFinite(containerHeight) && containerHeight > 0 ? containerHeight : 600;
  if (h >= 440) {
    return {
      shortThreshold: LAYERED_SCRUBBER_DEFAULTS.shortThreshold,
      nearRadius: 7,
      maxBandsPerSide: 6,
      dotSlot: 11,
      bandSlot: 18,
      arrowSlot: 14,
    };
  }
  if (h >= 290) {
    return {
      shortThreshold: LAYERED_SCRUBBER_DEFAULTS.shortThreshold,
      nearRadius: 5,
      maxBandsPerSide: 4,
      dotSlot: 10,
      bandSlot: 16,
      arrowSlot: 12,
    };
  }
  if (h >= 220) {
    return {
      shortThreshold: LAYERED_SCRUBBER_DEFAULTS.shortThreshold,
      nearRadius: 4,
      maxBandsPerSide: 3,
      dotSlot: 9,
      bandSlot: 15,
      arrowSlot: 10,
    };
  }
  // 极矮容器（< 220px）：按可用高度动态压缩槽高、单侧条带上限与展开圆点数，确保永不垂直溢出。
  const avail = Math.max(40, Math.floor(h) - 4);
  const arrowSlot = avail < 120 ? 8 : 10;
  const bandSlot = avail < 120 ? 10 : 12;
  const dotSlot = avail < 120 ? 6 : 7;
  const maxBandsPerSide = avail < 110 ? 1 : (avail < 160 ? 2 : 3);
  const remForDots = Math.max(dotSlot * 3, avail - 2 * maxBandsPerSide * bandSlot - 2 * arrowSlot);
  const maxDots = Math.max(3, Math.floor(remForDots / dotSlot));
  const nearRadius = Math.max(1, Math.min(3, Math.floor((maxDots - 1) / 2)));
  const shortThreshold = Math.max(3, Math.min(LAYERED_SCRUBBER_DEFAULTS.shortThreshold, Math.floor(avail / dotSlot)));
  return {
    shortThreshold,
    nearRadius,
    maxBandsPerSide,
    dotSlot,
    bandSlot,
    arrowSlot,
  };
}

/** 计算点击短线条带时应跳转并展开的目标回合索引：首组取起点、末组取末轮、中间组取中段。 */
export function resolveBandTargetIndex(band, total) {
  if (!band || !Number.isFinite(band.startIndex) || !Number.isFinite(band.endIndex)) return 0;
  const maxIdx = Math.max(0, (Number.isFinite(total) ? Math.floor(total) : band.endIndex + 1) - 1);
  const start = Math.max(0, Math.min(maxIdx, Math.floor(band.startIndex)));
  const end = Math.max(start, Math.min(maxIdx, Math.floor(band.endIndex)));
  if (start === 0) return 0;
  if (end === maxIdx) return maxIdx;
  return Math.floor((start + end) / 2);
}

function isWhitespaceCode(code) {
  return code === 32 || (code >= 9 && code <= 13) || code === 160 || code === 0x3000 || code === 0xfeff;
}

/**
 * 提取紧随用户回合之后的助手回复摘要文本（边收集边早停，O(maxLen)）。
 * 逐块遍历文本时即时归一化空白并在超出 limit 个有效字符后立即停止，
 * 避免对数十 KB 长回复做全量 join 与全局正则替换。
 */
export function extractTurnReplySummary(msg, maxLen = 180) {
  if (!msg) return '';
  const limit = Math.max(1, Math.floor(maxLen) || 180);
  let out = '';
  let pendingSpace = false;
  let truncated = false;

  const consumeChunk = (raw) => {
    if (truncated || typeof raw !== 'string' || raw.length === 0) return;
    let chunkHasContent = false;
    for (let i = 0; i < raw.length; i += 1) {
      const code = raw.charCodeAt(i);
      const isWs = isWhitespaceCode(code) || (code > 127 && /\s/.test(raw[i]));
      if (isWs) {
        if (out.length > 0) pendingSpace = true;
        continue;
      }
      chunkHasContent = true;
      if (pendingSpace && out.length > 0) {
        if (out.length >= limit) {
          truncated = true;
          return;
        }
        out += ' ';
        pendingSpace = false;
      }
      if (out.length >= limit) {
        truncated = true;
        return;
      }
      out += raw[i];
    }
    if (chunkHasContent && out.length > 0) pendingSpace = true;
  };

  if (typeof msg.text === 'string') {
    consumeChunk(msg.text);
  } else if (Array.isArray(msg.text)) {
    for (let i = 0; i < msg.text.length && !truncated; i += 1) {
      consumeChunk(msg.text[i]);
    }
  }
  if (out.length === 0 && !truncated && Array.isArray(msg.blocks)) {
    for (let i = 0; i < msg.blocks.length && !truncated; i += 1) {
      const block = msg.blocks[i];
      if (block && block.type === 'text') consumeChunk(block.content ?? block.text);
    }
  }
  if (out.length === 0 && !truncated) {
    if (typeof msg.content === 'string') {
      consumeChunk(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (let i = 0; i < msg.content.length && !truncated; i += 1) {
        const block = msg.content[i];
        if (block && block.type === 'text') consumeChunk(block.text ?? block.content);
      }
    }
  }

  const trimmed = out.trimEnd();
  if (!trimmed) return '';
  return truncated ? `${trimmed}…` : trimmed;
}

const pad2 = (n) => String(n).padStart(2, '0');

function parseValidDate(ts) {
  if (ts instanceof Date) return Number.isFinite(ts.getTime()) ? ts : null;
  if (typeof ts === 'number') return Number.isFinite(ts) ? new Date(ts) : null;
  if (typeof ts === 'string' && ts.trim() !== '') {
    const d = new Date(ts);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  return null;
}

/** 格式化单轮等宽时间 HH:mm，无效时间返回空串。 */
export function formatTurnTime(ts) {
  const d = parseValidDate(ts);
  if (!d) return '';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 格式化短线条带头部元数据：MM月DD日 HH:mm – HH:mm · N turns（无时间时降级为 第 A–B 回合 · N turns）。 */
export function formatBandMeta(turns, startIndex, endIndex) {
  const list = Array.isArray(turns) ? turns : [];
  const start = Math.max(0, Math.floor(startIndex || 0));
  const end = Math.max(start, Math.min(list.length - 1, Math.floor(endIndex ?? start)));
  const count = end >= start && list.length > 0 ? (end - start + 1) : 0;
  let firstDate = null;
  let lastDate = null;
  for (let i = start; i <= end; i += 1) {
    const d = parseValidDate(list[i]?.ts);
    if (!d) continue;
    if (!firstDate) firstDate = d;
    lastDate = d;
  }
  if (firstDate && lastDate) {
    const sameDay = firstDate.getFullYear() === lastDate.getFullYear()
      && firstDate.getMonth() === lastDate.getMonth()
      && firstDate.getDate() === lastDate.getDate();
    const startLabel = `${pad2(firstDate.getMonth() + 1)}月${pad2(firstDate.getDate())}日 ${pad2(firstDate.getHours())}:${pad2(firstDate.getMinutes())}`;
    const endLabel = sameDay
      ? `${pad2(lastDate.getHours())}:${pad2(lastDate.getMinutes())}`
      : `${pad2(lastDate.getMonth() + 1)}月${pad2(lastDate.getDate())}日 ${pad2(lastDate.getHours())}:${pad2(lastDate.getMinutes())}`;
    return `${startLabel} – ${endLabel} · ${count} turns`;
  }
  return `第 ${start + 1}–${end + 1} 回合 · ${count} turns`;
}

/** 将浮卡纵向位置夹紧到容器 [margin, containerHeight - cardHeight - margin] 内，防止上下截断。 */
export function clampPopoverTop(anchorY, cardHeight, containerHeight, margin = 8) {
  const ch = Number.isFinite(containerHeight) && containerHeight > 0 ? containerHeight : 0;
  const h = Number.isFinite(cardHeight) && cardHeight > 0 ? cardHeight : 0;
  const m = Number.isFinite(margin) && margin >= 0 ? margin : 8;
  const y = Number.isFinite(anchorY) ? anchorY : ch / 2;
  const ideal = y - h / 2;
  const maxTop = Math.max(m, ch - h - m);
  return Math.max(m, Math.min(maxTop, ideal));
}
