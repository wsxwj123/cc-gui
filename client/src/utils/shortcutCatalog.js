// r390: 「设置 → 快捷键」速查目录（纯数据 + 纯函数，无 React / DOM 依赖，便于单测）。
// combo 语法以 + 连接：Mod = macOS ⌘ / Windows·Linux Ctrl；Ctrl = macOS ⌃ / Windows·Linux Ctrl；
// Shift、Alt（⌥ / Alt）与普通键名（字母数字、Enter、Escape、箭头、, / \ 等字面字符）。
// 目录只列已接线的真实动作；改键、录制、冲突检测与持久化另行设计。

// 与服务端 server/routes/prefs.js DEFAULT_HOTKEY 一致的缺省全局截图加速键。
export const DEFAULT_SCREENSHOT_ACCELERATOR = 'CmdOrCtrl+Shift+2';

export const SHORTCUT_GROUPS = Object.freeze([
  {
    id: 'global',
    title: '全局与导航',
    items: [
      { id: 'open-settings', name: '打开或关闭设置中心', combos: ['Mod+,'] },
      { id: 'open-shortcuts', name: '打开设置中心「快捷键」页', combos: ['Mod+/'] },
      { id: 'toggle-chat-mode', name: '切换纯聊天与完整研发模式', note: '内置终端内自动放行', combos: ['Mod+Shift+C'] },
      { id: 'new-chat', name: '在当前窗格新建对话', combos: ['Mod+N'] },
      { id: 'prev-session', name: '切换到上一个会话', note: '焦点不在输入控件时', combos: ['Mod+ArrowUp'] },
      { id: 'next-session', name: '切换到下一个会话', note: '焦点不在输入控件时', combos: ['Mod+ArrowDown'] },
      { id: 'screenshot', name: '全局截图', kind: 'screenshot-hotkey', note: '截取屏幕并插入当前输入框；可在「通知」页修改截图热键', combos: [] },
      { id: 'focus-composer', name: '聚焦输入框', combos: ['Mod+Shift+H'] },
      { id: 'toggle-sidebar', name: '开关左侧栏', combos: ['Mod+B'] },
      { id: 'focus-sidebar-search', name: '聚焦侧栏搜索', combos: ['Mod+K'] },
    ],
  },
  {
    id: 'split-panes',
    title: '分屏与窗格',
    items: [
      { id: 'toggle-split-layout', name: '切换分屏布局（单窗格 / 双窗格）', combos: ['Mod+\\'] },
      { id: 'cycle-pane-focus', name: '轮换聚焦窗格', note: '分屏时', combos: ['Ctrl+Tab'] },
      { id: 'remove-pane', name: '移出当前分屏窗格', note: '分屏且焦点不在输入控件或按钮时', combos: ['Delete', 'Backspace'] },
    ],
  },
  {
    id: 'composer',
    title: '对话与输入',
    items: [
      { id: 'send-message', name: '发送消息', note: '空闲态发送；运行中按默认发送方式（排队 / 并入，可在「记忆与会话」中调整）', combos: ['Enter'] },
      { id: 'send-message-alt', name: '切换发送方式并发送', note: '空闲态发送；运行中与 Enter 互为默认发送方式与临时切换（默认排队 / 并入）', combos: ['Mod+Enter'] },
      { id: 'newline', name: '输入换行', combos: ['Shift+Enter'] },
      { id: 'undo', name: '撤销输入', combos: ['Mod+Z'] },
      { id: 'redo', name: '重做输入', combos: ['Mod+Shift+Z', 'Ctrl+Y'] },
      { id: 'recall-queued', name: '召回最近发送或入队的消息', note: '输入框为空时；也可向上翻阅输入历史', combos: ['ArrowUp'] },
      { id: 'history-next', name: '浏览下一条输入历史 / 恢复草稿', note: '正在浏览输入历史时', combos: ['ArrowDown'] },
      { id: 'slash-commands', name: '打开斜杠命令面板', note: '在输入框输入 /', combos: ['/'] },
      { id: 'at-reference', name: '打开 @ 引用面板', note: '引用文件与其他会话；方向键选择，Tab 切文件 / 会话', combos: ['@'] },
      { id: 'tab-complete', name: 'Tab 补全', note: '斜杠命令补全面板 / 接纳输入预测建议', combos: ['Tab'] },
      { id: 'chat-search-open', name: '窗内检索（会话内查找）', note: '当前窗格', combos: ['Mod+F'] },
      { id: 'chat-search-step', name: '窗内检索：下一个 / 上一个匹配', combos: ['Enter', 'Shift+Enter'] },
      { id: 'chat-search-close', name: '窗内检索：关闭', combos: ['Escape'] },
      { id: 'stop-and-esc', name: '停止生成 / 严格单层退场', note: '生成中单击停止；Esc 逐层退出浮层，输入法组字态不误关', combos: ['Escape'] },
      { id: 'idle-double-esc-clear', name: '空闲双击 Esc 清空输入', note: '输入框有文字时；再连按两次可放回刚才的文字', combos: ['Escape'] },
      { id: 'idle-double-esc-rewind', name: '空闲双击 Esc 打开 Checkpoint 时间线', note: '输入框为空时', combos: ['Escape'] },
      { id: 'cancel-edit-resend', name: '取消编辑重发', note: '编辑重发态按 Esc 清空并撤回待回滚', combos: ['Escape'] },
    ],
  },
  {
    id: 'canvas-settings',
    title: '右侧画布与设置',
    items: [
      { id: 'toggle-right-canvas', name: '展开或收起右侧工作区画布', combos: ['Mod+J'] },
      { id: 'panel-files', name: '开关右侧「文件」画布', combos: ['Mod+1'] },
      { id: 'panel-terminal', name: '开关右侧「终端」画布', combos: ['Mod+2'] },
      { id: 'panel-changes', name: '开关右侧「审查」画布', combos: ['Mod+3'] },
      { id: 'session-monitor', name: '开关当前窗格向上「会话监控」抽屉', combos: ['Mod+4'] },
      { id: 'settings-agents', name: '设置直达：自定义 Agent', combos: ['Mod+5'] },
      { id: 'settings-usage', name: '设置直达：用量', combos: ['Mod+6'] },
      { id: 'settings-runtime', name: '设置直达：环境与进程', combos: ['Mod+7'] },
      { id: 'settings-mcp', name: '设置直达：扩展 · MCP', combos: ['Mod+8'] },
      { id: 'settings-skills', name: '设置直达：扩展 · 技能', combos: ['Mod+9'] },
    ],
  },
  {
    id: 'preview-permissions',
    title: '预览与权限',
    items: [
      { id: 'lightbox-prev', name: '图片灯箱：上一张', combos: ['ArrowLeft'] },
      { id: 'lightbox-next', name: '图片灯箱：下一张', combos: ['ArrowRight'] },
      { id: 'lightbox-close', name: '图片灯箱：关闭', combos: ['Escape'] },
      { id: 'artifact-fullscreen-exit', name: '产物全屏预览：退出全屏', combos: ['Escape'] },
      { id: 'permission-approve', name: '权限 / 计划确认卡：同意', combos: ['Enter'] },
      { id: 'permission-deny', name: '权限 / 计划确认卡：拒绝', combos: ['Escape'] },
      { id: 'plan-feedback-submit', name: '计划确认卡：提交修改意见', combos: ['Mod+Enter'] },
    ],
  },
]);

const MOD_TOKENS = new Set(['mod', 'cmd', 'command', 'meta', 'super', 'cmdorctrl', 'commandorcontrol', '⌘']);
const CTRL_TOKENS = new Set(['ctrl', 'control', '⌃']);
const SHIFT_TOKENS = new Set(['shift', '⇧']);
const ALT_TOKENS = new Set(['alt', 'option', 'opt', '⌥']);

const KEY_DISPLAY = Object.freeze({
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  escape: 'Esc',
  esc: 'Esc',
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  space: 'Space',
  spacebar: 'Space',
  delete: 'Delete',
  del: 'Delete',
  backspace: 'Backspace',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
});

function defaultIsMac() {
  if (typeof navigator === 'undefined') return false;
  return /Mac/i.test(String(navigator.platform || navigator.userAgent || ''));
}

export function splitComboTokens(combo) {
  return String(combo || '').split('+').map((s) => s.trim()).filter(Boolean);
}

function modifierKind(token) {
  const t = String(token || '').trim().toLowerCase();
  if (MOD_TOKENS.has(t)) return 'mod';
  if (CTRL_TOKENS.has(t)) return 'ctrl';
  if (SHIFT_TOKENS.has(t)) return 'shift';
  if (ALT_TOKENS.has(t)) return 'alt';
  return null;
}

function displayKey(token) {
  const raw = String(token || '').trim();
  if (!raw) return '';
  if (raw.length === 1 && !/[a-z0-9]/i.test(raw)) return raw;
  const t = raw.toLowerCase();
  if (Object.hasOwn(KEY_DISPLAY, t)) return KEY_DISPLAY[t];
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(raw)) return raw.toUpperCase();
  if (/^[a-z]$/i.test(raw)) return raw.toUpperCase();
  if (/^[0-9]$/.test(raw)) return raw;
  return raw;
}

// 把加速键字符串格式化为平台键帽：
//   macOS：⌃⌥⇧⌘ + 键（如 ⇧⌘H、⌘K、⇧⌘2）；
//   Windows / Linux：Ctrl+Alt+Shift+键（如 Ctrl+Shift+H）。
export function formatAccelerator(accelerator, isMac = defaultIsMac()) {
  const tokens = splitComboTokens(accelerator);
  if (!tokens.length) return '';
  const mods = { mod: false, ctrl: false, shift: false, alt: false };
  const keys = [];
  for (const token of tokens) {
    const kind = modifierKind(token);
    if (kind) mods[kind] = true;
    else keys.push(displayKey(token));
  }
  if (isMac) {
    let prefix = '';
    if (mods.ctrl) prefix += '⌃';
    if (mods.alt) prefix += '⌥';
    if (mods.shift) prefix += '⇧';
    if (mods.mod) prefix += '⌘';
    return prefix + keys.join('');
  }
  const parts = [];
  if (mods.mod || mods.ctrl) parts.push('Ctrl');
  if (mods.alt) parts.push('Alt');
  if (mods.shift) parts.push('Shift');
  parts.push(...keys);
  return parts.join('+');
}

const SYMBOL_KEY_TOKENS = Object.freeze({
  ',': 'comma', '/': 'slash', '\\': 'backslash', '@': 'at',
  '-': 'minus', '=': 'equal', '[': 'bracketleft', ']': 'bracketright',
  ';': 'semicolon', "'": 'quote', '`': 'backquote', '.': 'period',
});

function normalizeQueryToken(token) {
  const t = String(token || '').toLowerCase();
  if (Object.hasOwn(SYMBOL_KEY_TOKENS, t)) return SYMBOL_KEY_TOKENS[t];
  if (MOD_TOKENS.has(t)) return 'mod';
  if (CTRL_TOKENS.has(t)) return 'ctrl';
  if (SHIFT_TOKENS.has(t)) return 'shift';
  if (ALT_TOKENS.has(t)) return 'alt';
  if (t === '↑') return 'arrowup';
  if (t === '↓') return 'arrowdown';
  if (t === '←') return 'arrowleft';
  if (t === '→') return 'arrowright';
  if (t === 'up' || t === 'arrowup') return 'arrowup';
  if (t === 'down' || t === 'arrowdown') return 'arrowdown';
  if (t === 'left' || t === 'arrowleft') return 'arrowleft';
  if (t === 'right' || t === 'arrowright') return 'arrowright';
  if (t === 'esc' || t === 'escape') return 'escape';
  if (t === 'enter' || t === 'return') return 'enter';
  if (t === 'del' || t === 'delete') return 'delete';
  if (t === 'bs' || t === 'backspace') return 'backspace';
  if (t === 'spacebar') return 'space';
  return t;
}

// 按键查询切词：兼容 ⌘K / cmd+k / ctrl+k / shift+cmd+h / ⌘⇧2 等写法，大小写不敏感。
function parseQueryTokens(query) {
  let s = String(query || '').toLowerCase().trim();
  if (!s) return [];
  s = s
    .replace(/\b(?:cmd\s*\/\s*ctrl|ctrl\s*\/\s*cmd|command\s*\/\s*control)\b/g, ' mod ')
    .replace(/⌘/g, ' cmd ')
    .replace(/⌃/g, ' ctrl ')
    .replace(/⇧/g, ' shift ')
    .replace(/⌥/g, ' alt ')
    .replace(/←/g, ' left ')
    .replace(/→/g, ' right ')
    .replace(/↑/g, ' up ')
    .replace(/↓/g, ' down ')
    .replace(/\b(cmd|ctrl|control|command|mod|shift|alt|option|opt|meta)([,/\\@=\[\];'`.-])(?=\s|$)/g, '$1 $2');
  const out = [];
  for (const seg of s.split(/[\s+]+/).filter(Boolean)) {
    if (Object.hasOwn(SYMBOL_KEY_TOKENS, seg)) {
      out.push(SYMBOL_KEY_TOKENS[seg]);
      continue;
    }
    for (const part of seg.split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean)) {
      out.push(normalizeQueryToken(part));
    }
  }
  return out;
}

function comboComponentSets(combo) {
  const mods = { mod: false, ctrl: false, shift: false, alt: false };
  const keys = [];
  for (const token of splitComboTokens(combo)) {
    const kind = modifierKind(token);
    if (kind) mods[kind] = true;
    else keys.push(normalizeQueryToken(token));
  }
  const groups = [];
  // 测试与用户口径里 ctrl+k 与 cmd+k / ⌘K 等价：主修饰键 Mod 同时接受 mod / ctrl 查询词。
  if (mods.mod) groups.push(['mod', 'ctrl']);
  if (mods.ctrl) groups.push(['ctrl']);
  if (mods.shift) groups.push(['shift']);
  if (mods.alt) groups.push(['alt']);
  for (const key of keys) groups.push([key]);
  return groups;
}

function comboMatchesQuery(combo, queryTokens) {
  const groups = comboComponentSets(combo);
  if (!groups.length || groups.length !== queryTokens.length) return false;
  const used = new Array(groups.length).fill(false);
  const assign = (qi) => {
    if (qi >= queryTokens.length) return true;
    for (let gi = 0; gi < groups.length; gi += 1) {
      if (used[gi] || !groups[gi].includes(queryTokens[qi])) continue;
      used[gi] = true;
      if (assign(qi + 1)) return true;
      used[gi] = false;
    }
    return false;
  };
  return assign(0);
}

function aliasTokenForms(token) {
  const kind = modifierKind(token);
  if (kind === 'mod') return ['⌘', 'cmd', 'ctrl', 'mod', 'command', 'commandorcontrol'];
  if (kind === 'ctrl') return ['⌃', 'ctrl', 'control'];
  if (kind === 'shift') return ['⇧', 'shift'];
  if (kind === 'alt') return ['⌥', 'alt', 'option'];
  const low = String(token).toLowerCase();
  const shown = displayKey(token).toLowerCase();
  return Array.from(new Set([low, shown]));
}

function comboSearchForms(combo) {
  const lists = splitComboTokens(combo).map(aliasTokenForms);
  if (!lists.length) return [];
  let acc = [''];
  for (const options of lists) {
    const next = [];
    for (const prefix of acc) {
      for (const option of options) next.push(prefix ? `${prefix}+${option}` : option);
    }
    acc = next;
  }
  return acc.map((s) => s.toLowerCase());
}

// 生成带平台键帽与搜索索引的渲染数据（不修改 SHORTCUT_GROUPS）。
export function buildShortcutGroups({
  isMac = defaultIsMac(),
  screenshotAccelerator = DEFAULT_SCREENSHOT_ACCELERATOR,
} = {}) {
  const accel = String(screenshotAccelerator || '').trim() || DEFAULT_SCREENSHOT_ACCELERATOR;
  return SHORTCUT_GROUPS.map((group) => ({
    id: group.id,
    title: group.title,
    items: group.items.map((item) => {
      const isScreenshot = item.kind === 'screenshot-hotkey';
      const combos = isScreenshot ? [accel] : item.combos;
      const keysText = combos.map((combo) => formatAccelerator(combo, isMac)).join(' / ');
      const rawAccelerator = isScreenshot ? accel : '';
      const forms = new Set();
      for (const combo of combos) {
        forms.add(combo.toLowerCase());
        for (const form of comboSearchForms(combo)) forms.add(form);
      }
      if (rawAccelerator) forms.add(rawAccelerator.toLowerCase());
      const searchText = [
        item.name,
        item.note || '',
        group.title,
        keysText,
        rawAccelerator,
        ...forms,
      ].join(' ').toLowerCase();
      return {
        id: item.id,
        name: item.name,
        note: item.note || '',
        keysText,
        rawAccelerator,
        combos,
        searchText,
      };
    }),
  }));
}

// 按动作名、说明、分组名与按键字符串过滤（大小写不敏感）；无命中分组自动隐藏，空查询返回全部。
export function filterShortcutGroups(groups, query) {
  const trimmed = String(query || '').trim();
  if (!trimmed) return groups;
  const lowered = trimmed.toLowerCase();
  const queryTokens = parseQueryTokens(trimmed);
  const canKeyMatch = queryTokens.length > 0 && queryTokens.every((t) => /^[a-z0-9]+$/.test(t));
  return groups
    .map((group) => {
      if (group.title.toLowerCase().includes(lowered)) return group;
      const items = group.items.filter((item) => {
        if (item.searchText.includes(lowered)) return true;
        if (!canKeyMatch) return false;
        return item.combos.some((combo) => comboMatchesQuery(combo, queryTokens));
      });
      return items.length === group.items.length ? group : { ...group, items };
    })
    .filter((group) => group.items.length > 0);
}
