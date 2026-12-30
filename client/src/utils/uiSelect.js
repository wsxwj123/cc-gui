// 全站统一下拉控件（UiSelect）纯状态机与选项处理工具（零 React / DOM / store 依赖，纯 Node 可测）。

/** 判断受控值是否为非空有效值（显式保护数值 0 / false，避免被误判为空态） */
export function isNonEmptySelectValue(value) {
  return value !== undefined && value !== null && String(value) !== '';
}

/** 归一化值比对（统一按字符串语义比较，null/undefined 归一为空串） */
export function isSameSelectValue(a, b) {
  return String(a ?? '') === String(b ?? '');
}

/**
 * 为环境变量枚举下拉构建归一化 value 与 options：
 * - 将 null / undefined 统一归一为空串，绝不产生字面量 "null" / "undefined"；
 * - 若当前值不在预设列表中，将其并入首位保留展示，空串展示清晰占位文案。
 */
export function buildEnvSelectOptions(presetOptions, rawValue, emptyLabel = '（未设置）') {
  const presets = Array.isArray(presetOptions) ? presetOptions.map((o) => String(o)) : [];
  const curVal = rawValue == null ? '' : String(rawValue);
  const merged = presets.includes(curVal) ? presets : [curVal, ...presets];
  return {
    value: curVal,
    options: merged.map((opt) => ({
      value: opt,
      label: opt === '' ? emptyLabel : opt,
    })),
  };
}

/**
 * 拍平扁平或分组选项列表，输出结构化分组列表与扁平索引数组。
 * 支持：{ value, label, disabled? } 与 { label, options: [...] }（允许混排）。
 */
export function normalizeSelectOptions(options) {
  const flat = [];
  const groups = [];
  if (!Array.isArray(options)) return { groups, flat };

  const pushItem = (opt, groupLabel) => {
    if (!opt || typeof opt !== 'object') return null;
    const rawVal = opt.value ?? '';
    const item = {
      value: rawVal,
      strValue: String(rawVal),
      label: opt.label !== undefined && opt.label !== null ? String(opt.label) : String(rawVal),
      disabled: Boolean(opt.disabled),
      index: flat.length,
      groupLabel,
    };
    flat.push(item);
    return item;
  };

  for (const entry of options) {
    if (!entry || typeof entry !== 'object') continue;
    if (Array.isArray(entry.options)) {
      const groupLabel = entry.label !== undefined && entry.label !== null ? String(entry.label) : '';
      const items = [];
      for (const child of entry.options) {
        const normalized = pushItem(child, groupLabel);
        if (normalized) items.push(normalized);
      }
      if (items.length > 0) {
        groups.push({ type: 'group', label: groupLabel, items });
      }
    } else {
      const normalized = pushItem(entry, null);
      if (normalized) {
        groups.push({ type: 'item', item: normalized });
      }
    }
  }

  return { groups, flat };
}

/** 计算扁平选项指纹（供展开态动态 options 同步去重，跳过无关内联数组重渲染） */
export function computeOptionsFingerprint(flatOptions) {
  if (!Array.isArray(flatOptions) || flatOptions.length === 0) return '';
  return flatOptions.map((o) => `${o.strValue}:${o.disabled ? 1 : 0}`).join('\0');
}

/** 按归一化字符串查找选项索引，未命中返回 -1 */
export function findOptionIndexByValue(flatOptions, value) {
  if (!Array.isArray(flatOptions) || flatOptions.length === 0) return -1;
  const target = String(value ?? '');
  return flatOptions.findIndex((o) => o.strValue === target);
}

/**
 * 解析触发框显示文本：
 * - 优先匹配显式选项（含空值匹配 { value: '' } 选项、历史值匹配 disabled 项、数值 0 匹配）；
 * - 未命中时，若为非空有效值则原样回退显示 String(value)；
 * - 否则展示 placeholder。
 */
export function resolveDisplayText({ flatOptions, value, placeholder = '' }) {
  const idx = findOptionIndexByValue(flatOptions, value);
  if (idx >= 0) {
    return {
      text: flatOptions[idx].label,
      isPlaceholder: false,
      matched: flatOptions[idx],
    };
  }
  if (isNonEmptySelectValue(value)) {
    return {
      text: String(value),
      isPlaceholder: false,
      matched: null,
    };
  }
  return {
    text: String(placeholder ?? ''),
    isPlaceholder: true,
    matched: null,
  };
}

/** 查找首个未禁用选项索引；全禁用或空列表返回 -1 */
export function findFirstEnabledIndex(flatOptions) {
  if (!Array.isArray(flatOptions)) return -1;
  return flatOptions.findIndex((o) => !o.disabled);
}

/** 查找末个未禁用选项索引；全禁用或空列表返回 -1 */
export function findLastEnabledIndex(flatOptions) {
  if (!Array.isArray(flatOptions)) return -1;
  for (let i = flatOptions.length - 1; i >= 0; i -= 1) {
    if (!flatOptions[i].disabled) return i;
  }
  return -1;
}

/** 首次展开初始化高亮游标：受控 value（存在且未禁用） > 首个可用项 > -1 */
export function resolveInitialActiveIndex(flatOptions, value) {
  const valIdx = findOptionIndexByValue(flatOptions, value);
  if (valIdx >= 0 && !flatOptions[valIdx].disabled) return valIdx;
  return findFirstEnabledIndex(flatOptions);
}

/** 展开态动态 options 指纹变化重算游标：activeValue（仍可用） > 受控 value（仍可用） > 首个可用项 > -1 */
export function resolveSyncedActiveIndex(flatOptions, { activeValue = null, value = '' } = {}) {
  if (activeValue !== null && activeValue !== undefined) {
    const activeIdx = findOptionIndexByValue(flatOptions, activeValue);
    if (activeIdx >= 0 && !flatOptions[activeIdx].disabled) return activeIdx;
  }
  return resolveInitialActiveIndex(flatOptions, value);
}

/**
 * 方向键步进（direction = 1 向下 / -1 向上）：
 * 跳过禁用项，首末可用项钳位不回绕；全禁用或空列表返回 -1。
 */
export function stepActiveIndex(flatOptions, currentIndex, direction) {
  if (!Array.isArray(flatOptions) || flatOptions.length === 0) return -1;
  const first = findFirstEnabledIndex(flatOptions);
  if (first < 0) return -1;
  const dir = direction >= 0 ? 1 : -1;

  if (currentIndex < 0 || currentIndex >= flatOptions.length) {
    return dir > 0 ? first : findLastEnabledIndex(flatOptions);
  }

  for (let i = currentIndex + dir; i >= 0 && i < flatOptions.length; i += dir) {
    if (!flatOptions[i].disabled) return i;
  }

  if (!flatOptions[currentIndex].disabled) return currentIndex;
  return dir > 0 ? findLastEnabledIndex(flatOptions) : first;
}

/**
 * 展开态 Typeahead 前缀匹配：
 * - 空缓冲遇到 Space 返回 null（交上层作为确认选值）；
 * - 连续重复输入同一单字符（prevQuery.length === 1 && prevQuery === ch）按单字符从 activeIndex+1 环形循环跳转，缓冲保持单字符；
 * - 首次单字符从 activeIndex+1 环形查找首个以该字符开头的可用项；
 * - 切入不同字符（或非空缓冲拼入 Space）按多字符前缀从当前高亮起环形匹配首个可用项。
 */
export function resolveTypeaheadMatch(flatOptions, { prevQuery = '', key = '', activeIndex = -1 } = {}) {
  if (typeof key !== 'string' || key.length !== 1) return null;
  if (!prevQuery && !/\S/.test(key)) return null;
  if (!Array.isArray(flatOptions) || flatOptions.length === 0) {
    return { nextQuery: prevQuery, matchIndex: -1 };
  }

  const ch = key.toLowerCase();
  const prev = String(prevQuery || '').toLowerCase();
  const isRepeatSingle = prev.length === 1 && prev === ch;
  const nextQuery = isRepeatSingle ? ch : (prev + ch);
  const singleCharMode = nextQuery.length === 1;

  const len = flatOptions.length;
  const start = singleCharMode
    ? (activeIndex >= 0 ? (activeIndex + 1) % len : 0)
    : (activeIndex >= 0 ? activeIndex : 0);

  for (let offset = 0; offset < len; offset += 1) {
    const idx = (start + offset) % len;
    const item = flatOptions[idx];
    if (item.disabled) continue;
    if (item.label.trim().toLowerCase().startsWith(nextQuery)) {
      return { nextQuery, matchIndex: idx };
    }
  }

  return { nextQuery, matchIndex: -1 };
}
