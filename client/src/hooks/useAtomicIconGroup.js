import { useLayoutEffect, useRef, useState } from 'react';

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
    const ro = new ResizeObserver(() => evaluate(true));
    ro.observe(availEl);
    if (availEl !== groupEl) ro.observe(groupEl);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled, hysteresis, minTextWidth, reservePx, ...deps]);

  return iconOnly;
}

/**
 * 顶栏三组（左 / 模型 / 系统）协同原子退化 Hook。
 *
 * 同一行内三组共享 `<header>` 宽度，窄屏时按固定优先级依次整组退化：
 *   1. 系统组 (`sys`) 优先退化；
 *   2. 仍放不下 → 左侧组 (`left`) 退化；
 *   3. 仍放不下 → 模型组 (`model`) 退化。
 * 每级切换均带滞回缓冲区，杜绝窗口拖拽边界闪烁。
 */
export function useAtomicTopbarGroups(headerRef, groupRefs, deps = [], options = {}) {
  const { hysteresis = 12, gapBudget = 44 } = options;
  const [state, setState] = useState({ left: false, model: false, sys: false });
  const stateRef = useRef(state);
  const widthsRef = useRef({
    text: { left: 0, model: 0, sys: 0 },
    icon: { left: 0, model: 0, sys: 0 },
  });
  stateRef.current = state;

  useLayoutEffect(() => {
    const header = headerRef?.current;
    const leftEl = groupRefs?.left?.current;
    const modelEl = groupRefs?.model?.current;
    const sysEl = groupRefs?.sys?.current;
    if (!header || !leftEl || !modelEl || !sysEl) return undefined;

    const els = { left: leftEl, model: modelEl, sys: sysEl };
    let measuring = false;

    const measureAll = () => {
      measuring = true;
      const saved = {
        left: leftEl.classList.contains('group-icon-only'),
        model: modelEl.classList.contains('group-icon-only'),
        sys: sysEl.classList.contains('group-icon-only'),
      };
      // 1) 图文态宽度
      for (const k of ['left', 'model', 'sys']) els[k].classList.remove('group-icon-only');
      const text = {
        left: Math.ceil(leftEl.scrollWidth),
        model: Math.ceil(modelEl.scrollWidth),
        sys: Math.ceil(sysEl.scrollWidth),
      };
      // 2) 纯图标态宽度
      for (const k of ['left', 'model', 'sys']) els[k].classList.add('group-icon-only');
      const icon = {
        left: Math.ceil(leftEl.scrollWidth),
        model: Math.ceil(modelEl.scrollWidth),
        sys: Math.ceil(sysEl.scrollWidth),
      };
      // 3) 同帧恢复，不触发中间绘制
      for (const k of ['left', 'model', 'sys']) {
        els[k].classList.toggle('group-icon-only', saved[k]);
      }
      measuring = false;
      widthsRef.current = { text, icon };
    };

    const evaluate = () => {
      if (measuring) return;
      const avail = header.clientWidth - gapBudget;
      if (avail <= 0) return;
      measureAll();
      const { text, icon } = widthsRef.current;
      const cur = stateRef.current;

      // 阶梯 0: 全图文所需宽度
      const needAllText = text.left + text.model + text.sys;
      // 阶梯 1: 仅 sys 退化所需宽度
      const needSysIcon = text.left + text.model + icon.sys;
      // 阶梯 2: sys + left 退化所需宽度
      const needSysLeftIcon = icon.left + text.model + icon.sys;

      const sys = cur.sys ? avail < needAllText + hysteresis : avail < needAllText;
      const left = sys
        ? (cur.left ? avail < needSysIcon + hysteresis : avail < needSysIcon)
        : false;
      const model = left
        ? (cur.model ? avail < needSysLeftIcon + hysteresis : avail < needSysLeftIcon)
        : false;

      if (sys !== cur.sys || left !== cur.left || model !== cur.model) {
        const next = { left, model, sys };
        stateRef.current = next;
        setState(next);
      }
    };

    evaluate();
    const ro = new ResizeObserver(() => evaluate());
    ro.observe(header);
    ro.observe(leftEl);
    ro.observe(modelEl);
    ro.observe(sysEl);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hysteresis, gapBudget, ...deps]);

  return state;
}
