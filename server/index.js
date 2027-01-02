import express from 'express';
import { createServer } from 'http';
import { spawn } from 'child_process';
import { WebSocketServer } from 'ws';
import cors from 'cors';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync, mkdirSync, watch as fsWatch } from 'fs';
import sessionRoutes, { projectsRoot } from './routes/sessions.js';
import sessionHistoryRoutes from './routes/session-history.js';
import fileRewindRoutes from './routes/file-rewind.js';
import chatRoutes, { queueShutdownDeps, getActiveChatProcesses, abortAllChatSlotsForShutdown, isSessionTurnRunning } from './routes/chat.js';
import { isGuiManagedSessionFileChange } from './utils/gui-session-writes.js';
import sessionProvidersRoutes, { sessionProvidersBodyErrorHandler } from './routes/session-providers.js';
import { setMainServerRef, shutdownAllProxiesAndRoutes } from './services/proxy-route-registry.js';
import { handleProviderConfigChanged, sweepOrphanTmpSettings } from './services/session-providers.js';
import { readCommands } from './services/native-catalog.js';
import { releaseQueuedForShutdown, isQueueBodyPath, isChatBodyPath } from './routes/chat-queue.js';
import { installShutdownSignals, registerShutdownTask, RELEASE_DEADLINE_MS, RESTART_EXIT_CODE } from './utils/shutdown.js';
import processRoutes from './routes/processes.js';
import settingsRoutes, { restoreOpenAIProvider, restoreAnthropicProvider, restoreGeminiProvider, warmupTraceSecrets, activeProviderModelMeta, ensureCustomProvidersMode, reapplyPromptCacheForActiveProvider, applyProviderModelSelection, registerCustomProviderChangedHook } from './routes/settings.js';
import usageRoutes from './routes/usage.js';
import subscriptionUsageRoutes from './routes/subscription-usage.js';
import providerQuotaRoutes from './routes/provider-quota.js';
import pricingRoutes, { bootPricingCatalog } from './routes/pricing.js';
import memoryRoutes from './routes/memory.js';
import promptTemplateRoutes from './routes/prompt-templates.js';
import mcpRoutes, { warmupMcpCache, warmupAvailablePlugins } from './routes/mcp.js';
import { warmupMcpRegistryHome } from './services/mcp-registry.js';
import { getUsageStats } from './services/usage-stats.js';
import terminalRoutes, { handleTerminalMessage, handleTerminalClose, handleTerminalInvalidJson } from './routes/terminal.js';
import computerUseRoutes from './routes/computer-use.js';
import computerUseAccessRoutes, { installComputerUseAccess } from './routes/computer-use-access.js';
import { getGrantToken, getProposalToken, grantTokenMatches, isTauriHost, publishGrantTokenFile, removeGrantTokenFile } from './computer-use/grant-token.js';
import { installWindowGate, windowCredentialOk, windowLoginCookieOk } from './computer-use/window-gate.js';
import forkRoutes from './routes/fork.js';
import sideBranchRoutes, { sideBranchBodyErrorHandler } from './routes/side-branches.js'; // r345 支线会话
import { installSideBranchRuntime, loadSideBranches } from './services/side-branches.js';
import subsessionProposalsRoutes, {
  configureSubsessionProposalsRouter,
  subsessionProposalsBodyErrorHandler,
} from './routes/subsession-proposals.js'; // r366 子会话提案卡
import {
  installSubsessionProposalRuntime,
  loadSubsessionProposals,
} from './services/subsession-proposals.js';
import fileChangesRoutes from './routes/file-changes.js';
import searchRoutes from './routes/search.js';
import checkpointsRoutes from './routes/checkpoints.js';
import { historyBackupSweepPlan, scheduleHistoryBackupSweeps } from './services/history-backup-retention.js';
import agentsRoutes from './routes/agents.js';
import worktreeRoutes from './routes/worktree.js';
import gitRoutes from './routes/git.js';
import uploadRoutes from './routes/upload.js';
import pickerRoutes from './routes/picker.js';
import permissionsRoutes, { dropAllPending } from './routes/permissions.js';
import filesRoutes from './routes/files.js';
import remoteControlRoutes from './routes/remote-control.js';
import workspaceTrustRoutes from './routes/workspace-trust.js';
import { ensureTrustInit } from './services/workspace-trust.js';
import prefsRoutes, { readXsEnabledSync } from './routes/prefs.js';
import controlFeedRoutes from './routes/control-feed.js';
import { bootControlFeed, stopControlFeed } from './services/control-feed.js';
import homeWeatherRoutes from './routes/home-weather.js';
import mediaRoutes, { mediaBodyErrorHandler } from './routes/media.js';
import { createBootstrapRouter } from './routes/bootstrap.js';
import cliCheckRoutes from './routes/cli-check.js';
import diagnosticsRoutes from './routes/diagnostics.js';
import permissionCheckRoutes from './routes/permission-check.js';
import versionCheckRoutes, { warmupEnvCheck } from './routes/version-check.js';
import cliInstallerRoutes, {
  checkLocalSameOriginHeaders,
  cliInstallerBodyErrorHandler,
  isCliInstallerOrOnboardingReq,
  isPhysicalLocalRequest,
  isProtectedLocalOnlyReq,
  isStrictJsonContentType,
  setInheritedProcessEnvProvider,
} from './routes/cli-installer.js';
import { shutdownCliInstaller, sweepManagedCliOnBoot } from './services/cli-installer.js';
import downloadUpdateRoutes from './routes/download-update.js';
import openUrlRoutes from './routes/open-url.js';
import skillsRoutes, { skillsBodyErrorHandler } from './routes/skills.js';
import { cleanupAllSkillStagesSync, sweepSkillStageOnBoot } from './services/skill-staging.js';
import backgroundsRoutes from './routes/backgrounds.js';
import avatarsRoutes from './routes/avatars.js';
import skinsPacksRoutes from './routes/skins-packs.js';
import screenshotRoutes from './routes/screenshot.js';
import imageRoutes from './routes/image.js';
import clientLogRoutes, {
  rotateLogIfBig, writeCrashLog, isBrokenPipeError, createCrashGuard,
} from './routes/client-log.js';
import xsessionRoutes, { xsessionBodyErrorHandler } from './routes/xsession.js'; // r151b 跨会话消息
import automationsRoutes, { automationsBodyErrorHandler } from './routes/automations.js'; // r300 定时自动化任务
import artifactsRoutes, {
  artifactsBodyErrorHandler,
  isArtifactRouteScopedJsonParserPath,
} from './routes/artifacts.js'; // r303/r375 会话专属 Artifacts 聚合、审阅评论、媒体归档与安全导出
import { startPeriodicArtifactCleanup } from './services/artifact-store.js';
import tunnelRoutes from './routes/tunnel.js'; // r335 加密公网隧道控制面
import remoteHostsRoutes from './routes/remote-hosts.js'; // r335 远程主机 SSH 管理
import webPreviewRoutes from './routes/web-preview.js'; // r331 本地网页预览控制路由
import { isActivePreviewProxyOrigin, shutdownWebPreviewProxy } from './services/web-preview-proxy.js';
import { isActiveLocalFilePreviewOrigin, shutdownLocalFilePreviews } from './services/local-file-preview.js';
import managedBrowserRoutes, {
  managedBrowserInternalMcpRouter,
  managedBrowserPreGate,
} from './routes/managed-browser.js'; // r331b/r338 专属隔离工作浏览器
import {
  configureManagedBrowserController,
  installManagedBrowserSession,
  shutdownManagedBrowser,
} from './services/managed-browser-controller.js';
import {
  CANVAS_WS_PATH,
  handleManagedBrowserCanvasUpgrade,
  shutdownManagedBrowserCanvasWs,
} from './services/managed-browser-canvas-ws.js';
import { sweepImportTempOnBoot } from './services/managed-browser-import.js';
import { configureTunnelRuntime, isTunnelActiveOrStarting } from './services/cloudflared-tunnel.js';
import { createHttpCompressionMiddleware } from './utils/http-compression.js';
import { createPrecompressedStaticMiddleware } from './utils/precompressed-static.js';
import { applyStaticAssetCacheHeaders } from './utils/static-cache-headers.js';
import {
  isSessionProviderEndpoint,
  isTunnelRestrictedRead,
  isTunnelRestrictedReq,
  localOnlyAndScopeGateMiddleware,
  matchesApiPrefix,
  pathNormalizationMiddleware,
  pruneLoginFailsMap,
} from './services/local-only-gate.js';
import { validateStrongPassword } from './utils/tunnel-ssh-guard.js';
import { bootAutomations, stopAutomationsScheduler } from './services/automations-scheduler.js';
import { loadXsInbox, sweepXsLeftovers } from './services/xsession-store.js';
import { installXsessionRuntime } from './services/xsession.js';
import { installComputerUseSession } from './computer-use/cu-session.js';
import { startComputerUseControl } from './computer-use/cu-control.js';
import { shutdownCuAccessSync } from './computer-use/cu-access.js';
import {
  authMiddleware, isLocalReq, isAuthorized, parseCookies, verifyToken,
  hasPassword, setPassword, setDefaultRandomPassword, clearPassword, verifyPassword, issueToken, updateConfig, loadConfig,
  requestHostname, getTunnelHostname, checkBrowserOrigin, checkNoOriginFetchSite,
  withNetworkConfigLock, getManagedTunnelHostname, isLoopbackSocket, hasCfMarkerHeaders,
  hasProxyForwardHeaders, isDirectLocalReq,
  isManagedTunnelReq, isStaticTunnelReq, isAnyTunnelReq,
  issueManagedTunnelSession, revokeAllTunnelSessions, revokeCurrentRequestSession,
  getRequestAuthDetails, checkManagedTunnelWsOrigin, registerSessionWs, unregisterSessionWs,
  recordAuditEvent,
  isAllowedHostnameWithCtx, isAllowedHostWithCtx, isTauriDesktopOrigin,
} from './services/auth.js';
import { setupFileWatcher } from './services/file-watcher.js';
import { readStats as readSessionIndexStats } from './services/session-index.js';
import { clients, broadcast, broadcastLocalOnly, sendToClient } from './broadcast.js';
import { getDefaultModel, getAvailableModels, setDefaultModel } from './services/model-resolver.js';
import { isConfigGuardError, sendConfigGuardError } from './utils/guarded-json.js';
import { readdir } from 'fs/promises';
import { homedir, networkInterfaces } from 'os';
import { stripInheritedProviderEnv, computeProviderFingerprint } from './utils/provider-env.js';
import { computeInstanceFingerprint } from './utils/child-env.js';
import { SERVER_EPOCH } from './utils/server-epoch.js';

// r335b: 启动顶层一次性缓存桌面壳托管标识与安装副本单向指纹,
// 供 GET /api/health 只读返回,让 Tauri 壳启动复用与退出前二次复核精确判定归属。
const MANAGED_BY_SHELL = process.env.CGUI_TAURI === '1';
const INSTANCE_FINGERPRINT = computeInstanceFingerprint(fileURLToPath(import.meta.url), {
  platform: process.platform,
  resolveRealpath: true,
});

// 宿主 env 隔离(必须是模块体的第一条语句):Claude Desktop / 一个 claude 会话起的 server
// 会继承宿主的 ANTHROPIC_BASE_URL/_MODEL/_TOKEN。settings.json 切到官方后这些键在
// settings 里已被删,但 model-resolver(provider 名、getDefaultModel 第 4 步)与
// GET /api/provider 都会兜底读 process.env → 官方 provider 被判成 DeepSeek(CLI 四档
// alias 行随之消失、"自动"权限档被降级、费用按第三方单价)。server 自身没有任何合法
// 消费这些键的点(子 CLI 的 env 由 cleanChildEnv 单独构造),boot 时删干净即一处堵死。
// 上面所有 import 只在函数体内读这些键,故此处清理先于任何读点生效。
// r327: 在剥离宿主 provider 环境变量前仅记录布尔状态（绝不保留或回显任何密钥值），
// 供 GET /api/onboarding/status 执行老用户零打扰判定（契约 §4.1 进程环境判据）。
setInheritedProcessEnvProvider(Boolean(
  (typeof process.env.ANTHROPIC_API_KEY === 'string' && process.env.ANTHROPIC_API_KEY.trim())
  || (typeof process.env.ANTHROPIC_AUTH_TOKEN === 'string' && process.env.ANTHROPIC_AUTH_TOKEN.trim())
  || /^(?:1|true)$/i.test(String(process.env.CLAUDE_CODE_USE_BEDROCK || '').trim())
  || /^(?:1|true)$/i.test(String(process.env.CLAUDE_CODE_USE_VERTEX || '').trim())
  || /^(?:1|true)$/i.test(String(process.env.CLAUDE_CODE_USE_FOUNDRY || '').trim()),
));
stripInheritedProviderEnv();

// r322:stdio 断流防护 + 全局崩溃守卫(须早于启动期任何 console/路由日志)。
// stdout 断流(如宿主读取 READY 行后关闭读端)仅标状态静默忽略、不退出;
// stderr 断流(如父进程退出导致 piped stderr 报 EPIPE)立即停写 stderr、最多落 1 条
// crash.log 并以退出码 1 退出,避免 EPIPE -> uncaughtException -> console.error 死循环
// 写爆磁盘与孤儿进程滞留。Tauri 打包版 stderr 重定向到文件、终端下是 TTY,均不触发 EPIPE。
let stdoutBroken = false;
const crashGuard = createCrashGuard({
  writeCrash: writeCrashLog,
  safeStderr: (...args) => console.error(...args),
  onBrokenStderr: () => process.exit(1),
});

process.stdout?.on?.('error', (err) => {
  if (stdoutBroken || isBrokenPipeError(err)) {
    stdoutBroken = true;
    return;
  }
  writeCrashLog('stdoutError', err);
});
process.stderr?.on?.('error', (err) => {
  if (isBrokenPipeError(err)) {
    crashGuard.handleBrokenStderr(err);
    return;
  }
  writeCrashLog('stderrError', err);
});

// r100:对当前已激活的 provider 重新应用一次前缀缓存 env(第三方 + 偏好 auto/on 时才写)。
// r89 只在 provider 切换时写这三个键 —— 升级前就切好第三方的用户升级后不会再切一次,
// 缓存修复对他们等于没上。函数自身幂等(已是目标值不写文件、不改 mtime),失败只记日志:
// 缓存优化不该挡住服务端启动。放在 stripInheritedProviderEnv 之后:第三方判据读的是
// settings.json 的 ANTHROPIC_BASE_URL,与宿主继承的 env 无关,顺序上也不能早于隔离。
(async () => {
  try {
    const r = await reapplyPromptCacheForActiveProvider({ reason: 'boot' });
    console.log(`[prompt-cache] boot reapply: changed=${!!r.changed} thirdParty=${!!r.thirdParty} reason=${r.reason || 'applied'}`);
  } catch (e) {
    console.warn('[prompt-cache] boot reapply failed:', e?.message || e);
  }
})();

const __dirname = dirname(fileURLToPath(import.meta.url));
// 本地 bot 版判据:gitignored 的 bots.local.js 只在本机构建里存在,CI checkout(公开版)没有。
// 网络绑定默认策略与 /api/health 的 localBuild 字段(前端自动更新 gate,防公开版自动更新
// 覆盖带 bot 本地版丢 bots.local.js/FDA)都以此为准。
const IS_LOCAL_BUILD = existsSync(join(__dirname, 'routes', 'bots.local.js'));

import { filterPathDirs, getBundledBinDirPlan, getToolchainEnvSnapshot } from './utils/bundled-tools.js';
// Tauri 启动的 server 从 GUI 进程继承 PATH,通常缺少用户 shell 里手工加的目录。
// curl install.sh 装的 claude 落在 ~/.claude/local/bin(macOS/Linux/Windows 一致),
// npm i -g 装的在 ~/.local/bin 或 NPM prefix。Tauri spawn 不走 shell,这些路径
// 都不在 → spawn('claude') ENOENT → CLI 检测误报"未装"+ chat.js 发消息直接挂。
// 启动时把常见安装路径前置到 PATH,所有后续 spawn / execFile('claude') 一并受益。
(function expandClaudePath() {
  const home = homedir();
  const dirs = [
    join(home, '.claude', 'local', 'bin'),       // 官方 install.sh 默认
    join(home, '.local', 'bin'),                  // pipx / 部分 npm prefix
    join(home, '.npm-global', 'bin'),             // Y1: 常见自定义 npm prefix(npm 不写 PATH 的根治之一)
    join(home, '.pyenv', 'shims'),                // pyenv 垫片(uv/uvx 常落这;MCP 走 uvx 需要)
    join(home, '.cargo', 'bin'),                  // cargo 装的 uv/uvx
    '/opt/homebrew/bin',                          // mac Apple Silicon brew
    '/usr/local/bin',                             // mac Intel brew + 通用
  ];
  if (process.platform === 'darwin') {
    // r65:git-scm.com 官方安装包落 /usr/local/git/bin(靠 /etc/paths.d/git 写登录
    // shell 的 PATH,桌面壳 spawn 的后端看不到)。补挂后 git 检测与所有 spawn 受益。
    dirs.push('/usr/local/git/bin');
  }
  if (process.platform === 'win32') {
    dirs.push(
      join(home, 'AppData', 'Local', 'AnthropicClaude'),
      join(home, '.claude', 'local'),
      join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm'),
    );
  }
  const sep = process.platform === 'win32' ? ';' : ':';
  const existing = filterPathDirs(process.env.PATH || '');
  const lower = (s) => process.platform === 'win32' ? s.toLowerCase() : s;
  // r326/r360: 通过 getToolchainEnvSnapshot() 显式判定回退态，并经 getBundledBinDirPlan() 将损坏的随包 bin/
  // 降级移至 PATH 末尾（不遮蔽系统健康 npx，同时在无系统 uv 机器上保留随包 uvx 兜底）。
  const tcSnap = getToolchainEnvSnapshot();
  const binPlan = getBundledBinDirPlan();
  const bundledDirs = binPlan.prependDirs;
  const degradedDirs = binPlan.appendDirs;
  const isFallback = !tcSnap.nodeMeta.bundled
    && ((bundledDirs.length + degradedDirs.length) > 0 || String(process.env.CGUI_BUNDLED_NODE_FALLBACK || '') === '1');
  const priorityDirs = [
    ...(isFallback && process.execPath ? [dirname(process.execPath)] : []),
    ...bundledDirs,
  ].filter(Boolean);
  const priKeys = new Set(priorityDirs.map(lower));
  const degradedKeys = new Set(degradedDirs.filter(Boolean).map(lower));
  const cleanExisting = existing.filter((d) => d && !priKeys.has(lower(d)) && !degradedKeys.has(lower(d)));
  const cleanExistingLower = new Set(cleanExisting.map(lower));
  const toAdd = [];
  const seenAdd = new Set();
  for (const d of dirs) {
    if (!d) continue;
    const k = lower(d);
    if (priKeys.has(k) || degradedKeys.has(k) || seenAdd.has(k) || cleanExistingLower.has(k)) continue;
    seenAdd.add(k);
    toAdd.push(d);
  }
  const finalDegraded = degradedDirs.filter((d) => d && !priKeys.has(lower(d)));
  // 顺序：健康随包工具 > 进程已有 PATH（尊重用户 nvm/自定义 PATH）> 补齐的常见系统目录 > 降级损坏随包目录
  process.env.PATH = [...priorityDirs, ...cleanExisting, ...toAdd, ...finalDegraded].join(sep);
  // Y1:再问 npm 自己的全局 prefix(用户可能 `npm config set prefix` 到任意目录,
  // npm 不会替用户写 shell PATH → "装成功但 GUI 检测不到"的根因)。异步补挂,
  // 不阻塞启动;后续 spawn 读 process.env.PATH 时已生效。
  (async () => {
    try {
      const { execFile } = await import('child_process');
      const { promisify } = await import('util');
      // CI-1 同款坑:现代 Node execFile 直跑 .cmd 抛 EINVAL → 此前 Windows 上这段
      // 静默失败,npm prefix 从未补进 PATH("npm 装完检测不到"的根因之一)。经 cmd.exe /c,
      // 并改用 `npm config get prefix`(`npm prefix -g` 在部分 npm 版本打印的是 cwd)。
      const { stdout } = process.platform === 'win32'
        ? await promisify(execFile)('cmd.exe', ['/c', 'npm', 'config', 'get', 'prefix'], { timeout: 8000, windowsHide: true })
        : await promisify(execFile)('npm', ['config', 'get', 'prefix'], { timeout: 8000 });
      const prefix = stdout.trim();
      if (!prefix) return;
      const rawBinDir = process.platform === 'win32' ? prefix : join(prefix, 'bin');
      const filteredNew = filterPathDirs(rawBinDir);
      if (!filteredNew.length) return;
      const binDir = filteredNew[0];
      const cur = filterPathDirs(process.env.PATH || '');
      if (cur.map(lower).includes(lower(binDir))) return;
      // 保持 priorityDirs 位于最前、degradedDirs 位于末尾
      const priHead = cur.filter((d) => priKeys.has(lower(d)));
      const degTail = cur.filter((d) => degradedKeys.has(lower(d)) && !priKeys.has(lower(d)));
      const restTail = cur.filter((d) => !priKeys.has(lower(d)) && !degradedKeys.has(lower(d)));
      process.env.PATH = [...priHead, binDir, ...restTail, ...degTail].join(sep);
      console.log('[path] appended npm global bin:', binDir);
    } catch {}
  })();
})();
// 全新机器(从未跑过 claude)没有 ~/.claude 目录,而 settings.json 的 9 处写点
// (provider 切换各分支 / PUT settings / settings-env / global-hooks)都用 writeFile
// 直写不建父目录 → ENOENT"找不到 settings.json"(用户新机实报,还连锁出 provider
// 重复条目)。boot 一次 mkdir 覆盖全部现存与未来写点;已存在时是 no-op。
try { mkdirSync(join(homedir(), '.claude'), { recursive: true }); } catch (e) { console.warn('[boot] mkdir ~/.claude failed:', e.message); }
// Network binding: env > ~/.claude-gui/network.json > loopback default.
// External clients require the GUI password; binding 0.0.0.0 without one would
// expose $HOME-backed actions and spawned Claude sessions to the network, so it
// is forced back to loopback below.
const NETWORK_CONFIG_PATH = join(homedir(), '.claude-gui', 'network.json');
function loadNetworkConfig() {
  try {
    if (existsSync(NETWORK_CONFIG_PATH)) {
      const cfg = JSON.parse(readFileSync(NETWORK_CONFIG_PATH, 'utf-8'));
      let host = cfg.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
      const port = Number.isInteger(cfg.port) && cfg.port >= 1024 && cfg.port <= 65535 ? cfg.port : 6677;
      // HARD SAFETY: never expose 0.0.0.0 without a password. A legacy or
      // hand-edited config that requests network binding but has no passwordHash
      // falls back to loopback so there's never an auth-less open port.
      if (host === '0.0.0.0' && !cfg.passwordHash) {
        // 公开版自愈(用户实报"设了密码保存重启后显示未打开"=陷阱态每次启动静默回落):
        // 公开版本就默认"局域网开+每台随机密码",密码记录丢失时按同一策略重新生成随机
        // 密码保持局域网开启(绝不无密码暴露),横幅会提示新默认密码并建议修改。
        // 本地 bot 版不自愈(个人机器不该未经确认重新开放局域网),维持回落+downgraded 横幅引导。
        const isPublicBuild = !IS_LOCAL_BUILD;
        if (isPublicBuild) {
          try {
            setDefaultRandomPassword();
            console.warn('[network] config requests 0.0.0.0 but password record was missing — regenerated a random default password (public build self-heal), LAN stays enabled.');
            return { host: '0.0.0.0', port };
          } catch {}
        }
        console.warn('[network] config requests 0.0.0.0 but no password is set — falling back to 127.0.0.1. Set a password in Settings → 网络 to enable network access.');
        host = '127.0.0.1';
      }
      return { host, port };
    }
    // 首次无配置(按产品方/用户明确要求区分本地版与公开版):
    //  - 本地 bot 版(routes 下有 *.local.js):默认仅回环 127.0.0.1,局域网由用户自己在设置→网络开。
    //  - 公开版(无 *.local.js,CI checkout 不含 gitignored 的 .local):默认开局域网 0.0.0.0 +
    //    【每台随机】默认密码(非全网统一硬编码,消灭"一个常量打穿所有装机"),明文存 config 供本机 UI
    //    显示一次、defaultPassword:true 提示改。手机连时输那串随机码即可。用户改密码后标记与明文自动清。
    const isLocalBuild = IS_LOCAL_BUILD;
    if (!isLocalBuild) {
      try {
        setDefaultRandomPassword(); // 写 passwordHash + defaultPassword:true + defaultPasswordPlain
        updateConfig({ host: '0.0.0.0', port: 6677 });
        return { host: '0.0.0.0', port: 6677 };
      } catch {}
    }
    return { host: '127.0.0.1', port: 6677 };
  } catch {}
  return { host: '127.0.0.1', port: 6677 };
}
const _netCfg = loadNetworkConfig();
const PORT = process.env.PORT || _netCfg.port;
let HOST = process.env.HOST || _netCfg.host;
if (HOST === '0.0.0.0' && !hasPassword()) {
  console.warn('[network] HOST=0.0.0.0 requested but no password is set — falling back to 127.0.0.1.');
  HOST = '127.0.0.1';
}
// LAN mode = bound to all interfaces. Loosens CORS (below) so a phone hitting
// http://<lanIp>:PORT isn't rejected as cross-origin. `let` because relisten()
// can flip the binding at runtime (设置→网络 的局域网开关,无需重启进程)。
let lanMode = HOST === '0.0.0.0';

const app = express();
// r335: 应用级统一请求路径规范化（必须最前：原始 target 必以 / 开头且不含 #，解码失败/控制符/\ 返 400 INVALID_REQUEST_PATH）
app.use(pathNormalizationMiddleware);
// r331b (选项 A): 独立内部 MCP 通道挂载在全局 25mb jsonParser / window-gate / authMiddleware 之前，自带 5 重独立门禁
app.use(managedBrowserInternalMcpRouter);
// r394: 零依赖异步流式 Brotli/Gzip 压缩中间件（自动绕过 SSE、Set-Cookie、敏感端点、Range/206、HEAD 与小包）
app.use(createHttpCompressionMiddleware({
  shouldSkip: (req) => isSessionProviderEndpoint(req),
}));
// r300 (A02) / r371: 确保 /api/automations*（含大小写/重斜杠变体）的全部响应均携带 no-store 头。
app.use((req, res, next) => {
  if (matchesApiPrefix(req, '/api/automations')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});
// r327: 确保 /api/cli-installer* 与 /api/onboarding* 的全部响应（含 Host/CORS/K3 403、鉴权 401 及 JSON 解析错 400）均携带 no-store 头。
app.use(['/api/cli-installer', '/api/onboarding', '/api/skills'], (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
// r335/r331/r331b/r376: 确保 /api/tunnel*、/api/remote-hosts*、/api/web-preview*、/api/managed-browser* 与会话服务商绑定端点的全部响应均携带 no-store 头（双轨 OR 匹配）。
app.use((req, res, next) => {
  if (
    matchesApiPrefix(req, '/api/tunnel')
    || matchesApiPrefix(req, '/api/remote-hosts')
    || matchesApiPrefix(req, '/api/web-preview')
    || matchesApiPrefix(req, '/api/managed-browser')
    || isSessionProviderEndpoint(req)
  ) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});
// ── DNS-rebinding 防护:Host 头白名单(必须在所有业务中间件/路由最前)──────────────
function isAllowedHostname(h) {
  return isAllowedHostnameWithCtx(h, { lanMode, getLanIps: lanIps });
}
function isAllowedHost(req) {
  return isAllowedHostWithCtx(req, { lanMode, getLanIps: lanIps });
}
// 浏览器来源校验(checkBrowserOrigin)的上下文。lanMode 在箭头函数里现读:运行时切局域网立即生效。
const originGateCtx = { isAllowedHostname, getLanHostnames: () => (lanMode ? lanIps() : []) };
// 拒绝日志的字段值:一律 JSON 引号 + 截断,客户端填的空格/换行/`rule=` 伪造不出新字段。
function logValue(v) {
  if (v === undefined || v === null || v === '') return 'null';
  return JSON.stringify(String(v).slice(0, 200));
}
const CROSS_ORIGIN_BLOCKED = 'Cross-origin request blocked by cc-gui';
// 来源校验抛任何异常都按拒绝处理(rule=internal-error),不放行、不冒成未捕获异常。
function checkOriginSafe(origin, req) {
  try { return checkBrowserOrigin(origin, req, originGateCtx); }
  catch (e) {
    // 只记内部错误信息(如枚举网卡失败),不记请求里任何客户端可控的内容;记日志本身出错也不能抛。
    try { console.warn('[origin-gate] internal error, request rejected: %s', logValue(e?.message)); } catch {}
    return { ok: false, rule: 'internal-error' };
  }
}
function isHeldLocalOnlyRequestEndpoint(req) {
  const np = typeof req.normalizedPath === 'string' ? req.normalizedPath.toLowerCase().replace(/\/+$/, '') : '';
  const lp = typeof req.literalPath === 'string' ? req.literalPath.toLowerCase().replace(/\/+$/, '') : '';
  return (
    np === '/api/permissions/request'
    || lp === '/api/permissions/request'
    || np === '/api/computer-use/access/request'
    || lp === '/api/computer-use/access/request'
  );
}
app.use((req, res, next) => {
  if (isAllowedHost(req)) return next();
  if (isCliInstallerOrOnboardingReq(req)) {
    if (isProtectedLocalOnlyReq(req) && !isPhysicalLocalRequest(req)) {
      return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该操作仅限本机执行' });
    }
    return res.status(403).json({ ok: false, code: 'FORBIDDEN_ORIGIN', error: '拒绝非受信任来源请求' });
  }
  if (isHeldLocalOnlyRequestEndpoint(req) || isSessionProviderEndpoint(req)) {
    res.setHeader('Cache-Control', 'no-store');
    recordAuditEvent({
      event: 'local_only_blocked',
      source: 'lan',
      req,
      detail: `${req.method} ${req.normalizedPath || req.originalUrl || req.url}`,
    });
    if (String(req.method || 'GET').toUpperCase() === 'HEAD') {
      return res.status(403).end();
    }
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，远程访问已拦截' });
  }
  if (matchesApiPrefix(req, '/api/subsession-proposals')) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(403).json({ ok: false, code: 'PROPOSAL_ORIGIN_DENIED', error: '拒绝非受信任 Host 请求' });
  }
  res.status(403).json({ error: 'Host not allowed (DNS-rebinding protection)' });
});
// r366: 子会话提案前置 CORS 预检（位于公网登录态、令牌校验与全局无条件跨源拦截之前）。
// 遵循全站「拒绝 OR、放行 AND + !hasDotDotSegment」规范：仅当 isTauriHost() === true && isLocalReq(req)
// 且 Origin 精确命中 Tauri 三源白名单且 normalizedPath 与 literalPath 双轨 AND 命中（且无 .. 段）时放行 OPTIONS 返 204 并附精确 ACAO + Vary: Origin，
// 严格不下发 Access-Control-Allow-Credentials；非本机请求交由后续公网鉴权与 local-only-gate 裁决。
app.use((req, res, next) => {
  if (!matchesApiPrefix(req, '/api/subsession-proposals')) return next();
  res.setHeader('Cache-Control', 'no-store');
  if (!isLocalReq(req)) return next();
  const origin = req.headers.origin;
  const isCanonicalProposalPath = (p) => (
    typeof p === 'string'
    && (p === '/api/subsession-proposals' || p.startsWith('/api/subsession-proposals/'))
  );
  const dualTrackAllowed = req.hasDotDotSegment !== true
    && isCanonicalProposalPath(req.normalizedPath)
    && isCanonicalProposalPath(req.literalPath);
  if (isTauriHost() && isTauriDesktopOrigin(origin) && dualTrackAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CGUI-Grant-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
      return res.status(204).end();
    }
    req._subsessionTauriCorsAllowed = true;
    return next();
  }
  if (req.method === 'OPTIONS') {
    return res.status(403).json({ ok: false, code: 'PROPOSAL_ORIGIN_DENIED', error: '拒绝非受信任来源预检请求' });
  }
  return next();
});
// r376: 在 L471 隧道 http→https 301、CORS 与鉴权之前，对会话服务商绑定及损坏重置端点执行 !isLocalReq 短路（含外置隧道 HTTP/HTTPS、动态托管全模式、LAN 直连、HEAD/OPTIONS 与路径变形）
app.use((req, res, next) => {
  if (!isSessionProviderEndpoint(req)) return next();
  res.setHeader('Cache-Control', 'no-store');
  if (isLocalReq(req)) return next();
  recordAuditEvent({
    event: 'local_only_blocked',
    source: isAnyTunnelReq(req) ? 'tunnel' : 'lan',
    req,
    detail: `${req.method} ${req.normalizedPath || req.originalUrl || req.url}`,
  });
  if (String(req.method || 'GET').toUpperCase() === 'HEAD') {
    return res.status(403).end();
  }
  return res.status(403).json({
    ok: false,
    code: 'LOCAL_ONLY',
    error: '会话服务商绑定接口仅限本机访问',
  });
});
// ── 隧道 http→https 301(修"http 下 Secure cookie 拒存 → 登录死循环")─────────
// 根因链:CF 边缘 80 端口开着不自动跳转;审计-1 给隧道来源的 cookie 加了 Secure,
// 手机经 http:// 隧道域名登录成功但浏览器在 http 下拒存 Secure cookie → reload 后
// auth-status 无 cookie → 弹回登录页死循环。源站自己动手:Host===配置的
// tunnelHostname 且 CF-Visitor 的 JSON 里 scheme==="http" → 301 到 https。
// 位置约定:在 Host 白名单门之后(evil.com 依旧先 403)、鉴权与限速之前
// (POST /api/login 也 301,不吃密码错误或限速次数)。
// CF-Visitor 只用于判 scheme 这一个用途,不作任何放行依据;无此头 / scheme=https /
// 非隧道 Host / 本机伪造此头(Host 不匹配) / 畸形 JSON → 一律不 301、不 5xx,按原逻辑走。
// ── 隧道 http→https 301（同时覆盖动态托管隧道与历史静态外置隧道） ──────────────
app.use((req, res, next) => {
  if (!isAnyTunnelReq(req)) return next();
  const visitor = req.headers['cf-visitor'];
  if (typeof visitor !== 'string') return next();
  let scheme = null;
  try { scheme = JSON.parse(visitor)?.scheme; } catch { return next(); }
  if (scheme !== 'http') return next();
  const hostOnly = requestHostname(req);
  if (!hostOnly) return next();
  res.redirect(301, `https://${hostOnly}${req.originalUrl}`);
});
// 浏览器来源校验(r155,规则见 services/auth.js 的 checkBrowserOrigin):带 Origin 的请求,
// 来源站点(主机名+端口)必须等于本次访问的 Host 站点 —— 本机别的端口上的网页一律拒。
// 唯一例外是开发代理形态(Vite 的 /api 字符串代理把 Host 改写成后端地址):浏览器自报
// Sec-Fetch-Site 恰为 same-origin、请求来自本机(回环、无 CF 标记、Host 是本机名)、
// 来源主机名是本机名(局域网模式再加本机局域网 IP)时放行。浏览器自报 same-site/cross-site
// 一律拒。没有 Origin 的请求(CLI、MCP、浏览器同源 GET)放行,由密码闸兜底;/api 上无 Origin 但
// 浏览器自报 same-site/cross-site 的,由下方 K3 门拒绝。
// 被拒 → 403 JSON(/api 与非 /api 路径同形,见下方两个错误处理器),路由不执行。
const globalCorsMiddleware = cors((req, cb) => cb(null, {
  origin: (origin, originCb) => {
    if (req._subsessionTauriCorsAllowed === true) {
      return originCb(null, false);
    }
    if (origin && isActivePreviewProxyOrigin(origin)) {
      console.warn(`[cors] blocked active-preview-proxy origin=${logValue(origin)} host=${logValue(requestHostname(req))} path=${logValue(req.originalUrl)}`);
      const err = new Error(CROSS_ORIGIN_BLOCKED);
      err.status = 403;
      err.cguiOriginBlocked = true;
      return originCb(err);
    }
    if (origin && isActiveLocalFilePreviewOrigin(origin)) {
      console.warn(`[cors] blocked active-local-file-preview origin=${logValue(origin)} host=${logValue(requestHostname(req))} path=${logValue(req.originalUrl)}`);
      const err = new Error(CROSS_ORIGIN_BLOCKED);
      err.status = 403;
      err.cguiOriginBlocked = true;
      return originCb(err);
    }
    const verdict = checkOriginSafe(origin, req);
    if (verdict.ok) return originCb(null, true);
    // 拒了要留痕:曾因 403 不记来源,把 7 月的旧拦截噪音误当成隧道故障排查半天。
    console.warn(`[cors] blocked origin=${logValue(origin)} host=${logValue(requestHostname(req))} path=${logValue(req.originalUrl)} sfs=${logValue(req.headers['sec-fetch-site'])} rule=${verdict.rule} rawHost=${logValue(req.headers.host)}`);
    const err = new Error(CROSS_ORIGIN_BLOCKED);
    err.status = 403; // surfaced as a clean 403 by the error handlers below
    err.cguiOriginBlocked = true; // 非 /api 路径的全局错误处理器只认这个标记
    return originCb(err);
  },
}));
// r366 R2-重要 1: /api/subsession-proposals* 的非 Tauri OPTIONS 请求（如非本机未登录或公网受限）不得由全局 cors 提前回 204 终结；
// 恶意跨源仍即时拦截返 403 PROPOSAL_ORIGIN_DENIED，合法同源或无 Origin 放行落入 authMiddleware（401）、local-only-gate（403 LOCAL_ONLY）与路由兜底（405）。
app.use((req, res, next) => {
  if (req.method === 'OPTIONS' && matchesApiPrefix(req, '/api/subsession-proposals')) {
    const origin = req.headers.origin;
    if (origin && isActivePreviewProxyOrigin(origin)) {
      console.warn(`[cors] blocked active-preview-proxy origin=${logValue(origin)} host=${logValue(requestHostname(req))} path=${logValue(req.originalUrl)}`);
      const err = new Error(CROSS_ORIGIN_BLOCKED);
      err.status = 403;
      err.cguiOriginBlocked = true;
      return next(err);
    }
    if (origin && isActiveLocalFilePreviewOrigin(origin)) {
      console.warn(`[cors] blocked active-local-file-preview origin=${logValue(origin)} host=${logValue(requestHostname(req))} path=${logValue(req.originalUrl)}`);
      const err = new Error(CROSS_ORIGIN_BLOCKED);
      err.status = 403;
      err.cguiOriginBlocked = true;
      return next(err);
    }
    const verdict = checkOriginSafe(origin, req);
    if (!verdict.ok) {
      console.warn(`[cors] blocked origin=${logValue(origin)} host=${logValue(requestHostname(req))} path=${logValue(req.originalUrl)} sfs=${logValue(req.headers['sec-fetch-site'])} rule=${verdict.rule} rawHost=${logValue(req.headers.host)}`);
      const err = new Error(CROSS_ORIGIN_BLOCKED);
      err.status = 403;
      err.cguiOriginBlocked = true;
      return next(err);
    }
    return next();
  }
  return globalCorsMiddleware(req, res, next);
});
// r331b: 受管工作浏览器专属前置门禁（位于 Host/CORS 之后、K3 与 window-gate 之前：强制回环、Sec-Fetch-Site 与桌面宿主 28+7 管理凭证）
app.use(managedBrowserPreGate);
// K3(r156,规则见 services/auth.js 的 checkNoOriginFetchSite):双轨 OR 覆盖所有 /api 及路径变体。
app.use((req, res, next) => {
  if (!matchesApiPrefix(req, '/api')) return next();
  const verdict = checkNoOriginFetchSite(req);
  if (verdict.ok) return next();
  console.warn(`[cors] blocked origin=${logValue(req.headers.origin)} host=${logValue(requestHostname(req))} path=${logValue(req.originalUrl)} sfs=${logValue(req.headers['sec-fetch-site'])} rule=${verdict.rule} rawHost=${logValue(req.headers.host)}`);
  const err = new Error(CROSS_ORIGIN_BLOCKED);
  err.status = 403;
  err.cguiOriginBlocked = true;
  return next(err);
});
// r250 安全修复(第 2 轮):原生桌面宿主下的窗口凭证门。模型浏览器打开本机地址后,回环与原生窗口
// 一样免密;这里要求本机回环的 /api/* 带窗口凭证(仅原生窗口经 IPC 取得的 panel-token),静态页面
// 与登录/健康检查放行。挂在所有 /api 路由与 body 解析之前;非 Tauri 宿主与远程请求不生效。
installWindowGate(app);
// r335: POST /api/logout 位于 Host / Origin / K3 / installWindowGate 之后、authMiddleware 之前，
// 采用双轨 AND 匹配（禁止含 .. 段），确保已过期或被吊销会话也能幂等清除 Cookie，同时免疫跨站 CSRF 与路径折叠穿透。
app.use((req, res, next) => {
  if (
    req.method !== 'POST'
    || req.hasDotDotSegment === true
    || req.normalizedPath !== '/api/logout'
    || req.literalPath !== '/api/logout'
  ) {
    return next();
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Clear-Site-Data', '"cache"');
  revokeCurrentRequestSession(req);
  const secure = isAnyTunnelReq(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `cgui_token=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure}`);
  return res.json({ ok: true });
});
// r327 (F3): 将 9 个受保护本机专属端点的回环/Host/Sec-Fetch-Site/Origin 与严格 JSON MIME 门禁提前至 jsonParser 之前，
// 确保非本机或非回环 Host 携带畸形 JSON 时恒先返 403 LOCAL_ONLY / FORBIDDEN_ORIGIN，绝不落入解析层返 400。
app.use((req, res, next) => {
  if (!isProtectedLocalOnlyReq(req)) return next();
  res.setHeader('Cache-Control', 'no-store');
  const hdrCheck = checkLocalSameOriginHeaders(req);
  if (!hdrCheck.ok) {
    return res.status(hdrCheck.status).json({ ok: false, code: hdrCheck.code, error: hdrCheck.error });
  }
  const method = String(req.method || 'GET').toUpperCase();
  if ((method === 'POST' || method === 'DELETE') && !isStrictJsonContentType(req.headers?.['content-type'])) {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: '请求头 Content-Type 必须为 application/json' });
  }
  return next();
});
// r358: 将两条长挂起本机专属端点对本地回环携带反向代理转发头或 CF 边缘标记头的拦截前置至 jsonParser 之前并记审计日志，
// 防止畸形 JSON 抢先返 400 或缓冲 25 MiB 请求体；非回环与公网隧道流量继续走既有 authMiddleware 与 localOnlyAndScopeGateMiddleware。
app.use((req, res, next) => {
  if (!isHeldLocalOnlyRequestEndpoint(req)) return next();
  if (
    isLoopbackSocket(req)
    && !isAnyTunnelReq(req)
    && (hasProxyForwardHeaders(req) || hasCfMarkerHeaders(req))
    && !isDirectLocalReq(req)
  ) {
    res.setHeader('Cache-Control', 'no-store');
    recordAuditEvent({
      event: 'local_only_blocked',
      source: 'lan',
      req,
      detail: `${req.method} ${req.normalizedPath || req.originalUrl || req.url}`,
    });
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，远程访问已拦截',
    });
  }
  return next();
});
// Bumped from default 100kb to 25mb so dragged-in screenshots fit in the JSON body.
// r43:皮肤文件夹导入把 30MB 目录 base64 进 JSON(≈40MB),必须让路给该路由自己挂的
// 45mb 解析器(routes/skins-packs.js);全局限额对其余所有路径原样不动。
// R07:附件元数据端点要按「请求体 UTF-8 字节数」判 1MiB 上限,parse 后拿不到原始字节 →
// verify 里记一次长度(只是读 buf.length,不额外拷贝),路由读 req.jsonBodyBytes。
const jsonParser = express.json({
  limit: '25mb',
  verify: (req, _res, buf) => { req.jsonBodyBytes = buf.length; },
});
// R13:聊天正文另设上限。25mb 是给拖入截图/皮肤导入留的全局额度,不是消息正文的边界 ——
// 实测基线里一条 16MiB 的 prompt 会被原样接受(200 + 起 CLI),把整段送进模型。按 INTERFACE
// 「超出正文上限 → 413 且不启动 CLI」在【解析层】就拒掉:16MiB 的坏包不读进内存、不进路由。
// 8MiB 远高于任何真实文本 prompt(GUI 只发文本;图片/文件走 /api/upload 与本地路径引用)。
const CHAT_BODY_LIMIT = '8mb';
const chatJsonParser = express.json({
  limit: CHAT_BODY_LIMIT,
  verify: (req, _res, buf) => { req.jsonBodyBytes = buf.length; },
});
// r223 第二批第 19 条:排队交付、⚡ 并入与 /api/chat/steer 的正文最终同样整段交给命令行,与 POST /api/chat 共用这个上限(见 isQueueBodyPath)。
// 第三批第 29 条:POST /api/chat 同样按归一后的路径认(/API/chat、/api/chat/ 也进它的处理函数,原先的精确比较让它们走了 25MB 解析器)。
app.use((req, res, next) => {
  const np = req.normalizedPath || req.path || '';
  const rawP = req.path || '';
  const rawNorm = rawP.toLowerCase().replace(/\/+$/, '');
  // r335/r331/r331b/r362/r365/r371/r375: 使用各自路由级严格 JSON 解析器（跳过 25mb 全局解析器）
  if (
    matchesApiPrefix(req, '/api/tunnel')
    || matchesApiPrefix(req, '/api/remote-hosts')
    || matchesApiPrefix(req, '/api/web-preview')
    || matchesApiPrefix(req, '/api/managed-browser')
    || matchesApiPrefix(req, '/api/prefs/browser')
    || matchesApiPrefix(req, '/api/control-feed')
    || matchesApiPrefix(req, '/api/prefs/control-feed')
    || (req.method === 'DELETE' && matchesApiPrefix(req, '/api/automations'))
    || matchesApiPrefix(req, '/api/side-branches')
    || isArtifactRouteScopedJsonParserPath(req)
    || matchesApiPrefix(req, '/api/subsession-proposals')
    || isSessionProviderEndpoint(req)
  ) {
    return next();
  }
  if (req.method === 'POST' && (isChatBodyPath(np) || isChatBodyPath(rawP) || isQueueBodyPath(np) || isQueueBodyPath(rawP))) {
    return chatJsonParser(req, res, next);
  }
  // r332: POST /api/skills/stage/archive 使用路由级流式 binary/multipart 解析与 15 MiB 上限
  if (req.method === 'POST' && (np === '/api/skills/stage/archive' || rawNorm === '/api/skills/stage/archive')) {
    return next();
  }
  return (np === '/api/skins/import-dir' && rawNorm === '/api/skins/import-dir')
    ? next()
    : jsonParser(req, res, next);
});

// Password gate for external clients (no-op for 127.0.0.1 / no-password). Must
// sit before the API routes so an unauthorized phone gets 401 on every call
// except /login + /auth-status. The Mac (loopback) is never challenged.
// 版本号:Tauri 壳启动时用 /api/health 的 version 校验"复用的 6677 server"是否同版本,
// 不符就杀旧 server 起新的 —— 根治"升级 app 却复用了旧 server 进程"导致 cli-check 等
// 旧代码误判(装了 claude 仍提示未装)的问题。
const APP_VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')).version || null; }
  catch { return null; }
})();
app.get('/api/health', (req, res) => {
  // serverEpoch:本次服务实例的标识(进程启动时生成一次,重启必变)。R13 的 turn 幂等域
  // 以它为服务身份 —— 客户端拿旧实例的 epoch 重发会得到 409 TURN_SERVER_CHANGED。
  // r335b: 增量返回只读非敏感字段 managedByShell 与 16 位十六进制 instanceFingerprint。
  res.json({
    ok: true,
    app: 'claude-gui',
    port: PORT,
    version: APP_VERSION,
    localBuild: IS_LOCAL_BUILD,
    serverEpoch: SERVER_EPOCH,
    managedByShell: MANAGED_BY_SHELL,
    instanceFingerprint: INSTANCE_FINGERPRINT,
  });
});
// r327: 受保护的 9 个本机专属端点对非本机来源优先返回 403 LOCAL_ONLY（早于密码鉴权，双轨 OR 匹配且零二次解码）。
app.use((req, res, next) => {
  if (isProtectedLocalOnlyReq(req) && !isPhysicalLocalRequest(req)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该操作仅限本机执行' });
  }
  return next();
});
// r331: 真正外部来源（非回环 socket 或已配置公网隧道）严禁跳过 authMiddleware，设密环境下未认证远端先返 401；
// 仅本机回环直连附带边缘隧道标记头（非配置隧道）直接交由 localOnlyAndScopeGateMiddleware 统一返 403 PREVIEW_LOCAL_ONLY 并记入审计计数。
app.use((req, res, next) => {
  if (
    matchesApiPrefix(req, '/api/web-preview')
    && isLoopbackSocket(req)
    && !isAnyTunnelReq(req)
    && hasCfMarkerHeaders(req)
  ) {
    return localOnlyAndScopeGateMiddleware(req, res, next);
  }
  return next();
});
// r335: 双轨 OR 执行密码鉴权与集中式 LOCAL_ONLY / 动态托管分级隔离（彻底封堵 //api/*、大小写、相对段及参数内编码斜杠绕过）
app.use((req, res, next) => {
  if (!matchesApiPrefix(req, '/api')) return next();
  return authMiddleware(req, res, next);
});
app.use((req, res, next) => {
  if (!matchesApiPrefix(req, '/api')) return next();
  return localOnlyAndScopeGateMiddleware(req, res, next);
});

// API responses are dynamic — never cache them. Without this, iOS Safari applies
// HEURISTIC caching to GET /api/* (no Cache-Control + an ETag is enough): after a
// `cc switch`, the phone's `fetch('/api/model')` served a STALE cached body so the
// model list "didn't change, even on refresh". Desktop Chromium revalidated the
// ETag and dodged it, which is why it only reproduced on the phone.
app.use((req, res, next) => {
  if (!matchesApiPrefix(req, '/api')) return next();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  next();
});

// S2:登录失败限速。无此限制时,配合局域网绑定,在线爆破密码可行(scrypt 只防离线)。
// 按来源 IP 计失败数,≥5 次起指数退避锁定(封顶 5 分钟),成功即清零。纯内存、进程级，设 1024 上限与过期清理防 OOM。
const _loginFails = new Map(); // ip -> { count, until, lastFailAt }
const MAX_LOGIN_FAIL_ENTRIES = 1024;
const LOGIN_FAIL_IDLE_TTL_MS = 15 * 60_000;

function _pruneLoginFails(now = Date.now()) {
  pruneLoginFailsMap(_loginFails, {
    now,
    maxEntries: MAX_LOGIN_FAIL_ENTRIES,
    idleTtlMs: LOGIN_FAIL_IDLE_TTL_MS,
  });
}

// 分桶 key:隧道流量 socket 全是回环(cloudflared 拨入),按 socket 分桶等于全网共享一桶
// (一个攻击者锁死所有隧道用户)且攻击者换个出口 IP 也不换桶(限速对隧道爆破失效)。
// 故仅当三条件同时成立——socket 回环 ∧ Host===配置的 tunnelHostname ∧ cf-ray 存在
// (即确系隧道流量)——才按 CF-Connecting-IP 值分桶(该头由 CF 边缘重写,隧道攻击者
// 无法伪造);其余一律回落 socket 分桶。LAN 直连者伪造 CF 头换桶绕限速的后门由此堵死
// (socket 非回环,三条件直接不成立);取不到 cf-connecting-ip 时回落 socket 共享桶
// (仍限速,安全方向)。CF 头在此只用于【分桶】,绝不用于放行/grant。
function _loginIp(req) {
  const socketIp = req.socket?.remoteAddress || req.ip || 'unknown';
  const loopback = isLoopbackSocket(req);
  if (loopback && isAnyTunnelReq(req) && req.headers?.['cf-ray'] !== undefined) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp) return cfIp;
  }
  return socketIp;
}
function _loginBlockedMs(ip) {
  const r = _loginFails.get(ip);
  if (!r) return 0;
  const now = Date.now();
  if (r.until > now) return r.until - now;
  if (now - (r.lastFailAt || 0) >= LOGIN_FAIL_IDLE_TTL_MS) _loginFails.delete(ip);
  return 0;
}
function _loginRecordFail(ip) {
  const now = Date.now();
  const existing = _loginFails.get(ip);
  if (!existing && _loginFails.size >= MAX_LOGIN_FAIL_ENTRIES) {
    _pruneLoginFails(now);
  }
  const r = existing ? { ...existing } : { count: 0, until: 0, lastFailAt: now };
  if (now - (r.lastFailAt || 0) >= LOGIN_FAIL_IDLE_TTL_MS && r.until <= now) {
    r.count = 0;
    r.until = 0;
  }
  r.count += 1;
  r.lastFailAt = now;
  if (r.count >= 5) r.until = now + Math.min(5 * 60_000, 1000 * 2 ** (r.count - 5));
  // 刷新 LRU 顺序
  _loginFails.delete(ip);
  _loginFails.set(ip, r);
}

// POST /api/login { password } — verify and hand back an HMAC cookie token.
app.post('/api/login', (req, res) => {
  if (!hasPassword() && !isManagedTunnelReq(req)) return res.json({ ok: true, required: false });
  const ip = _loginIp(req);
  const src = isAnyTunnelReq(req) ? 'tunnel' : 'lan';
  const blockedMs = _loginBlockedMs(ip);
  if (blockedMs > 0) {
    const waitSec = Math.ceil(blockedMs / 1000);
    recordAuditEvent({ event: 'login_rate_limited', source: src, req, detail: `限速锁定中（剩余 ${waitSec}s）` });
    return res.status(429).json({ error: `尝试过多，请 ${waitSec} 秒后再试` });
  }
  const { password } = req.body || {};
  if (!verifyPassword(password)) {
    _loginRecordFail(ip);
    recordAuditEvent({ event: 'login_fail', source: src, req, detail: '登录口令校验失败' });
    return res.status(401).json({ error: '密码错误' });
  }
  _loginFails.delete(ip); // 成功登录清零
  if (isManagedTunnelReq(req)) {
    const sess = issueManagedTunnelSession({ req });
    res.setHeader(
      'Set-Cookie',
      `cgui_token=${sess.token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${sess.maxAgeSec}; Secure`,
    );
    recordAuditEvent({ event: 'login_ok', source: 'tunnel', req, detail: `公网托管隧道登录成功（策略 ${sess.scope}）` });
    return res.json({ ok: true });
  }
  // 历史静态外置隧道与局域网保持既有 30 天会话兼容行为
  const secure = isStaticTunnelReq(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `cgui_token=${issueToken()}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 24 * 3600}${secure}`,
  );
  recordAuditEvent({ event: 'login_ok', source: src, req, detail: src === 'tunnel' ? '静态隧道登录成功' : '局域网登录成功' });
  res.json({ ok: true });
});

// GET /api/auth-status — lets the SPA decide whether to show the login screen.
app.get('/api/auth-status', (req, res) => {
  const d = getRequestAuthDetails(req, { touch: false });
  res.json({
    required: d.required,
    authed: d.authed,
    isLocal: d.isLocal,
    viaTunnel: d.viaTunnel,
    ...(d.authed ? { accessProfile: d.accessProfile, sessionExpiresAt: d.sessionExpiresAt } : {}),
  });
});

// GET /api/session-index/stats — 只读的会话画像索引快照(计数器 + 每项目等级/体积)。
// 放在 authMiddleware 之后,与其它 /api 同权限。**不泄漏任何绝对路径**(键只有 projectHash),
// 也不触碰磁盘 —— 纯粹读内存里已有的一份统计。存在的理由:让「缓存到底命中没命中」这类
// 判据可以用断言而不是耗时来测。契约见 .devflow/INTERFACE-20260912-slowload.md §D.3。
app.get('/api/session-index/stats', (req, res) => {
  res.json(readSessionIndexStats());
});

// POST /api/restart — exit with RESTART_EXIT_CODE (75) so the gui.command /
// gui.bat watchdog relaunches immediately without backoff (e.g. after toggling
// LAN mode). Refuses when NOT under the watchdog so a bare `node server/index.js`
// isn't silently killed (which would strand a phone client with no way to bring it back).
app.post('/api/restart', (req, res) => {
  // watchdog(gui.command / gui.bat)启动:以专属退出码 RESTART_EXIT_CODE(75)退出,
  // 守护脚本据此识别为应用内重启并免退避立即拉起新进程读新配置。
  if (process.env.CGUI_WATCHDOG === '1') {
    res.json({ ok: true, restarting: true });
    setTimeout(() => process.exit(RESTART_EXIT_CODE), 250);
    return;
  }
  // Tauri 双击启动:无 watchdog,但能运行时 relisten 切换 host(局域网开关),不重启
  // 进程。port 变更不支持(webview 连固定端口)——只切 host。先发响应再延迟 relisten,
  // 否则 closeAllConnections 会断掉当前这个请求的连接,res 发不出去。
  if (process.env.CGUI_TAURI === '1') {
    const target = loadNetworkConfig().host; // 已过 HARD SAFETY 回落
    res.json({ ok: true, relistening: true, host: target });
    setTimeout(() => { relisten(target).catch((e) => console.error('[network] relisten failed:', e.message)); }, 250);
    return;
  }
  // 纯命令行(node server/index.js)既非 watchdog 也非 Tauri:拒绝,避免掐死 server
  // 把手机端晾在没法恢复的状态。
  return res.status(409).json({
    error: '当前不是通过守护脚本或 GUI 启动，无法自动重启。请用 gui.command 启动 GUI。',
    watchdog: false,
  });
});

// API routes
// r398 M2: GET/HEAD /api/bootstrap 首屏聚合引导接口（四层 Fail-Closed + 5 档同源脱敏）
app.use('/api', createBootstrapRouter({
  getHealthMeta: () => ({
    app: 'claude-gui',
    port: PORT,
    version: APP_VERSION,
    localBuild: IS_LOCAL_BUILD,
    serverEpoch: SERVER_EPOCH,
    managedByShell: MANAGED_BY_SHELL,
    instanceFingerprint: INSTANCE_FINGERPRINT,
  }),
  agentsRouter: agentsRoutes,
  permissionsRouter: permissionsRoutes,
}));
// r376: 会话级服务商隔离路由（静态 /sessions/provider-bindings/reset 先于动态 :sessionId；全路径 !isLocalReq 双检）
app.use('/api', sessionProvidersRoutes);
app.use('/api', sessionProvidersBodyErrorHandler);
// R25 历史变换(dry-run 预览 → 提交)必须先于 sessions 路由:同一批路径由它作答。
app.use('/api', sessionHistoryRoutes);
// r228:文件还原三接口(3.2.1–3.2.3),路径与 sessions 路由不重叠
app.use('/api', fileRewindRoutes);
app.use('/api', sessionRoutes);
app.use('/api', chatRoutes);
app.use('/api', processRoutes);
app.use('/api', settingsRoutes);
app.use('/api', usageRoutes);
app.use('/api', subscriptionUsageRoutes);
app.use('/api', providerQuotaRoutes);
app.use('/api', pricingRoutes);
app.use('/api', memoryRoutes);
app.use('/api', promptTemplateRoutes);
app.use('/api', mcpRoutes);
app.use('/api', terminalRoutes);
app.use('/api', computerUseRoutes);
app.use('/api', computerUseAccessRoutes);
app.use('/api', forkRoutes);
app.use('/api', sideBranchRoutes);
app.use('/api', sideBranchBodyErrorHandler);
configureSubsessionProposalsRouter({ isAllowedHost, checkOrigin: checkOriginSafe });
app.use('/api', subsessionProposalsRoutes);
app.use('/api', subsessionProposalsBodyErrorHandler);
app.use('/api', fileChangesRoutes);
app.use('/api', searchRoutes);
app.use('/api', checkpointsRoutes);
app.use('/api', agentsRoutes);
app.use('/api', worktreeRoutes);
app.use('/api', gitRoutes);
app.use('/api', uploadRoutes);
app.use('/api', pickerRoutes);
app.use('/api', permissionsRoutes);
app.use('/api', filesRoutes);
app.use('/api', remoteControlRoutes);
app.use('/api', workspaceTrustRoutes); // r249a 信任此工作区
app.use('/api', prefsRoutes);
app.use('/api', controlFeedRoutes); // r377 总控推送更新与每日金句（路由级 16 KiB 严格 JSON 解析与 405 方法约束）
app.use('/api', homeWeatherRoutes);
app.use('/api', mediaRoutes);
app.use('/api', cliCheckRoutes);
app.use('/api', diagnosticsRoutes);
app.use('/api', permissionCheckRoutes);
app.use('/api', versionCheckRoutes);
app.use('/api', cliInstallerRoutes);
app.use('/api', cliInstallerBodyErrorHandler);
app.use('/api', downloadUpdateRoutes);
app.use('/api', openUrlRoutes);
app.use('/api', skillsRoutes);
app.use('/api', skillsBodyErrorHandler);
app.use('/api', backgroundsRoutes);
app.use('/api', avatarsRoutes); // r78 provider 头像(上传/抓取落地 + 回源)
app.use('/api', skinsPacksRoutes); // r11-③ 皮肤包(/api/skins,避开既有 /api/skills)
app.use('/api', screenshotRoutes);
app.use('/api', imageRoutes); // r16-3 生图(/api/image-providers、/api/image/*),配置独立不碰 settings.json
app.use('/api', clientLogRoutes); // r29 取证:前端错误上报落 client.log(挂在 authMiddleware 之后自动带鉴权)
app.use('/api', xsessionRoutes); // r151b 跨会话消息(总开关关时除 config 外一律 409,见 routes/xsession.js)
app.use('/api', xsessionBodyErrorHandler); // 必须在下方通用错误处理之前:把 /api/xsession/* 的请求体解析错误改回本节错误体
app.use('/api', mediaBodyErrorHandler); // r298:把 /api/media/* 与 /api/prefs/media-lyrics 的 JSON 解析错误(含 null)补齐 no-store 与契约错误码
app.use('/api', automationsRoutes); // r300 定时自动化任务与收件箱
app.use('/api', automationsBodyErrorHandler); // 把 /api/automations* 已鉴权的 JSON 解析错误统一映射为 AUTO_INVALID_INPUT
app.use('/api', artifactsRoutes); // r303/r375 会话专属 Artifacts 聚合、审阅评论、媒体归档与安全导出
app.use('/api', artifactsBodyErrorHandler); // 把产物与文件定位路由的请求体错误映射到契约错误码
startPeriodicArtifactCleanup();
app.use('/api', tunnelRoutes); // r335 加密公网隧道控制面（本机专属 + 路由级 16 KiB JSON 解析）
app.use('/api', remoteHostsRoutes); // r335 远程主机 SSH 管理（本机专属 + 路由级 16 KiB JSON 解析）
app.use('/api', webPreviewRoutes); // r331 本地网页预览控制路由（本机专属 + 路由级 8 KiB JSON 解析）
app.use('/api', managedBrowserRoutes); // r331b 专属隔离工作浏览器（本机专属 + 路由级三级严格 JSON 解析）
configureManagedBrowserController({ port: PORT });
configureTunnelRuntime({ port: PORT, broadcastLocal: broadcastLocalOnly });
// r151b:向 chat.js 挂跨会话钩子 —— /chat 入口钩子常驻(请求没带两个新字段时立即放行),回合开始 / 结束钩子只在总开关开着时挂。
// 在 server.listen 之前做,保证第一个 /chat 请求到来时入口钩子已在位。
installXsessionRuntime();
// r250:向 chat.js 挂电脑操控会话注入钩子(冷启前建运行时、按会话注入两个 MCP、工具名单、令牌登记)。
installComputerUseSession({ port: PORT });
// r331b (选项 A): 独立注册受管工作浏览器 MCP 会话注入钩子（服从 headless/disableBrowserTools/aiBridgeEnabled）。
installManagedBrowserSession({ port: PORT });
// r250 T5:确认卡通道装配(令牌校验、权限档来源、会话结束/停止钩子)。
installComputerUseAccess();
// r250 T6:电脑操控启动引导(单实例目录锁、陈旧残留清理、前台到期恢复、权限基线、退出停运行时并释放锁)。
// 必须在 server.listen 之前做,保证第一个请求到来时锁已取、状态可读。
try { await startComputerUseControl({ port: PORT }); } catch (e) { console.error('[computer-use] 启动引导失败:', e?.message || e); }
// r250 安全修复:原生 Tauri 外壳宿主下把面板凭证写到 ~/.claude-gui/cu-runtime/panel-token(0600),
// 由外壳经原生 IPC 交给页面;普通浏览器页面拿不到。失败只记原因(绝不打印 token),不影响启动。
if (isTauriHost()) {
  // 上一进程强杀/崩溃可能留下旧 panel-token:先清除再写入本次的新凭证(旧凭证随旧进程失效)。
  try { removeGrantTokenFile(); } catch { /* 不存在或删除失败都继续覆盖写入 */ }
  try { publishGrantTokenFile(); } catch (e) { console.warn(`[computer-use] 写面板凭证文件失败：${e && e.message ? e.message : e}`); }
  // 退出清理:结束信号统一处理(utils/shutdown.js)的 kill 阶段同步删除 panel-token,不留凭证文件。
  registerShutdownTask('cu-panel-token', () => { removeGrantTokenFile(); }, { phase: 'kill' });
}

// Auto-load optional local-only routes only when explicitly requested. These
// files are gitignored personal integrations; packaged/public builds must not
// activate them just because a local working tree had them during bundling.
if (process.env.CGUI_ENABLE_LOCAL_ROUTES === '1') {
  try {
    const routesDir = join(__dirname, 'routes');
    const localFiles = (await readdir(routesDir)).filter((f) => f.endsWith('.local.js'));
    for (const f of localFiles) {
      try {
        const mod = await import(`./routes/${f}`);
        if (mod.default) { app.use('/api', mod.default); console.log(`[local] mounted routes/${f}`); }
      } catch (e) { console.warn(`[local] failed to load routes/${f}:`, e.message); }
    }
  } catch {}
}

// GET /api/network — current binding + LAN addresses for the Settings UI.
function lanIps() {
  const out = [];
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}
app.get('/api/network', (req, res) => {
  const watchdog = process.env.CGUI_WATCHDOG === '1';
  // configHost=配置文件想要的绑定;与 live HOST 不一致(典型:配置 0.0.0.0 但 passwordHash
  // 丢失被 HARD SAFETY 回落)→ downgraded,前端据此显示红色横幅引导补密码,不再静默"显示没打开"。
  const _fileCfg = loadConfig();
  const configHost = _fileCfg.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
  res.json({
    host: HOST, port: PORT, lanMode, lanIps: lanIps(),
    configHost, downgraded: configHost === '0.0.0.0' && !lanMode,
    configPath: NETWORK_CONFIG_PATH,
    hasPassword: hasPassword(),
    watchdog,
    // Tauri 双击启动虽无 watchdog,但能运行时 relisten 切 host → 重启按钮可用。
    canRestart: watchdog || process.env.CGUI_TAURI === '1',
    // 公开版首启的【随机】默认密码未改 → 前端横幅提示"你在用默认密码 XXXX,建议修改"。
    defaultPassword: loadConfig().defaultPassword === true,
    // 明文只回给【本机请求】(本机 UI 要显示给用户抄到手机);远程/未鉴权不给,避免泄露默认密码。
    defaultPasswordPlain: (isLocalReq(req) && loadConfig().defaultPassword === true)
      ? (loadConfig().defaultPasswordPlain || null) : null,
  });
});
// POST /api/network — persist binding to ~/.claude-gui/network.json. Takes effect
// after a restart (we never relisten at runtime). host limited to loopback or
// all-interfaces; port to the unprivileged range. Enabling 0.0.0.0 REQUIRES a
// password (set here or already on file) — no auth-less network exposure.
// Merges into the config so the password hash / token secret survive.
app.post('/api/network', async (req, res) => {
  const { host, port, password } = req.body || {};
  if (host !== '0.0.0.0' && host !== '127.0.0.1') {
    return res.status(400).json({ error: 'host 必须是 127.0.0.1 或 0.0.0.0' });
  }
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) {
    return res.status(400).json({ error: '端口需为 1024–65535 的整数' });
  }
  return withNetworkConfigLock(async () => {
    if (host === '0.0.0.0' && !hasPassword() && !(typeof password === 'string' && password.length >= 6)) {
      return res.status(400).json({ error: '开启局域网访问必须先设置访问密码（至少 6 位）', needPassword: true });
    }
    if (typeof password === 'string' && password.length > 0 && isTunnelActiveOrStarting()) {
      const strongChk = validateStrongPassword(password);
      if (!strongChk.ok) {
        return res.status(400).json({ ok: false, code: 'TUNNEL_WEAK_PASSWORD', error: strongChk.error });
      }
    }
    try {
      if (typeof password === 'string' && password.length >= 6) {
        setPassword(password);
        updateConfig({ defaultPassword: false });
        if (isTunnelActiveOrStarting()) {
          revokeAllTunnelSessions({ recordAudit: true, detail: '修改访问密码并吊销旧隧道会话' });
        }
      }
      // updateConfig merges so passwordHash / tokenSecret aren't clobbered.
      updateConfig({ host, port: p });
      res.json({ ok: true, host, port: p, restartRequired: true, watchdog: process.env.CGUI_WATCHDOG === '1' });
    } catch (e) {
      res.status(500).json({ error: '写入配置失败：' + e.message });
    }
  });
});

// POST /api/network/password { password } | { clear:true } — change/remove the
// access password independently of the host toggle.
// r26-H2:局域网监听(0.0.0.0)下禁止清密码 —— 清掉的瞬间 LAN 全员免密放行(密码等价于
// 全主机 RCE)。live 绑定或配置文件任一为 0.0.0.0 都拒:配置侧的 0.0.0.0 会在下次重启
// 生效,现在清密码 = 给下一次启动埋免密暴露。要清必须先把监听地址改回 127.0.0.1。
app.post('/api/network/password', async (req, res) => {
  const { password, clear } = req.body || {};
  return withNetworkConfigLock(async () => {
    if (clear) {
      if (isTunnelActiveOrStarting()) {
        return res.status(409).json({
          ok: false,
          code: 'TUNNEL_PASSWORD_REQUIRED',
          error: '公网隧道运行或启动期间必须保留强口令；请先停止公网隧道',
        });
      }
      const configHost = loadConfig().host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
      if (lanMode || configHost === '0.0.0.0') {
        return res.status(409).json({
          error: '局域网监听模式下必须保留访问密码；要清密码请先把监听地址改回 127.0.0.1',
          lanMode: true,
        });
      }
      clearPassword();
      return res.json({ ok: true, hasPassword: false });
    }
    if (isTunnelActiveOrStarting()) {
      const check = validateStrongPassword(password);
      if (!check.ok) {
        return res.status(400).json({ ok: false, code: 'TUNNEL_WEAK_PASSWORD', error: check.error });
      }
      setPassword(password);
      const { revokedCount } = revokeAllTunnelSessions({ recordAudit: true, detail: '运行中修改访问密码并吊销旧隧道会话' });
      return res.json({ ok: true, hasPassword: true, hasStrongPassword: true, revokedCount });
    }
    if (typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ error: '密码至少 6 位' });
    }
    const { passwordStrong } = setPassword(password);
    return res.json({ ok: true, hasPassword: true, hasStrongPassword: passwordStrong });
  });
});

// GET /api/model — current default model + available models
app.get('/api/model', async (req, res) => {
  try {
    // r125:官方 / 导入 provider 若在 provider-models.json 里做过"要显示哪些模型"的选择,
    // available 只显示选择(+ 当前模型 + CLI 别名);没有选择 → getAvailableModels 原样。
    const data = await applyProviderModelSelection(await getAvailableModels());
    // settings.json 的默认思考强度(env.CLAUDE_CODE_EFFORT_LEVEL)。前端 effort 选择器
    // 原本只读 localStorage,会出现"settings 设了 high 却显示默认"(实际 CLI 不传
    // --effort 时读 settings 用 high,只是显示没反映)。返回它供前端在 localStorage 为空
    // 时显示,让显示与实际一致。
    let defaultEffort = '';
    try {
      const s = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf-8').replace(/^\uFEFF/, ''));
      defaultEffort = s.env?.CLAUDE_CODE_EFFORT_LEVEL || '';
    } catch {}
    // r10-9:当前激活 provider 的每模型思考能力声明(null = 无声明,全档可用)。
    const modelMeta = await activeProviderModelMeta();
    res.json({ model: data.current, available: data.models, provider: data.provider, defaultEffort, modelMeta });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/model — set default model
app.put('/api/model', async (req, res) => {
  try {
    const { model } = req.body;
    if (!model) return res.status(400).json({ error: 'model is required' });
    await setDefaultModel(model);
    res.json({ ok: true, model });
  } catch (err) {
    // r145 F1:settings.json 损坏 / 读不出 → 与 settings 路由同一出口:409 { error, code, file, backup }。
    if (isConfigGuardError(err)) return sendConfigGuardError(res, err);
    // setDefaultModel 的官方端点残留守卫抛 err.status=400(用户输入问题,不是服务端故障)。
    res.status(err.status || 500).json({ error: err.message });
  }
});

// 仅作 UI 提示用，绝不在 server 端做命令路由。所有 slash 一律原样透传给 CLI，由 CLI 自己决定如何处理。
// r229(方案 1.6):命令列表以命令行原生为准(services/native-catalog.js);这张表降为【备注表】——
//   只给原生列表里同名的内置条目附中文说明、interactiveOnly、requiresAnthropic、note;
//   命令行拿不到且没有旧值时(接口第三节第 2–6 行),表里的内置命令作为兜底条目返回(source:'builtin')。
//   interactiveOnly: true   实测 `claude -p "/xxx"` 会返回 "isn't available in this environment"
//   requiresAnthropic       cc switch 到第三方端点后的可用性，与 CLI 是否支持 -p 正交
const BUILTIN_COMMANDS = [
  // -p 模式 CLI 会真正执行
  { name: '/clear',           desc: '清除当前会话上下文' },
  { name: '/compact',         desc: '压缩会话历史' },
  { name: '/cost',            desc: '显示当前会话费用', requiresAnthropic: 'partial', note: '第三方端点 token 计价不准' },
  { name: '/init',            desc: '生成项目 CLAUDE.md' },
  { name: '/resume',          desc: '恢复会话' },
  { name: '/review',          desc: '代码审查(2.1.223 起为 /code-review 别名)' },
  { name: '/goal',            desc: '设定目标，Claude 停止前会检查是否达成（参数：<condition> | clear）' },
  { name: '/code-review',     desc: '评审当前分支或指定 PR 的代码改动（由 code-review 插件提供，未安装时不可用）' },
  { name: '/pr-comments',     desc: '查看 PR 评论' },
  { name: '/security-review', desc: '安全审查' },
  { name: '/bug',             desc: '报告 Bug', requiresAnthropic: 'partial', note: '上报到 Anthropic' },
  { name: '/add-dir',         desc: '添加工作目录' },
  { name: '/export',          desc: '导出会话' },
  { name: '/todos',           desc: '查看任务列表' },
  { name: '/context',         desc: '上下文用量明细', note: 'GUI 顶部徽章已原生展示，点击徽章看分类明细' },
  { name: '/usage',           desc: '订阅用量', requiresAnthropic: 'partial', note: 'GUI 用量面板已原生展示' },
  // CLI 的 /btw 是交互式专属(stream-json 里发送被拒),GUI 前端拦截后走 /api/chat/btw
  // (headless fork,不污染主会话),故对用户可用,不标 interactiveOnly。
  { name: '/btw',             desc: '旁问一个问题（参数：<question>），不打断当前工作、不写入会话历史' },
  { name: '/side',            desc: '新建支线会话（可选参数：<问题>），完整继承上下文并在独立窗格并行运行' },
  // CLI 内置 skill。描述里必须写清存活边界：调度器跑在本回合的 CLI 子进程内，
  // 进程被回收或 GUI 关闭即停（server/routes/chat.js 的 cron 保活豁免只把回收推迟到 2 小时）。
  { name: '/loop',            desc: '按间隔重复执行一个提示或斜杠命令（如 /loop 5m /foo）；省略间隔则由模型自行掌握节奏。循环由本地 CLI 进程驱动，关闭 GUI 或进程被回收后停止' },

  // -p 模式 CLI 拒绝（交互式专属）
  { name: '/branch',         desc: '从当前对话分叉出一条新线，在不影响原会话的前提下试另一种方向（fork）', interactiveOnly: true, note: 'GUI 已原生实现：每条消息/回复的「分叉」按钮从该处精确分叉（只保留到此的上下文），在最后一条分叉等价于整会话' },
  { name: '/rewind',         desc: '回退会话/代码', interactiveOnly: true, note: 'GUI 用消息上的回滚/checkpoint 菜单实现' },
  { name: '/rename',         desc: '重命名会话', interactiveOnly: true, note: 'GUI 直接点会话标题即可编辑' },
  { name: '/bashes',         desc: '后台 shell 列表', interactiveOnly: true, note: 'GUI 进程面板已原生展示' },
  { name: '/help',           desc: '帮助', interactiveOnly: true },
  { name: '/status',         desc: '会话状态', interactiveOnly: true },
  { name: '/doctor',         desc: '健康检查', interactiveOnly: true },
  { name: '/mcp',            desc: 'MCP 管理', interactiveOnly: true },
  { name: '/config',         desc: '配置', interactiveOnly: true },
  { name: '/permissions',    desc: '权限设置', interactiveOnly: true },
  { name: '/model',          desc: '切换模型', interactiveOnly: true, requiresAnthropic: 'partial' },
  { name: '/memory',         desc: '编辑 CLAUDE.md', interactiveOnly: true },
  { name: '/agents',         desc: '子代理管理(CLI 交互向导已于 2.1.198 移除;GUI 的 Agent 面板为原生实现)', interactiveOnly: true },
  { name: '/vim',            desc: 'Vim 模式', interactiveOnly: true },
  { name: '/terminal-setup', desc: '终端集成', interactiveOnly: true },
  { name: '/login',          desc: 'Anthropic 登录', interactiveOnly: true, requiresAnthropic: 'full' },
  { name: '/logout',         desc: '退出登录', interactiveOnly: true, requiresAnthropic: 'full' },
  { name: '/fast',           desc: 'Opus Fast', interactiveOnly: true, requiresAnthropic: 'full' },
  { name: '/remote-control', desc: '远程控制会话', interactiveOnly: true, requiresAnthropic: 'full',
    note: 'claude --remote-control 是 CLI flag，需在终端启动' },
];

// 备注表里的条目 → 接口条目(只带有值的元数据字段)
function builtinNoteEntry(n) {
  return {
    name: n.name, desc: n.desc, source: 'builtin',
    ...(n.interactiveOnly ? { interactiveOnly: true } : {}),
    ...(n.requiresAnthropic ? { requiresAnthropic: n.requiresAnthropic } : {}),
    ...(n.note ? { note: n.note } : {}),
  };
}
const BUILTIN_NOTES = new Map(BUILTIN_COMMANDS.map((n) => [n.name, n]));

/** 原生命令列表 + 备注表 → 菜单条目;原生没读到(null)→ 备注表兜底。界面自己拦截的 /btw 始终在。 */
function applyBuiltinNotes(nativeCommands) {
  if (!Array.isArray(nativeCommands)) return BUILTIN_COMMANDS.map(builtinNoteEntry);
  const out = nativeCommands.map((c) => {
    const n = c.source === 'builtin' ? BUILTIN_NOTES.get(c.name) : null;
    if (!n) return c;
    return { ...c, ...builtinNoteEntry(n), ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}), ...(c.aliases ? { aliases: c.aliases } : {}) };
  });
  if (!out.some((c) => c.name === '/btw')) out.push(builtinNoteEntry(BUILTIN_NOTES.get('/btw')));
  if (!out.some((c) => c.name === '/side')) out.push(builtinNoteEntry(BUILTIN_NOTES.get('/side')));
  return out;
}

const isRefreshParam = (v) => v === '1' || v === 'true';

// GET /api/slash-commands?cwd=&sessionId=&refresh=1 —— 始终 200(前端不看状态码,非 200 会让菜单变空)。
app.get('/api/slash-commands', async (req, res) => {
  let commands = null;
  let native = null;
  let cwdError = null; // r243:工作区路径不可用时的说明(200 + 顶层 error)
  try {
    ({ commands, native, error: cwdError = null } = await readCommands({
      cwd: req.query.cwd,
      sessionId: typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined,
      refresh: isRefreshParam(req.query.refresh),
    }));
  } catch (err) {
    native = { origin: 'probe', stale: false, error: { code: 'CLI_UNAVAILABLE', message: String(err?.message || err) }, at: Date.now() };
  }
  // Tell the client which endpoint is currently active so it can gray out
  // subscription-only commands when cc switch points to a third-party endpoint.
  let provider = 'Anthropic';
  try {
    const data = await getAvailableModels();
    provider = data.provider || 'Anthropic';
  } catch {}
  const isAnthropic = provider === 'Anthropic';
  res.json({ commands: applyBuiltinNotes(commands), provider, isAnthropic, native, ...(cwdError ? { error: cwdError } : {}) });
});

// CORS / error handler: a blocked cross-origin request reaches here via the
// cors callback's Error. Return a clean 403 (with JSON) instead of letting it
// fall through to Express's default 500 HTML page.
app.use((err, req, res, next) => {
  if (!matchesApiPrefix(req, '/api')) return next(err);
  if (res.headersSent) return next(err);
  const np = req.normalizedPath || req.path || '';
  const rawP = req.path || req.originalUrl || '';
  // r223 第二批第 19 条:排队交付、⚡ 并入与 steer 超过聊天正文上限 → 413 request-too-large(steer 改动前的超限应答)。
  if ((isQueueBodyPath(np) || isQueueBodyPath(rawP)) && (err?.type === 'entity.too.large' || err?.status === 413)) {
    return res.status(413).json({ ok: false, code: 'request-too-large', error: '消息内容过大' });
  }
  if (matchesApiPrefix(req, '/api/chat/steer')) {
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({ ok: false, code: 'request-too-large', error: '消息内容过大' });
    }
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
      return res.status(400).json({ ok: false, code: 'malformed-json', error: '请求 JSON 格式错误' });
    }
  }
  // R13:POST /api/chat 的正文超限/畸形 JSON 也必须回同一套 {ok:false,code,error} 信封
  // (不能落到下面通用的 {error} 兜底)。超限即拒,不启动 CLI。r223 第三批第 29 条:路径判断同选解析器那一处(isChatBodyPath)。
  if (isChatBodyPath(np) || isChatBodyPath(rawP)) {
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({ ok: false, code: 'CHAT_TOO_LARGE', error: `消息内容过大（上限 ${CHAT_BODY_LIMIT}）` });
    }
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
      return res.status(400).json({ ok: false, code: 'CHAT_INVALID_INPUT', error: '请求 JSON 格式错误' });
    }
  }
  if (matchesApiPrefix(req, '/api/prefs/subagent-spawn-approval')) {
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: 'enabled 必须是布尔值' });
    }
  }
  if (matchesApiPrefix(req, '/api/prefs/home-weather')) {
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: '请求体必须为合法 JSON 对象' });
    }
  }
  if (matchesApiPrefix(req, '/api/prefs/busy-send-mode')) {
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      if (!isAuthorized(req)) {
        return res.status(401).json({ error: 'unauthorized', authRequired: true });
      }
      if (isTunnelRestrictedReq(req)) {
        return res.status(403).json({ ok: false, code: 'TUNNEL_SCOPE_RESTRICTED', error: '当前公网访问模式禁止修改此偏好设置' });
      }
      return res.status(400).json({ ok: false, code: 'BUSY_SEND_MODE_INVALID', error: 'value 必须是 queue / steer 之一' });
    }
  }
  if (matchesApiPrefix(req, '/api/prefs/input-predict')) {
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      if (!isAuthorized(req)) {
        return res.status(401).json({ error: 'unauthorized', authRequired: true });
      }
      if (isTunnelRestrictedReq(req)) {
        return res.status(403).json({ ok: false, code: 'TUNNEL_SCOPE_RESTRICTED', error: '当前公网访问模式禁止修改输入预测增强配置' });
      }
      return res.status(400).json({ ok: false, code: 'INPUT_PREDICT_INVALID', error: '请求体必须为合法 JSON 对象' });
    }
  }
  if (err?.cguiOriginBlocked && isCliInstallerOrOnboardingReq(req)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(403).json({ ok: false, code: 'FORBIDDEN_ORIGIN', error: '拒绝非受信任来源请求' });
  }
  if (err?.cguiOriginBlocked && matchesApiPrefix(req, '/api/web-preview')) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(403).json({ ok: false, code: 'PREVIEW_LOCAL_ONLY', error: '本地网页预览拒绝跨站或非同源请求' });
  }
  if (err?.cguiOriginBlocked && matchesApiPrefix(req, '/api/managed-browser')) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(403).json({ ok: false, code: 'MB_LOCAL_ONLY', error: '工作浏览器接口拒绝跨站或非同源请求' });
  }
  if (err?.cguiOriginBlocked && matchesApiPrefix(req, '/api/prefs/browser')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '浏览器偏好接口拒绝跨站或非同源请求' });
  }
  if (err?.cguiOriginBlocked && matchesApiPrefix(req, '/api/subsession-proposals')) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(403).json({ ok: false, code: 'PROPOSAL_ORIGIN_DENIED', error: '拒绝非受信任来源请求' });
  }
  if (err?.cguiOriginBlocked) {
    res.setHeader('Cache-Control', 'no-store');
  }
  const status = err?.status || 500;
  res.status(status).json({ error: err?.message || 'internal error' });
});
// 非 /api 路径被来源校验拒绝:同样回 403 JSON。否则落到 Express 默认错误页(带堆栈和本机
// 绝对路径的 HTML)。只认 cors 回调打的标记,其余错误原样交给后续处理。
app.use((err, req, res, next) => {
  if (!err?.cguiOriginBlocked || res.headersSent) return next(err);
  res.setHeader('Cache-Control', 'no-store');
  res.status(403).json({ error: CROSS_ORIGIN_BLOCKED });
});

// Serve static frontend in production.
// IMPORTANT: index.html must NEVER be cached — its inline <script src> points
// to a content-hashed bundle (e.g. index-G15SFXlT.js). If the browser caches
// index.html, it keeps loading the OLD bundle hash forever even after rebuilds.
// Hashed assets under /assets/* CAN be cached aggressively (the filename itself
// busts the cache on change).
const clientDist = join(__dirname, '..', 'client', 'dist');
if (existsSync(clientDist)) {
  // r398 M1: 预压缩静态直传 + 最前置全路径安全门卫（早于 express.static 与 SPA fallback）
  app.use(createPrecompressedStaticMiddleware(clientDist));
  app.use(express.static(clientDist, {
    // index: false → don't auto-serve index.html for "/" — that path must
    // hit our app.get('/{*splat}') handler below so we can inject the
    // per-request meta tag (busts stuck browser HTML caches).
    index: false,
    setHeaders: (res, filePath) => {
      applyStaticAssetCacheHeaders(res, filePath, { rootDir: clientDist });
    },
  }));
  app.get('/{*splat}', async (req, res) => {
    // r376: 未匹配的 /api/* 路径一律返回 404 JSON，绝不穿透到 SPA index.html 误返 200
    if (matchesApiPrefix(req, '/api')) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'API route not found' });
    }
    // Inject a per-request timestamp meta into index.html so the response
    // bytes change every time. This works around browser HTTP-cache stickiness
    // some users hit even with Cache-Control: no-cache (because the previously
    // cached entry didn't have the no-cache header). After one new visit
    // through this path, the browser stores the fresh no-cache HTML and
    // future requests revalidate properly — no more need for `?v=` suffixes.
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    try {
      const { readFile } = await import('fs/promises');
      let html = await readFile(join(clientDist, 'index.html'), 'utf-8');
      html = html.replace(
        '</head>',
        `<meta name="cgui-build" content="${Date.now()}"></head>`,
      );
      res.type('html').send(html);
    } catch {
      res.sendFile(join(clientDist, 'index.html'));
    }
  });
}

// HTTP + WebSocket server
// r249a / r345 / r366: 严格启动顺序 ensureTrustInit -> loadSideBranches -> loadSubsessionProposals -> HTTP 接单。
await ensureTrustInit();
await loadSideBranches({ swallowReadError: true });
installSideBranchRuntime();
try { await loadSubsessionProposals(); } catch (e) { console.error('[subsession-proposals] 启动恢复失败:', e?.message || e); }
installSubsessionProposalRuntime();
// r300: 自动化系统启动恢复（零任务零写盘零定时器；存在历史文件时收敛遗留 running 记录、自愈损坏文件并挂接运行时钩子）。
try { await bootAutomations(); } catch (e) { console.error('[automations] 启动恢复失败:', e?.message || e); }
const server = createServer(app);
setMainServerRef(server);
registerCustomProviderChangedHook((providerId) => {
  handleProviderConfigChanged(providerId);
});
void sweepOrphanTmpSettings().catch(() => {});
// Gate the WS handshake with the same rule as the HTTP API: local + no-password
// pass; external clients need a valid cookie token. Without this an
// unauthorized phone could still open the live stream after being 401'd on REST.
// r338: 主 /ws 与 /ws/managed-browser 统一使用 noServer: true，经单一 server.on('upgrade') 路由。
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 2 * 1024 * 1024,
  perMessageDeflate: {
    threshold: 1024,
    concurrencyLimit: 10,
    zlibDeflateOptions: { level: 3 },
    clientNoContextTakeover: true,
    serverNoContextTakeover: true,
  },
});

function writeUpgradeReject(socket, status, reason) {
  try {
    if (!socket.destroyed) {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
    }
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

function handleMainWsUpgrade(req, socket, head) {
  let allowed = false;
  let rejectStatus = 401;
  let rejectMessage = 'Unauthorized';
  try {
    // WS 升级不经 express 中间件,须自带 DNS-rebinding 的 Host 白名单(同 HTTP 层)。
    if (!isAllowedHost(req)) {
      console.warn('[ws] blocked host=%s', requestHostname(req) || '(无)');
    } else {
      const origin = req?.headers?.origin;
      const hasOrigin = typeof origin === 'string' && origin.length > 0;
      const isTauriOrigin = isTauriDesktopOrigin(origin);
      const managedTunnel = isManagedTunnelReq(req);
      if (isTauriHost() && isLocalReq(req) && isTauriOrigin) {
        // r366 F3: Tauri 桌面协议精确三源仅校验受保护握手头 X-CGUI-Grant-Token（严禁经 windowCredentialOk 接受 ?wt= 或 cgui_wt），
        // 未带头令牌时进入受控首帧 auth 态，认证前零推送且禁止入 clients 集合。
        const hdrTok = req?.headers?.['x-cgui-grant-token'];
        if (typeof hdrTok === 'string' && hdrTok.length > 0 && grantTokenMatches(hdrTok)) {
          req._cguiWsTauriAuthed = true;
        } else {
          req._cguiWsPendingTauriAuth = true;
        }
        allowed = true;
      } else {
        // 来源校验：动态托管隧道强校验 Origin === https://<activeHost>（拒缺失与 http://）；其余沿用 checkOriginSafe。
        const verdict = managedTunnel
          ? checkManagedTunnelWsOrigin(origin, req)
          : checkOriginSafe(origin, req);
        if (!verdict.ok) {
          console.warn(`[ws] blocked origin=${logValue(origin)} host=${logValue(requestHostname(req))} sfs=${logValue(req?.headers?.['sec-fetch-site'])} rule=${verdict.rule} rawHost=${logValue(req?.headers?.host)}`);
          if (isActivePreviewProxyOrigin(origin)) {
            rejectStatus = 403;
            rejectMessage = 'Forbidden';
          }
        } else if (isTauriHost() && isLocalReq(req)) {
          if (windowCredentialOk(req)) {
            req._cguiWsTauriAuthed = true;
            allowed = true;
          } else if (windowLoginCookieOk(req)) {
            req._cguiWsTauriAuthed = false;
            allowed = true;
          } else {
            allowed = false;
          }
        } else {
          allowed = Boolean(isAuthorized(req));
          if (allowed && !isTauriHost() && !isTunnelRestrictedRead(req) && hasOrigin && !isTauriOrigin) {
            req._cguiWsBrowserProposalAuthed = true;
          }
        }
      }
    }
  } catch (e) {
    allowed = false;
    try { console.warn('[ws] blocked origin=null host=null sfs=null rule=internal-error rawHost=null'); } catch {}
    try { console.warn('[ws] internal error, handshake rejected: %s', logValue(e?.message)); } catch {}
  }
  if (!allowed) {
    writeUpgradeReject(socket, rejectStatus, rejectMessage);
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
}

server.on('upgrade', (req, socket, head) => {
  let parsedUrl;
  try {
    const rawUrl = req.url;
    if (
      typeof rawUrl !== 'string'
      || !rawUrl.startsWith('/')
      || rawUrl.startsWith('//')
      || rawUrl.includes('\\')
      || /[\x00-\x1f\x7f]/.test(rawUrl)
    ) {
      writeUpgradeReject(socket, 400, 'Bad Request');
      return;
    }
    parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
  } catch {
    writeUpgradeReject(socket, 400, 'Bad Request');
    return;
  }

  if (parsedUrl.pathname === '/ws') {
    handleMainWsUpgrade(req, socket, head);
    return;
  }
  if (parsedUrl.pathname === CANVAS_WS_PATH) {
    handleManagedBrowserCanvasUpgrade(req, socket, head, {
      parsedUrl,
      isAllowedHost,
      isLocalReq,
      checkOriginSafe,
      isActivePreviewProxyOrigin,
    });
    return;
  }
  writeUpgradeReject(socket, 404, 'Not Found');
});

server.on('close', () => {
  shutdownManagedBrowserCanvasWs();
});

// ws 8.x 构造时把 server 的 'error' 原样转发给 wss(emit('error')),wss 没有 'error' 监听时这次 emit 会抛出:
// 它排在 server 'error' 监听链的第一位,一抛后面的监听全部轮不到,错误变成 uncaughtException,
// 启动监听失败时进程挂着不退出、切换监听地址失败时不回退。这里只接住转发,不做任何决定;
// 同一个错误由下面挂在 server 上的监听记录,退出 / 回退由启动处(文件末 server.listen)与 relisten 决定。
wss.on('error', () => {});
// server 的所有 'error'(启动监听失败、切换监听地址失败、运行期 accept 失败等)在这里取证一次:
// crash.log 一行 JSON + stderr 一行(带错误码;`npm run smoke:http` 按输出里的 EADDRINUSE 决定换端口)。
// 修复前这些错误靠 uncaughtException 处理记录,接住转发后不能变成静默。
server.on('error', (err) => {
  writeCrashLog('serverError', err);
  console.error(`[server] error (${err?.code || 'unknown'}): ${err?.message || err}`);
});

// Track connected clients（clients/broadcast 抽到 ./broadcast.js,避免 route 反向 import 本文件成环）
// r319: 多宿主会话聚焦计数（内存态，随 ws close/error 清理，绝不跨连接泄漏）
const SESSION_FOCUS_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_SESSION_FOCUS_IDS = 12;
const MAX_SESSION_FOCUS_SCAN = 64;
const wsFocusSessions = new Map(); // ws -> Set<string>
const sessionFocusPeers = new Map(); // sessionId -> Set<ws>

function normalizeSessionFocusIds(rawIds) {
  const out = new Set();
  if (!Array.isArray(rawIds)) return out;
  const limit = Math.min(rawIds.length, MAX_SESSION_FOCUS_SCAN);
  for (let i = 0; i < limit; i += 1) {
    const item = rawIds[i];
    if (typeof item !== 'string' || !SESSION_FOCUS_ID_RE.test(item)) continue;
    out.add(item);
    if (out.size >= MAX_SESSION_FOCUS_IDS) break;
  }
  return out;
}

function sendSessionPeersTo(peer, sessionId, count) {
  if (!peer || peer.readyState !== 1) return;
  try {
    peer.send(JSON.stringify({ type: 'session-peers', sessionId, peers: count }));
  } catch {}
}

function notifySessionPeers(sessionId) {
  const peers = sessionFocusPeers.get(sessionId);
  if (!peers || peers.size === 0) return;
  const payload = JSON.stringify({ type: 'session-peers', sessionId, peers: peers.size });
  for (const peer of peers) {
    if (peer.readyState === 1) {
      try { peer.send(payload); } catch {}
    }
  }
}

function updateWsSessionFocus(ws, rawIds) {
  if (!ws || ws.readyState !== 1) return;
  const prev = wsFocusSessions.get(ws) || new Set();
  const next = normalizeSessionFocusIds(rawIds);
  const affected = new Set([...prev, ...next]);
  const prevCounts = new Map();
  for (const sid of affected) {
    prevCounts.set(sid, sessionFocusPeers.get(sid)?.size || 0);
  }

  for (const sid of prev) {
    if (!next.has(sid)) {
      const peers = sessionFocusPeers.get(sid);
      if (peers) {
        peers.delete(ws);
        if (peers.size === 0) sessionFocusPeers.delete(sid);
      }
    }
  }
  for (const sid of next) {
    let peers = sessionFocusPeers.get(sid);
    if (!peers) {
      peers = new Set();
      sessionFocusPeers.set(sid, peers);
    }
    peers.add(ws);
  }
  if (next.size > 0) wsFocusSessions.set(ws, next);
  else wsFocusSessions.delete(ws);

  for (const sid of affected) {
    const nextCount = sessionFocusPeers.get(sid)?.size || 0;
    const prevCount = prevCounts.get(sid) || 0;
    if (nextCount !== prevCount) {
      notifySessionPeers(sid);
    } else if (next.has(sid)) {
      // peers 总数未变时不打扰其他连接，仅向主动上报的当前连接单发确认
      sendSessionPeersTo(ws, sid, nextCount);
    }
  }
}

function clearWsSessionFocus(ws) {
  const prev = wsFocusSessions.get(ws);
  if (!prev || prev.size === 0) {
    wsFocusSessions.delete(ws);
    return;
  }
  wsFocusSessions.delete(ws);
  for (const sid of prev) {
    const peers = sessionFocusPeers.get(sid);
    if (peers) {
      peers.delete(ws);
      if (peers.size === 0) sessionFocusPeers.delete(sid);
      else notifySessionPeers(sid);
    }
  }
}

wss.on('connection', (ws, req) => {
  const authDetails = getRequestAuthDetails(req, { touch: false });
  const wsCtx = {
    isLocal: authDetails.isLocal,
    isTunnel: authDetails.viaTunnel,
    isManagedTunnel: authDetails.isManagedTunnel,
    isTunnelRestricted: isTunnelRestrictedReq(req),
    tauriAuthed: req._cguiWsTauriAuthed === true,
    pendingTauriAuth: req._cguiWsPendingTauriAuth === true,
    tauriAuthLockedOut: false,
    browserProposalAuthed: req._cguiWsBrowserProposalAuthed === true,
    sid: authDetails.sid,
  };
  ws.__cguiCtx = wsCtx;
  const registerAuthedWs = () => {
    clients.add(ws);
    registerSessionWs(ws, wsCtx);
  };
  const sendInitialModelFrame = () => {
    getDefaultModel()
      .then((model) => {
        if (ws.readyState === 1 && !wsCtx.pendingTauriAuth && !wsCtx.tauriAuthLockedOut) {
          ws.send(JSON.stringify({ type: 'model', model }));
        }
      })
      .catch((err) => console.warn('getDefaultModel on WS connect failed:', err.message));
  };
  // r366 F1: 未认证 Tauri 跨源 WS 建连期间禁止入 clients 与 registerSessionWs，杜绝窃听全站广播。
  if (!wsCtx.pendingTauriAuth) {
    registerAuthedWs();
  }
  let tauriAuthTimer = null;
  if (wsCtx.pendingTauriAuth) {
    tauriAuthTimer = setTimeout(() => {
      tauriAuthTimer = null;
      if (wsCtx.pendingTauriAuth) {
        wsCtx.pendingTauriAuth = false;
        wsCtx.tauriAuthLockedOut = true;
        wsCtx.tauriAuthed = false;
        try { ws.close(4003, 'auth_timeout'); } catch {}
      }
    }, 5000);
    tauriAuthTimer.unref?.();
  }
  const cleanupWs = () => {
    if (tauriAuthTimer) {
      clearTimeout(tauriAuthTimer);
      tauriAuthTimer = null;
    }
    clients.delete(ws);
    unregisterSessionWs(ws);
    clearWsSessionFocus(ws);
  };
  ws.on('close', cleanupWs);
  ws.on('error', cleanupWs);
  // r154/r250/r335/r366: 电脑操控面板凭证仅在非 Tauri 宿主、本机回环且携带合法同源 Origin 时下发；
  // 非 Tauri 非本机非受限浏览器（如 LAN 或 lan-parity）下发独立内存级提案令牌 subsession-proposals:token，绝不泄露 cu:grant-token。
  if (!isTauriHost() && wsCtx.browserProposalAuthed) {
    if (wsCtx.isLocal) {
      try {
        ws.send(JSON.stringify({ type: 'cu:grant-token', token: getGrantToken() }), { compress: false }, () => {});
      } catch { /* 连接已不可写:无其他副作用 */ }
    } else if (!wsCtx.isTunnelRestricted) {
      try {
        ws.send(JSON.stringify({ type: 'subsession-proposals:token', token: getProposalToken() }), { compress: false }, () => {});
      } catch { /* 连接已不可写:无其他副作用 */ }
    }
  }
  // 客户端应用层心跳:回 pong 供对端确认链路存活。Tailscale/手机网络的"半死连接"
  // 不触发 close 事件,客户端靠"发 ping 后收不到任何消息"判死并重连(useWebSocket)。
  ws.on('message', (buf) => {
    if (wsCtx.tauriAuthLockedOut) {
      try { ws.close(4003, 'auth_locked_out'); } catch {}
      return;
    }
    // 上限放宽到 1MB:ping 帧极小,但内置终端的粘贴帧(term-in)可达几十 KB,
    // 沿用 256B 会静默丢粘贴。>1MB 仍不解析(避免对任意入站大 payload 做 JSON.parse)。
    if (!buf || buf.length > 1_000_000) {
      if (wsCtx.pendingTauriAuth) {
        if (tauriAuthTimer) { clearTimeout(tauriAuthTimer); tauriAuthTimer = null; }
        wsCtx.pendingTauriAuth = false;
        wsCtx.tauriAuthLockedOut = true;
        wsCtx.tauriAuthed = false;
        try { ws.close(4003, 'auth_oversize'); } catch {}
      }
      return;
    }
    // 畸形 JSON 单独捕获:解析失败才回 TERM_INVALID_MESSAGE;分发阶段的异常不该
    // 被伪装成"畸形帧"(会把 handler 的 bug 变成客户端的错误码)
    let msg;
    try { msg = JSON.parse(buf); } catch {
      if (wsCtx.pendingTauriAuth) {
        if (tauriAuthTimer) { clearTimeout(tauriAuthTimer); tauriAuthTimer = null; }
        wsCtx.pendingTauriAuth = false;
        wsCtx.tauriAuthLockedOut = true;
        wsCtx.tauriAuthed = false;
        try { ws.close(4003, 'auth_invalid_json'); } catch {}
        return;
      }
      if (wsCtx.isManagedTunnel) {
        recordAuditEvent({ event: 'local_only_blocked', source: 'tunnel', req, detail: 'WS 畸形控制帧被拒绝' });
        if (ws.readyState === 1) {
          try { ws.send(JSON.stringify({ type: 'ws-error', code: 'LOCAL_ONLY', error: '公网隧道不支持该控制消息' })); } catch {}
        }
        return;
      }
      // 畸形 JSON:按终端合同回 term-error TERM_INVALID_MESSAGE,不执行任何动作
      handleTerminalInvalidJson(ws);
      return;
    }
    // r366: Tauri 跨源桌面 WS 建连后首条消息单次认证门禁（5s 内仅接受首条 { type: 'auth', grantToken }）
    if (wsCtx.pendingTauriAuth) {
      if (tauriAuthTimer) { clearTimeout(tauriAuthTimer); tauriAuthTimer = null; }
      wsCtx.pendingTauriAuth = false;
      if (msg?.type === 'auth' && typeof msg.grantToken === 'string' && grantTokenMatches(msg.grantToken)) {
        wsCtx.tauriAuthed = true;
        registerAuthedWs();
        if (ws.readyState === 1) {
          try { ws.send(JSON.stringify({ type: 'auth:ok' }), { compress: false }); } catch {}
        }
        sendInitialModelFrame();
        return;
      }
      wsCtx.tauriAuthLockedOut = true;
      wsCtx.tauriAuthed = false;
      try { ws.close(4003, 'auth_failed'); } catch {}
      return;
    }
    // 内置终端帧按类型分流到 terminal 桥(routes/terminal.js)；公网隧道一律拒回 TERM_LOCAL_ONLY 并记审计
    if (typeof msg?.type === 'string' && msg.type.startsWith('term-')) {
      if (wsCtx.isTunnel) {
        recordAuditEvent({ event: 'local_only_blocked', source: 'tunnel', req, detail: `WS ${msg.type}` });
      }
      handleTerminalMessage(ws, msg, wsCtx);
      return;
    }
    if (msg?.type === 'session-focus') {
      const rawList = Array.isArray(msg.sessionIds)
        ? msg.sessionIds
        : (typeof msg.sessionId === 'string' ? [msg.sessionId] : []);
      updateWsSessionFocus(ws, rawList);
      return;
    }
    if (msg?.type === 'ping' && ws.readyState === 1) {
      sendToClient(ws, { type: 'pong' });
      return;
    }
    // 动态托管隧道正向白名单：除 ping 与 session-focus 外，其余任意控制帧一律拒绝并记审计
    if (wsCtx.isManagedTunnel) {
      recordAuditEvent({
        event: 'local_only_blocked',
        source: 'tunnel',
        req,
        detail: `WS 非白名单控制帧 type=${String(msg?.type || 'unknown').slice(0, 40)}`,
      });
      if (ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'ws-error', code: 'LOCAL_ONLY', error: '公网隧道不支持该控制消息' })); } catch {}
      }
    }
  });
  ws.on('close', () => {
    // 面板关闭/页面刷新 = 终端转分离态:shell 与输出缓冲保留,新连接凭 resumeToken
    // 接管(R01 合同);只有显式 term-close/6h 超龄/server 退出才结束进程。
    handleTerminalClose(ws);
  });

  if (!wsCtx.pendingTauriAuth) {
    sendInitialModelFrame();
  }
});

// File watcher → WebSocket broadcast.
// settings.json is the file `cc switch` rewrites — when it changes, tell every
// connected client so ModelSelector / ProviderAvatar can refetch /api/model and
// reflect the new provider without a page reload.
let watcher = null;
// W3①:provider-change 广播携带 provider 指纹(BASE_URL + 凭证哈希前 12 位)。客户端
// 据此判断"是真的换了 provider(终端 cc switch)还是 settings.json 的其他改动",
// 只有指纹变化才清会话模型钉选 + 推进 providerEpoch —— effort 等无关改动
// 不能过度失效历史模型。chokidar 分支与打包版单文件 watch 分支共用。
function broadcastProviderChange(filePath) {
  let providerFp = null;
  try {
    providerFp = computeProviderFingerprint({ settingsPath: filePath });
  } catch {}
  broadcast({ type: 'provider-change', path: filePath, providerFp });
}
if (process.env.CGUI_DISABLE_FILE_WATCHER !== '1') {
  try {
    watcher = setupFileWatcher((eventType, filePath) => {
      // Windows 原生 watcher 发反斜杠路径,客户端 endsWith(`/sid.jsonl`) 只认正斜杠
      // → dev 模式在 Windows 上会话变更不自动刷新(判官 A#2)。出口统一归一。
      const normPath = String(filePath).replace(/\\/g, '/');
      if (normPath.endsWith('/.claude/settings.json')) {
        broadcastProviderChange(normPath);
      }
      const guiManaged = normPath.endsWith('.jsonl')
        ? isGuiManagedSessionFileChange(normPath, { isTurnRunning: isSessionTurnRunning })
        : false;
      broadcast({ type: 'file-change', eventType, path: normPath, guiManaged });
    });
  } catch {
    console.warn('File watcher failed to start (chokidar)');
  }
} else {
  console.log('[file-watcher] disabled for packaged Tauri backend');
  // 打包版禁 chokidar 后,终端 `cc switch` 改 settings.json 就再无人通知客户端 →
  // GUI 顶栏 provider 头像/模型停在旧值。补一个只盯这一个文件的轻量 watch:
  // watch 的是 ~/.claude 父目录而非文件本身 —— 编辑器与我们自己的写入都是
  // tmp+rename 原子写,直接 watch 文件会在 rename 后盯着旧 inode 失联(mac 上
  // fs.watch 文件跟的是 inode);watch 目录则 rename 进来也照报,跨平台稳。
  // 500ms 去抖:一次原子写会连发 rename+change 多个事件,只广播一次。
  try {
    const settingsPath = join(homedir(), '.claude', 'settings.json');
    let debounce = null;
    const dirWatcher = fsWatch(join(homedir(), '.claude'), (eventType, filename) => {
      // filename 偶发为 null(平台差异)→ 宽松处理:null 也当可能命中,由去抖兜住频率。
      if (filename && String(filename) !== 'settings.json') return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => { try { broadcastProviderChange(settingsPath); } catch {} }, 500);
    });
    dirWatcher.on('error', () => {});
  } catch {
    console.warn('[file-watcher] settings.json single-file watch failed to start');
  }
}

// r29 取证:启动时滚动取证日志(超 5MB 改名 .old 再开新,只留一代)。
// server.log 不在此列 —— 它的 stderr 句柄由 Rust 侧持有,滚动在 spawn 前做。
rotateLogIfBig(join(homedir(), '.claude-gui', 'crash.log'));
rotateLogIfBig(join(homedir(), '.claude-gui', 'client.log'));

// Don't let a single bad request kill the whole dev server. Log loudly,
// but keep serving the GUI — concurrently kills both processes on exit.
// r29 取证:console.error 之外同步落一行 JSON 到 ~/.claude-gui/crash.log
// (时间戳/类型/stack 截 2KB) —— 公开版 server 死了原来零记录。
// r322:经 crashGuard 统一执行重入锁 + 与 writeCrashLog 联动的限流/上限静音 + stderr 断流止血;
// 保留字面 writeCrashLog('uncaughtException'/'unhandledRejection', ...) 兼容 r29 哨兵。
process.on('uncaughtException', (err) => {
  crashGuard.handle('uncaughtException', err, () => writeCrashLog('uncaughtException', err));
});
process.on('unhandledRejection', (reason) => {
  crashGuard.handle('unhandledRejection', reason, () => writeCrashLog('unhandledRejection', reason));
});

// r223(接口 3.5):结束信号统一处理(utils/shutdown.js)。收到 SIGTERM / SIGINT 先撤回各命令行进程排着、还没开始的 later 消息
// (后端被强制结束时命令行成为孤儿,会把手上这一轮和排着的消息跑完;撤回后由页面核对放回再发),再结束终端与远程控制的子进程
// (各自模块登记),然后以退出码 0 退出。只有 SIGTERM(退出应用、自动更新后重启)在退出前由 utils/shutdown.js(detachSdkExitKillAll)
// 摘掉开发包结束命令行子进程的那个 exit 监听,命令行成为孤儿、把手上这一轮跑完;SIGINT(开发时 Ctrl+C、外壳替换旧版后端)不摘,
// 命令行随后端一起结束(第二批第 23 条)。撤回的等待比总时限少 100 毫秒,到点没有结论的也能在总时限内写出计数日志。
registerShutdownTask('permissions-pending', () => { dropAllPending('服务正在关闭'); }, { phase: 'release' });
registerShutdownTask('queued-release', () => releaseQueuedForShutdown(queueShutdownDeps, { deadlineMs: RELEASE_DEADLINE_MS - 100 }), { phase: 'release' });
registerShutdownTask('automations-scheduler', stopAutomationsScheduler, { phase: 'kill' });
registerShutdownTask('session-provider-proxies', () => shutdownAllProxiesAndRoutes({ abortAllSlots: abortAllChatSlotsForShutdown }), { phase: 'release' });
registerShutdownTask('web-preview-proxy', () => shutdownWebPreviewProxy(), { phase: 'release' });
registerShutdownTask('local-file-preview', () => shutdownLocalFilePreviews(), { phase: 'release' });
registerShutdownTask('cli-installer', shutdownCliInstaller, { phase: 'kill' });
registerShutdownTask('skills-stage-cleanup', cleanupAllSkillStagesSync, { phase: 'kill' });
registerShutdownTask('managed-browser-canvas-ws', shutdownManagedBrowserCanvasWs, { phase: 'release' });
registerShutdownTask('managed-browser', shutdownManagedBrowser, { phase: 'kill' });
registerShutdownTask('permissions-pending-kill', () => { dropAllPending('服务正在关闭'); }, { phase: 'kill' });
registerShutdownTask('cu-access-pending', () => { shutdownCuAccessSync(); }, { phase: 'kill' });
registerShutdownTask('control-feed', stopControlFeed, { phase: 'kill' });
installShutdownSignals();

// 运行时切换监听地址(局域网开关),不重启进程。Tauri 双击启动没有 watchdog,靠它
// 让"重启 server"按钮也能生效。WS 长连接会卡住 server.close 的回调,必须先 terminate;
// 前端会自动重连/reload。webview 始终连 127.0.0.1,而 0.0.0.0 含 loopback,故切到
// 局域网后 webview 仍可访问。
async function relisten(newHost) {
  shutdownManagedBrowserCanvasWs();
  for (const c of wss.clients) { try { c.terminate(); } catch {} }
  await new Promise((resolve) => {
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    try { server.close(fin); } catch { fin(); }
    server.closeAllConnections?.();
    setTimeout(fin, 1000); // 兜底:close 回调若因残留连接未触发也继续
  });
  const oldHost = HOST;
  HOST = newHost;
  lanMode = (newHost === '0.0.0.0');
  try {
    await new Promise((resolve, reject) => {
      const onErr = (e) => { server.removeListener('error', onErr); reject(e); };
      server.once('error', onErr);
      server.listen(PORT, newHost, () => { server.removeListener('error', onErr); resolve(); });
    });
    console.log(`[network] relistened on ${newHost}:${PORT}`);
  } catch (e) {
    // 监听新地址失败(如端口在 close→listen 间隙被抢):回退旧地址,避免 server 既不听
    // 新也不听旧的死状态(webview 白屏 / 手机端断线无法自恢复)。
    console.error(`[network] relisten to ${newHost} failed: ${e.message} — reverting to ${oldHost}`);
    HOST = oldHost;
    lanMode = (oldHost === '0.0.0.0');
    // 回退也失败时两头都不监听、进程不能服务:与启动监听失败一致,打印提示后以退出码 1 退出,不残留。
    // 错误本身已由 server 上的取证监听记进 crash.log。
    await new Promise((resolve) => {
      const onFallbackErr = (err) => {
        console.error(`[network] relisten fallback to ${oldHost}:${PORT} failed (${err?.code || 'unknown'}): ${err?.message || err} — exiting`);
        process.exit(1);
      };
      server.once('error', onFallbackErr);
      server.listen(PORT, oldHost, () => { server.removeListener('error', onFallbackErr); resolve(); });
    });
  }
}

// A5 启动清扫:上次异常退出(崩溃/强杀)残留在系统临时目录的 cgui-acw-*.json /
// cgui-settings-*.json(正常路径回合结束就地 unlink,残留只在异常退出时产生)。
// 仅删 mtime>24h 的(绝不碰在跑会话正在用的),全程 best-effort 静默,异步不阻塞启动。
(async () => {
  try {
    const { readdir, stat, unlink } = await import('fs/promises');
    const { tmpdir } = await import('os');
    const dir = tmpdir();
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of await readdir(dir)) {
      if (!/^cgui-(acw|settings)-.*\.json$/.test(name)) continue;
      try {
        const p = join(dir, name);
        if ((await stat(p)).mtimeMs < cutoff) await unlink(p);
      } catch { /* 单个文件失败不影响其余 */ }
    }
  } catch { /* tmpdir 不可读等,静默 */ }
})();

// r250 T6:旧引擎的授权表启动清理(pruneForbiddenGrants)已移除 —— v2 授权表由 cu-grants 读取时剔除禁止项、
// 写回时保持剔除,不再在启动时改写文件。

// 启动监听失败的处理只在首次监听成功之前生效,成功回调里摘掉(同 relisten 的 once + removeListener),
// 否则运行中切换监听地址失败时它会抢在 relisten 的回退之前让进程退出。失败一律打印提示并以退出码 1 退出:
// 有全局 uncaughtException 处理时 throw 不会让进程退出,会挂在后台、不监听任何端口。
// 错误本身已由 server 上的取证监听记进 crash.log 与 stderr。
const onStartupListenError = (err) => {
  if (err?.code === 'EADDRINUSE') {
    console.error(`\n[!] Port ${PORT} already in use. Run: npm run stop (then npm start)\n`);
  } else {
    console.error(`[!] Failed to listen on ${HOST}:${PORT} (${err?.code || 'unknown'}): ${err?.message || err}`);
  }
  process.exit(1);
};
server.once('error', onStartupListenError);
server.listen(PORT, HOST, () => {
  server.removeListener('error', onStartupListenError);
  // R20:官方价目目录装载磁盘缓存并在过期/首次时后台预热一次(应用关闭时不承诺定时更新)。
  try { bootPricingCatalog(); } catch (e) { console.error('[pricing] boot warmup failed:', e?.message || e); }
  // r377: 总控推送更新与每日金句异步启动恢复（未配置/关闭时零网络请求、零定时器）。
  bootControlFeed().catch((e) => console.warn('[control-feed] boot failed:', e?.code || e?.name || 'Error'));
  // r151b:跨会话收件箱启动恢复(遗留的 processing / claimed → pending + interrupted)。只在总开关开着时做;之后再打开,
  // 首次访问收件箱时同样会先恢复。
  // 关着时(r151b 复审建议 2;r151c 先修 7 改正这里原先"关着时不读不写"的说法):不做恢复、不写、不建目录,但会只读地看一眼
  // 收件箱记录,做只删不写的启动清理(clear 没删成的残留、本模块的临时文件、保留满 7 天的损坏留存文件)。
  if (readXsEnabledSync()) loadXsInbox().catch((e) => console.error('[xsession] 收件箱启动恢复失败:', e?.message || e));
  else sweepXsLeftovers().catch((e) => console.error('[xsession] 启动清理失败:', e?.message || e));
  // r228:影子快照已停用,不再排回滚点启动清扫(r122 R5 起的那一项);旧快照只在设置里由用户删除。
  // r209:会话记录备份(.histbak 等)按保留规则(14 天、每会话 3 份、会话已删的连续两轮后全删)自动清理。
  // 开始监听后过首轮延迟(默认 60 秒)跑首轮,首轮结束再过同样的延迟跑第二轮,之后每隔定时间隔(默认 1 小时)一轮。
  // 两个环境变量只在这里读一次,之后改 process.env 不生效、也没有接口能改;定时器全部 unref,不推迟就绪、不拖住退出;
  // 每轮内部整轮 try/catch,失败只打日志。
  try {
    scheduleHistoryBackupSweeps(projectsRoot(), historyBackupSweepPlan(process.env), {
      stateFile: join(homedir(), '.claude-gui', 'histbak-gone-state.json'),
    });
  } catch (e) { console.error('[histbak] 清理排程失败(已忽略):', e?.code || e?.name || 'Error'); }
  const exposure = HOST === '127.0.0.1'
    ? ' (loopback only)'
    : hasPassword()
      ? ' (network-exposed, password protected)'
      : ' (network-exposed)';
  console.log('═'.repeat(60));
  console.log(`  cc-gui server READY   http://localhost:${PORT}`);
  console.log(`  WebSocket                  ws://localhost:${PORT}/ws`);
  console.log(`  Bound to                   ${HOST}${exposure}`);
  console.log(`  Started at                 ${new Date().toLocaleString()}`);
  console.log('═'.repeat(60));
  // r108-必修1:后台异步预热 CLI 的 `--help` 能力缓存。不预热的话第一次打开设置页
  // (GET /api/prompt-cache)或第三方首条消息会同步 spawn `claude --help`,单线程 Express
  // 整个冻住(Windows 上 80MB+ exe 首次执行被 Defender 全量扫描,最长吃满 2s)。
  // Windows 上 resolveSdkClaude()(包内 .exe)与 resolveClaude()(.cmd shim)是两个缓存 key,
  // 各预热一次;非 Win 两者相同,去重后只跑一次。不 await、异常全吞:纯优化,炸了不能挡启动。
  (async () => {
    const [{ primeHelpCache }, resolver] = await Promise.all([
      import('./utils/prompt-cache-env.js'),
      import('./utils/claude-resolver.js'),
    ]);
    // 先用异步版把解析结果热进 _cache(两版共用同一张):Windows 上首次解析要串行跑
    // where + `npm config get prefix` + PowerShell 冷启动,同步版会把这几秒直接压在事件
    // 循环上(正是"到处 connecting"那类症状)。热完之后下面两个同步调用只是读缓存。
    await resolver.resolveClaudeAsync().catch(() => null);
    const paths = [...new Set([resolver.resolveSdkClaude(), resolver.resolveClaude()?.path].filter(Boolean))];
    await Promise.all(paths.map(async (p) => {
      const ok = await primeHelpCache(p).catch(() => false);
      console.error(`[prompt-cache] help cache primed: ${p} → ${ok ? 'ok' : 'miss'}`);
    }));
  })().catch((e) => console.error('[prompt-cache] help prime failed:', e?.message || e));

  // (2026-09-12 批次)T4:原 r13-p2-6 的「后台预热会话列表缓存」整块删除 —— 它的唯一产物是**进程内缓存**,
  // 而 Tauri 退出是 kill -9(缓存随进程死)+ 预热 8 个项目 1323 个 jsonl 远超旧缓存
  // cap 800,把最常点开的项目 FIFO 顶掉 —— 实测负收益。会话画像改为**按项目落盘**
  // (~/.claude-gui/session-index/),重启后不再从零扫,预热彻底没有存在理由,整块删除。
  // r327: 启动异步安全巡检，清理上次遗留的非活跃 .staging-* 与超过 2 版的陈旧托管目录
  sweepManagedCliOnBoot().catch((e) => console.warn('[cli-installer] boot sweep failed:', e?.message || e));
  // r332: 启动清理遗留技能暂存目录与孤儿 .cgui-installing-*（仅目标完好时清理 .cgui-backup-*）
  sweepSkillStageOnBoot().catch((e) => console.warn('[skills] boot stage sweep failed:', e?.message || e));
  // r331b: 启动清扫遗留超过 5 分钟的本机浏览器资料导入临时目录 .tmp-import/
  sweepImportTempOnBoot().catch((e) => console.warn('[managed-browser] boot tmp-import sweep failed:', e?.message || e));
  // r26-H3:旧版落盘的 custom-providers.json 可能是 0644,启动时 best-effort 收 0600。
  ensureCustomProvidersMode().catch(() => {});
  // r333: 主动异步预热全池密钥与备注快照（custom-providers / settings.json / cc-switch），消除冷启动脱敏盲区。
  warmupTraceSecrets().catch(() => {});
  // Re-arm the OpenAI translation proxy if a codex/opencode provider was active
  // before this (re)start, so settings.json's proxy URL keeps resolving.
  restoreOpenAIProvider().catch(() => {});
  // Same for the Anthropic passthrough proxy (deepseek/mimo/relay providers that
  // dodge the subscription-OAuth-token poisoning).
  restoreAnthropicProvider().catch(() => {});
  // Same for the native Gemini translation proxy (port 8790).
  restoreGeminiProvider().catch(() => {});

  // r353: 受控串行启动预热队列（envCheck → availablePlugins → mcpRegistryHome → mcpCache → usageStats）
  // 禁用守卫：CGUI_DISABLE_STARTUP_WARMUP === '1' || NODE_ENV === 'test'；
  // 活跃对话避让复用单个可重置 deferTimer（.unref?.()），每步独立 try/catch 互不拖垮。
  if (process.env.CGUI_DISABLE_STARTUP_WARMUP !== '1' && process.env.NODE_ENV !== 'test') {
    const warmupSteps = [
      { name: 'envCheck', run: () => warmupEnvCheck({ timeoutMs: 7000 }) },
      { name: 'availablePlugins', run: () => warmupAvailablePlugins({ timeoutMs: 8000 }) },
      { name: 'mcpRegistryHome', run: () => warmupMcpRegistryHome({ timeoutMs: 6000 }) },
      { name: 'mcpCache', run: () => warmupMcpCache({ timeoutMs: 8000 }) },
      {
        name: 'usageStats',
        run: () => {
          let timer = null;
          return Promise.race([
            Promise.resolve().then(() => getUsageStats()).catch(() => null),
            new Promise((resolve) => {
              timer = setTimeout(resolve, 8000);
              timer.unref?.();
            }),
          ]).finally(() => { if (timer) clearTimeout(timer); });
        },
      },
    ];
    let stepIdx = 0;
    let deferTimer = null;
    let warmupStopped = false;
    const scheduleWarmupNext = (delayMs) => {
      if (warmupStopped) return;
      if (deferTimer) clearTimeout(deferTimer);
      deferTimer = setTimeout(() => {
        deferTimer = null;
        if (!warmupStopped) void runWarmupLoop();
      }, delayMs);
      deferTimer.unref?.();
    };
    const runWarmupLoop = async () => {
      while (!warmupStopped && stepIdx < warmupSteps.length) {
        if (getActiveChatProcesses().length > 0) {
          scheduleWarmupNext(5000);
          return;
        }
        const step = warmupSteps[stepIdx];
        stepIdx += 1;
        try {
          await step.run();
        } catch (err) {
          console.warn(`[warmup] ${step.name} skipped:`, err?.code || err?.name || 'Error');
        }
      }
    };
    registerShutdownTask('startup-warmup', () => {
      warmupStopped = true;
      if (deferTimer) {
        clearTimeout(deferTimer);
        deferTimer = null;
      }
    }, { phase: 'kill' });
    scheduleWarmupNext(1500);
  }

  // First-run convenience: pop the default browser to the local URL. The launcher
  // (gui.command / gui.bat) sets CGUI_OPEN_BROWSER=1 for the initial start only —
  // it flips to 0 for watchdog restarts, and Tauri spawns us without it (Tauri has
  // its own window) — so this fires exactly once per manual launch, never twice.
  if (process.env.CGUI_OPEN_BROWSER === '1') {
    const url = `http://localhost:${PORT}`;
    const [cmd, cmdArgs] = process.platform === 'darwin' ? ['open', [url]]
      : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
    try { spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true }).unref(); } catch {}
  }
});
