// 子命令行进程的环境变量构造(r217 S0:从 routes/chat.js 原样搬来,行为不变)。
// 发送、校验进程(services/rewind-probe.js)等都要用同一份构造;放在 utils,服务层不必反向导入路由模块。
import { readFileSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import { homedir } from 'node:os';
import { stripInheritedProviderEnv } from './provider-env.js';
import { autoModeServerInjection, autoModeModelInjection } from '../services/auto-audit.js';
import { readThirdPartyAutoSync } from '../routes/prefs.js';
import { readDisableResponseCompressionSync } from './prefs-json.js';
import { applyBundledToolchainEnv } from './bundled-tools.js';

// X2(深层):剥离【宿主 Claude Code 会话】的标识变量。当 GUI app 从一个正在运行的
// claude 会话里被启动(macOS `open -a` 会透传调用方环境)时,server 继承了
// CLAUDECODE=1 / CLAUDE_CODE_SESSION_ID / CLAUDE_CODE_ENTRYPOINT / SDK 握手标志等
// 整套宿主变量并透传给子 CLI —— 子进程自认嵌套在宿主里,启动即挂死(/context 全部
// 30s 超时的根因;dev server 同代码因 env 干净而正常,A/B 实锤)。这些变量只属于
// 宿主会话,GUI 的任何子 CLI 都不该见到。
export function stripHostClaudeEnv(env) {
  for (const k of Object.keys(env)) {
    if (/^CLAUDE_CODE_/i.test(k) || /^CLAUDE_AGENT_/i.test(k)) delete env[k];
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
