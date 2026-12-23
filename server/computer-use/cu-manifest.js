// 由授权生成 cua-driver 的能力清单(YAML v3,E2 实测)与用户策略(YAML v2 格式,E5 实测)。
// 纯函数:不读写磁盘、不读环境变量、不碰真实家目录;调用方(T2/T6)把授权与驱动信息传进来。
//
// 清单只表达「能操控哪些应用/资源」;前台关闭时的输入约束由策略文件承担(清单表达不了),两者同一次生成。
// 禁止名单在此再做一次过滤(PLAN §4.3「三处都拦」中的清单这一处),即使传入的授权未经 effectiveGrants。
import { forbiddenAppReason } from './forbidden-apps.js';
import { normalizeAppId, normalizeAppIdForGrant } from './cu-common.js';
import {
  OPEN_TOOL_NAMES, foregroundOffPolicyParts, foregroundOnPolicyParts, openToolNamesFor,
} from './cu-tool-policy.js';

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const PLAIN_SAFE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const YAML_RESERVED = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n', '~']);

/**
 * YAML 标量序列化(手写,不引第三方库):
 * - 安全明文(字母数字下划线点连字符,且不是 YAML 保留词)原样输出;
 * - 其余字符串一律单引号包裹,内部 ' 双写。单引号内反斜杠按字面,Windows 路径无需转义;中文、空格、
 *   冒号、井号等都安全;
 * - 含控制字符或行分隔符时改用 JSON 风格的转义双引号(含 \uXXXX)。
 */
export function yamlScalar(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  const text = value === null || value === undefined ? '' : String(value);
  if (text === '') return "''";
  if (/[\u0000-\u001f\u007f]/.test(text) || text.includes(LS) || text.includes(PS)) {
    return JSON.stringify(text)
      .replace(new RegExp(LS, 'g'), '\\u2028')
      .replace(new RegExp(PS, 'g'), '\\u2029');
  }
  if (PLAIN_SAFE.test(text) && !YAML_RESERVED.has(text.toLowerCase())) return text;
  return `'${text.replace(/'/g, "''")}'`;
}

function yamlLines(lines, indent, text) {
  lines.push(`${' '.repeat(indent)}${text}`);
}

function renderBlockList(lines, indent, key, items, itemMapper = (v) => yamlScalar(v)) {
  if (!items.length) {
    yamlLines(lines, indent, `${key}: []`);
    return;
  }
  yamlLines(lines, indent, `${key}:`);
  for (const item of items) {
    if (typeof item === 'string') {
      yamlLines(lines, indent + 2, `- ${itemMapper(item)}`);
    } else {
      // 对象项:第一行写 "- k: v",后续键对齐到 k 的列(缩进 + 4)。
      const keys = Object.keys(item);
      const first = keys[0];
      yamlLines(lines, indent + 2, `- ${first}: ${itemMapper(item[first])}`);
      for (const k of keys.slice(1)) {
        yamlLines(lines, indent + 4, `${k}: ${itemMapper(item[k])}`);
      }
    }
  }
}

function collectApps({ grants, sessionApps, allInstalledApps, platformName }) {
  const candidates = [];
  const grantsApps = grants && typeof grants === 'object' && grants.apps && typeof grants.apps === 'object'
    ? grants.apps : {};
  for (const [id, entry] of Object.entries(grantsApps)) {
    candidates.push(typeof entry?.name === 'string' ? { id, name: entry.name } : { id });
  }
  const pushList = (list) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item === 'string') candidates.push({ id: item });
      else if (item && typeof item === 'object') {
        const id = item.id ?? item.bundleId ?? item.appId;
        if (typeof id === 'string') candidates.push({ id, name: item.name });
      }
    }
  };
  pushList(sessionApps);
  if (grants && typeof grants === 'object' && grants.allApps && grants.allApps.granted === true) {
    pushList(allInstalledApps);
  }
  const seen = new Set();
  const apps = [];
  for (const { id } of candidates) {
    const checked = normalizeAppIdForGrant(id, platformName);
    if (!checked.ok) continue;
    // 禁止名单二次过滤:进入清单的应用必须过 forbidden-apps 这一关。
    if (forbiddenAppReason(checked.id, platformName)) continue;
    const dedupKey = normalizeAppId(checked.id, platformName);
    if (!dedupKey || seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    apps.push(checked.id);
  }
  apps.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return apps;
}

function pickBoolean(explicit, fallback) {
  return typeof explicit === 'boolean' ? explicit : fallback === true;
}

/**
 * 生成清单模型(纯对象,结构对应 YAML v3)。
 * 入参:
 *   grants             —— v2 授权对象(cu-grants readGrants 的输出,或任何带 screenScope/clipboard/browserProfile/apps 的对象)
 *   sessionApps        —— 「只这个会话」的应用数组(string 或 {id|bundleId|appId, name})
 *   screenScope        —— 可选布尔,缺省取 grants.screenScope.granted
 *   clipboard          —— 可选布尔,缺省取 grants.clipboard.granted
 *   browserProfile     —— 可选布尔,缺省取 grants.browserProfile.granted
 *   sessionClipboard   —— 「只这个会话」批准了剪贴板时为 true
 *   sessionBrowserProfile —— 「只这个会话」批准了浏览器时为 true
 *   platformName       —— 'darwin' | 'win32' 等,默认当前进程平台
 *   availableTools     —— 可选,驱动 tools/list 的工具名;缺省用锁定版本 41 个开放工具
 */
export function buildManifest({
  grants = null,
  sessionApps = [],
  allInstalledApps = [],
  screenScope = undefined,
  clipboard = undefined,
  browserProfile = undefined,
  disableBrowserTools = undefined,
  sessionClipboard = false,
  sessionBrowserProfile = false,
  platformName = process.platform,
  availableTools = null,
} = {}) {
  const g = grants && typeof grants === 'object' ? grants : {};
  const effectiveScreen = pickBoolean(screenScope, g.screenScope && g.screenScope.granted === true);
  const effectiveClipboard = pickBoolean(clipboard, g.clipboard && g.clipboard.granted === true) || sessionClipboard === true;
  const effectiveDisableBrowser = pickBoolean(disableBrowserTools, g.disableBrowserTools && g.disableBrowserTools.granted === true);
  const effectiveBrowser = effectiveDisableBrowser
    ? false
    : (pickBoolean(browserProfile, g.browserProfile && g.browserProfile.granted === true)
      || sessionBrowserProfile === true);
  const apps = collectApps({ grants: g, sessionApps, allInstalledApps, platformName });
  const appEntries = apps.map((id) => (platformName === 'win32'
    ? { executable: id, launch: true, windows: 'all', terminate: 'driver_launched' }
    : { bundle_id: id, launch: true, windows: 'all', terminate: 'driver_launched' }));
  const resources = {
    apps: appEntries,
    ...(effectiveClipboard ? { clipboard: { system_clipboard: { content_kind: ['text'] } } } : {}),
    browser: {
      profiles: effectiveDisableBrowser
        ? []
        : [{ kind: 'isolated' }, ...(effectiveBrowser ? [{ kind: 'existing_profile' }] : [])],
    },
    desktop: { display: effectiveScreen },
  };
  return {
    version: 3,
    allow: { tools: openToolNamesFor(availableTools, { disableBrowserTools: effectiveDisableBrowser }) },
    resources,
  };
}

/** 清单模型 → YAML 文本。 */
export function manifestToYaml(model) {
  const lines = [`version: ${yamlScalar(model.version)}`];
  yamlLines(lines, 0, 'allow:');
  renderBlockList(lines, 2, 'tools', model.allow.tools);
  yamlLines(lines, 0, 'resources:');
  const resources = model.resources;
  // resources.apps:每项恰含一个身份字段 + launch/windows/terminate。
  if (!resources.apps.length) {
    yamlLines(lines, 2, 'apps: []');
  } else {
    yamlLines(lines, 2, 'apps:');
    for (const app of resources.apps) {
      const keys = Object.keys(app);
      yamlLines(lines, 4, `- ${keys[0]}: ${yamlScalar(app[keys[0]])}`);
      for (const k of keys.slice(1)) yamlLines(lines, 6, `${k}: ${yamlScalar(app[k])}`);
    }
  }
  if (resources.clipboard) {
    yamlLines(lines, 2, 'clipboard:');
    yamlLines(lines, 4, 'system_clipboard:');
    renderBlockList(lines, 6, 'content_kind', resources.clipboard.system_clipboard.content_kind);
  }
  yamlLines(lines, 2, 'browser:');
  renderBlockList(lines, 4, 'profiles', resources.browser.profiles);
  yamlLines(lines, 2, 'desktop:');
  yamlLines(lines, 4, `display: ${yamlScalar(resources.desktop.display)}`);
  return `${lines.join('\n')}\n`;
}

/** 一步生成清单 YAML。 */
export function generateManifestYaml(input) {
  return manifestToYaml(buildManifest(input));
}

/**
 * 生成策略模型:foreground=true 时全部开放工具放 allow.tools、无约束;false 时按 E5 实测 v2 约束生成规则。
 * inputSchemas 为可选驱动 tools/list 的 inputSchema(数组或映射),可在快照表之外约束新参数;
 * 当前运行时未读取驱动 tools/list(见 docs/computer-use.md 的已知边界)。
 */
export function buildPolicy({
  foreground = false,
  inputSchemas = null,
  availableTools = null,
  disableBrowserTools = false,
} = {}) {
  const disable = disableBrowserTools === true;
  if (foreground === true) {
    const { allowTools } = foregroundOnPolicyParts({ availableTools, disableBrowserTools: disable });
    return { allow: { tools: allowTools } };
  }
  const { allowTools, rules, denyTools } = foregroundOffPolicyParts({
    inputSchemas,
    availableTools,
    disableBrowserTools: disable,
  });
  return {
    allow: { tools: allowTools, ...(rules.length ? { rules } : {}) },
    deny: { tools: denyTools },
  };
}

/** 策略模型 → YAML 文本(字段顺序与 .devflow 实测 foreground-off-v2.yaml 一致)。 */
export function policyToYaml(model) {
  const lines = ['allow:'];
  renderBlockList(lines, 2, 'tools', model.allow.tools);
  if (Array.isArray(model.allow.rules) && model.allow.rules.length) {
    yamlLines(lines, 2, 'rules:');
    for (const rule of model.allow.rules) {
      yamlLines(lines, 4, `- tool: ${yamlScalar(rule.tool)}`);
      yamlLines(lines, 6, 'constraints:');
      for (const [arg, spec] of Object.entries(rule.constraints)) {
        yamlLines(lines, 8, `${arg}:`);
        yamlLines(lines, 10, `optional: ${yamlScalar(spec.optional)}`);
        const allowed = Array.isArray(spec.allowed) ? spec.allowed : [];
        yamlLines(lines, 10, `allowed: [${allowed.map((v) => yamlScalar(v)).join(', ')}]`);
      }
    }
  }
  if (model.deny && Array.isArray(model.deny.tools) && model.deny.tools.length) {
    yamlLines(lines, 0, 'deny:');
    renderBlockList(lines, 2, 'tools', model.deny.tools);
  }
  return `${lines.join('\n')}\n`;
}

/** 一步生成策略 YAML。 */
export function generatePolicyYaml(input) {
  return policyToYaml(buildPolicy(input));
}

// 供调用方确认默认开放工具面(与 cu-tool-policy 同源)。
export { OPEN_TOOL_NAMES };
