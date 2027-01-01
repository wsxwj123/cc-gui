// r396 FEAT-04: 全界面窄宽文本展示优先级预算与纯图标退化纯函数模块（零依赖，裸 Node 可直接 import）。
// 所有输出属性一律使用独立命名空间 `data-prio-*`，严禁使用 `data-cgui-*`（守住 check-skin-anchors 哨兵）。

export const HOME_COMPOSER_PRIORITY_ORDER = Object.freeze([
  'project', 'model', 'perm', 'effort', 'branch', 'send', 'caret',
]);

export const SESSION_COMPOSER_PRIORITY_ORDER = Object.freeze([
  'model', 'perm', 'provider', 'effort', 'send', 'caret',
]);

export const STATUS_PILLS_PRIORITY_ORDER = Object.freeze([
  'queue', 'xs', 'monitor', 'todo', 'plan', 'goal',
]);

const DEFAULT_HYSTERESIS_PX = 12;
const SAFETY_MARGIN_PX = 2;

const textWidthCache = new Map();
const MAX_CACHE_SIZE = 512;
let sharedCanvasCtx = null;
let canvasChecked = false;

function getCanvasCtx() {
  if (canvasChecked) return sharedCanvasCtx;
  canvasChecked = true;
  try {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const canvas = document.createElement('canvas');
      if (canvas && typeof canvas.getContext === 'function') {
        sharedCanvasCtx = canvas.getContext('2d') || null;
      }
    }
  } catch {
    sharedCanvasCtx = null;
  }
  return sharedCanvasCtx;
}

function isWideChar(code) {
  return (
    (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x20000 && code <= 0x2fffd)
    || (code >= 0x30000 && code <= 0x3fffd)
  );
}

/**
 * 与当前退化 DOM 完全解耦的确定性文本像素宽度估算。
 * 浏览器环境优先使用离屏 Canvas measureText（带 LRU 缓存），裸 Node 回退 CJK/ASCII 系数公式。
 */
export function estimateTextWidthPx(text, { fontPx = 13, fontSpec = '' } = {}) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const px = Number.isFinite(Number(fontPx)) && Number(fontPx) > 0 ? Number(fontPx) : 13;
  const key = `${px}|${fontSpec}|${text}`;
  const cached = textWidthCache.get(key);
  if (cached !== undefined) return cached;

  let width = 0;
  const ctx = getCanvasCtx();
  if (ctx) {
    try {
      ctx.font = fontSpec || `${px}px sans-serif`;
      const m = ctx.measureText(text);
      if (m && Number.isFinite(m.width) && m.width >= 0) {
        width = Math.ceil(m.width);
      }
    } catch {
      width = 0;
    }
  }
  if (width <= 0) {
    let sum = 0;
    for (const ch of text) {
      const code = ch.codePointAt(0) || 0;
      if (code === 0x20) sum += px * 0.3;
      else if (isWideChar(code)) sum += px * 1.0;
      else sum += px * 0.56;
    }
    width = Math.ceil(sum);
  }

  if (textWidthCache.size >= MAX_CACHE_SIZE) {
    const firstKey = textWidthCache.keys().next().value;
    if (firstKey !== undefined) textWidthCache.delete(firstKey);
  }
  textWidthCache.set(key, width);
  return width;
}

function measureLayoutWidth(items, collapsedIds, gapPx) {
  let total = 0;
  let visibleCount = 0;
  for (const item of items) {
    if (!item || typeof item.id !== 'string') continue;
    const isCollapsed = collapsedIds.has(item.id);
    const w = isCollapsed ? Math.max(0, Number(item.collapsedWidth) || 0) : Math.max(0, Number(item.fullWidth) || 0);
    if (w <= 0) continue;
    if (visibleCount > 0) total += gapPx;
    total += w;
    visibleCount += 1;
  }
  return total;
}

/**
 * 统一优先级布局纯函数：
 * - 按 priority 升序（数值越小越重要）保留，空间不足时严格从低优到高优逐项退化为 collapsedWidth；
 * - collapsedWidth === 0 的纯隐藏项退化后不计入 gapPx；
 * - 对已在 prevCollapsedIds 中的项，恢复展开需额外满足 hysteresisPx 余量防乒乓闪烁；
 * - 内部全程使用 Set，天然免疫 __proto__ / constructor / toString 等原型键污染；
 * - 仅当所有 canCollapse !== false 项均已退化后仍超出 containerWidth 时，才将 allowTruncateLast 的最高优项设为 truncateId。
 */
export function computePriorityLayout({
  containerWidth,
  items,
  gapPx = 4,
  hysteresisPx = DEFAULT_HYSTERESIS_PX,
  prevCollapsedIds = null,
} = {}) {
  const cw = Number(containerWidth);
  const collapsedIds = new Set();
  if (!Number.isFinite(cw) || cw <= 0 || !Array.isArray(items) || items.length === 0) {
    return { collapsedIds, truncateId: null, totalWidth: 0 };
  }

  const gap = Number.isFinite(Number(gapPx)) && Number(gapPx) >= 0 ? Number(gapPx) : 4;
  const hyst = Number.isFinite(Number(hysteresisPx)) && Number(hysteresisPx) >= 0 ? Number(hysteresisPx) : DEFAULT_HYSTERESIS_PX;
  const prevSet = prevCollapsedIds instanceof Set
    ? prevCollapsedIds
    : (Array.isArray(prevCollapsedIds) ? new Set(prevCollapsedIds) : null);

  const validItems = items.filter((it) => it && typeof it.id === 'string' && it.id.length > 0);
  // 按 priority 从低优（数值大）到高优（数值小）排序用于退化
  const collapseOrder = [...validItems]
    .filter((it) => it.canCollapse !== false)
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0));

  let totalWidth = measureLayoutWidth(validItems, collapsedIds, gap);

  for (const item of collapseOrder) {
    const wasCollapsed = Boolean(prevSet && prevSet.has(item.id));
    const budget = wasCollapsed ? cw - hyst : cw;
    if (totalWidth > budget) {
      collapsedIds.add(item.id);
      totalWidth = measureLayoutWidth(validItems, collapsedIds, gap);
    } else {
      break;
    }
  }

  // 仅当全部可退化项都已退化且总宽仍超出容器时，才允许唯一最高优 allowTruncateLast 项单行省略
  let truncateId = null;
  const allCollapsibleCollapsed = collapseOrder.every((it) => collapsedIds.has(it.id));
  if (allCollapsibleCollapsed && totalWidth > cw) {
    const truncatable = [...validItems]
      .filter((it) => it.allowTruncateLast === true)
      .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0));
    if (truncatable.length > 0) {
      truncateId = truncatable[0].id;
    }
  }

  return { collapsedIds, truncateId, totalWidth };
}

function setAttrIf(attrs, key, cond) {
  if (cond) attrs[key] = '1';
}

/**
 * 构建首页新建会话底栏 data-prio-* 属性。
 * 优先级（P1 最高 → P7 最低）：project → model → perm → effort → branch → send → caret。
 */
export function buildHomeComposerPriorityAttrs({
  containerWidth,
  projectLabel = '',
  modelLabel = '',
  effortLabel = '',
  has1m = false,
  permLabel = '',
  branchLabel = '',
  hasBranch = false,
  sendLabel = '发送',
  isSplit = false,
  fontPx = 13,
  prevCollapsedIds = null,
} = {}) {
  const projectW = 14 + 4 + estimateTextWidthPx(projectLabel || '选择工作区', { fontPx }) + 12 + SAFETY_MARGIN_PX;
  const modelW = 14 + 4 + estimateTextWidthPx(modelLabel || '模型', { fontPx }) + 12 + SAFETY_MARGIN_PX;
  const permW = 14 + 4 + estimateTextWidthPx(permLabel || '权限', { fontPx }) + 12 + SAFETY_MARGIN_PX;
  const effortText = [effortLabel, has1m ? '1M' : ''].filter(Boolean).join(' ');
  const effortW = effortText ? estimateTextWidthPx(effortText, { fontPx: Math.max(11, fontPx - 1) }) + 6 + SAFETY_MARGIN_PX : 0;
  const branchW = hasBranch ? (14 + 4 + estimateTextWidthPx(branchLabel || '分支', { fontPx }) + 12 + SAFETY_MARGIN_PX) : 0;
  const sendFullW = isSplit ? 32 : (14 + 4 + estimateTextWidthPx(sendLabel || '发送', { fontPx }) + 20 + SAFETY_MARGIN_PX);
  const attachW = 28;
  const caretW = (hasBranch ? 3 : 2) * 16;

  const items = [
    { id: 'project', priority: 1, fullWidth: projectW, collapsedWidth: 40, canCollapse: false, allowTruncateLast: true },
    { id: 'model', priority: 2, fullWidth: modelW, collapsedWidth: 28 },
    { id: 'perm', priority: 3, fullWidth: permW, collapsedWidth: 28 },
    ...(effortW > 0 ? [{ id: 'effort', priority: 4, fullWidth: effortW, collapsedWidth: 0 }] : []),
    ...(hasBranch ? [{ id: 'branch', priority: 5, fullWidth: branchW, collapsedWidth: 28 }] : []),
    { id: 'send', priority: 6, fullWidth: sendFullW, collapsedWidth: 32, canCollapse: !isSplit },
    { id: 'attach', priority: 0, fullWidth: attachW, collapsedWidth: attachW, canCollapse: false },
    { id: 'caret', priority: 7, fullWidth: caretW, collapsedWidth: 0 },
  ];

  const res = computePriorityLayout({
    containerWidth,
    items,
    gapPx: 4,
    hysteresisPx: DEFAULT_HYSTERESIS_PX,
    prevCollapsedIds,
  });

  const attrs = {};
  setAttrIf(attrs, 'data-prio-hide-caret', res.collapsedIds.has('caret'));
  setAttrIf(attrs, 'data-prio-icon-send', isSplit || res.collapsedIds.has('send'));
  setAttrIf(attrs, 'data-prio-icon-branch', res.collapsedIds.has('branch'));
  setAttrIf(attrs, 'data-prio-hide-effort', res.collapsedIds.has('effort'));
  setAttrIf(attrs, 'data-prio-icon-perm', res.collapsedIds.has('perm'));
  setAttrIf(attrs, 'data-prio-icon-model', res.collapsedIds.has('model'));
  setAttrIf(attrs, 'data-prio-truncate-project', res.truncateId === 'project');

  return { collapsedIds: res.collapsedIds, truncateId: res.truncateId, totalWidth: res.totalWidth, attrs };
}

/**
 * 构建会话输入框底栏 data-prio-* 属性。
 * 优先级（P1 最高 → P6 最低）：model → perm → provider（失效态不可退化）→ effort → send → caret。
 */
export function buildSessionComposerPriorityAttrs({
  containerWidth,
  modelLabel = '',
  effortLabel = '',
  has1m = false,
  permLabel = '',
  providerLabel = '',
  providerUnavailable = false,
  sendLabel = '发送',
  isSplit = false,
  extraFixedWidth = 60,
  fontPx = 13,
  prevCollapsedIds = null,
} = {}) {
  const modelW = 14 + 4 + estimateTextWidthPx(modelLabel || '模型', { fontPx }) + 12 + SAFETY_MARGIN_PX;
  const permW = 14 + 4 + estimateTextWidthPx(permLabel || '权限', { fontPx }) + 12 + SAFETY_MARGIN_PX;
  const providerW = providerLabel ? estimateTextWidthPx(providerLabel, { fontPx: Math.max(11, fontPx - 1) }) + 12 + SAFETY_MARGIN_PX : 0;
  const effortText = [effortLabel, has1m ? '1M' : ''].filter(Boolean).join(' ');
  const effortW = effortText ? estimateTextWidthPx(effortText, { fontPx: Math.max(11, fontPx - 1) }) + 6 + SAFETY_MARGIN_PX : 0;
  const sendFullW = isSplit ? 32 : (14 + 4 + estimateTextWidthPx(sendLabel || '发送', { fontPx }) + 20 + SAFETY_MARGIN_PX);
  const caretW = 2 * 16;

  const items = [
    ...(extraFixedWidth > 0 ? [{ id: 'fixed', priority: 0, fullWidth: extraFixedWidth, collapsedWidth: extraFixedWidth, canCollapse: false }] : []),
    { id: 'model', priority: 1, fullWidth: modelW, collapsedWidth: 28, allowTruncateLast: true },
    { id: 'perm', priority: 2, fullWidth: permW, collapsedWidth: 28 },
    ...(providerW > 0 ? [{ id: 'provider', priority: 3, fullWidth: providerW, collapsedWidth: 0, canCollapse: !providerUnavailable }] : []),
    ...(effortW > 0 ? [{ id: 'effort', priority: 4, fullWidth: effortW, collapsedWidth: 0 }] : []),
    { id: 'send', priority: 5, fullWidth: sendFullW, collapsedWidth: 32, canCollapse: !isSplit },
    { id: 'caret', priority: 6, fullWidth: caretW, collapsedWidth: 0 },
  ];

  const res = computePriorityLayout({
    containerWidth,
    items,
    gapPx: 2,
    hysteresisPx: DEFAULT_HYSTERESIS_PX,
    prevCollapsedIds,
  });

  const attrs = {};
  setAttrIf(attrs, 'data-prio-hide-caret', res.collapsedIds.has('caret'));
  setAttrIf(attrs, 'data-prio-icon-send', isSplit || res.collapsedIds.has('send'));
  setAttrIf(attrs, 'data-prio-hide-effort', res.collapsedIds.has('effort'));
  setAttrIf(attrs, 'data-prio-hide-provider', !providerUnavailable && res.collapsedIds.has('provider'));
  setAttrIf(attrs, 'data-prio-icon-perm', res.collapsedIds.has('perm'));
  setAttrIf(attrs, 'data-prio-icon-model', res.collapsedIds.has('model'));

  return { collapsedIds: res.collapsedIds, truncateId: res.truncateId, totalWidth: res.totalWidth, attrs };
}

/**
 * 构建输入框上方状态胶囊条 data-prio-* 属性。
 * 优先级（P1 最高 → P6 最低）：queue → xs → monitor → todo → plan → goal。
 */
export function buildStatusPillsPriorityAttrs({
  containerWidth,
  hasQueue = false,
  queueLabel = '排队',
  hasXs = false,
  xsLabel = '跨会话',
  hasMonitor = false,
  monitorLabel = '会话监控',
  hasTodo = false,
  todoLabel = '待办',
  hasPlan = false,
  planLabel = '计划',
  hasGoal = false,
  goalLabel = '目标',
  fontPx = 13,
  prevCollapsedIds = null,
} = {}) {
  const pillFullW = (label) => 14 + 4 + estimateTextWidthPx(label, { fontPx }) + 16 + SAFETY_MARGIN_PX;
  const items = [
    ...(hasQueue ? [{ id: 'queue', priority: 1, fullWidth: pillFullW(queueLabel), collapsedWidth: 28 }] : []),
    ...(hasXs ? [{ id: 'xs', priority: 2, fullWidth: pillFullW(xsLabel), collapsedWidth: 28 }] : []),
    ...(hasMonitor ? [{ id: 'monitor', priority: 3, fullWidth: pillFullW(monitorLabel), collapsedWidth: 28 }] : []),
    ...(hasTodo ? [{ id: 'todo', priority: 4, fullWidth: pillFullW(todoLabel), collapsedWidth: 28 }] : []),
    ...(hasPlan ? [{ id: 'plan', priority: 5, fullWidth: pillFullW(planLabel), collapsedWidth: 28 }] : []),
    ...(hasGoal ? [{ id: 'goal', priority: 6, fullWidth: pillFullW(goalLabel), collapsedWidth: 28 }] : []),
  ];

  const res = computePriorityLayout({
    containerWidth,
    items,
    gapPx: 6,
    hysteresisPx: DEFAULT_HYSTERESIS_PX,
    prevCollapsedIds,
  });

  const attrs = {};
  setAttrIf(attrs, 'data-prio-icon-goal', res.collapsedIds.has('goal'));
  setAttrIf(attrs, 'data-prio-icon-plan', res.collapsedIds.has('plan'));
  setAttrIf(attrs, 'data-prio-icon-todo', res.collapsedIds.has('todo'));
  setAttrIf(attrs, 'data-prio-icon-monitor', res.collapsedIds.has('monitor'));
  setAttrIf(attrs, 'data-prio-icon-xs', res.collapsedIds.has('xs'));
  setAttrIf(attrs, 'data-prio-icon-queue', res.collapsedIds.has('queue'));

  return { collapsedIds: res.collapsedIds, truncateId: res.truncateId, totalWidth: res.totalWidth, attrs };
}
