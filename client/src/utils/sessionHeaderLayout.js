// 零第三方依赖纯 ESM：侧栏顶区合并判定与会话顶栏三档自适应布局计算。

export const TOPBAR_SESSION_SLOT_BUDGET_PX = 480;

export const SESSION_HEADER_TIERS = Object.freeze(['full', 'compact', 'tight']);

function toNonNegFinite(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * 仅在 macOS 非全屏原生红黄绿灯 Overlay 启用且侧栏顶区未被自定义皮肤下推时，
 * 维持两行式侧栏头部（首行 78px 安全区 + 收起按钮，次行新建对话按钮）。
 * 其余平台（Windows / Linux / Web / macOS 全屏 / 皮肤顶栏位移）均合并为单行。
 */
export function shouldSplitMacOverlaySidebarHeader(params = {}) {
  if (!params || typeof params !== 'object') return false;
  const { hasMacOverlayAttr = false, isSidebarHeaderDisplaced = false } = params;
  return hasMacOverlayAttr === true && isSidebarHeaderDisplaced !== true;
}

/**
 * 安全读取 DOM 属性并判定侧栏顶区是否需要保持两行式 macOS Overlay 布局。
 */
export function readMacOverlaySidebarSplitFromDom(doc) {
  if (!doc || typeof doc !== 'object') return false;
  const html = doc.documentElement;
  if (!html || typeof html.getAttribute !== 'function') return false;
  const hasMacOverlayAttr = html.getAttribute('data-cgui-mac-overlay') === '1';
  let isSidebarHeaderDisplaced = false;
  if (typeof doc.querySelector === 'function') {
    const sideHeader = doc.querySelector('[data-cgui="sidebar-header"]');
    if (sideHeader && typeof sideHeader.getAttribute === 'function') {
      isSidebarHeaderDisplaced = sideHeader.getAttribute('data-cgui-topbar-displaced') === '1';
    }
  }
  return shouldSplitMacOverlaySidebarHeader({ hasMacOverlayAttr, isSidebarHeaderDisplaced });
}

/**
 * 根据容器净宽与双态自然宽缓存计算会话顶栏三档退化状态（带双向滞回防闪烁）。
 * - 'full'    ：显示父工作区前缀 + 完整标题 + 完整胶囊文案
 * - 'compact' ：优先折叠右侧胶囊为简短数字/纯图标，保留父工作区与标题空间
 * - 'tight'   ：进一步隐藏父工作区前缀，把剩余宽度全部留给当前会话标题
 */
export function computeSessionHeaderTier(params = {}) {
  const safe = params && typeof params === 'object' ? params : {};
  const cw = Number(safe.containerWidth);
  if (!Number.isFinite(cw) || cw <= 0) return 'tight';

  const parentW = toNonNegFinite(safe.parentWidth, 0);
  const titleNatural = toNonNegFinite(safe.titleNaturalWidth, 0);
  const badgesFullW = toNonNegFinite(safe.badgesFullWidth, 0);
  const badgesCompactW = toNonNegFinite(safe.badgesCompactWidth, 0);
  const minTitleComfort = toNonNegFinite(safe.minTitleComfortPx, 180);
  const minTitleTight = toNonNegFinite(safe.minTitleTightPx, 112);
  const gap = toNonNegFinite(safe.gapPx, 20);
  const hysteresis = toNonNegFinite(safe.hysteresisPx, 12);
  const prevTier = SESSION_HEADER_TIERS.includes(safe.prevTier) ? safe.prevTier : 'full';

  const comfortTitleW = Math.max(
    minTitleComfort,
    Math.min(titleNatural > 0 ? titleNatural : minTitleComfort, 300),
  );

  const fullThreshold = parentW + comfortTitleW + badgesFullW + gap + (prevTier === 'full' ? 0 : hysteresis);
  if (cw >= fullThreshold) return 'full';

  const compactThreshold = parentW + minTitleTight + badgesCompactW + gap + (prevTier === 'tight' ? hysteresis : 0);
  if (parentW <= 0 || cw >= compactThreshold) return 'compact';

  return 'tight';
}

/**
 * 紧凑态上下文用量文案：仅输出简短 token 数（如 '38k' / '1.2M'），不含 '命中' 与 '/1M'。
 */
export function formatCompactContextLabel(params = {}) {
  const safe = params && typeof params === 'object' ? params : {};
  const n = Number(safe.contextTokens);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (typeof safe.fmtTok === 'function') {
    return String(safe.fmtTok(n));
  }
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) {
    return `${Math.round(n / 1_000)}k`;
  }
  return String(Math.round(n));
}
