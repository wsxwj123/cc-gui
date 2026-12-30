// r11-p5-2:AnchoredPopover 的水平夹紧纯函数层(node 可测)。
// 语义:视口夹紧为基线;传入容器 rect 时叠加【容器边界夹紧】——弹层右缘 ≤ 容器
// 右缘-8、左缘 ≥ 容器左缘+8(会话行 ⋯ 菜单不许溢出侧栏右缘);容器缺失回落视口。
// 单位:全部视觉像素(与 getBoundingClientRect 同坐标系,调用方最后统一 /zoom)。

/** 水平位置夹紧:container = {left,right} | null。 */
export function clampPopoverX({ left, width, pad, vw, container }) {
  let l = left;
  if (container && Number.isFinite(container.right)) {
    l = Math.min(l, container.right - 8 - width);
    if (Number.isFinite(container.left)) l = Math.max(l, container.left + 8);
  }
  // 视口夹紧兜底(容器夹紧后仍不许出视口)
  return Math.min(Math.max(l, pad), Math.max(pad, vw - pad - width));
}

/** 窄容器下的弹层宽度上限:min(内容自然宽, 容器宽-16),floor 120 防不可用。 */
export function popoverMaxWidth(containerWidth) {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return null;
  return Math.max(120, containerWidth - 16);
}

/** 解析单个缩放值（支持正数字符串如 "1.25" 与百分比字符串如 "125%"）；非法或非正返回 null。 */
export function parsePositiveZoom(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)%$/.test(s)) {
    const pct = Number(s.slice(0, -1));
    return Number.isFinite(pct) && pct > 0 ? pct / 100 : null;
  }
  const num = Number(s);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * 统一读取当前生效缩放值 z：
 * 优先解析 document.documentElement.style.zoom（数值或百分比），
 * 缺失/非法时回退读取 computedStyle 的 --ui-zoom，均无效取 1。
 * 保证 fixedCalibration() 缓存键与 measureNow() 坐标换算严格同源。
 */
export function readEffectiveUiZoom(
  doc = typeof document !== 'undefined' ? document : null,
  getStyle = typeof getComputedStyle === 'function' ? getComputedStyle : null,
) {
  const rootEl = doc?.documentElement;
  if (!rootEl) return 1;
  const inlineZoom = parsePositiveZoom(rootEl.style?.zoom);
  if (inlineZoom != null) return inlineZoom;
  const cssZoom = getStyle ? parsePositiveZoom(getStyle(rootEl)?.getPropertyValue?.('--ui-zoom')) : null;
  if (cssZoom != null) return cssZoom;
  return 1;
}
