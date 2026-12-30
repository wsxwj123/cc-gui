// 共享自定义下拉控件黑盒辅助（纯 ARIA 接口，兼容过渡期原生 <select>）
// 定位 id / data-value 时统一转义 "\" 与 "\"" 或在 DOM 内直接比对 getAttribute，兼容 Windows 路径值。

export const UI_SELECT_SELECTOR = 'select, [role="combobox"]';

/** 转义 CSS 属性选择器引号值中的反斜杠与双引号 */
export function escapeCssAttrValue(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export async function isNativeSelect(control) {
  return control.evaluate((el) => el.tagName === 'SELECT');
}

export async function isUiSelectOpen(control) {
  if (await isNativeSelect(control)) return false;
  return control.evaluate((el) => el.getAttribute('aria-expanded') === 'true');
}

/** 获取触发框通过 aria-controls 关联的 role="listbox" 定位器（绝不裸拼未转义选择器） */
export async function getUiSelectListbox(page, control) {
  const controlsId = await control.getAttribute('aria-controls');
  if (controlsId) {
    const byId = page.locator(`[id="${escapeCssAttrValue(controlsId)}"]`);
    if (await byId.count() > 0) return byId.first();
  }
  return page.locator('[role="listbox"]:visible').last();
}

export async function openUiSelect(page, control) {
  if (await isNativeSelect(control)) return control;
  if (!(await isUiSelectOpen(control))) {
    await control.scrollIntoViewIfNeeded().catch(() => {});
    await control.click();
  }
  const listbox = await getUiSelectListbox(page, control);
  await listbox.waitFor({ state: 'visible', timeout: 8_000 });
  return listbox;
}

export async function closeUiSelect(page, control) {
  if (await isNativeSelect(control)) return;
  if (!(await isUiSelectOpen(control))) return;
  await page.keyboard.press('Escape');
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (!(await isUiSelectOpen(control))) return;
    await page.waitForTimeout(40);
  }
}

export async function readUiSelectValue(control) {
  return control.evaluate((el) => {
    if (el.tagName === 'SELECT') return el.value;
    const dv = el.getAttribute('data-value');
    if (dv !== null) return dv;
    const v = el.getAttribute('value');
    if (v !== null) return v;
    const picked = el.querySelector('[aria-selected="true"], [aria-checked="true"], [data-selected="true"]');
    return picked ? (picked.getAttribute('data-value') ?? picked.textContent?.trim() ?? '') : '';
  });
}

export async function readUiSelectText(control) {
  return control.evaluate((el) => {
    if (el.tagName === 'SELECT') {
      const opt = el.options[el.selectedIndex];
      return opt ? (opt.textContent || '').trim() : '';
    }
    const picked = el.querySelector('[data-select-label], [aria-selected="true"], [aria-checked="true"], [data-selected="true"]');
    return ((picked && picked.textContent) || el.innerText || el.textContent || '').trim();
  });
}

/**
 * 读取下拉控件全部选项。
 * 自定义下拉展开读取完毕后默认按 Escape 收起，不留浮层。
 */
export async function readUiSelectOptions(page, control, { keepOpen = false } = {}) {
  if (await isNativeSelect(control)) {
    return control.evaluate((el) => [...el.options].map((o) => ({
      value: o.value,
      text: (o.textContent || '').trim(),
      label: (o.label || o.textContent || '').trim(),
      disabled: !!o.disabled,
      selected: !!o.selected,
      group: o.parentElement?.tagName === 'OPTGROUP' ? (o.parentElement.label || '') : null,
    })));
  }

  const wasOpen = await isUiSelectOpen(control);
  const listbox = await openUiSelect(page, control);
  try {
    return await listbox.evaluate((lb) => [...lb.querySelectorAll('[role="option"]')].map((o) => {
      const grp = o.closest('[role="group"]');
      const grpLabelId = grp?.getAttribute('aria-labelledby');
      const grpLabelEl = grpLabelId ? document.getElementById(grpLabelId) : null;
      const group = grp
        ? (grp.getAttribute('aria-label') || grpLabelEl?.textContent?.trim() || null)
        : null;
      const rawValue = o.getAttribute('data-value');
      const attrValue = o.getAttribute('value');
      const text = (o.innerText || o.textContent || '').trim();
      return {
        value: rawValue !== null ? rawValue : (attrValue !== null ? attrValue : text),
        text,
        label: (o.getAttribute('aria-label') || text).trim(),
        disabled: o.getAttribute('aria-disabled') === 'true' || o.hasAttribute('disabled'),
        selected: o.getAttribute('aria-selected') === 'true',
        group,
      };
    }));
  } finally {
    if (!wasOpen && !keepOpen) {
      await closeUiSelect(page, control);
    }
  }
}

function normalizeMatcher(target) {
  if (target !== null && typeof target === 'object' && !(target instanceof RegExp)) {
    if ('value' in target && target.value !== undefined) {
      return { mode: 'value', want: String(target.value) };
    }
    if ('label' in target && target.label !== undefined) {
      return { mode: 'label', want: target.label };
    }
  }
  if (target instanceof RegExp) {
    return { mode: 'label', want: target };
  }
  return { mode: 'value-or-label', want: String(target ?? '') };
}

function matchOption(opt, matcher) {
  if (matcher.mode === 'value') return opt.value === matcher.want;
  if (matcher.mode === 'label') {
    return matcher.want instanceof RegExp
      ? (matcher.want.test(opt.text) || matcher.want.test(opt.label))
      : (opt.text === matcher.want || opt.label === matcher.want);
  }
  return opt.value === matcher.want || opt.text === matcher.want || opt.label === matcher.want;
}

/**
 * 选中下拉选项。
 * target 支持：
 * - 字符串：优先按 value 精确匹配，其次按可见文本匹配
 * - { value: string }
 * - { label: string | RegExp }
 * - RegExp：按文本匹配
 */
export async function selectUiOption(page, control, target, { keepOpen = false, allowDisabled = false } = {}) {
  const matcher = normalizeMatcher(target);

  if (await isNativeSelect(control)) {
    if (matcher.mode === 'value') {
      await control.selectOption({ value: matcher.want });
      return;
    }
    if (matcher.mode === 'label') {
      await control.selectOption({ label: matcher.want });
      return;
    }
    const opts = await control.evaluate((el) => [...el.options].map((o) => ({ value: o.value, text: (o.textContent || '').trim() })));
    const byVal = opts.find((o) => o.value === matcher.want);
    if (byVal) {
      await control.selectOption({ value: byVal.value });
    } else {
      await control.selectOption({ label: matcher.want });
    }
    return;
  }

  const listbox = await openUiSelect(page, control);
  const optInfos = await listbox.evaluate((lb) => [...lb.querySelectorAll('[role="option"]')].map((o, idx) => {
    const rawValue = o.getAttribute('data-value');
    const attrValue = o.getAttribute('value');
    const text = (o.innerText || o.textContent || '').trim();
    return {
      idx,
      value: rawValue !== null ? rawValue : (attrValue !== null ? attrValue : text),
      text,
      label: (o.getAttribute('aria-label') || text).trim(),
      disabled: o.getAttribute('aria-disabled') === 'true' || o.hasAttribute('disabled'),
    };
  }));

  let picked = null;
  if (matcher.mode === 'value-or-label') {
    picked = optInfos.find((o) => o.value === matcher.want)
      || optInfos.find((o) => o.text === matcher.want || o.label === matcher.want);
  } else {
    picked = optInfos.find((o) => matchOption(o, matcher));
  }

  if (!picked) {
    if (!keepOpen) await closeUiSelect(page, control);
    throw new Error(`selectUiOption: 未找到匹配选项 ${JSON.stringify(matcher.want)}，可选列表：${JSON.stringify(optInfos.map((o) => ({ value: o.value, text: o.text })))}`);
  }
  if (picked.disabled && !allowDisabled) {
    if (!keepOpen) await closeUiSelect(page, control);
    throw new Error(`selectUiOption: 目标选项已禁用 ${JSON.stringify(picked)}`);
  }

  const optLoc = listbox.locator('[role="option"]').nth(picked.idx);
  await optLoc.scrollIntoViewIfNeeded().catch(() => {});
  await optLoc.click({ force: allowDisabled && picked.disabled });

  if (!keepOpen && !picked.disabled) {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      if (!(await isUiSelectOpen(control).catch(() => false))) break;
      await page.waitForTimeout(30);
    }
  }
}

/**
 * 在指定容器 scope 内按选项匹配条件查找下拉控件（兼容原生 <select> 与自定义 role="combobox"）。
 * 探测自定义下拉后自动按 Escape 收起浮层。
 */
export async function findUiSelectByOption(page, scope, optionMatcher) {
  const matcher = typeof optionMatcher === 'function'
    ? optionMatcher
    : (opt) => matchOption(opt, normalizeMatcher(optionMatcher));

  const candidates = scope.locator(UI_SELECT_SELECTOR);
  const count = await candidates.count();
  for (let i = 0; i < count; i += 1) {
    const ctrl = candidates.nth(i);
    if (!(await ctrl.isVisible().catch(() => false))) continue;
    const opts = await readUiSelectOptions(page, ctrl).catch(() => []);
    if (opts.some(matcher)) return ctrl;
  }
  return null;
}

/** 扫描指定容器内所有可见的原生 <select> 数量（排除独立生成式表单扩展块） */
export async function countVisibleNativeSelects(page, rootSelector = 'body') {
  return page.evaluate((sel) => {
    const root = document.querySelector(sel) || document.body;
    return [...root.querySelectorAll('select')].filter((el) => {
      if (el.closest('[data-genui-root], [data-testid="genui-form"], .genui-sandbox, iframe')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).length;
  }, rootSelector);
}
