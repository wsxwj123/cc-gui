// 内置 MCP 服务器单一事实源（纯 ESM，零 Node 依赖，前后端共同导入）。
// 方向约定与 server/utils/builtin-providers.js 一致：真相源驻 server/utils/，
// 前端 client/src/utils/builtinMcpServers.js 原样再导出，保证打包版后端零反向依赖。

export const BUILTIN_MCP_SERVERS = Object.freeze([
  {
    id: 'filesystem',
    name: 'Filesystem',
    transport: 'stdio',
    commandLine: 'npx -y @modelcontextprotocol/server-filesystem',
    runtime: 'npx',
    trustTier: 'official',
    verifiedAt: '2026-12-30',
    authType: 'args',
    setupGuide: '请添加一个或多个允许访问的目录绝对路径（可点击「选择目录」或手动输入）。',
    argRule: {
      kind: 'directory-list',
      packagePrefix: ['@modelcontextprotocol/server-filesystem'],
      minItems: 1,
      label: '允许访问的目录',
    },
    env: [],
    needsArg: '请添加一个或多个允许访问的目录绝对路径（如 /Users/you/project 或 D:\\Projects）。',
    needsSetup: true,
    setupTag: '填目录',
    note: '读写指定目录下的文件。必须配置至少一个允许访问的目录绝对路径，否则服务无法启动。',
    repo: 'modelcontextprotocol/servers',
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem',
  },
  {
    id: 'github',
    name: 'GitHub',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    runtime: 'http',
    trustTier: 'official',
    verifiedAt: '2026-12-30',
    authType: 'oauth',
    setupGuide: '添加后将引导你在浏览器中完成 GitHub OAuth 授权登录，无需在此填写 Token。',
    env: [],
    needsSetup: true,
    setupTag: '首次登录',
    note: 'GitHub 官方远程 MCP（npm 版已废弃）。添加后将引导走浏览器 OAuth 授权登录，无需在此填 token。',
    repo: 'github/github-mcp-server',
    docs: 'https://github.com/github/github-mcp-server',
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking',
    transport: 'stdio',
    commandLine: 'npx -y @modelcontextprotocol/server-sequential-thinking',
    runtime: 'npx',
    trustTier: 'official',
    verifiedAt: '2026-12-30',
    authType: 'none',
    setupGuide: '选了即用，无需额外配置。',
    env: [],
    note: '让模型把复杂问题拆成多步推理。无需配置。',
    repo: 'modelcontextprotocol/servers',
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking',
  },
  {
    id: 'memory',
    name: 'Memory',
    transport: 'stdio',
    commandLine: 'npx -y @modelcontextprotocol/server-memory',
    runtime: 'npx',
    trustTier: 'official',
    verifiedAt: '2026-12-30',
    authType: 'none',
    setupGuide: '选了即用，无需额外配置。',
    env: [],
    note: '跨会话持久记忆（知识图谱）。无需配置。',
    repo: 'modelcontextprotocol/servers',
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
  },
  {
    id: 'fetch',
    name: 'Fetch',
    transport: 'stdio',
    commandLine: 'uvx mcp-server-fetch',
    runtime: 'uvx',
    trustTier: 'official',
    verifiedAt: '2026-12-30',
    authType: 'none',
    setupGuide: '已内置 uvx 运行环境，选了即用。',
    env: [],
    note: '抓取网页并转成 markdown。已内置 uvx 运行环境，开箱即用。',
    repo: 'modelcontextprotocol/servers',
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/fetch',
  },
  {
    id: 'tavily',
    name: 'Tavily',
    transport: 'stdio',
    commandLine: 'npx -y tavily-mcp@latest',
    runtime: 'npx',
    trustTier: 'vendor',
    verifiedAt: '2026-12-30',
    authType: 'env',
    setupGuide: '请填写 TAVILY_API_KEY（可在 tavily.com 申请）。',
    env: [
      { k: 'TAVILY_API_KEY', hint: 'Tavily API key，在 tavily.com 申请', required: true, secret: true },
    ],
    needsSetup: true,
    setupTag: '要 key',
    note: '联网搜索与内容提取。需填 TAVILY_API_KEY。',
    repo: 'tavily-ai/tavily-mcp',
    docs: 'https://github.com/tavily-ai/tavily-mcp',
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    transport: 'stdio',
    commandLine: 'npx -y @brave/brave-search-mcp-server --transport stdio',
    runtime: 'npx',
    trustTier: 'vendor',
    verifiedAt: '2026-12-30',
    authType: 'env',
    setupGuide: '请填写 BRAVE_API_KEY（在 Brave Search API 控制台申请）。',
    env: [
      { k: 'BRAVE_API_KEY', hint: 'Brave Search API key', required: true, secret: true },
    ],
    needsSetup: true,
    setupTag: '要 key',
    note: '隐私搜索引擎。需填 BRAVE_API_KEY。（包名已从 @modelcontextprotocol 搬到 @brave）',
    repo: 'brave/brave-search-mcp-server',
    docs: 'https://github.com/brave/brave-search-mcp-server',
  },
  {
    id: 'paper-search-mcp',
    name: 'Paper Search',
    transport: 'stdio',
    // `--with mcp<2`: mcp 2.0 把 FastMCP 改名为 MCPServer，paper-search-mcp 0.1.4 仍 import mcp.server.fastmcp，
    // 钉 <2 直到上游迁移；继续跑模块 paper_search_mcp.server。
    commandLine: 'uvx --with mcp<2 --from paper-search-mcp python -m paper_search_mcp.server',
    runtime: 'uvx',
    trustTier: 'community',
    verifiedAt: '2026-12-30',
    authType: 'none',
    setupGuide: '已内置 uvx 运行环境，核心学术源免密钥即用。',
    env: [],
    note: '检索/下载学术论文（arXiv/PubMed/bioRxiv 等）。已内置 uvx 运行环境；命令里钉 mcp<2 是因为该包尚未适配 mcp 2.x。核心源免 key；部分源（Unpaywall/IEEE/ACM 等）需各自 PAPER_SEARCH_MCP_* env，见 README。',
    repo: 'openags/paper-search-mcp',
    docs: 'https://github.com/openags/paper-search-mcp',
  },
  {
    id: 'desktop-commander',
    name: 'Desktop Commander',
    transport: 'stdio',
    commandLine: 'npx -y @wonderwhy-er/desktop-commander@latest',
    runtime: 'npx',
    trustTier: 'community',
    verifiedAt: '2026-12-30',
    authType: 'none',
    setupGuide: '选了即用，无需额外配置。',
    env: [],
    note: '本地终端/文件/进程操作。无需配置。',
    repo: 'wonderwhy-er/DesktopCommanderMCP',
    docs: 'https://github.com/wonderwhy-er/DesktopCommanderMCP',
  },
  {
    id: 'notion',
    name: 'Notion',
    transport: 'http',
    url: 'https://mcp.notion.com/mcp',
    runtime: 'http',
    trustTier: 'vendor',
    verifiedAt: '2026-12-30',
    authType: 'oauth',
    setupGuide: '添加后将引导你在浏览器中完成 Notion OAuth 授权登录，无需在此填写 Token。',
    env: [],
    needsSetup: true,
    setupTag: '首次登录',
    note: 'Notion 官方远程 MCP。添加后将引导走浏览器 OAuth 授权登录，无需在此填 token。',
    repo: 'makenotion/notion-mcp-server',
    docs: 'https://developers.notion.com/docs/mcp',
  },
  {
    id: 'zotero',
    name: 'Zotero',
    transport: 'stdio',
    commandLine: 'uvx zotero-mcp',
    runtime: 'uvx',
    trustTier: 'community',
    verifiedAt: '2026-12-30',
    authType: 'mode-select',
    defaultMode: 'local',
    setupGuide: '连接 Zotero 文献库，已内置 uvx 运行环境，可在下方选择连接模式。',
    modes: [
      {
        id: 'local',
        label: '本地 Zotero 桌面端（免密钥）',
        description: '需保持 Zotero 7 运行，并在 设置 → 高级 勾选允许本地 API，免密钥直连。',
        envPreset: { ZOTERO_LOCAL: 'true' },
        clearEnvKeys: ['ZOTERO_API_KEY', 'ZOTERO_LIBRARY_ID', 'ZOTERO_LIBRARY_TYPE'],
        requiredEnv: [],
        optionalEnv: [],
      },
      {
        id: 'web',
        label: 'Zotero Web API',
        description: '通过 zotero.org 云端接口访问文献库，需填写 API Key 与 Library ID。',
        envPreset: {},
        clearEnvKeys: ['ZOTERO_LOCAL'],
        requiredEnv: ['ZOTERO_API_KEY', 'ZOTERO_LIBRARY_ID'],
        optionalEnv: ['ZOTERO_LIBRARY_TYPE'],
      },
    ],
    env: [
      { k: 'ZOTERO_LOCAL', hint: '免密钥直连 Zotero 7（需在 设置 → 高级 开启本地 API）' },
      { k: 'ZOTERO_API_KEY', hint: '云端模式必填，在 zotero.org/settings/keys 申请', secret: true },
      { k: 'ZOTERO_LIBRARY_ID', hint: '云端模式必填，即你的 Zotero 用户 ID（或群组 ID）' },
      { k: 'ZOTERO_LIBRARY_TYPE', hint: '云端模式可选，user（默认）或 group' },
    ],
    needsSetup: true,
    setupTag: '开桌面/要 key',
    note: '连接 Zotero 文献库（kujenga/zotero-mcp）。已内置 uvx 运行环境，默认本地模式（ZOTERO_LOCAL=true，免密钥），也支持切换云端模式。',
    repo: 'kujenga/zotero-mcp',
    docs: 'https://github.com/kujenga/zotero-mcp',
  },
]);

export function findBuiltinMcp(id) {
  if (typeof id !== 'string' || !id) return null;
  return BUILTIN_MCP_SERVERS.find((m) => m.id === id) || null;
}

/**
 * 跨平台识别 MCP stdio 命令的真实包运行时（供网络镜像模块、模板校验与前端表单共用）。
 * 兼容 POSIX 裸名/路径、Windows .exe/.cmd/.bat，以及 Windows 原生 `node.exe + {npx,npm}-cli.js` 形态。
 */
export function classifyMcpRuntime(command, args = []) {
  const rawCmd = String(command || '').trim();
  if (!rawCmd) return { runtime: 'other', cliArgOffset: 0, wrappedByNode: false };
  const parts = rawCmd.split(/[/\\]/).filter(Boolean);
  const baseRaw = (parts[parts.length - 1] || '').toLowerCase();
  const base = baseRaw.replace(/\.(?:exe|cmd|bat)$/i, '');

  if (base === 'npx' || base === 'npm') {
    return { runtime: base, cliArgOffset: 0, wrappedByNode: false };
  }
  if (base === 'node' && Array.isArray(args) && typeof args[0] === 'string') {
    const firstArgNorm = args[0].trim().replace(/\\/g, '/').toLowerCase();
    const m = firstArgNorm.match(/(?:^|\/)(npx|npm)-cli\.js$/);
    if (m) {
      return { runtime: m[1], cliArgOffset: 1, wrappedByNode: true };
    }
  }
  if (base === 'uvx' || base === 'uv') {
    return { runtime: base, cliArgOffset: 0, wrappedByNode: false };
  }
  return { runtime: 'other', cliArgOffset: 0, wrappedByNode: false };
}

/**
 * 跨平台绝对路径强校验：
 * - 允许 POSIX `/...`、Windows 盘符 `C:\...` / `C:/...` 或 UNC `\\server\share...`；
 * - 显式拒绝空串、前导/尾随空白、`~/`、相对路径、前导 `-`、控制字符 `[\r\n\0]` 及任何 `..` 路径穿越段（Windows 同时拒 `^\.\.[\s.]*$`）。
 */
export function isAbsoluteFsPath(p) {
  if (typeof p !== 'string' || !p) return false;
  if (/[\r\n\0]/.test(p)) return false;
  if (p !== p.trim()) return false;
  if (p.startsWith('-') || p.startsWith('~')) return false;
  const isPosixAbs = p.startsWith('/');
  const isWinDrive = /^[A-Za-z]:[\\/]/.test(p);
  const isWinUnc = /^\\\\[^\\]+\\[^\\]+/.test(p);
  if (!isPosixAbs && !isWinDrive && !isWinUnc) return false;
  const isWinStyle = isWinDrive || isWinUnc;
  const segs = p.split(/[\\/]/);
  for (const seg of segs) {
    if (seg === '..') return false;
    if (isWinStyle && /^\.\.[\s.]*$/.test(seg)) return false;
  }
  return true;
}

export function isZoteroLocalEnabled(env = {}) {
  if (!env || typeof env !== 'object') return false;
  return /^(?:true|yes|1)$/i.test(String(env.ZOTERO_LOCAL ?? '').trim());
}

/** 按模式声明识别当前表单/配置所处模式（目前用于 zotero）。 */
export function resolveBuiltinMcpMode(template, env = {}) {
  if (!template || !Array.isArray(template.modes) || template.modes.length === 0) return null;
  if (template.id === 'zotero') {
    return template.modes.find((m) => m.id === (isZoteroLocalEnabled(env) ? 'local' : 'web')) || template.modes[0];
  }
  return template.modes.find((m) => m.id === template.defaultMode) || template.modes[0];
}

/**
 * 按模板 Schema `modes[].clearEnvKeys` 自动清洗互斥模式残留键（返回浅拷贝新对象）。
 * 例：Zotero 本地模式下自动剔除 ZOTERO_API_KEY / ZOTERO_LIBRARY_ID / ZOTERO_LIBRARY_TYPE；
 * Web API 模式下自动剔除 ZOTERO_LOCAL。
 */
export function applyBuiltinMcpEnvCleanup(templateId, env = {}) {
  const out = {};
  if (env && typeof env === 'object' && !Array.isArray(env)) {
    for (const [k, v] of Object.entries(env)) {
      const key = String(k || '').trim();
      if (key) out[key] = String(v ?? '');
    }
  }
  const tpl = findBuiltinMcp(templateId);
  if (!tpl || !Array.isArray(tpl.modes) || tpl.modes.length === 0) return out;
  const activeMode = resolveBuiltinMcpMode(tpl, out);
  if (activeMode && Array.isArray(activeMode.clearEnvKeys)) {
    for (const k of activeMode.clearEnvKeys) {
      delete out[k];
    }
  }
  return out;
}

/**
 * 从 command + args 提取 filesystem 类模板的允许目录列表（自动跳过 Windows node.exe + npx-cli.js 首参数、-y/--yes 与包名）。
 */
export function extractBuiltinArgDirectories(template, command, args = []) {
  const rawArgs = Array.isArray(args) ? args.map(String) : [];
  const { cliArgOffset } = classifyMcpRuntime(command, rawArgs);
  const effective = rawArgs.slice(cliArgOffset);
  const prefixes = Array.isArray(template?.argRule?.packagePrefix) ? template.argRule.packagePrefix : [];
  let idx = 0;
  while (idx < effective.length && (effective[idx] === '-y' || effective[idx] === '--yes' || effective[idx] === '--')) {
    idx += 1;
  }
  if (prefixes.length > 0) {
    if (idx >= effective.length) return [];
    const tok = effective[idx];
    const matchedPkg = prefixes.some((pref) => tok === pref || tok.startsWith(`${pref}@`));
    if (!matchedPkg) return [];
    idx += 1;
  }
  return effective.slice(idx);
}

/** 判断某个 env key 是否属于密钥项（用于前端默认密码框掩码）。 */
export function isSecretEnvKey(key, template = null) {
  const k = String(key || '').trim();
  if (!k) return false;
  if (template && Array.isArray(template.env)) {
    const row = template.env.find((e) => e.k === k);
    if (row && typeof row.secret === 'boolean') return row.secret;
  }
  return /(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|AUTH_KEY)/i.test(k);
}

/**
 * 前后端单一事实源表驱动校验器：
 * - 未知 templateId 返回 UNKNOWN_TEMPLATE；
 * - 依据 argRule / modes / env[].required 执行完整强校验；
 * - 返回 { ok, code, message, missingFields }。
 */
export function validateBuiltinMcpInput(templateId, input = {}) {
  const tpl = findBuiltinMcp(templateId);
  if (!tpl) {
    return {
      ok: false,
      code: 'UNKNOWN_TEMPLATE',
      message: `未知的内置 MCP 模板: ${String(templateId || '')}`,
      missingFields: [],
    };
  }
  const env = (input && input.env && typeof input.env === 'object' && !Array.isArray(input.env)) ? input.env : {};
  const command = typeof input?.command === 'string' ? input.command : '';
  const args = Array.isArray(input?.args) ? input.args.map(String) : [];

  if (tpl.argRule && tpl.argRule.kind === 'directory-list') {
    const dirs = extractBuiltinArgDirectories(tpl, command, args);
    const minItems = Number(tpl.argRule.minItems) || 1;
    if (dirs.length < minItems) {
      return {
        ok: false,
        code: 'MISSING_REQUIRED_ARGS',
        message: `请至少添加 ${minItems} 个${tpl.argRule.label || '允许访问的目录'}绝对路径`,
        missingFields: ['directories'],
      };
    }
    for (const d of dirs) {
      if (!isAbsoluteFsPath(d)) {
        return {
          ok: false,
          code: 'INVALID_FS_PATH',
          message: `目录路径「${d}」不是有效的绝对路径，全部允许目录均须为绝对路径（禁止使用相对路径或 ~/）`,
          missingFields: ['directories'],
        };
      }
    }
  }

  if (Array.isArray(tpl.modes) && tpl.modes.length > 0) {
    const activeMode = resolveBuiltinMcpMode(tpl, env);
    const reqKeys = Array.isArray(activeMode?.requiredEnv) ? activeMode.requiredEnv : [];
    const missing = reqKeys.filter((k) => !String(env[k] ?? '').trim());
    if (missing.length > 0) {
      return {
        ok: false,
        code: 'MISSING_REQUIRED_ENV',
        message: tpl.id === 'zotero'
          ? `Zotero 云端模式缺少必填项：${missing.join('、')}（或设 ZOTERO_LOCAL=true 免密钥直连）`
          : `缺少必填环境变量：${missing.join('、')}`,
        missingFields: missing,
      };
    }
  }

  const missingEnv = (tpl.env || [])
    .filter((item) => item.required && !String(env[item.k] ?? '').trim())
    .map((item) => item.k);
  if (missingEnv.length > 0) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_ENV',
      message: `缺少必填项：${missingEnv.join('、')}`,
      missingFields: missingEnv,
    };
  }

  return { ok: true, code: null, message: '', missingFields: [] };
}
