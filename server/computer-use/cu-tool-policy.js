// 电脑操控(cua-driver 0.76.7)的工具单源表:开放/不开放、输入类参数分类、SDK 名单与策略规则都从这里派生。
//
// 为什么集中一张表:INTERFACE §4 的 41 个开放工具、22 个 disallowedTools、41+2 个 allowedTools、清单
// allow.tools 与前台关闭策略的规则必须同源,分处维护迟早出现「列在 allow 却被 policy deny」之类的漂移。
//
// 自备/更新驱动(版本不符仍允许使用):只开放表中同名工具,表中不开放或未知的新工具一律不开放。
// 清单与策略按锁定版本 0.76.7 的工具表生成,运行时未读取自备驱动的 tools/list;新版本若给表内工具
// 新增 delivery_mode/scope/foreground_fallback 参数,策略不保证能约束(见 docs/computer-use.md 已知边界)。

export const LOCKED_DRIVER_VERSION = '0.76.7';

export const MCP_SERVER_NAME = 'ccgui-computer-use';
export const ACCESS_MCP_SERVER_NAME = 'ccgui-cu-access';
export const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
export const ACCESS_MCP_TOOL_PREFIX = `mcp__${ACCESS_MCP_SERVER_NAME}__`;

// INTERFACE §4 开放给模型的 41 个工具(顺序即清单/策略里的输出顺序)。
const OPEN_NAMES = [
  'list_apps', 'list_windows', 'get_window_state', 'verify_state', 'launch_app', 'kill_app',
  'bring_to_front', 'set_window_frame', 'invoke_menu', 'click', 'double_click', 'right_click', 'drag',
  'type_text', 'press_key', 'hotkey', 'set_value', 'scroll', 'clipboard_read', 'clipboard_write',
  'get_screen_size', 'get_desktop_state', 'get_cursor_position', 'move_cursor', 'check_permissions',
  'get_accessibility_tree', 'zoom', 'page', 'get_browser_state', 'browser_prepare', 'browser_navigate',
  'browser_click', 'browser_type', 'browser_select', 'browser_dialog', 'browser_pointer', 'start_session',
  'get_session', 'end_session', 'get_guide', 'run_steps',
];

// INTERFACE §4 经 SDK disallowedTools 去掉的 22 个工具。
const CLOSED_NAMES = [
  'agent_display', 'set_agent_cursor_enabled', 'set_agent_cursor_motion', 'set_agent_cursor_theme',
  'set_agent_cursor_badge', 'get_agent_cursor_state', 'health_report', 'get_config', 'set_config',
  'browser_motion_policy', 'browser_set_input_files', 'browser_download', 'start_recording',
  'stop_recording', 'get_recording_state', 'replay_trajectory', 'install_ffmpeg', 'list_sessions',
  'run_script', 'check_for_update', 'install_extension', 'parse_visual_regions',
];

// 0.76.7 tools/list 实测(E5):顶层 inputSchema 含这些属性的工具。
const DELIVERY_MODE_TOOLS = new Set([
  'invoke_menu', 'click', 'double_click', 'right_click', 'drag', 'type_text', 'press_key', 'hotkey',
  'scroll', 'move_cursor', 'browser_prepare', 'browser_click', 'browser_dialog', 'browser_pointer',
  'run_steps',
]);
const SCOPE_TOOLS = new Set(['click', 'drag', 'type_text', 'press_key', 'hotkey', 'scroll', 'move_cursor']);
const FOREGROUND_FALLBACK_TOOLS = new Set(['run_steps']);

/** 唯一一张工具表。open 决定是否开放;deliveryMode/scope/foregroundFallback 供前台关闭策略生成规则。 */
export const TOOL_TABLE = Object.freeze([
  ...OPEN_NAMES.map((name) => Object.freeze({
    name,
    open: true,
    deliveryMode: DELIVERY_MODE_TOOLS.has(name),
    scope: SCOPE_TOOLS.has(name),
    foregroundFallback: FOREGROUND_FALLBACK_TOOLS.has(name),
  })),
  ...CLOSED_NAMES.map((name) => Object.freeze({
    name, open: false, deliveryMode: false, scope: false, foregroundFallback: false,
  })),
]);

/** 开放清单中的 8 个内置浏览器工具;开启 disableBrowserTools 时统一从此单源排除并并入禁用名单。 */
export const BROWSER_OPEN_TOOL_NAMES = Object.freeze([
  'get_browser_state', 'browser_prepare', 'browser_navigate', 'browser_click',
  'browser_type', 'browser_select', 'browser_dialog', 'browser_pointer',
]);
const BROWSER_OPEN_TOOL_SET = new Set(BROWSER_OPEN_TOOL_NAMES);

/** 开放工具名(41 个,INTERFACE §4 顺序);清单 allow.tools 与允许名单都取它。 */
export const OPEN_TOOL_NAMES = Object.freeze(OPEN_NAMES);
/** 不开放工具名(22 个);SDK disallowedTools 取它。 */
export const CLOSED_TOOL_NAMES = Object.freeze(CLOSED_NAMES);
/** 0.76.7 全部工具(63 个)。 */
export const ALL_TOOL_NAMES = Object.freeze([...OPEN_NAMES, ...CLOSED_NAMES]);
/** 输入类开放工具(含顶层 delivery_mode 的 15 个);前台关闭策略逐一把它们放进 allow.rules。 */
export const INPUT_TOOL_NAMES = Object.freeze(OPEN_NAMES.filter((n) => DELIVERY_MODE_TOOLS.has(n)));
/** 非输入类开放工具(25 个);前台关闭策略把它们直接放进 allow.tools。 */
export const NON_INPUT_OPEN_TOOL_NAMES = Object.freeze(OPEN_NAMES.filter((n) => !DELIVERY_MODE_TOOLS.has(n)));
/** 含顶层 scope 的开放工具(7 个):须同时约束 scope:[window],否则省略 delivery_mode 的 desktop 调用按前台执行。 */
export const SCOPE_TOOL_NAMES = Object.freeze(OPEN_NAMES.filter((n) => SCOPE_TOOLS.has(n)));
/** 含 foreground_fallback 的开放工具(1 个:run_steps):须约束为 allowed:[]。 */
export const FOREGROUND_FALLBACK_TOOL_NAMES = Object.freeze(OPEN_NAMES.filter((n) => FOREGROUND_FALLBACK_TOOLS.has(n)));

/** 前台关闭策略固定 deny 的工具:run_script 不开放;bring_to_front 移出 allow 并显式拒绝(E5 实测)。 */
export const FOREGROUND_OFF_DENIED_TOOL_NAMES = Object.freeze(['run_script', 'bring_to_front']);

const PREFIXED_OPEN = OPEN_NAMES.map((n) => `${MCP_TOOL_PREFIX}${n}`);
export const OPEN_MCP_TOOL_NAMES = Object.freeze(PREFIXED_OPEN);
export const ACCESS_TOOL_NAMES = Object.freeze(['request_access', 'list_granted']);
export const ACCESS_MCP_TOOL_NAMES = Object.freeze(ACCESS_TOOL_NAMES.map((n) => `${ACCESS_MCP_TOOL_PREFIX}${n}`));
/** SDK allowedTools:41 个开放工具 + ccgui-cu-access 的两个工具(E6/M03,共 43)。 */
export const ALLOWED_TOOLS = Object.freeze([...PREFIXED_OPEN, ...ACCESS_MCP_TOOL_NAMES]);
/** SDK disallowedTools:22 个不开放工具(0.76.7 快照)。 */
export const DISALLOWED_TOOLS = Object.freeze(CLOSED_NAMES.map((n) => `${MCP_TOOL_PREFIX}${n}`));

const TABLE_BY_NAME = new Map(TOOL_TABLE.map((entry) => [entry.name, entry]));

/** 按名字取表项;未知工具返回 null。 */
export function toolTableEntry(name) {
  return typeof name === 'string' ? TABLE_BY_NAME.get(name) || null : null;
}

/** 是否属于开放清单。 */
export function isOpenTool(name) {
  return typeof name === 'string' && OPEN_NAMES.includes(name);
}

/**
 * 把 availableTools 规范成工具名集合:null/undefined 返回 null(表示按锁定版本快照);
 * Set、Array、Map(取 keys)可用;其它类型或含非字符串项一律抛 TypeError,不静默退回全表。
 */
function toNameSet(names) {
  if (names === null || names === undefined) return null;
  let items;
  if (names instanceof Set) items = [...names];
  else if (Array.isArray(names)) items = names;
  else if (names instanceof Map) items = [...names.keys()];
  else throw new TypeError('availableTools 只接受 Set、Array、Map 或 null/undefined');
  for (const n of items) {
    if (typeof n !== 'string') throw new TypeError('availableTools 中的工具名必须是字符串');
  }
  return names instanceof Set ? names : new Set(items);
}

/**
 * 当前驱动实际提供的工具名里,表内开放的那部分(保持表顺序)。不传 availableTools 时视为锁定版本,返回全部 41。
 * 自备驱动缺少某工具时清单/策略不再列它;表中不开放与未知的新工具永远不会出现在这里。
 * 开启 disableBrowserTools 时排除 8 个内置浏览器工具。
 */
export function openToolNamesFor(availableTools = null, { disableBrowserTools = false } = {}) {
  const set = toNameSet(availableTools);
  const base = set ? OPEN_NAMES.filter((n) => set.has(n)) : [...OPEN_TOOL_NAMES];
  if (disableBrowserTools === true) return base.filter((n) => !BROWSER_OPEN_TOOL_SET.has(n));
  return base;
}

/**
 * SDK allowedTools(带前缀的开放工具 + ccgui-cu-access 的两个工具)。
 * 开启 disableBrowserTools 时排除 8 个内置浏览器工具。
 */
export function allowedToolsFor(availableTools = null, { disableBrowserTools = false } = {}) {
  return [
    ...openToolNamesFor(availableTools, { disableBrowserTools }).map((n) => `${MCP_TOOL_PREFIX}${n}`),
    ...ACCESS_MCP_TOOL_NAMES,
  ];
}

/**
 * SDK disallowedTools(带 mcp__ccgui-computer-use__ 前缀)。
 * 不传 availableTools:返回表中 22 个不开放工具(开启 disableBrowserTools 时再并入 8 个内置浏览器工具)。
 * 传驱动 tools/list 的名字集合:表中不开放的仍全部列入(即便当前版本没有),未知新工具也一并列入(不开放)。
 */
export function disallowedToolsFor(availableTools = null, { disableBrowserTools = false } = {}) {
  const set = toNameSet(availableTools);
  const names = [...CLOSED_NAMES];
  if (disableBrowserTools === true) {
    for (const n of BROWSER_OPEN_TOOL_NAMES) if (!names.includes(n)) names.push(n);
  }
  if (set) {
    const unknown = [...set].filter((n) => !TABLE_BY_NAME.has(n)).sort();
    for (const n of unknown) if (!names.includes(n)) names.push(n);
  }
  return names.map((n) => `${MCP_TOOL_PREFIX}${n}`);
}

/** 从 inputSchema(或它的 properties 映射 / 属性名数组)取顶层属性名集合;取不到返回空集。 */
export function schemaPropertyNames(schema) {
  if (!schema) return new Set();
  if (schema instanceof Set) return new Set(schema);
  if (Array.isArray(schema)) return new Set(schema.filter((k) => typeof k === 'string'));
  if (typeof schema !== 'object') return new Set();
  if (schema.inputSchema && typeof schema.inputSchema === 'object') return schemaPropertyNames(schema.inputSchema);
  if (schema.properties && typeof schema.properties === 'object') return new Set(Object.keys(schema.properties));
  // 已有一层 schema 元信息但没有 properties:视为空,不把元信息键误当参数名。
  if ('type' in schema || '$schema' in schema || 'oneOf' in schema || 'anyOf' in schema || 'required' in schema) {
    return new Set();
  }
  // 直接传了某工具的 properties 映射({delivery_mode:{...}, ...})。
  const keys = Object.keys(schema);
  return new Set(keys);
}

/** 把各种形态的 tools/list 输入整理成 Map<toolName, Set<propertyName>>。 */
function normalizeInputSchemas(inputSchemas) {
  const out = new Map();
  if (!inputSchemas) return out;
  if (Array.isArray(inputSchemas)) {
    for (const item of inputSchemas) {
      if (!item || typeof item !== 'object' || typeof item.name !== 'string') continue;
      out.set(item.name, schemaPropertyNames(item.inputSchema || item.properties || item));
    }
    return out;
  }
  const entries = inputSchemas instanceof Map ? [...inputSchemas.entries()] : Object.entries(inputSchemas);
  for (const [name, schema] of entries) {
    if (typeof name === 'string') out.set(name, schemaPropertyNames(schema));
  }
  return out;
}

/** 某开放工具的约束标志:快照表 ∪ 驱动 inputSchema 顶层属性(取并集,宁可多约束也不漏)。 */
export function toolConstraintFlags(name, { inputSchemas = null } = {}) {
  const entry = TABLE_BY_NAME.get(name);
  if (!entry || !entry.open) return null;
  const schemaMap = normalizeInputSchemas(inputSchemas);
  const props = schemaMap.get(name) || null;
  const deliveryMode = entry.deliveryMode || Boolean(props && props.has('delivery_mode'));
  const scope = entry.scope || Boolean(props && props.has('scope'));
  const foregroundFallback = entry.foregroundFallback || Boolean(props && props.has('foreground_fallback'));
  if (!deliveryMode && !scope && !foregroundFallback) return null;
  return { deliveryMode, scope, foregroundFallback };
}

/**
 * 前台关闭策略的 allow.rules:对每个需要约束的开放工具给出 {tool, constraints}。
 * 约束键与 0.76.7 实测格式一致(E5):delivery_mode:[background]、scope:[window]、foreground_fallback:[]。
 */
export function policyRulesFor({ inputSchemas = null, availableTools = null, disableBrowserTools = false } = {}) {
  const open = openToolNamesFor(availableTools, { disableBrowserTools });
  const rules = [];
  for (const tool of open) {
    const flags = toolConstraintFlags(tool, { inputSchemas });
    if (!flags) continue;
    const constraints = {};
    if (flags.deliveryMode) constraints.delivery_mode = { optional: true, allowed: ['background'] };
    if (flags.scope) constraints.scope = { optional: true, allowed: ['window'] };
    if (flags.foregroundFallback) constraints.foreground_fallback = { optional: true, allowed: [] };
    rules.push({ tool, constraints });
  }
  return rules;
}

// 兼容对象形态({ availableTools, inputSchemas, disableBrowserTools })与位置形态(availableTools, { disableBrowserTools, inputSchemas })。
function parsePolicyPartsArgs(first, second) {
  if (second !== undefined) {
    const opts = second && typeof second === 'object' ? second : {};
    return {
      availableTools: first ?? null,
      inputSchemas: opts.inputSchemas ?? null,
      disableBrowserTools: opts.disableBrowserTools === true,
    };
  }
  if (first === undefined || first === null) {
    return { availableTools: null, inputSchemas: null, disableBrowserTools: false };
  }
  if (typeof first === 'object' && !Array.isArray(first) && !(first instanceof Set) && !(first instanceof Map)) {
    return {
      availableTools: first.availableTools ?? null,
      inputSchemas: first.inputSchemas ?? null,
      disableBrowserTools: first.disableBrowserTools === true,
    };
  }
  return { availableTools: first, inputSchemas: null, disableBrowserTools: false };
}

/**
 * 前台关闭策略的全部组成:allow.tools(非输入开放工具,去掉 bring_to_front)、allow.rules、
 * deny.tools(run_script 与 bring_to_front)。
 */
export function foregroundOffPolicyParts(first = null, second = undefined) {
  const { inputSchemas, availableTools, disableBrowserTools } = parsePolicyPartsArgs(first, second);
  const open = openToolNamesFor(availableTools, { disableBrowserTools });
  const rules = policyRulesFor({ inputSchemas, availableTools, disableBrowserTools });
  const ruleNames = new Set(rules.map((r) => r.tool));
  const allowTools = open.filter((n) => !ruleNames.has(n) && n !== 'bring_to_front');
  return {
    allowTools,
    rules,
    denyTools: [...FOREGROUND_OFF_DENIED_TOOL_NAMES],
  };
}

/** 前台开启策略:全部开放工具直接进 allow.tools,不带约束、不 deny bring_to_front。 */
export function foregroundOnPolicyParts(first = null, second = undefined) {
  const { availableTools, disableBrowserTools } = parsePolicyPartsArgs(first, second);
  return { allowTools: openToolNamesFor(availableTools, { disableBrowserTools }) };
}
