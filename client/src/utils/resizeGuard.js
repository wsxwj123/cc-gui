// r325: 第三方皮肤拖拽面板流畅根治协调器（3 层联合架构：ID 级置尾守卫 + 11 槽位 O(1) CSSOM 零 DOM 变异宽通道 + 异常全回收）
// 零 React 依赖，可独立在 Node 环境下单元测试。

export const LIVE_STYLE_ATTR = 'data-cgui-resize-live';
export const GUARD_STYLE_ATTR = 'data-cgui-resize-guard';
export const RESIZE_ATTR = 'data-cgui-resizing';
export const RESIZE_SELECTOR_PREFIX =
  ':root[data-cgui-resizing="1"]:not(#__cgui_never__):not(#__cgui_never__):not(#__cgui_never__)';

export const RESIZE_SLOTS = Object.freeze({
  SIDEBAR: 0,
  RIGHT_PANEL: 1,
  PANE_BASE: 2, // 2..7 对应 data-pane-index="0".."5"
  PANE_MAX_COUNT: 6,
  SINGLE_CHAT_MAX: 8,
  CHAT_WIDTH_BADGE: 9,
  CHAT_WIDTH_BADGE_AFTER: 10,
  SINGLE_CHAT_PANE_W: 11, // r325b: 常驻 CSSOM 槽位（无 data-cgui-resizing 前缀），唯一维护 --cgui-pane-w
});

export const PERSISTENT_SLOTS = Object.freeze(new Set([RESIZE_SLOTS.SINGLE_CHAT_PANE_W]));

export const LIVE_SLOT_SELECTORS = Object.freeze([
  `${RESIZE_SELECTOR_PREFIX} [data-cgui="sidebar"]`,
  `${RESIZE_SELECTOR_PREFIX} [data-testid="right-panel-shell"]`,
  `${RESIZE_SELECTOR_PREFIX} [data-cgui-pane-split] > [data-testid="pane"][data-pane-index="0"]`,
  `${RESIZE_SELECTOR_PREFIX} [data-cgui-pane-split] > [data-testid="pane"][data-pane-index="1"]`,
  `${RESIZE_SELECTOR_PREFIX} [data-cgui-pane-split] > [data-testid="pane"][data-pane-index="2"]`,
  `${RESIZE_SELECTOR_PREFIX} [data-cgui-pane-split] > [data-testid="pane"][data-pane-index="3"]`,
  `${RESIZE_SELECTOR_PREFIX} [data-cgui-pane-split] > [data-testid="pane"][data-pane-index="4"]`,
  `${RESIZE_SELECTOR_PREFIX} [data-cgui-pane-split] > [data-testid="pane"][data-pane-index="5"]`,
  `${RESIZE_SELECTOR_PREFIX} [data-cgui-single-chat="1"]`,
  `${RESIZE_SELECTOR_PREFIX} [data-cgui-single-chat="1"] [data-testid="chat-width-indicator"]`,
  `${RESIZE_SELECTOR_PREFIX} [data-cgui-single-chat="1"] [data-testid="chat-width-indicator"]::after`,
  ':root:not(#__cgui_never__) [data-cgui-single-chat="1"]',
]);

export function buildLiveSkeletonText() {
  return LIVE_SLOT_SELECTORS.map((sel) => `${sel} { }`).join('\n');
}

export function buildGuardStyleText(cursor = 'col-resize') {
  const safeCursor = typeof cursor === 'string' && /^[a-z-]+$/i.test(cursor.trim())
    ? cursor.trim()
    : 'col-resize';
  const G = RESIZE_SELECTOR_PREFIX;
  return [
    `${G} { --cgui-drag-cursor: ${safeCursor}; }`,
    `${G} *,`,
    `${G} *::before,`,
    `${G} *::after {`,
    '  transition: none !important;',
    '  transition-duration: 0s !important;',
    '  animation-play-state: paused !important;',
    '  -webkit-backdrop-filter: none !important;',
    '  backdrop-filter: none !important;',
    '}',
    `${G} *:not(.xterm):not(.xterm *):not([data-testid="artifacts-panel"] canvas):not([data-cgui="artifact-dock"] canvas),`,
    `${G} *::before,`,
    `${G} *::after {`,
    '  filter: none !important;',
    '}',
    `${G} iframe,`,
    `${G} webview {`,
    '  pointer-events: none !important;',
    '}',
    `${G} canvas[aria-hidden="true"]:not(.xterm canvas):not([data-testid="artifacts-panel"] canvas):not([data-cgui="artifact-dock"] canvas),`,
    `${G} [class*="-fx-layer"] {`,
    '  visibility: hidden !important;',
    '}',
    `${G},`,
    `${G} * {`,
    '  cursor: var(--cgui-drag-cursor, col-resize) !important;',
    '  user-select: none !important;',
    '}',
  ].join('\n');
}

const activeSessions = new Set();
/** @type {Map<number, Map<string, string>>} */
const activeLiveDecls = new Map();
let activeCursor = 'col-resize';

function getDoc(doc) {
  if (doc) return doc;
  return typeof document !== 'undefined' ? document : null;
}

/**
 * r340: 判断当前是否挂载了第三方/自定义皮肤（需靠全局 CSSOM 槽位压过皮肤 !important）。
 * 常规内置主题无 data-cgui-skin / [data-cgui-skin-style]，拖拽期直写目标节点内联样式，
 * 避免每帧修改全局 <style> CSSStyleSheet 触发 WKWebView 全文档 Style Recalc。
 */
export function hasActiveCustomSkin(doc = null) {
  const d = getDoc(doc);
  if (!d) return false;
  if (d.documentElement?.hasAttribute?.('data-cgui-skin')) return true;
  const children = d.head?.children;
  if (children) {
    for (let i = 0; i < children.length; i += 1) {
      if (children[i]?.hasAttribute?.('data-cgui-skin-style')) return true;
    }
  }
  return false;
}

function getLiveStyleEl(doc) {
  const d = getDoc(doc);
  if (!d || !d.head) return null;
  return d.head.querySelector(`style[${LIVE_STYLE_ATTR}]`);
}

function getGuardStyleEl(doc) {
  const d = getDoc(doc);
  if (!d || !d.head) return null;
  return d.head.querySelector(`style[${GUARD_STYLE_ATTR}]`);
}

function applyDeclToSheet(liveEl, slot, prop, val) {
  try {
    const rule = liveEl?.sheet?.cssRules?.[slot];
    if (!rule || !rule.style) return false;
    if (val === '' || val == null) {
      rule.style.removeProperty(prop);
    } else {
      rule.style.setProperty(prop, String(val), 'important');
    }
    return true;
  } catch {
    return false;
  }
}

function replayActiveLiveDecls(liveEl) {
  if (!liveEl) return;
  for (const [slot, propMap] of activeLiveDecls.entries()) {
    for (const [prop, val] of propMap.entries()) {
      applyDeclToSheet(liveEl, slot, prop, val);
    }
  }
}

export function ensureResizeLiveStyle(doc) {
  const d = getDoc(doc);
  if (!d || !d.head) return null;
  let el = getLiveStyleEl(d);
  if (!el) {
    el = d.createElement('style');
    el.setAttribute(LIVE_STYLE_ATTR, '1');
    el.textContent = buildLiveSkeletonText();
    d.head.appendChild(el);
  }
  return el;
}

/**
 * 保持 <head> 末段相对顺序：...[data-cgui-skin-style] → data-cgui-resize-live → data-cgui-resize-guard。
 * 仅当顺序错位时才 appendChild 移位，避免无谓重建 CSSStyleSheet；移位后同步重放活跃声明。
 */
export function ensureResizeStylesOnTop(doc) {
  const d = getDoc(doc);
  if (!d || !d.head) return;
  const head = d.head;
  const liveEl = ensureResizeLiveStyle(d);
  const guardEl = getGuardStyleEl(d);
  if (!liveEl) return;

  const children = Array.from(head.children || []);
  let lastSkinIdx = -1;
  for (let i = 0; i < children.length; i += 1) {
    if (children[i]?.hasAttribute?.('data-cgui-skin-style')) lastSkinIdx = i;
  }
  const liveIdx = children.indexOf(liveEl);
  const guardIdx = guardEl ? children.indexOf(guardEl) : -1;

  let movedLive = false;
  if (liveIdx < 0 || (lastSkinIdx >= 0 && liveIdx < lastSkinIdx)) {
    head.appendChild(liveEl);
    movedLive = true;
  }
  if (guardEl) {
    const nextChildren = Array.from(head.children || []);
    const nextLiveIdx = nextChildren.indexOf(liveEl);
    const nextGuardIdx = nextChildren.indexOf(guardEl);
    if (nextGuardIdx < 0 || nextGuardIdx < nextLiveIdx || (lastSkinIdx >= 0 && nextGuardIdx < lastSkinIdx)) {
      head.appendChild(guardEl);
    }
  }
  if (movedLive && activeLiveDecls.size > 0) {
    replayActiveLiveDecls(liveEl);
  }
}

const _ALLOWED_LIVE_PROPS = new Set([
  'width',
  'height',
  'flex-grow',
  'min-width',
  '--content-max',
  '--cgui-pane-w',
  'opacity',
  'content',
]);

export const ALLOWED_LIVE_PROPS = Object.freeze({
  has: (prop) => _ALLOWED_LIVE_PROPS.has(prop),
  get size() { return _ALLOWED_LIVE_PROPS.size; },
  [Symbol.iterator]: () => _ALLOWED_LIVE_PROPS.values(),
});

const LIVE_LENGTH_VALUE_RE = /^(?:0|(?:[0-9]+(?:\.[0-9]+)?)(?:px|%|em|rem|vw|vh|dvw|dvh))$/;
const LIVE_NUMBER_VALUE_RE = /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

function isSafeLiveValue(prop, val) {
  if (val === '' || val == null) return true;
  if (typeof val !== 'string' && typeof val !== 'number') return false;
  if (typeof val === 'number' && !Number.isFinite(val)) return false;
  const s = String(val);
  if (!s.length || s.length > 128) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F;{}\\]/.test(s)) return false;
  if (s.includes('/*') || s.includes('*/')) return false;

  if (prop === 'width' || prop === 'height' || prop === 'min-width' || prop === '--content-max' || prop === '--cgui-pane-w') {
    return LIVE_LENGTH_VALUE_RE.test(s);
  }
  if (prop === 'flex-grow') {
    if (!LIVE_NUMBER_VALUE_RE.test(s)) return false;
    const n = Number(s);
    return Number.isFinite(n) && n >= 0;
  }
  if (prop === 'opacity') {
    if (!LIVE_NUMBER_VALUE_RE.test(s)) return false;
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 && n <= 1;
  }
  if (prop === 'content') {
    return /^"[^"\\\r\n;{}]*"$/.test(s) || /^'[^'\\\r\n;{}]*'$/.test(s);
  }
  return false;
}

export function setLiveRule(slot, prop, val, fallbackEl = null, doc = null) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= LIVE_SLOT_SELECTORS.length) return false;
  if (typeof prop !== 'string' || !ALLOWED_LIVE_PROPS.has(prop)) return false;
  if (!isSafeLiveValue(prop, val)) return false;
  if (val === '' || val == null) {
    const slotMap = activeLiveDecls.get(slot);
    if (slotMap) {
      slotMap.delete(prop);
      if (slotMap.size === 0) activeLiveDecls.delete(slot);
    }
  } else {
    let slotMap = activeLiveDecls.get(slot);
    if (!slotMap) {
      slotMap = new Map();
      activeLiveDecls.set(slot, slotMap);
    }
    slotMap.set(prop, String(val));
  }

  const liveEl = ensureResizeLiveStyle(doc);
  if (applyDeclToSheet(liveEl, slot, prop, val)) return true;

  // 安全降级（受限环境/无 CSSOM sheet 时）
  if (fallbackEl && fallbackEl.style) {
    try {
      if (val === '' || val == null) {
        if (typeof fallbackEl.style.removeProperty === 'function') fallbackEl.style.removeProperty(prop);
        else fallbackEl.style[prop] = '';
      } else if (typeof fallbackEl.style.setProperty === 'function') {
        fallbackEl.style.setProperty(prop, String(val));
      } else {
        fallbackEl.style[prop] = String(val);
      }
      return true;
    } catch {}
  }
  return false;
}

/**
 * 写入常驻 CSSOM 槽位（如 SINGLE_CHAT_PANE_W 的 --cgui-pane-w），无论拖拽态与非拖拽态均走单一 CSSOM 通道，
 * 全程 0 DOM 属性变异、不随拖拽结束被清除、并在皮肤移位时随 replayActiveLiveDecls 自动重放。
 */
export function setPersistentLiveRule(slot, prop, val, doc = null) {
  if (!PERSISTENT_SLOTS.has(slot)) return false;
  return setLiveRule(slot, prop, val, null, doc);
}

export function clearLiveSlots(slots, doc = null) {
  const liveEl = getLiveStyleEl(doc);
  const explicit = Array.isArray(slots);
  const targets = explicit ? slots : Array.from(activeLiveDecls.keys());
  for (const slot of targets) {
    if (!explicit && PERSISTENT_SLOTS.has(slot)) continue;
    const slotMap = activeLiveDecls.get(slot);
    if (slotMap) {
      for (const prop of slotMap.keys()) {
        applyDeclToSheet(liveEl, slot, prop, '');
      }
      activeLiveDecls.delete(slot);
    }
  }
}

export function getActiveResizeSessionCount() {
  return activeSessions.size;
}

export function beginResizeSession({ cursor = 'col-resize', doc = null } = {}) {
  const d = getDoc(doc);
  const token = { doc: d, released: false, touchedSlots: new Set() };
  const wasEmpty = activeSessions.size === 0;
  activeSessions.add(token);

  if (d && d.head && d.documentElement) {
    ensureResizeLiveStyle(d);
    let guardEl = getGuardStyleEl(d);
    if (!guardEl) {
      guardEl = d.createElement('style');
      guardEl.setAttribute(GUARD_STYLE_ATTR, '1');
      guardEl.textContent = buildGuardStyleText(cursor);
      activeCursor = cursor;
      d.head.appendChild(guardEl);
    } else if (wasEmpty || cursor !== activeCursor) {
      guardEl.textContent = buildGuardStyleText(cursor);
      activeCursor = cursor;
    }
    ensureResizeStylesOnTop(d);
    if (wasEmpty || d.documentElement.getAttribute(RESIZE_ATTR) !== '1') {
      d.documentElement.setAttribute(RESIZE_ATTR, '1');
    }
  }

  return {
    setLiveRule(slot, prop, val, fallbackEl = null) {
      if (token.released) return false;
      token.touchedSlots.add(slot);
      return setLiveRule(slot, prop, val, fallbackEl, d);
    },
    clearLiveRules(slots = null) {
      const list = Array.isArray(slots) ? slots : Array.from(token.touchedSlots);
      clearLiveSlots(list, d);
      if (!Array.isArray(slots)) token.touchedSlots.clear();
      else for (const s of slots) token.touchedSlots.delete(s);
    },
    release() {
      if (token.released) return;
      token.released = true;
      clearLiveSlots(Array.from(token.touchedSlots), d);
      token.touchedSlots.clear();
      activeSessions.delete(token);
      if (activeSessions.size === 0 && d) {
        clearLiveSlots(null, d);
        try { getGuardStyleEl(d)?.remove(); } catch {}
        try { d.documentElement?.removeAttribute(RESIZE_ATTR); } catch {}
      }
    },
  };
}

export function forceResetResizeSessions(doc = null) {
  const d = getDoc(doc);
  for (const token of activeSessions) {
    token.released = true;
    token.touchedSlots.clear();
  }
  activeSessions.clear();
  clearLiveSlots(null, d);
  if (d) {
    try { getGuardStyleEl(d)?.remove(); } catch {}
    try { d.documentElement?.removeAttribute(RESIZE_ATTR); } catch {}
  }
}
