import { useLayoutEffect, useRef, useState } from 'react';
import { TOPBAR_SESSION_SLOT_BUDGET_PX } from '../utils/sessionHeaderLayout.js';

/**
 * 组级原子退化 Hook（Layout C 核心自适应引擎）。
 *
 * 规则：同一逻辑分组内，只要任意子项文本放不下（总自然宽超出可用宽），整组同步切换为
 * `iconOnly = true`（通过父节点挂 `.group-icon-only` 统一隐藏 `.ctrl-label` / `.ctrl-caret`），
 * 严禁出现同组“部分有字、部分没字”的参差态；空间恢复超过 `hysteresis` 缓冲后整组同步还原。
 *
 * 实现要点：
 * - 全程仅读取布局坐标（`clientWidth` / `scrollWidth` / `offsetWidth`），不调用 `getBoundingClientRect`，
 *   避免 macOS WKWebView 与 Chromium 在 CSS zoom 下的坐标系差异。
 * - 当当前已处于 `.group-icon-only` 且需要测量图文自然宽时，在 `useLayoutEffect` / ResizeObserver
 *   内同步临时移除该类量 `scrollWidth` 并立即还原，浏览器不会绘制中间帧，零闪烁。
 */
export function useAtomicIconGroup(containerRef, deps = [], options = {}) {
  const {
    hysteresis = 10,
    minTextWidth = null,
    availRef = null,
    reservePx = 0,
    disabled = false,
  } = options;
  const [iconOnly, setIconOnly] = useState(false);
  const iconOnlyRef = useRef(false);
  const naturalWidthRef = useRef(0);
  iconOnlyRef.current = iconOnly;

  useLayoutEffect(() => {
    if (disabled) {
      if (iconOnlyRef.current) setIconOnly(false);
      return undefined;
    }
    const groupEl = containerRef?.current;
    const availEl = availRef?.current || groupEl;
    if (!groupEl || !availEl) return undefined;

    let measuring = false;
    const measureNaturalWidth = () => {
      if (typeof minTextWidth === 'number') {
        naturalWidthRef.current = minTextWidth;
        return minTextWidth;
      }
      measuring = true;
      const hadClass = groupEl.classList.contains('group-icon-only');
      if (hadClass) groupEl.classList.remove('group-icon-only');
      // 测量子项图文态的真实不换行总宽（含 flex gap）
      let needed = groupEl.scrollWidth;
      if (groupEl.children && groupEl.children.length > 0) {
        const cs = getComputedStyle(groupEl);
        const gap = parseFloat(cs.columnGap || cs.gap) || 0;
        const padL = parseFloat(cs.paddingLeft) || 0;
        const padR = parseFloat(cs.paddingRight) || 0;
        let sum = padL + padR;
        let count = 0;
        for (const child of groupEl.children) {
          if (child.offsetWidth > 0 || child.scrollWidth > 0) {
            sum += Math.max(child.offsetWidth, child.scrollWidth);
            count += 1;
          }
        }
        if (count > 1) sum += gap * (count - 1);
        needed = Math.max(needed, Math.ceil(sum));
      }
      if (hadClass) groupEl.classList.add('group-icon-only');
      measuring = false;
      naturalWidthRef.current = needed;
      return needed;
    };

    const evaluate = (remeasure = false) => {
      if (measuring) return;
      const avail = Math.max(0, availEl.clientWidth - reservePx);
      if (avail <= 0) return;
      const needed = (remeasure || naturalWidthRef.current <= 0)
        ? measureNaturalWidth()
        : naturalWidthRef.current;
      const cur = iconOnlyRef.current;
      const next = cur
        ? avail < needed + hysteresis
        : avail < needed;
      if (next !== cur) {
        iconOnlyRef.current = next;
        setIconOnly(next);
      }
    };

    evaluate(true);
    let rafId = 0;
    const onResizeEnd = () => evaluate(true);
    const ro = new ResizeObserver(() => {
      if (typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-cgui-resizing')) return;
        evaluate(true);
      });
    });
    ro.observe(availEl);
    if (availEl !== groupEl) ro.observe(groupEl);
    window.addEventListener('cgui:resize-end', onResizeEnd);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', onResizeEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled, hysteresis, minTextWidth, reservePx, ...deps]);

  return iconOnly;
}

export const MIN_TOPBAR_DRAG_RESERVE_PX = 24;

/**
 * 纯函数：计算顶栏三组（left / model / sys）合计可用的净宽度。
 * 精确扣除：
 * 1. header 真实 paddingLeft + paddingRight；
 * 2. header 真实 columnGap × max(0, visibleChildCount - 1) 以及直系包装容器内额外 gap/padding/装饰占位；
 * 3. 非 {left, model, sys} 组直系可见子节点占位；
 * 4. 拖动空白区保底宽度（至少 minDragReservePx，默认 24px；若拖动区声明更大 minWidth 则取较大值）。
 */
export function computeTopbarAvailableWidth({
  headerClientWidth = 0,
  paddingLeft = 0,
  paddingRight = 0,
  columnGap = 0,
  visibleChildCount = 0,
  nonGroupWidth = 0,
  extraContainerOverhead = 0,
  minDragReservePx = MIN_TOPBAR_DRAG_RESERVE_PX,
  dragRegionMinWidth = 0,
} = {}) {
  const totalW = Number.isFinite(headerClientWidth) ? headerClientWidth : 0;
  if (totalW <= 0) return 0;
  const padL = Number.isFinite(paddingLeft) ? Math.max(0, paddingLeft) : 0;
  const padR = Number.isFinite(paddingRight) ? Math.max(0, paddingRight) : 0;
  const gap = Number.isFinite(columnGap) ? Math.max(0, columnGap) : 0;
  const childCount = Number.isFinite(visibleChildCount) ? Math.max(0, Math.floor(visibleChildCount)) : 0;
  const gapTotal = childCount > 1 ? gap * (childCount - 1) : 0;
  const nonGroup = Number.isFinite(nonGroupWidth) ? Math.max(0, nonGroupWidth) : 0;
  const extra = Number.isFinite(extraContainerOverhead) ? Math.max(0, extraContainerOverhead) : 0;
  const minReserve = Number.isFinite(minDragReservePx) ? Math.max(0, minDragReservePx) : MIN_TOPBAR_DRAG_RESERVE_PX;
  const dragMin = Number.isFinite(dragRegionMinWidth) ? Math.max(0, dragRegionMinWidth) : 0;
  const dragReserve = Math.max(minReserve, dragMin);
  return Math.max(0, Math.floor(totalW - padL - padR - gapTotal - nonGroup - extra - dragReserve));
}

/**
 * 纯函数：根据三组缓存的展开自然宽/纯图标宽与当前净可用宽，按固定优先级
 * （sys → left → model）及滞回带宽计算三组原子退化状态。
 */
export function computeAtomicTopbarState({
  availWidth = 0,
  widths,
  prevState = { left: false, model: false, sys: false },
  hysteresis = 12,
} = {}) {
  const cur = {
    left: Boolean(prevState?.left),
    model: Boolean(prevState?.model),
    sys: Boolean(prevState?.sys),
  };
  if (!Number.isFinite(availWidth) || availWidth <= 0 || !widths?.text || !widths?.icon) {
    return cur;
  }
  const h = Number.isFinite(hysteresis) && hysteresis >= 0 ? hysteresis : 12;
  const { text, icon } = widths;
  const tLeft = Number.isFinite(text.left) ? Math.max(0, text.left) : 0;
  const tModel = Number.isFinite(text.model) ? Math.max(0, text.model) : 0;
  const tSys = Number.isFinite(text.sys) ? Math.max(0, text.sys) : 0;
  const iLeft = Number.isFinite(icon.left) ? Math.max(0, icon.left) : 0;
  const iSys = Number.isFinite(icon.sys) ? Math.max(0, icon.sys) : 0;
  const hasLeft = tLeft > 0 || iLeft > 0;

  // 阶梯 0: 全图文所需宽度
  const needAllText = tLeft + tModel + tSys;
  // 阶梯 1: 仅 sys 退化所需宽度
  const needSysIcon = tLeft + tModel + iSys;
  // 阶梯 2: sys + left 退化所需宽度（无 left 组时与阶梯 1 等价，直接由 sys 衔接 model）
  const needSysLeftIcon = iLeft + tModel + iSys;

  const sys = cur.sys ? availWidth < needAllText + h : availWidth < needAllText;
  const left = hasLeft && sys
    ? (cur.left ? availWidth < needSysIcon + h : availWidth < needSysIcon)
    : false;
  const model = (hasLeft ? left : sys)
    ? (cur.model ? availWidth < needSysLeftIcon + h : availWidth < needSysLeftIcon)
    : false;

  return { left, model, sys };
}

function isFlowVisibleElement(el, cs) {
  if (!el || !cs) return false;
  if (cs.display === 'none' || cs.visibility === 'hidden') return false;
  if (cs.position === 'absolute' || cs.position === 'fixed') return false;
  return true;
}

function measureHeaderLayoutMetrics(header, groupElSet) {
  const headerCs = getComputedStyle(header);
  const paddingLeft = parseFloat(headerCs.paddingLeft) || 0;
  const paddingRight = parseFloat(headerCs.paddingRight) || 0;
  const columnGap = parseFloat(headerCs.columnGap || headerCs.gap) || 0;

  let visibleChildCount = 0;
  let nonGroupWidth = 0;
  let extraContainerOverhead = 0;
  let dragRegionMinWidth = 0;

  const groupElList = [...groupElSet];
  for (const child of header.children || []) {
    const cs = getComputedStyle(child);
    if (!isFlowVisibleElement(child, cs)) continue;

    const isDirectGroup = groupElSet.has(child);
    const containsAnyGroup = !isDirectGroup && groupElList.some((g) => child.contains(g));

    if (isDirectGroup) {
      visibleChildCount += 1;
      continue;
    }

    if (containsAnyGroup) {
      visibleChildCount += 1;
      // 包装容器（如右簇外框）内部可能包含 model/sys 组及分隔线：仅累计容器自身内边距、内部真实 gap 与非组兄弟宽度
      const subPadX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const subGap = parseFloat(cs.columnGap || cs.gap) || 0;
      let subVisible = 0;
      let subNonGroup = 0;
      for (const sub of child.children || []) {
        const subCs = getComputedStyle(sub);
        if (!isFlowVisibleElement(sub, subCs)) continue;
        if (groupElSet.has(sub) || groupElList.some((g) => sub.contains(g))) {
          subVisible += 1;
        } else {
          const w = Math.ceil(Math.max(sub.offsetWidth || 0, sub.scrollWidth || 0));
          if (w > 0) {
            subVisible += 1;
            subNonGroup += w;
          }
        }
      }
      extraContainerOverhead += subPadX + subNonGroup + (subVisible > 1 ? subGap * (subVisible - 1) : 0);
      continue;
    }

    // 非组直系可见子节点：区分单窗格融合会话槽、弹性拖动空白区与固定占位控件
    if (typeof child.getAttribute === 'function' && child.getAttribute('data-testid') === 'topbar-session-slot') {
      if (child.childElementCount > 0) {
        // r395: 单向固定预算 TOPBAR_SESSION_SLOT_BUDGET_PX (480)，使窗口变窄时主顶栏右侧全局按钮优先退化让位，
        // 且不读受内部退化影响的实时宽度，消除与 SessionDetail 之间的双 ResizeObserver 震荡环。
        const slotBudget = TOPBAR_SESSION_SLOT_BUDGET_PX;
        if (slotBudget > 0) {
          visibleChildCount += 1;
          nonGroupWidth += slotBudget;
        }
      }
      continue;
    }

    const flexGrow = parseFloat(cs.flexGrow) || 0;
    const isDragSpacer = (typeof child.hasAttribute === 'function' && child.hasAttribute('data-tauri-drag-region') && flexGrow > 0)
      || (flexGrow > 0 && child.childElementCount === 0 && !(child.textContent || '').trim());
    if (isDragSpacer) {
      visibleChildCount += 1;
      const minW = parseFloat(cs.minWidth) || 0;
      if (minW > dragRegionMinWidth) dragRegionMinWidth = minW;
      continue;
    }

    const w = Math.ceil(Math.max(child.offsetWidth || 0, child.scrollWidth || 0));
    if (w > 0) {
      visibleChildCount += 1;
      nonGroupWidth += w;
    }
  }

  return {
    paddingLeft,
    paddingRight,
    columnGap,
    visibleChildCount,
    nonGroupWidth,
    extraContainerOverhead,
    dragRegionMinWidth,
  };
}

/**
 * 顶栏三组（左 / 模型 / 系统）协同原子退化 Hook。
 *
 * 同一行内三组共享 `<header>` 宽度，窄屏时按固定优先级依次整组退化：
 *   1. 系统组 (`sys`) 优先退化；
 *   2. 仍放不下 → 左侧组 (`left`) 退化；
 *   3. 仍放不下 → 模型组 (`model`) 退化。
 *
 * 性能与防震荡要点（r275）：
 * - 三组的展开自然宽 / 纯图标宽与非组固定占位缓存在 `widthsRef`，仅首次挂载或 `deps` 变更时重测；
 * - 纯 resize 回调经 `requestAnimationFrame` 合帧并直接读缓存评估，消除 resize 期同步回流与 WKWebView `1.45` zoom 震荡。
 */
export function useAtomicTopbarGroups(headerRef, groupRefs, deps = [], options = {}) {
  const { hysteresis = 12, minDragReservePx = MIN_TOPBAR_DRAG_RESERVE_PX, measureKey = '' } = options;
  const [state, setState] = useState({ left: false, model: false, sys: false });
  const stateRef = useRef(state);
  const widthsRef = useRef({
    measured: false,
    text: { left: 0, model: 0, sys: 0 },
    icon: { left: 0, model: 0, sys: 0 },
    layoutMetrics: {
      columnGap: 0,
      visibleChildCount: 0,
      nonGroupWidth: 0,
      extraContainerOverhead: 0,
      dragRegionMinWidth: 0,
    },
  });
  stateRef.current = state;
  // r388: 上一次 measureAll 时的宽度相关文本签名（三组 textContent）；deps 变化但签名未变时复用自然宽缓存。
  const lastMeasureSigRef = useRef('');

  useLayoutEffect(() => {
    const header = headerRef?.current;
    const leftEl = groupRefs?.left?.current || null;
    const modelEl = groupRefs?.model?.current;
    const sysEl = groupRefs?.sys?.current;
    if (!header || !modelEl || !sysEl) return undefined;

    const hasLeft = Boolean(leftEl);
    const els = { left: leftEl, model: modelEl, sys: sysEl };
    const activeKeys = hasLeft ? ['left', 'model', 'sys'] : ['model', 'sys'];
    const groupElSet = new Set(hasLeft ? [leftEl, modelEl, sysEl] : [modelEl, sysEl]);
    let measuring = false;
    let rafId = 0;

    // 左侧工作区组卸载（如首页切单窗格会话态）时同步清除旧 left 退化状态，避免残留污染
    if (!hasLeft && stateRef.current.left) {
      const cleared = { ...stateRef.current, left: false };
      stateRef.current = cleared;
      setState(cleared);
    }

    const measureAll = () => {
      measuring = true;
      const saved = {
        left: hasLeft ? leftEl.classList.contains('group-icon-only') : false,
        model: modelEl.classList.contains('group-icon-only'),
        sys: sysEl.classList.contains('group-icon-only'),
      };
      const savedFlexShrink = {
        left: hasLeft ? leftEl.style.flexShrink : '',
        model: modelEl.style.flexShrink,
        sys: sysEl.style.flexShrink,
      };
      // 测量未压缩自然宽时临时禁止收缩，避免在窄窗挂载时量出被压扁的宽度导致少退化溢出
      for (const k of activeKeys) els[k].style.flexShrink = '0';
      // 1) 图文态宽度
      for (const k of activeKeys) els[k].classList.remove('group-icon-only');
      const text = {
        left: hasLeft ? Math.ceil(leftEl.scrollWidth) : 0,
        model: Math.ceil(modelEl.scrollWidth),
        sys: Math.ceil(sysEl.scrollWidth),
      };
      // 2) 纯图标态宽度
      for (const k of activeKeys) els[k].classList.add('group-icon-only');
      const icon = {
        left: hasLeft ? Math.ceil(leftEl.scrollWidth) : 0,
        model: Math.ceil(modelEl.scrollWidth),
        sys: Math.ceil(sysEl.scrollWidth),
      };
      // 3) 同帧恢复，不触发中间绘制
      for (const k of activeKeys) {
        els[k].classList.toggle('group-icon-only', saved[k]);
        els[k].style.flexShrink = savedFlexShrink[k];
      }
      // 4) 测量非组直系可见子节点占位与真实 gap（基于 DOM 结构，deps 变时刷新）
      const layoutMetrics = measureHeaderLayoutMetrics(header, groupElSet);
      measuring = false;
      widthsRef.current = { measured: true, text, icon, layoutMetrics };
    };

    const evaluateFromCache = () => {
      if (measuring) return;
      const clientW = header.clientWidth;
      if (clientW <= 0) return;
      if (!widthsRef.current.measured) {
        measureAll();
      } else {
        const curState = stateRef.current;
        const canDegradeFurther = hasLeft
          ? !(curState.left && curState.model && curState.sys)
          : !(curState.model && curState.sys);
        if (canDegradeFurther && header.scrollWidth > clientW + 1) {
          // 异步子元素（如 ModelSelector / TopbarHitRate / 字体加载）撑宽导致真实溢出时，
          // 仅刷新一次自然宽缓存并立刻触发更深一档退化，正常无溢出 resize 零重测。
          measureAll();
        }
      }
      const headerCs = getComputedStyle(header);
      const paddingLeft = parseFloat(headerCs.paddingLeft) || 0;
      const paddingRight = parseFloat(headerCs.paddingRight) || 0;
      const columnGap = parseFloat(headerCs.columnGap || headerCs.gap) || widthsRef.current.layoutMetrics.columnGap;
      const { visibleChildCount, nonGroupWidth, extraContainerOverhead, dragRegionMinWidth } = widthsRef.current.layoutMetrics;

      const availWidth = computeTopbarAvailableWidth({
        headerClientWidth: clientW,
        paddingLeft,
        paddingRight,
        columnGap,
        visibleChildCount,
        nonGroupWidth,
        extraContainerOverhead,
        minDragReservePx,
        dragRegionMinWidth,
      });
      if (availWidth <= 0) return;

      const cur = stateRef.current;
      const rawNext = computeAtomicTopbarState({
        availWidth,
        widths: widthsRef.current,
        prevState: cur,
        hysteresis,
      });
      const next = hasLeft ? rawNext : { ...rawNext, left: false };

      if (next.sys !== cur.sys || next.left !== cur.left || next.model !== cur.model) {
        stateRef.current = next;
        setState(next);
      }
    };

    // r388: 只有宽度相关文本签名变化（或首次挂载）才重测自然宽；deps 变更但文本未变时复用缓存，
    // 避免切换聚焦等无关重渲触发 measureAll 的多次 scrollWidth 布局读取。
    const sig = `${measureKey}\u0001${activeKeys.map((k) => `${k}:${String(els[k].textContent ?? '').replace(/\s+/g, ' ').trim()}`).join('|')}`;
    if (!widthsRef.current.measured || sig !== lastMeasureSigRef.current) {
      lastMeasureSigRef.current = sig;
      measureAll();
    }
    evaluateFromCache();

    // 纯 resize 仅合帧读缓存评估，严禁在 resize 回调中切换 DOM 类重测导致回流震荡；拖拽期间跳过，松手后补量
    const onResizeEnd = () => evaluateFromCache();
    const ro = new ResizeObserver(() => {
      if (typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-cgui-resizing')) return;
        evaluateFromCache();
      });
    });
    ro.observe(header);
    window.addEventListener('cgui:resize-end', onResizeEnd);
    return () => {
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', onResizeEnd);
      if (rafId) cancelAnimationFrame(rafId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hysteresis, minDragReservePx, ...deps]);

  return state;
}
