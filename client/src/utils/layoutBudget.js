// r275/r300/r303: 15 面板静态元数据、窄窗无损退让与扩大主区互斥引擎、相邻两屏均分与 3 个 localStorage 强校验读写器。
// 纯函数模块，零 React/DOM 强依赖，Node 单测可直接导入验证。
import { equalPaneWeights, PANE_MIN_WIDTH_PX } from './home.js';

export { equalPaneWeights, PANE_MIN_WIDTH_PX };

export const MIN_COMFORTABLE_PANE_PX = PANE_MIN_WIDTH_PX;
export const HYSTERESIS_PX = 20;
export const OVERLAY_GUTTER_PX = 16;
export const MIN_OVERLAY_W = 260;

export const MIN_PANEL_WIDTH = 260;
export const MAX_PANEL_WIDTH = 840;
export const DEFAULT_RIGHT_PANEL_WIDTH = 360;
export const MAX_PINNED_PANELS = 12;

export const STORAGE_KEY_PINNED_PANELS = 'cgui-pinned-panels';
export const STORAGE_KEY_PINNED_PANELS_SCHEMA = 'cgui-pinned-panels-schema';
export const PINNED_PANELS_SCHEMA_VERSION = 'r352-v1';
export const STORAGE_KEY_PANEL_WIDTHS = 'cgui-panel-widths';
export const STORAGE_KEY_LEGACY_RIGHT_WIDTH = 'cgui-right-panel-width';
export const STORAGE_KEY_PANE_WEIGHTS = 'cgui-pane-weights';

// 严格保持 App.jsx PANEL_MAP 原始键序（老快捷键 Cmd/Ctrl+1..9 与视觉顺序彻底解耦；r338 合并 preview + browser → browser；r352 新增 extensions）
export const PANEL_MAP_ORDER = Object.freeze([
  'files',
  'term',
  'changes',
  'monitor',
  'agents',
  'usage',
  'processes',
  'mcp',
  'skills',
  'memory',
  'image',
  'market',
  'automations',
  'artifacts',
  'browser',
  'extensions',
  'settings',
]);

// r379: 内置浏览器 UI 总开关（单一真源）；设为 false 时隐藏全部前端内置浏览器入口，
// 完整保留底层面板、设置页与后端路由实现，改为 true 可一键恢复。
export const BUILTIN_BROWSER_UI_ENABLED = false;

// r352 M4 / r379: 边聊边看并排画布（右侧打开）+ 5 项管理配置快捷入口（居中设置中心直达）
export const CANVAS_PANEL_IDS = Object.freeze([
  'files',
  'automations',
  ...(BUILTIN_BROWSER_UI_ENABLED ? ['browser'] : []),
  'term',
  'changes',
  'artifacts',
  'image',
]);

export const SETTINGS_SHORTCUT_IDS = Object.freeze([
  'extensions',
  'usage',
  'agents',
  'memory',
  'processes',
]);

export const SETTINGS_SHORTCUT_TO_TAB = Object.freeze({
  extensions: Object.freeze({ tab: 'extensions' }),
  usage: Object.freeze({ tab: 'usage' }),
  agents: Object.freeze({ tab: 'agents' }),
  memory: Object.freeze({ tab: 'memory' }),
  processes: Object.freeze({ tab: 'runtime', section: 'set-processes' }),
});

// 兼容导出 LIVE_CANVAS_IDS（7 项右侧实时并排画布）
export const LIVE_CANVAS_IDS = CANVAS_PANEL_IDS;

// 12 项左栏快捷工具单一数据源
export const TOOL_PANEL_IDS = Object.freeze([
  ...CANVAS_PANEL_IDS,
  ...SETTINGS_SHORTCUT_IDS,
]);

// 默认常驻项：启用内置浏览器时 3 项（文件 / 自动化 / 浏览器），隐藏时 2 项（文件 / 自动化）
export const DEFAULT_PINNED_PANELS = Object.freeze(
  BUILTIN_BROWSER_UI_ENABLED
    ? ['files', 'automations', 'browser']
    : ['files', 'automations'],
);
export const DEFAULT_PINNED_CANVASES = DEFAULT_PINNED_PANELS;

export const EXPANDABLE_PANEL_IDS = Object.freeze([
  'term',
  'changes',
  'artifacts',
  ...(BUILTIN_BROWSER_UI_ENABLED ? ['browser'] : []),
]);

export const PANEL_META = Object.freeze({
  files: Object.freeze({
    id: 'files',
    shortcutKey: '1',
    navLabel: '文件',
    shortLabel: '文件',
    label: '文件浏览器',
    scope: 'project',
    defaultWidth: 300,
    expandable: false,
  }),
  term: Object.freeze({
    id: 'term',
    shortcutKey: '2',
    navLabel: '终端',
    shortLabel: '终端',
    label: '内置终端',
    scope: 'project',
    defaultWidth: 410,
    expandable: true,
  }),
  changes: Object.freeze({
    id: 'changes',
    shortcutKey: '3',
    navLabel: '审查',
    shortLabel: '审查',
    label: '文件审查',
    scope: 'project',
    defaultWidth: 430,
    expandable: true,
  }),
  monitor: Object.freeze({
    id: 'monitor',
    shortcutKey: '4',
    navLabel: '会话监控',
    shortLabel: '监控',
    label: '会话监控',
    scope: 'project',
    defaultWidth: 340,
    expandable: false,
  }),
  agents: Object.freeze({
    id: 'agents',
    shortcutKey: '5',
    navLabel: 'Agent',
    shortLabel: 'Agent',
    label: '自定义 Agent（写入 ~/.claude/agents）',
    scope: 'global',
    kind: 'settings',
    defaultWidth: 340,
    expandable: false,
  }),
  usage: Object.freeze({
    id: 'usage',
    shortcutKey: '6',
    navLabel: '用量',
    shortLabel: '用量',
    label: '用量统计',
    scope: 'global',
    kind: 'settings',
    defaultWidth: 340,
    expandable: false,
  }),
  processes: Object.freeze({
    id: 'processes',
    shortcutKey: '7',
    navLabel: '进程',
    shortLabel: '进程',
    label: '进程管理 / 停止',
    scope: 'global',
    kind: 'settings',
    defaultWidth: 350,
    expandable: false,
  }),
  extensions: Object.freeze({
    id: 'extensions',
    shortcutKey: '8',
    navLabel: '扩展',
    shortLabel: '扩展',
    label: '扩展（MCP · 技能 · 插件）',
    scope: 'global',
    kind: 'settings',
    defaultWidth: 360,
    expandable: false,
  }),
  mcp: Object.freeze({
    id: 'mcp',
    shortcutKey: '8',
    navLabel: 'MCP',
    shortLabel: 'MCP',
    label: '工具（MCP 服务器 · 插件）',
    scope: 'project',
    kind: 'settings',
    defaultWidth: 340,
    expandable: false,
  }),
  skills: Object.freeze({
    id: 'skills',
    shortcutKey: '9',
    navLabel: '技能',
    shortLabel: '技能',
    label: '技能管理',
    scope: 'global',
    kind: 'settings',
    defaultWidth: 330,
    expandable: false,
  }),
  memory: Object.freeze({
    id: 'memory',
    shortcutKey: null,
    navLabel: '记忆',
    shortLabel: '记忆',
    label: 'CLAUDE.md 指令',
    scope: 'project',
    kind: 'settings',
    defaultWidth: 360,
    expandable: false,
  }),
  image: Object.freeze({
    id: 'image',
    shortcutKey: null,
    navLabel: '生图',
    shortLabel: '生图',
    label: '生图（自定义生图 provider）',
    scope: 'global',
    kind: 'canvas',
    defaultWidth: 380,
    expandable: false,
  }),
  market: Object.freeze({
    id: 'market',
    shortcutKey: null,
    navLabel: '扩展市场',
    shortLabel: '市场',
    label: '扩展市场（Skill · 插件 · MCP 浏览与安装）',
    scope: 'global',
    kind: 'settings',
    defaultWidth: 380,
    expandable: false,
  }),
  automations: Object.freeze({
    id: 'automations',
    shortcutKey: null,
    navLabel: '自动化',
    shortLabel: '自动化',
    label: '定时自动化与收件箱',
    scope: 'global',
    kind: 'canvas',
    defaultWidth: 380,
    expandable: false,
  }),
  artifacts: Object.freeze({
    id: 'artifacts',
    shortcutKey: null,
    navLabel: '产物',
    shortLabel: '产物',
    label: '会话产物（Artifacts）',
    scope: 'project',
    defaultWidth: 460,
    expandable: true,
  }),
  browser: Object.freeze({
    id: 'browser',
    shortcutKey: null,
    navLabel: '浏览器',
    shortLabel: '浏览器',
    label: '浏览器',
    scope: 'global',
    defaultWidth: 460,
    expandable: true,
  }),
  settings: Object.freeze({
    id: 'settings',
    shortcutKey: ',',
    navLabel: '设置',
    shortLabel: '设置',
    label: '设置',
    scope: 'global',
    defaultWidth: 350,
    expandable: false,
  }),
});

const TOOL_PANEL_SET = new Set(TOOL_PANEL_IDS);
const ALL_PANEL_SET = new Set(PANEL_MAP_ORDER);
const EXPANDABLE_PANEL_SET = new Set(EXPANDABLE_PANEL_IDS);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_PANE_WEIGHT_KEYS = new Set(['2', '3', '4', '5', '6']);

/** r338: 历史面板 ID 兼容归一化（preview → browser）。 */
export function normalizePanelId(panelId) {
  if (typeof panelId !== 'string') return panelId;
  return panelId === 'preview' ? 'browser' : panelId;
}

export function isProjectScopedPanel(panelId) {
  const norm = normalizePanelId(panelId);
  return Boolean(norm && ALL_PANEL_SET.has(norm) && PANEL_META[norm].scope === 'project');
}

export function canExpandPanelToMain(panelId) {
  const norm = normalizePanelId(panelId);
  return Boolean(norm && EXPANDABLE_PANEL_SET.has(norm));
}

export function getDefaultPanelWidth(panelId) {
  const norm = normalizePanelId(panelId);
  if (norm && ALL_PANEL_SET.has(norm)) {
    return PANEL_META[norm].defaultWidth;
  }
  return 340;
}

export function clampPanelWidth(width, fallback = DEFAULT_RIGHT_PANEL_WIDTH) {
  const invalid = width == null
    || typeof width === 'boolean'
    || (typeof width === 'string' && width.trim() === '');
  const n = invalid ? Number.NaN : (typeof width === 'number' ? width : Number(width));
  if (!Number.isFinite(n)) {
    const fb = typeof fallback === 'number' && Number.isFinite(fallback)
      ? fallback
      : DEFAULT_RIGHT_PANEL_WIDTH;
    return Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(fb)));
  }
  return Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(n)));
}

export function formatPanelShortcut(panelId, isMac = false) {
  const norm = normalizePanelId(panelId);
  if (!norm || !ALL_PANEL_SET.has(norm)) return '';
  const key = PANEL_META[norm].shortcutKey;
  if (!key) return '';
  return isMac ? `⌘${key}` : `Ctrl+${key}`;
}

/**
 * 确定性选窗规则：
 * 1. activeTabIndex 必留；
 * 2. 其次按 recentPaneOrder 最近活跃顺序取有效下标补足至 maxVisiblePanes；
 * 3. 仍不足则按与 activeTabIndex 距离由近到远补齐（同距优先右侧）；
 * 4. 最终按原分屏索引升序排序输出，保持左右空间秩序稳定。
 */
export function selectVisiblePaneIndices(paneCount, maxVisiblePanes, activeTabIndex = 0, recentPaneOrder = []) {
  const n = Math.max(1, Math.min(6, Math.floor(Number(paneCount) || 1)));
  const limit = Math.max(1, Math.min(n, Math.floor(Number(maxVisiblePanes) || 1)));
  if (limit >= n) {
    return Array.from({ length: n }, (_, i) => i);
  }
  const active = Math.max(0, Math.min(n - 1, Math.floor(Number(activeTabIndex) || 0)));
  const picked = new Set([active]);

  if (Array.isArray(recentPaneOrder)) {
    for (const rawIdx of recentPaneOrder) {
      if (picked.size >= limit) break;
      if (Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < n && !picked.has(rawIdx)) {
        picked.add(rawIdx);
      }
    }
  }

  if (picked.size < limit) {
    const rest = [];
    for (let i = 0; i < n; i += 1) {
      if (!picked.has(i)) rest.push(i);
    }
    rest.sort((a, b) => {
      const distA = Math.abs(a - active);
      const distB = Math.abs(b - active);
      if (distA !== distB) return distA - distB;
      // 同距优先右侧
      if (a > active && b < active) return -1;
      if (b > active && a < active) return 1;
      return a - b;
    });
    for (const idx of rest) {
      if (picked.size >= limit) break;
      picked.add(idx);
    }
  }

  return [...picked].sort((a, b) => a - b);
}

/**
 * 窄窗无损退让与扩大主区互斥核心计算纯函数（方案 §4.1）。
 */
export function computeLayoutBudget({
  stageWidth = 0,
  rightOpen = false,
  rightPanelId = null,
  rightWidth,
  panelExpandedToMain = false,
  paneCount = 1,
  activeTabIndex = 0,
  recentPaneOrder = [],
  prevRightOverlay = false,
  prevFoldedTabs = false,
  prevMaxVisiblePanes = null,
} = {}) {
  const stageW = Number.isFinite(stageWidth) && stageWidth > 0 ? stageWidth : 0;
  const nPanes = Math.max(1, Math.min(6, Math.floor(Number(paneCount) || 1)));
  const fallbackPanelW = getDefaultPanelWidth(rightPanelId);
  const panelW = clampPanelWidth(rightWidth, fallbackPanelW);

  // 规则 1：扩大主区与窄窗浮动/折叠严格互斥（仅支持 term / changes / artifacts）
  if (rightOpen && panelExpandedToMain && canExpandPanelToMain(rightPanelId)) {
    return {
      expanded: true,
      rightOverlay: false,
      foldedTabs: false,
      maxVisiblePanes: 0,
      visiblePaneIndices: [],
      rightRenderWidth: stageW > 0 ? stageW : panelW,
    };
  }

  // 尚未拿到有效容器宽时的首帧保守兜底（不误触发浮动与折叠）
  if (stageW <= 0) {
    return {
      expanded: false,
      rightOverlay: false,
      foldedTabs: false,
      maxVisiblePanes: nPanes,
      visiblePaneIndices: Array.from({ length: nPanes }, (_, i) => i),
      rightRenderWidth: panelW,
    };
  }

  // 规则 2：停靠 ↔ 浮动覆盖层（r294：按至少保留 1 个舒适窗格宽判定，20px 滞回带宽 + 浮动层宽上限钳制）
  const need = MIN_COMFORTABLE_PANE_PX;
  let rightOverlay = false;
  let rightRenderWidth = panelW;
  if (rightOpen) {
    const chatIfDocked = stageW - (panelW + 1);
    rightOverlay = prevRightOverlay
      ? chatIfDocked < need + HYSTERESIS_PX
      : chatIfDocked < need;
    if (rightOverlay) {
      rightRenderWidth = Math.min(panelW, Math.max(MIN_OVERLAY_W, stageW - OVERLAY_GUTTER_PX));
    }
  }

  // 规则 3：r294 取消分屏折叠，全部窗格并排渲染并在中间区域横向滚动浏览
  const maxVisiblePanes = nPanes;
  const foldedTabs = false;
  const visiblePaneIndices = Array.from({ length: nPanes }, (_, i) => i);

  return {
    expanded: false,
    rightOverlay,
    foldedTabs,
    maxVisiblePanes,
    visiblePaneIndices,
    rightRenderWidth,
  };
}

/**
 * 双击分隔线仅均分相邻两屏（leftIdx 与 leftIdx + 1），其余第 3+ 屏权重纹丝不动。
 * 不修改原数组，返回新数组副本。
 */
export function equalizeAdjacentPaneWeights(weights, leftIdx) {
  if (!Array.isArray(weights)) return [];
  const next = [...weights];
  if (weights.length < 2 || !Number.isInteger(leftIdx) || leftIdx < 0 || leftIdx >= weights.length - 1) {
    return next;
  }
  const leftVal = typeof next[leftIdx] === 'number' && Number.isFinite(next[leftIdx]) && next[leftIdx] > 0
    ? next[leftIdx]
    : 1;
  const rightVal = typeof next[leftIdx + 1] === 'number' && Number.isFinite(next[leftIdx + 1]) && next[leftIdx + 1] > 0
    ? next[leftIdx + 1]
    : 1;
  const half = (leftVal + rightVal) / 2;
  next[leftIdx] = half;
  next[leftIdx + 1] = half;
  return next;
}

function resolveStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

const R349_LEGACY_DEFAULT_4 = ['files', 'term', 'changes', 'browser'];

function normalizePinnedPanelId(panelId) {
  if (typeof panelId !== 'string') return panelId;
  if (panelId === 'preview') return 'browser';
  if (panelId === 'mcp' || panelId === 'skills' || panelId === 'market') return 'extensions';
  return panelId;
}

function isExactR349Default(arr) {
  if (!Array.isArray(arr) || arr.length !== R349_LEGACY_DEFAULT_4.length) return false;
  return R349_LEGACY_DEFAULT_4.every((id, idx) => arr[idx] === id);
}

/**
 * r352 M4 纯无状态幂等过滤自愈 cgui-pinned-panels：
 * - 非数组 → 回退默认 3 项 ['files', 'automations', 'browser']；
 * - 显式空数组 [] → 原样保留 []（0 格空态）；
 * - 非空数组 → 归一化 'preview' -> 'browser'、'mcp'|'skills'|'market' -> 'extensions' 后按 12 项白名单过滤去重；
 *   - 过滤结果非空 → 返回去重保序子集；
 *   - 原非空数组过滤后变空 → 回落默认 3 项。
 */
export function sanitizePinnedPanels(raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_PINNED_PANELS];
  if (raw.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const norm = normalizePinnedPanelId(item);
    if (!TOOL_PANEL_SET.has(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= MAX_PINNED_PANELS) break;
  }
  return out.length > 0 ? out : [...DEFAULT_PINNED_PANELS];
}

export function readPinnedPanels(storage) {
  const store = resolveStorage(storage);
  if (!store) return [...DEFAULT_PINNED_PANELS];
  const markSchema = () => {
    try {
      store.setItem(STORAGE_KEY_PINNED_PANELS_SCHEMA, PINNED_PANELS_SCHEMA_VERSION);
    } catch {
      // 忽略无痕/配额异常
    }
  };
  let schemaVer = null;
  try {
    schemaVer = store.getItem(STORAGE_KEY_PINNED_PANELS_SCHEMA);
  } catch {}
  try {
    const rawStr = store.getItem(STORAGE_KEY_PINNED_PANELS);
    if (rawStr == null) {
      if (schemaVer !== PINNED_PANELS_SCHEMA_VERSION) markSchema();
      return [...DEFAULT_PINNED_PANELS];
    }
    const parsed = JSON.parse(rawStr);
    let clean = sanitizePinnedPanels(parsed);
    // 一次性 schema 迁移：若未迁过且精确等于 r349 未改过的默认 4 项，平滑升级至默认 3 项
    if (schemaVer !== PINNED_PANELS_SCHEMA_VERSION) {
      if (isExactR349Default(parsed)) {
        clean = [...DEFAULT_PINNED_PANELS];
      }
      markSchema();
    }
    const serialized = JSON.stringify(clean);
    if (serialized !== rawStr) {
      try {
        store.setItem(STORAGE_KEY_PINNED_PANELS, serialized);
      } catch {
        // 忽略无痕/配额异常
      }
    }
    return clean;
  } catch {
    const fallback = [...DEFAULT_PINNED_PANELS];
    try {
      store.setItem(STORAGE_KEY_PINNED_PANELS, JSON.stringify(fallback));
    } catch {
      // 忽略无痕/配额异常
    }
    markSchema();
    return fallback;
  }
}

export function writePinnedPanels(panels, storage) {
  const clean = sanitizePinnedPanels(panels);
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(STORAGE_KEY_PINNED_PANELS, JSON.stringify(clean));
      store.setItem(STORAGE_KEY_PINNED_PANELS_SCHEMA, PINNED_PANELS_SCHEMA_VERSION);
    } catch {
      // 忽略无痕/配额异常
    }
  }
  return clean;
}

/**
 * 强校验 cgui-panel-widths：
 * 写入 Object.create(null)，硬丢弃 __proto__/constructor/prototype；
 * 仅接受 PANEL_META 白名单键且值为有限数字，clamp 至 [260, 840]；
 * r338 兼容迁移：若仅有历史 'preview' 宽度且无合法 'browser' 宽度，自动继承至 'browser'；两者皆存在时保留 'browser'。
 */
export function sanitizePanelWidths(raw) {
  const out = Object.create(null);
  if (!isPlainObject(raw)) return out;
  let legacyPreviewWidth = null;
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const val = raw[key];
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    if (key === 'preview') {
      legacyPreviewWidth = clampPanelWidth(val);
      continue;
    }
    if (!ALL_PANEL_SET.has(key)) continue;
    out[key] = clampPanelWidth(val);
  }
  if (legacyPreviewWidth !== null && out.browser === undefined) {
    out.browser = legacyPreviewWidth;
  }
  return out;
}

function parseLegacyRightWidth(rawStr) {
  if (rawStr == null || String(rawStr).trim() === '') return null;
  const n = Number(rawStr);
  if (!Number.isFinite(n) || n <= 0) return null;
  return clampPanelWidth(n);
}

/**
 * 读取各面板独立记忆宽度；首次为空（未存过 cgui-panel-widths）时读取旧单键 cgui-right-panel-width
 * 并 clamp 至 [260, 840] 作为兼容基线。
 */
export function readPanelWidths(storage) {
  const store = resolveStorage(storage);
  if (!store) return Object.create(null);
  try {
    const rawStr = store.getItem(STORAGE_KEY_PANEL_WIDTHS);
    if (rawStr != null) {
      const parsed = JSON.parse(rawStr);
      const clean = sanitizePanelWidths(parsed);
      if (Object.keys(clean).length > 0 || (isPlainObject(parsed) && Object.keys(parsed).length === 0)) {
        if (isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'preview')) {
          try {
            store.setItem(STORAGE_KEY_PANEL_WIDTHS, JSON.stringify(clean));
          } catch {
            // 忽略无痕/配额异常
          }
        }
        return clean;
      }
    }
  } catch {
    // 损坏 JSON 继续尝试回落旧单键
  }

  const out = Object.create(null);
  try {
    const legacy = parseLegacyRightWidth(store.getItem(STORAGE_KEY_LEGACY_RIGHT_WIDTH));
    if (legacy !== null) {
      for (const id of PANEL_MAP_ORDER) {
        out[id] = legacy;
      }
    }
  } catch {
    // 忽略读取异常
  }
  return out;
}

export function writePanelWidths(widths, storage) {
  const clean = sanitizePanelWidths(widths);
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(STORAGE_KEY_PANEL_WIDTHS, JSON.stringify(clean));
    } catch {
      // 忽略无痕/配额异常
    }
  }
  return clean;
}

/**
 * r286: 全局统一右侧面板宽度读取（一次性消费迁移）：
 * 1. 先检查旧多键 map cgui-panel-widths（避免 pre-r275 → r275 → r286 双键并存时陈旧单键盖过 r275 新宽）：
 *    若含有效值则优先采纳偏离面板默认宽的用户定制值，落盘至 cgui-right-panel-width 并移除旧 map 后返回；
 *    若为空或损坏则移除残留旧 map 并继续回落；
 * 2. 读取 cgui-right-panel-width 并 clamp 至 [MIN_PANEL_WIDTH, MAX_PANEL_WIDTH]；
 * 3. 均无有效值时返回 DEFAULT_RIGHT_PANEL_WIDTH (360)。
 */
export function readUnifiedRightPanelWidth(storage) {
  const store = resolveStorage(storage);
  if (!store) return DEFAULT_RIGHT_PANEL_WIDTH;

  try {
    const rawMapStr = store.getItem(STORAGE_KEY_PANEL_WIDTHS);
    if (rawMapStr != null) {
      let migrated = null;
      let cleanMap = null;
      try {
        const parsed = JSON.parse(rawMapStr);
        const clean = sanitizePanelWidths(parsed);
        const keys = Object.keys(clean);
        if (keys.length > 0) {
          cleanMap = clean;
          const customVals = keys
            .filter((k) => clean[k] !== PANEL_META[k].defaultWidth)
            .map((k) => clean[k]);
          const candidates = customVals.length > 0 ? customVals : keys.map((k) => clean[k]);
          migrated = clampPanelWidth(Math.max(...candidates), DEFAULT_RIGHT_PANEL_WIDTH);
        }
      } catch {
        // 损坏 JSON，视为不可迁移并清理残留键
      }
      if (cleanMap) {
        // r338: 保留清洗并迁移（preview → browser 继承/不覆盖）后的 cgui-panel-widths，确保跨版本无损
        try {
          const nextMapStr = JSON.stringify(cleanMap);
          if (nextMapStr !== rawMapStr) {
            store.setItem(STORAGE_KEY_PANEL_WIDTHS, nextMapStr);
          }
        } catch {
          // 忽略写入异常
        }
      } else {
        try {
          store.removeItem?.(STORAGE_KEY_PANEL_WIDTHS);
        } catch {
          // 忽略移除异常
        }
      }
      if (migrated !== null) {
        try {
          store.setItem(STORAGE_KEY_LEGACY_RIGHT_WIDTH, String(migrated));
        } catch {
          // 忽略写入异常
        }
        return migrated;
      }
    }
  } catch {
    // 忽略读取异常
  }

  try {
    const unified = parseLegacyRightWidth(store.getItem(STORAGE_KEY_LEGACY_RIGHT_WIDTH));
    if (unified !== null) return unified;
  } catch {
    // 忽略读取异常
  }

  return DEFAULT_RIGHT_PANEL_WIDTH;
}

export function writeUnifiedRightPanelWidth(width, storage) {
  const clean = clampPanelWidth(width, DEFAULT_RIGHT_PANEL_WIDTH);
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(STORAGE_KEY_LEGACY_RIGHT_WIDTH, String(clean));
    } catch {
      // 忽略无痕/配额异常
    }
    try {
      store.removeItem?.(STORAGE_KEY_PANEL_WIDTHS);
    } catch {
      // 忽略移除异常
    }
  }
  return clean;
}

/**
 * 强校验 cgui-pane-weights：
 * 过滤原型污染键 → 仅接受 '2'..'6' → 长度严格等于 Number(k)、每项有限且 > 0.05、总和 > 0 → 按 paneCount / sum 归一化。
 */
export function sanitizePaneWeightsMap(raw) {
  const out = Object.create(null);
  if (!isPlainObject(raw)) return out;
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key) || !VALID_PANE_WEIGHT_KEYS.has(key)) continue;
    const expectedLen = Number(key);
    const arr = raw[key];
    if (!Array.isArray(arr) || arr.length !== expectedLen) continue;
    let sum = 0;
    let valid = true;
    for (let i = 0; i < expectedLen; i += 1) {
      const v = arr[i];
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0.05) {
        valid = false;
        break;
      }
      sum += v;
    }
    if (!valid || !Number.isFinite(sum) || sum <= 0) continue;
    const normalized = arr.map((v) => (v * expectedLen) / sum);
    if (normalized.some((w) => !Number.isFinite(w) || w < 0.05)) continue;
    out[key] = normalized;
  }
  return out;
}

export function readPaneWeightsMap(storage) {
  const store = resolveStorage(storage);
  if (!store) return Object.create(null);
  try {
    const rawStr = store.getItem(STORAGE_KEY_PANE_WEIGHTS);
    if (rawStr == null) return Object.create(null);
    return sanitizePaneWeightsMap(JSON.parse(rawStr));
  } catch {
    return Object.create(null);
  }
}

export function readPaneWeightsForCount(paneCount, storage) {
  const n = Math.max(1, Math.min(6, Math.floor(Number(paneCount) || 1)));
  if (n <= 1) return equalPaneWeights(1);
  const map = readPaneWeightsMap(storage);
  const key = String(n);
  return Array.isArray(map[key]) ? [...map[key]] : equalPaneWeights(n);
}

export function writePaneWeightsMap(map, storage) {
  const clean = sanitizePaneWeightsMap(map);
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(STORAGE_KEY_PANE_WEIGHTS, JSON.stringify(clean));
    } catch {
      // 忽略无痕/配额异常
    }
  }
  return clean;
}

export function writePaneWeightsForCount(paneCount, weights, storage) {
  const n = Math.max(1, Math.min(6, Math.floor(Number(paneCount) || 1)));
  if (n <= 1) return equalPaneWeights(1);
  const key = String(n);
  const nextMap = readPaneWeightsMap(storage);
  nextMap[key] = weights;
  const saved = writePaneWeightsMap(nextMap, storage);
  return Array.isArray(saved[key]) ? [...saved[key]] : equalPaneWeights(n);
}
