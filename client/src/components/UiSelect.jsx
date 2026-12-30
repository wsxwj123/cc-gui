// 全站统一下拉选择控件（零 store 依赖，纯 Node SSR 零副作用）。
// 完整实现 ARIA combobox / listbox 契约、单选项禁用、分组、祖先 <fieldset disabled> 实时监听、
// 键盘导航与 500ms Typeahead（同字符循环 + 异字符拼接）、IME 组字守卫及 Portal 冒泡隔离。
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AnchoredPopover } from './AnchoredPopover.jsx';
import { Check, ChevronDown } from './Icon.jsx';
import { isImeReactKeydown } from '../utils/imeGuard.js';
import {
  computeOptionsFingerprint,
  findFirstEnabledIndex,
  findLastEnabledIndex,
  isSameSelectValue,
  normalizeSelectOptions,
  resolveDisplayText,
  resolveInitialActiveIndex,
  resolveSyncedActiveIndex,
  resolveTypeaheadMatch,
  stepActiveIndex,
} from '../utils/uiSelect.js';

const TYPEAHEAD_RESET_MS = 500;
const DEFAULT_MAX_MENU_HEIGHT = 280;

const SIZE_CLASSES = {
  md: 'min-h-[34px] px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] rounded-md',
  sm: 'min-h-[26px] px-2 py-0.5 text-[length:var(--fs-meta)] leading-[1.2] rounded-md',
};

const consumeKey = (e) => {
  e.preventDefault();
  e.stopPropagation();
  e.nativeEvent?.stopPropagation?.();
};

const stopPortalPropagation = (e) => {
  e.stopPropagation();
};

const preventBlurMouseDown = (e) => {
  e.preventDefault();
};

export function UiSelect({
  options = [],
  value = '',
  onChange,
  placeholder = '',
  size = 'md',
  disabled = false,
  id,
  name,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  title,
  'data-testid': testId,
  className = '',
  onFocus,
  onOpenChange,
  emptyText = '暂无可用选项',
}) {
  const baseId = useId();
  const triggerId = id ?? `${baseId}-trigger`;
  const listboxId = `${baseId}-listbox`;

  const triggerRef = useRef(null);
  const optionRefs = useRef([]);
  const openRef = useRef(false);
  const activeValueRef = useRef(null);
  const prevFingerprintRef = useRef('');
  const typeaheadQueryRef = useRef('');
  const typeaheadTimerRef = useRef(0);
  const lastMousePosRef = useRef(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [highlightSource, setHighlightSource] = useState('open');

  openRef.current = open;

  const { groups, flat } = useMemo(() => normalizeSelectOptions(options), [options]);
  const fingerprint = useMemo(() => computeOptionsFingerprint(flat), [flat]);
  const display = useMemo(
    () => resolveDisplayText({ flatOptions: flat, value, placeholder }),
    [flat, value, placeholder],
  );

  const clearTypeahead = useCallback(() => {
    typeaheadQueryRef.current = '';
    if (typeaheadTimerRef.current) {
      clearTimeout(typeaheadTimerRef.current);
      typeaheadTimerRef.current = 0;
    }
  }, []);

  useEffect(() => () => clearTypeahead(), [clearTypeahead]);

  const isEffectivelyDisabled = useCallback(
    () => Boolean(disabled || triggerRef.current?.matches?.(':disabled')),
    [disabled],
  );

  const openMenu = useCallback(() => {
    if (isEffectivelyDisabled() || openRef.current) return;
    clearTypeahead();
    lastMousePosRef.current = null;
    const initIdx = resolveInitialActiveIndex(flat, value);
    activeValueRef.current = initIdx >= 0 ? flat[initIdx].strValue : null;
    prevFingerprintRef.current = fingerprint;
    optionRefs.current.length = flat.length;
    openRef.current = true;
    setActiveIdx(initIdx);
    setHighlightSource('open');
    setOpen(true);
    onOpenChangeRef.current?.(true);
  }, [isEffectivelyDisabled, clearTypeahead, flat, value, fingerprint]);

  const closeMenu = useCallback((reason = 'outside') => {
    clearTypeahead();
    lastMousePosRef.current = null;
    activeValueRef.current = null;
    prevFingerprintRef.current = '';
    const wasOpen = openRef.current;
    openRef.current = false;
    setOpen(false);
    setActiveIdx(-1);
    // 仅在显式交互退场时同步归还焦点至触发框（早于 onChange），外点/Tab/滚动/禁用不抢焦。
    if (reason === 'escape' || reason === 'select' || reason === 'toggle') {
      triggerRef.current?.focus?.({ preventScroll: true });
    }
    if (wasOpen) onOpenChangeRef.current?.(false);
  }, [clearTypeahead]);

  // 动态禁用自动关闭 + 仅在展开期监听所有祖先 <fieldset> 的 disabled 属性变更（零 store 依赖）。
  useEffect(() => {
    if (!open) return undefined;
    if (isEffectivelyDisabled()) {
      closeMenu('disabled');
      return undefined;
    }
    if (typeof MutationObserver === 'undefined' || !triggerRef.current) return undefined;
    const fieldsets = [];
    let cur = triggerRef.current.parentElement;
    while (cur) {
      if (cur.tagName === 'FIELDSET') fieldsets.push(cur);
      cur = cur.parentElement;
    }
    if (fieldsets.length === 0) return undefined;
    const mo = new MutationObserver(() => {
      if (isEffectivelyDisabled()) closeMenu('disabled');
    });
    for (const fs of fieldsets) {
      mo.observe(fs, { attributes: true, attributeFilter: ['disabled'] });
    }
    return () => mo.disconnect();
  }, [open, disabled, isEffectivelyDisabled, closeMenu]);

  // 展开态动态 options 同步：仅指纹真正变化时按「activeValue > value > 首个可用项 > -1」重算。
  useEffect(() => {
    if (!open) return;
    if (fingerprint === prevFingerprintRef.current) return;
    prevFingerprintRef.current = fingerprint;
    optionRefs.current.length = flat.length;
    const nextIdx = resolveSyncedActiveIndex(flat, { activeValue: activeValueRef.current, value });
    activeValueRef.current = nextIdx >= 0 ? flat[nextIdx].strValue : null;
    setActiveIdx(nextIdx);
  }, [open, fingerprint, flat, value]);

  // 仅非鼠标来源的高亮变更滚入视野，避免鼠标滑过导致列表跳动。
  useEffect(() => {
    if (!open || activeIdx < 0 || highlightSource === 'mouse') return;
    optionRefs.current[activeIdx]?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeIdx, highlightSource]);

  const handlePopoverVisible = useCallback(() => {
    if (activeIdx >= 0 && highlightSource !== 'mouse') {
      optionRefs.current[activeIdx]?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [activeIdx, highlightSource]);

  const commitSelect = useCallback((opt) => {
    if (isEffectivelyDisabled() || !opt || opt.disabled) return;
    if (isSameSelectValue(opt.value, value)) {
      closeMenu('select');
      return;
    }
    closeMenu('select');
    onChange?.(opt.value);
  }, [isEffectivelyDisabled, value, closeMenu, onChange]);

  const handleTriggerClick = () => {
    if (isEffectivelyDisabled()) return;
    if (openRef.current) {
      closeMenu('toggle');
      return;
    }
    triggerRef.current?.focus?.({ preventScroll: true });
    openMenu();
  };

  const handleKeyDown = (e) => {
    if (isImeReactKeydown(e)) return;
    if (isEffectivelyDisabled()) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const key = e.key;
    if (!openRef.current) {
      if (key === 'Enter' || key === ' ') {
        consumeKey(e);
        if (e.repeat) return;
        openMenu();
        return;
      }
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        consumeKey(e);
        openMenu();
        return;
      }
      return;
    }

    if (key === 'Escape') {
      consumeKey(e);
      if (e.repeat) return;
      closeMenu('escape');
      return;
    }
    if (key === 'Tab') {
      closeMenu('tab');
      return;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      consumeKey(e);
      clearTypeahead();
      const nextIdx = stepActiveIndex(flat, activeIdx, key === 'ArrowDown' ? 1 : -1);
      if (nextIdx >= 0) {
        activeValueRef.current = flat[nextIdx].strValue;
        setHighlightSource('keyboard');
        setActiveIdx(nextIdx);
      }
      return;
    }
    if (key === 'Home' || key === 'End') {
      consumeKey(e);
      clearTypeahead();
      const nextIdx = key === 'Home' ? findFirstEnabledIndex(flat) : findLastEnabledIndex(flat);
      if (nextIdx >= 0) {
        activeValueRef.current = flat[nextIdx].strValue;
        setHighlightSource('keyboard');
        setActiveIdx(nextIdx);
      }
      return;
    }
    if (key === 'Enter') {
      consumeKey(e);
      if (e.repeat) return;
      if (activeIdx >= 0 && flat[activeIdx] && !flat[activeIdx].disabled) {
        commitSelect(flat[activeIdx]);
      }
      return;
    }
    if (key === ' ') {
      consumeKey(e);
      if (typeaheadQueryRef.current) {
        if (e.repeat) return;
        const res = resolveTypeaheadMatch(flat, {
          prevQuery: typeaheadQueryRef.current,
          key: ' ',
          activeIndex: activeIdx,
        });
        if (res) {
          typeaheadQueryRef.current = res.nextQuery;
          if (typeaheadTimerRef.current) clearTimeout(typeaheadTimerRef.current);
          typeaheadTimerRef.current = setTimeout(clearTypeahead, TYPEAHEAD_RESET_MS);
          if (res.matchIndex >= 0) {
            activeValueRef.current = flat[res.matchIndex].strValue;
            setHighlightSource('typeahead');
            setActiveIdx(res.matchIndex);
          }
        }
        return;
      }
      if (e.repeat) return;
      if (activeIdx >= 0 && flat[activeIdx] && !flat[activeIdx].disabled) {
        commitSelect(flat[activeIdx]);
      }
      return;
    }
    if (key.length === 1 && /\S/.test(key)) {
      consumeKey(e);
      const res = resolveTypeaheadMatch(flat, {
        prevQuery: typeaheadQueryRef.current,
        key,
        activeIndex: activeIdx,
      });
      if (res) {
        typeaheadQueryRef.current = res.nextQuery;
        if (typeaheadTimerRef.current) clearTimeout(typeaheadTimerRef.current);
        typeaheadTimerRef.current = setTimeout(clearTypeahead, TYPEAHEAD_RESET_MS);
        if (res.matchIndex >= 0) {
          activeValueRef.current = flat[res.matchIndex].strValue;
          setHighlightSource('typeahead');
          setActiveIdx(res.matchIndex);
        }
      }
    }
  };

  const renderOption = (item) => {
    const isSelected = isSameSelectValue(item.value, value);
    const isHighlighted = activeIdx === item.index && !item.disabled;
    const optId = `${listboxId}-opt-${item.index}`;
    return (
      <div
        key={`${item.index}-${item.strValue}`}
        ref={(node) => { optionRefs.current[item.index] = node; }}
        id={optId}
        role="option"
        aria-selected={isSelected}
        aria-disabled={item.disabled ? 'true' : undefined}
        data-value={item.strValue}
        data-highlighted={isHighlighted ? 'true' : undefined}
        onMouseDown={preventBlurMouseDown}
        onMouseMove={(e) => {
          if (item.disabled) return;
          const prev = lastMousePosRef.current;
          if (prev && prev.x === e.clientX && prev.y === e.clientY) return;
          lastMousePosRef.current = { x: e.clientX, y: e.clientY };
          if (activeIdx !== item.index) {
            activeValueRef.current = item.strValue;
            setHighlightSource('mouse');
            setActiveIdx(item.index);
          }
        }}
        onClick={() => {
          if (!item.disabled) commitSelect(item);
        }}
        className={item.disabled
          ? 'flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint opacity-50 cursor-not-allowed select-none'
          : 'cgui-cds-soft flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink cursor-pointer select-none'}
      >
        <span className="truncate flex-1 min-w-0">{item.label}</span>
        {isSelected && <Check size={14} className="text-[var(--cgui-brand)] shrink-0" aria-hidden="true" />}
      </div>
    );
  };

  const listboxAriaProps = ariaLabelledBy
    ? { 'aria-labelledby': ariaLabelledBy }
    : ariaLabel
      ? { 'aria-label': ariaLabel }
      : { 'aria-labelledby': triggerId };

  const sizeCls = SIZE_CLASSES[size] || SIZE_CLASSES.md;
  const strValue = String(value ?? '');

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        id={triggerId}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && activeIdx >= 0 ? `${listboxId}-opt-${activeIdx}` : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        disabled={disabled}
        title={title}
        data-testid={testId}
        data-value={strValue}
        data-cgui-select="1"
        onClick={handleTriggerClick}
        onKeyDown={handleKeyDown}
        onFocus={onFocus}
        className={`inline-flex items-center justify-between gap-1.5 min-w-0 bg-canvas-warm border border-canvas-deep text-ink font-body transition-colors hover:border-ink-faint/50 focus:outline-none focus:border-accent disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer select-none ${sizeCls} ${className}`}
      >
        <span className={`truncate flex-1 min-w-0 text-left ${display.isPlaceholder ? 'text-ink-faint' : ''}`}>
          {display.text}
        </span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          style={open ? { transform: 'rotate(180deg)' } : undefined}
          className="shrink-0 text-ink-faint"
        />
      </button>
      {name ? <input type="hidden" name={name} value={strValue} disabled={disabled} /> : null}
      {open && (
        <AnchoredPopover
          anchorRef={triggerRef}
          open={open}
          onRequestClose={closeMenu}
          onVisible={handlePopoverVisible}
          drop="down"
          align="left"
          gap={4}
          matchAnchorWidth
          maxMenuHeight={DEFAULT_MAX_MENU_HEIGHT}
          repositionOnScroll
          recalcKey={fingerprint}
          role="listbox"
          id={listboxId}
          data-cgui-select-listbox="1"
          surfaceClassName="glass-popover cgui-pop-surface"
          className="p-1 text-ink font-body"
          onClick={stopPortalPropagation}
          onMouseDown={stopPortalPropagation}
          onPointerDown={stopPortalPropagation}
          {...listboxAriaProps}
        >
          {flat.length === 0 ? (
            <div
              onMouseDown={preventBlurMouseDown}
              className="px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint text-center select-none"
            >
              {emptyText}
            </div>
          ) : (
            groups.map((entry, gIdx) => {
              if (entry.type === 'item') return renderOption(entry.item);
              const groupLabelId = `${listboxId}-grp-${gIdx}`;
              return (
                <div key={groupLabelId} role="group" aria-labelledby={groupLabelId} className={gIdx > 0 ? 'mt-1 pt-1 border-t border-canvas-deep/50' : ''}>
                  <div
                    id={groupLabelId}
                    onMouseDown={preventBlurMouseDown}
                    className="px-2.5 pt-1 pb-1 text-[length:var(--fs-meta)] leading-[1.2] font-medium text-ink-faint select-none"
                  >
                    {entry.label}
                  </div>
                  {entry.items.map(renderOption)}
                </div>
              );
            })
          )}
        </AnchoredPopover>
      )}
    </>
  );
}

export default UiSelect;
