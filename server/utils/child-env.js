// 子命令行进程的环境变量构造(r217 S0:从 routes/chat.js 原样搬来,行为不变)。
// 发送、校验进程(services/rewind-probe.js)等都要用同一份构造;放在 utils,服务层不必反向导入路由模块。
import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join as pathJoin } from 'node:path';
import { homedir } from 'node:os';
import { stripInheritedProviderEnv } from './provider-env.js';
import { autoModeServerInjection, autoModeModelInjection } from '../services/auto-audit.js';
import { readThirdPartyAutoSync } from '../routes/prefs.js';
import { readDisableResponseCompressionSync } from './prefs-json.js';
import { applyBundledToolchainEnv } from './bundled-tools.js';

// r335b: 桌面壳(Tauri)拉起托管后端时注入的内部标识环境变量。
// 必须对所有派生子进程(子 CLI / 内置终端 PTY / MCP 子进程)剥离,否则用户在内置终端里
// 手动运行 `npm run server` 会继承 CGUI_TAURI=1 伪装成壳托管进程,导致退出时归属误判。
export const SHELL_RUNTIME_ENV_KEYS = Object.freeze([
  'CGUI_TAURI',
  'CGUI_ENABLE_LOCAL_ROUTES',
  'CGUI_DISABLE_FILE_WATCHER',
  'CGUI_BUNDLED_NODE_FALLBACK',
  'CGUI_BUNDLED_NODE_FALLBACK_REASON',
]);

const SHELL_RUNTIME_ENV_KEYS_LOWER = new Set(
  SHELL_RUNTIME_ENV_KEYS.map((k) => k.toLowerCase()),
);

// 始终基于浅拷贝返回新对象(绝不原地修改入参),按大小写不敏感剥离桌面壳内部运行时变量。
export function stripShellRuntimeEnv(env) {
  const out = { ...(env || {}) };
  for (const k of Object.keys(out)) {
    if (SHELL_RUNTIME_ENV_KEYS_LOWER.has(k.toLowerCase())) {
      delete out[k];
    }
  }
  return out;
}

// r335b: 跨语言(Rust tray.rs ↔ Node server/index.js)严格比特同构的路径规范化与单向副本指纹。
// 仅输出前 16 位小写十六进制 SHA-256 摘要,绝不暴露明文文件系统路径或用户名。
export function normalizeInstanceFingerprintPath(rawPath, platform = process.platform) {
  let s = String(rawPath || '');
  if (platform === 'win32') {
    if (/^\\\\\?\\UNC\\/i.test(s)) {
      s = `\\\\${s.slice(8)}`;
    } else if (s.startsWith('\\\\?\\')) {
      s = s.slice(4);
    }
    s = s.replace(/\//g, '\\');
    while (s.endsWith('\\')) {
      if (s.length <= 2 || /^[A-Za-z]:\\$/.test(s)) break;
      s = s.slice(0, -1);
    }
    // 纯 ASCII 小写(A-Z -> a-z),与 Rust str::to_ascii_lowercase() 逐字节一致,避免非 ASCII 字符区域映射漂移。
    s = s.replace(/[A-Z]/g, (c) => c.toLowerCase());
    return s;
  }
  while (s.length > 1 && s.endsWith('/')) {
    s = s.slice(0, -1);
  }
  return s;
}

export function computeInstanceFingerprint(rawPath, { platform = process.platform, resolveRealpath = false } = {}) {
  let target = String(rawPath || '');
  if (resolveRealpath && target) {
    try {
      target = realpathSync.native(target);
    } catch {}
  }
  const norm = normalizeInstanceFingerprintPath(target, platform);
  return createHash('sha256')
    .update(`cgui-shell-v1:${norm}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

// X2(深层):剥离【宿主 Claude Code 会话】的标识变量。当 GUI app 从一个正在运行的
// claude 会话里被启动(macOS `open -a` 会透传调用方环境)时,server 继承了
// CLAUDECODE=1 / CLAUDE_CODE_SESSION_ID / CLAUDE_CODE_ENTRYPOINT / SDK 握手标志等
// 整套宿主变量并透传给子 CLI —— 子进程自认嵌套在宿主里,启动即挂死(/context 全部
// 30s 超时的根因;dev server 同代码因 env 干净而正常,A/B 实锤)。这些变量只属于
// 宿主会话,GUI 的任何子 CLI 都不该见到。
/**
 * 原地修改入参 `env` 并返回该对象：剥离宿主 Claude Code 会话变量及桌面壳内部变量（大小写不敏感）。
 * 注意：会直接 `delete env[k]`，调用方须先传入浅拷贝对象（生产主入口 `cleanChildEnv` 已先做浅拷贝）。
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string | undefined>}
 */
export function stripHostClaudeEnv(env) {
  for (const k of Object.keys(env)) {
    if (/^CLAUDE_CODE_/i.test(k) || /^CLAUDE_AGENT_/i.test(k) || SHELL_RUNTIME_ENV_KEYS_LOWER.has(k.toLowerCase())) {
      delete env[k];
    }
  }
  for (const k of ['CLAUDECODE', 'AI_AGENT', 'CLAUDE_EFFORT', 'API_TIMEOUT_MS',
    'ENABLE_TOOL_SEARCH', 'MCP_CONNECTION_NONBLOCKING', 'DISABLE_MICROCOMPACT', 'DISABLE_AUTOUPDATER']) {
    delete env[k];
  }
  return env;
}

export function cleanChildEnv(opts = {}) {
  // 键清单已抽到 utils/provider-env.js(与 index.js 的 boot 清理共用同一份),行为不变。
  const env = stripInheritedProviderEnv({ ...process.env });
  const out = stripHostClaudeEnv(env);
  // A(#50085) 兜底:第三方 provider(settings.json env 带 ANTHROPIC_BASE_URL)时强制关掉
  // CLI 每条消息都变的归因头 cch 哈希(x-anthropic-billing-header)——它把上游/中转的
  // 前缀缓存键每轮打穿,3.5 万 token 级系统前缀每轮全价重算(deepseek 首字慢+费用爆根因)。
  // GUI 切换路径已写 =0 进 settings.json;这里兜住终端 cc-switch 切的/旧版 GUI 切的存量
  // 配置。用户在 settings.json 显式设置过(任意值)则尊重。进程 env 独立于 CLI 版本与
  // 切换路径,升级 claude 不失效。官方 OAuth 渠道(无 BASE_URL)不注入。
  // **必须在 stripHostClaudeEnv 之后注入**:strip 会把所有 CLAUDE_CODE_* 整类删掉,
  // 先注后 strip = 注了个寂寞(实测抓到的真 bug,别再挪回去)。
  let se = {};
  let hasSettings = false;
  try {
    const rawSettings = readFileSync(pathJoin(homedir(), '.claude', 'settings.json'), 'utf8').replace(/^\uFEFF/, '');
    se = JSON.parse(rawSettings)?.env || {};
    hasSettings = true;
  } catch {}
  if (hasSettings) {
    if (se.ANTHROPIC_BASE_URL && se.CLAUDE_CODE_ATTRIBUTION_HEADER === undefined) {
      out.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
    }
    // r151a:第三方 + 第三方 auto 总开关开 + settings.json 没显式写 → CLAUDE_CODE_AUTO_MODE_SERVER=0
    // (关服务端审核通道,首个主请求不再带含本机路径的 safeguards)。规则见 autoModeServerInjection;
    // 同样必须在 strip 之后(宿主自己的同名键先被剥掉)。开关关 = 不注入 = 与改动前相同。
    const ams = autoModeServerInjection(se, readThirdPartyAutoSync());
    if (ams !== null) out.CLAUDE_CODE_AUTO_MODE_SERVER = ams;
    // r151j:同一个第三方 auto 开关下,把「审核模型」(settings.json 的 sonnet 档)显式作为 CLI 的
    // 分类器模型传下去(CLAUDE_CODE_AUTO_MODE_MODEL)。不靠 CLI 版本默认解析 —— 不同版本的分类器
    // 默认模型不同(2.1.302 = claude-sonnet-5,另一台机器解析到 claude-opus-4-6[1m] → 第三方 400
    // → 全部工具调用被拒)。规则见 autoModeModelInjection;同样必须在 strip 之后(宿主同名键先剥掉)。
    const amm = autoModeModelInjection(se, readThirdPartyAutoSync());
    if (amm !== null) out.CLAUDE_CODE_AUTO_MODE_MODEL = amm;
  }
  // r312:「禁用模型响应压缩」开关开启且 settings.json 未显式设置时注入 CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION=1。
  // 必须在 stripHostClaudeEnv 之后注入；尊重用户在 settings.json 中的显式值；settings.json 缺失时亦正常生效。
  if (se.CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION === undefined && readDisableResponseCompressionSync()) {
    out.CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION = '1';
  }
  // r326: 在 stripHostClaudeEnv 之后、同一唯一收口点合并内置工具链 PATH 与 Windows CLAUDE_CODE_GIT_BASH_PATH，
  // 严禁调用方在 cleanChildEnv() 返回后再通过对象展开覆盖 PATH 或 CLAUDE_CODE_GIT_BASH_PATH。
  applyBundledToolchainEnv(out, {
    settingsEnv: se,
    workspaceCwd: opts && typeof opts === 'object' ? (opts.workspaceCwd ?? null) : null,
    runtimeEnv: process.env,
  });
  return out;
}
