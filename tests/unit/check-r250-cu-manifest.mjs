#!/usr/bin/env node
// r250 T3 —— 清单 YAML v3 与策略 YAML 生成(cu-manifest.js):组合覆盖、禁止名单二次过滤、
// bundle_id / Windows executable 分支、CJK/空格路径引号、YAML 结构可解析、前台开关两种策略。
// 零外部服务、零真实家目录;测试自带只认本序列化器输出子集的 YAML 解析器(不引第三方库)。
//
// 跑法:node tests/unit/check-r250-cu-manifest.mjs
import assert from 'node:assert/strict';
import {
  buildManifest, buildPolicy, generateManifestYaml, generatePolicyYaml, manifestToYaml, policyToYaml,
  yamlScalar,
} from '../../server/computer-use/cu-manifest.js';
import { OPEN_TOOL_NAMES } from '../../server/computer-use/cu-tool-policy.js';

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

// ── 极简 YAML 子集解析器(映射 / 块序列 / 行内列表 / 单双引号标量 / 布尔 / 数字) ──────────
function parseYaml(text) {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  let pos = 0;
  const peek = () => {
    if (pos >= lines.length) return null;
    const raw = lines[pos];
    const indent = raw.match(/^ */)[0].length;
    return { indent, content: raw.slice(indent), raw };
  };
  function splitKey(content, raw) {
    const m = /^([A-Za-z_][A-Za-z0-9_.-]*):(?:\s+(.*))?$/.exec(content);
    if (!m) throw new Error(`无法解析键: ${raw}`);
    return { key: m[1], rest: m[2] === undefined ? '' : m[2] };
  }
  function parseScalar(t, raw) {
    if (t.startsWith("'")) {
      if (!t.endsWith("'") || t.length < 2) throw new Error(`单引号未闭合: ${raw}`);
      const body = t.slice(1, -1);
      let out = '';
      for (let i = 0; i < body.length; i += 1) {
        if (body[i] === "'") {
          if (body[i + 1] === "'") { out += "'"; i += 1; } else throw new Error(`单引号内裸单引号: ${raw}`);
        } else out += body[i];
      }
      return out;
    }
    if (t.startsWith('"')) {
      if (!t.endsWith('"')) throw new Error(`双引号未闭合: ${raw}`);
      return JSON.parse(t);
    }
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (t === 'null' || t === '~') return null;
    if (/^-?\d+$/.test(t)) return Number(t);
    if (/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(t)) return t;
    throw new Error(`未加引号的标量不安全: ${JSON.stringify(t)} in ${raw}`);
  }
  function splitFlow(inner, raw) {
    const parts = [];
    let cur = '';
    let quote = null;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (quote) {
        cur += ch;
        if (quote === '"' && ch === '\\') { cur += inner[i + 1]; i += 1; }
        else if (ch === quote) {
          if (quote === "'" && inner[i + 1] === "'") { cur += inner[i + 1]; i += 1; } else quote = null;
        }
      } else if (ch === "'" || ch === '"') { quote = ch; cur += ch; }
      else if (ch === ',') { parts.push(cur.trim()); cur = ''; } else cur += ch;
    }
    if (quote) throw new Error(`行内列表引号未闭合: ${raw}`);
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }
  function parseValue(t, raw) {
    if (t === '[]') return [];
    if (t.startsWith('[') && t.endsWith(']')) {
      const inner = t.slice(1, -1).trim();
      if (!inner) return [];
      return splitFlow(inner, raw).map((s) => parseScalar(s, raw));
    }
    if (t.startsWith('{')) throw new Error(`未支持 flow map: ${raw}`);
    return parseScalar(t, raw);
  }
  function parseMapping(indent) {
    const map = {};
    for (;;) {
      const line = peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) throw new Error(`映射缩进异常: ${line.raw}`);
      if (line.content.startsWith('- ')) break;
      const { key, rest } = splitKey(line.content, line.raw);
      if (Object.prototype.hasOwnProperty.call(map, key)) throw new Error(`重复键 ${key}`);
      pos += 1;
      if (rest === '') {
        const next = peek();
        if (next && next.indent > indent) map[key] = parseBlock(next.indent);
        else map[key] = null;
      } else {
        map[key] = parseValue(rest, line.raw);
      }
    }
    return map;
  }
  function parseSequence(indent) {
    const arr = [];
    for (;;) {
      const line = peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) throw new Error(`序列缩进异常: ${line.raw}`);
      if (!line.content.startsWith('- ')) break;
      const rest = line.content.slice(2);
      pos += 1;
      if (/^[A-Za-z_][A-Za-z0-9_.-]*:(\s|$)/.test(rest)) {
        const obj = {};
        const { key, rest: val } = splitKey(rest, line.raw);
        if (val === '') {
          const next = peek();
          if (next && next.indent > indent) obj[key] = parseBlock(next.indent);
          else obj[key] = null;
        } else obj[key] = parseValue(val, line.raw);
        const next = peek();
        if (next && next.indent > indent) {
          if (next.indent !== indent + 2) throw new Error(`列表项内缩进异常: ${next.raw}`);
          const extra = parseMapping(indent + 2);
          for (const [k, v] of Object.entries(extra)) {
            if (Object.prototype.hasOwnProperty.call(obj, k)) throw new Error(`重复键 ${k}`);
            obj[k] = v;
          }
        }
        arr.push(obj);
      } else {
        arr.push(parseValue(rest, line.raw));
      }
    }
    return arr;
  }
  function parseBlock(indent) {
    const line = peek();
    if (!line || line.indent < indent) return null;
    if (line.indent !== indent) throw new Error(`缩进异常: ${line.raw}`);
    if (line.content.startsWith('- ')) return parseSequence(indent);
    return parseMapping(indent);
  }
  const root = parseBlock(0);
  if (pos !== lines.length) throw new Error(`未消费完: ${lines[pos]}`);
  return root;
}

check('M01', '空授权清单:v3、41 开放工具、无 apps、无剪贴板、仅 isolated 浏览器、display:false', () => {
  const input = {};
  const model = buildManifest(input);
  const yaml = generateManifestYaml(input);
  const parsed = parseYaml(yaml);
  assert.deepEqual(parsed, model, 'YAML 解析结果应与模型一致');
  assert.equal(parsed.version, 3);
  assert.deepEqual(parsed.allow.tools, [...OPEN_TOOL_NAMES]);
  assert.equal(parsed.allow.tools.length, 41);
  assert.deepEqual(parsed.resources.apps, []);
  assert.equal('clipboard' in parsed.resources, false);
  assert.deepEqual(parsed.resources.browser.profiles, [{ kind: 'isolated' }]);
  assert.deepEqual(parsed.resources.desktop, { display: false });
  assert.match(yaml, /^version: 3$/m);
  assert.match(yaml, /^ {2}apps: \[\]$/m);
  assert.match(yaml, /^ {4}display: false$/m);
});

check('M02', '全部开关 + 应用合并:screenScope/clipboard/browserProfile,应用含禁止项(二次过滤)与会话应用', () => {
  const grants = {
    version: 2,
    screenScope: { granted: true, grantedAt: '2026-01-01T00:00:00.000Z' },
    clipboard: { granted: true, grantedAt: '2026-01-01T00:00:00.000Z' },
    browserProfile: { granted: true, grantedAt: '2026-01-01T00:00:00.000Z' },
    foreground: { granted: false, grantedAt: null, expiresAt: null },
    apps: {
      'com.apple.TextEdit': { name: 'TextEdit', grantedAt: 't' },
      'com.apple.Terminal': { name: 'Terminal', grantedAt: 't' }, // 禁止:终端类
      'com.claudegui.desktop': { name: 'CC-GUI', grantedAt: 't' }, // 禁止:自身
      'com.apple.Notes': { name: 'Notes', grantedAt: 't' },
    },
  };
  const input = {
    grants,
    sessionApps: ['com.apple.Preview', { id: 'com.apple.Terminal', name: 'Terminal' }, { bundleId: 'com.apple.TextEdit' }],
    platformName: 'darwin',
  };
  const model = buildManifest(input);
  const yaml = generateManifestYaml(input);
  const parsed = parseYaml(yaml);
  assert.deepEqual(parsed, model);
  assert.deepEqual(parsed.resources.apps, [
    { bundle_id: 'com.apple.Notes', launch: true, windows: 'all', terminate: 'driver_launched' },
    { bundle_id: 'com.apple.Preview', launch: true, windows: 'all', terminate: 'driver_launched' },
    { bundle_id: 'com.apple.TextEdit', launch: true, windows: 'all', terminate: 'driver_launched' },
  ]);
  assert.deepEqual(parsed.resources.desktop, { display: true });
  assert.deepEqual(parsed.resources.clipboard, { system_clipboard: { content_kind: ['text'] } });
  assert.deepEqual(parsed.resources.browser.profiles, [{ kind: 'isolated' }, { kind: 'existing_profile' }]);
  assert.equal(parsed.resources.apps.some((a) => a.bundle_id === 'com.apple.Terminal' || a.bundle_id === 'com.claudegui.desktop'), false);
  assert.match(yaml, /content_kind:\n {8}- text/);
  assert.match(yaml, /- kind: existing_profile/);
});

check('M03', '只这个会话的剪贴板/浏览器与显式布尔覆盖;无应用也有 apps:[]', () => {
  const base = { grants: { version: 2, apps: {} }, platformName: 'darwin' };
  const a = parseYaml(generateManifestYaml({ ...base, sessionClipboard: true, sessionBrowserProfile: true }));
  assert.equal(a.resources.clipboard.system_clipboard.content_kind[0], 'text');
  assert.equal(a.resources.browser.profiles.length, 2);
  assert.equal(a.resources.desktop.display, false);
  const b = parseYaml(generateManifestYaml({
    ...base,
    clipboard: false,
    browserProfile: false,
    sessionClipboard: false,
    sessionBrowserProfile: false,
    screenScope: false,
    grants: { version: 2, clipboard: { granted: true }, browserProfile: { granted: true }, screenScope: { granted: true }, apps: {} },
  }));
  assert.equal('clipboard' in b.resources, false);
  assert.deepEqual(b.resources.browser.profiles, [{ kind: 'isolated' }]);
  assert.equal(b.resources.desktop.display, false);
  const c = parseYaml(generateManifestYaml({ ...base, screenScope: true }));
  assert.equal(c.resources.desktop.display, true);
});

check('M04', 'Windows 分支:executable 绝对路径、CJK/空格/反斜杠/单引号引号往返、禁止与去重', () => {
  const p1 = "C:\\Program Files (x86)\\应用 空间\\Editor.exe";
  const p2 = "C:\\Users\\O'Brien\\工具\\app.exe";
  const p3 = 'C:\\Windows\\System32\\cmd.exe'; // 禁止:终端类
  const grants = {
    version: 2,
    apps: {
      [p1]: { name: 'Editor', grantedAt: 't' },
      [p2]: { name: '工具', grantedAt: 't' },
      [p3]: { name: 'cmd', grantedAt: 't' },
      'c:/windows/system32/notepad.exe': { name: 'notepad', grantedAt: 't' },
      'C:\\Windows\\System32\\Notepad.exe': { name: 'Notepad 副本', grantedAt: 't' },
    },
  };
  const input = { grants, platformName: 'win32' };
  const model = buildManifest(input);
  const yaml = generateManifestYaml(input);
  const parsed = parseYaml(yaml);
  assert.deepEqual(parsed, model);
  const ids = parsed.resources.apps.map((a) => a.executable);
  assert.ok(ids.includes(p1), 'CJK/空格路径应原样往返');
  assert.ok(ids.includes(p2), '单引号路径应原样往返');
  assert.ok(!ids.includes(p3), 'cmd.exe 必须被禁止名单过滤');
  assert.equal(parsed.resources.apps.some((a) => 'bundle_id' in a), false, 'Windows 应写 executable');
  const normExe = (v) => v.replace(/\//g, '\\').toLowerCase();
  assert.equal(parsed.resources.apps.filter((a) => normExe(a.executable) === 'c:\\windows\\system32\\notepad.exe').length, 1, '归一化同路径应去重');
  assert.ok(ids.every((id) => typeof id === 'string'));
  // 文本层面:CJK/空格/反斜杠路径必须加引号
  assert.ok(yaml.includes(`'${p1}'`), `路径应带单引号: ${yaml}`);
  assert.ok(yaml.includes("'C:\\Users\\O''Brien\\工具\\app.exe'"), '单引号应双写');
  assert.match(yaml, /- executable: 'C:\\Program Files/);
});

check('M05', 'yamlScalar:保留词/空串/控制符/引号转义', () => {
  assert.equal(yamlScalar(true), 'true');
  assert.equal(yamlScalar(false), 'false');
  assert.equal(yamlScalar('com.apple.TextEdit'), 'com.apple.TextEdit');
  assert.equal(yamlScalar('true'), "'true'");
  assert.equal(yamlScalar('null'), "'null'");
  assert.equal(yamlScalar(''), "''");
  assert.equal(yamlScalar('a b'), "'a b'");
  assert.equal(yamlScalar("it's"), "'it''s'");
  assert.equal(yamlScalar('a\nb'), '"a\\nb"');
  assert.equal(yamlScalar('a\u0001b'), '"a\\u0001b"');
  assert.equal(parseYaml(`k: ${yamlScalar("C:\\a b\\'x'.exe")}\n`).k, "C:\\a b\\'x'.exe");
  assert.equal(parseYaml(`k: ${yamlScalar('a\nb')}\n`).k, 'a\nb');
});

check('M06', '可用工具过滤:自备驱动只列交集,不列未知与不开放工具', () => {
  const parsed = parseYaml(generateManifestYaml({
    platformName: 'darwin',
    availableTools: ['get_guide', 'list_apps', 'agent_display', 'new_tool'],
  }));
  assert.deepEqual(parsed.allow.tools, ['list_apps', 'get_guide']);
});

check('M07', '前台关闭策略:25 allow.tools + 15 rules(delivery_mode 15、scope 7、foreground_fallback 1)+ deny', () => {
  const model = buildPolicy({ foreground: false });
  const yaml = generatePolicyYaml({ foreground: false });
  const parsed = parseYaml(yaml);
  assert.deepEqual(parsed, model);
  assert.equal(parsed.allow.tools.length, 25);
  assert.ok(!parsed.allow.tools.includes('bring_to_front'));
  assert.ok(!parsed.allow.tools.includes('run_script'));
  assert.ok(parsed.allow.tools.includes('set_value'), 'set_value 无 delivery_mode,放 allow.tools');
  assert.equal(parsed.allow.rules.length, 15);
  const rules = new Map(parsed.allow.rules.map((r) => [r.tool, r.constraints]));
  assert.deepEqual([...rules.keys()], [
    'invoke_menu', 'click', 'double_click', 'right_click', 'drag', 'type_text', 'press_key', 'hotkey',
    'scroll', 'move_cursor', 'browser_prepare', 'browser_click', 'browser_dialog', 'browser_pointer', 'run_steps',
  ]);
  assert.equal(rules.has('set_value'), false);
  for (const [tool, c] of rules) {
    assert.deepEqual(c.delivery_mode, { optional: true, allowed: ['background'] }, `${tool} delivery_mode`);
    assert.equal('scope' in c, ['click', 'drag', 'type_text', 'press_key', 'hotkey', 'scroll', 'move_cursor'].includes(tool), `${tool} scope`);
    if ('scope' in c) assert.deepEqual(c.scope, { optional: true, allowed: ['window'] });
    assert.equal('foreground_fallback' in c, tool === 'run_steps', `${tool} ff`);
    if (tool === 'run_steps') assert.deepEqual(c.foreground_fallback, { optional: true, allowed: [] });
  }
  assert.deepEqual(parsed.deny.tools, ['run_script', 'bring_to_front']);
  assert.match(yaml, /^ {2}rules:$/m);
  assert.match(yaml, /allowed: \[background\]/);
  assert.match(yaml, /allowed: \[window\]/);
  assert.match(yaml, /allowed: \[\]/);
  assert.match(yaml, /^deny:\n {2}tools:\n {4}- run_script\n {4}- bring_to_front$/m);
});

check('M08', '前台开启策略:全部 41 个 allow.tools,无 constraints、无 deny', () => {
  const model = buildPolicy({ foreground: true });
  const yaml = generatePolicyYaml({ foreground: true });
  const parsed = parseYaml(yaml);
  assert.deepEqual(parsed, model);
  assert.deepEqual(parsed, { allow: { tools: [...OPEN_TOOL_NAMES] } });
  assert.equal(parsed.allow.tools.length, 41);
  assert.ok(parsed.allow.tools.includes('bring_to_front'));
  assert.equal('rules' in parsed.allow, false);
  assert.equal('deny' in parsed, false);
  assert.match(yaml, /- bring_to_front/);
});

check('M09', '策略 inputSchema 兜底:set_value 新带 delivery_mode 时移出 allow 并生成规则', () => {
  const input = {
    foreground: false,
    inputSchemas: {
      set_value: { type: 'object', properties: { value: {}, delivery_mode: {}, scope: {} } },
    },
  };
  const model = buildPolicy(input);
  const parsed = parseYaml(generatePolicyYaml(input));
  assert.deepEqual(parsed, model);
  assert.ok(!parsed.allow.tools.includes('set_value'));
  assert.equal(parsed.allow.tools.length, 24);
  assert.equal(parsed.allow.rules.length, 16);
  const rule = parsed.allow.rules.find((r) => r.tool === 'set_value');
  assert.deepEqual(rule.constraints, {
    delivery_mode: { optional: true, allowed: ['background'] },
    scope: { optional: true, allowed: ['window'] },
  });
  // 数组形态 tools/list 同样生效
  const arr = buildPolicy({
    foreground: false,
    inputSchemas: [{ name: 'set_value', inputSchema: { type: 'object', properties: { delivery_mode: {} } } }],
  });
  assert.equal(arr.allow.rules.length, 16);
  assert.equal(arr.allow.tools.length, 24);
  // 模型到 YAML 文本的直接函数也可用
  assert.equal(manifestToYaml(buildManifest({ platformName: 'darwin' })), generateManifestYaml({ platformName: 'darwin' }));
  assert.equal(policyToYaml(buildPolicy({ foreground: false })), generatePolicyYaml({ foreground: false }));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
