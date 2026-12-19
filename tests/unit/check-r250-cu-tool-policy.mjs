#!/usr/bin/env node
// r250 T3 —— 工具策略表(0.76.7 单源快照):开放 41 / 不开放 22 / 全部 63、输入类参数分类、
// SDK allowedTools/disallowedTools 派生、自备驱动的 inputSchema 兜底约束。
// 零外部服务、零真实家目录。
//
// 跑法:node tests/unit/check-r250-cu-tool-policy.mjs
import assert from 'node:assert/strict';
import {
  ACCESS_MCP_TOOL_NAMES, ALLOWED_TOOLS, ALL_TOOL_NAMES, CLOSED_TOOL_NAMES, DISALLOWED_TOOLS,
  FOREGROUND_FALLBACK_TOOL_NAMES, INPUT_TOOL_NAMES, LOCKED_DRIVER_VERSION, MCP_TOOL_PREFIX,
  NON_INPUT_OPEN_TOOL_NAMES, OPEN_MCP_TOOL_NAMES, OPEN_TOOL_NAMES, SCOPE_TOOL_NAMES, TOOL_TABLE,
  disallowedToolsFor, foregroundOffPolicyParts, foregroundOnPolicyParts, isOpenTool, openToolNamesFor,
  policyRulesFor, toolConstraintFlags, toolTableEntry,
} from '../../server/computer-use/cu-tool-policy.js';

let passed = 0;
let failed = 0;
function check(id, title, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${id} ${title}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${id} ${title}\n     ${e.message}`);
  }
}

const INTERFACE_OPEN = [
  'list_apps', 'list_windows', 'get_window_state', 'verify_state', 'launch_app', 'kill_app',
  'bring_to_front', 'set_window_frame', 'invoke_menu', 'click', 'double_click', 'right_click', 'drag',
  'type_text', 'press_key', 'hotkey', 'set_value', 'scroll', 'clipboard_read', 'clipboard_write',
  'get_screen_size', 'get_desktop_state', 'get_cursor_position', 'move_cursor', 'check_permissions',
  'get_accessibility_tree', 'zoom', 'page', 'get_browser_state', 'browser_prepare', 'browser_navigate',
  'browser_click', 'browser_type', 'browser_select', 'browser_dialog', 'browser_pointer', 'start_session',
  'get_session', 'end_session', 'get_guide', 'run_steps',
];
const INTERFACE_CLOSED = [
  'agent_display', 'set_agent_cursor_enabled', 'set_agent_cursor_motion', 'set_agent_cursor_theme',
  'set_agent_cursor_badge', 'get_agent_cursor_state', 'health_report', 'get_config', 'set_config',
  'browser_motion_policy', 'browser_set_input_files', 'browser_download', 'start_recording',
  'stop_recording', 'get_recording_state', 'replay_trajectory', 'install_ffmpeg', 'list_sessions',
  'run_script', 'check_for_update', 'install_extension', 'parse_visual_regions',
];
const DELIVERY = [
  'invoke_menu', 'click', 'double_click', 'right_click', 'drag', 'type_text', 'press_key', 'hotkey',
  'scroll', 'move_cursor', 'browser_prepare', 'browser_click', 'browser_dialog', 'browser_pointer',
  'run_steps',
];
const SCOPE = ['click', 'drag', 'type_text', 'press_key', 'hotkey', 'scroll', 'move_cursor'];

check('P01', '锁定版本 0.76.7;表 63 项、开放 41、不开放 22,两集合无交集且并集等于全表', () => {
  assert.equal(LOCKED_DRIVER_VERSION, '0.76.7');
  assert.equal(TOOL_TABLE.length, 63);
  assert.equal(OPEN_TOOL_NAMES.length, 41);
  assert.equal(CLOSED_TOOL_NAMES.length, 22);
  assert.equal(ALL_TOOL_NAMES.length, 63);
  assert.deepEqual([...OPEN_TOOL_NAMES], INTERFACE_OPEN);
  assert.deepEqual([...CLOSED_TOOL_NAMES], INTERFACE_CLOSED);
  const openSet = new Set(OPEN_TOOL_NAMES);
  const closedSet = new Set(CLOSED_TOOL_NAMES);
  assert.equal([...openSet].filter((n) => closedSet.has(n)).length, 0, '开放与不开放有交集');
  assert.equal(new Set(ALL_TOOL_NAMES).size, 63, '工具表有重名');
  assert.deepEqual([...ALL_TOOL_NAMES].sort(), [...openSet, ...closedSet].sort());
  for (const entry of TOOL_TABLE) {
    assert.equal(typeof entry.open, 'boolean');
    assert.equal(isOpenTool(entry.name), entry.open);
    assert.equal(toolTableEntry(entry.name), entry);
  }
  assert.equal(toolTableEntry('nonexistent_tool'), null);
  assert.equal(isOpenTool('nonexistent_tool'), false);
});

check('P02', '输入类 15 / scope 7 / foreground_fallback 1 与 INTERFACE §4、E5 实测一致', () => {
  assert.deepEqual([...INPUT_TOOL_NAMES].sort(), [...DELIVERY].sort());
  assert.deepEqual([...INPUT_TOOL_NAMES], DELIVERY, '输入类顺序应与开放清单顺序一致');
  assert.equal(INPUT_TOOL_NAMES.length, 15);
  assert.deepEqual([...SCOPE_TOOL_NAMES].sort(), [...SCOPE].sort());
  assert.equal(SCOPE_TOOL_NAMES.length, 7);
  assert.deepEqual([...FOREGROUND_FALLBACK_TOOL_NAMES], ['run_steps']);
  for (const n of SCOPE) assert.ok(INPUT_TOOL_NAMES.includes(n), `${n} scope 工具必须在输入类里`);
  assert.ok(!INPUT_TOOL_NAMES.includes('set_value'), 'set_value 无 delivery_mode,不在输入类');
  assert.equal(INPUT_TOOL_NAMES.length + NON_INPUT_OPEN_TOOL_NAMES.length, 41);
  assert.equal(NON_INPUT_OPEN_TOOL_NAMES.length, 26);
  assert.ok(NON_INPUT_OPEN_TOOL_NAMES.includes('bring_to_front'));
  for (const entry of TOOL_TABLE) {
    assert.equal(entry.deliveryMode, DELIVERY.includes(entry.name), `${entry.name} deliveryMode 分类不符`);
    assert.equal(entry.scope, SCOPE.includes(entry.name), `${entry.name} scope 分类不符`);
    assert.equal(entry.foregroundFallback, entry.name === 'run_steps', `${entry.name} foregroundFallback 分类不符`);
    if (!entry.open) {
      assert.equal(entry.deliveryMode || entry.scope || entry.foregroundFallback, false, `${entry.name} 不开放不应带约束分类`);
    }
  }
});

check('P03', 'disallowedTools 22 个带前缀;allowedTools 43 个(41 开放 + request_access/list_granted),交集空', () => {
  assert.equal(MCP_TOOL_PREFIX, 'mcp__ccgui-computer-use__');
  assert.equal(DISALLOWED_TOOLS.length, 22);
  assert.deepEqual([...DISALLOWED_TOOLS], INTERFACE_CLOSED.map((n) => `mcp__ccgui-computer-use__${n}`));
  assert.equal(OPEN_MCP_TOOL_NAMES.length, 41);
  assert.deepEqual([...OPEN_MCP_TOOL_NAMES], INTERFACE_OPEN.map((n) => `mcp__ccgui-computer-use__${n}`));
  assert.deepEqual([...ACCESS_MCP_TOOL_NAMES], ['mcp__ccgui-cu-access__request_access', 'mcp__ccgui-cu-access__list_granted']);
  assert.equal(ALLOWED_TOOLS.length, 43);
  assert.deepEqual([...ALLOWED_TOOLS], [...OPEN_MCP_TOOL_NAMES, ...ACCESS_MCP_TOOL_NAMES]);
  const disallowed = new Set(DISALLOWED_TOOLS);
  assert.equal(ALLOWED_TOOLS.filter((n) => disallowed.has(n)).length, 0, 'allowed 与 disallowed 有交集');
  assert.equal(new Set([...ALLOWED_TOOLS, ...DISALLOWED_TOOLS]).size, 43 + 22, '43+22 应无重复');
  for (const n of DISALLOWED_TOOLS) assert.ok(n.startsWith('mcp__ccgui-computer-use__'), n);
});

check('P04', '自备/更新驱动:只开放表中同名工具,未知新工具与不开放工具进 disallowedTools', () => {
  const driver = ['zoom', 'list_apps', 'new_magic_tool', 'click', 'run_script', 'another_new'];
  assert.deepEqual(openToolNamesFor(driver), ['list_apps', 'click', 'zoom'], '只保留表中开放的同名工具且按表顺序');
  assert.deepEqual(openToolNamesFor(new Set(driver)), ['list_apps', 'click', 'zoom']);
  const dis = disallowedToolsFor(driver);
  assert.ok(dis.includes('mcp__ccgui-computer-use__new_magic_tool'));
  assert.ok(dis.includes('mcp__ccgui-computer-use__another_new'));
  assert.ok(dis.includes('mcp__ccgui-computer-use__run_script'));
  assert.ok(!dis.includes('mcp__ccgui-computer-use__click'));
  assert.ok(!dis.includes('mcp__ccgui-computer-use__zoom'));
  assert.equal(dis.length, 22 + 2);
  assert.equal(new Set(dis).size, dis.length);
  // 不传参数 = 锁定版本快照
  assert.deepEqual(disallowedToolsFor(), [...DISALLOWED_TOOLS]);
  assert.deepEqual(openToolNamesFor(), [...OPEN_TOOL_NAMES]);
});

check('P05', 'inputSchema 兜底:快照表没列出的 delivery_mode/scope/foreground_fallback 也纳入约束', () => {
  // 快照里 set_value 是非输入类;自定义驱动 schema 说它有 delivery_mode + scope
  const inputSchemas = {
    set_value: { type: 'object', properties: { delivery_mode: { type: 'string' }, scope: { type: 'string' }, value: {} } },
    click: { properties: { delivery_mode: {}, scope: {}, foreground_fallback: {} } },
    run_script: { properties: { delivery_mode: {} } }, // 不开放工具不加规则
    new_magic_tool: { properties: { delivery_mode: {} } }, // 未知工具不加规则
  };
  assert.deepEqual(toolConstraintFlags('set_value', { inputSchemas }), {
    deliveryMode: true, scope: true, foregroundFallback: false,
  });
  assert.deepEqual(toolConstraintFlags('click', { inputSchemas }), {
    deliveryMode: true, scope: true, foregroundFallback: true,
  });
  assert.equal(toolConstraintFlags('run_script', { inputSchemas }), null);
  assert.equal(toolConstraintFlags('new_magic_tool', { inputSchemas }), null);
  const rules = policyRulesFor({ inputSchemas });
  const byTool = new Map(rules.map((r) => [r.tool, r]));
  assert.equal(rules.length, 16, '快照 15 个里 set_value 新进为约束工具');
  assert.deepEqual(byTool.get('set_value').constraints, {
    delivery_mode: { optional: true, allowed: ['background'] },
    scope: { optional: true, allowed: ['window'] },
  });
  assert.deepEqual(byTool.get('click').constraints, {
    delivery_mode: { optional: true, allowed: ['background'] },
    scope: { optional: true, allowed: ['window'] },
    foreground_fallback: { optional: true, allowed: [] },
  });
  assert.equal(byTool.has('run_script'), false);
  assert.equal(byTool.has('new_magic_tool'), false);
  // 无 schema / 空 schema 时回落到 0.76.7 快照表
  assert.deepEqual(policyRulesFor(), policyRulesFor({ inputSchemas: [] }));
  assert.equal(policyRulesFor().length, 15);
  // 支持 tools/list 数组形态 {name, inputSchema:{properties}}
  const arrayRules = policyRulesFor({
    inputSchemas: [{ name: 'set_value', inputSchema: { type: 'object', properties: { delivery_mode: {} } } }],
  });
  assert.equal(arrayRules.length, 16);
  assert.ok(arrayRules.some((r) => r.tool === 'set_value' && r.constraints.delivery_mode));
});

check('P06', '前台关闭:allow.tools 25 个非输入(去 bring_to_front)+ rules 15 条 + deny run_script/bring_to_front', () => {
  const parts = foregroundOffPolicyParts();
  assert.equal(parts.allowTools.length, 25);
  assert.ok(!parts.allowTools.includes('bring_to_front'));
  for (const n of NON_INPUT_OPEN_TOOL_NAMES) {
    if (n !== 'bring_to_front') assert.ok(parts.allowTools.includes(n), `${n} 应在 allow.tools`);
  }
  assert.deepEqual(parts.allowTools, [
    'list_apps', 'list_windows', 'get_window_state', 'verify_state', 'launch_app', 'kill_app',
    'set_window_frame', 'set_value', 'clipboard_read', 'clipboard_write', 'get_screen_size',
    'get_desktop_state', 'get_cursor_position', 'check_permissions', 'get_accessibility_tree', 'zoom',
    'page', 'get_browser_state', 'browser_navigate', 'browser_type', 'browser_select', 'start_session',
    'get_session', 'end_session', 'get_guide',
  ]);
  assert.equal(parts.rules.length, 15);
  assert.deepEqual(parts.rules.map((r) => r.tool), DELIVERY);
  for (const rule of parts.rules) {
    assert.deepEqual(rule.constraints.delivery_mode, { optional: true, allowed: ['background'] });
    assert.equal('scope' in rule.constraints, SCOPE.includes(rule.tool), `${rule.tool} scope 约束缺失或多出`);
    if (SCOPE.includes(rule.tool)) assert.deepEqual(rule.constraints.scope, { optional: true, allowed: ['window'] });
    assert.equal('foreground_fallback' in rule.constraints, rule.tool === 'run_steps');
    if (rule.tool === 'run_steps') {
      assert.deepEqual(rule.constraints.foreground_fallback, { optional: true, allowed: [] });
    }
  }
  assert.deepEqual(parts.denyTools, ['run_script', 'bring_to_front']);
  assert.equal(new Set([...parts.allowTools, ...parts.rules.map((r) => r.tool)]).size, 40);
  assert.ok(!parts.allowTools.includes('set_value') === false, 'set_value 无 delivery_mode,留在 allow.tools');
  assert.ok(!parts.rules.some((r) => r.tool === 'set_value'));
});

check('P07', '前台开启:allow.tools 为全部 41 个开放工具,无规则无 deny', () => {
  const parts = foregroundOnPolicyParts();
  assert.deepEqual(parts.allowTools, [...OPEN_TOOL_NAMES]);
  assert.equal(parts.allowTools.length, 41);
  assert.equal('rules' in parts, false);
  assert.equal('denyTools' in parts, false);
  // 自备驱动过滤同样生效
  assert.deepEqual(foregroundOnPolicyParts({ availableTools: ['get_guide', 'list_apps'] }).allowTools, ['list_apps', 'get_guide']);
  const off = foregroundOffPolicyParts({ availableTools: ['get_guide', 'click', 'set_value'] });
  assert.deepEqual(off.allowTools, ['set_value', 'get_guide']);
  assert.deepEqual(off.rules.map((r) => r.tool), ['click']);
});

check('P08', 'toNameSet 经公开函数:Map 取 keys 可用;其它类型或含非字符串项抛 TypeError 不静默退回全表', () => {
  const mapTools = new Map([['zoom', {}], ['list_apps', {}], ['new_magic_tool', {}]]);
  assert.deepEqual(openToolNamesFor(mapTools), ['list_apps', 'zoom']);
  const disMap = disallowedToolsFor(mapTools);
  assert.ok(disMap.includes('mcp__ccgui-computer-use__new_magic_tool'));
  assert.equal(disMap.length, 22 + 1);
  assert.deepEqual(openToolNamesFor(new Map()), []);
  for (const bad of [42, 'click', true, {}, () => {}, Symbol('x')]) {
    assert.throws(() => openToolNamesFor(bad), TypeError, `openToolNamesFor 应拒绝 ${String(typeof bad)}`);
    assert.throws(() => disallowedToolsFor(bad), TypeError, `disallowedToolsFor 应拒绝 ${String(typeof bad)}`);
  }
  for (const bad of [[1], ['click', null], new Set(['click', 2]), new Map([['click', {}], [3, {}]])]) {
    assert.throws(() => openToolNamesFor(bad), TypeError, '含非字符串项应抛 TypeError');
    assert.throws(() => disallowedToolsFor(bad), TypeError, '含非字符串项应抛 TypeError');
  }
  assert.throws(() => foregroundOffPolicyParts({ availableTools: [null] }), TypeError);
  assert.throws(() => foregroundOnPolicyParts({ availableTools: 123 }), TypeError);
  // null/undefined 仍表示按锁定版本快照
  assert.deepEqual(openToolNamesFor(null), [...OPEN_TOOL_NAMES]);
  assert.deepEqual(openToolNamesFor(undefined), [...OPEN_TOOL_NAMES]);
  assert.deepEqual(disallowedToolsFor(null), [...DISALLOWED_TOOLS]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
