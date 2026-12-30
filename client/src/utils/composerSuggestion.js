// r363 M1: 输入框预测建议空框 Tab 接纳与 Esc 忽略纯函数守卫（零 React/DOM 依赖，便于单测）。
import { isImeReactKeydown } from './imeGuard.js';

/**
 * 判定当前 keydown 是否应由空输入框单次 Tab 接纳底部预测建议（不自动发送）。
 */
export function canAcceptSuggestionOnTab({
  e,
  text = '',
  suggestion = '',
  isStreaming = false,
  rcLocked = false,
  disabled = false,
  showCommands = false,
  atOpen = false,
  historyCursor = -1,
} = {}) {
  if (!e || isImeReactKeydown(e)) return false;
  if (e.repeat) return false;
  if (e.key !== 'Tab') return false;
  if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
  if (showCommands || atOpen) return false;
  if (typeof historyCursor === 'number' && historyCursor >= 0) return false;
  if (isStreaming || rcLocked || disabled) return false;
  if (text !== '') return false;
  if (typeof suggestion !== 'string' || suggestion.trim().length === 0) return false;
  return true;
}

/**
 * 判定当前 keydown 是否应由空输入框 Esc 忽略关闭预测建议胶囊（不误触发全局停止）。
 */
export function canDismissSuggestionOnEsc({
  e,
  text = '',
  suggestion = '',
  isStreaming = false,
  rcLocked = false,
  disabled = false,
  showCommands = false,
  atOpen = false,
  editingResend = false,
} = {}) {
  if (!e || isImeReactKeydown(e)) return false;
  if (e.key !== 'Escape') return false;
  if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
  if (showCommands || atOpen || editingResend) return false;
  if (isStreaming || rcLocked || disabled) return false;
  if (text !== '') return false;
  if (typeof suggestion !== 'string' || suggestion.trim().length === 0) return false;
  return true;
}
